import { resolvePhysicalModel } from '../../../packages/config-core/registry.ts';
import type { ModelEntry } from '../../../src/config/models.ts';
import { credentialSlotId } from '../../../src/reliability/shared-credential-group.ts';
import type { RuntimeNode } from '../../../src/types/node.ts';
import { classifyRequestFailureDomains } from '../reliability/retry-budget.ts';
import { inferMirroredModelSiblings } from './automatic-model-family.ts';

const DEFAULT_FAMILY_ATTEMPT_BUDGET = 6;
const EMPTY_FAILED_DOMAIN_NODE_IDS: ReadonlySet<string> = new Set();
const keyFailureDomainByNode = new WeakMap<RuntimeNode, { slotId: string; key: string }>();
const modelFailureDomainByNode = new WeakMap<RuntimeNode, { slotId: string; physicalModel: string | null; key: string }>();
const physicalRouteFailureDomainByNode = new WeakMap<
  RuntimeNode,
  {
    tier: RuntimeNode['tier'];
    provider: RuntimeNode['provider'];
    baseUrl: RuntimeNode['baseUrl'];
    protocol: RuntimeNode['protocol'];
    surface: string;
    physicalModel: string | null;
    key: string;
  }
>();
export type ModelFallbackPass = Readonly<{ model: string; attemptCap: number | null }>;
export type ModelFallbackPlan = ReadonlyArray<ReadonlyArray<ModelFallbackPass>>;

const cachedPlans = new WeakMap<ReadonlySet<string>, WeakMap<Record<string, ModelEntry>, Map<string, Map<number, ModelFallbackPlan>>>>();

function keyOf(model: string): string {
  return model.trim().toLowerCase();
}

type ModelFallbackResolution = {
  rounds: string[][];
  requestedEntry: ModelEntry | undefined;
  targets: readonly string[];
  hasDeclaredFallback: boolean;
  mode: 'one_way' | 'recheck';
};

function createModelEntryLookup(modelsConfig: Record<string, ModelEntry>): (model: string) => ModelEntry | undefined {
  let byKey: Map<string, ModelEntry> | undefined;
  return (model) => {
    const exact = modelsConfig[model];
    if (exact != null) return exact;
    if (!byKey) {
      byKey = new Map();
      for (const [name, entry] of Object.entries(modelsConfig)) {
        const key = keyOf(name);
        if (!byKey.has(key)) byKey.set(key, entry);
      }
    }
    return byKey.get(keyOf(model));
  };
}

function catalogByKey(knownModels: ReadonlySet<string>): Map<string, string> {
  const catalog = new Map<string, string>();
  for (const model of knownModels) {
    const key = keyOf(model);
    if (key && !catalog.has(key)) catalog.set(key, model);
  }
  return catalog;
}

function configuredTargets(requested: string, getModelEntry: (model: string) => ModelEntry | undefined): readonly string[] {
  return getModelEntry(requested)?.policy.fallback ?? [];
}

function fallbackMode(
  requested: string,
  requestedEntry: ModelEntry | undefined,
  targets: readonly string[],
  getModelEntry: (model: string) => ModelEntry | undefined,
): 'one_way' | 'recheck' {
  if (requestedEntry?.policy.fallback_mode) return requestedEntry.policy.fallback_mode;
  const requestedKey = keyOf(requested);
  for (const target of targets) {
    if (configuredTargets(target, getModelEntry).some((reverse) => keyOf(reverse) === requestedKey)) return 'recheck';
  }
  return 'one_way';
}

function configuredAttemptCaps(requestedEntry: ModelEntry | undefined): readonly number[] | undefined {
  return requestedEntry?.policy.fallback_attempt_caps;
}

