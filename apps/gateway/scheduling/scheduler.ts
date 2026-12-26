import { resolvePhysicalModel } from '../../../src/config/registry.ts';
import { acquireSlot, getModelPerf, getNodeState, isModelCooling, peekAvailability } from '../../../src/reliability/node-state.ts';
import type { RuntimeNode } from '../../../src/types/node.ts';
import type { ModelPerfEntry, NodeState } from '../../../src/types/reliability.ts';
import type { PickedCandidate, RoutableRequest } from '../../../src/types/scheduler.ts';

export function supportsRequest(node: RuntimeNode, req: RoutableRequest, knownModels?: ReadonlySet<string> | null): boolean {
  if (!req || typeof req !== 'object') return false;
  if (node.protocol !== req.protocol) return false;
  if (!Array.isArray(node.surfaces) || !node.surfaces.includes(req.surface)) return false;
  return resolvePhysicalModel(node, req.model, knownModels) !== null;
}

export function hasAtLeastTwoSupportedNodes(nodes: ReadonlyArray<RuntimeNode>, req: RoutableRequest): boolean {
  let hasSupportedNode = false;
  for (const node of nodes) {
    if (!supportsRequest(node, req)) continue;
    if (hasSupportedNode) return true;
    hasSupportedNode = true;
  }
  return false;
}

export function modelLatencyEstimate(
  nodes: ReadonlyArray<RuntimeNode>,
  req: RoutableRequest,
  now: number = Date.now(),
  knownModels?: ReadonlySet<string> | null,
  excludedNodeIds?: ReadonlySet<string> | null,
): number {
  let best = Infinity;
  for (const node of nodes) {
    if (
      excludedNodeIds?.has(node.id) ||
      !supportsRequest(node, req, knownModels) ||
      peekAvailability(node.id, now) === 'no' ||
      isModelCooling(node.id, req.model, now)
    ) {
      continue;
    }
    const perf = getModelPerf(node.id, req.model);
    const latency = perf?.ttftSamples && perf.avgTtftMs > 0 ? perf.avgTtftMs : perf?.avgLatencyMs && perf.avgLatencyMs > 0 ? perf.avgLatencyMs : null;
    if (latency !== null && Number.isFinite(latency)) best = Math.min(best, latency);
  }
  return best;
}

export function pickCandidate(
  tierNodes: ReadonlyArray<RuntimeNode>,
  req: RoutableRequest,
  attempted: Set<string>,
  now: number = Date.now(),
  excludeId: string | null = null,
  knownModels?: ReadonlySet<string> | null,
  excludeIds?: ReadonlySet<string> | null,
): PickedCandidate | null {
  let best: RuntimeNode | null = null;
  let bestState: NodeState | null = null;

  for (const node of tierNodes) {
    if (node.id === excludeId) continue;
    if (excludeIds?.has(node.id)) continue;
    if (attempted.has(node.id)) continue;
    if (!supportsRequest(node, req, knownModels)) continue;
    if (peekAvailability(node.id, now) === 'no') continue;
    if (isModelCooling(node.id, req.model, now)) continue;
    const s = getNodeState(node.id);
    if (!best || betterThan(s, node, bestState as NodeState, best, req.model, now)) {
      best = node;
      bestState = s;
    }
  }

  const chosen = best;
  if (!chosen) return null;
  if (!acquireSlot(chosen.id, now)) return { raceLost: true, raceLostNodeId: chosen.id };
  return { node: chosen };
}

export function tierHasDispatchableNode(
  tierNodes: ReadonlyArray<RuntimeNode>,
  req: RoutableRequest,
  attempted: Set<string>,
  now: number = Date.now(),
  knownModels?: ReadonlySet<string> | null,
): boolean {
  for (const node of tierNodes) {
    if (isDispatchableNode(node, req, attempted, now, knownModels)) return true;
  }
  return false;
}

