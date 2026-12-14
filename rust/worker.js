import wasmModule from "./target/wasm32-unknown-unknown/release/ai_gateway_worker.wasm";
import { optionsResponse, withCors } from "./cors.js";
import { matchEdgeCache, resolveEdgeCachePlan, storeEdgeCacheResponse } from "./edge-cache.js";
import {
  beginRequest,
  canReadDiagnostics,
  endRequest,
  isCountedRoute,
  renderMetrics,
} from "./metrics.js";
import { requestIdFromHeaders } from "./request-id.js";
import { ensureFirstSseEvent, isRealOutputFor } from "./sse-guard.js";
import { missingUsage, recordUsage, usageFromBody, usageFromSse } from "./usage.js";

// Cloudflare Workers JS glue for Rust WASM (C-ABI, no wasm-bindgen)
// Workers fetch handler: serializes request to Rust route planner, executes upstream fetch.

let compiledModule = null;
let wasmInstance = null;
let wasmMemory = null;
let wasmExports = null;
let configInstalled = false;
let d1Binding = null;

const TIER_NODES_PATTERN = /^AIG_TIER([12])_NODES_(0[1-9]|10)$/;
const TIER_CREDENTIALS_PATTERN = /^AIG_TIER([12])_CREDENTIALS_(0[1-9]|10)$/;
const ACCESS_GROUPS = ["AIR", "PRO", "MAX", "ULTRA", "AGENT"];

