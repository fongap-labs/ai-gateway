#!/usr/bin/env node
import assert from 'node:assert/strict';
import { snapshotRetryBudget } from '../apps/gateway/reliability/retry-budget.ts';
import { handleRequest } from '../apps/gateway/request-handler.ts';
import { getPoliciesConfigDiagnostics } from '../src/config/policies.ts';

const model = 'Code-Max';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runScenario(enabled, nodeCount = 2, primaryDelayMs = 250, hedgeDelayMs = 20, observeHedgeTimer = false) {
  const label = nodeCount === 1 ? 'hedge-single' : enabled ? 'hedge-on' : 'hedge-off';
  const dispatches = [];
  const datasetEvents = [];
  let retryingBeforePrimaryReply = null;
  let hedgeTimerId;
  let hedgeTimerCleared = false;
  const env = {
    AIG_ACCESS_KEY_AIR: 'offline-hedge-access-key',
    AIG_ACCESS_MODELS_AIR: '*',
    AIG_INFERENCE_AUTH_KEY: 'i'.repeat(32),
    AIG_TIER1_NODES_01: JSON.stringify(
      ['one', 'two'].slice(0, nodeCount).map((suffix) => ({
        id: `${label}-${suffix}`,
        provider: 'openai',
        base_url: 'https://provider.example.invalid/v1',
        models: { [model]: 'physical-code-max' },
      })),
    ),
    AIG_MODELS_CONFIG: JSON.stringify({ [model]: { policy: 'default' } }),
    AIG_POLICIES_CONFIG: JSON.stringify({
      default: { max_attempts: 1, tier_attempts: { tier1: 1 }, hedge: { enabled, delay_ms: hedgeDelayMs, tiers: ['tier1'] } },
    }),
    GATEWAY_EVENTS: {
      writeDataPoint(event) {
        datasetEvents.push(event);
      },
    },
    AIG_INFERENCE_SERVICE: {
      async fetch(request) {
        const first = dispatches.length === 0;
        dispatches.push(request.headers.get('x-aig-node-id'));
        await pause(first ? primaryDelayMs : 5);
        if (first) retryingBeforePrimaryReply = snapshotRetryBudget().retrying;
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-hedge',
            object: 'chat.completion',
            created: 1,
            model,
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { 'content-type': 'application/json', 'x-aig-result': 'dispatched' } },
        );
      },
    },
  };
  assert.deepEqual(getPoliciesConfigDiagnostics(env), []);
  const request = new Request('https://gateway.example.invalid/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer offline-hedge-access-key', 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'offline comparison' }] }),
  });
  const start = Date.now();
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  let response;
  try {
    if (observeHedgeTimer) {
      globalThis.setTimeout = ((...setArgs: Parameters<typeof setTimeout>) => {
        const timerId = Reflect.apply(originalSetTimeout, globalThis, setArgs);
        if (setArgs[1] === hedgeDelayMs) hedgeTimerId = timerId;
        return timerId;
      }) as typeof setTimeout;
      globalThis.clearTimeout = ((timerId: ReturnType<typeof setTimeout>) => {
        if (timerId === hedgeTimerId) hedgeTimerCleared = true;
        return Reflect.apply(originalClearTimeout, globalThis, [timerId]);
      }) as typeof clearTimeout;
    }
    response = await handleRequest(request, env, { waitUntil() {}, passThroughOnException() {} });
  } finally {
    if (observeHedgeTimer) {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  }
  const elapsedMs = Date.now() - start;
  assert.equal(response.status, 200, `${label} must return a usable response`);
  assert.equal((await response.json()).choices?.[0]?.message?.content, 'ok');
  await pause(265);
  return {
    elapsedMs,
    dispatches,
    events: datasetEvents,
    retryingBeforePrimaryReply,
    hedgeTimerScheduled: hedgeTimerId !== undefined,
    hedgeTimerCleared,
  };
}

const off = await runScenario(false);
const on = await runScenario(true);
const single = await runScenario(true, 1);
const fastPrimary = await runScenario(true, 2, 1, 250, true);
assert.equal(fastPrimary.dispatches.length, 1, 'a fast primary must settle before the hedge timer and avoid a twin dispatch');
assert.equal(fastPrimary.hedgeTimerScheduled, true, 'the fast primary scenario schedules a hedge timer');
assert.equal(fastPrimary.hedgeTimerCleared, true, 'the settled primary clears the unused hedge timer');
assert.equal(single.dispatches.length, 1, 'a single eligible node cannot dispatch a twin');
assert.equal(single.retryingBeforePrimaryReply, 0, 'a failed hedge selection must return its newly acquired retry slot before the primary settles');
assert.equal(off.dispatches.length, 1, 'hedge disabled must never duplicate a Provider dispatch');
assert.equal(on.dispatches.length, 2, 'hedge opt-in must dispatch exactly one distinct free twin');
assert.notEqual(on.dispatches[0], on.dispatches[1], 'twin must use a different free Key');
assert.ok(on.dispatches.length <= 2, 'hedge must obey maxAttempts=1 plus maxHedges=1 physical cap');
console.log(
  `Offline Hedge A/B: disabled=${off.dispatches.length} dispatch / ${off.elapsedMs}ms, enabled=${on.dispatches.length} dispatches / ${on.elapsedMs}ms. No real Provider calls.`,
);
