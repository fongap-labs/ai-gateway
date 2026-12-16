#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  __resetRetryBudgetForTests,
  classifyRequestFailureDomains,
  createRetryAttemptHistory,
  isCredentialWideFailure,
  isIndependentKeyRecovery,
  isSpeculativeRetryAfter,
  preferUntriedCredentialSlots,
  preferUntriedCredentials,
  preferUntriedProviderIds,
  RETRY_BUDGET_MIN,
  RETRY_BUDGET_RATIO,
  RETRY_DOMAIN_EXPANSION_MAX,
  RETRY_DOMAIN_EXPANSION_PER_KEY,
  RETRY_INDEPENDENT_KEY_RATIO,
  RetrySlot,
  snapshotRetryBudget,
  syncRetryAttemptHistory,
} from '../apps/gateway/reliability/retry-budget.ts';
import { credentialSlotId } from '../src/reliability/shared-credential-group.ts';

assert.equal(RETRY_BUDGET_RATIO, 0.2);
assert.equal(RETRY_INDEPENDENT_KEY_RATIO, 0.4);
const rustRetryBudget = readFileSync(new URL('../rust/src/reliability/reliability-retry-budget.rs', import.meta.url), 'utf8');
const rustRetryConstant = (name: string): number => {
  const match = rustRetryBudget.match(new RegExp(`pub const ${name}: (?:f64|u32) = ([0-9.]+);`));
  assert.ok(match, `Rust retry constant ${name} must exist`);
  return Number(match[1]);
};
assert.equal(rustRetryConstant('RETRY_BUDGET_RATIO'), RETRY_BUDGET_RATIO, 'Rust and TypeScript retry ratios must not drift');
assert.equal(rustRetryConstant('RETRY_INDEPENDENT_KEY_RATIO'), RETRY_INDEPENDENT_KEY_RATIO);
assert.equal(rustRetryConstant('RETRY_BUDGET_MIN'), RETRY_BUDGET_MIN);
assert.equal(rustRetryConstant('RETRY_DOMAIN_EXPANSION_PER_KEY'), RETRY_DOMAIN_EXPANSION_PER_KEY);
assert.equal(rustRetryConstant('RETRY_DOMAIN_EXPANSION_MAX'), RETRY_DOMAIN_EXPANSION_MAX);
assert.equal(isSpeculativeRetryAfter('headers_timeout'), true);
assert.equal(isSpeculativeRetryAfter('rate_limit'), false);

assert.equal(isCredentialWideFailure({ dispatched: false, status: 401, kind: 'auth' }), false);
assert.equal(isCredentialWideFailure({ dispatched: true, status: 401, kind: 'auth' }), true);
assert.equal(isCredentialWideFailure({ dispatched: true, status: 403, kind: 'auth' }), false);
assert.equal(isCredentialWideFailure({ dispatched: true, status: 422, kind: 'client' }), false);
assert.equal(isCredentialWideFailure({ dispatched: true, status: 504, kind: 'headers_timeout' }), true);
assert.equal(isCredentialWideFailure({ dispatched: true, status: 0, kind: 'first_event_timeout' }), true);
assert.equal(isCredentialWideFailure({ dispatched: true, status: 504, kind: 'server' }), true);
assert.equal(isCredentialWideFailure({ dispatched: true, status: 503, kind: 'server' }), false);
assert.equal(isCredentialWideFailure({ dispatched: true, status: 0, kind: 'network' }), false);
assert.equal(isCredentialWideFailure({ dispatched: true, status: 200, kind: 'stream_interrupted' }), false);
assert.equal(isCredentialWideFailure({ dispatched: true, status: 200, kind: 'upstream_200_non_json_body' }), false);
assert.equal(isCredentialWideFailure({ dispatched: false, status: 503, kind: 'server' }), false);
assert.equal(isCredentialWideFailure({ dispatched: true, status: 429, kind: 'rate_limit', rate_limit_scope: 'model' }), true);
assert.equal(isCredentialWideFailure({ dispatched: true, status: 429, kind: 'rate_limit', rate_limit_scope: 'account' }), true);
assert.deepEqual(classifyRequestFailureDomains({ dispatched: true, status: 503, kind: 'server' }), {
  retryCredentialWide: false,
  modelFallbackCredentialWide: true,
  providerWide: true,
});
assert.deepEqual(classifyRequestFailureDomains({ dispatched: true, status: 403, kind: 'auth' }), {
  retryCredentialWide: false,
  modelFallbackCredentialWide: true,
  providerWide: false,
});
assert.deepEqual(classifyRequestFailureDomains({ dispatched: false, status: 503, kind: 'server' }), {
  retryCredentialWide: false,
  modelFallbackCredentialWide: false,
  providerWide: false,
});

