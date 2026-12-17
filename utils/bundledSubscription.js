const PERSONAL_RANK = {
    'Essential Free': 1,
    'Book Plus': 2,
    'Fin-Pro Growth': 3,
    'Fin-Pro Elite': 4
};

const BUSINESS_TO_PERSONAL_MAP = {
    'standard plan': 'Book Plus',
    'standard': 'Book Plus',
    'growth plan': 'Fin-Pro Growth',
    'growth': 'Fin-Pro Growth',
    'elite suite': 'Fin-Pro Elite',
    'elite': 'Fin-Pro Elite'
};

function isSubActive(sub, now = new Date()) {
    if (!sub || !sub.active) return false;
    if (sub.status && String(sub.status).toLowerCase() === 'cancelled') return false;
    if (sub.expires_at) {
        const exp = new Date(sub.expires_at);
        if (!Number.isNaN(exp.getTime()) && exp.getTime() <= now.getTime()) {
            return false;
        }
    }
    return true;
}

function normalizePersonalPlan(planName) {
    const raw = String(planName || '').trim().toLowerCase();
    if (raw.includes('elite')) return 'Fin-Pro Elite';
    if (raw.includes('growth')) return 'Fin-Pro Growth';
    if (raw.includes('plus') || raw.includes('standard')) return 'Book Plus';
    return 'Essential Free';
}

function resolveEffectivePersonalPlan(activeSubscriptions = {}, isPrimaryOwner = true, now = new Date()) {
    const subs = typeof activeSubscriptions === 'string'
        ? (() => { try { return JSON.parse(activeSubscriptions); } catch { return {}; } })()
        : (activeSubscriptions || {});

    const ownSub = subs.personal;
    const ownPlan = isSubActive(ownSub, now) ? normalizePersonalPlan(ownSub.plan) : null;

    let bundledPlan = null;
    if (isPrimaryOwner === true) {
        const bizSub = subs.business;
        if (isSubActive(bizSub, now)) {
            const bizKey = String(bizSub.plan || '').trim().toLowerCase();
            bundledPlan = BUSINESS_TO_PERSONAL_MAP[bizKey] || null;
        }
    }

    const ownRank = ownPlan ? (PERSONAL_RANK[ownPlan] || 1) : 1;
    const bundledRank = bundledPlan ? (PERSONAL_RANK[bundledPlan] || 1) : 1;

    if (bundledPlan && bundledRank >= ownRank) {
        return {
            effectivePlan: bundledPlan,
            source: 'bundled',
            bundledPlan,
            ownPlan: ownPlan || 'Essential Free'
        };
    }

    if (ownPlan) {
        return {
            effectivePlan: ownPlan,
            source: 'personal',
            bundledPlan,
            ownPlan
        };
    }

    return {
        effectivePlan: 'Essential Free',
        source: 'free',
        bundledPlan: null,
        ownPlan: 'Essential Free'
    };
}

function hasBusinessAccess(activeSubscriptions = {}, now = new Date()) {
    const subs = typeof activeSubscriptions === 'string'
        ? (() => { try { return JSON.parse(activeSubscriptions); } catch { return {}; } })()
        : (activeSubscriptions || {});
    return isSubActive(subs.business, now);
}

module.exports = {
    PERSONAL_RANK,
    BUSINESS_TO_PERSONAL_MAP,
    resolveEffectivePersonalPlan,
    hasBusinessAccess
};
