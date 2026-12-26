import { tier1CapacityPredictions } from '../../../src/reliability/tier1-capacity.ts';
import { tier1CanAcceptHedge, tier1ProviderModelHeatFactor, tier1SelectionHeatFactor } from '../../../src/reliability/tier1-heat.ts';
import { claimTier1Slot, getTier1ModelPerf, isTier1CandidateEligible, makeTier1ReleaseToken } from '../../../src/reliability/tier1-state.ts';
import { calculateTier1Score, tier1TokenThroughputBaseline, tier1TtftBaseline } from '../../../src/scheduler/tier1-scoring.ts';
import type { RuntimeNode } from '../../../src/types/node.ts';
import type { PickedCandidate, RoutableRequest } from '../../../src/types/scheduler.ts';
import { cryptoRng } from '../../../src/utils/crypto-rng.ts';
import { affinityShouldEscape, tier1AffinityFactor } from './tier1-affinity.ts';

const CONSERVATIVE_ATTEMPT_COST_MS = 500;

function createProviderModelHeatFactorLookup(modelId: string, now: number): (node: RuntimeNode) => number {
  const factors = new Map<string, number>();
  return (node) => {
    const upstreamModel = node.models[modelId] || modelId;
    const key = `${node.provider}\u0000${upstreamModel}`;
    const cachedFactor = factors.get(key);
    if (cachedFactor !== undefined) return cachedFactor;
    const factor = tier1ProviderModelHeatFactor(node.provider, upstreamModel, now);
    factors.set(key, factor);
    return factor;
  };
}

export function tier1DeadlineTooSmall(remainingBudgetMs: number, p99TtftMs?: number | null): boolean {
  const cost = p99TtftMs && p99TtftMs > 0 ? p99TtftMs * 3 : CONSERVATIVE_ATTEMPT_COST_MS;
  return remainingBudgetMs < cost;
}

export function pickTier1Candidate(
  tier1Nodes: ReadonlyArray<RuntimeNode>,
  req: RoutableRequest,
  attempted: Set<string>,
  {
    affinityAccountId = null,
    evaluateAffinity = false,
    now = Date.now(),
    excludeId = null,
    rng = cryptoRng,
    knownModels = null,
    raceLostIds = null,
    maxInFlight = null,
    remainingBudgetMs,
  }: {
    affinityAccountId?: string | null;
    evaluateAffinity?: boolean;
    now?: number;
    excludeId?: string | null;
    rng?: () => number;
    knownModels?: ReadonlySet<string> | null;
    raceLostIds?: Set<string> | null;
    maxInFlight?: number | null;
    remainingBudgetMs?: number;
  } = {},
): PickedCandidate | null {
  const eligible: RuntimeNode[] = [];
  for (const node of tier1Nodes) {
    if (node.id === excludeId) continue;
    if (raceLostIds?.has(node.id)) continue;
    if (attempted.has(node.id)) continue;
    if (!isTier1CandidateEligible(node, req, now, knownModels, maxInFlight)) continue;
    if (excludeId && !tier1CanAcceptHedge(node)) continue;
    eligible.push(node);
  }
  if (eligible.length === 0) return null;
  if (eligible.length === 1) {
    const chosen = eligible[0];
    if (!chosen) return null;
    if (!claimTier1Slot(chosen, now, req.model, maxInFlight, req.maxOutputTokens)) {
      return { raceLost: true, raceLostNodeId: chosen.id };
    }
    return {
      node: chosen,
      releaseToken: makeTier1ReleaseToken(chosen, req.model),
      escapedFromAffinity: false,
      updateAffinity: !affinityAccountId || chosen.id !== affinityAccountId,
      affinityHit: Boolean(affinityAccountId && chosen.id === affinityAccountId),
    };
  }

  const relevantNodes = eligible.length === tier1Nodes.length ? undefined : eligible;
  const capacityPredictionByNode = tier1CapacityPredictions(tier1Nodes, now, req.model, relevantNodes);
  const tokenThroughputBaseline = tier1TokenThroughputBaseline(eligible, capacityPredictionByNode);

  const affinityIndex = affinityAccountId ? eligible.findIndex((n) => n.id === affinityAccountId) : -1;
  const affinityNode = affinityIndex >= 0 ? (eligible[affinityIndex] ?? null) : null;

  let chosen: RuntimeNode;
  let hasEscapedFromAffinity = false;
  let updateAffinity = !affinityAccountId;

  let ttftBaseline: number | undefined;
  let providerModelHeatFactorFor: ((node: RuntimeNode) => number) | undefined;
  const scoreFor = (node: RuntimeNode, shouldIncludeAffinity: boolean = true): number => {
    ttftBaseline ??= tier1TtftBaseline(req.model, eligible);
    providerModelHeatFactorFor ??= createProviderModelHeatFactorLookup(req.model, now);
    return calculateTier1Score(
      node,
      req.model,
      eligible,
      tier1SelectionHeatFactor(node, shouldIncludeAffinity ? tier1AffinityFactor(node.id, affinityAccountId) : 1),
      now,
      ttftBaseline,
      providerModelHeatFactorFor(node),
      capacityPredictionByNode.get(node.id),
      { requestBodyChars: req.bodyChars, remainingBudgetMs, tokenThroughputBaseline },
    );
  };

  const { a, b } = sampleTwo(eligible, rng, affinityNode, affinityIndex);
  const scoreA = scoreFor(a);
  const scoreB = scoreFor(b);
  const p2cWinner = scoreA <= scoreB ? a : b;

  if (affinityNode && affinityNode.id !== p2cWinner.id) {
    const affinityQualityScore = scoreFor(affinityNode, false);
    const winnerQualityScore = scoreFor(p2cWinner, false);
    if (evaluateAffinity && affinityShouldEscape(affinityQualityScore, winnerQualityScore)) {
      chosen = p2cWinner;
      hasEscapedFromAffinity = true;
      updateAffinity = true;
    } else if (evaluateAffinity) {
      chosen = affinityNode;
    } else {
      chosen = p2cWinner;
    }
  } else {
    chosen = p2cWinner;
  }

  if (affinityAccountId && !affinityNode) updateAffinity = true;

  if (!claimTier1Slot(chosen, now, req.model, maxInFlight, req.maxOutputTokens)) {
    return { raceLost: true, raceLostNodeId: chosen.id };
  }
  return {
    node: chosen,
    releaseToken: makeTier1ReleaseToken(chosen, req.model),
    escapedFromAffinity: hasEscapedFromAffinity,
    updateAffinity,
    affinityHit: Boolean(affinityAccountId && chosen.id === affinityAccountId),
  };
}

