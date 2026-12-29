import { hasImageInput } from '../../packages/contracts/image-input.ts';
import { getProviderProfile } from '../../packages/contracts/provider-profiles.ts';
import type { ExecutionContextLike, GatewayEnv } from '../../packages/contracts/runtime.ts';
import { getVisibleModelSet } from '../../src/config/model-visibility.ts';
import { loadModelsConfig, resolvePerceptionModel, resolveVisionCandidates } from '../../src/config/models.ts';
import { modelRegistryEntry, servesModel } from '../../src/config/registry.ts';
import { getLimits, requestSizeAllowanceMs } from '../../src/config/timeouts.ts';
import { getLogger, logLazy } from '../../src/observability/logger.ts';
import { admitMeteredRequestBody } from '../../src/ratelimit/body-budget.ts';
import { trackIsolateRequest } from '../../src/ratelimit/isolate-concurrency.ts';
import { configureTier1ProbeGate, tier1HasDispatchableNode } from '../../src/reliability/tier1-state.ts';
import type { RuntimeNode } from '../../src/types/node.ts';
import type { LoopContext, RequestMetricsContext, RouteFeasibilityResult } from '../../src/types/request.ts';
import type { TierMap } from '../../src/types/scheduler.ts';
import { injectMissHeader, matchEdgeCache, resolveEdgeCachePlan, storeEdgeCacheResponse } from './cache/edge-cache.ts';
import { isExplicitImageToolCall, prepareAutomaticImageToolBody, runAutomaticImageTool, runExplicitImageTool } from './chat-image-tool.ts';
import { runFallbackChain } from './fallback.ts';
import { buildPerceptionFollowupBody, readPerceptionText } from './perception-reply.ts';
import { authorizeModel } from './policy/model-authz.ts';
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
import { hasAtLeastTwoSupportedNodes, modelLatencyEstimate, tierHasDispatchableNode } from './scheduling/scheduler.ts';
import { makeTier1Rng } from './scheduling/tier-policy.ts';
import { readTier1Affinity, resolveTier1SessionId, shouldEvaluateAffinity } from './scheduling/tier1-affinity.ts';
import { tier1ModelAvailability, tier1ModelLatencyEstimate } from './scheduling/tier1-scheduler.ts';
import { runTierLoop } from './tier-loop.ts';

const SIBLING_HOP_CAP_MS = 45_000;

function createRequestMetricsContext(): RequestMetricsContext {
  return { dispatches: 0, logicalAttempts: 0, failover: false };
}

function accumulateRequestMetrics(metrics: RequestMetricsContext, loopCtx: LoopContext): void {
  metrics.dispatches += loopCtx.state.dispatches;
  metrics.logicalAttempts += loopCtx.state.logicalAttempts;
  metrics.failover ||= loopCtx.state.dispatches > 1 && hasConfirmedUpstreamFailure(loopCtx.state.attempts);
}

function internalRouteContext(
  request: Request,
  requestId: string,
  logicalRequestStartMs: number,
  requestMetrics: RequestMetricsContext,
): RequestRouteContext {
  const url = new URL(request.url);
  const pathname = normalizePath(url.pathname);
  return {
    url,
    pathname,
    route: detectRoute(request.method, pathname),
    logicalRequestStartMs,
    requestId,
    requestMetrics,
    skipImageToolSelection: true,
  };
}

