import { DEFAULT_SESSION_HEADER_ALIASES } from '../../../packages/config-core/runtime-vars.ts';
import type { ExecutionContextLike, GatewayEnv } from '../../../packages/contracts/runtime.ts';
import { getLimits } from '../../../src/config/timeouts.ts';
import type { RuntimeNode } from '../../../src/types/node.ts';
import type { RoutableRequest } from '../../../src/types/scheduler.ts';
import { hasAtLeastTwoSupportedNodes } from './scheduler.ts';

const AIG_AFFINITY_KV_FACTOR = 0.85;
const KV_BINDING = 'TIER1_AFFINITY';
const KEY_PREFIX = 'affinity:v1:';
const TTL_SECONDS = 30 * 60;
const CACHE_TTL_MS = 5_000;
const CACHE_RETENTION_MS = TTL_SECONDS * 1000;
const BREAKER_TRIP_TIMEOUTS = 5;
const BREAKER_OPEN_MS = 30_000;
const TIMED_OUT = Symbol('timed out');
const ESCAPE_CHECK_REQUESTS = 10;
const ESCAPE_CHECK_MS = 5 * 60_000;
const ESCAPE_THRESHOLD = 1.2;

const CACHE_MAX_ENTRIES = 500;
const ESCAPE_MAX_ENTRIES = 500;

type AffinityKV = {
  get(key: string, options?: unknown): Promise<string | null | undefined>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
};

class BoundedTtlMap<V> {
  private _map: Map<string, { value: V; expiresAt: number }>;
  private _max: number;
  private _ttlMs: number;

  constructor(maxEntries: number, ttlMs: number) {
    this._map = new Map();
    this._max = maxEntries;
    this._ttlMs = ttlMs;
  }

  get(key: string): V | undefined {
    const entry = this._map.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this._map.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: V, ttlMs?: number): void {
    const expiresAt = Date.now() + (ttlMs ?? this._ttlMs);
    if (this._map.has(key)) {
      this._map.set(key, { value, expiresAt });
      return;
    }
    if (this._map.size >= this._max) this._evict();
    this._map.set(key, { value, expiresAt });
  }

  delete(key: string): void {
    this._map.delete(key);
  }

  clear(): void {
    this._map.clear();
  }

  get size(): number {
    return this._map.size;
  }

  private _evict(): void {
    const now = Date.now();
    for (const [k, e] of this._map) {
      if (e.expiresAt <= now) this._map.delete(k);
    }
    if (this._map.size >= this._max) {
      const toRemove = Math.max(1, Math.ceil(this._max * 0.1));
      let removed = 0;
      for (const k of this._map.keys()) {
        this._map.delete(k);
        if (++removed >= toRemove) break;
      }
    }
  }
}

type CachedBinding = { accountId: string | null; freshUntil: number };
const cache = new BoundedTtlMap<CachedBinding>(CACHE_MAX_ENTRIES, CACHE_TTL_MS);
const inflightReads = new Map<string, Promise<string | null | undefined>>();
let breakerOpenUntilMs = 0;
let consecutiveReadTimeouts = 0;
const escapeCounters = new BoundedTtlMap<{ requests: number; lastCheck: number }>(ESCAPE_MAX_ENTRIES, ESCAPE_CHECK_MS);

const stats = {
  reads: 0,
  hits: 0,
  misses: 0,
  writes: 0,
  writeFailures: 0,
  selections: 0,
  selectionHits: 0,
  escapes: 0,
  timeouts: 0,
  readFailures: 0,
  staleServes: 0,
  breakerSkips: 0,
  breakerTrips: 0,
};

function kvOf(env: GatewayEnv): AffinityKV | null {
  const kv = env?.[KV_BINDING] as Partial<AffinityKV> | null | undefined;
  return kv && typeof kv.get === 'function' && typeof kv.put === 'function' ? (kv as AffinityKV) : null;
}

