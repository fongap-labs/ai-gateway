import type { Tier1ConcurrencyOutcome, Tier1ConcurrencyScope } from './tier1-definitions.ts';

const CONCURRENCY_DOMAIN_LIMIT = 1024;
const RECOVERY_WINDOW_MS = 60_000;
const SUCCESS_SAMPLES_PER_INCREASE = 8;
const LATENCY_SLOW_MULTIPLIER = 1.5;
const LATENCY_CONGESTION_SAMPLES = 3;
const LATENCY_BASELINE_ALPHA = 0.1;

type DomainState = {
  softLimit: number | null;
  active: number;
  startedTotal: number;
  completedTotal: number;
  deniedTotal: number;
  congestionCount: number;
  successesSinceIncrease: number;
  lastCongestionAt: number;
  lastObservedAt: number;
  recoveryUntil: number;
  latencyBaselineMs: number | null;
  slowLatencySamples: number;
};

// Nested by scope so hot-path lookups avoid building a JSON key per attempt.
const domains = new Map<ConcurrencyScope, Map<string, DomainState>>();

function domainMap(scope: ConcurrencyScope): Map<string, DomainState> | undefined {
  return domains.get(scope);
}

function domainCount(): number {
  let count = 0;
  for (const scopeDomains of domains.values()) count += scopeDomains.size;
  return count;
}

export type ConcurrencyScope = Tier1ConcurrencyScope;
export type ConcurrencyOutcome = Tier1ConcurrencyOutcome;

export function providerModelConcurrencyId(provider: string, modelId: string): string {
  return JSON.stringify([provider, modelId]);
}

export function concurrencyDomainKey(scope: ConcurrencyScope, id: string): string {
  return JSON.stringify([scope, id]);
}

function emptyDomain(now: number): DomainState {
  return {
    softLimit: null,
    active: 0,
    startedTotal: 0,
    completedTotal: 0,
    deniedTotal: 0,
    congestionCount: 0,
    successesSinceIncrease: 0,
    lastCongestionAt: 0,
    lastObservedAt: now,
    recoveryUntil: 0,
    latencyBaselineMs: null,
    slowLatencySamples: 0,
  };
}

function evictInactiveDomain(): void {
  let oldestScope: ConcurrencyScope | null = null;
  let oldestKey: string | null = null;
  let oldestAt = Infinity;
  for (const [scope, scopeDomains] of domains) {
    for (const [key, state] of scopeDomains) {
      if (state.active > 0) continue;
      if (state.lastObservedAt < oldestAt) {
        oldestAt = state.lastObservedAt;
        oldestScope = scope;
        oldestKey = key;
      }
    }
  }
  if (oldestScope !== null && oldestKey !== null) {
    const scopeDomains = domains.get(oldestScope);
    scopeDomains?.delete(oldestKey);
    if (scopeDomains && scopeDomains.size === 0) domains.delete(oldestScope);
  }
}

function getDomain(scope: ConcurrencyScope, id: string, now: number): DomainState | null {
  const scopeDomains = domains.get(scope);
  const existing = scopeDomains?.get(id);
  if (existing) return existing;
  if (domainCount() >= CONCURRENCY_DOMAIN_LIMIT) {
    evictInactiveDomain();
    if (domainCount() >= CONCURRENCY_DOMAIN_LIMIT) return null;
  }
  let target = domains.get(scope);
  if (!target) {
    target = new Map<string, DomainState>();
    domains.set(scope, target);
  }
  const state = emptyDomain(now);
  target.set(id, state);
  return state;
}

function effectiveLimit(state: DomainState, hardLimit?: number | null): number {
  const configuredLimit = Number.isSafeInteger(hardLimit) && (hardLimit ?? 0) > 0 ? (hardLimit as number) : Infinity;
  return state.softLimit === null ? configuredLimit : Math.min(state.softLimit, configuredLimit);
}

