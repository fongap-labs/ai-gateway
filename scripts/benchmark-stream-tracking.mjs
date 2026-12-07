#!/usr/bin/env node
import { trackStreamResponse } from '../src/stream/track.ts';

const encoder = new TextEncoder();
const options = new Map();
for (let index = 2; index < process.argv.length; index += 2) {
  const name = process.argv[index];
  if (!['--samples', '--streams', '--chunk-bytes'].includes(name)) throw new Error(`Unknown option: ${name}`);
  options.set(name, process.argv[index + 1]);
}

function readInteger(name, fallback, min, max) {
  const raw = options.get(name);
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}.`);
  return value;
}

const sampleCount = readInteger('--samples', 7, 3, 30);
const streamCount = readInteger('--streams', 64, 1, 500);
const chunkBytes = readInteger('--chunk-bytes', 4096, 256, 65536);
const text = 'x'.repeat(10_000);
const wire = [
  ...Array.from({ length: 4 }, (_, index) => {
    const data = JSON.stringify({ type: 'response.output_text.delta', sequence_number: index, delta: text });
    return `event: response.output_text.delta\ndata: ${data}\n\n`;
  }),
  `event: response.completed\ndata: ${JSON.stringify({
    type: 'response.completed',
    sequence_number: 4,
    response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 4 } },
  })}\n\n`,
].join('');
const bytes = encoder.encode(wire);

function makeResponse() {
  let offset = 0;
  return new Response(
    new ReadableStream(
      {
        pull(controller) {
          if (offset >= bytes.byteLength) {
            controller.close();
            return;
          }
          const end = Math.min(offset + chunkBytes, bytes.byteLength);
          controller.enqueue(bytes.subarray(offset, end));
          offset = end;
        },
      },
      { highWaterMark: 0 },
    ),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

async function consume(response) {
  const reader = response.body.getReader();
  for (;;) {
    const result = await reader.read();
    if (result.done) return;
  }
}

async function runSample() {
  let decodedBytes = 0;
  let decoderCalls = 0;
  let successes = 0;
  const originalDecode = TextDecoder.prototype.decode;
  TextDecoder.prototype.decode = function (input, ...args) {
    if (input instanceof Uint8Array) decodedBytes += input.byteLength;
    decoderCalls++;
    return originalDecode.call(this, input, ...args);
  };
  const cpuStart = process.cpuUsage();
  const wallStart = performance.now();
  try {
    for (let index = 0; index < streamCount; index++) {
      await consume(
        trackStreamResponse(makeResponse(), {
          protocol: 'openai_responses',
          idleTimeoutMs: 5000,
          onSuccess: () => successes++,
          onFailure() {},
          onNeutral() {},
          interruptionChunk: (_reason, details) => encoder.encode(`data: {"sequence_number":${details?.nextSequenceNumber ?? 0}}\n\n`),
        }),
      );
    }
  } finally {
    TextDecoder.prototype.decode = originalDecode;
  }
  const wallMs = performance.now() - wallStart;
  const cpu = process.cpuUsage(cpuStart);
  if (successes !== streamCount) throw new Error(`Only ${successes}/${streamCount} tracked streams succeeded.`);
  return {
    wall_ms: Number(wallMs.toFixed(2)),
    cpu_ms: Number(((cpu.user + cpu.system) / 1000).toFixed(2)),
    decoded_input_bytes: decodedBytes,
    source_bytes: bytes.byteLength * streamCount,
    decoder_calls: decoderCalls,
    success_count: successes,
  };
}

await runSample();
await runSample();
const samples = [];
for (let index = 0; index < sampleCount; index++) samples.push(await runSample());
const sorted = (key) => samples.map((sample) => sample[key]).sort((left, right) => left - right);
const median = (key) => sorted(key)[Math.floor(samples.length / 2)];
console.log(
  JSON.stringify(
    {
      runtime: `node ${process.version}`,
      workload: { protocol: 'openai_responses', streams_per_sample: streamCount, chunk_bytes: chunkBytes, bytes_per_stream: bytes.byteLength },
      samples: sampleCount,
      median_wall_ms: median('wall_ms'),
      median_cpu_ms: median('cpu_ms'),
      decoded_input_bytes_per_sample: samples[0].decoded_input_bytes,
      source_bytes_per_sample: samples[0].source_bytes,
      decoder_calls_per_sample: samples[0].decoder_calls,
      decoded_to_source_byte_ratio: Number((samples[0].decoded_input_bytes / samples[0].source_bytes).toFixed(2)),
      wall_ms_range: [sorted('wall_ms')[0], sorted('wall_ms').at(-1)],
      cpu_ms_range: [sorted('cpu_ms')[0], sorted('cpu_ms').at(-1)],
      source_streams_successful: samples.every((sample) => sample.success_count === streamCount),
      cloudflare_worker_metrics: null,
    },
    null,
    2,
  ),
);

