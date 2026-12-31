const express = require('express');
const router = express.Router();
const { authLimiter, ssoLimiter } = require('../middleware/rateLimiter');
const asyncHandler = require('../utils/asyncHandler');
const { ssoLogin, register, login, refresh, logout, logoutAll, heartbeat, regionLookup, detectRegion } = require('../controllers/authController');

// POST /auth/register — User registration with referral attribution
router.post('/register', authLimiter, asyncHandler(register));

// POST /auth/login — User login with email/password
router.post('/login', authLimiter, asyncHandler(login));

// GET & POST /auth/sso — SSO Login using BNX Token
router.get('/sso', ssoLimiter, asyncHandler(ssoLogin));
router.post('/sso', ssoLimiter, asyncHandler(ssoLogin));
router.get('/sso-login', ssoLimiter, asyncHandler(ssoLogin));
router.post('/sso-login', ssoLimiter, asyncHandler(ssoLogin));
router.get('/region-lookup', ssoLimiter, asyncHandler(regionLookup));
router.get('/detect-region', ssoLimiter, asyncHandler(detectRegion));

// POST /auth/refresh       — Refresh access token using a refresh token
router.post('/refresh', ssoLimiter, asyncHandler(refresh));

// POST /auth/logout        — Logout (revoke current refresh token)
router.post('/logout', asyncHandler(logout));

// POST /auth/logout-all    — Logout from all devices (revoke all tokens)
router.post('/logout-all', asyncHandler(logoutAll));

// GET / POST /auth/heartbeat      — Update user presence status
const { auth } = require('../middleware/auth');
router.get('/heartbeat', auth, asyncHandler(heartbeat));
router.post('/heartbeat', auth, asyncHandler(heartbeat));

// GET /auth/me & /auth/users/me — Return current user details
const { getMe } = require('../controllers/authController');
router.get('/me', auth, asyncHandler(getMe));
router.get('/users/me', auth, asyncHandler(getMe));

module.exports = router;
