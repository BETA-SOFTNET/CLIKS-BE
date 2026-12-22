const db = require('../db/connection');
const { sendSuccess, sendError } = require('../utils/response');
const mastersIndiaService = require('../services/mastersIndiaService');

const ALLOWED_EWB_QUERY_ACTIONS = new Set([
  'GetEwayBill',
  'GetEwayBillsofOtherParty',
  'GetTripSheet',
  'GetGSTINDetails',
  'GetHsnDetailsByHsnCode',
  'GetEwayBillGeneratedByConsigner',
  'GetEwayBillsByDate',
  'GetEwayBillsRejectedByOthers',
  'GetEwayBillsForTransporterByState',
  'GetEwayBillsForTransporter',
  'GetEwayBillsForTransporterByGstin',
  'GetEwayBillReportByTransporterassignedDate'
]);

function parseEwbDateToMs(dateStr) {
  if (!dateStr) return NaN;
  const s = String(dateStr).trim();
  const m = /^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})\s*(AM|PM)?$/i.exec(s);
  if (m) {
    let hr = Number(m[4]);
    const ampm = (m[7] || '').toUpperCase();
    if (ampm === 'PM' && hr < 12) hr += 12;
    if (ampm === 'AM' && hr === 12) hr = 0;
    return Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]), hr, Number(m[5]), Number(m[6])) - 330 * 60 * 1000;
  }
  return new Date(s).getTime();
}

/**
 * POST /api/v1/compliance/ewb/generate-standalone (Section 4.2)
 * Enforces Section 4.1 block: B2B/Export Tax Invoices when supplier is e-Invoice enabled must use IRN flow.
 */
async function generateStandaloneEwb(req, res) {
  try {
    const body = req.body || {};
    const env = mastersIndiaService.resolveEnvironment(body.environment);
    if (env === 'production') {
      return sendError(res, 'Production e-Way Bill calls are blocked in this phase.', 403, 'PRODUCTION_BLOCKED');
    }

    const userGstin = String(body.userGstin || body.user_gstin || '').trim().toUpperCase();
    const docType = String(body.document_type || 'Delivery Challan').trim();
    const supplyType = String(body.supply_type || 'outward').trim().toLowerCase();
    const subSupplyType = String(body.sub_supply_type || 'Supply').trim();
    const consigneeGstin = String(body.gstin_of_consignee || '').trim().toUpperCase();

    if (!userGstin || userGstin.length !== 15) {
      return sendError(res, 'Valid 15-character userGstin is required.', 400, 'VALIDATION_ERROR');
    }

    // Section 4.1 Block: Tax Invoice + B2B/Export + supplier e-Invoice enabled -> must use IRN flow
    const setting = await db
      .prepare('SELECT einvoice_enabled FROM gst_einvoice_settings WHERE user_id = ? AND gstin = ? AND environment = ?')
      .get(req.user.id, userGstin, env);
    const isB2bOrExport =
      (consigneeGstin && consigneeGstin !== 'URP') || subSupplyType.toLowerCase() === 'export';
    if (setting?.einvoice_enabled && docType.toLowerCase() === 'tax invoice' && isB2bOrExport) {
      return sendError(
        res,
        'B2B/Export Tax Invoices for e-Invoice enabled suppliers must generate their e-Way Bill via the e-Invoice (IRN) flow.',
        400,
        'USE_EINVOICE_EWB_FLOW'
      );
    }

    const items = Array.isArray(body.itemList) ? body.itemList : [];
    if (items.length === 0 || items.length > 250) {
      return sendError(res, 'itemList must contain between 1 and 250 items.', 400, 'VALIDATION_ERROR');
    }
    const hasGoodsHsn = items.some((it) => !String(it.hsn_code || '').trim().startsWith('99'));
    if (!hasGoodsHsn) {
      return sendError(res, 'At least one goods HSN (not starting with 99) is required for an e-Way Bill.', 400, 'VALIDATION_ERROR');
    }

    const distance = Number(body.transportation_distance ?? 0);
    if (Number.isNaN(distance) || distance < 0 || distance > 4000) {
      return sendError(res, 'transportation_distance must be between 0 and 4000 km.', 400, 'VALIDATION_ERROR');
    }

    const payload = { ...body, userGstin, supply_type: supplyType, data_source: 'erp' };
    delete payload.environment;

    const miResp = await mastersIndiaService.generateEwayBill
      ? await mastersIndiaService.generateEWayBill(payload, { userId: req.user.id, gstin: userGstin, environment: env })
      : await mastersIndiaService.generateEWayBill(payload, { userId: req.user.id, gstin: userGstin, environment: env });

    const results = miResp?.results || {};
    if (results.status !== 'Success' || Number(results.code) !== 200 || !results.message?.ewayBillNo) {
      const errMsg = results.message || results.errorMessage || 'Failed to generate standalone e-Way Bill';
      return sendError(res, typeof errMsg === 'string' ? errMsg : JSON.stringify(errMsg), 400, 'EWB_GENERATION_FAILED');
    }

    const msg = results.message;
    const ewbNo = String(msg.ewayBillNo);
    const now = new Date().toISOString();
    await db
      .prepare(`
        INSERT INTO eway_bills (
          user_id, seller_gstin, environment, eway_bill_no, ewb_dt, ewb_valid_till,
          transporter_id, transporter_name, transportation_mode, vehicle_no, vehicle_type,
          distance_km, from_place, to_place, status, verified_in_transit, request_id,
          pdf_url, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 0, ?, ?, ?, ?)
      `)
      .run(
        req.user.id,
        userGstin,
        env,
        ewbNo,
        msg.ewayBillDate || now,
        msg.validUpto || null,
        body.transporter_id || null,
        body.transporter_name || null,
        String(body.transportation_mode || '1'),
        body.vehicle_number || null,
        body.vehicle_type || null,
        distance,
        body.place_of_consignor || null,
        body.place_of_consignee || null,
        results.requestId || null,
        msg.url || null,
        now,
        now
      );

    const saved = await db.prepare('SELECT * FROM eway_bills WHERE eway_bill_no = ? AND user_id = ?').get(ewbNo, req.user.id);
    return sendSuccess(res, { eway_bill: saved }, 'Standalone e-Way Bill generated');
  } catch (err) {
    return sendError(res, err.message || 'Standalone e-Way Bill failed', err.isProductionBlocked ? 403 : 500);
  }
}

