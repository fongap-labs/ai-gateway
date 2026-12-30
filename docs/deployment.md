# 部署与运维

生产部署由 Action Worker 执行，本仓库只持有产品代码、部署清单、校验和 Cloudflare 部署入口。`.github/deploy.json` 当前 `automatic: false`：合并到 `main` 不会自动调用 Cloudflare，生产部署由运营者按精确 SHA 启动。本专项不执行生产部署。

## 发布路径

```text
Pull Request → PR Governance → validate-merge → squash 合并到 main
→ ci.yml 薄分发 → Action Worker Central CI → CI Evidence + Main Write Guard
→ 运营者启动 Deploy Source Script（source_sha = 精确 40 位 main SHA）
→ scripts/deploy.sh → 预检与 dry-run → Cloudflare Worker 部署 → /health/ready 校验 SHA
```

`.github/deploy.json` 是唯一产品部署清单；不得新增 `projects/*/deploy.json` 等产品清单。仓库只有 `production` 目标环境，使用 `ai-gateway-ops` Environment。

## 环境变量与密钥

生产 Variables：可选的 `AIG_IS_DEPLOY_ENABLED=false` 紧急开关、`CLOUDFLARE_ACCOUNT_ID`（中央映射为 `CLOUDFLARE_ACCOUNT_ID_SECONDARY`）、`AIG_PUBLIC_URL`、节点分片、亲和 KV ID、可选的 `AIG_USAGE_D1_ID`、`AIG_ANALYTICS_DATASET`、`AIG_ALLOW_DEGRADED=true` 与运行时变量。

生产 Secrets：`CLOUDFLARE_API_TOKEN`、三个内部中心认证密钥、`AIG_ACCESS_KEY_<GROUP>`、节点凭据分片。Gateway 绑定三个私有 Service，但**不持有**任何 `AIG_TIER{1,2}_CREDENTIALS_XX`；各中心只接收自身所需分片。部署以同名覆盖访问密钥，部署后再次核对实际 Secret 清单。

## 部署步骤

`scripts/deploy.sh` 接收 `DEPLOY_SOURCE_SHA`，依次执行：紧急开关检查 → SHA 校验 → `npm ci` → `npm run validate:deploy` 与 `npm run check:deploy` → 生成不含敏感值的 Wrangler 配置 → 依次发布 Inference、Perception、Generation 三个私有中心 → 同步凭据并核对 Secret 清单 → 发布组合 Gateway → 校验 `/health/ready` 的构建 SHA 与 Cloudflare 版本 UUID → 失败时按已记录版本 UUID 回滚 Worker。

`npm run build` 委托 `check:deploy`，通过 Wrangler dry-run 生成默认 Worker、三个私有中心和五个独立 app 的可部署产物；不访问生产环境。默认 Worker 的 `CompiledWasm` 规则打包 Rust WASM 核心，无需额外 Rust 服务。

## D1 迁移

D1 迁移在发布新 Worker **之前**应用；迁移失败阻止部署。Worker 回滚不会撤销已应用的迁移，因此新迁移必须与可回滚的旧 Worker 兼容。`npm run migrations:check` 强制：文件按 `NNN_slug.sql` 唯一连续命名、已执行 SQL 不可变（仅注释可改）、适用时 `IF NOT EXISTS`、破坏性操作需显式允许列表。SQL 文件是 schema 事实来源。

## 验证与回滚

部署前 `scripts/deployment-recovery.ts` 记录当前版本 UUID；回滚目标必须是承载 100% 流量的单一版本。发布注记为 `action-worker:deploy:<SHA>`。部署后校验线上 SHA 与实际 UUID；就绪检查失败时先确认版本仍属于本次发布，再回滚。

边界：Cloudflare 版本切换不是条件原子写入，读取与写入之间存在极短外部并发窗口；已观察到的生产漂移必须拒绝回滚。D1 迁移不随 Worker 回滚撤销。

`/health/ready` 只返回 `build`、`status`、`ready`、`degraded`。默认拒绝降级容量；被排除节点或就绪失败按受控流程回滚。

## 免费套餐预算

按 Workers Free 设计；以下容量估算是模型假设，不是生产测量。Cloudflare CPU、D1 读写行数、KV、缓存命中率、隔离区数量与可持续请求量尚未测量，由运营者部署后结合账户指标评估。

