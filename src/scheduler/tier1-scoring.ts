import { estimatedCapacityFactor, type Tier1CapacityPrediction, tier1CapacityPrediction } from '../reliability/tier1-capacity.ts';
import { tier1ProviderModelHeatFactor } from '../reliability/tier1-heat.ts';
import { getTier1ModelPerf, TIER1_FAILURE_STATES } from '../reliability/tier1-state.ts';
import type { RuntimeNode } from '../types/node.ts';

type Tier1ModelPerf = ReturnType<typeof getTier1ModelPerf>;

const TIER1_EXPLORATION_FACTOR = 0.9;
const TIER1_HALF_OPEN_SCORE_PENALTY = 1.4;
const TIER1_NEUTRAL_TTFT_MS = 800;

export const TIER1_SCORE_BASE = 1000;
const TIER1_TTFT_WEIGHT = 0.25;
export const TIER1_TTFT_CONFIDENCE_SAMPLES = 2;
const TIER1_TTFT_FACTOR_MIN = 0.85;
const TIER1_TTFT_FACTOR_MAX = 1.5;
const TIER1_BODY_COMPLEXITY_REFERENCE_CHARS = 64_000;
const TIER1_SUCCESS_PENALTY_WEIGHT = 0.35;
const TIER1_TOKEN_THROUGHPUT_WEIGHT = 0.15;
const TIER1_TOKEN_THROUGHPUT_FACTOR_MIN = 0.85;
const TIER1_TOKEN_THROUGHPUT_FACTOR_MAX = 1.2;
const TIER1_DEADLINE_FACTOR_MAX = 1.15;

export type Tier1AdaptiveScoreContext = {
  requestBodyChars?: number;
  remainingBudgetMs?: number;
  tokenThroughputBaseline?: number;
};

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

function bodyComplexity(requestBodyChars: number | undefined): number {
  return typeof requestBodyChars === 'number' && Number.isFinite(requestBodyChars)
    ? Math.min(1, Math.max(0, requestBodyChars) / TIER1_BODY_COMPLEXITY_REFERENCE_CHARS)
    : 0;
}

export function tier1TokenThroughputBaseline(
  candidates: ReadonlyArray<RuntimeNode>,
  predictions: ReadonlyMap<string, Tier1CapacityPrediction>,
): number | undefined {
  const throughputByDomain = new Map<string, number>();
  for (const candidate of candidates) {
    const prediction = predictions.get(candidate.id);
    if (
      !prediction ||
      prediction.tokenThroughputConfidence < 0.25 ||
      prediction.observedTokenThroughput === null ||
      !Number.isFinite(prediction.observedTokenThroughput) ||
      prediction.observedTokenThroughput <= 0
    ) {
      continue;
    }
    if (!throughputByDomain.has(prediction.quotaDomainId)) {
      throughputByDomain.set(prediction.quotaDomainId, prediction.observedTokenThroughput);
    }
  }
  const values = [...throughputByDomain.values()];
  return values.length ? median(values) : undefined;
}

function ttftFactor(
  metric: Tier1ModelPerf,
  modelId: string,
  candidates: ReadonlyArray<RuntimeNode>,
  ttftBaseline: number | undefined,
  requestBodyChars: number | undefined,
): number {
  if (!metric || metric.ttftEwma == null || metric.sampleCount === 0) {
    return 1;
  }
  const baseline = ttftBaseline ?? tier1TtftBaseline(modelId, candidates);
  const ratio = metric.ttftEwma / Math.max(1, baseline);
  const confidence = Math.min(1, metric.sampleCount / TIER1_TTFT_CONFIDENCE_SAMPLES);
  const requestWeight = TIER1_TTFT_WEIGHT + 0.1 * bodyComplexity(requestBodyChars);
  return Math.min(TIER1_TTFT_FACTOR_MAX, Math.max(TIER1_TTFT_FACTOR_MIN, 1 + requestWeight * confidence * (ratio - 1)));
}

