#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeNodeStreamTrack } from '../apps/gateway/attempt/observability.ts';
import { hasAtLeastTwoSupportedNodes } from '../apps/gateway/scheduling/scheduler.ts';
import { countRemainingDispatchableAttempts } from '../apps/gateway/scheduling/tier-policy.ts';
import { __resetTier1AffinityForTests, affinityShouldEscape, readTier1Affinity } from '../apps/gateway/scheduling/tier1-affinity.ts';
import { pickTier1Candidate, tier1ModelAvailability } from '../apps/gateway/scheduling/tier1-scheduler.ts';
import { extractQuotaSignal } from '../packages/contracts/quota-signal.ts';
import { __resetKeyRpmForTests, admitAuthAttempt, clearAuthFailures, hasTrackedAuthFailures, recordAuthFailure } from '../src/ratelimit/key-rpm.ts';
import {
  __resetAdaptiveConcurrencyForTests,
  providerModelConcurrencyId,
  recordConcurrencyCongestion,
  recordConcurrencyDenial,
  releaseConcurrencySlot,
  snapshotConcurrencyDomain,
  tryAcquireConcurrencySlot,
} from '../src/reliability/adaptive-concurrency.ts';
import { classifyUpstreamStatus, rateLimitWindowOf } from '../src/reliability/classify.ts';
import { peekNodeState, snapshotNode } from '../src/reliability/node-state.ts';
import { runtimeStateStoreFor } from '../src/reliability/runtime-state-store.ts';
import {
  __resetTier1CapacityForTests,
  estimatedCapacityFactor,
  recordCapacityObservation,
  tier1CapacityPrediction,
  tier1CapacityPredictions,
} from '../src/reliability/tier1-capacity.ts';
import {
  __resetTier1HeatForTests,
  recordTier1ProviderModelRateLimit,
  tier1AffinityHeatFactor,
  tier1InFlightFactor,
  tier1ProviderModelHeatFactor,
  tier1SelectionHeatFactor,
} from '../src/reliability/tier1-heat.ts';
import {
  __resetTier1StateForTests,
  claimTier1Slot,
  getTier1Account,
  getTier1Model,
  isTier1CandidateEligible,
  isTier1Eligible,
  makeTier1ReleaseToken,
  markTier1QuotaDispatched,
  recordTier1QuotaReport,
  recordTier1QuotaRetryAfter,
  recordTier1QuotaSignal,
  recordTier1Ttft,
  releaseTier1Slot,
  settleTier1Quota,
  TIER1_FAILURE_STATES,
  tier1ConcurrencyLeases,
  tier1CountDispatchableNodes,
  tier1HasDispatchableNode,
  tier1QuotaState,
} from '../src/reliability/tier1-state.ts';
import { tier1Accounts } from '../src/reliability/tier1-store.ts';
import { calculateTier1Score, TIER1_TTFT_CONFIDENCE_SAMPLES, tier1TtftBaseline } from '../src/scheduler/tier1-scoring.ts';

const bufferSource = readFileSync(new URL('../packages/usage-store/buffer.ts', import.meta.url), 'utf8');
const budgetDoc = readFileSync(new URL('../docs/operations/free-tier-budget.md', import.meta.url), 'utf8');
const intervalLiteral = /const FLUSH_INTERVAL_MS = ([0-9_]+);/.exec(bufferSource)?.[1];
const thresholdLiteral = /const FLUSH_EVENT_THRESHOLD = ([0-9_]+);/.exec(bufferSource)?.[1];
assert.ok(intervalLiteral && thresholdLiteral, 'usage buffer budget constants must be discoverable');
const flushIntervalMs = Number(intervalLiteral.replaceAll('_', ''));
const flushThreshold = Number(thresholdLiteral.replaceAll('_', ''));
assert.ok(flushIntervalMs > 0 && flushIntervalMs % 60_000 === 0, 'budget model assumes whole-minute flush intervals');
assert.ok(flushThreshold > 0);
const flushMinutes = flushIntervalMs / 60_000;
const markdownTick = String.fromCharCode(96);
const expectedIntervalLabel = '默认刷新间隔为 ' + markdownTick + flushIntervalMs / 1_000 + ' 秒' + markdownTick;
assert.ok(budgetDoc.includes(expectedIntervalLabel), 'budget must state the actual default flush interval');
assert.ok(budgetDoc.includes(markdownTick + flushThreshold + markdownTick + ' 个事件'), 'budget must state the actual event threshold');
const hasDurabilityWarning = budgetDoc.split('\n').some((line) => line.includes('定时器') && line.includes('不能保证'));
assert.ok(hasDurabilityWarning, 'budget must state detached timer durability limits');
for (const scenario of [
  { label: '5 个隔离区各活跃 8 小时', isolates: 5, hours: 8, kinds: 2, modelRows: 6 },
  { label: '20 个隔离区全天活跃', isolates: 20, hours: 24, kinds: 2, modelRows: 10 },
]) {
  const rows = budgetDoc.split(String.fromCharCode(10)).filter((line) => line.includes(scenario.label));
  assert.equal(rows.length, 1, `budget must contain one row for ${scenario.label}`);
  const cells = rows[0].split('|').map((part) => part.trim());
  const batches = (scenario.isolates * scenario.hours * 60) / flushMinutes;
  const statements = batches * (2 * scenario.kinds + scenario.modelRows);
  assert.equal(Number(cells[2].replaceAll(',', '')), batches, 'budget batch estimate must match flush cadence');
  assert.equal(Number(cells[4].replaceAll(',', '')), statements, 'budget statement estimate must match model cardinality');
}

assert.equal(rateLimitWindowOf('quota exceeded'), 'quota');
assert.equal(rateLimitWindowOf('free quota exhausted'), 'quota');
assert.equal(rateLimitWindowOf('resource exhausted'), 'quota');
assert.equal(rateLimitWindowOf('too many requests; quota exceeded'), 'window');
assert.equal(rateLimitWindowOf('Quota exceeded for requests PerMinute'), 'window');
assert.equal(rateLimitWindowOf('Quota exceeded for requests PerDay'), 'quota');
assert.equal(rateLimitWindowOf('Daily quota exhausted'), 'quota');
assert.equal(rateLimitWindowOf('quota exceeded', 28_000), 'window');
assert.equal(rateLimitWindowOf('quota exceeded', 3_600_000), 'quota');
assert.equal(rateLimitWindowOf('Requests per minute reached; daily quota also listed', 30_000), 'window');
assert.equal(rateLimitWindowOf('Requests per minute reached; daily quota also listed', 3_600_000), 'quota');

const quotaNow = 1_700_000_000_000;
const unobservedNodeId = 'runtime-state-unobserved-node';
const unobservedTier1Id = 'runtime-state-unobserved-tier1';
const nodeStateStore = runtimeStateStoreFor({ tier: 'tier-2' });
const tier1StateStore = runtimeStateStoreFor({ tier: 'tier-1' });
assert.equal(peekNodeState(unobservedNodeId), null);
assert.equal(nodeStateStore.endpoint(unobservedNodeId, quotaNow).inFlight, 0);
assert.equal(nodeStateStore.endpoint(unobservedNodeId, quotaNow).circuit, 'closed');
assert.equal(nodeStateStore.endpoint(unobservedNodeId, quotaNow).health, 50);
assert.equal(peekNodeState(unobservedNodeId), null, 'read-only node projection must not allocate state');
const unobservedNodeSnapshot = snapshotNode(unobservedNodeId, quotaNow);
assert.equal(unobservedNodeSnapshot.health_score, 50);
assert.equal(unobservedNodeSnapshot.circuit_state, 'closed');
assert.equal(peekNodeState(unobservedNodeId), null, 'read-only node snapshots must not allocate state');
assert.equal(nodeStateStore.account(unobservedNodeId, quotaNow).quota.state, 'unknown');
assert.equal(nodeStateStore.model(unobservedNodeId, 'unknown-model', quotaNow), null);
assert.equal(tier1Accounts.has(unobservedTier1Id), false);
assert.equal(tier1StateStore.endpoint(unobservedTier1Id, quotaNow).inFlight, 0);
assert.equal(tier1StateStore.account(unobservedTier1Id, quotaNow).quota.state, 'unknown');
assert.equal(tier1StateStore.model(unobservedTier1Id, 'unknown-model', quotaNow), null);
assert.equal(tier1Accounts.has(unobservedTier1Id), false, 'read-only Tier 1 projection must not allocate state');
for (const protocol of ['openai', 'anthropic']) {
  const headerName = (dimension, kind) =>
    protocol === 'openai' ? 'x-ratelimit-' + kind + '-' + dimension : 'anthropic-ratelimit-' + dimension + '-' + kind;
  const reset = (ms) => (protocol === 'openai' ? ms / 1000 + 's' : new Date(quotaNow + ms).toISOString());
  const quotaHeaders = new Headers({
    [headerName('requests', 'remaining')]: '5',
    [headerName('tokens', 'remaining')]: '0',
    [headerName('requests', 'reset')]: reset(60_000),
    [headerName('tokens', 'reset')]: reset(10_000),
  });
  assert.equal(extractQuotaSignal(protocol, quotaHeaders, quotaNow)?.resetAtMs, quotaNow + 10_000);
  quotaHeaders.set(headerName('requests', 'remaining'), '0');
  assert.equal(extractQuotaSignal(protocol, quotaHeaders, quotaNow)?.resetAtMs, quotaNow + 60_000);
  quotaHeaders.set(headerName('tokens', 'remaining'), '5');
  assert.equal(extractQuotaSignal(protocol, quotaHeaders, quotaNow)?.resetAtMs, quotaNow + 60_000);
  quotaHeaders.set(headerName('requests', 'remaining'), '5');
  quotaHeaders.set(headerName('tokens', 'remaining'), '0');
  quotaHeaders.delete(headerName('tokens', 'reset'));
  assert.equal(extractQuotaSignal(protocol, quotaHeaders, quotaNow)?.resetAtMs, undefined);
  quotaHeaders.delete(headerName('requests', 'remaining'));
  for (const invalid of ['', ' ', '0.5', '0x0', '9007199254740992']) {
    quotaHeaders.set(headerName('tokens', 'remaining'), invalid);
    assert.equal(extractQuotaSignal(protocol, quotaHeaders, quotaNow), null);
  }
}

