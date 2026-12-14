#!/usr/bin/env node
// Build helper: refresh the committed WASM artifact consumed by the default Worker.
import { copyFileSync } from 'node:fs';

const from = 'rust/target/wasm32-unknown-unknown/release/ai_gateway_worker.wasm';
const to = 'rust/wasm/ai-gateway-worker.wasm';
copyFileSync(from, to);
console.log(`Refreshed ${to} from the Rust release build.`);
