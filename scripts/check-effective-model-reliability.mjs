#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { recordNodeSuccess, recordTier1NonStreamTtft } from '../apps/gateway/attempt/observability.ts';
import { recordOutcome, rotateWithNeutralEnd } from '../apps/gateway/attempt/outcome.ts';
import {
  failedDomainNodeIds,
  modelFailureDomainKey,
  physicalRouteFailureDomainKey,
  rememberFailedDomains,
} from '../apps/gateway/policy/model-fallback.ts';
import { evaluateRouteFeasibility } from '../apps/gateway/policy/route-feasibility.ts';
import { buildBudgetExhaustedResponse, buildClientErrorResponse, summarizeFailoverAttempts } from '../apps/gateway/response/errors.ts';
import { loadExecutionConfig } from '../src/config/nodes.ts';
import { classifyUpstreamStatus, KIND } from '../src/reliability/classify.ts';
import { __resetKeyGroupForTests, credentialPeers, credentialSlotId, noteKeyGroup429 } from '../src/reliability/shared-credential-group.ts';
import { __resetTier1CapacityForTests, recordCapacityObservation, tier1CapacityPrediction } from '../src/reliability/tier1-capacity.ts';
import {
  __resetTier1HeatForTests,
  recordTier1ProviderModelRateLimit,
  recordTier1ProviderModelSuccess,
  tier1ProviderModelHeatFactor,
  tier1ProviderModelRateLimitCount,
} from '../src/reliability/tier1-heat.ts';
import { __resetTier1StateForTests, getTier1Account, getTier1Model, getTier1ModelPerf, recordTier1Ttft } from '../src/reliability/tier1-state.ts';
import { calculateTier1Score, tier1TokenThroughputBaseline, tier1TtftBaseline } from '../src/scheduler/tier1-scoring.ts';

const missing422 = classifyUpstreamStatus(422, new Headers(), {}, Date.now(), 'No endpoints found for model physical-max');
assert.equal(missing422.kind, KIND.MODEL_MISSING);
assert.equal(missing422.action, 'rotate');
assert.equal(missing422.modelScoped, true);
const unavailable422 = classifyUpstreamStatus(422, new Headers(), {}, Date.now(), '{"error":{"code":"model_unavailable"}}');
assert.equal(unavailable422.kind, KIND.MODEL_MISSING);
assert.equal(unavailable422.action, 'rotate');
const noProviders422 = classifyUpstreamStatus(422, new Headers(), {}, Date.now(), 'No available providers');
assert.equal(noProviders422.kind, KIND.MODEL_MISSING);
assert.equal(noProviders422.action, 'rotate');
const endpoint422 = classifyUpstreamStatus(422, new Headers(), {}, Date.now(), '{"error":{"code":"endpoint_not_found"}}');
assert.equal(endpoint422.kind, KIND.ENDPOINT_NOT_FOUND);
assert.equal(endpoint422.action, 'rotate');
assert.equal(endpoint422.counted, false);
const invalid422 = classifyUpstreamStatus(422, new Headers(), {}, Date.now(), 'invalid request body: required field missing');
assert.equal(invalid422.kind, KIND.CLIENT);
assert.equal(invalid422.action, 'stop');
const invalid400 = classifyUpstreamStatus(400, new Headers(), {}, Date.now(), 'invalid JSON in request body');
assert.equal(invalid400.action, 'stop', 'malformed client payload must not rotate across Keys');
const compatible400 = classifyUpstreamStatus(400, new Headers(), {}, Date.now(), 'unsupported parameter: reasoning_effort');
assert.equal(compatible400.action, 'rotate', 'provider-specific 400 can use another Key');
const incompatible422 = classifyUpstreamStatus(422, new Headers(), {}, Date.now(), 'unsupported parameter: stream_options');
assert.equal(incompatible422.action, 'rotate', 'explicit 422 protocol incompatibility may rotate');
assert.equal(incompatible422.counted, false);
const unsupportedTool422 = classifyUpstreamStatus(422, new Headers(), {}, Date.now(), 'This model does not support tools');
assert.equal(unsupportedTool422.kind, KIND.CLIENT, 'unsupported tools is not a missing physical model');
assert.equal(unsupportedTool422.action, 'rotate');
for (const code of ['unsupported_parameter', 'unsupported_value', 'unknown_parameter', 'unsupported_tool_type']) {
  const result = classifyUpstreamStatus(422, new Headers(), {}, Date.now(), JSON.stringify({ error: { code, param: 'reasoning.effort' } }));
  assert.equal(result.kind, KIND.CLIENT, code);
  assert.equal(result.action, 'rotate', code);
  assert.equal(result.counted, false, code);
}
for (const code of ['model_not_found', 'invalid_model', 'deployment_not_found']) {
  const result = classifyUpstreamStatus(422, new Headers(), {}, Date.now(), JSON.stringify({ error: { code } }));
  assert.equal(result.kind, KIND.MODEL_MISSING, code);
  assert.equal(result.action, 'rotate', code);
  assert.equal(result.modelScoped, true, code);
}
const schema422 = classifyUpstreamStatus(
  422,
  new Headers(),
  {},
  Date.now(),
  JSON.stringify({ detail: [{ type: 'extra_forbidden', loc: ['body', 'reasoning_effort'], msg: 'Extra inputs are not permitted' }] }),
);
assert.equal(schema422.action, 'rotate', 'top-level unsupported Code parameter may use another node');
for (const field of ['temperature', 'top_p', 'presence_penalty', 'frequency_penalty', 'seed', 'logprobs']) {
  const optionalField422 = classifyUpstreamStatus(
    422,
    new Headers(),
    {},
    Date.now(),
    JSON.stringify({ detail: [{ type: 'extra_forbidden', loc: ['body', field] }] }),
  );
  assert.equal(optionalField422.action, 'rotate', field + ' is an optional upstream parameter, not malformed client JSON');
  assert.equal(optionalField422.physicalRouteFailure, true);
}
const malformedSchema422 = classifyUpstreamStatus(
  422,
  new Headers(),
  {},
  Date.now(),
  JSON.stringify({
    detail: [
      { type: 'extra_forbidden', loc: ['body', 'reasoning_effort'] },
      { type: 'missing', loc: ['body', 'messages'] },
    ],
  }),
);
assert.equal(malformedSchema422.action, 'stop', 'missing required fields must never trigger a Key rotation');
const nestedSchema422 = classifyUpstreamStatus(
  422,
  new Headers(),
  {},
  Date.now(),
  JSON.stringify({ detail: [{ type: 'extra_forbidden', loc: ['body', 'tools', 0, 'function', 'parameters'] }] }),
);
assert.equal(nestedSchema422.action, 'stop', 'malformed nested tools are client-owned');
const machineEndpoint422 = classifyUpstreamStatus(422, new Headers(), {}, Date.now(), '{"error":{"code":"unsupported_endpoint"}}');
assert.equal(machineEndpoint422.kind, KIND.ENDPOINT_NOT_FOUND);
assert.equal(machineEndpoint422.action, 'rotate');
for (const code of ['invalid_request_error', 'context_length_exceeded', 'invalid_json']) {
  const result = classifyUpstreamStatus(422, new Headers(), {}, Date.now(), JSON.stringify({ error: { code, message: 'Invalid request body' } }));
  assert.equal(result.action, 'stop', 'genuine client 422 must not consume alternate Keys');
}
const opaque422 = classifyUpstreamStatus(422, new Headers(), {}, Date.now(), '{"error":{"message":"Unprocessable entity"}}');
assert.equal(opaque422.action, 'rotate', 'opaque 422 may try another physical route');
assert.equal(opaque422.uncertain422, true);
assert.equal(opaque422.physicalRouteFailure, true);
assert.equal(classifyUpstreamStatus(422, new Headers(), {}, Date.now(), '{"error":{"code":"invalid_json"}}').action, 'stop');
const unavailable503 = classifyUpstreamStatus(503, new Headers(), {}, Date.now(), 'temporarily unavailable');
assert.equal(unavailable503.action, 'rotate');

