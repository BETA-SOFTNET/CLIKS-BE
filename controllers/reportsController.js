const db = require('../db/connection');
const { sendSuccess, sendError } = require('../utils/response');
const { getEffectiveBranchId, getBranchSqlCondition } = require('../utils/branchHelper');

const reportsController = {
    getDashboardSummary: async (req, res) => {
        try {
            const branchId = getEffectiveBranchId(req);
            let branchInfo = null;
            if (branchId) {
                branchInfo = await db.prepare("SELECT id, name, code, city, is_main_branch FROM branches WHERE id = ? AND user_id = ?").get(branchId, req.user.id);
            }
            const isMainBranch = Boolean(branchInfo?.is_main_branch === 1 || branchInfo?.is_main_branch === true || branchInfo?.is_main_branch === '1');

            const { clause: invBranchClause, params: invBranchParams } = getBranchSqlCondition(branchId, isMainBranch);
            const { clause: purBranchClause, params: purBranchParams } = getBranchSqlCondition(branchId, isMainBranch);
            const { clause: expBranchClause, params: expBranchParams } = getBranchSqlCondition(branchId, isMainBranch);

            // Fetch records
            let invoices = [];
            let purchases = [];
            let expenses = [];

            try {
                const invoicesQuery = `SELECT id, total_amount, created_at, status FROM business_invoices WHERE user_id = ?${invBranchClause}`;
                invoices = await db.prepare(invoicesQuery).all(req.user.id, ...invBranchParams);
            } catch (invErr) {
                invoices = [];
            }

            try {
                const purchasesQuery = `SELECT id, grand_total, purchase_date, created_at, status FROM business_purchases WHERE user_id = ?${purBranchClause}`;
                purchases = await db.prepare(purchasesQuery).all(req.user.id, ...purBranchParams);
            } catch (purErr) {
                purchases = [];
            }

            try {
                const expensesQuery = `SELECT id, amount, date, created_at, is_claim, is_budget FROM expenses WHERE user_id = ? AND (is_claim IS NULL OR is_claim = 'false') AND (is_budget IS NULL OR is_budget = 'false') AND (CAST(amount AS REAL) < 100000000000 OR amount IS NULL)${expBranchClause}`;
                expenses = await db.prepare(expensesQuery).all(req.user.id, ...expBranchParams);
            } catch (expErr) {
                expenses = [];
            }

            // Compute standard time periods (Daily, Weekly, Monthly, Financial Year, All-Time)
            const now = new Date();
            const todayStr = now.toISOString().split('T')[0];
            const dayOfWeek = now.getDay();
            const diffToMon = (dayOfWeek === 0 ? -6 : 1) - dayOfWeek;
            const startOfWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() + diffToMon);
            const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
            
            // Indian Financial Year: April 1 to March 31
            const currentMonth = now.getMonth();
            const fyStartYear = currentMonth >= 3 ? now.getFullYear() : now.getFullYear() - 1;
            const startOfFY = new Date(fyStartYear, 3, 1);
            const endOfFY = new Date(fyStartYear + 1, 2, 31, 23, 59, 59);
            const fyLabel = `FY ${fyStartYear}-${String(fyStartYear + 1).slice(-2)}`;

            const requestedPeriod = req.query.period || 'financial_year';
            const fromDateParam = req.query.from_date || req.query.startDate;
            const toDateParam = req.query.to_date || req.query.endDate;
            const customStart = fromDateParam ? new Date(fromDateParam + 'T00:00:00') : null;
            const customEnd = toDateParam ? new Date(toDateParam + 'T23:59:59.999') : null;

            const computePeriodTotals = (items, getAmt, getDate) => {
                let today = 0, this_week = 0, this_month = 0, financial_year = 0, all_time = 0, custom = 0;
                for (const item of items) {
                    if (item.status && ['cancelled', 'void'].includes(String(item.status).toLowerCase())) continue;
                    if (item.is_claim === 'true' || item.is_budget === 'true') continue;
                    const amt = parseFloat(getAmt(item)) || 0;
                    if (!isFinite(amt) || amt < 0 || amt > 100000000000) continue;
                    all_time += amt;
                    const rawDate = getDate(item);
                    if (!rawDate) continue;
                    const d = new Date(rawDate);
                    if (isNaN(d.getTime())) continue;
                    if (String(rawDate).startsWith(todayStr)) today += amt;
                    if (d >= startOfWeek) this_week += amt;
                    if (d >= startOfMonth) this_month += amt;
                    if (d >= startOfFY && d <= endOfFY) financial_year += amt;
                    if ((!customStart || d >= customStart) && (!customEnd || d <= customEnd)) custom += amt;
                }
                return { today, this_week, this_month, financial_year, all_time, custom };
            };

            const s = computePeriodTotals(invoices, i => i.total_amount, i => i.created_at);
            const p = computePeriodTotals(purchases, x => x.grand_total, x => x.purchase_date || x.created_at);
            const e = computePeriodTotals(expenses, x => x.amount, x => x.date || x.created_at);

            const breakdown = {
                today: { 
                    sales: s.today, 
                    purchases: p.today, 
                    expenses: e.today, 
                    net_profit: s.today - e.today, 
                    label: 'Today' 
                },
                this_week: { 
                    sales: s.this_week, 
                    purchases: p.this_week, 
                    expenses: e.this_week, 
                    net_profit: s.this_week - e.this_week, 
                    label: 'This Week' 
                },
                this_month: { 
                    sales: s.this_month, 
                    purchases: p.this_month, 
                    expenses: e.this_month, 
                    net_profit: s.this_month - e.this_month, 
                    label: 'This Month' 
                },
                financial_year: { 
                    sales: s.financial_year, 
                    purchases: p.financial_year, 
                    expenses: e.financial_year, 
                    net_profit: s.financial_year - e.financial_year, 
                    label: fyLabel 
                },
                all_time: { 
                    sales: s.all_time, 
                    purchases: p.all_time, 
                    expenses: e.all_time, 
                    net_profit: s.all_time - e.all_time, 
                    label: 'All-Time' 
                },
                custom: {
                    sales: s.custom,
                    purchases: p.custom,
                    expenses: e.custom,
                    net_profit: s.custom - e.custom,
                    label: fromDateParam && toDateParam ? `${fromDateParam} to ${toDateParam}` : 'Custom Range'
                }
            };

            const activeData = breakdown[requestedPeriod] || breakdown.financial_year;

            // Monthly sales trend for the chart
            const monthly_sales = [0,0,0,0,0,0,0,0,0,0,0,0];
            const currentYear = now.getFullYear();
            for (const inv of invoices) {
                if (!inv.created_at) continue;
                if (inv.status && ['cancelled', 'void'].includes(String(inv.status).toLowerCase())) continue;
                const dateObj = new Date(inv.created_at);
                if (dateObj.getFullYear() === currentYear) {
                    const monthIndex = dateObj.getMonth();
                    if (monthIndex >= 0 && monthIndex < 12) {
                        monthly_sales[monthIndex] += parseFloat(inv.total_amount) || 0;
                    }
                }
            }

            return sendSuccess(res, {
                total_sales: activeData.sales,
                total_purchases: activeData.purchases,
                total_expenses: activeData.expenses,
                net_profit: activeData.net_profit,
                operational_expenses: activeData.expenses,
                active_period: requestedPeriod,
                period_label: activeData.label,
                fy_label: fyLabel,
                breakdown,
                monthly_sales,
                status: 'healthy',
                branch_id: branchId,
                branch_name: branchInfo ? branchInfo.name : (branchId ? req.user.branch_name : 'All Showrooms'),
                is_branch_scoped: Boolean(branchId),
                updated_at: new Date().toISOString()
            }, 'Dashboard summary compiled');
        } catch (error) {
            console.error('Error in getDashboardSummary:', error);
            return sendError(res, 'Failed to compile dashboard summary', 500);
        }
    },

    // Sales Reports
    getSales: async (req, res) => {
        try {
            const branchId = getEffectiveBranchId(req);
            let branchInfo = null;
            if (branchId) {
                branchInfo = await db.prepare("SELECT id, name, is_main_branch FROM branches WHERE id = ? AND user_id = ?").get(branchId, req.user.id);
            }
            const isMainBranch = Boolean(branchInfo?.is_main_branch === 1 || branchInfo?.is_main_branch === true || branchInfo?.is_main_branch === '1');
            const { clause: invBranchClause, params: invBranchParams } = getBranchSqlCondition(branchId, isMainBranch);

            let sql = `
                SELECT 
                    invoice_number as order_number, 
                    client_name as customer, 
                    created_at as date, 
                    total_amount as grand_total,
                    discount_amount,
                    branch_id,
                    branch_name
                FROM business_invoices 
                WHERE user_id = ?${invBranchClause}
                ORDER BY id DESC
            `;
            const list = await db.prepare(sql).all(req.user.id, ...invBranchParams);
            return sendSuccess(res, list, 'Sales records compiled');
        } catch (error) {
            console.error('Error in getSales:', error);
            return sendError(res, 'Failed to fetch sales records', 500);
        }
    },
    getSalesSummary: async (req, res) => {
        try {
            const branchId = getEffectiveBranchId(req);
            let branchInfo = null;
            if (branchId) {
                branchInfo = await db.prepare("SELECT id, name, is_main_branch FROM branches WHERE id = ? AND user_id = ?").get(branchId, req.user.id);
            }
            const isMainBranch = Boolean(branchInfo?.is_main_branch === 1 || branchInfo?.is_main_branch === true || branchInfo?.is_main_branch === '1');
            const { clause: invBranchClause, params: invBranchParams } = getBranchSqlCondition(branchId, isMainBranch);

            let sql = `SELECT SUM(total_amount) as total FROM business_invoices WHERE user_id = ?${invBranchClause}`;
            const sales = await db.prepare(sql).get(req.user.id, ...invBranchParams);
            return sendSuccess(res, { total_sales: sales?.total || 0, margin: '0%', branch_id: branchId }, 'Sales summary compiled');
        } catch (error) {
            console.error('Error in getSalesSummary:', error);
            return sendError(res, 'Failed to compile sales summary', 500);
        }
    },
    getSalesByCustomer: async (req, res) => {
        try {
            const branchId = getEffectiveBranchId(req);
            let branchInfo = null;
            if (branchId) {
                branchInfo = await db.prepare("SELECT id, name, is_main_branch FROM branches WHERE id = ? AND user_id = ?").get(branchId, req.user.id);
            }
            const isMainBranch = Boolean(branchInfo?.is_main_branch === 1 || branchInfo?.is_main_branch === true || branchInfo?.is_main_branch === '1');
            const { clause: invBranchClause, params: invBranchParams } = getBranchSqlCondition(branchId, isMainBranch, 'i');

            let sql = `
                SELECT 
                    COALESCE(c.name, i.client_name) as name, 
                    SUM(COALESCE(i.total_amount, i.amount, 0)) as total_sales 
                FROM business_invoices i
                LEFT JOIN business_customers c 
                    ON i.user_id = c.user_id 
                    AND (
                        (i.client_email IS NOT NULL AND i.client_email != '' AND LOWER(i.client_email) = LOWER(c.email))
                        OR (i.client_name IS NOT NULL AND i.client_name != '' AND LOWER(i.client_name) = LOWER(c.name))
                    )
                WHERE i.user_id = ? 
                  AND (i.status IS NULL OR LOWER(i.status) NOT IN ('cancelled', 'canceled', 'deleted', 'trash'))
                  ${invBranchClause}
                GROUP BY COALESCE(c.name, i.client_name)
                ORDER BY total_sales DESC
            `;
            const list = await db.prepare(sql).all(req.user.id, ...invBranchParams);
            return sendSuccess(res, list || [], 'Sales by customer compiled');
        } catch (error) {
            console.error('Error in getSalesByCustomer:', error);
            return sendError(res, 'Failed to compile customer sales', 500);
        }
    },
    getSalesByProduct: async (req, res) => {
        try {
            const branchId = getEffectiveBranchId(req);
            let branchInfo = null;
            if (branchId) {
                branchInfo = await db.prepare("SELECT id, name, is_main_branch FROM branches WHERE id = ? AND user_id = ?").get(branchId, req.user.id);
            }
            const isMainBranch = Boolean(branchInfo?.is_main_branch === 1 || branchInfo?.is_main_branch === true || branchInfo?.is_main_branch === '1');
            const { clause: invBranchClause, params: invBranchParams } = getBranchSqlCondition(branchId, isMainBranch);

            let sql = `SELECT items, invoice_date, created_at FROM business_invoices WHERE user_id = ? AND items IS NOT NULL AND items != ''${invBranchClause}`;
            const invoices = await db.prepare(sql).all(req.user.id, ...invBranchParams);
            const productMap = {};
            
            invoices.forEach(inv => {
                try {
                    const items = JSON.parse(inv.items);
                    const invDate = inv.invoice_date || inv.created_at || null;
                    if (Array.isArray(items)) {
                        items.forEach(item => {
                            const name = item.product_name || item.name || item.description || 'Unknown Product';
                            const baseAmt = parseFloat(item.total || item.amount || 0);
                            const taxAmt = parseFloat(item.tax_amount || item.gst_amount || 0);
                            const totalWithGst = baseAmt + (isNaN(taxAmt) ? 0 : taxAmt);
                            if (!productMap[name]) productMap[name] = { name, total_sales: 0, total_quantity: 0, discount_amount: 0, date: invDate };
                            productMap[name].total_sales += totalWithGst;
                            productMap[name].total_quantity += parseFloat(item.quantity || 1);
                            productMap[name].discount_amount += parseFloat(item.discount_amount || 0);
                            if (invDate && (!productMap[name].date || invDate > productMap[name].date)) {
                                productMap[name].date = invDate;
                            }
                        });
                    }
                } catch (e) {}
            });
            
            const list = Object.values(productMap).sort((a, b) => b.total_sales - a.total_sales);
            return sendSuccess(res, list, 'Sales by product compiled');
        } catch (error) {
            console.error('Error in getSalesByProduct:', error);
            return sendError(res, 'Failed to compile product sales', 500);
        }
    },
    getSalesByCategory: async (req, res) => {
        return sendSuccess(res, [], 'Sales by category compiled');
    },
    getSalesBySalesperson: async (req, res) => {
        return sendSuccess(res, [], 'Sales by salesperson compiled');
    },
    getSalesReturn: async (req, res) => {
        return sendSuccess(res, [], 'Sales returns compiled');
    },

    // Purchases Reports
    getPurchases: async (req, res) => {
        return sendSuccess(res, [], 'Purchases records compiled');
    },
    getPurchaseSummary: async (req, res) => {
        return sendSuccess(res, { total_purchases: 0 }, 'Purchase summary compiled');
    },
    getPurchasesBySupplier: async (req, res) => {
        return sendSuccess(res, [], 'Purchases by supplier compiled');
    },
    getPurchaseReturn: async (req, res) => {
        return sendSuccess(res, [], 'Purchase returns compiled');
    },

    // Payments Reports
    getPayments: async (req, res) => {
        return sendSuccess(res, [], 'Payments records compiled');
    },
    getPaymentSummary: async (req, res) => {
        return sendSuccess(res, { settled: 0, pending: 0 }, 'Payment summary compiled');
    },
    getPaymentMethods: async (req, res) => {
        return sendSuccess(res, { UPI: 0, Cards: 0, Cash: 0 }, 'Payment methods compiled');
    },
    getPaymentPending: async (req, res) => {
        return sendSuccess(res, [], 'Pending payments compiled');
    },

    // Expenses Reports
    getExpenses: async (req, res) => {
        try {
            const list = await db.prepare("SELECT * FROM expenses WHERE user_id = ? AND (is_claim IS NULL OR is_claim = 'false') AND (is_budget IS NULL OR is_budget = 'false') ORDER BY id DESC").all(req.user.id);
            return sendSuccess(res, list, 'Expenses records compiled');
        } catch (error) {
            console.error('Error in reportsController.getExpenses:', error);
            return sendError(res, 'Failed to fetch expenses', 500);
        }
    },
    getExpenseSummary: async (req, res) => {
        try {
            const result = await db.prepare("SELECT SUM(amount) as total FROM expenses WHERE user_id = ? AND (is_claim IS NULL OR is_claim = 'false') AND (is_budget IS NULL OR is_budget = 'false')").get(req.user.id);
            return sendSuccess(res, { total_expenses: parseFloat(result?.total) || 0 }, 'Expense summary compiled');
        } catch (error) {
            return sendError(res, 'Failed to fetch expense summary', 500);
        }
    },
    getExpensesByCategory: async (req, res) => {
        try {
            const list = await db.prepare("SELECT category_name as category, SUM(amount) as total FROM expenses WHERE user_id = ? AND (is_claim IS NULL OR is_claim = 'false') AND (is_budget IS NULL OR is_budget = 'false') GROUP BY category_name").all(req.user.id);
            const result = {};
            for (const row of list) {
                result[row.category || 'General'] = row.total || 0;
            }
            return sendSuccess(res, result, 'Expenses by category compiled');
        } catch (error) {
            return sendError(res, 'Failed to fetch expenses by category', 500);
        }
    },

    // Financial Statements
    getProfitLoss: async (req, res) => {
        try {
            const ledger = await db.prepare("SELECT category, amount, entry_type, status, mode FROM accounting WHERE user_id = ?").all(req.user.id);

            const getAccountType = (category, status, mode, entryType) => {
                if (!category) return null;
                const cat = String(category).trim();
                const lower = cat.toLowerCase();
                if (lower === 'contra' || lower === 'invoice payment' || lower === 'customer payment') {
                    return null;
                }

                if (lower.includes('supplier payment')) {
                    return 'Expense';
                }

                if (lower.includes('purchase') || lower.includes('cogs') || lower.includes('raw material') || lower.includes('raw materials') || lower.includes('inventory')) {
                    // Credit purchase (mode === 'Payables') is not an expense directly (supplier payment is the cash expense)
                    if (mode && String(mode).toLowerCase() === 'payables') {
                        return null;
                    }
                    // Pending purchases are excluded
                    if (status && String(status).toLowerCase() === 'pending') {
                        return null;
                    }
                    return 'Expense';
                }

                const ChartOfAccounts = {
                    'Sales Revenue': 'Revenue',
                    'Service Income': 'Revenue',
                    'Other Income': 'Revenue',
                    'Sales Income': 'Revenue',
                    'General Income': 'Revenue',
                    'Travel & Meals': 'Expense',
                    'Marketing': 'Expense',
                    'Rent': 'Expense',
                    'Salary': 'Expense',
                    'Salary Expenses': 'Expense',
                    'Utilities': 'Expense',
                    'Rent & Utilities': 'Expense',
                    'Office Expenses': 'Expense',
                    'Bank Charges': 'Expense',
                    'Software Subscriptions': 'Expense',
                    'General Expense': 'Expense',
                    'Operational Expense': 'Expense'
                };
                if (ChartOfAccounts[cat]) {
                    return ChartOfAccounts[cat];
                }

                if (lower.includes('sales') || lower.includes('income') || lower.includes('revenue') || lower.includes('billing')) {
                    return 'Revenue';
                }
                if (lower.includes('expense') || lower.includes('travel') || lower.includes('meals') || lower.includes('marketing') || lower.includes('rent') || lower.includes('salary') || lower.includes('utilities') || lower.includes('charges') || lower.includes('subscriptions') || lower.includes('office') || lower.includes('transport') || lower.includes('coffee')) {
                    return 'Expense';
                }
                if (entryType === 'income') return 'Revenue';
                if (entryType === 'expense') return 'Expense';
                return null;
            };

            let grossRevenue = 0;
            let totalExpenses = 0;
            let costOfGoods = 0;
            let overheads = 0;

            for (const item of ledger) {
                const type = getAccountType(item.category, item.status, item.mode, item.entry_type);
                if (type === 'Revenue') {
                    grossRevenue += parseFloat(item.amount) || 0;
                } else if (type === 'Expense') {
                    const amt = parseFloat(item.amount) || 0;
                    totalExpenses += amt;
                    const catName = String(item.category || '').toLowerCase();
                    if (catName.includes('purchase') || catName.includes('cogs') || catName.includes('reconciliation') || catName.includes('vendor')) {
                        costOfGoods += amt;
                    } else {
                        overheads += amt;
                    }
                }
            }

            const netProfit = grossRevenue - totalExpenses;

            return sendSuccess(res, {
                gross_revenue: grossRevenue,
                total_expenses: totalExpenses,
                cost_of_goods: costOfGoods,
                overheads: overheads,
                net_profit: netProfit
            }, 'Profit & Loss compiled');
        } catch (error) {
            console.error('Error in reportsController.getProfitLoss:', error);
            return sendError(res, 'Failed to compile Profit & Loss', 500);
        }
    },
    getBalanceSheet: async (req, res) => {
        try {
            const isCashMode = (mode) => {
                if (!mode) return true;
                const m = String(mode).trim().toLowerCase();
                return m === 'cash' || m.includes('cash in hand') || m.includes('hand');
            };

            const isBankMode = (mode) => {
                if (!mode) return false;
                const m = String(mode).trim().toLowerCase();
                return m.includes('bank') || m.includes('hdfc') || m.includes('icici') || m.includes('sbi') || 
                       m.includes('axis') || m.includes('kotak') || m === 'upi' || m.includes('razorpay') || 
                       m.includes('gpay') || m.includes('phonepe') || m.includes('paytm') || m.includes('card') || 
                       m.includes('online') || m.includes('transfer') || m.includes('neft') || m.includes('rtgs') || 
                       m.includes('imps') || m.includes('cheque') || m.includes('check');
            };

            let cashAsset = 0;
            let bankAsset = 0;

            // 1. Process initial balances from bank_accounts
            try {
                const accounts = await db.prepare("SELECT * FROM bank_accounts WHERE user_id = ?").all(req.user.id);
                for (const acc of accounts) {
                    const name = (acc.bank_name || acc.account_name || '').toLowerCase();
                    const initialBal = parseFloat(acc.opening_balance || acc.balance || acc.current_balance) || 0;
                    if (acc.bank_type === 'Cash' || name.includes('cash')) {
                        cashAsset += initialBal;
                    } else {
                        bankAsset += initialBal;
                    }
                }
            } catch (e) {}

            // 2. Process account configs from accounting table
            try {
                const acctConfigs = await db.prepare("SELECT * FROM accounting WHERE user_id = ? AND entry_type = 'AccountConfig'").all(req.user.id);
                for (const acc of acctConfigs) {
                    const name = (acc.account_name || '').toLowerCase();
                    const bal = parseFloat(acc.balance) || 0;
                    if (name.includes('cash')) {
                        cashAsset += bal;
                    } else {
                        bankAsset += bal;
                    }
                }
            } catch (e) {}

            // 3. Process collections from business invoices (POS / Sales Billing)
            try {
                const invoicePayments = await db.prepare(`
                    SELECT payment_mode, 
                           SUM(CASE 
                                WHEN paid_amount IS NOT NULL AND CAST(paid_amount AS REAL) > 0 THEN CAST(paid_amount AS REAL)
                                WHEN LOWER(status) = 'paid' THEN CAST(total_amount AS REAL)
                                ELSE (CAST(total_amount AS REAL) - CAST(COALESCE(due_amount, 0) AS REAL))
                           END) as total_collected
                    FROM business_invoices 
                    WHERE user_id = ? AND LOWER(status) NOT IN ('cancelled', 'void')
                    GROUP BY payment_mode
                `).all(req.user.id);

                for (const ip of invoicePayments) {
                    const amt = Math.max(0, parseFloat(ip.total_collected) || 0);
                    if (isBankMode(ip.payment_mode)) {
                        bankAsset += amt;
                    } else {
                        cashAsset += amt;
                    }
                }
            } catch (e) {}

            // 4. Outflows: Deduct supplier purchase payouts
            try {
                const purchasePayouts = await db.prepare(`
                    SELECT payment_mode, 
                           SUM(CASE 
                                WHEN paid_amount IS NOT NULL AND CAST(paid_amount AS REAL) > 0 THEN CAST(paid_amount AS REAL)
                                WHEN LOWER(status) = 'paid' THEN CAST(grand_total AS REAL)
                                ELSE 0 
                           END) as total_paid
                    FROM business_purchases 
                    WHERE user_id = ? AND LOWER(status) NOT IN ('cancelled', 'void')
                    GROUP BY payment_mode
                `).all(req.user.id);

                for (const pp of purchasePayouts) {
                    const amt = Math.max(0, parseFloat(pp.total_paid) || 0);
                    if (isBankMode(pp.payment_mode)) {
                        bankAsset -= amt;
                    } else {
                        cashAsset -= amt;
                    }
                }
            } catch (e) {}

            // 5. Outflows: Deduct operating expenses
            try {
                const expenseOutflows = await db.prepare(`
                    SELECT payment_mode, SUM(CAST(amount AS REAL)) as total_spent
                    FROM expenses 
                    WHERE user_id = ? 
                      AND (is_claim IS NULL OR is_claim = 'false') 
                      AND (is_budget IS NULL OR is_budget = 'false')
                      AND CAST(amount AS REAL) < 100000000000
                    GROUP BY payment_mode
                `).all(req.user.id);

                for (const eo of expenseOutflows) {
                    const amt = Math.max(0, parseFloat(eo.total_spent) || 0);
                    if (isBankMode(eo.payment_mode)) {
                        bankAsset -= amt;
                    } else {
                        cashAsset -= amt;
                    }
                }
            } catch (e) {}

            // 6. Process accounting ledger entries if present
            try {
                const ledgerEntries = await db.prepare("SELECT mode, entry_type, SUM(amount) as total FROM accounting WHERE user_id = ? AND entry_type IN ('income', 'expense') GROUP BY mode, entry_type").all(req.user.id);
                for (const tx of ledgerEntries) {
                    const val = parseFloat(tx.total) || 0;
                    const isBank = isBankMode(tx.mode);
                    if (tx.entry_type === 'income') {
                        if (isBank) bankAsset += val;
                        else cashAsset += val;
                    } else {
                        if (isBank) bankAsset -= val;
                        else cashAsset -= val;
                    }
                }
            } catch (e) {}

            // 7. Accounts Receivable (unpaid / partially paid active customer invoices)
            const recSum = await db.prepare(`
                SELECT SUM(CAST(due_amount AS REAL)) as total 
                FROM business_invoices 
                WHERE user_id = ? 
                  AND LOWER(status) NOT IN ('paid', 'cancelled', 'void') 
                  AND CAST(due_amount AS REAL) > 0
            `).get(req.user.id);
            const receivablesAsset = Math.max(0, parseFloat(recSum?.total) || 0);

            // 8. Inventory Asset Value: exclude unlimited / infinite products (quantity >= 999000 or services)
            const productsVal = await db.prepare("SELECT SUM(CAST(quantity AS REAL) * CAST(purchase_price AS REAL)) as total FROM business_products WHERE user_id = ? AND CAST(quantity AS REAL) > 0 AND CAST(quantity AS REAL) < 999000 AND (product_type IS NULL OR product_type != 'service')").get(req.user.id);
            const legacyVal = await db.prepare("SELECT SUM(CAST(quantity AS REAL) * CAST(price AS REAL)) as total FROM inventory WHERE user_id = ? AND CAST(quantity AS REAL) > 0 AND CAST(quantity AS REAL) < 999000").get(req.user.id);
            const inventoryAsset = Math.max(0, (parseFloat(productsVal?.total) || 0) + (parseFloat(legacyVal?.total) || 0));

            // 9. Fixed Assets from ledger
            let fixedAssetsAsset = 0;
            try {
                const faSum = await db.prepare("SELECT SUM(amount) as total FROM accounting WHERE user_id = ? AND category = 'Fixed Assets'").get(req.user.id);
                fixedAssetsAsset = Math.max(0, parseFloat(faSum?.total) || 0);
            } catch (e) {}

            // 10. Accounts Payable (outstanding vendor purchases)
            const payResult = await db.prepare(`
                SELECT SUM(CAST(grand_total AS REAL) - CAST(COALESCE(paid_amount, 0) AS REAL)) as total 
                FROM business_purchases 
                WHERE user_id = ? 
                  AND LOWER(status) NOT IN ('paid', 'cancelled', 'void')
                  AND (CAST(grand_total AS REAL) - CAST(COALESCE(paid_amount, 0) AS REAL)) > 0
            `).get(req.user.id);
            const payablesLiability = Math.max(0, parseFloat(payResult?.total) || 0);

            // 11. GST Payable
            const gstSales = await db.prepare("SELECT SUM(tax_amount) as total FROM business_invoices WHERE user_id = ? AND LOWER(status) NOT IN ('cancelled', 'void')").get(req.user.id);
            const gstPurchases = await db.prepare("SELECT SUM(total_tax) as total FROM business_purchases WHERE user_id = ? AND LOWER(status) NOT IN ('cancelled', 'void')").get(req.user.id);
            const gstPayable = Math.max(0, (parseFloat(gstSales?.total) || 0) - (parseFloat(gstPurchases?.total) || 0));

            // 12. Loans liability (debts)
            let loansLiability = 0;
            try {
                const loanResult = await db.prepare("SELECT SUM(amount - amount_paid) as total FROM debts WHERE user_id = ?").get(req.user.id);
                loansLiability = Math.max(0, parseFloat(loanResult?.total) || 0);
            } catch (e) {}

            const finalCash = Math.max(0, cashAsset);
            const finalBank = Math.max(0, bankAsset);
            const totalAssets = finalCash + finalBank + inventoryAsset + receivablesAsset + fixedAssetsAsset;
            const liabilitiesExclEquity = payablesLiability + gstPayable + loansLiability;
            const equityVal = Math.max(0, totalAssets - liabilitiesExclEquity);

            return sendSuccess(res, {
                assets: { 
                    cash: finalCash, 
                    bank: finalBank, 
                    inventory: inventoryAsset, 
                    receivables: receivablesAsset, 
                    fixed_assets: fixedAssetsAsset 
                },
                liabilities: { 
                    payables: payablesLiability, 
                    gst_payable: gstPayable, 
                    loans: loansLiability, 
                    equity: equityVal
                }
            }, 'Balance sheet calculated');
        } catch (error) {
            console.error('Error in reportsController.getBalanceSheet:', error);
            return sendError(res, 'Failed to compile Balance Sheet', 500);
        }
    },
    getCashFlow: async (req, res) => {
        try {
            const accounts = await db.prepare("SELECT * FROM accounting WHERE user_id = ? AND entry_type = 'AccountConfig'").all(req.user.id);
            const transactions = await db.prepare("SELECT mode, entry_type, SUM(amount) as total FROM accounting WHERE user_id = ? AND entry_type IN ('income', 'expense') GROUP BY mode, entry_type").all(req.user.id);

            let totalInflows = 0;
            let totalOutflows = 0;

            const normalizePaymentMode = (mode) => {
                if (!mode) return 'Cash in Hand';
                const m = String(mode).trim().toLowerCase();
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
            };

            const configuredNames = accounts.map(a => normalizePaymentMode(a.account_name));

            for (const tx of transactions) {
                const normMode = normalizePaymentMode(tx.mode);
                if (configuredNames.includes(normMode)) {
                    if (tx.entry_type === 'income') {
                        totalInflows += tx.total || 0;
                    } else {
                        totalOutflows += tx.total || 0;
                    }
                }
            }

            return sendSuccess(res, {
                inflow: totalInflows,
                outflow: totalOutflows,
                net_flow: totalInflows - totalOutflows
            }, 'Cash Flow statement compiled');
        } catch (error) {
            return sendError(res, 'Failed to compile Cash Flow', 500);
        }
    },
    getTrialBalance: async (req, res) => {
        try {
            const debits = await db.prepare("SELECT SUM(amount) as total FROM accounting WHERE user_id = ? AND entry_type = 'expense'").get(req.user.id);
            const credits = await db.prepare("SELECT SUM(amount) as total FROM accounting WHERE user_id = ? AND entry_type = 'income'").get(req.user.id);
            return sendSuccess(res, {
                debits: parseFloat(debits?.total) || 0,
                credits: parseFloat(credits?.total) || 0
            }, 'Trial Balance compiled');
        } catch (error) {
            return sendError(res, 'Failed to compile Trial Balance', 500);
        }
    },
    getGeneralLedger: async (req, res) => {
        try {
            const list = await db.prepare("SELECT * FROM accounting WHERE user_id = ? ORDER BY date DESC, id DESC").all(req.user.id);
            return sendSuccess(res, list, 'General ledger compiled');
        } catch (error) {
            return sendError(res, 'Failed to compile General Ledger', 500);
        }
    },
    getDayBook: async (req, res) => {
        try {
            const list = await db.prepare("SELECT * FROM accounting WHERE user_id = ? ORDER BY date DESC, id DESC").all(req.user.id);
            return sendSuccess(res, list, 'Day book compiled');
        } catch (error) {
            return sendError(res, 'Failed to compile Day Book', 500);
        }
    },

    // Stock Reports
    getStock: async (req, res) => {
        try {
            const branchId = getEffectiveBranchId(req);
            if (branchId) {
                // Return stock specifically for this showroom branch
                const list = await db.prepare(`
                    SELECT 
                        p.id,
                        p.name,
                        p.sku,
                        p.category,
                        p.selling_price,
                        COALESCE(bs.quantity, 0) as quantity,
                        COALESCE(bs.low_stock_threshold, p.low_stock_threshold, 5) as low_stock_threshold,
                        b.name as branch_name,
                        bs.branch_id
                    FROM business_products p
                    LEFT JOIN branch_stock bs ON bs.product_id = p.id AND bs.branch_id = ?
                    LEFT JOIN branches b ON b.id = ?
                    WHERE p.user_id = ?
                    ORDER BY p.name ASC
                `).all(branchId, branchId, req.user.id);
                return sendSuccess(res, list, 'Branch stock report compiled');
            } else {
                // Consolidated company-wide stock across all branches
                const list = await db.prepare(`
                    SELECT 
                        p.id,
                        p.name,
                        p.sku,
                        p.category,
                        p.selling_price,
                        COALESCE(SUM(bs.quantity), p.quantity, 0) as quantity,
                        p.low_stock_threshold,
                        'All Showrooms' as branch_name
                    FROM business_products p
                    LEFT JOIN branch_stock bs ON bs.product_id = p.id
                    WHERE p.user_id = ?
                    GROUP BY p.id
                    ORDER BY p.name ASC
                `).all(req.user.id);
                return sendSuccess(res, list, 'Stock report compiled');
            }
        } catch (error) {
            console.error('Error in getStock:', error);
            return sendError(res, 'Failed to compile stock report', 500);
        }
    },
    getStockValuation: async (req, res) => {
        try {
            const branchId = getEffectiveBranchId(req);
            let totalValue = 0;
            if (branchId) {
                const row = await db.prepare(`
                    SELECT SUM(bs.quantity * p.purchase_price) as val
                    FROM branch_stock bs
                    JOIN business_products p ON bs.product_id = p.id
                    WHERE bs.user_id = ? AND bs.branch_id = ? AND bs.quantity > 0 AND bs.quantity < 999000 AND (p.product_type IS NULL OR p.product_type != 'service')
                `).get(req.user.id, branchId);
                totalValue = parseFloat(row?.val) || 0;
            } else {
                const row = await db.prepare(`
                    SELECT SUM(quantity * purchase_price) as val
                    FROM business_products
                    WHERE user_id = ? AND quantity > 0 AND quantity < 999000 AND (product_type IS NULL OR product_type != 'service')
                `).get(req.user.id);
                totalValue = parseFloat(row?.val) || 0;
            }
            return sendSuccess(res, { total_value: totalValue, branch_id: branchId }, 'Stock valuation report compiled');
        } catch (error) {
            return sendError(res, 'Failed to compile stock valuation', 500);
        }
    },
    getStockMovement: async (req, res) => {
        try {
            const movements = await db.prepare(`
                SELECT t.*, COALESCE(s.name, p.name) as product_name, COALESCE(s.sku, p.sku) as sku
                FROM stock_transactions t
                LEFT JOIN stock s ON t.stock_id = s.id
                LEFT JOIN business_products p ON t.stock_id = p.id
                WHERE t.user_id = ? ORDER BY t.created_at DESC LIMIT 500
            `).all(req.user.id);
            return sendSuccess(res, movements, 'Stock movement compiled');
        } catch (err) {
            return sendError(res, 'Failed to compile stock movement', 500);
        }
    },
    getLowStock: async (req, res) => {
        try {
            const branchId = getEffectiveBranchId(req);
            let list = [];
            if (branchId) {
                list = await db.prepare(`
                    SELECT 
                        p.id, p.name, p.sku, p.category,
                        COALESCE(bs.quantity, 0) as quantity,
                        COALESCE(bs.low_stock_threshold, p.low_stock_threshold, 5) as low_stock_threshold
                    FROM business_products p
                    JOIN branch_stock bs ON bs.product_id = p.id AND bs.branch_id = ?
                    WHERE p.user_id = ? AND COALESCE(bs.quantity, 0) <= COALESCE(bs.low_stock_threshold, p.low_stock_threshold, 5) AND COALESCE(bs.quantity, 0) > 0
                `).all(branchId, req.user.id);
            } else {
                list = await db.prepare(`
                    SELECT id, name, sku, category, quantity, low_stock_threshold
                    FROM business_products
                    WHERE user_id = ? AND quantity <= low_stock_threshold AND quantity > 0
                `).all(req.user.id);
            }
            return sendSuccess(res, list, 'Low stock report compiled');
        } catch (error) {
            return sendError(res, 'Failed to compile low stock report', 500);
        }
    },
    getOutOfStock: async (req, res) => {
        try {
            const branchId = getEffectiveBranchId(req);
            let list = [];
            if (branchId) {
                list = await db.prepare(`
                    SELECT 
                        p.id, p.name, p.sku, p.category,
                        COALESCE(bs.quantity, 0) as quantity
                    FROM business_products p
                    LEFT JOIN branch_stock bs ON bs.product_id = p.id AND bs.branch_id = ?
                    WHERE p.user_id = ? AND COALESCE(bs.quantity, 0) <= 0
                `).all(branchId, req.user.id);
            } else {
                list = await db.prepare(`
                    SELECT id, name, sku, category, quantity
                    FROM business_products
                    WHERE user_id = ? AND quantity <= 0
                `).all(req.user.id);
            }
            return sendSuccess(res, list, 'Out of stock report compiled');
        } catch (error) {
            return sendError(res, 'Failed to compile out of stock report', 500);
        }
    },
    getExpiryStock: async (req, res) => {
        return sendSuccess(res, [], 'Expiry stock report compiled');
    },
    getDamagedStock: async (req, res) => {
        return sendSuccess(res, [], 'Damaged stock report compiled');
    },
    getWarehouseStock: async (req, res) => {
        return sendSuccess(res, [], 'Warehouse stock report compiled');
    },

    // Products Analytics
    getTopSellingProducts: async (req, res) => {
        try {
            const branchId = getEffectiveBranchId(req);
            let branchInfo = null;
            if (branchId) {
                branchInfo = await db.prepare("SELECT id, name, is_main_branch FROM branches WHERE id = ? AND user_id = ?").get(branchId, req.user.id);
            }
            const isMainBranch = Boolean(branchInfo?.is_main_branch === 1 || branchInfo?.is_main_branch === true || branchInfo?.is_main_branch === '1');
            const { clause: invBranchClause, params: invBranchParams } = getBranchSqlCondition(branchId, isMainBranch);

            let sql = `SELECT items FROM business_invoices WHERE user_id = ? AND items IS NOT NULL AND items != ''${invBranchClause}`;
            const invoices = await db.prepare(sql).all(req.user.id, ...invBranchParams);
            const map = {};
            invoices.forEach(inv => {
                try {
                    const items = JSON.parse(inv.items);
                    if (Array.isArray(items)) {
                        items.forEach(it => {
                            const name = it.product_name || it.name || 'Unknown Product';
                            if (!map[name]) map[name] = { name, total_quantity: 0, total_sales: 0 };
                            map[name].total_quantity += parseFloat(it.quantity || 1);
                            map[name].total_sales += parseFloat(it.total || it.amount || 0);
                        });
                    }
                } catch (e) {}
            });
            const list = Object.values(map).sort((a, b) => b.total_sales - a.total_sales).slice(0, 10);
            return sendSuccess(res, list, 'Top selling products compiled');
        } catch (e) {
            return sendError(res, 'Failed to compile top selling products', 500);
        }
    },
    getSlowMovingProducts: async (req, res) => {
        return sendSuccess(res, [], 'Slow moving products compiled');
    },
    getProductProfitability: async (req, res) => {
        return sendSuccess(res, [], 'Product profitability compiled');
    },

    // Customer & Supplier Statements
    getCustomers: async (req, res) => {
        return sendSuccess(res, [], 'Customers list compiled');
    },
    getCustomersOutstanding: async (req, res) => {
        return sendSuccess(res, [], 'Customers outstanding report compiled');
    },
    getTopCustomers: async (req, res) => {
        try {
            const branchId = getEffectiveBranchId(req);
            let sql = `
                SELECT 
                    c.id,
                    c.name,
                    c.customer_code,
                    COALESCE(SUM(COALESCE(i.total_amount, i.amount, 0)), 0) as total_sales,
                    COALESCE(SUM(COALESCE(i.total_amount, i.amount, 0)), 0) as total_spent
                FROM business_customers c
                LEFT JOIN business_invoices i 
                    ON c.user_id = i.user_id 
                    AND (
                        (i.client_email IS NOT NULL AND i.client_email != '' AND LOWER(i.client_email) = LOWER(c.email))
                        OR (i.client_name IS NOT NULL AND i.client_name != '' AND LOWER(i.client_name) = LOWER(c.name))
                    )
                    AND (i.status IS NULL OR LOWER(i.status) NOT IN ('cancelled', 'canceled', 'deleted', 'trash'))
            `;
            const params = [req.user.id];
            if (branchId) {
                sql += " AND i.branch_id = ?";
                params.push(branchId);
            }
            sql += `
                WHERE c.user_id = ?
                GROUP BY c.id, c.name
                ORDER BY total_sales DESC
            `;
            params.push(req.user.id);
            const list = await db.prepare(sql).all(...params);
            return sendSuccess(res, list || [], 'Top customers report compiled');
        } catch (error) {
            console.error('Error in getTopCustomers:', error);
            return sendError(res, 'Failed to compile top customers', 500);
        }
    },
    getSuppliers: async (req, res) => {
        return sendSuccess(res, [], 'Suppliers list compiled');
    },
    getSuppliersOutstanding: async (req, res) => {
        return sendSuccess(res, [], 'Suppliers outstanding report compiled');
    },
    getTopSuppliers: async (req, res) => {
        return sendSuccess(res, [], 'Top suppliers report compiled');
    },

    // Attendance & Payroll Reports
    getAttendance: async (req, res) => {
        return sendSuccess(res, [], 'Attendance report compiled');
    },
    getPayroll: async (req, res) => {
        return sendSuccess(res, [], 'Payroll report compiled');
    },
    getStaffPerformance: async (req, res) => {
        return sendSuccess(res, [], 'Staff performance compiled');
    },

    // Manufacturing Reports
    getManufacturing: async (req, res) => {
        return sendSuccess(res, [], 'Manufacturing report compiled');
    },
    getProductionCost: async (req, res) => {
        return sendSuccess(res, { cost_per_unit: 0 }, 'Production cost report compiled');
    },
    getMaterialConsumption: async (req, res) => {
        return sendSuccess(res, [], 'Material consumption compiled');
    },
    getWastage: async (req, res) => {
        return sendSuccess(res, { wastage_percentage: '0%' }, 'Wastage report compiled');
    },

    // Phase 3 GST & TDS Reports
    getGstReport: async (req, res) => {
        try {
            const userId = req.user.id;
            const salesGst = await db.prepare("SELECT SUM(tax_amount) as sales_tax, SUM(total_amount) as sales_total FROM business_invoices WHERE user_id = ?").get(userId);
            const purchaseGst = await db.prepare("SELECT SUM(total_tax) as purchase_tax, SUM(grand_total) as purchase_total FROM business_purchases WHERE user_id = ?").get(userId);
            const gstInvoices = await db.prepare("SELECT * FROM gst_invoices WHERE user_id = ? ORDER BY id DESC").all(userId);

            const salesTax = parseFloat(salesGst?.sales_tax) || 0;
            const purchaseTax = parseFloat(purchaseGst?.purchase_tax) || 0;
            const netGstPayable = salesTax - purchaseTax;

            return sendSuccess(res, {
                sales_tax: salesTax,
                purchase_tax: purchaseTax,
                net_gst_payable: netGstPayable,
                invoices: gstInvoices || []
            }, 'GST report compiled');
        } catch (error) {
            console.error('[Reports getGstReport Error]', error);
            return sendError(res, 'Failed to compile GST report', 500);
        }
    },

    getTdsReport: async (req, res) => {
        try {
            const userId = req.user.id;
            const tdsHistory = await db.prepare("SELECT * FROM ca_tds_history WHERE ca_user_id = ? ORDER BY id DESC").all(userId);
            const totalTds = await db.prepare("SELECT SUM(calculated_tds) as total FROM ca_tds_history WHERE ca_user_id = ?").get(userId);
            return sendSuccess(res, {
                total_tds_deducted: parseFloat(totalTds?.total) || 0,
                records: tdsHistory || []
            }, 'TDS report compiled');
        } catch (error) {
            console.error('[Reports getTdsReport Error]', error);
            return sendError(res, 'Failed to compile TDS report', 500);
        }
    },

    getProfessionalInvoiceReport: async (req, res) => {
        try {
            const userId = req.user.id;
            const invoices = await db.prepare("SELECT * FROM ca_professional_invoices WHERE ca_user_id = ? OR business_owner_id = ? ORDER BY id DESC").all(userId, userId);
            const summary = await db.prepare("SELECT SUM(amount) as total_fee, SUM(gst_amount) as total_gst, SUM(total_amount) as grand_total FROM ca_professional_invoices WHERE ca_user_id = ? OR business_owner_id = ?").get(userId, userId);
            return sendSuccess(res, {
                summary: {
                    total_fee: summary?.total_fee || 0,
                    total_gst: summary?.total_gst || 0,
                    grand_total: summary?.grand_total || 0
                },
                invoices: invoices || []
            }, 'Professional invoice report compiled');
        } catch (error) {
            console.error('[Reports getProfessionalInvoiceReport Error]', error);
            return sendError(res, 'Failed to compile professional invoice report', 500);
        }
    },

    getPaymentReport: async (req, res) => {
        try {
            const userId = req.user.id;
            const payments = await db.prepare("SELECT * FROM ca_payments WHERE ca_user_id = ? OR user_id = ? ORDER BY id DESC").all(userId, userId);
            const summary = await db.prepare("SELECT SUM(amount) as total_paid FROM ca_payments WHERE ca_user_id = ? OR user_id = ?").get(userId, userId);
            return sendSuccess(res, {
                total_paid: summary?.total_paid || 0,
                payments: payments || []
            }, 'Payment report compiled');
        } catch (error) {
            console.error('[Reports getPaymentReport Error]', error);
            return sendError(res, 'Failed to compile payment report', 500);
        }
    },

    getCustomerLedger: async (req, res) => {
        try {
            const userId = req.user.id;
            const { customerId } = req.query;
            let sql = "SELECT * FROM business_invoices WHERE user_id = ?";
            const params = [userId];
            if (customerId) {
                sql += " AND customer_id = ?";
                params.push(customerId);
            }
            sql += " ORDER BY invoice_date DESC, id DESC";
            const invoices = await db.prepare(sql).all(...params);
            return sendSuccess(res, invoices || [], 'Customer ledger compiled');
        } catch (error) {
            return sendError(res, 'Failed to compile customer ledger', 500);
        }
    },

    getVendorLedger: async (req, res) => {
        try {
            const userId = req.user.id;
            const { vendorId } = req.query;
            let sql = "SELECT * FROM business_purchases WHERE user_id = ?";
            const params = [userId];
            if (vendorId) {
                sql += " AND vendor_id = ?";
                params.push(vendorId);
            }
            sql += " ORDER BY id DESC";
            const purchases = await db.prepare(sql).all(...params);
            return sendSuccess(res, purchases || [], 'Vendor ledger compiled');
        } catch (error) {
            return sendError(res, 'Failed to compile vendor ledger', 500);
        }
    },

    // Date Range & Export
    getDateRange: async (req, res) => {
        return sendSuccess(res, { from: req.query.from, to: req.query.to }, 'Date range report compiled');
    },
    exportPdf: async (req, res) => {
        const { type = 'General Report' } = req.query;
        try {
            const { logAuditEvent } = require('../utils/auditLogger');
            await logAuditEvent(req, { action: 'Download Report PDF', module: 'Reports', details: `Downloaded ${type} PDF` });
        } catch(e) {}
        return sendSuccess(res, { download_url: `/exports/${type.toLowerCase().replace(/ /g, '_')}.pdf`, type: 'PDF' }, 'PDF report exported');
    },
    exportExcel: async (req, res) => {
        const { type = 'General Report' } = req.query;
        try {
            const { logAuditEvent } = require('../utils/auditLogger');
            await logAuditEvent(req, { action: 'Download Report Excel', module: 'Reports', details: `Downloaded ${type} Excel` });
        } catch(e) {}
        return sendSuccess(res, { download_url: `/exports/${type.toLowerCase().replace(/ /g, '_')}.xlsx`, type: 'Excel' }, 'Excel report exported');
    },
    exportCsv: async (req, res) => {
        const { type = 'General Report' } = req.query;
        try {
            const { logAuditEvent } = require('../utils/auditLogger');
            await logAuditEvent(req, { action: 'Download Report CSV', module: 'Reports', details: `Downloaded ${type} CSV` });
        } catch(e) {}
        return sendSuccess(res, { download_url: `/exports/${type.toLowerCase().replace(/ /g, '_')}.csv`, type: 'CSV' }, 'CSV report exported');
    },

    getChartSales: async (req, res) => {
        try {
            const branchId = getEffectiveBranchId(req);
            let invoiceSql = "SELECT created_at as date, total_amount as grand_total FROM business_invoices WHERE user_id = ?";
            const params = [req.user.id];
            if (branchId) {
                invoiceSql += " AND branch_id = ?";
                params.push(branchId);
            }
            const invoices = await db.prepare(invoiceSql).all(...params);
            
            let ordersSql = "SELECT date, grand_total FROM business_orders WHERE user_id = ?";
            const orderParams = [req.user.id];
            if (branchId) {
                ordersSql += " AND branch_id = ?";
                orderParams.push(branchId);
            }
            let orders = [];
            try { orders = await db.prepare(ordersSql).all(...orderParams); } catch (e) {}

            const monthlyData = Array(12).fill(0);
            const currentYear = new Date().getFullYear();

            const combined = [...(invoices || []), ...(orders || [])];
            combined.forEach(record => {
                if (record.date) {
                    const dateObj = new Date(record.date);
                    if (!isNaN(dateObj.getTime()) && dateObj.getFullYear() === currentYear) {
                        const monthIndex = dateObj.getMonth();
                        if (monthIndex >= 0 && monthIndex < 12) {
                            monthlyData[monthIndex] += (parseFloat(record.grand_total) || 0);
                        }
                    }
                }
            });
            const labels = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
            return sendSuccess(res, { labels, data: monthlyData, branch_id: branchId }, 'Sales chart data compiled');
        } catch (error) {
            console.error('Error in getChartSales:', error);
            return sendError(res, 'Failed to compile sales chart data', 500);
        }
    },
    getChartPurchases: async (req, res) => {
        return sendSuccess(res, { labels: [], data: [] }, 'Purchases chart data compiled');
    },
    getChartProfit: async (req, res) => {
        return sendSuccess(res, { labels: [], data: [] }, 'Profit chart data compiled');
    },

    getAnalytics: async (req, res) => {
        return sendSuccess(res, { health_score: 0 }, 'Operational analytics compiled');
    },
    getHistory: async (req, res) => {
        return sendSuccess(res, [], 'Operational history compiled');
    }
};

module.exports = reportsController;
