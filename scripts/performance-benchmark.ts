#!/usr/bin/env node
import { readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export type BenchmarkRole = 'direct' | 'gateway_before' | 'gateway_after';
type Protocol = 'openai' | 'anthropic';
type Surface = 'chat_completions' | 'responses' | 'messages';

export type BenchmarkTarget = {
  role: BenchmarkRole;
  protocol: Protocol;
  surface: Surface;
  url: string;
  model: string;
  api_key_env: string;
  headers?: Record<string, string>;
};

export type BenchmarkConfig = {
  schema_version: 1;
  semantic_model: string;
  request_file: string;
  samples: number;
  warmups: number;
  max_request_bytes: number;
  timeout_ms: number;
  max_response_bytes: number;
  stream: boolean;
  targets: BenchmarkTarget[];
};

export type SampleResult = {
  sample: number;
  success: boolean;
  request_dispatched: boolean;
  status: number | null;
  headers_ms: number | null;
  first_body_byte_ms: number | null;
  total_ms: number | null;
  request_bytes: number;
  response_bytes: number;
  stream_complete: boolean | null;
  error:
    | 'timeout'
    | 'network_error'
    | 'request_too_large'
    | 'response_too_large'
    | 'stream_read_error'
    | 'http_error'
    | 'stream_incomplete'
    | 'stream_failed'
    | null;
};

type StreamTerminal = 'complete' | 'failed' | null;

type MetricSummary = {
  count: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
};

export type BenchmarkReport = {
  schema_version: 1;
  generated_at: string;
  methodology: {
    request_order: string;
    planned_requests_per_target: number;
    total_planned_requests: number;
    fetch_invocations_per_target: Record<BenchmarkRole, number>;
    total_fetch_invocations: number;
    samples_per_target: number;
    warmups_per_target: number;
    stream: boolean;
    limitations: string[];
  };
  targets: Record<
    BenchmarkRole,
    {
      planned_requests: number;
      fetch_invocations: number;
      samples: number;
      successes: number;
      failures: number;
      http_errors: number;
      stream_completions: number;
      stream_failures: number;
      metrics: {
        headers_ms: MetricSummary;
        first_body_byte_ms: MetricSummary;
        total_ms: MetricSummary;
        request_bytes: MetricSummary;
        response_bytes: MetricSummary;
      };
      warmups: { attempted: number; successes: number; failures: number };
      observations: SampleResult[];
    }
  >;
  paired_gateway_comparison: {
    valid_pairs: number;
    pairs_excluded_due_to_failure: number;
    after_minus_before_total_ms: MetricSummary;
    before_over_after_total_speedup: MetricSummary;
  };
};

const ROLES: readonly BenchmarkRole[] = ['direct', 'gateway_before', 'gateway_after'];
const RESERVED_HEADERS = new Set([
  'authorization',
  'connection',
  'content-length',
  'cookie',
  'host',
  'proxy-authorization',
  'set-cookie',
  'transfer-encoding',
  'x-api-key',
]);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireInteger(value: unknown, name: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} through ${maximum}.`);
  }
  return Number(value);
}

function requireText(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${name} must be a non-empty string.`);
  }
  return value.trim();
}

function containsHeaderControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validateUrl(value: unknown, role: string): string {
  const raw = requireText(value, `${role}.url`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${role}.url must be an absolute HTTP(S) URL.`);
  }
  const localHost = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase());
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && localHost)) {
    throw new Error(`${role}.url must use HTTPS, except for loopback development endpoints.`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${role}.url must not contain credentials, query parameters, or a fragment.`);
  }
  return url.toString();
}

function validateHeaders(value: unknown, role: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`${role}.headers must be an object.`);
  const headers: Record<string, string> = {};
  for (const [name, rawValue] of Object.entries(value)) {
    const normalizedName = name.toLowerCase();
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(normalizedName) || RESERVED_HEADERS.has(normalizedName)) {
      throw new Error(`${role}.headers contains a prohibited header name.`);
    }
    if (
      typeof rawValue !== 'string' ||
      containsHeaderControl(rawValue) ||
      rawValue.length > 4096 ||
      Object.keys(headers).some((existing) => existing.toLowerCase() === normalizedName)
    ) {
      throw new Error(`${role}.headers contains an invalid or duplicate header value.`);
    }
    headers[normalizedName] = rawValue;
  }
  return headers;
}

