#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { __resetUsageBufferForTests, bufferPersist, flushBeforeRead, flushUsageBuffer, snapshotUsageBuffer } from '../packages/usage-store/buffer.ts';
import { fmtModelTtft, renderModels } from '../src/dashboard/model-status-view.ts';
import { dashboardResponse } from '../src/dashboard/pages.ts';
import { contrastRatio, createDashboardPalette, DASHBOARD_CONTRAST, DASHBOARD_NEUTRALS, relativeLuminance } from '../src/dashboard/palette.ts';
import { renderReadmeStatusSvg } from '../src/dashboard/readme-status.ts';
import { BRAND_COLOR, BRAND_FAVICON_DATA_URL, BRAND_LOGO_DATA_URL, DASHBOARD_PALETTE, THEME_CSS } from '../src/dashboard/theme.ts';
import { __resetDashboardCacheForTests, getCachedDashboardStats, usageSection } from '../src/dashboard/usage-view.ts';
import { metricsResponse } from '../src/observability/diagnostic-endpoints.ts';
import { normalizeHour } from '../src/observability/token-usage-store/keys.ts';
import { buildResponseLatencyPercentiles, buildTtftPercentiles } from '../src/observability/token-usage-store/queries.ts';
import { loadDashboardModelStats, loadUpstreamDashboardStats, loadUpstreamSummary } from '../src/observability/token-usage-store/upstream-queries.ts';

