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
  'starter plan': 2988,
  'starter': 2988,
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

function computeFinancialYearCycle({ annualPriceExclGst = 0, purchaseDate = new Date() }) {
  const price = Number(annualPriceExclGst) || 0;
  const d = purchaseDate instanceof Date ? new Date(purchaseDate.getTime()) : new Date(purchaseDate);
  const todayUtc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth(); // 0-indexed: 3 = April
  const day = d.getUTCDate();

  let nextApr1Utc;
  let prevApr1Utc;
  if (m === 3 && day === 1) {
    // Exactly April 1: no stub needed
    nextApr1Utc = todayUtc;
    prevApr1Utc = Date.UTC(y - 1, 3, 1);
  } else if (m < 3) {
    // Jan 1 - Mar 31: upcoming April 1 is same year
    nextApr1Utc = Date.UTC(y, 3, 1);
    prevApr1Utc = Date.UTC(y - 1, 3, 1);
  } else {
    // Apr 2 - Dec 31: upcoming April 1 is next year
    nextApr1Utc = Date.UTC(y + 1, 3, 1);
    prevApr1Utc = Date.UTC(y, 3, 1);
  }

  const nextApr1Date = new Date(nextApr1Utc);
  const finalExpiryUtc = Date.UTC(nextApr1Date.getUTCFullYear() + 1, 3, 1);
  const stubDays = Math.max(0, Math.round((nextApr1Utc - todayUtc) / MS_PER_DAY));
  const daysInStubYear = Math.max(365, Math.round((nextApr1Utc - prevApr1Utc) / MS_PER_DAY));
  const fullYearDays = Math.max(365, Math.round((finalExpiryUtc - nextApr1Utc) / MS_PER_DAY));

  const stubAmount = stubDays > 0 ? round2(price * (stubDays / daysInStubYear)) : 0;
  const fullYearAmount = round2(price);
  const totalExclGst = round2(stubAmount + fullYearAmount);
  const gstAmount = round2(totalExclGst * 0.18);
  const totalInclGst = round2(totalExclGst + gstAmount);

  return {
    isFyAligned: true,
    stubDays,
    daysInStubYear,
    fullYearDays,
    totalValidityDays: stubDays + fullYearDays,
    stubAmount,
    fullYearAmount,
    totalExclGst,
    gstAmount,
    totalInclGst,
    nextApril1Date: new Date(nextApr1Utc).toISOString(),
    finalExpiryDate: new Date(finalExpiryUtc).toISOString(),
    startDate: new Date(todayUtc).toISOString()
  };
}

function computeProratedUpgrade({
  currentSub = null,
  currentTierName = '',
  newPlanName = '',
  newPlanPriceExclGst = 0,
  addonsAnnualExclGst = 0,
  billingCycle = 'yearly',
  now = new Date()
}) {
  const newPrice = resolvePlanPrice(newPlanName, newPlanPriceExclGst);
  const addonsPrice = Math.max(0, Number(addonsAnnualExclGst) || 0);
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
    if (String(billingCycle || '').toLowerCase() === 'fy_annual') {
      const combinedAnnual = round2(newPrice + addonsPrice);
      const fy = computeFinancialYearCycle({ annualPriceExclGst: combinedAnnual, purchaseDate: new Date(nowMs) });
      return {
        isProratedUpgrade: false,
        isFyAligned: true,
        keepsOriginalExpiry: false,
        stubDays: fy.stubDays,
        stubAmount: fy.stubAmount,
        fullYearAmount: fy.fullYearAmount,
        nextApril1Date: fy.nextApril1Date,
        totalCycleDays: fy.totalValidityDays,
        remainingDays: fy.totalValidityDays,
        oldPlanName,
        oldPlanPrice: oldPrice,
        oldPlanRemainingCredit: 0,
        newPlanName,
        newPlanPrice: newPrice,
        newPlanRemainingAmount: fy.totalExclGst,
        payableExclGst: fy.totalExclGst,
        gstAmount: fy.gstAmount,
        payableInclGst: fy.totalInclGst,
        newExpiryDate: fy.finalExpiryDate,
        startDate: fy.startDate
      };
    }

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
  computeFinancialYearCycle,
  computeProratedUpgrade
};
