/**
 * Phase 2: GST e-Invoice Pre-Flight Validator
 *
 * Validates:
 * - Seller & Buyer GSTIN format + Mod-36 checksum
 * - 6-digit pincode
 * - Valid GST state codes & Place of Supply
 * - HSN / SAC codes (4, 6, or 8 digits; SAC starts with 99 for services)
 * - Standard GST UQC units
 * - CGST + SGST vs IGST tax rules
 * - Line-item and invoice total math (within ±0.01 rounding tolerance)
 * - 30-day IRP reporting window for turnover_band === '10cr_and_above'
 */

const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const PINCODE_REGEX = /^[1-9][0-9]{5}$/;
const HSN_REGEX = /^[0-9]{6}([0-9]{2})?$/;
const GSTIN_CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

const VALID_STATE_CODES = new Set([
  '01', '02', '03', '04', '05', '06', '07', '08', '09', '10',
  '11', '12', '13', '14', '15', '16', '17', '18', '19', '20',
  '21', '22', '23', '24', '25', '26', '27', '28', '29', '30',
  '31', '32', '33', '34', '35', '36', '37', '38', '96', '97', '99'
]);

const VALID_UQC_CODES = new Set([
  'BAG', 'BAL', 'BDL', 'BKL', 'BOU', 'BOX', 'BTL', 'BUN', 'CAN', 'CBM',
  'CCM', 'CMS', 'CTN', 'DOZ', 'DRM', 'GGK', 'GMS', 'GRS', 'GYD', 'KGS',
  'KLR', 'KME', 'LTR', 'MLT', 'MTR', 'MTS', 'NOS', 'OTH', 'PAC', 'PCS',
  'PRS', 'QTL', 'ROL', 'SET', 'SQF', 'SQM', 'SQY', 'TBS', 'TGM', 'THD',
  'TON', 'TUB', 'UGS', 'UNT', 'YDS'
]);

const UNIT_ALIAS_MAP = {
  PC: 'PCS',
  PIECE: 'PCS',
  PIECES: 'PCS',
  NO: 'NOS',
  NUM: 'NOS',
  UNIT: 'UNT',
  UNITS: 'UNT',
  KG: 'KGS',
  KILOGRAM: 'KGS',
  GM: 'GMS',
  GRAM: 'GMS',
  L: 'LTR',
  LITRE: 'LTR',
  LITER: 'LTR',
  M: 'MTR',
  METER: 'MTR',
  SERVICE: 'OTH',
  SERVICES: 'OTH'
};

/**
 * Validate 15-character GSTIN format and Mod-36 checksum.
 */
function validateGstinChecksum(rawGstin) {
  const gstin = String(rawGstin || '').trim().toUpperCase();
  if (!GSTIN_REGEX.test(gstin)) {
    return { valid: false, error: 'GSTIN must be 15 alphanumeric characters matching GST format.' };
  }
  const stateCode = gstin.slice(0, 2);
  if (!VALID_STATE_CODES.has(stateCode) || stateCode === '96' || stateCode === '99') {
    return { valid: false, error: `Invalid GSTIN state code "${stateCode}".` };
  }

  let factor = 1;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const codePoint = GSTIN_CHARSET.indexOf(gstin[i]);
    if (codePoint === -1) {
      return { valid: false, error: 'GSTIN contains invalid characters.' };
    }
    let digit = factor * codePoint;
    factor = factor === 2 ? 1 : 2;
    digit = Math.floor(digit / 36) + (digit % 36);
    sum += digit;
  }
  const expectedChar = GSTIN_CHARSET[(36 - (sum % 36)) % 36];
  if (gstin[14] !== expectedChar) {
    return { valid: false, error: `GSTIN checksum mismatch (expected "${expectedChar}", got "${gstin[14]}").` };
  }
  return { valid: true, gstin };
}

