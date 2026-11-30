const db = require('../db/connection');
const { sendSuccess, sendError } = require('../utils/response');
const { paginate } = require('../utils/pagination');

// Middleware: Verify person ownership
const verifyPerson = async (req, res, next) => {
  const person = await db.prepare('SELECT * FROM people WHERE id = ? AND user_id = ?').get(req.params.personId, req.user.id);
  if (!person) return sendError(res, 'Person not found', 404, 'NOT_FOUND');
  next();
};

const getTransactions = async (req, res) => {
  const { page, limit, sort = 'date', order = 'desc', search, type } = req.query;
  let query = 'SELECT * FROM people_transactions WHERE person_id = ? AND user_id = ?';
  const params = [req.params.personId, req.user.id];

  if (type) { query += ' AND type = ?'; params.push(type); }
  if (search) { query += ' AND (description LIKE ? OR category LIKE ?)'; params.push(`%${search}%`, `%${search}%`); }

  const allowedSorts = ['created_at', 'updated_at', 'date', 'amount', 'type'];
  const sortCol = allowedSorts.includes(sort) ? sort : 'date';
  const sortDir = order.toLowerCase() === 'asc' ? 'ASC' : 'DESC';

  query += ` ORDER BY ${sortCol} ${sortDir}, created_at DESC, id DESC`;

  const result = await paginate(query, params, page, limit, db);
  return sendSuccess(res, result.rows, 'People transactions fetched', 200, result.meta);
};

