const express = require('express');
const cors = require('cors');
// const helmet = require('helmet');
const swaggerUi = require('swagger-ui-express');
const YAML = require('yamljs');
const path = require('path');
const fs = require('fs');

const { auth } = require('./middleware/auth');
const errorHandler = require('./middleware/errorHandler');
const { globalLimiter } = require('./middleware/rateLimiter');
const apiVersion = require('./middleware/apiVersion');
const requestLogger = require('./middleware/requestLogger');
const { initSentry } = require('./utils/sentry');
const { checkSystemMaintenance } = require('./middleware/maintenance');

// ── Initialise Sentry FIRST (before any other middleware) ───────────────────────
// No-ops silently when SENTRY_DSN is not set (dev/test safe)
initSentry();

// Initialize Express App
const app = express();
app.set('trust proxy', 1);

// Load OpenAPI Documentation
const swaggerDocument = YAML.load(path.join(__dirname, 'openapi.yaml'));

// ── Security, Optimization & Logging ───────────────────────────────────────────
const compression = require('compression');

/*
app.use(helmet({
  crossOriginResourcePolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: false,
}));
*/
// ── CORS Configuration ──────────────────────────────────────────────────────
const allowedOrigins = [
  'https://cliksbusiness.com',
  'https://www.cliksbusiness.com',
  'https://test.cliksbusiness.com',
  'https://api-test.cliksbusiness.com',
  'https://test-cliks.beta-softnet.com',
  'https://cliks.beta-softnet.com',
  'https://accounts.beta-softnet.com',
  'https://cliksbusiness.com/',
  'https://www.cliksbusiness.com/',
  'https://cliksbusiness.com',
  'https://www.cliksbusiness.com',
  'https://cliks.beta-softnet.com',
  'http://localhost:3000',
  'http://localhost:5173',
  'http://localhost:5174',
  'http://localhost:8000',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5173',
  'https://1qjzhcsfbpwndetugbkwufvf.151.185.41.212.sslip.io/',
  'https://1qjzhcsfbpwndetugbkwufvf.151.185.41.212.sslip.io',
  'https://07b0lcf6hdobzm2tucd31oh8.151.185.41.212.sslip.io/',
  'https://07b0lcf6hdobzm2tucd31oh8.151.185.41.212.sslip.io',
  'https://test.cliksbusiness.com',
  'https://test.cliksbusiness.com/',
  'https://cliks.in',
  'https://www.cliks.in'
];

const corsOptions = {
  origin: function (origin, callback) {
    // Allow requests with no origin (like mobile apps, curl, postman)
    if (!origin) return callback(null, true);
    if (
      allowedOrigins.indexOf(origin) !== -1 ||
      origin.endsWith('.cliksbusiness.com') ||
      origin.endsWith('.beta-softnet.com')
    ) {
      return callback(null, true);
    } else {
      return callback(new Error('Blocked by CORS for origin: ' + origin));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Requested-With',
    'Accept',
    'X-API-Version',
    'X-Request-Id',
    'Cache-Control',
    'Pragma',
    'sentry-trace',
    'baggage',
    'x-branch-id',
    'X-Branch-Id',
    'x-branch',
    'X-Branch',
    'branch-id',
    'Branch-Id',
    'x-bnx-token',
    'X-Bnx-Token'
  ],
  exposedHeaders: ['Content-Length', 'Content-Range', 'X-API-Version', 'Authorization', 'x-branch-id', 'X-Branch-Id']
};

app.use(cors(corsOptions));
// Explicit OPTIONS preflight handling across all routes
app.options('*', cors(corsOptions));

// ── Structured Request Logger + Request ID ──────────────────────────────────────
// Replaces morgan. Adds: X-Request-Id header, structured JSON logs,
// slow endpoint warnings (> SLOW_THRESHOLD_MS env var, default 500ms).
app.use(requestLogger);

// ── Sanitize Inputs ──────────────────────────────────────────────────────────
const sanitizer = require('./middleware/sanitizer');
app.use(sanitizer);

// ── Body Parsing ──────────────────────────────────────────────────────────────
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ extended: true, limit: '100mb' }));
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), { fallthrough: false }));
app.use('/api/v1/uploads', express.static(path.join(__dirname, 'uploads'), { fallthrough: false }));
app.use('/api/uploads', express.static(path.join(__dirname, 'uploads'), { fallthrough: false }));