export function countDispatchableNodes(
  tierNodes: ReadonlyArray<RuntimeNode>,
  req: RoutableRequest,
  attempted: Set<string>,
  now: number = Date.now(),
  knownModels?: ReadonlySet<string> | null,
  maxCount?: number | null,
): number {
  const countLimit = maxCount == null || !Number.isFinite(maxCount) ? Infinity : Math.max(0, Math.trunc(maxCount));
  if (countLimit === 0) return 0;
  let count = 0;
  for (const node of tierNodes) {
    if (isDispatchableNode(node, req, attempted, now, knownModels) && ++count >= countLimit) return count;
  }
  return count;
}

function isDispatchableNode(
  node: RuntimeNode,
  req: RoutableRequest,
  attempted: Set<string>,
  now: number,
  knownModels?: ReadonlySet<string> | null,
): boolean {
  if (attempted.has(node.id)) return false;
  if (!supportsRequest(node, req, knownModels)) return false;
  if (peekAvailability(node.id, now) === 'no') return false;
  return !isModelCooling(node.id, req.model, now);
}

const HEALTH_TIE_BAND = 10;
const LATENCY_ADVANTAGE_FACTOR = 1.5;
const TRANSIENT_FAILURE_PREFERENCE_MS = 5_000;
const STALE_TTFT_MS = 5 * 60_000;
const QUALITY_TTFT_MS = 15 * 60_000;
const MIN_QUALITY_SAMPLES = 3;

function effectiveTtft(perf: ModelPerfEntry | null, nodeLevelTtft: number, now: number): number {
  if (!perf) return nodeLevelTtft;
  if (perf.lastTtftAt > 0) {
    const ttl = perf.passiveSamples >= MIN_QUALITY_SAMPLES ? QUALITY_TTFT_MS : STALE_TTFT_MS;
    if (now - perf.lastTtftAt > ttl) return 0;
  }
  if (perf.lastProbeFailureAt > perf.lastTtftAt) return 0;
  if (perf.passiveSamples === 0 && perf.probeSamples > 0) return 0;
  return perf.avgTtftMs;
}

function latencyPreference(a: NodeState, aNode: RuntimeNode, b: NodeState, bNode: RuntimeNode, model: string, now: number): boolean | null {
  const aPerf = model ? getModelPerf(aNode.id, model) : null;
  const bPerf = model ? getModelPerf(bNode.id, model) : null;
  const aTtft = effectiveTtft(aPerf, a.avgTtftMs, now);
  const bTtft = effectiveTtft(bPerf, b.avgTtftMs, now);
  if (aTtft > 0 && bTtft > 0) {
    if (aTtft <= bTtft / LATENCY_ADVANTAGE_FACTOR) return true;
    if (bTtft <= aTtft / LATENCY_ADVANTAGE_FACTOR) return false;
    return null;
  }
  const aLat = aPerf?.avgLatencyMs || a.avgLatencyMs;
  const bLat = bPerf?.avgLatencyMs || b.avgLatencyMs;
  if (aLat > 0 && bLat > 0) {
    if (aLat <= bLat / LATENCY_ADVANTAGE_FACTOR) return true;
    if (bLat <= aLat / LATENCY_ADVANTAGE_FACTOR) return false;
  }
  return null;
}

function betterThan(a: NodeState, aNode: RuntimeNode, b: NodeState, bNode: RuntimeNode, model: string, now: number): boolean {
  const aRecentlyFailed = a.lastTransientFailureAt > 0 && now - a.lastTransientFailureAt < TRANSIENT_FAILURE_PREFERENCE_MS;
  const bRecentlyFailed = b.lastTransientFailureAt > 0 && now - b.lastTransientFailureAt < TRANSIENT_FAILURE_PREFERENCE_MS;
  if (aRecentlyFailed !== bRecentlyFailed) return !aRecentlyFailed;
  if (aNode.priority !== bNode.priority) return aNode.priority < bNode.priority;
  if (a.activeRequests !== b.activeRequests) return a.activeRequests < b.activeRequests;
  if (Math.abs(a.healthScore - b.healthScore) >= HEALTH_TIE_BAND) {
    return a.healthScore > b.healthScore;
  }
  const preference = latencyPreference(a, aNode, b, bNode, model, now);
  if (preference !== null) return preference;
  if (a.lastUsedAt !== b.lastUsedAt) return a.lastUsedAt < b.lastUsedAt;
  return a.avgLatencyMs < b.avgLatencyMs;
}
