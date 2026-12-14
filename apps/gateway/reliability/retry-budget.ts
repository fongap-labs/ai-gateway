import { rustRetryLimit } from '../../../rust/core.ts';
import { type FailureKind, KIND } from '../../../src/reliability/classify.ts';
import { credentialSlotId } from '../../../src/reliability/shared-credential-group.ts';
import type { RuntimeNode } from '../../../src/types/node.ts';

export const RETRY_BUDGET_RATIO = 0.2;
export const RETRY_INDEPENDENT_KEY_RATIO = 0.4;
export const RETRY_BUDGET_MIN = 3;
export const RETRY_DOMAIN_EXPANSION_PER_KEY = 1;
export const RETRY_DOMAIN_EXPANSION_MAX = 8;

export type RetryBudgetSignals = {
  failureKind?: unknown;
  remainingFreeCapacityFraction?: number | null;
  retrySuccessProbability?: number | null;
  retrySuccessConfidence?: number | null;
  remainingDeadlineMs?: number;
  expectedAttemptMs?: number;
  dispatchAmplification?: number;
};

export type RequestFailureDomains = Readonly<{
  retryCredentialWide: boolean;
  modelFallbackCredentialWide: boolean;
  providerWide: boolean;
}>;

const MODEL_FALLBACK_KEY_FAILURE_KINDS: ReadonlySet<string> = new Set([
  KIND.AUTH,
  KIND.SERVER,
  KIND.NETWORK,
  KIND.HEADERS_TIMEOUT,
  KIND.FIRST_EVENT_TIMEOUT,
  KIND.STREAM_INTERRUPTED,
]);

const FAILURE_PRESSURE: Readonly<Partial<Record<FailureKind, number>>> = Object.freeze({
  [KIND.SERVER]: 0.2,
  [KIND.NETWORK]: 0.35,
  [KIND.HEADERS_TIMEOUT]: 0.4,
  [KIND.FIRST_EVENT_TIMEOUT]: 0.4,
  [KIND.STREAM_INTERRUPTED]: 0.5,
  [KIND.NON_JSON_BODY]: 0.65,
  [KIND.EMPTY_200]: 0.65,
});

const RETRY_FAILURE_SIGNAL_CODE: Readonly<Partial<Record<FailureKind, number>>> = Object.freeze({
  [KIND.SERVER]: 1,
  [KIND.NETWORK]: 2,
  [KIND.HEADERS_TIMEOUT]: 3,
  [KIND.FIRST_EVENT_TIMEOUT]: 4,
  [KIND.STREAM_INTERRUPTED]: 5,
  [KIND.NON_JSON_BODY]: 6,
  [KIND.EMPTY_200]: 7,
});

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

function wasmSignal(value: unknown, minimum?: number, maximum?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return Number.NaN;
  if (minimum !== undefined && value < minimum) return Number.NaN;
  if (maximum !== undefined && value > maximum) return Number.NaN;
  return value;
}

function retryBudgetMultiplier(signals: RetryBudgetSignals | undefined, active: number, retrying: number): number {
  if (!signals) return 1;
  const weighted: Array<[number, number]> = [];
  if (typeof signals.failureKind === 'string' && isSpeculativeRetryAfter(signals.failureKind)) {
    weighted.push([0.2, FAILURE_PRESSURE[signals.failureKind as FailureKind] ?? 0.5]);
  }
  if (
    typeof signals.retrySuccessProbability === 'number' &&
    Number.isFinite(signals.retrySuccessProbability) &&
    signals.retrySuccessProbability >= 0 &&
    signals.retrySuccessProbability <= 1
  ) {
    const confidence =
      typeof signals.retrySuccessConfidence === 'number' &&
      Number.isFinite(signals.retrySuccessConfidence) &&
      signals.retrySuccessConfidence >= 0 &&
      signals.retrySuccessConfidence <= 1
        ? signals.retrySuccessConfidence
        : 1;
    const effectiveProbability = 0.5 + (signals.retrySuccessProbability - 0.5) * confidence;
    weighted.push([0.25, 1 - effectiveProbability]);
  }
  if (
    typeof signals.remainingFreeCapacityFraction === 'number' &&
    Number.isFinite(signals.remainingFreeCapacityFraction) &&
    signals.remainingFreeCapacityFraction >= 0 &&
    signals.remainingFreeCapacityFraction <= 1
  ) {
    weighted.push([0.2, 1 - signals.remainingFreeCapacityFraction]);
  }
  if (active > 0) weighted.push([0.15, clamp01(retrying / active)]);
  if (typeof signals.remainingDeadlineMs === 'number' && Number.isFinite(signals.remainingDeadlineMs) && signals.remainingDeadlineMs >= 0) {
    const expectedAttemptMs =
      typeof signals.expectedAttemptMs === 'number' && Number.isFinite(signals.expectedAttemptMs) && signals.expectedAttemptMs > 0
        ? signals.expectedAttemptMs
        : 500;
    weighted.push([0.15, clamp01(1 - signals.remainingDeadlineMs / expectedAttemptMs)]);
  }
  if (typeof signals.dispatchAmplification === 'number' && Number.isFinite(signals.dispatchAmplification)) {
    weighted.push([0.1, clamp01(signals.dispatchAmplification - 1)]);
  }
  const weightTotal = weighted.reduce((sum, [weight]) => sum + weight, 0);
  if (weightTotal === 0) return 1;
  const pressure = weighted.reduce((sum, [weight, value]) => sum + weight * value, 0) / weightTotal;
  return Math.max(0.35, 1 - 0.65 * pressure);
}

