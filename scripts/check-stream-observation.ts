#!/usr/bin/env node
import assert from 'node:assert/strict';
import { isResponsesRealOutput } from '../packages/transport/openai-native.ts';
import { synthesizeSseFromCompletion } from '../src/protocol/openai.ts';
import { synthesizeResponsesFromObject } from '../src/protocol/responses/native-stream.ts';
import { synthesizeAnthropicFromMessage } from '../src/stream/anthropic-native.ts';
import { collectOpenAIStreamObject } from '../src/stream/assemble.ts';
import { SseLifecycleObserver } from '../src/stream/sse-lifecycle.ts';
import { relayStreamResponse, trackStreamResponse } from '../src/stream/track.ts';

assert.equal(isResponsesRealOutput({ type: 'response.created', response: { status: 'in_progress' } }), false);
assert.equal(isResponsesRealOutput({ type: 'response.completed', response: { usage: { output_tokens: 0 } } }), false);
assert.equal(isResponsesRealOutput({ type: 'response.output_item.done', item: { type: 'function_call', name: 'run', arguments: '{}' } }), true);
assert.equal(isResponsesRealOutput({ type: 'response.completed', response: { output: [{ type: 'message', content: [{ text: 'done' }] }] } }), true);
assert.equal(isResponsesRealOutput({ type: 'response.function_call_arguments.done', arguments: '{}' }), true);
assert.equal(isResponsesRealOutput({ type: 'response.output_text.done', text: 'done' }), true);
assert.equal(isResponsesRealOutput({ type: 'response.output_item.done', item: { type: 'message', content: [] } }), false);

const encoder = new TextEncoder();
assert.equal(new Response(null).status, 200);
assert.equal(new Response(new ReadableStream()).status, 200);
const previousTextEncoder = Object.getOwnPropertyDescriptor(globalThis, 'TextEncoder');
const NativeTextEncoder = globalThis.TextEncoder;
let streamTextEncoderCreations = 0;
Object.defineProperty(globalThis, 'TextEncoder', {
  configurable: true,
  writable: true,
  value: class extends NativeTextEncoder {
    constructor(...args) {
      super(...args);
      streamTextEncoderCreations++;
    }
  },
});

function chunkedResponse(wire, step = 7) {
  const bytes = encoder.encode(wire);
  let offset = 0;
  return new Response(
    new ReadableStream(
      {
        pull(controller) {
          if (offset >= bytes.byteLength) {
            controller.close();
            return;
          }
          const end = Math.min(bytes.byteLength, offset + step);
          controller.enqueue(bytes.slice(offset, end));
          offset = end;
        },
      },
      { highWaterMark: 0 },
    ),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

function counters() {
  const record = { success: 0, failure: 0, neutral: 0, attempts: [], deliveries: [] };
  return {
    record,
    onSuccess: () => record.success++,
    onFailure: () => record.failure++,
    onNeutral: () => record.neutral++,
    onAttemptUsage: (usage, outcome) => record.attempts.push({ usage, outcome }),
    onUsage: (usage) => record.deliveries.push(usage),
  };
}

async function assertLazySsePull(createResponse, label) {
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
    const response = createResponse();
    assert.equal(encodeCalls, 0, `${label} waits for a downstream pull before encoding`);
    assert.equal(stringifyCalls, 0, `${label} waits for a downstream pull before serializing events`);
    const reader = response.body?.getReader();
    assert.ok(reader);
    assert.equal((await reader.read()).done, false);
    assert.equal(encodeCalls, 1, `${label} encodes only the demanded event`);
    assert.equal(stringifyCalls, 1, `${label} serializes only the demanded event`);
    await reader.cancel();
    assert.equal(encodeCalls, 1, `${label} stops encoding after cancellation`);
    assert.equal(stringifyCalls, 1, `${label} stops serializing after cancellation`);
  } finally {
    NativeTextEncoder.prototype.encode = originalEncode;
    JSON.stringify = originalStringify;
  }
}

const wires = [
  {
    protocol: 'openai_chat',
    wire:
      'data: {"model":"physical","choices":[{"delta":{"content":"你好"}}]}\n\n' +
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
      'data: {"usage":{"prompt_tokens":3,"completion_tokens":7}}\n\n' +
      'data: [DONE]\n\n',
    tokens: 'prompt_tokens',
  },
  {
    protocol: 'openai_responses',
    wire:
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","sequence_number":4,"delta":"你好"}\n\n' +
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":3,"output_tokens":7}}}\n\n',
    tokens: 'input_tokens',
  },
  {
    protocol: 'anthropic',
    wire:
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"你好"}}\n\n' +
      'event: message_delta\ndata: {"type":"message_delta","usage":{"input_tokens":3,"output_tokens":7}}\n\n' +
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    tokens: 'input_tokens',
  },
];

