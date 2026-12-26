#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectRoute } from '../apps/gateway/policy/router.ts';
import { preflight } from '../apps/gateway/preflight.ts';
import { redistributeUnusedTierAttempts } from '../apps/gateway/scheduling/tier-policy.ts';
import { RUNTIME_VAR_NAMES } from '../packages/config-core/runtime-vars.ts';
import { KEY_GROUPS } from '../src/config/access-keys.ts';
import {
  confirmPublishedIdentity,
  confirmRestoredIdentity,
  establishRecoveryBaseline,
  fetchActiveDeployment,
  guardedRollbackTarget,
  parseActiveDeployment,
  recordPublishedDeployment,
} from './deployment-recovery.ts';
import {
  buildWranglerConfig,
  DEFAULT_OPTIMAL_VARS,
  normalizeNodeConfigJsonText as deploymentNormalizeNodeJson,
  verifyAccessKeys,
  verifyRemote,
} from './github-deployment-config.ts';
import { normalizeNodeConfigJsonText } from './node-config-json-normalizer.ts';
import { assertNodesArray, parseJsonFile } from './node-config-shards.ts';
import { planGatewaySecretInheritance, validateDeploymentInputs, validateRemoteSecretInventory } from './persistent-deployment.ts';
import { buildRuntimeSecretPlan, synchronizeRuntimeSecrets } from './sync-runtime-secrets.ts';
import { mergeOperatorWranglerConfig, parseWranglerJsonc } from './wrangler-config-loader.ts';
import { classifyDeployTarget } from './wrangler-deploy-guards.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
const config = JSON.parse(read('wrangler.jsonc'));
const operatorExample = parseWranglerJsonc(read('config/wrangler/wrangler.user.jsonc.example'), 'wrangler.user.jsonc.example');
const mergedOperatorExample = mergeOperatorWranglerConfig(config, operatorExample);
assert.deepEqual(mergedOperatorExample.services, config.services, 'Operator overlay must retain fixed private service bindings');
assert.deepEqual(mergedOperatorExample.rules, config.rules, 'Operator overlay must retain the Rust WASM bundle rule');
assert.deepEqual(
  parseWranglerJsonc(
    '{\n  // JSONC comments and trailing commas are supported.\n  "vars": { "AIG_NOTE": "comma, brace } and // text", },\n}',
    'test config',
  ),
  { vars: { AIG_NOTE: 'comma, brace } and // text' } },
);
assert.throws(() => mergeOperatorWranglerConfig(config, { services: [] }), /cannot change the default Worker field "services"/);

assert.strictEqual(deploymentNormalizeNodeJson, normalizeNodeConfigJsonText, 'deployment and discovery must share one node JSON normalizer');
const imeInput = '[{"id":"node，alpha"，"provider":"openai"}、{"id":"node-beta"}、]';
assert.deepEqual(JSON.parse(normalizeNodeConfigJsonText(imeInput)), [{ id: 'node，alpha', provider: 'openai' }, { id: 'node-beta' }]);
const quotedPunctuation = JSON.stringify({ description: 'literal 、， punctuation and escaped " quotes' });
assert.equal(normalizeNodeConfigJsonText(quotedPunctuation), quotedPunctuation, 'quoted strings must remain byte-for-byte unchanged');

assert.equal(DEFAULT_OPTIMAL_VARS.AIG_REQUEST_ADMISSION, 'true');
assert.equal(RUNTIME_VAR_NAMES.includes('AIG_ISOLATE_MAX_IN_FLIGHT'), false, 'unsupported concurrency cap must not be a runtime variable');
assert.equal(buildWranglerConfig({}).vars.AIG_ISOLATE_MAX_IN_FLIGHT, undefined, 'deploy must not inject an unused concurrency cap');
assert.equal(config.keep_vars, true);
assert.equal(config.main, 'src/index.ts');
assert.equal(config.secrets, undefined);
assert.equal(config.env, undefined);
assert.equal(config.vars, undefined);
assert.equal(config.inherit, undefined, 'Wrangler config must not contain unsupported inheritance fields');
assert.deepEqual(config.rules, [{ type: 'CompiledWasm', globs: ['rust/wasm/*.wasm'], fallthrough: true }]);
assert.ok(Array.isArray(config.triggers?.crons) && config.triggers.crons.includes('0 3 * * *'));
assert.ok(fs.existsSync(path.join(root, 'package-lock.json')), 'package-lock.json is required for npm ci');

const tooling = [
  'scripts/node-config-shards.ts',
  'scripts/cloudflare-wrangler.ts',
  'scripts/wrangler-config-loader.ts',
  'scripts/github-deployment-config.ts',
  'scripts/persistent-deployment.ts',
  'scripts/sync-runtime-secrets.ts',
  'scripts/deployment-recovery.ts',
  'scripts/deploy.sh',
];
for (const file of tooling) assert.ok(fs.existsSync(path.join(root, file)), `Missing deployment/tooling file: ${file}`);
assert.ok(fs.existsSync(path.join(root, 'src/providers/registry.ts')), 'Provider adapter registry must be single-sourced');

const accessGroupPattern = KEY_GROUPS.join('|');

