import { mergeReportedUsage, normalizeTokenUsage } from '../observability/token-usage.ts';
import { FIRST_EVENT_MAX_SSE_LINE } from './guard.ts';
import { SseLifecycleObserver, type SseProtocol } from './sse-lifecycle.ts';

const TRACK_MAX_LINE_BUFFER = FIRST_EVENT_MAX_SSE_LINE;
const TRACK_MAX_DECODE_BYTES = 16 * 1024;
const rewrittenStreamEncoder = new TextEncoder();

export type TrackStreamEndInfo = {
  reason: string | null;
  durationMs: number;
  chunkCount: number;
  receivedBytes: number;
  completionMarkerSeen: boolean;
};

export type TrackOptions = {
  idleTimeoutMs: number;
  onSuccess: () => void;
  onFailure: () => void;
  onNeutral: () => void;
  onStreamStart?: () => void;
  onStreamEnd?: (outcome: string, info: TrackStreamEndInfo) => void;
  completionMarker?: RegExp;
  protocol?: SseProtocol;
  closeMarker?: RegExp;
  completionGraceMs?: number;
  failureMarker?: RegExp;
  rewriteModel?: string;
  rewriteModelAt?: string;
  onUsage?: (usage: unknown) => void;
  onAttemptUsage?: (usage: unknown, outcome: 'success' | 'failure' | 'neutral') => void;
  interruptionChunk?: (reason: string | null, details?: { nextSequenceNumber?: number }) => Uint8Array;
  upstreamFailureReason?: () => string | null;
};

function hasCleanCompletion(lifecycle: SseLifecycleObserver | null): boolean {
  return (
    lifecycle?.terminal === 'success' &&
    !lifecycle.incompleteResponse &&
    !lifecycle.missingFinishReason &&
    !lifecycle.observationTruncated &&
    !lifecycle.malformedEvent &&
    !lifecycle.bytesAfterTerminal
  );
}

function lifecycleFailureReason(lifecycle: SseLifecycleObserver | null): string | null {
  if (lifecycle?.missingFinishReason) return 'missing_finish_reason';
  if (lifecycle?.terminal === 'failure') return 'upstream_terminal_failure';
  if (lifecycle?.incompleteResponse) return 'incomplete_response';
  if (lifecycle?.observationTruncated) return 'sse_observation_truncated';
  if (lifecycle?.malformedEvent) return 'malformed_sse';
  if (lifecycle?.bytesAfterTerminal) return 'bytes_after_terminal';
  return null;
}

function resolveStreamFailureReason(lifecycle: SseLifecycleObserver | null, hiddenReason: string | null, fallback: string): string {
  return lifecycle?.missingFinishReason ? 'missing_finish_reason' : hiddenReason || lifecycleFailureReason(lifecycle) || fallback;
}

