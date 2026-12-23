const axios = require('axios');

/**
 * Masters India GST Compliance Service
 *
 * Official Docs Reference:
 * - Environments: https://docs.mastersindia.co/einvoicing/environments.md
 * - Access Tokens (POST /api/v1/token-auth/, 24h JWT): https://docs.mastersindia.co/einvoicing/authentication/access-tokens.md
 * - Get GSTIN Details (GET /api/v1/get-gstin-details/): https://docs.mastersindia.co/einvoicing/get-gstin-details.md
 * - Generate IRN (POST /api/v1/einvoice/): https://docs.mastersindia.co/einvoicing/generate-irn.md
 * - Generate EWB by IRN (POST /api/v1/gen-ewb-by-irn/): https://docs.mastersindia.co/einvoicing/generate-e-way-bill-by-irn.md
 */

const ENV_URLS = {
  sandbox: process.env.MASTERS_INDIA_SANDBOX_BASE_URL || 'https://sandb-api.mastersindia.co',
  production: process.env.MASTERS_INDIA_PROD_BASE_URL || 'https://prod-api.mastersindia.co'
};

// Fallback 24 hours minus 15 minutes proactive refresh buffer (when JWT has no exp claim)
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const REFRESH_BUFFER_MS = 15 * 60 * 1000;

function extractJwtExpiryMs(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
    if (payload && typeof payload.exp === 'number' && payload.exp > 0) {
      return payload.exp * 1000;
    }
    return null;
  } catch {
    return null;
  }
}

class MastersIndiaService {
  constructor() {
    // Token cache keyed by `${userId}:${gstin}:${environment}`
    this.tokenCache = new Map();
  }

  resolveEnvironment(envOverride) {
    const raw = (
      envOverride ||
      process.env.MASTERS_INDIA_ENV ||
      (process.env.NODE_ENV === 'production' ? 'production' : 'sandbox')
    ).toLowerCase().trim();
    return (raw === 'production' || raw === 'prod' || raw === 'live') ? 'production' : 'sandbox';
  }

  getBaseUrl(environment) {
    const env = this.resolveEnvironment(environment);
    return ENV_URLS[env];
  }

  getServerCredentials(environment) {
    const env = this.resolveEnvironment(environment);
    if (env === 'production') {
      const username = process.env.MASTERS_INDIA_PROD_USER;
      const password = process.env.MASTERS_INDIA_PROD_PASSWORD;
      if (!username || !password) {
        const err = new Error('Masters India production credentials (MASTERS_INDIA_PROD_USER, MASTERS_INDIA_PROD_PASSWORD) are not configured on the server.');
        err.isConfigError = true;
        throw err;
      }
      return { username, password };
    }

    const username = process.env.MASTERS_INDIA_SANDBOX_USER;
    const password = process.env.MASTERS_INDIA_SANDBOX_PASSWORD;
    if (!username || !password) {
      const err = new Error('Masters India sandbox credentials (MASTERS_INDIA_SANDBOX_USER, MASTERS_INDIA_SANDBOX_PASSWORD) are not configured on the server.');
      err.isConfigError = true;
      throw err;
    }
    return { username, password };
  }

  buildCacheKey({ userId = 'system', gstin = 'DEFAULT', environment = 'sandbox' }) {
    const env = this.resolveEnvironment(environment);
    const cleanGstin = String(gstin || 'DEFAULT').trim().toUpperCase();
    return `${userId}:${cleanGstin}:${env}`;
  }

  invalidateToken({ userId, gstin, environment }) {
    const key = this.buildCacheKey({ userId, gstin, environment });
    this.tokenCache.delete(key);
  }

  clearAllTokens() {
    this.tokenCache.clear();
  }