const source = 'Code-Ultra';
const effective = 'Code-Max';
const node = {
  id: 'free-key-model-target',
  tier: 'tier-1',
  provider: 'offline-provider',
  protocol: 'openai',
  surfaces: ['chat_completions'],
  models: { [source]: 'physical-ultra', [effective]: 'physical-max' },
};
const feasibilityNode = { ...node };
const feasibilityRequest = {
  route: 'openai_chat',
  model: source,
  protocol: 'openai',
  surface: 'chat_completions',
};
const feasibilityTiers = { 1: [feasibilityNode], 2: [] };
const feasibilityEnv = { AIG_PROTOCOL_FALLBACKS: 'disable' };
const includedFeasibility = evaluateRouteFeasibility({
  route: feasibilityRequest.route,
  requestedModel: source,
  requestDescriptor: feasibilityRequest,
  tiers: feasibilityTiers,
  env: feasibilityEnv,
});
assert.equal(includedFeasibility.reachable, true, 'supported candidates remain reachable without exclusions');
const excludedFeasibility = evaluateRouteFeasibility({
  route: feasibilityRequest.route,
  requestedModel: source,
  requestDescriptor: feasibilityRequest,
  tiers: feasibilityTiers,
  env: feasibilityEnv,
  excludedNodeIds: new Set([feasibilityNode.id]),
});
assert.equal(excludedFeasibility.reachable, false, 'failed-domain candidates are skipped during feasibility scans');
const fallbackFeasibilityNode = { ...node, id: 'fallback-feasibility-node', protocol: 'anthropic', surfaces: ['messages'] };
const fallbackFeasibilityTiers = { 1: [fallbackFeasibilityNode], 2: [] };
const fallbackFeasibilityEnv = {};
const supportedFallbackFeasibility = evaluateRouteFeasibility({
  route: feasibilityRequest.route,
  requestedModel: source,
  requestDescriptor: feasibilityRequest,
  tiers: fallbackFeasibilityTiers,
  env: fallbackFeasibilityEnv,
});
assert.deepEqual(supportedFallbackFeasibility.fallbacks, [{ protocol: 'anthropic', surface: 'messages' }]);
const excludedFallbackFeasibility = evaluateRouteFeasibility({
  route: feasibilityRequest.route,
  requestedModel: source,
  requestDescriptor: feasibilityRequest,
  tiers: fallbackFeasibilityTiers,
  env: fallbackFeasibilityEnv,
  excludedNodeIds: new Set([fallbackFeasibilityNode.id]),
});
assert.equal(excludedFallbackFeasibility.reachable, false, 'failed-domain candidates are skipped from protocol fallback feasibility');
const otherKey = { ...node, id: 'another-physical-key' };
const skippedPeer = { ...node, id: 'skipped-before-dispatch' };
const domains = new Set();
const keyNodes = new Map([node, otherKey, skippedPeer].map((entry) => [entry.id, entry]));
rememberFailedDomains(domains, keyNodes, new Set([node.id, skippedPeer.id]), source, [
  { node_id: node.id, dispatched: true, kind: 'server' },
  { node_id: skippedPeer.id, dispatched: false, kind: 'server' },
]);
const forbidden = failedDomainNodeIds([node, otherKey, skippedPeer], effective, domains);
assert.equal(forbidden.has(node.id), true, 'failed Key must be excluded for a different physical model');
assert.equal(forbidden.has(otherKey.id), false, 'fresh Key must remain eligible');
assert.equal(forbidden.has(skippedPeer.id), false, 'un-dispatched peer must remain eligible for other models');
assert.equal(failedDomainNodeIds([node, otherKey, skippedPeer], source, domains).has(skippedPeer.id), true);
let failedDomainNodeScans = 0;
const scanCountedNodes = new Proxy([node, otherKey, skippedPeer], {
  get(target, property, receiver) {
    if (property === Symbol.iterator) {
      return function* () {
        failedDomainNodeScans++;
        yield* target;
      };
    }
    return Reflect.get(target, property, receiver);
  },
});
const failedDomainCache = new Map();
const firstCachedExclusions = failedDomainNodeIds(scanCountedNodes, source, domains, undefined, undefined, failedDomainCache);
const secondCachedExclusions = failedDomainNodeIds(scanCountedNodes, source, domains, undefined, undefined, failedDomainCache);
assert.equal(failedDomainNodeScans, 1, 'unchanged failure domains reuse the cached node exclusion scan');
assert.equal(secondCachedExclusions, firstCachedExclusions);
const previousFailureDomainCount = domains.size;
domains.add(modelFailureDomainKey(otherKey, 'another-effective-model'));
assert.equal(domains.size, previousFailureDomainCount + 1);
failedDomainNodeIds(scanCountedNodes, source, domains, undefined, undefined, failedDomainCache);
assert.equal(failedDomainNodeScans, 2, 'new failure domains invalidate the cached node exclusion scan');
const requestHandlerSource = readFileSync(new URL('../apps/gateway/request-handler.ts', import.meta.url), 'utf8');
assert.match(
  requestHandlerSource,
  /const cached = failedDomainFeasibilityCache\?\.get\(model\);\s*if \(cached\?\.failedDomainCount === failedDomains\.size\) return cached\.result;/,
  'model feasibility must be reused only while the request failure-domain state is unchanged',
);
assert.match(requestHandlerSource, /failedDomainFeasibilityCache \?\?= new Map\(\)/, 'feasibility cache must be allocated lazily');
assert.match(requestHandlerSource, /tiers,\s*env,\s*excludedNodeIds,/, 'feasibility scans must filter failed domains without copying tier arrays');
assert.doesNotMatch(requestHandlerSource, /scopedTiers\[tierNumber\]\.push/, 'failed-domain feasibility must not build filtered tier arrays');
const reusableNodeIds = new Set(['stale-node']);
assert.equal(failedDomainNodeIds([node, otherKey, skippedPeer], source, domains, undefined, reusableNodeIds), reusableNodeIds);
assert.deepEqual([...reusableNodeIds], [node.id, skippedPeer.id], 'reusable exclusion sets clear stale IDs before collecting failures');
const missingOnlyDomains = new Set();
rememberFailedDomains(missingOnlyDomains, keyNodes, new Set([node.id]), source, [{ node_id: node.id, dispatched: true, kind: 'model_missing' }]);
assert.equal(
  failedDomainNodeIds([node, otherKey], effective, missingOnlyDomains).has(node.id),
  false,
  'a missing model must not disable other models on the same Key',
);