const retryLater = classifyUpstreamStatus(503, new Headers({ 'Retry-After': '6' }), {}, Date.now());
assert.equal(retryLater.kind, 'server');
assert.equal(retryLater.action, 'rotate');
assert.equal(retryLater.cooldownMs, 6_000, 'upstream 503 backoff must protect the failed node');
assert.equal(retryLater.explicitRetryAfter, true);
const ordinaryServerError = classifyUpstreamStatus(503, new Headers(), {}, Date.now());
assert.equal(ordinaryServerError.cooldownMs, 0, 'do not fabricate backoff where provider gave none');
assert.equal(classifyUpstreamStatus(502, new Headers({ 'Retry-After': '9' }), {}, Date.now()).cooldownMs, 0);

const selectionHeatNode = { id: 'tier1-selection-heat' };
for (const inFlight of [0, 1, 3, Number.MAX_SAFE_INTEGER, Infinity, -1]) {
  getTier1Account(selectionHeatNode.id).inFlight = inFlight;
  for (const affinityFactor of [0.85, 1, 1.2, Number.NaN]) {
    assert.equal(
      tier1SelectionHeatFactor(selectionHeatNode, affinityFactor),
      tier1InFlightFactor(selectionHeatNode) * tier1AffinityHeatFactor(selectionHeatNode, affinityFactor),
      'combined Tier 1 selection heat must preserve separate in-flight and affinity factors',
    );
  }
}

const minute = classifyUpstreamStatus(429, new Headers({ 'Retry-After': '28' }), {}, Date.now(), 'quota exceeded');
assert.equal(minute.kind, 'rate_limit');
assert.equal(minute.action, 'rotate');
assert.equal(minute.rateLimitWindow, 'window');
assert.equal(minute.retryAfterMs, 28_000);
const unknown = classifyUpstreamStatus(429, new Headers(), {}, Date.now(), 'quota exceeded');
assert.equal(unknown.action, 'rotate');
assert.equal(unknown.rateLimitWindow, 'quota');
const daily = classifyUpstreamStatus(429, new Headers(), {}, Date.now(), 'Daily quota exhausted');
assert.equal(daily.rateLimitWindow, 'quota');

__resetTier1StateForTests();
const model = 'Free-Model';
const nodes = [
  { id: 'baseline', tier: 'tier-1', provider: 'test-provider', models: { [model]: 'upstream' } },
  { id: 'warming', tier: 'tier-1', provider: 'test-provider', models: { [model]: 'upstream' } },
];
for (let i = 0; i < TIER1_TTFT_CONFIDENCE_SAMPLES; i++) {
  assert.equal(recordTier1Ttft('baseline', model, 900), true);
}
assert.equal(recordTier1Ttft('warming', model, 1_800), true);
const healthyFreeScore = calculateTier1Score(nodes[0], model, nodes);
const now = Date.now();
assert.equal(recordTier1QuotaSignal('baseline', { remainingRatio: 0.01, resetAtMs: now + 60_000 }, now), true);
assert.equal(tier1QuotaState('baseline', now), 'near_limit');
assert.equal(calculateTier1Score(nodes[0], model, nodes), healthyFreeScore);
assert.equal(recordTier1QuotaReport('baseline', { remainingRequests: 1, limitRequests: 100, resetAtMs: now + 60_000 }, now), true);
assert.equal(tier1QuotaState('baseline', now), 'near_limit');
assert.equal(estimatedCapacityFactor(tier1CapacityPrediction(nodes[0], now)), 1, 'near-limit quota does not demote a still-usable free key');
assert.equal(calculateTier1Score(nodes[0], model, nodes), healthyFreeScore);

__resetTier1StateForTests();
__resetTier1CapacityForTests();
const sharedQuotaNodes = [
  {
    id: 'capacity-shared-a',
    tier: 'tier-1',
    provider: 'capacity-provider',
    baseUrl: 'https://capacity.example',
    keyGroup: 'shared-free-key',
    protocol: 'openai',
    surfaces: ['chat_completions'],
    models: { [model]: 'physical-capacity-model' },
  },
  {
    id: 'capacity-shared-b',
    tier: 'tier-1',
    provider: 'capacity-provider',
    baseUrl: 'https://capacity.example',
    keyGroup: 'shared-free-key',
    protocol: 'openai',
    surfaces: ['chat_completions'],
    models: { [model]: 'physical-capacity-model' },
  },
];
assert.equal(
  recordTier1QuotaReport(
    sharedQuotaNodes[0].id,
    {
      remainingRequests: 18,
      limitRequests: 100,
      remainingTokens: 1_800,
      limitTokens: 10_000,
      resetAtMs: now + 60_000,
    },
    now,
  ),
  true,
);
assert.equal(
  recordTier1QuotaReport(
    sharedQuotaNodes[1].id,
    {
      remainingRequests: 15,
      limitRequests: 100,
      remainingTokens: 1_500,
      limitTokens: 10_000,
      resetAtMs: now + 60_000,
    },
    now,
  ),
  true,
);
const sharedPredictions = tier1CapacityPredictions(sharedQuotaNodes, now);
assert.equal(sharedPredictions.get(sharedQuotaNodes[0].id), sharedPredictions.get(sharedQuotaNodes[1].id));
assert.equal(
  sharedPredictions.get(sharedQuotaNodes[0].id)?.remainingRequests,
  15,
  'shared quota is conservatively counted once, not summed across credentials',
);
assert.equal(sharedPredictions.get(sharedQuotaNodes[0].id)?.remainingTokens, 1_500);
assert.equal(sharedPredictions.get(sharedQuotaNodes[0].id)?.requestRateLimit, 100);
assert.equal(sharedPredictions.get(sharedQuotaNodes[0].id)?.tokenRateLimit, 10_000);
const unconstrainedNode = { ...sharedQuotaNodes[0], id: 'capacity-healthy', keyGroup: undefined };
assert.equal(
  recordTier1QuotaReport(
    unconstrainedNode.id,
    {
      remainingRequests: 80,
      limitRequests: 100,
      remainingTokens: 8_000,
      limitTokens: 10_000,
      resetAtMs: now + 60_000,
    },
    now,
  ),
  true,
);
const scoringNodes = [...sharedQuotaNodes, unconstrainedNode];
const scoringPredictions = tier1CapacityPredictions(scoringNodes, now);
const relevantPredictions = tier1CapacityPredictions(scoringNodes, now, model, [sharedQuotaNodes[0]]);
assert.deepEqual(
  relevantPredictions.get(sharedQuotaNodes[0].id),
  scoringPredictions.get(sharedQuotaNodes[0].id),
  'selective capacity prediction preserves the aggregate for a relevant quota domain',
);
assert.equal(relevantPredictions.has(sharedQuotaNodes[1].id), true, 'all members in a relevant shared quota domain are included');
assert.equal(relevantPredictions.has(unconstrainedNode.id), false, 'irrelevant quota domains are not predicted');
assert.deepEqual(
  tier1CapacityPredictions(scoringNodes, now, model, scoringNodes),
  scoringPredictions,
  'selective capacity prediction is identical when every configured node is relevant',
);
assert.ok(
  calculateTier1Score(sharedQuotaNodes[0], model, scoringNodes, 1, now, undefined, 1, scoringPredictions.get(sharedQuotaNodes[0].id)) >
    calculateTier1Score(unconstrainedNode, model, scoringNodes, 1, now, undefined, 1, scoringPredictions.get(unconstrainedNode.id)),
  'low reported capacity receives a bounded soft score penalty',
);
const capacityAwarePick = pickTier1Candidate(
  [sharedQuotaNodes[0], unconstrainedNode],
  { model, protocol: 'openai', surface: 'chat_completions' },
  new Set(),
  { now, rng: () => 0.5 },
);
assert.equal(capacityAwarePick?.node?.id, unconstrainedNode.id, 'a deterministic P2C comparison selects the healthier free-capacity domain');
releaseTier1Slot(unconstrainedNode.id, capacityAwarePick?.releaseToken);
assert.equal(
  recordTier1QuotaReport(sharedQuotaNodes[0].id, { remainingRequests: 9, limitRequests: 8 }, now + 1),
  false,
  'contradictory provider quota reports must be rejected',
);
assert.equal(
  recordTier1QuotaReport(sharedQuotaNodes[0].id, { remainingRequests: 101 }, now + 1),
  false,
  'remaining quota above the previously reported limit must be rejected',
);
assert.equal(
  recordTier1QuotaReport(sharedQuotaNodes[0].id, { remainingRequests: 7, limitRequests: 100 }, now - 1),
  false,
  'out-of-order quota reports must be rejected',
);
const reservedCapacityNode = { ...sharedQuotaNodes[0], id: 'capacity-reserved', keyGroup: undefined };
const reservedCapacityAccount = getTier1Account(reservedCapacityNode.id);
reservedCapacityAccount.quotaRemainingRequests = 3;
assert.equal(claimTier1Slot(reservedCapacityNode, now, model), true);
const reservedCapacityToken = makeTier1ReleaseToken(reservedCapacityNode, model);
const reservedPrediction = tier1CapacityPrediction(reservedCapacityNode, now, model);
assert.equal(reservedPrediction?.remainingRequests, 2);
assert.equal(reservedPrediction?.reservedRequests, 1);
assert.equal(reservedPrediction?.reservedTokens, null, 'unknown token reservations remain explicitly unknown');
releaseTier1Slot(reservedCapacityNode.id, reservedCapacityToken);
const unknownCapacityNode = { ...sharedQuotaNodes[0], id: 'capacity-unknown', keyGroup: undefined };
const unknownPrediction = tier1CapacityPrediction(unknownCapacityNode, now);
assert.equal(unknownPrediction?.remainingRequests, null);
assert.equal(unknownPrediction?.estimatedAvailableCapacityFraction, null);
assert.equal(unknownPrediction?.confidence, 0, 'an expired quota window cannot retain confidence in unknown capacity');
assert.equal(estimatedCapacityFactor(unknownPrediction), 1, 'unknown capacity must not be treated as zero or infinite pressure');
const tokenExhaustedNode = { ...sharedQuotaNodes[0], id: 'capacity-token-exhausted', keyGroup: undefined };
assert.equal(
  recordTier1QuotaReport(
    tokenExhaustedNode.id,
    {
      remainingRequests: 3,
      limitRequests: 10,
      remainingTokens: 0,
      limitTokens: 1_000,
      resetAtMs: now + 60_000,
    },
    now,
  ),
  true,
);
assert.equal(claimTier1Slot(tokenExhaustedNode, now, model), false, 'an explicitly exhausted token quota blocks admission');
const recoveredCapacity = tier1CapacityPrediction(tokenExhaustedNode, now + 60_001);
assert.equal(recoveredCapacity?.remainingTokens, null);
assert.equal(recoveredCapacity?.confidence, 0, 'quota recovery returns capacity to unknown until a fresh report arrives');