for (const { protocol, wire, tokens } of wires) {
  const callbacks = counters();
  const result = relayStreamResponse(chunkedResponse(wire, 3), {
    protocol,
    idleTimeoutMs: 1000,
    ...callbacks,
  });
  assert.equal(await result.text(), wire, `${protocol}: must preserve exact SSE bytes`);
  assert.equal(callbacks.record.success, 1, `${protocol}: successful terminal marker`);
  assert.equal(callbacks.record.failure, 0);
  assert.equal(callbacks.record.attempts.length, 1, `${protocol}: exactly one physical settlement`);
  assert.equal(callbacks.record.attempts[0].outcome, 'success');
  assert.equal(callbacks.record.deliveries.length, 1);
  assert.equal(callbacks.record.deliveries[0][tokens], 3);
}

{
  const invalidFinalFrames = [
    'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\n',
  ];
  const streamRelays = [trackStreamResponse, relayStreamResponse];
  for (const finalFrame of invalidFinalFrames) {
    for (const relay of streamRelays) {
      const callbacks = counters();
      const streamEndReasons: Array<string | null> = [];
      const wire = `${finalFrame}data: [DONE]\n\n`;
      const tracked = relay(chunkedResponse(wire, 2), {
        protocol: 'openai_chat',
        idleTimeoutMs: 1000,
        onStreamEnd: (_outcome, info) => streamEndReasons.push(info.reason),
        ...callbacks,
      });
      const text = await tracked.text();
      assert.match(text, /data: \[DONE\]/, 'the gateway must preserve upstream bytes after stream commitment');
      assert.doesNotMatch(text, /event: error/, 'the gateway must not append an error after the terminal marker');
      assert.equal(callbacks.record.success, 0);
      assert.equal(callbacks.record.failure, 1, 'DONE without a non-null finish_reason is not a clean completion');
      assert.equal(callbacks.record.attempts[0]?.outcome, 'failure');
      assert.equal(callbacks.record.deliveries.length, 0, 'failed streams do not deliver usage as successful');
      assert.deepEqual(streamEndReasons, ['missing_finish_reason']);
    }
  }
}

{
  const wire = wires.find((entry) => entry.protocol === 'openai_responses').wire;
  const sourceBytes = encoder.encode(wire);
  const originalDecode = TextDecoder.prototype.decode;
  let decodedBytes = 0;
  TextDecoder.prototype.decode = function (input, ...args) {
    if (input instanceof Uint8Array) decodedBytes += input.byteLength;
    return originalDecode.call(this, input, ...args);
  };
  try {
    const callbacks = counters();
    const tracked = trackStreamResponse(chunkedResponse(wire, 3), {
      protocol: 'openai_responses',
      idleTimeoutMs: 1000,
      interruptionChunk: (_reason, details) => encoder.encode(`data: {"sequence_number":${details?.nextSequenceNumber ?? 0}}\n\n`),
      ...callbacks,
    });
    const output = await tracked.arrayBuffer();
    assert.deepEqual(Buffer.from(output), Buffer.from(sourceBytes), 'Responses tracking preserves upstream bytes');
    assert.equal(decodedBytes, sourceBytes.byteLength, 'Responses lifecycle and interruption sequence tracking share one UTF-8 decode');
    assert.equal(callbacks.record.success, 1);
  } finally {
    TextDecoder.prototype.decode = originalDecode;
  }
}

