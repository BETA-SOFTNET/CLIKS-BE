-- Phases 3 & 4: Immutable e-Invoice Transactions & Idempotency (SQLite)
-- user_id INTEGER matches users.id (INTEGER PRIMARY KEY AUTOINCREMENT).

CREATE TABLE IF NOT EXISTS einvoice_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  invoice_id INTEGER,
  source_table TEXT DEFAULT 'business_invoices',
  environment TEXT NOT NULL DEFAULT 'sandbox',
  seller_gstin TEXT NOT NULL,
  doc_type TEXT NOT NULL,
  financial_year TEXT NOT NULL,
  doc_no TEXT NOT NULL,
  doc_no_norm TEXT NOT NULL,
  doc_date TEXT NOT NULL,
  supply_type TEXT NOT NULL,
  total_invoice_value REAL NOT NULL DEFAULT 0,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  irn TEXT,
  ack_no TEXT,
  ack_date TEXT,
  signed_invoice TEXT,
  signed_qr TEXT,
  redacted_request TEXT,
  redacted_response TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id, seller_gstin, doc_type, financial_year, doc_no_norm, environment)
);

CREATE INDEX IF NOT EXISTS idx_einvoice_tx_user_status
  ON einvoice_transactions(user_id, status);
