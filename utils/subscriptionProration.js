/**
 * Day-exact same-cycle subscription proration helper.
 *
 * When a user upgrades mid-cycle (e.g. Jan 1 -> Feb 1 on a 1-year plan ending Jan 1 next year):
 *   NewRemaining = NewPlanPrice * (remainingDays / totalCycleDays)
 *   OldRemaining = OldPlanPrice * (remainingDays / totalCycleDays)
 *   PayableExclGst = max(0, NewRemaining - OldRemaining)
 *   NewExpiryDate = existing expiryDate (keeps original billing end date)
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const PLAN_PRICE_CATALOG = {
  // Cliks Business (Annual Excl. GST)
  'starter plan': 3000,
  'starter': 3000,
  'micro plan': 6996,
  'micro': 6996,
  'standard plan': 10788,
  'standard': 10788,
  'growth plan': 17988,
  'growth': 17988,
  'elite suite': 29988,
  'elite plan': 29988,
  'elite': 29988,
  // FIN-PRO
  'fin-pro solo': 11988,
  'fin-pro firm': 23988,
  // Investor / Poster / Personal
  'basic investor': 5988,
  'pro investor': 11988,
  'monthly innovator': 199,
  'yearly founder': 2388
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function resolvePlanPrice(planName, explicitPrice) {
  if (explicitPrice !== undefined && explicitPrice !== null && !isNaN(Number(explicitPrice)) && Number(explicitPrice) > 0) {
    return Number(explicitPrice);
  }
  const key = String(planName || '').trim().toLowerCase();
  return PLAN_PRICE_CATALOG[key] || 0;
}

function isFreeOrTrialPlan(planName) {
  const lower = String(planName || '').trim().toLowerCase();
  return !lower || lower.includes('free') || lower.includes('trial');
}

function computeProratedUpgrade({
  currentSub = null,
  currentTierName = '',
  newPlanName = '',
  newPlanPriceExclGst = 0,
  billingCycle = 'yearly',
  now = new Date()
}) {
  const newPrice = resolvePlanPrice(newPlanName, newPlanPriceExclGst);
  const oldPlanName = currentSub?.plan || currentTierName || 'Free Plan';
  const oldPrice = resolvePlanPrice(oldPlanName, currentSub?.planBasePrice || currentSub?.basePrice);

  const cycleDaysDefault = String(billingCycle || '').toLowerCase() === 'monthly' ? 30 : 365;
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();

  const expiryRaw = currentSub?.expiryDate || currentSub?.valid_until || currentSub?.expires_at || null;
  const startRaw = currentSub?.startDate || currentSub?.started_at || null;

  const expiryMs = expiryRaw ? new Date(expiryRaw).getTime() : NaN;
  const startMs = startRaw ? new Date(startRaw).getTime() : NaN;

  const hasValidActiveCycle =
    !isFreeOrTrialPlan(oldPlanName) &&
    oldPrice > 0 &&
    !isNaN(expiryMs) &&
    expiryMs > nowMs;

  if (!hasValidActiveCycle) {
    const defaultExpiry = new Date(nowMs + cycleDaysDefault * MS_PER_DAY).toISOString();
    const gstAmount = round2(newPrice * 0.18);
    return {
      isProratedUpgrade: false,
      keepsOriginalExpiry: false,
      totalCycleDays: cycleDaysDefault,
      remainingDays: cycleDaysDefault,
      oldPlanName,
      oldPlanPrice: oldPrice,
      oldPlanRemainingCredit: 0,
      newPlanName,
      newPlanPrice: newPrice,
      newPlanRemainingAmount: newPrice,
      payableExclGst: newPrice,
      gstAmount,
      payableInclGst: round2(newPrice + gstAmount),
      newExpiryDate: defaultExpiry,
      startDate: new Date(nowMs).toISOString()
    };
  }

  const totalCycleDays = (!isNaN(startMs) && expiryMs > startMs)
    ? Math.max(1, Math.round((expiryMs - startMs) / MS_PER_DAY))
    : cycleDaysDefault;

  const remainingDays = Math.min(totalCycleDays, Math.max(1, Math.ceil((expiryMs - nowMs) / MS_PER_DAY)));

  // Only prorate upgrades (new plan price > old plan price); otherwise charge new price / keep cycle
  if (newPrice <= oldPrice) {
    const gstAmount = round2(newPrice * 0.18);
    return {
      isProratedUpgrade: false,
      keepsOriginalExpiry: false,
      totalCycleDays,
      remainingDays,
      oldPlanName,
      oldPlanPrice: oldPrice,
      oldPlanRemainingCredit: 0,
      newPlanName,
      newPlanPrice: newPrice,
      newPlanRemainingAmount: newPrice,
      payableExclGst: newPrice,
      gstAmount,
      payableInclGst: round2(newPrice + gstAmount),
      newExpiryDate: new Date(nowMs + cycleDaysDefault * MS_PER_DAY).toISOString(),
      startDate: new Date(nowMs).toISOString()
    };
  }

  const ratio = remainingDays / totalCycleDays;
  const newPlanRemainingAmount = round2(newPrice * ratio);
  const oldPlanRemainingCredit = round2(oldPrice * ratio);
  const payableExclGst = Math.max(0, round2(newPlanRemainingAmount - oldPlanRemainingCredit));
  const gstAmount = round2(payableExclGst * 0.18);

  return {
    isProratedUpgrade: true,
    keepsOriginalExpiry: true,
    totalCycleDays,
    remainingDays,
    oldPlanName,
    oldPlanPrice: oldPrice,
    oldPlanRemainingCredit,
    newPlanName,
    newPlanPrice: newPrice,
    newPlanRemainingAmount,
    payableExclGst,
    gstAmount,
    payableInclGst: round2(payableExclGst + gstAmount),
    newExpiryDate: new Date(expiryMs).toISOString(),
    startDate: !isNaN(startMs) ? new Date(startMs).toISOString() : new Date(nowMs).toISOString()
  };
}

module.exports = {
  PLAN_PRICE_CATALOG,
  resolvePlanPrice,
  computeProratedUpgrade
};
