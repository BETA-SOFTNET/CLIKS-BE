const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('../db/connection');
const { sendSuccess, sendError } = require('../utils/response');
const { isS3Configured, uploadBase64FileToS3 } = require('../utils/s3Storage');
const { recordUserStorageFile, getByteLengthFromData } = require('../utils/storageUsageHelper');
const {
  ensureTrialColumns,
  parseActiveSubscriptions,
  getTrialConfig,
  hasUsedTrial,
  buildTrialSubscriptionPayload,
  enforceTrialExpiration
} = require('../utils/trialUtils');

// Helper: strip password_hash from user row
const initColumns = async () => {
  const columns = [
    'tier TEXT DEFAULT \'Free Plan\'',
    'subscription_days_remaining INTEGER DEFAULT 0',
    'active_subscriptions TEXT',
    'trial_used INTEGER DEFAULT 0',
    'trial_started_at TEXT',
    'favorite_products TEXT',
    'receive_purchase_data INTEGER DEFAULT 1',
    'business_name TEXT',
    'gstin TEXT',
    'state_registered TEXT',
    'address TEXT',
    'city TEXT',
    'pincode TEXT',
    'phone TEXT'
  ];
  for (const col of columns) {
    try {
      await db.prepare(`ALTER TABLE users ADD COLUMN ${col}`).run();
    } catch (e) {}
  }
};
initColumns();

const safeUser = (user) => {
  if (!user) return null;
  const { password_hash: _password_hash, ...safe } = user;
  safe.name = user.username; // Map database username to name expected by the frontend

  let parsedSubs = null;
  if (user.active_subscriptions) {
    try {
      parsedSubs = typeof user.active_subscriptions === 'string'
        ? JSON.parse(user.active_subscriptions)
        : user.active_subscriptions;
    } catch (e) {
      console.warn('Failed to parse active_subscriptions JSON:', e);
    }
  }

  const userCreatedAt = user.created_at || new Date().toISOString();
  const rawBusiness = parsedSubs?.business || { active: true, plan: user.tier || 'Free Plan' };
  const rawFinPro = parsedSubs?.fin_pro || (Boolean(user.finpro_plan || user.ca_plan) ? { active: true, plan: user.finpro_plan || user.ca_plan } : null);
  const rawInvestor = parsedSubs?.investor || (Boolean(user.investor_plan || user.betaclub_investor_plan) ? { active: true, plan: user.investor_plan || user.betaclub_investor_plan } : null);
  const rawPoster = parsedSubs?.poster || (Boolean(user.poster_plan || user.founder_plan) ? { active: true, plan: user.poster_plan || user.founder_plan } : null);

  const enrichSub = (sub, defaultPlan, defaultDays = 365) => {
    if (!sub) return { active: false, plan: null };
    const plan = sub.plan || defaultPlan;
    if (plan === 'Free Plan') {
      return {
        ...sub,
        active: sub.active ?? true,
        plan: 'Free Plan',
        duration_days: 0,
        startDate: sub.startDate || userCreatedAt,
        expiryDate: null,
        valid_until: null
      };
    }
    const startDate = sub.startDate || sub.updated_at || userCreatedAt;
    const isMonthly = String(plan).toLowerCase().includes('monthly');
    const isTrial = String(plan).toLowerCase().includes('trial');
    const duration = sub.duration_days || (isTrial ? (Number(user.subscription_days_remaining) || 15) : (isMonthly ? 30 : defaultDays));
    const startMs = new Date(startDate).getTime() || Date.now();
    const expiryDate = sub.expiryDate || sub.valid_until || new Date(startMs + duration * 24 * 60 * 60 * 1000).toISOString();
    return {
      ...sub,
      active: sub.active ?? true,
      plan,
      duration_days: duration,
      startDate,
      expiryDate,
      valid_until: expiryDate
    };
  };

  const businessSub = enrichSub(rawBusiness, user.tier || 'Free Plan', 365);
  safe.active_subscriptions = {
    business: businessSub,
    fin_pro: enrichSub(rawFinPro, 'Fin-Pro Solo', 365),
    investor: { active: false, plan: null },
    poster: { active: false, plan: null }
  };

  if (businessSub.plan === 'Free Plan') {
    safe.days_remaining = 0;
    safe.subscription_days_remaining = 0;
  } else if (businessSub && businessSub.expiryDate) {
    const now = Date.now();
    const expMs = new Date(businessSub.expiryDate).getTime();
    const remaining = Math.max(0, Math.ceil((expMs - now) / (1000 * 60 * 60 * 24)));
    safe.days_remaining = remaining;
    safe.subscription_days_remaining = remaining;
  } else {
    safe.days_remaining = user.subscription_days_remaining ?? 0;
  }

  safe.trial_used = hasUsedTrial(user, safe.active_subscriptions);
  safe.trial_expired = Boolean(safe.active_subscriptions?.business?.trial_expired);

  safe.business_name = user.business_name || null;
  safe.gstin = user.gstin || null;
  safe.state_registered = user.state_registered || null;
  safe.address = user.address || null;
  safe.city = user.city || null;
  safe.pincode = user.pincode || null;
  safe.phone = user.phone || null;

  if (user.settings) {
    try {
      const s = typeof user.settings === 'string' ? JSON.parse(user.settings) : user.settings;
      if (!safe.gstin) safe.gstin = s.gstinRef || s.gstin || null;
      if (!safe.business_name) safe.business_name = s.companyName || s.business_name || s.company_name || null;
      if (!safe.state_registered) safe.state_registered = s.stateRegistered || s.state_registered || null;
      if (!safe.address) safe.address = s.registeredAddress || s.address || null;
      if (!safe.city) safe.city = s.city || null;
      if (!safe.pincode) safe.pincode = s.pincode || null;
      if (!safe.phone) safe.phone = s.phone || s.mobile || null;
    } catch (e) {}
  }

  return safe;
};

