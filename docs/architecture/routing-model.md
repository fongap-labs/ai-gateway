# 路由模型

路由受 **protocol + surface + model + tier** 四个维度约束。Native 请求只能进入其 provider 适配器支持当前 protocol 与 surface 的运行时节点；转换后的回退请求，只有在转换成功之后，才会进入目标协议池。

Tier 顺序是产品级不变式：

```text
Tier 1 → Tier 2
```

Tier 1 是免费 API Key 容量，也是日常主要层级。Tier 2 是静态 API Token 额度池，是受保护的最终兜底；会员 OAuth 订阅层和原 Tier 3 已退役，旧配置只能通过显式预检迁移。

OpenAI Chat Completions ↔ Anthropic Messages 回退仅在 native 路由耗尽之后才会评估。OpenAI Responses 在候选耗尽后同样参与跨协议翻译（经规范化的 IR 矩阵，与 Chat/Messages 回退同预算）。

## 模型注册表、Provider Registry 与节点

模型注册表（Model Registry）将逻辑模型的知识划分为两类不同的概念：目录事实（能力、推理强度、模态）与运行时策略（故障转移策略绑定、可见性、UI 分组）；扁平的 `AIG_MODELS_CONFIG` 运营者 schema 保持不变。`src/providers/registry.ts` 中的 provider 适配器注册表负责 protocol 与可路由 surface（以及 stream-usage 特例）。账号级 Node Config 负责 provider 名称、base URL、逻辑→上游模型映射、可选的静态 priority 以及凭据绑定；运行时归一化会将这些事实合并为可路由的 `RuntimeNode`。

节点的 `limits`、`protocol` 与 `surfaces` 均不属于账号 schema（Node `limits`, `protocol`, and `surfaces` are not part of the account schema）。Provider 的容量来自运行时观测到的信号，而非运营者提供的 RPM/并发数猜测值。

凭据按 **Tier + node id** 绑定。Config 与 Secret 的分片后缀是相互独立（independent）的分区编号。

静态节点 `priority` 对 Tier 2 有意义，而 Tier 1 的 P2C 会有意忽略它。网关访问分组（Gateway access groups）只授权逻辑模型（access groups only authorize logical models）；它们不会影响 Tier 1 的候选评分。

## 客户端模型拼写解析

已知模型目录（Known Model Catalog）是模型存在性的唯一来源。客户端可接受的功能性拼写差异被视为**同一个**逻辑目录条目的别名（aliases），而不是不同的模型身份：

- Claude Code 会把官方上下文长度标记写进模型字符串（例如 `Code-Ultra[1m]`，表示同一模型的 1M-token 变体）；客户端之间的大小写也可能不一致（如 `Code-Max` 与配置里的 `code-max`）。
- preflight 在授权与路由之前，把客户端拼写解析到配置的目录条目上：剥掉 `[数字m]` 形态的上下文长度标记，并把大小写折叠到配置拼写。访问分组的 allowlist 匹配同样对大小写宽容。
- 解析**绝不**发明目录里不存在的模型：客户端写出目录或该 key 的 allowlist 中没有的名字时，仍然走原来的 fail-closed 路径（未知模型 404、key 无权限 403），边界判定从不放宽。
- 解析后的目录拼写会贯穿 fallback 规划与调度，且来自已知目录，fallback 和 family 语义不因拼写差异而改变。
- 同一逻辑模型在 `AIG_MODELS_CONFIG` 与各节点 `models` 中若仅大小写不同，会归并为一个目录条目：规范拼写优先取 `AIG_MODELS_CONFIG` 中的写法，否则取首次出现的写法；各节点的 `models` 键随之改写为规范拼写。同一节点把两种写法映射到不同上游时，该节点被视为配置歧义并被排除。

## 逻辑模型家族回退

逻辑模型回退独立于协议回退。协议回退改变同一逻辑模型的线协议/surface；家族回退改变逻辑模型本身，同时保留客户端路由与请求的模型标识。