__resetTier1StateForTests();
__resetTier1CapacityForTests();
const quotaGroupNodes = [
  {
    id: 'quota-group-key-a',
    tier: 'tier-1',
    provider: 'quota-group-provider',
    baseUrl: 'https://quota-group.example/v1',
    quotaGroup: 'shared-account-rpm',
    protocol: 'openai',
    surfaces: ['chat_completions'],
    models: { [model]: 'physical-shared-model' },
  },
  {
    id: 'quota-group-key-b',
    tier: 'tier-1',
    provider: 'quota-group-provider',
    baseUrl: 'https://quota-group.example/v1',
    quotaGroup: 'shared-account-rpm',
    protocol: 'openai',
    surfaces: ['chat_completions'],
    models: { [model]: 'physical-shared-model' },
  },
];
const quotaGroupSeed = makeTier1ReleaseToken(quotaGroupNodes[0], model);
assert.equal(
  recordTier1QuotaReport(quotaGroupNodes[0].id, { remainingRequests: 1, limitRequests: 10, resetAtMs: now + 60_000 }, now, quotaGroupSeed),
  true,
);
const quotaGroupPrediction = tier1CapacityPredictions(quotaGroupNodes, now, model);
assert.equal(quotaGroupPrediction.get(quotaGroupNodes[0].id), quotaGroupPrediction.get(quotaGroupNodes[1].id));
assert.equal(quotaGroupPrediction.get(quotaGroupNodes[0].id)?.remainingRequests, 1);
assert.equal(claimTier1Slot(quotaGroupNodes[0], now, model), true);
const quotaGroupReservation = makeTier1ReleaseToken(quotaGroupNodes[0], model);
const reservedQuotaGroupPrediction = tier1CapacityPrediction(quotaGroupNodes[1], now, model);
assert.equal(reservedQuotaGroupPrediction?.remainingRequests, 1, 'provider-reported remaining requests stay distinct from local reservations');
assert.equal(reservedQuotaGroupPrediction?.estimatedAvailableRequests, 0, 'a shared domain reservation is deducted once for every member');
assert.equal(reservedQuotaGroupPrediction?.reservedRequests, 1);
assert.equal(claimTier1Slot(quotaGroupNodes[1], now, model), false, 'another key cannot pass an exhausted shared request quota');
releaseTier1Slot(quotaGroupNodes[0].id, quotaGroupReservation);
assert.equal(isTier1CandidateEligible(quotaGroupNodes[1], { model, protocol: 'openai', surface: 'chat_completions' }, now), true);
assert.equal(claimTier1Slot(quotaGroupNodes[1], now, model), true);
const reportedQuotaGroupReservation = makeTier1ReleaseToken(quotaGroupNodes[1], model);
assert.equal(
  recordTier1QuotaReport(
    quotaGroupNodes[1].id,
    { remainingRequests: 0, limitRequests: 10, resetAtMs: now + 60_000 },
    now,
    reportedQuotaGroupReservation,
  ),
  true,
);
releaseTier1Slot(quotaGroupNodes[1].id, reportedQuotaGroupReservation);
assert.equal(
  isTier1CandidateEligible(quotaGroupNodes[0], { model, protocol: 'openai', surface: 'chat_completions' }, now),
  false,
  'a request reported by the provider is not refunded when its lease releases',
);

const modelScopedQuotaNode = {
  ...quotaGroupNodes[0],
  id: 'quota-group-model-scopes',
  quotaGroup: 'shared-account-rpm',
  models: { 'logical-a': 'physical-a', 'logical-b': 'physical-b' },
  physicalModelQuotaGroups: { 'physical-a': 'model-a-rpm', 'physical-b': 'model-b-rpm' },
};
const modelQuotaSeed = makeTier1ReleaseToken(modelScopedQuotaNode, 'logical-a');
assert.equal(
  recordTier1QuotaReport(modelScopedQuotaNode.id, { remainingRequests: 0, limitRequests: 10, resetAtMs: now + 60_000 }, now, modelQuotaSeed),
  true,
);
assert.notEqual(
  tier1CapacityPrediction(modelScopedQuotaNode, now, 'logical-a')?.quotaDomainId,
  tier1CapacityPrediction(modelScopedQuotaNode, now, 'logical-b')?.quotaDomainId,
  'physical model quota groups must create independent capacity domains',
);
assert.equal(isTier1CandidateEligible(modelScopedQuotaNode, { model: 'logical-a', protocol: 'openai', surface: 'chat_completions' }, now), false);
assert.equal(
  isTier1CandidateEligible(modelScopedQuotaNode, { model: 'logical-b', protocol: 'openai', surface: 'chat_completions' }, now),
  true,
  'a quota exhausted for one physical model does not block another configured quota domain',
);

__resetTier1StateForTests();
const retryAfterQuotaNodes = quotaGroupNodes.map((node) => ({ ...node, id: `${node.id}-retry` }));
assert.equal(recordTier1QuotaRetryAfter(retryAfterQuotaNodes[0], model, 5_000, now), true);
assert.equal(
  isTier1CandidateEligible(retryAfterQuotaNodes[1], { model, protocol: 'openai', surface: 'chat_completions' }, now),
  false,
  'a trusted quota Retry-After applies across the explicitly shared quota domain',
);
assert.equal(
  isTier1CandidateEligible(retryAfterQuotaNodes[1], { model, protocol: 'openai', surface: 'chat_completions' }, now + 5_001),
  true,
  'the shared quota domain reopens after the trusted Retry-After expires',
);

recordCapacityObservation(sharedQuotaNodes[0], { outcome: 'success', consumedTokens: 100, elapsedMs: 1_000 }, now);
const observedPrediction = tier1CapacityPrediction(sharedQuotaNodes[0], now);
assert.equal(observedPrediction?.observedSuccessRate, 1);
assert.equal(observedPrediction?.observedRequestThroughput, 1);
assert.equal(observedPrediction?.observedTokenThroughput, 100);
assert.ok(observedPrediction && observedPrediction.confidence > 0);

__resetTier1StateForTests();
__resetTier1CapacityForTests();
const reservationNode = {
  id: 'quota-reservation-current-request',
  tier: 'tier-1',
  provider: 'test-provider',
  protocol: 'openai',
  surfaces: ['chat_completions'],
  models: { [model]: 'upstream' },
};
const reservationAccount = getTier1Account(reservationNode.id);
reservationAccount.quotaRemainingRequests = 10;
assert.equal(claimTier1Slot(reservationNode, now, model), true);
const currentReservation = makeTier1ReleaseToken(reservationNode, model);
assert.equal(claimTier1Slot(reservationNode, now, model), true);
const peerReservation = makeTier1ReleaseToken(reservationNode, model);
assert.equal(reservationAccount.quotaRemainingRequests, 8);
assert.equal(reservationAccount.quotaReservedInFlight, 2);
assert.equal(reservationAccount.quotaUnreportedInFlight, 2);
assert.equal(
  recordTier1QuotaReport(reservationNode.id, { remainingRequests: 9, limitRequests: 10, resetAtMs: now + 60_000 }, now, currentReservation),
  true,
);
assert.equal(currentReservation.quotaReported, true);
assert.equal(reservationAccount.quotaRemainingRequests, 8, 'only the peer request without a quota report remains reserved');
assert.equal(reservationAccount.quotaUnreportedInFlight, 1);
releaseTier1Slot(reservationNode.id, currentReservation);
assert.equal(reservationAccount.quotaRemainingRequests, 8, 'a reported request is not refunded when a stream is interrupted or cancelled');
assert.equal(reservationAccount.quotaReservedInFlight, 1);
assert.equal(reservationAccount.quotaUnreportedInFlight, 1);
recordTier1QuotaReport(reservationNode.id, { remainingRequests: 8, limitRequests: 10, resetAtMs: now + 60_000 }, now, peerReservation);
assert.equal(reservationAccount.quotaRemainingRequests, 8, 'a later peer report must not subtract already reported requests again');
assert.equal(reservationAccount.quotaUnreportedInFlight, 0);
settleTier1Quota(reservationNode.id, peerReservation, 0);
releaseTier1Slot(reservationNode.id, peerReservation);
assert.equal(reservationAccount.quotaRemainingRequests, 8);
assert.equal(reservationAccount.quotaReservedInFlight, 0);

__resetTier1StateForTests();
const neutralReservationNode = { ...reservationNode, id: 'quota-reservation-neutral-release' };
const neutralReservationAccount = getTier1Account(neutralReservationNode.id);
neutralReservationAccount.quotaRemainingRequests = 10;
assert.equal(claimTier1Slot(neutralReservationNode, now, model), true);
const neutralCurrentReservation = makeTier1ReleaseToken(neutralReservationNode, model);
assert.equal(claimTier1Slot(neutralReservationNode, now, model), true);
const neutralPeerReservation = makeTier1ReleaseToken(neutralReservationNode, model);
releaseTier1Slot(neutralReservationNode.id, neutralCurrentReservation);
settleTier1Quota(neutralReservationNode.id, neutralCurrentReservation, 0);
assert.equal(neutralReservationAccount.quotaReservedInFlight, 1, 'a released lease cannot settle or consume a peer reservation');
assert.equal(neutralReservationAccount.quotaUnreportedInFlight, 1);
assert.equal(neutralReservationAccount.quotaRemainingRequests, 9);
assert.equal(neutralReservationAccount.quotaUnreportedInFlight, 1);
recordTier1QuotaReport(
  neutralReservationNode.id,
  { remainingRequests: 10, limitRequests: 10, resetAtMs: now + 60_000 },
  now,
  neutralCurrentReservation,
);
assert.equal(neutralReservationAccount.quotaRemainingRequests, 9, 'neutral release removes its reservation before a fresh report');
releaseTier1Slot(neutralReservationNode.id, neutralPeerReservation);
assert.equal(neutralReservationAccount.quotaRemainingRequests, 10);
assert.equal(neutralReservationAccount.quotaUnreportedInFlight, 0);

