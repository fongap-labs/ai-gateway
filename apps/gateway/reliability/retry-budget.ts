import { type FailureKind, KIND } from '../../../src/reliability/classify.ts';
import { credentialSlotId } from '../../../src/reliability/shared-credential-group.ts';
import type { RuntimeNode } from '../../../src/types/node.ts';

export const RETRY_BUDGET_RATIO = 0.2;
export const RETRY_INDEPENDENT_KEY_RATIO = 0.4;
export const RETRY_BUDGET_MIN = 3;

export function isIndependentKeyRecovery(previousNode: RuntimeNode | undefined, candidate: RuntimeNode): boolean {
  return previousNode !== undefined && credentialSlotId(previousNode) !== credentialSlotId(candidate);
}

export function isCredentialWideFailure(attempt: Readonly<Record<string, unknown>>): boolean {
  if (attempt.dispatched !== true) return false;
  return (
    attempt.status === 401 ||
    attempt.status === 504 ||
    attempt.kind === KIND.RATE_LIMIT ||
    attempt.kind === KIND.RATE_LIMIT_GLOBAL ||
    attempt.kind === KIND.HEADERS_TIMEOUT ||
    attempt.kind === KIND.FIRST_EVENT_TIMEOUT
  );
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
    if (isCredentialWideFailure(attempt)) history.credentialWideFailureCredentialIds.add(credentialId);
    if (isUpstreamProviderFailure(attempt)) history.failedProviderIds.add(providerId(node));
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

export function preferUntriedFailureProviders(
  candidates: ReadonlyArray<RuntimeNode>,
  allNodes: ReadonlyArray<RuntimeNode>,
  priorAttempts: ReadonlyArray<Readonly<Record<string, unknown>>>,
  attempted: ReadonlySet<string>,
  nodeById?: ReadonlyMap<string, RuntimeNode>,
): Set<string> | null {
  const resolvedNodeById = nodeMapFor(allNodes, nodeById);
  const failedProviders = new Set<string>();
  for (const attempt of priorAttempts) {
    if (!isUpstreamProviderFailure(attempt) || typeof attempt.node_id !== 'string') continue;
    const node = resolvedNodeById.get(attempt.node_id);
    if (node) failedProviders.add(providerId(node));
  }
  return preferUntriedProviderIds(candidates, failedProviders, attempted);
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

function isUpstreamProviderFailure(attempt: Readonly<Record<string, unknown>>): boolean {
  if (attempt.dispatched !== true || typeof attempt.node_id !== 'string') return false;
  const kind = attempt.kind;
  return (
    kind === KIND.HEADERS_TIMEOUT ||
    kind === KIND.FIRST_EVENT_TIMEOUT ||
    kind === KIND.NETWORK ||
    (kind === KIND.SERVER && (attempt.status === 502 || attempt.status === 504))
  );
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
    if (this.isEnded) return false;
    if (this.isHeld) return true;
    const ratio = independentKey ? RETRY_INDEPENDENT_KEY_RATIO : RETRY_BUDGET_RATIO;
    const maxRetrying = Math.max(RETRY_BUDGET_MIN, Math.ceil(activeRequests * ratio));
    if (retryingRequests >= maxRetrying) {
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