const pkg = JSON.parse(read('package.json'));
function expandedValidationCommand(name, seen = new Set()) {
  assert.equal(seen.has(name), false, `Cyclic validation script: ${name}`);
  const command = pkg.scripts?.[name] || '';
  const nextSeen = new Set([...seen, name]);
  return command.replace(/\bnpm run ([\w:-]+)/g, (invocation, nestedName) => {
    assert.ok(pkg.scripts?.[nestedName], `Missing validation script: ${nestedName}`);
    return `${invocation} && ${expandedValidationCommand(nestedName, nextSeen)}`;
  });
}
const validationGateCommands = Object.fromEntries(['validate:merge', 'validate:deploy'].map((name) => [name, expandedValidationCommand(name)]));
for (const [app, name] of [
  ['gateway', 'ai-gateway-app-build-check'],
  ['inference', 'ai-inference-app-build-check'],
  ['generation', 'ai-generation-app-build-check'],
]) {
  const buildConfig = JSON.parse(read(`config/wrangler/wrangler.${app}-build.jsonc`));
  assert.equal(buildConfig.name, name);
  assert.equal(buildConfig.main, `../../apps/${app}/index.ts`);
  assert.equal(buildConfig.workers_dev, false);
  assert.equal(buildConfig.compatibility_date, config.compatibility_date);
  for (const key of ['triggers', 'routes', 'route', 'custom_domains', 'services', 'vars', 'secrets', 'kv_namespaces', 'd1_databases', 'inherit']) {
    assert.equal(Object.hasOwn(buildConfig, key), false, `Build-only ${app} cannot declare ${key}`);
  }
  assert.ok(
    Object.keys(buildConfig).every((key) => ['name', 'main', 'workers_dev', 'compatibility_date', 'compatibility_flags'].includes(key)),
    `Build-only ${app} config cannot gain deployment properties`,
  );
  assert.ok(
    (pkg.scripts['check:apps'] || '').includes(`deploy --dry-run --config config/wrangler/wrangler.${app}-build.jsonc`),
    `Missing independent dry-run for apps/${app}/index.ts`,
  );
}
const countRuns = (command, text) => command.split(text).length - 1;
assert.equal(pkg.scripts?.['build'], 'npm run check:deploy', 'build must delegate to the single Wrangler bundle definition');
assert.ok((pkg.scripts?.['check:deploy'] || '').includes('deploy --dry-run'), 'check:deploy must produce deployable Wrangler bundles');
for (const gate of ['validate:merge', 'validate:deploy']) {
  const command = validationGateCommands[gate];
  assert.equal(countRuns(command, 'check-two-tier-runtime.ts'), 1, `${gate} must run the two-tier contract once`);
  assert.equal(countRuns(command, 'check-independent-retry-budget.ts'), 1, `${gate} must run the retry-budget contract once`);
  assert.equal(countRuns(command, 'deploy --dry-run'), 0, `${gate} must not build bundles; build owns that`);
}
for (const scriptName of ['deploy', 'tail', 'cf:login', 'cf:whoami']) {
  assert.match(pkg.scripts?.[scriptName] || '', /cloudflare-wrangler\.ts/);
}
assert.match(pkg.scripts?.deploy || '', /cloudflare-wrangler\.ts\s+deploy/);

const wranglerTool = read('scripts/cloudflare-wrangler.ts');
assert.match(wranglerTool, /wrangler@4\.114\.0/, 'Wrangler pin has one tooling owner');
for (const file of ['package.json']) {
  assert.doesNotMatch(read(file), /wrangler@\d+\.\d+\.\d+/, `${file} must not duplicate the Wrangler pin`);
}
for (const token of ['migrations', 'apply', 'TOKEN_STATS_DB', '--remote', '--dry-run']) {
  assert.ok(wranglerTool.includes(token), `cloudflare-wrangler.ts must include ${token}`);
}

for (const removed of [
  'scripts/deploy.ps1',
  'scripts/update.sh',
  'scripts/update.ps1',
  'scripts/setup-and-deploy.sh',
  'scripts/setup-and-deploy.ps1',
  'scripts/install.sh',
  'scripts/install.ps1',
  'scripts/reconfigure.sh',
  'scripts/reconfigure.ps1',
]) {
  assert.equal(fs.existsSync(path.join(root, removed)), false, `${removed} must not return as duplicate lifecycle tooling`);
}

const workflowDir = path.join(root, '.github', 'workflows');
const permanentWorkflows = ['ci.yml', 'notify-action-worker.yml'];
assert.deepEqual(
  fs
    .readdirSync(workflowDir)
    .filter((name) => /\.ya?ml$/i.test(name))
    .sort(),
  permanentWorkflows,
  'only thin repository workflows may live in .github/workflows',
);

