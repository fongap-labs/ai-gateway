# 配置

生产配置由 GitHub Actions 下发到 Cloudflare Workers。非敏感配置放在 Variables，凭据放在 Secrets；Cloudflare Dashboard 不是日常配置的规范来源。`src/config/runtime-vars.ts` 是运行时变量默认值与取值范围的唯一来源。

## 配置来源

| 来源 | 用途 |
| --- | --- |
| `AIG_TIER{1,2}_NODES_01..10` | 两层节点定义；旧三层配置只用于迁移预检 |
| `AIG_TIER{1,2}_CREDENTIALS_01..10` | 私有中心按 Tier + 节点 ID 绑定的静态 Token |
| `AIG_ACCESS_KEY_{AIR,PRO,MAX,ULTRA,AGENT}` | 网关访问密钥 |
| `AIG_ACCESS_MODELS_{AIR,PRO,MAX,ULTRA,AGENT}` | 分组逻辑模型允许列表 |
| `AIG_MODELS_CONFIG` | 可选模型元数据、能力声明、策略及视觉委派目标 |
| `AIG_POLICIES_CONFIG` | 可选策略覆盖 |
| `AIG_DASHBOARD_MODELS` | 仪表盘展示允许列表 |
| `AIG_AFFINITY_KV_ID` | 亲和 KV 绑定；配置 Tier 1 节点时部署预检强制要求 |

## 访问分组

`AIR`、`PRO`、`MAX`、`ULTRA`、`AGENT` 五个分组相互独立。已配置分组必须同时提供访问密钥与模型允许列表；允许列表为空意味着零模型授权。分组名只是授权边界，不参与路由评分。

`AIG_DIAGNOSTICS_GROUPS` 决定哪些分组可读 `/health` 与 `/metrics`，默认 `MAX,ULTRA`；设为 `*` 时所有有效密钥可读。其他分组返回 403，不影响 `/v1/*`。

`AIG_ACCESS_KEY_RPM` 保护网关访问密钥，默认 `0` 不限流。`AIG_AUTH_ATTEMPT_RPM` 默认 `60`，限制鉴权失败请求，超限返回 `gateway_auth_throttled`。

## 节点配置

节点 JSON 描述一个账号/端点。必填：`id`、`provider`、`base_url`、`models`。可选：`priority`、`surfaces`、`key_group`、`quota_group`、`physical_model_quota_groups`、`reasoning`。

- `id` 匹配 `^[a-z0-9][a-z0-9-]{0,63}$` 且全局唯一；`tier` 由变量前缀决定。
- 凭据绝不出现在节点 JSON；`base_url` 必须为绝对 HTTPS，除非显式启用不安全 HTTP。
- `models` 是逻辑模型到上游物理模型的非空映射。
- `quota_group` 是运营者声明的非敏感额度域；同一作用域同值表示共享本地预留，不跨实例协调。模型级声明优先于节点级。
- `key_group` 不再是共享 Key 识别的必要字段：Inference Center 在自身内存中按 Provider + 实际 Secret 识别组合，经内部认证返回给 Gateway。
- `protocol`、`limits`、凭据与未知字段会被拒绝；`surfaces` 只约束物理端点，不作为能力白名单。

Provider 默认 surface：`anthropic` → `messages`；`openai` → `chat_completions` 与 `responses`；其他 → 兼容 `chat_completions`。线协议由 Provider Adapter 决定，不接受节点级覆盖。

## 凭据分片

分片是 `{ "节点 ID": "凭据" }` JSON 对象。Config 与 Secret 分片后缀相互独立，绑定依据是 **Tier + 节点 ID**。同一节点 ID 只能出现在一个凭据分片中。

## 运行时变量

Token 模型明细按实际记录全量聚合，不再抽样。历史配置 `AIG_TOKEN_D1_SAMPLE_PCT` 仅为兼容既有部署，取值不再影响统计；先前未记录的模型明细无法补算。仪表盘模型排名优先展示近 7 天全量数据；若历史明细暂不完整，仅按最近一次对账不一致的小时之后、连续完整的时段统计，并显示实际覆盖时长。满 7 天对账一致后自动恢复“近 7 天”。不对旧抽样外推，不混合不完整时段。

当前数值型可调参数：

```text
AIG_UPSTREAM_HEADER_TIMEOUT_MS      AIG_FIRST_EVENT_TIMEOUT_MS
AIG_STREAM_IDLE_TIMEOUT_MS          AIG_RATE_LIMIT_COOLDOWN_MS
AIG_AUTH_FAILURE_COOLDOWN_MS        AIG_REQUEST_BODY_MAX_BYTES
AIG_FAILOVER_BUDGET_MS              AIG_HEDGE_DELAY_MS
AIG_REQUEST_HEDGE_MAX               AIG_ACCESS_KEY_RPM
AIG_AUTH_ATTEMPT_RPM                AIG_EDGE_CACHE_TTL_SEC
AIG_RATE_LIMIT_STEPS_MS             AIG_RATE_LIMIT_WINDOW_STEPS_MS
AIG_RATE_LIMIT_QUOTA_STEPS_MS       AIG_CLIENT_RETRY_AFTER_MAX_SEC
```

