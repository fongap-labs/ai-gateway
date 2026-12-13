// Isolate-local D1 usage buffering for the Rust candidate Worker.
// The writer mirrors the stable delivered/upstream counters, cache observation fields,
// TTFT buckets and upstream attempt amplification used by the TypeScript store.
// Subscription and daily/weekly aggregation remain on the TypeScript production path.

import { isRealOutputFor } from "./sse-guard.js";

const FLUSH_INTERVAL_MS = 300_000;
const MAX_PENDING_ENTRIES = 1_000;
const TTFT_BUCKET_BOUNDARIES_MS = [100, 500, 1_000, 2_000, 5_000, 10_000];
const TTFT_BUCKET_COUNT = TTFT_BUCKET_BOUNDARIES_MS.length + 1;

const state = {
  pending: new Map(),
  lastFlushAt: 0,
  hasFlushed: false,
  inFlight: null,
  dropped: 0,
  batches: 0,
  failures: 0,
  statements: 0,
};

function emptyPayload() {
  return {
    input: 0,
    output: 0,
    cacheCreation: 0,
    cacheRead: 0,
    effectiveInput: 0,
    observedCacheRead: 0,
    observedCacheInput: 0,
    cacheReadReports: 0,
    total: 0,
    requests: 0,
    reports: 0,
    missing: 0,
  };
}

export function resetUsageState() {
  state.pending.clear();
  state.lastFlushAt = 0;
  state.hasFlushed = false;
  state.inFlight = null;
  state.dropped = 0;
  state.batches = 0;
  state.failures = 0;
  state.statements = 0;
}

export function usageBufferSnapshot() {
  return {
    pendingEntries: state.pending.size,
    dropped: state.dropped,
    batches: state.batches,
    failures: state.failures,
    statements: state.statements,
    flushing: state.inFlight !== null,
  };
}

function normalizeHour(now) {
  const date = new Date(now);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hour = String(date.getUTCHours()).padStart(2, "0");
  return `${year}-${month}-${day}T${hour}:00:00Z`;
}

function normalizeModel(model) {
  return typeof model === "string" ? model.trim().toLowerCase() : "";
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function validTokenCount(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
}

function nestedCachedTokens(container) {
  if (!container || typeof container !== "object" || Array.isArray(container)) {
    return { provided: false, raw: undefined };
  }
  return hasOwn(container, "cached_tokens")
    ? { provided: true, raw: container.cached_tokens }
    : { provided: false, raw: undefined };
}

export function usageFromBody(body) {
  const payload = emptyPayload();
  const usage = body && typeof body === "object" ? body.usage : null;
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) {
    payload.missing = 1;
    return payload;
  }

  const inputRaw = usage.input_tokens ?? usage.prompt_tokens;
  const outputRaw = usage.output_tokens ?? usage.completion_tokens;
  const cacheCreationRaw = usage.cache_creation_input_tokens;
  const hasAnthropicRead = hasOwn(usage, "cache_read_input_tokens");
  const anthropicReadRaw = usage.cache_read_input_tokens;
  const promptDetails = nestedCachedTokens(usage.prompt_tokens_details);
  const inputDetails = nestedCachedTokens(usage.input_tokens_details);
  const hasCacheHit = hasOwn(usage, "prompt_cache_hit_tokens");
  const cacheHitRaw = usage.prompt_cache_hit_tokens;

  for (const [provided, value] of [
    [inputRaw !== undefined, inputRaw],
    [outputRaw !== undefined, outputRaw],
    [cacheCreationRaw !== undefined, cacheCreationRaw],
    [hasAnthropicRead, anthropicReadRaw],
    [promptDetails.provided, promptDetails.raw],
    [inputDetails.provided, inputDetails.raw],
    [hasCacheHit, cacheHitRaw],
  ]) {
    if (provided && validTokenCount(value) === null) {
      payload.missing = 1;
      return payload;
    }
  }

  const input = validTokenCount(inputRaw) ?? 0;
  const output = validTokenCount(outputRaw) ?? 0;
  const cacheCreation = validTokenCount(cacheCreationRaw) ?? 0;

  let cacheRead = 0;
  let hasCacheRead = false;
  let isCacheSubset = false;
  if (hasAnthropicRead) {
    cacheRead = validTokenCount(anthropicReadRaw) ?? 0;
    hasCacheRead = true;
  } else {
    const candidates =
      usage.prompt_tokens !== undefined
        ? [promptDetails, inputDetails]
        : [inputDetails, promptDetails];
    const detail = candidates.find((candidate) => candidate.provided);
    if (detail) {
      cacheRead = validTokenCount(detail.raw) ?? 0;
      hasCacheRead = true;
      isCacheSubset = true;
    } else if (hasCacheHit) {
      cacheRead = validTokenCount(cacheHitRaw) ?? 0;
      hasCacheRead = true;
      isCacheSubset = true;
    }
  }

  if (isCacheSubset && inputRaw !== undefined && cacheRead > input) {
    payload.missing = 1;
    return payload;
  }

  if (
    inputRaw === undefined &&
    outputRaw === undefined &&
    cacheCreationRaw === undefined &&
    !hasCacheRead &&
    usage.total_tokens === undefined
  ) {
    payload.missing = 1;
    return payload;
  }

  const effectiveInput = isCacheSubset
    ? inputRaw === undefined
      ? cacheRead + cacheCreation
      : input + cacheCreation
    : input + cacheCreation + cacheRead;

  let total;
  if (usage.total_tokens !== undefined) {
    const reportedTotal = validTokenCount(usage.total_tokens);
    if (reportedTotal === null) {
      payload.missing = 1;
      return payload;
    }
    total = reportedTotal;
  } else {
    total = effectiveInput + output;
  }

  const hasCacheSample = hasCacheRead && inputRaw !== undefined;
  payload.input = input;
  payload.output = output;
  payload.cacheCreation = cacheCreation;
  payload.cacheRead = cacheRead;
  payload.effectiveInput = effectiveInput;
  payload.observedCacheRead = hasCacheSample ? cacheRead : 0;
  payload.observedCacheInput = hasCacheSample ? effectiveInput : 0;
  payload.cacheReadReports = hasCacheRead ? 1 : 0;
  payload.total = total;
  payload.requests = 1;
  payload.reports = 1;
  payload.missing = 0;
  return payload;
}

