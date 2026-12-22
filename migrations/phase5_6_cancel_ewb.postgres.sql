-- Phases 5 & 6: Cancellation, Credit/Debit Notes Metadata & IRN-Linked e-Way Bills (PostgreSQL)

CREATE TABLE IF NOT EXISTS eway_bills (
  id SERIAL PRIMARY KEY,
  user_id INTEGER,
  business_id INTEGER,
  eway_bill_no VARCHAR(50) UNIQUE,
  carrier_name VARCHAR(255),
  vehicle_no VARCHAR(50),
  distance_km NUMERIC,
  from_place VARCHAR(255),
  to_place VARCHAR(255),
  status VARCHAR(50) DEFAULT 'ACTIVE',
  pdf_url TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE IF EXISTS einvoice_transactions
  ADD COLUMN IF NOT EXISTS request_id VARCHAR(120),
  ADD COLUMN IF NOT EXISTS info_dtls TEXT,
  ADD COLUMN IF NOT EXISTS nic_error_code VARCHAR(32),
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP,
  ADD COLUMN IF NOT EXISTS cancel_reason VARCHAR(32),
  ADD COLUMN IF NOT EXISTS cancel_remarks TEXT,
  ADD COLUMN IF NOT EXISTS preceding_invoice_no VARCHAR(40),
  ADD COLUMN IF NOT EXISTS preceding_invoice_date VARCHAR(16);

ALTER TABLE IF EXISTS eway_bills
  ADD COLUMN IF NOT EXISTS einvoice_transaction_id INTEGER,
  ADD COLUMN IF NOT EXISTS irn VARCHAR(64),
  ADD COLUMN IF NOT EXISTS seller_gstin VARCHAR(15),
  ADD COLUMN IF NOT EXISTS environment VARCHAR(20) DEFAULT 'sandbox',
  ADD COLUMN IF NOT EXISTS ewb_dt VARCHAR(32),
  ADD COLUMN IF NOT EXISTS ewb_valid_till VARCHAR(32),
  ADD COLUMN IF NOT EXISTS transporter_id VARCHAR(15),
  ADD COLUMN IF NOT EXISTS transporter_name VARCHAR(120),
  ADD COLUMN IF NOT EXISTS transportation_mode VARCHAR(16),
  ADD COLUMN IF NOT EXISTS vehicle_type VARCHAR(8),
  ADD COLUMN IF NOT EXISTS verified_in_transit BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS request_id VARCHAR(120),
  ADD COLUMN IF NOT EXISTS nic_error_code VARCHAR(32),
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX IF NOT EXISTS idx_eway_bills_user_irn
  ON eway_bills(user_id, irn);
