// Unit coverage for the Rust candidate opt-in edge cache.
// Run from the repository root: npm run check:rust-edge-cache
import {
  edgeCacheEligible,
  matchEdgeCache,
  resolveEdgeCachePlan,
  storeEdgeCacheResponse,
} from "../edge-cache.js";

const store = new Map();
const fakeCache = {
  async match(request) {
    const response = store.get(request.url);
    return response ? response.clone() : undefined;
  },
  async put(request, response) {
    store.set(request.url, response.clone());
  },
};
globalThis.caches = { default: fakeCache };

const env = {
  AIG_EDGE_CACHE_HMAC_KEY: `${crypto.randomUUID()}${crypto.randomUUID()}`,
  AIG_EDGE_CACHE_TTL_SEC: "120",
};
const failures = [];
const plan = { model: "cache-model", surface: "chat_completions" };
const body = {
  model: "cache-model",
  stream: false,
  stream_options: { include_usage: true },
  messages: [{ role: "user", content: "cache-me" }],
};

function request(headers = {}) {
  return new Request("https://gateway.example/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
  });
}

if (!edgeCacheEligible(request({ "x-gateway-cache": "true" }))) {
  failures.push("eligible header not detected");
}
if (edgeCacheEligible(request({ "x-gateway-cache": "false" }))) {
  failures.push("ineligible header detected");
}
if (await resolveEdgeCachePlan(request(), env, plan, body, JSON.stringify(body).length)) {
  failures.push("cache plan created without opt-in");
}
if (
  await resolveEdgeCachePlan(
    request({ "x-gateway-cache": "true" }),
    { ...env, AIG_EDGE_CACHE_HMAC_KEY: "short" },
    plan,
    body,
    JSON.stringify(body).length,
  )
) {
  failures.push("cache plan created without a strong HMAC key");
}

const first = request({
  "x-gateway-cache": "true",
  authorization: "Bearer caller-a",
  "x-api-key": "caller-a-key",
});
const firstPlan = await resolveEdgeCachePlan(first, env, plan, body, JSON.stringify(body).length);
if (!firstPlan || firstPlan.ttlSec !== 120 || firstPlan.route !== "openai_chat") {
  failures.push(`cache plan ${JSON.stringify(firstPlan)}`);
}
if (await matchEdgeCache(firstPlan)) failures.push("unexpected initial cache hit");

const safeBody = JSON.stringify({
  id: "chatcmpl-cache",
  choices: [{ message: { role: "assistant", content: "cached-answer" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
});
const miss = await storeEdgeCacheResponse(
  undefined,
  firstPlan,
  new Response(safeBody, { status: 200, headers: { "content-type": "application/json" } }),
);
if (miss.headers.get("x-gateway-cache-status") !== "MISS") {
  failures.push(`miss header ${miss.headers.get("x-gateway-cache-status")}`);
}
const hit = await matchEdgeCache(firstPlan);
if (!hit) {
  failures.push("expected cache hit");
} else {
  if (hit.headers.get("x-gateway-cache-status") !== "HIT") {
    failures.push(`hit header ${hit.headers.get("x-gateway-cache-status")}`);
  }
  if ((await hit.text()) !== safeBody) failures.push("cache hit body mismatch");
}

const otherCaller = request({
  "x-gateway-cache": "true",
  authorization: "Bearer caller-b",
});
const otherPlan = await resolveEdgeCachePlan(
  otherCaller,
  env,
  plan,
  body,
  JSON.stringify(body).length,
);
if (!otherPlan) failures.push("other caller plan missing");
else if (otherPlan.keyRequest.url === firstPlan.keyRequest.url) {
  failures.push("cache key ignored caller credentials");
}

const unsafeBody = JSON.stringify({
  id: "chatcmpl-tool",
  choices: [
    {
      message: { role: "assistant", tool_calls: [{ id: "call_1", type: "function" }] },
      finish_reason: "tool_calls",
    },
  ],
});
const unsafePlan = await resolveEdgeCachePlan(
  request({ "x-gateway-cache": "true" }),
  env,
  { model: "unsafe-model", surface: "chat_completions" },
  { ...body, messages: [{ role: "user", content: "unsafe" }] },
  JSON.stringify(body).length,
);
await storeEdgeCacheResponse(
  undefined,
  unsafePlan,
  new Response(unsafeBody, { status: 200, headers: { "content-type": "application/json" } }),
);
if (await matchEdgeCache(unsafePlan)) failures.push("unsafe tool response was cached");

const zeroTtl = await resolveEdgeCachePlan(
  request({ "x-gateway-cache": "true" }),
  { ...env, AIG_EDGE_CACHE_TTL_SEC: "0" },
  plan,
  body,
  JSON.stringify(body).length,
);
if (zeroTtl) failures.push("plan created with zero TTL");

const sseBody = {
  ...body,
  stream: true,
  messages: [{ role: "user", content: "cache-stream" }],
};
const ssePlan = await resolveEdgeCachePlan(
  request({ "x-gateway-cache": "true" }),
  env,
  plan,
  sseBody,
  JSON.stringify(sseBody).length,
);
const safeSse = [
  'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
  "data: [DONE]\n\n",
].join("");
await storeEdgeCacheResponse(
  undefined,
  ssePlan,
  new Response(safeSse, { status: 200, headers: { "content-type": "text/event-stream" } }),
);
const sseHit = await matchEdgeCache(ssePlan);
if (!sseHit) failures.push("expected SSE cache hit");
else if ((await sseHit.text()) !== safeSse) failures.push("SSE cache hit body mismatch");

const toolSseBody = {
  ...body,
  stream: true,
  messages: [{ role: "user", content: "cache-tool-stream" }],
};
const toolSsePlan = await resolveEdgeCachePlan(
  request({ "x-gateway-cache": "true" }),
  env,
  plan,
  toolSseBody,
  JSON.stringify(toolSseBody).length,
);
const unsafeSse = [
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"lookup","arguments":"{}"}}]}}]}\n\n',
  'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
  "data: [DONE]\n\n",
].join("");
await storeEdgeCacheResponse(
  undefined,
  toolSsePlan,
  new Response(unsafeSse, { status: 200, headers: { "content-type": "text/event-stream" } }),
);
if (await matchEdgeCache(toolSsePlan)) failures.push("unsafe SSE tool response was cached");

if (failures.length > 0) {
  console.error("Rust edge cache check failed:", failures);
  process.exit(1);
}
console.log("Rust edge cache check passed.");
