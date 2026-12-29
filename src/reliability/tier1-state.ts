import { resolvePhysicalModel } from '../config/registry.ts';
import { RUNTIME_TUNABLES } from '../config/runtime-vars.ts';
import type { RuntimeNode } from '../types/node.ts';
import type { RoutableRequest } from '../types/scheduler.ts';
import { cryptoRng } from '../utils/crypto-rng.ts';
import {
  __resetAdaptiveConcurrencyForTests,
  providerModelConcurrencyId,
  recordConcurrencyCongestion,
  releaseConcurrencySlot,
  tryAcquireConcurrencySlot,
} from './adaptive-concurrency.ts';
import { jitterCooldownMs } from './cooldown-jitter.ts';
import { hasConfiguredQuotaGroup, quotaDomainId } from './shared-credential-group.ts';
import { recordTier1QuotaCapacityObservation } from './tier1-capacity.ts';
import {
  FAILURE_STATE,
  TIER1_5XX_BASE_MS,
  TIER1_5XX_MAX_MS,
  TIER1_429_ACCOUNT_ESCALATION_MODELS,
  TIER1_429_ACCOUNT_ESCALATION_WINDOW_MS,
  TIER1_429_PROBE_GATE_MS,
  TIER1_CIRCUIT_COOLDOWN_FLOOR_MS,
  TIER1_COOLDOWN_DEFAULT_MS,
  TIER1_COOLDOWN_MAX_MS,
  TIER1_EWMA_ALPHA,
  TIER1_FAILURE_STREAK_WINDOW_MS,
  TIER1_FAILURE_THRESHOLD,
  TIER1_FAST_COOLDOWN_MS,
  TIER1_FORBIDDEN_LADDER_MS,
  TIER1_HALF_OPEN_SUCCESS_THRESHOLD,
  TIER1_MODEL_MISSING_LADDER_MS,
  TIER1_OUTLIER_CONSECUTIVE_THRESHOLD,
  TIER1_OUTLIER_MULTIPLIER,
  TIER1_OVERSIZE_MEMORY_MS,
  TIER1_SIBLING_WAKE_MIN_REMAINING_MS,
  TIER1_TIMEOUT_BASE_MS,
  TIER1_TIMEOUT_MAX_MS,
  type Tier1AccountRuntime,
  type Tier1ConcurrencyLease,
  type Tier1ConcurrencyOutcome,
  type Tier1ConcurrencyScope,
  type Tier1ModelRuntime,
  type Tier1Outcome,
  type Tier1ReleaseToken,
  type Tier1SharedCooldown,
} from './tier1-definitions.ts';
import {
  __resetTier1QuotaDomainsForTests,
  recordTier1QuotaReport as applyTier1QuotaReport,
  isTier1QuotaDomainEligible,
  normalizeQuotaWindow,
  releaseTier1QuotaReservation,
  reserveTier1Quota,
  tier1QuotaReservationForToken,
} from './tier1-quota.ts';
import { tier1Accounts as accounts, getTier1Account, getTier1Model, resetTier1StoreForTests } from './tier1-store.ts';

export { classifyTier1Failure } from './tier1-decision.ts';
export type {
  Tier1AccountRuntime,
  Tier1ConcurrencyLease,
  Tier1ConcurrencyOutcome,
  Tier1ConcurrencyScope,
  Tier1FailureInput,
  Tier1FailureState,
  Tier1ModelRuntime,
  Tier1Outcome,
  Tier1QuotaState,
  Tier1ReleaseToken,
  Tier1SharedCooldown,
} from './tier1-definitions.ts';
export {
  TIER1_5XX_BASE_MS,
  TIER1_5XX_MAX_MS,
  TIER1_429_ACCOUNT_ESCALATION_MODELS,
  TIER1_429_ACCOUNT_ESCALATION_WINDOW_MS,
  TIER1_429_PROBE_GATE_MS,
  TIER1_CIRCUIT_COOLDOWN_FLOOR_MS,
  TIER1_COOLDOWN_DEFAULT_MS,
  TIER1_COOLDOWN_MAX_MS,
  TIER1_EWMA_ALPHA,
  TIER1_FAILURE_STATES,
  TIER1_FAILURE_STREAK_WINDOW_MS,
  TIER1_FAILURE_THRESHOLD,
  TIER1_FAST_COOLDOWN_MS,
  TIER1_FORBIDDEN_LADDER_MS,
  TIER1_HALF_OPEN_SUCCESS_THRESHOLD,
  TIER1_MODEL_MISSING_LADDER_MS,
  TIER1_OUTLIER_CONSECUTIVE_THRESHOLD,
  TIER1_OUTLIER_MULTIPLIER,
  TIER1_OVERSIZE_MEMORY_MS,
  TIER1_SIBLING_WAKE_MIN_REMAINING_MS,
  TIER1_TIMEOUT_BASE_MS,
  TIER1_TIMEOUT_MAX_MS,
} from './tier1-definitions.ts';
export { snapshotTier1AccountRuntime, snapshotTier1Runtime, tier1LongCooldowns } from './tier1-diagnostics.ts';
export {
  recordTier1QuotaRetryAfter,
  recordTier1QuotaSignal,
  settleTier1Quota,
  tier1QuotaState,
} from './tier1-quota.ts';
export { getTier1Account, getTier1Model, getTier1ModelPerf, tier1AccountInFlight } from './tier1-store.ts';