export function missingUsage() {
  const payload = emptyPayload();
  payload.requests = 1;
  payload.missing = 1;
  return payload;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function mergeUsageReports(previous, next) {
  if (!isPlainObject(next)) return previous;
  if (!isPlainObject(previous)) return next;
  const merged = { ...previous };
  for (const [key, value] of Object.entries(next)) {
    merged[key] =
      isPlainObject(value) && isPlainObject(merged[key])
        ? mergeUsageReports(merged[key], value)
        : value;
  }
  return merged;
}

function nextEventBoundary(buffer) {
  const lf = buffer.indexOf("\n\n");
  const crlf = buffer.indexOf("\r\n\r\n");
  if (lf < 0 && crlf < 0) return null;
  if (crlf >= 0 && (lf < 0 || crlf < lf)) return { start: crlf, end: crlf + 4 };
  return { start: lf, end: lf + 2 };
}

function eventData(event) {
  const data = [];
  for (const line of event.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    data.push(line.slice(5).replace(/^ /, ""));
  }
  return data.join("\n").trim();
}

function usageFromEvent(json) {
  if (!isPlainObject(json)) return null;
  if (isPlainObject(json.usage)) return json.usage;
  if (isPlainObject(json.message) && isPlainObject(json.message.usage)) {
    return json.message.usage;
  }
  if (isPlainObject(json.response) && isPlainObject(json.response.usage)) {
    return json.response.usage;
  }
  return null;
}

/**
 * Read an SSE response without buffering the whole stream and return its merged usage.
 * The callback fires once when the first client-visible delta is observed so callers can
 * record TTFT without re-parsing the stream.
 */
export async function usageFromSse(response, options = {}) {
  const { protocol, surface, onFirstOutput } = options;
  if (!response?.body) return missingUsage();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let merged = null;
  let firstOutput = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const boundary = nextEventBoundary(buffer);
        if (!boundary) break;
        const event = buffer.slice(0, boundary.start);
        buffer = buffer.slice(boundary.end);
        const data = eventData(event);
        if (!data || data === "[DONE]") continue;
        let json;
        try {
          json = JSON.parse(data);
        } catch {
          continue;
        }
        const chunkUsage = usageFromEvent(json);
        if (chunkUsage) merged = mergeUsageReports(merged, chunkUsage);
        if (!firstOutput && isRealOutputFor(protocol, surface, json)) {
          firstOutput = true;
          if (typeof onFirstOutput === "function") onFirstOutput();
        }
      }
    }
    const tail = buffer.trim();
    if (tail) {
      const data = eventData(tail);
      if (data && data !== "[DONE]") {
        try {
          const json = JSON.parse(data);
          const chunkUsage = usageFromEvent(json);
          if (chunkUsage) merged = mergeUsageReports(merged, chunkUsage);
        } catch {
          // A truncated tail is ignored for best-effort usage capture.
        }
      }
    }
  } catch {
    // Stream failures keep whatever usage was observed before the interruption.
  } finally {
    try {
      await reader.cancel().catch(() => {});
    } catch {}
  }
  return merged ? usageFromBody({ usage: merged }) : missingUsage();
}

