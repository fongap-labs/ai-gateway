import { hasImageInput } from '../../packages/contracts/image-input.ts';
import { generatedImageMime } from '../../packages/contracts/image-media.ts';
import { validateImageGenerationRequest } from '../../packages/contracts/image-request.ts';
import type { GatewayEnv } from '../../packages/contracts/runtime.ts';
import { loadModelsConfig } from '../../src/config/models.ts';
import { corsHeaders, readBodyTextBounded } from '../../src/protocol/http.ts';
import { extractOpenAITextContent, synthesizeSseFromCompletion } from '../../src/protocol/openai.ts';
import type { AuthResult, RequestMetricsContext } from '../../src/types/request.ts';
import { authorizeModel, resolveClientModel } from './policy/model-authz.ts';
import { gatewayError } from './response/errors.ts';

const IMAGE_TOOL_NAME = 'generate_image';
const MAX_IMAGE_TOOL_REPLY = 8 * 1024 * 1024;
const REQUEST_DIAGNOSTIC_HEADERS = [
  'x-request-id',
  'x-gateway-attempts',
  'x-gateway-dispatches',
  'x-gateway-failover',
  'x-gateway-node',
  'x-gateway-tier',
] as const;

function preserveToolErrorDiagnostics(error: Response, source?: Response, requestMetrics?: RequestMetricsContext): Response {
  if (!source && !requestMetrics?.failover) return error;
  const headers = new Headers(error.headers);
  for (const name of REQUEST_DIAGNOSTIC_HEADERS) {
    const value = source?.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (requestMetrics?.failover) {
    headers.set('x-gateway-dispatches', String(requestMetrics.dispatches));
    headers.set('x-gateway-attempts', String(requestMetrics.logicalAttempts));
    headers.set('x-gateway-failover', 'true');
  }
  return new Response(error.body, { status: error.status, statusText: error.statusText, headers });
}

export function isExplicitImageToolCall(body: Record<string, unknown>): boolean {
  const choice = body.tool_choice;
  if (!choice || typeof choice !== 'object' || Array.isArray(choice)) return false;
  const functionChoice = (choice as Record<string, unknown>).function;
  return (
    (choice as Record<string, unknown>).type === 'function' &&
    !!functionChoice &&
    typeof functionChoice === 'object' &&
    (functionChoice as Record<string, unknown>).name === IMAGE_TOOL_NAME
  );
}

export async function runExplicitImageTool({
  request,
  env,
  body,
  auth,
  knownModels,
  requestedModel,
  requestId,
  requestMetrics,
  execute,
}: {
  request: Request;
  env: GatewayEnv;
  body: Record<string, unknown>;
  auth: AuthResult;
  knownModels: ReadonlySet<string>;
  requestedModel: string;
  requestId: string;
  requestMetrics?: RequestMetricsContext;
  execute: (subrequest: Request) => Promise<Response>;
}): Promise<Response> {
  const fail = (status: number, message: string, code: string, source?: Response) => {
    const error = gatewayError(request, env, 'openai_chat', status, message, requestId, undefined, undefined, code);
    return preserveToolErrorDiagnostics(error, source, requestMetrics);
  };

  if (auth.mode !== 'grouped' || !auth.authorized || auth.group !== 'AGENT') {
    return fail(403, 'Image generation requires the authorized AGENT tool key.', 'gateway_image_tool_unauthorized');
  }
  const tools = body.tools;
  if (
    !Array.isArray(tools) ||
    !tools.some((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
      const fn = (entry as Record<string, unknown>).function;
      return (
        (entry as Record<string, unknown>).type === 'function' &&
        !!fn &&
        typeof fn === 'object' &&
        (fn as Record<string, unknown>).name === IMAGE_TOOL_NAME
      );
    })
  ) {
    return fail(400, 'Declare generate_image in tools before selecting it.', 'gateway_image_tool_undeclared');
  }
  if (hasImageInput(body)) {
    return fail(400, 'Image editing is not supported by generate_image.', 'gateway_image_tool_edit_unsupported');
  }
  const metadata = body.metadata;
  const options = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? (metadata as Record<string, unknown>) : {};
  if (typeof options.aig_image_model !== 'string' || !options.aig_image_model.trim()) {
    return fail(400, 'metadata.aig_image_model must name a configured image model.', 'gateway_image_tool_model_required');
  }
  const imageModel = resolveClientModel(options.aig_image_model, knownModels);
  const imageConfig = loadModelsConfig(env)[imageModel];
  if (
    authorizeModel(imageModel, knownModels, auth).allowed !== true ||
    imageConfig?.policy.visibility !== 'internal' ||
    !imageConfig.catalog.modalities?.input.includes('text') ||
    !imageConfig.catalog.modalities.output.includes('image')
  ) {
    return fail(403, 'The image tool model is not authorized.', 'gateway_image_tool_model_unauthorized');
  }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const lastUser = [...messages].reverse().find((entry) => entry && typeof entry === 'object' && entry.role === 'user');
  const prompt = lastUser ? extractOpenAITextContent(lastUser.content).trim() : '';
  const imageBody = { model: imageModel, prompt, size: options.aig_image_size ?? '1024x1024', n: 1, response_format: 'b64_json' };
  const validationError = validateImageGenerationRequest(imageBody);
  if (validationError) return fail(400, validationError, 'gateway_image_tool_invalid_request');

  const headers = new Headers({ 'content-type': 'application/json' });
  for (const name of ['authorization', 'x-api-key', 'x-gateway-deadline-ms']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  let response: Response;
  try {
    response = await execute(
      new Request(new URL('/v1/images/generations', request.url), {
        method: 'POST',
        headers,
        body: JSON.stringify(imageBody),
        signal: request.signal,
      }),
    );
  } catch {
    return fail(502, 'Image tool result is unknown and must not be retried automatically.', 'gateway_image_tool_outcome_unknown');
  }
  if (!response.ok) {
    return fail(502, 'Image generation failed; automatic replay disabled.', 'gateway_image_tool_failed', response);
  }
  const result = await readBodyTextBounded(response, MAX_IMAGE_TOOL_REPLY);
  if (result.isTruncated || !result.text) {
    return fail(502, 'Image tool reply is missing or too large.', 'gateway_image_tool_reply_invalid', response);
  }
  let image: unknown;
  try {
    const json = JSON.parse(result.text) as { data?: Array<{ b64_json?: unknown }> };
    image = json.data?.[0]?.b64_json;
  } catch {}
  if (typeof image !== 'string' || !image || image.length > MAX_IMAGE_TOOL_REPLY) {
    return fail(502, 'Image tool returned no valid image.', 'gateway_image_tool_reply_invalid', response);
  }
  const mediaType = generatedImageMime(image);
  if (!mediaType) {
    return fail(502, 'Image tool returned unsupported or invalid image data.', 'gateway_image_tool_reply_invalid', response);
  }
  const content = `![Generated image](data:${mediaType};base64,${image})`;
  const finalBody: Record<string, unknown> = {
    ...body,
    model: requestedModel,
    messages: [
      ...messages,
      { role: 'user', content: 'The image generation completed successfully. Write the final response to the original request.' },
    ],
    stream: false,
  };
  delete finalBody.tools;
  delete finalBody.tool_choice;
  delete finalBody.stream_options;
  const finalMetadata =
    finalBody.metadata && typeof finalBody.metadata === 'object' && !Array.isArray(finalBody.metadata)
      ? { ...(finalBody.metadata as Record<string, unknown>) }
      : undefined;
  if (finalMetadata) {
    delete finalMetadata.aig_image_model;
    delete finalMetadata.aig_image_size;
    if (Object.keys(finalMetadata).length) finalBody.metadata = finalMetadata;
    else delete finalBody.metadata;
  }
  let textResponse: Response;
  try {
    textResponse = await execute(
      new Request(new URL('/v1/chat/completions', request.url), {
        method: 'POST',
        headers,
        body: JSON.stringify(finalBody),
        signal: request.signal,
      }),
    );
  } catch {
    return fail(
      502,
      'Image generation completed, but the text model could not prepare a final reply; automatic image replay is disabled.',
      'gateway_image_tool_final_reply_failed',
    );
  }
  if (!textResponse.ok) {
    return fail(
      502,
      'Image generation completed, but the text model could not prepare a final reply; automatic image replay is disabled.',
      'gateway_image_tool_final_reply_failed',
      textResponse,
    );
  }
  const finalResult = await readBodyTextBounded(textResponse, MAX_IMAGE_TOOL_REPLY);
  if (finalResult.isTruncated || !finalResult.text) {
    return fail(502, 'The final text-model reply is missing or too large.', 'gateway_image_tool_final_reply_invalid', textResponse);
  }
  let completion: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(finalResult.text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid');
    completion = parsed as Record<string, unknown>;
  } catch {
    return fail(502, 'The final text-model reply is invalid.', 'gateway_image_tool_final_reply_invalid', textResponse);
  }
  const choice = Array.isArray(completion.choices) ? completion.choices[0] : null;
  const message = choice && typeof choice === 'object' ? (choice as Record<string, unknown>).message : null;
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return fail(502, 'The final text-model reply has no assistant message.', 'gateway_image_tool_final_reply_invalid', textResponse);
  }
  const finalMessage = message as Record<string, unknown>;
  const finalText = finalMessage.content;
  finalMessage.content =
    typeof finalText === 'string'
      ? finalText
        ? `${finalText}\n\n${content}`
        : content
      : Array.isArray(finalText)
        ? [...finalText, { type: 'text', text: content }]
        : content;
  completion.model = requestedModel;
  const extraHeaders: Record<string, string> = {
    'x-gateway-image-tool': 'true',
    'cache-control': 'no-store',
    'x-request-id': requestId,
  };
  for (const name of ['x-gateway-attempts', 'x-gateway-dispatches', 'x-gateway-failover', 'x-gateway-node', 'x-gateway-tier']) {
    const value = textResponse.headers.get(name);
    if (value) extraHeaders[name] = value;
  }
  if (body.stream === true) {
    return synthesizeSseFromCompletion(completion, env, request, extraHeaders);
  }
  return new Response(JSON.stringify(completion), {
    status: 200,
    headers: {
      'content-type': 'application/json;charset=UTF-8',
      ...extraHeaders,
      ...corsHeaders(request, env),
    },
  });
}

export function isAutomaticImageToolCall(body: Record<string, unknown>): boolean {
  const tools = body.tools;
  const metadata = body.metadata;
  if (body.tool_choice !== 'auto' || !Array.isArray(tools) || tools.length !== 1) return false;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false;
  if (typeof (metadata as Record<string, unknown>).aig_image_model !== 'string') return false;
  const tool = tools[0];
  if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return false;
  const fn = (tool as Record<string, unknown>).function;
  return (
    (tool as Record<string, unknown>).type === 'function' &&
    !!fn &&
    typeof fn === 'object' &&
    (fn as Record<string, unknown>).name === IMAGE_TOOL_NAME
  );
}

export async function runAutomaticImageTool({
  request,
  env,
  body,
  auth,
  knownModels,
  requestedModel,
  requestId,
  requestMetrics,
  deadlineMs,
  executeChat,
  executeImage,
}: {
  request: Request;
  env: GatewayEnv;
  body: Record<string, unknown>;
  auth: AuthResult;
  knownModels: ReadonlySet<string>;
  requestedModel: string;
  requestId: string;
  requestMetrics?: RequestMetricsContext;
  deadlineMs: number;
  executeChat: (request: Request) => Promise<Response>;
  executeImage: (request: Request) => Promise<Response>;
}): Promise<Response> {
  const fail = (status: number, message: string, code: string) =>
    preserveToolErrorDiagnostics(
      gatewayError(request, env, 'openai_chat', status, message, requestId, undefined, undefined, code),
      undefined,
      requestMetrics,
    );
  if (!auth.authorized || auth.mode !== 'grouped' || auth.group !== 'AGENT') {
    return fail(403, 'Automatic image tools require an AGENT key.', 'gateway_image_tool_unauthorized');
  }
  if (hasImageInput(body)) {
    return fail(400, 'Automatic image editing is not supported.', 'gateway_image_tool_edit_unsupported');
  }
  const metadata = body.metadata as Record<string, unknown>;
  const imageModel = resolveClientModel(String(metadata.aig_image_model), knownModels);
  const imageConfig = loadModelsConfig(env)[imageModel];
  if (
    authorizeModel(imageModel, knownModels, auth).allowed !== true ||
    imageConfig?.policy.visibility !== 'internal' ||
    !imageConfig.catalog.modalities?.input.includes('text') ||
    !imageConfig.catalog.modalities.output.includes('image')
  ) {
    return fail(403, 'The automatic image tool model is not authorized.', 'gateway_image_tool_model_unauthorized');
  }
  if (Date.now() >= deadlineMs) {
    return fail(504, 'Automatic image tool deadline expired before model selection.', 'gateway_image_tool_deadline_expired');
  }
  const decisionMetadata = { ...metadata };
  delete decisionMetadata.aig_image_model;
  delete decisionMetadata.aig_image_size;
  const decisionBody: Record<string, unknown> = { ...body, stream: false };
  if (Object.keys(decisionMetadata).length) decisionBody.metadata = decisionMetadata;
  else delete decisionBody.metadata;
  const headers = new Headers({ 'content-type': 'application/json', 'x-gateway-deadline-ms': String(deadlineMs) });
  for (const name of ['authorization', 'x-api-key']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const decisionRequest = new Request(new URL('/v1/chat/completions', request.url), {
    method: 'POST',
    headers,
    body: JSON.stringify(decisionBody),
    signal: request.signal,
  });
  let decision: Response;
  try {
    decision = await executeChat(decisionRequest);
  } catch {
    return fail(502, 'The text model could not select an image tool.', 'gateway_image_tool_selection_failed');
  }
  if (!decision.ok) return decision;
  const result = await readBodyTextBounded(decision, 1024 * 1024, deadlineMs);
  if (!result.text || result.isTruncated) {
    return fail(502, 'The image tool selection reply is invalid or too large.', 'gateway_image_tool_selection_invalid');
  }
  let completion: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(result.text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid');
    completion = parsed as Record<string, unknown>;
  } catch {
    return fail(502, 'The text model did not return a Chat completion.', 'gateway_image_tool_selection_invalid');
  }
  const choice = Array.isArray(completion.choices) ? completion.choices[0] : null;
  const message = choice && typeof choice === 'object' ? (choice as Record<string, unknown>).message : null;
  const calls = message && typeof message === 'object' ? (message as Record<string, unknown>).tool_calls : null;
  if (!Array.isArray(calls) || calls.length === 0) {
    const gatewayHeaders: Record<string, string> = {};
    for (const name of ['x-gateway-attempts', 'x-gateway-dispatches', 'x-gateway-failover', 'x-gateway-node', 'x-gateway-tier']) {
      const value = decision.headers.get(name);
      if (value) gatewayHeaders[name] = value;
    }
    if (body.stream === true) return synthesizeSseFromCompletion(completion, env, request, gatewayHeaders);
    return new Response(result.text, {
      status: 200,
      headers: {
        'content-type': 'application/json;charset=UTF-8',
        'cache-control': 'no-store',
        'x-request-id': requestId,
        ...gatewayHeaders,
        ...corsHeaders(request, env),
      },
    });
  }
  if (calls.length !== 1) {
    return fail(502, 'The text model selected multiple image tools; no image was generated.', 'gateway_image_tool_selection_invalid');
  }
  const fn = calls[0] && typeof calls[0] === 'object' ? (calls[0] as Record<string, unknown>).function : null;
  if (!fn || typeof fn !== 'object' || (fn as Record<string, unknown>).name !== IMAGE_TOOL_NAME) {
    return fail(502, 'The text model selected an undeclared tool.', 'gateway_image_tool_selection_invalid');
  }
  const args = (fn as Record<string, unknown>).arguments;
  let extraPrompt = '';
  if (typeof args === 'string' && args.trim()) {
    try {
      const parsed: unknown = JSON.parse(args);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid');
      const argPrompt = (parsed as Record<string, unknown>).prompt;
      if (argPrompt !== undefined && (typeof argPrompt !== 'string' || !argPrompt.trim() || argPrompt.length > 2048)) {
        throw new Error('invalid');
      }
      extraPrompt = typeof argPrompt === 'string' ? argPrompt : '';
    } catch {
      return fail(502, 'The image tool arguments are malformed.', 'gateway_image_tool_selection_invalid');
    }
  } else if (args !== undefined) {
    return fail(502, 'The image tool arguments must be JSON.', 'gateway_image_tool_selection_invalid');
  }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const selectedBody = {
    ...body,
    tool_choice: { type: 'function', function: { name: IMAGE_TOOL_NAME } },
    messages: extraPrompt ? [...messages, { role: 'user', content: extraPrompt }] : messages,
  };
  const imageContext = new Request(request.url, { headers, signal: request.signal });
  return runExplicitImageTool({
    request: imageContext,
    env,
    body: selectedBody,
    auth,
    knownModels,
    requestedModel,
    requestId,
    requestMetrics,
    execute: executeImage,
  });
}
