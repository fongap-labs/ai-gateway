import type { GatewayEnv } from '../../types/runtime.ts';
import { flushBeforeRead } from './buffer.ts';
import {
  DAY_MS,
  DISPLAY_TIMEZONE_OFFSET_MS,
  HOUR_MS,
  isoDayUtc8,
  normalizeHour,
  normalizeModelKey,
  TABLE,
  TABLE_DAILY,
  TABLE_MODEL,
  TABLE_TOTALS,
  tokenStatsD1,
  utc8DayStartUtcMs,
} from './keys.ts';
import type { TtftEntry, TtftRow } from './queries.ts';
import {
  buildResponseLatencyPercentiles,
  buildTtftPercentiles,
  MODEL_STATUS_HISTORICAL_WINDOW_MS,
  MODEL_STATUS_RECENT_WINDOW_MS,
} from './queries.ts';

export type UpstreamDailyWindowRow = { total: number; requests: number; reports: number; missing: number };

type NumericCell = number | null;

type UpstreamTotalsRow = {
  upstream_effective_input_tokens?: NumericCell;
  upstream_input_tokens?: NumericCell;
  upstream_output_tokens?: NumericCell;
  upstream_cache_creation_input_tokens?: NumericCell;
  upstream_cache_read_input_tokens?: NumericCell;
  upstream_cache_observed_read_tokens?: NumericCell;
  upstream_cache_observed_input_tokens?: NumericCell;
  upstream_cache_read_reports?: NumericCell;
  upstream_total_tokens?: NumericCell;
  total_tokens?: NumericCell;
  requests?: NumericCell;
  updated_at?: string | null;
  upstream_attempts?: NumericCell;
  upstream_usage_reports?: NumericCell;
  upstream_usage_missing?: NumericCell;
};

type UpstreamWindowRow = {
  today_total?: NumericCell;
  today_attempts?: NumericCell;
  h24_total?: NumericCell;
  h24_attempts?: NumericCell;
  h24_input?: NumericCell;
  h24_input_raw?: NumericCell;
  h24_cache_creation?: NumericCell;
  h24_cache_read?: NumericCell;
  h24_cache_observed_read?: NumericCell;
  h24_cache_observed_input?: NumericCell;
  h24_cache_read_reports?: NumericCell;
  h24_output?: NumericCell;
  d7_total?: NumericCell;
  d7_attempts?: NumericCell;
};

type UpstreamSummary = {
  available: true;
  today: { total: number; requests: number };
  h24: {
    total: number;
    requests: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheReadReports: number;
    cacheHitRatio: number | null;
  };
  d7: { total: number; requests: number };
  cumulative: {
    total: number;
    requests: number;
    reports: number;
    missing: number;
    deliveredTotal: number;
    deliveredRequests: number;
    updatedAt: string | null;
    input: number;
    output: number;
    cacheRead: number;
    cacheReadReports: number;
    cacheHitRatio: number | null;
  };
  coverage: number | null;
};

type UpstreamSummaryResult = UpstreamSummary | { available: false; error: string } | null;

type UpstreamFallbackRow = {
  t?: NumericCell;
  a?: NumericCell;
  rp?: NumericCell;
  rm?: NumericCell;
  effective_input?: NumericCell;
  input_raw?: NumericCell;
  cache_creation?: NumericCell;
  output?: NumericCell;
  cache_read?: NumericCell;
  cache_observed_read?: NumericCell;
  cache_observed_input?: NumericCell;
  cache_read_reports?: NumericCell;
};

type UpstreamDailyRow = {
  day: string;
  upstream_total_tokens?: NumericCell;
  requests?: NumericCell;
  upstream_usage_reports?: NumericCell;
  upstream_usage_missing?: NumericCell;
};

type UpstreamHourlyRow = {
  hour: string;
  upstream_total_tokens?: NumericCell;
  requests?: NumericCell;
  upstream_usage_reports?: NumericCell;
  upstream_usage_missing?: NumericCell;
};

type UpstreamDashboardHourlyRow = UpstreamHourlyRow & {
  upstream_attempts?: NumericCell;
  upstream_effective_input_tokens?: NumericCell;
  upstream_input_tokens?: NumericCell;
  upstream_cache_creation_input_tokens?: NumericCell;
  upstream_cache_read_input_tokens?: NumericCell;
  upstream_cache_observed_read_tokens?: NumericCell;
  upstream_cache_observed_input_tokens?: NumericCell;
  upstream_cache_read_reports?: NumericCell;
  upstream_output_tokens?: NumericCell;
};

type UpstreamDailyResult = Map<string, UpstreamDailyWindowRow> | { available: false; error: string } | null;

