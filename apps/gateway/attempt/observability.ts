import { gatewayStats, recordStreamCompleted, recordStreamInterrupted, recordStreamStart } from '../../../src/observability/gateway-stats.ts';
import { recordProviderAttemptEvidence } from '../../../src/observability/provider-attempt-evidence.ts';
import { mergeReportedUsage, normalizeTokenUsage, normalizeUsageReport, recordTokenUsage } from '../../../src/observability/token-usage.ts';
import { persistTokenUsage, persistUpstreamAttemptUsage } from '../../../src/observability/token-usage-store.ts';
import { clearAdaptive429State } from '../../../src/reliability/adaptive-429.ts';
import { classifyStreamInterrupted } from '../../../src/reliability/classify.ts';
import { applyHealthPenalty, bumpNodeCounters, recordFailure, recordNeutralEnd, recordSuccess } from '../../../src/reliability/node-state.ts';
import { credentialSlotId } from '../../../src/reliability/shared-credential-group.ts';
import { recordCapacityObservation } from '../../../src/reliability/tier1-capacity.ts';
import { recordTier1ProviderModelSuccess } from '../../../src/reliability/tier1-heat.ts';
import {
  applyTier1Outcome,
  classifyTier1Failure,
  getTier1Account,
  getTier1ModelPerf,
  recordTier1Success,
  recordTier1Ttft,
  recordTier1UpstreamModelServed,
  releaseTier1Slot,
  settleTier1Quota,
  wakeTier1ProviderSiblings,
} from '../../../src/reliability/tier1-state.ts';
import { writeTier1Affinity } from '../../../src/scheduler/tier1-affinity.ts';
import type { RuntimeNode } from '../../../src/types/node.ts';
import type { AttemptContext, AttemptSettlement } from '../../../src/types/request.ts';
import { upstreamModelOf } from '../response/response-helpers.ts';
import { releaseLargeRequestBody } from './body-release.ts';

function settlementOf(c: AttemptContext): AttemptSettlement {
  if (!c.attemptSettlement) c.attemptSettlement = { observedUsage: null, normalizedUsageReport: null, settled: false };
  return c.attemptSettlement;
}

function logicalModelOf(c: AttemptContext): string {
  return c.state?.requestedModel ?? c.requestedModel;
}

export function captureLogicalRequestTtft(c: AttemptContext, now: number = Date.now()): number | null {
  if (!c.clientWantsStream) return null;
  if (typeof c.logicalTtftMs === 'number' && Number.isFinite(c.logicalTtftMs) && c.logicalTtftMs >= 0) return c.logicalTtftMs;
  const startedAt = c.logicalRequestStartMs ?? c.requestStartMs;
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt) || !Number.isFinite(now)) return null;
  c.logicalTtftMs = Math.max(0, now - startedAt);
  return c.logicalTtftMs;
}

// Keep the established in-memory Tier 1 routing estimate for object replies.
// Durable TTFT and attempt-event fields are handled separately and exclude
// nonstream completions.
export function recordTier1ObjectReadyLatencyForRouting(
  c: AttemptContext,
  node: RuntimeNode,
  data: unknown,
  isMeaningful: (data: unknown) => boolean,
): void {
  if (node.tier !== 'tier-1' || !isMeaningful(data)) return;
  c.ttftMs = Math.max(0, Date.now() - (c.attemptStartMs ?? Date.now()));
  recordTier1Ttft(node.id, c.reqDescriptor?.model ?? c.state.requestedModel, c.ttftMs);
}

export function observeUpstreamAttemptUsage(c: AttemptContext, usage: unknown): AttemptSettlement['normalizedUsageReport'] {
  if (!c) return null;
  const settlement = settlementOf(c);
  if (usage == null || settlement.settled || settlement.observedUsage === usage) return settlement.normalizedUsageReport ?? null;
  const merged = mergeReportedUsage(settlement.observedUsage, usage);
  const normalizedReport = normalizeUsageReport(merged);
  if (normalizedReport) {
    settlement.observedUsage = merged;
    settlement.normalizedUsageReport = normalizedReport;
  }
  return settlement.normalizedUsageReport ?? null;
}

export function recordTokens(c: AttemptContext, node: RuntimeNode, usage: unknown): void {
  const settlement = settlementOf(c);
  if (settlement.settled) return;
  const normalizedReport = observeUpstreamAttemptUsage(c, usage);
  const reportedUsage = settlement.observedUsage ?? usage;
  settlement.settled = true;
  captureLogicalRequestTtft(c);
  const logicalModel = logicalModelOf(c);
  recordTokenUsage({ model: logicalModel, tier: node.tier, provider: node.provider, nodeId: node.id, usage: reportedUsage, normalizedReport });
  scheduleD1TokenPersist(c, reportedUsage, logicalModel, normalizedReport);
}