__resetTier1StateForTests();
const settledReservationNode = { ...reservationNode, id: 'quota-reservation-settled-without-report' };
const settledReservationAccount = getTier1Account(settledReservationNode.id);
settledReservationAccount.quotaRemainingRequests = 10;
assert.equal(claimTier1Slot(settledReservationNode, now, model), true);
const settledReservation = makeTier1ReleaseToken(settledReservationNode, model);
settleTier1Quota(settledReservationNode.id, settledReservation, 0);
assert.equal(settledReservationAccount.quotaUnreportedInFlight, 0);
assert.equal(settledReservationAccount.quotaRemainingRequests, 9);
releaseTier1Slot(settledReservationNode.id, settledReservation);
assert.equal(settledReservationAccount.quotaRemainingRequests, 9, 'settled reservations are not refunded');

__resetTier1StateForTests();
const legacyTokenNode = { ...reservationNode, id: 'quota-reservation-legacy-token' };
const legacyTokenAccount = getTier1Account(legacyTokenNode.id);
legacyTokenAccount.quotaRemainingRequests = 2;
legacyTokenAccount.quotaRemainingTokens = 20;
assert.equal(claimTier1Slot(legacyTokenNode, now, model), true);
const abortedLegacyToken = makeTier1ReleaseToken(legacyTokenNode.id, model);
assert.equal(releaseTier1Slot(legacyTokenNode.id, abortedLegacyToken), true);
assert.equal(legacyTokenAccount.quotaRemainingRequests, 2, 'legacy account-id tokens restore the matching quota reservation');
assert.equal(claimTier1Slot(legacyTokenNode, now, model), true);
const settledLegacyToken = makeTier1ReleaseToken(legacyTokenNode.id, model);
settleTier1Quota(legacyTokenNode.id, settledLegacyToken, 5);
releaseTier1Slot(legacyTokenNode.id, settledLegacyToken);
assert.equal(legacyTokenAccount.quotaRemainingRequests, 1, 'legacy account-id tokens keep a settled request consumed');
assert.equal(legacyTokenAccount.quotaRemainingTokens, 15, 'legacy account-id tokens settle the observed token usage');
assert.equal(legacyTokenAccount.quotaReservedInFlight, 0);
assert.equal(legacyTokenAccount.quotaUnreportedInFlight, 0);
assert.equal(claimTier1Slot(legacyTokenNode, now, model), true, 'a legacy-token settlement leaves the next request reservation consistent');
const legacyCleanupToken = makeTier1ReleaseToken(legacyTokenNode, model);
releaseTier1Slot(legacyTokenNode.id, legacyCleanupToken);
assert.equal(legacyTokenAccount.quotaRemainingRequests, 1);

__resetTier1StateForTests();
__resetTier1CapacityForTests();
const tokenReservationNode = {
  id: 'quota-token-reservation',
  tier: 'tier-1',
  provider: 'quota-token-provider',
  baseUrl: 'https://quota-token.example/v1',
  quotaGroup: 'token-reservation-domain',
  protocol: 'openai',
  surfaces: ['chat_completions'],
  models: { [model]: 'token-physical-model' },
};
function primeQuotaDomain(node, signal, timestamp) {
  assert.equal(claimTier1Slot(node, timestamp, model), true, 'an unknown quota domain can accept its first request');
  const reportReservation = makeTier1ReleaseToken(node, model);
  markTier1QuotaDispatched(reportReservation);
  assert.equal(recordTier1QuotaReport(node.id, signal, timestamp, reportReservation), true);
  releaseTier1Slot(node.id, reportReservation);
}
assert.equal(claimTier1Slot(tokenReservationNode, now, model), true);
const initialTokenQuotaReservation = makeTier1ReleaseToken(tokenReservationNode, model);
markTier1QuotaDispatched(initialTokenQuotaReservation);
assert.equal(
  recordTier1QuotaReport(
    tokenReservationNode.id,
    {
      remainingRequests: 10,
      limitRequests: 10,
      remainingTokens: 1_000,
      limitTokens: 1_000,
      resetAtMs: now + 60_000,
    },
    now,
    initialTokenQuotaReservation,
  ),
  true,
);
releaseTier1Slot(tokenReservationNode.id, initialTokenQuotaReservation);
assert.equal(claimTier1Slot(tokenReservationNode, now, model, null, 100), true);
const firstConcurrentQuotaReservation = makeTier1ReleaseToken(tokenReservationNode, model);
assert.equal(claimTier1Slot(tokenReservationNode, now, model, null, 100), true);
const secondConcurrentQuotaReservation = makeTier1ReleaseToken(tokenReservationNode, model);
settleTier1Quota(tokenReservationNode.id, firstConcurrentQuotaReservation, 0);
releaseTier1Slot(tokenReservationNode.id, firstConcurrentQuotaReservation);
let concurrentQuotaPrediction = tier1CapacityPrediction(tokenReservationNode, now, model);
assert.equal(concurrentQuotaPrediction?.reservedRequests, 1, 'settlement and release finalize a request reservation only once');
assert.equal(concurrentQuotaPrediction?.reservedTokens, 100, 'settlement and release finalize a token reservation only once');
releaseTier1Slot(tokenReservationNode.id, secondConcurrentQuotaReservation);
concurrentQuotaPrediction = tier1CapacityPrediction(tokenReservationNode, now, model);
assert.equal(concurrentQuotaPrediction?.reservedTokens, 0, 'a second pre-dispatch release only releases its own reservation');
assert.equal(claimTier1Slot(tokenReservationNode, now, model, null, 300), true);
const tokenReservation = makeTier1ReleaseToken(tokenReservationNode, model);
let tokenPrediction = tier1CapacityPrediction(tokenReservationNode, now, model);
assert.equal(tokenPrediction?.remainingTokens, 1_000, 'provider-reported tokens remain distinct from local estimates');
assert.equal(tokenPrediction?.estimatedAvailableTokens, 700, 'known max output tokens are reserved from available capacity');
assert.equal(tokenPrediction?.reservedTokens, 300);
markTier1QuotaDispatched(tokenReservation);
assert.equal(
  recordTier1QuotaReport(
    tokenReservationNode.id,
    {
      remainingRequests: 9,
      limitRequests: 10,
      remainingTokens: 800,
      limitTokens: 1_000,
      resetAtMs: now + 60_000,
    },
    now + 1,
    tokenReservation,
  ),
  true,
);
settleTier1Quota(tokenReservationNode.id, tokenReservation, 200);
releaseTier1Slot(tokenReservationNode.id, tokenReservation);
tokenPrediction = tier1CapacityPrediction(tokenReservationNode, now + 1, model);
assert.equal(tokenPrediction?.remainingTokens, 800, 'a quota report is authoritative over later usage settlement');
assert.equal(tokenPrediction?.estimatedAvailableTokens, 800, 'the same token consumption is not deducted twice');
assert.equal(tokenPrediction?.reservedTokens, 0);

assert.equal(claimTier1Slot(tokenReservationNode, now + 2, model, null, 300), true);
const preDispatchTokenReservation = makeTier1ReleaseToken(tokenReservationNode, model);
assert.equal(tier1CapacityPrediction(tokenReservationNode, now + 2, model)?.estimatedAvailableTokens, 500);
releaseTier1Slot(tokenReservationNode.id, preDispatchTokenReservation);
assert.equal(
  tier1CapacityPrediction(tokenReservationNode, now + 2, model)?.estimatedAvailableTokens,
  800,
  'a pre-dispatch release returns its token reservation exactly once',
);

assert.equal(claimTier1Slot(tokenReservationNode, now + 3, model), true);
const uncertainTokenReservation = makeTier1ReleaseToken(tokenReservationNode, model);
markTier1QuotaDispatched(uncertainTokenReservation);
settleTier1Quota(tokenReservationNode.id, uncertainTokenReservation, null);
releaseTier1Slot(tokenReservationNode.id, uncertainTokenReservation);
assert.equal(
  isTier1CandidateEligible(tokenReservationNode, { model, protocol: 'openai', surface: 'chat_completions' }, now + 4),
  false,
  'an unsettled dispatched request cannot leave known token capacity looking available',
);
assert.equal(
  recordTier1QuotaReport(
    tokenReservationNode.id,
    { remainingTokens: 700, limitTokens: 1_000, resetAtMs: now + 60_000 },
    now + 4,
    uncertainTokenReservation,
  ),
  true,
);
assert.equal(
  isTier1CandidateEligible(tokenReservationNode, { model, protocol: 'openai', surface: 'chat_completions' }, now + 5),
  true,
  'a newer provider report resolves uncertainty after an incomplete dispatch',
);

__resetTier1StateForTests();
__resetTier1CapacityForTests();
const orderedQuotaNode = { ...tokenReservationNode, id: 'quota-report-order', quotaGroup: 'ordered-quota-domain' };
primeQuotaDomain(
  orderedQuotaNode,
  {
    remainingRequests: 10,
    limitRequests: 10,
    remainingTokens: 1_000,
    limitTokens: 1_000,
    resetAtMs: now + 60_000,
  },
  now,
);
assert.equal(claimTier1Slot(orderedQuotaNode, now, model, null, 100), true);
const earlierQuotaFeedback = makeTier1ReleaseToken(orderedQuotaNode, model);
markTier1QuotaDispatched(earlierQuotaFeedback);
assert.equal(claimTier1Slot(orderedQuotaNode, now, model, null, 100), true);
const laterQuotaFeedback = makeTier1ReleaseToken(orderedQuotaNode, model);
markTier1QuotaDispatched(laterQuotaFeedback);
assert.equal(
  recordTier1QuotaReport(
    orderedQuotaNode.id,
    { remainingRequests: 8, limitRequests: 10, remainingTokens: 800, limitTokens: 1_000 },
    now + 2,
    laterQuotaFeedback,
  ),
  true,
);
assert.equal(
  recordTier1QuotaReport(
    orderedQuotaNode.id,
    { remainingRequests: 9, limitRequests: 10, remainingTokens: 900, limitTokens: 1_000 },
    now + 3,
    earlierQuotaFeedback,
  ),
  false,
  'an older reservation cannot overwrite a later quota report',
);
assert.equal(tier1CapacityPrediction(orderedQuotaNode, now + 3, model)?.reportedRemainingTokens, 800);
releaseTier1Slot(orderedQuotaNode.id, earlierQuotaFeedback);
releaseTier1Slot(orderedQuotaNode.id, laterQuotaFeedback);