const sameProvider = {
  id: 'slot-a',
  tier: 'tier-1',
  provider: 'provider-a',
  baseUrl: 'https://example.invalid/v1',
  keyGroup: 'shared-credential',
};
assert.equal(isIndependentKeyRecovery(sameProvider, { ...sameProvider, id: 'slot-b' }), false);
assert.equal(isIndependentKeyRecovery(sameProvider, { ...sameProvider, id: 'slot-c', keyGroup: 'another-credential' }), true);
assert.equal(isIndependentKeyRecovery(undefined, sameProvider), false);

const sameKeyPeer = { ...sameProvider, id: 'slot-b' };
const otherKeyPeer = { ...sameProvider, id: 'slot-c', keyGroup: 'another-credential' };
const attempted = new Set(['slot-a']);
const usedCredentialIds = new Set([credentialSlotId(sameProvider)]);
const preferred = preferUntriedCredentialSlots([sameKeyPeer, otherKeyPeer], usedCredentialIds, attempted);
assert.deepEqual([...(preferred ?? [])].sort(), ['slot-a', 'slot-b'], 'prefer an untried Key over a second node sharing the failed credential');
assert.deepEqual(
  [...(preferUntriedCredentials([sameKeyPeer, otherKeyPeer], [sameProvider, sameKeyPeer, otherKeyPeer], ['slot-a'], attempted) ?? [])].sort(),
  ['slot-a', 'slot-b'],
  'the credential history helper keeps its central test contract',
);
assert.equal(attempted.has('slot-b'), false, 'request-wide preference must not mutate the actual attempted set');
assert.equal(preferUntriedCredentialSlots([otherKeyPeer], usedCredentialIds, attempted), null);
assert.equal(preferUntriedCredentialSlots([sameKeyPeer], new Set(), attempted), null);
assert.deepEqual(
  [...preferUntriedCredentialSlots([sameKeyPeer], usedCredentialIds, attempted)],
  ['slot-a', 'slot-b'],
  'a pool containing only a failed shared credential must not be retried',
);

const retryHistory = createRetryAttemptHistory();
const preDispatchAttempt = { node_id: 'slot-a', dispatched: false, status: 401, kind: 'auth' };
const dispatchedAttempt = { node_id: 'slot-a', dispatched: true, status: 429, kind: 'rate_limit' };
const retryNodeById = new Map([[sameProvider.id, sameProvider]]);
syncRetryAttemptHistory(retryHistory, [preDispatchAttempt], retryNodeById);
assert.equal(retryHistory.dispatchedCredentialIds.size, 0, 'pre-dispatch refusals do not influence retry preferences');
syncRetryAttemptHistory(retryHistory, [preDispatchAttempt, dispatchedAttempt], retryNodeById);
assert.deepEqual([...retryHistory.dispatchedCredentialIds], [credentialSlotId(sameProvider)]);
assert.deepEqual([...retryHistory.credentialWideFailureCredentialIds], [...retryHistory.dispatchedCredentialIds]);
assert.equal(retryHistory.failedProviderIds.size, 0, 'model-scoped rate limits do not exclude a Provider');
const providerFailureAttempt = { node_id: 'slot-a', dispatched: true, status: 504, kind: 'headers_timeout' };
syncRetryAttemptHistory(retryHistory, [preDispatchAttempt, dispatchedAttempt, providerFailureAttempt], retryNodeById);
assert.deepEqual([...retryHistory.failedProviderIds], ['tier-1:provider-a']);
syncRetryAttemptHistory(retryHistory, [preDispatchAttempt, dispatchedAttempt, providerFailureAttempt], retryNodeById);
assert.equal(retryHistory.dispatchedCredentialIds.size, 1, 'already consumed records are not rescanned or duplicated');
assert.deepEqual(
  [...(preferUntriedCredentialSlots([sameKeyPeer, otherKeyPeer], retryHistory.credentialWideFailureCredentialIds, attempted) ?? [])].sort(),
  ['slot-a', 'slot-b'],
);
assert.deepEqual(
  [
    ...(preferUntriedProviderIds(
      [sameProvider, sameKeyPeer, { ...otherKeyPeer, id: 'other-provider', provider: 'provider-b' }],
      retryHistory.failedProviderIds,
      attempted,
    ) ?? []),
  ].sort(),
  ['slot-a', 'slot-b'],
);
assert.equal(
  preferUntriedProviderIds([sameProvider, sameKeyPeer], retryHistory.failedProviderIds, attempted),
  null,
  'do not exclude the Provider when no unfailed alternative remains',
);

