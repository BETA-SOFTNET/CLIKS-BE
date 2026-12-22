-- Phase 1: Per-GSTIN e-Invoicing & e-Way Bill Settings (SQLite)
-- user_id INTEGER matches users.id (INTEGER PRIMARY KEY AUTOINCREMENT in SQLite).
-- Supports multiple GSTINs per business account (user_id + gstin + environment).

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

CREATE INDEX IF NOT EXISTS idx_gst_einvoice_settings_user
  ON gst_einvoice_settings(user_id);

CREATE INDEX IF NOT EXISTS idx_gst_einvoice_settings_user_pan
  ON gst_einvoice_settings(user_id, pan);