export function recordTier1QuotaReport(
  accountId: string,
  signal: Parameters<typeof applyTier1QuotaReport>[1],
  now: number = Date.now(),
  currentReservation?: Tier1ReleaseToken | null,
): boolean {
  const isAccepted = applyTier1QuotaReport(accountId, signal, now, currentReservation);
  if (
    isAccepted &&
    currentReservation?.quotaDomainId &&
    signal &&
    typeof signal.remainingTokens === 'number' &&
    Number.isSafeInteger(signal.remainingTokens) &&
    signal.remainingTokens >= 0
  ) {
    const resetAtMs = typeof signal.resetAtMs === 'number' && Number.isFinite(signal.resetAtMs) ? signal.resetAtMs : 0;
    recordTier1QuotaCapacityObservation(currentReservation.quotaDomainId, signal.remainingTokens, resetAtMs, now);
  }
  return isAccepted;
}

const PROBE_TIMEOUT_TUNABLE = RUNTIME_TUNABLES.find((entry) => entry.name === 'AIG_TIER1_PROBE_TIMEOUT_MS') ?? null;

type RateLimitProbeScope = { rateLimitRecoveryUntil: number };

export function tier1ConcurrencyLeases(node: RuntimeNode, modelId: string | null): Tier1ConcurrencyLease[] {
  const physicalModel = modelId ? resolvePhysicalModel(node, modelId) || modelId : '';
  const quotaId = quotaDomainId(node, modelId);
  const providerModelLease: Tier1ConcurrencyLease[] = modelId
    ? [{ scope: 'provider-model', id: providerModelConcurrencyId(node.provider, physicalModel) }]
    : [];
  const modelLease: Tier1ConcurrencyLease[] = modelId ? [{ scope: 'model', id: JSON.stringify([quotaId, physicalModel]) }] : [];
  const leases: Tier1ConcurrencyLease[] = [
    { scope: 'isolate', id: 'tier-1' },
    { scope: 'provider', id: JSON.stringify([node.tier, node.provider]) },
    ...providerModelLease,
    { scope: 'quota-domain', id: quotaId },
    { scope: 'node', id: node.id },
    ...modelLease,
  ];
  return leases;
}

export function recordTier1ConcurrencyCongestion(
  node: RuntimeNode,
  modelId: string | null,
  scope: Tier1ConcurrencyScope,
  now: number = Date.now(),
): void {
  const lease = tier1ConcurrencyLeases(node, modelId).find((candidate) => candidate.scope === scope);
  if (lease) recordConcurrencyCongestion(lease.scope, lease.id, now);
}

const probeGate: { v2: boolean; timeoutMs: number } = {
  v2: false,
  timeoutMs: PROBE_TIMEOUT_TUNABLE?.def ?? TIER1_429_PROBE_GATE_MS,
};

export function configureTier1ProbeGate(cfg: { v2?: boolean; timeoutMs?: number } = {}): void {
  probeGate.v2 = cfg.v2 === true;
  if (typeof cfg.timeoutMs === 'number' && Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs > 0) {
    const max = PROBE_TIMEOUT_TUNABLE?.max ?? 30_000;
    probeGate.timeoutMs = Math.min(Math.max(Math.round(cfg.timeoutMs), 1_000), max);
  } else {
    probeGate.timeoutMs = PROBE_TIMEOUT_TUNABLE?.def ?? TIER1_429_PROBE_GATE_MS;
  }
}

function tier1UpstreamModelOf(node: RuntimeNode, logicalModel: string): string {
  return node.models[logicalModel] || logicalModel;
}

function upstreamModelCooldownRemainingMs(account: Tier1AccountRuntime, upstreamModel: string, now: number): number {
  const until = account.upstreamModelCooldowns.get(upstreamModel) ?? 0;
  return until > now ? until - now : 0;
}

