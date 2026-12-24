#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildGenerationRequest, GenerationCenterUnavailable, invokeGenerationNode } from '../apps/gateway/transport/generation-client-request.ts';
import {
  buildInferenceRequest,
  buildProtocolExecutionRequest,
  InferenceCenterUnavailable,
  invokeInferenceNode,
} from '../apps/gateway/transport/inference-client-request.ts';
import { buildPerceptionRequest, invokePerceptionNode, PerceptionCenterUnavailable } from '../apps/gateway/transport/perception-client-request.ts';
import { createInternalTraceparent, parseTraceparent, traceIdForRequest } from '../packages/contracts/trace-context.ts';
import { dispatchProviderAttempt } from '../packages/transport/provider-attempt.ts';
import { buildProviderForwardRequest } from '../packages/transport/provider-forward-request.ts';
import { centerResponseDeadlineMs, PRIVATE_CENTER_RESPONSE_RESERVE_MS } from '../src/config/timeouts.ts';

assert.equal(PRIVATE_CENTER_RESPONSE_RESERVE_MS, 1_500);
assert.equal(centerResponseDeadlineMs(100_000, 0), 98_500);
assert.equal(centerResponseDeadlineMs(15_000, 0), 14_250, 'a normal header wait reserves at most 5%');
assert.equal(centerResponseDeadlineMs(1_000, 0), 950, 'tight windows reserve only 5%');
assert.equal(centerResponseDeadlineMs(20, 0), 19, 'short requests must not lose the whole budget');

const privateRequest = new Request('https://perception.internal/internal/execute', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'prompt-caching-2024-07-31',
    'idempotency-key': 'mock-request-id',
    authorization: 'Bearer private-secret',
    cookie: 'private-cookie',
    'x-api-key': 'private-key',
    'x-aig-inference-auth': 'private-inference-secret',
    'x-aig-perception-auth': 'private-perception-secret',
    traceparent: 'private-trace',
    'x-custom-header': 'not-allowed',
  },
});
const providerRequest = buildProviderForwardRequest(privateRequest);
assert.equal(providerRequest.method, 'POST');
assert.equal(providerRequest.url, 'https://inference.internal/execute');
assert.deepEqual([...providerRequest.headers.keys()].sort(), ['accept', 'anthropic-beta', 'anthropic-version', 'content-type', 'idempotency-key']);
for (const name of ['accept', 'anthropic-beta', 'anthropic-version', 'content-type', 'idempotency-key']) {
  assert.equal(providerRequest.headers.get(name), privateRequest.headers.get(name));
}
assert.equal(providerRequest.body, null, 'Provider header adapter must not copy request bodies');

