#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { readReportedUsage, summarizeBenchmarkSeries } from './benchmark-gateway-metrics.mjs';

const { values } = parseArgs({
  options: {
    help: { type: 'boolean' },
    url: { type: 'string' },
    'expected-sha': { type: 'string' },
    'chat-model': { type: 'string' },
    requests: { type: 'string', default: '100' },
    concurrency: { type: 'string', default: '4' },
    rounds: { type: 'string', default: '1' },
    'report-file': { type: 'string' },
    'timeout-ms': { type: 'string', default: '90000' },
    'prompt-chars': { type: 'string', default: '0' },
    stream: { type: 'boolean' },
    'stream-usage': { type: 'boolean' },
    'confirm-staging': { type: 'boolean' },
  },
});

if (values.help) {
  console.log(
    'Usage: node scripts/benchmark-gateway.mjs --confirm-staging --url <https-staging-or-loopback> --expected-sha <full-sha> --chat-model <model> [--requests 100] [--concurrency 4] [--rounds 3] [--report-file <new-file>] [--stream] [--stream-usage] [--prompt-chars 0]',
  );
  process.exit(0);
}

function integer(name, min, max) {
  const raw = values[name];
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}.`);
  return value;
}

async function run() {
  if (!values['confirm-staging'] || !values.url || !values['chat-model'] || !/^[0-9a-f]{40}$/.test(values['expected-sha'] ?? '')) {
    throw new Error('Require --confirm-staging --url --chat-model --expected-sha (full SHA).');
  }
  const origin = new URL(values.url);
  const isLocal = origin.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(origin.hostname);
  if ((!isLocal && origin.protocol !== 'https:') || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('Require a staging HTTPS origin or local loopback HTTP origin.');
  }
  const key = process.env.AIG_ACCESS_KEY_AIR;
  if (!key) throw new Error('AIG_ACCESS_KEY_AIR is required.');
  const count = integer('requests', 1, 1000);
  const concurrency = integer('concurrency', 1, Math.min(count, 64));
  const roundCount = integer('rounds', 1, 10);
  const timeoutMs = integer('timeout-ms', 1000, 180000);
  const promptChars = integer('prompt-chars', 0, 1000000);
  const isStream = values.stream === true;
  const includeStreamUsage = values['stream-usage'] === true;
  if (includeStreamUsage && !isStream) throw new Error('--stream-usage requires --stream.');
  const body = JSON.stringify({
    model: values['chat-model'],
    messages: [{ role: 'user', content: `Reply exactly: ok. Ignore padding: ${'a'.repeat(promptChars)}` }],
    max_tokens: 32,
    stream: isStream,
    ...(includeStreamUsage ? { stream_options: { include_usage: true } } : {}),
  });
  async function verifyBuild() {
    const response = await fetch(new URL('/health/ready', origin), { redirect: 'error', signal: AbortSignal.timeout(10000) });
    const ready = await response.json();
    if (!response.ok || ready.build !== values['expected-sha'] || ready.ready !== true || ready.degraded !== false) {
      throw new Error('Staging build is not ready or does not match expected SHA.');
    }
    const tiers = ready.tiers && typeof ready.tiers === 'object' ? ready.tiers : {};
    return {
      configured_nodes_total: Number.isSafeInteger(ready.nodes_total) ? ready.nodes_total : null,
      configured_nodes_usable: Number.isSafeInteger(ready.nodes_usable) ? ready.nodes_usable : null,
      tier1_nodes: Number.isSafeInteger(tiers['tier-1']) ? tiers['tier-1'] : null,
      tier2_nodes: Number.isSafeInteger(tiers['tier-2']) ? tiers['tier-2'] : null,
    };
  }
  const workload = {
    model: values['chat-model'],
    stream: isStream,
    stream_usage: includeStreamUsage,
    requests_per_round: count,
    concurrency,
    prompt_chars: promptChars,
    max_tokens: 32,
    timeout_ms: timeoutMs,
  };
  async function request() {
    const started = performance.now();
    const result = {
      status: 0,
      outcome: 'transport_error',
      headersMs: null,
      ttftMs: null,
      elapsedMs: null,
      dispatches: null,
      usage: null,
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(new URL('/v1/chat/completions', origin), {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body,
        redirect: 'error',
        signal: controller.signal,
      });
      result.status = response.status;
      result.headersMs = performance.now() - started;
      const dispatches = response.headers.get('x-gateway-dispatches');
      if (dispatches !== null && /^\d+$/.test(dispatches) && Number.isSafeInteger(Number(dispatches))) result.dispatches = Number(dispatches);
      if (!response.ok) {
        result.outcome = 'http_error';
        await response.body?.cancel();
        return result;
      }
      if (!response.body) throw new Error('Missing response body.');
      result.outcome = 'invalid_response';
      if (isStream && !response.headers.get('content-type')?.includes('text/event-stream')) return result;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let text = '';
      let bytes = 0;
      let hasOutput = false;
      let hasFinish = false;
      let hasDone = false;
      function parseLine(line) {
        if (!line.startsWith('data:')) return;
        const data = line.slice(5).trim();
        if (data === '[DONE]') {
          hasDone = true;
          return;
        }
        if (!data) return;
        const event = JSON.parse(data);
        if (event.error) throw new Error('SSE error.');
        const usage = readReportedUsage(event.usage);
        if (usage) result.usage = usage;
        for (const choice of event.choices ?? []) {
          if (typeof choice.delta?.content === 'string' && choice.delta.content.length) {
            hasOutput = true;
            result.ttftMs ??= performance.now() - started;
          }
          if (choice.finish_reason != null) hasFinish = true;
        }
      }
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > 1024 * 1024) throw new Error('Response exceeds benchmark limit.');
          text += decoder.decode(value, { stream: true });
          if (isStream) {
            let newline = text.indexOf('\n');
            while (newline !== -1) {
              parseLine(text.slice(0, newline));
              text = text.slice(newline + 1);
              newline = text.indexOf('\n');
            }
          }
        }
        text += decoder.decode();
        if (isStream) {
          if (text) parseLine(text);
          if (hasOutput && hasFinish && hasDone) result.outcome = 'success';
        } else {
          const reply = JSON.parse(text);
          result.usage = readReportedUsage(reply.usage);
          if (
            typeof reply.choices?.[0]?.message?.content === 'string' &&
            reply.choices[0].message.content.length &&
            reply.choices[0].finish_reason != null
          ) {
            result.outcome = 'success';
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    } catch {
      if (controller.signal.aborted) result.outcome = 'timeout';
    } finally {
      clearTimeout(timer);
      controller.abort();
      result.elapsedMs = performance.now() - started;
    }
    return result;
  }
  const startedAt = new Date().toISOString();
  const roundData = [];
  let isBuildVerified = true;
  let isNodeScopeStable = true;
  let previousNodeScope = null;
  for (let roundIndex = 0; roundIndex < roundCount; roundIndex++) {
    const roundStartedAt = new Date().toISOString();
    const beforeNodeScope = await verifyBuild();
    if (previousNodeScope && JSON.stringify(previousNodeScope) !== JSON.stringify(beforeNodeScope)) isNodeScopeStable = false;
    previousNodeScope = beforeNodeScope;
    const results = [];
    let next = 0;
    let active = 0;
    let peakInFlight = 0;
    const cpuStart = process.cpuUsage();
    const roundStart = performance.now();
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (next < count) {
          next++;
          active++;
          peakInFlight = Math.max(peakInFlight, active);
          try {
            results.push(await request());
          } finally {
            active--;
          }
        }
      }),
    );
    const elapsedSeconds = (performance.now() - roundStart) / 1000;
    const cpu = process.cpuUsage(cpuStart);
    let afterNodeScope = null;
    let roundBuildVerified = true;
    try {
      afterNodeScope = await verifyBuild();
    } catch {
      roundBuildVerified = false;
      isBuildVerified = false;
    }
    const scopeStable = afterNodeScope !== null && JSON.stringify(beforeNodeScope) === JSON.stringify(afterNodeScope);
    if (!scopeStable) isNodeScopeStable = false;
    const measurementInput = { results, elapsedSeconds, peakInFlight, clientCpuMs: (cpu.user + cpu.system) / 1000 };
    const measurement = summarizeBenchmarkSeries([measurementInput]);
    roundData.push({
      round: roundIndex + 1,
      started_at: roundStartedAt,
      completed_at: new Date().toISOString(),
      build_verified: roundBuildVerified,
      node_scope: { before: beforeNodeScope, after: afterNodeScope, stable: scopeStable },
      measurementInput,
      metrics: measurement,
    });
    if (!roundBuildVerified || measurement.requests_succeeded !== count) process.exitCode = 1;
  }
  const metrics = summarizeBenchmarkSeries(roundData.map((round) => round.measurementInput));
  const roundReports = roundData.map(({ measurementInput: _measurementInput, ...round }) => round);
  const report = {
    schema_version: 1,
    target_kind: isLocal ? 'local_loopback' : 'https_staging',
    build: values['expected-sha'],
    build_verified: isBuildVerified,
    client_node: process.version,
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    workload,
    node_scope_stable: isNodeScopeStable,
    node_scopes: roundReports.map(({ round, node_scope }) => ({ round, ...node_scope })),
    rounds: roundReports,
    summary: metrics,
    unavailable_metrics: {
      worker_cpu_ms: null,
      worker_memory_bytes: null,
      kv_reads: null,
      kv_writes: null,
      d1_rows_read: null,
      d1_rows_written: null,
      tier2_fallback_ratio: null,
      free_capacity_utilization: null,
      failure_recovery_ms: null,
    },
  };
  if (!isNodeScopeStable) process.exitCode = 1;
  if (values['report-file']) await writeFile(values['report-file'], `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify(report, null, 2));
}

try {
  await run();
} catch (error) {
  const errorName = error instanceof Error ? error.name : 'Error';
  const errorCode =
    error instanceof Error && typeof error.code === 'string'
      ? error.code
      : error instanceof Error && error.cause && typeof error.cause === 'object'
        ? error.cause.code
        : null;
  const errorTag = typeof errorCode === 'string' && /^[A-Z0-9_]+$/.test(errorCode) ? `${errorName}/${errorCode}` : errorName;
  console.error(`Benchmark aborted (${errorTag}): verify staging authorization, origin, arguments, access key and readiness SHA.`);
  process.exitCode = 1;
}