家族成员优先采用 `AIG_MODELS_CONFIG` 中明确声明的 `fallback`。当请求模型没有声明 `fallback` 时，运行时仅尝试从当前**已授权逻辑模型目录**中自动识别成对镜像的命名族：至少两个不同命名空间（例如根命名空间与某个带前缀的命名空间）必须包含至少三个完全相同的末段标识，且请求模型属于这些匹配标识。只在请求模型所在命名空间内部选择这些兄弟模型，不跨命名空间跳转。算法不包含任何具体逻辑模型、Provider、Key 或节点名称常量。单一命名空间、孤立模型或不能明确形成镜像的名称均保持单模型行为，避免无限制的模糊匹配。自动回退只运行一轮，各候选均受请求级相同预算与能力验证约束，不回头重新尝试原模型。显式 `fallback: []` 可停止自动推断。

当显式设置了 `fallback` 时，原有 `fallback_mode` 语义保持不变（`one_way`：不回到原模型；`recheck`：第二轮可复查原模型）；没有设置时以反向边决定复查方式。运行时自动推断不会生成第二轮。自动识别出的同族 Air 只可作为请求源向其他同族等级回退，Pro/Max/Ultra 等其他等级绝不自动回退到 Air（包括 Code 命名空间）。这是**无显式配置时的默认方向**；存在当前请求模型的显式 `fallback` 时，完全以配置的候选与顺序为准，显式 `fallback: []` 表示关闭模型族回退。

```json
{
  "alpha": { "policy": "coding", "fallback": ["beta", "gamma"], "fallback_mode": "recheck" },
  "beta": { "policy": "coding", "fallback": ["gamma"] },
  "gamma": { "policy": "coding", "fallback": [] },
  "fast": {
    "policy": "coding",
    "fallback": ["alpha", "beta", "gamma"],
    "fallback_mode": "one_way",
    "fallback_attempt_caps": [3, 1, 1, 1]
  }
}
```

`fallback_attempt_caps` 可选，按 `[请求模型, ...fallback]` 声明每个模型在第一轮的最多尝试次数，必须是正整数数组。未配置时使用通用“先覆盖、再加深”算法；对双向可复查的三模型计划，在六次预算下自然得到 `3/2/1`，单向四模型计划得到 `3/1/1/1`。所有配额仍受统一的 `max_attempts` 上限约束，不能通过配置扩大请求预算。

升级前应检查已有配置：特别是原来只靠 `Air` 名字获得单向回退、或没有反向边却希望复查的模型，需要明确声明 `fallback_mode`。不为旧名称维护隐藏特殊分支。

选择规则：默认先由客户端请求的模型执行。只要它当前可以接单（至少有一个节点未在冷却、熔断或额度耗尽中，且未达到策略的 `max_in_flight` 上限），就始终由它执行。它不可用或忙碌时，在同家族的兄弟模型中选择当前最空闲的一个，即与 P2C 使用同一评分、分数最低者。分数相同时保持上表顺序。上表的顺序只决定同分时的先后，不再是固定的执行顺序。

切换对客户端无感：成功切换时，响应中的 `model` 仍是客户端请求的模型名，客户端不会收到错误或切换提示。只有所有候选都失败时，才返回错误。

所有模型都适用相同的通用推断规则，不内置具体模型或 Provider 的白名单。仅凭相似前后缀不足以建立家族；必须有至少三个跨命名空间重复的末段标识。无法建立镜像家族、能力不兼容、路由不可达或被访问控制禁止的候选不会被派发。该结构推断仍不代表模型质量完全一致，生产使用必须以实际成功率和输出质量回归验证。

`max_attempts` 是请求级的硬上限（`max_attempts` is the request-wide hard ceiling），家族规划绝不会提高它。第一轮家族分配先横向扩展、再纵向加深。兼容家族至多获得一轮有界的第二轮评估，且该轮只能使用同一请求中剩余的预算。

每一轮模型评估都会先执行 Tier 1 → Tier 2 的 native 路由，并在已配置的情况下，对同一有效模型执行受支持的跨协议回退。模型切换绝不会产生新的逻辑 attempt、dispatch、hedge 或墙钟预算。

模型形态的 404 会隔离失败的节点/模型映射。经授权的兼容同级模型仍可能在同一请求预算内被尝试。

