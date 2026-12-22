const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

process.env.NODE_ENV = 'test';
process.env.MASTERS_INDIA_ENV = 'sandbox';
process.env.MASTERS_INDIA_SANDBOX_USER = 'sandbox_gsp_user';
process.env.MASTERS_INDIA_SANDBOX_PASSWORD = 'sandbox_gsp_password';
process.env.GST_CREDENTIAL_ENCRYPTION_KEY_V1 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.GST_CREDENTIAL_ENCRYPTION_KEY_V2 = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
process.env.GST_CREDENTIAL_KEY_VERSION = '1';

jest.mock('axios');
const axios = require('axios');

const mockSqliteDb = new Database(':memory:');
mockSqliteDb.exec(`
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    username TEXT,
    business_name TEXT,
    settings TEXT
  );
  CREATE TABLE branches (
    id INTEGER PRIMARY KEY,
    user_id INTEGER,
    name TEXT,
    gstin TEXT,
    address TEXT,
    city TEXT,
    pincode TEXT
  );
`);
const migrationSql = fs.readFileSync(
  path.join(__dirname, '../migrations/phase1_gst_einvoice_settings.sqlite.sql'),
  'utf8'
);
mockSqliteDb.exec(migrationSql);

mockSqliteDb.prepare('INSERT INTO users (id, username, business_name, settings) VALUES (?, ?, ?, ?)').run(
  1,
  'tenant_a',
  'Tenant A Pvt Ltd',
  JSON.stringify({ gstinRef: '29ABCDE1234F1Z5', address: 'MG Road', pincode: '560001' })
);
mockSqliteDb.prepare('INSERT INTO users (id, username, business_name, settings) VALUES (?, ?, ?, ?)').run(
  2,
  'tenant_b',
  'Tenant B Pvt Ltd',
  JSON.stringify({ gstinRef: '27XYZAB5678G1Z2', address: 'BKC', pincode: '400051' })
);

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

const {
  encryptSecret,
  decryptSecret,
  rotateSecret,
  maskSecret
} = require('../utils/credentialCrypto');
const mastersIndiaService = require('../services/mastersIndiaService');
const einvoiceSettingsController = require('../controllers/einvoiceSettingsController');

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

