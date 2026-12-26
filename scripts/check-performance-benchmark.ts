#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { type BenchmarkConfig, parseBenchmarkConfig, runBenchmark } from './performance-benchmark.ts';

const secretByRole = {
  direct: 'direct-test-secret',
  gateway_before: 'before-test-secret',
  gateway_after: 'after-test-secret',
};
const roles = ['direct', 'gateway_before', 'gateway_after'] as const;
const baseConfig = {
  schema_version: 1,
  semantic_model: 'same-declared-model',
  request_file: './request.json',
  samples: 3,
  warmups: 1,
  max_request_bytes: 1024,
  timeout_ms: 5000,
  max_response_bytes: 1024,
  stream: true,
  targets: roles.map((role) => ({
    role,
    protocol: 'openai',
    surface: 'chat_completions',
    url: `https://${role}.example/v1/chat/completions`,
    model: role === 'direct' ? 'physical-model' : 'logical-model',
    api_key_env: `BENCH_${role.toUpperCase()}`,
  })),
};
const env = Object.fromEntries(roles.map((role) => [`BENCH_${role.toUpperCase()}`, secretByRole[role]]));

const config = parseBenchmarkConfig(baseConfig, env) as BenchmarkConfig;
assert.equal(config.targets.length, 3);
assert.throws(() => parseBenchmarkConfig({ ...baseConfig, targets: baseConfig.targets.slice(1) }, env));
assert.throws(() => parseBenchmarkConfig({ ...baseConfig, samples: 0 }, env));
assert.throws(
  () =>
    parseBenchmarkConfig(
      {
        ...baseConfig,
        targets: baseConfig.targets.map((target, index) => (index === 0 ? { ...target, url: 'http://upstream.example/chat' } : target)),
      },
      env,
    ),
  /must use HTTPS/,
);
assert.throws(
  () =>
    parseBenchmarkConfig(
      {
        ...baseConfig,
        targets: baseConfig.targets.map((target, index) =>
          index === 0
            ? {
                ...target,
                url: `https://${'user'}:${'pass!'}@${target.role}.example.invalid/chat/completions`,
              }
            : target,
        ),
      },
      env,
    ),
  /must not contain credentials/,
);
assert.throws(
  () =>
    parseBenchmarkConfig(
      {
        ...baseConfig,
        targets: baseConfig.targets.map((target, index) => (index === 0 ? { ...target, headers: { Authorization: 'override' } } : target)),
      },
      env,
    ),
  /prohibited header/,
);
assert.throws(() => parseBenchmarkConfig(baseConfig, {}), /environment variable is missing/);

const sentModels: string[] = [];
const requestOrder: string[] = [];
let callCount = 0;
const fetcher: typeof fetch = async (_input, init) => {
  callCount += 1;
  requestOrder.push(new URL(String(_input)).hostname.split('.')[0] ?? '');
  const body = JSON.parse(String(init?.body)) as { model: string; stream: boolean; messages: Array<{ content?: string }> };
  sentModels.push(body.model);
  assert.equal(body.stream, true);
  assert.equal(body.messages[0]?.content, 'local synthetic fixture');
  assert.equal(init?.redirect, 'error');
  const targetSecret = new Headers(init?.headers).get('authorization');
  assert.ok(targetSecret?.startsWith('Bearer '));
  return new Response(new TextEncoder().encode('data: [DONE]\n\n'), { status: 200 });
};