export function isIndependentKeyRecovery(previousNode: RuntimeNode | undefined, candidate: RuntimeNode): boolean {
  return previousNode !== undefined && credentialSlotId(previousNode) !== credentialSlotId(candidate);
}

export function isCredentialWideFailure(attempt: Readonly<Record<string, unknown>>): boolean {
  return classifyRequestFailureDomains(attempt).retryCredentialWide;
}

export function classifyRequestFailureDomains(attempt: Readonly<Record<string, unknown>>): RequestFailureDomains {
  if (attempt.dispatched !== true) {
    return { retryCredentialWide: false, modelFallbackCredentialWide: false, providerWide: false };
  }

  const kind = typeof attempt.kind === 'string' ? attempt.kind : '';
  const status = typeof attempt.status === 'number' && Number.isFinite(attempt.status) ? attempt.status : 0;
  const retryCredentialWide =
    status === 401 ||
    status === 504 ||
    kind === KIND.RATE_LIMIT ||
    kind === KIND.RATE_LIMIT_GLOBAL ||
    kind === KIND.HEADERS_TIMEOUT ||
    kind === KIND.FIRST_EVENT_TIMEOUT;
  const modelFallbackCredentialWide = retryCredentialWide || MODEL_FALLBACK_KEY_FAILURE_KINDS.has(kind);
  const providerWide =
    kind === KIND.HEADERS_TIMEOUT ||
    kind === KIND.FIRST_EVENT_TIMEOUT ||
    kind === KIND.NETWORK ||
    kind === KIND.STREAM_INTERRUPTED ||
    (kind === KIND.SERVER && status >= 500 && status < 600);

  return { retryCredentialWide, modelFallbackCredentialWide, providerWide };
}

export type RetryAttemptHistory = {
  nextIndex: number;
  dispatchedCredentialIds: Set<string>;
  credentialWideFailureCredentialIds: Set<string>;
  failedProviderIds: Set<string>;
};

export function createRetryAttemptHistory(): RetryAttemptHistory {
  return {
    nextIndex: 0,
    dispatchedCredentialIds: new Set(),
    credentialWideFailureCredentialIds: new Set(),
    failedProviderIds: new Set(),
  };
}

export function syncRetryAttemptHistory(
  history: RetryAttemptHistory,
  attempts: ReadonlyArray<Readonly<Record<string, unknown>>>,
  nodeById: ReadonlyMap<string, RuntimeNode>,
): void {
  while (history.nextIndex < attempts.length) {
    const attempt = attempts[history.nextIndex];
    history.nextIndex++;
    if (attempt?.dispatched !== true) continue;
    const nodeId = String(attempt.node_id ?? '');
    const node = nodeById.get(nodeId);
    if (!node) continue;
    const credentialId = credentialSlotId(node);
    history.dispatchedCredentialIds.add(credentialId);
    const failureDomains = classifyRequestFailureDomains(attempt);
    if (failureDomains.retryCredentialWide) history.credentialWideFailureCredentialIds.add(credentialId);
    if (failureDomains.providerWide) history.failedProviderIds.add(providerId(node));
  }
}

export function preferUntriedCredentials(
  candidates: ReadonlyArray<RuntimeNode>,
  allNodes: ReadonlyArray<RuntimeNode>,
  priorAttemptNodeIds: Iterable<string>,
  attempted: ReadonlySet<string>,
  nodeById?: ReadonlyMap<string, RuntimeNode>,
): Set<string> | null {
  const resolvedNodeById = nodeMapFor(allNodes, nodeById);
  const usedCredentialIds = new Set<string>();
  for (const id of priorAttemptNodeIds) {
    const node = resolvedNodeById.get(id);
    if (node) usedCredentialIds.add(credentialSlotId(node));
  }
  return preferUntriedCredentialSlots(candidates, usedCredentialIds, attempted);
}

export function preferUntriedCredentialSlots(
  candidates: ReadonlyArray<RuntimeNode>,
  usedCredentialIds: ReadonlySet<string>,
  attempted: ReadonlySet<string>,
): Set<string> | null {
  if (!usedCredentialIds.size) return null;
  const preferredAttempted = new Set(attempted);
  let hasExcluded = false;
  for (const node of candidates) {
    if (!attempted.has(node.id) && usedCredentialIds.has(credentialSlotId(node))) {
      preferredAttempted.add(node.id);
      hasExcluded = true;
    }
  }
  return hasExcluded ? preferredAttempted : null;
}

