import type { ExecutionTransport } from '../../../packages/contracts/execution.ts';
import { buildExecutionHeaders } from '../../../packages/contracts/execution.ts';
import type { GatewayEnv } from '../../../packages/contracts/runtime.ts';
import type { RuntimeNode } from '../../../src/types/node.ts';

type GenerationService = ExecutionTransport;
type ConfiguredGenerationService = { service: GenerationService; key: string };

export type GenerationInvocation = {
  request: Request;
  requestId: string;
  traceparent?: string;
  node: RuntimeNode;
  logicalModel: string;
  deadlineMs: number;
  body: string;
  signal?: AbortSignal;
};

export class GenerationCenterUnavailable extends Error {
  constructor() {
    super('Private image-generation center is not available.');
    this.name = 'GenerationCenterUnavailable';
  }
}

function serviceOf(env: GatewayEnv): ConfiguredGenerationService {
  const service = env.AIG_GENERATION_SERVICE as GenerationService | undefined;
  const key = env.AIG_GENERATION_AUTH_KEY;
  if (!service || typeof service.fetch !== 'function' || typeof key !== 'string' || key.length < 32) {
    throw new GenerationCenterUnavailable();
  }
  return { service, key };
}

function buildGenerationRequestWithKey(invocation: GenerationInvocation, key: string): Request {
  const headers = buildExecutionHeaders(
    {
      requestId: invocation.requestId,
      traceparent: invocation.traceparent,
      nodeId: invocation.node.id,
      logicalModel: invocation.logicalModel,
      surface: 'images_generations',
      deadlineMs: invocation.deadlineMs,
    },
    'x-aig-generation-auth',
    key,
  );
  return new Request('https://generation.internal/internal/execute', {
    method: 'POST',
    headers,
    body: invocation.body,
    signal: invocation.signal ?? invocation.request.signal,
  });
}

export function buildGenerationRequest(env: GatewayEnv, invocation: GenerationInvocation): Request {
  const { key } = serviceOf(env);
  return buildGenerationRequestWithKey(invocation, key);
}

export async function invokeGenerationNode(env: GatewayEnv, invocation: GenerationInvocation): Promise<Response> {
  const { service, key } = serviceOf(env);
  return service.fetch(buildGenerationRequestWithKey(invocation, key));
}