const groupedA = { ...node, id: 'nvidia-04', baseUrl: 'https://integrate.api.nvidia.com/v1', keyGroup: 'nvidia-key-04' };
const groupedOmni = { ...node, id: 'omni-04', baseUrl: groupedA.baseUrl, keyGroup: 'nvidia-key-04', models: { Omni: 'physical-omni' } };
const groupedAlias = { ...node, id: 'alias-04', baseUrl: groupedA.baseUrl, keyGroup: 'nvidia-key-04', models: { Alias: 'physical-max' } };
const separateGroup = { ...groupedOmni, id: 'omni-05', keyGroup: 'nvidia-key-05' };
assert.deepEqual(
  credentialPeers([groupedA, groupedOmni, separateGroup], groupedA).map((x) => x.id),
  ['omni-04'],
);
assert.equal(credentialSlotId(groupedA), credentialSlotId(groupedOmni));
assert.notEqual(credentialSlotId(groupedA), credentialSlotId(separateGroup));
const adoptedIdentityNode = { ...groupedA, id: 'adopted-identity-node' };
const beforeIdentityAdoption = credentialSlotId(adoptedIdentityNode);
adoptedIdentityNode.credentialIdentity = 'private-center-credential';
assert.equal(
  credentialSlotId(adoptedIdentityNode),
  JSON.stringify(['inferred-key', adoptedIdentityNode.provider, adoptedIdentityNode.credentialIdentity]),
  'credential slot cache refreshes when the private center adopts an inferred identity',
);
assert.notEqual(credentialSlotId(adoptedIdentityNode), beforeIdentityAdoption);
const keyDomainTransitionNode = { ...groupedA, id: 'key-domain-transition-node' };
failedDomainNodeIds([keyDomainTransitionNode], effective, new Set(['unrelated-domain']));
keyDomainTransitionNode.credentialIdentity = 'transitioned-private-center-credential';
const adoptedKeyFailureDomains = new Set();
rememberFailedDomains(adoptedKeyFailureDomains, new Map([[keyDomainTransitionNode.id, keyDomainTransitionNode]]), new Set(), effective, [
  { node_id: keyDomainTransitionNode.id, dispatched: true, kind: 'auth' },
]);
assert.equal(
  failedDomainNodeIds([keyDomainTransitionNode], effective, adoptedKeyFailureDomains).has(keyDomainTransitionNode.id),
  true,
  'key failure domain cache refreshes after private center identity adoption',
);
const modelDomainTransitionNode = { ...groupedA, id: 'model-domain-transition-node', models: { [effective]: 'physical-before' } };
const previousModelDomain = modelFailureDomainKey(modelDomainTransitionNode, effective);
modelDomainTransitionNode.models[effective] = 'physical-after';
assert.equal(
  failedDomainNodeIds([modelDomainTransitionNode], effective, new Set([previousModelDomain])).has(modelDomainTransitionNode.id),
  false,
  'model failure domain cache refreshes after physical model mapping changes',
);
const identityModelDomainNode = { ...groupedA, id: 'identity-model-domain-node', models: { [effective]: 'physical-max' } };
const previousIdentityModelDomain = modelFailureDomainKey(identityModelDomainNode, effective);
identityModelDomainNode.credentialIdentity = 'private-center-model-credential';
assert.equal(
  failedDomainNodeIds([identityModelDomainNode], effective, new Set([previousIdentityModelDomain])).has(identityModelDomainNode.id),
  false,
  'model failure domain cache refreshes after private center identity adoption',
);
__resetKeyGroupForTests();
assert.equal(noteKeyGroup429(groupedA, 'physical-max', 100_000), 'model');
assert.equal(noteKeyGroup429(groupedOmni, 'physical-omni', 101_000), 'account');
assert.equal(noteKeyGroup429(separateGroup, 'physical-omni', 101_000), 'model');
__resetKeyGroupForTests();
__resetTier1HeatForTests();
const heatNow = 200_000;
const heatModel = 'physical-max';
recordTier1ProviderModelRateLimit('nvidia', heatModel, credentialSlotId(groupedA), heatNow);
recordTier1ProviderModelRateLimit('nvidia', heatModel, credentialSlotId(groupedOmni), heatNow + 1);
assert.equal(tier1ProviderModelRateLimitCount('nvidia', heatModel, heatNow + 1), 1, 'shared credentials must count as one quota source');
recordTier1ProviderModelRateLimit('nvidia', heatModel, credentialSlotId(separateGroup), heatNow + 2);
recordTier1ProviderModelRateLimit('nvidia', heatModel, 'other-independent-key', heatNow + 3);
assert.equal(tier1ProviderModelHeatFactor('nvidia', heatModel, heatNow + 3), 1.15, 'three independent limited credentials increase Provider cost');
recordTier1ProviderModelRateLimit('nvidia', heatModel, 'fourth-independent-key', heatNow + 4);
assert.equal(tier1ProviderModelHeatFactor('nvidia', heatModel, heatNow + 4), 1.35, 'four independent limited credentials trigger stronger avoidance');
recordTier1ProviderModelSuccess('nvidia', heatModel, credentialSlotId(groupedA), heatNow + 5);
assert.equal(tier1ProviderModelRateLimitCount('nvidia', heatModel, heatNow + 5), 3, 'successful shared key clears its heat evidence');
assert.equal(tier1ProviderModelHeatFactor('nvidia', heatModel, heatNow + 91_000), 1, 'old 429 heat must expire automatically');
__resetTier1HeatForTests();
const nodeInput = {
  id: 'test-node',
  provider: 'openai',
  base_url: 'https://example.invalid/v1',
  models: { Code: 'physical-code' },
  key_group: 'same-key',
  quota_group: 'shared-account',
  physical_model_quota_groups: { 'physical-code': 'code-rpm' },
};
const config = loadExecutionConfig({
  AIG_TIER1_NODES_01: JSON.stringify([nodeInput]),
  AIG_TIER1_CREDENTIALS_01: JSON.stringify({ 'test-node': 'test-only-credential' }),
});
assert.equal(config.nodes[0]?.keyGroup, 'same-key', 'config must retain declared non-secret Key group');
assert.equal(config.nodes[0]?.quotaGroup, 'shared-account', 'config must retain the explicit shared quota domain');
assert.equal(config.nodes[0]?.physicalModelQuotaGroups?.['physical-code'], 'code-rpm');
const invalidGroup = loadExecutionConfig({
  AIG_TIER1_NODES_01: JSON.stringify([{ ...nodeInput, key_group: 'INVALID GROUP' }]),
  AIG_TIER1_CREDENTIALS_01: JSON.stringify({ 'test-node': 'test-only-credential' }),
});
assert.equal(invalidGroup.nodes.length, 0, 'invalid shared Key group is rejected, not silently normalized');
const invalidPhysicalQuotaGroup = loadExecutionConfig({
  AIG_TIER1_NODES_01: JSON.stringify([{ ...nodeInput, physical_model_quota_groups: { 'unknown-model': 'code-rpm' } }]),
  AIG_TIER1_CREDENTIALS_01: JSON.stringify({ 'test-node': 'test-only-credential' }),
});
assert.equal(invalidPhysicalQuotaGroup.nodes.length, 0, 'unmapped physical quota domains are rejected');