- `AIG_AUTH_FAILURE_COOLDOWN_MS` 默认 1 小时；401 直接使用，Tier 1 的 403 先走 0→60s→10m 阶梯。
- `AIG_CLIENT_RETRY_AFTER_MAX_SEC` 默认 60 秒，约束返回给客户端的瞬态 `Retry-After` 提示（错误体中的 `retry_after_ms` 同步取该值）。节点与模型的内部冷却、调度与恢复探测不受影响；固定重试策略的客户端（重试上限与等待上限不可配置）因此不会被数分钟的冷却提示卡住。设为更大值可恢复完整冷却提示。认证失败冷却（401/403 的 `auth` 冷却）表示密钥需要人工处理，保留真实等待时间而不受该上限约束；预算耗尽的终端 504 提示 5 秒但同样受该上限约束；客户端截止（408）不提示。
- Tier 1 的 429 阶梯：长期配额类 5m→10m→20m→30m，整 Key 冷却且上限 30 分钟；短期窗口类封顶 5 分钟。可用三个 `*_STEPS_MS` 变量覆盖，格式错误时保持内置值。Tier 2 的 429 回退使用 `AIG_RATE_LIMIT_COOLDOWN_MS`。
- `AIG_REQUEST_BODY_MAX_BYTES` 默认 20 MiB、上限 32 MiB。同一 isolate 另有 32 MiB 在途请求体预算；超限时返回可重试的 503。无效 `Content-Length` 按最坏情况计入。
- 请求体超过 50,000 字符后，请求与阶段超时每 25,000 字符增加 1 秒（上限 45 秒）；显式设置优先。
- `AIG_EDGE_CACHE_HMAC_KEY` 必须独立配置（至少 32 字符），不得复用旧凭据。缓存只响应显式 `x-gateway-cache: true`；超过 256 KiB 的响应不缓存。轮换该密钥会使旧条目失效。
- `AIG_PUBLIC_DASHBOARD` 默认 `true`；设为 `false` 时仪表盘与状态图返回 404。
- 原生追踪默认关闭。部署侧 `AIG_TRACE_HEAD_SAMPLE_RATE` 以比例开启（如 `0.01`），可选 `AIG_TRACE_EXPORT_DESTINATION` 指定导出目标；两者不作为 Worker 运行时变量。

## 策略

内置策略 `default`、`fast`、`long-reasoning`、`chat`、`coding` 无需额外配置。`max_attempts` 是请求级逻辑尝试上限；内置策略最多允许 8 次，每次逻辑模型执行默认将 Tier 2 付费尝试限制为 1 次，同一执行中的模型回退共享此上限。Tier 1 仍优先使用其可用预算；Tier 1 不可用时不会把其余预算自动转成付费重试。视觉委派等多阶段功能的每个独立模型执行分别计数。可在 `tier_attempts.tier2` 显式设置 0–8 次来关闭或放宽付费兜底；省略整个 `tier_attempts`、设为 `null`，或在对象中省略 `tier2`，都保留单次默认值。显式填写的 Tier 上限合计不得超过 `max_attempts`，超出会产生配置诊断；显式 Tier 2 次数会占用请求尝试预算，若设为与请求上限相同，会挤掉 Tier 1 预算。自定义策略也继承单次 Tier 2 默认值。`headers_timeout_ms`、`first_event_timeout_ms`、`failover_budget_ms` 可覆盖全局时序。

模型回退候选仅从已授权模型目录解析；未显式声明 `fallback` 时，可按至少三个跨命名空间重复末段标识的保守规则在同一命名空间内发现同族候选。显式 `fallback: []` 禁用推断。`budget_split` 与加权分配会被拒绝。

## 视觉委派

需让文本逻辑模型接受图片时，按以下两种方式之一（任选其一）：

1. 零配置（推荐）：不设置 `perception_model`，Gateway 会自动在客户端可见、声明 `capabilities.vision=true` 的模型中发现候选并委派；不可达或 Provider 不支持图片的候选会被自动跳过并尝试下一候选，与模型回退共享尝试预算。省略人工配置即可开箱识图；`display_order` 只影响同分时的候选顺序，实际选择由可达性与现有调度决定。
2. 显式映射：在该模型条目设置 `perception_model`，并将目标模型单独声明为 `capabilities.vision=true`。例如 `Code-Max` 可委派到 `Omni-Max`，再从其模型回退配置中发现 `Omni-Pro`、`Omni-Air` 等候选。候选列表不是固定优先级：Gateway 优先比较各候选已观测的模型延迟，再用现有调度分数处理冷启动；配置顺序只用于同分兜底。物理 Provider 和节点仍由 Gateway 的节点配置与调度选择。图片先交给 Perception Center，识别文本再交回原请求文本模型组织最终答复；原始图片不会发送给不支持视觉的文本模型。纯文本请求不受此映射影响。目标必须存在于 `AIG_MODELS_CONFIG` 且声明视觉能力；调用者的访问密钥还必须同时获准源模型和委派候选，候选只会从该密钥获准的模型中选择。目标路由仍受 Provider Profile、请求协议、私有绑定和上游节点可用性检查。`perception_model` 是当前配置项；退役的 `vision_delegate` 不会启用委派。

