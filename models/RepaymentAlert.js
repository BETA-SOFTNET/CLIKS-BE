const db = require('../db/connection');

let tableEnsured = false;

const isPostgres = (process.env.DB_TYPE || '').toLowerCase() === 'postgres';

async function ensureTable() {
  if (tableEnsured) return;
  try {
    if (isPostgres) {
      await db.query(`
        CREATE TABLE IF NOT EXISTS repayment_alerts (
          id SERIAL PRIMARY KEY,
          user_id VARCHAR(255) NOT NULL,
          business_id VARCHAR(255),
          contact_id VARCHAR(255),
          target_contact VARCHAR(255) NOT NULL,
          contact_phone VARCHAR(50),
          target_email VARCHAR(255),
          target_user_id INTEGER,
          is_incoming INTEGER DEFAULT 0,
          dispatched_at TIMESTAMP,
          maturity_date DATE NOT NULL,
          memo_label VARCHAR(255) NOT NULL,
          claim_cap NUMERIC(15, 2) NOT NULL DEFAULT 0.00,
          status VARCHAR(50) DEFAULT 'Pending',
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        )
      `);
      try {
        await db.query(`CREATE INDEX IF NOT EXISTS idx_repayment_alerts_user ON repayment_alerts(user_id)`);
        await db.query(`ALTER TABLE repayment_alerts ADD COLUMN IF NOT EXISTS target_email VARCHAR(255)`);
        await db.query(`ALTER TABLE repayment_alerts ADD COLUMN IF NOT EXISTS target_user_id INTEGER`);
        await db.query(`ALTER TABLE repayment_alerts ADD COLUMN IF NOT EXISTS is_incoming INTEGER DEFAULT 0`);
        await db.query(`ALTER TABLE repayment_alerts ADD COLUMN IF NOT EXISTS dispatched_at TIMESTAMP`);
      } catch (e) {}
    } else {
      if (db.raw && typeof db.raw.exec === 'function') {
        db.raw.exec(`
          CREATE TABLE IF NOT EXISTS repayment_alerts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL,
            business_id TEXT,
            contact_id TEXT,
            target_contact TEXT NOT NULL,
            contact_phone TEXT,
            target_email TEXT,
            target_user_id INTEGER,
            is_incoming INTEGER DEFAULT 0,
            dispatched_at TEXT,
            maturity_date TEXT NOT NULL,
            memo_label TEXT NOT NULL,
            claim_cap REAL NOT NULL DEFAULT 0.00,
            status TEXT DEFAULT 'Pending',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
          );
          CREATE INDEX IF NOT EXISTS idx_repayment_alerts_user ON repayment_alerts(user_id);
        `);
      } else {
        await db.prepare(`
          CREATE TABLE IF NOT EXISTS repayment_alerts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL,
            business_id TEXT,
            contact_id TEXT,
            target_contact TEXT NOT NULL,
            contact_phone TEXT,
            target_email TEXT,
            target_user_id INTEGER,
            is_incoming INTEGER DEFAULT 0,
            dispatched_at TEXT,
            maturity_date TEXT NOT NULL,
            memo_label TEXT NOT NULL,
            claim_cap REAL NOT NULL DEFAULT 0.00,
            status TEXT DEFAULT 'Pending',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
          )
        `).run();
        try {
          await db.prepare(`CREATE INDEX IF NOT EXISTS idx_repayment_alerts_user ON repayment_alerts(user_id)`).run();
        } catch (e) {}
      }
      try { db.prepare(`ALTER TABLE repayment_alerts ADD COLUMN target_email TEXT`).run(); } catch (_) {}
      try { db.prepare(`ALTER TABLE repayment_alerts ADD COLUMN target_user_id INTEGER`).run(); } catch (_) {}
      try { db.prepare(`ALTER TABLE repayment_alerts ADD COLUMN is_incoming INTEGER DEFAULT 0`).run(); } catch (_) {}
      try { db.prepare(`ALTER TABLE repayment_alerts ADD COLUMN dispatched_at TEXT`).run(); } catch (_) {}
    }
    tableEnsured = true;
  } catch (err) {
    console.error('RepaymentAlert table initialization note:', err.message);
  }
}