const serverFailureHistory = createRetryAttemptHistory();
syncRetryAttemptHistory(serverFailureHistory, [{ node_id: sameProvider.id, dispatched: true, status: 503, kind: 'server' }], retryNodeById);
assert.deepEqual([...serverFailureHistory.credentialWideFailureCredentialIds], [], 'ordinary 5xx failures do not hard-exclude a credential');
assert.deepEqual([...serverFailureHistory.failedProviderIds], ['tier-1:provider-a']);
const alternativeProvider = { ...otherKeyPeer, id: 'tier-1-other-provider', provider: 'provider-b' };
const providerPreference = preferUntriedProviderIds([sameKeyPeer, alternativeProvider], serverFailureHistory.failedProviderIds, new Set());
assert.ok(providerPreference);
assert.equal(providerPreference.has(sameKeyPeer.id), true, 'a viable independent Provider is preferred after a 5xx');
assert.equal(providerPreference.has(alternativeProvider.id), false);
assert.equal(
  preferUntriedProviderIds([sameKeyPeer], serverFailureHistory.failedProviderIds, new Set()),
  null,
  'retain same-Provider recovery when no independent Provider is available',
);
const crossTierProviderPreference = preferUntriedProviderIds(
  [
    { ...sameProvider, id: 'tier-1-same-name', tier: 'tier-1' },
    { ...sameProvider, id: 'tier-2-same-name', tier: 'tier-2' },
    { ...sameProvider, id: 'tier-1-other-provider', tier: 'tier-1', provider: 'provider-b' },
  ],
  serverFailureHistory.failedProviderIds,
  new Set(),
);
assert.ok(crossTierProviderPreference);
assert.equal(crossTierProviderPreference.has('tier-1-same-name'), true);
assert.equal(crossTierProviderPreference.has('tier-2-same-name'), false, 'provider fault scope includes tier identity');
assert.equal(crossTierProviderPreference.has('tier-1-other-provider'), false);

let providerIdReads = 0;
const providerCandidates = Array.from({ length: 64 }, (_, index) => ({
  id: `failed-provider-${index}`,
  tier: 'tier-1',
  get provider() {
    providerIdReads++;
    return 'provider-a';
  },
}));
providerCandidates.push({
  id: 'alternate-provider',
  tier: 'tier-1',
  get provider() {
    providerIdReads++;
    return 'provider-b';
  },
});
const providerAttempted = new Set(['already-attempted']);
const singlePassPreference = preferUntriedProviderIds(providerCandidates, new Set(['tier-1:provider-a']), providerAttempted);
assert.ok(singlePassPreference);
assert.equal(providerIdReads, providerCandidates.length, 'provider identity is derived once per candidate');
assert.deepEqual([...singlePassPreference].sort(), [...providerAttempted, ...providerCandidates.slice(0, -1).map((node) => node.id)].sort());
assert.equal(providerAttempted.has('failed-provider-0'), false, 'provider preference does not mutate the attempted set');

__resetRetryBudgetForTests();
const active = Array.from({ length: 10 }, () => new RetrySlot());
assert.equal(active[0].tryAcquire(), true);
assert.equal(active[1].tryAcquire(), true);
assert.equal(active[2].tryAcquire(), true);
assert.equal(active[3].tryAcquire(), false, 'same-Key speculative retry hits normal 20% lane');
assert.equal(active[3].tryAcquire(true), true, 'independent Key can use guarded recovery lane');
assert.equal(active[4].tryAcquire(true), false, 'independent recovery still has a hard per-isolate budget');
assert.deepEqual(snapshotRetryBudget(), { active: 10, retrying: 4, denied: 2 });
active[0].end();
assert.equal(active[4].tryAcquire(true), true, 'released recovery slot can be reused');
assert.equal(active[4].tryAcquire(), true, 'a held retry slot is idempotent');
active[4].release();
assert.deepEqual(snapshotRetryBudget(), { active: 9, retrying: 3, denied: 2 });
assert.equal(active[4].tryAcquire(true), true, 'a released request can reacquire for a later dispatch');
assert.deepEqual(snapshotRetryBudget(), { active: 9, retrying: 4, denied: 2 });
for (const slot of active) slot.end();
assert.equal(active[4].tryAcquire(true), false, 'a completed request cannot reacquire');
assert.deepEqual(snapshotRetryBudget(), { active: 0, retrying: 0, denied: 2 });