// ── GET / — Return current user ───────────────────────────────────────────────
const getProfile = async (req, res) => {
  if (req.user.id === 8888 || req.user.id === 9999) {
    return sendSuccess(res, {
      id: req.user.id,
      name: req.user.id === 8888 ? 'Master Admin' : 'Santhosh Admin',
      username: req.user.id === 8888 ? 'Master Admin' : 'Santhosh Admin',
      email: req.user.id === 8888 ? 'adminlogin@cliksbusiness.com' : 'santhoshhhhhhh@bnxmail.com',
      role: 'ADMIN',
      account_type: 'business',
      business: true
    });
  }

  let user;
  if (req.user.role === 'admin' || req.user.role === 'ADMIN') {
    user = await db.prepare('SELECT * FROM platform_admins WHERE id = ?').get(req.user.id);
  } else if (req.user.role === 'sales_agent') {
    user = await db.prepare('SELECT * FROM sales_agents WHERE id = ?').get(req.user.id);
  } else if (req.user.role === 'support_agent') {
    user = await db.prepare('SELECT * FROM support_agents WHERE id = ?').get(req.user.id);
  } else {
    user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  }

  if (!user) return sendError(res, 'User not found', 404, 'NOT_FOUND');
  
  if (req.user.role === 'admin' || req.user.role === 'sales_agent' || req.user.role === 'support_agent') {
    const { password_hash: _password_hash, ...safe } = user;
    safe.role = req.user.role;
    return sendSuccess(res, safe);
  }
  
  await ensureTrialColumns();
  await enforceTrialExpiration(user);
  const finalUser = safeUser(user);
  try {
    const caVer = await db.prepare("SELECT status FROM ca_verifications WHERE user_id = ? ORDER BY id DESC LIMIT 1").get(user.id);
    if (caVer) {
      finalUser.ca_verification_status = caVer.status;
      finalUser.is_finpro_verified = caVer.status === 'VERIFIED';
      if (caVer.status === 'VERIFIED') finalUser.is_ca = 1;
    }
  } catch (e) {}

  if (req.user.is_sub_id) {
    finalUser.email = req.user.sub_email;
    finalUser.is_sub_id = true;
    finalUser.parent_email = req.user.email; // (which was set to parent_email in auth.js)
    if (req.user.permissions) {
      finalUser.permissions = req.user.permissions;
    }
  }
  
  return sendSuccess(res, finalUser);
};

