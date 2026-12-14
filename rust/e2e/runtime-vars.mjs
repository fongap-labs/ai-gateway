// Validate the documented runtime variable contract and, optionally, a concrete env file.
// Values are never printed; only key names and validation results are shown.
// Run: node rust/e2e/runtime-vars.mjs [--env-file .dev.vars] [--profile p05|p08]
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const repo = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const inventory = JSON.parse(
  readFileSync(`${repo}/operations/rust-runtime-variables.json`, "utf8"),
);
const args = process.argv.slice(2);
const envFileIndex = args.indexOf("--env-file");
const profileIndex = args.indexOf("--profile");
const envFile = envFileIndex >= 0 ? args[envFileIndex + 1] : null;
const profile = profileIndex >= 0 ? args[profileIndex + 1] : null;
const failures = [];
const warnings = [];

const seen = new Set();
const categories = new Set();
for (const category of inventory.categories || []) {
  if (!category.id || categories.has(category.id)) failures.push(`invalid category ${category.id}`);
  categories.add(category.id);
  if (!category.purpose) failures.push(`category ${category.id} missing purpose`);
  for (const variable of category.variables || []) {
    if (!variable.name || seen.has(variable.name)) failures.push(`duplicate variable ${variable.name}`);
    seen.add(variable.name);
    for (const field of ["format", "default", "behavior"]) {
      if (typeof variable[field] !== "string" || variable[field].length === 0) {
        failures.push(`${variable.name} missing ${field}`);
      }
    }
    if (!Array.isArray(variable.scope) || variable.scope.length === 0) {
      failures.push(`${variable.name} missing scope`);
    }
    if (!Array.isArray(variable.required_for) || variable.required_for.length === 0) {
      failures.push(`${variable.name} missing required_for`);
    }
  }
}
if (!Array.isArray(inventory.p05_minimum) || inventory.p05_minimum.length === 0) {
  failures.push("p05_minimum is missing");
}
if (!Array.isArray(inventory.p08_minimum) || inventory.p08_minimum.length === 0) {
  failures.push("p08_minimum is missing");
}