{
  const wire = wires[0].wire;
  const callbacks = counters();
  const result = trackStreamResponse(chunkedResponse(wire, 5), {
    protocol: 'openai_chat',
    idleTimeoutMs: 1000,
    rewriteModel: 'logical',
    ...callbacks,
  });
  const text = await result.text();
  assert.match(text, /"model":"logical"/);
  assert.doesNotMatch(text, /"model":"physical"/);
  assert.match(text, /data: \[DONE\]/);
  assert.equal(callbacks.record.success, 1);
  assert.equal(callbacks.record.deliveries[0].prompt_tokens, 3);
}

{
  const wire =
    'data: {"id":"chatcmpl-assembled","model":"physical","choices":[{"index":0,"delta":{"content":"你好"},"finish_reason":"stop"}]}\n\n' +
    'data: {"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}\n\n' +
    'data: [DONE]\n\n';
  const assembled = await collectOpenAIStreamObject(chunkedResponse(wire, 3), null);
  assert.equal(assembled.choices[0].message.content, '你好');
  assert.equal(assembled.usage.prompt_tokens, 3);
}

await assertLazySsePull(
  () =>
    synthesizeSseFromCompletion(
      { id: 'chat-pull', choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }] },
      {},
      new Request('https://gateway.example/v1/chat/completions'),
    ),
  'synthetic OpenAI Chat SSE',
);
await assertLazySsePull(
  () =>
    synthesizeAnthropicFromMessage({
      id: 'message-pull',
      content: [{ type: 'text', text: 'hello' }],
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  'synthetic Anthropic SSE',
);
const chatSynthetic = await synthesizeSseFromCompletion(
  {
    id: 'chat-complete',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: 'hello',
          reasoning_content: 'thinking',
          tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  },
  {},
  new Request('https://gateway.example/v1/chat/completions'),
);
const chatSyntheticText = await chatSynthetic.text();
assert.match(chatSyntheticText, /"content":"hello"/);
assert.match(chatSyntheticText, /"reasoning_content":"thinking"/);
assert.match(chatSyntheticText, /"tool_calls"/);
assert.match(chatSyntheticText, /"finish_reason":"tool_calls"/);
assert.match(chatSyntheticText, /"prompt_tokens":2/);
assert.match(chatSyntheticText, /data: \[DONE\]/);

{
  const synthetic = synthesizeAnthropicFromMessage({
    id: 'msg-synthetic-encoder',
    model: 'logical',
    content: [{ type: 'text', text: '你好' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 3, output_tokens: 1 },
  });
  const text = await synthetic.text();
  assert.match(text, /event: content_block_delta/);
  assert.match(text, /你好/);
  assert.match(text, /event: message_stop/);
}

await assertLazySsePull(
  () => synthesizeResponsesFromObject({ id: 'resp-pull', status: 'completed', output: [] }, 'logical'),
  'synthetic Responses SSE',
);

{
  const synthetic = synthesizeResponsesFromObject(
    {
      id: 'resp-synthetic-encoder',
      model: 'physical',
      status: 'completed',
      output: [
        { id: 'message-synthetic', type: 'message', content: [{ type: 'output_text', text: 'hello' }] },
        { id: 'reasoning-synthetic', type: 'reasoning', content: [{ text: 'think' }] },
        { id: 'function-synthetic', type: 'function_call', arguments: '{}' },
      ],
    },
    'logical',
  );
  const text = await synthetic.text();
  assert.match(text, /event: response.created/);
  assert.match(text, /"model":"logical"/);
  assert.match(text, /event: response.output_text.delta/);
  assert.match(text, /event: response.reasoning_text.delta/);
  assert.match(text, /event: response.function_call_arguments.delta/);
  assert.match(text, /event: response.completed/);
  const eventPositions = [
    text.indexOf('event: response.created'),
    text.indexOf('event: response.output_text.delta'),
    text.indexOf('event: response.reasoning_text.delta'),
    text.indexOf('event: response.function_call_arguments.delta'),
    text.indexOf('event: response.completed'),
  ];
  assert.equal(
    eventPositions.every((position, index) => index === 0 || position > eventPositions[index - 1]),
    true,
    'synthetic Responses SSE preserves output event order',
  );
  const incomplete = await synthesizeResponsesFromObject({ id: 'resp-incomplete', status: 'incomplete', output: [] }, 'logical').text();
  assert.match(incomplete, /event: response.incomplete/);
  assert.doesNotMatch(incomplete, /event: response.completed/);
}

{
  const callbacks = counters();
  const wire = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n';
  const result = relayStreamResponse(chunkedResponse(wire), {
    protocol: 'openai_chat',
    idleTimeoutMs: 1000,
    ...callbacks,
  });
  assert.equal(await result.text(), wire);
  assert.equal(callbacks.record.success, 0);
  assert.equal(callbacks.record.failure, 1);
  assert.equal(callbacks.record.attempts[0].outcome, 'failure');
  assert.equal(callbacks.record.deliveries.length, 0);
}

{
  const callbacks = counters();
  const wire = 'event: error\ndata: {"type":"error","error":{"message":"upstream failed"}}\n\n';
  const result = relayStreamResponse(chunkedResponse(wire, 2), {
    protocol: 'anthropic',
    idleTimeoutMs: 1000,
    ...callbacks,
  });
  assert.equal(await result.text(), wire);
  assert.equal(callbacks.record.failure, 1);
  assert.equal(callbacks.record.success, 0);
  assert.equal(callbacks.record.attempts[0].outcome, 'failure');
  assert.equal(callbacks.record.deliveries.length, 0);
}

{
  let hasDispatched = false;
  const broken = new Response(
    new ReadableStream(
      {
        pull(controller) {
          if (!hasDispatched) {
            hasDispatched = true;
            controller.enqueue(
              encoder.encode('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","sequence_number":6,"delta":"x"}\n\n'),
            );
          } else {
            controller.error(new Error('upstream interrupted'));
          }
        },
      },
      { highWaterMark: 0 },
    ),
    { headers: { 'content-type': 'text/event-stream' } },
  );
  const callbacks = counters();
  const result = trackStreamResponse(broken, {
    protocol: 'openai_responses',
    idleTimeoutMs: 1000,
    interruptionChunk: (_reason, details) => encoder.encode(`event: error\ndata: {"sequence_number":${String(details?.nextSequenceNumber)}}\n\n`),
    ...callbacks,
  });
  const text = await result.text();
  assert.match(text, /"sequence_number":6/);
  assert.match(text, /event: error\ndata: {"sequence_number":7}/);
  assert.equal(callbacks.record.success, 0);
  assert.equal(callbacks.record.failure, 1);
  assert.equal(callbacks.record.attempts[0].outcome, 'failure');
}
{
  const observer = new SseLifecycleObserver('openai_chat');
  const originalParse = JSON.parse;
  let parses = 0;
  try {
    JSON.parse = (...args) => {
      parses++;
      return originalParse(...args);
    };
    for (let i = 0; i < 4000; i++) {
      observer.push('data: {"object":"chat.completion.chunk","choices":[{"delta":{"content":"x"},"finish_reason":null}],"usage":null}\n\n');
    }
    assert.equal(parses, 0, 'ordinary delta frames must not trigger JSON.parse');
    observer.push('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":3}}\n\n');
    assert.equal(parses, 1, 'terminal and usage frame still parsed exactly once');
    observer.push('data: [DONE]\n\n');
    assert.equal(observer.terminal, 'success');
    assert.equal(observer.usage?.prompt_tokens, 5);
    assert.equal(observer.unsafeToolUse, false);
  } finally {
    JSON.parse = originalParse;
  }
}

assert.equal(streamTextEncoderCreations, 0, 'stream processing reuses stateless UTF-8 encoders across responses');
if (previousTextEncoder) Object.defineProperty(globalThis, 'TextEncoder', previousTextEncoder);
else delete globalThis.TextEncoder;

console.log('Native SSE relay regression checks passed.');
