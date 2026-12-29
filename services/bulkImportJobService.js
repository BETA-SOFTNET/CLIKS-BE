const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const db = require('../db/connection');
const { streamCsvRows } = require('../utils/csvStreamParser');

const jobs = new Map();
const JOB_TTL_MS = 60 * 60 * 1000; // Keep completed job statuses for 1 hour

function pruneOldJobs() {
    const cutoff = Date.now() - JOB_TTL_MS;
    for (const [id, job] of jobs.entries()) {
        if (job.completedAt && new Date(job.completedAt).getTime() < cutoff) {
            jobs.delete(id);
        }
    }
}

function getJobStatus(jobId, userId) {
    const job = jobs.get(jobId);
    if (!job || String(job.userId) !== String(userId)) {
        return null;
    }
    return {
        jobId: job.jobId,
        module: job.module,
        status: job.status,
        processedRows: job.processedRows,
        insertedRows: job.insertedRows,
        skippedRows: job.skippedRows,
        error: job.error,
        startedAt: job.startedAt,
        completedAt: job.completedAt
    };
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

function generateEan13FromId(id, userId = 1) {
    const userCode = String(userId || 1).padStart(2, '0').slice(-2);
    const idCode = String(id || 1).padStart(7, '0').slice(-7);
    const first12 = `890${userCode}${idCode}`;
    let sum = 0;
    for (let i = 0; i < 12; i++) {
        const digit = parseInt(first12[i], 10);
        sum += (i % 2 === 0) ? digit : digit * 3;
    }
    const rem = sum % 10;
    const check = rem === 0 ? 0 : 10 - rem;
    return `${first12}${check}`;
}

async function ensureProductColumns() {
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
}

function mapCsvRowToRecord(values, headerIndexMap, columnMap) {
    const item = {};
    for (const [fieldKey, csvHeader] of Object.entries(columnMap || {})) {
        if (!csvHeader) continue;
        const idx = headerIndexMap.get(csvHeader);
        if (idx !== undefined && idx > -1) {
            item[fieldKey] = values[idx] !== undefined ? String(values[idx]).trim() : '';
        }
    }
    return item;
}

async function processProductCsvJob(job, filePath, columnMap) {
    try {
        job.status = 'processing';
        await ensureProductColumns();

        let headerIndexMap = new Map();

        await streamCsvRows(filePath, {
            batchSize: 2000,
            onHeaders: async (headers) => {
                headerIndexMap = new Map();
                headers.forEach((h, i) => headerIndexMap.set(h, i));
            },
            onBatch: async (batchRows) => {
                const now = new Date().toISOString();
                let batchInserted = 0;
                let batchSkipped = 0;

                const insertTx = db.transaction(async () => {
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

                    for (const row of batchRows) {
                        const item = mapCsvRowToRecord(row.values, headerIndexMap, columnMap);
                        const productName = toStr(item.name);
                        if (!productName) {
                            batchSkipped++;
                            continue;
                        }

                        const defaults = job.defaults || {};
                        const defaultTaxVal = defaults.tax_percentage !== undefined && defaults.tax_percentage !== '' ? toNum(defaults.tax_percentage, 18) : 18;
                        const rawTax = item.tax_percentage !== undefined && item.tax_percentage !== '' ? item.tax_percentage : item.gst_percentage;
                        const resolvedTax = toNum(rawTax, defaultTaxVal);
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
                        const rawMaterialsVal = item.raw_materials ? String(item.raw_materials) : null;
                        const attributesVal = (() => {
                            let arr = [];
                            const raw = item.attributes;
                            if (typeof raw === 'string') {
                                const trimmed = raw.trim();
                                if (trimmed.startsWith('[')) {
                                    try {
                                        const parsed = JSON.parse(trimmed);
                                        if (Array.isArray(parsed)) arr = parsed;
                                    } catch (_) {}
                                } else if (trimmed) {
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
                        const defaultQtyVal = defaults.stock_mode === 'unlimited' ? 9999999 : 0;
                        const qty = (item.quantity !== undefined && item.quantity !== '') ? toNum(item.quantity, defaultQtyVal) : defaultQtyVal;
                        const defaultSellingPriceVal = defaults.selling_price !== undefined && defaults.selling_price !== '' ? toNum(defaults.selling_price, 0) : 0;
                        const resolvedSellingPrice = (item.selling_price !== undefined && item.selling_price !== '') ? toNum(item.selling_price, defaultSellingPriceVal) : defaultSellingPriceVal;
                        const lowStockThreshold = toNum(item.low_stock_threshold, 5);
                        const resolvedStockStatus = toStr(item.stock_status, qty <= lowStockThreshold ? 'Low Stock' : 'In Stock');
                        const providedBarcode = toStr(item.barcode, null);

                        const info = await insertStmt.run(
                            job.userId,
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
                            resolvedSellingPrice,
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
                            const generatedBarcode = generateEan13FromId(info.lastInsertRowid, job.userId);
                            try {
                                await db.prepare('UPDATE business_products SET barcode = ? WHERE id = ?').run(generatedBarcode, info.lastInsertRowid);
                            } catch (_) {}
                        }
                        batchInserted++;
                    }
                });

                await insertTx();
                job.processedRows += batchRows.length;
                job.insertedRows += batchInserted;
                job.skippedRows += batchSkipped;
            }
        });

        job.status = 'completed';
        job.completedAt = new Date().toISOString();
    } catch (err) {
        console.error(`[BulkImportJob ${job.jobId}] Failed:`, err);
        job.status = 'failed';
        job.error = err.message || 'Background import failed';
        job.completedAt = new Date().toISOString();
    } finally {
        try {
            if (filePath && fs.existsSync(filePath)) {
                fs.unlinkSync(filePath);
            }
        } catch (_) {}
    }
}

function startProductCsvImportJob({ userId, filePath, columnMap, defaults = {} }) {
    pruneOldJobs();
    const jobId = uuidv4();
    const job = {
        jobId,
        userId,
        defaults,
        module: 'products',
        status: 'queued',
        processedRows: 0,
        insertedRows: 0,
        skippedRows: 0,
        error: null,
        startedAt: new Date().toISOString(),
        completedAt: null
    };
    jobs.set(jobId, job);

    setImmediate(() => {
        processProductCsvJob(job, filePath, columnMap);
    });

    return getJobStatus(jobId, userId);
}

module.exports = {
    startProductCsvImportJob,
    getJobStatus
};