export function trackStreamResponse(
  response: Response,
  {
    idleTimeoutMs,
    onSuccess,
    onFailure,
    onNeutral,
    onStreamStart,
    onStreamEnd,
    completionMarker,
    protocol,
    closeMarker,
    completionGraceMs = 0,
    failureMarker,
    rewriteModel,
    rewriteModelAt,
    onUsage,
    onAttemptUsage,
    interruptionChunk,
    upstreamFailureReason,
  }: TrackOptions,
): Response {
  if (!response.body) {
    try {
      onAttemptUsage?.(null, 'success');
    } catch {}
    onSuccess();
    return response;
  }
  const reader = response.body.getReader();
  const encoder = rewriteModel !== undefined ? rewrittenStreamEncoder : null;
  const needsSequenceTracking = interruptionChunk && (!protocol || protocol === 'openai_responses');
  const tailDecoder = encoder || !protocol || needsSequenceTracking ? new TextDecoder() : null;
  let lineBuffer = '';
  let diagnosticTail = '';
  let hasSeenErrorEvent = false;
  let hasSeenTerminalFailure = false;
  const lifecycle = protocol ? new SseLifecycleObserver(protocol) : null;
  let sequenceTail = '';
  let completionSeen = lifecycle ? false : !completionMarker;
  let completionAt: number | null = null;
  let closeSeen = lifecycle ? false : !(closeMarker ?? completionMarker);
  let nextSequenceNumber = 0;
  let isFinished = false;
  const usageScan = typeof onUsage === 'function' || typeof onAttemptUsage === 'function';
  let usageLines = '';
  let usageCandidate: unknown = null;
  let isUsageReported = false;
  let isAttemptUsageReported = false;
  const startMs = Date.now();
  let chunkCount = 0;
  let receivedBytes = 0;
  let failureReason: string | null = null;

  const emitInterruption = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (hasSeenErrorEvent || typeof interruptionChunk !== 'function') return;
    try {
      const chunk = interruptionChunk(failureReason, { nextSequenceNumber });
      if (chunk instanceof Uint8Array && chunk.byteLength > 0) controller.enqueue(chunk);
    } catch {}
  };

  const scanUsageLine = (text: string) => {
    if (usageLines === '' && !text.includes('"usage"')) {
      usageLines = text.slice(text.lastIndexOf('\n') + 1);
      if (usageLines.length > 64 * 1024) usageLines = '';
      return;
    }
    usageLines += text;
    if (usageLines.length > 64 * 1024) usageLines = '';
    const lines = usageLines.split('\n');
    usageLines = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const usageAt = line.indexOf('"usage"');
      if (usageAt < 0) continue;
      if (line.startsWith('"usage":null', usageAt) && line.indexOf('"usage"', usageAt + 7) < 0) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === '[DONE]') continue;
      try {
        const json = JSON.parse(raw);
        const reported =
          json?.response?.usage !== undefined ? json.response.usage : json?.message?.usage !== undefined ? json.message.usage : json?.usage;
        if (reported !== undefined) {
          const merged = mergeReportedUsage(usageCandidate, reported);
          if (normalizeTokenUsage(merged)) usageCandidate = merged;
        }
      } catch {}
    }
  };

  const scanSequenceNumbers = (text: string) => {
    if (!needsSequenceTracking) return;
    const scanWindow = sequenceTail + text;
    const sequencePattern = /"sequence_number"\s*:\s*(\d+)/g;
    let match = sequencePattern.exec(scanWindow);
    while (match) {
      nextSequenceNumber = Math.max(nextSequenceNumber, Number(match[1]) + 1);
      match = sequencePattern.exec(scanWindow);
    }
    sequenceTail = scanWindow.slice(-128);
  };

  const finalize = (result: 'success' | 'failure' | 'neutral') => {
    if (isFinished) return;
    isFinished = true;

    const failed = result === 'failure' || (result === 'success' && !completionSeen);
    const attemptOutcome: 'success' | 'failure' | 'neutral' = result === 'neutral' ? 'neutral' : failed ? 'failure' : 'success';

    if (!isAttemptUsageReported) {
      isAttemptUsageReported = true;
      try {
        onAttemptUsage?.(usageCandidate, attemptOutcome);
      } catch {}
    }

    if (usageScan && !isUsageReported && attemptOutcome === 'success' && typeof onUsage === 'function') {
      isUsageReported = true;
      try {
        onUsage(usageCandidate);
      } catch {}
    }

    if (result === 'success') {
      if (!completionSeen) onFailure();
      else onSuccess();
    } else if (result === 'failure') onFailure();
    else onNeutral();
    onStreamEnd?.(attemptOutcome === 'neutral' ? 'neutral' : failed ? 'interrupted' : 'completed', {
      reason: failed ? failureReason : null,
      durationMs: Date.now() - startMs,
      chunkCount,
      receivedBytes,
      completionMarkerSeen: completionSeen,
    });
  };

  const modelPointer = rewriteModelAt || 'model';
  const modelPointerParts = modelPointer.split('.');
  const rewriteLiteral = rewriteModel !== undefined ? `"model":${JSON.stringify(rewriteModel)}` : '';
  let learnedModelToken: string | null = null;
  const processLine = (line: string): string => {
    if (!line.startsWith('data:') || !line.includes('"model"')) return line;
    if (learnedModelToken !== null) {
      const at = line.indexOf(learnedModelToken);
      if (at >= 0 && line.indexOf(learnedModelToken, at + learnedModelToken.length) < 0) {
        return line.slice(0, at) + rewriteLiteral + line.slice(at + learnedModelToken.length);
      }
    }
    const raw = line.slice(5).trimStart();
    if (!raw || raw === '[DONE]') return line;
    try {
      const json = JSON.parse(raw);
      if (json && typeof json === 'object') {
        let holder = json;
        for (let i = 0; i < modelPointerParts.length - 1; i++) {
          const part = modelPointerParts[i];
          if (!part) return line;
          holder = holder?.[part];
          if (!holder || typeof holder !== 'object') return line;
        }
        const leaf = modelPointerParts[modelPointerParts.length - 1];
        if (!leaf || holder[leaf] === undefined) return line;
        if (modelPointer === 'model' && typeof holder[leaf] === 'string') learnedModelToken = `"model":${JSON.stringify(holder[leaf])}`;
        holder[leaf] = rewriteModel;
        return `data: ${JSON.stringify(json)}`;
      }
    } catch {}
    return line;
  };

  const forwardBytes = (value: Uint8Array, text: string): Uint8Array => {
    if (!encoder) return value;
    lineBuffer += text;
    const lines = lineBuffer.split('\n');
    lineBuffer = lines.pop() || '';
    if (lineBuffer.length > TRACK_MAX_LINE_BUFFER || lines.some((line) => line.length > TRACK_MAX_LINE_BUFFER)) {
      throw new Error('tracked SSE line exceeded the hard limit');
    }
    let out = '';
    for (const line of lines) out += `${processLine(line)}\n`;
    return encoder.encode(out);
  };

  const body = new ReadableStream({
    async pull(controller) {
      if (isFinished) {
        controller.close();
        return;
      }
      let result: Awaited<ReturnType<typeof raceWithIdle>>;
      const graceRemainingMs = completionAt !== null && !closeSeen && completionGraceMs > 0 ? completionAt + completionGraceMs - Date.now() : null;
      if (graceRemainingMs !== null && graceRemainingMs <= 0) {
        reader.cancel().catch(() => {});
        if (encoder && lineBuffer) {
          controller.enqueue(encoder.encode(lineBuffer));
          lineBuffer = '';
        }
        finalize('success');
        controller.close();
        return;
      }
      const effectiveIdleTimeoutMs =
        graceRemainingMs === null ? idleTimeoutMs : Math.min(idleTimeoutMs > 0 ? idleTimeoutMs : graceRemainingMs, graceRemainingMs);
      try {
        result = await raceWithIdle(reader.read(), effectiveIdleTimeoutMs);
      } catch {
        failureReason = 'reader_error';
        emitInterruption(controller);
        finalize('failure');
        try {
          controller.close();
        } catch {}
        return;
      }
      if (result.timeout) {
        reader.cancel().catch(() => {});
        if (graceRemainingMs !== null) {
          if (encoder && lineBuffer) {
            controller.enqueue(encoder.encode(lineBuffer));
            lineBuffer = '';
          }
          finalize('success');
          controller.close();
          return;
        }
        failureReason = 'idle_timeout';
        emitInterruption(controller);
        finalize('failure');
        controller.close();
        return;
      }
      const { done, value } = result.value;
      if (done) {
        const trailingText = tailDecoder?.decode() ?? '';
        if (tailDecoder) {
          if (trailingText) {
            lifecycle?.push(trailingText);
            scanSequenceNumbers(trailingText);
          }
          lifecycle?.flush();
        } else {
          lifecycle?.finishBytes();
        }
        if (lifecycle) {
          completionSeen = hasCleanCompletion(lifecycle);
          hasSeenTerminalFailure = Boolean(
            lifecycle.terminal === 'failure' ||
              lifecycle.incompleteResponse ||
              lifecycle.missingFinishReason ||
              lifecycle.observationTruncated ||
              lifecycle.malformedEvent ||
              lifecycle.bytesAfterTerminal,
          );
          usageCandidate = lifecycle.usage;
        }
        let hiddenReason: string | null = null;
        try {
          hiddenReason = upstreamFailureReason?.() || null;
        } catch {}
        failureReason = resolveStreamFailureReason(
          lifecycle,
          hiddenReason,
          hasSeenTerminalFailure ? 'upstream_terminal_failure' : 'missing_completion_marker',
        );
        if (encoder && lineBuffer) {
          controller.enqueue(encoder.encode(lineBuffer));
          lineBuffer = '';
        }
        if (!completionSeen && !hasSeenTerminalFailure) emitInterruption(controller);
        finalize(hasSeenErrorEvent || hasSeenTerminalFailure ? 'failure' : 'success');
        controller.close();
        return;
      }
      chunkCount++;
      receivedBytes += value.byteLength;
      let decoded = '';
      if (tailDecoder) {
        if (needsSequenceTracking) {
          for (let offset = 0; offset < value.byteLength; offset += TRACK_MAX_DECODE_BYTES) {
            const chunk = tailDecoder.decode(value.subarray(offset, offset + TRACK_MAX_DECODE_BYTES), { stream: true });
            decoded += chunk;
            lifecycle?.push(chunk);
            scanSequenceNumbers(chunk);
          }
        } else {
          decoded = tailDecoder.decode(value, { stream: true });
          lifecycle?.push(decoded);
        }
      } else {
        lifecycle?.pushBytes(value);
      }
      if (!hasSeenErrorEvent || !completionSeen) {
        if (lifecycle) {
          completionSeen = hasCleanCompletion(lifecycle);
          hasSeenTerminalFailure = Boolean(
            lifecycle.terminal === 'failure' ||
              lifecycle.incompleteResponse ||
              lifecycle.missingFinishReason ||
              lifecycle.observationTruncated ||
              lifecycle.malformedEvent ||
              lifecycle.bytesAfterTerminal,
          );
          if (lifecycle.usage !== null) usageCandidate = lifecycle.usage;
        } else if (usageScan && !closeSeen) scanUsageLine(decoded);
        const scanWindow = lifecycle ? '' : diagnosticTail + decoded;
        if (!lifecycle && !hasSeenErrorEvent) {
          hasSeenErrorEvent = /(?:^|\r?\n)event:\s*error\s*(?:\r?\n|$)/.test(scanWindow);
        }
        if (!lifecycle && !hasSeenTerminalFailure && failureMarker?.test(scanWindow)) hasSeenTerminalFailure = true;
        if (!lifecycle && !completionSeen && completionMarker?.test(scanWindow)) {
          completionSeen = true;
          completionAt = Date.now();
        }
        if (!lifecycle && !closeSeen && (closeMarker ?? completionMarker)?.test(scanWindow)) closeSeen = true;
        if (lifecycle && completionSeen) {
          closeSeen = true;
          completionAt = Date.now();
        }
        if (!lifecycle) diagnosticTail = scanWindow.slice(-256);
      }
      let forwarded: Uint8Array;
      try {
        forwarded = forwardBytes(value, decoded);
      } catch {
        reader.cancel().catch(() => {});
        failureReason = 'reader_error';
        emitInterruption(controller);
        finalize('failure');
        try {
          controller.close();
        } catch {}
        return;
      }
      controller.enqueue(forwarded);
      if ((hasSeenErrorEvent || hasSeenTerminalFailure) && (lifecycle || failureMarker)) {
        reader.cancel().catch(() => {});
        failureReason = resolveStreamFailureReason(lifecycle, null, 'upstream_terminal_failure');
        finalize('failure');
        controller.close();
        return;
      }
      if ((lifecycle && completionSeen) || (!lifecycle && (closeMarker ?? completionMarker) && closeSeen)) {
        reader.cancel().catch(() => {});
        try {
          if (encoder && lineBuffer) {
            controller.enqueue(encoder.encode(lineBuffer));
            lineBuffer = '';
          }
        } catch {}
        finalize('success');
        controller.close();
        return;
      }
    },
    cancel() {
      finalize('neutral');
      reader.cancel().catch(() => {});
    },
  });

  onStreamStart?.();

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function raceWithIdle(
  readPromise: Promise<ReadableStreamReadResult<Uint8Array>>,
  idleTimeoutMs: number,
): Promise<{ timeout: false; value: ReadableStreamReadResult<Uint8Array> } | { timeout: true }> {
  if (!idleTimeoutMs || idleTimeoutMs <= 0) return { timeout: false, value: await readPromise };
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<{ timeout: true }>((resolve) => {
    timerId = setTimeout(() => resolve({ timeout: true }), idleTimeoutMs);
  });
  try {
    return await Promise.race([readPromise.then((value) => ({ timeout: false as const, value })), timeoutPromise]);
  } finally {
    clearTimeout(timerId);
  }
}