function recoveryGateMs(): number {
  if (!probeGate.v2) return TIER1_429_PROBE_GATE_MS;
  return jittered(probeGate.timeoutMs);
}

function rateLimitProbeBlocked(scope: RateLimitProbeScope, scopeInFlight: number, now: number): boolean {
  if (scope.rateLimitRecoveryUntil <= now) return false;
  if (!probeGate.v2) return true;
  return scopeInFlight > 0;
}

export function claimTier1Slot(
  node: RuntimeNode,
  now: number = Date.now(),
  modelId: string | null = null,
  maxInFlight: number | null = null,
  maxOutputTokens?: number,
): boolean {
  const account = getTier1Account(node.id);
  account.provider = node.provider;
  normalizeQuotaWindow(account, now);
  if (account.accountDisabled || account.accountCooldownUntil > now) return false;
  if (rateLimitProbeBlocked(account, account.inFlight, now)) return false;
  const model = modelId ? account.models.get(modelId) : null;
  if (modelId && upstreamModelCooldownRemainingMs(account, tier1UpstreamModelOf(node, modelId), now) > 0) return false;
  if (model && rateLimitProbeBlocked(model, model.inFlight, now)) return false;
  if (model?.failureState === FAILURE_STATE.HALF_OPEN && model.inFlight > 0) return false;
  if (maxInFlight !== null && maxInFlight > 0 && account.inFlight >= maxInFlight) return false;
  const acquiredConcurrencyLeases: Tier1ConcurrencyLease[] = [];
  for (const lease of tier1ConcurrencyLeases(node, modelId)) {
    if (!tryAcquireConcurrencySlot(lease.scope, lease.id, now, lease.scope === 'node' ? maxInFlight : null)) {
      for (const acquiredLease of acquiredConcurrencyLeases) {
        releaseConcurrencySlot(acquiredLease.scope, acquiredLease.id, 'neutral', now);
      }
      return false;
    }
    acquiredConcurrencyLeases.push(lease);
  }
  const quotaReservation = reserveTier1Quota(node, modelId, account, now, maxOutputTokens);
  if (!quotaReservation) {
    for (const acquiredLease of acquiredConcurrencyLeases) {
      releaseConcurrencySlot(acquiredLease.scope, acquiredLease.id, 'neutral', now);
    }
    return false;
  }
  account.inFlight++;
  if (modelId) getTier1Model(node.id, modelId).inFlight++;
  if (account.rateLimitRecoveryPending) {
    account.rateLimitRecoveryPending = false;
    account.rateLimitRecoveryUntil = now + recoveryGateMs();
  }
  if (model?.rateLimitRecoveryPending) {
    model.rateLimitRecoveryPending = false;
    model.rateLimitRecoveryUntil = now + recoveryGateMs();
  }
  return true;
}

export function makeTier1ReleaseToken(nodeOrId: RuntimeNode | string, modelId: string | null = null): Tier1ReleaseToken {
  const node = typeof nodeOrId === 'string' ? null : nodeOrId;
  const accountId = typeof nodeOrId === 'string' ? nodeOrId : nodeOrId.id;
  const account = accounts.get(accountId);
  const reservation = tier1QuotaReservationForToken(nodeOrId, modelId, account);
  const accountReserved =
    (reservation?.accountReserved ?? (account?.quotaRemainingRequests !== null && account?.quotaRemainingRequests !== undefined)) ? 1 : 0;
  const domainReserved = reservation?.domainReserved ? 1 : 0;
  return {
    accountId,
    modelId,
    released: false,
    settled: false,
    quotaReserved: accountReserved || domainReserved ? 1 : 0,
    quotaReported: false,
    accountQuotaReserved: accountReserved,
    domainQuotaReserved: domainReserved,
    accountQuotaReported: false,
    domainQuotaReported: false,
    ...(reservation?.quotaDomainId ? { quotaDomainId: reservation.quotaDomainId } : {}),
    quotaAccountState: reservation?.quotaAccountState ?? (node ? !hasConfiguredQuotaGroup(node, modelId) : true),
    ...(reservation ? { quotaReservationSequence: reservation.reservationSequence } : {}),
    ...(reservation ? { quotaTokenReserved: reservation.tokenReserved, quotaTokenReservationTracked: reservation.isTokenReservationTracked } : {}),
    concurrencyScopes: node ? tier1ConcurrencyLeases(node, modelId) : [],
  };
}

export function markTier1QuotaDispatched(token: Tier1ReleaseToken | null | undefined): void {
  if (token && !token.released && !token.settled) token.dispatched = true;
}

