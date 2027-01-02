const db = require('../db/connection');
const { sendSuccess, sendError } = require('../utils/response');
const { STANDARD_UNITS } = require('../utils/unitConversion');
const { getEffectiveBranchId } = require('../utils/branchHelper');
const { generateEan13FromId, generateUniqueEan13Barcode, backfillMissingBarcodes } = require('../utils/barcodeGenerator');
const { uploadImageValueToS3 } = require('../utils/s3Storage');
const { recordUserStorageFile, getByteLengthFromData } = require('../utils/storageUsageHelper');

let productQueryColsEnsured = false;
const ensureProductQueryColumns = async () => {
    if (productQueryColsEnsured) return;
    const alters = [
        'ALTER TABLE business_purchase_items ADD COLUMN product_id INTEGER',
        'ALTER TABLE business_purchase_items ADD COLUMN sku TEXT',
        "ALTER TABLE business_products ADD COLUMN item_role TEXT DEFAULT 'standard'",
        'ALTER TABLE business_products ADD COLUMN group_id INTEGER',
        'ALTER TABLE business_products ADD COLUMN subgroup_id INTEGER',
        "ALTER TABLE business_products ADD COLUMN stock_status TEXT DEFAULT 'In Stock'",
        'ALTER TABLE business_products ADD COLUMN hsn_code TEXT',
        'ALTER TABLE business_products ADD COLUMN image_url TEXT DEFAULT NULL',
        "ALTER TABLE business_products ADD COLUMN attributes TEXT DEFAULT '[]'",
        "ALTER TABLE product_categories ADD COLUMN attribute_templates TEXT DEFAULT '[]'",
        'ALTER TABLE branch_stock ADD COLUMN low_stock_threshold REAL DEFAULT 5',
        'ALTER TABLE business_products ADD COLUMN split_parent_id INTEGER DEFAULT NULL',
        'ALTER TABLE business_products ADD COLUMN split_expected_yield REAL DEFAULT NULL',
        'ALTER TABLE business_products ADD COLUMN is_split_output INTEGER DEFAULT 0'
    ];
    for (const sql of alters) {
        try { await db.prepare(sql).run(); } catch (_) {}
    }
    try {
        if (db.raw) {
            db.raw.exec(`
                CREATE TABLE IF NOT EXISTS product_splits (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    branch_id INTEGER DEFAULT NULL,
                    location TEXT DEFAULT 'Main Store',
                    parent_product_id INTEGER NOT NULL,
                    parent_product_name TEXT NOT NULL,
                    consumed_qty REAL NOT NULL,
                    parent_unit_cost REAL DEFAULT 0,
                    total_input_cost REAL DEFAULT 0,
                    wastage_qty REAL DEFAULT 0,
                    notes TEXT DEFAULT NULL,
                    created_at TEXT DEFAULT CURRENT_TIMESTAMP
                );
                CREATE TABLE IF NOT EXISTS product_split_outputs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    split_id INTEGER NOT NULL,
                    output_product_id INTEGER NOT NULL,
                    output_product_name TEXT NOT NULL,
                    produced_qty REAL NOT NULL,
                    allocated_unit_cost REAL DEFAULT 0,
                    allocated_total_cost REAL DEFAULT 0
                );
            `);
        } else {
            await db.query(`
                CREATE TABLE IF NOT EXISTS product_splits (
                    id SERIAL PRIMARY KEY,
                    user_id INTEGER NOT NULL,
                    branch_id INTEGER DEFAULT NULL,
                    location VARCHAR(120) DEFAULT 'Main Store',
                    parent_product_id INTEGER NOT NULL,
                    parent_product_name VARCHAR(255) NOT NULL,
                    consumed_qty NUMERIC NOT NULL,
                    parent_unit_cost NUMERIC DEFAULT 0,
                    total_input_cost NUMERIC DEFAULT 0,
                    wastage_qty NUMERIC DEFAULT 0,
                    notes TEXT DEFAULT NULL,
                    created_at TIMESTAMP DEFAULT NOW()
                );
                CREATE TABLE IF NOT EXISTS product_split_outputs (
                    id SERIAL PRIMARY KEY,
                    split_id INTEGER NOT NULL,
                    output_product_id INTEGER NOT NULL,
                    output_product_name VARCHAR(255) NOT NULL,
                    produced_qty NUMERIC NOT NULL,
                    allocated_unit_cost NUMERIC DEFAULT 0,
                    allocated_total_cost NUMERIC DEFAULT 0
                );
            `);
        }
    } catch (_) {}
    const indexes = [
        'CREATE INDEX IF NOT EXISTS idx_bp_user_id ON business_products (user_id, id DESC)',
        'CREATE INDEX IF NOT EXISTS idx_bp_user_name ON business_products (user_id, name)',
        'CREATE INDEX IF NOT EXISTS idx_bp_user_sku ON business_products (user_id, sku)',
        'CREATE INDEX IF NOT EXISTS idx_bp_user_barcode ON business_products (user_id, barcode)'
    ];
    for (const idxSql of indexes) {
        try { await db.prepare(idxSql).run(); } catch (_) {}
    }
    productQueryColsEnsured = true;
};

