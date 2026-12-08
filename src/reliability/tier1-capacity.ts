import type { RuntimeNode } from '../types/node.ts';
import { quotaDomainId } from './shared-credential-group.ts';
import type { Tier1AccountRuntime } from './tier1-definitions.ts';
import { normalizeQuotaWindow, tier1QuotaDomainSnapshot } from './tier1-quota.ts';
import { tier1Accounts } from './tier1-store.ts';

const CAPACITY_WINDOW_MS = 5 * 60_000;
const CAPACITY_STATE_LIMIT = 512;
const CAPACITY_SAMPLE_LIMIT = 20;
const CAPACITY_CONFIDENCE_SAMPLES = 8;
const CAPACITY_PRESSURE_WEIGHT = 0.35;
const CAPACITY_FACTOR_MAX = 1.35;
const CAPACITY_EWMA_ALPHA = 0.25;

type CapacityDomainState = {
  observedSuccessRate: number | null;
  observedRequestThroughput: number | null;
  observedRequestLatencyMs: number | null;
  observedTokenThroughput: number | null;
  observedTokenConsumptionRate: number | null;
  observedTokenRecoveryRate: number | null;
  tokenThroughputSampleCount: number;
  tokenConsumptionSampleCount: number;
  quotaReportSampleCount: number;
  consumedTokensInWindow: number;
  consumptionWindowStartedAt: number;
  lastQuotaRemainingTokens: number | null;
  lastQuotaReportAt: number;
  lastQuotaResetAt: number;
  sampleCount: number;
  windowStartedAt: number;
  lastObservedAt: number;
};

export type Tier1CapacityPrediction = {
  quotaDomainId: string;
  isNearLimit: boolean;
  remainingRequests: number | null;
  remainingTokens: number | null;
  reportedRemainingRequests: number | null;
  reportedRemainingTokens: number | null;
  requestRateLimit: number | null;
  tokenRateLimit: number | null;
  resetAtMs: number;
  inFlightRequests: number;
  reservedRequests: number;
  reservedTokens: number | null;
  estimatedTimeToExhaustMs: number | null;
  sustainableTokenThroughput: number | null;
  observedTokenConsumptionRate: number | null;
  observedTokenRecoveryRate: number | null;
  trendConfidence: number;
  observedSuccessRate: number | null;
  observedRequestThroughput: number | null;
  observedRequestLatencyMs: number | null;
  observedTokenThroughput: number | null;
  observationConfidence: number;
  tokenThroughputConfidence: number;
  estimatedAvailableRequests: number | null;
  estimatedAvailableTokens: number | null;
  estimatedAvailableCapacityFraction: number | null;
  confidence: number;
  lastObservedAt: number;
};

const domainStates = new Map<string, CapacityDomainState>();

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

function getFreshState(domainId: string, now: number): CapacityDomainState | null {
  const state = domainStates.get(domainId);
  if (!state || now - state.lastObservedAt > CAPACITY_WINDOW_MS) return null;
  return state;
}

function evictOldestDomain(now: number): void {
  if (domainStates.size < CAPACITY_STATE_LIMIT) return;
  let oldestKey: string | null = null;
  let oldestAt = Infinity;
  for (const [key, state] of domainStates) {
    if (now - state.lastObservedAt > CAPACITY_WINDOW_MS) {
      domainStates.delete(key);
      if (domainStates.size < CAPACITY_STATE_LIMIT) return;
      continue;
    }
    if (state.lastObservedAt < oldestAt) {
      oldestAt = state.lastObservedAt;
      oldestKey = key;
    }
  }
  if (oldestKey !== null) domainStates.delete(oldestKey);
}

function stateFor(domainId: string, now: number): CapacityDomainState {
  let state = domainStates.get(domainId);
  if (state && now - state.windowStartedAt <= CAPACITY_WINDOW_MS) return state;
  state = {
    observedSuccessRate: null,
    observedRequestThroughput: null,
    observedRequestLatencyMs: null,
    observedTokenThroughput: null,
    observedTokenConsumptionRate: null,
    observedTokenRecoveryRate: null,
    tokenThroughputSampleCount: 0,
    tokenConsumptionSampleCount: 0,
    quotaReportSampleCount: 0,
    consumedTokensInWindow: 0,
    consumptionWindowStartedAt: now,
    lastQuotaRemainingTokens: null,
    lastQuotaReportAt: 0,
    lastQuotaResetAt: 0,
    sampleCount: 0,
    windowStartedAt: now,
    lastObservedAt: now,
  };
  if (!domainStates.has(domainId)) evictOldestDomain(now);
  domainStates.set(domainId, state);
  return state;
}

