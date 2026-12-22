-- Phase 1: Per-GSTIN e-Invoicing & e-Way Bill Settings (PostgreSQL)
-- user_id INTEGER matches users.id (SERIAL / 4-byte INTEGER in PostgreSQL).
-- Supports multiple GSTINs per business account (user_id + gstin + environment).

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

CREATE INDEX IF NOT EXISTS idx_gst_einvoice_settings_user
  ON gst_einvoice_settings(user_id);

CREATE INDEX IF NOT EXISTS idx_gst_einvoice_settings_user_pan
  ON gst_einvoice_settings(user_id, pan);
