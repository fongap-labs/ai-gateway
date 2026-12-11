const MAX_REQUEST_ID_LENGTH = 128;

export function requestIdFromHeaders(headers) {
  const supplied = headers["x-gateway-request-id"];
  if (typeof supplied === "string" && supplied.length > 0 && supplied.length <= MAX_REQUEST_ID_LENGTH) {
    return supplied;
  }
  return `chatcmpl-${crypto.randomUUID()}`;
}