type UpstreamDailyRead = {
  daily: UpstreamDailyResult;
  summaryRows: UpstreamDashboardHourlyRow[] | null;
};

type UpstreamModelRow = TtftRow & {
  model?: string | null;
  total?: NumericCell;
  attempts?: NumericCell;
  recent_requests?: NumericCell;
  historical_requests?: NumericCell;
  total_response?: NumericCell;
  response_b0?: NumericCell;
  response_b1?: NumericCell;
  response_b2?: NumericCell;
  response_b3?: NumericCell;
  response_b4?: NumericCell;
  response_b5?: NumericCell;
  response_b6?: NumericCell;
};

type UpstreamModelRowsResult = { available: true; rows: UpstreamModelRow[] } | { available: false; error: string };

const asMessage = (e: unknown): string => String((e as { message?: unknown } | null | undefined)?.message || e);

function summarizeDashboardHours(rows: ReadonlyArray<UpstreamDashboardHourlyRow>, now: number, todayStart: string): UpstreamWindowRow {
  const h24Start = normalizeHour(now - 24 * HOUR_MS);
  const d7Start = normalizeHour(now - 7 * DAY_MS);
  const summary: UpstreamWindowRow = {
    today_total: 0,
    today_attempts: 0,
    h24_total: 0,
    h24_attempts: 0,
    h24_input: 0,
    h24_cache_read: 0,
    h24_cache_observed_read: 0,
    h24_cache_observed_input: 0,
    h24_cache_read_reports: 0,
    h24_output: 0,
    d7_total: 0,
    d7_attempts: 0,
  };
  for (const row of rows) {
    if (typeof row.hour !== 'string') continue;
    if (row.hour >= todayStart) {
      summary.today_total = (summary.today_total ?? 0) + (Number(row.upstream_total_tokens) || 0);
      summary.today_attempts = (summary.today_attempts ?? 0) + (Number(row.upstream_attempts) || 0);
    }
    if (row.hour >= h24Start) {
      summary.h24_total = (summary.h24_total ?? 0) + (Number(row.upstream_total_tokens) || 0);
      summary.h24_attempts = (summary.h24_attempts ?? 0) + (Number(row.upstream_attempts) || 0);
      summary.h24_input = (summary.h24_input ?? 0) + (Number(row.upstream_effective_input_tokens) || 0);
      summary.h24_cache_read = (summary.h24_cache_read ?? 0) + (Number(row.upstream_cache_read_input_tokens) || 0);
      summary.h24_cache_observed_read = (summary.h24_cache_observed_read ?? 0) + (Number(row.upstream_cache_observed_read_tokens) || 0);
      summary.h24_cache_observed_input = (summary.h24_cache_observed_input ?? 0) + (Number(row.upstream_cache_observed_input_tokens) || 0);
      summary.h24_cache_read_reports = (summary.h24_cache_read_reports ?? 0) + (Number(row.upstream_cache_read_reports) || 0);
      summary.h24_output = (summary.h24_output ?? 0) + (Number(row.upstream_output_tokens) || 0);
    }
    if (row.hour >= d7Start) {
      summary.d7_total = (summary.d7_total ?? 0) + (Number(row.upstream_total_tokens) || 0);
      summary.d7_attempts = (summary.d7_attempts ?? 0) + (Number(row.upstream_attempts) || 0);
    }
  }
  return summary;
}

export async function loadUpstreamSummary(env: GatewayEnv, now: number = Date.now()): Promise<UpstreamSummaryResult> {
  return loadUpstreamSummaryInternal(env, now);
}

