import { escapeHtml, fmtInt, fmtTokens } from './format.ts';
import type { HeatmapResult } from './heatmap.ts';

const MONTH_NAMES_CN = ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'];

export type DailyCellData = { total: number; requests: number; reports: number; missing: number };

export function renderHeatmap(
  heatmap: HeatmapResult,
  opts: {
    valueKey?: 'total' | 'requests';
    data?: Map<string, DailyCellData> | null;
    ariaLabel?: string;
    unit?: string;
    showMonthLabels?: boolean;
    colsCount?: number;
    coverage?: number | null;
    countLabel?: string;
  } = {},
): { cells: string[]; labels: string[]; ariaLabel: string } {
  const { data = null, ariaLabel, unit = 'Token', showMonthLabels = true, coverage = null, countLabel = '次请求' } = opts;
  const valueLabel = unit;
  const weeks = heatmap.weeks;

  let max = 0;
  for (const week of weeks) {
    for (const cell of week) {
      if (!cell.inRange || cell.isFuture) continue;
      const v = cell.value ?? 0;
      if (v > max) max = v;
    }
  }

  const cells: string[] = [];
  for (const week of weeks) {
    for (const cell of week) {
      const { date: iso, value, inRange, isFuture, weekIndex, weekdayIndex } = cell;
      let level = 0;
      let tip: string;
      let accessibleTip: string | undefined;
      if (!inRange) {
        tip = iso;
      } else if (isFuture) {
        tip = `${iso} · 未来日期`;
      } else {
        const v = value ?? 0;
        const dayEntry = data?.get(iso);
        const requests = dayEntry ? dayEntry.requests : 0;
        if (v > 0 && max > 0) {
          level = Math.min(4, Math.max(1, Math.ceil((v / max) * 4)));
        }
        const displayValue = valueLabel === 'Token' && v >= 10000 ? fmtTokens(v) : fmtInt(v);
        tip = `${iso} · ${displayValue} ${valueLabel} · ${fmtInt(requests)} ${countLabel}`;
        accessibleTip = `${iso} · ${fmtInt(v)} ${valueLabel} · ${fmtInt(requests)} ${countLabel}`;
      }
      cells.push(
        `<i class="cell" data-week="${weekIndex}" data-weekday="${weekdayIndex}" style="grid-column:${weekIndex + 2};grid-row:${weekdayIndex + 2}" data-level="${level}" data-date="${escapeHtml(iso)}" data-future="${isFuture ? '1' : '0'}" data-inrange="${inRange ? '1' : '0'}" tabindex="0" data-tooltip="${escapeHtml(tip)}" aria-label="${escapeHtml(accessibleTip ?? tip)}"></i>`,
      );
    }
  }

  const labels: string[] = [];
  if (showMonthLabels) {
    let lastCol = -1;
    for (const { month, weekIndex } of heatmap.monthLabels) {
      if (weekIndex <= lastCol) continue;
      labels.push(`<span style="grid-column:${weekIndex + 1}">${MONTH_NAMES_CN[month]}</span>`);
      lastCol = weekIndex;
    }
  }

  return {
    cells,
    labels,
    ariaLabel: ariaLabel || defaultAriaLabel(heatmap, coverage),
  };
}

function defaultAriaLabel(heatmap: { mode: string; rangeStart: string }, coverage?: number | null): string {
  if (heatmap.mode === 'rolling-52-weeks') {
    const base = '近 52 周 Token 活动热力图';
    if (coverage !== null && coverage !== undefined) {
      const pct = Math.round(coverage * 1000) / 10;
      return `${base} · 统计 ${pct}%`;
    }
    return base;
  }
  return `${heatmap.rangeStart.slice(0, 4)} 年 Token 活动热力图`;
}