export function recordUndeliveredUpstreamAttempt(c: AttemptContext, node: RuntimeNode, usage?: unknown): void {
  const settlement = settlementOf(c);
  if (settlement.settled) return;
  if (usage !== undefined) observeUpstreamAttemptUsage(c, usage);
  settlement.settled = true;
  const observed = settlement.observedUsage ?? null;
  const logicalModel = logicalModelOf(c);
  const task = persistUpstreamAttemptUsage(c.env, observed, Date.now(), logicalModel, settlement.normalizedUsageReport).catch((err) => {
    const scope = String(err?.scope || '').includes('model') ? 'upstream-model' : 'upstream-global';
    try {
      c.logger?.error?.(`upstream token-stats D1 ${scope} persist failed: ${err?.message || err}`);
    } catch {}
  });
  scheduleBackground(c, task);
}

function scheduleD1TokenPersist(
  c: AttemptContext,
  usage: unknown,
  logicalModel?: string,
  normalizedReport?: AttemptSettlement['normalizedUsageReport'],
): void {
  const modelForPersist = logicalModel ?? logicalModelOf(c);
  const logicalStart = c.logicalRequestStartMs ?? c.requestStartMs;
  const responseMs =
    !c.clientWantsStream && typeof logicalStart === 'number' && Number.isFinite(logicalStart) ? Math.max(0, Date.now() - logicalStart) : null;
  const task = persistTokenUsage(c.env, usage, Date.now(), modelForPersist, c.logicalTtftMs ?? null, normalizedReport, responseMs).catch((err) => {
    const scope = err?.scope === 'per-model' ? 'per-model' : 'global';
    try {
      c.logger?.error?.(`token-stats D1 ${scope} persist failed: ${err?.message || err}`);
    } catch {}
  });
  scheduleBackground(c, task);
}

function scheduleBackground(c: AttemptContext, task: Promise<unknown>): void {
  const ctx = c.ctx;
  if (ctx && typeof ctx.waitUntil === 'function') {
    try {
      ctx.waitUntil(task);
    } catch {
      task.catch(() => {});
    }
  } else {
    task.catch(() => {});
  }
}

export function recordNodeBudgetStop(c: AttemptContext, node: RuntimeNode, reason: string, status: number): void {
  const latencyMs = c.attemptStartMs ? Date.now() - c.attemptStartMs : -1;
  recordUndeliveredUpstreamAttempt(c, node);
  if (node.tier === 'tier-1') {
    const settlement = settlementOf(c);
    const consumed = settlement.normalizedUsageReport?.usage.total ?? normalizeTokenUsage(settlement.observedUsage)?.total ?? null;
    settleTier1Quota(node.id, c.tier1ReleaseToken, consumed);
    releaseTier1Slot(node.id, c.tier1ReleaseToken);
  } else {
    recordNeutralEnd(node.id);
  }
  bumpNodeCounters(node.id, { requests: 1 });
  gatewayStats.activeRequests = Math.max(0, gatewayStats.activeRequests - 1);
  gatewayStats.cancellations++;
  c.logger.info(
    `[conversion-budget] request=${c.requestId} node=${node.id} provider=${node.provider}` +
      ` protocol=${c.upstreamProtocol ?? node.protocol} surface=${c.surface ?? node.surfaces?.[0] ?? ''}` +
      ` tier=${node.tier} model=${logicalModelOf(c)} reason=${reason} status=${status}` +
      ` kind=client code=conversion_budget_exceeded counted=false latency_ms=${latencyMs}`,
  );
}

