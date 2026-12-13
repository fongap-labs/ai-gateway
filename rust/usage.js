// Isolate-local D1 usage buffering for the Rust candidate Worker.
// The writer intentionally covers the stable delivered/upstream token counters in
// token_usage_hourly, token_usage_model_hourly and token_usage_totals. TTFT buckets and
// secondary cache observations remain on the TypeScript production path.

const FLUSH_INTERVAL_MS = 300_000;
const MAX_PENDING_ENTRIES = 1_000;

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

export function usageFromBody(body) {
  const payload = emptyPayload();
  const usage = body && typeof body === "object" ? body.usage : null;
  if (!usage || typeof usage !== "object") {
    payload.missing = 1;
    return payload;
  }
  const input =
    Number.isFinite(Number(usage.prompt_tokens)) && usage.prompt_tokens !== undefined
      ? Number(usage.prompt_tokens)
      : Number.isFinite(Number(usage.input_tokens))
        ? Number(usage.input_tokens)
        : 0;
  const output =
    Number.isFinite(Number(usage.completion_tokens)) && usage.completion_tokens !== undefined
      ? Number(usage.completion_tokens)
      : Number.isFinite(Number(usage.output_tokens))
        ? Number(usage.output_tokens)
        : 0;
  payload.input = Math.max(0, Math.trunc(input));
  payload.output = Math.max(0, Math.trunc(output));
  payload.total =
    Number.isFinite(Number(usage.total_tokens)) && usage.total_tokens !== undefined
      ? Math.max(0, Math.trunc(Number(usage.total_tokens)))
      : payload.input + payload.output;
  payload.cacheCreation = Math.max(
    0,
    Math.trunc(Number(usage.cache_creation_input_tokens || 0)),
  );
  payload.cacheRead = Math.max(
    0,
    Math.trunc(Number(usage.cache_read_input_tokens || usage.prompt_tokens_details?.cached_tokens || 0)),
  );
  payload.requests = 1;
  payload.reports = 1;
  return payload;
}

export function missingUsage() {
  const payload = emptyPayload();
  payload.requests = 1;
  payload.missing = 1;
  return payload;
}

function mergePayload(target, source) {
  for (const key of Object.keys(target)) target[key] += source[key] || 0;
}

function entryKey(kind, hour, model) {
  return `${kind}\u0000${hour}\u0000${model}`;
}

