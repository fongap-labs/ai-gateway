#!/usr/bin/env node
import assert from 'node:assert/strict';
import { gatewayError } from '../apps/gateway/response/errors.ts';
import { streamInterruptionChunk } from '../apps/gateway/response/response-helpers.ts';

const request = new Request('https://gateway.invalid/v1/chat/completions', { method: 'POST' });
const routes = ['openai_chat', 'openai_responses', 'anthropic_messages'];
const fixtures = [
  {
    status: 429,
    code: 'gateway_no_dispatchable_node',
    message: 'No eligible nodes are available.',
    details: { requested_model: 'Code-Max', attempts: 0, failure_kinds: { rate_limit: 2 } },
    retryAfter: '2',
    retryable: true,
    suppressReplay: false,
  },
  {
    status: 503,
    code: 'gateway_attempt_budget_exhausted',
    message: 'Transient failures exhausted the model family.',
    details: {
      requested_model: 'Code-Max',
      attempts: 8,
      failure_kinds: { rate_limit: 3, headers_timeout: 2 },
      failover_summary: { private_node: 'never-expose-me' },
    },
    retryAfter: '10',
    retryable: true,
    suppressReplay: true,
  },
  {
    status: 504,
    code: 'gateway_failover_budget_exhausted',
    message: 'Gateway request budget exhausted.',
    details: { requested_model: 'Code-Max', attempts: 3, failure_kinds: { headers_timeout: 3 } },
    retryAfter: null,
    retryable: false,
    suppressReplay: true,
  },
  {
    status: 400,
    code: 'gateway_unsupported_request_field',
    message: 'The request contains an unsupported field.',
    details: { failure_kind: 'unsupported_request_field', unsupported_fields: ['unknown_field'] },
    retryAfter: null,
    retryable: false,
    suppressReplay: true,
  },
];

for (const route of routes) {
  for (const fixture of fixtures) {
    const response = gatewayError(
      request,
      {},
      route,
      fixture.status,
      fixture.message,
      'wire-contract-id',
      fixture.details,
      fixture.retryAfter ? { 'retry-after': fixture.retryAfter } : undefined,
      fixture.code,
      fixture.retryable,
    );
    assert.equal(response.status, fixture.status, route);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/);
    assert.equal(response.headers.get('x-request-id'), 'wire-contract-id');
    assert.equal(response.headers.get('x-gateway-error-code'), fixture.code);
    assert.equal(response.headers.get('retry-after'), fixture.retryAfter);
    assert.equal(response.headers.get('x-should-retry') === 'false', fixture.suppressReplay);
    const body = await response.json();
    const error = body.error;
    assert.equal(typeof error?.message, 'string');
    assert.ok(error.message.startsWith(String(fixture.status) + ' | '));
    assert.equal(error.message.includes('\n'), false);
    assert.ok(error.message.length <= 160);
    assert.equal(JSON.stringify(body).includes('never-expose-me'), false);
    if (route === 'anthropic_messages') {
      assert.equal(body.type, 'error');
      assert.equal(typeof error.type, 'string');
      assert.equal(response.headers.get('request-id'), 'wire-contract-id');
    } else if (route === 'openai_responses') {
      assert.equal(error.code, null, 'Responses keeps its native SDK body');
      assert.equal(error.details, undefined, 'Responses has no custom details');
    } else {
      assert.equal(body.type, undefined);
    }
    if (route !== 'openai_responses') {
      assert.equal(error.details.gateway_code, fixture.code);
      if (fixture.retryAfter) assert.equal(error.details.retry_after_ms, Number(fixture.retryAfter) * 1000);
      if (fixture.status === 503) {
        const evidence = error.details.failure_kinds;
        assert.ok(
          evidence === undefined || (Object.keys(evidence).length === 1 && evidence.headers_timeout === 2),
          'never expose the full failover classification graph',
        );
      }
    }
  }
}

