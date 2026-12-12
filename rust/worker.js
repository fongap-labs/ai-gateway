import wasmModule from "./target/wasm32-unknown-unknown/release/ai_gateway_worker.wasm";
import { requestIdFromHeaders } from "./request-id.js";

// Cloudflare Workers JS glue for Rust WASM (C-ABI, no wasm-bindgen)
// Workers fetch handler: serializes request to Rust route planner, executes upstream fetch.

let compiledModule = null;
let wasmInstance = null;
let wasmMemory = null;
let wasmExports = null;
let configInstalled = false;
let d1Binding = null;

const TIER_NODES_PATTERN = /^AIG_TIER([12])_NODES_(\d{2})$/;
const TIER_CREDENTIALS_PATTERN = /^AIG_TIER([12])_CREDENTIALS_(\d{2})$/;
const ACCESS_GROUPS = ["AIR", "PRO", "MAX", "ULTRA", "AGENT"];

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

function readWasmJson(packed) {
  const ptr = Number(packed);
  if (ptr === 0) return null;
  const len = wasmExports.gateway_output_len();
  const bytes = new Uint8Array(wasmMemory.buffer, ptr, len);
  const text = new TextDecoder().decode(bytes.slice());
  wasmExports.deallocate(ptr, len);
  try {
    return JSON.parse(text);
  } catch (err) {
    return null;
  }
}

// Mirrors packages/usage-store/keys.ts: the D1 identity comes from the Worker binding,
// never from a hard-coded database id in source or configuration.
// D1 queries stay on the JS side because the WASM C-ABI is synchronous and cannot await.
function tokenStatsD1(env) {
  const d1 = env?.TOKEN_STATS_DB;
  if (!d1 || typeof d1.prepare !== 'function') return null;
  return d1;
}

function jsonError(status, code) {
  return new Response(JSON.stringify({ error: code }), {
    status,
    headers: { "content-type": "application/json", "x-gateway-error-code": code },
  });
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
      gateway_now_ms: () => Date.now(),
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
    "gateway_stream_new",
    "gateway_stream_feed",
    "gateway_stream_close",
    "gateway_convert_anthropic_chat",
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

function classifyUpstream(response) {
  return readWasmJson(wasmExports.gateway_classify(response.status, retryAfterMs(response.headers)));
}

function isRetryableUpstream(response) {
  const classification = classifyUpstream(response);
  return classification ? classification.action === "rotate" : false;
}

async function dispatchWithFallback(request, initialPlan, bodyText) {
  const fallbacks = (initialPlan.fallback_models || []).filter(
    (model) => typeof model === "string" && model.length > 0 && model !== initialPlan.model,
  );
  const models = [initialPlan.model, ...fallbacks];
  const maxAttempts = Math.max(1, Math.min(initialPlan.max_attempts || 1, models.length));
  const deadlineMs = Date.now() + Math.max(0, initialPlan.failover_budget_ms || 0);
  let plan = initialPlan;
  let lastResponse = null;
  let attempts = 0;
  for (let i = 0; i < maxAttempts; i++) {
    if (i > 0) {
      if (Date.now() >= deadlineMs) break;
      plan = await buildRoutePlan(request, models[i], bodyText);
      if (!plan || plan.type !== "forward" || plan.conversion) break;
    }
    attempts++;
    const upstreamRequest = new Request(plan.upstream_url, {
      method: plan.method,
      headers: plan.headers,
      body: plan.body,
      signal: request.signal,
    });
    try {
      const response = await fetch(upstreamRequest);
      if (!isRetryableUpstream(response) || i + 1 >= maxAttempts) {
        return { response, plan, attempts };
      }
      lastResponse = response;
    } catch (err) {
      if (request.signal?.aborted) throw err;
    }
  }
  if (lastResponse) {
    return { response: lastResponse, plan, attempts, exhausted: true };
  }
  return {
    response: new Response(
      JSON.stringify({ error: "gateway_unavailable" }),
      {
        status: 503,
        headers: { "content-type": "application/json", "x-gateway-attempts": String(attempts) },
      },
    ),
    plan,
    attempts,
    exhausted: true,
  };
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

export default {
  async fetch(request, env, ctx) {
    try {
      await initWasm(env);
      installConfig(env);

      const bodyResult = await readBoundedBody(request, wasmExports.gateway_max_body_bytes());
      if (bodyResult.tooLarge) {
        return jsonError(413, "request_too_large");
      }
      const bodyText = bodyResult.body;
      const plan = await buildRoutePlan(request, null, bodyText);
      if (!plan) {
        return jsonError(500, "routing_failed");
      }

      if (plan.type === "direct") {
        return new Response(plan.body, { status: plan.status, headers: plan.headers });
      }
      if (plan.type === "forward") {
        let upstreamResponse;
        if (plan.conversion) {
          const upstreamRequest = new Request(plan.upstream_url, {
            method: plan.method,
            headers: plan.headers,
            body: plan.body,
            signal: request.signal,
          });
          upstreamResponse = await fetch(upstreamRequest);
        } else {
          const dispatched = await dispatchWithFallback(request, plan, bodyText);
          upstreamResponse = dispatched.response;
        }

        // Check if protocol conversion is needed (OpenAI Chat → Anthropic).
        if (plan.conversion === "openai_to_anthropic") {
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
              return jsonError(500, "stream_init_failed");
            }

            const { readable, writable } = new TransformStream();
            const writer = writable.getWriter();
            const reader = upstreamResponse.body.getReader();
            const encoder = new TextEncoder();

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
          const anthropicBody = await upstreamResponse.json();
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
            return jsonError(500, "conversion_failed");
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
      return jsonError(500, "unknown_plan_type");
    } catch (err) {
      if (request.signal?.aborted) {
        return jsonError(499, "client_abort");
      }
      console.error("Worker error:", err);
      return jsonError(500, "internal_error");
    }
  },
};