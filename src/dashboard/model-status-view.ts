import { normalizeModelKey } from '../observability/token-usage-store.ts';
import type { PublicModelStatusEntry, PublicModelStatusState } from '../runtime/model-status.ts';
import { getPublicModelStatus } from '../runtime/model-status.ts';
import type { RuntimeNode } from '../types/node.ts';
import { escapeHtml } from './format.ts';

const STATE_LABEL: Record<PublicModelStatusState, string> = {
  available: '服务可用',
  fluctuating: '服务波动',
  no_recent: '无新记录',
  no_record: '暂无记录',
  down: '服务故障',
};
const STATE_STYLE: Record<PublicModelStatusState, string> = {
  available: '',
  fluctuating: ' warn',
  no_recent: ' muted',
  no_record: ' muted',
  down: ' down',
};

const STATE_TOOLTIP: Record<PublicModelStatusState, string> = {
  available: '近 24 小时存在成功服务证据',
  fluctuating: '近期成功过，但当前服务状态存在异常',
  no_recent: '近 24 小时无新成功记录，更早存在成功记录',
  no_record: '当前模型统计保留期内暂无成功记录',
  down: '当前已知服务路径均不可用',
};

export type DashboardModelStatusEnvelope = {
  observed_at: string;
  models: PublicModelStatusEntry[];
};

export function filterDashboardModelStatus(status: DashboardModelStatusEnvelope, raw: unknown): DashboardModelStatusEnvelope {
  const configured = typeof raw === 'string' ? raw.trim() : '';
  if (!configured) return status;

  const requested: string[] = [];
  for (const token of configured.split(',')) {
    const key = normalizeModelKey(token);
    if (key) requested.push(key);
  }
  if (!requested.length) return status;

  const byKey = new Map<string, PublicModelStatusEntry>();
  for (const model of status.models || []) {
    const key = normalizeModelKey(model.id);
    if (key && !byKey.has(key)) byKey.set(key, model);
  }

  const seen = new Set<string>();
  const models: PublicModelStatusEntry[] = [];
  for (const key of requested) {
    if (seen.has(key)) continue;
    seen.add(key);
    const model = byKey.get(key);
    if (model) models.push(model);
  }

  return { ...status, models };
}

export function publicModelStatus(
  nodes: ReadonlyArray<RuntimeNode>,
  env: Record<string, unknown> | null | undefined,
  evidence: ReadonlySet<string> = new Set(),
  now: number = Date.now(),
  historicalEvidence: ReadonlySet<string> = new Set(),
): DashboardModelStatusEnvelope {
  const status = getPublicModelStatus(nodes, env, evidence, now, historicalEvidence);
  return filterDashboardModelStatus(status, env?.AIG_DASHBOARD_MODELS);
}

function modelStatusRows(status: { models?: PublicModelStatusEntry[] } | null | undefined): PublicModelStatusEntry[] {
  if (!status || !Array.isArray(status.models)) return [];
  return status.models;
}

export type TtftEntry = {
  available?: boolean;
  p50?: number | null;
  p95?: number | null;
  p99?: number | null;
  sampleCount?: number;
  p50Insufficient?: boolean;
  p95Insufficient?: boolean;
  p99Insufficient?: boolean;
};

export function ensureModelTtftContainers(
  ttft: Map<string, TtftEntry> | null | undefined,
  models: PublicModelStatusEntry[] | { models?: PublicModelStatusEntry[] } | null | undefined,
): Map<string, TtftEntry> {
  const map = ttft instanceof Map ? ttft : new Map<string, TtftEntry>();
  const rows: PublicModelStatusEntry[] = Array.isArray(models)
    ? models
    : Array.isArray((models as { models?: PublicModelStatusEntry[] })?.models)
      ? (models as { models: PublicModelStatusEntry[] }).models
      : [];
  for (const m of rows) {
    const key = normalizeModelKey(m?.id);
    if (!key || map.has(key)) continue;
    map.set(key, {
      available: true,
      p50: null,
      p95: null,
      p99: null,
      sampleCount: 0,
      p50Insufficient: true,
      p95Insufficient: true,
      p99Insufficient: true,
    });
  }
  return map;
}

function fmtTtftInterval(bucketUpperBoundMs: number): string {
  if (!Number.isFinite(bucketUpperBoundMs)) return '≥10s';
  if (bucketUpperBoundMs < 1000) return `≤${bucketUpperBoundMs}ms`;
  const sec = bucketUpperBoundMs / 1000;
  return `≤${Number.isInteger(sec) ? sec : sec.toFixed(1)}s`;
}

export function fmtModelTtft(modelTtft: TtftEntry | null | undefined): {
  p50: string;
  p95: string;
  p99: string;
  samples: number;
  noSamples: boolean;
  p50Insufficient: boolean;
  p95Insufficient: boolean;
  p99Insufficient: boolean;
} {
  if (!modelTtft || modelTtft.available === false) {
    return {
      p50: '--',
      p95: '--',
      p99: '--',
      samples: 0,
      noSamples: true,
      p50Insufficient: true,
      p95Insufficient: true,
      p99Insufficient: true,
    };
  }
  const samples = modelTtft.sampleCount ?? 0;
  const p50Insuff = modelTtft.p50Insufficient === true;
  const p95Insuff = modelTtft.p95Insufficient === true;
  const p99Insuff = modelTtft.p99Insufficient === true;
  const p50 = p50Insuff || modelTtft.p50 == null ? '--' : fmtTtftInterval(modelTtft.p50);
  const p95 = p95Insuff || modelTtft.p95 == null ? '--' : fmtTtftInterval(modelTtft.p95);
  const p99 = p99Insuff || modelTtft.p99 == null ? '--' : fmtTtftInterval(modelTtft.p99);
  return {
    p50,
    p95,
    p99,
    samples,
    noSamples: samples === 0,
    p50Insufficient: p50Insuff,
    p95Insufficient: p95Insuff,
    p99Insufficient: p99Insuff,
  };
}

