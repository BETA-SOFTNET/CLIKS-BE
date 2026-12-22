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
    ) VALUES (?, ?, ?, 'sandbox', 1, 1, 'Seller Co', 'MG Road', '560001', '29', '5cr_to_10cr', 'PENDING_VERIFICATION')
  `)
  .run(1, SELLER_GSTIN, SELLER_GSTIN.slice(2, 12));

function insertSavedInvoice({ invoiceNumber, date = '22/12/2026', total = 1180, pos = '29' }) {
  const items = JSON.stringify([
    {
      name: 'Widget',
      hsn_code: '847130',
      unit: 'PCS',
      quantity: 1,
      unit_price: 1000,
      cgst_amount: pos === '29' ? 90 : 0,
      sgst_amount: pos === '29' ? 90 : 0,
      igst_amount: pos === '29' ? 0 : 180,
      total_item_value: total
    }
  ]);
  return mockSqliteDb
    .prepare(`
      INSERT INTO business_invoices (
        user_id, invoice_number, date, client_name, client_gstin,
        billing_address, place_of_supply, buyer_pincode, items, total_amount, shop_gstin
      ) VALUES (1, ?, ?, 'Buyer Co', ?, 'Bangalore', ?, '560002', ?, ?, ?)
    `)
    .run(invoiceNumber, date, BUYER_GSTIN, pos, items, total, SELLER_GSTIN).lastInsertRowid;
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
const ewayBillIrnController = require('../controllers/ewayBillIrnController');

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

describe('Phases 5 & 6: Cancellation, Credit/Debit Notes, Schema 1.2 & e-Way Bill by IRN', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mastersIndiaService.clearAllTokens();
  });

  test('Credit Note includes preceding_document_details and Schema 1.2 RCMDOM works from 01/01/2027', async () => {
    const crnInvId = insertSavedInvoice({ invoiceNumber: 'CRN-100', date: '22/12/2026' });
    axios.post.mockResolvedValue({ status: 200, data: { token: 'jwt-sandbox' } });
    axios.mockResolvedValue({
      data: {
        results: {
          status: 'Success',
          code: 200,
          requestId: 'req-crn-1',
          message: { Irn: '1'.repeat(64), AckNo: 2001, AckDt: '2026-12-22 10:00:00', SignedQRCode: 'qr-crn' }
        }
      }
    });

    const crnRes = createMockRes();
    await einvoiceIrnController.generateIrn(
      {
        user: { id: 1 },
        body: {
          invoice_id: crnInvId,
          document_type: 'CRN',
          preceding_invoice_no: 'INV-099',
          preceding_invoice_date: '15/12/2026'
        }
      },
      crnRes
    );
    expect(crnRes.statusCode).toBe(200);
    expect(axios.mock.calls[0][0].data.reference_details.preceding_document_details[0].reference_of_original_invoice).toBe('INV-099');

    // Schema 1.2 RCMDOM on 05/01/2027
    const rcmInvId = insertSavedInvoice({ invoiceNumber: 'RCM-2027-1', date: '05/01/2027' });
    const rcmRes = createMockRes();
    await einvoiceIrnController.generateIrn(
      { user: { id: 1 }, body: { invoice_id: rcmInvId, supply_type: 'RCMDOM' } },
      rcmRes
    );
    expect(rcmRes.statusCode).toBe(200);
  });

  test('Phase 6 EWB failure keeps IRN intact; retry succeeds; Part-B update works', async () => {
    const invId = insertSavedInvoice({ invoiceNumber: 'INV-EWB-1', date: '22/12/2026' });
    axios.post.mockResolvedValue({ status: 200, data: { token: 'jwt-sandbox' } });
    axios.mockResolvedValueOnce({
      data: {
        results: {
          status: 'Success',
          code: 200,
          message: { Irn: '2'.repeat(64), AckNo: 3001, AckDt: '2026-12-22 10:00:00', SignedQRCode: 'qr-ewb' }
        }
      }
    });
    const irnRes = createMockRes();
    await einvoiceIrnController.generateIrn({ user: { id: 1 }, body: { invoice_id: invId } }, irnRes);
    const txId = irnRes.body.data.transaction.id;

    // 1. EWB fails -> IRN remains GENERATED
    axios.mockResolvedValueOnce({
      data: { results: { status: 'Failed', code: 204, errorMessage: '4013: Invalid distance' } }
    });
    const ewbFail = createMockRes();
    await ewayBillIrnController.generateEwbByIrn(
      { user: { id: 1 }, body: { transaction_id: txId, transportation_mode: '1', distance: 100, vehicle_number: 'KA01AB1234' } },
      ewbFail
    );
    expect(ewbFail.statusCode).toBe(400);
    expect(mockSqliteDb.prepare('SELECT status FROM einvoice_transactions WHERE id = ?').get(txId).status).toBe('GENERATED');

    // 2. Retry EWB succeeds
    axios.mockResolvedValueOnce({
      data: {
        results: {
          status: 'Success',
          code: 200,
          requestId: 'req-ewb-1',
          message: { EwbNo: 401008880911, EwbDt: '22/12/2026 10:05:00 AM', EwbValidTill: '23/12/2026 11:59:00 PM' }
        }
      }
    });
    const ewbOk = createMockRes();
    await ewayBillIrnController.generateEwbByIrn(
      { user: { id: 1 }, body: { transaction_id: txId, transportation_mode: '1', distance: 250, vehicle_number: 'KA01AB1234' } },
      ewbOk
    );
    expect(ewbOk.statusCode).toBe(200);
    expect(ewbOk.body.data.eway_bill.eway_bill_no).toBe('401008880911');

    // 3. Part-B update
    axios.mockResolvedValueOnce({
      data: {
        results: {
          status: 'Success',
          code: 200,
          message: { vehUpdDate: '22/12/2026 11:00:00 AM', validUpto: '24/12/2026 11:59:00 PM' }
        }
      }
    });
    const partBRes = createMockRes();
    await ewayBillIrnController.updateEwayBillPartB(
      { user: { id: 1 }, params: { ewayBillNo: '401008880911' }, body: { vehicle_number: 'KA01CD5678' } },
      partBRes
    );
    expect(partBRes.statusCode).toBe(200);
    expect(partBRes.body.data.eway_bill.vehicle_no).toBe('KA01CD5678');

    // 4. Cancel IRN blocked while EWB is ACTIVE
    const cancelBlocked = createMockRes();
    await einvoiceIrnController.cancelIrn(
      { user: { id: 1 }, params: { id: txId }, body: { now: '2026-12-22T12:00:00+05:30' } },
      cancelBlocked
    );
    expect(cancelBlocked.statusCode).toBe(409);
    expect(cancelBlocked.body.error.code).toBe('ACTIVE_EWB_EXISTS');

    // 5. Cancel EWB first -> then Cancel IRN succeeds
    axios.mockResolvedValueOnce({
      data: { results: { status: 'Success', code: 200, message: { ewayBillNo: 401008880911, cancelDate: '22/12/2026 12:05:00 PM' } } }
    });
    const ewbCancel = createMockRes();
    await ewayBillIrnController.cancelEwayBill(
      { user: { id: 1 }, params: { ewayBillNo: '401008880911' }, body: { now: '2026-12-22T12:05:00+05:30' } },
      ewbCancel
    );
    expect(ewbCancel.statusCode).toBe(200);

    axios.mockResolvedValueOnce({
      data: { results: { status: 'Success', code: 200, message: { Irn: '2'.repeat(64), CancelDate: '2026-12-22 12:06:00' } } }
    });
    const irnCancel = createMockRes();
    await einvoiceIrnController.cancelIrn(
      { user: { id: 1 }, params: { id: txId }, body: { now: '2026-12-22T12:06:00+05:30' } },
      irnCancel
    );
    expect(irnCancel.statusCode).toBe(200);
    expect(irnCancel.body.data.transaction.status).toBe('CANCELLED');
  });

  test('Blocks IRN cancellation after 24h and blocks EWB cancellation if verified in transit', async () => {
    const invId = insertSavedInvoice({ invoiceNumber: 'INV-24H-1', date: '20/12/2026' });
    axios.post.mockResolvedValue({ status: 200, data: { token: 'jwt-sandbox' } });
    axios.mockResolvedValueOnce({
      data: {
        results: {
          status: 'Success',
          code: 200,
          message: { Irn: '3'.repeat(64), AckNo: 4001, AckDt: '2026-12-20 10:00:00', SignedQRCode: 'qr-24h' }
        }
      }
    });
    const irnRes = createMockRes();
    await einvoiceIrnController.generateIrn({ user: { id: 1 }, body: { invoice_id: invId } }, irnRes);
    const txId = irnRes.body.data.transaction.id;

    // 26 hours later -> IRN cancellation blocked
    const lateCancel = createMockRes();
    await einvoiceIrnController.cancelIrn(
      { user: { id: 1 }, params: { id: txId }, body: { now: '2026-12-21T12:00:00+05:30' } },
      lateCancel
    );
    expect(lateCancel.statusCode).toBe(400);
    expect(lateCancel.body.error.code).toBe('IRN_CANCEL_WINDOW_EXPIRED');

    // Verified in transit -> EWB cancel blocked
    mockSqliteDb
      .prepare(`
        INSERT INTO eway_bills (user_id, einvoice_transaction_id, irn, seller_gstin, eway_bill_no, ewb_dt, status, verified_in_transit)
        VALUES (1, ?, ?, ?, '999000111222', '22/12/2026 10:00:00 AM', 'ACTIVE', 1)
      `)
      .run(txId, '3'.repeat(64), SELLER_GSTIN);

    const transitCancel = createMockRes();
    await ewayBillIrnController.cancelEwayBill(
      { user: { id: 1 }, params: { ewayBillNo: '999000111222' }, body: {} },
      transitCancel
    );
    expect(transitCancel.statusCode).toBe(409);
    expect(transitCancel.body.error.code).toBe('EWB_VERIFIED_IN_TRANSIT');
  });
});
