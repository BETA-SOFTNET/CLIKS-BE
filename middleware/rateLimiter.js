/**
 * middleware/rateLimiter.js
 *
 * Three tiered limiters:
 *  - `authLimiter`    — strict (10 req / 15 min) for login / register
 *  - `likeLimiter`    — moderate (30 req / 1 min) for the public like endpoint
 *  - `globalLimiter`  — lenient  (300 req / 1 min) applied to the entire API
 */

const rateLimit = require('express-rate-limit');

function getClientIp(req) {
  const cfIp = req.headers && req.headers['cf-connecting-ip'];
  if (cfIp && typeof cfIp === 'string') return cfIp.trim();
  const xff = req.headers && req.headers['x-forwarded-for'];
  if (xff && typeof xff === 'string') {
    const first = xff.split(',')[0].trim();
    if (first) return first;
  }
  return req.ip || 'unknown';
}

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20,
  skipSuccessfulRequests: true,
  keyGenerator: getClientIp,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: 'TOO_MANY_REQUESTS',
      message: 'Too many failed auth attempts. Please try again in 15 minutes.'
    }
  }
});

const ssoLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 60,
  keyGenerator: getClientIp,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: 'TOO_MANY_REQUESTS',
      message: 'Too many SSO attempts. Please try again in a few minutes.'
    }
  }
});

const likeLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: 'TOO_MANY_REQUESTS',
      message: 'Too many like requests. Please slow down.'
    }
  }
});

const globalLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 2400,
  skip: (req) => {
    // Exempt background polling, presence heartbeats, and announcements
    const p = req.path || req.originalUrl || '';
    return p.includes('/heartbeat') || p.includes('/announcement') || p.includes('/notifications') || p.includes('/presence');
  },
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: 'TOO_MANY_REQUESTS',
      message: 'Rate limit exceeded. Please slow down.'
    }
  }
});

module.exports = { authLimiter, ssoLimiter, likeLimiter, globalLimiter };