const validChatRequest = { messages: [{ role: 'user', content: 'local synthetic fixture' }] };
const report = await runBenchmark(config, validChatRequest, env, fetcher);
assert.equal(callCount, 12);
assert.equal(report.methodology.planned_requests_per_target, 4);
assert.equal(report.methodology.total_planned_requests, 12);
assert.equal(report.methodology.total_fetch_invocations, 12);
assert.deepEqual(report.methodology.fetch_invocations_per_target, {
  direct: 4,
  gateway_before: 4,
  gateway_after: 4,
});
assert.equal(report.targets.direct.planned_requests, 4);
assert.equal(report.targets.direct.fetch_invocations, 4);
assert.equal(report.targets.direct.samples, 3);
assert.equal(report.targets.gateway_before.successes, 3);
assert.equal(report.targets.gateway_after.metrics.first_body_byte_ms.count, 3);
assert.equal(report.targets.gateway_after.stream_completions, 3);
assert.equal(report.targets.gateway_after.stream_failures, 0);
assert.equal(report.paired_gateway_comparison.valid_pairs, 3);
assert.equal(report.paired_gateway_comparison.pairs_excluded_due_to_failure, 0);
const fragmentedChatReport = await runBenchmark(
  { ...config, samples: 1, warmups: 0 },
  validChatRequest,
  env,
  async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          for (const fragment of ['data: [DO', 'NE]\r']) controller.enqueue(encoder.encode(fragment));
          controller.enqueue(new Uint8Array());
          for (const fragment of ['\n\r', '\n']) controller.enqueue(encoder.encode(fragment));
          controller.close();
        },
      }),
      { status: 200 },
    ),
);
assert.equal(fragmentedChatReport.targets.direct.stream_completions, 1);
assert.deepEqual(requestOrder.slice(0, 3), ['direct', 'gateway_before', 'gateway_after']);
assert.deepEqual(requestOrder.slice(6, 9), ['gateway_before', 'gateway_after', 'direct']);
assert.equal(sentModels.filter((model) => model === 'physical-model').length, 4);
assert.equal(sentModels.filter((model) => model === 'logical-model').length, 8);
let invalidChatFetches = 0;
await assert.rejects(
  () =>
    runBenchmark({ ...config, samples: 1, warmups: 0 }, { prompt: 'missing messages' }, env, async () => {
      invalidChatFetches += 1;
      return new Response('unexpected');
    }),
  /chat_completions request must include a non-empty messages array/,
);
assert.equal(invalidChatFetches, 0);
assert.throws(
  () =>
    parseBenchmarkConfig(
      {
        ...baseConfig,
        targets: baseConfig.targets.map((target, index) => (index === 0 ? { ...target, surface: 'responses' } : target)),
      },
      env,
    ),
  /same external protocol surface/,
);
assert.throws(
  () =>
    parseBenchmarkConfig(
      {
        ...baseConfig,
        targets: baseConfig.targets.map((target, index) =>
          index === 0 ? { ...target, protocol: 'anthropic', surface: 'messages', headers: { 'Anthropic-Version': '2023-06-01' } } : target,
        ),
      },
      env,
    ),
  /same external protocol surface/,
);
assert.doesNotThrow(() =>
  parseBenchmarkConfig(
    {
      ...baseConfig,
      targets: baseConfig.targets.map((target) => ({
        ...target,
        protocol: 'anthropic',
        surface: 'messages',
        headers: { 'Anthropic-Version': '2023-06-01' },
      })),
    },
    env,
  ),
);
const anthropicConfig = parseBenchmarkConfig(
  {
    ...baseConfig,
    samples: 1,
    warmups: 0,
    targets: baseConfig.targets.map((target) => ({
      ...target,
      protocol: 'anthropic',
      surface: 'messages',
      headers: { 'Anthropic-Version': '2023-06-01' },
    })),
  },
  env,
);
const anthropicKeys: string[] = [];
await runBenchmark(anthropicConfig, { messages: [{ role: 'user', content: 'synthetic' }], max_tokens: 8 }, env, async (_input, init) => {
  const headers = new Headers(init?.headers);
  anthropicKeys.push(headers.get('x-api-key') ?? '');
  assert.equal(headers.get('anthropic-version'), '2023-06-01');
  assert.equal(headers.get('authorization'), null);
  return new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n', { status: 200 });
});
assert.deepEqual(
  anthropicKeys,
  roles.map((role) => secretByRole[role]),
);
const incompleteStreamReport = await runBenchmark(
  { ...config, samples: 1, warmups: 0 },
  validChatRequest,
  env,
  async () => new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n', { status: 200 }),
);
assert.equal(incompleteStreamReport.targets.direct.failures, 1);
assert.equal(incompleteStreamReport.targets.direct.observations[0]?.error, 'stream_incomplete');
assert.equal(incompleteStreamReport.targets.direct.observations[0]?.stream_complete, false);
const responsesConfig = parseBenchmarkConfig(
  {
    ...baseConfig,
    samples: 1,
    warmups: 0,
    targets: baseConfig.targets.map((target) => ({ ...target, surface: 'responses' })),
  },
  env,
);
const completedResponsesReport = await runBenchmark(
  responsesConfig,
  { input: [] },
  env,
  async () => new Response('event: response.completed\ndata: {"type":"response.completed"}\n\n', { status: 200 }),
);
assert.equal(completedResponsesReport.targets.direct.stream_completions, 1);
const failedResponsesReport = await runBenchmark(
  responsesConfig,
  { input: [] },
  env,
  async () => new Response('event: response.failed\ndata: {}\n\n', { status: 200 }),
);
assert.equal(failedResponsesReport.targets.direct.observations[0]?.error, 'stream_failed');
const errorResponsesReport = await runBenchmark(
  responsesConfig,
  { input: [] },
  env,
  async () => new Response('event: error\rdata: {"type":"error","message":"synthetic"}\r\r', { status: 200 }),
);
assert.equal(errorResponsesReport.targets.direct.observations[0]?.error, 'stream_failed');
let invalidResponsesFetches = 0;
await assert.rejects(
  () =>
    runBenchmark({ ...responsesConfig, samples: 1, warmups: 0 }, { messages: [{ role: 'user', content: 'wrong surface' }] }, env, async () => {
      invalidResponsesFetches += 1;
      return new Response('unexpected');
    }),
  /responses request must include input as a string or array/,
);
assert.equal(invalidResponsesFetches, 0);
let invalidMessagesFetches = 0;
await assert.rejects(
  () =>
    runBenchmark({ ...anthropicConfig, samples: 1, warmups: 0 }, { messages: [{ role: 'user', content: 'missing max_tokens' }] }, env, async () => {
      invalidMessagesFetches += 1;
      return new Response('unexpected');
    }),
  /messages request must include a positive integer max_tokens/,
);
assert.equal(invalidMessagesFetches, 0);

