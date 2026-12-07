import type { RuntimeNode } from '../types/node.ts';
import { providerModelConcurrencyId, recordConcurrencyCongestion } from './adaptive-concurrency.ts';
import { tier1AccountInFlight } from './tier1-state.ts';

const TIER1_HEDGE_MAX_CONCURRENCY_PRESSURE = 0.75;

export const TIER1_PROVIDER_MODEL_429_WINDOW_MS = 90_000;
const TIER1_PROVIDER_MODEL_429_MILD_ACCOUNTS = 3;
const TIER1_PROVIDER_MODEL_429_STRONG_ACCOUNTS = 4;
const TIER1_PROVIDER_MODEL_429_MILD_FACTOR = 1.15;
const TIER1_PROVIDER_MODEL_429_STRONG_FACTOR = 1.35;

type Tier1ProviderModelRateLimitRuntime = {
  accounts: Map<string, number>;
};

const providerModelRateLimits = new Map<string, Tier1ProviderModelRateLimitRuntime>();

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function concurrencyPressure(inFlight: number): number {
  if (!Number.isFinite(inFlight) || inFlight <= 0) return 0;
  return clamp01(inFlight / (inFlight + 1));
}

function inFlightFactor(inFlight: number): number {
  return 1 + (Number.isFinite(inFlight) && inFlight > 0 ? inFlight : 0);
}

function affinityHeatFactor(baseAffinityFactor: number, pressure: number): number {
  return baseAffinityFactor + (1 - baseAffinityFactor) * pressure;
}

function providerModelKey(provider: string, upstreamModel: string): string {
  return `${provider}\u0000${upstreamModel}`;
}

function pruneProviderModelRateLimits(provider: string, upstreamModel: string, now: number): Tier1ProviderModelRateLimitRuntime | null {
  const key = providerModelKey(provider, upstreamModel);
  const runtime = providerModelRateLimits.get(key);
  if (!runtime) return null;
  const cutoff = now - TIER1_PROVIDER_MODEL_429_WINDOW_MS;
  for (const [accountId, observedAt] of runtime.accounts) {
    if (observedAt <= cutoff) runtime.accounts.delete(accountId);
  }
  if (runtime.accounts.size === 0) {
    providerModelRateLimits.delete(key);
    return null;
  }
  return runtime;
}

export function recordTier1ProviderModelRateLimit(provider: string, upstreamModel: string, accountId: string, now: number = Date.now()): boolean {
  if (!provider || !upstreamModel || !accountId) return false;
  const key = providerModelKey(provider, upstreamModel);
  const runtime = pruneProviderModelRateLimits(provider, upstreamModel, now) ?? { accounts: new Map<string, number>() };
  const wasKnownAccount = runtime.accounts.has(accountId);
  const wasBelowConcurrencyThreshold = runtime.accounts.size < TIER1_PROVIDER_MODEL_429_MILD_ACCOUNTS;
  runtime.accounts.set(accountId, now);
  providerModelRateLimits.set(key, runtime);
  const crossedConcurrencyThreshold =
    !wasKnownAccount && wasBelowConcurrencyThreshold && runtime.accounts.size >= TIER1_PROVIDER_MODEL_429_MILD_ACCOUNTS;
  if (crossedConcurrencyThreshold) {
    recordConcurrencyCongestion('provider-model', providerModelConcurrencyId(provider, upstreamModel), now);
  }
  return crossedConcurrencyThreshold;
}

export function recordTier1ProviderModelSuccess(provider: string, upstreamModel: string, accountId: string, now: number = Date.now()): void {
  const runtime = pruneProviderModelRateLimits(provider, upstreamModel, now);
  if (!runtime) return;

  if (!runtime.accounts.delete(accountId)) {
    let oldestAccount: string | null = null;
    let oldestAt = Infinity;
    for (const [candidateId, observedAt] of runtime.accounts) {
      if (observedAt < oldestAt) {
        oldestAt = observedAt;
        oldestAccount = candidateId;
      }
    }
    if (oldestAccount) runtime.accounts.delete(oldestAccount);
  }
  if (runtime.accounts.size === 0) {
    providerModelRateLimits.delete(providerModelKey(provider, upstreamModel));
  }
}

export function tier1ProviderModelRateLimitCount(provider: string, upstreamModel: string, now: number = Date.now()): number {
  return pruneProviderModelRateLimits(provider, upstreamModel, now)?.accounts.size ?? 0;
}

export function tier1ProviderModelHeatFactor(provider: string, upstreamModel: string, now: number = Date.now()): number {
  const count = tier1ProviderModelRateLimitCount(provider, upstreamModel, now);
  if (count >= TIER1_PROVIDER_MODEL_429_STRONG_ACCOUNTS) return TIER1_PROVIDER_MODEL_429_STRONG_FACTOR;
  if (count >= TIER1_PROVIDER_MODEL_429_MILD_ACCOUNTS) return TIER1_PROVIDER_MODEL_429_MILD_FACTOR;
  return 1;
}

export function tier1ConcurrencyPressure(node: RuntimeNode): number {
  return concurrencyPressure(tier1AccountInFlight(node.id));
}

function tier1HeatPressure(node: RuntimeNode): number {
  return tier1ConcurrencyPressure(node);
}

export function tier1InFlightFactor(node: RuntimeNode): number {
  return inFlightFactor(tier1AccountInFlight(node.id));
}

export function tier1AffinityHeatFactor(node: RuntimeNode, baseAffinityFactor: number): number {
  if (!Number.isFinite(baseAffinityFactor) || baseAffinityFactor >= 1) return 1;
  return affinityHeatFactor(baseAffinityFactor, tier1HeatPressure(node));
}

export function tier1SelectionHeatFactor(node: RuntimeNode, baseAffinityFactor: number): number {
  const inFlight = tier1AccountInFlight(node.id);
  const inFlightScore = inFlightFactor(inFlight);
  if (!Number.isFinite(baseAffinityFactor) || baseAffinityFactor >= 1) return inFlightScore;
  return inFlightScore * affinityHeatFactor(baseAffinityFactor, concurrencyPressure(inFlight));
}

export function tier1CanAcceptHedge(node: RuntimeNode): boolean {
  return tier1ConcurrencyPressure(node) < TIER1_HEDGE_MAX_CONCURRENCY_PRESSURE;
}

export function __resetTier1HeatForTests(): void {
  providerModelRateLimits.clear();
}