__resetTier1StateForTests();
const orderedAccountNode = { ...tokenReservationNode, id: 'quota-account-report-order', quotaGroup: undefined };
const orderedAccountId = orderedAccountNode.id;
const laterAccountFeedback = {
  accountId: orderedAccountId,
  modelId: model,
  released: false,
  settled: false,
  quotaReserved: 0,
  quotaReported: false,
  quotaAccountState: true,
  quotaReservationSequence: 12,
};
const earlierAccountFeedback = { ...laterAccountFeedback, quotaReservationSequence: 11 };
assert.equal(recordTier1QuotaReport(orderedAccountId, { remainingRequests: 8, remainingTokens: 800 }, now + 4, laterAccountFeedback), true);
assert.equal(
  recordTier1QuotaReport(orderedAccountId, { remainingRequests: 9, remainingTokens: 900 }, now + 5, earlierAccountFeedback),
  false,
  'an older reservation cannot overwrite the account quota projection',
);
assert.equal(getTier1Account(orderedAccountId).quotaReportedRemainingRequests, 8);
assert.equal(getTier1Account(orderedAccountId).quotaReportedRemainingTokens, 800);

__resetTier1StateForTests();
__resetTier1CapacityForTests();
const quotaTrendNode = { ...tokenReservationNode, id: 'quota-capacity-trend', quotaGroup: undefined };
const quotaTrendFeedback = {
  accountId: quotaTrendNode.id,
  modelId: model,
  released: false,
  settled: false,
  quotaReserved: 0,
  quotaReported: false,
  quotaDomainId: quotaTrendNode.id,
  quotaAccountState: true,
};
assert.equal(
  recordTier1QuotaReport(quotaTrendNode.id, { remainingTokens: 1_000, limitTokens: 2_000, resetAtMs: now + 60_000 }, now, quotaTrendFeedback),
  true,
);
recordCapacityObservation(quotaTrendNode, { outcome: 'success', consumedTokens: 100, elapsedMs: 1_000 }, now + 5_000, model);
assert.equal(
  recordTier1QuotaReport(
    quotaTrendNode.id,
    { remainingTokens: 1_050, limitTokens: 2_000, resetAtMs: now + 60_000 },
    now + 10_000,
    quotaTrendFeedback,
  ),
  true,
);
recordCapacityObservation(quotaTrendNode, { outcome: 'success', consumedTokens: 100, elapsedMs: 1_000 }, now + 10_000, model);
const quotaTrendPrediction = tier1CapacityPrediction(quotaTrendNode, now + 10_000, model);
assert.equal(quotaTrendPrediction?.reportedRemainingTokens, 1_050);
assert.equal(quotaTrendPrediction?.observedRequestLatencyMs, 1_000, 'request latency remains a direct per-request observation');
assert.equal(quotaTrendPrediction?.observedTokenRecoveryRate, 5);
assert.ok((quotaTrendPrediction?.observedTokenConsumptionRate ?? 0) > (quotaTrendPrediction?.observedTokenRecoveryRate ?? 0));
assert.ok((quotaTrendPrediction?.estimatedTimeToExhaustMs ?? 0) > 0);
assert.ok((quotaTrendPrediction?.sustainableTokenThroughput ?? 0) > 0);
assert.ok(estimatedCapacityFactor(quotaTrendPrediction) > 1, 'quota trend modifies the existing capacity score factor');

for (const [label, initialResetAt, elapsedAfterInitialReport] of [
  ['window reset', now + 1_000, 1_001],
  ['stale report expiry', 0, 5 * 60_000 + 1],
]) {
  __resetTier1StateForTests();
  __resetTier1CapacityForTests();
  const fallbackNode = { ...quotaTrendNode, id: `quota-reset-fallback-${label.replaceAll(' ', '-')}` };
  const fallbackReportToken = {
    accountId: fallbackNode.id,
    modelId: model,
    released: false,
    settled: false,
    quotaReserved: 0,
    quotaReported: false,
    quotaDomainId: fallbackNode.id,
    quotaAccountState: true,
  };
  const firstResetAt = initialResetAt > 0 ? initialResetAt : undefined;
  assert.equal(
    recordTier1QuotaReport(
      fallbackNode.id,
      { remainingTokens: 100, limitTokens: 100, ...(firstResetAt ? { resetAtMs: firstResetAt } : {}) },
      now,
      fallbackReportToken,
    ),
    true,
  );
  const refreshAt = now + elapsedAfterInitialReport;
  assert.equal(tier1CapacityPrediction(fallbackNode, refreshAt, model)?.reportedRemainingTokens, null);
  assert.equal(
    recordTier1QuotaReport(fallbackNode.id, { remainingTokens: 50, limitTokens: 100, resetAtMs: refreshAt + 60_000 }, refreshAt + 1),
    true,
  );
  const refreshedPrediction = tier1CapacityPrediction(fallbackNode, refreshAt + 1, model);
  assert.equal(refreshedPrediction?.reportedRemainingTokens, 50, `${label} allows fresh account fallback quota`);
  assert.equal(refreshedPrediction?.estimatedAvailableTokens, 50, `${label} keeps new capacity in the scheduler projection`);
}

const inferenceDispatchSource = readFileSync(new URL('../apps/gateway/attempt/inference-dispatch.ts', import.meta.url), 'utf8');
const generationDispatchSource = readFileSync(new URL('../apps/gateway/attempt/generation-dispatch.ts', import.meta.url), 'utf8');
const currentReservationReport = /recordTier1QuotaReport\(node\.id, quotaFromCenter\(upstream\.headers\), Date\.now\(\), c\.tier1ReleaseToken\)/;
assert.match(inferenceDispatchSource, currentReservationReport, 'streaming inference success must exclude its current in-flight reservation');
assert.match(generationDispatchSource, currentReservationReport, 'generation success must exclude its current in-flight reservation');
const anyQuotaReport = /recordTier1QuotaReport\(node\.id, quotaFromCenter\(upstream\.headers\)(?:, Date\.now\(\), c\.tier1ReleaseToken)?\)/;
assert.match(
  inferenceDispatchSource,
  new RegExp(`recordOutcome\\(state, node, classified,[\\s\\S]{0,400}?${anyQuotaReport.source}`),
  'inference failures must reconcile after settle or release',
);
assert.match(
  generationDispatchSource,
  new RegExp(`recordOutcome\\(state, node, classification,[\\s\\S]{0,400}?${anyQuotaReport.source}`),
  'generation failures must reconcile after settle or release',
);
assert.match(
  inferenceDispatchSource,
  new RegExp(`hedgeLoserOutcome\\(c, node, 'center_headers'\\)[\\s\\S]{0,240}?${anyQuotaReport.source}`),
  'hedge loser responses must reconcile after their reservation is released',
);
assert.match(
  inferenceDispatchSource,
  new RegExp(`classifyClientAbort\\(\\), c,[\\s\\S]{0,320}?${anyQuotaReport.source}`),
  'client abort after upstream dispatch must reconcile the provider report',
);
for (let i = 0; i < TIER1_TTFT_CONFIDENCE_SAMPLES; i++) {
  assert.equal(recordTier1Ttft('baseline', model, 900), true);
}
assert.equal(recordTier1Ttft('warming', model, 1_800), true);
const oneSampleScore = calculateTier1Score(nodes[1], model, nodes);
assert.equal(recordTier1QuotaSignal('baseline', { remainingRatio: 0, resetAtMs: now + 60_000 }, now), true);
assert.equal(tier1QuotaState('baseline', now), 'exhausted_until');
assert.ok(oneSampleScore > 1_000, 'observed slow node should have a bounded TTFT penalty');
for (let i = 1; i < TIER1_TTFT_CONFIDENCE_SAMPLES; i++) {
  assert.equal(recordTier1Ttft('warming', model, 1_800), true);
}
const matureScore = calculateTier1Score(nodes[1], model, nodes);
assert.ok(matureScore > oneSampleScore, 'one slow sample must not penalize a new free key as strongly as established evidence');
__resetTier1StateForTests();

__resetTier1AffinityForTests();
let affinityReads = 0;
const affinityKV = {
  async get() {
    affinityReads++;
    return 'sticky-key';
  },
  async put() {},
};
const sessionId = 'free-cost-guard-session-123456';
const costGuardedEnv = { AIG_COST_GUARDS: 'true', TIER1_AFFINITY: affinityKV };
assert.equal(await readTier1Affinity(costGuardedEnv, sessionId), undefined);
assert.equal(affinityReads, 0, 'disabled affinity must consume no KV reads');
const explicitlyDisabledEnv = { AIG_AFFINITY_WRITE: '0', TIER1_AFFINITY: affinityKV };
assert.equal(await readTier1Affinity(explicitlyDisabledEnv, sessionId), undefined);
assert.equal(affinityReads, 0, 'explicitly disabled affinity also consumes no KV reads');
const explicitlyEnabledEnv = { ...costGuardedEnv, AIG_AFFINITY_WRITE: '1' };
assert.equal(await readTier1Affinity(explicitlyEnabledEnv, sessionId), 'sticky-key');
assert.equal(await readTier1Affinity(explicitlyEnabledEnv, sessionId), 'sticky-key');
assert.equal(affinityReads, 1, 'enabled affinity reuses the isolate cache');
__resetTier1AffinityForTests();

