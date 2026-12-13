// Repeatable Rust candidate failover check against a local workerd instance.
// Run from the repository root: npm run check:rust-e2e
import { spawn } from "node:child_process";
import http from "node:http";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const rustDir = dirname(dirname(fileURLToPath(import.meta.url)));
const repo = dirname(rustDir);
const mockPort = Number(process.env.AIG_E2E_MOCK_PORT || 8911);
const workerPort = Number(process.env.AIG_E2E_WORKER_PORT || 8912);
const calls = [];

const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => {
    calls.push({ url: req.url, auth: req.headers.authorization, body });
    if (req.url.startsWith("/n1/")) {
      res.writeHead(503, { "content-type": "application/json", "retry-after": "1" });
      res.end(JSON.stringify({ error: "n1 unavailable" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "from-n2", choices: [{ message: { content: "ok" } }] }));
  });
});

await new Promise((resolve) => mock.listen(mockPort, "127.0.0.1", resolve));

const nodes = [
  {
    id: "n1",
    provider: "openai",
    base_url: `http://127.0.0.1:${mockPort}/n1/v1`,
    models: { m: "m" },
    priority: 0,
  },
  {
    id: "n2",
    provider: "openai",
    base_url: `http://127.0.0.1:${mockPort}/n2/v1`,
    models: { m: "m" },
    priority: 0,
  },
];
const credentials = { n1: "k1", n2: "k2" };

const isWindows = process.platform === "win32";
const command = isWindows ? "cmd.exe" : "npx";
const args = [
  ...(isWindows ? ["/c", "npx.cmd"] : []),
  "--no-install",
  "wrangler",
  "dev",
  "--config",
  "wrangler.toml",
  "--port",
  String(workerPort),
  "--ip",
  "127.0.0.1",
  "--local-protocol",
  "http",
  // The bundled workerd may lag the production compatibility date. This override only affects
  // the local failover check; production packaging still uses wrangler.toml.
  "--compatibility-date",
  process.env.AIG_E2E_COMPATIBILITY_DATE || "2026-07-29",
  "--var",
  `AIG_TIER1_NODES_00:${JSON.stringify(nodes)}`,
  "--var",
  `AIG_TIER1_CREDENTIALS_00:${JSON.stringify(credentials)}`,
  "--var",
  "AIG_POLICIES_CONFIG:{}",
  "--var",
  "AIG_MODELS_CONFIG:{}",
];

const child = spawn(command, args, {
  cwd: rustDir,
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});
let output = "";
child.stdout.on("data", (data) => {
  output += data.toString();
});
child.stderr.on("data", (data) => {
  output += data.toString();
});

const base = `http://127.0.0.1:${workerPort}`;
const deadline = Date.now() + 180_000;
let ready = false;
while (Date.now() < deadline) {
  try {
    const response = await fetch(`${base}/health`);
    if (response.ok) {
      ready = true;
      break;
    }
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 500));
}

async function shutdown(code) {
  if (isWindows) {
    await new Promise((resolve) => {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      killer.on("exit", resolve);
    });
  } else {
    child.kill("SIGTERM");
  }
  await new Promise((resolve) => mock.close(resolve));
  process.exit(code);
}

if (!ready) {
  console.error(output.slice(-4000));
  await shutdown(1);
}

const failures = [];
try {
  const requestBody = JSON.stringify({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  });
  const first = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: requestBody,
  });
  const firstBody = await first.text();
  if (first.status !== 200) failures.push(`first status ${first.status}`);
  if (!firstBody.includes("from-n2")) failures.push(`first body ${firstBody}`);
  if (calls.length < 2) failures.push(`expected two attempts, got ${calls.length}`);
  if (calls[0]?.url !== "/n1/v1/chat/completions") failures.push(`first call ${calls[0]?.url}`);
  if (calls[0]?.auth !== "Bearer k1") failures.push(`first auth ${calls[0]?.auth}`);
  if (calls[1]?.url !== "/n2/v1/chat/completions") failures.push(`second call ${calls[1]?.url}`);
  if (calls[1]?.auth !== "Bearer k2") failures.push(`second auth ${calls[1]?.auth}`);

  const second = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: requestBody,
  });
  const secondBody = await second.text();
  if (second.status !== 200) failures.push(`second status ${second.status}`);
  if (!secondBody.includes("from-n2")) failures.push(`second body ${secondBody}`);
  if (calls[2]?.url !== "/n2/v1/chat/completions") {
    failures.push(`cooling node was reused: ${calls[2]?.url}`);
  }
} finally {
  if (failures.length > 0) {
    console.error("Rust failover check failed:", failures);
    console.error(output.slice(-4000));
  } else {
    console.log("Rust failover check passed: candidate rotation and node cooling verified.");
  }
  await shutdown(failures.length > 0 ? 1 : 0);
}
