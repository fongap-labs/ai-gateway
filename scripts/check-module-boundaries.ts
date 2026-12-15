#!/usr/bin/env node
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
function walk(folder) {
  if (!existsSync(folder)) return [];
  return readdirSync(folder).flatMap((name) => {
    const target = join(folder, name);
    return statSync(target).isDirectory() ? walk(target) : target.endsWith('.ts') ? [target] : [];
  });
}
const sourceFiles = [...walk(join(root, 'src')), ...walk(join(root, 'apps')), ...walk(join(root, 'packages')), ...walk(join(root, 'operations'))];
const read = (file) => readFileSync(file, 'utf8');
const local = (file) => relative(root, file).replaceAll('\\', '/');

const biomeConfig = read(join(root, 'biome.jsonc'));
for (const glob of ['apps/**/*.ts', 'packages/**/*.ts', 'operations/**/*.ts']) {
  assert.ok(biomeConfig.includes(`"${glob}"`), `Biome must check every extracted runtime module: ${glob}`);
}

// Module boundaries: neutral packages own contracts, apps own their runtime, and operations stay independent.
let checked = 0;
for (const file of [...walk(join(root, 'packages')), ...walk(join(root, 'apps')), ...walk(join(root, 'operations'))]) {
  const name = local(file);
  const imports = [...read(file).matchAll(/(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)];
  for (const [, specifier] of imports) {
    if (!specifier?.startsWith('.')) continue;
    const target = local(resolve(file, '..', specifier));
    if (name.startsWith('packages/')) {
      assert.ok(!target.startsWith('src/') && !target.startsWith('apps/'), `${name} imports implementation: ${target}`);
    }
    if (name.startsWith('apps/')) {
      const ownApp = name.split('/')[1];
      assert.ok(!target.startsWith('apps/') || target.startsWith(`apps/${ownApp}/`), `${name} imports another app: ${target}`);
    }
    if (name.startsWith('apps/') || name.startsWith('operations/')) {
      assert.ok(
        target !== 'src/types/runtime.ts' && target !== 'src/types/cloudflare.ts',
        `${name} must import the shared runtime type contract directly: ${target}`,
      );
    }
    if (name.startsWith('operations/')) {
      assert.ok(!target.startsWith('apps/') && !target.startsWith('src/'), `${name} must depend on owned or neutral modules: ${target}`);
    }
  }
  checked++;
}
assert.ok(checked >= 4, 'Missing independently owned app entrypoints or contracts');
for (const entry of [
  'apps/gateway/index.ts',
  'apps/inference/index.ts',
  'apps/protocol/index.ts',
  'apps/generation/index.ts',
  'operations/index.ts',
]) {
  assert.ok(read(join(root, entry)).includes('packages/contracts/runtime.ts'), `${entry} must depend on the shared runtime type contract`);
}

// Retired subscription/OAuth capabilities must not return through any source path.
for (const obsolete of ['apps/gateway/oauth/routes.ts', 'apps/inference/credentials/resolve.ts', 'src/oauth', 'src/subscription', 'packages/oauth']) {
  assert.ok(!existsSync(join(root, obsolete)), `Retired subscription/OAuth code must stay deleted: ${obsolete}`);
}
for (const file of sourceFiles) {
  assert.doesNotMatch(read(file), /from\s+['"][^'"]*(?:\/oauth\/|\/subscription\/)/, `Retired module import remains in ${local(file)}`);
  assert.doesNotMatch(
    read(file),
    /from\s+['"][^'"]*(?:src\/request\/(?:auth|model-authz|model-fallback|tier-loop|errors|preflight)\.ts|src\/inference\/inference-client-request\.ts|src\/inference\/inference-preflight-client\.ts|src\/inference\/inference-stream-client\.ts|src\/reliability\/center-quota\.ts|src\/reliability\/quota-signal\.ts|src\/generation\/generation-client-request\.ts|src\/conversion\/sse\.ts|src\/types\/cloudflare\.ts|src\/utils\/trim\.ts|src\/transport\/(?:anthropic|openai)\.ts)[^'"]*['"]/,
    `Retired compatibility facade import remains in ${local(file)}`,
  );
}
assert.ok(
  read(join(root, 'apps/gateway/preflight.ts')).includes("pathname.startsWith('/oauth/')"),
  'Retired OAuth routes must fail closed, not fall through',
);

console.log('Module boundaries and retired capability guards passed.');
