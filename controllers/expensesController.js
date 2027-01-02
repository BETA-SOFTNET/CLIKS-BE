const db = require('../db/connection');
const { sendSuccess, sendError } = require('../utils/response');
const { getEffectiveBranchId, getBranchSqlCondition } = require('../utils/branchHelper');
const { autoSyncAllUserPurchaseBills } = require('../utils/purchaseExpenseSync');
const fs = require('fs');
const path = require('path');
const { isS3Configured, uploadBase64FileToS3 } = require('../utils/s3Storage');
const { recordUserStorageFile, getByteLengthFromData } = require('../utils/storageUsageHelper');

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

const initTableAndColumns = async () => {
    try {
        const dbType = process.env.DB_TYPE || 'sqlite';
        const idType = dbType === 'postgres' ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
        await db.prepare(`
            CREATE TABLE IF NOT EXISTS expenses (
                id ${idType},
                user_id INTEGER,
                account_id INTEGER,
                category TEXT,
                amount REAL,
                description TEXT,
                date TEXT,
                is_recurring INTEGER,
                created_at TEXT,
                updated_at TEXT
            )
        `).run();
        
        await db.prepare(`
            CREATE TABLE IF NOT EXISTS department_team_members (
                id ${idType},
                department_id INTEGER NOT NULL,
                employee_id TEXT NOT NULL,
                employee_name TEXT NOT NULL,
                salary REAL,
                allocated_budget REAL,
                spent REAL DEFAULT 0,
                created_at TEXT,
                updated_at TEXT
            )
        `).run();
    } catch (e) {
        console.error('[Expenses Controller Init Error] Table creation:', e.message);
    }

    const columns = [
        'expense_number',
        'expense_date',
        'expense_status',
        'category_name',
        'subcategory',
        'payee_name',
        'payee_phone',
        'payee_gstin',
        'expense_amount',
        'gst_percentage',
        'subtotal',
        'tax_amount',
        'payment_mode',
        'transaction_reference',
        'input_tax_credit',
        'employee_name',
        'travel_expense',
        'claim_amount',
        'reimbursement_status',
        'approval_by',
        'is_claim',
        'budget_limit',
        'spent_amount',
        'alert_status',
        'is_budget',
        'is_blocked',
        'recurring_type',
        'next_due_date',
        'auto_create',
        'recurring_status',
        'receipt',
        'subscription_name',
        'time',
        'team_members',
        'branch_id',
        'branch_name',
        'budget_month',
        'carry_forward',
        'proof_file_path',
        'proof_file_name',
        'proof_file_type',
        'proof_timestamp'
    ];
    for (const col of columns) {
        try {
            await db.prepare(`ALTER TABLE expenses ADD COLUMN ${col} TEXT`).run();
        } catch (e) {
            // Column already exists
        }
    }

    // Auto-fix historical Rent records where ITC was erroneously auto-marked as 'Eligible (ITC Claimed)'
    try {
        await db.prepare(`
            UPDATE expenses 
            SET input_tax_credit = 'Ineligible (Blocked Sec 17(5))' 
            WHERE LOWER(TRIM(category_name)) = 'rent' 
            AND (input_tax_credit LIKE '%Eligible%' OR input_tax_credit IS NULL)
        `).run();
    } catch (e) {}

    // Sanitize any corrupted astronomical numbers
    try {
        await db.prepare(`
            UPDATE expenses 
            SET expense_amount = '0.0', amount = 0, subtotal = '0.0', tax_amount = '0.0' 
            WHERE CAST(expense_amount AS REAL) > 100000000000 OR amount > 100000000000
        `).run();
    } catch (e) {}
};
initTableAndColumns();

const advanceDate = (dateStr, frequency) => {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    const freq = String(frequency).toLowerCase();
    if (freq.includes('quarter')) {
        d.setMonth(d.getMonth() + 3);
    } else if (freq.includes('year')) {
        d.setFullYear(d.getFullYear() + 1);
    } else {
        d.setMonth(d.getMonth() + 1);
    }
    return d.toISOString().split('T')[0];
};

async function autoPostDueRecurringExpenses(userId) {
    try {
        const todayStr = new Date().toISOString().split('T')[0];
        const subscriptions = await db.prepare(`
            SELECT * FROM expenses 
            WHERE user_id = ? AND is_recurring = 1 
            AND auto_create = 'Active' AND recurring_status = 'Active'
        `).all(userId);

        const now = new Date().toISOString();

        for (const sub of subscriptions) {
            if (!sub.next_due_date) continue;
            let currentDue = sub.next_due_date;
            
            while (currentDue <= todayStr) {
                const expNum = `EXP-AUTO-${Date.now().toString().slice(-4)}-${Math.floor(1000 + Math.random() * 9000)}`;
                const amt = parseFloat(sub.expense_amount) || 0;
                
                // 1. Insert into expenses table
                await db.prepare(`
                    INSERT INTO expenses (
                        user_id, expense_number, expense_date, expense_status, category_name, subcategory,
                        payee_name, expense_amount, amount, subtotal, tax_amount, payment_mode, transaction_reference, 
                        is_claim, is_budget, is_recurring, created_at, updated_at
                    ) VALUES (?, ?, ?, 'paid', ?, ?, ?, ?, ?, ?, 0, 'UPI', 'AUTO-POSTED', 'false', 'false', 0, ?, ?)
                `).run(
                    userId, expNum, currentDue, sub.category_name || 'General', sub.subscription_name || 'Recurring Subscription',
                    sub.payee_name || 'Vendor', amt, amt, amt, now, now
                );

                // 2. Sync to accounting ledger
                await db.prepare(`
                    INSERT INTO accounting (
                        user_id, entry_type, date, amount, category, mode, notes, status, created_at, updated_at
                    ) VALUES (?, 'expense', ?, ?, ?, 'UPI / Razorpay', ?, 'posted', ?, ?)
                `).run(
                    userId, currentDue, amt, sub.category_name || 'Office spent', 
                    `Recurring: ${sub.subscription_name || 'Subscription'}`, now, now
                );

                currentDue = advanceDate(currentDue, sub.recurring_type);
            }

            if (currentDue !== sub.next_due_date) {
                await db.prepare(`
                    UPDATE expenses SET next_due_date = ?, updated_at = ? 
                    WHERE id = ? AND user_id = ?
                `).run(currentDue, now, sub.id, userId);
            }
        }
    } catch (err) {
        console.error('[autoPostDueRecurringExpenses] error:', err);
    }
}

