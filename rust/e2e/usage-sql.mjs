// Validate the Rust candidate usage SQL against the real D1 migration column set.
// Run from the repository root: npm run check:rust-usage-sql
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rustDir = dirname(dirname(fileURLToPath(import.meta.url)));
const repo = dirname(rustDir);
const database = new DatabaseSync(":memory:");
for (const file of [
  "0001_token_usage_hourly.sql",
  "0002_token_usage_model_hourly.sql",
  "0003_token_usage_ttft_histogram.sql",
  "0004_token_usage_totals.sql",
  "0005_token_usage_daily.sql",
  "0006_token_usage_weekly.sql",
  "0008_token_usage_cache_tokens.sql",
  "0009_upstream_attempt_usage.sql",
  "0010_cache_observation.sql",
]) {
  database.exec(readFileSync(`${repo}/migrations/${file}`, "utf8"));
}

const { recordUsage, flushUsage, usageFromBody, missingUsage } = await import(
  pathToFileURL(`${rustDir}/usage.js`).href
);

const adapter = {
  prepare(sql) {
    const statement = database.prepare(sql);
    return {
      sql,
      args: [],
      bind(...args) {
        this.args = args;
        return this;
      },
      run() {
        return statement.run(...this.args);
      },
    };
  },
  async batch(statements) {
    for (const statement of statements) statement.run();
    return statements.map(() => ({ success: true, meta: { rows_written: 1 } }));
  },
};

const now = Date.UTC(2026, 0, 1, 0, 5);
const usage = usageFromBody({
  usage: {
    prompt_tokens: 100,
    completion_tokens: 20,
    total_tokens: 120,
    cache_creation_input_tokens: 10,
    prompt_tokens_details: { cached_tokens: 40 },
  },
});
recordUsage({ TOKEN_STATS_DB: adapter }, null, {
  model: "M-1",
  usage,
  now,
  isSuccess: true,
  ttftMs: 250,
  flush: false,
});
recordUsage({ TOKEN_STATS_DB: adapter }, null, {
  model: "m-1",
  usage,
  now,
  isSuccess: true,
  ttftMs: 7500,
  flush: false,
});
recordUsage({ TOKEN_STATS_DB: adapter }, null, {
  model: "m-1",
  usage: missingUsage(),
  now,
  isSuccess: false,
  flush: false,
});
await flushUsage(adapter);

const model = database.prepare("SELECT * FROM token_usage_model_hourly").get();
const hourly = database.prepare("SELECT * FROM token_usage_hourly").get();
const totals = database.prepare("SELECT * FROM token_usage_totals").get();
const checks = [
  [model.input_tokens, 200, "model input"],
  [model.output_tokens, 40, "model output"],
  [model.cache_creation_input_tokens, 20, "model cache creation"],
  [model.cache_read_input_tokens, 80, "model cache read"],
  [model.total_tokens, 240, "model total"],
  [model.requests, 2, "model requests"],
  [model.successful_ttft_count, 2, "ttft count"],
  [model.ttft_b1, 1, "ttft b1"],
  [model.ttft_b5, 1, "ttft b5"],
  [model.upstream_input_tokens, 200, "model upstream input"],
  [model.upstream_effective_input_tokens, 220, "model upstream effective"],
  [model.upstream_cache_observed_read_tokens, 80, "model observed read"],
  [model.upstream_cache_observed_input_tokens, 220, "model observed input"],
  [model.upstream_cache_read_reports, 2, "model cache reports"],
  [hourly.input_tokens, 200, "hourly input"],
  [hourly.upstream_attempts, 3, "hourly upstream attempts"],
  [hourly.upstream_usage_missing, 1, "hourly upstream missing"],
  [totals.requests, 2, "totals requests"],
  [totals.upstream_attempts, 3, "totals upstream attempts"],
];
let failed = false;
for (const [actual, expected, label] of checks) {
  if (actual !== expected) {
    console.error(`usage SQL check failed: ${label} is ${actual}, expected ${expected}`);
    failed = true;
  }
}
if (failed) process.exit(1);
console.log("Rust usage SQL check passed against migrations 0001-0010.");
