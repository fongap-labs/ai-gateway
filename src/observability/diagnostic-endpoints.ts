import { canRouteImageGeneration } from '../../packages/contracts/image-capabilities.ts';
import { getProviderProfile } from '../../packages/contracts/provider-profiles.ts';
import { snapshotUsageBuffer } from '../../packages/usage-store/buffer.ts';
import { diagnosticsGroups } from '../config/access-keys.ts';
import { filterVisibleModels } from '../config/model-visibility.ts';
import { loadModelsConfig, resolveGenerationModel, resolveVisionCandidates } from '../config/models.ts';
import { loadGatewayConfig } from '../config/nodes.ts';
import type { RegistryEntry } from '../config/registry.ts';
import { collectKnownModels, modelRegistryEntry, servesModel } from '../config/registry.ts';
import { corsHeaders, jsonError } from '../protocol/http.ts';
import { snapshotIsolateRequestActivity } from '../ratelimit/isolate-concurrency.ts';
import { snapshotNode } from '../reliability/node-state.ts';
import { snapshotRetryBudget } from '../reliability/retry-budget.ts';
import { runtimeStateStoreFor } from '../reliability/runtime-state-store.ts';
import { snapshotSharedTier1Cooldowns } from '../reliability/tier1-shared-cooldowns.ts';
import { snapshotTier1AccountRuntime } from '../reliability/tier1-state.ts';
import { snapshotTier1Affinity } from '../scheduler/tier1-affinity.ts';
import type { RuntimeNode } from '../types/node.ts';
import type { Surface } from '../types/protocol.ts';
import type { AuthResult } from '../types/request.ts';
import { gatewayStats, startGatewayStats, streamStats } from './gateway-stats.ts';
import { summarizeHealthEvidence } from './health-evidence.ts';
import { snapshotProviderAttemptEvidence } from './provider-attempt-evidence.ts';
import { startTokenStats, summarizeTokenStats, tokenMetricSeries, tokenStats } from './token-usage.ts';

const APP_META = Object.freeze({
  name: 'ai-gateway',
  displayName: 'Smart AI Gateway',
});

const SHA_RE = /^[0-9a-f]{7,40}$/;
export function resolveBuildSha(env: Record<string, unknown>): string {
  const raw = String(env?.AIG_BUILD_SHA ?? '').trim();
  return SHA_RE.test(raw) ? raw : 'unknown';
}

function sanitizePrometheusLabel(value: unknown): string {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n');
}

