#!/usr/bin/env node
import assert from 'node:assert/strict';
import { observeUpstreamAttemptUsage, recordTokens } from '../apps/gateway/attempt/observability.ts';
import { recordOutcome } from '../apps/gateway/attempt/outcome.ts';
import { storeEdgeCacheResponse } from '../apps/gateway/cache/edge-cache.ts';
import gatewayWorker from '../apps/gateway/index.ts';
import { authorizeCredentials } from '../apps/gateway/policy/auth.ts';
import { authorizeModel, filterVisibleModels, getVisibleModelSet, resolveClientModel } from '../apps/gateway/policy/model-authz.ts';
import {
  buildModelFallbackPlan,
  buildModelFallbackRounds,
  getCachedModelFallbackPlan,
  hasModelFamilyFallback,
  pickNextModelPass,
} from '../apps/gateway/policy/model-fallback.ts';
import { TIER_ORDER } from '../apps/gateway/policy/router.ts';
import { preflight } from '../apps/gateway/preflight.ts';
import { __resetRetryBudgetForTests, snapshotRetryBudget } from '../apps/gateway/reliability/retry-budget.ts';
import { handleRequest } from '../apps/gateway/request-handler.ts';
import { buildExhaustedResponse } from '../apps/gateway/response/errors.ts';
import { hasConfirmedUpstreamFailure } from '../apps/gateway/response/failover-evidence.ts';
import { countDispatchableNodes, tierHasDispatchableNode } from '../apps/gateway/scheduling/scheduler.ts';
import { computeTierCaps, countRemainingDispatchableAttempts, redistributeUnusedTierAttempts } from '../apps/gateway/scheduling/tier-policy.ts';
import { readTier1Affinity, resolveTier1SessionId } from '../apps/gateway/scheduling/tier1-affinity.ts';
import { buildPerceptionRequest } from '../apps/gateway/transport/perception-client-request.ts';
import { authorizeExecutionRequest } from '../packages/contracts/execution.ts';
import { loadAccessKeysConfig } from '../src/config/access-keys.ts';
import { getModelsConfigDiagnostics, loadModelsConfig } from '../src/config/models.ts';
import { loadExecutionConfig, loadGatewayConfig } from '../src/config/nodes.ts';
import { getPoliciesConfigDiagnostics, loadPoliciesConfig } from '../src/config/policies.ts';
import { getLimits } from '../src/config/timeouts.ts';
import { metricsResponse } from '../src/observability/diagnostic-endpoints.ts';
import { __resetTokenStatsForTests, normalizeUsageReport, summarizeTokenStats } from '../src/observability/token-usage.ts';
import { tokenUsagePayload } from '../src/observability/token-usage-store/writer.ts';
import { readBodyTextBounded, safeReadErrorBody } from '../src/protocol/http.ts';
import { __resetBodyBudgetForTests, admitRequestBody } from '../src/ratelimit/body-budget.ts';
import { __resetIsolateConcurrencyForTests, snapshotIsolateRequestActivity } from '../src/ratelimit/isolate-concurrency.ts';
import { __resetKeyRpmForTests, admitAuthAttempt, admitKeyRequest, getKeyRpmSnapshot, recordAuthFailure } from '../src/ratelimit/key-rpm.ts';
import { __resetAllStateForTests, acquireSlot, getNodeState, peekAvailability, recordFailure } from '../src/reliability/node-state.ts';
import {
  __resetSharedTier1CooldownsForTests,
  hydrateSharedTier1Cooldowns,
  shareLongTier1Cooldowns,
  snapshotSharedTier1Cooldowns,
  waitForSharedTier1CooldownWrites,
} from '../src/reliability/tier1-shared-cooldowns.ts';
import { __resetTier1StateForTests, adoptTier1Cooldown, getTier1Account } from '../src/reliability/tier1-state.ts';
import { getPublicModelStatus } from '../src/runtime/model-status.ts';
import { routingStrategyFor } from '../src/scheduler/routing-strategy.ts';
import type { PolicyConfig } from '../src/types/policy.ts';
import { collectSecretsFromEnv, collectVarsFromEnv, normalizeRuntimeConfig } from './github-deployment-config.ts';

const tokenUsageReportInput = {
  prompt_tokens: 10,
  completion_tokens: 3,
  total_tokens: 13,
  prompt_tokens_details: { cached_tokens: 4 },
};
const tokenUsageReport = normalizeUsageReport(tokenUsageReportInput);
assert.ok(tokenUsageReport);
assert.deepEqual(tokenUsagePayload(tokenUsageReportInput, tokenUsageReport), tokenUsagePayload(tokenUsageReportInput));
assert.deepEqual(tokenUsagePayload(null, null), tokenUsagePayload(null));
__resetTokenStatsForTests();
const backgroundUsageTasks = [];
const usageAttempt = {
  requestedModel: 'usage-test-model',
  state: { requestedModel: 'usage-test-model' },
  env: {},
  ctx: { waitUntil: (task) => backgroundUsageTasks.push(task) },
  attemptStartMs: Date.now(),
};
assert.deepEqual(observeUpstreamAttemptUsage(usageAttempt, tokenUsageReportInput), tokenUsageReport);
const observedUsageReport = usageAttempt.attemptSettlement.normalizedUsageReport;
recordTokens(usageAttempt, { id: 'usage-test-node', tier: 'tier-1', provider: 'usage-test-provider' }, tokenUsageReportInput);
assert.strictEqual(usageAttempt.attemptSettlement.normalizedUsageReport, observedUsageReport);
await Promise.all(backgroundUsageTasks);
assert.deepEqual(summarizeTokenStats().totals, {
  input: 10,
  output: 3,
  cacheCreation: 0,
  cacheRead: 4,
  effectiveInput: 10,
  total: 13,
  reports: 1,
  missing: 0,
});

__resetAllStateForTests();
const dashboardStatusNow = Date.now();
const dashboardStatusNodes = [
  {
    id: 'dashboard-status-down-a',
    tier: 'tier-2',
    provider: 'openai',
    protocol: 'openai',
    surfaces: ['chat_completions'],
    baseUrl: 'https://example.invalid',
    credential: 'test',
    priority: 1,
    models: { 'dashboard-model-a': 'physical-a' },
  },
  {
    id: 'dashboard-status-down-b',
    tier: 'tier-2',
    provider: 'openai',
    protocol: 'openai',
    surfaces: ['chat_completions'],
    baseUrl: 'https://example.invalid',
    credential: 'test',
    priority: 1,
    models: { 'dashboard-model-b': 'physical-b' },
  },
  {
    id: 'dashboard-status-wildcard',
    tier: 'tier-2',
    provider: 'openai',
    protocol: 'openai',
    surfaces: ['chat_completions'],
    baseUrl: 'https://example.invalid',
    credential: 'test',
    priority: 2,
    models: {},
  },
];
for (const node of dashboardStatusNodes.slice(0, 2)) {
  for (let failure = 0; failure < 3; failure++) recordFailure(node.id, { counted: true }, dashboardStatusNow - 2 + failure);
}
const dashboardStatus = getPublicModelStatus(dashboardStatusNodes, {}, new Set(), dashboardStatusNow, new Set());
assert.equal(dashboardStatus.models.find((model) => model.id === 'dashboard-model-a')?.status, 'no_record');
assert.equal(dashboardStatus.models.find((model) => model.id === 'dashboard-model-b')?.status, 'no_record');
assert.equal(getPublicModelStatus([dashboardStatusNodes[0]], {}, new Set(), dashboardStatusNow, new Set()).models[0]?.status, 'down');
__resetAllStateForTests();

const sessionRequest = (headers = {}) => new Request('https://gateway.invalid/v1/chat/completions', { headers });
assert.equal(resolveTier1SessionId(sessionRequest()), null);
assert.equal(
  resolveTier1SessionId(sessionRequest({ 'x-session-id': 'standard-session-001', 'x-claude-code-session-id': 'legacy-session-002' })),
  'standard-session-001',
);
assert.equal(resolveTier1SessionId(sessionRequest({ 'x-claude-code-session-id': 'legacy-session-002' })), 'legacy-session-002');
assert.equal(resolveTier1SessionId(sessionRequest({ 'x-claude-code-session-id': 'legacy-session-002' }), { AIG_SESSION_HEADER_ALIASES: '' }), null);
assert.equal(
  resolveTier1SessionId(sessionRequest({ 'x-app-conversation-id': 'custom-session-003' }), { AIG_SESSION_HEADER_ALIASES: 'X-App-Conversation-ID' }),
  'custom-session-003',
);
assert.equal(
  resolveTier1SessionId(sessionRequest({ 'x-app-session-id': 'custom-session-004' }), { AIG_SESSION_HEADER_ALIASES: 'x-api-key,x-app-session-id' }),
  'custom-session-004',
);
assert.equal(resolveTier1SessionId(sessionRequest({ 'x-api-key': 'private-access-key' }), { AIG_SESSION_HEADER_ALIASES: 'x-api-key' }), null);
assert.equal(
  resolveTier1SessionId(sessionRequest({ 'x-claude-code-session-id': 'legacy-session-002' }), { AIG_SESSION_HEADER_ALIASES: 'disable' }),
  null,
);
assert.equal(resolveTier1SessionId(sessionRequest({ 'x-session-id': 'short' })), null);

assert.equal(getLimits({}).tokenD1SamplePct, 100);
assert.equal(getLimits({ AIG_COST_GUARDS: 'false' }).tokenD1SamplePct, 100);
assert.equal(getLimits({ AIG_COST_GUARDS: 'true' }).tokenD1SamplePct, 100);
assert.equal(getLimits({ AIG_COST_GUARDS: 'true', AIG_TOKEN_D1_SAMPLE_PCT: '0' }).tokenD1SamplePct, 100);
assert.equal(getLimits({ AIG_COST_GUARDS: 'true', AIG_TOKEN_D1_SAMPLE_PCT: '37' }).tokenD1SamplePct, 100);
assert.equal(getLimits({ AIG_COST_GUARDS: 'true', AIG_TOKEN_D1_SAMPLE_PCT: '100' }).tokenD1SamplePct, 100);
assert.equal(getLimits({ AIG_COST_GUARDS: 'false', AIG_TOKEN_D1_SAMPLE_PCT: '37' }).tokenD1SamplePct, 100);
assert.equal(getLimits({ AIG_COST_GUARDS: 'true' }).tier1AffinityWrite, false);
assert.equal(getLimits({ AIG_COST_GUARDS: 'true', AIG_AFFINITY_WRITE: '1' }).tier1AffinityWrite, true);

assert.deepEqual(TIER_ORDER, [1, 2], 'only free and API Token tiers participate in routing');
assert.equal(routingStrategyFor(1).id, 'p2c_ttft', 'the free tier retains its adaptive scheduler');
assert.equal(routingStrategyFor(2).id, 'priority_lru', 'the API Token tier uses the health-aware scheduler');

assert.equal(getLimits({}).hotPathGuards, true, 'hot-path guards are enabled by default');
assert.equal(getLimits({ AIG_HOT_PATH_GUARDS: 'false' }).hotPathGuards, false, 'operators can explicitly roll back hot-path guards');

__resetAllStateForTests();
const protectedCircuitId = 'cleanup-protected-open-circuit';
const circuitFailureAt = 1_000;
for (let failure = 0; failure < 3; failure++) {
  recordFailure(protectedCircuitId, { counted: true }, circuitFailureAt + failure);
}
assert.equal(getNodeState(protectedCircuitId).circuitState, 'open');
for (let index = 0; index < 256; index++) getNodeState(`idle-node-${index}`);
assert.equal(acquireSlot('cleanup-trigger', circuitFailureAt + 40_000), true);
assert.equal(getNodeState(protectedCircuitId).circuitState, 'open', 'state cleanup must preserve open circuits');
assert.equal(peekAvailability(protectedCircuitId, circuitFailureAt + 40_001), 'probe');
assert.equal(acquireSlot(protectedCircuitId, circuitFailureAt + 40_001), true);
assert.equal(getNodeState(protectedCircuitId).circuitState, 'half-open', 'preserved circuit must recover through one probe');
assert.equal(getNodeState(protectedCircuitId).probeInFlight, true);
__resetAllStateForTests();

const originalCaps = { 1: 3, 2: 1 };
const flexiblePolicy = { maxAttempts: 5, tierAttempts: null, tier2DefaultAttempts: 5 };
assert.deepEqual(
  redistributeUnusedTierAttempts({ ...originalCaps }, 1, 2, flexiblePolicy),
  { 1: 3, 2: 3 },
  'unused free-tier attempts transfer to the paid API Token reserve',
);
assert.deepEqual(
  redistributeUnusedTierAttempts({ ...originalCaps }, 1, 2, { maxAttempts: 5, tierAttempts: { tier2: 1 }, tier2DefaultAttempts: 5 }),
  originalCaps,
  'explicit Token tier attempt caps are never relaxed',
);
assert.deepEqual(
  redistributeUnusedTierAttempts({ ...originalCaps }, 2, 2, flexiblePolicy),
  originalCaps,
  'Token tier is terminal; no third tier can receive unused attempts',
);