export function parseBenchmarkConfig(value: unknown, env: NodeJS.ProcessEnv, requireCredentials = true): BenchmarkConfig {
  if (!isObject(value)) throw new Error('Benchmark config must be a JSON object.');
  if (value.schema_version !== 1) throw new Error('schema_version must be 1.');
  const semanticModel = requireText(value.semantic_model, 'semantic_model');
  const requestFile = requireText(value.request_file, 'request_file');
  const samples = requireInteger(value.samples, 'samples', 1, 10000);
  const warmups = requireInteger(value.warmups, 'warmups', 0, 1000);
  const maxRequestBytes = requireInteger(value.max_request_bytes, 'max_request_bytes', 1, 67108864);
  const timeoutMs = requireInteger(value.timeout_ms, 'timeout_ms', 1, 600000);
  const maxResponseBytes = requireInteger(value.max_response_bytes, 'max_response_bytes', 1, 67108864);
  if (typeof value.stream !== 'boolean') throw new Error('stream must be a boolean.');
  if (!Array.isArray(value.targets) || value.targets.length !== ROLES.length) {
    throw new Error('targets must contain direct, gateway_before, and gateway_after entries.');
  }

  const foundRoles = new Set<BenchmarkRole>();
  const targets = value.targets.map((rawTarget, index): BenchmarkTarget => {
    if (!isObject(rawTarget)) throw new Error(`targets[${index}] must be an object.`);
    const role = requireText(rawTarget.role, `targets[${index}].role`) as BenchmarkRole;
    if (!ROLES.includes(role) || foundRoles.has(role)) {
      throw new Error(`targets[${index}].role must be a unique supported role.`);
    }
    foundRoles.add(role);
    const protocol = requireText(rawTarget.protocol, `${role}.protocol`) as Protocol;
    if (protocol !== 'openai' && protocol !== 'anthropic') {
      throw new Error(`${role}.protocol must be openai or anthropic.`);
    }
    const surface = requireText(rawTarget.surface, `${role}.surface`) as Surface;
    if (
      (protocol === 'openai' && surface !== 'chat_completions' && surface !== 'responses') ||
      (protocol === 'anthropic' && surface !== 'messages')
    ) {
      throw new Error(`${role}.surface is incompatible with its protocol.`);
    }
    const apiKeyEnv = requireText(rawTarget.api_key_env, `${role}.api_key_env`);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
      throw new Error(`${role}.api_key_env must be a valid environment variable name.`);
    }
    const apiKey = env[apiKeyEnv];
    if (requireCredentials && (!apiKey || !/^[\x21-\x7e]+$/.test(apiKey))) {
      throw new Error(`${role} API key environment variable is missing or invalid.`);
    }
    const headers = validateHeaders(rawTarget.headers, role);
    if (protocol === 'anthropic' && !headers?.['anthropic-version']) {
      throw new Error(`${role}.headers must include anthropic-version for Anthropic targets.`);
    }
    return {
      role,
      protocol,
      surface,
      url: validateUrl(rawTarget.url, role),
      model: requireText(rawTarget.model, `${role}.model`),
      api_key_env: apiKeyEnv,
      headers,
    };
  });

  if (new Set(targets.map((target) => target.protocol)).size !== 1 || new Set(targets.map((target) => target.surface)).size !== 1) {
    throw new Error('All targets must use the same external protocol surface.');
  }

  return {
    schema_version: 1,
    semantic_model: semanticModel,
    request_file: requestFile,
    samples,
    warmups,
    max_request_bytes: maxRequestBytes,
    timeout_ms: timeoutMs,
    max_response_bytes: maxResponseBytes,
    stream: value.stream,
    targets,
  };
}

function percentile(values: readonly number[], fraction: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? null;
}

function summarize(values: readonly number[]): MetricSummary {
  const rounded = values.map((value) => Number(value.toFixed(3)));
  return {
    count: rounded.length,
    p50: percentile(rounded, 0.5),
    p95: percentile(rounded, 0.95),
    p99: percentile(rounded, 0.99),
  };
}

