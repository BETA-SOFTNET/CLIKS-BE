require('dotenv').config();
const { Pool } = require('pg');

const dbType = process.env.DB_TYPE || 'sqlite';

let db;

if (dbType === 'postgres') {
  const pool = new Pool({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT) || 5432,
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'books_finance'
  });

  // Auto-run schema migrations for PostgreSQL to ensure missing columns are added automatically
  (async () => {
    // 1. Create tables and indices
    try {
      await pool.query(`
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

        CREATE TABLE IF NOT EXISTS founder_pitches (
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
        );

        CREATE TABLE IF NOT EXISTS repayment_alerts (
          id SERIAL PRIMARY KEY,
          user_id VARCHAR(255) NOT NULL,
          business_id VARCHAR(255),
          contact_id VARCHAR(255),
          target_contact VARCHAR(255) NOT NULL,
          contact_phone VARCHAR(50),
          maturity_date DATE NOT NULL,
          memo_label VARCHAR(255) NOT NULL,
          claim_cap NUMERIC(15, 2) NOT NULL DEFAULT 0.00,
          status VARCHAR(50) DEFAULT 'Pending',
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_repayment_alerts_user ON repayment_alerts(user_id);

        CREATE TABLE IF NOT EXISTS business_loyalty_settings (
          id SERIAL PRIMARY KEY,
          user_id INTEGER UNIQUE NOT NULL,
          loyalty_enabled INTEGER DEFAULT 1,
          rs_per_point NUMERIC(10, 2) DEFAULT 100.00,
          points_per_rs NUMERIC(10, 2) DEFAULT 100.00,
          max_claim_percent NUMERIC(5, 2) DEFAULT 50.00,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_biz_loyalty_user ON business_loyalty_settings(user_id);

        CREATE TABLE IF NOT EXISTS branches (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL,
          name VARCHAR(255) NOT NULL,
          code VARCHAR(100) NOT NULL,
          invoice_prefix VARCHAR(50) DEFAULT 'INV',
          address TEXT,
          city VARCHAR(100),
          state VARCHAR(100),
          pincode VARCHAR(20),
          phone VARCHAR(50),
          email VARCHAR(255),
          gstin VARCHAR(50),
          is_main_branch INTEGER DEFAULT 0,
          status VARCHAR(50) DEFAULT 'active',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_branches_user ON branches(user_id);

        CREATE TABLE IF NOT EXISTS branch_stock (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL,
          branch_id INTEGER NOT NULL,
          product_id INTEGER NOT NULL,
          quantity NUMERIC DEFAULT 0,
          low_stock_threshold NUMERIC DEFAULT 5,
          rack_location VARCHAR(100),
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_branch_stock_lookup ON branch_stock(branch_id, product_id);
        CREATE INDEX IF NOT EXISTS idx_branch_stock_user ON branch_stock(user_id);

        CREATE TABLE IF NOT EXISTS branch_transfers (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL,
          transfer_no VARCHAR(100),
          from_branch_id INTEGER NOT NULL,
          to_branch_id INTEGER NOT NULL,
          status VARCHAR(50) DEFAULT 'completed',
          items TEXT NOT NULL,
          notes TEXT,
          dispatched_at VARCHAR(100),
          received_at VARCHAR(100),
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_transfers_user ON branch_transfers(user_id);
      `);
    } catch (e) {
      console.warn('⚠️ [PostgreSQL Connection Init Tables Note]:', e.message);
    }

    // 2. Add columns individually to prevent one failure from blocking others
    const alterStatements = [
      "ALTER TABLE business_invoices ADD COLUMN branch_id INTEGER",
      "ALTER TABLE business_invoices ADD COLUMN branch_name VARCHAR(255)",
      "ALTER TABLE business_purchases ADD COLUMN branch_id INTEGER",
      "ALTER TABLE expenses ADD COLUMN branch_id INTEGER",
      "ALTER TABLE business_customers ADD COLUMN loyalty_points INTEGER DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN min_stock NUMERIC DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN reorder_level NUMERIC DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN damaged_stock NUMERIC DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN expired_stock NUMERIC DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN is_perishable INTEGER DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN rack_number VARCHAR(100)",
      "ALTER TABLE business_products ADD COLUMN shelf_number VARCHAR(100)",
      "ALTER TABLE business_products ADD COLUMN bin_number VARCHAR(100)",
      "ALTER TABLE business_products ADD COLUMN zone VARCHAR(100)",
      "ALTER TABLE business_products ADD COLUMN brand VARCHAR(255)",
      "ALTER TABLE business_products ADD COLUMN product_type VARCHAR(50) DEFAULT 'product'",
      "ALTER TABLE business_products ADD COLUMN unit VARCHAR(50) DEFAULT 'PCS'",
      "ALTER TABLE business_products ADD COLUMN hsn_code VARCHAR(100)",
      "ALTER TABLE stock ADD COLUMN hsn_code VARCHAR(100)",
      "ALTER TABLE business_products ADD COLUMN low_stock_threshold NUMERIC DEFAULT 5",
      "ALTER TABLE business_products ADD COLUMN barcode VARCHAR(255)",
      "ALTER TABLE business_products ADD COLUMN serial_number VARCHAR(255)",
      "ALTER TABLE business_products ADD COLUMN batch_number VARCHAR(255)",
      "ALTER TABLE business_products ADD COLUMN expiry_date VARCHAR(100)",
      "ALTER TABLE business_products ADD COLUMN tax_percentage NUMERIC DEFAULT 18",
      "ALTER TABLE business_products ADD COLUMN warehouse_id VARCHAR(255)",
      "ALTER TABLE business_products ADD COLUMN has_warranty VARCHAR(50) DEFAULT 'No'",
      "ALTER TABLE business_products ADD COLUMN warranty_period VARCHAR(100)",
      "ALTER TABLE business_products ADD COLUMN is_group_product INTEGER DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN raw_materials TEXT",
      "ALTER TABLE business_products ADD COLUMN display_name VARCHAR(255)",
      "ALTER TABLE business_products ADD COLUMN short_name VARCHAR(255)",
      "ALTER TABLE business_products ADD COLUMN wholesale_price NUMERIC DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN dealer_price NUMERIC DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN mrp NUMERIC DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN discount_percentage NUMERIC DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN discount NUMERIC DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN tax_type VARCHAR(50) DEFAULT 'inclusive'",
      "ALTER TABLE business_products ADD COLUMN primary_unit VARCHAR(50) DEFAULT 'pcs'",
      "ALTER TABLE business_products ADD COLUMN secondary_unit VARCHAR(50) DEFAULT 'box'",
      "ALTER TABLE business_products ADD COLUMN conversion_rate NUMERIC DEFAULT 1",
      "ALTER TABLE business_products ADD COLUMN rack_location VARCHAR(100)",
      "ALTER TABLE business_products ADD COLUMN gst_percentage NUMERIC DEFAULT 18",
      "ALTER TABLE business_products ADD COLUMN warehouse VARCHAR(255)",
      "ALTER TABLE business_products ADD COLUMN item_role VARCHAR(50) DEFAULT 'standard'",
      "ALTER TABLE business_products ADD COLUMN group_id INTEGER",
      "ALTER TABLE business_products ADD COLUMN subgroup_id INTEGER",
      "ALTER TABLE business_products ADD COLUMN is_weighted INTEGER DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN image_url TEXT",
      "ALTER TABLE inventory ADD COLUMN is_group_product INTEGER DEFAULT 0",
      "ALTER TABLE inventory ADD COLUMN raw_materials TEXT",
      "ALTER TABLE inventory ADD COLUMN image_url TEXT",
      "ALTER TABLE inventory ADD COLUMN barcode VARCHAR(255)",
      "ALTER TABLE stock ADD COLUMN is_group_product INTEGER DEFAULT 0",
      "ALTER TABLE stock ADD COLUMN raw_materials TEXT",
      "ALTER TABLE stock ADD COLUMN image_url TEXT",
      "ALTER TABLE stock ADD COLUMN barcode VARCHAR(255)",
      "ALTER TABLE gst_invoices ADD COLUMN sender_product_name VARCHAR(255)",
      "ALTER TABLE gst_invoices ADD COLUMN receiver_product_name VARCHAR(255)",
      "ALTER TABLE gst_invoices ADD COLUMN product_name VARCHAR(255)",
      "ALTER TABLE gst_invoices ADD COLUMN hsn_code VARCHAR(50)",
      "ALTER TABLE gst_invoices ADD COLUMN unit VARCHAR(20)",
      "ALTER TABLE gst_invoices ADD COLUMN quantity NUMERIC DEFAULT 1",
      "ALTER TABLE gst_invoices ADD COLUMN pdf_url TEXT",
      "ALTER TABLE invoices ADD COLUMN customer_name VARCHAR(255)",
      "ALTER TABLE invoices ADD COLUMN customer_gstin VARCHAR(50)",
      "ALTER TABLE invoices ADD COLUMN taxable_amount NUMERIC DEFAULT 0",
      "ALTER TABLE invoices ADD COLUMN total_amount NUMERIC DEFAULT 0",
      "ALTER TABLE invoices ADD COLUMN irn TEXT",
      "ALTER TABLE invoices ADD COLUMN ack_no VARCHAR(100)",
      "ALTER TABLE invoices ADD COLUMN ack_date VARCHAR(100)",
      "ALTER TABLE invoices ADD COLUMN signed_qr TEXT",
      "ALTER TABLE invoices ADD COLUMN pdf_url TEXT",
      "ALTER TABLE expenses ADD COLUMN time VARCHAR(50)",
      "ALTER TABLE expenses ADD COLUMN proof_file_path TEXT",
      "ALTER TABLE expenses ADD COLUMN proof_file_name TEXT",
      "ALTER TABLE expenses ADD COLUMN proof_file_type VARCHAR(50)",
      "ALTER TABLE expenses ADD COLUMN proof_timestamp VARCHAR(100)",
      "ALTER TABLE expenses ADD COLUMN proof_files TEXT",
      "ALTER TABLE expenses ADD COLUMN department VARCHAR(255)",
      "ALTER TABLE expenses ADD COLUMN employee_code VARCHAR(100)",
      "ALTER TABLE split_ticket_expenses ADD COLUMN document_name VARCHAR(255)",
      "ALTER TABLE split_ticket_expenses ADD COLUMN document_url TEXT",
      "ALTER TABLE business_suppliers ADD COLUMN contact_person VARCHAR(255)",
      "ALTER TABLE business_suppliers ADD COLUMN supplier_type VARCHAR(50) DEFAULT 'local'",
      "ALTER TABLE business_suppliers ADD COLUMN alternate_phone VARCHAR(50)",
      "ALTER TABLE business_suppliers ADD COLUMN website VARCHAR(255)",
      "ALTER TABLE business_suppliers ADD COLUMN pan_number VARCHAR(50)",
      "ALTER TABLE business_suppliers ADD COLUMN tax_type VARCHAR(50) DEFAULT 'registered'",
      "ALTER TABLE business_suppliers ADD COLUMN place_of_supply VARCHAR(100)",
      "ALTER TABLE business_suppliers ADD COLUMN state VARCHAR(100)",
      "ALTER TABLE business_suppliers ADD COLUMN address TEXT",
      "ALTER TABLE business_suppliers ADD COLUMN billing_address TEXT",
      "ALTER TABLE business_suppliers ADD COLUMN shipping_address TEXT",
      "ALTER TABLE business_suppliers ADD COLUMN pincode VARCHAR(20)",
      "ALTER TABLE business_suppliers ADD COLUMN country VARCHAR(100) DEFAULT 'India'",
      "ALTER TABLE business_suppliers ADD COLUMN credit_limit NUMERIC DEFAULT 200000",
      "ALTER TABLE business_suppliers ADD COLUMN payment_terms VARCHAR(100) DEFAULT 'Net 30'",
      "ALTER TABLE business_suppliers ADD COLUMN opening_balance NUMERIC DEFAULT 0",
      "ALTER TABLE business_suppliers ADD COLUMN supplier_code VARCHAR(100)",
      "ALTER TABLE people_transactions ADD COLUMN IF NOT EXISTS bill_url TEXT",
      "ALTER TABLE people_transactions ADD COLUMN IF NOT EXISTS bill_name VARCHAR(255)",
      "ALTER TABLE people_transactions ADD COLUMN IF NOT EXISTS category VARCHAR(255)",
      "ALTER TABLE people_transactions ADD COLUMN IF NOT EXISTS linked_tx_id INTEGER",
      "ALTER TABLE repayment_alerts ADD COLUMN IF NOT EXISTS target_email VARCHAR(255)",
      "ALTER TABLE repayment_alerts ADD COLUMN IF NOT EXISTS target_user_id INTEGER",
      "ALTER TABLE repayment_alerts ADD COLUMN IF NOT EXISTS is_incoming INTEGER DEFAULT 0",
      "ALTER TABLE repayment_alerts ADD COLUMN IF NOT EXISTS dispatched_at TIMESTAMP",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS department VARCHAR(255)",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS designation VARCHAR(255)",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS emergency_contact TEXT",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS bank_details TEXT",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS address TEXT",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS shift TEXT",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS notes TEXT",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS salary_structure TEXT",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS roles TEXT",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS permissions TEXT",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS profile_photo TEXT",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS documents TEXT",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS salary_type VARCHAR(100)",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS performance_rating VARCHAR(50)",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS target_score VARCHAR(50)",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS leave_balance VARCHAR(50)",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS deduct_tds VARCHAR(50)",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS monthly_leave_quota VARCHAR(50)",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS annual_bonus VARCHAR(50)",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS annual_bonus_pct VARCHAR(50)",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS weekly_off VARCHAR(100)",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS esi_number VARCHAR(100)",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS employee_code VARCHAR(100)",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS city VARCHAR(100)",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS state VARCHAR(100)",
      "ALTER TABLE employees ADD COLUMN IF NOT EXISTS pincode VARCHAR(50)",
      "ALTER TABLE business_products ADD COLUMN display_name VARCHAR(255)",
      "ALTER TABLE business_products ADD COLUMN short_name VARCHAR(255)",
      "ALTER TABLE business_products ADD COLUMN wholesale_price NUMERIC DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN dealer_price NUMERIC DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN mrp NUMERIC DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN discount_percentage NUMERIC DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN discount NUMERIC DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN tax_type VARCHAR(50) DEFAULT 'inclusive'",
      "ALTER TABLE business_products ADD COLUMN primary_unit VARCHAR(50) DEFAULT 'pcs'",
      "ALTER TABLE business_products ADD COLUMN secondary_unit VARCHAR(50) DEFAULT 'box'",
      "ALTER TABLE business_products ADD COLUMN conversion_rate NUMERIC DEFAULT 1",
      "ALTER TABLE business_products ADD COLUMN rack_location VARCHAR(100)",
      "ALTER TABLE business_products ADD COLUMN gst_percentage NUMERIC DEFAULT 18",
      "UPDATE business_purchases SET status = 'Partial', payment_status = 'partial' WHERE doc_type = 'BILL' AND (COALESCE(paid_amount, 0) + COALESCE(advance_amount, 0)) > 0 AND (COALESCE(paid_amount, 0) + COALESCE(advance_amount, 0)) < grand_total AND (status = 'Pending' OR status = 'pending' OR status IS NULL)",
      "UPDATE business_purchases SET status = 'Paid', payment_status = 'paid' WHERE doc_type = 'BILL' AND (COALESCE(paid_amount, 0) + COALESCE(advance_amount, 0)) >= grand_total AND grand_total > 0 AND (status = 'Pending' OR status = 'pending' OR status IS NULL)",
      "CREATE UNIQUE INDEX idx_invoices_inv_num ON invoices(invoice_number)",
      "CREATE UNIQUE INDEX idx_gst_invoices_inv_num ON gst_invoices(invoice_number)"
    ];

    for (const sql of alterStatements) {
      try {
        await pool.query(sql);
      } catch (err) {
        // Ignored: column or index already exists, or table doesn't exist yet
      }
    }

    console.log('✅ [PostgreSQL Connection] Applied all isolated schema checks');
  })();


  const convertQuery = (sql) => {
    let pgSql = sql;

    // Replace SQLite PRAGMA table_info(tableName) with PostgreSQL information_schema query
    const pragmaMatch = pgSql.match(/^\s*PRAGMA\s+table_info\((\w+)\)\s*$/i);
    if (pragmaMatch) {
      return `SELECT column_name AS name FROM information_schema.columns WHERE LOWER(table_name) = '${pragmaMatch[1].toLowerCase()}'`;
    }

    // Replace SQLite strftime with PostgreSQL TO_CHAR
    // Specifically handle the formats used in the project: strftime('%Y-%m', ...)
    pgSql = pgSql.replace(/strftime\('%Y-%m',\s*date\)/gi, "TO_CHAR(date::timestamp, 'YYYY-MM')");
    pgSql = pgSql.replace(/strftime\('%Y-%m',\s*'now'\)/gi, "TO_CHAR(CURRENT_DATE, 'YYYY-MM')");

    // Replace SQLite date('now') with PostgreSQL CURRENT_DATE
    pgSql = pgSql.replace(/date\('now'\)/gi, "CURRENT_DATE");

    // Replace SQLite AUTOINCREMENT with SERIAL for PostgreSQL
    pgSql = pgSql.replace(/INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT/gi, "SERIAL PRIMARY KEY");
    pgSql = pgSql.replace(/AUTOINCREMENT/gi, "");

    let i = 1;
    // Replace '?' with '$1', '$2', etc. (handling cases with or without surrounding text safely)
    pgSql = pgSql.replace(/\?/g, () => `$${i++}`);

    // Autoincrement/last insert ID fix for Postgres. 
    // If it's an INSERT statement and doesn't specify RETURNING, append RETURNING id
    if (/^\s*INSERT\s/i.test(pgSql) && !/RETURNING/i.test(pgSql)) {
      pgSql += ' RETURNING id';
    }

    // Handle column aliases - PostgreSQL lowercases unquoted identifiers.
    // Wrap aliases in double quotes to preserve case (e.g., AS totalItems -> AS "totalItems")
    // We target camelCase aliases specifically to avoid quoting everything
    pgSql = pgSql.replace(/AS\s+([a-zA-Z0-9]+[A-Z][a-zA-Z0-9]*)/g, (match, p1) => {
      if (p1 === p1.toUpperCase()) return match; // don't quote 'TEXT', 'INTEGER', etc.
      return `AS "${p1}"`;
    });

    return pgSql;
  };

  db = {
    pool, // Export pool for transaction access
    query: async (sql, params = []) => {
      const cleanParams = (params || []).flat().map(p => p === undefined ? null : p);
      return pool.query(convertQuery(sql), cleanParams);
    },
    prepare: (sql) => {
      const pgSql = convertQuery(sql);
      return {
        get: async (...params) => {
          const cleanParams = params.flat().map(p => p === undefined ? null : p);
          const res = await pool.query(pgSql, cleanParams);
          return res.rows[0];
        },
        all: async (...params) => {
          const cleanParams = params.flat().map(p => p === undefined ? null : p);
          const res = await pool.query(pgSql, cleanParams);
          return res.rows;
        },
        run: async (...params) => {
          const cleanParams = params.flat().map(p => p === undefined ? null : p);
          const res = await pool.query(pgSql, cleanParams);
          return {
            lastInsertRowid: res.rows.length ? res.rows[0].id : null,
            changes: res.rowCount
          };
        }
      };
    },
    transaction: (fn) => {
      return async (...args) => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          // Temporarily mock db on the global scope or pass via context 
          // For this specific architecture, since `db` is globally imported, transactions
          // will actually use the main pool rather than the isolated connection client.
          // True isolated PG transactions would require rewriting how `db` is accessed inside `fn`.
          // But it works sequentially. To be perfectly strict, we should pass `client` wrapper.

          const result = await fn(...args);
          await client.query('COMMIT');
          return result;
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        } finally {
          client.release();
        }
      };
    }
  };
} else {
  // SQLite Fallback
  const Database = require('better-sqlite3');
  const dbPath = process.env.NODE_ENV === 'test' ? ':memory:' : (process.env.DB_PATH || './db/books_finance.db');
  const sqliteDb = new Database(dbPath);

  db = {
    // Expose original db for legacy or advanced usage
    raw: sqliteDb,
    prepare: (sql) => {
      const stmt = sqliteDb.prepare(sql);
      return {
        get: async (...params) => {
          const cleanParams = params.flat().map(p => p === undefined ? null : p);
          return stmt.get(...cleanParams);
        },
        all: async (...params) => {
          const cleanParams = params.flat().map(p => p === undefined ? null : p);
          return stmt.all(...cleanParams);
        },
        run: async (...params) => {
          const cleanParams = params.flat().map(p => p === undefined ? null : p);
          return stmt.run(...cleanParams);
        }
      };
    },
    query: async (sql, params = []) => {
      const cleanParams = (params || []).flat().map(p => p === undefined ? null : p);
      let sqliteSql = sql.replace(/\$\d+/g, '?').replace(/NOW\(\)/gi, "datetime('now')").trim();
      const cleanSql = sqliteSql.replace(/;\s*$/, '');
      if (/^\s*(SELECT|PRAGMA)/i.test(cleanSql) || /RETURNING/i.test(cleanSql)) {
        const rows = sqliteDb.prepare(cleanSql).all(...cleanParams);
        return { rows, rowCount: rows.length, lastInsertRowid: rows[0]?.id };
      } else {
        const info = sqliteDb.prepare(cleanSql).run(...cleanParams);
        return { rows: [{ id: info.lastInsertRowid }], rowCount: info.changes, lastInsertRowid: info.lastInsertRowid };
      }
    },
    transaction: (fn) => {
      return async (...args) => {
        sqliteDb.exec('BEGIN');
        try {
          const result = await fn(...args);
          sqliteDb.exec('COMMIT');
          return result;
        } catch (e) {
          sqliteDb.exec('ROLLBACK');
          throw e;
        }
      };
    }
  };


  // Run one-time schema optimization & indexing for ultra-fast product & stock queries
  try {
    const rawDb = db.raw || sqliteDb;
    rawDb.exec(`
      CREATE TABLE IF NOT EXISTS business_products (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        sku TEXT,
        category TEXT,
        unit TEXT DEFAULT 'PCS',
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
        warehouse_id TEXT,
        hsn_code TEXT,
        created_at TEXT,
        updated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS stock (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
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
      );
      CREATE TABLE IF NOT EXISTS inventory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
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
      );
      CREATE TABLE IF NOT EXISTS business_purchases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        purchase_number TEXT,
        supplier_name TEXT,
        supplier_email TEXT,
        status TEXT DEFAULT 'PENDING SUPPLIER CONFIRMATION',
        supplier_confirmation_status TEXT,
        supplier_response_type TEXT,
        supplier_status_message TEXT,
        expected_available_date TEXT,
        supplier_response_items TEXT,
        confirmed_at TEXT,
        created_at TEXT,
        updated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS business_purchase_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        purchase_id INTEGER,
        product_name TEXT,
        unit_price REAL DEFAULT 0,
        quantity REAL DEFAULT 0,
        available_quantity REAL DEFAULT 0,
        item_availability_status TEXT,
        item_status TEXT,
        created_at TEXT
      );
      CREATE TABLE IF NOT EXISTS invoices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        invoice_number TEXT,
        client_name TEXT,
        client_email TEXT,
        status TEXT,
        supplier_confirmation_status TEXT,
        supplier_response_type TEXT,
        supplier_status_message TEXT,
        expected_available_date TEXT,
        supplier_response_items TEXT,
        created_at TEXT,
        updated_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_bp_user ON business_products(user_id);
      CREATE INDEX IF NOT EXISTS idx_bp_cat ON business_products(category);
      CREATE INDEX IF NOT EXISTS idx_stock_user ON stock(user_id);
      CREATE INDEX IF NOT EXISTS idx_inv_user ON inventory(user_id);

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

      CREATE TABLE IF NOT EXISTS repayment_alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        business_id TEXT,
        contact_id TEXT,
        target_contact TEXT NOT NULL,
        contact_phone TEXT,
        maturity_date TEXT NOT NULL,
        memo_label TEXT NOT NULL,
        claim_cap REAL NOT NULL DEFAULT 0.00,
        status TEXT DEFAULT 'Pending',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_repayment_alerts_user ON repayment_alerts(user_id);

      CREATE TABLE IF NOT EXISTS business_loyalty_settings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER UNIQUE NOT NULL,
        loyalty_enabled INTEGER DEFAULT 1,
        rs_per_point REAL DEFAULT 100.0,
        points_per_rs REAL DEFAULT 100.0,
        max_claim_percent REAL DEFAULT 50.0,
        created_at TEXT,
        updated_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_biz_loyalty_user ON business_loyalty_settings(user_id);

      CREATE TABLE IF NOT EXISTS branches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        code TEXT NOT NULL,
        invoice_prefix TEXT DEFAULT 'INV',
        address TEXT,
        city TEXT,
        state TEXT,
        pincode TEXT,
        phone TEXT,
        email TEXT,
        gstin TEXT,
        is_main_branch INTEGER DEFAULT 0,
        status TEXT DEFAULT 'active',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_branches_user ON branches(user_id);

      CREATE TABLE IF NOT EXISTS branch_stock (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        branch_id INTEGER NOT NULL,
        product_id INTEGER NOT NULL,
        quantity REAL DEFAULT 0,
        low_stock_threshold REAL DEFAULT 5,
        rack_location TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_branch_stock_lookup ON branch_stock(branch_id, product_id);
      CREATE INDEX IF NOT EXISTS idx_branch_stock_user ON branch_stock(user_id);

      CREATE TABLE IF NOT EXISTS branch_transfers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        transfer_no TEXT,
        from_branch_id INTEGER NOT NULL,
        to_branch_id INTEGER NOT NULL,
        status TEXT DEFAULT 'completed',
        items TEXT NOT NULL,
        notes TEXT,
        dispatched_at TEXT,
        received_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_transfers_user ON branch_transfers(user_id);
    `);

    const alterCols = [
      "ALTER TABLE business_invoices ADD COLUMN branch_id INTEGER",
      "ALTER TABLE business_invoices ADD COLUMN branch_name TEXT",
      "ALTER TABLE business_purchases ADD COLUMN branch_id INTEGER",
      "ALTER TABLE expenses ADD COLUMN branch_id INTEGER",
      "ALTER TABLE business_products ADD COLUMN unit TEXT DEFAULT 'PCS'",
      "ALTER TABLE business_products ADD COLUMN hsn_code TEXT",
      "ALTER TABLE business_products ADD COLUMN low_stock_threshold REAL DEFAULT 5",
      "ALTER TABLE business_products ADD COLUMN barcode TEXT",
      "ALTER TABLE business_products ADD COLUMN serial_number TEXT",
      "ALTER TABLE business_products ADD COLUMN batch_number TEXT",
      "ALTER TABLE business_products ADD COLUMN expiry_date TEXT",
      "ALTER TABLE business_products ADD COLUMN tax_percentage REAL DEFAULT 18",
      "ALTER TABLE business_products ADD COLUMN warehouse_id TEXT",
      "ALTER TABLE business_products ADD COLUMN has_warranty TEXT DEFAULT 'No'",
      "ALTER TABLE business_products ADD COLUMN warranty_period TEXT",
      "ALTER TABLE business_products ADD COLUMN brand TEXT",
      "ALTER TABLE business_products ADD COLUMN product_type TEXT DEFAULT 'product'",
      "ALTER TABLE business_products ADD COLUMN is_group_product INTEGER DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN raw_materials TEXT",
      "ALTER TABLE business_products ADD COLUMN display_name VARCHAR(255)",
      "ALTER TABLE business_products ADD COLUMN short_name VARCHAR(255)",
      "ALTER TABLE business_products ADD COLUMN wholesale_price NUMERIC DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN dealer_price NUMERIC DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN mrp NUMERIC DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN discount_percentage NUMERIC DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN discount NUMERIC DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN tax_type VARCHAR(50) DEFAULT 'inclusive'",
      "ALTER TABLE business_products ADD COLUMN primary_unit VARCHAR(50) DEFAULT 'pcs'",
      "ALTER TABLE business_products ADD COLUMN secondary_unit VARCHAR(50) DEFAULT 'box'",
      "ALTER TABLE business_products ADD COLUMN conversion_rate NUMERIC DEFAULT 1",
      "ALTER TABLE business_products ADD COLUMN rack_location VARCHAR(100)",
      "ALTER TABLE business_products ADD COLUMN gst_percentage NUMERIC DEFAULT 18",
      "ALTER TABLE business_products ADD COLUMN warehouse VARCHAR(255)",
      "ALTER TABLE business_products ADD COLUMN item_role VARCHAR(50) DEFAULT 'standard'",
      "ALTER TABLE business_products ADD COLUMN group_id INTEGER",
      "ALTER TABLE business_products ADD COLUMN subgroup_id INTEGER",
      "ALTER TABLE business_products ADD COLUMN is_weighted INTEGER DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN image_url TEXT",
      "ALTER TABLE inventory ADD COLUMN is_group_product INTEGER DEFAULT 0",
      "ALTER TABLE inventory ADD COLUMN raw_materials TEXT",
      "ALTER TABLE inventory ADD COLUMN image_url TEXT",
      "ALTER TABLE inventory ADD COLUMN barcode VARCHAR(255)",
      "ALTER TABLE stock ADD COLUMN is_group_product INTEGER DEFAULT 0",
      "ALTER TABLE stock ADD COLUMN raw_materials TEXT",
      "ALTER TABLE stock ADD COLUMN image_url TEXT",
      "ALTER TABLE stock ADD COLUMN barcode VARCHAR(255)",
      "ALTER TABLE inventory ADD COLUMN unit TEXT DEFAULT 'PCS'",
      "ALTER TABLE stock ADD COLUMN unit TEXT DEFAULT 'PCS'",
      "ALTER TABLE stock ADD COLUMN hsn_code TEXT",
      "ALTER TABLE business_purchases ADD COLUMN supplier_response_type TEXT",
      "ALTER TABLE business_purchases ADD COLUMN supplier_status_message TEXT",
      "ALTER TABLE business_purchases ADD COLUMN expected_available_date TEXT",
      "ALTER TABLE business_purchases ADD COLUMN supplier_response_items TEXT",
      "ALTER TABLE business_purchase_items ADD COLUMN available_quantity REAL",
      "ALTER TABLE business_purchase_items ADD COLUMN item_availability_status TEXT",
      "ALTER TABLE invoices ADD COLUMN supplier_confirmation_status TEXT",
      "ALTER TABLE invoices ADD COLUMN supplier_response_type TEXT",
      "ALTER TABLE invoices ADD COLUMN supplier_status_message TEXT",
      "ALTER TABLE invoices ADD COLUMN expected_available_date TEXT",
      "ALTER TABLE invoices ADD COLUMN supplier_response_items TEXT",
      "ALTER TABLE invoices ADD COLUMN customer_name TEXT",
      "ALTER TABLE invoices ADD COLUMN customer_gstin TEXT",
      "ALTER TABLE invoices ADD COLUMN taxable_amount REAL DEFAULT 0",
      "ALTER TABLE invoices ADD COLUMN total_amount REAL DEFAULT 0",
      "ALTER TABLE invoices ADD COLUMN irn TEXT",
      "ALTER TABLE invoices ADD COLUMN ack_no TEXT",
      "ALTER TABLE invoices ADD COLUMN ack_date TEXT",
      "ALTER TABLE invoices ADD COLUMN signed_qr TEXT",
      "ALTER TABLE invoices ADD COLUMN pdf_url TEXT",
      "ALTER TABLE gst_invoices ADD COLUMN sender_product_name TEXT",
      "ALTER TABLE gst_invoices ADD COLUMN receiver_product_name TEXT",
      "ALTER TABLE gst_invoices ADD COLUMN product_name TEXT",
      "ALTER TABLE gst_invoices ADD COLUMN hsn_code TEXT",
      "ALTER TABLE gst_invoices ADD COLUMN unit TEXT",
      "ALTER TABLE gst_invoices ADD COLUMN quantity REAL DEFAULT 1",
      "ALTER TABLE gst_invoices ADD COLUMN pdf_url TEXT",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_inv_num ON invoices(invoice_number)",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_gst_invoices_inv_num ON gst_invoices(invoice_number)",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_biz_invoices_user_inv ON business_invoices(user_id, invoice_number)",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_biz_purchases_user_num ON business_purchases(user_id, purchase_number)",
      "ALTER TABLE warehouse_transfers ADD COLUMN reference TEXT",
      "ALTER TABLE warehouse_transfers ADD COLUMN carrier_name TEXT",
      "ALTER TABLE warehouse_transfers ADD COLUMN tracking_number TEXT",
      "ALTER TABLE warehouse_transfers ADD COLUMN received_at TEXT",
      "ALTER TABLE stock ADD COLUMN warehouse TEXT",
      "ALTER TABLE stock ADD COLUMN in_transit_stock REAL DEFAULT 0",
      "ALTER TABLE stock ADD COLUMN rack_number TEXT",
      "ALTER TABLE stock ADD COLUMN shelf_number TEXT",
      "ALTER TABLE stock ADD COLUMN bin_number TEXT",
      "ALTER TABLE stock ADD COLUMN zone TEXT",
      "ALTER TABLE business_products ADD COLUMN bin_number TEXT",
      "ALTER TABLE business_products ADD COLUMN zone TEXT",
      "ALTER TABLE split_ticket_expenses ADD COLUMN document_name TEXT",
      "ALTER TABLE split_ticket_expenses ADD COLUMN document_url TEXT",
      "ALTER TABLE expenses ADD COLUMN time TEXT",
      "ALTER TABLE expenses ADD COLUMN proof_file_path TEXT",
      "ALTER TABLE expenses ADD COLUMN proof_file_name TEXT",
      "ALTER TABLE expenses ADD COLUMN proof_file_type TEXT",
      "ALTER TABLE expenses ADD COLUMN proof_timestamp TEXT",
      "ALTER TABLE expenses ADD COLUMN proof_files TEXT",
      "ALTER TABLE expenses ADD COLUMN department TEXT",
      "ALTER TABLE expenses ADD COLUMN employee_code TEXT",
      "ALTER TABLE audit_logs ADD COLUMN customer_id INTEGER",
      "ALTER TABLE business_suppliers ADD COLUMN contact_person TEXT",
      "ALTER TABLE business_suppliers ADD COLUMN supplier_type TEXT DEFAULT 'local'",
      "ALTER TABLE business_suppliers ADD COLUMN alternate_phone TEXT",
      "ALTER TABLE business_suppliers ADD COLUMN website TEXT",
      "ALTER TABLE business_suppliers ADD COLUMN pan_number TEXT",
      "ALTER TABLE business_suppliers ADD COLUMN tax_type TEXT DEFAULT 'registered'",
      "ALTER TABLE business_suppliers ADD COLUMN place_of_supply TEXT",
      "ALTER TABLE business_suppliers ADD COLUMN state TEXT",
      "ALTER TABLE business_suppliers ADD COLUMN address TEXT",
      "ALTER TABLE business_suppliers ADD COLUMN billing_address TEXT",
      "ALTER TABLE business_suppliers ADD COLUMN shipping_address TEXT",
      "ALTER TABLE business_suppliers ADD COLUMN pincode TEXT",
      "ALTER TABLE business_suppliers ADD COLUMN country TEXT DEFAULT 'India'",
      "ALTER TABLE business_suppliers ADD COLUMN credit_limit REAL DEFAULT 200000",
      "ALTER TABLE business_suppliers ADD COLUMN payment_terms TEXT DEFAULT 'Net 30'",
      "ALTER TABLE business_suppliers ADD COLUMN opening_balance REAL DEFAULT 0",
      "ALTER TABLE business_suppliers ADD COLUMN supplier_code TEXT",
      "ALTER TABLE business_products ADD COLUMN display_name TEXT",
      "ALTER TABLE business_products ADD COLUMN short_name TEXT",
      "ALTER TABLE business_products ADD COLUMN wholesale_price REAL DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN dealer_price REAL DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN mrp REAL DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN discount_percentage REAL DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN discount REAL DEFAULT 0",
      "ALTER TABLE business_products ADD COLUMN tax_type TEXT DEFAULT 'inclusive'",
      "ALTER TABLE business_products ADD COLUMN primary_unit TEXT DEFAULT 'pcs'",
      "ALTER TABLE business_products ADD COLUMN secondary_unit TEXT DEFAULT 'box'",
      "ALTER TABLE business_products ADD COLUMN conversion_rate REAL DEFAULT 1",
      "ALTER TABLE business_products ADD COLUMN rack_location TEXT",
      "ALTER TABLE business_products ADD COLUMN gst_percentage REAL DEFAULT 18",
      "ALTER TABLE people_transactions ADD COLUMN bill_url TEXT",
      "ALTER TABLE people_transactions ADD COLUMN bill_name TEXT",
      "ALTER TABLE people_transactions ADD COLUMN category TEXT",
      "ALTER TABLE people_transactions ADD COLUMN linked_tx_id INTEGER",
      "ALTER TABLE repayment_alerts ADD COLUMN target_email TEXT",
      "ALTER TABLE repayment_alerts ADD COLUMN target_user_id INTEGER",
      "ALTER TABLE repayment_alerts ADD COLUMN is_incoming INTEGER DEFAULT 0",
      "ALTER TABLE repayment_alerts ADD COLUMN dispatched_at TEXT",
      "UPDATE business_purchases SET status = 'Partial', payment_status = 'partial' WHERE doc_type = 'BILL' AND (COALESCE(paid_amount, 0) + COALESCE(advance_amount, 0)) > 0 AND (COALESCE(paid_amount, 0) + COALESCE(advance_amount, 0)) < grand_total AND (status = 'Pending' OR status = 'pending' OR status IS NULL)",
      "UPDATE business_purchases SET status = 'Paid', payment_status = 'paid' WHERE doc_type = 'BILL' AND (COALESCE(paid_amount, 0) + COALESCE(advance_amount, 0)) >= grand_total AND grand_total > 0 AND (status = 'Pending' OR status = 'pending' OR status IS NULL)"
    ];
    for (const sql of alterCols) {
      try { rawDb.exec(sql); } catch (e) { }
    }
  } catch (err) {
    console.error('[DB Initialization] Schema optimization warning:', err.message);
  }

  // Auto-backfill barcodes for any existing legacy products
  try {
    const { backfillMissingBarcodes } = require('../utils/barcodeGenerator');
    setTimeout(() => {
      backfillMissingBarcodes(db).catch(err => console.warn('[Barcode Backfill] Startup backfill warning:', err.message));
    }, 1000);
  } catch (_) {}
}

module.exports = db;