const fallbackModels = {
  entry: { policy: { fallback: ['middle', 'high', 'last'] } },
  middle: { policy: { fallback: ['high', 'last'] } },
  high: { policy: { fallback: ['middle', 'last'] } },
  last: { policy: { fallback: ['middle', 'high'] } },
};
const fallbackCatalog = new Set(Object.keys(fallbackModels));
assert.equal(
  pickNextModelPass([{ model: 'entry', attemptCap: null }], 'entry', () => {
    throw new Error('single model selection must not evaluate candidate availability');
  }),
  0,
  'single-candidate model selection skips unnecessary Tier 1 availability scoring',
);
assert.equal(
  pickNextModelPass(
    [
      { model: 'entry', attemptCap: null },
      { model: 'middle', attemptCap: null },
    ],
    'entry',
    (model) => (model === 'entry' ? 0 : 5),
  ),
  0,
  'an available requested model remains preferred over its family fallback',
);
assert.equal(
  pickNextModelPass(
    [
      { model: 'entry', attemptCap: null },
      { model: 'middle', attemptCap: null },
    ],
    'entry',
    () => 0,
    (model) => (model === 'entry' ? 900 : 100),
  ),
  1,
  'an observed faster model overrides fallback declaration order',
);
assert.equal(
  pickNextModelPass(
    [
      { model: 'entry', attemptCap: null },
      { model: 'middle', attemptCap: null },
    ],
    'entry',
    (model) => (model === 'entry' ? 5 : 1),
    () => Infinity,
  ),
  1,
  'cold-start selection uses the existing scheduler score',
);
assert.equal(
  pickNextModelPass(
    [
      { model: 'entry', attemptCap: null },
      { model: 'middle', attemptCap: null },
    ],
    'entry',
    () => 1,
    () => Infinity,
  ),
  0,
  'cold-start score ties preserve candidate configuration order',
);
assert.equal(
  pickNextModelPass(
    [
      { model: 'entry', attemptCap: null },
      { model: 'middle', attemptCap: null },
    ],
    'entry',
    (model) => (model === 'entry' ? Infinity : 5),
  ),
  1,
  'an available family fallback is selected when the requested model is unavailable',
);
const inferredFamilyModels = new Set(['Alpha', 'Beta', 'Gamma', 'Air', 'x-Alpha', 'x-Beta', 'x-Gamma', 'x-Air']);
assert.deepEqual(
  buildModelFallbackRounds('Alpha', inferredFamilyModels),
  [['Alpha', 'Beta', 'Gamma']],
  'mirrored siblings preserve namespace order and never fall back to Air',
);
assert.deepEqual(
  buildModelFallbackRounds('Alpha', new Set(['Alpha', 'Beta', 'Gamma', 'x-Alpha', 'x-Beta'])),
  [['Alpha']],
  'fewer than three mirrored slots do not infer a family',
);
assert.deepEqual(
  buildModelFallbackRounds('entry', fallbackCatalog, fallbackModels),
  [
    ['entry', 'middle', 'high', 'last'],
    ['middle', 'high', 'last'],
  ],
  'one-way model fallback never returns to its origin',
);
assert.deepEqual(
  buildModelFallbackRounds('middle', fallbackCatalog, fallbackModels),
  [
    ['middle', 'high', 'last'],
    ['middle', 'high', 'last'],
  ],
  'reversible model fallback rechecks the requested model like v0.1.5',
);
const caseInsensitiveFallbacks = {
  'Case-Model': { policy: { fallback: ['first-peer'] } },
  'case-model': { policy: { fallback: ['second-peer'] } },
  'first-peer': { policy: { fallback: [] } },
  'second-peer': { policy: { fallback: [] } },
};
const caseInsensitiveCatalog = new Set(Object.keys(caseInsensitiveFallbacks));
assert.equal(hasModelFamilyFallback('CASE-MODEL', caseInsensitiveFallbacks), true, 'model fallback checks preserve case-insensitive entry matching');
assert.equal(hasModelFamilyFallback('first-peer', caseInsensitiveFallbacks), true, 'model fallback checks preserve reverse target matching');
assert.equal(hasModelFamilyFallback('missing-model', caseInsensitiveFallbacks), false, 'model fallback checks reject absent entries and targets');
const exactFallbackCollision = {
  'Case-Model': { policy: { fallback: ['first-peer'] } },
  'case-model': { policy: { fallback: [] } },
  'first-peer': { policy: { fallback: [] } },
};
assert.equal(hasModelFamilyFallback('case-model', exactFallbackCollision), false, 'fallback checks prefer exact model configuration entries');
assert.equal(hasModelFamilyFallback('CASE-MODEL', exactFallbackCollision), true, 'fallback checks preserve the first normalized model entry');
assert.deepEqual(
  buildModelFallbackRounds('CASE-MODEL', caseInsensitiveCatalog, caseInsensitiveFallbacks),
  [['CASE-MODEL', 'first-peer'], ['first-peer']],
  'case-insensitive lookup preserves the first configured normalized model key',
);
assert.deepEqual(
  buildModelFallbackRounds('case-model', caseInsensitiveCatalog, caseInsensitiveFallbacks),
  [['case-model', 'second-peer'], ['second-peer']],
  'an exact configured model key takes priority over normalized key order',
);
assert.deepEqual(
  buildModelFallbackPlan('entry', fallbackCatalog, 6, fallbackModels)[0].map((step) => step.attemptCap),
  [3, 1, 1, 1],
  'one-way family retains v0.1.5 cap allocation',
);
assert.deepEqual(
  buildModelFallbackPlan('middle', fallbackCatalog, 6, fallbackModels)[0].map((step) => step.attemptCap),
  [3, 2, 1],
  'interchangeable family retains v0.1.5 3/2/1 allocation',
);

const nonReciprocal = {
  source: { policy: { fallback: ['peer-a', 'peer-b'], fallback_mode: 'recheck' } },
  'peer-a': { policy: { fallback: [] } },
  'peer-b': { policy: { fallback: [] } },
};
assert.deepEqual(
  buildModelFallbackRounds('source', new Set(Object.keys(nonReciprocal)), nonReciprocal),
  [
    ['source', 'peer-a', 'peer-b'],
    ['source', 'peer-a', 'peer-b'],
  ],
  'three-member families retain v0.1.5 recheck behavior without naming assumptions',
);
assert.deepEqual(
  buildModelFallbackPlan('source', new Set(Object.keys(nonReciprocal)), 6, nonReciprocal)[0].map((pass) => pass.attemptCap),
  [3, 2, 1],
  'three-member families retain v0.1.5 attempt shares',
);

const sameGraph = {
  start: { policy: { fallback: ['leaf-a', 'leaf-b'] } },
  'leaf-a': { policy: { fallback: [] } },
  'leaf-b': { policy: { fallback: [] } },
};
assert.deepEqual(
  buildModelFallbackRounds('start', new Set(Object.keys(sameGraph)), sameGraph)[1],
  ['leaf-a', 'leaf-b'],
  'unidirectional configured edges do not imply reverse access',
);
sameGraph.start.policy.fallback_mode = 'recheck';
sameGraph.start.policy.fallback_attempt_caps = [2, 1, 3];
assert.deepEqual(
  buildModelFallbackRounds('start', new Set(Object.keys(sameGraph)), sameGraph)[1],
  ['start', 'leaf-a', 'leaf-b'],
  'explicit recheck works independent of family width and model name',
);
assert.deepEqual(
  buildModelFallbackPlan('start', new Set(Object.keys(sameGraph)), 6, sameGraph)[0].map((pass) => pass.attemptCap),
  [2, 1, 3],
  'configured caps override default order preferences without expanding request budget',
);
assert.deepEqual(
  buildModelFallbackPlan('start', new Set(Object.keys(sameGraph)), 6, sameGraph)[1],
  [
    { model: 'start', attemptCap: 1 },
    { model: 'leaf-a', attemptCap: 1 },
    { model: 'leaf-b', attemptCap: 1 },
  ],
  'recheck candidates retain their order and one-attempt caps',
);
const cachedPlanCatalog = new Set(Object.keys(sameGraph));
const cachedFallbackPlan = getCachedModelFallbackPlan('start', cachedPlanCatalog, 6, sameGraph);
assert.equal(getCachedModelFallbackPlan('start', cachedPlanCatalog, 6, sameGraph), cachedFallbackPlan);
assert.ok(Object.isFrozen(cachedFallbackPlan));
assert.ok(Object.isFrozen(cachedFallbackPlan[0]));
assert.ok(Object.isFrozen(cachedFallbackPlan[0][0]));
assert.notEqual(getCachedModelFallbackPlan('start', cachedPlanCatalog, 5, sameGraph), cachedFallbackPlan);
const parsedModelEnv = {
  AIG_MODELS_CONFIG: JSON.stringify({
    start: { fallback: ['leaf-a', 'leaf-b'], fallback_mode: 'recheck', fallback_attempt_caps: [2, 1, 3] },
    'leaf-a': {},
    'leaf-b': {},
  }),
};
const parsedModels = loadModelsConfig(parsedModelEnv);
assert.equal(getModelsConfigDiagnostics(parsedModelEnv).length, 0);
assert.equal(parsedModels.start?.policy.fallback_mode, 'recheck');
assert.deepEqual(parsedModels.start?.policy.fallback_attempt_caps, [2, 1, 3]);
for (const invalid of [
  { fallback: ['leaf-a'], fallback_mode: 'unexpected' },
  { fallback: ['leaf-a'], fallback_attempt_caps: [2, 0] },
  { fallback: ['leaf-a'], fallback_attempt_caps: [1] },
  { fallback_mode: 'one_way' },
]) {
  const env = { AIG_MODELS_CONFIG: JSON.stringify({ start: invalid, 'leaf-a': {} }) };
  assert.ok(getModelsConfigDiagnostics(env).length > 0, 'invalid fallback scheduling config must fail validation');
}

const CUTOVER_MODEL = 'cutover-contract-model';
const MOCK_UPSTREAM_MODEL = 'mock-upstream-model';