async function createExpenseForClaim(claimId, userId, paymentMode, paymentDate) {
    const ref = `REIMB-CLAIM-${claimId}`;
    const exists = await db.prepare("SELECT id FROM expenses WHERE user_id = ? AND transaction_reference = ? AND is_claim = 'false'").get(userId, ref);
    if (exists) return;

    const claim = await db.prepare("SELECT * FROM expenses WHERE id = ? AND user_id = ?").get(claimId, userId);
    if (!claim) return;

    const now = new Date().toISOString();
    const amt = parseFloat(claim.claim_amount) || 0;
    const expNum = `EXP-REIMB-${Date.now().toString().slice(-4)}-${Math.floor(1000 + Math.random() * 9000)}`;
    const finalMode = paymentMode || 'UPI / Razorpay';
    const finalDate = paymentDate || claim.date || now.split('T')[0];

    // 1. Create expense row in expenses table (is_claim = 'false')
    await db.prepare(`
        INSERT INTO expenses (
            user_id, expense_number, expense_date, expense_status, category_name, subcategory,
            payee_name, expense_amount, amount, subtotal, tax_amount, payment_mode, transaction_reference,
            is_claim, is_budget, is_recurring, created_at, updated_at
        ) VALUES (?, ?, ?, 'paid', 'Staff Welfare & Reimbursement', ?, ?, ?, ?, ?, 0, ?, ?, 'false', 'false', 0, ?, ?)
    `).run(userId, expNum, finalDate, claim.travel_expense || '', claim.employee_name || '', amt, amt, amt, finalMode, ref, now, now);

    // 2. Create accounting entry to register the expense and reduce selected Cash/Bank balance
    await db.prepare(`
        INSERT INTO accounting (
            user_id, entry_type, date, amount, category, mode, notes, status, created_at, updated_at
        ) VALUES (?, 'expense', ?, ?, 'Staff Welfare & Reimbursement', ?, ?, 'posted', ?, ?)
    `).run(userId, finalDate, amt, finalMode, `Staff claim reimbursement: ${claim.employee_name || ''} - ${claim.travel_expense || ''}`, now, now);
}