家族重试规划感知故障域：配置在同一节点/账号上、并解析为同一上游模型的别名，会共享一个请求内的故障域。该故障域一旦耗尽，便不会再通过别名消耗额外的逻辑 attempt，也不会为未来的请求预留虚假的墙钟逃逸时间；唯一的例外是计划用尽之后的[末位同 key 重试](#末位同-key-重试)。

全部为瞬时失败、且家族有界规划耗尽的情况是可重试的；这意味着请求计划已经用尽，但并不代表部署中的每个账号都已被证实不可用。

## Tier 1: Eligibility → Affinity → P2C（资格 → 亲和 → P2C）

Tier 1 没有独立的 attempt 上限（Tier 1 has no independent attempt cap）。它使用请求级预算、可选的显式逐层上限、当前的可 dispatch 性以及墙钟故障转移预算。

```text
Eligibility（资格）
   ↓
软性会话 Affinity（亲和）
   ↓
P2C 采样
   ↓
有界评分比较
   ↓
实时 inFlight 记录
   ↓
真实上游请求
   ↓
被动 TTFT / 失败状态更新
```

不存在全池延迟排序。模型家族的可用性评估使用与实际派发相同的半开状态转换及资格判断；对同一批合格候选仅计算一次 TTFT 中位数，不改变评分权重或候选顺序。

### Eligibility（资格）

一个 Tier 1 节点必须：

- 为 `tier-1`；
- 匹配 protocol 与 surface；
- 服务于请求的逻辑模型；
- 未被禁用，且不处于活动中的账号/模型/上游模型冷却之中；
- 未被本模型的半开单次探测状态阻塞（同一 key 上其他模型的在途请求不计入）；
- 若运营者明确配置了正数的 `max_in_flight` 上限，则需满足该上限。

热度保护仅用于排序，绝不会把最后一个健康候选变成人为的硬失败。

### 软性会话亲和（Soft session affinity）

客户端可以提供 `x-session-id`（8–128 个字符）。没有该头时，网关使用 Claude Code 自动发送的 `x-claude-code-session-id`：它在整个会话中保持不变，所以同一段对话的各轮请求会倾向同一个 key，更容易命中上游的提示缓存。网关会先对会话 ID 进行哈希，然后再在 `TIER1_AFFINITY` 中存储 Tier 1 的账号绑定。

亲和是评分偏置，而非粘性路由。它不能绕过资格、冷却或健康状态。

读取亲和不会拖慢请求：本 isolate 已经知道的绑定直接使用，超过 5 秒后仍然照用，同时在后台（`waitUntil`）刷新一次，同一会话的并发请求共用这一次读取，所以同一会话的后续请求不再等待 KV；本 isolate 第一次遇到某个会话时，KV 读取最多等待约 50ms，超时就当作没有绑定（这次也不会覆盖它），晚到的结果仍会写入 isolate 缓存供下一个请求使用。已知的绑定在 isolate 内保留 30 分钟（与 KV 的 TTL 一致），“没有绑定”只在 5 秒内可信。KV 读取失败（例如超出每日读取额度）同样视为绑定未知：不偏置、不缓存、不覆盖，因此不会变成每个请求一次写入。能服务该请求的 Tier 1 key 少于两个时没有可选的对象，会话头被忽略，不读也不写 KV。

### P2C 评分

当存在多个候选时，Tier 1 会从中采样两个不同的可用账号，并选择有界评分较低者。评分信号包括：

- 按账号/模型统计的被动 TTFT；
- 最近成功与失败观测得到的成功率，以及带独立样本置信度的输出 token 吞吐；
- 请求体字符数作为请求复杂度的有限代理，以及当前 attempt 剩余墙钟预算；
- 当前的 in-flight 压力；
- 半开恢复状态；
- 软性亲和；
- 对未观测节点的探索；
- provider + 上游模型的多 key 限流热度。

成功率与输出吞吐只作为有界、置信度加权的排序信号。未知观测保持中性；预算余量根据候选 TTFT 与成功请求耗时估计软性调整分数，硬截止时间和候选资格仍由现有请求循环及准入逻辑执行。请求体字符数只用于轻微调整 TTFT 与吞吐权重，不推算 token 数。访问密钥分组名称是授权类别，而非调度器的优先级类别。

### 被动 TTFT

TTFT 仅从真实请求中学习。未知节点仍然可用，并获得有界的探索机会。Tier 1 不运行任何后台延迟探测。

## Tier 1 热度保护

Tier 1 利用可观测的运行时事实分散负载，而非依赖猜测的 provider 额度。

### 实时 in-flight 压力

当前的 in-flight 工作量是一个软性的排序信号：一个 key 上有 n 个在途请求时，它的评分是空闲时的 (n + 1) 倍，类似「延迟 × 在途数」的均衡器。有界的 TTFT 因子仍让更快的 key 分到更多请求，但没有哪个 key 会仅仅因为快就包揽全部流量，而是按速度比例与空闲的同级 key 分担，避免把单个免费 key 打到限流。当没有其他替代时，繁忙的 key 仍然可用。

### provider-model 限流热度

在一个较短的时间窗口内，不同 key 的限流证据会在 isolate 本地按 `(provider, 上游模型)` 进行聚合。它只影响排序：不会产生 provider 级的冷却，也不会移除最后一个健康候选。

若某些 provider 使用非 429 的状态码来表示吞吐限制，当错误响应体明确标识为速率/吞吐配额时，可靠性分类会将其归一化。普通的客户端负载错误保持其客户端错误语义。

### 亲和衰减与 hedge 门控

当实时压力或热度上升时，对亲和的偏好会向中性值衰减。Tier 1 的 hedge 孪生请求属于可选的延迟优化工作，在剩余容量较低时会让位于主流量。

### 刻意的限制

Tier 1 不会增加以下机制：

- 无界成功率奖励或未经观测支持的硬性淘汰；
- 访问分组优先级加权；
- 猜测的动态 provider 并发上限；
- 跨 isolate 的全局协调；
- 额外的容量字段；
- 硬性移除最后一个健康的主候选。

## Tier 2 API Token 兜底

Tier 2 使用独立的 `node-state.ts` 可靠性模型以及既有的选择器。它们可以考虑静态 priority、活动请求负载、健康/熔断状态、冷却与延迟偏好。

Tier 2 不消费 Tier 1 的 TTFT、亲和或 provider-model 热度状态。

它的产品角色保持明确而狭窄：Tier 2 仅使用静态 API Token 付费兜底。在没有实测需求的情况下，不要把 Tier 1 的机制复制到它们之中。

## Attempt 分配

跨 Tier 的分配模型只有一个（There is exactly one cross-tier allocation model）。

`max_attempts` 是请求级的逻辑 attempt 上限（即 request-wide logical-attempt ceiling）。`tier_attempts` 可以显式地限制各个 Tier 的 attempt 数。对于每一轮 model/protocol 评估：

1. 没有可 dispatch 候选的 Tier 分配到零；
2. 首先应用显式的 `tier_attempts` 上限；显式设为零即禁用该 Tier；
3. 在预算允许的前提下，其余可 dispatch 的 Tier 按严格的 Tier 1 → Tier 2 顺序，各分得一次 attempt 的基线；
4. 其余所有剩余 attempt 分配给第一个可调整的、可 dispatch 的 Tier。

候选数量只影响**Tier 内部**的选择，绝不会把请求预算从更高的 Tier 上重新分配走。

当前 schema 中不存在 `budget_split`、加权分配或其他跨 Tier 预算模式（There is no `budget_split`, weighted allocation, or alternate cross-tier budget mode in the current schema）。

模型家族回退与协议回退共享同一个硬性的 `max_attempts` 与墙钟边界。

### 末位同 key 重试

同一请求内，每个节点在一次失败后默认被排除。只配一个 Tier 1 key 时，这意味着 `max_attempts` 形同虚设：一次偶发的 5xx 就会直接变成 502。因此在整个请求计划（native、协议回退、模型家族）都已用尽之后，网关会对**最近一次 Tier 1 瞬时失败**的那个 key 再重试**一次**。条件全部满足才会触发：

- 失败类别是 `server`、`network`、`headers_timeout`、`first_event_timeout` 或 `stream_interrupted`，且发生在 native attempt 上（不是协议转换后的 attempt）；
- 仍有未用完的逻辑 attempt（`max_attempts` 仍是硬上限）；
- 剩余墙钟预算长于那次失败本身花掉的时间；
- 该 key 仍可调度（例如熔断已打开时不会重试）。

429、401/403、400 等客户端错误永远不会触发这次重试。每个请求最多重试一次。

## 故障转移预算

`AIG_FAILOVER_BUDGET_MS` 限制整个请求的墙钟时间；默认值为 60 秒。协议回退与模型家族回退都不会获得新的时钟。

attempt 分配器会为后续的请求计划机会保留有界的逃逸时间，而不是把整个预算平均分配。存活的候选与可达的兼容家族轮次都参与该保留时间的计算。已知的重复故障域会从未来的保留规划中剔除。

家族切换时的沉默上游：对于流式请求，在仍有未尝试过的兄弟模型时，每一跳的响应头等待与首个有效输出等待最多 45 秒；超过即中止并切到下一个最空闲的模型。最后一个未尝试过的模型的响应头等待不再受 `headers_timeout_ms` 限制，只受剩余的请求预算约束。非流式请求不受该上限影响：其响应头在生成完成前不会发出，因此等待窗口仍是整个尝试窗口。

每一次物理 dispatch 都会获得一个绝对的 attempt 截止时间。Header 等待、首个有意义的输出、响应组装以及有界的非 2xx 诊断响应体读取，都在该截止时间之内完成。hedge 孪生请求继承主逻辑 attempt 的截止时间。

## Hedge

当当前的逻辑 attempt 在配置的延迟之前仍未提交时，反应式 hedge 会启动一个孪生请求。`AIG_HEDGE_DELAY_MS` 默认为 3 秒；设为 0 则禁用。

3 秒只是短对话的下限。大提示词（见[可靠性模型](reliability-model.md#随请求体大小自适应)）或 TTFT 本来就很长的主节点，几乎每个请求都会超过 3 秒，导致每次都对第二个 key 重复发送：上游负载翻倍，限流余量被健康的请求白白消耗，反过来推高 429。因此未显式配置延迟时，内置延迟会取以下各项的最大值：主节点 TTFT EWMA 的 2 倍、请求体大小余量，以及非流式回复的 10 秒下限，其中自适应部分上限 20 秒。运营者通过 `AIG_HEDGE_DELAY_MS` 或策略 `hedge.delay_ms` 显式设置的延迟按原值使用，不做自适应。

- 孪生请求属于同一个逻辑 attempt；
- 它消耗一次物理 dispatch，但不消耗另一个逻辑 attempt 名额；
- 它使用与主请求相同的 protocol 与 surface；
- 在对端已提交后被取消的失败方属于中性结果；
- 真实的超时/服务端失败仍计为真正的失败；
- Tier 1 的孪生请求还需通过剩余容量门控。

## 容量信号

节点级配置的 RPM/并发限制不属于 schema。活动路由使用：

- 实时 in-flight 压力；
- 真实的限流证据与 `Retry-After`；
- provider-model 多 key 热度；
- 熔断状态与计入的瞬时失败；
- 被动 TTFT；
- 仅当运营者明确掌握真实账号契约时，才使用显式的正数 `max_in_flight`。

`AIG_ACCESS_KEY_RPM` 是独立的，用于保护客户端访问密钥；它并不代表 Provider/节点的容量配置。

失败分类、冷却、恢复与流生命周期的归属，请参阅[可靠性模型](reliability-model.md)。

## 共享凭据节点

节点 `key_group` 是运营者显式声明的可选非敏感标识。它只影响实际同一 tier/provider/base_url 下的额度故障域，不取代现有 `Tier + node id` 的 Secret 绑定；不同组不交叉冷却。未声明时与此前完全一致。真实上游模型和协议仍按现有模型映射与节点 surface 选择，组名绝不代表模型能力或额外配额。

`quota_group` 与 `physical_model_quota_groups` 是独立的额度域声明：前者可明确多个不同凭据共享账号额度，后者可为物理模型指定额度域。只有运营者能依据 Provider 契约确认时才配置；相同标识仅在同一 tier/provider/base URL 范围内共享额度预留。未配置时不依据 Key 名称、模型名称或相似配置推测额度关系。