function readClampedInt(env, name, fallback, min, max) {
  const raw = env?.[name];
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

// Keep these bounds aligned with packages/config-core/runtime-vars.ts.
function collectLimits(env) {
  return {
    headers_timeout_ms: readClampedInt(env, "AIG_UPSTREAM_HEADER_TIMEOUT_MS", 15_000, 5_000, 600_000),
    first_event_timeout_ms: readClampedInt(env, "AIG_FIRST_EVENT_TIMEOUT_MS", 30_000, 5_000, 600_000),
    failover_budget_ms: readClampedInt(env, "AIG_FAILOVER_BUDGET_MS", 60_000, 1_000, 900_000),
    max_body_bytes: readClampedInt(env, "AIG_REQUEST_BODY_MAX_BYTES", 20 * 1024 * 1024, 1_024, 32 * 1024 * 1024),
    rate_limit_cooldown_ms: readClampedInt(env, "AIG_RATE_LIMIT_COOLDOWN_MS", 30_000, 1_000, 600_000),
    auth_fail_cooldown_ms: readClampedInt(env, "AIG_AUTH_FAILURE_COOLDOWN_MS", 3_600_000, 60_000, 604_800_000),
    max_attempts: readClampedInt(env, "AIG_NONSTREAM_MAX_ATTEMPTS", 3, 1, 8),
  };
}

function parseAccessModels(raw) {
  if (typeof raw !== "string") return { allowAll: false, allowlist: [] };
  const text = raw.trim();
  if (!text) return { allowAll: false, allowlist: [] };
  if (text === "*") return { allowAll: true, allowlist: [] };
  return {
    allowAll: false,
    allowlist: text.split(",").map((part) => part.trim()).filter(Boolean),
  };
}

function readString(ptr, len) {
  if (!ptr || !len) return "";
  const bytes = new Uint8Array(wasmMemory.buffer, ptr, len);
  return new TextDecoder().decode(bytes);
}

function writeString(str) {
  const bytes = new TextEncoder().encode(str);
  const ptr = wasmExports.allocate(bytes.length);
  if (!ptr) throw new Error("WASM allocate returned null");
  const view = new Uint8Array(wasmMemory.buffer, ptr, bytes.length);
  view.set(bytes);
  return { ptr, len: bytes.length };
}

function freeMemory(ptr, len) {
  if (ptr && len) {
    wasmExports.deallocate(ptr, len);
  }
}

async function flushWasmOutput(writer, packed) {
  const ptr = Number(packed);
  if (ptr === 0) return;
  const len = wasmExports.gateway_output_len();
  const bytes = new Uint8Array(wasmMemory.buffer, ptr, len);
  await writer.write(bytes.slice());
  wasmExports.deallocate(ptr, len);
}

function discardWasmOutput(packed) {
  const ptr = Number(packed);
  if (ptr === 0) return;
  wasmExports.deallocate(ptr, wasmExports.gateway_output_len());
}

// Mirrors packages/usage-store/keys.ts: the D1 identity comes from the Worker binding,
// never from a hard-coded database id in source or configuration.
// D1 queries stay on the JS side because the WASM C-ABI is synchronous and cannot await.
function tokenStatsD1(env) {
  const d1 = env?.TOKEN_STATS_DB;
  if (!d1 || typeof d1.prepare !== 'function') return null;
  return d1;
}

function protocolForPath(pathname) {
  const path = String(pathname || "").toLowerCase();
  if (path.endsWith("/messages/count_tokens") || path.endsWith("/messages")) return "anthropic";
  if (path.endsWith("/responses")) return "responses";
  return "openai";
}

function protocolErrorType(status, protocol) {
  if (protocol === "anthropic") {
    if (status === 400 || status === 413 || status === 415 || status === 422) {
      return "invalid_request_error";
    }
    if (status === 401) return "authentication_error";
    if (status === 403) return "permission_error";
    if (status === 404) return "not_found_error";
    if (status === 429) return "rate_limit_error";
    if (status === 529) return "overloaded_error";
    return "api_error";
  }
  if (protocol === "responses") {
    if (status === 400 || status === 422) return "invalid_request_error";
    if (status === 401) return "authentication_error";
    if (status === 403) return "permission_error";
    if (status === 404) return "not_found_error";
    if (status === 413) return "request_too_large";
    if (status === 415) return "unsupported_media_type_error";
    if (status === 429) return "rate_limit_error";
    if (status === 402) return "billing_error";
    if (status === 529) return "overloaded_error";
    if (status === 408 || status === 504) return "timeout_error";
    return "api_error";
  }
  return "api_error";
}

function protocolErrorResponse(pathname, status, code, requestId = "", extraHeaders = {}) {
  const protocol = protocolForPath(pathname);
  const errorType = protocolErrorType(status, protocol);
  let body;
  if (protocol === "anthropic") {
    body = { type: "error", error: { type: errorType, message: code } };
  } else if (protocol === "responses") {
    body = { error: { message: code, type: errorType, param: null, code: null } };
  } else {
    body = { error: { message: code } };
  }
  const headers = new Headers({
    "content-type": "application/json;charset=UTF-8",
    "cache-control": "no-store",
    "x-gateway-error-code": code,
    "x-should-retry": status === 429 || status >= 500 ? "true" : "false",
    ...extraHeaders,
  });
  if (requestId) {
    headers.set("x-request-id", requestId);
    if (protocol === "anthropic") headers.set("request-id", requestId);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function errorCodeFromPlan(plan) {
  const headers = plan.headers || {};
  const headerCode = headers["x-gateway-error-code"] || headers["X-Gateway-Error-Code"];
  if (typeof headerCode === "string" && headerCode) return headerCode;
  try {
    const parsed = JSON.parse(plan.body || "{}");
    if (typeof parsed.error === "string") return parsed.error;
    if (parsed.error && typeof parsed.error.code === "string") return parsed.error.code;
    if (parsed.error && typeof parsed.error.message === "string") return parsed.error.message;
  } catch {}
  return "gateway_error";
}

async function readBoundedBody(request, limitBytes) {
  if (request.body === null || request.method === "GET" || request.method === "HEAD") {
    return { body: null };
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limitBytes) {
        await reader.cancel(new DOMException("Request body exceeds configured limit", "PayloadTooLargeError"));
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock?.();
    } catch (err) {
      // Reader may already be released after cancellation.
    }
  }
  if (total === 0) return { body: null };
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { body: new TextDecoder().decode(bytes) };
}

// Read node, credential, policies, and models shards from the Workers environment.
function collectGatewayConfig(env) {
  const nodes = [];
  const credentials = {};
  let policies = null;
  let models = null;
  let profiles = null;
  const accessSecrets = {};
  const accessModels = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    let m = TIER_NODES_PATTERN.exec(key);
    if (m) {
      const tier = "tier-" + m[1];
      try {
        const arr = JSON.parse(value);
        if (Array.isArray(arr)) {
          for (const n of arr) {
            nodes.push({ ...n, tier });
          }
        }
      } catch (err) {
        console.error("Invalid nodes shard " + key + ":", err.message);
      }
      continue;
    }
    m = TIER_CREDENTIALS_PATTERN.exec(key);
    if (m) {
      try {
        const obj = JSON.parse(value);
        if (obj && typeof obj === "object") {
          Object.assign(credentials, obj);
        }
      } catch (err) {
        console.error("Invalid credentials shard " + key + ":", err.message);
      }
      continue;
    }
    if (key === "AIG_POLICIES_CONFIG") {
      try {
        policies = JSON.parse(value);
      } catch (err) {
        console.error("Invalid AIG_POLICIES_CONFIG:", err.message);
      }
      continue;
    }
    if (key === "AIG_MODELS_CONFIG") {
      try {
        models = JSON.parse(value);
      } catch (err) {
        console.error("Invalid AIG_MODELS_CONFIG:", err.message);
      }
      continue;
    }
    if (key === "AIG_PROVIDER_PROFILES_CONFIG") {
      try {
        profiles = JSON.parse(value);
      } catch (err) {
        console.error("Invalid AIG_PROVIDER_PROFILES_CONFIG:", err.message);
      }
      continue;
    }
    for (const group of ACCESS_GROUPS) {
      if (key === "AIG_ACCESS_KEY_" + group) {
        accessSecrets[group] = value;
        break;
      }
      if (key === "AIG_ACCESS_MODELS_" + group) {
        accessModels[group] = value;
        break;
      }
    }
  }
  const accessKeys = [];
  for (const group of ACCESS_GROUPS) {
    const secret = accessSecrets[group];
    if (!secret) continue;
    const parsed = parseAccessModels(accessModels[group]);
    accessKeys.push({
      group,
      secret,
      allow_all: parsed.allowAll,
      allowlist: parsed.allowlist,
    });
  }
  return {
    nodes,
    credentials,
    policies: policies ?? {},
    models: models ?? {},
    provider_profiles: profiles ?? {},
    d1_available: Boolean(tokenStatsD1(env)),
    access_keys: accessKeys,
    limits: collectLimits(env),
    build_sha: typeof env?.AIG_BUILD_SHA === "string" ? env.AIG_BUILD_SHA : "",
    count_mode:
      typeof env?.AIG_ANTHROPIC_COUNT_MODE === "string" ? env.AIG_ANTHROPIC_COUNT_MODE : "approximate",
  };
}

async function initWasm(env) {
  if (wasmInstance) return;
  d1Binding = tokenStatsD1(env);

  // wasmModule is linked at deploy time as a CompiledWasm module binding.
  const memory = new WebAssembly.Memory({ initial: 256, maximum: 512 });
  const imports = {
    env: {
      memory,
      gateway_now_ms: () => BigInt(Date.now()),
      __wbindgen_exn_store: () => {},
      _abort: () => {},
    },
  };
  const instance = await WebAssembly.instantiate(wasmModule, imports);
  wasmInstance = instance;
  wasmMemory = instance.exports.memory;
  wasmExports = instance.exports;

  const required = [
    "gateway_route",
    "gateway_route_len",
    "gateway_init",
    "gateway_max_body_bytes",
    "gateway_d1_available",
    "gateway_classify",
    "gateway_record_node_status",
    "gateway_stream_new",
    "gateway_stream_feed",
    "gateway_stream_close",
    "gateway_convert_anthropic_chat",
    "gateway_convert_openai_anthropic",
    "gateway_convert_chat_responses",
    "gateway_stream_anthropic_new",
    "gateway_stream_anthropic_feed",
    "gateway_stream_anthropic_close",
    "gateway_stream_responses_new",
    "gateway_stream_responses_feed",
    "gateway_stream_responses_close",
    "gateway_output_len",
    "allocate",
    "deallocate",
  ];
  for (const exp of required) {
    if (!wasmExports[exp]) {
      throw new Error("Missing required WASM export: " + exp);
    }
  }
}

function installConfig(env) {
  if (configInstalled) return;
  const config = collectGatewayConfig(env);
  const configJson = JSON.stringify(config);
  const { ptr, len } = writeString(configJson);
  const ok = wasmExports.gateway_init(ptr, len);
  freeMemory(ptr, len);
  if (!ok) {
    console.warn("WASM gateway_init rejected config payload");
  }
  configInstalled = true;
}

async function serializeRequest(request, modelOverride, bodyText) {
  const url = new URL(request.url);
  const headers = {};
  for (const [k, v] of request.headers.entries()) {
    headers[k] = v;
  }
  headers["x-gateway-request-id"] = requestIdFromHeaders(headers);
  let body = bodyText && bodyText.length > 0 ? bodyText : null;
  if (modelOverride && body) {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      parsed.model = modelOverride;
      body = JSON.stringify(parsed);
    }
  }
  return JSON.stringify({
    method: request.method,
    pathname: url.pathname,
    headers,
    body,
  });
}

