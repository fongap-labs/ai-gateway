#!/usr/bin/env node
import assert from 'node:assert/strict';
import { attemptNode } from '../apps/gateway/attempt/dispatch.ts';
import { runAutomaticImageTool, runExplicitImageTool } from '../apps/gateway/chat-image-tool.ts';
import { quotaFromCenter } from '../apps/gateway/reliability/center-quota.ts';
import { handleRequest } from '../apps/gateway/request-handler.ts';
import { buildGenerationRequest, GenerationCenterUnavailable } from '../apps/gateway/transport/generation-client-request.ts';
import { handleInferenceCenterRequest } from '../apps/inference/index.ts';
import { createInternalTraceparent, parseTraceparent, traceIdForRequest } from '../packages/contracts/trace-context.ts';
import { getModelsConfigDiagnostics, loadModelsConfig, resolveGenerationModel } from '../src/config/models.ts';
import { loadExecutionConfig, loadGatewayConfig } from '../src/config/nodes.ts';
import { handleGenerationCenterRequest } from '../src/generation/generation-center-entry.ts';

const internalKey = 'generation-test-auth-key-at-least-32-chars';
const imageToolPng = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGN8JiLCwMDAxMDAwMDAAAANpAESe7q5qgAAAABJRU5ErkJggg==';
let imageToolData = imageToolPng;
const secret = 'fake-provider-credential-for-test-only';
const node = {
  id: 'test-image-node',
  provider: 'google-image',
  base_url: 'https://example.invalid',
  models: { 'image-test': 'gemini-test-image' },
};
const env = {
  AIG_GENERATION_AUTH_KEY: internalKey,
  AIG_TIER2_NODES_01: JSON.stringify([node]),
  AIG_TIER2_CREDENTIALS_01: JSON.stringify({ [node.id]: secret }),
};
const validBody = { model: 'image-test', prompt: 'Draw a square', size: '1024x1024' };
function request(body = validBody, overrides = {}) {
  return new Request('https://generation.internal/internal/execute', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-aig-contract-version': '1',
      'x-aig-request-id': '12345678-1234-4234-8234-123456789012',
      'x-aig-node-id': node.id,
      'x-aig-model': 'image-test',
      'x-aig-surface': 'images_generations',
      'x-aig-deadline-ms': String(Date.now() + 90_000),
      'x-aig-generation-auth': internalKey,
      ...overrides,
    },
    body: JSON.stringify(body),
  });
}

