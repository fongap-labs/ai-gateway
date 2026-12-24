import type { ExecutionTransport } from '../../../packages/contracts/execution.ts';
import { buildExecutionHeaders } from '../../../packages/contracts/execution.ts';
import type { GatewayEnv } from '../../../packages/contracts/runtime.ts';
import type { InferenceInvocation } from './inference-client-request.ts';

const privateRequestBodyEncoder = new TextEncoder();

export class PerceptionCenterUnavailable extends Error {
  constructor() {
    super('Private perception center is not configured.');
    this.name = 'PerceptionCenterUnavailable';
  }
}

type ConfiguredPerceptionService = { service: ExecutionTransport; key: string };

function configuredPerceptionService(env: GatewayEnv): ConfiguredPerceptionService {
  const service = env.AIG_PERCEPTION_SERVICE as ExecutionTransport | undefined;
  const key = env.AIG_PERCEPTION_AUTH_KEY;
  if (!service || typeof service.fetch !== 'function' || typeof key !== 'string' || key.length < 32) {
    throw new PerceptionCenterUnavailable();
  }
  return { service, key };
}

function buildPerceptionRequestWithKey(invocation: InferenceInvocation, key: string): Request {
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
    'x-aig-perception-auth',
    key,
  );
  for (const name of ['accept', 'anthropic-version', 'anthropic-beta', 'idempotency-key']) {
    const value = invocation.request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const body = privateRequestBodyEncoder.encode(invocation.body);
  headers.set('content-length', String(body.byteLength));
  return new Request('https://perception.internal/internal/execute', {
    method: 'POST',
    headers,
    body,
    signal: invocation.signal ?? invocation.request.signal,
  });
}

export function buildPerceptionRequest(env: GatewayEnv, invocation: InferenceInvocation): Request {
  const { key } = configuredPerceptionService(env);
  return buildPerceptionRequestWithKey(invocation, key);
}

export async function invokePerceptionNode(env: GatewayEnv, invocation: InferenceInvocation): Promise<Response> {
  const { service, key } = configuredPerceptionService(env);
  return service.fetch(buildPerceptionRequestWithKey(invocation, key));
}