function mergePayload(target, source) {
  for (const key of Object.keys(target)) target[key] += source[key] || 0;
}

function entryKey(kind, hour, model) {
  return `${kind}\u0000${hour}\u0000${model}`;
}

function newTtftState() {
  return { successTtftCount: 0, ttftBuckets: new Array(TTFT_BUCKET_COUNT).fill(0) };
}

function ttftBucketIndex(ttftMs) {
  if (ttftMs === Infinity) return TTFT_BUCKET_COUNT - 1;
  if (!Number.isFinite(ttftMs) || ttftMs < 0) return -1;
  for (let index = 0; index < TTFT_BUCKET_BOUNDARIES_MS.length; index += 1) {
    if (ttftMs < TTFT_BUCKET_BOUNDARIES_MS[index]) return index;
  }
  return TTFT_BUCKET_COUNT - 1;
}

function mergeTtft(target, source) {
  target.successTtftCount += source.successTtftCount;
  for (let index = 0; index < TTFT_BUCKET_COUNT; index += 1) {
    target.ttftBuckets[index] += source.ttftBuckets[index] || 0;
  }
}

export function recordUsage(
  env,
  ctx,
  { model, usage, now = Date.now(), isSuccess = true, ttftMs = null, flush = true },
) {
  const database = env?.TOKEN_STATS_DB;
  if (!database || typeof database.prepare !== "function") return undefined;
  const normalizedModel = normalizeModel(model);
  const hour = normalizeHour(now);
  const kind = isSuccess ? "delivered" : "upstream";
  const key = entryKey(kind, hour, normalizedModel);
  const ttft = newTtftState();
  if (kind === "delivered" && normalizedModel && ttftMs != null) {
    const bucket = ttftBucketIndex(ttftMs);
    if (bucket >= 0) {
      ttft.successTtftCount = 1;
      ttft.ttftBuckets[bucket] = 1;
    }
  }
  const current = state.pending.get(key);
  if (current) {
    mergePayload(current.payload, usage);
    mergeTtft(current, ttft);
    current.updatedAt = Math.max(current.updatedAt, now);
  } else {
    if (state.pending.size >= MAX_PENDING_ENTRIES) {
      state.dropped += 1;
      return undefined;
    }
    state.pending.set(key, {
      kind,
      hour,
      model: normalizedModel || null,
      payload: { ...usage },
      successTtftCount: ttft.successTtftCount,
      ttftBuckets: ttft.ttftBuckets,
      updatedAt: now,
    });
  }
  if (!flush) return undefined;
  const due = !state.hasFlushed || Date.now() - state.lastFlushAt >= FLUSH_INTERVAL_MS;
  if (!due) return undefined;
  state.hasFlushed = true;
  state.lastFlushAt = Date.now();
  const work = flushUsage(database).catch((error) => {
    console.error("usage flush failed:", error?.message || error);
  });
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(work);
    return undefined;
  }
  return work;
}

