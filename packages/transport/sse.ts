export const GUARD_ERROR = {
  TIMEOUT: 'first_event_timeout',
  EMPTY: 'empty_stream',
  DONE_ONLY: 'done_only_stream',
  ABORTED: 'client_aborted',
  MALFORMED: 'malformed_first_event',
  ERROR_ENVELOPE: 'first_event_error_envelope',
  PRE_EVENT_BYTES_EXCEEDED: 'first_event_pre_bytes_exceeded',
  SSE_LINE_EXCEEDED: 'first_event_sse_line_exceeded',
} as const;

export type GuardErrorCode = (typeof GUARD_ERROR)[keyof typeof GUARD_ERROR];

class GuardError extends Error {
  code: GuardErrorCode;
  constructor(code: GuardErrorCode) {
    super(code);
    this.name = 'FirstEventGuardError';
    this.code = code;
  }
}

export function guardError(code: GuardErrorCode): GuardError {
  return new GuardError(code);
}

export const FIRST_EVENT_MAX_SSE_LINE = 1024 * 1024;

export type SseEventState = { dataLines: string[]; dataLength: number };
export type SseEventHandler = (data: string) => void;

export function createSseScanner(onEvent: SseEventHandler): { push(chunkText: string): void; flush(): void } {
  let buffer = '';
  const eventState: SseEventState = { dataLines: [], dataLength: 0 };
  return {
    push(chunkText: string): void {
      buffer += chunkText;
      if (chunkText.includes('\n')) buffer = drainLines(buffer, eventState, onEvent);
      if (buffer.length > FIRST_EVENT_MAX_SSE_LINE) {
        throw guardError(GUARD_ERROR.SSE_LINE_EXCEEDED);
      }
    },
    flush(): void {
      buffer = drainLines(`${buffer}`, eventState, onEvent, true);
    },
  };
}

function drainLines(buffer: string, eventState: SseEventState, onEvent: SseEventHandler, shouldFlush: boolean = false): string {
  let rest = buffer;
  for (;;) {
    const newline = rest.indexOf('\n');
    if (newline < 0) break;
    let line = rest.slice(0, newline);
    rest = rest.slice(newline + 1);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line.length > FIRST_EVENT_MAX_SSE_LINE) {
      throw guardError(GUARD_ERROR.SSE_LINE_EXCEEDED);
    }
    handleSseLine(line, eventState, onEvent);
  }
  if (shouldFlush) {
    let tail = rest;
    if (tail.endsWith('\r')) tail = tail.slice(0, -1);
    if (tail.length > FIRST_EVENT_MAX_SSE_LINE) {
      throw guardError(GUARD_ERROR.SSE_LINE_EXCEEDED);
    }
    if (tail) handleSseLine(tail, eventState, onEvent);
    dispatchData(eventState, onEvent);
    return '';
  }
  return rest;
}

function handleSseLine(line: string, eventState: SseEventState, onEvent: SseEventHandler): void {
  if (line === '') {
    dispatchData(eventState, onEvent);
    return;
  }
  if (line.charCodeAt(0) === 58) return;
  if (!line.startsWith('data:')) return;
  const value = line.slice(5).trimStart();
  if (eventState.dataLines.length > 0 && isCompletePayload(eventState.dataLines.join('\n'))) {
    dispatchData(eventState, onEvent);
  }
  const separatorLength = eventState.dataLines.length > 0 ? 1 : 0;
  if (eventState.dataLength + separatorLength + value.length > FIRST_EVENT_MAX_SSE_LINE) {
    throw guardError(GUARD_ERROR.SSE_LINE_EXCEEDED);
  }
  eventState.dataLines.push(value);
  eventState.dataLength += separatorLength + value.length;
}

function dispatchData(eventState: SseEventState, onEvent: SseEventHandler): void {
  const { dataLines } = eventState;
  if (dataLines.length === 0) return;
  const data = dataLines.join('\n');
  dataLines.length = 0;
  eventState.dataLength = 0;
  onEvent(data);
}

function isCompletePayload(data: string): boolean {
  if (!data || data === '[DONE]') return true;
  try {
    JSON.parse(data);
    return true;
  } catch {
    return false;
  }
}

export async function readWithDeadline(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  deadlineMs: number | null | undefined,
  onDeadline: (message: string) => Promise<never>,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  const deadlineReader = createDeadlineReader(reader, deadlineMs, onDeadline);
  try {
    return await deadlineReader.read();
  } finally {
    deadlineReader.dispose();
  }
}

export function createDeadlineReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  deadlineMs: number | null | undefined,
  onDeadline: (message: string) => Promise<never>,
): { read(): Promise<ReadableStreamReadResult<Uint8Array>>; dispose(): void } {
  if (!deadlineMs || deadlineMs <= 0) return { read: () => reader.read(), dispose: () => {} };

  const deadlineReason = 'Attempt deadline reached while assembling the response body.';
  let timerId: ReturnType<typeof setTimeout> | undefined;
  let hasExpired = false;
  const remainingMs = deadlineMs - Date.now();
  const timeoutP = new Promise<{ isTimedOut: true }>((resolve) => {
    if (remainingMs <= 0) {
      hasExpired = true;
      resolve({ isTimedOut: true });
      return;
    }
    timerId = setTimeout(() => {
      hasExpired = true;
      resolve({ isTimedOut: true });
    }, remainingMs);
  });

  return {
    async read() {
      if (hasExpired) return onDeadline(deadlineReason);
      const result = await Promise.race([
        reader.read().then((value) => ({ isTimedOut: false as const, value })),
        timeoutP,
      ]);
      if (result.isTimedOut) return onDeadline(deadlineReason);
      return result.value;
    },
    dispose() {
      if (timerId !== undefined) clearTimeout(timerId);
    },
  };
}

