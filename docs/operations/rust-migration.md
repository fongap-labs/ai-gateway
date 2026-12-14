# Rust/WASM 迁移状态与验收

更新日期：2026-12-14。原始重构基线为 `5fe97f605b029617cadef65b69237b83660d258b`，本记录对应的 main 起始 SHA 为 `b9867bb056b94f5b34e7bcf7ce369f62023e1cd5`。机器可读任务、依赖、资源预算和证据见 [rust-migration-tasks.json](../../operations/rust-migration-tasks.json)，历史基线与已合并批次见 [rust-migration-baseline.json](../../operations/rust-migration-baseline.json)，公共契约对照见 [rust-parity-matrix.json](../../operations/rust-parity-matrix.json)。

## 当前边界

- 生产请求路径仍由 TypeScript Worker 提供；`wrangler.jsonc`、生产构建配置和部署清单均未引用 `rust/` 候选实现。
- Rust 候选实现位于 `rust/`，使用 `wasm32-unknown-unknown` 与手写 C-ABI，不引入 wasm-bindgen。
- 直接推送 `main` 被仓库规则集拒绝（必须 PR、必须合并队列、`validate-merge` 必需、禁止 merge commit）。因此变更通过短生命周期分支和合并队列交付；不建立冻结分支、实验分支或长期 Rust 分支，回滚仍使用 Git Revert 或可重建的指定 SHA 产物。
- main 代码更新不等于生产发布。生产发布继续由 action-worker 的受控流程负责。

## 本轮已实施

| 能力 | 实现位置 | 验证 |
| --- | --- | --- |
| 同模型多候选规划 | `rust/src/lib.rs` | 路由测试覆盖 Tier/优先级顺序、每候选物理模型改写、共享请求体 |
| 原生候选优先 | `candidate_rank` | Rust 排序测试覆盖原生候选先于转换候选 |
| Anthropic 到 Chat 转换 | `anthropic_messages_to_openai_chat_request` | 转换、路由与非流式检查；SSE 转换见下一行 |
| Chat 到 Anthropic 工具/视觉 | `openai_to_anthropic_request`、`anthropic_to_openai_response` | 工具、工具选择、数据 URL 图片、tool_use 与缓存用量测试，workerd 端到端检查 |
| Anthropic 到 Chat 流式 | `OpenAiChatSseToAnthropic` | 文本与工具调用转换测试，workerd 端到端 SSE 检查 |
| Responses 到 Chat 转换 | `responses_to_chat_request` | 5 个转换与路由测试，workerd 端到端转换检查 |
| Responses 到 Chat 流式 | `OpenAiChatSseToResponses` | 文本/函数调用转换测试，workerd 端到端 SSE 检查 |
| CORS 与安全头 | `rust/cors.js` | OPTIONS 预检、允许来源与安全头经 workerd 检查 |
| D1 核心用量 | `rust/usage.js` | 假 D1 与 Node SQLite 校验缓存 Token、TTFT、流式 usage、上游尝试列 |
| 边缘缓存 | `rust/edge-cache.js` | 单元检查 HMAC 作用域、规范键、JSON/SSE 安全；workerd 验证 JSON 与 SSE 的 MISS/HIT 及单次上游调用 |
| 契约对照矩阵 | `operations/rust-parity-matrix.json` | 22 项契约：20 一致、1 部分一致、1 缺口；`npm run check:rust-parity` 校验结构 |
| 协议错误包体 | `rust/worker.js` | workerd 验证 Chat/Responses/Anthropic 错误结构、状态码与稳定错误码 |
| 运行时变量契约 | `operations/rust-runtime-variables.json` | 37 项变量、8 类；`check:rust-vars` 校验结构与 P05/P08 环境文件 |
| 双语言决策 | `docs/architecture/dual-language-architecture.md` | Rust + TypeScript 均为一等实现；记录职责、共享契约与 P08 边界 |
| 图片生成路由 | `Route::OpenAIImages` | workerd 端到端请求图片节点并返回 data |
| 切换准备 | `operations/rust-cutover-runbook.md` | 记录 TypeScript/Rust SHA、WASM 校验和、回滚步骤；未执行生产部署 |
| 候选级故障轮换 | `rust/worker.js`、`rust/src/lib.rs` | `npm run check:rust-e2e` 验证 503 后切换下一候选 |
| 节点冷却与熔断回写 | `gateway_record_node_status` | Rust 测试与 workerd 端到端测试 |
| 等价节点轮换 | `rust/src/lib.rs` | 2 个 Rust 轮换测试，保持 Tier/优先级顺序 |
| 运行时 limits 注入 | `AIG_UPSTREAM_HEADER_TIMEOUT_MS` 等 | Rust 边界收敛测试、dry-run |
| 就绪检查与模型目录 | `readiness_plan`、`models_list_plan` | Rust 测试与 workerd 端到端检查 |
| 本地 Token 计数 | `estimate_anthropic_input_tokens` | Rust 测试与 workerd 端到端检查 |
| 首事件守卫 | `rust/sse-guard.js` | 空 SSE 回退与成功 SSE 回放经 workerd 端到端验证 |
| 指标接口 | `rust/metrics.js` | 请求计数、成功率与诊断授权经 workerd 端到端验证 |
| WASM i64 时钟桥接 | `gateway_now_ms` / `BigInt` | workerd 端到端测试发现的回归已修复 |

