const express = require('express');
const router = express.Router();
const { optionalAuth, auth } = require('../middleware/auth');
const pitchController = require('../controllers/pitchController');

// Allow fetching and listing approved venture pitches; creating requires auth
router.get('/', optionalAuth, pitchController.getPitches);
router.get('/pitches', optionalAuth, pitchController.getPitches);
router.post('/', auth, pitchController.createPitch);
router.post('/pitches', auth, pitchController.createPitch);
router.post('/:id/verify', auth, pitchController.verifyPitch);

module.exports = router;
