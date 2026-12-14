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
};

let wasmExports: GatewayWasmExports | null = null;
let initialization: Promise<void> | null = null;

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
