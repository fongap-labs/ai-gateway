#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAcceptanceReport, parseCheckEvidence, parseFailureEvidence, validExpectedSha } from './live-acceptance-report-core.ts';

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

const runner = fileURLToPath(new URL('./run-live-acceptance-report.ts', import.meta.url));
const usage = execFileSync(process.execPath, [runner, '--help'], { encoding: 'utf8' });
assert.match(usage, /--report-file/);
assert.match(usage, /--expected-sha/);

const directory = mkdtempSync(join(tmpdir(), 'gateway-acceptance-'));
try {
  for (const scenario of [
    {
      name: 'verified',
      text: 'ok',
      responsesText: 'responses ok',
      anthropicText: 'anthropic ok',
      failover: true,
      passed: ['text', 'responses', 'anthropic-messages', 'failover'],
      failed: null,
    },
    {
      name: 'missing-failover',
      text: 'ok',
      responsesText: 'responses ok',
      anthropicText: 'anthropic ok',
      failover: false,
      passed: ['text', 'responses', 'anthropic-messages'],
      failed: 'failover',
    },
    { name: 'empty-text', text: ' ', responsesText: 'responses ok', anthropicText: 'anthropic ok', failover: true, passed: [], failed: 'text' },
    {
      name: 'empty-responses',
      text: 'ok',
      responsesText: ' ',
      anthropicText: 'anthropic ok',
      failover: true,
      passed: ['text'],
      failed: 'responses',
    },
    {
      name: 'empty-anthropic',
      text: 'ok',
      responsesText: 'responses ok',
      anthropicText: ' ',
      failover: true,
      passed: ['text', 'responses'],
      failed: 'anthropic-messages',
    },
  ]) {
    // Exercise the report and capability CLIs with deterministic responses at their HTTP boundary.
    const fetchFixture = `globalThis.fetch = async (url, options) => {
      if (url.pathname === '/health/ready') {
        return Response.json({ build: ${JSON.stringify(expectedSha)}, ready: true, degraded: false });
      }
      if (options.method !== 'POST') throw new Error('Unexpected fixture method.');
      const request = JSON.parse(options.body);
      if (url.pathname === '/v1/chat/completions' && request.model === 'fixture-chat') {
        return Response.json({ choices: [{ message: { content: ${JSON.stringify(scenario.text)} } }] });
      }
      if (url.pathname === '/v1/responses' && request.model === 'fixture-responses') {
        if (options.headers.authorization !== 'Bearer fixture-only') throw new Error('Responses auth header mismatch.');
        return Response.json({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: ${JSON.stringify(scenario.responsesText)} }] }] });
      }
      if (url.pathname === '/v1/messages' && request.model === 'fixture-anthropic') {
        if (options.headers['x-api-key'] !== 'fixture-only' || options.headers['anthropic-version'] !== '2023-06-01') {
          throw new Error('Anthropic auth or version header mismatch.');
        }
        return Response.json({ content: [{ type: 'text', text: ${JSON.stringify(scenario.anthropicText)} }] });
      }
      if (url.pathname === '/v1/chat/completions' && request.model === 'fixture-failover') {
        return Response.json({ choices: [{ message: { content: 'ok' } }] }, {
          headers: ${JSON.stringify(scenario.failover ? { 'x-gateway-failover': 'true', 'x-gateway-dispatches': '2' } : {})},
        });
      }
      throw new Error('Unexpected fixture model.');
    };`;
    const importUrl = `data:text/javascript;base64,${Buffer.from(fetchFixture).toString('base64')}`;
    const reportFile = join(directory, `${scenario.name}.json`);
    const run = spawnSync(
      process.execPath,
      [
        runner,
        '--url',
        'https://gateway.example',
        '--expected-sha',
        expectedSha,
        '--report-file',
        reportFile,
        '--chat-model',
        'fixture-chat',
        '--responses-model',
        'fixture-responses',
        '--anthropic-model',
        'fixture-anthropic',
        '--failover-model',
        'fixture-failover',
        '--expect-dispatches',
        '2',
      ],
      { encoding: 'utf8', timeout: 10_000, env: { NODE_OPTIONS: `--import=${importUrl}`, AIG_ACCESS_KEY_MAX: 'fixture-only' } },
    );
    assert.ifError(run.error);
    const report = JSON.parse(readFileSync(reportFile, 'utf8'));
    assert.equal(run.status, scenario.failed ? 1 : 0, scenario.name);
    assert.equal(report.result, scenario.failed ? 'FAIL' : 'PASS', scenario.name);
    assert.deepEqual(
      report.checks.map(({ check }) => check),
      scenario.passed,
      scenario.name,
    );
    assert.equal(report.failure?.check ?? null, scenario.failed, scenario.name);
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}

console.log('Live acceptance report evidence contracts passed.');