const failingReport = await runBenchmark(
  { ...config, samples: 1, warmups: 0 },
  validChatRequest,
  env,
  async () => new Response('limited', { status: 429 }),
);
assert.equal(failingReport.targets.direct.failures, 1);
assert.equal(failingReport.targets.direct.http_errors, 1);
assert.equal(failingReport.paired_gateway_comparison.valid_pairs, 0);
assert.equal(failingReport.paired_gateway_comparison.pairs_excluded_due_to_failure, 1);

const oversizedReport = await runBenchmark(
  { ...config, samples: 1, warmups: 0, max_response_bytes: 2 },
  validChatRequest,
  env,
  async () => new Response('too large', { status: 200 }),
);
assert.equal(oversizedReport.targets.direct.observations[0]?.error, 'response_too_large');
let oversizedRequestFetches = 0;
const oversizedRequestReport = await runBenchmark(
  { ...config, samples: 1, warmups: 0, max_request_bytes: 32 },
  { messages: [{ role: 'user', content: 'synthetic request body above the configured byte limit' }] },
  env,
  async () => {
    oversizedRequestFetches += 1;
    return new Response('unexpected request', { status: 200 });
  },
);
assert.equal(oversizedRequestFetches, 0);
assert.equal(oversizedRequestReport.targets.direct.observations[0]?.error, 'request_too_large');
assert.equal(oversizedRequestReport.targets.direct.observations[0]?.request_dispatched, false);
assert.equal(oversizedRequestReport.targets.direct.observations[0]?.total_ms, null);
assert.equal(oversizedRequestReport.targets.direct.planned_requests, 1);
assert.equal(oversizedRequestReport.targets.direct.fetch_invocations, 0);
assert.equal(oversizedRequestReport.methodology.total_planned_requests, 3);
assert.equal(oversizedRequestReport.methodology.total_fetch_invocations, 0);
assert.ok((oversizedRequestReport.targets.direct.observations[0]?.request_bytes ?? 0) > 32);
const readFailureReport = await runBenchmark(
  { ...config, samples: 1, warmups: 0 },
  validChatRequest,
  env,
  async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error('synthetic'));
        },
      }),
    ),
);
assert.equal(readFailureReport.targets.direct.observations[0]?.error, 'stream_read_error');
let timing = 0;
const timingMessages = [{ role: 'user', content: 'timing fixture' }] as Array<{ role: string; content: string }>;
Object.defineProperty(timingMessages, 'toJSON', {
  value: () => {
    timing = 1000;
    return [...timingMessages];
  },
});
const timingReport = await runBenchmark(
  { ...config, samples: 1, warmups: 0, stream: false },
  { messages: timingMessages },
  env,
  async () => {
    timing = 1040;
    return new Response('synthetic response', { status: 200 });
  },
  () => timing++,
);
assert.equal(timingReport.targets.direct.observations[0]?.headers_ms, 40);
assert.equal(timingReport.targets.direct.observations[0]?.first_body_byte_ms, 41);
assert.equal(timingReport.targets.direct.observations[0]?.total_ms, 42);
assert.equal(
  JSON.stringify(report).includes('direct-test-secret') ||
    JSON.stringify(report).includes('local synthetic fixture') ||
    JSON.stringify(report).includes('direct.example'),
  false,
);

const rejectedRun = spawnSync(
  process.execPath,
  ['scripts/performance-benchmark.ts', '--config', 'projects/convergence/performance-benchmark.example.json', '--confirm-requests', '65'],
  { encoding: 'utf8' },
);
assert.equal(rejectedRun.status, 1);
assert.match(rejectedRun.stderr, /confirmation mismatch; expected 66/);
assert.doesNotMatch(rejectedRun.stderr, /API key environment variable is missing/);

console.log(
  'Performance benchmark: surface validation, network timing, planned/actual request counts, SSE line endings, failure visibility, and redaction passed.',
);
