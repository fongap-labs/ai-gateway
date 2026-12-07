#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { summarizeBenchmarkSeries } from './benchmark-gateway-metrics.mjs';
import { createAcceptanceReport, parseCheckEvidence, parseFailureEvidence, validExpectedSha } from './live-acceptance-report-core.mjs';

const expectedSha = 'a'.repeat(40);
assert.equal(validExpectedSha(expectedSha), true);
assert.equal(validExpectedSha('a'.repeat(7)), false);
assert.equal(validExpectedSha('not-a-commit'), false);

const evidence = parseCheckEvidence(
  JSON.stringify({
    result: 'PASS',
    check: 'perception-delegate',
    status: 200,
    duration_ms: 123,
    request_id: 'safe-request-01',
    attempts: '2',
    dispatches: '2',
    gateway_code: null,
    failover: 'true',
    ignored_field: 'never-keep-this',
    content: 'never-keep-raw-reply',
  }),
);
assert.equal(evidence.check, 'perception-delegate');
assert.equal(evidence.dispatches, 2);
assert.equal(evidence.failover, true);
assert.equal(evidence.request_id, 'safe-request-01');
assert.equal(JSON.stringify(evidence).includes('never-keep'), false);
assert.equal(parseCheckEvidence('not-json'), null);
assert.equal(parseCheckEvidence(JSON.stringify({ result: 'PASS', check: 'bad check', ignored_field: 'private' })), null);
assert.equal(parseCheckEvidence(JSON.stringify({ result: 'FAIL', check: 'text' })), null);

const error = parseFailureEvidence(
  JSON.stringify({ result: 'FAIL', message: 'text: HTTP 429, gateway_code=rate_limit; extra response should not be saved' }),
);
assert.deepEqual(error, { stage: 'request', category: 'http_error', check: 'text', http_status: 429, gateway_code: 'rate_limit' });
assert.equal(JSON.stringify(error).includes('extra response'), false);
const unknownFailure = parseFailureEvidence(JSON.stringify({ result: 'FAIL', message: 'upstream returned a private response' }));
assert.equal(unknownFailure.category, 'assertion_or_transport');
assert.equal(unknownFailure.check, null);

const baseReport = {
  origin: 'https://gateway.example',
  expectedSha,
  readiness: { build: expectedSha, status: 'ready', ready: true, degraded: false, httpStatus: 200 },
  startedAt: '2026-11-13T00:00:00.000Z',
  completedAt: '2026-11-13T00:01:00.000Z',
  checks: [evidence],
  exitCode: 0,
  failure: null,
  plannedImageCalls: 0,
};
const passed = createAcceptanceReport(baseReport);
assert.equal(passed.result, 'PASS');
assert.equal(passed.version.verified, true);
assert.equal(passed.summary.passed, 1);
assert.equal(passed.summary.actual_billed_image_calls, null);
assert.equal(JSON.stringify(passed).includes('never-keep'), false);

const benchmarkSeries = summarizeBenchmarkSeries([
  {
    elapsedSeconds: 1,
    peakInFlight: 2,
    clientCpuMs: 3,
    results: [
      {
        status: 200,
        outcome: 'success',
        elapsedMs: 100,
        headersMs: 50,
        ttftMs: 25,
        dispatches: 1,
        usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
      },
      { status: 429, outcome: 'http_error', elapsedMs: 200, headersMs: 40, ttftMs: null, dispatches: 1, usage: null },
    ],
  },
  {
    elapsedSeconds: 2,
    peakInFlight: 1,
    clientCpuMs: 4,
    results: [
      {
        status: 200,
        outcome: 'success',
        elapsedMs: 300,
        headersMs: 100,
        ttftMs: 75,
        dispatches: 2,
        usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
      },
    ],
  },
]);
assert.equal(benchmarkSeries.rounds_completed, 2);
assert.equal(benchmarkSeries.requests_attempted, 3);
assert.equal(benchmarkSeries.requests_succeeded, 2);
assert.equal(benchmarkSeries.http_status_rates['429'], 1 / 3);
assert.equal(benchmarkSeries.success_latency_ms.p95, 300);
assert.equal(benchmarkSeries.usage.successful_tokens_per_second, 5);
assert.equal(benchmarkSeries.dispatches.per_successful_request, 1.5);

