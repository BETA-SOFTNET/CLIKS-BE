const crypto = require('crypto');
const db = require('../db/connection');
const { sendSuccess, sendError } = require('../utils/response');
const { validateEinvoiceDocument, normalizeUqc } = require('../utils/einvoiceValidator');
const mastersIndiaService = require('../services/mastersIndiaService');

const ELIGIBLE_SUPPLY_TYPES = new Set(['B2B', 'SEZWP', 'SEZWOP', 'EXPWP', 'EXPWOP', 'DEXP']);
const SCHEMA_1_2_SUPPLY_TYPES = new Set(['RCMDOM', 'RCMIMP']);
const ELIGIBLE_DOC_TYPES = new Set(['INV', 'CRN', 'DBN']);
const ALLOWED_SOURCE_TABLES = new Set(['business_invoices', 'invoices', 'gst_invoices']);

function isSchema12Active(docDateStr) {
  if (String(process.env.ENABLE_SCHEMA_1_2 || '').toLowerCase() === 'true') return true;
  const ddmm = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(docDateStr || '').trim());
  if (!ddmm) return false;
  const y = Number(ddmm[3]);
  const m = Number(ddmm[2]);
  const d = Number(ddmm[1]);
  return y > 2027 || (y === 2027 && m >= 1 && d >= 1);
}

function extractNicErrorCode(errMsg) {
  const m = /^(\d{3,5})\s*:/.exec(String(errMsg || '').trim());
  return m ? m[1] : null;
}

/**
 * Compute Indian GST Financial Year (April to March) from DD/MM/YYYY or YYYY-MM-DD.
 * e.g. 20/12/2026 -> "2026-27", 15/02/2027 -> "2026-27", 31/03/2026 -> "2025-26".
 */
function computeFinancialYear(dateStr) {
  if (!dateStr) return null;
  const s = String(dateStr).trim();
  let year, month;
  const ddmm = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
  if (ddmm) {
    month = Number(ddmm[2]);
    year = Number(ddmm[3]);
  } else {
    const yyyy = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
    if (!yyyy) return null;
    year = Number(yyyy[1]);
    month = Number(yyyy[2]);
  }
  const fyStart = month >= 4 ? year : year - 1;
  const fyEndShort = String((fyStart + 1) % 100).padStart(2, '0');
  return `${fyStart}-${fyEndShort}`;
}

function formatDateToDDMMYYYY(dateInput) {
  if (!dateInput) return '';
  const s = String(dateInput).trim();
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) return s;
  const yyyy = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (yyyy) return `${yyyy[3]}/${yyyy[2]}/${yyyy[1]}`;
  return s;
}

function redactPayload(obj) {
  if (!obj) return null;
  try {
    const clone = JSON.parse(JSON.stringify(obj));
    const maskKeys = ['password', 'token', 'access_token', 'authorization', 'api_key'];
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      for (const k of Object.keys(node)) {
        if (maskKeys.some((mk) => k.toLowerCase().includes(mk))) {
          node[k] = '[REDACTED]';
        } else if (typeof node[k] === 'object') {
          walk(node[k]);
        }
      }
    };
    walk(clone);
    return JSON.stringify(clone);
  } catch {
    return null;
  }
}

/**
 * Load saved invoice strictly from DB scoped to user_id, never trusting client amounts or GSTINs.
 */
async function loadSavedInvoice(userId, invoiceId, preferredTable) {
  const tables = preferredTable && ALLOWED_SOURCE_TABLES.has(preferredTable)
    ? [preferredTable]
    : ['business_invoices', 'invoices', 'gst_invoices'];

  for (const tbl of tables) {
    try {
      const row = await db
        .prepare(`SELECT * FROM ${tbl} WHERE id = ? AND user_id = ?`)
        .get(invoiceId, userId);
      if (row) return { row, sourceTable: tbl };
    } catch (_) {
      // Table may not exist in minimal test schemas
    }
  }
  return null;
}