async function buildRoutePlan(request, modelOverride, bodyText) {
  let requestJson;
  try {
    requestJson = await serializeRequest(request, modelOverride, bodyText);
  } catch (err) {
    return null;
  }
  const { ptr, len } = writeString(requestJson);
  const planLen = wasmExports.gateway_route_len(ptr, len);
  if (!planLen) {
    freeMemory(ptr, len);
    return null;
  }
  const planPtr = wasmExports.gateway_route(ptr, len);
  freeMemory(ptr, len);
  if (!planPtr) return null;
  const planJson = readString(planPtr, planLen);
  freeMemory(planPtr, planLen);
  try {
    return JSON.parse(planJson);
  } catch (err) {
    return null;
  }
}

function retryAfterMs(headers) {
  const raw = headers.get("retry-after");
  if (!raw) return 0;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(Math.round(seconds * 1000), 3_600_000);
}

function candidatesForPlan(plan) {
  const primary = {
    node_id: plan.node_id,
    tier: plan.tier || 1,
    priority: plan.priority || 0,
    upstream_url: plan.upstream_url,
    method: plan.method,
    headers: plan.headers,
    body: plan.body,
    conversion: plan.conversion || null,
  };
  const alternates = (plan.alternates || []).map((candidate) => ({
    node_id: candidate.node_id,
    tier: candidate.tier || 1,
    priority: candidate.priority || 0,
    upstream_url: candidate.upstream_url,
    method: plan.method,
    headers: candidate.headers,
    body: candidate.body ?? plan.body,
    conversion: candidate.conversion || null,
  }));
  return [primary, ...alternates];
}

