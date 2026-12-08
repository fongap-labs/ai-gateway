#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { releaseTier1Slot } from '../src/reliability/tier1-state.ts';

const DEFAULT_NODE_COUNTS = [1, 16, 64, 256];
const DEFAULT_ITERATIONS = 10_000;
const DEFAULT_SAMPLES = 7;
const MODEL = 'benchmark-model';
const NOW = 1_000_000;
const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCHEDULER_RELATIVE_PATH = 'apps/gateway/scheduling/tier1-scheduler.ts';
const SCHEDULER_PATH = join(REPOSITORY_ROOT, SCHEDULER_RELATIVE_PATH);

function readSchedulerRef() {
  const prefix = '--scheduler-ref=';
  const value = process.argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length);
  if (value === undefined) return null;
  if (!/^[0-9a-f]{40}$/.test(value)) throw new Error('--scheduler-ref must be a full lowercase commit SHA');
  return value;
}

async function loadPicker(ref) {
  if (!ref) {
    const current = await import('../apps/gateway/scheduling/tier1-scheduler.ts');
    return current.pickTier1Candidate;
  }

  const source = execFileSync('git', ['show', `${ref}:${SCHEDULER_RELATIVE_PATH}`], {
    cwd: REPOSITORY_ROOT,
    encoding: 'utf8',
  });
  const temporaryPath = join(dirname(SCHEDULER_PATH), `.tier1-scheduler-benchmark-${process.pid}-${randomUUID()}.ts`);
  await writeFile(temporaryPath, source, { encoding: 'utf8', flag: 'wx' });
  try {
    const baseline = await import(pathToFileURL(temporaryPath).href);
    if (typeof baseline.pickTier1Candidate !== 'function') throw new Error('Selected scheduler has no candidate picker');
    return baseline.pickTier1Candidate;
  } finally {
    await unlink(temporaryPath).catch(() => {});
  }
}

function readPositiveInteger(name, fallback, maximum) {
  const prefix = `--${name}=`;
  const value = process.argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length);
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > maximum) {
    throw new Error(`${prefix}<integer> must be between 1 and ${maximum}`);
  }
  return parsed;
}

function readNodeCounts() {
  const prefix = '--node-counts=';
  const value = process.argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length);
  if (value === undefined) return DEFAULT_NODE_COUNTS;
  const counts = value.split(',').map((part) => Number(part.trim()));
  if (counts.length === 0 || counts.some((count) => !Number.isSafeInteger(count) || count <= 0 || count > 1024)) {
    throw new Error('--node-counts must be a comma-separated list of integers between 1 and 1024');
  }
  return [...new Set(counts)];
}

function createNodes(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `benchmark-${count}-node-${index}`,
    tier: 'tier-1',
    provider: `provider-${index}`,
    protocol: index === 0 ? 'openai' : 'anthropic',
    surfaces: index === 0 ? ['chat_completions'] : ['messages'],
    baseUrl: `https://provider-${index}.example.invalid`,
    credential: 'benchmark-placeholder',
    priority: 0,
    models: { [MODEL]: `physical-model-${index}` },
  }));
}

function selectAndRelease(picker, nodes, req, attempted) {
  const result = picker(nodes, req, attempted, { now: NOW, rng: () => 0.5 });
  if (!result?.node || result.node.id !== nodes[0]?.id) {
    throw new Error('benchmark selection did not return the only eligible Tier 1 node');
  }
  releaseTier1Slot(result.node.id, result.releaseToken, 'neutral', 0, NOW);
}

function summarize(samples) {
  const values = [...samples].sort((a, b) => a - b);
  return {
    median: values[Math.floor(values.length / 2)],
    min: values[0],
    max: values[values.length - 1],
  };
}

const schedulerRef = readSchedulerRef();
const pickTier1Candidate = await loadPicker(schedulerRef);
const nodeCounts = readNodeCounts();
const iterations = readPositiveInteger('iterations', DEFAULT_ITERATIONS, 1_000_000);
const sampleCount = readPositiveInteger('samples', DEFAULT_SAMPLES, 31);
const req = { model: MODEL, protocol: 'openai', surface: 'chat_completions', bodyChars: 256, maxOutputTokens: 128 };
const results = [];

for (const nodeCount of nodeCounts) {
  const nodes = createNodes(nodeCount);
  const attempted = new Set();
  const warmupIterations = Math.min(iterations, 2_000);
  for (let i = 0; i < warmupIterations; i++) selectAndRelease(pickTier1Candidate, nodes, req, attempted);

  const wallSamples = [];
  const cpuSamples = [];
  for (let sample = 0; sample < sampleCount; sample++) {
    const cpuStart = process.cpuUsage();
    const wallStart = performance.now();
    for (let i = 0; i < iterations; i++) selectAndRelease(pickTier1Candidate, nodes, req, attempted);
    wallSamples.push(performance.now() - wallStart);
    const cpu = process.cpuUsage(cpuStart);
    cpuSamples.push((cpu.user + cpu.system) / 1_000);
  }

  const wall = summarize(wallSamples);
  const cpu = summarize(cpuSamples);
  results.push({
    configured_nodes: nodeCount,
    eligible_nodes: 1,
    iterations_per_sample: iterations,
    samples: sampleCount,
    median_wall_ms: Number(wall.median.toFixed(2)),
    wall_ms_range: [Number(wall.min.toFixed(2)), Number(wall.max.toFixed(2))],
    median_cpu_ms: Number(cpu.median.toFixed(2)),
    cpu_ms_range: [Number(cpu.min.toFixed(2)), Number(cpu.max.toFixed(2))],
    median_microseconds_per_selection: Number(((wall.median * 1_000) / iterations).toFixed(2)),
  });
}

console.log(
  JSON.stringify(
    {
      runtime: `node ${process.version}`,
      workload: 'one eligible OpenAI Chat node; remaining nodes are protocol-incompatible with unique quota domains',
      scheduler_ref: schedulerRef ?? 'working_tree',
      cloudflare_worker_metrics: null,
      results,
    },
    null,
    2,
  ),
);