function node(id, fields = {}) {
  return { id, provider: 'openai', base_url: 'https://api.example.invalid/v1', models: { [CUTOVER_MODEL]: MOCK_UPSTREAM_MODEL }, ...fields };
}
const base = {
  AIG_ACCESS_KEY_AIR: 'local-contract-access-key',
  AIG_ACCESS_MODELS_AIR: '*',
  AIG_TIER1_NODES_01: JSON.stringify([node('free-a')]),
  AIG_TIER2_NODES_01: JSON.stringify([node('token-a')]),
};
for (const { path, body, expectedMaxOutputTokens } of [
  {
    path: '/v1/responses',
    body: { model: CUTOVER_MODEL, input: 'hello', max_output_tokens: 128 },
    expectedMaxOutputTokens: 128,
  },
  {
    path: '/v1/messages',
    body: { model: CUTOVER_MODEL, max_tokens: 96, messages: [{ role: 'user', content: 'hello' }] },
    expectedMaxOutputTokens: 96,
  },
  {
    path: '/v1/chat/completions',
    body: { model: CUTOVER_MODEL, max_completion_tokens: 64, max_tokens: 96, messages: [{ role: 'user', content: 'hello' }] },
    expectedMaxOutputTokens: 64,
  },
  {
    path: '/v1/chat/completions',
    body: { model: CUTOVER_MODEL, max_tokens: 80, messages: [{ role: 'user', content: 'hello' }] },
    expectedMaxOutputTokens: 80,
  },
]) {
  const prepared = await preflight(
    new Request(`https://gateway.example.invalid${path}`, {
      method: 'POST',
      headers: { authorization: 'Bearer local-contract-access-key', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    base,
    { waitUntil() {}, passThroughOnException() {} },
  );
  assert.equal(
    prepared.ok,
    true,
    `${path} request must pass preflight before capacity reservation${prepared.ok ? '' : ` (HTTP ${prepared.response.status})`}`,
  );
  assert.equal(prepared.requestDescriptor.maxOutputTokens, expectedMaxOutputTokens, `${path} must expose its trusted output cap to Tier 1`);
}
const preflightTraceSpans = [];
const tracedPreflight = await preflight(
  new Request('https://gateway.example.invalid/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer local-contract-access-key', 'content-type': 'application/json' },
    body: JSON.stringify({ model: CUTOVER_MODEL, messages: [{ role: 'user', content: 'hello' }] }),
  }),
  base,
  {
    tracing: {
      async enterSpan(name, callback) {
        const attributes = {};
        preflightTraceSpans.push({ name, attributes });
        return callback({ setAttribute: (key, value) => (attributes[key] = value) });
      },
    },
  },
);
assert.equal(tracedPreflight.ok, true);
assert.equal(preflightTraceSpans.length, 1, 'Gateway preflight adds one phase span');
assert.equal(preflightTraceSpans[0].name, 'aig.gateway.preflight');
assert.equal(preflightTraceSpans[0].attributes['aig.center'], 'gateway');
assert.equal(preflightTraceSpans[0].attributes['aig.phase'], 'preflight');
assert.equal(preflightTraceSpans[0].attributes['aig.route'], 'openai_chat');
assert.equal(preflightTraceSpans[0].attributes['aig.preflight.result'], 'ready');
assert.equal('authorization' in preflightTraceSpans[0].attributes, false, 'preflight span never records credentials');
const tier1Only = loadGatewayConfig({ AIG_ACCESS_KEY_AIR: base.AIG_ACCESS_KEY_AIR, AIG_TIER1_NODES_01: base.AIG_TIER1_NODES_01 });
assert.equal(tier1Only.ready, true, 'Tier 1-only config must stay ready without a paid fallback');
assert.equal(tier1Only.tiers[1].length, 1);
assert.equal(tier1Only.tiers[2].length, 0, 'unconfigured Tier 2 is absent, not a failure');
const publicConfigEnv = { ...base };
const publicConfig = loadGatewayConfig(publicConfigEnv);
assert.equal(publicConfig.ready, true);
assert.equal(publicConfig.hasConfigErrors, false);
assert.deepEqual(Object.keys(publicConfig.tiers).sort(), ['1', '2']);
const publicKnownModels = publicConfig.knownModels;
assert.ok(publicKnownModels);
assert.ok(publicKnownModels.has(CUTOVER_MODEL));
assert.equal(loadGatewayConfig(publicConfigEnv).knownModels, publicKnownModels, 'cached GatewayConfig reuses its known model catalog');
const allowedModelNames = new Set([CUTOVER_MODEL]);
assert.deepEqual(authorizeModel(CUTOVER_MODEL, publicKnownModels, { authorized: true, allowlist: allowedModelNames }), { allowed: true });
assert.deepEqual(
  authorizeModel(CUTOVER_MODEL.toUpperCase(), publicKnownModels, { authorized: true, allowlist: allowedModelNames }),
  { allowed: true },
  'model authorization preserves case-insensitive matching',
);
assert.equal(
  resolveClientModel(CUTOVER_MODEL.toUpperCase(), publicKnownModels),
  CUTOVER_MODEL,
  'model resolution preserves case-insensitive matching',
);
const caseVariantModels = new Set(['CaseVariant', 'CASEVARIANT']);
assert.equal(
  resolveClientModel('casevariant', caseVariantModels),
  'CaseVariant',
  'model resolution preserves the first case-insensitive catalog entry',
);
assert.equal(resolveClientModel('CASEVARIANT', caseVariantModels), 'CASEVARIANT', 'model resolution prefers exact catalog matches');
const allowedCallableModels = getVisibleModelSet(publicKnownModels, { authorized: true, allowlist: allowedModelNames });
assert.deepEqual([...allowedCallableModels], [CUTOVER_MODEL]);
assert.equal(
  getVisibleModelSet(publicKnownModels, { authorized: true, allowlist: allowedModelNames }),
  allowedCallableModels,
  'same model catalog and allowlist reuse the visible model set',
);
assert.deepEqual(filterVisibleModels(publicKnownModels, { authorized: true, allowlist: allowedModelNames }), [CUTOVER_MODEL]);
assert.deepEqual([...getVisibleModelSet(publicKnownModels, { authorized: true, allowlist: new Set(['unlisted-model']) })], []);
const publicImageInputTiers = publicConfig.imageInputTiers;
assert.ok(publicImageInputTiers);
assert.deepEqual(publicImageInputTiers[1], publicConfig.tiers[1]);
assert.deepEqual(publicImageInputTiers[2], publicConfig.tiers[2]);
assert.equal(loadGatewayConfig(publicConfigEnv).imageInputTiers, publicImageInputTiers, 'cached GatewayConfig reuses its image input tiers');
const publicNodeIndex = publicConfig.nodeById;
assert.ok(publicNodeIndex);
assert.equal(publicNodeIndex.get(publicConfig.nodes[0].id), publicConfig.nodes[0]);
assert.equal(loadGatewayConfig(publicConfigEnv).nodeById, publicNodeIndex, 'cached GatewayConfig reuses its node index');
const caseInsensitiveAccessKeyEnv = { ...base, AIG_ACCESS_MODELS_AIR: CUTOVER_MODEL.toUpperCase() };
const caseInsensitiveAccessKey = loadAccessKeysConfig(caseInsensitiveAccessKeyEnv);
assert.deepEqual(caseInsensitiveAccessKey.diagnostics, [], 'access key model validation preserves case-insensitive catalog matching');
assert.ok(caseInsensitiveAccessKey.keys[0].allowlist.has(CUTOVER_MODEL.toUpperCase()));
const unknownAccessKeyEnv = { ...base, AIG_ACCESS_MODELS_AIR: 'unknown-contract-model' };
const unknownAccessKey = loadAccessKeysConfig(unknownAccessKeyEnv);
assert.ok(
  unknownAccessKey.diagnostics.some((diagnostic) => diagnostic.includes('unknown-contract-model')),
  'access key model validation still reports unknown models',
);
const tier2Now = Date.now();
const firstDispatchableTier2Node = { ...publicConfig.tiers[2][0], id: 'tier2-short-circuit-first' };
const secondDispatchableTier2Node = { ...firstDispatchableTier2Node, id: 'tier2-short-circuit-second' };
const tier2AvailabilityRequest = {
  model: CUTOVER_MODEL,
  protocol: firstDispatchableTier2Node.protocol,
  surface: firstDispatchableTier2Node.surfaces[0],
};
const unreadTier2Node = new Proxy(
  {},
  {
    get() {
      throw new Error('Tier 2 availability must stop after the first eligible node');
    },
  },
);
assert.equal(
  tierHasDispatchableNode([firstDispatchableTier2Node, unreadTier2Node], tier2AvailabilityRequest, new Set(), tier2Now),
  true,
  'Tier 2 boolean availability stops after the first dispatchable node',
);
assert.equal(
  countDispatchableNodes([firstDispatchableTier2Node, secondDispatchableTier2Node], tier2AvailabilityRequest, new Set(), tier2Now),
  2,
  'Tier 2 dispatchable counts still inspect every eligible node',
);
assert.equal(
  countRemainingDispatchableAttempts(
    { 1: [], 2: [firstDispatchableTier2Node, unreadTier2Node] },
    tier2AvailabilityRequest,
    new Set(),
    { 1: 0, 2: 1 },
    2,
    0,
    1,
    new Set([CUTOVER_MODEL]),
  ),
  1,
  'attempt budgeting stops Tier 2 counting at the remaining cap',
);
const defaultPolicy = loadPoliciesConfig({}).default;
const customDefaultPolicy = loadPoliciesConfig({
  AIG_POLICIES_CONFIG: JSON.stringify({ custom: { max_attempts: 8 } }),
}).custom;
const explicitlyExpandedTier2Policy = loadPoliciesConfig({
  AIG_POLICIES_CONFIG: JSON.stringify({ custom: { max_attempts: 8, tier_attempts: { tier2: 3 } } }),
}).custom;
const disabledTier2Policy = loadPoliciesConfig({
  AIG_POLICIES_CONFIG: JSON.stringify({ custom: { max_attempts: 8, tier_attempts: { tier2: 0 } } }),
}).custom;
assert.equal(defaultPolicy?.tier2DefaultAttempts, 1, 'built-in policies cap Tier 2 at one attempt by default');
assert.equal(customDefaultPolicy?.tier2DefaultAttempts, 1, 'custom policies inherit the default Tier 2 cap');
assert.equal(explicitlyExpandedTier2Policy?.tierAttempts?.tier2, 3, 'operators may explicitly expand the Tier 2 cap');
assert.equal(disabledTier2Policy?.tierAttempts?.tier2, 0, 'operators may explicitly disable Tier 2');
const defaultPaidCaps = computeTierCaps(
  { 1: [], 2: [firstDispatchableTier2Node, secondDispatchableTier2Node, { ...secondDispatchableTier2Node, id: 'tier2-third' }] },
  tier2AvailabilityRequest,
  new Set(),
  defaultPolicy,
  new Set([CUTOVER_MODEL]),
);
assert.deepEqual(defaultPaidCaps, { 1: 0, 2: 1 }, 'the default policy dispatches at most one paid attempt when Tier 1 is unavailable');
assert.deepEqual(
  computeTierCaps(
    { 1: [], 2: [firstDispatchableTier2Node, secondDispatchableTier2Node, { ...secondDispatchableTier2Node, id: 'tier2-third-expanded' }] },
    tier2AvailabilityRequest,
    new Set(),
    explicitlyExpandedTier2Policy,
    new Set([CUTOVER_MODEL]),
  ),
  { 1: 0, 2: 3 },
  'an explicit Tier 2 cap remains effective',
);
assert.deepEqual(
  computeTierCaps({ 1: [], 2: [firstDispatchableTier2Node] }, tier2AvailabilityRequest, new Set(), disabledTier2Policy, new Set([CUTOVER_MODEL])),
  { 1: 0, 2: 0 },
  'an explicit zero Tier 2 cap prevents paid dispatch',
);
const singleAttemptPolicy = loadPoliciesConfig({
  AIG_POLICIES_CONFIG: JSON.stringify({ default: { max_attempts: 1 } }),
}).default;
assert.deepEqual(
  computeTierCaps(
    {
      1: [{ ...publicConfig.tiers[1][0], id: 'tier1-single-attempt-check' }],
      2: [firstDispatchableTier2Node],
    },
    tier2AvailabilityRequest,
    new Set(),
    singleAttemptPolicy,
    new Set([CUTOVER_MODEL]),
  ),
  { 1: 1, 2: 0 },
  'a one-attempt request still tries free Tier 1 before paid Tier 2',
);
const freePriorityCaps = computeTierCaps(
  {
    1: [{ ...publicConfig.tiers[1][0], id: 'tier1-default-paid-cap-check' }],
    2: [firstDispatchableTier2Node, secondDispatchableTier2Node],
  },
  tier2AvailabilityRequest,
  new Set(),
  defaultPolicy,
  new Set([CUTOVER_MODEL]),
);
assert.deepEqual(freePriorityCaps, { 1: 7, 2: 1 }, 'the default policy reserves the remaining attempt budget for free Tier 1');
assert.deepEqual(
  redistributeUnusedTierAttempts({ ...freePriorityCaps }, 1, 6, defaultPolicy, { 2: 0 }),
  freePriorityCaps,
  'unused free attempts do not expand the default paid cap',
);
assert.deepEqual(
  redistributeUnusedTierAttempts({ 1: 6, 2: 0 }, 1, 5, defaultPolicy, { 2: 1 }),
  { 1: 6, 2: 0 },
  'unused free attempts cannot restore a previously consumed Tier 2 allowance',
);
assert.deepEqual(
  computeTierCaps({ 1: [], 2: [firstDispatchableTier2Node] }, tier2AvailabilityRequest, new Set(), defaultPolicy, new Set([CUTOVER_MODEL]), null, {
    2: 1,
  }),
  { 1: 0, 2: 0 },
  'a Tier 2 attempt consumed by an earlier model fallback remains consumed for the full execution',
);
const invalidDefaultTier2Policies = [
  { maxAttempts: 8, tierAttempts: null },
  { maxAttempts: 8, tierAttempts: null, tier2DefaultAttempts: Number.NaN },
  { maxAttempts: 8, tierAttempts: null, tier2DefaultAttempts: Number.POSITIVE_INFINITY },
] as unknown as PolicyConfig[];
for (const invalidPolicy of invalidDefaultTier2Policies) {
  assert.deepEqual(
    computeTierCaps({ 1: [], 2: [firstDispatchableTier2Node] }, tier2AvailabilityRequest, new Set(), invalidPolicy, new Set([CUTOVER_MODEL])),
    { 1: 0, 2: 0 },
    'a missing or non-finite default Tier 2 cap fails closed',
  );
  assert.deepEqual(
    redistributeUnusedTierAttempts({ 1: 6, 2: 0 }, 1, 5, invalidPolicy),
    { 1: 6, 2: 0 },
    'a missing or non-finite default Tier 2 cap does not grow during redistribution',
  );
}
assert.deepEqual(
  publicConfig.tiers[1].map((n) => n.id),
  ['free-a'],
);
assert.deepEqual(
  publicConfig.tiers[2].map((n) => n.id),
  ['token-a'],
);
const centerConfig = loadExecutionConfig({
  ...base,
  AIG_TIER1_CREDENTIALS_01: JSON.stringify({ 'free-a': 'free-test-credential' }),
  AIG_TIER2_CREDENTIALS_01: JSON.stringify({ 'token-a': 'paid-test-credential' }),
});
assert.equal(centerConfig.ready, true);
assert.equal(publicConfig.tiers[1][0]?.credential, '', 'public Gateway must not own free Provider credentials');
assert.equal(publicConfig.tiers[2][0]?.credential, '', 'public Gateway must not own paid Provider credentials');
assert.equal(centerConfig.tiers[2][0]?.credential, 'paid-test-credential', 'private center resolves the API Token credential');

const cacheKey = 'a'.repeat(32);
const deploymentInput = {
  vars: { AIG_TIER1_NODES_01: base.AIG_TIER1_NODES_01 },
  secrets: {
    AIG_ACCESS_KEY_AIR: base.AIG_ACCESS_KEY_AIR,
    AIG_INFERENCE_AUTH_KEY: 'i'.repeat(32),
    AIG_PERCEPTION_AUTH_KEY: 'p'.repeat(32),
    AIG_GENERATION_AUTH_KEY: 'g'.repeat(32),
    AIG_TIER1_CREDENTIALS_01: JSON.stringify({ 'free-a': 'free-test-credential' }),
    AIG_EDGE_CACHE_HMAC_KEY: cacheKey,
  },
};
assert.equal(normalizeRuntimeConfig(deploymentInput).secrets.AIG_EDGE_CACHE_HMAC_KEY, cacheKey);
assert.throws(
  () =>
    normalizeRuntimeConfig({
      ...deploymentInput,
      vars: { ...deploymentInput.vars, AIG_EDGE_CACHE_HMAC_KEY: cacheKey },
    }),
  /credentials belong in secrets/,
  'edge cache HMAC keys must never be published as Worker vars',
);
assert.equal(collectVarsFromEnv({ ...base, AIG_EDGE_CACHE_HMAC_KEY: cacheKey }).vars.AIG_EDGE_CACHE_HMAC_KEY, undefined);
assert.equal(collectSecretsFromEnv({ AIG_EDGE_CACHE_HMAC_KEY: cacheKey }).secrets.AIG_EDGE_CACHE_HMAC_KEY, cacheKey);
assert.deepEqual(
  centerConfig.tiers[2].map((n) => n.id),
  ['token-a'],
);

for (const oldBinding of ['AIG_TIER3_NODES_01', 'AIG_TIER3_CREDENTIALS_01']) {
  const env = { ...base, [oldBinding]: oldBinding.includes('NODES') ? '[]' : '{}' };
  const result = loadGatewayConfig(env);
  assert.equal(result.ready, false, 'legacy binding must reject the entire configuration');
  assert.equal(result.status, 'invalid');
  assert.equal(result.nodesUsable, 0);
  assert.ok(result.diagnostics.some((line) => line.includes('legacy Tier 3')));
}
for (const oldPolicy of [
  { default: { max_attempts: 4, tier_attempts: { tier1: 1, tier3: 2 } } },
  { default: { hedge: { enabled: true, tiers: ['tier3'] } } },
]) {
  const env = { ...base, AIG_POLICIES_CONFIG: JSON.stringify(oldPolicy) };
  const result = loadGatewayConfig(env);
  assert.equal(result.ready, false, 'legacy policy must fail closed, not run on a partial pool');
  assert.equal(result.status, 'invalid');
  assert.ok(getPoliciesConfigDiagnostics(env).length > 0);
}
const oldOAuth = loadGatewayConfig({
  ...base,
  AIG_TIER2_NODES_01: JSON.stringify([node('token-a'), node('subscription-a', { auth: 'oauth' })]),
});
assert.equal(oldOAuth.ready, false, 'old subscriber capacity must not be silently treated as an API Token');
assert.equal(oldOAuth.status, 'invalid');
assert.equal(oldOAuth.nodesUsable, 0);
assert.ok(oldOAuth.diagnostics.some((line) => line.includes('subscription auth marker')));
for (const [legacySetting, value] of [
  ['AIG_OAUTH_PROVIDERS', '{}'],
  ['AIG_IS_SUBSCRIPTION_ENABLED', 'false'],
  ['AIG_TOKEN_ENCRYPTION_KEY', 'fake-old-encryption-key'],
]) {
  const legacy = loadGatewayConfig({ ...base, [legacySetting]: value });
  assert.equal(legacy.status, 'invalid', `retired membership setting ${legacySetting} must fail closed`);
  assert.equal(legacy.nodesUsable, 0, 'membership settings must never leave partial API Token capacity serving');
  assert.ok(legacy.diagnostics.some((line) => line.includes(legacySetting)));
}

const oldPrivateSecrets = loadExecutionConfig({
  ...base,
  AIG_TIER2_CREDENTIALS_01: JSON.stringify({ 'token-a': 'new-token-only' }),
  AIG_TIER3_CREDENTIALS_01: JSON.stringify({ 'old-paid': 'fake-old-token' }),
});
assert.equal(oldPrivateSecrets.status, 'invalid', 'old paid credentials cannot be skipped by private-center load');
assert.equal(oldPrivateSecrets.nodesUsable, 0);

for (const method of ['GET', 'POST']) {
  for (const uri of ['/oauth/start', '/oauth/callback', '/oauth/refresh']) {
    const request = new Request(`https://gateway.example.invalid${uri}`, { method });
    const terminal = await preflight(
      request,
      { ...base, AIG_OAUTH_PROVIDERS: '{}' },
      {
        waitUntil() {
          throw new Error('Legacy OAuth must not schedule work');
        },
      },
    );
    assert.equal(terminal.ok, false, `${method} ${uri} must terminate in Gateway`);
    assert.equal(terminal.response.status, 404, `${method} ${uri} must remain unavailable`);
    assert.equal(terminal.response.headers.get('set-cookie'), null, 'OAuth cookies must not be created');
  }
}

assert.equal(hasConfirmedUpstreamFailure([{ dispatched: true, status: 503, kind: 'server' }]), true);
assert.equal(hasConfirmedUpstreamFailure([{ dispatched: true, status: 0, kind: 'network' }]), true);
assert.equal(hasConfirmedUpstreamFailure([{ dispatched: false, status: 422, kind: 'client' }]), false);
assert.equal(hasConfirmedUpstreamFailure([{ dispatched: true, status: 0, kind: 'cancelled_after_peer_commit' }]), false);
assert.equal(hasConfirmedUpstreamFailure([{ dispatched: true, status: 0, kind: 'client_abort' }]), false);
assert.equal(hasConfirmedUpstreamFailure([{ dispatched: true, status: 200, kind: 'ok' }]), false);

const twoTierPolicy = {
  ...base,
  AIG_POLICIES_CONFIG: JSON.stringify({
    default: { max_attempts: 4, tier_attempts: { tier1: 2, tier2: 2 }, hedge: { enabled: true, tiers: ['tier1', 'tier2'] } },
  }),
};
assert.deepEqual(getPoliciesConfigDiagnostics(twoTierPolicy), []);
assert.equal(loadGatewayConfig(twoTierPolicy).ready, true);

async function verifyTier1FailureFallsBack(status) {
  const tier1Id = `free-${status}`;
  const tier2Id = `token-${status}`;
  const requestOrder = [];
  const env = {
    AIG_ACCESS_KEY_AIR: 'local-contract-access-key',
    AIG_ACCESS_MODELS_AIR: '*',
    AIG_INFERENCE_AUTH_KEY: 'a'.repeat(32),
    AIG_TIER1_NODES_01: JSON.stringify([node(tier1Id)]),
    AIG_TIER2_NODES_01: JSON.stringify([node(tier2Id)]),
    AIG_MODELS_CONFIG: JSON.stringify({ [CUTOVER_MODEL]: { policy: 'default' } }),
    AIG_POLICIES_CONFIG: JSON.stringify({
      default: { max_attempts: 2, tier_attempts: { tier1: 1, tier2: 1 }, hedge: { enabled: false } },
    }),
    AIG_INFERENCE_SERVICE: {
      async fetch(request) {
        const id = request.headers.get('x-aig-node-id');
        requestOrder.push(id);
        if (id === tier1Id) {
          return new Response(JSON.stringify({ error: { message: 'mock transient failure' } }), {
            status,
            headers: { 'content-type': 'application/json', 'x-aig-result': 'dispatched' },
          });
        }
        assert.equal(id, tier2Id, 'Only the configured Tier 2 Token may receive the fallback');
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-mock',
            object: 'chat.completion',
            created: 1,
            model: CUTOVER_MODEL,
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { 'content-type': 'application/json', 'x-aig-result': 'dispatched' } },
        );
      },
    },
  };
  const request = new Request('https://gateway.example.invalid/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer local-contract-access-key', 'content-type': 'application/json' },
    body: JSON.stringify({ model: CUTOVER_MODEL, messages: [{ role: 'user', content: 'hello' }] }),
  });
  const response = await handleRequest(request, env, { waitUntil() {}, passThroughOnException() {} });
  const responseText = await response.text();
  assert.equal(response.status, 200, `Tier 2 must recover after Tier 1 returns ${status}: ${responseText}`);
  assert.deepEqual(requestOrder, [tier1Id, tier2Id], `Tier 1 ${status} must be followed by one Tier 2 dispatch`);
  assert.ok(responseText.includes('ok'));
}

