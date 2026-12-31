const db = require('./connection');
const dbType = process.env.DB_TYPE || 'sqlite';
const { seedHsnMaster } = require('../utils/hsnSeed');

async function runMigrations() {
  let sql = `
-- Users
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT DEFAULT 'user',
  business_name TEXT,
  business_type TEXT,
  industry TEXT,
  refresh_token TEXT,
  widgets TEXT, -- Added to persist dashboard configuration
  favorite_products TEXT, -- Added to persist product launcher favorites
  tier TEXT DEFAULT 'Free Plan',
  subscription_days_remaining INTEGER DEFAULT 0,
  active_subscriptions TEXT, -- JSON structure for multi-module active subscriptions
  primary_income_source TEXT, -- Rental | Pension | Salaried | Business | Freelancer
  global_budget REAL DEFAULT 20000,
  gst_username TEXT,
  gst_password TEXT,
  is_online INTEGER DEFAULT 0,
  receive_purchase_data INTEGER DEFAULT 1,
  last_seen_at TEXT,
  login_at TEXT,
  created_at TEXT,
  updated_at TEXT
);

-- Financial Goals
CREATE TABLE IF NOT EXISTS financial_goals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  target_amount REAL NOT NULL,
  current_savings REAL DEFAULT 0,
  target_date TEXT,
  category TEXT, -- Emergency Fund, Retirement, etc.
  status TEXT DEFAULT 'in_progress',
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- CA GST Portal Access logs (audit trail)
CREATE TABLE IF NOT EXISTS ca_gst_access_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ca_user_id INTEGER NOT NULL,
  client_id INTEGER NOT NULL,
  ca_name TEXT,
  client_name TEXT,
  accessed_at TEXT,
  ip_address TEXT
);

-- Salary Records
CREATE TABLE IF NOT EXISTS salary_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  company_name TEXT,
  employee_id TEXT,
  salary_date TEXT,
  basic_salary REAL DEFAULT 0,
  hra REAL DEFAULT 0,
  da REAL DEFAULT 0,
  bonus REAL DEFAULT 0,
  other_allowances REAL DEFAULT 0,
  gross_salary REAL DEFAULT 0,
  net_salary REAL DEFAULT 0,
  salary_slip_url TEXT,
  wallet_id INTEGER,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Property Records
CREATE TABLE IF NOT EXISTS property_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  property_name TEXT NOT NULL,
  address TEXT,
  tenant_name TEXT,
  monthly_rent REAL DEFAULT 0,
  security_deposit REAL DEFAULT 0,
  due_date INTEGER, -- Day of month
  last_received_date TEXT,
  maintenance_cost REAL DEFAULT 0,
  property_tax REAL DEFAULT 0,
  occupancy_status TEXT DEFAULT 'Occupied',
  wallet_id INTEGER,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Pension Records
CREATE TABLE IF NOT EXISTS pension_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  provider TEXT,
  pension_number TEXT,
  monthly_amount REAL DEFAULT 0,
  payment_date TEXT,
  is_family_pension INTEGER DEFAULT 0,
  pension_type TEXT,
  wallet_id INTEGER,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Tax Records
CREATE TABLE IF NOT EXISTS tax_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  tax_year TEXT,
  income_tax REAL DEFAULT 0,
  tds_paid REAL DEFAULT 0,
  epf REAL DEFAULT 0,
  esi REAL DEFAULT 0,
  prof_tax REAL DEFAULT 0,
  advance_tax REAL DEFAULT 0,
  tax_savings REAL DEFAULT 0,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Notifications
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_id INTEGER,
  receiver_id INTEGER,
  user_id INTEGER NOT NULL,
  title TEXT,
  message TEXT,
  type TEXT, -- Alert | Info | Success | New Task Assigned | Document Uploaded | GST Credential Request | GST Credential Shared
  related_task_id INTEGER,
  is_read INTEGER DEFAULT 0,
  link TEXT,
  created_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- User Presence
CREATE TABLE IF NOT EXISTS user_presence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER UNIQUE NOT NULL,
  user_type TEXT,
  login_time TEXT,
  last_activity TEXT,
  logout_time TEXT,
  status TEXT DEFAULT 'Offline',
  socket_id TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- GST Credentials
CREATE TABLE IF NOT EXISTS gst_credentials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_owner_id INTEGER NOT NULL,
  connected_ca_id INTEGER,
  gst_username TEXT,
  encrypted_password TEXT,
  shared_status TEXT DEFAULT 'Not Shared',
  shared_date TEXT,
  revoked_date TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(business_owner_id) REFERENCES users(id)
);

-- CA Tasks (Single Source of Truth for Compliance Tasks)
CREATE TABLE IF NOT EXISTS ca_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ca_user_id INTEGER,
  business_owner_id INTEGER,
  advisor_id INTEGER,
  client_id INTEGER,
  client_name TEXT,
  client_email TEXT,
  advisor_email TEXT,
  title TEXT NOT NULL,
  description TEXT,
  task_description TEXT,
  due_date TEXT,
  priority TEXT DEFAULT 'Medium',
  status TEXT DEFAULT 'Pending',
  ask_for_document INTEGER DEFAULT 0,
  attached_file TEXT,
  phase TEXT,
  created_at TEXT,
  updated_at TEXT
);

DROP VIEW IF EXISTS compliance_tasks;
DROP TABLE IF EXISTS compliance_tasks;
CREATE VIEW IF NOT EXISTS compliance_tasks AS SELECT * FROM ca_tasks;

-- CA Audit Sessions
CREATE TABLE IF NOT EXISTS ca_audit_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT UNIQUE,
  ca_user_id INTEGER NOT NULL,
  client_id INTEGER,
  business_owner_id INTEGER,
  start_time TEXT,
  stop_time TEXT,
  end_time TEXT,
  duration_seconds INTEGER,
  audit_date TEXT,
  audit_description TEXT,
  hourly_rate REAL DEFAULT 500,
  professional_fee REAL DEFAULT 0,
  gst_amount REAL DEFAULT 0,
  grand_total REAL DEFAULT 0,
  invoice_number TEXT,
  payment_status TEXT DEFAULT 'Unpaid',
  status TEXT DEFAULT 'Completed',
  created_at TEXT
);
DROP VIEW IF EXISTS audit_sessions;
DROP TABLE IF EXISTS audit_sessions;
CREATE VIEW IF NOT EXISTS audit_sessions AS SELECT * FROM ca_audit_sessions;

-- Professional Invoices
CREATE TABLE IF NOT EXISTS ca_professional_invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_number TEXT UNIQUE NOT NULL,
  ca_user_id INTEGER NOT NULL,
  business_owner_id INTEGER NOT NULL,
  client_id INTEGER,
  audit_session_id INTEGER,
  audit_description TEXT,
  start_time TEXT,
  end_time TEXT,
  hourly_rate REAL DEFAULT 500,
  duration_text TEXT,
  amount REAL DEFAULT 0,
  gst_amount REAL DEFAULT 0,
  total_amount REAL DEFAULT 0,
  status TEXT DEFAULT 'Unpaid',
  invoice_date TEXT,
  pdf_path TEXT,
  created_at TEXT
);

-- Invoice Items
CREATE TABLE IF NOT EXISTS invoice_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL,
  description TEXT,
  quantity INTEGER DEFAULT 1,
  rate REAL DEFAULT 0,
  amount REAL DEFAULT 0
);

-- CA Payments
CREATE TABLE IF NOT EXISTS ca_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id TEXT UNIQUE,
  invoice_id INTEGER NOT NULL,
  ca_user_id INTEGER,
  user_id INTEGER NOT NULL,
  amount REAL DEFAULT 0,
  payment_method TEXT,
  transaction_id TEXT UNIQUE,
  status TEXT DEFAULT 'Success',
  paid_at TEXT,
  created_at TEXT
);

-- Payment History View
DROP VIEW IF EXISTS payment_history;
CREATE VIEW IF NOT EXISTS payment_history AS 
SELECT 
  p.id,
  p.payment_id,
  p.invoice_id,
  i.invoice_number,
  i.invoice_date,
  p.paid_at as paid_date,
  s.duration_seconds,
  s.audit_description,
  s.start_time,
  s.end_time,
  s.hourly_rate,
  p.amount,
  p.payment_method,
  p.status,
  p.created_at
FROM ca_payments p
LEFT JOIN ca_professional_invoices i ON p.invoice_id = i.id
LEFT JOIN ca_audit_sessions s ON i.audit_session_id = s.id;

-- Direct Chat Messages Table
CREATE TABLE IF NOT EXISTS ca_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_id INTEGER NOT NULL,
  receiver_id INTEGER NOT NULL,
  message TEXT NOT NULL,
  is_read INTEGER DEFAULT 0,
  created_at TEXT NOT NULL
);

-- Phase 3: Vendors Table
CREATE TABLE IF NOT EXISTS vendors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  gstin TEXT,
  pan TEXT,
  email TEXT,
  phone TEXT,
  address TEXT,
  bank_details TEXT,
  opening_balance REAL DEFAULT 0,
  status TEXT DEFAULT 'Active',
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Phase 3: Bank Accounts Table
CREATE TABLE IF NOT EXISTS bank_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  bank_name TEXT NOT NULL,
  account_holder TEXT NOT NULL,
  account_number TEXT NOT NULL,
  ifsc TEXT,
  branch TEXT,
  upi_id TEXT,
  opening_balance REAL DEFAULT 0,
  current_balance REAL DEFAULT 0,
  status TEXT DEFAULT 'Active',
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Phase 3: Documents Management Table
CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_owner_id INTEGER NOT NULL,
  ca_id INTEGER,
  task_id INTEGER,
  name TEXT NOT NULL,
  category TEXT DEFAULT 'General',
  version INTEGER DEFAULT 1,
  file_path TEXT NOT NULL,
  uploaded_by INTEGER NOT NULL,
  uploaded_date TEXT,
  status TEXT DEFAULT 'Uploaded',
  remarks TEXT,
  created_at TEXT,
  updated_at TEXT
);

-- Customers View over business_customers
DROP VIEW IF EXISTS customers;
CREATE VIEW IF NOT EXISTS customers AS SELECT * FROM business_customers;

-- Finance Reports
CREATE TABLE IF NOT EXISTS finance_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  report_name TEXT,
  report_type TEXT, -- Monthly | Annual | Tax | etc.
  file_url TEXT,
  period TEXT,
  created_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Accounts
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  type TEXT,
  balance REAL DEFAULT 0,
  currency TEXT DEFAULT 'INR',
  color TEXT,
  icon TEXT,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Transactions: type restricted to income / expense / transfer
CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  account_id INTEGER,
  type TEXT CHECK(type IN ('income','expense','transfer')),
  amount REAL NOT NULL,
  category TEXT,
  description TEXT,
  date TEXT,
  created_at TEXT,
  updated_at TEXT,
  name TEXT,
  time TEXT,
  schedule TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Income
CREATE TABLE IF NOT EXISTS income (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  account_id INTEGER,
  source TEXT,
  amount REAL NOT NULL,
  frequency TEXT DEFAULT 'one-time',
  category TEXT,
  date TEXT,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Expenses
CREATE TABLE IF NOT EXISTS expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  account_id INTEGER,
  category TEXT,
  amount REAL NOT NULL,
  description TEXT,
  date TEXT,
  is_recurring INTEGER DEFAULT 0,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Budgets
CREATE TABLE IF NOT EXISTS budgets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  category TEXT,
  amount_limit REAL,
  amount_spent REAL DEFAULT 0,
  period TEXT DEFAULT 'monthly',
  start_date TEXT,
  end_date TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Savings
CREATE TABLE IF NOT EXISTS savings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  target_amount REAL,
  current_amount REAL DEFAULT 0,
  deadline TEXT,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Investments
CREATE TABLE IF NOT EXISTS investments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  type TEXT,
  amount_invested REAL,
  current_value REAL,
  purchase_date TEXT,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Debts (creditor = person/institution owed to)
CREATE TABLE IF NOT EXISTS debts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  creditor TEXT NOT NULL,
  creditor_name TEXT,
  amount REAL NOT NULL,
  amount_paid REAL DEFAULT 0,
  due_date TEXT,
  interest_rate REAL,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Planned Payments
CREATE TABLE IF NOT EXISTS planned_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  account_id INTEGER,
  name TEXT NOT NULL,
  description TEXT,
  amount REAL,
  due_date TEXT,
  frequency TEXT,
  category TEXT,
  status TEXT DEFAULT 'pending',
  type TEXT,
  person_id INTEGER,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Stock / Books Inventory
CREATE TABLE IF NOT EXISTS stock (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  sub_name TEXT,
  sku TEXT,
  quantity REAL DEFAULT 0,
  unit TEXT,
  unit_price REAL,
  category TEXT,
  location TEXT,
  notes TEXT,
  low_stock_threshold INTEGER DEFAULT 5,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Stock Transactions
CREATE TABLE IF NOT EXISTS stock_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stock_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  type TEXT CHECK(type IN ('in','out')),
  quantity REAL NOT NULL,
  date TEXT,
  created_at TEXT,
  FOREIGN KEY(stock_id) REFERENCES stock(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Financial Plans
CREATE TABLE IF NOT EXISTS financial_plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  start_date TEXT,
  end_date TEXT,
  status TEXT DEFAULT 'draft',
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Plan Budgets
CREATE TABLE IF NOT EXISTS plan_budgets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  category TEXT,
  allocated_amount REAL,
  spent_amount REAL DEFAULT 0,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(plan_id) REFERENCES financial_plans(id)
);

-- Plan Income
CREATE TABLE IF NOT EXISTS plan_income (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  category TEXT,
  source TEXT,
  expected_amount REAL,
  actual_amount REAL,
  date TEXT,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(plan_id) REFERENCES financial_plans(id)
);

-- Plan Expenses
CREATE TABLE IF NOT EXISTS plan_expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  category TEXT,
  description TEXT,
  expected_amount REAL,
  actual_amount REAL,
  date TEXT,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(plan_id) REFERENCES financial_plans(id)
);

-- Plan Goals (uses 'title' as the name column, 'name' as alias column — both supported via route)
CREATE TABLE IF NOT EXISTS plan_goals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  name TEXT,
  description TEXT,
  target_amount REAL,
  current_amount REAL DEFAULT 0,
  deadline TEXT,
  status TEXT DEFAULT 'in_progress',
  notes TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(plan_id) REFERENCES financial_plans(id)
);

-- Plan Reminders
CREATE TABLE IF NOT EXISTS plan_reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  message TEXT,
  due_date TEXT,
  remind_at TEXT,
  status TEXT DEFAULT 'pending',
  is_sent INTEGER DEFAULT 0,
  type TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(plan_id) REFERENCES financial_plans(id)
);

-- People
CREATE TABLE IF NOT EXISTS people (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  role_type TEXT,
  relationship TEXT,
  phone TEXT,
  email TEXT,
  company TEXT,
  contact_info TEXT,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- People Transactions
CREATE TABLE IF NOT EXISTS people_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  type TEXT CHECK(type IN ('lent','borrowed','settled')),
  amount REAL,
  description TEXT,
  category TEXT,
  date TEXT,
  status TEXT DEFAULT 'pending',
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(person_id) REFERENCES people(id)
);

-- People Reminders
CREATE TABLE IF NOT EXISTS people_reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  title TEXT,
  message TEXT,
  amount REAL,
  due_date TEXT,
  remind_at TEXT,
  is_sent INTEGER DEFAULT 0,
  status TEXT DEFAULT 'pending',
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(person_id) REFERENCES people(id)
);

-- People Records
CREATE TABLE IF NOT EXISTS people_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  title TEXT,
  type TEXT,
  description TEXT,
  content TEXT,
  date TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(person_id) REFERENCES people(id)
);

-- Contacts (no 'group' column — uses 'type' for categorisation)
CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  type TEXT DEFAULT 'other',
  phone TEXT,
  email TEXT,
  company TEXT,
  address TEXT,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Segregation Rules
CREATE TABLE IF NOT EXISTS segregation (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT,
  rule_type TEXT,
  category TEXT,
  label TEXT,
  description TEXT,
  allocated_percentage REAL,
  allocated_amount REAL,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Segregation Allocations (child rows for each rule)
CREATE TABLE IF NOT EXISTS segregation_allocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  label TEXT,
  percentage REAL,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(rule_id) REFERENCES segregation(id)
);

-- Split Expenses
CREATE TABLE IF NOT EXISTS split_expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  total_amount REAL,
  date TEXT,
  split_type TEXT,
  paid_by TEXT,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Split Participants
CREATE TABLE IF NOT EXISTS split_participants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  split_expense_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  share_amount REAL,
  is_settled INTEGER DEFAULT 0,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(split_expense_id) REFERENCES split_expenses(id)
);

-- Split Tickets
CREATE TABLE IF NOT EXISTS split_tickets (
  id VARCHAR(255) PRIMARY KEY,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  currency TEXT,
  currency_symbol TEXT,
  description TEXT,
  participants TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Split Ticket Expenses
CREATE TABLE IF NOT EXISTS split_ticket_expenses (
  id VARCHAR(255) PRIMARY KEY,
  split_ticket_id VARCHAR(255) NOT NULL,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  amount REAL,
  paid_by TEXT,
  date TEXT,
  attachment TEXT,
  split_type TEXT,
  shares TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(split_ticket_id) REFERENCES split_tickets(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Public Posts
CREATE TABLE IF NOT EXISTS public_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  content TEXT NOT NULL,
  type TEXT DEFAULT 'update',
  likes INTEGER DEFAULT 0,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Refresh Tokens
CREATE TABLE IF NOT EXISTS refresh_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  token TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Goal Wallets (Personal Purpose Wallet)
CREATE TABLE IF NOT EXISTS goal_wallets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  target_amount REAL NOT NULL,
  current_amount REAL DEFAULT 0,
  status TEXT DEFAULT 'active', -- active | completed
  person_id INTEGER, -- Optional link to a person
  target_date TEXT,
  duration_months INTEGER,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id),
  FOREIGN KEY(person_id) REFERENCES people(id)
);

-- Wallet Transactions (History of money added)
CREATE TABLE IF NOT EXISTS wallet_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wallet_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  amount REAL NOT NULL,
  type TEXT DEFAULT 'credit',
  created_at TEXT,
  FOREIGN KEY(wallet_id) REFERENCES goal_wallets(id),
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Meetups Table
CREATE TABLE IF NOT EXISTS meetups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  type TEXT DEFAULT 'Offline',
  date TEXT,
  time TEXT,
  location TEXT,
  price TEXT DEFAULT 'Free',
  description TEXT,
  category TEXT DEFAULT 'General',
  image_url TEXT,
  icon TEXT DEFAULT 'Users',
  gradient TEXT DEFAULT 'linear-gradient(135deg, #1B6B3A 0%, #22C55E 100%)',
  attendees INTEGER DEFAULT 1,
  max_seats INTEGER DEFAULT 100,
  created_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Meetup Registrations (Tracks seat bookings to prevent dupes)
CREATE TABLE IF NOT EXISTS meetup_registrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  meetup_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  created_at TEXT,
  UNIQUE(meetup_id, user_id),
  FOREIGN KEY(meetup_id) REFERENCES meetups(id),
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Inventory
CREATE TABLE IF NOT EXISTS inventory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  sku TEXT,
  category TEXT,
  quantity INTEGER DEFAULT 0,
  price REAL DEFAULT 0,
  supplier TEXT,
  status TEXT DEFAULT 'In Stock',
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Business Invoices
CREATE TABLE IF NOT EXISTS business_invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  invoice_number TEXT NOT NULL,
  client_name TEXT NOT NULL,
  client_email TEXT,
  client_gstin TEXT,
  billing_address TEXT,
  shipping_address TEXT,
  amount REAL DEFAULT 0,
  tax_amount REAL DEFAULT 0,
  total_amount REAL DEFAULT 0,
  paid_amount REAL DEFAULT 0,
  due_amount REAL DEFAULT 0,
  bank_account_id TEXT,
  discount_amount REAL DEFAULT 0,
  round_off REAL DEFAULT 0,
  status TEXT DEFAULT 'Draft',
  due_date TEXT,
  payment_mode TEXT,
  invoice_type TEXT,
  tax_type TEXT,
  sendToCustomerHistory INTEGER DEFAULT 1,
  sendPurchaseHistoryToCustomer INTEGER DEFAULT 1,
  items TEXT, -- JSON string
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Business Customers
CREATE TABLE IF NOT EXISTS business_customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  company TEXT,
  status TEXT DEFAULT 'lead',
  notes TEXT,
  city TEXT,
  outstanding_balance REAL DEFAULT 0,
  total_spent REAL DEFAULT 0,
  loyalty_points INTEGER DEFAULT 0,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Customer Connections (CLIKS Business <-> CLIKS Website Connection Requests)
CREATE TABLE IF NOT EXISTS customer_connections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_id INTEGER NOT NULL,
  business_customer_id INTEGER NOT NULL,
  website_user_id INTEGER,
  customer_email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  requested_at TEXT,
  responded_at TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(business_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY(business_customer_id) REFERENCES business_customers(id) ON DELETE CASCADE,
  FOREIGN KEY(website_user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- Customer Addresses
CREATE TABLE IF NOT EXISTS customer_addresses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  address_line1 TEXT,
  address_line2 TEXT,
  city TEXT,
  state TEXT,
  postal_code TEXT,
  country TEXT,
  created_at TEXT,
  FOREIGN KEY(customer_id) REFERENCES business_customers(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Customer Notes
CREATE TABLE IF NOT EXISTS customer_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  note TEXT NOT NULL,
  created_at TEXT,
  FOREIGN KEY(customer_id) REFERENCES business_customers(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Customer Payments
CREATE TABLE IF NOT EXISTS customer_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  amount REAL DEFAULT 0,
  payment_method TEXT,
  reference_number TEXT,
  created_at TEXT,
  FOREIGN KEY(customer_id) REFERENCES business_customers(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Customer Ledger
CREATE TABLE IF NOT EXISTS customer_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  description TEXT,
  amount REAL DEFAULT 0,
  type TEXT, -- debit (invoice/charge), credit (payment)
  created_at TEXT,
  FOREIGN KEY(customer_id) REFERENCES business_customers(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Customer Documents
CREATE TABLE IF NOT EXISTS customer_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  file_name TEXT NOT NULL,
  file_url TEXT,
  file_size TEXT,
  created_at TEXT,
  FOREIGN KEY(customer_id) REFERENCES business_customers(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Business Employees
CREATE TABLE IF NOT EXISTS business_employees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  role TEXT,
  email TEXT,
  phone TEXT,
  salary REAL DEFAULT 0,
  status TEXT DEFAULT 'active',
  hire_date TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Business Plans
CREATE TABLE IF NOT EXISTS business_plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  start_date TEXT,
  end_date TEXT,
  total_budget REAL DEFAULT 0,
  status TEXT DEFAULT 'Draft',
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Business Plan Items
CREATE TABLE IF NOT EXISTS business_plan_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id INTEGER NOT NULL,
  type TEXT, -- revenue, expense, capex
  category TEXT,
  description TEXT,
  amount REAL DEFAULT 0,
  date TEXT,
  created_at TEXT,
  FOREIGN KEY(plan_id) REFERENCES business_plans(id) ON DELETE CASCADE
);

-- Employees Table
CREATE TABLE IF NOT EXISTS employees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  role TEXT,
  email TEXT,
  phone TEXT,
  salary REAL DEFAULT 0,
  status TEXT DEFAULT 'active',
  hire_date TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Manufacturing BOM (Bill of Materials)
CREATE TABLE IF NOT EXISTS manufacturing_boms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  items TEXT, -- JSON string of components
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Manufacturing Orders
CREATE TABLE IF NOT EXISTS manufacturing_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  bom_id INTEGER,
  product_name TEXT NOT NULL,
  quantity INTEGER DEFAULT 1,
  status TEXT DEFAULT 'Pending', -- Pending | In Progress | Completed
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Payroll Table
CREATE TABLE IF NOT EXISTS payroll (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  employee_id INTEGER NOT NULL,
  amount REAL NOT NULL,
  month TEXT,
  status TEXT DEFAULT 'Pending', -- Pending | Processed
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id),
  FOREIGN KEY(employee_id) REFERENCES employees(id)
);

-- Attendance Table
CREATE TABLE IF NOT EXISTS attendance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  employee_id INTEGER,
  date TEXT,
  check_in TEXT,
  check_out TEXT,
  status TEXT DEFAULT 'Present',
  created_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- GST Invoices
CREATE TABLE IF NOT EXISTS gst_invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  invoice_number TEXT,
  client_name TEXT,
  amount REAL DEFAULT 0,
  gst_amount REAL DEFAULT 0,
  eway_bill_number TEXT,
  invoice_type TEXT,
  place_of_supply TEXT,
  taxable_value REAL DEFAULT 0,
  gst_percentage REAL DEFAULT 0,
  cgst_amount REAL DEFAULT 0,
  sgst_amount REAL DEFAULT 0,
  igst_amount REAL DEFAULT 0,
  total_tax REAL DEFAULT 0,
  reverse_charge TEXT,
  irn_number TEXT,
  qr_status TEXT,
  vendor_gstin TEXT,
  vendor_name TEXT,
  eligible_itc REAL DEFAULT 0,
  invoice_match_status TEXT,
  mismatch_reason TEXT,
  reconciliation_date TEXT,
  transporter_name TEXT,
  vehicle_number TEXT,
  transport_distance INTEGER DEFAULT 0,
  dispatch_location TEXT,
  delivery_location TEXT,
  status TEXT DEFAULT 'Active',
  reference_invoice TEXT,
  is_eway_bill TEXT DEFAULT 'false',
  is_reconciliation TEXT DEFAULT 'false',
  transport_mode TEXT,
  transporter_gstin TEXT,
  items TEXT,
  goods_product_name TEXT,
  goods_hsn_code TEXT,
  goods_quantity REAL,
  goods_unit TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Business Payments Table
CREATE TABLE IF NOT EXISTS business_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  type TEXT, -- receive, pay
  supplier_id INTEGER,
  amount REAL DEFAULT 0,
  status TEXT DEFAULT 'Completed',
  created_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Calculator History
CREATE TABLE IF NOT EXISTS calculator_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  tape TEXT NOT NULL,
  total REAL NOT NULL,
  timestamp TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Warehouses
CREATE TABLE IF NOT EXISTS warehouses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  location TEXT,
  code TEXT,
  type TEXT,
  status TEXT DEFAULT 'active',
  address TEXT,
  city TEXT,
  state TEXT,
  pincode TEXT,
  contact_person TEXT,
  phone_number TEXT,
  email TEXT,
  capacity_utilization TEXT DEFAULT '0%',
  created_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Warehouse Transfers
CREATE TABLE IF NOT EXISTS warehouse_transfers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  from_warehouse_id INTEGER,
  to_warehouse_id INTEGER,
  stock_id INTEGER,
  quantity REAL DEFAULT 0,
  created_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Product Returns
CREATE TABLE IF NOT EXISTS product_returns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  product_name TEXT NOT NULL,
  amount REAL DEFAULT 0,
  status TEXT DEFAULT 'Pending', -- Pending | Approved | Refunded
  created_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Suppliers Table
CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  outstanding_balance REAL DEFAULT 0,
  created_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Supplier Ledger
CREATE TABLE IF NOT EXISTS supplier_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  description TEXT,
  amount REAL DEFAULT 0,
  type TEXT, -- debit, credit
  created_at TEXT,
  FOREIGN KEY(supplier_id) REFERENCES suppliers(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Business Orders
CREATE TABLE IF NOT EXISTS business_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  customer_id INTEGER,
  order_number TEXT NOT NULL UNIQUE,
  customer TEXT NOT NULL,
  customer_phone TEXT,
  customer_gstin TEXT,
  billing_address TEXT,
  shipping_address TEXT,
  date TEXT,
  delivery_date TEXT,
  status TEXT DEFAULT 'Draft',
  advance_amount REAL DEFAULT 0,
  shipping_charge REAL DEFAULT 0,
  subtotal REAL DEFAULT 0,
  total_discount REAL DEFAULT 0,
  total_tax REAL DEFAULT 0,
  grand_total REAL DEFAULT 0,
  pending_amount REAL DEFAULT 0,
  shipping_method TEXT,
  tracking_number TEXT,
  dispatch_date TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Business Order Items
CREATE TABLE IF NOT EXISTS business_order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  sku TEXT,
  hsn TEXT,
  quantity INTEGER DEFAULT 0,
  price REAL DEFAULT 0,
  discount REAL DEFAULT 0,
  gst INTEGER DEFAULT 0,
  total REAL DEFAULT 0,
  FOREIGN KEY(order_id) REFERENCES business_orders(id) ON DELETE CASCADE
);

-- Business Order Notes
CREATE TABLE IF NOT EXISTS business_order_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  title TEXT,
  content TEXT,
  created_at TEXT,
  FOREIGN KEY(order_id) REFERENCES business_orders(id) ON DELETE CASCADE
);

-- Business Order Documents
CREATE TABLE IF NOT EXISTS business_order_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  name TEXT,
  file_path TEXT,
  created_at TEXT,
  FOREIGN KEY(order_id) REFERENCES business_orders(id) ON DELETE CASCADE
);

-- Business Invoice Payments
CREATE TABLE IF NOT EXISTS business_invoice_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL,
  amount REAL DEFAULT 0,
  payment_method TEXT,
  payment_date TEXT,
  reference_number TEXT,
  notes TEXT,
  FOREIGN KEY(invoice_id) REFERENCES business_invoices(id) ON DELETE CASCADE
);

-- Business Invoice Returns
CREATE TABLE IF NOT EXISTS business_invoice_returns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL,
  reason TEXT,
  amount REAL DEFAULT 0,
  return_date TEXT,
  FOREIGN KEY(invoice_id) REFERENCES business_invoices(id) ON DELETE CASCADE
);

-- Business Invoice Notes
CREATE TABLE IF NOT EXISTS business_invoice_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL,
  title TEXT,
  content TEXT,
  created_at TEXT,
  FOREIGN KEY(invoice_id) REFERENCES business_invoices(id) ON DELETE CASCADE
);

-- Business Invoice Documents
CREATE TABLE IF NOT EXISTS business_invoice_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL,
  name TEXT,
  file_path TEXT,
  created_at TEXT,
  FOREIGN KEY(invoice_id) REFERENCES business_invoices(id) ON DELETE CASCADE
);

-- Business Returns
CREATE TABLE IF NOT EXISTS business_returns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  return_number TEXT NOT NULL,
  return_type TEXT NOT NULL, -- sales, purchase
  return_date TEXT NOT NULL,
  status TEXT DEFAULT 'Pending', -- Pending, Completed
  invoice_id TEXT,
  purchase_id TEXT,
  customer_name TEXT,
  supplier_name TEXT,
  refund_amount REAL DEFAULT 0,
  adjustment_amount REAL DEFAULT 0,
  tax_adjustment REAL DEFAULT 0,
  refund_mode TEXT,
  refund_status TEXT DEFAULT 'pending',
  refund_date TEXT,
  refund_reference TEXT,
  reason_code TEXT,
  inspection_status TEXT DEFAULT 'Pending Check',
  warehouse_id TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Business Return Items
CREATE TABLE IF NOT EXISTS business_return_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  return_id INTEGER NOT NULL,
  product_id TEXT,
  product_name TEXT NOT NULL,
  batch_number TEXT,
  serial_number TEXT,
  return_quantity INTEGER DEFAULT 1,
  replacement_quantity INTEGER DEFAULT 0,
  price REAL DEFAULT 0,
  gst_percentage REAL DEFAULT 18,
  tax_amount REAL DEFAULT 0,
  total REAL DEFAULT 0,
  FOREIGN KEY(return_id) REFERENCES business_returns(id) ON DELETE CASCADE
);

-- Business Return Notes
CREATE TABLE IF NOT EXISTS business_return_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  return_id INTEGER NOT NULL,
  title TEXT,
  content TEXT,
  created_at TEXT,
  FOREIGN KEY(return_id) REFERENCES business_returns(id) ON DELETE CASCADE
);

-- Business Return Documents
CREATE TABLE IF NOT EXISTS business_return_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  return_id INTEGER NOT NULL,
  name TEXT,
  file_path TEXT,
  created_at TEXT,
  FOREIGN KEY(return_id) REFERENCES business_returns(id) ON DELETE CASCADE
);

-- Business Purchases
CREATE TABLE IF NOT EXISTS business_purchases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  purchase_number TEXT NOT NULL,
  purchase_type TEXT DEFAULT 'GST',
  purchase_date TEXT NOT NULL,
  due_date TEXT NOT NULL,
  doc_type TEXT DEFAULT 'PO',
  status TEXT DEFAULT 'Approved',
  supplier_name TEXT NOT NULL,
  supplier_gstin TEXT,
  billing_address TEXT,
  contact_number TEXT,
  warehouse_id TEXT DEFAULT 'Main Godown',
  purchase_by TEXT,
  payment_status TEXT DEFAULT 'pending',
  payment_mode TEXT DEFAULT 'Cash',
  bank_account_id TEXT,
  paid_amount REAL DEFAULT 0,
  advance_amount REAL DEFAULT 0,
  shipping_charge REAL DEFAULT 0,
  round_off REAL DEFAULT 0,
  place_of_supply TEXT DEFAULT 'Maharashtra',
  return_reason TEXT,
  subtotal REAL DEFAULT 0,
  total_discount REAL DEFAULT 0,
  total_tax REAL DEFAULT 0,
  grand_total REAL DEFAULT 0,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Business Purchase Items
CREATE TABLE IF NOT EXISTS business_purchase_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  purchase_id INTEGER NOT NULL,
  product_name TEXT NOT NULL,
  sku TEXT,
  batch_number TEXT,
  expiry_date TEXT,
  quantity REAL DEFAULT 1,
  received_quantity REAL DEFAULT 0,
  free_quantity REAL DEFAULT 0,
  primary_unit TEXT DEFAULT 'pcs',
  purchase_price REAL DEFAULT 0,
  discount REAL DEFAULT 0,
  gst_percentage REAL DEFAULT 18,
  tax_amount REAL DEFAULT 0,
  total REAL DEFAULT 0,
  FOREIGN KEY(purchase_id) REFERENCES business_purchases(id) ON DELETE CASCADE
);

-- Business Purchase Notes
CREATE TABLE IF NOT EXISTS business_purchase_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  purchase_id INTEGER NOT NULL,
  title TEXT,
  content TEXT,
  created_at TEXT,
  FOREIGN KEY(purchase_id) REFERENCES business_purchases(id) ON DELETE CASCADE
);

-- Business Purchase Documents
CREATE TABLE IF NOT EXISTS business_purchase_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  purchase_id INTEGER NOT NULL,
  name TEXT,
  file_path TEXT,
  FOREIGN KEY(purchase_id) REFERENCES business_purchases(id) ON DELETE CASCADE
);

-- Business Suppliers
CREATE TABLE IF NOT EXISTS business_suppliers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  company TEXT,
  gstin TEXT,
  status TEXT DEFAULT 'active',
  city TEXT,
  outstanding_balance REAL DEFAULT 0,
  total_purchased REAL DEFAULT 0,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Supplier Addresses
CREATE TABLE IF NOT EXISTS supplier_addresses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  address_line1 TEXT,
  address_line2 TEXT,
  city TEXT,
  state TEXT,
  postal_code TEXT,
  country TEXT,
  created_at TEXT,
  FOREIGN KEY(supplier_id) REFERENCES business_suppliers(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Supplier Contacts
CREATE TABLE IF NOT EXISTS supplier_contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  contact_name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  designation TEXT,
  created_at TEXT,
  FOREIGN KEY(supplier_id) REFERENCES business_suppliers(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Supplier Notes
CREATE TABLE IF NOT EXISTS supplier_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  note TEXT NOT NULL,
  created_at TEXT,
  FOREIGN KEY(supplier_id) REFERENCES business_suppliers(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Supplier Payments
CREATE TABLE IF NOT EXISTS supplier_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  amount REAL DEFAULT 0,
  payment_method TEXT,
  reference_number TEXT,
  created_at TEXT,
  FOREIGN KEY(supplier_id) REFERENCES business_suppliers(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Supplier Documents
CREATE TABLE IF NOT EXISTS supplier_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  file_name TEXT NOT NULL,
  file_url TEXT,
  file_size TEXT,
  created_at TEXT,
  FOREIGN KEY(supplier_id) REFERENCES business_suppliers(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Supplier Ledger
CREATE TABLE IF NOT EXISTS supplier_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  description TEXT,
  amount REAL DEFAULT 0,
  type TEXT,
  created_at TEXT,
  FOREIGN KEY(supplier_id) REFERENCES business_suppliers(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Business Products
CREATE TABLE IF NOT EXISTS business_products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  sku TEXT,
  category TEXT,
  status TEXT DEFAULT 'active',
  stock_status TEXT DEFAULT 'In Stock',
  quantity REAL DEFAULT 0,
  low_stock_threshold REAL DEFAULT 5,
  purchase_price REAL DEFAULT 0,
  selling_price REAL DEFAULT 0,
  barcode TEXT,
  serial_number TEXT,
  batch_number TEXT,
  expiry_date TEXT,
  tax_percentage REAL DEFAULT 18,
  warehouse_id TEXT DEFAULT 'Main Godown',
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Product Images
CREATE TABLE IF NOT EXISTS product_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  image_url TEXT NOT NULL,
  created_at TEXT,
  FOREIGN KEY(product_id) REFERENCES business_products(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Product Documents
CREATE TABLE IF NOT EXISTS product_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  file_name TEXT NOT NULL,
  file_url TEXT,
  created_at TEXT,
  FOREIGN KEY(product_id) REFERENCES business_products(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Product Stock History
CREATE TABLE IF NOT EXISTS product_stock_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  quantity_changed REAL DEFAULT 0,
  type TEXT,
  description TEXT,
  created_at TEXT,
  FOREIGN KEY(product_id) REFERENCES business_products(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Product Notes
CREATE TABLE IF NOT EXISTS product_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  note TEXT NOT NULL,
  created_at TEXT,
  FOREIGN KEY(product_id) REFERENCES business_products(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Product Categories
CREATE TABLE IF NOT EXISTS product_categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  category_name TEXT NOT NULL,
  created_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Platform Global Settings Override Engine
CREATE TABLE IF NOT EXISTS platform_config (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT UNIQUE NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT
);

-- Multi-Tenant Broadcast Announcement Engine
CREATE TABLE IF NOT EXISTS platform_announcements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  banner_type TEXT DEFAULT 'INFO', -- INFO | WARNING | CRITICAL
  is_active INTEGER DEFAULT 1,
  created_at TEXT
);

-- Immutable Core Infrastructure Audit Logging Engine
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action_type TEXT NOT NULL,
  message TEXT NOT NULL,
  actor TEXT DEFAULT 'System',
  severity TEXT DEFAULT 'INFO',
  created_at TEXT
);

-- Global Platform Administration Registry
CREATE TABLE IF NOT EXISTS platform_admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT
);

-- Multi-Agent Enterprise Sales Pipeline Management
CREATE TABLE IF NOT EXISTS sales_agents (

  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  commission_rate REAL DEFAULT 0.0,
  is_active INTEGER DEFAULT 1,
  created_at TEXT
);

-- Distributed Customer Leads Distribution Grid
CREATE TABLE IF NOT EXISTS sales_leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id INTEGER,
  business_name TEXT NOT NULL,
  contact_name TEXT,
  email TEXT,
  phone TEXT,
  status TEXT DEFAULT 'NEW',
  estimated_value REAL DEFAULT 0.0,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT
);

-- Venture Pitches Hub
CREATE TABLE IF NOT EXISTS venture_pitches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  business_name TEXT NOT NULL,
  industry TEXT,
  funding_target REAL NOT NULL,
  raised_amount REAL DEFAULT 0,
  equity_offered REAL,
  headline TEXT NOT NULL,
  pitch_deck_url TEXT,
  use_of_funds TEXT,
  is_verified INTEGER DEFAULT 0,
  listing_status TEXT DEFAULT 'DRAFT',
  payment_reference TEXT,
  founder_phone TEXT,
  founder_email TEXT,
  created_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Founder Pitches (Central Database)
CREATE TABLE IF NOT EXISTS founder_pitches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT,
  founder_name TEXT NOT NULL,
  founder_email TEXT NOT NULL,
  venture_name TEXT NOT NULL,
  sector TEXT NOT NULL,
  headline_pitch TEXT NOT NULL,
  description TEXT NOT NULL,
  pitch_deck_url TEXT,
  review_status TEXT DEFAULT 'Published',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- Global Customer Support Agent Registry
CREATE TABLE IF NOT EXISTS support_agents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  is_active INTEGER DEFAULT 1,
  created_at TEXT
);

-- Customer Support Tickets Tracking Grid
CREATE TABLE IF NOT EXISTS support_tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  subject TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT DEFAULT 'OPEN',
  priority TEXT DEFAULT 'MEDIUM',
  agent_id INTEGER,
  admin_note TEXT,
  resolution_notes TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);
-- Business Wallets (Prepaid Stored Value)
CREATE TABLE IF NOT EXISTS business_wallets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE,
  balance REAL DEFAULT 0,
  reward_points INTEGER DEFAULT 0,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

-- Business Wallet Transactions
CREATE TABLE IF NOT EXISTS business_wallet_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wallet_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  amount REAL NOT NULL,
  description TEXT,
  transaction_ref TEXT,
  created_at TEXT,
  FOREIGN KEY(wallet_id) REFERENCES business_wallets(id)
);

-- Money Trackers
CREATE TABLE IF NOT EXISTS money_trackers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  category TEXT NOT NULL,
  name TEXT NOT NULL,
  place TEXT,
  date TEXT,
  budget REAL DEFAULT 0,
  details TEXT,
  expenses TEXT,
  locations TEXT,
  photos TEXT,
  timeline TEXT,
  memories TEXT,
  route_map TEXT,
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);
  `;

  if (dbType === 'postgres') {
    sql = sql.replace(/INTEGER PRIMARY KEY AUTOINCREMENT/g, 'SERIAL PRIMARY KEY');
    sql = sql.replace(/REAL/g, 'NUMERIC');

    try {
      const statements = sql.split(';').map(s => s.trim()).filter(s => s.length > 0);
      for (const stmt of statements) {
        try {
          await db.pool.query(stmt);
        } catch (stmtErr) {
          if (!stmtErr.message.includes('already exists')) {
            console.warn('⚠️ Postgres migration statement warning:', stmtErr.message);
          }
        }
      }
    } catch (e) {
      console.warn('⚠️ Could not execute Postgres migration block:', e.message);
    }

    // Ensure columns are updated
    const pgAlters = [
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT DEFAULT \'user\';',
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS refresh_token TEXT;',
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS widgets TEXT;',
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS favorite_products TEXT;',
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS business_name TEXT;',
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS business_type TEXT;',
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS industry TEXT;',
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS settings TEXT;',
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS is_online INTEGER DEFAULT 0;',
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_at TEXT;',
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS login_at TEXT;',
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS home_region TEXT;',
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS home_country TEXT;',
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS home_currency TEXT;',
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS home_language TEXT;',
      'ALTER TABLE stock ADD COLUMN IF NOT EXISTS sub_name TEXT;',
      'ALTER TABLE stock ADD COLUMN IF NOT EXISTS unit TEXT;',
      'ALTER TABLE stock ADD COLUMN IF NOT EXISTS low_stock_threshold INTEGER DEFAULT 5;',
      'ALTER TABLE people_records ADD COLUMN IF NOT EXISTS type TEXT;',
      'ALTER TABLE people_records ADD COLUMN IF NOT EXISTS description TEXT;',
      'ALTER TABLE people ADD COLUMN IF NOT EXISTS relationship TEXT;',
      'ALTER TABLE people ADD COLUMN IF NOT EXISTS phone TEXT;',
      'ALTER TABLE people ADD COLUMN IF NOT EXISTS email TEXT;',
      'ALTER TABLE people ADD COLUMN IF NOT EXISTS role_type VARCHAR(100);',
      'ALTER TABLE people ADD COLUMN IF NOT EXISTS company VARCHAR(255);',
      'ALTER TABLE people ADD COLUMN IF NOT EXISTS contact_info TEXT;',
      'ALTER TABLE people_records ADD COLUMN IF NOT EXISTS attachment_url TEXT;',
      'ALTER TABLE people_records ADD COLUMN IF NOT EXISTS file_type TEXT;',
      'ALTER TABLE plan_income ADD COLUMN IF NOT EXISTS category TEXT;',
      'ALTER TABLE plan_expenses ADD COLUMN IF NOT EXISTS description TEXT;',
      'ALTER TABLE meetups ADD COLUMN IF NOT EXISTS description TEXT;',
      'ALTER TABLE meetups ADD COLUMN IF NOT EXISTS category TEXT DEFAULT \'General\';',
      'ALTER TABLE meetups ADD COLUMN IF NOT EXISTS image_url TEXT;',
      'ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS code TEXT;',
      'ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS type TEXT;',
      'ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS status TEXT DEFAULT \'active\';',
      'ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS address TEXT;',
      'ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS city TEXT;',
      'ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS state TEXT;',
      'ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS pincode TEXT;',
      'ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS contact_person TEXT;',
      'ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS phone_number TEXT;',
      'ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS email TEXT;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS invoice_type TEXT;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS place_of_supply TEXT;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS taxable_value NUMERIC DEFAULT 0;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS gst_percentage NUMERIC DEFAULT 0;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS cgst_amount NUMERIC DEFAULT 0;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS sgst_amount NUMERIC DEFAULT 0;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS igst_amount NUMERIC DEFAULT 0;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS total_tax NUMERIC DEFAULT 0;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS reverse_charge TEXT;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS irn_number TEXT;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS qr_status TEXT;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS vendor_gstin TEXT;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS vendor_name TEXT;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS eligible_itc NUMERIC DEFAULT 0;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS invoice_match_status TEXT;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS mismatch_reason TEXT;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS reconciliation_date TEXT;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS transporter_name TEXT;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS vehicle_number TEXT;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS transport_distance INTEGER DEFAULT 0;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS dispatch_location TEXT;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS delivery_location TEXT;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS status TEXT DEFAULT \'Active\';',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS reference_invoice TEXT;',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS is_eway_bill TEXT DEFAULT \'false\';',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS is_reconciliation TEXT DEFAULT \'false\';',
      'ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS updated_at TEXT;',
      'ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS capacity_utilization TEXT DEFAULT \'0%\';',
      `CREATE TABLE IF NOT EXISTS inventory (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        name VARCHAR(255) NOT NULL,
        sku VARCHAR(100),
        category VARCHAR(100),
        quantity INTEGER DEFAULT 0,
        price NUMERIC DEFAULT 0,
        supplier VARCHAR(255),
        status VARCHAR(50) DEFAULT 'In Stock',
        created_at TEXT,
        updated_at TEXT,
        FOREIGN KEY(user_id) REFERENCES users(id)
      );`,
      `CREATE TABLE IF NOT EXISTS business_invoices (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        invoice_number VARCHAR(100) NOT NULL,
        client_name VARCHAR(255) NOT NULL,
        client_email VARCHAR(255),
        amount NUMERIC DEFAULT 0,
        status VARCHAR(50) DEFAULT 'Draft',
        due_date TEXT,
        items TEXT,
        created_at TEXT,
        updated_at TEXT,
        FOREIGN KEY(user_id) REFERENCES users(id)
      );`,
      `CREATE TABLE IF NOT EXISTS business_customers (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255),
        phone VARCHAR(50),
        company VARCHAR(255),
        status VARCHAR(50) DEFAULT 'lead',
        notes TEXT,
        total_spent NUMERIC DEFAULT 0,
        created_at TEXT,
        updated_at TEXT,
        FOREIGN KEY(user_id) REFERENCES users(id)
      );`,
      `CREATE TABLE IF NOT EXISTS business_employees (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        name VARCHAR(255) NOT NULL,
        role VARCHAR(100),
        email VARCHAR(255),
        phone VARCHAR(50),
        salary NUMERIC DEFAULT 0,
        status VARCHAR(50) DEFAULT 'active',
        hire_date TEXT,
        created_at TEXT,
        updated_at TEXT,
        FOREIGN KEY(user_id) REFERENCES users(id)
      );`,
      `CREATE TABLE IF NOT EXISTS business_plans (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        name VARCHAR(255) NOT NULL,
        description TEXT,
        start_date TEXT,
        end_date TEXT,
        total_budget NUMERIC DEFAULT 0,
        status VARCHAR(50) DEFAULT 'Draft',
        created_at TEXT,
        updated_at TEXT,
        FOREIGN KEY(user_id) REFERENCES users(id)
      );`,
      `CREATE TABLE IF NOT EXISTS business_plan_items (
        id SERIAL PRIMARY KEY,
        plan_id INTEGER NOT NULL,
        type VARCHAR(50),
        category VARCHAR(100),
        description TEXT,
        amount NUMERIC DEFAULT 0,
        date TEXT,
        created_at TEXT,
        FOREIGN KEY(plan_id) REFERENCES business_plans(id) ON DELETE CASCADE
      );`,
      `CREATE TABLE IF NOT EXISTS venture_pitches (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        business_name VARCHAR(255) NOT NULL,
        industry VARCHAR(100),
        funding_target NUMERIC NOT NULL,
        raised_amount NUMERIC DEFAULT 0,
        equity_offered NUMERIC,
        headline VARCHAR(255) NOT NULL,
        pitch_deck_url TEXT,
        use_of_funds TEXT,
        is_verified BOOLEAN DEFAULT FALSE,
        listing_status VARCHAR(50) DEFAULT 'DRAFT',
        payment_reference VARCHAR(100),
        founder_phone VARCHAR(50),
        founder_email VARCHAR(255),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(user_id) REFERENCES users(id)
      );`,
      `ALTER TABLE meetups ADD COLUMN IF NOT EXISTS max_seats INTEGER DEFAULT 100;`,
      `CREATE TABLE IF NOT EXISTS meetup_registrations (
        id SERIAL PRIMARY KEY,
        meetup_id INTEGER NOT NULL REFERENCES meetups(id),
        user_id INTEGER NOT NULL REFERENCES users(id),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(meetup_id, user_id)
      );`,
      `ALTER TABLE venture_pitches ADD COLUMN IF NOT EXISTS founder_phone VARCHAR(50);`,
      `ALTER TABLE venture_pitches ADD COLUMN IF NOT EXISTS founder_email VARCHAR(255);`,
      `ALTER TABLE venture_pitches ADD COLUMN IF NOT EXISTS description TEXT;`,
      `CREATE TABLE IF NOT EXISTS founder_pitches (
        id SERIAL PRIMARY KEY,
        user_id VARCHAR(255),
        founder_name VARCHAR(255) NOT NULL,
        founder_email VARCHAR(255) NOT NULL,
        venture_name VARCHAR(255) NOT NULL,
        sector VARCHAR(100) NOT NULL,
        headline_pitch TEXT NOT NULL,
        description TEXT NOT NULL,
        pitch_deck_url TEXT,
        review_status VARCHAR(50) DEFAULT 'Published',
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );`,
      `ALTER TABLE planned_payments ADD COLUMN IF NOT EXISTS type VARCHAR(50);`,
      `ALTER TABLE planned_payments ADD COLUMN IF NOT EXISTS person_id INTEGER;`,
      `ALTER TABLE planned_payments ADD COLUMN IF NOT EXISTS description TEXT;`,
      `ALTER TABLE planned_payments ADD COLUMN IF NOT EXISTS frequency VARCHAR(50) DEFAULT 'one_time';`,
      `ALTER TABLE planned_payments ADD COLUMN IF NOT EXISTS last_reminder_at TEXT;`,
      `ALTER TABLE planned_payments ADD COLUMN IF NOT EXISTS recipient_email VARCHAR(255);`,
      `CREATE TABLE IF NOT EXISTS business_wallets (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL UNIQUE,
        balance NUMERIC DEFAULT 0,
        reward_points INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(user_id) REFERENCES users(id)
      );`,
      `CREATE TABLE IF NOT EXISTS business_wallet_transactions (
        id SERIAL PRIMARY KEY,
        wallet_id INTEGER NOT NULL,
        type VARCHAR(50) NOT NULL,
        amount NUMERIC NOT NULL,
        description TEXT,
        transaction_ref VARCHAR(255),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(wallet_id) REFERENCES business_wallets(id)
      );`,
      `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS name VARCHAR(255);`,
      `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS time VARCHAR(50);`,
      `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS schedule VARCHAR(100);`,
      `ALTER TABLE people_reminders ADD COLUMN IF NOT EXISTS amount NUMERIC;`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS customer_name VARCHAR(255);`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS customer_gstin VARCHAR(50);`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS customer_state VARCHAR(100);`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS sender_name VARCHAR(255);`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS sender_gstin VARCHAR(50);`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS sender_state VARCHAR(100);`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS export_under_lut VARCHAR(50) DEFAULT 'false';`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS lut_document_path TEXT;`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS lut_file_name VARCHAR(255);`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS lut_uploaded_at VARCHAR(100);`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS lut_uploaded_by VARCHAR(255);`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS tax_type VARCHAR(100) DEFAULT 'Exclusive';`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS total_invoice NUMERIC DEFAULT 0;`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS cgst NUMERIC DEFAULT 0;`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS sgst NUMERIC DEFAULT 0;`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS igst NUMERIC DEFAULT 0;`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS purchase_invoice_id INTEGER;`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS invoice_date VARCHAR(100);`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS transport_mode TEXT;`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS transporter_gstin TEXT;`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS goods_product_name TEXT;`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS goods_hsn_code TEXT;`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS goods_quantity NUMERIC;`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS goods_unit TEXT;`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS eway_bill_number TEXT;`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS items TEXT;`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS sender_product_name VARCHAR(255);`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS receiver_product_name VARCHAR(255);`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS product_name VARCHAR(255);`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS hsn_code VARCHAR(50);`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS unit VARCHAR(20);`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS quantity NUMERIC DEFAULT 1;`,
      `ALTER TABLE gst_invoices ADD COLUMN IF NOT EXISTS pdf_url TEXT;`
    ];
    try {
      for (const q of pgAlters) {
        try {
          await db.pool.query(q);
        } catch (alterErr) {
          if (!alterErr.message.includes('already exists')) {
            console.warn('⚠️ Could not execute Postgres alter:', alterErr.message);
          }
        }
      }
      await db.pool.query(`
        CREATE TABLE IF NOT EXISTS ca_document_reviews (
          id SERIAL PRIMARY KEY,
          ca_user_id INTEGER,
          client_id INTEGER,
          document_id TEXT UNIQUE,
          status TEXT,
          remark TEXT,
          updated_at TEXT
        )
      `);
      console.log('✅ Updated all table columns (PostgreSQL)');
    } catch (e) {
      console.warn('⚠️ Could not alter tables:', e.message);
    }

  } else {
    // SQLite execution
    db.raw.exec(sql);

    const alterQueries = [
      'ALTER TABLE users ADD COLUMN role TEXT DEFAULT \'user\'',
      'ALTER TABLE users ADD COLUMN refresh_token TEXT',
      'ALTER TABLE users ADD COLUMN widgets TEXT',
      'ALTER TABLE users ADD COLUMN favorite_products TEXT',
      'ALTER TABLE users ADD COLUMN settings TEXT',
      'ALTER TABLE users ADD COLUMN home_region TEXT',
      'ALTER TABLE users ADD COLUMN home_country TEXT',
      'ALTER TABLE users ADD COLUMN home_currency TEXT',
      'ALTER TABLE users ADD COLUMN home_language TEXT',
      'ALTER TABLE stock ADD COLUMN sub_name TEXT',
      'ALTER TABLE stock ADD COLUMN unit TEXT',
      'ALTER TABLE stock ADD COLUMN low_stock_threshold INTEGER DEFAULT 5',
      'ALTER TABLE people_records ADD COLUMN type TEXT',
      'ALTER TABLE people_records ADD COLUMN description TEXT',
      'ALTER TABLE people ADD COLUMN relationship TEXT',
      'ALTER TABLE people ADD COLUMN phone TEXT',
      'ALTER TABLE people ADD COLUMN email TEXT',
      'ALTER TABLE people ADD COLUMN role_type TEXT',
      'ALTER TABLE people ADD COLUMN company TEXT',
      'ALTER TABLE people ADD COLUMN contact_info TEXT',
      'ALTER TABLE split_expenses ADD COLUMN paid_by TEXT',
      'ALTER TABLE goal_wallets ADD COLUMN person_id INTEGER',
      'ALTER TABLE goal_wallets ADD COLUMN target_date TEXT',
      'ALTER TABLE goal_wallets ADD COLUMN duration_months INTEGER',
      'ALTER TABLE planned_payments ADD COLUMN type TEXT',
      'ALTER TABLE planned_payments ADD COLUMN person_id INTEGER',
      'ALTER TABLE planned_payments ADD COLUMN description TEXT',
      "ALTER TABLE planned_payments ADD COLUMN frequency TEXT DEFAULT 'one_time'",
      'ALTER TABLE planned_payments ADD COLUMN last_reminder_at TEXT',
      'ALTER TABLE planned_payments ADD COLUMN recipient_email TEXT',
      'ALTER TABLE people_records ADD COLUMN IF NOT EXISTS attachment_url TEXT',
      'ALTER TABLE people_records ADD COLUMN IF NOT EXISTS file_type TEXT',
      'ALTER TABLE plan_income ADD COLUMN category TEXT',
      'ALTER TABLE plan_expenses ADD COLUMN description TEXT',
      'ALTER TABLE meetups ADD COLUMN description TEXT',
      'ALTER TABLE meetups ADD COLUMN category TEXT DEFAULT \'General\'',
      'ALTER TABLE meetups ADD COLUMN image_url TEXT',
      'ALTER TABLE business_invoices ADD COLUMN client_gstin TEXT',
      'ALTER TABLE business_invoices ADD COLUMN billing_address TEXT',
      'ALTER TABLE business_invoices ADD COLUMN shipping_address TEXT',
      'ALTER TABLE business_invoices ADD COLUMN tax_amount REAL DEFAULT 0',
      'ALTER TABLE business_invoices ADD COLUMN total_amount REAL DEFAULT 0',
      'ALTER TABLE business_invoices ADD COLUMN paid_amount REAL DEFAULT 0',
      'ALTER TABLE business_invoices ADD COLUMN due_amount REAL DEFAULT 0',
      'ALTER TABLE business_invoices ADD COLUMN bank_account_id TEXT',
      'ALTER TABLE business_invoices ADD COLUMN discount_amount REAL DEFAULT 0',
      'ALTER TABLE business_invoices ADD COLUMN round_off REAL DEFAULT 0',
      'ALTER TABLE business_invoices ADD COLUMN payment_mode TEXT',
      'ALTER TABLE business_invoices ADD COLUMN invoice_type TEXT',
      'ALTER TABLE business_invoices ADD COLUMN tax_type TEXT',
      'ALTER TABLE business_invoices ADD COLUMN sendToCustomerHistory INTEGER DEFAULT 1',
      'ALTER TABLE business_invoices ADD COLUMN sendPurchaseHistoryToCustomer INTEGER DEFAULT 1',
      'ALTER TABLE business_products ADD COLUMN unit TEXT DEFAULT \'PCS\'',
      'ALTER TABLE inventory ADD COLUMN unit TEXT DEFAULT \'PCS\'',
      'ALTER TABLE warehouses ADD COLUMN code TEXT',
      'ALTER TABLE warehouses ADD COLUMN type TEXT',
      'ALTER TABLE warehouses ADD COLUMN status TEXT DEFAULT \'active\'',
      'ALTER TABLE warehouses ADD COLUMN address TEXT',
      'ALTER TABLE warehouses ADD COLUMN city TEXT',
      'ALTER TABLE warehouses ADD COLUMN state TEXT',
      'ALTER TABLE warehouses ADD COLUMN pincode TEXT',
      'ALTER TABLE warehouses ADD COLUMN contact_person TEXT',
      'ALTER TABLE warehouses ADD COLUMN phone_number TEXT',
      'ALTER TABLE warehouses ADD COLUMN email TEXT',
      'ALTER TABLE warehouses ADD COLUMN capacity_utilization TEXT DEFAULT \'0%\'',
      'ALTER TABLE gst_invoices ADD COLUMN invoice_type TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN place_of_supply TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN taxable_value REAL DEFAULT 0',
      'ALTER TABLE gst_invoices ADD COLUMN gst_percentage REAL DEFAULT 0',
      'ALTER TABLE gst_invoices ADD COLUMN cgst_amount REAL DEFAULT 0',
      'ALTER TABLE gst_invoices ADD COLUMN sgst_amount REAL DEFAULT 0',
      'ALTER TABLE gst_invoices ADD COLUMN igst_amount REAL DEFAULT 0',
      'ALTER TABLE gst_invoices ADD COLUMN total_tax REAL DEFAULT 0',
      'ALTER TABLE gst_invoices ADD COLUMN reverse_charge TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN irn_number TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN qr_status TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN vendor_gstin TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN vendor_name TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN eligible_itc REAL DEFAULT 0',
      'ALTER TABLE gst_invoices ADD COLUMN invoice_match_status TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN mismatch_reason TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN reconciliation_date TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN transporter_name TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN vehicle_number TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN transport_distance INTEGER DEFAULT 0',
      'ALTER TABLE gst_invoices ADD COLUMN dispatch_location TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN delivery_location TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN status TEXT DEFAULT \'Active\'',
      'ALTER TABLE gst_invoices ADD COLUMN reference_invoice TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN is_eway_bill TEXT DEFAULT \'false\'',
      'ALTER TABLE gst_invoices ADD COLUMN is_reconciliation TEXT DEFAULT \'false\'',
      'ALTER TABLE gst_invoices ADD COLUMN updated_at TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN transport_mode TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN transporter_gstin TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN items TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN goods_product_name TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN goods_hsn_code TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN goods_quantity REAL',
      'ALTER TABLE gst_invoices ADD COLUMN goods_unit TEXT',
      'ALTER TABLE venture_pitches ADD COLUMN founder_phone TEXT',
      'ALTER TABLE venture_pitches ADD COLUMN founder_email TEXT',
      'ALTER TABLE venture_pitches ADD COLUMN description TEXT',
      'ALTER TABLE users ADD COLUMN tier TEXT DEFAULT \'Free Plan\'',
      'ALTER TABLE users ADD COLUMN subscription_days_remaining INTEGER DEFAULT 0',
      'ALTER TABLE users ADD COLUMN primary_income_source TEXT',
      'ALTER TABLE users ADD COLUMN global_budget REAL DEFAULT 20000',
      'ALTER TABLE users ADD COLUMN is_online INTEGER DEFAULT 0',
      'ALTER TABLE users ADD COLUMN last_seen_at TEXT',
      'ALTER TABLE users ADD COLUMN login_at TEXT',
      'ALTER TABLE users ADD COLUMN receive_data INTEGER DEFAULT 1',
      'ALTER TABLE users ADD COLUMN receiveData INTEGER DEFAULT 1',
      'ALTER TABLE transactions ADD COLUMN name TEXT',
      'ALTER TABLE transactions ADD COLUMN time TEXT',
      'ALTER TABLE transactions ADD COLUMN schedule TEXT',
      'ALTER TABLE people_reminders ADD COLUMN amount REAL',
      'ALTER TABLE expenses ADD COLUMN proof_file_path TEXT',
      'ALTER TABLE expenses ADD COLUMN proof_file_name TEXT',
      'ALTER TABLE expenses ADD COLUMN proof_file_type TEXT',
      'ALTER TABLE expenses ADD COLUMN proof_timestamp TEXT',
      'ALTER TABLE expenses ADD COLUMN time TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN customer_gstin TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN customer_name TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN customer_state TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN sender_name TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN sender_gstin TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN sender_state TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN export_under_lut TEXT DEFAULT \'false\'',
      'ALTER TABLE gst_invoices ADD COLUMN lut_document_path TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN lut_file_name TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN lut_uploaded_at TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN lut_uploaded_by TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN tax_type TEXT DEFAULT \'Exclusive\'',
      'ALTER TABLE gst_invoices ADD COLUMN total_invoice REAL DEFAULT 0',
      'ALTER TABLE gst_invoices ADD COLUMN cgst REAL DEFAULT 0',
      'ALTER TABLE gst_invoices ADD COLUMN sgst REAL DEFAULT 0',
      'ALTER TABLE gst_invoices ADD COLUMN igst REAL DEFAULT 0',
      'ALTER TABLE gst_invoices ADD COLUMN purchase_invoice_id INTEGER',
      'ALTER TABLE gst_invoices ADD COLUMN invoice_date TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN sender_product_name TEXT',
      'ALTER TABLE gst_invoices ADD COLUMN receiver_product_name TEXT',
      'ALTER TABLE expenses ADD COLUMN team_members TEXT',
      'ALTER TABLE expenses ADD COLUMN employee_code TEXT',
      'ALTER TABLE ca_payments ADD COLUMN payment_id TEXT',
      'ALTER TABLE ca_payments ADD COLUMN ca_user_id INTEGER',
      'ALTER TABLE ca_payments ADD COLUMN created_at TEXT',
      'ALTER TABLE ca_audit_sessions ADD COLUMN session_id TEXT',
      'ALTER TABLE expenses ADD COLUMN department TEXT',
      'ALTER TABLE expenses ADD COLUMN proof_files TEXT',
      'ALTER TABLE users ADD COLUMN gst_share_status TEXT DEFAULT \'Not Shared\'',
      'ALTER TABLE ca_clients ADD COLUMN gst_share_status TEXT DEFAULT \'Not Shared\'',
      'ALTER TABLE ca_gst_access_logs ADD COLUMN action TEXT DEFAULT \'view\'',
      'ALTER TABLE business_customers ADD COLUMN gstin TEXT',
      'ALTER TABLE business_customers ADD COLUMN pan TEXT',
      'ALTER TABLE business_customers ADD COLUMN address TEXT',
      'ALTER TABLE business_customers ADD COLUMN state TEXT',
      'ALTER TABLE business_customers ADD COLUMN country TEXT',
      'ALTER TABLE business_customers ADD COLUMN opening_balance REAL DEFAULT 0',
      'ALTER TABLE business_customers ADD COLUMN credit_limit REAL DEFAULT 0',
      'ALTER TABLE business_customers ADD COLUMN customer_code TEXT',
      'ALTER TABLE business_customers ADD COLUMN business_name TEXT',
      'ALTER TABLE business_customers ADD COLUMN contact_person TEXT',
      'ALTER TABLE business_customers ADD COLUMN alternate_phone TEXT',
      'ALTER TABLE business_customers ADD COLUMN phone_number TEXT',
      'ALTER TABLE business_customers ADD COLUMN pan_number TEXT',
      'ALTER TABLE business_customers ADD COLUMN billing_address TEXT',
      'ALTER TABLE business_customers ADD COLUMN current_balance REAL DEFAULT 0',
      'ALTER TABLE business_customers ADD COLUMN website TEXT',
      'ALTER TABLE business_customers ADD COLUMN customer_type TEXT',
      'ALTER TABLE business_customers ADD COLUMN tax_type TEXT',
      'ALTER TABLE business_customers ADD COLUMN place_of_supply TEXT',
      'ALTER TABLE business_customers ADD COLUMN shipping_address TEXT',
      'ALTER TABLE business_customers ADD COLUMN pincode TEXT',
      'ALTER TABLE business_customers ADD COLUMN due_days INTEGER DEFAULT 30',
      'ALTER TABLE business_customers ADD COLUMN preferred_contact TEXT',
      'ALTER TABLE business_customers ADD COLUMN reminder_enabled INTEGER DEFAULT 1',
      'ALTER TABLE users ADD COLUMN receive_purchase_data INTEGER DEFAULT 1',
      'ALTER TABLE audit_logs ADD COLUMN user_id INTEGER',
      'ALTER TABLE audit_logs ADD COLUMN role TEXT',
      'ALTER TABLE audit_logs ADD COLUMN action TEXT',
      'ALTER TABLE audit_logs ADD COLUMN module TEXT',
      'ALTER TABLE audit_logs ADD COLUMN record_id TEXT',
      'ALTER TABLE audit_logs ADD COLUMN old_value TEXT',
      'ALTER TABLE audit_logs ADD COLUMN new_value TEXT',
      'ALTER TABLE audit_logs ADD COLUMN ip_address TEXT',
      'ALTER TABLE audit_logs ADD COLUMN browser TEXT',
      'ALTER TABLE audit_logs ADD COLUMN customer_id INTEGER',
      'ALTER TABLE ca_audit_sessions ADD COLUMN audit_description TEXT',
      'ALTER TABLE ca_audit_sessions ADD COLUMN end_time TEXT',
      'ALTER TABLE ca_audit_sessions ADD COLUMN hourly_rate REAL DEFAULT 500',
      'ALTER TABLE ca_audit_sessions ADD COLUMN professional_fee REAL DEFAULT 0',
      'ALTER TABLE ca_audit_sessions ADD COLUMN gst_amount REAL DEFAULT 0',
      'ALTER TABLE ca_audit_sessions ADD COLUMN grand_total REAL DEFAULT 0',
      'ALTER TABLE ca_audit_sessions ADD COLUMN invoice_number TEXT',
      'ALTER TABLE ca_audit_sessions ADD COLUMN payment_status TEXT DEFAULT \'Unpaid\'',
      'ALTER TABLE ca_professional_invoices ADD COLUMN audit_description TEXT',
      'ALTER TABLE ca_professional_invoices ADD COLUMN start_time TEXT',
      `CREATE TABLE IF NOT EXISTS customer_connections (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        business_id INTEGER NOT NULL,
        business_customer_id INTEGER NOT NULL,
        website_user_id INTEGER,
        customer_email TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        requested_at TEXT,
        responded_at TEXT,
        created_at TEXT,
        updated_at TEXT
      )`,
      'ALTER TABLE ca_professional_invoices ADD COLUMN end_time TEXT',
      'ALTER TABLE ca_professional_invoices ADD COLUMN hourly_rate REAL DEFAULT 500',
      'ALTER TABLE ca_professional_invoices ADD COLUMN duration_text TEXT'
    ];

    alterQueries.forEach(query => {
      try {
        db.raw.exec(query);
      } catch (e) {
        if (!e.message.includes('duplicate column name')) {
          console.warn(`⚠️ Could not execute query "${query}":`, e.message);
        }
      }
    });

    try {
      db.raw.exec(`
        CREATE TABLE IF NOT EXISTS ca_document_reviews (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ca_user_id INTEGER,
          client_id INTEGER,
          document_id TEXT UNIQUE,
          status TEXT,
          remark TEXT,
          updated_at TEXT
        )
      `);
      db.raw.exec(`
        CREATE TABLE IF NOT EXISTS ca_audit_sessions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ca_user_id INTEGER NOT NULL,
          client_id INTEGER,
          business_owner_id INTEGER,
          start_time TEXT,
          stop_time TEXT,
          duration_seconds INTEGER,
          audit_date TEXT,
          status TEXT DEFAULT 'Completed',
          created_at TEXT
        )
      `);
      db.raw.exec(`
        CREATE TABLE IF NOT EXISTS ca_professional_invoices (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          invoice_number TEXT UNIQUE NOT NULL,
          ca_user_id INTEGER NOT NULL,
          business_owner_id INTEGER NOT NULL,
          client_id INTEGER,
          audit_session_id INTEGER,
          amount REAL,
          gst_amount REAL,
          total_amount REAL,
          status TEXT DEFAULT 'Unpaid',
          invoice_date TEXT,
          pdf_path TEXT,
          created_at TEXT,
          FOREIGN KEY(audit_session_id) REFERENCES ca_audit_sessions(id)
        )
      `);
      db.raw.exec(`
        CREATE TABLE IF NOT EXISTS ca_payments (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          invoice_id INTEGER NOT NULL,
          user_id INTEGER NOT NULL,
          amount REAL,
          payment_method TEXT,
          transaction_id TEXT,
          status TEXT DEFAULT 'Success',
          paid_at TEXT,
          FOREIGN KEY(invoice_id) REFERENCES ca_professional_invoices(id)
        )
      `);
      db.raw.exec(`
        CREATE TABLE IF NOT EXISTS eway_bills (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER,
          business_id INTEGER,
          eway_bill_no TEXT UNIQUE,
          carrier_name TEXT,
          vehicle_no TEXT,
          distance_km REAL,
          from_place TEXT,
          to_place TEXT,
          status TEXT DEFAULT 'GENERATED',
          pdf_url TEXT,
          created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_eway_bills_no ON eway_bills(eway_bill_no);
        CREATE INDEX IF NOT EXISTS idx_eway_bills_user_biz ON eway_bills(user_id, business_id);
      `);
    } catch (e) {
      console.warn('⚠️ Could not create CA Billing / Eway tables:', e.message);
    }

    console.log('✅ Verified/Updated table columns in SQLite');
  }

  // PostgreSQL specific table creations if needed (handled by the big sql string at top normally,
  // but for reliability let's ensure they exist here too if we're on postgres)
  if (dbType === 'postgres') {
    try {
      await db.pool.query(`
        CREATE TABLE IF NOT EXISTS ca_audit_sessions (
          id SERIAL PRIMARY KEY,
          ca_user_id INTEGER NOT NULL,
          client_id INTEGER,
          business_owner_id INTEGER,
          start_time TEXT,
          stop_time TEXT,
          duration_seconds INTEGER,
          audit_date TEXT,
          status TEXT DEFAULT 'Completed',
          created_at TEXT
        );
        CREATE TABLE IF NOT EXISTS ca_professional_invoices (
          id SERIAL PRIMARY KEY,
          invoice_number TEXT UNIQUE NOT NULL,
          ca_user_id INTEGER NOT NULL,
          business_owner_id INTEGER NOT NULL,
          client_id INTEGER,
          audit_session_id INTEGER,
          amount NUMERIC,
          gst_amount NUMERIC,
          total_amount NUMERIC,
          status TEXT DEFAULT 'Unpaid',
          invoice_date TEXT,
          pdf_path TEXT,
          created_at TEXT
        );
        CREATE TABLE IF NOT EXISTS ca_payments (
          id SERIAL PRIMARY KEY,
          invoice_id INTEGER NOT NULL,
          user_id INTEGER NOT NULL,
          amount NUMERIC,
          payment_method TEXT,
          transaction_id TEXT,
          status TEXT DEFAULT 'Success',
          paid_at TEXT
        );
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
          status VARCHAR(50) DEFAULT 'GENERATED',
          pdf_url TEXT,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_eway_bills_no ON eway_bills(eway_bill_no);
        CREATE INDEX IF NOT EXISTS idx_eway_bills_user_biz ON eway_bills(user_id, business_id);
      `);
    } catch (e) {
      console.warn('⚠️ Could not create CA Billing / Eway tables (Postgres):', e.message);
    }
  }

  // Seed Initial Infrastructure Configurations (Dialect Agnostic Block)
  try {
    const check = await db.prepare("SELECT count(*) as cnt FROM platform_config").get();
    if (check && (check.cnt === 0 || check.cnt === '0')) {
      console.log('🌱 Seeding default platform engine parameters...');
      await db.prepare("INSERT INTO platform_config (key, value, updated_at) VALUES ('maintenance_mode', 'false', CURRENT_TIMESTAMP)").run();
      await db.prepare("INSERT INTO platform_config (key, value, updated_at) VALUES ('signup_enabled', 'true', CURRENT_TIMESTAMP)").run();
      await db.prepare("INSERT INTO platform_config (key, value, updated_at) VALUES ('ai_auditing', 'true', CURRENT_TIMESTAMP)").run();
      await db.prepare("INSERT INTO platform_config (key, value, updated_at) VALUES ('instant_invoicing', 'true', CURRENT_TIMESTAMP)").run();
      await db.prepare("INSERT INTO platform_config (key, value, updated_at) VALUES ('beta_integrations', 'false', CURRENT_TIMESTAMP)").run();
      await db.prepare("INSERT INTO platform_config (key, value, updated_at) VALUES ('api_throttle_limit', '1200', CURRENT_TIMESTAMP)").run();
    }
  } catch (err) {
    console.warn("⚠️ Skipping infrastructure seed sequence:", err.message);
  }

  // Customer Integration Tables (CLIKS Business ERP -> CLIKS Customer Application)
  try {
    const idType = dbType === 'postgres' ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS customer_purchase_history (
        id ${idType},
        invoice_number TEXT NOT NULL,
        invoice_type TEXT,
        invoice_date TEXT,
        due_date TEXT,
        invoice_status TEXT,
        payment_status TEXT,
        payment_mode TEXT,
        upi_id TEXT,
        bank_account_id TEXT,
        merchant_business_id INTEGER NOT NULL,
        merchant_name TEXT,
        merchant_email TEXT,
        merchant_logo TEXT,
        customer_user_id INTEGER NOT NULL,
        customer_name TEXT,
        customer_email TEXT,
        customer_gstin TEXT,
        shipping_address TEXT,
        subtotal REAL DEFAULT 0,
        total_amount REAL DEFAULT 0,
        gst REAL DEFAULT 0,
        discount REAL DEFAULT 0,
        round_off REAL DEFAULT 0,
        net_amount REAL DEFAULT 0,
        paid_amount REAL DEFAULT 0,
        due_amount REAL DEFAULT 0,
        points_earned INTEGER DEFAULT 0,
        points_redeemed INTEGER DEFAULT 0,
        net_points_added INTEGER DEFAULT 0,
        sendToCustomerHistory INTEGER DEFAULT 1,
        sendPurchaseHistoryToCustomer INTEGER DEFAULT 1,
        invoice_id INTEGER,
        items TEXT,
        send_to_customer_history INTEGER DEFAULT 1,
        created_at TEXT,
        updated_at TEXT
      )
    `).run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS purchase_history (
        id ${idType},
        invoice_number TEXT NOT NULL,
        invoice_type TEXT,
        invoice_date TEXT,
        due_date TEXT,
        invoice_status TEXT,
        payment_status TEXT,
        payment_mode TEXT,
        upi_id TEXT,
        bank_account_id TEXT,
        merchant_business_id INTEGER NOT NULL,
        merchant_name TEXT,
        merchant_email TEXT,
        merchant_logo TEXT,
        customer_user_id INTEGER NOT NULL,
        customer_name TEXT,
        customer_email TEXT,
        customer_gstin TEXT,
        shipping_address TEXT,
        subtotal REAL DEFAULT 0,
        total_amount REAL DEFAULT 0,
        gst REAL DEFAULT 0,
        discount REAL DEFAULT 0,
        round_off REAL DEFAULT 0,
        net_amount REAL DEFAULT 0,
        paid_amount REAL DEFAULT 0,
        due_amount REAL DEFAULT 0,
        points_earned INTEGER DEFAULT 0,
        points_redeemed INTEGER DEFAULT 0,
        net_points_added INTEGER DEFAULT 0,
        sendToCustomerHistory INTEGER DEFAULT 1,
        sendPurchaseHistoryToCustomer INTEGER DEFAULT 1,
        invoice_id INTEGER,
        items TEXT,
        send_to_customer_history INTEGER DEFAULT 1,
        created_at TEXT,
        updated_at TEXT
      )
    `).run();

    const purchaseAlters = [
      'ALTER TABLE customer_purchase_history ADD COLUMN invoice_type TEXT',
      'ALTER TABLE customer_purchase_history ADD COLUMN due_date TEXT',
      'ALTER TABLE customer_purchase_history ADD COLUMN payment_mode TEXT',
      'ALTER TABLE customer_purchase_history ADD COLUMN upi_id TEXT',
      'ALTER TABLE customer_purchase_history ADD COLUMN bank_account_id TEXT',
      'ALTER TABLE customer_purchase_history ADD COLUMN merchant_email TEXT',
      'ALTER TABLE customer_purchase_history ADD COLUMN merchant_logo TEXT',
      'ALTER TABLE customer_purchase_history ADD COLUMN customer_gstin TEXT',
      'ALTER TABLE customer_purchase_history ADD COLUMN shipping_address TEXT',
      'ALTER TABLE customer_purchase_history ADD COLUMN subtotal REAL DEFAULT 0',
      'ALTER TABLE customer_purchase_history ADD COLUMN round_off REAL DEFAULT 0',
      'ALTER TABLE customer_purchase_history ADD COLUMN paid_amount REAL DEFAULT 0',
      'ALTER TABLE customer_purchase_history ADD COLUMN due_amount REAL DEFAULT 0',
      'ALTER TABLE customer_purchase_history ADD COLUMN points_earned INTEGER DEFAULT 0',
      'ALTER TABLE customer_purchase_history ADD COLUMN points_redeemed INTEGER DEFAULT 0',
      'ALTER TABLE customer_purchase_history ADD COLUMN net_points_added INTEGER DEFAULT 0',
      'ALTER TABLE customer_purchase_history ADD COLUMN sendToCustomerHistory INTEGER DEFAULT 1',
      'ALTER TABLE customer_purchase_history ADD COLUMN sendPurchaseHistoryToCustomer INTEGER DEFAULT 1',

      'ALTER TABLE purchase_history ADD COLUMN invoice_type TEXT',
      'ALTER TABLE purchase_history ADD COLUMN due_date TEXT',
      'ALTER TABLE purchase_history ADD COLUMN payment_mode TEXT',
      'ALTER TABLE purchase_history ADD COLUMN upi_id TEXT',
      'ALTER TABLE purchase_history ADD COLUMN bank_account_id TEXT',
      'ALTER TABLE purchase_history ADD COLUMN merchant_email TEXT',
      'ALTER TABLE purchase_history ADD COLUMN merchant_logo TEXT',
      'ALTER TABLE purchase_history ADD COLUMN customer_gstin TEXT',
      'ALTER TABLE purchase_history ADD COLUMN shipping_address TEXT',
      'ALTER TABLE purchase_history ADD COLUMN subtotal REAL DEFAULT 0',
      'ALTER TABLE purchase_history ADD COLUMN round_off REAL DEFAULT 0',
      'ALTER TABLE purchase_history ADD COLUMN paid_amount REAL DEFAULT 0',
      'ALTER TABLE purchase_history ADD COLUMN due_amount REAL DEFAULT 0',
      'ALTER TABLE purchase_history ADD COLUMN points_earned INTEGER DEFAULT 0',
      'ALTER TABLE purchase_history ADD COLUMN points_redeemed INTEGER DEFAULT 0',
      'ALTER TABLE purchase_history ADD COLUMN net_points_added INTEGER DEFAULT 0',
      'ALTER TABLE purchase_history ADD COLUMN sendToCustomerHistory INTEGER DEFAULT 1',
      'ALTER TABLE purchase_history ADD COLUMN sendPurchaseHistoryToCustomer INTEGER DEFAULT 1'
    ];

    for (const altSql of purchaseAlters) {
      try {
        await db.prepare(altSql).run();
      } catch (e) {
        // Ignore column already exists
      }
    }

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS invoice_items (
        id ${idType},
        invoice_id INTEGER NOT NULL,
        product_name TEXT,
        description TEXT,
        hsn_code TEXT,
        quantity REAL DEFAULT 1,
        unit TEXT,
        rate REAL DEFAULT 0,
        price REAL DEFAULT 0,
        discount_percent REAL DEFAULT 0,
        discount_amount REAL DEFAULT 0,
        tax_rate REAL DEFAULT 0,
        tax_amount REAL DEFAULT 0,
        amount REAL DEFAULT 0,
        total REAL DEFAULT 0,
        created_at TEXT
      )
    `).run();

    const invoiceItemsAlters = [
      'ALTER TABLE invoice_items ADD COLUMN product_name TEXT',
      'ALTER TABLE invoice_items ADD COLUMN description TEXT',
      'ALTER TABLE invoice_items ADD COLUMN hsn_code TEXT',
      'ALTER TABLE invoice_items ADD COLUMN quantity REAL DEFAULT 1',
      'ALTER TABLE invoice_items ADD COLUMN unit TEXT',
      'ALTER TABLE invoice_items ADD COLUMN rate REAL DEFAULT 0',
      'ALTER TABLE invoice_items ADD COLUMN price REAL DEFAULT 0',
      'ALTER TABLE invoice_items ADD COLUMN discount_percent REAL DEFAULT 0',
      'ALTER TABLE invoice_items ADD COLUMN discount_amount REAL DEFAULT 0',
      'ALTER TABLE invoice_items ADD COLUMN tax_rate REAL DEFAULT 0',
      'ALTER TABLE invoice_items ADD COLUMN tax_amount REAL DEFAULT 0',
      'ALTER TABLE invoice_items ADD COLUMN amount REAL DEFAULT 0',
      'ALTER TABLE invoice_items ADD COLUMN total REAL DEFAULT 0',
      'ALTER TABLE invoice_items ADD COLUMN created_at TEXT'
    ];

    for (const altSql of invoiceItemsAlters) {
      try {
        await db.prepare(altSql).run();
      } catch (e) {
        // Ignore column already exists
      }
    }

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS customer_loyalty_wallets (
        id ${idType},
        user_id INTEGER UNIQUE NOT NULL,
        points_balance INTEGER DEFAULT 0,
        total_earned INTEGER DEFAULT 0,
        total_redeemed INTEGER DEFAULT 0,
        created_at TEXT,
        updated_at TEXT
      )
    `).run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS customer_loyalty_transactions (
        id ${idType},
        user_id INTEGER NOT NULL,
        invoice_number TEXT,
        merchant_name TEXT,
        points_earned INTEGER DEFAULT 0,
        points_redeemed INTEGER DEFAULT 0,
        description TEXT,
        created_at TEXT
      )
    `).run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS merchant_summary (
        id ${idType},
        merchant_business_id INTEGER NOT NULL,
        merchant_name TEXT,
        merchant_email TEXT,
        merchant_logo TEXT,
        customer_user_id INTEGER NOT NULL,
        customer_email TEXT,
        purchases_count INTEGER DEFAULT 0,
        total_spent REAL DEFAULT 0,
        points_earned INTEGER DEFAULT 0,
        points_redeemed INTEGER DEFAULT 0,
        net_points INTEGER DEFAULT 0,
        last_purchase_date TEXT,
        created_at TEXT,
        updated_at TEXT,
        UNIQUE(merchant_business_id, customer_user_id)
      )
    `).run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS active_integrations (
        id ${idType},
        user_id INTEGER NOT NULL,
        integration_name TEXT DEFAULT 'CLIKS Business Invoice Sync',
        integration_type TEXT DEFAULT 'merchant_sync',
        merchant_business_id INTEGER,
        merchant_name TEXT,
        customer_user_id INTEGER,
        customer_email TEXT,
        status TEXT DEFAULT 'Active',
        last_synced_at TEXT,
        created_at TEXT,
        updated_at TEXT
      )
    `).run();

    try {
      await db.prepare("ALTER TABLE users ADD COLUMN loyalty_points INTEGER DEFAULT 0").run();
    } catch (e) {
      // Column may already exist
    }
  } catch (err) {
    console.warn("⚠️ Skipping customer integration migrations:", err.message);
  }

  // ── HSN Master Table Migration & Seeding ──────────────────────────────────
  try {
    const idType = dbType === 'postgres' ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS hsn_master (
        id ${idType},
        hsn_code TEXT NOT NULL,
        description TEXT NOT NULL
      )
    `).run();

    try {
      await db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_hsn_code_desc ON hsn_master(hsn_code, description)").run();
    } catch (e) {
      // Index exists or conflict
    }

    try {
      await db.prepare("CREATE INDEX IF NOT EXISTS idx_hsn_code ON hsn_master(hsn_code)").run();
    } catch (e) {
      // Index exists
    }

    try {
      await db.prepare("ALTER TABLE business_products ADD COLUMN hsn_code TEXT").run();
    } catch (e) {
      // Column already exists
    }

    try {
      await db.prepare("ALTER TABLE business_products ADD COLUMN has_warranty TEXT DEFAULT 'No'").run();
    } catch (e) {
      // Column already exists
    }

    try {
      await db.prepare("ALTER TABLE business_products ADD COLUMN warranty_period TEXT").run();
    } catch (e) {
      // Column already exists
    }

    try {
      await db.prepare("ALTER TABLE business_products ADD COLUMN min_stock REAL DEFAULT 0").run();
    } catch (e) {}

    try {
      await db.prepare("ALTER TABLE business_products ADD COLUMN reorder_level REAL DEFAULT 0").run();
    } catch (e) {}

    try {
      await db.prepare("ALTER TABLE business_products ADD COLUMN damaged_stock REAL DEFAULT 0").run();
    } catch (e) {}

    try {
      await db.prepare("ALTER TABLE business_products ADD COLUMN expired_stock REAL DEFAULT 0").run();
    } catch (e) {}

    try {
      await db.prepare("ALTER TABLE business_products ADD COLUMN is_perishable INTEGER DEFAULT 0").run();
    } catch (e) {}

    try {
      await db.prepare("ALTER TABLE business_products ADD COLUMN rack_number TEXT").run();
    } catch (e) {}

    try {
      await db.prepare("ALTER TABLE business_products ADD COLUMN shelf_number TEXT").run();
    } catch (e) {}

    try {
      await db.prepare("ALTER TABLE business_products ADD COLUMN image_url TEXT DEFAULT NULL").run();
    } catch (e) {}

    try {
      await db.prepare("ALTER TABLE inventory ADD COLUMN image_url TEXT DEFAULT NULL").run();
    } catch (e) {}

    await seedHsnMaster();
  } catch (hsnErr) {
    console.warn("⚠️ Error initializing HSN master migrations:", hsnErr.message);
  }

  try {
    const supplierConnectionService = require('../utils/supplierConnectionService');
    await supplierConnectionService.ensureTable();
  } catch (supErr) {
    console.warn("⚠️ Error initializing supplier tables migration:", supErr.message);
  }

  // ── Inventory & Stock Table Migrations ─────────────────────────────────────
  try {
    const idType = dbType === 'postgres' ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS inventory (
        id ${idType},
        user_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        sku TEXT,
        category TEXT,
        unit TEXT DEFAULT 'PCS',
        quantity REAL DEFAULT 0,
        price REAL DEFAULT 0,
        supplier TEXT,
        status TEXT DEFAULT 'In Stock',
        created_at TEXT,
        updated_at TEXT
      )
    `).run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS stock (
        id ${idType},
        user_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        sub_name TEXT,
        sku TEXT,
        category TEXT,
        unit TEXT DEFAULT 'PCS',
        unit_price REAL DEFAULT 0,
        cost_price REAL DEFAULT 0,
        quantity REAL DEFAULT 0,
        low_stock_threshold INTEGER DEFAULT 5,
        location TEXT,
        warehouse TEXT,
        supplier TEXT,
        supplier_name TEXT,
        notes TEXT,
        created_at TEXT,
        updated_at TEXT
      )
    `).run();
    // ── Compliance & Masters India Integration Migrations ──────────────────
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS sales_invoices (
        id ${idType},
        user_id INTEGER NOT NULL,
        invoice_number TEXT NOT NULL,
        client_name TEXT,
        client_email TEXT,
        client_gstin TEXT,
        billing_address TEXT,
        shipping_address TEXT,
        amount REAL DEFAULT 0,
        tax_amount REAL DEFAULT 0,
        total_amount REAL DEFAULT 0,
        status TEXT DEFAULT 'Draft',
        items TEXT,
        AckNo TEXT,
        AckDt TEXT,
        Irn TEXT,
        SignedQRCode TEXT,
        signed_invoice TEXT,
        created_at TEXT,
        updated_at TEXT
      )
    `).run();

    await db.prepare(`
      CREATE TABLE IF NOT EXISTS delivery_challans (
        id ${idType},
        user_id INTEGER NOT NULL,
        challan_number TEXT NOT NULL,
        invoice_id TEXT,
        customer_name TEXT,
        shipping_address TEXT,
        vehicle_number TEXT,
        transport_mode TEXT DEFAULT '1',
        distance REAL DEFAULT 0,
        ewayBillNo TEXT,
        validUpto TEXT,
        pdf_url TEXT,
        status TEXT DEFAULT 'Generated',
        created_at TEXT,
        updated_at TEXT
      )
    `).run();

    // Safely add e-invoicing columns to business_invoices if missing
    try {
      await db.prepare("ALTER TABLE business_invoices ADD COLUMN AckNo TEXT").run();
    } catch (_) {}
    try {
      await db.prepare("ALTER TABLE business_invoices ADD COLUMN AckDt TEXT").run();
    } catch (_) {}
    try {
      await db.prepare("ALTER TABLE business_invoices ADD COLUMN Irn TEXT").run();
    } catch (_) {}
    try {
      await db.prepare("ALTER TABLE business_invoices ADD COLUMN SignedQRCode TEXT").run();
    } catch (_) {}

    // Safely add delivery tracking & OTP verification columns to delivery_challans if missing
    const challanExtraCols = [
      "ALTER TABLE delivery_challans ADD COLUMN delivery_number TEXT",
      "ALTER TABLE delivery_challans ADD COLUMN driver_name TEXT",
      "ALTER TABLE delivery_challans ADD COLUMN contact_number TEXT",
      "ALTER TABLE delivery_challans ADD COLUMN city TEXT",
      "ALTER TABLE delivery_challans ADD COLUMN state TEXT",
      "ALTER TABLE delivery_challans ADD COLUMN pincode TEXT",
      "ALTER TABLE delivery_challans ADD COLUMN package_count INTEGER DEFAULT 1",
      "ALTER TABLE delivery_challans ADD COLUMN package_weight REAL DEFAULT 1.0",
      "ALTER TABLE delivery_challans ADD COLUMN warehouse_id TEXT",
      "ALTER TABLE delivery_challans ADD COLUMN dispatch_by TEXT",
      "ALTER TABLE delivery_challans ADD COLUMN tracking_number TEXT",
      "ALTER TABLE delivery_challans ADD COLUMN courier_name TEXT",
      "ALTER TABLE delivery_challans ADD COLUMN otp_code TEXT",
      "ALTER TABLE delivery_challans ADD COLUMN dispatch_status TEXT DEFAULT 'pending'",
      "ALTER TABLE delivery_challans ADD COLUMN verified_at TEXT",
      "ALTER TABLE delivery_challans ADD COLUMN delivered_date TEXT"
    ];
    for (const sql of challanExtraCols) {
      try {
        await db.prepare(sql).run();
      } catch (_) {}
    }

    // ── Delivery Drivers Table ─────────────────────────────────────────────
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS delivery_drivers (
        id ${idType},
        user_id INTEGER NOT NULL,
        driver_id TEXT,
        name TEXT NOT NULL,
        vehicle_number TEXT NOT NULL,
        vehicle_type TEXT DEFAULT 'Van',
        mobile TEXT NOT NULL,
        status TEXT DEFAULT 'Available',
        avg_time TEXT DEFAULT '45 mins',
        delivery_success_rate INTEGER DEFAULT 100,
        created_at TEXT,
        updated_at TEXT
      )
    `).run();
    // ── Manufacturing & Production Management Migrations ──────────────────
    try {
      const { runManufacturingMigrations } = require('./manufacturingMigration');
      await runManufacturingMigrations();
    } catch (mfgErr) {
      console.warn("⚠️ Error initializing manufacturing tables migration:", mfgErr.message);
    }
  } catch (invErr) {
    console.warn("⚠️ Error initializing inventory, stock, or compliance tables migration:", invErr.message);
  }

  console.log('✅ Migrations applied');
}

module.exports = { runMigrations };
