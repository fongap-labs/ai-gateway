#!/usr/bin/env node
/**
 * Directory structure governance check
 * Ensures root directory only contains necessary entry points,
 * configurations are centralized, and no stale/duplicate files exist.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WRANGLER_BUILD_CONFIGS, WRANGLER_CONFIG_NAMES, WRANGLER_DEPLOYMENT_CONFIGS, WRANGLER_USER_TEMPLATE } from './config-paths.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
let failed = 0;
const details = [];

function check(label, ok, detail = '') {
  if (ok) {
    passed++;
    console.log(`ok - ${label}`);
  } else {
    failed++;
    console.error(`FAIL - ${label}${detail ? `: ${detail}` : ''}`);
    details.push({ label, detail });
  }
}

// 1. Root directory allowed files only
const ALLOWED_ROOT_FILES = new Set([
  '.editorconfig',
  '.gitattributes',
  '.gitignore',
  'AGENTS.md',
  'biome.jsonc',
  'CHANGELOG.md',
  'CLAUDE.md',
  'CONTRIBUTING.md',
  'LICENSE',
  'NOTICE',
  'package-lock.json',
  'package.json',
  'README.md',
  'SECURITY.md',
  'tsconfig.json',
  '.dev.vars.example',
]);

const rootEntries = fs.readdirSync(root, { withFileTypes: true });
const rootFiles = rootEntries.filter((e) => e.isFile()).map((e) => e.name);
const unexpected = rootFiles.filter((f) => !ALLOWED_ROOT_FILES.has(f));
check('Root directory has no stray files', unexpected.length === 0, unexpected.join(', '));

// 2. Legacy wrangler configs must not exist at root
const oldWranglerPatterns = [
  'wrangler.gateway-build.jsonc',
  'wrangler.generation-build.jsonc',
  'wrangler.inference-build.jsonc',
  'wrangler.operations-build.jsonc',
  'wrangler.perception-build.jsonc',
  'wrangler.protocol-build.jsonc',
  'wrangler.generation-center.jsonc',
  'wrangler.inference-center.jsonc',
  'wrangler.perception-center.jsonc',
  'wrangler.protocol-center.jsonc',
  'wrangler.operations.jsonc',
  'wrangler.user.jsonc.example',
  'wrangler.jsonc',
];
const oldAtRoot = rootFiles.filter((f) => oldWranglerPatterns.includes(f));
check('No legacy wrangler configs at root', oldAtRoot.length === 0, oldAtRoot.join(', '));

// 3. config/wrangler directory structure present
const expectedWranglerDirs = ['config/wrangler/build', 'config/wrangler/deployment', 'config/wrangler/templates'];
for (const d of expectedWranglerDirs) {
  check(`Directory exists: ${d}`, fs.existsSync(path.join(root, d)) && fs.statSync(path.join(root, d)).isDirectory());
}

// 4. All build and deployment configs present
const buildConfigs = WRANGLER_CONFIG_NAMES;
for (const name of buildConfigs) {
  check(`Build config: config/wrangler/build/${name}.jsonc`, fs.existsSync(path.join(root, WRANGLER_BUILD_CONFIGS[name])));
}
const deployConfigs = ['gateway', 'generation', 'inference', 'operations', 'perception', 'protocol'];
for (const name of deployConfigs) {
  check(`Deployment config: config/wrangler/deployment/${name}.jsonc`, fs.existsSync(path.join(root, WRANGLER_DEPLOYMENT_CONFIGS[name])));
}
check('User template: config/wrangler/templates/user.jsonc.example', fs.existsSync(path.join(root, WRANGLER_USER_TEMPLATE)));

// 5. Build configs must not contain production deployment fields
const BUILD_FORBIDDEN_KEYS = [
  'triggers',
  'routes',
  'route',
  'custom_domains',
  'services',
  'vars',
  'secrets',
  'kv_namespaces',
  'd1_databases',
  'inherit',
];
for (const name of buildConfigs) {
  const p = path.join(root, WRANGLER_BUILD_CONFIGS[name]);
  const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
  const bad = BUILD_FORBIDDEN_KEYS.filter((k) => Object.hasOwn(cfg, k));
  check(`Build config ${name} has no production fields`, bad.length === 0, bad.join(', '));
}

// 6. Deployment configs must be valid JSONC
for (const name of deployConfigs) {
  const p = path.join(root, WRANGLER_DEPLOYMENT_CONFIGS[name]);
  let ok = true;
  try {
    JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    ok = false;
  }
  check(`Deployment config ${name} parses as JSON`, ok);
}

// 7. All --config references in package.json scripts must exist
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const scriptRefs = new Set();
for (const [, cmd] of Object.entries(pkg.scripts)) {
  if (typeof cmd === 'string') {
    const matches = cmd.match(/--config\s+([^\s]+)/g);
    if (matches) {
      for (const m of matches) {
        const p = m.replace(/^--config\s+/, '');
        if (p.startsWith('config/')) scriptRefs.add(p);
      }
    }
  }
}
for (const ref of scriptRefs) {
  check(`Script config reference exists: ${ref}`, fs.existsSync(path.join(root, ref)));
}

// 8. AGENTS.md references the moved agent context
const agentsPath = path.join(root, 'AGENTS.md');
const agentsText = fs.readFileSync(agentsPath, 'utf8');
const acMatch = agentsText.match(/docs\/governance\/agent-context\.md/);
check('AGENTS.md references docs/governance/agent-context.md', Boolean(acMatch), agentsText.slice(0, 200));

// 9. README.md links to the moved user template
const readmePath = path.join(root, 'README.md');
const readmeText = fs.readFileSync(readmePath, 'utf8');
const rmMatch = readmeText.match(/config\/wrangler\/templates\/user\.jsonc\.example/);
check('README.md links config/wrangler/templates/user.jsonc.example', Boolean(rmMatch));

// 10. No local secret or generated config files committed
const forbiddenPatterns = ['wrangler.user.jsonc', '.dev.vars', '.env', 'secrets', '.local', '.log'];
const allFiles = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!['.git', 'node_modules', '.wrangler', '.wrangler-dry-run', '.cache'].includes(entry.name)) walk(full);
    } else {
      allFiles.push(full);
    }
  }
}
walk(root);
const suspicious = allFiles.filter((f) => {
  const base = path.basename(f);
  return forbiddenPatterns.some((p) => base.startsWith(p) || base.endsWith(p)) && !base.endsWith('.example');
});
check('No local secrets or generated configs committed', suspicious.length === 0, suspicious.map((p) => path.relative(root, p)).join(', '));

// Summary
console.log(`\n=== ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
