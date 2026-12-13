// First meaningful SSE event guard for the Rust candidate Worker.
// The guard keeps failover legal until a client-visible event is committed, then replays every
// consumed byte to the normal response path.

const MAX_PRE_EVENT_BYTES = 2 * 1024 * 1024;

function guardError(code) {
  const error = new Error(`SSE guard: ${code}`);
  error.code = code;
  return error;
}

function nextEventBoundary(buffer) {
  const lf = buffer.indexOf("\n\n");
  const crlf = buffer.indexOf("\r\n\r\n");
  if (lf < 0 && crlf < 0) return null;
  if (crlf >= 0 && (lf < 0 || crlf < lf)) {
    return { start: crlf, end: crlf + 4 };
  }
  return { start: lf, end: lf + 2 };
}

function eventData(event) {
  const lines = event.split(/\r?\n/);
  const data = [];
  for (const line of lines) {
    if (!line.startsWith("data:")) continue;
    data.push(line.slice(5).replace(/^ /, ""));
  }
  return data.join("\n").trim();
}

export function isRealOutputFor(protocol, surface, json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return false;
  if (protocol === "anthropic" || surface === "messages") {
    if (json.type === "content_block_delta") {
      const delta = json.delta;
      if (!delta || typeof delta !== "object") return false;
      if (delta.type === "text_delta") return typeof delta.text === "string" && delta.text.length > 0;
      if (delta.type === "thinking_delta") {
        return typeof delta.thinking === "string" && delta.thinking.length > 0;
      }
      if (delta.type === "input_json_delta") {
        return typeof delta.partial_json === "string" && delta.partial_json.length > 0;
      }
      return false;
    }
    if (json.type === "content_block_start") {
      const block = json.content_block;
      return Boolean(block && (block.type === "tool_use" || (block.type === "text" && block.text)));
    }
    return false;
  }
  if (surface === "responses") {
    if (
      json.type === "response.output_item.added" &&
      json.item &&
      json.item.type === "function_call"
    ) {
      return true;
    }
    if (typeof json.type === "string" && json.type.endsWith(".delta")) {
      return typeof json.delta === "string" && json.delta.length > 0;
    }
    return false;
  }
  const choice = Array.isArray(json.choices) ? json.choices[0] : null;
  const delta = choice && choice.delta;
  if (!delta || typeof delta !== "object") return false;
  if (typeof delta.content === "string" && delta.content.length > 0) return true;
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
    return true;
  }
  return Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;
}

function replayResponse(upstream, reader, consumed) {
  const replay = consumed.slice();
  const stream = new ReadableStream({
    pull(controller) {
      const buffered = replay.shift();
      if (buffered) {
        controller.enqueue(buffered);
        return undefined;
      }
      return reader.read().then(({ done, value }) => {
        if (done) controller.close();
        else controller.enqueue(value);
      });
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(stream, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: upstream.headers,
  });
}

export async function ensureFirstSseEvent(response, timeoutMs, clientSignal, isRealOutput) {
  if (!response.body) throw guardError("empty");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const consumed = [];
  let buffer = "";
  let preBytes = 0;
  let timer = null;
  let onAbort = null;

  const cleanup = () => {
    if (timer !== null) clearTimeout(timer);
    if (onAbort && clientSignal) clientSignal.removeEventListener("abort", onAbort);
  };
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(guardError("timeout")),
      Math.max(1, Number(timeoutMs) || 30_000),
    );
  });
  const abort = new Promise((_, reject) => {
    if (!clientSignal) return;
    onAbort = () => reject(guardError("aborted"));
    if (clientSignal.aborted) onAbort();
    else clientSignal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), timeout, abort]);
      if (done || !value) throw guardError("empty");
      consumed.push(value);
      preBytes += value.byteLength;
      if (preBytes > MAX_PRE_EVENT_BYTES) throw guardError("too_large");
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const boundary = nextEventBoundary(buffer);
        if (!boundary) break;
        const event = buffer.slice(0, boundary.start);
        buffer = buffer.slice(boundary.end);
        const data = eventData(event);
        if (!data) continue;
        if (data === "[DONE]") throw guardError("done_only");
        let json;
        try {
          json = JSON.parse(data);
        } catch {
          throw guardError("malformed");
        }
        if (json && typeof json === "object" && !Array.isArray(json) && json.error) {
          throw guardError("error_envelope");
        }
        if (!isRealOutput(json)) continue;
        cleanup();
        return replayResponse(response, reader, consumed);
      }
    }
  } catch (error) {
    cleanup();
    await reader.cancel(error).catch(() => {});
    throw error;
  }
}