function getAuthorization(target: BenchmarkTarget, env: NodeJS.ProcessEnv): string {
  const key = env[target.api_key_env];
  if (!key) throw new Error(`${target.role} API key environment variable is missing.`);
  return target.protocol === 'anthropic' ? key : `Bearer ${key}`;
}

function validateRequestTemplate(request: Record<string, unknown>, surface: Surface): void {
  if (surface === 'chat_completions') {
    if (!Array.isArray(request.messages) || request.messages.length === 0) {
      throw new Error('chat_completions request must include a non-empty messages array.');
    }
    if (!request.messages.every(isObject)) {
      throw new Error('chat_completions messages must contain JSON objects.');
    }
    return;
  }
  if (surface === 'responses') {
    if (typeof request.input !== 'string' && !Array.isArray(request.input)) {
      throw new Error('responses request must include input as a string or array.');
    }
    return;
  }
  if (!Array.isArray(request.messages) || request.messages.length === 0) {
    throw new Error('messages request must include a non-empty messages array.');
  }
  if (!request.messages.every(isObject)) {
    throw new Error('messages request messages must contain JSON objects.');
  }
  if (!Number.isSafeInteger(request.max_tokens) || Number(request.max_tokens) < 1) {
    throw new Error('messages request must include a positive integer max_tokens.');
  }
}