function renderModelRow(
  m: PublicModelStatusEntry,
  ttft: Map<string, TtftEntry> | null | undefined,
  responseLatency: Map<string, TtftEntry> | null | undefined,
): string {
  const state = STATE_LABEL[m.status] || '暂无记录';
  const stateTooltip = STATE_TOOLTIP[m.status] || STATE_TOOLTIP.no_record;
  const style = STATE_STYLE[m.status] ?? ' down';
  const t = fmtModelTtft(ttft?.get?.(normalizeModelKey(m.id)));
  const r = fmtModelTtft(responseLatency?.get?.(normalizeModelKey(m.id)));
  const samplesText = responseLatency
    ? `${t.noSamples ? '--' : t.samples} / ${r.noSamples ? '--' : r.samples}`
    : t.noSamples
      ? '--'
      : String(t.samples);
  let p50Title = 'P50：近 24 小时成功请求 TTFT 第 50 百分位';
  let p95Title = 'P95：近 24 小时成功请求 TTFT 第 95 百分位';
  let p99Title = 'P99：近 24 小时成功请求 TTFT 第 99 百分位';
  let sampleTitle = responseLatency ? '近 24 小时成功请求的 TTFT / 完成时间样本数' : '近 24 小时成功请求的 TTFT samples';
  if (t.p50Insufficient) p50Title = 'P50 样本不足（需 ≥5）';
  if (t.p95Insufficient) p95Title = 'P95 样本不足（需 ≥20）';
  if (t.p99Insufficient) p99Title = 'P99 样本不足（需 ≥1000）';
  if (t.noSamples) sampleTitle = '暂无 TTFT 样本';
  if (!ttft) p50Title = p95Title = p99Title = sampleTitle = 'TTFT 统计暂不可用';
  const responseP50 = responseLatency ? `<span class="mr-latency-secondary" title="完成时间 P50">${r.p50}</span>` : '';
  const responseP95 = responseLatency ? `<span class="mr-latency-secondary" title="完成时间 P95">${r.p95}</span>` : '';
  const responseP99Title = r.p99Insufficient ? '完成时间 P99 样本不足（需 ≥1000）' : '完成时间 P99';
  const responseP99 = responseLatency ? `<span class="mr-latency-secondary" title="${escapeHtml(responseP99Title)}">${r.p99}</span>` : '';
  return `<div class="model-row">
    <div class="mr-name" title="${escapeHtml(stateTooltip)}">${escapeHtml(m.id)}</div>
    <div class="mr-status-cell" title="${escapeHtml(stateTooltip)}">
      <span class="mr-dot${style}"></span>
      <span class="mr-status">${state}</span>
    </div>
    <div class="mr-p50-val" title="${escapeHtml(p50Title)}"><span>${t.p50}</span>${responseP50}</div>
    <div class="mr-p95-val" title="${escapeHtml(p95Title)}"><span>${t.p95}</span><span class="mr-latency-secondary" title="${escapeHtml(p99Title)}">${t.p99}</span>${responseP95}${responseP99}</div>
    <div class="mr-samples" title="${escapeHtml(sampleTitle)}">${samplesText}</div>
  </div>`;
}

function renderModelBlock(
  title: string,
  models: PublicModelStatusEntry[],
  ttft: Map<string, TtftEntry> | null | undefined,
  responseLatency: Map<string, TtftEntry> | null | undefined,
): string {
  if (!models.length) return '';
  const rows = models.map((m) => renderModelRow(m, ttft, responseLatency)).join('');
  return `<div class="status-panel">
    <div class="status-panel-head">
      <div class="status-panel-title">${escapeHtml(title)}</div>
      <div class="status-panel-note">服务状态 · TTFT (24h) · 完成时间 (24h)</div>
    </div>
    <div class="model-table-head">
      <span>模型</span><span>状态</span><span>P50</span><span>P95 / P99</span><span>Samples</span>
    </div>
    <div class="status-grid-inner">${rows}</div>
  </div>`;
}

export function renderModels(
  status: { models?: PublicModelStatusEntry[] } | null | undefined,
  ttft: Map<string, TtftEntry> | null | undefined,
  responseLatency?: Map<string, TtftEntry> | null,
): { html: string } {
  const allModels = modelStatusRows(status);
  const general = allModels.filter((m) => !normalizeModelKey(m.id).startsWith('code-'));
  const code = allModels.filter((m) => normalizeModelKey(m.id).startsWith('code-'));
  const html = `<div class="status-grid">${renderModelBlock('通用模型', general, ttft, responseLatency)}${renderModelBlock('编程模型', code, ttft, responseLatency)}</div>`;
  return { html };
}