function sampleEwma(previous: number | null, next: number, sampleCount: number): number {
  const alpha = sampleCount < CAPACITY_CONFIDENCE_SAMPLES ? 1 / sampleCount : CAPACITY_EWMA_ALPHA;
  return previous === null ? next : previous * (1 - alpha) + next * alpha;
}

function quotaFraction(remaining: number | null, limit: number | null): number | null {
  if (remaining === null || limit === null || limit <= 0) return null;
  return clamp01(remaining / limit);
}

function predictDomainCapacity(
  members: readonly RuntimeNode[],
  domainId: string,
  now: number,
  state: CapacityDomainState | null,
): Tier1CapacityPrediction {
  const sharedQuota = tier1QuotaDomainSnapshot(domainId, now);
  const memberAccounts = new Map<string, Tier1AccountRuntime>();
  for (const member of members) {
    if (memberAccounts.has(member.id)) continue;
    const account = tier1Accounts.get(member.id);
    if (account) memberAccounts.set(member.id, account);
  }

  let remainingRequests: number | null = null;
  let remainingTokens: number | null = null;
  let reportedRemainingRequests: number | null = null;
  let reportedRemainingTokens: number | null = null;
  let estimatedAvailableRequests: number | null = null;
  let estimatedAvailableTokens: number | null = null;
  let requestRateLimit: number | null = null;
  let tokenRateLimit: number | null = null;
  let resetAtMs = 0;
  let inFlightRequests = 0;
  let reservedRequests = 0;
  let reservedTokens: number | null = 0;
  let isTokenUsageUncertain = false;
  let isNearLimit = false;
  let lastQuotaObservedAt = 0;
  const knownCapacityFractions: number[] = [];

  for (const account of memberAccounts.values()) {
    normalizeQuotaWindow(account, now);
    if (account.quotaState === 'near_limit') isNearLimit = true;
    inFlightRequests += account.inFlight;
    if (!sharedQuota || (!sharedQuota.hasReport && sharedQuota.isAccountFallbackAllowed)) reservedRequests += account.quotaReservedInFlight;
    if (sharedQuota && (sharedQuota.hasReport || !sharedQuota.isAccountFallbackAllowed)) continue;
    if (account.quotaRemainingRequests !== null) {
      estimatedAvailableRequests =
        estimatedAvailableRequests === null ? account.quotaRemainingRequests : Math.min(estimatedAvailableRequests, account.quotaRemainingRequests);
    }
    if (account.quotaRemainingTokens !== null) {
      estimatedAvailableTokens =
        estimatedAvailableTokens === null ? account.quotaRemainingTokens : Math.min(estimatedAvailableTokens, account.quotaRemainingTokens);
    }
    const accountReportedRequests = account.quotaReportedRemainingRequests ?? account.quotaRemainingRequests;
    const accountReportedTokens = account.quotaReportedRemainingTokens ?? account.quotaRemainingTokens;
    if (accountReportedRequests !== null) {
      reportedRemainingRequests =
        reportedRemainingRequests === null ? accountReportedRequests : Math.min(reportedRemainingRequests, accountReportedRequests);
    }
    if (accountReportedTokens !== null) {
      reportedRemainingTokens = reportedRemainingTokens === null ? accountReportedTokens : Math.min(reportedRemainingTokens, accountReportedTokens);
    }
    if (account.quotaLimitRequests !== null) {
      requestRateLimit = requestRateLimit === null ? account.quotaLimitRequests : Math.min(requestRateLimit, account.quotaLimitRequests);
    }
    if (account.quotaLimitTokens !== null) {
      tokenRateLimit = tokenRateLimit === null ? account.quotaLimitTokens : Math.min(tokenRateLimit, account.quotaLimitTokens);
    }
    if (account.quotaResetAt > now && (resetAtMs === 0 || account.quotaResetAt < resetAtMs)) resetAtMs = account.quotaResetAt;
    lastQuotaObservedAt = Math.max(lastQuotaObservedAt, account.quotaLastObservedAt);
  }

  if (sharedQuota && (sharedQuota.hasReport || !sharedQuota.isAccountFallbackAllowed)) {
    isNearLimit = sharedQuota.quotaState === 'near_limit';
    reportedRemainingRequests = sharedQuota.reportedRemainingRequests ?? sharedQuota.remainingRequests;
    reportedRemainingTokens = sharedQuota.reportedRemainingTokens ?? sharedQuota.remainingTokens;
    remainingRequests = reportedRemainingRequests;
    remainingTokens = reportedRemainingTokens;
    estimatedAvailableRequests = sharedQuota.remainingRequests;
    isTokenUsageUncertain = sharedQuota.tokenUsageUncertain;
    requestRateLimit = sharedQuota.limitRequests;
    tokenRateLimit = sharedQuota.limitTokens;
    resetAtMs = sharedQuota.resetAt > now ? sharedQuota.resetAt : 0;
    reservedRequests = sharedQuota.reservedRequests;
    reservedTokens = sharedQuota.reservedTokens;
    estimatedAvailableTokens = isTokenUsageUncertain
      ? null
      : sharedQuota.remainingTokens === null
        ? null
        : sharedQuota.reservedTokens === null
          ? 0
          : Math.max(0, sharedQuota.remainingTokens - sharedQuota.reservedTokens);
    lastQuotaObservedAt = sharedQuota.lastObservedAt;
    const requestFraction = quotaFraction(estimatedAvailableRequests, requestRateLimit);
    const tokenFraction = quotaFraction(estimatedAvailableTokens, tokenRateLimit);
    if (requestFraction !== null) knownCapacityFractions.push(requestFraction);
    if (tokenFraction !== null) knownCapacityFractions.push(tokenFraction);
  }

  if (sharedQuota?.isAccountFallbackAllowed && !sharedQuota.hasReport) {
    reservedTokens = sharedQuota.reservedTokens;
    isTokenUsageUncertain = sharedQuota.tokenUsageUncertain;
    if (estimatedAvailableTokens !== null) {
      estimatedAvailableTokens = isTokenUsageUncertain
        ? null
        : reservedTokens === null
          ? inFlightRequests === 0
            ? estimatedAvailableTokens
            : null
          : Math.max(0, estimatedAvailableTokens - reservedTokens);
    }
  }

  if (!sharedQuota || (sharedQuota.isAccountFallbackAllowed && !sharedQuota.hasReport)) {
    remainingRequests = reportedRemainingRequests;
    remainingTokens = reportedRemainingTokens;
    const requestFraction = quotaFraction(estimatedAvailableRequests, requestRateLimit);
    const tokenFraction = quotaFraction(estimatedAvailableTokens, tokenRateLimit);
    if (requestFraction !== null) knownCapacityFractions.push(requestFraction);
    if (tokenFraction !== null) knownCapacityFractions.push(tokenFraction);
  }

  const hasQuotaEvidence =
    reportedRemainingRequests !== null || reportedRemainingTokens !== null || requestRateLimit !== null || tokenRateLimit !== null;
  const quotaConfidence =
    hasQuotaEvidence && lastQuotaObservedAt > 0 && now - lastQuotaObservedAt <= CAPACITY_WINDOW_MS
      ? 0.5 * clamp01(1 - (now - lastQuotaObservedAt) / CAPACITY_WINDOW_MS)
      : 0;
  const observationConfidence = state ? 0.5 * clamp01(state.sampleCount / CAPACITY_CONFIDENCE_SAMPLES) : 0;
  const estimatedAvailableCapacityFraction = knownCapacityFractions.length ? Math.min(...knownCapacityFractions) : null;
  const observedTokenConsumptionRate = state?.observedTokenConsumptionRate ?? null;
  const observedTokenRecoveryRate = state?.observedTokenRecoveryRate ?? null;
  const netTokenConsumptionRate = Math.max(0, (observedTokenConsumptionRate ?? 0) - (observedTokenRecoveryRate ?? 0));
  const estimatedTimeToExhaustMs =
    estimatedAvailableTokens !== null && netTokenConsumptionRate > 0 ? (estimatedAvailableTokens / netTokenConsumptionRate) * 1_000 : null;
  const tokenWindowThroughput = reportedRemainingTokens !== null && resetAtMs > now ? (reportedRemainingTokens * 1_000) / (resetAtMs - now) : null;
  const sustainableTokenThroughput =
    tokenWindowThroughput !== null ? tokenWindowThroughput + (observedTokenRecoveryRate ?? 0) : observedTokenRecoveryRate;
  const trendConfidence = Math.min(
    state ? clamp01(state.tokenConsumptionSampleCount / CAPACITY_CONFIDENCE_SAMPLES) : 0,
    state ? clamp01(state.quotaReportSampleCount / 2) : 0,
  );

  return {
    quotaDomainId: domainId,
    isNearLimit,
    remainingRequests,
    remainingTokens,
    reportedRemainingRequests,
    reportedRemainingTokens,
    requestRateLimit,
    tokenRateLimit,
    resetAtMs,
    inFlightRequests,
    reservedRequests,
    reservedTokens,
    observedSuccessRate: state?.observedSuccessRate ?? null,
    observedRequestThroughput: state?.observedRequestThroughput ?? null,
    observedRequestLatencyMs: state?.observedRequestLatencyMs ?? null,
    observedTokenThroughput: state?.observedTokenThroughput ?? null,
    observationConfidence: state ? clamp01(state.sampleCount / CAPACITY_CONFIDENCE_SAMPLES) : 0,
    tokenThroughputConfidence: state ? clamp01(state.tokenThroughputSampleCount / CAPACITY_CONFIDENCE_SAMPLES) : 0,
    estimatedAvailableRequests,
    estimatedAvailableTokens,
    estimatedAvailableCapacityFraction,
    estimatedTimeToExhaustMs,
    sustainableTokenThroughput,
    observedTokenConsumptionRate,
    observedTokenRecoveryRate,
    trendConfidence,
    confidence: clamp01(quotaConfidence + observationConfidence),
    lastObservedAt: Math.max(lastQuotaObservedAt, state?.lastObservedAt ?? 0),
  };
}

