import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const WRANGLER_CONFIG_NAMES = Object.freeze(['gateway', 'generation', 'inference', 'operations', 'perception', 'protocol']);

function configMap(kind) {
  return Object.freeze(Object.fromEntries(WRANGLER_CONFIG_NAMES.map((name) => [name, `config/wrangler/${kind}/${name}.jsonc`])));
}

export const WRANGLER_BUILD_CONFIGS = configMap('build');
export const WRANGLER_DEPLOYMENT_CONFIGS = configMap('deployment');
export const WRANGLER_USER_CONFIG = 'config/wrangler/templates/user.jsonc';
export const WRANGLER_USER_TEMPLATE = 'config/wrangler/templates/user.jsonc.example';

function ownedConfig(configs, name) {
  const config = configs[name];
  if (!config) throw new Error(`Unknown Wrangler configuration: ${name}`);
  return config;
}

export function wranglerBuildConfig(name) {
  return ownedConfig(WRANGLER_BUILD_CONFIGS, name);
}

export function wranglerDeploymentConfig(name) {
  return ownedConfig(WRANGLER_DEPLOYMENT_CONFIGS, name);
}

export function resolveRepoPath(relativePath) {
  if (!relativePath || path.isAbsolute(relativePath)) throw new Error('A repository-relative path is required.');
  const resolved = path.resolve(repoRoot, relativePath);
  if (resolved !== repoRoot && !resolved.startsWith(`${repoRoot}${path.sep}`)) {
    throw new Error(`Configuration path escapes the repository: ${relativePath}`);
  }
  return resolved;
}

export function readJsonConfig(relativePath, { stripComments = false } = {}) {
  let source = fs.readFileSync(resolveRepoPath(relativePath), 'utf8');
  if (stripComments) source = source.replace(/^\s*\/\/.*$/gm, '');
  return JSON.parse(source);
}
