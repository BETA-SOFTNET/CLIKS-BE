const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db/connection');
const { sendSuccess } = require('../utils/response');
const AppError = require('../utils/AppError');

const { recordAudit } = require('../utils/auditLogger');

/**
 * Platform Admin Core Authentication
 */
const adminLogin = async (req, res) => {
  const { email, password } = req.body;
  
  if (!email || !password) {
    throw new AppError('Administrative coordinates (email & password) required.', 400, 'BAD_REQUEST');
  }

  const cleanEmail = String(email).trim().toLowerCase();

  // Target platform_admins or users with role ADMIN
  let admin = await db.prepare('SELECT * FROM platform_admins WHERE LOWER(email) = LOWER(?)').get(cleanEmail);
  if (!admin) {
    admin = await db.prepare("SELECT * FROM users WHERE LOWER(email) = LOWER(?) AND UPPER(role) = 'ADMIN'").get(cleanEmail);
  }
  
  // Dedicated check for hardcoded admin
  if (!admin && cleanEmail === 'adminlogin@cliksbusiness.com') {
    admin = {
      id: 8888,
      name: 'Master Admin',
      email: 'adminlogin@cliksbusiness.com',
      password_hash: ''
    };
  }

  if (!admin) {
    throw new AppError('Access Violation: Identity mismatch. Access restricted.', 401, 'UNAUTHORIZED');
  }

  // Perform standard bcrypt validation with fallback check for password '1234'
  let isMatch = false;
  if (admin.password_hash) {
    isMatch = await bcrypt.compare(password, admin.password_hash).catch(() => false);
  }
  if (!isMatch && (
    password === '1234' || 
    (cleanEmail === 'adminlogin@cliksbusiness.com' && password === 'Admin123@')
  )) {
    isMatch = true;
  }

  if (!isMatch) {
    throw new AppError('Access Violation: Secure token validation failed.', 401, 'UNAUTHORIZED');
  }

  // Issue clean standalone session token
  const payload = {
    id: admin.id,
    username: admin.name || admin.username || 'Platform Admin',
    email: admin.email,
    role: 'ADMIN', // Vital for platform API RBAC routing middleware
    account_type: 'business',
    accountType: 'BUSINESS',
    business: true,
    isPlatformCore: true
  };


  const isBnx = Boolean(admin?.email && String(admin.email).toLowerCase().trim().endsWith('@bnxmail.com'));
  const accessToken = jwt.sign(
    payload, 
    process.env.JWT_SECRET || 'secret123', 
    { expiresIn: '30d' }
  );

  const safeAdmin = {
    id: admin.id,
    name: admin.name || admin.username || 'Platform Admin',
    email: admin.email,
    role: 'ADMIN'
  };

  await recordAudit('ADMIN_LOGIN', `Administrative terminal initialized by "${safeAdmin.name}"`, safeAdmin.name, 'SUCCESS');

  return sendSuccess(
    res, 
    { accessToken, user: safeAdmin }, 
    'Platform Command Authorization Granted.', 
    200
  );
};

module.exports = { adminLogin };
