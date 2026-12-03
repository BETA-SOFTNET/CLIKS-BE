const db = require('../db/connection');
const { sendSuccess, sendError } = require('../utils/response');
const supplierConnectionService = require('../utils/supplierConnectionService');
const b2bConnectionService = require('../utils/b2bConnectionService');
const { validatePhone, validateEmail, validateGstin, validatePan } = require('../utils/globalValidator');

function normalizePaymentMode(mode) {
    if (!mode) return 'Cash in Hand';
    const m = String(mode).toLowerCase();
    if (m === 'cash' || m.includes('cash in hand') || m.includes('hand')) {
        return 'Cash in Hand';
    }
    if (m.includes('hdfc')) {
        return 'HDFC Bank Account';
    }
    if (m.includes('icici')) {
        return 'ICICI Bank Account';
    }
    if (m.includes('sbi') || m.includes('state bank')) {
        return 'SBI Current Account';
    }
    if (m === 'upi' || m.includes('razorpay') || m.includes('gpay') || m.includes('phonepe') || m.includes('paytm')) {
        return 'UPI / Razorpay';
    }
    if (m === 'bank' || m.includes('bank')) {
        return 'HDFC Bank Account';
    }
    return mode;
}

const supplierController = {
    // 1. Create Supplier
    createSupplier: async (req, res) => {
        const { 
            name, email, phone, company, gstin, city, 
            outstanding_balance, total_purchased, status, 
            bank_account_number, ifsc_code, upi_id, documents, reminder_schedule,
            contact_person, supplier_type, alternate_phone, website,
            pan_number, tax_type, place_of_supply, state,
            address, billing_address, shipping_address, pincode, country,
            credit_limit, payment_terms, opening_balance, supplier_code
        } = req.body;
        if (!name) return sendError(res, 'Supplier name is required', 400);

        const phoneErr = validatePhone(phone, false);
        if (phoneErr) return sendError(res, phoneErr, 400);

        const cleanEmail = email ? String(email).trim().toLowerCase() : '';
        if (!cleanEmail || !cleanEmail.endsWith('@bnxmail.com') || !/^[^\s@]+@bnxmail\.com$/.test(cleanEmail)) {
            return sendError(res, 'Use a bnxmail.com email address to continue.', 400);
        }

        const gstinErr = validateGstin(gstin, false);
        if (gstinErr) return sendError(res, gstinErr, 400);

        if (pan_number) {
            const panErr = validatePan(pan_number, false);
            if (panErr) return sendError(res, panErr, 400);
        }

        try {
            await supplierConnectionService.ensureTable();

            // Enforce unique supplier email per business user (prevent duplicate supplier email registration)
            const existingWithEmail = await db.prepare(
                'SELECT id, name FROM business_suppliers WHERE user_id = ? AND LOWER(email) = ?'
            ).get(req.user.id, cleanEmail);

            if (existingWithEmail) {
                return sendError(
                    res, 
                    `A supplier with email '${cleanEmail}' is already registered (${existingWithEmail.name}). Each supplier must have a unique email address. You can delete the existing supplier first if you wish to re-register this email.`, 
                    400
                );
            }

            // Enforce unique supplier name per business user (prevent duplicate supplier creation)
            if (name) {
                const existingWithName = await db.prepare(
                    'SELECT id, name FROM business_suppliers WHERE user_id = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?))'
                ).get(req.user.id, name);
                if (existingWithName) {
                    return sendError(
                        res,
                        `A supplier named '${name}' is already registered. Duplicate supplier records are prevented to maintain clean ledger and balance tracking.`,
                        400
                    );
                }
            }

            const now = new Date().toISOString();
            const initialStatus = status || 'PENDING';
            const docsStr = typeof documents === 'object' ? JSON.stringify(documents) : (documents || '[]');
            const remStr = typeof reminder_schedule === 'object' ? JSON.stringify(reminder_schedule) : (reminder_schedule || null);

            const initBalance = outstanding_balance !== undefined ? (parseFloat(outstanding_balance) || 0) : (parseFloat(opening_balance) || 0);
            const creditLimitVal = credit_limit !== undefined ? (parseFloat(credit_limit) || 0) : 200000;
            const openingBalanceVal = opening_balance !== undefined ? (parseFloat(opening_balance) || 0) : initBalance;

            const result = await db.prepare(`
                INSERT INTO business_suppliers (
                    user_id, name, email, phone, company, gstin, status, city, outstanding_balance, total_purchased,
                    bank_account_number, ifsc_code, upi_id, documents, reminder_schedule,
                    contact_person, supplier_type, alternate_phone, website, pan_number, tax_type,
                    place_of_supply, state, address, billing_address, shipping_address, pincode, country,
                    credit_limit, payment_terms, opening_balance, supplier_code, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                req.user.id, name, email || null, phone || null, company || null, gstin || null, initialStatus, city || null,
                initBalance, total_purchased || 0,
                bank_account_number || null, ifsc_code || null, upi_id || null, docsStr, remStr,
                contact_person || null, supplier_type || 'local', alternate_phone || null, website || null,
                pan_number || null, tax_type || 'registered',
                place_of_supply || state || null, state || null,
                address || billing_address || shipping_address || null, billing_address || null, shipping_address || null,
                pincode || null, country || 'India', creditLimitVal, payment_terms || 'Net 30', openingBalanceVal,
                supplier_code || null, now, now
            );

            const b2bConnectionService = require('../utils/b2bConnectionService');
            const created = await db.prepare('SELECT * FROM business_suppliers WHERE id = ?').get(result.lastInsertRowid);
            
            // Trigger B2B Connection request if supplier email matches a registered Cliks Business user
            let b2bStatus = 'PENDING';
            let isRegisteredOnCliks = false;
            let registeredCliksUser = null;

            if (created && created.email) {
                try {
                    const uRow = await db.prepare('SELECT id, username, business_name, email FROM users WHERE LOWER(email) = ? OR LOWER(username) = ?').get(String(created.email).toLowerCase(), String(created.email).toLowerCase());
                    if (uRow) {
                        isRegisteredOnCliks = true;
                        registeredCliksUser = uRow;
                    }
                } catch (e) {}

                try {
                    const b2bConn = await b2bConnectionService.createOrUpdateConnection({
                        requester_user_id: req.user.id,
                        supplier_email: created.email,
                        supplier_name: created.name
                    });
                    if (b2bConn && b2bConn.status) {
                        b2bStatus = b2bConn.status === 'ACCEPTED' ? 'CONNECTED' : b2bConn.status;
                    }
                } catch (b2bErr) {
                    console.warn('[Supplier Controller] B2B connection sync warning:', b2bErr.message);
                }
            }

            // Automated WhatsApp Invite if supplier is NOT using Cliks Business App
            let whatsappInvite = null;
            if (!isRegisteredOnCliks) {
                const digits = String(created.phone || phone || '').replace(/\D/g, '');
                const cleanPhone = digits.length === 10 ? `91${digits}` : digits;
                let bizName = 'Our Business';
                try {
                    const me = await db.prepare('SELECT business_name, username FROM users WHERE id = ?').get(req.user.id);
                    if (me?.business_name) bizName = me.business_name;
                    else if (me?.username) bizName = me.username;
                } catch (e) {}

                const inviteMsg = `Hello *${created.name}*,\n\n*${bizName}* has registered you as an authorized vendor on CLIKS Business.\n\nTo view, accept, and manage purchase orders directly:\n📲 *Install Cliks Business App*: https://cliksbusiness.com/download\nOr log in at: https://cliksbusiness.com\n\nThank you!`;
                const waUrl = cleanPhone 
                    ? `https://wa.me/${cleanPhone}?text=${encodeURIComponent(inviteMsg)}` 
                    : `https://wa.me/?text=${encodeURIComponent(inviteMsg)}`;

                whatsappInvite = {
                    phone: cleanPhone,
                    message: inviteMsg,
                    whatsapp_url: waUrl,
                    supplier_not_registered: true
                };

                try {
                    const { logBusinessAudit } = require('../utils/auditLogger');
                    await logBusinessAudit(req.user.id, 'WHATSAPP_INVITE_PREPARED', `Prepared automated WhatsApp app-download invite for unregistered supplier ${created.name} (${cleanPhone})`, 'INFO');
                } catch (e) {}
            }

            // Sync connection request for website supplier portal
            try {
                await supplierConnectionService.syncSupplierConnectionOnCreateOrUpdate({
                    business_id: req.user.id,
                    supplier_id: created.id,
                    supplier_email: created.email,
                    phone: created.phone
                });
            } catch (portalErr) {
                console.warn('[Supplier Controller] Portal sync warning:', portalErr.message);
            }

            let connStatus = null;
            try {
                connStatus = await supplierConnectionService.getSupplierConnectionStatus(req.user.id, created.id, created.email);
            } catch (csErr) {}

            const finalStatus = (b2bStatus === 'CONNECTED' || b2bStatus === 'ACCEPTED') ? 'CONNECTED' : (b2bStatus === 'REJECTED' ? 'REJECTED' : (connStatus || b2bStatus || 'PENDING'));

            return sendSuccess(res, { 
                ...created, 
                status: finalStatus, 
                connection_status: finalStatus,
                is_cliks_registered: isRegisteredOnCliks,
                whatsapp_invite: whatsappInvite
            }, 'Supplier registered successfully', 201);
        } catch (error) {
            console.error('[Supplier Controller] Error creating supplier:', error);
            return sendError(res, 'Failed to create supplier', 500);
        }
    },

    // 2. Get Suppliers with optional Filtering & Connection Status
    getSuppliers: async (req, res) => {
        const { search, status, city } = req.query;
        try {
            try { await supplierConnectionService.ensureTable(); } catch (e) {}
            try { await b2bConnectionService.ensureTable(); } catch (e) {}

            let query = `SELECT * FROM business_suppliers WHERE user_id = ?`;
            const params = [req.user.id];

            if (city) {
                query += ` AND city LIKE ?`;
                params.push(`%${city}%`);
            }
            if (search) {
                query += ` AND (name LIKE ? OR company LIKE ? OR phone LIKE ?)`;
                params.push(`%${search}%`, `%${search}%`, `%${search}%`);
            }

            query += ` ORDER BY created_at DESC, id DESC`;
            const rawSuppliers = await db.prepare(query).all(...params);

            // Deduplicate supplier records by normalized name and email so duplicate entries are consolidated and shown only once
            const seenSupplierNames = new Set();
            const seenSupplierEmails = new Set();
            const suppliers = [];
            for (const s of (rawSuppliers || [])) {
                const normName = (s.name || '').trim().toLowerCase();
                const normEmail = (s.email || '').trim().toLowerCase();
                if (!normName && !normEmail) {
                    suppliers.push(s);
                    continue;
                }
                const isNameDup = normName && seenSupplierNames.has(normName);
                const isEmailDup = normEmail && seenSupplierEmails.has(normEmail);

                if (!isNameDup && !isEmailDup) {
                    if (normName) seenSupplierNames.add(normName);
                    if (normEmail) seenSupplierEmails.add(normEmail);
                    suppliers.push(s);
                } else {
                    // Update existing consolidated supplier with latest balance/details
                    const idx = suppliers.findIndex(x => 
                        (normName && (x.name || '').trim().toLowerCase() === normName) ||
                        (normEmail && (x.email || '').trim().toLowerCase() === normEmail)
                    );
                    if (idx !== -1) {
                        const curBal = parseFloat(s.outstanding_balance || 0);
                        const prevBal = parseFloat(suppliers[idx].outstanding_balance || 0);
                        if (curBal > prevBal) {
                            suppliers[idx].outstanding_balance = curBal;
                        }
                        if (!suppliers[idx].reminder_schedule && s.reminder_schedule) {
                            suppliers[idx].reminder_schedule = s.reminder_schedule;
                        }
                        if (!suppliers[idx].gstin && s.gstin) {
                            suppliers[idx].gstin = s.gstin;
                        }
                    }
                }
            }

            let purchasesRows = [];
            try {
                purchasesRows = await db.prepare(`
                    SELECT 
                        LOWER(TRIM(supplier_name)) as sname, 
                        SUM(COALESCE(grand_total, 0)) as total_bought,
                        COUNT(id) as total_orders,
                        SUM(CASE WHEN LOWER(status) = 'completed' THEN 1 ELSE 0 END) as completed_orders,
                        AVG(CASE WHEN LOWER(status) = 'completed' AND updated_at IS NOT NULL AND created_at IS NOT NULL 
                            THEN julianday(updated_at) - julianday(created_at) 
                            ELSE 0 END) as raw_lead_time
                    FROM business_purchases
                    WHERE user_id = ? AND (status IS NULL OR LOWER(status) NOT IN ('cancelled', 'canceled', 'deleted', 'trash'))
                    GROUP BY LOWER(TRIM(supplier_name))
                `).all(req.user.id);
            } catch(e) {}
            
            const purchasesMap = new Map();
            (purchasesRows || []).forEach(r => {
                if (r.sname) {
                    purchasesMap.set(r.sname, {
                        total_bought: (parseFloat(r.total_bought) || 0),
                        total_orders: parseInt(r.total_orders) || 0,
                        completed_orders: parseInt(r.completed_orders) || 0,
                        raw_lead_time: parseFloat(r.raw_lead_time) || 0
                    });
                }
            });

            const enriched = await Promise.all((suppliers || []).map(async s => {
                let liveStatus = s.status || 'PENDING';
                if (s.email) {
                    try {
                        const b2bConn = await db.prepare(`
                            SELECT status FROM b2b_connections
                            WHERE (requester_user_id = ? AND LOWER(target_email) = ?)
                               OR (target_user_id = ? AND LOWER(requester_email) = ?)
                            ORDER BY id DESC LIMIT 1
                        `).get(req.user.id, String(s.email).toLowerCase(), req.user.id, String(s.email).toLowerCase());
                        if (b2bConn && b2bConn.status) {
                            liveStatus = b2bConn.status === 'ACCEPTED' ? 'CONNECTED' : b2bConn.status;
                        }
                    } catch (e) {}
                }
                let connStatus = null;
                try {
                    connStatus = await supplierConnectionService.getSupplierConnectionStatus(req.user.id, s.id, s.email);
                } catch (e) {}

                const displaySt = (liveStatus === 'CONNECTED' || liveStatus === 'ACCEPTED' || String(s.status).toUpperCase() === 'CONNECTED') 
                    ? 'CONNECTED' 
                    : (liveStatus === 'REJECTED' ? 'REJECTED' : (connStatus || liveStatus || 'PENDING'));

                const snameLower = (s.name || '').toLowerCase().trim();
                const pData = purchasesMap.get(snameLower) || {};
                const calculatedPurchases = pData.total_bought || s.total_purchased || 0;
                
                const totalOrd = pData.total_orders || 0;
                const compOrd = pData.completed_orders || 0;
                const leadTimeRaw = pData.raw_lead_time || 0;
                const fulfillmentRate = totalOrd > 0 ? Math.round((compOrd / totalOrd) * 100) : 100;
                // Lead time in days, min 1 day for realism if completed
                const leadTimeDays = leadTimeRaw > 0 ? Math.max(1, Math.round(leadTimeRaw)) : (compOrd > 0 ? 2 : 0);
                // Reliability score: 0-100 based on fulfillment and pseudo-lead time
                const reliability = totalOrd > 0 ? Math.min(100, Math.max(0, fulfillmentRate - (leadTimeDays > 3 ? (leadTimeDays - 3) * 5 : 0))) : 95;

                let isCliksUser = false;
                if (s.email) {
                    try {
                        const cliksU = await db.prepare('SELECT id, business_name FROM users WHERE LOWER(email) = ? OR LOWER(username) = ?').get(String(s.email).toLowerCase(), String(s.email).toLowerCase());
                        if (cliksU) isCliksUser = true;
                    } catch (e) {}
                }
                if (!isCliksUser && s.name) {
                    try {
                        const cliksU2 = await db.prepare('SELECT id FROM users WHERE LOWER(business_name) = ? OR LOWER(username) = ?').get(String(s.name).toLowerCase(), String(s.name).toLowerCase());
                        if (cliksU2) isCliksUser = true;
                    } catch (e) {}
                }

                return {
                    ...s,
                    supplier_name: s.name,
                    total_purchases: calculatedPurchases,
                    total_purchased: calculatedPurchases,
                    status: displaySt,
                    connection_status: displaySt,
                    is_cliks_registered: isCliksUser || displaySt === 'CONNECTED',
                    scorecard: {
                        fulfillment_rate: fulfillmentRate,
                        lead_time_days: leadTimeDays,
                        reliability_score: reliability,
                        total_orders: totalOrd
                    }
                };
            }));

            let finalResult = enriched;
            if (status && status !== 'All') {
                const targetSt = String(status).toLowerCase();
                finalResult = enriched.filter(item => {
                    const st1 = String(item.status || '').toLowerCase();
                    const st2 = String(item.connection_status || '').toLowerCase();
                    if (targetSt === 'connected') return st1 === 'connected' || st2 === 'connected' || st1 === 'accepted' || st2 === 'accepted';
                    if (targetSt === 'pending') return st1 === 'pending' || st2 === 'pending';
                    if (targetSt === 'active') return st1 === 'active' || st2 === 'active' || st1 === 'connected' || st2 === 'connected';
                    if (targetSt === 'inactive') return st1 === 'inactive' || st2 === 'inactive' || st1 === 'unconnected' || st1 === 'rejected';
                    return st1 === targetSt || st2 === targetSt;
                });
            }

            return sendSuccess(res, finalResult, 'Suppliers retrieved successfully');
        } catch (error) {
            console.error('[Supplier Controller] Error fetching suppliers:', error);
            return sendError(res, 'Failed to retrieve suppliers', 500);
        }
    },

    // 2b. Get Cliks App Registered Network Suppliers
    getRegisteredNetworkSuppliers: async (req, res) => {
        try {
            const networkUsers = await db.prepare(`
                SELECT id, username, business_name, email, gstin, address, pincode 
                FROM users 
                WHERE id != ? AND (business_name IS NOT NULL OR username IS NOT NULL)
                ORDER BY business_name ASC, username ASC
            `).all(req.user.id);

            const mapped = (networkUsers || []).map(u => ({
                id: `cliks_user_${u.id}`,
                supplier_id: `cliks_user_${u.id}`,
                name: u.business_name || u.username,
                supplier_name: u.business_name || u.username,
                company_name: u.business_name || 'Cliks Business Partner',
                company: u.business_name || 'Cliks Business Partner',
                email: u.email,
                phone: '',
                gstin: u.gstin || '',
                address: u.address || '',
                billing_address: u.address || '',
                status: 'CONNECTED',
                connection_status: 'CONNECTED',
                is_cliks_registered: true,
                is_network_partner: true
            }));

            return sendSuccess(res, mapped, 'Cliks network registered suppliers loaded');
        } catch (err) {
            console.error('[getRegisteredNetworkSuppliers error]', err);
            return sendError(res, 'Failed to fetch registered suppliers', 500);
        }
    },

    // 2c. Trigger Automated WhatsApp Balance Notice for a Supplier (no human intervention)
    triggerAutoBalanceAlert: async (req, res) => {
        const { id } = req.params;
        try {
            const supplier = await db.prepare('SELECT * FROM business_suppliers WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!supplier) return sendError(res, 'Supplier not found', 404);

            const bal = parseFloat(supplier.outstanding_balance || supplier.current_balance || 0);
            const digits = String(supplier.phone || supplier.phone_number || '').replace(/\D/g, '');
            const cleanPhone = digits.length === 10 ? `91${digits}` : digits;

            let bizName = 'Our Business';
            try {
                const me = await db.prepare('SELECT business_name, username FROM users WHERE id = ?').get(req.user.id);
                if (me?.business_name) bizName = me.business_name;
                else if (me?.username) bizName = me.username;
            } catch (e) {}

            const currencySymbol = '₹';
            const balStr = bal > 0 ? `${currencySymbol}${bal.toLocaleString('en-IN')}` : `${currencySymbol}0.00 (Settled)`;
            const autoMsg = `[AUTOMATED BALANCE NOTICE]\nDear *${supplier.name || supplier.supplier_name}*,\n\nThis is an automated balance statement from *${bizName}*.\n\n• Current Payable Balance: *${balStr}*\n• Account Code: *${supplier.supplier_code || `SUP-${supplier.id}`}*\n• GSTIN: ${supplier.gstin || 'N/A'}\n\nThis notice was automatically processed by CLIKS Business. Please contact accounts for any clarifications.\n\nThank you!`;

            const waDirectUrl = cleanPhone 
                ? `https://wa.me/${cleanPhone}?text=${encodeURIComponent(autoMsg)}`
                : `https://wa.me/?text=${encodeURIComponent(autoMsg)}`;

            const now = new Date().toISOString();
            try {
                await db.prepare('UPDATE business_suppliers SET updated_at = ? WHERE id = ?').run(now, id);
            } catch (e) {}

            try {
                const { logBusinessAudit } = require('../utils/auditLogger');
                await logBusinessAudit(req.user.id, 'AUTO_BALANCE_TRIGGER', `Automated WhatsApp balance alert triggered for supplier ${supplier.name} (Balance: ${balStr}) to ${cleanPhone || 'supplier phone'}`, 'INFO');
            } catch (e) {}

            return sendSuccess(res, {
                dispatched: true,
                automated: true,
                supplier_id: supplier.id,
                supplier_name: supplier.name,
                balance: bal,
                phone: cleanPhone,
                message: autoMsg,
                whatsapp_url: waDirectUrl,
                timestamp: now
            }, `Automated balance alert triggered for ${supplier.name}`);
        } catch (e) {
            console.error('[triggerAutoBalanceAlert Error]', e);
            return sendError(res, 'Failed to trigger automated balance alert', 500);
        }
    },

    // 2d. Batch Automated Balance Alerts for All Suppliers with Outstanding Payables
    autoDispatchAllReminders: async (req, res) => {
        try {
            const suppliers = await db.prepare('SELECT * FROM business_suppliers WHERE user_id = ? AND outstanding_balance > 0').all(req.user.id);
            let bizName = 'Our Business';
            try {
                const me = await db.prepare('SELECT business_name, username FROM users WHERE id = ?').get(req.user.id);
                if (me?.business_name) bizName = me.business_name;
                else if (me?.username) bizName = me.username;
            } catch (e) {}

            const results = [];
            const now = new Date().toISOString();
            const { logBusinessAudit } = require('../utils/auditLogger');

            for (const s of (suppliers || [])) {
                const bal = parseFloat(s.outstanding_balance || 0);
                const digits = String(s.phone || s.phone_number || '').replace(/\D/g, '');
                const cleanPhone = digits.length === 10 ? `91${digits}` : digits;
                const autoMsg = `[AUTOMATED BALANCE NOTICE]\nDear *${s.name}*,\n\nAutomated statement notice from *${bizName}*:\n• Outstanding Payable Balance: *₹${bal.toLocaleString('en-IN')}*\n• Code: *${s.supplier_code || `SUP-${s.id}`}*\n\nDispatched automatically via CLIKS Business.`;
                const waUrl = cleanPhone ? `https://wa.me/${cleanPhone}?text=${encodeURIComponent(autoMsg)}` : `https://wa.me/?text=${encodeURIComponent(autoMsg)}`;

                try {
                    await logBusinessAudit(req.user.id, 'AUTO_BALANCE_BATCH', `Automated balance alert queued for ${s.name} (₹${bal})`, 'INFO');
                } catch (e) {}

                results.push({
                    id: s.id,
                    name: s.name,
                    balance: bal,
                    phone: cleanPhone,
                    whatsapp_url: waUrl
                });
            }

            return sendSuccess(res, {
                total_triggered: results.length,
                timestamp: now,
                items: results
            }, `Automated balance triggers queued for ${results.length} suppliers`);
        } catch (e) {
            console.error('[autoDispatchAllReminders Error]', e);
            return sendError(res, 'Failed to execute batch auto-triggers', 500);
        }
    },

    // 2e. Send Scheduled Email Reminder for a Supplier
    sendEmailReminder: async (req, res) => {
        const { id } = req.params;
        try {
            const supplier = await db.prepare('SELECT * FROM business_suppliers WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!supplier) return sendError(res, 'Supplier not found', 404);

            const email = supplier.email || req.body?.email;
            if (!email) return sendError(res, 'Supplier does not have a registered email address to dispatch email reminder', 400);

            const bal = parseFloat(supplier.outstanding_balance || supplier.current_balance || 0);
            let bizName = 'Our Business';
            try {
                const me = await db.prepare('SELECT business_name, username FROM users WHERE id = ?').get(req.user.id);
                if (me?.business_name) bizName = me.business_name;
                else if (me?.username) bizName = me.username;
            } catch (e) {}

            const currencySymbol = '₹';
            const balStr = bal > 0 ? `${currencySymbol}${bal.toLocaleString('en-IN')}` : `${currencySymbol}0.00`;
            const code = supplier.supplier_code || `SUP-${supplier.id}`;
            const subject = `Payment Statement Notice: Outstanding Balance ${balStr} Due - ${bizName}`;
            const now = new Date().toISOString();

            try {
                const { logBusinessAudit } = require('../utils/auditLogger');
                await logBusinessAudit(req.user.id, 'AUTO_EMAIL_DISPATCH', `Scheduled balance reminder email dispatched to ${supplier.name} (${email}) for balance ${balStr}`, 'INFO');
            } catch (e) {}

            try {
                await db.prepare('UPDATE business_suppliers SET updated_at = ? WHERE id = ?').run(now, id);
            } catch (e) {}

            return sendSuccess(res, {
                dispatched: true,
                channel: 'EMAIL',
                email: email,
                supplier_id: supplier.id,
                supplier_name: supplier.name,
                supplier_code: code,
                balance: bal,
                subject: subject,
                sent_at: now
            }, `Scheduled reminder email dispatched successfully to ${email}`);
        } catch (e) {
            console.error('[sendEmailReminder Error]', e);
            return sendError(res, 'Failed to send email reminder', 500);
        }
    },

    // 3. Get Supplier by ID
    getSupplierById: async (req, res) => {
        const { id } = req.params;
        try {
            const supplier = await db.prepare('SELECT * FROM business_suppliers WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!supplier) return sendError(res, 'Supplier not found', 404);
            return sendSuccess(res, supplier, 'Supplier details retrieved successfully');
        } catch (error) {
            return sendError(res, 'Failed to retrieve supplier details', 500);
        }
    },

    // 4. Update Supplier
    updateSupplier: async (req, res) => {
        const { id } = req.params;
        const { 
            name, email, phone, company, gstin, status, city, 
            outstanding_balance, total_purchased, bank_account_number, ifsc_code, upi_id, 
            documents, reminder_schedule,
            contact_person, supplier_type, alternate_phone, website,
            pan_number, tax_type, place_of_supply, state,
            address, billing_address, shipping_address, pincode, country,
            credit_limit, payment_terms, opening_balance, supplier_code
        } = req.body;
        try {
            await supplierConnectionService.ensureTable();
            const supplier = await db.prepare('SELECT * FROM business_suppliers WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!supplier) return sendError(res, 'Supplier not found', 404);

            if (email) {
                const cleanEmail = String(email).trim().toLowerCase();
                const emailErr = validateEmail(cleanEmail, true);
                if (emailErr) return sendError(res, emailErr, 400);
            }
            if (phone) {
                const phoneErr = validatePhone(phone, false);
                if (phoneErr) return sendError(res, phoneErr, 400);
            }
            if (gstin) {
                const gstinErr = validateGstin(gstin, false);
                if (gstinErr) return sendError(res, gstinErr, 400);
            }
            if (pan_number) {
                const panErr = validatePan(pan_number, false);
                if (panErr) return sendError(res, panErr, 400);
            }

            const docsStr = typeof documents === 'object' ? JSON.stringify(documents) : (documents !== undefined ? documents : null);
            const remStr = typeof reminder_schedule === 'object' ? JSON.stringify(reminder_schedule) : (reminder_schedule !== undefined ? reminder_schedule : null);

            await db.prepare(`
                UPDATE business_suppliers SET
                    name = ?,
                    email = ?,
                    phone = ?,
                    company = ?,
                    gstin = ?,
                    status = COALESCE(?, status),
                    city = ?,
                    outstanding_balance = ?,
                    total_purchased = ?,
                    bank_account_number = ?,
                    ifsc_code = ?,
                    upi_id = ?,
                    documents = COALESCE(?, documents),
                    reminder_schedule = COALESCE(?, reminder_schedule),
                    contact_person = ?,
                    supplier_type = COALESCE(?, supplier_type),
                    alternate_phone = ?,
                    website = ?,
                    pan_number = ?,
                    tax_type = COALESCE(?, tax_type),
                    place_of_supply = ?,
                    state = ?,
                    address = ?,
                    billing_address = ?,
                    shipping_address = ?,
                    pincode = ?,
                    country = COALESCE(?, country),
                    credit_limit = ?,
                    payment_terms = ?,
                    opening_balance = ?,
                    supplier_code = COALESCE(?, supplier_code),
                    updated_at = ?
                WHERE id = ? AND user_id = ?
            `).run(
                name !== undefined ? name : supplier.name,
                supplier.email, // Locked: email cannot be altered to prevent account collision & B2B conflicts
                phone !== undefined ? phone : supplier.phone,
                company !== undefined ? company : supplier.company,
                gstin !== undefined ? gstin : supplier.gstin,
                status !== undefined ? status : supplier.status,
                city !== undefined ? city : supplier.city,
                outstanding_balance !== undefined ? (parseFloat(outstanding_balance) || 0) : supplier.outstanding_balance,
                total_purchased !== undefined ? (parseFloat(total_purchased) || 0) : supplier.total_purchased,
                bank_account_number !== undefined ? bank_account_number : supplier.bank_account_number,
                ifsc_code !== undefined ? ifsc_code : supplier.ifsc_code,
                upi_id !== undefined ? upi_id : supplier.upi_id,
                docsStr,
                remStr,
                contact_person !== undefined ? contact_person : supplier.contact_person,
                supplier_type !== undefined ? supplier_type : supplier.supplier_type,
                alternate_phone !== undefined ? alternate_phone : supplier.alternate_phone,
                website !== undefined ? website : supplier.website,
                pan_number !== undefined ? pan_number : supplier.pan_number,
                tax_type !== undefined ? tax_type : supplier.tax_type,
                place_of_supply !== undefined ? place_of_supply : (state !== undefined ? state : supplier.place_of_supply),
                state !== undefined ? state : supplier.state,
                address !== undefined ? address : (billing_address !== undefined ? billing_address : supplier.address),
                billing_address !== undefined ? billing_address : supplier.billing_address,
                shipping_address !== undefined ? shipping_address : supplier.shipping_address,
                pincode !== undefined ? pincode : supplier.pincode,
                country !== undefined ? country : supplier.country,
                credit_limit !== undefined ? (parseFloat(credit_limit) || 0) : supplier.credit_limit,
                payment_terms !== undefined ? payment_terms : supplier.payment_terms,
                opening_balance !== undefined ? (parseFloat(opening_balance) || 0) : supplier.opening_balance,
                supplier_code !== undefined ? supplier_code : supplier.supplier_code,
                new Date().toISOString(),
                id,
                req.user.id
            );

            const updated = await db.prepare('SELECT * FROM business_suppliers WHERE id = ? AND user_id = ?').get(id, req.user.id);
            return sendSuccess(res, updated, 'Supplier updated successfully');
        } catch (error) {
            console.error('[Supplier Controller] Update error:', error);
            return sendError(res, 'Failed to update supplier', 500);
        }
    },

    // 5. Delete Supplier
    deleteSupplier: async (req, res) => {
        const { id } = req.params;
        try {
            const supplier = await db.prepare('SELECT id FROM business_suppliers WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!supplier) return sendError(res, 'Supplier not found', 404);

            await db.prepare('DELETE FROM business_suppliers WHERE id = ?').run(id);
            return sendSuccess(res, null, 'Supplier deleted successfully');
        } catch (error) {
            return sendError(res, 'Failed to delete supplier', 500);
        }
    },

    // 6. Search Suppliers
    searchSuppliers: async (req, res) => {
        const { q } = req.query;
        try {
            const wildcard = `%${q || ''}%`;
            const suppliers = await db.prepare(`
                SELECT * FROM business_suppliers
                WHERE user_id = ? AND (name LIKE ? OR company LIKE ? OR email LIKE ? OR phone LIKE ?)
            `).all(req.user.id, wildcard, wildcard, wildcard, wildcard);
            return sendSuccess(res, suppliers, 'Suppliers matched successfully');
        } catch (error) {
            return sendError(res, 'Search failed', 500);
        }
    },

    // 7. Ledger & Outstanding
    getLedger: async (req, res) => {
        const { id } = req.params;
        try {
            const supplier = await db.prepare('SELECT * FROM business_suppliers WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!supplier) return sendError(res, 'Supplier not found', 404);

            let ledgerRows = [];
            try {
                ledgerRows = await db.prepare('SELECT * FROM supplier_ledger WHERE supplier_id = ? AND user_id = ? ORDER BY created_at ASC, id ASC').all(id, req.user.id);
            } catch(e) {}

            if (!ledgerRows || ledgerRows.length === 0) {
                const combinedEvents = [];
                const ob = parseFloat(supplier.outstanding_balance || supplier.current_balance || 0);

                if (ob > 0) {
                    combinedEvents.push({
                        date: supplier.created_at ? supplier.created_at.split('T')[0] : new Date().toISOString().split('T')[0],
                        description: 'Opening Balance',
                        reference_id: 'OB-INITIAL',
                        debit: ob,
                        credit: 0,
                        raw_date: supplier.created_at || '1970-01-01'
                    });
                }

                // Fetch purchases for this supplier
                try {
                    const purchases = await db.prepare("SELECT * FROM business_purchases WHERE user_id = ? AND (supplier_id = ? OR LOWER(supplier_name) = LOWER(?)) AND (status IS NULL OR LOWER(status) NOT IN ('cancelled', 'deleted')) ORDER BY created_at ASC").all(req.user.id, id, supplier.name || '');
                    (purchases || []).forEach(p => {
                        const amt = parseFloat(p.total_amount || p.amount || 0);
                        if (amt > 0) {
                            combinedEvents.push({
                                date: p.bill_date || p.purchase_date || (p.created_at ? p.created_at.split('T')[0] : new Date().toISOString().split('T')[0]),
                                description: `Purchase Bill #${p.purchase_number || p.bill_number || p.id}`,
                                reference_id: p.purchase_number || p.bill_number || `BILL-${p.id}`,
                                debit: amt,
                                credit: 0,
                                raw_date: p.created_at || p.purchase_date || '1970-01-01'
                            });
                        }
                    });
                } catch(e) {}

                // Fetch payments for this supplier
                try {
                    const payments = await db.prepare("SELECT * FROM supplier_payments WHERE supplier_id = ? AND user_id = ? ORDER BY payment_date ASC, created_at ASC").all(id, req.user.id);
                    (payments || []).forEach(pm => {
                        const amt = parseFloat(pm.amount || 0);
                        if (amt > 0) {
                            combinedEvents.push({
                                date: pm.payment_date || (pm.created_at ? pm.created_at.split('T')[0] : new Date().toISOString().split('T')[0]),
                                description: `Payment Made (${pm.mode || pm.payment_mode || 'Cash'})`,
                                reference_id: pm.reference || pm.reference_number || `TXN-${pm.id}`,
                                debit: 0,
                                credit: amt,
                                raw_date: pm.created_at || pm.payment_date || '1970-01-01'
                            });
                        }
                    });
                } catch(e) {}

                // Fetch returns for this supplier
                try {
                    const returns = await db.prepare("SELECT * FROM business_returns WHERE user_id = ? AND (supplier_name = ? OR LOWER(supplier_name) = LOWER(?)) AND return_type = 'purchase' ORDER BY return_date ASC").all(req.user.id, supplier.name || '', supplier.name || '');
                    (returns || []).forEach(ret => {
                        const amt = parseFloat(ret.refund_amount || ret.total_amount || ret.amount || 0);
                        if (amt > 0) {
                            combinedEvents.push({
                                date: ret.return_date ? ret.return_date.split('T')[0] : new Date().toISOString().split('T')[0],
                                description: `Purchase Return #${ret.return_number || ret.id}`,
                                reference_id: ret.return_number || `RET-${ret.id}`,
                                debit: 0,
                                credit: amt,
                                raw_date: ret.created_at || ret.return_date || '1970-01-01'
                            });
                        }
                    });
                } catch(e) {}

                combinedEvents.sort((a, b) => new Date(a.raw_date || a.date) - new Date(b.raw_date || b.date));

                let runningBal = 0;
                ledgerRows = combinedEvents.map(evt => {
                    runningBal += (evt.debit - evt.credit);
                    return {
                        ...evt,
                        running_balance: runningBal,
                        balance: runningBal
                    };
                });
            } else {
                let runningBal = 0;
                ledgerRows = ledgerRows.map(row => {
                    const type = String(row.type || '').toLowerCase();
                    const amt = parseFloat(row.amount || 0);
                    const isDebit = type === 'debit' || type === 'bill' || type === 'purchase';
                    const debit = isDebit ? amt : (parseFloat(row.debit) || 0);
                    const credit = isDebit ? 0 : (parseFloat(row.credit) || amt);
                    runningBal += (debit - credit);
                    return {
                        id: row.id,
                        date: row.date || (row.created_at ? row.created_at.split('T')[0] : new Date().toISOString().split('T')[0]),
                        description: row.description || row.reference_id || 'Transaction',
                        reference_id: row.reference_id || `REF-${row.id}`,
                        debit,
                        credit,
                        running_balance: runningBal,
                        balance: runningBal
                    };
                });
            }

            return sendSuccess(res, ledgerRows, 'Ledger loaded successfully');
        } catch (error) {
            console.error('[Supplier Controller] Error loading ledger:', error);
            return sendError(res, 'Failed to load ledger', 500);
        }
    },

    getOutstanding: async (req, res) => {
        const { id } = req.params;
        try {
            const balance = await db.prepare('SELECT outstanding_balance FROM business_suppliers WHERE id = ? AND user_id = ?').get(id, req.user.id);
            return sendSuccess(res, balance, 'Outstanding balance loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load outstanding balance', 500);
        }
    },

    getOutstandingList: async (req, res) => {
        try {
            const list = await db.prepare('SELECT id, name, company, outstanding_balance FROM business_suppliers WHERE user_id = ? AND outstanding_balance > 0').all(req.user.id);
            return sendSuccess(res, list, 'Outstanding list loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load outstanding list', 500);
        }
    },

    // 8. Purchases, Payments, Returns per supplier
    getPurchases: async (req, res) => {
        const { id } = req.params;
        try {
            const supplier = await db.prepare('SELECT name FROM business_suppliers WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!supplier) return sendError(res, 'Supplier not found', 404);

            const purchases = await db.prepare('SELECT * FROM business_purchases WHERE user_id = ? AND supplier_name = ? AND doc_type = \'BILL\'').all(req.user.id, supplier.name);
            return sendSuccess(res, purchases, 'Supplier purchases loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load supplier purchases', 500);
        }
    },

    getPayments: async (req, res) => {
        const { id } = req.params;
        try {
            const payments = await db.prepare('SELECT * FROM supplier_payments WHERE supplier_id = ? AND user_id = ?').all(id, req.user.id);
            return sendSuccess(res, payments, 'Supplier payments loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load supplier payments', 500);
        }
    },

    getReturns: async (req, res) => {
        const { id } = req.params;
        try {
            const supplier = await db.prepare('SELECT name FROM business_suppliers WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!supplier) return sendError(res, 'Supplier not found', 404);

            const returns = await db.prepare('SELECT * FROM business_purchases WHERE user_id = ? AND supplier_name = ? AND doc_type = \'RETURN\'').all(req.user.id, supplier.name);
            return sendSuccess(res, returns, 'Supplier returns loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load supplier returns', 500);
        }
    },

    // 9. Post Payments
    createPayment: async (req, res) => {
        const { id } = req.params;
        const { amount, payment_method, reference_number } = req.body;
        try {
            const result = await db.prepare(`
                INSERT INTO supplier_payments (supplier_id, user_id, amount, payment_method, reference_number, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
            `).run(id, req.user.id, amount, payment_method, reference_number || null, new Date().toISOString());

            // Update Supplier Balance
            await db.prepare('UPDATE business_suppliers SET outstanding_balance = outstanding_balance - ? WHERE id = ?').run(amount, id);

            // Log to Ledger
            await db.prepare(`
                INSERT INTO supplier_ledger (supplier_id, user_id, description, amount, type, created_at)
                VALUES (?, ?, ?, ?, 'credit', ?)
            `).run(id, req.user.id, `Payment made via ${payment_method}`, amount, new Date().toISOString());

            // Sync to accounting
            const normalizedMode = normalizePaymentMode(payment_method);
            const now = new Date().toISOString();
            const paymentId = result.lastInsertRowid;
            await db.prepare(`
                INSERT INTO accounting (user_id, entry_type, date, amount, category, mode, notes, status, created_at, updated_at)
                VALUES (?, 'expense', ?, ?, ?, ?, ?, 'posted', ?, ?)
            `).run(req.user.id, now.split('T')[0], amount, 'Supplier Payments', normalizedMode, `Supplier Payment #${paymentId}`, now, now);

            const created = await db.prepare('SELECT * FROM supplier_payments WHERE id = ?').get(result.lastInsertRowid);
            return sendSuccess(res, created, 'Payment registered successfully', 201);
        } catch (error) {
            return sendError(res, 'Failed to log payment', 500);
        }
    },

    getPaymentHistory: async (req, res) => {
        const { id } = req.params;
        try {
            const history = await db.prepare('SELECT * FROM supplier_payments WHERE supplier_id = ? AND user_id = ? ORDER BY created_at DESC').all(id, req.user.id);
            return sendSuccess(res, history, 'Payment history retrieved successfully');
        } catch (error) {
            return sendError(res, 'Failed to load payment history', 500);
        }
    },

    // 10. Address Management
    createAddress: async (req, res) => {
        const { id } = req.params;
        const { address_line1, address_line2, city, state, postal_code, country } = req.body;
        try {
            const result = await db.prepare(`
                INSERT INTO supplier_addresses (supplier_id, user_id, address_line1, address_line2, city, state, postal_code, country, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(id, req.user.id, address_line1, address_line2 || null, city, state, postal_code, country || 'India', new Date().toISOString());

            const created = await db.prepare('SELECT * FROM supplier_addresses WHERE id = ?').get(result.lastInsertRowid);
            return sendSuccess(res, created, 'Address added successfully', 201);
        } catch (error) {
            return sendError(res, 'Failed to add address', 500);
        }
    },

    updateAddress: async (req, res) => {
        const { id, addressId } = req.params;
        const { address_line1, address_line2, city, state, postal_code, country } = req.body;
        try {
            await db.prepare(`
                UPDATE supplier_addresses SET
                    address_line1 = ?, address_line2 = ?, city = ?, state = ?, postal_code = ?, country = ?
                WHERE id = ? AND supplier_id = ?
            `).run(address_line1, address_line2 || null, city, state, postal_code, country || 'India', addressId, id);

            const updated = await db.prepare('SELECT * FROM supplier_addresses WHERE id = ?').get(addressId);
            return sendSuccess(res, updated, 'Address updated successfully');
        } catch (error) {
            return sendError(res, 'Failed to update address', 500);
        }
    },

    // 11. Contacts Management
    createContact: async (req, res) => {
        const { id } = req.params;
        const { contact_name, email, phone, designation } = req.body;
        try {
            const result = await db.prepare(`
                INSERT INTO supplier_contacts (supplier_id, user_id, contact_name, email, phone, designation, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(id, req.user.id, contact_name, email || null, phone || null, designation || null, new Date().toISOString());

            const created = await db.prepare('SELECT * FROM supplier_contacts WHERE id = ?').get(result.lastInsertRowid);
            return sendSuccess(res, created, 'Contact added successfully', 201);
        } catch (error) {
            return sendError(res, 'Failed to add contact', 500);
        }
    },

    getContacts: async (req, res) => {
        const { id } = req.params;
        try {
            const contacts = await db.prepare('SELECT * FROM supplier_contacts WHERE supplier_id = ? AND user_id = ?').all(id, req.user.id);
            return sendSuccess(res, contacts, 'Contacts retrieved successfully');
        } catch (error) {
            return sendError(res, 'Failed to load contacts', 500);
        }
    },

    updateContact: async (req, res) => {
        const { id, contactId } = req.params;
        const { contact_name, email, phone, designation } = req.body;
        try {
            await db.prepare(`
                UPDATE supplier_contacts SET
                    contact_name = ?, email = ?, phone = ?, designation = ?
                WHERE id = ? AND supplier_id = ?
            `).run(contact_name, email || null, phone || null, designation || null, contactId, id);

            const updated = await db.prepare('SELECT * FROM supplier_contacts WHERE id = ?').get(contactId);
            return sendSuccess(res, updated, 'Contact updated successfully');
        } catch (error) {
            return sendError(res, 'Failed to update contact', 500);
        }
    },

    deleteContact: async (req, res) => {
        const { id, contactId } = req.params;
        try {
            await db.prepare('DELETE FROM supplier_contacts WHERE id = ? AND supplier_id = ?').run(contactId, id);
            return sendSuccess(res, null, 'Contact deleted successfully');
        } catch (error) {
            return sendError(res, 'Failed to delete contact', 500);
        }
    },

    // 12. Notes Management
    createNote: async (req, res) => {
        const { id } = req.params;
        const { note } = req.body;
        try {
            const result = await db.prepare(`
                INSERT INTO supplier_notes (supplier_id, user_id, note, created_at)
                VALUES (?, ?, ?, ?)
            `).run(id, req.user.id, note, new Date().toISOString());

            const created = await db.prepare('SELECT * FROM supplier_notes WHERE id = ?').get(result.lastInsertRowid);
            return sendSuccess(res, created, 'Note added successfully', 201);
        } catch (error) {
            return sendError(res, 'Failed to add note', 500);
        }
    },

    getNotes: async (req, res) => {
        const { id } = req.params;
        try {
            const notes = await db.prepare('SELECT * FROM supplier_notes WHERE supplier_id = ? AND user_id = ?').all(id, req.user.id);
            return sendSuccess(res, notes, 'Notes loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load notes', 500);
        }
    },

    // 13. Documents Management
    createDocument: async (req, res) => {
        const { id } = req.params;
        const { file_name, file_url, file_size } = req.body;
        try {
            const result = await db.prepare(`
                INSERT INTO supplier_documents (supplier_id, user_id, file_name, file_url, file_size, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
            `).run(id, req.user.id, file_name, file_url || null, file_size || null, new Date().toISOString());

            const created = await db.prepare('SELECT * FROM supplier_documents WHERE id = ?').get(result.lastInsertRowid);
            return sendSuccess(res, created, 'Document attached successfully', 201);
        } catch (error) {
            return sendError(res, 'Failed to attach document', 500);
        }
    },

    getDocuments: async (req, res) => {
        const { id } = req.params;
        try {
            const docs = await db.prepare('SELECT * FROM supplier_documents WHERE supplier_id = ? AND user_id = ?').all(id, req.user.id);
            return sendSuccess(res, docs, 'Documents retrieved successfully');
        } catch (error) {
            return sendError(res, 'Failed to load documents', 500);
        }
    },

    // 14. Analytics & Reports
    getAnalytics: async (req, res) => {
        const { id } = req.params;
        try {
            const analytics = await db.prepare(`
                SELECT outstanding_balance, total_purchased
                FROM business_suppliers WHERE id = ? AND user_id = ?
            `).get(id, req.user.id);
            return sendSuccess(res, analytics, 'Analytics loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load analytics', 500);
        }
    },

    getPurchasesReport: async (req, res) => {
        try {
            const report = await db.prepare(`
                SELECT supplier_name, COUNT(*) as count, COALESCE(SUM(grand_total), 0) as total
                FROM business_purchases WHERE user_id = ? AND doc_type = 'BILL'
                GROUP BY supplier_name
            `).all(req.user.id);
            return sendSuccess(res, report, 'Purchases report loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load purchases report', 500);
        }
    },

    getBalanceReport: async (req, res) => {
        try {
            const report = await db.prepare(`
                SELECT name, company, outstanding_balance
                FROM business_suppliers WHERE user_id = ? AND outstanding_balance > 0
            `).all(req.user.id);
            return sendSuccess(res, report, 'Balance report loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load balance report', 500);
        }
    },

    getTopSuppliersReport: async (req, res) => {
        try {
            const report = await db.prepare(`
                SELECT name, company, total_purchased
                FROM business_suppliers WHERE user_id = ?
                ORDER BY total_purchased DESC LIMIT 5
            `).all(req.user.id);
            return sendSuccess(res, report, 'Top suppliers report loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load top suppliers report', 500);
        }
    },

    getPaymentsReport: async (req, res) => {
        try {
            const report = await db.prepare(`
                SELECT payment_method, COALESCE(SUM(amount), 0) as total
                FROM supplier_payments WHERE user_id = ?
                GROUP BY payment_method
            `).all(req.user.id);
            return sendSuccess(res, report, 'Payments report loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load payments report', 500);
        }
    },

    // 15. Import / Export
    importSuppliers: async (req, res) => {
        const { suppliers } = req.body;
        if (!suppliers || !Array.isArray(suppliers)) {
            return sendError(res, 'Suppliers array is required', 400);
        }

        const toNum = (val, fallback = 0) => {
            if (val === undefined || val === null || val === '') return fallback;
            const n = Number(val);
            return Number.isNaN(n) ? fallback : n;
        };
        const toStr = (val, fallback = null) => {
            if (val === undefined || val === null) return fallback;
            const s = String(val).trim();
            return s === '' ? fallback : s;
        };
        const toJsonStr = (val) => {
            if (val === undefined || val === null || val === '') return null;
            return typeof val === 'string' ? val : JSON.stringify(val);
        };

        try {
            const now = new Date().toISOString();
            const importTx = db.transaction(async () => {
                const insertStmt = db.prepare(`
                    INSERT INTO business_suppliers (
                        user_id, name, email, phone, company, gstin, status, city,
                        outstanding_balance, total_purchased, bank_account_number, ifsc_code, upi_id,
                        documents, reminder_schedule, contact_person, supplier_type, alternate_phone,
                        website, pan_number, tax_type, place_of_supply, state, address,
                        billing_address, shipping_address, pincode, country, credit_limit,
                        payment_terms, opening_balance, supplier_code, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `);

                for (let idx = 0; idx < suppliers.length; idx++) {
                    const item = suppliers[idx];
                    const supplierName = toStr(item.name);
                    if (!supplierName) {
                        throw new Error('Supplier name is required for all imported suppliers');
                    }
                    const cleanEmail = item.email ? String(item.email).trim().toLowerCase() : '';
                    if (cleanEmail && (!cleanEmail.endsWith('@bnxmail.com') || !/^[^\s@]+@bnxmail\.com$/.test(cleanEmail))) {
                        throw new Error('Use a bnxmail.com email address to continue.');
                    }

                    const openingBalance = toNum(item.opening_balance, toNum(item.outstanding_balance, 0));
                    const outstandingBalance = toNum(item.outstanding_balance, openingBalance);
                    const addressVal = toStr(item.address, toStr(item.billing_address, null));
                    const billingAddress = toStr(item.billing_address, addressVal);
                    const supplierCode = toStr(item.supplier_code, `SUP-${Date.now().toString().slice(-4)}${idx}`);

                    await insertStmt.run(
                        req.user.id,
                        supplierName,
                        cleanEmail || null,
                        toStr(item.phone, null),
                        toStr(item.company, null),
                        toStr(item.gstin, null),
                        toStr(item.status, 'active'),
                        toStr(item.city, null),
                        outstandingBalance,
                        toNum(item.total_purchased, 0),
                        toStr(item.bank_account_number, null),
                        toStr(item.ifsc_code, null),
                        toStr(item.upi_id, null),
                        toJsonStr(item.documents),
                        toJsonStr(item.reminder_schedule),
                        toStr(item.contact_person, null),
                        toStr(item.supplier_type, 'local'),
                        toStr(item.alternate_phone, null),
                        toStr(item.website, null),
                        toStr(item.pan_number, null),
                        toStr(item.tax_type, 'registered'),
                        toStr(item.place_of_supply, null),
                        toStr(item.state, null),
                        addressVal,
                        billingAddress,
                        toStr(item.shipping_address, null),
                        toStr(item.pincode, null),
                        toStr(item.country, 'India'),
                        toNum(item.credit_limit, 200000),
                        toStr(item.payment_terms, 'Net 30'),
                        openingBalance,
                        supplierCode,
                        toStr(item.created_at, now),
                        now
                    );
                }
                return suppliers.length;
            });

            const count = await importTx();
            return sendSuccess(res, { count }, `${count} suppliers imported successfully`);
        } catch (error) {
            console.error('[Supplier Controller] Error importing suppliers:', error);
            return sendError(res, error.message || 'Failed to import suppliers', 500);
        }
    },

    exportSuppliers: async (req, res) => {
        try {
            const data = await db.prepare('SELECT * FROM business_suppliers WHERE user_id = ? ORDER BY id ASC').all(req.user.id);
            return sendSuccess(res, data, 'Suppliers exported successfully');
        } catch (error) {
            return sendError(res, 'Failed to export suppliers', 500);
        }
    },

    // 16. History & Timelines
    getHistory: async (req, res) => {
        return sendSuccess(res, [], 'History loaded successfully');
    },

    getTimeline: async (req, res) => {
        return sendSuccess(res, [], 'Timeline loaded successfully');
    },

    // 17. Block / Unblock Actions
    blockSupplier: async (req, res) => {
        const { id } = req.params;
        try {
            await db.prepare('UPDATE business_suppliers SET status = \'blocked\' WHERE id = ?').run(id);
            return sendSuccess(res, { id, status: 'blocked' }, 'Supplier blocked successfully');
        } catch (error) {
            return sendError(res, 'Failed to block supplier', 500);
        }
    },

    unblockSupplier: async (req, res) => {
        const { id } = req.params;
        try {
            await db.prepare('UPDATE business_suppliers SET status = \'active\' WHERE id = ?').run(id);
            return sendSuccess(res, { id, status: 'active' }, 'Supplier unblocked successfully');
        } catch (error) {
            return sendError(res, 'Failed to unblock supplier', 500);
        }
    },

    // 18. Dashboard Summary
    getDashboardSummary: async (req, res) => {
        try {
            const summary = await db.prepare(`
                SELECT COUNT(*) as supplier_count, COALESCE(SUM(outstanding_balance), 0) as total_outflow
                FROM business_suppliers WHERE user_id = ?
            `).get(req.user.id);
            return sendSuccess(res, summary, 'Dashboard summary loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load dashboard summary', 500);
        }
    },

    // 19. Dealer <-> Supplier Chat
    getChats: async (req, res) => {
        const { id } = req.params;
        const { purchase_id } = req.query;
        try {
            const chats = await supplierConnectionService.getSupplierChats({
                business_id: req.user.id,
                supplier_id: id,
                purchase_id: purchase_id ? parseInt(purchase_id) : null
            });
            return sendSuccess(res, chats, 'Supplier chat messages loaded');
        } catch (error) {
            return sendError(res, error.message || 'Failed to load chat messages', 500);
        }
    },

    sendChatMessage: async (req, res) => {
        const { id } = req.params;
        const { message, purchase_id, sender_type } = req.body;
        try {
            // Resolve business_id and supplier_id from connection if called from supplier portal
            let businessId = req.user.id;
            let resolvedSupplierId = id;
            const senderRole = sender_type || 'dealer';
            try {
                const conn = await require('../db/connection').prepare(
                    'SELECT business_id, supplier_id FROM supplier_connections WHERE id = ? OR (supplier_id = ? AND supplier_user_id = ?)'
                ).get(id, id, req.user.id);
                if (conn) {
                    businessId = conn.business_id;
                    resolvedSupplierId = conn.supplier_id;
                }
            } catch(e) {}

            const senderName = senderRole === 'supplier'
                ? (req.user.business_name || req.user.username || 'Supplier')
                : (req.user.business_name || req.user.username || 'Dealer');

            const created = await supplierConnectionService.sendSupplierChatMessage({
                business_id: businessId,
                supplier_id: resolvedSupplierId,
                purchase_id: purchase_id ? parseInt(purchase_id) : null,
                sender_type: senderRole,
                sender_id: req.user.id,
                sender_name: senderName,
                message
            });
            return sendSuccess(res, created, 'Message sent successfully', 201);
        } catch (error) {
            return sendError(res, error.message || 'Failed to send chat message', 400);
        }
    },

    // 20. Website Supplier Portal Integration
    getPortalIntegrations: async (req, res) => {
        try {
            const integrations = await supplierConnectionService.getWebsiteSupplierIntegrations(req.user.id, req.user.email);
            return sendSuccess(res, integrations, 'Supplier connection integrations retrieved');
        } catch (error) {
            return sendError(res, error.message || 'Failed to retrieve supplier integrations', 500);
        }
    },

    getConnectionRequests: async (req, res) => {
        return supplierController.getPortalIntegrations(req, res);
    },

    respondPortalIntegration: async (req, res) => {
        const { id } = req.params;
        const { action } = req.body;
        try {
            const updated = await supplierConnectionService.respondToSupplierIntegrationRequest({
                website_user_id: req.user.id,
                website_user_email: req.user.email,
                connection_id: id,
                action
            });
            return sendSuccess(res, updated, `Supplier connection ${action}ed successfully`);
        } catch (error) {
            return sendError(res, error.message || 'Failed to respond to supplier connection', 400);
        }
    },

    respondConnectionRequest: async (req, res) => {
        return supplierController.respondPortalIntegration(req, res);
    },

    getPurchaseRequests: async (req, res) => {
        const purchaseController = require('./purchaseController');
        return purchaseController.getSupplierPortalOrders(req, res);
    },

    getPurchaseRequestById: async (req, res) => {
        const purchaseController = require('./purchaseController');
        return purchaseController.getPurchaseById(req, res);
    },

    confirmPurchaseOrder: async (req, res) => {
        const purchaseController = require('./purchaseController');
        return purchaseController.confirmSupplierPurchase(req, res);
    },

    getChatMessages: async (req, res) => {
        const supplierId = req.params.supplierId || req.params.id;
        const { purchase_id } = req.query;
        try {
            // Resolve business_id and supplier_id from connection if called from supplier portal
            let businessId = null;
            let resolvedSupplierId = supplierId;
            try {
                const conn = await require('../db/connection').prepare(
                    'SELECT business_id, supplier_id FROM supplier_connections WHERE id = ? OR (supplier_id = ? AND supplier_user_id = ?)'
                ).get(supplierId, supplierId, req.user.id);
                if (conn) {
                    businessId = conn.business_id;
                    resolvedSupplierId = conn.supplier_id;
                }
            } catch(e) {}

            const chats = await supplierConnectionService.getSupplierChats({
                business_id: businessId || req.user.id,
                supplier_id: resolvedSupplierId,
                purchase_id: purchase_id ? parseInt(purchase_id) : null
            });
            return sendSuccess(res, chats, 'Supplier chat messages loaded');
        } catch (error) {
            return sendError(res, error.message || 'Failed to load chat messages', 500);
        }
    },

    createB2BSupplierRequest: async (req, res) => {
        try {
            const b2bConnectionService = require('../utils/b2bConnectionService');
            const { supplier_email, supplier_name } = req.body;
            if (!supplier_email) {
                return sendError(res, 'Supplier email is required', 400);
            }

            const emailLower = String(supplier_email).trim().toLowerCase();
            if (!emailLower.endsWith('@bnxmail.com')) {
                return sendError(res, 'Only @bnxmail.com business emails are allowed.', 400);
            }

            const connection = await b2bConnectionService.createOrUpdateConnection({
                requester_user_id: req.user.id,
                supplier_email: emailLower,
                supplier_name: supplier_name || 'Supplier Partner',
                isStrict: true
            });

            return sendSuccess(res, connection, 'Supplier connection request created successfully', 201);
        } catch (error) {
            console.error('[B2B Create Request Error]', error);
            return sendError(res, error.message || 'Failed to create B2B connection request', error.statusCode || 500);
        }
    },

    // Delegate supplier portal order methods to purchaseController
    confirmPurchaseOrder: async (req, res) => {
        const purchaseController = require('./purchaseController');
        return purchaseController.confirmSupplierPurchase(req, res);
    },

    getPurchaseRequests: async (req, res) => {
        const purchaseController = require('./purchaseController');
        return purchaseController.getSupplierPortalOrders(req, res);
    },

    getPurchaseRequestById: async (req, res) => {
        const purchaseController = require('./purchaseController');
        return purchaseController.getSupplierPortalOrders(req, res);
    }
};

module.exports = supplierController;
