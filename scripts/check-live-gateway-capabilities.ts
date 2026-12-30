#!/usr/bin/env node
import { randomInt } from 'node:crypto';
import {
  hasAnthropicMessageText,
  hasChatVisionColor,
  hasGeneratedImageBase64,
  hasGeneratedImageDataUri,
  hasResponsesOutputText,
} from './live-gateway-assertions.ts';
import { visionColors } from './live-gateway-vision-fixtures.ts';

const options = {};
const valueOptions = new Set([
  'url',
  'chat-model',
  'responses-model',
  'anthropic-model',
  'vision-model',
  'text-key-group',
  'vision-key-group',
  'failover-model',
  'expect-dispatches',
  'image-model',
]);
for (let index = 2; index < process.argv.length; index++) {
  const arg = process.argv[index];
  if (arg === '--run-image' || arg === '--run-direct-image' || arg === '--run-auto-image' || arg === '--run-delegated-vision') {
    options[arg.slice(2)] = true;
    continue;
  }
  if (!arg?.startsWith('--') || !valueOptions.has(arg.slice(2))) {
    throw new Error(`Unsupported live check option: ${arg || '<argument>'}`);
  }
  if (!process.argv[index + 1] || process.argv[index + 1].startsWith('--')) {
    throw new Error(`Missing value for ${arg}`);
  }
  options[arg.slice(2)] = process.argv[++index];
}
if (!options.url || !options['chat-model']) {
  throw new Error(
    'Usage: node scripts/check-live-gateway-capabilities.ts --url https://gateway.example --chat-model Max [--responses-model Max] [--anthropic-model Max] [--vision-model Omni] [--run-delegated-vision] [--run-image --image-model Image-Creator] [--run-direct-image] [--failover-model Code-Max --expect-dispatches 2]',
  );
}
const base = new URL(options.url);
if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
  throw new Error('--url must be an HTTPS origin with no credentials, path, query or fragment.');
}
if (options['run-direct-image'] && !options['run-image']) throw new Error('--run-direct-image requires --run-image.');
if (options['run-auto-image'] && !options['run-image']) throw new Error('--run-auto-image requires --run-image.');
if (options['run-image'] && !options['image-model']) throw new Error('--run-image requires --image-model.');
const expectedDispatches = Number(options['expect-dispatches'] ?? 0);
if (options['expect-dispatches'] !== undefined) {
  if (!options['failover-model']) throw new Error('--expect-dispatches requires --failover-model.');
  if (!Number.isSafeInteger(expectedDispatches) || expectedDispatches <= 0) {
    throw new Error('--expect-dispatches must be a positive integer.');
  }
}

const visionQuestion =
  'Identify the color of the large square in the attached image. Reply with exactly one lowercase English word: red, blue, green, or yellow.';
function nextVisionChallenge() {
  const selected = visionColors[randomInt(visionColors.length)];
  return { color: selected.name, image: { type: 'image_url', image_url: { url: `data:image/png;base64,${selected.base64}` } } };
}
const results = [];

function keyFor(group) {
  const name = `AIG_ACCESS_KEY_${group}`;
  const key = process.env[name];
  if (!key) throw new Error(`${name} is required for a requested live check (the secret will not be logged).`);
  return key;
}