async function loadUpstreamSummaryInternal(
  env: GatewayEnv,
  now: number,
  readDashboardRows?: () => Promise<UpstreamDashboardHourlyRow[] | null>,
): Promise<UpstreamSummaryResult> {
  await flushBeforeRead();
  const d1 = tokenStatsD1(env);
  if (!d1) return null;
  const todayStart = normalizeHour(utc8DayStartUtcMs(now));
  const h24Start = normalizeHour(now - 24 * HOUR_MS);
  const d7Start = normalizeHour(now - 7 * DAY_MS);

  const splitInput = (input: number, cacheRead: number): number => Math.max(0, input - cacheRead);
  const getCacheRatio = (reports: number, cacheRead: number, input: number): number | null => (reports > 0 && input > 0 ? cacheRead / input : null);

  const totalsTask = (async () => {
    let totalsRow: UpstreamTotalsRow | null = null;
    let hasTotalsObservation = true;
    try {
      totalsRow = await d1
        .prepare(
          `SELECT
           upstream_effective_input_tokens,
           upstream_output_tokens,
           upstream_cache_read_input_tokens,
           upstream_cache_observed_read_tokens,
           upstream_cache_observed_input_tokens,
           upstream_cache_read_reports,
           upstream_total_tokens,
           total_tokens,
           requests,
           updated_at,
           upstream_attempts,
           upstream_usage_reports,
           upstream_usage_missing
         FROM ${TABLE_TOTALS} WHERE scope = 'global'`,
        )
        .first<UpstreamTotalsRow>();
    } catch {
      hasTotalsObservation = false;
      try {
        totalsRow = await d1
          .prepare(
            `SELECT
             upstream_input_tokens,
             upstream_output_tokens,
             upstream_cache_creation_input_tokens,
             upstream_cache_read_input_tokens,
             upstream_total_tokens,
             upstream_attempts,
             upstream_usage_reports,
             upstream_usage_missing
           FROM ${TABLE_TOTALS} WHERE scope = 'global'`,
          )
          .first<UpstreamTotalsRow>();
      } catch {}
    }
    return { totalsRow, hasTotalsObservation };
  })();

  const hourlyTask = (async () => {
    let hourlyRow: UpstreamWindowRow | null | undefined;
    let hasHourlyObservation = true;
    if (readDashboardRows) {
      const dashboardRows = await readDashboardRows();
      if (dashboardRows) {
        return { hourlyRow: summarizeDashboardHours(dashboardRows, now, todayStart), hasHourlyObservation, error: null as string | null };
      }
    }
    try {
      hourlyRow = await d1
        .prepare(
          `SELECT
         COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_total_tokens END), 0) AS today_total,
         COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_attempts END), 0) AS today_attempts,
         COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_total_tokens END), 0) AS h24_total,
         COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_attempts END), 0) AS h24_attempts,
         COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_effective_input_tokens END), 0) AS h24_input,
         COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_cache_read_input_tokens END), 0) AS h24_cache_read,
         COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_cache_observed_read_tokens END), 0) AS h24_cache_observed_read,
         COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_cache_observed_input_tokens END), 0) AS h24_cache_observed_input,
         COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_cache_read_reports END), 0) AS h24_cache_read_reports,
         COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_output_tokens END), 0) AS h24_output,
         COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_total_tokens END), 0) AS d7_total,
         COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_attempts END), 0) AS d7_attempts
         FROM ${TABLE}`,
        )
        .bind(todayStart, todayStart, h24Start, h24Start, h24Start, h24Start, h24Start, h24Start, h24Start, h24Start, d7Start, d7Start)
        .first<UpstreamWindowRow>();
    } catch {
      hasHourlyObservation = false;
      try {
        hourlyRow = await d1
          .prepare(
            `SELECT
           COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_total_tokens END), 0) AS today_total,
           COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_attempts END), 0) AS today_attempts,
           COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_total_tokens END), 0) AS h24_total,
           COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_attempts END), 0) AS h24_attempts,
           COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_input_tokens END), 0) AS h24_input_raw,
           COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_cache_creation_input_tokens END), 0) AS h24_cache_creation,
           COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_cache_read_input_tokens END), 0) AS h24_cache_read,
           COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_output_tokens END), 0) AS h24_output,
           COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_total_tokens END), 0) AS d7_total,
           COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_attempts END), 0) AS d7_attempts
           FROM ${TABLE}`,
          )
          .bind(todayStart, todayStart, h24Start, h24Start, h24Start, h24Start, h24Start, h24Start, d7Start, d7Start)
          .first<UpstreamWindowRow>();
      } catch (e) {
        return { hourlyRow, hasHourlyObservation, error: `loadUpstreamSummary: ${asMessage(e)}` };
      }
    }
    return { hourlyRow, hasHourlyObservation, error: null as string | null };
  })();

  const [totalsRead, hourlyRead] = await Promise.all([totalsTask, hourlyTask]);
  if (hourlyRead.error) return { available: false, error: hourlyRead.error };
  const { totalsRow, hasTotalsObservation } = totalsRead;
  const { hourlyRow, hasHourlyObservation } = hourlyRead;

  if (!hourlyRow || typeof hourlyRow !== 'object') return null;

  let total = 0,
    attempts = 0,
    reports = 0,
    missing = 0;
  let cumulativeEffectiveInput = 0,
    cumulativeOutput = 0,
    cumulativeStoredRead = 0;
  let cumulativeObservedRead = 0,
    cumulativeObservedInput = 0,
    cumulativeReadReports = 0;

  if (totalsRow && typeof totalsRow === 'object') {
    total = Number(totalsRow.upstream_total_tokens) || 0;
    attempts = Number(totalsRow.upstream_attempts) || 0;
    reports = Number(totalsRow.upstream_usage_reports) || 0;
    missing = Number(totalsRow.upstream_usage_missing) || 0;
    cumulativeOutput = Number(totalsRow.upstream_output_tokens) || 0;
    cumulativeStoredRead = Number(totalsRow.upstream_cache_read_input_tokens) || 0;
    if (hasTotalsObservation) {
      cumulativeEffectiveInput = Number(totalsRow.upstream_effective_input_tokens) || 0;
      cumulativeObservedRead = Number(totalsRow.upstream_cache_observed_read_tokens) || 0;
      cumulativeObservedInput = Number(totalsRow.upstream_cache_observed_input_tokens) || 0;
      cumulativeReadReports = Number(totalsRow.upstream_cache_read_reports) || 0;
    } else {
      cumulativeEffectiveInput =
        (Number(totalsRow.upstream_input_tokens) || 0) + (Number(totalsRow.upstream_cache_creation_input_tokens) || 0) + cumulativeStoredRead;
    }
  } else {
    let fb: UpstreamFallbackRow | null | undefined;
    let hasFbObservation = true;
    try {
      fb = await d1
        .prepare(
          `SELECT COALESCE(SUM(upstream_total_tokens),0) AS t,
                COALESCE(SUM(upstream_attempts),0) AS a,
                COALESCE(SUM(upstream_usage_reports),0) AS rp,
                COALESCE(SUM(upstream_usage_missing),0) AS rm,
                COALESCE(SUM(upstream_effective_input_tokens),0) AS effective_input,
                COALESCE(SUM(upstream_output_tokens),0) AS output,
                COALESCE(SUM(upstream_cache_read_input_tokens),0) AS cache_read,
                COALESCE(SUM(upstream_cache_observed_read_tokens),0) AS cache_observed_read,
                COALESCE(SUM(upstream_cache_observed_input_tokens),0) AS cache_observed_input,
                COALESCE(SUM(upstream_cache_read_reports),0) AS cache_read_reports
         FROM ${TABLE}`,
        )
        .first<UpstreamFallbackRow>();
    } catch {
      hasFbObservation = false;
      try {
        fb = await d1
          .prepare(
            `SELECT COALESCE(SUM(upstream_total_tokens),0) AS t,
                  COALESCE(SUM(upstream_attempts),0) AS a,
                  COALESCE(SUM(upstream_usage_reports),0) AS rp,
                  COALESCE(SUM(upstream_usage_missing),0) AS rm,
                  COALESCE(SUM(upstream_input_tokens),0) AS input_raw,
                  COALESCE(SUM(upstream_cache_creation_input_tokens),0) AS cache_creation,
                  COALESCE(SUM(upstream_cache_read_input_tokens),0) AS cache_read,
                  COALESCE(SUM(upstream_output_tokens),0) AS output
           FROM ${TABLE}`,
          )
          .first<UpstreamFallbackRow>();
      } catch {
        fb = null;
      }
    }
    total = Number(fb?.t) || 0;
    attempts = Number(fb?.a) || 0;
    reports = Number(fb?.rp) || 0;
    missing = Number(fb?.rm) || 0;
    cumulativeOutput = Number(fb?.output) || 0;
    cumulativeStoredRead = Number(fb?.cache_read) || 0;
    if (hasFbObservation) {
      cumulativeEffectiveInput = Number(fb?.effective_input) || 0;
      cumulativeObservedRead = Number(fb?.cache_observed_read) || 0;
      cumulativeObservedInput = Number(fb?.cache_observed_input) || 0;
      cumulativeReadReports = Number(fb?.cache_read_reports) || 0;
    } else {
      cumulativeEffectiveInput = (Number(fb?.input_raw) || 0) + (Number(fb?.cache_creation) || 0) + cumulativeStoredRead;
    }
  }

  const h24StoredRead = Number(hourlyRow.h24_cache_read) || 0;
  const h24EffectiveInput = hasHourlyObservation
    ? Number(hourlyRow.h24_input) || 0
    : (Number(hourlyRow.h24_input_raw) || 0) + (Number(hourlyRow.h24_cache_creation) || 0) + h24StoredRead;
  const h24ObservedRead = hasHourlyObservation ? Number(hourlyRow.h24_cache_observed_read) || 0 : 0;
  const h24ObservedInput = hasHourlyObservation ? Number(hourlyRow.h24_cache_observed_input) || 0 : 0;
  const h24ReadReports = hasHourlyObservation ? Number(hourlyRow.h24_cache_read_reports) || 0 : 0;

  const denominator = reports + missing;
  return {
    available: true,
    today: { total: Number(hourlyRow.today_total) || 0, requests: Number(hourlyRow.today_attempts) || 0 },
    h24: {
      total: Number(hourlyRow.h24_total) || 0,
      requests: Number(hourlyRow.h24_attempts) || 0,
      input: splitInput(h24EffectiveInput, h24ObservedRead),
      output: Number(hourlyRow.h24_output) || 0,
      cacheRead: h24ObservedRead,
      cacheReadReports: h24ReadReports,
      cacheHitRatio: getCacheRatio(h24ReadReports, h24ObservedRead, h24ObservedInput),
    },
    d7: { total: Number(hourlyRow.d7_total) || 0, requests: Number(hourlyRow.d7_attempts) || 0 },
    cumulative: {
      total,
      requests: attempts,
      reports,
      missing,
      deliveredTotal: Number(totalsRow?.total_tokens) || 0,
      deliveredRequests: Number(totalsRow?.requests) || 0,
      updatedAt: typeof totalsRow?.updated_at === 'string' ? totalsRow.updated_at : null,
      input: splitInput(cumulativeEffectiveInput, cumulativeObservedRead),
      output: cumulativeOutput,
      cacheRead: cumulativeObservedRead,
      cacheReadReports: cumulativeReadReports,
      cacheHitRatio: getCacheRatio(cumulativeReadReports, cumulativeObservedRead, cumulativeObservedInput),
    },
    coverage: denominator === 0 ? null : reports / denominator,
  };
}