const physicalAttemptRequest = {
  url: 'https://upstream.invalid/v1/chat/completions',
  headers: new Headers({ authorization: 'Bearer test-provider-only-secret', 'content-type': 'application/json' }),
  body: '{"model":"mock"}',
  signal: new AbortController().signal,
  upstreamHeadersDeadlineMs: Date.now() + 10_000,
};
const savedProviderFetch = globalThis.fetch;
try {
  let attempts = 0;
  globalThis.fetch = async (url, options) => {
    attempts++;
    assert.equal(url, physicalAttemptRequest.url);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'manual', 'Private Provider redirects must never be automatically followed');
    assert.equal(options.body, physicalAttemptRequest.body);
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer test-provider-only-secret');
    return new Response('ok', { status: 200 });
  };
  const success = await dispatchProviderAttempt(physicalAttemptRequest);
  assert.equal(success.upstream?.status, 200);
  assert.equal(success.failure, undefined);
  assert.equal(attempts, 1, 'Exactly one physical request is dispatched');

  const expired = await dispatchProviderAttempt({ ...physicalAttemptRequest, upstreamHeadersDeadlineMs: Date.now() - 1 });
  assert.equal(expired.failure?.status, 504);
  assert.equal(expired.failure?.headers.get('x-aig-result'), 'skipped', 'Pre-dispatch timeout cannot count as a Provider attempt');
  assert.equal(expired.failure?.headers.get('x-aig-retryable'), 'false');
  assert.equal(attempts, 1, 'Expired ticket must not reach the Provider');

  globalThis.fetch = async () => {
    throw new Error('mock provider network failure');
  };
  const network = await dispatchProviderAttempt(physicalAttemptRequest);
  assert.equal(network.failure?.status, 502);
  assert.equal(network.failure?.headers.get('x-aig-error-kind'), 'center_upstream_network');
  assert.equal(network.failure?.headers.get('x-aig-result'), 'attempted');
  assert.equal(network.failure?.headers.get('x-aig-retryable'), 'true');

  const cancelled = new AbortController();
  cancelled.abort();
  const aborted = await dispatchProviderAttempt({ ...physicalAttemptRequest, signal: cancelled.signal });
  assert.equal(aborted.failure?.status, 499, 'Cancelled client does not become a Provider network error');
  assert.equal(aborted.failure?.headers.get('x-aig-result'), null);

  globalThis.fetch = async (_url, options) =>
    new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('mock header timeout')), { once: true });
    });
  const headersTimedOut = await dispatchProviderAttempt({ ...physicalAttemptRequest, upstreamHeadersDeadlineMs: Date.now() + 250 });
  assert.equal(headersTimedOut.failure?.status, 504);
  assert.equal(headersTimedOut.failure?.headers.get('x-aig-error-kind'), 'center_upstream_headers_timeout');
  assert.equal(headersTimedOut.failure?.headers.get('x-aig-result'), 'attempted');
  assert.equal(headersTimedOut.failure?.headers.get('x-aig-retryable'), 'true');
} finally {
  globalThis.fetch = savedProviderFetch;
}

for (const kind of ['inference', 'generation']) {
  const owner = readFileSync(new URL(`../apps/gateway/transport/${kind}-client-request.ts`, import.meta.url), 'utf8');
  const caller = readFileSync(new URL(`../apps/gateway/attempt/${kind}-dispatch.ts`, import.meta.url), 'utf8');
  assert.match(owner, /export async function invoke(?:Inference|Generation)Node\(/, `${kind} Gateway client owns transport`);
  assert.ok(caller.includes(`from '../transport/${kind}-client-request.ts'`), `${kind} attempt imports Gateway-owned transport directly`);
}

const inferenceKey = 'test-inference-center-authentication-32-plus';
const generationKey = 'test-generation-center-authentication-32-plus';
const perceptionKey = 'test-perception-center-authentication-32-plus';
const id = '12345678-1234-4234-8234-123456789012';
const now = Date.now();
let invocations = 0;
const calls = [];
const privateHttpTransport = {
  async fetch(request) {
    invocations++;
    calls.push(request);
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.get('x-aig-contract-version'), '1');
    assert.equal(request.headers.get('x-aig-request-id'), id);
    assert.equal(request.headers.get('x-aig-node-id'), 'mock-node');
    assert.equal(parseTraceparent(request.headers.get('traceparent'))?.traceId, traceIdForRequest(id));
    assert.equal(request.headers.has('tracestate'), false, 'untrusted vendor context is not forwarded');
    if (request.headers.has('x-aig-inference-auth')) {
      assert.equal(
        Number(request.headers.get('content-length')),
        new Blob([await request.clone().text()]).size,
        'inference center receives exact UTF-8 private body length',
      );
    }
    assert.equal(request.headers.has('authorization'), false);
    assert.equal(request.headers.has('cookie'), false);
    assert.equal(request.headers.has('x-api-key'), false);
    assert.equal(request.headers.has('x-aig-client-secret'), false);
    assert.equal((await request.json()).model, 'code-pro');
    return new Response('{"model":"code-pro","ok":true}', {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-aig-result': 'dispatched' },
    });
  },
};
const clientRequest = new Request('https://client.example/v1/chat/completions', {
  method: 'POST',
  headers: {
    authorization: 'Bearer client-private-key',
    cookie: 'session=hidden',
    'x-api-key': 'client-private-key',
    'x-aig-inference-auth': 'forged',
    'x-aig-generation-auth': 'forged',
    'anthropic-version': '2023-06-01',
    'idempotency-key': 'test-idempotency',
    traceparent: '00-ffffffffffffffffffffffffffffffff-0123456789abcdef-01',
    tracestate: 'client=untrusted',
  },
});
const inference = {
  request: clientRequest,
  requestId: id,
  node: { id: 'mock-node' },
  logicalModel: 'code-pro',
  surface: 'chat_completions',
  deadlineMs: now + 60_000,
  body: JSON.stringify({ model: 'code-pro', messages: [] }),
};
const inferenceEnv = { AIG_INFERENCE_SERVICE: privateHttpTransport, AIG_INFERENCE_AUTH_KEY: inferenceKey };
const inferenceRequest = buildInferenceRequest(inferenceEnv, inference);
assert.equal(inferenceRequest.headers.get('x-aig-inference-auth'), inferenceKey);
assert.equal(inferenceRequest.headers.get('anthropic-version'), '2023-06-01');
assert.equal(inferenceRequest.headers.get('idempotency-key'), 'test-idempotency');
assert.equal(parseTraceparent(inferenceRequest.headers.get('traceparent'))?.traceId, traceIdForRequest(id));
assert.notEqual(inferenceRequest.headers.get('traceparent'), clientRequest.headers.get('traceparent'));
assert.equal(inferenceRequest.headers.has('tracestate'), false);
const trustedParent = createInternalTraceparent(id);
assert.equal(buildInferenceRequest(inferenceEnv, { ...inference, traceparent: trustedParent }).headers.get('traceparent'), trustedParent);
assert.equal(inferenceRequest.headers.has('x-aig-generation-auth'), false);
assert.equal((await invokeInferenceNode(inferenceEnv, inference)).status, 200);
assert.equal(invocations, 1);
assert.throws(() => buildInferenceRequest({}, inference), InferenceCenterUnavailable);
await assert.rejects(() => invokeInferenceNode({ AIG_INFERENCE_AUTH_KEY: inferenceKey }, inference), InferenceCenterUnavailable);
assert.equal(invocations, 1);

