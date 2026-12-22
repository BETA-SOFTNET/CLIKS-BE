const db = require('../db/connection');
const { sendSuccess, sendError } = require('../utils/response');
const mastersIndiaService = require('../services/mastersIndiaService');

function extractNicCode(msg) {
  const m = /^(\d{3,5})\s*:/.exec(String(msg || '').trim());
  return m ? m[1] : null;
}

/**
 * Parse DD/MM/YYYY hh:mm:ss AM/PM (Section 1 e-Way Bill response date format).
 */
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
 * POST /api/v1/compliance/ewb/generate-by-irn
 * Generates an e-Way Bill for an existing GENERATED IRN.
 * If EWB generation fails, keeps the IRN intact and allows retry.
 */
async function generateEwbByIrn(req, res) {
  try {
    const body = req.body || {};
    const tx = await db
      .prepare('SELECT * FROM einvoice_transactions WHERE id = ? AND user_id = ?')
      .get(body.transaction_id, req.user.id);

    if (!tx) {
      return sendError(res, 'e-Invoice transaction not found', 404, 'NOT_FOUND');
    }
    if (tx.status !== 'GENERATED' || !tx.irn) {
      return sendError(res, `IRN must be GENERATED before generating an e-Way Bill (current status: ${tx.status}).`, 400, 'IRN_NOT_GENERATED');
    }
    if (tx.environment === 'production') {
      return sendError(res, 'Production e-Way Bill calls are blocked in this phase.', 403, 'PRODUCTION_BLOCKED');
    }

    const mode = String(body.transportation_mode || '1').trim();
    const distance = Number(body.distance ?? body.transportation_distance ?? 0);
    if (Number.isNaN(distance) || distance < 0 || distance > 4000) {
      return sendError(res, 'Distance must be between 0 and 4000 km.', 400, 'VALIDATION_ERROR');
    }
    if (mode === '1' && !String(body.vehicle_number || '').trim() && !String(body.transporter_id || '').trim()) {
      return sendError(res, 'Road transport requires vehicle_number (or transporter_id for Part-A only).', 400, 'VALIDATION_ERROR');
    }
    if (['2', '3', '4'].includes(mode) && (!String(body.transporter_document_number || '').trim() || !String(body.transporter_document_date || '').trim())) {
      return sendError(res, 'Rail, Air, and Ship transport require transporter_document_number and transporter_document_date.', 400, 'VALIDATION_ERROR');
    }

    const payload = {
      user_gstin: tx.seller_gstin,
      irn: tx.irn,
      transporter_id: String(body.transporter_id || '').trim(),
      transporter_name: String(body.transporter_name || '').trim(),
      transportation_mode: mode,
      distance,
      transporter_document_number: String(body.transporter_document_number || '').trim(),
      transporter_document_date: String(body.transporter_document_date || '').trim(),
      vehicle_number: String(body.vehicle_number || '').trim().toUpperCase(),
      vehicle_type: String(body.vehicle_type || 'R').trim().toUpperCase(),
      data_source: 'erp'
    };

    const miResp = await mastersIndiaService.generateEwbByIrn(payload, {
      userId: req.user.id,
      gstin: tx.seller_gstin,
      environment: tx.environment
    });

    const results = miResp?.results || {};
    if (results.status !== 'Success' || Number(results.code) !== 200 || !results.message?.EwbNo) {
      const errMsg = results.errorMessage || results.message || 'Failed to generate e-Way Bill by IRN';
      // Keep IRN intact! Return error so user can retry EWB generation.
      return sendError(res, typeof errMsg === 'string' ? errMsg : JSON.stringify(errMsg), 400, 'EWB_GENERATION_FAILED');
    }

    const msg = results.message;
    const ewbNo = String(msg.EwbNo);
    const now = new Date().toISOString();

    await db
      .prepare(`
        INSERT INTO eway_bills (
          user_id, einvoice_transaction_id, irn, seller_gstin, environment,
          eway_bill_no, ewb_dt, ewb_valid_till, transporter_id, transporter_name,
          transportation_mode, vehicle_no, vehicle_type, distance_km,
          status, verified_in_transit, request_id, pdf_url, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 0, ?, ?, ?, ?)
      `)
      .run(
        req.user.id,
        tx.id,
        tx.irn,
        tx.seller_gstin,
        tx.environment,
        ewbNo,
        msg.EwbDt ? String(msg.EwbDt) : now,
        msg.EwbValidTill ? String(msg.EwbValidTill) : null,
        payload.transporter_id || null,
        payload.transporter_name || null,
        mode,
        payload.vehicle_number || null,
        payload.vehicle_type || null,
        distance,
        results.requestId || null,
        msg.EwaybillPdf || null,
        now,
        now
      );

    const saved = await db.prepare('SELECT * FROM eway_bills WHERE eway_bill_no = ? AND user_id = ?').get(ewbNo, req.user.id);
    return sendSuccess(res, { eway_bill: saved }, 'e-Way Bill generated by IRN');
  } catch (err) {
    return sendError(res, err.message || 'Failed to generate e-Way Bill by IRN', err.isProductionBlocked ? 403 : 500);
  }
}

/**
 * POST /api/v1/compliance/ewb/:ewayBillNo/update-part-b
 */