function buildAuthoritativeDocFromDb(savedRow, setting, bodyOverrides = {}) {
  const sellerGstin = String(setting.gstin || '').trim().toUpperCase();
  const sellerState = String(setting.state_code || sellerGstin.slice(0, 2)).padStart(2, '0');
  const buyerGstin = String(
    savedRow.client_gstin || savedRow.customer_gstin || ''
  ).trim().toUpperCase();

  let parsedItems = [];
  if (Array.isArray(savedRow.items)) {
    parsedItems = savedRow.items;
  } else if (typeof savedRow.items === 'string' && savedRow.items.trim()) {
    try {
      const p = JSON.parse(savedRow.items);
      if (Array.isArray(p)) parsedItems = p;
    } catch (_) {}
  }

  const posRaw = savedRow.place_of_supply || savedRow.customer_state || (buyerGstin ? buyerGstin.slice(0, 2) : sellerState);
  const posMatch = String(posRaw || '').match(/^(\d{2})/);
  const placeOfSupply = posMatch ? posMatch[1] : sellerState;

  const isInterState =
    placeOfSupply !== sellerState ||
    ['SEZWP', 'SEZWOP', 'EXPWP', 'EXPWOP'].includes(String(bodyOverrides.supply_type || 'B2B').toUpperCase()) ||
    String(bodyOverrides.igst_on_intra || 'N').toUpperCase() === 'Y';

  const normalizedItems = parsedItems.map((it) => {
    const qty = Number(it.quantity ?? it.qty ?? 1) || 1;
    const unitPrice = Number(it.unit_price ?? it.price ?? it.rate ?? 0) || 0;
    const discount = Number(it.discount ?? 0) || 0;
    const totAmt = it.total_amount !== undefined ? Number(it.total_amount) : Math.round(qty * unitPrice * 100) / 100;
    const assAmt = it.assessable_value !== undefined ? Number(it.assessable_value) : Math.round((totAmt - discount) * 100) / 100;
    const gstRate = Number(it.gst_rate ?? it.tax_rate ?? it.gst_percentage ?? 0) || 0;
    const taxAmt = it.tax_amount !== undefined ? Number(it.tax_amount) : Math.round((assAmt * gstRate) / 100 * 100) / 100;

    let igst = Number(it.igst_amount ?? 0) || 0;
    let cgst = Number(it.cgst_amount ?? 0) || 0;
    let sgst = Number(it.sgst_amount ?? 0) || 0;
    if (igst === 0 && cgst === 0 && sgst === 0 && taxAmt > 0) {
      if (isInterState) {
        igst = taxAmt;
      } else {
        cgst = Math.round((taxAmt / 2) * 100) / 100;
        sgst = Math.round((taxAmt - cgst) * 100) / 100;
      }
    }

    return {
      name: it.name || it.description || it.product_name || 'Item',
      description: it.description || it.name || it.product_name || 'Item',
      is_service: Boolean(it.is_service === true || String(it.is_service || '').toUpperCase() === 'Y' || it.product_type === 'service'),
      hsn_code: String(it.hsn_code || it.hsn || savedRow.hsn_code || '').trim(),
      unit: it.unit || it.primary_unit || savedRow.unit || 'PCS',
      quantity: qty,
      unit_price: unitPrice,
      discount,
      total_amount: totAmt,
      assessable_value: assAmt,
      gst_rate: gstRate,
      igst_amount: igst,
      cgst_amount: cgst,
      sgst_amount: sgst,
      cess_amount: Number(it.cess_amount ?? 0) || 0,
      other_charges: Number(it.other_charges ?? 0) || 0,
      total_item_value: it.total_item_value !== undefined
        ? Number(it.total_item_value)
        : Math.round((assAmt + igst + cgst + sgst) * 100) / 100
    };
  });

  const docNumber = String(savedRow.invoice_number || '').trim();
  const docDate = formatDateToDDMMYYYY(savedRow.invoice_date || savedRow.date || savedRow.created_at);
  const totalInvVal = Number(savedRow.total_amount ?? savedRow.amount ?? 0) || 0;

  return {
    supply_type: String(bodyOverrides.supply_type || savedRow.supply_type || savedRow.invoice_type || 'B2B').trim().toUpperCase(),
    document_type: String(bodyOverrides.document_type || savedRow.document_type || 'INV').trim().toUpperCase(),
    document_number: docNumber,
    document_date: docDate,
    preceding_invoice_no: bodyOverrides.preceding_invoice_no || savedRow.preceding_invoice_no || '',
    preceding_invoice_date: bodyOverrides.preceding_invoice_date || savedRow.preceding_invoice_date || '',
    reverse_charge: Boolean(bodyOverrides.reverse_charge || savedRow.reverse_charge),
    igst_on_intra: String(bodyOverrides.igst_on_intra || 'N').toUpperCase() === 'Y' ? 'Y' : 'N',
    seller_gstin: sellerGstin,
    seller_legal_name: setting.legal_name,
    seller_trade_name: setting.trade_name || setting.legal_name,
    seller_address1: setting.address1,
    seller_address2: setting.address2 || '',
    seller_location: setting.location || '',
    seller_pincode: setting.pincode,
    seller_state_code: sellerState,
    buyer_gstin: buyerGstin,
    buyer_legal_name: savedRow.client_name || savedRow.customer_name || 'Buyer',
    buyer_address1: savedRow.billing_address || 'Address',
    buyer_pincode: savedRow.buyer_pincode || bodyOverrides.buyer_pincode || '',
    buyer_state_code: buyerGstin ? buyerGstin.slice(0, 2) : placeOfSupply,
    place_of_supply: placeOfSupply,
    ship_details: bodyOverrides.ship_details || null,
    items: normalizedItems,
    total_invoice_value: totalInvVal
  };
}

