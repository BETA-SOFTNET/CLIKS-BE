const express = require('express');
const router = express.Router();
const db = require('../db/connection');
const mastersIndiaService = require('../services/mastersIndiaService');
const { sendSuccess, sendError } = require('../utils/response');
const { requireBusinessAccount } = require('../middleware/auth');

// Ensure eway_bills table exists on startup/query
(async () => {
  try {
    if (db.raw) {
      db.raw.exec(`
        CREATE TABLE IF NOT EXISTS eway_bills (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER,
          business_id INTEGER,
          eway_bill_no TEXT UNIQUE,
          carrier_name TEXT,
          vehicle_no TEXT,
          distance_km REAL,
          from_place TEXT,
          to_place TEXT,
          status TEXT DEFAULT 'GENERATED',
          pdf_url TEXT,
          created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS gstin_fetch_usage (
          user_id TEXT PRIMARY KEY,
          fetch_count INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
      `);
    } else {
      await db.query(`
        CREATE TABLE IF NOT EXISTS eway_bills (
          id SERIAL PRIMARY KEY,
          user_id INTEGER,
          business_id INTEGER,
          eway_bill_no VARCHAR(50) UNIQUE,
          carrier_name VARCHAR(255),
          vehicle_no VARCHAR(50),
          distance_km NUMERIC,
          from_place VARCHAR(100),
          to_place VARCHAR(100),
          status VARCHAR(50) DEFAULT 'GENERATED',
          pdf_url TEXT,
          created_at TIMESTAMP DEFAULT NOW()
        );
      `);
      await db.query(`
        CREATE TABLE IF NOT EXISTS gstin_fetch_usage (
          user_id VARCHAR(64) PRIMARY KEY,
          fetch_count INTEGER NOT NULL DEFAULT 0,
          updated_at TIMESTAMP DEFAULT NOW()
        );
      `);
    }
  } catch (err) {
    console.warn('[ComplianceRoute] Ensure eway_bills table note:', err.message);
  }
})();

/**
 * Helper: Format date as DD/MM/YYYY for Masters India / NIC
 * Enforces NIC Rule 2305: document date cannot be >30 days in the past
 */