function deliveredGlobal(database, entry) {
  const p = entry.payload;
  return database
    .prepare(
      `INSERT INTO token_usage_hourly (
        hour, input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens,
        total_tokens, requests, usage_reports, usage_missing,
        upstream_input_tokens, upstream_output_tokens,
        upstream_cache_creation_input_tokens, upstream_cache_read_input_tokens, upstream_total_tokens,
        upstream_attempts, upstream_usage_reports, upstream_usage_missing,
        upstream_effective_input_tokens, upstream_cache_observed_read_tokens,
        upstream_cache_observed_input_tokens, upstream_cache_read_reports
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(hour) DO UPDATE SET
        input_tokens = token_usage_hourly.input_tokens + excluded.input_tokens,
        output_tokens = token_usage_hourly.output_tokens + excluded.output_tokens,
        cache_creation_input_tokens = token_usage_hourly.cache_creation_input_tokens + excluded.cache_creation_input_tokens,
        cache_read_input_tokens = token_usage_hourly.cache_read_input_tokens + excluded.cache_read_input_tokens,
        total_tokens = token_usage_hourly.total_tokens + excluded.total_tokens,
        requests = token_usage_hourly.requests + excluded.requests,
        usage_reports = token_usage_hourly.usage_reports + excluded.usage_reports,
        usage_missing = token_usage_hourly.usage_missing + excluded.usage_missing,
        upstream_input_tokens = token_usage_hourly.upstream_input_tokens + excluded.upstream_input_tokens,
        upstream_output_tokens = token_usage_hourly.upstream_output_tokens + excluded.upstream_output_tokens,
        upstream_cache_creation_input_tokens = token_usage_hourly.upstream_cache_creation_input_tokens + excluded.upstream_cache_creation_input_tokens,
        upstream_cache_read_input_tokens = token_usage_hourly.upstream_cache_read_input_tokens + excluded.upstream_cache_read_input_tokens,
        upstream_total_tokens = token_usage_hourly.upstream_total_tokens + excluded.upstream_total_tokens,
        upstream_attempts = token_usage_hourly.upstream_attempts + excluded.upstream_attempts,
        upstream_usage_reports = token_usage_hourly.upstream_usage_reports + excluded.upstream_usage_reports,
        upstream_usage_missing = token_usage_hourly.upstream_usage_missing + excluded.upstream_usage_missing,
        upstream_effective_input_tokens = token_usage_hourly.upstream_effective_input_tokens + excluded.upstream_effective_input_tokens,
        upstream_cache_observed_read_tokens = token_usage_hourly.upstream_cache_observed_read_tokens + excluded.upstream_cache_observed_read_tokens,
        upstream_cache_observed_input_tokens = token_usage_hourly.upstream_cache_observed_input_tokens + excluded.upstream_cache_observed_input_tokens,
        upstream_cache_read_reports = token_usage_hourly.upstream_cache_read_reports + excluded.upstream_cache_read_reports`,
    )
    .bind(
      entry.hour,
      p.input,
      p.output,
      p.cacheCreation,
      p.cacheRead,
      p.total,
      p.requests,
      p.reports,
      p.missing,
      p.input,
      p.output,
      p.cacheCreation,
      p.cacheRead,
      p.total,
      p.requests,
      p.reports,
      p.missing,
      p.effectiveInput,
      p.observedCacheRead,
      p.observedCacheInput,
      p.cacheReadReports,
    );
}