/**
 * POST /api/v1/compliance/ewb/:ewayBillNo/extend (Section 4.5)
 * Allowed only between 8 hours before and 8 hours after expiry.
 */
async function extendEwbValidity(req, res) {
  try {
    const ewbNo = String(req.params.ewayBillNo || '').trim();
    const row = await db.prepare('SELECT * FROM eway_bills WHERE eway_bill_no = ? AND user_id = ?').get(ewbNo, req.user.id);
    if (!row) return sendError(res, 'e-Way Bill not found', 404, 'NOT_FOUND');
    if (row.status !== 'ACTIVE') return sendError(res, `Cannot extend e-Way Bill in status "${row.status}".`, 409, 'INVALID_EWB_STATE');

    const validMs = parseEwbDateToMs(row.ewb_valid_till);
    const nowMs = req.body?.now ? new Date(req.body.now).getTime() : Date.now();
    if (!Number.isNaN(validMs)) {
      const hoursFromExpiry = (nowMs - validMs) / (1000 * 60 * 60);
      if (hoursFromExpiry < -8 || hoursFromExpiry > 8) {
        return sendError(
          res,
          'e-Way Bill validity can only be extended between 8 hours before and 8 hours after expiry.',
          400,
          'EWB_EXTEND_WINDOW_INVALID'
        );
      }
    }

    const remDist = Number(req.body?.remaining_distance ?? 0);
    if (row.distance_km > 0 && remDist > Number(row.distance_km)) {
      return sendError(res, 'remaining_distance cannot exceed the original distance.', 400, 'VALIDATION_ERROR');
    }

    const miResp = await mastersIndiaService.extendEwbValidity(
      { ...req.body, userGstin: row.seller_gstin, eway_bill_number: Number(ewbNo) || ewbNo },
      { userId: req.user.id, gstin: row.seller_gstin, environment: row.environment }
    );
    const results = miResp?.results || {};
    if (results.status !== 'Success' || Number(results.code) !== 200) {
      return sendError(res, results.message || results.errorMessage || 'Validity extension failed', 400, 'EWB_EXTEND_FAILED');
    }

    const msg = results.message || {};
    await db
      .prepare('UPDATE eway_bills SET ewb_valid_till = COALESCE(?, ewb_valid_till), updated_at = ? WHERE id = ? AND user_id = ?')
      .run(msg.validUpto || null, new Date().toISOString(), row.id, req.user.id);

    const updated = await db.prepare('SELECT * FROM eway_bills WHERE id = ? AND user_id = ?').get(row.id, req.user.id);
    return sendSuccess(res, { eway_bill: updated, details: msg }, 'e-Way Bill validity extended');
  } catch (err) {
    return sendError(res, err.message || 'Failed to extend e-Way Bill validity', err.isProductionBlocked ? 403 : 500);
  }
}

