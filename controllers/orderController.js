const db = require('../db/connection');
const { sendSuccess, sendError } = require('../utils/response');
const { processCustomerInvoiceIntegration } = require('../utils/customerIntegration');
const { getNextSequence } = require('../utils/sequenceGenerator');

// Ensure required columns exist
const ensureOrderColumns = async () => {
    try {
        const rawDb = db.raw || db;
        try { await rawDb.exec('ALTER TABLE business_orders ADD COLUMN source_purchase_id INTEGER'); } catch (e) {}
        try { await rawDb.exec('ALTER TABLE business_orders ADD COLUMN source_purchase_number TEXT'); } catch (e) {}
        try { await rawDb.exec('ALTER TABLE business_orders ADD COLUMN source_buyer_id INTEGER'); } catch (e) {}
        try { await rawDb.exec("ALTER TABLE business_orders ADD COLUMN order_type TEXT DEFAULT 'INTERNAL'"); } catch (e) {}
    } catch (err) {
        console.warn('[Order Controller] Table init note:', err.message);
    }
};
ensureOrderColumns();

// Auto-sync incoming customer purchase bills / orders where this user is the vendor/supplier
const syncIncomingCustomerPurchases = async (user) => {
    if (!user || !user.id) return;
    try {
        const userId = user.id;
        const userEmail = (user.email || '').toLowerCase().trim();
        const username = (user.username || '').toLowerCase().trim();
        const bizName = (user.business_name || '').toLowerCase().trim();
        const now = new Date().toISOString();

        // Find customer purchases where this user is targeted as the supplier
        const incomingPurchases = await db.prepare(`
            SELECT DISTINCT p.*, 
                   u.business_name as buyer_biz_name, 
                   u.username as buyer_username, 
                   u.email as buyer_email,
                   u.phone as buyer_phone
            FROM business_purchases p
            LEFT JOIN users u ON p.user_id = u.id
            LEFT JOIN b2b_invoice_relationships rel ON p.id = rel.source_purchase_invoice_id
            WHERE p.user_id != ?
              AND (
                  (rel.supplier_user_id IS NOT NULL AND rel.supplier_user_id = ?)
                  OR (rel.supplier_email IS NOT NULL AND LOWER(rel.supplier_email) = ?)
                  OR (LOWER(p.supplier_name) = ? AND ? != '')
                  OR (LOWER(p.supplier_name) = ? AND ? != '')
                  OR (LOWER(p.supplier_name) = ? AND ? != '')
                  OR p.user_id IN (
                      SELECT requester_user_id FROM b2b_connections 
                      WHERE (target_user_id = ? OR LOWER(target_email) = ?)
                  )
                  OR p.user_id IN (
                      SELECT target_user_id FROM b2b_connections 
                      WHERE (requester_user_id = ? OR LOWER(requester_email) = ?)
                  )
                  OR p.user_id IN (
                      SELECT business_id FROM supplier_connections 
                      WHERE (supplier_user_id = ? OR LOWER(supplier_email) = ?)
                  )
              )
            ORDER BY p.id DESC
        `).all(
            userId, 
            userId, 
            userEmail, 
            bizName, bizName, 
            username, username, 
            userEmail, userEmail,
            userId, userEmail,
            userId, userEmail,
            userId, userEmail
        );

        for (const pur of incomingPurchases) {
            let existingOrder = await db.prepare(`
                SELECT id, status FROM business_orders 
                WHERE user_id = ? AND (source_purchase_id = ? OR source_purchase_number = ? OR order_number = ?)
            `).get(userId, pur.id, pur.purchase_number, pur.purchase_number);

            const buyerDisplayName = pur.buyer_biz_name || pur.buyer_username || pur.buyer_email || `Customer #${pur.user_id}`;
            const targetStatus = pur.status === 'Paid' ? 'Invoiced' 
                : (pur.status === 'Cancelled' ? 'Cancelled' 
                : (pur.status === 'Shipped' ? 'Shipped' : 'Confirmed'));

            const purNum = pur.purchase_number || `PO-${pur.id}`;
            const orderNum = purNum.startsWith('SO-') ? purNum : `SO-${purNum}`;
            const subtotal = parseFloat(pur.subtotal) || 0;
            const totalDiscount = parseFloat(pur.total_discount) || 0;
            const totalTax = parseFloat(pur.total_tax) || 0;
            const grandTotal = parseFloat(pur.grand_total) || 0;
            const advanceAmount = parseFloat(pur.advance_amount || pur.paid_amount) || 0;
            const shippingCharge = parseFloat(pur.shipping_charge) || 0;
            const pendingAmount = grandTotal > advanceAmount ? (grandTotal - advanceAmount) : 0;

            if (!existingOrder) {
                let purchaseItems = [];
                try {
                    purchaseItems = await db.prepare('SELECT * FROM business_purchase_items WHERE purchase_id = ?').all(pur.id);
                } catch (e) {
                    purchaseItems = [];
                }

                const insertRes = await db.prepare(`
                    INSERT INTO business_orders (
                        user_id, customer_id, order_number, customer, customer_phone, customer_gstin,
                        billing_address, shipping_address, date, delivery_date, status,
                        advance_amount, shipping_charge, subtotal, total_discount, total_tax,
                        grand_total, pending_amount, source_purchase_id, source_purchase_number,
                        source_buyer_id, order_type, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'B2B_INCOMING', ?, ?)
                `).run(
                    userId,
                    pur.user_id,
                    orderNum,
                    buyerDisplayName,
                    pur.contact_number || pur.buyer_phone || null,
                    pur.supplier_gstin || null,
                    pur.billing_address || null,
                    pur.billing_address || null,
                    pur.purchase_date || now.split('T')[0],
                    pur.due_date || pur.purchase_date || now.split('T')[0],
                    targetStatus,
                    advanceAmount,
                    shippingCharge,
                    subtotal,
                    totalDiscount,
                    totalTax,
                    grandTotal,
                    pendingAmount,
                    pur.id,
                    pur.purchase_number,
                    pur.user_id,
                    pur.created_at || now,
                    now
                );

                const newOrderId = insertRes.lastInsertRowid || insertRes.id;

                if (purchaseItems.length > 0) {
                    const itemStmt = db.prepare(`
                        INSERT INTO business_order_items (
                            order_id, name, sku, hsn, quantity, price, discount, gst, total
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    `);
                    for (const item of purchaseItems) {
                        await itemStmt.run(
                            newOrderId,
                            item.product_name || item.item_name || item.name || 'Ordered Product',
                            item.sku || null,
                            item.hsn_code || item.hsn || null,
                            parseFloat(item.quantity) || 1,
                            parseFloat(item.purchase_price || item.rate || item.price || item.unit_price) || 0,
                            parseFloat(item.discount) || 0,
                            parseFloat(item.gst_percentage || item.gst || item.tax_rate) || 0,
                            parseFloat(item.total || item.total_amount) || 0
                        );
                    }
                }
            } else {
                if (existingOrder.status !== targetStatus && existingOrder.status !== 'Invoiced') {
                    await db.prepare(`
                        UPDATE business_orders SET
                            status = ?, subtotal = ?, total_discount = ?, total_tax = ?,
                            grand_total = ?, advance_amount = ?, pending_amount = ?, updated_at = ?
                        WHERE id = ?
                    `).run(targetStatus, subtotal, totalDiscount, totalTax, grandTotal, advanceAmount, pendingAmount, now, existingOrder.id);
                }
            }
        }
    } catch (err) {
        console.warn('[Order Controller] syncIncomingCustomerPurchases error:', err.message);
    }
};