function addRequestContextHeaders(response: Response, routeContext?: Pick<RequestRouteContext, 'requestId' | 'requestMetrics'>): Response {
  if (!routeContext?.requestId && !routeContext?.requestMetrics) return response;
  const headers = new Headers(response.headers);
  if (routeContext.requestId) headers.set('x-request-id', routeContext.requestId);
  const metrics = routeContext.requestMetrics;
  if (metrics?.failover) {
    headers.set('x-gateway-dispatches', String(metrics.dispatches));
    headers.set('x-gateway-attempts', String(metrics.logicalAttempts));
    headers.set('x-gateway-failover', 'true');
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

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
  let response: Response;
  try {
    response = await runAdmittedRequest(request, env, ctx, retrySlot, observeBodyBytes, routeContext);
  } finally {
    await waitForSharedTier1CooldownWrites(ctx);
    retrySlot.end();
  }
  return addRequestContextHeaders(response, routeContext);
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

  const {
    requestId,
    requestStartMs,
    logicalRequestStartMs,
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
  const modelsConfig = loadModelsConfig(env);
  const requestedModelHasNativeVision = modelRegistryEntry(env, requestedModel).catalog.capabilities.vision === true;
  const needsVisionDelegation = imageInputRequired && !requestedModelHasNativeVision;
  const visibleModels = needsVisionDelegation ? getVisibleModelSet(knownModels, pre.authResult) : undefined;
  const configuredPerceptionModel = visibleModels ? resolvePerceptionModel(modelsConfig, requestedModel, visibleModels) : undefined;
  const delegatedVision = needsVisionDelegation && configuredPerceptionModel != null;
  const visionCandidateModels = delegatedVision && visibleModels ? resolveVisionCandidates(modelsConfig, requestedModel, visibleModels) : [];
  if (imageInputRequired && !requestedModelHasNativeVision && !configuredPerceptionModel) {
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

  if (route === 'openai_chat' && !routeContext?.skipImageToolSelection && isExplicitImageToolCall(bodyJson)) {
    const requestMetrics = routeContext?.requestMetrics ?? createRequestMetricsContext();
    return runExplicitImageTool({
      request,
      env,
      body: bodyJson,
      auth: pre.authResult,
      knownModels,
      requestedModel,
      requestId,
      requestMetrics,
      execute: (subrequest) =>
        handleAdmittedRequest(
          subrequest,
          env,
          ctx,
          observeBodyBytes,
          internalRouteContext(subrequest, requestId, logicalRequestStartMs, requestMetrics),
        ),
    });
  }

  const automaticImageBody =
    route === 'openai_chat' && !routeContext?.skipImageToolSelection
      ? prepareAutomaticImageToolBody(bodyJson, env, pre.authResult, knownModels, requestedModel)
      : null;
  if (automaticImageBody) {
    const requestMetrics = routeContext?.requestMetrics ?? createRequestMetricsContext();
    return runAutomaticImageTool({
      request,
      env,
      body: automaticImageBody,
      auth: pre.authResult,
      knownModels,
      requestedModel,
      requestId,
      requestMetrics,
      deadlineMs: requestStartMs + failoverBudgetMs,
      executeChat: (subrequest) =>
        handleAdmittedRequest(
          subrequest,
          env,
          ctx,
          observeBodyBytes,
          internalRouteContext(subrequest, requestId, logicalRequestStartMs, requestMetrics),
        ),
      executeImage: (subrequest) =>
        handleAdmittedRequest(
          subrequest,
          env,
          ctx,
          observeBodyBytes,
          internalRouteContext(subrequest, requestId, logicalRequestStartMs, requestMetrics),
        ),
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
  const executionBodyJson = delegatedVision ? { ...bodyJson, stream: false } : bodyJson;
  const tiers: TierMap<RuntimeNode[]> = imageInputRequired
    ? (config.imageInputTiers ?? {
        1: configuredTiers[1].filter((node) => getProviderProfile(node.provider).imageInput),
        2: configuredTiers[2].filter((node) => getProviderProfile(node.provider).imageInput),
      })
    : configuredTiers;
  const feasibility = imageInputRequired
    ? evaluateRouteFeasibility({ route, requestedModel: reqDescriptor.model, requestDescriptor: reqDescriptor, tiers, env })
    : initialFeasibility;
  const requiresTools = Array.isArray(bodyJson.tools) && bodyJson.tools.length > 0;
  const routingModel = imageInputRequired ? reqDescriptor.model : requestedModel;
  let configuredPlan: Array<{ model: string; attemptCap: number | null }[]> | readonly ReadonlyArray<ModelFallbackPass>[] =
    route === 'openai_images'
      ? [[{ model: requestedModel, attemptCap: null }]]
      : getCachedModelFallbackPlan(routingModel, knownModels, requestPolicy.maxAttempts, modelsConfig);
  if (delegatedVision) {
    if (visionCandidateModels.length > 0) {
      const head = configuredPlan[0] ? [...configuredPlan[0]] : [];
      const existingKeys = new Set(head.map((pass) => pass.model.trim().toLowerCase()));
      existingKeys.add(routingModel.trim().toLowerCase());
      for (const model of visionCandidateModels) {
        const key = model.trim().toLowerCase();
        if (existingKeys.has(key)) continue;
        existingKeys.add(key);
        head.push({ model, attemptCap: 1 });
      }
      configuredPlan = [head, ...configuredPlan.slice(1)];
    }
  }
  const modelPlan: ModelFallbackPass[][] = [];
  for (const round of configuredPlan) {
    const supportedRound: ModelFallbackPass[] = [];
    for (const pass of round) {
      const { model } = pass;
      const capabilities = modelRegistryEntry(env, model).catalog.capabilities;
      const declared = modelsConfig[model]?.catalog.capabilities;
      if (imageInputRequired && capabilities.vision !== true) continue;
      if (imageInputRequired && authorizeModel(model, knownModels, pre.authResult).allowed !== true) continue;
      if (requiresTools && declared?.tools === false) continue;
      if (!delegatedVision && clientWantsStream && declared?.stream === false) continue;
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

  const baseFeasibility = new Map<string, RouteFeasibilityResult>([[routingModel, feasibility]]);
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
    requestMetrics: routeContext?.requestMetrics,
    route,
    requestedModel,
    clientWantsStream: delegatedVision ? false : clientWantsStream,
    fakeStream: delegatedVision ? false : fakeStream,
    bodyJson: executionBodyJson,
    rawBody: delegatedVision ? undefined : rawBody,
    imageInputRequired,
    bodyChars: reqDescriptor.bodyChars,
    limits,
    exposeUpstreamInfo,
    state,
    failoverBudgetMs,
    requestStartMs,
    logicalRequestStartMs,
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
    const tier1Score = tier1ModelAvailability(tiers[1], modelRequest, now, knownModels, requestPolicy.maxInFlight ?? null, excludedNodeIds);
    if (Number.isFinite(tier1Score)) return tier1Score;
    if (delegatedVision && tierHasDispatchableNode(tiers[2], modelRequest, new Set(excludedNodeIds), now, knownModels)) {
      return Number.MAX_SAFE_INTEGER;
    }
    return Infinity;
  };
  const latencyOf = (model: string): number => {
    const now = Date.now();
    const excludedNodeIds = getFailedDomainNodeIds(model);
    const modelRequest = model === reqDescriptor.model ? reqDescriptor : { ...reqDescriptor, model };
    return Math.min(
      tier1ModelLatencyEstimate(tiers[1], modelRequest, now, knownModels, requestPolicy.maxInFlight ?? null, excludedNodeIds),
      modelLatencyEstimate(tiers[2], modelRequest, now, knownModels, excludedNodeIds),
    );
  };
  modelRoundsLoop: for (let roundIndex = 0; roundIndex < pendingRounds.length; roundIndex++) {
    const pending = pendingRounds[roundIndex] ?? [];
    while (pending.length > 0) {
      const [pass] = pending.splice(pickNextModelPass(pending, requestedModel, availabilityOf, delegatedVision ? latencyOf : undefined), 1);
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
      // Build the remaining pass sequence once for this model pass instead of
      // recreating generators for each lookahead and reserve calculation.
      const upcomingPasses: ModelFallbackPass[] = [];
      for (const remaining of pending) upcomingPasses.push(remaining);
      for (let futureRoundIndex = roundIndex + 1; futureRoundIndex < pendingRounds.length; futureRoundIndex++) {
        const futureRound = pendingRounds[futureRoundIndex];
        if (futureRound) {
          for (const remaining of futureRound) upcomingPasses.push(remaining);
        }
      }
      let hasUntriedLater = false;
      for (const later of upcomingPasses) {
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
      const futureAttemptReserve = futureAttemptReserveFor(upcomingPasses, passAttemptCeiling);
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
      if (nativeResult) {
        return deliver(
          nativeResult,
          effectiveLoopCtx,
          delegatedVision ? { body: bodyJson, sourceModel: requestedModel } : undefined,
          observeBodyBytes,
        );
      }
      rememberFailedDomains(failedDomains, nodesById, state.attempted, effectiveModel, state.attempts);

      if (state.logicalAttempts >= requestPolicy.maxAttempts) break modelRoundsLoop;
      if (state.logicalAttempts >= passAttemptCeiling) continue;

      const fallbackLoopCtx: LoopContext = {
        ...effectiveLoopCtx,
        futureAttemptReserve: futureAttemptReserveFor(upcomingPasses, passAttemptCeiling),
      };
      const fbResult = await runFallbackChain({
        loopCtx: fallbackLoopCtx,
        route,
        requestedModel: effectiveModel,
        runTierLoop,
      });
      if (fbResult) {
        return deliver(fbResult, fallbackLoopCtx, delegatedVision ? { body: bodyJson, sourceModel: requestedModel } : undefined, observeBodyBytes);
      }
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
    visionCandidateModels,
  );
}

async function deliver(
  response: Response,
  loopCtx: LoopContext,
  delegatedVision?: { body: Record<string, unknown>; sourceModel: string },
  observeBodyBytes?: (actualBytes: number) => boolean,
): Promise<Response> {
  if (delegatedVision && response.status === 200) {
    const requestMetrics = loopCtx.requestMetrics ?? createRequestMetricsContext();
    accumulateRequestMetrics(requestMetrics, loopCtx);
    const deadlineMs = loopCtx.requestStartMs + loopCtx.failoverBudgetMs;
    const perceptionText = await readPerceptionText(response, loopCtx.route, deadlineMs);
    if (!perceptionText) {
      return addRequestContextHeaders(
        gatewayError(
          loopCtx.request,
          loopCtx.env,
          loopCtx.route,
          502,
          'The Perception model returned no usable text result.',
          loopCtx.requestId,
          undefined,
          undefined,
          'gateway_perception_reply_invalid',
        ),
        { requestId: loopCtx.requestId, requestMetrics },
      );
    }
    const followupBody = buildPerceptionFollowupBody(delegatedVision.body, loopCtx.route, delegatedVision.sourceModel, perceptionText);
    const headers = new Headers({ 'content-type': 'application/json', 'x-gateway-deadline-ms': String(deadlineMs) });
    for (const name of ['authorization', 'x-api-key', 'anthropic-version', 'anthropic-beta', 'origin']) {
      const value = loopCtx.request.headers.get(name);
      if (value) headers.set(name, value);
    }
    const followupRequest = new Request(loopCtx.request.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(followupBody),
      signal: loopCtx.request.signal,
    });
    return handleAdmittedRequest(
      followupRequest,
      loopCtx.env,
      loopCtx.ctx,
      observeBodyBytes ?? (() => true),
      internalRouteContext(followupRequest, loopCtx.requestId, loopCtx.logicalRequestStartMs ?? loopCtx.requestStartMs, requestMetrics),
    );
  }
  if (loopCtx.requestMetrics) accumulateRequestMetrics(loopCtx.requestMetrics, loopCtx);
  if (response.status === 200 && loopCtx.state.dispatches > 1 && hasConfirmedUpstreamFailure(loopCtx.state.attempts)) {
    const headers = new Headers(response.headers);
    headers.set('x-gateway-dispatches', String(loopCtx.state.dispatches));
    headers.set('x-gateway-attempts', String(loopCtx.state.logicalAttempts));
    headers.set('x-gateway-failover', 'true');
    response = new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
  const plan = loopCtx.edgeCachePlan;
  if (!plan || response.status !== 200) return response;
  await storeEdgeCacheResponse(loopCtx.ctx, plan.keyRequest, response.clone(), plan.ttlSec, plan.stream, plan.route, loopCtx.request.signal);
  return injectMissHeader(response, loopCtx.request, loopCtx.env);
}