await verifyTier1FailureFallsBack(400);
await verifyTier1FailureFallsBack(429);
await verifyTier1FailureFallsBack(502);
await verifyTier1FailureFallsBack(503);
await verifyTier1FailureFallsBack(504);

async function verifyDefaultTier2AttemptLimit() {
  __resetAllStateForTests();
  __resetTier1StateForTests();
  __resetRetryBudgetForTests();
  __resetKeyRpmForTests();
  __resetIsolateConcurrencyForTests();
  __resetSharedTier1CooldownsForTests();
  const freeNodeId = 'free-default-paid-cap';
  const paidNodeIds = ['paid-default-cap-a', 'paid-default-cap-b', 'paid-default-cap-c'];
  const dispatches = [];
  const env = {
    AIG_ACCESS_KEY_AIR: 'local-contract-access-key',
    AIG_ACCESS_MODELS_AIR: '*',
    AIG_INFERENCE_AUTH_KEY: 'a'.repeat(32),
    AIG_TIER1_NODES_01: JSON.stringify([node(freeNodeId)]),
    AIG_TIER2_NODES_01: JSON.stringify(paidNodeIds.map((id) => node(id))),
    AIG_MODELS_CONFIG: JSON.stringify({ [CUTOVER_MODEL]: { policy: 'default' } }),
    AIG_INFERENCE_SERVICE: {
      async fetch(request) {
        const id = request.headers.get('x-aig-node-id');
        dispatches.push(id);
        return new Response(JSON.stringify({ error: { message: 'mock transient failure' } }), {
          status: 503,
          headers: { 'content-type': 'application/json', 'x-aig-result': 'dispatched' },
        });
      },
    },
  };
  const response = await handleRequest(
    new Request('https://gateway.example.invalid/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer local-contract-access-key', 'content-type': 'application/json' },
      body: JSON.stringify({ model: CUTOVER_MODEL, messages: [{ role: 'user', content: 'hello' }] }),
    }),
    env,
    { waitUntil() {}, passThroughOnException() {} },
  );
  await response.text();
  const nodeDispatches = dispatches.filter((id) => typeof id === 'string');
  assert.equal(nodeDispatches[0], freeNodeId, 'Tier 1 remains first under the default policy');
  assert.equal(nodeDispatches.length, 2, 'one free failure is followed by a single paid dispatch');
  assert.equal(nodeDispatches.filter((id) => paidNodeIds.includes(id)).length, 1, 'default routing makes only one paid dispatch');
  assert.ok(paidNodeIds.includes(nodeDispatches[1]), 'the paid dispatch uses a configured Tier 2 node');
}

await verifyDefaultTier2AttemptLimit();

async function verifyTier2LimitAcrossModelFallbacks() {
  __resetAllStateForTests();
  __resetTier1StateForTests();
  __resetRetryBudgetForTests();
  __resetKeyRpmForTests();
  __resetIsolateConcurrencyForTests();
  __resetSharedTier1CooldownsForTests();
  const primaryModel = 'tier2-shared-primary';
  const fallbackModel = 'tier2-shared-fallback';
  const freePrimary = 'free-tier2-shared-primary';
  const paidPrimary = 'paid-tier2-shared-primary';
  const freeFallback = 'free-tier2-shared-fallback';
  const paidFallback = 'paid-tier2-shared-fallback';
  const nodeDispatches = [];
  const env = {
    AIG_ACCESS_KEY_AIR: 'local-contract-access-key',
    AIG_ACCESS_MODELS_AIR: '*',
    AIG_INFERENCE_AUTH_KEY: 'a'.repeat(32),
    AIG_TIER1_NODES_01: JSON.stringify([
      node(freePrimary, { models: { [primaryModel]: 'physical-primary' } }),
      node(freeFallback, { models: { [fallbackModel]: 'physical-fallback' } }),
    ]),
    AIG_TIER2_NODES_01: JSON.stringify([
      node(paidPrimary, { models: { [primaryModel]: 'physical-primary' } }),
      node(paidFallback, { models: { [fallbackModel]: 'physical-fallback' } }),
    ]),
    AIG_MODELS_CONFIG: JSON.stringify({
      [primaryModel]: {
        policy: 'default',
        fallback: [fallbackModel],
        fallback_mode: 'one_way',
        fallback_attempt_caps: [2, 2],
      },
      [fallbackModel]: { policy: 'default' },
    }),
    AIG_POLICIES_CONFIG: JSON.stringify({ default: { max_attempts: 8 } }),
    AIG_INFERENCE_SERVICE: {
      async fetch(request) {
        const nodeId = request.headers.get('x-aig-node-id');
        if (nodeId) nodeDispatches.push(nodeId);
        return new Response(JSON.stringify({ error: { message: 'mock transient failure' } }), {
          status: 503,
          headers: { 'content-type': 'application/json', 'x-aig-result': 'dispatched' },
        });
      },
    },
  };
  const response = await handleRequest(
    new Request('https://gateway.example.invalid/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer local-contract-access-key', 'content-type': 'application/json' },
      body: JSON.stringify({ model: primaryModel, messages: [{ role: 'user', content: 'share paid cap across fallback' }] }),
    }),
    env,
    { waitUntil() {}, passThroughOnException() {} },
  );
  await response.text();
  assert.notEqual(response.status, 200, 'the fallback paid node must remain blocked after the default paid cap is consumed');
  assert.deepEqual(
    nodeDispatches,
    [freePrimary, paidPrimary, freeFallback],
    'the same execution shares one paid attempt across model fallback passes',
  );
}

await verifyTier2LimitAcrossModelFallbacks();