export function recordNodeSuccess(c: AttemptContext, node: RuntimeNode, latencyMs: number): void {
  const model = c.reqDescriptor?.model ?? c.state.requestedModel;
  recordProviderAttemptEvidence({
    nodeId: node.id,
    upstreamModel: upstreamModelOf(node, model),
    surface: c.surface ?? c.reqDescriptor?.surface ?? 'unknown',
    status: 200,
    kind: 'success',
  });
  if (node.tier === 'tier-1') {
    const logicalModel = c.reqDescriptor?.model ?? c.state.requestedModel;
    const rateLimited = () =>
      getTier1Account(node.id).consecutiveRateLimits > 0 || (getTier1ModelPerf(node.id, logicalModel)?.consecutiveRateLimits ?? 0) > 0;
    const wasRateLimited = rateLimited();
    recordTier1Success(node.id, logicalModel);
    if (wasRateLimited && !rateLimited()) {
      const woken = wakeTier1ProviderSiblings(node.provider, node.id, logicalModel);
      if (woken.length) c.state.logger.info(`rate-limit recovery: node=${node.id} provider=${node.provider} woke_siblings=${woken.join(',')}`);
    }
    if (getTier1Account(node.id).consecutiveRateLimits === 0) clearAdaptive429State(node.provider, credentialSlotId(node));
    if (getTier1ModelPerf(node.id, logicalModel)?.consecutiveRateLimits === 0)
      clearAdaptive429State(node.provider, credentialSlotId(node), logicalModel);
    recordTier1ProviderModelSuccess(node.provider, upstreamModelOf(node, logicalModel), credentialSlotId(node));
    recordTier1UpstreamModelServed(node.id, upstreamModelOf(node, logicalModel));
    const settlement = settlementOf(c);
    const consumed = settlement.normalizedUsageReport?.usage.total ?? normalizeTokenUsage(settlement.observedUsage)?.total ?? null;
    recordCapacityObservation(node, { outcome: 'success', consumedTokens: consumed, elapsedMs: latencyMs }, Date.now(), logicalModel);
    settleTier1Quota(node.id, c.tier1ReleaseToken, consumed ?? undefined);
    releaseTier1Slot(node.id, c.tier1ReleaseToken, 'success', latencyMs ?? undefined, Date.now());
    bumpNodeCounters(node.id, { requests: 1, successes: 1 });
    if (c.tier1UpdateAffinity && c.tier1Session) writeTier1Affinity(c.env, c.ctx, c.tier1Session, node.id);
    return;
  }
  recordSuccess(node.id, latencyMs, c.state?.requestedModel);
}

export function makeNodeStreamTrack(
  c: AttemptContext,
  node: RuntimeNode,
  latencyMs: number,
  { observeStreamUsage = true }: { observeStreamUsage?: boolean } = {},
) {
  releaseLargeRequestBody(c);
  const tier1 = node.tier === 'tier-1';
  return {
    onAttemptUsage: (usage: unknown, outcome: 'success' | 'failure' | 'neutral') => {
      if (observeStreamUsage && usage != null) observeUpstreamAttemptUsage(c, usage);
      if (outcome !== 'success') recordUndeliveredUpstreamAttempt(c, node);
    },
    onSuccess: () => {
      recordNodeSuccess(c, node, latencyMs);
      gatewayStats.activeRequests = Math.max(0, gatewayStats.activeRequests - 1);
      gatewayStats.successes++;
    },
    onFailure: () => {
      const model = c.reqDescriptor?.model ?? c.state.requestedModel;
      recordProviderAttemptEvidence({
        nodeId: node.id,
        upstreamModel: upstreamModelOf(node, model),
        surface: c.surface ?? c.reqDescriptor?.surface ?? 'unknown',
        status: 0,
        kind: 'stream_interrupted',
      });
      if (!tier1) {
        const classification = classifyStreamInterrupted();
        recordFailure(node.id, { counted: classification.counted, cooldownMs: classification.cooldownMs, reason: classification.kind });
      }
      gatewayStats.activeRequests = Math.max(0, gatewayStats.activeRequests - 1);
      gatewayStats.failures++;
    },
    onNeutral: () => {
      if (tier1) releaseTier1Slot(node.id, c.tier1ReleaseToken);
      else recordNeutralEnd(node.id);
      gatewayStats.activeRequests = Math.max(0, gatewayStats.activeRequests - 1);
      gatewayStats.cancellations++;
    },
    onStreamStart: () => recordStreamStart(),
    onStreamEnd: (
      outcome: string,
      d: { reason: string | null; durationMs: number; chunkCount: number; receivedBytes: number; completionMarkerSeen: boolean },
    ) => {
      if (outcome === 'completed') {
        recordStreamCompleted();
        return;
      }
      if (outcome !== 'interrupted') return;
      recordStreamInterrupted(d.reason);
      if (tier1) {
        applyTier1Outcome(
          node.id,
          c.reqDescriptor?.model ?? c.state?.requestedModel,
          classifyTier1Failure({ kind: classifyStreamInterrupted().kind, streamReason: d.reason }),
        );
        releaseTier1Slot(node.id, c.tier1ReleaseToken, 'failure', Date.now() - (c.attemptStartMs ?? Date.now()), Date.now());
        bumpNodeCounters(node.id, { requests: 1, failures: 1 });
      } else {
        applyHealthPenalty(node.id, 'stream');
      }
      c.logger.info(
        `[stream-interrupted] node=${node.id} provider=${node.provider}` +
          ` protocol=${c.upstreamProtocol ?? node.protocol} surface=${c.surface ?? node.surfaces?.[0] ?? ''}` +
          ` model=${c.requestedModel}->${upstreamModelOf(node, c.requestedModel)}` +
          ` reason=${d.reason} duration_ms=${d.durationMs} chunks=${d.chunkCount}` +
          ` received_bytes=${d.receivedBytes} completion_marker=${d.completionMarkerSeen}`,
      );
    },
  };
}
