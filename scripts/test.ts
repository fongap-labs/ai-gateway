#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const config = JSON.parse(readFileSync(join(root, '.github', 'test-pack.json'), 'utf8'));
const tier = process.argv[2] ?? 'all';

if (!/^[0-9a-f]{40}$/.test(config.ref)) {
  console.error(`test-pack.json: ref must be a full 40-char commit SHA, got "${config.ref}".`);
  process.exit(64);
}

let workerRoot = process.env.ACTION_WORKER_ROOT;
if (!workerRoot) {
  workerRoot = join(root, '.cache', 'action-worker');
  const git = (...args) => spawnSync('git', args, { stdio: 'inherit' });
  if (!existsSync(workerRoot)) {
    git('clone', '--quiet', 'https://github.com/fongap-labs/action-worker.git', workerRoot);
  }
  git('-C', workerRoot, 'fetch', '--quiet', 'origin', config.ref);
  git('-C', workerRoot, 'checkout', '--quiet', '--detach', 'FETCH_HEAD');
  const actual = spawnSync('git', ['-C', workerRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  if (actual !== config.ref) {
    console.error(`test-pack: fetched HEAD ${actual} does not match pinned SHA ${config.ref}.`);
    process.exit(1);
  }
}

// Git Bash provides the POSIX shell used by the source-owned deploy script on Windows.
const childEnv = { ...process.env };
if (process.platform === 'win32') {
  const gitBashBin = 'C:\\Program Files\\Git\\usr\\bin';
  const gitCmd = 'C:\\Program Files\\Git\\cmd';
  const additions = [gitBashBin, gitCmd].filter((dir) => existsSync(dir));
  if (additions.length) childEnv.PATH = `${additions.join(';')};${childEnv.PATH ?? ''}`;
}
const runner = ['tests/run-pack.mjs', 'tests/run-pack.ts'].map((name) => join(workerRoot, name)).find((path) => existsSync(path));
if (!runner) {
  console.error('action-worker test runner not found in the pinned pack.');
  process.exit(1);
}
const result = spawnSync(process.execPath, [runner, config.pack, root, tier], {
  stdio: 'inherit',
  env: childEnv,
});
process.exit(result.status ?? 1);