候选排序仍严格遵守 Tier 与 priority；同一 Tier/priority 内按请求轮换起点。上游 401/403 只隔离当前节点，允许其他凭据候选继续；400/404/413/422 等客户端或端点错误立即停止重试；408/429/5xx 和网络错误在剩余尝试预算与墙钟预算内轮换。请求体上限、冷却时间、故障转移预算和上游头部超时从 Worker 环境读取，并在 Rust 侧按中央边界收敛。

用量写入覆盖 delivered 与 upstream 两类行，包含缓存创建/读取、有效输入、观测缓存、TTFT 七桶与上游尝试计数。流式响应通过 SSE 克隆合并 usage，失败尝试单独计入 upstream，避免与成功交付重复。D1 语句已用 Node SQLite 按 `0001` 至 `0010` 迁移验证，但尚未在带真实 D1 绑定的本地 Worker 中执行。

边缘缓存仅在请求带 `x-gateway-cache: true` 且 `AIG_EDGE_CACHE_HMAC_KEY` 足够强时启用。键按 v3 规范包含路由、逻辑模型、凭据作用域、流式标志与请求体；命中返回 `HIT`，可缓存响应返回 `MISS`，错误或工具调用 JSON 不入缓存。非流式 JSON 与带终止事件的安全 SSE 均可写入和回放；包含工具调用、错误包体或缺少终止事件的流不入缓存。