__resetTier1StateForTests();
const routingModel = 'free-p2c';
const routingNodes = ['peer-a', 'preferred', 'peer-b'].map((id) => ({
  id,
  tier: 'tier-1',
  provider: 'test-provider',
  protocol: 'openai',
  surfaces: ['chat_completions'],
  baseUrl: 'https://provider.test',
  credential: 'test',
  priority: 1,
  models: { [routingModel]: 'upstream-free-p2c' },
}));
for (const [id, ttft] of [
  ['peer-a', 100],
  ['preferred', 12_000],
  ['peer-b', 200],
]) {
  for (let i = 0; i < TIER1_TTFT_CONFIDENCE_SAMPLES; i++) recordTier1Ttft(id, routingModel, ttft);
}
const routeRequest = { model: routingModel, protocol: 'openai', surface: 'chat_completions', bodyChars: 100 };
assert.equal(hasAtLeastTwoSupportedNodes([routingNodes[0], routingNodes[1]], routeRequest), true);
assert.equal(hasAtLeastTwoSupportedNodes([routingNodes[0]], routeRequest), false);
const unreadTier1Node = { ...routingNodes[0], id: 'tier1-unread-candidate' };
Object.defineProperty(unreadTier1Node, 'protocol', {
  get() {
    throw new Error('candidate scan must stop after finding two supported nodes');
  },
});
assert.equal(hasAtLeastTwoSupportedNodes([routingNodes[0], routingNodes[1], unreadTier1Node], routeRequest), true);
const requestHandlerSource = readFileSync(new URL('../apps/gateway/request-handler.ts', import.meta.url), 'utf8');
assert.match(
  requestHandlerSource,
  /const candidateSessionId = limits\.tier1AffinityWrite \? resolveTier1SessionId\(request, env\) : null;\s*const sessionId = candidateSessionId && hasAtLeastTwoSupportedNodes\(tiers\[1\], reqDescriptor\)/,
  'Tier 1 affinity must skip the supported-node scan when disabled or missing a session ID',
);
for (const [rngValue, expected] of [
  [0, 'peer-a'],
  [0.99999, 'peer-b'],
]) {
  const pick = pickTier1Candidate(routingNodes, routeRequest, new Set(), {
    affinityAccountId: 'preferred',
    evaluateAffinity: true,
    rng: () => rngValue,
  });
  assert.equal(pick?.node?.id, expected, 'P2C must choose the deterministic eligible peer');
  assert.equal(pick?.escapedFromAffinity, true);
}
assert.equal(affinityShouldEscape(120, 100), false, 'affinity remains stable at the exact escape threshold');
assert.equal(affinityShouldEscape(120.01, 100), true, 'affinity escapes after the quality gap exceeds the stability threshold');
const unmappedNode = { ...routingNodes[0], id: 'tier1-no-physical-map', models: {} };
const mappedNode = { ...routingNodes[1], id: 'tier1-explicit-map' };
const identityNode = { ...routingNodes[2], id: 'tier1-identity-map', models: { [routingModel]: routingModel } };
const knownRoutingModels = new Set([routingModel]);
const eligibilityAt = Date.now();
let physicalModelLookupCount = 0;
const physicalModelNode = {
  ...mappedNode,
  id: 'tier1-physical-model-cooldown',
  models: new Proxy(mappedNode.models, {
    get(target, property, receiver) {
      if (property === routingModel) physicalModelLookupCount++;
      return Reflect.get(target, property, receiver);
    },
  }),
};
getTier1Account(physicalModelNode.id).upstreamModelCooldowns.set(mappedNode.models[routingModel], eligibilityAt + 1);
assert.equal(isTier1Eligible(physicalModelNode, routeRequest, eligibilityAt, knownRoutingModels), false);
assert.equal(physicalModelLookupCount, 1, 'eligibility must reuse the resolved physical model for cooldown checks');
const halfOpenCandidateNode = { ...mappedNode, id: 'tier1-half-open-candidate' };
const halfOpenCandidateAccount = getTier1Account(halfOpenCandidateNode.id);
const halfOpenCandidateModel = getTier1Model(halfOpenCandidateNode.id, routingModel);
halfOpenCandidateModel.failureState = TIER1_FAILURE_STATES.COOLDOWN;
halfOpenCandidateModel.cooldownUntil = eligibilityAt;
let candidateModelLookupCount = 0;
const halfOpenCandidateModels = halfOpenCandidateAccount.models;
halfOpenCandidateAccount.models = new Proxy(halfOpenCandidateModels, {
  get(target, property) {
    if (property === 'get') {
      return (modelId) => {
        if (modelId === routingModel) candidateModelLookupCount++;
        return target.get(modelId);
      };
    }
    return Reflect.get(target, property, target);
  },
});
assert.equal(isTier1Eligible(halfOpenCandidateNode, routeRequest, eligibilityAt, knownRoutingModels), true);
assert.equal(halfOpenCandidateModel.failureState, TIER1_FAILURE_STATES.COOLDOWN, 'availability eligibility must not transition recovery state');
assert.equal(candidateModelLookupCount, 1);
candidateModelLookupCount = 0;
assert.equal(isTier1CandidateEligible(halfOpenCandidateNode, routeRequest, eligibilityAt, knownRoutingModels), true);
assert.equal(candidateModelLookupCount, 1, 'candidate eligibility must reuse model state read for half-open transition');
assert.equal(halfOpenCandidateModel.failureState, TIER1_FAILURE_STATES.HALF_OPEN);
halfOpenCandidateAccount.models = halfOpenCandidateModels;
const sharedBaseline = tier1TtftBaseline(routingModel, routingNodes);
assert.equal(sharedBaseline, 200, 'odd TTFT sample counts must use the middle value');
const evenBaselineModel = 'free-p2c-even-baseline';
const evenBaselineNodes = ['even-peer-a', 'even-peer-b'].map((id) => ({
  ...routingNodes[0],
  id,
}));
for (const [node, ttft] of evenBaselineNodes.map((node, index) => [node, index === 0 ? 100 : 300])) {
  for (let i = 0; i < TIER1_TTFT_CONFIDENCE_SAMPLES; i++) recordTier1Ttft(node.id, evenBaselineModel, ttft);
}
assert.equal(tier1TtftBaseline(evenBaselineModel, evenBaselineNodes), 200, 'even TTFT sample counts must average the two middle values');
for (const node of routingNodes) {
  assert.equal(
    calculateTier1Score(node, routingModel, routingNodes, 1, eligibilityAt, sharedBaseline),
    calculateTier1Score(node, routingModel, routingNodes, 1, eligibilityAt),
  );
}
__resetAdaptiveConcurrencyForTests();
__resetTier1HeatForTests();
const heatCandidates = routingNodes.map((node, index) => ({ ...node, id: `heat-peer-${index}` }));
for (const accountId of ['heat-limited-a', 'heat-limited-b', 'heat-limited-c']) {
  recordTier1ProviderModelRateLimit('test-provider', 'upstream-free-p2c', accountId, eligibilityAt);
}
assert.equal(
  snapshotConcurrencyDomain('provider-model', providerModelConcurrencyId('test-provider', 'upstream-free-p2c'))?.softLimit,
  1,
  'a provider-model rate limit observed across independent credentials must constrain shared concurrency',
);
const sharedProviderHeatFactor = tier1ProviderModelHeatFactor('test-provider', 'upstream-free-p2c', eligibilityAt);
assert.equal(sharedProviderHeatFactor, 1.15, 'same provider/model candidates share one heat factor');
const heatBaseline = tier1TtftBaseline(routingModel, heatCandidates);
const expectedHeatAvailability = Math.min(
  ...heatCandidates.map((node) => calculateTier1Score(node, routingModel, heatCandidates, 1, eligibilityAt, heatBaseline, sharedProviderHeatFactor)),
);
assert.equal(
  tier1ModelAvailability(heatCandidates, routeRequest, eligibilityAt, knownRoutingModels),
  expectedHeatAvailability,
  'cached provider heat must preserve Tier 1 model availability scores',
);
const heatedPick = pickTier1Candidate(heatCandidates, routeRequest, new Set(), {
  knownModels: knownRoutingModels,
  now: eligibilityAt,
  rng: () => 0,
});
assert.equal(heatedPick?.node?.id, heatCandidates[0].id, 'provider heat must preserve deterministic P2C selection');
if (heatedPick?.node) releaseTier1Slot(heatedPick.node.id, heatedPick.releaseToken);
__resetTier1HeatForTests();
__resetAdaptiveConcurrencyForTests();
const halfOpenNode = { ...mappedNode, id: 'tier1-availability-half-open' };
const halfOpenState = getTier1Model(halfOpenNode.id, routingModel);
halfOpenState.failureState = TIER1_FAILURE_STATES.COOLDOWN;
halfOpenState.cooldownUntil = eligibilityAt;
halfOpenState.inFlight = 1;
assert.equal(tier1ModelAvailability([halfOpenNode], routeRequest, eligibilityAt, knownRoutingModels), Infinity);
assert.equal(pickTier1Candidate([halfOpenNode], routeRequest, new Set(), { now: eligibilityAt, knownModels: knownRoutingModels }), null);
halfOpenState.inFlight = 0;
assert.ok(Number.isFinite(tier1ModelAvailability([halfOpenNode], routeRequest, eligibilityAt, knownRoutingModels)));

