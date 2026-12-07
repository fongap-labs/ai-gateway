# Provider Discovery

Provider Discovery 是只读的运营工具，用于跟踪外部的协议/surface 证据。它不属于请求路由的一部分，并且绝不能修改生产环境的节点配置。

## 边界

```text
外部 provider 证据
        ↓
Discovery 目录
        ↓
归一化 / 语义差异比较
        ↓
运行时一致性报告
        ↓
人工评审
        ↓
（若有充分理由）显式的配置变更
```

关键规则是单向流动：Discovery 可以报告运行时配置与观测到的 provider 能力不一致；但它不会自动禁用节点、改写模型、修改 base URL 或变更 Tier。

## 线协议契约

Discovery 读取与运行时相同的账号级 Node Config：`id`、`provider`、`base_url`、`models` 以及可选的节点 `priority`。协议与可路由的 surface 不是账号字段，它们来自 `src/providers/registry.ts`——运行时与 Discovery 共用的唯一 provider 线协议契约。

当前的线协议配置为：

- `anthropic` → Anthropic `messages`；
- `openai` → OpenAI `chat_completions` + `responses`；
- 其他 provider 名称 → OpenAI 兼容的 `chat_completions`。

有效的 Node Config 不得添加 `protocol` 或 `surfaces` 来覆盖该契约。

## 目录模型

目录记录 OpenAI 与 Anthropic 协议族的 provider 观测结果，包括已知的 base URL 与 surface。

支持状态为三值的：

- `true`——当前证据表明支持；
- `false`——证据表明不支持；
- `null`——未知或未经确认。

未知并不等同于不支持。

当前目录的 surface 包括：

- OpenAI：`chat_completions`、`responses`；
- Anthropic：`messages`，以及作为 discovery 元数据的 `count_tokens`。

`count_tokens` 仅是 discovery 元数据；运行时节点 schema 将 Anthropic `messages` 建模为可路由的 Anthropic surface。

## 证据纪律

Discovery 会按照目录 schema，区分已配置、官方、已验证与未知的证据。当工具只读取了文档或安全的元数据时，不得声称已完成生成能力的验证。

Live Model Discovery 执行两项有界的观测：

1. 使用已配置的节点凭据调用 `GET /v1/models`；
2. 使用一个刻意无效的空 `POST {}` 请求进行 surface 探测。

surface 探测并不是有效的生成请求，绝不能包含提示词、用户内容或真实的模型负载。其目的仅是通过状态码区分「端点存在」与「端点不受支持」。

## 运行时一致性

运行时比较使用经过脱敏的投影，例如：

```text
id
provider
protocol
surfaces
base_url
```

快照、报告、产物、日志与差异中均排除凭据。

告警仅供参考，并按严重程度排序。base URL 的差异属于差异本身，并不能证明任一 URL 无效。

## CLI

```bash
npm run discovery:check
npm run discovery:summary

node scripts/provider-discovery.mjs check-snapshot <catalog.json>
node scripts/provider-discovery.mjs summary <catalog.json>
node scripts/provider-discovery.mjs diff <before.json> <after.json> [--out FILE] [--json-out FILE]
node scripts/provider-discovery.mjs runtime-check <catalog.json> <runtime-view.json> [--json-out FILE]
node scripts/provider-discovery.mjs live --previous <previous-models.json> --out-dir <directory>
```

未传 `--previous` 时以空快照作为首次运行基线。显式提供的快照必须可读取、是有效 JSON 且包含 `nodes` 数组；缺失或无效时命令失败，不生成输出目录，避免把损坏的基线误报为全量新增。

退出码 `2` 表示高优先级的运行时一致性告警；它并不是自动修改运行时配置的信号。

## 工作流

本仓库的 `.github/workflows/` 只包含两个薄分发入口：`ci.yml` 与 `notify-action-worker.yml`。二者都不运行 Discovery，仓库中也**不存在** `model-discovery.yml`。

定时的外部观测由 Action Worker 的任务源调度执行：

- `.github/task-source.json` 声明 cron `15 4 * * *`，将 `model-discovery` 项目交给 Action Worker 调度；
- `projects/model-discovery/run.sh` 是该任务的源码入口。若没有可用的节点与凭据分片，它会跳过并以成功退出；否则调用 `node scripts/provider-discovery.mjs live`，把结果写入任务状态目录，并在 GitHub Step Summary 中输出摘要；
- 任务只通过 `projects/model-discovery/.secrets.allowed` 声明的 `AIG_TIER{1,2,3}_CREDENTIALS_XX` 分片获得凭据，不包括 `AIG_ACCESS_KEY_AGENT` 或任何控制平面凭据。

需要时也可以手动运行上述 CLI。

