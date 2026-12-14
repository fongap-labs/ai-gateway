// Repeatable Rust candidate failover check against a local workerd instance.
// Run from the repository root: npm run check:rust-e2e
import { spawn } from "node:child_process";
import http from "node:http";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { flushUsage, missingUsage, recordUsage, resetUsageState, usageFromBody, usageFromSse } from "../usage.js";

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
    if (req.url.startsWith("/n0/")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('event: message_start\ndata: {"type":"message_start"}\n\n');
      return;
    }
    if (req.url.startsWith("/n1/")) {
      res.writeHead(503, { "content-type": "application/json", "retry-after": "1" });
      res.end(JSON.stringify({ error: "n1 unavailable" }));
      return;
    }
    if (req.url.startsWith("/n3/")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
      res.end("data: [DONE]\n\n");
      return;
    }
    if (req.url.startsWith("/n4/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cmpl-cross",
          choices: [
            {
              message: { role: "assistant", content: "cross-ok" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 3, completion_tokens: 2 },
        }),
      );
      return;
    }
    if (req.url.startsWith("/n5/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cmpl-resp",
          choices: [
            {
              message: { role: "assistant", content: "resp-ok" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 4, completion_tokens: 3 },
        }),
      );
      return;
    }
    if (req.url.startsWith("/n6/")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"stream-cross-ok"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\n');
      res.end("data: [DONE]\n\n");
      return;
    }
    if (req.url.startsWith("/n7/")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"stream-resp-ok"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\n');
      res.end("data: [DONE]\n\n");
      return;
    }
    if (req.url.startsWith("/anthropic/")) {
      res.writeHead(200, { "content-type": "application/json" });
      const responseText = "calling";
      res.end(
        JSON.stringify({
          id: "msg-tool",
          type: "message",
          role: "assistant",
          model: "claude-tool",
          content: [
            { type: "text", text: responseText },
            { type: "tool_use", id: "toolu_1", name: "lookup", input: { q: "x" } },
          ],
          stop_reason: "tool_use",
          usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 3 },
        }),
      );
      return;
    }
    if (req.url.startsWith("/n8/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cmpl-cache",
          choices: [
            {
              message: { role: "assistant", content: "cache-answer" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
        }),
      );
      return;
    }
    if (req.url.startsWith("/n9/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          created: 1,
          data: [{ url: "https://example.com/image.png", revised_prompt: "image-ok" }],
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "from-n2", choices: [{ message: { content: "ok" } }] }));
  });
});

await new Promise((resolve) => mock.listen(mockPort, "127.0.0.1", resolve));