assert.equal(isTier1Eligible(unmappedNode, routeRequest, eligibilityAt, knownRoutingModels), false);
assert.equal(tier1CountDispatchableNodes([unmappedNode], routeRequest, new Set(), eligibilityAt, knownRoutingModels), 0);
const limitedCountAt = Date.now();
const limitedCountTailNode = { ...mappedNode, id: 'tier1-limited-count-tail' };
const limitedCountTailModel = getTier1Model(limitedCountTailNode.id, routingModel);
limitedCountTailModel.failureState = TIER1_FAILURE_STATES.COOLDOWN;
limitedCountTailModel.cooldownUntil = limitedCountAt;
Object.defineProperty(limitedCountTailNode, 'protocol', {
  get() {
    throw new Error('capped counting must skip later Tier 1 eligibility checks');
  },
});
assert.equal(
  countRemainingDispatchableAttempts(
    { 1: [mappedNode, limitedCountTailNode], 2: [] },
    routeRequest,
    new Set(),
    { 1: 1, 2: 0 },
    1,
    0,
    1,
    knownRoutingModels,
  ),
  1,
  'attempt budgeting caps Tier 1 live counting at its useful ceiling',
);
assert.equal(limitedCountTailModel.failureState, TIER1_FAILURE_STATES.HALF_OPEN, 'capped counting preserves later recovery transitions');
const firstBooleanDispatchableNode = { ...mappedNode, id: 'tier1-boolean-first-dispatchable' };
const secondBooleanDispatchableNode = { ...mappedNode, id: 'tier1-boolean-second-dispatchable' };
const secondBooleanDispatchableState = getTier1Model(secondBooleanDispatchableNode.id, routingModel);
secondBooleanDispatchableState.failureState = TIER1_FAILURE_STATES.COOLDOWN;
secondBooleanDispatchableState.cooldownUntil = eligibilityAt;
Object.defineProperty(secondBooleanDispatchableNode, 'protocol', {
  get() {
    throw new Error('boolean dispatchability must skip eligibility checks after the first match');
  },
});
assert.equal(
  tier1HasDispatchableNode([firstBooleanDispatchableNode, secondBooleanDispatchableNode], routeRequest, new Set(), eligibilityAt, knownRoutingModels),
  true,
  'Tier 1 dispatchability must stop expensive eligibility checks after the first match',
);
assert.equal(
  secondBooleanDispatchableState.failureState,
  TIER1_FAILURE_STATES.HALF_OPEN,
  'later Tier 1 cooldowns still transition to half-open during the boolean scan',
);
assert.equal(pickTier1Candidate([unmappedNode], routeRequest, new Set(), { knownModels: knownRoutingModels }), null);
assert.equal(isTier1Eligible(identityNode, routeRequest, eligibilityAt, knownRoutingModels), true, 'explicit same-name mapping is valid');
const onlyMapped = pickTier1Candidate([unmappedNode, mappedNode], routeRequest, new Set(), { knownModels: knownRoutingModels });
assert.equal(onlyMapped?.node?.id, mappedNode.id, 'unmapped wildcard must not consume a physical attempt');
if (onlyMapped?.node) releaseTier1Slot(onlyMapped.node.id, onlyMapped.releaseToken);
const resetNode = { ...mappedNode, id: 'tier1-reset-window' };
const resetAt = eligibilityAt + 60_000;
recordTier1QuotaReport(resetNode.id, { remainingRequests: 0, resetAtMs: resetAt }, eligibilityAt);
recordTier1QuotaReport(resetNode.id, { remainingTokens: 5000, resetAtMs: resetAt }, resetAt - 1);
assert.equal(isTier1Eligible(resetNode, routeRequest, resetAt - 1, knownRoutingModels), false);
recordTier1QuotaReport(resetNode.id, { remainingTokens: 5000, resetAtMs: resetAt + 60_000 }, resetAt);
assert.equal(getTier1Account(resetNode.id).quotaRemainingRequests, null);
assert.equal(getTier1Account(resetNode.id).quotaRemainingTokens, 5000);
assert.equal(tier1CountDispatchableNodes([resetNode], routeRequest, new Set(), resetAt, knownRoutingModels), 1);
const restored = pickTier1Candidate([resetNode], routeRequest, new Set(), { now: resetAt, knownModels: knownRoutingModels });
assert.equal(restored?.node?.id, resetNode.id);
if (restored?.node) releaseTier1Slot(restored.node.id, restored.releaseToken);
recordTier1QuotaReport(resetNode.id, { remainingRequests: 0, resetAtMs: resetAt + 60_000 }, resetAt);
assert.equal(isTier1Eligible(resetNode, routeRequest, resetAt, knownRoutingModels), false);

__resetTier1StateForTests();

__resetKeyRpmForTests();
const authNow = Date.now();
recordAuthFailure('expired', authNow);
recordAuthFailure('recent', authNow + 10_000);
assert.deepEqual(admitAuthAttempt('expired', 1, authNow + 60_000), { ok: false, retryAfterSec: 1 });
assert.equal(hasTrackedAuthFailures(authNow + 60_001), true);
assert.equal(admitAuthAttempt('expired', 1, authNow + 60_001).ok, true);
assert.equal(admitAuthAttempt('recent', 1, authNow + 70_000).ok, false);
assert.equal(hasTrackedAuthFailures(authNow + 70_001), false);
recordAuthFailure('new', authNow + 70_002);
assert.equal(hasTrackedAuthFailures(authNow + 70_002), true);
assert.equal(admitAuthAttempt('new', 1, authNow + 70_003).ok, false);
clearAuthFailures('new');
assert.equal(hasTrackedAuthFailures(authNow + 70_003), false);
__resetKeyRpmForTests();

__resetAdaptiveConcurrencyForTests();
const concurrencyTestNow = 1_000_000;
const concurrencyTestScope = 'quota-domain';
const concurrencyTestId = 'credential-a';

for (let index = 0; index < 520; index++) {
  assert.equal(tryAcquireConcurrencySlot(concurrencyTestScope, concurrencyTestId, concurrencyTestNow), true, 'unknown capacity remains fail-open');
}
assert.equal(snapshotConcurrencyDomain(concurrencyTestScope, concurrencyTestId)?.softLimit, null, 'unknown capacity does not create a hard cap');
assert.equal(snapshotConcurrencyDomain(concurrencyTestScope, concurrencyTestId)?.active, 520);
for (let index = 0; index < 520; index++) releaseConcurrencySlot(concurrencyTestScope, concurrencyTestId, 'neutral', concurrencyTestNow + 1);

assert.equal(tryAcquireConcurrencySlot('node', 'configured', concurrencyTestNow, 2), true);
assert.equal(tryAcquireConcurrencySlot('node', 'configured', concurrencyTestNow, 2), true);
assert.equal(tryAcquireConcurrencySlot('node', 'configured', concurrencyTestNow, 2), false, 'configured hard limits remain enforced');
releaseConcurrencySlot('node', 'configured', 'neutral', concurrencyTestNow + 1);
releaseConcurrencySlot('node', 'configured', 'neutral', concurrencyTestNow + 1);

for (let index = 0; index < 8; index++)
  assert.equal(tryAcquireConcurrencySlot(concurrencyTestScope, concurrencyTestId, concurrencyTestNow + 2), true);
releaseConcurrencySlot(concurrencyTestScope, concurrencyTestId, 'failure', concurrencyTestNow + 3);
recordConcurrencyCongestion(concurrencyTestScope, concurrencyTestId, concurrencyTestNow + 3);
assert.equal(
  snapshotConcurrencyDomain(concurrencyTestScope, concurrencyTestId)?.softLimit,
  4,
  'explicit congestion halves the observed in-flight limit',
);
assert.equal(snapshotConcurrencyDomain(concurrencyTestScope, concurrencyTestId)?.congestionCount, 1);
assert.equal(snapshotConcurrencyDomain(concurrencyTestScope, concurrencyTestId)?.recoveryUntilMs, concurrencyTestNow + 3 + 60_000);
for (let index = 0; index < 7; index++) releaseConcurrencySlot(concurrencyTestScope, concurrencyTestId, 'neutral', concurrencyTestNow + 4);
assert.equal(snapshotConcurrencyDomain(concurrencyTestScope, concurrencyTestId)?.active, 0);
assert.equal(
  tryAcquireConcurrencySlot(concurrencyTestScope, concurrencyTestId, concurrencyTestNow + 5),
  true,
  'recovery admits below the learned limit',
);
releaseConcurrencySlot(concurrencyTestScope, concurrencyTestId, 'success', concurrencyTestNow + 5);
assert.equal(snapshotConcurrencyDomain(concurrencyTestScope, concurrencyTestId)?.softLimit, 4, 'recovery window prevents immediate increase');

for (let index = 0; index < 8; index++) {
  assert.equal(tryAcquireConcurrencySlot(concurrencyTestScope, concurrencyTestId, concurrencyTestNow + 70_000), true);
  releaseConcurrencySlot(concurrencyTestScope, concurrencyTestId, 'success', concurrencyTestNow + 70_001);
}
assert.equal(snapshotConcurrencyDomain(concurrencyTestScope, concurrencyTestId)?.softLimit, 5, 'stable successes increase the limit additively');

assert.equal(tryAcquireConcurrencySlot('model', 'model-a', concurrencyTestNow + 80_000), true);
releaseConcurrencySlot('model', 'model-a', 'success', concurrencyTestNow + 80_001, 100);
for (let index = 0; index < 3; index++) {
  assert.equal(tryAcquireConcurrencySlot('model', 'model-a', concurrencyTestNow + 80_002 + index), true);
  assert.equal(tryAcquireConcurrencySlot('model', 'model-a', concurrencyTestNow + 80_002 + index), true);
  releaseConcurrencySlot('model', 'model-a', 'success', concurrencyTestNow + 80_003 + index, 200);
  releaseConcurrencySlot('model', 'model-a', 'neutral', concurrencyTestNow + 80_003 + index);
}
assert.equal(snapshotConcurrencyDomain('model', 'model-a')?.softLimit, 1, 'sustained latency growth under concurrency reduces the limit');

recordConcurrencyDenial('provider', 'provider-a', concurrencyTestNow + 90_000);
assert.equal(snapshotConcurrencyDomain('provider', 'provider-a')?.denied, 1);
assert.equal(
  releaseConcurrencySlot(concurrencyTestScope, concurrencyTestId, 'failure', concurrencyTestNow + 90_001),
  false,
  'duplicate release cannot make active negative',
);
assert.equal(snapshotConcurrencyDomain('provider', 'provider-a')?.active, 0);

__resetAdaptiveConcurrencyForTests();
const trackedConcurrencyDomains = 1024;
for (let index = 0; index < trackedConcurrencyDomains; index++) {
  assert.equal(tryAcquireConcurrencySlot('node', `active-${index}`, concurrencyTestNow), true);
}
assert.equal(
  tryAcquireConcurrencySlot('node', 'untracked-overflow', concurrencyTestNow),
  false,
  'full state capacity must deny a lease that cannot be tracked',
);
assert.equal(
  releaseConcurrencySlot('node', 'untracked-overflow', 'neutral', concurrencyTestNow + 1),
  false,
  'a denied untracked lease must not be releasable',
);
for (let index = 0; index < trackedConcurrencyDomains; index++) {
  assert.equal(releaseConcurrencySlot('node', `active-${index}`, 'neutral', concurrencyTestNow + 1), true);
}
assert.equal(tryAcquireConcurrencySlot('node', 'after-release', concurrencyTestNow + 2), true, 'inactive domains remain evictable');
assert.equal(releaseConcurrencySlot('node', 'after-release', 'neutral', concurrencyTestNow + 3), true);
__resetAdaptiveConcurrencyForTests();

