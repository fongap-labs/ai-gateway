// Validate the Rust parity matrix structure and status summary.
// Run from the repository root: npm run check:rust-parity
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const repo = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const matrix = JSON.parse(readFileSync(`${repo}/operations/rust-parity-matrix.json`, "utf8"));
const failures = [];
const statuses = new Set(["matched", "partial", "gap"]);
if (!Array.isArray(matrix.cases) || matrix.cases.length === 0) {
  failures.push("matrix cases are missing");
}
const counts = { matched: 0, partial: 0, gap: 0 };
const ids = new Set();
for (const entry of matrix.cases || []) {
  if (!entry.id || ids.has(entry.id)) failures.push(`invalid or duplicate case id ${entry.id}`);
  ids.add(entry.id);
  if (!statuses.has(entry.status)) failures.push(`invalid status for ${entry.id}: ${entry.status}`);
  else counts[entry.status] += 1;
  for (const field of ["contract", "typescript_evidence", "rust_evidence"]) {
    if (typeof entry[field] !== "string" || entry[field].trim().length === 0) {
      failures.push(`${entry.id} is missing ${field}`);
    }
  }
}
for (const key of Object.keys(counts)) {
  if (matrix.summary?.[key] !== counts[key]) {
    failures.push(`summary ${key} is ${matrix.summary?.[key]}, expected ${counts[key]}`);
  }
}
if (matrix.summary?.total !== (matrix.cases || []).length) {
  failures.push(`summary total is ${matrix.summary?.total}, expected ${(matrix.cases || []).length}`);
}
if (failures.length > 0) {
  console.error("Rust parity matrix check failed:", failures);
  process.exit(1);
}
console.log(
  `Rust parity matrix check passed: ${counts.matched} matched, ${counts.partial} partial, ${counts.gap} gap.`,
);
