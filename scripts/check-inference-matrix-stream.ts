#!/usr/bin/env node
import assert from 'node:assert/strict';
import {
  collectMatrixObject as ownedCollect,
  openMatrixStream as ownedStream,
  synthesizeMatrixStreamFromObject as ownedSynthesize,
} from '../apps/inference/conversion/stream.ts';
import {
  collectMatrixObject as oldCollect,
  openMatrixStream as oldStream,
  synthesizeMatrixStreamFromObject as oldSynthesize,
} from '../src/conversion/matrix/pipeline.ts';

assert.strictEqual(oldCollect, ownedCollect);
assert.strictEqual(oldStream, ownedStream);
assert.strictEqual(oldSynthesize, ownedSynthesize);

const encoder = new TextEncoder();
const frames = [
  {
    id: 'cmpl-stream',
    object: 'chat.completion.chunk',
    model: 'test-model',
    choices: [{ index: 0, delta: { role: 'assistant', content: 'hello' }, finish_reason: null }],
  },
  { id: 'cmpl-stream', object: 'chat.completion.chunk', model: 'test-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
].map((part) => `data: ${JSON.stringify(part)}\n\n`);
frames.push('data: [DONE]\n\n');
const lines = frames.join('');
function body() {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(lines));
      controller.close();
    },
  });
}
const streamed = ownedStream(body(), 'openai_chat', 'anthropic', 'reply-fallback', { model: 'test-model' });
const output = await new Response(streamed.clientStream).text();
assert.match(output, /hello/);
assert.ok(streamed.replyIfDone(), 'IR collector must seal on upstream terminal event');
assert.equal(streamed.budgetExceeded(), null);

const assembled = await ownedCollect(body(), 'openai_chat', 'openai_responses', 'reply-fallback');
assert.equal(assembled.object.output[0].content[0].text, 'hello');

async function assertLazyMatrixSynthesis(reply, to) {
  const NativeTextEncoder = globalThis.TextEncoder;
  const originalEncode = NativeTextEncoder.prototype.encode;
  const originalStringify = JSON.stringify;
  let encodeCalls = 0;
  let stringifyCalls = 0;
  NativeTextEncoder.prototype.encode = function (...args) {
    encodeCalls++;
    return originalEncode.apply(this, args);
  };
  JSON.stringify = function (...args) {
    stringifyCalls++;
    return originalStringify.apply(this, args);
  };
  try {
    const synthetic = ownedSynthesize(reply, to);
    assert.equal(encodeCalls, 0, `${to}: synthetic Matrix SSE waits for a downstream pull before encoding`);
    assert.equal(stringifyCalls, 0, `${to}: synthetic Matrix SSE waits for a downstream pull before serializing events`);
    const reader = synthetic.body?.getReader();
    assert.ok(reader);
    assert.equal((await reader.read()).done, false);
    assert.equal(encodeCalls, 1, `${to}: synthetic Matrix SSE encodes only the demanded frame`);
    assert.equal(stringifyCalls, 1, `${to}: synthetic Matrix SSE serializes only the demanded frame`);
    await reader.cancel();
    assert.equal(encodeCalls, 1, `${to}: synthetic Matrix SSE stops encoding after cancellation`);
    assert.equal(stringifyCalls, 1, `${to}: synthetic Matrix SSE stops serializing after cancellation`);
  } finally {
    NativeTextEncoder.prototype.encode = originalEncode;
    JSON.stringify = originalStringify;
  }
}

for (const protocol of ['openai_chat', 'anthropic', 'openai_responses']) {
  await assertLazyMatrixSynthesis({ ...assembled.reply, parts: [] }, protocol);
}

const chatSynthetic = await ownedSynthesize(assembled.reply, 'openai_chat').text();
assert.match(chatSynthetic, /hello/);
assert.match(chatSynthetic, /data: \[DONE\]/);
const synthetic = ownedSynthesize(assembled.reply, 'openai_responses');
assert.match(synthetic.headers.get('content-type') ?? '', /text\/event-stream/);
assert.match(await synthetic.text(), /response\.completed/);
const opaque = {
  ...assembled.reply,
  parts: [
    { type: 'thinking', text: 'untrusted reasoning summary' },
    { type: 'thinking', text: '', sealed: true, data: 'foreign-ciphertext' },
    { type: 'text', text: 'visible answer' },
  ],
};
const anthroSynthetic = await ownedSynthesize(opaque, 'anthropic').text();
assert.match(anthroSynthetic, /visible answer/);
assert.doesNotMatch(anthroSynthetic, /foreign-ciphertext|redacted_thinking|thinking_delta/);
const responsesSynthetic = await ownedSynthesize(opaque, 'openai_responses').text();
assert.doesNotMatch(responsesSynthetic, /foreign-ciphertext|encrypted_content/);

const reasoningFrames = [
  {
    id: 'chat-reasoning',
    model: 'test-model',
    choices: [{ index: 0, delta: { reasoning_content: 'nonportable thoughts', content: 'answer' }, finish_reason: null }],
  },
  { id: 'chat-reasoning', model: 'test-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
].map((frame) => `data: ${JSON.stringify(frame)}\n\n`);
reasoningFrames.push('data: [DONE]\n\n');
const liveReasoning = ownedStream(
  new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(reasoningFrames.join('')));
      controller.close();
    },
  }),
  'openai_chat',
  'anthropic',
  'fallback-reasoning',
  { model: 'test-model' },
);
const reasoningOutput = await new Response(liveReasoning.clientStream).text();
assert.match(reasoningOutput, /answer/);
assert.doesNotMatch(reasoningOutput, /nonportable thoughts|thinking_delta|redacted_thinking/);
console.log('Inference Matrix SSE owner, opaque reasoning isolation, compatibility identity, stream collection and synthetic events passed.');
