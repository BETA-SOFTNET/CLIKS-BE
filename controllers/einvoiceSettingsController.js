const db = require('../db/connection');
const { sendSuccess, sendError } = require('../utils/response');
const {
  encryptSecret,
  decryptSecret,
  getActiveKeyVersion,
  maskSecret
} = require('../utils/credentialCrypto');
const mastersIndiaService = require('../services/mastersIndiaService');
const { verifyPortalCredentialsStub } = require('../services/mastersIndiaCredentialAdapter');

const GSTIN_FORMAT_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const PINCODE_REGEX = /^[1-9][0-9]{5}$/;
const VALID_TURNOVER_BANDS = ['under_5cr', '5cr_to_10cr', '10cr_and_above'];

const EXEMPT_TAXPAYER_CLASSES = [
  'SEZ_UNIT',
  'BANKING_INSURANCE_NBFC',
  'GTA',
  'PASSENGER_TRANSPORT',
  'CINEMA_EXHIBITION',
  'GOVT_DEPT_LOCAL_AUTH',
  'OTHER_EXEMPT'
];

function alertAdminSystemError(context, err) {
  console.error('[ADMIN ALERT][MASTERS_INDIA_SYSTEM_ERROR]', {
    context,
    message: err.message,
    httpStatus: err.httpStatus || null,
    timestamp: new Date().toISOString()
  });
}

/**
 * Guard used by IRN generation to enforce:
 * 1. Cannot generate IRN while connection_status is PENDING_VERIFICATION (stubbed adapter) or not CONNECTED.
 * 2. Cannot generate production IRN until GSTIN ownership is verified.
 */
function canGenerateIrn(setting) {
  if (!setting) {
    return { allowed: false, reason: 'GSTIN compliance settings are not configured.' };
  }
  if (!setting.einvoice_enabled) {
    return { allowed: false, reason: 'e-Invoicing is disabled for this GSTIN.' };
  }
  if (setting.is_exempt_entity) {
    return { allowed: false, reason: `GSTIN is marked exempt (${setting.exempt_reason || 'Exempt class'}).` };
  }
  if (setting.connection_status !== 'CONNECTED') {
    return {
      allowed: false,
      reason:
        setting.connection_status === 'PENDING_VERIFICATION'
          ? 'IRN generation is blocked while portal credential linking is Pending verification.'
          : `IRN generation is blocked because connection status is ${setting.connection_status}.`
    };
  }
  if (setting.environment === 'production' && !setting.gstin_ownership_verified) {
    return {
      allowed: false,
      reason: 'Production IRN calls are blocked until GSTIN ownership is verified.'
    };
  }
  return { allowed: true };
}

function sanitizeSettingRow(row) {
  if (!row) return null;
  let einvUserMasked = '';
  let ewbUserMasked = '';
  try {
    if (row.einvoice_api_username_enc) {
      einvUserMasked = maskSecret(decryptSecret(row.einvoice_api_username_enc), 2);
    }
  } catch {
    einvUserMasked = '••••••';
  }
  try {
    if (row.ewaybill_api_username_enc) {
      ewbUserMasked = maskSecret(decryptSecret(row.ewaybill_api_username_enc), 2);
    }
  } catch {
    ewbUserMasked = '••••••';
  }

  return {
    id: row.id,
    gstin: row.gstin,
    pan: row.pan || (row.gstin ? row.gstin.slice(2, 12) : ''),
    environment: row.environment,
    einvoice_enabled: Boolean(row.einvoice_enabled),
    ewaybill_enabled: Boolean(row.ewaybill_enabled),
    legal_name: row.legal_name || '',
    trade_name: row.trade_name || '',
    address1: row.address1 || '',
    address2: row.address2 || '',
    location: row.location || '',
    pincode: row.pincode || '',
    state_code: row.state_code || (row.gstin ? row.gstin.slice(0, 2) : ''),
    generate_from_date: row.generate_from_date ? String(row.generate_from_date).slice(0, 10) : '',
    turnover_band: row.turnover_band || 'unknown',
    taxpayer_type: row.taxpayer_type || 'REG',
    is_exempt_entity: Boolean(row.is_exempt_entity),
    exempt_reason: row.exempt_reason || '',
    gstin_ownership_verified: Boolean(row.gstin_ownership_verified),
    gstin_ownership_method: row.gstin_ownership_method || null,
    einvoice_api_username_masked: einvUserMasked,
    has_einvoice_credentials: Boolean(row.einvoice_api_username_enc && row.einvoice_api_password_enc),
    ewaybill_api_username_masked: ewbUserMasked,
    has_ewaybill_credentials: Boolean(row.ewaybill_api_username_enc && row.ewaybill_api_password_enc),
    connection_status: row.connection_status || 'NOT_CONNECTED',
    last_verified_at: row.last_verified_at || null,
    last_error: row.last_error || null,
    updated_at: row.updated_at || null
  };
}

