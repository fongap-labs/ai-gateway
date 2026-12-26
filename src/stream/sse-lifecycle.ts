import { coreReady, rustSseScan } from '../../rust/core.ts';
import { mergeReportedUsage, normalizeTokenUsage } from '../observability/token-usage.ts';

export type SseProtocol = 'openai_chat' | 'openai_responses' | 'anthropic';
export type SseTerminal = 'success' | 'failure' | null;

const MAX_LINE_CHARS = 64 * 1024;
const MAX_FRAME_CHARS = 64 * 1024;
const MAX_DECODE_BYTES = 16 * 1024;
const MAX_PENDING_BYTES = 64 * 1024;

export class SseLifecycleObserver {
  private lineBuffer = '';
  private eventName = '';
  private dataLines: string[] = [];
  private frameChars = 0;
  private overflowedFrame = false;
  private _observationTruncated = false;
  private _incompleteResponse = false;
  private _missingFinishReason = false;
  private openAIChatFinishReasonSeen = false;
  private _malformedEvent = false;
  private _bytesAfterTerminal = false;
  private pending = new Uint8Array(0);
  private pendingLength = 0;
  private scannedLength = 0;
  private eventStart = 0;
  private asciiPending = true;
  private legacyMode = false;
  private readonly protocol: SseProtocol;
  private readonly strictDataValidation: boolean;
  private _terminal: SseTerminal = null;
  private _usage: unknown = null;
  private _unsafeToolUse = false;
  private readonly byteDecoder = new TextDecoder();

  constructor(protocol: SseProtocol, options: { strictDataValidation?: boolean } = {}) {
    this.protocol = protocol;
    this.strictDataValidation = options.strictDataValidation === true;
  }

  get terminal(): SseTerminal {
    return this._terminal;
  }

  get usage(): unknown {
    return this._usage;
  }

  get unsafeToolUse(): boolean {
    return this._unsafeToolUse;
  }

  get observationTruncated(): boolean {
    return this._observationTruncated;
  }

  get incompleteResponse(): boolean {
    return this._incompleteResponse;
  }

  get missingFinishReason(): boolean {
    return this._missingFinishReason;
  }

  get malformedEvent(): boolean {
    return this._malformedEvent;
  }

  get bytesAfterTerminal(): boolean {
    return this._bytesAfterTerminal;
  }

  noteTrailingBytes(): void {
    this._bytesAfterTerminal = true;
  }

  pushBytes(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    if (!coreReady() || this.legacyMode) {
      this.pushDecodedBytes(bytes);
      return;
    }
    if (this._terminal) {
      this._bytesAfterTerminal = true;
      return;
    }
    this.appendPending(bytes);
    if (this.pendingLength > MAX_PENDING_BYTES) {
      this.dropOversizedPending();
      return;
    }
    this.scanNewBytes();
    if (this._terminal) {
      if (this.pendingLength > 0) this._bytesAfterTerminal = true;
      this.pendingLength = 0;
    }
  }

  /**
   * Scans only the bytes appended since the previous call. The pending buffer
   * starts at an event boundary, so the scan resumes at the last scanned
   * offset (aligned to a line start) instead of rescanning the whole event.
   */
  private scanNewBytes(): void {
    let base = this.scannedLength;
    if (base >= this.pendingLength) return;
    if (base > 0 && this.pending[base - 1] !== 0x0a) {
      const newline = this.pending.indexOf(0x0a, base);
      if (newline < 0) {
        this.scannedLength = this.pendingLength;
        return;
      }
      base = newline + 1;
    }
    const scan = rustSseScan(this.pending.subarray(base, this.pendingLength));
    if (!scan) {
      this.legacyMode = true;
      const legacy = this.takePending();
      this.scannedLength = 0;
      this.eventStart = 0;
      this.asciiPending = true;
      this.pushDecodedBytes(legacy);
      return;
    }
    if (scan.events > 0) {
      const spans = scan.spans;
      let consumed = this.eventStart;
      // ASCII prefixes let one decode serve every event: byte offsets are
      // string offsets, so each event is a slice instead of a decoder call.
      if (this.asciiPending && scan.ascii) {
        const whole = this.byteDecoder.decode(this.pending.subarray(0, base + (spans[scan.events * 2 - 1] as number)), { stream: true });
        for (let index = 0; index < scan.events; index++) {
          const end = base + (spans[index * 2 + 1] as number);
          this.consumeEventText(whole.slice(this.eventStart, end));
          this.eventStart = end;
          consumed = end;
          if (this._terminal) {
            if (end < this.pendingLength || index + 1 < scan.events) this._bytesAfterTerminal = true;
            break;
          }
        }
      } else {
        for (let index = 0; index < scan.events; index++) {
          const end = base + (spans[index * 2 + 1] as number);
          const text = this.byteDecoder.decode(this.pending.subarray(this.eventStart, end), { stream: true });
          this.consumeEventText(text);
          this.eventStart = end;
          consumed = end;
          if (this._terminal) {
            if (end < this.pendingLength || index + 1 < scan.events) this._bytesAfterTerminal = true;
            break;
          }
        }
      }
      this.shiftPending(consumed);
      this.scannedLength = 0;
      this.eventStart = 0;
      this.asciiPending = scan.ascii;
      if (this._terminal) return;
    } else {
      this.asciiPending = this.asciiPending && scan.ascii;
    }
    this.scannedLength = this.pendingLength;
  }