async function affinityKey(sessionId: string): Promise<string> {
  const bytes = new TextEncoder().encode(sessionId);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hash = [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return KEY_PREFIX + hash;
}

function sessionHash(sessionId: string): string {
  const str = String(sessionId);
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `h${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

const PRIMARY_SESSION_HEADER = 'x-session-id';
const SESSION_ALIAS_PATTERN = /^x-(?:[a-z0-9][a-z0-9-]*-)?(?:session|conversation)-id$/;

export function resolveTier1SessionId(request: Request, env: GatewayEnv = {}): string | null {
  const configuredAliases = env.AIG_SESSION_HEADER_ALIASES;
  const aliases = typeof configuredAliases === 'string' ? configuredAliases : DEFAULT_SESSION_HEADER_ALIASES;
  const enabledAliases = aliases.trim().toLowerCase() === 'disable' ? '' : aliases;
  const headers = [PRIMARY_SESSION_HEADER];
  if (enabledAliases.length <= 512) {
    for (const entry of enabledAliases.split(',')) {
      const name = entry.trim().toLowerCase();
      if (!SESSION_ALIAS_PATTERN.test(name) || headers.includes(name)) continue;
      headers.push(name);
      if (headers.length >= 9) break;
    }
  }
  for (const name of headers) {
    const raw = request.headers.get(name);
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (id.length >= 8 && id.length <= 128) return id;
  }
  return null;
}

export function resolveTier1AffinitySessionId(
  request: Request,
  env: GatewayEnv,
  tier1Nodes: ReadonlyArray<RuntimeNode>,
  req: RoutableRequest,
  isAffinityEnabled: boolean,
): string | null {
  if (!isAffinityEnabled) return null;
  const sessionId = resolveTier1SessionId(request, env);
  if (!sessionId || !hasAtLeastTwoSupportedNodes(tier1Nodes, req)) return null;
  return sessionId;
}

function cacheBinding(key: string, accountId: string | null, now: number = Date.now()): void {
  cache.set(key, { accountId, freshUntil: now + CACHE_TTL_MS }, accountId ? CACHE_RETENTION_MS : CACHE_TTL_MS);
}

function lookupBinding(kv: AffinityKV, key: string): Promise<string | null | undefined> {
  const pending = inflightReads.get(key);
  if (pending) return pending;
  stats.reads++;
  const lookup = (async () => {
    let value: string | null | undefined;
    try {
      value = await kv.get(key);
    } catch {
      stats.readFailures++;
      return undefined;
    }
    const accountId = typeof value === 'string' && value.length > 0 && value.length <= 64 ? value : null;
    if (accountId) stats.hits++;
    else stats.misses++;
    cacheBinding(key, accountId);
    return accountId;
  })().finally(() => {
    inflightReads.delete(key);
  });
  inflightReads.set(key, lookup);
  return lookup;
}

export async function readTier1Affinity(env: GatewayEnv, sessionId: string, ctx?: ExecutionContextLike): Promise<string | null | undefined> {
  if (!sessionId) return null;
  const limits = getLimits(env);
  if (!limits.tier1AffinityWrite) return undefined;
  const kv = kvOf(env);
  if (!kv) return null;
  const key = await affinityKey(sessionId);
  const cached = cache.get(key);
  if (cached !== undefined) {
    if (cached.freshUntil <= Date.now() && !inflightReads.has(key)) {
      stats.staleServes++;
      cached.freshUntil = Date.now() + CACHE_TTL_MS;
      const refresh = lookupBinding(kv, key).catch(() => undefined);
      try {
        ctx?.waitUntil?.(refresh);
      } catch {}
    }
    return cached.accountId;
  }
  if (limits.hotPathGuards && Date.now() < breakerOpenUntilMs) {
    stats.breakerSkips++;
    return undefined;
  }
  const lookup = lookupBinding(kv, key);
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timerId = setTimeout(() => resolve(TIMED_OUT), limits.affinityReadTimeoutMs);
  });
  try {
    const accountId = await Promise.race([lookup, timeout]);
    if (accountId !== TIMED_OUT) {
      if (limits.hotPathGuards) consecutiveReadTimeouts = 0;
      return accountId;
    }
    stats.timeouts++;
    if (limits.hotPathGuards) {
      consecutiveReadTimeouts++;
      if (consecutiveReadTimeouts >= BREAKER_TRIP_TIMEOUTS) {
        consecutiveReadTimeouts = 0;
        breakerOpenUntilMs = Date.now() + BREAKER_OPEN_MS;
        stats.breakerTrips++;
      }
    }
    return undefined;
  } finally {
    clearTimeout(timerId);
  }
}

export function writeTier1Affinity(env: GatewayEnv, ctx: ExecutionContextLike, sessionId: string, accountId: string): boolean {
  if (!getLimits(env).tier1AffinityWrite) return false;
  const kv = kvOf(env);
  if (!sessionId || !accountId || !kv) return false;
  const operation = (async () => {
    const key = await affinityKey(sessionId);
    await kv.put(key, accountId, { expirationTtl: TTL_SECONDS });
    cacheBinding(key, accountId);
    stats.writes++;
  })().catch(() => {
    stats.writeFailures++;
  });
  if (ctx && typeof ctx.waitUntil === 'function') {
    try {
      ctx.waitUntil(operation);
    } catch {
      operation.catch(() => {});
    }
  }
  return true;
}

export function shouldEvaluateAffinity(sessionId: string | null, now: number = Date.now()): boolean {
  if (!sessionId) return false;
  const hashedKey = sessionHash(sessionId);
  const counter = escapeCounters.get(hashedKey);
  if (!counter) {
    escapeCounters.set(hashedKey, { requests: 1, lastCheck: now }, ESCAPE_CHECK_MS);
    return false;
  }
  counter.requests++;
  if (counter.requests >= ESCAPE_CHECK_REQUESTS || now - counter.lastCheck >= ESCAPE_CHECK_MS) {
    counter.requests = 0;
    counter.lastCheck = now;
    return true;
  }
  return false;
}

export function affinityShouldEscape(affinityScore: number, winnerScore: number): boolean {
  return Number.isFinite(affinityScore) && Number.isFinite(winnerScore) && affinityScore > winnerScore * ESCAPE_THRESHOLD;
}

export function tier1AffinityFactor(accountId: string, affinityAccountId: string | null): number {
  return affinityAccountId && accountId === affinityAccountId ? AIG_AFFINITY_KV_FACTOR : 1;
}

export function recordTier1AffinityDecision({ affinityHit = false, escaped = false }: { affinityHit?: boolean; escaped?: boolean } = {}): void {
  stats.selections++;
  if (affinityHit) stats.selectionHits++;
  if (escaped) stats.escapes++;
}

export function snapshotTier1Affinity(env: GatewayEnv) {
  return {
    storage: 'kv',
    binding: KV_BINDING,
    available: Boolean(kvOf(env)),
    key_format: 'sha256',
    ttl_seconds: TTL_SECONDS,
    cache_size: cache.size,
    escape_counters_size: escapeCounters.size,
    cache_max_entries: CACHE_MAX_ENTRIES,
    escape_max_entries: ESCAPE_MAX_ENTRIES,
    ...stats,
  };
}

export function __resetTier1AffinityForTests(): void {
  cache.clear();
  inflightReads.clear();
  escapeCounters.clear();
  breakerOpenUntilMs = 0;
  consecutiveReadTimeouts = 0;
  Object.assign(stats, {
    reads: 0,
    hits: 0,
    misses: 0,
    writes: 0,
    writeFailures: 0,
    selections: 0,
    selectionHits: 0,
    escapes: 0,
    timeouts: 0,
    readFailures: 0,
    staleServes: 0,
    breakerSkips: 0,
    breakerTrips: 0,
  });
}