function resolveModelFallbackRounds(
  requestedModel: string,
  knownModels: ReadonlySet<string>,
  getModelEntry: (model: string) => ModelEntry | undefined,
): ModelFallbackResolution {
  const requestedEntry = getModelEntry(requestedModel);
  const declaredTargets = requestedEntry?.policy.fallback;
  const hasDeclaredFallback = declaredTargets !== undefined;
  const targets = declaredTargets ?? inferMirroredModelSiblings(requestedModel, knownModels);
  const catalog = catalogByKey(knownModels);
  const first = [requestedModel];
  const seen = new Set([keyOf(requestedModel)]);
  for (const target of targets) {
    const key = keyOf(target);
    const resolved = catalog.get(key);
    if (resolved && !seen.has(key)) {
      first.push(resolved);
      seen.add(key);
    }
  }
  if (first.length <= 1 || !hasDeclaredFallback) {
    return { rounds: [first], requestedEntry, targets, hasDeclaredFallback, mode: 'one_way' };
  }
  const mode = fallbackMode(requestedModel, requestedEntry, targets, getModelEntry);
  const second = mode === 'one_way' ? first.slice(1) : [...first];
  return { rounds: second.length ? [first, second] : [first], requestedEntry, targets, hasDeclaredFallback, mode };
}

export function buildModelFallbackRounds(
  requestedModel: string,
  knownModels: ReadonlySet<string>,
  modelsConfig: Record<string, ModelEntry> = {},
): string[][] {
  return resolveModelFallbackRounds(requestedModel, knownModels, createModelEntryLookup(modelsConfig)).rounds;
}

function normalizedBudget(maxAttempts: number): number {
  if (!Number.isFinite(maxAttempts)) return DEFAULT_FAMILY_ATTEMPT_BUDGET;
  return Math.max(1, Math.trunc(maxAttempts));
}

function firstRoundPlan(
  round: readonly string[],
  maxAttempts: number,
  template: readonly string[],
  mode: 'one_way' | 'recheck',
  configuredCaps?: readonly number[],
  defaultAttemptCap?: number,
): ModelFallbackPass[] {
  const visibleCount = Math.min(round.length, maxAttempts);
  let remaining = Math.max(0, maxAttempts - visibleCount);
  const sourcePreference = Math.max(1, Math.min(template.length, maxAttempts - template.length + 1));
  const result: ModelFallbackPass[] = [];
  let index = 0;
  for (const model of round) {
    if (index >= visibleCount) break;
    let attemptCap = 1;
    const rank = remaining > 0 ? template.findIndex((name) => keyOf(name) === keyOf(model)) : -1;
    if (remaining > 0 && rank >= 0) {
      const desired =
        configuredCaps?.[rank] ?? defaultAttemptCap ?? (mode === 'recheck' ? Math.max(1, template.length - rank) : rank === 0 ? sourcePreference : 1);
      const extra = Math.min(remaining, Math.max(0, desired - attemptCap));
      attemptCap += extra;
      remaining -= extra;
    }
    result.push({ model, attemptCap });
    index++;
  }
  return result;
}

export function buildModelFallbackPlan(
  requestedModel: string,
  knownModels: ReadonlySet<string>,
  maxAttempts: number = DEFAULT_FAMILY_ATTEMPT_BUDGET,
  modelsConfig: Record<string, ModelEntry> = {},
): ModelFallbackPass[][] {
  const getModelEntry = createModelEntryLookup(modelsConfig);
  const { rounds, requestedEntry, targets, hasDeclaredFallback, mode } = resolveModelFallbackRounds(requestedModel, knownModels, getModelEntry);
  if ((rounds[0]?.length ?? 0) <= 1) return [[{ model: requestedModel, attemptCap: null }]];
  const attemptBudget = normalizedBudget(maxAttempts);
  const isInferred = !hasDeclaredFallback;
  const fairCap = Math.max(1, Math.floor(attemptBudget / (rounds[0]?.length ?? 1)));
  const first = firstRoundPlan(
    rounds[0] ?? [requestedModel],
    attemptBudget,
    [requestedModel, ...targets],
    isInferred ? 'one_way' : mode,
    isInferred ? undefined : configuredAttemptCaps(requestedEntry),
    isInferred ? fairCap : undefined,
  );
  const allowed = new Set<string>();
  for (const pass of first) allowed.add(keyOf(pass.model));
  const result: ModelFallbackPass[][] = [first];
  if (attemptBudget <= 1) return result;
  const second: ModelFallbackPass[] = [];
  for (const model of rounds[1] ?? []) {
    if (allowed.has(keyOf(model))) second.push({ model, attemptCap: 1 });
  }
  if (second.length) result.push(second);
  return result;
}