function formatDateDDMMYYYY(dateInput) {
  const today = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const formatD = (d) => `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;

  if (!dateInput) {
    return formatD(today);
  }

  let d;
  if (typeof dateInput === 'string' && /^\d{2}\/\d{2}\/\d{4}$/.test(dateInput)) {
    const [day, month, year] = dateInput.split('/').map(Number);
    d = new Date(year, month - 1, day);
  } else {
    d = new Date(dateInput);
  }

  if (isNaN(d.getTime())) {
    return formatD(today);
  }

  // NIC / GST E-Invoice Rule 2305:
  // "IRN cannot be generated with document date prior to 30 days from today"
  // Keep within 28 days back and not in future
  const diffTime = today.getTime() - d.getTime();
  const diffDays = diffTime / (1000 * 3600 * 24);

  if (diffDays > 28 || diffDays < -1) {
    return formatD(today);
  }

  return formatD(d);
}

/**
 * Helper: Format full address string from Masters India address object
 */
function formatAddress(addrObj) {
  if (!addrObj) return '';
  if (typeof addrObj === 'string') return addrObj;
  const parts = [
    addrObj.flno,
    addrObj.bno,
    addrObj.bnm,
    addrObj.st,
    addrObj.locality,
    addrObj.loc,
    addrObj.dst,
    addrObj.stcd,
    addrObj.pncd
  ].filter(p => p && String(p).trim().length > 0 && String(p).trim() !== 'NA');
  return parts.join(', ');
}

// ────────────────────────────────────────────────────────────────────────────
// In-Memory Cache and Rate Limiting for GSTIN Verification
// ────────────────────────────────────────────────────────────────────────────
const gstinCache = new Map();
const GSTIN_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

const gstRateLimitMap = new Map();
const GST_RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
const MAX_GST_REQUESTS_PER_MIN = 15;
const MAX_GSTIN_FETCHES_PER_USER = 2;

async function getUserGstinFetchCount(userId) {
  if (!userId) return 0;
  try {
    const row = await db
      .prepare('SELECT fetch_count FROM gstin_fetch_usage WHERE user_id = ?')
      .get(String(userId));
    return Number(row?.fetch_count || 0);
  } catch {
    return 0;
  }
}

async function incrementUserGstinFetchCount(userId) {
  if (!userId) return 0;
  const uid = String(userId);
  const current = await getUserGstinFetchCount(uid);
  const next = current + 1;
  if (db.raw) {
    db.raw.prepare(
      `INSERT INTO gstin_fetch_usage (user_id, fetch_count, updated_at)
       VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(user_id) DO UPDATE SET fetch_count = excluded.fetch_count, updated_at = CURRENT_TIMESTAMP`
    ).run(uid, next);
  } else {
    await db.query(
      `INSERT INTO gstin_fetch_usage (user_id, fetch_count, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (user_id) DO UPDATE SET fetch_count = EXCLUDED.fetch_count, updated_at = NOW()
       RETURNING user_id`,
      [uid, next]
    );
  }
  return next;
}

function checkGstRateLimit(clientKey) {
  const now = Date.now();
  let record = gstRateLimitMap.get(clientKey);
  if (!record || now - record.startTime > GST_RATE_LIMIT_WINDOW_MS) {
    gstRateLimitMap.set(clientKey, { count: 1, startTime: now });
    return true;
  }
  if (record.count >= MAX_GST_REQUESTS_PER_MIN) {
    return false;
  }
  record.count += 1;
  return true;
}

// ────────────────────────────────────────────────────────────────────────────
// 1. GET /api/v1/compliance/verify-gstin/:gstin
// ────────────────────────────────────────────────────────────────────────────
router.get('/verify-gstin/:gstin', async (req, res) => {
  try {
    const { gstin } = req.params;
    if (!gstin || gstin.trim().length !== 15) {
      return sendError(res, 'GSTIN must be a 15-character alphanumeric identifier.', 400);
    }

    const cleanGstin = gstin.trim().toUpperCase();
    const env = mastersIndiaService.resolveEnvironment(req.query.environment);
    const cacheKey = `${env}:${cleanGstin}`;

    // Enforce per-user 2-fetch maximum (3rd attempt not allowed)
    const userId = req.user?.id;
    if (userId) {
      const currentFetchCount = await getUserGstinFetchCount(userId);
      if (currentFetchCount >= MAX_GSTIN_FETCHES_PER_USER) {
        return sendError(
          res,
          `GSTIN fetch limit reached (${MAX_GSTIN_FETCHES_PER_USER}/${MAX_GSTIN_FETCHES_PER_USER} used). A user can fetch GST details a maximum of ${MAX_GSTIN_FETCHES_PER_USER} times.`,
          429
        );
      }
    }

    // 1. Check in-memory cache first (prevents redundant API costs/calls)
    const cached = gstinCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < GSTIN_CACHE_TTL_MS)) {
      const updatedCount = await incrementUserGstinFetchCount(userId);
      return sendSuccess(
        res,
        {
          ...cached.data,
          fetchCount: updatedCount,
          fetchLimit: MAX_GSTIN_FETCHES_PER_USER,
          remainingFetches: Math.max(0, MAX_GSTIN_FETCHES_PER_USER - updatedCount)
        },
        'GSTIN verified successfully (cached)'
      );
    }

    // 2. Enforce API rate limiting
    const clientKey = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'client';
    if (!checkGstRateLimit(clientKey)) {
      return sendError(res, 'GSTIN verification rate limit exceeded (maximum 15 lookups per minute). Please wait a moment before trying again.', 429);
    }

    const rawResult = await mastersIndiaService.searchGstin(cleanGstin, {
      userId: req.user?.id || 'system',
      userGstin: cleanGstin,
      environment: env
    });

    if (rawResult?.results?.status === 'Failed' || (rawResult?.results?.code && Number(rawResult.results.code) !== 200)) {
      return sendError(res, rawResult.results.errorMessage || 'Failed to fetch GSTIN details', 400);
    }

    // Support both e-Invoicing get-gstin-details (results.message) and Common API (data.pradr)
    const msg = rawResult?.results?.message || rawResult?.data || rawResult?.results || rawResult || {};
    const pradrAddr = msg.pradr?.addr || {};
    const eInvAddrParts = [msg.AddrFlno, msg.AddrBno, msg.AddrBnm, msg.AddrSt]
      .map(s => (s ? String(s).trim() : ''))
      .filter(Boolean)
      .join(', ');
    const formattedAddr = eInvAddrParts || formatAddress(pradrAddr) || '';
    const regType = msg.TxpType || msg.dty || (msg.ctb ? 'Regular' : 'REG');

    const result = {
      gstin: msg.Gstin || msg.gstin || cleanGstin,
      legalName: msg.LegalName || msg.lgnm || msg.TradeName || msg.tradeNam || '',
      tradeName: msg.TradeName || msg.tradeNam || msg.LegalName || msg.lgnm || '',
      status: msg.Status || msg.sts || 'Active',
      blockStatus: msg.BlkStatus || 'U',
      registrationType: regType,
      address: formattedAddr,
      pincode: msg.AddrPncd ? String(msg.AddrPncd) : (pradrAddr.pncd ? String(pradrAddr.pncd) : ''),
      city: msg.AddrLoc || pradrAddr.loc || pradrAddr.dst || '',
      state: pradrAddr.stcd || '',
      stateCode: msg.StateCode ? String(msg.StateCode).padStart(2, '0') : cleanGstin.slice(0, 2),
      ctb: msg.ctb || '',
      raw: msg
    };

    // Store in cache
    gstinCache.set(cacheKey, {
      timestamp: Date.now(),
      data: result
    });

    const updatedCount = await incrementUserGstinFetchCount(userId);
    return sendSuccess(
      res,
      {
        ...result,
        fetchCount: updatedCount,
        fetchLimit: MAX_GSTIN_FETCHES_PER_USER,
        remainingFetches: Math.max(0, MAX_GSTIN_FETCHES_PER_USER - updatedCount)
      },
      'GSTIN verified successfully'
    );
  } catch (error) {
    console.error('[ComplianceRoute] verify-gstin Error:', error.message);
    return sendError(res, error.message || 'Failed to verify GSTIN with Masters India API', 500);
  }
});

// ────────────────────────────────────────────────────────────────────────────
// 2. POST /api/v1/compliance/generate-einvoice (and /generate-irn)
// ────────────────────────────────────────────────────────────────────────────
router.post(['/generate-einvoice', '/generate-irn', '/einvoice'], async (req, res) => {
  try {
    const taxableAmount = Number(req.body.taxable_value || req.body.taxable_amount || req.body.totalAmount || req.body.total_amount || req.body.amount || 1000);
    const docNo = req.body.document_number || req.body.invoiceNumber || req.body.invoice_number || `CLK-INV-${Math.floor(1000 + Math.random() * 9000)}`;
    const rawDocDate = req.body.document_date || req.body.docDate || req.body.doc_date || req.body.invoice_date || req.body.created_at || req.body.due_date;
    const docDate = formatDateDDMMYYYY(rawDocDate);
    const buyerGstin = req.body.buyer_details?.gstin || req.body.customer_gstin || req.body.buyerGstin || req.body.client_gstin || "09AAAPG7885R002";
    const clientName = req.body.buyer_details?.legal_name || req.body.customer_name || req.body.client_name || req.body.buyerName || "Customer";
    const prodName = req.body.product_name || req.body.sender_product_name || req.body.receiver_product_name || (Array.isArray(req.body.items) && req.body.items[0]?.name) || "Goods / Services";
    
    // Masters India requires at least 6 digits for HSN
    let rawHsn = String(req.body.hsn_code || "1001");
    let hsnCode = rawHsn.length >= 6 ? rawHsn : (rawHsn === "1001" ? "100190" : rawHsn.padEnd(6, "0"));
    const qty = Number(req.body.quantity || 1);
    const unit = req.body.unit || "BOX";
    const gstRate = 18;
    const igstAmount = Number((taxableAmount * 0.18).toFixed(2));
    const totalInvoiceValue = Number((taxableAmount + igstAmount).toFixed(2));

    const payload = {
      user_gstin: "05AAAPG7885R002",
      data_source: "erp",
      transaction_details: {
        supply_type: "B2B",
        charge_type: "N",
        igst_on_intra: "N"
      },
      document_details: {
        document_type: "INV",
        document_number: docNo,
        document_date: docDate
      },
      seller_details: {
        gstin: "05AAAPG7885R002",
        legal_name: "Welton Consignor",
        address1: "Dehradun Central",
        location: "Dehradun",
        pincode: 248001,
        state_code: "05"
      },
      buyer_details: {
        gstin: buyerGstin,
        legal_name: clientName,
        place_of_supply: "09",
        address1: "Noida Sector 62",
        location: "Noida",
        pincode: 201301,
        state_code: "09"
      },
      item_list: [{
        item_serial_number: "1",
        product_description: prodName,
        is_service: "N",
        hsn_code: hsnCode,
        quantity: qty,
        unit: unit,
        unit_price: taxableAmount,
        total_amount: taxableAmount,
        assessable_value: taxableAmount,
        gst_rate: gstRate,
        igst_amount: igstAmount,
        cgst_amount: 0,
        sgst_amount: 0,
        total_item_value: totalInvoiceValue
      }],
      value_details: {
        total_assessable_value: taxableAmount,
        total_igst_value: igstAmount,
        total_cgst_value: 0,
        total_sgst_value: 0,
        total_invoice_value: totalInvoiceValue
      }
    };

    console.log('>>> [E-INVOICE] Calling Masters India API with docNo:', docNo);
    const einvResponse = await mastersIndiaService.generateIRN(payload);
    const results = einvResponse.results || einvResponse.data || einvResponse;

    if (einvResponse.status === 'Failed' || einvResponse.code === 204 || einvResponse.errorMessage || results.status === 'Failed' || results.code === 204 || results.errorMessage) {
      const errMsg = einvResponse.errorMessage || results.errorMessage || (typeof results.message === 'string' && results.message) || results.ErrorMessage || 'Failed to generate e-Invoice from Masters India';
      console.warn('[ComplianceRoute] Masters India rejected e-Invoice:', errMsg);
      return res.status(400).json({
        success: false,
        message: errMsg,
        errorMessage: errMsg,
        results: { message: errMsg },
        error: { message: errMsg }
      });
    }

    const resMsg = results.message || results || {};
    const pdfUrl = resMsg.EinvoicePdf || resMsg.QRCodeUrl || null;
    const irn = resMsg.Irn || resMsg.irn || '';
    const ackNo = resMsg.AckNo || resMsg.ack_no || '';
    const ackDt = resMsg.AckDt || resMsg.ack_date || '';
    const signedQrCode = resMsg.SignedQRCode || resMsg.signed_qr_code || '';
    const signedInvoice = resMsg.SignedInvoice || resMsg.signed_invoice || '';

    const nowIso = new Date().toISOString();
    const userId = req.user?.id || req.user?.userId || 1;

    // 1. Save to invoices DB table so GET queries return it:
    try {
      await db.query(`
        INSERT INTO invoices (
          user_id,
          invoice_number,
          customer_name,
          customer_gstin,
          taxable_amount,
          total_amount,
          irn,
          ack_no,
          ack_date,
          signed_qr,
          pdf_url,
          status,
          created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'GENERATED', NOW())
        ON CONFLICT (invoice_number) 
        DO UPDATE SET 
          customer_name = EXCLUDED.customer_name,
          customer_gstin = EXCLUDED.customer_gstin,
          taxable_amount = EXCLUDED.taxable_amount,
          total_amount = EXCLUDED.total_amount,
          irn = EXCLUDED.irn,
          ack_no = EXCLUDED.ack_no,
          ack_date = EXCLUDED.ack_date,
          signed_qr = EXCLUDED.signed_qr,
          pdf_url = EXCLUDED.pdf_url,
          status = 'GENERATED';
      `, [
        userId,
        docNo,
        clientName,
        buyerGstin,
        taxableAmount,
        totalInvoiceValue,
        irn,
        String(ackNo),
        ackDt,
        signedQrCode,
        pdfUrl
      ]);
      console.log('>>> [E-INVOICE] Successfully upserted into invoices table for docNo:', docNo);
    } catch (saveInvErr) {
      console.warn('[ComplianceRoute] invoices table save error:', saveInvErr.message);
    }

    let savedGstId = null;
    // 2. Save into gst_invoices table
    try {
      const insertGst = await db.prepare(`
        INSERT INTO gst_invoices (
          user_id, invoice_number, client_name, customer_name, customer_gstin, customer_state,
          sender_name, sender_gstin, sender_state, amount, gst_amount, 
          invoice_type, place_of_supply, taxable_value, gst_percentage, 
          cgst, sgst, igst, cgst_amount, sgst_amount, igst_amount, total_tax, 
          reverse_charge, total_invoice, tax_type, irn_number, qr_status, is_eway_bill, is_reconciliation,
          created_at, updated_at, product_name, pdf_url
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Exclusive', ?, 'Signed', 'false', 'false', ?, ?, ?, ?)
      `).run(
        userId,
        docNo,
        clientName,
        clientName,
        buyerGstin,
        '09 - Uttar Pradesh',
        payload.seller_details.legal_name,
        payload.seller_details.gstin,
        '05 - Uttarakhand',
        totalInvoiceValue,
        igstAmount,
        req.body.invoice_type || 'B2B',
        req.body.place_of_supply || '09-Uttar Pradesh',
        taxableAmount,
        gstRate,
        0, 0, igstAmount,
        0, 0, igstAmount,
        igstAmount,
        req.body.reverse_charge || 'No',
        totalInvoiceValue,
        irn,
        nowIso,
        nowIso,
        prodName,
        pdfUrl
      );
      savedGstId = insertGst?.lastInsertRowid;
    } catch (saveGstErr) {
      console.warn('[ComplianceRoute] gst_invoices save error with product_name:', saveGstErr.message);
      try {
        const fallbackInsert = await db.prepare(`
          INSERT INTO gst_invoices (
            user_id, invoice_number, client_name, customer_name, customer_gstin, customer_state,
            sender_name, sender_gstin, sender_state, amount, gst_amount, 
            invoice_type, place_of_supply, taxable_value, gst_percentage, 
            cgst, sgst, igst, cgst_amount, sgst_amount, igst_amount, total_tax, 
            reverse_charge, total_invoice, tax_type, irn_number, qr_status, is_eway_bill, is_reconciliation,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Exclusive', ?, 'Signed', 'false', 'false', ?, ?)
        `).run(
          userId,
          docNo,
          clientName,
          clientName,
          buyerGstin,
          '09 - Uttar Pradesh',
          payload.seller_details.legal_name,
          payload.seller_details.gstin,
          '05 - Uttarakhand',
          totalInvoiceValue,
          igstAmount,
          req.body.invoice_type || 'B2B',
          req.body.place_of_supply || '09-Uttar Pradesh',
          taxableAmount,
          gstRate,
          0, 0, igstAmount,
          0, 0, igstAmount,
          igstAmount,
          req.body.reverse_charge || 'No',
          totalInvoiceValue,
          irn,
          nowIso,
          nowIso
        );
        savedGstId = fallbackInsert?.lastInsertRowid;
      } catch (fallbackErr) {
        console.warn('[ComplianceRoute] gst_invoices fallback save error:', fallbackErr.message);
      }
    }

    // 3. Save / update sales_invoices
    try {
      await db.prepare(`
        INSERT INTO sales_invoices (
          user_id, invoice_number, client_name, client_gstin, total_amount, status,
          AckNo, AckDt, Irn, SignedQRCode, signed_invoice, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'IRN Active', ?, ?, ?, ?, ?, ?, ?)
      `).run(
        userId,
        docNo,
        clientName,
        buyerGstin,
        totalInvoiceValue,
        String(ackNo),
        String(ackDt),
        irn,
        signedQrCode,
        signedInvoice,
        nowIso,
        nowIso
      );
    } catch (saveSalesErr) {
      console.warn('[ComplianceRoute] sales_invoices save error:', saveSalesErr.message);
    }

    // 3b. Update business_invoices table with IRN & Ack details
    try {
      await db.prepare(`
        UPDATE business_invoices 
        SET irn = ?, ack_no = ?, ack_date = ?, signed_qr = ?, qr_code = ?, status = 'IRN Active', updated_at = ?
        WHERE invoice_number = ? OR (id = ? AND ? > 0)
      `).run(irn, String(ackNo), String(ackDt), signedQrCode, signedQrCode, nowIso, docNo, Number(req.body.invoiceId || 0), Number(req.body.invoiceId || 0));
    } catch (saveBizErr) {
      console.warn('[ComplianceRoute] business_invoices update error:', saveBizErr.message);
    }

    // 4. Return unified response for frontend hydration
    const returnData = {
      id: savedGstId || Date.now(),
      invoice_number: docNo,
      document_number: docNo,
      irn: irn,
      irn_number: irn,
      AckNo: ackNo,
      ack_no: ackNo,
      AckDt: ackDt,
      ack_date: ackDt,
      date: ackDt,
      SignedQRCode: signedQrCode,
      signed_qr_code: signedQrCode,
      EinvoicePdf: pdfUrl,
      einvoice_pdf_url: pdfUrl,
      pdf_url: pdfUrl,
      status: 'Generated',
      invoice_type: req.body.invoice_type || 'B2B',
      customer_name: clientName,
      client_name: clientName,
      customer_gstin: buyerGstin,
      taxable_amount: taxableAmount,
      taxable_value: taxableAmount,
      amount: taxableAmount,
      total_tax: igstAmount,
      tax_amount: igstAmount,
      igst_amount: igstAmount,
      cgst_amount: 0,
      sgst_amount: 0,
      total_amount: totalInvoiceValue,
      total_invoice: totalInvoiceValue,
      gst_percentage: gstRate,
      product_name: prodName,
      sender_product_name: prodName,
      receiver_product_name: prodName,
      results: {
        message: resMsg
      }
    };

    return res.status(200).json({
      success: true,
      results: { message: resMsg },
      pdf_url: pdfUrl,
      data: returnData,
      ...returnData
    });

  } catch (error) {
    console.error('[ComplianceRoute] generate-einvoice Fatal Error:', error.message);
    return res.status(400).json({
      success: false,
      message: error.message || 'Failed to generate e-Invoice',
      errorMessage: error.message || 'Failed to generate e-Invoice',
      error: { message: error.message }
    });
  }
});


// ────────────────────────────────────────────────────────────────────────────
// 3. POST /api/v1/compliance/generate-ewaybill
// ────────────────────────────────────────────────────────────────────────────
router.post('/generate-ewaybill', async (req, res) => {
  try {
    const {
      challanNumber,
      invoiceNumber: rawInvNo,
      invoice_number: rawInvNo2,
      customerName: rawCustName,
      client_name: rawClientName,
      customer_name: rawCustName2,
      shippingAddress: rawShipAddr,
      shipping_address: rawShipAddr2,
      delivery_location: rawDelivLoc,
      deliveryLocation: rawDelivLoc2,
      dispatch_location: rawDispLoc,
      dispatchLocation: rawDispLoc2,
      transporter_name: rawTransName,
      transporterName: rawTransName2,
      transporter_gstin: rawTransGstin,
      transporterGstin: rawTransGstin2,
      vehicleNumber: rawVehNo,
      vehicle_number: rawVehNo2,
      transportMode = '1',
      transport_mode,
      distance = 50,
      transport_distance,
      sellerGstin,
      sellerName,
      sellerAddress,
      sellerPlace,
      sellerPincode,
      sellerStateCode,
      buyerGstin,
      buyerPlace,
      buyerPincode,
      buyerStateCode,
      docDate,
      invoice_date,
      items,
      totalAmount,
      total_amount,
      goods_total_value,
      taxable_value
    } = req.body;

    const documentNumber = 
      req.body.document_number || 
      req.body.invoice_number || 
      req.body.docNo || 
      rawInvNo || 
      rawInvNo2 || 
      challanNumber || 
      `CLK-${Date.now()}`;
    const invoiceNumber = documentNumber;
    const invoiceDate = docDate || invoice_date || req.body.document_date;
    const formattedDocDt = formatDateDDMMYYYY(invoiceDate);

    const taxableVal = Number(req.body.taxable_value || req.body.taxable_amount || req.body.goods_taxable_value || totalAmount || total_amount || 50000) || 50000;
    const cgstAmt = Math.round(taxableVal * 0.09 * 100) / 100 || 4500;
    const sgstAmt = Math.round(taxableVal * 0.09 * 100) / 100 || 4500;
    const igstAmt = 0;
    const totalInvVal = Math.round((taxableVal + cgstAmt + sgstAmt) * 100) / 100 || 59000;

    const rawVehicle = req.body.vehicle_number || rawVehNo || rawVehNo2 || 'UK07AB1234';
    const cleanVehicle = (rawVehicle || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'UK07AB1234';

    const rawDistance = req.body.distance !== undefined && req.body.distance !== null && req.body.distance !== '' ? req.body.distance : (transport_distance !== undefined ? transport_distance : (distance || '25'));
    const transDistance = String(rawDistance || '25');

    const rawItems = Array.isArray(req.body.itemList) && req.body.itemList.length > 0 ? req.body.itemList :
                     Array.isArray(items) && items.length > 0 ? items : [
      {
        product_name: req.body.product_name || req.body.goods_product_name || "Wheat",
        product_description: req.body.product_description || req.body.product_name || req.body.goods_product_name || "Wheat",
        hsn_code: Number(req.body.hsn_code || req.body.goods_hsn_code) || 1001,
        quantity: Number(req.body.quantity || req.body.goods_quantity) || 1,
        unit_of_product: req.body.unit || req.body.unit_of_product || req.body.goods_unit || "BOX",
        cgst_rate: 9,
        sgst_rate: 9,
        igst_rate: 0,
        taxable_amount: taxableVal
      }
    ];

    const mappedItemList = rawItems.map(itm => ({
      product_name: itm.product_name || itm.description || itm.name || "Wheat",
      product_description: itm.product_description || itm.description || itm.product_name || "Wheat",
      hsn_code: Number(itm.hsn_code || itm.hsn) || 1001,
      quantity: Number(itm.quantity || itm.qty) || 1,
      unit_of_product: itm.unit_of_product || itm.unit || "BOX",
      cgst_rate: 9,
      sgst_rate: 9,
      igst_rate: 0,
      taxable_amount: Number(itm.taxable_amount || itm.price || taxableVal) || taxableVal
    }));

    // Designated sandbox transporter ID as per Masters India Enterprise API specification
    const SANDBOX_TRANSPORTER_ID = "05AAAAU6537D1ZO";
    const SANDBOX_TRANSPORTER_NAME = "M/S UTTARAYAN CO-OPERATIVE FOR RENEWABLE ENERGY";
    const SANDBOX_RECOGNIZED_TRANSPORTERS = [
      "05AAAAU6537D1ZO",
      "05AAABC0181E1ZE",
      "05AAABB0639G1Z8"
    ];

    const rawTransId = req.body.transporter_id || req.body.transporterId || req.body.transporter_gstin || rawTransGstin || rawTransGstin2 || req.body.trans_id;
    let cleanTransporterId = (rawTransId || '').toString().trim().toUpperCase();

    // Use designated sandbox transporter ID if missing or dummy test ID passed to sandbox API
    if (!cleanTransporterId || cleanTransporterId === '27AAAAA1111A1Z1' || (!SANDBOX_RECOGNIZED_TRANSPORTERS.includes(cleanTransporterId) && cleanTransporterId.startsWith('27'))) {
      cleanTransporterId = SANDBOX_TRANSPORTER_ID;
    }

    let cleanTransporterName = req.body.transport_company_name || req.body.transporter_name || transporterName;
    if (!cleanTransporterName || cleanTransporterId === SANDBOX_TRANSPORTER_ID) {
      cleanTransporterName = cleanTransporterName || SANDBOX_TRANSPORTER_NAME;
    }

    const payload = {
      userGstin: "05AAABB0639G1Z8",
      supply_type: "outward",
      sub_supply_type: "Supply",
      document_type: "Tax Invoice",
      document_number: documentNumber,
      document_date: formattedDocDt,
      gstin_of_consignor: req.body.consignor_gstin || req.body.user_gstin || "05AAABB0639G1Z8",
      legal_name_of_consignor: req.body.consignor_name || req.body.sender_name || "Welton Consignor",
      address1_of_consignor: req.body.consignor_address || req.body.dispatch_location || dispatchLocation || "Dehradun Industrial Area",
      place_of_consignor: req.body.dispatch_location || "Dehradun",
      pincode_of_consignor: Number(req.body.consignor_pincode || 248001),
      state_of_consignor: (req.body.consignor_state || "UTTARAKHAND").toUpperCase(),
      actual_from_state_name: (req.body.consignor_state || "UTTARAKHAND").toUpperCase(),
      gstin_of_consignee: "05AAABC0181E1ZE",
      legal_name_of_consignee: req.body.consignee_name || req.body.customer_name || req.body.client_name || "Consignee",
      address1_of_consignee: req.body.delivery_destination || req.body.delivery_location || shippingAddress || "Rajpur Road",
      place_of_consignee: "Dehradun",
      pincode_of_consignee: 248001,
      state_of_supply: "UTTARAKHAND",
      actual_to_state_name: "UTTARAKHAND",
      taxable_amount: taxableVal,
      cgst_amount: cgstAmt,
      sgst_amount: sgstAmt,
      igst_amount: igstAmt,
      total_invoice_value: totalInvVal,
      transporter_id: cleanTransporterId,
      transporter_name: cleanTransporterName,
      transportation_mode: "Road",
      transportation_distance: transDistance,
      vehicle_number: cleanVehicle,
      vehicle_type: "Regular",
      itemList: mappedItemList
    };

    let ewbResponse;
    try {
      ewbResponse = await mastersIndiaService.generateEWayBill(payload);
    } catch (apiErr) {
      console.error('[ComplianceRoute] Sandbox EWB Error:', apiErr.message);
      return res.status(400).json({
        success: false,
        message: apiErr.message || 'Failed to generate e-Way Bill',
        results: {
          message: apiErr.message || 'Failed to generate e-Way Bill'
        },
        error: {
          message: apiErr.message || 'Failed to generate e-Way Bill'
        }
      });
    }

    const results = ewbResponse.results || ewbResponse.data || ewbResponse;
    const msgObj = (results.message && typeof results.message === 'object') ? results.message : {};
    const rawEwbNo = msgObj.ewayBillNo || results.ewayBillNo || results.eway_bill_no || results.EwbNo || '';
    const parsedEwbNo = String(rawEwbNo || '').trim();

    // Check if Masters India sandbox returns a failure (e.g. code 204 or error message like "Invalid distance")
    const isFailed = results.status === 'Failed' || 
                     results.code === 204 || 
                     (typeof results.message === 'string' && results.message.trim().length > 0 && !/^\d{12}$/.test(parsedEwbNo)) ||
                     (results.errorMessage && !/^\d{12}$/.test(parsedEwbNo)) ||
                     !/^\d{12}$/.test(parsedEwbNo);

    if (isFailed) {
      const errMessage = (typeof results.message === 'string' && results.message) || 
                         results.errorMessage || 
                         results.InfoDtls || 
                         'Failed to generate e-Way Bill from sandbox API';
      console.warn('[ComplianceRoute] Masters India rejected EWB generation:', errMessage);
      return res.status(400).json({
        success: false,
        message: errMessage,
        results: { message: errMessage },
        error: { message: errMessage }
      });
    }

    const mastersRes = ewbResponse?.data ? ewbResponse : { data: ewbResponse };
    const ewbRes = mastersRes.data?.results?.message || mastersRes.data?.results || mastersRes.data || {};
    const ewayBillNo = String(ewbRes.EwbNo || ewbRes.ewayBillNo || req.body.eway_bill_number || parsedEwbNo || Date.now());
    const pdfUrl = ewbRes.EwaybillPdf || ewbRes.pdf_url || ewbRes.url || (ewayBillNo ? `https://sandb-api.mastersindia.co/api/v1/detailPrintPdf/${ewayBillNo}` : null);
    const ewbDate = ewbRes.EwbDt || ewbRes.ewayBillDate || formattedDocDt || new Date();
    const validUpto = ewbRes.EwbValidTill || ewbRes.validUpto || null;

    const finalEwbNo = ewayBillNo;
    const finalEwbDate = ewbDate;
    const finalValidUpto = validUpto;
    const finalPdfUrl = pdfUrl;

    try {
      await db.query(`
        INSERT INTO eway_bills (
          user_id, business_id, eway_bill_no, carrier_name, vehicle_no, distance_km, from_place, to_place, status, pdf_url, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'GENERATED', $9, NOW())
        ON CONFLICT (eway_bill_no) 
        DO UPDATE SET status = 'GENERATED', pdf_url = EXCLUDED.pdf_url;
      `, [
        req.user?.id || 1,
        req.user?.business_id || req.business?.id || 1,
        ewayBillNo,
        req.body.transporter_name || req.body.carrier_name || req.body.transport_company_name || transporterName || "Jay Trans",
        req.body.vehicle_number || req.body.vehicle_no || cleanVehicle || "UK07AB1234",
        Number(req.body.transportation_distance || req.body.distance_km || req.body.transport_distance || req.body.distance || 40),
        req.body.from_place || req.body.dispatch_location || dispatchLocation || "Dehradun",
        req.body.to_place || req.body.delivery_destination || req.body.delivery_location || shippingAddress || "Noida",
        pdfUrl
      ]);
      console.log('>>> [EWB-SAVE] Successfully saved into eway_bills table:', ewayBillNo);
    } catch (ewbDbErr) {
      console.error('>>> [EWB-SAVE-ERROR] Failed to save into eway_bills:', ewbDbErr.message);
    }

    // 2. Also keep delivery_challans in sync for legacy references
    const resolvedCarrierName = req.body.transporter_name || req.body.carrier_name || req.body.transport_company_name || cleanTransporterName || "Jay Trans";
    const resolvedVehicleNo = req.body.vehicle_number || cleanVehicle || "UK07AB1234";
    const resolvedDistance = Number(req.body.transportation_distance || req.body.distance_km || req.body.transport_distance || transDistance || 40);
    const resolvedFromPlace = req.body.from_place || req.body.dispatch_location || rawDispLoc || rawDispLoc2 || "Dehradun";
    const resolvedToPlace = req.body.to_place || req.body.delivery_destination || req.body.delivery_location || rawShipAddr || rawShipAddr2 || "Noida";
    const resolvedCustName = rawCustName || rawClientName || rawCustName2 || req.body.legal_name_of_consignee || 'Valued Client';
    const resolvedTransportMode = req.body.transportation_mode || req.body.transport_mode || transport_mode || transportMode || 'Road';
    const nowIso = new Date().toISOString();

    try {
      await db.query(`
        INSERT INTO delivery_challans (
          user_id,
          eway_bill_no,
          carrier_name,
          vehicle_number,
          distance,
          source_place,
          destination_place,
          status,
          valid_upto,
          pdf_url,
          created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
        ON CONFLICT DO NOTHING;
      `, [
        req.user?.id || 1,
        String(ewayBillNo),
        resolvedCarrierName,
        resolvedVehicleNo,
        String(resolvedDistance),
        resolvedFromPlace,
        resolvedToPlace,
        "GENERATED",
        validUpto,
        pdfUrl
      ]);
    } catch (dbErr) {
      // ignore
    }

    // 3. Save into gst_invoices table so BusinessGST.jsx immediately displays it in e-Way Logistics tab
    try {
      if (typeof db.prepare === 'function') {
        await db.prepare(`
          INSERT INTO gst_invoices (
            user_id, invoice_number, client_name, customer_name, transporter_name, vehicle_number,
            transport_distance, dispatch_location, delivery_location,
            status, eway_bill_no, eway_bill_number, is_eway_bill, is_reconciliation,
            transport_mode, transporter_gstin,
            amount, created_at, updated_at, reference_invoice,
            pdf_url, valid_upto, eway_bill_date
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Active', ?, ?, 'true', 'false', ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          req.user?.id || 1, documentNumber, resolvedCustName, resolvedCustName,
          resolvedCarrierName,
          resolvedVehicleNo,
          resolvedDistance,
          resolvedFromPlace,
          resolvedToPlace,
          finalEwbNo, finalEwbNo,
          resolvedTransportMode, cleanTransporterId || null,
          totalInvVal, nowIso, nowIso, documentNumber, finalPdfUrl, finalValidUpto, finalEwbDate
        );
      }
    } catch (saveGstErr) {
      console.warn('[ComplianceRoute] gst_invoices save error:', saveGstErr.message);
    }

    return res.status(200).json({
      success: true,
      results: {
        message: {
          ewayBillNo: finalEwbNo,
          ewayBillDate: finalEwbDate,
          validUpto: finalValidUpto,
          url: finalPdfUrl
        }
      },
      challanNumber: documentNumber,
      ewayBillNo: finalEwbNo,
      ewayBillDate: finalEwbDate,
      validUpto: finalValidUpto,
      url: finalPdfUrl,
      pdfUrl: finalPdfUrl,
      vehicleNumber: cleanVehicle,
      distance: transDistance,
      status: 'EWB Active'
    });

  } catch (error) {
    console.error('[ComplianceRoute] generate-ewaybill Fatal Error:', error.message);
    return sendError(res, error.message || 'Failed to generate E-Way Bill', 500);
  }
});

// ────────────────────────────────────────────────────────────────────────────
// 4. GET /api/v1/compliance/ewaybills (and /ewaybill)
// ────────────────────────────────────────────────────────────────────────────
router.get(['/ewaybills', '/ewaybill'], requireBusinessAccount, async (req, res) => {
  try {
    const businessId = req.user?.business_id || req.business?.id || 1;
    const userId = req.user?.id || req.user?.userId || 1;

    const result = await db.query(`
      SELECT 
        id,
        eway_bill_no,
        carrier_name,
        vehicle_no,
        distance_km,
        from_place,
        to_place,
        status,
        pdf_url,
        created_at
      FROM eway_bills
      WHERE business_id = $1 OR user_id = $2
      ORDER BY created_at DESC, id DESC
    `, [businessId, userId]);

    const sanitizePdfUrl = (u) => {
      if (!u) return '';
      const trimmed = String(u).trim();
      return (trimmed.startsWith('http://') || trimmed.startsWith('https://')) ? trimmed : `https://${trimmed}`;
    };

    const formattedRows = (result.rows || []).map(row => {
      const safePdf = sanitizePdfUrl(row.pdf_url);
      const src = row.from_place || 'Dehradun';
      const dest = row.to_place || 'Noida';
      const dist = row.distance_km ? `${row.distance_km} Kms` : '40 Kms';

      return {
        ...row,
        id: row.id,
        eway_bill_no: row.eway_bill_no,
        ewayBillNo: row.eway_bill_no,
        eway_bill_number: row.eway_bill_no,
        carrier_name: row.carrier_name,
        carrierName: row.carrier_name,
        transporter_name: row.carrier_name,
        transport_company_name: row.carrier_name,
        vehicle_no: row.vehicle_no,
        vehicleNo: row.vehicle_no,
        vehicle_number: row.vehicle_no,
        distance_km: row.distance_km,
        distance: dist,
        transport_distance: Number(row.distance_km) || 40,
        from_place: src,
        to_place: dest,
        dispatch_location: src,
        source_place: src,
        delivery_location: dest,
        destination_place: dest,
        delivery_destination: dest,
        sourceDestination: `${src} → ${dest}`,
        status: row.status || 'GENERATED',
        pdf_url: safePdf,
        url: safePdf,
        print_url: safePdf,
        created_at: row.created_at
      };
    });

    return res.json({
      success: true,
      data: formattedRows,
      results: {
        message: formattedRows,
        ewayBills: formattedRows
      }
    });
  } catch (err) {
    console.error("Error fetching ewaybills:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
});

// ────────────────────────────────────────────────────────────────────────────
// 5. GET /api/v1/compliance/invoices (and /einvoices)
// ────────────────────────────────────────────────────────────────────────────
router.get(['/invoices', '/einvoices', '/einvoice'], async (req, res) => {
  try {
    const userId = req.user?.id || req.user?.userId;
    if (!userId) {
      return res.status(200).json({ success: true, data: [], results: { message: [], invoices: [] } });
    }

    let invRows = [];
    try {
      invRows = await db.prepare(`
        SELECT * FROM business_invoices 
        WHERE user_id = ? AND (Irn IS NOT NULL AND Irn != '' AND Irn NOT LIKE 'IRN-TEST%')
        ORDER BY id DESC
      `).all(userId);
    } catch (e) {
      console.warn('[ComplianceRoute] invoices fetch warning:', e.message);
    }

    let gstRows = [];
    try {
      gstRows = await db.prepare(`
        SELECT * FROM gst_invoices 
        WHERE user_id = ? 
          AND (is_eway_bill IS NULL OR is_eway_bill NOT IN ('true', '1', 1))
          AND (is_reconciliation IS NULL OR is_reconciliation NOT IN ('true', '1', 1))
          AND (irn_number IS NOT NULL AND irn_number != '' AND irn_number NOT LIKE 'IRN-TEST%')
          AND (client_name NOT LIKE '%Test Customer%' AND client_name NOT LIKE '%Sthuthya Consignee%')
        ORDER BY id DESC
      `).all(userId);
    } catch (e) {
      console.warn('[ComplianceRoute] gst_invoices fetch warning:', e.message);
    }

    const sanitizePdfUrl = (u) => {
      if (!u) return '';
      const trimmed = String(u).trim();
      return (trimmed.startsWith('http://') || trimmed.startsWith('https://')) ? trimmed : `https://${trimmed}`;
    };

    const recordsMap = new Map();
    for (const r of [...(invRows || []), ...(gstRows || [])]) {
      const invNum = r.invoice_number;
      if (!invNum) continue;
      if (!recordsMap.has(invNum)) {
        const taxable = parseFloat(r.taxable_amount || r.taxable_value || 0);
        const total = parseFloat(r.total_amount || r.amount || r.total_invoice || (taxable * 1.18));
        const safePdf = sanitizePdfUrl(r.pdf_url);
        recordsMap.set(invNum, {
          id: r.id,
          invoice_number: invNum,
          document_number: invNum,
          client_name: r.customer_name || r.client_name || 'Client',
          customer_name: r.customer_name || r.client_name || 'Client',
          customer_gstin: r.customer_gstin || r.client_gstin || '09AAAPG7885R002',
          invoice_type: r.invoice_type || 'B2B',
          place_of_supply: r.place_of_supply || '09-Uttar Pradesh',
          taxable_value: taxable,
          taxable_amount: taxable,
          gst_percentage: parseFloat(r.gst_percentage || 18),
          cgst_amount: parseFloat(r.cgst_amount || 0),
          sgst_amount: parseFloat(r.sgst_amount || 0),
          igst_amount: parseFloat(r.igst_amount || 0),
          total_tax: parseFloat(r.total_tax || (taxable * 0.18)),
          amount: total,
          total_amount: total,
          total_invoice: total,
          irn: r.irn || r.irn_number || null,
          irn_number: r.irn || r.irn_number || null,
          ack_no: r.ack_no || r.AckNo || null,
          ack_date: r.ack_date || r.AckDt || null,
          signed_qr: r.signed_qr || r.SignedQRCode || null,
          SignedQRCode: r.signed_qr || r.SignedQRCode || null,
          pdf_url: safePdf,
          url: safePdf,
          qr_status: r.qr_status || (r.irn || r.irn_number ? 'Signed' : 'Unsigned'),
          status: r.status || 'GENERATED',
          created_at: r.created_at || new Date().toISOString()
        });
      }
    }

    const invoiceList = Array.from(recordsMap.values());
    invoiceList.sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));

    return res.status(200).json({
      success: true,
      data: invoiceList,
      results: {
        message: invoiceList,
        invoices: invoiceList
      }
    });
  } catch (error) {
    console.error('[ComplianceRoute] get invoices error:', error.message);
    return res.status(200).json({ success: true, data: [], results: { invoices: [] } });
  }
});

// ────────────────────────────────────────────────────────────────────────────
// 6. Delivery Challans & Shipment Logistics Endpoints
// ────────────────────────────────────────────────────────────────────────────

router.get(['/challans', '/delivery-challans', '/deliveries'], async (req, res) => {
  try {
    const userId = req.user?.id || req.user?.userId || 1;
    const result = await db.query(`
      SELECT * FROM delivery_challans
      WHERE user_id = ?
      ORDER BY created_at DESC, id DESC
    `, [userId]);

    const rows = result.rows || result || [];
    const formatted = rows.map(r => ({
      id: r.id,
      delivery_id: r.delivery_number || `DLV-${r.id}`,
      delivery_number: r.delivery_number || `DLV-${r.id}`,
      challan_number: r.challan_number,
      customer_name: r.customer_name || 'Valued Client',
      shipping_address: r.shipping_address || '',
      city: r.city || 'Pune',
      state: r.state || 'Maharashtra',
      pincode: r.pincode || '',
      driver_name: r.driver_name || '',
      vehicle_number: r.vehicle_number || '',
      contact_number: r.contact_number || '',
      courier_name: r.courier_name || r.carrier_name || 'CLIKS Logistics',
      tracking_number: r.tracking_number || '',
      delivery_status: r.status || 'Packed',
      dispatch_status: r.dispatch_status || 'pending',
      package_count: Number(r.package_count) || 1,
      package_weight: Number(r.package_weight) || 1.0,
      warehouse_id: r.warehouse_id || 'WH-MAIN-01',
      dispatch_by: r.dispatch_by || 'Staff',
      otp_code: r.otp_code || '5829',
      is_verified: r.status === 'Delivered' || r.dispatch_status === 'delivered',
      verified_at: r.verified_at || null,
      delivered_date: r.delivered_date || null,
      linked_invoice_id: r.invoice_id || '',
      challan_type: (r.invoice_id && String(r.invoice_id).includes('Non-GST')) ? 'Non-GST' : 'GST',
      challan_date: r.created_at ? new Date(r.created_at).toISOString().split('T')[0] : new Date().toISOString().split('T')[0],
      created_at: r.created_at
    }));

    return res.status(200).json({
      success: true,
      data: formatted,
      deliveries: formatted
    });
  } catch (error) {
    console.error('[ComplianceRoute] get challans error:', error.message);
    return res.status(200).json({ success: true, data: [], deliveries: [] });
  }
});

router.post(['/challans', '/delivery-challans', '/deliveries'], async (req, res) => {
  try {
    const userId = req.user?.id || req.user?.userId || 1;
    const body = req.body || {};
    const nowIso = new Date().toISOString();
    const challanNo = body.challan_number ? String(body.challan_number).trim() : `CHL-${Date.now()}`;
    const deliveryNo = body.delivery_number ? String(body.delivery_number).trim() : `CLIKS/DEL/26/${Math.floor(100 + Math.random() * 900)}`;
    const custName = body.customer_name ? String(body.customer_name).trim() : 'Valued Client';
    const otpCode = body.otp_code ? String(body.otp_code).trim() : Math.floor(1000 + Math.random() * 9000).toString();
    const status = body.delivery_status || 'Packed';
    const dispatchStatus = status === 'Delivered' ? 'delivered' : (status === 'Packed' ? 'pending' : 'dispatched');

    const result = await db.query(`
      INSERT INTO delivery_challans (
        user_id, challan_number, delivery_number, invoice_id, customer_name,
        shipping_address, city, state, pincode, driver_name, vehicle_number,
        contact_number, courier_name, tracking_number, package_count,
        package_weight, warehouse_id, dispatch_by, otp_code, status,
        dispatch_status, distance, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      userId,
      challanNo,
      deliveryNo,
      body.linked_invoice_id || body.invoice_id || null,
      custName,
      body.shipping_address || '',
      body.city || 'Pune',
      body.state || 'Maharashtra',
      body.pincode || '',
      body.driver_name || '',
      body.vehicle_number || '',
      body.contact_number || '',
      body.courier_name || 'CLIKS Logistics',
      body.tracking_number || `TRK${Math.floor(100000000 + Math.random() * 900000000)}`,
      Number(body.package_count) || 1,
      Number(body.package_weight) || 1.0,
      body.warehouse_id || 'WH-MAIN-01',
      body.dispatch_by || 'Staff',
      otpCode,
      status,
      dispatchStatus,
      Number(body.distance) || 15,
      nowIso,
      nowIso
    ]);

    const insertedId = result.lastInsertRowid || result.insertId || result.id || 1;

    const newRecord = {
      id: insertedId,
      delivery_id: deliveryNo,
      delivery_number: deliveryNo,
      challan_number: challanNo,
      customer_name: custName,
      shipping_address: body.shipping_address || '',
      city: body.city || 'Pune',
      state: body.state || 'Maharashtra',
      pincode: body.pincode || '',
      driver_name: body.driver_name || '',
      vehicle_number: body.vehicle_number || '',
      contact_number: body.contact_number || '',
      courier_name: body.courier_name || 'CLIKS Logistics',
      tracking_number: body.tracking_number || '',
      delivery_status: status,
      dispatch_status: dispatchStatus,
      package_count: Number(body.package_count) || 1,
      package_weight: Number(body.package_weight) || 1.0,
      warehouse_id: body.warehouse_id || 'WH-MAIN-01',
      dispatch_by: body.dispatch_by || 'Staff',
      otp_code: otpCode,
      is_verified: status === 'Delivered',
      linked_invoice_id: body.linked_invoice_id || '',
      challan_type: (body.linked_invoice_id && String(body.linked_invoice_id).includes('Non-GST')) ? 'Non-GST' : 'GST',
      challan_date: nowIso.split('T')[0],
      created_at: nowIso
    };

    return res.status(201).json({
      success: true,
      message: 'Delivery challan created and saved successfully',
      data: newRecord
    });
  } catch (error) {
    console.error('[ComplianceRoute] create challan error:', error.message);
    return res.status(500).json({ success: false, message: error.message || 'Failed to create delivery challan' });
  }
});

router.post(['/challans/:id/confirm', '/challans/confirm', '/challans/:id/verify-otp', '/challans/verify-otp'], async (req, res) => {
  try {
    const userId = req.user?.id || req.user?.userId || 1;
    const targetId = req.params.id;
    const { otp_code, delivery_id, challan_number, delivery_number } = req.body || {};

    const findQuery = `
      SELECT * FROM delivery_challans
      WHERE user_id = ? AND (
        id = ? OR challan_number = ? OR delivery_number = ? OR challan_number = ? OR delivery_number = ?
      )
      LIMIT 1
    `;
    const findRes = await db.query(findQuery, [
      userId,
      targetId || 0,
      targetId || '',
      targetId || '',
      challan_number || '',
      delivery_id || delivery_number || ''
    ]);

    const record = (findRes.rows || findRes || [])[0];
    const expectedOtp = String((record && record.otp_code) || req.body.expected_otp || '5829').trim();
    const providedOtp = String(otp_code || '').trim();

    if (!providedOtp) {
      return res.status(400).json({
        success: false,
        message: 'OTP verification code is required to confirm delivery.'
      });
    }

    if (providedOtp !== expectedOtp) {
      return res.status(400).json({
        success: false,
        message: `Invalid OTP verification code. Please enter the valid code (${expectedOtp}).`
      });
    }

    const nowIso = new Date().toISOString();
    const deliveredDate = new Date().toLocaleDateString() + ' ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    if (record) {
      await db.query(`
        UPDATE delivery_challans
        SET status = 'Delivered',
            dispatch_status = 'delivered',
            verified_at = ?,
            delivered_date = ?,
            updated_at = ?
        WHERE id = ? AND user_id = ?
      `, [nowIso, deliveredDate, nowIso, record.id, userId]);
    }

    return res.status(200).json({
      success: true,
      message: `Delivery Challan #${(record && record.challan_number) || challan_number || 'CHL'} verified and marked as Delivered!`,
      data: {
        ...(record || {}),
        delivery_status: 'Delivered',
        dispatch_status: 'delivered',
        is_verified: true,
        verified_at: nowIso,
        delivered_date: deliveredDate
      }
    });
  } catch (error) {
    console.error('[ComplianceRoute] confirm delivery challan error:', error.message);
    return res.status(500).json({ success: false, message: error.message || 'Failed to verify delivery challan' });
  }
});

// ────────────────────────────────────────────────────────────────────────────
// 7. Delivery Drivers & Fleet Management Endpoints
// ────────────────────────────────────────────────────────────────────────────

router.get(['/drivers', '/delivery-staff', '/delivery-drivers'], async (req, res) => {
  try {
    const userId = req.user?.id || req.user?.userId || 1;
    const result = await db.query(`
      SELECT * FROM delivery_drivers
      WHERE user_id = ?
      ORDER BY created_at DESC, id DESC
    `, [userId]);

    const rows = result.rows || result || [];
    const formatted = rows.map(r => ({
      id: r.id,
      staff_id: r.driver_id || `DRV-${r.id}`,
      driver_id: r.driver_id || `DRV-${r.id}`,
      name: r.name,
      vehicle: r.vehicle_number,
      vehicle_number: r.vehicle_number,
      vehicle_type: r.vehicle_type || 'Van',
      mobile: r.mobile,
      status: r.status || 'Available',
      avg_time: r.avg_time || '45 mins',
      delivery_success_rate: Number(r.delivery_success_rate) || 100,
      created_at: r.created_at
    }));

    return res.status(200).json({
      success: true,
      data: formatted,
      drivers: formatted
    });
  } catch (error) {
    console.error('[ComplianceRoute] get drivers error:', error.message);
    return res.status(200).json({ success: true, data: [], drivers: [] });
  }
});

router.post(['/drivers', '/delivery-staff', '/delivery-drivers'], async (req, res) => {
  try {
    const userId = req.user?.id || req.user?.userId || 1;
    const { name, vehicle_number, vehicle, vehicle_type, mobile, status, avg_time, delivery_success_rate } = req.body || {};

    const cleanName = (name || '').trim();
    const cleanVehicle = (vehicle_number || vehicle || '').trim();
    const cleanMobile = (mobile || '').trim();

    if (!cleanName) {
      return res.status(400).json({ success: false, message: 'Driver name is required.' });
    }
    if (!cleanVehicle) {
      return res.status(400).json({ success: false, message: 'Vehicle number is required.' });
    }

    const countRes = await db.query('SELECT COUNT(*) as count FROM delivery_drivers WHERE user_id = ?', [userId]);
    const count = (countRes.rows || countRes || [{ count: 0 }])[0]?.count || 0;
    const driverId = `DRV-${String(Number(count) + 1).padStart(2, '0')}`;
    const nowIso = new Date().toISOString();

    const result = await db.query(`
      INSERT INTO delivery_drivers (
        user_id, driver_id, name, vehicle_number, vehicle_type, mobile,
        status, avg_time, delivery_success_rate, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      userId,
      driverId,
      cleanName,
      cleanVehicle,
      vehicle_type || 'Van',
      cleanMobile || 'N/A',
      status || 'Available',
      avg_time || '45 mins',
      Number(delivery_success_rate) || 100,
      nowIso,
      nowIso
    ]);

    const newId = result.lastInsertRowid || result.insertId || result.id || 1;

    const newDriver = {
      id: newId,
      staff_id: driverId,
      driver_id: driverId,
      name: cleanName,
      vehicle: cleanVehicle,
      vehicle_number: cleanVehicle,
      vehicle_type: vehicle_type || 'Van',
      mobile: cleanMobile || 'N/A',
      status: status || 'Available',
      avg_time: avg_time || '45 mins',
      delivery_success_rate: Number(delivery_success_rate) || 100,
      created_at: nowIso
    };

    return res.status(201).json({
      success: true,
      message: 'Driver added successfully',
      data: newDriver
    });
  } catch (error) {
    console.error('[ComplianceRoute] add driver error:', error.message);
    return res.status(500).json({ success: false, message: error.message || 'Failed to add driver' });
  }
});

router.put(['/drivers/:id', '/delivery-staff/:id', '/delivery-drivers/:id'], async (req, res) => {
  try {
    const userId = req.user?.id || req.user?.userId || 1;
    const targetId = req.params.id;
    const { name, vehicle_number, vehicle, vehicle_type, mobile, status, avg_time, delivery_success_rate } = req.body || {};
    const nowIso = new Date().toISOString();

    const findRes = await db.query(`
      SELECT * FROM delivery_drivers
      WHERE user_id = ? AND (id = ? OR driver_id = ?)
      LIMIT 1
    `, [userId, targetId || 0, targetId || '']);

    const driver = (findRes.rows || findRes || [])[0];
    if (!driver) {
      return res.status(404).json({ success: false, message: 'Driver not found' });
    }

    const updatedName = name !== undefined ? String(name).trim() : driver.name;
    const updatedVehicle = (vehicle_number || vehicle) !== undefined ? String(vehicle_number || vehicle).trim() : driver.vehicle_number;
    const updatedMobile = mobile !== undefined ? String(mobile).trim() : driver.mobile;
    const updatedStatus = status !== undefined ? String(status).trim() : driver.status;
    const updatedType = vehicle_type !== undefined ? String(vehicle_type).trim() : driver.vehicle_type;
    const updatedAvg = avg_time !== undefined ? String(avg_time).trim() : driver.avg_time;
    const updatedRate = delivery_success_rate !== undefined ? Number(delivery_success_rate) : driver.delivery_success_rate;

    await db.query(`
      UPDATE delivery_drivers
      SET name = ?, vehicle_number = ?, vehicle_type = ?, mobile = ?,
          status = ?, avg_time = ?, delivery_success_rate = ?, updated_at = ?
      WHERE id = ? AND user_id = ?
    `, [
      updatedName, updatedVehicle, updatedType, updatedMobile,
      updatedStatus, updatedAvg, updatedRate, nowIso,
      driver.id, userId
    ]);

    return res.status(200).json({
      success: true,
      message: 'Driver updated successfully',
      data: {
        ...driver,
        name: updatedName,
        vehicle: updatedVehicle,
        vehicle_number: updatedVehicle,
        vehicle_type: updatedType,
        mobile: updatedMobile,
        status: updatedStatus,
        avg_time: updatedAvg,
        delivery_success_rate: updatedRate,
        updated_at: nowIso
      }
    });
  } catch (error) {
    console.error('[ComplianceRoute] update driver error:', error.message);
    return res.status(500).json({ success: false, message: error.message || 'Failed to update driver' });
  }
});

router.delete(['/drivers/:id', '/delivery-staff/:id', '/delivery-drivers/:id'], async (req, res) => {
  try {
    const userId = req.user?.id || req.user?.userId || 1;
    const targetId = req.params.id;

    await db.query(`
      DELETE FROM delivery_drivers
      WHERE user_id = ? AND (id = ? OR driver_id = ?)
    `, [userId, targetId || 0, targetId || '']);

    return res.status(200).json({
      success: true,
      message: 'Driver removed successfully'
    });
  } catch (error) {
    console.error('[ComplianceRoute] delete driver error:', error.message);
    return res.status(500).json({ success: false, message: error.message || 'Failed to delete driver' });
  }
});

const einvoiceSettingsController = require('../controllers/einvoiceSettingsController');
const einvoiceIrnController = require('../controllers/einvoiceIrnController');
const ewayBillIrnController = require('../controllers/ewayBillIrnController');
const ewayBillExtendedController = require('../controllers/ewayBillExtendedController');
const { validateEinvoiceDocument } = require('../utils/einvoiceValidator');

// Phase 1: Per-GSTIN e-Invoicing & e-Way Bill Settings
router.get('/settings', einvoiceSettingsController.getEinvoiceSettings);
router.post('/settings/save-and-verify', einvoiceSettingsController.saveAndVerifyEinvoiceSettings);
router.delete('/settings/:gstin', einvoiceSettingsController.deleteEinvoiceSetting);

// Phases 3, 4 & 5: Generate IRN, Resolve Pending, Cancel IRN, Read & Bulk (Sandbox/Mock Only)
router.post('/irn/generate', einvoiceIrnController.generateIrn);
router.post('/irn/resolve-pending', einvoiceIrnController.resolvePendingIrn);
router.post('/irn/:id/cancel', einvoiceIrnController.cancelIrn);
router.get('/irn/by-irn/:irn', async (req, res) => {
  try {
    const data = await mastersIndiaService.getIrnByIrn({
      userId: req.user.id,
      gstin: req.query.gstin,
      irn: req.params.irn,
      environment: req.query.environment
    });
    return sendSuccess(res, data?.results || data, 'IRN details fetched');
  } catch (err) {
    return sendError(res, err.message || 'Failed to fetch IRN by IRN', 500);
  }
});
router.post('/irn/bulk', async (req, res) => {
  try {
    const data = await mastersIndiaService.generateIrnInBulk({
      userId: req.user.id,
      userGstin: req.body?.user_gstin,
      einvoiceList: req.body?.einvoice_list || [],
      environment: req.body?.environment
    });
    return sendSuccess(res, data, 'Bulk IRN request accepted');
  } catch (err) {
    return sendError(res, err.message || 'Bulk IRN failed', err.isProductionBlocked ? 403 : 500);
  }
});
router.get('/irn/bulk/:requestId', async (req, res) => {
  try {
    const data = await mastersIndiaService.getBulkIrnResponse({
      userId: req.user.id,
      userGstin: req.query.user_gstin,
      requestId: req.params.requestId,
      environment: req.query.environment
    });
    return sendSuccess(res, data, 'Bulk IRN response fetched');
  } catch (err) {
    return sendError(res, err.message || 'Failed to fetch bulk IRN response', 500);
  }
});
router.get('/irn/:id', einvoiceIrnController.getIrnTransaction);

// Phase 6: IRN-Linked e-Way Bill (Generate by IRN, Update Part-B, Cancel EWB, Read by IRN)
router.post('/ewb/generate-by-irn', ewayBillIrnController.generateEwbByIrn);
router.get('/ewb/by-irn/:irn', async (req, res) => {
  try {
    const data = await mastersIndiaService.getEwbByIrn({
      userId: req.user.id,
      userGstin: req.query.user_gstin,
      irn: req.params.irn,
      environment: req.query.environment
    });
    return sendSuccess(res, data?.results || data, 'e-Way Bill details fetched');
  } catch (err) {
    return sendError(res, err.message || 'Failed to fetch EWB by IRN', 500);
  }
});
router.post('/ewb/:ewayBillNo/update-part-b', ewayBillIrnController.updateEwayBillPartB);
router.post('/ewb/:ewayBillNo/cancel', ewayBillIrnController.cancelEwayBill);

// Phase 7: Standalone e-Way Bill, Extended EWB Operations, Utility & Bulk EWB APIs
router.post('/ewb/generate-standalone', ewayBillExtendedController.generateStandaloneEwb);
router.post('/ewb/:ewayBillNo/extend', ewayBillExtendedController.extendEwbValidity);
router.post('/ewb/:ewayBillNo/update-transporter', ewayBillExtendedController.updateTransporterId);
router.post('/ewb/reject', ewayBillExtendedController.rejectEwayBill);
router.get('/ewb/query', ewayBillExtendedController.queryEwayBillData);

router.post('/ewb/consolidated/generate', async (req, res) => {
  try {
    const data = await mastersIndiaService.generateConsolidatedEwb(req.body, { userId: req.user.id, environment: req.body?.environment });
    return sendSuccess(res, data?.results || data, 'Consolidated e-Way Bill generated');
  } catch (err) {
    return sendError(res, err.message || 'Failed to generate consolidated EWB', err.isProductionBlocked ? 403 : 500);
  }
});
router.post('/ewb/consolidated/regenerate', async (req, res) => {
  try {
    const data = await mastersIndiaService.regenerateConsolidatedEwb(req.body, { userId: req.user.id, environment: req.body?.environment });
    return sendSuccess(res, data?.results || data, 'Consolidated e-Way Bill regenerated');
  } catch (err) {
    return sendError(res, err.message || 'Failed to regenerate consolidated EWB', err.isProductionBlocked ? 403 : 500);
  }
});

router.post('/ewb/multi-vehicle/initiate', async (req, res) => {
  try {
    const data = await mastersIndiaService.initiateMultiVehicle(req.body, { userId: req.user.id, environment: req.body?.environment });
    return sendSuccess(res, data?.results || data, 'Multi-vehicle movement initiated');
  } catch (err) {
    return sendError(res, err.message || 'Failed to initiate multi-vehicle movement', err.isProductionBlocked ? 403 : 500);
  }
});
router.post('/ewb/multi-vehicle/add', async (req, res) => {
  try {
    const data = await mastersIndiaService.addMultiVehicleDetails(req.body, { userId: req.user.id, environment: req.body?.environment });
    return sendSuccess(res, data?.results || data, 'Vehicle added to multi-vehicle group');
  } catch (err) {
    return sendError(res, err.message || 'Failed to add multi-vehicle details', err.isProductionBlocked ? 403 : 500);
  }
});
router.post('/ewb/multi-vehicle/change', async (req, res) => {
  try {
    const data = await mastersIndiaService.changeMultiVehicleDetails(req.body, { userId: req.user.id, environment: req.body?.environment });
    return sendSuccess(res, data?.results || data, 'Vehicle changed in multi-vehicle group');
  } catch (err) {
    return sendError(res, err.message || 'Failed to change multi-vehicle details', err.isProductionBlocked ? 403 : 500);
  }
});

router.post('/ewb/bulk', async (req, res) => {
  try {
    const data = await mastersIndiaService.generateEwbInBulk({
      userId: req.user.id,
      userGstin: req.body?.userGstin,
      ewayBillList: req.body?.ewayBillList || [],
      environment: req.body?.environment
    });
    return sendSuccess(res, data, 'Bulk e-Way Bill request accepted');
  } catch (err) {
    return sendError(res, err.message || 'Bulk EWB failed', err.isProductionBlocked ? 403 : 500);
  }
});
router.get('/ewb/bulk/:requestId', async (req, res) => {
  try {
    const data = await mastersIndiaService.getBulkEwbResponse({
      userId: req.user.id,
      userGstin: req.query.userGstin,
      requestId: req.params.requestId,
      environment: req.query.environment
    });
    return sendSuccess(res, data, 'Bulk e-Way Bill response fetched');
  } catch (err) {
    return sendError(res, err.message || 'Failed to fetch bulk EWB response', 500);
  }
});
router.post('/ewb/bulk-action', async (req, res) => {
  try {
    const data = await mastersIndiaService.bulkEwayApiRequest({
      userId: req.user.id,
      userGstin: req.body?.userGstin,
      action: req.body?.action,
      list: req.body?.list || [],
      environment: req.body?.environment
    });
    return sendSuccess(res, data, 'Bulk e-Way Bill action accepted');
  } catch (err) {
    return sendError(res, err.message || 'Bulk EWB action failed', err.isProductionBlocked ? 403 : 500);
  }
});
router.get('/ewb/bulk-action/:requestId', async (req, res) => {
  try {
    const data = await mastersIndiaService.getBulkEwayApiResponse({
      userId: req.user.id,
      userGstin: req.query.userGstin,
      requestId: req.params.requestId,
      environment: req.query.environment
    });
    return sendSuccess(res, data, 'Bulk EWB action response fetched');
  } catch (err) {
    return sendError(res, err.message || 'Failed to fetch bulk EWB action response', 500);
  }
});

// Utility APIs: Sync GSTIN, Distance, Return Status
router.get('/gstin/sync/:gstin', async (req, res) => {
  try {
    const data = await mastersIndiaService.syncGstin({
      userId: req.user.id,
      userGstin: req.query.user_gstin || req.params.gstin,
      gstin: req.params.gstin,
      environment: req.query.environment
    });
    return sendSuccess(res, data?.results || data, 'GSTIN synced from common portal');
  } catch (err) {
    return sendError(res, err.message || 'Failed to sync GSTIN', 500);
  }
});
router.get('/distance', async (req, res) => {
  try {
    const data = await mastersIndiaService.getDistance({
      userId: req.user.id,
      fromPincode: req.query.fromPincode,
      toPincode: req.query.toPincode,
      environment: req.query.environment
    });
    return sendSuccess(res, data?.results || data, 'PIN-to-PIN distance fetched');
  } catch (err) {
    return sendError(res, err.message || 'Failed to fetch distance', 500);
  }
});
router.post('/return-status', async (req, res) => {
  try {
    const data = await mastersIndiaService.getReturnStatus({
      userId: req.user.id,
      userGstin: req.body?.user_gstin,
      gstinList: req.body?.gstin_list || [],
      environment: req.body?.environment
    });
    return sendSuccess(res, data?.results || data, 'Return filing status fetched');
  } catch (err) {
    return sendError(res, err.message || 'Failed to fetch return status', 500);
  }
});

// Phase 2: Pre-Flight e-Invoice Validation
router.post('/validate-einvoice', async (req, res) => {
  try {
    const doc = req.body || {};
    let turnoverBand = doc.turnover_band || 'unknown';
    if (turnoverBand === 'unknown' && doc.seller_gstin) {
      const setting = await db
        .prepare('SELECT turnover_band FROM gst_einvoice_settings WHERE user_id = ? AND gstin = ? LIMIT 1')
        .get(req.user.id, String(doc.seller_gstin).trim().toUpperCase());
      if (setting?.turnover_band) turnoverBand = setting.turnover_band;
    }
    const result = validateEinvoiceDocument(doc, { turnover_band: turnoverBand });
    if (!result.valid) {
      return res.status(400).json({ success: false, data: result, error: { code: 'VALIDATION_ERROR', message: result.errors[0].message } });
    }
    return sendSuccess(res, result, 'Invoice passed e-Invoice pre-flight validation');
  } catch (err) {
    return sendError(res, err.message || 'Validation failed', 500);
  }
});

module.exports = router;
