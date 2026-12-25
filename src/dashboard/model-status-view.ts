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
      p50: '—',
      p95: '—',
      p99: '—',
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
  const p50 = p50Insuff || modelTtft.p50 == null ? '—' : fmtTtftInterval(modelTtft.p50);
  const p95 = p95Insuff || modelTtft.p95 == null ? '—' : fmtTtftInterval(modelTtft.p95);
  const p99 = p99Insuff || modelTtft.p99 == null ? '—' : fmtTtftInterval(modelTtft.p99);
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

function renderModelRow(m: PublicModelStatusEntry, ttft: Map<string, TtftEntry> | null | undefined): string {
  const state = STATE_LABEL[m.status] || '暂无记录';
  const stateTooltip = STATE_TOOLTIP[m.status] || STATE_TOOLTIP.no_record;
  const style = STATE_STYLE[m.status] ?? ' down';
  const entry = ttft?.get(normalizeModelKey(m.id));
  const t = fmtModelTtft(entry);
  const idle = t.noSamples && (m.status === 'no_record' || m.status === 'no_recent');
  const category = normalizeModelKey(m.id).startsWith('code-') ? 'code' : 'general';
  const badge =
    m.status === 'available' && t.noSamples && ttft
      ? '<span class="badge">无 24h 样本</span>'
      : !t.p95Insufficient && entry?.p95 != null && entry.p95 >= 10000
        ? '<span class="badge warning">TTFT 偏高</span>'
        : '';
  const p50Title = !ttft ? 'TTFT 统计暂不可用' : t.p50Insufficient ? 'TTFT P50 样本不足（需 ≥5）' : '近 24 小时 TTFT P50';
  const p95Title = !ttft ? 'TTFT 统计暂不可用' : t.p95Insufficient ? 'TTFT P95 样本不足（需 ≥20）' : '近 24 小时 TTFT P95';
  return `<tr class="model-row" data-category="${category}" data-idle="${idle ? '1' : '0'}"${idle ? ' hidden' : ''}>
    <th scope="row" class="mr-name">${escapeHtml(m.id)}</th>
    <td class="mr-category">${category === 'code' ? '编程模型' : '通用模型'}</td>
    <td class="mr-status-cell" title="${escapeHtml(stateTooltip)}"><span class="mr-dot${style}"></span><span class="mr-status">${state}</span>${badge}</td>
    <td class="mr-p50-val" title="${escapeHtml(p50Title)}">${t.p50}</td>
    <td class="mr-p95-val" title="${escapeHtml(p95Title)}">${t.p95}</td>
    <td class="mr-samples">${t.noSamples ? '—' : t.samples}</td>
  </tr>`;
}

export function renderModels(
  status: { models?: PublicModelStatusEntry[] } | null | undefined,
  ttft: Map<string, TtftEntry> | null | undefined,
  responseLatency?: Map<string, TtftEntry> | null,
): { html: string; active: number; available: number; total: number } {
  const allModels = modelStatusRows(status);
  const active = allModels.filter((m) => (ttft?.get(normalizeModelKey(m.id))?.sampleCount ?? 0) > 0).length;
  const available = allModels.filter((m) => m.status === 'available').length;
  const completionCollected = [...(responseLatency?.values() ?? [])].some((m) => (m.sampleCount ?? 0) > 0);
  const subtitle = completionCollected
    ? '仅展示首字延迟 TTFT（近 24 小时），完成时间不在本表展示'
    : '仅展示首字延迟 TTFT（近 24 小时），完成时间暂未采集';
  const html = `<div class="status-panel">
    <h3 class="panel-title">服务状态</h3><p class="panel-note">${subtitle}</p>
    <div class="status-controls"><div class="filter-tabs" role="group" aria-label="模型分类">
      <button type="button" data-filter="all" aria-pressed="true">全部</button>
      <button type="button" data-filter="general" aria-pressed="false">通用模型</button>
      <button type="button" data-filter="code" aria-pressed="false">编程模型</button>
    </div><button class="idle-toggle" type="button" aria-expanded="false" aria-controls="model-rows">展开暂无记录</button></div>
    <table class="model-table"><thead><tr><th scope="col">模型</th><th scope="col">分类</th><th scope="col">状态</th><th scope="col">P50 (TTFT)</th><th scope="col">P95 (TTFT)</th><th scope="col">样本数</th></tr></thead>
    <tbody id="model-rows">${allModels.map((m) => renderModelRow(m, ttft)).join('')}</tbody></table>
    <p class="model-usage-empty" id="model-empty" hidden>当前筛选条件下暂无模型</p>
    </div>`;
  return { html, active, available, total: allModels.length };
}