const expensesController = {
    // 1. Expense Registry & Filters
    getExpenses: async (req, res) => {
        const { category, status, payment_mode, date, q } = req.query;
        try {
            await autoPostDueRecurringExpenses(req.user.id);
            try {
                await autoSyncAllUserPurchaseBills(req.user.id);
            } catch (syncErr) {
                console.warn('[Expense GET] Purchase bills auto-sync non-fatal warning:', syncErr.message);
            }

            const branchId = getEffectiveBranchId(req);
            let branchInfo = null;
            if (branchId) {
                branchInfo = await db.prepare("SELECT id, name, is_main_branch FROM branches WHERE id = ? AND user_id = ?").get(branchId, req.user.id);
            }
            const isMainBranch = Boolean(branchInfo?.is_main_branch === 1 || branchInfo?.is_main_branch === true || branchInfo?.is_main_branch === '1');
            const { clause: expBranchClause, params: expBranchParams } = getBranchSqlCondition(branchId, isMainBranch);

            let sql = `SELECT * FROM expenses WHERE user_id = ? AND (is_claim IS NULL OR is_claim = 'false') AND (is_budget IS NULL OR is_budget = 'false')${expBranchClause}`;
            const params = [req.user.id, ...expBranchParams];

            if (category) {
                sql += " AND category_name = ?";
                params.push(category);
            }
            if (status) {
                sql += " AND expense_status = ?";
                params.push(status);
            }
            if (payment_mode) {
                sql += " AND payment_mode = ?";
                params.push(payment_mode);
            }
            if (date) {
                sql += " AND expense_date = ?";
                params.push(date);
            }
            if (q) {
                sql += " AND (payee_name LIKE ? OR category_name LIKE ?)";
                params.push(`%${q}%`, `%${q}%`);
            }

            sql += " ORDER BY id DESC";
            const list = await db.prepare(sql).all(...params);
            return sendSuccess(res, list, 'Expenses retrieved successfully');
        } catch (error) {
            console.error('[Expense GET] Error:', error);
            return sendError(res, 'Retrieve failed', 500);
        }
    },

    createExpense: async (req, res) => {
        const { 
            category_name, subcategory, payee_name, expense_amount, gst_percentage, 
            payment_mode, transaction_reference, expense_date, amount_type, itc_eligibility 
        } = req.body;
        try {
            const branchId = req.body.branch_id ? parseInt(req.body.branch_id) : getEffectiveBranchId(req);
            let branchName = req.body.branch_name || '';
            if (branchId && !branchName) {
                try {
                    const b = await db.prepare('SELECT name FROM branches WHERE id = ?').get(branchId);
                    if (b) branchName = b.name;
                } catch(e) {}
            }

            const now = new Date().toISOString();
            const expNum = `EXP-2026-${Date.now().toString().slice(-3)}`;
            const rawAmt = parseFloat(expense_amount) || 0;
            if (!isFinite(rawAmt) || rawAmt < 0 || rawAmt > 9999999999) {
                return sendError(res, 'Expense amount is invalid or exceeds maximum allowed limit (₹999 Crore).', 400);
            }
            const gst = parseFloat(gst_percentage) || 0;

            let sub = req.body.subtotal !== undefined ? parseFloat(req.body.subtotal) : null;
            let tax = req.body.tax_amount !== undefined ? parseFloat(req.body.tax_amount) : null;
            let amt = rawAmt;

            if (sub === null || tax === null) {
                if (gst > 0) {
                    if (amount_type === 'inclusive') {
                        amt = rawAmt;
                        sub = Math.round((rawAmt / (1 + gst / 100)) * 100) / 100;
                        tax = Math.round((amt - sub) * 100) / 100;
                    } else {
                        // Exclusive (Base + GST added)
                        sub = rawAmt;
                        tax = Math.round((rawAmt * (gst / 100)) * 100) / 100;
                        amt = Math.round((sub + tax) * 100) / 100;
                    }
                } else {
                    sub = rawAmt;
                    tax = 0;
                    amt = rawAmt;
                }
            } else {
                amt = Math.round((sub + tax) * 100) / 100;
            }

            // Determine ITC eligibility
            let itc = req.body.input_tax_credit;
            if (!itc) {
                if (gst > 0) {
                    const catLower = (category_name || '').trim().toLowerCase();
                    const isExplicitIneligible = itc_eligibility === 'ineligible' || 
                        catLower === 'rent' || 
                        catLower.includes('food') || 
                        catLower.includes('catering') || 
                        catLower.includes('welfare') || 
                        catLower.includes('personal');

                    if (isExplicitIneligible) {
                        itc = 'Ineligible (Blocked Sec 17(5))';
                    } else {
                        itc = 'Eligible (ITC Claimed)';
                    }
                } else {
                    itc = 'Not Applicable';
                }
            }

            const finalDate = expense_date || now.split('T')[0];

            let proofPath = req.body.proof_file_path || null;
            let proofName = req.body.proof_file_name || null;
            let proofType = req.body.proof_file_type || null;
            let proofTimestamp = now;

            if (req.body.file_data && req.body.file_name) {
                try {
                    const ext = path.extname(req.body.file_name) || '.bin';
                    const s3Url = isS3Configured()
                        ? await uploadBase64FileToS3({ fileData: req.body.file_data, fileName: req.body.file_name, userId: req.user?.id || 'common', folder: 'expenses' }).catch(() => null)
                        : null;
                    if (s3Url) {
                        proofPath = s3Url;
                    } else {
                        const base64Data = req.body.file_data.replace(/^data:.*?;base64,/, '');
                        const safeFilename = `${Date.now()}_${path.basename(req.body.file_name).replace(/[^a-zA-Z0-9.-]/g, '_')}`;
                        const uploadDir = path.join(__dirname, '../uploads');
                        if (!fs.existsSync(uploadDir)) {
                            fs.mkdirSync(uploadDir, { recursive: true });
                        }
                        const filePath = path.join(uploadDir, safeFilename);
                        fs.writeFileSync(filePath, base64Data, 'base64');
                        proofPath = `/uploads/${safeFilename}`;
                    }
                    proofName = req.body.file_name;
                    proofType = ext.replace('.', '').toUpperCase();
                    await recordUserStorageFile({
                        userId: req.user?.id,
                        userEmail: req.user?.email,
                        fileName: proofName,
                        fileType: proofType,
                        fileSize: getByteLengthFromData(req.body.file_data),
                        storagePath: proofPath,
                        moduleName: 'expenses'
                    });
                } catch (err) {
                    console.error('[Expense Bill Upload] File upload error:', err);
                }
            }

            const receiptVal = req.body.receipt || proofName || null;

            const result = await db.prepare(`
                INSERT INTO expenses (
                    user_id, amount, expense_number, expense_date, expense_status, category_name, subcategory,
                    payee_name, payee_phone, payee_gstin, expense_amount, gst_percentage, subtotal, tax_amount,
                    payment_mode, transaction_reference, input_tax_credit, created_at, updated_at, description,
                    branch_id, branch_name, proof_file_path, proof_file_name, proof_file_type, proof_timestamp, receipt
                ) VALUES (?, ?, ?, ?, 'paid', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                req.user.id, amt, expNum, finalDate, category_name || 'General', subcategory || '',
                payee_name || '', '', '', amt, gst, sub, tax, payment_mode || 'UPI', transaction_reference || `TXN-${Date.now().toString().slice(-6)}`,
                itc, now, now, subcategory || '',
                branchId || null, branchName || '',
                proofPath, proofName, proofType, proofTimestamp, receiptVal
            );

            const inserted = await db.prepare('SELECT * FROM expenses WHERE id = ?').get(result.lastInsertRowid);
            
            const normalizedMode = normalizePaymentMode(payment_mode);
            await db.prepare(`
                INSERT INTO accounting (user_id, entry_type, date, amount, category, mode, notes, status, created_at, updated_at, branch_id, branch_name)
                VALUES (?, 'expense', ?, ?, ?, ?, ?, 'posted', ?, ?, ?, ?)
            `).run(req.user.id, finalDate, amt, category_name || 'General', normalizedMode, subcategory ? `Expense #${expNum} - ${subcategory}` : `Expense #${expNum}`, now, now, branchId || null, branchName || '');

            return sendSuccess(res, inserted, 'Expense recorded successfully', 201);
        } catch (error) {
            console.error('[Expense] Error:', error);
            return sendError(res, 'Record failed', 500);
        }
    },

    getExpense: async (req, res) => {
        try {
            const row = await db.prepare('SELECT * FROM expenses WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
            if (!row) return sendError(res, 'Expense not found', 404);
            return sendSuccess(res, row);
        } catch (error) {
            return sendError(res, 'Retrieve failed', 500);
        }
    },

    updateExpense: async (req, res) => {
        try {
            return sendSuccess(res, req.body, 'Expense updated');
        } catch (error) {
            return sendError(res, 'Update failed', 500);
        }
    },

    deleteExpense: async (req, res) => {
        try {
            const exp = await db.prepare('SELECT expense_number FROM expenses WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
            if (exp) {
                await db.prepare("DELETE FROM accounting WHERE user_id = ? AND notes = ?").run(req.user.id, `Expense #${exp.expense_number}`);
            }
            await db.prepare('DELETE FROM expenses WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
            return sendSuccess(res, null, 'Expense deleted');
        } catch (error) {
            return sendError(res, 'Delete failed', 500);
        }
    },

    // 2. Categories
    createCategory: async (req, res) => {
        return sendSuccess(res, req.body, 'Category added');
    },
    getCategories: async (req, res) => {
        return sendSuccess(res, ['Rent', 'Electricity', 'Internet', 'Salary', 'Fuel'], 'Categories retrieved');
    },
    updateCategory: async (req, res) => {
        return sendSuccess(res, req.body, 'Category updated');
    },
    deleteCategory: async (req, res) => {
        return sendSuccess(res, null, 'Category deleted');
    },

    // 3. Payments
    createPayment: async (req, res) => {
        return sendSuccess(res, req.body, 'Payment processed');
    },
    getPayments: async (req, res) => {
        return sendSuccess(res, [], 'Payments retrieved');
    },

    // 4. Attachments
    addAttachment: async (req, res) => {
        return sendSuccess(res, req.body, 'Attachment uploaded');
    },
    getAttachments: async (req, res) => {
        return sendSuccess(res, [], 'Attachments retrieved');
    },
    deleteAttachment: async (req, res) => {
        return sendSuccess(res, null, 'Attachment deleted');
    },

    // 5. Notes / Tags
    addNotes: async (req, res) => {
        return sendSuccess(res, req.body, 'Notes added');
    },
    getNotes: async (req, res) => {
        return sendSuccess(res, [], 'Notes retrieved');
    },
    addTags: async (req, res) => {
        return sendSuccess(res, req.body, 'Tags added');
    },
    getTags: async (req, res) => {
        return sendSuccess(res, [], 'Tags retrieved');
    },

    // 6. Approval Queue
    approveExpense: async (req, res) => {
        try {
            const now = new Date().toISOString();
            const userId = (req.user && req.user.id) ? req.user.id : 1;
            const approver = req.user?.username || req.user?.email || 'Business Manager';
            const rawId = req.params.id;
            const cleanIdStr = String(rawId).replace(/^CLM-\d+-/i, '').replace(/^CLM-/i, '').replace(/^0+/, '');
            const numId = parseInt(cleanIdStr, 10);
            const targetId = isNaN(numId) ? rawId : numId;
            
            let result = await db.prepare("UPDATE expenses SET reimbursement_status = 'Approved', approval_by = ?, updated_at = ? WHERE (id = ? OR id = ?) AND user_id = ?").run(approver, now, rawId, targetId, userId);
            
            // If user_id didn't match (e.g. claim belongs to business staff/branch), update directly by ID
            if (!result || result.changes === 0) {
                result = await db.prepare("UPDATE expenses SET reimbursement_status = 'Approved', approval_by = ?, updated_at = ? WHERE id = ? OR id = ?").run(approver, now, rawId, targetId);
            }
            
            return sendSuccess(res, null, 'Reimbursement approved');
        } catch (error) {
            console.error('[Expense Claim] Approve Error:', error);
            return sendError(res, 'Approval failed', 500);
        }
    },
    rejectExpense: async (req, res) => {
        const { reason } = req.body;
        try {
            const now = new Date().toISOString();
            const userId = (req.user && req.user.id) ? req.user.id : 1;
            const rawId = req.params.id;
            const cleanIdStr = String(rawId).replace(/^CLM-\d+-/i, '').replace(/^CLM-/i, '').replace(/^0+/, '');
            const numId = parseInt(cleanIdStr, 10);
            const targetId = isNaN(numId) ? rawId : numId;
            let result;
            if (reason) {
                result = await db.prepare("UPDATE expenses SET reimbursement_status = 'Rejected', description = ?, updated_at = ? WHERE (id = ? OR id = ?) AND user_id = ?").run(reason, now, rawId, targetId, userId);
                if (!result || result.changes === 0) {
                    result = await db.prepare("UPDATE expenses SET reimbursement_status = 'Rejected', description = ?, updated_at = ? WHERE id = ? OR id = ?").run(reason, now, rawId, targetId);
                }
            } else {
                result = await db.prepare("UPDATE expenses SET reimbursement_status = 'Rejected', updated_at = ? WHERE (id = ? OR id = ?) AND user_id = ?").run(now, rawId, targetId, userId);
                if (!result || result.changes === 0) {
                    result = await db.prepare("UPDATE expenses SET reimbursement_status = 'Rejected', updated_at = ? WHERE id = ? OR id = ?").run(now, rawId, targetId);
                }
            }
            return sendSuccess(res, null, 'Reimbursement rejected');
        } catch (error) {
            console.error('[Expense Claim] Reject Error:', error);
            return sendError(res, 'Rejection failed', 500);
        }
    },
    payExpenseClaim: async (req, res) => {
        const { paymentMode, paymentDate } = req.body;
        try {
            const now = new Date().toISOString();
            const finalDate = paymentDate || now.split('T')[0];
            const userId = (req.user && req.user.id) ? req.user.id : 1;
            const rawId = req.params.id;
            const cleanIdStr = String(rawId).replace(/^CLM-\d+-/i, '').replace(/^CLM-/i, '').replace(/^0+/, '');
            const numId = parseInt(cleanIdStr, 10);
            const targetId = isNaN(numId) ? rawId : numId;

            let result = await db.prepare("UPDATE expenses SET reimbursement_status = 'Paid', expense_date = ?, updated_at = ? WHERE (id = ? OR id = ?) AND user_id = ?").run(finalDate, now, rawId, targetId, userId);
            if (!result || result.changes === 0) {
                result = await db.prepare("UPDATE expenses SET reimbursement_status = 'Paid', expense_date = ?, updated_at = ? WHERE id = ? OR id = ?").run(finalDate, now, rawId, targetId);
            }
            await createExpenseForClaim(targetId, userId, paymentMode, finalDate);
            return sendSuccess(res, null, 'Reimbursement marked as Paid');
        } catch (error) {
            console.error('[Expense Claim] Pay Error:', error);
            return sendError(res, 'Pay claim failed', 500);
        }
    },

    // 7. Reimbursements claims
    reimburseExpense: async (req, res) => {
        const { 
            employee_name, 
            employee_code,
            department,
            travel_expense, 
            claim_amount, 
            receipt, 
            date, 
            time,
            proof_file_path,
            proof_file_name,
            proof_file_type,
            proof_timestamp,
            file_data,
            file_name
        } = req.body;
        try {
            const targetUserId = (req.user && req.user.id) ? req.user.id : 1;
            
            // Resolve employee name flexibly
            let empName = employee_name || req.body.staff_name || req.body.staffName || req.body.employeeName;
            const staffLookupId = req.body.staff_id || req.body.employee_id || req.body.staffId;
            if ((!empName || !empName.trim()) && staffLookupId) {
                try {
                    const emp = await db.prepare("SELECT * FROM employees WHERE id = ?").get(staffLookupId);
                    if (emp) {
                        empName = `${emp.first_name || ''} ${emp.last_name || ''}`.trim() || emp.name;
                    }
                } catch (e) {}
            }
            if (!empName || !empName.trim()) {
                empName = 'Employee';
            }

            let empCode = employee_code ? String(employee_code).trim() : '';
            if (!empCode && empName) {
                try {
                    const emp = await db.prepare("SELECT id FROM employees WHERE user_id = ? AND LOWER(name) LIKE ? LIMIT 1")
                        .get(targetUserId, `%${empName.toLowerCase()}%`);
                    if (emp) {
                        empCode = `CLK-00${emp.id}`;
                    }
                } catch (e) {}
            }

            if (!empCode) {
                empCode = 'CLK-001';
            }

            const now = new Date().toISOString();
            const val = parseFloat(claim_amount !== undefined && claim_amount !== '' ? claim_amount : (req.body.amount || 0)) || 0;
            const finalTravel = travel_expense || req.body.category || req.body.claim_type || req.body.claimType || req.body.description || req.body.notes || 'Staff Reimbursement';
            const finalDate = date || req.body.expense_date || req.body.claim_date || req.body.claimDate || now.split('T')[0];
            const finalTime = time || now.split('T')[1].slice(0, 5);

            let uploadedFiles = [];
            
            // Support multiple files array
            if (req.body.files && Array.isArray(req.body.files)) {
                for (const file of req.body.files) {
                    if (file.file_data && file.file_name) {
                        try {
                            const ext = path.extname(file.file_name) || '.bin';
                            let resolvedPath = isS3Configured()
                                ? await uploadBase64FileToS3({ fileData: file.file_data, fileName: file.file_name, userId: req.user?.id || 'common', folder: 'expenses' }).catch(() => null)
                                : null;
                            if (!resolvedPath) {
                                const base64Data = file.file_data.replace(/^data:.*?;base64,/, '');
                                const safeFilename = `${Date.now()}_${Math.floor(Math.random() * 1000)}_${path.basename(file.file_name).replace(/[^a-zA-Z0-9.-]/g, '_')}`;
                                const uploadDir = path.join(__dirname, '../uploads');
                                if (!fs.existsSync(uploadDir)) {
                                    fs.mkdirSync(uploadDir, { recursive: true });
                                }
                                const filePath = path.join(uploadDir, safeFilename);
                                fs.writeFileSync(filePath, base64Data, 'base64');
                                resolvedPath = `/uploads/${safeFilename}`;
                            }
                            uploadedFiles.push({
                                path: resolvedPath,
                                name: file.file_name,
                                type: ext.replace('.', '').toUpperCase(),
                                timestamp: now
                            });
                            await recordUserStorageFile({
                                userId: req.user?.id,
                                userEmail: req.user?.email,
                                fileName: file.file_name,
                                fileType: ext.replace('.', '').toUpperCase(),
                                fileSize: getByteLengthFromData(file.file_data),
                                storagePath: resolvedPath,
                                moduleName: 'expenses'
                            });
                        } catch (err) {
                            console.error('[Expense Reimburse] Multi-file upload error:', err);
                        }
                    } else if (file.proof_file_path || file.path) {
                        uploadedFiles.push({
                            path: file.proof_file_path || file.path,
                            name: file.proof_file_name || file.name || 'receipt',
                            type: file.proof_file_type || file.type || 'image',
                            timestamp: file.proof_timestamp || file.timestamp || now
                        });
                    }
                }
            } else if (file_data && file_name) {
                // Backward compatibility for single file
                try {
                    const ext = path.extname(file_name) || '.bin';
                    let resolvedPath = isS3Configured()
                        ? await uploadBase64FileToS3({ fileData: file_data, fileName: file_name, userId: req.user?.id || 'common', folder: 'expenses' }).catch(() => null)
                        : null;
                    if (!resolvedPath) {
                        const base64Data = file_data.replace(/^data:.*?;base64,/, '');
                        const safeFilename = `${Date.now()}_${path.basename(file_name).replace(/[^a-zA-Z0-9.-]/g, '_')}`;
                        const uploadDir = path.join(__dirname, '../uploads');
                        if (!fs.existsSync(uploadDir)) {
                            fs.mkdirSync(uploadDir, { recursive: true });
                        }
                        const filePath = path.join(uploadDir, safeFilename);
                        fs.writeFileSync(filePath, base64Data, 'base64');
                        resolvedPath = `/uploads/${safeFilename}`;
                    }
                    uploadedFiles.push({
                        path: resolvedPath,
                        name: file_name,
                        type: ext.replace('.', '').toUpperCase(),
                        timestamp: now
                    });
                    await recordUserStorageFile({
                        userId: req.user?.id,
                        userEmail: req.user?.email,
                        fileName: file_name,
                        fileType: ext.replace('.', '').toUpperCase(),
                        fileSize: getByteLengthFromData(file_data),
                        storagePath: resolvedPath,
                        moduleName: 'expenses'
                    });
                } catch (err) {
                    console.error('[Expense Reimburse] File upload error:', err);
                }
            }

            const firstFile = uploadedFiles[0] || {};
            const proof_files_json = uploadedFiles.length > 0 ? JSON.stringify(uploadedFiles) : null;

            let finalReceipt = receipt || req.body.receipt_url || req.body.receiptUrl || null;
            if (Array.isArray(req.body.receipts) && req.body.receipts.length > 0) {
                finalReceipt = req.body.receipts.filter(Boolean).join(', ') || finalReceipt;
            }

            const result = await db.prepare(`
                INSERT INTO expenses (
                    user_id, amount, employee_name, employee_code, department, travel_expense, claim_amount, reimbursement_status, is_claim, receipt, date, time, 
                    proof_file_path, proof_file_name, proof_file_type, proof_timestamp, proof_files, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'Pending Approval', 'true', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                targetUserId, 
                val, 
                empName, 
                empCode || 'CLK-001',
                department || req.body.department_name || null,
                finalTravel, 
                val, 
                finalReceipt || null, 
                finalDate, 
                finalTime, 
                firstFile.path || null,
                firstFile.name || null,
                firstFile.type || null,
                firstFile.timestamp || null,
                proof_files_json || null,
                now, 
                now
            );

            const inserted = await db.prepare('SELECT * FROM expenses WHERE id = ?').get(result.lastInsertRowid);
            return sendSuccess(res, inserted, 'Reimbursement claim lodged successfully', 201);
        } catch (error) {
            console.error('[Expense Reimburse] Error:', error);
            return sendError(res, 'Lodge claim failed', 500);
        }
    },
    getReimbursements: async (req, res) => {
        try {
            const userId = (req.user && req.user.id) ? req.user.id : 1;
            const list = await db.prepare("SELECT * FROM expenses WHERE user_id = ? AND is_claim = 'true' ORDER BY id DESC").all(userId);
            return sendSuccess(res, list, 'Reimbursements claims retrieved');
        } catch (error) {
            return sendError(res, 'Retrieve claims failed', 500);
        }
    },

    // 8. Recurrings
    createRecurring: async (req, res) => {
        const { subscription_name, payee_name, category_name, expense_amount, recurring_type, next_due_date, auto_create, recurring_status } = req.body;
        try {
            const now = new Date().toISOString();
            const amt = parseFloat(expense_amount) || 0;
            const result = await db.prepare(`
                INSERT INTO expenses (
                    user_id, subscription_name, payee_name, category_name, expense_amount, amount,
                    recurring_type, next_due_date, auto_create, recurring_status, is_recurring, is_claim, is_budget, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'false', 'false', ?, ?)
            `).run(
                req.user.id, subscription_name || '', payee_name || '', category_name || 'General', amt, amt,
                recurring_type || 'monthly', next_due_date || now.split('T')[0], auto_create || 'Active', recurring_status || 'Active',
                now, now
            );

            const inserted = await db.prepare('SELECT * FROM expenses WHERE id = ?').get(result.lastInsertRowid);
            return sendSuccess(res, inserted, 'Recurring expense created', 201);
        } catch (error) {
            console.error('[Expense Recurring] Create Error:', error);
            return sendError(res, 'Create recurring subscription failed', 500);
        }
    },
    getRecurrings: async (req, res) => {
        try {
            await autoPostDueRecurringExpenses(req.user.id);

            const list = await db.prepare("SELECT * FROM expenses WHERE user_id = ? AND is_recurring = 1 ORDER BY id DESC").all(req.user.id);
            return sendSuccess(res, list, 'Recurring automations retrieved');
        } catch (error) {
            console.error('[Expense Recurring] Get Error:', error);
            return sendError(res, 'Retrieve recurrings failed', 500);
        }
    },
    updateRecurring: async (req, res) => {
        const { id } = req.params;
        const { subscription_name, payee_name, category_name, expense_amount, recurring_type, next_due_date, auto_create, recurring_status } = req.body;
        try {
            const now = new Date().toISOString();
            const amt = parseFloat(expense_amount) || 0;
            await db.prepare(`
                UPDATE expenses SET 
                    subscription_name = ?, payee_name = ?, category_name = ?, expense_amount = ?, amount = ?,
                    recurring_type = ?, next_due_date = ?, auto_create = ?, recurring_status = ?, updated_at = ?
                WHERE id = ? AND user_id = ? AND is_recurring = 1
            `).run(
                subscription_name, payee_name, category_name, amt, amt,
                recurring_type, next_due_date, auto_create, recurring_status, now,
                id, req.user.id
            );
            const updated = await db.prepare('SELECT * FROM expenses WHERE id = ?').get(id);
            return sendSuccess(res, updated, 'Recurring expense updated');
        } catch (error) {
            console.error('[Expense Recurring] Update Error:', error);
            return sendError(res, 'Update recurring subscription failed', 500);
        }
    },
    deleteRecurring: async (req, res) => {
        const { id } = req.params;
        try {
            await db.prepare("DELETE FROM expenses WHERE id = ? AND user_id = ? AND is_recurring = 1").run(id, req.user.id);
            return sendSuccess(res, null, 'Recurring expense deleted');
        } catch (error) {
            console.error('[Expense Recurring] Delete Error:', error);
            return sendError(res, 'Delete recurring subscription failed', 500);
        }
    },

    sendRecurringReminder: async (req, res) => {
        const { id } = req.params;
        const { channel } = req.body || {}; // 'whatsapp' | 'email' | 'both'
        try {
            const sub = await db.prepare("SELECT * FROM expenses WHERE id = ? AND user_id = ? AND is_recurring = 1").get(id, req.user.id);
            if (!sub) return sendError(res, 'Recurring subscription not found', 404);

            const user = await db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);
            const userEmail = (user && user.email) || '';
            const userPhone = (user && user.phone) || '';
            const bizName = (user && (user.business_name || user.username)) || 'Business';

            const amountFormatted = `₹${parseFloat(sub.amount || 0).toLocaleString('en-IN')}`;
            const dueDate = sub.next_due_date || 'N/A';
            const todayStr = new Date().toISOString().split('T')[0];
            const isOverdue = dueDate !== 'N/A' && dueDate < todayStr;

            const messageText = `*${isOverdue ? '⚠️ Overdue Recurring Expense Alert' : '🔔 Recurring Expense Reminder'}*\n\n` +
                `*Business:* ${bizName}\n` +
                `*Subscription / Bill:* ${sub.subscription_name || 'Recurring Bill'} (#REC-${sub.id})\n` +
                `*Vendor / Payee:* ${sub.payee_name || 'N/A'}\n` +
                `*Category:* ${sub.category_name || 'N/A'}\n` +
                `*Amount:* ${amountFormatted}\n` +
                `*Due Date:* ${dueDate} ${isOverdue ? '(EXCEEDED)' : ''}\n\n` +
                `Please review your pending company commitments on CLIKS Business Finance.`;

            const cleanPhone = String(userPhone || '').replace(/\D/g, '');
            const targetPhone = cleanPhone.length === 10 ? `91${cleanPhone}` : cleanPhone;
            const whatsappUrl = `https://wa.me/${targetPhone}?text=${encodeURIComponent(messageText)}`;

            // Log/dispatch email notification if channel is email or both
            if (channel === 'email' || channel === 'both') {
                try {
                    const emailService = require('../utils/emailService');
                    if (emailService && emailService.sendEmail && userEmail) {
                        await emailService.sendEmail({
                            to: userEmail,
                            subject: `${isOverdue ? '[OVERDUE] ' : '[REMINDER] '}Recurring Expense: ${sub.subscription_name || 'Bill'} (${amountFormatted})`,
                            text: messageText,
                            html: `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; padding: 24px; color: #1E293B; max-width: 600px; border: 1px solid #E2E8F0; border-radius: 12px;">
                                <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 16px;">
                                    <h2 style="color: ${isOverdue ? '#DC2626' : '#7C3AED'}; margin: 0; font-size: 1.25rem;">${isOverdue ? '⚠️ Overdue Recurring Expense Alert' : '🔔 Recurring Expense Reminder'}</h2>
                                </div>
                                <p style="font-size: 0.9rem; color: #475569; margin: 0 0 16px 0;">This is an automated notification for your recurring company expense commitment.</p>
                                <div style="background: #F8FAFC; padding: 16px; border-radius: 8px; border: 1px solid #E2E8F0; font-size: 0.88rem; line-height: 1.6;">
                                    <p style="margin: 0 0 6px 0;"><strong>Business:</strong> ${bizName}</p>
                                    <p style="margin: 0 0 6px 0;"><strong>Subscription / Bill:</strong> ${sub.subscription_name || 'Recurring Bill'} (#REC-${sub.id})</p>
                                    <p style="margin: 0 0 6px 0;"><strong>Vendor / Payee:</strong> ${sub.payee_name || 'N/A'}</p>
                                    <p style="margin: 0 0 6px 0;"><strong>Category:</strong> ${sub.category_name || 'N/A'}</p>
                                    <p style="margin: 0 0 6px 0;"><strong>Amount:</strong> <span style="font-size: 1.1em; font-weight: bold; color: #7C3AED;">${amountFormatted}</span></p>
                                    <p style="margin: 0;"><strong>Due Date:</strong> <span style="color: ${isOverdue ? '#DC2626' : '#1E293B'}; font-weight: bold;">${dueDate} ${isOverdue ? '(EXCEEDED)' : ''}</span></p>
                                </div>
                                <p style="margin: 16px 0 0 0; font-size: 0.75rem; color: #94A3B8; text-align: center;">Digitally generated by CLIKS Business Finance</p>
                            </div>`
                        });
                    }
                } catch (mailErr) {
                    console.warn('[Expense Reminder] Email dispatch warning:', mailErr.message);
                }
            }

            return sendSuccess(res, {
                id: sub.id,
                whatsapp_url: whatsappUrl,
                message: messageText,
                is_overdue: isOverdue,
                recipient_email: userEmail,
                channel: channel || 'whatsapp'
            }, isOverdue ? 'Overdue alert notification dispatched successfully' : 'Recurring expense reminder sent successfully');
        } catch (error) {
            console.error('[Expense Reminder] Error:', error);
            return sendError(res, 'Failed to process reminder notification', 500);
        }
    },

    // 9. Budgets
    createBudget: async (req, res) => {
        const { category_name, budget_limit, budget_month, carry_forward, team_members } = req.body;
        try {
            if (!category_name || !category_name.trim()) {
                return sendError(res, 'Department name is required.', 400);
            }
            const limit = parseFloat(budget_limit) || 0;
            if (limit < 0) {
                return sendError(res, 'Budget limit cannot be negative.', 400);
            }

            const currentMonthStr = new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' });
            const bMonth = budget_month || currentMonthStr;
            const cForward = carry_forward !== undefined ? (carry_forward ? 'true' : 'false') : 'true';

            // Check duplicate department name for the specific month
            const existing = await db.prepare("SELECT id FROM expenses WHERE user_id = ? AND is_budget = 'true' AND LOWER(category_name) = ? AND (budget_month = ? OR budget_month IS NULL)").get(req.user.id, category_name.trim().toLowerCase(), bMonth);
            if (existing) {
                return sendError(res, `A department budget for "${category_name}" already exists for ${bMonth}.`, 400);
            }

            // Parse and validate team members
            let members = [];
            try {
                members = typeof team_members === 'string' ? JSON.parse(team_members || '[]') : (team_members || []);
            } catch (e) {
                members = [];
            }

            const seenIds = new Set();
            for (const m of members) {
                if (!m.name || !m.name.trim()) {
                    return sendError(res, 'Employee name cannot be empty.', 400);
                }
                if (!m.employee_id || !m.employee_id.trim()) {
                    return sendError(res, 'Employee ID is required.', 400);
                }
                if (seenIds.has(m.employee_id)) {
                    return sendError(res, `Duplicate Employee ID "${m.employee_id}" within the same department.`, 400);
                }
                seenIds.add(m.employee_id);
            }

            const now = new Date().toISOString();

            const memberCount = members.length;
            const defaultEqualShare = memberCount > 0 ? limit / memberCount : 0;

            // Sanitize each member's individual quota and spent amount
            const sanitizedMembers = members.map(m => {
                const memberQuota = (m.quota !== undefined && m.quota !== null && m.quota !== '') 
                    ? Math.max(0, parseFloat(m.quota) || 0)
                    : ((m.allocated_budget !== undefined && m.allocated_budget !== null && m.allocated_budget !== '')
                        ? Math.max(0, parseFloat(m.allocated_budget) || 0)
                        : defaultEqualShare);
                return {
                    ...m,
                    quota: memberQuota,
                    allocated_budget: memberQuota,
                    spent: Math.max(0, Math.abs(parseFloat(m.spent) || 0))
                };
            });

            const membersJson = JSON.stringify(sanitizedMembers);

            // 1. Insert budget into expenses table
            const result = await db.prepare(`
                INSERT INTO expenses (
                    user_id, amount, category_name, budget_limit, spent_amount, alert_status, is_budget, budget_month, carry_forward, team_members, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 0, 'Optimal', 'true', ?, ?, ?, ?, ?)
            `).run(req.user.id, limit, category_name.trim(), limit, bMonth, cForward, membersJson, now, now);

            const department_id = result.lastInsertRowid;

            // 2. Insert team members into department_team_members table
            for (const m of sanitizedMembers) {
                await db.prepare(`
                    INSERT INTO department_team_members (
                        department_id, employee_id, employee_name, salary, allocated_budget, spent, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                    department_id, m.employee_id, m.name, m.salary ? parseFloat(m.salary) : null,
                    m.quota, m.spent, now, now
                );
            }

            const inserted = await db.prepare('SELECT * FROM expenses WHERE id = ?').get(department_id);
            inserted.team_members = sanitizedMembers;
            return sendSuccess(res, inserted, 'Budget limit allocated', 201);
        } catch (error) {
            console.error('[Expense Budget] Error:', error);
            return sendError(res, 'Set budget failed', 500);
        }
    },
    getBudgets: async (req, res) => {
        try {
            const list = await db.prepare("SELECT * FROM expenses WHERE user_id = ? AND is_budget = 'true' ORDER BY id DESC").all(req.user.id);
            // Hydrate team members from relational database table for each budget record
            for (const item of list) {
                const members = await db.prepare("SELECT * FROM department_team_members WHERE department_id = ?").all(item.id);
                if (members && members.length > 0) {
                    item.team_members = members.map(m => ({
                        employee_id: m.employee_id,
                        name: m.employee_name,
                        salary: m.salary,
                        quota: m.allocated_budget !== null && m.allocated_budget !== undefined ? m.allocated_budget : null,
                        allocated_budget: m.allocated_budget !== null && m.allocated_budget !== undefined ? m.allocated_budget : null,
                        spent: m.spent || 0
                    }));
                } else {
                    try {
                        item.team_members = typeof item.team_members === 'string' ? JSON.parse(item.team_members || '[]') : (item.team_members || []);
                    } catch (e) {
                        item.team_members = [];
                    }
                }
            }
            return sendSuccess(res, list, 'Budgets targets retrieved');
        } catch (error) {
            console.error('[Expense Budget Get] Error:', error);
            return sendError(res, 'Retrieve budgets failed', 500);
        }
    },
    updateBudget: async (req, res) => {
        const { id } = req.params;
        const { category_name, budget_limit, budget_month, carry_forward, team_members } = req.body;
        try {
            if (!category_name || !category_name.trim()) {
                return sendError(res, 'Department name is required.', 400);
            }
            const limit = parseFloat(budget_limit) || 0;
            if (limit < 0) {
                return sendError(res, 'Budget limit cannot be negative.', 400);
            }

            const currentMonthStr = new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' });
            const bMonth = budget_month || currentMonthStr;
            const cForward = carry_forward !== undefined ? (carry_forward ? 'true' : 'false') : 'true';

            // Check duplicate department name for this month excluding self
            const existing = await db.prepare("SELECT id FROM expenses WHERE user_id = ? AND is_budget = 'true' AND LOWER(category_name) = ? AND (budget_month = ? OR budget_month IS NULL) AND id != ?").get(req.user.id, category_name.trim().toLowerCase(), bMonth, id);
            if (existing) {
                return sendError(res, `A department budget for "${category_name}" already exists for ${bMonth}.`, 400);
            }

            // Parse and validate team members
            let members = [];
            try {
                members = typeof team_members === 'string' ? JSON.parse(team_members || '[]') : (team_members || []);
            } catch (e) {
                members = [];
            }

            const seenIds = new Set();
            for (const m of members) {
                if (!m.name || !m.name.trim()) {
                    return sendError(res, 'Employee name cannot be empty.', 400);
                }
                if (!m.employee_id || !m.employee_id.trim()) {
                    return sendError(res, 'Employee ID is required.', 400);
                }
                if (seenIds.has(m.employee_id)) {
                    return sendError(res, `Duplicate Employee ID "${m.employee_id}" within the same department.`, 400);
                }
                seenIds.add(m.employee_id);
            }

            const now = new Date().toISOString();
            const memberCount = members.length;
            const defaultEqualShare = memberCount > 0 ? limit / memberCount : 0;

            const sanitizedMembers = members.map(m => {
                const memberQuota = (m.quota !== undefined && m.quota !== null && m.quota !== '')
                    ? Math.max(0, parseFloat(m.quota) || 0)
                    : ((m.allocated_budget !== undefined && m.allocated_budget !== null && m.allocated_budget !== '')
                        ? Math.max(0, parseFloat(m.allocated_budget) || 0)
                        : defaultEqualShare);
                return {
                    ...m,
                    quota: memberQuota,
                    allocated_budget: memberQuota,
                    spent: Math.max(0, Math.abs(parseFloat(m.spent) || 0))
                };
            });

            const membersJson = JSON.stringify(sanitizedMembers);
            const spentAmtVal = req.body.spent_amount !== undefined ? (parseFloat(req.body.spent_amount) || 0) : null;

            // 1. Update expenses record
            await db.prepare(`
                UPDATE expenses SET category_name = ?, amount = ?, budget_limit = ?, budget_month = ?, carry_forward = ?, team_members = ?, spent_amount = COALESCE(?, spent_amount), updated_at = ?
                WHERE id = ? AND user_id = ? AND is_budget = 'true'
            `).run(category_name.trim(), limit, limit, bMonth, cForward, membersJson, spentAmtVal, now, id, req.user.id);

            // 2. Clear old members from database table
            await db.prepare('DELETE FROM department_team_members WHERE department_id = ?').run(id);

            // 3. Write new members to database table
            for (const m of sanitizedMembers) {
                await db.prepare(`
                    INSERT INTO department_team_members (
                        department_id, employee_id, employee_name, salary, allocated_budget, spent, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                    id, m.employee_id, m.name, m.salary ? parseFloat(m.salary) : null,
                    m.quota, m.spent, now, now
                );
            }

            const updated = await db.prepare('SELECT * FROM expenses WHERE id = ?').get(id);
            updated.team_members = sanitizedMembers;
            return sendSuccess(res, updated, 'Budget target updated');
        } catch (error) {
            console.error('[Expense Budget] Update Error:', error);
            return sendError(res, 'Update budget failed', 500);
        }
    },
    deleteBudget: async (req, res) => {
        const { id } = req.params;
        try {
            // Delete department budget record
            await db.prepare("DELETE FROM expenses WHERE id = ? AND user_id = ? AND is_budget = 'true'").run(id, req.user.id);
            // Delete all linked team members
            await db.prepare("DELETE FROM department_team_members WHERE department_id = ?").run(id);
            return sendSuccess(res, null, 'Budget target and linked team members deleted');
        } catch (error) {
            console.error('[Expense Budget] Delete Error:', error);
            return sendError(res, 'Delete budget failed', 500);
        }
    },

    // 10. Tax & Vendor info
    addTax: async (req, res) => {
        return sendSuccess(res, req.body, 'Tax logged');
    },
    getTax: async (req, res) => {
        return sendSuccess(res, {}, 'Tax retrieved');
    },
    addVendor: async (req, res) => {
        return sendSuccess(res, req.body, 'Vendor logged');
    },
    getVendor: async (req, res) => {
        return sendSuccess(res, {}, 'Vendor retrieved');
    },

    // 11. History / Analytics / Reports
    getHistory: async (req, res) => {
        return sendSuccess(res, [], 'Operational history retrieved');
    },
    getTimeline: async (req, res) => {
        return sendSuccess(res, [], 'Timeline log retrieved');
    },
    getAnalytics: async (req, res) => {
        return sendSuccess(res, { score: 0 }, 'Operational analytics retrieved');
    },
    getReportSummary: async (req, res) => {
        return sendSuccess(res, {}, 'Summary report retrieved');
    },
    getReportCategory: async (req, res) => {
        try {
            const branchId = getEffectiveBranchId(req);
            let branchInfo = null;
            if (branchId) {
                branchInfo = await db.prepare("SELECT id, name, is_main_branch FROM branches WHERE id = ? AND user_id = ?").get(branchId, req.user.id);
            }
            const isMainBranch = Boolean(branchInfo?.is_main_branch === 1 || branchInfo?.is_main_branch === true || branchInfo?.is_main_branch === '1');
            const { clause: expBranchClause, params: expBranchParams } = getBranchSqlCondition(branchId, isMainBranch);

            const list = await db.prepare(`
                SELECT COALESCE(category_name, category, 'Operating') as category_name, SUM(amount) as total_amount 
                FROM expenses 
                WHERE user_id = ? AND (is_claim IS NULL OR is_claim = 'false') AND (is_budget IS NULL OR is_budget = 'false')${expBranchClause}
                GROUP BY COALESCE(category_name, category, 'Operating')
                ORDER BY total_amount DESC
            `).all(req.user.id, ...expBranchParams);
            return sendSuccess(res, list, 'Category report retrieved');
        } catch (error) {
            console.error('Error in getReportCategory:', error);
            return sendError(res, 'Failed to fetch category report', 500);
        }
    },
    getReportMonthly: async (req, res) => {
        return sendSuccess(res, {}, 'Monthly report retrieved');
    },
    getReportVendor: async (req, res) => {
        return sendSuccess(res, {}, 'Vendor report retrieved');
    },
    getReportTax: async (req, res) => {
        return sendSuccess(res, {}, 'Tax report retrieved');
    },
    getReportReimbursement: async (req, res) => {
        return sendSuccess(res, {}, 'Reimbursement report retrieved');
    },

    // 12. Import / Export / Blocks
    importExpenses: async (req, res) => {
        return sendSuccess(res, null, 'Import successful');
    },
    exportExpenses: async (req, res) => {
        return sendSuccess(res, [], 'Export successful');
    },
    blockExpense: async (req, res) => {
        return sendSuccess(res, null, 'Expense blocked');
    },
    unblockExpense: async (req, res) => {
        return sendSuccess(res, null, 'Expense unblocked');
    },
    getDashboardSummary: async (req, res) => {
        return sendSuccess(res, { status: 'healthy' }, 'Dashboard summary retrieved');
    }
};

module.exports = expensesController;
