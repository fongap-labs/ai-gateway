#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import {
  hasAnthropicMessageText,
  hasChatVisionColor,
  hasDirectGeneratedImage,
  hasGeneratedImageDataUri,
  hasResponsesOutputText,
} from './live-gateway-assertions.ts';
import { visionColors } from './live-gateway-vision-fixtures.ts';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGN8JiLCwMDAxMDAwMDAAAANpAESe7q5qgAAAABJRU5ErkJggg==';
const imageFixtures = {
  png,
  jpeg: Buffer.from('\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9', 'binary').toString('base64'),
  webp: Buffer.from('RIFF\x1a\x00\x00\x00WEBPVP8 ', 'binary').toString('base64'),
  gif: Buffer.from('GIF89a\x02\x00\x02\x00\x00\x00', 'binary').toString('base64'),
};
for (const [mime, data] of Object.entries(imageFixtures)) {
  assert.equal(
    hasGeneratedImageDataUri({ choices: [{ message: { content: `![Generated image](data:image/${mime};base64,${data})` } }] }),
    true,
    mime,
  );
}
assert.equal(
  hasGeneratedImageDataUri({ choices: [{ message: { content: `![Generated image](data:image/jpeg;base64,${png})` } }] }),
  false,
  'mismatched MIME type',
);
assert.equal(
  hasGeneratedImageDataUri({ choices: [{ message: { content: '![Generated image](data:image/png;base64,AAAAAAAAAAAAAAAAAAAAAAAA)' } }] }),
  false,
  'valid base64 that is not an image',
);
for (const content of [
  '![Generated image](data:image/svg+xml;base64,AAAA)',
  '![Generated image](data:image/png;base64,AAAA)',
  '![Generated image](https://example.invalid/image.png)',
  '![Generated image](data:image/jpeg;base64,)',
  '![Generated image](data:image/png;base64,INVALID%%%BASE64)',
  'Generated text, not an image.',
  '',
]) {
  assert.equal(hasGeneratedImageDataUri({ choices: [{ message: { content } }] }), false, content);
}
assert.equal(hasGeneratedImageDataUri({ choices: [] }), false);

for (const data of Object.values(imageFixtures)) {
  assert.equal(hasDirectGeneratedImage({ data: [{ b64_json: data }] }), true);
}
for (const reply of [
  {},
  { data: [] },
  { data: [{ b64_json: '' }] },
  { data: [{ b64_json: 'not-image' }] },
  { data: [{ b64_json: 'AAAAAAAAAAAAAAAAAAAAAAAA' }] },
  { data: [{ b64_json: png }, { b64_json: png }] },
]) {
  assert.equal(hasDirectGeneratedImage(reply), false);
}

// Exercise the actual live-check CLI offline: arbitrary strings must not produce a PASS.
const mockFetch = `
  const png = ${JSON.stringify(png)};
  globalThis.fetch = async (url, options) => {
    if (url.hostname !== 'example.invalid') throw new Error('Offline fixture only.');
    const body = JSON.parse(options.body);
    if (url.pathname === '/v1/images/generations') return Response.json({ data: [{ b64_json: process.env.FIXTURE_IMAGE === 'valid' ? png : 'not-image' }] });
    if (url.pathname === '/v1/chat/completions' && body.tools) return Response.json({ choices: [{ message: { content: '![Generated image](data:image/png;base64,' + png + ')' } }] }, { headers: { 'x-gateway-image-tool': 'true' } });
    if (url.pathname === '/v1/chat/completions') return Response.json({ choices: [{ message: { content: 'ok' } }] });
    throw new Error('Unexpected offline fixture route.');
  };
`;
for (const fixture of ['valid', 'invalid']) {
  const run = spawnSync(
    process.execPath,
    [
      '--import',
      `data:text/javascript,${encodeURIComponent(mockFetch)}`,
      fileURLToPath(new URL('./check-live-gateway-capabilities.ts', import.meta.url)),
      '--url',
      'https://example.invalid',
      '--chat-model',
      'fixture',
      '--run-image',
      '--image-model',
      'fixture',
      '--run-direct-image',
    ],
    {
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        AIG_ACCESS_KEY_MAX: 'offline-fixture',
        AIG_ACCESS_KEY_AGENT: 'offline-fixture',
        FIXTURE_IMAGE: fixture,
      },
    },
  );
  assert.equal(run.error, undefined);
  assert.equal(run.status, fixture === 'valid' ? 0 : 1, run.stdout + run.stderr);
  const summary = JSON.parse((fixture === 'valid' ? run.stdout : run.stderr).trim().split('\n').at(-1));
  assert.equal(summary.result, fixture === 'valid' ? 'PASS' : 'FAIL');
  if (fixture === 'invalid') assert.match(summary.message, /generation-direct:.*no supported image data/);
}

