import type { ExecutionContextLike, GatewayEnv } from '../../packages/contracts/runtime.ts';
import { coreReady } from '../../rust/core.ts';
import { sanitizedInternalErrorForRoute } from '../../src/observability/diagnostic-endpoints.ts';
import { gatewayStats, isCountedRoute, startGatewayStats, trackClientResponse } from '../../src/observability/gateway-stats.ts';
import { startTokenStats } from '../../src/observability/token-usage.ts';
import { detectRoute, normalizePath, type RequestRouteContext } from './policy/router.ts';
import { handleRequest } from './request-handler.ts';

export default {
  async fetch(request: Request, env: GatewayEnv, ctx: ExecutionContextLike): Promise<Response> {
    const logicalRequestStartMs = Date.now();
    if (!coreReady()) {
      try {
        const { initRustCore } = await import('./rust-core-init.ts');
        await initRustCore();
      } catch {
        // The Rust core is the production decision path: a Workers runtime that
        // cannot instantiate the bundled module must fail closed instead of
        // silently serving from a second implementation.
        return new Response(JSON.stringify({ error: { message: 'Gateway core is unavailable; retry shortly.', type: 'gateway_unavailable' } }), {
          status: 503,
          headers: { 'content-type': 'application/json; charset=utf-8', 'retry-after': '5' },
        });
      }
    }
    const now = Date.now();
    startGatewayStats(now);
    startTokenStats(now);
    const requestUrl = new URL(request.url);
    const pathname = normalizePath(requestUrl.pathname);
    const method = request.method.toUpperCase();
    const route = detectRoute(method, pathname);
    const routeContext: RequestRouteContext = { url: requestUrl, pathname, route, logicalRequestStartMs };
    const counted = isCountedRoute(method, pathname);
    if (counted) {
      gatewayStats.requests++;
      gatewayStats.activeRequests++;
    }
    try {
      const response = await handleRequest(request, env, ctx, routeContext);
      return counted ? trackClientResponse(response) : response;
    } catch (error) {
      if (counted) {
        gatewayStats.activeRequests = Math.max(0, gatewayStats.activeRequests - 1);
        gatewayStats.failures++;
        if (request.signal?.aborted) gatewayStats.cancellations++;
      }
      console.error('unhandled gateway error:', (error as Error)?.message || error);
      return sanitizedInternalErrorForRoute(request, env, route, crypto.randomUUID().slice(0, 8));
    }
  },
};
