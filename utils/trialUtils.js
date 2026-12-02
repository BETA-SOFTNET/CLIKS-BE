const db = require('../db/connection');

let trialColumnsInitialized = false;

const ensureTrialColumns = async () => {
  if (trialColumnsInitialized) return;
  const cols = [
    'trial_used INTEGER DEFAULT 0',
    'trial_started_at TEXT'
  ];
  for (const col of cols) {
    try {
      await db.prepare(`ALTER TABLE users ADD COLUMN ${col}`).run();
    } catch (e) {
      // Column likely already exists
    }
  }
  trialColumnsInitialized = true;
};

const parseActiveSubscriptions = (raw) => {
  if (!raw) return {};
  if (typeof raw === 'object') return { ...raw };
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    return {};
  }
};

const isTrialTier = (planName) => {
  return Boolean(planName && String(planName).toLowerCase().includes('trial'));
};

/**
 * Fetches admin-configured trial period settings from platform_config.
 */
const getTrialConfig = async () => {
  let defaultTrialDays = 15;
  let trialEnabled = true;

  try {
    const rows = await db.prepare(
      "SELECT key, value FROM platform_config WHERE key IN ('default_trial_days', 'trial_enabled')"
    ).all();

    for (const row of rows || []) {
      if (row.key === 'default_trial_days' && row.value !== undefined && row.value !== null) {
        const parsed = parseInt(row.value, 10);
        if (!Number.isNaN(parsed)) {
          defaultTrialDays = Math.min(365, Math.max(1, parsed));
        }
      }
      if (row.key === 'trial_enabled' && row.value !== undefined && row.value !== null) {
        const val = String(row.value).trim().toLowerCase();
        trialEnabled = val !== 'false' && val !== '0';
      }
    }
  } catch (err) {
    console.warn('[TrialConfig] Could not read platform_config:', err.message);
  }

  return { defaultTrialDays, trialEnabled };
};

const hasUsedTrial = (user, parsedSubs = null) => {
  if (!user) return false;
  const subs = parsedSubs || parseActiveSubscriptions(user.active_subscriptions);
  return Boolean(
    user.trial_used === 1 ||
    user.trial_used === true ||
    user.trial_started_at ||
    subs?.business?.trial_used ||
    subs?.business?.trial_expired ||
    isTrialTier(subs?.business?.plan) ||
    isTrialTier(user.tier)
  );
};

const buildTrialSubscriptionPayload = (days, existingSubs = {}, nowIso = new Date().toISOString()) => {
  const safeDays = Math.min(365, Math.max(1, parseInt(days, 10) || 15));
  const startMs = new Date(nowIso).getTime() || Date.now();
  const expiryDate = new Date(startMs + safeDays * 24 * 60 * 60 * 1000).toISOString();

  const subsObj = {
    fin_pro: { active: false, plan: null },
    investor: { active: false, plan: null },
    poster: { active: false, plan: null },
    ...(existingSubs || {}),
    business: {
      active: true,
      plan: 'Trial Plan',
      startDate: nowIso,
      duration_days: safeDays,
      expiryDate,
      valid_until: expiryDate,
      trial_used: true,
      trial_expired: false,
      updated_at: nowIso
    }
  };

  return {
    tier: 'Trial Plan',
    daysRemaining: safeDays,
    expiryDate,
    activeSubscriptionsObj: subsObj,
    activeSubscriptionsJson: JSON.stringify(subsObj)
  };
};

/**
 * Checks whether a user currently on Trial Plan has expired and persists
 * automatic downgrade to Free Plan when expired.
 */
const enforceTrialExpiration = async (user) => {
  if (!user) return { downgraded: false, user: null, subs: {} };

  const subs = parseActiveSubscriptions(user.active_subscriptions);
  const currentPlan = subs?.business?.plan || user.tier;

  if (!isTrialTier(currentPlan) && !isTrialTier(user.tier)) {
    return { downgraded: false, user, subs };
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const businessSub = subs.business || {};

  let expMs = null;
  const rawExp = businessSub.expiryDate || businessSub.valid_until;
  if (rawExp) {
    const parsedExp = new Date(rawExp).getTime();
    if (!Number.isNaN(parsedExp)) expMs = parsedExp;
  }

  if (expMs === null) {
    const startMs = new Date(businessSub.startDate || user.trial_started_at || user.created_at || nowIso).getTime();
    const durationDays = Number(businessSub.duration_days ?? user.subscription_days_remaining ?? 15);
    expMs = startMs + Math.max(0, durationDays) * 24 * 60 * 60 * 1000;
  }

  const remainingMs = expMs - nowMs;

  if (remainingMs <= 0) {
    const updatedSubs = {
      ...subs,
      business: {
        ...businessSub,
        active: true,
        plan: 'Free Plan',
        duration_days: 0,
        expiryDate: null,
        valid_until: null,
        trial_used: true,
        trial_expired: true,
        expiredAt: new Date(expMs).toISOString(),
        updated_at: nowIso
      }
    };
    const updatedSubsJson = JSON.stringify(updatedSubs);

    await ensureTrialColumns();
    try {
      await db.prepare(
        'UPDATE users SET tier = ?, subscription_days_remaining = ?, active_subscriptions = ?, trial_used = 1, updated_at = ? WHERE id = ?'
      ).run('Free Plan', 0, updatedSubsJson, nowIso, user.id);
    } catch (err) {
      await db.prepare(
        'UPDATE users SET tier = ?, subscription_days_remaining = ?, active_subscriptions = ?, updated_at = ? WHERE id = ?'
      ).run('Free Plan', 0, updatedSubsJson, nowIso, user.id);
    }

    user.tier = 'Free Plan';
    user.subscription_days_remaining = 0;
    user.active_subscriptions = updatedSubsJson;
    user.trial_used = 1;

    return { downgraded: true, user, subs: updatedSubs };
  }

  const computedRemaining = Math.max(1, Math.ceil(remainingMs / (1000 * 60 * 60 * 24)));
  user.subscription_days_remaining = computedRemaining;
  return { downgraded: false, user, subs };
};

module.exports = {
  ensureTrialColumns,
  parseActiveSubscriptions,
  isTrialTier,
  getTrialConfig,
  hasUsedTrial,
  buildTrialSubscriptionPayload,
  enforceTrialExpiration
};