| 资源 | 免费额度 | 网关消耗 |
| --- | --- | --- |
| Workers 请求 | 100,000/天 | 每个客户端请求及诊断请求各一次 |
| CPU | 10 ms/请求 | 透传约 2–3 ms/MB，改写约 5 ms/MB；长上下文最先触限 |
| KV 读 | 100,000/天 | 会话亲和首次及每 5 秒最多一次刷新；共享冷却每 5 分钟最多一次 |
| KV 写 | 1,000/天 | 新会话、闲置后恢复、Key 迁移；共享冷却仅新增长冷却时 |
| D1 写行 | 100,000/天 | 聚合后按类别/小时/模型提交；预算目标 70,000 行留 30% 余量 |
| Analytics Engine | 100,000 点/天 | 每次上游调用一个数据点 |

没有近期写入故障时，每个隔离区、每个 D1 绑定的首个 usage 事件立即触发提交尝试；后续事件的源码默认刷新间隔为 `300 秒`，累计 `500` 个事件可提前触发。隔离区内 `setTimeout` 定时器只是尽力而为刷新，不属于请求的 `waitUntil()` 承诺，不能保证请求结束或隔离区回收前执行。写入失败后保留 60 秒退避；未提交数据仍可能随隔离区回收丢失。

| 假设工作负载 | 批次/日 | 每批类别与模型 | 基础 upsert 语句/日 |
| --- | ---: | --- | ---: |
| 5 个隔离区各活跃 8 小时 | 480 | 两类均出现，delivered 与抽样 upstream 各 3 个模型 | 4,800 |
| 20 个隔离区全天活跃，高模型基数 | 5,760 | 两类均出现，delivered 与抽样 upstream 各 5 个模型 | 80,640 |

这些只是按刷新节奏推算的 SQL 语句数，不是计费行数，也不等于成功推理次数。D1 总量统计所有已提交 usage；模型 Token 明细默认 1% 抽样且不外推。仪表盘聚合缓存 45 秒；用量汇总与热力图共享小时行读取。容量达到 50% 时核对趋势，70% 时降低 Token 明细采样，90% 时降为 0，100% 时查询失败但推理继续。阈值是人工建议，不是自动限流。

Cache API 按数据中心隔离，需显式 opt-in 与有效域名，单次填充上限 256 KiB；SSE 观察器的行与帧各有 64 KiB 上限，按 16 KiB 输入片段解码。

## 受控性能对照

`scripts/performance-benchmark.ts` 可按同一请求模板，顺序比较上游直连、优化前 Gateway 与候选 Gateway。可从 `projects/convergence/performance-benchmark.example.json` 和 `projects/convergence/performance-request.example.json` 复制配置及请求样例，并在项目目录内创建自己的配置。先为每个目标建立 JSON 配置，并在进程环境中提供配置引用的 API Key；配置中的 `semantic_model` 表示操作者确认的同一能力，`targets[].model` 分别填写目标端点实际接受的模型 ID。使用配置内 `request_file` 指向项目目录中的 JSON 请求对象。请求会原样转发（仅覆盖 `model` 和 `stream`），不会执行协议转换；请求字段必须符合三个目标共同配置的 `protocol` 和 `surface`，例如 Chat 与 Messages 使用 `messages`，Responses 使用 `input`。

配置至少包含 `schema_version`、`semantic_model`、`request_file`、`samples`、`warmups`、`max_request_bytes`、`timeout_ms`、`max_response_bytes`、`stream` 及三个 `targets`。每个目标包含 `role`（`direct`、`gateway_before`、`gateway_after`）、一致的 `protocol` 和 `surface`（OpenAI `chat_completions`/`responses` 或 Anthropic `messages`）、完整接口 `url`、目标侧 `model`、`api_key_env`；可选 `headers` 可携带非凭据协议头。Anthropic 目标需要在 `headers` 中提供 `anthropic-version`。目标 URL 必须使用 HTTPS；仅 loopback 开发地址可使用 HTTP。认证值只从环境变量读取，不写入结果。

运行时必须显式确认总请求数 `3 × (samples + warmups)`，并可选择将报告写入仓库内尚不存在的文件：

```text
node scripts/performance-benchmark.ts --config projects/convergence/performance.local.json --confirm-requests 66 --out projects/convergence/performance-result.json
```

该示例请求数适用于 `samples=20`、`warmups=2`。运行前确认请求内容、目标、费用及调用授权；工具不会自行运行线上或付费基准。报告不包含请求正文、API Key 或目标 URL，记录所有 HTTP 与网络失败，不筛除失败样本。请求按目标轮转顺序串行发送，不产生并发负载。

