import { hasImageInput } from '../../packages/contracts/image-input.ts';
import { getProviderProfile } from '../../packages/contracts/provider-profiles.ts';
import type { ExecutionContextLike, GatewayEnv } from '../../packages/contracts/runtime.ts';
import { loadModelsConfig } from '../../src/config/models.ts';
import { modelRegistryEntry, servesModel } from '../../src/config/registry.ts';
import { getLimits, requestSizeAllowanceMs } from '../../src/config/timeouts.ts';
import { getLogger, logLazy } from '../../src/observability/logger.ts';
import { admitMeteredRequestBody } from '../../src/ratelimit/body-budget.ts';
import { trackIsolateRequest } from '../../src/ratelimit/isolate-concurrency.ts';
import { configureTier1ProbeGate, tier1HasDispatchableNode } from '../../src/reliability/tier1-state.ts';
import type { RuntimeNode } from '../../src/types/node.ts';
import type { LoopContext, RouteFeasibilityResult } from '../../src/types/request.ts';
import type { TierMap } from '../../src/types/scheduler.ts';
import { injectMissHeader, matchEdgeCache, resolveEdgeCachePlan, storeEdgeCacheResponse } from './cache/edge-cache.ts';
import { isAutomaticImageToolCall, isExplicitImageToolCall, runAutomaticImageTool, runExplicitImageTool } from './chat-image-tool.ts';
import { runFallbackChain } from './fallback.ts';
import {
  failedDomainNodeIds,
  getCachedModelFallbackPlan,
  type ModelFallbackPass,
  pickNextModelPass,
  rememberFailedDomains,
} from './policy/model-fallback.ts';
import { evaluateRouteFeasibility } from './policy/route-feasibility.ts';
import { detectRoute, normalizePath, type RequestRouteContext, TIER_ORDER } from './policy/router.ts';
import { preflight as runPreflight } from './preflight.ts';
import { RetrySlot } from './reliability/retry-budget.ts';
import { hydrateSharedTier1Cooldowns, waitForSharedTier1CooldownWrites } from './reliability/tier1-shared-cooldowns.ts';
import { buildBudgetExhaustedResponse, buildExhaustedResponse, gatewayError } from './response/errors.ts';
import { hasConfirmedUpstreamFailure } from './response/failover-evidence.ts';
import { hasAtLeastTwoSupportedNodes } from './scheduling/scheduler.ts';
import { makeTier1Rng } from './scheduling/tier-policy.ts';
import { readTier1Affinity, resolveTier1SessionId, shouldEvaluateAffinity } from './scheduling/tier1-affinity.ts';
import { tier1ModelAvailability } from './scheduling/tier1-scheduler.ts';
import { runTierLoop } from './tier-loop.ts';

const SIBLING_HOP_CAP_MS = 45_000;

export async function handleRequest(
  request: Request,
  env: GatewayEnv,
  ctx: ExecutionContextLike,
  routeContext?: RequestRouteContext,
): Promise<Response> {
  const limits = getLimits(env);
  configureTier1ProbeGate({ v2: limits.tier1ProbeV2, timeoutMs: limits.tier1ProbeTimeoutMs });
  const releaseActivity = request.body !== null ? trackIsolateRequest() : () => {};
  const declaredLength = Number(request.headers.get('content-length'));
  const declaredBodyExceedsLimit = Number.isFinite(declaredLength) && declaredLength > limits.maxBodyBytes;
  const bodyAdmission = declaredBodyExceedsLimit
    ? { observe: (_actualBytes: number) => true, release: () => {} }
    : admitMeteredRequestBody(declaredLength, request.body !== null);
  if (!bodyAdmission) {
    releaseActivity();
    const route = routeContext?.route ?? detectRoute(request.method, normalizePath(new URL(request.url).pathname));
    return gatewayError(
      request,
      env,
      route,
      503,
      'Gateway is busy with other large requests; retry shortly.',
      crypto.randomUUID(),
      undefined,
      { 'retry-after': '1' },
      'gateway_body_budget_exhausted',
      true,
    );
  }
  try {
    return await handleAdmittedRequest(request, env, ctx, bodyAdmission.observe, routeContext);
  } finally {
    bodyAdmission.release();
    releaseActivity();
  }
}

