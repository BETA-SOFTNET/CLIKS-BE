const express = require('express');
const router = express.Router();
const db = require('../db/connection');
const branchController = require('../controllers/branchController');
const { sendError } = require('../utils/response');

async function resolveUserByEmail(req, res, next) {
    try {
        const rawEmail = req.body?.email || req.query?.email;
        const email = rawEmail ? String(rawEmail).trim().toLowerCase() : '';
        if (!email) {
            return sendError(res, 'User email is required', 400);
        }
        const user = await db.prepare('SELECT * FROM users WHERE LOWER(email) = ?').get(email);
        if (!user) {
            return sendError(res, `No user found for email: ${email}`, 404);
        }
        req.user = user;
        return next();
    } catch (err) {
        console.error('[PublicBranches] resolveUserByEmail error:', err);
        return sendError(res, 'Failed to resolve user by email', 500);
    }
}

router.use(resolveUserByEmail);

router.get('/', branchController.getBranches);
router.get('/:id', branchController.getBranchById);
router.post('/', branchController.createBranch);
router.put('/:id', branchController.updateBranch);
router.delete('/:id', branchController.deleteBranch);

module.exports = router;