async function updateEwayBillPartB(req, res) {
  try {
    const ewbNo = String(req.params.ewayBillNo || '').trim();
    const row = await db
      .prepare('SELECT * FROM eway_bills WHERE eway_bill_no = ? AND user_id = ?')
      .get(ewbNo, req.user.id);

    if (!row) {
      return sendError(res, 'e-Way Bill not found', 404, 'NOT_FOUND');
    }
    if (row.status !== 'ACTIVE') {
      return sendError(res, `Cannot update Part-B when e-Way Bill status is "${row.status}".`, 409, 'INVALID_EWB_STATE');
    }

    const body = req.body || {};
    const mode = Number(body.mode_of_transport || row.transportation_mode || 1);
    const vehicleNo = String(body.vehicle_number || '').trim().toUpperCase();
    const vehicleType = String(body.vehicle_type || row.vehicle_type || 'R').toLowerCase();

    const miResp = await mastersIndiaService.updateEwayBillPartB(
      {
        userGstin: row.seller_gstin,
        eway_bill_number: Number(ewbNo) || ewbNo,
        vehicle_number: vehicleNo,
        vehicle_type: vehicleType,
        place_of_consignor: String(body.place_of_consignor || row.from_place || ''),
        state_of_consignor: String(body.state_of_consignor || ''),
        reason_code_for_vehicle_updation: String(body.reason_code_for_vehicle_updation || 'due to break down'),
        reason_for_vehicle_updation: String(body.reason_for_vehicle_updation || ''),
        transporter_document_number: String(body.transporter_document_number || ''),
        transporter_document_date: String(body.transporter_document_date || ''),
        mode_of_transport: mode,
        data_source: 'erp'
      },
      { userId: req.user.id, gstin: row.seller_gstin, environment: row.environment }
    );

    const results = miResp?.results || {};
    if (results.status !== 'Success' || Number(results.code) !== 200) {
      const errMsg = results.message || results.errorMessage || 'Part-B update failed';
      return sendError(res, typeof errMsg === 'string' ? errMsg : JSON.stringify(errMsg), 400, 'EWB_PARTB_FAILED');
    }

    const msg = results.message || {};
    await db
      .prepare(`
        UPDATE eway_bills
        SET vehicle_no = ?,
            vehicle_type = ?,
            transportation_mode = ?,
            ewb_valid_till = COALESCE(?, ewb_valid_till),
            pdf_url = COALESCE(?, pdf_url),
            request_id = COALESCE(?, request_id),
            updated_at = ?
        WHERE id = ? AND user_id = ?
      `)
      .run(
        vehicleNo || row.vehicle_no,
        vehicleType.toUpperCase(),
        String(mode),
        msg.validUpto || null,
        msg.url || null,
        results.requestId || null,
        new Date().toISOString(),
        row.id,
        req.user.id
      );

    const updated = await db.prepare('SELECT * FROM eway_bills WHERE id = ? AND user_id = ?').get(row.id, req.user.id);
    return sendSuccess(res, { eway_bill: updated }, 'e-Way Bill Part-B updated');
  } catch (err) {
    return sendError(res, err.message || 'Failed to update Part-B', err.isProductionBlocked ? 403 : 500);
  }
}

/**
 * POST /api/v1/compliance/ewb/:ewayBillNo/cancel
 * Blocks if verified_in_transit or > 24h since generation.
 */
async function cancelEwayBill(req, res) {
  try {
    const ewbNo = String(req.params.ewayBillNo || '').trim();
    const row = await db
      .prepare('SELECT * FROM eway_bills WHERE eway_bill_no = ? AND user_id = ?')
      .get(ewbNo, req.user.id);

    if (!row) {
      return sendError(res, 'e-Way Bill not found', 404, 'NOT_FOUND');
    }
    if (row.status !== 'ACTIVE') {
      return sendError(res, `e-Way Bill is already "${row.status}".`, 409, 'INVALID_EWB_STATE');
    }
    if (row.verified_in_transit) {
      return sendError(res, 'e-Way Bill cannot be cancelled because it has been verified in transit.', 409, 'EWB_VERIFIED_IN_TRANSIT');
    }

    const genMs = parseEwbDateToMs(row.ewb_dt || row.created_at);
    const nowMs = req.body?.now ? new Date(req.body.now).getTime() : Date.now();
    if (!Number.isNaN(genMs) && (nowMs - genMs) / (1000 * 60 * 60) > 24) {
      return sendError(res, '24-hour e-Way Bill cancellation window has expired.', 400, 'EWB_CANCEL_WINDOW_EXPIRED');
    }

    const miResp = await mastersIndiaService.cancelEwayBill({
      userId: req.user.id,
      userGstin: row.seller_gstin,
      ewayBillNo: ewbNo,
      reasonOfCancel: req.body?.reason_of_cancel || 'Others',
      cancelRemark: req.body?.cancel_remark || 'Cancelled',
      environment: row.environment
    });

    const results = miResp?.results || {};
    if (results.status !== 'Success' || Number(results.code) !== 200) {
      const errMsg = results.message || results.errorMessage || 'Failed to cancel e-Way Bill';
      return sendError(res, typeof errMsg === 'string' ? errMsg : JSON.stringify(errMsg), 400, 'EWB_CANCEL_FAILED');
    }

    const cancelDate = results.message?.cancelDate || new Date().toISOString();
    await db
      .prepare(`
        UPDATE eway_bills
        SET status = 'CANCELLED',
            cancelled_at = ?,
            nic_error_code = NULL,
            request_id = COALESCE(?, request_id),
            updated_at = ?
        WHERE id = ? AND user_id = ?
      `)
      .run(cancelDate, results.requestId || null, new Date().toISOString(), row.id, req.user.id);

    const updated = await db.prepare('SELECT * FROM eway_bills WHERE id = ? AND user_id = ?').get(row.id, req.user.id);
    return sendSuccess(res, { eway_bill: updated }, 'e-Way Bill cancelled successfully');
  } catch (err) {
    return sendError(res, err.message || 'Failed to cancel e-Way Bill', err.isProductionBlocked ? 403 : 500);
  }
}

module.exports = {
  generateEwbByIrn,
  updateEwayBillPartB,
  cancelEwayBill,
  extractNicCode
};