function deliveredModel(database, entry) {
  const p = entry.payload;
  return database
    .prepare(
      `INSERT INTO token_usage_model_hourly (
        hour, model, input_tokens, output_tokens, cache_creation_input_tokens,
        cache_read_input_tokens, total_tokens, requests, usage_reports, usage_missing,
        successful_ttft_count, ttft_b0, ttft_b1, ttft_b2, ttft_b3, ttft_b4, ttft_b5, ttft_b6,
        upstream_input_tokens, upstream_output_tokens,
        upstream_cache_creation_input_tokens, upstream_cache_read_input_tokens, upstream_total_tokens,
        upstream_attempts, upstream_usage_reports, upstream_usage_missing,
        upstream_effective_input_tokens, upstream_cache_observed_read_tokens,
        upstream_cache_observed_input_tokens, upstream_cache_read_reports
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(hour, model) DO UPDATE SET
        input_tokens = token_usage_model_hourly.input_tokens + excluded.input_tokens,
        output_tokens = token_usage_model_hourly.output_tokens + excluded.output_tokens,
        cache_creation_input_tokens = token_usage_model_hourly.cache_creation_input_tokens + excluded.cache_creation_input_tokens,
        cache_read_input_tokens = token_usage_model_hourly.cache_read_input_tokens + excluded.cache_read_input_tokens,
        total_tokens = token_usage_model_hourly.total_tokens + excluded.total_tokens,
        requests = token_usage_model_hourly.requests + excluded.requests,
        usage_reports = token_usage_model_hourly.usage_reports + excluded.usage_reports,
        usage_missing = token_usage_model_hourly.usage_missing + excluded.usage_missing,
        successful_ttft_count = token_usage_model_hourly.successful_ttft_count + excluded.successful_ttft_count,
        ttft_b0 = token_usage_model_hourly.ttft_b0 + excluded.ttft_b0,
        ttft_b1 = token_usage_model_hourly.ttft_b1 + excluded.ttft_b1,
        ttft_b2 = token_usage_model_hourly.ttft_b2 + excluded.ttft_b2,
        ttft_b3 = token_usage_model_hourly.ttft_b3 + excluded.ttft_b3,
        ttft_b4 = token_usage_model_hourly.ttft_b4 + excluded.ttft_b4,
        ttft_b5 = token_usage_model_hourly.ttft_b5 + excluded.ttft_b5,
        ttft_b6 = token_usage_model_hourly.ttft_b6 + excluded.ttft_b6,
        upstream_input_tokens = token_usage_model_hourly.upstream_input_tokens + excluded.upstream_input_tokens,
        upstream_output_tokens = token_usage_model_hourly.upstream_output_tokens + excluded.upstream_output_tokens,
        upstream_cache_creation_input_tokens = token_usage_model_hourly.upstream_cache_creation_input_tokens + excluded.upstream_cache_creation_input_tokens,
        upstream_cache_read_input_tokens = token_usage_model_hourly.upstream_cache_read_input_tokens + excluded.upstream_cache_read_input_tokens,
        upstream_total_tokens = token_usage_model_hourly.upstream_total_tokens + excluded.upstream_total_tokens,
        upstream_attempts = token_usage_model_hourly.upstream_attempts + excluded.upstream_attempts,
        upstream_usage_reports = token_usage_model_hourly.upstream_usage_reports + excluded.upstream_usage_reports,
        upstream_usage_missing = token_usage_model_hourly.upstream_usage_missing + excluded.upstream_usage_missing,
        upstream_effective_input_tokens = token_usage_model_hourly.upstream_effective_input_tokens + excluded.upstream_effective_input_tokens,
        upstream_cache_observed_read_tokens = token_usage_model_hourly.upstream_cache_observed_read_tokens + excluded.upstream_cache_observed_read_tokens,
        upstream_cache_observed_input_tokens = token_usage_model_hourly.upstream_cache_observed_input_tokens + excluded.upstream_cache_observed_input_tokens,
        upstream_cache_read_reports = token_usage_model_hourly.upstream_cache_read_reports + excluded.upstream_cache_read_reports`,
    )
    .bind(
      entry.hour,
      entry.model,
      p.input,
      p.output,
      p.cacheCreation,
      p.cacheRead,
      p.total,
      p.requests,
      p.reports,
      p.missing,
      entry.successTtftCount,
      entry.ttftBuckets[0],
      entry.ttftBuckets[1],
      entry.ttftBuckets[2],
      entry.ttftBuckets[3],
      entry.ttftBuckets[4],
      entry.ttftBuckets[5],
      entry.ttftBuckets[6],
      p.input,
      p.output,
      p.cacheCreation,
      p.cacheRead,
      p.total,
      p.requests,
      p.reports,
      p.missing,
      p.effectiveInput,
      p.observedCacheRead,
      p.observedCacheInput,
      p.cacheReadReports,
    );
}

