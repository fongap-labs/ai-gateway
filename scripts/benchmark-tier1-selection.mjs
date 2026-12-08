#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { releaseTier1Slot } from '../src/reliability/tier1-state.ts';

const DEFAULT_NODE_COUNTS = [1, 16, 64, 256];
const DEFAULT_ELIGIBLE_COUNTS = [1];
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
  const source = ref
    ? execFileSync('git', ['show', `${ref}:${SCHEDULER_RELATIVE_PATH}`], {
        cwd: REPOSITORY_ROOT,
        encoding: 'utf8',
      })
    : await readFile(SCHEDULER_PATH, 'utf8');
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

function readPositiveIntegerList(name, fallback, maximum) {
  const prefix = `--${name}=`;
  const value = process.argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length);
  if (value === undefined) return fallback;
  const counts = value.split(',').map((part) => Number(part.trim()));
  if (counts.length === 0 || counts.some((count) => !Number.isSafeInteger(count) || count <= 0 || count > maximum)) {
    throw new Error(`${prefix}<integers> must be a comma-separated list of integers between 1 and ${maximum}`);
  }
  return [...new Set(counts)];
}

function createNodes(count, eligibleCount) {
  return Array.from({ length: count }, (_, index) => ({
    id: `benchmark-${count}-node-${index}`,
    tier: 'tier-1',
    provider: `provider-${index}`,
    protocol: index < eligibleCount ? 'openai' : 'anthropic',
    surfaces: index < eligibleCount ? ['chat_completions'] : ['messages'],
    baseUrl: `https://provider-${index}.example.invalid`,
    credential: 'benchmark-placeholder',
    priority: 0,
    models: { [MODEL]: `physical-model-${index}` },
  }));
}

function selectAndRelease(picker, nodes, req, attempted, eligibleNodeIds) {
  const result = picker(nodes, req, attempted, { now: NOW, rng: () => 0.5 });
  if (!result?.node || !eligibleNodeIds.has(result.node.id)) {
    throw new Error('benchmark selection did not return an eligible Tier 1 node');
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
const nodeCounts = readPositiveIntegerList('node-counts', DEFAULT_NODE_COUNTS, 1024);
const eligibleCounts = readPositiveIntegerList('eligible-counts', DEFAULT_ELIGIBLE_COUNTS, 1024);
const iterations = readPositiveInteger('iterations', DEFAULT_ITERATIONS, 1_000_000);
const sampleCount = readPositiveInteger('samples', DEFAULT_SAMPLES, 31);
const req = { model: MODEL, protocol: 'openai', surface: 'chat_completions', bodyChars: 256, maxOutputTokens: 128 };
const results = [];

for (const nodeCount of nodeCounts) {
  const applicableEligibleCounts = eligibleCounts.filter((count) => count <= nodeCount);
  if (applicableEligibleCounts.length === 0) {
    throw new Error(`--eligible-counts contains no count that fits --node-counts=${nodeCount}`);
  }
  for (const eligibleCount of applicableEligibleCounts) {
    const nodes = createNodes(nodeCount, eligibleCount);
    const eligibleNodeIds = new Set(nodes.slice(0, eligibleCount).map((node) => node.id));
    const attempted = new Set();
    const warmupIterations = Math.min(iterations, 2_000);
    for (let i = 0; i < warmupIterations; i++) {
      selectAndRelease(pickTier1Candidate, nodes, req, attempted, eligibleNodeIds);
    }

    const wallSamples = [];
    const cpuSamples = [];
    for (let sample = 0; sample < sampleCount; sample++) {
      const cpuStart = process.cpuUsage();
      const wallStart = performance.now();
      for (let i = 0; i < iterations; i++) {
        selectAndRelease(pickTier1Candidate, nodes, req, attempted, eligibleNodeIds);
      }
      wallSamples.push(performance.now() - wallStart);
      const cpu = process.cpuUsage(cpuStart);
      cpuSamples.push((cpu.user + cpu.system) / 1_000);
    }

    const wall = summarize(wallSamples);
    const cpu = summarize(cpuSamples);
    results.push({
      configured_nodes: nodeCount,
      eligible_nodes: eligibleCount,
      iterations_per_sample: iterations,
      samples: sampleCount,
      median_wall_ms: Number(wall.median.toFixed(2)),
      wall_ms_range: [Number(wall.min.toFixed(2)), Number(wall.max.toFixed(2))],
      median_cpu_ms: Number(cpu.median.toFixed(2)),
      cpu_ms_range: [Number(cpu.min.toFixed(2)), Number(cpu.max.toFixed(2))],
      median_microseconds_per_selection: Number(((wall.median * 1_000) / iterations).toFixed(2)),
    });
  }
}

console.log(
  JSON.stringify(
    {
      runtime: `node ${process.version}`,
      workload: 'eligible OpenAI Chat nodes; remaining nodes are protocol-incompatible with unique quota domains',
      scheduler_ref: schedulerRef ?? 'working_tree',
      cloudflare_worker_metrics: null,
      results,
    },
    null,
    2,
  ),
);