function parseEnvFile(path) {
  const env = {};
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const index = line.indexOf("=");
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    let value = line.slice(index + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateEnv(env, targetProfile) {
  const shardPattern = /^AIG_TIER([12])_(NODES|CREDENTIALS)_(\d{2})$/;
  const invalidShards = Object.keys(env).filter((key) => {
    const match = shardPattern.exec(key);
    return match && !/^(0[1-9]|10)$/.test(match[3]);
  });
  for (const key of invalidShards) failures.push(`${key} uses an invalid shard index (expected 01..10)`);

  const nodeShards = Object.keys(env).filter((key) => /^AIG_TIER1_NODES_(0[1-9]|10)$/.test(key));
  const credentialShards = Object.keys(env).filter((key) =>
    /^AIG_TIER1_CREDENTIALS_(0[1-9]|10)$/.test(key),
  );
  if (nodeShards.length === 0) failures.push("AIG_TIER1_NODES_01..10 is missing");
  if (credentialShards.length === 0) failures.push("AIG_TIER1_CREDENTIALS_01..10 is missing");

  const nodeIds = new Set();
  for (const key of nodeShards) {
    let nodes;
    try {
      nodes = JSON.parse(env[key]);
    } catch {
      failures.push(`${key} is not valid JSON`);
      continue;
    }
    if (!Array.isArray(nodes)) {
      failures.push(`${key} must be a JSON array`);
      continue;
    }
    for (const [index, node] of nodes.entries()) {
      if (!isObject(node)) {
        failures.push(`${key}[${index}] must be an object`);
        continue;
      }
      for (const field of ["id", "provider", "base_url", "models"]) {
        if (!node[field]) failures.push(`${key}[${index}] missing ${field}`);
      }
      if (typeof node.id === "string") nodeIds.add(node.id);
      if (typeof node.base_url === "string" && !node.base_url.startsWith("https://")) {
        if (env.AIG_CAN_USE_HTTP !== "true") {
          failures.push(`${key}[${index}] base_url must use https:// or AIG_CAN_USE_HTTP=true`);
        }
      }
      if (node.models && !isObject(node.models)) failures.push(`${key}[${index}] models must be an object`);
    }
  }

  for (const key of credentialShards) {
    let credentials;
    try {
      credentials = JSON.parse(env[key]);
    } catch {
      failures.push(`${key} is not valid JSON`);
      continue;
    }
    if (!isObject(credentials)) {
      failures.push(`${key} must be a JSON object`);
      continue;
    }
    for (const nodeId of Object.keys(credentials)) {
      if (!nodeIds.has(nodeId)) warnings.push(`${key} references node ${nodeId} not present in Tier 1 nodes`);
    }
  }
  for (const nodeId of nodeIds) {
    const covered = credentialShards.some((key) => {
      try {
        return Object.hasOwn(JSON.parse(env[key]), nodeId);
      } catch {
        return false;
      }
    });
    if (!covered) failures.push(`Tier 1 node ${nodeId} has no credential entry`);
  }

  const groups = ["AIR", "PRO", "MAX", "ULTRA", "AGENT"];
  let accessPairs = 0;
  for (const group of groups) {
    const key = env[`AIG_ACCESS_KEY_${group}`];
    const models = env[`AIG_ACCESS_MODELS_${group}`];
    if (!key && !models) continue;
    accessPairs += 1;
    if (!key) failures.push(`AIG_ACCESS_MODELS_${group} exists without AIG_ACCESS_KEY_${group}`);
    if (!models) failures.push(`AIG_ACCESS_KEY_${group} exists without AIG_ACCESS_MODELS_${group}`);
  }
  if (accessPairs === 0) failures.push("at least one AIG_ACCESS_KEY_* and AIG_ACCESS_MODELS_* pair is required");

  const hmac = env.AIG_EDGE_CACHE_HMAC_KEY;
  if (!hmac) failures.push("AIG_EDGE_CACHE_HMAC_KEY is missing");
  else if (hmac.length < 32) failures.push("AIG_EDGE_CACHE_HMAC_KEY must be at least 32 characters");

  if (!env.AIG_BUILD_SHA) failures.push("AIG_BUILD_SHA is missing");
  else if (targetProfile === "p08" && !/^[0-9a-f]{40}$/i.test(env.AIG_BUILD_SHA)) {
    failures.push("AIG_BUILD_SHA must be a full 40-character SHA for P08");
  }
  if (!env.AIG_DIAGNOSTICS_GROUPS) warnings.push("AIG_DIAGNOSTICS_GROUPS is not set; default MAX,ULTRA applies");

  for (const [key, min, max] of [
    ["AIG_UPSTREAM_HEADER_TIMEOUT_MS", 5_000, 600_000],
    ["AIG_FIRST_EVENT_TIMEOUT_MS", 5_000, 600_000],
    ["AIG_FAILOVER_BUDGET_MS", 1_000, 900_000],
    ["AIG_REQUEST_BODY_MAX_BYTES", 1_024, 33_554_432],
    ["AIG_RATE_LIMIT_COOLDOWN_MS", 1_000, 600_000],
    ["AIG_AUTH_FAILURE_COOLDOWN_MS", 60_000, 604_800_000],
    ["AIG_NONSTREAM_MAX_ATTEMPTS", 1, 8],
    ["AIG_EDGE_CACHE_TTL_SEC", 0, 604_800],
  ]) {
    if (env[key] === undefined) continue;
    const value = Number(env[key]);
    if (!Number.isInteger(value) || value < min || value > max) {
      failures.push(`${key} must be an integer between ${min} and ${max}`);
    }
  }

  if (env.AIG_MODELS_CONFIG) {
    try {
      const models = JSON.parse(env.AIG_MODELS_CONFIG);
      if (!isObject(models)) failures.push("AIG_MODELS_CONFIG must be a JSON object");
    } catch {
      failures.push("AIG_MODELS_CONFIG is not valid JSON");
    }
  }
  if (env.AIG_POLICIES_CONFIG) {
    try {
      const policies = JSON.parse(env.AIG_POLICIES_CONFIG);
      if (!isObject(policies)) failures.push("AIG_POLICIES_CONFIG must be a JSON object");
    } catch {
      failures.push("AIG_POLICIES_CONFIG is not valid JSON");
    }
  }

  if (targetProfile === "p08") {
    if (!env.CLOUDFLARE_API_TOKEN) failures.push("CLOUDFLARE_API_TOKEN is missing");
    if (!env.CLOUDFLARE_ACCOUNT_ID) failures.push("CLOUDFLARE_ACCOUNT_ID is missing");
    if (env.AIG_IS_DEPLOY_ENABLED !== "true") failures.push("AIG_IS_DEPLOY_ENABLED must be true");
    if (!env.AIG_PUBLIC_URL) failures.push("AIG_PUBLIC_URL is missing");
    else if (!/^https:\/\//.test(env.AIG_PUBLIC_URL)) failures.push("AIG_PUBLIC_URL must use https://");
    if (!env.AIG_AFFINITY_KV_ID) failures.push("AIG_AFFINITY_KV_ID is missing");
    if (!env.AIG_INFERENCE_AUTH_KEY) failures.push("AIG_INFERENCE_AUTH_KEY is missing");
    else if (env.AIG_INFERENCE_AUTH_KEY.length < 32) {
      failures.push("AIG_INFERENCE_AUTH_KEY must be at least 32 characters");
    }
    warnings.push("TOKEN_STATS_DB, AIG_INFERENCE_SERVICE and other Service Bindings are bindings, not env-file values");
  }
}

if (envFile) {
  if (!profile) failures.push("--profile p05 or --profile p08 is required with --env-file");
  else {
    try {
      validateEnv(parseEnvFile(envFile), profile);
    } catch (error) {
      failures.push(`cannot read env file: ${error.message}`);
    }
  }
}

if (failures.length > 0) {
  console.error("Rust runtime variable check failed:", failures);
  process.exit(1);
}
console.log(
  `Rust runtime variable contract passed: ${seen.size} documented variables, ${categories.size} categories` +
    (envFile ? `; env profile ${profile} validated without printing values.` : "."),
);
for (const warning of warnings) console.log(`warning: ${warning}`);