// ── Central Storage & CDN Static File Serving ─────────────────────────────────
const storageRoot = process.env.STORAGE_ROOT || path.join(__dirname, 'storage_root');
if (!fs.existsSync(storageRoot)) {
  try { fs.mkdirSync(storageRoot, { recursive: true }); } catch (e) {}
}
const cdnStaticOptions = {
  fallthrough: false,
  setHeaders: (res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  }
};
app.use('/cdn', express.static(storageRoot, cdnStaticOptions));
app.use('/api/v1/cdn', express.static(storageRoot, cdnStaticOptions));
app.use('/storage_root', express.static(storageRoot, cdnStaticOptions));

// ── API Documentation (Swagger) ────────────────────────────────────────────────
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));

// ── Prefix Normalizer ─────────────────────────────────────────────────────────
// If Nginx reverse proxy strips /api (e.g. proxy_pass http://localhost:3000/),
// incoming requests like /v1/branches or /v1/auth/sso are restored to /api/v1/...
app.use((req, res, next) => {
  if (req.url.startsWith('/v1/') || req.url === '/v1' || req.url.startsWith('/v2/') || req.url === '/v2') {
    req.url = '/api' + req.url;
  }
  next();
});

// ── Global Rate Limiter ───────────────────────────────────────────────────────
app.use('/api/', globalLimiter);

// ── API Versioning Middleware ─────────────────────────────────────────────────
// Detects version from URL (/api/v1/, /api/v2/) or X-API-Version header.
// Stamps every response with X-API-Version header.
// Adds X-API-Deprecated + X-API-Sunset headers for sunset versions.
app.use('/api/', apiVersion());

// ── Infrastructure Integrity & Maintenance Gating ─────────────────────────────
app.use('/api/', checkSystemMaintenance);

// ── Versioned Routers (v1 / v2) ──────────────────────────────────────────────
// routes/v1/index.js  → thin delegation layer over the existing flat routes
// routes/v2/index.js  → scaffold — returns 501 until routes are progressively migrated
app.use('/api/v1', require('./routes/v1'));
app.use('/api/v2', require('./routes/v2'));

// ── Health Check (kept for backward compat — also served by routes/v1) ────────
app.get('/api/v1/health', (req, res) =>
  res.json({ success: true, data: { status: 'ok', timestamp: new Date().toISOString() } })
);

app.get(['/test', '/api/test', '/api/v1/test', '/ping', '/api/v1/accounting/test', '/accounting/test'], (req, res) =>
  res.json({ success: true, message: 'successfully working', timestamp: new Date().toISOString() })
);

app.get(['/cicd-check', '/api/cicd-check'], (req, res) =>
  res.json({
    success: true,
    message: 'CI/CD deployment is working',
    data: {
      status: 'ok',
      service: 'CLIKS-BE',
      environment: process.env.NODE_ENV || 'development',
      commit: process.env.COOLIFY_COMMIT_SHA || process.env.GIT_COMMIT || process.env.COMMIT_SHA || null,
      uptime_seconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString()
    }
  })
);


// ── Auth (no middleware) ──────────────────────────────────────────────────────
app.use(['/api/v1/auth', '/auth'], require('./routes/auth'));
app.use(['/api/v1/admin/auth', '/admin/auth'], require('./routes/adminAuth'));
app.get(['/api/users/me', '/api/v1/users/me', '/users/me'], auth, require('./controllers/authController').getMe);
app.get('/api/v1/region-config', (req, res) => {
  const { detectCountryFromRequest } = require('./utils/geoRegion');
  const { getRegionRules } = require('./config/regionRules');
  const geo = detectCountryFromRequest(req);
  const rules = getRegionRules(req.query?.country || geo.country || geo.region);
  return res.json({ success: true, data: { detected: geo, rules } });
});


// ── Public Feed (selective auth inside route file) ────────────────────────────
app.use('/api/v1/public', require('./routes/public'));
app.use('/api/v1/meetups', require('./routes/meetups'));
app.use('/api/v1/pitches', require('./routes/pitches'));
app.use('/api/v1/betaclub', require('./routes/betaclub'));
app.use('/api/v1/mail', require('./routes/mail'));
app.use('/api/v1/marketing', require('./routes/marketing'));

