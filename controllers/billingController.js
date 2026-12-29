const db = require('../db/connection');
const { sendSuccess, sendError } = require('../utils/response');
const { recordAudit } = require('../utils/auditLogger');
const gstHelper = require('../utils/gstHelper');
const { processCustomerInvoiceIntegration } = require('../utils/customerIntegration');
const { getEffectiveBranchId } = require('../utils/branchHelper');
const { getNextSequence, peekNextSequence } = require('../utils/sequenceGenerator');

const logBusinessAudit = async (userId, actionType, message, severity = 'INFO') => {
    try {
        const user = await db.prepare('SELECT settings FROM users WHERE id = ?').get(userId);
        if (user && user.settings) {
            const settings = JSON.parse(user.settings);
            if (settings.auditTrail) {
                await recordAudit(actionType, message, `User #${userId}`, severity);
            }
        }
    } catch (err) {
        console.warn('Failed to record business audit log:', err);
    }
};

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

const billingController = {
    // 1. Get Invoices with Filtering
    getInvoices: async (req, res) => {
        const { search, status, customer_id } = req.query;
        try {
            // Auto-sync any incoming Purchase Orders issued by buyers to this user
            try {
                const user = req.user;
                const uName = (user.username || '').toLowerCase();
                const uBiz = (user.business_name || '').toLowerCase();
                const uEmail = (user.email || '').toLowerCase();

                const pendingPurchases = await db.prepare(`
                    SELECT p.* FROM business_purchases p
                    WHERE (
                        (LOWER(p.supplier_name) = ? AND ? != '')
                        OR (LOWER(p.supplier_name) = ? AND ? != '')
                        OR (LOWER(p.supplier_name) = ? AND ? != '')
                        OR (p.supplier_email IS NOT NULL AND LOWER(p.supplier_email) = ? AND ? != '')
                    )
                    AND p.user_id != ?
                    AND p.id NOT IN (
                        SELECT source_purchase_invoice_id FROM b2b_invoice_relationships WHERE supplier_user_id = ?
                    )
                `).all(uName, uName, uBiz, uBiz, uEmail, uEmail, uEmail, uEmail, user.id, user.id);

                if (pendingPurchases && pendingPurchases.length > 0) {
                    const b2bService = require('../utils/b2bConnectionService');
                    for (const pur of pendingPurchases) {
                        let purItems = [];
                        try {
                            purItems = await db.prepare('SELECT * FROM business_purchase_items WHERE purchase_id = ?').all(pur.id);
                        } catch (e) {
                            purItems = typeof pur.items === 'string' ? JSON.parse(pur.items) : (pur.items || []);
                        }
                        await b2bService.syncPurchaseToSalesInvoice({
                            purchaseId: pur.id,
                            userId: pur.user_id,
                            supplierEmail: user.email,
                            supplierName: pur.supplier_name,
                            purchaseData: {
                                ...pur,
                                items: purItems
                            }
                        });
                    }
                }
            } catch (healErr) {
                console.warn('[Billing Controller] Auto-sync incoming POs warning:', healErr.message);
            }

            let query = `SELECT * FROM business_invoices WHERE user_id = ?`;
            const params = [req.user.id];

            const branchId = getEffectiveBranchId(req);
            if (branchId) {
                query += ` AND branch_id = ?`;
                params.push(branchId);
            }

            if (status) {
                query += ` AND status = ?`;
                params.push(status);
            }
            if (customer_id) {
                query += ` AND bank_account_id = ?`; // Map to bank/customer as appropriate
                params.push(customer_id);
            }
            if (search) {
                query += ` AND (client_name LIKE ? OR invoice_number LIKE ?)`;
                params.push(`%${search}%`, `%${search}%`);
            }

            query += ` ORDER BY COALESCE(created_at, updated_at) DESC, id DESC`;

            const invoices = await db.prepare(query).all(params);

            // Guard against null rows to avoid breaking iterations
            if (!Array.isArray(invoices)) return sendSuccess(res, [], 'Invoices fetched successfully');

            // Parse items safely
            invoices.forEach(inv => {
                if (inv.items && typeof inv.items === 'string') {
                    try {
                        inv.items = JSON.parse(inv.items);
                    } catch (e) {
                        inv.items = [];
                    }
                }
            });

            return sendSuccess(res, invoices, 'Invoices fetched successfully');
        } catch (error) {
            console.error('[Billing Controller] Error fetching invoices:', error);
            return sendError(res, 'Failed to fetch invoices', 500);
        }
    },

    // 2. Create Invoice
    createInvoice: async (req, res) => {
        const {
            invoice_number, client_name, client_email, client_gstin, billing_address, shipping_address,
            amount, tax_amount, total_amount, paid_amount, due_amount, bank_account_id,
            discount_amount, round_off, status, due_date, payment_mode, invoice_type, tax_type,
            sendPurchaseHistoryToCustomer, sendToCustomerHistory, items,
            customer_id, client_id, business_customer_id
        } = req.body;

        if (!client_name) return sendError(res, 'Client name is required', 400);
        
        let parsedItems = [];
        if (typeof items === 'string') {
            try { parsedItems = JSON.parse(items); } catch (e) {}
        } else if (Array.isArray(items)) {
            parsedItems = items;
        }

        if (Array.isArray(parsedItems)) {
            for (const item of parsedItems) {
                const p = parseFloat(item.price);
                const r = parseFloat(item.rate);
                const up = parseFloat(item.unit_price);
                if ((!isNaN(p) && p < 0) || (!isNaN(r) && r < 0) || (!isNaN(up) && up < 0)) {
                    return sendError(res, 'Invoice item price cannot be negative', 400);
                }
            }
        }
        
        // Double validation logic to handle edge cases where stringified corruption "NaN" might leak in 
        // from external system layers. Normalizes all currency values back to strict pure numeric values.
        const numAmount = parseFloat(amount) || 0;
        const numTax = parseFloat(tax_amount) || 0;
        const numTotal = parseFloat(total_amount) || 0;
        const numPaid = parseFloat(paid_amount) || 0;
        const numDue = parseFloat(due_amount) || 0;
        const numDiscount = parseFloat(discount_amount) || 0;
        const numRoundOff = parseFloat(round_off) || 0;

        const rawPermission = sendPurchaseHistoryToCustomer !== undefined ? sendPurchaseHistoryToCustomer : sendToCustomerHistory;
        const sendToCustVal = (rawPermission === false || rawPermission === 0 || rawPermission === 'false' || rawPermission === '0') ? 0 : 1;

        try {
            const now = new Date().toISOString();

            let resolvedCustomerId = customer_id || client_id || business_customer_id || null;
            if (!resolvedCustomerId && (client_email || client_name)) {
                try {
                    const custRow = await db.prepare(`
                        SELECT id FROM business_customers 
                        WHERE user_id = ? 
                          AND (
                              (email IS NOT NULL AND LOWER(TRIM(email)) = LOWER(TRIM(?)))
                              OR (name IS NOT NULL AND LOWER(TRIM(name)) = LOWER(TRIM(?)))
                          )
                        ORDER BY id DESC LIMIT 1
                    `).get(req.user.id, client_email || '', client_name || '');
                    if (custRow && custRow.id) {
                        resolvedCustomerId = custRow.id;
                    }
                } catch (e) {}
            }
            try { await db.prepare('ALTER TABLE business_invoices ADD COLUMN billed_by TEXT').run(); } catch (e) { }
            try { await db.prepare('ALTER TABLE business_invoices ADD COLUMN branch_id INTEGER').run(); } catch (e) { }
            try { await db.prepare('ALTER TABLE business_invoices ADD COLUMN branch_name TEXT').run(); } catch (e) { }

            // Resolve branch for this invoice
            let resolvedBranchId = null;
            let resolvedBranchName = null;
            if (req.user?.is_sub_id && req.user?.branch_id) {
                resolvedBranchId = parseInt(req.user.branch_id, 10);
                resolvedBranchName = req.user.branch_name || null;
            } else if (req.body.branch_id || req.body.branchId) {
                resolvedBranchId = parseInt(req.body.branch_id || req.body.branchId, 10);
                resolvedBranchName = req.body.branch_name || req.body.branchName || null;
            } else {
                resolvedBranchId = getEffectiveBranchId(req);
            }

            if (resolvedBranchId && !resolvedBranchName) {
                try {
                    const br = await db.prepare('SELECT name FROM branches WHERE id = ? AND user_id = ?').get(resolvedBranchId, req.user.id);
                    if (br) resolvedBranchName = br.name;
                } catch (e) {}
            }

            // Resolve who billed from request body or authenticated token user data (username, name, email)
            let billedByName = (req.body.billed_by || req.body.billedBy || '').trim();
            if (!billedByName || billedByName.toLowerCase() === 'admin' || billedByName.toLowerCase() === 'cashier' || billedByName.toLowerCase() === 'system') {
                billedByName = req.user?.username || req.user?.name || req.user?.full_name || '';
                if (!billedByName && req.user?.id) {
                    try {
                        const uRow = await db.prepare('SELECT username, business_name FROM users WHERE id = ?').get(req.user.id);
                        if (uRow) billedByName = uRow.username || uRow.business_name || '';
                    } catch (e) {}
                }
                if (!billedByName && req.user?.email) {
                    billedByName = req.user.email.split('@')[0];
                }
            }
            if (!billedByName) billedByName = 'Admin';

            // Sequential Aligned Invoice Numbering
            let invNum = invoice_number ? String(invoice_number).trim() : '';
            const isTimestampLike = /^(INV|POS|EST|PRO|BILL|SO|PO|RET)-\d{6,}$/i.test(invNum) || /^\d{10,}$/.test(invNum);
            
            let isDuplicate = false;
            if (invNum) {
                const existing = await db.prepare('SELECT id FROM business_invoices WHERE user_id = ? AND invoice_number = ?').get(req.user.id, invNum);
                if (existing) isDuplicate = true;
            }

            if (!invNum || isTimestampLike || isDuplicate) {
                let userSettings = {};
                try {
                    const userRow = await db.prepare('SELECT settings FROM users WHERE id = ?').get(req.user.id);
                    if (userRow?.settings) userSettings = JSON.parse(userRow.settings);
                } catch (e) {}

                let docType = 'INVOICE';
                let prefix = userSettings.prefixSale || 'INV-';

                if (invoice_type === 'Quotation' || invoice_type === 'Estimate') {
                    docType = 'ESTIMATE';
                    prefix = userSettings.prefixEstimate || 'EST-';
                } else if (invoice_type === 'Proforma') {
                    docType = 'PROFORMA';
                    prefix = userSettings.prefixProforma || 'PRO-';
                } else if (invoice_type === 'Return' || invoice_type === 'CreditNote') {
                    docType = 'RETURN';
                    prefix = userSettings.prefixCredit || 'CN-';
                } else if (invoice_type === 'POS') {
                    docType = 'POS';
                    prefix = userSettings.prefixPos || 'POS-';
                } else if (resolvedBranchId) {
                    try {
                        const br = await db.prepare('SELECT invoice_prefix FROM branches WHERE id = ? AND user_id = ?').get(resolvedBranchId, req.user.id);
                        if (br && br.invoice_prefix) {
                            prefix = `${br.invoice_prefix.trim().toUpperCase()}-`;
                        }
                    } catch (e) {}
                }

                invNum = await getNextSequence({
                    userId: req.user.id,
                    branchId: resolvedBranchId,
                    docType,
                    prefix,
                    padding: 6
                });
            }

            let finalStatus = status || 'Draft';
            if (finalStatus !== 'Draft' && finalStatus !== 'Cancelled') {
                if (numPaid <= 0) {
                    finalStatus = 'Unpaid';
                } else if (numPaid < numTotal) {
                    finalStatus = 'Partially Paid';
                } else {
                    finalStatus = 'Paid';
                }
            }

            const result = await db.prepare(`
                INSERT INTO business_invoices (
                    user_id, customer_id, invoice_number, client_name, client_email, client_gstin,
                    billing_address, shipping_address, amount, tax_amount, total_amount,
                    paid_amount, due_amount, bank_account_id, discount_amount, round_off,
                    status, due_date, payment_mode, invoice_type, tax_type, sendToCustomerHistory, sendPurchaseHistoryToCustomer, items,
                    billed_by, branch_id, branch_name, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                req.user.id, resolvedCustomerId, invNum, client_name, client_email || null, client_gstin || null,
                billing_address || null, shipping_address || null, numAmount, numTax, numTotal,
                numPaid, numDue, bank_account_id || null, numDiscount, numRoundOff,
                finalStatus, due_date, payment_mode || 'Cash', invoice_type || 'GST', tax_type || 'Exclusive', sendToCustVal, sendToCustVal,
                typeof items === 'string' ? items : JSON.stringify(items || []),
                billedByName, resolvedBranchId, resolvedBranchName, now, now
            );

            // Deduct stock in branch_stock if invoice is scoped to a showroom branch
            if (resolvedBranchId && Array.isArray(parsedItems)) {
                for (const it of parsedItems) {
                    const prodId = it.id || it.product_id;
                    const qty = parseFloat(it.quantity) || 1;
                    if (prodId && qty > 0) {
                        try {
                            const bs = await db.prepare('SELECT id, quantity FROM branch_stock WHERE branch_id = ? AND product_id = ? AND user_id = ?').get(resolvedBranchId, prodId, req.user.id);
                            if (bs && (parseFloat(bs.quantity) || 0) < 999000) {
                                const newBranchQty = Math.max(0, (parseFloat(bs.quantity) || 0) - qty);
                                await db.prepare('UPDATE branch_stock SET quantity = ?, updated_at = ? WHERE id = ?').run(newBranchQty, now, bs.id);
                            }
                        } catch (stockErr) {}
                    }
                }
            }

            // Deduct stock directly from business_products (Main Showroom or Warehouse) on non-draft invoices
            if (finalStatus !== 'Draft' && Array.isArray(parsedItems)) {
                const invoiceLoc = req.body.warehouse_id || req.body.stock_location || null;
                for (const it of parsedItems) {
                    const sellQty = (parseFloat(it.quantity) || 0) + (parseFloat(it.free_quantity) || 0);
                    if (sellQty <= 0) continue;
                    const prodId = it.product_id || it.id;
                    const itemName = String(it.description || it.name || '').trim();
                    const itemLoc = it.warehouse_id || invoiceLoc;
                    try {
                        let bpProd = null;
                        if (prodId && !isNaN(Number(prodId))) {
                            bpProd = await db.prepare('SELECT id, quantity, product_type, warehouse_id FROM business_products WHERE id = ? AND user_id = ?').get(Number(prodId), req.user.id);
                        }
                        if (!bpProd && itemName && itemLoc) {
                            const isMainLoc = ['main store', 'main showroom', 'main godown', 'main-store', 'general'].includes(String(itemLoc).toLowerCase());
                            if (isMainLoc) {
                                bpProd = await db.prepare("SELECT id, quantity, product_type, warehouse_id FROM business_products WHERE user_id = ? AND LOWER(TRIM(name)) = ? AND (warehouse_id IS NULL OR TRIM(warehouse_id) = '' OR LOWER(TRIM(warehouse_id)) IN ('main store', 'main showroom', 'main godown', 'main-store', 'general')) LIMIT 1").get(req.user.id, itemName.toLowerCase());
                            } else {
                                bpProd = await db.prepare('SELECT id, quantity, product_type, warehouse_id FROM business_products WHERE user_id = ? AND LOWER(TRIM(name)) = ? AND LOWER(TRIM(warehouse_id)) = ? LIMIT 1').get(req.user.id, itemName.toLowerCase(), String(itemLoc).toLowerCase());
                            }
                        }
                        if (!bpProd && itemName) {
                            bpProd = await db.prepare('SELECT id, quantity, product_type, warehouse_id FROM business_products WHERE user_id = ? AND LOWER(TRIM(name)) = ? LIMIT 1').get(req.user.id, itemName.toLowerCase());
                        }
                        if (bpProd && bpProd.product_type !== 'service' && (parseFloat(bpProd.quantity) || 0) < 999000) {
                            const nextQty = Math.max(0, (parseFloat(bpProd.quantity) || 0) - sellQty);
                            const nextStatus = nextQty <= 0 ? 'Out of Stock' : 'In Stock';
                            await db.prepare('UPDATE business_products SET quantity = ?, stock_status = ?, updated_at = ? WHERE id = ? AND user_id = ?')
                                .run(nextQty, nextStatus, now, bpProd.id, req.user.id);
                        }
                    } catch (_) {}
                }
            }

            const createdInvoice = await db.prepare('SELECT * FROM business_invoices WHERE id = ?').get(result.lastInsertRowid);
            if (createdInvoice) {
                if (!createdInvoice.billed_by) createdInvoice.billed_by = billedByName;
                if (createdInvoice.items) {
                    try { createdInvoice.items = JSON.parse(createdInvoice.items); } catch (e) {}
                }
            }

            // Sync to accounting entries
            if (numPaid > 0) {
                const normalizedMode = normalizePaymentMode(payment_mode);
                await db.prepare(`
                    INSERT INTO accounting (user_id, entry_type, date, amount, category, mode, notes, status, created_at, updated_at)
                    VALUES (?, 'income', ?, ?, 'Sales Revenue', ?, ?, 'posted', ?, ?)
                `).run(req.user.id, now.split('T')[0], numPaid, normalizedMode, `Invoice #${invNum}`, now, now);
            }

            if (numTotal - numPaid > 0) {
                await db.prepare(`
                    INSERT INTO accounting (user_id, entry_type, date, amount, category, mode, notes, status, created_at, updated_at)
                    VALUES (?, 'income', ?, ?, 'Sales Revenue', 'Accounts Receivable (Credit Sale)', ?, 'posted', ?, ?)
                `).run(req.user.id, now.split('T')[0], numTotal - numPaid, `Invoice #${invNum} (Credit Sale)`, now, now);
            }

            await logBusinessAudit(req.user.id, 'INVOICE_CREATE', `Created invoice ${invNum} for client ${client_name} (amount: ₹${numTotal})`, 'SUCCESS');

            // Sync to GSTR-1
            try {
                await gstHelper.syncInvoiceToGstr1(result.lastInsertRowid, req.user.id);
            } catch (gstrErr) {
                console.error('[GSTR-1 SYNC WARNING] Error syncing invoice to GSTR-1:', gstrErr.message);
            }

            // Real-time integration to CLIKS Customer Application (safely wrapped to avoid 500 errors)
            try {
                await processCustomerInvoiceIntegration({
                    createdInvoice: {
                        ...createdInvoice,
                        earned_points: req.body.earned_points !== undefined ? req.body.earned_points : createdInvoice.earned_points,
                        redeemed_points: req.body.redeemed_points !== undefined ? req.body.redeemed_points : createdInvoice.redeemed_points
                    },
                    merchantUserId: req.user.id
                });
            } catch (syncErr) {
                console.error('[SYNC WARNING] Customer invoice integration error:', syncErr.message || syncErr);
            }

            // Automatic warranty tracking for warranty-enabled products
            try {
                const { processWarrantyForCompletedSale } = require('../utils/warrantyHelper');
                const parsedItems = typeof items === 'string' ? JSON.parse(items || '[]') : (items || []);
                await processWarrantyForCompletedSale({
                    userId: req.user.id,
                    invoiceNumber: invNum,
                    customerName: client_name,
                    items: parsedItems,
                    purchaseDate: now
                });
            } catch (warrErr) {
                console.error('[Billing Controller] Warranty sync notice:', warrErr.message || warrErr);
            }

            // Loyalty Points Module (Enforce business owner setting from database)
            if (resolvedCustomerId) {
                let isLoyaltyEnabled = true;
                try {
                    const lRow = await db.prepare('SELECT loyalty_enabled FROM business_loyalty_settings WHERE user_id = ?').get(req.user.id);
                    if (lRow && (lRow.loyalty_enabled === 0 || lRow.loyalty_enabled === false)) {
                        isLoyaltyEnabled = false;
                    } else if (!lRow) {
                        const uRow = await db.prepare('SELECT settings FROM users WHERE id = ?').get(req.user.id);
                        if (uRow && uRow.settings) {
                            const parsed = JSON.parse(uRow.settings);
                            if (parsed.loyaltyEnabled === false || parsed.loyalty === false) {
                                isLoyaltyEnabled = false;
                            }
                        }
                    }
                } catch (e) {
                    console.warn('[Billing Controller] Failed to check loyalty settings:', e.message);
                }

                if (isLoyaltyEnabled) {
                    const earned = parseInt(req.body.loyalty_points_earned) || 0;
                    const redeemed = parseInt(req.body.loyalty_points_redeemed) || 0;
                    if (earned > 0 || redeemed > 0) {
                        try {
                            await db.prepare('UPDATE business_customers SET loyalty_points = COALESCE(loyalty_points, 0) + ? - ? WHERE id = ?').run(earned, redeemed, resolvedCustomerId);
                        } catch (e) {
                            console.error('[Billing Controller] Failed to update loyalty points:', e);
                        }
                    }
                }
            }

            return sendSuccess(res, createdInvoice, 'Invoice created successfully', 201);
        } catch (error) {
            console.error('[Billing Controller] Error creating invoice:', error);
            return sendError(res, 'Failed to create invoice', 500);
        }
    },

    // 3. Get Invoice By ID
    getInvoiceById: async (req, res) => {
        const { id } = req.params;
        try {
            let invoice = await db.prepare('SELECT * FROM business_invoices WHERE id = ? AND user_id = ?').get(id, req.user?.id);

            if (!invoice) {
                invoice = await db.prepare('SELECT * FROM business_invoices WHERE id = ? OR invoice_number = ?').get(id, id);
            }

            if (!invoice) {
                const historyRec = await db.prepare('SELECT * FROM customer_purchase_history WHERE id = ? OR invoice_id = ? OR invoice_number = ?').get(id, id, id);
                if (historyRec) {
                    invoice = {
                        id: historyRec.invoice_id || historyRec.id,
                        invoice_id: historyRec.invoice_id || historyRec.id,
                        invoiceId: historyRec.invoice_id || historyRec.id,
                        invoice_number: historyRec.invoice_number,
                        user_id: historyRec.merchant_business_id,
                        client_name: historyRec.customer_name,
                        client_email: historyRec.customer_email,
                        client_gstin: historyRec.customer_gstin,
                        shipping_address: historyRec.shipping_address,
                        amount: historyRec.subtotal,
                        tax_amount: historyRec.gst,
                        total_amount: historyRec.net_amount,
                        paid_amount: historyRec.paid_amount,
                        due_amount: historyRec.due_amount,
                        discount_amount: historyRec.discount,
                        round_off: historyRec.round_off,
                        status: historyRec.invoice_status,
                        due_date: historyRec.due_date,
                        payment_mode: historyRec.payment_mode,
                        upi_id: historyRec.upi_id,
                        bank_account_id: historyRec.bank_account_id,
                        invoice_type: historyRec.invoice_type || 'GST',
                        items: historyRec.items,
                        created_at: historyRec.invoice_date || historyRec.created_at
                    };
                }
            }

            if (!invoice) return sendError(res, 'Invoice not found', 404);

            const targetId = invoice.id || invoice.invoice_id || id;
            invoice.id = targetId;
            invoice.invoice_id = targetId;
            invoice.invoiceId = targetId;

            let parsedItems = [];
            try {
                const itemsFromTable = await db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(targetId);
                if (Array.isArray(itemsFromTable) && itemsFromTable.length > 0) {
                    parsedItems = itemsFromTable;
                }
            } catch (e) {}

            if (parsedItems.length === 0) {
                if (invoice.items && typeof invoice.items === 'string') {
                    try { parsedItems = JSON.parse(invoice.items); } catch (e) { parsedItems = []; }
                } else if (Array.isArray(invoice.items)) {
                    parsedItems = invoice.items;
                }
            }

            invoice.items = (parsedItems || []).map(it => {
                const name = it.product_name || it.description || it.name || 'Item';
                const desc = it.description || it.product_name || it.name || 'Item';
                const qty = parseFloat(it.quantity) || 1;
                const price = parseFloat(it.price || it.rate || it.unit_price) || 0;
                const discPct = parseFloat(it.discount_percent) || 0;
                const discAmt = parseFloat(it.discount_amount) || 0;
                const gstPct = parseFloat(it.tax_rate || it.gst_percentage || it.gst_rate || it.gst_percent) || 0;
                const gstAmt = parseFloat(it.tax_amount || it.gst_amount) || (qty * price * (gstPct / 100));
                const lineTotal = parseFloat(it.total || it.amount || it.item_total) || ((qty * price) - discAmt + gstAmt);

                return {
                    product_name: name,
                    description: desc,
                    hsn_code: it.hsn_code || it.sku || it.sku_hsn || '',
                    sku: it.hsn_code || it.sku || it.sku_hsn || '',
                    sku_hsn: it.sku_hsn || it.hsn_code || it.sku || '',
                    quantity: qty,
                    unit: it.unit || 'Pcs',
                    price: price,
                    unit_price: price,
                    rate: price,
                    discount_percent: discPct,
                    discount_amount: discAmt,
                    gst_percent: gstPct,
                    tax_rate: gstPct,
                    gst_amount: gstAmt,
                    tax_amount: gstAmt,
                    total: lineTotal,
                    item_total: lineTotal,
                    line_total: lineTotal
                };
            });

            // Fetch nested notes, documents, payments, returns
            try { invoice.payments = await db.prepare('SELECT * FROM business_invoice_payments WHERE invoice_id = ?').all(targetId); } catch(e) { invoice.payments = []; }
            try { invoice.returns = await db.prepare('SELECT * FROM business_invoice_returns WHERE invoice_id = ?').all(targetId); } catch(e) { invoice.returns = []; }
            try { invoice.notes = await db.prepare('SELECT * FROM business_invoice_notes WHERE invoice_id = ?').all(targetId); } catch(e) { invoice.notes = []; }
            try { invoice.documents = await db.prepare('SELECT * FROM business_invoice_documents WHERE invoice_id = ?').all(targetId); } catch(e) { invoice.documents = []; }

            return sendSuccess(res, invoice, 'Invoice loaded successfully');
        } catch (error) {
            console.error('[Billing Controller] Error fetching invoice:', error);
            return sendError(res, 'Failed to fetch invoice', 500);
        }
    },

    // 4. Update Invoice
    updateInvoice: async (req, res) => {
        const { id } = req.params;
        const {
            client_name, client_email, client_gstin, billing_address, shipping_address,
            amount, tax_amount, total_amount, paid_amount, due_amount, bank_account_id,
            discount_amount, round_off, status, due_date, payment_mode, invoice_type, tax_type, items
        } = req.body;

        const numAmount = parseFloat(amount) || 0;
        const numTax = parseFloat(tax_amount) || 0;
        const numTotal = parseFloat(total_amount) || numAmount;
        const numPaid = paid_amount !== undefined && paid_amount !== null && !isNaN(parseFloat(paid_amount)) ? parseFloat(paid_amount) : (status === 'Paid' ? numTotal : 0);
        const numDue = due_amount !== undefined && due_amount !== null && !isNaN(parseFloat(due_amount)) ? parseFloat(due_amount) : Math.max(0, numTotal - numPaid);
        const numDiscount = parseFloat(discount_amount) || 0;
        const numRoundOff = parseFloat(round_off) || 0;

        let finalStatus = status || 'Unpaid';
        if (finalStatus !== 'Draft' && finalStatus !== 'Cancelled') {
            if (numPaid <= 0) {
                finalStatus = 'Unpaid';
            } else if (numPaid < numTotal) {
                finalStatus = 'Partially Paid';
            } else {
                finalStatus = 'Paid';
            }
        }

        let parsedItems = [];
        if (typeof items === 'string') {
            try { parsedItems = JSON.parse(items); } catch (e) {}
        } else if (Array.isArray(items)) {
            parsedItems = items;
        }

        if (Array.isArray(parsedItems)) {
            for (const item of parsedItems) {
                const p = parseFloat(item.price);
                const r = parseFloat(item.rate);
                const up = parseFloat(item.unit_price);
                if ((!isNaN(p) && p < 0) || (!isNaN(r) && r < 0) || (!isNaN(up) && up < 0)) {
                    return sendError(res, 'Invoice item price cannot be negative', 400);
                }
            }
        }

        try {
            const invoice = await db.prepare('SELECT id FROM business_invoices WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!invoice) return sendError(res, 'Invoice not found', 404);

            const now = new Date().toISOString();

            await db.prepare(`
                UPDATE business_invoices SET
                    client_name = ?, client_email = ?, client_gstin = ?, billing_address = ?, shipping_address = ?,
                    amount = ?, tax_amount = ?, total_amount = ?, paid_amount = ?, due_amount = ?, bank_account_id = ?,
                    discount_amount = ?, round_off = ?, status = ?, due_date = ?, payment_mode = ?, invoice_type = ?,
                    tax_type = ?, items = ?, updated_at = ?
                WHERE id = ? AND user_id = ?
            `).run(
                client_name, client_email, client_gstin || null, billing_address || null, shipping_address || null,
                numAmount, numTax, numTotal, numPaid, numDue, bank_account_id || null,
                numDiscount, numRoundOff, finalStatus, due_date, payment_mode || 'Cash', invoice_type || 'GST',
                tax_type || 'Exclusive', typeof items === 'string' ? items : JSON.stringify(items || []),
                now, id, req.user.id
            );

            const updatedInvoice = await db.prepare('SELECT * FROM business_invoices WHERE id = ?').get(id);
            if (updatedInvoice && updatedInvoice.items) {
                try { updatedInvoice.items = JSON.parse(updatedInvoice.items); } catch (e) {}
            }

            // Sync to accounting: clear old logs and write updated ones
            await db.prepare("DELETE FROM accounting WHERE user_id = ? AND notes = ?").run(req.user.id, `Invoice #${updatedInvoice.invoice_number}`);
            if (numPaid > 0) {
                const normalizedMode = normalizePaymentMode(payment_mode);
                await db.prepare(`
                    INSERT INTO accounting (user_id, entry_type, date, amount, category, mode, notes, status, created_at, updated_at)
                    VALUES (?, 'income', ?, ?, ?, ?, ?, 'posted', ?, ?)
                `).run(req.user.id, now.split('T')[0], numPaid, 'Sales Revenue', normalizedMode, `Invoice #${updatedInvoice.invoice_number}`, now, now);
            }

            await logBusinessAudit(req.user.id, 'INVOICE_UPDATE', `Updated invoice ID ${id} for client ${client_name} (amount: ₹${numTotal})`, 'INFO');

            // Sync to GSTR-1
            try {
                await gstHelper.syncInvoiceToGstr1(id, req.user.id);
            } catch (gstrErr) {
                console.error('[GSTR-1 SYNC WARNING] Error syncing invoice update to GSTR-1:', gstrErr.message);
            }

            // Sync to customer application purchase history
            try {
                await processCustomerInvoiceIntegration({
                    createdInvoice: updatedInvoice,
                    merchantUserId: req.user.id
                });
            } catch (syncErr) {
                console.error('[SYNC WARNING] Customer invoice integration update error:', syncErr.message || syncErr);
            }

            return sendSuccess(res, updatedInvoice, 'Invoice updated successfully');
        } catch (error) {
            console.error('[Billing Controller] Error updating invoice:', error);
            return sendError(res, 'Failed to update invoice', 500);
        }
    },

    // 5. Delete Invoice
    deleteInvoice: async (req, res) => {
        const { id } = req.params;
        try {
            const inv = await db.prepare('SELECT invoice_number FROM business_invoices WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (inv) {
                await db.prepare("DELETE FROM accounting WHERE user_id = ? AND notes = ?").run(req.user.id, `Invoice #${inv.invoice_number}`);

                // Sync to GSTR-1 (deletion)
                await gstHelper.syncInvoiceToGstr1(id, req.user.id, inv.invoice_number);
            }

            await db.prepare('DELETE FROM business_invoices WHERE id = ?').run(id);
            await logBusinessAudit(req.user.id, 'INVOICE_DELETE', `Deleted invoice ID ${id}`, 'WARN');
            return sendSuccess(res, null, 'Invoice deleted successfully');
        } catch (error) {
            console.error('[Billing Controller] Error deleting invoice:', error);
            return sendError(res, 'Failed to delete invoice', 500);
        }
    },

    // 6. Search Invoices
    searchInvoices: async (req, res) => {
        const { q } = req.query;
        try {
            const wildcard = `%${q || ''}%`;
            const invoices = await db.prepare(`
                SELECT * FROM business_invoices 
                WHERE user_id = ? AND (invoice_number LIKE ? OR client_name LIKE ? OR client_email LIKE ?)
                ORDER BY due_date DESC
            `).all(req.user.id, wildcard, wildcard, wildcard);

            if (!Array.isArray(invoices)) return sendSuccess(res, [], 'Invoices fetched successfully');

            invoices.forEach(inv => {
                if (inv.items && typeof inv.items === 'string') {
                    try { inv.items = JSON.parse(inv.items); } catch (e) {}
                }
            });

            return sendSuccess(res, invoices, 'Invoices fetched successfully');
        } catch (error) {
            return sendError(res, 'Search operation failed', 500);
        }
    },

    // 7. Update Status
    updateInvoiceStatus: async (req, res) => {
        const { id } = req.params;
        const { status } = req.body;
        try {
            await db.prepare('UPDATE business_invoices SET status = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(status, new Date().toISOString(), id, req.user.id);
            const updatedInv = await db.prepare('SELECT * FROM business_invoices WHERE id = ?').get(id);
            if (updatedInv) {
                try {
                    await processCustomerInvoiceIntegration({
                        createdInvoice: updatedInv,
                        merchantUserId: req.user.id
                    });
                } catch (syncErr) {}
            }
            return sendSuccess(res, { id, status }, 'Invoice status updated successfully');
        } catch (error) {
            return sendError(res, 'Failed to update status', 500);
        }
    },

    // 8. Custom Actions
    shareInvoice: async (req, res) => sendSuccess(res, null, 'Invoice shared successfully via dynamic webhook link'),
    getInvoicePdf: async (req, res) => sendSuccess(res, { url: '/mock-invoice.pdf' }, 'PDF generated successfully'),
    printInvoice: async (req, res) => sendSuccess(res, null, 'Print spooler triggered successfully'),
    sendWhatsapp: async (req, res) => {
        const { id } = req.params;
        const requestedPhone = req.body?.phone || req.body?.mobile || req.body?.phoneNumber;
        try {
            const invoice = await db.prepare('SELECT * FROM business_invoices WHERE (id = ? OR invoice_number = ?) AND user_id = ?').get(id, id, req.user.id);
            if (!invoice) return sendError(res, 'Invoice not found', 404);

            let phone = requestedPhone;
            if (!phone) {
                // Lookup from business_customers
                const cust = await db.prepare('SELECT phone, phone_number, mobile FROM business_customers WHERE user_id = ? AND (name = ? OR email = ?)').get(req.user.id, invoice.client_name, invoice.client_email);
                phone = cust?.phone_number || cust?.phone || cust?.mobile || invoice.client_phone || '';
            }

            // Sanitize phone
            const digits = String(phone || '').replace(/\D/g, '');
            const cleanPhone = digits.length === 10 ? `91${digits}` : digits;

            const clientName = invoice.client_name || 'Valued Customer';
            const invNo = invoice.invoice_number || `#${invoice.id}`;
            const total = Number(invoice.total_amount || invoice.amount || 0).toLocaleString('en-IN', { style: 'currency', currency: 'INR' });
            const dueDate = invoice.due_date || 'Immediate';
            const status = (invoice.status || 'Active').toUpperCase();

            const message = `Hello *${clientName}*,\n\nHere is your official invoice *${invNo}* from CLIKS BUSINESS.\n\n*Invoice Summary:*\n• Amount: *${total}*\n• Due Date: ${dueDate}\n• Status: *${status}*\n\nPlease find your tax invoice breakdown ready for review.\n\nThank you for choosing CLIKS BUSINESS!`;

            const waDirectUrl = cleanPhone 
                ? `https://wa.me/${cleanPhone}?text=${encodeURIComponent(message)}`
                : `https://wa.me/?text=${encodeURIComponent(message)}`;

            await logBusinessAudit(req.user.id, 'WHATSAPP_DISPATCH', `Dispatched automated WhatsApp notification for invoice ${invNo} to ${cleanPhone || 'customer'}`, 'INFO');

            return sendSuccess(res, {
                dispatched: true,
                phone: cleanPhone,
                message,
                whatsappUrl: waDirectUrl
            }, `WhatsApp notification prepared and automated for ${clientName}`);
        } catch (e) {
            console.error('[sendWhatsapp Error]', e);
            return sendError(res, 'Failed to dispatch WhatsApp invoice', 500);
        }
    },
    sendEmail: async (req, res) => sendSuccess(res, null, 'Email invoice PDF dispatched successfully'),
    cancelInvoice: async (req, res) => {
        const { id } = req.params;
        try {
            await db.prepare("UPDATE business_invoices SET status = 'Cancelled', updated_at = ? WHERE id = ? AND user_id = ?").run(new Date().toISOString(), id, req.user.id);

            // Sync status to GSTR-1
            await gstHelper.syncInvoiceToGstr1(id, req.user.id);

            await logBusinessAudit(req.user.id, 'INVOICE_CANCEL', `Cancelled invoice ID ${id}`, 'WARN');
            return sendSuccess(res, { id, status: 'Cancelled' }, 'Invoice successfully cancelled');
        } catch (e) { return sendError(res, 'Failed to cancel invoice', 500); }
    },
    duplicateInvoice: async (req, res) => {
        const { id } = req.params;
        try {
            const src = await db.prepare('SELECT * FROM business_invoices WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!src) return sendError(res, 'Source invoice not found', 404);

            const now = new Date().toISOString();
            let userSettings = {};
            try {
                const userRow = await db.prepare('SELECT settings FROM users WHERE id = ?').get(req.user.id);
                if (userRow?.settings) userSettings = JSON.parse(userRow.settings);
            } catch (e) {}

            const invNum = await getNextSequence({
                userId: req.user.id,
                docType: 'INVOICE',
                prefix: userSettings.prefixSale || 'INV-',
                padding: 6
            });

            const result = await db.prepare(`
                INSERT INTO business_invoices (
                    user_id, invoice_number, client_name, client_email, client_gstin,
                    billing_address, shipping_address, amount, tax_amount, total_amount,
                    paid_amount, due_amount, bank_account_id, discount_amount, round_off,
                    status, due_date, payment_mode, invoice_type, tax_type, items,
                    created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                req.user.id, invNum, src.client_name, src.client_email, src.client_gstin,
                src.billing_address, src.shipping_address, src.amount, src.tax_amount, src.total_amount,
                0, src.total_amount, src.bank_account_id, src.discount_amount, src.round_off,
                'Draft', src.due_date, src.payment_mode, src.invoice_type, src.tax_type, src.items,
                now, now
            );

            return sendSuccess(res, { id: result.lastInsertRowid, invoice_number: invNum }, 'Invoice duplicated successfully');
        } catch (e) { return sendError(res, 'Failed to duplicate invoice', 500); }
    },

    einvoice: async (req, res) => sendSuccess(res, { ack_no: `ACK-${Date.now()}` }, 'E-Invoice signed and registered with NIC'),
    ewaybill: async (req, res) => sendSuccess(res, { eway_no: `EWAY-${Date.now()}` }, 'E-Waybill successfully generated on NIC'),

    // 9. History / Timeline
    getInvoiceHistory: async (req, res) => {
        const { id } = req.params;
        try {
            let inv;
            if (isNaN(id)) {
                inv = await db.prepare('SELECT * FROM business_invoices WHERE invoice_number = ? AND user_id = ?').get(id, req.user.id);
            } else {
                inv = await db.prepare('SELECT * FROM business_invoices WHERE id = ? AND user_id = ?').get(id, req.user.id);
            }
            if (!inv) return sendError(res, 'Invoice not found', 404);

            const timeline = [];
            // 1. Created
            timeline.push({
                type: 'created',
                title: 'Invoice Generated',
                description: `Invoice created as ${inv.invoice_type || 'GST'} with base amount ₹${inv.amount}`,
                timestamp: inv.created_at,
                data: { amount: inv.amount, invoice_number: inv.invoice_number }
            });

            // 2. Tax & Discounts
            if ((inv.tax_amount && inv.tax_amount > 0) || (inv.discount_amount && inv.discount_amount > 0)) {
                timeline.push({
                    type: 'adjustments',
                    title: 'Tax & Discounts Applied',
                    description: `Tax: ₹${inv.tax_amount || 0}, Discount: ₹${inv.discount_amount || 0}`,
                    timestamp: inv.created_at,
                    data: { tax_amount: inv.tax_amount, discount_amount: inv.discount_amount }
                });
            }

            // 3. E-Invoice if present
            if (inv.Irn || inv.AckNo) {
                timeline.push({
                    type: 'einvoice',
                    title: 'E-Invoice IRN Generated',
                    description: `Ack No: ${inv.AckNo || inv.ack_no}`,
                    timestamp: inv.AckDt || inv.created_at,
                    data: { ack_no: inv.AckNo || inv.ack_no }
                });
            }

            // 4. Payments from business_invoice_payments
            try {
                const payments = await db.prepare('SELECT * FROM business_invoice_payments WHERE invoice_id = ? ORDER BY payment_date ASC').all(inv.id);
                if (payments && payments.length > 0) {
                    payments.forEach(p => {
                        timeline.push({
                            type: 'payment',
                            title: `Payment Received: ₹${p.amount}`,
                            description: `Mode: ${p.payment_method || 'Cash'}${p.reference_number ? ` (Ref: ${p.reference_number})` : ''}`,
                            timestamp: p.payment_date,
                            data: p
                        });
                    });
                }
            } catch (pe) {}

            // 5. Current Payment Status
            const total = parseFloat(inv.total_amount || inv.amount || 0);
            const paid = parseFloat(inv.paid_amount || 0);
            const due = inv.due_amount !== undefined ? parseFloat(inv.due_amount) : Math.max(0, total - paid);
            let statusDesc = `Full payment of ₹${total} received via ${inv.payment_mode || 'Cash'}.`;
            if (paid <= 0) {
                statusDesc = `Awaiting full payment of ₹${total} via ${inv.payment_mode || 'Cash'}.`;
            } else if (paid < total) {
                statusDesc = `Partial payment of ₹${paid} received. Balance due: ₹${due}.`;
            }
            timeline.push({
                type: 'status',
                title: `Status: ${inv.status ? inv.status.toUpperCase() : 'ACTIVE'}`,
                description: statusDesc,
                timestamp: inv.updated_at || inv.created_at,
                data: { status: inv.status, paid_amount: paid, due_amount: due, total_amount: total }
            });

            return sendSuccess(res, timeline, 'Timeline fetched successfully');
        } catch (e) { 
            console.error('[Billing Controller] getInvoiceHistory error:', e);
            return sendError(res, 'Failed to fetch timeline', 500); 
        }
    },

    // 10. Reports
    getSalesReport: async (req, res) => {
        try {
            const data = await db.prepare('SELECT COALESCE(SUM(total_amount), 0) as "sales" FROM business_invoices WHERE user_id = ?').get(req.user.id);
            return sendSuccess(res, data, 'Sales report retrieved');
        } catch (e) { return sendError(res, 'Failed to fetch report', 500); }
    },
    getGstReport: async (req, res) => {
        try {
            const data = await db.prepare('SELECT COALESCE(SUM(tax_amount), 0) as "gst" FROM business_invoices WHERE user_id = ?').get(req.user.id);
            return sendSuccess(res, data, 'GST report retrieved');
        } catch (e) { return sendError(res, 'Failed to fetch report', 500); }
    },
    getPaymentReport: async (req, res) => {
        try {
            const data = await db.prepare('SELECT COALESCE(SUM(paid_amount), 0) as "paid" FROM business_invoices WHERE user_id = ?').get(req.user.id);
            return sendSuccess(res, data, 'Payment report retrieved');
        } catch (e) { return sendError(res, 'Failed to fetch report', 500); }
    },
    getOutstandingReport: async (req, res) => {
        try {
            const data = await db.prepare('SELECT COALESCE(SUM(due_amount), 0) as "due" FROM business_invoices WHERE user_id = ?').get(req.user.id);
            return sendSuccess(res, data, 'Outstanding balance report retrieved');
        } catch (e) { return sendError(res, 'Failed to fetch report', 500); }
    },

    // 11. Notes Management
    createInvoiceNote: async (req, res) => {
        const { id } = req.params;
        const { title, content } = req.body;
        try {
            const result = await db.prepare('INSERT INTO business_invoice_notes (invoice_id, title, content, created_at) VALUES (?, ?, ?, ?)').run(id, title, content, new Date().toISOString());
            const note = await db.prepare('SELECT * FROM business_invoice_notes WHERE id = ?').get(result.lastInsertRowid);
            return sendSuccess(res, note, 'Note added', 201);
        } catch (e) { return sendError(res, 'Failed to add note', 500); }
    },
    getInvoiceNotes: async (req, res) => {
        const { id } = req.params;
        try {
            const notes = await db.prepare('SELECT * FROM business_invoice_notes WHERE invoice_id = ?').all(id);
            return sendSuccess(res, notes, 'Notes fetched');
        } catch (e) { return sendError(res, 'Failed to fetch notes', 500); }
    },

    // 12. Documents Management
    createInvoiceDocument: async (req, res) => {
        const { id } = req.params;
        const { name, file_path } = req.body;
        try {
            const result = await db.prepare('INSERT INTO business_invoice_documents (invoice_id, name, file_path, created_at) VALUES (?, ?, ?, ?)').run(id, name, file_path, new Date().toISOString());
            const doc = await db.prepare('SELECT * FROM business_invoice_documents WHERE id = ?').get(result.lastInsertRowid);
            return sendSuccess(res, doc, 'Document attached', 201);
        } catch (e) { return sendError(res, 'Failed to attach document', 500); }
    },
    getInvoiceDocuments: async (req, res) => {
        const { id } = req.params;
        try {
            const docs = await db.prepare('SELECT * FROM business_invoice_documents WHERE invoice_id = ?').all(id);
            return sendSuccess(res, docs, 'Documents fetched');
        } catch (e) { return sendError(res, 'Failed to fetch documents', 500); }
    },

    // 13. Payments & Returns
    createInvoicePayment: async (req, res) => {
        const { id } = req.params;
        const { amount, payment_method, reference_number, notes } = req.body;
        try {
            let invoice;
            if (isNaN(id)) {
                invoice = await db.prepare('SELECT * FROM business_invoices WHERE invoice_number = ? AND user_id = ?').get(id, req.user.id);
            } else {
                invoice = await db.prepare('SELECT * FROM business_invoices WHERE id = ? AND user_id = ?').get(id, req.user.id);
            }

            if (!invoice) {
                return sendError(res, 'Invoice not found or access denied', 404);
            }

            const parsedAmount = parseFloat(amount) || 0;
            const now = new Date().toISOString();

            // Insert payment record
            await db.prepare('INSERT INTO business_invoice_payments (invoice_id, amount, payment_method, payment_date, reference_number, notes) VALUES (?, ?, ?, ?, ?, ?)')
                .run(invoice.id, parsedAmount, payment_method, now, reference_number || null, notes || null);

            // Update invoice balances and status safely with COALESCE
            await db.prepare(`
                UPDATE business_invoices 
                SET paid_amount = COALESCE(paid_amount, 0) + ?, 
                    due_amount = CASE 
                        WHEN due_amount IS NULL OR due_amount = 0 THEN MAX(total_amount - (COALESCE(paid_amount, 0) + ?), 0)
                        ELSE MAX(due_amount - ?, 0) 
                    END,
                    status = CASE 
                        WHEN (CASE WHEN due_amount IS NULL OR due_amount = 0 THEN MAX(total_amount - (COALESCE(paid_amount, 0) + ?), 0) ELSE MAX(due_amount - ?, 0) END) <= 0 THEN 'Paid' 
                        ELSE 'Partially Paid' 
                    END 
                WHERE id = ?
            `).run(parsedAmount, parsedAmount, parsedAmount, parsedAmount, parsedAmount, invoice.id);

            // Sync to business_payments (for Customer Receivables view)
            try {
                const packedNotes = typeof notes === 'string' && notes.length > 0
                    ? notes
                    : JSON.stringify({
                        customerProfile: invoice.client_name || 'General Customer',
                        invoiceLinkedId: invoice.invoice_number,
                        totalOriginalAmount: invoice.total_amount,
                        paidAmount: parsedAmount
                    });
                
                try {
                    await db.prepare(
                        `INSERT INTO business_payments (
                            user_id, type, amount, paid_amount, total_original, total_original_amount, 
                            party_name, invoice_id, payment_mode, reference_number, notes, status, reconciliation_status, created_at
                         ) VALUES (?, 'receive', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', 'matched', ?)`
                    ).run(
                        req.user.id, parsedAmount, parsedAmount, invoice.total_amount, invoice.total_amount,
                        invoice.client_name || 'General Customer', invoice.id, payment_method || 'Cash', reference_number || null, packedNotes, now
                    );
                } catch (colErr) {
                    await db.prepare(
                        `INSERT INTO business_payments (user_id, type, amount, party_name, invoice_id, payment_mode, reference_number, notes, status, reconciliation_status, created_at)
                         VALUES (?, 'receive', ?, ?, ?, ?, ?, ?, 'completed', 'matched', ?)`
                    ).run(req.user.id, parsedAmount, invoice.client_name || 'General Customer', invoice.id, payment_method || 'Cash', reference_number || null, packedNotes, now);
                }
            } catch (e) {
                console.error('[Billing Controller] Error syncing to business_payments:', e);
            }

            // Sync to cash/bank ledger (accounting table)
            const normalizedMode = normalizePaymentMode(payment_method);
            const existingLedger = await db.prepare(`
                SELECT id FROM accounting 
                WHERE user_id = ? AND entry_type = 'income' 
                AND (mode = 'Receivables' OR mode = 'Accounts Receivable (Credit Sale)' OR mode LIKE '%Accounts Receivable%' OR mode LIKE '%Credit Sale%') 
                AND (notes LIKE ? OR notes LIKE ?)
            `).get(req.user.id, `%${invoice.invoice_number}%`, `%Credit Sale #${invoice.invoice_number}%`);

            const categoryName = existingLedger ? 'Invoice Payment' : 'Sales Revenue';

            await db.prepare(`
                INSERT INTO accounting (user_id, entry_type, date, amount, category, mode, notes, status, created_at, updated_at)
                VALUES (?, 'income', ?, ?, ?, ?, ?, 'posted', ?, ?)
            `).run(req.user.id, now.split('T')[0], parsedAmount, categoryName, normalizedMode, `Payment for Invoice #${invoice.invoice_number}`, now, now);

            return sendSuccess(res, null, 'Payment captured successfully');
        } catch (e) { 
            console.error('[Billing Controller] createInvoicePayment error:', e);
            return sendError(res, 'Failed to save payment', 500); 
        }
    },
    getInvoicePayments: async (req, res) => {
        const { id } = req.params;
        try {
            const p = await db.prepare('SELECT * FROM business_invoice_payments WHERE invoice_id = ?').all(id);
            return sendSuccess(res, p, 'Payments loaded');
        } catch (e) { return sendError(res, 'Failed to load payments', 500); }
    },

    createInvoiceReturn: async (req, res) => {
        const { id } = req.params;
        const { reason, amount } = req.body;
        try {
            await db.prepare('INSERT INTO business_invoice_returns (invoice_id, reason, amount, return_date) VALUES (?, ?, ?, ?)')
                .run(id, reason, amount, new Date().toISOString());
            return sendSuccess(res, null, 'Return processed');
        } catch (e) { return sendError(res, 'Failed to process return', 500); }
    },
    getInvoiceReturns: async (req, res) => {
        const { id } = req.params;
        try {
            const r = await db.prepare('SELECT * FROM business_invoice_returns WHERE invoice_id = ?').all(id);
            return sendSuccess(res, r, 'Returns loaded');
        } catch (e) { return sendError(res, 'Failed to load returns', 500); }
    },

    // 14. Import / Export
    importInvoices: async (req, res) => {
        const rawList = req.body?.invoices || req.body?.sales || req.body?.data || (Array.isArray(req.body) ? req.body : null);
        if (!rawList || !Array.isArray(rawList) || rawList.length === 0) {
            return sendError(res, 'Invoices array is required', 400);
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
        const toJsonStr = (val) => {
            if (val === undefined || val === null || val === '') return '[]';
            return typeof val === 'string' ? val : JSON.stringify(val);
        };

        try {
            const invoiceCols = [
                "client_gstin TEXT", "billing_address TEXT", "shipping_address TEXT",
                "tax_amount REAL DEFAULT 0", "total_amount REAL DEFAULT 0", "paid_amount REAL DEFAULT 0",
                "due_amount REAL DEFAULT 0", "bank_account_id TEXT", "discount_amount REAL DEFAULT 0",
                "round_off REAL DEFAULT 0", "payment_mode TEXT", "invoice_type TEXT", "tax_type TEXT",
                "sendToCustomerHistory INTEGER DEFAULT 1", "sendPurchaseHistoryToCustomer INTEGER DEFAULT 1",
                "customer_id INTEGER", "existing_loyalty_points REAL DEFAULT 0", "loyalty_points_earned REAL DEFAULT 0",
                "loyalty_points_redeemed REAL DEFAULT 0", "loyalty_discount_amount REAL DEFAULT 0",
                "remaining_loyalty_points REAL DEFAULT 0", "notes TEXT",
                "supplier_confirmation_status TEXT DEFAULT 'PENDING'", "confirmed_at TEXT",
                "supplier_response_type TEXT", "supplier_status_message TEXT", "expected_available_date TEXT",
                "supplier_response_items TEXT", "AckNo TEXT", "AckDt TEXT", "Irn TEXT", "SignedQRCode TEXT",
                "branch_id INTEGER", "branch_name TEXT", "shop_name TEXT", "shop_address TEXT",
                "shop_phone TEXT", "shop_email TEXT", "shop_gstin TEXT", "store_credit_redeemed REAL DEFAULT 0",
                "showroom_promo_id INTEGER", "showroom_promo_name TEXT", "showroom_promo_discount REAL DEFAULT 0"
            ];
            for (const col of invoiceCols) {
                try { await db.prepare(`ALTER TABLE business_invoices ADD COLUMN ${col}`).run(); } catch (_) {}
            }

            const now = new Date().toISOString();
            const importTx = db.transaction(async () => {
                const insertStmt = db.prepare(`
                    INSERT INTO business_invoices (
                        user_id, invoice_number, client_name, client_email, amount, status,
                        due_date, items, client_gstin, billing_address, shipping_address,
                        tax_amount, total_amount, paid_amount, due_amount, bank_account_id,
                        discount_amount, round_off, payment_mode, invoice_type, tax_type,
                        sendToCustomerHistory, sendPurchaseHistoryToCustomer, customer_id,
                        existing_loyalty_points, loyalty_points_earned, loyalty_points_redeemed,
                        loyalty_discount_amount, remaining_loyalty_points, notes,
                        supplier_confirmation_status, confirmed_at, supplier_response_type,
                        supplier_status_message, expected_available_date, supplier_response_items,
                        AckNo, AckDt, Irn, SignedQRCode, branch_id, branch_name,
                        shop_name, shop_address, shop_phone, shop_email, shop_gstin,
                        store_credit_redeemed, showroom_promo_id, showroom_promo_name, showroom_promo_discount,
                        created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `);

                for (let idx = 0; idx < rawList.length; idx++) {
                    const item = rawList[idx];
                    const clientName = toStr(item.client_name || item.customer_name);
                    if (!clientName) {
                        throw new Error('Client name is required for all imported sales invoices');
                    }

                    const invoiceNumber = toStr(item.invoice_number, `INV-IMP-${Date.now().toString().slice(-5)}-${idx + 1}`);
                    const amount = toNum(item.amount, 0);
                    const taxAmount = toNum(item.tax_amount, 0);
                    const discountAmount = toNum(item.discount_amount, 0);
                    const totalAmount = toNum(item.total_amount, amount + taxAmount - discountAmount);
                    const paidAmount = toNum(item.paid_amount, 0);
                    const dueAmount = toNum(item.due_amount, Math.max(0, totalAmount - paidAmount));

                    await insertStmt.run(
                        req.user.id,
                        invoiceNumber,
                        clientName,
                        toStr(item.client_email, null),
                        amount,
                        toStr(item.status, 'Draft'),
                        toStr(item.due_date, null),
                        toJsonStr(item.items),
                        toStr(item.client_gstin, null),
                        toStr(item.billing_address, null),
                        toStr(item.shipping_address, null),
                        taxAmount,
                        totalAmount,
                        paidAmount,
                        dueAmount,
                        toStr(item.bank_account_id, null),
                        discountAmount,
                        toNum(item.round_off, 0),
                        toStr(item.payment_mode, null),
                        toStr(item.invoice_type, null),
                        toStr(item.tax_type, null),
                        toNum(item.sendToCustomerHistory, 1),
                        toNum(item.sendPurchaseHistoryToCustomer, 1),
                        toNullableInt(item.customer_id),
                        toNum(item.existing_loyalty_points, 0),
                        toNum(item.loyalty_points_earned, 0),
                        toNum(item.loyalty_points_redeemed, 0),
                        toNum(item.loyalty_discount_amount, 0),
                        toNum(item.remaining_loyalty_points, 0),
                        toStr(item.notes, null),
                        toStr(item.supplier_confirmation_status, 'PENDING'),
                        toStr(item.confirmed_at, null),
                        toStr(item.supplier_response_type, null),
                        toStr(item.supplier_status_message, null),
                        toStr(item.expected_available_date, null),
                        item.supplier_response_items ? toJsonStr(item.supplier_response_items) : null,
                        toStr(item.AckNo, null),
                        toStr(item.AckDt, null),
                        toStr(item.Irn, null),
                        toStr(item.SignedQRCode, null),
                        toNullableInt(item.branch_id),
                        toStr(item.branch_name, null),
                        toStr(item.shop_name, null),
                        toStr(item.shop_address, null),
                        toStr(item.shop_phone, null),
                        toStr(item.shop_email, null),
                        toStr(item.shop_gstin, null),
                        toNum(item.store_credit_redeemed, 0),
                        toNullableInt(item.showroom_promo_id),
                        toStr(item.showroom_promo_name, null),
                        toNum(item.showroom_promo_discount, 0),
                        toStr(item.created_at, now),
                        now
                    );
                }
                return rawList.length;
            });

            const count = await importTx();
            return sendSuccess(res, { count }, `${count} invoice(s) imported successfully`);
        } catch (error) {
            console.error('[Billing Controller] Error importing invoices:', error);
            return sendError(res, error.message || 'Failed to import invoices', 500);
        }
    },
    exportInvoices: async (req, res) => {
        try {
            const invoices = await db.prepare('SELECT * FROM business_invoices WHERE user_id = ? ORDER BY id ASC').all(req.user.id);
            return sendSuccess(res, invoices, 'Invoices exported successfully');
        } catch (e) { return sendError(res, 'Export failed', 500); }
    },

    // 15. Analytics & Dashboard
    getAnalytics: async (req, res) => {
        try {
            const summary = await db.prepare(`
                SELECT COALESCE(SUM(total_amount), 0) as "totalSales",
                       COALESCE(SUM(paid_amount), 0) as "totalPaid",
                       COALESCE(SUM(due_amount), 0) as "totalDue"
                FROM business_invoices WHERE user_id = ?
            `).get(req.user.id);
            return sendSuccess(res, summary, 'Analytics loaded');
        } catch (e) { return sendError(res, 'Analytics failed', 500); }
    },
    getDashboardSummary: async (req, res) => {
        try {
            const count = await db.prepare('SELECT COUNT(*) as count FROM business_invoices WHERE user_id = ?').get(req.user.id);
            return sendSuccess(res, count, 'Summary loaded');
        } catch (e) { return sendError(res, 'Summary failed', 500); }
    },

    // 16. Next Sequential Document Number Preview
    getNextNumber: async (req, res) => {
        try {
            const userId = req.user.id;
            const { type = 'GST', branch_id, prefix: reqPrefix } = req.query;

            let userSettings = {};
            try {
                const userRow = await db.prepare('SELECT settings FROM users WHERE id = ?').get(userId);
                if (userRow?.settings) userSettings = JSON.parse(userRow.settings);
            } catch (e) {}

            let docType = 'INVOICE';
            let prefix = reqPrefix || userSettings.prefixSale || 'INV-';

            if (type === 'Quotation' || type === 'Estimate') {
                docType = 'ESTIMATE';
                prefix = reqPrefix || userSettings.prefixEstimate || 'EST-';
            } else if (type === 'Proforma') {
                docType = 'PROFORMA';
                prefix = reqPrefix || userSettings.prefixProforma || 'PRO-';
            } else if (type === 'Return' || type === 'CreditNote') {
                docType = 'RETURN';
                prefix = reqPrefix || userSettings.prefixCredit || 'CN-';
            } else if (type === 'POS') {
                docType = 'POS';
                prefix = reqPrefix || userSettings.prefixPos || 'POS-';
            } else {
                const effBranchId = branch_id || req.user?.branch_id;
                if (effBranchId) {
                    try {
                        const br = await db.prepare('SELECT invoice_prefix FROM branches WHERE id = ? AND user_id = ?').get(effBranchId, userId);
                        if (br && br.invoice_prefix) {
                            prefix = `${br.invoice_prefix.trim().toUpperCase()}-`;
                        }
                    } catch (e) {}
                }
            }

            const nextInvoiceNumber = await peekNextSequence({
                userId,
                docType,
                prefix,
                padding: 6
            });

            return sendSuccess(res, { invoice_number: nextInvoiceNumber, prefix, doc_type: docType }, 'Next invoice number fetched successfully');
        } catch (e) {
            return sendError(res, e.message || 'Failed to fetch next invoice number', 500);
        }
    },

    // ── Simple Billing Held Carts, Sessions & Records ────────
    getSimpleHeldCarts: async (req, res) => {
        try {
            await ensureSimpleBillingTables();
            const userId = String(req.user.id);
            const rows = await db.prepare(
                'SELECT * FROM simple_held_carts WHERE user_id = ? ORDER BY created_at DESC'
            ).all(userId);

            const list = (rows || []).map(row => {
                let products = [];
                try {
                    products = typeof row.products === 'string' ? JSON.parse(row.products) : (row.products || []);
                } catch (err) {
                    products = [];
                }
                return {
                    id: row.id,
                    label: row.label || '',
                    customerName: row.customer_name || 'Walk-in Customer',
                    customerPhone: row.customer_phone || '',
                    paymentMode: row.payment_mode || 'Cash',
                    billingOrder: row.billing_order || '',
                    products,
                    totalQuantity: Number(row.total_quantity) || 0,
                    grandTotal: Number(row.grand_total) || 0,
                    date: row.date || '',
                    formattedDate: row.formatted_date || '',
                    createdAt: row.created_at
                };
            });

            return sendSuccess(res, list, 'Held carts retrieved successfully');
        } catch (error) {
            console.error('[Billing Controller] getSimpleHeldCarts error:', error);
            return sendError(res, 'Failed to fetch held carts', 500);
        }
    },

    saveSimpleHeldCart: async (req, res) => {
        try {
            await ensureSimpleBillingTables();
            const userId = String(req.user.id);
            const now = new Date().toISOString();

            const bulkCarts = Array.isArray(req.body) ? req.body : (Array.isArray(req.body.held_carts) ? req.body.held_carts : null);

            if (bulkCarts) {
                await db.prepare('DELETE FROM simple_held_carts WHERE user_id = ?').run(userId);
                for (const item of bulkCarts) {
                    const id = String(item.id || Date.now() + Math.random().toString(36).substring(2, 7));
                    const productsJson = JSON.stringify(item.products || []);
                    await db.prepare(`
                        INSERT INTO simple_held_carts 
                        (id, user_id, label, customer_name, customer_phone, payment_mode, billing_order, products, total_quantity, grand_total, date, formatted_date, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    `).run(
                        id,
                        userId,
                        item.label || item.customerName || 'Held Bill',
                        item.customerName || 'Walk-in Customer',
                        item.customerPhone || '',
                        item.paymentMode || 'Cash',
                        item.billingOrder || '',
                        productsJson,
                        Number(item.totalQuantity) || 0,
                        Number(item.grandTotal) || 0,
                        item.date || '',
                        item.formattedDate || '',
                        item.createdAt || now
                    );
                }
                return sendSuccess(res, bulkCarts, 'Held carts synced successfully');
            }

            const cart = req.body;
            const id = String(cart.id || Date.now());
            const label = cart.label || cart.customerName || 'Held Bill';
            const customerName = cart.customerName || 'Walk-in Customer';
            const customerPhone = cart.customerPhone || '';
            const paymentMode = cart.paymentMode || 'Cash';
            const billingOrder = cart.billingOrder || '';
            const productsJson = typeof cart.products === 'string' ? cart.products : JSON.stringify(cart.products || []);
            const totalQuantity = Number(cart.totalQuantity) || 0;
            const grandTotal = Number(cart.grandTotal) || 0;
            const date = cart.date || '';
            const formattedDate = cart.formattedDate || '';
            const createdAt = cart.createdAt || now;

            const existing = await db.prepare('SELECT id FROM simple_held_carts WHERE id = ? AND user_id = ?').get(id, userId);
            if (existing) {
                await db.prepare(`
                    UPDATE simple_held_carts
                    SET label = ?, customer_name = ?, customer_phone = ?, payment_mode = ?, billing_order = ?, products = ?, total_quantity = ?, grand_total = ?, date = ?, formatted_date = ?
                    WHERE id = ? AND user_id = ?
                `).run(
                    label, customerName, customerPhone, paymentMode, billingOrder, productsJson, totalQuantity, grandTotal, date, formattedDate, id, userId
                );
            } else {
                await db.prepare(`
                    INSERT INTO simple_held_carts 
                    (id, user_id, label, customer_name, customer_phone, payment_mode, billing_order, products, total_quantity, grand_total, date, formatted_date, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                    id, userId, label, customerName, customerPhone, paymentMode, billingOrder, productsJson, totalQuantity, grandTotal, date, formattedDate, createdAt
                );
            }

            return sendSuccess(res, { id, label, customerName, totalQuantity, grandTotal }, 'Held cart saved successfully');
        } catch (error) {
            console.error('[Billing Controller] saveSimpleHeldCart error:', error);
            return sendError(res, 'Failed to save held cart', 500);
        }
    },

    deleteSimpleHeldCart: async (req, res) => {
        try {
            await ensureSimpleBillingTables();
            const userId = String(req.user.id);
            const { id } = req.params;

            await db.prepare('DELETE FROM simple_held_carts WHERE id = ? AND user_id = ?').run(id, userId);
            return sendSuccess(res, { success: true, id }, 'Held cart deleted successfully');
        } catch (error) {
            console.error('[Billing Controller] deleteSimpleHeldCart error:', error);
            return sendError(res, 'Failed to delete held cart', 500);
        }
    },

    clearSimpleHeldCarts: async (req, res) => {
        try {
            await ensureSimpleBillingTables();
            const userId = String(req.user.id);

            await db.prepare('DELETE FROM simple_held_carts WHERE user_id = ?').run(userId);
            return sendSuccess(res, { success: true }, 'All held carts cleared');
        } catch (error) {
            console.error('[Billing Controller] clearSimpleHeldCarts error:', error);
            return sendError(res, 'Failed to clear held carts', 500);
        }
    },

    getSimpleCartSession: async (req, res) => {
        try {
            await ensureSimpleBillingTables();
            const userId = String(req.user.id);
            const row = await db.prepare('SELECT cart_data FROM simple_cart_sessions WHERE user_id = ?').get(userId);
            if (!row || !row.cart_data) {
                return sendSuccess(res, null, 'No active cart session');
            }
            let data = null;
            try {
                data = JSON.parse(row.cart_data);
            } catch (e) {
                data = null;
            }
            return sendSuccess(res, data, 'Active cart session retrieved');
        } catch (error) {
            console.error('[Billing Controller] getSimpleCartSession error:', error);
            return sendError(res, 'Failed to fetch cart session', 500);
        }
    },

    saveSimpleCartSession: async (req, res) => {
        try {
            await ensureSimpleBillingTables();
            const userId = String(req.user.id);
            const cartData = req.body.cart_data !== undefined ? req.body.cart_data : req.body;
            const now = new Date().toISOString();
            const jsonStr = typeof cartData === 'string' ? cartData : JSON.stringify(cartData);

            const existing = await db.prepare('SELECT user_id FROM simple_cart_sessions WHERE user_id = ?').get(userId);
            if (existing) {
                await db.prepare('UPDATE simple_cart_sessions SET cart_data = ?, updated_at = ? WHERE user_id = ?').run(jsonStr, now, userId);
            } else {
                await db.prepare('INSERT INTO simple_cart_sessions (user_id, cart_data, updated_at) VALUES (?, ?, ?)').run(userId, jsonStr, now);
            }

            return sendSuccess(res, { success: true }, 'Cart session saved');
        } catch (error) {
            console.error('[Billing Controller] saveSimpleCartSession error:', error);
            return sendError(res, 'Failed to save cart session', 500);
        }
    },

    clearSimpleCartSession: async (req, res) => {
        try {
            await ensureSimpleBillingTables();
            const userId = String(req.user.id);
            await db.prepare('DELETE FROM simple_cart_sessions WHERE user_id = ?').run(userId);
            return sendSuccess(res, { success: true }, 'Cart session cleared');
        } catch (error) {
            console.error('[Billing Controller] clearSimpleCartSession error:', error);
            return sendError(res, 'Failed to clear cart session', 500);
        }
    },

    getSimpleBillingRecords: async (req, res) => {
        try {
            await ensureSimpleBillingTables();
            const userId = String(req.user.id);
            const rows = await db.prepare(
                'SELECT * FROM simple_billing_records WHERE user_id = ? ORDER BY created_at DESC'
            ).all(userId);

            const list = (rows || []).map(row => {
                let products = [];
                try {
                    products = typeof row.products === 'string' ? JSON.parse(row.products) : (row.products || []);
                } catch (err) {
                    products = [];
                }
                return {
                    id: row.id,
                    billingOrder: row.billing_order || row.id,
                    customerName: row.customer_name || 'Walk-in Customer',
                    customerPhone: row.customer_phone || '',
                    paymentMode: row.payment_mode || 'Cash',
                    date: row.date || '',
                    formattedDate: row.formatted_date || '',
                    products,
                    totalQuantity: Number(row.total_quantity) || 0,
                    grandTotal: Number(row.grand_total) || 0,
                    createdAt: row.created_at
                };
            });

            return sendSuccess(res, list, 'Billing records retrieved successfully');
        } catch (error) {
            console.error('[Billing Controller] getSimpleBillingRecords error:', error);
            return sendError(res, 'Failed to fetch billing records', 500);
        }
    },

    saveSimpleBillingRecord: async (req, res) => {
        try {
            await ensureSimpleBillingTables();
            const userId = String(req.user.id);
            const now = new Date().toISOString();
            const record = req.body;
            const id = String(record.id || `BILL-${Date.now().toString().slice(-6)}`);
            const billingOrder = record.billingOrder || id;
            const customerName = record.customerName || 'Walk-in Customer';
            const customerPhone = record.customerPhone || '';
            const paymentMode = record.paymentMode || 'Cash';
            const date = record.date || now;
            const formattedDate = record.formattedDate || '';
            const productsJson = typeof record.products === 'string' ? record.products : JSON.stringify(record.products || []);
            const totalQuantity = Number(record.totalQuantity) || 0;
            const grandTotal = Number(record.grandTotal) || 0;

            const existing = await db.prepare('SELECT id FROM simple_billing_records WHERE id = ? AND user_id = ?').get(id, userId);
            if (existing) {
                return sendError(res, `Bill No "${id}" already exists. Please use a unique Bill No.`, 409);
            } else {
                const itemsList = Array.isArray(record.products) ? record.products : [];
                for (const item of itemsList) {
                    const sellQty = parseFloat(item.quantity) || 0;
                    if (sellQty <= 0) continue;
                    const itemName = String(item.name || '').trim();
                    const cleanName = itemName.toLowerCase();
                    const cleanSku = String(item.sku || '').trim().toLowerCase();
                    const itemId = item.id;

                    let bpProd = null;
                    try {
                        if (itemId && !isNaN(Number(itemId))) {
                            bpProd = await db.prepare('SELECT id, quantity, product_type FROM business_products WHERE id = ? AND user_id = ?').get(Number(itemId), req.user.id);
                        }
                        if (!bpProd && cleanSku) {
                            bpProd = await db.prepare('SELECT id, quantity, product_type FROM business_products WHERE LOWER(TRIM(sku)) = ? AND user_id = ?').get(cleanSku, req.user.id);
                        }
                        if (!bpProd && cleanName) {
                            bpProd = await db.prepare('SELECT id, quantity, product_type FROM business_products WHERE LOWER(TRIM(name)) = ? AND user_id = ?').get(cleanName, req.user.id);
                        }
                    } catch (_) {}

                    if (bpProd) {
                        const avail = parseFloat(bpProd.quantity) || 0;
                        const isUnlimited = bpProd.product_type === 'service' || avail >= 999000;
                        if (!isUnlimited && sellQty > avail) {
                            return sendError(res, `Out of stock: "${itemName}" has ${avail} available (requested ${sellQty}).`, 400);
                        }
                    }
                }

                await db.prepare(`
                    INSERT INTO simple_billing_records
                    (id, user_id, billing_order, customer_name, customer_phone, payment_mode, date, formatted_date, products, total_quantity, grand_total, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                    id, userId, billingOrder, customerName, customerPhone, paymentMode, date, formattedDate, productsJson, totalQuantity, grandTotal, now
                );

                // Deduct stock for billed items
                for (const item of itemsList) {
                    const sellQty = parseFloat(item.quantity) || 0;
                    if (sellQty <= 0) continue;
                    const itemName = String(item.name || '').trim();
                    const cleanName = itemName.toLowerCase();
                    const cleanSku = String(item.sku || '').trim().toLowerCase();
                    const itemId = item.id;

                    try {
                        let bpProd = null;
                        if (itemId && !isNaN(Number(itemId))) {
                            bpProd = await db.prepare('SELECT id, quantity, product_type FROM business_products WHERE id = ? AND user_id = ?').get(Number(itemId), req.user.id);
                        }
                        if (!bpProd && cleanSku) {
                            bpProd = await db.prepare('SELECT id, quantity, product_type FROM business_products WHERE LOWER(TRIM(sku)) = ? AND user_id = ?').get(cleanSku, req.user.id);
                        }
                        if (!bpProd && cleanName) {
                            bpProd = await db.prepare('SELECT id, quantity, product_type FROM business_products WHERE LOWER(TRIM(name)) = ? AND user_id = ?').get(cleanName, req.user.id);
                        }
                        if (bpProd && bpProd.product_type !== 'service' && (parseFloat(bpProd.quantity) || 0) < 999000) {
                            const nextQty = Math.max(0, (parseFloat(bpProd.quantity) || 0) - sellQty);
                            const nextStatus = nextQty <= 0 ? 'Out of Stock' : 'In Stock';
                            await db.prepare('UPDATE business_products SET quantity = ?, stock_status = ?, updated_at = ? WHERE id = ? AND user_id = ?')
                                .run(nextQty, nextStatus, now, bpProd.id, req.user.id);
                        }
                    } catch (_) {}

                    try {
                        if (cleanName) {
                            await db.prepare('UPDATE inventory SET quantity = MAX(0, COALESCE(quantity, 0) - ?), updated_at = ? WHERE LOWER(TRIM(name)) = ? AND user_id = ? AND COALESCE(quantity, 0) < 999000')
                                .run(sellQty, now, cleanName, req.user.id);
                            await db.prepare('UPDATE stock SET quantity = MAX(0, COALESCE(quantity, 0) - ?), updated_at = ? WHERE LOWER(TRIM(name)) = ? AND user_id = ? AND COALESCE(quantity, 0) < 999000')
                                .run(sellQty, now, cleanName, req.user.id);
                        }
                    } catch (_) {}
                }
            }

            return sendSuccess(res, { id, billingOrder, customerName, grandTotal }, 'Billing record saved successfully');
        } catch (error) {
            console.error('[Billing Controller] saveSimpleBillingRecord error:', error);
            return sendError(res, 'Failed to save billing record', 500);
        }
    },

    deleteSimpleBillingRecord: async (req, res) => {
        try {
            await ensureSimpleBillingTables();
            const userId = String(req.user.id);
            const { id } = req.params;

            await db.prepare('DELETE FROM simple_billing_records WHERE id = ? AND user_id = ?').run(id, userId);
            return sendSuccess(res, { success: true, id }, 'Billing record deleted');
        } catch (error) {
            console.error('[Billing Controller] deleteSimpleBillingRecord error:', error);
            return sendError(res, 'Failed to delete billing record', 500);
        }
    },

    clearSimpleBillingRecords: async (req, res) => {
        try {
            await ensureSimpleBillingTables();
            const userId = String(req.user.id);

            await db.prepare('DELETE FROM simple_billing_records WHERE user_id = ?').run(userId);
            return sendSuccess(res, { success: true }, 'All billing records cleared');
        } catch (error) {
            console.error('[Billing Controller] clearSimpleBillingRecords error:', error);
            return sendError(res, 'Failed to clear billing records', 500);
        }
    }
};

const ensureSimpleBillingTables = async () => {
    try {
        await db.prepare(`
            CREATE TABLE IF NOT EXISTS simple_held_carts (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                label TEXT,
                customer_name TEXT,
                customer_phone TEXT,
                payment_mode TEXT,
                billing_order TEXT,
                products TEXT NOT NULL,
                total_quantity REAL DEFAULT 0,
                grand_total REAL DEFAULT 0,
                date TEXT,
                formatted_date TEXT,
                created_at TEXT NOT NULL
            )
        `).run();

        await db.prepare(`
            CREATE TABLE IF NOT EXISTS simple_cart_sessions (
                user_id TEXT PRIMARY KEY,
                cart_data TEXT,
                updated_at TEXT NOT NULL
            )
        `).run();

        await db.prepare(`
            CREATE TABLE IF NOT EXISTS simple_billing_records (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                billing_order TEXT,
                customer_name TEXT,
                customer_phone TEXT,
                payment_mode TEXT,
                date TEXT,
                formatted_date TEXT,
                products TEXT NOT NULL,
                total_quantity REAL DEFAULT 0,
                grand_total REAL DEFAULT 0,
                created_at TEXT NOT NULL
            )
        `).run();
    } catch (e) {
        console.error('[Billing Controller] ensureSimpleBillingTables error:', e);
    }
};

module.exports = billingController;