for (const route of routes) {
  const terminal503 = gatewayError(
    request,
    {},
    route,
    503,
    'Upstream response cannot be retried safely.',
    'terminal-503',
    undefined,
    undefined,
    'gateway_upstream_exhausted',
    false,
  );
  assert.equal(terminal503.status, 503);
  assert.equal(terminal503.headers.get('x-gateway-retryable'), 'false', 'HTTP 503 alone must not force replay');
  assert.equal(terminal503.headers.get('x-should-retry'), 'false');
  const transient503 = gatewayError(
    request,
    {},
    route,
    503,
    'Upstream temporarily unavailable.',
    'transient-503',
    undefined,
    { 'retry-after': '5' },
    'gateway_attempt_budget_exhausted',
    true,
  );
  assert.equal(transient503.headers.get('x-gateway-retryable'), 'true');
  assert.equal(transient503.headers.get('retry-after'), '5');
}

for (const route of routes) {
  const chunk = new TextDecoder().decode(streamInterruptionChunk(route, 'stream-id', 'secret bearer token with whitespace'));
  assert.equal(chunk.includes('secret bearer'), false, 'never leak an arbitrary upstream reason in client SSE');
  const compactSecret = new TextDecoder().decode(streamInterruptionChunk(route, 'stream-id', 'sk-private-token'));
  assert.equal(compactSecret.includes('sk-private-token'), false, 'a token without whitespace must also be hidden');
  const dataLine = chunk.split('\n').find((line) => line.startsWith('data: '));
  assert.ok(dataLine);
  const event = JSON.parse(dataLine.slice(6));
  const error = route === 'anthropic_messages' ? event.error : route === 'openai_responses' ? event : event.error;
  assert.match(error.message, /interrupted \(unknown\)/);
  assert.ok(chunk.endsWith('\n\n'));
  const known = new TextDecoder().decode(streamInterruptionChunk(route, 'stream-id', 'first_event_timeout'));
  assert.match(known, /first_event_timeout/);
}

/* ---- Client Retry-After hints: fixed-retry clients must not be stalled ---- */
import { buildBudgetExhaustedResponse, buildExhaustedResponse } from '../apps/gateway/response/errors.ts';
import { getNodeState } from '../src/reliability/node-state.ts';

const hintRequest = new Request('https://gateway.invalid/v1/chat/completions', { method: 'POST' });
const hintState = {
  attempted: new Set(['hint-node']),
  attempts: [{ status: 502 }],
  logicalAttempts: 1,
  dispatches: 1,
  hedges: 0,
  failureKinds: { server: 1 },
  logger: { info() {}, error() {}, debug() {} },
  requestId: 'hint-id',
  maxAttempts: 8,
  maxDispatches: 8,
  requestedModel: 'Code-Max',
  nodes: [],
  knownModels: new Set(['Code-Max']),
  tierAttemptsUsed: {},
} as unknown as Parameters<typeof buildExhaustedResponse>[5];

const hintNode = {
  id: 'hint-node',
  tier: 'tier-2',
  provider: 'test-provider',
  protocol: 'openai' as const,
  surfaces: ['chat_completions' as const],
  baseUrl: 'https://provider.invalid/v1',
  credential: '',
  priority: 0,
  models: { 'Code-Max': 'physical-code-max' },
};
getNodeState('hint-node').cooldownUntil = Date.now() + 20_000;

const hinted = buildExhaustedResponse(
  hintRequest,
  {},
  'openai_chat',
  'hint-id',
  'Code-Max',
  hintState,
  { 1: [], 2: [hintNode] },
  false,
  { route: 'openai_chat', model: 'Code-Max', protocol: 'openai', surface: 'chat_completions' },
  new Set(['Code-Max']),
);
const hintedAfter = Number(hinted.headers.get('retry-after'));
assert.ok(
  Number.isFinite(hintedAfter) && hintedAfter >= 10 && hintedAfter <= 20,
  'plain transient exhaustion advertises the earliest real cooldown (20s setup)',
);
assert.ok(hintedAfter <= 60, 'advertised hint respects the client retry-after cap');
const hintedBody = await hinted.json();
assert.equal(hintedBody.error.details?.retry_after_ms, hintedAfter * 1000, 'body retry_after_ms stays in sync with the capped header');

const mixedCase = gatewayError(
  hintRequest,
  {},
  'openai_chat',
  429,
  'No eligible nodes are available.',
  'cap-mixed-case',
  { requested_model: 'Code-Max', attempts: 0, failure_kinds: { rate_limit: 1 } },
  { 'Retry-After': '1800' },
  'gateway_no_dispatchable_node',
  true,
);
assert.equal(mixedCase.headers.get('retry-after'), '60', 'a case-variant hint is replaced by exactly one capped header');

