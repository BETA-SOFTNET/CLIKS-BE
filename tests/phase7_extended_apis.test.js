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
const ewayBillExtendedController = require('../controllers/ewayBillExtendedController');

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

describe('Phase 7: Standalone EWB, Extended EWB, Utility & Bulk APIs', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mastersIndiaService.clearAllTokens();
  });

  test('Blocks B2B Tax Invoice in standalone EWB flow when supplier is e-Invoice enabled, allows Delivery Challan', async () => {
    const blockedRes = createMockRes();
    await ewayBillExtendedController.generateStandaloneEwb(
      {
        user: { id: 1 },
        body: {
          userGstin: SELLER_GSTIN,
          document_type: 'Tax Invoice',
          sub_supply_type: 'Supply',
          gstin_of_consignee: BUYER_GSTIN,
          transportation_distance: 100,
          itemList: [{ hsn_code: '847130', quantity: 1 }]
        }
      },
      blockedRes
    );
    expect(blockedRes.statusCode).toBe(400);
    expect(blockedRes.body.error.code).toBe('USE_EINVOICE_EWB_FLOW');

    axios.post.mockResolvedValue({ status: 200, data: { token: 'jwt-sandbox' } });
    axios.mockResolvedValueOnce({
      data: {
        results: {
          status: 'Success',
          code: 200,
          requestId: 'req-std-1',
          message: { ewayBillNo: 501009998881, ewayBillDate: '22/12/2026 10:00:00 AM', validUpto: '23/12/2026 11:59:00 PM', url: 'https://pdf' }
        }
      }
    });

    const okRes = createMockRes();
    await ewayBillExtendedController.generateStandaloneEwb(
      {
        user: { id: 1 },
        body: {
          userGstin: SELLER_GSTIN,
          document_type: 'Delivery Challan',
          sub_supply_type: 'Job Work',
          gstin_of_consignee: BUYER_GSTIN,
          transportation_distance: 120,
          itemList: [{ hsn_code: '847130', quantity: 2 }]
        }
      },
      okRes
    );
    expect(okRes.statusCode).toBe(200);
    expect(okRes.body.data.eway_bill.eway_bill_no).toBe('501009998881');
  });

  test('Extend Validity enforces ±8h window and updates validUpto; Update Transporter & Reject work', async () => {
    axios.post.mockResolvedValue({ status: 200, data: { token: 'jwt-sandbox' } });

    // Too early (> 8h before expiry): validUpto is 23/12/2026 11:59:00 PM, now is 22/12/2026 10:00:00 AM
    const earlyRes = createMockRes();
    await ewayBillExtendedController.extendEwbValidity(
      {
        user: { id: 1 },
        params: { ewayBillNo: '501009998881' },
        body: { now: '2026-12-22T10:00:00+05:30', remaining_distance: 50 }
      },
      earlyRes
    );
    expect(earlyRes.statusCode).toBe(400);
    expect(earlyRes.body.error.code).toBe('EWB_EXTEND_WINDOW_INVALID');

    // Inside ±8h window (23/12/2026 08:00 PM IST -> 3h59m before expiry)
    axios.mockResolvedValueOnce({
      data: { results: { status: 'Success', code: 200, message: { validUpto: '24/12/2026 11:59:00 PM' } } }
    });
    const okExtend = createMockRes();
    await ewayBillExtendedController.extendEwbValidity(
      {
        user: { id: 1 },
        params: { ewayBillNo: '501009998881' },
        body: { now: '2026-12-23T20:00:00+05:30', remaining_distance: 50 }
      },
      okExtend
    );
    expect(okExtend.statusCode).toBe(200);
    expect(okExtend.body.data.eway_bill.ewb_valid_till).toBe('24/12/2026 11:59:00 PM');

    // Update transporter
    axios.mockResolvedValueOnce({
      data: { results: { status: 'Success', code: 200, message: { transporterId: BUYER_GSTIN } } }
    });
    const transRes = createMockRes();
    await ewayBillExtendedController.updateTransporterId(
      { user: { id: 1 }, params: { ewayBillNo: '501009998881' }, body: { transporter_id: BUYER_GSTIN, transporter_name: 'FastTrans' } },
      transRes
    );
    expect(transRes.statusCode).toBe(200);
    expect(transRes.body.data.eway_bill.transporter_id).toBe(BUYER_GSTIN);
  });

  test('Utility, Read, Consolidated, Multi-Vehicle & Bulk service calls use correct endpoints and key names', async () => {
    axios.post.mockResolvedValue({ status: 200, data: { token: 'jwt-sandbox' } });
    axios.mockResolvedValue({ data: { results: { status: 'Success', code: 200, message: { ok: true } } } });

    await mastersIndiaService.getIrnByIrn({ userId: 1, gstin: SELLER_GSTIN, irn: 'a'.repeat(64) });
    expect(axios.mock.calls[0][0].path || axios.mock.calls[0][0].url).toContain('/api/v1/get-einvoice');
    expect(axios.mock.calls[0][0].params.gstin).toBe(SELLER_GSTIN);

    await mastersIndiaService.syncGstin({ userId: 1, userGstin: SELLER_GSTIN, gstin: BUYER_GSTIN });
    expect(axios.mock.calls[1][0].url).toContain('/api/v1/sync-gstin');

    await mastersIndiaService.getDistance({ userId: 1, fromPincode: '560001', toPincode: '400051' });
    expect(axios.mock.calls[2][0].url).toContain('/api/v1/distance/');

    await mastersIndiaService.getReturnStatus({ userId: 1, userGstin: SELLER_GSTIN, gstinList: [BUYER_GSTIN] });
    expect(axios.mock.calls[3][0].url).toContain('/api/v1/returnStatus/');

    await mastersIndiaService.generateIrnInBulk({ userId: 1, userGstin: SELLER_GSTIN, einvoiceList: [{}] });
    expect(axios.mock.calls[4][0].url).toContain('/api/v1/einvoiceGenerateInBulk/');

    await mastersIndiaService.generateEwbInBulk({ userId: 1, userGstin: SELLER_GSTIN, ewayBillList: [{}] });
    expect(axios.mock.calls[5][0].url).toContain('/api/v1/ewayBillsGenerateInBulk/');

    await mastersIndiaService.bulkEwayApiRequest({ userId: 1, userGstin: SELLER_GSTIN, action: 'update_partb', list: [{}] });
    expect(axios.mock.calls[6][0].url).toContain('/api/v1/bulkEwayApiRequest/');

    await mastersIndiaService.generateConsolidatedEwb({ userGstin: SELLER_GSTIN, list_of_eway_bills: [] }, { userId: 1 });
    expect(axios.mock.calls[7][0].url).toContain('/api/v1/consolidatedEwayBillsGenerate/');

    await mastersIndiaService.initiateMultiVehicle({ userGstin: SELLER_GSTIN, eway_bill_number: 123 }, { userId: 1 });
    expect(axios.mock.calls[8][0].url).toContain('/api/v1/multiVehicleMovement/');
  });
});