const sharedPrimary = { ...node, baseUrl: 'https://provider.invalid/v1' };
const sharedPhysical = { ...node, id: 'same-provider-other-key', baseUrl: 'https://provider.invalid/v1' };
const differentPhysical = {
  ...node,
  id: 'different-physical',
  baseUrl: 'https://provider.invalid/v1',
  models: { [source]: 'other-upstream', [effective]: 'other-physical' },
};
const sharedNodes = new Map([sharedPrimary, sharedPhysical, differentPhysical].map((entry) => [entry.id, entry]));
const routeDomains = new Set();
rememberFailedDomains(routeDomains, sharedNodes, new Set([sharedPrimary.id]), source, [
  {
    node_id: node.id,
    effective_model: source,
    dispatched: true,
    surface: 'chat_completions',
    status: 422,
    kind: 'client',
  },
]);
const routeOptions = failedDomainNodeIds([node, sharedPhysical, differentPhysical], source, routeDomains, 'chat_completions');
assert.equal(routeOptions.has(sharedPhysical.id), true, 'do not retry an opaque 422 on an equivalent physical route');
assert.equal(routeOptions.has(differentPhysical.id), false, 'distinct physical models stay eligible');
const alternateSurface = failedDomainNodeIds([node, sharedPhysical], source, routeDomains, 'responses');
assert.equal(alternateSurface.has(sharedPhysical.id), false, 'different protocol surfaces are independent');
const switchedModel = failedDomainNodeIds([node, sharedPhysical], effective, routeDomains, 'chat_completions');
assert.equal(switchedModel.has(sharedPhysical.id), false, 'different physical models on the same Key remain usable');
for (const [field, value] of [
  ['tier', 'tier-2'],
  ['provider', 'changed-provider'],
  ['baseUrl', 'https://changed-provider.invalid/v1'],
  ['protocol', 'anthropic'],
  ['physicalModel', 'changed-physical'],
]) {
  const routeTransitionNode = { ...sharedPrimary, id: `route-domain-transition-${field}`, models: { ...sharedPrimary.models } };
  const previousRouteDomain = physicalRouteFailureDomainKey(routeTransitionNode, effective, 'chat_completions');
  if (field === 'physicalModel') routeTransitionNode.models[effective] = value;
  else routeTransitionNode[field] = value;
  assert.equal(
    failedDomainNodeIds([routeTransitionNode], effective, new Set([previousRouteDomain]), 'chat_completions').has(routeTransitionNode.id),
    false,
    `physical route failure domain cache refreshes after ${field} changes`,
  );
}
const surfaceTransitionNode = { ...sharedPrimary, id: 'route-domain-transition-surface' };
const previousSurfaceDomain = physicalRouteFailureDomainKey(surfaceTransitionNode, effective, 'chat_completions');
assert.equal(
  failedDomainNodeIds([surfaceTransitionNode], effective, new Set([previousSurfaceDomain]), 'responses').has(surfaceTransitionNode.id),
  false,
  'physical route failure domain cache refreshes after surface changes',
);

const logs = [];
const makeState = () => ({
  requestedModel: source,
  requestedModelAlias: source,
  requestId: 'offline-fallback',
  attempted: new Set(),
  attempts: [],
  logicalAttempts: 0,
  dispatches: 0,
  failureKinds: {},
  maxAttempts: 8,
  maxDispatches: 8,
  hedges: 0,
  logger: {
    info(message) {
      logs.push(message);
    },
    debug() {},
    error() {},
  },
});
const makeContext = (state) => ({
  state,
  requestedModel: source,
  reqDescriptor: { model: effective, route: 'openai_chat', protocol: 'openai', surface: 'chat_completions', bodyChars: 20 },
  tier1ReleaseToken: null,
  env: {},
  ctx: { waitUntil() {} },
  logger: state.logger,
  requestId: 'offline-fallback',
  upstreamProtocol: 'openai',
  surface: 'chat_completions',
  attemptStartMs: Date.now() - 150,
  attemptSettlement: { observedUsage: null, settled: true },
});

__resetTier1StateForTests();
const state = makeState();
const c = makeContext(state);
const opaquePeer = { ...node, id: 'same-physical-other-key', baseUrl: 'https://provider.invalid/v1' };
const opaqueThirdPeer = { ...opaquePeer, id: 'third-physical-key' };
const opaquePrimary = { ...node, baseUrl: 'https://provider.invalid/v1' };
const opaqueState = makeState();
opaqueState.nodes = [
  opaquePrimary,
  opaquePeer,
  opaqueThirdPeer,
  { ...opaquePeer, id: 'different-model', models: { [source]: 'other-ultra', [effective]: 'other-physical' } },
];
recordOutcome(opaqueState, opaquePrimary, opaque422, makeContext(opaqueState), { status: 422, latencyMs: 90 });
assert.equal(opaqueState.attempted.has(opaquePeer.id), false, 'first opaque 422 permits one alternate Key for the same route');
recordOutcome(opaqueState, opaquePeer, opaque422, makeContext(opaqueState), { status: 422, latencyMs: 90 });
assert.equal(opaqueState.attempted.has(opaqueThirdPeer.id), true, 'second opaque 422 blocks remaining equivalent Key routes');
assert.equal(opaqueState.attempted.has('different-model'), false, 'a different physical route remains available');
recordOutcome(state, node, classifyUpstreamStatus(503, new Headers(), {}, Date.now(), 'temporary unavailable'), c, { status: 503, latencyMs: 200 });
assert.equal(getTier1Model(node.id, effective).consecutiveFailures, 1);
assert.equal(getTier1Model(node.id, source).consecutiveFailures, 0);
assert.equal(state.attempts[0].effective_model, effective);
assert.equal(state.attempts[0].upstream_model, 'physical-max');
assert.equal(state.attempted.has(node.id), true, 'the failed Key is excluded from this request even with unused attempt slots');

