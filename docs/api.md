# API

网关地址按客户端协议区分：OpenAI 兼容客户端使用 `https://<host>/v1`，Anthropic 兼容客户端使用 `https://<host>`。所有非公开接口都要求提供对应分组的网关访问密钥；客户端使用当前模型目录中的逻辑模型 ID，上游原始模型名由配置映射决定。

## 接口

| 协议 | 路径 | 说明 |
| --- | --- | --- |
| OpenAI Chat Completions | `POST /v1/chat/completions` | 支持流式与非流式、工具调用 |
| OpenAI Responses | `POST /v1/responses` | 支持流式事件、工具与推理意图 |
| Anthropic Messages | `POST /v1/messages` | 原生透传为主；支持 `count_tokens` |
| 模型目录 | `GET /v1/models` | 仅返回当前访问密钥获准的逻辑模型 |
| 公开就绪 | `GET /health/ready` | 返回 `build`、`status`、`ready`、`degraded`，无需密钥 |
| 诊断 | `GET /health`、`GET /metrics` | 默认仅 MAX、ULTRA 分组可读 |
| 仪表盘 | `GET /`、`/readme-status.svg` | 默认公开，可关闭 |

## 兼容边界

- 请求参数按表面协议规范化；未知字段在转换边界失败关闭，不静默丢弃。
- 跨协议回退只在网关内处理；上游请求始终使用物理模型 ID。
- 三个协议 surface 两两互转，转换与原始请求共享 attempt 和墙钟预算；转换诊断仅含分类信息。
- 流式响应保持原生事件生命周期：`[DONE]`、`message_stop` 等终止标记必须完整；首事件超时或不完整终止按失败分类结算。
- 工具调用在多协议间按能力映射；无法无损转换时跳过回退，不返回伪造成功。
- 图片输入仅对声明原生视觉能力或显式配置 `perception_model` 的逻辑模型开放。委派模型收到图片时由 Perception Center 使用配置的多模态逻辑模型处理；访问密钥需同时获准源模型和委派目标。纯文本请求仍走原模型，图片请求不会把图片发送给纯文本 Provider。图片生成必须显式启用，可能产生上游费用。
- 请求取消会终止上游读取并释放已取得的并发槽位；取消后不再执行缓存填充。

## 推理意图

没有思考等级、`default`、`auto` 统一表达「以 High 为目标」；客户端显式 Low/Medium/High/Max/Off 优先。该意图不对所有物理节点承诺同等能力。

- 网关不因 High 减少候选、过滤回退或增加重试，经受保护内部合同传递意图。
- 节点未声明 `reasoning` 时保留原生请求；声明后由执行中心注入对应协议参数。
- `budget` 模式只在有足够输出预算时启用，不自动抬高 `max_tokens`。
- 显式 Off 作为独立意图转发；客户端不能把 Off 与缺省编码成相同请求。
- `GET /v1/models` 暴露 `reasoning_policy`、`reasoningEfforts`、`reasoning_efforts`，反映可请求范围而非所有节点的原生保证。

## 错误与重试

客户端应读取网关错误元数据与 `Retry-After`，不要仅按 503/504 判断重试。同一逻辑步骤的客户端重试最多一次，并复用 `x-gateway-deadline-ms`。网关内部重试、回退与 hedge 不向客户端暴露。

Cloudflare 的 1102 资源错误可能绕过 Worker 错误处理器；客户端需要单独识别并停止原样重试。

详细的配置与变量语义见 [configuration.md](configuration.md)，部署与就绪验证见 [deployment.md](deployment.md)。