/**
 * POST /api/v1/compliance/ewb/:ewayBillNo/update-transporter (Section 4.6)
 */
async function updateTransporterId(req, res) {
  try {
    const ewbNo = String(req.params.ewayBillNo || '').trim();
    const row = await db.prepare('SELECT * FROM eway_bills WHERE eway_bill_no = ? AND user_id = ?').get(ewbNo, req.user.id);
    if (!row) return sendError(res, 'e-Way Bill not found', 404, 'NOT_FOUND');

    const transporterId = String(req.body?.transporter_id || '').trim().toUpperCase();
    const transporterName = String(req.body?.transporter_name || '').trim();
    const miResp = await mastersIndiaService.updateTransporterId(
      { userGstin: row.seller_gstin, eway_bill_number: Number(ewbNo) || ewbNo, transporter_id: transporterId, transporter_name: transporterName },
      { userId: req.user.id, gstin: row.seller_gstin, environment: row.environment }
    );
    const results = miResp?.results || {};
    if (results.status !== 'Success' || Number(results.code) !== 200) {
      return sendError(res, results.message || results.errorMessage || 'Transporter update failed', 400, 'EWB_TRANSPORTER_FAILED');
    }

    await db
      .prepare('UPDATE eway_bills SET transporter_id = ?, transporter_name = ?, updated_at = ? WHERE id = ? AND user_id = ?')
      .run(transporterId, transporterName || row.transporter_name, new Date().toISOString(), row.id, req.user.id);

    const updated = await db.prepare('SELECT * FROM eway_bills WHERE id = ? AND user_id = ?').get(row.id, req.user.id);
    return sendSuccess(res, { eway_bill: updated }, 'Transporter ID updated');
  } catch (err) {
    return sendError(res, err.message || 'Failed to update transporter', err.isProductionBlocked ? 403 : 500);
  }
}

/**
 * POST /api/v1/compliance/ewb/reject (Section 4.7)
 */
async function rejectEwayBill(req, res) {
  try {
    const body = req.body || {};
    const miResp = await mastersIndiaService.rejectEwayBill(
      {
        userGstin: String(body.userGstin || body.user_gstin || '').trim().toUpperCase(),
        eway_bill_number: body.eway_bill_number,
        data_source: 'erp'
      },
      { userId: req.user.id, gstin: body.userGstin || body.user_gstin, environment: body.environment }
    );
    const results = miResp?.results || {};
    if (results.status !== 'Success' || Number(results.code) !== 200) {
      return sendError(res, results.message || results.errorMessage || 'Reject e-Way Bill failed', 400, 'EWB_REJECT_FAILED');
    }
    return sendSuccess(res, results.message, 'e-Way Bill rejected');
  } catch (err) {
    return sendError(res, err.message || 'Failed to reject e-Way Bill', err.isProductionBlocked ? 403 : 500);
  }
}

/**
 * GET /api/v1/compliance/ewb/query (Section 4.10)
 */
async function queryEwayBillData(req, res) {
  try {
    const action = String(req.query.action || '').trim();
    if (!ALLOWED_EWB_QUERY_ACTIONS.has(action)) {
      return sendError(res, `Unsupported getEwayBillData action "${action}".`, 400, 'INVALID_ACTION');
    }
    const { action: _ignored, environment, ...params } = req.query;
    const miResp = await mastersIndiaService.getEwayBillData({
      userId: req.user.id,
      action,
      params,
      environment
    });
    const results = miResp?.results || {};
    if (results.status !== 'Success' || Number(results.code) !== 200) {
      return sendError(res, results.message || results.errorMessage || 'e-Way Bill query failed', 400, 'EWB_QUERY_FAILED');
    }
    return sendSuccess(res, results.message, `${action} succeeded`);
  } catch (err) {
    return sendError(res, err.message || 'Failed to query e-Way Bill data', 500);
  }
}

module.exports = {
  generateStandaloneEwb,
  extendEwbValidity,
  updateTransporterId,
  rejectEwayBill,
  queryEwayBillData
};
