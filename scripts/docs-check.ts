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
check('docs/ has no subdirectories', subdirs.length === 0, subdirs.join(', '));

const allowedRoot = ['README.md', 'AGENTS.md', 'CHANGELOG.md', 'SECURITY.md'];
const rootMds = fs
  .readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
  .map((entry) => entry.name);
check(
  'root holds only the required Markdown entries',
  rootMds.every((name) => allowedRoot.includes(name)),
  rootMds.join(', '),
);

const agents = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
check('AGENTS.md stays within 300 characters', [...agents].length <= 300, `${[...agents].length} characters`);

const linkPattern = /!?(?:\[[^\]]*\])\(([^)]+)\)/g;
const broken = [];
for (const name of ['README.md', 'SECURITY.md', ...expectedDocs.map((doc) => `docs/${doc}`)]) {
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

console.log(`docs-check: ${failed} failed.`);
if (failed > 0) process.exit(1);