export async function loadUpstreamDashboardStats(
  env: GatewayEnv,
  startDayIso: string,
  now: number = Date.now(),
): Promise<{ summary: UpstreamSummaryResult; daily: UpstreamDailyResult }> {
  let daily: UpstreamDailyResult = null;
  const summary = await loadUpstreamSummaryInternal(env, now, async () => {
    const result = await readUpstreamDaily(env, startDayIso, now, true);
    daily = result.daily;
    return result.summaryRows;
  });
  return { summary, daily };
}

export async function loadUpstreamDaily(env: GatewayEnv, startDayIso: string, now: number = Date.now()): Promise<UpstreamDailyResult> {
  return (await readUpstreamDaily(env, startDayIso, now, false)).daily;
}

async function readUpstreamDaily(env: GatewayEnv, startDayIso: string, now: number, shouldIncludeSummary: boolean): Promise<UpstreamDailyRead> {
  const d1 = tokenStatsD1(env);
  if (!d1) return { daily: null, summaryRows: null };
  const map = new Map<string, UpstreamDailyWindowRow>();
  let dailyRows: UpstreamDailyRow[] = [];
  let hasDailyTableData = false;

  try {
    const res = await d1
      .prepare(
        `SELECT day, upstream_total_tokens, requests, upstream_usage_reports, upstream_usage_missing
       FROM ${TABLE_DAILY}
       WHERE day >= ?
       ORDER BY day`,
      )
      .bind(startDayIso)
      .all<UpstreamDailyRow>();
    dailyRows = Array.isArray(res?.results) ? res.results : [];
    hasDailyTableData = dailyRows.length > 0;
  } catch {
    dailyRows = [];
  }

  for (const r of dailyRows) {
    if (!r || typeof r.day !== 'string') continue;
    map.set(r.day, {
      total: Number(r.upstream_total_tokens) || 0,
      requests: Number(r.requests) || 0,
      reports: Number(r.upstream_usage_reports) || 0,
      missing: Number(r.upstream_usage_missing) || 0,
    });
  }

  const recentStartMs = utc8DayStartUtcMs(now) - 6 * DAY_MS;
  const recentStartIso = isoDayUtc8(recentStartMs);
  const hourlyStartDayIso = hasDailyTableData ? (startDayIso > recentStartIso ? startDayIso : recentStartIso) : startDayIso;
  const hourlyStartUtcMs = Date.parse(`${hourlyStartDayIso}T00:00:00Z`) - DISPLAY_TIMEZONE_OFFSET_MS;
  const dailyHourlyStart = normalizeHour(hourlyStartUtcMs);
  const dashboardSummaryStart = normalizeHour(now - 7 * DAY_MS);
  const hourlyStart = shouldIncludeSummary && dashboardSummaryStart < dailyHourlyStart ? dashboardSummaryStart : dailyHourlyStart;
  let hourlyRows: UpstreamHourlyRow[] = [];
  let summaryRows: UpstreamDashboardHourlyRow[] | null = null;
  let hourlyError: unknown = null;

  try {
    if (shouldIncludeSummary) {
      const res = await d1
        .prepare(
          `SELECT hour, upstream_total_tokens, requests, upstream_usage_reports, upstream_usage_missing,
                  upstream_attempts, upstream_effective_input_tokens, upstream_input_tokens,
                  upstream_cache_creation_input_tokens, upstream_cache_read_input_tokens,
                  upstream_cache_observed_read_tokens, upstream_cache_observed_input_tokens,
                  upstream_cache_read_reports, upstream_output_tokens
           FROM ${TABLE}
           WHERE hour >= ?
           ORDER BY hour`,
        )
        .bind(hourlyStart)
        .all<UpstreamDashboardHourlyRow>();
      summaryRows = Array.isArray(res?.results) ? res.results : [];
      hourlyRows = summaryRows;
    } else {
      const res = await d1
        .prepare(
          `SELECT hour, upstream_total_tokens, requests, upstream_usage_reports, upstream_usage_missing
           FROM ${TABLE}
           WHERE hour >= ?
           ORDER BY hour`,
        )
        .bind(hourlyStart)
        .all<UpstreamHourlyRow>();
      hourlyRows = Array.isArray(res?.results) ? res.results : [];
    }
  } catch (e) {
    if (shouldIncludeSummary) {
      try {
        const res = await d1
          .prepare(
            `SELECT hour, upstream_total_tokens, requests, upstream_usage_reports, upstream_usage_missing
             FROM ${TABLE}
             WHERE hour >= ?
             ORDER BY hour`,
          )
          .bind(dailyHourlyStart)
          .all<UpstreamHourlyRow>();
        hourlyRows = Array.isArray(res?.results) ? res.results : [];
      } catch (fallbackError) {
        hourlyError = fallbackError;
      }
    } else {
      hourlyError = e;
    }
  }
  if (hourlyError) {
    return {
      daily: hasDailyTableData ? map : { available: false, error: `loadUpstreamDaily: ${asMessage(hourlyError)}` },
      summaryRows,
    };
  }

  const hourlyByDay = new Map<string, UpstreamDailyWindowRow>();
  for (const row of hourlyRows) {
    if (!row || typeof row.hour !== 'string') continue;
    const ms = Date.parse(row.hour);
    if (!Number.isFinite(ms)) continue;
    const day = isoDayUtc8(ms);
    if (day < hourlyStartDayIso || day < startDayIso) continue;
    const current = hourlyByDay.get(day) || { total: 0, requests: 0, reports: 0, missing: 0 };
    hourlyByDay.set(day, {
      total: current.total + (Number(row.upstream_total_tokens) || 0),
      requests: current.requests + (Number(row.requests) || 0),
      reports: current.reports + (Number(row.upstream_usage_reports) || 0),
      missing: current.missing + (Number(row.upstream_usage_missing) || 0),
    });
  }
  for (const [day, value] of hourlyByDay) map.set(day, value);
  return { daily: map, summaryRows };
}

