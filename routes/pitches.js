const express = require('express');
const router = express.Router();
const { auth, optionalAuth } = require('../middleware/auth');
const pitchController = require('../controllers/pitchController');

// Allow public browsing of approved marketplace pitches; studio & submissions require auth
router.get('/', optionalAuth, pitchController.getPitches);
router.get('/marketplace', optionalAuth, pitchController.getPitches);
router.get('/my-studio', auth, pitchController.getMyStudioPitches);
router.get('/quota-status', optionalAuth, (req, res) => {
    res.json({ success: true, remaining: 999, total: 1000 });
});

// Pitch submissions and verification
router.post('/', auth, pitchController.createPitch);
router.post('/:id/verify', optionalAuth, pitchController.verifyPitch);
router.put('/:id/review', optionalAuth, pitchController.reviewPitch);
router.patch('/:id/status', optionalAuth, pitchController.reviewPitch);

module.exports = router;
