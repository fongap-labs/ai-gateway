#!/usr/bin/env node
import assert from 'node:assert/strict';
import { parseAnthropicRequest as ownedParse } from '../packages/conversion-core/matrix/anthropic.ts';
import { AnthropicStreamDecoder as OwnedDecoder } from '../packages/conversion-core/matrix/anthropic-stream.ts';

const parsed = ownedParse({ model: 'claude-test', max_tokens: 100, messages: [{ role: 'user', content: 'hello' }] });
assert.equal(parsed.request.model, 'claude-test');
assert.ok(parsed.diag);
assert.throws(
  () => ownedParse({ model: 'claude-test', max_tokens: 0, messages: [] }),
  /conversion_not_supported/,
  'invalid max_tokens must be rejected',
);
const decoder = new OwnedDecoder();
assert.deepEqual(decoder.push({ type: 'ping' }).events, []);
assert.equal(decoder.push({ type: 'message_stop' }).terminal, true);
console.log('Inference Anthropic codec ownership, field validation and SSE lifecycle passed.');