function deliveredTotals(database, entry) {
  const p = entry.payload;
  return database
    .prepare(
      `INSERT INTO token_usage_totals (
        scope, input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens,
        total_tokens, requests, usage_reports, usage_missing, updated_at,
        upstream_input_tokens, upstream_output_tokens,
        upstream_cache_creation_input_tokens, upstream_cache_read_input_tokens, upstream_total_tokens,
        upstream_attempts, upstream_usage_reports, upstream_usage_missing,
        upstream_effective_input_tokens, upstream_cache_observed_read_tokens,
        upstream_cache_observed_input_tokens, upstream_cache_read_reports
      ) VALUES ('global', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET
        input_tokens = token_usage_totals.input_tokens + excluded.input_tokens,
        output_tokens = token_usage_totals.output_tokens + excluded.output_tokens,
        cache_creation_input_tokens = token_usage_totals.cache_creation_input_tokens + excluded.cache_creation_input_tokens,
        cache_read_input_tokens = token_usage_totals.cache_read_input_tokens + excluded.cache_read_input_tokens,
        total_tokens = token_usage_totals.total_tokens + excluded.total_tokens,
        requests = token_usage_totals.requests + excluded.requests,
        usage_reports = token_usage_totals.usage_reports + excluded.usage_reports,
        usage_missing = token_usage_totals.usage_missing + excluded.usage_missing,
        updated_at = excluded.updated_at,
        upstream_input_tokens = token_usage_totals.upstream_input_tokens + excluded.upstream_input_tokens,
        upstream_output_tokens = token_usage_totals.upstream_output_tokens + excluded.upstream_output_tokens,
        upstream_cache_creation_input_tokens = token_usage_totals.upstream_cache_creation_input_tokens + excluded.upstream_cache_creation_input_tokens,
        upstream_cache_read_input_tokens = token_usage_totals.upstream_cache_read_input_tokens + excluded.upstream_cache_read_input_tokens,
        upstream_total_tokens = token_usage_totals.upstream_total_tokens + excluded.upstream_total_tokens,
        upstream_attempts = token_usage_totals.upstream_attempts + excluded.upstream_attempts,
        upstream_usage_reports = token_usage_totals.upstream_usage_reports + excluded.upstream_usage_reports,
        upstream_usage_missing = token_usage_totals.upstream_usage_missing + excluded.upstream_usage_missing,
        upstream_effective_input_tokens = token_usage_totals.upstream_effective_input_tokens + excluded.upstream_effective_input_tokens,
        upstream_cache_observed_read_tokens = token_usage_totals.upstream_cache_observed_read_tokens + excluded.upstream_cache_observed_read_tokens,
        upstream_cache_observed_input_tokens = token_usage_totals.upstream_cache_observed_input_tokens + excluded.upstream_cache_observed_input_tokens,
        upstream_cache_read_reports = token_usage_totals.upstream_cache_read_reports + excluded.upstream_cache_read_reports`,
    )
    .bind(
      p.input,
      p.output,
      p.cacheCreation,
      p.cacheRead,
      p.total,
      p.requests,
      p.reports,
      p.missing,
      new Date(entry.updatedAt).toISOString(),
      p.input,
      p.output,
      p.cacheCreation,
      p.cacheRead,
      p.total,
      p.requests,
      p.reports,
      p.missing,
      p.effectiveInput,
      p.observedCacheRead,
      p.observedCacheInput,
      p.cacheReadReports,
    );
}

function upstreamGlobal(database, entry) {
  const p = entry.payload;
  return database
    .prepare(
      `INSERT INTO token_usage_hourly (
        hour, upstream_input_tokens, upstream_output_tokens,
        upstream_cache_creation_input_tokens, upstream_cache_read_input_tokens, upstream_total_tokens,
        upstream_attempts, upstream_usage_reports, upstream_usage_missing,
        upstream_effective_input_tokens, upstream_cache_observed_read_tokens,
        upstream_cache_observed_input_tokens, upstream_cache_read_reports
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(hour) DO UPDATE SET
        upstream_input_tokens = token_usage_hourly.upstream_input_tokens + excluded.upstream_input_tokens,
        upstream_output_tokens = token_usage_hourly.upstream_output_tokens + excluded.upstream_output_tokens,
        upstream_cache_creation_input_tokens = token_usage_hourly.upstream_cache_creation_input_tokens + excluded.upstream_cache_creation_input_tokens,
        upstream_cache_read_input_tokens = token_usage_hourly.upstream_cache_read_input_tokens + excluded.upstream_cache_read_input_tokens,
        upstream_total_tokens = token_usage_hourly.upstream_total_tokens + excluded.upstream_total_tokens,
        upstream_attempts = token_usage_hourly.upstream_attempts + excluded.upstream_attempts,
        upstream_usage_reports = token_usage_hourly.upstream_usage_reports + excluded.upstream_usage_reports,
        upstream_usage_missing = token_usage_hourly.upstream_usage_missing + excluded.upstream_usage_missing,
        upstream_effective_input_tokens = token_usage_hourly.upstream_effective_input_tokens + excluded.upstream_effective_input_tokens,
        upstream_cache_observed_read_tokens = token_usage_hourly.upstream_cache_observed_read_tokens + excluded.upstream_cache_observed_read_tokens,
        upstream_cache_observed_input_tokens = token_usage_hourly.upstream_cache_observed_input_tokens + excluded.upstream_cache_observed_input_tokens,
        upstream_cache_read_reports = token_usage_hourly.upstream_cache_read_reports + excluded.upstream_cache_read_reports`,
    )
    .bind(
      entry.hour,
      p.input,
      p.output,
      p.cacheCreation,
      p.cacheRead,
      p.total,
      p.requests,
      p.reports,
      p.missing,
      p.effectiveInput,
      p.observedCacheRead,
      p.observedCacheInput,
      p.cacheReadReports,
    );
}