const generation = {
  ...inference,
  body: JSON.stringify({ model: 'code-pro', prompt: 'test' }),
};
const generationEnv = { AIG_GENERATION_SERVICE: privateHttpTransport, AIG_GENERATION_AUTH_KEY: generationKey };
const generationRequest = buildGenerationRequest(generationEnv, generation);
assert.equal(generationRequest.headers.get('x-aig-generation-auth'), generationKey);
assert.equal(generationRequest.headers.get('x-aig-surface'), 'images_generations');
assert.equal(generationRequest.headers.has('x-aig-inference-auth'), false);
assert.equal(generationRequest.headers.has('idempotency-key'), false);
assert.equal((await invokeGenerationNode(generationEnv, generation)).status, 200);
assert.equal(invocations, 2);
assert.throws(() => buildGenerationRequest({}, generation), GenerationCenterUnavailable);
await assert.rejects(() => invokeGenerationNode({ AIG_GENERATION_AUTH_KEY: generationKey }, generation), GenerationCenterUnavailable);
assert.equal(invocations, 2);

const perceptionEnv = { AIG_PERCEPTION_SERVICE: privateHttpTransport, AIG_PERCEPTION_AUTH_KEY: perceptionKey };
const perceptionRequest = buildPerceptionRequest(perceptionEnv, inference);
assert.equal(perceptionRequest.headers.get('x-aig-perception-auth'), perceptionKey);
assert.equal(perceptionRequest.headers.has('x-aig-inference-auth'), false);
assert.equal(perceptionRequest.headers.has('x-aig-generation-auth'), false);
const protocolEnv = { AIG_PROTOCOL_SERVICE: privateHttpTransport, AIG_PROTOCOL_AUTH_KEY: inferenceKey };
const unicodeBody = JSON.stringify({ model: 'code-pro', messages: [{ content: '甲🎯乙'.repeat(100_000) }] });
const unicodeInvocation = { ...inference, body: unicodeBody };
const expectedBytes = new TextEncoder().encode(unicodeBody);
for (const privateExecutionRequest of [
  buildInferenceRequest(inferenceEnv, unicodeInvocation),
  buildProtocolExecutionRequest(protocolEnv, unicodeInvocation),
  buildPerceptionRequest(perceptionEnv, unicodeInvocation),
]) {
  assert.equal(privateExecutionRequest.headers.get('content-type'), 'application/json');
  assert.equal(Number(privateExecutionRequest.headers.get('content-length')), expectedBytes.byteLength);
  assert.deepEqual(new Uint8Array(await privateExecutionRequest.arrayBuffer()), expectedBytes);
  assert.equal(privateExecutionRequest.headers.has('authorization'), false);
}

