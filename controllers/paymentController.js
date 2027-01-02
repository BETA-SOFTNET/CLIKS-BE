const db = require('../db/connection');
const { sendSuccess, sendError } = require('../utils/response');

const initColumns = async () => {
    const columns = [
        'party_name TEXT',
        'reference_number TEXT',
        'payment_mode TEXT',
        'invoice_id TEXT',
        'notes TEXT',
        'reconciliation_status TEXT',
        'total_original REAL',
        'total_original_amount REAL',
        'paid_amount REAL'
    ];
    for (const col of columns) {
        try {
            await db.prepare(`ALTER TABLE business_payments ADD COLUMN ${col}`).run();
        } catch (e) {}
    }

    const dbType = process.env.DB_TYPE || 'sqlite';
    const idType = dbType === 'postgres' ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
    try {
        await db.prepare(`
            CREATE TABLE IF NOT EXISTS subscription_orders (
                id ${idType},
                user_id INTEGER NOT NULL,
                order_id TEXT NOT NULL,
                plan_name TEXT,
                amount REAL NOT NULL,
                subtotal_excl_gst REAL,
                gst_amount REAL,
                currency TEXT DEFAULT 'INR',
                addons_json TEXT,
                billing_name TEXT,
                billing_phone TEXT,
                billing_address TEXT,
                billing_city TEXT,
                billing_state TEXT,
                billing_pincode TEXT,
                status TEXT DEFAULT 'PENDING',
                created_at TEXT,
                updated_at TEXT
            )
        `).run();
    } catch (e) {}

    for (const uCol of ['phone TEXT', 'city TEXT', 'address TEXT', 'state_registered TEXT', 'pincode TEXT']) {
        try {
            await db.prepare(`ALTER TABLE users ADD COLUMN ${uCol}`).run();
        } catch (e) {}
    }
};
initColumns();