export function preferUntriedProviderIds(
  candidates: ReadonlyArray<RuntimeNode>,
  failedProviders: ReadonlySet<string>,
  attempted: ReadonlySet<string>,
): Set<string> | null {
  if (!failedProviders.size) return null;
  const preferredAttempted = new Set(attempted);
  let hasUnfailedCandidate = false;
  for (const node of candidates) {
    if (failedProviders.has(providerId(node))) {
      preferredAttempted.add(node.id);
    } else if (!attempted.has(node.id)) {
      hasUnfailedCandidate = true;
    }
  }
  return hasUnfailedCandidate ? preferredAttempted : null;
}

function providerId(node: RuntimeNode): string {
  return `${node.tier}:${node.provider}`;
}

let activeRequests = 0;
let retryingRequests = 0;
let deniedTotal = 0;

const SPECULATIVE_RETRY_AFTER: ReadonlySet<FailureKind> = new Set([
  KIND.SERVER,
  KIND.NETWORK,
  KIND.HEADERS_TIMEOUT,
  KIND.FIRST_EVENT_TIMEOUT,
  KIND.STREAM_INTERRUPTED,
  KIND.NON_JSON_BODY,
  KIND.EMPTY_200,
]);

export function isSpeculativeRetryAfter(kind: unknown): boolean {
  return typeof kind === 'string' && SPECULATIVE_RETRY_AFTER.has(kind as FailureKind);
}

export class RetrySlot {
  private isHeld = false;
  private isEnded = false;

  constructor() {
    activeRequests++;
  }

  get hasSlot(): boolean {
    return this.isHeld;
  }

  tryAcquire(independentKey: boolean = false): boolean {
    return this.tryAcquireWithDomains(independentKey, 0);
  }

  tryAcquireWithDomains(independentKey: boolean, independentDomainCount: number, signals?: RetryBudgetSignals): boolean {
    if (this.isEnded) return false;
    if (this.isHeld) return true;
    const validDomainCount = Number.isFinite(independentDomainCount)
      ? Math.max(0, Math.min(RETRY_DOMAIN_EXPANSION_MAX, Math.trunc(independentDomainCount)))
      : 0;
    const signalValues = signals;
    const failureKind = typeof signalValues?.failureKind === 'string' ? (RETRY_FAILURE_SIGNAL_CODE[signalValues.failureKind as FailureKind] ?? 0) : 0;
    const ceiling = rustRetryLimit(
      activeRequests,
      retryingRequests,
      independentKey,
      validDomainCount,
      signalValues !== undefined,
      failureKind,
      wasmSignal(signalValues?.retrySuccessProbability, 0, 1),
      wasmSignal(signalValues?.retrySuccessConfidence, 0, 1),
      wasmSignal(signalValues?.remainingFreeCapacityFraction, 0, 1),
      wasmSignal(signalValues?.remainingDeadlineMs, 0),
      wasmSignal(signalValues?.expectedAttemptMs, Number.MIN_VALUE),
      wasmSignal(signalValues?.dispatchAmplification),
    );
    if (ceiling !== null) {
      if (retryingRequests >= ceiling) {
        deniedTotal++;
        return false;
      }
      retryingRequests++;
      this.isHeld = true;
      return true;
    }
    const baseRatio = independentKey ? RETRY_INDEPENDENT_KEY_RATIO : RETRY_BUDGET_RATIO;
    const hardLaneLimit = Math.max(RETRY_BUDGET_MIN, Math.ceil(activeRequests * baseRatio));
    const maxRetrying = Math.max(RETRY_BUDGET_MIN, Math.ceil(hardLaneLimit * retryBudgetMultiplier(signals, activeRequests, retryingRequests)));
    const domainExpansion = independentKey
      ? Math.min(validDomainCount * RETRY_DOMAIN_EXPANSION_PER_KEY, activeRequests - hardLaneLimit, activeRequests - maxRetrying)
      : 0;
    if (retryingRequests >= maxRetrying + Math.max(0, domainExpansion)) {
      deniedTotal++;
      return false;
    }
    retryingRequests++;
    this.isHeld = true;
    return true;
  }

  release(): void {
    if (!this.isHeld) return;
    this.isHeld = false;
    retryingRequests = Math.max(0, retryingRequests - 1);
  }

  end(): void {
    if (this.isEnded) return;
    this.isEnded = true;
    activeRequests = Math.max(0, activeRequests - 1);
    this.release();
  }
}

export function snapshotRetryBudget(): { active: number; retrying: number; denied: number } {
  return { active: activeRequests, retrying: retryingRequests, denied: deniedTotal };
}

export function __resetRetryBudgetForTests(): void {
  activeRequests = 0;
  retryingRequests = 0;
  deniedTotal = 0;
}

function nodeMapFor(allNodes: ReadonlyArray<RuntimeNode>, nodeById?: ReadonlyMap<string, RuntimeNode>): ReadonlyMap<string, RuntimeNode> {
  return nodeById ?? new Map(allNodes.map((node) => [node.id, node]));
}
