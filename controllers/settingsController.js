const db = require('../db/connection');
const { sendSuccess, sendError } = require('../utils/response');
const { uploadImageValueToS3 } = require('../utils/s3Storage');
const { recordUserStorageFile, getByteLengthFromData } = require('../utils/storageUsageHelper');

// ── GET / — Get user settings ─────────────────────────────────────────────────
const getSettings = async (req, res) => {
  const user = await db.prepare('SELECT settings FROM users WHERE id = ?').get(req.user.id);
  if (!user) return sendError(res, 'User not found', 404, 'NOT_FOUND');

  let settings = {};
  if (user.settings) {
    try {
      settings = JSON.parse(user.settings);
    } catch {
      settings = {};
    }
  }

  // Retrieve dedicated business loyalty settings from database table
  try {
    const lRow = await db.prepare('SELECT * FROM business_loyalty_settings WHERE user_id = ?').get(req.user.id);
    if (lRow) {
      const isEnabled = Boolean(lRow.loyalty_enabled);
      settings.loyaltyEnabled = isEnabled;
      settings.loyalty = isEnabled;
      settings.loyaltyRsPer1Point = Number(lRow.rs_per_point) || 100;
      settings.loyaltyPointsPer1Rs = Number(lRow.points_per_rs) || 100;
      settings.loyaltyMaxClaimPercent = Number(lRow.max_claim_percent) || 50;
      settings.print_show_loyalty = Boolean(lRow.print_show_loyalty);
      settings.printShowLoyalty = Boolean(lRow.print_show_loyalty);
      settings.print_show_credit = Boolean(lRow.print_show_credit);
      settings.printShowCredit = Boolean(lRow.print_show_credit);
      settings.print_show_gst = lRow.print_show_gst !== undefined ? Boolean(lRow.print_show_gst) : true;
      settings.printShowGst = settings.print_show_gst;
      settings.receipt_printer_size = lRow.receipt_printer_size || '3inch';
      settings.receiptPrinterSize = settings.receipt_printer_size;
      settings.pos_kiosk_pin = lRow.pos_kiosk_pin || '1234';
      settings.posKioskPin = settings.pos_kiosk_pin;
      settings.pos_kiosk_enabled = lRow.pos_kiosk_enabled !== undefined ? Boolean(lRow.pos_kiosk_enabled) : false;
      settings.posKioskEnabled = settings.pos_kiosk_enabled;
      settings.pos_allow_credit = lRow.pos_allow_credit !== undefined ? Boolean(lRow.pos_allow_credit) : true;
      settings.posAllowCredit = settings.pos_allow_credit;
      try {
        if (lRow.print_prefs_by_size) {
          settings.print_prefs_by_size = typeof lRow.print_prefs_by_size === 'string' ? JSON.parse(lRow.print_prefs_by_size) : lRow.print_prefs_by_size;
          settings.printPrefsBySize = settings.print_prefs_by_size;
        }
      } catch (_) {}
    } else {
      if (settings.loyaltyEnabled === undefined && settings.loyalty === undefined) {
        settings.loyaltyEnabled = true;
        settings.loyalty = true;
      }
      settings.print_show_loyalty = Boolean(settings.print_show_loyalty || settings.printShowLoyalty);
      settings.printShowLoyalty = settings.print_show_loyalty;
      settings.print_show_credit = Boolean(settings.print_show_credit || settings.printShowCredit);
      settings.printShowCredit = settings.print_show_credit;
      settings.print_show_gst = settings.print_show_gst !== undefined ? Boolean(settings.print_show_gst) : true;
      settings.printShowGst = settings.print_show_gst;
      settings.receipt_printer_size = settings.receipt_printer_size || '3inch';
      settings.receiptPrinterSize = settings.receipt_printer_size;
      settings.pos_kiosk_pin = settings.pos_kiosk_pin || '1234';
      settings.posKioskPin = settings.pos_kiosk_pin;
      settings.pos_kiosk_enabled = settings.pos_kiosk_enabled !== undefined ? Boolean(settings.pos_kiosk_enabled) : false;
      settings.posKioskEnabled = settings.pos_kiosk_enabled;
      settings.pos_allow_credit = settings.pos_allow_credit !== undefined ? Boolean(settings.pos_allow_credit) : true;
      settings.posAllowCredit = settings.pos_allow_credit;
    }
  } catch (e) {
    console.warn('[Settings] Error checking business_loyalty_settings:', e.message);
  }

  return sendSuccess(res, settings, 'Settings fetched');
};