export function recordUsage(
  env,
  ctx,
  { model, usage, now = Date.now(), isSuccess = true, flush = true },
) {
  const database = env?.TOKEN_STATS_DB;
  if (!database || typeof database.prepare !== "function") return undefined;
  const normalizedModel = normalizeModel(model);
  const hour = normalizeHour(now);
  const kind = isSuccess ? "delivered" : "upstream";
  const key = entryKey(kind, hour, normalizedModel);
  const current = state.pending.get(key);
  if (current) {
    mergePayload(current.payload, usage);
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
        total_tokens, requests, usage_reports, usage_missing
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(hour) DO UPDATE SET
        input_tokens = token_usage_hourly.input_tokens + excluded.input_tokens,
        output_tokens = token_usage_hourly.output_tokens + excluded.output_tokens,
        cache_creation_input_tokens = token_usage_hourly.cache_creation_input_tokens + excluded.cache_creation_input_tokens,
        cache_read_input_tokens = token_usage_hourly.cache_read_input_tokens + excluded.cache_read_input_tokens,
        total_tokens = token_usage_hourly.total_tokens + excluded.total_tokens,
        requests = token_usage_hourly.requests + excluded.requests,
        usage_reports = token_usage_hourly.usage_reports + excluded.usage_reports,
        usage_missing = token_usage_hourly.usage_missing + excluded.usage_missing`,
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
    );
}

function deliveredModel(database, entry) {
  const p = entry.payload;
  return database
    .prepare(
      `INSERT INTO token_usage_model_hourly (
        hour, model, input_tokens, output_tokens, cache_creation_input_tokens,
        cache_read_input_tokens, total_tokens, requests, usage_reports, usage_missing
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(hour, model) DO UPDATE SET
        input_tokens = token_usage_model_hourly.input_tokens + excluded.input_tokens,
        output_tokens = token_usage_model_hourly.output_tokens + excluded.output_tokens,
        cache_creation_input_tokens = token_usage_model_hourly.cache_creation_input_tokens + excluded.cache_creation_input_tokens,
        cache_read_input_tokens = token_usage_model_hourly.cache_read_input_tokens + excluded.cache_read_input_tokens,
        total_tokens = token_usage_model_hourly.total_tokens + excluded.total_tokens,
        requests = token_usage_model_hourly.requests + excluded.requests,
        usage_reports = token_usage_model_hourly.usage_reports + excluded.usage_reports,
        usage_missing = token_usage_model_hourly.usage_missing + excluded.usage_missing`,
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
    );
}

function deliveredTotals(database, entry) {
  const p = entry.payload;
  return database
    .prepare(
      `INSERT INTO token_usage_totals (
        scope, input_tokens, output_tokens, total_tokens, requests,
        usage_reports, usage_missing, updated_at
      ) VALUES ('global', ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET
        input_tokens = token_usage_totals.input_tokens + excluded.input_tokens,
        output_tokens = token_usage_totals.output_tokens + excluded.output_tokens,
        total_tokens = token_usage_totals.total_tokens + excluded.total_tokens,
        requests = token_usage_totals.requests + excluded.requests,
        usage_reports = token_usage_totals.usage_reports + excluded.usage_reports,
        usage_missing = token_usage_totals.usage_missing + excluded.usage_missing,
        updated_at = excluded.updated_at`,
    )
    .bind(
      p.input,
      p.output,
      p.total,
      p.requests,
      p.reports,
      p.missing,
      new Date(entry.updatedAt).toISOString(),
    );
}

function upstreamGlobal(database, entry) {
  const p = entry.payload;
  return database
    .prepare(
      `INSERT INTO token_usage_hourly (
        hour, upstream_input_tokens, upstream_output_tokens, upstream_total_tokens,
        upstream_attempts, upstream_usage_reports, upstream_usage_missing
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(hour) DO UPDATE SET
        upstream_input_tokens = token_usage_hourly.upstream_input_tokens + excluded.upstream_input_tokens,
        upstream_output_tokens = token_usage_hourly.upstream_output_tokens + excluded.upstream_output_tokens,
        upstream_total_tokens = token_usage_hourly.upstream_total_tokens + excluded.upstream_total_tokens,
        upstream_attempts = token_usage_hourly.upstream_attempts + excluded.upstream_attempts,
        upstream_usage_reports = token_usage_hourly.upstream_usage_reports + excluded.upstream_usage_reports,
        upstream_usage_missing = token_usage_hourly.upstream_usage_missing + excluded.upstream_usage_missing`,
    )
    .bind(
      entry.hour,
      p.input,
      p.output,
      p.total,
      p.requests,
      p.reports,
      p.missing,
    );
}

function upstreamModel(database, entry) {
  const p = entry.payload;
  return database
    .prepare(
      `INSERT INTO token_usage_model_hourly (
        hour, model, upstream_input_tokens, upstream_output_tokens, upstream_total_tokens,
        upstream_attempts, upstream_usage_reports, upstream_usage_missing
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(hour, model) DO UPDATE SET
        upstream_input_tokens = token_usage_model_hourly.upstream_input_tokens + excluded.upstream_input_tokens,
        upstream_output_tokens = token_usage_model_hourly.upstream_output_tokens + excluded.upstream_output_tokens,
        upstream_total_tokens = token_usage_model_hourly.upstream_total_tokens + excluded.upstream_total_tokens,
        upstream_attempts = token_usage_model_hourly.upstream_attempts + excluded.upstream_attempts,
        upstream_usage_reports = token_usage_model_hourly.upstream_usage_reports + excluded.upstream_usage_reports,
        upstream_usage_missing = token_usage_model_hourly.upstream_usage_missing + excluded.upstream_usage_missing`,
    )
    .bind(
      entry.hour,
      entry.model,
      p.input,
      p.output,
      p.total,
      p.requests,
      p.reports,
      p.missing,
    );
}

function upstreamTotals(database, entry) {
  const p = entry.payload;
  return database
    .prepare(
      `INSERT INTO token_usage_totals (
        scope, upstream_input_tokens, upstream_output_tokens, upstream_total_tokens,
        upstream_attempts, upstream_usage_reports, upstream_usage_missing, updated_at
      ) VALUES ('global', ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET
        upstream_input_tokens = token_usage_totals.upstream_input_tokens + excluded.upstream_input_tokens,
        upstream_output_tokens = token_usage_totals.upstream_output_tokens + excluded.upstream_output_tokens,
        upstream_total_tokens = token_usage_totals.upstream_total_tokens + excluded.upstream_total_tokens,
        upstream_attempts = token_usage_totals.upstream_attempts + excluded.upstream_attempts,
        upstream_usage_reports = token_usage_totals.upstream_usage_reports + excluded.upstream_usage_reports,
        upstream_usage_missing = token_usage_totals.upstream_usage_missing + excluded.upstream_usage_missing,
        updated_at = excluded.updated_at`,
    )
    .bind(
      p.input,
      p.output,
      p.total,
      p.requests,
      p.reports,
      p.missing,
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
