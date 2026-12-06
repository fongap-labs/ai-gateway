import type { RuntimeNode } from '../types/node.ts';
import type { NodeState } from '../types/reliability.ts';
import type { EndpointState, QuotaRuntimeState, RuntimeAvailability, RuntimeStateStore } from '../types/runtime-state.ts';
import { HEALTH_INITIAL, peekNodeState } from './node-state.ts';
import { tier1QuotaState } from './tier1-quota.ts';
import { getTier1ModelPerf, tier1Accounts } from './tier1-store.ts';

function remainingMs(until: number, now: number): number {
  return until > now ? until - now : 0;
}

const UNKNOWN_QUOTA: QuotaRuntimeState = Object.freeze({
  state: 'unknown',
  resetAtMs: 0,
  remainingRequests: null,
  remainingTokens: null,
  source: null,
});

const TIER1_QUOTA_STATE = Object.freeze({
  normal: 'healthy',
  near_limit: 'near_limit',
  exhausted_until: 'exhausted',
} as const);

const tier1QuotaOf = (accountId: string, now: number): QuotaRuntimeState => {
  const account = tier1Accounts.get(accountId);
  if (!account) return UNKNOWN_QUOTA;
  if (account.quotaResetAt > 0 && account.quotaResetAt <= now) {
    return UNKNOWN_QUOTA;
  }
  const state = tier1QuotaState(accountId, now);
  if (account.quotaRemainingRequests === null && account.quotaRemainingTokens === null && state === 'normal') {
    return UNKNOWN_QUOTA;
  }
  return {
    state: TIER1_QUOTA_STATE[state],
    resetAtMs: account.quotaResetAt > now ? account.quotaResetAt : 0,
    remainingRequests: account.quotaRemainingRequests,
    remainingTokens: account.quotaRemainingTokens,
    source: account.quotaSource,
  };
};

const tier1Endpoint = (accountId: string, now: number): EndpointState => {
  const account = tier1Accounts.get(accountId);
  const cooldownRemainingMs = remainingMs(account?.accountCooldownUntil ?? 0, now);
  return {
    availability: account?.accountDisabled ? 'unavailable' : cooldownRemainingMs > 0 ? 'cooling' : 'available',
    inFlight: account?.inFlight ?? 0,
    cooldownRemainingMs,
    cooldownReason: cooldownRemainingMs > 0 ? (account?.accountCooldownReason ?? null) : null,
    circuit: null,
    health: null,
    ttftEwmaMs: null,
    latencyEwmaMs: null,
    lastUsedAt: 0,
  };
};

export const tier1RuntimeStateStore: RuntimeStateStore = {
  endpoint: (accountId, now = Date.now()) => tier1Endpoint(accountId, now),
  account: (accountId, now = Date.now()) => {
    const account = tier1Accounts.get(accountId);
    return {
      disabled: account?.accountDisabled ?? false,
      cooldownRemainingMs: remainingMs(account?.accountCooldownUntil ?? 0, now),
      quota: tier1QuotaOf(accountId, now),
      inFlight: account?.inFlight ?? 0,
    };
  },
  model: (accountId, modelId, now = Date.now()) => {
    const model = getTier1ModelPerf(accountId, modelId);
    if (!model) return null;
    return {
      supported: model.supported,
      cooldownRemainingMs: remainingMs(model.cooldownUntil, now),
      failureState: model.failureState,
      ttftEwmaMs: model.ttftEwma,
      latencyEwmaMs: null,
      sampleCount: model.sampleCount,
    };
  },
};

const NODE_AVAILABILITY = Object.freeze({
  yes: 'available',
  probe: 'probing',
  no: 'unavailable',
} as const);

function nodeAvailability(state: Readonly<NodeState> | null, now: number): RuntimeAvailability {
  if (!state) return 'available';
  if (state.cooldownUntil > now) return NODE_AVAILABILITY.no;
  if (state.circuitState === 'closed') return NODE_AVAILABILITY.yes;
  if (state.circuitState === 'open') return NODE_AVAILABILITY.probe;
  return state.probeInFlight ? NODE_AVAILABILITY.no : NODE_AVAILABILITY.probe;
}

export const nodeRuntimeStateStore: RuntimeStateStore = {
  endpoint: (nodeId, now = Date.now()) => {
    const s = peekNodeState(nodeId);
    return {
      availability: nodeAvailability(s, now),
      inFlight: s?.activeRequests ?? 0,
      cooldownRemainingMs: remainingMs(s?.cooldownUntil ?? 0, now),
      cooldownReason: s && s.cooldownUntil > now ? s.cooldownReason : null,
      circuit: s ? (s.circuitState === 'half-open' ? 'half_open' : s.circuitState) : 'closed',
      health: s?.healthScore ?? HEALTH_INITIAL,
      ttftEwmaMs: s && s.avgTtftMs > 0 ? s.avgTtftMs : null,
      latencyEwmaMs: s && s.avgLatencyMs > 0 ? s.avgLatencyMs : null,
      lastUsedAt: s?.lastUsedAt ?? 0,
    };
  },
  account: (nodeId, now = Date.now()) => {
    const s = peekNodeState(nodeId);
    return {
      disabled: false,
      cooldownRemainingMs: remainingMs(s?.cooldownUntil ?? 0, now),
      quota: UNKNOWN_QUOTA,
      inFlight: s?.activeRequests ?? 0,
    };
  },
  model: (nodeId, modelId, now = Date.now()) => {
    const state = peekNodeState(nodeId);
    const perf = state?.modelPerf.get(modelId) ?? null;
    const cooling = remainingMs(state?.modelCooldowns.get(modelId) ?? 0, now);
    if (!perf && cooling === 0) return null;
    return {
      supported: cooling === 0,
      cooldownRemainingMs: cooling,
      failureState: cooling > 0 ? 'cooldown' : 'normal',
      ttftEwmaMs: perf && perf.avgTtftMs > 0 ? perf.avgTtftMs : null,
      latencyEwmaMs: perf && perf.avgLatencyMs > 0 ? perf.avgLatencyMs : null,
      sampleCount: perf ? perf.ttftSamples : 0,
    };
  },
};

export function runtimeStateStoreFor(node: Pick<RuntimeNode, 'tier'>): RuntimeStateStore {
  return node.tier === 'tier-1' ? tier1RuntimeStateStore : nodeRuntimeStateStore;
}
