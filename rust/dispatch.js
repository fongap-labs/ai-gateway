// Pure candidate ordering helpers shared by the Worker glue and Node tests.
// The route planner already sorts candidates by tier, priority and node id. The Worker still
// spreads concurrent requests across equivalent candidates by preferring the least busy node.

export function candidatesForPlan(plan) {
  const primary = {
    node_id: plan.node_id,
    tier: plan.tier || 1,
    priority: plan.priority || 0,
    upstream_url: plan.upstream_url,
    method: plan.method,
    headers: plan.headers,
    body: plan.body,
    conversion: plan.conversion || null,
  };
  const alternates = (plan.alternates || []).map((candidate) => ({
    node_id: candidate.node_id,
    tier: candidate.tier || 1,
    priority: candidate.priority || 0,
    upstream_url: candidate.upstream_url,
    method: plan.method,
    headers: candidate.headers,
    body: candidate.body ?? plan.body,
    conversion: candidate.conversion || null,
  }));
  return [primary, ...alternates];
}

export function orderCandidates(candidates, inFlightFor = () => 0) {
  const remaining = candidates.slice();
  const ordered = [];
  while (remaining.length > 0) {
    const head = remaining[0];
    const group = remaining.filter(
      (candidate) => candidate.tier === head.tier && candidate.priority === head.priority,
    );
    group.sort(
      (a, b) => inFlightFor(a.node_id) - inFlightFor(b.node_id) || a.node_id.localeCompare(b.node_id),
    );
    const chosen = group[0];
    ordered.push(chosen);
    remaining.splice(remaining.indexOf(chosen), 1);
  }
  return ordered;
}