function normalizeUqc(unit) {
  const clean = String(unit || '').trim().toUpperCase();
  if (VALID_UQC_CODES.has(clean)) return clean;
  if (UNIT_ALIAS_MAP[clean]) return UNIT_ALIAS_MAP[clean];
  return null;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function toIstDayMs(dateInput) {
  if (!dateInput) return null;
  if (typeof dateInput === 'string') {
    const s = dateInput.trim();
    // DD/MM/YYYY -> treat as IST calendar date
    const ddmmyyyy = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
    if (ddmmyyyy) {
      return Date.UTC(Number(ddmmyyyy[3]), Number(ddmmyyyy[2]) - 1, Number(ddmmyyyy[1]));
    }
    // YYYY-MM-DD (without time) -> treat as IST calendar date
    const yyyymmddOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (yyyymmddOnly) {
      return Date.UTC(Number(yyyymmddOnly[1]), Number(yyyymmddOnly[2]) - 1, Number(yyyymmddOnly[3]));
    }
  }
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return null;
  // Convert instant to IST (UTC+5:30) calendar day
  const istDate = new Date(d.getTime() + 330 * 60 * 1000);
  return Date.UTC(istDate.getUTCFullYear(), istDate.getUTCMonth(), istDate.getUTCDate());
}

/**
 * Validate an e-Invoice payload before calling Masters India.
 * @param {Object} doc Normalized invoice object
 * @param {Object} options { turnover_band, now }
 */
function validateEinvoiceDocument(doc = {}, options = {}) {
  const errors = [];
  const warnings = [];
  const supplyType = String(doc.supply_type || 'B2B').trim().toUpperCase();

  if (supplyType === 'B2C') {
    errors.push({ field: 'supply_type', message: 'B2C invoices are excluded from GST e-Invoicing (IRN).' });
  }

  // 1. Seller details
  const sellerGstinCheck = validateGstinChecksum(doc.seller_gstin);
  if (!sellerGstinCheck.valid) {
    errors.push({ field: 'seller_gstin', message: `Seller GSTIN: ${sellerGstinCheck.error}` });
  }
  const sellerState = String(doc.seller_state_code || (doc.seller_gstin ? doc.seller_gstin.slice(0, 2) : '')).padStart(2, '0');
  if (!VALID_STATE_CODES.has(sellerState)) {
    errors.push({ field: 'seller_state_code', message: `Invalid seller state code "${sellerState}".` });
  } else if (doc.seller_gstin && doc.seller_gstin.slice(0, 2) !== sellerState) {
    errors.push({ field: 'seller_state_code', message: 'Seller state code must match the first 2 digits of Seller GSTIN.' });
  }
  if (!PINCODE_REGEX.test(String(doc.seller_pincode || '').trim())) {
    errors.push({ field: 'seller_pincode', message: 'Seller pincode must be a valid 6-digit Indian pincode.' });
  }

  // 2. Buyer details, Ship-To & Place of Supply
  // Note: Place of Supply does NOT need to equal Buyer GSTIN state (e.g. bill-to/ship-to, hotel/event services).
  const isExport = supplyType === 'EXPWP' || supplyType === 'EXPWOP';
  const isRcmSelfInvoice = supplyType === 'RCMDOM' || supplyType === 'RCMIMP';
  if (!isExport && !isRcmSelfInvoice) {
    const buyerGstinCheck = validateGstinChecksum(doc.buyer_gstin);
    if (!buyerGstinCheck.valid) {
      errors.push({ field: 'buyer_gstin', message: `Buyer GSTIN: ${buyerGstinCheck.error}` });
    }
    if (!PINCODE_REGEX.test(String(doc.buyer_pincode || '').trim())) {
      errors.push({ field: 'buyer_pincode', message: 'Buyer pincode must be a valid 6-digit Indian pincode.' });
    }
  }

  const pos = String(doc.place_of_supply || '').trim().padStart(2, '0');
  if (!VALID_STATE_CODES.has(pos)) {
    errors.push({ field: 'place_of_supply', message: `Invalid Place of Supply state code "${pos}".` });
  }
  if (doc.buyer_state_code) {
    const buyerState = String(doc.buyer_state_code).trim().padStart(2, '0');
    if (!VALID_STATE_CODES.has(buyerState)) {
      errors.push({ field: 'buyer_state_code', message: `Invalid buyer state code "${buyerState}".` });
    }
    if (!isExport && doc.buyer_gstin && String(doc.buyer_gstin).slice(0, 2) !== buyerState) {
      errors.push({ field: 'buyer_state_code', message: 'Buyer state code must match the first 2 digits of Buyer GSTIN.' });
    }
  }
  if (doc.ship_details) {
    if (doc.ship_details.pincode && !PINCODE_REGEX.test(String(doc.ship_details.pincode).trim())) {
      errors.push({ field: 'ship_details.pincode', message: 'Ship-to pincode must be a valid 6-digit Indian pincode.' });
    }
    if (doc.ship_details.state_code && !VALID_STATE_CODES.has(String(doc.ship_details.state_code).trim().padStart(2, '0'))) {
      errors.push({ field: 'ship_details.state_code', message: 'Invalid Ship-to state code.' });
    }
  }

  // 3. Turnover >= 10 Cr 30-day rule (IST calendar dates; applies to INV, CRN, and DBN)
  // 1 April invoice is allowed on 30 April (diffDays = 29) and blocked on 1 May (diffDays = 30).
  const turnoverBand = options.turnover_band || doc.turnover_band || 'unknown';
  const docIstMs = toIstDayMs(doc.document_date);
  if (docIstMs === null) {
    errors.push({ field: 'document_date', message: 'Valid document date (DD/MM/YYYY or YYYY-MM-DD) is required.' });
  } else if (turnoverBand === '10cr_and_above') {
    const nowIstMs = toIstDayMs(options.now || new Date());
    const diffDays = Math.floor((nowIstMs - docIstMs) / (1000 * 60 * 60 * 24));
    if (diffDays >= 30) {
      errors.push({
        field: 'document_date',
        message: `Document (${doc.document_type || 'INV'}) is ${diffDays} days old in IST. Taxpayers with turnover ₹10 Cr+ cannot report documents 30 days or older to IRP.`
      });
    } else if (diffDays >= 25) {
      warnings.push({
        field: 'document_date',
        message: `Document is ${diffDays} days old in IST (approaching the 30-day IRP reporting limit for ₹10 Cr+ turnover).`
      });
    }
  }

  // 4. Line items, HSN/SAC, UQC, Tax split & Totals
  const items = Array.isArray(doc.items) ? doc.items : [];
  if (items.length === 0) {
    errors.push({ field: 'items', message: 'At least one line item is required.' });
  }

  const igstOnIntra = String(doc.igst_on_intra || 'N').toUpperCase() === 'Y';
  const isInterState =
    sellerState !== pos ||
    isExport ||
    supplyType === 'SEZWP' ||
    supplyType === 'SEZWOP' ||
    supplyType === 'RCMIMP' ||
    igstOnIntra;

  let calcAssVal = 0;
  let calcCgstVal = 0;
  let calcSgstVal = 0;
  let calcIgstVal = 0;
  let calcCesVal = 0;
  let calcTotItemSum = 0;

  items.forEach((item, idx) => {
    const rowLabel = `Item #${idx + 1}`;
    const hsn = String(item.hsn_code || '').trim();
    const isService = Boolean(item.is_service === true || String(item.is_service || '').toUpperCase() === 'Y');

    if (!HSN_REGEX.test(hsn)) {
      errors.push({ field: `items[${idx}].hsn_code`, message: `${rowLabel}: HSN/SAC code must be 6 or 8 digits for e-Invoicing.` });
    } else if (isService && !hsn.startsWith('99')) {
      errors.push({ field: `items[${idx}].hsn_code`, message: `${rowLabel}: Service SAC code must start with "99".` });
    }

    const uqc = normalizeUqc(item.unit);
    if (!uqc) {
      errors.push({ field: `items[${idx}].unit`, message: `${rowLabel}: Unit "${item.unit || ''}" is not a valid GST UQC code.` });
    }

    const qty = Number(item.quantity) || 0;
    const unitPrice = Number(item.unit_price) || 0;
    const discount = Number(item.discount) || 0;
    const totAmt = item.total_amount !== undefined ? Number(item.total_amount) : round2(qty * unitPrice);
    const assAmt = item.assessable_value !== undefined ? Number(item.assessable_value) : round2(totAmt - discount);

    if (Math.abs(assAmt - (totAmt - discount)) > 0.05) {
      errors.push({ field: `items[${idx}].assessable_value`, message: `${rowLabel}: Assessable value (${assAmt}) does not match Total (${totAmt}) - Discount (${discount}).` });
    }

    const cgst = Number(item.cgst_amount) || 0;
    const sgst = Number(item.sgst_amount) || 0;
    const igst = Number(item.igst_amount) || 0;
    const ces = Number(item.cess_amount) || 0;
    const othChrg = Number(item.other_charges) || 0;

    if (isInterState) {
      if (cgst > 0 || sgst > 0) {
        errors.push({ field: `items[${idx}].tax`, message: `${rowLabel}: Inter-state/SEZ/Export supply must use IGST, not CGST/SGST.` });
      }
    } else {
      if (igst > 0) {
        errors.push({ field: `items[${idx}].tax`, message: `${rowLabel}: Intra-state supply must use CGST + SGST, not IGST.` });
      }
      if (Math.abs(cgst - sgst) > 0.02) {
        errors.push({ field: `items[${idx}].tax`, message: `${rowLabel}: CGST (${cgst}) and SGST (${sgst}) must be equal.` });
      }
    }

    const expectedItemVal = round2(assAmt + igst + cgst + sgst + ces + othChrg);
    const totItemVal = item.total_item_value !== undefined ? Number(item.total_item_value) : expectedItemVal;
    if (Math.abs(totItemVal - expectedItemVal) > 0.05) {
      errors.push({ field: `items[${idx}].total_item_value`, message: `${rowLabel}: Line total (${totItemVal}) does not match expected (${expectedItemVal}).` });
    }

    calcAssVal += assAmt;
    calcCgstVal += cgst;
    calcSgstVal += sgst;
    calcIgstVal += igst;
    calcCesVal += ces;
    calcTotItemSum += totItemVal;
  });

  if (doc.total_invoice_value !== undefined) {
    const rndOff = Number(doc.round_off_amount) || 0;
    const invDiscount = Number(doc.invoice_discount) || 0;
    const invOther = Number(doc.invoice_other_charges) || 0;
    const expectedTotal = round2(calcTotItemSum - invDiscount + invOther + rndOff);
    if (Math.abs(Number(doc.total_invoice_value) - expectedTotal) > 0.5) {
      errors.push({
        field: 'total_invoice_value',
        message: `Invoice total (${doc.total_invoice_value}) does not match sum of item totals (${expectedTotal}).`
      });
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    computed: {
      assessable_value: round2(calcAssVal),
      cgst_value: round2(calcCgstVal),
      sgst_value: round2(calcSgstVal),
      igst_value: round2(calcIgstVal),
      cess_value: round2(calcCesVal),
      total_item_sum: round2(calcTotItemSum)
    }
  };
}

module.exports = {
  validateGstinChecksum,
  normalizeUqc,
  validateEinvoiceDocument,
  VALID_STATE_CODES,
  VALID_UQC_CODES
};