const createTransaction = async (req, res) => {
  const { type, amount, date, description, category, bill_url, bill_name } = req.body;
  if (!type || amount === undefined || !date) return sendError(res, 'Type, amount, and date are required', 400, 'BAD_REQUEST');

  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO people_transactions (person_id, user_id, type, amount, date, description, category, bill_url, bill_name, created_at, updated_at) 
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const info = await stmt.run(
    req.params.personId, 
    req.user.id, 
    type, 
    amount, 
    date, 
    description || null, 
    category || null, 
    bill_url || null, 
    bill_name || null, 
    now, 
    now
  );
  
  const primaryTxId = info.lastInsertRowid;

  // Touch the parent person's updated_at so contact becomes latest active
  try {
    await db.prepare('UPDATE people SET updated_at = ? WHERE id = ? AND user_id = ?').run(now, req.params.personId, req.user.id);
  } catch (touchErr) {}

  // Reciprocal 2-way sync: If the target contact is a registered Cliks user, log reciprocal entry on their side
  try {
    const contact = await db.prepare('SELECT id, name, email, phone FROM people WHERE id = ? AND user_id = ?').get(req.params.personId, req.user.id);
    let targetUser = null;
    if (contact?.email) {
      targetUser = await db.prepare('SELECT id, email, username, business_name FROM users WHERE LOWER(email) = LOWER(?)').get(contact.email.trim());
    }
    if (!targetUser && contact?.phone) {
      targetUser = await db.prepare('SELECT id, email, username, business_name FROM users WHERE phone = ?').get(contact.phone.trim());
    }

    if (targetUser && targetUser.id !== req.user.id) {
      const currentUser = await db.prepare('SELECT id, email, username, business_name, phone FROM users WHERE id = ?').get(req.user.id);
      
      // Find or create reciprocal contact in targetUser's people directory
      let recipientContact = await db.prepare(`
        SELECT id FROM people 
        WHERE user_id = ? AND (LOWER(COALESCE(email, '')) = LOWER(?) OR (phone IS NOT NULL AND phone = ?))
      `).get(targetUser.id, currentUser.email || '', currentUser.phone || '');

      if (!recipientContact) {
        const peerName = currentUser.business_name || currentUser.username || 'Connected Peer';
        const insRes = await db.prepare(`
          INSERT INTO people (user_id, name, email, phone, role_type, relationship, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'friend', 'friend', 'accepted', ?, ?)
        `).run(targetUser.id, peerName, currentUser.email || null, currentUser.phone || null, now, now);
        recipientContact = { id: insRes.lastInsertRowid };
      }

      const reciprocalType = type === 'lent' ? 'borrowed' : (type === 'borrowed' ? 'lent' : type);
      const recipRes = await db.prepare(`
        INSERT INTO people_transactions (person_id, user_id, type, amount, date, description, category, bill_url, bill_name, linked_tx_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        recipientContact.id,
        targetUser.id,
        reciprocalType,
        amount,
        date,
        description || null,
        category || null,
        bill_url || null,
        bill_name || null,
        primaryTxId,
        now,
        now
      );

      // Link primary transaction to reciprocal transaction
      await db.prepare('UPDATE people_transactions SET linked_tx_id = ? WHERE id = ?').run(recipRes.lastInsertRowid, primaryTxId);

      // Send in-app notification to the target user
      try {
        const peerDisplayName = currentUser.business_name || currentUser.username || 'A contact';
        const actionVerb = type === 'lent' ? 'lent you' : 'borrowed from you';
        const notifTitle = 'Global Ledger Entry';
        const notifMsg = `${peerDisplayName} recorded that they ${actionVerb} ₹${Number(amount).toLocaleString('en-IN')}: "${description || 'Peer transaction'}".`;
        await db.prepare(`
          INSERT INTO notifications (user_id, title, message, type, is_read, created_at)
          VALUES (?, ?, ?, 'people_transaction', 0, ?)
        `).run(targetUser.id, notifTitle, notifMsg, now);
      } catch (_) {}
    }
  } catch (syncErr) {
    console.warn('[Reciprocal Ledger Sync Warning]:', syncErr.message);
  }

  const newItem = await db.prepare('SELECT * FROM people_transactions WHERE id = ?').get(primaryTxId);
  return sendSuccess(res, newItem, 'Person transaction created', 201);
};

const getTransaction = async (req, res) => {
  const item = await db.prepare('SELECT * FROM people_transactions WHERE id = ? AND person_id = ? AND user_id = ?').get(req.params.id, req.params.personId, req.user.id);
  if (!item) return sendError(res, 'Person transaction not found', 404, 'NOT_FOUND');
  return sendSuccess(res, item);
};

const updateTransaction = async (req, res) => {
  const item = await db.prepare('SELECT * FROM people_transactions WHERE id = ? AND person_id = ? AND user_id = ?').get(req.params.id, req.params.personId, req.user.id);
  if (!item) return sendError(res, 'Person transaction not found', 404, 'NOT_FOUND');

  const updates = [];
  const params = [];
  const allowedFields = ['type', 'amount', 'date', 'description', 'category', 'bill_url', 'bill_name'];
  
  for (const field of allowedFields) {
    if (req.body[field] !== undefined) {
      updates.push(`${field} = ?`);
      params.push(req.body[field]);
    }
  }

  const now = new Date().toISOString();
  if (updates.length > 0) {
    updates.push('updated_at = ?');
    params.push(now);
    params.push(req.params.id, req.params.personId, req.user.id);
    await db.prepare(`UPDATE people_transactions SET ${updates.join(', ')} WHERE id = ? AND person_id = ? AND user_id = ?`).run(...params);

    // Sync reciprocal linked transaction if present
    if (item.linked_tx_id) {
      try {
        const recipUpdates = [];
        const recipParams = [];
        for (const field of allowedFields) {
          if (req.body[field] !== undefined) {
            if (field === 'type') {
              const flipped = req.body.type === 'lent' ? 'borrowed' : (req.body.type === 'borrowed' ? 'lent' : req.body.type);
              recipUpdates.push('type = ?');
              recipParams.push(flipped);
            } else {
              recipUpdates.push(`${field} = ?`);
              recipParams.push(req.body[field]);
            }
          }
        }
        if (recipUpdates.length > 0) {
          recipUpdates.push('updated_at = ?');
          recipParams.push(now);
          recipParams.push(item.linked_tx_id);
          await db.prepare(`UPDATE people_transactions SET ${recipUpdates.join(', ')} WHERE id = ?`).run(...recipParams);
        }
      } catch (recipErr) {
        console.warn('[Reciprocal Update Warning]:', recipErr.message);
      }
    }
  }
  
  const updatedItem = await db.prepare('SELECT * FROM people_transactions WHERE id = ?').get(req.params.id);
  return sendSuccess(res, updatedItem, 'Person transaction updated');
};

const deleteTransaction = async (req, res) => {
  const item = await db.prepare('SELECT * FROM people_transactions WHERE id = ? AND person_id = ? AND user_id = ?').get(req.params.id, req.params.personId, req.user.id);
  if (!item) return sendError(res, 'Person transaction not found', 404, 'NOT_FOUND');

  // Also remove reciprocal transaction if linked
  if (item.linked_tx_id) {
    try {
      await db.prepare('DELETE FROM people_transactions WHERE id = ?').run(item.linked_tx_id);
    } catch (_) {}
  }
  try {
    await db.prepare('DELETE FROM people_transactions WHERE linked_tx_id = ?').run(req.params.id);
  } catch (_) {}

  await db.prepare('DELETE FROM people_transactions WHERE id = ? AND person_id = ? AND user_id = ?').run(req.params.id, req.params.personId, req.user.id);
  return res.status(204).end();
};

module.exports = { verifyPerson, getTransactions, createTransaction, getTransaction, updateTransaction, deleteTransaction };
