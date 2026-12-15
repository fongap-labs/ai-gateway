export type GatewayWasmExports = {
  gateway_classify: (status: number) => number;
  gateway_retry_limit: (
    active: number,
    retrying: number,
    independentKey: number,
    domains: number,
    hasSignals: number,
    failureKind: number,
    retrySuccessProbability: number,
    retrySuccessConfidence: number,
    remainingCapacity: number,
    remainingDeadlineMs: number,
    expectedAttemptMs: number,
    dispatchAmplification: number,
  ) => number;
  memory?: WebAssembly.Memory;
  gateway_alloc?: (len: number) => number;
  gateway_free?: (ptr: number, len: number) => void;
  gateway_sse_scan?: (ptr: number, len: number, out: number, cap: number) => number;
};

let wasmExports: GatewayWasmExports | null = null;
let initialization: Promise<void> | null = null;

// Node (tests, validation scripts) loads the committed WASM synchronously so
// every contract exercises the Rust core. The Cloudflare runtime never takes
// this path: `process` is absent there and the Worker initializes the bundled
// module through initCore. getBuiltinModule avoids a static node:fs import that
// would leak into the Worker bundle.
function bootstrapNodeCore(): void {
  if (wasmExports) return;
  const runtime = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  if (!runtime?.getBuiltinModule) return;
  try {
    const fs = runtime.getBuiltinModule('node:fs') as {
      existsSync(path: string): boolean;
      readFileSync(path: string): Uint8Array;
    };
    const url = runtime.getBuiltinModule('node:url') as { fileURLToPath(target: URL): string };
    const wasmPath = url.fileURLToPath(new URL('./wasm/ai-gateway-worker.wasm', import.meta.url));
    if (!fs.existsSync(wasmPath)) return;
    const module = new WebAssembly.Module(fs.readFileSync(wasmPath) as unknown as BufferSource);
    const instance = new WebAssembly.Instance(module);
    const api = instance.exports as unknown as GatewayWasmExports;
    if (typeof api.gateway_classify !== 'function' || typeof api.gateway_retry_limit !== 'function') return;
    wasmExports = api;
  } catch {
    // Stay on the TypeScript path when the Node bootstrap is unavailable.
  }
}

bootstrapNodeCore();

export async function initCore(wasmModule: WebAssembly.Module): Promise<void> {
  if (wasmExports) return;
  if (initialization) return initialization;

  const pending = WebAssembly.instantiate(wasmModule).then((instance) => {
    const api = instance.exports as unknown as GatewayWasmExports;
    if (typeof api.gateway_classify !== 'function' || typeof api.gateway_retry_limit !== 'function') {
      throw new Error('Rust WASM core is missing required exports.');
    }
    wasmExports = api;
  });
  initialization = pending;
  try {
    await pending;
  } catch (error) {
    initialization = null;
    throw error;
  }
}

export function coreReady(): boolean {
  return wasmExports !== null;
}

export function rustClassify(status: number): boolean | null {
  const api = wasmExports;
  if (!api) return null;
  const code = api.gateway_classify(status) >>> 0;
  if (code === 0 || (code & 0xff) !== 6 || ((code >>> 8) & 0xff) !== 1) return null;
  return (code & 0x1_0000) !== 0;
}

export function rustRetryLimit(
  active: number,
  retrying: number,
  isIndependentKey: boolean,
  domains: number,
  hasSignals: boolean,
  failureKind: number,
  retrySuccessProbability: number,
  retrySuccessConfidence: number,
  remainingCapacity: number,
  remainingDeadlineMs: number,
  expectedAttemptMs: number,
  dispatchAmplification: number,
): number | null {
  const api = wasmExports;
  if (!api) return null;
  return api.gateway_retry_limit(
    active,
    retrying,
    isIndependentKey ? 1 : 0,
    domains,
    hasSignals ? 1 : 0,
    failureKind,
    retrySuccessProbability,
    retrySuccessConfidence,
    remainingCapacity,
    remainingDeadlineMs,
    expectedAttemptMs,
    dispatchAmplification,
  ) >>> 0;
}

const SCAN_CAPACITY = 512;
let scanInputPtr = 0;
let scanInputCap = 0;
let scanOutputPtr = 0;

function ensureScanBuffers(api: GatewayWasmExports, length: number): boolean {
  if (!api.memory || !api.gateway_alloc || !api.gateway_free) return false;
  if (scanOutputPtr === 0) {
    scanOutputPtr = api.gateway_alloc(SCAN_CAPACITY * 8);
    if (scanOutputPtr === 0) return false;
  }
  if (length > scanInputCap) {
    if (scanInputPtr !== 0) api.gateway_free(scanInputPtr, scanInputCap);
    const grown = Math.max(length, 4096, scanInputCap * 2);
    scanInputPtr = api.gateway_alloc(grown);
    scanInputCap = scanInputPtr === 0 ? 0 : grown;
    if (scanInputPtr === 0) return false;
  }
  return true;
}

export type SseScanResult = { consumed: number; events: number; done: boolean; ascii: boolean; spans: Uint32Array };

/**
 * Batch SSE scan in one WASM call over shared linear memory.
 * Returns the length of the complete-event prefix, the event count,
 * whether a `[DONE]` data line was seen, and the `[start, end]` span view;
 * null when the core is unavailable. The span view is only valid until the
 * next call.
 */
export function rustSseScan(bytes: Uint8Array): SseScanResult | null {
  const api = wasmExports;
  if (!api?.gateway_sse_scan || bytes.byteLength === 0) return null;
  if (!ensureScanBuffers(api, bytes.byteLength)) return null;
  new Uint8Array(api.memory!.buffer, scanInputPtr, bytes.byteLength).set(bytes);
  const packed = api.gateway_sse_scan(scanInputPtr, bytes.byteLength, scanOutputPtr, SCAN_CAPACITY) >>> 0;
  const count = packed >>> 2;
  const spans = new Uint32Array(api.memory!.buffer, scanOutputPtr, count * 2);
  const consumed = count === 0 ? 0 : (spans[count * 2 - 1] ?? 0);
  return { consumed, events: count, done: (packed & 2) === 2, ascii: (packed & 1) === 1, spans };
}