async function verifyIndependentTier2RecoveryWhenNormalRetryBudgetIsFull() {
  __resetAllStateForTests();
  __resetTier1StateForTests();
  __resetRetryBudgetForTests();
  __resetKeyRpmForTests();
  __resetIsolateConcurrencyForTests();
  __resetSharedTier1CooldownsForTests();

  const occupiers = ['occupier-0', 'occupier-1', 'occupier-2'];
  const keepers = Array.from({ length: 6 }, (_, index) => `keeper-${index}`);
  const markers = [...occupiers, 'target', ...keepers];
  const tier1Ids = ['free-a', 'free-b', 'free-c', 'free-d'];
  const tier2Id = 'token-independent';
  let initialArrivals = 0;
  let holderRetries = 0;
  let resolveInitial;
  let resolveHolders;
  let resolveRecovered;
  const initialReady = new Promise((resolve) => {
    resolveInitial = resolve;
  });
  const holdersReady = new Promise((resolve) => {
    resolveHolders = resolve;
  });
  const recovered = new Promise((resolve) => {
    resolveRecovered = resolve;
  });
  const calls = new Map();
  const dispatches = [];
  const waitFor = async (promise, label) => {
    let timer;
    try {
      await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(label)), 5_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const success = () =>
    new Response(
      JSON.stringify({
        id: 'chatcmpl-independent-recovery',
        object: 'chat.completion',
        created: 1,
        model: CUTOVER_MODEL,
        choices: [{ index: 0, message: { role: 'assistant', content: 'recovered' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      { status: 200, headers: { 'content-type': 'application/json', 'x-aig-result': 'dispatched' } },
    );
  const transientFailure = () =>
    new Response(JSON.stringify({ error: { message: 'mock transient failure' } }), {
      status: 503,
      headers: { 'content-type': 'application/json', 'x-aig-result': 'dispatched' },
    });
  const env = {
    AIG_ACCESS_KEY_AIR: 'local-contract-access-key',
    AIG_ACCESS_MODELS_AIR: '*',
    AIG_INFERENCE_AUTH_KEY: 'a'.repeat(32),
    AIG_TIER1_NODES_01: JSON.stringify(tier1Ids.map((id) => node(id, { key_group: 'shared-free-credential' }))),
    AIG_TIER2_NODES_01: JSON.stringify([node(tier2Id)]),
    AIG_MODELS_CONFIG: JSON.stringify({ [CUTOVER_MODEL]: { policy: 'default' } }),
    AIG_POLICIES_CONFIG: JSON.stringify({
      default: { max_attempts: 3, tier_attempts: { tier1: 2, tier2: 1 }, hedge: { enabled: false } },
    }),
    AIG_INFERENCE_SERVICE: {
      async fetch(request) {
        const nodeId = request.headers.get('x-aig-node-id');
        const body = await request.clone().json();
        const marker = body.messages?.[0]?.content;
        const call = (calls.get(marker) ?? 0) + 1;
        calls.set(marker, call);
        dispatches.push({ marker, nodeId, call });

        if (call === 1) {
          initialArrivals++;
          if (initialArrivals === markers.length) resolveInitial();
          await initialReady;
          if (occupiers.includes(marker)) return transientFailure();
          if (marker === 'target') {
            await holdersReady;
            return transientFailure();
          }
          await recovered;
          return success();
        }

        if (occupiers.includes(marker) && call === 2) {
          holderRetries++;
          if (holderRetries === occupiers.length) resolveHolders();
          await recovered;
          return success();
        }

        if (marker === 'target' && nodeId === tier2Id && call === 2) {
          resolveRecovered();
          return success();
        }

        throw new Error(`Unexpected dispatch ${marker} -> ${nodeId} (call ${call})`);
      },
    },
  };
  const pending = Promise.all(
    markers.map(async (marker) => {
      const response = await handleRequest(
        new Request('https://gateway.example.invalid/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: 'Bearer local-contract-access-key', 'content-type': 'application/json' },
          body: JSON.stringify({ model: CUTOVER_MODEL, messages: [{ role: 'user', content: marker }] }),
        }),
        env,
        { waitUntil() {}, passThroughOnException() {} },
      );
      return { marker, status: response.status, body: await response.text() };
    }),
  );

  try {
    await waitFor(initialReady, 'Ten initial requests did not reach the private center');
    await waitFor(holdersReady, 'Three ordinary retry slots were not occupied');
    await waitFor(recovered, 'Independent Tier 2 recovery was blocked after the normal retry lane filled');
  } finally {
    resolveInitial();
    resolveHolders();
    resolveRecovered();
  }

  const results = await pending;
  assert.deepEqual(
    results.map((result) => result.status),
    markers.map(() => 200),
    JSON.stringify(results),
  );
  const targetDispatches = dispatches.filter((item) => item.marker === 'target');
  assert.equal(targetDispatches.length, 2);
  assert.ok(tier1Ids.includes(targetDispatches[0]?.nodeId));
  assert.equal(targetDispatches[1]?.nodeId, tier2Id, 'the fourth speculative retry must use the independent Tier 2 credential');
  assert.equal(dispatches.filter((item) => occupiers.includes(item.marker) && item.call === 2).length, 3);
  const retryBudget = snapshotRetryBudget();
  assert.equal(retryBudget.active, 0, 'all concurrent request budget slots must be released');
  assert.equal(retryBudget.retrying, 0, 'all concurrent retry slots must be released');
  assert.ok(retryBudget.denied <= 1, 'domain-aware recovery may avoid the prior retry denial without exceeding the tested hard budget');
}

await verifyIndependentTier2RecoveryWhenNormalRetryBudgetIsFull();

__resetIsolateConcurrencyForTests();
let admitBurstArrivals = 0;
let resolveAdmissionBurst;
let markAdmissionBurstReady;
const admissionBurstBarrier = new Promise((resolve) => {
  resolveAdmissionBurst = resolve;
});
const admissionBurstReady = new Promise((resolve) => {
  markAdmissionBurstReady = resolve;
});
const admissionBurstEnv = {
  AIG_ACCESS_KEY_AIR: base.AIG_ACCESS_KEY_AIR,
  AIG_ACCESS_MODELS_AIR: '*',
  AIG_REQUEST_ADMISSION: 'true',
  AIG_REQUEST_HEDGE_MAX: '0',
  AIG_INFERENCE_AUTH_KEY: 'a'.repeat(32),
  AIG_TIER1_NODES_01: JSON.stringify([node('admission-burst-node')]),
  AIG_MODELS_CONFIG: JSON.stringify({ [CUTOVER_MODEL]: { policy: 'default' } }),
  AIG_POLICIES_CONFIG: JSON.stringify({ default: { max_attempts: 1, hedge: { enabled: false } } }),
  AIG_INFERENCE_SERVICE: {
    async fetch() {
      admitBurstArrivals++;
      if (admitBurstArrivals === 12) markAdmissionBurstReady();
      await admissionBurstBarrier;
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-burst',
          object: 'chat.completion',
          created: 1,
          model: CUTOVER_MODEL,
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json', 'x-aig-result': 'dispatched' } },
      );
    },
  },
};
const burstRequests = Array.from({ length: 12 }, (_, i) =>
  handleRequest(
    new Request('https://gateway.example.invalid/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer local-contract-access-key', 'content-type': 'application/json' },
      body: JSON.stringify({ model: CUTOVER_MODEL, messages: [{ role: 'user', content: `request ${i}` }] }),
    }),
    admissionBurstEnv,
    { waitUntil() {}, passThroughOnException() {} },
  ),
);
try {
  await Promise.race([
    admissionBurstReady,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Hard count gate or another scheduler prevented twelve concurrent arrivals')), 8_000),
    ),
  ]);
  const activity = snapshotIsolateRequestActivity();
  assert.equal(admitBurstArrivals, 12);
  assert.ok(activity.peak >= 12, 'all twelve in-flight requests must be admitted without a process-wide count gate');
  assert.equal(activity.active, 12);
  const metrics = await metricsResponse(new Request('https://gateway.example.invalid/metrics'), admissionBurstEnv, 'admission-metrics').text();
  assert.ok(metrics.includes('gateway_isolate_handlers_active{} 12'), 'active handler gauge must report real concurrent work');
} finally {
  resolveAdmissionBurst();
}
const burstResults = await Promise.all(burstRequests);
assert.deepEqual(
  burstResults.map((result) => result.status),
  Array.from({ length: 12 }, () => 200),
  'request count alone must not trigger gateway_concurrency_exhausted',
);
assert.equal(snapshotIsolateRequestActivity().active, 0, 'all activity counters must release after response headers');

__resetBodyBudgetForTests();
const largeBodyReservation = admitRequestBody(20 * 1024 * 1024, 20 * 1024 * 1024);
assert.ok(largeBodyReservation, 'one 20 MiB body is admitted under the independent 32 MiB memory budget');
assert.equal(
  admitRequestBody(20 * 1024 * 1024, 20 * 1024 * 1024),
  null,
  'removing request-count rejection must never disable the 32 MiB body-memory budget',
);
largeBodyReservation();
assert.ok(admitRequestBody(20 * 1024 * 1024, 20 * 1024 * 1024), 'releasing byte budget restores capacity');
__resetBodyBudgetForTests();

async function verifyFreeKeyRotation(failureStatus, errorCode = '', hasSchemaError = false) {
  const suffix = errorCode ? '-coded' : hasSchemaError ? '-schema' : '';
  const first = `tier1-rotate-a-${failureStatus}${suffix}`;
  const second = `tier1-rotate-b-${failureStatus}${suffix}`;
  const dispatches = [];
  const isConfirmedIncompatible = errorCode === 'unsupported_parameter' || hasSchemaError;
  const alternateNode = isConfirmedIncompatible ? node(second, { models: { [CUTOVER_MODEL]: 'mock-alternate-upstream-model' } }) : node(second);
  const env = {
    AIG_ACCESS_KEY_AIR: base.AIG_ACCESS_KEY_AIR,
    AIG_ACCESS_MODELS_AIR: '*',
    AIG_INFERENCE_AUTH_KEY: 'a'.repeat(32),
    AIG_TIER1_NODES_01: JSON.stringify([node(first), alternateNode]),
    AIG_MODELS_CONFIG: JSON.stringify({ [CUTOVER_MODEL]: { policy: 'default' } }),
    AIG_POLICIES_CONFIG: JSON.stringify({ default: { max_attempts: 2, tier_attempts: { tier1: 2 }, hedge: { enabled: false } } }),
    AIG_INFERENCE_SERVICE: {
      async fetch(request) {
        const nodeId = request.headers.get('x-aig-node-id');
        dispatches.push(nodeId);
        if (dispatches.length === 1) {
          return new Response(
            JSON.stringify(
              hasSchemaError
                ? { detail: [{ type: 'extra_forbidden', loc: ['body', 'reasoning_effort'], msg: 'Extra inputs are not permitted' }] }
                : {
                    error: {
                      ...(errorCode
                        ? { code: errorCode }
                        : {
                            message:
                              failureStatus === 422 ? 'No endpoints found for model upstream-primary' : `Tier 1 key rejected with ${failureStatus}`,
                          }),
                    },
                  },
            ),
            {
              status: failureStatus,
              headers: { 'content-type': 'application/json', 'x-aig-result': 'dispatched' },
            },
          );
        }
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-tier1-rotate',
            object: 'chat.completion',
            created: 1,
            model: CUTOVER_MODEL,
            choices: [{ index: 0, message: { role: 'assistant', content: 'recovered' }, finish_reason: 'stop' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json', 'x-aig-result': 'dispatched' } },
        );
      },
    },
  };
  const request = new Request('https://gateway.example.invalid/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${base.AIG_ACCESS_KEY_AIR}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: CUTOVER_MODEL, messages: [{ role: 'user', content: 'rotate Key on failure' }] }),
  });
  const response = await handleRequest(request, env, { waitUntil() {}, passThroughOnException() {} });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(dispatches.length, 2, 'one failing Tier 1 key is followed by one other Key');
  assert.notEqual(dispatches[0], dispatches[1], 'never replay the same physical Key in a single request');
  assert.deepEqual(new Set(dispatches), new Set([first, second]), 'no Tier 2 node is needed when alternate free Key exists');
}
await verifyFreeKeyRotation(429);
await verifyFreeKeyRotation(503);
await verifyFreeKeyRotation(422);
await verifyFreeKeyRotation(422, 'unsupported_parameter');
await verifyFreeKeyRotation(422, 'model_not_found');
await verifyFreeKeyRotation(422, '', true);

let exhaustedDispatches = 0;
const exhaustedEnv = {
  AIG_ACCESS_KEY_AIR: base.AIG_ACCESS_KEY_AIR,
  AIG_ACCESS_MODELS_AIR: '*',
  AIG_INFERENCE_AUTH_KEY: 'a'.repeat(32),
  AIG_TIER1_NODES_01: JSON.stringify([node('only-failing-tier1')]),
  AIG_MODELS_CONFIG: JSON.stringify({ [CUTOVER_MODEL]: { policy: 'default' } }),
  AIG_POLICIES_CONFIG: JSON.stringify({ default: { max_attempts: 8, tier_attempts: { tier1: 8 }, hedge: { enabled: false } } }),
  AIG_INFERENCE_SERVICE: {
    async fetch(request) {
      if (request.headers.get('x-aig-node-id')) exhaustedDispatches++;
      return new Response(JSON.stringify({ error: { message: 'temporary upstream failure' } }), {
        status: 503,
        headers: { 'content-type': 'application/json', 'x-aig-result': 'dispatched' },
      });
    },
  },
};
const exhaustedReq = new Request('https://gateway.example.invalid/v1/chat/completions', {
  method: 'POST',
  headers: { authorization: `Bearer ${base.AIG_ACCESS_KEY_AIR}`, 'content-type': 'application/json' },
  body: JSON.stringify({ model: CUTOVER_MODEL, messages: [{ role: 'user', content: 'stop after pool exhaustion' }] }),
});
const exhaustedReply = await handleRequest(exhaustedReq, exhaustedEnv, { waitUntil() {}, passThroughOnException() {} });
assert.ok(exhaustedReply.status >= 400, 'a truly unavailable pool cannot claim success');
assert.equal(exhaustedDispatches, 1, 'a used Key must not be retried merely because max_attempts is eight');

async function verifyCrossModelProviderFailover(failureStatus, failureBody) {
  const source = `primary-${failureStatus}`;
  const fallback = `fallback-${failureStatus}`;
  const freeNode = `free-primary-${failureStatus}`;
  const paidNode = `paid-fallback-${failureStatus}`;
  const actualDispatches = [];
  const env = {
    AIG_ACCESS_KEY_AIR: 'local-contract-access-key',
    AIG_ACCESS_MODELS_AIR: '*',
    AIG_INFERENCE_AUTH_KEY: 'a'.repeat(32),
    AIG_TIER1_NODES_01: JSON.stringify([node(freeNode, { models: { [source]: 'physical-primary' } })]),
    AIG_TIER2_NODES_01: JSON.stringify([node(paidNode, { models: { [fallback]: 'physical-fallback' } })]),
    AIG_MODELS_CONFIG: JSON.stringify({
      [source]: { policy: 'default', fallback: [fallback], fallback_mode: 'one_way', fallback_attempt_caps: [1, 1] },
      [fallback]: { policy: 'default' },
    }),
    AIG_POLICIES_CONFIG: JSON.stringify({
      default: { max_attempts: 2, tier_attempts: { tier1: 1, tier2: 1 }, hedge: { enabled: false } },
    }),
    AIG_INFERENCE_SERVICE: {
      async fetch(request) {
        const nodeId = request.headers.get('x-aig-node-id');
        actualDispatches.push(nodeId);
        if (nodeId === freeNode) {
          return new Response(JSON.stringify({ error: { message: failureBody } }), {
            status: failureStatus,
            headers: { 'content-type': 'application/json', 'x-aig-result': 'dispatched' },
          });
        }
        assert.equal(nodeId, paidNode, 'fallback must be routed to a real Tier 2 node with a different model');
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-cross-model',
            object: 'chat.completion',
            created: 1,
            model: fallback,
            choices: [{ index: 0, message: { role: 'assistant', content: 'recovered' }, finish_reason: 'stop' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json', 'x-aig-result': 'dispatched' } },
        );
      },
    },
  };
  const request = new Request('https://gateway.example.invalid/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer local-contract-access-key', 'content-type': 'application/json' },
    body: JSON.stringify({ model: source, messages: [{ role: 'user', content: 'recover from upstream failure' }] }),
  });
  const result = await handleRequest(request, env, { waitUntil() {}, passThroughOnException() {} });
  assert.equal(result.status, 200, `Cross-model ${failureStatus} must recover: ${await result.clone().text()}`);
  assert.equal(result.headers.get('x-gateway-failover'), 'true', 'success must prove a real previous Provider failure');
  assert.equal(result.headers.get('x-gateway-dispatches'), '2', 'success evidence must count both physical attempts');
  assert.equal(result.headers.get('x-gateway-attempts'), '2');
  assert.equal((await result.json()).choices?.[0]?.message?.content, 'recovered');
  assert.deepEqual(actualDispatches, [freeNode, paidNode], 'exactly one physical attempt per model across both tiers');
}