const paymentController = {
    receivePayment: async (req, res) => {
        const { 
            amount, 
            paidAmount, 
            paid_amount,
            customer_name, 
            customerProfile, 
            customer_profile,
            invoice_id, 
            invoiceLinkedId, 
            invoice_linked_id,
            totalOriginalAmount,
            total_original_amount,
            total_original,
            total_amount,
            original_amount,
            payment_mode, 
            reference_number, 
            notes, 
            account_id 
        } = req.body;

        const custName = customerProfile || customer_profile || customer_name || 'General Customer';
        const invId = invoiceLinkedId || invoice_linked_id || invoice_id || null;
        const finalPaidAmount = parseFloat(paidAmount !== undefined && paidAmount !== null && paidAmount !== '' ? paidAmount : (paid_amount !== undefined && paid_amount !== null && paid_amount !== '' ? paid_amount : amount));
        const finalTotalOriginal = parseFloat(totalOriginalAmount !== undefined && totalOriginalAmount !== null && totalOriginalAmount !== '' ? totalOriginalAmount : (total_original_amount !== undefined && total_original_amount !== null && total_original_amount !== '' ? total_original_amount : (total_original !== undefined && total_original !== null && total_original !== '' ? total_original : (original_amount !== undefined && original_amount !== null && original_amount !== '' ? original_amount : (total_amount !== undefined && total_amount !== null && total_amount !== '' ? total_amount : finalPaidAmount)))));

        if (!finalPaidAmount || isNaN(finalPaidAmount) || finalPaidAmount <= 0) {
            return sendError(res, 'Payment amount must be a positive number greater than 0', 400);
        }

        const packedNotes = typeof notes === 'string' && notes.length > 0
            ? notes
            : JSON.stringify({
                customerProfile: custName,
                invoiceLinkedId: invId,
                totalOriginalAmount: finalTotalOriginal,
                paidAmount: finalPaidAmount,
                total_original: finalTotalOriginal,
                paid_amount: finalPaidAmount
            });

        try {
            const now = new Date().toISOString();

            // Flexible invoice lookup
            let invoice = null;
            if (invId) {
                const rawInv = String(invId).trim();
                const altInv = rawInv.startsWith('REC-') ? `INV-${rawInv.replace(/^REC-?/i, '')}` : (rawInv.startsWith('INV-') ? `REC-${rawInv.replace(/^INV-?/i, '')}` : `INV-${rawInv}`);
                const numOnly = rawInv.replace(/^\D+/g, '');

                try {
                    invoice = await db.prepare(`
                        SELECT * FROM business_invoices 
                        WHERE user_id = ? AND (
                            invoice_number = ? 
                            OR invoice_number = ? 
                            OR invoice_number LIKE ?
                            OR id = ?
                            OR id = ?
                        )
                    `).get(req.user.id, rawInv, altInv, `%${numOnly || rawInv}%`, !isNaN(parseInt(rawInv)) ? parseInt(rawInv) : -1, !isNaN(parseInt(numOnly)) ? parseInt(numOnly) : -1);
                } catch(e) {}
            }
            if (!invoice && custName) {
                try {
                    invoice = await db.prepare(`
                        SELECT * FROM business_invoices 
                        WHERE user_id = ? AND LOWER(client_name) = LOWER(?) AND (due_amount > 0 OR status != 'Paid')
                        ORDER BY id DESC LIMIT 1
                    `).get(req.user.id, custName.trim());
                } catch(e) {}
            }

            const resolvedInvIdentifier = invoice ? (invoice.invoice_number || invoice.id) : (invId || null);

            let result;
            try {
                result = await db.prepare(
                    `INSERT INTO business_payments (
                        user_id, type, amount, paid_amount, total_original, total_original_amount, 
                        party_name, invoice_id, payment_mode, reference_number, notes, status, reconciliation_status, created_at
                     ) VALUES (?, 'receive', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', 'unreconciled', ?)`
                ).run(
                    req.user.id, finalPaidAmount, finalPaidAmount, finalTotalOriginal, finalTotalOriginal,
                    custName, resolvedInvIdentifier, payment_mode || 'Cash', reference_number || null, packedNotes, now
                );
            } catch (colErr) {
                result = await db.prepare(
                    `INSERT INTO business_payments (user_id, type, amount, party_name, invoice_id, payment_mode, reference_number, notes, status, reconciliation_status, created_at)
                     VALUES (?, 'receive', ?, ?, ?, ?, ?, ?, 'completed', 'unreconciled', ?)`
                ).run(req.user.id, finalPaidAmount, custName, resolvedInvIdentifier, payment_mode || 'Cash', reference_number || null, packedNotes, now);
            }

            // Record income entry in accounting table
            try {
                await db.prepare(`
                    INSERT INTO accounting (user_id, entry_type, date, amount, category, mode, notes, status, created_at, updated_at)
                    VALUES (?, 'income', ?, ?, 'Customer Payment', ?, ?, 'Completed', ?, ?)
                `).run(req.user.id, now.split('T')[0], finalPaidAmount, payment_mode || 'Cash', `Receipt from ${custName} (Invoice: ${resolvedInvIdentifier || 'Direct'})`, now, now);
            } catch (e) {}

            // Update business_invoices accurately
            if (invoice) {
                try {
                    const parsedAmount = finalPaidAmount;
                    const currentPaid = parseFloat(invoice.paid_amount) || 0;
                    const currentTotal = parseFloat(invoice.total_amount) || parseFloat(invoice.amount) || finalTotalOriginal;
                    const newPaid = currentPaid + parsedAmount;
                    const newDue = Math.max(0, currentTotal - newPaid);
                    const newStatus = newDue <= 0 ? 'Paid' : 'Partially Paid';

                    await db.prepare(`
                        UPDATE business_invoices 
                        SET paid_amount = ?, due_amount = ?, status = ?, updated_at = ?
                        WHERE id = ?
                    `).run(newPaid, newDue, newStatus, now, invoice.id);

                    // Also log in business_invoice_payments
                    try {
                        await db.prepare(`
                            INSERT INTO business_invoice_payments (invoice_id, amount, payment_method, payment_date, reference_number, notes) 
                            VALUES (?, ?, ?, ?, ?, ?)
                        `).run(invoice.id, parsedAmount, payment_mode || 'Cash', now, reference_number || null, typeof notes === 'string' ? notes : null);
                    } catch (e) {}
                } catch (e) {
                    console.error('[Payment Controller] Error updating invoice:', e);
                }
            }

            // Also update matching POS order in business_orders so POS credit/due balance reduces & settles
            try {
                let posOrder = null;
                if (invId) {
                    const rawInv = String(invId).trim();
                    posOrder = await db.prepare(
                        'SELECT * FROM business_orders WHERE user_id = ? AND (order_number = ? OR id = ?) LIMIT 1'
                    ).get(req.user.id, rawInv, !isNaN(parseInt(rawInv)) ? parseInt(rawInv) : -1);
                }
                if (!posOrder && custName && custName !== 'General Customer' && custName !== 'Walk-in Customer') {
                    posOrder = await db.prepare(
                        "SELECT * FROM business_orders WHERE user_id = ? AND LOWER(customer_name) = LOWER(?) AND (COALESCE(due_amount, 0) > 0 OR LOWER(COALESCE(payment_status, '')) IN ('credit', 'partial', 'pending')) ORDER BY id DESC LIMIT 1"
                    ).get(req.user.id, custName.trim());
                }
                if (posOrder) {
                    const orderTotal = parseFloat(posOrder.grand_total) || finalTotalOriginal;
                    const prevPaid = parseFloat(posOrder.paid_amount) || 0;
                    const nextPaid = prevPaid + finalPaidAmount;
                    const nextDue = Math.max(0, orderTotal - nextPaid);
                    const nextPayStatus = nextDue <= 0 ? 'paid' : 'partial';
                    const nextStatus = nextDue <= 0 ? 'Paid' : 'Partially Paid';
                    await db.prepare(
                        'UPDATE business_orders SET paid_amount = ?, due_amount = ?, payment_status = ?, status = ?, updated_at = ? WHERE id = ? AND user_id = ?'
                    ).run(nextPaid, nextDue, nextPayStatus, nextStatus, now, posOrder.id, req.user.id);
                }
            } catch (e) {
                console.warn('[Payment Controller] Error updating business_orders credit:', e.message);
            }

            // Increase balance in selected payment account
            try {
                if (account_id) {
                    await db.prepare('UPDATE accounts SET balance = balance + ?, updated_at = ? WHERE (id = ? OR name = ?) AND user_id = ?').run(finalPaidAmount, now, account_id, account_id, req.user.id);
                } else {
                    const firstAccount = await db.prepare('SELECT id FROM accounts WHERE user_id = ? LIMIT 1').get(req.user.id);
                    if (firstAccount) {
                        await db.prepare('UPDATE accounts SET balance = balance + ?, updated_at = ? WHERE id = ? AND user_id = ?').run(finalPaidAmount, now, firstAccount.id, req.user.id);
                    }
                }
            } catch (e) {}

            return sendSuccess(res, { 
                id: result.lastInsertRowid || result.id, 
                amount: finalPaidAmount,
                paidAmount: finalPaidAmount,
                paid_amount: finalPaidAmount,
                totalOriginalAmount: finalTotalOriginal,
                total_original: finalTotalOriginal,
                customerProfile: custName,
                customer_name: custName,
                invoiceLinkedId: invId,
                invoice_id: invId
            }, 'Payment received successfully', 201);
        } catch (error) {
            console.error('[Payment Controller] Error receiving payment:', error);
            return sendError(res, 'Failed to receive payment', 500);
        }
    },

    paySupplier: async (req, res) => {
        const { amount, supplier_name, purchase_id, payment_mode, reference_number, notes, account_id } = req.body;
        if (!amount) return sendError(res, 'Amount is required', 400);
        const numAmount = parseFloat(amount);
        if (isNaN(numAmount) || numAmount <= 0) {
            return sendError(res, 'Supplier payment amount must be a positive number greater than 0', 400);
        }
        try {
            const now = new Date().toISOString();

            // Locate credit purchase bill using Bill Number (purchase_id) or latest unpaid purchase for supplier
            let purchase = null;
            if (purchase_id) {
                const rawPur = String(purchase_id).trim();
                purchase = await db.prepare("SELECT * FROM business_purchases WHERE user_id = ? AND (purchase_number = ? OR id = ?) LIMIT 1").get(req.user.id, rawPur, !isNaN(parseInt(rawPur)) ? parseInt(rawPur) : -1);
            }
            if (!purchase && supplier_name) {
                purchase = await db.prepare("SELECT * FROM business_purchases WHERE user_id = ? AND LOWER(supplier_name) = LOWER(?) AND (COALESCE(due_amount, grand_total - COALESCE(paid_amount, 0)) > 0 OR LOWER(COALESCE(status, '')) != 'paid') ORDER BY id DESC LIMIT 1").get(req.user.id, String(supplier_name).trim());
            }
            const resolvedPurchaseId = purchase ? purchase.id : (purchase_id && !isNaN(parseInt(purchase_id)) ? parseInt(purchase_id) : null);

            const result = await db.prepare(
                `INSERT INTO business_payments (user_id, type, amount, party_name, invoice_id, payment_mode, reference_number, notes, status, reconciliation_status, created_at)
                 VALUES (?, 'pay', ?, ?, ?, ?, ?, ?, 'completed', 'matched', ?)`
            ).run(req.user.id, numAmount, supplier_name || 'General Supplier', resolvedPurchaseId, payment_mode || 'Bank Transfer', reference_number || null, notes || null, now);

            if (purchase) {
                const newPaidAmount = (parseFloat(purchase.paid_amount) || 0) + numAmount;
                const totalToPay = parseFloat(purchase.grand_total) || 0;
                const newDueAmount = Math.max(0, totalToPay - newPaidAmount);

                let newPaymentStatus = 'pending';
                let newStatus = 'Pending';
                if (newDueAmount <= 0) {
                    newPaymentStatus = 'paid';
                    newStatus = 'Paid';
                } else if (newPaidAmount > 0) {
                    newPaymentStatus = 'partial';
                    newStatus = 'Partially Paid';
                }

                // Update Credit Purchase bill status, paid_amount, and due_amount
                try {
                    await db.prepare('UPDATE business_purchases SET paid_amount = ?, due_amount = ?, payment_status = ?, status = ? WHERE id = ?').run(newPaidAmount, newDueAmount, newPaymentStatus, newStatus, purchase.id);
                } catch (_) {
                    await db.prepare('UPDATE business_purchases SET paid_amount = ?, payment_status = ?, status = ? WHERE id = ?').run(newPaidAmount, newPaymentStatus, newStatus, purchase.id);
                }

                // Also reduce supplier running_payable / outstanding_balance if tracked on suppliers table
                try {
                    const supName = supplier_name || purchase.supplier_name;
                    if (supName) {
                        await db.prepare('UPDATE suppliers SET outstanding_balance = MAX(0, COALESCE(outstanding_balance, 0) - ?), updated_at = ? WHERE user_id = ? AND LOWER(name) = LOWER(?)').run(numAmount, now, req.user.id, String(supName).trim());
                    }
                } catch (_) {}

                // Update matching Credit Purchase in accounting ledger
                const creditLedger = await db.prepare("SELECT * FROM accounting WHERE user_id = ? AND category = 'Inventory Purchases' AND mode = 'Payables' AND notes LIKE ?").get(req.user.id, `%Purchase #${purchase.purchase_number}%`);
                if (creditLedger) {
                    const updatedStatus = newPaidAmount >= totalToPay ? 'Paid' : 'Partially Paid';
                    await db.prepare("UPDATE accounting SET status = ? WHERE id = ?").run(updatedStatus, creditLedger.id);
                }
            }

            // Record Debit Note / Voucher entry in accounting table
            await db.prepare(`
                INSERT INTO accounting (user_id, entry_type, date, amount, category, mode, notes, status, created_at, updated_at)
                VALUES (?, 'expense', ?, ?, 'Supplier Payment', ?, ?, 'Paid', ?, ?)
            `).run(req.user.id, now.split('T')[0], numAmount, payment_mode || 'Bank Transfer', `Payment to ${supplier_name || 'Supplier'} (Ref: ${reference_number || purchase_id || 'Direct'})`, now, now);

            // Deduct balance from selected payment account in accounts table
            if (account_id) {
                await db.prepare('UPDATE accounts SET balance = balance - ?, updated_at = ? WHERE (id = ? OR name = ?) AND user_id = ?').run(numAmount, now, account_id, account_id, req.user.id);
            } else {
                const firstAccount = await db.prepare('SELECT id FROM accounts WHERE user_id = ? LIMIT 1').get(req.user.id);
                if (firstAccount) {
                    await db.prepare('UPDATE accounts SET balance = balance - ?, updated_at = ? WHERE id = ? AND user_id = ?').run(numAmount, now, firstAccount.id, req.user.id);
                }
            }

            // Update supplier outstanding balance in business_suppliers table
            if (supplier_name) {
                await db.prepare("UPDATE business_suppliers SET outstanding_balance = MAX(0, outstanding_balance - ?) WHERE name = ? AND user_id = ?").run(numAmount, supplier_name, req.user.id);
            }

            return sendSuccess(res, { id: result.lastInsertRowid, amount: numAmount }, 'Payment to supplier recorded successfully', 201);
        } catch (error) {
            console.error('[Payment Controller] Error paying supplier:', error);
            return sendError(res, 'Failed to process supplier payment', 500);
        }
    },

    transferVault: async (req, res) => {
        const { from_acc_id, to_acc_id, amount } = req.body;
        if (!from_acc_id || !to_acc_id || amount === undefined || amount === null) {
            return sendError(res, 'From account, to account, and amount are required', 400);
        }
        if (from_acc_id === to_acc_id) {
            return sendError(res, 'From Account and To Account cannot be identical', 400);
        }

        const numAmount = parseFloat(amount);
        if (isNaN(numAmount) || numAmount <= 0) {
            return sendError(res, 'Transfer amount must be a positive number greater than 0', 400);
        }

        try {
            const now = new Date().toISOString();
            const dateStr = now.split('T')[0];

            // 1. Verify source account exists and has sufficient balance
            const fromAcc = await db.prepare('SELECT * FROM accounts WHERE (id = ? OR name = ?) AND user_id = ?').get(from_acc_id, from_acc_id, req.user.id);
            if (!fromAcc) {
                return sendError(res, 'Source account not found', 404);
            }
            if ((parseFloat(fromAcc.balance) || 0) < numAmount) {
                return sendError(res, `Insufficient balance in ${fromAcc.name || 'source account'}! Available: ${fromAcc.balance}`, 400);
            }

            // 2. Verify destination account exists
            const toAcc = await db.prepare('SELECT * FROM accounts WHERE (id = ? OR name = ?) AND user_id = ?').get(to_acc_id, to_acc_id, req.user.id);
            if (!toAcc) {
                return sendError(res, 'Destination account not found', 404);
            }

            // 3. Atomically update balances
            await db.prepare('UPDATE accounts SET balance = balance - ?, updated_at = ? WHERE id = ? AND user_id = ?').run(numAmount, now, fromAcc.id, req.user.id);
            await db.prepare('UPDATE accounts SET balance = balance + ?, updated_at = ? WHERE id = ? AND user_id = ?').run(numAmount, now, toAcc.id, req.user.id);

            // 4. Log transaction in transactions table
            try {
                await db.prepare(`
                    INSERT INTO transactions (user_id, account_id, type, amount, category, description, date, created_at, updated_at)
                    VALUES (?, ?, 'transfer', ?, 'Internal Vault Transfer', ?, ?, ?, ?)
                `).run(req.user.id, fromAcc.id, numAmount, `Internal Transfer from ${fromAcc.name} to ${toAcc.name}`, dateStr, now, now);
            } catch (err) {
                console.warn('[Payment Controller] Could not insert into transactions table:', err.message);
            }

            // 5. Log in accounting table
            try {
                await db.prepare(`
                    INSERT INTO accounting (user_id, entry_type, date, amount, category, mode, notes, status, created_at, updated_at)
                    VALUES (?, 'expense', ?, ?, 'Internal Vault Transfer', ?, ?, 'posted', ?, ?)
                `).run(req.user.id, dateStr, numAmount, fromAcc.name, `Transfer to ${toAcc.name}`, now, now);

                await db.prepare(`
                    INSERT INTO accounting (user_id, entry_type, date, amount, category, mode, notes, status, created_at, updated_at)
                    VALUES (?, 'income', ?, ?, 'Internal Vault Transfer', ?, ?, 'posted', ?, ?)
                `).run(req.user.id, dateStr, numAmount, toAcc.name, `Transfer from ${fromAcc.name}`, now, now);
            } catch (err) {
                console.warn('[Payment Controller] Could not insert into accounting table:', err.message);
            }

            return sendSuccess(res, { from_account: fromAcc.name, to_account: toAcc.name, amount: numAmount }, 'Internal fund transfer settled successfully', 200);
        } catch (error) {
            console.error('[Payment Controller] Error in transferVault:', error);
            return sendError(res, 'Failed to process internal vault transfer', 500);
        }
    },

    getReports: async (req, res) => {
        try {
            const ledger = await db.prepare('SELECT * FROM business_payments WHERE user_id = ? ORDER BY id DESC').all(req.user.id);
            
            let accounts = [];
            try {
                const bankAccounts = await db.prepare(`
                    SELECT 
                        id as bank_account_id,
                        id,
                        bank_name,
                        account_holder,
                        COALESCE(
                            NULLIF(bank_name, ''),
                            NULLIF(account_holder, ''),
                            'Bank Account'
                        ) as bank_account_name,
                        account_number,
                        ifsc as ifsc_code,
                        branch as branch_name,
                        current_balance,
                        status,
                        'bank' as type
                    FROM bank_accounts 
                    WHERE user_id = ?
                    ORDER BY id ASC
                `).all(req.user.id);

                // 2. Also check accounting table (entry_type = 'AccountConfig') from Books module
                const accountingBanks = await db.prepare(`
                    SELECT 
                        id,
                        id as bank_account_id,
                        COALESCE(NULLIF(bank_name, ''), account_name, 'Bank') as bank_name,
                        account_name as bank_account_name,
                        account_number,
                        ifsc_code,
                        branch_name,
                        CAST(COALESCE(balance, 0) as REAL) as current_balance,
                        status,
                        'bank' as type
                    FROM accounting
                    WHERE user_id = ? AND entry_type = 'AccountConfig' AND LOWER(account_name) NOT LIKE '%cash%'
                    ORDER BY id ASC
                `).all(req.user.id);

                let allBankList = [...(bankAccounts || []), ...(accountingBanks || [])];

                // Deduplicate by account_number / id
                const uniqueBanks = [];
                const seenKeys = new Set();
                for (const b of allBankList) {
                    const key = String(b.account_number || b.id || '').trim();
                    if (key && !seenKeys.has(key)) {
                        seenKeys.add(key);
                        uniqueBanks.push(b);
                    }
                }

                // Calculate cash collected from invoices
                let cashCollected = 0;
                try {
                    const cashRow = await db.prepare(`
                        SELECT SUM(COALESCE(paid_amount, 0)) as total_cash
                        FROM business_invoices
                        WHERE user_id = ? AND LOWER(payment_mode) = 'cash'
                    `).get(req.user.id);
                    cashCollected = parseFloat(cashRow?.total_cash || 0);
                } catch (e) {}

                // Include Cash Register
                accounts = [
                    {
                        id: 'cash-register',
                        bank_account_id: 'cash-register',
                        bank_account_name: 'Cash Register (Cash in Hand)',
                        bank_name: 'Cash Register',
                        account_number: 'Cash Counter',
                        current_balance: cashCollected,
                        type: 'cash',
                        status: 'Active'
                    },
                    ...uniqueBanks
                ];
            } catch (err) {
                console.warn('[Payment Controller] Error querying bank_accounts:', err.message);
                accounts = [
                    {
                        id: 'cash-register',
                        bank_account_id: 'cash-register',
                        bank_account_name: 'Cash Register (Cash in Hand)',
                        bank_name: 'Cash Register',
                        account_number: 'Cash Counter',
                        current_balance: 0,
                        type: 'cash',
                        status: 'Active'
                    }
                ];
            }
            
            let customerInvoices = [];
            try {
                customerInvoices = await db.prepare(`
                    SELECT * FROM business_invoices 
                    WHERE user_id = ? 
                    ORDER BY COALESCE(created_at, updated_at) DESC, id DESC
                `).all(req.user.id);
            } catch (err) {
                console.warn('[Payment Controller] Error querying business_invoices:', err.message);
            }

            let supplierPurchases = [];
            try {
                supplierPurchases = await db.prepare(`
                    SELECT * FROM business_purchases 
                    WHERE user_id = ? 
                    ORDER BY COALESCE(purchase_date, created_at) DESC, id DESC
                `).all(req.user.id);
            } catch (err) {
                console.warn('[Payment Controller] Error querying business_purchases:', err.message);
            }

            let overdueInvoices = [];
            try {
                overdueInvoices = await db.prepare(`
                    SELECT 
                        id, 
                        invoice_number, 
                        client_name, 
                        client_email,
                        amount, 
                        total_amount,
                        paid_amount,
                        due_amount,
                        payment_mode,
                        status, 
                        due_date, 
                        created_at 
                    FROM business_invoices 
                    WHERE user_id = ? 
                      AND (
                          due_amount > 0 
                          OR (total_amount > COALESCE(paid_amount, 0) AND (status IS NULL OR LOWER(status) NOT IN ('paid', 'settled', 'completed')))
                      )
                      AND (status IS NULL OR LOWER(status) NOT IN ('paid', 'settled', 'completed'))
                    ORDER BY COALESCE(due_date, created_at) DESC
                `).all(req.user.id);
            } catch (err) {
                console.warn('[Payment Controller] Error querying overdue business_invoices:', err.message);
            }

            const paymentReceivables = ledger.filter(l => l.type === 'receive');
            const linkedPaymentInvKeys = new Set();
            paymentReceivables.forEach(p => {
                if (p.invoice_id) {
                    const raw = String(p.invoice_id).trim().toLowerCase();
                    linkedPaymentInvKeys.add(raw);
                    linkedPaymentInvKeys.add(raw.replace(/^rec-?/i, 'inv-'));
                    linkedPaymentInvKeys.add(raw.replace(/^inv-?/i, 'rec-'));
                }
                if (p.notes) {
                    try {
                        const parsed = typeof p.notes === 'string' ? JSON.parse(p.notes) : p.notes;
                        if (parsed.invoiceLinkedId) {
                            const raw = String(parsed.invoiceLinkedId).trim().toLowerCase();
                            linkedPaymentInvKeys.add(raw);
                            linkedPaymentInvKeys.add(raw.replace(/^rec-?/i, 'inv-'));
                            linkedPaymentInvKeys.add(raw.replace(/^inv-?/i, 'rec-'));
                        }
                    } catch(e) {}
                }
            });

            const invoiceReceivables = (customerInvoices || []).map(inv => {
                const tot = parseFloat(inv.total_amount || inv.amount || 0);
                const paid = parseFloat(inv.paid_amount !== undefined && inv.paid_amount !== null ? inv.paid_amount : (inv.status && inv.status.toLowerCase() === 'paid' ? tot : 0));
                const isMatched = paid >= tot && tot > 0;
                const isPartial = paid > 0 && paid < tot;
                const invNum = inv.invoice_number || `INV-${inv.id}`;

                return {
                    id: `inv-${inv.id}`,
                    payment_id: `inv-${inv.id}`,
                    type: 'receive',
                    party_name: inv.client_name || 'General Customer',
                    customer_name: inv.client_name || 'General Customer',
                    invoice_id: invNum,
                    invoiceLinkedId: invNum,
                    amount: paid,
                    paid_amount: paid,
                    total_amount: tot,
                    total_original: tot,
                    total_original_amount: tot,
                    pending_amount: Math.max(0, tot - paid),
                    payment_mode: inv.payment_mode || 'Cash',
                    reference_number: invNum,
                    receipt_number: `RCT-${inv.id}`,
                    status: inv.status || (isMatched ? 'Paid' : 'Pending'),
                    reconciliation_status: (inv.reconciliation_status && inv.reconciliation_status !== 'unreconciled') ? inv.reconciliation_status : 'unreconciled',
                    created_at: inv.created_at || new Date().toISOString(),
                    is_invoice_bill: true
                };
            });

            // Combine payment receipts and invoices, deduplicating if invoice is already linked in a payment record
            const allReceivables = [...paymentReceivables, ...invoiceReceivables.filter(invRec => {
                const num = String(invRec.invoice_id || '').trim().toLowerCase();
                return !linkedPaymentInvKeys.has(num);
            })];

            const paymentPayables = ledger.filter(l => l.type === 'pay');
            const linkedPaymentPurKeys = new Set(paymentPayables.map(p => String(p.invoice_id || '').trim().toLowerCase()).filter(Boolean));

            const purchasePayables = (supplierPurchases || []).map(p => {
                const tot = parseFloat(p.grand_total || p.subtotal || p.total_amount || 0);
                const paid = parseFloat(p.paid_amount !== undefined && p.paid_amount !== null ? p.paid_amount : (p.advance_amount || (p.status && p.status.toLowerCase() === 'paid' ? tot : 0)));
                const isMatched = paid >= tot && tot > 0;
                const isPartial = paid > 0 && paid < tot;
                const purNum = p.purchase_number || `PO-${p.id}`;
                const resolvedSupplier = (p.supplier_name && p.supplier_name !== 'Generic Cash Supplier')
                    ? p.supplier_name
                    : (p.party_name || p.vendor_name || p.payee_name || p.category || 'Direct Supplier');

                return {
                    id: `pur-${p.id}`,
                    payment_id: `pur-${p.id}`,
                    type: 'pay',
                    party_name: resolvedSupplier,
                    supplier_name: resolvedSupplier,
                    invoice_id: purNum,
                    purchase_id: purNum,
                    amount: paid,
                    paid_amount: paid,
                    total_amount: tot,
                    total_original: tot,
                    total_original_amount: tot,
                    pending_amount: Math.max(0, tot - paid),
                    payment_mode: p.payment_mode || 'Bank Transfer',
                    reference_number: purNum,
                    cheque_number: purNum,
                    status: p.status || (isMatched ? 'Paid' : 'Pending'),
                    reconciliation_status: (p.reconciliation_status && p.reconciliation_status !== 'unreconciled') ? p.reconciliation_status : 'unreconciled',
                    created_at: p.purchase_date || p.created_at || new Date().toISOString(),
                    is_purchase_bill: true
                };
            });

            const allPayables = [...paymentPayables, ...purchasePayables.filter(purRec => {
                const num = String(purRec.invoice_id || '').trim().toLowerCase();
                return !linkedPaymentPurKeys.has(num);
            })];

            return sendSuccess(res, { 
                receivables: allReceivables, 
                payables: allPayables, 
                accounts, 
                overdueInvoices,
                invoices: customerInvoices,
                purchases: supplierPurchases
            }, 'Payment reports fetched successfully');
        } catch (error) {
            console.error('[Payment Controller] Error fetching reports:', error);
            return sendError(res, 'Failed to fetch payment reports', 500);
        }
    },

    getOutstanding: async (req, res) => {
        try {
            // Fallback default summation logic for current simplicity or extend to real invoice sum later
            const sums = await db.prepare(`
                SELECT 
                    SUM(CASE WHEN type = 'receive' THEN amount ELSE 0 END) as received,
                    SUM(CASE WHEN type = 'pay' THEN amount ELSE 0 END) as paid
                FROM business_payments
                WHERE user_id = ?
            `).get(req.user.id);

            return sendSuccess(res, {
                receivables: 0, // Real tracking needs invoice totals minus received. Keeping 0 default.
                payables: 0,
                total_processed: (sums?.received || 0) + (sums?.paid || 0)
            }, 'Outstanding aggregated');
        } catch (error) {
            return sendError(res, 'Aggregation failed', 500);
        }
    },

    createCashfreeOrder: async (req, res) => {
        const amount = req.body?.amount || req.query?.amount || req.body?.order_amount || req.query?.order_amount;
        const orderId = req.body?.orderId || req.query?.orderId || req.body?.order_id || req.query?.order_id;
        const currency = req.body?.currency || req.query?.currency || 'INR';
        const planName = req.body?.planName || req.body?.plan_name || '';
        const addons = Array.isArray(req.body?.addons) ? req.body.addons : [];
        const gstAmount = req.body?.gstAmount !== undefined ? Number(req.body.gstAmount) : undefined;
        const subtotalExclGst = req.body?.subtotalExclGst !== undefined ? Number(req.body.subtotalExclGst) : undefined;
        const billingDetails = req.body?.billingDetails || {};
        if (!amount) return sendError(res, 'Amount is required', 400);

        const billingPhone = String(billingDetails.phone || '').trim();
        const billingAddress = String(billingDetails.address || '').trim();
        const billingCity = String(billingDetails.city || '').trim();
        const billingState = String(billingDetails.state || '').trim();
        const billingPincode = String(billingDetails.pincode || '').trim();
        const billingName = String(billingDetails.fullName || req.user?.name || '').trim();
        const resolvedOrderId = orderId || `ORDER_${Date.now()}`;

        // Persist billing address & phone number to user profile and subscription_orders
        if (req.user?.id) {
            const nowIso = new Date().toISOString();
            try {
                const userUpdates = [];
                const userParams = [];
                if (billingPhone) { userUpdates.push('phone = ?'); userParams.push(billingPhone); }
                if (billingAddress) { userUpdates.push('address = ?'); userParams.push(billingAddress); }
                if (billingCity) { userUpdates.push('city = ?'); userParams.push(billingCity); }
                if (billingState) { userUpdates.push('state_registered = ?'); userParams.push(billingState); }
                if (billingPincode) { userUpdates.push('pincode = ?'); userParams.push(billingPincode); }
                if (userUpdates.length > 0) {
                    userUpdates.push('updated_at = ?');
                    userParams.push(nowIso, req.user.id);
                    await db.prepare(`UPDATE users SET ${userUpdates.join(', ')} WHERE id = ?`).run(...userParams);
                }
            } catch (profileErr) {
                console.warn('[Payment Controller] Failed to update user billing profile:', profileErr.message);
            }

            try {
                await db.prepare(`
                    INSERT INTO subscription_orders (
                        user_id, order_id, plan_name, amount, subtotal_excl_gst, gst_amount, currency,
                        addons_json, billing_name, billing_phone, billing_address, billing_city,
                        billing_state, billing_pincode, status, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)
                `).run(
                    req.user.id,
                    resolvedOrderId,
                    planName || null,
                    parseFloat(amount),
                    subtotalExclGst ?? null,
                    gstAmount ?? null,
                    currency || 'INR',
                    JSON.stringify(addons),
                    billingName || null,
                    billingPhone || null,
                    billingAddress || null,
                    billingCity || null,
                    billingState || null,
                    billingPincode || null,
                    nowIso,
                    nowIso
                );
            } catch (orderErr) {
                console.warn('[Payment Controller] Failed to log subscription_orders:', orderErr.message);
            }
        }

        try {
            const clientId = process.env.CASHFREE_CLIENT_ID;
            const clientSecret = process.env.CASHFREE_SECRET_KEY;
            const isProd = process.env.CASHFREE_ENV === 'production';
            const apiDomain = isProd ? 'api.cashfree.com' : 'sandbox.cashfree.com';

            const addonSummary = addons
                .map(a => `${a.name || a.id} x${a.quantity || 1}`)
                .join(', ');

            const cleanCustomerPhone = (billingPhone || req.user?.phone || '9999999999').replace(/\D/g, '').slice(-10) || '9999999999';

            const payload = {
                order_id: resolvedOrderId,
                order_amount: parseFloat(amount),
                order_currency: currency || 'INR',
                ...(planName ? {
                    order_note: `Plan: ${planName}${addonSummary ? ` | Add-ons: ${addonSummary}` : ''}${gstAmount !== undefined ? ` | GST(18%): ${gstAmount}` : ''}`.slice(0, 250)
                } : {}),
                customer_details: {
                    customer_id: `CUST_${req.user?.id || 'GUEST'}`,
                    customer_phone: cleanCustomerPhone,
                    customer_name: billingName || req.user?.name || 'CLIKS Account Holder',
                    customer_email: req.user?.email || 'user@cliksbusiness.com'
                },
                order_meta: {
                    notify_url: isProd
                        ? 'https://api.cliksbusiness.com/api/v1/payments/webhook'
                        : 'https://api-test.cliksbusiness.com/api/v1/payments/webhook'
                }
            };

            const gatewayResponse = await fetch(`https://${apiDomain}/pg/orders`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-api-version': '2023-08-01',
                    'x-client-id': clientId,
                    'x-client-secret': clientSecret
                },
                body: JSON.stringify(payload)
            });

            const responseData = await gatewayResponse.json();

            if (!gatewayResponse.ok) {
                console.error('[Cashfree API Handshake Failed]:', responseData);
                const safeStatus = gatewayResponse.status === 401 ? 502 : gatewayResponse.status;
                return sendError(res, responseData.message || 'Cashfree provider error', safeStatus);
            }

            return sendSuccess(res, {
                ...responseData,
                mode: isProd ? 'production' : 'sandbox',
                cf_environment: isProd ? 'production' : 'sandbox'
            }, 'Payment provider session established securely');
        } catch (error) {
            console.error('[Payment Controller] Backend Cashfree Error:', error);
            return sendError(res, 'Gateway communication failed internally', 500);
        }
    },

    // POST /api/v1/payments/create-stripe-session (EU / Global Checkout)
    createStripeCheckoutSession: async (req, res) => {
        try {
            const stripeKey = (process.env.STRIPE_SECRET_KEY || '').trim();
            if (!stripeKey) {
                return sendError(res, 'Stripe payment gateway is not configured on this server yet (STRIPE_SECRET_KEY missing).', 503);
            }
            const {
                amount,
                currency = 'eur',
                planName = 'CLIKS Business Subscription',
                successUrl,
                cancelUrl,
                customerEmail
            } = req.body || {};

            const numericAmount = Number(amount);
            if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
                return sendError(res, 'Valid positive amount is required for Stripe checkout.', 400);
            }

            const cleanCurrency = String(currency || 'eur').trim().toLowerCase();
            const unitAmount = Math.round(numericAmount * 100);
            const origin = req.headers.origin || 'https://cliksbusiness.com';
            const params = new URLSearchParams();
            params.append('mode', 'payment');
            params.append('payment_method_types[0]', 'card');
            if (cleanCurrency === 'eur') {
                params.append('payment_method_types[1]', 'sepa_debit');
            }
            params.append('line_items[0][price_data][currency]', cleanCurrency);
            params.append('line_items[0][price_data][unit_amount]', String(unitAmount));
            params.append('line_items[0][price_data][product_data][name]', String(planName));
            params.append('line_items[0][quantity]', '1');
            params.append('success_url', successUrl || `${origin}/subscription/success?provider=stripe&session_id={CHECKOUT_SESSION_ID}`);
            params.append('cancel_url', cancelUrl || `${origin}/subscription?cancelled=true`);
            if (customerEmail || req.user?.email) {
                params.append('customer_email', String(customerEmail || req.user.email));
            }
            params.append('metadata[user_id]', String(req.user?.id || ''));
            params.append('metadata[app_region]', String(process.env.APP_REGION || 'EU'));

            const stripeRes = await fetch('https://api.stripe.com/v1/checkout/sessions', {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${stripeKey}`,
                    'Content-Type': 'application/x-www-form-urlencoded'
                },
                body: params.toString()
            });
            const stripeData = await stripeRes.json();
            if (!stripeRes.ok) {
                return sendError(res, stripeData?.error?.message || 'Stripe checkout initialization failed', stripeRes.status);
            }

            return sendSuccess(res, {
                provider: 'stripe',
                sessionId: stripeData.id,
                checkoutUrl: stripeData.url,
                currency: cleanCurrency.toUpperCase()
            }, 'Stripe checkout session created');
        } catch (error) {
            console.error('[Payment Controller] Stripe Checkout Error:', error);
            return sendError(res, 'Stripe gateway communication failed', 500);
        }
    },

    // GET /api/v1/payments/verify-stripe-session?session_id=...
    verifyStripeSession: async (req, res) => {
        try {
            const stripeKey = (process.env.STRIPE_SECRET_KEY || '').trim();
            if (!stripeKey) {
                return sendError(res, 'Stripe is not configured on this server.', 503);
            }
            const sessionId = String(req.query?.session_id || '').trim();
            if (!sessionId) {
                return sendError(res, 'session_id is required', 400);
            }
            const stripeRes = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
                headers: { Authorization: `Bearer ${stripeKey}` }
            });
            const stripeData = await stripeRes.json();
            if (!stripeRes.ok) {
                return sendError(res, stripeData?.error?.message || 'Failed to verify Stripe session', stripeRes.status);
            }
            return sendSuccess(res, {
                provider: 'stripe',
                sessionId: stripeData.id,
                paymentStatus: stripeData.payment_status,
                status: stripeData.status,
                amountTotal: (stripeData.amount_total || 0) / 100,
                currency: String(stripeData.currency || 'eur').toUpperCase()
            }, 'Stripe session verified');
        } catch (error) {
            console.error('[Payment Controller] Stripe Verify Error:', error);
            return sendError(res, 'Failed to verify Stripe session', 500);
        }
    }
};

module.exports = paymentController;
