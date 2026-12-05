import { markSyntheticClientStreamHeaders } from '../../transport/client-lifecycle.ts';
import { convertSseStream } from '../../transport/convert-sse.ts';
import { createDeadlineReader, createSseScanner } from '../../transport/sse.ts';
import { type BudgetStopReason, ConversionBudgetStop, createMatrixBudget, type MatrixConversionBudget, outputUnitsOf } from '../budget.ts';
import { IrCollector, type IrEvent, type IrPart, type IrProtocol, type IrReply, isRecord } from '../ir.ts';
import { ResponsesEventBuilder } from '../responses-events.ts';
import type { ConversionDiagnostic } from '../result.ts';
import { ConversionError } from '../validation.ts';
import { AnthropicStreamDecoder, AnthropicStreamEncoder } from './anthropic-stream.ts';
import { ChatStreamDecoder, ChatStreamEncoder } from './chat-stream.ts';
import { replyToObject, replyToResponsesObject } from './response.ts';
import { ResponsesStreamDecoder, ResponsesStreamEncoder } from './responses-stream.ts';

const matrixStreamTextEncoder = new TextEncoder();

export type MatrixStreamHandle = {
  clientStream: ReadableStream<Uint8Array>;
  collector: IrCollector;
  from: IrProtocol;
  to: IrProtocol;
  replyIfDone: () => IrReply | null;
  diagnostics: () => readonly ConversionDiagnostic[];
  budgetExceeded: () => BudgetStopReason | null;
};

export type MatrixStreamBudget = {
  cfg: MatrixConversionBudget;
  mode: 'error' | 'truncate';
  stopChunk: Uint8Array | null;
};

export function openMatrixStream(
  upstreamBody: ReadableStream<Uint8Array> | null | undefined,
  from: IrProtocol,
  to: IrProtocol,
  fallbackId: string,
  options: { onUpstreamUsage?: (usage: unknown) => void; seedInputTokens?: number; model?: string; budget?: MatrixStreamBudget } = {},
): MatrixStreamHandle {
  const collector = new IrCollector();
  const decoder = makeDecoder(from);
  const encoder = makeEncoder(to);
  const textEncoder = matrixStreamTextEncoder;
  let finalReply: IrReply | null = null;
  const budget = createMatrixBudget(options.budget?.cfg ?? null);
  let budgetStop: BudgetStopReason | null = null;

  const stopByBudget = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    budgetStop = budget?.stopped ?? null;
    if (options.budget?.mode === 'truncate') {
      collector.feed({ type: 'stop', stop: 'length' });
      sealReply(controller);
      return;
    }
    if (options.budget?.stopChunk instanceof Uint8Array && options.budget.stopChunk.byteLength > 0) {
      controller.enqueue(options.budget.stopChunk);
      return;
    }
    enqueue(controller, textEncoder, [
      'data: {"error":{"message":"Gateway conversion output budget exceeded.","type":"api_error","code":"conversion_budget_exceeded"}}\n\n',
      'data: [DONE]\n\n',
    ]);
  };

  const onData = (data: string, controller: ReadableStreamDefaultController<Uint8Array>): void => {
    const { events, terminal } = pushDecoder(decoder, from, data);
    for (const event of events) {
      if (event.type === 'error') {
        throw upstreamReportedError(event.message);
      }
      if (event.type === 'usage') options.onUpstreamUsage?.(event.raw);
      const seeded =
        event.type === 'start' && event.inputTokens === undefined && options.seedInputTokens !== undefined
          ? { ...event, inputTokens: options.seedInputTokens }
          : event;
      const stamped = seeded.type === 'start' && options.model ? { ...seeded, model: options.model } : seeded;
      if (budget) {
        if (!budget.beginEvent(event) || !budget.chargeOutput(outputUnitsOf(event))) {
          stopByBudget(controller);
          return;
        }
      }
      collector.feed(stamped);
      enqueue(controller, textEncoder, encoder.write(stamped));
    }
    if (terminal) sealReply(controller);
  };

  const sealReply = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    if (finalReply) return;
    finalReply = collector.finish(fallbackId);
    enqueue(controller, textEncoder, encoder.finish(finalReply));
  };

  const clientStream = convertSseStream(
    upstreamBody,
    onData,
    () => decoder.done || budgetStop !== null,
    (controller) => {
      if (!endsCleanly(decoder)) return false;
      sealReply(controller);
      return true;
    },
  );
  return {
    clientStream,
    collector,
    from,
    to,
    replyIfDone: () => finalReply,
    diagnostics: () => streamDiagnostics(finalReply, to),
    budgetExceeded: () => budgetStop,
  };
}

