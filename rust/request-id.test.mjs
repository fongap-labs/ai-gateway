import assert from "node:assert/strict";
import test from "node:test";

import { requestIdFromHeaders } from "./request-id.js";

test("reuses a bounded client request id", () => {
  assert.equal(requestIdFromHeaders({ "x-gateway-request-id": "req-1" }), "req-1");
});

test("generates a unique id when the header is absent", () => {
  const first = requestIdFromHeaders({});
  const second = requestIdFromHeaders({});
  assert.match(first, /^chatcmpl-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.notEqual(first, second);
});

test("rejects an oversized client request id", () => {
  const generated = requestIdFromHeaders({ "x-gateway-request-id": "x".repeat(129) });
  assert.match(generated, /^chatcmpl-/);
});

test("rejects a non-string client request id", () => {
  const generated = requestIdFromHeaders({ "x-gateway-request-id": 42 });
  assert.match(generated, /^chatcmpl-/);
});