export function tier1CapacityPredictions(
  nodes: readonly RuntimeNode[],
  now: number = Date.now(),
  logicalModel?: string | null,
  relevantNodes?: readonly RuntimeNode[],
): Map<string, Tier1CapacityPrediction> {
  const relevantDomains = relevantNodes
    ? new Set(relevantNodes.map((node) => quotaDomainId(node, logicalModel)))
    : null;
  const membersByDomain = new Map<string, RuntimeNode[]>();
  for (const node of nodes) {
    const domainId = quotaDomainId(node, logicalModel);
    if (relevantDomains && !relevantDomains.has(domainId)) continue;
    const members = membersByDomain.get(domainId);
    if (members) members.push(node);
    else membersByDomain.set(domainId, [node]);
  }

  const predictions = new Map<string, Tier1CapacityPrediction>();
  for (const [domainId, members] of membersByDomain) {
    const prediction = predictDomainCapacity(members, domainId, now, getFreshState(domainId, now));
    for (const member of members) predictions.set(member.id, prediction);
  }
  return predictions;
}

export function tier1CapacityPrediction(node: RuntimeNode, now: number = Date.now(), logicalModel?: string | null): Tier1CapacityPrediction | null {
  if (node.tier !== 'tier-1') return null;
  const domainId = quotaDomainId(node, logicalModel);
  return predictDomainCapacity([node], domainId, now, getFreshState(domainId, now));
}