recordOutcome(state, node, classifyUpstreamStatus(503, new Headers(), {}, Date.now(), 'temporary unavailable'), makeContext(state), {
  status: 503,
  latencyMs: 200,
});
assert.equal(getTier1Model(node.id, effective).consecutiveFailures, 2);
assert.equal(getTier1Model(node.id, source).cooldownUntil, 0);

__resetTier1StateForTests();
const groupedMap = new Map([groupedA, groupedOmni].map((entry) => [entry.id, entry]));
const scoped429 = new Set();
rememberFailedDomains(scoped429, groupedMap, new Set([groupedA.id]), effective, [
  { node_id: groupedA.id, dispatched: true, kind: 'rate_limit', rate_limit_scope: 'model' },
]);
assert.equal(
  failedDomainNodeIds([groupedOmni], 'Omni', scoped429).has(groupedOmni.id),
  true,
  'model 429 must exclude the same Key across request-scoped model fallback',
);
const account429 = new Set();
rememberFailedDomains(account429, groupedMap, new Set([groupedA.id]), effective, [
  { node_id: groupedA.id, dispatched: true, kind: 'rate_limit', rate_limit_scope: 'account' },
]);
assert.equal(failedDomainNodeIds([groupedOmni], 'Omni', account429).has(groupedOmni.id), true, 'account 429 must exclude sibling node ID');

__resetTier1StateForTests();
const groupCooldownState = makeState();
groupCooldownState.nodes = [groupedA, groupedOmni, groupedAlias, separateGroup];
recordOutcome(
  groupCooldownState,
  groupedA,
  classifyUpstreamStatus(429, new Headers(), {}, Date.now(), 'daily quota exhausted'),
  makeContext(groupCooldownState),
  {
    status: 429,
    latencyMs: 50,
  },
);
assert.ok(getTier1Account(groupedOmni.id).accountCooldownUntil > Date.now(), 'shared Key inherits account-wide cooldown');
assert.equal(getTier1Account(separateGroup.id).accountCooldownUntil, 0, 'other Key group remains usable');

__resetTier1StateForTests();
const modelCooldownState = makeState();
modelCooldownState.nodes = [groupedA, groupedOmni, groupedAlias];
recordOutcome(
  modelCooldownState,
  groupedA,
  classifyUpstreamStatus(429, new Headers(), {}, Date.now(), 'requests per minute'),
  makeContext(modelCooldownState),
  {
    status: 429,
    latencyMs: 50,
  },
);
assert.ok(getTier1Model(groupedAlias.id, 'Alias').cooldownUntil > Date.now(), 'same physical model on the shared Key inherits model cooldown');
assert.equal(getTier1Account(groupedOmni.id).accountCooldownUntil, 0, 'model 429 does not cool the whole Key');
assert.equal(getTier1Model(groupedOmni.id, 'Omni').cooldownUntil, 0, 'different physical Omni model remains usable');
__resetTier1StateForTests();
const staleAfter429 = makeState();
recordOutcome(staleAfter429, node, classifyUpstreamStatus(503, new Headers(), {}, Date.now(), 'temporary outage'), makeContext(staleAfter429), {
  status: 503,
  latencyMs: 120,
});
assert.equal(staleAfter429.attempted.has(node.id), true);
recordOutcome(
  staleAfter429,
  node,
  classifyUpstreamStatus(429, new Headers({ 'Retry-After': '240' }), {}, Date.now(), 'quota exhausted'),
  makeContext(staleAfter429),
  { status: 429, latencyMs: 70 },
);
assert.equal(staleAfter429.failureKinds.rate_limit, 1, '429 must remain classified without reopening a spent Key');

__resetTier1StateForTests();
const staleAfterRefusal = makeState();
recordOutcome(
  staleAfterRefusal,
  node,
  classifyUpstreamStatus(503, new Headers(), {}, Date.now(), 'temporary outage'),
  makeContext(staleAfterRefusal),
  { status: 503, latencyMs: 120 },
);
rotateWithNeutralEnd(staleAfterRefusal, node, KIND.AUTH, makeContext(staleAfterRefusal), true);
assert.equal(staleAfterRefusal.attempted.has(node.id), true, 'pre-dispatch refusal must keep the Key excluded');
assert.equal(staleAfterRefusal.dispatches, 1, 'pre-dispatch rejection must not be charged as a Provider call');

__resetTier1StateForTests();
const staleAfterTierChange = makeState();
recordOutcome(
  staleAfterTierChange,
  node,
  classifyUpstreamStatus(503, new Headers(), {}, Date.now(), 'temporary outage'),
  makeContext(staleAfterTierChange),
  { status: 503, latencyMs: 120 },
);
const tokenNode = { ...node, id: 'token-node', tier: 'tier-2' };
recordOutcome(
  staleAfterTierChange,
  tokenNode,
  classifyUpstreamStatus(429, new Headers({ 'Retry-After': '15' }), {}, Date.now(), 'rate limit'),
  makeContext(staleAfterTierChange),
  { status: 429, latencyMs: 70 },
);
assert.equal(staleAfterTierChange.attempted.has(node.id), true, 'an older Tier 1 failure must remain excluded');

__resetTier1StateForTests();
const throttled = makeState();
recordOutcome(
  throttled,
  node,
  classifyUpstreamStatus(429, new Headers({ 'Retry-After': '15' }), {}, Date.now(), 'requests per minute'),
  makeContext(throttled),
  {
    status: 429,
    latencyMs: 80,
  },
);
assert.ok(getTier1Model(node.id, effective).cooldownUntil > Date.now());
assert.equal(getTier1Model(node.id, source).cooldownUntil, 0);