## 从发现到受控回滚

Discovery 证据必须经过配置验证、人工决策和 staging 效果验证，才可进入发布。每一步都使用同一份脱敏快照和完整源码 SHA；Discovery 本身只读，配置变更仍通过正常 PR 完成。

1. **发现与校验。** 在获准的运营环境运行 `node scripts/provider-discovery.mjs live --previous <previous-models.json> --out-dir <new-directory>`。检查 `current-models.json`、`changes.md` 和 `capabilities.json`；再用 `node scripts/provider-discovery.mjs check-snapshot <catalog.json>` 验证目录结构。认证探测只发送无效空请求，不提交提示词或生成负载。
2. **运行时对照与决策。** 运行 `node scripts/provider-discovery.mjs runtime-check <catalog.json> <runtime-view.json>` 和 `node scripts/provider-discovery.mjs diff <before.json> <after.json>`。P0/P1 告警须先由独立证据确认；`null` 仍表示未知，base URL 差异也不单独证明配置错误。评审者记录采纳、拒绝或继续观察的理由，不按目录自动切换路由。
3. **显式调优。** 仅在人工决定后，通过配置仓库中的节点计划修改 Provider、协议、surface 或模型映射。对本地受控配置文件运行 `npm run config:check -- --tier1 <tier1.json> [--tier2 <tier2.json>] --secrets <secrets.json> [--models <models.json>] [--policies <policies.json>`，再运行 `npm run config:diff -- --old-tier1 <before-tier1.json> --new-tier1 <after-tier1.json> [--old-tier2 <before-tier2.json> --new-tier2 <after-tier2.json>] [--old-secrets <before-secrets.json> --new-secrets <after-secrets.json>]` 和 `npm run check:provider-profiles`，随后提交 PR。CLI 只打印脱敏的节点与 credential shard 差异，不打印 Secret 值；禁止把 Discovery 产物直接同步为运行时配置。
4. **staging 效果验证。** 部署到隔离 staging 后，以其真实构建 SHA 运行 `node scripts/benchmark-gateway.mjs --confirm-staging --url <staging-origin> --expected-sha <full-sha> --chat-model <model> --requests 100 --concurrency 4 --rounds 3 --report-file <new-report.json>`。压测访问 Key 只从操作员环境读取，不写入参数、报告或仓库。对照相同负载的请求成功率、429/5xx、TTFT、成功 Token/s、物理派发放大、usage 覆盖及节点规模；不能从压测报告得到的 Cloudflare CPU、内存或服务端账单指标保持未知。
5. **放量与回滚。** 只有 CI、协议/API 回归和 staging 对照均通过，才由既有受控发布入口放量。生产部署脚本会在变更前保存版本身份、验证发布 SHA 与健康状态，并且只在当前部署身份仍匹配时执行有目标的 Cloudflare 回滚。效果变差、身份漂移或健康检查失败时停止放量；不以重跑或手工改写 deployment 隐藏失败。

样例可在无凭据环境复现目录校验、差异和运行时对照；`live` 与 staging 压测属于授权运营操作，不是合并 CI 或离线测试的前置条件。报告应随发布证据保存，但不得包含凭据、请求正文或访问 Key。

若将来改为仓库内的定时观测工作流，它必须满足：

- 与必需的合并 CI 解耦，使第三方服务的可用性不会阻塞正常的 Pull Request；
- 仅在受控的 GitHub Actions 环境中、且仅在运行期间，临时接收认证 provider 观测所需的 Node Config 变量与节点 Secret 分片；凭据绝不能写入 Discovery 快照、产物、报告、日志或仓库文件。

此类改动还需同时修改 `scripts/deployment-config-check.mjs`：其中的 `permanentWorkflows` 列表与 `model-discovery.yml` 断言会拒绝新增此类工作流。

中央 CI 使用离线测试验证 Discovery 的实现。外部观测属于后台运营证据，既不是合并要求，也不是运行时依赖。

## 安全

Discovery 绝不能：

- 持久化或记录 API 凭据、authorization 头、cookie 或用户请求数据；
- 从不受信任的 provider 名称合成 provider URL；
- 使用携带凭据的 URL；
- 跟随未通过结构或 DNS 支撑的 SSRF 校验的 URL 或重定向，除非为受信任的私有 provider 显式启用了 `AIG_CAN_DISCOVER_PRIVATE_PROVIDERS`；
- 执行破坏性操作或写入配置的操作；
- 成为 `src/request`、`src/scheduler`、`src/reliability`、`src/transport`、`src/protocol`、`src/conversion` 或 `src/stream` 的运行时依赖。

目录是供评审使用的证据，而不是高于正在运行配置的权威。
