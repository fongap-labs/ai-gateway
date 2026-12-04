import type { GatewayEnv } from '../types/runtime.ts';
import { readEnv } from './env.ts';
import { loadGatewayConfig } from './nodes.ts';
import { collectKnownModels } from './registry.ts';
import { DIAGNOSTICS_GROUPS_DEFAULT } from './runtime-vars.ts';

export const KEY_GROUPS: readonly string[] = Object.freeze(['AIR', 'PRO', 'MAX', 'ULTRA', 'AGENT']);

export function diagnosticsGroups(value: unknown): ReadonlySet<string> | null {
  const raw = String(value ?? '').trim() || DIAGNOSTICS_GROUPS_DEFAULT;
  if (raw === '*') return null;
  return new Set(
    raw
      .split(',')
      .map((group) => group.trim().toUpperCase())
      .filter(Boolean),
  );
}

function parseModelsField(
  raw: unknown,
  group: string,
  knownModelsLowercase: ReadonlySet<string> | null,
): { allowAll: boolean; allowlist: Set<string>; warnings: string[]; errors: string[] } {
  const out: { allowAll: boolean; allowlist: Set<string>; warnings: string[]; errors: string[] } = {
    allowAll: false,
    allowlist: new Set(),
    warnings: [],
    errors: [],
  };
  if (raw === undefined || raw === null) return out;
  if (typeof raw !== 'string') {
    out.errors.push(`AIG_ACCESS_MODELS_${group} must be a CSV string ("Model1,Model2" or "*")`);
    return out;
  }
  const trimmed = raw.trim();
  if (!trimmed) return out;
  if (trimmed === '*') {
    out.allowAll = true;
    return out;
  }
  for (const p of trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean))
    out.allowlist.add(p);
  if (knownModelsLowercase) {
    for (const m of out.allowlist) {
      if (!knownModelsLowercase.has(m.toLowerCase())) {
        out.warnings.push(
          `AIG_ACCESS_MODELS_${group} references model "${m}" which is not in the Known Model Catalog (node models or AIG_MODELS_CONFIG)`,
        );
      }
    }
  }
  return out;
}

export { collectKnownModels } from './registry.ts';

type AccessKeyEntry = { group: string; secret: string; allowAll: boolean; allowlist: Set<string> };
type AccessKeysAnalysis = {
  config: { keys: AccessKeyEntry[]; diagnostics: string[] };
  keys: AccessKeyEntry[];
  diagnostics: string[];
};

let cachedEnv: GatewayEnv | null | undefined;
let cachedConfig: AccessKeysAnalysis | null | undefined;

export function loadAccessKeysConfig(env: GatewayEnv): { keys: AccessKeyEntry[]; diagnostics: string[] } {
  return analyzeAccessKeys(env).config;
}

export function getAccessKeysDiagnostics(env: GatewayEnv): string[] {
  return analyzeAccessKeys(env).diagnostics;
}

function analyzeAccessKeys(env: GatewayEnv): AccessKeysAnalysis {
  if (cachedEnv === env && cachedConfig) return cachedConfig;
  cachedEnv = env;
  const diagnostics: string[] = [];
  const keys: AccessKeyEntry[] = [];
  let knownModels: ReadonlySet<string>;
  try {
    const gatewayConfig = loadGatewayConfig(env);
    knownModels = gatewayConfig.knownModels ?? collectKnownModels(gatewayConfig.nodes, env);
  } catch {
    knownModels = collectKnownModels([], env);
  }
  const knownModelsLowercase = new Set([...knownModels].map((model) => model.toLowerCase()));

  for (const group of KEY_GROUPS) {
    const secret = readEnv(env, `AIG_ACCESS_KEY_${group}`);
    if (!secret) continue;
    const parsed = parseModelsField(env ? env[`AIG_ACCESS_MODELS_${group}`] : undefined, group, knownModelsLowercase);
    diagnostics.push(...parsed.warnings, ...parsed.errors);
    keys.push({ group, secret: String(secret), allowAll: parsed.allowAll, allowlist: parsed.allowlist });
  }

  cachedConfig = { config: { keys, diagnostics }, keys, diagnostics };
  return cachedConfig;
}

export function keyAllowsModel(
  keyEntry: { allowAll: boolean; allowlist: Set<string> } | null | undefined,
  model: string,
  configuredModels: ReadonlySet<string> | null | undefined,
): boolean {
  if (!keyEntry) return false;
  if (keyEntry.allowAll) {
    if (!configuredModels) return true;
    return configuredModels.has(model);
  }
  return keyEntry.allowlist.has(model);
}

export function filterVisibleModels(
  keyEntry: { allowAll?: boolean; allowlist?: ReadonlySet<string> } | null | undefined,
  configuredModels: ReadonlySet<string> | null | undefined,
): string[] {
  if (!configuredModels) return [];
  if (keyEntry?.allowAll) return [...configuredModels].sort();
  if (!keyEntry?.allowlist) return [];
  const allowed = new Set([...keyEntry.allowlist].map((m) => m.toLowerCase()));
  return [...configuredModels].filter((m) => allowed.has(m.toLowerCase())).sort();
}

export function __resetAccessKeysCacheForTests(): void {
  cachedEnv = null;
  cachedConfig = null;
}