const deployManifest = JSON.parse(read('.github/deploy.json'));
assert.deepEqual(deployManifest, {
  schema_version: '1',
  adapter: 'source-script',
  automatic: false,
  ignore_docs_only: true,
  runner_profile: 'production-deploy',
  environment: 'production',
  entrypoint: 'scripts/deploy.sh',
});
const deploySecretScope = read('.github/deploy.secrets.allowed')
  .split(/\r?\n/)
  .map((line) => line.replace(/#.*/, '').trim())
  .filter(Boolean);
const mandatoryDeploySecrets = [
  'AIG_GENERATION_AUTH_KEY',
  'AIG_INFERENCE_AUTH_KEY',
  'AIG_PERCEPTION_AUTH_KEY',
  'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_API_TOKEN',
];
const accessKeyDeploySecrets = ['AIR', 'PRO', 'MAX', 'ULTRA', 'AGENT'].map((group) => `AIG_ACCESS_KEY_${group}`);
const providerDeploySecrets = [1, 2].flatMap((tier) =>
  Array.from({ length: 10 }, (_, index) => `AIG_TIER${tier}_CREDENTIALS_${String(index + 1).padStart(2, '0')}`),
);
assert.deepEqual(deploySecretScope.sort(), [...mandatoryDeploySecrets, ...accessKeyDeploySecrets, ...providerDeploySecrets].sort());
const deployRequired = read('.github/deploy.secrets.required')
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter(Boolean);
assert.deepEqual(deployRequired.sort(), mandatoryDeploySecrets);
for (const runtimeSecret of ['AIG_TOKEN_ENCRYPTION_KEY']) {
  assert.equal(deploySecretScope.includes(runtimeSecret), false, `${runtimeSecret} must stay in Cloudflare, not the production deploy environment`);
}
assert.match(read('scripts/cloudflare-wrangler.ts'), /classifyDeployTarget/);
assert.match(read('scripts/wrangler-deploy-guards.ts'), /isPrivateInference/);
assert.match(read('scripts/wrangler-deploy-guards.ts'), /isPrivateGeneration/);
assert.match(read('scripts/wrangler-deploy-guards.ts'), /isPrivatePerception/);
assert.equal(fs.existsSync(path.join(root, 'scripts/deploy-inference-center.sh')), false);

assert.equal(fs.existsSync(path.join(root, 'scripts/deploy-generation-center.sh')), false, 'Generation prepare must not imply an automatic deploy');

const expectedCenterServices = [
  { binding: 'AIG_INFERENCE_SERVICE', service: 'ai-inference-center' },
  { binding: 'AIG_PERCEPTION_SERVICE', service: 'ai-perception-center' },
  { binding: 'AIG_GENERATION_SERVICE', service: 'ai-generation-center' },
];
const defaultCenterConfig = buildWranglerConfig({});
assert.deepEqual(defaultCenterConfig.services, expectedCenterServices);
assert.deepEqual(defaultCenterConfig.rules, config.rules, 'Central deploy config must bundle the Rust WASM core');
assert.equal(
  classifyDeployTarget(buildWranglerConfig({ AIG_BUILD_SHA: 'a'.repeat(40) }, '', 'b'.repeat(32)), root),
  'gateway',
  'The generated production config must deploy the fixed Rust-enabled Gateway without requiring D1',
);
assert.equal(
  Object.keys(defaultCenterConfig.vars).some((name) => /AIG_(?:INFERENCE|PERCEPTION|GENERATION)_(?:ACTIVE|TARGET)/.test(name)),
  false,
);
assert.deepEqual(
  buildWranglerConfig({ AIG_INFERENCE_TARGET: 'ignored-old-selector' }).services,
  expectedCenterServices,
  'legacy deployment selectors must not change the default architecture',
);

assert.equal(buildWranglerConfig({}).observability.traces, undefined, 'tracing remains off by default');
const sampledGateway = buildWranglerConfig({}, '', '', '', '0.05');
assert.deepEqual(sampledGateway.observability.traces, { enabled: true, head_sampling_rate: 0.05 });
assert.deepEqual(buildWranglerConfig({}, '', '', '', '0.05', 'my_trace_sink').observability.traces, {
  enabled: true,
  head_sampling_rate: 0.05,
  destinations: ['my_trace_sink'],
});
assert.throws(() => buildWranglerConfig({}, '', '', '', '', 'my_trace_sink'), /AIG_TRACE_EXPORT_DESTINATION/);
assert.throws(() => buildWranglerConfig({}, '', '', '', '0', 'my_trace_sink'), /AIG_TRACE_EXPORT_DESTINATION/);
assert.throws(() => buildWranglerConfig({}, '', '', '', '0.05', '../malicious'), /AIG_TRACE_EXPORT_DESTINATION/);
assert.equal(sampledGateway.vars.AIG_TRACE_HEAD_SAMPLE_RATE, undefined, 'deployment-only sampling never becomes a Worker variable');
assert.deepEqual(buildWranglerConfig({}, '', '', '', '0').observability.traces, { enabled: false });
assert.deepEqual(buildWranglerConfig({}, '', '', '', '1').observability.traces, { enabled: true, head_sampling_rate: 1 });
for (const invalid of ['-0.1', '1.01', 'NaN', 'Infinity', '5%', '1e-2', 'oops']) {
  assert.throws(() => buildWranglerConfig({}, '', '', '', invalid), /AIG_TRACE_HEAD_SAMPLE_RATE/);
}

assert.deepEqual(defaultCenterConfig.services, expectedCenterServices);

const deployInputs = {
  CLOUDFLARE_API_TOKEN: 'deploy-token',
  CLOUDFLARE_ACCOUNT_ID: 'account-id',
  AIG_PUBLIC_URL: 'https://api.example.test',
  AIG_TIER1_NODES_01: JSON.stringify([
    { id: 'node-1', provider: 'openai', base_url: 'https://provider.example.test/v1', models: { Chat: 'model-1' } },
  ]),
  AIG_AFFINITY_KV_ID: 'affinity-kv-id',
  AIG_INFERENCE_AUTH_KEY: 'local-inference-auth-key-012345678901',
  AIG_PERCEPTION_AUTH_KEY: 'local-perception-auth-key-012345678901',
  AIG_GENERATION_AUTH_KEY: 'local-generation-auth-key-012345678901',
};
const deployPrepared = validateDeploymentInputs(deployInputs);
assert.equal(deployPrepared.config.name, 'ai-gateway');
const remoteSecretNames = [
  { name: 'AIG_ACCESS_KEY_AIR', type: 'secret_text' },
  { name: 'AIG_INFERENCE_AUTH_KEY', type: 'secret_text' },
  { name: 'AIG_PERCEPTION_AUTH_KEY', type: 'secret_text' },
  { name: 'AIG_GENERATION_AUTH_KEY', type: 'secret_text' },
];
assert.equal(validateRemoteSecretInventory(remoteSecretNames, deployPrepared.config).credentialShards, 0);

const retiredGatewayNames = ['AIG_TIER1_CREDENTIALS_01', 'AIG_TIER2_CREDENTIALS_01', 'AIG_TIER3_CREDENTIALS_01', 'AIG_TOKEN_ENCRYPTION_KEY'];
const oldGatewayNames = [...remoteSecretNames, ...[...retiredGatewayNames, 'AIG_EDGE_CACHE_HMAC_KEY'].map((name) => ({ name, type: 'secret_text' }))];
const inheritance = planGatewaySecretInheritance(oldGatewayNames, deployPrepared.config);
assert.deepEqual(inheritance.excluded, retiredGatewayNames);
const retainedNames = [...remoteSecretNames.map(({ name }) => name), 'AIG_EDGE_CACHE_HMAC_KEY'].sort();
assert.deepEqual(
  inheritance.config.unsafe.bindings.map(({ name }) => name),
  retainedNames,
);
const withoutAppKey = oldGatewayNames.filter(({ name }) => name !== 'AIG_ACCESS_KEY_AIR');
assert.throws(() => planGatewaySecretInheritance(withoutAppKey, deployPrepared.config, { pendingCenterAuth: true }), /AIG_ACCESS_KEY_<GROUP>/);
const beforeCenterAuth = oldGatewayNames.filter(({ name }) => !name.endsWith('_AUTH_KEY'));
assert.doesNotThrow(() => planGatewaySecretInheritance(beforeCenterAuth, deployPrepared.config, { pendingCenterAuth: true }));
assert.throws(() => planGatewaySecretInheritance(beforeCenterAuth, deployPrepared.config), /AIG_INFERENCE_AUTH_KEY/);

// Wrangler resolves the entry point relative to the config directory and walks
// upward from there. A temp dir outside the repository breaks that traversal on
// Windows, so keep the throwaway project inside the repository root.
const inheritanceDir = fs.mkdtempSync(path.join(root, '.gateway-inheritance-'));
try {
  const main = path.join(inheritanceDir, 'worker.ts');
  const configPath = path.join(inheritanceDir, 'wrangler.json');
  const uploadPath = path.join(inheritanceDir, 'upload.bin');
  fs.writeFileSync(main, 'export default { fetch() { return new Response("ok"); } };');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      name: 'ai-gateway',
      main: path.basename(main),
      compatibility_date: '2026-08-06',
      keep_vars: false,
      unsafe: inheritance.config.unsafe,
    }),
  );
  const result = spawnSync(
    process.execPath,
    [path.join(root, 'scripts/cloudflare-wrangler.ts'), 'deploy', '--dry-run', '--config', configPath, '--outfile', uploadPath],
    { cwd: root, encoding: 'utf8', timeout: 60000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const body = fs.readFileSync(uploadPath);
  const boundary = body.toString('utf8', 2, body.indexOf('\r\n'));
  const form = await new Response(body, { headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } }).formData();
  const metadata = JSON.parse(form.get('metadata'));
  assert.deepEqual(metadata.keep_bindings, ['secret_key']);
  assert.deepEqual(
    metadata.bindings,
    retainedNames.map((name) => ({ name, type: 'inherit' })),
  );
} finally {
  fs.rmSync(inheritanceDir, { recursive: true, force: true });
}