__resetRetryBudgetForTests();
const domainBudgetSlots = Array.from({ length: 10 }, () => new RetrySlot());
for (let index = 0; index < 7; index++) {
  assert.equal(domainBudgetSlots[index].tryAcquireWithDomains(true, 3), true, 'independent domains expand the guarded retry lane');
}
assert.equal(domainBudgetSlots[7].tryAcquireWithDomains(true, 3), false, 'domain expansion remains capped by independent candidates');
assert.equal(domainBudgetSlots[7].tryAcquireWithDomains(true, 0), false, 'unknown candidate capacity adds no retry budget');
assert.equal(domainBudgetSlots[7].tryAcquireWithDomains(true, Number.NaN), false, 'invalid domain counts do not expand the retry budget');
assert.equal(
  domainBudgetSlots[7].tryAcquireWithDomains(true, Number.POSITIVE_INFINITY),
  false,
  'unbounded domain counts do not expand the retry budget',
);
assert.equal(snapshotRetryBudget().retrying, 7);
for (const slot of domainBudgetSlots) slot.end();
assert.equal(snapshotRetryBudget().retrying, 0, 'expanded retry slots release with the request lifecycle');

function admittedDynamicRetries(signals, { activeCount = 200, preheld = 0 } = {}) {
  __resetRetryBudgetForTests();
  const slots = Array.from({ length: activeCount }, () => new RetrySlot());
  for (let index = 0; index < preheld; index++) assert.equal(slots[index].tryAcquireWithDomains(true, 8), true);
  const preheldRetrying = snapshotRetryBudget().retrying;
  for (let index = preheld; index < slots.length; index++) slots[index].tryAcquireWithDomains(false, 0, signals);
  const admitted = snapshotRetryBudget().retrying - preheldRetrying;
  for (const slot of slots) slot.end();
  return admitted;
}

const favorableRetrySignals = {
  failureKind: 'server',
  remainingFreeCapacityFraction: 1,
  retrySuccessProbability: 1,
  retrySuccessConfidence: 1,
  remainingDeadlineMs: 2_000,
  expectedAttemptMs: 500,
  dispatchAmplification: 1,
};
const favorableBudget = admittedDynamicRetries(favorableRetrySignals);
const lowSuccessBudget = admittedDynamicRetries({ ...favorableRetrySignals, retrySuccessProbability: 0.1 });
const uncertainSuccessBudget = admittedDynamicRetries({ ...favorableRetrySignals, retrySuccessProbability: 0.1, retrySuccessConfidence: 0.05 });
const lowCapacityBudget = admittedDynamicRetries({ ...favorableRetrySignals, remainingFreeCapacityFraction: 0.1 });
const shortDeadlineBudget = admittedDynamicRetries({ ...favorableRetrySignals, remainingDeadlineMs: 50 });
const amplifiedDispatchBudget = admittedDynamicRetries({ ...favorableRetrySignals, dispatchAmplification: 3 });
const protocolFailureBudget = admittedDynamicRetries({ ...favorableRetrySignals, failureKind: 'upstream_200_non_json_body' });
assert.ok(lowSuccessBudget < favorableBudget, 'low estimated retry success probability reduces retry admission');
assert.ok(uncertainSuccessBudget > lowSuccessBudget, 'low-confidence success estimates are regressed toward neutral');
assert.ok(lowCapacityBudget < favorableBudget, 'low remaining free capacity reduces retry admission');
assert.ok(shortDeadlineBudget < favorableBudget, 'a short remaining deadline reduces retry admission');
assert.ok(amplifiedDispatchBudget < favorableBudget, 'existing dispatch amplification reduces retry admission');
assert.ok(protocolFailureBudget < favorableBudget, 'less recoverable failure classes receive a smaller retry budget');
const loadedBudget = admittedDynamicRetries(favorableRetrySignals, { preheld: 60 });
assert.ok(loadedBudget < favorableBudget, 'live retry load reduces additional retry admission');
assert.ok(favorableBudget <= Math.ceil(200 * RETRY_BUDGET_RATIO), 'dynamic policy keeps the normal lane hard ceiling');
assert.ok(protocolFailureBudget >= RETRY_BUDGET_MIN, 'the existing minimum remains a hard floor for small isolates');