function simulateConcurrencyCapacity(id, capacity) {
  const scope = 'node';
  let now = concurrencyTestNow + 200_000;
  const initialBurst = capacity + 1;
  for (let index = 0; index < initialBurst; index++) {
    assert.equal(tryAcquireConcurrencySlot(scope, id, now), true, 'cold-start requests remain unconstrained without evidence');
  }
  releaseConcurrencySlot(scope, id, 'failure', now + 1);
  recordConcurrencyCongestion(scope, id, now + 1);
  for (let index = 0; index < capacity; index++) {
    assert.equal(releaseConcurrencySlot(scope, id, 'success', now + 2, 100), true);
  }

  let learnedLimit = snapshotConcurrencyDomain(scope, id)?.softLimit;
  assert.equal(learnedLimit, Math.max(1, Math.floor((capacity + 1) / 2)), 'overload contracts the learned limit by half');
  const firstRecoveryUntil = snapshotConcurrencyDomain(scope, id)?.recoveryUntilMs ?? 0;
  for (let index = 0; index < 8; index++) {
    assert.equal(tryAcquireConcurrencySlot(scope, id, now + 3), true);
    assert.equal(releaseConcurrencySlot(scope, id, 'success', firstRecoveryUntil - 1, 100), true);
  }
  assert.equal(snapshotConcurrencyDomain(scope, id)?.softLimit, learnedLimit, 'successes inside the recovery window do not increase the limit');

  now = firstRecoveryUntil + 1;
  let loadSteps = 0;
  let rampSuccesses = 0;
  while ((snapshotConcurrencyDomain(scope, id)?.softLimit ?? 0) <= capacity) {
    learnedLimit = snapshotConcurrencyDomain(scope, id)?.softLimit ?? 0;
    for (let index = 0; index < learnedLimit; index++) {
      assert.equal(tryAcquireConcurrencySlot(scope, id, now), true);
    }
    for (let index = 0; index < learnedLimit; index++) {
      assert.equal(releaseConcurrencySlot(scope, id, 'success', now, 100), true);
    }
    rampSuccesses += learnedLimit;
    now++;
    loadSteps++;
    assert.ok(loadSteps < 1_000, 'additive recovery must converge within a bounded synthetic load step');
  }

  const rampedLimit = snapshotConcurrencyDomain(scope, id)?.softLimit;
  assert.equal(rampedLimit, capacity + 1, 'stable samples ramp the controller to the synthetic service capacity boundary');
  for (let index = 0; index < rampedLimit; index++) {
    assert.equal(tryAcquireConcurrencySlot(scope, id, now), true);
  }
  releaseConcurrencySlot(scope, id, 'failure', now + 1);
  recordConcurrencyCongestion(scope, id, now + 1);
  for (let index = 1; index < rampedLimit; index++) {
    assert.equal(releaseConcurrencySlot(scope, id, 'success', now + 2, 100), true);
  }
  const contractedLimit = snapshotConcurrencyDomain(scope, id)?.softLimit;
  assert.equal(contractedLimit, Math.max(1, Math.floor((capacity + 1) / 2)), 'fault injection quickly contracts the limit');

  now = (snapshotConcurrencyDomain(scope, id)?.recoveryUntilMs ?? now) + 1;
  let recoverySuccesses = 0;
  let recoverySteps = 0;
  while ((snapshotConcurrencyDomain(scope, id)?.softLimit ?? 0) < capacity) {
    const target = snapshotConcurrencyDomain(scope, id)?.softLimit ?? 0;
    for (let index = 0; index < target; index++) assert.equal(tryAcquireConcurrencySlot(scope, id, now), true);
    for (let index = 0; index < target; index++) {
      assert.equal(releaseConcurrencySlot(scope, id, 'success', now, 100), true);
    }
    recoverySuccesses += target;
    now++;
    recoverySteps++;
    assert.ok(recoverySteps < 1_000, 'recovery after a fault must be gradual and bounded');
  }
  assert.equal(snapshotConcurrencyDomain(scope, id)?.softLimit, capacity, 'successful recovery restores capacity incrementally');
  return { capacity, rampSuccesses, recoverySuccesses, congestionCount: snapshotConcurrencyDomain(scope, id)?.congestionCount };
}

__resetAdaptiveConcurrencyForTests();
const lowCapacitySimulation = simulateConcurrencyCapacity('synthetic-low-capacity', 2);
const highCapacitySimulation = simulateConcurrencyCapacity('synthetic-high-capacity', 8);
assert.equal(lowCapacitySimulation.congestionCount, 2, 'the low-capacity scenario has only the injected overload signals');
assert.equal(highCapacitySimulation.congestionCount, 2, 'the high-capacity scenario has only the injected overload signals');
__resetAdaptiveConcurrencyForTests();

__resetTier1StateForTests();
const quotaConcurrencyNow = concurrencyTestNow + 1_000_000;
const quotaConcurrencyNodeA = {
  id: 'adaptive-quota-node-a',
  tier: 'tier-1',
  provider: 'adaptive-quota-provider',
  baseUrl: 'https://adaptive-quota.example/v1',
  protocol: 'openai',
  surfaces: ['chat'],
  models: { 'adaptive-logical-model': 'adaptive-physical-model' },
  quotaGroup: 'shared-adaptive-quota',
  credentialIdentity: 'credential-a',
};
const quotaConcurrencyNodeB = {
  ...quotaConcurrencyNodeA,
  id: 'adaptive-quota-node-b',
  credentialIdentity: 'credential-b',
};
const quotaLeaseA = tier1ConcurrencyLeases(quotaConcurrencyNodeA, 'adaptive-logical-model').find((lease) => lease.scope === 'quota-domain');
const quotaLeaseB = tier1ConcurrencyLeases(quotaConcurrencyNodeB, 'adaptive-logical-model').find((lease) => lease.scope === 'quota-domain');
assert.ok(quotaLeaseA && quotaLeaseB);
assert.equal(quotaLeaseA.id, quotaLeaseB.id, 'explicit quota groups share one adaptive concurrency domain across credentials');
recordConcurrencyCongestion('quota-domain', quotaLeaseA.id, quotaConcurrencyNow);
assert.equal(claimTier1Slot(quotaConcurrencyNodeA, quotaConcurrencyNow, 'adaptive-logical-model'), true);
const quotaConcurrencyToken = makeTier1ReleaseToken(quotaConcurrencyNodeA, 'adaptive-logical-model');
assert.equal(claimTier1Slot(quotaConcurrencyNodeB, quotaConcurrencyNow, 'adaptive-logical-model'), false);
assert.equal(
  snapshotConcurrencyDomain('quota-domain', quotaLeaseA.id)?.denied,
  1,
  'a denied integrated claim is recorded once even though earlier scope leases roll back',
);
for (const lease of tier1ConcurrencyLeases(quotaConcurrencyNodeA, 'adaptive-logical-model')) {
  assert.equal(snapshotConcurrencyDomain(lease.scope, lease.id)?.active, 1, `${lease.scope} has one active lease after peer rollback`);
}
assert.equal(releaseTier1Slot(quotaConcurrencyNodeA.id, quotaConcurrencyToken), true);
assert.equal(releaseTier1Slot(quotaConcurrencyNodeA.id, quotaConcurrencyToken), false, 'integrated release tokens are idempotent');
for (const lease of tier1ConcurrencyLeases(quotaConcurrencyNodeA, 'adaptive-logical-model')) {
  assert.equal(snapshotConcurrencyDomain(lease.scope, lease.id)?.active, 0, `${lease.scope} releases exactly once`);
}

__resetTier1StateForTests();
__resetAdaptiveConcurrencyForTests();
const lifecycleNow = concurrencyTestNow + 2_000_000;
const lifecycleModel = 'tier1-lifecycle-model';
const lifecycleNode = {
  id: 'tier1-lifecycle-node',
  tier: 'tier-1',
  provider: 'lifecycle-provider',
  baseUrl: 'https://lifecycle.example/v1',
  protocol: 'openai',
  surfaces: ['chat_completions'],
  models: { [lifecycleModel]: 'lifecycle-physical-model' },
};
function lifecycleContext(token) {
  const logger = { info() {}, debug() {}, error() {} };
  return {
    node: lifecycleNode,
    requestId: 'tier1-lifecycle-request',
    requestedModel: lifecycleModel,
    reqDescriptor: { route: 'openai_chat', model: lifecycleModel, protocol: 'openai', surface: 'chat_completions', bodyChars: 12 },
    state: { requestedModel: lifecycleModel, logger },
    logger,
    env: {},
    ctx: {
      waitUntil(promise) {
        promise.catch(() => {});
      },
    },
    attemptStartMs: lifecycleNow,
    attemptSettlement: { observedUsage: null, normalizedUsageReport: null, settled: false },
    tier1ReleaseToken: token,
    tier1UpdateAffinity: false,
    tier1Session: null,
    surface: 'chat_completions',
  };
}
for (const lifecycle of ['stream-complete', 'stream-interrupted', 'client-cancel']) {
  assert.equal(claimTier1Slot(lifecycleNode, lifecycleNow, lifecycleModel), true);
  const lifecycleToken = makeTier1ReleaseToken(lifecycleNode, lifecycleModel);
  markTier1QuotaDispatched(lifecycleToken);
  const lifecycleTrack = makeNodeStreamTrack(lifecycleContext(lifecycleToken), lifecycleNode, 25);
  if (lifecycle === 'stream-complete') {
    lifecycleTrack.onSuccess();
    lifecycleTrack.onStreamEnd('completed', { reason: null, durationMs: 25, chunkCount: 2, receivedBytes: 12, completionMarkerSeen: true });
  } else if (lifecycle === 'stream-interrupted') {
    lifecycleTrack.onAttemptUsage({ output_tokens: 2 }, 'failure');
    lifecycleTrack.onFailure();
    lifecycleTrack.onStreamEnd('interrupted', {
      reason: 'unexpected_eof',
      durationMs: 25,
      chunkCount: 1,
      receivedBytes: 6,
      completionMarkerSeen: false,
    });
  } else {
    lifecycleTrack.onNeutral();
  }
  assert.equal(tier1Accounts.get(lifecycleNode.id)?.inFlight, 0, `${lifecycle} releases the Tier 1 account lease`);
  for (const lease of tier1ConcurrencyLeases(lifecycleNode, lifecycleModel)) {
    assert.equal(snapshotConcurrencyDomain(lease.scope, lease.id)?.active, 0, `${lifecycle} releases ${lease.scope} exactly once`);
  }
}
__resetTier1StateForTests();
__resetAdaptiveConcurrencyForTests();

console.log('Free Tier 1 capacity, adaptive concurrency, 429 recovery, TTFT-confidence and auth-expiry contracts passed offline.');