__resetTier1StateForTests();
const endpointPeers = [
  { ...node, id: 'same-endpoint-a', baseUrl: 'https://same.example/v1' },
  { ...node, id: 'same-endpoint-b', baseUrl: 'https://same.example/v1' },
  { ...node, id: 'different-endpoint', baseUrl: 'https://other.example/v1' },
  { ...node, id: 'different-model', baseUrl: 'https://same.example/v1', models: { [effective]: 'other-physical' } },
  { ...node, id: 'paid-same-endpoint', tier: 'tier-2', baseUrl: 'https://same.example/v1' },
  { ...node, id: 'different-surface', baseUrl: 'https://same.example/v1', surfaces: ['responses'] },
];
const endpointState = makeState();
endpointState.nodes = endpointPeers;
recordOutcome(endpointState, endpointPeers[0], classifyUpstreamStatus(404, new Headers(), {}, Date.now(), 'Not Found'), makeContext(endpointState), {
  status: 404,
  latencyMs: 20,
});
assert.equal(endpointState.attempted.has('same-endpoint-b'), true, 'equivalent free key should not re-dispatch a missing endpoint');
for (const id of ['different-endpoint', 'different-model', 'paid-same-endpoint', 'different-surface']) {
  assert.equal(endpointState.attempted.has(id), false, id + ' must remain eligible');
}
assert.equal(endpointState.logicalAttempts, 1, 'skipped duplicate endpoints must consume no extra attempts');
assert.equal(endpointState.dispatches, 1, 'skipped duplicate endpoints must consume no extra physical dispatch');
for (const body of [
  '{"error":{"code":"model_not_found"}}',
  '{"error":{"code":"model_access_denied"}}',
  '{"error":{"message":"You are not authorized to access model physical-max"}}',
]) {
  const modelAccess404 = classifyUpstreamStatus(404, new Headers(), {}, Date.now(), body);
  assert.equal(modelAccess404.kind, KIND.MODEL_MISSING, body);
  assert.equal(modelAccess404.modelScoped, true, body);
  const accessState = makeState();
  accessState.nodes = endpointPeers;
  recordOutcome(accessState, endpointPeers[0], modelAccess404, makeContext(accessState), { status: 404, latencyMs: 20 });
  assert.equal(accessState.attempted.has('same-endpoint-b'), false, 'model access 404 must preserve alternate Key');
}
const missingModelState = makeState();
missingModelState.nodes = endpointPeers;
recordOutcome(
  missingModelState,
  endpointPeers[0],
  classifyUpstreamStatus(404, new Headers(), {}, Date.now(), 'Model does not exist'),
  makeContext(missingModelState),
  { status: 404, latencyMs: 20 },
);
assert.equal(missingModelState.attempted.has('same-endpoint-b'), false, 'model-missing must not suppress a separate key');
const endpoint422State = makeState();
endpoint422State.nodes = endpointPeers;
recordOutcome(endpoint422State, endpointPeers[0], endpoint422, makeContext(endpoint422State), {
  status: 422,
  latencyMs: 20,
});
assert.equal(endpoint422State.attempted.has('same-endpoint-b'), true, 'explicit 422 endpoint rejection must skip equivalent routes');
assert.equal(endpoint422State.attempted.has('different-endpoint'), false);
assert.equal(endpoint422State.dispatches, 1);
const throttleState = makeState();
throttleState.nodes = endpointPeers;
recordOutcome(
  throttleState,
  endpointPeers[0],
  classifyUpstreamStatus(429, new Headers({ 'retry-after': '3' }), {}, Date.now(), 'rate limit'),
  makeContext(throttleState),
  { status: 429, latencyMs: 20 },
);
assert.equal(throttleState.attempted.has('same-endpoint-b'), false, '429 must not suppress a separate free key');

__resetTier1StateForTests();
const success = makeState();
const successContext = makeContext(success);
recordTier1NonStreamTtft(successContext, node, {}, () => true);
assert.ok((getTier1ModelPerf(node.id, effective)?.ttftEwma ?? 0) > 0);
assert.equal(getTier1ModelPerf(node.id, source)?.ttftEwma ?? null, null);

recordOutcome(success, node, classifyUpstreamStatus(503, new Headers(), {}, Date.now(), 'temporary unavailable'), makeContext(success), {
  status: 503,
  latencyMs: 100,
});
assert.equal(getTier1Model(node.id, effective).consecutiveFailures, 1);
recordNodeSuccess(successContext, node, 120);
assert.equal(getTier1Model(node.id, effective).consecutiveFailures, 0);
assert.equal(getTier1Model(node.id, source).consecutiveFailures, 0);
assert.ok(!JSON.stringify(success.attempts).includes('physical-ultra'), 'source model must not be blamed for target failure');
__resetTier1StateForTests();

const diagnosticAttempts = [
  { tier: 'tier-1', node_id: 'secret-node-1', provider: 'secret-provider', effective_model: 'Code-Max', dispatched: false },
  {
    tier: 'tier-1',
    node_id: 'secret-node-1',
    provider: 'secret-provider',
    upstream_model: 'secret-physical',
    effective_model: 'Code-Max',
    dispatched: true,
  },
  { tier: 'tier-1', node_id: 'secret-node-2', effective_model: 'Code-Max', dispatched: true },
  { tier: 'tier-2', node_id: 'secret-node-3', effective_model: 'Code-Pro', dispatched: true },
];
const failover = summarizeFailoverAttempts(diagnosticAttempts).failover_summary;
assert.deepEqual(failover, {
  model_switches: 1,
  distinct_models: 2,
  tier1_dispatches: 2,
  tier2_dispatches: 1,
  other_dispatches: 0,
  truncated: false,
});
assert.deepEqual(summarizeFailoverAttempts([{ dispatched: false, effective_model: 'Code-Max' }]), {});
assert.equal(JSON.stringify(failover).includes('secret-'), false);
const longTrace = Array.from({ length: 90 }, (_, i) => ({
  tier: i % 2 === 0 ? 'tier-1' : 'tier-2',
  effective_model: i % 2 === 0 ? 'Code-Max' : 'Code-Pro',
  dispatched: true,
}));
const bounded = summarizeFailoverAttempts(longTrace).failover_summary;
assert.equal(bounded?.truncated, true);
assert.equal((bounded?.tier1_dispatches ?? 0) + (bounded?.tier2_dispatches ?? 0), 64);
const diagnosticState = {
  attempts: diagnosticAttempts,
  logicalAttempts: 3,
  dispatches: 3,
  hedges: 0,
  failureKinds: { rate_limit: 1, headers_timeout: 1, server: 1 },
};
const diagnosticRequest = new Request('https://gateway.example.invalid/v1/chat/completions', { method: 'POST' });
const rejectedResponse = buildClientErrorResponse(
  diagnosticRequest,
  {},
  'openai_chat',
  'offline-request',
  'Code-Max',
  422,
  'secret private upstream detail',
  diagnosticState,
  false,
);
assert.equal(rejectedResponse.status, 422);
const rejectedText = await rejectedResponse.text();
const rejectedJson = JSON.parse(rejectedText);
assert.match(rejectedJson.error.message, /^422 \| Upstream rejected the request/);
assert.equal(rejectedJson.error.details?.failover_summary, undefined, 'client errors must not leak internal failover traces');
assert.equal(rejectedResponse.headers.get('x-gateway-attempts'), '3');
assert.equal(rejectedResponse.headers.get('x-gateway-failure-kinds'), 'headers_timeout:1,rate_limit:1,server:1');
assert.equal(rejectedText.includes('secret-'), false);
const optInClientError = buildClientErrorResponse(
  diagnosticRequest,
  {},
  'openai_chat',
  'offline-debug-request',
  'Code-Max',
  422,
  'redacted downstream context',
  diagnosticState,
  true,
);
const optInDetails = (await optInClientError.json()).error.details;
assert.equal(optInDetails.attempts_detail.length, diagnosticState.attempts.length > 0 ? 1 : 0, 'debug mode retains bounded diagnostics');
const exhaustedResponse = buildBudgetExhaustedResponse(diagnosticRequest, {}, 'openai_chat', 'offline-request', 'Code-Max', diagnosticState, false);
assert.equal(exhaustedResponse.status, 504);
const exhaustedText = await exhaustedResponse.text();
assert.equal(JSON.parse(exhaustedText).error.details?.failover_summary, undefined, 'exhausted errors must not expose the full failover graph');
assert.equal(exhaustedResponse.headers.get('x-gateway-attempts'), String(diagnosticState.logicalAttempts));
assert.equal(exhaustedResponse.headers.get('x-gateway-dispatches'), String(diagnosticState.dispatches));
assert.equal(exhaustedText.includes('secret-'), false);

