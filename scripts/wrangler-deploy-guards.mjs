import path from 'node:path';

const SHA = /^[0-9a-f]{40}$/;
const D1 = /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const NODE_VAR = /^AIG_TIER[12]_NODES_(0[1-9]|10)$/;
const RETIRED = /^(?:AIG_TIER3_|AIG_OAUTH_|AIG_IS_SUBSCRIPTION_ENABLED$|AIG_TOKEN_ENCRYPTION_KEY$)/;
const SECRET_VAR = /(?:^|_)SECRET(?:_|$)|(?:^|_)(?:AUTH|HEALTH)_KEY$|_CREDENTIALS_|^AIG_ACCESS_KEY_|^AIG_EDGE_CACHE_HMAC_KEY$|^CLOUDFLARE_/;
const PROVIDER_CREDENTIAL_VAR = /(?:^|_)(?:API_KEY|API_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|CLIENT_SECRET|PRIVATE_KEY|PASSWORD)(?:_|$)/;

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function noFields(config, fields) {
  return fields.every((field) => !Object.hasOwn(config, field));
}

/**
 * Normalize a configured main entry point to a path relative to the repo root.
 * - absolute  -> relative to root
 * - ../../../... from config/wrangler/{build,deployment}/ -> resolved from that dir
 * - else    -> treat as repo-relative
 */
function normalizeMain(configured, root) {
  if (typeof configured !== 'string') return null;
  const configBase = path.join(root, 'config', 'wrangler', 'deployment');
  const resolved = path.isAbsolute(configured)
    ? path.relative(root, configured)
    : configured.startsWith('../')
      ? path.relative(root, path.resolve(configBase, configured))
      : path.relative(root, path.resolve(root, configured));
  return resolved.split(path.sep).join('/');
}

function matchesEntrypoint(configured, root, relative) {
  return normalizeMain(configured, root) === relative;
}

function privateBase(config) {
  return (
    record(config) &&
    config.workers_dev === false &&
    noFields(config, ['route', 'routes', 'custom_domains', 'services', 'secrets', 'env', 'inherit', 'assets'])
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

function safeOperationsVars(config) {
  const vars = config.vars;
  return record(vars) && Object.keys(vars).length === 1 && typeof vars.AIG_BUILD_SHA === 'string' && SHA.test(vars.AIG_BUILD_SHA);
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

function isPrivateOperations(config, root) {
  const bindings = config?.d1_databases;
  return (
    privateBase(config) &&
    config.name === 'ai-gateway-operations' &&
    matchesEntrypoint(config.main, root, 'operations/standalone.ts') &&
    noFields(config, ['kv_namespaces']) &&
    safeOperationsVars(config) &&
    Array.isArray(config.triggers?.crons) &&
    config.triggers.crons.length === 0 &&
    Array.isArray(bindings) &&
    bindings.length === 1 &&
    record(bindings[0]) &&
    bindings[0].binding === 'TOKEN_STATS_DB' &&
    typeof bindings[0].database_name === 'string' &&
    bindings[0].database_name.length > 0 &&
    typeof bindings[0].database_id === 'string' &&
    D1.test(bindings[0].database_id)
  );
}

function hasUsageD1(config) {
  const databases = config.d1_databases;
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
  if (!record(config) || config.name !== 'ai-gateway' || config.workers_dev !== false || config.keep_vars !== false) {
    return false;
  }
  if (!noFields(config, ['secrets', 'env', 'inherit', 'assets'])) return false;
  const composed = matchesEntrypoint(config.main, root, 'src/index.ts');
  const standalone = matchesEntrypoint(config.main, root, 'apps/gateway/index.ts');
  const cron = config.triggers?.crons;
  if ((!composed && !standalone) || JSON.stringify(cron) !== JSON.stringify(composed ? ['0 3 * * *'] : [])) {
    return false;
  }
  if (!hasUsageD1(config)) return false;
  const kv = config.kv_namespaces;
  if (!Array.isArray(kv) || kv.length !== 1 || kv[0]?.binding !== 'TIER1_AFFINITY' || typeof kv[0]?.id !== 'string' || kv[0].id.length === 0) {
    return false;
  }
  const vars = config.vars;
  if (
    !record(vars) ||
    typeof vars.AIG_BUILD_SHA !== 'string' ||
    !SHA.test(vars.AIG_BUILD_SHA) ||
    vars.AIG_INFERENCE_ACTIVE !== 'true' ||
    vars.AIG_PERCEPTION_ACTIVE !== 'true' ||
    vars.AIG_GENERATION_ACTIVE !== 'true' ||
    Object.keys(vars).some((name) => RETIRED.test(name) || SECRET_VAR.test(name) || PROVIDER_CREDENTIAL_VAR.test(name))
  ) {
    return false;
  }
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
  if (isPrivateOperations(config, root)) return 'operations';
  return null;
}