function recordNodeStatus(nodeId, status, retryAfter) {
  const { ptr, len } = writeString(nodeId);
  try {
    return Number(
      wasmExports.gateway_record_node_status(ptr, len, status, retryAfter, BigInt(Date.now())),
    );
  } finally {
    freeMemory(ptr, len);
  }
}

function attemptController(requestSignal, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException("Upstream headers timeout", "TimeoutError"));
  }, Math.max(1, timeoutMs));
  let onAbort = null;
  if (requestSignal) {
    onAbort = () => controller.abort(requestSignal.reason);
    if (requestSignal.aborted) onAbort();
    else requestSignal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      if (onAbort) requestSignal.removeEventListener("abort", onAbort);
    },
  };
}

function scheduleUsage(env, ctx, event) {
  const task = Promise.resolve(recordUsage(env, null, event)).catch((error) => {
    console.error("usage capture failed:", error?.message || error);
  });
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(task);
  return task;
}

async function upstreamUsageFromResponse(response) {
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) return missingUsage();
  try {
    return usageFromBody(await response.clone().json());
  } catch {
    return missingUsage();
  }
}

function recordUpstreamAttempt(env, ctx, response, model) {
  const task = upstreamUsageFromResponse(response).then((usage) =>
    scheduleUsage(env, ctx, {
      model,
      usage,
      now: Date.now(),
      isSuccess: false,
    }),
  );
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(task);
  else task.catch(() => {});
}

function recordUpstreamFailure(env, ctx, model) {
  scheduleUsage(env, ctx, {
    model,
    usage: missingUsage(),
    now: Date.now(),
    isSuccess: false,
  });
}

async function dispatchWithFallback(request, initialPlan, bodyText, env, ctx, usageContext) {
  const fallbacks = (initialPlan.fallback_models || []).filter(
    (model) => typeof model === "string" && model.length > 0 && model !== initialPlan.model,
  );
  const models = [initialPlan.model, ...fallbacks];
  const maxAttempts = Math.max(1, Math.min(initialPlan.max_attempts || 1, 8));
  const deadlineMs = Date.now() + Math.max(0, initialPlan.failover_budget_ms || 0);
  let lastResponse = null;
  let attempts = 0;

  for (let modelIndex = 0; modelIndex < models.length; modelIndex++) {
    if (attempts >= maxAttempts) break;
    if (attempts > 0 && Date.now() >= deadlineMs) break;

    const plan = modelIndex === 0
      ? initialPlan
      : await buildRoutePlan(request, models[modelIndex], bodyText);
    if (!plan || plan.type !== "forward") continue;

    for (const candidate of candidatesForPlan(plan)) {
      if (attempts >= maxAttempts) break;
      if (attempts > 0 && Date.now() >= deadlineMs) break;
      attempts += 1;
      const attemptStartedAt = Date.now();
      usageContext.attemptStartedAt = attemptStartedAt;
      const attempt = attemptController(request.signal, plan.headers_timeout_ms || 15_000);
      let response = null;
      try {
        response = await fetch(
          new Request(candidate.upstream_url, {
            method: candidate.method,
            headers: candidate.headers,
            body: candidate.body,
            signal: attempt.signal,
          }),
        );
      } catch (err) {
        if (request.signal?.aborted) throw err;
        recordUpstreamFailure(env, ctx, plan.model);
        recordNodeStatus(candidate.node_id, 503, 0);
        continue;
      } finally {
        attempt.cleanup();
      }

      if (response.ok) {
        const contentType = response.headers.get("content-type") || "";
        if (contentType.includes("text/event-stream")) {
          const usageClone = response.clone();
          try {
            const upstreamProtocol =
              candidate.conversion === "openai_to_anthropic"
                ? "anthropic"
                : candidate.conversion
                  ? "openai"
                  : plan.protocol;
            const upstreamSurface =
              candidate.conversion === "openai_to_anthropic"
                ? "messages"
                : candidate.conversion
                  ? "chat_completions"
                  : plan.surface;
            const guarded = await ensureFirstSseEvent(
              response,
              plan.first_event_timeout_ms || 30_000,
              request.signal,
              (json) => isRealOutputFor(upstreamProtocol, upstreamSurface, json),
            );
            usageContext.usagePromise = usageFromSse(usageClone, {
              protocol: upstreamProtocol,
              surface: upstreamSurface,
              onFirstOutput: () => {
                if (usageContext.ttftMs == null) {
                  usageContext.ttftMs = Math.max(0, Date.now() - attemptStartedAt);
                }
              },
            });
            recordNodeStatus(candidate.node_id, 200, 0);
            return { response: guarded, plan, candidate, attempts };
          } catch (err) {
            await usageClone.body?.cancel().catch(() => {});
            if (request.signal?.aborted) throw err;
            recordUpstreamFailure(env, ctx, plan.model);
            recordNodeStatus(candidate.node_id, 503, 0);
            lastResponse = null;
            continue;
          }
        }
        recordNodeStatus(candidate.node_id, 200, 0);
        return { response, plan, candidate, attempts };
      }
      recordUpstreamAttempt(env, ctx, response, plan.model);
      const action = recordNodeStatus(
        candidate.node_id,
        response.status,
        retryAfterMs(response.headers),
      );
      lastResponse = response;
      // Auth failures are credential-scoped: isolate this node and let another key try.
      if (action === 2 && response.status !== 401 && response.status !== 403) {
        return { response, plan, candidate, attempts };
      }
    }
  }

  if (lastResponse) {
    return { response: lastResponse, plan: initialPlan, candidate: null, attempts, exhausted: true };
  }
  return {
    response: protocolErrorResponse(new URL(request.url).pathname, 503, "gateway_unavailable"),
    plan: initialPlan,
    candidate: null,
    attempts,
    exhausted: true,
  };
}

