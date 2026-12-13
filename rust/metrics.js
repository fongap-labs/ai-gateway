// Isolate-local request counters and Prometheus text for the Rust candidate Worker.
// Counters are best-effort and reset when the isolate is recycled. They are not billing-grade.

const INFERENCE_PATHS = new Set([
  "/v1/chat/completions",
  "/chat/completions",
  "/v1/responses",
  "/responses",
  "/v1/messages",
  "/messages",
  "/v1/messages/count_tokens",
  "/messages/count_tokens",
  "/v1/images/generations",
  "/images/generations",
]);

const state = {
  startedAt: Date.now(),
  requests: 0,
  successes: 0,
  failures: 0,
  active: 0,
  cancellations: 0,
};

export function isCountedRoute(method, pathname) {
  return String(method).toUpperCase() === "POST" && INFERENCE_PATHS.has(pathname);
}

export function beginRequest(isCounted) {
  if (!isCounted) return;
  state.requests += 1;
  state.active += 1;
}

export function endRequest(isCounted, status, isAborted = false) {
  if (!isCounted) return;
  state.active = Math.max(0, state.active - 1);
  if (isAborted || status >= 400) {
    state.failures += 1;
    if (isAborted) state.cancellations += 1;
  } else {
    state.successes += 1;
  }
}

export function renderMetrics() {
  const lines = [];
  const emit = (name, type, help, value) => {
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} ${type}`);
    lines.push(`${name} ${value}`);
  };
  emit(
    "gateway_client_requests_total",
    "counter",
    "Counted client API requests since isolate start.",
    state.requests,
  );
  emit(
    "gateway_client_successes_total",
    "counter",
    "Successful client API responses (HTTP status below 400).",
    state.successes,
  );
  emit(
    "gateway_client_failures_total",
    "counter",
    "Failed client API responses (HTTP status 400 or above, or stream error).",
    state.failures,
  );
  emit(
    "gateway_client_active_requests",
    "gauge",
    "Client requests currently active in this isolate.",
    state.active,
  );
  emit(
    "gateway_client_cancellations_total",
    "counter",
    "Client requests cancelled in this isolate.",
    state.cancellations,
  );
  lines.push(`# HELP gateway_isolate_started_seconds Unix time when this isolate started counting.`);
  lines.push(`# TYPE gateway_isolate_started_seconds gauge`);
  lines.push(`gateway_isolate_started_seconds ${Math.floor(state.startedAt / 1000)}`);
  return `${lines.join("\n")}\n`;
}

function bearerSecret(header) {
  if (typeof header !== "string") return "";
  const match = header.match(/^Bearer\s+(.+)$/);
  return match ? match[1].trim() : "";
}

function constantTimeEqual(left, right) {
  const a = String(left);
  const b = String(right);
  let diff = a.length ^ b.length;
  const max = Math.max(a.length, b.length);
  for (let index = 0; index < max; index += 1) {
    diff |= (a.charCodeAt(index) || 0) ^ (b.charCodeAt(index) || 0);
  }
  return diff === 0;
}

export function canReadDiagnostics(env, authorization) {
  const raw = String(env?.AIG_DIAGNOSTICS_GROUPS ?? "MAX,ULTRA").trim();
  if (!raw || raw === "*") return true;
  const secret = bearerSecret(authorization);
  if (!secret) return false;
  for (const group of raw.split(",").map((value) => value.trim().toUpperCase())) {
    if (!group) continue;
    const configured = env?.[`AIG_ACCESS_KEY_${group}`];
    if (typeof configured === "string" && configured && constantTimeEqual(configured, secret)) {
      return true;
    }
  }
  return false;
}