const defaultCapped = gatewayError(
  hintRequest,
  {},
  'openai_chat',
  429,
  'No eligible nodes are available.',
  'cap-default',
  { requested_model: 'Code-Max', attempts: 0, failure_kinds: { rate_limit: 1 } },
  { 'retry-after': '1800' },
  'gateway_no_dispatchable_node',
  true,
);
assert.equal(defaultCapped.headers.get('retry-after'), '60', 'default cap bounds advertised Retry-After');
assert.equal((await defaultCapped.json()).error.details?.retry_after_ms, 60_000);

const cappedOverride = gatewayError(
  hintRequest,
  { AIG_CLIENT_RETRY_AFTER_MAX_SEC: '15' },
  'openai_chat',
  429,
  'No eligible nodes are available.',
  'cap-override',
  { requested_model: 'Code-Max', attempts: 0, failure_kinds: { rate_limit: 1 } },
  { 'retry-after': '1800' },
  'gateway_no_dispatchable_node',
  true,
);
assert.equal(cappedOverride.headers.get('retry-after'), '15', 'env override tunes the advertised cap');

const shortHint = gatewayError(
  hintRequest,
  {},
  'openai_chat',
  429,
  'No eligible nodes are available.',
  'cap-short',
  { requested_model: 'Code-Max', attempts: 0, failure_kinds: { rate_limit: 1 } },
  { 'retry-after': '2' },
  'gateway_no_dispatchable_node',
  true,
);
assert.equal(shortHint.headers.get('retry-after'), '2', 'hints below the cap stay untouched');

const budgetState = {
  attempted: new Set(['budget-node']),
  attempts: [{ status: 504 }],
  logicalAttempts: 8,
  dispatches: 8,
  hedges: 0,
  failureKinds: { headers_timeout: 8 },
  logger: { info() {}, error() {}, debug() {} },
  requestId: 'budget-id',
  maxAttempts: 8,
  maxDispatches: 8,
  requestedModel: 'Code-Max',
  nodes: [],
  knownModels: new Set(['Code-Max']),
  tierAttemptsUsed: {},
} as unknown as Parameters<typeof buildBudgetExhaustedResponse>[5];
const budgetExhausted = buildBudgetExhaustedResponse(hintRequest, {}, 'openai_chat', 'budget-id', 'Code-Max', budgetState, false);
assert.equal(budgetExhausted.status, 504);
assert.equal(budgetExhausted.headers.get('retry-after'), '5', 'failover-budget exhaustion advertises a short deterministic hint');
assert.equal(budgetExhausted.headers.get('x-gateway-retryable'), 'true');

const deadlineState = {
  attempted: new Set<string>(),
  attempts: [],
  logicalAttempts: 8,
  dispatches: 8,
  hedges: 0,
  failureKinds: {},
  logger: { info() {}, error() {}, debug() {} },
  requestId: 'deadline-id',
  maxAttempts: 8,
  maxDispatches: 8,
  requestedModel: 'Code-Max',
  nodes: [],
  knownModels: new Set(['Code-Max']),
  tierAttemptsUsed: {},
} as unknown as Parameters<typeof buildBudgetExhaustedResponse>[5];
const clientDeadline = buildBudgetExhaustedResponse(
  new Request('https://gateway.invalid/v1/chat/completions', {
    method: 'POST',
    headers: { 'x-gateway-deadline-ms': '0' },
  }),
  {},
  'openai_chat',
  'deadline-id',
  'Code-Max',
  deadlineState,
  false,
);
assert.equal(clientDeadline.status, 408);
assert.equal(clientDeadline.headers.get('retry-after'), null, 'client deadline responses carry no retry hint');

const fractional = gatewayError(
  hintRequest,
  {},
  'openai_chat',
  429,
  'No eligible nodes are available.',
  'cap-fractional',
  { requested_model: 'Code-Max', attempts: 0, failure_kinds: { rate_limit: 1 } },
  { 'retry-after': '1.5' },
  'gateway_no_dispatchable_node',
  true,
);
assert.equal(fractional.headers.get('retry-after'), '2', 'fractional hints round once');
assert.equal((await fractional.json()).error.details?.retry_after_ms, 2_000, 'body retry_after_ms matches the rounded header');

