// CORS and baseline security headers for the Rust candidate Worker.
// Mirrors packages/transport/http.ts without introducing localized user-facing copy.

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

const ALLOWED_REQUEST_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "content-type",
  "accept",
  "idempotency-key",
  "anthropic-version",
  "anthropic-beta",
  "x-session-id",
  "x-gateway-deadline-ms",
]);

const EXPOSE_HEADERS = [
  "X-Request-Id",
  "Request-Id",
  "Retry-After",
  "X-Should-Retry",
  "X-Gateway-Error-Code",
  "X-Gateway-Retryable",
  "X-Gateway-Budget-Exhausted",
  "X-Gateway-Attempts",
  "X-Gateway-Dispatches",
  "X-Gateway-Hedges",
  "X-Gateway-Failure-Kinds",
].join(",");

function allowedOrigin(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return null;
  if (raw === "*") return "*";
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.hostname !== "localhost") return null;
    if (url.pathname !== "/" && url.pathname !== "") return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function corsHeaders(request, env) {
  const origin = allowedOrigin(env?.AIG_CORS_ORIGIN);
  if (!origin) return { ...SECURITY_HEADERS };
  const requested = String(request.headers.get("access-control-request-headers") || "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const accepted = requested.filter((value) => ALLOWED_REQUEST_HEADERS.has(value));
  const headers = {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers":
      accepted.length > 0
        ? accepted.join(", ")
        : "Authorization,X-Api-Key,Content-Type,Accept",
    "access-control-max-age": "86400",
    "access-control-expose-headers": EXPOSE_HEADERS,
    ...SECURITY_HEADERS,
  };
  if (origin !== "*") headers.vary = "Origin";
  return headers;
}

export function withCors(response, request, env) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(corsHeaders(request, env))) {
    if (!headers.has(name)) headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function optionsResponse(request, env) {
  return new Response(null, {
    status: 204,
    headers: corsHeaders(request, env),
  });
}