export function releaseTier1Slot(
  accountId: string,
  token: Tier1ReleaseToken | null | undefined,
  outcome: Tier1ConcurrencyOutcome = 'neutral',
  elapsedMs: number | null = null,
  now: number = Date.now(),
): boolean {
  if (!token || token.accountId !== accountId || token.released) return false;
  token.released = true;
  const account = accounts.get(accountId);
  if (account) {
    for (const lease of token.concurrencyScopes ?? []) {
      releaseConcurrencySlot(lease.scope, lease.id, outcome, now, elapsedMs);
    }
    account.inFlight = Math.max(0, account.inFlight - 1);
    const model = token.modelId ? account.models.get(token.modelId) : null;
    if (model) model.inFlight = Math.max(0, model.inFlight - 1);
  }
  releaseTier1QuotaReservation(account, token);
  return true;
}

function modelBlocked(model: Tier1ModelRuntime | null | undefined, now: number): boolean {
  return model?.disabled || (model?.cooldownUntil ?? 0) > now;
}

export function isTier1Eligible(
  node: RuntimeNode,
  req: RoutableRequest,
  now: number = Date.now(),
  knownModels?: ReadonlySet<string> | null,
  maxInFlight?: number | null,
): boolean {
  const upstreamModel = tier1UpstreamModelForRequest(node, req, knownModels);
  if (!upstreamModel) return false;
  const account = accounts.get(node.id);
  return isTier1RuntimeEligible(node, account, undefined, false, req, upstreamModel, now, maxInFlight);
}

export function isTier1CandidateEligible(
  node: RuntimeNode,
  req: RoutableRequest,
  now: number = Date.now(),
  knownModels?: ReadonlySet<string> | null,
  maxInFlight?: number | null,
): boolean {
  const account = accounts.get(node.id);
  const model = account?.models.get(req.model);
  transitionModelToHalfOpen(model, now);
  const upstreamModel = tier1UpstreamModelForRequest(node, req, knownModels);
  if (!upstreamModel) return false;
  return isTier1RuntimeEligible(node, account, model, true, req, upstreamModel, now, maxInFlight);
}

function tier1UpstreamModelForRequest(node: RuntimeNode, req: RoutableRequest, knownModels?: ReadonlySet<string> | null): string | null {
  if (node?.tier !== 'tier-1') return null;
  if (node.protocol !== req.protocol) return null;
  if (!Array.isArray(node.surfaces) || !node.surfaces.includes(req.surface)) return null;
  return resolvePhysicalModel(node, req.model, knownModels);
}

function isTier1RuntimeEligible(
  node: RuntimeNode,
  account: Tier1AccountRuntime | undefined,
  cachedModel: Tier1ModelRuntime | undefined,
  hasCachedModel: boolean,
  req: RoutableRequest,
  upstreamModel: string,
  now: number,
  maxInFlight?: number | null,
): boolean {
  if (!account) return isTier1QuotaDomainEligible(node, req.model, undefined, now);
  normalizeQuotaWindow(account, now);
  if (account.accountDisabled || account.accountCooldownUntil > now) return false;
  if (rateLimitProbeBlocked(account, account.inFlight, now)) return false;
  if (upstreamModelCooldownRemainingMs(account, upstreamModel, now) > 0) return false;
  const model = hasCachedModel ? cachedModel : account.models.get(req.model);
  if (modelBlocked(model, now) || (model && rateLimitProbeBlocked(model, model.inFlight, now))) return false;
  if (model?.failureState === FAILURE_STATE.HALF_OPEN && model.inFlight > 0) return false;
  if (exceedsOversizeCeiling(account, req.model, req.bodyChars, now)) return false;
  if (!isTier1QuotaDomainEligible(node, req.model, account, now)) return false;
  if (maxInFlight !== null && maxInFlight !== undefined && maxInFlight > 0 && account.inFlight >= maxInFlight) return false;
  return true;
}

function transitionModelToHalfOpen(model: Tier1ModelRuntime | undefined, now: number): void {
  if (model?.failureState === FAILURE_STATE.COOLDOWN && model.cooldownUntil <= now) {
    model.failureState = FAILURE_STATE.HALF_OPEN;
    model.halfOpenSuccesses = 0;
  }
}

export function maybeTransitionToHalfOpen(accountId: string, modelId: string, now: number = Date.now()): void {
  transitionModelToHalfOpen(accounts.get(accountId)?.models.get(modelId), now);
}

