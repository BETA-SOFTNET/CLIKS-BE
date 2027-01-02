const db = require('../db/connection');

const getByteLengthFromData = (dataStr) => {
    if (!dataStr || typeof dataStr !== 'string') return 0;
    const base64 = dataStr.replace(/^data:[^;]+;base64,/, '');
    try {
        return Buffer.byteLength(base64, 'base64');
    } catch {
        return 0;
    }
};

const recordUserStorageFile = async ({
    userId,
    userEmail = null,
    fileName,
    fileType = 'application/octet-stream',
    fileSize = 0,
    storagePath,
    moduleName = 'General'
}) => {
    try {
        if (!userId || !storagePath) return;
        const sizeBytes = Math.max(0, Number(fileSize) || 0);
        if (sizeBytes <= 0) return;

        let resolvedEmail = userEmail;
        if (!resolvedEmail) {
            const u = await db.prepare('SELECT email FROM users WHERE id = ?').get(userId);
            resolvedEmail = u?.email || `user_${userId}`;
        }

        const safeName = String(fileName || storagePath.split('/').pop() || 'file').slice(0, 255);
        await db.prepare(`
            INSERT INTO user_storage_files (user_id, user_email, file_name, file_type, file_size, storage_path, module)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(userId, String(resolvedEmail).toLowerCase(), safeName, String(fileType || 'application/octet-stream'), sizeBytes, String(storagePath), String(moduleName || 'General'));
    } catch (err) {
        console.warn('[StorageUsageHelper] Failed to record file usage:', err?.message || err);
    }
};

const USER_DATA_TABLES = [
    // Audit & Tax
    { table: 'gst_credentials', userCol: 'user_id', module: 'audit_tax' },
    { table: 'eway_bills', userCol: 'user_id', module: 'audit_tax' },
    { table: 'ca_tasks', userCol: 'business_owner_id', module: 'audit_tax' },
    { table: 'ca_audit_sessions', userCol: 'business_owner_id', module: 'audit_tax' },
    { table: 'ca_professional_invoices', userCol: 'ca_user_id', module: 'audit_tax' },
    { table: 'ca_payments', userCol: 'business_owner_id', module: 'audit_tax' },
    { table: 'ca_messages', userCol: 'sender_id', module: 'audit_tax' },
    { table: 'tax_records', userCol: 'user_id', module: 'audit_tax' },
    { table: 'finance_reports', userCol: 'user_id', module: 'audit_tax' },
    // Sales & Purchases
    { table: 'invoices', userCol: 'user_id', module: 'sales_purchases' },
    { table: 'business_invoices', userCol: 'user_id', module: 'sales_purchases' },
    { table: 'sales_invoices', userCol: 'user_id', module: 'sales_purchases' },
    { table: 'business_customers', userCol: 'user_id', module: 'sales_purchases' },
    { table: 'business_purchases', userCol: 'user_id', module: 'sales_purchases' },
    { table: 'vendors', userCol: 'user_id', module: 'sales_purchases' },
    { table: 'delivery_challans', userCol: 'user_id', module: 'sales_purchases' },
    { table: 'business_loyalty_settings', userCol: 'user_id', module: 'sales_purchases' },
    { table: 'customer_loyalty_wallets', userCol: 'user_id', module: 'sales_purchases' },
    { table: 'customer_loyalty_transactions', userCol: 'user_id', module: 'sales_purchases' },
    // Expenses & Finance
    { table: 'expenses', userCol: 'user_id', module: 'expenses' },
    { table: 'transactions', userCol: 'user_id', module: 'expenses' },
    { table: 'income', userCol: 'user_id', module: 'expenses' },
    { table: 'budgets', userCol: 'user_id', module: 'expenses' },
    { table: 'savings', userCol: 'user_id', module: 'expenses' },
    { table: 'investments', userCol: 'user_id', module: 'expenses' },
    { table: 'debts', userCol: 'user_id', module: 'expenses' },
    { table: 'planned_payments', userCol: 'user_id', module: 'expenses' },
    { table: 'accounts', userCol: 'user_id', module: 'expenses' },
    { table: 'bank_accounts', userCol: 'user_id', module: 'expenses' },
    { table: 'business_wallets', userCol: 'user_id', module: 'expenses' },
    { table: 'business_wallet_transactions', userCol: 'user_id', module: 'expenses' },
    { table: 'money_trackers', userCol: 'user_id', module: 'expenses' },
    // HR & Payroll
    { table: 'business_employees', userCol: 'user_id', module: 'hr_payroll' },
    { table: 'salary_records', userCol: 'user_id', module: 'hr_payroll' },
    { table: 'people', userCol: 'user_id', module: 'hr_payroll' },
    { table: 'people_records', userCol: 'user_id', module: 'hr_payroll' },
    { table: 'branches', userCol: 'user_id', module: 'hr_payroll' },
    // Inventory, Products, Profile & Settings
    { table: 'business_products', userCol: 'user_id', module: 'inventory_media' },
    { table: 'product_categories', userCol: 'user_id', module: 'inventory_media' },
    { table: 'product_images', userCol: 'user_id', module: 'inventory_media' },
    { table: 'inventory', userCol: 'user_id', module: 'inventory_media' },
    { table: 'stock', userCol: 'user_id', module: 'inventory_media' },
    { table: 'manufacturing_boms', userCol: 'user_id', module: 'inventory_media' },
    { table: 'production_orders', userCol: 'user_id', module: 'inventory_media' },
    { table: 'users', userCol: 'id', module: 'inventory_media' }
];

const calculateUserDatabaseUsage = async (userId) => {
    const moduleBytes = {
        audit_tax: 0,
        sales_purchases: 0,
        expenses: 0,
        hr_payroll: 0,
        inventory_media: 0
    };
    let totalBytes = 0;
    let totalRecords = 0;

    if (!userId) {
        return { totalBytes, totalRecords, moduleBytes };
    }

    for (const entry of USER_DATA_TABLES) {
        try {
            const rows = await db.prepare(`SELECT * FROM ${entry.table} WHERE ${entry.userCol} = ?`).all(userId);
            if (Array.isArray(rows) && rows.length > 0) {
                const bytes = Buffer.byteLength(JSON.stringify(rows), 'utf8');
                moduleBytes[entry.module] = (moduleBytes[entry.module] || 0) + bytes;
                totalBytes += bytes;
                totalRecords += rows.length;
            }
        } catch {
            // Skip tables or columns that do not exist in this environment
        }
    }

    return { totalBytes, totalRecords, moduleBytes };
};

module.exports = {
    getByteLengthFromData,
    recordUserStorageFile,
    calculateUserDatabaseUsage
};