// ── PATCH / — Update user settings (deep merge) ───────────────────────────────
const updateSettings = async (req, res) => {
  const incoming = req.body;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    return sendError(res, 'Settings must be a JSON object', 400, 'BAD_REQUEST');
  }

  const user = await db.prepare('SELECT settings FROM users WHERE id = ?').get(req.user.id);
  if (!user) return sendError(res, 'User not found', 404, 'NOT_FOUND');

  // Deep merge: existing settings + incoming changes
  let existing = {};
  if (user.settings) {
    try { existing = JSON.parse(user.settings); } catch { existing = {}; }
  }
  const merged = { ...existing, ...incoming };
  if (typeof merged.logoUrl === 'string' && merged.logoUrl.startsWith('data:image/')) {
    const rawLogo = merged.logoUrl;
    try {
      merged.logoUrl = await uploadImageValueToS3(rawLogo, { userId: req.user.id, folder: 'branding' });
      await recordUserStorageFile({
        userId: req.user.id,
        userEmail: req.user.email,
        fileName: 'business-logo.png',
        fileType: 'png',
        fileSize: getByteLengthFromData(rawLogo),
        storagePath: merged.logoUrl,
        moduleName: 'branding'
      });
    } catch (s3Err) {
      console.warn('[Settings] S3 logo upload warning:', s3Err.message);
    }
  }
  if (typeof merged.signatureUrl === 'string' && merged.signatureUrl.startsWith('data:image/')) {
    const rawSignature = merged.signatureUrl;
    try {
      merged.signatureUrl = await uploadImageValueToS3(rawSignature, { userId: req.user.id, folder: 'branding' });
      await recordUserStorageFile({
        userId: req.user.id,
        userEmail: req.user.email,
        fileName: 'business-signature.png',
        fileType: 'png',
        fileSize: getByteLengthFromData(rawSignature),
        storagePath: merged.signatureUrl,
        moduleName: 'branding'
      });
    } catch (s3Err) {
      console.warn('[Settings] S3 signature upload warning:', s3Err.message);
    }
  }

  // Sync loyalty & POS keys to business_loyalty_settings table in database
  if (incoming.loyaltyEnabled !== undefined || incoming.loyalty !== undefined || incoming.loyaltyRsPer1Point !== undefined || incoming.loyaltyPointsPer1Rs !== undefined || incoming.loyaltyMaxClaimPercent !== undefined || incoming.print_show_loyalty !== undefined || incoming.printShowLoyalty !== undefined || incoming.print_show_credit !== undefined || incoming.printShowCredit !== undefined || incoming.print_show_gst !== undefined || incoming.receipt_printer_size !== undefined || incoming.pos_kiosk_pin !== undefined || incoming.posKioskPin !== undefined || incoming.pos_kiosk_enabled !== undefined || incoming.pos_allow_credit !== undefined) {
    try {
      const now = new Date().toISOString();
      const existingL = await db.prepare('SELECT * FROM business_loyalty_settings WHERE user_id = ?').get(req.user.id);
      const isEnabled = incoming.loyaltyEnabled !== undefined 
        ? (incoming.loyaltyEnabled ? 1 : 0) 
        : (incoming.loyalty !== undefined ? (incoming.loyalty ? 1 : 0) : (existingL ? existingL.loyalty_enabled : 1));
      const rsPoint = incoming.loyaltyRsPer1Point !== undefined ? Number(incoming.loyaltyRsPer1Point) : (existingL ? existingL.rs_per_point : 100);
      const ptRs = incoming.loyaltyPointsPer1Rs !== undefined ? Number(incoming.loyaltyPointsPer1Rs) : (existingL ? existingL.points_per_rs : 100);
      const maxClaim = incoming.loyaltyMaxClaimPercent !== undefined ? Number(incoming.loyaltyMaxClaimPercent) : (existingL ? existingL.max_claim_percent : 50);
      const printLoyaltyVal = (incoming.print_show_loyalty !== undefined || incoming.printShowLoyalty !== undefined)
        ? ((incoming.print_show_loyalty ?? incoming.printShowLoyalty) ? 1 : 0)
        : (existingL ? (existingL.print_show_loyalty || 0) : 0);
      const printCreditVal = (incoming.print_show_credit !== undefined || incoming.printShowCredit !== undefined)
        ? ((incoming.print_show_credit ?? incoming.printShowCredit) ? 1 : 0)
        : (existingL ? (existingL.print_show_credit || 0) : 0);
      const printGstVal = (incoming.print_show_gst !== undefined || incoming.printShowGst !== undefined)
        ? ((incoming.print_show_gst ?? incoming.printShowGst) ? 1 : 0)
        : (existingL && existingL.print_show_gst !== undefined ? existingL.print_show_gst : 1);
      const receiptPrinterSizeVal = String(incoming.receiptPrinterSize || incoming.receipt_printer_size || (existingL ? existingL.receipt_printer_size : '3inch') || '3inch').toLowerCase();
      const posKioskPinVal = String(incoming.posKioskPin || incoming.pos_kiosk_pin || (existingL ? existingL.pos_kiosk_pin : '1234') || '1234');
      const posKioskEnabledVal = (incoming.posKioskEnabled !== undefined || incoming.pos_kiosk_enabled !== undefined)
        ? ((incoming.posKioskEnabled ?? incoming.pos_kiosk_enabled) ? 1 : 0)
        : (existingL && existingL.pos_kiosk_enabled !== undefined ? existingL.pos_kiosk_enabled : 0);
      const posAllowCreditVal = (incoming.posAllowCredit !== undefined || incoming.pos_allow_credit !== undefined)
        ? ((incoming.posAllowCredit ?? incoming.pos_allow_credit) ? 1 : 0)
        : (existingL && existingL.pos_allow_credit !== undefined ? existingL.pos_allow_credit : 1);

      let posKioskConfigVal = existingL ? (existingL.pos_kiosk_config || '{}') : '{}';
      if (incoming.posKioskConfig !== undefined || incoming.pos_kiosk_config !== undefined) {
        const incCfg = incoming.posKioskConfig !== undefined ? incoming.posKioskConfig : incoming.pos_kiosk_config;
        posKioskConfigVal = typeof incCfg === 'object' ? JSON.stringify(incCfg) : String(incCfg || '{}');
      }

      try {
        await db.prepare('ALTER TABLE business_loyalty_settings ADD COLUMN print_show_loyalty INTEGER DEFAULT 0').run();
      } catch (e) {}
      try {
        await db.prepare('ALTER TABLE business_loyalty_settings ADD COLUMN print_show_credit INTEGER DEFAULT 0').run();
      } catch (e) {}
      try {
        await db.prepare('ALTER TABLE business_loyalty_settings ADD COLUMN print_show_gst INTEGER DEFAULT 1').run();
      } catch (e) {}
      try {
        await db.prepare("ALTER TABLE business_loyalty_settings ADD COLUMN receipt_printer_size TEXT DEFAULT '3inch'").run();
      } catch (e) {}
      try {
        await db.prepare("ALTER TABLE business_loyalty_settings ADD COLUMN pos_kiosk_pin TEXT DEFAULT '1234'").run();
      } catch (e) {}
      try {
        await db.prepare('ALTER TABLE business_loyalty_settings ADD COLUMN pos_kiosk_enabled INTEGER DEFAULT 0').run();
      } catch (e) {}
      try {
        await db.prepare('ALTER TABLE business_loyalty_settings ADD COLUMN pos_allow_credit INTEGER DEFAULT 1').run();
      } catch (e) {}
      try {
        await db.prepare("ALTER TABLE business_loyalty_settings ADD COLUMN pos_kiosk_config TEXT DEFAULT '{}'").run();
      } catch (e) {}

      if (existingL) {
        await db.prepare('UPDATE business_loyalty_settings SET loyalty_enabled = ?, rs_per_point = ?, points_per_rs = ?, max_claim_percent = ?, print_show_loyalty = ?, print_show_credit = ?, print_show_gst = ?, receipt_printer_size = ?, pos_kiosk_pin = ?, pos_kiosk_enabled = ?, pos_allow_credit = ?, pos_kiosk_config = ?, updated_at = ? WHERE user_id = ?')
          .run(isEnabled, rsPoint, ptRs, maxClaim, printLoyaltyVal, printCreditVal, printGstVal, receiptPrinterSizeVal, posKioskPinVal, posKioskEnabledVal, posAllowCreditVal, posKioskConfigVal, now, req.user.id);
      } else {
        await db.prepare('INSERT INTO business_loyalty_settings (user_id, loyalty_enabled, rs_per_point, points_per_rs, max_claim_percent, print_show_loyalty, print_show_credit, print_show_gst, receipt_printer_size, pos_kiosk_pin, pos_kiosk_enabled, pos_allow_credit, pos_kiosk_config, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(req.user.id, isEnabled, rsPoint, ptRs, maxClaim, printLoyaltyVal, printCreditVal, printGstVal, receiptPrinterSizeVal, posKioskPinVal, posKioskEnabledVal, posAllowCreditVal, posKioskConfigVal, now, now);
      }
      merged.loyaltyEnabled = Boolean(isEnabled);
      merged.loyalty = Boolean(isEnabled);
      merged.print_show_loyalty = Boolean(printLoyaltyVal);
      merged.printShowLoyalty = Boolean(printLoyaltyVal);
      merged.print_show_credit = Boolean(printCreditVal);
      merged.printShowCredit = Boolean(printCreditVal);
      merged.print_show_gst = Boolean(printGstVal);
      merged.printShowGst = Boolean(printGstVal);
      merged.receipt_printer_size = receiptPrinterSizeVal;
      merged.receiptPrinterSize = receiptPrinterSizeVal;
      merged.pos_kiosk_pin = posKioskPinVal;
      merged.posKioskPin = posKioskPinVal;
      merged.pos_kiosk_enabled = Boolean(posKioskEnabledVal);
      merged.posKioskEnabled = Boolean(posKioskEnabledVal);
      merged.pos_allow_credit = Boolean(posAllowCreditVal);
      merged.posAllowCredit = Boolean(posAllowCreditVal);
      let parsedCfg = {};
      try { parsedCfg = typeof posKioskConfigVal === 'string' ? JSON.parse(posKioskConfigVal) : posKioskConfigVal; } catch(e) {}
      merged.pos_kiosk_config = parsedCfg;
      merged.posKioskConfig = parsedCfg;
    } catch (e) {
      console.warn('[Settings] Failed to sync business_loyalty_settings table:', e.message);
    }
  }

  await db.prepare('UPDATE users SET settings = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(merged), new Date().toISOString(), req.user.id);

  return sendSuccess(res, merged, 'Settings updated');
};

// ── PUT / — Replace user settings entirely ────────────────────────────────────
const replaceSettings = async (req, res) => {
  const settings = req.body;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return sendError(res, 'Settings must be a JSON object', 400, 'BAD_REQUEST');
  }

  const user = await db.prepare('SELECT id FROM users WHERE id = ?').get(req.user.id);
  if (!user) return sendError(res, 'User not found', 404, 'NOT_FOUND');

  // Sync loyalty keys to business_loyalty_settings table in database
  if (settings.loyaltyEnabled !== undefined || settings.loyalty !== undefined) {
    try {
      const now = new Date().toISOString();
      const isEnabled = settings.loyaltyEnabled !== undefined ? (settings.loyaltyEnabled ? 1 : 0) : (settings.loyalty ? 1 : 0);
      const rsPoint = Number(settings.loyaltyRsPer1Point) || 100;
      const ptRs = Number(settings.loyaltyPointsPer1Rs) || 100;
      const maxClaim = Number(settings.loyaltyMaxClaimPercent) || 50;

      const existingL = await db.prepare('SELECT * FROM business_loyalty_settings WHERE user_id = ?').get(req.user.id);
      if (existingL) {
        await db.prepare('UPDATE business_loyalty_settings SET loyalty_enabled = ?, rs_per_point = ?, points_per_rs = ?, max_claim_percent = ?, updated_at = ? WHERE user_id = ?')
          .run(isEnabled, rsPoint, ptRs, maxClaim, now, req.user.id);
      } else {
        await db.prepare('INSERT INTO business_loyalty_settings (user_id, loyalty_enabled, rs_per_point, points_per_rs, max_claim_percent, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(req.user.id, isEnabled, rsPoint, ptRs, maxClaim, now, now);
      }
    } catch (e) {
      console.warn('[Settings] Failed to replace business_loyalty_settings:', e.message);
    }
  }

  await db.prepare('UPDATE users SET settings = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(settings), new Date().toISOString(), req.user.id);

  return sendSuccess(res, settings, 'Settings replaced');
};

module.exports = { getSettings, updateSettings, replaceSettings };
