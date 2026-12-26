const express = require('express');
const router = express.Router();
const { getProfile, updateProfile, changePassword, getSubscriptionDetails, startTrial, previewSubscriptionSwitch } = require('../controllers/profileController');

// GET    /profile/subscription/:email - Get subscription details
router.get('/subscription/:email', getSubscriptionDetails);

// POST   /profile/subscription/preview-switch - Day-exact proration preview for plan upgrade
router.post('/subscription/preview-switch', previewSubscriptionSwitch);

// POST   /profile/start-trial        - Activate admin-configured trial period for eligible account
router.post('/start-trial', startTrial);

// GET    /profile                    — Get the currently authenticated user's profile
router.get('/', getProfile);

// PATCH / PUT / POST / GET /profile — Update username or email
router.patch('/', updateProfile);
router.put('/', updateProfile);
router.post('/', updateProfile);
router.get('/update', updateProfile);

// PATCH  /profile/change-password    — Change the user's password (requires current password)
router.patch('/change-password', changePassword);

module.exports = router;