async function handleAdmittedRequest(
  request: Request,
  env: GatewayEnv,
  ctx: ExecutionContextLike,
  observeBodyBytes: (actualBytes: number) => boolean,
  routeContext?: RequestRouteContext,
): Promise<Response> {
  const retrySlot = new RetrySlot();
  try {
    return await runAdmittedRequest(request, env, ctx, retrySlot, observeBodyBytes, routeContext);
  } finally {
    await waitForSharedTier1CooldownWrites(ctx);
    retrySlot.end();
  }
}

async function runAdmittedRequest(
  request: Request,
  env: GatewayEnv,
  ctx: ExecutionContextLike,
  retrySlot: RetrySlot,
  observeBodyBytes: (actualBytes: number) => boolean,
  routeContext?: RequestRouteContext,
): Promise<Response> {
  const logger = getLogger(env);
  const pre = await runPreflight(request, env, ctx, observeBodyBytes, routeContext);
  if (pre.ok === false) return pre.response;
  if ('group' in pre.authResult && pre.authResult.group) {
    logger.info('request authorized', { key_group: pre.authResult.group, request_id: pre.requestId });
  }

  const {
    requestId,
    requestStartMs,
    route,
    requestedModel,
    clientWantsStream,
    fakeStream,
    bodyJson: initialBodyJson,
    rawBody: initialRawBody,
    limits,
    exposeUpstreamInfo,
    requestDescriptor: reqDescriptor,
    config,
    tiers: configuredTiers,
    policy,
    failoverBudgetMs,
    knownModels,
    feasibility: initialFeasibility,
  } = pre;

  const bodyJson = initialBodyJson;
  const rawBody = initialRawBody;

  const imageInputRequired = route !== 'openai_images' && hasImageInput(bodyJson);
  if (imageInputRequired && modelRegistryEntry(env, requestedModel).catalog.capabilities.vision !== true) {
    return gatewayError(
      request,
      env,
      route,
      400,
      'The requested model does not support image input.',
      requestId,
      undefined,
      undefined,
      'gateway_image_input_unsupported',
    );
  }

  if (route === 'openai_chat' && isExplicitImageToolCall(bodyJson)) {
    return runExplicitImageTool({
      request,
      env,
      body: bodyJson,
      auth: pre.authResult,
      knownModels,
      requestedModel,
      requestId,
      execute: (subrequest) => handleAdmittedRequest(subrequest, env, ctx, observeBodyBytes),
    });
  }

  if (route === 'openai_chat' && isAutomaticImageToolCall(bodyJson)) {
    return runAutomaticImageTool({
      request,
      env,
      body: bodyJson,
      auth: pre.authResult,
      knownModels,
      requestedModel,
      requestId,
      deadlineMs: requestStartMs + failoverBudgetMs,
      executeChat: (subrequest) => handleAdmittedRequest(subrequest, env, ctx, observeBodyBytes),
      executeImage: (subrequest) => handleAdmittedRequest(subrequest, env, ctx, observeBodyBytes),
    });
  }

  const keyGroup = ('group' in pre.authResult && pre.authResult.group) || '';
  const edgeCachePlan = await resolveEdgeCachePlan(
    route,
    requestedModel,
    bodyJson,
    request,
    env,
    keyGroup,
    clientWantsStream,
    reqDescriptor.bodyChars,
    routeContext?.url,
  );
  if (edgeCachePlan) {
    const hit = await matchEdgeCache(edgeCachePlan.keyRequest, request, env);
    if (hit) return hit;
  }

  const requestPolicy = policy;
  const tiers: TierMap<RuntimeNode[]> = imageInputRequired
    ? (config.imageInputTiers ?? {
        1: configuredTiers[1].filter((node) => getProviderProfile(node.provider).imageInput),
        2: configuredTiers[2].filter((node) => getProviderProfile(node.provider).imageInput),
      })
    : configuredTiers;
  const feasibility = imageInputRequired
    ? evaluateRouteFeasibility({ route, requestedModel, requestDescriptor: reqDescriptor, tiers, env })
    : initialFeasibility;
  const requiresTools = Array.isArray(bodyJson.tools) && bodyJson.tools.length > 0;
  const modelsConfig = loadModelsConfig(env);
  const configuredPlan =
    route === 'openai_images'
      ? [[{ model: requestedModel, attemptCap: null }]]
      : getCachedModelFallbackPlan(requestedModel, knownModels, requestPolicy.maxAttempts, modelsConfig);
  const modelPlan: ModelFallbackPass[][] = [];
  for (const round of configuredPlan) {
    const supportedRound: ModelFallbackPass[] = [];
    for (const pass of round) {
      const { model } = pass;
      const capabilities = modelRegistryEntry(env, model).catalog.capabilities;
      const declared = modelsConfig[model]?.catalog.capabilities;
      if (imageInputRequired && capabilities.vision !== true) continue;
      if (requiresTools && declared?.tools === false) continue;
      if (clientWantsStream && declared?.stream === false) continue;
      supportedRound.push(pass);
    }
    if (supportedRound.length > 0) modelPlan.push(supportedRound);
  }
  if (imageInputRequired && modelPlan.length === 0) {
    return gatewayError(
      request,
      env,
      route,
      400,
      'Image input is unavailable for the requested model and its explicitly configured fallback models.',
      requestId,
      undefined,
      undefined,
      'gateway_image_input_unsupported',
    );
  }
  if (modelPlan.length === 0) {
    return gatewayError(
      request,
      env,
      route,
      400,
      'The requested tools or streaming mode are unsupported by the model and its configured fallbacks.',
      requestId,
      undefined,
      undefined,
      'gateway_model_capability_unsupported',
    );
  }
  const visionProviderConfigured =
    !imageInputRequired ||
    modelPlan.some((round) =>
      round.some(({ model }) => TIER_ORDER.some((tierNumber) => tiers[tierNumber].some((node) => servesModel(node, model, knownModels)))),
    );
  if (!visionProviderConfigured) {
    return gatewayError(
      request,
      env,
      route,
      400,
      'No image-capable Provider is configured for the requested model or its explicitly configured fallbacks.',
      requestId,
      undefined,
      undefined,
      'gateway_image_provider_unsupported',
    );
  }

  let familyModelKey: string | undefined;
  let hasFamilyFallback = false;
  for (const round of modelPlan) {
    for (const { model } of round) {
      const currentModelKey = model.trim().toLowerCase();
      if (familyModelKey === undefined) familyModelKey = currentModelKey;
      else if (familyModelKey !== currentModelKey) {
        hasFamilyFallback = true;
        break;
      }
    }
    if (hasFamilyFallback) break;
  }

  const failedDomains = new Set<string>();
  let failedDomainNodeIdsCache:
    | Map<string, { failedDomainCount: number; nodes: ReadonlyArray<RuntimeNode>; nodeIds: ReadonlySet<string> }>
    | undefined;
  const getFailedDomainNodeIds = (model: string, surface?: string, attempted?: Set<string>) => {
    if (failedDomains.size === 0 || attempted) {
      return failedDomainNodeIds(config.nodes, model, failedDomains, surface, attempted);
    }
    failedDomainNodeIdsCache ??= new Map();
    return failedDomainNodeIds(config.nodes, model, failedDomains, surface, undefined, failedDomainNodeIdsCache);
  };
  const nodesById = config.nodeById ?? new Map(config.nodes.map((node) => [node.id, node]));

  const baseFeasibility = new Map<string, RouteFeasibilityResult>([[requestedModel, feasibility]]);
  let failedDomainFeasibilityCache: Map<string, { failedDomainCount: number; result: RouteFeasibilityResult }> | undefined;
  const feasibilityForModel = (model: string, excludedNodeIds?: ReadonlySet<string> | null): RouteFeasibilityResult => {
    if (!excludedNodeIds?.size) {
      const cached = baseFeasibility.get(model);
      if (cached) return cached;
    } else {
      const cached = failedDomainFeasibilityCache?.get(model);
      if (cached?.failedDomainCount === failedDomains.size) return cached.result;
    }
    const descriptor = { ...reqDescriptor, model };
    const result = evaluateRouteFeasibility({
      route,
      requestedModel: model,
      requestDescriptor: descriptor,
      tiers,
      env,
      excludedNodeIds,
    });
    if (!excludedNodeIds?.size) {
      baseFeasibility.set(model, result);
    } else {
      failedDomainFeasibilityCache ??= new Map();
      failedDomainFeasibilityCache.set(model, { failedDomainCount: failedDomains.size, result });
    }
    return result;
  };

  const futureAttemptReserveFor = (futurePasses: Iterable<ModelFallbackPass>, passAttemptCeiling: number): number => {
    if (!hasFamilyFallback) return 0;
    let slotsLeft = Math.max(0, requestPolicy.maxAttempts - passAttemptCeiling);
    if (slotsLeft === 0) return 0;
    let reserved = 0;
    for (const futurePass of futurePasses) {
      if (slotsLeft === 0) break;
      const excluded = getFailedDomainNodeIds(futurePass.model, reqDescriptor.surface);
      if (!feasibilityForModel(futurePass.model, excluded).reachable) continue;
      const cap = futurePass.attemptCap == null ? slotsLeft : futurePass.attemptCap;
      const take = Math.min(slotsLeft, Math.max(0, cap));
      reserved += take;
      slotsLeft -= take;
    }
    return reserved;
  };

  const state: LoopContext['state'] = {
    attempted: new Set<string>(),
    attempts: [],
    logicalAttempts: 0,
    dispatches: 0,
    hedges: 0,
    failureKinds: {},
    logger,
    requestId,
    retrySlot,
    maxAttempts: requestPolicy.maxAttempts,
    maxDispatches: requestPolicy.maxAttempts + limits.maxHedgesPerRequest,
    requestedModel,
    nodes: config.nodes,
    nodeById: nodesById,
    knownModels,
    tierAttemptsUsed: {},
  };

  const candidateSessionId = limits.tier1AffinityWrite ? resolveTier1SessionId(request, env) : null;
  const sessionId = candidateSessionId && hasAtLeastTwoSupportedNodes(tiers[1], reqDescriptor) ? candidateSessionId : null;
  const [, affinityRead] = await Promise.all([
    tiers[1].length > 0 ? hydrateSharedTier1Cooldowns(env, Date.now(), tiers[1]) : undefined,
    sessionId ? readTier1Affinity(env, sessionId, ctx) : null,
  ]);
  const tier1Session = affinityRead === undefined ? null : sessionId;
  const tier1Affinity = affinityRead ?? null;
  const tier1EvaluateAffinity = shouldEvaluateAffinity(tier1Session);
  const tier1Rng = makeTier1Rng(env);

  const loopCtx: LoopContext = {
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
    bodyChars: reqDescriptor.bodyChars,
    limits,
    exposeUpstreamInfo,
    state,
    failoverBudgetMs,
    requestStartMs,
    policy: requestPolicy,
    tiers,
    tier1Affinity,
    tier1EvaluateAffinity,
    tier1Rng,
    tier1Session,
    knownModels,
    feasibility,
    futureAttemptReserve: 0,
    edgeCachePlan,
  };

  const pendingRounds = modelPlan;
  const triedModels = new Set<string>();
  const requestedModelKey = requestedModel.trim().toLowerCase();
  const availabilityOf = (model: string): number => {
    const now = Date.now();
    const excludedNodeIds = getFailedDomainNodeIds(model);
    const modelRequest = model === reqDescriptor.model ? reqDescriptor : { ...reqDescriptor, model };
    if (model.trim().toLowerCase() === requestedModelKey) {
      return tier1HasDispatchableNode(tiers[1], modelRequest, excludedNodeIds, now, knownModels, requestPolicy.maxInFlight ?? null) ? 0 : Infinity;
    }
    return tier1ModelAvailability(tiers[1], modelRequest, now, knownModels, requestPolicy.maxInFlight ?? null, excludedNodeIds);
  };
  const upcomingPasses = function* (roundIndex: number, pending: ReadonlyArray<ModelFallbackPass>) {
    for (const pass of pending) yield pass;
    for (let futureRoundIndex = roundIndex + 1; futureRoundIndex < pendingRounds.length; futureRoundIndex++) {
      const futureRound = pendingRounds[futureRoundIndex];
      if (futureRound) {
        for (const pass of futureRound) yield pass;
      }
    }
  };
  modelRoundsLoop: for (let roundIndex = 0; roundIndex < pendingRounds.length; roundIndex++) {
    const pending = pendingRounds[roundIndex] ?? [];
    while (pending.length > 0) {
      const [pass] = pending.splice(pickNextModelPass(pending, requestedModel, availabilityOf), 1);
      if (!pass) continue;
      if (state.logicalAttempts >= requestPolicy.maxAttempts || state.retryShed) break modelRoundsLoop;
      const remainingBudgetMs = failoverBudgetMs - (Date.now() - requestStartMs);
      if (remainingBudgetMs <= 0) {
        state.requestedModel = requestedModel;
        return buildBudgetExhaustedResponse(request, env, route, requestId, requestedModel, state, exposeUpstreamInfo);
      }

      const effectiveModel = pass.model;
      const passStartAttempts = state.logicalAttempts;
      const passAttemptCeiling =
        pass.attemptCap == null ? requestPolicy.maxAttempts : Math.min(requestPolicy.maxAttempts, passStartAttempts + pass.attemptCap);
      const passPolicy = passAttemptCeiling === requestPolicy.maxAttempts ? requestPolicy : { ...requestPolicy, maxAttempts: passAttemptCeiling };

      const effectiveReqDescriptor = { ...reqDescriptor, model: effectiveModel };
      getFailedDomainNodeIds(effectiveModel, reqDescriptor.surface, state.attempted);
      const domainExcluded = state.attempted.size;
      const effectiveFeasibility = feasibilityForModel(effectiveModel, state.attempted);

      if (!effectiveFeasibility.reachable) {
        if (domainExcluded > 0) {
          logLazy(
            logger,
            'debug',
            () =>
              `model-fallback skip request=${requestId} requested=${requestedModel}` +
              ` effective=${effectiveModel} reason=spent_failure_domain` +
              ` domain_excluded=${domainExcluded}`,
          );
        }
        continue;
      }

      state.requestedModel = effectiveModel;
      const modelKey = effectiveModel.trim().toLowerCase();
      let hasUntriedLater = false;
      for (const later of upcomingPasses(roundIndex, pending)) {
        const laterKey = later.model.trim().toLowerCase();
        if (laterKey !== modelKey && !triedModels.has(laterKey)) {
          hasUntriedLater = true;
          break;
        }
      }
      let hasEarlierModelTried = false;
      for (const tried of triedModels) {
        if (tried !== modelKey) {
          hasEarlierModelTried = true;
          break;
        }
      }
      triedModels.add(modelKey);
      const futureAttemptReserve = futureAttemptReserveFor(upcomingPasses(roundIndex, pending), passAttemptCeiling);
      const effectiveLoopCtx: LoopContext = {
        ...loopCtx,
        feasibility: effectiveFeasibility,
        policy: passPolicy,
        attemptCapMs: hasUntriedLater ? SIBLING_HOP_CAP_MS + requestSizeAllowanceMs(reqDescriptor.bodyChars) : null,
        takeRemainingWindow: hasEarlierModelTried && !hasUntriedLater,
        futureAttemptReserve,
      };

      if (effectiveModel !== requestedModel || roundIndex > 0 || domainExcluded > 0) {
        logLazy(
          logger,
          'info',
          () =>
            `model-fallback request=${requestId} round=${roundIndex + 1}/${modelPlan.length}` +
            ` requested=${requestedModel} effective=${effectiveModel}` +
            ` pass_cap=${pass.attemptCap ?? 'policy'}` +
            ` future_reserve=${futureAttemptReserve}` +
            ` domain_excluded=${domainExcluded}` +
            ` logical_attempts=${state.logicalAttempts}/${requestPolicy.maxAttempts}`,
        );
      }

      const nativeResult = await runTierLoop(effectiveLoopCtx, effectiveReqDescriptor, null);
      if (nativeResult) return deliver(nativeResult, effectiveLoopCtx);
      rememberFailedDomains(failedDomains, nodesById, state.attempted, effectiveModel, state.attempts);

      if (state.logicalAttempts >= requestPolicy.maxAttempts) break modelRoundsLoop;
      if (state.logicalAttempts >= passAttemptCeiling) continue;

      const fallbackLoopCtx: LoopContext = {
        ...effectiveLoopCtx,
        futureAttemptReserve: futureAttemptReserveFor(upcomingPasses(roundIndex, pending), passAttemptCeiling),
      };
      const fbResult = await runFallbackChain({
        loopCtx: fallbackLoopCtx,
        route,
        requestedModel: effectiveModel,
        runTierLoop,
      });
      if (fbResult) return deliver(fbResult, fallbackLoopCtx);
      rememberFailedDomains(failedDomains, nodesById, state.attempted, effectiveModel, state.attempts);
    }
  }

  state.requestedModel = requestedModel;
  return buildExhaustedResponse(
    request,
    env,
    route,
    requestId,
    requestedModel,
    state,
    tiers,
    exposeUpstreamInfo,
    reqDescriptor,
    knownModels,
    hasFamilyFallback,
  );
}