export function tier1CountDispatchableNodes(
  nodes: ReadonlyArray<RuntimeNode>,
  req: RoutableRequest,
  attempted: Set<string>,
  now: number = Date.now(),
  knownModels?: ReadonlySet<string> | null,
  maxInFlight?: number | null,
  maxCount?: number | null,
): number {
  const countLimit = maxCount == null || !Number.isFinite(maxCount) ? Infinity : Math.max(0, Math.trunc(maxCount));
  if (countLimit === 0) return 0;
  let count = 0;
  for (const node of nodes ?? []) {
    if (attempted.has(node.id)) continue;
    if (count >= countLimit) {
      maybeTransitionToHalfOpen(node.id, req.model, now);
      continue;
    }
    if (isTier1CandidateEligible(node, req, now, knownModels, maxInFlight)) count++;
  }
  return count;
}

export function tier1HasDispatchableNode(
  nodes: ReadonlyArray<RuntimeNode>,
  req: RoutableRequest,
  attempted: ReadonlySet<string>,
  now: number = Date.now(),
  knownModels?: ReadonlySet<string> | null,
  maxInFlight?: number | null,
): boolean {
  let hasDispatchableNode = false;
  for (const node of nodes ?? []) {
    if (attempted.has(node.id)) continue;
    if (hasDispatchableNode) {
      maybeTransitionToHalfOpen(node.id, req.model, now);
      continue;
    }
    if (isTier1CandidateEligible(node, req, now, knownModels, maxInFlight)) hasDispatchableNode = true;
  }
  return hasDispatchableNode;
}

export function recordTier1Ttft(accountId: string, modelId: string, observedMs: number, now: number = Date.now()): boolean {
  if (!Number.isFinite(observedMs) || observedMs < 0) return false;
  const model = getTier1Model(accountId, modelId);
  if (model.ttftEwma == null || model.sampleCount === 0) {
    model.ttftEwma = observedMs;
    model.consecutiveOutliers = 0;
  } else {
    const threshold = model.ttftEwma * TIER1_OUTLIER_MULTIPLIER;
    let effectiveSample = observedMs;
    if (observedMs > threshold) {
      model.consecutiveOutliers++;
      if (model.consecutiveOutliers < TIER1_OUTLIER_CONSECUTIVE_THRESHOLD) effectiveSample = threshold;
    } else {
      model.consecutiveOutliers = 0;
    }
    model.ttftEwma = TIER1_EWMA_ALPHA * effectiveSample + (1 - TIER1_EWMA_ALPHA) * model.ttftEwma;
  }
  model.sampleCount++;
  model.lastObservedAt = now;
  return true;
}

function exponential(base: number, max: number, count: number): number {
  return Math.min(max, base * 2 ** Math.max(0, count - 1));
}

function jittered(ms: number): number {
  return jitterCooldownMs(ms, cryptoRng());
}

function modelCooldownMs(model: Tier1ModelRuntime, outcome: Tier1Outcome): number {
  if (outcome.backoff === 'rate_limit') return Math.max(0, outcome.cooldownMs ?? 0);
  if ((outcome.cooldownMs ?? 0) > 0) {
    return Math.min(outcome.cooldownMs ?? 0, TIER1_COOLDOWN_MAX_MS);
  }
  if (outcome.backoff === 'timeout') return jittered(exponential(TIER1_TIMEOUT_BASE_MS, TIER1_TIMEOUT_MAX_MS, model.consecutiveFailures));
  if (outcome.backoff === 'server') return jittered(exponential(TIER1_5XX_BASE_MS, TIER1_5XX_MAX_MS, model.consecutiveFailures));
  return jittered(exponential(TIER1_COOLDOWN_DEFAULT_MS, TIER1_COOLDOWN_MAX_MS, model.consecutiveFailures));
}

export function wakeTier1ProviderSiblings(provider: string, recoveredAccountId: string, modelId: string, now: number = Date.now()): string[] {
  const woken: string[] = [];
  for (const [id, account] of accounts) {
    if (id === recoveredAccountId || account.provider !== provider || account.accountDisabled) continue;
    if (
      account.accountCooldownReason === 'rate_limit' &&
      !account.accountCooldownIsQuota &&
      account.accountCooldownUntil - now >= TIER1_SIBLING_WAKE_MIN_REMAINING_MS
    ) {
      account.accountCooldownUntil = now;
      woken.push(id);
    }
    const model = account.models.get(modelId);
    if (model?.cooldownReason === 'rate_limit' && !model.cooldownIsQuota && model.cooldownUntil - now >= TIER1_SIBLING_WAKE_MIN_REMAINING_MS) {
      model.cooldownUntil = now;
      if (!woken.includes(id)) woken.push(id);
    }
  }
  return woken;
}

