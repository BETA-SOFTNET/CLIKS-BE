const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

process.env.NODE_ENV = 'test';
process.env.MASTERS_INDIA_ENV = 'sandbox';
process.env.MASTERS_INDIA_SANDBOX_USER = 'sandbox_gsp_user';
process.env.MASTERS_INDIA_SANDBOX_PASSWORD = 'sandbox_gsp_password';

jest.mock('axios');
const axios = require('axios');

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

const SELLER_GSTIN = makeValidGstin('29AABCU9603R1Z');
const BUYER_GSTIN = makeValidGstin('29AAACC1206D1Z');
const TAMPERED_GSTIN = makeValidGstin('27AAACC1206D1Z');

function makeSignedInvoiceJwt(dataObj) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64');
  const payload = Buffer.from(JSON.stringify({ data: JSON.stringify(dataObj) })).toString('base64');
  return `${header}.${payload}.sig`;
}

const mockSqliteDb = new Database(':memory:');
mockSqliteDb.exec(fs.readFileSync(path.join(__dirname, '../migrations/phase1_gst_einvoice_settings.sqlite.sql'), 'utf8'));
mockSqliteDb.exec(`
  CREATE TABLE business_invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    invoice_number TEXT NOT NULL,
    date TEXT NOT NULL,
    client_name TEXT,
    client_gstin TEXT,
    billing_address TEXT,
    place_of_supply TEXT,
    buyer_pincode TEXT,
    items TEXT,
    total_amount REAL,
    shop_gstin TEXT
  );
`);
mockSqliteDb.exec(fs.readFileSync(path.join(__dirname, '../migrations/phase3_4_einvoice_irn.sqlite.sql'), 'utf8'));
mockSqliteDb.exec(fs.readFileSync(path.join(__dirname, '../migrations/phase5_6_cancel_ewb.sqlite.sql'), 'utf8'));

mockSqliteDb
  .prepare(`
    INSERT INTO gst_einvoice_settings (
      user_id, gstin, pan, environment, einvoice_enabled, ewaybill_enabled,
      legal_name, address1, pincode, state_code, turnover_band, connection_status
    ) VALUES (?, ?, ?, 'sandbox', 1, 0, 'Seller Co', 'MG Road', '560001', '29', '5cr_to_10cr', 'PENDING_VERIFICATION')
  `)
  .run(1, SELLER_GSTIN, SELLER_GSTIN.slice(2, 12));

function insertSavedInvoice({ userId = 1, invoiceNumber, date = '20/12/2026', total = 1180, hsn = '847130', placeOfSupply = '29' }) {
  const items = JSON.stringify([
    {
      name: 'Laptop',
      hsn_code: hsn,
      unit: 'PCS',
      quantity: 1,
      unit_price: 1000,
      cgst_amount: placeOfSupply === '29' ? 90 : 0,
      sgst_amount: placeOfSupply === '29' ? 90 : 0,
      igst_amount: placeOfSupply === '29' ? 0 : 180,
      total_item_value: total
    }
  ]);
  const info = mockSqliteDb
    .prepare(`
      INSERT INTO business_invoices (
        user_id, invoice_number, date, client_name, client_gstin,
        billing_address, place_of_supply, buyer_pincode, items, total_amount, shop_gstin
      ) VALUES (?, ?, ?, 'Buyer Co', ?, 'Bangalore', ?, '560002', ?, ?, ?)
    `)
    .run(userId, invoiceNumber, date, BUYER_GSTIN, placeOfSupply, items, total, SELLER_GSTIN);
  return info.lastInsertRowid;
}

jest.mock('../db/connection', () => ({
  prepare: (sql) => {
    const stmt = mockSqliteDb.prepare(sql);
    return {
      get: async (...args) => stmt.get(...args),
      all: async (...args) => stmt.all(...args),
      run: async (...args) => stmt.run(...args)
    };
  }
}));

const mastersIndiaService = require('../services/mastersIndiaService');
const einvoiceIrnController = require('../controllers/einvoiceIrnController');

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
}