await verifyCrossModelProviderFailover(503, 'temporarily unavailable');
await verifyCrossModelProviderFailover(422, 'No endpoints found for model physical-primary');

async function verifyTerminalClientError(status) {
  const freeId = `free-terminal-${status}`;
  const dispatched = [];
  const env = {
    AIG_ACCESS_KEY_AIR: 'local-contract-access-key',
    AIG_ACCESS_MODELS_AIR: '*',
    AIG_INFERENCE_AUTH_KEY: 'a'.repeat(32),
    AIG_TIER1_NODES_01: JSON.stringify([node(freeId)]),
    AIG_TIER2_NODES_01: JSON.stringify([node(`token-terminal-${status}`)]),
    AIG_MODELS_CONFIG: JSON.stringify({ [CUTOVER_MODEL]: { policy: 'default' } }),
    AIG_POLICIES_CONFIG: JSON.stringify({
      default: { max_attempts: 4, tier_attempts: { tier1: 2, tier2: 2 }, hedge: { enabled: false } },
    }),
    AIG_INFERENCE_SERVICE: {
      async fetch(request) {
        dispatched.push(request.headers.get('x-aig-node-id'));
        return new Response(JSON.stringify({ error: { code: 'invalid_json', message: 'mock invalid input' } }), {
          status,
          headers: { 'content-type': 'application/json', 'x-aig-result': 'dispatched' },
        });
      },
    },
  };
  const request = new Request('https://gateway.example.invalid/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer local-contract-access-key', 'content-type': 'application/json' },
    body: JSON.stringify({ model: CUTOVER_MODEL, messages: [{ role: 'user', content: 'test invalid input' }] }),
  });
  const response = await handleRequest(request, env, { waitUntil() {}, passThroughOnException() {} });
  assert.equal(response.status, status, `Provider ${status} must remain terminal: ${await response.clone().text()}`);
  assert.deepEqual(dispatched, [freeId], `Provider ${status} must not consume fallback dispatches`);
  const payload = await response.json();
  assert.match(payload.error?.message, /^422 \| /, 'terminal client errors must start with the HTTP status');
  assert.equal(payload.error?.details?.attempts, undefined, 'internal attempt graph must not leak into client errors');
  assert.equal(response.headers.get('x-gateway-attempts'), '1', 'attempt count stays available in diagnostic headers');
  assert.equal(response.headers.get('x-gateway-dispatches'), '1', 'dispatch count stays available in diagnostic headers');
}

await verifyTerminalClientError(422);

async function verifyStreamGuardAcceptsJsonFallback() {
  const physicalRequests = [];
  const attemptEvents = [];
  const env = {
    AIG_ACCESS_KEY_AIR: 'local-contract-access-key',
    AIG_ACCESS_MODELS_AIR: '*',
    AIG_HAS_STREAM_GUARD: 'true',
    AIG_INFERENCE_AUTH_KEY: 'a'.repeat(32),
    GATEWAY_EVENTS: { writeDataPoint: (event) => attemptEvents.push(event) },
    AIG_TIER1_NODES_01: JSON.stringify([node('stream-guard-free')]),
    AIG_MODELS_CONFIG: JSON.stringify({ [CUTOVER_MODEL]: { policy: 'default' } }),
    AIG_POLICIES_CONFIG: JSON.stringify({
      default: { max_attempts: 1, tier_attempts: { tier1: 1 }, hedge: { enabled: false } },
    }),
    AIG_INFERENCE_SERVICE: {
      async fetch(request) {
        const requestBody = await request.json();
        physicalRequests.push({
          path: new URL(request.url).pathname,
          stream: requestBody.stream,
        });
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-fallback',
            object: 'chat.completion',
            created: 1,
            model: CUTOVER_MODEL,
            choices: [{ index: 0, message: { role: 'assistant', content: 'json fallback' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
          }),
          { status: 200, headers: { 'content-type': 'application/json', 'x-aig-result': 'dispatched' } },
        );
      },
    },
  };
  const request = new Request('https://gateway.example.invalid/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer local-contract-access-key', 'content-type': 'application/json' },
    body: JSON.stringify({ model: CUTOVER_MODEL, messages: [{ role: 'user', content: 'hello' }] }),
  });
  const response = await handleRequest(request, env, { waitUntil() {}, passThroughOnException() {} });
  const body = await response.json();
  assert.equal(response.status, 200, 'A Provider JSON reply must be accepted if it ignored stream:true');
  assert.equal(body.choices[0]?.message.content, 'json fallback');
  assert.deepEqual(body.usage, { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 });
  assert.deepEqual(physicalRequests, [{ path: '/internal/execute', stream: true }]);
  assert.equal(attemptEvents.length, 1, 'one physical execution produces exactly one accounting event');
  assert.equal(attemptEvents[0].blobs[4], 'ok');
  assert.equal(attemptEvents[0].blobs[7], 'openai', 'the event records the actual upstream protocol');
  assert.equal(attemptEvents[0].blobs[8], 'chat_completions', 'the event records the request surface');
  const [status, headersMs, ttftMs, latencyMs] = attemptEvents[0].doubles;
  assert.equal(status, 200);
  assert.equal(ttftMs, -1, 'a nonstream client request has no TTFT sample, even when an upstream stream is assembled');
  for (const [name, value] of Object.entries({ headersMs, latencyMs })) {
    assert.ok(Number.isFinite(value) && value >= 0, `${name} is recorded as a non-negative finite metric`);
  }
}

await verifyStreamGuardAcceptsJsonFallback();

const tier1State = await import('../src/reliability/tier1-state.ts');
const tier1Store = await import('../src/reliability/tier1-store.ts');
assert.equal(tier1State.getTier1Account, tier1Store.getTier1Account, 'facade must use the one state store');
assert.equal(tier1State.getTier1Model, tier1Store.getTier1Model, 'facade must use the same model objects');
tier1State.__resetTier1StateForTests();
const stateAccountId = 'tier1-split-contract';
const stateModelId = 'split-model';
const stateAccount = tier1State.getTier1Account(stateAccountId);
assert.equal(stateAccount, tier1Store.tier1Accounts.get(stateAccountId));
const rateLimitOutcome = tier1State.classifyTier1Failure({ kind: 'rate_limit', rateLimitScope: 'model', retryAfterMs: 30_000 });
tier1State.applyTier1Outcome(stateAccountId, stateModelId, rateLimitOutcome, 10_000);
assert.equal(tier1State.getTier1Model(stateAccountId, stateModelId).cooldownUntil, 40_000);
assert.equal(tier1State.getTier1Model(stateAccountId, stateModelId).rateLimitRecoveryPending, true);
assert.equal(tier1State.decideTier1RateLimitScope(stateAccountId, 'model-A', 11_000), 'model');
assert.equal(tier1State.decideTier1RateLimitScope(stateAccountId, 'model-B', 11_001), 'account');
const halfOpenId = 'tier1-split-half-open';
const serverOutcome = tier1State.classifyTier1Failure({ kind: 'server' });
for (let n = 0; n < tier1State.TIER1_FAILURE_THRESHOLD; n++) {
  tier1State.applyTier1Outcome(halfOpenId, stateModelId, serverOutcome, 20_000 + n);
}
const halfOpenModel = tier1State.getTier1Model(halfOpenId, stateModelId);
assert.equal(halfOpenModel.failureState, 'cooldown');
const recoveryAt = halfOpenModel.cooldownUntil + 1;
tier1State.maybeTransitionToHalfOpen(halfOpenId, stateModelId, recoveryAt);
assert.equal(halfOpenModel.failureState, 'half_open');
tier1State.recordTier1Success(halfOpenId, stateModelId, recoveryAt);
assert.equal(halfOpenModel.failureState, 'half_open', 'one half-open success is insufficient');
tier1State.recordTier1Success(halfOpenId, stateModelId, recoveryAt + 1);
assert.equal(halfOpenModel.failureState, 'normal', 'two successes restore normal state');
const quotaId = 'tier1-split-quota';
const quotaNow = 100_000;
assert.equal(
  tier1State.recordTier1QuotaReport(
    quotaId,
    {
      remainingRequests: 2,
      limitRequests: 100,
      resetAtMs: quotaNow + 60_000,
      source: 'contract-test',
    },
    quotaNow,
  ),
  true,
);
assert.equal(tier1State.tier1QuotaState(quotaId, quotaNow), 'near_limit');
const quotaNode = {
  id: quotaId,
  provider: 'openai',
  tier: 'tier-1',
  protocol: 'openai',
  surfaces: ['chat_completions'],
  models: { [stateModelId]: 'physical-model' },
};
const admissionRequest = {
  model: stateModelId,
  protocol: 'openai',
  surface: 'chat_completions',
  bodyChars: 1,
};
const zeroLimitNode = { ...quotaNode, id: 'tier1-zero-max-in-flight' };
const admissionModels = new Set([stateModelId]);
assert.equal(tier1State.isTier1Eligible(zeroLimitNode, admissionRequest, quotaNow, admissionModels, 0), true);
assert.equal(tier1State.claimTier1Slot(zeroLimitNode, quotaNow, stateModelId, 0), true, 'zero max_in_flight means unlimited');
const zeroLimitToken = tier1State.makeTier1ReleaseToken(zeroLimitNode, stateModelId);
assert.equal(tier1State.isTier1Eligible(zeroLimitNode, admissionRequest, quotaNow, admissionModels, 0), true);
assert.equal(tier1State.claimTier1Slot(zeroLimitNode, quotaNow, stateModelId, 0), true);
const secondZeroLimitToken = tier1State.makeTier1ReleaseToken(zeroLimitNode, stateModelId);
assert.equal(tier1State.releaseTier1Slot(zeroLimitNode.id, zeroLimitToken), true);
assert.equal(tier1State.releaseTier1Slot(zeroLimitNode.id, secondZeroLimitToken), true);
const boundedNode = { ...quotaNode, id: 'tier1-positive-max-in-flight' };
assert.equal(tier1State.isTier1Eligible(boundedNode, admissionRequest, quotaNow, admissionModels, 1), true);
assert.equal(tier1State.claimTier1Slot(boundedNode, quotaNow, stateModelId, 1), true);
assert.equal(tier1State.isTier1Eligible(boundedNode, admissionRequest, quotaNow, admissionModels, 1), false);
assert.equal(tier1State.claimTier1Slot(boundedNode, quotaNow, stateModelId, 1), false, 'positive max_in_flight remains a hard local cap');
const boundedToken = tier1State.makeTier1ReleaseToken(boundedNode, stateModelId);
assert.equal(tier1State.releaseTier1Slot(boundedNode.id, boundedToken), true);
assert.equal(tier1State.claimTier1Slot(quotaNode, quotaNow, stateModelId), true);
const quotaToken = tier1State.makeTier1ReleaseToken(quotaNode, stateModelId);
assert.equal(tier1Store.tier1Accounts.get(quotaId).quotaRemainingRequests, 1);
tier1State.settleTier1Quota(quotaId, quotaToken, 5);
assert.equal(tier1State.releaseTier1Slot(quotaId, quotaToken), true);
assert.equal(tier1Store.tier1Accounts.get(quotaId).quotaRemainingRequests, 1, 'settled quota is not refunded');
assert.equal(tier1State.snapshotTier1Runtime(quotaId, stateModelId, quotaNow).quota_state, 'near_limit');
assert.equal(tier1State.snapshotTier1AccountRuntime(quotaId, [stateModelId], quotaNow).models.length, 1);
tier1State.__resetTier1StateForTests();
assert.equal(tier1Store.tier1Accounts.size, 0, 'reset clears the same store seen by diagnostics');