function createSseTerminalTracker(surface: Surface): {
  push(chunk: Uint8Array): void;
  finish(): StreamTerminal;
} {
  const decoder = new TextDecoder();
  let pending = '';
  let skipLeadingLf = false;
  let eventName = '';
  let dataLineCount = 0;
  let firstDataLine = '';
  let terminal: StreamTerminal = null;

  function dispatchFrame(): void {
    if (terminal !== null) return;
    if (surface === 'chat_completions' && dataLineCount === 1 && firstDataLine === '[DONE]') {
      terminal = 'complete';
    } else if (surface === 'responses' && ['error', 'response.failed', 'response.incomplete'].includes(eventName)) {
      terminal = 'failed';
    } else if (surface === 'responses' && eventName === 'response.completed') {
      terminal = 'complete';
    } else if (surface === 'messages' && eventName === 'message_stop') {
      terminal = 'complete';
    } else if (surface === 'messages' && eventName === 'error') {
      terminal = 'failed';
    }
    eventName = '';
    dataLineCount = 0;
    firstDataLine = '';
  }

  function consumeLine(line: string): void {
    if (line === '') {
      dispatchFrame();
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value;
    else if (field === 'data') {
      dataLineCount += 1;
      if (dataLineCount === 1) firstDataLine = value;
    }
  }

  return {
    push(chunk) {
      let decoded = decoder.decode(chunk, { stream: true });
      if (skipLeadingLf && decoded.length > 0) {
        if (decoded.startsWith('\n')) decoded = decoded.slice(1);
        skipLeadingLf = false;
      }
      pending += decoded;
      while (true) {
        const cr = pending.indexOf('\r');
        const lf = pending.indexOf('\n');
        const newline = cr < 0 ? lf : lf < 0 ? cr : Math.min(cr, lf);
        if (newline < 0) break;
        consumeLine(pending.slice(0, newline));
        const isCr = pending[newline] === '\r';
        const hasCrLf = isCr && pending[newline + 1] === '\n';
        pending = pending.slice(newline + (hasCrLf ? 2 : 1));
        if (isCr && !hasCrLf && pending.length === 0) skipLeadingLf = true;
      }
    },
    finish() {
      let decoded = decoder.decode();
      if (skipLeadingLf) {
        if (decoded.startsWith('\n')) decoded = decoded.slice(1);
        skipLeadingLf = false;
      }
      pending += decoded;
      if (pending.length > 0) consumeLine(pending);
      return terminal;
    },
  };
}

async function measureRequest(
  target: BenchmarkTarget,
  requestTemplate: Record<string, unknown>,
  config: BenchmarkConfig,
  env: NodeJS.ProcessEnv,
  fetcher: typeof fetch,
  sample: number,
  now: () => number,
): Promise<SampleResult> {
  let status: number | null = null;
  let headersMs: number | null = null;
  let firstBodyByteMs: number | null = null;
  let totalMs: number | null = null;
  let requestBytes = 0;
  let responseBytes = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let responseReceived = false;
  let requestDispatched = false;
  let requestStartedAt: number | null = null;
  const terminalTracker = config.stream ? createSseTerminalTracker(target.surface) : null;

  try {
    const headers = new Headers(target.headers);
    headers.set(target.protocol === 'anthropic' ? 'x-api-key' : 'authorization', getAuthorization(target, env));
    headers.set('content-type', 'application/json');
    headers.set('accept', config.stream ? 'text/event-stream' : 'application/json');
    const requestBody = JSON.stringify({
      ...requestTemplate,
      model: target.model,
      stream: config.stream,
    });
    requestBytes = new TextEncoder().encode(requestBody).byteLength;
    if (requestBytes > config.max_request_bytes) {
      return {
        sample,
        success: false,
        request_dispatched: false,
        status: null,
        headers_ms: null,
        first_body_byte_ms: null,
        total_ms: null,
        request_bytes: requestBytes,
        response_bytes: 0,
        stream_complete: config.stream ? false : null,
        error: 'request_too_large',
      };
    }
    requestStartedAt = now();
    requestDispatched = true;
    const response = await fetcher(target.url, {
      method: 'POST',
      headers,
      body: requestBody,
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(config.timeout_ms),
    });
    responseReceived = true;
    status = response.status;
    headersMs = now() - requestStartedAt;
    reader = response.body?.getReader();

    if (reader) {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        if (part.value.byteLength > 0 && firstBodyByteMs === null) {
          firstBodyByteMs = now() - requestStartedAt;
        }
        responseBytes += part.value.byteLength;
        terminalTracker?.push(part.value);
        if (responseBytes > config.max_response_bytes) {
          await reader.cancel().catch(() => undefined);
          return {
            sample,
            success: false,
            request_dispatched: true,
            status,
            headers_ms: headersMs,
            first_body_byte_ms: firstBodyByteMs,
            total_ms: now() - requestStartedAt,
            request_bytes: requestBytes,
            response_bytes: responseBytes,
            stream_complete: config.stream ? false : null,
            error: 'response_too_large',
          };
        }
      }
    }
    const terminal = terminalTracker?.finish() ?? null;
    const streamComplete = config.stream ? terminal === 'complete' : null;
    const httpSuccess = response.status >= 200 && response.status < 300;
    const success = httpSuccess && (!config.stream || streamComplete === true);
    totalMs = now() - requestStartedAt;
    return {
      sample,
      success,
      request_dispatched: true,
      status,
      headers_ms: headersMs,
      first_body_byte_ms: firstBodyByteMs,
      total_ms: totalMs,
      request_bytes: requestBytes,
      response_bytes: responseBytes,
      stream_complete: streamComplete,
      error: success
        ? null
        : !httpSuccess
          ? 'http_error'
          : terminal === 'failed'
            ? 'stream_failed'
            : config.stream
              ? 'stream_incomplete'
              : 'http_error',
    };
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    const errorCode = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : responseReceived ? 'stream_read_error' : 'network_error';
    if (requestStartedAt !== null) totalMs = now() - requestStartedAt;
    return {
      sample,
      success: false,
      request_dispatched: requestDispatched,
      status,
      headers_ms: headersMs,
      first_body_byte_ms: firstBodyByteMs,
      total_ms: totalMs,
      request_bytes: requestBytes,
      response_bytes: responseBytes,
      stream_complete: config.stream ? false : null,
      error: errorCode,
    };
  } finally {
    reader?.releaseLock();
  }
}

function orderedTargets(targets: BenchmarkTarget[], round: number): BenchmarkTarget[] {
  const start = round % targets.length;
  return [...targets.slice(start), ...targets.slice(0, start)];
}