describe('Foundation & Phase 1 Review: Auth, Encryption, Pending Verification & PAN Turnover', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mastersIndiaService.clearAllTokens();
  });

  test('AES-256-GCM encrypts, decrypts, masks, and rotates keys', () => {
    const encV1 = encryptSecret('IrpPass@123', 1);
    expect(encV1).toMatch(/^v1:/);
    expect(encV1).not.toContain('IrpPass@123');
    expect(decryptSecret(encV1)).toBe('IrpPass@123');

    const encV2 = rotateSecret(encV1, 2);
    expect(encV2).toMatch(/^v2:/);
    expect(decryptSecret(encV2)).toBe('IrpPass@123');
    expect(maskSecret('IrpUser99')).toBe('Ir•••••99');
  });

  test('Caches token per (userId, gstin, environment) and retries once on 401', async () => {
    axios.post.mockResolvedValueOnce({ status: 200, data: { token: 'jwt-token-1' } });
    axios.mockImplementationOnce(() =>
      Promise.reject({ response: { status: 401, data: { error: 'Signature has expired' } } })
    );
    axios.post.mockResolvedValueOnce({ status: 200, data: { token: 'jwt-token-2' } });
    axios.mockImplementationOnce(() =>
      Promise.resolve({ data: { results: { status: 'Success', code: 200, message: { Status: 'ACT' } } } })
    );

    const res = await mastersIndiaService.getGstinDetails({
      userId: 1,
      userGstin: '29ABCDE1234F1Z5',
      gstin: '29ABCDE1234F1Z5',
      environment: 'sandbox'
    });

    expect(res.results.status).toBe('Success');
    expect(axios.post).toHaveBeenCalledTimes(2);
    expect(axios).toHaveBeenCalledTimes(2);
  });

  test('Rejects turnover_band="unknown" so user must choose', async () => {
    const res = createMockRes();
    await einvoiceSettingsController.saveAndVerifyEinvoiceSettings(
      {
        user: { id: 1 },
        body: {
          gstin: '29ABCDE1234F1Z5',
          legal_name: 'Tenant A Pvt Ltd',
          address1: '100 MG Road',
          pincode: '560001',
          turnover_band: 'unknown'
        }
      },
      res
    );
    expect(res.statusCode).toBe(400);
    expect(res.body.error.message).toContain('Turnover Band');
  });

  test('Save & Verify sets PENDING_VERIFICATION while adapter is stub, blocks IRN, and encrypts DB secrets', async () => {
    axios.post.mockResolvedValueOnce({ status: 200, data: { token: 'jwt-abc' } });
    axios.mockResolvedValueOnce({
      data: {
        results: {
          status: 'Success',
          code: 200,
          message: { Gstin: '29ABCDE1234F1Z5', Status: 'ACT', BlkStatus: 'U', TxpType: 'REG' }
        }
      }
    });

    const req = {
      user: { id: 1 },
      body: {
        gstin: '29ABCDE1234F1Z5',
        environment: 'sandbox',
        einvoice_enabled: true,
        ewaybill_enabled: false,
        legal_name: 'Tenant A Pvt Ltd',
        address1: '100 MG Road',
        pincode: '560001',
        turnover_band: '10cr_and_above',
        einvoice_api_username: 'irp_user_a',
        einvoice_api_password: 'irp_secret_password_a'
      }
    };
    const res = createMockRes();
    await einvoiceSettingsController.saveAndVerifyEinvoiceSettings(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.data.setting.connection_status).toBe('PENDING_VERIFICATION');
    expect(res.body.data.irn_eligibility.allowed).toBe(false);
    expect(res.body.data.setting.einvoice_api_password).toBeUndefined();
    expect(res.body.data.setting.has_einvoice_credentials).toBe(true);

    const dbRow = mockSqliteDb
      .prepare('SELECT * FROM gst_einvoice_settings WHERE user_id = 1 AND gstin = ?')
      .get('29ABCDE1234F1Z5');
    expect(dbRow.einvoice_api_password_enc).toMatch(/^v1:/);
    expect(dbRow.einvoice_api_password_enc).not.toContain('irp_secret_password_a');
  });

  test('PAN-wide turnover consistency: updating one GSTIN syncs turnover_band across same PAN', async () => {
    axios.post.mockResolvedValueOnce({ status: 200, data: { token: 'jwt-abc' } });
    axios.mockResolvedValueOnce({
      data: {
        results: {
          status: 'Success',
          code: 200,
          message: { Gstin: '27ABCDE1234F1Z9', Status: 'ACT', BlkStatus: 'U' }
        }
      }
    });

    // Same PAN ABCDE1234F in Maharashtra (27), choosing 5cr_to_10cr
    const res = createMockRes();
    await einvoiceSettingsController.saveAndVerifyEinvoiceSettings(
      {
        user: { id: 1 },
        body: {
          gstin: '27ABCDE1234F1Z9',
          environment: 'sandbox',
          einvoice_enabled: true,
          legal_name: 'Tenant A MH Branch',
          address1: 'BKC',
          pincode: '400051',
          turnover_band: '5cr_to_10cr',
          einvoice_api_username: 'irp_user_mh',
          einvoice_api_password: 'irp_password_mh'
        }
      },
      res
    );

    expect(res.statusCode).toBe(200);
    const kaRow = mockSqliteDb
      .prepare('SELECT turnover_band FROM gst_einvoice_settings WHERE user_id = 1 AND gstin = ?')
      .get('29ABCDE1234F1Z5');
    expect(kaRow.turnover_band).toBe('5cr_to_10cr');
  });

  test('Server Masters India login failure (206) is a system error: alerts admin and leaves customer status unchanged', async () => {
    const alertSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    axios.post.mockResolvedValueOnce({
      status: 206,
      data: { error: 'Unable to login with provided credential' }
    });

    const req = {
      user: { id: 1 },
      body: {
        gstin: '29ABCDE1234F1Z5',
        environment: 'sandbox',
        einvoice_enabled: true,
        legal_name: 'Tenant A Pvt Ltd',
        address1: '100 MG Road',
        pincode: '560001',
        turnover_band: '5cr_to_10cr',
        einvoice_api_username: 'irp_user_a',
        einvoice_api_password: 'irp_secret_password_a'
      }
    };
    const res = createMockRes();
    await einvoiceSettingsController.saveAndVerifyEinvoiceSettings(req, res);

    expect(res.statusCode).toBe(503);
    expect(res.body.error.code).toBe('SYSTEM_AUTH_ERROR');
    expect(alertSpy).toHaveBeenCalled();

    const dbRow = mockSqliteDb
      .prepare('SELECT connection_status FROM gst_einvoice_settings WHERE user_id = 1 AND gstin = ?')
      .get('29ABCDE1234F1Z5');
    expect(dbRow.connection_status).toBe('PENDING_VERIFICATION');
    alertSpy.mockRestore();
  });

  test('Inactive or blocked customer GSTIN sets ACTION_REQUIRED', async () => {
    axios.post.mockResolvedValueOnce({ status: 200, data: { token: 'jwt-abc' } });
    axios.mockResolvedValueOnce({
      data: {
        results: {
          status: 'Success',
          code: 200,
          message: { Gstin: '29ABCDE1234F1Z5', Status: 'CAN', BlkStatus: 'U' }
        }
      }
    });

    const res = createMockRes();
    await einvoiceSettingsController.saveAndVerifyEinvoiceSettings(
      {
        user: { id: 1 },
        body: {
          gstin: '29ABCDE1234F1Z5',
          environment: 'sandbox',
          einvoice_enabled: true,
          legal_name: 'Tenant A Pvt Ltd',
          address1: '100 MG Road',
          pincode: '560001',
          turnover_band: '5cr_to_10cr',
          einvoice_api_username: 'irp_user_a',
          einvoice_api_password: 'irp_secret_password_a'
        }
      },
      res
    );

    expect(res.statusCode).toBe(400);
    expect(res.body.error.code).toBe('ACTION_REQUIRED');
    const dbRow = mockSqliteDb
      .prepare('SELECT connection_status FROM gst_einvoice_settings WHERE user_id = 1 AND gstin = ?')
      .get('29ABCDE1234F1Z5');
    expect(dbRow.connection_status).toBe('ACTION_REQUIRED');
  });

  test('Timeout preserves prior status and does NOT mark ACTION_REQUIRED', async () => {
    mockSqliteDb
      .prepare("UPDATE gst_einvoice_settings SET connection_status = 'PENDING_VERIFICATION' WHERE user_id = 1 AND gstin = ?")
      .run('29ABCDE1234F1Z5');

    axios.post.mockRejectedValueOnce({ code: 'ECONNABORTED', message: 'timeout of 15000ms exceeded' });

    const res = createMockRes();
    await einvoiceSettingsController.saveAndVerifyEinvoiceSettings(
      {
        user: { id: 1 },
        body: {
          gstin: '29ABCDE1234F1Z5',
          environment: 'sandbox',
          einvoice_enabled: true,
          legal_name: 'Tenant A Pvt Ltd',
          address1: '100 MG Road',
          pincode: '560001',
          turnover_band: '5cr_to_10cr',
          einvoice_api_username: 'irp_user_a',
          einvoice_api_password: 'irp_secret_password_a'
        }
      },
      res
    );

    expect(res.statusCode).toBe(504);
    expect(res.body.error.code).toBe('MASTERS_INDIA_TIMEOUT');
    const dbRow = mockSqliteDb
      .prepare('SELECT connection_status FROM gst_einvoice_settings WHERE user_id = 1 AND gstin = ?')
      .get('29ABCDE1234F1Z5');
    expect(dbRow.connection_status).toBe('PENDING_VERIFICATION');
  });

  test('Production IRN is blocked until GSTIN ownership is verified', () => {
    const blocked = einvoiceSettingsController.canGenerateIrn({
      einvoice_enabled: 1,
      is_exempt_entity: 0,
      connection_status: 'CONNECTED',
      environment: 'production',
      gstin_ownership_verified: 0
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain('ownership');

    const allowed = einvoiceSettingsController.canGenerateIrn({
      einvoice_enabled: 1,
      is_exempt_entity: 0,
      connection_status: 'CONNECTED',
      environment: 'production',
      gstin_ownership_verified: 1
    });
    expect(allowed.allowed).toBe(true);
  });

  test('Cross-tenant isolation: Customer 2 cannot read or delete Customer 1 settings', async () => {
    const getRes = createMockRes();
    await einvoiceSettingsController.getEinvoiceSettings(
      { user: { id: 2 }, query: { environment: 'sandbox' } },
      getRes
    );
    expect(getRes.statusCode).toBe(200);
    expect(getRes.body.data.settings).toHaveLength(0);

    const delRes = createMockRes();
    await einvoiceSettingsController.deleteEinvoiceSetting(
      { user: { id: 2 }, params: { gstin: '29ABCDE1234F1Z5' }, query: { environment: 'sandbox' } },
      delRes
    );
    expect(delRes.statusCode).toBe(404);
  });
});
