# Free Workers 流式可靠性调参

本说明只列已有的非敏感运行变量，不直接修改生产环境。所有变量继续由现有 Action Worker 发布链管理；禁止新建或改名 Secret、绕过 CI、写入私有节点信息。

**原则：先验证代码修复，再基于实际数据调参。** 免费模型的首 Token 时间、429 限流、节点吞吐随时变化，不能把本次优化等同于统一降低请求等待时间或尝试次数。

| 现有变量 | 处理方式 | 主要风险 |
| --- | --- | --- |
| `AIG_HOT_PATH_GUARDS` | 默认开启；显式设为 `false` 可回滚 | 正常请求跳过额外失败指纹哈希及诊断模块预加载；有活跃鉴权失败时仍计算指纹 |
| `AIG_COST_GUARDS` | 仅在确认可选存储写入影响 Free Workers 成本时试点 | 不得牺牲全局使用量结算 |
| `AIG_STREAM_PASSTHROUGH` | 仅对已验证语义等价的原生流执行灰度 | 不能丢工具调用、usage、流式错误 |
| `AIG_REQUEST_ADMISSION` | 保持当前部署值；独立验证准入与 hedge 策略 | 过早收紧会降低成功率和 Token 吞吐 |
| `AIG_STREAM_MAX_ATTEMPTS` | 不统一设置为 4，保留原生已验证的重试预算 | 免费节点不稳定，盲目减少候选可能恶化成功率 |
| `AIG_UPSTREAM_HEADER_TIMEOUT_MS` | 不统一设置为 20 秒；检查是否有显式覆盖，再与首输出预算一起评估 | 显式短超时可能提前断开正常的 Code 预填充请求 |

私有 Inference、Protocol 与 Perception 执行请求复用单次 UTF-8 编码结果和字节长度，避免额外 Blob 编码；原生 JSON 的首字段已匹配 model 时不再扫描末字段，保留歧义检查及序列化回退。真实 Worker CPU 与资源峰值收益需以部署对照确认。

## 验收与回滚

1. 按 PR 当前 SHA 通过中央 CI、协议矩阵、大 JSON 与 SSE 回归；合并到 `main` 后也必须验证新 SHA。
2. 只读核对现有 Action Worker 参数和发布环境，**不新增 Secrets，不替换任何现有变量名**。
3. 对同一批模型和流式请求，在相同口径窗口比较成功率、429/503/504、首次输出延迟、工具调用完整率、Worker CPU、Token/日和平均每次成功所需物理派发次数。
4. 只逐项修改有实测收益的配置；一旦成功率或 Token 吞吐下降，恢复该项先前值。部署权限、生产凭据与 Canary 发布由既有发布门禁负责。

已实现的源码改动包括：减少普通 SSE 分片的无效解析、避免重复 UTF-8 解码、保守改写大 JSON 顶层 `model`、保留兼容模型族冷却时间、区分实时流与缓冲对象的截止时间。**私有中心超时但执行结果未知时不自动重复派发；保留对外 503 兼容性。**

Gateway 默认开启 `AIG_HOT_PATH_GUARDS`：无活跃失败记录时跳过仅用于失败限流的重复凭据指纹哈希，并延迟加载诊断模块；一旦存在活跃失败记录，原有指纹限流照常执行，凭据验证和错误语义不变。显式设置 `AIG_HOT_PATH_GUARDS=false` 可恢复旧路径。该开关同时将亲和读取默认等待从 50 ms 调整为 15 ms；若实测亲和命中率下降，可单独将 `AIG_AFFINITY_READ_TIMEOUT_MS` 设回 50。此改动不限制并发、不减少重试预算，也不改变上游节点额度或 D1/KV 写入策略。

共享 SSE 解析器仅在新分片含换行时扫描已累积的行；无换行分片仍立即检查原有 1 MiB 行限制，事件拼接、错误码、EOF flush 与协议兼容行为保持不变。长行分片的 CPU 收益需与真实 Worker 指标对照，不改变流式超时和准入配置。

### Responses 流跟踪解码复用

`trackStreamResponse` 同时启用 Responses 生命周期观察和中断序号跟踪时，原实现分别用两个 `TextDecoder` 处理同一上游字节。现在按原有 16 KiB 上限分块解码一次，并将文本同时交给生命周期观察器和序号扫描器；下游仍收到原始字节，异常中断序号、usage、终止事件和租约结算合同保持不变。没有启用序号跟踪的协议路径不变。

在 Node v26.13.0 本地模拟中，以 500 条 Responses 流、每流 40,602 字节、4 KiB 分片、每次 7 个样本并交替运行 3 组基线/候选比较：每组每样本输入解码量均从 40,602,000 字节降至 20,301,000 字节，`TextDecoder` 输入调用从 10,000 次降至 5,000 次。三组候选中位墙钟耗时均低于对应基线（20.67→17.65 ms、19.80→19.00 ms、21.21→18.37 ms），但样本区间重叠，Node CPU 采样精度也不足以证明 Worker CPU 改善；这只是本地微基准，Cloudflare Worker CPU、内存及线上端到端收益仍未知。

