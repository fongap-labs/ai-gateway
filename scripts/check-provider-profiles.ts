#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadExecutionConfig } from '../packages/config-core/nodes.ts';
import { getProviderProfile } from '../packages/contracts/provider-profiles.ts';
import { streamUsageEnabled } from '../packages/contracts/provider-usage.ts';
import { getProviderAdapter, providerWire } from '../src/providers/registry.ts';

for (const name of ['openai', 'anthropic', 'google', 'openai-image', 'google-image', 'cloudflare-image', 'unknown-custom-provider']) {
  const profile = getProviderProfile(name);
  const adapter = getProviderAdapter(name);
  assert.deepEqual(profile.wire, providerWire(name), `${name}: wire capabilities drifted`);
  assert.deepEqual(profile.wire, adapter.wire, `${name}: native adapter drifted`);
  assert.equal(profile.streamUsage, adapter.streamUsage, `${name}: usage streaming capability drifted`);
}
for (const [provider, acceptsImages] of [
  ['openai', true],
  ['anthropic', true],
  ['google', true],
  ['openai-image', false],
  ['google-image', false],
  ['cloudflare-image', false],
  ['unknown-custom-provider', false],
]) {
  assert.equal(getProviderProfile(provider).imageInput, acceptsImages, `${provider}: image-input routing must remain explicit`);
}
assert.deepEqual(getProviderProfile(' OPENAI '), getProviderProfile('openai'));
assert.deepEqual(getProviderProfile('unknown-custom-provider'), getProviderProfile('generic-openai'));
const chatNode = { provider: 'openai', protocol: 'openai', surfaces: ['chat_completions'] };
assert.equal(streamUsageEnabled(chatNode), false, 'implicit stream usage must be disabled by default');
assert.equal(streamUsageEnabled(chatNode, {}), false);
assert.equal(streamUsageEnabled(chatNode, { AIG_USAGE_INCLUDE_MODE: 'off' }), false);
assert.equal(streamUsageEnabled(chatNode, { AIG_USAGE_INCLUDE_MODE: 'on' }), true);
assert.equal(streamUsageEnabled(chatNode, { AIG_USAGE_INCLUDE_MODE: 'auto' }), true);
assert.equal(streamUsageEnabled(chatNode, { AIG_USAGE_INCLUDE_MODE: 'auto', AIG_USAGE_EXCLUDE_PROVIDERS: 'openai' }), false);

const matrixEnv: Record<string, unknown> = {};
for (const key of ['AIG_CAN_USE_HTTP', 'AIG_MODELS_CONFIG', 'AIG_POLICIES_CONFIG', 'AIG_PROTOCOL_FALLBACKS']) {
  const value = process.env[key];
  if (value !== undefined) matrixEnv[key] = value;
}
const tiers = [1, 2] as const;
const nodeRows: Array<{ tier: (typeof tiers)[number]; raw: string }> = [];
const nodeIds = new Map<(typeof tiers)[number], Set<string>>();
for (const tier of tiers) {
  nodeIds.set(tier, new Set());
  for (let shard = 1; shard <= 10; shard++) {
    const key = `AIG_TIER${tier}_NODES_${String(shard).padStart(2, '0')}`;
    const raw = process.env[key];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    matrixEnv[key] = raw;
    nodeRows.push({ tier, raw });
  }
}

let matrixSource = 'environment node shards';
if (nodeRows.length === 0) {
  const key = 'AIG_TIER1_NODES_01';
  const raw = readFileSync(new URL('../config/tier1-nodes.example.json', import.meta.url), 'utf8');
  matrixEnv[key] = raw;
  nodeRows.push({ tier: 1, raw });
  matrixSource = 'checked-in example node config';
}

for (const { tier, raw } of nodeRows) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    continue;
  }
  if (!Array.isArray(parsed)) continue;
  for (const item of parsed) {
    if (item && typeof item === 'object' && !Array.isArray(item) && typeof item.id === 'string' && item.id.trim()) {
      nodeIds.get(tier)?.add(item.id.trim());
    }
  }
}

// Configuration contracts need credentials to admit nodes, but this matrix never
// sends requests. Replace secret shards with inert per-node markers in its private env.
for (const tier of tiers) {
  const ids = [...(nodeIds.get(tier) ?? [])];
  if (ids.length > 0) {
    matrixEnv[`AIG_TIER${tier}_CREDENTIALS_01`] = JSON.stringify(Object.fromEntries(ids.map((id) => [id, 'contract-test-only'])));
  }
}

const configured = loadExecutionConfig(matrixEnv);
assert.ok(configured.nodes.length > 0, 'configured routing matrix must contain at least one node');
assert.equal(configured.status, 'ready', 'configured routing matrix must pass existing node config validation');
const providerModelPairs = new Set<string>();
for (const node of configured.nodes) {
  const profile = getProviderProfile(node.provider);
  const adapter = getProviderAdapter(node.provider);
  assert.deepEqual(profile.wire, adapter.wire, `configured provider adapter drifted for node ${node.id}`);
  assert.deepEqual(profile.wire, providerWire(node.provider), `configured provider wire drifted for node ${node.id}`);
  assert.ok(Object.keys(node.models).length > 0, `configured node ${node.id} must map at least one logical model`);
  for (const [logicalModel, physicalModel] of Object.entries(node.models)) {
    assert.ok(logicalModel.trim() && physicalModel.trim(), `configured provider/model mapping must be non-empty for node ${node.id}`);
    providerModelPairs.add(`${node.provider}\u0000${logicalModel}`);
  }
}
assert.ok(providerModelPairs.size > 0, 'configured provider/model matrix must contain at least one mapping');
console.log(
  `Credential-free configured provider/model matrix passed (${configured.nodes.length} nodes, ${providerModelPairs.size} mappings, ${matrixSource}); no network calls.`,
);