// ── Protected Routes ──────────────────────────────────────────────────────────

// Admin
app.use('/api/v1/admin',            require('./routes/admin'));

// Platform Direct Marketing Reps
app.use('/api/v1/sales-agent',      require('./routes/salesAgent'));

// Customer Support Representatives & User Ticketing
app.use('/api/v1/support-agent',    require('./routes/supportAgent'));
app.use('/api/v1/support/tickets',  require('./routes/userSupport'));

// Profile
app.use('/api/v1/profile',          auth, require('./routes/profile'));

// Settings (persistent user preferences)
app.use('/api/v1/settings',         auth, require('./routes/settings'));
app.use(['/api/v1/loyalty', '/api/v1/loyalty-program'], auth, require('./routes/loyalty'));

// Storage allocation & usage (modular routes with granular auth)
app.use('/api/v1/storage',          require('./routes/storage'));


// Home / Summary
app.use('/api/v1/home',             auth, require('./routes/home'));
app.use('/api/v1/finance-plus',     auth, require('./routes/financePlus'));

// Core Finance
app.use('/api/v1/accounts',         auth, require('./routes/accounts'));
app.use('/api/v1/transactions',     auth, require('./routes/transactions'));
app.use('/api/v1/income',           auth, require('./routes/income'));
app.use('/api/v1/expenses',         auth, require('./routes/expenses'));
app.use('/api/v1/budgets',          auth, require('./routes/budgets'));
app.use('/api/v1/savings',          auth, require('./routes/savings'));
app.use('/api/v1/investments',      auth, require('./routes/investments'));
app.use('/api/v1/debts',            auth, require('./routes/debts'));
app.use('/api/v1/planned-payments', auth, require('./routes/plannedPayments'));
app.use('/api/v1/goal-wallets',    auth, require('./routes/goalWallet'));

// Books Module — Stock
app.use('/api/v1/stock',            auth, require('./routes/stock'));

// Financial Plans
// IMPORTANT: static segments (/calendar) and nested param routes BEFORE the parent (/financial-plans)
app.use('/api/v1/financial-plans/calendar',                auth, require('./routes/financialCalendar'));
app.use('/api/v1/financial-plans/:planId/budgets',         auth, require('./routes/planBudget'));
app.use('/api/v1/financial-plans/:planId/income',          auth, require('./routes/planIncome'));
app.use('/api/v1/financial-plans/:planId/expenses',        auth, require('./routes/planExpense'));
app.use('/api/v1/financial-plans/:planId/goals',           auth, require('./routes/planGoals'));
app.use('/api/v1/financial-plans/:planId/reminders',       auth, require('./routes/planReminders'));
app.use('/api/v1/financial-plans/:planId/analysis',        auth, require('./routes/planAnalysis'));
app.use('/api/v1/financial-plans',                         auth, require('./routes/financialPlan'));

// People — nested routes BEFORE parent
app.use('/api/v1/people/:personId/transactions',  auth, require('./routes/peopleTransactions'));
app.use('/api/v1/people/:personId/reminders',     auth, require('./routes/peopleReminders'));
app.use('/api/v1/people/:personId/records',       auth, require('./routes/peopleRecords'));
app.use('/api/v1/people',                         auth, require('./routes/people'));

// Contacts, Segregation, Split Expenses
app.use('/api/v1/contacts',         auth, require('./routes/contacts'));
app.use('/api/v1/segregation',      auth, require('./routes/segregation'));
app.use('/api/v1/split-expenses',   auth, require('./routes/splitExpense'));
app.get('/api/v1/business/subscription/:email', require('./controllers/profileController').getSubscriptionDetails);
app.use('/api/v1/business',         auth, require('./routes/business'));
app.use('/api/v1/inventory',        auth, require('./routes/inventory'));
app.use(['/api/v1/billing', '/api/v1/invoices'], auth, require('./routes/billing'));
app.use('/api/v1/pos',              auth, require('./routes/pos'));

