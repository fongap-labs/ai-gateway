#!/usr/bin/env node
import assert from 'node:assert/strict';
import { parseChatRequest as ownedParse } from '../packages/conversion-core/matrix/chat.ts';
import { ChatStreamDecoder as OwnedDecoder } from '../packages/conversion-core/matrix/chat-stream.ts';

const parsed = ownedParse({ model: 'test-model', messages: [{ role: 'user', content: 'hello' }] });
assert.equal(typeof parsed.request, 'object');
assert.ok(parsed.diag, 'conversion diagnostics remain available');
assert.throws(
  () => ownedParse({ model: 'test-model', messages: [], unknown_field: true }),
  /conversion_not_supported/,
  'unsupported request fields must still fail closed',
);

const decoder = new OwnedDecoder();
const frame = JSON.stringify({
  id: 'chatcmpl-test',
  object: 'chat.completion.chunk',
  model: 'test-model',
  choices: [{ index: 0, delta: { role: 'assistant', content: 'answer' }, finish_reason: null }],
});
assert.ok(decoder.push(frame).events.some((e) => e.type === 'text' && e.text === 'answer'));
assert.equal(decoder.push('[DONE]').terminal, true);
console.log('Inference Chat codec owner, strict field checks and SSE decode passed.');