export function recordTier1UpstreamModelServed(accountId: string, upstreamModel: string): void {
  accounts.get(accountId)?.upstreamModelMisses.delete(upstreamModel);
}

export function recordTier1Oversize(accountId: string, modelId: string, requestChars: number, now: number = Date.now()): void {
  if (!Number.isFinite(requestChars) || requestChars <= 0) return;
  const account = getTier1Account(accountId);
  const known = account.oversizeCeilings.get(modelId);
  const chars = known && known.until > now ? Math.min(known.chars, requestChars) : requestChars;
  account.oversizeCeilings.set(modelId, { chars, until: now + TIER1_OVERSIZE_MEMORY_MS });
}

function exceedsOversizeCeiling(account: Tier1AccountRuntime, modelId: string, requestChars: number | undefined, now: number): boolean {
  if (!requestChars || account.oversizeCeilings.size === 0) return false;
  const ceiling = account.oversizeCeilings.get(modelId);
  if (!ceiling) return false;
  if (ceiling.until <= now) {
    account.oversizeCeilings.delete(modelId);
    return false;
  }
  return requestChars >= ceiling.chars;
}

export function decideTier1RateLimitScope(accountId: string, modelId: string, now: number = Date.now()): 'model' | 'account' {
  const account = getTier1Account(accountId);
  const cutoff = now - TIER1_429_ACCOUNT_ESCALATION_WINDOW_MS;
  for (const [id, at] of account.recentRateLimitedModels) {
    if (at <= cutoff) account.recentRateLimitedModels.delete(id);
  }
  account.recentRateLimitedModels.set(modelId, now);
  if (account.consecutiveRateLimits > 0 || account.accountCooldownUntil > now) return 'account';
  return account.recentRateLimitedModels.size >= TIER1_429_ACCOUNT_ESCALATION_MODELS ? 'account' : 'model';
}

