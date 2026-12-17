const assert = require('assert');
const { resolveEffectivePersonalPlan, hasBusinessAccess } = require('../utils/bundledSubscription');

const future = new Date(Date.now() + 86400000 * 30).toISOString();
const past = new Date(Date.now() - 86400000).toISOString();

// 1. All 5 Business -> Personal mappings (primary owner)
assert.strictEqual(resolveEffectivePersonalPlan({ business: { active: true, plan: 'Starter Plan', expires_at: future } }, true).effectivePlan, 'Essential Free');
assert.strictEqual(resolveEffectivePersonalPlan({ business: { active: true, plan: 'Micro Plan', expires_at: future } }, true).effectivePlan, 'Essential Free');
assert.strictEqual(resolveEffectivePersonalPlan({ business: { active: true, plan: 'Standard Plan', expires_at: future } }, true).effectivePlan, 'Book Plus');
assert.strictEqual(resolveEffectivePersonalPlan({ business: { active: true, plan: 'Growth Plan', expires_at: future } }, true).effectivePlan, 'Fin-Pro Growth');
assert.strictEqual(resolveEffectivePersonalPlan({ business: { active: true, plan: 'Elite Suite', expires_at: future } }, true).effectivePlan, 'Fin-Pro Elite');

// 2. Sub-IDs / staff (isPrimaryOwner = false) get NO bundled access
assert.strictEqual(resolveEffectivePersonalPlan({ business: { active: true, plan: 'Elite Suite', expires_at: future } }, false).effectivePlan, 'Essential Free');

// 3. Expiry falls back to own plan or Free
assert.strictEqual(resolveEffectivePersonalPlan({ business: { active: true, plan: 'Elite Suite', expires_at: past } }, true).effectivePlan, 'Essential Free');
assert.strictEqual(resolveEffectivePersonalPlan({
    business: { active: true, plan: 'Elite Suite', expires_at: past },
    personal: { active: true, plan: 'Book Plus', expires_at: future }
}, true).effectivePlan, 'Book Plus');

// 4. Downgrade from Elite to Micro removes bundled access
assert.strictEqual(resolveEffectivePersonalPlan({ business: { active: true, plan: 'Micro Plan', expires_at: future } }, true).effectivePlan, 'Essential Free');

// 5. User with both subscriptions gets the higher plan
const bothHigherPersonal = resolveEffectivePersonalPlan({
    business: { active: true, plan: 'Standard Plan', expires_at: future },
    personal: { active: true, plan: 'Fin-Pro Elite', expires_at: future }
}, true);
assert.strictEqual(bothHigherPersonal.effectivePlan, 'Fin-Pro Elite');
assert.strictEqual(bothHigherPersonal.source, 'personal');

const bothHigherBiz = resolveEffectivePersonalPlan({
    business: { active: true, plan: 'Elite Suite', expires_at: future },
    personal: { active: true, plan: 'Book Plus', expires_at: future }
}, true);
assert.strictEqual(bothHigherBiz.effectivePlan, 'Fin-Pro Elite');
assert.strictEqual(bothHigherBiz.source, 'bundled');

// 6. Cliks Personal plans NEVER grant Business access
assert.strictEqual(hasBusinessAccess({ personal: { active: true, plan: 'Fin-Pro Elite', expires_at: future } }), false);

console.log('All bundledSubscription tests passed!');