  private dropOversizedPending(): void {
    // A stream without event boundaries must not grow memory: drop the frame
    // and keep only the tail of the current line.
    this.dropFrame();
    const lastNewline = this.pending.lastIndexOf(0x0a, this.pendingLength - 1);
    const keepFrom = lastNewline >= 0 ? lastNewline + 1 : this.pendingLength;
    this.shiftPending(keepFrom);
    this.scannedLength = 0;
    this.eventStart = 0;
    this.asciiPending = true;
  }

  private appendPending(bytes: Uint8Array): void {
    const needed = this.pendingLength + bytes.byteLength;
    if (needed > this.pending.length) {
      const grown = new Uint8Array(Math.max(needed, this.pending.length * 2, 1024));
      grown.set(this.pending.subarray(0, this.pendingLength));
      this.pending = grown;
    }
    this.pending.set(bytes, this.pendingLength);
    this.pendingLength = needed;
  }

  private shiftPending(consumed: number): void {
    if (consumed >= this.pendingLength) {
      this.pendingLength = 0;
      return;
    }
    this.pending.copyWithin(0, consumed, this.pendingLength);
    this.pendingLength -= consumed;
  }

  private takePending(): Uint8Array {
    const value = this.pending.slice(0, this.pendingLength);
    this.pendingLength = 0;
    return value;
  }

  private consumeEventText(text: string): void {
    let offset = 0;
    while (offset < text.length) {
      const newline = text.indexOf('\n', offset);
      if (newline < 0) {
        this.consumeLine(text.slice(offset).replace(/\r$/, ''));
        return;
      }
      this.consumeLine(text.slice(offset, newline).replace(/\r$/, ''));
      offset = newline + 1;
      if (this._terminal) return;
    }
  }

  private pushDecodedBytes(bytes: Uint8Array): void {
    for (let offset = 0; offset < bytes.byteLength; offset += MAX_DECODE_BYTES) {
      this.push(this.byteDecoder.decode(bytes.subarray(offset, offset + MAX_DECODE_BYTES), { stream: true }));
    }
  }

  finishBytes(): void {
    if (this.pendingLength > 0) {
      const remainder = this.takePending();
      this.push(this.byteDecoder.decode(remainder));
    } else {
      this.push(this.byteDecoder.decode());
    }
    this.flush();
  }

  push(text: string): void {
    if (!text) return;
    if (this._terminal) {
      this._bytesAfterTerminal = true;
      return;
    }
    let offset = 0;
    while (offset < text.length) {
      const newline = text.indexOf('\n', offset);
      if (newline < 0) {
        const tailChars = text.length - offset;
        if (this.lineBuffer.length + tailChars > MAX_LINE_CHARS) {
          this.lineBuffer = '';
          this.dropFrame();
        } else this.lineBuffer += text.slice(offset);
        return;
      }
      const lineChars = newline - offset;
      if (this.lineBuffer.length + lineChars > MAX_LINE_CHARS) {
        this.lineBuffer = '';
        this.dropFrame();
      } else {
        let line = this.lineBuffer + text.slice(offset, newline);
        this.lineBuffer = '';
        if (line.endsWith('\r')) line = line.slice(0, -1);
        this.consumeLine(line);
      }
      if (this._terminal) {
        if (newline + 1 < text.length) this._bytesAfterTerminal = true;
        return;
      }
      offset = newline + 1;
    }
  }

  flush(): void {
    if (this._terminal) return;
    if (this.lineBuffer) this.consumeLine(this.lineBuffer.replace(/\r$/, ''));
    this.lineBuffer = '';
    this.dispatchFrame();
  }

  private dropFrame(): void {
    this._observationTruncated = true;
    this.eventName = '';
    this.dataLines = [];
    this.frameChars = 0;
    this.overflowedFrame = true;
  }

  private consumeLine(line: string): void {
    if (line.length > MAX_LINE_CHARS) {
      this.dropFrame();
      return;
    }
    if (line === '') {
      this.dispatchFrame();
      return;
    }
    if (line.startsWith(':') || this.overflowedFrame) return;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const rawValue = colon < 0 ? '' : line.slice(colon + 1);
    const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;
    this.frameChars += line.length;
    if (this.frameChars > MAX_FRAME_CHARS) {
      this.dropFrame();
      return;
    }
    if (field === 'event') this.eventName = value.slice(0, 256);
    else if (field === 'data') this.dataLines.push(value);
  }