export async function loadUpstreamModels(
  env: GatewayEnv,
  days: number = 7,
  now: number = Date.now(),
): Promise<{ available: true; rows: Array<{ model: string; total: number; requests: number }> } | { available: false; error: string }> {
  const result = await queryUpstreamModelRows(env, days, now);
  if (!result.available) {
    return {
      available: false,
      error: result.error === 'TOKEN_STATS_DB binding missing' ? result.error : `loadUpstreamModels: ${result.error}`,
    };
  }
  return { available: true, rows: modelUsageRows(result.rows) };
}

export async function loadDashboardModelStats(
  env: GatewayEnv,
  now: number = Date.now(),
): Promise<{
  modelUsage: { available: true; rows: Array<{ model: string; total: number; requests: number }> } | { available: false; error: string };
  hasEvidence: boolean;
  recentEvidence: Set<string>;
  historicalEvidence: Set<string>;
  ttft: Map<string, TtftEntry>;
  responseLatency: Map<string, TtftEntry>;
}> {
  await flushBeforeRead();
  const result = await queryUpstreamModelRows(env, 7, now, true);
  if (!result.available) {
    return {
      modelUsage: {
        available: false,
        error: result.error === 'TOKEN_STATS_DB binding missing' ? result.error : `loadUpstreamModels: ${result.error}`,
      },
      hasEvidence: false,
      recentEvidence: new Set<string>(),
      historicalEvidence: new Set<string>(),
      ttft: new Map(),
      responseLatency: new Map(),
    };
  }

  const recentEvidence = new Set<string>();
  const historicalEvidence = new Set<string>();
  for (const row of result.rows) {
    const model = normalizeModelKey(row.model);
    if (!model) continue;
    if ((Number(row.recent_requests) || 0) > 0) recentEvidence.add(model);
    if ((Number(row.historical_requests) || 0) > 0) historicalEvidence.add(model);
  }
  return {
    modelUsage: { available: true, rows: modelUsageRows(result.rows) },
    hasEvidence: true,
    recentEvidence,
    historicalEvidence,
    ttft: buildTtftPercentiles(result.rows),
    responseLatency: buildResponseLatencyPercentiles(
      result.rows.map((row) => ({
        model: row.model,
        total_response: row.total_response,
        b0: row.response_b0,
        b1: row.response_b1,
        b2: row.response_b2,
        b3: row.response_b3,
        b4: row.response_b4,
        b5: row.response_b5,
        b6: row.response_b6,
      })),
    ),
  };
}