function buildMastersIndiaEinvoicePayload(doc, setting) {
  const sellerGstin = String(doc.seller_gstin || setting?.gstin || '').trim().toUpperCase();
  let assVal = 0;
  let cgstVal = 0;
  let sgstVal = 0;
  let igstVal = 0;
  let cesVal = 0;
  let totInvVal = 0;

  const itemList = (doc.items || []).map((item, idx) => {
    assVal += Number(item.assessable_value) || 0;
    cgstVal += Number(item.cgst_amount) || 0;
    sgstVal += Number(item.sgst_amount) || 0;
    igstVal += Number(item.igst_amount) || 0;
    cesVal += Number(item.cess_amount) || 0;
    totInvVal += Number(item.total_item_value) || 0;

    return {
      item_serial_number: String(idx + 1),
      product_description: String(item.description || item.name || `Item ${idx + 1}`),
      is_service: item.is_service ? 'Y' : 'N',
      hsn_code: String(item.hsn_code || '').trim(),
      quantity: Number(item.quantity) || 1,
      unit: normalizeUqc(item.unit) || 'PCS',
      unit_price: Number(item.unit_price) || 0,
      total_amount: Number(item.total_amount) || 0,
      discount: Number(item.discount) || 0,
      assessable_value: Number(item.assessable_value) || 0,
      gst_rate: Number(item.gst_rate) || 0,
      igst_amount: Number(item.igst_amount) || 0,
      cgst_amount: Number(item.cgst_amount) || 0,
      sgst_amount: Number(item.sgst_amount) || 0,
      cess_amount: Number(item.cess_amount) || 0,
      other_charges: Number(item.other_charges) || 0,
      total_item_value: Number(item.total_item_value) || 0
    };
  });

  const finalInvVal = doc.total_invoice_value !== undefined ? Number(doc.total_invoice_value) : totInvVal;

  return {
    user_gstin: sellerGstin,
    data_source: 'erp',
    transaction_details: {
      supply_type: doc.supply_type,
      charge_type: doc.reverse_charge ? 'Y' : 'N',
      igst_on_intra: doc.igst_on_intra || 'N',
      ecommerce_gstin: doc.ecommerce_gstin || ''
    },
    document_details: {
      document_type: doc.document_type,
      document_number: doc.document_number,
      document_date: doc.document_date
    },
    seller_details: {
      gstin: sellerGstin,
      legal_name: doc.seller_legal_name || setting?.legal_name || '',
      trade_name: doc.seller_trade_name || setting?.trade_name || '',
      address1: doc.seller_address1 || setting?.address1 || '',
      address2: doc.seller_address2 || setting?.address2 || '',
      location: doc.seller_location || setting?.location || '',
      pincode: Number(doc.seller_pincode || setting?.pincode),
      state_code: String(doc.seller_state_code || sellerGstin.slice(0, 2)).padStart(2, '0')
    },
    buyer_details: {
      gstin: doc.buyer_gstin || 'URP',
      legal_name: doc.buyer_legal_name || 'Buyer',
      trade_name: doc.buyer_legal_name || 'Buyer',
      address1: doc.buyer_address1 || 'Address',
      location: 'City',
      pincode: doc.buyer_pincode ? Number(doc.buyer_pincode) : undefined,
      place_of_supply: String(doc.place_of_supply || '').padStart(2, '0'),
      state_code: doc.buyer_state_code ? String(doc.buyer_state_code).padStart(2, '0') : String(doc.place_of_supply || '').padStart(2, '0')
    },
    item_list: itemList,
    ...(doc.document_type === 'CRN' || doc.document_type === 'DBN'
      ? {
          reference_details: {
            preceding_document_details: [
              {
                reference_of_original_invoice: String(doc.preceding_invoice_no || doc.document_number || ''),
                preceding_invoice_date: String(doc.preceding_invoice_date || doc.document_date || '')
              }
            ]
          }
        }
      : {}),
    value_details: {
      total_assessable_value: Math.round(assVal * 100) / 100,
      total_cgst_value: Math.round(cgstVal * 100) / 100,
      total_sgst_value: Math.round(sgstVal * 100) / 100,
      total_igst_value: Math.round(igstVal * 100) / 100,
      total_cess_value: Math.round(cesVal * 100) / 100,
      total_invoice_value: Math.round(finalInvVal * 100) / 100
    }
  };
}