const originalFetch = globalThis.fetch;
const internalParent = createInternalTraceparent('12345678-1234-4234-8234-123456789012');
let requests = 0;
try {
  globalThis.fetch = async (url, options) => {
    requests += 1;
    assert.match(String(url), /generateContent$/);
    const headers = new Headers(options.headers);
    assert.equal(headers.get('x-goog-api-key'), secret);
    assert.equal(headers.has('authorization'), false);
    assert.equal(headers.has('cookie'), false);
    assert.equal(headers.has('x-aig-generation-auth'), false);
    assert.equal(headers.has('tracestate'), false);
    const providerSpan = parseTraceparent(headers.get('traceparent'));
    assert.equal(providerSpan?.traceId, traceIdForRequest('12345678-1234-4234-8234-123456789012'));
    assert.notEqual(providerSpan?.spanId, parseTraceparent(internalParent)?.spanId);
    const body = JSON.parse(options.body);
    assert.equal(body.contents[0].parts[0].text, 'Draw a square');
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'aGVsbG8=' } }] } }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const fake = request();
  const missingAuth = await handleGenerationCenterRequest(fake, { ...env, AIG_GENERATION_AUTH_KEY: undefined });
  assert.equal(missingAuth.status, 403);
  assert.equal(requests, 0);
  const invalidSurface = await handleGenerationCenterRequest(request(validBody, { 'x-aig-surface': 'video_generations' }), env);
  assert.equal(invalidSurface.status, 400);
  assert.equal(requests, 0);
  const invalidNode = await handleGenerationCenterRequest(request(validBody, { 'x-aig-node-id': 'missing' }), env);
  assert.equal(invalidNode.status, 404);
  assert.equal(requests, 0);
  const invalidBody = await handleGenerationCenterRequest(request({ ...validBody, n: 2 }), env);
  assert.equal(invalidBody.status, 400);
  assert.equal(requests, 0);
  for (const models of [{}]) {
    const invalidMapEnv = {
      ...env,
      AIG_MODELS_CONFIG: JSON.stringify({ 'image-test': { policy: 'normal' } }),
      AIG_TIER2_NODES_01: JSON.stringify([{ ...node, models }]),
    };
    const refused = await handleGenerationCenterRequest(request(), invalidMapEnv);
    assert.equal(refused.status, 404, 'unmapped generation alias must fail closed');
    assert.equal(requests, 0, 'unmapped image model must never reach Provider');
  }
  const forged = request(validBody, {
    authorization: 'Bearer attacker-token',
    cookie: 'token=attacker',
    'x-api-key': 'attacker',
    traceparent: internalParent,
    tracestate: 'client=private',
  });
  const observedSpans = [];
  const nativeCtx = {
    tracing: {
      enterSpan(name, action) {
        const attrs = {};
        observedSpans.push({ name, attrs });
        return action({
          isTraced: true,
          setAttribute: (key, value) => {
            attrs[key] = value;
          },
        });
      },
    },
  };
  const ok = await handleGenerationCenterRequest(forged, env, nativeCtx);
  assert.equal(ok.status, 200);
  assert.equal(observedSpans.length, 1);
  assert.equal(observedSpans[0].name, 'aig.generation.execute');
  assert.equal(observedSpans[0].attrs['aig.center'], 'generation');
  assert.equal(observedSpans[0].attrs['http.response.status_code'], 200);
  assert.equal(ok.headers.get('x-aig-generation-normalized'), 'true');
  assert.equal(ok.headers.get('x-aig-result'), 'dispatched');
  assert.equal(requests, 1);
  assert.deepEqual((await ok.json()).data, [{ b64_json: 'aGVsbG8=' }]);

  globalThis.fetch = async () => {
    requests += 1;
    throw new Error('simulated transport outage');
  };
  const failed = await handleGenerationCenterRequest(request(), env);
  assert.equal(failed.status, 502);
  assert.equal(failed.headers.get('x-aig-result'), 'attempted');
  assert.equal((await failed.json()).error.code, 'generation_outcome_unknown');
  assert.equal(requests, 2);

  const invocation = {
    request: new Request('https://client.example/v1/images/generations', {
      method: 'POST',
      headers: {
        authorization: 'Bearer client',
        cookie: 'secret=x',
        'x-aig-generation-auth': 'forged',
        traceparent: '00-ffffffffffffffffffffffffffffffff-0123456789abcdef-01',
        tracestate: 'client=secret',
      },
    }),
    requestId: '12345678-1234-4234-8234-123456789012',
    node: { id: node.id },
    logicalModel: 'image-test',
    deadlineMs: Date.now() + 60_000,
    body: JSON.stringify(validBody),
  };
  const binder = { AIG_GENERATION_SERVICE: { fetch: async () => new Response(null, { status: 204 }) }, AIG_GENERATION_AUTH_KEY: internalKey };
  const built = buildGenerationRequest(binder, invocation);
  assert.equal(built.headers.get('x-aig-generation-auth'), internalKey);
  assert.equal(built.headers.has('authorization'), false);
  assert.equal(built.headers.has('cookie'), false);
  assert.equal(parseTraceparent(built.headers.get('traceparent'))?.traceId, traceIdForRequest(invocation.requestId));
  assert.notEqual(built.headers.get('traceparent'), invocation.request.headers.get('traceparent'));
  assert.equal(built.headers.has('tracestate'), false);
  assert.throws(() => buildGenerationRequest({}, invocation), GenerationCenterUnavailable);

  assert.deepEqual(quotaFromCenter(new Headers({ 'x-aig-quota-signal': '{"remainingRequests":3}' }))?.remainingRequests, 3);
  assert.equal(quotaFromCenter(new Headers({ 'x-aig-quota-signal': '{"remainingRequests":-1}' })), null);
  const unboundState = {
    attempted: new Set(),
    attempts: [],
    logicalAttempts: 0,
    dispatches: 0,
    failureKinds: {},
    maxAttempts: 2,
    requestId: '12345678-1234-4234-8234-123456789012',
    requestedModel: 'image-test',
    logger: { info: () => {} },
  };
  const unboundAttempt = await attemptNode({
    request: new Request('https://client.example/v1/images/generations', { method: 'POST' }),
    env,
    route: 'openai_images',
    node: { ...node, tier: 'tier-2', protocol: 'openai', surfaces: ['images_generations'] },
    reqDescriptor: { model: 'image-test', protocol: 'openai', surface: 'images_generations' },
    bodyJson: validBody,
    conversionContext: null,
    requestId: unboundState.requestId,
    requestedModel: 'image-test',
    remainingDispatchableAttempts: 1,
    failoverBudgetMs: 60_000,
    requestStartMs: Date.now(),
    state: unboundState,
  });
  assert.equal(unboundAttempt.response?.status, 503);
  assert.equal(unboundAttempt.budgetCharged, false);
  assert.equal(unboundState.logicalAttempts, 0);
  assert.equal(unboundState.dispatches, 0);
  assert.equal(requests, 2, 'missing Generation Center must never call physical Provider');

  const imageModel = 'Image-Creator';
  const imageEnv = {
    AIG_GENERATION_AUTH_KEY: internalKey,
    AIG_ACCESS_KEY_AGENT: 'backend-agent-test-key',
    AIG_ACCESS_MODELS_AGENT: imageModel,
    AIG_ACCESS_KEY_AIR: 'frontend-air-test-key',
    AIG_ACCESS_MODELS_AIR: '*',
    AIG_TIER1_NODES_01: JSON.stringify([
      { id: 'image-1', provider: 'openai-image', base_url: 'https://api.openai.com', models: { [imageModel]: 'gpt-image-1' } },
    ]),
    AIG_TIER1_CREDENTIALS_01: JSON.stringify({ 'image-1': 'upstream-mock-secret' }),
    AIG_MODELS_CONFIG: JSON.stringify({
      [imageModel]: {
        policy: 'default',
        visibility: 'internal',
        ui_visible: false,
        group: 'image',
        modalities: { input: ['text'], output: ['image'] },
      },
    }),
    AIG_REQUEST_ADMISSION: 'false',
  };
  const imageConfig = loadExecutionConfig(imageEnv);
  assert.equal(imageConfig.hasConfigErrors, false, `central image config diagnostics: ${JSON.stringify(imageConfig.diagnostics)}`);
  assert.equal(imageConfig.ready, true, 'center image fixture must have a usable provider node');

  const imageGatewayEnv = {
    AIG_ACCESS_KEY_AGENT: 'center-image-test-client-key',
    AIG_TIER2_NODES_01: env.AIG_TIER2_NODES_01,
  };
  const imageGatewayConfig = loadGatewayConfig(imageGatewayEnv);
  assert.equal(imageGatewayConfig.ready, true);
  assert.equal(imageGatewayConfig.nodes[0].credential, '');
  assert.equal(loadExecutionConfig(imageGatewayEnv).ready, false, 'private generation center still requires a Provider key');
  const imageGatewayWithSecret = loadGatewayConfig({
    ...imageGatewayEnv,
    AIG_TIER2_CREDENTIALS_01: env.AIG_TIER2_CREDENTIALS_01,
  });
  assert.equal(imageGatewayWithSecret.nodes[0].credential, '', 'Gateway must not retain a center-owned image key');
  assert.equal(loadExecutionConfig(env).nodes[0].credential, secret, 'private Generation Center owns its Provider key');

  const gatewayImageEnv = { ...imageEnv };
  delete gatewayImageEnv.AIG_TIER1_CREDENTIALS_01;
  let centerCalls = 0;
  let physicalCalls = 0;
  const generationRequestIds: string[] = [];
  const originalGenerationJson = '{\n  "model": "Image-Creator",\n  "prompt": "Draw a square",\n  "size": "1024x1024"\n}';
  let expectedCenterRawBody = originalGenerationJson;
  gatewayImageEnv.AIG_GENERATION_SERVICE = {
    async fetch(centerRequest) {
      centerCalls += 1;
      generationRequestIds.push(centerRequest.headers.get('x-aig-request-id') || '');
      assert.equal(centerRequest.headers.get('authorization'), null, 'client Authorization must never reach Generation Center');
      assert.equal(centerRequest.headers.get('x-aig-generation-auth'), internalKey);
      assert.equal(centerRequest.headers.get('x-aig-node-id'), 'image-1');
      if (expectedCenterRawBody !== null) {
        assert.equal(await centerRequest.clone().text(), expectedCenterRawBody, 'native generation must preserve valid raw JSON');
      }
      return handleGenerationCenterRequest(centerRequest, imageEnv);
    },
  };
  globalThis.fetch = async (url, options) => {
    physicalCalls += 1;
    assert.equal(String(url), 'https://api.openai.com/v1/images/generations');
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer upstream-mock-secret');
    const providerBody = JSON.parse(options.body);
    assert.equal(providerBody.model, 'gpt-image-1');
    assert.equal(providerBody.prompt, 'Draw a square');
    return new Response(JSON.stringify({ created: 1, data: [{ b64_json: imageToolData }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const gatewayCtx = { waitUntil() {}, passThroughOnException() {} };
  function gatewayImageRequest(
    key,
    path = '/v1/images/generations',
    body = { model: imageModel, prompt: 'Draw a square', size: '1024x1024' },
    rawBody = null,
  ) {
    return new Request(`https://gateway.example.invalid${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: rawBody ?? JSON.stringify(body),
    });
  }
  const generated = await handleRequest(
    gatewayImageRequest('backend-agent-test-key', '/v1/images/generations', undefined, originalGenerationJson),
    gatewayImageEnv,
    gatewayCtx,
  );
  expectedCenterRawBody = null;
  const generatedBody = await generated.json();
  assert.equal(generated.status, 200, JSON.stringify(generatedBody));
  assert.deepEqual(generatedBody.data, [{ b64_json: imageToolPng }]);
  assert.equal(centerCalls, 1, 'image tool must reach Generation Center exactly once');
  assert.equal(physicalCalls, 1, 'image generation must invoke its Provider exactly once');

  const untrustedClient = await handleRequest(gatewayImageRequest('frontend-air-test-key'), gatewayImageEnv, gatewayCtx);
  assert.equal(untrustedClient.status, 403, 'normal chat keys cannot silently invoke a paid image tool');
  assert.equal(centerCalls, 1);
  assert.equal(physicalCalls, 1);

  const imageAsChat = await handleRequest(
    gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', {
      model: imageModel,
      messages: [{ role: 'user', content: 'Draw a square' }],
    }),
    gatewayImageEnv,
    gatewayCtx,
  );
  assert.equal(imageAsChat.status, 400, 'an image-only model cannot be dispatched through the text endpoint');
  assert.equal(physicalCalls, 1);

  const disconnectedGateway = { ...gatewayImageEnv };
  delete disconnectedGateway.AIG_GENERATION_SERVICE;
  const missingCenter = await handleRequest(gatewayImageRequest('backend-agent-test-key'), disconnectedGateway, gatewayCtx);
  assert.equal(missingCenter.status, 503, 'missing private Generation Center must fail without a Provider request');
  assert.equal(physicalCalls, 1);

  const toolEnv = {
    ...gatewayImageEnv,
    AIG_ACCESS_MODELS_AGENT: `Max,${imageModel}`,
    AIG_TIER1_NODES_01: JSON.stringify([
      { id: 'image-1', provider: 'openai-image', base_url: 'https://api.openai.com', models: { [imageModel]: 'gpt-image-1' } },
      { id: 'chat-model', provider: 'openai', base_url: 'https://mock.example/v1', models: { Max: 'upstream-max' } },
    ]),
    AIG_MODELS_CONFIG: JSON.stringify({
      [imageModel]: {
        policy: 'default',
        visibility: 'internal',
        ui_visible: false,
        group: 'image',
        modalities: { input: ['text'], output: ['image'] },
      },
      Max: { policy: 'default', capabilities: { tools: true } },
    }),
  };
  const decisionCenterEnv = {
    ...toolEnv,
    AIG_TIER1_CREDENTIALS_01: JSON.stringify({ 'chat-model': 'mock-text-secret', 'image-1': 'upstream-mock-secret' }),
  };
  toolEnv.AIG_INFERENCE_AUTH_KEY = 't'.repeat(32);
  decisionCenterEnv.AIG_INFERENCE_AUTH_KEY = toolEnv.AIG_INFERENCE_AUTH_KEY;
  let decisionCalls = 0;
  let shouldReturnOnlyText = false;
  let failFinalText = false;
  let ordinarySelection: 'ordinary' | 'mixed' | 'duplicate' | 'undeclared' | undefined;
  let expectNative = false;
  const ordinaryCall = { id: 'call-read', type: 'function', function: { name: 'read_file', arguments: '{"path":"test.txt"}' } };
  const imageCall = { id: 'call-image', type: 'function', function: { name: 'generate_image', arguments: '{"prompt":"Draw a square"}' } };
  const ordinaryTool = {
    type: 'function',
    function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  };
  const textRequestIds: string[] = [];
  toolEnv.AIG_INFERENCE_SERVICE = {
    async fetch(decisionRequest) {
      decisionCalls++;
      textRequestIds.push(decisionRequest.headers.get('x-aig-request-id') || '');
      assert.equal(decisionRequest.headers.get('x-aig-node-id'), 'chat-model');
      return handleInferenceCenterRequest(decisionRequest, decisionCenterEnv);
    },
  };
  const imageFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const payload = JSON.parse(options.body);
    if (payload.model !== 'upstream-max') return imageFetch(url, options);
    assert.equal(String(url), 'https://mock.example/v1/chat/completions');
    if (!expectNative) assert.equal(payload.stream, false);
    assert.equal(payload.metadata?.aig_image_model, undefined, 'internal image model metadata must not reach the text Provider');
    if (expectNative) {
      assert.equal(payload.tools?.some((tool) => tool.function?.name === 'generate_image') ?? false, false);
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-native',
          object: 'chat.completion',
          created: 1,
          model: 'upstream-max',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Native text.' }, finish_reason: 'stop' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (!Array.isArray(payload.tools)) {
      assert.equal(payload.tool_choice, undefined);
      assert.match(JSON.stringify(payload.messages), /image generation completed successfully/);
      if (failFinalText) return new Response('text provider unavailable', { status: 503 });
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-final-tool',
          object: 'chat.completion',
          created: 1,
          model: 'upstream-max',
          choices: [{ index: 0, message: { role: 'assistant', content: 'The image is ready.' }, finish_reason: 'stop' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    assert.equal(payload.stream_options, undefined, 'non-streaming selection must not send stream_options');
    const chosen =
      ordinarySelection === 'ordinary'
        ? [ordinaryCall]
        : ordinarySelection === 'mixed'
          ? [ordinaryCall, imageCall]
          : ordinarySelection === 'duplicate'
            ? [imageCall, { ...imageCall, id: 'call-image-2' }]
            : ordinarySelection === 'undeclared'
              ? [{ ...ordinaryCall, function: { name: 'not_declared', arguments: '{}' } }]
              : [imageCall];
    const reply = shouldReturnOnlyText
      ? { role: 'assistant', content: 'No image requested.' }
      : { role: 'assistant', content: null, tool_calls: chosen };
    return new Response(
      JSON.stringify({
        id: 'chatcmpl-auto-tool',
        object: 'chat.completion',
        created: 1,
        model: 'upstream-max',
        choices: [{ index: 0, message: reply, finish_reason: shouldReturnOnlyText ? 'stop' : 'tool_calls' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  function toolChatBody(extra = {}) {
    return {
      model: 'Max',
      messages: [{ role: 'user', content: 'Draw a square' }],
      tools: [{ type: 'function', function: { name: 'generate_image', parameters: { type: 'object', properties: {} } } }],
      tool_choice: { type: 'function', function: { name: 'generate_image' } },
      metadata: { aig_image_model: imageModel, aig_image_size: '1024x1024' },
      ...extra,
    };
  }
  const directToolAuth = {
    authorized: true as const,
    mode: 'grouped' as const,
    group: 'AGENT',
    allowAll: false,
    allowlist: new Set(['Max', imageModel]),
  };
  const childMetricsHeaders = {
    'x-request-id': '12345678-1234-4234-8234-123456789012',
    'x-gateway-attempts': '3',
    'x-gateway-dispatches': '4',
    'x-gateway-failover': 'true',
  };
  const directRequestMetrics = { dispatches: 4, logicalAttempts: 3, failover: true };
  const failedImageStage = await runExplicitImageTool({
    request: gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', toolChatBody()),
    env: toolEnv,
    body: toolChatBody(),
    auth: directToolAuth,
    knownModels: new Set(['Max', imageModel]),
    requestedModel: 'Max',
    requestId: '12345678-1234-4234-8234-123456789012',
    requestMetrics: directRequestMetrics,
    execute: async () => new Response('generation failed', { status: 503, headers: childMetricsHeaders }),
  });
  assert.equal(failedImageStage.status, 502);
  assert.equal(failedImageStage.headers.get('x-gateway-dispatches'), '4');
  assert.equal(failedImageStage.headers.get('x-gateway-attempts'), '3');
  assert.equal(failedImageStage.headers.get('x-request-id'), childMetricsHeaders['x-request-id']);
  let directToolStage = 0;
  const failedFinalTextStage = await runExplicitImageTool({
    request: gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', toolChatBody()),
    env: toolEnv,
    body: toolChatBody(),
    auth: directToolAuth,
    knownModels: new Set(['Max', imageModel]),
    requestedModel: 'Max',
    requestId: '12345678-1234-4234-8234-123456789012',
    requestMetrics: directRequestMetrics,
    execute: async (subrequest) => {
      directToolStage++;
      if (new URL(subrequest.url).pathname === '/v1/images/generations') {
        return new Response(JSON.stringify({ data: [{ b64_json: imageToolPng }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('final text failed', { status: 503, headers: childMetricsHeaders });
    },
  });
  assert.equal(directToolStage, 2);
  assert.equal(failedFinalTextStage.status, 502);
  assert.equal(failedFinalTextStage.headers.get('x-gateway-dispatches'), '4');
  assert.equal(failedFinalTextStage.headers.get('x-gateway-attempts'), '3');
  assert.equal(failedFinalTextStage.headers.get('x-request-id'), childMetricsHeaders['x-request-id']);
  let thrownImageStage = 0;
  const rejectedImageStage = await runExplicitImageTool({
    request: gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', toolChatBody()),
    env: toolEnv,
    body: toolChatBody(),
    auth: directToolAuth,
    knownModels: new Set(['Max', imageModel]),
    requestedModel: 'Max',
    requestId: '12345678-1234-4234-8234-123456789012',
    requestMetrics: directRequestMetrics,
    execute: async () => {
      thrownImageStage++;
      throw new Error('synthetic generation transport rejection');
    },
  });
  assert.equal(thrownImageStage, 1);
  assert.equal(rejectedImageStage.headers.get('x-gateway-dispatches'), '4');
  assert.equal(rejectedImageStage.headers.get('x-gateway-attempts'), '3');
  let thrownFinalTextStage = 0;
  const rejectedFinalTextStage = await runExplicitImageTool({
    request: gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', toolChatBody()),
    env: toolEnv,
    body: toolChatBody(),
    auth: directToolAuth,
    knownModels: new Set(['Max', imageModel]),
    requestedModel: 'Max',
    requestId: '12345678-1234-4234-8234-123456789012',
    requestMetrics: directRequestMetrics,
    execute: async (subrequest) => {
      thrownFinalTextStage++;
      if (new URL(subrequest.url).pathname === '/v1/images/generations') {
        return new Response(JSON.stringify({ data: [{ b64_json: imageToolPng }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error('synthetic final text transport rejection');
    },
  });
  assert.equal(thrownFinalTextStage, 2);
  assert.equal(rejectedFinalTextStage.headers.get('x-gateway-dispatches'), '4');
  assert.equal(rejectedFinalTextStage.headers.get('x-gateway-attempts'), '3');
  const generationRequestIdStart = generationRequestIds.length;
  const textRequestIdStart = textRequestIds.length;
  const chatGenerated = await handleRequest(
    gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', toolChatBody()),
    toolEnv,
    gatewayCtx,
  );
  assert.equal(chatGenerated.status, 200, await chatGenerated.clone().text());
  assert.equal(chatGenerated.headers.get('x-gateway-image-tool'), 'true');
  const chatOutput = await chatGenerated.json();
  assert.equal(chatOutput.model, 'Max');
  assert.equal(chatOutput.choices[0].message.content, `The image is ready.\n\n![Generated image](data:image/png;base64,${imageToolPng})`);
  assert.equal(physicalCalls, 2, 'Chat bridge must generate exactly one image');
  assert.equal(centerCalls, 2);
  assert.equal(decisionCalls, 1, 'one final text-model call must follow image generation');
  const imageFlowRequestIds = [...generationRequestIds.slice(generationRequestIdStart), ...textRequestIds.slice(textRequestIdStart)];
  assert.equal(imageFlowRequestIds.length, 2);
  assert.ok(imageFlowRequestIds[0]);
  assert.ok(imageFlowRequestIds.every((requestId) => requestId === imageFlowRequestIds[0]));
  assert.equal(chatGenerated.headers.get('x-request-id'), imageFlowRequestIds[0]);

  const chatStreamed = await handleRequest(
    gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', toolChatBody({ stream: true })),
    toolEnv,
    gatewayCtx,
  );
  assert.equal(chatStreamed.status, 200);
  assert.match(chatStreamed.headers.get('content-type') || '', /text\/event-stream/);
  const streamedText = await chatStreamed.text();
  assert.match(streamedText, /data: \[DONE\]/);
  assert.match(streamedText, /data:image\/png;base64/);
  assert.equal(physicalCalls, 3);
  assert.equal(decisionCalls, 2);

  const imageToolDenied = await handleRequest(
    gatewayImageRequest('frontend-air-test-key', '/v1/chat/completions', toolChatBody()),
    toolEnv,
    gatewayCtx,
  );
  assert.equal(imageToolDenied.status, 403);
  assert.equal(physicalCalls, 3, 'ordinary chat keys cannot initiate billable image generation');

  const undeclaredTool = await handleRequest(
    gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', toolChatBody({ tools: [] })),
    toolEnv,
    gatewayCtx,
  );
  assert.equal(undeclaredTool.status, 400);
  assert.equal(physicalCalls, 3);

  const missingImageModel = await handleRequest(
    gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', toolChatBody({ metadata: {} })),
    toolEnv,
    gatewayCtx,
  );
  assert.equal(missingImageModel.status, 400);
  assert.equal(physicalCalls, 3);

  const autoBody = toolChatBody({ tool_choice: 'auto' });
  const autoGenerated = await handleRequest(gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', autoBody), toolEnv, gatewayCtx);
  assert.equal(autoGenerated.status, 200, await autoGenerated.clone().text());
  assert.equal(autoGenerated.headers.get('x-gateway-image-tool'), 'true');
  assert.equal(
    (await autoGenerated.json()).choices[0].message.content,
    `The image is ready.\n\n![Generated image](data:image/png;base64,${imageToolPng})`,
  );
  assert.equal(decisionCalls, 4, 'automatic image generation must include one selection and one final text-model call');
  assert.equal(physicalCalls, 4, 'exactly one billable image request after selection');

  const streamedAuto = await handleRequest(
    gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', toolChatBody({ tool_choice: 'auto', stream: true })),
    toolEnv,
    gatewayCtx,
  );
  assert.equal(streamedAuto.status, 200);
  assert.match(streamedAuto.headers.get('content-type') || '', /text\/event-stream/);
  assert.match(await streamedAuto.text(), /data:image\/png;base64/);
  assert.equal(decisionCalls, 6);
  assert.equal(physicalCalls, 5);

  shouldReturnOnlyText = true;
  const autoText = await handleRequest(gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', autoBody), toolEnv, gatewayCtx);
  assert.equal(autoText.status, 200);
  assert.equal((await autoText.json()).choices[0].message.content, 'No image requested.');
  assert.equal(decisionCalls, 7);
  assert.equal(physicalCalls, 5, 'a model text reply must never generate an image');

  const autoDenied = await handleRequest(gatewayImageRequest('frontend-air-test-key', '/v1/chat/completions', autoBody), toolEnv, gatewayCtx);
  assert.equal(autoDenied.status, 403);
  assert.equal(decisionCalls, 7);
  assert.equal(physicalCalls, 5);
  imageToolData = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48, 0x00, 0x48]).toString(
    'base64',
  );
  const jpegImage = await handleRequest(gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', toolChatBody()), toolEnv, gatewayCtx);
  assert.equal(jpegImage.status, 200);
  assert.equal(
    (await jpegImage.json()).choices[0].message.content,
    `The image is ready.\n\n![Generated image](data:image/jpeg;base64,${imageToolData})`,
  );
  const beforeFinalFailurePhysical = physicalCalls;
  const beforeFinalFailureText = decisionCalls;
  failFinalText = true;
  const failedFinalReply = await handleRequest(
    gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', toolChatBody()),
    toolEnv,
    gatewayCtx,
  );
  failFinalText = false;
  assert.equal(failedFinalReply.status, 502);
  assert.equal(failedFinalReply.headers.get('x-gateway-error-code'), 'gateway_image_tool_final_reply_failed');
  assert.equal(physicalCalls, beforeFinalFailurePhysical + 1, 'a failed final text reply must not replay billable image generation');
  assert.ok(decisionCalls > beforeFinalFailureText, 'the final text model must be attempted after image generation');
  const beforeInvalidImage = physicalCalls;
  imageToolData = 'aGVsbG8=';
  const invalidImage = await handleRequest(
    gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', toolChatBody()),
    toolEnv,
    gatewayCtx,
  );
  assert.equal(invalidImage.status, 502, 'non-image base64 must not be sent to client as image/png');
  assert.equal(invalidImage.headers.get('x-gateway-error-code'), 'gateway_image_tool_reply_invalid');
  assert.equal(physicalCalls, beforeInvalidImage + 1, 'an invalid generated image must never be re-generated automatically');
  imageToolData = imageToolPng;

  // Standard Agent requests: multiple tools, omitted tool_choice, no custom metadata only with operator opt-in.
  shouldReturnOnlyText = false;
  const mappedEnv = {
    ...toolEnv,
    AIG_MODELS_CONFIG: JSON.stringify({
      ...JSON.parse(toolEnv.AIG_MODELS_CONFIG),
      Max: { capabilities: { tools: true }, generation_model: 'image-creator' },
    }),
  };
  assert.deepEqual(getModelsConfigDiagnostics(mappedEnv), []);
  assert.equal(resolveGenerationModel(loadModelsConfig(mappedEnv), 'Max'), imageModel);
  for (const invalidTarget of ['Missing', 'Max']) {
    const invalid = {
      ...mappedEnv,
      AIG_MODELS_CONFIG: JSON.stringify({
        ...JSON.parse(mappedEnv.AIG_MODELS_CONFIG),
        Max: { capabilities: { tools: true }, generation_model: invalidTarget },
      }),
    };
    assert.ok(getModelsConfigDiagnostics(invalid).some((message) => message.includes('generation_model')));
  }
  const noToolsCapability = {
    ...mappedEnv,
    AIG_MODELS_CONFIG: JSON.stringify({
      ...JSON.parse(mappedEnv.AIG_MODELS_CONFIG),
      Max: { capabilities: { tools: false }, generation_model: imageModel },
    }),
  };
  assert.ok(getModelsConfigDiagnostics(noToolsCapability).some((message) => message.includes('generation_model')));
  const publicTarget = {
    ...mappedEnv,
    AIG_MODELS_CONFIG: JSON.stringify({
      ...JSON.parse(mappedEnv.AIG_MODELS_CONFIG),
      [imageModel]: { visibility: 'public', modalities: { input: ['text'], output: ['image'] } },
    }),
  };
  assert.ok(getModelsConfigDiagnostics(publicTarget).some((message) => message.includes('generation_model')));

  const bare = { model: 'Max', messages: [{ role: 'user', content: 'Draw a square' }] };
  const mixedBody = { ...bare, tools: [ordinaryTool] };
  const modelList = async (key, envOverride) => {
    const response = await handleRequest(
      new Request('https://gateway.example.invalid/v1/models', {
        headers: { authorization: `Bearer ${key}` },
      }),
      envOverride,
      gatewayCtx,
    );
    assert.equal(response.status, 200);
    const catalog = await response.json();
    assert.equal(
      catalog.data.some((model) => model.id === imageModel),
      false,
      'internal generation target must stay hidden',
    );
    return catalog.data.find((model) => model.id === 'Max');
  };
  const modelWithGeneration = await modelList('backend-agent-test-key', mappedEnv);
  assert.equal(modelWithGeneration.supports_image_generation, true);
  assert.equal(modelWithGeneration.image_generation_auto_authorized, true);
  assert.equal((await modelList('frontend-air-test-key', mappedEnv)).supports_image_generation, false);
  assert.equal((await modelList('backend-agent-test-key', toolEnv)).supports_image_generation, false);
  const targetDeniedEnv = { ...mappedEnv, AIG_ACCESS_MODELS_AGENT: 'Max' };
  const modelWithDeniedTarget = await modelList('backend-agent-test-key', targetDeniedEnv);
  assert.equal(modelWithDeniedTarget.supports_image_generation, false);
  assert.equal(modelWithDeniedTarget.image_generation_auto_authorized, false);
  const modelWithDisconnectedCenter = await modelList('backend-agent-test-key', { ...mappedEnv, AIG_GENERATION_SERVICE: undefined });
  assert.equal(modelWithDisconnectedCenter.supports_image_generation, false);
  assert.equal(modelWithDisconnectedCenter.image_generation_auto_authorized, true, 'authorization is independent of route readiness');

  let before = physicalCalls;
  const generatedFromBare = await handleRequest(gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', bare), mappedEnv, gatewayCtx);
  assert.equal(generatedFromBare.status, 200, await generatedFromBare.clone().text());
  assert.equal(generatedFromBare.headers.get('x-gateway-image-tool'), 'true');
  await generatedFromBare.text();
  assert.equal(physicalCalls, before + 1);

  before = physicalCalls;
  const generatedWithClientTools = await handleRequest(
    gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', mixedBody),
    mappedEnv,
    gatewayCtx,
  );
  assert.equal(generatedWithClientTools.status, 200);
  assert.equal(generatedWithClientTools.headers.get('x-gateway-image-tool'), 'true');
  await generatedWithClientTools.text();
  assert.equal(physicalCalls, before + 1);

  ordinarySelection = 'ordinary';
  before = physicalCalls;
  const ordinary = await handleRequest(gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', mixedBody), mappedEnv, gatewayCtx);
  assert.equal(ordinary.status, 200);
  assert.deepEqual((await ordinary.json()).choices[0].message.tool_calls, [ordinaryCall]);
  assert.equal(ordinary.headers.get('x-gateway-image-tool'), null);
  const streamedOrdinary = await handleRequest(
    gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', {
      ...mixedBody,
      stream: true,
      stream_options: { include_usage: true },
    }),
    mappedEnv,
    gatewayCtx,
  );
  assert.equal(streamedOrdinary.status, 200);
  const frames = await streamedOrdinary.text();
  assert.match(frames, /data: \[DONE\]/);
  const delta = JSON.parse(
    frames
      .split('\n')
      .find((line) => line.startsWith('data: {'))
      .slice(6),
  );
  assert.deepEqual(delta.choices[0].delta.tool_calls, [{ ...ordinaryCall, index: 0 }]);
  assert.equal(physicalCalls, before, 'ordinary client tool calls are returned untouched without billable generation');

  const legacyMixed = await handleRequest(
    gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', {
      ...autoBody,
      tools: [...autoBody.tools, ordinaryTool],
    }),
    toolEnv,
    gatewayCtx,
  );
  assert.equal(legacyMixed.status, 200);
  assert.deepEqual((await legacyMixed.json()).choices[0].message.tool_calls, [ordinaryCall]);
  assert.equal(physicalCalls, before, 'legacy explicit metadata clients also retain ordinary tools');

  for (const bad of ['mixed', 'duplicate', 'undeclared'] as const) {
    ordinarySelection = bad;
    const rejected = await handleRequest(gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', mixedBody), mappedEnv, gatewayCtx);
    assert.equal(rejected.status, 502, await rejected.clone().text());
    assert.equal(rejected.headers.get('x-gateway-error-code'), 'gateway_image_tool_selection_invalid');
    assert.equal(physicalCalls, before, 'ambiguous selections fail before any paid image call');
  }
  ordinarySelection = undefined;
  shouldReturnOnlyText = true;
  const plainSelection = await handleRequest(gatewayImageRequest('backend-agent-test-key', '/v1/chat/completions', bare), mappedEnv, gatewayCtx);
  assert.equal(plainSelection.status, 200);
  assert.equal((await plainSelection.json()).choices[0].message.content, 'No image requested.');
  assert.equal(physicalCalls, before);

  expectNative = true;
  for (const [key, requestBody, testEnv] of [
    ['backend-agent-test-key', bare, toolEnv], // no operator opt-in
    ['frontend-air-test-key', bare, mappedEnv], // not AGENT
    ['backend-agent-test-key', bare, targetDeniedEnv], // target not on allowlist
    ['backend-agent-test-key', { ...mixedBody, tool_choice: 'none' }, mappedEnv],
    ['backend-agent-test-key', { ...mixedBody, tool_choice: { type: 'function', function: { name: 'read_file' } } }, mappedEnv],
  ] as const) {
    const native = await handleRequest(gatewayImageRequest(key, '/v1/chat/completions', requestBody), testEnv, gatewayCtx);
    assert.equal(native.status, 200, await native.clone().text());
    assert.equal((await native.json()).choices[0].message.content, 'Native text.');
  }
  expectNative = false;
  assert.equal(physicalCalls, before, 'non-opted-in and non-authorized turns stay on native routing');

  // Reproduce cancellation at the boundary before a billable follow-up.
  const cancelled = new AbortController();
  let cancelledImageInvocations = 0;
  const cancelledAuto = await runAutomaticImageTool({
    request: new Request('https://gateway.example/v1/chat/completions', { signal: cancelled.signal }),
    env: mappedEnv,
    body: autoBody,
    auth: directToolAuth,
    knownModels: new Set(['Max', imageModel]),
    requestedModel: 'Max',
    requestId: childMetricsHeaders['x-request-id'],
    deadlineMs: Date.now() + 60_000,
    executeChat: async () => {
      cancelled.abort();
      return Response.json({ choices: [{ message: { role: 'assistant', tool_calls: [imageCall] } }] });
    },
    executeImage: async () => {
      cancelledImageInvocations++;
      return new Response(null, { status: 502 });
    },
  });
  assert.equal(cancelledImageInvocations, 0, 'a cancelled selection must not dispatch billable image generation');
  assert.equal(cancelledAuto.status, 499);
  assert.equal(cancelledAuto.headers.get('x-should-retry'), 'false');
  const preCancelled = new AbortController();
  preCancelled.abort();
  const explicitCancelled = await runExplicitImageTool({
    request: new Request('https://gateway.example/v1/chat/completions', { signal: preCancelled.signal }),
    env: toolEnv,
    body: toolChatBody(),
    auth: directToolAuth,
    knownModels: new Set(['Max', imageModel]),
    requestedModel: 'Max',
    requestId: childMetricsHeaders['x-request-id'],
    execute: async () => {
      cancelledImageInvocations++;
      return new Response(null, { status: 502 });
    },
  });
  assert.equal(cancelledImageInvocations, 0, 'a cancelled explicit request must not dispatch image generation');
  assert.equal(explicitCancelled.status, 499);
  const cancelAfterImage = new AbortController();
  let stagesAfterImage = 0;
  const cancelledAfterImage = await runExplicitImageTool({
    request: new Request('https://gateway.example/v1/chat/completions', { signal: cancelAfterImage.signal }),
    env: toolEnv,
    body: toolChatBody(),
    auth: directToolAuth,
    knownModels: new Set(['Max', imageModel]),
    requestedModel: 'Max',
    requestId: childMetricsHeaders['x-request-id'],
    execute: async () => {
      stagesAfterImage++;
      cancelAfterImage.abort();
      return Response.json({ data: [{ b64_json: imageToolPng }] });
    },
  });
  assert.equal(stagesAfterImage, 1, 'cancellation after image generation must not dispatch the final text request or replay generation');
  assert.equal(cancelledAfterImage.status, 499);

  console.log('Standard agent auto tool compatibility, model opt-in, mixed tool streaming, and zero-replay guard passed.');
  console.log('Full Gateway -> Generation Center -> mocked Provider, authorization, and zero-retry contracts passed.');
  console.log('Private generation center contracts passed.');
} finally {
  globalThis.fetch = originalFetch;
}