type ReconciledModelRow = UpstreamModelRow & { window_marker?: NumericCell; gap_hour?: string | null };

/**
 * The normal seven-day query remains authoritative when it reconciles.
 * Only for an incomplete window, find the most recent mismatched hour and
 * rank the contiguous reconciled suffix in one consistent D1 read.
 */
export async function loadReconciledDashboardModelUsage(
  env: GatewayEnv,
  now: number = Date.now(),
): Promise<{ rows: Array<{ model: string; total: number; requests: number }>; windowStart: number } | null> {
  const d1 = tokenStatsD1(env);
  if (!d1) return null;
  const start = normalizeHour(now - 7 * DAY_MS);
  const end = normalizeHour(now);
  try {
    const result = await d1
      .prepare(
        `WITH model_hours AS (
        SELECT hour, LOWER(TRIM(model)) AS model,
               SUM(upstream_total_tokens) AS total, SUM(upstream_attempts) AS attempts
        FROM ${TABLE_MODEL}
        WHERE hour >= ? AND hour <= ? AND TRIM(model) <> ''
        GROUP BY hour, LOWER(TRIM(model))
      ), balances AS (
        SELECT hour, upstream_total_tokens AS total, upstream_attempts AS attempts
        FROM ${TABLE} WHERE hour >= ? AND hour <= ?
        UNION ALL
        SELECT hour, -total, -attempts FROM model_hours
      ), last_gap AS (
        SELECT MAX(hour) AS gap_hour FROM (
          SELECT hour FROM balances GROUP BY hour
          HAVING SUM(total) <> 0 OR SUM(attempts) <> 0
        )
      )
      SELECT model, SUM(total) AS total, SUM(attempts) AS attempts, 0 AS window_marker, NULL AS gap_hour
      FROM model_hours CROSS JOIN last_gap
      WHERE last_gap.gap_hour IS NULL OR model_hours.hour > last_gap.gap_hour
      GROUP BY model
      UNION ALL
      SELECT NULL, 0, 0, 1, gap_hour FROM last_gap`,
      )
      .bind(start, end, start, end)
      .all<ReconciledModelRow>();
    const rows = Array.isArray(result?.results) ? result.results : [];
    const markers = rows.filter((row) => row.window_marker === 1);
    if (markers.length !== 1) return null;
    const gap = markers[0]?.gap_hour;
    const windowStart = gap == null ? Date.parse(start) : Date.parse(gap) + HOUR_MS;
    // A mismatch in the current hour leaves no independently complete suffix.
    if (!Number.isFinite(windowStart) || windowStart < Date.parse(start) || windowStart > now) return null;
    return { rows: modelUsageRows(rows.filter((row) => row.window_marker === 0)), windowStart };
  } catch {
    // Never substitute sampled or partially reconciled rows on read failure.
    return null;
  }
}

