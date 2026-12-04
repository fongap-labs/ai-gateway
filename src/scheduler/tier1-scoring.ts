import { tier1ProviderModelHeatFactor } from '../reliability/tier1-heat.ts';
import { getTier1ModelPerf, TIER1_FAILURE_STATES } from '../reliability/tier1-state.ts';
import type { RuntimeNode } from '../types/node.ts';

type Tier1ModelPerf = ReturnType<typeof getTier1ModelPerf>;

export const TIER1_EXPLORATION_FACTOR = 0.9;
export const TIER1_HALF_OPEN_SCORE_PENALTY = 1.4;
export const TIER1_NEUTRAL_TTFT_MS = 800;

export const TIER1_SCORE_BASE = 1000;
export const TIER1_TTFT_WEIGHT = 0.25;
export const TIER1_TTFT_CONFIDENCE_SAMPLES = 2;
export const TIER1_TTFT_FACTOR_MIN = 0.85;
export const TIER1_TTFT_FACTOR_MAX = 1.5;

function median(values: number[]): number {
  if (values.length === 0) return TIER1_NEUTRAL_TTFT_MS;
  const middle = Math.floor(values.length / 2);
  const upper = selectNth(values, middle);
  if (values.length % 2) return upper;
  return (selectNth(values, middle - 1) + upper) / 2;
}

function selectNth(values: number[], target: number): number {
  let low = 0;
  let high = values.length - 1;
  while (low < high) {
    const pivot = values[Math.floor((low + high) / 2)] as number;
    let left = low;
    let right = high;
    while (left <= right) {
      while (left <= right && (values[left] as number) < pivot) left++;
      while (right >= left && (values[right] as number) > pivot) right--;
      if (left <= right) {
        const value = values[left] as number;
        values[left] = values[right] as number;
        values[right] = value;
        left++;
        right--;
      }
    }
    if (target <= right) high = right;
    else if (target >= left) low = left;
    else return values[target] as number;
  }
  return values[target] as number;
}

export function effectiveTier1Ttft(accountId: string, modelId: string, candidates: ReadonlyArray<RuntimeNode>): number {
  const own = getTier1ModelPerf(accountId, modelId);
  if (own?.ttftEwma != null && own.sampleCount > 0) return own.ttftEwma;
  const known: number[] = [];
  for (const candidate of candidates ?? []) {
    if (candidate.id === accountId) continue;
    const metric = getTier1ModelPerf(candidate.id, modelId);
    if (metric?.ttftEwma != null && metric.sampleCount > 0) known.push(metric.ttftEwma);
  }
  return known.length ? median(known) : TIER1_NEUTRAL_TTFT_MS;
}

function failureFactor(metric: Tier1ModelPerf): number {
  return metric?.failureState === TIER1_FAILURE_STATES.HALF_OPEN ? TIER1_HALF_OPEN_SCORE_PENALTY : 1;
}

function explorationFactor(metric: Tier1ModelPerf): number {
  return !metric || metric.ttftEwma == null || metric.sampleCount === 0 ? TIER1_EXPLORATION_FACTOR : 1;
}

export function tier1TtftBaseline(modelId: string, candidates: ReadonlyArray<RuntimeNode>): number {
  const known: number[] = [];
  for (const candidate of candidates ?? []) {
    const metric = getTier1ModelPerf(candidate.id, modelId);
    if (metric?.ttftEwma != null && metric.sampleCount > 0 && Number.isFinite(metric.ttftEwma)) {
      known.push(metric.ttftEwma);
    }
  }
  return known.length ? median(known) : TIER1_NEUTRAL_TTFT_MS;
}

function ttftFactor(metric: Tier1ModelPerf, modelId: string, candidates: ReadonlyArray<RuntimeNode>, ttftBaseline?: number): number {
  if (!metric || metric.ttftEwma == null || metric.sampleCount === 0) {
    return 1;
  }
  const baseline = ttftBaseline ?? tier1TtftBaseline(modelId, candidates);
  const ratio = metric.ttftEwma / Math.max(1, baseline);
  const confidence = Math.min(1, metric.sampleCount / TIER1_TTFT_CONFIDENCE_SAMPLES);
  return Math.min(TIER1_TTFT_FACTOR_MAX, Math.max(TIER1_TTFT_FACTOR_MIN, 1 + TIER1_TTFT_WEIGHT * confidence * (ratio - 1)));
}

function upstreamModelOf(node: RuntimeNode, logicalModel: string): string {
  return node.models[logicalModel] || logicalModel;
}

export function calculateTier1Score(
  node: RuntimeNode,
  modelId: string,
  candidates: ReadonlyArray<RuntimeNode>,
  affinityFactor: number = 1,
  now: number = Date.now(),
  ttftBaseline?: number,
  providerModelHeatFactorOverride?: number,
): number {
  const metric = getTier1ModelPerf(node.id, modelId);
  return Math.max(
    1,
    TIER1_SCORE_BASE *
      ttftFactor(metric, modelId, candidates, ttftBaseline) *
      failureFactor(metric) *
      (providerModelHeatFactorOverride ?? tier1ProviderModelHeatFactor(node.provider, upstreamModelOf(node, modelId), now)) *
      affinityFactor *
      explorationFactor(metric),
  );
}