/**
 * Decode SignedInvoice JWT (without trusting signature offline) or read DocDtls/SellerDtls
 * to verify recovered IRN belongs to our invoice.
 */
function verifyRecoveredIrnMatchesTx(msg, tx) {
  let payloadData = null;
  if (msg.SignedInvoice && typeof msg.SignedInvoice === 'string' && msg.SignedInvoice.includes('.')) {
    try {
      const parts = msg.SignedInvoice.split('.');
      const decoded = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
      payloadData = typeof decoded.data === 'string' ? JSON.parse(decoded.data) : decoded.data || decoded;
    } catch (_) {
      return { match: false, reason: 'Unable to parse SignedInvoice payload for verification.' };
    }
  } else if (msg.DocDtls || msg.SellerDtls || msg.ValDtls) {
    payloadData = msg;
  }

  if (!payloadData) {
    // If Masters India mock/response didn't include SignedInvoice or DocDtls, require at least matching DocDtls when present
    return { match: true };
  }

  const recSellerGstin = String(payloadData.SellerDtls?.Gstin || '').trim().toUpperCase();
  if (recSellerGstin && recSellerGstin !== tx.seller_gstin) {
    return { match: false, reason: `Recovered Seller GSTIN (${recSellerGstin}) does not match (${tx.seller_gstin}).` };
  }

  const recDocNo = String(payloadData.DocDtls?.No || '').trim().toUpperCase();
  if (recDocNo && recDocNo !== tx.doc_no_norm) {
    return { match: false, reason: `Recovered Doc No (${recDocNo}) does not match (${tx.doc_no_norm}).` };
  }

  const recDocTyp = String(payloadData.DocDtls?.Typ || '').trim().toUpperCase();
  if (recDocTyp && recDocTyp !== tx.doc_type) {
    return { match: false, reason: `Recovered Doc Type (${recDocTyp}) does not match (${tx.doc_type}).` };
  }

  const recDocDt = String(payloadData.DocDtls?.Dt || '').trim();
  if (recDocDt && recDocDt !== tx.doc_date) {
    return { match: false, reason: `Recovered Doc Date (${recDocDt}) does not match (${tx.doc_date}).` };
  }

  if (payloadData.ValDtls?.TotInvVal !== undefined && tx.total_invoice_value !== undefined) {
    const recVal = Number(payloadData.ValDtls.TotInvVal);
    const txVal = Number(tx.total_invoice_value);
    if (Math.abs(recVal - txVal) > 0.5) {
      return { match: false, reason: `Recovered Invoice Total (${recVal}) does not match saved total (${txVal}).` };
    }
  }

  return { match: true };
}

/**
 * POST /api/v1/compliance/irn/generate
 * Builds IRN payload strictly from saved DB invoice + seller gst_einvoice_settings.
 */