async function checkedRequest(label, key, route, body, assertion, timeoutMs = 90_000, authHeaders = { authorization: `Bearer ${key}` }) {
  const started = Date.now();
  const response = await fetch(new URL(route, base), {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let json;
  try {
    json = await response.json();
  } catch {
    throw new Error(`${label}: invalid response JSON (status ${response.status})`);
  }
  const summary = {
    check: label,
    status: response.status,
    duration_ms: Date.now() - started,
    request_id: response.headers.get('x-request-id'),
    attempts: response.headers.get('x-gateway-attempts'),
    dispatches: response.headers.get('x-gateway-dispatches'),
    gateway_code: response.headers.get('x-gateway-error-code') ?? json?.error?.details?.gateway_code ?? null,
    failover: response.headers.get('x-gateway-failover'),
  };
  if (!response.ok) throw new Error(`${label}: HTTP ${response.status}, gateway_code=${summary.gateway_code ?? 'unknown'}`);
  try {
    assertion(json, response, summary);
  } catch (error) {
    throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
  results.push(summary);
  console.log(JSON.stringify({ ...summary, result: 'PASS' }));
}
const chat = (model, text) => ({ model, messages: [{ role: 'user', content: text }], stream: false });
const maxGroup = String(options['text-key-group'] || 'MAX').toUpperCase();
const visionGroup = String(options['vision-key-group'] || maxGroup).toUpperCase();
const textKey = keyFor(maxGroup);
try {
  await checkedRequest('text', textKey, '/v1/chat/completions', chat(options['chat-model'], 'Reply exactly: ok'), (reply) => {
    const content = reply?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new Error('Text call did not return Chat completion text.');
  });

  if (options['responses-model']) {
    await checkedRequest(
      'responses',
      textKey,
      '/v1/responses',
      { model: options['responses-model'], input: 'Reply exactly: ok', stream: false },
      (reply) => {
        if (!hasResponsesOutputText(reply)) throw new Error('Responses call did not return assistant output text.');
      },
    );
  }

  if (options['anthropic-model']) {
    await checkedRequest(
      'anthropic-messages',
      textKey,
      '/v1/messages',
      { model: options['anthropic-model'], max_tokens: 64, messages: [{ role: 'user', content: 'Reply exactly: ok' }], stream: false },
      (reply) => {
        if (!hasAnthropicMessageText(reply)) throw new Error('Anthropic Messages call did not return message text.');
      },
      90_000,
      { 'x-api-key': textKey, 'anthropic-version': '2023-06-01' },
    );
  }

  if (options['vision-model']) {
    const visionKey = keyFor(visionGroup);
    const challenge = nextVisionChallenge();
    await checkedRequest(
      'omni-direct',
      visionKey,
      '/v1/chat/completions',
      { model: options['vision-model'], messages: [{ role: 'user', content: [{ type: 'text', text: visionQuestion }, challenge.image] }] },
      (reply) => {
        if (!hasChatVisionColor(reply, challenge.color)) throw new Error('Direct vision did not identify the image color.');
      },
    );
  }
  if (options['run-delegated-vision']) {
    const visionKey = keyFor(visionGroup);
    const challenge = nextVisionChallenge();
    await checkedRequest(
      'text-to-perception',
      visionKey,
      '/v1/chat/completions',
      { model: options['chat-model'], messages: [{ role: 'user', content: [{ type: 'text', text: visionQuestion }, challenge.image] }] },
      (reply) => {
        if (!hasChatVisionColor(reply, challenge.color)) throw new Error('Text-model Perception delegation did not identify the image color.');
      },
    );
  }
  if (options['failover-model']) {
    await checkedRequest(
      'failover',
      textKey,
      '/v1/chat/completions',
      chat(options['failover-model'], 'Reply exactly: ok'),
      (reply, _response, evidence) => {
        const content = reply?.choices?.[0]?.message?.content;
        if (typeof content !== 'string' || !content.trim()) throw new Error('Failover check returned no text.');
        const count = Number(evidence.dispatches);
        if (expectedDispatches && (evidence.failover !== 'true' || !Number.isSafeInteger(count) || count < expectedDispatches)) {
          throw new Error('Failover could not be verified: enable dispatch evidence and use a controlled staging pool with a failing first node.');
        }
      },
    );
  }
  if (options['run-image']) {
    const agentKey = keyFor('AGENT');
    const toolBody = {
      model: options['chat-model'],
      messages: [{ role: 'user', content: 'Draw one small square.' }],
      tools: [{ type: 'function', function: { name: 'generate_image', parameters: { type: 'object', properties: {} } } }],
      tool_choice: { type: 'function', function: { name: 'generate_image' } },
      metadata: { aig_image_model: options['image-model'], aig_image_size: '1024x1024' },
      stream: false,
    };
    await checkedRequest(
      'chat-image-tool',
      agentKey,
      '/v1/chat/completions',
      toolBody,
      (reply, response) => {
        if (response.headers.get('x-gateway-image-tool') !== 'true') throw new Error('Chat request never entered image tool.');
        if (!hasGeneratedImageDataUri(reply)) {
          throw new Error('Chat image tool did not return a supported PNG, JPEG, WebP or GIF data URI.');
        }
      },
      150_000,
    );
    if (options['run-auto-image']) {
      await checkedRequest(
        'chat-auto-image-tool',
        agentKey,
        '/v1/chat/completions',
        { ...toolBody, tool_choice: 'auto' },
        (reply, response) => {
          if (response.headers.get('x-gateway-image-tool') !== 'true') {
            throw new Error('Auto tool selection never executed Generation Center; verify the staging model supports function tools.');
          }
          if (!hasGeneratedImageDataUri(reply)) {
            throw new Error('Automatic Chat image tool returned no supported image data URI.');
          }
        },
        150_000,
      );
    }
    if (options['run-direct-image']) {
      await checkedRequest(
        'generation-direct',
        agentKey,
        '/v1/images/generations',
        { model: options['image-model'], prompt: 'Draw one small square.', size: '1024x1024', n: 1, response_format: 'b64_json' },
        (reply) => {
          if (!hasGeneratedImageBase64(reply?.data?.[0]?.b64_json)) {
            throw new Error('Direct Generation Center returned no supported PNG, JPEG, WebP or GIF image data.');
          }
        },
        150_000,
      );
    }
  }
  console.log(
    JSON.stringify({
      result: 'PASS',
      checks: results.length,
      billable_image_calls: options['run-image'] ? 1 + Number(!!options['run-direct-image']) + Number(!!options['run-auto-image']) : 0,
    }),
  );
} catch (error) {
  console.error(
    JSON.stringify({ result: 'FAIL', message: error instanceof Error ? error.message : String(error), checks_completed: results.length }),
  );
  process.exitCode = 1;
}