function targetSummary(observations: SampleResult[], warmups: SampleResult[]): BenchmarkReport['targets'][BenchmarkRole] {
  const allRequests = [...observations, ...warmups];
  return {
    planned_requests: allRequests.length,
    fetch_invocations: allRequests.filter((item) => item.request_dispatched).length,
    samples: observations.length,
    successes: observations.filter((item) => item.success).length,
    failures: observations.filter((item) => !item.success).length,
    http_errors: observations.filter((item) => item.error === 'http_error').length,
    stream_completions: observations.filter((item) => item.stream_complete === true).length,
    stream_failures: observations.filter((item) => item.stream_complete === false).length,
    metrics: {
      headers_ms: summarize(observations.flatMap((item) => (item.headers_ms === null ? [] : [item.headers_ms]))),
      first_body_byte_ms: summarize(observations.flatMap((item) => (item.first_body_byte_ms === null ? [] : [item.first_body_byte_ms]))),
      total_ms: summarize(observations.flatMap((item) => (item.total_ms === null ? [] : [item.total_ms]))),
      request_bytes: summarize(observations.map((item) => item.request_bytes)),
      response_bytes: summarize(observations.map((item) => item.response_bytes)),
    },
    warmups: {
      attempted: warmups.length,
      successes: warmups.filter((item) => item.success).length,
      failures: warmups.filter((item) => !item.success).length,
    },
    observations,
  };
}

export async function runBenchmark(
  config: BenchmarkConfig,
  requestTemplate: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
  fetcher: typeof fetch = fetch,
  now: () => number = () => performance.now(),
): Promise<BenchmarkReport> {
  const surface = config.targets[0]?.surface;
  if (!surface) throw new Error('Benchmark config must include at least one target.');
  validateRequestTemplate(requestTemplate, surface);
  const observations = new Map<BenchmarkRole, SampleResult[]>(ROLES.map((role) => [role, []]));
  const warmupResults = new Map<BenchmarkRole, SampleResult[]>(ROLES.map((role) => [role, []]));

  for (let round = 0; round < config.warmups; round += 1) {
    for (const target of orderedTargets(config.targets, round)) {
      warmupResults.get(target.role)?.push(await measureRequest(target, requestTemplate, config, env, fetcher, round + 1, now));
    }
  }
  for (let sample = 0; sample < config.samples; sample += 1) {
    for (const target of orderedTargets(config.targets, sample)) {
      observations.get(target.role)?.push(await measureRequest(target, requestTemplate, config, env, fetcher, sample + 1, now));
    }
  }

  const targetReports = Object.fromEntries(
    ROLES.map((role) => [role, targetSummary(observations.get(role) ?? [], warmupResults.get(role) ?? [])]),
  ) as BenchmarkReport['targets'];
  const before = targetReports.gateway_before.observations;
  const after = targetReports.gateway_after.observations;
  const validPairs = before.flatMap((beforeSample, index) => {
    const afterSample = after[index];
    return beforeSample.success && beforeSample.total_ms !== null && afterSample?.success && afterSample.total_ms !== null
      ? [{ before: beforeSample.total_ms, after: afterSample.total_ms }]
      : [];
  });
  const differences = validPairs.map((pair) => pair.after - pair.before);
  const speedups = validPairs.flatMap((pair) => (pair.after > 0 ? [pair.before / pair.after] : []));

  return {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    methodology: {
      request_order: 'Sequential paired rounds with a rotating target start; no concurrent load is generated.',
      planned_requests_per_target: config.samples + config.warmups,
      total_planned_requests: config.targets.length * (config.samples + config.warmups),
      fetch_invocations_per_target: Object.fromEntries(ROLES.map((role) => [role, targetReports[role].fetch_invocations])) as Record<
        BenchmarkRole,
        number
      >,
      total_fetch_invocations: ROLES.reduce((total, role) => total + targetReports[role].fetch_invocations, 0),
      samples_per_target: config.samples,
      warmups_per_target: config.warmups,
      stream: config.stream,
      limitations: [
        'Measures client-observed wall time, not Worker CPU time or isolated gateway processing time.',
        'first_body_byte_ms is not TTFT; it does not parse protocol-specific first-token events.',
        'Direct and gateway targets must be configured to the same physical model and equivalent request semantics.',
        'A gateway may internally route to another node; this tool does not verify the selected physical model.',
        'Sequential results are not a throughput or concurrency benchmark.',
      ],
    },
    targets: targetReports,
    paired_gateway_comparison: {
      valid_pairs: validPairs.length,
      pairs_excluded_due_to_failure: config.samples - validPairs.length,
      after_minus_before_total_ms: summarize(differences),
      before_over_after_total_speedup: summarize(speedups),
    },
  };
}