const now = Date.UTC(2026, 10, 12, 1, 0);
const ttftPercentiles = buildTtftPercentiles([
  {
    model: 'TTFT-P99-Ready',
    total_ttft: 1_000,
    b0: 989,
    b1: 11,
    b2: 0,
    b3: 0,
    b4: 0,
    b5: 0,
    b6: 0,
  },
]);
assert.equal(ttftPercentiles.get('ttft-p99-ready')?.p99, 500);
assert.equal(ttftPercentiles.get('ttft-p99-ready')?.p99Insufficient, false);
assert.equal(fmtModelTtft(ttftPercentiles.get('ttft-p99-ready')).p99, '≤500ms');
const responsePercentiles = buildResponseLatencyPercentiles([
  { model: 'Code-Ultra', total_response: 20, b0: 0, b1: 0, b2: 0, b3: 20, b4: 0, b5: 0, b6: 0 },
  { model: 'P99-Ready', total_response: 1_000, b0: 989, b1: 11, b2: 0, b3: 0, b4: 0, b5: 0, b6: 0 },
  { model: 'P99-Long-Tail', total_response: 1_000, b0: 989, b1: 0, b2: 0, b3: 0, b4: 0, b5: 0, b6: 11 },
  { model: 'P99-Insufficient', total_response: 130, b0: 0, b1: 0, b2: 0, b3: 0, b4: 0, b5: 0, b6: 130 },
  { model: 'Stream-Only', total_response: 0, b0: 0, b1: 0, b2: 0, b3: 0, b4: 0, b5: 0, b6: 0 },
]);
assert.equal(responsePercentiles.get('code-ultra')?.p50, 2_000);
assert.equal(responsePercentiles.get('p99-ready')?.p99, 500);
assert.equal(responsePercentiles.get('p99-ready')?.p99Insufficient, false);
assert.equal(fmtModelTtft(responsePercentiles.get('p99-ready')).p99, '≤500ms');
assert.equal(responsePercentiles.get('p99-long-tail')?.p99, Number.POSITIVE_INFINITY);
assert.equal(fmtModelTtft(responsePercentiles.get('p99-long-tail')).p99, '≥10s');
assert.equal(responsePercentiles.get('p99-insufficient')?.p99, null);
assert.equal(responsePercentiles.get('p99-insufficient')?.p99Insufficient, true);
assert.equal(responsePercentiles.get('stream-only')?.sampleCount, 0, 'stream-only models have no nonstream completion samples');
const renderedP99Status = renderModels(
  {
    models: [
      { id: 'p99-ready', status: 'available' },
      { id: 'p99-long-tail', status: 'available' },
    ],
  },
  responsePercentiles,
  responsePercentiles,
).html;
assert.match(renderedP99Status, /≤100ms/);
assert.doesNotMatch(renderedP99Status, /P99/);
assert.match(renderedP99Status, /首字延迟 TTFT（近 24 小时）/);
assert.match(
  renderModels({ models: [{ id: 'slow', status: 'available' }] }, new Map([['slow', { p95: Infinity, sampleCount: 20 }]])).html,
  /TTFT 偏高/,
);
const missingCompletionStatus = renderModels(
  {
    models: [
      { id: 'p99-ready', status: 'available' },
      { id: 'code-missing', status: 'no_record' },
    ],
  },
  responsePercentiles,
  null,
).html;
assert.equal((missingCompletionStatus.match(/class="model-row"/g) || []).length, 2);
assert.equal((missingCompletionStatus.match(/class="status-panel"/g) || []).length, 1);
assert.match(missingCompletionStatus, /首字延迟 TTFT（近 24 小时）/);
assert.match(missingCompletionStatus, /class="mr-samples">1000<\/td>/);
assert.match(missingCompletionStatus, /data-idle="1" hidden/);
assert.doesNotMatch(missingCompletionStatus, /P99/);
const dashboardRules = THEME_CSS.slice(THEME_CSS.indexOf('*{'));
assert.doesNotMatch(dashboardRules, /#[\da-f]{3,8}\b|(?:rgb|hsl)a?\(/i);
assert.match(BRAND_COLOR, /^#[0-9a-f]{6}$/i, 'single sRGB brand input');
assert.deepEqual(DASHBOARD_PALETTE, createDashboardPalette(BRAND_COLOR));
for (const [url, size, filename] of [
  [BRAND_LOGO_DATA_URL, 256, 'ai-gateway-logo-256x256.png'],
  [BRAND_FAVICON_DATA_URL, 48, 'ai-gateway-logo-48x48.png'],
] as const) {
  assert.match(url, /^data:image\/png;base64,/);
  const embedded = Buffer.from(url.split(',')[1], 'base64');
  const asset = readFileSync(new URL(`../resources/brand/${filename}`, import.meta.url));
  assert.deepEqual(embedded, asset, 'embedded brand asset must match the official repository PNG');
  assert.equal(embedded.readUInt32BE(16), size);
  assert.equal(embedded.readUInt32BE(20), size);
}
assert.match(THEME_CSS, /\.brand-logo\{[^}]*width:36px;height:36px/);
assert.match(THEME_CSS, /--paper:#F4F6FB;/);
assert.match(THEME_CSS, /--paper:#0F1420;/);
assert.match(THEME_CSS, /\.cell\[data-future="1"\]\{background:var\(--future\);border:0\}/);
assert.doesNotMatch(THEME_CSS, /dashed/);
assert.match(THEME_CSS, /\.tab:focus-visible\{outline-offset:-2px\}/, 'focus outline stays inside the scrollable tab bar');
const referencePalette = createDashboardPalette('#005A9C');
const alternatePalette = createDashboardPalette('#286F78');
for (const mode of ['light', 'dark'] as const) {
  const neutrals = DASHBOARD_NEUTRALS[mode];
  const basePalette = DASHBOARD_PALETTE[mode];
  for (const [token, field] of [
    ['brand', 'brand'],
    ['brand-hover', 'brandHover'],
    ['brand-soft', 'brandSoft'],
    ['data-1', 'data1'],
    ['data-2', 'data2'],
    ['data-3', 'data3'],
    ['data-4', 'data4'],
    ['composition-input', 'compositionInput'],
    ['composition-output', 'compositionOutput'],
    ['heat-1', 'heat1'],
    ['heat-2', 'heat2'],
    ['heat-3', 'heat3'],
    ['heat-4', 'heat4'],
    ['ok', 'ok'],
    ['ok-soft', 'okSoft'],
    ['amber', 'amber'],
    ['amber-soft', 'amberSoft'],
    ['red', 'red'],
    ['red-soft', 'redSoft'],
    ['control-border', 'controlBorder'],
  ] as const) {
    const cssBlock = mode === 'light' ? THEME_CSS.split(':root[data-theme')[0] : THEME_CSS.split(':root[data-theme')[1].split('*{')[0];
    assert.ok(cssBlock.includes(`--${token}:${basePalette[field]};`), `${mode} ${token} is generated by the palette`);
    assert.notEqual(alternatePalette[mode][field], referencePalette[mode][field], `${mode} ${token} follows brand changes`);
  }
  assert.notEqual(neutrals.future, neutrals.heat0, 'future is distinct from zero usage');
  assert.ok(contrastRatio(neutrals.heat0, neutrals.surface) >= 3, 'zero cells visibly contrast with the calendar card');
  assert.ok(contrastRatio(neutrals.future, neutrals.surface) >= 3, 'future cells visibly contrast with the calendar card');
  assert.ok(contrastRatio(neutrals.heat0, neutrals.future) >= 1.2, 'zero and future have different luminance');
  assert.ok(THEME_CSS.includes(`--heat-0:${neutrals.heat0};`));
  assert.match(THEME_CSS, /\.heat-swatch\[data-future="1"\]\{background:var\(--future\)\}/);
  assert.match(
    THEME_CSS,
    /\.github,\.theme-toggle,\.filter-tabs button,\.idle-toggle,\.copy,\.model-select select\{border:1px solid var\(--control-border\)/,
  );
  for (const color of [
    BRAND_COLOR,
    '#005A9C',
    '#286F78',
    '#2458CC',
    '#A04734',
    '#D9B400',
    '#15171B',
    '#FFFFFF',
    '#000000',
    '#00FF00',
    '#FF0000',
    '#0000FF',
  ]) {
    const palette = createDashboardPalette(color)[mode];
    const surfaces = [neutrals.paper, neutrals.surface, neutrals.surfaceSoft, palette.brandSoft];
    for (const chartColor of [palette.data1, palette.data2, palette.data3, palette.data4, palette.compositionInput, palette.compositionOutput]) {
      for (const surface of [neutrals.surface, neutrals.surfaceSoft]) {
        assert.ok(contrastRatio(chartColor, surface) >= DASHBOARD_CONTRAST.nonText, `${color} ${mode} ${chartColor} on ${surface}: chart contrast`);
      }
    }
    if (mode === 'light') {
      assert.ok(
        contrastRatio(palette.compositionInput, palette.compositionOutput) >= 1.25,
        'light composition neighbors differ in luminance as well as hue',
      );
    }
    for (const foreground of [palette.brand, palette.brandHover, palette.ok, palette.amber, palette.red]) {
      for (const surface of surfaces)
        assert.ok(
          contrastRatio(foreground, surface) >= DASHBOARD_CONTRAST.normalText,
          `${color} ${mode} ${foreground} on ${surface}: WCAG AAA normal text contrast`,
        );
    }
    for (const foreground of [neutrals.ink, neutrals.ink2, neutrals.ink3]) {
      for (const surface of [neutrals.paper, neutrals.surface, neutrals.surfaceSoft])
        assert.ok(
          contrastRatio(foreground, surface) >= DASHBOARD_CONTRAST.normalText,
          `${mode} ${foreground} on ${surface}: WCAG AAA neutral text contrast`,
        );
    }
    assert.ok(
      contrastRatio(neutrals.ink, mode === 'light' ? palette.brandSoft : DASHBOARD_NEUTRALS.dark.code) >= DASHBOARD_CONTRAST.normalText,
      'code text contrast',
    );
    for (const [foreground, surface] of [
      [palette.ok, palette.okSoft],
      [palette.amber, palette.amberSoft],
      [palette.red, palette.redSoft],
    ]) {
      assert.ok(contrastRatio(foreground, surface) >= DASHBOARD_CONTRAST.normalText, 'semantic badge text contrast');
    }
    for (const surface of surfaces) {
      assert.ok(contrastRatio(palette.controlBorder, surface) >= DASHBOARD_CONTRAST.nonText, 'control boundary contrast');
      assert.ok(contrastRatio(palette.brand, surface) >= DASHBOARD_CONTRAST.nonText, 'focus indicator contrast');
    }
    const heatColors = [neutrals.heat0, palette.heat1, palette.heat2, palette.heat3, palette.heat4];
    for (const cell of heatColors) {
      assert.ok(contrastRatio(cell, neutrals.surface) >= DASHBOARD_CONTRAST.nonText, 'calendar cells contrast against the card');
    }
    const heat = heatColors.map(relativeLuminance);
    assert.ok(
      heat.slice(1).every((level, i) => (mode === 'light' ? level < heat[i] : level > heat[i])),
      'ordered heatmap luminance',
    );
  }
}
const themedPage = await dashboardResponse(new Request('https://gateway.example/'), {});
assert.equal(themedPage.status, 200);
const themedHtml = await themedPage.text();
assert.match(themedHtml, /<html lang="zh-CN" data-theme="dark">/);
assert.match(themedHtml, /class="theme-toggle"[^>]+aria-pressed="true">☀ 浅色/);
const init = themedHtml.match(/<script nonce="[^"]+">([^<]+)<\/script>/)?.[1];
assert.ok(init);
for (const saved of ['light', 'dark', null, 'invalid', 'storage unavailable']) {
  const dataset = { theme: 'dark' };
  runInNewContext(init, {
    document: { documentElement: { dataset } },
    localStorage: {
      getItem(key: string) {
        assert.equal(key, 'aig-theme');
        if (saved === 'storage unavailable') throw new Error('Storage disabled');
        return saved;
      },
    },
  });
  assert.equal(dataset.theme, saved === 'light' ? 'light' : 'dark');
}
assert.ok(THEME_CSS.includes(`--card-border:${DASHBOARD_NEUTRALS.light.cardBorder};`), 'light card border comes from neutral tokens');
assert.ok(THEME_CSS.includes(`--card-border:${DASHBOARD_NEUTRALS.dark.cardBorder};`), 'dark card border comes from neutral tokens');
assert.ok(THEME_CSS.includes(`--shadow:${DASHBOARD_NEUTRALS.light.shadow};`), 'light shadow comes from neutral tokens');
assert.ok(THEME_CSS.includes(`--shadow:${DASHBOARD_NEUTRALS.dark.shadow};`), 'dark shadow comes from neutral tokens');
assert.ok(THEME_CSS.includes(`--code:${DASHBOARD_NEUTRALS.dark.code};`), 'dark code background comes from neutral tokens');

const readmeSvg = renderReadmeStatusSvg({
  today: 1_200,
  h24: 34_000,
  d7: 120_000,
  cumulative: 5_600_000,
  input: 4_000_000,
  output: 1_600_000,
  cacheHitRatio: 0.35,
  observedAt: '2026-11-12T00:30:00.000Z',
  available: true,
});
assert.ok(readmeSvg.includes(`fill="${DASHBOARD_PALETTE.light.brand}"`), 'status card bar uses the brand token');
assert.ok(readmeSvg.includes(`fill="${DASHBOARD_NEUTRALS.light.paper}"`), 'status card surface uses the neutral paper token');
assert.ok(readmeSvg.includes(`fill="${DASHBOARD_PALETTE.light.compositionInput}"`), 'input dot follows the composition token');
assert.ok(readmeSvg.includes(`fill="${DASHBOARD_PALETTE.light.compositionOutput}"`), 'output dot follows the composition token');
assert.ok(readmeSvg.includes(`fill:${DASHBOARD_NEUTRALS.light.ink}`), 'status card text uses the ink token');
for (const legacy of ['#0f5d53', '#7cb4a5', '#f8f7f3', '#e7e9e5', '#17211f', '#8b928f', '#7a817f']) {
  assert.equal(readmeSvg.includes(legacy), false, `status card drops legacy palette color ${legacy}`);
}
const unavailableSvg = renderReadmeStatusSvg({
  today: 0,
  h24: 0,
  d7: 0,
  cumulative: 0,
  input: 0,
  output: 0,
  cacheHitRatio: null,
  observedAt: '',
  available: false,
});
assert.ok(unavailableSvg.includes(`fill="${DASHBOARD_NEUTRALS.light.ink3}"`), 'unavailable status stays muted on-brand');
for (const [foreground, surface] of [
  [DASHBOARD_NEUTRALS.light.ink, DASHBOARD_NEUTRALS.light.surface],
  [DASHBOARD_NEUTRALS.light.ink, DASHBOARD_NEUTRALS.light.paper],
  [DASHBOARD_NEUTRALS.light.ink3, DASHBOARD_NEUTRALS.light.surface],
  [DASHBOARD_NEUTRALS.light.ink3, DASHBOARD_NEUTRALS.light.paper],
  [DASHBOARD_PALETTE.light.ok, DASHBOARD_NEUTRALS.light.paper],
] as const) {
  assert.ok(
    contrastRatio(foreground, surface) >= DASHBOARD_CONTRAST.normalText,
    `status card text ${foreground} on ${surface} keeps WCAG AAA normal text contrast`,
  );
}
__resetDashboardCacheForTests();
const currentTotals = {
  upstream_effective_input_tokens: 100,
  upstream_output_tokens: 20,
  upstream_cache_read_input_tokens: 10,
  upstream_cache_observed_read_tokens: 8,
  upstream_cache_observed_input_tokens: 100,
  upstream_cache_read_reports: 1,
  upstream_total_tokens: 120,
  upstream_attempts: 3,
  upstream_usage_reports: 2,
  upstream_usage_missing: 1,
  total_tokens: 60,
  requests: 2,
  updated_at: '2026-11-12T00:00:00Z',
};
const currentHourly = {
  today_total: 7,
  today_attempts: 1,
  h24_total: 40,
  h24_attempts: 2,
  h24_input: 30,
  h24_cache_read: 5,
  h24_cache_observed_read: 4,
  h24_cache_observed_input: 30,
  h24_cache_read_reports: 1,
  h24_output: 10,
  d7_total: 110,
  d7_attempts: 3,
};
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const totalsGate = deferred();
const hourlyGate = deferred();
const readCalls = [];
const gatedD1 = {
  prepare(sql) {
    const kind = sql.includes('FROM token_usage_totals') ? 'totals' : 'hourly';
    return {
      bind() {
        return this;
      },
      first() {
        readCalls.push(kind);
        return kind === 'totals' ? totalsGate.promise : hourlyGate.promise;
      },
    };
  },
};
__resetUsageBufferForTests();
const pending = loadUpstreamSummary({ TOKEN_STATS_DB: gatedD1 }, now);
for (let i = 0; i < 4; i++) await Promise.resolve();
assert.deepEqual(readCalls, ['totals', 'hourly'], 'both independent reads must start before either D1 result arrives');
let hasResolvedBeforeTotals = false;
void pending.then(() => {
  hasResolvedBeforeTotals = true;
});
hourlyGate.resolve(currentHourly);
for (let i = 0; i < 3; i++) await Promise.resolve();
assert.equal(hasResolvedBeforeTotals, false, 'summary must wait for cumulative and hourly results');
totalsGate.resolve(currentTotals);
const summary = await pending;
assert.equal(summary?.available, true);
assert.deepEqual(summary.today, { total: 7, requests: 1 });
assert.deepEqual(summary.d7, { total: 110, requests: 3 });
assert.equal(summary.h24.input, 26);
assert.equal(summary.h24.cacheRead, 4);
assert.equal(summary.h24.cacheHitRatio, 4 / 30);
assert.equal(summary.cumulative.total, 120);
assert.equal(summary.cumulative.deliveredTotal, 60);
assert.equal(summary.cumulative.deliveredRequests, 2);
assert.equal(summary.cumulative.input, 92);
assert.equal(summary.coverage, 2 / 3);

const dashboardReads = [];
const dashboardHours = [
  {
    hour: normalizeHour(now),
    upstream_total_tokens: 7,
    upstream_attempts: 1,
    upstream_effective_input_tokens: 30,
    upstream_output_tokens: 10,
    upstream_cache_read_input_tokens: 5,
    upstream_cache_observed_read_tokens: 4,
    upstream_cache_observed_input_tokens: 30,
    upstream_cache_read_reports: 1,
    requests: 1,
    upstream_usage_reports: 1,
    upstream_usage_missing: 0,
  },
  {
    hour: normalizeHour(now - 48 * 60 * 60 * 1000),
    upstream_total_tokens: 70,
    upstream_attempts: 2,
    upstream_effective_input_tokens: 70,
    upstream_output_tokens: 12,
    upstream_cache_read_input_tokens: 8,
    upstream_cache_observed_read_tokens: 2,
    upstream_cache_observed_input_tokens: 20,
    upstream_cache_read_reports: 1,
    requests: 2,
    upstream_usage_reports: 2,
    upstream_usage_missing: 0,
  },
];
const dashboardD1 = {
  prepare(sql) {
    let values = [];
    return {
      bind(...nextValues) {
        values = nextValues;
        return this;
      },
      async first() {
        dashboardReads.push({ sql, values });
        return currentTotals;
      },
      async all() {
        dashboardReads.push({ sql, values });
        if (/FROM token_usage_daily/i.test(sql)) return { results: [{ day: '2026-11-12', upstream_total_tokens: 5, requests: 1 }] };
        if (/FROM token_usage_hourly/i.test(sql)) return { results: dashboardHours };
        throw new Error('Unexpected dashboard query.');
      },
    };
  },
};
const dashboardStats = await loadUpstreamDashboardStats({ TOKEN_STATS_DB: dashboardD1 }, '2026-11-08', now);
assert.equal(dashboardReads.length, 3, 'dashboard summary and heatmap share one hourly table read');
assert.equal(dashboardReads.filter(({ sql }) => /FROM token_usage_hourly/i.test(sql)).length, 1);
assert.deepEqual(dashboardStats.summary?.today, { total: 7, requests: 1 });
assert.deepEqual(dashboardStats.summary?.d7, { total: 77, requests: 3 });
assert.equal(dashboardStats.summary?.h24.input, 26);
assert.equal(dashboardStats.daily instanceof Map, true);
assert.equal(dashboardStats.daily.get('2026-11-12')?.total, 7, 'recent hourly rows override the materialized daily value');
// At 01:00 UTC, the previous UTC day's 20:00 row belongs to today's
// UTC+8 calendar and must also count towards the Today KPI.
dashboardHours.push({ ...dashboardHours[0], hour: normalizeHour(now - 5 * 60 * 60 * 1000), upstream_total_tokens: 19 });
const utcDashboard = await loadUpstreamDashboardStats({ TOKEN_STATS_DB: dashboardD1 }, '2026-11-08', now);
assert.deepEqual(utcDashboard.summary?.today, { total: 26, requests: 2 });
assert.equal(utcDashboard.summary?.h24.total, 26);
assert.equal(utcDashboard.daily.get('2026-11-12')?.total, 26);
dashboardHours.pop();

const historySummary = { ...utcDashboard.summary, cumulative: { ...utcDashboard.summary.cumulative, total: 900_000 } };
const activityHtml = await usageSection({}, now, {
  summary: historySummary,
  daily: new Map([
    ['2025-01-01', { total: 800_000, requests: 80 }],
    ['2026-11-12', { total: 26, requests: 2 }],
    ['2026-11-13', { total: 900_000, requests: 90 }],
  ]),
  modelUsage: { available: true, rows: [{ model: 'sampled', total: 1, requests: 1 }] },
  recentEvidence: null,
  historicalEvidence: null,
  ttft: null,
  responseLatency: null,
  observedAt: new Date(now).toISOString(),
});
const tinyComposition = await usageSection({}, now, {
  summary: {
    ...historySummary,
    cumulative: { ...historySummary.cumulative, total: 1_000_000, input: 697_000, cacheRead: 300_000, output: 3_000 },
  },
  daily: new Map(),
  modelUsage: { available: false },
  recentEvidence: null,
  historicalEvidence: null,
  ttft: null,
  responseLatency: null,
  observedAt: new Date(now).toISOString(),
});
assert.match(tinyComposition, /class="composition-output" style="width:0\.3%"/, 'narrow output segment retains the true 0.3% width');
assert.match(tinyComposition, /<small>0\.3%<\/small>/, 'exact 0.3% remains visible in the legend');
assert.match(activityHtml, /class="legend" aria-label="零用量到多用量，未来日期"/);
assert.match(activityHtml, /data-level="0"[^>]*><\/i>.*data-future="1"[^>]*><\/i> 未来/);
assert.match(
  activityHtml,
  /class="badge activity-summary" title="2 次请求 · 26 Token">2 次请求 · 26 Token<\/span>/,
  'the calendar sum excludes older and future rows',
);
assert.match(
  activityHtml,
  /stat-label">累计总量<\/div><div class="stat-value" title="900,000">90万<\/div>/,
  'lifetime uses the independent cumulative total',
);
assert.match(activityHtml, /历史模型明细尚不完整/);
assert.doesNotMatch(activityHtml, /class="model-rank-row"/);

const legacySql = [];
const legacyD1 = {
  prepare(sql) {
    const isTotals = sql.includes('FROM token_usage_totals');
    const modern = sql.includes('upstream_effective_input_tokens');
    return {
      bind() {
        return this;
      },
      async first() {
        legacySql.push({ isTotals, modern });
        if (modern) throw new Error('no such column: upstream_effective_input_tokens');
        if (isTotals) {
          return {
            upstream_input_tokens: 30,
            upstream_cache_creation_input_tokens: 3,
            upstream_cache_read_input_tokens: 7,
            upstream_total_tokens: 44,
            upstream_attempts: 2,
            upstream_usage_reports: 2,
            upstream_usage_missing: 0,
            upstream_output_tokens: 4,
          };
        }
        return {
          ...currentHourly,
          h24_input_raw: 11,
          h24_cache_creation: 2,
          h24_cache_read: 3,
        };
      },
    };
  },
};
const legacy = await loadUpstreamSummary({ TOKEN_STATS_DB: legacyD1 }, now);
assert.equal(legacy?.available, true);
assert.deepEqual(
  legacySql
    .filter((read) => read.modern)
    .map((read) => read.isTotals)
    .sort(),
  [false, true],
);
assert.equal(legacy.cumulative.input, 40);
assert.equal(legacy.h24.input, 16);
assert.equal(legacy.h24.cacheHitRatio, null);

const dashboardModelQueries = [];
const dashboardModelValues = [];
const dashboardModelD1 = {
  prepare(sql) {
    dashboardModelQueries.push(sql);
    return {
      bind(...values) {
        dashboardModelValues.push(values);
        return this;
      },
      async all() {
        return {
          results: [
            {
              model: 'code-ultra',
              total: 120,
              attempts: 3,
              recent_requests: 1,
              historical_requests: 1,
              total_ttft: 5,
              b0: 5,
              total_response: 20,
              response_b3: 20,
            },
            { model: 'legacy-model', total: 0, attempts: 0, recent_requests: 0, historical_requests: 1, total_ttft: 0 },
          ],
        };
      },
    };
  },
};
const dashboardModelStats = await loadDashboardModelStats({ TOKEN_STATS_DB: dashboardModelD1 }, now);
assert.equal(dashboardModelQueries.length, 1, 'The dashboard loads model usage and evidence with one D1 scan.');
assert.match(dashboardModelQueries[0], /SUM\(upstream_total_tokens\), 0\) AS total/);
assert.match(
  dashboardModelQueries[0],
  /MAX\(CASE WHEN hour >= dashboard_window\.recent_start AND requests > 0 THEN 1 ELSE 0 END\) AS recent_requests/,
);
assert.match(
  dashboardModelQueries[0],
  /MAX\(CASE WHEN hour >= dashboard_window\.historical_start AND requests > 0 THEN 1 ELSE 0 END\) AS historical_requests/,
);
assert.match(
  dashboardModelQueries[0],
  /SUM\(CASE WHEN hour >= dashboard_window\.recent_start THEN successful_ttft_count ELSE 0 END\), 0\) AS total_ttft/,
);
assert.match(
  dashboardModelQueries[0],
  /SUM\(CASE WHEN hour >= dashboard_window\.recent_start THEN successful_response_count ELSE 0 END\), 0\) AS total_response/,
);
assert.equal(dashboardModelValues[0].length, 3, 'The combined query binds the evidence windows and scan limit.');
assert.deepEqual(dashboardModelValues[0], [
  normalizeHour(now - 24 * 60 * 60 * 1000),
  normalizeHour(now - 7 * 24 * 60 * 60 * 1000),
  normalizeHour(now - 7 * 24 * 60 * 60 * 1000),
]);
assert.deepEqual(dashboardModelStats.modelUsage, {
  available: true,
  rows: [{ model: 'code-ultra', total: 120, requests: 3 }],
});
assert.equal(dashboardModelStats.hasEvidence, true);
assert.deepEqual([...dashboardModelStats.recentEvidence], ['code-ultra']);
assert.deepEqual([...dashboardModelStats.historicalEvidence], ['code-ultra', 'legacy-model']);
assert.equal(dashboardModelStats.ttft.get('code-ultra')?.sampleCount, 5);
assert.equal(dashboardModelStats.ttft.get('code-ultra')?.p99Insufficient, true);
assert.equal(dashboardModelStats.ttft.get('legacy-model')?.sampleCount, 0);
assert.equal(dashboardModelStats.responseLatency.get('code-ultra')?.p50, 2_000);
assert.equal(dashboardModelStats.responseLatency.get('code-ultra')?.sampleCount, 20);
assert.equal(dashboardModelStats.responseLatency.get('code-ultra')?.p99Insufficient, true);
const renderedModelStatus = renderModels(
  { models: [{ id: 'code-ultra', status: 'available' }] },
  dashboardModelStats.ttft,
  dashboardModelStats.responseLatency,
).html;
assert.match(renderedModelStatus, /首字延迟 TTFT（近 24 小时）/);
assert.match(renderedModelStatus, /首字延迟 TTFT（近 24 小时）/);
assert.match(renderedModelStatus, /P95 \(TTFT\)/);
assert.doesNotMatch(renderedModelStatus, /P99/);
assert.match(renderedModelStatus, /TTFT P95 样本不足（需 ≥20）/);
assert.match(renderedModelStatus, /class="mr-samples">5<\/td>/);

const fallbackEvidenceQueries = [];
const dashboardFallbackD1 = {
  prepare(sql) {
    let startHour = '';
    if (sql.includes('requests > 0')) fallbackEvidenceQueries.push(sql);
    return {
      bind(...values) {
        startHour = values[0] ?? '';
        return this;
      },
      async all() {
        if (sql.includes('upstream_total_tokens')) throw new Error('The upstream model columns are unavailable.');
        if (!sql.includes('requests > 0')) return { results: [] };
        const isRecentWindow = startHour === normalizeHour(now - 24 * 60 * 60 * 1000);
        return { results: [{ model: isRecentWindow ? 'recent-model' : 'historical-model' }] };
      },
      async first() {
        return {};
      },
    };
  },
};
__resetDashboardCacheForTests();
const dashboardFallbackStats = await getCachedDashboardStats({ TOKEN_STATS_DB: dashboardFallbackD1 }, now);
assert.equal(dashboardFallbackStats.modelUsage?.available, false);
assert.equal(fallbackEvidenceQueries.length, 3, 'Legacy schemas load each model evidence window separately when combined queries fail.');
assert.deepEqual([...(dashboardFallbackStats.recentEvidence ?? [])], ['recent-model']);
assert.deepEqual([...(dashboardFallbackStats.historicalEvidence ?? [])], ['historical-model']);
__resetDashboardCacheForTests();

const brokenD1 = {
  prepare(sql) {
    return {
      bind() {
        return this;
      },
      async first() {
        if (!sql.includes('FROM token_usage_totals')) throw new Error('hourly unavailable');
        return currentTotals;
      },
    };
  },
};
const broken = await loadUpstreamSummary({ TOKEN_STATS_DB: brokenD1 }, now);
assert.equal(broken?.available, false);
assert.match(broken.error, /loadUpstreamSummary: hourly unavailable/);
__resetUsageBufferForTests();
let writeCalls = 0;
let shouldFailNextBatch = false;
const writeBindings = [];
const writeD1 = {
  prepare(sql) {
    return {
      sql,
      values: [],
      bind(...values) {
        this.values = values;
        return this;
      },
    };
  },
  async batch(statements) {
    writeCalls++;
    writeBindings.push(...statements.map((statement) => ({ sql: statement.sql, values: statement.values })));
    if (shouldFailNextBatch) {
      shouldFailNextBatch = false;
      throw new Error('temporary D1 outage');
    }
    return statements.map(() => ({ meta: { rows_written: 1 } }));
  },
};
const usagePayload = {
  input: 1,
  output: 2,
  cacheCreation: 0,
  cacheRead: 0,
  effectiveInput: 1,
  observedCacheRead: 0,
  observedCacheInput: 0,
  cacheReadReports: 0,
  total: 3,
  requests: 1,
  reports: 1,
  missing: 0,
};
const usageEvent = { now, model: 'Code-Ultra', usage: usagePayload, ttftMs: 250, responseMs: 1_500, exactGlobal: true, includeModel: true };
await bufferPersist({ TOKEN_STATS_DB: writeD1 }, 'delivered', usageEvent);
const committed = snapshotUsageBuffer();
assert.equal(committed.batchAttempts, 1);
assert.equal(committed.batchSuccesses, 1);
assert.equal(committed.batchFailures, 0);
assert.ok(committed.reportedRowsWritten > 0);
assert.equal(committed.statementsWithoutRowMetadata, 0);
assert.equal(committed.pendingEvents, 0);
const bufferedBindingOffset = writeBindings.length;
await bufferPersist({ TOKEN_STATS_DB: writeD1 }, 'delivered', usageEvent);
await bufferPersist({ TOKEN_STATS_DB: writeD1 }, 'delivered', usageEvent);
assert.equal(snapshotUsageBuffer().pendingEvents, 2);
assert.ok(snapshotUsageBuffer(Date.now() + 5_000).oldestPendingAgeSeconds >= 5, 'pending event age advances without D1 I/O');
assert.equal(writeCalls, 1, 'buffered events must not trigger an extra D1 write');
const beforeMetrics = await metricsResponse(new Request('https://gateway.example/metrics'), {}, 'usage-d1-test').text();
assert.match(beforeMetrics, /gateway_usage_d1_buffer_pending_events\{\} 2/);
assert.match(beforeMetrics, /gateway_usage_d1_buffer_oldest_pending_age_seconds\{\} \d+/);
assert.equal(writeCalls, 1, 'metrics must never query or flush D1');
const originalInputTokens = usagePayload.input;
usagePayload.input = 987654321;
shouldFailNextBatch = true;
await assert.rejects(flushUsageBuffer(), /temporary D1 outage/);
assert.equal(snapshotUsageBuffer().batchFailures, 1);
assert.equal(snapshotUsageBuffer().pendingEvents, 2, 'a failed batch must requeue its usage increments');
assert.ok(snapshotUsageBuffer(Date.now() + 5_000).oldestPendingAgeSeconds >= 5, 'failed batch retains the oldest event age');
await flushUsageBuffer();
usagePayload.input = originalInputTokens;
assert.equal(snapshotUsageBuffer().batchAttempts, 3);
assert.equal(snapshotUsageBuffer().batchSuccesses, 2);
assert.equal(snapshotUsageBuffer().pendingEvents, 0);
assert.equal(writeCalls, 3);
const modelUsageBindings = writeBindings.slice(bufferedBindingOffset).filter((statement) => statement.sql.includes('token_usage_model_hourly'));
assert.equal(modelUsageBindings.length, 2);
for (const statement of modelUsageBindings) {
  assert.deepEqual(statement.values.slice(2, 10), [2, 4, 0, 0, 6, 2, 2, 0]);
  assert.deepEqual(statement.values.slice(10, 18), [2, 0, 2, 0, 0, 0, 0, 0], 'TTFT counts must merge across events');
  assert.deepEqual(statement.values.slice(18, 30), [2, 4, 0, 0, 6, 2, 2, 0, 2, 0, 0, 0]);
  assert.deepEqual(statement.values.slice(30), [2, 0, 0, 0, 2, 0, 0, 0], 'response histogram is appended after the stable upstream bindings');
}
assert.ok(
  modelUsageBindings.every((statement) => !statement.values.includes(987654321)),
  'aggregated usage must stay isolated from later caller mutation across retries',
);
const finalMetrics = await metricsResponse(new Request('https://gateway.example/metrics'), {}, 'usage-d1-test').text();
assert.match(finalMetrics, /gateway_usage_d1_batches_failed_total\{\} 1/);
assert.match(finalMetrics, /gateway_usage_d1_buffer_pending_events\{\} 0/);
assert.match(finalMetrics, /gateway_usage_d1_buffer_oldest_pending_age_seconds\{\} 0/);
__resetUsageBufferForTests();
assert.equal(snapshotUsageBuffer().batchAttempts, 0, 'isolate test reset must clear D1 counters');

const noTtftBindingOffset = writeBindings.length;
await bufferPersist({ TOKEN_STATS_DB: writeD1 }, 'delivered', { ...usageEvent, ttftMs: null });
const noTtftModelBinding = writeBindings.slice(noTtftBindingOffset).find((statement) => statement.sql.includes('token_usage_model_hourly'));
assert.ok(noTtftModelBinding);
assert.deepEqual(noTtftModelBinding.values.slice(10, 18), Array(8).fill(0), 'events without TTFT keep zero counters');
assert.deepEqual(noTtftModelBinding.values.slice(30), [1, 0, 0, 0, 1, 0, 0, 0], 'nonstream completion duration is recorded separately from TTFT');
__resetUsageBufferForTests();

const noMetaD1 = {
  ...writeD1,
  async batch(statements) {
    return statements.map(() => ({ success: true }));
  },
};
await bufferPersist({ TOKEN_STATS_DB: noMetaD1 }, 'delivered', usageEvent);
assert.equal(snapshotUsageBuffer().reportedRowsWritten, 0);
assert.ok(snapshotUsageBuffer().statementsWithoutRowMetadata > 0);
__resetUsageBufferForTests();

let shouldReportD1Failure = true;
const failedDb = {
  ...writeD1,
  async batch(statements) {
    return statements.map((_, index) => ({
      success: !shouldReportD1Failure || index !== 0,
      meta: { rows_written: 1 },
    }));
  },
};
await assert.rejects(bufferPersist({ TOKEN_STATS_DB: failedDb }, 'delivered', usageEvent), /D1 batch returned an unsuccessful statement/);
assert.equal(snapshotUsageBuffer().batchAttempts, 1);
assert.equal(snapshotUsageBuffer().batchSuccesses, 0);
assert.equal(snapshotUsageBuffer().batchFailures, 1);
assert.equal(snapshotUsageBuffer().reportedRowsWritten, 0, 'failed results must not inflate observed D1 writes');
assert.equal(snapshotUsageBuffer().committedStatements, 0, 'failed results must not inflate committed SQL counts');
assert.equal(snapshotUsageBuffer().pendingEvents, 1, 'the full rejected batch must be restored');
shouldReportD1Failure = false;
await flushUsageBuffer();
assert.equal(snapshotUsageBuffer().batchAttempts, 2);
assert.equal(snapshotUsageBuffer().batchSuccesses, 1);
assert.equal(snapshotUsageBuffer().pendingEvents, 0);
assert.ok(snapshotUsageBuffer().reportedRowsWritten > 0);
__resetUsageBufferForTests();

let isPreparationUnavailable = false;
const preparationD1 = {
  ...writeD1,
  prepare() {
    if (isPreparationUnavailable) throw new Error('D1 preparation unavailable');
    return writeD1.prepare();
  },
};
await bufferPersist({ TOKEN_STATS_DB: preparationD1 }, 'delivered', usageEvent);
await bufferPersist({ TOKEN_STATS_DB: preparationD1 }, 'delivered', usageEvent);
isPreparationUnavailable = true;
await assert.rejects(flushUsageBuffer(), /D1 preparation unavailable/);
assert.equal(snapshotUsageBuffer().pendingEvents, 1);
isPreparationUnavailable = false;
await flushUsageBuffer();
assert.equal(snapshotUsageBuffer().pendingEvents, 0);
__resetUsageBufferForTests();

let enterD1;
let releaseD1;
const enteredD1 = new Promise((resolve) => {
  enterD1 = resolve;
});
const heldD1 = new Promise((resolve) => {
  releaseD1 = resolve;
});
const slowD1 = {
  ...writeD1,
  async batch(statements) {
    enterD1();
    await heldD1;
    return statements.map(() => ({ success: true, meta: { rows_written: 1 } }));
  },
};
const heldWrite = bufferPersist({ TOKEN_STATS_DB: slowD1 }, 'delivered', usageEvent);
await enteredD1;
assert.equal(snapshotUsageBuffer().pendingEvents, 1, 'in-flight batch still counts as uncommitted');
assert.ok(snapshotUsageBuffer(Date.now() + 5_000).oldestPendingAgeSeconds >= 5, 'in-flight batch retains its age');
releaseD1();
await heldWrite;
assert.equal(snapshotUsageBuffer().oldestPendingAgeSeconds, 0, 'completed writes clear backlog age');
__resetUsageBufferForTests();

let unavailableWrites = 0;
const unavailableD1 = {
  ...writeD1,
  async batch() {
    unavailableWrites++;
    throw new Error('D1 remains unavailable');
  },
};
await __resetUsageBufferForTests();
await assert.rejects(bufferPersist({ TOKEN_STATS_DB: unavailableD1 }, 'delivered', usageEvent), /D1 remains unavailable/);
for (let i = 0; i < 1_000; i++) {
  await bufferPersist({ TOKEN_STATS_DB: unavailableD1 }, 'delivered', { ...usageEvent, model: `distinct-model-${i}` });
}
const bounded = snapshotUsageBuffer();
assert.equal(bounded.pendingEvents, 1_000, 'a failed D1 must not let the in-memory queue exceed its event cap');
assert.equal(bounded.droppedEvents, 1, 'usage events rejected at the cap must be observable');
assert.ok(bounded.pendingEntries <= 2_000, 'each accepted exact-global event may retain at most two aggregate entries');
assert.equal(unavailableWrites, 1, 'bounded intake must not hammer an unavailable D1');
const boundedMetrics = await metricsResponse(new Request('https://gateway.example/metrics'), {}, 'usage-d1-test').text();
assert.match(boundedMetrics, /gateway_usage_d1_buffer_dropped_events_total\{\} 1/);
__resetUsageBufferForTests();
assert.equal(snapshotUsageBuffer().droppedEvents, 0, 'test reset clears the dropped-event counter');

__resetUsageBufferForTests();
const originalDateNow = Date.now;
let fakeNow = originalDateNow();
Date.now = () => fakeNow;
let cadenceWrites = 0;
const cadenceD1 = {
  ...writeD1,
  async batch(statements) {
    cadenceWrites++;
    return statements.map(() => ({ success: true, meta: { rows_written: 1 } }));
  },
};
try {
  await bufferPersist({ TOKEN_STATS_DB: cadenceD1 }, 'delivered', usageEvent);
  assert.equal(cadenceWrites, 1, 'the first successful usage event is persisted immediately');
  fakeNow += 60_000;
  await bufferPersist({ TOKEN_STATS_DB: cadenceD1 }, 'delivered', usageEvent);
  assert.equal(cadenceWrites, 1, 'normal usage events remain buffered before the five-minute window');
  fakeNow += 240_000;
  await flushBeforeRead();
  assert.equal(cadenceWrites, 2, 'a due aggregate read flushes the five-minute usage batch');
  assert.equal(snapshotUsageBuffer().pendingEvents, 0);
} finally {
  Date.now = originalDateNow;
  __resetUsageBufferForTests();
}

__resetUsageBufferForTests();
const originalSetTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;
const retryTimers = new Map();
let nextRetryTimerId = 0;
globalThis.setTimeout = (callback, delay) => {
  const timerId = ++nextRetryTimerId;
  retryTimers.set(timerId, { callback, delay: Number(delay) });
  return timerId;
};
globalThis.clearTimeout = (timerId) => {
  retryTimers.delete(timerId);
};
fakeNow = originalDateNow();
Date.now = () => fakeNow;
let shouldFailRetry = true;
let retryWrites = 0;
const retryD1 = {
  ...writeD1,
  async batch(statements) {
    retryWrites++;
    if (shouldFailRetry) throw new Error('temporary D1 outage');
    return statements.map(() => ({ success: true, meta: { rows_written: 1 } }));
  },
};
try {
  await assert.rejects(bufferPersist({ TOKEN_STATS_DB: retryD1 }, 'delivered', usageEvent), /temporary D1 outage/);
  const retryTimerEntry = retryTimers.entries().next().value;
  assert.ok(retryTimerEntry, 'a failed D1 batch schedules a retry');
  const [retryTimerId, retryTimer] = retryTimerEntry;
  assert.equal(retryTimer.delay, 60_000, 'a failed D1 batch keeps the 60-second retry backoff');
  retryTimers.delete(retryTimerId);
  shouldFailRetry = false;
  fakeNow += 60_000;
  retryTimer.callback();
  await flushUsageBuffer();
  assert.equal(retryWrites, 2, 'the scheduled D1 retry drains the preserved batch');
  assert.equal(snapshotUsageBuffer().pendingEvents, 0);
} finally {
  Date.now = originalDateNow;
  globalThis.setTimeout = originalSetTimeout;
  globalThis.clearTimeout = originalClearTimeout;
  __resetUsageBufferForTests();
}

console.log('Upstream D1 summary and buffered write diagnostics passed without extra D1 reads or writes.');
