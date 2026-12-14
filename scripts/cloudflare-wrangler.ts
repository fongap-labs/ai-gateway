import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeOperatorWranglerConfig, parseWranglerJsonc } from './wrangler-config-loader.ts';
import { classifyDeployTarget } from './wrangler-deploy-guards.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWindows = process.platform === 'win32';
const localWrangler = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const hasLocalWrangler = fs.existsSync(localWrangler);
const npxCliCandidates = [
  process.env.npm_execpath ? path.join(path.dirname(process.env.npm_execpath), 'npx-cli.js') : null,
  path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js'),
].filter(Boolean);
const npxCli = isWindows ? npxCliCandidates.find((candidate) => fs.existsSync(candidate)) : null;
const command = hasLocalWrangler ? process.execPath : npxCli ? process.execPath : isWindows ? 'npx.cmd' : 'npx';
const commandPrefix = hasLocalWrangler ? [localWrangler] : npxCli ? [npxCli] : [];
const passthrough = process.argv.slice(2);
const wranglerVersion = 'wrangler@4.114.0';
const args = hasLocalWrangler ? [...passthrough] : ['--yes', wranglerVersion, ...passthrough];

const operatorConfig = path.join(root, 'wrangler.user.jsonc');
const baseConfig = path.join(root, 'wrangler.jsonc');
const explicitConfigIndex = passthrough.findIndex((a) => a === '-c' || a === '--config');
const explicitConfigEquals = passthrough.find((a) => a.startsWith('--config='));
const hasExplicitConfig = explicitConfigIndex >= 0 || Boolean(explicitConfigEquals);
let generatedConfigPath = null;
const commandName = passthrough[0];
const commandNeedsConfig = !['login', 'whoami'].includes(commandName);
if (!hasExplicitConfig && commandNeedsConfig) {
  const base = parseWranglerJsonc(fs.readFileSync(baseConfig, 'utf8'), 'wrangler.jsonc');
  const operator = fs.existsSync(operatorConfig) ? parseWranglerJsonc(fs.readFileSync(operatorConfig, 'utf8'), 'wrangler.user.jsonc') : {};
  const merged = mergeOperatorWranglerConfig(base, operator);
  if (commandName === 'deploy' && !passthrough.includes('--dry-run')) {
    const sha = localSourceSha();
    merged.vars = { ...(merged.vars || {}), AIG_BUILD_SHA: sha };
  }
  generatedConfigPath = path.join(root, 'wrangler.operator.generated.jsonc');
  fs.writeFileSync(generatedConfigPath, JSON.stringify(merged, null, 2), { mode: 0o600 });
  args.push('-c', path.basename(generatedConfigPath));
}

function runWrangler(wranglerArgs) {
  const result = spawnSync(command, [...commandPrefix, ...wranglerArgs], {
    cwd: root,
    stdio: 'inherit',
    shell: isWindows && !npxCli,
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function localSourceSha() {
  const status = spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root, encoding: 'utf8' });
  if (status.error || status.status !== 0) throw new Error('Could not verify the local Git working tree before deployment.');
  if (status.stdout.trim()) throw new Error('Refusing direct deployment from a working tree with tracked changes. Deploy a clean commit.');
  const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  const sha = revision.stdout?.trim() || '';
  if (revision.error || revision.status !== 0 || !/^[0-9a-f]{40}$/i.test(sha)) {
    throw new Error('Could not resolve the current immutable source SHA.');
  }
  return sha;
}

function selectedConfigPath() {
  if (explicitConfigIndex >= 0) return passthrough[explicitConfigIndex + 1] || null;
  if (explicitConfigEquals) return explicitConfigEquals.slice('--config='.length) || null;
  if (generatedConfigPath) return generatedConfigPath;
  return 'wrangler.jsonc';
}

function databaseNameForBinding(configSource, binding) {
  if (!configSource) return null;
  try {
    const config = JSON.parse(configSource);
    const entry = (config?.d1_databases || []).find((d) => d && d.binding === binding && d.database_name);
    return entry?.database_name || null;
  } catch {
    return null;
  }
}

let resultStatus = 1;
try {
  if (passthrough[0] === 'deploy' && !passthrough.includes('--dry-run')) {
    const configPath = selectedConfigPath();
    const resolvedConfig = configPath && path.resolve(root, configPath);
    const configSource = resolvedConfig && fs.existsSync(resolvedConfig) ? fs.readFileSync(resolvedConfig, 'utf8') : '';
    let config = null;
    try {
      config = parseWranglerJsonc(configSource, configPath || 'Wrangler configuration');
    } catch {}
    const target = classifyDeployTarget(config, root);
    if (!target) {
      console.error('Refusing deploy: unapproved Worker identity, private bindings, or Operations cron state.');
      resultStatus = 1;
    } else {
      const dbName = databaseNameForBinding(configSource, 'TOKEN_STATS_DB');
      if (dbName && target === 'gateway') {
        const migrationArgs = ['--yes', wranglerVersion, 'd1', 'migrations', 'apply', dbName, '--remote', '-c', configPath];
        resultStatus = runWrangler(migrationArgs);
      } else {
        resultStatus = 0;
      }
      if (resultStatus === 0) resultStatus = runWrangler(args);
    }
  } else {
    resultStatus = runWrangler(args);
  }
} finally {
  if (generatedConfigPath && fs.existsSync(generatedConfigPath)) fs.rmSync(generatedConfigPath, { force: true });
}
process.exitCode = resultStatus;