assert.throws(
  () =>
    validateRemoteSecretInventory(
      remoteSecretNames.filter((secret) => secret.name !== 'AIG_ACCESS_KEY_AIR'),
      deployPrepared.config,
    ),
  /AIG_ACCESS_KEY_<GROUP>/,
);
assert.throws(
  () => validateRemoteSecretInventory([...remoteSecretNames, { name: 'AIG_TIER1_CREDENTIALS_01', type: 'secret_text' }], deployPrepared.config),
  /must not retain upstream Provider credential shards/,
);
assert.throws(
  () => validateRemoteSecretInventory([...remoteSecretNames, { name: 'AIG_ACCESS_KEY_MAX', type: 'plain_text' }], deployPrepared.config),
  /invalid entry/,
);
const generationPrepared = validateDeploymentInputs(deployInputs);
assert.throws(
  () =>
    validateRemoteSecretInventory(
      remoteSecretNames.filter((secret) => secret.name !== 'AIG_GENERATION_AUTH_KEY'),
      generationPrepared.config,
    ),
  /AIG_GENERATION_AUTH_KEY/,
);
assert.throws(
  () =>
    validateRemoteSecretInventory(
      remoteSecretNames.filter((secret) => secret.name !== 'AIG_INFERENCE_AUTH_KEY'),
      generationPrepared.config,
    ),
  /AIG_INFERENCE_AUTH_KEY/,
);
assert.throws(
  () =>
    validateRemoteSecretInventory(
      remoteSecretNames.filter((secret) => secret.name !== 'AIG_PERCEPTION_AUTH_KEY'),
      generationPrepared.config,
    ),
  /AIG_PERCEPTION_AUTH_KEY/,
);
assert.throws(
  () => validateRemoteSecretInventory(remoteSecretNames, { ...buildWranglerConfig({}), services: [] }),
  /All three private center Service Bindings/,
);
assert.doesNotThrow(() => validateDeploymentInputs({ ...deployInputs, AIG_INFERENCE_TARGET: 'stale-value' }));
assert.throws(() => validateDeploymentInputs({ ...deployInputs, AIG_INFERENCE_AUTH_KEY: undefined }), /AIG_INFERENCE_AUTH_KEY Secret is required/);
assert.throws(
  () =>
    validateDeploymentInputs({
      ...deployInputs,
      AIG_TIER2_NODES_01: JSON.stringify([{ id: 'oauth-1', provider: 'anthropic', auth: 'oauth', models: { Chat: 'claude' } }]),
    }),
  /obsolete subscription auth node/,
);
assert.throws(() => validateDeploymentInputs({ ...deployInputs, AIG_TIER3_NODES_01: '[]' }), /Legacy Tier 3/);
assert.throws(
  () => validateRemoteSecretInventory([...remoteSecretNames, { name: 'AIG_TIER3_CREDENTIALS_01', type: 'secret_text' }], deployPrepared.config),
  /Retired Tier 3 or subscriber Secret bindings/,
);

assert.equal(detectRoute('GET', '/health/ready'), 'readiness');
const readinessResult = await preflight(
  new Request('https://gateway.example.test/health/ready'),
  {
    AIG_BUILD_SHA: 'a'.repeat(40),
    AIG_TIER1_NODES_01: '[]',
  },
  {},
);
assert.equal(readinessResult.ok, false);
assert.equal(readinessResult.response.status, 503);
const readinessBody = await readinessResult.response.json();
assert.deepEqual(Object.keys(readinessBody).sort(), ['build', 'degraded', 'ready', 'status']);
assert.equal(readinessBody.build, 'a'.repeat(40));
assert.equal(readinessBody.ready, false);
assert.equal(Object.hasOwn(readinessBody, 'diagnostics'), false);

const diagnosticsEnv = { AIG_ACCESS_KEY_AIR: 'air-key', AIG_DIAGNOSTICS_GROUPS: 'MAX' };
for (const route of ['/health', '/metrics']) {
  const missingKey = await preflight(new Request(`https://gateway.example.test${route}`), diagnosticsEnv, {});
  assert.equal(missingKey.ok, false);
  assert.equal(missingKey.response.status, 401, `${route} remains protected by a gateway access key`);
  const disallowedGroup = await preflight(
    new Request(`https://gateway.example.test${route}`, { headers: { authorization: 'Bearer air-key' } }),
    diagnosticsEnv,
    {},
  );
  assert.equal(disallowedGroup.ok, false);
  assert.equal(disallowedGroup.response.status, 403, `${route} remains governed by AIG_DIAGNOSTICS_GROUPS`);
}