async function queryUpstreamModelRows(
  env: GatewayEnv,
  days: number,
  now: number,
  shouldIncludeEvidence: boolean = false,
): Promise<UpstreamModelRowsResult> {
  const d1 = tokenStatsD1(env);
  if (!d1) return { available: false, error: 'TOKEN_STATS_DB binding missing' };
  const usageStart = normalizeHour(now - days * DAY_MS);
  const recentStart = normalizeHour(now - MODEL_STATUS_RECENT_WINDOW_MS);
  const historicalStart = normalizeHour(now - MODEL_STATUS_HISTORICAL_WINDOW_MS);
  const scanStart = shouldIncludeEvidence ? ([usageStart, recentStart, historicalStart].sort()[0] ?? usageStart) : usageStart;
  const usageTotal =
    usageStart === scanStart
      ? 'COALESCE(SUM(upstream_total_tokens), 0) AS total'
      : 'COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_total_tokens ELSE 0 END), 0) AS total';
  const usageAttempts =
    usageStart === scanStart
      ? 'COALESCE(SUM(upstream_attempts), 0) AS attempts'
      : 'COALESCE(SUM(CASE WHEN hour >= ? THEN upstream_attempts ELSE 0 END), 0) AS attempts';
  const evidenceColumns = shouldIncludeEvidence
    ? `,
              MAX(CASE WHEN hour >= dashboard_window.recent_start AND requests > 0 THEN 1 ELSE 0 END) AS recent_requests,
              MAX(CASE WHEN hour >= dashboard_window.historical_start AND requests > 0 THEN 1 ELSE 0 END) AS historical_requests,
              COALESCE(SUM(CASE WHEN hour >= dashboard_window.recent_start THEN successful_ttft_count ELSE 0 END), 0) AS total_ttft,
              COALESCE(SUM(CASE WHEN hour >= dashboard_window.recent_start THEN ttft_b0 ELSE 0 END), 0) AS b0,
              COALESCE(SUM(CASE WHEN hour >= dashboard_window.recent_start THEN ttft_b1 ELSE 0 END), 0) AS b1,
              COALESCE(SUM(CASE WHEN hour >= dashboard_window.recent_start THEN ttft_b2 ELSE 0 END), 0) AS b2,
              COALESCE(SUM(CASE WHEN hour >= dashboard_window.recent_start THEN ttft_b3 ELSE 0 END), 0) AS b3,
              COALESCE(SUM(CASE WHEN hour >= dashboard_window.recent_start THEN ttft_b4 ELSE 0 END), 0) AS b4,
              COALESCE(SUM(CASE WHEN hour >= dashboard_window.recent_start THEN ttft_b5 ELSE 0 END), 0) AS b5,
              COALESCE(SUM(CASE WHEN hour >= dashboard_window.recent_start THEN ttft_b6 ELSE 0 END), 0) AS b6,
              COALESCE(SUM(CASE WHEN hour >= dashboard_window.recent_start THEN successful_response_count ELSE 0 END), 0) AS total_response,
              COALESCE(SUM(CASE WHEN hour >= dashboard_window.recent_start THEN response_b0 ELSE 0 END), 0) AS response_b0,
              COALESCE(SUM(CASE WHEN hour >= dashboard_window.recent_start THEN response_b1 ELSE 0 END), 0) AS response_b1,
              COALESCE(SUM(CASE WHEN hour >= dashboard_window.recent_start THEN response_b2 ELSE 0 END), 0) AS response_b2,
              COALESCE(SUM(CASE WHEN hour >= dashboard_window.recent_start THEN response_b3 ELSE 0 END), 0) AS response_b3,
              COALESCE(SUM(CASE WHEN hour >= dashboard_window.recent_start THEN response_b4 ELSE 0 END), 0) AS response_b4,
              COALESCE(SUM(CASE WHEN hour >= dashboard_window.recent_start THEN response_b5 ELSE 0 END), 0) AS response_b5,
              COALESCE(SUM(CASE WHEN hour >= dashboard_window.recent_start THEN response_b6 ELSE 0 END), 0) AS response_b6`
    : '';
  const values: string[] = [];
  if (shouldIncludeEvidence) values.push(recentStart, historicalStart);
  if (usageStart !== scanStart) values.push(usageStart, usageStart);
  values.push(scanStart);
  try {
    const res = await d1
      .prepare(
        `${shouldIncludeEvidence ? 'WITH dashboard_window AS (SELECT ? AS recent_start, ? AS historical_start)\n' : ''}SELECT LOWER(TRIM(model)) AS model,
              ${usageTotal},
              ${usageAttempts}${evidenceColumns}
       FROM ${TABLE_MODEL}${shouldIncludeEvidence ? ' CROSS JOIN dashboard_window' : ''}
       WHERE hour >= ?
       GROUP BY LOWER(TRIM(model))
       ORDER BY total DESC`,
      )
      .bind(...values)
      .all<UpstreamModelRow>();
    const rows = Array.isArray(res?.results) ? res.results : [];
    return { available: true, rows };
  } catch (e) {
    return { available: false, error: asMessage(e) };
  }
}

function modelUsageRows(rows: ReadonlyArray<UpstreamModelRow>): Array<{ model: string; total: number; requests: number }> {
  return rows
    .map((row) => ({ model: normalizeModelKey(row?.model), total: Number(row?.total) || 0, requests: Number(row?.attempts) || 0 }))
    .filter((row) => row.model.length > 0 && (row.total > 0 || row.requests > 0));
}
