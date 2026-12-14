# 架构概览

AI Gateway 采用小内核、独立能力中心和两层额度调度。Gateway 只负责鉴权、准入、路由、重试、状态与响应交付；真实 Provider 请求由私有 Inference、Perception、Generation Center 执行。各中心共享协议契约，不共享运行时密钥。最终工程体系为 Rust + TypeScript 双语言：TypeScript 负责控制面与私有中心，Rust 负责性能敏感热路径，详见[双语言工程体系](dual-language-architecture.md)。

## 设计目标

- 统一 OpenAI Chat / Responses 与 Anthropic Messages 入口；保持物理上游执行与逻辑尝试、Hedge 及响应交付解耦。
- 能力清晰分层：Gateway（策略）→ Inference / Perception / Generation（执行）；Operations 由 Gateway 的 `scheduled` 入口执行统计维护。
- 遵循失败关闭：旧三层配置、会员 OAuth 节点、过时权限和未迁移的额度预算不得被静默忽略。
- 不将 Provider Token 放入公开 Gateway 的配置解析器、日志或客户端回复。

## Tier 角色

| 层级 | 唯一职责 | 节点选择 |
| --- | --- | --- |
| Tier 1 | 免费 API Key 额度池，优先消费 | P2C、TTFT、软亲和、额度/429 恢复 |
| Tier 2 | API Token 额度池，最终兜底 | 优先级、健康、冷却、请求负载与 LRU |

请求顺序固定为 **Tier 1 → Tier 2**。重试与对冲均服从请求总预算及当前协议、模型资格约束，不允许增加物理请求预算。Tier 2 的凭据来自静态 `AIG_TIER2_CREDENTIALS_*` Secrets，不使用会员登录、OAuth Token、订阅刷新或第三层兼容路由。

## 请求流程

1. 公开 Gateway 验证访问密钥和逻辑模型权限；读取节点元数据与全局模型目录。
2. 先尝试免费 Tier 1，满足超时、配额、冷却和剩余预算约束后才前往 Tier 2。
3. 纯文本请求由 Gateway 通过受保护的 Inference Service Binding 发送执行票据；含图像的请求只有在模型目录显式标记 `vision:true` 且 Provider Profile 声明图像输入后，才通过独立 Perception Service Binding 执行。图片生成使用 Generation。
4. Gateway 负责成功结果、流式 SSE 和失败终态的统一结算。客户端响应开始后禁止透明切换。
5. D1 用量统计与 Analytics Engine 只是观测，不得改变上游请求归属。

## 模块职责

- `apps/gateway`：认证、路由、节点选择、Hedge、限流、预算、错误与成功响应。
- `apps/inference`：凭据绑定、Provider HTTP 请求、矩阵转换和推理响应。
- `apps/perception` 与 `src/perception`：已有 Chat / Responses / Messages 图像输入的私有执行入口；共享执行合同、预算和用量路径，不实现 OCR/audio/video 专用处理。
- `apps/generation`：图像能力检查、物理生成与结果归一化。
- `operations/`：Gateway `scheduled` 使用的定时统计维护模块；共享默认 Worker 的 `TOKEN_STATS_DB`，没有独立部署入口，也不持有 Provider 凭据。
- `packages/contracts` 与 `packages/transport`：中立协议契约和传输原语，不持有会员订阅执行路径。
- `src/config`、`src/reliability`：逐步收敛的兼容核心与共享可靠性状态；不通过兼容层恢复 OAuth 实现。

## 源码与生产部署状态

本页描述仓库内的当前实现与部署合同。默认 Gateway Worker 已包含 Rust WASM 可靠性核心；用户可按[部署文档](../operations/deployment.md)使用现有部署入口发布。源码验证不代表线上已部署。Cloudflare CPU、内存、TTFT 与流量收益在实际部署观测前均为未测量，不作为源码交付条件。

## 当前不变式

- `Tier = 1 | 2`，`TIER_ORDER = [1, 2]`。旧 Tier 3 配置不得静默失效，旧 Tier 2 会员节点不得进入新 API Token 池。
- 所有新节点需显式 `base_url`、模型映射及私有中心静态凭据。账号级 JSON 不得含 Secret 或声明协议/surface。
- `/oauth/*` 固定拒绝；不保留旧会员 Token 存储、刷新、Provider OAuth 配置或隐藏启用开关。
- 对旧订阅配置只做迁移识别和拒绝，不自动清除旧 Cloudflare Secrets 或历史 D1 记录。
- 架构变更只能通过中央 CI、安全、治理和独立应用构建验证进入 `main`，不能为通过测试而放宽门禁。

## 配置权威来源

节点配置来自 `AIG_TIER{1,2}_NODES_XX`，其私有凭据来自 `AIG_TIER{1,2}_CREDENTIALS_XX`。逻辑模型、策略与协议后备来自单一配置加载器；旧 `tier3` 重试预算和对冲目标必须显式迁移。仍使用旧配置的运营者可参考[配置文档](../operations/configuration.md)生成本地迁移报告。

## 稳定期

Rust WASM 负责生产链路中的 5xx 分类与重试预算计算；TypeScript 保留路由策略、协议转换、流式响应和平台 I/O。已有 API、节点配置、D1 schema 与客户端行为保持兼容。Cloudflare 部署由运营者使用现有部署入口执行，线上 CPU、内存与真实性能收益在部署后测量。

## 持久化边界

D1 用量/缓存与历史订阅 SQL 迁移属于不同的数据生命周期。历史迁移文件必须保持不可变以维护数据库重放一致性；不意味着保留会员代理的运行时代码。未来任何清理 SQL 或 Secret 删除均需单独评估、备份及批准。