async function streamAnthropicFromOpenAi(upstreamResponse, plan, request) {
  const init = JSON.stringify({
    model: plan.model,
    request_id: plan.request_id,
    created: plan.created,
  });
  const { ptr: initPtr, len: initLen } = writeString(init);
  const streamId = wasmExports.gateway_stream_anthropic_new(initPtr, initLen);
  freeMemory(initPtr, initLen);
  if (!streamId) return protocolErrorResponse(new URL(request.url).pathname, 500, "stream_init_failed", plan.request_id);

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const reader = upstreamResponse.body.getReader();
  const decoder = new TextDecoder();

  const pump = async () => {
    let closed = false;
    const closeStream = async (flush) => {
      if (closed) return;
      closed = true;
      const packed = wasmExports.gateway_stream_anthropic_close(streamId);
      if (flush) await flushWasmOutput(writer, packed);
      else discardWasmOutput(packed);
    };
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const { ptr: chunkPtr, len: chunkLen } = writeString(decoder.decode(value, { stream: true }));
        const packed = wasmExports.gateway_stream_anthropic_feed(streamId, chunkPtr, chunkLen);
        freeMemory(chunkPtr, chunkLen);
        await flushWasmOutput(writer, packed);
        if (request.signal?.aborted) {
          await closeStream(false);
          await writer.abort(new DOMException("Client aborted", "AbortError"));
          break;
        }
      }
      await closeStream(true);
      await writer.close();
    } catch (error) {
      try {
        await closeStream(false);
      } catch (cleanupError) {
        console.error("Anthropic stream cleanup failed:", cleanupError.message);
      }
      await writer.abort(error);
    }
  };
  pump();

  if (request.signal) {
    request.signal.addEventListener("abort", () => {
      reader.cancel(new DOMException("Client aborted", "AbortError")).catch(() => {});
    });
  }

  return new Response(readable, {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    },
  });
}

async function streamResponsesFromOpenAi(upstreamResponse, plan, request) {
  const init = JSON.stringify({
    model: plan.model,
    request_id: plan.request_id,
    created: plan.created,
  });
  const { ptr: initPtr, len: initLen } = writeString(init);
  const streamId = wasmExports.gateway_stream_responses_new(initPtr, initLen);
  freeMemory(initPtr, initLen);
  if (!streamId) return protocolErrorResponse(new URL(request.url).pathname, 500, "stream_init_failed", plan.request_id);

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const reader = upstreamResponse.body.getReader();
  const decoder = new TextDecoder();

  const pump = async () => {
    let closed = false;
    const closeStream = async (flush) => {
      if (closed) return;
      closed = true;
      const packed = wasmExports.gateway_stream_responses_close(streamId);
      if (flush) await flushWasmOutput(writer, packed);
      else discardWasmOutput(packed);
    };
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const { ptr: chunkPtr, len: chunkLen } = writeString(decoder.decode(value, { stream: true }));
        const packed = wasmExports.gateway_stream_responses_feed(streamId, chunkPtr, chunkLen);
        freeMemory(chunkPtr, chunkLen);
        await flushWasmOutput(writer, packed);
        if (request.signal?.aborted) {
          await closeStream(false);
          await writer.abort(new DOMException("Client aborted", "AbortError"));
          break;
        }
      }
      await closeStream(true);
      await writer.close();
    } catch (error) {
      try {
        await closeStream(false);
      } catch (cleanupError) {
        console.error("Responses stream cleanup failed:", cleanupError.message);
      }
      await writer.abort(error);
    }
  };
  pump();

  if (request.signal) {
    request.signal.addEventListener("abort", () => {
      reader.cancel(new DOMException("Client aborted", "AbortError")).catch(() => {});
    });
  }

  return new Response(readable, {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    },
  });
}