const dateHint = gatewayError(
  hintRequest,
  {},
  'openai_chat',
  429,
  'No eligible nodes are available.',
  'cap-date',
  { requested_model: 'Code-Max', attempts: 0, failure_kinds: { rate_limit: 1 } },
  { 'retry-after': new Date(Date.now() + 120_000).toUTCString() },
  'gateway_no_dispatchable_node',
  true,
);
assert.equal(dateHint.headers.get('retry-after'), '60', 'HTTP-date hints parse and respect the default cap');
assert.equal((await dateHint.json()).error.details?.retry_after_ms, 60_000);

const dateCapped = gatewayError(
  hintRequest,
  { AIG_CLIENT_RETRY_AFTER_MAX_SEC: '30' },
  'openai_chat',
  429,
  'No eligible nodes are available.',
  'cap-date-override',
  { requested_model: 'Code-Max', attempts: 0, failure_kinds: { rate_limit: 1 } },
  { 'retry-after': new Date(Date.now() + 120_000).toUTCString() },
  'gateway_no_dispatchable_node',
  true,
);
assert.equal(dateCapped.headers.get('retry-after'), '30');
assert.equal((await dateCapped.json()).error.details?.retry_after_ms, 30_000);

const additionalNode = {
  id: 'hint-extra-vision-node',
  tier: 'tier-2',
  provider: 'test-provider',
  protocol: 'openai' as const,
  surfaces: ['chat_completions' as const],
  baseUrl: 'https://provider.invalid/v1',
  credential: '',
  priority: 0,
  models: { 'Vision-Alt': 'physical-vision-alt' },
};
getNodeState('hint-extra-vision-node').cooldownUntil = Date.now() + 30_000;
const extraHinted = buildExhaustedResponse(
  hintRequest,
  {},
  'openai_chat',
  'hint-extra',
  'Code-Max',
  hintState,
  { 1: [], 2: [additionalNode] },
  false,
  { route: 'openai_chat', model: 'Code-Max', protocol: 'openai', surface: 'chat_completions' },
  new Set(['Code-Max', 'Vision-Alt']),
  false,
  ['Vision-Alt'],
);
const extraHintedAfter = Number(extraHinted.headers.get('retry-after'));
assert.ok(
  Number.isFinite(extraHintedAfter) && extraHintedAfter >= 25 && extraHintedAfter <= 30,
  'discovered vision candidates contribute the blocking cooldown hint',
);

/* ---- End-to-end exhaustion paths through handleRequest ---- */
import { handleRequest } from '../apps/gateway/request-handler.ts';
import { __resetKeyRpmForTests } from '../src/ratelimit/key-rpm.ts';
import { __resetAllStateForTests } from '../src/reliability/node-state.ts';
import { __resetTier1StateForTests, adoptTier1Cooldown } from '../src/reliability/tier1-state.ts';

const e2eKey = 'client-retry-e2e-key';
const e2eCtx = { waitUntil() {}, passThroughOnException() {} };
const e2eNode = (id: string, model: string, physical: string) => ({
  id,
  provider: 'openai',
  base_url: 'https://provider.invalid/v1',
  models: { [model]: physical },
});
const e2eRequest = (headers: Record<string, string> = {}, model = 'Retry-Model') =>
  new Request('https://gateway.invalid/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${e2eKey}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  });
const failingInferenceService = {
  async fetch() {
    return new Response(JSON.stringify({ error: { message: 'temporary upstream failure' } }), {
      status: 503,
      headers: { 'content-type': 'application/json', 'x-aig-result': 'dispatched' },
    });
  },
};

// 1. Gateway time-budget exhaustion: 504 with a deterministic 5s hint (cap applies too).
for (const [cap, expectedSec] of [
  [undefined, '5'],
  ['3', '3'],
] as const) {
  __resetAllStateForTests();
  __resetTier1StateForTests();
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    const env = {
      AIG_ACCESS_KEY_AIR: e2eKey,
      AIG_ACCESS_MODELS_AIR: '*',
      AIG_PROTOCOL_FALLBACKS: 'disable',
      AIG_INFERENCE_AUTH_KEY: 'a'.repeat(32),
      AIG_TIER1_NODES_01: JSON.stringify([
        e2eNode('e2e-budget-a', 'Retry-Model', 'physical-retry'),
        e2eNode('e2e-budget-b', 'Retry-Model', 'physical-retry'),
      ]),
      AIG_MODELS_CONFIG: JSON.stringify({ 'Retry-Model': { policy: 'default' } }),
      AIG_POLICIES_CONFIG: JSON.stringify({
        default: { max_attempts: 2, tier_attempts: { tier1: 2 }, hedge: { enabled: false }, failover_budget_ms: 1000 },
      }),
      ...(cap ? { AIG_CLIENT_RETRY_AFTER_MAX_SEC: cap } : {}),
      AIG_INFERENCE_SERVICE: {
        async fetch() {
          fakeNow += 5_000;
          return new Response(JSON.stringify({ error: { message: 'slow upstream failure' } }), {
            status: 503,
            headers: { 'content-type': 'application/json', 'x-aig-result': 'dispatched' },
          });
        },
      },
    };
    const budget = await handleRequest(e2eRequest(), env, e2eCtx);
    assert.equal(budget.status, 504);
    assert.equal(budget.headers.get('x-gateway-error-code'), 'gateway_failover_budget_exhausted');
    assert.equal(budget.headers.get('retry-after'), expectedSec);
    assert.equal(budget.headers.get('x-gateway-retryable'), 'true');
    assert.equal((await budget.json()).error.details?.retry_after_ms, Number(expectedSec) * 1000);
  } finally {
    Date.now = realNow;
  }
}