export function tryAcquireConcurrencySlot(scope: ConcurrencyScope, id: string, now: number = Date.now(), hardLimit?: number | null): boolean {
  const state = getDomain(scope, id, now);
  if (!state) return false;
  if (state.active >= effectiveLimit(state, hardLimit)) {
    state.deniedTotal++;
    state.lastObservedAt = now;
    return false;
  }
  state.active++;
  state.startedTotal++;
  state.lastObservedAt = now;
  return true;
}

function decreaseLimit(state: DomainState, now: number, observedActive: number): void {
  const previousLimit = state.softLimit ?? observedActive;
  state.softLimit = Math.max(1, Math.floor(previousLimit * 0.5));
  state.congestionCount++;
  state.lastCongestionAt = now;
  state.recoveryUntil = now + RECOVERY_WINDOW_MS;
  state.successesSinceIncrease = 0;
  state.slowLatencySamples = 0;
  state.lastObservedAt = now;
}

export function recordConcurrencyCongestion(scope: ConcurrencyScope, id: string, now: number = Date.now()): void {
  const state = getDomain(scope, id, now);
  if (!state) return;
  decreaseLimit(state, now, Math.max(1, state.active + 1));
}

function observeSuccessLatency(state: DomainState, elapsedMs: number, now: number): void {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return;
  const observedActive = state.active + 1;
  if (state.latencyBaselineMs === null) {
    state.latencyBaselineMs = elapsedMs;
    return;
  }
  const hasConcurrencyPressure = observedActive >= (state.softLimit ?? 2);
  const isSlow = elapsedMs >= state.latencyBaselineMs * LATENCY_SLOW_MULTIPLIER;
  if (hasConcurrencyPressure && isSlow) {
    state.slowLatencySamples++;
    if (state.slowLatencySamples >= LATENCY_CONGESTION_SAMPLES) {
      decreaseLimit(state, now, observedActive);
      state.latencyBaselineMs = elapsedMs;
    }
    return;
  }
  state.slowLatencySamples = 0;
  state.latencyBaselineMs = state.latencyBaselineMs * (1 - LATENCY_BASELINE_ALPHA) + elapsedMs * LATENCY_BASELINE_ALPHA;
}

export function releaseConcurrencySlot(
  scope: ConcurrencyScope,
  id: string,
  outcome: ConcurrencyOutcome,
  now: number = Date.now(),
  elapsedMs?: number | null,
): boolean {
  const state = domainMap(scope)?.get(id);
  if (!state || state.active === 0) return false;
  state.active--;
  state.completedTotal++;
  state.lastObservedAt = now;
  if (outcome !== 'success') return true;

  if (elapsedMs !== null && elapsedMs !== undefined) observeSuccessLatency(state, elapsedMs, now);
  if (state.softLimit === null || now < state.recoveryUntil) return true;
  state.successesSinceIncrease++;
  if (state.successesSinceIncrease >= SUCCESS_SAMPLES_PER_INCREASE) {
    state.softLimit++;
    state.successesSinceIncrease = 0;
    state.lastObservedAt = now;
  }
  return true;
}

export function snapshotConcurrencyDomain(
  scope: ConcurrencyScope,
  id: string,
): {
  softLimit: number | null;
  active: number;
  started: number;
  completed: number;
  denied: number;
  congestionCount: number;
  recoveryUntilMs: number;
  latencyBaselineMs: number | null;
  slowLatencySamples: number;
} | null {
  const state = domainMap(scope)?.get(id);
  if (!state) return null;
  return {
    softLimit: state.softLimit,
    active: state.active,
    started: state.startedTotal,
    completed: state.completedTotal,
    denied: state.deniedTotal,
    congestionCount: state.congestionCount,
    recoveryUntilMs: Math.max(0, state.recoveryUntil),
    latencyBaselineMs: state.latencyBaselineMs,
    slowLatencySamples: state.slowLatencySamples,
  };
}

export function recordConcurrencyDenial(scope: ConcurrencyScope, id: string, now: number = Date.now()): void {
  const state = getDomain(scope, id, now);
  if (!state) return;
  state.deniedTotal++;
  state.lastObservedAt = now;
}

export function __resetAdaptiveConcurrencyForTests(): void {
  domains.clear();
}
