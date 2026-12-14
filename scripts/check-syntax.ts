#!/usr/bin/env node

import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.ts')) out.push(full);
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
      throw new Error(`Hand-written JavaScript must use TypeScript: ${path.relative(root, full)}`);
    }
  }
  return out;
}

const files = [...walk(path.join(root, 'src')), ...walk(path.join(root, 'scripts'))];

for (const file of files) {
  const source = fs.readFileSync(file, 'utf8');
  try {
    stripTypeScriptTypes(source, { mode: 'strip', sourceUrl: file });
  } catch (error) {
    console.error(error);
    throw new Error(`syntax check failed: ${path.relative(root, file)}`);
  }
}
console.log(`TypeScript syntax check passed (${files.length} files).`);