async function ensureEinvoiceSettingsTable() {
  try {
    if (db.raw) {
      db.raw.exec(`
        CREATE TABLE IF NOT EXISTS gst_einvoice_settings (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          gstin TEXT NOT NULL,
          pan TEXT NOT NULL,
          environment TEXT NOT NULL DEFAULT 'sandbox',
          einvoice_enabled INTEGER NOT NULL DEFAULT 0,
          ewaybill_enabled INTEGER NOT NULL DEFAULT 0,
          legal_name TEXT NOT NULL,
          trade_name TEXT,
          address1 TEXT NOT NULL,
          address2 TEXT,
          location TEXT,
          pincode TEXT NOT NULL,
          state_code TEXT,
          generate_from_date TEXT,
          turnover_band TEXT NOT NULL DEFAULT 'unknown',
          taxpayer_type TEXT NOT NULL DEFAULT 'REG',
          is_exempt_entity INTEGER NOT NULL DEFAULT 0,
          exempt_reason TEXT,
          gstin_ownership_verified INTEGER NOT NULL DEFAULT 0,
          gstin_ownership_method TEXT,
          einvoice_api_username_enc TEXT,
          einvoice_api_password_enc TEXT,
          ewaybill_api_username_enc TEXT,
          ewaybill_api_password_enc TEXT,
          encryption_key_version INTEGER NOT NULL DEFAULT 1,
          connection_status TEXT NOT NULL DEFAULT 'NOT_CONNECTED',
          last_verified_at TEXT,
          last_error TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(user_id, gstin, environment)
        );
      `);
    } else if (db.query) {
      await db.query(`
        CREATE TABLE IF NOT EXISTS gst_einvoice_settings (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL,
          gstin VARCHAR(15) NOT NULL,
          pan VARCHAR(10) NOT NULL,
          environment VARCHAR(20) NOT NULL DEFAULT 'sandbox',
          einvoice_enabled BOOLEAN NOT NULL DEFAULT FALSE,
          ewaybill_enabled BOOLEAN NOT NULL DEFAULT FALSE,
          legal_name VARCHAR(255) NOT NULL,
          trade_name VARCHAR(255),
          address1 VARCHAR(255) NOT NULL,
          address2 VARCHAR(255),
          location VARCHAR(100),
          pincode VARCHAR(6) NOT NULL,
          state_code VARCHAR(2),
          generate_from_date DATE,
          turnover_band VARCHAR(32) NOT NULL DEFAULT 'unknown',
          taxpayer_type VARCHAR(32) NOT NULL DEFAULT 'REG',
          is_exempt_entity BOOLEAN NOT NULL DEFAULT FALSE,
          exempt_reason VARCHAR(120),
          gstin_ownership_verified BOOLEAN NOT NULL DEFAULT FALSE,
          gstin_ownership_method VARCHAR(64),
          einvoice_api_username_enc TEXT,
          einvoice_api_password_enc TEXT,
          ewaybill_api_username_enc TEXT,
          ewaybill_api_password_enc TEXT,
          encryption_key_version INTEGER NOT NULL DEFAULT 1,
          connection_status VARCHAR(32) NOT NULL DEFAULT 'NOT_CONNECTED',
          last_verified_at TIMESTAMP,
          last_error TEXT,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT uq_gst_einvoice_settings_user_gstin_env UNIQUE (user_id, gstin, environment)
        );
      `);
    }
  } catch (e) {
    console.warn('[EinvoiceSettings] ensureEinvoiceSettingsTable note:', e.message);
  }
}

/**
 * GET /api/v1/compliance/settings
 */
