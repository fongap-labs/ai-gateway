# 架构

AI Gateway 是部署在 Cloudflare Workers 上的私有 AI API 网关。公开 Gateway 只做鉴权、准入、路由、调度、重试、状态与响应交付；真实 Provider 请求由三个私有能力中心执行。Gateway 不持有上游 Provider 凭据。

## 部署边界

| 组件 | 职责 | 边界 |
| --- | --- | --- |
| Gateway | 鉴权、模型授权、路由、预算、冷却、协议转换、错误与成功结算 | 公开入口；仅通过内部 Service Binding 调用能力中心 |
| Inference Center | 文本推理的凭据绑定、Provider 请求与协议转换 | 私有；持有 Tier 1/2 文本节点凭据 |
| Perception Center | 图像识别输入 | 私有；处理原生视觉模型与显式委派目标 |
| Generation Center | 图片生成 | 私有；单独授权，可能产生上游费用 |
| Operations | 用量聚合与保留 | Gateway `scheduled` 入口；无独立 Worker、无 Provider 凭据 |

所有中心通过 Service Binding 与内部认证密钥通信；客户端 Authorization 与 Cookie 绝不转发到上游。三个中心各自只接收本中心需要的凭据分片。

## 两层容量

请求顺序固定为 Tier 1 → Tier 2，不存在隐式第三层。

- Tier 1：免费或实际上免费的 API Key 池。通过 P2C、被动 TTFT、软会话亲和、热度整形、429/配额恢复与有界对冲维持可用性；不使用静态节点 priority 做评分。
- Tier 2：静态付费 API Token 池，作为最终兜底。按优先级、健康、冷却与负载选择。不接入会员 OAuth 或订阅 Token。

逻辑 attempt、物理 dispatch、hedge 与协议回退共享同一请求级尝试上限和绝对墙钟预算。响应首个有意义输出提交后不再透明切换上游；流式中断按既有失败分类结算，不伪造成功。

## 请求流程

1. Gateway 校验访问密钥与逻辑模型权限，读取节点元数据和全局模型目录。
2. 在预算内优先选择 Tier 1 节点；不可用时才进入 Tier 2。
3. 纯文本请求经 Inference Center 执行；图像请求可由原生视觉模型处理，也可由逻辑模型显式配置 `perception_model` 后委派给 Perception Center，再由源文本模型组织最终答复；视觉候选依据观测延迟与可用性动态选择。图片生成经 Generation Center 单次执行，再由源文本模型组织最终答复。
4. Gateway 统一结算成功、SSE 生命周期与失败终态，并负责 Token 用量归一化。
5. D1 用量与 Analytics Engine 仅用于观测，不参与路由决策。

流式 TTFT 从 Gateway 收到逻辑请求开始，计至首个符合外部协议的有效输出；成功重试保留前序等待时间。Provider 尝试事件中的 `ttft_ms` 是单次尝试耗时，非流式完整响应不计入持久化 TTFT 分布。Tier 1 进程内路由评分保留既有 object-ready 延迟样本；该样本只供路由与对冲决策使用，不写入逻辑 TTFT 分布。

## 协议与流

OpenAI Chat Completions、OpenAI Responses 与 Anthropic Messages 是有效外部接口。三个协议 surface 通过规范化 IR 矩阵两两互转，无链式多跳；hedge 孪生请求不跨协议。内置回退链：

```json
{
  "anthropic:messages": ["openai:chat_completions", "openai:responses"],
  "openai:chat_completions": ["anthropic:messages", "openai:responses"],
  "openai:responses": ["anthropic:messages", "openai:chat_completions"]
}
```

诊断信息必须分类化且不含请求体、提示词、Schema、凭据或客户端工具名。原生请求未修改时直接透传原始 JSON 文本，避免重复序列化。

## 可靠性状态

- 429 分类：短期窗口使用封顶 5 分钟的阶梯；长期配额使用 5m→30m 阶梯并整 Key 冷却；明确的 `Retry-After` 受上限约束，超过上限后由单次恢复探测确认。
- 401 使用长冷却；Tier 1 的 403 先走 0→60s→10m 的模型级阶梯。
- 冷却与健康状态在实例内有界共享；实例重启或绑定失败时退化为本地状态，主链路仍可用。
- 自适应并发租约按 isolate、provider、凭据域、节点与模型范围跟踪，所有成功、失败、取消、hedge 与重试结束路径必须幂等释放。软上限只能由真实限流或持续延迟压力收缩，并在恢复窗口后逐步增加。
- 热度整形只做软性选择调整；硬准入仍由并发、RPM 与冷却规则控制。成功率不作为正向路由奖励。

## 双语言热路径

默认生产链路使用 Rust + TypeScript 混合架构：

- Rust/WASM 负责 5xx 分类、重试预算、SSE 批量扫描与增量扫描、ASCII 单次解码标记。共享线性内存批量边界在这些字节级扫描上实测约 2.7 倍收益。
- TypeScript 负责路由、调度、协议转换、状态机与平台 I/O。429 状态机、Guard SSE 扫描器、并发控制与对象级转换经实测迁移 Rust 无收益或更慢，保留 TypeScript 实现。

已验证的反直觉实现必须保留：SSE 预解码 tail 与序列跟踪共享一次 UTF-8 解码；改为纯字节路径会对同一批字节解码两次。历史行解析路径仅作为无法找到事件边界时的有界超限保护。

## 源码职责

- `apps/gateway`：公开入口、策略、调度、尝试、错误与成功响应。
- `apps/inference`、`apps/perception`、`apps/generation`：私有执行与协议转换。
- `operations/`：定时统计维护。
- `packages/contracts`、`packages/transport`：中立契约与传输原语。
- `src/`、`packages/*` 的其他模块：共享配置、可靠性、用量与协议核心；当前仅维护一套契约，不通过兼容层恢复已退役行为。

## 不变式

- `Tier = 1 | 2`，`TIER_ORDER = [1, 2]`；节点必须显式声明 `base_url` 与物理模型映射，节点 JSON 不含凭据。
- `/oauth/*` 固定拒绝；不保留会员 Token 存储、刷新或订阅适配器。
- 发布标识是 Git commit SHA，由 `/health/ready` 公开；项目发布编号由人工管理。
- 历史 D1 迁移文件不可变，以维护 schema 重放一致性；不等于保留订阅运行时代码。
- 架构变更只能通过中央 CI、安全、治理与独立应用构建验证进入 `main`。

## 仓库文档范本

本仓库的文档结构可直接复用：一个事实只写在一处，其他文件直接链接到它，不经过第三方中转。

| 规则 | ❌ 反例 | ✅ 正例 |
| --- | --- | --- |
| 根文件用标准名 | `SAFETY.md`、`README_ZH.md` | `SECURITY.md`、`README.md` |
| 文档扁平且唯一 | `docs/operations/configuration.md` 与 `docs/configuration.md` 并存 | 只有 `docs/configuration.md` |
| 引用不超过一跳 | README → architecture.md → configuration.md | README → configuration.md |
| 工具配置随工具发现 | Wrangler 变体散在根目录 | `config/wrangler/` 收编变体，根只留 `wrangler.jsonc` |
| 100 字能说清不写 120 字 | 三段话重复同一结论 | 一句结论加一张表 |

四份权威文档各管一域：`architecture.md` 管运作，`configuration.md` 管变量与绑定，`api.md` 管接口，`deployment.md` 管部署与运维。脚本引用这些路径时必须指向现存文件，由 `npm run check:docs` 校验。