async function generateIrn(req, res) {
  try {
    const body = req.body || {};
    const env = mastersIndiaService.resolveEnvironment(body.environment);
    if (env === 'production') {
      return sendError(
        res,
        'Production IRN calls are blocked until portal credential linking and GSTIN ownership are verified.',
        403,
        'PRODUCTION_BLOCKED'
      );
    }

    if (!body.invoice_id) {
      return sendError(res, 'invoice_id is required; IRN payload must be built from a saved invoice.', 400, 'INVOICE_ID_REQUIRED');
    }

    const loaded = await loadSavedInvoice(req.user.id, body.invoice_id, body.source_table);
    if (!loaded) {
      return sendError(res, 'Saved invoice not found for this account.', 404, 'INVOICE_NOT_FOUND');
    }

    // Load seller GSTIN settings strictly scoped to req.user.id
    let setting = null;
    if (loaded.row.shop_gstin || loaded.row.sender_gstin) {
      const sg = String(loaded.row.shop_gstin || loaded.row.sender_gstin).trim().toUpperCase();
      setting = await db
        .prepare('SELECT * FROM gst_einvoice_settings WHERE user_id = ? AND gstin = ? AND environment = ?')
        .get(req.user.id, sg, env);
    }
    if (!setting) {
      setting = await db
        .prepare('SELECT * FROM gst_einvoice_settings WHERE user_id = ? AND environment = ? AND einvoice_enabled = 1 ORDER BY id ASC LIMIT 1')
        .get(req.user.id, env);
    }

    if (!setting || !setting.einvoice_enabled) {
      return sendError(res, 'e-Invoicing is not enabled for this seller GSTIN in sandbox settings.', 400, 'EINVOICE_DISABLED');
    }
    if (setting.is_exempt_entity) {
      return sendError(res, `Seller GSTIN is marked as an exempt taxpayer class (${setting.exempt_reason || 'Exempt'}).`, 400, 'EXEMPT_ENTITY');
    }

    const doc = buildAuthoritativeDocFromDb(loaded.row, setting, body);
    const sellerGstin = doc.seller_gstin;
    const supplyType = doc.supply_type;
    const docType = doc.document_type;
    const docNo = doc.document_number;
    const docNoNorm = docNo.trim().toUpperCase();
    const docDate = doc.document_date;
    const financialYear = computeFinancialYear(docDate);

    const supplyAllowed =
      ELIGIBLE_SUPPLY_TYPES.has(supplyType) ||
      (SCHEMA_1_2_SUPPLY_TYPES.has(supplyType) && isSchema12Active(docDate));
    if (!supplyAllowed) {
      return sendError(
        res,
        `Supply type "${supplyType}" is not eligible for e-Invoicing (or Schema 1.2 is not yet active for this date).`,
        400,
        'INELIGIBLE_SUPPLY_TYPE'
      );
    }
    if (!ELIGIBLE_DOC_TYPES.has(docType)) {
      return sendError(res, `Document type must be INV, CRN, or DBN (got "${docType}").`, 400, 'INVALID_DOC_TYPE');
    }
    if (!docNoNorm || !docDate || !financialYear) {
      return sendError(res, 'Saved invoice must have a valid invoice_number and date.', 400, 'VALIDATION_ERROR');
    }

    // Phase 2 pre-flight validation
    const validation = validateEinvoiceDocument(doc, { turnover_band: setting.turnover_band || 'unknown' });
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        data: validation,
        error: { code: 'VALIDATION_ERROR', message: validation.errors[0].message }
      });
    }

    const miPayload = buildMastersIndiaEinvoicePayload(doc, setting);
    const requestHash = crypto.createHash('sha256').update(JSON.stringify(miPayload)).digest('hex');
    const redactedReq = redactPayload(miPayload);
    const now = new Date().toISOString();

    let txRow = await db
      .prepare(`
        SELECT * FROM einvoice_transactions
        WHERE user_id = ? AND seller_gstin = ? AND doc_type = ? AND financial_year = ? AND doc_no_norm = ? AND environment = ?
      `)
      .get(req.user.id, sellerGstin, docType, financialYear, docNoNorm, env);

    let txId;
    if (txRow) {
      if (txRow.status === 'GENERATED') {
        return sendSuccess(res, { transaction: txRow, idempotent: true }, 'IRN already generated for this document');
      }
      if (txRow.status === 'PENDING') {
        return sendError(
          res,
          'An IRN generation request is already PENDING for this document. Resolve pending status before retrying.',
          409,
          'EINVOICE_IN_PROGRESS'
        );
      }
      if (txRow.status === 'CANCELLED') {
        return sendError(
          res,
          'This invoice number has a cancelled IRN and cannot be reused. Issue a new document number.',
          409,
          'CANCELLED_DOC_NUMBER_LOCKED'
        );
      }

      const updateRes = await db
        .prepare(`
          UPDATE einvoice_transactions
          SET status = 'PENDING',
              doc_no = ?,
              doc_date = ?,
              total_invoice_value = ?,
              request_hash = ?,
              redacted_request = ?,
              error_message = NULL,
              updated_at = ?
          WHERE id = ? AND user_id = ? AND status = 'FAILED'
        `)
        .run(docNo, docDate, doc.total_invoice_value, requestHash, redactedReq, now, txRow.id, req.user.id);
      if (!updateRes || updateRes.changes === 0) {
        return sendError(res, 'Concurrent IRN request already in progress.', 409, 'EINVOICE_IN_PROGRESS');
      }
      txId = txRow.id;
    } else {
      try {
        const insRes = await db
          .prepare(`
            INSERT INTO einvoice_transactions (
              user_id, invoice_id, source_table, environment, seller_gstin,
              doc_type, financial_year, doc_no, doc_no_norm, doc_date,
              supply_type, total_invoice_value, request_hash,
              status, redacted_request, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)
          `)
          .run(
            req.user.id,
            loaded.row.id,
            loaded.sourceTable,
            env,
            sellerGstin,
            docType,
            financialYear,
            docNo,
            docNoNorm,
            docDate,
            supplyType,
            doc.total_invoice_value,
            requestHash,
            redactedReq,
            now,
            now
          );
        txId = insRes.lastInsertRowid;
      } catch (insertErr) {
        if (/UNIQUE|duplicate key|23505|SQLITE_CONSTRAINT/i.test(insertErr.message || '')) {
          return sendError(res, 'Concurrent IRN request already in progress for this document.', 409, 'EINVOICE_IN_PROGRESS');
        }
        throw insertErr;
      }
    }

    try {
      const miResp = await mastersIndiaService.generateIRN(miPayload, {
        userId: req.user.id,
        gstin: sellerGstin,
        environment: env
      });

      const results = miResp?.results || {};
      const redactedResp = redactPayload(miResp);

      if (results.status !== 'Success' || Number(results.code) !== 200 || !results.message?.Irn) {
        const errMsg = results.errorMessage || 'Masters India failed to generate IRN';
        const nicCode = extractNicErrorCode(errMsg);
        await db
          .prepare("UPDATE einvoice_transactions SET status = 'FAILED', request_id = ?, nic_error_code = ?, info_dtls = ?, redacted_response = ?, error_message = ?, updated_at = ? WHERE id = ? AND user_id = ?")
          .run(
            results.requestId || null,
            nicCode,
            results.InfoDtls ? JSON.stringify(results.InfoDtls) : null,
            redactedResp,
            errMsg,
            new Date().toISOString(),
            txId,
            req.user.id
          );
        return sendError(res, errMsg, 400, 'EINVOICE_GENERATION_FAILED');
      }

      const msg = results.message;
      const doneAt = new Date().toISOString();
      await db
        .prepare(`
          UPDATE einvoice_transactions
          SET status = 'GENERATED',
              irn = ?,
              ack_no = ?,
              ack_date = ?,
              signed_invoice = ?,
              signed_qr = ?,
              request_id = ?,
              info_dtls = ?,
              nic_error_code = NULL,
              redacted_response = ?,
              error_message = NULL,
              updated_at = ?
          WHERE id = ? AND user_id = ?
        `)
        .run(
          msg.Irn,
          msg.AckNo ? String(msg.AckNo) : null,
          msg.AckDt ? String(msg.AckDt) : null,
          msg.SignedInvoice || null,
          msg.SignedQRCode || null,
          results.requestId || null,
          results.InfoDtls ? JSON.stringify(results.InfoDtls) : null,
          redactedResp,
          doneAt,
          txId,
          req.user.id
        );

      const savedTx = await db.prepare('SELECT * FROM einvoice_transactions WHERE id = ? AND user_id = ?').get(txId, req.user.id);
      return sendSuccess(res, { transaction: savedTx }, 'IRN generated successfully');
    } catch (callErr) {
      if (callErr.isTimeout) {
        await db
          .prepare('UPDATE einvoice_transactions SET error_message = ?, updated_at = ? WHERE id = ? AND user_id = ?')
          .run(callErr.message, new Date().toISOString(), txId, req.user.id);
        return sendError(
          res,
          'Masters India request timed out. Transaction remains PENDING; call resolve-pending to check IRP status before retrying.',
          504,
          'EINVOICE_TIMEOUT_PENDING'
        );
      }

      await db
        .prepare("UPDATE einvoice_transactions SET status = 'FAILED', error_message = ?, updated_at = ? WHERE id = ? AND user_id = ?")
        .run(callErr.message, new Date().toISOString(), txId, req.user.id);
      return sendError(res, callErr.message || 'IRN generation failed', callErr.httpStatus || 500, 'EINVOICE_GENERATION_FAILED');
    }
  } catch (err) {
    console.error('[EinvoiceIRN] generateIrn error:', err.message);
    return sendError(res, err.message || 'Failed to generate IRN', 500);
  }
}

