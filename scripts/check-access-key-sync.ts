#!/usr/bin/env node
import assert from 'node:assert/strict';
import { synchronizeRuntimeSecrets } from './sync-runtime-secrets.ts';

// The deploy overwrites the Gateway access keys in Cloudflare from the
// protected environment. This contract pins the two properties that make that
// safe: the Cloudflare name equals the GitHub name, and empty values never
// overwrite a live key.
const account = 'a'.repeat(32);
const env = {
  CLOUDFLARE_ACCOUNT_ID: account,
  CLOUDFLARE_API_TOKEN: 'mock-cloudflare-token',
  AIG_INFERENCE_AUTH_KEY: 'i'.repeat(40),
  AIG_PERCEPTION_AUTH_KEY: 'p'.repeat(40),
  AIG_GENERATION_AUTH_KEY: 'g'.repeat(40),
  AIG_ACCESS_KEY_AIR: 'air-access-value',
  AIG_ACCESS_KEY_MAX: 'max-access-value',
};

const jsonResponse = (payload: unknown) => ({ ok: true, status: 200, json: async () => payload });
const patches: Array<{ url: string; secrets: Record<string, { name: string; text: string }> }> = [];
const stored = new Map<string, Set<string>>();
const workerOf = (url: string) => /\/workers\/scripts\/([^/]+)\/secrets/.exec(url)?.[1] ?? '';
const fetcher = async (url: string, init: { method?: string; body?: string } = {}) => {
  const method = init.method ?? 'GET';
  const worker = workerOf(url);
  const names = stored.get(worker) ?? new Set<string>();
  if (method === 'GET') {
    return jsonResponse({ success: true, result: [...names].map((name) => ({ name, type: 'secret_text' })) });
  }
  const body = JSON.parse(init.body ?? '{}') as { secrets: Record<string, { name: string; text: string }> };
  patches.push({ url, secrets: body.secrets });
  for (const name of Object.keys(body.secrets)) names.add(name);
  stored.set(worker, names);
  return jsonResponse({
    success: true,
    result: Object.fromEntries(Object.entries(body.secrets).map(([name]) => [name, { name, type: 'secret_text' }])),
  });
};

const result = await synchronizeRuntimeSecrets(env, fetcher);
assert.equal(result.workers, 4);
const gatewayPatch = patches.find((patch) => patch.url.includes('/workers/scripts/ai-gateway/secrets-bulk'));
assert.ok(gatewayPatch, 'the Gateway must receive one bulk Secret patch');
assert.equal(gatewayPatch.secrets.AIG_ACCESS_KEY_MAX?.text, 'max-access-value');
assert.equal(gatewayPatch.secrets.AIG_ACCESS_KEY_AIR?.text, 'air-access-value');
assert.equal(gatewayPatch.secrets.AIG_ACCESS_KEY_MAX?.name, 'AIG_ACCESS_KEY_MAX', 'the Cloudflare name must equal the GitHub name');
assert.equal(gatewayPatch.secrets.AIG_ACCESS_KEY_AIR?.name, 'AIG_ACCESS_KEY_AIR');
assert.equal(gatewayPatch.secrets.AIG_INFERENCE_AUTH_KEY?.name, 'AIG_INFERENCE_AUTH_KEY');

patches.length = 0;
await synchronizeRuntimeSecrets({ ...env, AIG_ACCESS_KEY_MAX: '' }, fetcher);
const afterEmpty = patches.find((patch) => patch.url.includes('/workers/scripts/ai-gateway/secrets-bulk'));
assert.ok(afterEmpty, 'the Gateway patch must still carry the remaining access key');
assert.equal(afterEmpty.secrets.AIG_ACCESS_KEY_MAX, undefined, 'an empty access key must never be written');
assert.equal(afterEmpty.secrets.AIG_ACCESS_KEY_AIR?.text, 'air-access-value');

console.log('Access-key runtime sync contract passed: identical names, values from the environment, empty values never written.');
