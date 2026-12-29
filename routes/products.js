const express = require('express');
const os = require('os');
const fs = require('fs');
const multer = require('multer');
const router = express.Router();
const productController = require('../controllers/productController');
const bulkImportJobService = require('../services/bulkImportJobService');

const csvUpload = multer({
    dest: os.tmpdir(),
    limits: { fileSize: 250 * 1024 * 1024 } // Up to 250 MB CSV file
});

// Reports (Define before /:id to avoid conflicts)
router.get('/reports/stock',        productController.getStockReport);
router.get('/reports/sales',        productController.getSalesReport);
router.get('/reports/profit',       productController.getProfitReport);
router.get('/reports/low-stock',    productController.getLowStockReport);
router.get('/reports/expiry',       productController.getExpiryReport);
router.get('/reports/top-products', productController.getTopProductsReport);

// Categories & Units
router.get('/categories',           productController.getCategories);
router.post('/categories',          productController.createCategory);
router.post('/:id/categories',      productController.createCategory);
router.put('/categories/:categoryId', productController.updateCategory);
router.delete('/categories/:categoryId', productController.deleteCategory);
router.get('/units',                productController.getUnits);

// Search, Import/Export & Dashboard
router.get('/search',                productController.searchProducts);
router.post('/import',               productController.importProducts);
router.post('/import-file', csvUpload.single('file'), (req, res) => {
    if (!req.file) {
        return res.status(400).json({ success: false, message: 'CSV file is required' });
    }
    let columnMap = {};
    try {
        columnMap = typeof req.body?.columnMap === 'string'
            ? JSON.parse(req.body.columnMap)
            : (req.body?.columnMap || {});
    } catch (err) {
        try { fs.unlinkSync(req.file.path); } catch (_) {}
        return res.status(400).json({ success: false, message: 'Invalid columnMap JSON' });
    }
    let defaults = {};
    try {
        defaults = typeof req.body?.defaults === 'string'
            ? JSON.parse(req.body.defaults)
            : (req.body?.defaults || {});
    } catch (_) {
        defaults = {};
    }
    const job = bulkImportJobService.startProductCsvImportJob({
        userId: req.user.id,
        filePath: req.file.path,
        columnMap,
        defaults
    });
    return res.status(202).json({
        success: true,
        message: 'Background import started',
        data: job
    });
});
router.get('/import-jobs/:jobId', (req, res) => {
    const job = bulkImportJobService.getJobStatus(req.params.jobId, req.user.id);
    if (!job) {
        return res.status(404).json({ success: false, message: 'Import job not found' });
    }
    return res.json({ success: true, data: job });
});
router.get('/export',                productController.exportProducts);
router.get('/dashboard-summary',     productController.getDashboardSummary);

// Base CRUD & Split Stock
router.post('/split',                productController.splitProductStock);
router.get('/splits',                productController.getProductSplits);
router.get('/:id/split-children',    productController.getSplitChildren);
router.post('/backfill-barcodes',     productController.backfillBarcodes);
router.post('/bulk-delete',           productController.bulkDeleteProducts);
router.post('/',                     productController.createProduct);
router.get('/',                      productController.getProducts);
router.get('/:id',                   productController.getProductById);
router.put('/:id',                   productController.updateProduct);
router.delete('/:id',                productController.deleteProduct);

// Images & Documents
router.post('/:id/images',           productController.createImage);
router.get('/:id/images',            productController.getImages);
router.delete('/:id/images/:imageId', productController.deleteImage);
router.post('/:id/documents',        productController.createDocument);
router.get('/:id/documents',         productController.getDocuments);

// Barcodes, Serials & Batches
router.post('/:id/barcodes',         productController.createBarcode);
router.get('/:id/barcodes',          productController.getBarcode);
router.post('/:id/serial-numbers',   productController.createSerialNumber);
router.get('/:id/serial-numbers',    productController.getSerialNumber);
router.post('/:id/batches',          productController.createBatch);
router.get('/:id/batches',           productController.getBatches);

// Pricing
router.post('/:id/pricing',          productController.createPricing);
router.get('/:id/pricing',           productController.getPricing);
router.put('/:id/pricing',           productController.createPricing);

// Stock & History
router.get('/:id/stock',             productController.getStock);
router.get('/:id/stock-history',     productController.getStockHistory);

// Transactions
router.get('/:id/purchases',         productController.getPurchases);
router.get('/:id/sales',             productController.getSales);
router.get('/:id/returns',           productController.getReturns);

// Suppliers
router.get('/:id/suppliers',         productController.getSuppliers);

// Taxes
router.post('/:id/tax',              productController.createTax);
router.get('/:id/tax',               productController.getTax);

// Warehouse
router.post('/:id/warehouse',        productController.createWarehouse);
router.get('/:id/warehouse',         productController.getWarehouse);

// Notes
router.post('/:id/notes',            productController.createNote);
router.get('/:id/notes',             productController.getNotes);

// Analytics
router.get('/:id/analytics',         productController.getAnalytics);

// Actions
router.post('/:id/block',            productController.blockProduct);
router.post('/:id/unblock',          productController.unblockProduct);

// Timelines
router.get('/:id/history',           productController.getHistory);
router.get('/:id/timeline',          productController.getTimeline);

module.exports = router;