async function getEinvoiceSettings(req, res) {
  try {
    await ensureEinvoiceSettingsTable();
    const env = mastersIndiaService.resolveEnvironment(req.query.environment);
    let rows = [];
    try {
      rows = await db
        .prepare('SELECT * FROM gst_einvoice_settings WHERE user_id = ? AND environment = ? ORDER BY id ASC')
        .all(req.user.id, env);
    } catch (orderErr) {
      rows = await db
        .prepare('SELECT * FROM gst_einvoice_settings WHERE user_id = ? AND environment = ?')
        .all(req.user.id, env);
    }

    let userProfile = {};
    try {
      const userRow = await db.prepare('SELECT settings, business_name, username FROM users WHERE id = ?').get(req.user.id);
      if (userRow?.settings) {
        const parsed = typeof userRow.settings === 'string' ? JSON.parse(userRow.settings) : userRow.settings;
        const org = parsed.orgProfile || parsed;
        userProfile = {
          gstin: String(org.gstin || parsed.gstinRef || '').trim().toUpperCase(),
          legal_name: org.companyName || org.legal_name || parsed.companyName || userRow.business_name || '',
          address1: org.address || parsed.address || '',
          location: org.city || parsed.city || '',
          pincode: String(org.pincode || parsed.pincode || '').trim()
        };
      }
    } catch (_) {}

    let branchGstins = [];
    try {
      const branches = await db.prepare('SELECT id, name, gstin, address, city, pincode FROM branches WHERE user_id = ?').all(req.user.id);
      branchGstins = (branches || [])
        .filter(b => b.gstin && String(b.gstin).trim().length === 15)
        .map(b => ({
          branch_id: b.id,
          branch_name: b.name,
          gstin: String(b.gstin).trim().toUpperCase(),
          address1: b.address || '',
          location: b.city || '',
          pincode: String(b.pincode || '').trim()
        }));
    } catch (_) {}

    let gstinFetchCount = 0;
    try {
      const usageRow = await db
        .prepare('SELECT fetch_count FROM gstin_fetch_usage WHERE user_id = ?')
        .get(String(req.user.id));
      gstinFetchCount = Number(usageRow?.fetch_count || 0);
    } catch (_) {}

    return sendSuccess(
      res,
      {
        environment: env,
        settings: (rows || []).map(sanitizeSettingRow),
        prefill: userProfile,
        branch_gstins: branchGstins,
        exempt_classes: EXEMPT_TAXPAYER_CLASSES,
        gstin_fetch_count: gstinFetchCount,
        gstin_fetch_limit: 2
      },
      'Compliance settings fetched'
    );
  } catch (err) {
    console.error('[EinvoiceSettings] getEinvoiceSettings error:', err.message);
    return sendError(res, err.message || 'Failed to load e-Invoice settings', 500);
  }
}

/**
 * POST /api/v1/compliance/settings/save-and-verify
 */
