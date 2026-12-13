// Opt-in edge cache for the Rust candidate Worker.
// Keys mirror the TypeScript v3 canonical request format: route, logical model,
// group, caller scope, stream mode and the normalized body.

const ELIGIBLE_ROUTES = new Set(["openai_chat", "openai_responses", "anthropic_messages"]);
const MAX_CACHED_BYTES = 256 * 1024;
const MAX_CACHEABLE_REQUEST_CHARS = 256 * 1024;
const DEFAULT_TTL_SEC = 14_400;
const MAX_TTL_SEC = 7 * 86_400;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const cacheScopeKeys = new WeakMap();

function defaultCache() {
  return typeof caches === "undefined" ? null : (caches.default ?? null);
}

function readClampedInt(env, name, fallback, min, max) {
  const raw = env?.[name];
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function routeForPlan(plan) {
  if (!plan || typeof plan !== "object") return null;
  if (plan.surface === "chat_completions") return "openai_chat";
  if (plan.surface === "responses") return "openai_responses";
  if (plan.surface === "messages") return "anthropic_messages";
  return null;
}

export function edgeCacheEligible(request) {
  const header = request.headers.get("x-gateway-cache");
  return String(header || "").trim().toLowerCase() === "true";
}

function presentedCredentials(request) {
  const values = [];
  const authorization = String(request.headers.get("authorization") || "");
  const match = /^\s*Bearer\s+(.+?)\s*$/i.exec(authorization);
  if (match) values.push(match[1]);
  const apiKey = String(request.headers.get("x-api-key") || "").trim();
  if (apiKey) values.push(apiKey);
  return values;
}

function cacheScopeKey(env, hmacKey) {
  const cached = cacheScopeKeys.get(env);
  if (cached) return cached;
  const key = crypto.subtle.importKey(
    "raw",
    encoder.encode(`aig-edge-cache-v1:${hmacKey}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  cacheScopeKeys.set(env, key);
  key.catch(() => {
    if (cacheScopeKeys.get(env) === key) cacheScopeKeys.delete(env);
  });
  return key;
}

async function callerCacheScope(request, env) {
  const hmacKey = env?.AIG_EDGE_CACHE_HMAC_KEY;
  if (typeof hmacKey !== "string" || hmacKey.length < 32) return null;
  const credentials = presentedCredentials(request).sort();
  if (credentials.length === 0) return "";
  const key = await cacheScopeKey(env, hmacKey);
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(credentials.join("\0"))),
  );
  return Array.from(mac.slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const record = value;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, sortKeys(record[key])]),
    );
  }
  return value;
}

async function buildEdgeCacheKeyRequest(route, requestedModel, bodyJson, options) {
  const { stream, stream_options, ...restBody } = bodyJson;
  const isStreamRequested = options.stream ?? stream === true;
  const canonical = JSON.stringify(
    sortKeys({
      v: 3,
      route,
      model: requestedModel,
      group: options.group ?? "",
      scope: options.scope ?? "",
      stream: isStreamRequested,
      stream_options: isStreamRequested ? (stream_options ?? null) : null,
      body: restBody,
    }),
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(canonical)));
  const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return new Request(
    `https://${options.host}/__gateway_cache/v3/${encodeURIComponent(route)}/${hash}`,
    { method: "GET" },
  );
}

export async function resolveEdgeCachePlan(request, env, plan, bodyJson, bodyChars) {
  if (!edgeCacheEligible(request)) return null;
  const route = routeForPlan(plan);
  if (!route || !ELIGIBLE_ROUTES.has(route)) return null;
  if (typeof bodyChars === "number" && bodyChars > MAX_CACHEABLE_REQUEST_CHARS) return null;
  if (!bodyJson || typeof bodyJson !== "object" || Array.isArray(bodyJson)) return null;
  const ttlSec = readClampedInt(env, "AIG_EDGE_CACHE_TTL_SEC", DEFAULT_TTL_SEC, 0, MAX_TTL_SEC);
  if (ttlSec <= 0) return null;
  const scope = await callerCacheScope(request, env);
  if (scope === null) return null;
  const host = new URL(request.url).host;
  const keyRequest = await buildEdgeCacheKeyRequest(route, plan.model, bodyJson, {
    stream: bodyJson.stream === true,
    scope,
    host,
  });
  return { keyRequest, ttlSec, route, stream: bodyJson.stream === true };
}

export async function matchEdgeCache(plan) {
  const cache = defaultCache();
  if (!cache) return null;
  let cached;
  try {
    cached = await cache.match(plan.keyRequest);
  } catch {
    return null;
  }
  if (!cached) return null;
  const headers = new Headers(cached.headers);
  headers.set("x-gateway-cache-status", "HIT");
  headers.set("cache-control", "private, no-store");
  return new Response(cached.body, { status: 200, headers });
}

function jsonResponseIsCacheSafe(bytes) {
  try {
    const root = JSON.parse(decoder.decode(bytes));
    if (!root || typeof root !== "object" || root.error != null) return false;
    const visit = (value, key = "") => {
      if (/^(?:tool_calls|function_call|tool_use|computer_call)$/i.test(key)) return true;
      if (!value || typeof value !== "object") return false;
      if (Array.isArray(value)) return value.some((item) => visit(item));
      for (const [childKey, childValue] of Object.entries(value)) {
        if (
          /^(?:finish_reason|stop_reason)$/i.test(childKey) &&
          /^(?:tool_calls|function_call|tool_use|max_tokens|length|content_filter)$/i.test(
            String(childValue),
          )
        ) {
          return true;
        }
        if (/^status$/i.test(childKey) && /^(?:failed|incomplete)$/i.test(String(childValue))) {
          return true;
        }
        if (
          /^type$/i.test(childKey) &&
          /^(?:function_call|tool_use|computer_call)$/i.test(String(childValue))
        ) {
          return true;
        }
        if (visit(childValue, childKey)) return true;
      }
      return false;
    };
    return !visit(root);
  } catch {
    return false;
  }
}

function sseResponseIsCacheSafe(bytes) {
  const text = decoder.decode(bytes);
  let terminal = false;
  let unsafeTool = false;
  let sawData = false;
  const parts = text.split(/\r?\n\r?\n/);
  for (const event of parts) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n")
      .trim();
    if (!data) continue;
    sawData = true;
    if (data === "[DONE]") {
      terminal = true;
      continue;
    }
    let json;
    try {
      json = JSON.parse(data);
    } catch {
      return false;
    }
    if (!json || typeof json !== "object" || Array.isArray(json)) return false;
    if (json.error) return false;
    if (json.type === "message_stop" || json.type === "response.completed") terminal = true;
    if (
      json.type === "content_block_start" &&
      json.content_block &&
      json.content_block.type === "tool_use"
    ) {
      unsafeTool = true;
    }
    if (
      json.type === "content_block_delta" &&
      json.delta &&
      json.delta.type === "input_json_delta"
    ) {
      unsafeTool = true;
    }
    if (
      json.type === "response.output_item.added" &&
      json.item &&
      json.item.type === "function_call"
    ) {
      unsafeTool = true;
    }
    const choice = Array.isArray(json.choices) ? json.choices[0] : null;
    if (choice && Array.isArray(choice.delta?.tool_calls)) unsafeTool = true;
    if (choice && typeof choice.finish_reason === "string" && choice.finish_reason) {
      terminal = true;
    }
  }
  return sawData && terminal && !unsafeTool;
}

async function readCachedBytes(response) {
  if (!response.body) return new Uint8Array();
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_CACHED_BYTES) {
    await response.body.cancel().catch(() => {});
    return null;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.byteLength > MAX_CACHED_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export function injectMissHeader(response) {
  const headers = new Headers(response.headers);
  headers.set("x-gateway-cache-status", "MISS");
  headers.set("cache-control", "private, no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function storeEdgeCacheResponse(ctx, plan, response) {
  const cache = defaultCache();
  if (!cache || response.status !== 200 || !response.body) return injectMissHeader(response);
  const contentType = response.headers.get("content-type") || "";
  const isStream = /text\/event-stream/i.test(contentType);
  if (!isStream && !/json/i.test(contentType)) return injectMissHeader(response);
  const clone = response.clone();
  const marked = injectMissHeader(response);
  const task = (async () => {
    const bytes = await readCachedBytes(clone);
    if (!bytes) return;
    if (isStream ? !sseResponseIsCacheSafe(bytes) : !jsonResponseIsCacheSafe(bytes)) return;
    const headers = new Headers({ "content-type": contentType });
    headers.set("cache-control", `public, max-age=${Math.max(1, Math.trunc(plan.ttlSec))}`);
    const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    await cache.put(plan.keyRequest, new Response(body, { status: 200, headers }));
  })().catch(() => {});
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(task);
    return marked;
  }
  await task;
  return marked;
}