  /**
   * Authenticate via POST /api/v1/token-auth/ (24-hour JWT).
   * Caches token per (userId, gstin, environment) and refreshes proactively before expiry.
   */
  async getAuthToken({ userId = 'system', gstin = 'DEFAULT', environment, forceRefresh = false } = {}) {
    const env = this.resolveEnvironment(environment);
    const cacheKey = this.buildCacheKey({ userId, gstin, environment: env });
    const now = Date.now();

    if (!forceRefresh) {
      const cached = this.tokenCache.get(cacheKey);
      if (cached && now < cached.refreshAfter) {
        return cached.token;
      }
    }

    const baseUrl = this.getBaseUrl(env);
    const credentials = this.getServerCredentials(env);

    try {
      const response = await axios.post(
        `${baseUrl}/api/v1/token-auth/`,
        credentials,
        {
          headers: { 'Content-Type': 'application/json' },
          timeout: 15000
        }
      );

      const data = response.data || {};
      // Masters India returns 206 with { error: "Unable to login with provided credential" } on invalid server credentials
      if (response.status === 206 || data.error) {
        const err = new Error(data.error || 'Unable to login with provided credential');
        err.isSystemAuthError = true;
        err.httpStatus = response.status;
        err.raw = data;
        throw err;
      }

      const token = data.token;
      if (!token) {
        const err = new Error('No token returned in Masters India token-auth response');
        err.isSystemAuthError = true;
        err.raw = data;
        throw err;
      }

      const jwtExpMs = extractJwtExpiryMs(token);
      const expiresAt = jwtExpMs && jwtExpMs > now ? jwtExpMs : now + TOKEN_TTL_MS;
      const refreshAfter = Math.max(now + 60 * 1000, expiresAt - REFRESH_BUFFER_MS);

      this.tokenCache.set(cacheKey, {
        token,
        issuedAt: now,
        expiresAt,
        refreshAfter
      });

      return token;
    } catch (error) {
      if (error.isSystemAuthError || error.isAuthError || error.isConfigError) {
        throw error;
      }

      if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT' || /timeout/i.test(error.message || '')) {
        const timeoutErr = new Error(`Masters India authentication timed out (${env}).`);
        timeoutErr.isTimeout = true;
        throw timeoutErr;
      }

      const httpStatus = error.response?.status;
      const respData = error.response?.data;
      const msg =
        respData?.error ||
        respData?.message ||
        respData?.results?.errorMessage ||
        error.message ||
        'Failed to authenticate with Masters India';

      const wrapped = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
      wrapped.httpStatus = httpStatus;
      wrapped.raw = respData;
      if (httpStatus === 401 || httpStatus === 206 || /credential|unauthorized|invalid.*token/i.test(wrapped.message)) {
        wrapped.isSystemAuthError = true;
      }
      throw wrapped;
    }
  }

  /**
   * Execute an authenticated Masters India API request.
   * On HTTP 401 or expired-token error, invalidates cache, re-authenticates once, and retries safely.
   */
  async requestWithAuthRetry({ userId = 'system', gstin = 'DEFAULT', environment, method = 'GET', path, params, data, timeout = 30000 }) {
    const env = this.resolveEnvironment(environment);
    const baseUrl = this.getBaseUrl(env);
    const url = `${baseUrl}${path}`;

    let token = await this.getAuthToken({ userId, gstin, environment: env });

    const execute = async (jwtToken) => {
      return axios({
        method,
        url,
        params,
        data,
        headers: {
          Authorization: `JWT ${jwtToken}`,
          'Content-Type': 'application/json'
        },
        timeout
      });
    };

    try {
      const response = await execute(token);
      return response.data;
    } catch (error) {
      const status = error.response?.status;
      const errMsg = error.response?.data?.error || error.response?.data?.detail || error.response?.data?.message || '';
      const isExpiredOr401 = status === 401 || /expired|signature has expired|invalid token/i.test(String(errMsg));

      if (isExpiredOr401) {
        this.invalidateToken({ userId, gstin, environment: env });
        token = await this.getAuthToken({ userId, gstin, environment: env, forceRefresh: true });
        try {
          const retryResponse = await execute(token);
          return retryResponse.data;
        } catch (retryErr) {
          throw this.normalizeAxiosError(retryErr, env);
        }
      }

      throw this.normalizeAxiosError(error, env);
    }
  }

  normalizeAxiosError(error, env) {
    if (error.isAuthError || error.isConfigError || error.isTimeout) {
      return error;
    }
    if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT' || /timeout/i.test(error.message || '')) {
      const timeoutErr = new Error(`Masters India request timed out (${env}).`);
      timeoutErr.isTimeout = true;
      return timeoutErr;
    }
    const httpStatus = error.response?.status;
    const respData = error.response?.data;
    const msg =
      respData?.results?.errorMessage ||
      respData?.error ||
      respData?.message ||
      error.message ||
      'Masters India API request failed';

    const wrapped = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
    wrapped.httpStatus = httpStatus;
    wrapped.raw = respData;
    if (httpStatus === 401 || httpStatus === 206 || /credential|unauthorized/i.test(wrapped.message)) {
      wrapped.isAuthError = true;
    }
    return wrapped;
  }

  /**
   * Get GSTIN Details
   * Doc: https://docs.mastersindia.co/einvoicing/get-gstin-details.md
   * GET {{API_URL}}/api/v1/get-gstin-details/?user_gstin=...&gstin=...
   */
  async getGstinDetails({ userId = 'system', userGstin, gstin, environment }) {
    const cleanTarget = String(gstin || '').trim().toUpperCase();
    const cleanUserGstin = String(userGstin || cleanTarget).trim().toUpperCase();
    return this.requestWithAuthRetry({
      userId,
      gstin: cleanUserGstin,
      environment,
      method: 'GET',
      path: '/api/v1/get-gstin-details/',
      params: {
        user_gstin: cleanUserGstin,
        gstin: cleanTarget
      },
      timeout: 20000
    });
  }

  /**
   * Generate IRN (e-Invoice)
   * Doc: https://docs.mastersindia.co/einvoicing/generate-irn.md
   * POST {{API_URL}}/api/v1/einvoice/
   */
  async generateIRN(payload, context = {}) {
    const env = this.resolveEnvironment(context.environment);
    if (env === 'production') {
      const err = new Error('Production IRN calls are blocked until credential linking and GSTIN ownership are verified.');
      err.isProductionBlocked = true;
      throw err;
    }
    return this.requestWithAuthRetry({
      userId: context.userId || 'system',
      gstin: context.gstin || payload?.user_gstin,
      environment: env,
      method: 'POST',
      path: '/api/v1/einvoice/',
      data: payload,
      timeout: 30000
    });
  }

  /**
   * Get IRN Details By Doc Details
   * Doc: https://docs.mastersindia.co/einvoicing/get-irn-details-by-doc-details.md
   * GET {{API_URL}}/api/v1/get-einvoice-bydoc/
   */
  async getIrnByDocDetails({ userId = 'system', userGstin, documentType, documentNumber, documentDate, environment }) {
    const env = this.resolveEnvironment(environment);
    if (env === 'production') {
      const err = new Error('Production IRN calls are blocked until credential linking and GSTIN ownership are verified.');
      err.isProductionBlocked = true;
      throw err;
    }
    const cleanGstin = String(userGstin || '').trim().toUpperCase();
    return this.requestWithAuthRetry({
      userId,
      gstin: cleanGstin,
      environment: env,
      method: 'GET',
      path: '/api/v1/get-einvoice-bydoc/',
      params: {
        user_gstin: cleanGstin,
        document_type: String(documentType || 'INV').trim().toUpperCase(),
        document_number: String(documentNumber || '').trim(),
        document_date: String(documentDate || '').trim()
      },
      timeout: 20000
    });
  }

  /**
   * Cancel IRN
   * Doc: https://docs.mastersindia.co/einvoicing/cancel-irn.md (Section 3.8)
   * POST {{API_URL}}/api/v1/cancel-einvoice/
   */
  async cancelIrn({ userId = 'system', userGstin, irn, cancelReason = '1', cancelRemarks = 'Cancelled', ewaybillCancel = '', environment }) {
    const env = this.resolveEnvironment(environment);
    if (env === 'production') {
      const err = new Error('Production IRN calls are blocked until credential linking and GSTIN ownership are verified.');
      err.isProductionBlocked = true;
      throw err;
    }
    const cleanGstin = String(userGstin || '').trim().toUpperCase();
    return this.requestWithAuthRetry({
      userId,
      gstin: cleanGstin,
      environment: env,
      method: 'POST',
      path: '/api/v1/cancel-einvoice/',
      data: {
        user_gstin: cleanGstin,
        irn: String(irn || '').trim(),
        cancel_reason: String(cancelReason || '1'),
        cancel_remarks: String(cancelRemarks || 'Cancelled'),
        ewaybill_cancel: String(ewaybillCancel || '')
      },
      timeout: 20000
    });
  }

  /**
   * Generate e-Way Bill by IRN
   * Doc: https://docs.mastersindia.co/einvoicing/generate-e-way-bill-by-irn.md (Section 3.9)
   * POST {{API_URL}}/api/v1/gen-ewb-by-irn/
   */
  async generateEwbByIrn(payload, context = {}) {
    const env = this.resolveEnvironment(context.environment);
    if (env === 'production') {
      const err = new Error('Production e-Way Bill calls are blocked until credential linking and GSTIN ownership are verified.');
      err.isProductionBlocked = true;
      throw err;
    }
    return this.requestWithAuthRetry({
      userId: context.userId || 'system',
      gstin: context.gstin || payload?.user_gstin,
      environment: env,
      method: 'POST',
      path: '/api/v1/gen-ewb-by-irn/',
      data: payload,
      timeout: 30000
    });
  }

  /**
   * Get e-Way Bill Details by IRN
   * Doc: https://docs.mastersindia.co/einvoicing/get-e-waybill-details-by-irn.md (Section 3.10)
   * GET {{API_URL}}/api/v1/get-ewb-byirn/
   */
  async getEwbByIrn({ userId = 'system', userGstin, irn, environment }) {
    const env = this.resolveEnvironment(environment);
    const cleanGstin = String(userGstin || '').trim().toUpperCase();
    return this.requestWithAuthRetry({
      userId,
      gstin: cleanGstin,
      environment: env,
      method: 'GET',
      path: '/api/v1/get-ewb-byirn/',
      params: { user_gstin: cleanGstin, irn: String(irn || '').trim() },
      timeout: 20000
    });
  }

  /**
   * Cancel e-Way Bill (uses camelCase userGstin per Section 1 & 4.3)
   * POST {{API_URL}}/api/v1/ewayBillCancel/
   */
  async cancelEwayBill({ userId = 'system', userGstin, ewayBillNo, reasonOfCancel = 'Others', cancelRemark = 'Cancelled', environment }) {
    const env = this.resolveEnvironment(environment);
    if (env === 'production') {
      const err = new Error('Production e-Way Bill calls are blocked until credential linking and GSTIN ownership are verified.');
      err.isProductionBlocked = true;
      throw err;
    }
    const cleanGstin = String(userGstin || '').trim().toUpperCase();
    return this.requestWithAuthRetry({
      userId,
      gstin: cleanGstin,
      environment: env,
      method: 'POST',
      path: '/api/v1/ewayBillCancel/',
      data: {
        userGstin: cleanGstin,
        eway_bill_number: Number(ewayBillNo) || ewayBillNo,
        reason_of_cancel: String(reasonOfCancel || 'Others'),
        cancel_remark: String(cancelRemark || 'Cancelled'),
        data_source: 'erp'
      },
      timeout: 20000
    });
  }

  /**
   * Update Part-B (Vehicle Number) of e-Way Bill (uses camelCase userGstin per Section 1 & 4.4)
   * POST {{API_URL}}/api/v1/updateVehicleNumber/
   */
  async updateEwayBillPartB(payload, context = {}) {
    const env = this.resolveEnvironment(context.environment);
    if (env === 'production') {
      const err = new Error('Production e-Way Bill calls are blocked until credential linking and GSTIN ownership are verified.');
      err.isProductionBlocked = true;
      throw err;
    }
    return this.requestWithAuthRetry({
      userId: context.userId || 'system',
      gstin: context.gstin || payload?.userGstin,
      environment: env,
      method: 'POST',
      path: '/api/v1/updateVehicleNumber/',
      data: payload,
      timeout: 20000
    });
  }

  /**
   * Get e-Invoice by IRN (within 3 days of generation; uses `gstin` param per Section 3.10)
   * GET {{API_URL}}/api/v1/get-einvoice?gstin=...&irn=...
   */
  async getIrnByIrn({ userId = 'system', gstin, irn, environment }) {
    const env = this.resolveEnvironment(environment);
    const cleanGstin = String(gstin || '').trim().toUpperCase();
    return this.requestWithAuthRetry({
      userId,
      gstin: cleanGstin,
      environment: env,
      method: 'GET',
      path: '/api/v1/get-einvoice',
      params: { gstin: cleanGstin, irn: String(irn || '').trim() },
      timeout: 20000
    });
  }

  /**
   * Sync GSTIN Details from Common Portal (Section 3.10)
   * GET {{API_URL}}/api/v1/sync-gstin?user_gstin=...&gstin=...
   */
  async syncGstin({ userId = 'system', userGstin, gstin, environment }) {
    const env = this.resolveEnvironment(environment);
    const cleanUser = String(userGstin || gstin || '').trim().toUpperCase();
    const cleanTarget = String(gstin || '').trim().toUpperCase();
    return this.requestWithAuthRetry({
      userId,
      gstin: cleanUser,
      environment: env,
      method: 'GET',
      path: '/api/v1/sync-gstin',
      params: { user_gstin: cleanUser, gstin: cleanTarget },
      timeout: 20000
    });
  }

  /**
   * Generate IRN in Bulk (Section 3.11)
   * POST {{API_URL}}/api/v1/einvoiceGenerateInBulk/
   */
  async generateIrnInBulk({ userId = 'system', userGstin, einvoiceList, environment }) {
    const env = this.resolveEnvironment(environment);
    if (env === 'production') {
      const err = new Error('Production bulk IRN calls are blocked until credential linking and GSTIN ownership are verified.');
      err.isProductionBlocked = true;
      throw err;
    }
    return this.requestWithAuthRetry({
      userId,
      gstin: userGstin,
      environment: env,
      method: 'POST',
      path: '/api/v1/einvoiceGenerateInBulk/',
      data: { einvoice_list: einvoiceList },
      timeout: 30000
    });
  }

  /**
   * Get Bulk IRN Response (Section 3.11)
   * GET {{API_URL}}/api/v1/getBulkEinvoiceResponse?request_id=...
   */
  async getBulkIrnResponse({ userId = 'system', userGstin, requestId, environment }) {
    const env = this.resolveEnvironment(environment);
    return this.requestWithAuthRetry({
      userId,
      gstin: userGstin,
      environment: env,
      method: 'GET',
      path: '/api/v1/getBulkEinvoiceResponse',
      params: { request_id: String(requestId || '').trim() },
      timeout: 20000
    });
  }

  /**
   * Extend e-Way Bill Validity (Section 4.5, camelCase userGstin)
   * POST {{API_URL}}/api/v1/ewayBillValidityExtend/
   */
  async extendEwbValidity(payload, context = {}) {
    const env = this.resolveEnvironment(context.environment);
    if (env === 'production') {
      const err = new Error('Production e-Way Bill calls are blocked in this phase.');
      err.isProductionBlocked = true;
      throw err;
    }
    return this.requestWithAuthRetry({
      userId: context.userId || 'system',
      gstin: context.gstin || payload?.userGstin,
      environment: env,
      method: 'POST',
      path: '/api/v1/ewayBillValidityExtend/',
      data: payload,
      timeout: 20000
    });
  }

  /**
   * Update Transporter ID (Section 4.6, camelCase userGstin)
   * POST {{API_URL}}/api/v1/transporterIdUpdate/
   */
  async updateTransporterId(payload, context = {}) {
    const env = this.resolveEnvironment(context.environment);
    if (env === 'production') {
      const err = new Error('Production e-Way Bill calls are blocked in this phase.');
      err.isProductionBlocked = true;
      throw err;
    }
    return this.requestWithAuthRetry({
      userId: context.userId || 'system',
      gstin: context.gstin || payload?.userGstin,
      environment: env,
      method: 'POST',
      path: '/api/v1/transporterIdUpdate/',
      data: payload,
      timeout: 20000
    });
  }

  /**
   * Reject e-Way Bill (Section 4.7, camelCase userGstin)
   * POST {{API_URL}}/api/v1/ewayBillReject/
   */
  async rejectEwayBill(payload, context = {}) {
    const env = this.resolveEnvironment(context.environment);
    if (env === 'production') {
      const err = new Error('Production e-Way Bill calls are blocked in this phase.');
      err.isProductionBlocked = true;
      throw err;
    }
    return this.requestWithAuthRetry({
      userId: context.userId || 'system',
      gstin: context.gstin || payload?.userGstin,
      environment: env,
      method: 'POST',
      path: '/api/v1/ewayBillReject/',
      data: payload,
      timeout: 20000
    });
  }

  /**
   * Consolidated e-Way Bill Generate / Regenerate (Section 4.8)
   */
  async generateConsolidatedEwb(payload, context = {}) {
    const env = this.resolveEnvironment(context.environment);
    if (env === 'production') {
      const err = new Error('Production e-Way Bill calls are blocked in this phase.');
      err.isProductionBlocked = true;
      throw err;
    }
    return this.requestWithAuthRetry({
      userId: context.userId || 'system',
      gstin: context.gstin || payload?.userGstin,
      environment: env,
      method: 'POST',
      path: '/api/v1/consolidatedEwayBillsGenerate/',
      data: payload,
      timeout: 25000
    });
  }

  async regenerateConsolidatedEwb(payload, context = {}) {
    const env = this.resolveEnvironment(context.environment);
    if (env === 'production') {
      const err = new Error('Production e-Way Bill calls are blocked in this phase.');
      err.isProductionBlocked = true;
      throw err;
    }
    return this.requestWithAuthRetry({
      userId: context.userId || 'system',
      gstin: context.gstin || payload?.userGstin,
      environment: env,
      method: 'POST',
      path: '/api/v1/consolidatedEwayBillsRegenerate/',
      data: payload,
      timeout: 25000
    });
  }

  /**
   * Multi-Vehicle Movement (Section 4.9)
   */
  async initiateMultiVehicle(payload, context = {}) {
    const env = this.resolveEnvironment(context.environment);
    if (env === 'production') {
      const err = new Error('Production e-Way Bill calls are blocked in this phase.');
      err.isProductionBlocked = true;
      throw err;
    }
    return this.requestWithAuthRetry({
      userId: context.userId || 'system',
      gstin: context.gstin || payload?.userGstin,
      environment: env,
      method: 'POST',
      path: '/api/v1/multiVehicleMovement/',
      data: payload,
      timeout: 20000
    });
  }

  async addMultiVehicleDetails(payload, context = {}) {
    const env = this.resolveEnvironment(context.environment);
    if (env === 'production') {
      const err = new Error('Production e-Way Bill calls are blocked in this phase.');
      err.isProductionBlocked = true;
      throw err;
    }
    return this.requestWithAuthRetry({
      userId: context.userId || 'system',
      gstin: context.gstin || payload?.userGstin,
      environment: env,
      method: 'POST',
      path: '/api/v1/addvehiclesDetailsforMultiVehicle/',
      data: payload,
      timeout: 20000
    });
  }

  async changeMultiVehicleDetails(payload, context = {}) {
    const env = this.resolveEnvironment(context.environment);
    if (env === 'production') {
      const err = new Error('Production e-Way Bill calls are blocked in this phase.');
      err.isProductionBlocked = true;
      throw err;
    }
    return this.requestWithAuthRetry({
      userId: context.userId || 'system',
      gstin: context.gstin || payload?.userGstin,
      environment: env,
      method: 'POST',
      path: '/api/v1/changeVehiclesDetailsforMultiVehicle/',
      data: payload,
      timeout: 20000
    });
  }

  /**
   * Unified e-Way Bill Read APIs (Section 4.10)
   * GET {{API_URL}}/api/v1/getEwayBillData/?action=<Action>&...
   */
  async getEwayBillData({ userId = 'system', action, params = {}, environment }) {
    const env = this.resolveEnvironment(environment);
    return this.requestWithAuthRetry({
      userId,
      gstin: params.gstin || params.userGstin,
      environment: env,
      method: 'GET',
      path: '/api/v1/getEwayBillData/',
      params: { action, ...params },
      timeout: 20000
    });
  }

  /**
   * PIN-to-PIN Distance (Section 4.10)
   * GET {{API_URL}}/api/v1/distance/?fromPincode=...&toPincode=...
   */
  async getDistance({ userId = 'system', fromPincode, toPincode, environment }) {
    const env = this.resolveEnvironment(environment);
    return this.requestWithAuthRetry({
      userId,
      gstin: 'DEFAULT',
      environment: env,
      method: 'GET',
      path: '/api/v1/distance/',
      params: { fromPincode: String(fromPincode || '').trim(), toPincode: String(toPincode || '').trim() },
      timeout: 15000
    });
  }

  /**
   * Return Filing Block Status (Section 4.10)
   * POST {{API_URL}}/api/v1/returnStatus/
   */
  async getReturnStatus({ userId = 'system', userGstin, gstinList = [], environment }) {
    const env = this.resolveEnvironment(environment);
    const cleanUser = String(userGstin || '').trim().toUpperCase();
    return this.requestWithAuthRetry({
      userId,
      gstin: cleanUser,
      environment: env,
      method: 'POST',
      path: '/api/v1/returnStatus/',
      data: {
        user_gstin: cleanUser,
        GSTIN_Status: 'N',
        gstin_list: gstinList.map((g) => (typeof g === 'string' ? { gstin: g.trim().toUpperCase() } : g))
      },
      timeout: 20000
    });
  }

  /**
   * Bulk e-Way Bill APIs (Section 4.11)
   */
  async generateEwbInBulk({ userId = 'system', userGstin, ewayBillList, environment }) {
    const env = this.resolveEnvironment(environment);
    if (env === 'production') {
      const err = new Error('Production bulk e-Way Bill calls are blocked in this phase.');
      err.isProductionBlocked = true;
      throw err;
    }
    return this.requestWithAuthRetry({
      userId,
      gstin: userGstin,
      environment: env,
      method: 'POST',
      path: '/api/v1/ewayBillsGenerateInBulk/',
      data: { ewayBillList },
      timeout: 30000
    });
  }

  async getBulkEwbResponse({ userId = 'system', userGstin, requestId, environment }) {
    const env = this.resolveEnvironment(environment);
    return this.requestWithAuthRetry({
      userId,
      gstin: userGstin,
      environment: env,
      method: 'GET',
      path: '/api/v1/getBulkEwayBillsResponse/',
      params: { request_id: String(requestId || '').trim() },
      timeout: 20000
    });
  }

  async bulkEwayApiRequest({ userId = 'system', userGstin, action, list, environment }) {
    const env = this.resolveEnvironment(environment);
    if (env === 'production') {
      const err = new Error('Production bulk e-Way Bill calls are blocked in this phase.');
      err.isProductionBlocked = true;
      throw err;
    }
    return this.requestWithAuthRetry({
      userId,
      gstin: userGstin,
      environment: env,
      method: 'POST',
      path: '/api/v1/bulkEwayApiRequest/',
      data: { action, list },
      timeout: 30000
    });
  }

  async getBulkEwayApiResponse({ userId = 'system', userGstin, requestId, environment }) {
    const env = this.resolveEnvironment(environment);
    return this.requestWithAuthRetry({
      userId,
      gstin: userGstin,
      environment: env,
      method: 'GET',
      path: '/api/v1/bulkEwayApiResponse',
      params: { request_id: String(requestId || '').trim() },
      timeout: 20000
    });
  }

  /**
   * Generate E-Way Bill (standalone) — kept for backwards compatibility with existing routes
   * POST {{API_URL}}/api/v1/ewayBillsGenerate/
   */
  async generateEWayBill(payload, context = {}) {
    return this.requestWithAuthRetry({
      userId: context.userId || 'system',
      gstin: context.gstin || payload?.userGstin || payload?.user_gstin,
      environment: context.environment,
      method: 'POST',
      path: '/api/v1/ewayBillsGenerate/',
      data: payload,
      timeout: 30000
    });
  }

  /**
   * Search GSTIN via Common API or e-Invoicing get-gstin-details
   */
  async searchGstin(gstin, context = {}) {
    if (!gstin || typeof gstin !== 'string' || gstin.trim().length !== 15) {
      throw new Error('A valid 15-character GSTIN is required.');
    }
    return this.getGstinDetails({
      userId: context.userId || 'system',
      userGstin: context.userGstin || gstin,
      gstin,
      environment: context.environment
    });
  }
}

module.exports = new MastersIndiaService();