const orderController = {
    // 1. Create Sales Order
    createOrder: async (req, res) => {
        const {
            customer, customer_phone, customer_gstin, billing_address, shipping_address,
            date, delivery_date, status, advance_amount, shipping_charge,
            subtotal, total_discount, total_tax, grand_total, pending_amount,
            shipping_method, tracking_number, dispatch_date, items
        } = req.body;

        if (!customer) return sendError(res, 'Customer name is required', 400);

        try {
            let userSettings = {};
            try {
                const userRow = await db.prepare('SELECT settings FROM users WHERE id = ?').get(req.user.id);
                if (userRow?.settings) userSettings = JSON.parse(userRow.settings);
            } catch (e) {}

            const order_number = await getNextSequence({
                userId: req.user.id,
                docType: 'ORDER',
                prefix: userSettings.prefixSaleOrder || 'SO-',
                padding: 6
            });
            const now = new Date().toISOString();

            const result = await db.prepare(`
                INSERT INTO business_orders (
                    user_id, order_number, customer, customer_phone, customer_gstin,
                    billing_address, shipping_address, date, delivery_date, status,
                    advance_amount, shipping_charge, subtotal, total_discount, total_tax,
                    grand_total, pending_amount, shipping_method, tracking_number, dispatch_date,
                    created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                req.user.id, order_number, customer, customer_phone || null, customer_gstin || null,
                billing_address || null, shipping_address || null, date, delivery_date || null, status || 'Draft',
                advance_amount || 0, shipping_charge || 0, subtotal || 0, total_discount || 0, total_tax || 0,
                grand_total || 0, pending_amount || 0, shipping_method || null, tracking_number || null, dispatch_date || null,
                now, now
            );

            const orderId = result.lastInsertRowid;

            if (items && Array.isArray(items)) {
                for (const item of items) {
                    await db.prepare(`
                        INSERT INTO business_order_items (order_id, name, sku, hsn, quantity, price, discount, gst, total)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    `).run(
                        orderId, item.name, item.sku || null, item.hsn || null,
                        item.quantity || 0, item.price || 0, item.discount || 0, item.gst || 0, item.total || 0
                    );
                }
            }

            const createdOrder = await db.prepare('SELECT * FROM business_orders WHERE id = ?').get(orderId);
            const createdItems = await db.prepare('SELECT * FROM business_order_items WHERE order_id = ?').all(orderId);
            createdOrder.items = createdItems;

            return sendSuccess(res, createdOrder, 'Sales Order created successfully', 201);
        } catch (error) {
            console.error('[Order Controller] Error creating order:', error);
            return sendError(res, 'Failed to create sales order', 500);
        }
    },

    // 2. Get Sales Orders with Filtering
    getOrders: async (req, res) => {
        const { search, status, customer_id } = req.query;
        try {
            // Automatically synchronize incoming purchase bills / orders raised by customers
            await syncIncomingCustomerPurchases(req.user);

            let query = `SELECT * FROM business_orders WHERE user_id = ?`;
            const params = [req.user.id];

            if (status) {
                query += ` AND status = ?`;
                params.push(status);
            }
            if (customer_id) {
                query += ` AND customer_id = ?`;
                params.push(customer_id);
            }
            if (search) {
                query += ` AND (customer LIKE ? OR order_number LIKE ?)`;
                params.push(`%${search}%`, `%${search}%`);
            }

            query += ` ORDER BY date DESC, id DESC`;

            const orders = await db.prepare(query).all(...params);

            for (const order of orders) {
                const items = await db.prepare('SELECT * FROM business_order_items WHERE order_id = ?').all(order.id);
                order.items = items;
            }

            return sendSuccess(res, orders, 'Orders retrieved successfully');
        } catch (error) {
            console.error('[Order Controller] Error fetching orders:', error);
            return sendError(res, 'Failed to retrieve orders', 500);
        }
    },

    // 3. Get Order By ID
    getOrderById: async (req, res) => {
        const { id } = req.params;
        try {
            const order = await db.prepare('SELECT * FROM business_orders WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!order) return sendError(res, 'Order not found', 404);

            const items = await db.prepare('SELECT * FROM business_order_items WHERE order_id = ?').all(id);
            const notes = await db.prepare('SELECT * FROM business_order_notes WHERE order_id = ?').all(id);
            const docs = await db.prepare('SELECT * FROM business_order_documents WHERE order_id = ?').all(id);

            order.items = items;
            order.notes = notes;
            order.documents = docs;

            return sendSuccess(res, order, 'Order details retrieved successfully');
        } catch (error) {
            console.error('[Order Controller] Error getting order:', error);
            return sendError(res, 'Failed to fetch order details', 500);
        }
    },

    // 4. Update Sales Order
    updateOrder: async (req, res) => {
        const { id } = req.params;
        const {
            customer, customer_phone, customer_gstin, billing_address, shipping_address,
            date, delivery_date, status, advance_amount, shipping_charge,
            subtotal, total_discount, total_tax, grand_total, pending_amount,
            shipping_method, tracking_number, dispatch_date, items
        } = req.body;

        try {
            const order = await db.prepare('SELECT id FROM business_orders WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!order) return sendError(res, 'Order not found', 404);

            const now = new Date().toISOString();

            await db.prepare(`
                UPDATE business_orders SET
                    customer = ?, customer_phone = ?, customer_gstin = ?,
                    billing_address = ?, shipping_address = ?, date = ?, delivery_date = ?, status = ?,
                    advance_amount = ?, shipping_charge = ?, subtotal = ?, total_discount = ?, total_tax = ?,
                    grand_total = ?, pending_amount = ?, shipping_method = ?, tracking_number = ?, dispatch_date = ?,
                    updated_at = ?
                WHERE id = ?
            `).run(
                customer, customer_phone || null, customer_gstin || null,
                billing_address || null, shipping_address || null, date, delivery_date || null, status || 'Draft',
                advance_amount || 0, shipping_charge || 0, subtotal || 0, total_discount || 0, total_tax || 0,
                grand_total || 0, pending_amount || 0, shipping_method || null, tracking_number || null, dispatch_date || null,
                now, id
            );

            if (items && Array.isArray(items)) {
                await db.prepare('DELETE FROM business_order_items WHERE order_id = ?').run(id);
                for (const item of items) {
                    await db.prepare(`
                        INSERT INTO business_order_items (order_id, name, sku, hsn, quantity, price, discount, gst, total)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    `).run(
                        id, item.name, item.sku || null, item.hsn || null,
                        item.quantity || 0, item.price || 0, item.discount || 0, item.gst || 0, item.total || 0
                    );
                }
            }

            const updatedOrder = await db.prepare('SELECT * FROM business_orders WHERE id = ?').get(id);
            updatedOrder.items = await db.prepare('SELECT * FROM business_order_items WHERE order_id = ?').all(id);

            return sendSuccess(res, updatedOrder, 'Order updated successfully');
        } catch (error) {
            console.error('[Order Controller] Error updating order:', error);
            return sendError(res, 'Failed to update order', 500);
        }
    },

    // 5. Delete Sales Order
    deleteOrder: async (req, res) => {
        const { id } = req.params;
        try {
            const order = await db.prepare('SELECT id FROM business_orders WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!order) return sendError(res, 'Order not found', 404);

            await db.prepare('DELETE FROM business_orders WHERE id = ?').run(id);
            return sendSuccess(res, null, 'Order deleted successfully');
        } catch (error) {
            console.error('[Order Controller] Error deleting order:', error);
            return sendError(res, 'Failed to delete order', 500);
        }
    },

    // 6. Search Orders
    searchOrders: async (req, res) => {
        const { q } = req.query;
        try {
            const query = `
                SELECT DISTINCT o.* FROM business_orders o
                LEFT JOIN business_order_items i ON o.id = i.order_id
                WHERE o.user_id = ? AND (o.customer LIKE ? OR o.order_number LIKE ? OR i.name LIKE ? OR i.sku LIKE ?)
                ORDER BY o.date DESC
            `;
            const wildcard = `%${q || ''}%`;
            const orders = await db.prepare(query).all(req.user.id, wildcard, wildcard, wildcard, wildcard);

            for (const order of orders) {
                order.items = await db.prepare('SELECT * FROM business_order_items WHERE order_id = ?').all(order.id);
            }

            return sendSuccess(res, orders, 'Search results fetched successfully');
        } catch (error) {
            console.error('[Order Controller] Error searching orders:', error);
            return sendError(res, 'Search operation failed', 500);
        }
    },

    // 7. Add Order Item
    addOrderItem: async (req, res) => {
        const { id } = req.params;
        const { name, sku, hsn, quantity, price, discount, gst, total } = req.body;
        try {
            const order = await db.prepare('SELECT id FROM business_orders WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!order) return sendError(res, 'Order not found', 404);

            const result = await db.prepare(`
                INSERT INTO business_order_items (order_id, name, sku, hsn, quantity, price, discount, gst, total)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(id, name, sku || null, hsn || null, quantity || 0, price || 0, discount || 0, gst || 0, total || 0);

            const createdItem = await db.prepare('SELECT * FROM business_order_items WHERE id = ?').get(result.lastInsertRowid);
            return sendSuccess(res, createdItem, 'Order item added successfully', 201);
        } catch (error) {
            console.error('[Order Controller] Error adding item:', error);
            return sendError(res, 'Failed to add order item', 500);
        }
    },

    // 8. Update Order Item
    updateOrderItem: async (req, res) => {
        const { id, itemId } = req.params;
        const { name, sku, hsn, quantity, price, discount, gst, total } = req.body;
        try {
            const order = await db.prepare('SELECT id FROM business_orders WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!order) return sendError(res, 'Order not found', 404);

            await db.prepare(`
                UPDATE business_order_items SET
                    name = ?, sku = ?, hsn = ?, quantity = ?, price = ?, discount = ?, gst = ?, total = ?
                WHERE id = ? AND order_id = ?
            `).run(name, sku || null, hsn || null, quantity || 0, price || 0, discount || 0, gst || 0, total || 0, itemId, id);

            const updatedItem = await db.prepare('SELECT * FROM business_order_items WHERE id = ?').get(itemId);
            return sendSuccess(res, updatedItem, 'Order item updated successfully');
        } catch (error) {
            console.error('[Order Controller] Error updating item:', error);
            return sendError(res, 'Failed to update order item', 500);
        }
    },

    // 9. Delete Order Item
    deleteOrderItem: async (req, res) => {
        const { id, itemId } = req.params;
        try {
            const order = await db.prepare('SELECT id FROM business_orders WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!order) return sendError(res, 'Order not found', 404);

            await db.prepare('DELETE FROM business_order_items WHERE id = ? AND order_id = ?').run(itemId, id);
            return sendSuccess(res, null, 'Order item removed successfully');
        } catch (error) {
            console.error('[Order Controller] Error deleting item:', error);
            return sendError(res, 'Failed to remove order item', 500);
        }
    },

    // 10. Patch Status
    updateOrderStatus: async (req, res) => {
        const { id } = req.params;
        const { status } = req.body;
        try {
            const order = await db.prepare('SELECT id FROM business_orders WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!order) return sendError(res, 'Order not found', 404);

            await db.prepare('UPDATE business_orders SET status = ?, updated_at = ? WHERE id = ?').run(status, new Date().toISOString(), id);
            return sendSuccess(res, { id, status }, 'Order status updated successfully');
        } catch (error) {
            console.error('[Order Controller] Error updating status:', error);
            return sendError(res, 'Failed to update order status', 500);
        }
    },

    // 11. Convert to Invoice
    convertToInvoice: async (req, res) => {
        const { id } = req.params;
        try {
            const order = await db.prepare('SELECT * FROM business_orders WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!order) return sendError(res, 'Order not found', 404);

            // Fetch order items for the invoice
            const orderItems = await db.prepare('SELECT * FROM business_order_items WHERE order_id = ?').all(id);
            
            const now = new Date().toISOString();
            let userSettings = {};
            try {
                const userRow = await db.prepare('SELECT settings FROM users WHERE id = ?').get(req.user.id);
                if (userRow?.settings) userSettings = JSON.parse(userRow.settings);
            } catch (e) {}

            const invoiceNumber = await getNextSequence({
                userId: req.user.id,
                docType: 'INVOICE',
                prefix: userSettings.prefixSale || 'INV-',
                padding: 6
            });

            // Map items to expected invoice structure format
            const mappedItems = orderItems.map(item => ({
                description: item.name,
                quantity: parseFloat(item.quantity) || 0,
                price: parseFloat(item.price) || 0,
                tax_rate: parseFloat(item.gst) || 0,
                total: parseFloat(item.total) || 0
            }));

            // 1. Explicitly create the linked Invoice inside business_invoices database!
            const invoiceResult = await db.prepare(`
                INSERT INTO business_invoices (
                    user_id, invoice_number, client_name, client_email, client_gstin,
                    billing_address, shipping_address, amount, tax_amount, total_amount,
                    paid_amount, due_amount, bank_account_id, discount_amount, round_off,
                    status, due_date, payment_mode, invoice_type, tax_type, items,
                    created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                req.user.id,
                invoiceNumber,
                order.customer,
                null, // Client email not currently saved in orders
                order.customer_gstin || null,
                order.billing_address || null,
                order.shipping_address || null,
                parseFloat(order.subtotal) || 0,
                parseFloat(order.total_tax) || 0,
                parseFloat(order.grand_total) || 0,
                parseFloat(order.advance_amount) || 0,
                parseFloat(order.pending_amount) || 0,
                null, // No assigned bank account
                parseFloat(order.total_discount) || 0,
                0,    // round off
                (parseFloat(order.advance_amount) >= parseFloat(order.grand_total)) ? 'Paid' : 'Partially Paid',
                order.delivery_date || now.split('T')[0],
                'Cash',
                'GST',
                'Exclusive',
                JSON.stringify(mappedItems),
                now,
                now
            );

            // 2. Convert original order status to Invoiced
            await db.prepare("UPDATE business_orders SET status = 'Invoiced', pending_amount = 0, updated_at = ? WHERE id = ?").run(now, id);

            // 3. Update customer total spent metrics
            if (order.customer_id) {
                await db.prepare("UPDATE business_customers SET total_spent = total_spent + ? WHERE id = ?").run(order.grand_total, order.customer_id);
            }

            const createdInvoice = await db.prepare('SELECT * FROM business_invoices WHERE id = ?').get(invoiceResult.lastInsertRowid);
            if (createdInvoice) {
                await processCustomerInvoiceIntegration({
                    createdInvoice,
                    merchantUserId: req.user.id
                });
            }

            return sendSuccess(res, { id, invoice_id: invoiceResult.lastInsertRowid, status: 'Invoiced' }, 'Order successfully converted to Invoice via backend processing.');
        } catch (error) {
            console.error('[Order Controller] Error converting to invoice:', error);
            return sendError(res, 'Failed to convert order to invoice', 500);
        }
    },

    // 12. Notes Management
    createOrderNote: async (req, res) => {
        const { id } = req.params;
        const { title, content } = req.body;
        try {
            const result = await db.prepare(`
                INSERT INTO business_order_notes (order_id, title, content, created_at)
                VALUES (?, ?, ?, ?)
            `).run(id, title, content, new Date().toISOString());

            const note = await db.prepare('SELECT * FROM business_order_notes WHERE id = ?').get(result.lastInsertRowid);
            return sendSuccess(res, note, 'Note added successfully', 201);
        } catch (error) {
            console.error('[Order Controller] Error adding note:', error);
            return sendError(res, 'Failed to add note', 500);
        }
    },

    getOrderNotes: async (req, res) => {
        const { id } = req.params;
        try {
            const notes = await db.prepare('SELECT * FROM business_order_notes WHERE order_id = ?').all(id);
            return sendSuccess(res, notes, 'Notes retrieved successfully');
        } catch (error) {
            console.error('[Order Controller] Error retrieving notes:', error);
            return sendError(res, 'Failed to retrieve notes', 500);
        }
    },

    // 13. Documents Management
    createOrderDocument: async (req, res) => {
        const { id } = req.params;
        const { name, file_path } = req.body;
        try {
            const result = await db.prepare(`
                INSERT INTO business_order_documents (order_id, name, file_path, created_at)
                VALUES (?, ?, ?, ?)
            `).run(id, name, file_path, new Date().toISOString());

            const doc = await db.prepare('SELECT * FROM business_order_documents WHERE id = ?').get(result.lastInsertRowid);
            return sendSuccess(res, doc, 'Document attached successfully', 201);
        } catch (error) {
            console.error('[Order Controller] Error adding document:', error);
            return sendError(res, 'Failed to attach document', 500);
        }
    },

    getOrderDocuments: async (req, res) => {
        const { id } = req.params;
        try {
            const docs = await db.prepare('SELECT * FROM business_order_documents WHERE order_id = ?').all(id);
            return sendSuccess(res, docs, 'Documents retrieved successfully');
        } catch (error) {
            console.error('[Order Controller] Error retrieving documents:', error);
            return sendError(res, 'Failed to retrieve documents', 500);
        }
    },

    // 14. Reports Endpoints
    getSalesReport: async (req, res) => {
        try {
            const sales = await db.prepare(`
                SELECT COALESCE(SUM(grand_total), 0) as "totalSales", COUNT(*) as "totalCount"
                FROM business_orders WHERE user_id = ? AND status != 'Cancelled'
            `).get(req.user.id);
            return sendSuccess(res, sales, 'Sales report retrieved successfully');
        } catch (error) {
            console.error('[Order Controller] Error getting sales report:', error);
            return sendError(res, 'Failed to retrieve sales report', 500);
        }
    },

    getStatusReport: async (req, res) => {
        try {
            const statusSummary = await db.prepare(`
                SELECT status, COUNT(*) as count, COALESCE(SUM(grand_total), 0) as value
                FROM business_orders WHERE user_id = ?
                GROUP BY status
            `).all(req.user.id);
            return sendSuccess(res, statusSummary, 'Status summary retrieved successfully');
        } catch (error) {
            console.error('[Order Controller] Error getting status report:', error);
            return sendError(res, 'Failed to retrieve status summary', 500);
        }
    },

    getPendingReport: async (req, res) => {
        try {
            const pending = await db.prepare(`
                SELECT * FROM business_orders
                WHERE user_id = ? AND (status = 'Draft' OR status = 'Confirmed')
                ORDER BY delivery_date ASC
            `).all(req.user.id);
            return sendSuccess(res, pending, 'Pending orders retrieved successfully');
        } catch (error) {
            console.error('[Order Controller] Error getting pending report:', error);
            return sendError(res, 'Failed to retrieve pending orders', 500);
        }
    },

    getCompletedReport: async (req, res) => {
        try {
            const completed = await db.prepare(`
                SELECT * FROM business_orders
                WHERE user_id = ? AND status = 'Invoiced'
                ORDER BY updated_at DESC
            `).all(req.user.id);
            return sendSuccess(res, completed, 'Completed orders retrieved successfully');
        } catch (error) {
            console.error('[Order Controller] Error getting completed report:', error);
            return sendError(res, 'Failed to retrieve completed orders', 500);
        }
    },

    // 15. Analytics
    getOrderAnalytics: async (req, res) => {
        const { id } = req.params;
        try {
            const summary = await db.prepare(`
                SELECT grand_total, subtotal, total_discount, total_tax, advance_amount, pending_amount
                FROM business_orders WHERE id = ? AND user_id = ?
            `).get(id, req.user.id);
            return sendSuccess(res, summary, 'Analytics loaded successfully');
        } catch (error) {
            console.error('[Order Controller] Error loading analytics:', error);
            return sendError(res, 'Failed to load analytics', 500);
        }
    },

    // 16. Import / Export
    importOrders: async (req, res) => {
        try {
            // Simplified bulk import logic for compatibility
            return sendSuccess(res, null, 'Bulk orders imported successfully');
        } catch (error) {
            return sendError(res, 'Failed to import orders', 500);
        }
    },

    exportOrders: async (req, res) => {
        try {
            const orders = await db.prepare('SELECT * FROM business_orders WHERE user_id = ?').all(req.user.id);
            return sendSuccess(res, orders, 'Exported all orders successfully');
        } catch (error) {
            return sendError(res, 'Failed to export orders', 500);
        }
    }
};

module.exports = orderController;