function upstreamModel(database, entry) {
  const p = entry.payload;
  return database
    .prepare(
      `INSERT INTO token_usage_model_hourly (
        hour, model, upstream_input_tokens, upstream_output_tokens,
        upstream_cache_creation_input_tokens, upstream_cache_read_input_tokens, upstream_total_tokens,
        upstream_attempts, upstream_usage_reports, upstream_usage_missing,
        upstream_effective_input_tokens, upstream_cache_observed_read_tokens,
        upstream_cache_observed_input_tokens, upstream_cache_read_reports
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(hour, model) DO UPDATE SET
        upstream_input_tokens = token_usage_model_hourly.upstream_input_tokens + excluded.upstream_input_tokens,
        upstream_output_tokens = token_usage_model_hourly.upstream_output_tokens + excluded.upstream_output_tokens,
        upstream_cache_creation_input_tokens = token_usage_model_hourly.upstream_cache_creation_input_tokens + excluded.upstream_cache_creation_input_tokens,
        upstream_cache_read_input_tokens = token_usage_model_hourly.upstream_cache_read_input_tokens + excluded.upstream_cache_read_input_tokens,
        upstream_total_tokens = token_usage_model_hourly.upstream_total_tokens + excluded.upstream_total_tokens,
        upstream_attempts = token_usage_model_hourly.upstream_attempts + excluded.upstream_attempts,
        upstream_usage_reports = token_usage_model_hourly.upstream_usage_reports + excluded.upstream_usage_reports,
        upstream_usage_missing = token_usage_model_hourly.upstream_usage_missing + excluded.upstream_usage_missing,
        upstream_effective_input_tokens = token_usage_model_hourly.upstream_effective_input_tokens + excluded.upstream_effective_input_tokens,
        upstream_cache_observed_read_tokens = token_usage_model_hourly.upstream_cache_observed_read_tokens + excluded.upstream_cache_observed_read_tokens,
        upstream_cache_observed_input_tokens = token_usage_model_hourly.upstream_cache_observed_input_tokens + excluded.upstream_cache_observed_input_tokens,
        upstream_cache_read_reports = token_usage_model_hourly.upstream_cache_read_reports + excluded.upstream_cache_read_reports`,
    )
    .bind(
      entry.hour,
      entry.model,
      p.input,
      p.output,
      p.cacheCreation,
      p.cacheRead,
      p.total,
      p.requests,
      p.reports,
      p.missing,
      p.effectiveInput,
      p.observedCacheRead,
      p.observedCacheInput,
      p.cacheReadReports,
    );
}

