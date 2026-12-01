#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readReportedUsage, summarizeSuccessfulUsage } from './benchmark-gateway-metrics.mjs';

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    'expected-sha': { type: 'string' },
    'chat-model': { type: 'string' },
    requests: { type: 'string', default: '100' },
    concurrency: { type: 'string', default: '4' },
    'timeout-ms': { type: 'string', default: '90000' },
    'prompt-chars': { type: 'string', default: '0' },
    stream: { type: 'boolean' },
    'stream-usage': { type: 'boolean' },
    'confirm-staging': { type: 'boolean' },
  },
});

function integer(name, min, max) {
  const raw = values[name];
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}.`);
  return value;
}

function percentile(samples, fraction) {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted.length ? Math.round(sorted[Math.ceil(sorted.length * fraction) - 1] * 100) / 100 : null;
}

function distribution(samples) {
  return { count: samples.length, p50: percentile(samples, 0.5), p95: percentile(samples, 0.95), p99: percentile(samples, 0.99) };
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
  }
  await verifyBuild();
  const results = [];
  let next = 0;
  let active = 0;
  let peak = 0;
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
  const cpuStart = process.cpuUsage();
  const started = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < count) {
        next++;
        active++;
        peak = Math.max(peak, active);
        try {
          results.push(await request());
        } finally {
          active--;
        }
      }
    }),
  );
  const seconds = (performance.now() - started) / 1000;
  const cpu = process.cpuUsage(cpuStart);
  const successes = results.filter((result) => result.outcome === 'success');
  const statuses = {};
  const outcomes = {};
  for (const result of results) {
    statuses[result.status] = (statuses[result.status] ?? 0) + 1;
    outcomes[result.outcome] = (outcomes[result.outcome] ?? 0) + 1;
  }
  let isBuildVerified = true;
  try {
    await verifyBuild();
  } catch {
    isBuildVerified = false;
  }
  console.log(
    JSON.stringify(
      {
        build: values['expected-sha'],
        build_verified: isBuildVerified,
        client_node: process.version,
        workload: { model: values['chat-model'], stream: isStream, requests: count, concurrency, prompt_chars: promptChars, timeout_ms: timeoutMs },
        peak_in_flight: peak,
        elapsed_seconds: seconds,
        attempted_rps: count / seconds,
        successful_rps: successes.length / seconds,
        error_rate: (count - successes.length) / count,
        statuses,
        outcomes,
        latency_ms: distribution(results.map((result) => result.elapsedMs)),
        success_latency_ms: distribution(successes.map((result) => result.elapsedMs)),
        success_headers_ms: distribution(successes.map((result) => result.headersMs)),
        success_ttft_ms: distribution(successes.flatMap((result) => (result.ttftMs === null ? [] : [result.ttftMs]))),
        dispatches: {
          reported: results.filter((result) => result.dispatches !== null).length,
          total: results.reduce((total, result) => total + (result.dispatches ?? 0), 0),
        },
        usage: summarizeSuccessfulUsage(results, seconds),
        client_cpu_ms: (cpu.user + cpu.system) / 1000,
      },
      null,
      2,
    ),
  );
  if (!isBuildVerified || successes.length !== count) process.exitCode = 1;
}

try {
  await run();
} catch {
  console.error('Benchmark aborted: verify staging authorization, origin, arguments, access key and readiness SHA.');
  process.exitCode = 1;
}