function upstreamReportedError(message: string): Error {
  void message;
  return new Error('Upstream stream error');
}

function enqueue(controller: ReadableStreamDefaultController<Uint8Array>, textEncoder: TextEncoder, chunks: string[]): void {
  for (const chunk of chunks) {
    if (chunk) controller.enqueue(textEncoder.encode(chunk));
  }
}

function makeDecoder(from: IrProtocol): ChatStreamDecoder | AnthropicStreamDecoder | ResponsesStreamDecoder {
  switch (from) {
    case 'openai_chat':
      return new ChatStreamDecoder();
    case 'anthropic':
      return new AnthropicStreamDecoder();
    case 'openai_responses':
      return new ResponsesStreamDecoder();
    default:
      throw new ConversionError(`conversion_not_supported: matrix decoder "${String(from)}"`);
  }
}

type MatrixStreamEncoder = { write(event: IrEvent): string[]; finish(reply: IrReply): string[] };

function makeEncoder(to: IrProtocol): MatrixStreamEncoder {
  switch (to) {
    case 'openai_chat':
      return new ChatStreamEncoder();
    case 'anthropic':
      return new AnthropicStreamEncoder();
    case 'openai_responses':
      return new ResponsesStreamEncoder();
    default:
      throw new ConversionError(`conversion_not_supported: matrix encoder "${String(to)}"`);
  }
}

function pushDecoder(
  decoder: ChatStreamDecoder | AnthropicStreamDecoder | ResponsesStreamDecoder,
  from: IrProtocol,
  data: string,
): { events: IrEvent[]; terminal: boolean } {
  if (decoder instanceof ChatStreamDecoder) return decoder.push(data);
  if (data === '[DONE]') return { events: [], terminal: true };
  if (from === 'anthropic') {
    let payload: unknown;
    try {
      payload = JSON.parse(data);
    } catch {
      throw new Error('Malformed upstream SSE JSON');
    }
    if (decoder instanceof AnthropicStreamDecoder) return decoder.push(payload);
    return { events: [], terminal: false };
  }
  if (decoder instanceof ResponsesStreamDecoder) return decoder.push(data);
  return { events: [], terminal: false };
}

function endsCleanly(decoder: ChatStreamDecoder | AnthropicStreamDecoder | ResponsesStreamDecoder): boolean {
  return decoder instanceof ChatStreamDecoder && decoder.finishedReply;
}

function streamDiagnostics(reply: IrReply | null, to: IrProtocol): readonly ConversionDiagnostic[] {
  const diagnostics: ConversionDiagnostic[] = [];
  const droppedReasoning = reply?.parts.some((part) => part.type === 'thinking' && (to === 'anthropic' || part.sealed)) ?? false;
  if (droppedReasoning) diagnostics.push({ feature: 'thinking_history', action: 'dropped' });
  return diagnostics;
}

export async function collectMatrixObject(
  upstreamBody: ReadableStream<Uint8Array> | null | undefined,
  from: IrProtocol,
  to: IrProtocol,
  fallbackId: string,
  clientSignal?: AbortSignal | null,
  deadlineMs?: number | null,
  options: {
    seedInputTokens?: number;
    onUpstreamUsage?: (raw: unknown) => void;
    model?: string;
    budget?: { cfg: MatrixConversionBudget; mode: 'error' | 'truncate' };
  } = {},
): Promise<{ reply: IrReply; object: Record<string, unknown>; diagnostics: readonly ConversionDiagnostic[] }> {
  if (!upstreamBody) throw new Error('Upstream response has no body.');
  const collector = new IrCollector();
  const decoder = makeDecoder(from);
  const budget = createMatrixBudget(options.budget?.cfg ?? null);
  if (from === 'anthropic' && (options.seedInputTokens ?? 0) > 0) {
    collector.feed({ type: 'start', id: '', model: options.model ?? '', inputTokens: options.seedInputTokens });
  }
  let hasTerminal = false;

  const scanner = createSseScanner((data) => {
    const { events, terminal } = pushDecoder(decoder, from, data);
    for (const event of events) {
      if (event.type === 'error') throw new Error(`upstream stream error: ${event.message || 'unknown'}`);
      if (event.type === 'usage') options.onUpstreamUsage?.(event.raw);
      if (budget) {
        if (!budget.beginEvent(event) || !budget.chargeOutput(outputUnitsOf(event))) {
          if (options.budget?.mode === 'truncate') {
            collector.feed({ type: 'stop', stop: 'length' });
            hasTerminal = true;
            return;
          }
          throw new ConversionBudgetStop(budget.stopped as BudgetStopReason);
        }
      }
      const stamped = event.type === 'start' && options.model ? { ...event, model: options.model } : event;
      collector.feed(stamped);
    }
    if (terminal) hasTerminal = true;
  });

  const reader = upstreamBody.getReader();
  const textDecoder = new TextDecoder();
  const deadlineReader = createDeadlineReader(reader, deadlineMs, () => {
    throw new Error('Upstream stream deadline exceeded during matrix collection.');
  });
  try {
    for (;;) {
      if (clientSignal?.aborted) {
        await reader.cancel().catch(() => {});
        throw new DOMException('Client aborted during stream assembly.', 'AbortError');
      }
      const { done, value } = await deadlineReader.read();
      if (done) break;
      scanner.push(textDecoder.decode(value, { stream: true }));
      if (hasTerminal) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
    scanner.flush();
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    deadlineReader.dispose();
  }
  if (!hasTerminal && !decoder.done && !endsCleanly(decoder)) throw new Error('Upstream stream interrupted before terminal event.');

  const reply = collector.finish(fallbackId);
  return { reply, object: replyToObject(reply, to), diagnostics: streamDiagnostics(reply, to) };
}

export function synthesizeMatrixStreamFromObject(reply: IrReply, to: IrProtocol): Response {
  const chunks = synthesizeMatrixChunks(reply, to);
  const stream = new ReadableStream(
    {
      pull(controller) {
        const chunk = chunks.next();
        if (chunk.done) {
          controller.close();
          return;
        }
        controller.enqueue(matrixStreamTextEncoder.encode(chunk.value));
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
      'x-request-id': reply.id,
    }),
  });
}