// Pipe an upstream SSE stream to the client with proper headers and abort propagation.
async function streamSseResponse(upstreamResponse, requestSignal) {
  const contentType = upstreamResponse.headers.get("content-type") || "text/event-stream";
  const headers = new Headers();
  headers.set("content-type", contentType);
  headers.set("cache-control", "no-cache, no-transform");

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const reader = upstreamResponse.body.getReader();

  (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        await writer.write(value);
        if (requestSignal?.aborted) {
          await writer.abort(new DOMException("Client aborted", "AbortError"));
          break;
        }
      }
      await writer.close();
    } catch (err) {
      await writer.abort(err);
    }
  })();

  if (requestSignal) {
    requestSignal.addEventListener("abort", () => {
      reader.cancel(new DOMException("Client aborted", "AbortError")).catch(() => {});
    });
  }

  return new Response(readable, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers,
  });
}

async function dispatchRequest(request, env, ctx, usageContext) {
    const pathname = new URL(request.url).pathname;
    const requestId = request.headers.get("x-gateway-request-id") || "";
    try {
      await initWasm(env);
      installConfig(env);

      const bodyResult = await readBoundedBody(request, wasmExports.gateway_max_body_bytes());
      if (bodyResult.tooLarge) {
        return protocolErrorResponse(pathname, 413, "request_too_large", requestId);
      }
      const bodyText = bodyResult.body;
      let requestedBody = null;
      try {
        requestedBody = bodyText ? JSON.parse(bodyText) : null;
        if (requestedBody && typeof requestedBody.model === "string") {
          usageContext.model = requestedBody.model;
        }
      } catch {
        // Usage capture is best-effort; malformed bodies are rejected by the planner.
      }
      const plan = await buildRoutePlan(request, null, bodyText);
      if (!plan) {
        return protocolErrorResponse(pathname, 500, "routing_failed", requestId);
      }

      if (plan.type === "direct") {
        if (plan.status >= 400) {
          return protocolErrorResponse(
            pathname,
            plan.status,
            errorCodeFromPlan(plan),
            requestId,
          );
        }
        return new Response(plan.body, { status: plan.status, headers: plan.headers });
      }
      if (plan.type === "forward") {
        if (plan.model) usageContext.model = plan.model;
        const cachePlan = await resolveEdgeCachePlan(
          request,
          env,
          plan,
          requestedBody,
          bodyText?.length ?? 0,
        );
        if (cachePlan) {
          const cached = await matchEdgeCache(cachePlan);
          if (cached) {
            usageContext.cacheHit = true;
            return cached;
          }
          usageContext.edgeCache = cachePlan;
        }
        const dispatched = await dispatchWithFallback(request, plan, bodyText, env, ctx, usageContext);
        const upstreamResponse = dispatched.response;
        const conversion = dispatched.candidate?.conversion || null;

        // Check if protocol conversion is needed (OpenAI Chat → Anthropic).
        if (conversion === "responses_to_chat") {
          if (!upstreamResponse.ok) {
            await upstreamResponse.body?.cancel().catch(() => {});
            return protocolErrorResponse(
              pathname,
              upstreamResponse.status,
              "upstream_error",
              plan.request_id,
            );
          }
          const contentType = upstreamResponse.headers.get("content-type") || "";
          if (contentType.includes("text/event-stream")) {
            return streamResponsesFromOpenAi(upstreamResponse, plan, request);
          }
          let upstreamBody;
          try {
            upstreamBody = await upstreamResponse.json();
          } catch (err) {
            recordUpstreamFailure(env, ctx, plan.model);
            return protocolErrorResponse(pathname, 502, "conversion_failed", plan.request_id);
          }
          const convertInput = JSON.stringify({
            body: upstreamBody,
            model: plan.model,
            request_id: plan.request_id,
            created: plan.created,
          });
          const { ptr: convertPtr, len: convertLen } = writeString(convertInput);
          const packed = wasmExports.gateway_convert_chat_responses(convertPtr, convertLen);
          freeMemory(convertPtr, convertLen);
          const ptr = Number(packed);
          if (ptr === 0) {
            recordUpstreamFailure(env, ctx, plan.model);
            return protocolErrorResponse(pathname, 502, "conversion_failed", plan.request_id);
          }
          const outLen = wasmExports.gateway_output_len();
          const outBytes = new Uint8Array(wasmMemory.buffer, ptr, outLen);
          const responsesBody = new TextDecoder().decode(outBytes);
          wasmExports.deallocate(ptr, outLen);
          return new Response(responsesBody, {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-request-id": plan.request_id,
            },
          });
        }

        if (conversion === "anthropic_to_openai") {
          if (!upstreamResponse.ok) {
            await upstreamResponse.body?.cancel().catch(() => {});
            return protocolErrorResponse(
              pathname,
              upstreamResponse.status,
              "upstream_error",
              plan.request_id,
            );
          }
          const contentType = upstreamResponse.headers.get("content-type") || "";
          if (contentType.includes("text/event-stream")) {
            return streamAnthropicFromOpenAi(upstreamResponse, plan, request);
          }
          let upstreamBody;
          try {
            upstreamBody = await upstreamResponse.json();
          } catch (err) {
            recordUpstreamFailure(env, ctx, plan.model);
            return protocolErrorResponse(pathname, 502, "conversion_failed", plan.request_id);
          }
          const convertInput = JSON.stringify({
            body: upstreamBody,
            model: plan.model,
            request_id: plan.request_id,
            created: plan.created,
          });
          const { ptr: convertPtr, len: convertLen } = writeString(convertInput);
          const packed = wasmExports.gateway_convert_openai_anthropic(convertPtr, convertLen);
          freeMemory(convertPtr, convertLen);
          const ptr = Number(packed);
          if (ptr === 0) {
            recordUpstreamFailure(env, ctx, plan.model);
            return protocolErrorResponse(pathname, 502, "conversion_failed", plan.request_id);
          }
          const outLen = wasmExports.gateway_output_len();
          const outBytes = new Uint8Array(wasmMemory.buffer, ptr, outLen);
          const anthropicBody = new TextDecoder().decode(outBytes);
          wasmExports.deallocate(ptr, outLen);
          return new Response(anthropicBody, {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-request-id": plan.request_id,
            },
          });
        }

        // Check if protocol conversion is needed (OpenAI Chat to Anthropic).
        if (conversion === "openai_to_anthropic" && !upstreamResponse.ok) {
          await upstreamResponse.body?.cancel().catch(() => {});
          return protocolErrorResponse(
            pathname,
            upstreamResponse.status,
            "upstream_error",
            plan.request_id,
          );
        }
        if (conversion === "openai_to_anthropic" && upstreamResponse.ok) {
          const contentType = upstreamResponse.headers.get("content-type") || "";

          if (contentType.includes("text/event-stream")) {
            // SSE streaming: feed chunks through Rust converter incrementally.
            const init = JSON.stringify({
              model: plan.model,
              request_id: plan.request_id,
              created: plan.created,
            });
            const { ptr: initPtr, len: initLen } = writeString(init);
            const streamId = wasmExports.gateway_stream_new(initPtr, initLen);
            freeMemory(initPtr, initLen);

            if (!streamId) {
              return protocolErrorResponse(pathname, 500, "stream_init_failed", plan.request_id);
            }

            const { readable, writable } = new TransformStream();
            const writer = writable.getWriter();
            const reader = upstreamResponse.body.getReader();

            const pump = async () => {
              let closed = false;
              const closeStream = async (flush) => {
                if (closed) return;
                closed = true;
                const packed = wasmExports.gateway_stream_close(streamId);
                if (flush) {
                  await flushWasmOutput(writer, packed);
                } else {
                  discardWasmOutput(packed);
                }
              };
              try {
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  const { ptr: chunkPtr, len: chunkLen } = writeString(new TextDecoder().decode(value));
                  const packed = wasmExports.gateway_stream_feed(streamId, chunkPtr, chunkLen);
                  freeMemory(chunkPtr, chunkLen);
                  await flushWasmOutput(writer, packed);
                  if (request.signal?.aborted) {
                    await closeStream(false);
                    await writer.abort(new DOMException("Client aborted", "AbortError"));
                    break;
                  }
                }
                await closeStream(true);
                await writer.close();
              } catch (err) {
                try {
                  await closeStream(false);
                } catch (cleanupErr) {
                  console.error("Stream cleanup failed:", cleanupErr.message);
                }
                await writer.abort(err);
              }
            };
            pump();

            if (request.signal) {
              request.signal.addEventListener("abort", () => {
                reader.cancel(new DOMException("Client aborted", "AbortError")).catch(() => {});
              });
            }

            return new Response(readable, {
              status: 200,
              statusText: "OK",
              headers: {
                "content-type": "text/event-stream",
                "cache-control": "no-cache, no-transform",
                "connection": "keep-alive",
              },
            });
          }

          // Non-streaming: convert response body via Rust.
          let anthropicBody;
          try {
            anthropicBody = await upstreamResponse.json();
          } catch (err) {
            recordUpstreamFailure(env, ctx, plan.model);
            return protocolErrorResponse(pathname, 502, "conversion_failed", plan.request_id);
          }
          const convertInput = JSON.stringify({
            body: anthropicBody,
            model: plan.model,
            request_id: plan.request_id,
            created: plan.created,
          });
          const { ptr: convertPtr, len: convertLen } = writeString(convertInput);
          const packed = wasmExports.gateway_convert_anthropic_chat(convertPtr, convertLen);
          freeMemory(convertPtr, convertLen);

          const ptr = Number(packed);
          if (ptr === 0) {
            recordUpstreamFailure(env, ctx, plan.model);
            return protocolErrorResponse(pathname, 502, "conversion_failed", plan.request_id);
          }

          const outLen = wasmExports.gateway_output_len();
          const outBytes = new Uint8Array(wasmMemory.buffer, ptr, outLen);
          const openaiBody = new TextDecoder().decode(outBytes);
          wasmExports.deallocate(ptr, outLen);

          return new Response(openaiBody, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        const contentType = upstreamResponse.headers.get("content-type") || "";
        if (contentType.includes("text/event-stream")) {
          return await streamSseResponse(upstreamResponse, request.signal);
        }

        return upstreamResponse;
      }
      return protocolErrorResponse(pathname, 500, "unknown_plan_type", requestId);
    } catch (err) {
      if (request.signal?.aborted) {
        return protocolErrorResponse(pathname, 499, "client_abort", requestId);
      }
      console.error("Worker error:", err);
      return protocolErrorResponse(pathname, 500, "internal_error", requestId);
    }
}