复现候选测量：`node scripts/benchmark-stream-tracking.mjs --streams 500`。基线来自该 PR 基点 `545677592510aaf85b7e8d29ed30535dd5a28f61` 的 `src/stream/track.ts`；脚本仅生成本地合成流，不调用 Provider 或远程状态服务。

### 边缘缓存延迟克隆响应

交付路径现在将原始 `Response` 传给缓存写入函数；函数仅在 Cache API 存在、状态与正文有效、JSON/SSE 表示匹配、缓存任务未取消且已声明正文不超过既有上限后才调用 `Response.clone()`。未进入缓存存储的响应不创建 tee 分支；被接受的响应仍只克隆一次，并保留客户端正文可读。`scripts/check-edge-cache-background.mjs` 以克隆调用计数覆盖 Cache API 缺失、JSON/SSE 不匹配、预先取消、超限与成功写入路径。该回归证明分支创建减少，不量化实际 Worker CPU 或峰值内存收益；线上收益仍待授权环境测量。

节点状态清理仅淘汰无在途请求、无冷却、无熔断、无连续失败证据的空闲状态；开路或半开节点必须保留到恢复探测结束，避免内存清理把故障节点重新视为健康。该保护只影响 isolate 内存，不增加 KV/D1 操作。

未修改跨请求节点配置缓存。没有可信的配置版本与失效机制时，跨环境共享凭据缓存可能引入热更新和安全风险。

## 可复现性能基线

`scripts/benchmark-gateway.mjs` 仅供操作员明确授权的隔离测试环境手动运行，不加入常规 CI，不自动调用生产或真实付费上游，不改变 Gateway 行为。远程目标必须使用 HTTPS；本地 mock 可使用回环 HTTP。隔离测试池必须事先核对免费节点及无付费兜底，脚本不能通过逻辑模型名称证明费用为零。密钥从现有 `AIG_ACCESS_KEY_AIR` 环境变量读取，不传入命令行或报告。压测前后核对完整部署 SHA 和就绪状态；这不替代各中心版本核验。

在相同地区、Node 版本、测试节点、模型、路由配置与请求长度下分别测量基线 SHA 和候选 SHA；先以模拟上游运行，再在获准的免费测试池小流量运行。每轮明确请求数量及并发，不超过脚本的安全上限；先低并发，再逐级增加，达到错误或额度阈值停止，不自动重试。示例（替换测试地址、SHA 和模型）：

```bash
node scripts/benchmark-gateway.mjs --confirm-staging --url https://staging.example.invalid --expected-sha <full-sha> --chat-model <model> --requests 100 --concurrency 4 --rounds 3 --report-file ./gateway-baseline-<full-sha>.json
```

`--rounds 3` 顺序重复完全相同的负载；报告包含逐轮及合并分位数、成功请求/Token 吞吐、HTTP 状态比例、派发与 usage 覆盖、构建 SHA 和节点规模。`--report-file` 必须指向新文件，脚本拒绝覆盖；报告不保存访问 Key、请求内容或目标 URL。Worker CPU/内存、KV、D1、Tier 2 兜底比例、免费容量利用率和恢复时间若无法从公开观测取得，会写为 `null`。三轮通过仍只证明该目标环境的数据，不能代替对 Provider 费用和生产资源的单独核实。

另加 `--stream` 测试 Chat SSE，使用 `--prompt-chars` 测试长请求。`--stream-usage` 会显式请求 `stream_options.include_usage`，仅在确认目标 provider 兼容时启用；未启用时仍会读取响应中自然提供的 usage。重复相同负载至少三轮，分别保留报告，不将短时突发 RPS 换算为可持续日吞吐。闭环固定并发模型并非恒定到达率，报告只覆盖 Chat Completions，不替代现有 Responses、Messages、工具调用及视觉合同。SSE 成功要求非空文本、结束原因和 DONE，TTFT 是客户端首次收到文本的时刻，不是上游计算时长；非流式无 TTFT 数据。错误、超时、不完整响应和部署版本变化返回非零退出状态。派发头缺失时保留未知样本，不按零派发计费。报告总 Token 用量覆盖率、完整成功 Token/s 与成功 Token/物理派发；只有全部成功响应均报告 `total_tokens` 时才给出完整 `successful_tokens_per_second`，覆盖不全时该值为 `null`，另提供 `reported_successful_tokens_per_second` 表示已报告用量的吞吐。完整 Token/物理派发还要求所有请求都有派发头，分母包含失败请求的物理派发；派发覆盖不全时该值为 `null`，另保留同一成功响应内 usage/派发均已知的配对效率。缺失 usage 保持 `null`，不按零或字符数估算；usage 是协议报告值，不等同于供应商最终结算账单。

通过 Cloudflare 账户只读指标另行核对各 Worker 的 CPU p50/p95/p99、1102、内存资源终止、请求额度、D1 实际读写行数、KV 操作、上游额度和真实成功 Token 吞吐；报告中的 client_cpu_ms 只是压测端 CPU。基线应包含正常短请求、大正文、慢 SSE、并发阶梯和隔离测试池故障注入（429/503、超时、断流、中心不可用）；记录恢复时间、错误分类、派发放大及取消后的资源释放。以实际生产工作负载和预算决定是否放量。现阶段没有 Cloudflare 实测基线，不宣称性能提升，也不自动更改默认配置。