const previousFetch = globalThis.fetch;
const readinessCalls = [];
globalThis.fetch = async (input, init) => {
  readinessCalls.push({ url: String(input), headers: new Headers(init?.headers) });
  return Response.json({ build: 'b'.repeat(40), status: 'ready', ready: true, degraded: false });
};
try {
  assert.equal(await verifyRemote('https://gateway.example.test/', 'b'.repeat(40)), 'b'.repeat(40));
  assert.deepEqual(
    readinessCalls.map((call) => call.url),
    ['https://gateway.example.test/health/ready'],
  );
  assert.equal(readinessCalls[0].headers.has('authorization'), false, 'public readiness uses no application credential');
  globalThis.fetch = async () => Response.json({ build: 'b'.repeat(40), status: 'degraded', ready: true, degraded: true });
  await assert.rejects(verifyRemote('https://gateway.example.test'), /degraded capacity/);
  assert.equal(await verifyRemote('https://gateway.example.test', undefined, { allowDegraded: true }), 'b'.repeat(40));
} finally {
  globalThis.fetch = previousFetch;
}

const probeCalls = [];
const probeFetch = async (input, init) => {
  const authorization = new Headers(init?.headers).get('authorization');
  probeCalls.push({ url: String(input), authorization });
  if (authorization === 'Bearer valid-air-key' || authorization === 'Bearer valid-max-key') {
    return Response.json({ object: 'list', data: [] });
  }
  return Response.json({ error: { message: 'authentication_error' } }, { status: 401 });
};
const probeEnv = {
  AIG_PUBLIC_URL: 'https://gateway.example.test/',
  AIG_ACCESS_KEY_AIR: 'valid-air-key',
  AIG_ACCESS_KEY_MAX: 'valid-max-key',
};
assert.deepEqual(await verifyAccessKeys(probeEnv, probeFetch), { checked: 2 });
assert.deepEqual(
  probeCalls.map((call) => call.url),
  ['https://gateway.example.test/v1/models', 'https://gateway.example.test/v1/models', 'https://gateway.example.test/v1/models'],
);
assert.equal(probeCalls.at(-1)?.authorization, 'Bearer invalid-deploy-probe-key', 'the last probe must be an unknown key');
await assert.rejects(
  () =>
    verifyAccessKeys(probeEnv, async (_input, init) =>
      new Headers(init?.headers).get('authorization') === 'Bearer valid-air-key'
        ? Response.json({}, { status: 401 })
        : Response.json({}, { status: 401 }),
    ),
  /Authenticated probe failed/,
);
await assert.rejects(() => verifyAccessKeys(probeEnv, async () => Response.json({}, { status: 200 })), /unknown Gateway access key must be rejected/);
assert.deepEqual(await verifyAccessKeys({ AIG_PUBLIC_URL: 'https://gateway.example.test' }, probeFetch), { checked: 0 });

assert.ok(deploySecretScope.includes('CLOUDFLARE_ACCOUNT_ID'), 'CLOUDFLARE_ACCOUNT_ID must stay declared for the control-plane alias to inject it');
for (const forbidden of ['AW_CONTROL_TOKEN', 'AW_ADMIN_TOKEN', 'AW_DISPATCH_TOKEN']) {
  assert.equal(deploySecretScope.includes(forbidden), false, `deploy secret scope must not expose ${forbidden}`);
}

const taskSource = JSON.parse(read('.github/task-source.json'));
assert.equal(taskSource.schema_version, '1');
assert.equal(taskSource.push, false);
assert.deepEqual(taskSource.schedules, [
  {
    cron: '15 4 * * *',
    projects: ['model-discovery'],
  },
]);

const modelDiscoveryTask = JSON.parse(read('projects/model-discovery/task.json'));
assert.deepEqual(modelDiscoveryTask, {
  schema_version: '1',
  entrypoint: 'projects/model-discovery/run.sh',
});