function freezeModelFallbackPlan(plan: ModelFallbackPass[][]): ModelFallbackPlan {
  return Object.freeze(plan.map((round) => Object.freeze(round.map((pass) => Object.freeze(pass)))));
}

export function getCachedModelFallbackPlan(
  requestedModel: string,
  knownModels: ReadonlySet<string>,
  maxAttempts: number,
  modelsConfig: Record<string, ModelEntry>,
): ModelFallbackPlan {
  let plansByConfig = cachedPlans.get(knownModels);
  if (!plansByConfig) {
    plansByConfig = new WeakMap();
    cachedPlans.set(knownModels, plansByConfig);
  }
  let plansByModel = plansByConfig.get(modelsConfig);
  if (!plansByModel) {
    plansByModel = new Map();
    plansByConfig.set(modelsConfig, plansByModel);
  }
  let plansByAttemptBudget = plansByModel.get(requestedModel);
  if (!plansByAttemptBudget) {
    plansByAttemptBudget = new Map();
    plansByModel.set(requestedModel, plansByAttemptBudget);
  }
  const cachedPlan = plansByAttemptBudget.get(maxAttempts);
  if (cachedPlan) return cachedPlan;

  const plan = freezeModelFallbackPlan(buildModelFallbackPlan(requestedModel, knownModels, maxAttempts, modelsConfig));
  plansByAttemptBudget.set(maxAttempts, plan);
  return plan;
}

export function pickNextModelPass(
  pending: ReadonlyArray<ModelFallbackPass>,
  requestedModel: string,
  availabilityOf: (model: string) => number,
  latencyOf?: (model: string) => number,
): number {
  if (pending.length <= 1) return 0;
  const requestedKey = keyOf(requestedModel);
  let best = 0;
  let bestScore = Infinity;
  let fastest = Infinity;
  let fastestIndex = -1;
  for (const [index, pass] of pending.entries()) {
    const score = availabilityOf(pass.model);
    if (latencyOf && Number.isFinite(score)) {
      const latency = latencyOf(pass.model);
      if (Number.isFinite(latency) && latency < fastest) {
        fastest = latency;
        fastestIndex = index;
      }
    }
    if (keyOf(pass.model) === requestedKey && Number.isFinite(score)) {
      if (!latencyOf) return index;
    }
    if (score < bestScore) {
      best = index;
      bestScore = score;
    }
  }
  if (fastestIndex >= 0) return fastestIndex;
  return best;
}

export function hasModelFamilyFallback(requestedModel: string, modelsConfig: Record<string, ModelEntry> = {}): boolean {
  const requestedKey = keyOf(requestedModel);
  const exactRequestedEntry = modelsConfig[requestedModel];
  if ((exactRequestedEntry?.policy.fallback ?? []).length > 0) return true;

  let hasResolvedRequestedEntry = exactRequestedEntry != null;
  for (const name of Object.keys(modelsConfig)) {
    const entry = modelsConfig[name];
    if (!entry) continue;
    if (!hasResolvedRequestedEntry && keyOf(name) === requestedKey) {
      hasResolvedRequestedEntry = true;
      if ((entry.policy.fallback ?? []).length > 0) return true;
    }
    if ((entry.policy.fallback ?? []).some((target) => keyOf(target) === requestedKey)) return true;
  }

  return false;
}

export function modelFallbackCandidates(
  requestedModel: string,
  knownModels: ReadonlySet<string>,
  modelsConfig: Record<string, ModelEntry> = {},
): string[] {
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const round of buildModelFallbackRounds(requestedModel, knownModels, modelsConfig)) {
    for (const model of round) {
      if (seen.has(model)) continue;
      seen.add(model);
      candidates.push(model);
    }
  }
  return candidates;
}

export function modelFailureDomainKey(node: RuntimeNode, logicalModel: string): string {
  const slotId = credentialSlotId(node);
  const physicalModel = resolvePhysicalModel(node, logicalModel);
  const cached = modelFailureDomainByNode.get(node);
  if (cached?.slotId === slotId && cached.physicalModel === physicalModel) return cached.key;

  const key = JSON.stringify([slotId, physicalModel]);
  modelFailureDomainByNode.set(node, { slotId, physicalModel, key });
  return key;
}