export function applyTier1Outcome(accountId: string, modelId: string, outcome: Tier1Outcome | null | undefined, now: number = Date.now()): void {
  if (!outcome || outcome.action === 'neutral' || outcome.scope === 'none') return;
  const account = getTier1Account(accountId);

  if (outcome.scope === 'upstream_model') {
    const lapsed = (account.upstreamModelCooldowns.get(modelId) ?? 0) <= now;
    const misses = (account.upstreamModelMisses.get(modelId) ?? 0) + (lapsed ? 1 : 0);
    account.upstreamModelMisses.set(modelId, Math.max(1, misses));
    const ladderMs = TIER1_MODEL_MISSING_LADDER_MS[Math.min(Math.max(1, misses), TIER1_MODEL_MISSING_LADDER_MS.length) - 1] ?? 0;
    const cooldownMs = Math.min(Math.max(0, outcome.cooldownMs ?? 0, ladderMs), TIER1_COOLDOWN_MAX_MS);
    if (cooldownMs > 0) {
      const until = now + cooldownMs;
      account.upstreamModelCooldowns.set(modelId, Math.max(account.upstreamModelCooldowns.get(modelId) ?? 0, until));
    }
    return;
  }

  if (outcome.action === 'disable') {
    const ms = Math.max(0, outcome.cooldownMs ?? 0);
    if (ms > 0) {
      if (outcome.scope === 'account') {
        account.accountDisabled = false;
        account.accountCooldownUntil = Math.max(account.accountCooldownUntil, now + ms);
        account.accountCooldownReason = outcome.reason;
      } else {
        const model = getTier1Model(accountId, modelId);
        model.disabled = false;
        model.failureState = FAILURE_STATE.COOLDOWN;
        model.cooldownUntil = Math.max(model.cooldownUntil, now + ms);
        model.cooldownReason = outcome.reason;
      }
      return;
    }
    if (outcome.scope === 'account') {
      account.accountDisabled = true;
      account.accountCooldownReason = outcome.reason;
    } else {
      const model = getTier1Model(accountId, modelId);
      model.disabled = true;
      model.failureState = FAILURE_STATE.DISABLED;
      model.cooldownReason = outcome.reason;
    }
    return;
  }
  if (outcome.scope === 'account') {
    if (outcome.backoff === 'rate_limit') {
      const cooldownMs = Math.max(0, outcome.cooldownMs ?? 0);
      if (cooldownMs <= 0) return;
      account.consecutiveRateLimits++;
      if (outcome.scopeAmbiguous) account.scopeAmbiguous429 = true;
      account.accountCooldownUntil = Math.max(account.accountCooldownUntil, now + cooldownMs);
      account.accountCooldownReason = outcome.reason;
      account.accountCooldownIsQuota = outcome.isQuota === true;
      account.rateLimitRecoveryPending = true;
      account.rateLimitRecoveryUntil = 0;
      return;
    }
    account.consecutiveAccountFailures++;
    account.accountCooldownUntil = Math.max(account.accountCooldownUntil, now + (outcome.cooldownMs || TIER1_COOLDOWN_DEFAULT_MS));
    account.accountCooldownReason = outcome.reason;
    return;
  }

  if (outcome.backoff === 'forbidden') {
    const model = getTier1Model(accountId, modelId);
    if (model.cooldownUntil <= now) model.consecutiveForbidden++;
    const ceiling = Math.max(0, outcome.cooldownMs ?? 0);
    const step = TIER1_FORBIDDEN_LADDER_MS[model.consecutiveForbidden - 1];
    const cooldownMs = step === undefined ? ceiling : Math.min(step, ceiling);
    if (cooldownMs > 0) {
      model.cooldownUntil = Math.max(model.cooldownUntil, now + cooldownMs);
      model.cooldownReason = outcome.reason;
    }
    return;
  }

  const rateLimited = outcome.backoff === 'rate_limit';
  if (rateLimited && (outcome.cooldownMs ?? 0) <= 0) return;
  const model = getTier1Model(accountId, modelId);
  if (outcome.scopeAmbiguous) model.scopeAmbiguous429 = true;
  if (rateLimited) model.consecutiveRateLimits++;
  else model.consecutiveRateLimits = 0;
  if (outcome.counted) {
    if (model.lastCountedFailureAt === 0 || now - model.lastCountedFailureAt > TIER1_FAILURE_STREAK_WINDOW_MS) {
      model.consecutiveFailures = 0;
    }
    model.consecutiveFailures++;
    model.lastCountedFailureAt = now;
  }

  const halfOpenFailure = model.failureState === FAILURE_STATE.HALF_OPEN;
  const thresholdReached = outcome.counted === true && model.consecutiveFailures >= TIER1_FAILURE_THRESHOLD;
  const fastCooldown = outcome.counted === true && model.consecutiveFailures === 2 && !halfOpenFailure;
  if (halfOpenFailure || thresholdReached || fastCooldown || rateLimited || (outcome.cooldownMs ?? 0) > 0) {
    const cooldownMs =
      !rateLimited && (halfOpenFailure || thresholdReached)
        ? Math.max(TIER1_CIRCUIT_COOLDOWN_FLOOR_MS, modelCooldownMs(model, outcome))
        : fastCooldown
          ? Math.max(TIER1_FAST_COOLDOWN_MS, modelCooldownMs(model, outcome))
          : modelCooldownMs(model, outcome);
    model.cooldownUntil = Math.max(model.cooldownUntil, now + cooldownMs);
    model.cooldownReason = outcome.reason;
    if (rateLimited) {
      model.rateLimitRecoveryPending = true;
      model.rateLimitRecoveryUntil = 0;
      model.cooldownIsQuota = outcome.isQuota === true;
    }
    if (halfOpenFailure || thresholdReached || fastCooldown) {
      model.failureState = FAILURE_STATE.COOLDOWN;
      model.halfOpenSuccesses = 0;
    }
  }
}

function clearRateLimitRecoveryIfProven(account: Tier1AccountRuntime, model: Tier1ModelRuntime, now: number): void {
  const accountRecoveryProbe =
    account.accountCooldownReason === 'rate_limit' &&
    account.accountCooldownUntil <= now &&
    !account.rateLimitRecoveryPending &&
    account.rateLimitRecoveryUntil > 0;
  if (accountRecoveryProbe) {
    account.consecutiveRateLimits = 0;
    account.accountCooldownUntil = 0;
    account.accountCooldownReason = null;
    account.scopeAmbiguous429 = false;
    account.rateLimitRecoveryPending = false;
    account.rateLimitRecoveryUntil = 0;
    account.accountCooldownIsQuota = false;
  }
  const modelRecoveryProbe =
    model.cooldownReason === 'rate_limit' && model.cooldownUntil <= now && !model.rateLimitRecoveryPending && model.rateLimitRecoveryUntil > 0;
  if (modelRecoveryProbe) {
    model.consecutiveRateLimits = 0;
    model.cooldownUntil = 0;
    model.cooldownReason = null;
    model.scopeAmbiguous429 = false;
    model.rateLimitRecoveryPending = false;
    model.rateLimitRecoveryUntil = 0;
    model.cooldownIsQuota = false;
  }
}