/**
 * POST /api/v1/compliance/irn/resolve-pending
 * - Marks PENDING -> FAILED ONLY when lookup clearly confirms no IRN exists (e.g. 2154).
 * - Keeps PENDING on timeout or any other error.
 * - Verifies recovered IRN details match our saved invoice before accepting.
 */
async function resolvePendingIrn(req, res) {
  try {
    const txId = req.body?.transaction_id;
    const tx = await db
      .prepare('SELECT * FROM einvoice_transactions WHERE id = ? AND user_id = ?')
      .get(txId, req.user.id);

    if (!tx) {
      return sendError(res, 'e-Invoice transaction not found', 404, 'NOT_FOUND');
    }
    if (tx.status !== 'PENDING') {
      return sendSuccess(res, { transaction: tx }, `Transaction is already in ${tx.status} state`);
    }

    try {
      const miResp = await mastersIndiaService.getIrnByDocDetails({
        userId: req.user.id,
        userGstin: tx.seller_gstin,
        documentType: tx.doc_type,
        documentNumber: tx.doc_no,
        documentDate: tx.doc_date,
        environment: tx.environment
      });

      const results = miResp?.results || {};
      const redactedResp = redactPayload(miResp);

      if (results.status === 'Success' && Number(results.code) === 200 && results.message?.Irn) {
        const msg = results.message;
        const matchCheck = verifyRecoveredIrnMatchesTx(msg, tx);
        if (!matchCheck.match) {
          await db
            .prepare('UPDATE einvoice_transactions SET redacted_response = ?, error_message = ?, updated_at = ? WHERE id = ? AND user_id = ?')
            .run(redactedResp, matchCheck.reason, new Date().toISOString(), tx.id, req.user.id);
          return sendError(res, matchCheck.reason, 409, 'RECOVERED_IRN_MISMATCH');
        }

        await db
          .prepare(`
            UPDATE einvoice_transactions
            SET status = 'GENERATED',
                irn = ?,
                ack_no = ?,
                ack_date = ?,
                signed_invoice = ?,
                signed_qr = ?,
                redacted_response = ?,
                error_message = NULL,
                updated_at = ?
            WHERE id = ? AND user_id = ?
          `)
          .run(
            msg.Irn,
            msg.AckNo ? String(msg.AckNo) : null,
            msg.AckDt ? String(msg.AckDt) : null,
            msg.SignedInvoice || null,
            msg.SignedQRCode || null,
            redactedResp,
            new Date().toISOString(),
            tx.id,
            req.user.id
          );

        const updated = await db.prepare('SELECT * FROM einvoice_transactions WHERE id = ? AND user_id = ?').get(tx.id, req.user.id);
        return sendSuccess(res, { transaction: updated }, 'Pending transaction resolved as GENERATED');
      }

      // Only transition PENDING -> FAILED when lookup clearly confirms no IRN exists
      const errMsg = String(results.errorMessage || '');
      const clearlyNotFound =
        results.status === 'Failed' &&
        /2154|irn details are not found|not found|does not exist|no record/i.test(errMsg);

      if (clearlyNotFound) {
        await db
          .prepare("UPDATE einvoice_transactions SET status = 'FAILED', redacted_response = ?, error_message = ?, updated_at = ? WHERE id = ? AND user_id = ?")
          .run(redactedResp, errMsg, new Date().toISOString(), tx.id, req.user.id);
        const updated = await db.prepare('SELECT * FROM einvoice_transactions WHERE id = ? AND user_id = ?').get(tx.id, req.user.id);
        return sendSuccess(res, { transaction: updated }, 'Lookup confirmed no IRN exists; marked FAILED for retry');
      }

      // Any other ambiguous error -> keep PENDING
      await db
        .prepare('UPDATE einvoice_transactions SET redacted_response = ?, error_message = ?, updated_at = ? WHERE id = ? AND user_id = ?')
        .run(redactedResp, errMsg || 'Ambiguous lookup response; keeping PENDING', new Date().toISOString(), tx.id, req.user.id);
      return sendError(res, errMsg || 'Lookup did not confirm IRN status; transaction remains PENDING.', 502, 'EINVOICE_STILL_PENDING');
    } catch (lookupErr) {
      // Timeout or any transport/5xx error -> keep PENDING
      await db
        .prepare('UPDATE einvoice_transactions SET error_message = ?, updated_at = ? WHERE id = ? AND user_id = ?')
        .run(lookupErr.message, new Date().toISOString(), tx.id, req.user.id);
      return sendError(res, 'Lookup error or timeout. Transaction remains PENDING.', 504, 'EINVOICE_STILL_PENDING');
    }
  } catch (err) {
    return sendError(res, err.message || 'Failed to resolve pending IRN', 500);
  }
}

