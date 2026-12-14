// Typed TypeScript binding for the Rust WASM gateway core.
//
// The default production Worker executes the performance-sensitive hot paths here:
// route planning, failure classification, retry budgeting and protocol conversion.
// Platform concerns (fetch, streams, Service Bindings, D1/KV) stay in TypeScript.
//
// The C ABI is synchronous and pointer based. All string/pointer conversions are
// confined to this module so callers only see JSON strings and numbers.

export type GatewayWasmExports = {
  memory: WebAssembly.Memory;
  gateway_init: (ptr: number, len: number) => number;
  gateway_route: (ptr: number, len: number) => number;
  gateway_route_len: (ptr: number, len: number) => number;
  gateway_classify: (status: number, retryAfterMs: number) => number;
  gateway_retry_limit: (active: number, retrying: number, independentKey: number, domains: number) => number;
  gateway_max_body_bytes: () => number;
  gateway_output_len: () => number;
  gateway_convert_openai_anthropic: (ptr: number, len: number) => number;
  gateway_convert_chat_responses: (ptr: number, len: number) => number;
  gateway_convert_anthropic_chat: (ptr: number, len: number) => number;
  allocate: (size: number) => number;
  deallocate: (ptr: number, size: number) => void;
};

export type CoreEnv = Record<string, unknown> & {
  TOKEN_STATS_DB?: { prepare?: unknown };
};

type CoreConfig = {
  nodes: Array<Record<string, unknown>>;
  credentials: Record<string, string>;
  policies: Record<string, unknown>;
  models: Record<string, unknown>;
  provider_profiles: Record<string, unknown>;
  d1_available: boolean;
  access_keys: Array<Record<string, unknown>>;
  limits: Record<string, number>;
  build_sha: string;
  count_mode: string;
};

const NODE_PATTERN = /^AIG_TIER([12])_NODES_(0[1-9]|10)$/;
const CREDENTIAL_PATTERN = /^AIG_TIER([12])_CREDENTIALS_(0[1-9]|10)$/;
const ACCESS_GROUPS = ['AIR', 'PRO', 'MAX', 'ULTRA', 'AGENT'] as const;

let exports: GatewayWasmExports | null = null;
let isConfigInstalled = false;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function readConfig(env: CoreEnv): CoreConfig {
  const nodes: Array<Record<string, unknown>> = [];
  const credentials: Record<string, string> = {};
  let policies: Record<string, unknown> = {};
  let models: Record<string, unknown> = {};
  let providerProfiles: Record<string, unknown> = {};
  const accessSecrets: Record<string, string> = {};
  const accessModels: Record<string, string> = {};

  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    const node = NODE_PATTERN.exec(key);
    if (node) {
      try {
        const parsed: unknown = JSON.parse(value);
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (entry && typeof entry === 'object') nodes.push({ ...(entry as Record<string, unknown>), tier: `tier-${node[1]}` });
          }
        }
      } catch {
        // Invalid shards are ignored; routing fails closed without usable nodes.
      }
      continue;
    }
    if (CREDENTIAL_PATTERN.test(key)) {
      try {
        const parsed: unknown = JSON.parse(value);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          Object.assign(credentials, parsed as Record<string, string>);
        }
      } catch {
        // Invalid credential shards are ignored.
      }
      continue;
    }
    if (key === 'AIG_POLICIES_CONFIG' || key === 'AIG_MODELS_CONFIG' || key === 'AIG_PROVIDER_PROFILES_CONFIG') {
      try {
        const parsed: unknown = JSON.parse(value);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const target = key === 'AIG_POLICIES_CONFIG' ? policies : key === 'AIG_MODELS_CONFIG' ? models : providerProfiles;
          Object.assign(target, parsed as Record<string, unknown>);
        }
      } catch {
        // Invalid config shards are ignored.
      }
      continue;
    }
    for (const group of ACCESS_GROUPS) {
      if (key === `AIG_ACCESS_KEY_${group}`) accessSecrets[group] = value;
      else if (key === `AIG_ACCESS_MODELS_${group}`) accessModels[group] = value;
    }
  }

  const accessKeys: Array<Record<string, unknown>> = [];
  for (const group of ACCESS_GROUPS) {
    const secret = accessSecrets[group];
    if (!secret) continue;
    const raw = (accessModels[group] || '').trim();
    accessKeys.push({
      group,
      secret,
      allow_all: raw === '*',
      allowlist: raw && raw !== '*' ? raw.split(',').map((part) => part.trim()).filter(Boolean) : [],
    });
  }

  const db = env.TOKEN_STATS_DB;
  return {
    nodes,
    credentials,
    policies,
    models,
    provider_profiles: providerProfiles,
    d1_available: Boolean(db && typeof (db as { prepare?: unknown }).prepare === 'function'),
    access_keys: accessKeys,
    limits: {
      headers_timeout_ms: clampInt(env.AIG_UPSTREAM_HEADER_TIMEOUT_MS, 15_000, 5_000, 600_000),
      first_event_timeout_ms: clampInt(env.AIG_FIRST_EVENT_TIMEOUT_MS, 30_000, 5_000, 600_000),
      failover_budget_ms: clampInt(env.AIG_FAILOVER_BUDGET_MS, 60_000, 1_000, 900_000),
      max_body_bytes: clampInt(env.AIG_REQUEST_BODY_MAX_BYTES, 20 * 1024 * 1024, 1_024, 32 * 1024 * 1024),
      rate_limit_cooldown_ms: clampInt(env.AIG_RATE_LIMIT_COOLDOWN_MS, 30_000, 1_000, 600_000),
      auth_fail_cooldown_ms: clampInt(env.AIG_AUTH_FAILURE_COOLDOWN_MS, 3_600_000, 60_000, 604_800_000),
      max_attempts: clampInt(env.AIG_NONSTREAM_MAX_ATTEMPTS, 3, 1, 8),
    },
    build_sha: typeof env.AIG_BUILD_SHA === 'string' ? env.AIG_BUILD_SHA : '',
    count_mode: typeof env.AIG_ANTHROPIC_COUNT_MODE === 'string' ? env.AIG_ANTHROPIC_COUNT_MODE : 'approximate',
  };
}