// ── PATCH / — Update username, email, or avatar ───────────────────────────────
const updateProfile = async (req, res) => {
  const bodyData = { ...req.query, ...req.body };
  const { username, email, name, avatar_data, avatar_name, tier, subscription_days_remaining, active_subscriptions, favorite_products, business_name, gstin, state_registered, address, city, pincode, phone } = bodyData;
  const targetUsername = username || name;

  if (!targetUsername && !email && !avatar_data && tier === undefined && subscription_days_remaining === undefined && active_subscriptions === undefined && favorite_products === undefined && business_name === undefined && gstin === undefined && state_registered === undefined && address === undefined && city === undefined && pincode === undefined && phone === undefined) {
    return sendError(res, 'Provide at least one field to update', 400, 'BAD_REQUEST');
  }

  let table = 'users';
  let nameField = 'username';
  if (req.user.role === 'admin') {
    table = 'platform_admins';
    nameField = 'name';
  } else if (req.user.role === 'sales_agent') {
    table = 'sales_agents';
    nameField = 'name';
  } else if (req.user.role === 'support_agent') {
    table = 'support_agents';
    nameField = 'name';
  }

  const current = await db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(req.user.id);
  if (!current) return sendError(res, 'User not found', 404, 'NOT_FOUND');

  let avatar_url = null;
  if (avatar_data && avatar_name && table === 'users') {
    try {
      const s3Url = isS3Configured()
        ? await uploadBase64FileToS3({ fileData: avatar_data, fileName: avatar_name, userId: req.user.id, folder: 'avatars' }).catch(() => null)
        : null;
      if (s3Url) {
        avatar_url = s3Url;
      } else {
        const base64Data = avatar_data.replace(/^data:.*?;base64,/, '');
        const ext = path.extname(avatar_name) || '.png';
        const fileName = `avatar-${randomUUID()}${ext}`;
        const uploadDir = path.join(__dirname, '../uploads');
        if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
        const uploadPath = path.join(uploadDir, fileName);
        fs.writeFileSync(uploadPath, base64Data, 'base64');
        avatar_url = `/uploads/${fileName}`;
      }
      if (avatar_url) {
        await recordUserStorageFile({
          userId: req.user.id,
          userEmail: req.user.email,
          fileName: avatar_name,
          fileType: path.extname(avatar_name).replace('.', '') || 'png',
          fileSize: getByteLengthFromData(avatar_data),
          storagePath: avatar_url,
          moduleName: 'profile'
        });
      }
    } catch (err) {
      console.error('Avatar upload error:', err);
    }
  }

  // Check email uniqueness if changing
  if (email && email !== current.email) {
    const existing = await db.prepare(`SELECT id FROM ${table} WHERE email = ? AND id != ?`).get(email, req.user.id);
    if (existing) return sendError(res, 'Email is already in use by another account', 409, 'CONFLICT');
  }

  const updates = [];
  const params = [];

  if (targetUsername !== undefined) { updates.push(`${nameField} = ?`); params.push(targetUsername); }
  if (email !== undefined)    { updates.push('email = ?');    params.push(email); }
  if (avatar_url)             { updates.push('avatar_url = ?'); params.push(avatar_url); }

  if (table === 'users') {
    if (tier !== undefined) { updates.push('tier = ?'); params.push(tier); }
    if (subscription_days_remaining !== undefined) { updates.push('subscription_days_remaining = ?'); params.push(subscription_days_remaining); }
    if (active_subscriptions !== undefined) {
      const activeSubsStr = typeof active_subscriptions === 'object' ? JSON.stringify(active_subscriptions) : active_subscriptions;
      updates.push('active_subscriptions = ?');
      params.push(activeSubsStr);
    }
    if (favorite_products !== undefined) { updates.push('favorite_products = ?'); params.push(favorite_products); }
    if (business_name !== undefined && business_name !== null) { updates.push('business_name = ?'); params.push(business_name); }
    if (gstin !== undefined && gstin !== null) { updates.push('gstin = ?'); params.push(gstin); }
    if (state_registered !== undefined && state_registered !== null) { updates.push('state_registered = ?'); params.push(state_registered); }
    if (address !== undefined && address !== null) { updates.push('address = ?'); params.push(address); }
    if (city !== undefined && city !== null) { updates.push('city = ?'); params.push(city); }
    if (pincode !== undefined && pincode !== null) { updates.push('pincode = ?'); params.push(pincode); }
    if (phone !== undefined && phone !== null) { updates.push('phone = ?'); params.push(phone); }
    updates.push('updated_at = ?');
    params.push(new Date().toISOString());
  }
  params.push(req.user.id);

  await db.prepare(`UPDATE ${table} SET ${updates.join(', ')} WHERE id = ?`).run(...params);

  const updated = await db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(req.user.id);
  
  if (table === 'users') {
    return sendSuccess(res, safeUser(updated), 'Profile updated');
  } else {
    const { password_hash: _password_hash, ...safe } = updated;
    safe.role = req.user.role;
    return sendSuccess(res, safe, 'Profile updated');
  }
};

// ── PATCH /change-password ────────────────────────────────────────────────────
const changePassword = async (req, res) => {
  const { currentPassword, newPassword } = req.body;

  if (!currentPassword || !newPassword) {
    return sendError(res, 'currentPassword and newPassword are required', 400, 'BAD_REQUEST');
  }

  let table = 'users';
  if (req.user.role === 'admin') {
    table = 'platform_admins';
  } else if (req.user.role === 'sales_agent') {
    table = 'sales_agents';
  }

  const user = await db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(req.user.id);
  if (!user) return sendError(res, 'User not found', 404, 'NOT_FOUND');

  const valid = bcrypt.compareSync(currentPassword, user.password_hash);
  if (!valid) return sendError(res, 'Current password is incorrect', 401, 'UNAUTHORIZED');

  const newHash = bcrypt.hashSync(newPassword, 10);
  if (table === 'users') {
    db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .run(newHash, new Date().toISOString(), req.user.id);
  } else {
    db.prepare(`UPDATE ${table} SET password_hash = ? WHERE id = ?`)
      .run(newHash, req.user.id);
  }

  return sendSuccess(res, { message: 'Password updated' }, 'Password updated');
};