const modelDiscoverySecretScope = read('projects/model-discovery/.secrets.allowed')
  .split(/\r?\n/)
  .map((line) => line.replace(/#.*/, '').trim())
  .filter(Boolean);
assert.ok(modelDiscoverySecretScope.length > 0);
assert.ok(modelDiscoverySecretScope.every((name) => /^AIG_TIER[12]_CREDENTIALS_\d{2}$/.test(name)));
for (const forbidden of ['AIG_ACCESS_KEY_AGENT', 'AW_CONTROL_TOKEN', 'AW_ADMIN_TOKEN', 'AW_DISPATCH_TOKEN']) {
  assert.equal(modelDiscoverySecretScope.includes(forbidden), false, `model discovery secret scope must not expose ${forbidden}`);
}
assert.equal(fs.existsSync(path.join(root, '.github', 'workflows', 'model-discovery.yml')), false);

const modelDiscoveryScript = read('projects/model-discovery/run.sh');
assert.match(modelDiscoveryScript, /AW_TASK_STATE_DIR/);
assert.match(modelDiscoveryScript, /provider-discovery\.ts live/);
assert.doesNotMatch(modelDiscoveryScript, /AW_CONTROL_TOKEN|AW_ADMIN_TOKEN|AIG_ACCESS_KEY_AGENT/);

const rootDeployManifest = JSON.parse(read('.github/deploy.json'));
assert.equal(rootDeployManifest.environment, 'production');
for (const item of fs.readdirSync(path.join(root, 'projects'), { withFileTypes: true })) {
  if (!item.isDirectory()) continue;
  for (const marker of ['deploy.json', 'follows.json', 'release.manifest.json']) {
    assert.equal(
      fs.existsSync(path.join(root, 'projects', item.name, marker)),
      false,
      `Mixed root/project manifest is forbidden: projects/${item.name}/${marker}`,
    );
  }
}

const deployScript = read('scripts/deploy.sh');
if (process.platform === 'win32') {
  assert.match(deployScript, /case "\$\{AIG_IS_DEPLOY_ENABLED:-true\}" in[\s\S]*?false\)[\s\S]*?exit 77/);
  assert.match(deployScript, /case "\$\{AIG_IS_DEPLOY_ENABLED:-true\}" in[\s\S]*?\*\)[\s\S]*?exit 64/);
  assert.ok(deployScript.indexOf('case "${AIG_IS_DEPLOY_ENABLED:-true}" in') < deployScript.indexOf('DEPLOY_SOURCE_SHA'));
  console.log('Bash deployment guard execution skipped on Windows; disabled and invalid branches were inspected.');
} else {
  for (const [setting, expectedExit, message] of [
    ['false', 77, /deployment is disabled/],
    ['invalid', 64, /must be true or false/],
  ]) {
    const result = spawnSync('bash', [path.join(root, 'scripts/deploy.sh')], {
      cwd: root,
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, AIG_IS_DEPLOY_ENABLED: setting, DEPLOY_SOURCE_SHA: '' },
    });
    assert.equal(result.error, undefined, 'Disabled deploy must execute Bash without external API access');
    assert.equal(result.status, expectedExit, 'Unexecuted deploy must never return a successful exit status');
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stdout, /Deployment complete|deployment completed/i);
  }
}
assert.match(deployScript, /persistent-deployment\.ts verify-secrets/);
assert.match(deployScript, /sync-runtime-secrets/);
assert.ok(deployScript.indexOf('private-center-config.ts prepare') < deployScript.indexOf('sync_runtime_secrets preflight'));
assert.ok(deployScript.indexOf('sync_runtime_secrets preflight') < deployScript.indexOf('deployment-recovery.ts snapshot'));
assert.ok(deployScript.indexOf('persistent-deployment.ts check-secret-source') < deployScript.indexOf('deployment-recovery.ts snapshot'));
assert.ok(deployScript.indexOf('sync_runtime_secrets reconcile') < deployScript.indexOf('persistent-deployment.ts prepare-publish'));
assert.ok(deployScript.indexOf('deployment-recovery.ts capture-published') < deployScript.indexOf('persistent-deployment.ts verify-secrets'));
assert.match(deployScript, /secret list/);
assert.doesNotMatch(deployScript, /--secrets-file|gateway-secrets\.json/);
assert.match(deployScript, /cloudflare-wrangler\.ts deploy/);
assert.match(deployScript, /cloudflare-wrangler\.ts rollback/);
assert.match(deployScript, /persistent-deployment\.ts health-check/);
assert.match(deployScript, /github-deployment-config\.ts verify-access-keys/);
assert.match(deployScript, /DEPLOY_SOURCE_SHA/);
assert.ok(deployScript.includes('deployment-recovery.ts snapshot'));
assert.ok(deployScript.includes('deployment-recovery.ts capture-published'));
assert.ok(deployScript.includes('deployment-recovery.ts rollback-target'));
assert.ok(deployScript.includes('deployment-recovery.ts verify-restored'));
assert.ok(deployScript.includes('deployment-recovery.ts verify-published'));
assert.match(deployScript, /--message "action-worker:deploy:\$DEPLOY_SOURCE_SHA"/);
assert.match(deployScript, /rollback "\$rollback_version"/);
assert.equal(deployScript.includes('health-check || true'), false);
assert.equal(deployScript.includes('cloudflare-wrangler.ts rollback --config'), false);

const baselineVersion = '11111111-1111-4111-8111-111111111111';
const baselineDeployment = '22222222-2222-4222-8222-222222222222';
const publishedVersion = '33333333-3333-4333-8333-333333333333';
const publishedDeployment = '44444444-4444-4444-8444-444444444444';
const restoredDeployment = '55555555-5555-4555-8555-555555555555';
const unrelatedVersion = '66666666-6666-4666-8666-666666666666';
const knownAccount = 'a'.repeat(32);
const deployedBuild = 'c'.repeat(40);
const activeResponse = (deploymentId, versionId, message = null, percent = 100) => ({
  success: true,
  result: {
    deployments: [
      {
        id: deploymentId,
        versions: [{ percentage: percent, version_id: versionId }],
        annotations: message === null ? {} : { 'workers/message': message },
      },
    ],
  },
});
const baselineActive = parseActiveDeployment(activeResponse(baselineDeployment, baselineVersion));
const publishedActive = parseActiveDeployment(activeResponse(publishedDeployment, publishedVersion, `action-worker:deploy:${deployedBuild}`));
const restoredActive = parseActiveDeployment(activeResponse(restoredDeployment, baselineVersion));
assert.equal(baselineActive.version_id, baselineVersion);
for (const invalid of [
  { success: false, result: { deployments: [] } },
  { success: true, result: { deployments: [] } },
  activeResponse(baselineDeployment, baselineVersion, null, 50),
  {
    success: true,
    result: {
      deployments: [
        {
          id: baselineDeployment,
          versions: [
            { percentage: 50, version_id: baselineVersion },
            { percentage: 50, version_id: publishedVersion },
          ],
        },
      ],
    },
  },
  activeResponse('invalid', baselineVersion),
  activeResponse(baselineDeployment, 'invalid'),
]) {
  assert.throws(() => parseActiveDeployment(invalid), /deployment|version/i);
}
const baselineRecord = establishRecoveryBaseline(baselineActive, knownAccount);
assert.deepEqual(baselineRecord.previous, { deployment_id: baselineDeployment, version_id: baselineVersion });
assert.throws(() => recordPublishedDeployment(baselineRecord, baselineActive, deployedBuild), /not verified/);
assert.throws(() => recordPublishedDeployment(baselineRecord, restoredActive, deployedBuild), /not verified/);
assert.throws(
  () =>
    recordPublishedDeployment(
      baselineRecord,
      parseActiveDeployment(activeResponse(publishedDeployment, publishedVersion, 'different-source')),
      deployedBuild,
    ),
  /not verified/,
);
const withPublished = recordPublishedDeployment(baselineRecord, publishedActive, deployedBuild);
assert.equal(guardedRollbackTarget(withPublished, publishedActive), baselineVersion);
assert.equal(confirmPublishedIdentity(withPublished, publishedActive), undefined);
assert.throws(() => recordPublishedDeployment(withPublished, publishedActive, deployedBuild), /not verified/);
assert.throws(() => guardedRollbackTarget(withPublished, parseActiveDeployment(activeResponse(restoredDeployment, unrelatedVersion))), /drifted/);
assert.throws(() => guardedRollbackTarget(withPublished, baselineActive), /drifted/);
assert.equal(confirmRestoredIdentity(withPublished, restoredActive), undefined);
for (const active of [
  publishedActive,
  parseActiveDeployment(activeResponse(restoredDeployment, unrelatedVersion)),
  { ...restoredActive, deployment_id: publishedDeployment },
]) {
  assert.throws(() => confirmRestoredIdentity(withPublished, active), /has not restored/);
}
let readCalls = 0;
const readOnlyCloudflare = async (url, options) => {
  readCalls += 1;
  assert.equal(String(url), `https://api.cloudflare.com/client/v4/accounts/${knownAccount}/workers/scripts/ai-gateway/deployments?per_page=1&page=1`);
  assert.equal(options?.method, 'GET');
  assert.equal(options?.redirect, 'error');
  assert.equal(options?.headers?.authorization, 'Bearer test-only-worker-inventory-token');
  assert.ok(options?.signal instanceof AbortSignal);
  return Response.json(activeResponse(baselineDeployment, baselineVersion));
};
assert.deepEqual(await fetchActiveDeployment(knownAccount, 'test-only-worker-inventory-token', readOnlyCloudflare), baselineActive);
assert.equal(readCalls, 1);
await assert.rejects(fetchActiveDeployment('wrong', 'not-a-token', readOnlyCloudflare), /account and token/);
assert.equal(readCalls, 1);

