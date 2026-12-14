// Wrangler CompiledWasm module binding. The Rust crate is compiled to
// rust/wasm/ai-gateway-worker.wasm.
declare module '*.wasm' {
  const wasmModule: WebAssembly.Module;
  export default wasmModule;
}