图片生成是另一条路线，不使用 `perception_model`：Chat 请求既可以显式带 `generate_image` 工具及 `metadata.aig_image_model`，也可以由运维在文本模型上显式配置 `generation_model`（目标如 `Image-Creator`）并声明 `capabilities.tools=true`。两种方式均仅接受 `AIG_ACCESS_KEY_AGENT`，且源模型和生成目标必须在密钥允许列表内；生成目标必须是配置为文本输入、图片输出的内部模型。若同一 AGENT Key 还用于 Code-Max 的识图，它的允许列表需同时包含源文本模型、所有视觉候选和图片生成模型。Gateway 将生成请求交给 Generation Center，再由原请求文本模型组织最终答复并附上生成图片。生成可能产生上游费用；如果生成成功但最终文本回复失败，不会自动重放生成请求。

配置 `generation_model` 是服务端对该逻辑模型的明确付费工具启用决定。例如在实际文本模型条目中合并 `"capabilities": {"tools": true}, "generation_model": "Image-Creator"`，不改动其他现有字段。没有该配置时，普通 Chat 路径不自动加入付费工具。默认或显式 `tool_choice:auto` 的标准 Chat 请求可与其他客户端工具并存；模型仅选择普通工具时按原协议返回工具调用；混合或重复选择图片工具则在付费前失败。显式 `tool_choice:none`、指定其他工具、非 AGENT 密钥或没有目标授权的普通请求保持原先路径。服务端自动工具支持 OpenAI Chat Completions；为安全判断选择，自动工具请求先完整取得文本模型决策，再按客户端请求返回普通 JSON 或 SSE。Responses、Anthropic Messages 的普通工具调用和图片输入能力不受影响，但暂不提供此自动生图桥接。图片编辑不受支持。

Delta/DSH 自定义提供商须使用已获授权的模型与对应协议；图片输入需在模型设置中启用「图片」（或 pi-ai 模型配置 `input: [text, image]`）。模型目录 `supports_vision` 表示网关当前鉴权和路由允许图片输入，客户端仍须实际传入图片；`supports_image_generation` 仅在该模型开启上述 Chat 自动生成、当前 AGENT 密钥允许目标且 Generation Center 路由就绪时返回 true。`image_generation_auto_authorized` 区分已配置的自动生成目标是否获当前密钥授权，不要求生成中心就绪；前两项自动生图字段均不涵盖客户端显式指定目标的旧版调用方式。这些都是能力提示，不是线上成功凭据，DSH 自定义模型发现并不会自动读取这些扩展字段。 此桥接的图片仍随 Chat 文本以 Markdown data URI 返回，不能保证所有客户端渲染；DSH 的 Markdown 安全策略会拒绝消息内未经宿主验证的 data URI。如果客户端需要图片文件或原生附件，优先使用获授权的客户端工具调用 `POST /v1/images/generations`，由客户端将 `b64_json` 解码保存为其受控工作区文件/附件，不应取消安全过滤或公开图片 URL。

## 推理配置

节点可选声明 `reasoning.mode`（`effort`、`adaptive`、`budget` 等）与支持的 `efforts`。仅在核实 Provider 真实能力后填写；未声明时保留原生请求。完整语义见 [api.md](api.md)。

## 用量统计

- Token 总量使用上游真实报告；重试、回退与 hedge 的消耗计入物理尝试。
- 公共「次请求」只统计成功交付的请求，不因内部尝试膨胀。
- 缺失的上游用量记录为缺失，不做估算。
- `AIG_USAGE_INCLUDE_MODE` 未配置时不注入 `stream_options.include_usage`；只有显式 `on` 或 `auto` 才允许注入。

## 旧配置退役

会员订阅代理、OAuth、Token 刷新及专有适配器已删除，`/oauth/*` 固定 404。旧 `AIG_OAUTH_*`、`AIG_TOKEN_ENCRYPTION_KEY`、`AIG_IS_SUBSCRIPTION_ENABLED` 与 `AIG_TIER3_*` 会被拒绝。仍持有旧三层配置的运营者可用只读报告整理映射：

```bash
npm run config:cutover:plan -- --tier1 ./old-tier1.json --tier2 ./old-tier2.json --tier3 ./old-tier3.json --credential-index ./credential-ids.json --policies ./old-policies.json --model-catalog ./old-model-catalog.json
```

该报告不输出凭据或上游模型名，不访问 Cloudflare，也不是构建或部署门禁。

## 本地校验

```bash
npm run config:check -- --tier1 <tier1-nodes.json> --secrets <secrets.json>
npm run validate:merge
```

`config:check` 必须显式传入文件参数：`--secrets` 必填，`--tier1`/`--tier2` 至少其一，`--models` 与 `--policies` 可选。