__resetTier1StateForTests();
for (const [model, samples, expected] of [
  ['median-odd', [45, 10, 30, 20, 40], 30],
  ['median-even', [40, 10, 30, 20], 25],
  ['median-duplicates', [20, 20, 20, 40], 20],
]) {
  const candidates = samples.map((sample, index) => {
    const candidate = { id: `${model}-${index}` };
    recordTier1Ttft(candidate.id, model, sample);
    return candidate;
  });
  assert.equal(tier1TtftBaseline(model, candidates), expected, `${model} must preserve exact median semantics`);
}
__resetTier1StateForTests();

__resetTier1CapacityForTests();
const capacityConfidenceModel = 'capacity-confidence-model';
const capacityConfidenceNode = {
  id: 'capacity-confidence-node',
  tier: 'tier-1',
  provider: 'simulation',
  baseUrl: 'https://simulation.invalid',
  models: { [capacityConfidenceModel]: capacityConfidenceModel },
};
const capacityConfidenceNow = 1_000_000;
recordCapacityObservation(capacityConfidenceNode, { outcome: 'failure', elapsedMs: 1000 }, capacityConfidenceNow, capacityConfidenceModel);
let capacityConfidence = tier1CapacityPrediction(capacityConfidenceNode, capacityConfidenceNow, capacityConfidenceModel);
assert.equal(capacityConfidence.observationConfidence, 0.125, 'failure observations should increase success-rate confidence');
assert.equal(
  capacityConfidence.tokenThroughputConfidence,
  0,
  'failures without successful token usage should not increase token-throughput confidence',
);
recordCapacityObservation(
  capacityConfidenceNode,
  { outcome: 'success', consumedTokens: 50, elapsedMs: 1000 },
  capacityConfidenceNow + 1,
  capacityConfidenceModel,
);
capacityConfidence = tier1CapacityPrediction(capacityConfidenceNode, capacityConfidenceNow + 1, capacityConfidenceModel);
assert.equal(capacityConfidence.observationConfidence, 0.25);
assert.equal(capacityConfidence.tokenThroughputConfidence, 0.125, 'token-throughput confidence should count successful usage samples separately');
assert.equal(capacityConfidence.observedTokenThroughput, 50);
__resetTier1CapacityForTests();

