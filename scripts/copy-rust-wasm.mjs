#!/usr/bin/env node
// Build helper: refresh the committed WASM artifact consumed by the default Worker.
import { copyFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const from = join(root, 'rust/target/wasm32-unknown-unknown/release/ai_gateway_worker.wasm');
const to = join(root, 'rust/wasm/ai-gateway-worker.wasm');
copyFileSync(from, to);
console.log(`Refreshed rust/wasm/ai-gateway-worker.wasm from the Rust release build.`);