// 2. Logical attempt exhaustion with a configured fallback family: 503 transient hint.
__resetAllStateForTests();
__resetTier1StateForTests();
{
  const familyEnv = {
    AIG_ACCESS_KEY_AIR: e2eKey,
    AIG_ACCESS_MODELS_AIR: '*',
    AIG_PROTOCOL_FALLBACKS: 'disable',
    AIG_INFERENCE_AUTH_KEY: 'a'.repeat(32),
    AIG_TIER1_NODES_01: JSON.stringify([
      e2eNode('e2e-family-a', 'Retry-Primary', 'physical-primary'),
      e2eNode('e2e-family-b', 'Retry-Fallback', 'physical-fallback'),
    ]),
    AIG_MODELS_CONFIG: JSON.stringify({
      'Retry-Primary': { policy: 'default', fallback: ['Retry-Fallback'] },
      'Retry-Fallback': { policy: 'default' },
    }),
    AIG_POLICIES_CONFIG: JSON.stringify({ default: { max_attempts: 2, tier_attempts: { tier1: 2 }, hedge: { enabled: false } } }),
    AIG_INFERENCE_SERVICE: failingInferenceService,
  };
  const family = await handleRequest(e2eRequest({}, 'Retry-Primary'), familyEnv, e2eCtx);
  assert.equal(family.status, 503);
  assert.equal(family.headers.get('x-gateway-error-code'), 'gateway_attempt_budget_exhausted');
  assert.equal(family.headers.get('x-gateway-retryable'), 'true');
  const familyAfter = Number(family.headers.get('retry-after'));
  assert.ok(Number.isFinite(familyAfter) && familyAfter >= 1, 'transient family exhaustion advertises retry-after');
  assert.equal((await family.json()).error.details?.retry_after_ms, familyAfter * 1000);
}

// 3. Client deadline: 408 with no retry hint.
__resetAllStateForTests();
__resetTier1StateForTests();
{
  const deadlineEnv = {
    AIG_ACCESS_KEY_AIR: e2eKey,
    AIG_ACCESS_MODELS_AIR: '*',
    AIG_PROTOCOL_FALLBACKS: 'disable',
    AIG_INFERENCE_AUTH_KEY: 'a'.repeat(32),
    AIG_TIER1_NODES_01: JSON.stringify([e2eNode('e2e-deadline-a', 'Retry-Model', 'physical-retry')]),
    AIG_MODELS_CONFIG: JSON.stringify({ 'Retry-Model': { policy: 'default' } }),
    AIG_POLICIES_CONFIG: JSON.stringify({ default: { max_attempts: 2, tier_attempts: { tier1: 2 }, hedge: { enabled: false } } }),
    AIG_INFERENCE_SERVICE: failingInferenceService,
  };
  const deadline = await handleRequest(e2eRequest({ 'x-gateway-deadline-ms': String(Date.now() - 1_000) }), deadlineEnv, e2eCtx);
  assert.equal(deadline.status, 408);
  assert.equal(deadline.headers.get('x-gateway-error-code'), 'gateway_client_deadline_exceeded');
  assert.equal(deadline.headers.get('retry-after'), null, 'client deadline carries no retry hint');
}

