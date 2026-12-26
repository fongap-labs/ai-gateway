#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initCore } from '../rust/core.ts';
import { SseLifecycleObserver, type SseProtocol } from '../src/stream/sse-lifecycle.ts';

type Case = { name: string; protocol: SseProtocol; strict?: boolean; text: string; done?: number };

const encoder = new TextEncoder();

const chatPayload = (index: number) =>
  `data: ${JSON.stringify({ id: `cmpl-${index}`, choices: [{ delta: { content: '你好 world'.repeat(4) }, finish_reason: null }], usage: { prompt_tokens: index, completion_tokens: index * 2 } })}\n\n`;

const cases: Case[] = [
  {
    name: 'openai chat with usage and done',
    protocol: 'openai_chat',
    text: `${Array.from({ length: 6 }, (_, index) => chatPayload(index)).join('')}data: [DONE]\n\n`,
  },
  {
    name: 'openai chat crlf frames',
    protocol: 'openai_chat',
    strict: true,
    text: `event: message\r\ndata: {"choices":[{"delta":{"content":"hi"}}]}\r\n\r\ndata: [DONE]\r\n\r\n`,
  },
  {
    name: 'anthropic lifecycle',
    protocol: 'anthropic',
    text: [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"héllo 🌍"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":9}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join(''),
  },
  {
    name: 'responses lifecycle with failure after success',
    protocol: 'openai_responses',
    text: [
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"x"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":3,"output_tokens":4}}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"late"}\n\n',
    ].join(''),
  },
  {
    name: 'malformed json data',
    protocol: 'openai_chat',
    strict: true,
    text: 'data: {"broken":\n\n',
  },
  {
    name: 'truncated without blank line',
    protocol: 'openai_chat',
    text: 'data: {"choices":[{"delta":{"content":"partial"}}]}',
  },
  {
    name: 'tool use payload',
    protocol: 'openai_chat',
    text: 'data: {"choices":[{"delta":{"tool_calls":[{"id":"c1","function":{"name":"f","arguments":"{}"}}]}}]}\n\n',
  },
  {
    name: 'oversized frame line',
    protocol: 'openai_chat',
    text: `data: ${'x'.repeat(70 * 1024)}\n\n`,
  },
  {
    name: 'many small events',
    protocol: 'openai_chat',
    text: `${Array.from({ length: 80 }, (_, index) => `event: tick\ndata: {"i":${index}}\n\n`).join('')}data: [DONE]\n\n`,
  },
];

function observe(testCase: Case, chunkSizes: number[]) {
  const observer = new SseLifecycleObserver(testCase.protocol, { strictDataValidation: testCase.strict === true });
  const bytes = encoder.encode(testCase.text);
  let offset = 0;
  let chunk = 0;
  while (offset < bytes.length) {
    const size = chunkSizes[chunk % chunkSizes.length] as number;
    observer.pushBytes(bytes.subarray(offset, offset + size));
    offset += size;
    chunk++;
  }
  observer.finishBytes();
  return {
    terminal: observer.terminal,
    usage: observer.usage,
    unsafeToolUse: observer.unsafeToolUse,
    observationTruncated: observer.observationTruncated,
    incompleteResponse: observer.incompleteResponse,
    missingFinishReason: observer.missingFinishReason,
    malformedEvent: observer.malformedEvent,
    bytesAfterTerminal: observer.bytesAfterTerminal,
  };
}

const chunkings = [[1_000_000], [1], [3], [7], [64], [1_024], [5, 13, 64, 1, 997]];

// Legacy TypeScript path first: the core is not initialized yet.
const legacyResults = new Map<string, unknown>();
for (const testCase of cases) {
  for (const sizes of chunkings) {
    legacyResults.set(`${testCase.name}|${sizes.join(',')}`, observe(testCase, sizes));
  }
}

const wasm = readFileSync(new URL('../rust/wasm/ai-gateway-worker.wasm', import.meta.url));
await initCore(await WebAssembly.compile(wasm));

let compared = 0;
for (const testCase of cases) {
  for (const sizes of chunkings) {
    const key = `${testCase.name}|${sizes.join(',')}`;
    const rustResult = observe(testCase, sizes);
    assert.deepEqual(rustResult, legacyResults.get(key), key);
    compared++;
  }
}

console.log(`SSE batch scan equivalence passed: ${compared} case/chunking pairs match the TypeScript path.`);