export function commitTier1RecoveryProbe(accountId: string, modelId: string, now: number = Date.now()): boolean {
  if (!probeGate.v2) return false;
  const account = getTier1Account(accountId);
  const model = getTier1Model(accountId, modelId);
  const armedBefore =
    (account.accountCooldownReason === 'rate_limit' && account.rateLimitRecoveryUntil > 0) ||
    (model.cooldownReason === 'rate_limit' && model.rateLimitRecoveryUntil > 0);
  clearRateLimitRecoveryIfProven(account, model, now);
  const armedAfter =
    (account.accountCooldownReason === 'rate_limit' && account.rateLimitRecoveryUntil > 0) ||
    (model.cooldownReason === 'rate_limit' && model.rateLimitRecoveryUntil > 0);
  return armedBefore && !armedAfter;
}

export function recordTier1Success(accountId: string, modelId: string, now: number = Date.now()): void {
  const account = getTier1Account(accountId);
  const model = getTier1Model(accountId, modelId);
  account.consecutiveAccountFailures = 0;

  clearRateLimitRecoveryIfProven(account, model, now);

  model.consecutiveFailures = 0;
  model.lastCountedFailureAt = 0;
  model.consecutiveForbidden = 0;
  account.recentRateLimitedModels.delete(modelId);
  if (model.failureState === FAILURE_STATE.HALF_OPEN) {
    model.halfOpenSuccesses++;
    if (model.halfOpenSuccesses >= TIER1_HALF_OPEN_SUCCESS_THRESHOLD) {
      model.failureState = FAILURE_STATE.NORMAL;
      model.halfOpenSuccesses = 0;
      model.cooldownUntil = 0;
      model.cooldownReason = null;
    }
  }
}

export type Tier1BlockingWait = { waitMs: number; auth: boolean };

export function tier1BlockingWaitInfo(node: RuntimeNode, modelId: string, now: number = Date.now()): Tier1BlockingWait {
  const account = accounts.get(node.id);
  if (!account || account.accountDisabled) return { waitMs: Infinity, auth: false };
  if (account.accountCooldownUntil > now) {
    return { waitMs: account.accountCooldownUntil - now, auth: account.accountCooldownReason === 'auth' };
  }
  if (account.rateLimitRecoveryUntil > now) return { waitMs: account.rateLimitRecoveryUntil - now, auth: false };
  if (account.quotaState === 'exhausted_until' && account.quotaResetAt > now) {
    return { waitMs: account.quotaResetAt - now, auth: false };
  }
  const upstreamModelWait = upstreamModelCooldownRemainingMs(account, tier1UpstreamModelOf(node, modelId), now);
  if (upstreamModelWait > 0) return { waitMs: upstreamModelWait, auth: false };
  const model = account.models.get(modelId);
  if (model?.disabled) return { waitMs: Infinity, auth: false };
  if (model && model.cooldownUntil > now) {
    return { waitMs: model.cooldownUntil - now, auth: model.cooldownReason === 'auth' };
  }
  if (model && model.rateLimitRecoveryUntil > now) return { waitMs: model.rateLimitRecoveryUntil - now, auth: false };
  if (model?.failureState === FAILURE_STATE.HALF_OPEN && model.inFlight > 0) return { waitMs: 1_000, auth: false };
  return { waitMs: Infinity, auth: false };
}

export function tier1BlockingWaitMs(node: RuntimeNode, modelId: string, now: number = Date.now()): number {
  return tier1BlockingWaitInfo(node, modelId, now).waitMs;
}

export function adoptTier1Cooldown(entry: Tier1SharedCooldown, now: number = Date.now()): void {
  if (!(entry.until > now)) return;
  if (entry.model) {
    const model = getTier1Model(entry.node, entry.model);
    if (entry.until > model.cooldownUntil) {
      model.cooldownUntil = entry.until;
      model.cooldownReason = entry.reason;
    }
    return;
  }
  const account = getTier1Account(entry.node);
  if (entry.until <= account.accountCooldownUntil) return;
  account.accountCooldownUntil = entry.until;
  account.accountCooldownReason = entry.reason;
  if (entry.reason === 'rate_limit') {
    account.accountCooldownIsQuota = entry.quota === true;
    account.rateLimitRecoveryPending = true;
    account.rateLimitRecoveryUntil = 0;
  }
}

export function __resetTier1StateForTests(): void {
  resetTier1StoreForTests();
  __resetAdaptiveConcurrencyForTests();
  __resetTier1QuotaDomainsForTests();
}