运行时变量契约见 [rust-runtime-variables.json](../../operations/rust-runtime-variables.json)。P05 至少需要 `AIG_TIER1_NODES_01..10` 与匹配的 `AIG_TIER1_CREDENTIALS_01..10`、一组 `AIG_ACCESS_KEY_*`/`AIG_ACCESS_MODELS_*`、`AIG_BUILD_SHA`、`AIG_EDGE_CACHE_HMAC_KEY` 和 `TOKEN_STATS_DB` 绑定；P08 还需要 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`、`AIG_PUBLIC_URL`、`AIG_AFFINITY_KV_ID`、`AIG_USAGE_D1_ID` 与私有中心 Service Binding。TypeScript 网关通过 `AIG_INFERENCE_SERVICE`/`AIG_INFERENCE_AUTH_KEY` 等绑定调用私有中心，Rust 候选则直接读取节点分片和 Provider 凭据；该架构差异是 P07 决策与 P08 切换前必须明确的输入。

## 验收命令

```text
npm run check:rust-wasm   # cargo build (wasm32), cargo test, wrangler dry-run
npm run check:rust-e2e    # Node SQLite 用量 SQL 校验 + 边缘缓存检查 + 本地 workerd 故障转移
npm run check:rust-usage-sql  # 仅运行 D1 用量 SQL 与迁移列校验
npm run check:rust-edge-cache # 仅运行边缘缓存键、作用域、命中与安全校验
npm run check:rust-parity # 校验公共契约对照矩阵结构与统计
npm run check:rust-vars   # 校验运行时变量契约；可加 --env-file 与 --profile p05|p08
npm run typecheck         # 生产 TypeScript 类型检查
npm run bench:rust-route  # 本机 WASM 路由规划微基准（非 Worker CPU 结论）
```

2026-12-14 本地结果（`feat/dual-language-architecture`）：Rust 105 个测试通过，WASM 上传 515.41 KiB / gzip 158.52 KiB，workerd 故障转移、用量、缓存、SSE 缓存、图片生成、工具/视觉转换、协议错误包体、切换准备与变量契约检查通过，22 项契约矩阵为 20 一致、1 部分一致、1 缺口；TypeScript 类型检查通过。以上为本机证据，不等同于 Cloudflare 真实 Worker CPU、内存或生产结果。批次 `88a35a22ad9675f5cce0c8311d41b8729d71ce5e`（PR #678）、`5bd7de31fa60f83050414323c4962ea3711374c0`（PR #679）、`e4ce58e5aad3f4f8a9b2353dd5a9409828d5d74a`（PR #680）、`099663f495f22324cea27de1c64b4c9d658848c4`（PR #681）、`f52bdc401c6759ef0eac19681a936553609cb92d`（PR #682）、`e49e8e6cc3fa21d52bd05dd6f8b7ef7eb89f6345`（PR #683）、`7c7c2743e5c683539e077da6d8557dc3a49ef25d`（PR #684）、`bb883d522fd74615fb76a30629f0501ec348a49f`（PR #685）与 `e1001f1cab09a37d6ff89963e1db4f25ad50243d`（PR #686）与 `f7c87dc341bf191979117118485413438ee29583`（PR #687）与 `2e9d4c5f62aafdc54015f3b3d218892cba1b98fe`（PR #689）与 `5dbc913f62a12bb2330a82484eabfd2496472b8e`（PR #690）与 `b291b2bb038bde7c35f5bb6541c82543f98241cb`（PR #691）与 `87429b184446e3327a331b275d19a8b311a9e014`（PR #692）与 `89d7ca42bff4919cda508f9defbc892ced7ae329`（PR #693）与 `35405e6f65b17d1257bad089c9097e690adbd757`（PR #694）与 `6e50277ae6a5c184c3e09573c5f69f27c45beab3`（PR #695）与 `9ad516db9573b0d3ff375040635aaee73ff324b1`（PR #696）与 `d58a018e572842a1fd7ac77788c867f5ac0fee55`（PR #697）与 `eb6e671895aafb59dddaa0c032e8efbe7fe97acd`（PR #698）与 `63cd8cbcf2e28cc65be42a36b5d32c20102df6ca`（PR #699）与 `0f23c65901569de53c937d779b51926e12362dff`（PR #700）与 `4006671131e120a042b8d5c19b7a2643c1391166`（PR #701）与 `f5764a12ea6f99a456c49365ede0f93e41a96841`（PR #702）与 `b9867bb056b94f5b34e7bcf7ce369f62023e1cd5`（PR #703）已合并，对应 main CI run `49126596283`、`49129981794`、`49132962605`、`49135238736`、`49137347400`、`49140106823`、`49141978183`、`49144346204`、`49146505276`、`49148300247`、`49152829057`、`49155308613`、`49157365207`、`49160675561`、`49163957765`、`49166305667` 与 `49168426349` 与 `49170190779` 与 `49171775783` 与 `49174573652` 与 `49176171616` 与 `49184084928` 与 `49185949820` 与 `49189007950` 与 `49190699835` 成功；生产仍由 TypeScript 路径提供服务。

## 本机路由微基准

`npm run bench:rust-route -- --nodes <N> --iterations <N>` 在 Node 中直接调用 WASM 路由规划与 JSON 序列化，固定请求、4 个逻辑模型，预热后采样。2026-12-13 在提交 `7c7c2743e5c683539e077da6d8557dc3a49ef25d` 上测得：

| 节点数 | 迭代 | p50 | p95 | 吞吐 | 初始化 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 20,000 | 9.5 µs | 12.2 µs | 113,914 次/秒 | 5.8 ms |
| 32 | 20,000 | 36.7 µs | 42.6 µs | 27,406 次/秒 | 6.2 ms |
| 128 | 10,000 | 89.5 µs | 96.8 µs | 12,479 次/秒 | 6.5 ms |

固定请求的 WASM 内存约 1.12 MiB，二进制 358,376 字节。数据与机器可读记录见 [rust-route-benchmark.json](../../operations/rust-route-benchmark.json)。这是主机 Node 的微基准，不包含 Worker 网络、调度、流式传输或真实 CPU 配额，不能作为 Cloudflare 生产收益或 P07 决策的唯一依据。

## 尚未完成

- P05：固定 SHA 的 TypeScript 与 Rust 配对 CPU/内存/流式测量及优化。
- P06：功能、安全、并发、故障恢复和资源预算全面对照。
- P07：已采纳 Rust + TypeScript 双语言体系；热路径分配仍需 P05 测量。
- P08：生产切换、回滚产物和受控部署，需要单独批准与 Cloudflare 凭据；预切换基线与手册已准备。

## 已知限制

- 中央 CI 当前未执行 Rust 候选的 `cargo test` 与 WASM dry-run，二者仍是本地门禁；不能把本地结果表述为中央 CI 证据。
- 本地 workerd 的兼容日期落后于 `wrangler.toml` 的生产兼容日期，`check:rust-e2e` 只对本地运行覆盖到受支持的日期；生产打包仍使用原配置。
- 路线规划会把候选 JSON 序列化到 Worker 胶水层；大请求体和多候选场景的 CPU/内存开销必须在 P05 实测，当前没有性能收益结论。