async function recordResponseUsage(env, response, usageContext) {
  try {
    if (response.status >= 400) return;
    let usage = missingUsage();
    if (usageContext.usagePromise) {
      usage = await usageContext.usagePromise;
    } else {
      const contentType = response.headers.get("content-type") || "";
      if (contentType.includes("application/json")) {
        try {
          usage = usageFromBody(await response.clone().json());
        } catch {
          usage = missingUsage();
        }
      }
    }
    if (usageContext.ttftMs == null && usageContext.attemptStartedAt != null) {
      usageContext.ttftMs = Math.max(0, Date.now() - usageContext.attemptStartedAt);
    }
    await recordUsage(env, null, {
      model: usageContext.model,
      usage,
      now: Date.now(),
      isSuccess: true,
      ttftMs: usageContext.ttftMs,
    });
  } catch (error) {
    console.error("usage capture failed:", error?.message || error);
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return optionsResponse(request, env);
    }
    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/metrics" || url.pathname === "/metrics/")) {
      if (!canReadDiagnostics(env, request.headers.get("authorization"))) {
        return withCors(
          protocolErrorResponse(url.pathname, 403, "diagnostics_forbidden"),
          request,
          env,
        );
      }
      return withCors(
        new Response(renderMetrics(), {
          headers: {
            "content-type": "text/plain; version=0.0.4; charset=utf-8",
            "cache-control": "no-store",
          },
        }),
        request,
        env,
      );
    }
    const counted = isCountedRoute(request.method, url.pathname);
    beginRequest(counted);
    const usageContext = { model: null };
    let status = 500;
    try {
      let response = await dispatchRequest(request, env, ctx, usageContext);
      status = response.status;
      if (usageContext.edgeCache && response.status === 200) {
        response = await storeEdgeCacheResponse(ctx, usageContext.edgeCache, response);
      }
      if (
        counted &&
        usageContext.model &&
        !usageContext.cacheHit &&
        !url.pathname.includes("count_tokens") &&
        !url.pathname.startsWith("/v1/models")
      ) {
        const usageTask = recordResponseUsage(env, response, usageContext);
        if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(usageTask);
        else await usageTask;
      }
      return withCors(response, request, env);
    } catch (err) {
      if (request.signal?.aborted) {
        status = 499;
        return withCors(
          protocolErrorResponse(url.pathname, 499, "client_abort"),
          request,
          env,
        );
      }
      console.error("Worker error:", err);
      status = 500;
      return withCors(
        protocolErrorResponse(url.pathname, 500, "internal_error"),
        request,
        env,
      );
    } finally {
      endRequest(counted, status, request.signal?.aborted);
    }
  },
};