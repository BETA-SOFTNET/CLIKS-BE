-- Phases 3 & 4: Immutable e-Invoice Transactions & Idempotency (PostgreSQL)
-- user_id INTEGER matches users.id (SERIAL / 4-byte INTEGER).

CREATE TABLE IF NOT EXISTS einvoice_transactions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL,
  invoice_id INTEGER,
  source_table VARCHAR(32) DEFAULT 'business_invoices',
  environment VARCHAR(20) NOT NULL DEFAULT 'sandbox',
  seller_gstin VARCHAR(15) NOT NULL,
  doc_type VARCHAR(10) NOT NULL,
  financial_year VARCHAR(10) NOT NULL,
  doc_no VARCHAR(40) NOT NULL,
  doc_no_norm VARCHAR(40) NOT NULL,
  doc_date VARCHAR(16) NOT NULL,
  supply_type VARCHAR(16) NOT NULL,
  total_invoice_value NUMERIC(14, 2) NOT NULL DEFAULT 0,
  request_hash VARCHAR(64) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  irn VARCHAR(64),
  ack_no VARCHAR(64),
  ack_date VARCHAR(32),
  signed_invoice TEXT,
  signed_qr TEXT,
  redacted_request TEXT,
  redacted_response TEXT,
  error_message TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_einvoice_tx_doc UNIQUE (user_id, seller_gstin, doc_type, financial_year, doc_no_norm, environment)
);

CREATE INDEX IF NOT EXISTS idx_einvoice_tx_user_status
  ON einvoice_transactions(user_id, status);

ALTER TABLE IF EXISTS invoices
  ADD COLUMN IF NOT EXISTS einvoice_status VARCHAR(20),
  ADD COLUMN IF NOT EXISTS signed_invoice TEXT,
  ADD COLUMN IF NOT EXISTS einvoice_env VARCHAR(20);

ALTER TABLE IF EXISTS business_invoices
  ADD COLUMN IF NOT EXISTS einvoice_status VARCHAR(20),
  ADD COLUMN IF NOT EXISTS signed_invoice TEXT,
  ADD COLUMN IF NOT EXISTS einvoice_env VARCHAR(20);
