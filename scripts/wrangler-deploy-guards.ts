import path from 'node:path';

const SHA = /^[0-9a-f]{40}$/;
const D1 = /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const NODE_VAR = /^AIG_TIER[12]_NODES_(0[1-9]|10)$/;
const RETIRED = /^(?:AIG_TIER3_|AIG_OAUTH_|AIG_IS_SUBSCRIPTION_ENABLED$|AIG_TOKEN_ENCRYPTION_KEY$)/;
const SECRET_VAR = /(?:^|_)SECRET(?:_|$)|(?:^|_)(?:AUTH|HEALTH)_KEY$|_CREDENTIALS_|^AIG_ACCESS_KEY_|^AIG_EDGE_CACHE_HMAC_KEY$|^CLOUDFLARE_/;
const PROVIDER_CREDENTIAL_VAR = /(?:^|_)(?:API_KEY|API_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|CLIENT_SECRET|PRIVATE_KEY|PASSWORD)(?:_|$)/;
const CENTER_MODE_VAR = /^AIG_(?:INFERENCE|PERCEPTION|GENERATION)_(?:ACTIVE|TARGET)$/;

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function noFields(config, fields) {
  return fields.every((field) => !Object.hasOwn(config, field));
}

function matchesEntrypoint(configured, root, relative) {
  if (typeof configured !== 'string') return false;
  const target = path.resolve(root, relative);
  // 根目录基线使用仓库相对入口；config/wrangler/ 变体相对自身目录解析。
  return path.resolve(root, configured) === target || path.resolve(root, 'config/wrangler', configured) === target;
}

function privateBase(config) {
  return (
    record(config) && config.workers_dev === false && noFields(config, ['route', 'routes', 'custom_domains', 'services', 'secrets', 'env', 'assets'])
  );
}

function safeCenterVars(config) {
  const vars = config.vars;
  return (
    record(vars) &&
    typeof vars.AIG_BUILD_SHA === 'string' &&
    SHA.test(vars.AIG_BUILD_SHA) &&
    typeof vars.AIG_MODELS_CONFIG === 'string' &&
    (vars.AIG_POLICIES_CONFIG === undefined || typeof vars.AIG_POLICIES_CONFIG === 'string') &&
    Object.keys(vars).some((name) => NODE_VAR.test(name)) &&
    Object.keys(vars).every((name) => !RETIRED.test(name) && !SECRET_VAR.test(name) && !PROVIDER_CREDENTIAL_VAR.test(name))
  );
}

function isPrivateInference(config, root) {
  return (
    privateBase(config) &&
    config.name === 'ai-inference-center' &&
    matchesEntrypoint(config.main, root, 'src/inference/inference-center-entry.ts') &&
    config.keep_vars === false &&
    noFields(config, ['triggers', 'kv_namespaces']) &&
    safeCenterVars(config)
  );
}

function isPrivateGeneration(config, root) {
  return (
    privateBase(config) &&
    config.name === 'ai-generation-center' &&
    matchesEntrypoint(config.main, root, 'src/generation/generation-center-entry.ts') &&
    config.keep_vars === false &&
    noFields(config, ['triggers', 'kv_namespaces', 'd1_databases']) &&
    safeCenterVars(config)
  );
}

function isPrivatePerception(config, root) {
  return (
    privateBase(config) &&
    config.name === 'ai-perception-center' &&
    matchesEntrypoint(config.main, root, 'apps/perception/index.ts') &&
    config.keep_vars === false &&
    noFields(config, ['triggers', 'kv_namespaces', 'd1_databases']) &&
    safeCenterVars(config)
  );
}

function hasOptionalUsageD1(config) {
  const databases = config.d1_databases;
  if (databases === undefined) return true;
  return (
    Array.isArray(databases) &&
    databases.length === 1 &&
    record(databases[0]) &&
    databases[0].binding === 'TOKEN_STATS_DB' &&
    typeof databases[0].database_name === 'string' &&
    databases[0].database_name.length > 0 &&
    typeof databases[0].database_id === 'string' &&
    D1.test(databases[0].database_id)
  );
}

function isGateway(config, root) {
  if (!record(config) || config.name !== 'ai-gateway' || config.workers_dev !== false || typeof config.keep_vars !== 'boolean') {
    return false;
  }
  if (!noFields(config, ['secrets', 'env', 'assets'])) return false;
  const composed = config.main === 'src/index.ts' || config.main === path.join(root, 'src/index.ts');
  const cron = config.triggers?.crons;
  if (!composed || JSON.stringify(cron) !== JSON.stringify(['0 3 * * *'])) {
    return false;
  }
  if (!hasOptionalUsageD1(config)) return false;
  const kv = config.kv_namespaces;
  if (!Array.isArray(kv) || kv.length !== 1 || kv[0]?.binding !== 'TIER1_AFFINITY' || typeof kv[0]?.id !== 'string' || kv[0].id.length === 0) {
    return false;
  }
  const vars = config.vars;
  if (
    !record(vars) ||
    typeof vars.AIG_BUILD_SHA !== 'string' ||
    !SHA.test(vars.AIG_BUILD_SHA) ||
    Object.keys(vars).some((name) => RETIRED.test(name) || SECRET_VAR.test(name) || PROVIDER_CREDENTIAL_VAR.test(name) || CENTER_MODE_VAR.test(name))
  ) {
    return false;
  }
  const wasmRule = { type: 'CompiledWasm', globs: ['rust/wasm/*.wasm'], fallthrough: true };
  if (!Array.isArray(config.rules) || !config.rules.some((rule) => JSON.stringify(rule) === JSON.stringify(wasmRule))) return false;
  return (
    JSON.stringify(config.services) ===
    JSON.stringify([
      { binding: 'AIG_INFERENCE_SERVICE', service: 'ai-inference-center' },
      { binding: 'AIG_PERCEPTION_SERVICE', service: 'ai-perception-center' },
      { binding: 'AIG_GENERATION_SERVICE', service: 'ai-generation-center' },
    ])
  );
}

export function classifyDeployTarget(config, root) {
  if (isGateway(config, root)) return 'gateway';
  if (isPrivateInference(config, root)) return 'inference';
  if (isPrivatePerception(config, root)) return 'perception';
  if (isPrivateGeneration(config, root)) return 'generation';
  return null;
}
