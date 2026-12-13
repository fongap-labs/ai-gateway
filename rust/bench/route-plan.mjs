// Local route-planner microbenchmark for the Rust candidate.
// This measures WASM route planning and JSON serialization on the host; it is not a Cloudflare
// Worker CPU or production benchmark.
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const rustDir = dirname(here);
const repoRoot = dirname(rustDir);
const wasmPath = join(rustDir, "target", "wasm32-unknown-unknown", "release", "ai_gateway_worker.wasm");

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0 || index + 1 >= process.argv.length) return fallback;
  const value = Number(process.argv[index + 1]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

const nodeCount = arg("nodes", 32);
const modelCount = arg("models", 4);
const iterations = arg("iterations", 20_000);
const warmup = arg("warmup", 2_000);

const models = Array.from({ length: modelCount }, (_, index) => `model-${index}`);
const nodes = Array.from({ length: nodeCount }, (_, index) => ({
  id: `node-${index}`,
  tier: index % 5 === 4 ? "tier-2" : "tier-1",
  provider: "openai",
  base_url: `https://node-${index}.example/v1`,
  models: Object.fromEntries(models.map((model) => [model, model])),
  priority: index % 3,
}));
const credentials = Object.fromEntries(nodes.map((node) => [node.id, `key-${node.id}`]));
const config = {
  nodes,
  credentials,
  policies: { fast: { max_attempts: 4, failover_budget_ms: 30_000 } },
  models: Object.fromEntries(models.map((model) => [model, { policy: "fast" }])),
  provider_profiles: {},
  limits: { max_body_bytes: 1_048_576 },
  build_sha: process.env.AIG_BENCH_SHA || "local-benchmark",
};

const request = JSON.stringify({
  method: "POST",
  pathname: "/v1/chat/completions",
  headers: { "x-gateway-request-id": "bench-request" },
  body: JSON.stringify({
    model: models[0],
    messages: [{ role: "user", content: "benchmark" }],
  }),
});

let bytes;
try {
  bytes = readFileSync(wasmPath);
} catch {
  console.error(`Missing ${wasmPath}; run npm run check:rust-wasm first.`);
  process.exit(1);
}

const module = await WebAssembly.compile(bytes);
const instance = await WebAssembly.instantiate(module, {
  env: {
    gateway_now_ms: () => BigInt(Date.now()),
    __wbindgen_exn_store: () => {},
    _abort: () => {},
  },
});
const wasm = instance.exports;
const memory = wasm.memory;

function writeText(text) {
  const encoded = new TextEncoder().encode(text);
  const ptr = wasm.allocate(encoded.length);
  new Uint8Array(memory.buffer, ptr, encoded.length).set(encoded);
  return { ptr, len: encoded.length };
}

const initStart = performance.now();
const configHandle = writeText(JSON.stringify(config));
if (!wasm.gateway_init(configHandle.ptr, configHandle.len)) {
  throw new Error("gateway_init rejected the benchmark config");
}
wasm.deallocate(configHandle.ptr, configHandle.len);
const initMs = performance.now() - initStart;

const requestHandle = writeText(request);
function planOnce() {
  const len = wasm.gateway_route_len(requestHandle.ptr, requestHandle.len);
  if (!len) throw new Error("gateway_route_len returned zero");
  const planPtr = wasm.gateway_route(requestHandle.ptr, requestHandle.len);
  if (!planPtr) throw new Error("gateway_route returned null");
  wasm.deallocate(planPtr, len);
}

for (let index = 0; index < warmup; index += 1) planOnce();

const samples = new Float64Array(iterations);
const start = performance.now();
for (let index = 0; index < iterations; index += 1) {
  const sampleStart = performance.now();
  planOnce();
  samples[index] = performance.now() - sampleStart;
}
const elapsedMs = performance.now() - start;
wasm.deallocate(requestHandle.ptr, requestHandle.len);

const sorted = Array.from(samples).sort((a, b) => a - b);
const percentile = (value) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * value))];
const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
const report = {
  schema_version: 1,
  measured_at: new Date().toISOString(),
  runtime: `node ${process.version}`,
  host: process.platform,
  build_sha: process.env.AIG_BENCH_SHA || null,
  wasm_bytes: statSync(wasmPath).size,
  wasm_memory_bytes: memory.buffer.byteLength,
  nodes: nodeCount,
  models: modelCount,
  iterations,
  warmup,
  init_ms: Number(initMs.toFixed(3)),
  total_ms: Number(elapsedMs.toFixed(3)),
  ops_per_second: Math.round((iterations / elapsedMs) * 1_000),
  latency_ms: {
    mean: Number(mean.toFixed(6)),
    p50: Number(percentile(0.5).toFixed(6)),
    p95: Number(percentile(0.95).toFixed(6)),
    p99: Number(percentile(0.99).toFixed(6)),
    max: Number(sorted.at(-1).toFixed(6)),
  },
  caveat:
    "Host microbenchmark of WASM route planning and JSON serialization; not a Cloudflare Worker CPU, memory or production result.",
};

const outputIndex = process.argv.indexOf("--output");
if (outputIndex >= 0 && outputIndex + 1 < process.argv.length) {
  writeFileSync(process.argv[outputIndex + 1], `${JSON.stringify(report, null, 2)}\n`);
}
console.log(JSON.stringify(report, null, 2));