function buildModelsList(
  nodes: RuntimeNode[],
  env: Record<string, unknown>,
  authResult: AuthResult,
): { object: string; data: Array<Record<string, unknown>> } {
  const logicalNames = collectKnownModels(nodes, env);
  const perceptionService = env.AIG_PERCEPTION_SERVICE as { fetch?: unknown } | undefined;
  const perceptionReady =
    typeof perceptionService?.fetch === 'function' && typeof env.AIG_PERCEPTION_AUTH_KEY === 'string' && env.AIG_PERCEPTION_AUTH_KEY.length >= 32;
  const generationService = env.AIG_GENERATION_SERVICE as { fetch?: unknown } | undefined;
  const generationReady =
    typeof generationService?.fetch === 'function' && typeof env.AIG_GENERATION_AUTH_KEY === 'string' && env.AIG_GENERATION_AUTH_KEY.length >= 32;
  type ModelListEntry = {
    id: string;
    object: string;
    created: number;
    owned_by: string;
    apiBackends: Set<string>;
    surfaces: Set<Surface>;
    reg: RegistryEntry;
  };
  const models = new Map<string, ModelListEntry>();
  const entryFor = (logical: string): ModelListEntry => {
    const reg = modelRegistryEntry(env, logical);
    let e = models.get(logical);
    if (!e) {
      e = {
        id: logical,
        object: 'model',
        created: 0,
        owned_by: APP_META.name,
        apiBackends: new Set(),
        surfaces: new Set(),
        reg,
      };
      models.set(logical, e);
    }
    return e;
  };

  for (const node of nodes) {
    const keys = Object.keys(node.models || {});
    const servedKeys = keys.length === 0 ? [...logicalNames] : keys;
    for (const logical of servedKeys) {
      if (!logicalNames.has(logical) || !servesModel(node, logical, logicalNames)) continue;
      const e = entryFor(logical);
      e.apiBackends.add(node.provider);
      for (const surface of node.surfaces || []) e.surfaces.add(surface);
    }
  }

  const filterShape =
    authResult.authorized && authResult.mode !== 'skip'
      ? { authorized: true, allowAll: authResult.allowAll, allowlist: authResult.allowlist }
      : { authorized: false };
  const allowedSet = new Set(filterVisibleModels(logicalNames, filterShape));
  const allowedModelKeys = new Set([...allowedSet].map((model) => model.toLowerCase()));
  const modelsConfig = loadModelsConfig(env);
  const data = [...models.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .filter((e) => e.apiBackends.size > 0 && e.reg.policy.visibility !== 'internal' && allowedSet.has(e.id))
    .map((e) => {
      const backends = [...e.apiBackends];
      const reasoningNodes = nodes.filter(
        (node) => servesModel(node, e.id, logicalNames) && node.reasoning?.mode !== undefined && node.reasoning.mode !== 'none',
      );
      const availableEfforts = new Set([...e.reg.catalog.reasoning_efforts, ...reasoningNodes.flatMap((node) => node.reasoning?.efforts ?? [])]);
      if (reasoningNodes.length > 0 && availableEfforts.size === 0) availableEfforts.add('high');
      const effortLevels = ['low', 'medium', 'high', 'max'].filter((level) => availableEfforts.has(level));
      const hasNativeReasoning = e.reg.catalog.capabilities.reasoning || reasoningNodes.length > 0;
      const visionCandidates = e.reg.catalog.capabilities.vision ? [e.id] : resolveVisionCandidates(modelsConfig, e.id, allowedModelKeys);
      const supportsVision =
        visionCandidates.length > 0 &&
        perceptionReady &&
        visionCandidates.some(
          (candidate) =>
            modelRegistryEntry(env, candidate).catalog.capabilities.vision === true &&
            nodes.some(
              (node) =>
                servesModel(node, candidate, logicalNames) &&
                getProviderProfile(node.provider).imageInput &&
                ((node.protocol === 'openai' && (node.surfaces.includes('chat_completions') || node.surfaces.includes('responses'))) ||
                  (node.protocol === 'anthropic' && node.surfaces.includes('messages'))),
            ),
        );
      const generationModel = resolveGenerationModel(modelsConfig, e.id);
      const imageGenerationAutoAuthorized =
        authResult.mode === 'grouped' &&
        authResult.authorized &&
        authResult.group === 'AGENT' &&
        !!generationModel &&
        allowedModelKeys.has(generationModel.toLowerCase());
      const supportsImageGeneration =
        imageGenerationAutoAuthorized &&
        !!generationModel &&
        generationReady &&
        e.surfaces.has('chat_completions') &&
        nodes.some((node) => canRouteImageGeneration(node, generationModel, '1024x1024'));
      return {
        id: e.id,
        object: 'model',
        created: 0,
        owned_by: APP_META.name,
        apiBackend: backends.length === 1 ? backends[0] : 'mixed',
        api_backends: backends,
        protocols: [...e.surfaces].sort(),
        supports_tools: e.reg.catalog.capabilities.tools,
        supports_reasoning: hasNativeReasoning,
        supports_reasoning_effort: effortLevels.length > 0,
        reasoning_efforts: effortLevels,
        reasoningEfforts: Object.fromEntries(effortLevels.map((level) => [level, level])),
        reasoning_policy: {
          default: 'high',
          mode: 'best_effort',
          native_confirmed: reasoningNodes.length > 0,
          fallback: 'native_without_unknown_parameter',
        },
        supports_vision: supportsVision,
        supports_image_generation: supportsImageGeneration,
        image_generation_auto_authorized: imageGenerationAutoAuthorized,
        supports_ocr: e.reg.catalog.capabilities.ocr,
        supports_stream: e.reg.catalog.capabilities.stream,
        ui_visible: e.reg.policy.ui_visible !== false,
      };
    });
  return { object: 'list', data };
}

export function canReadDiagnostics(env: Record<string, unknown>, authResult: AuthResult): boolean {
  const allowed = diagnosticsGroups(env?.AIG_DIAGNOSTICS_GROUPS);
  if (allowed === null) return true;
  const group = authResult.authorized && 'group' in authResult ? authResult.group : null;
  return typeof group === 'string' && allowed.has(group.toUpperCase());
}

export function readinessResponse(request: Request, env: Record<string, unknown>, requestId: string): Response {
  const config = loadGatewayConfig(env);
  const statusCode = config.status === 'invalid' || config.status === 'unconfigured' ? 503 : 200;
  return new Response(
    JSON.stringify({
      build: resolveBuildSha(env),
      status: config.status,
      ready: config.ready,
      degraded: config.status === 'degraded',
    }),
    {
      status: statusCode,
      headers: {
        'content-type': 'application/json;charset=UTF-8',
        'cache-control': 'no-store',
        'x-request-id': requestId,
        ...corsHeaders(request, env),
      },
    },
  );
}

export function healthResponse(request: Request, env: Record<string, unknown>, requestId: string, authResult: AuthResult): Response {
  const observationTime = Date.now();
  startGatewayStats(observationTime);
  startTokenStats(observationTime);
  const config = loadGatewayConfig(env);
  const now = Date.now();
  const allLogical = collectKnownModels(config.nodes, env);
  const filterShape =
    authResult.authorized && authResult.mode !== 'skip'
      ? { authorized: true, allowAll: authResult.allowAll, allowlist: authResult.allowlist }
      : { authorized: false };
  const allowedModels = new Set(filterVisibleModels(allLogical, filterShape));
  const visibleNodeIds = new Set(config.nodes.filter((n) => [...allowedModels].some((model) => servesModel(n, model, allLogical))).map((n) => n.id));
  const endpoints = config.nodes.map((n) => {
    const runtimeEndpoint = runtimeStateStoreFor(n).endpoint(n.id, now);
    const configuredModels = Object.keys(n.models || {});
    const models = configuredModels.length ? configuredModels : [...allLogical];
    const base = {
      id: n.id,
      tier: n.tier,
      provider: n.provider,
      protocol: n.protocol,
      surfaces: n.surfaces,
      priority: n.priority,
      models: configuredModels,
    };
    if (n.tier !== 'tier-1') {
      return {
        ...base,
        ...snapshotNode(n.id, now),
        active_requests: runtimeEndpoint.inFlight,
        cooldown_remaining_ms: runtimeEndpoint.cooldownRemainingMs,
      };
    }
    const runtime = snapshotTier1AccountRuntime(n.id, models, now);
    const totals = snapshotNode(n.id, now);
    return {
      ...base,
      status: runtime.state,
      active_requests: runtimeEndpoint.inFlight,
      total_requests: totals.total_requests,
      total_successes: totals.total_successes,
      total_failures: totals.total_failures,
      scheduler: 'eligibility_affinity_p2c_passive_ttft',
      runtime,
    };
  });
  const { cooling, disabled, observedHealthy, observedResponsive, unknown, configuredWithoutAccountBlock } = summarizeHealthEvidence(
    endpoints,
    config.nodesUsable,
  );
  const statusCode = config.status === 'invalid' || config.status === 'unconfigured' ? 503 : 200;

  return new Response(
    JSON.stringify(
      {
        build: resolveBuildSha(env),
        status: config.status,
        ready: config.ready,
        nodes_total: config.nodesTotal,
        nodes_usable: config.nodesUsable,
        nodes_configured_eligible: config.nodesUsable,
        nodes_without_local_account_block: configuredWithoutAccountBlock,
        nodes_active: observedHealthy,
        nodes_observed_healthy: observedHealthy,
        nodes_observed_responsive: observedResponsive,
        nodes_unknown_or_configured: unknown,
        nodes_cooling_down: cooling,
        nodes_disabled: disabled,
        nodes_excluded: Math.max(0, config.nodesTotal - config.nodesUsable),
        degraded: config.status === 'degraded',
        single_point_of_failure: config.nodesUsable === 1,
        tiers: {
          'tier-1': config.nodes.filter((n) => n.tier === 'tier-1').length,
          'tier-2': config.nodes.filter((n) => n.tier === 'tier-2').length,
        },
        note: 'Ready and configured eligibility are not verified Provider health. Observed health requires a completed success in this isolate. Model-specific cooldowns may further limit eligibility; this is not a cluster-wide snapshot.',
        tier1_affinity: snapshotTier1Affinity(env),
        tier1_shared_cooldowns: snapshotSharedTier1Cooldowns(),
        provider_attempt_evidence: snapshotProviderAttemptEvidence(now),
        client_stats: {
          started_at: new Date(gatewayStats.startedAt).toISOString(),
          requests_total: gatewayStats.requests,
          successes_total: gatewayStats.successes,
          failures_total: gatewayStats.failures,
          active_requests: gatewayStats.activeRequests,
          cancellations_total: gatewayStats.cancellations,
        },
        token_stats: (() => {
          const s = summarizeTokenStats();
          return {
            started_at: new Date(s.startedAt).toISOString(),
            totals: {
              input_tokens: s.totals.input,
              output_tokens: s.totals.output,
              total_tokens: s.totals.total,
              usage_reports: s.totals.reports,
              usage_missing: s.totals.missing,
            },
            usage_coverage: s.usageCoverage,
            note: 'Isolate-local, best-effort, upstream-reported usage only; missing usage is never estimated. Writes are buffered per isolate and flushed in batches, so increments not yet flushed are lost if the isolate is recycled. Not billing-grade.',
          };
        })(),
        diagnostics: config.diagnostics,
        endpoints: endpoints.filter((e) => visibleNodeIds.has(e.id)),
        request_id: requestId,
      },
      null,
      2,
    ),
    {
      status: statusCode,
      headers: {
        'content-type': 'application/json;charset=UTF-8',
        'cache-control': 'no-store',
        'x-request-id': requestId,
        ...corsHeaders(request, env),
      },
    },
  );
}

export function metricsResponse(request: Request, env: Record<string, unknown>, requestId: string): Response {
  const config = loadGatewayConfig(env);
  const now = Date.now();
  const lines: string[] = [];
  const emit = (name: string, type: string, help: string) => {
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} ${type}`);
  };
  const counter = (name: string, value: number, labels = '') => lines.push(`${name}{${labels}} ${value}`);

  emit('gateway_client_requests_total', 'counter', 'Counted client API requests since isolate start.');
  counter('gateway_client_requests_total', gatewayStats.requests);
  emit('gateway_client_successes_total', 'counter', 'Successful client API responses (HTTP < 400).');
  counter('gateway_client_successes_total', gatewayStats.successes);
  emit('gateway_client_failures_total', 'counter', 'Failed client API responses (HTTP >= 400 or stream error).');
  counter('gateway_client_failures_total', gatewayStats.failures);
  emit('gateway_client_active_requests', 'gauge', 'Client requests currently active in this isolate.');
  counter('gateway_client_active_requests', gatewayStats.activeRequests);
  const isolateActivity = snapshotIsolateRequestActivity();
  emit('gateway_isolate_handlers_active', 'gauge', 'Gateway request handlers currently executing in this isolate; not an admission limit.');
  counter('gateway_isolate_handlers_active', isolateActivity.active);
  emit('gateway_isolate_handlers_peak', 'gauge', 'Peak simultaneously executing Gateway request handlers since isolate start.');
  counter('gateway_isolate_handlers_peak', isolateActivity.peak);
  emit('gateway_isolate_handlers_started_total', 'counter', 'Body-carrying Gateway request handlers started since isolate start.');
  counter('gateway_isolate_handlers_started_total', isolateActivity.started);
  emit('gateway_isolate_handlers_completed_total', 'counter', 'Body-carrying Gateway request handlers completed since isolate start.');
  counter('gateway_isolate_handlers_completed_total', isolateActivity.completed);
  const retryBudget = snapshotRetryBudget();
  emit('gateway_retry_budget_retrying', 'gauge', 'Requests in this isolate currently holding a speculative retry or hedge slot.');
  counter('gateway_retry_budget_retrying', retryBudget.retrying);
  emit('gateway_retry_budget_denied_total', 'counter', 'Speculative retries or hedges refused because the isolate retry budget was spent.');
  counter('gateway_retry_budget_denied_total', retryBudget.denied);

  emit('gateway_stream_started_total', 'counter', 'Streams relayed to clients from any node (wrapper creation).');
  counter('gateway_stream_started_total', streamStats.started);
  emit('gateway_stream_completed_total', 'counter', 'Streams that reached their completion marker.');
  counter('gateway_stream_completed_total', streamStats.completed);
  emit('gateway_stream_interrupted_total', 'counter', 'Streams interrupted after real output.');
  counter('gateway_stream_interrupted_total', streamStats.interrupted);
  emit('gateway_stream_missing_completion_marker_total', 'counter', 'Interrupted: clean EOF without completion marker.');
  counter('gateway_stream_missing_completion_marker_total', streamStats.missingCompletion);
  emit('gateway_stream_idle_timeout_total', 'counter', 'Interrupted: stream idle timeout.');
  counter('gateway_stream_idle_timeout_total', streamStats.idleTimeout);
  emit('gateway_stream_reader_error_total', 'counter', 'Interrupted: upstream reader error.');
  counter('gateway_stream_reader_error_total', streamStats.readerError);

  emit('gateway_tokens_input_total', 'counter', 'Upstream-reported input tokens since isolate start.');
  counter('gateway_tokens_input_total', tokenStats.totals.input);
  emit('gateway_tokens_output_total', 'counter', 'Upstream-reported output tokens since isolate start.');
  counter('gateway_tokens_output_total', tokenStats.totals.output);
  emit('gateway_tokens_total', 'counter', 'Upstream-reported total tokens since isolate start.');
  counter('gateway_tokens_total', tokenStats.totals.total);
  emit('gateway_token_usage_reports_total', 'counter', 'Responses whose upstream reported usable usage.');
  counter('gateway_token_usage_reports_total', tokenStats.totals.reports);
  emit('gateway_token_usage_missing_total', 'counter', 'Delivered responses with no usable upstream usage report.');
  counter('gateway_token_usage_missing_total', tokenStats.totals.missing);
  const usageBuffer = snapshotUsageBuffer();
  emit('gateway_usage_d1_batches_attempted_total', 'counter', 'D1 usage batch attempts since isolate start.');
  counter('gateway_usage_d1_batches_attempted_total', usageBuffer.batchAttempts);
  emit('gateway_usage_d1_batches_succeeded_total', 'counter', 'Successful D1 usage batches since isolate start.');
  counter('gateway_usage_d1_batches_succeeded_total', usageBuffer.batchSuccesses);
  emit('gateway_usage_d1_batches_failed_total', 'counter', 'Failed D1 usage batches since isolate start.');
  counter('gateway_usage_d1_batches_failed_total', usageBuffer.batchFailures);
  emit('gateway_usage_d1_statements_committed_total', 'counter', 'Statements in successful D1 usage batches.');
  counter('gateway_usage_d1_statements_committed_total', usageBuffer.committedStatements);
  emit('gateway_usage_d1_rows_written_reported_total', 'counter', 'Rows written as explicitly reported by D1 batch metadata.');
  counter('gateway_usage_d1_rows_written_reported_total', usageBuffer.reportedRowsWritten);
  emit(
    'gateway_usage_d1_statements_missing_row_metadata_total',
    'counter',
    'Committed statements without D1 rows_written metadata; actual rows are unknown.',
  );
  counter('gateway_usage_d1_statements_missing_row_metadata_total', usageBuffer.statementsWithoutRowMetadata);
  emit('gateway_usage_d1_buffer_pending_events', 'gauge', 'Usage events pending D1 flush in this isolate; lost if the isolate is recycled.');
  counter('gateway_usage_d1_buffer_pending_events', usageBuffer.pendingEvents);
  emit('gateway_usage_d1_buffer_dropped_events_total', 'counter', 'Usage events omitted after the in-memory D1 buffer reached its bound.');
  counter('gateway_usage_d1_buffer_dropped_events_total', usageBuffer.droppedEvents);
  emit('gateway_usage_d1_buffer_pending_entries', 'gauge', 'Distinct aggregated usage entries pending D1 flush.');
  counter('gateway_usage_d1_buffer_pending_entries', usageBuffer.pendingEntries);
  emit(
    'gateway_usage_d1_buffer_oldest_pending_age_seconds',
    'gauge',
    'Age of the oldest uncommitted usage event in this isolate, including any in-flight D1 batch; zero when empty.',
  );
  counter('gateway_usage_d1_buffer_oldest_pending_age_seconds', usageBuffer.oldestPendingAgeSeconds);
  emit('gateway_usage_d1_buffer_flushing', 'gauge', 'Whether a D1 usage batch flush is currently running.');
  counter('gateway_usage_d1_buffer_flushing', usageBuffer.flushing ? 1 : 0);
  for (const b of tokenMetricSeries()) {
    const label = `model="${sanitizePrometheusLabel(b.model)}",tier="${sanitizePrometheusLabel(b.tier)}",provider="${sanitizePrometheusLabel(b.provider)}",node_id="${sanitizePrometheusLabel(b.nodeId)}"`;
    counter('gateway_tokens_total', b.total, label);
    counter('gateway_tokens_input_total', b.input, label);
    counter('gateway_tokens_output_total', b.output, label);
    counter('gateway_token_usage_reports_total', b.reports, label);
    counter('gateway_token_usage_missing_total', b.missing, label);
  }

  emit('gateway_node_health_score', 'gauge', 'Node health score (1-100).');
  emit('gateway_node_circuit_state', 'gauge', 'Circuit state per node (0 closed, 1 half-open, 2 open).');
  emit('gateway_node_active_requests', 'gauge', 'In-flight upstream requests per node.');
  emit('gateway_node_cooldown_remaining_ms', 'gauge', 'Remaining node-local cooldown in ms.');
  emit('gateway_node_avg_latency_ms', 'gauge', 'EWMA of response-header latency in ms.');
  emit('gateway_node_requests_total', 'counter', 'Total upstream attempts per node.');
  emit('gateway_node_successes_total', 'counter', 'Total successful upstream attempts per node.');
  emit('gateway_node_failures_total', 'counter', 'Total failed upstream attempts per node.');
  emit('gateway_tier1_model_ttft_ewma_ms', 'gauge', 'Passive real-request TTFT EWMA for known Tier 1 account/model pairs.');
  emit('gateway_tier1_model_ttft_samples', 'gauge', 'Passive real-request TTFT sample count for Tier 1 account/model pairs.');
  emit('gateway_tier1_model_cooldown_remaining_ms', 'gauge', 'Remaining Tier 1 account/model cooldown in ms.');

  let tier1Configured = 0;
  let tier1Disabled = 0;
  let tier1AccountCooling = 0;
  for (const node of config.nodes) {
    const runtimeEndpoint = runtimeStateStoreFor(node).endpoint(node.id, now);
    const s = snapshotNode(node.id, now);
    const label = `node_id="${sanitizePrometheusLabel(node.id)}",tier="${node.tier}",provider="${sanitizePrometheusLabel(node.provider)}"`;
    if (node.tier === 'tier-1') {
      const configured = Object.keys(node.models || {});
      const modelIds = configured.length ? configured : [...collectKnownModels(config.nodes, env)];
      const runtime = snapshotTier1AccountRuntime(node.id, modelIds, now);
      tier1Configured++;
      if (runtime.account_disabled) tier1Disabled++;
      else if (runtime.account_cooldown_remaining_ms > 0) tier1AccountCooling++;
      counter('gateway_node_active_requests', runtimeEndpoint.inFlight, label);
      counter('gateway_node_cooldown_remaining_ms', runtimeEndpoint.cooldownRemainingMs, label);
      for (const model of runtime.models) {
        const modelLabel = `${label},model="${sanitizePrometheusLabel(model.model)}"`;
        if (model.ttft_ewma_ms != null) counter('gateway_tier1_model_ttft_ewma_ms', model.ttft_ewma_ms, modelLabel);
        counter('gateway_tier1_model_ttft_samples', model.sample_count, modelLabel);
        counter('gateway_tier1_model_cooldown_remaining_ms', model.cooldown_remaining_ms, modelLabel);
      }
    } else {
      counter('gateway_node_health_score', s.health_score, label);
      counter(
        'gateway_node_circuit_state',
        ({ closed: 0, 'half-open': 1, open: 2 } as Record<string, number>)[s.circuit_state] ?? 0,
        `node_id="${sanitizePrometheusLabel(node.id)}"`,
      );
      counter('gateway_node_active_requests', runtimeEndpoint.inFlight, label);
      counter('gateway_node_cooldown_remaining_ms', runtimeEndpoint.cooldownRemainingMs, label);
      counter('gateway_node_avg_latency_ms', s.avg_latency_ms, label);
    }
    counter('gateway_node_requests_total', s.total_requests, label);
    counter('gateway_node_successes_total', s.total_successes, label);
    counter('gateway_node_failures_total', s.total_failures, label);
  }

  emit('gateway_tier1_accounts_configured', 'gauge', 'Configured free Tier 1 accounts in this isolate.');
  counter('gateway_tier1_accounts_configured', tier1Configured);
  emit('gateway_tier1_accounts_account_cooling', 'gauge', 'Tier 1 accounts in account-wide cooldown (model-specific cooldowns excluded).');
  counter('gateway_tier1_accounts_account_cooling', tier1AccountCooling);
  emit('gateway_tier1_accounts_disabled', 'gauge', 'Tier 1 accounts disabled locally.');
  counter('gateway_tier1_accounts_disabled', tier1Disabled);
  emit('gateway_tier1_accounts_without_account_block', 'gauge', 'Tier 1 accounts without account-level blocks; model eligibility may still vary.');
  counter('gateway_tier1_accounts_without_account_block', tier1Configured - tier1Disabled - tier1AccountCooling);
  const sharedCooldowns = snapshotSharedTier1Cooldowns();
  emit('gateway_tier1_shared_kv_reads_total', 'counter', 'Shared Tier 1 cooldown KV read attempts in this isolate.');
  counter('gateway_tier1_shared_kv_reads_total', sharedCooldowns.reads);
  emit('gateway_tier1_shared_kv_read_failures_total', 'counter', 'Failed shared Tier 1 cooldown KV read attempts.');
  counter('gateway_tier1_shared_kv_read_failures_total', sharedCooldowns.readFailures);
  emit('gateway_tier1_shared_kv_writes_total', 'counter', 'Successful shared Tier 1 cooldown KV writes in this isolate.');
  counter('gateway_tier1_shared_kv_writes_total', sharedCooldowns.writes);
  emit('gateway_tier1_shared_kv_write_failures_total', 'counter', 'Failed shared Tier 1 cooldown KV write attempts.');
  counter('gateway_tier1_shared_kv_write_failures_total', sharedCooldowns.writeFailures);

  return new Response(`${lines.join('\n')}\n`, {
    status: 200,
    headers: {
      'content-type': 'text/plain; version=0.0.4; charset=utf-8',
      'cache-control': 'no-store',
      ...corsHeaders(request, env),
    },
  });
}

export function modelsListResponse(request: Request, env: Record<string, unknown>, requestId: string, authResult: AuthResult): Response {
  const config = loadGatewayConfig(env);
  const list = buildModelsList(config.nodes, env, authResult);
  return new Response(JSON.stringify({ ...list, observed_at: new Date().toISOString() }), {
    status: 200,
    headers: {
      'content-type': 'application/json;charset=UTF-8',
      'cache-control': 'no-store',
      'x-request-id': requestId,
      ...corsHeaders(request, env),
    },
  });
}

export function sanitizedInternalErrorForRoute(request: Request, env: Record<string, unknown>, route: string, requestId: string): Response {
  const message = 'Internal gateway error.';
  if (route === 'anthropic_messages' || route === 'anthropic_count_tokens') {
    return anthropicErrorResponseSafe(request, env, message, requestId);
  }
  if (route === 'openai_responses') return responsesErrorResponseSafe(request, env, message, requestId);
  return jsonError(request, env, 500, message, undefined, requestId);
}

function responsesErrorResponseSafe(request: Request, env: Record<string, unknown>, message: string, requestId: string): Response {
  return new Response(JSON.stringify({ error: { message, type: 'server_error', param: null, code: null } }), {
    status: 500,
    headers: {
      'content-type': 'application/json;charset=UTF-8',
      'cache-control': 'no-store',
      'x-request-id': requestId || '',
      ...corsHeaders(request, env),
    },
  });
}

function anthropicErrorResponseSafe(request: Request, env: Record<string, unknown>, message: string, requestId: string): Response {
  return new Response(JSON.stringify({ type: 'error', error: { type: 'api_error', message } }), {
    status: 500,
    headers: {
      'content-type': 'application/json;charset=UTF-8',
      'cache-control': 'no-store',
      'request-id': requestId || '',
      'x-request-id': requestId || '',
      ...corsHeaders(request, env),
    },
  });
}