function sampleTwo(
  arr: RuntimeNode[],
  rng: () => number = cryptoRng,
  affinityNode: RuntimeNode | null = null,
  affinityIndex: number = -1,
): { a: RuntimeNode; b: RuntimeNode } {
  if (affinityNode) {
    if (affinityIndex < 0 || arr[affinityIndex] !== affinityNode) throw new Error('tier1 P2C invariant: affinity candidate is not eligible');
    let peerIndex = Math.floor(rng() * (arr.length - 1));
    if (peerIndex >= affinityIndex) peerIndex += 1;
    const peer = arr[peerIndex];
    if (!peer) throw new Error('tier1 P2C invariant: affinity candidate requires a peer');
    return { a: affinityNode, b: peer };
  }
  const i = Math.floor(rng() * arr.length);
  let j = Math.floor(rng() * (arr.length - 1));
  if (j >= i) j += 1;
  const a = arr[i];
  const b = arr[j];
  if (!a || !b) throw new Error('tier1 P2C invariant: two candidates required');
  return { a, b };
}

export function tier1ModelAvailability(
  tier1Nodes: ReadonlyArray<RuntimeNode>,
  req: RoutableRequest,
  now: number,
  knownModels?: ReadonlySet<string> | null,
  maxInFlight?: number | null,
  excludedNodeIds?: ReadonlySet<string> | null,
): number {
  const eligible: RuntimeNode[] = [];
  for (const node of tier1Nodes) {
    if (excludedNodeIds?.has(node.id)) continue;
    if (isTier1CandidateEligible(node, req, now, knownModels, maxInFlight)) eligible.push(node);
  }
  if (eligible.length === 0) return Infinity;
  const baseline = tier1TtftBaseline(req.model, eligible);
  const relevantNodes = eligible.length === tier1Nodes.length ? undefined : eligible;
  const capacityPredictionByNode = tier1CapacityPredictions(tier1Nodes, now, req.model, relevantNodes);
  const tokenThroughputBaseline = tier1TokenThroughputBaseline(eligible, capacityPredictionByNode);
  const providerModelHeatFactorFor = createProviderModelHeatFactorLookup(req.model, now);
  let best = Infinity;
  for (const node of eligible) {
    best = Math.min(
      best,
      calculateTier1Score(
        node,
        req.model,
        eligible,
        tier1SelectionHeatFactor(node, 1),
        now,
        baseline,
        providerModelHeatFactorFor(node),
        capacityPredictionByNode.get(node.id),
        { requestBodyChars: req.bodyChars, tokenThroughputBaseline },
      ),
    );
  }
  return best;
}

export function tier1ModelLatencyEstimate(
  tier1Nodes: ReadonlyArray<RuntimeNode>,
  req: RoutableRequest,
  now: number,
  knownModels?: ReadonlySet<string> | null,
  maxInFlight?: number | null,
  excludedNodeIds?: ReadonlySet<string> | null,
): number {
  let best = Infinity;
  for (const node of tier1Nodes) {
    if (excludedNodeIds?.has(node.id) || !isTier1CandidateEligible(node, req, now, knownModels, maxInFlight)) continue;
    const perf = getTier1ModelPerf(node.id, req.model);
    const ttft = perf?.ttftEwma;
    if (perf?.sampleCount && ttft !== null && ttft !== undefined && Number.isFinite(ttft) && ttft >= 0) {
      best = Math.min(best, ttft);
    }
  }
  return best;
}