const nodes = [
  {
    id: "n0",
    provider: "openai",
    base_url: `http://127.0.0.1:${mockPort}/n0/v1`,
    models: { m: "m" },
    priority: 0,
  },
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
  {
    id: "n3",
    provider: "openai",
    base_url: `http://127.0.0.1:${mockPort}/n3/v1`,
    models: { sse: "sse" },
    priority: 0,
  },
  {
    id: "n4",
    provider: "openai",
    base_url: `http://127.0.0.1:${mockPort}/n4/v1`,
    models: { cross: "cross" },
    priority: 0,
  },
  {
    id: "n5",
    provider: "generic",
    base_url: `http://127.0.0.1:${mockPort}/n5/v1`,
    models: { resp: "resp" },
    priority: 0,
  },
  {
    id: "n6",
    provider: "openai",
    base_url: `http://127.0.0.1:${mockPort}/n6/v1`,
    models: { "stream-cross": "stream-cross", "cache-stream": "stream-cross" },
    priority: 0,
  },
  {
    id: "n7",
    provider: "generic",
    base_url: `http://127.0.0.1:${mockPort}/n7/v1`,
    models: { "stream-resp": "stream-resp" },
    priority: 0,
  },
  {
    id: "n8",
    provider: "generic",
    base_url: `http://127.0.0.1:${mockPort}/n8/v1`,
    models: { "cache-model": "cache-model" },
    priority: 0,
  },
  {
    id: "n9",
    provider: "openai-image",
    base_url: `http://127.0.0.1:${mockPort}/n9/v1`,
    models: { "image-model": "image-model" },
    priority: 0,
  },
  {
    id: "a-anthropic",
    provider: "anthropic",
    base_url: `http://127.0.0.1:${mockPort}/anthropic/v1`,
    models: { m: "m", "tool-model": "claude-tool" },
    priority: 0,
  },
];
const credentials = {
  n0: "k0",
  n1: "k1",
  n2: "k2",
  n3: "k3",
  n4: "k4",
  n5: "k5",
  n6: "k6",
  n7: "k7",
  n8: "k8",
  n9: "k9",
  "a-anthropic": "ka",
};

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
  "--var",
  "AIG_BUILD_SHA:e2e-build",
  "--var",
  "AIG_DIAGNOSTICS_GROUPS:*",
  "--var",
  "AIG_CORS_ORIGIN:https://client.example",
  "--var",
  `AIG_EDGE_CACHE_HMAC_KEY:${crypto.randomUUID()}${crypto.randomUUID()}`,
  "--var",
  "AIG_EDGE_CACHE_TTL_SEC:60",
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
  const readiness = await fetch(`${base}/health/ready`);
  const readinessBody = await readiness.json();
  if (readiness.status !== 200) failures.push(`readiness status ${readiness.status}`);
  if (readinessBody.status !== "ready") failures.push(`readiness status body ${readinessBody.status}`);
  if (readinessBody.build !== "e2e-build") failures.push(`readiness build ${readinessBody.build}`);
  if (readinessBody.nodes_usable !== 11) failures.push(`readiness usable ${readinessBody.nodes_usable}`);

  const models = await fetch(`${base}/v1/models`);
  const modelsBody = await models.json();
  const modelIds = (modelsBody.data || []).map((entry) => entry.id);
  if (models.status !== 200) failures.push(`models status ${models.status}`);
  if (!modelIds.includes("m")) failures.push(`models list ${JSON.stringify(modelIds)}`);

  const preflight = await fetch(`${base}/v1/chat/completions`, {
    method: "OPTIONS",
    headers: {
      origin: "https://client.example",
      "access-control-request-headers": "authorization,content-type",
    },
  });
  if (preflight.status !== 204) failures.push(`preflight status ${preflight.status}`);
  if (preflight.headers.get("access-control-allow-origin") !== "https://client.example") {
    failures.push(`preflight origin ${preflight.headers.get("access-control-allow-origin")}`);
  }
  if (!(preflight.headers.get("access-control-allow-headers") || "").includes("authorization")) {
    failures.push(`preflight headers ${preflight.headers.get("access-control-allow-headers")}`);
  }

  const metricsBefore = await fetch(`${base}/metrics`);
  const metricsBeforeBody = await metricsBefore.text();
  if (metricsBefore.status !== 200) failures.push(`metrics status ${metricsBefore.status}`);
  if (!metricsBeforeBody.includes("gateway_client_requests_total 0")) {
    failures.push(`initial metrics ${metricsBeforeBody.slice(0, 200)}`);
  }

  const requestBody = JSON.stringify({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
  });
  const tokenCount = await fetch(`${base}/v1/messages/count_tokens`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "m",
      messages: [{ role: "user", content: "hello" }],
    }),
  });
  const tokenCountBody = await tokenCount.json();
  if (tokenCount.status !== 200) failures.push(`count_tokens status ${tokenCount.status}`);
  if (!Number.isInteger(tokenCountBody.input_tokens) || tokenCountBody.input_tokens < 1) {
    failures.push(`count_tokens body ${JSON.stringify(tokenCountBody)}`);
  }

  const first = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: requestBody,
  });
  const firstBody = await first.text();
  if (first.status !== 200) failures.push(`first status ${first.status}`);
  if (!firstBody.includes("from-n2")) failures.push(`first body ${firstBody}`);
  if (calls.length < 3) failures.push(`expected three attempts, got ${calls.length}`);
  if (calls[0]?.url !== "/n0/v1/chat/completions") failures.push(`first call ${calls[0]?.url}`);
  if (calls[0]?.auth !== "Bearer k0") failures.push(`first auth ${calls[0]?.auth}`);
  if (calls[1]?.url !== "/n1/v1/chat/completions") failures.push(`second call ${calls[1]?.url}`);
  if (calls[1]?.auth !== "Bearer k1") failures.push(`second auth ${calls[1]?.auth}`);
  if (calls[2]?.url !== "/n2/v1/chat/completions") failures.push(`third call ${calls[2]?.url}`);
  if (calls[2]?.auth !== "Bearer k2") failures.push(`third auth ${calls[2]?.auth}`);
  if (first.headers.get("access-control-allow-origin") !== "https://client.example") {
    failures.push(`chat cors origin ${first.headers.get("access-control-allow-origin")}`);
  }
  if (first.headers.get("x-content-type-options") !== "nosniff") {
    failures.push(`chat security header ${first.headers.get("x-content-type-options")}`);
  }

  const sse = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "sse", messages: [], stream: true }),
  });
  const sseBody = await sse.text();
  if (sse.status !== 200) failures.push(`sse status ${sse.status}`);
  if (!(sse.headers.get("content-type") || "").includes("text/event-stream")) {
    failures.push(`sse content-type ${sse.headers.get("content-type")}`);
  }
  if (!sseBody.includes("hello") || !sseBody.includes("[DONE]")) {
    failures.push(`sse body ${sseBody}`);
  }

  const second = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: requestBody,
  });
  const secondBody = await second.text();
  if (second.status !== 200) failures.push(`second status ${second.status}`);
  if (!secondBody.includes("from-n2")) failures.push(`second body ${secondBody}`);
  if (calls[4]?.url !== "/n2/v1/chat/completions") {
    failures.push(`cooling node was reused: ${calls[4]?.url}`);
  }

  const cross = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "cross",
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  const crossBody = await cross.json();
  if (cross.status !== 200) failures.push(`cross status ${cross.status}`);
  if (crossBody.type !== "message") failures.push(`cross type ${crossBody.type}`);
  if (crossBody.content?.[0]?.text !== "cross-ok") {
    failures.push(`cross content ${JSON.stringify(crossBody)}`);
  }
  if (crossBody.stop_reason !== "end_turn") failures.push(`cross stop ${crossBody.stop_reason}`);
  if (crossBody.usage?.input_tokens !== 3) failures.push(`cross usage ${JSON.stringify(crossBody.usage)}`);
  if (calls[5]?.url !== "/n4/v1/chat/completions") failures.push(`cross call ${calls[5]?.url}`);

  const crossSse = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "stream-cross",
      max_tokens: 16,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  const crossSseBody = await crossSse.text();
  if (crossSse.status !== 200) failures.push(`cross sse status ${crossSse.status}`);
  if (!(crossSse.headers.get("content-type") || "").includes("text/event-stream")) {
    failures.push(`cross sse content-type ${crossSse.headers.get("content-type")}`);
  }
  if (!crossSseBody.includes("message_start") || !crossSseBody.includes("stream-cross-ok")) {
    failures.push(`cross sse body ${crossSseBody}`);
  }
  if (!crossSseBody.includes("message_stop") || crossSseBody.includes("[DONE]")) {
    failures.push(`cross sse terminal ${crossSseBody}`);
  }
  if (calls[6]?.url !== "/n6/v1/chat/completions") failures.push(`cross sse call ${calls[6]?.url}`);

  const responses = await fetch(`${base}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "resp", input: "hi", max_output_tokens: 16 }),
  });
  const responsesBody = await responses.json();
  if (responses.status !== 200) failures.push(`responses status ${responses.status}`);
  if (responsesBody.object !== "response") failures.push(`responses object ${responsesBody.object}`);
  if (responsesBody.output_text !== "resp-ok") {
    failures.push(`responses output ${JSON.stringify(responsesBody)}`);
  }
  if (responsesBody.usage?.total_tokens !== 7) {
    failures.push(`responses usage ${JSON.stringify(responsesBody.usage)}`);
  }
  if (calls[7]?.url !== "/n5/v1/chat/completions") failures.push(`responses call ${calls[7]?.url}`);

  const responsesStream = await fetch(`${base}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "stream-resp", input: "hi", stream: true }),
  });
  const responsesStreamBody = await responsesStream.text();
  if (responsesStream.status !== 200) failures.push(`responses stream ${responsesStream.status}`);
  if (!(responsesStream.headers.get("content-type") || "").includes("text/event-stream")) {
    failures.push(`responses stream content-type ${responsesStream.headers.get("content-type")}`);
  }
  if (!responsesStreamBody.includes("response.created") || !responsesStreamBody.includes("stream-resp-ok")) {
    failures.push(`responses stream body ${responsesStreamBody}`);
  }
  if (!responsesStreamBody.includes("response.completed") || responsesStreamBody.includes("[DONE]")) {
    failures.push(`responses stream terminal ${responsesStreamBody}`);
  }
  if (calls[8]?.url !== "/n7/v1/chat/completions") failures.push(`responses stream call ${calls[8]?.url}`);

  const cacheMarker = `cache-${Date.now()}`;
  const cacheRequest = {
    method: "POST",
    headers: { "content-type": "application/json", "x-gateway-cache": "true" },
    body: JSON.stringify({
      model: "cache-model",
      messages: [{ role: "user", content: cacheMarker }],
    }),
  };
  const cacheMiss = await fetch(`${base}/v1/chat/completions`, cacheRequest);
  const cacheMissBody = await cacheMiss.text();
  if (cacheMiss.status !== 200) failures.push(`cache miss status ${cacheMiss.status}`);
  if (cacheMiss.headers.get("x-gateway-cache-status") !== "MISS") {
    failures.push(`cache miss header ${cacheMiss.headers.get("x-gateway-cache-status")}`);
  }
  if (!cacheMissBody.includes("cache-answer")) failures.push(`cache miss body ${cacheMissBody}`);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const cacheHit = await fetch(`${base}/v1/chat/completions`, cacheRequest);
  const cacheHitBody = await cacheHit.text();
  if (cacheHit.status !== 200) failures.push(`cache hit status ${cacheHit.status}`);
  if (cacheHit.headers.get("x-gateway-cache-status") !== "HIT") {
    failures.push(`cache hit header ${cacheHit.headers.get("x-gateway-cache-status")}`);
  }
  if (!cacheHitBody.includes("cache-answer")) failures.push(`cache hit body ${cacheHitBody}`);
  const cacheCalls = calls.filter((call) => call.url.startsWith("/n8/"));
  if (cacheCalls.length !== 1) failures.push(`cache upstream calls ${cacheCalls.length}`);
  if (calls[9]?.url !== "/n8/v1/chat/completions") failures.push(`cache call ${calls[9]?.url}`);

  const toolPrompt = "inspect";
  const toolResponse = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "tool-model",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: toolPrompt },
            { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
          ],
        },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "lookup",
            parameters: { type: "object", properties: { q: { type: "string" } } },
          },
        },
      ],
      tool_choice: { type: "function", function: { name: "lookup" } },
    }),
  });
  const toolBody = await toolResponse.json();
  if (toolResponse.status !== 200) failures.push(`tool status ${toolResponse.status}`);
  if (toolBody.choices?.[0]?.message?.tool_calls?.[0]?.function?.name !== "lookup") {
    failures.push(`tool response ${JSON.stringify(toolBody)}`);
  }
  if (toolBody.choices?.[0]?.finish_reason !== "tool_calls") {
    failures.push(`tool finish ${toolBody.choices?.[0]?.finish_reason}`);
  }
  if (toolBody.usage?.prompt_tokens !== 8 || toolBody.usage?.total_tokens !== 10) {
    failures.push(`tool usage ${JSON.stringify(toolBody.usage)}`);
  }
  if (calls[10]?.url !== "/anthropic/v1/messages") failures.push(`tool call ${calls[10]?.url}`);
  const anthropicRequest = JSON.parse(calls[10]?.body || "{}");
  if (anthropicRequest.tools?.[0]?.name !== "lookup") {
    failures.push(`tool request definitions ${JSON.stringify(anthropicRequest.tools)}`);
  }
  if (anthropicRequest.tool_choice?.type !== "tool" || anthropicRequest.tool_choice?.name !== "lookup") {
    failures.push(`tool request choice ${JSON.stringify(anthropicRequest.tool_choice)}`);
  }
  if (anthropicRequest.messages?.[0]?.content?.[1]?.type !== "image") {
    failures.push(`tool request image ${JSON.stringify(anthropicRequest.messages?.[0]?.content)}`);
  }

  const cacheStreamRequest = {
    method: "POST",
    headers: { "content-type": "application/json", "x-gateway-cache": "true" },
    body: JSON.stringify({
      model: "cache-stream",
      stream: true,
      messages: [{ role: "user", content: `cache-stream-${Date.now()}` }],
    }),
  };
  const cacheStreamMiss = await fetch(`${base}/v1/chat/completions`, cacheStreamRequest);
  const cacheStreamMissBody = await cacheStreamMiss.text();
  if (cacheStreamMiss.status !== 200) failures.push(`cache stream miss ${cacheStreamMiss.status}`);
  if (cacheStreamMiss.headers.get("x-gateway-cache-status") !== "MISS") {
    failures.push(`cache stream miss header ${cacheStreamMiss.headers.get("x-gateway-cache-status")}`);
  }
  if (!cacheStreamMissBody.includes("stream-cross-ok") || !cacheStreamMissBody.includes("[DONE]")) {
    failures.push(`cache stream miss body ${cacheStreamMissBody}`);
  }
  await new Promise((resolve) => setTimeout(resolve, 700));
  const cacheStreamHit = await fetch(`${base}/v1/chat/completions`, cacheStreamRequest);
  const cacheStreamHitBody = await cacheStreamHit.text();
  if (cacheStreamHit.status !== 200) failures.push(`cache stream hit ${cacheStreamHit.status}`);
  if (cacheStreamHit.headers.get("x-gateway-cache-status") !== "HIT") {
    failures.push(`cache stream hit header ${cacheStreamHit.headers.get("x-gateway-cache-status")}`);
  }
  if (!cacheStreamHitBody.includes("stream-cross-ok") || !cacheStreamHitBody.includes("[DONE]")) {
    failures.push(`cache stream hit body ${cacheStreamHitBody}`);
  }
  const cacheStreamCalls = calls.filter((call) => call.url.startsWith("/n6/"));
  if (cacheStreamCalls.length !== 2) failures.push(`cache stream upstream calls ${cacheStreamCalls.length}`);

  const imageResponse = await fetch(`${base}/v1/images/generations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "image-model", prompt: "a lighthouse" }),
  });
  const imageBody = await imageResponse.json();
  if (imageResponse.status !== 200) failures.push(`image status ${imageResponse.status}`);
  if (imageBody.data?.[0]?.url !== "https://example.com/image.png") {
    failures.push(`image body ${JSON.stringify(imageBody)}`);
  }
  if (calls[12]?.url !== "/n9/v1/images/generations") failures.push(`image call ${calls[12]?.url}`);

  const chatError = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "missing", messages: [{ role: "user", content: "hi" }] }),
  });
  const chatErrorBody = await chatError.json();
  if (chatError.status !== 503) failures.push(`chat error status ${chatError.status}`);
  if (chatError.headers.get("x-gateway-error-code") !== "gateway_unavailable") {
    failures.push(`chat error code ${chatError.headers.get("x-gateway-error-code")}`);
  }
  if (chatErrorBody.error?.message !== "gateway_unavailable") {
    failures.push(`chat error body ${JSON.stringify(chatErrorBody)}`);
  }

  const anthropicError = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "missing",
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  const anthropicErrorBody = await anthropicError.json();
  if (anthropicError.status !== 503) failures.push(`anthropic error status ${anthropicError.status}`);
  if (anthropicErrorBody.type !== "error" || anthropicErrorBody.error?.type !== "api_error") {
    failures.push(`anthropic error body ${JSON.stringify(anthropicErrorBody)}`);
  }
  if (anthropicErrorBody.error?.message !== "gateway_unavailable") {
    failures.push(`anthropic error message ${JSON.stringify(anthropicErrorBody)}`);
  }

  const responsesError = await fetch(`${base}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "missing", input: "hi" }),
  });
  const responsesErrorBody = await responsesError.json();
  if (responsesError.status !== 503) failures.push(`responses error status ${responsesError.status}`);
  if (responsesErrorBody.error?.type !== "api_error" || responsesErrorBody.error?.param !== null) {
    failures.push(`responses error body ${JSON.stringify(responsesErrorBody)}`);
  }
  if (responsesErrorBody.error?.message !== "gateway_unavailable") {
    failures.push(`responses error message ${JSON.stringify(responsesErrorBody)}`);
  }

  const conversionError = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "tool-model",
      messages: [
        {
          role: "assistant",
          tool_calls: [
            {
              id: "call_bad",
              type: "function",
              function: { name: "lookup", arguments: "not-json" },
            },
          ],
        },
      ],
    }),
  });
  const conversionErrorBody = await conversionError.json();
  if (conversionError.status !== 503) failures.push(`conversion error status ${conversionError.status}`);
  if (conversionError.headers.get("x-gateway-error-code") !== "conversion_failed") {
    failures.push(`conversion error code ${conversionError.headers.get("x-gateway-error-code")}`);
  }
  if (conversionErrorBody.error?.message !== "conversion_failed") {
    failures.push(`conversion error body ${JSON.stringify(conversionErrorBody)}`);
  }

  const nativeAnthropic = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "m",
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  const nativeAnthropicBody = await nativeAnthropic.json();
  if (nativeAnthropic.status !== 200) failures.push(`native anthropic status ${nativeAnthropic.status}`);
  if (nativeAnthropicBody.type !== "message") {
    failures.push(`native anthropic type ${JSON.stringify(nativeAnthropicBody)}`);
  }
  if (nativeAnthropicBody.content?.[0]?.text !== "calling") {
    failures.push(`native anthropic content ${JSON.stringify(nativeAnthropicBody)}`);
  }
  if (nativeAnthropicBody.stop_reason !== "tool_use") {
    failures.push(`native anthropic stop ${nativeAnthropicBody.stop_reason}`);
  }
  if (calls[13]?.url !== "/anthropic/v1/messages") failures.push(`native anthropic call ${calls[13]?.url}`);

  const prepared = [];
  const fakeDb = {
    prepare(sql) {
      const statement = {
        sql,
        args: [],
        bind(...args) {
          this.args = args;
          return this;
        },
      };
      prepared.push(statement);
      return statement;
    },
    async batch(statements) {
      return statements.map(() => ({ success: true, meta: { rows_written: 1 } }));
    },
  };
  resetUsageState();
  const usageNow = Date.UTC(2026, 0, 1, 0, 5);
  const cacheUsage = usageFromBody({
    usage: {
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      cache_creation_input_tokens: 10,
      prompt_tokens_details: { cached_tokens: 40 },
    },
  });
  if (
    cacheUsage.input !== 100 ||
    cacheUsage.output !== 20 ||
    cacheUsage.cacheCreation !== 10 ||
    cacheUsage.cacheRead !== 40 ||
    cacheUsage.effectiveInput !== 110 ||
    cacheUsage.observedCacheRead !== 40 ||
    cacheUsage.observedCacheInput !== 110 ||
    cacheUsage.cacheReadReports !== 1 ||
    cacheUsage.total !== 120
  ) {
    failures.push(`usage cache normalization ${JSON.stringify(cacheUsage)}`);
  }
  let firstOutputCount = 0;
  const chatSseUsage = await usageFromSse(
    new Response(
      [
        'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":4,"total_tokens":11,"prompt_tokens_details":{"cached_tokens":2}}}\n\n',
        "data: [DONE]\n\n",
      ].join(""),
      { headers: { "content-type": "text/event-stream" } },
    ),
    {
      protocol: "openai",
      surface: "chat_completions",
      onFirstOutput: () => {
        firstOutputCount += 1;
      },
    },
  );
  if (
    chatSseUsage.input !== 7 ||
    chatSseUsage.output !== 4 ||
    chatSseUsage.cacheRead !== 2 ||
    chatSseUsage.effectiveInput !== 7 ||
    chatSseUsage.total !== 11 ||
    firstOutputCount !== 1
  ) {
    failures.push(`chat sse usage ${JSON.stringify(chatSseUsage)} first=${firstOutputCount}`);
  }
  firstOutputCount = 0;
  const anthropicSseUsage = await usageFromSse(
    new Response(
      [
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5,"cache_read_input_tokens":2}}}\n\n',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
        'data: {"type":"message_stop"}\n\n',
      ].join(""),
      { headers: { "content-type": "text/event-stream" } },
    ),
    {
      protocol: "anthropic",
      surface: "messages",
      onFirstOutput: () => {
        firstOutputCount += 1;
      },
    },
  );
  if (
    anthropicSseUsage.input !== 5 ||
    anthropicSseUsage.output !== 3 ||
    anthropicSseUsage.cacheRead !== 2 ||
    anthropicSseUsage.effectiveInput !== 7 ||
    anthropicSseUsage.total !== 10 ||
    firstOutputCount !== 1
  ) {
    failures.push(`anthropic sse usage ${JSON.stringify(anthropicSseUsage)} first=${firstOutputCount}`);
  }
  recordUsage(
    { TOKEN_STATS_DB: fakeDb },
    null,
    {
      model: "M-1",
      usage: cacheUsage,
      now: usageNow,
      isSuccess: true,
      ttftMs: 250,
      flush: false,
    },
  );
  recordUsage(
    { TOKEN_STATS_DB: fakeDb },
    null,
    { model: "m-1", usage: missingUsage(), now: usageNow, isSuccess: false, flush: false },
  );
  await flushUsage(fakeDb);
  if (prepared.length !== 6) failures.push(`usage statements ${prepared.length}`);
  const deliveredModel = prepared.find(
    (statement) =>
      statement.sql.includes("token_usage_model_hourly") &&
      statement.sql.includes("successful_ttft_count"),
  );
  const upstreamModel = prepared.find(
    (statement) =>
      statement.sql.includes("token_usage_model_hourly") &&
      !statement.sql.includes("successful_ttft_count"),
  );
  const deliveredGlobal = prepared.find((statement) =>
    /INSERT INTO token_usage_hourly \(\s*hour,\s*input_tokens/s.test(statement.sql),
  );
  const upstreamGlobal = prepared.find((statement) =>
    /INSERT INTO token_usage_hourly \(\s*hour,\s*upstream_input_tokens/s.test(statement.sql),
  );
  const deliveredTotals = prepared.find((statement) =>
    /INSERT INTO token_usage_totals \(\s*scope,\s*input_tokens/s.test(statement.sql),
  );
  const upstreamTotals = prepared.find((statement) =>
    /INSERT INTO token_usage_totals \(\s*scope,\s*upstream_input_tokens/s.test(statement.sql),
  );
  if (!deliveredModel) failures.push("usage model sql missing");
  if (!upstreamModel) failures.push("usage upstream model sql missing");
  if (!deliveredGlobal) failures.push("usage global sql missing");
  if (!upstreamGlobal) failures.push("usage upstream global sql missing");
  if (!deliveredTotals) failures.push("usage totals sql missing");
  if (!upstreamTotals) failures.push("usage upstream totals sql missing");
  const modelArgs = deliveredModel?.args || [];
  if (
    modelArgs[1] !== "m-1" ||
    modelArgs[2] !== 100 ||
    modelArgs[5] !== 40 ||
    modelArgs[10] !== 1 ||
    modelArgs[11] !== 0 ||
    modelArgs[12] !== 1 ||
    modelArgs[26] !== 110 ||
    modelArgs[27] !== 40 ||
    modelArgs[28] !== 110 ||
    modelArgs[29] !== 1
  ) {
    failures.push(`usage model args ${JSON.stringify(modelArgs)}`);
  }
  const globalArgs = deliveredGlobal?.args || [];
  if (
    globalArgs[1] !== 100 ||
    globalArgs[2] !== 20 ||
    globalArgs[5] !== 120 ||
    globalArgs[9] !== 100 ||
    globalArgs[17] !== 110 ||
    globalArgs[18] !== 40 ||
    globalArgs[19] !== 110 ||
    globalArgs[20] !== 1
  ) {
    failures.push(`usage delivered args ${JSON.stringify(globalArgs)}`);
  }
  if (upstreamModel?.args?.[9] !== 1) {
    failures.push(`usage upstream missing ${JSON.stringify(upstreamModel?.args)}`);
  }

  const metricsAfter = await fetch(`${base}/metrics`);
  const metricsAfterBody = await metricsAfter.text();
  if (!metricsAfterBody.includes("gateway_client_requests_total 19")) {
    failures.push(`final metrics ${metricsAfterBody.slice(0, 300)}`);
  }
  if (!metricsAfterBody.includes("gateway_client_successes_total 15")) {
    failures.push(`success metrics ${metricsAfterBody.slice(0, 300)}`);
  }
  if (!metricsAfterBody.includes("gateway_client_failures_total 4")) {
    failures.push(`failure metrics ${metricsAfterBody.slice(0, 300)}`);
  }
} finally {
  if (failures.length > 0) {
    console.error("Rust failover check failed:", failures);
    console.error(output.slice(-4000));
  } else {
    console.log("Rust failover check passed: candidate rotation, node cooling, usage storage and edge cache verified.");
  }
  await shutdown(failures.length > 0 ? 1 : 0);
}
