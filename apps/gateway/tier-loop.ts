import { isModelCooling, peekAvailability } from '../../src/reliability/node-state.ts';
import { credentialSlotId, quotaDomainId } from '../../src/reliability/shared-credential-group.ts';
import { tier1CapacityPrediction } from '../../src/reliability/tier1-capacity.ts';
import { isTier1CandidateEligible, releaseTier1Slot } from '../../src/reliability/tier1-state.ts';
import type { RuntimeNode } from '../../src/types/node.ts';
import type { ConversionContext, LoopContext, LoopState } from '../../src/types/request.ts';
import type { RoutableRequest, TierMap } from '../../src/types/scheduler.ts';
import { dispatchWithHedge } from './attempt/hedge.ts';
import { TIER_ORDER } from './policy/router.ts';
import {
  createRetryAttemptHistory,
  isIndependentKeyRecovery,
  isSpeculativeRetryAfter,
  preferUntriedCredentialSlots,
  preferUntriedProviderIds,
  syncRetryAttemptHistory,
} from './reliability/retry-budget.ts';
import { buildBudgetExhaustedResponse } from './response/errors.ts';
import { supportsRequest } from './scheduling/scheduler.ts';
import { computeTierCaps, countRemainingDispatchableAttempts, pickForTier, redistributeUnusedTierAttempts } from './scheduling/tier-policy.ts';
import { recordTier1AffinityDecision } from './scheduling/tier1-affinity.ts';

type RetryDispatchDecision = { allowed: true } | { allowed: false; budgetDenied?: { kind: string; independentKey: boolean } };

function mayDispatchNextAttempt(
  state: LoopState,
  candidate: RuntimeNode,
  request: RoutableRequest,
  knownModels: ReadonlySet<string>,
  maxInFlight: number | null,
  remainingBudgetMs: number,
): RetryDispatchDecision {
  if (state.retryShed) return { allowed: false };
  const last = state.attempts.at(-1);
  if (!last || !isSpeculativeRetryAfter(last.kind)) return { allowed: true };
  const lastNodeId = typeof last.node_id === 'string' ? last.node_id : null;
  const lastNode = lastNodeId === null ? undefined : (state.nodeById?.get(lastNodeId) ?? state.nodes?.find((node) => node.id === lastNodeId));
  const independentKey = isIndependentKeyRecovery(lastNode, candidate);
  const independentQuotaDomains = new Set<string>();
  const failedCredentialId = lastNode ? credentialSlotId(lastNode) : null;
  const now = Date.now();
  for (const node of state.nodes ?? []) {
    if (node.tier !== candidate.tier || state.attempted.has(node.id)) continue;
    const isDispatchable =
      node.tier === 'tier-1'
        ? isTier1CandidateEligible(node, request, now, knownModels, maxInFlight)
        : supportsRequest(node, request, knownModels) && peekAvailability(node.id, now) !== 'no' && !isModelCooling(node.id, request.model, now);
    if (!isDispatchable) continue;
    const credentialId = credentialSlotId(node);
    if (failedCredentialId !== null && credentialId === failedCredentialId) continue;
    independentQuotaDomains.add(quotaDomainId(node, request.model));
  }
  const candidateCredentialId = credentialSlotId(candidate);
  if (failedCredentialId === null || candidateCredentialId !== failedCredentialId) {
    independentQuotaDomains.add(quotaDomainId(candidate, request.model));
  }
  const capacity = candidate.tier === 'tier-1' ? tier1CapacityPrediction(candidate, now, request.model) : null;
  const hasCapacityConfidence = (capacity?.confidence ?? 0) > 0;
  const hasSuccessConfidence = (capacity?.observationConfidence ?? 0) > 0;
  const signals = {
    failureKind: last.kind,
    remainingFreeCapacityFraction: hasCapacityConfidence ? capacity?.estimatedAvailableCapacityFraction : null,
    retrySuccessProbability: hasSuccessConfidence ? capacity?.observedSuccessRate : null,
    retrySuccessConfidence: hasSuccessConfidence ? capacity?.observationConfidence : null,
    remainingDeadlineMs: remainingBudgetMs,
    ...(capacity?.observedRequestLatencyMs && capacity.observedRequestLatencyMs > 0 ? { expectedAttemptMs: capacity.observedRequestLatencyMs } : {}),
    dispatchAmplification: Math.max(1, state.dispatches),
  };
  if (!state.retrySlot || state.retrySlot.tryAcquireWithDomains(independentKey, independentQuotaDomains.size, signals)) {
    return { allowed: true };
  }
  return { allowed: false, budgetDenied: { kind: String(last.kind), independentKey } };
}