app.use(['/api/v1/sales/customers', '/api/sales/customers', '/api/v1/crm', '/api/v1/customers'], auth, require('./routes/customers'));
app.use('/api/v1/customer',         auth, require('./routes/customerPurchases'));
app.use('/api/v1/orders',           auth, require('./routes/orders'));
app.use('/api/v1/returns',          auth, require('./routes/returns'));
app.use('/api/v1/purchases',        auth, require('./routes/purchases'));
app.use('/api/v1/suppliers',        auth, require('./routes/suppliers'));
app.use('/api/v1/products',         auth, require('./routes/products'));
app.use('/api/v1/hsn',              auth, require('./routes/hsn'));
app.use('/api/hsn',                 auth, require('./routes/hsn'));
app.use('/api/v1/compliance',       auth, require('./routes/compliance'));
app.use('/api/v1/staffing',         auth, require('./routes/staffing'));
app.use('/api/v1/staff',            auth, require('./routes/staff'));
app.use(['/api/hr/reimbursements', '/api/v1/hr/reimbursements', '/hr/reimbursements', '/api/v1/reimbursements', '/api/reimbursements', '/reimbursements'], auth, require('./routes/reimbursements'));
app.use('/api/v1/business-plans',   auth, require('./routes/businessFinancialPlan'));
app.use('/api/v1/business-segregation', auth, require('./routes/businessSegregation'));
app.use('/api/v1/business-compare',     auth, require('./routes/businessCompare'));

// New Business/ERP Modules
app.use('/api/v1/manufacturing', auth, require('./routes/manufacturing'));
app.use('/api/v1/bom',           auth, require('./routes/bom'));
app.use('/api/v1/payroll',       auth, require('./routes/payroll'));
app.use('/api/v1/accounting',    auth, require('./routes/accounting'));

app.use('/api/v1/attendance',    auth, require('./routes/attendance'));
app.use('/api/v1/employees',     auth, require('./routes/employees'));
app.use('/api/v1/payments',      auth, require('./routes/payments'));
app.use('/api/v1/business-wallet', auth, require('./routes/businessWallet'));
app.use('/api/v1/warehouses',    auth, require('./routes/warehouses'));
app.use('/api/v1/public/branches', require('./routes/publicBranches'));
app.use('/api/v1/branches',      auth, require('./routes/branches'));
app.use('/api/v1/returns',       auth, require('./routes/returns'));
app.use('/api/v1/suppliers',     auth, require('./routes/suppliers'));
app.use('/api/v1/reports',       auth, require('./routes/reports'));
app.use('/api/v1/expenses',      auth, require('./routes/expenses'));
app.use('/api/v1/search',        auth, require('./routes/search'));
app.use('/api/v1/calculator',    auth, require('./routes/calculator'));
app.use('/api/v1/currency',      auth, require('./routes/currency'));
app.use('/api/v1/ca',            auth, require('./routes/ca'));
app.use('/api/v1/finpro',        auth, require('./routes/finpro'));
app.use('/api/v1/tax-audit',     (req, res, next) => {
    if (req.headers.authorization) return auth(req, res, next);
    next();
}, require('./routes/taxAudit'));
app.use('/api/v1/gst',           auth, require('./routes/gst'));
app.use('/api/v1/tasks',         auth, require('./routes/tasks'));
app.use('/api/v1/notifications', auth, require('./routes/notifications'));
app.use('/api/v1/presence', (req, res, next) => {
    if (req.path === '/logout') {
        const { optionalAuth } = require('./middleware/auth');
        return optionalAuth(req, res, next);
    }
    return auth(req, res, next);
}, require('./routes/presence'));
app.use('/api/v1/gst-credentials', auth, require('./routes/gstCredentials'));
app.use('/api/v1/vendors',          auth, require('./routes/vendors'));
app.use('/api/v1/bank-accounts',    auth, require('./routes/bankAccounts'));
app.use('/api/v1/audit-logs',       auth, require('./routes/auditLogs'));
app.use(['/api/v1/referrals', '/referrals', '/api/referrals'], require('./routes/referrals'));
app.use('/api/v1/documents',        auth, require('./routes/documents'));


// ── 404 Handler ───────────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.path} not found` }
  });
});

// ── Global Error Handler (must be last) ───────────────────────────────────────
app.use(errorHandler);

module.exports = app;
