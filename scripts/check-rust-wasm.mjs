#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const rustDir = join(process.cwd(), 'rust');
const dryRunDir = join(rustDir, '.wrangler-dry-run');
const wasmPath = join(rustDir, 'target', 'wasm32-unknown-unknown', 'release', 'ai_gateway_worker.wasm');

console.log('=== Rust WASM Build Check ===');

// 1. Build
console.log('Building Rust for wasm32-unknown-unknown...');
execSync('cargo build --release --target wasm32-unknown-unknown', { cwd: rustDir, stdio: 'inherit' });

// 2. Test
console.log('Running Rust tests...');
execSync('cargo test', { cwd: rustDir, stdio: 'inherit' });

// 3. Verify WASM output exists and is within size budget
assert.ok(existsSync(wasmPath), 'WASM output not found: ' + wasmPath);
const sizeBytes = statSync(wasmPath).size;
const sizeKib = (sizeBytes / 1024).toFixed(2);
console.log(`WASM size: ${sizeBytes} bytes (${sizeKib} KiB)`);

// Free tier: 10MB uncompressed, 3MB compressed. Target < 5MB raw.
assert.ok(sizeBytes < 5 * 1024 * 1024, `WASM size exceeds 5MB budget: ${sizeBytes}`);
console.log('✓ WASM size within free tier budget');

// 4. Wrangler dry-run
console.log('Running wrangler dry-run...');
const wranglerOutput = execSync(
  'npx wrangler deploy --dry-run --config wrangler.toml --outdir .wrangler-dry-run 2>&1',
  { cwd: rustDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
);
console.log(wranglerOutput);

// 5. Verify .wasm is packaged by wrangler (critical: CI must not silently drop the artifact)
const artifacts = readdirSync(dryRunDir);
const wasmArtifacts = artifacts.filter((name) => name.endsWith('.wasm'));
assert.ok(wasmArtifacts.length > 0, 'Wrangler dry-run did not package any .wasm artifact — CompiledWasm rule broken');
console.log(`✓ WASM packaged: ${wasmArtifacts.join(', ')}`);

// 6. Extract upload size
const uploadMatch = wranglerOutput.match(/Total Upload:\s+(\d+(?:\.\d+)?)\s+KiB/);
if (uploadMatch) {
  const uploadKib = parseFloat(uploadMatch[1]);
  console.log(`Upload size: ${uploadKib} KiB`);
  assert.ok(uploadKib < 3 * 1024, `Upload size exceeds 3MB budget: ${uploadKib} KiB`);
  console.log('✓ Upload size within free tier budget');
}

console.log('\n=== Rust WASM Check: PASS ===');