请求在任何目标调用前按 surface 检查必需字段：Chat 与 Messages 要求非空 `messages` 对象数组，Messages 还要求正整数 `max_tokens`；Responses 要求 `input` 为字符串或数组。报告同时列出计划请求数与实际 `fetch` 调用次数；请求体超限而在本地拦截的请求只计入计划数。`headers_ms`、`first_body_byte_ms` 和 `total_ms` 从调用 `fetch` 前开始计时，不包含本地请求构造时间；未调用 `fetch` 的样本其 `total_ms` 为空。

结果仅代表客户端观测墙钟时间。流式模式检查协议终止事件（Chat `[DONE]`、Responses `response.completed`、Anthropic `message_stop`），支持 LF、CRLF 和单独 CR 换行；缺失终止事件或明确失败会计为失败。它不检查输出质量、工具执行语义或 Agent 长任务。上述时间不代表 Worker CPU 时间、隔离后的 Gateway 处理时间或 TTFT；直连与 Gateway 是否映射到同一物理模型也必须由操作者确认。不要以该工具结果代替 Cloudflare 账户 CPU/内存遥测、真实 Agent 验收或受控并发测试。

## 跨 isolate 观测

设置 `AIG_ANALYTICS_DATASET` 后，每次真实上游调用写入一个数据点；未设置或写入失败不改变网关行为。字段：`index1` 为 node id；`blob1`–`blob9` 含 node、provider、tier、逻辑模型、结果、角色、Gateway route、实际 upstream protocol 与请求 surface；`double1`–`double4` 含 HTTP 状态、响应头耗时、首输出耗时与调用耗时。数据仅用于观测，不参与路由。

## 故障排查

| 现象 | 处理 |
| --- | --- |
| 部署预检拒绝 | 核对节点、凭据分片、Service Binding 与内部认证 Secret；检查是否残留旧三层或订阅配置 |
| `/health/ready` 的 `build` 不匹配 | 实际发布 SHA 与目标不一致，不继续验收 |
| 请求返回 `gateway_body_budget_exhausted` | 减小请求体或降低并发；检查 `AIG_REQUEST_BODY_MAX_BYTES` |
| 429 与冷却 | 按错误元数据与 `Retry-After` 退避；区分短期窗口与长期配额 |
| 流式首事件超时 | 检查 Provider 与模型能力；提交后中断不透明切换 |
| 仪表盘用量缺失 | 检查 D1 绑定、写入失败与抽样设置；缺失 Token 不估算 |
| Cloudflare 1102 | 资源错误，停止原样重试并保存进度 |

## 工具入口

| 用途 | 入口 |
| --- | --- |
| 本地开发与部署 | `npm run dev`、`npm run deploy` |
| Cloudflare 身份与日志 | `npm run cf:login`、`npm run cf:whoami`、`npm run tail` |
| 配置检查与比较 | `npm run config:check`、`config:show`、`config:diff` |
| Provider Discovery | `npm run discovery:check`、`discovery:summary`（只读建议，不修改运行时配置） |
| 构建与验证 | `npm run build`、`npm run validate:merge`、`npm run check:deploy` |
| 真实网关验收 | `node scripts/check-live-gateway-capabilities.ts`，需要已部署 URL 与对应分组密钥；`--responses-model` 和 `--anthropic-model` 分别验证 OpenAI Responses 与 Anthropic Messages；可用 `--run-delegated-vision` 验证文本模型到 Perception Center 的线上委派，图片生成必须显式 `--run-image`，可能产生费用 |

所有 Cloudflare CLI 调用统一通过 `scripts/cloudflare-wrangler.ts`，Wrangler 版本只在该文件锁定。`wrangler.jsonc` 是根目录唯一受控基线；构建与私有中心变体集中在 `config/wrangler/`，其入口按该目录解析。运营者覆盖放在被 git 忽略的 `wrangler.user.jsonc`。受支持入口以 `package.json` 为准，不新增 `setup-and-deploy.*`、`install.*`、`reconfigure.*` 等别名。

仓库保护要求 PR 通过 `validate-merge`；生产部署是合并后的独立执行环节。通用提交、测试与发布规范由 [Action Worker](https://github.com/fongap-labs/action-worker) 维护，本仓库不重复。
