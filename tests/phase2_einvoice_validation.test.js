const {
  validateGstinChecksum,
  normalizeUqc,
  validateEinvoiceDocument
} = require('../utils/einvoiceValidator');

function makeValidGstin(prefix14) {
  const charset = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let factor = 1;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    let digit = factor * charset.indexOf(prefix14[i]);
    factor = factor === 2 ? 1 : 2;
    digit = Math.floor(digit / 36) + (digit % 36);
    sum += digit;
  }
  return prefix14 + charset[(36 - (sum % 36)) % 36];
}

describe('Phase 2: GST e-Invoice Validation (Updated Rules)', () => {
  const VALID_SELLER_GSTIN = makeValidGstin('29AABCU9603R1Z');
  const VALID_BUYER_KA = makeValidGstin('29AAACC1206D1Z');
  const VALID_BUYER_MH = makeValidGstin('27AAACC1206D1Z');

  test('Validates GSTIN format & Mod-36 checksum', () => {
    expect(validateGstinChecksum(VALID_SELLER_GSTIN).valid).toBe(true);
    const badCheckChar = VALID_SELLER_GSTIN.slice(0, 14) + (VALID_SELLER_GSTIN[14] === '0' ? '1' : '0');
    expect(validateGstinChecksum(badCheckChar).valid).toBe(false);
    expect(validateGstinChecksum('99AABCU9603R1ZM').valid).toBe(false);
    expect(validateGstinChecksum('INVALID').valid).toBe(false);
  });

  test('Normalizes UQC units and rejects unknown units', () => {
    expect(normalizeUqc('pcs')).toBe('PCS');
    expect(normalizeUqc('pieces')).toBe('PCS');
    expect(normalizeUqc('kg')).toBe('KGS');
    expect(normalizeUqc('FAKEUNIT')).toBeNull();
  });

  test('Allows Place of Supply != Buyer GSTIN state (Bill-to/Ship-to & Services) and checks IGST vs CGST+SGST', () => {
    // Buyer in MH (27), Place of Supply in KA (29) -> intra-state with seller (29) => CGST + SGST
    const billToShipToIntra = validateEinvoiceDocument(
      {
        supply_type: 'B2B',
        document_date: '20/04/2026',
        seller_gstin: VALID_SELLER_GSTIN,
        seller_state_code: '29',
        seller_pincode: '560001',
        buyer_gstin: VALID_BUYER_MH,
        buyer_state_code: '27',
        buyer_pincode: '400051',
        place_of_supply: '29',
        ship_details: { pincode: '560002', state_code: '29' },
        total_invoice_value: 1180,
        items: [
          {
            hsn_code: '847130',
            is_service: false,
            unit: 'PCS',
            quantity: 1,
            unit_price: 1000,
            cgst_amount: 90,
            sgst_amount: 90,
            igst_amount: 0,
            total_item_value: 1180
          }
        ]
      },
      { turnover_band: '10cr_and_above', now: '2026-04-30' }
    );
    expect(billToShipToIntra.valid).toBe(true);
  });

  test('Enforces IGST for SEZ, Export (EXPWP), and IGST on Intra-State', () => {
    const sez = validateEinvoiceDocument({
      supply_type: 'SEZWP',
      document_date: '20/04/2026',
      seller_gstin: VALID_SELLER_GSTIN,
      seller_pincode: '560001',
      buyer_gstin: VALID_BUYER_KA,
      buyer_pincode: '560002',
      place_of_supply: '29',
      items: [{ hsn_code: '847130', unit: 'PCS', quantity: 1, unit_price: 1000, igst_amount: 180 }]
    });
    expect(sez.valid).toBe(true);

    const exp = validateEinvoiceDocument({
      supply_type: 'EXPWP',
      document_date: '20/04/2026',
      seller_gstin: VALID_SELLER_GSTIN,
      seller_pincode: '560001',
      place_of_supply: '96',
      items: [{ hsn_code: '998314', is_service: true, unit: 'OTH', quantity: 1, unit_price: 1000, igst_amount: 180 }]
    });
    expect(exp.valid).toBe(true);

    const igstOnIntra = validateEinvoiceDocument({
      supply_type: 'B2B',
      igst_on_intra: 'Y',
      document_date: '20/04/2026',
      seller_gstin: VALID_SELLER_GSTIN,
      seller_pincode: '560001',
      buyer_gstin: VALID_BUYER_KA,
      buyer_pincode: '560002',
      place_of_supply: '29',
      items: [{ hsn_code: '847130', unit: 'PCS', quantity: 1, unit_price: 1000, igst_amount: 180 }]
    });
    expect(igstOnIntra.valid).toBe(true);
  });

  test('Enforces minimum 6-digit HSN/SAC and SAC starting with 99 for services', () => {
    const res = validateEinvoiceDocument({
      supply_type: 'B2B',
      document_date: '20/04/2026',
      seller_gstin: VALID_SELLER_GSTIN,
      seller_pincode: '560001',
      buyer_gstin: VALID_BUYER_KA,
      buyer_pincode: '560002',
      place_of_supply: '29',
      items: [
        { hsn_code: '8471', is_service: false, unit: 'PCS', quantity: 1, unit_price: 1000, cgst_amount: 90, sgst_amount: 90 },
        { hsn_code: '847130', is_service: true, unit: 'OTH', quantity: 1, unit_price: 1000, cgst_amount: 90, sgst_amount: 90 }
      ]
    });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.message.includes('6 or 8 digits'))).toBe(true);
    expect(res.errors.some((e) => e.message.includes('99'))).toBe(true);
  });

  test('30-day rule in IST: 1 April allowed on 30 April, blocked on 1 May (applies to INV, CRN, DBN)', () => {
    const baseDoc = {
      supply_type: 'B2B',
      document_type: 'INV',
      document_date: '01/04/2026',
      seller_gstin: VALID_SELLER_GSTIN,
      seller_pincode: '560001',
      buyer_gstin: VALID_BUYER_KA,
      buyer_pincode: '560002',
      place_of_supply: '29',
      items: [{ hsn_code: '847130', unit: 'PCS', quantity: 1, unit_price: 1000, cgst_amount: 90, sgst_amount: 90 }]
    };

    // Allowed on 30 April IST
    expect(validateEinvoiceDocument(baseDoc, { turnover_band: '10cr_and_above', now: '2026-04-30T18:00:00+05:30' }).valid).toBe(true);

    // Blocked on 1 May IST (even at 00:05 IST, which is 18:35 UTC of 30 April!)
    const blockedInv = validateEinvoiceDocument(baseDoc, { turnover_band: '10cr_and_above', now: '2026-04-30T18:35:00.000Z' });
    expect(blockedInv.valid).toBe(false);
    expect(blockedInv.errors.some((e) => e.message.includes('30 days'))).toBe(true);

    // Also applies to Credit Note (CRN) and Debit Note (DBN)
    const blockedCrn = validateEinvoiceDocument({ ...baseDoc, document_type: 'CRN' }, { turnover_band: '10cr_and_above', now: '2026-05-01' });
    expect(blockedCrn.valid).toBe(false);
  });
});