const retrySource = 'retry-source';
const retryTarget = 'retry-target';
const retryEnv = {
  AIG_MODELS_CONFIG: JSON.stringify({
    [retrySource]: { fallback: [retryTarget] },
    [retryTarget]: {},
  }),
};
const retryTargetNode = {
  id: 'tier2-family-retry-cooldown',
  tier: 'tier-2',
  provider: 'openai',
  protocol: 'openai',
  surfaces: ['chat_completions'],
  baseUrl: 'https://provider.invalid/v1',
  credential: '',
  priority: 0,
  models: { [retryTarget]: 'physical-retry-target' },
};
getNodeState(retryTargetNode.id).cooldownUntil = Date.now() + 20_000;
const retryState = (failureKinds) => ({
  attempted: new Set([retryTargetNode.id]),
  attempts: [{ status: 429 }],
  logicalAttempts: 8,
  dispatches: 8,
  hedges: 0,
  failureKinds,
  logger: { info() {}, error() {}, debug() {} },
  requestId: 'retry-test-request',
  maxAttempts: 8,
  maxDispatches: 8,
  requestedModel: retrySource,
  nodes: [retryTargetNode],
  knownModels: new Set([retrySource, retryTarget]),
});
const exhausted = (kinds, requestEnv = retryEnv) =>
  buildExhaustedResponse(
    new Request('https://gateway.invalid/v1/chat/completions'),
    requestEnv,
    'openai_chat',
    'retry-test-request',
    retrySource,
    retryState(kinds),
    { 1: [], 2: [retryTargetNode] },
    false,
    { route: 'openai_chat', model: retrySource, protocol: 'openai', surface: 'chat_completions' },
    new Set([retrySource, retryTarget]),
    true,
  );
const mixedRetry = exhausted({ rate_limit: 4, headers_timeout: 4 });
assert.equal(mixedRetry.status, 503, 'legacy requests preserve the documented 503 exhaustion contract');
assert.equal(mixedRetry.headers.get('x-gateway-error-code'), 'gateway_attempt_budget_exhausted');
assert.ok(Number(mixedRetry.headers.get('retry-after')) >= 15, 'mixed 429/timeout exhaustion retains the configured fallback model cooldown');
const mixedRetryBody = await mixedRetry.json();
assert.equal(mixedRetryBody.error.details?.retry_after_ms, Number(mixedRetry.headers.get('retry-after')) * 1000);
assert.equal(mixedRetry.headers.get('x-should-retry'), 'false', 'long family cooldown must stop immediate SDK replay');
assert.equal(mixedRetry.headers.get('x-gateway-retryable'), 'true', 'a later retry remains possible after the declared cooldown');
assert.equal(mixedRetry.headers.get('x-gateway-retryable'), 'true', 'recovery after the declared cooldown remains possible');
assert.match(mixedRetryBody.error.message, /^503 \| .*retry after [0-9]+s\.$/, 'long cooldown must be a concise status-first hint');
const pureRateLimit = exhausted({ rate_limit: 8 });
assert.equal(pureRateLimit.status, 503);
assert.equal(pureRateLimit.headers.get('x-should-retry'), null, 'pure 429 capacity failures retain the legacy SDK retry contract');
const guardedMixedRetry = exhausted({ rate_limit: 4, headers_timeout: 4 }, { ...retryEnv, AIG_REQUEST_ADMISSION: 'true' });
assert.equal(guardedMixedRetry.status, 503);
assert.ok(Number(guardedMixedRetry.headers.get('retry-after')) >= 15, 'admission mode must retain model-family Retry-After');
assert.equal(guardedMixedRetry.headers.get('x-should-retry'), 'false');
const guardedPureRateLimit = exhausted({ rate_limit: 8 }, { ...retryEnv, AIG_REQUEST_ADMISSION: 'true' });
assert.equal(guardedPureRateLimit.status, 503);
const timeoutRetry = exhausted({ headers_timeout: 8 });
assert.equal(timeoutRetry.status, 503);
assert.ok(Number(timeoutRetry.headers.get('retry-after')) >= 15, 'timeout-only cooldown must preserve its real wait');
assert.equal(timeoutRetry.headers.get('x-should-retry'), 'false', 'timeout-only cooldown prevents immediate SDK replay');

const diagnosticNode = {
  ...retryTargetNode,
  id: 'tier2-effective-model-diagnostic',
  models: { [retrySource]: 'physical-source', [retryTarget]: 'physical-target' },
};
const diagnosticLogs = [];
const diagnosticState = {
  ...retryState({}),
  attempted: new Set(),
  attempts: [],
  logicalAttempts: 0,
  dispatches: 0,
  logger: { info: (message) => diagnosticLogs.push(message), error() {}, debug() {} },
  nodes: [diagnosticNode],
};
recordOutcome(
  diagnosticState,
  diagnosticNode,
  { kind: 'headers_timeout', action: 'neutral', counted: false, cooldownMs: 0 },
  {
    state: diagnosticState,
    env: {},
    logger: diagnosticState.logger,
    requestId: 'attempt-model-diagnostic-test',
    requestedModel: retrySource,
    reqDescriptor: { model: retryTarget, route: 'openai_chat', protocol: 'openai', surface: 'chat_completions' },
    upstreamProtocol: 'openai',
    surface: 'chat_completions',
    attemptStartMs: 10_000,
    attemptDeadlineMs: 15_000,
    attemptSettlement: { observedUsage: null, settled: true },
  },
  { latencyMs: 500, status: 504 },
);
assert.equal(diagnosticState.dispatches, 1);
assert.equal(diagnosticState.attempts[0].effective_model, retryTarget);
assert.equal(diagnosticState.attempts[0].upstream_model, 'physical-target');
assert.equal(diagnosticState.attempts[0].attempt_window_ms, 5_000);
assert.equal(diagnosticState.attempts[0].kind, 'headers_timeout');
assert.ok(diagnosticLogs[0].includes('model=retry-source=>retry-target->physical-target'), 'fallback diagnostics use the dispatched model');
assert.ok(diagnosticLogs[0].includes('attempt_window_ms=5000'), 'timeout diagnostics expose the actual reserved attempt window');
assert.ok(!diagnosticLogs[0].includes('physical-source'), 'the source model mapping must not be misattributed');

recordOutcome(
  diagnosticState,
  diagnosticNode,
  { kind: 'headers_timeout', action: 'neutral', counted: false, cooldownMs: 0 },
  {
    state: diagnosticState,
    env: {},
    logger: diagnosticState.logger,
    requestId: 'legacy-outcome-diagnostic-test',
    requestedModel: retrySource,
    attemptSettlement: { observedUsage: null, settled: true },
  },
  { latencyMs: 2, status: 504 },
);
assert.equal(diagnosticState.attempts[1].effective_model, retrySource, 'legacy callers without descriptors retain the requested model');
assert.equal(diagnosticState.attempts[1].upstream_model, 'physical-source', 'legacy callers retain their original physical model mapping');
const rpmEpoch = 1_000_000;
__resetKeyRpmForTests();
for (let i = 0; i < 5_000; i++) {
  assert.equal(admitKeyRequest(`group-${i}`, 1, rpmEpoch + i).ok, true);
}
assert.equal(admitKeyRequest('group-0', 1, rpmEpoch + 5_000).ok, false, 'an active group remains throttled');
assert.equal(admitKeyRequest('group-5000', 1, rpmEpoch + 5_001).ok, true);
assert.equal(getKeyRpmSnapshot('group-0', rpmEpoch + 5_002).used, 1, 'recently denied group retains its history');
assert.equal(getKeyRpmSnapshot('group-1', rpmEpoch + 5_002).used, 0, 'only the oldest group is evicted');
assert.equal(getKeyRpmSnapshot('group-2', rpmEpoch + 5_002).used, 1, 'no extra rate-limit histories are discarded');

__resetKeyRpmForTests();
for (let i = 0; i < 5_000; i++) recordAuthFailure(`invalid-${i}`, rpmEpoch + i);
recordAuthFailure('invalid-0', rpmEpoch + 5_000);
recordAuthFailure('invalid-5000', rpmEpoch + 5_001);
assert.equal(admitAuthAttempt('invalid-0', 1, rpmEpoch + 5_002).ok, false, 'active invalid credential stays throttled');
assert.equal(admitAuthAttempt('invalid-1', 1, rpmEpoch + 5_002).ok, true, 'only the oldest invalid fingerprint is evicted');
assert.equal(admitAuthAttempt('invalid-2', 1, rpmEpoch + 5_002).ok, false, 'another invalid fingerprint remains throttled');
__resetKeyRpmForTests();

__resetTier1StateForTests();
__resetSharedTier1CooldownsForTests();
let kvReads = 0;
let kvWrites = 0;
const kv = {
  async get() {
    kvReads++;
    return null;
  },
  async put() {
    kvWrites++;
  },
};
const kvEnv = { TIER1_AFFINITY: kv };
const warmReadClock = Date.now();
await hydrateSharedTier1Cooldowns(kvEnv, warmReadClock, [{ id: 'metric-test-account' }, 'metric-test-account']);
assert.equal(snapshotSharedTier1Cooldowns().reads, 1);
const originalPromiseAll = Promise.all;
let warmReadPromiseBatches = 0;
Promise.all = (values) => {
  warmReadPromiseBatches++;
  return originalPromiseAll.call(Promise, values);
};
try {
  await hydrateSharedTier1Cooldowns(kvEnv, warmReadClock, [{ id: 'metric-test-account' }]);
} finally {
  Promise.all = originalPromiseAll;
}
assert.equal(warmReadPromiseBatches, 0, 'warm cooldown hydration skips an empty read task batch');
const tasks = [];
const now = Date.now();
adoptTier1Cooldown({ node: 'metric-test-account', until: now + 600_000, reason: 'auth' }, now);
shareLongTier1Cooldowns(
  kvEnv,
  {
    waitUntil(task) {
      tasks.push(task);
    },
  },
  'metric-test-account',
  now,
);
await Promise.all(tasks);
assert.equal(kvWrites, 1);
assert.equal(snapshotSharedTier1Cooldowns().writes, 1);
const before = kvReads;
const response = await metricsResponse(new Request('https://gateway.example/metrics'), {}, 'metrics-test');
const body = await response.text();
assert.equal(response.status, 200);
assert.match(body, /gateway_tier1_accounts_configured\{\} 0/);
assert.match(body, /gateway_tier1_shared_kv_writes_total\{\} 1/);
assert.match(body, /gateway_tier1_shared_kv_reads_total\{\} 2/);
assert.equal(kvReads, before, 'reading metrics must not cause more KV requests');
__resetSharedTier1CooldownsForTests();
__resetTier1StateForTests();

let readAttempts = 0;
const readRetryEnv = {
  TIER1_AFFINITY: {
    async get() {
      readAttempts++;
      if (readAttempts === 1) throw new Error('transient KV read failure');
      return JSON.stringify([{ node: 'read-retry-account', until: Date.now() + 900_000, reason: 'auth' }]);
    },
    async put() {},
  },
};
const readRetryClock = Date.now();
await hydrateSharedTier1Cooldowns(readRetryEnv, readRetryClock, [{ id: 'read-retry-account' }]);
assert.equal(snapshotSharedTier1Cooldowns().readFailures, 1);
await hydrateSharedTier1Cooldowns(readRetryEnv, readRetryClock + 16_000, [{ id: 'read-retry-account' }]);
assert.equal(readAttempts, 2, 'a failed shared cooldown read becomes eligible for a bounded retry');
assert.equal(snapshotSharedTier1Cooldowns().reads, 2);
assert.equal(snapshotSharedTier1Cooldowns().knownEntries, 1, 'the successful retry adopts shared cooldown state');
__resetSharedTier1CooldownsForTests();

let timeoutReadAttempts = 0;
let resolveTimedOutRead;
const timeoutReadEnv = {
  TIER1_AFFINITY: {
    async get() {
      timeoutReadAttempts++;
      if (timeoutReadAttempts === 1) return new Promise((resolve) => (resolveTimedOutRead = resolve));
      return null;
    },
    async put() {},
  },
};
const timeoutReadClock = Date.now();
await hydrateSharedTier1Cooldowns(timeoutReadEnv, timeoutReadClock, [{ id: 'stale-read-account' }]);
assert.equal(timeoutReadAttempts, 1, 'the first shared read is abandoned at its 50 ms deadline');
resolveTimedOutRead(JSON.stringify([{ node: 'stale-read-account', until: Date.now() + 900_000, reason: 'auth' }]));
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(snapshotSharedTier1Cooldowns().knownEntries, 0, 'a late result is discarded immediately after the read times out');
assert.equal(getTier1Account('stale-read-account').accountCooldownUntil ?? 0, 0, 'a timed out read cannot reapply a cleared cooldown');
await hydrateSharedTier1Cooldowns(timeoutReadEnv, timeoutReadClock + 16_000, [{ id: 'stale-read-account' }]);
assert.equal(timeoutReadAttempts, 2, 'a timed out shared read can be retried after backoff');
assert.equal(snapshotSharedTier1Cooldowns().knownEntries, 0, 'a newer empty KV read leaves no shared cooldowns');
__resetSharedTier1CooldownsForTests();