assert.doesNotMatch(deployScript, /wrangler@\d+\.\d+\.\d+/);

for (const removedExample of ['config/tier2-nodes.example.json', 'config/node-secrets.example.json', 'config/gateway-secrets.example.json']) {
  assert.equal(fs.existsSync(path.join(root, removedExample)), false, `${removedExample} must stay absent`);
}
const tier1 = parseJsonFile(path.join(root, 'config/tier1-nodes.example.json'));
assertNodesArray(tier1, 'config/tier1-nodes.example.json', 1);
assert.ok(tier1.length >= 2, 'Tier 1 example should demonstrate multiple free-capacity nodes');
for (const n of tier1) {
  for (const required of ['id', 'provider', 'base_url', 'models']) {
    assert.ok(Object.hasOwn(n, required), `Tier 1 example node ${n.id || '?'} must explicitly declare ${required}`);
  }
  assert.equal(Object.hasOwn(n, 'protocol'), false, 'protocol belongs to Provider profile, not node JSON');
  assert.equal(Object.hasOwn(n, 'surfaces'), false, 'surfaces belong to Provider profile, not node JSON');
  assert.equal(Array.isArray(n.models), false, 'models must use current object mapping');
}
const modelsExample = JSON.parse(read('config/models.example.json'));
assert.equal(modelsExample['Code-Max']?.perception_model, 'Omni-Max');
assert.deepEqual(modelsExample['Omni-Max']?.fallback, ['Omni-Pro', 'Omni-Air']);
for (const model of ['Omni-Max', 'Omni-Pro', 'Omni-Air']) {
  assert.equal(modelsExample[model]?.capabilities?.vision, true, `${model} must be declared as vision-capable`);
}
assert.equal(modelsExample['Image-Creator']?.visibility, 'internal');
assert.ok(modelsExample['Image-Creator']?.modalities?.input?.includes('text'));
assert.ok(modelsExample['Image-Creator']?.modalities?.output?.includes('image'));
const policiesExample = JSON.parse(read('config/policies.example.json'));
assert.equal(JSON.stringify(policiesExample).includes('budget_split'), false, 'policy example must not reintroduce alternate tier allocation');
const accessExample = JSON.parse(read('config/access-keys.example.json'));
const groupKeyName = new RegExp(`^AIG_ACCESS_KEY_(${accessGroupPattern})$`);
const groupModelsName = new RegExp(`^AIG_ACCESS_MODELS_(${accessGroupPattern})$`);
assert.ok(Object.keys(accessExample).some((name) => groupKeyName.test(name)));
assert.ok(Object.keys(accessExample).some((name) => groupModelsName.test(name)));
assert.deepEqual(accessExample.AIG_ACCESS_MODELS_AGENT.split(','), ['code-max', 'omni-max', 'omni-pro', 'omni-air', 'image-creator']);

const srcFiles = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(?:js|ts)$/.test(entry.name)) srcFiles.push(full);
  }
}
walk(path.join(root, 'src'));
for (const file of srcFiles) {
  const source = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(source, /\bbudgetSplit\b|\bbudget_split\b/, `${file} must not contain alternate tier-budget config`);
}

assert.equal(DEFAULT_OPTIMAL_VARS.AIG_STREAM_MAX_ATTEMPTS, '8');
assert.equal(DEFAULT_OPTIMAL_VARS.AIG_NONSTREAM_MAX_ATTEMPTS, '8');
assert.equal(DEFAULT_OPTIMAL_VARS.AIG_REQUEST_HEDGE_MAX, '0');
assert.equal(buildWranglerConfig({ AIG_STREAM_MAX_ATTEMPTS: '4' }).vars.AIG_STREAM_MAX_ATTEMPTS, '4');
assert.equal(buildWranglerConfig({}).vars.AIG_STREAM_MAX_ATTEMPTS, '8');
assert.equal(buildWranglerConfig({}).vars.AIG_NONSTREAM_MAX_ATTEMPTS, '8');