function upstreamTotals(database, entry) {
  const p = entry.payload;
  return database
    .prepare(
      `INSERT INTO token_usage_totals (
        scope, upstream_input_tokens, upstream_output_tokens,
        upstream_cache_creation_input_tokens, upstream_cache_read_input_tokens, upstream_total_tokens,
        upstream_attempts, upstream_usage_reports, upstream_usage_missing,
        upstream_effective_input_tokens, upstream_cache_observed_read_tokens,
        upstream_cache_observed_input_tokens, upstream_cache_read_reports, updated_at
      ) VALUES ('global', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET
        upstream_input_tokens = token_usage_totals.upstream_input_tokens + excluded.upstream_input_tokens,
        upstream_output_tokens = token_usage_totals.upstream_output_tokens + excluded.upstream_output_tokens,
        upstream_cache_creation_input_tokens = token_usage_totals.upstream_cache_creation_input_tokens + excluded.upstream_cache_creation_input_tokens,
        upstream_cache_read_input_tokens = token_usage_totals.upstream_cache_read_input_tokens + excluded.upstream_cache_read_input_tokens,
        upstream_total_tokens = token_usage_totals.upstream_total_tokens + excluded.upstream_total_tokens,
        upstream_attempts = token_usage_totals.upstream_attempts + excluded.upstream_attempts,
        upstream_usage_reports = token_usage_totals.upstream_usage_reports + excluded.upstream_usage_reports,
        upstream_usage_missing = token_usage_totals.upstream_usage_missing + excluded.upstream_usage_missing,
        upstream_effective_input_tokens = token_usage_totals.upstream_effective_input_tokens + excluded.upstream_effective_input_tokens,
        upstream_cache_observed_read_tokens = token_usage_totals.upstream_cache_observed_read_tokens + excluded.upstream_cache_observed_read_tokens,
        upstream_cache_observed_input_tokens = token_usage_totals.upstream_cache_observed_input_tokens + excluded.upstream_cache_observed_input_tokens,
        upstream_cache_read_reports = token_usage_totals.upstream_cache_read_reports + excluded.upstream_cache_read_reports,
        updated_at = excluded.updated_at`,
    )
    .bind(
      p.input,
      p.output,
      p.cacheCreation,
      p.cacheRead,
      p.total,
      p.requests,
      p.reports,
      p.missing,
      p.effectiveInput,
      p.observedCacheRead,
      p.observedCacheInput,
      p.cacheReadReports,
      new Date(entry.updatedAt).toISOString(),
    );
}

function buildStatements(database, entries) {
  const statements = [];
  const deliveredTotalsByHour = new Map();
  const upstreamTotalsByHour = new Map();
  for (const entry of entries) {
    if (entry.kind === "delivered") {
      const total = deliveredTotalsByHour.get(entry.hour) || {
        kind: "delivered",
        hour: entry.hour,
        model: null,
        payload: emptyPayload(),
        updatedAt: 0,
      };
      mergePayload(total.payload, entry.payload);
      total.updatedAt = Math.max(total.updatedAt, entry.updatedAt);
      deliveredTotalsByHour.set(entry.hour, total);
    } else {
      const total = upstreamTotalsByHour.get(entry.hour) || {
        kind: "upstream",
        hour: entry.hour,
        model: null,
        payload: emptyPayload(),
        updatedAt: 0,
      };
      mergePayload(total.payload, entry.payload);
      total.updatedAt = Math.max(total.updatedAt, entry.updatedAt);
      upstreamTotalsByHour.set(entry.hour, total);
    }
    if (entry.model) {
      statements.push(
        entry.kind === "delivered"
          ? deliveredModel(database, entry)
          : upstreamModel(database, entry),
      );
    }
  }
  for (const entry of deliveredTotalsByHour.values()) {
    statements.push(deliveredGlobal(database, entry), deliveredTotals(database, entry));
  }
  for (const entry of upstreamTotalsByHour.values()) {
    statements.push(upstreamGlobal(database, entry), upstreamTotals(database, entry));
  }
  return statements;
}

export function flushUsage(database) {
  if (state.inFlight) return state.inFlight;
  const db = database;
  if (!db || typeof db.batch !== "function" || state.pending.size === 0) {
    return Promise.resolve();
  }
  const entries = [...state.pending.values()];
  state.pending.clear();
  state.inFlight = (async () => {
    const statements = buildStatements(db, entries);
    try {
      state.batches += 1;
      state.statements += statements.length;
      await db.batch(statements);
    } catch (error) {
      state.failures += 1;
      for (const entry of entries) {
        const key = entryKey(entry.kind, entry.hour, entry.model || "");
        const current = state.pending.get(key);
        if (current) {
          mergePayload(current.payload, entry.payload);
          mergeTtft(current, entry);
          current.updatedAt = Math.max(current.updatedAt, entry.updatedAt);
        } else {
          state.pending.set(key, entry);
        }
      }
      throw error;
    } finally {
      state.inFlight = null;
    }
  })();
  return state.inFlight;
}