// 3. Auth cooldowns advertise the real lockout while transient cooldowns keep the cap.
__resetAllStateForTests();
__resetTier1StateForTests();
{
  const cooldownNode = {
    id: 'e2e-auth-cooldown',
    tier: 'tier-1',
    provider: 'openai',
    protocol: 'openai',
    surfaces: ['chat_completions'],
    baseUrl: 'https://provider.invalid/v1',
    credential: '',
    priority: 0,
    models: { 'Code-Max': 'physical-code-max' },
  };
  const idleState = {
    ...hintState,
    attempted: new Set<string>(),
    attempts: [],
    logicalAttempts: 0,
    dispatches: 0,
    failureKinds: {},
    knownModels: new Set(['Code-Max']),
  } as unknown as Parameters<typeof buildExhaustedResponse>[5];
  const now = Date.now();
  adoptTier1Cooldown({ node: 'e2e-auth-cooldown', until: now + 3_600_000, reason: 'auth' }, now);
  const authBlocked = buildExhaustedResponse(
    hintRequest,
    {},
    'openai_chat',
    'auth-hint',
    'Code-Max',
    idleState,
    { 1: [cooldownNode], 2: [] },
    false,
    { route: 'openai_chat', model: 'Code-Max', protocol: 'openai', surface: 'chat_completions' },
    new Set(['Code-Max']),
  );
  assert.equal(authBlocked.status, 429);
  assert.ok(Number(authBlocked.headers.get('retry-after')) > 3_000, 'auth cooldown advertises the real lockout instead of the transient cap');
  assert.equal(
    (await authBlocked.json()).error.details?.retry_after_ms,
    Number(authBlocked.headers.get('retry-after')) * 1000,
    'auth cooldown keeps header and body in sync',
  );

  __resetTier1StateForTests();
  adoptTier1Cooldown({ node: 'e2e-auth-cooldown', until: now + 1_800_000, reason: 'rate_limit' }, now);
  const transientBlocked = buildExhaustedResponse(
    hintRequest,
    {},
    'openai_chat',
    'transient-hint',
    'Code-Max',
    idleState,
    { 1: [cooldownNode], 2: [] },
    false,
    { route: 'openai_chat', model: 'Code-Max', protocol: 'openai', surface: 'chat_completions' },
    new Set(['Code-Max']),
  );
  assert.equal(transientBlocked.headers.get('retry-after'), '60', 'transient cooldowns still honor the client cap');
  __resetTier1StateForTests();
}

// 4. Preflight rate-limit responses honor the client Retry-After cap.
__resetKeyRpmForTests();
{
  const rpmKey = 'client-retry-after-rpm-key';
  const rpmRequest = () =>
    new Request('https://gateway.invalid/v1/unknown', {
      method: 'POST',
      headers: { authorization: `Bearer ${rpmKey}`, 'content-type': 'application/json' },
      body: '{}',
    });
  const rpmEnv = {
    AIG_ACCESS_KEY_AIR: rpmKey,
    AIG_ACCESS_MODELS_AIR: '*',
    AIG_ACCESS_KEY_RPM: '1',
    AIG_CLIENT_RETRY_AFTER_MAX_SEC: '7',
  };
  const first = await handleRequest(rpmRequest(), rpmEnv, e2eCtx);
  assert.equal(first.status, 404, 'first request within the RPM cap passes preflight');
  const limited = await handleRequest(rpmRequest(), rpmEnv, e2eCtx);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '7', 'key RPM 429 honors the client Retry-After cap');
  const limitedBody = await limited.json();
  assert.equal(limitedBody.error.retry_after_seconds, 7);
  assert.match(limitedBody.error.message, /Retry after 7s\./);
  __resetKeyRpmForTests();
}

console.log('Client Retry-After hints: cap, env override, short pass-through, budget exhaustion, and client deadline passed.');
console.log('Client exhaustion e2e: budget 504, family 503, client deadline 408, and preflight RPM cap passed.');
console.log('Client wire matrix: Chat, Responses, Anthropic, terminal statuses and committed SSE errors passed.');
