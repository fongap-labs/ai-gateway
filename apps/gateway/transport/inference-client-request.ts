import { loadGatewayConfig } from '../../../packages/config-core/nodes.ts';
import { adoptInferredCredentialGroups, INFERRED_CREDENTIAL_GROUPS_HEADER } from '../../../packages/contracts/credential-groups.ts';
import type { ExecutionInputSurface, ExecutionTransport } from '../../../packages/contracts/execution.ts';
import { buildExecutionHeaders } from '../../../packages/contracts/execution.ts';
import type { InferenceStreamBudget } from '../../../packages/contracts/inference-stream-budget.ts';
import type { GatewayEnv } from '../../../packages/contracts/runtime.ts';
import type { RuntimeNode } from '../../../src/types/node.ts';
import type { Surface } from '../../../src/types/protocol.ts';

const privateRequestBodyEncoder = new TextEncoder();

export type InferenceInvocation = {
  request: Request;
  requestId: string;
  traceparent?: string;
  node: RuntimeNode;
  logicalModel: string;
  surface: Surface;
  inputSurface?: ExecutionInputSurface;
  preferNonstream?: true;
  returnObject?: true;
  returnStream?: true;
  streamBudget?: InferenceStreamBudget;
  displayModel?: string;
  reasoningPreference?: 'off' | 'low' | 'medium' | 'high' | 'max';
  deadlineMs: number;
  upstreamHeadersDeadlineMs?: number;
  bufferedResponseDeadlineMs?: number;
  body: string;
  signal?: AbortSignal;
};

export type InferenceCenter = 'inference' | 'perception';

export class InferenceCenterUnavailable extends Error {
  constructor() {
    super('Private inference center is not configured.');
    this.name = 'InferenceCenterUnavailable';
  }
}

type InferenceService = ExecutionTransport;
type ConfiguredInferenceService = { service: InferenceService; key: string };

function inferenceServiceConfig(env: GatewayEnv): ConfiguredInferenceService {
  const service = env.AIG_INFERENCE_SERVICE as InferenceService | undefined;
  const key = env.AIG_INFERENCE_AUTH_KEY;
  if (!service || typeof service.fetch !== 'function' || typeof key !== 'string' || key.length < 32) {
    throw new InferenceCenterUnavailable();
  }
  return { service, key };
}

export function configuredInferenceService(env: GatewayEnv): InferenceService {
  return inferenceServiceConfig(env).service;
}

function buildPrivateCenterRequest(invocation: InferenceInvocation, authHeader: string, key: string, destination: 'inference' | 'protocol'): Request {
  const headers = buildExecutionHeaders(
    {
      requestId: invocation.requestId,
      traceparent: invocation.traceparent,
      nodeId: invocation.node.id,
      logicalModel: invocation.logicalModel,
      surface: invocation.surface,
      deadlineMs: invocation.deadlineMs,
      upstreamHeadersDeadlineMs: invocation.upstreamHeadersDeadlineMs,
      bufferedResponseDeadlineMs: invocation.bufferedResponseDeadlineMs,
      inputSurface: invocation.inputSurface,
      preferNonstream: invocation.preferNonstream,
      returnObject: invocation.returnObject,
      returnStream: invocation.returnStream,
      streamBudget: invocation.streamBudget,
      displayModel: invocation.displayModel,
      reasoningPreference: invocation.reasoningPreference,
    },
    authHeader,
    key,
  );
  for (const name of ['accept', 'anthropic-version', 'anthropic-beta', 'idempotency-key']) {
    const value = invocation.request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const body = privateRequestBodyEncoder.encode(invocation.body);
  headers.set('content-length', String(body.byteLength));
  return new Request(`https://${destination}.internal/internal/execute`, {
    method: 'POST',
    headers,
    body,
    signal: invocation.signal ?? invocation.request.signal,
  });
}

export function buildInferenceRequest(env: GatewayEnv, invocation: InferenceInvocation): Request {
  const { key } = inferenceServiceConfig(env);
  return buildPrivateCenterRequest(invocation, 'x-aig-inference-auth', key, 'inference');
}

function protocolServiceConfig(env: GatewayEnv, service: InferenceService | undefined): ConfiguredInferenceService {
  const key = env.AIG_PROTOCOL_AUTH_KEY;
  if (!service || typeof service.fetch !== 'function' || typeof key !== 'string' || key.length < 32) {
    throw new InferenceCenterUnavailable();
  }
  return { service, key };
}

export function buildProtocolExecutionRequest(env: GatewayEnv, invocation: InferenceInvocation): Request {
  const { key } = protocolServiceConfig(env, env.AIG_PROTOCOL_SERVICE as InferenceService | undefined);
  return buildPrivateCenterRequest(invocation, 'x-aig-protocol-auth', key, 'protocol');
}

export async function invokeInferenceNode(env: GatewayEnv, invocation: InferenceInvocation): Promise<Response> {
  const protocolService = invocation.inputSurface ? (env.AIG_PROTOCOL_SERVICE as InferenceService | undefined) : undefined;
  const useProtocol = protocolService !== undefined;
  const configured = useProtocol ? protocolServiceConfig(env, protocolService) : inferenceServiceConfig(env);
  const response = await configured.service.fetch(
    buildPrivateCenterRequest(
      invocation,
      useProtocol ? 'x-aig-protocol-auth' : 'x-aig-inference-auth',
      configured.key,
      useProtocol ? 'protocol' : 'inference',
    ),
  );
  const groups = response.headers.get(INFERRED_CREDENTIAL_GROUPS_HEADER);
  if (groups === null) return response;
  adoptInferredCredentialGroups(loadGatewayConfig(env).nodes, groups);
  const headers = new Headers(response.headers);
  headers.delete(INFERRED_CREDENTIAL_GROUPS_HEADER);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