const tierLoop = readFileSync(new URL('../apps/gateway/tier-loop.ts', import.meta.url), 'utf8');
const hedge = readFileSync(new URL('../apps/gateway/attempt/hedge.ts', import.meta.url), 'utf8');
const requestHandler = readFileSync(new URL('../apps/gateway/request-handler.ts', import.meta.url), 'utf8');
assert.match(
  tierLoop,
  /const retryDecision = mayDispatchNextAttempt\(state, node, reqDescriptor, knownModels, policy\.maxInFlight \?\? null, remainingBudgetMs\)/,
);
const retryHelper = tierLoop.slice(tierLoop.indexOf('function mayDispatchNextAttempt'), tierLoop.indexOf('export async function runTierLoop'));
assert.match(retryHelper, /isTier1CandidateEligible\(node, request, now, knownModels, maxInFlight\)/);
assert.match(retryHelper, /supportsRequest\(node, request, knownModels\)/);
assert.match(retryHelper, /credentialId === failedCredentialId/);
assert.doesNotMatch(retryHelper, /state\.retryShed\s*=/, 'budget denial must not stop later independent tiers before they are examined');
assert.match(tierLoop, /if \(retryDecision\.budgetDenied\) \{[\s\S]*?break;/, 'a denied tier must yield to the next tier');
assert.match(tierLoop, /if \(retryBudgetDenial\) \{[\s\S]*?state\.retryShed = true;/, 'only shed after all tiers have been checked');
assert.match(tierLoop, /retryBudgetDenial = null;/, 'a later tier admitted through the independent channel clears an earlier denial');
assert.match(tierLoop, /preferUntriedCredentialSlots\(/);
assert.match(retryHelper, /independentQuotaDomains\.add\(quotaDomainId\(node, request\.model\)\)/);
assert.match(retryHelper, /retrySuccessProbability/);
assert.match(retryHelper, /retrySuccessConfidence/);
assert.match(retryHelper, /remainingDeadlineMs/);
assert.match(retryHelper, /dispatchAmplification/);
assert.match(tierLoop, /syncRetryAttemptHistory\(retryHistory, state\.attempts, knownNodeById\)/, 'index only appended retry records');
assert.doesNotMatch(tierLoop, /state\.attempts\.filter\(/, 'avoid rescanning and reallocating the complete attempt history');
assert.match(tierLoop, /retryHistory\.credentialWideFailureCredentialIds/, 'hard-exclude only proven credential-wide failures');
assert.match(hedge, /tryAcquireWithDomains\(false, 0, retryBudgetSignals\)/, 'hedges share dynamic retry admission and the isolate hard cap');
assert.match(tierLoop, /state\.nodeById \?\? new Map/, 'reuse the request-scoped node index across fallback passes');
assert.match(requestHandler, /nodeById: nodesById/, 'reuse the index already built for failure-domain tracking');
assert.match(tierLoop, /const pick =\s*\(preferredAttempted \? pickForTier/, 'prefer independent Key first');
assert.match(
  tierLoop,
  /pickForTier\(tierNumber, tiers\[tierNumber\], reqDescriptor, strictlyAttempted, pickOpts\)/,
  'retain a bounded same-Key sibling-model fallback for model-scoped failures',
);
assert.match(tierLoop, /releaseTier1Slot\(node\.id, pick\.tier1ReleaseToken/);
assert.doesNotMatch(tierLoop, /if \(!mayDispatchNextAttempt\(state\)\) return null;/);
console.log(
  `Dynamic retry budget passed: favorable ${favorableBudget}, low-success ${lowSuccessBudget}, low-confidence-success ${uncertainSuccessBudget}, low-capacity ${lowCapacityBudget}, deadline-bound ${shortDeadlineBudget}, amplified ${amplifiedDispatchBudget}, protocol-failure ${protocolFailureBudget}, loaded ${loadedBudget}; independent-domain hard ceiling and slot cleanup retained.`,
);