export function physicalRouteFailureDomainKey(node: RuntimeNode, logicalModel: string, surface: string): string {
  const physicalModel = resolvePhysicalModel(node, logicalModel);
  const cached = physicalRouteFailureDomainByNode.get(node);
  if (
    cached?.tier === node.tier &&
    cached.provider === node.provider &&
    cached.baseUrl === node.baseUrl &&
    cached.protocol === node.protocol &&
    cached.surface === surface &&
    cached.physicalModel === physicalModel
  ) {
    return cached.key;
  }

  const key = JSON.stringify(['physical-route', node.tier, node.provider, node.baseUrl, node.protocol, surface, physicalModel]);
  physicalRouteFailureDomainByNode.set(node, {
    tier: node.tier,
    provider: node.provider,
    baseUrl: node.baseUrl,
    protocol: node.protocol,
    surface,
    physicalModel,
    key,
  });
  return key;
}

function keyFailureDomainKey(node: RuntimeNode): string {
  const slotId = credentialSlotId(node);
  const cached = keyFailureDomainByNode.get(node);
  if (cached?.slotId === slotId) return cached.key;

  const key = JSON.stringify([slotId, '*failed-key*']);
  keyFailureDomainByNode.set(node, { slotId, key });
  return key;
}

export function failedDomainNodeIds(
  nodes: ReadonlyArray<RuntimeNode>,
  logicalModel: string,
  failedDomains: ReadonlySet<string>,
  surface?: string,
  attempted?: Set<string>,
  cache?: Map<string, { failedDomainCount: number; nodes: ReadonlyArray<RuntimeNode>; nodeIds: ReadonlySet<string> }>,
): ReadonlySet<string> {
  if (attempted) attempted.clear();
  if (failedDomains.size === 0) return attempted ?? EMPTY_FAILED_DOMAIN_NODE_IDS;
  // failedDomains only grows within a request, so its size identifies each cached state.
  const cacheKey = cache && !attempted ? JSON.stringify([logicalModel, surface ?? null]) : undefined;
  if (cache && cacheKey !== undefined) {
    const cached = cache.get(cacheKey);
    if (cached?.nodes === nodes && cached.failedDomainCount === failedDomains.size) return cached.nodeIds;
  }
  let result = attempted;
  for (const node of nodes) {
    if (
      failedDomains.has(keyFailureDomainKey(node)) ||
      failedDomains.has(modelFailureDomainKey(node, logicalModel)) ||
      (surface !== undefined && failedDomains.has(physicalRouteFailureDomainKey(node, logicalModel, surface)))
    ) {
      if (!result) result = new Set();
      result.add(node.id);
    }
  }
  const nodeIds = result ?? EMPTY_FAILED_DOMAIN_NODE_IDS;
  if (cache && cacheKey !== undefined) cache.set(cacheKey, { failedDomainCount: failedDomains.size, nodes, nodeIds });
  return nodeIds;
}

export function rememberFailedDomains(
  failedDomains: Set<string>,
  nodesById: ReadonlyMap<string, RuntimeNode>,
  attemptedNodeIds: ReadonlySet<string>,
  logicalModel: string,
  attempts: ReadonlyArray<Record<string, unknown>> = [],
): void {
  for (const nodeId of attemptedNodeIds) {
    const node = nodesById.get(nodeId);
    if (node) failedDomains.add(modelFailureDomainKey(node, logicalModel));
  }
  for (const attempt of attempts) {
    if (attempt.dispatched !== true || typeof attempt.node_id !== 'string') continue;
    const node = nodesById.get(attempt.node_id);
    if (!node) continue;
    if (classifyRequestFailureDomains(attempt).modelFallbackCredentialWide) {
      failedDomains.add(keyFailureDomainKey(node));
    }
    const rejectedRoute =
      (attempt.kind === 'model_missing' && attempt.status === 404) ||
      attempt.kind === 'endpoint_not_found' ||
      (attempt.kind === 'client' && attempt.status === 422);
    const attemptSurface = typeof attempt.surface === 'string' ? attempt.surface : '';
    const attemptedModel = typeof attempt.effective_model === 'string' ? attempt.effective_model : logicalModel;
    if (rejectedRoute && attemptSurface) {
      failedDomains.add(physicalRouteFailureDomainKey(node, attemptedModel, attemptSurface));
    }
  }
}