async function saveAndVerifyEinvoiceSettings(req, res) {
  try {
    const body = req.body || {};
    const gstin = String(body.gstin || '').trim().toUpperCase();
    const env = mastersIndiaService.resolveEnvironment(body.environment);
    const einvoiceEnabled = Boolean(body.einvoice_enabled);
    const ewaybillEnabled = Boolean(body.ewaybill_enabled);
    const legalName = String(body.legal_name || '').trim();
    const tradeName = String(body.trade_name || '').trim();
    const address1 = String(body.address1 || '').trim();
    const address2 = String(body.address2 || '').trim();
    const location = String(body.location || '').trim();
    const pincode = String(body.pincode || '').trim();
    const generateFromDate = body.generate_from_date ? String(body.generate_from_date).slice(0, 10) : null;
    const turnoverBand = String(body.turnover_band || 'unknown').trim();
    const taxpayerType = String(body.taxpayer_type || 'REG').trim().toUpperCase();
    const isExemptEntity = Boolean(body.is_exempt_entity);
    const exemptReason = String(body.exempt_reason || '').trim();

    if (!GSTIN_FORMAT_REGEX.test(gstin)) {
      return sendError(res, 'Valid 15-character GSTIN is required.', 400, 'VALIDATION_ERROR');
    }
    if (!legalName) {
      return sendError(res, 'Legal Name is required for e-Invoicing / e-Way Bill.', 400, 'VALIDATION_ERROR');
    }
    if (!address1) {
      return sendError(res, 'Registered Address is required.', 400, 'VALIDATION_ERROR');
    }
    if (!PINCODE_REGEX.test(pincode)) {
      return sendError(res, 'A valid 6-digit Pincode is required (NIC APIs reject mismatched pincodes).', 400, 'VALIDATION_ERROR');
    }
    if (!VALID_TURNOVER_BANDS.includes(turnoverBand)) {
      return sendError(res, 'Please select your Annual Aggregate Turnover Band.', 400, 'VALIDATION_ERROR');
    }

    const pan = gstin.slice(2, 12);
    const stateCode = gstin.slice(0, 2);
    const keyVersion = getActiveKeyVersion();
    const now = new Date().toISOString();

    const existing = await db
      .prepare('SELECT * FROM gst_einvoice_settings WHERE user_id = ? AND gstin = ? AND environment = ?')
      .get(req.user.id, gstin, env);

    const einvUsernamePlain = body.einvoice_api_username ? String(body.einvoice_api_username).trim() : null;
    const einvPasswordPlain = body.einvoice_api_password ? String(body.einvoice_api_password) : null;
    const ewbUsernamePlain = body.ewaybill_api_username ? String(body.ewaybill_api_username).trim() : null;
    const ewbPasswordPlain = body.ewaybill_api_password ? String(body.ewaybill_api_password) : null;

    const credentialsChanged = Boolean(
      !existing ||
      einvUsernamePlain ||
      einvPasswordPlain ||
      ewbUsernamePlain ||
      ewbPasswordPlain
    );
    // Only the server may set gstin_ownership_verified; reset whenever GSTIN is new or credentials change.
    const nextOwnershipVerified = credentialsChanged ? 0 : (existing?.gstin_ownership_verified ? 1 : 0);
    const nextOwnershipMethod = credentialsChanged ? null : (existing?.gstin_ownership_method || null);

    const einvUserEnc = einvUsernamePlain
      ? encryptSecret(einvUsernamePlain, keyVersion)
      : (existing?.einvoice_api_username_enc || null);
    const einvPassEnc = einvPasswordPlain
      ? encryptSecret(einvPasswordPlain, keyVersion)
      : (existing?.einvoice_api_password_enc || null);
    const ewbUserEnc = ewbUsernamePlain
      ? encryptSecret(ewbUsernamePlain, keyVersion)
      : (existing?.ewaybill_api_username_enc || null);
    const ewbPassEnc = ewbPasswordPlain
      ? encryptSecret(ewbPasswordPlain, keyVersion)
      : (existing?.ewaybill_api_password_enc || null);

    const resolvedEinvUser = einvUsernamePlain || (einvUserEnc ? decryptSecret(einvUserEnc) : null);
    const resolvedEinvPass = einvPasswordPlain || (einvPassEnc ? decryptSecret(einvPassEnc) : null);
    const resolvedEwbUser = ewbUsernamePlain || (ewbUserEnc ? decryptSecret(ewbUserEnc) : null);
    const resolvedEwbPass = ewbPasswordPlain || (ewbPassEnc ? decryptSecret(ewbPassEnc) : null);

    let connectionStatus = existing?.connection_status || 'NOT_CONNECTED';
    let lastVerifiedAt = existing?.last_verified_at || null;
    let lastError = null;
    let gstinCheckResult = null;
    let adapterCheck = {};

    if (einvoiceEnabled || ewaybillEnabled) {
      if (einvoiceEnabled && (!resolvedEinvUser || !resolvedEinvPass)) {
        return sendError(
          res,
          'e-Invoice API Username and Password (created on IRP via Masters India GSP) are required when e-Invoicing is enabled.',
          400,
          'MISSING_CREDENTIALS'
        );
      }
      if (ewaybillEnabled && (!resolvedEwbUser || !resolvedEwbPass)) {
        return sendError(
          res,
          'e-Way Bill API Username and Password (created on NIC portal via Masters India GSP) are required when e-Way Bill is enabled.',
          400,
          'MISSING_CREDENTIALS'
        );
      }

      try {
        const miResp = await mastersIndiaService.getGstinDetails({
          userId: req.user.id,
          userGstin: gstin,
          gstin,
          environment: env
        });

        const results = miResp?.results || {};
        if (results.status === 'Failed' || (results.code && Number(results.code) !== 200)) {
          const exactErr = results.errorMessage || 'Masters India GSTIN verification failed';
          const isCustomerMappingErr = /2143|gsp|not mapped|invalid.*credential/i.test(exactErr);
          if (isCustomerMappingErr) {
            connectionStatus = 'ACTION_REQUIRED';
          }
          lastError = exactErr;

          await upsertSetting();
          return sendError(res, exactErr, 400, isCustomerMappingErr ? 'ACTION_REQUIRED' : 'VERIFICATION_FAILED');
        }

        const msg = results.message || {};
        gstinCheckResult = msg;

        if (msg.Status && String(msg.Status).toUpperCase() !== 'ACT') {
          connectionStatus = 'ACTION_REQUIRED';
          lastError = `GSTIN status on GST portal is "${msg.Status}" (not Active).`;
          await upsertSetting();
          return sendError(res, lastError, 400, 'ACTION_REQUIRED');
        }

        if (msg.BlkStatus && String(msg.BlkStatus).toUpperCase() === 'B') {
          connectionStatus = 'ACTION_REQUIRED';
          lastError = 'GSTIN is currently blocked (BlkStatus: B) on the GST portal.';
          await upsertSetting();
          return sendError(res, lastError, 400, 'ACTION_REQUIRED');
        }

        let allAdaptersLinked = true;
        if (einvoiceEnabled) {
          adapterCheck.einvoice = await verifyPortalCredentialsStub({
            userId: req.user.id,
            gstin,
            environment: env,
            portalType: 'IRP_EINVOICE',
            apiUsername: resolvedEinvUser,
            apiPassword: resolvedEinvPass
          });
          if (!adapterCheck.einvoice.linked) allAdaptersLinked = false;
        }
        if (ewaybillEnabled) {
          adapterCheck.ewaybill = await verifyPortalCredentialsStub({
            userId: req.user.id,
            gstin,
            environment: env,
            portalType: 'NIC_EWAYBILL',
            apiUsername: resolvedEwbUser,
            apiPassword: resolvedEwbPass
          });
          if (!adapterCheck.ewaybill.linked) allAdaptersLinked = false;
        }

        // Never show CONNECTED while credential adapter is a stub
        connectionStatus = allAdaptersLinked ? 'CONNECTED' : 'PENDING_VERIFICATION';
        lastVerifiedAt = now;
        lastError = null;
      } catch (verifyErr) {
        if (verifyErr.isSystemAuthError || verifyErr.isConfigError) {
          // Server's own Masters India login failed -> system error: alert admin, leave customer status unchanged
          alertAdminSystemError('saveAndVerifyEinvoiceSettings', verifyErr);
          await upsertSetting();
          return sendError(
            res,
            'Upstream GSP authentication is temporarily unavailable. Our team has been alerted.',
            503,
            'SYSTEM_AUTH_ERROR'
          );
        }

        if (verifyErr.isTimeout) {
          lastError = verifyErr.message;
          await upsertSetting();
          return sendError(res, verifyErr.message, 504, 'MASTERS_INDIA_TIMEOUT');
        }

        if (verifyErr.isAuthError) {
          connectionStatus = 'ACTION_REQUIRED';
          lastError = verifyErr.message;
          await upsertSetting();
          return sendError(res, verifyErr.message, 401, 'ACTION_REQUIRED');
        }

        lastError = verifyErr.message;
        await upsertSetting();
        return sendError(res, verifyErr.message, 400, 'VERIFICATION_FAILED');
      }
    }

    await upsertSetting();
    // PAN-wide turnover consistency: sync turnover_band across all GSTINs with the same PAN for this user
    await db
      .prepare('UPDATE gst_einvoice_settings SET turnover_band = ?, updated_at = ? WHERE user_id = ? AND pan = ?')
      .run(turnoverBand, now, req.user.id, pan);

    const saved = await fetchCurrent();

    return sendSuccess(
      res,
      {
        setting: sanitizeSettingRow(saved),
        gstin_details: gstinCheckResult,
        credential_adapter: adapterCheck,
        irn_eligibility: canGenerateIrn(saved)
      },
      connectionStatus === 'PENDING_VERIFICATION'
        ? 'GSTIN active on GST portal (e-Invoicing enablement unconfirmed). Saved with status Pending verification.'
        : einvoiceEnabled || ewaybillEnabled
        ? 'GSTIN active on GST portal and compliance settings saved.'
        : 'Compliance settings saved.'
    );

    async function fetchCurrent() {
      return db
        .prepare('SELECT * FROM gst_einvoice_settings WHERE user_id = ? AND gstin = ? AND environment = ?')
        .get(req.user.id, gstin, env);
    }

    async function upsertSetting() {
      if (existing) {
        await db
          .prepare(`
            UPDATE gst_einvoice_settings
            SET pan = ?,
                einvoice_enabled = ?,
                ewaybill_enabled = ?,
                legal_name = ?,
                trade_name = ?,
                address1 = ?,
                address2 = ?,
                location = ?,
                pincode = ?,
                state_code = ?,
                generate_from_date = ?,
                turnover_band = ?,
                taxpayer_type = ?,
                is_exempt_entity = ?,
                exempt_reason = ?,
                gstin_ownership_verified = ?,
                gstin_ownership_method = ?,
                einvoice_api_username_enc = ?,
                einvoice_api_password_enc = ?,
                ewaybill_api_username_enc = ?,
                ewaybill_api_password_enc = ?,
                encryption_key_version = ?,
                connection_status = ?,
                last_verified_at = ?,
                last_error = ?,
                updated_at = ?
            WHERE id = ? AND user_id = ?
          `)
          .run(
            pan,
            einvoiceEnabled ? 1 : 0,
            ewaybillEnabled ? 1 : 0,
            legalName,
            tradeName || null,
            address1,
            address2 || null,
            location || null,
            pincode,
            stateCode,
            generateFromDate,
            turnoverBand,
            taxpayerType,
            isExemptEntity ? 1 : 0,
            exemptReason || null,
            nextOwnershipVerified,
            nextOwnershipMethod,
            einvUserEnc,
            einvPassEnc,
            ewbUserEnc,
            ewbPassEnc,
            keyVersion,
            connectionStatus,
            lastVerifiedAt,
            lastError,
            now,
            existing.id,
            req.user.id
          );
      } else {
        await db
          .prepare(`
            INSERT INTO gst_einvoice_settings (
              user_id, gstin, pan, environment, einvoice_enabled, ewaybill_enabled,
              legal_name, trade_name, address1, address2, location, pincode, state_code,
              generate_from_date, turnover_band, taxpayer_type, is_exempt_entity, exempt_reason,
              gstin_ownership_verified, gstin_ownership_method,
              einvoice_api_username_enc, einvoice_api_password_enc,
              ewaybill_api_username_enc, ewaybill_api_password_enc,
              encryption_key_version, connection_status, last_verified_at, last_error,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            req.user.id,
            gstin,
            pan,
            env,
            einvoiceEnabled ? 1 : 0,
            ewaybillEnabled ? 1 : 0,
            legalName,
            tradeName || null,
            address1,
            address2 || null,
            location || null,
            pincode,
            stateCode,
            generateFromDate,
            turnoverBand,
            taxpayerType,
            isExemptEntity ? 1 : 0,
            exemptReason || null,
            0,
            null,
            einvUserEnc,
            einvPassEnc,
            ewbUserEnc,
            ewbPassEnc,
            keyVersion,
            connectionStatus,
            lastVerifiedAt,
            lastError,
            now,
            now
          );
      }
    }
  } catch (err) {
    console.error('[EinvoiceSettings] saveAndVerify error:', err.message);
    return sendError(res, err.message || 'Failed to save and verify compliance settings', 500);
  }
}

/**
 * DELETE /api/v1/compliance/settings/:gstin
 */
async function deleteEinvoiceSetting(req, res) {
  try {
    const gstin = String(req.params.gstin || '').trim().toUpperCase();
    const env = mastersIndiaService.resolveEnvironment(req.query.environment);
    const result = await db
      .prepare('DELETE FROM gst_einvoice_settings WHERE user_id = ? AND gstin = ? AND environment = ?')
      .run(req.user.id, gstin, env);

    if (!result || result.changes === 0) {
      return sendError(res, 'GSTIN compliance configuration not found', 404, 'NOT_FOUND');
    }
    return sendSuccess(res, { deleted: true, gstin, environment: env }, 'Compliance configuration deleted');
  } catch (err) {
    console.error('[EinvoiceSettings] delete error:', err.message);
    return sendError(res, err.message || 'Failed to delete compliance setting', 500);
  }
}

module.exports = {
  getEinvoiceSettings,
  saveAndVerifyEinvoiceSettings,
  deleteEinvoiceSetting,
  sanitizeSettingRow,
  canGenerateIrn
};
