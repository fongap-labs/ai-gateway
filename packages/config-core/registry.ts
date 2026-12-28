import type { ModelCatalogFacts, ModelRuntimePolicy } from './models.ts';
import { loadModelsConfig } from './models.ts';

export type { ModelCatalogFacts, ModelRuntimePolicy } from './models.ts';

const DEFAULT_CAPABILITIES = Object.freeze({ tools: false, reasoning: false, vision: false, stream: true, ocr: false });
const DEFAULT_REASONING_EFFORTS: readonly string[] = Object.freeze([]);
const DEFAULT_POLICY = 'default';
const DEFAULT_VISIBILITY = 'public';
const DEFAULT_DISPLAY_ORDER = 100;
const DEFAULT_GROUP = 'general';
const DEFAULT_UI_VISIBLE = true;

export type ResolvedModelCatalog = {
  capabilities: Record<string, boolean>;
  reasoning_efforts: string[];
  modalities?: { input: string[]; output: string[] };
};

export type ResolvedModelPolicy = {
  policy: string;
  perception_model?: string;
  generation_model?: string;
  visibility: string;
  display_order: number;
  group: string;
  ui_visible: boolean;
};

export type RegistryEntry = {
  catalog: ResolvedModelCatalog;
  policy: ResolvedModelPolicy;
};

let cachedEnv: Record<string, unknown> | undefined;
let cachedRegistry: Record<string, RegistryEntry> | undefined;

function resolveCatalog(facts: ModelCatalogFacts): ResolvedModelCatalog {
  return {
    capabilities: { ...DEFAULT_CAPABILITIES, ...(facts.capabilities || {}) },
    reasoning_efforts:
      Array.isArray(facts.reasoning_efforts) && facts.reasoning_efforts.length ? facts.reasoning_efforts : [...DEFAULT_REASONING_EFFORTS],
    ...(facts.modalities ? { modalities: facts.modalities } : {}),
  };
}

function resolvePolicy(entryPolicy: ModelRuntimePolicy): ResolvedModelPolicy {
  return {
    policy: entryPolicy.policy || DEFAULT_POLICY,
    ...(entryPolicy.perception_model ? { perception_model: entryPolicy.perception_model } : {}),
    ...(entryPolicy.generation_model ? { generation_model: entryPolicy.generation_model } : {}),
    visibility: entryPolicy.visibility || DEFAULT_VISIBILITY,
    display_order: entryPolicy.display_order !== undefined ? entryPolicy.display_order : DEFAULT_DISPLAY_ORDER,
    group: entryPolicy.group !== undefined ? entryPolicy.group : DEFAULT_GROUP,
    ui_visible: entryPolicy.ui_visible !== undefined ? entryPolicy.ui_visible : DEFAULT_UI_VISIBLE,
  };
}

export function loadModelRegistry(env: Record<string, unknown>): Record<string, RegistryEntry> {
  if (cachedEnv === env && cachedRegistry) return cachedRegistry;
  cachedEnv = env;
  const models = loadModelsConfig(env);
  const registry: Record<string, RegistryEntry> = {};
  for (const [name, cfg] of Object.entries(models)) {
    registry[name] = {
      catalog: resolveCatalog(cfg.catalog),
      policy: resolvePolicy(cfg.policy),
    };
  }
  cachedRegistry = registry;
  return registry;
}

export function modelRegistryEntry(env: Record<string, unknown>, model: string): RegistryEntry {
  const registry = loadModelRegistry(env);
  return (
    registry[model] || {
      catalog: {
        capabilities: { ...DEFAULT_CAPABILITIES },
        reasoning_efforts: [...DEFAULT_REASONING_EFFORTS],
      },
      policy: {
        policy: DEFAULT_POLICY,
        visibility: DEFAULT_VISIBILITY,
        display_order: DEFAULT_DISPLAY_ORDER,
        group: DEFAULT_GROUP,
        ui_visible: DEFAULT_UI_VISIBLE,
      },
    }
  );
}

export function isWildcardNode(node: { models: Record<string, string> }): boolean {
  return Object.keys(node.models).length === 0;
}

export function resolvePhysicalModel(
  node: { models: Record<string, string> },
  logicalModel: string,
  _knownModels?: ReadonlySet<string> | null,
): string | null {
  if (!Object.hasOwn(node.models, logicalModel)) return null;
  const physical = node.models[logicalModel];
  if (typeof physical !== 'string' || !physical.trim()) return null;
  return physical.trim();
}

export function servesModel(node: { models: Record<string, string> }, model: string, knownModels?: ReadonlySet<string> | null): boolean {
  if (isWildcardNode(node)) return !!knownModels?.has(model);
  return Object.hasOwn(node.models, model);
}

export function canonicalLogicalNames(names: Iterable<string>, configured: Iterable<string> = []): Map<string, string> {
  const canonical = new Map<string, string>();
  for (const name of configured) {
    const key = name.trim().toLowerCase();
    if (!canonical.has(key)) canonical.set(key, name.trim());
  }
  for (const name of names) {
    const key = name.trim().toLowerCase();
    if (!canonical.has(key)) canonical.set(key, name.trim());
  }
  return canonical;
}

export function collectKnownModels(
  nodes?: ReadonlyArray<{ models?: Record<string, string> } | null | undefined>,
  env?: Record<string, unknown>,
): Set<string> {
  const names: string[] = [];
  for (const n of nodes || []) {
    for (const name of Object.keys(n?.models || {})) names.push(name);
  }
  let configured: string[] = [];
  if (env) {
    try {
      configured = Object.keys(loadModelsConfig(env));
    } catch {}
  }
  const canonical = canonicalLogicalNames(names, configured);
  const known = new Set<string>();
  for (const name of names) known.add(canonical.get(name.trim().toLowerCase()) ?? name.trim());
  for (const name of configured) known.add(canonical.get(name.trim().toLowerCase()) ?? name.trim());
  return known;
}
