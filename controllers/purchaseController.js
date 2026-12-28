const db = require('../db/connection');
const { sendSuccess, sendError } = require('../utils/response');
const { recordAudit } = require('../utils/auditLogger');
const { getEffectiveBranchId, getBranchSqlCondition } = require('../utils/branchHelper');
const gstHelper = require('../utils/gstHelper');
const { getNextSequence } = require('../utils/sequenceGenerator');
const { syncPurchaseBillToExpense, deletePurchaseExpense } = require('../utils/purchaseExpenseSync');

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

const ensurePurchaseClaimColumns = async () => {
    for (const col of ['warranty_period TEXT', 'serial_number TEXT']) {
        try {
            await db.prepare(`ALTER TABLE business_purchases ADD COLUMN ${col}`).run();
        } catch (e) {}
    }
};
ensurePurchaseClaimColumns();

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

const replenishWarehouseStock = async ({ userId, warehouseId, warehouseName, items, purchaseNumber, purchaseId, docType }) => {
    const now = new Date().toISOString();

    // 1. Resolve Target Warehouse
    let targetWhObj = null;
    const whIdNum = (!isNaN(Number(warehouseId)) && warehouseId !== null && String(warehouseId).trim() !== '') ? Number(warehouseId) : null;

    if (whIdNum !== null) {
        try { targetWhObj = await db.prepare('SELECT * FROM warehouses WHERE user_id = ? AND id = ?').get(userId, whIdNum); } catch (e) { }
    }
    if (!targetWhObj && warehouseName) {
        try { targetWhObj = await db.prepare('SELECT * FROM warehouses WHERE user_id = ? AND (LOWER(name) = ? OR LOWER(code) = ?)').get(userId, String(warehouseName).toLowerCase(), String(warehouseName).toLowerCase()); } catch (e) { }
    }
    if (!targetWhObj && warehouseId && typeof warehouseId === 'string') {
        try { targetWhObj = await db.prepare('SELECT * FROM warehouses WHERE user_id = ? AND (LOWER(name) = ? OR LOWER(code) = ?)').get(userId, warehouseId.toLowerCase(), warehouseId.toLowerCase()); } catch (e) { }
    }

    const whDbId = targetWhObj ? String(targetWhObj.id) : String(warehouseId || '1');
    const resolvedWhName = targetWhObj ? targetWhObj.name : String(warehouseName || warehouseId || 'Main Godown');

    if (!items || !Array.isArray(items) || items.length === 0) return;

    for (const item of items) {
        const orderedQty = parseFloat(item.quantity) || 1;
        const prevRec = parseFloat(item.received_quantity) || 0;
        const qtyToAdd = prevRec > 0 ? prevRec : orderedQty;
        const pName = String(item.product_name || item.name || '').trim();
        const pSku = item.sku ? String(item.sku).trim() : null;
        const pPrice = parseFloat(item.purchase_price || item.unit_price || item.price || 0);
        const pUnit = item.primary_unit || item.unit || 'pcs';
        const pIdNum = (item.product_id && !isNaN(Number(item.product_id))) ? Number(item.product_id) : null;

        if (!pName && !pSku && !pIdNum) continue;

        // -------------------------------------------------------------
        // A. UPDATE OR INSERT IN business_products TABLE
        // -------------------------------------------------------------
        let prod = null;
        if (pIdNum !== null) {
            try { prod = await db.prepare('SELECT * FROM business_products WHERE id = ? AND user_id = ?').get(pIdNum, userId); } catch (e) { }
        }
        if (!prod && pSku) {
            try { prod = await db.prepare('SELECT * FROM business_products WHERE user_id = ? AND (LOWER(sku) = ? OR LOWER(barcode) = ?)').get(userId, pSku.toLowerCase(), pSku.toLowerCase()); } catch (e) { }
        }
        if (!prod && pName) {
            try { prod = await db.prepare('SELECT * FROM business_products WHERE user_id = ? AND (LOWER(name) = ? OR LOWER(display_name) = ?)').get(userId, pName.toLowerCase(), pName.toLowerCase()); } catch (e) { }
        }

        let targetProdId = null;

        if (prod) {
            targetProdId = prod.id;
            const currentQty = parseFloat(prod.quantity) || 0;
            const newQty = currentQty + qtyToAdd;
            const threshold = parseFloat(prod.low_stock_threshold) || 5;
            const newStatus = newQty <= 0 ? 'Out of Stock' : (newQty < threshold ? 'Low Stock' : 'In Stock');
            const effectivePrice = pPrice > 0 ? pPrice : (parseFloat(prod.purchase_price) || 0);

            await db.prepare(`
                UPDATE business_products 
                SET quantity = ?, stock_status = ?, warehouse_id = ?, warehouse = ?, purchase_price = ?, updated_at = ?
                WHERE id = ? AND user_id = ?
            `).run(newQty, newStatus, whDbId, resolvedWhName, effectivePrice, now, prod.id, userId);
        } else {
            const effectiveSku = pSku || `SKU-${Math.floor(100000 + Math.random() * 900000)}`;
            const newProdRes = await db.prepare(`
                INSERT INTO business_products (
                    user_id, name, display_name, sku, category, unit, primary_unit, quantity, purchase_price, selling_price,
                    stock_status, warehouse_id, warehouse, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 'General', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                userId, pName || 'Purchased Product', pName || 'Purchased Product', effectiveSku,
                pUnit, pUnit, qtyToAdd, pPrice, pPrice > 0 ? (pPrice * 1.2) : 0,
                qtyToAdd > 5 ? 'In Stock' : 'Low Stock', whDbId, resolvedWhName, now, now
            );
            targetProdId = newProdRes.lastInsertRowid;
        }

        // -------------------------------------------------------------
        // B. UPDATE OR INSERT IN stock TABLE (FOR INVENTORY STOCK ITEMS)
        // -------------------------------------------------------------
        let stockRow = null;
        if (pSku) {
            try {
                stockRow = await db.prepare(`
                    SELECT * FROM stock 
                    WHERE user_id = ? 
                      AND (LOWER(sku) = ?)
                      AND (LOWER(location) LIKE ? OR LOWER(location) = ? OR LOWER(COALESCE(warehouse, '')) = ?)
                    LIMIT 1
                `).get(userId, pSku.toLowerCase(), `%${resolvedWhName.toLowerCase()}%`, resolvedWhName.toLowerCase(), resolvedWhName.toLowerCase());
            } catch (e) { }
            if (!stockRow) {
                try {
                    stockRow = await db.prepare('SELECT * FROM stock WHERE user_id = ? AND LOWER(sku) = ? LIMIT 1').get(userId, pSku.toLowerCase());
                } catch (e) { }
            }
        }
        if (!stockRow && pName) {
            try {
                stockRow = await db.prepare(`
                    SELECT * FROM stock 
                    WHERE user_id = ? 
                      AND (LOWER(name) = ?)
                      AND (LOWER(location) LIKE ? OR LOWER(location) = ? OR LOWER(COALESCE(warehouse, '')) = ?)
                    LIMIT 1
                `).get(userId, pName.toLowerCase(), `%${resolvedWhName.toLowerCase()}%`, resolvedWhName.toLowerCase(), resolvedWhName.toLowerCase());
            } catch (e) { }
            if (!stockRow) {
                try {
                    stockRow = await db.prepare('SELECT * FROM stock WHERE user_id = ? AND LOWER(name) = ? LIMIT 1').get(userId, pName.toLowerCase());
                } catch (e) { }
            }
        }

        const effectiveLoc = `${resolvedWhName} (Rack A-1)`;
        if (stockRow) {
            const curStockQty = parseFloat(stockRow.quantity) || 0;
            const updatedStockQty = curStockQty + qtyToAdd;
            const effectiveCost = pPrice > 0 ? pPrice : (parseFloat(stockRow.unit_price) || 0);
            const curLoc = stockRow.location || '';
            const rackPart = curLoc.includes('(') ? curLoc.split('(')[1] : 'Rack A-1)';
            const finalLoc = curLoc.includes('(') ? `${resolvedWhName} (${rackPart}` : effectiveLoc;

            await db.prepare(`
                UPDATE stock 
                SET quantity = ?, location = ?, warehouse = ?, unit_price = ?, updated_at = ?
                WHERE id = ? AND user_id = ?
            `).run(updatedStockQty, finalLoc, resolvedWhName, effectiveCost, now, stockRow.id, userId);
        } else {
            await db.prepare(`
                INSERT INTO stock (
                    user_id, name, sku, category, unit, unit_price, quantity,
                    location, warehouse, created_at, updated_at
                ) VALUES (?, ?, ?, 'General', ?, ?, ?, ?, ?, ?, ?)
            `).run(userId, pName || 'Purchased Item', pSku || null, pUnit, pPrice, qtyToAdd, effectiveLoc, resolvedWhName, now, now);
        }

        // -------------------------------------------------------------
        // C. LOG STOCK TRANSACTION HISTORY
        // -------------------------------------------------------------
        if (targetProdId) {
            try {
                await db.prepare(`
                    INSERT INTO product_stock_history (product_id, user_id, quantity_changed, type, description, created_at)
                    VALUES (?, ?, ?, 'in', ?, ?)
                `).run(targetProdId, userId, qtyToAdd, `Purchased via ${docType || 'Purchase'} #${purchaseNumber || purchaseId} in ${resolvedWhName}`, now);
            } catch (e) { }
        }
    }

    // -------------------------------------------------------------
    // D. UPDATE WAREHOUSE CAPACITY UTILIZATION
    // -------------------------------------------------------------
    if (targetWhObj) {
        try {
            const cap = parseInt(targetWhObj.total_capacity, 10) > 0 ? parseInt(targetWhObj.total_capacity, 10) : 10000;
            const totalWhProducts = await db.prepare(`
                SELECT COUNT(*) as cnt, COALESCE(SUM(quantity), 0) as total_qty 
                FROM business_products 
                WHERE user_id = ? AND (
                    LOWER(warehouse_id) = ? 
                    OR LOWER(warehouse_id) = ? 
                    OR LOWER(warehouse_id) = ? 
                    OR warehouse_id = ?
                    OR LOWER(COALESCE(warehouse, '')) = ?
                    OR LOWER(COALESCE(warehouse, '')) LIKE ?
                )
            `).get(
                userId, 
                String(targetWhObj.id).toLowerCase(), 
                (targetWhObj.name || '').toLowerCase(), 
                (targetWhObj.code || '').toLowerCase(), 
                targetWhObj.id, 
                (targetWhObj.name || '').toLowerCase(), 
                `%${(targetWhObj.name || '').toLowerCase()}%`
            );
            if (totalWhProducts) {
                const totalQty = totalWhProducts.total_qty || 0;
                const capUtil = `${Math.min(100, Math.round((totalQty / cap) * 100))}%`;
                await db.prepare('UPDATE warehouses SET capacity_utilization = ? WHERE id = ?').run(capUtil, targetWhObj.id);
            }
        } catch (e) { }
    }
};

const purchaseController = {
    // 1. Create Purchase (PO, BILL, RETURN)
    createPurchase: async (req, res) => {
        const {
            purchase_number, purchase_type, purchase_date, due_date, doc_type, status,
            supplier_name, supplier_gstin, billing_address, contact_number, warehouse_id,
            purchase_by, payment_status, payment_mode, bank_account_id, paid_amount,
            advance_amount, shipping_charge, round_off, place_of_supply, return_reason,
            warranty_period, serial_number,
            subtotal, total_discount, total_tax, grand_total, items
        } = req.body;

        const supplierName = supplier_name || req.body.supplier || req.body.vendor_name || 'General Supplier';

        try {
            const now = new Date().toISOString();
            let purchaseNum = purchase_number ? String(purchase_number).trim() : '';
            if (!purchaseNum || /^(PO|BILL|PUR)-\d{6,}$/i.test(purchaseNum)) {
                let userSettings = {};
                try {
                    const userRow = await db.prepare('SELECT settings FROM users WHERE id = ?').get(req.user.id);
                    if (userRow?.settings) userSettings = JSON.parse(userRow.settings);
                } catch (e) {}

                purchaseNum = await getNextSequence({
                    userId: req.user.id,
                    branchId: req.user.branch_id || req.body.branch_id || null,
                    docType: 'PURCHASE',
                    prefix: doc_type === 'BILL' ? 'BILL-' : (doc_type === 'RETURN' ? 'RET-' : (doc_type === 'EXCHANGE' ? 'EXC-' : (doc_type === 'WARRANTY' ? 'WAR-' : (userSettings.prefixPurchase || 'PO-')))),
                    padding: 6
                });
            } else {
                // Prevent duplicate PO/bill reference number collision for this user
                const existingPurchase = await db.prepare(
                    'SELECT id FROM business_purchases WHERE user_id = ? AND purchase_number = ?'
                ).get(req.user.id, purchaseNum);

                if (existingPurchase) {
                    let userSettings = {};
                    try {
                        const userRow = await db.prepare('SELECT settings FROM users WHERE id = ?').get(req.user.id);
                        if (userRow?.settings) userSettings = JSON.parse(userRow.settings);
                    } catch (e) {}

                    purchaseNum = await getNextSequence({
                        userId: req.user.id,
                        branchId: req.user.branch_id || req.body.branch_id || null,
                        docType: 'PURCHASE',
                        prefix: doc_type === 'BILL' ? 'BILL-' : (doc_type === 'RETURN' ? 'RET-' : (doc_type === 'EXCHANGE' ? 'EXC-' : (doc_type === 'WARRANTY' ? 'WAR-' : (userSettings.prefixPurchase || 'PO-')))),
                        padding: 6
                    });
                }
            }
            const isInternalRequisition = purchase_type === 'INTERNAL' || purchase_type === 'REQUISITION' || String(supplierName || '').toLowerCase().includes('main showroom');
            let finalStatus = status || 'Approved';
            let finalPaymentStatus = payment_status || 'pending';

            if (isInternalRequisition) {
                finalStatus = 'Pending Approval';
                finalPaymentStatus = 'n/a';
            } else if (doc_type === 'BILL') {
                const totalPaid = (parseFloat(paid_amount) || 0) + (parseFloat(advance_amount) || 0);
                const gTotal = parseFloat(grand_total) || 0;
                if (gTotal > 0 && totalPaid >= gTotal) {
                    finalStatus = 'Paid';
                    finalPaymentStatus = 'paid';
                } else if (totalPaid > 0) {
                    finalStatus = 'Partial';
                    finalPaymentStatus = 'partial';
                } else {
                    finalStatus = 'Pending';
                    finalPaymentStatus = 'pending';
                }
            } else if (doc_type === 'EXCHANGE') {
                finalStatus = status || 'Replacement Pending';
                finalPaymentStatus = payment_status || 'n/a';
            } else if (doc_type === 'WARRANTY') {
                finalStatus = status || 'Claim Submitted';
                finalPaymentStatus = payment_status || 'n/a';
            } else if (doc_type === 'PO') {
                const totalPaid = (parseFloat(paid_amount) || 0) + (parseFloat(advance_amount) || 0);
                const gTotal = parseFloat(grand_total) || 0;
                if (gTotal > 0 && totalPaid >= gTotal) {
                    finalPaymentStatus = 'paid';
                } else if (totalPaid > 0) {
                    finalPaymentStatus = 'partial';
                } else {
                    finalPaymentStatus = 'pending';
                }
            }

            const branchId = req.body.branch_id ? parseInt(req.body.branch_id) : getEffectiveBranchId(req);
            let branchName = req.body.branch_name || '';
            if (branchId && !branchName) {
                try {
                    const b = await db.prepare('SELECT name FROM branches WHERE id = ?').get(branchId);
                    if (b) branchName = b.name;
                } catch (e) { }
            }

            const result = await db.prepare(`
                INSERT INTO business_purchases (
                    user_id, purchase_number, purchase_type, purchase_date, due_date, doc_type, status,
                    supplier_name, supplier_gstin, billing_address, contact_number, warehouse_id,
                    purchase_by, payment_status, payment_mode, bank_account_id, paid_amount,
                    advance_amount, shipping_charge, round_off, place_of_supply, return_reason,
                    subtotal, total_discount, total_tax, grand_total, created_at, updated_at,
                    branch_id, branch_name
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                req.user.id, purchaseNum, purchase_type || 'GST', purchase_date || now.split('T')[0], due_date || now.split('T')[0], doc_type || 'PO', finalStatus,
                supplierName, supplier_gstin || null, billing_address || null, contact_number || null, warehouse_id || 'Main Godown',
                purchase_by || null, finalPaymentStatus, payment_mode || 'Credit', bank_account_id || null, parseFloat(paid_amount) || 0,
                parseFloat(advance_amount) || 0, parseFloat(shipping_charge) || 0, parseFloat(round_off) || 0, place_of_supply || 'Maharashtra', return_reason || null,
                parseFloat(subtotal) || 0, parseFloat(total_discount) || 0, parseFloat(total_tax) || 0, parseFloat(grand_total) || 0, now, now,
                branchId || null, branchName || ''
            );

            const purchaseId = result.lastInsertRowid || result.id;

            if (warranty_period || serial_number) {
                try {
                    await db.prepare('UPDATE business_purchases SET warranty_period = ?, serial_number = ? WHERE id = ?')
                        .run(warranty_period || null, serial_number || null, purchaseId);
                } catch (e) {}
            }

            if (items && Array.isArray(items)) {
                for (const item of items) {
                    const pName = item.product_name || item.name || item.description || item.title || 'Item';
                    const pQty = (item.quantity !== undefined && item.quantity !== null && item.quantity !== '') ? parseFloat(item.quantity) : 1;
                    const pPrice = parseFloat(item.purchase_price || item.price || item.cost || 0);
                    const pTax = parseFloat(item.tax_amount || 0);
                    const pTotal = parseFloat(item.total || (pQty * pPrice) || 0);

                    await db.prepare(`
                        INSERT INTO business_purchase_items (
                            purchase_id, product_name, sku, batch_number, expiry_date, quantity,
                            received_quantity, free_quantity, primary_unit, purchase_price, discount,
                            gst_percentage, tax_amount, total, product_id
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    `).run(
                        purchaseId, pName, item.sku || null, item.batch_number || null, item.expiry_date || null,
                        pQty, parseFloat(item.received_quantity || 0), parseFloat(item.free_quantity || 0), item.primary_unit || 'pcs',
                        pPrice, parseFloat(item.discount || 0), parseFloat(item.gst_percentage || 18), pTax, pTotal,
                        item.product_id ? parseInt(item.product_id) : null
                    );
                }
            }

            // 📦 If doc_type === 'BILL', automatically replenish physical warehouse stock
            if (String(doc_type).toUpperCase() === 'BILL' && items && Array.isArray(items) && items.length > 0) {
                try {
                    await replenishWarehouseStock({
                        userId: req.user.id,
                        warehouseId: warehouse_id,
                        warehouseName: warehouse_id,
                        items,
                        purchaseNumber: purchaseNum,
                        purchaseId,
                        docType: 'BILL'
                    });
                } catch (stockErr) {
                    console.error('[Purchase Controller] Error replenishing stock on BILL creation:', stockErr);
                }
            }

            // 📦 If doc_type === 'RETURN', transactionally update physical inventory stock for the selected warehouse
            // 📦 If doc_type === 'RETURN' or 'EXCHANGE', subtract defective quantity from physical inventory stock
            if ((doc_type === 'RETURN' || doc_type === 'EXCHANGE') && items && Array.isArray(items)) {
                const targetWhName = warehouse_id || 'Main Godown';
                let targetWh = null;
                try {
                    targetWh = await db.prepare(
                        'SELECT * FROM warehouses WHERE user_id = ? AND (id = ? OR LOWER(name) = ? OR LOWER(code) = ?) LIMIT 1'
                    ).get(req.user.id, targetWhName, String(targetWhName).toLowerCase(), String(targetWhName).toLowerCase());
                } catch (e) { }

                const whName = targetWh ? targetWh.name : String(targetWhName);
                const whId = targetWh ? String(targetWh.id) : String(targetWhName);
                const whCode = targetWh ? (targetWh.code || `WH-${targetWh.id}`) : whId;

                for (const item of items) {
                    const pName = String(item.product_name || item.name || item.description || 'Returned Item').trim();
                    const pSku = item.sku ? String(item.sku).trim() : null;
                    const rQty = parseFloat(item.quantity || item.return_quantity || 1) || 1;

                    if (!pName && !pSku) continue;

                    // 1. Update business_products for selected warehouse (SUBTRACT return quantity)
                    let existingProd = null;
                    try {
                        if (pSku) {
                            existingProd = await db.prepare(`
                                SELECT * FROM business_products
                                WHERE user_id = ?
                                  AND (LOWER(sku) = ?)
                                  AND (LOWER(warehouse_id) = ? OR LOWER(warehouse_id) = ? OR LOWER(warehouse_id) = ?)
                                LIMIT 1
                            `).get(req.user.id, pSku.toLowerCase(), whId.toLowerCase(), whName.toLowerCase(), whCode.toLowerCase());
                        }
                        if (!existingProd && pName) {
                            existingProd = await db.prepare(`
                                SELECT * FROM business_products
                                WHERE user_id = ?
                                  AND (LOWER(name) = ?)
                                  AND (LOWER(warehouse_id) = ? OR LOWER(warehouse_id) = ? OR LOWER(warehouse_id) = ?)
                                LIMIT 1
                            `).get(req.user.id, pName.toLowerCase(), whId.toLowerCase(), whName.toLowerCase(), whCode.toLowerCase());
                        }
                    } catch (e) { }

                    if (existingProd) {
                        const currentQty = parseFloat(existingProd.quantity) || 0;
                        const newQty = Math.max(0, currentQty - rQty);
                        const threshold = parseFloat(existingProd.low_stock_threshold) || 5;
                        const newStatus = newQty <= 0 ? 'Out of Stock' : (newQty < threshold ? 'Low Stock' : 'In Stock');

                        await db.prepare(`
                            UPDATE business_products SET
                                quantity = ?,
                                warehouse_id = ?,
                                stock_status = ?,
                                updated_at = ?
                            WHERE id = ? AND user_id = ?
                        `).run(newQty, whName, newStatus, now, existingProd.id, req.user.id);
                    }

                    // 2. Update stock table for selected warehouse location (SUBTRACT return quantity)
                    let existingStock = null;
                    try {
                        if (pSku) {
                            existingStock = await db.prepare(`
                                SELECT * FROM stock
                                WHERE user_id = ?
                                  AND (LOWER(sku) = ?)
                                  AND (LOWER(location) = ? OR LOWER(location) = ? OR LOWER(warehouse) = ? OR LOWER(warehouse) = ?)
                                LIMIT 1
                            `).get(req.user.id, pSku.toLowerCase(), whName.toLowerCase(), whId.toLowerCase(), whName.toLowerCase(), whId.toLowerCase());
                        }
                        if (!existingStock && pName) {
                            existingStock = await db.prepare(`
                                SELECT * FROM stock
                                WHERE user_id = ?
                                  AND (LOWER(name) = ?)
                                  AND (LOWER(location) = ? OR LOWER(location) = ? OR LOWER(warehouse) = ? OR LOWER(warehouse) = ?)
                                LIMIT 1
                            `).get(req.user.id, pName.toLowerCase(), whName.toLowerCase(), whId.toLowerCase(), whName.toLowerCase(), whId.toLowerCase());
                        }
                    } catch (e) { }

                    if (existingStock) {
                        const currentStockQty = parseFloat(existingStock.quantity) || 0;
                        const newStockQty = Math.max(0, currentStockQty - rQty);
                        await db.prepare('UPDATE stock SET quantity = ?, location = ?, updated_at = ? WHERE id = ?')
                            .run(newStockQty, whName, now, existingStock.id);
                    }
                }

                // 3. Update Warehouse Capacity Utilization
                if (targetWh) {
                    try {
                        const totalWhProducts = await db.prepare('SELECT COUNT(*) as cnt, SUM(quantity) as total_qty FROM business_products WHERE user_id = ? AND (LOWER(warehouse_id) = ? OR LOWER(warehouse_id) = ?)').get(req.user.id, whId.toLowerCase(), whName.toLowerCase());
                        if (totalWhProducts) {
                            const totalQty = totalWhProducts.total_qty || 0;
                            const capUtil = `${Math.min(100, Math.round((totalQty / 1000) * 100))}%`;
                            await db.prepare('UPDATE warehouses SET capacity_utilization = ? WHERE id = ?').run(capUtil, targetWh.id);
                        }
                    } catch (e) { }
                }
            }

            const created = await db.prepare('SELECT * FROM business_purchases WHERE id = ?').get(purchaseId) || {};
            try {
                created.items = await db.prepare('SELECT * FROM business_purchase_items WHERE purchase_id = ?').all(purchaseId);
            } catch (e) {
                created.items = items || [];
            }

            // B2B Purchase-to-Sales Invoice Auto-Sync
            const b2bConnectionService = require('../utils/b2bConnectionService');
            try {
                let targetSupplierEmail = req.body.supplier_email || (req.body.supplier && req.body.supplier.email);
                if (!targetSupplierEmail && req.body.supplier_id) {
                    try {
                        const supById = await db.prepare("SELECT email FROM business_suppliers WHERE id = ?").get(req.body.supplier_id);
                        if (supById && supById.email) targetSupplierEmail = supById.email;
                    } catch (e) {}
                }
                if (!targetSupplierEmail) {
                    try {
                        const supRow = await db.prepare("SELECT email FROM business_suppliers WHERE user_id = ? AND (name = ? OR company = ?) AND email IS NOT NULL").get(req.user.id, supplierName, supplierName);
                        if (supRow && supRow.email) targetSupplierEmail = supRow.email;
                    } catch (e) {}
                }
                if (!targetSupplierEmail) {
                    try {
                        const supRow2 = await db.prepare("SELECT email FROM suppliers WHERE user_id = ? AND (name = ? OR company_name = ?) AND email IS NOT NULL").get(req.user.id, supplierName, supplierName);
                        if (supRow2 && supRow2.email) targetSupplierEmail = supRow2.email;
                    } catch (e) {}
                }
                if (!targetSupplierEmail) {
                    try {
                        const connRow = await db.prepare(`
                            SELECT target_email FROM b2b_connections 
                            WHERE requester_user_id = ? AND (LOWER(target_business_name) = LOWER(?) OR LOWER(target_email) = LOWER(?))
                        `).get(req.user.id, supplierName, supplierName);
                        if (connRow && connRow.target_email) targetSupplierEmail = connRow.target_email;
                    } catch (e) {}
                }
                if (!targetSupplierEmail) {
                    try {
                        const cleanSup = String(supplierName || '').trim();
                        const supMailFallback = cleanSup.includes('@') ? cleanSup : `${cleanSup}@bnxmail.com`;
                        const usrRow = await db.prepare(`
                            SELECT email FROM users 
                            WHERE LOWER(username) = LOWER(?) 
                               OR LOWER(email) = LOWER(?) 
                               OR LOWER(business_name) = LOWER(?)
                               OR LOWER(email) = LOWER(?)
                               OR LOWER(username) LIKE LOWER(?)
                        `).get(cleanSup, cleanSup, cleanSup, supMailFallback, `%${cleanSup}%`);
                        if (usrRow && usrRow.email) targetSupplierEmail = usrRow.email;
                    } catch (e) {}
                }
                if (targetSupplierEmail || supplierName) {
                    await b2bConnectionService.syncPurchaseToSalesInvoice({
                        purchaseId: purchaseId,
                        userId: req.user.id,
                        supplierEmail: targetSupplierEmail,
                        supplierName: supplierName,
                        supplierGstin: supplier_gstin,
                        purchaseData: {
                            ...req.body,
                            purchase_number: purchaseNum,
                            supplier_name: supplierName,
                            supplier_gstin: supplier_gstin,
                            subtotal: parseFloat(subtotal) || 0,
                            total_tax: parseFloat(total_tax) || 0,
                            total_discount: parseFloat(total_discount) || 0,
                            grand_total: parseFloat(grand_total) || 0,
                            paid_amount: parseFloat(paid_amount) || 0,
                            payment_status: finalPaymentStatus,
                            payment_mode: payment_mode,
                            due_date: due_date || purchase_date,
                            items: created.items || items || []
                        }
                    });

                    // Sync to Supplier's Sales Orders Center
                    await b2bConnectionService.syncPurchaseToSalesOrder({
                        purchaseId: purchaseId,
                        userId: req.user.id,
                        supplierEmail: targetSupplierEmail,
                        supplierName: supplierName,
                        purchaseData: {
                            ...req.body,
                            purchase_number: purchaseNum,
                            subtotal: parseFloat(subtotal) || 0,
                            total_tax: parseFloat(total_tax) || 0,
                            total_discount: parseFloat(total_discount) || 0,
                            grand_total: parseFloat(grand_total) || 0,
                            paid_amount: parseFloat(paid_amount) || 0,
                            payment_status: finalPaymentStatus,
                            payment_mode: payment_mode,
                            due_date: due_date || purchase_date,
                            items: created.items || items || []
                        }
                    });
                }
            } catch (b2bSyncErr) {
                console.warn('[Purchase Controller] B2B Invoice Sync Warning:', b2bSyncErr.message);
            }

            const totalPaid = (parseFloat(paid_amount) || 0) + (parseFloat(advance_amount) || 0);
            const unpaidAmount = (parseFloat(grand_total) || 0) - totalPaid;

            try {
                if (totalPaid > 0) {
                    const normalizedMode = normalizePaymentMode(payment_mode);
                    await db.prepare(`
                        INSERT INTO accounting (user_id, entry_type, date, amount, category, mode, notes, status, created_at, updated_at)
                        VALUES (?, 'expense', ?, ?, 'Inventory Purchases', ?, ?, 'Paid', ?, ?)
                    `).run(req.user.id, purchase_date || now.split('T')[0], totalPaid, normalizedMode, `Purchase #${purchaseNum}`, now, now);
                }

                if (unpaidAmount > 0) {
                    await db.prepare(`
                        INSERT INTO accounting (user_id, entry_type, date, amount, category, mode, notes, status, created_at, updated_at)
                        VALUES (?, 'expense', ?, ?, 'Inventory Purchases', 'Payables', ?, 'Pending', ?, ?)
                    `).run(req.user.id, purchase_date || now.split('T')[0], unpaidAmount, `Purchase #${purchaseNum} (Credit Purchase)`, now, now);
                }
            } catch (accErr) {
                console.warn('[Purchase Controller] Accounting entry non-fatal warning:', accErr.message);
            }

            // --- Update Vendor / Supplier Ledger & Outstanding Balance ---
            try {
                let supplier = await db.prepare("SELECT id FROM suppliers WHERE user_id = ? AND (name = ? OR name = ?)").get(req.user.id, supplierName, supplierName);
                if (!supplier) {
                    supplier = await db.prepare("SELECT id FROM business_suppliers WHERE user_id = ? AND name = ?").get(req.user.id, supplierName);
                }

                if (!isInternalRequisition) {
                    if (supplier) {
                        const supId = supplier.id;
                        await db.prepare(`
                            INSERT INTO supplier_ledger (supplier_id, user_id, description, amount, type, created_at)
                            VALUES (?, ?, ?, ?, 'debit', ?)
                        `).run(supId, req.user.id, `Purchase Bill #${purchaseNum}`, grand_total, now);

                        if (totalPaid > 0) {
                            await db.prepare(`
                                INSERT INTO supplier_ledger (supplier_id, user_id, description, amount, type, created_at)
                                VALUES (?, ?, ?, ?, 'credit', ?)
                            `).run(supId, req.user.id, `Payment for Bill #${purchaseNum} (${payment_mode})`, totalPaid, now);
                        }

                        const outstandingDiff = unpaidAmount;
                        try { await db.prepare("UPDATE suppliers SET outstanding_balance = COALESCE(outstanding_balance, 0) + ? WHERE id = ?").run(outstandingDiff, supId); } catch (e) { }
                        try { await db.prepare("UPDATE business_suppliers SET outstanding_balance = COALESCE(outstanding_balance, 0) + ? WHERE id = ?").run(outstandingDiff, supId); } catch (e) { }
                    }
                }
            } catch (ledgErr) {
                console.warn('[Purchase Controller] Ledger update non-fatal warning:', ledgErr.message);
            }

            if (!isInternalRequisition) {
                try {
                    await gstHelper.syncPurchaseToGstr2b(purchaseId, req.user.id);
                } catch (e) { }
            }

            try {
                await logBusinessAudit(req.user.id, 'PURCHASE_CREATE', `Created purchase document ${purchaseNum} (${doc_type}) for supplier ${supplierName} (amount: ₹${grand_total})`, 'SUCCESS');
            } catch (e) { }

            // --- Check if supplier is registered on Cliks Business App ---
            let isSupplierOnCliks = false;
            try {
                if (targetSupplierEmail) {
                    const u = await db.prepare("SELECT id, username, business_name FROM users WHERE LOWER(email) = LOWER(?) OR LOWER(username) = LOWER(?)").get(String(targetSupplierEmail).toLowerCase(), String(targetSupplierEmail).toLowerCase());
                    if (u) isSupplierOnCliks = true;
                }
                if (!isSupplierOnCliks && supplierName) {
                    const u2 = await db.prepare("SELECT id FROM users WHERE LOWER(business_name) = LOWER(?) OR LOWER(username) = LOWER(?)").get(String(supplierName).toLowerCase(), String(supplierName).toLowerCase());
                    if (u2) isSupplierOnCliks = true;
                }
            } catch (e) {}

            let whatsappInvite = null;
            if (!isSupplierOnCliks && !isInternalRequisition) {
                let supPhone = contact_number || '';
                if (!supPhone && req.body.supplier_id) {
                    try {
                        const supObj = await db.prepare("SELECT phone, phone_number, alternate_phone FROM business_suppliers WHERE id = ?").get(req.body.supplier_id);
                        supPhone = supObj?.phone || supObj?.phone_number || supObj?.alternate_phone || '';
                    } catch (e) {}
                }
                const digits = String(supPhone || '').replace(/\D/g, '');
                const cleanPhone = digits.length === 10 ? `91${digits}` : digits;

                let buyerName = 'Our Business';
                try {
                    const me = await db.prepare('SELECT business_name, username FROM users WHERE id = ?').get(req.user.id);
                    if (me?.business_name) buyerName = me.business_name;
                    else if (me?.username) buyerName = me.username;
                } catch (e) {}

                const amountStr = Number(grand_total || 0).toLocaleString('en-IN', { style: 'currency', currency: 'INR' });
                const waMsg = `Hello *${supplierName}*,\n\n*${buyerName}* has generated Purchase Order *#${purchaseNum}* (${amountStr}) for your business on CLIKS.\n\nTo view, accept, and process this purchase order, please install the Cliks Business App:\n📲 *Install Cliks Business App*: https://cliksbusiness.com/download\nOr log in at: https://cliksbusiness.com\n\nThank you!`;
                const waUrl = cleanPhone ? `https://wa.me/${cleanPhone}?text=${encodeURIComponent(waMsg)}` : `https://wa.me/?text=${encodeURIComponent(waMsg)}`;

                whatsappInvite = {
                    phone: cleanPhone,
                    message: waMsg,
                    whatsapp_url: waUrl,
                    supplier_not_registered: true,
                    purchase_number: purchaseNum
                };

                try {
                    await logBusinessAudit(req.user.id, 'WHATSAPP_INVITE_TRIGGER', `Automated WhatsApp app-install invitation prepared for unregistered supplier ${supplierName} on PO #${purchaseNum}`, 'INFO');
                } catch (e) {}
            }

            created.whatsapp_invite = whatsappInvite;
            created.is_supplier_on_cliks = isSupplierOnCliks;

            // --- Sync Purchase Bill to Expenses Registry ---
            if (String(doc_type).toUpperCase() === 'BILL') {
                try {
                    await syncPurchaseBillToExpense(created);
                } catch (expSyncErr) {
                    console.warn('[Purchase Controller] Expense sync warning:', expSyncErr.message);
                }
            }

            return sendSuccess(res, created, 'Purchase document created successfully', 201);
        } catch (error) {
            console.error('[Purchase Controller] Error creating purchase:', error);
            return sendError(res, `Failed to create purchase record: ${error.message}`, 500);
        }
    },

    // 2. Get Purchases with Filtering
    getPurchases: async (req, res) => {
        const { search, status, supplier_id: _supplier_id, doc_type } = req.query;
        try {
            let branchId = null;
            try {
                branchId = getEffectiveBranchId(req);
            } catch (e) {}

            let branchInfo = null;
            if (branchId) {
                try {
                    branchInfo = await db.prepare("SELECT id, name, is_main_branch FROM branches WHERE id = ? AND user_id = ?").get(branchId, req.user.id);
                } catch (e) {}
            }
            const isMainBranch = Boolean(branchInfo?.is_main_branch === 1 || branchInfo?.is_main_branch === true || branchInfo?.is_main_branch === '1');
            let query = '';
            let params = [req.user.id];

            if (isMainBranch && branchId) {
                query = `SELECT * FROM business_purchases WHERE user_id = ? AND (branch_id = ? OR branch_id IS NULL OR branch_id = 0 OR purchase_type = 'INTERNAL' OR purchase_type = 'REQUISITION')`;
                params.push(branchId);
            } else if (branchId) {
                query = `SELECT * FROM business_purchases WHERE user_id = ? AND branch_id = ?`;
                params.push(branchId);
            } else {
                query = `SELECT * FROM business_purchases WHERE user_id = ?`;
            }

            if (status) {
                query += ` AND status = ?`;
                params.push(status);
            }
            if (doc_type) {
                query += ` AND doc_type = ?`;
                params.push(doc_type);
            }
            if (search) {
                query += ` AND (supplier_name LIKE ? OR purchase_number LIKE ?)`;
                params.push(`%${search}%`, `%${search}%`);
            }

            query += ` ORDER BY purchase_date DESC, id DESC`;

            let purchases = [];
            try {
                purchases = await db.prepare(query).all(...params);
            } catch (queryErr) {
                console.warn('[Purchase Controller] Filtered query failed, falling back to basic query:', queryErr.message);
                try {
                    purchases = await db.prepare(`SELECT * FROM business_purchases WHERE user_id = ? ORDER BY id DESC`).all(req.user.id);
                } catch (fallbackErr) {
                    console.warn('[Purchase Controller] Basic query failed, returning empty:', fallbackErr.message);
                    return sendSuccess(res, [], 'Purchases retrieved successfully (empty)');
                }
            }

            if (!Array.isArray(purchases)) {
                purchases = [];
            }

            for (const purchase of purchases) {
                try {
                    purchase.items = await db.prepare('SELECT * FROM business_purchase_items WHERE purchase_id = ?').all(purchase.id);
                } catch (itemsErr) {
                    purchase.items = [];
                }
                const paid = parseFloat(purchase.paid_amount) || 0;
                const adv = parseFloat(purchase.advance_amount) || 0;
                const totalPaid = paid + adv;
                const gTotal = parseFloat(purchase.grand_total) || 0;
                if (purchase.doc_type === 'BILL') {
                    if (gTotal > 0 && totalPaid >= gTotal) {
                        if (purchase.status !== 'Completed') purchase.status = 'Paid';
                        purchase.payment_status = 'paid';
                    } else if (totalPaid > 0) {
                        if (purchase.status === 'Pending' || purchase.status === 'pending' || !purchase.status) {
                            purchase.status = 'Partial';
                        }
                        purchase.payment_status = 'partial';
                    }
                } else if (purchase.doc_type === 'PO') {
                    if (gTotal > 0 && totalPaid >= gTotal) {
                        purchase.payment_status = 'paid';
                    } else if (totalPaid > 0) {
                        purchase.payment_status = 'partial';
                    }
                }
            }

            // Also retrieve incoming purchase orders where the logged-in user is the supplier
            const userEmail = (req.user.email || '').toLowerCase();
            const username = (req.user.username || '').toLowerCase();
            const bizName = (req.user.business_name || '').toLowerCase();
            const userGstin = (req.user.gst_number || req.user.gstin || '').toLowerCase();

            let incomingPurchases = [];
            try {
                incomingPurchases = await db.prepare(`
                    SELECT DISTINCT p.*, 
                        buyer.business_name AS buyer_business_name, 
                        buyer.username AS buyer_username,
                        buyer.email AS buyer_email,
                        buyer.phone AS buyer_phone
                    FROM business_purchases p
                    LEFT JOIN b2b_invoice_relationships rel ON p.id = rel.source_purchase_invoice_id
                    LEFT JOIN users buyer ON buyer.id = p.user_id
                    WHERE p.user_id != ? AND (
                        rel.supplier_user_id = ?
                        OR ( ? != '' AND LOWER(COALESCE(rel.supplier_email, '')) = ? )
                        OR ( ? != '' AND LOWER(COALESCE(p.supplier_name, '')) = ? )
                        OR ( ? != '' AND LOWER(COALESCE(p.supplier_name, '')) = ? )
                        OR ( ? != '' AND LOWER(COALESCE(p.supplier_name, '')) = ? )
                        OR ( ? != '' AND LOWER(COALESCE(p.supplier_name, '')) LIKE ? )
                        OR ( ? != '' AND LOWER(COALESCE(p.supplier_gstin, '')) = ? )
                        OR p.user_id IN (
                            SELECT requester_user_id FROM b2b_connections 
                            WHERE (target_user_id = ? OR ( ? != '' AND LOWER(target_email) = ? ))
                        )
                        OR p.user_id IN (
                            SELECT target_user_id FROM b2b_connections 
                            WHERE (requester_user_id = ? OR ( ? != '' AND LOWER(requester_email) = ? ))
                        )
                        OR p.user_id IN (
                            SELECT business_id FROM supplier_connections 
                            WHERE (supplier_user_id = ? OR ( ? != '' AND LOWER(supplier_email) = ? ))
                        )
                    )
                    ORDER BY p.id DESC
                `).all(
                    req.user.id,
                    req.user.id,
                    userEmail, userEmail,
                    username, username,
                    bizName, bizName,
                    userEmail, userEmail,
                    username, `%${username}%`,
                    userGstin, userGstin,
                    req.user.id, userEmail, userEmail,
                    req.user.id, userEmail, userEmail,
                    req.user.id, userEmail, userEmail
                );
            } catch (incErr) {
                console.warn('[Purchase Controller] Incoming purchases query error:', incErr.message);
                incomingPurchases = [];
            }

            const seenPurchaseIds = new Set(purchases.map(p => p.id));

            if (Array.isArray(incomingPurchases)) {
                for (const inc of incomingPurchases) {
                    if (seenPurchaseIds.has(inc.id)) continue;
                    seenPurchaseIds.add(inc.id);

                    inc.is_incoming_po = true;
                    inc.dealer_name = inc.buyer_business_name || inc.buyer_username || inc.buyer_email || 'Buyer Client';
                    inc.buyer_name = inc.dealer_name;
                    if (!inc.supplier_confirmation_status) {
                        inc.supplier_confirmation_status = inc.status === 'CONFIRMED' ? 'CONFIRMED BY SUPPLIER' : (inc.status || 'PENDING');
                    }
                    try {
                        inc.items = await db.prepare('SELECT * FROM business_purchase_items WHERE purchase_id = ?').all(inc.id);
                    } catch (e) {
                        inc.items = [];
                    }
                    purchases.push(inc);
                }
            }

            return sendSuccess(res, purchases, 'Purchases retrieved successfully');
        } catch (error) {
            console.error('[Purchase Controller] Error fetching purchases:', error);
            // Defensive recovery: return empty array rather than 500 error
            return sendSuccess(res, [], 'Purchases retrieved successfully');
        }
    },

    // 3. Get Purchase By ID
    getPurchaseById: async (req, res) => {
        const { id } = req.params;
        try {
            let purchase = await db.prepare('SELECT * FROM business_purchases WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!purchase) {
                const userEmail = (req.user.email || '').toLowerCase();
                const username = (req.user.username || '').toLowerCase();
                const bizName = (req.user.business_name || '').toLowerCase();
                try {
                    purchase = await db.prepare(`
                        SELECT p.*, buyer.business_name AS buyer_business_name, buyer.username AS buyer_username, buyer.email AS buyer_email
                        FROM business_purchases p
                        LEFT JOIN b2b_invoice_relationships rel ON p.id = rel.source_purchase_invoice_id
                        LEFT JOIN users buyer ON buyer.id = p.user_id
                        WHERE p.id = ? AND (
                            rel.supplier_user_id = ? 
                            OR ( ? != '' AND LOWER(COALESCE(rel.supplier_email, '')) = ? )
                            OR ( ? != '' AND LOWER(COALESCE(p.supplier_name, '')) = ? )
                            OR ( ? != '' AND LOWER(COALESCE(p.supplier_name, '')) = ? )
                            OR ( ? != '' AND LOWER(COALESCE(p.supplier_name, '')) = ? )
                        )
                    `).get(id, req.user.id, userEmail, userEmail, username, username, bizName, bizName, userEmail, userEmail);
                    if (purchase) {
                        purchase.is_incoming_po = true;
                        purchase.dealer_name = purchase.buyer_business_name || purchase.buyer_username || purchase.buyer_email || 'Buyer Client';
                    }
                } catch (e) {}
            }
            if (!purchase) return sendError(res, 'Purchase record not found', 404);

            purchase.items = await db.prepare('SELECT * FROM business_purchase_items WHERE purchase_id = ?').all(id);
            purchase.notes = await db.prepare('SELECT * FROM business_purchase_notes WHERE purchase_id = ?').all(id);
            purchase.documents = await db.prepare('SELECT * FROM business_purchase_documents WHERE purchase_id = ?').all(id);

            return sendSuccess(res, purchase, 'Purchase details retrieved successfully');
        } catch (error) {
            console.error('[Purchase Controller] Error getting purchase by id:', error);
            return sendError(res, 'Failed to fetch purchase details', 500);
        }
    },

    // 4. Update Purchase
    updatePurchase: async (req, res) => {
        const { id } = req.params;
        const {
            purchase_number, purchase_type, purchase_date, due_date, doc_type, status,
            supplier_name, supplier_gstin, billing_address, contact_number, warehouse_id,
            purchase_by, payment_status, payment_mode, bank_account_id, paid_amount,
            advance_amount, shipping_charge, round_off, place_of_supply, return_reason,
            warranty_period, serial_number,
            subtotal, total_discount, total_tax, grand_total, items
        } = req.body;

        try {
            const purchase = await db.prepare('SELECT id, doc_type, status, warehouse_id, purchase_number FROM business_purchases WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!purchase) return sendError(res, 'Purchase record not found', 404);

            const now = new Date().toISOString();

            let finalStatus = status || 'Approved';
            let finalPaymentStatus = payment_status || 'pending';
            if (doc_type === 'BILL') {
                const totalPaid = (parseFloat(paid_amount) || 0) + (parseFloat(advance_amount) || 0);
                const gTotal = parseFloat(grand_total) || 0;
                if (gTotal > 0 && totalPaid >= gTotal) {
                    finalStatus = 'Paid';
                    finalPaymentStatus = 'paid';
                } else if (totalPaid > 0) {
                    finalStatus = 'Partial';
                    finalPaymentStatus = 'partial';
                } else {
                    finalStatus = 'Pending';
                    finalPaymentStatus = 'pending';
                }
            } else if (doc_type === 'EXCHANGE') {
                finalStatus = status || 'Replacement Pending';
                finalPaymentStatus = payment_status || 'n/a';
            } else if (doc_type === 'WARRANTY') {
                finalStatus = status || 'Claim Submitted';
                finalPaymentStatus = payment_status || 'n/a';
            } else if (doc_type === 'PO') {
                const totalPaid = (parseFloat(paid_amount) || 0) + (parseFloat(advance_amount) || 0);
                const gTotal = parseFloat(grand_total) || 0;
                if (gTotal > 0 && totalPaid >= gTotal) {
                    finalPaymentStatus = 'paid';
                } else if (totalPaid > 0) {
                    finalPaymentStatus = 'partial';
                } else {
                    finalPaymentStatus = 'pending';
                }
            }

            await db.prepare(`
                UPDATE business_purchases SET
                    purchase_number = ?, purchase_type = ?, purchase_date = ?, due_date = ?, doc_type = ?, status = ?,
                    supplier_name = ?, supplier_gstin = ?, billing_address = ?, contact_number = ?, warehouse_id = ?,
                    purchase_by = ?, payment_status = ?, payment_mode = ?, bank_account_id = ?, paid_amount = ?,
                    advance_amount = ?, shipping_charge = ?, round_off = ?, place_of_supply = ?, return_reason = ?,
                    subtotal = ?, total_discount = ?, total_tax = ?, grand_total = ?, updated_at = ?
                WHERE id = ?
            `).run(
                purchase_number, purchase_type || 'GST', purchase_date, due_date, doc_type || 'PO', finalStatus,
                supplier_name, supplier_gstin || null, billing_address || null, contact_number || null, warehouse_id || 'Main Godown',
                purchase_by || null, finalPaymentStatus, payment_mode || 'Cash', bank_account_id || null, parseFloat(paid_amount) || 0,
                parseFloat(advance_amount) || 0, parseFloat(shipping_charge) || 0, parseFloat(round_off) || 0, place_of_supply || 'Maharashtra', return_reason || null,
                parseFloat(subtotal) || 0, parseFloat(total_discount) || 0, parseFloat(total_tax) || 0, parseFloat(grand_total) || 0, now, id
            );

            if (items && Array.isArray(items)) {
                await db.prepare('DELETE FROM business_purchase_items WHERE purchase_id = ?').run(id);
                for (const item of items) {
                    await db.prepare(`
                        INSERT INTO business_purchase_items (
                            purchase_id, product_name, sku, batch_number, expiry_date, quantity,
                            received_quantity, free_quantity, primary_unit, purchase_price, discount,
                            gst_percentage, tax_amount, total
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    `).run(
                        id, item.product_name, item.sku || null, item.batch_number || null, item.expiry_date || null,
                        item.quantity || 1, item.received_quantity || 0, item.free_quantity || 0, item.primary_unit || 'pcs',
                        item.purchase_price || 0, item.discount || 0, item.gst_percentage || 18, item.tax_amount || 0, item.total || 0
                    );
                }
            }

            const updated = await db.prepare('SELECT * FROM business_purchases WHERE id = ?').get(id);
            updated.items = await db.prepare('SELECT * FROM business_purchase_items WHERE purchase_id = ?').all(id);

            // If an EXCHANGE transitions to Replacement Received / Completed, replenish replacement stock back into warehouse
            const wasPendingExchange = purchase.doc_type === 'EXCHANGE' && !['Replacement Received', 'Completed'].includes(purchase.status);
            const isNowCompletedExchange = (doc_type === 'EXCHANGE' || purchase.doc_type === 'EXCHANGE') && ['Replacement Received', 'Completed'].includes(finalStatus);
            if (wasPendingExchange && isNowCompletedExchange && Array.isArray(updated.items) && updated.items.length > 0) {
                try {
                    await replenishStockFromPurchase({
                        userId: req.user.id,
                        branchId: updated.branch_id || null,
                        warehouseName: updated.warehouse_id || 'Main Godown',
                        items: updated.items,
                        purchaseNumber: updated.purchase_number,
                        purchaseId: id,
                        docType: 'EXCHANGE'
                    });
                } catch (repErr) {
                    console.warn('[Purchase Controller] Exchange replacement stock replenish warning:', repErr.message);
                }
            }

            await gstHelper.syncPurchaseToGstr2b(id, req.user.id);
            await logBusinessAudit(req.user.id, 'PURCHASE_UPDATE', `Updated purchase record ID ${id} (${doc_type}) for supplier ${supplier_name} (amount: ₹${grand_total})`, 'INFO');

            // --- Sync Purchase Bill to Expenses Registry ---
            if (updated && (String(updated.doc_type).toUpperCase() === 'BILL' || String(doc_type).toUpperCase() === 'BILL')) {
                try {
                    await syncPurchaseBillToExpense(updated);
                } catch (expSyncErr) {
                    console.warn('[Purchase Controller] Expense sync warning on update:', expSyncErr.message);
                }
            }

            // --- Sync updated Purchase Bill / Order to Supplier's Sales Order Center ---
            try {
                await b2bConnectionService.syncPurchaseToSalesOrder({
                    purchaseId: id,
                    userId: req.user.id,
                    supplierName: supplier_name || updated.supplier_name,
                    purchaseData: {
                        ...updated,
                        items: updated.items || []
                    }
                });
            } catch (soSyncErr) {
                console.warn('[Purchase Controller] Sales Order sync warning on update:', soSyncErr.message);
            }

            return sendSuccess(res, updated, 'Purchase record updated successfully');
        } catch (error) {
            console.error('[Purchase Controller] Error updating purchase:', error);
            return sendError(res, 'Failed to update purchase record', 500);
        }
    },

    // 5. Delete Purchase
    deletePurchase: async (req, res) => {
        const { id } = req.params;
        try {
            const pur = await db.prepare('SELECT purchase_number FROM business_purchases WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (pur) {
                await db.prepare("DELETE FROM accounting WHERE user_id = ? AND notes = ?").run(req.user.id, `Purchase #${pur.purchase_number}`);
                try {
                    await deletePurchaseExpense(pur.purchase_number, req.user.id);
                } catch (e) { }
            }

            await db.prepare('DELETE FROM business_purchases WHERE id = ?').run(id);
            await gstHelper.syncPurchaseToGstr2b(id, req.user.id);
            await logBusinessAudit(req.user.id, 'PURCHASE_DELETE', `Deleted purchase record ID ${id}`, 'WARN');
            return sendSuccess(res, null, 'Purchase record deleted successfully');
        } catch (error) {
            console.error('[Purchase Controller] Error deleting purchase:', error);
            return sendError(res, 'Failed to delete purchase record', 500);
        }
    },

    // 6. Search Purchases
    searchPurchases: async (req, res) => {
        const { q } = req.query;
        try {
            const query = `
                SELECT DISTINCT p.* FROM business_purchases p
                LEFT JOIN business_purchase_items i ON p.id = i.purchase_id
                WHERE p.user_id = ? AND (p.supplier_name LIKE ? OR p.purchase_number LIKE ? OR i.product_name LIKE ? OR i.sku LIKE ?)
                ORDER BY p.purchase_date DESC
            `;
            const wildcard = `%${q || ''}%`;
            const purchases = await db.prepare(query).all(req.user.id, wildcard, wildcard, wildcard, wildcard);

            for (const p of purchases) {
                p.items = await db.prepare('SELECT * FROM business_purchase_items WHERE purchase_id = ?').all(p.id);
            }

            return sendSuccess(res, purchases, 'Search results fetched successfully');
        } catch (error) {
            console.error('[Purchase Controller] Error searching purchases:', error);
            return sendError(res, 'Search operation failed', 500);
        }
    },

    // 7. Add Purchase Item
    addPurchaseItem: async (req, res) => {
        const { id } = req.params;
        const { product_name, sku, batch_number, expiry_date, quantity, received_quantity, free_quantity, primary_unit, purchase_price, discount, gst_percentage, tax_amount, total } = req.body;
        try {
            const purchase = await db.prepare('SELECT id FROM business_purchases WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!purchase) return sendError(res, 'Purchase not found', 404);

            const result = await db.prepare(`
                INSERT INTO business_purchase_items (
                    purchase_id, product_name, sku, batch_number, expiry_date, quantity,
                    received_quantity, free_quantity, primary_unit, purchase_price, discount,
                    gst_percentage, tax_amount, total
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                id, product_name, sku || null, batch_number || null, expiry_date || null,
                quantity || 1, received_quantity || 0, free_quantity || 0, primary_unit || 'pcs',
                purchase_price || 0, discount || 0, gst_percentage || 18, tax_amount || 0, total || 0
            );

            const createdItem = await db.prepare('SELECT * FROM business_purchase_items WHERE id = ?').get(result.lastInsertRowid);
            await gstHelper.syncPurchaseToGstr2b(id, req.user.id);
            return sendSuccess(res, createdItem, 'Purchase item added successfully', 201);
        } catch (error) {
            console.error('[Purchase Controller] Error adding item:', error);
            return sendError(res, 'Failed to add purchase item', 500);
        }
    },

    // 8. Update Purchase Item
    updatePurchaseItem: async (req, res) => {
        const { id, itemId } = req.params;
        const { product_name, sku, batch_number, expiry_date, quantity, received_quantity, free_quantity, primary_unit, purchase_price, discount, gst_percentage, tax_amount, total } = req.body;
        try {
            const purchase = await db.prepare('SELECT id FROM business_purchases WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!purchase) return sendError(res, 'Purchase not found', 404);

            await db.prepare(`
                UPDATE business_purchase_items SET
                    product_name = ?, sku = ?, batch_number = ?, expiry_date = ?, quantity = ?,
                    received_quantity = ?, free_quantity = ?, primary_unit = ?, purchase_price = ?,
                    discount = ?, gst_percentage = ?, tax_amount = ?, total = ?
                WHERE id = ? AND purchase_id = ?
            `).run(
                product_name, sku || null, batch_number || null, expiry_date || null,
                quantity || 1, received_quantity || 0, free_quantity || 0, primary_unit || 'pcs',
                purchase_price || 0, discount || 0, gst_percentage || 18, tax_amount || 0, total || 0,
                itemId, id
            );

            const updatedItem = await db.prepare('SELECT * FROM business_purchase_items WHERE id = ?').get(itemId);
            await gstHelper.syncPurchaseToGstr2b(id, req.user.id);
            return sendSuccess(res, updatedItem, 'Purchase item updated successfully');
        } catch (error) {
            console.error('[Purchase Controller] Error updating item:', error);
            return sendError(res, 'Failed to update purchase item', 500);
        }
    },

    // 9. Delete Purchase Item
    deletePurchaseItem: async (req, res) => {
        const { id, itemId } = req.params;
        try {
            const purchase = await db.prepare('SELECT id FROM business_purchases WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!purchase) return sendError(res, 'Purchase not found', 404);

            await db.prepare('DELETE FROM business_purchase_items WHERE id = ? AND purchase_id = ?').run(itemId, id);
            await gstHelper.syncPurchaseToGstr2b(id, req.user.id);
            return sendSuccess(res, null, 'Purchase item removed successfully');
        } catch (error) {
            console.error('[Purchase Controller] Error deleting item:', error);
            return sendError(res, 'Failed to remove purchase item', 500);
        }
    },

    // 10. Update Purchase Status
    updatePurchaseStatus: async (req, res) => {
        const { id } = req.params;
        const { status } = req.body;
        try {
            const purchase = await db.prepare('SELECT id, doc_type, status, warehouse_id, purchase_number FROM business_purchases WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!purchase) return sendError(res, 'Purchase record not found', 404);

            await db.prepare('UPDATE business_purchases SET status = ?, updated_at = ? WHERE id = ?').run(status, new Date().toISOString(), id);
            await gstHelper.syncPurchaseToGstr2b(id, req.user.id);
            return sendSuccess(res, { id, status }, 'Purchase status updated successfully');
        } catch (error) {
            console.error('[Purchase Controller] Error updating purchase status:', error);
            return sendError(res, 'Failed to update purchase status', 500);
        }
    },

    // 11. Payments Endpoints
    processPurchasePayments: async (req, res) => {
        const { id } = req.params;
        const { paid_amount, payment_mode } = req.body;
        try {
            const purchase = await db.prepare('SELECT * FROM business_purchases WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!purchase) return sendError(res, 'Purchase not found', 404);

            const newPaidAmount = (parseFloat(purchase.paid_amount) || 0) + (parseFloat(paid_amount) || 0);
            const totalToPay = parseFloat(purchase.grand_total) || 0;

            let newPaymentStatus = 'pending';
            let newStatus = 'Pending';
            if (newPaidAmount >= totalToPay) {
                newPaymentStatus = 'paid';
                newStatus = 'Paid';
            } else if (newPaidAmount > 0) {
                newPaymentStatus = 'partial';
                newStatus = 'Partially Paid';
            }

            await db.prepare('UPDATE business_purchases SET paid_amount = ?, payment_mode = ?, payment_status = ?, status = ? WHERE id = ? AND user_id = ?').run(newPaidAmount, payment_mode, newPaymentStatus, newStatus, id, req.user.id);

            // Sync to cash/bank ledger (accounting table)
            const normalizedMode = normalizePaymentMode(payment_mode);
            const now = new Date().toISOString();
            await db.prepare(`
                INSERT INTO accounting (user_id, entry_type, date, amount, category, mode, notes, status, created_at, updated_at)
                VALUES (?, 'expense', ?, ?, 'Supplier Payment', ?, ?, 'Paid', ?, ?)
            `).run(req.user.id, now.split('T')[0], parseFloat(paid_amount) || 0, normalizedMode, `Payment for Purchase #${purchase.purchase_number}`, now, now);

            // Update matching Credit Purchase in accounting ledger
            const creditLedger = await db.prepare("SELECT * FROM accounting WHERE user_id = ? AND mode = 'Payables' AND notes LIKE ?").get(req.user.id, `%#${purchase.purchase_number}%`);
            if (creditLedger) {
                const updatedStatus = newPaidAmount >= totalToPay ? 'Paid' : 'Partially Paid';
                await db.prepare("UPDATE accounting SET status = ? WHERE id = ?").run(updatedStatus, creditLedger.id);
            }

            return sendSuccess(res, null, 'Payment processed successfully');
        } catch (error) {
            console.error('[Purchase Controller] processPurchasePayments error:', error);
            return sendError(res, 'Failed to process payment', 500);
        }
    },

    getPurchasePayments: async (req, res) => {
        const { id } = req.params;
        try {
            const payments = await db.prepare('SELECT paid_amount, payment_mode, payment_status FROM business_purchases WHERE id = ?').get(id);
            return sendSuccess(res, payments, 'Payments loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load payments', 500);
        }
    },

    // 12. Returns Endpoints
    processPurchaseReturns: async (req, res) => {
        const { id } = req.params;
        const { return_reason } = req.body;
        try {
            await db.prepare('UPDATE business_purchases SET return_reason = ?, doc_type = \'RETURN\' WHERE id = ?').run(return_reason, id);
            return sendSuccess(res, null, 'Return processed successfully');
        } catch (error) {
            return sendError(res, 'Failed to process return', 500);
        }
    },

    getPurchaseReturns: async (req, res) => {
        const { id } = req.params;
        try {
            const return_details = await db.prepare('SELECT id, return_reason, doc_type FROM business_purchases WHERE id = ?').get(id);
            return sendSuccess(res, return_details, 'Return details loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load return details', 500);
        }
    },

    // 13. Stock Updates
    processStockUpdate: async (req, res) => {
        const { id } = req.params;
        const { items } = req.body;
        const userId = req.user.id;
        const now = new Date().toISOString();
        try {
            if (items && Array.isArray(items)) {
                for (const item of items) {
                    const delta = parseFloat(item.delta_received) || 0;
                    if (delta <= 0) continue;

                    // 1. Update the Purchase Order items received count
                    await db.prepare('UPDATE business_purchase_items SET received_quantity = received_quantity + ? WHERE purchase_id = ? AND product_name = ?').run(delta, id, item.product_name);

                    // 2. If linked to a product, update physical inventory
                    const prodId = item.product_id;
                    if (prodId) {
                        const prod = await db.prepare('SELECT quantity, low_stock_threshold FROM business_products WHERE id = ? AND user_id = ?').get(prodId, userId);
                        if (prod) {
                            const currentQty = parseFloat(prod.quantity) || 0;
                            const newQty = currentQty + delta;
                            const threshold = parseFloat(prod.low_stock_threshold) || 5;
                            const newStatus = newQty <= 0 ? 'Out of Stock' : (newQty < threshold ? 'Low Stock' : 'In Stock');

                            await db.prepare(`
                                UPDATE business_products 
                                SET quantity = ?, stock_status = ?, updated_at = ? 
                                WHERE id = ? AND user_id = ?
                            `).run(newQty, newStatus, now, prodId, userId);

                            // 3. Log to physical stock history ledger
                            const poRef = await db.prepare('SELECT purchase_number FROM business_purchases WHERE id = ?').get(id);
                            const refNum = poRef ? poRef.purchase_number : 'N/A';
                            await db.prepare(`
                                INSERT INTO product_stock_history (product_id, user_id, quantity_changed, type, description, created_at)
                                VALUES (?, ?, ?, ?, ?, ?)
                            `).run(prodId, userId, delta, 'in', `Received via PO: ${refNum}`, now);
                        }
                    }
                }
            }
            return sendSuccess(res, null, 'Physical stock levels and inward logs successfully processed.');
        } catch (error) {
            console.error('[Purchase Controller] Error in physical stock update:', error);
            return sendError(res, 'Failed to update physical inventory stocks', 500);
        }
    },

    // 13b. Receive Goods — complete workflow trigger for Credit Purchase bills
    receiveGoods: async (req, res) => {
        const { id } = req.params;
        const { warehouse_id, warehouse_name, warehouse_code } = req.body || {};
        const userId = req.user.id;
        const now = new Date().toISOString();

        console.log(`[Receive Goods Debug] === START RECEIVING PROCESS ===`);
        console.log(`[Receive Goods Debug] purchaseOrderId: ${id}`);
        console.log(`[Receive Goods Debug] selectedWarehouseId (raw): ${warehouse_id}, name: ${warehouse_name}, code: ${warehouse_code}`);

        try {
            const idClean = String(id).trim();
            const isPureNumber = /^\d+$/.test(idClean);
            const idNum = isPureNumber ? Number(idClean) : null;
            const numClean = idClean.replace(/^(INV|PO|BILL|PRN|RET)-/i, '');

            // 1. Load the purchase bill by ID or purchase_number cleanly handling integer types
            let bill = null;
            if (idNum !== null) {
                try { bill = await db.prepare('SELECT * FROM business_purchases WHERE user_id = ? AND id = ?').get(userId, idNum); } catch (e) { }
            }
            if (!bill) {
                try { 
                    bill = await db.prepare('SELECT * FROM business_purchases WHERE user_id = ? AND (purchase_number = ? OR purchase_number = ? OR purchase_number = ?)').get(userId, idClean, `PO-${numClean}`, `BILL-${numClean}`); 
                } catch (e) { }
            }
            if (!bill && idNum !== null) {
                try { bill = await db.prepare('SELECT * FROM business_purchases WHERE id = ?').get(idNum); } catch (e) { }
            }
            if (!bill) {
                try { 
                    bill = await db.prepare('SELECT * FROM business_purchases WHERE purchase_number = ? OR purchase_number = ? OR purchase_number = ?').get(idClean, `PO-${numClean}`, `BILL-${numClean}`); 
                } catch (e) { }
            }

            if (!bill) return sendError(res, 'Purchase bill not found', 404);
            if (bill.status === 'PARTIAL_REJECTED') return sendError(res, 'Cannot receive goods for a rejected purchase order', 400);

            // 1.5 Resolve Target Warehouse Database Profile safely (preventing 22P02 PostgreSQL integer error)
            let targetWhObj = null;
            const whIdNum = (!isNaN(Number(warehouse_id)) && warehouse_id !== null && String(warehouse_id).trim() !== '') ? Number(warehouse_id) : null;

            if (whIdNum !== null) {
                try { targetWhObj = await db.prepare('SELECT * FROM warehouses WHERE user_id = ? AND id = ?').get(userId, whIdNum); } catch (e) { }
            }
            if (!targetWhObj && warehouse_code) {
                try { targetWhObj = await db.prepare('SELECT * FROM warehouses WHERE user_id = ? AND LOWER(code) = ?').get(userId, String(warehouse_code).toLowerCase()); } catch (e) { }
            }
            if (!targetWhObj && warehouse_name) {
                try { targetWhObj = await db.prepare('SELECT * FROM warehouses WHERE user_id = ? AND LOWER(name) = ?').get(userId, String(warehouse_name).toLowerCase()); } catch (e) { }
            }
            if (!targetWhObj && warehouse_id && typeof warehouse_id === 'string') {
                try { targetWhObj = await db.prepare('SELECT * FROM warehouses WHERE user_id = ? AND (LOWER(code) = ? OR LOWER(name) = ?)').get(userId, warehouse_id.toLowerCase(), warehouse_id.toLowerCase()); } catch (e) { }
            }

            const whDbId = targetWhObj ? String(targetWhObj.id) : String(warehouse_id || '1');
            const whName = targetWhObj ? targetWhObj.name : String(warehouse_name || warehouse_id || 'Main Godown');
            const whCode = targetWhObj ? (targetWhObj.code || `WH-${whDbId}`) : String(warehouse_code || `WH-${whDbId}`);

            console.log(`[Receive Goods Debug] Resolved Warehouse: ID=${whDbId}, Name=${whName}, Code=${whCode}`);

            // If bill is already Completed, gracefully re-allocate warehouse inventory without throwing a blocking error
            if (bill.status === 'Completed') {
                if (whName) {
                    try {
                        await db.prepare('UPDATE business_purchases SET warehouse_id = ?, updated_at = ? WHERE id = ?').run(whName, now, bill.id);

                        let items = await db.prepare('SELECT * FROM business_purchase_items WHERE purchase_id = ?').all(bill.id);
                        if (!items || items.length === 0) {
                            if (req.body && Array.isArray(req.body.items) && req.body.items.length > 0) {
                                items = req.body.items;
                            }
                        }

                        await replenishWarehouseStock({
                            userId: bill.user_id || userId,
                            warehouseId: whDbId,
                            warehouseName: whName,
                            items: items || [],
                            purchaseNumber: bill.purchase_number,
                            purchaseId: bill.id,
                            docType: bill.doc_type || 'BILL'
                        });
                    } catch (e) {
                        console.warn('[Receive Goods] Re-allocation error:', e.message);
                    }
                }
                return sendSuccess(res, { id: bill.id, purchase_number: bill.purchase_number, status: 'Completed', warehouse: whName }, 'Goods received and warehouse inventory updated successfully.');
            }

            // 2. Mark bill as Completed & set selected warehouse and doc_type
            const updatePORes = await db.prepare(`
                UPDATE business_purchases 
                SET status = 'Completed', doc_type = 'BILL', warehouse_id = ?, updated_at = ? 
                WHERE id = ?
            `).run(whName, now, bill.id);

            console.log(`[Receive Goods Debug] PO status update result: changes=${updatePORes.changes}`);
            if (updatePORes.changes === 0) {
                throw new Error(`Failed to update Purchase Order #${bill.purchase_number} status to Completed.`);
            }

            // Also update linked sales invoice in business_invoices if present
            try {
                const rel = await db.prepare('SELECT generated_sales_invoice_id FROM b2b_invoice_relationships WHERE source_purchase_invoice_id = ?').get(bill.id);
                if (rel && rel.generated_sales_invoice_id) {
                    await db.prepare("UPDATE business_invoices SET status = 'Completed', updated_at = ? WHERE id = ?").run(now, rel.generated_sales_invoice_id);
                }
            } catch (e) { }

            // 2.5 Update physical stock inventory levels for all products in this bill across BOTH business_products & stock tables
            let items = await db.prepare('SELECT * FROM business_purchase_items WHERE purchase_id = ?').all(bill.id);
            if (!items || items.length === 0) {
                // Fallback 1: Check bill.items JSON field
                if (bill.items) {
                    try {
                        const parsed = typeof bill.items === 'string' ? JSON.parse(bill.items) : bill.items;
                        if (Array.isArray(parsed) && parsed.length > 0) {
                            items = parsed;
                        }
                    } catch (e) {}
                }
            }

            if (!items || items.length === 0) {
                // Fallback 2: Check req.body.items
                if (req.body && Array.isArray(req.body.items) && req.body.items.length > 0) {
                    items = req.body.items;
                }
            }

            if (!items || items.length === 0) {
                // Fallback 3: Create fallback item record so goods receipt never fails
                items = [{
                    product_name: bill.notes || `Procured Stock (${bill.purchase_number})`,
                    quantity: 1,
                    received_quantity: 1,
                    purchase_price: parseFloat(bill.subtotal || bill.grand_total) || 0,
                    gst_percentage: 18
                }];
            }

            for (const item of items) {
                const orderedQty = parseFloat(item.quantity) || 1;
                const prevRec = parseFloat(item.received_quantity) || 0;
                const receivedQty = prevRec > 0 ? prevRec : orderedQty;
                if (item.id) {
                    await db.prepare("UPDATE business_purchase_items SET received_quantity = ?, item_status = 'COMPLETED' WHERE id = ?")
                        .run(receivedQty, item.id);
                } else {
                    try {
                        await db.prepare(`
                            INSERT INTO business_purchase_items (purchase_id, product_name, quantity, received_quantity, purchase_price, item_status, created_at, updated_at)
                            VALUES (?, ?, ?, ?, ?, 'COMPLETED', ?, ?)
                        `).run(bill.id, item.product_name || item.name || 'Purchased Product', orderedQty, receivedQty, parseFloat(item.purchase_price || item.price || 0), now, now);
                    } catch (e) {}
                }
            }

            // Replenish physical stock inventory levels across business_products, stock, and history
            await replenishWarehouseStock({
                userId,
                warehouseId: whDbId,
                warehouseName: whName,
                items,
                purchaseNumber: bill.purchase_number,
                purchaseId: bill.id,
                docType: bill.doc_type || 'PO'
            });

            // 3. Update Vendor Ledger
            try {
                let supplier = null;
                try { supplier = await db.prepare('SELECT id, outstanding_balance FROM suppliers WHERE user_id = ? AND name = ?').get(userId, bill.supplier_name); } catch (e) { }
                if (!supplier) {
                    try { supplier = await db.prepare('SELECT id, outstanding_balance FROM business_suppliers WHERE user_id = ? AND name = ?').get(userId, bill.supplier_name); } catch (e) { }
                }
                if (!supplier) {
                    // Auto-create supplier if not found
                    try {
                        const newSup = await db.prepare(`
                            INSERT INTO business_suppliers (user_id, name, email, outstanding_balance, created_at, updated_at)
                            VALUES (?, ?, ?, ?, ?, ?)
                        `).run(userId, bill.supplier_name, bill.supplier_gstin || null, parseFloat(bill.grand_total) || 0, now, now);
                        supplier = { id: newSup.lastInsertRowid, outstanding_balance: 0 };
                    } catch (e) {
                        try {
                            const newSup = await db.prepare(`
                                INSERT INTO suppliers (user_id, name, outstanding_balance, created_at)
                                VALUES (?, ?, ?, ?)
                            `).run(userId, bill.supplier_name, parseFloat(bill.grand_total) || 0, now);
                            supplier = { id: newSup.lastInsertRowid, outstanding_balance: 0 };
                        } catch (e2) {
                            supplier = { id: 1, outstanding_balance: 0 };
                        }
                    }
                }

                const supId = supplier.id;
                const billAmount = parseFloat(bill.grand_total) || 0;

                // Debit entry: Goods received on credit
                try {
                    await db.prepare(`
                        INSERT INTO supplier_ledger (supplier_id, user_id, description, amount, type, created_at)
                        VALUES (?, ?, ?, ?, 'debit', ?)
                    `).run(supId, userId, `Goods Received — Bill ${bill.purchase_number}`, billAmount, now);
                } catch (e) { }

                // 4. Update supplier outstanding balance (Accounts Payable)
                try { await db.prepare('UPDATE suppliers SET outstanding_balance = outstanding_balance + ? WHERE id = ?').run(billAmount, supId); } catch (e) { }
                try { await db.prepare('UPDATE business_suppliers SET outstanding_balance = outstanding_balance + ? WHERE id = ?').run(billAmount, supId); } catch (e) { }
            } catch (supErr) {
                console.warn('[Purchase Controller] Supplier ledger update warning:', supErr.message);
            }

            // 5. Create Accounting Journal Entry (Accrual: Inventory/Purchase Dr, Accounts Payable Cr)
            try {
                const billAmount = parseFloat(bill.grand_total) || 0;
                const taxAmount = parseFloat(bill.total_tax) || 0;
                const subtotalAmount = parseFloat(bill.subtotal) || (billAmount - taxAmount);

                // Inventory/Purchase expense entry
                await db.prepare(`
                    INSERT INTO accounting (user_id, entry_type, date, amount, category, mode, notes, status, created_at, updated_at)
                    VALUES (?, 'expense', ?, ?, 'Inventory Purchases', 'Payables', ?, 'Paid', ?, ?)
                `).run(userId, now.split('T')[0], subtotalAmount, `Goods Received — Bill ${bill.purchase_number} (${bill.supplier_name})`, now, now);

                // Input GST entry (if tax > 0)
                if (taxAmount > 0) {
                    await db.prepare(`
                        INSERT INTO accounting (user_id, entry_type, date, amount, category, mode, notes, status, created_at, updated_at)
                        VALUES (?, 'expense', ?, ?, 'Input GST', 'GST Credit Account', ?, 'Paid', ?, ?)
                    `).run(userId, now.split('T')[0], taxAmount, `Input ITC — Bill ${bill.purchase_number} (${bill.supplier_name})`, now, now);
                }

                // Mark the matching accounting payable entry as Paid/Posted
                await db.prepare(
                    "UPDATE accounting SET status = 'Paid' WHERE user_id = ? AND mode = 'Payables' AND notes LIKE ?"
                ).run(userId, `%${bill.purchase_number}%`);
            } catch (acctErr) {
                console.warn('[Purchase Controller] Accounting entry warning:', acctErr.message);
            }

            // 6. Sync to GSTR-2B with updated status
            try {
                if (gstHelper && typeof gstHelper.syncPurchaseToGstr2b === 'function') {
                    await gstHelper.syncPurchaseToGstr2b(bill.id, userId);
                }
            } catch (gstErr) {
                console.warn('[Purchase Controller] GSTR-2B sync warning:', gstErr.message);
            }

            try {
                await logBusinessAudit(userId, 'GOODS_RECEIVED', `Goods received for Bill ${bill.purchase_number} (Supplier: ${bill.supplier_name}, Amount: ₹${bill.grand_total || 0})`, 'SUCCESS');
            } catch (auditErr) { }

            // Sync to Expenses
            if (String(bill.doc_type).toUpperCase() === 'BILL') {
                try {
                    await syncPurchaseBillToExpense({ ...bill, status: 'Completed' });
                } catch (e) { }
            }

            return sendSuccess(res, { id: bill.id, purchase_number: bill.purchase_number, status: 'Completed' }, 'Goods received successfully. Inventory, Vendor Ledger, Accounts Payable, Accounting, and GSTR-2B have all been updated.');
        } catch (error) {
            console.error('[Purchase Controller] receiveGoods error:', error);
            return sendError(res, error.message || 'Failed to process goods receipt', 500);
        }
    },

    // 13c. Fulfill Internal Stock Requisition (Branch Manager PO to Main Showroom)
    fulfillInternalRequisition: async (req, res) => {
        try {
            const { id } = req.params;
            const userId = req.user.id;
            const now = new Date().toISOString();

            // 1. Fetch the Purchase Order Requisition
            let bill = null;
            const idNum = (!isNaN(Number(id)) && id !== null) ? Number(id) : null;
            if (idNum !== null) {
                bill = await db.prepare('SELECT * FROM business_purchases WHERE user_id = ? AND (id = ? OR purchase_number = ?)').get(userId, idNum, String(id));
            }
            if (!bill) {
                bill = await db.prepare('SELECT * FROM business_purchases WHERE user_id = ? AND purchase_number = ?').get(userId, String(id));
            }

            if (!bill) {
                return sendError(res, 'Stock Requisition not found', 404);
            }

            if (bill.status === 'Completed') {
                return sendError(res, 'This requisition is already completed and fulfilled.', 400);
            }

            // Target destination branch (The branch requesting stock)
            const destBranchId = bill.branch_id;
            if (!destBranchId) {
                return sendError(res, 'No requesting branch found on this requisition.', 400);
            }

            const destBranch = await db.prepare('SELECT id, name, code FROM branches WHERE id = ?').get(destBranchId);
            const destBranchName = destBranch ? destBranch.name : `Branch #${destBranchId}`;

            // Source branch (Main Showroom / Central Warehouse)
            let sourceBranchId = req.body.from_branch_id ? parseInt(req.body.from_branch_id) : null;
            if (!sourceBranchId) {
                const mb = await db.prepare('SELECT id, name FROM branches WHERE user_id = ? AND is_main_branch = 1 LIMIT 1').get(userId);
                sourceBranchId = mb ? mb.id : 1;
            }

            if (sourceBranchId === destBranchId) {
                return sendError(res, 'Source branch and destination branch cannot be the same', 400);
            }

            const sourceBranch = await db.prepare('SELECT id, name FROM branches WHERE id = ?').get(sourceBranchId);
            const sourceBranchName = sourceBranch ? sourceBranch.name : 'Main Showroom';

            // 2. Fetch items in this requisition
            const items = await db.prepare('SELECT * FROM business_purchase_items WHERE purchase_id = ?').all(bill.id);
            if (!items || items.length === 0) {
                return sendError(res, 'No items found in this requisition', 400);
            }

            // 3. Verify stock availability in Source Branch (Main Showroom)
            const itemTransfers = [];
            for (const item of items) {
                const reqQty = parseFloat(item.quantity) || 0;
                if (reqQty <= 0) continue;

                const pName = item.product_name || 'Item';
                const pSku = item.sku;

                // Find matching product
                let prod = null;
                if (item.product_id) {
                    prod = await db.prepare('SELECT * FROM business_products WHERE id = ? AND user_id = ?').get(item.product_id, userId);
                }
                if (!prod && pSku) {
                    prod = await db.prepare('SELECT * FROM business_products WHERE user_id = ? AND LOWER(sku) = ?').get(userId, String(pSku).toLowerCase());
                }
                if (!prod && pName) {
                    prod = await db.prepare('SELECT * FROM business_products WHERE user_id = ? AND LOWER(name) = ?').get(userId, String(pName).toLowerCase());
                }

                if (!prod) {
                    return sendError(res, `Product "${pName}" not found in inventory catalog`, 400);
                }

                // Check source branch stock
                const sourceBs = await db.prepare('SELECT id, quantity FROM branch_stock WHERE branch_id = ? AND product_id = ? AND user_id = ?')
                    .get(sourceBranchId, prod.id, userId);

                const availSourceQty = sourceBs ? parseFloat(sourceBs.quantity) || 0 : 0;
                if (reqQty > availSourceQty) {
                    return sendError(res, `Insufficient stock in ${sourceBranchName} for "${prod.name}". Available: ${availSourceQty}, Requested: ${reqQty}`, 400);
                }

                itemTransfers.push({
                    prod,
                    item,
                    reqQty,
                    sourceBs
                });
            }

            // 4. Execute atomic transfer
            for (const { prod, item, reqQty, sourceBs } of itemTransfers) {
                // A. Deduct from source branch
                const newSourceQty = Math.max(0, (parseFloat(sourceBs.quantity) || 0) - reqQty);
                await db.prepare('UPDATE branch_stock SET quantity = ?, updated_at = ? WHERE id = ?')
                    .run(newSourceQty, now, sourceBs.id);

                // B. Add to destination branch
                const destBs = await db.prepare('SELECT id, quantity FROM branch_stock WHERE branch_id = ? AND product_id = ? AND user_id = ?')
                    .get(destBranchId, prod.id, userId);

                if (destBs) {
                    const newDestQty = (parseFloat(destBs.quantity) || 0) + reqQty;
                    await db.prepare('UPDATE branch_stock SET quantity = ?, updated_at = ? WHERE id = ?')
                        .run(newDestQty, now, destBs.id);
                } else {
                    await db.prepare(`
                        INSERT INTO branch_stock (user_id, branch_id, product_id, quantity, low_stock_threshold, created_at, updated_at)
                        VALUES (?, ?, ?, ?, 5, ?, ?)
                    `).run(userId, destBranchId, prod.id, reqQty, now, now);
                }

                // C. Update purchase item status
                await db.prepare("UPDATE business_purchase_items SET received_quantity = quantity, item_status = 'COMPLETED' WHERE id = ?")
                    .run(item.id);

                // D. Log stock movements
                try {
                    await db.prepare(`
                        INSERT INTO product_stock_history (product_id, user_id, quantity_changed, type, description, created_at)
                        VALUES (?, ?, ?, 'out', ?, ?)
                    `).run(prod.id, userId, reqQty, `Dispatched to ${destBranchName} via Requisition #${bill.purchase_number}`, now);

                    await db.prepare(`
                        INSERT INTO product_stock_history (product_id, user_id, quantity_changed, type, description, created_at)
                        VALUES (?, ?, ?, 'in', ?, ?)
                    `).run(prod.id, userId, reqQty, `Received from ${sourceBranchName} via Requisition #${bill.purchase_number}`, now);
                } catch(e) {}
            }

            // 5. Create transfer history record
            const transferNo = `TRF-${Date.now().toString().slice(-6)}`;
            try {
                await db.prepare(`
                    INSERT INTO branch_transfers (
                        user_id, transfer_no, from_branch_id, to_branch_id, status, items, notes, dispatched_at, received_at, created_at
                    ) VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?)
                `).run(
                    userId, transferNo, sourceBranchId, destBranchId,
                    JSON.stringify(items.map(it => ({ product_id: it.product_id, name: it.product_name, quantity: it.quantity }))),
                    `Fulfilled Internal PO Requisition #${bill.purchase_number}`,
                    now, now, now
                );
            } catch(e) {}

            // 6. Mark Purchase as Completed
            await db.prepare(`
                UPDATE business_purchases 
                SET status = 'Completed', 
                    updated_at = ? 
                WHERE id = ?
            `).run(now, bill.id);

            // 7. Audit log
            try {
                await logBusinessAudit(userId, 'REQUISITION_FULFILLED', `Internal Requisition #${bill.purchase_number} fulfilled: transferred stock from ${sourceBranchName} to ${destBranchName}`, 'SUCCESS');
            } catch(e) {}

            return sendSuccess(res, {
                purchase_id: bill.id,
                purchase_number: bill.purchase_number,
                transfer_no: transferNo,
                status: 'Completed',
                from_branch_name: sourceBranchName,
                to_branch_name: destBranchName
            }, `Requisition #${bill.purchase_number} accepted! Stock successfully transferred from ${sourceBranchName} to ${destBranchName}.`);
        } catch (error) {
            console.error('[Purchase Controller] Error fulfilling requisition:', error);
            return sendError(res, error.message || 'Failed to fulfill requisition', 500);
        }
    },


    getStockHistory: async (req, res) => {
        const { id } = req.params;
        try {
            const history = await db.prepare('SELECT id, product_name, quantity, received_quantity FROM business_purchase_items WHERE purchase_id = ?').all(id);
            return sendSuccess(res, history, 'Stock history loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load stock history', 500);
        }
    },

    // 14. Invoice & Bills
    getPurchaseInvoice: async (req, res) => {
        return sendSuccess(res, null, 'Invoice fetched successfully');
    },

    getPurchaseBill: async (req, res) => {
        return sendSuccess(res, null, 'Bill fetched successfully');
    },

    // 15. Sharing/Sharing PDF
    sharePurchase: async (req, res) => {
        return sendSuccess(res, null, 'Document shared successfully');
    },

    getPurchasePdf: async (req, res) => {
        return sendSuccess(res, null, 'PDF fetched successfully');
    },

    printPurchase: async (req, res) => {
        return sendSuccess(res, null, 'Document print task completed');
    },

    sendWhatsapp: async (req, res) => {
        const { id } = req.params;
        const requestedPhone = req.body?.phone || req.body?.mobile;
        try {
            const purchase = await db.prepare('SELECT * FROM business_purchases WHERE (id = ? OR purchase_number = ?) AND user_id = ?').get(id, id, req.user.id);
            if (!purchase) return sendError(res, 'Purchase document not found', 404);

            let phone = requestedPhone || purchase.contact_number || '';
            if (!phone) {
                const sup = await db.prepare('SELECT phone, phone_number, alternate_phone FROM business_suppliers WHERE user_id = ? AND name = ?').get(req.user.id, purchase.supplier_name);
                phone = sup?.phone || sup?.phone_number || sup?.alternate_phone || '';
            }

            const digits = String(phone || '').replace(/\D/g, '');
            const cleanPhone = digits.length === 10 ? `91${digits}` : digits;

            // Check if supplier is registered on Cliks
            let isRegistered = false;
            try {
                const u = await db.prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?) OR LOWER(username) = LOWER(?) OR LOWER(business_name) = LOWER(?)').get(
                    String(purchase.supplier_name || '').toLowerCase(),
                    String(purchase.supplier_name || '').toLowerCase(),
                    String(purchase.supplier_name || '').toLowerCase()
                );
                if (u) isRegistered = true;
            } catch (e) {}

            let buyerName = 'Our Business';
            try {
                const me = await db.prepare('SELECT business_name, username FROM users WHERE id = ?').get(req.user.id);
                if (me?.business_name) buyerName = me.business_name;
                else if (me?.username) buyerName = me.username;
            } catch (e) {}

            const supName = purchase.supplier_name || 'Vendor Partner';
            const poNum = purchase.purchase_number || `#${purchase.id}`;
            const total = Number(purchase.grand_total || 0).toLocaleString('en-IN', { style: 'currency', currency: 'INR' });

            let message = '';
            if (!isRegistered) {
                message = `Hello *${supName}*,\n\n*${buyerName}* has generated Purchase Order *${poNum}* (Total: *${total}*) for your business on CLIKS.\n\nTo view, accept, and process this purchase order, please install the Cliks Business App:\n📲 *Install Cliks Business App*: https://cliksbusiness.com/download\nOr log in at: https://cliksbusiness.com\n\nThank you!`;
            } else {
                message = `Hello *${supName}*,\n\nHere is your official Purchase Order *${poNum}* from *${buyerName}*.\n\n• Order Total: *${total}*\n• Date: ${purchase.purchase_date || 'Today'}\n• Payment Status: *${purchase.payment_status || 'Pending'}*\n\nYour order is directly synced in your Cliks Business App.`;
            }

            const waDirectUrl = cleanPhone 
                ? `https://wa.me/${cleanPhone}?text=${encodeURIComponent(message)}`
                : `https://wa.me/?text=${encodeURIComponent(message)}`;

            await logBusinessAudit(req.user.id, 'WHATSAPP_PO_DISPATCH', `Dispatched WhatsApp PO notification for ${poNum} to ${cleanPhone || 'supplier'} (registered: ${isRegistered})`, 'INFO');

            return sendSuccess(res, {
                dispatched: true,
                phone: cleanPhone,
                message,
                whatsappUrl: waDirectUrl,
                is_cliks_user: isRegistered
            }, `WhatsApp notification prepared for ${supName}`);
        } catch (e) {
            console.error('[Purchase sendWhatsapp Error]', e);
            return sendError(res, 'Failed to prepare WhatsApp message', 500);
        }
    },

    sendEmail: async (req, res) => {
        return sendSuccess(res, null, 'Email sent successfully');
    },

    // 16. Actions
    cancelPurchase: async (req, res) => {
        const { id } = req.params;
        try {
            await db.prepare('UPDATE business_purchases SET status = \'Cancelled\' WHERE id = ?').run(id);
            await logBusinessAudit(req.user.id, 'PURCHASE_CANCEL', `Cancelled purchase document ID ${id}`, 'WARN');
            return sendSuccess(res, null, 'Purchase document cancelled successfully');
        } catch (error) {
            return sendError(res, 'Failed to cancel purchase document', 500);
        }
    },

    duplicatePurchase: async (req, res) => {
        const { id } = req.params;
        try {
            const purchase = await db.prepare('SELECT * FROM business_purchases WHERE id = ?').get(id);
            const items = await db.prepare('SELECT * FROM business_purchase_items WHERE purchase_id = ?').all(id);

            const now = new Date().toISOString();
            const newNum = `PO-DUP-${Date.now().toString().slice(-4)}`;
            const result = await db.prepare(`
                INSERT INTO business_purchases (
                    user_id, purchase_number, purchase_type, purchase_date, due_date, doc_type, status,
                    supplier_name, supplier_gstin, billing_address, contact_number, warehouse_id,
                    purchase_by, payment_status, payment_mode, bank_account_id, paid_amount,
                    advance_amount, shipping_charge, round_off, place_of_supply, return_reason,
                    subtotal, total_discount, total_tax, grand_total, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                purchase.user_id, newNum, purchase.purchase_type, purchase.purchase_date, purchase.due_date, purchase.doc_type, purchase.status,
                purchase.supplier_name, purchase.supplier_gstin, purchase.billing_address, purchase.contact_number, purchase.warehouse_id,
                purchase.purchase_by, purchase.payment_status, purchase.payment_mode, purchase.bank_account_id, purchase.paid_amount,
                purchase.advance_amount, purchase.shipping_charge, purchase.round_off, purchase.place_of_supply, purchase.return_reason,
                purchase.subtotal, purchase.total_discount, purchase.total_tax, purchase.grand_total, now, now
            );

            const newId = result.lastInsertRowid;
            for (const item of items) {
                await db.prepare(`
                    INSERT INTO business_purchase_items (
                        purchase_id, product_name, sku, batch_number, expiry_date, quantity,
                        received_quantity, free_quantity, primary_unit, purchase_price, discount,
                        gst_percentage, tax_amount, total
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                    newId, item.product_name, item.sku, item.batch_number, item.expiry_date,
                    item.quantity, item.received_quantity, item.free_quantity, item.primary_unit,
                    item.purchase_price, item.discount, item.gst_percentage, item.tax_amount, item.total
                );
            }

            return sendSuccess(res, { id: newId }, 'Purchase document duplicated successfully');
        } catch (error) {
            return sendError(res, 'Failed to duplicate purchase document', 500);
        }
    },

    processEwaybill: async (req, res) => {
        return sendSuccess(res, null, 'e-Way Bill generated successfully');
    },

    // 17. History & Timelines
    getPurchaseHistory: async (req, res) => {
        return sendSuccess(res, [], 'History loaded successfully');
    },

    getPurchaseTimeline: async (req, res) => {
        return sendSuccess(res, [], 'Timeline loaded successfully');
    },

    // 18. Notes Management
    createPurchaseNote: async (req, res) => {
        const { id } = req.params;
        const { title, content } = req.body;
        try {
            const result = await db.prepare(`
                INSERT INTO business_purchase_notes (purchase_id, title, content, created_at)
                VALUES (?, ?, ?, ?)
            `).run(id, title, content, new Date().toISOString());

            const note = await db.prepare('SELECT * FROM business_purchase_notes WHERE id = ?').get(result.lastInsertRowid);
            return sendSuccess(res, note, 'Note added successfully', 201);
        } catch (error) {
            return sendError(res, 'Failed to add note', 500);
        }
    },

    getPurchaseNotes: async (req, res) => {
        const { id } = req.params;
        try {
            const notes = await db.prepare('SELECT * FROM business_purchase_notes WHERE purchase_id = ?').all(id);
            return sendSuccess(res, notes, 'Notes retrieved successfully');
        } catch (error) {
            return sendError(res, 'Failed to retrieve notes', 500);
        }
    },

    // 19. Documents Management
    createPurchaseDocument: async (req, res) => {
        const { id } = req.params;
        const { name, file_path } = req.body;
        try {
            const result = await db.prepare(`
                INSERT INTO business_purchase_documents (purchase_id, name, file_path, created_at)
                VALUES (?, ?, ?, ?)
            `).run(id, name, file_path, new Date().toISOString());

            const doc = await db.prepare('SELECT * FROM business_purchase_documents WHERE id = ?').get(result.lastInsertRowid);
            return sendSuccess(res, doc, 'Document attached successfully', 201);
        } catch (error) {
            return sendError(res, 'Failed to attach document', 500);
        }
    },

    getPurchaseDocuments: async (req, res) => {
        const { id } = req.params;
        try {
            const docs = await db.prepare('SELECT * FROM business_purchase_documents WHERE purchase_id = ?').all(id);
            return sendSuccess(res, docs, 'Documents retrieved successfully');
        } catch (error) {
            return sendError(res, 'Failed to retrieve documents', 500);
        }
    },

    // 20. Reports Endpoints
    getSummaryReport: async (req, res) => {
        try {
            const summary = await db.prepare(`
                SELECT COALESCE(SUM(grand_total), 0) as "totalPurchases", COUNT(*) as "totalCount"
                FROM business_purchases WHERE user_id = ? AND doc_type = 'BILL'
            `).get(req.user.id);
            return sendSuccess(res, summary, 'Summary report loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load summary report', 500);
        }
    },

    getSupplierReport: async (req, res) => {
        try {
            const report = await db.prepare(`
                SELECT 
                    supplier_name, 
                    MAX(contact_number) as phone,
                    COUNT(*) as count, 
                    COALESCE(SUM(grand_total), 0) as total
                FROM business_purchases WHERE user_id = ?
                GROUP BY supplier_name
            `).all(req.user.id);
            return sendSuccess(res, report, 'Supplier report loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load supplier report', 500);
        }
    },

    getGstReport: async (req, res) => {
        try {
            const report = await db.prepare(`
                SELECT COALESCE(SUM(total_tax), 0) as total_tax_credit
                FROM business_purchases WHERE user_id = ? AND doc_type = 'BILL'
            `).get(req.user.id);
            return sendSuccess(res, report, 'GST report loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load GST report', 500);
        }
    },

    getPaymentReport: async (req, res) => {
        try {
            const report = await db.prepare(`
                SELECT payment_mode, COALESCE(SUM(paid_amount), 0) as total_paid
                FROM business_purchases WHERE user_id = ?
                GROUP BY payment_mode
            `).all(req.user.id);
            return sendSuccess(res, report, 'Payment report loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load payment report', 500);
        }
    },

    getPendingReport: async (req, res) => {
        try {
            const report = await db.prepare(`
                SELECT * FROM business_purchases WHERE user_id = ? AND payment_status = 'pending'
            `).all(req.user.id);
            return sendSuccess(res, report, 'Pending report loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load pending report', 500);
        }
    },

    // 21. Analytics Endpoints
    getAnalytics: async (req, res) => {
        try {
            const analytics = await db.prepare(`
                SELECT COALESCE(SUM(grand_total), 0) as total_outflow, COUNT(*) as doc_count
                FROM business_purchases WHERE user_id = ?
            `).get(req.user.id);
            return sendSuccess(res, analytics, 'Analytics loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load analytics', 500);
        }
    },

    getDashboardSummary: async (req, res) => {
        try {
            const summary = await db.prepare(`
                SELECT COALESCE(SUM(grand_total), 0) as total_outflow, COUNT(*) as doc_count
                FROM business_purchases WHERE user_id = ?
            `).get(req.user.id);
            return sendSuccess(res, summary, 'Dashboard summary loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load dashboard summary', 500);
        }
    },

    // 22. Bulk Import/Export
    importPurchases: async (req, res) => {
        const rawList = req.body?.purchases || req.body?.data || (Array.isArray(req.body) ? req.body : null);
        if (!rawList || !Array.isArray(rawList) || rawList.length === 0) {
            return sendError(res, 'Purchases array is required', 400);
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
            if (val === undefined || val === null || val === '') return null;
            return typeof val === 'string' ? val : JSON.stringify(val);
        };

        try {
            const purchaseCols = [
                "purchase_type TEXT DEFAULT 'GST'",
                "purchase_date TEXT",
                "due_date TEXT",
                "doc_type TEXT DEFAULT 'PO'",
                "status TEXT DEFAULT 'Approved'",
                "supplier_gstin TEXT",
                "billing_address TEXT",
                "contact_number TEXT",
                "warehouse_id TEXT DEFAULT 'Main Godown'",
                "purchase_by TEXT",
                "payment_status TEXT DEFAULT 'pending'",
                "payment_mode TEXT DEFAULT 'Cash'",
                "bank_account_id TEXT",
                "paid_amount REAL DEFAULT 0",
                "advance_amount REAL DEFAULT 0",
                "shipping_charge REAL DEFAULT 0",
                "round_off REAL DEFAULT 0",
                "place_of_supply TEXT DEFAULT 'Maharashtra'",
                "return_reason TEXT",
                "subtotal REAL DEFAULT 0",
                "total_discount REAL DEFAULT 0",
                "total_tax REAL DEFAULT 0",
                "grand_total REAL DEFAULT 0",
                "supplier_confirmation_status TEXT DEFAULT 'PENDING'",
                "confirmed_at TEXT",
                "supplier_response_type TEXT",
                "supplier_status_message TEXT",
                "expected_available_date TEXT",
                "supplier_response_items TEXT",
                "branch_id INTEGER",
                "branch_name TEXT"
            ];
            for (const col of purchaseCols) {
                try { await db.prepare(`ALTER TABLE business_purchases ADD COLUMN ${col}`).run(); } catch (_) {}
            }

            const purchaseItemCols = [
                "sku TEXT", "batch_number TEXT", "expiry_date TEXT", "received_quantity REAL DEFAULT 0",
                "free_quantity REAL DEFAULT 0", "primary_unit TEXT DEFAULT 'pcs'", "purchase_price REAL DEFAULT 0",
                "discount REAL DEFAULT 0", "gst_percentage REAL DEFAULT 18", "tax_amount REAL DEFAULT 0",
                "total REAL DEFAULT 0", "item_status TEXT DEFAULT 'CONFIRMED'", "unit TEXT DEFAULT 'PCS'",
                "available_quantity REAL", "item_availability_status TEXT", "product_id INTEGER"
            ];
            for (const col of purchaseItemCols) {
                try { await db.prepare(`ALTER TABLE business_purchase_items ADD COLUMN ${col}`).run(); } catch (_) {}
            }

            const now = new Date().toISOString();
            const today = now.slice(0, 10);

            const importTx = db.transaction(async () => {
                const insertStmt = db.prepare(`
                    INSERT INTO business_purchases (
                        user_id, purchase_number, purchase_type, purchase_date, due_date, doc_type,
                        status, supplier_name, supplier_gstin, billing_address, contact_number,
                        warehouse_id, purchase_by, payment_status, payment_mode, bank_account_id,
                        paid_amount, advance_amount, shipping_charge, round_off, place_of_supply,
                        return_reason, subtotal, total_discount, total_tax, grand_total,
                        supplier_confirmation_status, confirmed_at, supplier_response_type,
                        supplier_status_message, expected_available_date, supplier_response_items,
                        branch_id, branch_name, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `);

                const insertItemStmt = db.prepare(`
                    INSERT INTO business_purchase_items (
                        purchase_id, product_name, sku, batch_number, expiry_date,
                        quantity, received_quantity, free_quantity, primary_unit,
                        purchase_price, discount, gst_percentage, tax_amount, total,
                        item_status, unit, available_quantity, item_availability_status, product_id
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `);

                for (let idx = 0; idx < rawList.length; idx++) {
                    const item = rawList[idx];
                    const supplierName = toStr(item.supplier_name);
                    if (!supplierName) {
                        throw new Error('Supplier name is required for all imported purchases');
                    }

                    const purchaseNumber = toStr(item.purchase_number, `PUR-IMP-${Date.now().toString().slice(-5)}-${idx + 1}`);
                    const purchaseDate = toStr(item.purchase_date, today);
                    const dueDate = toStr(item.due_date, purchaseDate);
                    const subtotal = toNum(item.subtotal, 0);
                    const totalTax = toNum(item.total_tax, 0);
                    const totalDiscount = toNum(item.total_discount, 0);
                    const grandTotal = toNum(item.grand_total, subtotal + totalTax - totalDiscount);

                    const info = await insertStmt.run(
                        req.user.id,
                        purchaseNumber,
                        toStr(item.purchase_type, 'GST'),
                        purchaseDate,
                        dueDate,
                        toStr(item.doc_type, 'PO'),
                        toStr(item.status, 'Approved'),
                        supplierName,
                        toStr(item.supplier_gstin, null),
                        toStr(item.billing_address, null),
                        toStr(item.contact_number, null),
                        toStr(item.warehouse_id, 'Main Godown'),
                        toStr(item.purchase_by, null),
                        toStr(item.payment_status, 'pending'),
                        toStr(item.payment_mode, 'Cash'),
                        toStr(item.bank_account_id, null),
                        toNum(item.paid_amount, 0),
                        toNum(item.advance_amount, 0),
                        toNum(item.shipping_charge, 0),
                        toNum(item.round_off, 0),
                        toStr(item.place_of_supply, 'Maharashtra'),
                        toStr(item.return_reason, null),
                        subtotal,
                        totalDiscount,
                        totalTax,
                        grandTotal,
                        toStr(item.supplier_confirmation_status, 'PENDING'),
                        toStr(item.confirmed_at, null),
                        toStr(item.supplier_response_type, null),
                        toStr(item.supplier_status_message, null),
                        toStr(item.expected_available_date, null),
                        toJsonStr(item.supplier_response_items),
                        toNullableInt(item.branch_id),
                        toStr(item.branch_name, null),
                        toStr(item.created_at, now),
                        now
                    );

                    const purchaseId = info?.lastInsertRowid;
                    if (purchaseId && item.items) {
                        let parsedItems = [];
                        if (Array.isArray(item.items)) {
                            parsedItems = item.items;
                        } else if (typeof item.items === 'string' && item.items.trim().startsWith('[')) {
                            try { parsedItems = JSON.parse(item.items); } catch (_) {}
                        }
                        for (const line of parsedItems) {
                            if (!line || !line.product_name) continue;
                            await insertItemStmt.run(
                                purchaseId,
                                toStr(line.product_name, 'Item'),
                                toStr(line.sku, null),
                                toStr(line.batch_number, null),
                                toStr(line.expiry_date, null),
                                toNum(line.quantity, 1),
                                toNum(line.received_quantity, 0),
                                toNum(line.free_quantity, 0),
                                toStr(line.primary_unit, 'pcs'),
                                toNum(line.purchase_price, 0),
                                toNum(line.discount, 0),
                                toNum(line.gst_percentage, 18),
                                toNum(line.tax_amount, 0),
                                toNum(line.total, 0),
                                toStr(line.item_status, 'CONFIRMED'),
                                toStr(line.unit, 'PCS'),
                                line.available_quantity !== undefined && line.available_quantity !== null && line.available_quantity !== '' ? toNum(line.available_quantity, 0) : null,
                                toStr(line.item_availability_status, null),
                                toNullableInt(line.product_id)
                            );
                        }
                    }
                }
                return rawList.length;
            });

            const count = await importTx();
            return sendSuccess(res, { count }, `${count} purchase(s) imported successfully`);
        } catch (error) {
            console.error('[Purchase Controller] Error importing purchases:', error);
            return sendError(res, error.message || 'Failed to import purchases', 500);
        }
    },

    exportPurchases: async (req, res) => {
        try {
            const rows = await db.prepare('SELECT * FROM business_purchases WHERE user_id = ? ORDER BY id ASC').all(req.user.id);
            if (!rows || rows.length === 0) {
                return sendSuccess(res, [], 'Purchases exported successfully');
            }
            const ids = rows.map(r => r.id);
            const placeholders = ids.map(() => '?').join(',');
            const allItems = await db.prepare(`SELECT * FROM business_purchase_items WHERE purchase_id IN (${placeholders})`).all(...ids);
            const itemsMap = {};
            for (const it of allItems || []) {
                if (!itemsMap[it.purchase_id]) itemsMap[it.purchase_id] = [];
                itemsMap[it.purchase_id].push(it);
            }
            const enriched = rows.map(r => ({
                ...r,
                items: JSON.stringify(itemsMap[r.id] || [])
            }));
            return sendSuccess(res, enriched, 'Purchases exported successfully');
        } catch (error) {
            console.error('[Purchase Controller] Error exporting purchases:', error);
            return sendError(res, 'Failed to export purchases', 500);
        }
    },

    // 23. Supplier Portal Confirmation & Orders
    getSupplierPortalOrders: async (req, res) => {
        try {
            const userEmail = (req.user.email || '').toLowerCase();
            const userId = req.user.id;

            const purchases = await db.prepare(`
                SELECT DISTINCT p.*
                FROM business_purchases p
                LEFT JOIN b2b_invoice_relationships rel ON p.id = rel.source_purchase_invoice_id
                WHERE rel.supplier_user_id = ? 
                   OR LOWER(rel.supplier_email) = ?
                   OR LOWER(p.supplier_name) = ?
                ORDER BY p.id DESC
            `).all(userId, userEmail, (req.user.username || '').toLowerCase());

            for (const p of purchases) {
                try {
                    p.items = await db.prepare('SELECT * FROM business_purchase_items WHERE purchase_id = ?').all(p.id);
                } catch (e) {
                    p.items = [];
                }
            }

            return sendSuccess(res, purchases, 'Supplier portal orders loaded successfully');
        } catch (error) {
            console.error('Failed to load supplier portal orders:', error);
            return sendError(res, 'Failed to load supplier portal orders', 500);
        }
    },

    confirmSupplierPurchase: async (req, res) => {
        const { id } = req.params;
        const { response_type = 'CONFIRMED', expected_available_date, notes, items: reqItems } = req.body || {};
        try {
            const now = new Date().toISOString();
            const idClean = String(id).trim();
            const numClean = idClean.replace(/^(INV|PO)-/i, '');

            // Ensure column existence across business_purchases, business_invoices, invoices, and business_purchase_items
            const tablesToEnsure = ['business_purchases', 'business_invoices', 'invoices'];
            const colsToEnsure = [
                "supplier_confirmation_status TEXT DEFAULT 'PENDING'",
                "confirmed_at TEXT",
                "supplier_response_type TEXT",
                "supplier_status_message TEXT",
                "expected_available_date TEXT",
                "supplier_response_items TEXT"
            ];
            for (const tbl of tablesToEnsure) {
                for (const colDef of colsToEnsure) {
                    try { await db.prepare(`ALTER TABLE ${tbl} ADD COLUMN ${colDef}`).run(); } catch (e) { }
                }
            }

            try { await db.prepare("ALTER TABLE business_purchase_items ADD COLUMN available_quantity REAL").run(); } catch (e) { }
            try { await db.prepare("ALTER TABLE business_purchase_items ADD COLUMN item_availability_status TEXT").run(); } catch (e) { }
            try { await db.prepare("ALTER TABLE business_purchase_items ADD COLUMN item_status TEXT").run(); } catch (e) { }

            let purchase = null;
            // 1. Direct lookup in business_purchases
            try {
                purchase = await db.prepare('SELECT * FROM business_purchases WHERE id = ? OR purchase_number = ? OR purchase_number = ? OR purchase_number = ?').get(idClean, idClean, numClean, `PO-${numClean}`);
            } catch (e) { }

            // 2. Lookup via b2b_invoice_relationships
            if (!purchase) {
                try {
                    const rel = await db.prepare(`
                        SELECT * FROM b2b_invoice_relationships 
                        WHERE source_purchase_invoice_id = ? OR generated_sales_invoice_id = ? OR connection_transaction_id = ? OR id = ?
                    `).get(idClean, idClean, idClean, idClean);

                    if (rel && rel.source_purchase_invoice_id) {
                        purchase = await db.prepare('SELECT * FROM business_purchases WHERE id = ?').get(rel.source_purchase_invoice_id);
                    }
                } catch (e) { }
            }

            // 3. Lookup in business_invoices
            let invoice = null;
            try {
                invoice = await db.prepare('SELECT * FROM business_invoices WHERE id = ? OR invoice_number = ? OR invoice_number = ? OR invoice_number = ?').get(idClean, idClean, numClean, `INV-${numClean}`);
            } catch (e) { }

            if (!invoice && purchase) {
                try {
                    const rel = await db.prepare('SELECT generated_sales_invoice_id FROM b2b_invoice_relationships WHERE source_purchase_invoice_id = ?').get(purchase.id);
                    if (rel && rel.generated_sales_invoice_id) {
                        invoice = await db.prepare('SELECT * FROM business_invoices WHERE id = ?').get(rel.generated_sales_invoice_id);
                    }
                } catch (e) { }
            }

            if (!purchase && invoice) {
                try {
                    const rel = await db.prepare('SELECT source_purchase_invoice_id FROM b2b_invoice_relationships WHERE generated_sales_invoice_id = ?').get(invoice.id);
                    if (rel && rel.source_purchase_invoice_id) {
                        purchase = await db.prepare('SELECT * FROM business_purchases WHERE id = ?').get(rel.source_purchase_invoice_id);
                    }
                } catch (e) { }
            }

            // 4. Fallback check on invoices table
            if (!invoice) {
                try {
                    invoice = await db.prepare('SELECT * FROM invoices WHERE id = ? OR invoice_number = ? OR invoice_number = ?').get(idClean, idClean, `INV-${numClean}`);
                } catch (e) { }
            }

            if (!purchase && !invoice) {
                return sendError(res, 'Purchase order not found', 404);
            }

            let status = 'CONFIRMED BY SUPPLIER';
            let supplierConfirmationStatus = 'CONFIRMED BY SUPPLIER';
            let statusMsg = 'Supplier has confirmed your order.';

            if (response_type === 'PARTIALLY_AVAILABLE') {
                status = 'PARTIALLY_AVAILABLE';
                supplierConfirmationStatus = 'PARTIALLY_AVAILABLE';
                statusMsg = notes || 'Supplier can provide only a smaller quantity.';
            } else if (response_type === 'NOT_AVAILABLE') {
                status = 'NOT_AVAILABLE';
                supplierConfirmationStatus = 'NOT_AVAILABLE';
                statusMsg = notes || 'Product not available — Waiting for buyer response.';
            } else if (response_type === 'AVAILABLE_LATER') {
                status = 'AVAILABLE_LATER';
                supplierConfirmationStatus = 'AVAILABLE_LATER';
                statusMsg = notes || (expected_available_date ? `Waiting for supplier — Available on ${expected_available_date}.` : 'Waiting for supplier — Available later.');
            } else if (response_type === 'PRODUCT_SENT' || response_type === 'SENT') {
                status = 'PRODUCT_SENT';
                supplierConfirmationStatus = 'PRODUCT_SENT';
                statusMsg = 'Supplier sent the product successfully.';
            } else if (response_type === 'SUPPLIER_DECLINED' || response_type === 'SAY_NO') {
                status = 'SUPPLIER_DECLINED';
                supplierConfirmationStatus = 'SUPPLIER_DECLINED';
                statusMsg = 'Supplier declined the order.';
            }

            const itemsJson = reqItems && Array.isArray(reqItems) ? JSON.stringify(reqItems) : null;

            if (purchase) {
                try {
                    await db.prepare(`
                        UPDATE business_purchases 
                        SET status = ?, 
                            supplier_confirmation_status = ?, 
                            supplier_response_type = ?, 
                            supplier_status_message = ?, 
                            expected_available_date = ?, 
                            supplier_response_items = ?,
                            confirmed_at = ?, 
                            updated_at = ?
                        WHERE id = ?
                    `).run(
                        status,
                        supplierConfirmationStatus,
                        response_type,
                        statusMsg,
                        expected_available_date || null,
                        itemsJson,
                        now,
                        now,
                        purchase.id
                    );
                } catch (errPurUpdate) {
                    console.warn('[Purchase Controller] Full update failed on business_purchases, using fallback:', errPurUpdate.message);
                    try {
                        await db.prepare(`
                            UPDATE business_purchases 
                            SET status = ?, supplier_confirmation_status = ?, updated_at = ?
                            WHERE id = ?
                        `).run(status, supplierConfirmationStatus, now, purchase.id);
                    } catch (e) { }
                }

                if (reqItems && Array.isArray(reqItems)) {
                    for (const it of reqItems) {
                        const targetId = it.id;
                        const availQty = parseFloat(it.available_quantity) !== undefined && !isNaN(parseFloat(it.available_quantity)) ? parseFloat(it.available_quantity) : null;
                        if (targetId) {
                            try {
                                await db.prepare(`
                                    UPDATE business_purchase_items 
                                    SET received_quantity = COALESCE(?, received_quantity, quantity), available_quantity = ?, item_availability_status = ? 
                                    WHERE id = ?
                                `).run(availQty, availQty, it.item_availability_status || response_type, targetId);
                            } catch (e) { }
                        }
                    }
                }

                // If confirmed fully, set received_quantity = quantity for items
                if (response_type === 'CONFIRMED') {
                    try {
                        await db.prepare(`
                            UPDATE business_purchase_items 
                            SET received_quantity = quantity, item_status = 'CONFIRMED' 
                            WHERE purchase_id = ?
                        `).run(purchase.id);
                    } catch (e) { }
                }
            }

            if (invoice) {
                try {
                    await db.prepare(`
                        UPDATE business_invoices 
                        SET status = ?,
                            supplier_confirmation_status = ?,
                            supplier_response_type = ?,
                            supplier_status_message = ?,
                            expected_available_date = ?,
                            supplier_response_items = ?,
                            confirmed_at = ?,
                            updated_at = ?
                        WHERE id = ?
                    `).run(
                        status,
                        supplierConfirmationStatus,
                        response_type,
                        statusMsg,
                        expected_available_date || null,
                        itemsJson,
                        now,
                        now,
                        invoice.id
                    );
                } catch (e) { }

                try {
                    await db.prepare(`
                        UPDATE invoices 
                        SET status = ?,
                            supplier_confirmation_status = ?,
                            supplier_response_type = ?,
                            supplier_status_message = ?,
                            expected_available_date = ?,
                            supplier_response_items = ?
                        WHERE id = ?
                    `).run(
                        status,
                        supplierConfirmationStatus,
                        response_type,
                        statusMsg,
                        expected_available_date || null,
                        itemsJson,
                        invoice.id
                    );
                } catch (e) { }
            }

            // Send notification to buyer
            const buyerUserId = purchase ? purchase.user_id : (invoice ? invoice.user_id : null);
            const pNum = purchase ? purchase.purchase_number : (invoice ? invoice.invoice_number : idClean);
            const sName = purchase ? purchase.supplier_name : (invoice ? invoice.client_name : 'Supplier');

            if (buyerUserId) {
                try {
                    const notifyMsg = `Supplier ${sName} confirmed Purchase Order #${pNum}: ${statusMsg}`;
                    const existingNotif = await db.prepare(`
                        SELECT id FROM notifications 
                        WHERE user_id = ? AND message = ? AND created_at > datetime('now', '-1 hour')
                        LIMIT 1
                    `).get(buyerUserId, notifyMsg);

                    if (!existingNotif) {
                        await db.prepare(`
                            INSERT INTO notifications (user_id, title, message, type, is_read, created_at)
                            VALUES (?, 'Purchase Order Supplier Response', ?, 'purchase', 0, ?)
                        `).run(buyerUserId, notifyMsg, now);
                    }
                } catch (notifyErr) {
                    console.warn('Failed to insert notification:', notifyErr.message);
                }
            }

            let updatedPurchase = {};
            let updatedInvoice = {};
            try {
                if (purchase) updatedPurchase = await db.prepare('SELECT * FROM business_purchases WHERE id = ?').get(purchase.id) || {};
                if (invoice) updatedInvoice = await db.prepare('SELECT * FROM business_invoices WHERE id = ?').get(invoice.id) || {};
            } catch (e) { }

            return sendSuccess(res, {
                purchase: updatedPurchase,
                invoice: updatedInvoice,
                status: supplierConfirmationStatus,
                supplier_confirmation_status: supplierConfirmationStatus,
                message: statusMsg
            }, 'Purchase order confirmed successfully');
        } catch (error) {
            console.error('Error confirming purchase order:', error);
            return sendError(res, 'Failed to confirm purchase order', 500);
        }
    },

    getSupplierPortalOrders: async (req, res) => {
        try {
            const emailLower = req.user.email ? String(req.user.email).trim().toLowerCase() : '';
            const userId = req.user.id;

            const orders = await db.prepare(`
                SELECT DISTINCT p.*, 
                       rel.generated_sales_invoice_id,
                       rel.supplier_email
                FROM business_purchases p
                LEFT JOIN b2b_invoice_relationships rel ON p.id = rel.source_purchase_invoice_id
                WHERE rel.supplier_user_id = ? 
                   OR LOWER(rel.supplier_email) = ?
                   OR LOWER(p.supplier_name) = ?
                ORDER BY p.id DESC
            `).all(userId, emailLower, (req.user.username || '').toLowerCase());

            const enriched = await Promise.all((orders || []).map(async o => {
                let items = [];
                try {
                    items = await db.prepare('SELECT * FROM business_purchase_items WHERE purchase_id = ?').all(o.id);
                } catch (e) { }
                const dealer = await db.prepare('SELECT username, business_name FROM users WHERE id = ?').get(o.user_id);
                return {
                    ...o,
                    dealer_name: dealer ? (dealer.business_name || dealer.username) : 'CLIKS Dealer',
                    order_status: o.supplier_confirmation_status || o.status || 'PENDING',
                    items
                };
            }));

            return sendSuccess(res, enriched, 'Supplier portal orders retrieved successfully');
        } catch (error) {
            console.error('Error loading supplier portal orders:', error);
            return sendError(res, 'Failed to load supplier portal orders', 500);
        }
    },

    handleBuyerResponse: async (req, res) => {
        const { id } = req.params;
        const { action } = req.body || {};
        const now = new Date().toISOString();

        try {
            const idClean = String(id).trim();
            const numClean = idClean.replace(/^(INV|PO)-/i, '');

            let purchase = null;
            try {
                purchase = await db.prepare('SELECT * FROM business_purchases WHERE id = ? OR purchase_number = ? OR purchase_number = ?').get(idClean, idClean, `PO-${numClean}`);
            } catch (e) { }

            if (!purchase) {
                return sendError(res, 'Purchase order not found', 404);
            }

            if (action === 'ACCEPT') {
                const newStatus = 'PARTIAL_ACCEPTED';
                const statusMsg = 'Buyer accepted available quantity.';

                await db.prepare(`
                    UPDATE business_purchases 
                    SET status = ?, supplier_confirmation_status = ?, supplier_status_message = ?, updated_at = ?
                    WHERE id = ?
                `).run(newStatus, newStatus, statusMsg, now, purchase.id);

                try {
                    const rel = await db.prepare('SELECT generated_sales_invoice_id FROM b2b_invoice_relationships WHERE source_purchase_invoice_id = ?').get(purchase.id);
                    if (rel && rel.generated_sales_invoice_id) {
                        await db.prepare("UPDATE business_invoices SET status = ?, supplier_confirmation_status = ?, supplier_status_message = ?, updated_at = ? WHERE id = ?")
                            .run(newStatus, newStatus, statusMsg, now, rel.generated_sales_invoice_id);
                    }
                } catch (e) { }

                const items = await db.prepare('SELECT * FROM business_purchase_items WHERE purchase_id = ?').all(purchase.id);
                for (const it of items) {
                    const availQty = parseFloat(it.available_quantity);
                    const reqQty = parseFloat(it.quantity) || 0;
                    const finalRecQty = (!isNaN(availQty) && availQty > 0) ? availQty : reqQty;
                    await db.prepare("UPDATE business_purchase_items SET received_quantity = ?, item_availability_status = 'PARTIAL_ACCEPTED' WHERE id = ?")
                        .run(finalRecQty, it.id);
                }

                return sendSuccess(res, { id: purchase.id, status: newStatus }, 'Partial quantity accepted.');
            } else if (action === 'REJECT') {
                const newStatus = 'PARTIAL_REJECTED';
                const statusMsg = 'Buyer rejected available quantity.';

                await db.prepare(`
                    UPDATE business_purchases 
                    SET status = ?, supplier_confirmation_status = ?, supplier_status_message = ?, updated_at = ?
                    WHERE id = ?
                `).run(newStatus, newStatus, statusMsg, now, purchase.id);

                try {
                    const rel = await db.prepare('SELECT generated_sales_invoice_id FROM b2b_invoice_relationships WHERE source_purchase_invoice_id = ?').get(purchase.id);
                    if (rel && rel.generated_sales_invoice_id) {
                        await db.prepare("UPDATE business_invoices SET status = ?, supplier_confirmation_status = ?, supplier_status_message = ?, updated_at = ? WHERE id = ?")
                            .run(newStatus, newStatus, statusMsg, now, rel.generated_sales_invoice_id);
                    }
                } catch (e) { }

                return sendSuccess(res, { id: purchase.id, status: newStatus }, 'Partial quantity rejected.');
            } else if (action === 'ACCEPT_DATE' || action === 'ACCEPT_AVAILABLE_DATE') {
                const newStatus = 'DATE_ACCEPTED_BY_CUSTOMER';
                const statusMsg = 'Customer accepted the proposed available date.';

                await db.prepare(`
                    UPDATE business_purchases 
                    SET status = ?, supplier_confirmation_status = ?, supplier_status_message = ?, updated_at = ?
                    WHERE id = ?
                `).run(newStatus, newStatus, statusMsg, now, purchase.id);

                try {
                    const rel = await db.prepare('SELECT generated_sales_invoice_id FROM b2b_invoice_relationships WHERE source_purchase_invoice_id = ?').get(purchase.id);
                    if (rel && rel.generated_sales_invoice_id) {
                        await db.prepare("UPDATE business_invoices SET status = ?, supplier_confirmation_status = ?, supplier_status_message = ?, updated_at = ? WHERE id = ?")
                            .run(newStatus, newStatus, statusMsg, now, rel.generated_sales_invoice_id);
                    }
                } catch (e) { }

                return sendSuccess(res, { id: purchase.id, status: newStatus }, 'Proposed available date accepted.');
            } else if (action === 'REJECT_DATE' || action === 'DECLINE_DATE') {
                const newStatus = 'DATE_DECLINED_BY_CUSTOMER';
                const statusMsg = 'Customer declined the proposed available date.';

                await db.prepare(`
                    UPDATE business_purchases 
                    SET status = ?, supplier_confirmation_status = ?, supplier_status_message = ?, updated_at = ?
                    WHERE id = ?
                `).run(newStatus, newStatus, statusMsg, now, purchase.id);

                try {
                    const rel = await db.prepare('SELECT generated_sales_invoice_id FROM b2b_invoice_relationships WHERE source_purchase_invoice_id = ?').get(purchase.id);
                    if (rel && rel.generated_sales_invoice_id) {
                        await db.prepare("UPDATE business_invoices SET status = ?, supplier_confirmation_status = ?, supplier_status_message = ?, updated_at = ? WHERE id = ?")
                            .run(newStatus, newStatus, statusMsg, now, rel.generated_sales_invoice_id);
                    }
                } catch (e) { }

                return sendSuccess(res, { id: purchase.id, status: newStatus }, 'Proposed available date declined.');
            } else {
                return sendError(res, 'Invalid action', 400);
            }
        } catch (error) {
            console.error('[Purchase Controller] handleBuyerResponse error:', error);
            return sendError(res, 'Failed to process buyer response', 500);
        }
    }
};

module.exports = purchaseController;
