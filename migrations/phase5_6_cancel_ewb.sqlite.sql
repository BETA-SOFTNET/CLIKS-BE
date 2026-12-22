-- Phases 5 & 6: Cancellation, Credit/Debit Notes Metadata & IRN-Linked e-Way Bills (SQLite)

ALTER TABLE einvoice_transactions ADD COLUMN request_id TEXT;
ALTER TABLE einvoice_transactions ADD COLUMN info_dtls TEXT;
ALTER TABLE einvoice_transactions ADD COLUMN nic_error_code TEXT;
ALTER TABLE einvoice_transactions ADD COLUMN cancelled_at TEXT;
ALTER TABLE einvoice_transactions ADD COLUMN cancel_reason TEXT;
ALTER TABLE einvoice_transactions ADD COLUMN cancel_remarks TEXT;
ALTER TABLE einvoice_transactions ADD COLUMN preceding_invoice_no TEXT;
ALTER TABLE einvoice_transactions ADD COLUMN preceding_invoice_date TEXT;

CREATE TABLE IF NOT EXISTS eway_bills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  business_id INTEGER,
  einvoice_transaction_id INTEGER,
  irn TEXT,
  seller_gstin TEXT,
  environment TEXT DEFAULT 'sandbox',
  eway_bill_no TEXT UNIQUE,
  ewb_dt TEXT,
  ewb_valid_till TEXT,
  carrier_name TEXT,
  transporter_id TEXT,
  transporter_name TEXT,
  transportation_mode TEXT,
  vehicle_no TEXT,
  vehicle_type TEXT,
  distance_km REAL,
  from_place TEXT,
  to_place TEXT,
  status TEXT DEFAULT 'ACTIVE',
  verified_in_transit INTEGER NOT NULL DEFAULT 0,
  request_id TEXT,
  nic_error_code TEXT,
  pdf_url TEXT,
  cancelled_at TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_eway_bills_user_irn
  ON eway_bills(user_id, irn);
