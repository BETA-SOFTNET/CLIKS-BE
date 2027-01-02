const express = require('express');
const router = express.Router();
const customerController = require('../controllers/customerController');
const customerCrmController = require('../controllers/customerCrmController');
const { authenticateToken } = require('../middleware/auth');

router.get('/', authenticateToken, customerController.getCustomers);
router.get('/lookup', authenticateToken, customerController.lookupCustomerByEmail);
router.get('/export', authenticateToken, customerController.exportCustomers);
router.post('/import', authenticateToken, customerController.importCustomers);
router.post('/b2b-respond', authenticateToken, customerController.respondB2BConnection);
router.get('/:id/ledger', authenticateToken, customerCrmController.getLedger);
router.get('/:id/gdpr-export', authenticateToken, customerController.gdprExportCustomer);
router.post('/:id/gdpr-erase', authenticateToken, customerController.gdprEraseCustomer);
router.get('/:id', authenticateToken, customerController.getCustomerById);
router.post('/', authenticateToken, customerController.createCustomer);
router.put('/:id', authenticateToken, customerController.updateCustomer);
router.patch('/:id', authenticateToken, customerController.updateCustomer);
router.delete('/:id', authenticateToken, customerController.deleteCustomer);

module.exports = router;
