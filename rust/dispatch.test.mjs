import assert from "node:assert/strict";
import { test } from "node:test";
import { candidatesForPlan, orderCandidates } from "./dispatch.js";

function plan(overrides = {}) {
  return {
    node_id: "n1",
    tier: 1,
    priority: 0,
    upstream_url: "https://n1.example/v1/chat/completions",
    method: "POST",
    headers: { authorization: "Bearer k1" },
    body: "{\"model\":\"m\"}",
    conversion: null,
    alternates: [],
    ...overrides,
  };
}

test("candidatesForPlan uses the shared body unless an alternate overrides it", () => {
  const base = plan({
    alternates: [
      {
        node_id: "n2",
        tier: 1,
        priority: 0,
        upstream_url: "https://n2.example/v1/chat/completions",
        headers: { authorization: "Bearer k2" },
        body: "{\"model\":\"physical-2\"}",
        conversion: "openai_to_anthropic",
      },
      {
        node_id: "n3",
        tier: 2,
        priority: 3,
        upstream_url: "https://n3.example/v1/chat/completions",
        headers: { authorization: "Bearer k3" },
      },
    ],
  });
  const candidates = candidatesForPlan(base);
  assert.equal(candidates.length, 3);
  assert.equal(candidates[0].body, base.body);
  assert.equal(candidates[0].conversion, null);
  assert.equal(candidates[1].body, "{\"model\":\"physical-2\"}");
  assert.equal(candidates[1].conversion, "openai_to_anthropic");
  assert.equal(candidates[2].body, base.body);
  assert.equal(candidates[2].tier, 2);
  assert.equal(candidates[2].priority, 3);
});

test("orderCandidates keeps tier and priority groups ahead of cheaper nodes", () => {
  const candidates = [
    { node_id: "t1-a", tier: 1, priority: 0 },
    { node_id: "t1-b", tier: 1, priority: 0 },
    { node_id: "t1-low", tier: 1, priority: 5 },
    { node_id: "t2-a", tier: 2, priority: 0 },
  ];
  assert.deepEqual(
    orderCandidates(candidates).map((candidate) => candidate.node_id),
    ["t1-a", "t1-b", "t1-low", "t2-a"],
  );
});

test("orderCandidates spends equivalent nodes before moving to the next tier", () => {
  const candidates = [
    { node_id: "t1-a", tier: 1, priority: 0 },
    { node_id: "t1-b", tier: 1, priority: 0 },
    { node_id: "t2-a", tier: 2, priority: 0 },
  ];
  const inFlight = new Map([["t1-b", 3]]);
  const ordered = orderCandidates(candidates, (nodeId) => inFlight.get(nodeId) || 0);
  assert.deepEqual(
    ordered.map((candidate) => candidate.node_id),
    ["t1-a", "t1-b", "t2-a"],
  );
});

test("orderCandidates rotates the busiest candidate last inside its group", () => {
  const candidates = [
    { node_id: "t1-a", tier: 1, priority: 0 },
    { node_id: "t1-b", tier: 1, priority: 0 },
  ];
  const inFlight = new Map([
    ["t1-a", 4],
    ["t1-b", 1],
  ]);
  const ordered = orderCandidates(candidates, (nodeId) => inFlight.get(nodeId) || 0);
  assert.deepEqual(
    ordered.map((candidate) => candidate.node_id),
    ["t1-b", "t1-a"],
  );
});
