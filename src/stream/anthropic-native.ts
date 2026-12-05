import { mergeReportedUsage } from '../observability/token-usage.ts';
import { UPSTREAM_PROCESSING_ERROR, type UpstreamProcessingErrorCode, upstreamProcessingError } from '../types/upstream-processing.ts';
import { markSyntheticClientStreamHeaders } from './client-lifecycle.ts';
import { createDeadlineReader, createSseScanner } from './guard.ts';

const MAX_COLLECTED_BYTES = 2 * 1024 * 1024;
const syntheticStreamEncoder = new TextEncoder();

export async function collectAnthropicMessageObject(
  upstream: Response,
  clientSignal: AbortSignal | null | undefined,
  deadlineMs?: number | null,
): Promise<Record<string, unknown>> {
  if (!upstream.body) throw upstreamProcessingError(UPSTREAM_PROCESSING_ERROR.EMPTY, 'Upstream response has no body.');
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  const deadlineReader = createDeadlineReader(reader, deadlineMs, (message) => fail(UPSTREAM_PROCESSING_ERROR.DEADLINE, message));
  let receivedBytes = 0;
  let hasStopMessageStop = false;
  let messageBase: { id: unknown; model: unknown } | null | undefined;
  let stopReason: unknown = null;
  let usage: Record<string, unknown> = { input_tokens: 0, output_tokens: 0 } as Record<string, unknown>;
  const blocks: Record<string, unknown>[] = [];
  const blockState = new Map<number, Record<string, unknown> & { text?: string; thinking?: string; signature?: string; partialJson?: string }>();

  const fail = async (code: UpstreamProcessingErrorCode, message: string): Promise<never> => {
    await reader.cancel().catch(() => {});
    throw upstreamProcessingError(code, message);
  };

  const scanner = createSseScanner((data) => {
    if (!data || data === '[DONE]') return;
    // biome-ignore lint/suspicious/noImplicitAnyLet: upstream SSE events are dynamic untrusted JSON at this protocol boundary; tsc treats the evolving `let json` as any
    let json;
    try {
      json = JSON.parse(data);
    } catch (error) {
      throw upstreamProcessingError(UPSTREAM_PROCESSING_ERROR.MALFORMED, 'Upstream returned malformed streaming data.', error);
    }
    if (receivedBytes > MAX_COLLECTED_BYTES) return;
    switch (json?.type) {
      case 'message_start': {
        messageBase = { id: json.message?.id, model: json.message?.model };
        const startUsage = json.message?.usage;
        if (startUsage && typeof startUsage === 'object') usage = { ...usage, ...startUsage };
        break;
      }
      case 'content_block_start': {
        const index = Number(json.index ?? blocks.length);
        blockState.set(index, { ...(json.content_block || {}) });
        break;
      }
      case 'content_block_delta': {
        const index = Number(json.index ?? 0);
        const state = blockState.get(index);
        if (!state) break;
        const delta = json.delta || {};
        if (delta.type === 'text_delta') state.text = (state.text || '') + (delta.text || '');
        else if (delta.type === 'thinking_delta') state.thinking = (state.thinking || '') + (delta.thinking || '');
        else if (delta.type === 'signature_delta') state.signature = (state.signature || '') + (delta.signature || '');
        else if (delta.type === 'input_json_delta') state.partialJson = (state.partialJson || '') + (delta.partial_json || '');
        break;
      }
      case 'content_block_stop': {
        const index = Number(json.index ?? blocks.length);
        const state = blockState.get(index);
        if (!state) break;
        blocks.push(anthropicBlockFromState(state));
        blockState.delete(index);
        break;
      }
      case 'message_delta': {
        if (json.delta?.stop_reason !== undefined) stopReason = json.delta.stop_reason;
        if (json.usage && typeof json.usage === 'object') usage = mergeReportedUsage(usage, json.usage) as Record<string, unknown>;
        break;
      }
      case 'message_stop':
        hasStopMessageStop = true;
        break;
      case 'error':
        throw upstreamProcessingError(
          UPSTREAM_PROCESSING_ERROR.TERMINAL,
          `Upstream reported an error event: ${json.error?.message || 'unknown error'}`,
        );
      default:
        break;
    }
  });

  try {
    for (;;) {
      if (clientSignal?.aborted) {
        await reader.cancel().catch(() => {});
        throw new DOMException('Client aborted during stream assembly.', 'AbortError');
      }
      const { done, value } = await deadlineReader.read();
      if (done) break;
      receivedBytes += value.byteLength;
      scanner.push(decoder.decode(value, { stream: true }));
      if (receivedBytes > MAX_COLLECTED_BYTES) {
        await fail(UPSTREAM_PROCESSING_ERROR.TOO_LARGE, 'Assembled response exceeded gateway memory safety limit. Use stream:true.');
      }
      if (hasStopMessageStop) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
    scanner.flush();
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  } finally {
    deadlineReader.dispose();
  }

  if (!hasStopMessageStop) {
    throw upstreamProcessingError(UPSTREAM_PROCESSING_ERROR.TRUNCATED, 'Upstream stream ended before message_stop was received.');
  }
  if (blocks.length === 0) {
    throw upstreamProcessingError(UPSTREAM_PROCESSING_ERROR.EMPTY, 'Upstream returned an empty streaming response.');
  }
  return {
    id: messageBase?.id || `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
    type: 'message',
    role: 'assistant',
    model: messageBase?.model || '',
    content: blocks,
    stop_reason: stopReason || 'end_turn',
    stop_sequence: null,
    usage,
  };
}

function anthropicBlockFromState(
  state: Record<string, unknown> & { text?: string; thinking?: string; signature?: string; partialJson?: string },
): Record<string, unknown> {
  if (state.type === 'tool_use') {
    let input: unknown = {};
    const raw = state.partialJson || '{}';
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) input = parsed;
    } catch {
      input = { _raw: raw };
    }
    return { type: 'tool_use', id: state.id || '', name: state.name || 'unknown_tool', input };
  }
  if (state.type === 'thinking') {
    const block: Record<string, unknown> = { type: 'thinking', thinking: state.thinking || '' };
    if (state.signature) block.signature = state.signature;
    return block;
  }
  if (state.type === 'redacted_thinking') return { type: 'redacted_thinking', data: state.data || '' };
  return { type: 'text', text: state.text || '' };
}

export function synthesizeAnthropicFromMessage(message: Record<string, unknown> | null | undefined, extraHeaders?: Record<string, string>): Response {
  const object: Record<string, unknown> = message && typeof message === 'object' ? message : {};
  const content = Array.isArray(object.content) ? object.content : [];
  const usageObj =
    object.usage && typeof object.usage === 'object' ? (object.usage as Record<string, unknown>) : { input_tokens: 0, output_tokens: 0 };
  const usage = {
    input_tokens: Number(usageObj.input_tokens ?? 0) || 0,
    cache_creation_input_tokens: Number(usageObj.cache_creation_input_tokens ?? 0) || 0,
    cache_read_input_tokens: Number(usageObj.cache_read_input_tokens ?? 0) || 0,
    output_tokens: Number(usageObj.output_tokens ?? 0) || 0,
  };

  const chunks = (function* () {
    const emit = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    yield emit('message_start', {
      type: 'message_start',
      message: {
        id: object.id || `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
        type: 'message',
        role: 'assistant',
        model: object.model || '',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: usage.input_tokens,
          cache_creation_input_tokens: usage.cache_creation_input_tokens,
          cache_read_input_tokens: usage.cache_read_input_tokens,
          output_tokens: 0,
        },
      },
    });
    for (let index = 0; index < content.length; index++) {
      const block = content[index] || {};
      yield emit('content_block_start', { type: 'content_block_start', index, content_block: block });
      if (block.type === 'text' && block.text) {
        yield emit('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } });
      } else if (block.type === 'thinking' && block.thinking) {
        yield emit('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: block.thinking } });
        if (block.signature)
          yield emit('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: block.signature } });
      } else if (block.type === 'tool_use') {
        yield emit('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input ?? {}) },
        });
      }
      yield emit('content_block_stop', { type: 'content_block_stop', index });
    }
    yield emit('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: object.stop_reason || 'end_turn', stop_sequence: null },
      usage,
    });
    yield emit('message_stop', { type: 'message_stop' });
  })();

  const stream = new ReadableStream(
    {
      pull(controller) {
        const chunk = chunks.next();
        if (chunk.done) {
          controller.close();
          return;
        }
        controller.enqueue(syntheticStreamEncoder.encode(chunk.value));
      },
      cancel() {
        chunks.return(undefined);
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(stream, {
    status: 200,
    headers: markSyntheticClientStreamHeaders({
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
      ...(extraHeaders || {}),
    }),
  });
}

