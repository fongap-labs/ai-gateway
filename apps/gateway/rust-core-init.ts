// Production-only WASM initializer. Kept separate from the gateway module so
// Node-based unit tests can import apps/gateway/index.ts without a WASM binding.
import { type CoreEnv, initCore } from '../../rust/core.ts';
import wasmModule from '../../rust/wasm/ai-gateway-worker.wasm';

export async function initRustCore(env: CoreEnv): Promise<void> {
  await initCore(wasmModule, env);
}