function assertInsideRoot(root: string, filePath: string, field: string): string {
  const absolute = resolve(root, filePath);
  const pathFromRoot = relative(root, absolute);
  if (pathFromRoot === '..' || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) {
    throw new Error(`${field} must stay inside the project directory.`);
  }
  return absolute;
}

async function assertExistingPathInsideRoot(root: string, filePath: string, field: string): Promise<string> {
  const absolute = assertInsideRoot(root, filePath, field);
  const canonical = await realpath(absolute);
  if (assertInsideRoot(root, canonical, field) !== canonical) {
    throw new Error(`${field} must stay inside the project directory.`);
  }
  return canonical;
}

async function assertNewPathInsideRoot(root: string, filePath: string, field: string): Promise<string> {
  const absolute = assertInsideRoot(root, filePath, field);
  const canonicalParent = await realpath(dirname(absolute));
  if (assertInsideRoot(root, canonicalParent, field) !== canonicalParent) {
    throw new Error(`${field} must stay inside the project directory.`);
  }
  return resolve(canonicalParent, basename(absolute));
}

function printUsage(): void {
  console.log(
    'Usage: node scripts/performance-benchmark.ts --config <project-relative-json> --confirm-requests <exact-count> [--out <project-relative-json>]',
  );
  console.log('The exact count must equal target_count × (samples + warmups). No request runs without this confirmation.');
}

async function main(args: string[]): Promise<void> {
  if (args.includes('--help')) {
    printUsage();
    return;
  }
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    const value = args[index + 1];
    if (!name?.startsWith('--') || !value || options.has(name)) {
      throw new Error('Invalid or duplicate command-line option.');
    }
    options.set(name, value);
  }
  for (const name of options.keys()) {
    if (!['--config', '--confirm-requests', '--out'].includes(name)) {
      throw new Error('Unsupported command-line option.');
    }
  }
  const root = await realpath(process.cwd());
  const configPathValue = options.get('--config');
  const confirmation = options.get('--confirm-requests');
  if (!configPathValue || !confirmation || !/^[1-9]\d*$/.test(confirmation)) {
    printUsage();
    throw new Error('--config and --confirm-requests are required.');
  }
  const configPath = await assertExistingPathInsideRoot(root, configPathValue, '--config');
  const rawConfig = JSON.parse(await readFile(configPath, 'utf8')) as unknown;
  const uncredentialedConfig = parseBenchmarkConfig(rawConfig, {}, false);
  const expectedRequests = uncredentialedConfig.targets.length * (uncredentialedConfig.samples + uncredentialedConfig.warmups);
  if (Number(confirmation) !== expectedRequests) {
    throw new Error(`Request count confirmation mismatch; expected ${expectedRequests}. No requests were sent.`);
  }
  const config = parseBenchmarkConfig(rawConfig, process.env);
  const requestPath = await assertExistingPathInsideRoot(dirname(configPath), config.request_file, 'request_file');
  if ((await stat(requestPath)).size > config.max_request_bytes) {
    throw new Error('request_file exceeds max_request_bytes. No requests were sent.');
  }
  const rawRequest = JSON.parse(await readFile(requestPath, 'utf8')) as unknown;
  if (!isObject(rawRequest)) throw new Error('request_file must contain a JSON object.');
  const report = await runBenchmark(config, rawRequest);
  const output = `${JSON.stringify(report, null, 2)}\n`;
  const outputPath = options.get('--out');
  if (outputPath) {
    await writeFile(await assertNewPathInsideRoot(root, outputPath, '--out'), output, { encoding: 'utf8', flag: 'wx' });
    console.log(`Benchmark report written to ${outputPath}.`);
  } else {
    process.stdout.write(output);
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unknown benchmark error.';
    console.error(`Benchmark stopped: ${message}`);
    process.exitCode = 1;
  });
}