const mismatch = createAcceptanceReport({ ...baseReport, readiness: { ...baseReport.readiness, build: 'b'.repeat(40) } });
assert.equal(mismatch.result, 'FAIL');
assert.equal(mismatch.version.verified, false);
const missingVersion = createAcceptanceReport({ ...baseReport, readiness: { ...baseReport.readiness, build: 'unknown' } });
assert.equal(missingVersion.result, 'FAIL');
const noReady = createAcceptanceReport({ ...baseReport, readiness: { ...baseReport.readiness, ready: false } });
assert.equal(noReady.result, 'FAIL');
const failed = createAcceptanceReport({ ...baseReport, exitCode: 1, failure: error });
assert.equal(failed.result, 'FAIL');
assert.equal(failed.failure.http_status, 429);

const runner = fileURLToPath(new URL('./run-live-acceptance-report.mjs', import.meta.url));
const usage = execFileSync(process.execPath, [runner, '--help'], { encoding: 'utf8' });
assert.match(usage, /--report-file/);
assert.match(usage, /--expected-sha/);
const benchmarkRunner = fileURLToPath(new URL('./benchmark-gateway.mjs', import.meta.url));
const benchmarkUsage = execFileSync(process.execPath, [benchmarkRunner, '--help'], { encoding: 'utf8' });
assert.match(benchmarkUsage, /--rounds 3/);
assert.match(benchmarkUsage, /--report-file/);

function runBenchmark(args, mockFetchPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', pathToFileURL(mockFetchPath).href, benchmarkRunner, ...args], {
      env: { ...process.env, AIG_ACCESS_KEY_AIR: 'test-key' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

const reportDirectory = mkdtempSync(join(tmpdir(), 'aig-benchmark-contract-'));
try {
  const mockFetchPath = join(reportDirectory, 'mock-fetch.mjs');
  writeFileSync(
    mockFetchPath,
    `
const expectedSha = ${JSON.stringify(expectedSha)};
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.endsWith('/health/ready')) {
    return new Response(JSON.stringify({ ready: true, degraded: false, build: expectedSha, nodes_total: 3, nodes_usable: 2, tiers: { 'tier-1': 1, 'tier-2': 1 } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  if (url.endsWith('/v1/chat/completions')) {
    if (!(new Headers(init?.headers)).get('authorization')?.startsWith('Bearer ')) throw new Error('Missing authorization header.');
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-gateway-dispatches': '1' },
    });
  }
  throw new Error('Unexpected mock request path.');
};
`,
    { mode: 0o600 },
  );
  const origin = 'http://127.0.0.1:4173';
  const reportPath = join(reportDirectory, 'baseline.json');
  const commonArgs = ['--confirm-staging', '--url', origin, '--expected-sha', expectedSha, '--chat-model', 'contract-model', '--prompt-chars', '23'];
  const completed = await runBenchmark(
    [...commonArgs, '--requests', '2', '--concurrency', '2', '--rounds', '3', '--report-file', reportPath],
    mockFetchPath,
  );
  assert.equal(completed.code, 0, completed.stderr);
  const report = JSON.parse(completed.stdout);
  const reportContents = readFileSync(reportPath, 'utf8');
  assert.deepEqual(JSON.parse(reportContents), report);
  assert.equal(report.summary.requests_attempted, 6);
  assert.equal(report.target_kind, 'local_loopback');
  assert.equal(report.build, expectedSha);
  assert.equal(report.build_verified, true);
  assert.equal(report.node_scope_stable, true);
  assert.equal(report.rounds.length, 3);
  assert.ok(report.rounds.every((round) => round.build_verified && round.node_scope.stable));
  assert.equal(report.summary.rounds_completed, 3);
  assert.equal(report.summary.requests_attempted, 6);
  assert.equal(report.summary.requests_succeeded, 6);
  assert.equal(report.summary.dispatches.coverage, 1);
  assert.equal(report.summary.usage.total_token_coverage, 1);
  assert.equal(report.unavailable_metrics.worker_cpu_ms, null);
  assert.equal(report.unavailable_metrics.kv_reads, null);
  assert.equal(reportContents.includes(origin), false);
  assert.equal(reportContents.includes('test-key'), false);
  assert.equal(reportContents.includes('Reply exactly: ok.'), false);

  const overwrite = await runBenchmark(
    [...commonArgs, '--requests', '1', '--concurrency', '1', '--rounds', '1', '--report-file', reportPath],
    mockFetchPath,
  );
  assert.notEqual(overwrite.code, 0);
  assert.match(overwrite.stderr, /EEXIST|file already exists/i);
  assert.equal(readFileSync(reportPath, 'utf8'), reportContents);
} finally {
  rmSync(reportDirectory, { recursive: true, force: true });
}
console.log('Live acceptance report evidence contracts passed offline.');