const response = {
  object: 'response',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'A square is shown.' }] }],
};
assert.equal(hasResponsesOutputText(response), true);
assert.equal(hasResponsesOutputText({ ...response, output: [{ type: 'message', role: 'assistant', content: [] }] }), false);
assert.equal(hasResponsesOutputText({ output: [{ type: 'function_call', arguments: '{}' }] }), false);
assert.equal(hasResponsesOutputText({ output: [{ type: 'message', role: 'user', content: [{ type: 'output_text', text: 'text' }] }] }), false);
assert.equal(hasResponsesOutputText({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '   ' }] }] }), false);
assert.equal(hasResponsesOutputText({ error: { message: 'upstream unavailable' } }), false);
assert.equal(hasAnthropicMessageText({ content: [{ type: 'text', text: 'ok' }] }), true);
assert.equal(hasAnthropicMessageText({ content: [{ type: 'text', text: '   ' }] }), false);
assert.equal(hasAnthropicMessageText({ content: [{ type: 'tool_use', name: 'search' }] }), false);
assert.equal(hasAnthropicMessageText({ error: { message: 'upstream unavailable' } }), false);
const chatVision = (answer) => ({ choices: [{ message: { content: answer } }] });
assert.equal(hasChatVisionColor(chatVision('RED.'), 'red'), true);
assert.equal(hasChatVisionColor(chatVision('blue'), 'red'), false);
assert.equal(hasChatVisionColor(chatVision('I cannot see the image.'), 'red'), false);
assert.equal(hasChatVisionColor(chatVision('red and blue'), 'red'), false);
assert.equal(hasChatVisionColor(chatVision('red'), 'purple'), false);
assert.equal(hasChatVisionColor({ choices: [] }, 'red'), false);

assert.equal(visionColors.length, 4);
for (const { name, base64 } of visionColors) {
  const imageBytes = Buffer.from(base64, 'base64');
  assert.equal(imageBytes.toString('base64'), base64, `${name} base64`);
  assert.equal(imageBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${name} PNG signature`);
  assert.equal(imageBytes.readUInt32BE(16), 96, `${name} width`);
  assert.equal(imageBytes.readUInt32BE(20), 96, `${name} height`);
  assert.equal(imageBytes[24], 8, `${name} bit depth`);
  assert.equal(imageBytes[25], 2, `${name} RGB color type`);
  const imageData = [];
  let offset = 8;
  let hasSeenEnd = false;
  while (offset < imageBytes.length) {
    assert.ok(offset + 12 <= imageBytes.length, `${name} truncated chunk header`);
    const length = imageBytes.readUInt32BE(offset);
    const type = imageBytes.toString('ascii', offset + 4, offset + 8);
    const end = offset + length + 12;
    assert.ok(end <= imageBytes.length, `${name} truncated ${type} chunk`);
    if (type === 'IDAT') imageData.push(imageBytes.subarray(offset + 8, offset + 8 + length));
    offset = end;
    if (type === 'IEND') {
      hasSeenEnd = true;
      break;
    }
  }
  assert.equal(hasSeenEnd, true, `${name} must end with IEND`);
  assert.equal(offset, imageBytes.length, `${name} unexpected trailing bytes`);
  assert.ok(imageData.length > 0, `${name} missing image data`);
  assert.equal(inflateSync(Buffer.concat(imageData)).length, 96 * (96 * 3 + 1), `${name} invalid PNG pixel data`);
}

console.log('Live Gateway acceptance response contracts passed offline.');