export function estimatedCapacityFactor(prediction: Tier1CapacityPrediction | null | undefined): number {
  const capacityFraction = prediction?.estimatedAvailableCapacityFraction;
  if (!prediction || prediction.isNearLimit || capacityFraction === null || capacityFraction === undefined || prediction.confidence === 0) return 1;
  const quotaPressure = (1 - capacityFraction) * CAPACITY_PRESSURE_WEIGHT * prediction.confidence;
  const trendConfidence = clamp01(prediction.trendConfidence);
  const trendPressure =
    typeof prediction.estimatedTimeToExhaustMs !== 'number' || trendConfidence < 0.25
      ? 0
      : 0.15 * trendConfidence * clamp01(1 - prediction.estimatedTimeToExhaustMs / CAPACITY_WINDOW_MS);
  return Math.min(CAPACITY_FACTOR_MAX, 1 + quotaPressure + trendPressure);
}

export function recordTier1QuotaCapacityObservation(domainId: string, remainingTokens: number, resetAtMs: number, now: number): void {
  if (!Number.isSafeInteger(remainingTokens) || remainingTokens < 0 || !Number.isFinite(now)) return;
  const state = stateFor(domainId, now);
  if (state.lastObservedAt > now || state.lastQuotaReportAt > now) return;
  const hasSameWindow = state.lastQuotaReportAt > 0 && state.lastQuotaResetAt === resetAtMs;
  if (hasSameWindow && state.lastQuotaRemainingTokens !== null && now > state.lastQuotaReportAt) {
    const delta = remainingTokens - state.lastQuotaRemainingTokens;
    const rate = (Math.abs(delta) * 1_000) / (now - state.lastQuotaReportAt);
    if (delta > 0) {
      state.observedTokenRecoveryRate = sampleEwma(
        state.observedTokenRecoveryRate,
        rate,
        Math.min(CAPACITY_SAMPLE_LIMIT, state.quotaReportSampleCount + 1),
      );
    } else if (delta < 0) {
      state.observedTokenConsumptionRate = Math.max(state.observedTokenConsumptionRate ?? 0, rate);
    }
  } else {
    state.observedTokenRecoveryRate = null;
  }
  state.lastQuotaRemainingTokens = remainingTokens;
  state.lastQuotaReportAt = now;
  state.lastQuotaResetAt = resetAtMs;
  state.quotaReportSampleCount = Math.min(CAPACITY_SAMPLE_LIMIT, state.quotaReportSampleCount + 1);
  state.lastObservedAt = now;
}