  private dispatchFrame(): void {
    if (this.overflowedFrame) {
      this.eventName = '';
      this.dataLines = [];
      this.frameChars = 0;
      this.overflowedFrame = false;
      return;
    }
    const eventName = this.eventName;
    const data = this.dataLines.join('\n');
    this.eventName = '';
    this.dataLines = [];
    this.frameChars = 0;
    if (!eventName && !data) return;

    const eventFailure = eventName === 'error' || eventName === 'response.failed' || eventName === 'response.incomplete';
    const eventSuccess =
      (this.protocol === 'openai_responses' && eventName === 'response.completed') || (this.protocol === 'anthropic' && eventName === 'message_stop');
    if (this.protocol === 'openai_chat' && data.trim() === '[DONE]') {
      if (this._terminal !== 'failure' && !this.openAIChatFinishReasonSeen) this._missingFinishReason = true;
      this._terminal = 'success';
      return;
    }

    const inspectData = this.strictDataValidation || shouldInspectFrame(this.protocol, eventName, data);
    if (data && data.length <= MAX_FRAME_CHARS && data.trim() !== '[DONE]' && inspectData) {
      try {
        const payload = JSON.parse(data) as Record<string, unknown>;
        if (payload && typeof payload === 'object') {
          if (this.protocol === 'openai_chat' && hasOpenAIChatFinishReason(payload)) this.openAIChatFinishReasonSeen = true;
          this._unsafeToolUse ||= containsToolInvocation(payload);
          this._incompleteResponse ||= containsIncompleteResponse(payload);
          const reported =
            payload.response && typeof payload.response === 'object' && 'usage' in payload.response
              ? (payload.response as Record<string, unknown>).usage
              : payload.message && typeof payload.message === 'object' && 'usage' in payload.message
                ? (payload.message as Record<string, unknown>).usage
                : payload.usage;
          if (reported !== undefined) {
            const merged = mergeReportedUsage(this._usage, reported);
            if (normalizeTokenUsage(merged)) this._usage = merged;
          }
        }
        if (payload && typeof payload === 'object' && payload.error != null) this._terminal = 'failure';
        if (this.protocol === 'openai_responses') {
          const response = payload.response;
          if (response && typeof response === 'object') {
            const status = (response as Record<string, unknown>).status;
            if (status === 'failed' || status === 'incomplete') this._terminal = 'failure';
          }
        }
      } catch {
        this._malformedEvent = true;
      }
    } else if (this.strictDataValidation && data && data.trim() === '[DONE]' && this.protocol !== 'openai_chat') {
      this._malformedEvent = true;
    }
    if (eventFailure) this._terminal = 'failure';
    else if (eventSuccess && this._terminal !== 'failure') {
      if (this.strictDataValidation && (!data || data.trim() === '[DONE]' || !inspectData)) this._malformedEvent = true;
      this._terminal = 'success';
    }
  }
}

function shouldInspectFrame(protocol: SseProtocol, eventName: string, data: string): boolean {
  if (
    eventName === 'error' ||
    eventName === 'response.completed' ||
    eventName === 'response.failed' ||
    eventName === 'response.incomplete' ||
    eventName === 'message_start' ||
    eventName === 'message_delta' ||
    eventName === 'message_stop'
  )
    return true;
  if (protocol === 'openai_responses' && /^(?:response\.(?:output_text|reasoning_text|refusal|content_part)\.)/.test(eventName)) return false;
  return (
    /"(?:error|tool_calls|function_call|tool_use|computer_call|incomplete_details)"\s*:/i.test(data) ||
    /"(?:finish_reason|stop_reason)"\s*:\s*"(?:[^"\\]|\\.)+"/i.test(data) ||
    /"usage"\s*:\s*\{/i.test(data) ||
    /"status"\s*:\s*"(?:failed|incomplete)"/i.test(data) ||
    /"type"\s*:\s*"(?:tool_use|function_call|computer_call)"/i.test(data)
  );
}

function containsToolInvocation(value: unknown, key = ''): boolean {
  if (/^(?:tool_calls|function_call|tool_use|computer_call)$/i.test(key)) return true;
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((entry) => containsToolInvocation(entry));
  for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
    if (/^(?:finish_reason|stop_reason)$/i.test(childKey) && /^(?:tool_calls|function_call|tool_use)$/i.test(String(childValue))) return true;
    if (/^type$/i.test(childKey) && /^(?:function_call|tool_use|computer_call)$/i.test(String(childValue))) return true;
    if (containsToolInvocation(childValue, childKey)) return true;
  }
  return false;
}

function containsIncompleteResponse(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(containsIncompleteResponse);
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (/^(?:finish_reason|stop_reason)$/i.test(key) && /^(?:length|content_filter|max_tokens)$/i.test(String(child))) return true;
    if (containsIncompleteResponse(child)) return true;
  }
  return false;
}

function hasOpenAIChatFinishReason(payload: Record<string, unknown>): boolean {
  if (!Array.isArray(payload.choices)) return false;
  return payload.choices.some((choice) => {
    if (choice === null || typeof choice !== 'object' || Array.isArray(choice)) return false;
    const finishReason = (choice as Record<string, unknown>).finish_reason;
    return typeof finishReason === 'string' && finishReason.length > 0;
  });
}
