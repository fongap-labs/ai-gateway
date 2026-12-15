#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const centers = [
  ['ai-inference-center', 'AIG_INFERENCE_AUTH_KEY'],
  ['ai-perception-center', 'AIG_PERCEPTION_AUTH_KEY'],
  ['ai-generation-center', 'AIG_GENERATION_AUTH_KEY'],
];
const accountPattern = /^[0-9a-f]{32}$/;
const credentialShard = /^AIG_TIER([12])_CREDENTIALS_(0[1-9]|10)$/;
const nodeShard = /^AIG_TIER([12])_NODES_(0[1-9]|10)$/;
const accessKey = /^AIG_ACCESS_KEY_(AIR|PRO|MAX|ULTRA|AGENT)$/;
const nodeIdPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;

function required(env, name) {
  const value = env[name];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Protected ai-gateway-ops Secret is unavailable: ${name}`);
  return value;
}

function buildProviderSecretWrites(env, configurations) {
  const credentials = new Map();
  for (const [name, value] of Object.entries(env)) {
    const shard = credentialShard.exec(name);
    if (!shard || !value) continue;
    let entries;
    try {
      entries = JSON.parse(value);
    } catch {
      throw new Error(`${name} must be a JSON object of node IDs to Provider keys.`);
    }
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
      throw new Error(`${name} must be a JSON object of node IDs to Provider keys.`);
    }
    for (const [id, key] of Object.entries(entries)) {
      if (!nodeIdPattern.test(id) || typeof key !== 'string' || !key.trim()) {
        throw new Error(`${name} contains an invalid node ID or empty Provider key.`);
      }
      if (credentials.has(id)) throw new Error(`Provider credential for node ${id} is declared more than once.`);
      credentials.set(id, { name, tier: shard[1], key });
    }
  }

  const missing = [];
  const writes = [];
  for (const [worker] of centers) {
    const config = configurations[worker];
    if (config?.name !== worker || !config.vars || typeof config.vars !== 'object' || Array.isArray(config.vars)) {
      throw new Error(`Prepared private center configuration is invalid for ${worker}.`);
    }
    const shards = new Map();
    for (const [name, raw] of Object.entries(config.vars)) {
      const nodeGroup = nodeShard.exec(name);
      if (!nodeGroup) continue;
      const nodes = JSON.parse(raw);
      for (const node of nodes) {
        const id = typeof node.id === 'string' ? node.id.trim() : '';
        if (!nodeIdPattern.test(id)) throw new Error(`${name} contains an invalid private node ID.`);
        const credential = credentials.get(id);
        if (credential?.tier !== nodeGroup[1]) {
          missing.push(`${worker} Tier ${nodeGroup[1]} node ${id}`);
          continue;
        }
        if (!shards.has(credential.name)) shards.set(credential.name, new Map());
        shards.get(credential.name).set(id, credential.key);
      }
    }
    for (const [name, entries] of shards) {
      const value = JSON.stringify(Object.fromEntries(entries));
      if (Buffer.byteLength(value, 'utf8') > 4500) throw new Error(`${worker} / ${name} is too large. Split the Provider shard in GitHub.`);
      writes.push({ worker, name, value });
    }
  }
  if (missing.length) throw new Error(`Missing matching Provider keys in ai-gateway-ops Secrets: ${missing.join(', ')}.`);
  return writes;
}

function readPreparedConfigurations(env) {
  const directory = required(env, 'RUNNER_TEMP');
  return Object.fromEntries(
    centers.map(([worker]) => {
      const file = path.join(directory, `private-center-${worker}.json`);
      return [worker, JSON.parse(readFileSync(file, 'utf8'))];
    }),
  );
}

export function buildRuntimeSecretPlan(env, configurations) {
  const account = required(env, 'CLOUDFLARE_ACCOUNT_ID');
  const token = required(env, 'CLOUDFLARE_API_TOKEN');
  if (!accountPattern.test(account)) throw new Error('Approved Cloudflare account ID is invalid.');
  const values = centers.map(([worker, name]) => {
    const value = required(env, name);
    if (value.length < 32 || Buffer.byteLength(value, 'utf8') > 4500) {
      throw new Error(`Protected center authentication Secret is invalid: ${name}`);
    }
    return { worker, name, value };
  });
  if (new Set(values.map((v) => v.value)).size !== values.length) {
    throw new Error('Three private-center authentication keys must be distinct.');
  }
  // Access keys keep their exact GitHub name on the Worker: the environment is
  // the single authority, so every deploy overwrites the Cloudflare value.
  const accessKeys = Object.entries(env)
    .filter(([name, value]) => accessKey.test(name) && typeof value === 'string' && value.trim())
    .map(([name, value]) => ({ worker: 'ai-gateway', name, value }));
  for (const { name, value } of accessKeys) {
    if (value.length < 16 || Buffer.byteLength(value, 'utf8') > 4500) {
      throw new Error(`Protected Gateway access Secret is invalid: ${name}`);
    }
  }
  return {
    account,
    token,
    workers: ['ai-gateway', ...centers.map(([worker]) => worker)],
    writes: [
      ...(configurations ? buildProviderSecretWrites(env, configurations) : []),
      ...values.map(({ worker, name, value }) => ({ worker, name, value })),
      ...values.map(({ name, value }) => ({ worker: 'ai-gateway', name, value })),
      ...accessKeys,
    ],
  };
}

function endpoint(account, worker) {
  return `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${worker}/secrets`;
}

async function request(fetcher, url, token, method, body) {
  let response;
  try {
    response = await fetcher(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new Error('Cloudflare Secret API is unavailable; runtime state has not been verified.');
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`Cloudflare Secret API returned invalid JSON (HTTP ${response.status}).`);
  }
  if (!response.ok || !data || data.success !== true) {
    throw new Error(`Cloudflare Secret API refused ${method} (HTTP ${response.status}); no alternate account or token is used.`);
  }
  return data.result;
}

async function inventory(fetcher, account, token, worker) {
  const data = await request(fetcher, endpoint(account, worker), token, 'GET');
  if (!Array.isArray(data)) throw new Error(`Invalid Secret inventory for ${worker}.`);
  const names = new Set();
  for (const entry of data) {
    if (!entry || typeof entry.name !== 'string' || entry.type !== 'secret_text' || names.has(entry.name)) {
      throw new Error(`Invalid or duplicate Cloudflare Secret metadata for ${worker}.`);
    }
    names.add(entry.name);
  }
  return names;
}

export async function synchronizeRuntimeSecrets(env, fetcher = fetch, configurations) {
  const plan = buildRuntimeSecretPlan(env, configurations);
  for (const worker of plan.workers) await inventory(fetcher, plan.account, plan.token, worker);
  for (const worker of plan.workers) {
    const writes = plan.writes.filter((item) => item.worker === worker);
    if (!writes.length) continue;
    const secrets = Object.fromEntries(writes.map(({ name, value }) => [name, { name, text: value, type: 'secret_text' }]));
    const result = await request(fetcher, `${endpoint(plan.account, worker)}-bulk`, plan.token, 'PATCH', { secrets });
    if (
      !result ||
      typeof result !== 'object' ||
      Array.isArray(result) ||
      writes.some(({ name }) => result[name]?.name !== name || result[name]?.type !== 'secret_text')
    ) {
      throw new Error(`Cloudflare did not confirm the ${worker} Secret batch update; review the partial change before retry.`);
    }
  }
  for (const worker of plan.workers) {
    let missing = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const names = await inventory(fetcher, plan.account, plan.token, worker);
      missing = plan.writes.filter((item) => item.worker === worker && !names.has(item.name));
      if (!missing.length) break;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
    if (missing.length) throw new Error(`Cloudflare did not retain ${worker} Secret metadata: ${missing.map((item) => item.name).join(', ')}.`);
  }
  return { workers: plan.workers.length, bindings: plan.writes.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  try {
    if (command === 'preflight') {
      const plan = buildRuntimeSecretPlan(process.env, readPreparedConfigurations(process.env));
      console.log(`Protected runtime Secret preflight passed: ${plan.workers.length} Workers / ${plan.writes.length} bindings; values not logged.`);
    } else if (command === 'reconcile') {
      const result = await synchronizeRuntimeSecrets(process.env, fetch, readPreparedConfigurations(process.env));
      console.log(`Cloudflare runtime Secrets synchronized: ${result.workers} Workers / ${result.bindings} bindings; values not logged.`);
    } else {
      throw new Error('usage: sync-runtime-secrets.ts <preflight|reconcile>');
    }
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : 'runtime Secret synchronization failed'}`);
    process.exitCode = 1;
  }
}