async function deliver(response: Response, loopCtx: LoopContext): Promise<Response> {
  if (response.status === 200 && loopCtx.state.dispatches > 1 && hasConfirmedUpstreamFailure(loopCtx.state.attempts)) {
    const headers = new Headers(response.headers);
    headers.set('x-gateway-dispatches', String(loopCtx.state.dispatches));
    headers.set('x-gateway-attempts', String(loopCtx.state.logicalAttempts));
    headers.set('x-gateway-failover', 'true');
    response = new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
  const plan = loopCtx.edgeCachePlan;
  if (!plan || response.status !== 200) return response;
  // storeEdgeCacheResponse tees `response` synchronously (its `response.clone()` call) before
  // doing any async work, so trigger it BEFORE building the client-facing response below.
  // injectMissHeader constructs a new Response from `response.body`, which disturbs the
  // original stream; cloning after that point throws "Body has already been consumed".
  // Also never await the cache task to completion here: storeEdgeCacheResponse reads from
  // the cloned branch, and nothing drains the client-facing branch until this function
  // returns, so awaiting it before returning would starve that branch of a reader and
  // deadlock on any response large enough or long-lived enough to hit backpressure (e.g. a
  // real SSE stream).
  const cacheTask = storeEdgeCacheResponse(loopCtx.ctx, plan.keyRequest, response, plan.ttlSec, plan.stream, plan.route, loopCtx.request.signal);
  const result = injectMissHeader(response, loopCtx.request, loopCtx.env);
  if (loopCtx.ctx && typeof loopCtx.ctx.waitUntil === 'function') {
    try {
      loopCtx.ctx.waitUntil(cacheTask);
    } catch {
      cacheTask.catch(() => {});
    }
  } else {
    cacheTask.catch(() => {});
  }
  return result;
}
