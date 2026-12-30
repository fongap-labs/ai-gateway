import { hasImageInput } from '../../packages/contracts/image-input.ts';
import { generatedImageMime } from '../../packages/contracts/image-media.ts';
import { validateImageGenerationRequest } from '../../packages/contracts/image-request.ts';
import type { GatewayEnv } from '../../packages/contracts/runtime.ts';
import { loadModelsConfig, resolveGenerationModel } from '../../src/config/models.ts';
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

function functionName(tool: unknown): string | undefined {
  if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return undefined;
  const entry = tool as Record<string, unknown>;
  if (entry.type !== 'function' || !entry.function || typeof entry.function !== 'object' || Array.isArray(entry.function)) return undefined;
  const name = (entry.function as Record<string, unknown>).name;
  return typeof name === 'string' ? name : undefined;
}

function declaresImageTool(body: Record<string, unknown>): boolean {
  return Array.isArray(body.tools) && body.tools.some((tool) => functionName(tool) === IMAGE_TOOL_NAME);
}

function metadataOf(body: Record<string, unknown>): Record<string, unknown> {
  const value = body.metadata;
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function resolveImageToolModel(body: Record<string, unknown>, env: GatewayEnv, requestedModel: string): string | undefined {
  const options = metadataOf(body);
  // An explicit but invalid override must never fall back to another paid model.
  if (Object.hasOwn(options, 'aig_image_model')) {
    return typeof options.aig_image_model === 'string' && options.aig_image_model.trim() ? options.aig_image_model : undefined;
  }
  return resolveGenerationModel(loadModelsConfig(env), requestedModel) ?? undefined;
}

const AUTO_IMAGE_TOOL = {
  type: 'function',
  function: {
    name: IMAGE_TOOL_NAME,
    description:
      'Generate one new image only when the user explicitly requests an image. Select this tool alone. Do not use for reading or editing images.',
    parameters: { type: 'object', properties: { prompt: { type: 'string', description: 'The image to generate.' } }, required: ['prompt'] },
  },
} as const;

/**
 * Existing explicit tool+metadata clients keep their contract. An operator may opt a tool-capable logical model
 * into automatic Gateway-hosted image generation. Only authorized AGENT clients and non-image turns opt in;
 * disabled/forced ordinary tools and non-opted-in deployments retain their native path.
 */
export function prepareAutomaticImageToolBody(
  body: Record<string, unknown>,
  env: GatewayEnv,
  auth: AuthResult,
  knownModels: ReadonlySet<string>,
  requestedModel: string,
): Record<string, unknown> | null {
  if (body.tool_choice !== undefined && body.tool_choice !== 'auto') return null;
  if (isAutomaticImageToolCall(body)) return { ...body, tool_choice: 'auto' };
  if (auth.mode !== 'grouped' || !auth.authorized || auth.group !== 'AGENT' || hasImageInput(body)) return null;
  if (body.metadata !== undefined && (!body.metadata || typeof body.metadata !== 'object' || Array.isArray(body.metadata))) return null;
  const metadata = metadataOf(body);
  if (Object.hasOwn(metadata, 'aig_image_model')) return null;
  if (body.tools !== undefined && !Array.isArray(body.tools)) return null;
  const model = resolveGenerationModel(loadModelsConfig(env), requestedModel);
  if (!model || !authorizeModel(model, knownModels, auth).allowed) return null;
  const tools = Array.isArray(body.tools) ? body.tools : [];
  return {
    ...body,
    tools: declaresImageTool(body) ? tools : [...tools, AUTO_IMAGE_TOOL],
    tool_choice: 'auto',
    metadata: { ...metadata, aig_image_model: model },
  };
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
    const error = gatewayError(
      request,
      env,
      'openai_chat',
      status,
      message,
      requestId,
      undefined,
      status === 499 ? { 'x-should-retry': 'false' } : undefined,
      code,
    );
    return preserveToolErrorDiagnostics(error, source, requestMetrics);
  };

  if (auth.mode !== 'grouped' || !auth.authorized || auth.group !== 'AGENT') {
    return fail(403, 'Image generation requires the authorized AGENT tool key.', 'gateway_image_tool_unauthorized');
  }
  if (!declaresImageTool(body)) {
    return fail(400, 'Declare generate_image in tools before selecting it.', 'gateway_image_tool_undeclared');
  }
  if ((body.tools as unknown[]).filter((tool) => functionName(tool) === IMAGE_TOOL_NAME).length !== 1) {
    return fail(400, 'Declare the Gateway image tool exactly once.', 'gateway_image_tool_undeclared');
  }
  if (hasImageInput(body)) {
    return fail(400, 'Image editing is not supported by generate_image.', 'gateway_image_tool_edit_unsupported');
  }
  if (body.metadata !== undefined && (!body.metadata || typeof body.metadata !== 'object' || Array.isArray(body.metadata))) {
    return fail(400, 'Image tool metadata must be an object.', 'gateway_image_tool_invalid_request');
  }
  const options = metadataOf(body);
  const target = resolveImageToolModel(body, env, requestedModel);
  if (!target) {
    return fail(400, 'Declare generation_model or metadata.aig_image_model to select a configured image model.', 'gateway_image_tool_model_required');
  }
  const imageModel = resolveClientModel(target, knownModels);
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
  if (request.signal.aborted) return fail(499, 'Client cancelled the image tool request.', 'client_aborted');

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
    if (request.signal.aborted) return fail(499, 'Client cancelled the image tool request.', 'client_aborted');
    return fail(502, 'Image tool result is unknown and must not be retried automatically.', 'gateway_image_tool_outcome_unknown');
  }
  if (request.signal.aborted) {
    void response.body?.cancel().catch(() => {});
    return fail(499, 'Client cancelled the image tool request; no automatic replay.', 'client_aborted', response);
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
  delete finalBody.parallel_tool_calls;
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
  // Generation is a paid side effect. After cancellation, do not start a
  // final text request or replay the image even if the Provider returned data.
  if (request.signal.aborted) return fail(499, 'Client cancelled the image tool request; no automatic replay.', 'client_aborted');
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
    if (request.signal.aborted) return fail(499, 'Client cancelled the image tool request; no automatic replay.', 'client_aborted');
    return fail(
      502,
      'Image generation completed, but the text model could not prepare a final reply; automatic image replay is disabled.',
      'gateway_image_tool_final_reply_failed',
    );
  }
  if (request.signal.aborted) {
    void textResponse.body?.cancel().catch(() => {});
    return fail(499, 'Client cancelled the image tool request; no automatic replay.', 'client_aborted', textResponse);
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
  return (
    (body.tool_choice === undefined || body.tool_choice === 'auto') && declaresImageTool(body) && typeof metadataOf(body).aig_image_model === 'string'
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
      gatewayError(
        request,
        env,
        'openai_chat',
        status,
        message,
        requestId,
        undefined,
        status === 499 ? { 'x-should-retry': 'false' } : undefined,
        code,
      ),
      undefined,
      requestMetrics,
    );
  if (!auth.authorized || auth.mode !== 'grouped' || auth.group !== 'AGENT') {
    return fail(403, 'Automatic image tools require an AGENT key.', 'gateway_image_tool_unauthorized');
  }
  if (hasImageInput(body)) {
    return fail(400, 'Automatic image editing is not supported.', 'gateway_image_tool_edit_unsupported');
  }
  if (!Array.isArray(body.tools) || body.tools.filter((tool) => functionName(tool) === IMAGE_TOOL_NAME).length !== 1) {
    return fail(400, 'Declare the Gateway image tool exactly once.', 'gateway_image_tool_undeclared');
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
  if (request.signal.aborted) return fail(499, 'Client cancelled the image tool request.', 'client_aborted');
  if (Date.now() >= deadlineMs) {
    return fail(504, 'Automatic image tool deadline expired before model selection.', 'gateway_image_tool_deadline_expired');
  }
  const decisionMetadata = { ...metadata };
  delete decisionMetadata.aig_image_model;
  delete decisionMetadata.aig_image_size;
  const decisionBody: Record<string, unknown> = { ...body, stream: false };
  delete decisionBody.stream_options;
  // Some compatibility Providers reject extra protocol flags; preserve the caller's parallel choice.
  // Any decision mixing a paid Gateway tool with another tool is checked before dispatch.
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
    if (request.signal.aborted) return fail(499, 'Client cancelled the image tool request.', 'client_aborted');
    return fail(502, 'The text model could not select an image tool.', 'gateway_image_tool_selection_failed');
  }
  if (request.signal.aborted) {
    void decision.body?.cancel().catch(() => {});
    return fail(499, 'Client cancelled the image tool request.', 'client_aborted');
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
  const choices = Array.isArray(completion.choices) ? completion.choices : [];
  if (choices.length === 0) return fail(502, 'The text model returned no Chat completion choices.', 'gateway_image_tool_selection_invalid');
  const calls: unknown[] = [];
  for (const choice of choices) {
    const message = choice && typeof choice === 'object' ? (choice as Record<string, unknown>).message : null;
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return fail(502, 'The text model returned no assistant message.', 'gateway_image_tool_selection_invalid');
    }
    const selected = (message as Record<string, unknown>).tool_calls;
    if (selected !== undefined && selected !== null && !Array.isArray(selected)) {
      return fail(502, 'The text model returned invalid tool calls.', 'gateway_image_tool_selection_invalid');
    }
    if (Array.isArray(selected)) calls.push(...selected);
  }
  const declaredNames = new Set((body.tools as unknown[]).map(functionName).filter(Boolean));
  if (calls.some((call) => !functionName(call) || !declaredNames.has(functionName(call)))) {
    return fail(502, 'The text model selected an undeclared tool.', 'gateway_image_tool_selection_invalid');
  }
  const imageCalls = calls.filter((call) => functionName(call) === IMAGE_TOOL_NAME);
  if (imageCalls.length === 0) {
    // No Gateway-owned tool selected: return the ordinary assistant text or client tool calls without executing them.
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
  if (choices.length !== 1 || calls.length !== 1) {
    return fail(
      502,
      'The text model selected image generation alongside another choice or tool; no image was generated.',
      'gateway_image_tool_selection_invalid',
    );
  }
  const fn = (imageCalls[0] as Record<string, unknown>).function as Record<string, unknown>;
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
  if (request.signal.aborted) return fail(499, 'Client cancelled the image tool request.', 'client_aborted');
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