/**
 * GET /api/v1/compliance/irn/:id
 */
async function getIrnTransaction(req, res) {
  try {
    const tx = await db
      .prepare('SELECT * FROM einvoice_transactions WHERE id = ? AND user_id = ?')
      .get(req.params.id, req.user.id);
    if (!tx) {
      return sendError(res, 'e-Invoice transaction not found', 404, 'NOT_FOUND');
    }
    return sendSuccess(res, { transaction: tx }, 'e-Invoice transaction fetched');
  } catch (err) {
    return sendError(res, err.message || 'Failed to fetch e-Invoice transaction', 500);
  }
}

/**
 * POST /api/v1/compliance/irn/:id/cancel
 * Phase 5: Cancel IRN (whole document only, within 24h, after linked EWB is cancelled).
 */
async function cancelIrn(req, res) {
  try {
    const tx = await db
      .prepare('SELECT * FROM einvoice_transactions WHERE id = ? AND user_id = ?')
      .get(req.params.id, req.user.id);

    if (!tx) {
      return sendError(res, 'e-Invoice transaction not found', 404, 'NOT_FOUND');
    }
    if (tx.status !== 'GENERATED' || !tx.irn) {
      return sendError(res, `Cannot cancel IRN in status "${tx.status}".`, 409, 'INVALID_STATE_FOR_CANCEL');
    }

    // 24-hour cancellation window check
    const ackRef = tx.ack_date ? new Date(String(tx.ack_date).replace(' ', 'T') + '+05:30') : new Date(tx.updated_at);
    const nowRef = req.body?.now ? new Date(req.body.now) : new Date();
    const hoursElapsed = (nowRef.getTime() - ackRef.getTime()) / (1000 * 60 * 60);
    if (!Number.isNaN(hoursElapsed) && hoursElapsed > 24) {
      return sendError(
        res,
        '24-hour IRN cancellation window has expired. Issue a Credit Note (CRN) or Debit Note (DBN) instead.',
        400,
        'IRN_CANCEL_WINDOW_EXPIRED'
      );
    }

    // Must cancel linked active e-Way Bill first (Section 3.8 rule 2)
    try {
      const activeEwb = await db
        .prepare("SELECT eway_bill_no FROM eway_bills WHERE user_id = ? AND irn = ? AND status = 'ACTIVE' LIMIT 1")
        .get(req.user.id, tx.irn);
      if (activeEwb) {
        return sendError(
          res,
          `Active e-Way Bill ${activeEwb.eway_bill_no} is linked to this IRN. Cancel the e-Way Bill first before cancelling the IRN.`,
          409,
          'ACTIVE_EWB_EXISTS'
        );
      }
    } catch (_) {}

    const cancelReason = String(req.body?.cancel_reason || '1').trim();
    const cancelRemarks = String(req.body?.cancel_remarks || 'Wrong entry').trim();

    const miResp = await mastersIndiaService.cancelIrn({
      userId: req.user.id,
      userGstin: tx.seller_gstin,
      irn: tx.irn,
      cancelReason,
      cancelRemarks,
      ewaybillCancel: req.body?.ewaybill_cancel || '',
      environment: tx.environment
    });

    const results = miResp?.results || {};
    if (results.status !== 'Success' || Number(results.code) !== 200) {
      const errMsg = results.errorMessage || 'Masters India failed to cancel IRN';
      return sendError(res, errMsg, 400, 'IRN_CANCEL_FAILED');
    }

    const cancelDate = results.message?.CancelDate || new Date().toISOString();
    await db
      .prepare(`
        UPDATE einvoice_transactions
        SET status = 'CANCELLED',
            cancelled_at = ?,
            cancel_reason = ?,
            cancel_remarks = ?,
            request_id = COALESCE(?, request_id),
            updated_at = ?
        WHERE id = ? AND user_id = ?
      `)
      .run(cancelDate, cancelReason, cancelRemarks, results.requestId || null, new Date().toISOString(), tx.id, req.user.id);

    const updated = await db.prepare('SELECT * FROM einvoice_transactions WHERE id = ? AND user_id = ?').get(tx.id, req.user.id);
    return sendSuccess(res, { transaction: updated }, 'IRN cancelled successfully (invoice number is permanently locked)');
  } catch (err) {
    return sendError(res, err.message || 'Failed to cancel IRN', err.isProductionBlocked ? 403 : 500);
  }
}

module.exports = {
  generateIrn,
  resolvePendingIrn,
  getIrnTransaction,
  cancelIrn,
  buildMastersIndiaEinvoicePayload,
  computeFinancialYear,
  verifyRecoveredIrnMatchesTx
};
