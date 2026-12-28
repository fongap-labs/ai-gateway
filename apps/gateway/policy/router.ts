import type { RequestMetricsContext } from '../../../src/types/request.ts';

export const TIER_ORDER: readonly [1, 2] = [1, 2];

export type DetectedRoute =
  | 'openai_chat'
  | 'openai_responses'
  | 'openai_images'
  | 'anthropic_messages'
  | 'anthropic_count_tokens'
  | 'readiness'
  | 'health'
  | 'metrics'
  | 'models'
  | 'other';

export type RequestRouteContext = {
  url: URL;
  pathname: string;
  route: DetectedRoute;
  logicalRequestStartMs?: number;
  requestId?: string;
  requestMetrics?: RequestMetricsContext;
  /** Internal subrequests cannot recursively select a Gateway image tool. */
  skipImageToolSelection?: boolean;
};

export function normalizePath(pathname: string | undefined): string {
  const raw = String(pathname || '/');
  let normalized = raw;
  try {
    const url = new URL(raw, 'http://x');
    normalized = url.pathname;
  } catch {
    normalized = raw;
  }
  normalized = normalized.replace(/\/+$/, '').toLowerCase();
  if (normalized.startsWith('/v1/v1/')) {
    normalized = normalized.replace(/^\/v1\/v1\//, '/v1/');
  }
  return normalized || '/';
}

export function detectRoute(method: string, pathname: string): DetectedRoute {
  const verb = String(method).toUpperCase();
  if (verb === 'GET') {
    if (pathname === '/health/ready') return 'readiness';
    if (pathname === '/health') return 'health';
    if (pathname === '/metrics') return 'metrics';
    if (pathname === '/v1/models' || pathname === '/models') return 'models';
    return 'other';
  }
  if (verb !== 'POST') return 'other';
  if (pathname === '/v1/messages/count_tokens' || pathname === '/messages/count_tokens') return 'anthropic_count_tokens';
  if (pathname === '/v1/messages' || pathname === '/messages') return 'anthropic_messages';
  if (pathname === '/v1/responses' || pathname === '/responses') return 'openai_responses';
  if (pathname === '/v1/images/generations' || pathname === '/images/generations') return 'openai_images';
  if (pathname === '/v1/chat/completions' || pathname === '/chat/completions') return 'openai_chat';
  return 'other';
}

export function acceptsHtml(request: Request): boolean {
  return (request.headers.get('accept') || '').includes('text/html');
}
