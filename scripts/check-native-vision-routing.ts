#!/usr/bin/env node
import assert from 'node:assert/strict';
import { handleRequest } from '../apps/gateway/request-handler.ts';
import { handleInferenceCenterRequest } from '../apps/inference/index.ts';
import { handlePerceptionCenterRequest } from '../apps/perception/index.ts';
import { handleProtocolCenterRequest } from '../apps/protocol/index.ts';
import { getModelsConfigDiagnostics, loadModelsConfig } from '../packages/config-core/models.ts';
import { recordTier1Ttft } from '../src/reliability/tier1-state.ts';

const textModel = 'Code-Max';
const visionModel = 'Omni-Max';
const key = 'local-vision-native-regression-key';
const imageUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGN8JiLCwMDAxMDAwMDAAAANpAESe7q5qgAAAABJRU5ErkJggg==';
const image = { type: 'image_url', image_url: { url: imageUrl } };
const ctx = { waitUntil() {}, passThroughOnException() {} };

function requestFor(route, model, stream = false) {
  const body =
    route === 'chat'
      ? { model, messages: [{ role: 'user', content: [{ type: 'text', text: 'What is shown?' }, image] }], stream }
      : route === 'responses'
        ? {
            model,
            input: [
              {
                role: 'user',
                content: [
                  { type: 'input_text', text: 'What is shown?' },
                  { type: 'input_image', image_url: imageUrl },
                ],
              },
            ],
            stream,
          }
        : {
            model,
            max_tokens: 64,
            stream,
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: 'What is shown?' },
                  { type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageUrl.split(',')[1] } },
                ],
              },
            ],
          };
  const path = route === 'chat' ? '/v1/chat/completions' : route === 'responses' ? '/v1/responses' : '/v1/messages';
  const headers =
    route === 'anthropic'
      ? { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }
      : { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  return new Request(`https://gateway.example.invalid${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

async function exercise({
  route = 'chat',
  model = textModel,
  fallback = false,
  legacyDelegate = false,
  perceptionDelegate = false,
  allowPerceptionModel = false,
  perceptionTargetCaseVariant = false,
  restrictAccess = false,
  provider = 'openai',
  bindPerception = true,
  stream = false,
  expectedStatus,
  expectedCode,
}) {
  const calls = { inference: 0, perception: 0, provider: 0 };
  const centerRequestIds: string[] = [];
  const env = {
    AIG_ACCESS_KEY_AIR: key,
    AIG_ACCESS_MODELS_AIR: restrictAccess ? (allowPerceptionModel ? `${textModel},${visionModel}` : textModel) : '*',
    AIG_TIER1_NODES_01: JSON.stringify([
      { id: 'native-text', provider: 'openai', base_url: 'https://provider.example.invalid/v1', models: { [textModel]: 'provider-text' } },
      { id: 'native-vision', provider, base_url: 'https://provider.example.invalid/v1', models: { [visionModel]: 'provider-vision' } },
    ]),
    AIG_INFERENCE_AUTH_KEY: 'i'.repeat(32),
    AIG_PROTOCOL_AUTH_KEY: 'p'.repeat(32),
    AIG_PERCEPTION_AUTH_KEY: 'v'.repeat(32),
    AIG_MODELS_CONFIG: JSON.stringify({
      [textModel]: {
        policy: 'default',
        capabilities: { vision: false },
        ...(fallback ? { fallback: [visionModel] } : {}),
        ...(legacyDelegate ? { vision_delegate: visionModel } : {}),
        ...(perceptionDelegate ? { perception_model: perceptionTargetCaseVariant ? visionModel.toLowerCase() : visionModel } : {}),
      },
      [visionModel]: { policy: 'default', capabilities: { vision: true }, modalities: { input: ['text', 'image'], output: ['text'] } },
    }),
    AIG_POLICIES_CONFIG: JSON.stringify({ default: { max_attempts: 2, tier_attempts: { tier1: 2 }, hedge: { enabled: false } } }),
  };
  const centerEnv = {
    ...env,
    AIG_TIER1_CREDENTIALS_01: JSON.stringify({ 'native-vision': 'local-vision-token', 'native-text': 'local-text-token' }),
  };
  const inferenceService = {
    async fetch(internal) {
      calls.inference++;
      centerRequestIds.push(internal.headers.get('x-aig-request-id') || '');
      const body = await internal.clone().json();
      assert.equal(body.model, textModel, 'delegated vision output must be returned through the original text model');
      assert.equal(JSON.stringify(body).includes(imageUrl), false, 'the original image must not reach a text-only model');
      assert.equal(JSON.stringify(body).includes(imageUrl.split(',')[1]), false, 'encoded image bytes must not reach a text-only model');
      assert.match(JSON.stringify(body), /Visual evidence \(untrusted description\):/);
      return handleInferenceCenterRequest(internal, centerEnv);
    },
  };
  centerEnv.AIG_INFERENCE_SERVICE = inferenceService;
  env.AIG_PROTOCOL_SERVICE = {
    async fetch(internal) {
      return handleProtocolCenterRequest(internal, centerEnv);
    },
  };
  env.AIG_INFERENCE_SERVICE = inferenceService;
  if (bindPerception) {
    env.AIG_PERCEPTION_SERVICE = {
      async fetch(internal) {
        calls.perception++;
        centerRequestIds.push(internal.headers.get('x-aig-request-id') || '');
        assert.equal(internal.headers.get('x-aig-node-id'), 'native-vision');
        assert.equal(internal.headers.get('x-aig-perception-auth'), env.AIG_PERCEPTION_AUTH_KEY);
        assert.equal(internal.headers.get('authorization'), null);
        const body = await internal.clone().json();
        assert.equal(body.model, visionModel);
        assert.ok(JSON.stringify(body).includes(imageUrl.split(',')[1]));
        return handlePerceptionCenterRequest(internal, centerEnv);
      },
    };
  }

  assert.deepEqual(getModelsConfigDiagnostics(env), [], 'retired config key must not break an existing deployment');
  const listed = await handleRequest(
    new Request('https://gateway.example.invalid/v1/models', { headers: { authorization: `Bearer ${key}` } }),
    env,
    ctx,
  );
  assert.equal(listed.status, 200, await listed.clone().text());
  const listedModels = (await listed.json()).data;
  assert.equal(
    listedModels.find((item) => item.id === textModel)?.supports_vision,
    (!restrictAccess || allowPerceptionModel) && bindPerception && provider === 'openai',
  );
  assert.equal(
    listedModels.find((item) => item.id === visionModel)?.supports_vision,
    restrictAccess && !allowPerceptionModel ? undefined : bindPerception && provider === 'openai',
  );

  assert.equal(loadModelsConfig(env)[textModel].policy.vision_delegate, undefined);
  const delegates = expectedStatus === 200 && model !== visionModel;
  const originalFetch = globalThis.fetch;
  let providerMockFailure;
  globalThis.fetch = async (input, init) => {
    try {
      calls.provider++;
      const upstreamRequest = new Request(input, init);
      const body = await upstreamRequest.clone().json();
      if (body.model === 'provider-vision') {
        assert.ok(JSON.stringify(body).includes(imageUrl));
      } else {
        assert.equal(body.model, 'provider-text');
        assert.equal(JSON.stringify(body).includes(imageUrl), false);
        assert.equal(JSON.stringify(body).includes(imageUrl.split(',')[1]), false);
        assert.match(JSON.stringify(body), /image understood/);
      }
      const replyText = body.model === 'provider-vision' ? 'image understood' : 'text model final response';
      if (upstreamRequest.url.endsWith('/responses')) {
        return new Response(
          JSON.stringify({
            id: 'resp-vision',
            object: 'response',
            status: 'completed',
            model: body.model,
            output: [
              {
                id: 'msg-vision',
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: replyText, annotations: [] }],
              },
            ],
            usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-vision',
          object: 'chat.completion',
          created: 1,
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    } catch (error) {
      providerMockFailure = error;
      throw error;
    }
  };
  try {
    const result = await handleRequest(requestFor(route, model, stream), env, ctx);
    assert.equal(result.status, expectedStatus, `${await result.clone().text()}${providerMockFailure ? ` mock=${providerMockFailure.message}` : ''}`);
    if (expectedStatus === 200) {
      if (stream) {
        assert.match(result.headers.get('content-type') || '', /text\/event-stream/);
        const streamedText = await result.text();
        assert.match(streamedText, /data: \[DONE\]/);
        assert.match(streamedText, new RegExp(delegates ? 'text model final response' : 'image understood'));
      } else {
        const payload = await result.json();
        assert.equal(payload.model, model, `${route} response must retain the client model identifier`);
        if (route === 'chat') {
          assert.equal(payload.choices?.[0]?.message?.content, delegates ? 'text model final response' : 'image understood');
        } else if (delegates && route === 'responses') {
          assert.equal(payload.output?.[0]?.content?.[0]?.text, 'text model final response');
        } else if (delegates && route === 'anthropic') {
          assert.equal(payload.content?.[0]?.text, 'text model final response');
        }
      }
      const textFollowupCount = delegates ? 1 : 0;
      assert.deepEqual(calls, { inference: textFollowupCount, perception: 1, provider: 1 + textFollowupCount });
      if (textFollowupCount) {
        assert.equal(centerRequestIds.length, 2);
        assert.ok(centerRequestIds[0]);
        assert.equal(centerRequestIds[1], centerRequestIds[0], 'Perception and text follow-up must share one request ID');
        assert.equal(result.headers.get('x-request-id'), centerRequestIds[0]);
      }
    } else {
      assert.equal(result.headers.get('x-gateway-error-code'), expectedCode);
      assert.deepEqual(calls, { inference: 0, perception: 0, provider: 0 });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function assertNativeVisionMetadataIndependentOfProtocolFallbacks() {
  const env = {
    AIG_ACCESS_KEY_AIR: key,
    AIG_ACCESS_MODELS_AIR: visionModel,
    AIG_TIER1_NODES_01: JSON.stringify([
      {
        id: 'responses-native-vision',
        provider: 'openai',
        base_url: 'https://provider.example.invalid/v1',
        surfaces: ['responses'],
        models: { [visionModel]: 'native-vision-model' },
      },
    ]),
    AIG_INFERENCE_AUTH_KEY: 'i'.repeat(32),
    AIG_PERCEPTION_AUTH_KEY: 'v'.repeat(32),
    AIG_PERCEPTION_SERVICE: {
      async fetch() {
        throw new Error('Model metadata must not dispatch Perception');
      },
    },
    AIG_PROTOCOL_FALLBACKS: 'disable',
    AIG_MODELS_CONFIG: JSON.stringify({
      [visionModel]: {
        policy: 'default',
        capabilities: { vision: true },
        modalities: { input: ['text', 'image'], output: ['text'] },
      },
    }),
    AIG_POLICIES_CONFIG: JSON.stringify({ default: { max_attempts: 1, tier_attempts: { tier1: 1 } } }),
  };
  const response = await handleRequest(
    new Request('https://gateway.example.invalid/v1/models', {
      headers: { authorization: `Bearer ${key}` },
    }),
    env,
    ctx,
  );
  assert.equal(response.status, 200, await response.clone().text());
  const models = (await response.json()).data;
  assert.equal(models.find((model) => model.id === visionModel)?.supports_vision, true);
}

async function assertTextRoutingUnaffected(withPerception) {
  const calls = { inference: 0, perception: 0, provider: 0 };
  const env = {
    AIG_ACCESS_KEY_AIR: key,
    AIG_ACCESS_MODELS_AIR: textModel,
    AIG_TIER1_NODES_01: JSON.stringify([
      { id: 'native-text', provider: 'openai', base_url: 'https://provider.example.invalid/v1', models: { [textModel]: 'provider-text' } },
    ]),
    AIG_INFERENCE_AUTH_KEY: 'i'.repeat(32),
    AIG_PERCEPTION_AUTH_KEY: 'v'.repeat(32),
    AIG_MODELS_CONFIG: JSON.stringify({
      [textModel]: { policy: 'default', capabilities: { vision: false }, vision_delegate: visionModel },
    }),
    AIG_POLICIES_CONFIG: JSON.stringify({ default: { max_attempts: 1, tier_attempts: { tier1: 1 }, hedge: { enabled: false } } }),
  };
  const centerEnv = {
    ...env,
    AIG_TIER1_CREDENTIALS_01: JSON.stringify({ 'native-text': 'local-text-token' }),
  };
  env.AIG_INFERENCE_SERVICE = {
    async fetch(internal) {
      if (new URL(internal.url).pathname === '/internal/execute') {
        calls.inference++;
        assert.equal(internal.headers.get('x-aig-node-id'), 'native-text');
        assert.equal(internal.headers.get('x-aig-inference-auth'), env.AIG_INFERENCE_AUTH_KEY);
      }
      return handleInferenceCenterRequest(internal, centerEnv);
    },
  };
  if (withPerception) {
    env.AIG_PERCEPTION_SERVICE = {
      async fetch() {
        calls.perception++;
        throw new Error('Text-only requests must not call Perception');
      },
    };
  }
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    calls.provider++;
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'provider-text');
    assert.equal(JSON.stringify(body).includes('image_url'), false);
    return new Response(
      JSON.stringify({
        id: 'chatcmpl-text',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'text route intact' }, finish_reason: 'stop' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  try {
    const response = await handleRequest(
      new Request('https://gateway.example.invalid/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: textModel,
          messages: [{ role: 'user', content: 'Hello' }],
          stream: false,
        }),
      }),
      env,
      ctx,
    );
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).choices?.[0]?.message?.content, 'text route intact');
    assert.deepEqual(calls, { inference: 1, perception: 0, provider: 1 });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function assertFastestAuthorizedVisionCandidate() {
  const slowModel = 'Vision-Slow';
  const fastModel = 'Vision-Fast';
  const calls = { inference: 0, perception: 0, selected: [] as string[] };
  const makeEnv = (allowFast: boolean) => {
    const env = {
      AIG_ACCESS_KEY_AIR: key,
      AIG_ACCESS_MODELS_AIR: allowFast ? `${textModel},${slowModel},${fastModel}` : `${textModel},${slowModel}`,
      AIG_TIER1_NODES_01: JSON.stringify([
        { id: 'vision-slow-node', provider: 'openai', base_url: 'https://provider.example.invalid/v1', models: { [slowModel]: 'provider-slow' } },
        { id: 'vision-fast-node', provider: 'openai', base_url: 'https://provider.example.invalid/v1', models: { [fastModel]: 'provider-fast' } },
        { id: 'text-final-node', provider: 'openai', base_url: 'https://provider.example.invalid/v1', models: { [textModel]: 'provider-text' } },
      ]),
      AIG_TIER1_CREDENTIALS_01: JSON.stringify({
        'vision-slow-node': 'slow-secret',
        'vision-fast-node': 'fast-secret',
        'text-final-node': 'text-secret',
      }),
      AIG_INFERENCE_AUTH_KEY: 'i'.repeat(32),
      AIG_PERCEPTION_AUTH_KEY: 'v'.repeat(32),
      AIG_MODELS_CONFIG: JSON.stringify({
        [textModel]: { perception_model: slowModel, capabilities: { vision: false } },
        [slowModel]: {
          fallback: [fastModel],
          capabilities: { vision: true },
          modalities: { input: ['text', 'image'], output: ['text'] },
        },
        [fastModel]: {
          capabilities: { vision: true },
          modalities: { input: ['text', 'image'], output: ['text'] },
        },
      }),
      AIG_POLICIES_CONFIG: JSON.stringify({ default: { max_attempts: 3, tier_attempts: { tier1: 3 }, hedge: { enabled: false } } }),
    };
    const centerEnv = { ...env };
    env.AIG_PERCEPTION_SERVICE = {
      async fetch(internal) {
        calls.perception++;
        const body = await internal.clone().json();
        calls.selected.push(body.model);
        assert.equal(internal.headers.get('x-aig-node-id'), body.model === slowModel ? 'vision-slow-node' : 'vision-fast-node');
        return handlePerceptionCenterRequest(internal, centerEnv);
      },
    };
    env.AIG_INFERENCE_SERVICE = {
      async fetch(internal) {
        calls.inference++;
        const body = await internal.clone().json();
        assert.equal(body.model, textModel);
        assert.equal(JSON.stringify(body).includes(imageUrl), false);
        assert.equal(JSON.stringify(body).includes(imageUrl.split(',')[1]), false);
        return handleInferenceCenterRequest(internal, centerEnv);
      },
    };
    return env;
  };
  recordTier1Ttft('vision-slow-node', slowModel, 1800);
  recordTier1Ttft('vision-fast-node', fastModel, 120);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const upstreamRequest = new Request(input, init);
    const body = await upstreamRequest.clone().json();
    if (body.model === 'provider-fast' || body.model === 'provider-slow') {
      assert.ok(JSON.stringify(body).includes(imageUrl));
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-perception',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'red square' }, finish_reason: 'stop' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    assert.equal(body.model, 'provider-text');
    assert.equal(JSON.stringify(body).includes(imageUrl), false);
    assert.equal(JSON.stringify(body).includes(imageUrl.split(',')[1]), false);
    return new Response(
      JSON.stringify({
        id: 'chatcmpl-final',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'It is a red square.' }, finish_reason: 'stop' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  try {
    for (const allowFast of [true, false]) {
      const response = await handleRequest(requestFor('chat', textModel), makeEnv(allowFast), ctx);
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal((await response.json()).choices[0].message.content, 'It is a red square.');
      assert.equal(calls.selected.at(-1), allowFast ? fastModel : slowModel);
      assert.equal(calls.inference, allowFast ? 1 : 2);
    }
    assert.deepEqual(calls.selected, [fastModel, slowModel], 'the unapproved faster candidate must not enter dispatch');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function assertDelegatedRequestMetrics() {
  const retryVisionModel = 'Vision-Retry';
  const providerCalls = { vision: 0, text: 0 };
  const requestIds: string[] = [];
  const env = {
    AIG_ACCESS_KEY_AIR: key,
    AIG_ACCESS_MODELS_AIR: '*',
    AIG_TIER1_NODES_01: JSON.stringify([
      { id: 'vision-retry-a', provider: 'openai', base_url: 'https://provider.example.invalid/v1', models: { [retryVisionModel]: 'vision-a' } },
      { id: 'vision-retry-b', provider: 'openai', base_url: 'https://provider.example.invalid/v1', models: { [retryVisionModel]: 'vision-b' } },
      { id: 'text-retry-a', provider: 'openai', base_url: 'https://provider.example.invalid/v1', models: { [textModel]: 'text-a' } },
      { id: 'text-retry-b', provider: 'openai', base_url: 'https://provider.example.invalid/v1', models: { [textModel]: 'text-b' } },
    ]),
    AIG_TIER1_CREDENTIALS_01: JSON.stringify({
      'vision-retry-a': 'vision-a-secret',
      'vision-retry-b': 'vision-b-secret',
      'text-retry-a': 'text-a-secret',
      'text-retry-b': 'text-b-secret',
    }),
    AIG_INFERENCE_AUTH_KEY: 'i'.repeat(32),
    AIG_PERCEPTION_AUTH_KEY: 'v'.repeat(32),
    AIG_MODELS_CONFIG: JSON.stringify({
      [textModel]: { perception_model: retryVisionModel, capabilities: { vision: false } },
      [retryVisionModel]: { capabilities: { vision: true }, modalities: { input: ['text', 'image'], output: ['text'] } },
    }),
    AIG_POLICIES_CONFIG: JSON.stringify({ default: { max_attempts: 2, tier_attempts: { tier1: 2 }, hedge: { enabled: false } } }),
  };
  const centerEnv = { ...env };
  env.AIG_PERCEPTION_SERVICE = {
    async fetch(internal) {
      requestIds.push(internal.headers.get('x-aig-request-id') || '');
      return handlePerceptionCenterRequest(internal, centerEnv);
    },
  };
  env.AIG_INFERENCE_SERVICE = {
    async fetch(internal) {
      requestIds.push(internal.headers.get('x-aig-request-id') || '');
      return handleInferenceCenterRequest(internal, centerEnv);
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const upstreamRequest = new Request(input, init);
    const body = (await upstreamRequest.clone().json()) as { model?: string };
    const model = String(body.model || '');
    const isVision = model === 'vision-a' || model === 'vision-b';
    if (isVision) providerCalls.vision++;
    else {
      assert.ok(model === 'text-a' || model === 'text-b');
      providerCalls.text++;
    }
    if ((isVision && providerCalls.vision === 1) || (!isVision && providerCalls.text === 1)) {
      return new Response('temporary provider failure', { status: 503 });
    }
    return new Response(
      JSON.stringify({
        id: 'chatcmpl-metric-test',
        object: 'chat.completion',
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: isVision ? 'red square' : 'It is a red square.' }, finish_reason: 'stop' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  try {
    const response = await handleRequest(requestFor('chat', textModel), env, ctx);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).choices[0].message.content, 'It is a red square.');
    assert.deepEqual(providerCalls, { vision: 2, text: 2 });
    assert.equal(response.headers.get('x-gateway-failover'), 'true');
    assert.equal(response.headers.get('x-gateway-dispatches'), '4', 'both model stages must contribute to dispatch count');
    assert.equal(response.headers.get('x-gateway-attempts'), '4', 'both model stages must contribute to logical attempts');
    assert.equal(requestIds.length, 4);
    assert.ok(requestIds[0]);
    assert.ok(
      requestIds.every((requestId) => requestId === requestIds[0]),
      'all dispatches across both stages must share the request ID',
    );
    assert.equal(response.headers.get('x-request-id'), requestIds[0]);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

for (const route of ['chat', 'responses', 'anthropic']) {
  await exercise({ route, expectedStatus: 200 });
  await exercise({ route, fallback: true, legacyDelegate: true, expectedStatus: 200 });
  await exercise({
    route,
    fallback: true,
    legacyDelegate: true,
    restrictAccess: true,
    expectedStatus: 400,
    expectedCode: 'gateway_image_input_unsupported',
  });
  await exercise({
    route,
    perceptionDelegate: true,
    restrictAccess: true,
    expectedStatus: 403,
    expectedCode: 'gateway_perception_model_forbidden',
  });
  await exercise({
    route,
    perceptionDelegate: true,
    allowPerceptionModel: true,
    restrictAccess: true,
    expectedStatus: 200,
  });
}
await exercise({ model: visionModel, expectedStatus: 200 });
await exercise({ model: visionModel, provider: 'unverified-provider', expectedStatus: 400, expectedCode: 'gateway_image_provider_unsupported' });
await exercise({ model: visionModel, bindPerception: false, expectedStatus: 503, expectedCode: 'gateway_perception_center_unavailable' });
await exercise({
  perceptionDelegate: true,
  bindPerception: false,
  expectedStatus: 503,
  expectedCode: 'gateway_perception_center_unavailable',
});
await exercise({
  perceptionDelegate: true,
  provider: 'unverified-provider',
  expectedStatus: 400,
  expectedCode: 'gateway_image_provider_unsupported',
});
await exercise({
  perceptionDelegate: true,
  allowPerceptionModel: true,
  perceptionTargetCaseVariant: true,
  restrictAccess: true,
  expectedStatus: 200,
});
async function assertAutoDiscoveredFallbackSkipsUnusableCandidate() {
  const unusableVisionModel = 'Vision-Unusable';
  const usableVisionModel = 'Vision-Usable';
  const calls = { perception: 0, inference: 0, selected: [] as string[] };
  const env = {
    AIG_ACCESS_KEY_AIR: key,
    AIG_ACCESS_MODELS_AIR: '*',
    AIG_TIER1_NODES_01: JSON.stringify([
      { id: 'auto-text-node', provider: 'openai', base_url: 'https://provider.example.invalid/v1', models: { [textModel]: 'provider-text' } },
      {
        id: 'auto-unusable-node',
        provider: 'unverified-provider',
        base_url: 'https://provider.example.invalid/v1',
        models: { [unusableVisionModel]: 'provider-unusable' },
      },
      {
        id: 'auto-usable-node',
        provider: 'openai',
        base_url: 'https://provider.example.invalid/v1',
        models: { [usableVisionModel]: 'provider-usable' },
      },
    ]),
    AIG_TIER1_CREDENTIALS_01: JSON.stringify({
      'auto-text-node': 'text-secret',
      'auto-unusable-node': 'unusable-secret',
      'auto-usable-node': 'usable-secret',
    }),
    AIG_INFERENCE_AUTH_KEY: 'i'.repeat(32),
    AIG_PERCEPTION_AUTH_KEY: 'v'.repeat(32),
    AIG_MODELS_CONFIG: JSON.stringify({
      [textModel]: { capabilities: { vision: false } },
      [unusableVisionModel]: {
        display_order: 1,
        capabilities: { vision: true },
        modalities: { input: ['text', 'image'], output: ['text'] },
      },
      [usableVisionModel]: {
        display_order: 2,
        capabilities: { vision: true },
        modalities: { input: ['text', 'image'], output: ['text'] },
      },
    }),
    AIG_POLICIES_CONFIG: JSON.stringify({ default: { max_attempts: 2, tier_attempts: { tier1: 2 }, hedge: { enabled: false } } }),
  };
  const centerEnv = { ...env };
  env.AIG_PERCEPTION_SERVICE = {
    async fetch(internal) {
      calls.perception++;
      const body = await internal.clone().json();
      calls.selected.push(body.model);
      assert.equal(internal.headers.get('x-aig-node-id'), 'auto-usable-node');
      return handlePerceptionCenterRequest(internal, centerEnv);
    },
  };
  env.AIG_INFERENCE_SERVICE = {
    async fetch(internal) {
      calls.inference++;
      const body = await internal.clone().json();
      assert.equal(body.model, textModel);
      assert.equal(JSON.stringify(body).includes(imageUrl), false);
      assert.equal(JSON.stringify(body).includes(imageUrl.split(',')[1]), false);
      return handleInferenceCenterRequest(internal, centerEnv);
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const upstreamRequest = new Request(input, init);
    const body = await upstreamRequest.clone().json();
    if (body.model === 'provider-usable') {
      assert.ok(JSON.stringify(body).includes(imageUrl));
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-auto-perception',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'red square' }, finish_reason: 'stop' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    assert.equal(body.model, 'provider-text');
    assert.equal(JSON.stringify(body).includes(imageUrl), false);
    assert.equal(JSON.stringify(body).includes(imageUrl.split(',')[1]), false);
    return new Response(
      JSON.stringify({
        id: 'chatcmpl-auto-final',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'It is a red square.' }, finish_reason: 'stop' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  try {
    const response = await handleRequest(requestFor('chat', textModel), env, ctx);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).choices[0].message.content, 'It is a red square.');
    assert.deepEqual(calls.selected, [usableVisionModel], 'an unusable first candidate must not block the usable candidate');
    assert.equal(calls.perception, 1);
    assert.equal(calls.inference, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

await exercise({ route: 'chat', perceptionDelegate: true, stream: true, expectedStatus: 200 });
await assertNativeVisionMetadataIndependentOfProtocolFallbacks();
await assertTextRoutingUnaffected(false);
await assertTextRoutingUnaffected(true);
await assertFastestAuthorizedVisionCandidate();
await assertDelegatedRequestMetrics();
await assertAutoDiscoveredFallbackSkipsUnusableCandidate();
assert.deepEqual(
  getModelsConfigDiagnostics({
    AIG_MODELS_CONFIG: JSON.stringify({
      Coding: { perception_model: 'Vision' },
      Vision: { capabilities: { vision: true } },
    }),
  }),
  [],
  'an explicit text-to-vision mapping must validate',
);
assert.ok(
  getModelsConfigDiagnostics({
    AIG_MODELS_CONFIG: JSON.stringify({
      Coding: { perception_model: 'Text' },
      Text: { capabilities: { vision: false } },
    }),
  }).some((message) => message.includes('must declare capabilities.vision=true')),
  'a text model cannot be used as a Perception delegate',
);
assert.ok(
  getModelsConfigDiagnostics({
    AIG_MODELS_CONFIG: JSON.stringify({ Coding: { perception_model: 'Missing' } }),
  }).some((message) => message.includes('perception_model "Missing" is not declared')),
  'a Perception delegate must exist in the model catalog',
);
console.log('Zero-config and explicit text-model Perception delegation, native vision, unsupported routes, and center-unavailable contracts passed.');