function observedSuccessFactor(prediction: Tier1CapacityPrediction | null, context: Tier1AdaptiveScoreContext | undefined): number {
  if (!context || !prediction || prediction.observedSuccessRate === null || prediction.observationConfidence <= 0) return 1;
  const successRate = Math.min(1, Math.max(0, prediction.observedSuccessRate));
  const confidence = Math.min(1, Math.max(0, prediction.observationConfidence));
  return 1 + TIER1_SUCCESS_PENALTY_WEIGHT * confidence * (1 - successRate);
}

function observedTokenThroughputFactor(prediction: Tier1CapacityPrediction | null, context: Tier1AdaptiveScoreContext | undefined): number {
  if (
    !context ||
    !prediction ||
    prediction.observedTokenThroughput === null ||
    !Number.isFinite(prediction.observedTokenThroughput) ||
    prediction.observedTokenThroughput <= 0 ||
    context.tokenThroughputBaseline === undefined ||
    !Number.isFinite(context.tokenThroughputBaseline) ||
    context.tokenThroughputBaseline <= 0 ||
    prediction.tokenThroughputConfidence <= 0
  ) {
    return 1;
  }
  const confidence = Math.min(1, Math.max(0, prediction.tokenThroughputConfidence));
  const relativePenalty = context.tokenThroughputBaseline / prediction.observedTokenThroughput - 1;
  const requestWeight = TIER1_TOKEN_THROUGHPUT_WEIGHT + 0.1 * bodyComplexity(context.requestBodyChars);
  return Math.min(TIER1_TOKEN_THROUGHPUT_FACTOR_MAX, Math.max(TIER1_TOKEN_THROUGHPUT_FACTOR_MIN, 1 + requestWeight * confidence * relativePenalty));
}

function remainingDeadlineFactor(
  metric: Tier1ModelPerf,
  prediction: Tier1CapacityPrediction | null,
  context: Tier1AdaptiveScoreContext | undefined,
): number {
  if (!context) return 1;
  const remainingBudgetMs = context.remainingBudgetMs;
  if (remainingBudgetMs === undefined || !Number.isFinite(remainingBudgetMs) || remainingBudgetMs <= 0) return 1;
  let expectedCompletionMs = metric?.ttftEwma != null && Number.isFinite(metric.ttftEwma) ? metric.ttftEwma : null;
  const successfulRequestsPerSecond = prediction?.observedRequestThroughput;
  if (successfulRequestsPerSecond !== null && successfulRequestsPerSecond !== undefined && successfulRequestsPerSecond > 0) {
    const observedCompletionMs = 1000 / successfulRequestsPerSecond;
    expectedCompletionMs = Math.max(expectedCompletionMs ?? 0, observedCompletionMs);
  }
  if (expectedCompletionMs === null) return 1;
  const ttftToBudget = expectedCompletionMs / remainingBudgetMs;
  const pressure = Math.min(1, Math.max(0, (ttftToBudget - 0.25) / 0.75));
  const ttftConfidence = metric ? Math.min(1, Math.max(0, metric.sampleCount / TIER1_TTFT_CONFIDENCE_SAMPLES)) : 0;
  const observationConfidence = prediction ? Math.min(1, Math.max(0, prediction.observationConfidence)) : 0;
  const confidence = Math.max(ttftConfidence, observationConfidence);
  return 1 + (TIER1_DEADLINE_FACTOR_MAX - 1) * confidence * pressure;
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
  capacityPredictionOverride?: Tier1CapacityPrediction,
  adaptiveContext?: Tier1AdaptiveScoreContext,
): number {
  const metric = getTier1ModelPerf(node.id, modelId);
  const capacityPrediction = capacityPredictionOverride ?? tier1CapacityPrediction(node, now, modelId);
  return Math.max(
    1,
    TIER1_SCORE_BASE *
      ttftFactor(metric, modelId, candidates, ttftBaseline, adaptiveContext?.requestBodyChars) *
      failureFactor(metric) *
      (providerModelHeatFactorOverride ?? tier1ProviderModelHeatFactor(node.provider, upstreamModelOf(node, modelId), now)) *
      estimatedCapacityFactor(capacityPrediction) *
      observedSuccessFactor(capacityPrediction, adaptiveContext) *
      observedTokenThroughputFactor(capacityPrediction, adaptiveContext) *
      remainingDeadlineFactor(metric, capacityPrediction, adaptiveContext) *
      affinityFactor *
      explorationFactor(metric),
  );
}