function* synthesizeMatrixChunks(reply: IrReply, to: IrProtocol): Generator<string, void, undefined> {
  if (to === 'openai_responses') {
    yield* synthesizeResponsesChunks(reply);
    return;
  }
  const encoder: MatrixStreamEncoder = to === 'openai_chat' ? new ChatStreamEncoder() : new AnthropicStreamEncoder();
  yield* encoder.write({ type: 'start', id: reply.id, model: reply.model });
  for (const part of reply.parts) {
    for (const event of partToEvents(part)) yield* encoder.write(event);
  }
  yield* encoder.finish(reply);
}

function* synthesizeResponsesChunks(reply: IrReply): Generator<string, void, undefined> {
  const builder = new ResponsesEventBuilder();
  const object = replyToResponsesObject(reply);
  yield builder.response_created({ ...object, status: 'in_progress' });
  const output = Array.isArray(object.output) ? object.output : [];
  for (let i = 0; i < output.length; i++) {
    const item = isRecord(output[i]) ? output[i] : {};
    const itemId = typeof item.id === 'string' && item.id ? item.id : `item_${i}`;
    yield builder.output_item_added(i, { ...item, status: 'in_progress' });
    if (item.type === 'message') {
      const text = firstTextOf(item.content, 'text');
      yield builder.content_part_added(itemId, i);
      if (text) yield builder.output_text_delta(itemId, i, text);
      yield builder.output_text_done(itemId, i, text);
      yield builder.content_part_done(itemId, i, text);
    } else if (item.type === 'reasoning') {
      const text = firstTextOf(item.summary, 'text');
      if (text) {
        yield builder.reasoning_text_delta(itemId, i, text);
        yield builder.reasoning_text_done(itemId, i, text);
      }
    } else if (item.type === 'function_call') {
      const args = typeof item.arguments === 'string' ? item.arguments : '';
      yield builder.function_call_arguments_delta(itemId, i, args);
      yield builder.function_call_arguments_done(itemId, i, args);
    }
    yield builder.output_item_done(i, item);
  }
  yield object.status === 'incomplete' ? builder.response_incomplete(object) : builder.response_completed(object);
}

function firstTextOf(container: unknown, field: string): string {
  if (!Array.isArray(container)) return '';
  const head = container.find((entry) => isRecord(entry) && typeof entry[field] === 'string');
  return head && isRecord(head) ? (head[field] as string) : '';
}

function* partToEvents(part: IrPart): Generator<IrEvent, void, undefined> {
  switch (part.type) {
    case 'text':
      if (part.text) yield { type: 'text', text: part.text };
      return;
    case 'thinking':
      if (part.sealed) {
        yield { type: 'sealed', text: part.data || '' };
        return;
      }
      if (!part.text) return;
      yield { type: 'think', text: part.text };
      if (part.signature) yield { type: 'sig', signature: part.signature };
      return;
    case 'tool_call':
      yield { type: 'tool_start', id: part.id, name: part.name };
      yield { type: 'tool_args', args: part.args };
      return;
    default:
      return;
  }
}