const retryClock = Date.now();
adoptTier1Cooldown({ node: 'retry-account', until: retryClock + 900_000, reason: 'auth' }, retryClock);
let retryWrites = 0;
let storedCooldown = null;
const retryKv = {
  async get() {
    return storedCooldown;
  },
  async put(_key, value) {
    retryWrites++;
    if (retryWrites === 1) throw new Error('transient KV write failure');
    storedCooldown = value;
  },
};
const retryTasks = [];
const retryContext = {
  waitUntil(task) {
    retryTasks.push(task);
  },
};
const sharedRetryEnv = { TIER1_AFFINITY: retryKv };
shareLongTier1Cooldowns(sharedRetryEnv, retryContext, 'retry-account', retryClock);
await Promise.all(retryTasks);
assert.equal(retryWrites, 1);
assert.equal(snapshotSharedTier1Cooldowns().writeFailures, 1);
assert.equal(snapshotSharedTier1Cooldowns().writes, 0);
shareLongTier1Cooldowns(sharedRetryEnv, retryContext, 'retry-account', retryClock + 1_000);
assert.equal(retryWrites, 1, 'a failed KV write must not be retried on each request');
shareLongTier1Cooldowns(sharedRetryEnv, retryContext, 'retry-account', retryClock + 61_000);
await Promise.all(retryTasks);
assert.equal(retryWrites, 2, 'next eligible cooldown event retries after backoff');
assert.equal(snapshotSharedTier1Cooldowns().writes, 1);
assert.equal(snapshotSharedTier1Cooldowns().writeFailures, 1);
assert.equal(JSON.parse(storedCooldown ?? '[]')[0]?.node, 'retry-account');
shareLongTier1Cooldowns(sharedRetryEnv, retryContext, 'retry-account', retryClock + 62_000);
assert.equal(retryWrites, 2, 'successfully shared cooldown must not be rewritten');
__resetSharedTier1CooldownsForTests();
__resetTier1StateForTests();

let failedRegistrationWrites = 0;
let releaseFailedRegistrationWrite;
let failedRegistrationWriteStarted;
const failedRegistrationGate = new Promise((resolve) => {
  releaseFailedRegistrationWrite = resolve;
});
const failedRegistrationStarted = new Promise((resolve) => {
  failedRegistrationWriteStarted = resolve;
});
const failedRegistrationEnv = {
  TIER1_AFFINITY: {
    async get() {
      return null;
    },
    async put() {
      failedRegistrationWriteStarted();
      await failedRegistrationGate;
      failedRegistrationWrites++;
    },
  },
};
const failedRegistrationNow = Date.now();
adoptTier1Cooldown({ node: 'registration-failure-account', until: failedRegistrationNow + 900_000, reason: 'auth' }, failedRegistrationNow);
const failedRegistrationContext = {
  waitUntil() {
    throw new Error('background task registration unavailable');
  },
};
shareLongTier1Cooldowns(failedRegistrationEnv, failedRegistrationContext, 'registration-failure-account', failedRegistrationNow);
const pendingWrite = waitForSharedTier1CooldownWrites(failedRegistrationContext);
await failedRegistrationStarted;
let hasFallbackSettled = false;
void pendingWrite.then(() => {
  hasFallbackSettled = true;
});
await Promise.resolve();
assert.equal(hasFallbackSettled, false, 'request fallback must wait while the shared KV write is pending');
releaseFailedRegistrationWrite();
await pendingWrite;
assert.equal(failedRegistrationWrites, 1, 'request fallback must await KV persistence after registration fails');
assert.equal(snapshotSharedTier1Cooldowns().writes, 1);
__resetSharedTier1CooldownsForTests();
__resetTier1StateForTests();

const entrypointRequest = new Request('https://gateway.example.invalid/health/ready');
const entrypointRequestUrl = entrypointRequest.url;
let entrypointUrlReads = 0;
Object.defineProperty(entrypointRequest, 'url', {
  get() {
    entrypointUrlReads++;
    return entrypointRequestUrl;
  },
});
const readiness = await gatewayWorker.fetch(entrypointRequest, {}, { waitUntil() {}, passThroughOnException() {} });
assert.equal(readiness.status, 503);
assert.equal(entrypointUrlReads, 1, 'Worker entrypoint reuses parsed routing context instead of rereading the request URL');

const multiKeyAuthEnv = {
  AIG_ACCESS_KEY_AIR: 'allocation-air-key',
  AIG_ACCESS_KEY_PRO: 'allocation-pro-key',
  AIG_ACCESS_KEY_MAX: 'allocation-max-key',
};
assert.equal((await authorizeCredentials(['allocation-invalid-key'], multiKeyAuthEnv)).authorized, false);
const previousUint8Array = Object.getOwnPropertyDescriptor(globalThis, 'Uint8Array');
const NativeUint8Array = globalThis.Uint8Array;
let candidateDigestViews = 0;
Object.defineProperty(globalThis, 'Uint8Array', {
  configurable: true,
  writable: true,
  value: new Proxy(NativeUint8Array, {
    construct(target, args) {
      candidateDigestViews++;
      return Reflect.construct(target, args, target);
    },
  }),
});
try {
  const authorization = await authorizeCredentials(['allocation-invalid-key', 'allocation-max-key'], multiKeyAuthEnv);
  assert.equal(authorization.authorized, true);
  assert.equal(authorization.group, 'MAX');
  assert.equal(candidateDigestViews, 2, 'candidate digest views are created once per credential across all Key comparisons');
} finally {
  if (previousUint8Array) Object.defineProperty(globalThis, 'Uint8Array', previousUint8Array);
  else delete globalThis.Uint8Array;
}

const previousCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
new Response(null);
new Response(new ReadableStream());
const boundedErrorResponse = new Response('upstream failure details');
const boundedResponse = new Response('upstream failure details');
const previousTextEncoder = Object.getOwnPropertyDescriptor(globalThis, 'TextEncoder');
const previousTextDecoder = Object.getOwnPropertyDescriptor(globalThis, 'TextDecoder');
const NativeTextEncoder = globalThis.TextEncoder;
const NativeTextDecoder = globalThis.TextDecoder;
const cacheWrites = [];
const cacheTasks = [];
let requestTextEncoderCreations = 0;
let requestTextDecoderCreations = 0;
Object.defineProperty(globalThis, 'TextEncoder', {
  configurable: true,
  writable: true,
  value: class extends NativeTextEncoder {
    constructor() {
      super();
      requestTextEncoderCreations++;
    }
  },
});
Object.defineProperty(globalThis, 'TextDecoder', {
  configurable: true,
  writable: true,
  value: class extends NativeTextDecoder {
    constructor(...args) {
      super(...args);
      requestTextDecoderCreations++;
    }
  },
});
Object.defineProperty(globalThis, 'caches', {
  configurable: true,
  value: {
    default: {
      async match(keyRequest) {
        Object.defineProperty(keyRequest, 'url', {
          configurable: true,
          get() {
            throw new Error('cache route hints must avoid parsing the cache URL');
          },
        });
        return undefined;
      },
      async put(_keyRequest, response) {
        cacheWrites.push(await response.text());
      },
    },
  },
});
try {
  const cacheRequest = new Request('https://gateway.example.invalid/v1/chat/completions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${base.AIG_ACCESS_KEY_AIR}`,
      'content-type': 'application/json',
      'x-gateway-cache': 'true',
    },
    body: JSON.stringify({ model: CUTOVER_MODEL, messages: [{ role: 'user', content: 'cache URL reuse' }] }),
  });
  const cacheRequestUrl = cacheRequest.url;
  let cacheRequestUrlReads = 0;
  Object.defineProperty(cacheRequest, 'url', {
    get() {
      cacheRequestUrlReads++;
      return cacheRequestUrl;
    },
  });
  const cacheEnv = {
    AIG_ACCESS_KEY_AIR: base.AIG_ACCESS_KEY_AIR,
    AIG_ACCESS_MODELS_AIR: '*',
    AIG_EDGE_CACHE_HMAC_KEY: 'h'.repeat(32),
    AIG_INFERENCE_AUTH_KEY: 'a'.repeat(32),
    AIG_TIER1_NODES_01: JSON.stringify([node('cache-route-node')]),
    AIG_MODELS_CONFIG: JSON.stringify({ [CUTOVER_MODEL]: { policy: 'default' } }),
    AIG_POLICIES_CONFIG: JSON.stringify({ default: { max_attempts: 1, tier_attempts: { tier1: 1 }, hedge: { enabled: false } } }),
    AIG_INFERENCE_SERVICE: {
      async fetch() {
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-cache-route',
            object: 'chat.completion',
            created: 1,
            model: CUTOVER_MODEL,
            choices: [{ index: 0, message: { role: 'assistant', content: 'cached' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { 'content-type': 'application/json', 'x-aig-result': 'dispatched' } },
        );
      },
    },
  };
  const cacheResponse = await gatewayWorker.fetch(cacheRequest, cacheEnv, {
    waitUntil(task) {
      cacheTasks.push(task);
    },
    passThroughOnException() {},
  });
  assert.equal(cacheResponse.status, 200, await cacheResponse.clone().text());
  assert.equal(cacheResponse.headers.get('x-gateway-cache-status'), 'MISS');
  assert.equal(cacheRequestUrlReads, 1, 'cache-enabled Worker requests reuse the entrypoint URL');
  await Promise.all(cacheTasks);
  assert.equal(cacheWrites.length, 1, 'known cache route avoids reparsing the generated cache URL');
  const affinityEnv = {
    AIG_AFFINITY_WRITE: '1',
    TIER1_AFFINITY: {
      async get() {
        return null;
      },
      async put() {},
    },
  };
  assert.equal(await readTier1Affinity(affinityEnv, 'encoder-reuse-session-001'), null);

  const perceptionSecret = 'p'.repeat(32);
  const perceptionBody = JSON.stringify({ model: CUTOVER_MODEL, messages: [] });
  const perception = buildPerceptionRequest(
    {
      AIG_PERCEPTION_AUTH_KEY: perceptionSecret,
      AIG_PERCEPTION_SERVICE: {
        async fetch() {
          return new Response(null, { status: 200 });
        },
      },
    },
    {
      request: new Request('https://gateway.example.invalid/v1/chat/completions'),
      requestId: 'perception-encoder-reuse',
      node: { id: 'perception-encoder-node' },
      logicalModel: CUTOVER_MODEL,
      surface: 'chat_completions',
      deadlineMs: Date.now() + 10_000,
      body: perceptionBody,
    },
  );
  assert.equal(Number(perception.headers.get('content-length')) > 0, true);
  const executionRequest = new Request('https://gateway.example.invalid/internal/execute', {
    headers: { 'x-aig-execution-auth': perceptionSecret },
  });
  assert.equal(authorizeExecutionRequest(executionRequest, perceptionSecret, 'x-aig-execution-auth'), true);
  assert.equal(requestTextEncoderCreations, 0, 'request paths reuse stateless UTF-8 encoders created at module startup');

  const decoderCreationsBeforeBoundedResponseRead = requestTextDecoderCreations;
  assert.deepEqual(await readBodyTextBounded(boundedResponse, 8), { text: 'upstream', isTruncated: true });
  assert.equal(await safeReadErrorBody(boundedErrorResponse), 'upstream failure details');
  assert.equal(
    requestTextDecoderCreations,
    decoderCreationsBeforeBoundedResponseRead,
    'bounded response reads reuse the UTF-8 decoder created at module startup',
  );

  const decoderCreationsBeforeCacheSafetyCheck = requestTextDecoderCreations;
  const cacheSafetyTasks = [];
  await storeEdgeCacheResponse(
    {
      waitUntil(task) {
        cacheSafetyTasks.push(task);
      },
    },
    new Request('https://gateway.example.invalid/v1/chat/completions'),
    new Response(JSON.stringify({ id: 'cache-safe-response' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
    60,
    false,
    'openai_chat',
  );
  await Promise.all(cacheSafetyTasks);
  assert.equal(cacheWrites.at(-1), JSON.stringify({ id: 'cache-safe-response' }));
  assert.equal(
    requestTextDecoderCreations,
    decoderCreationsBeforeCacheSafetyCheck,
    'cache JSON safety checks reuse the UTF-8 decoder created at module startup',
  );
} finally {
  if (previousCaches) Object.defineProperty(globalThis, 'caches', previousCaches);
  else delete globalThis.caches;
  if (previousTextEncoder) Object.defineProperty(globalThis, 'TextEncoder', previousTextEncoder);
  else delete globalThis.TextEncoder;
  if (previousTextDecoder) Object.defineProperty(globalThis, 'TextDecoder', previousTextDecoder);
  else delete globalThis.TextDecoder;
}

console.log(
  'Two-Tier runtime contracts passed (Tier 1 to Tier 2 429/503 recovery, ignored-stream JSON fallback, routing, private credentials and fail-closed migration guards).',
);
