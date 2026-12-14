// Production-only WASM initializer. Kept separate from the gateway module so
// Node-based unit tests can import apps/gateway/index.ts without a WASM binding.
import { initCore } from '../../rust/core.ts';
import wasmModule from '../../rust/wasm/ai-gateway-worker.wasm';

export async function initRustCore(): Promise<void> {
  await initCore(wasmModule);
}