export async function runTierLoop(
  loopCtx: LoopContext,
  reqDescriptor: RoutableRequest,
  conversionContext: ConversionContext | null,
  overrideTierCaps?: TierMap<number> | null,
): Promise<Response | null> {
  const {
    request,
    env,
    ctx,
    logger,
    requestId,
    route,
    requestedModel,
    clientWantsStream,
    fakeStream,
    bodyJson,
    rawBody,
    imageInputRequired,
    limits,
    exposeUpstreamInfo,
    state,
    failoverBudgetMs,
    requestStartMs,
    logicalRequestStartMs,
    policy,
    tiers,
    tier1Affinity,
    tier1EvaluateAffinity,
    tier1Rng,
    tier1Session,
    knownModels,
    futureAttemptReserve,
  } = loopCtx;
  const tierCaps =
    overrideTierCaps ??
    computeTierCaps(tiers, reqDescriptor, state.attempted, policy, knownModels, policy.maxInFlight ?? null, state.tierAttemptsUsed);
  const knownNodes = state.nodes ?? [...tiers[1], ...tiers[2]];
  const knownNodeById = state.nodeById ?? new Map(knownNodes.map((node) => [node.id, node]));
  state.nodeById ??= knownNodeById;
  const retryHistory = createRetryAttemptHistory();
  let retryBudgetDenial: { kind: string; independentKey: boolean; tierNumber: number } | null = null;
  for (const tierNumber of TIER_ORDER) {
    const cap = tierCaps[tierNumber] ?? 0;
    let usedInTier = 0;
    const raceLostIds = new Set<string>();
    while (usedInTier < cap && state.logicalAttempts < policy.maxAttempts) {
      const remainingBudgetMs = failoverBudgetMs - (Date.now() - requestStartMs);
      if (remainingBudgetMs <= 0) {
        return buildBudgetExhaustedResponse(request, env, route, requestId, requestedModel, state, exposeUpstreamInfo);
      }
      const currentPassRemaining = countRemainingDispatchableAttempts(
        tiers,
        reqDescriptor,
        state.attempted,
        tierCaps,
        tierNumber,
        usedInTier,
        policy.maxAttempts - state.logicalAttempts,
        knownModels,
        policy.maxInFlight ?? null,
      );
      const requestRemaining = Math.max(1, state.maxAttempts - state.logicalAttempts);
      const remainingDispatchableAttempts = Math.max(1, Math.min(requestRemaining, currentPassRemaining + Math.max(0, futureAttemptReserve)));
      const pickOpts = {
        knownModels,
        affinityAccountId: tierNumber === 1 ? tier1Affinity : null,
        evaluateAffinity: tierNumber === 1 && tier1EvaluateAffinity,
        rng: tier1Rng,
        raceLostIds,
        maxInFlight: policy.maxInFlight ?? null,
        remainingBudgetMs,
      };
      syncRetryAttemptHistory(retryHistory, state.attempts, knownNodeById);
      const strictlyAttempted =
        preferUntriedCredentialSlots(tiers[tierNumber], retryHistory.credentialWideFailureCredentialIds, state.attempted) ?? state.attempted;
      const providerPreferredAttempted = preferUntriedProviderIds(tiers[tierNumber], retryHistory.failedProviderIds, strictlyAttempted);
      const preferredAttempted = preferUntriedCredentialSlots(
        tiers[tierNumber],
        retryHistory.dispatchedCredentialIds,
        providerPreferredAttempted ?? strictlyAttempted,
      );
      const pick =
        (preferredAttempted ? pickForTier(tierNumber, tiers[tierNumber], reqDescriptor, preferredAttempted, pickOpts) : null) ??
        (providerPreferredAttempted ? pickForTier(tierNumber, tiers[tierNumber], reqDescriptor, providerPreferredAttempted, pickOpts) : null) ??
        pickForTier(tierNumber, tiers[tierNumber], reqDescriptor, strictlyAttempted, pickOpts);
      if (!pick) break;
      if (pick.raceLost) {
        if (!pick.raceLostNodeId) break;
        raceLostIds.add(pick.raceLostNodeId);
        continue;
      }
      const node = pick.node as RuntimeNode;
      const retryDecision = mayDispatchNextAttempt(state, node, reqDescriptor, knownModels, policy.maxInFlight ?? null, remainingBudgetMs);
      if (!retryDecision.allowed) {
        if (tierNumber === 1) releaseTier1Slot(node.id, pick.tier1ReleaseToken ?? null);
        if (retryDecision.budgetDenied) {
          retryBudgetDenial = { ...retryDecision.budgetDenied, tierNumber };
          break;
        }
        return null;
      }
      retryBudgetDenial = null;
      if (tierNumber === 1) {
        recordTier1AffinityDecision({
          affinityHit: pick.tier1AffinityHit,
          escaped: pick.tier1EscapedFromAffinity,
        });
      }
      let outcome: Awaited<ReturnType<typeof dispatchWithHedge>>;
      try {
        outcome = await dispatchWithHedge(
          {
            request,
            env,
            ctx,
            logger,
            requestId,
            route,
            node,
            requestedModel,
            clientWantsStream,
            fakeStream,
            bodyJson,
            rawBody,
            imageInputRequired,
            limits,
            exposeUpstreamInfo,
            state,
            failoverBudgetMs,
            requestStartMs,
            logicalRequestStartMs,
            attemptDeadlineMs: requestStartMs + failoverBudgetMs,
            reqDescriptor,
            remainingDispatchableAttempts,
            attemptCapMs: loopCtx.attemptCapMs ?? null,
            takeRemainingWindow: loopCtx.takeRemainingWindow ?? false,
            policy,
            tierNumber,
            tier1ReleaseToken: pick.tier1ReleaseToken || null,
            tier1EscapedFromAffinity: !!pick.tier1EscapedFromAffinity,
            tier1UpdateAffinity: !!pick.tier1UpdateAffinity,
            tier1AffinityAccountId: tier1Affinity,
            tier1EvaluateAffinity,
            tier1Session,
            rng: tier1Rng,
            conversionContext,
          },
          tiers[tierNumber],
        );
      } finally {
        state.retrySlot?.release();
      }
      if (outcome.budgetCharged) {
        usedInTier++;
        state.tierAttemptsUsed = state.tierAttemptsUsed ?? {};
        state.tierAttemptsUsed[tierNumber] = (state.tierAttemptsUsed[tierNumber] ?? 0) + 1;
      }
      if (outcome.response) return outcome.response;
      if (outcome.stop) break;
    }
    if (!overrideTierCaps && usedInTier < cap) {
      redistributeUnusedTierAttempts(tierCaps, tierNumber, cap - usedInTier, policy, state.tierAttemptsUsed);
    }
  }
  if (retryBudgetDenial) {
    state.retryShed = true;
    state.logger.info(
      `retry-budget shed request=${state.requestId} after=${retryBudgetDenial.kind} attempts=${state.logicalAttempts}` +
        ` tier=${retryBudgetDenial.tierNumber} independent_key=${retryBudgetDenial.independentKey}`,
    );
  }
  return null;
}