assert.equal((await invokePerceptionNode(perceptionEnv, inference)).status, 200);
assert.equal(invocations, 3);
assert.throws(() => buildPerceptionRequest({}, inference), PerceptionCenterUnavailable);
await assert.rejects(() => invokePerceptionNode({ AIG_PERCEPTION_AUTH_KEY: perceptionKey }, inference), PerceptionCenterUnavailable);
assert.equal(invocations, 3);
assert.equal(
  new Set(calls.map((call) => parseTraceparent(call.headers.get('traceparent'))?.spanId)).size,
  3,
  'centers use distinct spans per physical invocation',
);
assert.equal(
  calls.every((call) => call.url.endsWith('/internal/execute')),
  true,
);

const singleReadTransport = { fetch: async () => new Response('{}', { status: 200 }) };
let inferenceServiceReads = 0;
let inferenceKeyReads = 0;
const singleReadInferenceEnv = {
  get AIG_INFERENCE_SERVICE() {
    inferenceServiceReads++;
    return singleReadTransport;
  },
  get AIG_INFERENCE_AUTH_KEY() {
    inferenceKeyReads++;
    return inferenceKey;
  },
};
await invokeInferenceNode(singleReadInferenceEnv, inference);
assert.equal(inferenceServiceReads, 1, 'inference service binding is resolved once per invocation');
assert.equal(inferenceKeyReads, 1, 'inference auth key is resolved once per invocation');

let protocolServiceReads = 0;
let protocolKeyReads = 0;
const singleReadProtocolEnv = {
  get AIG_PROTOCOL_SERVICE() {
    protocolServiceReads++;
    return singleReadTransport;
  },
  get AIG_PROTOCOL_AUTH_KEY() {
    protocolKeyReads++;
    return inferenceKey;
  },
};
await invokeInferenceNode(singleReadProtocolEnv, { ...inference, inputSurface: 'chat_completions' });
assert.equal(protocolServiceReads, 1, 'protocol service binding is resolved once per invocation');
assert.equal(protocolKeyReads, 1, 'protocol auth key is resolved once per invocation');

let generationServiceReads = 0;
let generationKeyReads = 0;
const singleReadGenerationEnv = {
  get AIG_GENERATION_SERVICE() {
    generationServiceReads++;
    return singleReadTransport;
  },
  get AIG_GENERATION_AUTH_KEY() {
    generationKeyReads++;
    return generationKey;
  },
};
await invokeGenerationNode(singleReadGenerationEnv, generation);
assert.equal(generationServiceReads, 1, 'generation service binding is resolved once per invocation');
assert.equal(generationKeyReads, 1, 'generation auth key is resolved once per invocation');

let perceptionServiceReads = 0;
let perceptionKeyReads = 0;
const singleReadPerceptionEnv = {
  get AIG_PERCEPTION_SERVICE() {
    perceptionServiceReads++;
    return singleReadTransport;
  },
  get AIG_PERCEPTION_AUTH_KEY() {
    perceptionKeyReads++;
    return perceptionKey;
  },
};
await invokePerceptionNode(singleReadPerceptionEnv, inference);
assert.equal(perceptionServiceReads, 1, 'perception service binding is resolved once per invocation');
assert.equal(perceptionKeyReads, 1, 'perception auth key is resolved once per invocation');
console.log('Private center transports passed HTTP Mock, isolation, and single-read contracts.');