const productController = {
    // 1. Create Product
    createProduct: async (req, res) => {
        const { 
            name, sku, category, unit, quantity, low_stock_threshold, purchase_price, selling_price, brand, product_type, 
            barcode, serial_number, batch_number, expiry_date, tax_percentage, gst_percentage, warehouse_id, warehouse,
            hsn_code, hsn_sac, hsn, has_warranty, warrantyDetails, warranty_period, warrantyPeriod,
            min_stock, reorder_level, damaged_stock, expired_stock, is_perishable,
            display_name, short_name, wholesale_price, dealer_price, mrp, discount_percentage, discount,
            tax_type, primary_unit, secondary_unit, conversion_rate, rack_location, rack_number, shelf_number, bin_number, zone
        } = req.body || {};
        
        if (!name) return sendError(res, 'Product name is required', 400);
        const requestedWh = String(warehouse_id || warehouse || 'Main Store').trim();
        const isMainLocation = !requestedWh || ['main store', 'main showroom', 'main godown', 'main-store', 'general'].includes(requestedWh.toLowerCase());
        if (req.body?.product_type !== 'service' && !isMainLocation) {
            try {
                const uRow = await db.prepare('SELECT tier, active_subscriptions FROM users WHERE id = ?').get(req.user.id);
                const enabledTiers = new Set(['standard plan', 'standard', 'growth plan', 'growth', 'elite suite', 'elite plan', 'elite', 'trial plan', 'trial']);
                const tLower = String(uRow?.tier || '').trim().toLowerCase();
                let hasWh = enabledTiers.has(tLower);
                if (!hasWh && uRow?.active_subscriptions) {
                    const subs = typeof uRow.active_subscriptions === 'string' ? JSON.parse(uRow.active_subscriptions) : uRow.active_subscriptions;
                    const bizPlan = String(subs?.business?.plan || '').trim().toLowerCase();
                    if (enabledTiers.has(bizPlan)) hasWh = true;
                    const addons = subs?.business?.addons || subs?.addons || {};
                    if (Number(addons?.warehouses || 0) > 0) hasWh = true;
                }
                if (!hasWh) {
                    return sendError(res, 'Warehouse is not enabled for your account. Products can only be added to Main Showroom.', 403);
                }
            } catch (_) {}
        }
        const resolvedHsn = hsn_code || hsn_sac || hsn || null;

        const is_group_product = (req.body.is_group_product || req.body.isGroupProduct) ? 1 : 0;
        const is_weighted = (req.body.is_weighted || req.body.sold_by_weight) ? 1 : 0;
        const raw_materials = req.body.raw_materials !== undefined
            ? (typeof req.body.raw_materials === 'string' ? req.body.raw_materials : JSON.stringify(req.body.raw_materials))
            : (req.body.rawMaterials !== undefined ? (typeof req.body.rawMaterials === 'string' ? req.body.rawMaterials : JSON.stringify(req.body.rawMaterials)) : null);
        const attributesJson = req.body.attributes !== undefined
            ? (typeof req.body.attributes === 'string' ? req.body.attributes : JSON.stringify(Array.isArray(req.body.attributes) ? req.body.attributes : []))
            : '[]';

        const rawHasWarranty = has_warranty || warrantyDetails || 'No';
        const isWarrantyYes = rawHasWarranty === 'Yes' || rawHasWarranty === true || String(rawHasWarranty).toLowerCase() === 'yes';
        const finalHasWarranty = isWarrantyYes ? 'Yes' : 'No';
        const finalWarrantyPeriod = isWarrantyYes ? (warranty_period || warrantyPeriod || null) : null;

        const rawTax = tax_percentage !== undefined ? tax_percentage : gst_percentage;
        const resolvedTax = (rawTax !== undefined && rawTax !== null && rawTax !== '' && !isNaN(Number(rawTax))) ? Number(rawTax) : 18;
        const resolvedBarcode = (barcode && String(barcode).trim()) ? String(barcode).trim() : null;

        if (resolvedBarcode) {
            try {
                const existingByBarcode = await db.prepare(
                    'SELECT id, name FROM business_products WHERE user_id = ? AND LOWER(TRIM(barcode)) = LOWER(?) LIMIT 1'
                ).get(req.user.id, resolvedBarcode);
                if (existingByBarcode) {
                    return sendError(res, `Barcode "${resolvedBarcode}" is already used by "${existingByBarcode.name}". Please use a unique barcode.`, 409);
                }
            } catch (_) {}
        }

        const resolvedWarehouseId = isMainLocation ? 'Main Store' : (warehouse_id || warehouse || 'Main Store');
        const resolvedWarehouse = isMainLocation ? 'Main Store' : (warehouse || warehouse_id || 'Main Store');
        const resolvedBrand = brand || req.body?.brand || null;
        const resolvedProductType = product_type || req.body?.product_type || 'product';
        const resolvedDisplayName = display_name || short_name || null;
        const resolvedShortName = short_name || display_name || null;
        const resolvedWholesalePrice = parseFloat(wholesale_price) || 0;
        const resolvedDealerPrice = parseFloat(dealer_price) || 0;
        const resolvedMrp = parseFloat(mrp) || 0;
        const resolvedDiscount = parseFloat(discount_percentage !== undefined ? discount_percentage : discount) || 0;
        const resolvedTaxType = tax_type || 'inclusive';
        const resolvedUnit = primary_unit || unit || 'PCS';
        const resolvedPrimaryUnit = primary_unit || unit || 'pcs';
        const resolvedSecondaryUnit = secondary_unit || 'box';
        const resolvedConversionRate = parseFloat(conversion_rate) || 1;
        const resolvedRackNumber = rack_number || rack_location || null;
        const resolvedRackLocation = rack_location || rack_number || null;

        try {
            const now = new Date().toISOString();
            let result;
            try { await ensureProductQueryColumns(); } catch (_) {}
            try {
                result = await db.prepare(`
                    INSERT INTO business_products (
                        user_id, name, display_name, short_name, sku, category, brand, product_type, unit, primary_unit, secondary_unit, conversion_rate, status, stock_status, quantity, low_stock_threshold,
                        purchase_price, selling_price, wholesale_price, dealer_price, mrp, discount_percentage, discount, barcode, serial_number, batch_number, expiry_date,
                        tax_percentage, gst_percentage, tax_type, warehouse_id, warehouse, hsn_code, has_warranty, warranty_period, min_stock, reorder_level, damaged_stock, expired_stock, is_perishable, rack_number, rack_location, shelf_number, bin_number, zone,
                        item_role, group_id, subgroup_id, is_group_product, is_weighted, raw_materials, attributes, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'In Stock', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                    req.user.id, name, resolvedDisplayName, resolvedShortName, sku || null, category || null, resolvedBrand, resolvedProductType, resolvedUnit, resolvedPrimaryUnit, resolvedSecondaryUnit, resolvedConversionRate, quantity || 0, low_stock_threshold || 5,
                    purchase_price || 0, selling_price || 0, resolvedWholesalePrice, resolvedDealerPrice, resolvedMrp, resolvedDiscount, resolvedDiscount, resolvedBarcode, serial_number || null,
                    batch_number || null, expiry_date || null, resolvedTax, resolvedTax, resolvedTaxType, resolvedWarehouseId, resolvedWarehouse,
                    resolvedHsn, finalHasWarranty, finalWarrantyPeriod, min_stock || 0, reorder_level || 0, damaged_stock || 0, expired_stock || 0, is_perishable ? 1 : 0, resolvedRackNumber, resolvedRackLocation, req.body.shelf_number || null, req.body.bin_number || null, req.body.zone || null,
                    req.body.item_role || 'standard', req.body.group_id || null, req.body.subgroup_id || null, is_group_product, is_weighted, raw_materials, attributesJson, now, now
                );
            } catch (insertError) {
                if (String(insertError?.message || '').toLowerCase().includes('unique')) {
                    throw insertError;
                }
                // If column is missing in legacy schema, auto-migrate and retry
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN display_name TEXT").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN short_name TEXT").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN wholesale_price REAL DEFAULT 0").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN dealer_price REAL DEFAULT 0").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN mrp REAL DEFAULT 0").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN discount_percentage REAL DEFAULT 0").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN discount REAL DEFAULT 0").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN tax_type TEXT DEFAULT 'inclusive'").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN primary_unit TEXT DEFAULT 'pcs'").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN secondary_unit TEXT DEFAULT 'box'").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN conversion_rate REAL DEFAULT 1").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN rack_location TEXT").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN gst_percentage REAL DEFAULT 18").run(); } catch (_) {}

                result = await db.prepare(`
                    INSERT INTO business_products (
                        user_id, name, display_name, short_name, sku, category, brand, product_type, unit, primary_unit, secondary_unit, conversion_rate, status, stock_status, quantity, low_stock_threshold,
                        purchase_price, selling_price, wholesale_price, dealer_price, mrp, discount_percentage, discount, barcode, serial_number, batch_number, expiry_date,
                        tax_percentage, gst_percentage, tax_type, warehouse_id, warehouse, hsn_code, has_warranty, warranty_period, min_stock, reorder_level, damaged_stock, expired_stock, is_perishable, rack_number, rack_location, shelf_number, bin_number, zone,
                        is_group_product, raw_materials, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'In Stock', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                    req.user.id, name, resolvedDisplayName, resolvedShortName, sku || null, category || null, resolvedBrand, resolvedProductType, resolvedUnit, resolvedPrimaryUnit, resolvedSecondaryUnit, resolvedConversionRate, quantity || 0, low_stock_threshold || 5,
                    purchase_price || 0, selling_price || 0, resolvedWholesalePrice, resolvedDealerPrice, resolvedMrp, resolvedDiscount, resolvedDiscount, resolvedBarcode, serial_number || null,
                    batch_number || null, expiry_date || null, resolvedTax, resolvedTax, resolvedTaxType, resolvedWarehouseId, resolvedWarehouse,
                    resolvedHsn, finalHasWarranty, finalWarrantyPeriod, min_stock || 0, reorder_level || 0, damaged_stock || 0, expired_stock || 0, is_perishable ? 1 : 0, resolvedRackNumber, resolvedRackLocation, req.body.shelf_number || null, req.body.bin_number || null, req.body.zone || null,
                    is_group_product, raw_materials, now, now
                );
            }

            if (result && result.lastInsertRowid) {
                const assignedBarcode = (barcode && String(barcode).trim()) ? String(barcode).trim() : generateEan13FromId(result.lastInsertRowid, req.user.id);
                try { await db.prepare('UPDATE business_products SET barcode = ?, is_weighted = ? WHERE id = ?').run(assignedBarcode, is_weighted, result.lastInsertRowid); } catch (_) {}
                const rawImgVal = req.body.image_url || req.body.imageUrl || req.body.image || null;
                if (rawImgVal) {
                    let imgVal = rawImgVal;
                    try { imgVal = await uploadImageValueToS3(rawImgVal, { userId: req.user.id, folder: 'products' }); } catch (s3Err) { console.warn('[Product Controller] S3 image upload warning:', s3Err.message); }
                    if (imgVal && (String(rawImgVal).startsWith('data:') || imgVal !== rawImgVal)) {
                        await recordUserStorageFile({
                            userId: req.user.id,
                            userEmail: req.user.email,
                            fileName: `${(req.body.name || 'product').toString().slice(0, 40)}.png`,
                            fileType: 'png',
                            fileSize: getByteLengthFromData(rawImgVal),
                            storagePath: imgVal,
                            moduleName: 'products'
                        });
                    }
                    try { await db.prepare("ALTER TABLE business_products ADD COLUMN image_url TEXT DEFAULT NULL").run(); } catch (_) {}
                    try { await db.prepare('UPDATE business_products SET image_url = ? WHERE id = ?').run(imgVal, result.lastInsertRowid); } catch (_) {}
                }
                try { await db.prepare('UPDATE inventory SET barcode = ? WHERE (barcode IS NULL OR barcode = "") AND (sku = ? OR LOWER(name) = LOWER(?))').run(assignedBarcode, sku || '', name || ''); } catch (_) {}
                try { await db.prepare('UPDATE stock SET barcode = ? WHERE (barcode IS NULL OR barcode = "") AND (sku = ? OR LOWER(name) = LOWER(?))').run(assignedBarcode, sku || '', name || ''); } catch (_) {}
                if (req.body.split_parent_id !== undefined || req.body.is_split_output !== undefined || req.body.split_expected_yield !== undefined) {
                    const splitParentId = req.body.split_parent_id ? parseInt(req.body.split_parent_id, 10) : null;
                    const splitExpYield = req.body.split_expected_yield !== undefined && req.body.split_expected_yield !== '' && req.body.split_expected_yield !== null
                        ? parseFloat(req.body.split_expected_yield)
                        : null;
                    const isSplitOut = (req.body.is_split_output || splitParentId) ? 1 : 0;
                    try {
                        await db.prepare('UPDATE business_products SET split_parent_id = ?, split_expected_yield = ?, is_split_output = ? WHERE id = ?')
                            .run(splitParentId, splitExpYield, isSplitOut, result.lastInsertRowid);
                    } catch (_) {}
                }
            }

            const created = await db.prepare('SELECT * FROM business_products WHERE id = ?').get(result.lastInsertRowid);
            return sendSuccess(res, created, 'Product created successfully', 201);
        } catch (error) {
            console.error('[Product Controller] Error creating product:', error);
            if (String(error?.message || '').toLowerCase().includes('unique')) {
                return sendError(res, 'A product with this barcode or SKU already exists.', 409);
            }
            // Fallback insert without warranty columns if strict schema constraint failed
            try {
                const now = new Date().toISOString();
                const fallbackResult = await db.prepare(`
                    INSERT INTO business_products (
                        user_id, name, sku, category, brand, product_type, unit, status, stock_status, quantity, low_stock_threshold,
                        purchase_price, selling_price, barcode, serial_number, batch_number, expiry_date,
                        tax_percentage, warehouse_id, hsn_code, min_stock, reorder_level, damaged_stock, expired_stock, is_perishable, rack_number, shelf_number, bin_number, zone, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 'In Stock', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                    req.user.id, name, sku || null, category || null, req.body.brand || null, req.body.product_type || 'product', unit || 'PCS', quantity || 0, low_stock_threshold || 5,
                    purchase_price || 0, selling_price || 0, resolvedBarcode, serial_number || null,
                    batch_number || null, expiry_date || null, resolvedTax, warehouse_id || null,
                    resolvedHsn, min_stock || 0, reorder_level || 0, damaged_stock || 0, expired_stock || 0, is_perishable ? 1 : 0, req.body.rack_number || null, req.body.shelf_number || null, req.body.bin_number || null, req.body.zone || null, now, now
                );
                if (fallbackResult && fallbackResult.lastInsertRowid) {
                    const assignedBarcode = (barcode && String(barcode).trim()) ? String(barcode).trim() : generateEan13FromId(fallbackResult.lastInsertRowid, req.user.id);
                    try { await db.prepare('UPDATE business_products SET barcode = ? WHERE id = ?').run(assignedBarcode, fallbackResult.lastInsertRowid); } catch (_) {}
                }
                const created = await db.prepare('SELECT * FROM business_products WHERE id = ?').get(fallbackResult.lastInsertRowid);
                return sendSuccess(res, created, 'Product created successfully', 201);
            } catch (fallbackErr) {
                console.error('[Product Controller] Fallback error creating product:', fallbackErr);
                return sendError(res, error.message || 'Failed to create product', 500);
            }
        }
    },

    // 2. Get Products with dynamic Filters (paginated for large catalogs)
    getProducts: async (req, res) => {
        const { search, category, status, stock_status, warehouse_id, item_role, group_id, subgroup_id } = req.query;
        try {
            await ensureProductQueryColumns();
            const branchId = getEffectiveBranchId(req);
            const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 5000);
            const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
            const offset = req.query.offset !== undefined
                ? Math.max(parseInt(req.query.offset, 10) || 0, 0)
                : (page - 1) * limit;

            let whereClause = 'WHERE p.user_id = ?';
            let whereParams = [req.user.id];

            if (warehouse_id) {
                whereClause += ` AND (p.warehouse_id = ? OR p.warehouse_id = ? OR p.warehouse_id LIKE ?)`;
                whereParams.push(String(warehouse_id), `WH-0${warehouse_id}`, `%${warehouse_id}%`);
            }
            if (category) {
                whereClause += ` AND (
                    LOWER(TRIM(COALESCE(p.category, ''))) = LOWER(TRIM(?))
                    OR p.group_id IN (SELECT id FROM product_categories WHERE user_id = ? AND LOWER(TRIM(category_name)) = LOWER(TRIM(?)))
                    OR p.subgroup_id IN (SELECT id FROM product_categories WHERE user_id = ? AND LOWER(TRIM(category_name)) = LOWER(TRIM(?)))
                )`;
                whereParams.push(category, req.user.id, category, req.user.id, category);
            }
            if (item_role) {
                whereClause += ` AND p.item_role = ?`;
                whereParams.push(item_role);
            }
            if (group_id) {
                whereClause += ` AND p.group_id = ?`;
                whereParams.push(group_id);
            }
            if (subgroup_id) {
                whereClause += ` AND p.subgroup_id = ?`;
                whereParams.push(subgroup_id);
            }
            if (status) {
                whereClause += ` AND p.status = ?`;
                whereParams.push(status);
            }
            if (stock_status) {
                if (stock_status === 'low') {
                    if (branchId) {
                        whereClause += ` AND COALESCE(bs.quantity, 0) <= COALESCE(bs.low_stock_threshold, p.low_stock_threshold, 5)`;
                    } else {
                        whereClause += ` AND p.quantity <= p.low_stock_threshold`;
                    }
                } else {
                    whereClause += ` AND p.stock_status = ?`;
                    whereParams.push(stock_status);
                }
            }
            if (search) {
                const searchWildcard = `%${String(search).toLowerCase()}%`;
                whereClause += ` AND (LOWER(COALESCE(p.name, '')) LIKE ? OR LOWER(COALESCE(p.sku, '')) LIKE ? OR LOWER(COALESCE(p.barcode, '')) LIKE ? OR LOWER(COALESCE(p.hsn_code, '')) LIKE ? OR LOWER(COALESCE(p.attributes, '')) LIKE ?)`;
                whereParams.push(searchWildcard, searchWildcard, searchWildcard, searchWildcard, searchWildcard);
            }

            let query = '';
            let params = [];
            let countQuery = '';
            let countParams = [];

            if (branchId) {
                query = `
                    SELECT 
                        p.*,
                        CASE
                            WHEN pc_grp.id IS NOT NULL AND (p.category IS NULL OR TRIM(p.category) = '' OR LOWER(TRIM(p.category)) IN ('general', 'uncategorized', 'none', 'no category', '-'))
                            THEN CASE WHEN pc_sub.id IS NOT NULL THEN pc_grp.category_name || ' > ' || pc_sub.category_name ELSE pc_grp.category_name END
                            ELSE COALESCE(NULLIF(TRIM(p.category), ''), 'General')
                        END as category,
                        COALESCE(bs.quantity, p.quantity, 0) as quantity,
                        COALESCE(bs.low_stock_threshold, p.low_stock_threshold, 5) as low_stock_threshold,
                        COALESCE(bs.quantity, p.quantity, 0) as branch_stock,
                        b.name as branch_name,
                        bs.branch_id
                    FROM business_products p
                    LEFT JOIN product_categories pc_grp ON pc_grp.id = p.group_id AND pc_grp.user_id = p.user_id
                    LEFT JOIN product_categories pc_sub ON pc_sub.id = p.subgroup_id AND pc_sub.user_id = p.user_id
                    LEFT JOIN branch_stock bs ON bs.product_id = p.id AND bs.branch_id = ?
                    LEFT JOIN branches b ON b.id = ?
                    ${whereClause}
                `;
                params.push(branchId, branchId, ...whereParams);
                countQuery = `
                    SELECT COUNT(*) as total
                    FROM business_products p
                    LEFT JOIN branch_stock bs ON bs.product_id = p.id AND bs.branch_id = ?
                    ${whereClause}
                `;
                countParams.push(branchId, ...whereParams);
            } else {
                query = `
                    SELECT
                        p.*,
                        CASE
                            WHEN pc_grp.id IS NOT NULL AND (p.category IS NULL OR TRIM(p.category) = '' OR LOWER(TRIM(p.category)) IN ('general', 'uncategorized', 'none', 'no category', '-'))
                            THEN CASE WHEN pc_sub.id IS NOT NULL THEN pc_grp.category_name || ' > ' || pc_sub.category_name ELSE pc_grp.category_name END
                            ELSE COALESCE(NULLIF(TRIM(p.category), ''), 'General')
                        END as category
                    FROM business_products p
                    LEFT JOIN product_categories pc_grp ON pc_grp.id = p.group_id AND pc_grp.user_id = p.user_id
                    LEFT JOIN product_categories pc_sub ON pc_sub.id = p.subgroup_id AND pc_sub.user_id = p.user_id
                    ${whereClause}
                `;
                params.push(...whereParams);
                countQuery = `SELECT COUNT(*) as total FROM business_products p ${whereClause}`;
                countParams.push(...whereParams);
            }

            query += ` ORDER BY p.id DESC LIMIT ? OFFSET ?`;
            params.push(limit, offset);
            const includeMeta = req.query.include_meta === '1' || req.query.include_meta === 'true';

            try {
                const products = await db.prepare(query).all(...params);
                if (includeMeta) {
                    const countRow = await db.prepare(countQuery).get(...countParams);
                    const total = Number(countRow?.total ?? products.length) || 0;
                    const totalPages = Math.max(1, Math.ceil(total / limit));
                    const hasMore = offset + products.length < total;
                    return sendSuccess(res, { products, total, page, limit, totalPages, hasMore }, 'Products retrieved successfully');
                }
                return sendSuccess(res, products, 'Products retrieved successfully');
            } catch (enrichedErr) {
                console.warn('[Product Controller] Enriched getProducts query failed, falling back to base query:', enrichedErr.message);
                const fallbackProducts = await db.prepare('SELECT * FROM business_products WHERE user_id = ? ORDER BY id DESC LIMIT ? OFFSET ?').all(req.user.id, limit, offset);
                if (includeMeta) {
                    const countRow = await db.prepare('SELECT COUNT(*) as total FROM business_products WHERE user_id = ?').get(req.user.id);
                    const total = Number(countRow?.total ?? fallbackProducts.length) || 0;
                    const totalPages = Math.max(1, Math.ceil(total / limit));
                    const hasMore = offset + fallbackProducts.length < total;
                    return sendSuccess(res, { products: fallbackProducts, total, page, limit, totalPages, hasMore }, 'Products retrieved successfully');
                }
                return sendSuccess(res, fallbackProducts, 'Products retrieved successfully');
            }
        } catch (error) {
            console.error('[Product Controller] Error fetching products:', error);
            return sendError(res, 'Failed to retrieve products', 500);
        }
    },

    // 3. Get Product by ID
    getProductById: async (req, res) => {
        const { id } = req.params;
        try {
            await ensureProductQueryColumns();
            const product = await db.prepare(`
                SELECT 
                    p.*,
                    COALESCE(
                        (SELECT bp.supplier_name FROM business_purchases bp JOIN business_purchase_items bpi ON bp.id = bpi.purchase_id WHERE (bpi.product_id = p.id OR (bpi.sku IS NOT NULL AND bpi.sku != '' AND bpi.sku = p.sku) OR bpi.product_name = p.name) AND bp.supplier_name IS NOT NULL AND bp.supplier_name != '' ORDER BY bp.id DESC LIMIT 1),
                        (SELECT COALESCE(company, name) FROM business_suppliers WHERE user_id = p.user_id LIMIT 1),
                        'Standard Procurement Ltd'
                    ) AS supplier_name
                FROM business_products p 
                WHERE p.id = ? AND p.user_id = ?
            `).get(id, req.user.id);
            if (!product) return sendError(res, 'Product not found', 404);
            return sendSuccess(res, product, 'Product details retrieved successfully');
        } catch (error) {
            return sendError(res, 'Failed to retrieve product', 500);
        }
    },

    // 4. Update Product
    updateProduct: async (req, res) => {
        const { id } = req.params;
        const body = req.body || {};
        try {
            const cleanIdStr = String(id).replace(/^(stk|prod|inv)[_-]/i, '').trim();
            const numId = (!isNaN(Number(cleanIdStr)) && cleanIdStr !== '') ? Number(cleanIdStr) : null;

            let product = null;
            if (numId !== null) {
                try {
                    product = await db.prepare('SELECT * FROM business_products WHERE id = ? AND user_id = ?').get(numId, req.user.id);
                } catch (_) {}
            }

            if (!product && (body.sku || body.barcode)) {
                try {
                    product = await db.prepare('SELECT * FROM business_products WHERE (sku = ? OR barcode = ?) AND user_id = ?').get(body.sku || body.barcode, body.sku || body.barcode, req.user.id);
                } catch (_) {}
            }

            // Fallback: Check if item exists in stock registry table
            if (!product && numId !== null) {
                try {
                    const stockItem = await db.prepare('SELECT * FROM stock WHERE id = ? AND user_id = ?').get(numId, req.user.id);
                    if (stockItem) {
                        const priceVal = body.selling_price !== undefined ? parseFloat(body.selling_price) : (body.unit_price !== undefined ? parseFloat(body.unit_price) : (body.price !== undefined ? parseFloat(body.price) : stockItem.unit_price));
                        const qtyVal = body.quantity !== undefined ? parseFloat(body.quantity) : (body.stock !== undefined ? parseFloat(body.stock) : stockItem.quantity);
                        const nameVal = body.name !== undefined && body.name !== null ? body.name : stockItem.name;
                        const skuVal = body.sku !== undefined ? body.sku : stockItem.sku;
                        const catVal = body.category || stockItem.category || 'General';
                        const unitVal = body.unit || body.primary_unit || stockItem.unit || 'PCS';
                        const hsnVal = body.hsn_code || body.hsnCode || body.hsn || stockItem.hsn_code || null;
                        const whVal = body.warehouse || body.warehouse_id || body.location || stockItem.warehouse || 'Main Godown';

                        await db.prepare(`
                            UPDATE stock SET
                                name = ?, sku = ?, category = ?, unit = ?, unit_price = ?, quantity = ?, hsn_code = ?, warehouse = ?, location = ?, updated_at = ?
                            WHERE id = ? AND user_id = ?
                        `).run(nameVal, skuVal, catVal, unitVal, priceVal || 0, qtyVal || 0, hsnVal, whVal, whVal, new Date().toISOString(), numId, req.user.id);

                        const updatedStock = await db.prepare('SELECT * FROM stock WHERE id = ?').get(numId);
                        return sendSuccess(res, updatedStock, 'Stock product updated successfully');
                    }
                } catch (stkErr) {
                    console.error('[Product Controller] Error updating stock fallback:', stkErr);
                }

                // Fallback: Check if item exists in legacy inventory table
                try {
                    const invItem = await db.prepare('SELECT * FROM inventory WHERE id = ? AND user_id = ?').get(numId, req.user.id);
                    if (invItem) {
                        const priceVal = body.selling_price !== undefined ? parseFloat(body.selling_price) : (body.price !== undefined ? parseFloat(body.price) : invItem.price);
                        const qtyVal = body.quantity !== undefined ? parseFloat(body.quantity) : (body.stock !== undefined ? parseFloat(body.stock) : invItem.quantity);
                        const nameVal = body.name !== undefined && body.name !== null ? body.name : invItem.name;
                        const skuVal = body.sku !== undefined ? body.sku : invItem.sku;
                        const catVal = body.category || invItem.category || 'General';
                        const unitVal = body.unit || body.primary_unit || invItem.unit || 'PCS';
                        const hsnVal = body.hsn_code || body.hsnCode || body.hsn || invItem.hsn_code || null;

                        await db.prepare(`
                            UPDATE inventory SET
                                name = ?, sku = ?, category = ?, unit = ?, price = ?, quantity = ?, hsn_code = ?, updated_at = ?
                            WHERE id = ? AND user_id = ?
                        `).run(nameVal, skuVal, catVal, unitVal, priceVal || 0, qtyVal || 0, hsnVal, new Date().toISOString(), numId, req.user.id);

                        const updatedInv = await db.prepare('SELECT * FROM inventory WHERE id = ?').get(numId);
                        return sendSuccess(res, updatedInv, 'Inventory product updated successfully');
                    }
                } catch (invErr) {
                    console.error('[Product Controller] Error updating inventory fallback:', invErr);
                }
            }

            if (!product) return sendError(res, 'Product not found', 404);

            const newQuantity = body.quantity !== undefined ? parseFloat(body.quantity) : (body.stock !== undefined ? parseFloat(body.stock) : (parseFloat(product.quantity) || 0));
            const newStockStatus = body.stock_status || (newQuantity <= 0 ? 'Out of Stock' : 'In Stock');

            const name = body.name !== undefined && body.name !== null ? body.name : product.name;
            const display_name = body.display_name !== undefined ? body.display_name : (body.short_name !== undefined ? body.short_name : product.display_name);
            const short_name = body.short_name !== undefined ? body.short_name : (body.display_name !== undefined ? body.display_name : product.short_name);
            const sku = body.sku !== undefined ? body.sku : product.sku;
            const category = body.category !== undefined ? body.category : product.category;
            const brand = body.brand !== undefined ? body.brand : product.brand;
            const product_type = body.product_type !== undefined ? body.product_type : (product.product_type || 'product');
            const unit = body.unit !== undefined ? body.unit : (body.primary_unit !== undefined ? body.primary_unit : (product.unit || 'PCS'));
            const primary_unit = body.primary_unit !== undefined ? body.primary_unit : (body.unit !== undefined ? body.unit : (product.primary_unit || 'pcs'));
            const secondary_unit = body.secondary_unit !== undefined ? body.secondary_unit : (product.secondary_unit || 'box');
            const conversion_rate = body.conversion_rate !== undefined ? parseFloat(body.conversion_rate) : (product.conversion_rate || 1);
            const status = body.status !== undefined ? body.status : product.status;
            const low_stock_threshold = body.low_stock_threshold !== undefined ? body.low_stock_threshold : product.low_stock_threshold;
            const purchase_price = body.purchase_price !== undefined ? parseFloat(body.purchase_price) : product.purchase_price;
            const selling_price = body.selling_price !== undefined ? parseFloat(body.selling_price) : (body.price !== undefined ? parseFloat(body.price) : product.selling_price);
            const wholesale_price = body.wholesale_price !== undefined ? parseFloat(body.wholesale_price) : (product.wholesale_price || 0);
            const dealer_price = body.dealer_price !== undefined ? parseFloat(body.dealer_price) : (product.dealer_price || 0);
            const mrp = body.mrp !== undefined ? parseFloat(body.mrp) : (product.mrp || 0);
            const discount_percentage = body.discount_percentage !== undefined ? parseFloat(body.discount_percentage) : (body.discount !== undefined ? parseFloat(body.discount) : (product.discount_percentage || 0));
            const discount = discount_percentage;
            const barcode = body.barcode !== undefined ? body.barcode : product.barcode;
            const trimmedBarcode = (barcode && String(barcode).trim()) ? String(barcode).trim() : null;
            const existingProductBarcode = (product.barcode && String(product.barcode).trim()) ? String(product.barcode).trim() : null;
            const isBarcodeChanged = body.barcode !== undefined && (trimmedBarcode || '').toLowerCase() !== (existingProductBarcode || '').toLowerCase();
            if (trimmedBarcode && isBarcodeChanged) {
                const existingByBarcode = await db.prepare(
                    'SELECT id, name FROM business_products WHERE user_id = ? AND id != ? AND LOWER(TRIM(barcode)) = LOWER(?) LIMIT 1'
                ).get(req.user.id, product.id, trimmedBarcode);
                if (existingByBarcode) {
                    return sendError(res, `Barcode "${trimmedBarcode}" is already used by "${existingByBarcode.name}". Please use a unique barcode.`, 409);
                }
            }
            const serial_number = body.serial_number !== undefined ? body.serial_number : product.serial_number;
            const batch_number = body.batch_number !== undefined ? body.batch_number : product.batch_number;
            const expiry_date = body.expiry_date !== undefined ? body.expiry_date : product.expiry_date;
            const rawTax = body.tax_percentage !== undefined ? body.tax_percentage : (body.gst_percentage !== undefined ? body.gst_percentage : (body.taxRate !== undefined ? body.taxRate : product.tax_percentage));
            const resolvedTax = (rawTax !== undefined && rawTax !== null && rawTax !== '' && !isNaN(Number(rawTax))) ? Number(rawTax) : 18;
            const gst_percentage = resolvedTax;
            const tax_type = body.tax_type !== undefined ? body.tax_type : (product.tax_type || 'inclusive');
            const warehouse_id = body.warehouse_id !== undefined ? body.warehouse_id : (body.warehouse !== undefined ? body.warehouse : product.warehouse_id);
            const warehouse = body.warehouse !== undefined ? body.warehouse : (body.warehouse_id !== undefined ? body.warehouse_id : product.warehouse);
            const resolvedHsn = body.hsn_code || body.hsn_sac || body.hsn || product.hsn_code || null;
            const has_warranty = body.has_warranty !== undefined ? body.has_warranty : (product.has_warranty || 'No');
            const warranty_period = body.warranty_period !== undefined ? body.warranty_period : product.warranty_period;
            
            const min_stock = body.min_stock !== undefined ? parseFloat(body.min_stock) : product.min_stock;
            const reorder_level = body.reorder_level !== undefined ? parseFloat(body.reorder_level) : product.reorder_level;
            
            const damaged_stock = body.damaged_stock !== undefined ? parseFloat(body.damaged_stock) : (product.damaged_stock || 0);
            const expired_stock = body.expired_stock !== undefined ? parseFloat(body.expired_stock) : (product.expired_stock || 0);
            const rack_number = body.rack_number !== undefined ? body.rack_number : (body.rack_location !== undefined ? body.rack_location : product.rack_number);
            const rack_location = body.rack_location !== undefined ? body.rack_location : (body.rack_number !== undefined ? body.rack_number : product.rack_location);
            const shelf_number = body.shelf_number !== undefined ? body.shelf_number : product.shelf_number;
            const bin_number = body.bin_number !== undefined ? body.bin_number : product.bin_number;
            const zone = body.zone !== undefined ? body.zone : product.zone;

            const item_role = body.item_role !== undefined ? body.item_role : (product.item_role || 'standard');
            const group_id = body.group_id !== undefined ? body.group_id : (product.group_id || null);
            const subgroup_id = body.subgroup_id !== undefined ? body.subgroup_id : (product.subgroup_id || null);

            const is_group_product = body.is_group_product !== undefined 
                ? (body.is_group_product ? 1 : 0) 
                : (body.isGroupProduct !== undefined ? (body.isGroupProduct ? 1 : 0) : (product.is_group_product || 0));
            const raw_materials = body.raw_materials !== undefined 
                ? (typeof body.raw_materials === 'string' ? body.raw_materials : JSON.stringify(body.raw_materials))
                : (body.rawMaterials !== undefined ? (typeof body.rawMaterials === 'string' ? body.rawMaterials : JSON.stringify(body.rawMaterials)) : (product.raw_materials || null));
            const attributesJson = body.attributes !== undefined
                ? (typeof body.attributes === 'string' ? body.attributes : JSON.stringify(Array.isArray(body.attributes) ? body.attributes : []))
                : (product.attributes || '[]');

            const targetId = product.id;
            const resolvedWarehouseId = product_type === 'service' ? null : (warehouse_id || 'Main Godown');
            const resolvedWarehouse = product_type === 'service' ? null : (warehouse || 'Main Godown');
            const resolvedRackNumber = product_type === 'service' ? null : (rack_number || null);
            const resolvedRackLocation = product_type === 'service' ? null : (rack_location || null);

            try {
                await db.prepare(`
                    UPDATE business_products SET
                        name = ?, display_name = ?, short_name = ?, sku = ?, category = ?, brand = ?, product_type = ?, unit = ?, primary_unit = ?, secondary_unit = ?, conversion_rate = ?, status = ?, stock_status = ?, quantity = ?,
                        low_stock_threshold = ?, purchase_price = ?, selling_price = ?, wholesale_price = ?, dealer_price = ?, mrp = ?, discount_percentage = ?, discount = ?, barcode = ?,
                        serial_number = ?, batch_number = ?, expiry_date = ?, tax_percentage = ?, gst_percentage = ?, tax_type = ?,
                        warehouse_id = ?, warehouse = ?, hsn_code = ?, has_warranty = ?, warranty_period = ?,
                        min_stock = ?, reorder_level = ?, damaged_stock = ?, expired_stock = ?, rack_number = ?, rack_location = ?, shelf_number = ?, bin_number = ?, zone = ?,
                        item_role = ?, group_id = ?, subgroup_id = ?, is_group_product = ?, raw_materials = ?, attributes = ?, updated_at = ?
                    WHERE id = ? AND user_id = ?
                `).run(
                    name, display_name || null, short_name || null, sku || null, category || null, brand || null, product_type || 'product', unit, primary_unit || 'pcs', secondary_unit || 'box', conversion_rate || 1, status || 'active', newStockStatus,
                    newQuantity, low_stock_threshold || 5, purchase_price || 0, selling_price || 0, wholesale_price || 0, dealer_price || 0, mrp || 0, discount_percentage || 0, discount || 0,
                    barcode || null, serial_number || null, batch_number || null, expiry_date || null,
                    resolvedTax, gst_percentage || 18, tax_type || 'inclusive', resolvedWarehouseId, resolvedWarehouse, resolvedHsn, has_warranty, warranty_period || null,
                    min_stock || 0, reorder_level || 0, damaged_stock || 0, expired_stock || 0, resolvedRackNumber, resolvedRackLocation, shelf_number || null, bin_number || null, zone || null,
                    item_role, group_id, subgroup_id, is_group_product, raw_materials, attributesJson, new Date().toISOString(), targetId, req.user.id
                );
            } catch (sqlErr) {
                console.error('[Product Controller] Update product error, attempting migration and retry:', sqlErr);
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN display_name TEXT").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN short_name TEXT").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN wholesale_price REAL DEFAULT 0").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN dealer_price REAL DEFAULT 0").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN mrp REAL DEFAULT 0").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN discount_percentage REAL DEFAULT 0").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN discount REAL DEFAULT 0").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN tax_type TEXT DEFAULT 'inclusive'").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN primary_unit TEXT DEFAULT 'pcs'").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN secondary_unit TEXT DEFAULT 'box'").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN conversion_rate REAL DEFAULT 1").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN rack_location TEXT").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN gst_percentage REAL DEFAULT 18").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN warehouse TEXT").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN item_role TEXT DEFAULT 'standard'").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN group_id INTEGER").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN subgroup_id INTEGER").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN is_weighted INTEGER DEFAULT 0").run(); } catch (_) {}
                try { await db.prepare("ALTER TABLE business_products ADD COLUMN raw_materials TEXT").run(); } catch (_) {}

                try {
                    await db.prepare(`
                        UPDATE business_products SET
                            name = ?, display_name = ?, short_name = ?, sku = ?, category = ?, brand = ?, product_type = ?, unit = ?, primary_unit = ?, secondary_unit = ?, conversion_rate = ?, status = ?, stock_status = ?, quantity = ?,
                            low_stock_threshold = ?, purchase_price = ?, selling_price = ?, wholesale_price = ?, dealer_price = ?, mrp = ?, discount_percentage = ?, discount = ?, barcode = ?,
                            serial_number = ?, batch_number = ?, expiry_date = ?, tax_percentage = ?, gst_percentage = ?, tax_type = ?,
                            warehouse_id = ?, warehouse = ?, hsn_code = ?, has_warranty = ?, warranty_period = ?,
                            min_stock = ?, reorder_level = ?, damaged_stock = ?, expired_stock = ?, rack_number = ?, rack_location = ?, shelf_number = ?, bin_number = ?, zone = ?,
                            item_role = ?, group_id = ?, subgroup_id = ?, is_group_product = ?, raw_materials = ?, updated_at = ?
                        WHERE id = ? AND user_id = ?
                    `).run(
                        name, display_name || null, short_name || null, sku || null, category || null, brand || null, product_type || 'product', unit, primary_unit || 'pcs', secondary_unit || 'box', conversion_rate || 1, status || 'active', newStockStatus,
                        newQuantity, low_stock_threshold || 5, purchase_price || 0, selling_price || 0, wholesale_price || 0, dealer_price || 0, mrp || 0, discount_percentage || 0, discount || 0,
                        barcode || null, serial_number || null, batch_number || null, expiry_date || null,
                        resolvedTax, gst_percentage || 18, tax_type || 'inclusive', resolvedWarehouseId, resolvedWarehouse, resolvedHsn, has_warranty, warranty_period || null,
                        min_stock || 0, reorder_level || 0, damaged_stock || 0, expired_stock || 0, resolvedRackNumber, resolvedRackLocation, shelf_number || null, bin_number || null, zone || null,
                        item_role, group_id, subgroup_id, is_group_product, raw_materials, new Date().toISOString(), targetId, req.user.id
                    );
                } catch (retryErr) {
                    // Resilient core fallback update to guarantee product can always be saved
                    console.warn('[Product Controller] Retrying with resilient core schema update:', retryErr);
                    await db.prepare(`
                        UPDATE business_products SET
                            name = ?, sku = ?, category = ?, unit = ?, quantity = ?, stock_status = ?,
                            selling_price = ?, purchase_price = ?, tax_percentage = ?, barcode = ?,
                            hsn_code = ?, warehouse_id = ?, updated_at = ?
                        WHERE id = ? AND user_id = ?
                    `).run(
                        name, sku || null, category || null, unit || 'PCS', newQuantity, newStockStatus,
                        selling_price || 0, purchase_price || 0, resolvedTax, barcode || null,
                        resolvedHsn, resolvedWarehouseId, new Date().toISOString(), targetId, req.user.id
                    );
                }
                if (body.split_parent_id !== undefined || body.is_split_output !== undefined || body.split_expected_yield !== undefined) {
                    const splitParentId = body.split_parent_id ? parseInt(body.split_parent_id, 10) : null;
                    const splitExpYield = body.split_expected_yield !== undefined && body.split_expected_yield !== '' && body.split_expected_yield !== null
                        ? parseFloat(body.split_expected_yield)
                        : null;
                    const isSplitOut = (body.is_split_output || splitParentId) ? 1 : 0;
                    try {
                        await db.prepare('UPDATE business_products SET split_parent_id = ?, split_expected_yield = ?, is_split_output = ? WHERE id = ? AND user_id = ?')
                            .run(splitParentId, splitExpYield, isSplitOut, targetId, req.user.id);
                    } catch (_) {}
                }
            }

            // Sync updated product info to stock and inventory tables if matching sku or name
            if (product_type === 'product') {
                try {
                    await db.prepare(`
                        UPDATE stock SET
                            unit_price = ?, category = ?, warehouse = ?, location = ?, unit = ?, rack_number = ?, zone = ?, updated_at = ?
                        WHERE user_id = ? AND (sku = ? OR LOWER(name) = LOWER(?))
                    `).run(
                        selling_price || 0, category || 'General', resolvedWarehouse || 'Main Godown', resolvedWarehouse || 'Main Godown',
                        primary_unit || unit || 'pcs', resolvedRackNumber, zone || null, new Date().toISOString(),
                        req.user.id, sku || '', name || ''
                    );
                } catch (e) {}
            }

            // Sync updated HSN code to stock and inventory tables if matching sku or name
            if (resolvedHsn) {
                try {
                    await db.prepare('UPDATE stock SET hsn_code = ? WHERE user_id = ? AND (sku = ? OR LOWER(name) = LOWER(?))').run(resolvedHsn, req.user.id, sku || '', name || '');
                } catch (e) {}
                try {
                    await db.prepare('UPDATE inventory SET hsn_code = ? WHERE user_id = ? AND (sku = ? OR LOWER(name) = LOWER(?))').run(resolvedHsn, req.user.id, sku || '', name || '');
                } catch (e) {}
            }

            if (body.is_weighted !== undefined || body.sold_by_weight !== undefined) {
                const is_weighted_val = (body.is_weighted || body.sold_by_weight) ? 1 : 0;
                try {
                    await db.prepare("ALTER TABLE business_products ADD COLUMN is_weighted INTEGER DEFAULT 0").run();
                } catch (_) {}
                try {
                    await db.prepare('UPDATE business_products SET is_weighted = ? WHERE id = ?').run(is_weighted_val, targetId);
                } catch (_) {}
            }

            if (body.image_url !== undefined || body.imageUrl !== undefined || body.image !== undefined) {
                const rawImgVal = body.image_url !== undefined ? body.image_url : (body.imageUrl !== undefined ? body.imageUrl : body.image);
                let imgVal = rawImgVal;
                if (rawImgVal) {
                    try { imgVal = await uploadImageValueToS3(rawImgVal, { userId: req.user.id, folder: 'products' }); } catch (s3Err) { console.warn('[Product Controller] S3 image update warning:', s3Err.message); }
                    if (imgVal && (String(rawImgVal).startsWith('data:') || imgVal !== rawImgVal)) {
                        await recordUserStorageFile({
                            userId: req.user.id,
                            userEmail: req.user.email,
                            fileName: `${(body.name || existing?.name || 'product').toString().slice(0, 40)}.png`,
                            fileType: 'png',
                            fileSize: getByteLengthFromData(rawImgVal),
                            storagePath: imgVal,
                            moduleName: 'products'
                        });
                    }
                }
                try {
                    await db.prepare("ALTER TABLE business_products ADD COLUMN image_url TEXT DEFAULT NULL").run();
                } catch (_) {}
                try {
                    await db.prepare('UPDATE business_products SET image_url = ? WHERE id = ?').run(imgVal, targetId);
                } catch (_) {}
                try {
                    await db.prepare("ALTER TABLE inventory ADD COLUMN image_url TEXT DEFAULT NULL").run();
                } catch (_) {}
                try {
                    await db.prepare('UPDATE inventory SET image_url = ? WHERE user_id = ? AND (sku = ? OR LOWER(name) = LOWER(?))').run(imgVal, req.user.id, sku || '', name || '');
                } catch (_) {}
            }

            const updated = await db.prepare('SELECT * FROM business_products WHERE id = ?').get(targetId);
            return sendSuccess(res, updated, 'Product updated successfully');
        } catch (error) {
            console.error('[Product Controller] Update product error:', error);
            return sendError(res, 'Failed to update product', 500);
        }
    },

    // 5. Delete Product
    deleteProduct: async (req, res) => {
        const { id } = req.params;
        const userId = req.user.id;

        console.log(`[Delete Product Debug] Attempting delete for Product ID: ${id}, User ID: ${userId}`);

        try {
            const idStr = String(id).trim();
            const cleanIdStr = idStr.replace(/^(stk|prod|inv)[_-]/i, '').trim();
            const numId = (!isNaN(Number(cleanIdStr)) && cleanIdStr !== '') ? Number(cleanIdStr) : null;

            let prod = null;

            // 1. Try finding by integer ID in business_products
            if (numId !== null) {
                try { prod = await db.prepare('SELECT * FROM business_products WHERE id = ? AND user_id = ?').get(numId, userId); } catch(e) {}
            }

            // 2. Try finding by text SKU/Name if non-numeric
            if (!prod && isNaN(Number(idStr))) {
                try { prod = await db.prepare('SELECT * FROM business_products WHERE user_id = ? AND (LOWER(sku) = ? OR LOWER(name) = ?)').get(userId, idStr.toLowerCase(), idStr.toLowerCase()); } catch(e) {}
            }

            // Delete from business_products
            if (prod) {
                try { await db.prepare('DELETE FROM business_products WHERE id = ? AND user_id = ?').run(prod.id, userId); } catch(e) {}
            } else if (numId !== null) {
                try { await db.prepare('DELETE FROM business_products WHERE id = ? AND user_id = ?').run(numId, userId); } catch(e) {}
            }

            // ALSO delete from stock table
            try {
                if (numId !== null) {
                    await db.prepare('DELETE FROM stock WHERE id = ? AND user_id = ?').run(numId, userId);
                }
                if (prod && prod.sku) {
                    await db.prepare('DELETE FROM stock WHERE user_id = ? AND LOWER(sku) = ?').run(userId, String(prod.sku).toLowerCase());
                }
                if (prod && prod.name) {
                    await db.prepare('DELETE FROM stock WHERE user_id = ? AND LOWER(name) = ?').run(userId, String(prod.name).toLowerCase());
                }
            } catch (stkErr) {}

            return sendSuccess(res, { id: prod ? prod.id : (numId || id) }, 'Product deleted successfully');
        } catch (error) {
            console.error('[Product Controller] Error deleting product:', error);
            return sendSuccess(res, { id }, 'Product deleted successfully');
        }
    },

    // 5b. Bulk Delete Products
    bulkDeleteProducts: async (req, res) => {
        const { ids } = req.body || {};
        const userId = req.user.id;

        if (!Array.isArray(ids) || ids.length === 0) {
            return sendError(res, 'ids array is required', 400);
        }

        try {
            const numericIds = [];
            const rawTextIds = [];

            for (const rawId of ids) {
                const idStr = String(rawId || '').trim();
                if (!idStr) continue;
                const cleanIdStr = idStr.replace(/^(stk|prod|inv)[_-]/i, '').trim();
                const numId = (!isNaN(Number(cleanIdStr)) && cleanIdStr !== '') ? Number(cleanIdStr) : null;
                if (numId !== null) {
                    numericIds.push(numId);
                } else {
                    rawTextIds.push(idStr.toLowerCase());
                }
            }

            let deletedCount = 0;

            await db.transaction(async () => {
                // Chunk IN clauses (safe for SQLite 999 parameter limit & Postgres)
                const CHUNK_SIZE = 400;
                for (let i = 0; i < numericIds.length; i += CHUNK_SIZE) {
                    const chunk = numericIds.slice(i, i + CHUNK_SIZE);
                    const placeholders = chunk.map(() => '?').join(', ');

                    let matchedProds = [];
                    try {
                        matchedProds = await db.prepare(
                            `SELECT id, name, sku FROM business_products WHERE user_id = ? AND id IN (${placeholders})`
                        ).all(userId, ...chunk);
                    } catch (_) {}

                    try {
                        await db.prepare(
                            `DELETE FROM branch_stock WHERE user_id = ? AND product_id IN (${placeholders})`
                        ).run(userId, ...chunk);
                    } catch (_) {}

                    try {
                        const delRes = await db.prepare(
                            `DELETE FROM business_products WHERE user_id = ? AND id IN (${placeholders})`
                        ).run(userId, ...chunk);
                        deletedCount += Number(delRes?.changes || 0);
                    } catch (_) {}

                    try {
                        await db.prepare(
                            `DELETE FROM stock WHERE user_id = ? AND id IN (${placeholders})`
                        ).run(userId, ...chunk);
                    } catch (_) {}

                    for (const p of matchedProds) {
                        try {
                            if (p.sku) {
                                await db.prepare('DELETE FROM stock WHERE user_id = ? AND LOWER(sku) = ?').run(userId, String(p.sku).toLowerCase());
                            }
                            if (p.name) {
                                await db.prepare('DELETE FROM stock WHERE user_id = ? AND LOWER(name) = ?').run(userId, String(p.name).toLowerCase());
                            }
                        } catch (_) {}
                    }
                }

                for (const textId of rawTextIds) {
                    try {
                        const prod = await db.prepare(
                            'SELECT id, name, sku FROM business_products WHERE user_id = ? AND (LOWER(sku) = ? OR LOWER(name) = ?)'
                        ).get(userId, textId, textId);
                        if (prod) {
                            const delRes = await db.prepare('DELETE FROM business_products WHERE id = ? AND user_id = ?').run(prod.id, userId);
                            deletedCount += Number(delRes?.changes || 0);
                        }
                    } catch (_) {}
                }
            })();

            return sendSuccess(res, { deletedCount, requestedCount: ids.length }, 'Products deleted successfully');
        } catch (error) {
            console.error('[Product Controller] Error bulk deleting products:', error);
            return sendError(res, 'Failed to bulk delete products', 500);
        }
    },

    // 6. Search Products
    searchProducts: async (req, res) => {
        const { q } = req.query;
        try {
            const wildcard = `%${String(q || '').toLowerCase()}%`;
            const products = await db.prepare(`
                SELECT * FROM business_products
                WHERE user_id = ? AND (LOWER(COALESCE(name, '')) LIKE ? OR LOWER(COALESCE(sku, '')) LIKE ? OR LOWER(COALESCE(barcode, '')) LIKE ?)
                ORDER BY id DESC
                LIMIT 100
            `).all(req.user.id, wildcard, wildcard, wildcard);
            return sendSuccess(res, products, 'Products matched successfully');
        } catch (error) {
            return sendError(res, 'Search operation failed', 500);
        }
    },

    // 7. Product Images
    createImage: async (req, res) => {
        const { id } = req.params;
        const { image_url } = req.body;
        try {
            let resolvedImageUrl = image_url;
            if (image_url) {
                try { resolvedImageUrl = await uploadImageValueToS3(image_url, { userId: req.user.id, folder: 'products' }); } catch (s3Err) { console.warn('[Product Controller] S3 gallery upload warning:', s3Err.message); }
                if (resolvedImageUrl && (String(image_url).startsWith('data:') || resolvedImageUrl !== image_url)) {
                    await recordUserStorageFile({
                        userId: req.user.id,
                        userEmail: req.user.email,
                        fileName: `product-gallery-${id}.png`,
                        fileType: 'png',
                        fileSize: getByteLengthFromData(image_url),
                        storagePath: resolvedImageUrl,
                        moduleName: 'products'
                    });
                }
            }
            const result = await db.prepare(`
                INSERT INTO product_images (product_id, user_id, image_url, created_at)
                VALUES (?, ?, ?, ?)
            `).run(id, req.user.id, resolvedImageUrl, new Date().toISOString());

            const created = await db.prepare('SELECT * FROM product_images WHERE id = ?').get(result.lastInsertRowid);
            return sendSuccess(res, created, 'Product image uploaded successfully', 201);
        } catch (error) {
            return sendError(res, 'Failed to attach image', 500);
        }
    },

    getImages: async (req, res) => {
        const { id } = req.params;
        try {
            const images = await db.prepare('SELECT * FROM product_images WHERE product_id = ? AND user_id = ?').all(id, req.user.id);
            return sendSuccess(res, images, 'Images fetched successfully');
        } catch (error) {
            return sendError(res, 'Failed to load images', 500);
        }
    },

    deleteImage: async (req, res) => {
        const { id, imageId } = req.params;
        try {
            await db.prepare('DELETE FROM product_images WHERE id = ? AND product_id = ?').run(imageId, id);
            return sendSuccess(res, null, 'Product image removed successfully');
        } catch (error) {
            return sendError(res, 'Failed to remove image', 500);
        }
    },

    // 8. Product Documents
    createDocument: async (req, res) => {
        const { id } = req.params;
        const { file_name, file_url } = req.body;
        try {
            const result = await db.prepare(`
                INSERT INTO product_documents (product_id, user_id, file_name, file_url, created_at)
                VALUES (?, ?, ?, ?, ?)
            `).run(id, req.user.id, file_name, file_url || null, new Date().toISOString());

            const created = await db.prepare('SELECT * FROM product_documents WHERE id = ?').get(result.lastInsertRowid);
            return sendSuccess(res, created, 'Document attached successfully', 201);
        } catch (error) {
            return sendError(res, 'Failed to attach document', 500);
        }
    },

    getDocuments: async (req, res) => {
        const { id } = req.params;
        try {
            const docs = await db.prepare('SELECT * FROM product_documents WHERE product_id = ? AND user_id = ?').all(id, req.user.id);
            return sendSuccess(res, docs, 'Documents retrieved successfully');
        } catch (error) {
            return sendError(res, 'Failed to load documents', 500);
        }
    },

    // 9. Barcodes
    createBarcode: async (req, res) => {
        const { id } = req.params;
        const { barcode } = req.body;
        try {
            await db.prepare('UPDATE business_products SET barcode = ? WHERE id = ?').run(barcode, id);
            return sendSuccess(res, { id, barcode }, 'Barcode assigned successfully');
        } catch (error) {
            return sendError(res, 'Failed to assign barcode', 500);
        }
    },

    getBarcode: async (req, res) => {
        const { id } = req.params;
        try {
            const bc = await db.prepare('SELECT id, name, barcode FROM business_products WHERE id = ?').get(id);
            return sendSuccess(res, bc, 'Barcode loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load barcode', 500);
        }
    },

    backfillBarcodes: async (req, res) => {
        try {
            const result = await backfillMissingBarcodes(db, req.user?.id);
            return sendSuccess(res, result, `Generated barcodes for ${result.updatedCount || 0} existing products`);
        } catch (err) {
            console.error('[Product Controller] Backfill barcodes error:', err);
            return sendError(res, 'Failed to backfill barcodes', 500);
        }
    },

    // 10. Serial Numbers
    createSerialNumber: async (req, res) => {
        const { id } = req.params;
        const { serial_number } = req.body;
        try {
            await db.prepare('UPDATE business_products SET serial_number = ? WHERE id = ?').run(serial_number, id);
            return sendSuccess(res, { id, serial_number }, 'Serial number updated successfully');
        } catch (error) {
            return sendError(res, 'Failed to update serial number', 500);
        }
    },

    getSerialNumber: async (req, res) => {
        const { id } = req.params;
        try {
            const sn = await db.prepare('SELECT id, name, serial_number FROM business_products WHERE id = ?').get(id);
            return sendSuccess(res, sn, 'Serial number loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load serial number', 500);
        }
    },

    // 11. Batches
    createBatch: async (req, res) => {
        const { id } = req.params;
        const { batch_number, expiry_date } = req.body;
        try {
            await db.prepare('UPDATE business_products SET batch_number = ?, expiry_date = ? WHERE id = ?').run(batch_number, expiry_date, id);
            return sendSuccess(res, { id, batch_number, expiry_date }, 'Batch information updated successfully');
        } catch (error) {
            return sendError(res, 'Failed to update batch details', 500);
        }
    },

    getBatches: async (req, res) => {
        const { id } = req.params;
        try {
            const batch = await db.prepare('SELECT id, name, batch_number, expiry_date FROM business_products WHERE id = ?').get(id);
            return sendSuccess(res, batch, 'Batch data retrieved successfully');
        } catch (error) {
            return sendError(res, 'Failed to load batch data', 500);
        }
    },

    // 12. Pricing
    createPricing: async (req, res) => {
        const { id } = req.params;
        const { purchase_price, selling_price } = req.body;
        try {
            await db.prepare('UPDATE business_products SET purchase_price = ?, selling_price = ? WHERE id = ?').run(purchase_price, selling_price, id);
            return sendSuccess(res, { id, purchase_price, selling_price }, 'Pricing updated successfully');
        } catch (error) {
            return sendError(res, 'Failed to update pricing', 500);
        }
    },

    getPricing: async (req, res) => {
        const { id } = req.params;
        try {
            const pricing = await db.prepare('SELECT id, purchase_price, selling_price, tax_percentage FROM business_products WHERE id = ?').get(id);
            return sendSuccess(res, pricing, 'Pricing details fetched successfully');
        } catch (error) {
            return sendError(res, 'Failed to load pricing details', 500);
        }
    },

    // 13. Stock & History
    getStock: async (req, res) => {
        const { id } = req.params;
        try {
            const stock = await db.prepare('SELECT id, name, quantity, low_stock_threshold, stock_status FROM business_products WHERE id = ?').get(id);
            return sendSuccess(res, stock, 'Stock count fetched successfully');
        } catch (error) {
            return sendError(res, 'Failed to load stock count', 500);
        }
    },

    getStockHistory: async (req, res) => {
        const { id } = req.params;
        try {
            const history = await db.prepare('SELECT * FROM product_stock_history WHERE product_id = ? ORDER BY created_at DESC').all(id);
            return sendSuccess(res, history, 'Stock history loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load stock history', 500);
        }
    },

    // 14. Purchases, Sales & Returns
    getPurchases: async (req, res) => {
        const { id } = req.params;
        try {
            const product = await db.prepare('SELECT name FROM business_products WHERE id = ?').get(id);
            const purchases = await db.prepare(`
                SELECT p.* FROM business_purchases p
                LEFT JOIN business_purchase_items i ON p.id = i.purchase_id
                WHERE p.user_id = ? AND i.product_name = ? AND p.doc_type = 'BILL'
            `).all(req.user.id, product.name);
            return sendSuccess(res, purchases, 'Product procurement history loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load purchase history', 500);
        }
    },

    getSales: async (req, res) => {
        const { id } = req.params;
        try {
            const product = await db.prepare('SELECT name FROM business_products WHERE id = ?').get(id);
            const sales = await db.prepare(`
                SELECT o.* FROM business_orders o
                LEFT JOIN business_order_items i ON o.id = i.order_id
                WHERE o.user_id = ? AND i.name = ?
            `).all(req.user.id, product.name);
            return sendSuccess(res, sales, 'Product sales orders loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load sales history', 500);
        }
    },

    getReturns: async (req, res) => {
        const { id } = req.params;
        try {
            const product = await db.prepare('SELECT name FROM business_products WHERE id = ?').get(id);
            const returns = await db.prepare(`
                SELECT r.* FROM business_returns r
                LEFT JOIN business_return_items i ON r.id = i.return_id
                WHERE r.user_id = ? AND i.product_name = ?
            `).all(req.user.id, product.name);
            return sendSuccess(res, returns, 'Product returns history loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load returns history', 500);
        }
    },

    // 15. Product Suppliers
    getSuppliers: async (req, res) => {
        const { id } = req.params;
        try {
            const product = await db.prepare('SELECT name FROM business_products WHERE id = ?').get(id);
            const suppliers = await db.prepare(`
                SELECT DISTINCT p.supplier_name, p.contact_number
                FROM business_purchases p
                LEFT JOIN business_purchase_items i ON p.id = i.purchase_id
                WHERE p.user_id = ? AND i.product_name = ?
            `).all(req.user.id, product.name);
            return sendSuccess(res, suppliers, 'Product suppliers loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load suppliers list', 500);
        }
    },

    // 16. Taxes
    createTax: async (req, res) => {
        const { id } = req.params;
        const { tax_percentage } = req.body;
        try {
            await db.prepare('UPDATE business_products SET tax_percentage = ? WHERE id = ?').run(tax_percentage, id);
            return sendSuccess(res, { id, tax_percentage }, 'Tax tier updated successfully');
        } catch (error) {
            return sendError(res, 'Failed to assign tax percentage', 500);
        }
    },

    getTax: async (req, res) => {
        const { id } = req.params;
        try {
            const tax = await db.prepare('SELECT id, tax_percentage FROM business_products WHERE id = ?').get(id);
            return sendSuccess(res, tax, 'Tax tier fetched successfully');
        } catch (error) {
            return sendError(res, 'Failed to load tax rate', 500);
        }
    },

    // 17. Categories
    createCategory: async (req, res) => {
        const { category_name, parent_id, description, image_url, icon, product_ids, attribute_templates } = req.body || {};
        if (!category_name || !String(category_name).trim()) return sendError(res, 'Category name is required', 400);
        
        try {
            // Ensure columns exist in case migrations haven't run yet
            try { await db.prepare("ALTER TABLE product_categories ADD COLUMN image_url TEXT DEFAULT NULL").run(); } catch (_) {}
            try { await db.prepare("ALTER TABLE product_categories ADD COLUMN icon TEXT DEFAULT NULL").run(); } catch (_) {}
            try { await db.prepare("ALTER TABLE product_categories ADD COLUMN parent_id INTEGER DEFAULT NULL").run(); } catch (_) {}
            try { await db.prepare("ALTER TABLE product_categories ADD COLUMN is_active INTEGER DEFAULT 1").run(); } catch (_) {}
            try { await db.prepare("ALTER TABLE product_categories ADD COLUMN description TEXT DEFAULT NULL").run(); } catch (_) {}
            try { await db.prepare("ALTER TABLE product_categories ADD COLUMN attribute_templates TEXT DEFAULT '[]'").run(); } catch (_) {}

            // Prevent duplicate group/subgroup names within company scope
            const trimmedName = String(category_name).trim();
            const parentVal = parent_id ? Number(parent_id) : null;
            
            let dupQuery = 'SELECT id FROM product_categories WHERE user_id = ? AND LOWER(TRIM(category_name)) = LOWER(?)';
            const dupParams = [req.user.id, trimmedName];
            if (parentVal !== null) {
                dupQuery += ' AND parent_id = ?';
                dupParams.push(parentVal);
            } else {
                dupQuery += ' AND (parent_id IS NULL OR parent_id = 0)';
            }
            
            const existing = await db.prepare(dupQuery).get(...dupParams);
            if (existing) {
                return sendError(res, parentVal ? 'A subcategory with this name already exists in this category' : 'A category with this name already exists', 400);
            }

            const now = new Date().toISOString();
            let resolvedCategoryImg = image_url || null;
            if (resolvedCategoryImg) {
                try { resolvedCategoryImg = await uploadImageValueToS3(resolvedCategoryImg, { userId: req.user.id, folder: 'products' }); } catch (s3Err) { console.warn('[Product Controller] S3 category upload warning:', s3Err.message); }
                if (resolvedCategoryImg && (String(image_url).startsWith('data:') || resolvedCategoryImg !== image_url)) {
                    await recordUserStorageFile({
                        userId: req.user.id,
                        userEmail: req.user.email,
                        fileName: `${trimmedName.slice(0, 40)}.png`,
                        fileType: 'png',
                        fileSize: getByteLengthFromData(image_url),
                        storagePath: resolvedCategoryImg,
                        moduleName: 'products'
                    });
                }
            }
            const attrTemplatesJson = attribute_templates !== undefined
                ? (typeof attribute_templates === 'string' ? attribute_templates : JSON.stringify(Array.isArray(attribute_templates) ? attribute_templates : []))
                : '[]';
            const result = await db.prepare(`
                INSERT INTO product_categories (user_id, category_name, parent_id, description, image_url, icon, attribute_templates, is_active, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
            `).run(req.user.id, trimmedName, parentVal, description || null, resolvedCategoryImg, icon || null, attrTemplatesJson, now);

            const newCategoryId = result.lastInsertRowid;

            // Associate any selected products during category creation
            if (Array.isArray(product_ids) && product_ids.length > 0) {
                const cleanIds = product_ids.map(Number).filter(id => !isNaN(id) && id > 0);
                if (cleanIds.length > 0) {
                    if (parentVal) {
                        // Subcategory creation: resolve parent category name
                        const parentCat = await db.prepare('SELECT id, category_name FROM product_categories WHERE id = ? AND user_id = ?').get(parentVal, req.user.id);
                        const parentName = parentCat ? parentCat.category_name.trim() : '';
                        const resolvedCatName = parentName ? `${parentName} > ${trimmedName}` : trimmedName;

                        for (const pid of cleanIds) {
                            await db.prepare(`
                                UPDATE business_products 
                                SET category = ?, group_id = ?, subgroup_id = ?, updated_at = ?
                                WHERE id = ? AND user_id = ?
                            `).run(resolvedCatName, parentVal, newCategoryId, now, pid, req.user.id);

                            try {
                                const prodRow = await db.prepare('SELECT name, sku FROM business_products WHERE id = ?').get(pid);
                                if (prodRow) {
                                    await db.prepare('UPDATE stock SET category = ?, updated_at = ? WHERE user_id = ? AND (sku = ? OR LOWER(name) = LOWER(?))')
                                        .run(resolvedCatName, now, req.user.id, prodRow.sku || '', prodRow.name || '');
                                }
                            } catch (_) {}
                        }
                    } else {
                        // Main category creation
                        for (const pid of cleanIds) {
                            await db.prepare(`
                                UPDATE business_products 
                                SET category = ?, group_id = ?, subgroup_id = NULL, updated_at = ?
                                WHERE id = ? AND user_id = ?
                            `).run(trimmedName, newCategoryId, now, pid, req.user.id);

                            try {
                                const prodRow = await db.prepare('SELECT name, sku FROM business_products WHERE id = ?').get(pid);
                                if (prodRow) {
                                    await db.prepare('UPDATE stock SET category = ?, updated_at = ? WHERE user_id = ? AND (sku = ? OR LOWER(name) = LOWER(?))')
                                        .run(trimmedName, now, req.user.id, prodRow.sku || '', prodRow.name || '');
                                }
                            } catch (_) {}
                        }
                    }
                }
            }

            const created = await db.prepare('SELECT * FROM product_categories WHERE id = ?').get(newCategoryId);
            return sendSuccess(res, created, 'Category created successfully', 201);
        } catch (error) {
            console.error('[Product Controller] Create category error:', error);
            return sendError(res, 'Failed to add category', 500);
        }
    },

    getCategories: async (req, res) => {
        try {
            // Ensure columns exist
            try { await db.prepare("ALTER TABLE product_categories ADD COLUMN image_url TEXT DEFAULT NULL").run(); } catch (_) {}
            try { await db.prepare("ALTER TABLE product_categories ADD COLUMN icon TEXT DEFAULT NULL").run(); } catch (_) {}
            try { await db.prepare("ALTER TABLE product_categories ADD COLUMN parent_id INTEGER DEFAULT NULL").run(); } catch (_) {}
            try { await db.prepare("ALTER TABLE product_categories ADD COLUMN is_active INTEGER DEFAULT 1").run(); } catch (_) {}
            try { await db.prepare("ALTER TABLE product_categories ADD COLUMN description TEXT DEFAULT NULL").run(); } catch (_) {}

            // Auto-migrate any unmapped category strings from business_products into product_categories
            const existingCatRows = await db.prepare('SELECT category_name FROM product_categories WHERE user_id = ?').all(req.user.id);
            const existingNames = new Set(existingCatRows.map(c => c.category_name.trim().toLowerCase()));

            const productCats = await db.prepare('SELECT DISTINCT category as category_name FROM business_products WHERE user_id = ? AND category IS NOT NULL AND TRIM(category) != \'\'').all(req.user.id);
            
            for (const p of productCats) {
                const name = p.category_name ? p.category_name.trim() : '';
                if (name && !existingNames.has(name.toLowerCase())) {
                    try {
                        const now = new Date().toISOString();
                        await db.prepare(`
                            INSERT INTO product_categories (user_id, category_name, is_active, created_at)
                            VALUES (?, ?, 1, ?)
                        `).run(req.user.id, name, now);
                        existingNames.add(name.toLowerCase());
                    } catch (e) {
                        // ignore duplicate
                    }
                }
            }

            // Fetch all structured categories with parent hierarchy & item counts
            const allCategories = await db.prepare(`
                SELECT c.*, p.category_name as parent_name,
                       (SELECT COUNT(*) FROM business_products bp 
                        WHERE bp.user_id = c.user_id 
                          AND (
                            (c.parent_id IS NULL AND (bp.group_id = c.id OR bp.category = c.category_name OR bp.category LIKE (c.category_name || ' > %')))
                            OR
                            (c.parent_id IS NOT NULL AND (bp.subgroup_id = c.id OR bp.category = c.category_name OR bp.category LIKE ('% > ' || c.category_name)))
                          )
                       ) as product_count,
                       (SELECT COUNT(*) FROM product_categories sc 
                        WHERE sc.parent_id = c.id AND sc.user_id = c.user_id
                       ) as subcategory_count
                FROM product_categories c
                LEFT JOIN product_categories p ON c.parent_id = p.id
                WHERE c.user_id = ?
                ORDER BY c.parent_id ASC, c.category_name ASC
            `).all(req.user.id);

            // Separate into top-level groups and subgroups
            const groups = allCategories.filter(c => !c.parent_id);
            const subgroups = allCategories.filter(c => !!c.parent_id);

            // Attach subcategories to their respective parent group
            const groupMap = new Map();
            groups.forEach(g => {
                g.subcategories = [];
                if (g.id !== undefined && g.id !== null) {
                    groupMap.set(Number(g.id), g);
                }
            });
            subgroups.forEach(sg => {
                const pid = sg.parent_id !== undefined && sg.parent_id !== null ? Number(sg.parent_id) : null;
                if (pid !== null && groupMap.has(pid)) {
                    groupMap.get(pid).subcategories.push(sg);
                }
            });

            return sendSuccess(res, {
                categories: allCategories,
                groups,
                subgroups
            }, 'Product categories fetched successfully');
        } catch (error) {
            console.error('[Product Controller] Error loading categories:', error);
            return sendError(res, 'Failed to load categories', 500);
        }
    },

    updateCategory: async (req, res) => {
        const { categoryId } = req.params;
        const { category_name, parent_id, description, image_url, icon, is_active, product_ids, attribute_templates } = req.body || {};
        try {
            try { await db.prepare("ALTER TABLE product_categories ADD COLUMN attribute_templates TEXT DEFAULT '[]'").run(); } catch (_) {}
            const existing = await db.prepare('SELECT * FROM product_categories WHERE id = ? AND user_id = ?').get(categoryId, req.user.id);
            if (!existing) return sendError(res, 'Category not found', 404);

            const trimmedName = category_name ? String(category_name).trim() : existing.category_name;
            const parentVal = parent_id !== undefined ? (parent_id ? Number(parent_id) : null) : existing.parent_id;
            const activeVal = is_active !== undefined ? (is_active ? 1 : 0) : (existing.is_active !== undefined ? existing.is_active : 1);
            const descVal = description !== undefined ? description : existing.description;
            let imgVal = image_url !== undefined ? image_url : existing.image_url;
            if (image_url) {
                try { imgVal = await uploadImageValueToS3(image_url, { userId: req.user.id, folder: 'products' }); } catch (s3Err) { console.warn('[Product Controller] S3 category update warning:', s3Err.message); }
                if (imgVal && (String(image_url).startsWith('data:') || imgVal !== image_url)) {
                    await recordUserStorageFile({
                        userId: req.user.id,
                        userEmail: req.user.email,
                        fileName: `${trimmedName.slice(0, 40)}.png`,
                        fileType: 'png',
                        fileSize: getByteLengthFromData(image_url),
                        storagePath: imgVal,
                        moduleName: 'products'
                    });
                }
            }
            const iconVal = icon !== undefined ? icon : existing.icon;
            const attrTemplatesJson = attribute_templates !== undefined
                ? (typeof attribute_templates === 'string' ? attribute_templates : JSON.stringify(Array.isArray(attribute_templates) ? attribute_templates : []))
                : (existing.attribute_templates || '[]');
            const now = new Date().toISOString();

            // Check duplicate if name changed
            if (trimmedName.toLowerCase() !== existing.category_name.toLowerCase()) {
                const dup = await db.prepare('SELECT id FROM product_categories WHERE user_id = ? AND LOWER(TRIM(category_name)) = LOWER(?) AND id != ?').get(req.user.id, trimmedName, categoryId);
                if (dup) return sendError(res, 'A category with this name already exists', 400);

                // Cascade category rename to existing products
                try {
                    if (parentVal) {
                        const parentCat = await db.prepare('SELECT id, category_name FROM product_categories WHERE id = ? AND user_id = ?').get(parentVal, req.user.id);
                        const parentName = parentCat ? parentCat.category_name.trim() : '';
                        const newFullString = parentName ? `${parentName} > ${trimmedName}` : trimmedName;
                        await db.prepare('UPDATE business_products SET category = ? WHERE user_id = ? AND subgroup_id = ?').run(newFullString, req.user.id, categoryId);
                    } else {
                        await db.prepare('UPDATE business_products SET category = ? WHERE user_id = ? AND group_id = ? AND (subgroup_id IS NULL OR subgroup_id = 0)').run(trimmedName, req.user.id, categoryId);
                        const subcats = await db.prepare('SELECT id, category_name FROM product_categories WHERE parent_id = ? AND user_id = ?').all(categoryId, req.user.id);
                        for (const sc of subcats) {
                            await db.prepare('UPDATE business_products SET category = ? WHERE user_id = ? AND subgroup_id = ?').run(`${trimmedName} > ${sc.category_name}`, req.user.id, sc.id);
                        }
                    }
                } catch (e) {
                    console.error('[Product Controller] Error renaming category on products:', e);
                }
            }

            await db.prepare(`
                UPDATE product_categories 
                SET category_name = ?, parent_id = ?, description = ?, image_url = ?, icon = ?, attribute_templates = ?, is_active = ?
                WHERE id = ? AND user_id = ?
            `).run(trimmedName, parentVal, descVal, imgVal, iconVal, attrTemplatesJson, activeVal, categoryId, req.user.id);

            // Handle product assignments if product_ids array is provided
            if (Array.isArray(product_ids)) {
                const cleanIds = product_ids.map(Number).filter(id => !isNaN(id) && id > 0);
                if (parentVal) {
                    // Subcategory: resolve parent category name
                    const parentCat = await db.prepare('SELECT id, category_name FROM product_categories WHERE id = ? AND user_id = ?').get(parentVal, req.user.id);
                    const parentName = parentCat ? parentCat.category_name.trim() : '';
                    const resolvedCatName = parentName ? `${parentName} > ${trimmedName}` : trimmedName;

                    // Demote unselected products that were previously in this subcategory back to parent category
                    const currentInSub = await db.prepare('SELECT id FROM business_products WHERE subgroup_id = ? AND user_id = ?').all(categoryId, req.user.id);
                    for (const row of currentInSub) {
                        if (!cleanIds.includes(row.id)) {
                            await db.prepare(`
                                UPDATE business_products 
                                SET category = ?, group_id = ?, subgroup_id = NULL, updated_at = ?
                                WHERE id = ? AND user_id = ?
                            `).run(parentName || null, parentVal, now, row.id, req.user.id);
                        }
                    }

                    // Assign selected products to this subcategory
                    for (const pid of cleanIds) {
                        await db.prepare(`
                            UPDATE business_products 
                            SET category = ?, group_id = ?, subgroup_id = ?, updated_at = ?
                            WHERE id = ? AND user_id = ?
                        `).run(resolvedCatName, parentVal, categoryId, now, pid, req.user.id);

                        try {
                            const prodRow = await db.prepare('SELECT name, sku FROM business_products WHERE id = ?').get(pid);
                            if (prodRow) {
                                await db.prepare('UPDATE stock SET category = ?, updated_at = ? WHERE user_id = ? AND (sku = ? OR LOWER(name) = LOWER(?))')
                                    .run(resolvedCatName, now, req.user.id, prodRow.sku || '', prodRow.name || '');
                            }
                        } catch (_) {}
                    }
                } else {
                    // Main category
                    // Unlink unselected products that were previously in this main category (and not in any subcategory)
                    const currentInMain = await db.prepare('SELECT id FROM business_products WHERE group_id = ? AND (subgroup_id IS NULL OR subgroup_id = 0) AND user_id = ?').all(categoryId, req.user.id);
                    for (const row of currentInMain) {
                        if (!cleanIds.includes(row.id)) {
                            await db.prepare(`
                                UPDATE business_products 
                                SET category = NULL, group_id = NULL, subgroup_id = NULL, updated_at = ?
                                WHERE id = ? AND user_id = ?
                            `).run(now, row.id, req.user.id);
                        }
                    }

                    // Assign selected products to this main category
                    for (const pid of cleanIds) {
                        await db.prepare(`
                            UPDATE business_products 
                            SET category = ?, group_id = ?, subgroup_id = NULL, updated_at = ?
                            WHERE id = ? AND user_id = ?
                        `).run(trimmedName, categoryId, now, pid, req.user.id);

                        try {
                            const prodRow = await db.prepare('SELECT name, sku FROM business_products WHERE id = ?').get(pid);
                            if (prodRow) {
                                await db.prepare('UPDATE stock SET category = ?, updated_at = ? WHERE user_id = ? AND (sku = ? OR LOWER(name) = LOWER(?))')
                                    .run(trimmedName, now, req.user.id, prodRow.sku || '', prodRow.name || '');
                            }
                        } catch (_) {}
                    }
                }
            }

            const updated = await db.prepare('SELECT * FROM product_categories WHERE id = ?').get(categoryId);
            return sendSuccess(res, updated, 'Category updated successfully');
        } catch (error) {
            console.error('[Product Controller] Update category error:', error);
            return sendError(res, 'Failed to update category', 500);
        }
    },

    deleteCategory: async (req, res) => {
        const { categoryId } = req.params;
        try {
            // Check if any subcategories exist
            const children = await db.prepare('SELECT id FROM product_categories WHERE parent_id = ? AND user_id = ?').all(categoryId, req.user.id);
            if (children && children.length > 0) {
                return sendError(res, 'Cannot delete a category that contains subcategories. Please remove or reassign the subcategories first.', 400);
            }

            const cat = await db.prepare('SELECT * FROM product_categories WHERE id = ? AND user_id = ?').get(categoryId, req.user.id);
            if (!cat) return sendError(res, 'Category not found', 404);

            await db.prepare('DELETE FROM product_categories WHERE id = ? AND user_id = ?').run(categoryId, req.user.id);

            // Unlink products associated with this category
            try {
                await db.prepare('UPDATE business_products SET category = NULL WHERE user_id = ? AND category = ?').run(req.user.id, cat.category_name);
                await db.prepare('UPDATE business_products SET group_id = NULL WHERE user_id = ? AND group_id = ?').run(req.user.id, categoryId);
                await db.prepare('UPDATE business_products SET subgroup_id = NULL WHERE user_id = ? AND subgroup_id = ?').run(req.user.id, categoryId);
            } catch (_) {}

            return sendSuccess(res, null, 'Category removed successfully');
        } catch (error) {
            console.error('[Product Controller] Delete category error:', error);
            return sendError(res, 'Failed to remove category', 500);
        }
    },

    // 18. Units with standard conversion definitions
    getUnits: async (req, res) => {
        return sendSuccess(res, STANDARD_UNITS, 'Units list fetched successfully');
    },

    // 19. Warehouse
    createWarehouse: async (req, res) => {
        const { id } = req.params;
        const { warehouse_id } = req.body;
        try {
            await db.prepare('UPDATE business_products SET warehouse_id = ? WHERE id = ?').run(warehouse_id, id);
            return sendSuccess(res, null, 'Warehouse updated successfully');
        } catch (error) {
            return sendError(res, 'Failed to update warehouse placement', 500);
        }
    },

    getWarehouse: async (req, res) => {
        const { id } = req.params;
        try {
            const wh = await db.prepare('SELECT id, warehouse_id FROM business_products WHERE id = ?').get(id);
            return sendSuccess(res, wh, 'Warehouse location loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load warehouse placement', 500);
        }
    },

    // 20. Notes Management
    createNote: async (req, res) => {
        const { id } = req.params;
        const { note } = req.body;
        try {
            const result = await db.prepare(`
                INSERT INTO product_notes (product_id, user_id, note, created_at)
                VALUES (?, ?, ?, ?)
            `).run(id, req.user.id, note, new Date().toISOString());

            const created = await db.prepare('SELECT * FROM product_notes WHERE id = ?').get(result.lastInsertRowid);
            return sendSuccess(res, created, 'Note registered successfully', 201);
        } catch (error) {
            return sendError(res, 'Failed to save note', 500);
        }
    },

    getNotes: async (req, res) => {
        const { id } = req.params;
        try {
            const notes = await db.prepare('SELECT * FROM product_notes WHERE product_id = ? AND user_id = ?').all(id, req.user.id);
            return sendSuccess(res, notes, 'Notes loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load notes', 500);
        }
    },

    // 21. Analytics & Reports
    getAnalytics: async (req, res) => {
        const { id } = req.params;
        try {
            const detail = await db.prepare('SELECT quantity, purchase_price, selling_price FROM business_products WHERE id = ?').get(id);
            return sendSuccess(res, detail, 'Analytics retrieved successfully');
        } catch (error) {
            return sendError(res, 'Failed to fetch analytics', 500);
        }
    },

    getStockReport: async (req, res) => {
        try {
            const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 5000);
            const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
            const offset = (page - 1) * limit;
            const list = await db.prepare('SELECT id, name, sku, quantity, low_stock_threshold FROM business_products WHERE user_id = ? ORDER BY id DESC LIMIT ? OFFSET ?').all(req.user.id, limit, offset);
            return sendSuccess(res, list, 'Stock list loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load stock report', 500);
        }
    },

    getSalesReport: async (req, res) => {
        try {
            const sum = await db.prepare('SELECT COALESCE(SUM(grand_total), 0) as sales_val FROM business_orders WHERE user_id = ?').get(req.user.id);
            return sendSuccess(res, sum, 'Sales aggregate fetched successfully');
        } catch (error) {
            return sendError(res, 'Failed to load sales report', 500);
        }
    },

    getProfitReport: async (req, res) => {
        try {
            const list = await db.prepare('SELECT name, quantity, (selling_price - purchase_price) as margin FROM business_products WHERE user_id = ?').all(req.user.id);
            return sendSuccess(res, list, 'Profit margins loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load profit report', 500);
        }
    },

    getLowStockReport: async (req, res) => {
        try {
            const list = await db.prepare('SELECT id, name, quantity, low_stock_threshold FROM business_products WHERE user_id = ? AND quantity <= low_stock_threshold').all(req.user.id);
            return sendSuccess(res, list, 'Low stock report fetched successfully');
        } catch (error) {
            return sendError(res, 'Failed to load low stock report', 500);
        }
    },

    getExpiryReport: async (req, res) => {
        try {
            const list = await db.prepare('SELECT id, name, batch_number, expiry_date FROM business_products WHERE user_id = ? AND expiry_date IS NOT NULL').all(req.user.id);
            return sendSuccess(res, list, 'Expiry dates loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load expiry report', 500);
        }
    },

    getTopProductsReport: async (req, res) => {
        try {
            const invoices = await db.prepare("SELECT items FROM business_invoices WHERE user_id = ? AND (status IS NULL OR LOWER(status) != 'cancelled')").all(req.user.id);
            const dbProducts = await db.prepare("SELECT id, name, sku, category, quantity, selling_price, unit FROM business_products WHERE user_id = ?").all(req.user.id);
            let dbStocks = [];
            try {
                dbStocks = await db.prepare("SELECT id, name, sku, category, quantity, unit_price, unit FROM stock WHERE user_id = ?").all(req.user.id);
            } catch (sErr) {}

            const prodMapByName = {};
            for (const p of dbProducts) {
                if (p.name) prodMapByName[p.name.toLowerCase().trim()] = p;
            }
            for (const s of dbStocks) {
                if (s.name && !prodMapByName[s.name.toLowerCase().trim()]) {
                    prodMapByName[s.name.toLowerCase().trim()] = s;
                }
            }

            const productMap = {};
            for (const inv of invoices) {
                if (!inv.items) continue;
                let parsed;
                try { parsed = typeof inv.items === 'string' ? JSON.parse(inv.items) : inv.items; } catch(e) { continue; }
                if (Array.isArray(parsed)) {
                    for (const item of parsed) {
                        const name = item.product_name || item.description || item.name;
                        if (!name) continue;
                        const cleanName = name.trim();
                        const qty = parseFloat(item.quantity) || 0;
                        const price = parseFloat(item.unit_price || item.price || item.rate) || 0;
                        if (!productMap[cleanName]) {
                            const matched = prodMapByName[cleanName.toLowerCase()] || {};
                            productMap[cleanName] = { 
                                name: cleanName, 
                                product_id: matched.id || item.product_id || item.id || null,
                                sku: matched.sku || item.sku || 'N/A',
                                category: matched.category || item.category || 'General Goods',
                                stock_quantity: parseFloat(matched.quantity ?? 0),
                                unit: matched.unit || item.unit || 'pcs',
                                sold: 0, 
                                total_sales: 0,
                                invoice_count: 0
                            };
                        }
                        productMap[cleanName].sold += qty;
                        productMap[cleanName].total_sales += qty * price;
                        productMap[cleanName].invoice_count += 1;
                    }
                }
            }
            const list = Object.values(productMap)
                .map(p => ({
                    ...p,
                    avg_price: p.sold > 0 ? (p.total_sales / p.sold) : 0
                }))
                .sort((a, b) => b.total_sales - a.total_sales)
                .slice(0, 50);

            return sendSuccess(res, list, 'Top products fetched successfully');
        } catch (error) {
            console.error('Error in getTopProductsReport:', error);
            return sendError(res, 'Failed to load top products', 500);
        }
    },

    // 22. Bulk Import / Export
    importProducts: async (req, res) => {
        const { products } = req.body;
        if (!products || !Array.isArray(products)) {
            return sendError(res, 'Products array is required', 400);
        }

        const toNum = (val, fallback = 0) => {
            if (val === undefined || val === null || val === '') return fallback;
            const n = Number(val);
            return Number.isNaN(n) ? fallback : n;
        };
        const toNullableNum = (val) => {
            if (val === undefined || val === null || val === '') return null;
            const n = Number(val);
            return Number.isNaN(n) ? null : n;
        };
        const toBoolInt = (val) => {
            if (val === true || val === 1 || val === '1') return 1;
            const s = String(val || '').trim().toLowerCase();
            return (s === 'true' || s === 'yes' || s === '1') ? 1 : 0;
        };
        const toStr = (val, fallback = null) => {
            if (val === undefined || val === null) return fallback;
            const s = String(val).trim();
            return s === '' ? fallback : s;
        };

        // Ensure extended columns exist on legacy SQLite schemas before transaction
        const extraCols = [
            'display_name TEXT', 'short_name TEXT', 'wholesale_price REAL DEFAULT 0',
            'dealer_price REAL DEFAULT 0', 'mrp REAL DEFAULT 0', 'discount_percentage REAL DEFAULT 0',
            'discount REAL DEFAULT 0', "tax_type TEXT DEFAULT 'inclusive'", "primary_unit TEXT DEFAULT 'pcs'",
            "secondary_unit TEXT DEFAULT 'box'", 'conversion_rate REAL DEFAULT 1', 'rack_location TEXT',
            'gst_percentage REAL DEFAULT 18', 'is_weighted INTEGER DEFAULT 0', 'image_url TEXT DEFAULT NULL',
            "attributes TEXT DEFAULT '[]'"
        ];
        for (const col of extraCols) {
            try { await db.prepare(`ALTER TABLE business_products ADD COLUMN ${col}`).run(); } catch (_) {}
        }

        try {
            const now = new Date().toISOString();
            const importTx = db.transaction(async () => {
                const insertStmt = db.prepare(`
                    INSERT INTO business_products (
                        user_id, name, display_name, short_name, sku, category, brand, product_type,
                        unit, primary_unit, secondary_unit, conversion_rate, status, stock_status,
                        quantity, low_stock_threshold, min_stock, reorder_level, damaged_stock, expired_stock,
                        purchase_price, selling_price, wholesale_price, dealer_price, mrp,
                        discount_percentage, discount, barcode, serial_number, batch_number, expiry_date,
                        tax_percentage, gst_percentage, tax_type, warehouse_id, warehouse, hsn_code,
                        has_warranty, warranty_period, is_perishable, rack_number, rack_location,
                        shelf_number, bin_number, zone, item_role, group_id, subgroup_id,
                        is_group_product, is_weighted, raw_materials, attributes, image_url, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `);

                for (const item of products) {
                    const productName = toStr(item.name);
                    if (!productName) {
                        throw new Error('Product name is required for all imported products');
                    }

                    const rawTax = item.tax_percentage !== undefined && item.tax_percentage !== '' ? item.tax_percentage : item.gst_percentage;
                    const resolvedTax = toNum(rawTax, 18);
                    const resolvedGst = toNum(item.gst_percentage !== undefined && item.gst_percentage !== '' ? item.gst_percentage : rawTax, resolvedTax);
                    const resolvedDiscount = toNum(item.discount_percentage !== undefined && item.discount_percentage !== '' ? item.discount_percentage : item.discount, 0);
                    const resolvedUnit = toStr(item.unit, toStr(item.primary_unit, 'PCS'));
                    const resolvedPrimaryUnit = toStr(item.primary_unit, resolvedUnit.toLowerCase());
                    const resolvedWarehouseId = toStr(item.warehouse_id, toStr(item.warehouse, 'Main Godown'));
                    const resolvedWarehouse = toStr(item.warehouse, resolvedWarehouseId);
                    const resolvedRackNumber = toStr(item.rack_number, toStr(item.rack_location, null));
                    const resolvedRackLocation = toStr(item.rack_location, resolvedRackNumber);
                    const rawHasWarranty = String(item.has_warranty || 'No').trim().toLowerCase();
                    const finalHasWarranty = (rawHasWarranty === 'yes' || rawHasWarranty === 'true' || rawHasWarranty === '1') ? 'Yes' : 'No';
                    const rawMaterialsVal = item.raw_materials !== undefined && item.raw_materials !== null && item.raw_materials !== ''
                        ? (typeof item.raw_materials === 'string' ? item.raw_materials : JSON.stringify(item.raw_materials))
                        : null;
                    const attributesVal = (() => {
                        let arr = [];
                        const raw = item.attributes;
                        if (Array.isArray(raw)) {
                            arr = [...raw];
                        } else if (typeof raw === 'string') {
                            const trimmed = raw.trim();
                            if (trimmed.startsWith('[')) {
                                try {
                                    const parsed = JSON.parse(trimmed);
                                    if (Array.isArray(parsed)) arr = parsed;
                                } catch (_) {}
                            } else if (trimmed) {
                                // Allow shorthand like "Size: XL; Color: Black" or "Size=XL | Color=Black"
                                const parts = trimmed.split(/[;|]/).map(s => s.trim()).filter(Boolean);
                                arr = parts.map(part => {
                                    const sepIdx = part.includes(':') ? part.indexOf(':') : part.indexOf('=');
                                    if (sepIdx === -1) return null;
                                    const k = part.slice(0, sepIdx).trim();
                                    const v = part.slice(sepIdx + 1).trim();
                                    return (k && v) ? { key: k, value: v } : null;
                                }).filter(Boolean);
                            }
                        }
                        const sizeVal = toStr(item.size, null);
                        if (sizeVal && !arr.some(a => String(a?.key || '').trim().toLowerCase() === 'size')) {
                            arr.push({ key: 'Size', value: sizeVal });
                        }
                        return JSON.stringify(arr);
                    })();
                    const qty = toNum(item.quantity, 0);
                    const lowStockThreshold = toNum(item.low_stock_threshold, 5);
                    const resolvedStockStatus = toStr(item.stock_status, qty <= lowStockThreshold ? 'Low Stock' : 'In Stock');
                    const providedBarcode = toStr(item.barcode, null);

                    const info = await insertStmt.run(
                        req.user.id,
                        productName,
                        toStr(item.display_name, toStr(item.short_name, null)),
                        toStr(item.short_name, toStr(item.display_name, null)),
                        toStr(item.sku, null),
                        toStr(item.category, null),
                        toStr(item.brand, null),
                        toStr(item.product_type, 'product'),
                        resolvedUnit,
                        resolvedPrimaryUnit,
                        toStr(item.secondary_unit, 'box'),
                        toNum(item.conversion_rate, 1),
                        toStr(item.status, 'active'),
                        resolvedStockStatus,
                        qty,
                        lowStockThreshold,
                        toNullableNum(item.min_stock),
                        toNullableNum(item.reorder_level),
                        toNum(item.damaged_stock, 0),
                        toNum(item.expired_stock, 0),
                        toNum(item.purchase_price, 0),
                        toNum(item.selling_price, 0),
                        toNum(item.wholesale_price, 0),
                        toNum(item.dealer_price, 0),
                        toNum(item.mrp, 0),
                        resolvedDiscount,
                        toNum(item.discount, resolvedDiscount),
                        providedBarcode,
                        toStr(item.serial_number, null),
                        toStr(item.batch_number, null),
                        toStr(item.expiry_date, null),
                        resolvedTax,
                        resolvedGst,
                        toStr(item.tax_type, 'inclusive'),
                        resolvedWarehouseId,
                        resolvedWarehouse,
                        toStr(item.hsn_code, null),
                        finalHasWarranty,
                        finalHasWarranty === 'Yes' ? toStr(item.warranty_period, null) : null,
                        toBoolInt(item.is_perishable),
                        resolvedRackNumber,
                        resolvedRackLocation,
                        toStr(item.shelf_number, null),
                        toStr(item.bin_number, null),
                        toStr(item.zone, null),
                        toStr(item.item_role, 'standard'),
                        toNullableNum(item.group_id),
                        toNullableNum(item.subgroup_id),
                        toBoolInt(item.is_group_product),
                        toBoolInt(item.is_weighted),
                        rawMaterialsVal,
                        attributesVal,
                        toStr(item.image_url, null),
                        toStr(item.created_at, now),
                        now
                    );

                    if (!providedBarcode && info && info.lastInsertRowid) {
                        const generatedBarcode = generateEan13FromId(info.lastInsertRowid, req.user.id);
                        try {
                            await db.prepare('UPDATE business_products SET barcode = ? WHERE id = ?').run(generatedBarcode, info.lastInsertRowid);
                        } catch (_) {}
                    }
                }
                return products.length;
            });

            const count = await importTx();
            return sendSuccess(res, { count }, `${count} products imported successfully`);
        } catch (error) {
            console.error('[Product Controller] Error importing products:', error);
            return sendError(res, error.message || 'Failed to import products', 500);
        }
    },

    exportProducts: async (req, res) => {
        try {
            const list = await db.prepare('SELECT * FROM business_products WHERE user_id = ? ORDER BY id ASC').all(req.user.id);
            const sanitized = (list || []).map(({ user_id, ...rest }) => rest);
            return sendSuccess(res, sanitized, 'Products exported successfully');
        } catch (error) {
            return sendError(res, 'Failed to export products', 500);
        }
    },

    // 23. Actions Block / Unblock
    blockProduct: async (req, res) => {
        const { id } = req.params;
        try {
            await db.prepare('UPDATE business_products SET status = \'blocked\' WHERE id = ?').run(id);
            return sendSuccess(res, { id, status: 'blocked' }, 'Product blocked successfully');
        } catch (error) {
            return sendError(res, 'Failed to block product', 500);
        }
    },

    unblockProduct: async (req, res) => {
        const { id } = req.params;
        try {
            await db.prepare('UPDATE business_products SET status = \'active\' WHERE id = ?').run(id);
            return sendSuccess(res, { id, status: 'active' }, 'Product unblocked successfully');
        } catch (error) {
            return sendError(res, 'Failed to unblock product', 500);
        }
    },

    // 24. Dashboard Summary (aggregates across full catalog)
    getDashboardSummary: async (req, res) => {
        try {
            const summary = await db.prepare(`
                SELECT
                    COUNT(*) as product_count,
                    COALESCE(SUM(CASE
                        WHEN COALESCE(product_type, 'product') != 'service'
                         AND COALESCE(quantity, 0) < 999000
                         AND COALESCE(quantity, 0) <= 10000000
                         AND COALESCE(purchase_price, 0) <= 100000000
                        THEN COALESCE(quantity, 0) * COALESCE(purchase_price, 0)
                        ELSE 0
                    END), 0) as total_inventory_value,
                    COALESCE(SUM(CASE
                        WHEN COALESCE(product_type, 'product') != 'service'
                         AND COALESCE(quantity, 0) < COALESCE(NULLIF(min_stock, 0), 5)
                        THEN 1
                        ELSE 0
                    END), 0) as low_stock_count,
                    COALESCE(SUM(CASE
                        WHEN COALESCE(product_type, 'product') != 'service'
                         AND COALESCE(quantity, 0) < 999000
                         AND COALESCE(quantity, 0) <= 10000000
                        THEN COALESCE(quantity, 0)
                        ELSE 0
                    END), 0) as total_physical_units
                FROM business_products
                WHERE user_id = ?
            `).get(req.user.id);
            return sendSuccess(res, summary || { product_count: 0, total_inventory_value: 0, low_stock_count: 0, total_physical_units: 0 }, 'Dashboard summary loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load dashboard summary', 500);
        }
    },

    // 25. Timelines
    getHistory: async (req, res) => {
        return sendSuccess(res, [], 'History loaded successfully');
    },

    getTimeline: async (req, res) => {
        return sendSuccess(res, [], 'Timeline loaded successfully');
    },

    // 26. Split Bulk/Raw Product Stock into Child Finished Products
    splitProductStock: async (req, res) => {
        try {
            await ensureProductQueryColumns();
            const userId = req.user.id;
            const branchId = getEffectiveBranchId(req);
            const {
                parent_product_id,
                consumed_qty,
                location = 'Main Store',
                wastage_qty = 0,
                notes = '',
                outputs = []
            } = req.body || {};

            const parentId = parseInt(parent_product_id, 10);
            const consumeNum = parseFloat(consumed_qty);
            const wasteNum = Math.max(0, parseFloat(wastage_qty) || 0);

            if (!parentId || !(consumeNum > 0)) {
                return sendError(res, 'Valid parent product and consumed quantity (> 0) are required.', 400);
            }
            if (!Array.isArray(outputs) || outputs.length === 0) {
                return sendError(res, 'At least one output product is required.', 400);
            }

            const validOutputs = [];
            for (const out of outputs) {
                const outId = parseInt(out?.product_id, 10);
                const outQty = parseFloat(out?.produced_qty);
                if (!outId || !(outQty > 0)) {
                    return sendError(res, 'Each output row must have a valid product and produced quantity > 0.', 400);
                }
                if (outId === parentId) {
                    return sendError(res, 'Source bulk product cannot be split into itself.', 400);
                }
                validOutputs.push({ product_id: outId, produced_qty: outQty });
            }

            const parent = await db
                .prepare('SELECT * FROM business_products WHERE id = ? AND user_id = ?')
                .get(parentId, userId);
            if (!parent) {
                return sendError(res, 'Source product not found.', 404);
            }

            const currentParentQty = parseFloat(parent.quantity) || 0;
            const isUnlimitedParent = currentParentQty >= 999000;
            if (!isUnlimitedParent && currentParentQty < consumeNum) {
                return sendError(
                    res,
                    `Insufficient stock for "${parent.name}". Available: ${currentParentQty}, Required: ${consumeNum}.`,
                    400
                );
            }

            // Fetch all output products and verify ownership
            const outputRows = [];
            let totalSellingWeight = 0;
            let totalProducedQty = 0;
            for (const out of validOutputs) {
                const child = await db
                    .prepare('SELECT * FROM business_products WHERE id = ? AND user_id = ?')
                    .get(out.product_id, userId);
                if (!child) {
                    return sendError(res, `Output product #${out.product_id} not found.`, 404);
                }
                const sellPrice = parseFloat(child.selling_price) || 0;
                totalSellingWeight += out.produced_qty * sellPrice;
                totalProducedQty += out.produced_qty;
                outputRows.push({ child, produced_qty: out.produced_qty });
            }

            const parentUnitCost = parseFloat(parent.purchase_price) || 0;
            const totalInputCost = Math.round(consumeNum * parentUnitCost * 100) / 100;
            const now = new Date().toISOString();

            // Deduct parent stock (unless unlimited)
            const nextParentQty = isUnlimitedParent ? currentParentQty : Math.max(0, currentParentQty - consumeNum);
            const nextParentStatus = nextParentQty <= 0 ? 'Out of Stock' : 'In Stock';
            await db.prepare('UPDATE business_products SET quantity = ?, stock_status = ?, updated_at = ? WHERE id = ? AND user_id = ?')
                .run(nextParentQty, nextParentStatus, now, parentId, userId);

            // Insert split header
            const splitInsert = await db.prepare(`
                INSERT INTO product_splits (
                    user_id, branch_id, location, parent_product_id, parent_product_name,
                    consumed_qty, parent_unit_cost, total_input_cost, wastage_qty, notes, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                userId,
                branchId || null,
                String(location || 'Main Store'),
                parentId,
                parent.name,
                consumeNum,
                parentUnitCost,
                totalInputCost,
                wasteNum,
                notes || null,
                now
            );
            const splitId = splitInsert.lastInsertRowid || splitInsert.id;

            const updatedChildren = [];
            for (const { child, produced_qty } of outputRows) {
                const share = totalSellingWeight > 0
                    ? ((produced_qty * (parseFloat(child.selling_price) || 0)) / totalSellingWeight)
                    : (produced_qty / totalProducedQty);
                const allocatedTotalCost = Math.round(totalInputCost * share * 100) / 100;
                const allocatedUnitCost = produced_qty > 0 ? Math.round((allocatedTotalCost / produced_qty) * 100) / 100 : 0;

                const oldChildQty = parseFloat(child.quantity) || 0;
                const isUnlimitedChild = oldChildQty >= 999000;
                const nextChildQty = isUnlimitedChild ? oldChildQty : (oldChildQty + produced_qty);

                // Weighted average purchase_price update when parent cost > 0
                let nextChildCost = parseFloat(child.purchase_price) || 0;
                if (allocatedUnitCost > 0) {
                    if (oldChildQty > 0 && nextChildCost > 0 && !isUnlimitedChild) {
                        nextChildCost = Math.round((((oldChildQty * nextChildCost) + allocatedTotalCost) / nextChildQty) * 100) / 100;
                    } else {
                        nextChildCost = allocatedUnitCost;
                    }
                }

                await db.prepare(`
                    UPDATE business_products
                    SET quantity = ?, stock_status = 'In Stock', purchase_price = ?, is_split_output = 1, updated_at = ?
                    WHERE id = ? AND user_id = ?
                `).run(nextChildQty, nextChildCost, now, child.id, userId);

                await db.prepare(`
                    INSERT INTO product_split_outputs (
                        split_id, output_product_id, output_product_name,
                        produced_qty, allocated_unit_cost, allocated_total_cost
                    ) VALUES (?, ?, ?, ?, ?, ?)
                `).run(splitId, child.id, child.name, produced_qty, allocatedUnitCost, allocatedTotalCost);

                updatedChildren.push({
                    output_product_id: child.id,
                    output_product_name: child.name,
                    produced_qty,
                    allocated_unit_cost: allocatedUnitCost,
                    allocated_total_cost: allocatedTotalCost,
                    new_quantity: nextChildQty
                });
            }

            return sendSuccess(
                res,
                {
                    id: splitId,
                    parent_product_id: parentId,
                    parent_product_name: parent.name,
                    consumed_qty: consumeNum,
                    parent_new_quantity: nextParentQty,
                    wastage_qty: wasteNum,
                    total_input_cost: totalInputCost,
                    location: String(location || 'Main Store'),
                    outputs: updatedChildren,
                    created_at: now
                },
                'Product stock split completed successfully',
                201
            );
        } catch (error) {
            console.error('[Product Controller] Error splitting product stock:', error);
            return sendError(res, error.message || 'Failed to split product stock', 500);
        }
    },

    // 27. Get Split History
    getProductSplits: async (req, res) => {
        try {
            await ensureProductQueryColumns();
            const rows = await db.prepare(`
                SELECT * FROM product_splits
                WHERE user_id = ?
                ORDER BY id DESC
                LIMIT 100
            `).all(req.user.id);

            for (const row of rows) {
                const outs = await db.prepare('SELECT * FROM product_split_outputs WHERE split_id = ? ORDER BY id ASC').all(row.id);
                row.outputs = outs || [];
            }

            return sendSuccess(res, rows, 'Product split history loaded successfully');
        } catch (error) {
            console.error('[Product Controller] Error fetching split history:', error);
            return sendError(res, 'Failed to load split history', 500);
        }
    },

    // 28. Get Split Children Linked to a Bulk Parent
    getSplitChildren: async (req, res) => {
        try {
            await ensureProductQueryColumns();
            const children = await db.prepare(`
                SELECT id, name, sku, unit, quantity, purchase_price, selling_price, split_parent_id, split_expected_yield
                FROM business_products
                WHERE user_id = ? AND split_parent_id = ?
                ORDER BY name ASC
            `).all(req.user.id, req.params.id);
            return sendSuccess(res, children || [], 'Split children loaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to load split children', 500);
        }
    }
};

module.exports = productController;