const simulationModel = 'offline-adaptive-scheduling';
const simulationNodes = [
  {
    id: 'fast-unreliable',
    provider: 'simulation',
    tier: 'tier-1',
    models: { [simulationModel]: simulationModel },
    successRate: 0.55,
    rateLimitRate: 0.15,
    serverFailureRate: 0.3,
    tokenRate: 38,
    ttft: 80,
  },
  {
    id: 'reliable-throughput',
    provider: 'simulation',
    tier: 'tier-1',
    models: { [simulationModel]: simulationModel },
    successRate: 0.97,
    rateLimitRate: 0.01,
    serverFailureRate: 0.02,
    tokenRate: 78,
    ttft: 130,
  },
  {
    id: 'balanced',
    provider: 'simulation',
    tier: 'tier-1',
    models: { [simulationModel]: simulationModel },
    successRate: 0.82,
    rateLimitRate: 0.04,
    serverFailureRate: 0.14,
    tokenRate: 55,
    ttft: 115,
  },
];
for (const node of simulationNodes) {
  for (let i = 0; i < 3; i++) recordTier1Ttft(node.id, simulationModel, node.ttft);
}
const simulatedOutputTokens = 25;
const simulatedBudgetMs = 700;
const simulatedTier2LatencyMs = 50 + (simulatedOutputTokens * 1000) / 50;
const simulationCapacity = new Map(
  simulationNodes.map((node) => [
    node.id,
    {
      quotaDomainId: `simulation-${node.id}`,
      isNearLimit: false,
      remainingRequests: null,
      remainingTokens: null,
      requestRateLimit: null,
      tokenRateLimit: null,
      resetAtMs: 0,
      inFlightRequests: 2,
      reservedRequests: 0,
      reservedTokens: null,
      observedSuccessRate: node.successRate,
      observedRequestThroughput: 1000 / (node.ttft + (simulatedOutputTokens * 1000) / node.tokenRate),
      observedTokenThroughput: node.tokenRate,
      observationConfidence: 1,
      tokenThroughputConfidence: 1,
      estimatedAvailableRequests: null,
      estimatedAvailableTokens: null,
      estimatedAvailableCapacityFraction: 0.8,
      confidence: 0.5,
      lastObservedAt: 1_000_000,
    },
  ]),
);
const simulationThroughputBaseline = tier1TokenThroughputBaseline(simulationNodes, simulationCapacity);
const simulationTtftBaseline = tier1TtftBaseline(simulationModel, simulationNodes);
function fixedSeed(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}
function percentile(values, fraction) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
}
function simulateP2c(adaptive, seed) {
  const rng = fixedSeed(seed);
  const requests = 1000;
  let deliveredTokens = 0;
  let successfulRequests = 0;
  let tier1Dispatches = 0;
  let tier2FallbackRequests = 0;
  let rateLimits = 0;
  let scoreEvaluations = 0;
  let totalElapsedMs = 0;
  const requestLatenciesMs = [];
  const tier1DispatchesByNode = new Map(simulationNodes.map((node) => [node.id, 0]));
  for (let request = 0; request < requests; request++) {
    const attemptedIds = new Set();
    let elapsedMs = 0;
    let delivered = false;
    while (attemptedIds.size < simulationNodes.length && elapsedMs < simulatedBudgetMs) {
      const eligible = simulationNodes.filter((node) => !attemptedIds.has(node.id));
      const scoreFor = (node) => {
        scoreEvaluations++;
        return calculateTier1Score(
          node,
          simulationModel,
          simulationNodes,
          1,
          1_000_000,
          simulationTtftBaseline,
          1,
          simulationCapacity.get(node.id),
          adaptive
            ? {
                requestBodyChars: 36_000,
                remainingBudgetMs: simulatedBudgetMs - elapsedMs,
                tokenThroughputBaseline: simulationThroughputBaseline,
              }
            : undefined,
        );
      };
      let winner;
      if (eligible.length === 1) {
        winner = eligible[0];
      } else {
        const firstIndex = Math.floor(rng() * eligible.length);
        let secondIndex = Math.floor(rng() * (eligible.length - 1));
        if (secondIndex >= firstIndex) secondIndex++;
        const first = eligible[firstIndex];
        const second = eligible[secondIndex];
        winner = scoreFor(first) <= scoreFor(second) ? first : second;
      }
      attemptedIds.add(winner.id);
      tier1Dispatches++;
      tier1DispatchesByNode.set(winner.id, tier1DispatchesByNode.get(winner.id) + 1);
      const outcome = rng();
      if (outcome < winner.rateLimitRate) {
        rateLimits++;
        elapsedMs += 60;
        continue;
      }
      if (outcome < winner.rateLimitRate + winner.serverFailureRate) {
        elapsedMs += 60;
        continue;
      }
      const completionMs = winner.ttft + (simulatedOutputTokens * 1000) / winner.tokenRate;
      if (completionMs > simulatedBudgetMs - elapsedMs) {
        elapsedMs = simulatedBudgetMs;
        break;
      }
      elapsedMs += completionMs;
      successfulRequests++;
      deliveredTokens += simulatedOutputTokens;
      delivered = true;
      break;
    }
    if (!delivered && simulatedBudgetMs - elapsedMs >= simulatedTier2LatencyMs) {
      tier2FallbackRequests++;
      elapsedMs += simulatedTier2LatencyMs;
      if (rng() < 0.96) {
        successfulRequests++;
        deliveredTokens += simulatedOutputTokens;
        delivered = true;
      }
    }
    totalElapsedMs += elapsedMs;
    requestLatenciesMs.push(elapsedMs);
  }
  const dispatches = tier1Dispatches + tier2FallbackRequests;
  return {
    requests,
    successfulRequests,
    deliveredTokens,
    successfulRequestRate: successfulRequests / requests,
    successfulTokenThroughput: (deliveredTokens * 1000) / totalElapsedMs,
    p95LatencyMs: percentile(requestLatenciesMs, 0.95),
    p99LatencyMs: percentile(requestLatenciesMs, 0.99),
    dispatchAmplification: dispatches / requests,
    tier2UsageRate: tier2FallbackRequests / requests,
    rateLimitRate: rateLimits / dispatches,
    idleNodeRate: [...tier1DispatchesByNode.values()].filter((count) => count === 0).length / simulationNodes.length,
    scoreEvaluationsPerRequest: scoreEvaluations / requests,
  };
}
const baselineSimulation = simulateP2c(false, 0x71e1);
const adaptiveSimulation = simulateP2c(true, 0x71e1);
assert(
  adaptiveSimulation.successfulRequestRate >= baselineSimulation.successfulRequestRate,
  'adaptive scheduling must not reduce successful request volume in the paired fixture',
);
assert(
  adaptiveSimulation.deliveredTokens > baselineSimulation.deliveredTokens,
  `fixed-seed offline simulation should improve delivered output tokens (${adaptiveSimulation.deliveredTokens} vs ${baselineSimulation.deliveredTokens})`,
);
assert(adaptiveSimulation.successfulTokenThroughput > baselineSimulation.successfulTokenThroughput);
assert(adaptiveSimulation.p95LatencyMs <= baselineSimulation.p95LatencyMs);
assert(adaptiveSimulation.p99LatencyMs <= baselineSimulation.p99LatencyMs);
assert(adaptiveSimulation.dispatchAmplification <= baselineSimulation.dispatchAmplification);
assert(adaptiveSimulation.tier2UsageRate <= baselineSimulation.tier2UsageRate);
assert(adaptiveSimulation.rateLimitRate <= baselineSimulation.rateLimitRate);
assert(adaptiveSimulation.idleNodeRate <= baselineSimulation.idleNodeRate);
assert(adaptiveSimulation.scoreEvaluationsPerRequest <= baselineSimulation.scoreEvaluationsPerRequest);
assert.equal(
  calculateTier1Score(
    simulationNodes[1],
    simulationModel,
    simulationNodes,
    1,
    1_000_000,
    simulationTtftBaseline,
    1,
    simulationCapacity.get('reliable-throughput'),
    { requestBodyChars: 36_000, remainingBudgetMs: simulatedBudgetMs, tokenThroughputBaseline: simulationThroughputBaseline },
  ) <
    calculateTier1Score(
      simulationNodes[0],
      simulationModel,
      simulationNodes,
      1,
      1_000_000,
      simulationTtftBaseline,
      1,
      simulationCapacity.get('fast-unreliable'),
      { requestBodyChars: 36_000, remainingBudgetMs: simulatedBudgetMs, tokenThroughputBaseline: simulationThroughputBaseline },
    ),
  true,
  'confidence-weighted reliability and token throughput should overcome a modest TTFT disadvantage',
);
console.log(
  `Offline fixed-seed Tier 1 simulation (synthetic, not production): success ${baselineSimulation.successfulRequestRate.toFixed(3)} -> ${adaptiveSimulation.successfulRequestRate.toFixed(3)}, delivered tokens ${baselineSimulation.deliveredTokens} -> ${adaptiveSimulation.deliveredTokens}, successful tokens/s ${baselineSimulation.successfulTokenThroughput.toFixed(2)} -> ${adaptiveSimulation.successfulTokenThroughput.toFixed(2)}, P95/P99 ${baselineSimulation.p95LatencyMs}/${baselineSimulation.p99LatencyMs} -> ${adaptiveSimulation.p95LatencyMs}/${adaptiveSimulation.p99LatencyMs} ms, dispatch amplification ${baselineSimulation.dispatchAmplification.toFixed(3)} -> ${adaptiveSimulation.dispatchAmplification.toFixed(3)}, Tier 2 use ${baselineSimulation.tier2UsageRate.toFixed(3)} -> ${adaptiveSimulation.tier2UsageRate.toFixed(3)}, 429 rate ${baselineSimulation.rateLimitRate.toFixed(3)} -> ${adaptiveSimulation.rateLimitRate.toFixed(3)}, idle-node rate ${baselineSimulation.idleNodeRate.toFixed(3)} -> ${adaptiveSimulation.idleNodeRate.toFixed(3)}, score evaluations/request ${baselineSimulation.scoreEvaluationsPerRequest.toFixed(2)} -> ${adaptiveSimulation.scoreEvaluationsPerRequest.toFixed(2)}.`,
);

__resetTier1StateForTests();

console.log('Tier 1 reliability, adaptive scheduling, TTFT median and anonymous failover diagnostics contracts passed offline.');
