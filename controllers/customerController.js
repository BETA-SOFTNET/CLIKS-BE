const db = require('../db/connection');
const { sendSuccess, sendError } = require('../utils/response');
const { logAuditEvent } = require('../utils/auditLogger');
const connectionService = require('../utils/connectionService');
const { validatePhone, validateEmail, validateGstin, validatePan } = require('../utils/globalValidator');

const customerController = {
    lookupCustomerByEmail: async (req, res) => {
        try {
            const queryParam = req.query.query || req.query.email || req.query.phone;
            if (!queryParam || !String(queryParam).trim()) {
                return sendSuccess(res, { exists: false, loyalty_points: 0 });
            }

            const cleanQuery = String(queryParam).trim();
            const emailLower = cleanQuery.toLowerCase();
            const phoneClean = cleanQuery.replace(/\D/g, '');

            let isLoyaltyEnabled = true;
            try {
                const lRow = await db.prepare('SELECT loyalty_enabled FROM business_loyalty_settings WHERE user_id = ?').get(req.user.id);
                if (lRow && (lRow.loyalty_enabled === 0 || lRow.loyalty_enabled === false)) {
                    isLoyaltyEnabled = false;
                }
            } catch (e) {}

            // 1. Search merchant's business_customers table FIRST for merchant context
            let crmCust = null;
            if (cleanQuery.includes('@')) {
                crmCust = await db.prepare('SELECT id, name, email, phone, phone_number, loyalty_points, store_credit, credit_limit FROM business_customers WHERE LOWER(email) = ? AND user_id = ?').get(emailLower, req.user.id);
            } else if (phoneClean && phoneClean.length >= 7) {
                crmCust = await db.prepare('SELECT id, name, email, phone, phone_number, loyalty_points, store_credit, credit_limit FROM business_customers WHERE (REPLACE(REPLACE(phone_number, " ", ""), "-", "") LIKE ? OR REPLACE(REPLACE(phone, " ", ""), "-", "") LIKE ?) AND user_id = ?')
                    .get(`%${phoneClean}%`, `%${phoneClean}%`, req.user.id);
            } else {
                crmCust = await db.prepare('SELECT id, name, email, phone, phone_number, loyalty_points, store_credit, credit_limit FROM business_customers WHERE (LOWER(email) = ? OR LOWER(name) = ?) AND user_id = ?')
                    .get(emailLower, emailLower, req.user.id);
            }

            if (crmCust) {
                let dueBalance = 0;
                try {
                    const dueRow = await db.prepare(
                        'SELECT COALESCE(SUM(due_amount), 0) as total_due FROM business_invoices WHERE user_id = ? AND (customer_id = ? OR (client_email IS NOT NULL AND LOWER(client_email) = ?) OR (client_name IS NOT NULL AND LOWER(client_name) = ?))'
                    ).get(req.user.id, crmCust.id, (crmCust.email || '').toLowerCase(), (crmCust.name || '').toLowerCase());
                    dueBalance = parseFloat(dueRow?.total_due || 0) || 0;
                } catch (e) {}

                const storeCredit = parseFloat(crmCust.store_credit || 0) || 0;
                const creditLimit = parseFloat(crmCust.credit_limit || 0) || 0;

                return sendSuccess(res, {
                    exists: true,
                    user_id: crmCust.id,
                    email: crmCust.email,
                    phone: crmCust.phone_number || crmCust.phone,
                    customer_name: crmCust.name,
                    loyalty_points: isLoyaltyEnabled ? (parseFloat(crmCust.loyalty_points || 0) || 0) : 0,
                    credit_held: dueBalance,
                    outstanding_balance: dueBalance,
                    due_balance: dueBalance,
                    store_credit: storeCredit,
                    credit_limit: creditLimit
                });
            }

            // 2. Search users table for registered CLIKS customer user account as fallback
            let user = null;
            if (cleanQuery.includes('@')) {
                user = await db.prepare('SELECT id, email, username, loyalty_points FROM users WHERE LOWER(email) = ?').get(emailLower);
            } else if (phoneClean && phoneClean.length >= 7) {
                user = await db.prepare('SELECT id, email, username, loyalty_points FROM users WHERE (phone LIKE ? OR phone_number LIKE ?)').get(`%${phoneClean}%`, `%${phoneClean}%`);
            }

            if (user) {
                // Check customer_loyalty_wallets table for live balance
                const wallet = await db.prepare('SELECT points_balance FROM customer_loyalty_wallets WHERE user_id = ?').get(user.id);
                const pts = wallet ? (wallet.points_balance || 0) : (user.loyalty_points || 0);

                let userDueBalance = 0;
                try {
                    const dueRow = await db.prepare(
                        'SELECT COALESCE(SUM(due_amount), 0) as total_due FROM business_invoices WHERE user_id = ? AND ((client_email IS NOT NULL AND LOWER(client_email) = ?) OR (client_name IS NOT NULL AND LOWER(client_name) = ?))'
                    ).get(req.user.id, (user.email || '').toLowerCase(), (user.username || '').toLowerCase());
                    userDueBalance = parseFloat(dueRow?.total_due || 0) || 0;
                } catch (e) {}

                return sendSuccess(res, {
                    exists: true,
                    user_id: user.id,
                    email: user.email,
                    phone: user.phone || user.phone_number,
                    customer_name: user.username,
                    loyalty_points: isLoyaltyEnabled ? (parseFloat(pts || 0) || 0) : 0,
                    credit_held: userDueBalance,
                    outstanding_balance: userDueBalance,
                    due_balance: userDueBalance,
                    store_credit: 0,
                    credit_limit: 0
                });
            }

            return sendSuccess(res, {
                exists: false,
                email: emailLower,
                loyalty_points: 0,
                credit_held: 0,
                outstanding_balance: 0,
                due_balance: 0,
                store_credit: 0,
                credit_limit: 0
            });
        } catch (error) {
            console.error('[Customer Lookup Error]', error);
            return sendError(res, 'Failed to lookup customer by email', 500);
        }
    },

    getCustomers: async (req, res) => {
        try {
            const userId = req.user.id;
            const { q, status, state, page = 1, limit = 50 } = req.query;
            const offset = (parseInt(page) - 1) * parseInt(limit);

            let sql = "SELECT * FROM business_customers WHERE user_id = ?";
            const params = [userId];

            if (q) {
                sql += " AND (name LIKE ? OR company LIKE ? OR email LIKE ? OR phone LIKE ? OR gstin LIKE ?)";
                const searchTerm = `%${q}%`;
                params.push(searchTerm, searchTerm, searchTerm, searchTerm, searchTerm);
            }

            if (status) {
                sql += " AND status = ?";
                params.push(status);
            }

            if (state) {
                sql += " AND state = ?";
                params.push(state);
            }

            // Total count query
            const countSql = sql.replace("SELECT *", "SELECT COUNT(*) as total");
            const totalRes = await db.prepare(countSql).get(...params);
            const total = totalRes ? totalRes.total : 0;

            sql += " ORDER BY id DESC LIMIT ? OFFSET ?";
            params.push(parseInt(limit), offset);

            const customers = await db.prepare(sql).all(...params);
            if (!customers || customers.length === 0) {
                return sendSuccess(res, { customers: [], total, page: parseInt(page), totalPages: Math.ceil(total / parseInt(limit)) }, 'Customers fetched successfully');
            }

            // Batch fetch connections
            let connections = [];
            try {
                connections = await db.prepare('SELECT * FROM customer_connections WHERE business_id = ?').all(userId);
            } catch (e) {}

            const connMapByCustId = new Map();
            const connMapByEmail = new Map();
            (connections || []).forEach(conn => {
                const st = String(conn.status || '').toLowerCase();
                const status = (st === 'accepted' || st === 'connected') ? 'CONNECTED' : (st === 'pending' ? 'PENDING' : 'UNCONNECTED');
                if (conn.business_customer_id) connMapByCustId.set(conn.business_customer_id, status);
                if (conn.customer_email) connMapByEmail.set(String(conn.customer_email).toLowerCase(), status);
            });

            // Batch aggregate sales & due balance
            let salesByEmail = new Map();
            let salesByName = new Map();
            let dueByCustId = new Map();
            let dueByEmail = new Map();
            let dueByName = new Map();
            try {
                const salesRows = await db.prepare(`
                    SELECT customer_id, LOWER(client_email) as email, LOWER(client_name) as name, 
                           SUM(COALESCE(total_amount, amount, 0)) as total_sales,
                           SUM(COALESCE(due_amount, 0)) as total_due
                    FROM business_invoices
                    WHERE user_id = ?
                      AND (status IS NULL OR LOWER(status) NOT IN ('cancelled', 'canceled', 'deleted', 'trash'))
                    GROUP BY customer_id, LOWER(client_email), LOWER(client_name)
                `).all(userId);

                (salesRows || []).forEach(r => {
                    const salesVal = parseFloat(r.total_sales) || 0;
                    const dueVal = parseFloat(r.total_due) || 0;
                    if (r.customer_id) {
                        dueByCustId.set(r.customer_id, (dueByCustId.get(r.customer_id) || 0) + dueVal);
                    }
                    if (r.email) {
                        salesByEmail.set(r.email, (salesByEmail.get(r.email) || 0) + salesVal);
                        dueByEmail.set(r.email, (dueByEmail.get(r.email) || 0) + dueVal);
                    }
                    if (r.name) {
                        salesByName.set(r.name, (salesByName.get(r.name) || 0) + salesVal);
                        dueByName.set(r.name, (dueByName.get(r.name) || 0) + dueVal);
                    }
                });
            } catch (e) {}

            let isLoyaltyEnabled = true;
            try {
                const lRow = await db.prepare('SELECT loyalty_enabled FROM business_loyalty_settings WHERE user_id = ?').get(userId);
                if (lRow && (lRow.loyalty_enabled === 0 || lRow.loyalty_enabled === false)) {
                    isLoyaltyEnabled = false;
                }
            } catch (e) {}

            const normalized = customers.map(c => {
                const phoneVal = c.phone_number || c.phone || '';
                const panVal = c.pan_number || c.pan || '';
                const addrVal = c.billing_address || c.address || '';
                const emailLower = c.email ? String(c.email).toLowerCase().trim() : '';
                const nameLower = c.name ? String(c.name).toLowerCase().trim() : '';

                const connStatus = connMapByCustId.get(c.id) || (emailLower ? connMapByEmail.get(emailLower) : null) || 'UNCONNECTED';
                const totalSales = (emailLower ? salesByEmail.get(emailLower) : 0) || (nameLower ? salesByName.get(nameLower) : 0) || 0;
                const loyaltyPts = isLoyaltyEnabled ? (parseFloat(c.loyalty_points || 0) || 0) : 0;

                const dueFromInvoices = (c.id && dueByCustId.has(c.id))
                    ? dueByCustId.get(c.id)
                    : ((emailLower && dueByEmail.get(emailLower)) || (nameLower && dueByName.get(nameLower)) || 0);
                const openingBal = parseFloat(c.opening_balance) || 0;
                const creditHeld = Math.max(0, dueFromInvoices + (openingBal > 0 ? openingBal : 0));
                const storeCredit = parseFloat(c.store_credit) || 0;
                const creditLimit = parseFloat(c.credit_limit) || 0;

                return {
                    ...c,
                    loyalty_points: loyaltyPts,
                    points: loyaltyPts,
                    phone: phoneVal,
                    phone_number: phoneVal,
                    pan: panVal,
                    pan_number: panVal,
                    address: addrVal,
                    billing_address: addrVal,
                    connection_status: connStatus,
                    connectionStatus: connStatus,
                    total_sales: totalSales,
                    totalSales: totalSales,
                    total_spent: totalSales,
                    credit_held: creditHeld,
                    outstanding_balance: creditHeld,
                    due_balance: dueFromInvoices,
                    current_credit: creditHeld,
                    credit_balance: creditHeld,
                    credit_limit: creditLimit,
                    store_credit: storeCredit
                };
            });

            let b2bRequests = [];
            try {
                const b2bConnectionService = require('../utils/b2bConnectionService');
                const b2bConns = await b2bConnectionService.getConnectionsForUser(userId);
                
                for (const b of (b2bConns || [])) {
                    const isTarget = b.target_user_id === userId || (b.target_email && b.target_email.toLowerCase() === (req.user.email || '').toLowerCase());
                    let otherName = isTarget ? b.requester_business_name : b.target_business_name;
                    const otherEmail = isTarget ? b.requester_email : b.target_email;
                    const otherUserId = isTarget ? b.requester_user_id : b.target_user_id;

                    // Prefer real user full_name / business_name over email prefix
                    try {
                        let uRow = null;
                        if (otherUserId) {
                            uRow = await db.prepare('SELECT full_name, business_name, username FROM users WHERE id = ?').get(otherUserId);
                        } else if (otherEmail) {
                            uRow = await db.prepare('SELECT full_name, business_name, username FROM users WHERE LOWER(email) = LOWER(?)').get(otherEmail);
                        }
                        if (uRow) {
                            const emailPrefix = otherEmail ? String(otherEmail).split('@')[0].toLowerCase() : '';
                            const preferred = uRow.full_name || uRow.business_name || (uRow.username && uRow.username.toLowerCase() !== emailPrefix ? uRow.username : null);
                            if (preferred) otherName = preferred;
                        }
                    } catch (_) {}

                    const existingInNorm = normalized.find(nc => nc.email && nc.email.toLowerCase() === (otherEmail || '').toLowerCase());
                    
                    if (existingInNorm) {
                        if (otherName && existingInNorm.name && existingInNorm.name.toLowerCase() === (otherEmail || '').split('@')[0].toLowerCase()) {
                            existingInNorm.name = otherName;
                        }
                        existingInNorm.b2b_connection_id = b.id;
                        existingInNorm.connection_type = 'Supplier Connection Request';
                        existingInNorm.request_date = b.created_at ? b.created_at.split('T')[0] : '';
                        if (b.status === 'ACCEPTED') {
                            existingInNorm.status = 'Connected';
                            existingInNorm.connection_status = 'CONNECTED';
                            existingInNorm.customer_type = 'ACCEPTED';
                        } else if (b.status === 'REJECTED') {
                            existingInNorm.status = 'Rejected';
                            existingInNorm.connection_status = 'REJECTED';
                            existingInNorm.customer_type = 'REJECTED';
                        } else if (b.status === 'PENDING') {
                            existingInNorm.status = 'PENDING';
                            existingInNorm.connection_status = 'PENDING';
                            existingInNorm.customer_type = 'PENDING';
                        }
                    } else if (isTarget || b.status === 'PENDING') {
                        b2bRequests.push({
                            id: `b2b_${b.id}`,
                            b2b_connection_id: b.id,
                            is_b2b_request: true,
                            customer_code: `B2B-${b.id}`,
                            name: otherName || 'Cliks Partner',
                            business_name: otherName || 'Cliks Partner',
                            email: otherEmail,
                            phone: '',
                            customer_type: b.status,
                            status: b.status === 'ACCEPTED' ? 'Connected' : (b.status === 'REJECTED' ? 'Rejected' : 'PENDING'),
                            connection_status: b.status === 'ACCEPTED' ? 'CONNECTED' : b.status,
                            connection_type: 'Supplier Connection Request',
                            request_date: b.created_at ? b.created_at.split('T')[0] : '',
                            created_at: b.created_at,
                            current_balance: 0,
                            outstanding_balance: 0
                        });
                    }
                }
            } catch (b2bErr) {
                console.warn('[Customer Controller] B2B request merge warning:', b2bErr.message);
            }

            const combinedList = [...b2bRequests, ...normalized];

            return sendSuccess(res, {
                customers: combinedList,
                pagination: {
                    total: combinedList.length,
                    page: parseInt(page),
                    limit: parseInt(limit),
                    totalPages: Math.ceil(combinedList.length / parseInt(limit))
                }
            }, 'Customers fetched successfully');
        } catch (error) {
            console.error('[Customer Controller Error]', error);
            return sendError(res, 'Failed to fetch customers', 500);
        }
    },

    getCustomerById: async (req, res) => {
        try {
            const { id } = req.params;
            const customer = await db.prepare('SELECT * FROM business_customers WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!customer) {
                return sendError(res, 'Customer not found', 404);
            }
            const phoneVal = customer.phone_number || customer.phone || '';
            const panVal = customer.pan_number || customer.pan || '';
            let dueVal = 0;
            try {
                const emailLower = customer.email ? String(customer.email).toLowerCase().trim() : '';
                const nameLower = customer.name ? String(customer.name).toLowerCase().trim() : '';
                const invDue = await db.prepare(`
                    SELECT SUM(COALESCE(due_amount, 0)) as total_due
                    FROM business_invoices
                    WHERE user_id = ?
                      AND (customer_id = ? OR (client_email IS NOT NULL AND LOWER(client_email) = ?) OR (client_name IS NOT NULL AND LOWER(client_name) = ?))
                      AND (status IS NULL OR LOWER(status) NOT IN ('cancelled', 'canceled', 'deleted', 'trash'))
                `).get(req.user.id, customer.id, emailLower, nameLower);
                dueVal = parseFloat(invDue?.total_due) || 0;
            } catch (e) {}

            const openingBal = parseFloat(customer.opening_balance) || 0;
            const creditHeld = Math.max(0, dueVal + (openingBal > 0 ? openingBal : 0));
            const storeCredit = parseFloat(customer.store_credit) || 0;
            const creditLimit = parseFloat(customer.credit_limit) || 0;

            const normalized = {
                ...customer,
                phone: phoneVal,
                phone_number: phoneVal,
                pan: panVal,
                pan_number: panVal,
                address: addrVal,
                billing_address: addrVal,
                credit_held: creditHeld,
                outstanding_balance: creditHeld,
                due_balance: dueVal,
                current_credit: creditHeld,
                credit_balance: creditHeld,
                credit_limit: creditLimit,
                store_credit: storeCredit
            };
            return sendSuccess(res, normalized, 'Customer fetched successfully');
        } catch (error) {
            return sendError(res, 'Failed to fetch customer details', 500);
        }
    },

    createCustomer: async (req, res) => {
        try {
            console.log("=== CREATE CUSTOMER REQUEST ===");
            console.log("Request Body:", JSON.stringify(req.body, null, 2));

            // Self-healing column checks
            const alters = [
                'ALTER TABLE business_customers ADD COLUMN phone_number TEXT',
                'ALTER TABLE business_customers ADD COLUMN pan_number TEXT',
                'ALTER TABLE business_customers ADD COLUMN billing_address TEXT',
                'ALTER TABLE business_customers ADD COLUMN alternate_phone TEXT',
                'ALTER TABLE business_customers ADD COLUMN current_balance REAL DEFAULT 0'
            ];
            for (const sql of alters) {
                try { await db.prepare(sql).run(); } catch (e) {}
            }

            const userId = req.user.id;
            const body = req.body || {};

            const name = (body.name || body.customer_name || body.contact_person || body.business_name || body.company || body.tradeName || body.legalName || '').toString().trim();
            if (!name) {
                return sendError(res, 'Customer name or Business name is required', 400);
            }

            const rawGstin = (body.gstin || body.customer_gstin || '').toString().trim().toUpperCase();
            const rawPhoneDigits = (body.phone_number || body.phone || body.mobile || body.contact || '').toString().replace(/\D/g, '');
            const rawPhone = rawPhoneDigits.length >= 10 ? rawPhoneDigits.slice(-10) : '';
            const rawEmail = (body.email || '').toString().trim().toLowerCase();

            // If GSTIN is provided, phone is optional; otherwise phone is required
            const isPhoneRequired = !rawGstin;
            let phoneErr = null;
            if (isPhoneRequired) {
                phoneErr = validatePhone(rawPhone, true);
            } else if (rawPhoneDigits.length > 0 && rawPhoneDigits !== '91') {
                phoneErr = validatePhone(rawPhone, false);
            }
            if (phoneErr) return sendError(res, phoneErr, 400);

            if (body.email) {
                const emailErr = validateEmail(body.email, false);
                if (emailErr) return sendError(res, emailErr, 400);
                if (!String(body.email).trim().toLowerCase().endsWith('@bnxmail.com')) {
                    return sendError(res, 'Email address must use the @bnxmail.com domain', 400);
                }
            }

            if (rawGstin) {
                const gstinErr = validateGstin(rawGstin, false);
                if (gstinErr) return sendError(res, gstinErr, 400);

                // If customer with same GSTIN already exists, return existing profile cleanly
                const existingGstCust = await db.prepare(
                    'SELECT * FROM business_customers WHERE user_id = ? AND UPPER(gstin) = ?'
                ).get(userId, rawGstin);
                if (existingGstCust) {
                    return sendSuccess(res, existingGstCust, 'Customer with GSTIN already registered', 200);
                }
            }

            if (body.pan || body.pan_number) {
                const panErr = validatePan(body.pan || body.pan_number, false);
                if (panErr) return sendError(res, panErr, 400);
            }

            // Uniqueness validation for phone number and email
            if (rawPhone) {
                const existingPhoneCust = await db.prepare(
                    'SELECT * FROM business_customers WHERE user_id = ? AND (phone = ? OR phone_number = ?)'
                ).get(userId, rawPhone, rawPhone);
                if (existingPhoneCust) {
                    return sendSuccess(res, existingPhoneCust, `Customer already registered with phone (${existingPhoneCust.name})`, 200);
                }
            }

            if (rawEmail) {
                const existingEmailCust = await db.prepare(
                    'SELECT * FROM business_customers WHERE user_id = ? AND LOWER(email) = ?'
                ).get(userId, rawEmail);
                if (existingEmailCust) {
                    return sendSuccess(res, existingEmailCust, `Customer already registered with email (${existingEmailCust.name})`, 200);
                }
            }

            const rawPan = (body.pan_number || body.pan || '').toString().trim().toUpperCase();

            const company = body.company || body.business_name || null;
            const business_name = body.business_name || company || null;
            const contact_person = body.contact_person || name || null;
            const gstin = rawGstin || null;
            const panVal = body.pan_number || body.pan || null;
            const pan = panVal;
            const pan_number = panVal;
            const email = rawEmail || null;
            const phoneVal = rawPhone || null;
            const phone = phoneVal;
            const phone_number = phoneVal;
            const alternate_phone = body.alternate_phone || null;
            const website = body.website || null;
            const customer_type = body.customer_type || null;
            const tax_type = body.tax_type || null;
            const place_of_supply = body.place_of_supply || null;
            const addrVal = body.billing_address || body.address || null;
            const address = addrVal;
            const billing_address = addrVal;
            const shipping_address = body.shipping_address || null;
            const city = body.city || null;
            const state = body.state || null;
            const country = body.country || 'India';
            const pincode = body.pincode || null;
            const opening_balance = parseFloat(body.opening_balance || body.openingBalance) || 0;
            const credit_limit = parseFloat(body.credit_limit || body.creditLimit) || 0;
            const status = body.status || 'Active';
            let customer_code = (body.customer_code || '').toString().trim().toUpperCase();
            if (!customer_code) {
                const prefix = (business_name || company || name || 'CUST').replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 5) || 'CUST';
                let nextSeq = 1;
                try {
                    const existingCodes = await db.prepare(
                        'SELECT customer_code FROM business_customers WHERE user_id = ? AND customer_code LIKE ?'
                    ).all(userId, `${prefix}-%`);
                    if (existingCodes && existingCodes.length > 0) {
                        const regex = new RegExp(`^${prefix}-(\\d+)`, 'i');
                        existingCodes.forEach(r => {
                            const m = (r.customer_code || '').match(regex);
                            if (m && m[1]) {
                                const val = parseInt(m[1], 10);
                                if (!isNaN(val) && val >= nextSeq) nextSeq = val + 1;
                            }
                        });
                    }
                } catch (e) {
                    console.warn('[customerController] Error computing sequential code:', e.message);
                }
                customer_code = `${prefix}-${String(nextSeq).padStart(3, '0')}`;
            }
            const due_days = parseInt(body.due_days) || 30;
            const notes = body.notes || null;
            const preferred_contact = body.preferred_contact || 'WhatsApp';
            const reminder_enabled = body.reminder_enabled !== undefined ? (body.reminder_enabled ? 1 : 0) : 1;
            const loyalty_points = parseInt(body.loyalty_points) || 0;
            const branch_id = body.branch_id ? parseInt(body.branch_id) : null;
            const branch_name = body.branch_name || null;
            const store_credit = parseFloat(body.store_credit || body.storeCredit) || 0;
            const now = new Date().toISOString();

            const sql = `
                INSERT INTO business_customers (
                    user_id, name, company, business_name, contact_person, gstin, pan, pan_number, email, phone, phone_number,
                    alternate_phone, website, customer_type, tax_type, place_of_supply, address, billing_address,
                    shipping_address, city, state, country, pincode, opening_balance, credit_limit, 
                    status, customer_code, due_days, notes, preferred_contact, reminder_enabled, 
                    loyalty_points, branch_id, branch_name, store_credit, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `;

            const params = [
                userId, name, company, business_name, contact_person, gstin, pan, pan_number, email, phone, phone_number,
                alternate_phone, website, customer_type, tax_type, place_of_supply, address, billing_address,
                shipping_address, city, state, country, pincode, opening_balance, credit_limit,
                status, customer_code, due_days, notes, preferred_contact, reminder_enabled,
                loyalty_points, branch_id, branch_name, store_credit, now, now
            ];

            const result = await db.prepare(sql).run(...params);
            const newCustomer = await db.prepare('SELECT * FROM business_customers WHERE id = ?').get(result.lastInsertRowid);
            
            // Sync connection request if email belongs to a CLIKS Website user
            if (email) {
                await connectionService.syncCustomerConnectionOnCreateOrUpdate({
                    business_id: userId,
                    business_customer_id: newCustomer.id,
                    customer_email: email
                });
            }

            const connStatus = await connectionService.getCustomerConnectionStatus(userId, newCustomer.id, email);

            const normalized = {
                ...newCustomer,
                phone: phoneVal,
                phone_number: phoneVal,
                pan: panVal,
                pan_number: panVal,
                address: addrVal,
                billing_address: addrVal,
                connection_status: connStatus,
                connectionStatus: connStatus
            };

            await logAuditEvent(req, {
                action: 'Create Customer',
                module: 'Customers',
                recordId: newCustomer.id,
                newValue: normalized,
                details: `Created customer "${name}"`
            });

            return sendSuccess(res, normalized, 'Customer created successfully', 201);
        } catch (err) {
            console.error("CREATE CUSTOMER ERROR:", err);
            return res.status(500).json({
                success: false,
                message: err.message,
                stack: err.stack
            });
        }
    },

    updateCustomer: async (req, res) => {
        try {
            const { id } = req.params;
            const userId = req.user.id;
            const body = req.body || {};

            let existing = await db.prepare('SELECT * FROM business_customers WHERE id = ? AND user_id = ?').get(id, userId);

            if (!existing) {
                // Fallback lookup by email or phone for this merchant to prevent 404 on ID mismatch
                const inputEmail = body.email || body.client_email || body.customer_email || '';
                const inputPhone = body.phone_number !== undefined ? body.phone_number : (body.phone !== undefined ? body.phone : body.mobile);

                if (inputEmail || inputPhone) {
                    existing = await db.prepare(`
                        SELECT * FROM business_customers 
                        WHERE user_id = ? 
                          AND (
                              (email IS NOT NULL AND LOWER(email) = LOWER(?))
                              OR (phone IS NOT NULL AND phone = ?)
                          )
                        ORDER BY id DESC LIMIT 1
                    `).get(userId, inputEmail, inputPhone || '');
                }
            }

            if (!existing) {
                // If customer is still not found, auto-create customer record for this merchant
                const nameVal = body.name || body.client_name || body.customer_name || (body.email ? body.email.split('@')[0] : 'Customer');
                const emailVal = body.email || body.client_email || null;
                const phoneVal = body.phone_number || body.phone || body.mobile || null;
                const ptsVal = body.loyalty_points || 0;
                const now = new Date().toISOString();

                try {
                    const insRes = await db.prepare(`
                        INSERT INTO business_customers (user_id, name, email, phone, phone_number, loyalty_points, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    `).run(userId, nameVal, emailVal, phoneVal, phoneVal, ptsVal, now, now);
                    existing = await db.prepare('SELECT * FROM business_customers WHERE id = ?').get(insRes.lastInsertRowid);
                } catch (insErr) {}
            }

            const updates = [];
            const params = [];

            const inputPhone = body.phone_number !== undefined ? body.phone_number : (body.phone !== undefined ? body.phone : body.mobile);
            if (inputPhone !== undefined) {
                updates.push('phone = ?');
                params.push(inputPhone);
                updates.push('phone_number = ?');
                params.push(inputPhone);
            }

            const inputPan = body.pan_number !== undefined ? body.pan_number : body.pan;
            if (inputPan !== undefined) {
                updates.push('pan = ?');
                params.push(inputPan);
                updates.push('pan_number = ?');
                params.push(inputPan);
            }

            const inputAddr = body.billing_address !== undefined ? body.billing_address : body.address;
            if (inputAddr !== undefined) {
                updates.push('address = ?');
                params.push(inputAddr);
                updates.push('billing_address = ?');
                params.push(inputAddr);
            }

            if (body.alternate_phone !== undefined) { updates.push('alternate_phone = ?'); params.push(body.alternate_phone); }
            if (body.name !== undefined) { updates.push('name = ?'); params.push(body.name); }
            if (body.email !== undefined) { updates.push('email = ?'); params.push(body.email); }
            if (body.company !== undefined) { updates.push('company = ?'); params.push(body.company); }
            if (body.business_name !== undefined) { updates.push('business_name = ?'); params.push(body.business_name); }
            if (body.contact_person !== undefined) { updates.push('contact_person = ?'); params.push(body.contact_person); }
            if (body.gstin !== undefined) { updates.push('gstin = ?'); params.push(body.gstin); }
            if (body.website !== undefined) { updates.push('website = ?'); params.push(body.website); }
            if (body.customer_type !== undefined) { updates.push('customer_type = ?'); params.push(body.customer_type); }
            if (body.tax_type !== undefined) { updates.push('tax_type = ?'); params.push(body.tax_type); }
            if (body.place_of_supply !== undefined) { updates.push('place_of_supply = ?'); params.push(body.place_of_supply); }
            if (body.shipping_address !== undefined) { updates.push('shipping_address = ?'); params.push(body.shipping_address); }
            if (body.city !== undefined) { updates.push('city = ?'); params.push(body.city); }
            if (body.state !== undefined) { updates.push('state = ?'); params.push(body.state); }
            if (body.pincode !== undefined) { updates.push('pincode = ?'); params.push(body.pincode); }
            if (body.opening_balance !== undefined || body.openingBalance !== undefined) { updates.push('opening_balance = ?'); params.push(parseFloat(body.opening_balance !== undefined ? body.opening_balance : body.openingBalance)); }
            if (body.credit_limit !== undefined || body.creditLimit !== undefined) { updates.push('credit_limit = ?'); params.push(parseFloat(body.credit_limit !== undefined ? body.credit_limit : body.creditLimit)); }
            if (body.status !== undefined) { updates.push('status = ?'); params.push(body.status); }
            if (body.due_days !== undefined) { updates.push('due_days = ?'); params.push(parseInt(body.due_days)); }
            if (body.notes !== undefined) { updates.push('notes = ?'); params.push(body.notes); }
            if (body.preferred_contact !== undefined) { updates.push('preferred_contact = ?'); params.push(body.preferred_contact); }
            if (body.reminder_enabled !== undefined) { updates.push('reminder_enabled = ?'); params.push(body.reminder_enabled ? 1 : 0); }
            if (body.loyalty_points !== undefined) { updates.push('loyalty_points = ?'); params.push(parseInt(body.loyalty_points)); }
            if (body.total_spent !== undefined) { updates.push('total_spent = ?'); params.push(parseFloat(body.total_spent)); }
            if (body.branch_id !== undefined) { updates.push('branch_id = ?'); params.push(body.branch_id ? parseInt(body.branch_id) : null); }
            if (body.branch_name !== undefined) { updates.push('branch_name = ?'); params.push(body.branch_name || null); }
            if (body.store_credit !== undefined || body.storeCredit !== undefined) { updates.push('store_credit = ?'); params.push(parseFloat(body.store_credit !== undefined ? body.store_credit : body.storeCredit) || 0); }

            if (updates.length === 0) return sendError(res, 'No fields to update', 400);

            updates.push('updated_at = ?');
            params.push(new Date().toISOString());
            params.push(existing.id, userId);

            await db.prepare(`
                UPDATE business_customers SET ${updates.join(', ')}
                WHERE id = ? AND user_id = ?
            `).run(...params);

            const updated = await db.prepare('SELECT * FROM business_customers WHERE id = ?').get(existing.id);
            if (updated && updated.email) {
                try {
                    await connectionService.syncCustomerConnectionOnCreateOrUpdate({
                        business_id: userId,
                        business_customer_id: updated.id,
                        customer_email: updated.email
                    });
                } catch (syncErr) {}
            }

            const connStatus = updated ? await connectionService.getCustomerConnectionStatus(userId, updated.id, updated.email) : { status: 'none', is_connected: false };

            const phoneVal = updated.phone_number || updated.phone || '';
            const panVal = updated.pan_number || updated.pan || '';
            const addrVal = updated.billing_address || updated.address || '';
            const normalized = {
                ...updated,
                phone: phoneVal,
                phone_number: phoneVal,
                pan: panVal,
                pan_number: panVal,
                address: addrVal,
                billing_address: addrVal,
                connection_status: connStatus,
                connectionStatus: connStatus
            };

            await logAuditEvent(req, {
                action: 'Update Customer',
                module: 'Customers',
                recordId: id,
                oldValue: existing,
                newValue: normalized,
                details: `Updated customer "${updated.name}"`
            });

            return sendSuccess(res, normalized, 'Customer updated successfully');
        } catch (error) {
            console.error('[Update Customer Error]', error);
            return sendError(res, 'Failed to update customer', 500);
        }
    },

    deleteCustomer: async (req, res) => {
        try {
            const { id } = req.params;
            const userId = req.user.id;

            console.log(`[Delete Customer Debug] Attempting delete for ID: ${id}, User ID: ${userId}`);

            const idStr = String(id).trim();
            const cleanIdStr = idStr.replace(/^(b2b|cust)_/i, '').trim();
            const numId = (!isNaN(Number(cleanIdStr)) && cleanIdStr !== '') ? Number(cleanIdStr) : null;

            let existing = null;

            // 1. Try finding by integer ID in business_customers
            if (numId !== null) {
                try {
                    existing = await db.prepare('SELECT * FROM business_customers WHERE id = ? AND user_id = ?').get(numId, userId);
                } catch (e) {}
            }

            // 2. Try finding by text email if non-numeric string
            if (!existing && isNaN(Number(idStr))) {
                try {
                    existing = await db.prepare('SELECT * FROM business_customers WHERE user_id = ? AND LOWER(email) = ?').get(userId, idStr.toLowerCase());
                } catch (e) {}
            }

            // 3. Delete from customer_connections & b2b_supplier_connections if B2B ID or connection present
            try {
                if (numId !== null) {
                    await db.prepare('DELETE FROM customer_connections WHERE (id = ? OR business_customer_id = ?) AND business_id = ?').run(numId, numId, userId);
                    await db.prepare('DELETE FROM b2b_supplier_connections WHERE (id = ? OR target_user_id = ? OR source_user_id = ?) AND (source_user_id = ? OR target_user_id = ?)').run(numId, numId, numId, userId, userId);
                }
            } catch (connErr) {}

            // 4. Delete from business_customers if found
            if (existing) {
                await db.prepare('DELETE FROM business_customers WHERE id = ? AND user_id = ?').run(existing.id, userId);

                try {
                    await logAuditEvent(req, {
                        action: 'Delete Customer',
                        module: 'Customers',
                        recordId: existing.id,
                        oldValue: existing,
                        details: `Deleted customer "${existing.name}"`
                    });
                } catch (e) {}

                return sendSuccess(res, { id: existing.id }, 'Customer deleted successfully');
            }

            // If it was a B2B connection ID (e.g. b2b_9) or already removed
            return sendSuccess(res, { id }, 'Customer connection deleted successfully');
        } catch (error) {
            console.error('[Delete Customer Error]', error);
            return sendError(res, 'Failed to delete customer', 500);
        }
    },

    respondB2BConnection: async (req, res) => {
        try {
            const b2bConnectionService = require('../utils/b2bConnectionService');
            let { connection_id, action, sender_id, senderId } = req.body;
            if (!action) {
                return sendError(res, 'action is required (ACCEPT or REJECT)', 400);
            }

            let connId = connection_id ? parseInt(connection_id) : null;
            if (!connId && (sender_id || senderId)) {
                const sId = parseInt(sender_id || senderId);
                const found = await db.prepare(`
                    SELECT id FROM b2b_connections
                    WHERE (target_user_id = ? AND requester_user_id = ?)
                       OR (requester_user_id = ? AND target_user_id = ?)
                    ORDER BY id DESC LIMIT 1
                `).get(req.user.id, sId, req.user.id, sId);
                if (found) connId = found.id;
            }

            if (!connId) {
                const latestPending = await db.prepare(`
                    SELECT id FROM b2b_connections
                    WHERE target_user_id = ? AND status = 'PENDING'
                    ORDER BY id DESC LIMIT 1
                `).get(req.user.id);
                if (latestPending) connId = latestPending.id;
            }

            if (!connId) {
                return sendError(res, 'Connection request not found', 404);
            }

            const updated = await b2bConnectionService.respondToConnection({
                user_id: req.user.id,
                connection_id: connId,
                action
            });

            return sendSuccess(res, updated, `B2B connection request ${action}ed successfully`);
        } catch (error) {
            console.error('[B2B Respond Error]', error);
            return sendError(res, error.message || 'Failed to respond to connection request', error.statusCode || 500);
        }
    },

    exportCustomers: async (req, res) => {
        try {
            const list = await db.prepare('SELECT * FROM business_customers WHERE user_id = ? ORDER BY id ASC').all(req.user.id);
            return sendSuccess(res, list, 'Customers exported successfully');
        } catch (error) {
            console.error('[Customer Controller] Error exporting customers:', error);
            return sendError(res, 'Failed to export customers', 500);
        }
    },

    importCustomers: async (req, res) => {
        try {
            const { customers } = req.body;
            const list = Array.isArray(customers) ? customers : (Array.isArray(req.body) ? req.body : []);
            if (!list || list.length === 0) {
                return sendError(res, 'Customers list is required for bulk import', 400);
            }

            const toNum = (val, fallback = 0) => {
                if (val === undefined || val === null || val === '') return fallback;
                const n = Number(val);
                return Number.isNaN(n) ? fallback : n;
            };
            const toNullableInt = (val) => {
                if (val === undefined || val === null || val === '') return null;
                const n = parseInt(val, 10);
                return Number.isNaN(n) ? null : n;
            };
            const toStr = (val, fallback = null) => {
                if (val === undefined || val === null) return fallback;
                const s = String(val).trim();
                return s === '' ? fallback : s;
            };
            const toBoolInt = (val, fallback = 1) => {
                if (val === undefined || val === null || val === '') return fallback;
                if (val === true || val === 1 || val === '1') return 1;
                const s = String(val).trim().toLowerCase();
                if (s === 'false' || s === 'no' || s === '0') return 0;
                if (s === 'true' || s === 'yes' || s === '1') return 1;
                return fallback;
            };

            const userId = req.user.id;
            const now = new Date().toISOString();

            // Self-healing column checks for all extended customer columns
            const alters = [
                'ALTER TABLE business_customers ADD COLUMN phone_number TEXT',
                'ALTER TABLE business_customers ADD COLUMN pan_number TEXT',
                'ALTER TABLE business_customers ADD COLUMN billing_address TEXT',
                'ALTER TABLE business_customers ADD COLUMN alternate_phone TEXT',
                'ALTER TABLE business_customers ADD COLUMN current_balance REAL DEFAULT 0',
                'ALTER TABLE business_customers ADD COLUMN store_credit REAL DEFAULT 0',
                'ALTER TABLE business_customers ADD COLUMN branch_id INTEGER',
                'ALTER TABLE business_customers ADD COLUMN branch_name TEXT'
            ];
            for (const sql of alters) {
                try { await db.prepare(sql).run(); } catch (e) {}
            }

            const importTx = db.transaction(async () => {
                const insertStmt = db.prepare(`
                    INSERT INTO business_customers (
                        user_id, name, email, phone, phone_number, alternate_phone,
                        company, business_name, contact_person, website, customer_type,
                        status, notes, gstin, tax_type, pan, pan_number, place_of_supply,
                        address, billing_address, shipping_address, city, state, pincode, country,
                        opening_balance, outstanding_balance, current_balance, total_spent,
                        credit_limit, store_credit, loyalty_points, due_days,
                        preferred_contact, reminder_enabled, branch_id, branch_name,
                        customer_code, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `);

                for (let idx = 0; idx < list.length; idx++) {
                    const item = list[idx];
                    const name = toStr(item.name || item.customer_name || item.company, 'Imported Customer');
                    const email = toStr(item.email, null);
                    const phone = toStr(item.phone || item.phone_number || item.mobile, null);
                    const phoneNumber = toStr(item.phone_number || item.phone || item.mobile, null);
                    const company = toStr(item.company || item.business_name, null);
                    const businessName = toStr(item.business_name || item.company, null);
                    const panVal = toStr(item.pan || item.pan_number, null);
                    const panNumber = toStr(item.pan_number || item.pan, null);
                    const addressVal = toStr(item.address || item.billing_address, null);
                    const billingAddress = toStr(item.billing_address || item.address, null);
                    const openingBalance = toNum(item.opening_balance ?? item.balance ?? item.outstanding_balance, 0);
                    const outstandingBalance = toNum(item.outstanding_balance ?? item.current_balance ?? item.opening_balance, openingBalance);
                    const currentBalance = toNum(item.current_balance ?? item.outstanding_balance ?? item.opening_balance, outstandingBalance);
                    const loyaltyPoints = parseInt(item.loyalty_points ?? item.points ?? 0, 10) || 0;
                    const customerCode = toStr(item.customer_code, `CUST-${Date.now().toString().slice(-4)}${idx}${Math.floor(Math.random() * 100)}`);

                    await insertStmt.run(
                        userId,
                        name,
                        email,
                        phone,
                        phoneNumber,
                        toStr(item.alternate_phone, null),
                        company,
                        businessName,
                        toStr(item.contact_person, null),
                        toStr(item.website, null),
                        toStr(item.customer_type, 'wholesale'),
                        toStr(item.status, 'Active'),
                        toStr(item.notes, null),
                        toStr(item.gstin, null),
                        toStr(item.tax_type, 'Unregistered'),
                        panVal,
                        panNumber,
                        toStr(item.place_of_supply, null),
                        addressVal,
                        billingAddress,
                        toStr(item.shipping_address, null),
                        toStr(item.city, null),
                        toStr(item.state, null),
                        toStr(item.pincode, null),
                        toStr(item.country, 'India'),
                        openingBalance,
                        outstandingBalance,
                        currentBalance,
                        toNum(item.total_spent, 0),
                        toNum(item.credit_limit, 0),
                        toNum(item.store_credit, 0),
                        loyaltyPoints,
                        toNum(item.due_days, 30),
                        toStr(item.preferred_contact, 'email'),
                        toBoolInt(item.reminder_enabled, 1),
                        toNullableInt(item.branch_id),
                        toStr(item.branch_name, null),
                        customerCode,
                        toStr(item.created_at, now),
                        now
                    );
                }
                return list.length;
            });

            const insertedCount = await importTx();
            return sendSuccess(res, { count: insertedCount }, `${insertedCount} customer(s) imported successfully`);
        } catch (error) {
            console.error('[Customer Controller] Error importing customers:', error);
            return sendError(res, error.message || 'Failed to import customers', 500);
        }
    },

    // GET /api/v1/customers/:id/gdpr-export
    gdprExportCustomer: async (req, res) => {
        try {
            const ownerId = req.user.owner_id || req.user.id;
            const customerId = req.params.id;
            const customer = await db.prepare('SELECT * FROM customers WHERE id = ? AND user_id = ?').get(customerId, ownerId);
            if (!customer) {
                return sendError(res, 'Customer not found', 404);
            }
            const invoices = await db.prepare(
                'SELECT id, invoice_number, date, total_amount, tax_amount, status FROM invoices WHERE user_id = ? AND (customer_id = ? OR client_name = ?)'
            ).all(ownerId, customer.id, customer.name);

            return sendSuccess(res, {
                exported_at: new Date().toISOString(),
                regulation: 'GDPR Art. 15 / Art. 20',
                customer,
                invoices: invoices || []
            }, 'Customer GDPR data exported successfully');
        } catch (error) {
            console.error('[Customer Controller] GDPR Export Error:', error);
            return sendError(res, 'Failed to export customer GDPR data', 500);
        }
    },

    // POST /api/v1/customers/:id/gdpr-erase
    gdprEraseCustomer: async (req, res) => {
        try {
            const ownerId = req.user.owner_id || req.user.id;
            const customerId = req.params.id;
            const customer = await db.prepare('SELECT id, name FROM customers WHERE id = ? AND user_id = ?').get(customerId, ownerId);
            if (!customer) {
                return sendError(res, 'Customer not found', 404);
            }
            const anonName = `GDPR Erased Customer #${customer.id}`;
            const now = new Date().toISOString();
            await db.prepare(
                `UPDATE customers
                 SET name = ?, email = NULL, phone = NULL, gstin = NULL, pan = NULL,
                     billing_address = NULL, shipping_address = NULL, city = NULL, state = NULL,
                     pincode = NULL, notes = 'Anonymized under GDPR Art. 17', updated_at = ?
                 WHERE id = ? AND user_id = ?`
            ).run(anonName, now, customer.id, ownerId);

            return sendSuccess(res, { id: customer.id, anonymized_name: anonName, erased_at: now }, 'Customer personal data anonymized under GDPR Art. 17');
        } catch (error) {
            console.error('[Customer Controller] GDPR Erase Error:', error);
            return sendError(res, 'Failed to anonymize customer data', 500);
        }
    }
};

module.exports = customerController;