function requireExports(): GatewayWasmExports {
  if (!exports) throw new Error('Rust WASM core is not initialized.');
  return exports;
}

function writeString(value: string): { ptr: number; len: number } {
  const api = requireExports();
  const bytes = encoder.encode(value);
  const ptr = api.allocate(bytes.length);
  if (!ptr) throw new Error('Rust WASM allocation failed.');
  new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes);
  return { ptr, len: bytes.length };
}

function freeString(ptr: number, len: number): void {
  if (ptr && len) requireExports().deallocate(ptr, len);
}

function readOutput(ptr: number): string {
  if (!ptr) return '';
  const api = requireExports();
  const len = api.gateway_output_len();
  const bytes = new Uint8Array(api.memory.buffer, ptr, len).slice();
  api.deallocate(ptr, len);
  return decoder.decode(bytes);
}

/** Instantiate the Rust core once per Worker isolate and install its config. */
export async function initCore(wasmModule: WebAssembly.Module, env: CoreEnv): Promise<void> {
  if (exports) {
    if (!isConfigInstalled) installConfig(env);
    return;
  }
  const instance = await WebAssembly.instantiate(wasmModule, {
    env: {
      memory: new WebAssembly.Memory({ initial: 256, maximum: 512 }),
      gateway_now_ms: () => BigInt(Date.now()),
      __wbindgen_exn_store: () => {},
      _abort: () => {},
    },
  });
  const api = instance.exports as unknown as GatewayWasmExports;
  if (typeof api.gateway_route !== 'function' || typeof api.gateway_classify !== 'function') {
    throw new Error('Rust WASM core is missing required exports.');
  }
  // The C ABI imports memory; keep the instance's exported memory authoritative.
  const exportedMemory = (instance.exports as unknown as { memory?: WebAssembly.Memory }).memory;
  if (exportedMemory) api.memory = exportedMemory;
  exports = api;
  installConfig(env);
}

function installConfig(env: CoreEnv): void {
  if (isConfigInstalled) return;
  const api = requireExports();
  const { ptr, len } = writeString(JSON.stringify(readConfig(env)));
  try {
    api.gateway_init(ptr, len);
  } finally {
    freeString(ptr, len);
  }
  isConfigInstalled = true;
}

export function coreReady(): boolean {
  return exports !== null && isConfigInstalled;
}

export type RustClassification = {
  kind: string;
  action: string;
  cooldown_ms?: number;
  counted?: boolean;
  provider_wide?: boolean;
};

/** Rust-owned upstream failure classification. Returns null before initialization. */
export function rustClassify(status: number, retryAfterMs: number): RustClassification | null {
  if (!coreReady()) return null;
  try {
    const parsed: unknown = JSON.parse(readOutput(requireExports().gateway_classify(status, retryAfterMs)));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as RustClassification;
  } catch {
    return null;
  }
}

/** Rust-owned retry budget calculation. Returns null before initialization. */
export function rustRetryLimit(active: number, retrying: number, isIndependentKey: boolean, domains: number): number | null {
  if (!coreReady()) return null;
  return requireExports().gateway_retry_limit(active, retrying, isIndependentKey ? 1 : 0, domains);
}

export type RustRoutePlan = Record<string, unknown>;

/** Rust-owned route planning. Returns null for direct responses or invalid input. */
export function rustPlan(method: string, pathname: string, headers: Record<string, string>, body: string | null): RustRoutePlan | null {
  if (!coreReady()) return null;
  const api = requireExports();
  const request = JSON.stringify({ method, pathname, headers, body });
  const { ptr, len } = writeString(request);
  try {
    const planLen = api.gateway_route_len(ptr, len);
    if (!planLen) return null;
    const planPtr = api.gateway_route(ptr, len);
    if (!planPtr) return null;
    const raw = new Uint8Array(api.memory.buffer, planPtr, planLen).slice();
    api.deallocate(planPtr, planLen);
    const parsed: unknown = JSON.parse(decoder.decode(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as RustRoutePlan) : null;
  } catch {
    return null;
  } finally {
    freeString(ptr, len);
  }
}

/** Rust-owned response conversion. Returns null before initialization or on conversion failure. */
export function rustConvert(kind: 'openai-anthropic' | 'chat-responses' | 'anthropic-chat', input: unknown): string | null {
  if (!coreReady()) return null;
  const api = requireExports();
  const fn =
    kind === 'openai-anthropic'
      ? api.gateway_convert_openai_anthropic
      : kind === 'chat-responses'
        ? api.gateway_convert_chat_responses
        : api.gateway_convert_anthropic_chat;
  const { ptr, len } = writeString(JSON.stringify(input));
  try {
    const out = fn(ptr, len);
    return out ? readOutput(out) : null;
  } catch {
    return null;
  } finally {
    freeString(ptr, len);
  }
}