export type RelayOptions = {
  idleTimeoutMs: number;
  protocol?: SseProtocol;
  onSuccess: () => void;
  onFailure: () => void;
  onNeutral: () => void;
  onStreamStart?: () => void;
  onStreamEnd?: (outcome: string, info: TrackStreamEndInfo) => void;
  onAttemptUsage?: (usage: unknown, outcome: 'success' | 'failure' | 'neutral') => void;
  onUsage?: (usage: unknown) => void;
};

export function relayStreamResponse(
  response: Response,
  { idleTimeoutMs, protocol, onSuccess, onFailure, onNeutral, onStreamStart, onStreamEnd, onAttemptUsage, onUsage }: RelayOptions,
): Response {
  const lifecycle = protocol ? new SseLifecycleObserver(protocol) : null;
  if (!response.body) {
    try {
      onAttemptUsage?.(null, lifecycle ? 'failure' : 'success');
    } catch {}
    if (lifecycle) onFailure();
    else {
      try {
        onUsage?.(null);
      } catch {}
      onSuccess();
    }
    return response;
  }
  const reader = response.body.getReader();
  const startMs = Date.now();
  let chunkCount = 0;
  let receivedBytes = 0;
  let isFinished = false;
  let failureReason: string | null = null;

  const finalize = (result: 'success' | 'failure' | 'neutral'): void => {
    if (isFinished) return;
    isFinished = true;
    const failed = result === 'failure' || (result === 'success' && lifecycle !== null && !hasCleanCompletion(lifecycle));
    const attemptOutcome: 'success' | 'failure' | 'neutral' = result === 'neutral' ? 'neutral' : failed ? 'failure' : 'success';
    try {
      onAttemptUsage?.(lifecycle?.usage ?? null, attemptOutcome);
    } catch {}
    if (result === 'success' && !failed) onSuccess();
    else if (result === 'success' || result === 'failure') onFailure();
    else onNeutral();
    if (attemptOutcome === 'success') {
      try {
        onUsage?.(lifecycle?.usage ?? null);
      } catch {}
    }
    onStreamEnd?.(attemptOutcome === 'neutral' ? 'neutral' : attemptOutcome === 'failure' ? 'interrupted' : 'completed', {
      reason: attemptOutcome === 'failure' ? failureReason || lifecycleFailureReason(lifecycle) || 'missing_completion_marker' : null,
      durationMs: Date.now() - startMs,
      chunkCount,
      receivedBytes,
      completionMarkerSeen: hasCleanCompletion(lifecycle),
    });
  };

  const body = new ReadableStream({
    async pull(controller) {
      if (isFinished) {
        controller.close();
        return;
      }
      let result: Awaited<ReturnType<typeof raceWithIdle>>;
      try {
        result = await raceWithIdle(reader.read(), idleTimeoutMs);
      } catch {
        failureReason = 'reader_error';
        finalize('failure');
        try {
          controller.close();
        } catch {}
        return;
      }
      if (result.timeout) {
        reader.cancel().catch(() => {});
        failureReason = 'idle_timeout';
        finalize('failure');
        controller.close();
        return;
      }
      const { done, value } = result.value;
      if (done) {
        lifecycle?.finishBytes();
        failureReason = lifecycleFailureReason(lifecycle);
        if (!failureReason && lifecycle && lifecycle.terminal !== 'success') failureReason = 'missing_completion_marker';
        finalize(lifecycle && !hasCleanCompletion(lifecycle) ? 'failure' : 'success');
        controller.close();
        return;
      }
      chunkCount++;
      receivedBytes += value.byteLength;
      lifecycle?.pushBytes(value);
      controller.enqueue(value);
      if (lifecycle?.terminal) {
        reader.cancel().catch(() => {});
        failureReason = lifecycleFailureReason(lifecycle);
        finalize(lifecycle.terminal);
        controller.close();
      }
    },
    cancel() {
      finalize('neutral');
      reader.cancel().catch(() => {});
    },
  });

  onStreamStart?.();

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
