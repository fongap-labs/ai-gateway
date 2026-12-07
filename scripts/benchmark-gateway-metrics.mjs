function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function readReportedUsage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const usage = {
    promptTokens: tokenCount(value.prompt_tokens),
    completionTokens: tokenCount(value.completion_tokens),
    totalTokens: tokenCount(value.total_tokens),
  };
  return Object.values(usage).some((count) => count !== null) ? usage : null;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function sumKnown(results, field) {
  let count = 0;
  let total = 0;
  for (const result of results) {
    const value = result.usage?.[field];
    if (value === null || value === undefined) continue;
    count++;
    total += value;
  }
  return count > 0 ? total : null;
}

export function summarizeSuccessfulUsage(results, elapsedSeconds) {
  const successful = results.filter((result) => result.outcome === 'success');
  const reported = successful.filter((result) => result.usage !== null && result.usage !== undefined);
  const totalReported = successful.filter((result) => result.usage?.totalTokens !== null && result.usage?.totalTokens !== undefined);
  const paired = successful.filter(
    (result) =>
      Number.isSafeInteger(result.dispatches) &&
      result.dispatches >= 0 &&
      Number.isSafeInteger(result.usage?.totalTokens) &&
      result.usage.totalTokens >= 0,
  );
  const promptTokens = sumKnown(successful, 'promptTokens');
  const completionTokens = sumKnown(successful, 'completionTokens');
  const totalTokens = sumKnown(successful, 'totalTokens');
  const pairedTokens = sumKnown(paired, 'totalTokens');
  const pairedDispatches = paired.reduce((total, result) => total + result.dispatches, 0);
  const reportedDispatches = results.filter((result) => Number.isSafeInteger(result.dispatches) && result.dispatches >= 0);
  const totalReportedDispatches = reportedDispatches.reduce((total, result) => total + result.dispatches, 0);
  const validDuration = Number.isFinite(elapsedSeconds) && elapsedSeconds > 0;

  const hasCompleteTotalUsage = successful.length > 0 && totalReported.length === successful.length;
  const hasCompleteDispatchCoverage = results.length > 0 && reportedDispatches.length === results.length;
  const reportedTokensPerSecond = totalTokens !== null && validDuration ? round2(totalTokens / elapsedSeconds) : null;

  return {
    responses_reported: reported.length,
    total_token_responses: totalReported.length,
    total_token_coverage: successful.length > 0 ? round2(totalReported.length / successful.length) : null,
    reported_prompt_tokens: promptTokens,
    reported_completion_tokens: completionTokens,
    reported_total_tokens: totalTokens,
    successful_tokens_per_second: hasCompleteTotalUsage ? reportedTokensPerSecond : null,
    reported_successful_tokens_per_second: reportedTokensPerSecond,
    successful_tokens_per_physical_dispatch:
      hasCompleteTotalUsage && hasCompleteDispatchCoverage && totalReportedDispatches > 0 ? round2(totalTokens / totalReportedDispatches) : null,
    dispatch_coverage: results.length > 0 ? round2(reportedDispatches.length / results.length) : null,
    paired_dispatch_responses: paired.length,
    paired_successful_tokens_per_dispatch: pairedDispatches > 0 && pairedTokens !== null ? round2(pairedTokens / pairedDispatches) : null,
  };
}

function percentile(samples, fraction) {
  const sorted = samples.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? Math.round(sorted[Math.ceil(sorted.length * fraction) - 1] * 100) / 100 : null;
}

function distribution(samples) {
  return {
    count: samples.filter(Number.isFinite).length,
    p50: percentile(samples, 0.5),
    p95: percentile(samples, 0.95),
    p99: percentile(samples, 0.99),
  };
}

export function summarizeBenchmarkSeries(rounds) {
  const results = rounds.flatMap((round) => round.results);
  const successes = results.filter((result) => result.outcome === 'success');
  const elapsedSeconds = rounds.reduce((total, round) => total + round.elapsedSeconds, 0);
  const statuses = {};
  const outcomes = {};
  for (const result of results) {
    statuses[result.status] = (statuses[result.status] ?? 0) + 1;
    outcomes[result.outcome] = (outcomes[result.outcome] ?? 0) + 1;
  }
  const reportedDispatches = results.filter((result) => result.dispatches !== null);
  const totalDispatches = results.reduce((total, result) => total + (result.dispatches ?? 0), 0);
  const successfulDispatches = successes.filter((result) => result.dispatches !== null);
  const successfulDispatchTotal = successfulDispatches.reduce((total, result) => total + (result.dispatches ?? 0), 0);
  const statusRate = (status) => (results.length ? (statuses[status] ?? 0) / results.length : null);
  const validDuration = Number.isFinite(elapsedSeconds) && elapsedSeconds > 0;

  return {
    rounds_completed: rounds.length,
    requests_attempted: results.length,
    requests_succeeded: successes.length,
    elapsed_seconds: elapsedSeconds,
    attempted_rps: validDuration ? results.length / elapsedSeconds : null,
    successful_rps: validDuration ? successes.length / elapsedSeconds : null,
    error_rate: results.length ? (results.length - successes.length) / results.length : null,
    http_status_rates: { 429: statusRate(429), 503: statusRate(503), 504: statusRate(504) },
    statuses,
    outcomes,
    peak_in_flight: Math.max(0, ...rounds.map((round) => round.peakInFlight)),
    latency_ms: distribution(results.map((result) => result.elapsedMs)),
    success_latency_ms: distribution(successes.map((result) => result.elapsedMs)),
    success_headers_ms: distribution(successes.map((result) => result.headersMs)),
    success_ttft_ms: distribution(successes.flatMap((result) => (result.ttftMs === null ? [] : [result.ttftMs]))),
    dispatches: {
      reported: reportedDispatches.length,
      total: totalDispatches,
      coverage: results.length ? reportedDispatches.length / results.length : null,
      per_successful_request:
        successes.length > 0 && successfulDispatches.length === successes.length ? successfulDispatchTotal / successes.length : null,
    },
    usage: summarizeSuccessfulUsage(results, elapsedSeconds),
    client_cpu_ms: rounds.reduce((total, round) => total + round.clientCpuMs, 0),
  };
}