// ── POST /start-trial — Activate admin-configured trial period ─────────────────
const startTrial = async (req, res) => {
  if (!req.user || !req.user.id) {
    return sendError(res, 'Unauthorized', 401, 'UNAUTHORIZED');
  }

  await ensureTrialColumns();
  const { defaultTrialDays, trialEnabled } = await getTrialConfig();
  if (!trialEnabled) {
    return sendError(res, 'Trial period is currently disabled by administrator.', 403, 'FORBIDDEN');
  }

  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!user) return sendError(res, 'User not found', 404, 'NOT_FOUND');

  await enforceTrialExpiration(user);
  const existingSubs = parseActiveSubscriptions(user.active_subscriptions);

  if (hasUsedTrial(user, existingSubs)) {
    return sendError(res, 'Trial period has already been used for this account.', 400, 'TRIAL_ALREADY_USED');
  }

  if (user.tier && user.tier !== 'Free Plan') {
    return sendError(res, `An active plan (${user.tier}) is already enabled on this account.`, 400, 'PLAN_ACTIVE');
  }

  const nowIso = new Date().toISOString();
  const isPrimaryOwner = req.user?.is_primary !== false && req.user?.isPrimary !== false;
  const effectiveTrialDays = isPrimaryOwner ? defaultTrialDays : 4;
  const trialPayload = buildTrialSubscriptionPayload(effectiveTrialDays, existingSubs, nowIso);

  await db.prepare(
    'UPDATE users SET tier = ?, subscription_days_remaining = ?, active_subscriptions = ?, trial_used = 1, trial_started_at = ?, updated_at = ? WHERE id = ?'
  ).run(trialPayload.tier, trialPayload.daysRemaining, trialPayload.activeSubscriptionsJson, nowIso, nowIso, user.id);

  const updated = await db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  return sendSuccess(res, safeUser(updated), `Activated ${effectiveTrialDays}-day Trial Period with all features unlocked.`);
};

// ── GET /subscription/:email ──────────────────────────────────────────────────
const getSubscriptionDetails = async (req, res) => {
  const email = req.params.email;
  
  if (!email) {
    return sendError(res, 'Email parameter is required', 400, 'BAD_REQUEST');
  }

  await ensureTrialColumns();
  const user = await db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user) return sendError(res, 'User not found', 404, 'NOT_FOUND');

  await enforceTrialExpiration(user);
  const safe = safeUser(user);
  const businessSub = safe.active_subscriptions?.business;

  const subscriptionDetails = {
    email: user.email,
    plan_name: safe.tier || 'Free Plan',
    when_subscribed: businessSub?.startDate || user.created_at,
    next_due_date: businessSub?.expiryDate || null,
    subscription_days_remaining: safe.subscription_days_remaining ?? 0,
    trial_used: Boolean(safe.trial_used),
    trial_expired: Boolean(safe.trial_expired)
  };

  return sendSuccess(res, subscriptionDetails);
};

// ── POST /subscription/preview-switch ────────────────────────────────────────
const previewSubscriptionSwitch = async (req, res) => {
  const { computeProratedUpgrade } = require('../utils/subscriptionProration');
  const { category = 'business', newPlanName, newPlanPrice, addonsSubtotal = 0, billingCycle = 'yearly' } = req.body || {};
  if (!newPlanName) {
    return sendError(res, 'newPlanName is required', 400, 'BAD_REQUEST');
  }

  const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!user) return sendError(res, 'User not found', 404, 'NOT_FOUND');

  const safe = safeUser(user);
  const currentSub = safe.active_subscriptions?.[category] || null;
  const preview = computeProratedUpgrade({
    currentSub,
    currentTierName: category === 'business' ? safe.tier : (currentSub?.plan || ''),
    newPlanName,
    newPlanPriceExclGst: newPlanPrice,
    addonsAnnualExclGst: Number(addonsSubtotal) || 0,
    billingCycle
  });

  return sendSuccess(res, preview, 'Subscription proration preview calculated');
};

module.exports = { getProfile, updateProfile, changePassword, getSubscriptionDetails, startTrial, previewSubscriptionSwitch };