const policy = { maxAttempts: 5, tierAttempts: null, tier2DefaultAttempts: 5 };
assert.deepEqual(redistributeUnusedTierAttempts({ 1: 3, 2: 1 }, 1, 2, policy), { 1: 3, 2: 3 });
assert.deepEqual(redistributeUnusedTierAttempts({ 1: 3, 2: 1 }, 2, 2, policy), { 1: 3, 2: 1 });
assert.deepEqual(redistributeUnusedTierAttempts({ 1: 3, 2: 1 }, 1, 2, { maxAttempts: 5, tierAttempts: { tier2: 1 }, tier2DefaultAttempts: 5 }), {
  1: 3,
  2: 1,
});
assert.deepEqual(redistributeUnusedTierAttempts({ 1: 3, 2: 1 }, 1, 0, policy), { 1: 3, 2: 1 });
assert.throws(() => assertNodesArray([{ id: 'sub', provider: 'anthropic', auth: 'oauth', models: {} }], 'tier-2', 2), /obsolete subscription auth/);

const opsKeys = {
  CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
  CLOUDFLARE_API_TOKEN: 'approved-token',
  AIG_INFERENCE_AUTH_KEY: 'i'.repeat(32),
  AIG_PERCEPTION_AUTH_KEY: 'p'.repeat(32),
  AIG_GENERATION_AUTH_KEY: 'g'.repeat(32),
};
const privateConfigurations = Object.fromEntries(
  [
    ['ai-inference-center', [{ id: 'chat-01' }, { id: 'omni-01' }]],
    ['ai-perception-center', [{ id: 'omni-01' }]],
    ['ai-generation-center', [{ id: 'image-01' }]],
  ].map(([name, nodes]) => [name, { name, vars: { AIG_TIER1_NODES_09: JSON.stringify(nodes) } }]),
);
const flatProviderKeys = { ...opsKeys, AIG_TIER1_CREDENTIALS_01: '{"chat-01":"text-key","omni-01":"vision-key","image-01":"image-key"}' };
const secretPlan = buildRuntimeSecretPlan(flatProviderKeys, privateConfigurations);
assert.throws(() => buildRuntimeSecretPlan(opsKeys, privateConfigurations), /ai-inference-center Tier 1 node chat-01.*ai-generation-center/);
assert.throws(
  () => buildRuntimeSecretPlan({ ...flatProviderKeys, AIG_TIER1_CREDENTIALS_02: '{"omni-01":"duplicate-key"}' }, privateConfigurations),
  /node omni-01 is declared more than once/,
);
assert.deepEqual(secretPlan.workers, ['ai-gateway', 'ai-inference-center', 'ai-perception-center', 'ai-generation-center']);
assert.equal(secretPlan.writes.length, 9);
assert.throws(() => buildRuntimeSecretPlan({ ...opsKeys, AIG_INFERENCE_AUTH_KEY: '' }), /AIG_INFERENCE_AUTH_KEY/);
assert.throws(() => buildRuntimeSecretPlan({ ...opsKeys, AIG_PERCEPTION_AUTH_KEY: opsKeys.AIG_INFERENCE_AUTH_KEY }), /must be distinct/);
const mirrored = new Map(secretPlan.workers.map((worker) => [worker, new Map()]));
const methods = [];
const fakeCloudflare = async (url, options) => {
  const worker = String(url).split('/workers/scripts/')[1]?.split('/secrets')[0];
  assert.ok(mirrored.has(worker));
  assert.equal(new Headers(options.headers).get('authorization'), 'Bearer approved-token');
  methods.push(options.method);
  if (options.method === 'GET') {
    return Response.json({ success: true, result: [...mirrored.get(worker).keys()].map((name) => ({ name, type: 'secret_text' })) });
  }
  assert.equal(options.method, 'PATCH');
  const secrets = JSON.parse(options.body).secrets;
  const result = {};
  for (const [name, secret] of Object.entries(secrets)) {
    assert.equal(secret.name, name);
    assert.equal(secret.type, 'secret_text');
    assert.ok(secretPlan.writes.some((item) => item.worker === worker && item.name === name && item.value === secret.text));
    mirrored.get(worker).set(name, secret.text);
    result[name] = { name, type: 'secret_text' };
  }
  return Response.json({ success: true, result });
};
assert.deepEqual(await synchronizeRuntimeSecrets(flatProviderKeys, fakeCloudflare, privateConfigurations), { workers: 4, bindings: 9 });
assert.deepEqual(JSON.parse(mirrored.get('ai-inference-center').get('AIG_TIER1_CREDENTIALS_01')), { 'chat-01': 'text-key', 'omni-01': 'vision-key' });
assert.deepEqual(JSON.parse(mirrored.get('ai-perception-center').get('AIG_TIER1_CREDENTIALS_01')), { 'omni-01': 'vision-key' });
assert.deepEqual(JSON.parse(mirrored.get('ai-generation-center').get('AIG_TIER1_CREDENTIALS_01')), { 'image-01': 'image-key' });
assert.equal(mirrored.get('ai-gateway').has('AIG_TIER1_CREDENTIALS_01'), false);
for (const [worker, name] of [
  ['ai-inference-center', 'AIG_INFERENCE_AUTH_KEY'],
  ['ai-perception-center', 'AIG_PERCEPTION_AUTH_KEY'],
  ['ai-generation-center', 'AIG_GENERATION_AUTH_KEY'],
])
  assert.equal(mirrored.get(worker).get(name), mirrored.get('ai-gateway').get(name));
assert.equal(methods.filter((method) => method === 'PATCH').length, 4);
assert.equal(methods.includes('PUT'), false);
assert.equal(methods.includes('DELETE'), false);
const rejectedMethods = [];
await assert.rejects(
  synchronizeRuntimeSecrets(opsKeys, async (url, options) => {
    rejectedMethods.push(options.method);
    if (String(url).includes('ai-generation-center')) return Response.json({ success: false }, { status: 403 });
    return Response.json({ success: true, result: [] });
  }),
  /refused GET/,
);
assert.deepEqual(rejectedMethods, ['GET', 'GET', 'GET', 'GET'], 'All Workers must be read before any mutation');

console.log('Deployment configuration check passed.');