const RepaymentAlert = {
  ensureTable,

  async create(data) {
    await ensureTable();
    const {
      user_id,
      business_id = null,
      contact_id = null,
      target_contact,
      contact_phone = null,
      target_email = null,
      target_user_id = null,
      is_incoming = 0,
      dispatched_at = null,
      maturity_date,
      memo_label,
      claim_cap = 0,
      status = 'Pending'
    } = data;

    const params = [
      String(user_id),
      business_id ? String(business_id) : null,
      contact_id ? String(contact_id) : null,
      target_contact || 'Contact',
      contact_phone || null,
      target_email || null,
      target_user_id || null,
      is_incoming ? 1 : 0,
      dispatched_at || null,
      maturity_date,
      memo_label || 'Repayment Alert',
      Number(claim_cap) || 0,
      status || 'Pending'
    ];
    const result = await db.prepare(`
      INSERT INTO repayment_alerts (
        user_id, business_id, contact_id, target_contact, contact_phone,
        target_email, target_user_id, is_incoming, dispatched_at,
        maturity_date, memo_label, claim_cap, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(...params);

    const newId = result?.lastInsertRowid || result?.id || null;
    return {
      id: newId,
      user_id: String(user_id),
      business_id,
      contact_id: contact_id ? String(contact_id) : null,
      person_id: contact_id ? String(contact_id) : null,
      target_contact: target_contact || 'Contact',
      person_name: target_contact || 'Contact',
      contact_phone,
      target_email,
      target_user_id,
      is_incoming: is_incoming ? 1 : 0,
      dispatched_at,
      maturity_date,
      due_date: maturity_date,
      memo_label: memo_label || 'Repayment Alert',
      title: memo_label || 'Repayment Alert',
      claim_cap: Number(claim_cap) || 0,
      amount: Number(claim_cap) || 0,
      status: status || 'Pending',
      created_at: new Date().toISOString()
    };
  },

  async getAll(userId) {
    await ensureTable();
    try {
      let userEmail = '';
      try {
        const u = await db.prepare('SELECT email FROM users WHERE id = ?').get(userId);
        userEmail = (u?.email || '').trim().toLowerCase();
      } catch (_) {}

      const rows = await db.prepare(`
        SELECT * FROM repayment_alerts 
        WHERE user_id = ? 
           OR target_user_id = ? 
           OR (target_email IS NOT NULL AND LOWER(target_email) = ?)
        ORDER BY created_at DESC, maturity_date DESC, id DESC
      `).all(String(userId), userId, userEmail);

      // Cache sender names to display properly for incoming alerts
      const senderCache = {};

      const mapped = [];
      for (const r of (rows || [])) {
        const isIncoming = String(r.user_id) !== String(userId);
        let displayName = r.target_contact;
        if (isIncoming) {
          if (!senderCache[r.user_id]) {
            try {
              const sender = await db.prepare('SELECT username, business_name FROM users WHERE id = ?').get(r.user_id);
              senderCache[r.user_id] = sender?.business_name || sender?.username || 'Connected Peer';
            } catch (_) {
              senderCache[r.user_id] = 'Connected Peer';
            }
          }
          displayName = senderCache[r.user_id];
        }

        mapped.push({
          id: r.id,
          user_id: r.user_id,
          business_id: r.business_id,
          contact_id: r.contact_id,
          person_id: r.contact_id,
          target_contact: displayName,
          person_name: displayName,
          sender_name: isIncoming ? senderCache[r.user_id] : null,
          is_incoming: isIncoming ? 1 : 0,
          contact_phone: r.contact_phone,
          target_email: r.target_email,
          target_user_id: r.target_user_id,
          dispatched_at: r.dispatched_at,
          maturity_date: r.maturity_date,
          due_date: r.maturity_date,
          memo_label: r.memo_label,
          title: r.memo_label,
          claim_cap: Number(r.claim_cap) || 0,
          amount: Number(r.claim_cap) || 0,
          status: r.status || 'Pending',
          created_at: r.created_at
        });
      }

      return mapped;
    } catch (e) {
      console.error('Error fetching repayment_alerts:', e.message);
      return [];
    }
  },

  async delete(id, userId) {
    await ensureTable();
    try {
      let userEmail = '';
      try {
        const u = await db.prepare('SELECT email FROM users WHERE id = ?').get(userId);
        userEmail = (u?.email || '').trim().toLowerCase();
      } catch (_) {}

      await db.prepare(`
        DELETE FROM repayment_alerts 
        WHERE id = ? AND (user_id = ? OR target_user_id = ? OR (target_email IS NOT NULL AND LOWER(target_email) = ?))
      `).run(id, String(userId), userId, userEmail);
      return true;
    } catch (e) {
      console.error('Error deleting repayment_alert:', e.message);
      return false;
    }
  },

  async updateStatus(id, userId, status) {
    await ensureTable();
    try {
      let userEmail = '';
      try {
        const u = await db.prepare('SELECT email FROM users WHERE id = ?').get(userId);
        userEmail = (u?.email || '').trim().toLowerCase();
      } catch (_) {}

      await db.prepare(`
        UPDATE repayment_alerts 
        SET status = ? 
        WHERE id = ? AND (user_id = ? OR target_user_id = ? OR (target_email IS NOT NULL AND LOWER(target_email) = ?))
      `).run(status, id, String(userId), userId, userEmail);
      return true;
    } catch (e) {
      console.error('Error updating repayment_alert status:', e.message);
      return false;
    }
  }
};

module.exports = RepaymentAlert;