describe('Phases 3 & 4: Authoritative DB Payload, FY/Case Key, Recovery Verification & Concurrency', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mastersIndiaService.clearAllTokens();
  });

  test('Computes April-March financial year correctly', () => {
    expect(einvoiceIrnController.computeFinancialYear('01/04/2026')).toBe('2026-27');
    expect(einvoiceIrnController.computeFinancialYear('31/03/2026')).toBe('2025-26');
    expect(einvoiceIrnController.computeFinancialYear('2027-02-15')).toBe('2026-27');
  });

  test('Server builds payload from saved invoice and ignores browser-tampered GSTIN/amounts', async () => {
    const invId = insertSavedInvoice({ invoiceNumber: 'INV-AUTH-1', total: 1180 });
    axios.post.mockResolvedValue({ status: 200, data: { token: 'jwt-sandbox' } });
    axios.mockResolvedValueOnce({
      data: {
        results: {
          status: 'Success',
          code: 200,
          message: { Irn: 'a'.repeat(64), AckNo: 1001, AckDt: '2026-12-21', SignedQRCode: 'qr-auth' }
        }
      }
    });

    const res = createMockRes();
    // Browser tries to send tampered seller_gstin & total_invoice_value
    await einvoiceIrnController.generateIrn(
      {
        user: { id: 1 },
        body: {
          invoice_id: invId,
          environment: 'sandbox',
          seller_gstin: TAMPERED_GSTIN,
          total_invoice_value: 999999
        }
      },
      res
    );

    expect(res.statusCode).toBe(200);
    const sentPayload = axios.mock.calls[0][0].data;
    expect(sentPayload.user_gstin).toBe(SELLER_GSTIN);
    expect(sentPayload.value_details.total_invoice_value).toBe(1180);
  });

  test('Case-insensitive doc_no within same FY returns idempotent, but different FY is allowed', async () => {
    const invId1 = insertSavedInvoice({ invoiceNumber: 'INV-FY-1', date: '20/12/2026' }); // FY 2026-27
    const invId1Lower = insertSavedInvoice({ invoiceNumber: 'inv-fy-1', date: '21/12/2026' }); // Same FY 2026-27
    const invIdPrevFy = insertSavedInvoice({ invoiceNumber: 'INV-FY-1', date: '15/02/2026' }); // FY 2025-26

    axios.post.mockResolvedValue({ status: 200, data: { token: 'jwt-sandbox' } });
    axios.mockResolvedValue({
      data: {
        results: {
          status: 'Success',
          code: 200,
          message: { Irn: 'b'.repeat(64), AckNo: 1002, AckDt: '2026-12-21', SignedQRCode: 'qr-fy' }
        }
      }
    });

    const res1 = createMockRes();
    await einvoiceIrnController.generateIrn({ user: { id: 1 }, body: { invoice_id: invId1 } }, res1);
    expect(res1.statusCode).toBe(200);

    // Lowercase in same FY hits existing GENERATED record (idempotent)
    const callsBefore = axios.mock.calls.length;
    const resLower = createMockRes();
    await einvoiceIrnController.generateIrn({ user: { id: 1 }, body: { invoice_id: invId1Lower } }, resLower);
    expect(resLower.statusCode).toBe(200);
    expect(resLower.body.data.idempotent).toBe(true);
    expect(axios.mock.calls.length).toBe(callsBefore);

    // Same number in FY 2025-26 is treated as a separate document
    const resPrev = createMockRes();
    await einvoiceIrnController.generateIrn({ user: { id: 1 }, body: { invoice_id: invIdPrevFy } }, resPrev);
    expect(resPrev.statusCode).toBe(200);
    expect(resPrev.body.data.idempotent).toBeUndefined();
  });

  test('FAILED invoice can be corrected & retried; CANCELLED invoice number cannot be reused', async () => {
    const invId = insertSavedInvoice({ invoiceNumber: 'INV-RETRY-1', hsn: '847130' });
    axios.post.mockResolvedValue({ status: 200, data: { token: 'jwt-sandbox' } });
    axios.mockResolvedValueOnce({
      data: { results: { status: 'Failed', code: 204, errorMessage: 'Temporary IRP error' } }
    });

    const failRes = createMockRes();
    await einvoiceIrnController.generateIrn({ user: { id: 1 }, body: { invoice_id: invId } }, failRes);
    expect(failRes.statusCode).toBe(400);

    // Retry corrected FAILED invoice -> succeeds
    axios.mockResolvedValueOnce({
      data: {
        results: {
          status: 'Success',
          code: 200,
          message: { Irn: 'c'.repeat(64), AckNo: 1003, AckDt: '2026-12-21', SignedQRCode: 'qr-retried' }
        }
      }
    });
    const retryRes = createMockRes();
    await einvoiceIrnController.generateIrn({ user: { id: 1 }, body: { invoice_id: invId } }, retryRes);
    expect(retryRes.statusCode).toBe(200);
    expect(retryRes.body.data.transaction.status).toBe('GENERATED');

    // Simulate CANCELLED transaction and verify reuse is blocked
    const cancelledInvId = insertSavedInvoice({ invoiceNumber: 'INV-CANC-1' });
    mockSqliteDb
      .prepare(`
        INSERT INTO einvoice_transactions (
          user_id, invoice_id, environment, seller_gstin, doc_type, financial_year,
          doc_no, doc_no_norm, doc_date, supply_type, total_invoice_value, request_hash, status
        ) VALUES (1, ?, 'sandbox', ?, 'INV', '2026-27', 'INV-CANC-1', 'INV-CANC-1', '20/12/2026', 'B2B', 1180, 'hash', 'CANCELLED')
      `)
      .run(cancelledInvId, SELLER_GSTIN);

    const reuseRes = createMockRes();
    await einvoiceIrnController.generateIrn({ user: { id: 1 }, body: { invoice_id: cancelledInvId } }, reuseRes);
    expect(reuseRes.statusCode).toBe(409);
    expect(reuseRes.body.error.code).toBe('CANCELLED_DOC_NUMBER_LOCKED');
  });

  test('Timeout stays PENDING; ambiguous lookup keeps PENDING; mismatched IRN is rejected; matching IRN recovers', async () => {
    const invId = insertSavedInvoice({ invoiceNumber: 'INV-TMO-2', date: '20/12/2026', total: 1180 });
    axios.post.mockResolvedValue({ status: 200, data: { token: 'jwt-sandbox' } });
    axios.mockRejectedValueOnce({ code: 'ECONNABORTED', message: 'timeout of 30000ms exceeded' });

    const tmoRes = createMockRes();
    await einvoiceIrnController.generateIrn({ user: { id: 1 }, body: { invoice_id: invId } }, tmoRes);
    expect(tmoRes.statusCode).toBe(504);

    const tx = mockSqliteDb.prepare('SELECT id, status FROM einvoice_transactions WHERE doc_no_norm = ?').get('INV-TMO-2');
    expect(tx.status).toBe('PENDING');

    // 1. Ambiguous lookup error -> keeps PENDING
    axios.mockResolvedValueOnce({ data: { results: { status: 'Failed', code: 500, errorMessage: 'Upstream busy' } } });
    const ambigRes = createMockRes();
    await einvoiceIrnController.resolvePendingIrn({ user: { id: 1 }, body: { transaction_id: tx.id } }, ambigRes);
    expect(ambigRes.statusCode).toBe(502);
    expect(mockSqliteDb.prepare('SELECT status FROM einvoice_transactions WHERE id = ?').get(tx.id).status).toBe('PENDING');

    // 2. Mismatched SignedInvoice total -> rejected (409 RECOVERED_IRN_MISMATCH)
    axios.mockResolvedValueOnce({
      data: {
        results: {
          status: 'Success',
          code: 200,
          message: {
            Irn: 'd'.repeat(64),
            SignedInvoice: makeSignedInvoiceJwt({
              SellerDtls: { Gstin: SELLER_GSTIN },
              DocDtls: { Typ: 'INV', No: 'INV-TMO-2', Dt: '20/12/2026' },
              ValDtls: { TotInvVal: 9999 }
            }),
            SignedQRCode: 'qr-bad'
          }
        }
      }
    });
    const mismatchRes = createMockRes();
    await einvoiceIrnController.resolvePendingIrn({ user: { id: 1 }, body: { transaction_id: tx.id } }, mismatchRes);
    expect(mismatchRes.statusCode).toBe(409);
    expect(mismatchRes.body.error.code).toBe('RECOVERED_IRN_MISMATCH');

    // 3. Matching SignedInvoice -> accepted as GENERATED
    axios.mockResolvedValueOnce({
      data: {
        results: {
          status: 'Success',
          code: 200,
          message: {
            Irn: 'e'.repeat(64),
            AckNo: 555,
            AckDt: '2026-12-21',
            SignedInvoice: makeSignedInvoiceJwt({
              SellerDtls: { Gstin: SELLER_GSTIN },
              DocDtls: { Typ: 'INV', No: 'INV-TMO-2', Dt: '20/12/2026' },
              ValDtls: { TotInvVal: 1180 }
            }),
            SignedQRCode: 'qr-verified'
          }
        }
      }
    });
    const okRes = createMockRes();
    await einvoiceIrnController.resolvePendingIrn({ user: { id: 1 }, body: { transaction_id: tx.id } }, okRes);
    expect(okRes.statusCode).toBe(200);
    expect(okRes.body.data.transaction.status).toBe('GENERATED');

    // 4. Separate doc where lookup clearly says 2154 not found -> transitions PENDING -> FAILED
    const invNotFound = insertSavedInvoice({ invoiceNumber: 'INV-NF-1', date: '20/12/2026' });
    axios.mockRejectedValueOnce({ code: 'ECONNABORTED', message: 'timeout' });
    await einvoiceIrnController.generateIrn({ user: { id: 1 }, body: { invoice_id: invNotFound } }, createMockRes());
    const nfTx = mockSqliteDb.prepare('SELECT id FROM einvoice_transactions WHERE doc_no_norm = ?').get('INV-NF-1');

    axios.mockResolvedValueOnce({ data: { results: { status: 'Failed', code: 204, errorMessage: '2154: IRN details are not found' } } });
    const nfRes = createMockRes();
    await einvoiceIrnController.resolvePendingIrn({ user: { id: 1 }, body: { transaction_id: nfTx.id } }, nfRes);
    expect(nfRes.statusCode).toBe(200);
    expect(nfRes.body.data.transaction.status).toBe('FAILED');
  });

  test('Double-click / concurrent requests: only 1 external call, second receives 409 EINVOICE_IN_PROGRESS', async () => {
    const invId = insertSavedInvoice({ invoiceNumber: 'INV-RACE-2' });
    axios.post.mockResolvedValue({ status: 200, data: { token: 'jwt-sandbox' } });
    let resolveSlowCall;
    axios.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSlowCall = () =>
            resolve({
              data: {
                results: {
                  status: 'Success',
                  code: 200,
                  message: { Irn: 'f'.repeat(64), AckNo: 999, AckDt: '2026-12-21', SignedQRCode: 'qr-race' }
                }
              }
            });
        })
    );

    const res1 = createMockRes();
    const res2 = createMockRes();
    const p1 = einvoiceIrnController.generateIrn({ user: { id: 1 }, body: { invoice_id: invId } }, res1);
    const p2 = einvoiceIrnController.generateIrn({ user: { id: 1 }, body: { invoice_id: invId } }, res2);

    await new Promise((r) => setTimeout(r, 20));
    resolveSlowCall();
    await Promise.all([p1, p2]);

    expect([res1.statusCode, res2.statusCode].sort()).toEqual([200, 409]);
    expect(axios).toHaveBeenCalledTimes(1);
  });
});