export function recordCapacityObservation(
  node: RuntimeNode,
  { outcome, consumedTokens = null, elapsedMs = null }: { outcome: 'success' | 'failure'; consumedTokens?: number | null; elapsedMs?: number | null },
  now: number = Date.now(),
  logicalModel?: string | null,
): void {
  if (node.tier !== 'tier-1') return;
  const isValidElapsed = typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) && elapsedMs > 0;
  const hasValidTokenCount = typeof consumedTokens === 'number' && Number.isSafeInteger(consumedTokens) && consumedTokens >= 0;
  if (!isValidElapsed && !hasValidTokenCount) return;

  const domainId = quotaDomainId(node, logicalModel);
  const existing = domainStates.get(domainId);
  if (existing && now < existing.lastObservedAt) return;
  const state = stateFor(domainId, now);
  const sampleCount = Math.min(CAPACITY_SAMPLE_LIMIT, state.sampleCount + 1);
  state.observedSuccessRate = sampleEwma(state.observedSuccessRate, outcome === 'success' ? 1 : 0, sampleCount);
  if (isValidElapsed) {
    const requestsPerSecond = outcome === 'success' ? 1000 / Math.max(1, elapsedMs) : 0;
    state.observedRequestThroughput = sampleEwma(state.observedRequestThroughput, requestsPerSecond, sampleCount);
    if (outcome === 'success') {
      state.observedRequestLatencyMs = sampleEwma(state.observedRequestLatencyMs, elapsedMs, sampleCount);
    }
    if (outcome === 'success' && hasValidTokenCount) {
      const tokenThroughputSampleCount = Math.min(CAPACITY_SAMPLE_LIMIT, state.tokenThroughputSampleCount + 1);
      const tokensPerSecond = (consumedTokens * 1000) / Math.max(1, elapsedMs);
      state.observedTokenThroughput = sampleEwma(state.observedTokenThroughput, tokensPerSecond, tokenThroughputSampleCount);
      state.tokenThroughputSampleCount = tokenThroughputSampleCount;
    }
  }
  if (hasValidTokenCount && consumedTokens > 0) {
    state.consumedTokensInWindow += consumedTokens;
    state.tokenConsumptionSampleCount = Math.min(CAPACITY_SAMPLE_LIMIT, state.tokenConsumptionSampleCount + 1);
    const consumptionWindowMs = now - state.consumptionWindowStartedAt;
    if (consumptionWindowMs > 0) {
      const observedRate = (state.consumedTokensInWindow * 1_000) / consumptionWindowMs;
      state.observedTokenConsumptionRate = Math.max(state.observedTokenConsumptionRate ?? 0, observedRate);
    }
  }
  state.sampleCount = sampleCount;
  state.lastObservedAt = now;
}

export function __resetTier1CapacityForTests(): void {
  domainStates.clear();
}
