#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0;
function check(label, ok, detail = '') {
  if (ok) console.log(`ok - ${label}`);
  else {
    failed++;
    console.error(`FAIL - ${label}${detail ? `: ${detail}` : ''}`);
  }
}

const expectedDocs = ['architecture.md', 'api.md', 'configuration.md', 'deployment.md'];
const docsEntries = fs.readdirSync(path.join(root, 'docs'), { withFileTypes: true });
const docsFiles = docsEntries.filter((entry) => entry.isFile() && entry.name.endsWith('.md')).map((entry) => entry.name);
const subdirs = docsEntries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
check(
  'docs/ is flat and holds exactly the authoritative documents',
  docsFiles.sort().join(',') === [...expectedDocs].sort().join(','),
  docsFiles.join(', '),
);
// Only the central README display-assets directory may live under docs/; authoritative documents stay flat.
const allowedAssetDirs = ['assets'];
const badSubdirs = subdirs.filter((name) => !allowedAssetDirs.includes(name));
check('docs/ has no subdirectories except display assets', badSubdirs.length === 0, badSubdirs.join(', '));
const assetsDir = path.join(root, 'docs', 'assets');
if (fs.existsSync(assetsDir)) {
  const badAssets = fs
    .readdirSync(assetsDir, { withFileTypes: true })
    .filter((entry) => !entry.isFile() || !entry.name.endsWith('.svg'))
    .map((entry) => entry.name);
  check('docs/assets/ holds only standalone SVG assets', badAssets.length === 0, badAssets.join(', '));
}

// GitHub 与行业惯例的标准文件名；不得用自造名或本地化镜像替代。
const standardRootDocs = ['README.md', 'AGENTS.md', 'CHANGELOG.md', 'SECURITY.md'];
const forbiddenRootDocs = ['SAFETY.md', 'README_ZH.md', 'README_CN.md', 'SECURITY_ZH.md', 'CHANGELOG_ZH.md', 'AGENTS_ZH.md'];
const rootMds = fs
  .readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
  .map((entry) => entry.name);
const badRootDocs = rootMds.filter((name) => !standardRootDocs.includes(name) || forbiddenRootDocs.includes(name));
check('root uses standard names (SECURITY.md, not SAFETY.md; no localized mirrors)', badRootDocs.length === 0, badRootDocs.join(', '));

// 根目录只保留受控基线；构建与中心变体统一放在 config/wrangler/。
const wranglerDir = path.join(root, 'config', 'wrangler');
const rootWranglers = fs
  .readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.startsWith('wrangler.') && entry.name !== 'wrangler.jsonc' && entry.name.endsWith('.jsonc'))
  .map((entry) => entry.name);
check('root holds only wrangler.jsonc as the Wrangler baseline', rootWranglers.length === 0, rootWranglers.join(', '));
const expectedWranglerVariants = [
  'wrangler.gateway-build.jsonc',
  'wrangler.generation-build.jsonc',
  'wrangler.generation-center.jsonc',
  'wrangler.inference-build.jsonc',
  'wrangler.inference-center.jsonc',
  'wrangler.perception-build.jsonc',
  'wrangler.perception-center.jsonc',
  'wrangler.protocol-build.jsonc',
  'wrangler.user.jsonc.example',
];
const variantWranglers = fs
  .readdirSync(wranglerDir, { withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => entry.name);
check(
  'config/wrangler/ holds exactly the authoritative variants',
  variantWranglers.sort().join(',') === [...expectedWranglerVariants].sort().join(','),
  variantWranglers.join(', '),
);

const agents = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
check('AGENTS.md stays within 300 characters', [...agents].length <= 300, `${[...agents].length} characters`);

const linkPattern = /!?(?:\[[^\]]*\])\(([^)]+)\)/g;
const broken = [];
for (const name of ['README.md', 'AGENTS.md', 'CHANGELOG.md', 'SECURITY.md', ...expectedDocs.map((doc) => `docs/${doc}`)]) {
  const file = path.join(root, name);
  const content = fs.readFileSync(file, 'utf8');
  for (const match of content.matchAll(linkPattern)) {
    let target = match[1].trim();
    if (!target || target.startsWith('#') || /^(https?:|mailto:)/i.test(target)) continue;
    if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1);
    target = target.split('#', 1)[0].split('?', 1)[0];
    try {
      target = decodeURIComponent(target);
    } catch {}
    if (!fs.existsSync(path.resolve(path.dirname(file), target))) broken.push(`${name} -> ${target}`);
  }
}
check('internal Markdown links are valid', broken.length === 0, broken.join('; '));

// 脚本中的 docs 引用必须与文档归集同步，避免代码读取已移动的路径。
const scriptDir = path.join(root, 'scripts');
const docRefPattern = /docs\/[a-z0-9/-]+\.md|config\/wrangler\/[a-z0-9.-]+\.jsonc(?:\.example)?/g;
const badScriptRefs = [];
for (const entry of fs.readdirSync(scriptDir, { withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
  const content = fs.readFileSync(path.join(scriptDir, entry.name), 'utf8');
  for (const match of content.matchAll(docRefPattern)) {
    if (!fs.existsSync(path.join(root, match[0]))) badScriptRefs.push(`${entry.name} -> ${match[0]}`);
  }
}
check('scripts reference existing docs and Wrangler configs only', badScriptRefs.length === 0, badScriptRefs.join('; '));

console.log(`docs-check: ${failed} failed.`);
if (failed > 0) process.exit(1);
