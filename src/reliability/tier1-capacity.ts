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
  observedTokenThroughput: number | null;
  tokenThroughputSampleCount: number;
  sampleCount: number;
  windowStartedAt: number;
  lastObservedAt: number;
};

export type Tier1CapacityPrediction = {
  quotaDomainId: string;
  isNearLimit: boolean;
  remainingRequests: number | null;
  remainingTokens: number | null;
  requestRateLimit: number | null;
  tokenRateLimit: number | null;
  resetAtMs: number;
  inFlightRequests: number;
  reservedRequests: number;
  reservedTokens: number | null;
  observedSuccessRate: number | null;
  observedRequestThroughput: number | null;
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
    observedTokenThroughput: null,
    tokenThroughputSampleCount: 0,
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
  let requestRateLimit: number | null = null;
  let tokenRateLimit: number | null = null;
  let resetAtMs = 0;
  let inFlightRequests = 0;
  let reservedRequests = 0;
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
      remainingRequests = remainingRequests === null ? account.quotaRemainingRequests : Math.min(remainingRequests, account.quotaRemainingRequests);
    }
    if (account.quotaRemainingTokens !== null) {
      remainingTokens = remainingTokens === null ? account.quotaRemainingTokens : Math.min(remainingTokens, account.quotaRemainingTokens);
    }
    if (account.quotaLimitRequests !== null) {
      requestRateLimit = requestRateLimit === null ? account.quotaLimitRequests : Math.min(requestRateLimit, account.quotaLimitRequests);
    }
    if (account.quotaLimitTokens !== null) {
      tokenRateLimit = tokenRateLimit === null ? account.quotaLimitTokens : Math.min(tokenRateLimit, account.quotaLimitTokens);
    }
    const requestFraction = quotaFraction(account.quotaRemainingRequests, account.quotaLimitRequests);
    const tokenFraction = quotaFraction(account.quotaRemainingTokens, account.quotaLimitTokens);
    if (requestFraction !== null) knownCapacityFractions.push(requestFraction);
    if (tokenFraction !== null) knownCapacityFractions.push(tokenFraction);
    if (account.quotaResetAt > now && (resetAtMs === 0 || account.quotaResetAt < resetAtMs)) resetAtMs = account.quotaResetAt;
    lastQuotaObservedAt = Math.max(lastQuotaObservedAt, account.quotaLastObservedAt);
  }

  if (sharedQuota && (sharedQuota.hasReport || !sharedQuota.isAccountFallbackAllowed)) {
    isNearLimit = sharedQuota.quotaState === 'near_limit';
    remainingRequests = sharedQuota.remainingRequests;
    remainingTokens = sharedQuota.remainingTokens;
    requestRateLimit = sharedQuota.limitRequests;
    tokenRateLimit = sharedQuota.limitTokens;
    resetAtMs = sharedQuota.resetAt > now ? sharedQuota.resetAt : 0;
    reservedRequests = sharedQuota.reservedRequests;
    lastQuotaObservedAt = sharedQuota.lastObservedAt;
    const requestFraction = quotaFraction(remainingRequests, requestRateLimit);
    const tokenFraction = quotaFraction(remainingTokens, tokenRateLimit);
    if (requestFraction !== null) knownCapacityFractions.push(requestFraction);
    if (tokenFraction !== null) knownCapacityFractions.push(tokenFraction);
  }

  const hasQuotaEvidence = remainingRequests !== null || remainingTokens !== null || requestRateLimit !== null || tokenRateLimit !== null;
  const quotaConfidence =
    hasQuotaEvidence && lastQuotaObservedAt > 0 && now - lastQuotaObservedAt <= CAPACITY_WINDOW_MS
      ? 0.5 * clamp01(1 - (now - lastQuotaObservedAt) / CAPACITY_WINDOW_MS)
      : 0;
  const observationConfidence = state ? 0.5 * clamp01(state.sampleCount / CAPACITY_CONFIDENCE_SAMPLES) : 0;
  const estimatedAvailableCapacityFraction = knownCapacityFractions.length ? Math.min(...knownCapacityFractions) : null;

  return {
    quotaDomainId: domainId,
    isNearLimit,
    remainingRequests,
    remainingTokens,
    requestRateLimit,
    tokenRateLimit,
    resetAtMs,
    inFlightRequests,
    reservedRequests,
    reservedTokens: null,
    observedSuccessRate: state?.observedSuccessRate ?? null,
    observedRequestThroughput: state?.observedRequestThroughput ?? null,
    observedTokenThroughput: state?.observedTokenThroughput ?? null,
    observationConfidence: state ? clamp01(state.sampleCount / CAPACITY_CONFIDENCE_SAMPLES) : 0,
    tokenThroughputConfidence: state ? clamp01(state.tokenThroughputSampleCount / CAPACITY_CONFIDENCE_SAMPLES) : 0,
    estimatedAvailableRequests: remainingRequests,
    estimatedAvailableTokens: remainingTokens,
    estimatedAvailableCapacityFraction,
    confidence: clamp01(quotaConfidence + observationConfidence),
    lastObservedAt: Math.max(lastQuotaObservedAt, state?.lastObservedAt ?? 0),
  };
}

export function tier1CapacityPredictions(
  nodes: readonly RuntimeNode[],
  now: number = Date.now(),
  logicalModel?: string | null,
): Map<string, Tier1CapacityPrediction> {
  const membersByDomain = new Map<string, RuntimeNode[]>();
  for (const node of nodes) {
    const domainId = quotaDomainId(node, logicalModel);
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
  return Math.min(CAPACITY_FACTOR_MAX, 1 + (1 - capacityFraction) * CAPACITY_PRESSURE_WEIGHT * prediction.confidence);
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

  const state = stateFor(quotaDomainId(node, logicalModel), now);
  const sampleCount = Math.min(CAPACITY_SAMPLE_LIMIT, state.sampleCount + 1);
  state.observedSuccessRate = sampleEwma(state.observedSuccessRate, outcome === 'success' ? 1 : 0, sampleCount);
  if (isValidElapsed) {
    const requestsPerSecond = outcome === 'success' ? 1000 / Math.max(1, elapsedMs) : 0;
    state.observedRequestThroughput = sampleEwma(state.observedRequestThroughput, requestsPerSecond, sampleCount);
    if (outcome === 'success' && hasValidTokenCount) {
      const tokenThroughputSampleCount = Math.min(CAPACITY_SAMPLE_LIMIT, state.tokenThroughputSampleCount + 1);
      const tokensPerSecond = (consumedTokens * 1000) / Math.max(1, elapsedMs);
      state.observedTokenThroughput = sampleEwma(state.observedTokenThroughput, tokensPerSecond, tokenThroughputSampleCount);
      state.tokenThroughputSampleCount = tokenThroughputSampleCount;
    }
  }
  state.sampleCount = sampleCount;
  state.lastObservedAt = now;
}

export function __resetTier1CapacityForTests(): void {
  domainStates.clear();
}
