<div align="center">

# AI Gateway

**基于 Cloudflare Workers 的自托管 AI API 网关，将多个模型提供方、密钥和额度汇聚为统一的 OpenAI / Anthropic 兼容入口。**

[![CI 状态](https://img.shields.io/github/actions/workflow/status/fongap-labs/ai-gateway/ci.yml?branch=main&label=CI&style=flat-square&labelColor=1D3F45)](https://github.com/fongap-labs/ai-gateway/actions/workflows/ci.yml)
[![许可证](https://img.shields.io/github/license/fongap-labs/ai-gateway?label=许可证&style=flat-square&labelColor=1D3F45&color=0f5d53)](LICENSE)
![Cloudflare Workers 运行平台](https://img.shields.io/badge/Cloudflare-Workers-0f5d53?style=flat-square&logo=cloudflare&logoColor=ffffff&labelColor=1D3F45)

[快速开始](#快速开始) · [配置](docs/configuration.md) · [API](docs/api.md) · [部署](docs/deployment.md) · [架构](docs/architecture.md) · [安全](SECURITY.md)

</div>

## 定位

面向个人、家庭和可信小团队的私有网关：客户端只持有网关访问密钥，上游 Provider 凭据保留在私有能力中心。它不是公共转售服务，不提供多租户、计费或企业级权限管理，也不等于零成本。

## 核心能力

| 能力 | 当前实现 |
| --- | --- |
| 统一接口 | OpenAI Chat Completions、Responses 与 Anthropic Messages；按需协议转换 |
| 分层调度 | Tier 1 免费 API Key → Tier 2 付费 API Token，无隐式第三层 |
| 故障恢复 | 有界重试、冷却、模型/协议回退与对冲；输出开始后不透明切换上游 |
| 权限隔离 | AIR、PRO、MAX、ULTRA、AGENT 五组独立密钥与模型允许列表 |
| 运行观测 | 健康检查、指标、仪表盘及可选 D1/Analytics Engine 用量统计 |

公开 Gateway 通过内部 Service Binding 调用私有的 Inference、Perception、Generation 中心；Operations 由 Gateway 的 `scheduled` 入口执行。默认入口已打包 Rust WASM 可靠性核心；线上 CPU、内存与真实性能收益须部署后测量，源码验证不代表线上结果。

## 快速开始

需要 Node.js **26.13.1**、Cloudflare 账户、可用上游节点和 HTTPS 域名。

```bash
git clone https://github.com/fongap-labs/ai-gateway.git
cd ai-gateway
npm ci
npm run cf:login
```

1. 参考 [节点示例](config/tier1-nodes.example.json) 准备节点 JSON，不含密钥。
2. 参考 [本地配置示例](wrangler.user.jsonc.example) 创建不提交到 Git 的 `wrangler.user.jsonc`，配置 Worker、亲和 KV 及按需的 D1/域名。
3. 配置 `AIG_TIER{1,2}_NODES_01`、对应凭据 Secret，以及至少一组 `AIG_ACCESS_KEY_<GROUP>` 与 `AIG_ACCESS_MODELS_<GROUP>`。Config 与 Secret 分片后缀独立，按 Tier + 节点 ID 绑定。
4. 按[配置文档](docs/configuration.md)完成变量、密钥与绑定。

```bash
npm run config:check -- --tier1 ./my-nodes.json --secrets ./my-secrets.json
npm run deploy
```

`config:check` 只校验本地文件，不上传配置。`.github/deploy.json` 当前关闭自动部署，生产发布由运营者按精确 SHA 通过 Action Worker 执行，详见[部署文档](docs/deployment.md)。

## 接入与验证

| 客户端协议 | 网关地址 | 请求入口 |
| --- | --- | --- |
| OpenAI 兼容 | `https://your-gateway.example/v1` | `/chat/completions`、`/responses`、`/models` |
| Anthropic 兼容 | `https://your-gateway.example` | `/v1/messages`、`/v1/messages/count_tokens` |

```bash
curl https://your-gateway.example/health/ready
curl -H "Authorization: Bearer YOUR_MAX_OR_ULTRA_KEY" https://your-gateway.example/health
curl -H "Authorization: Bearer YOUR_GATEWAY_KEY" https://your-gateway.example/v1/models
```

`/health/ready` 公开构建 SHA、就绪与降级状态。`/health`、`/metrics` 和 `/v1/models` 需要在请求中提供对应分组的网关访问密钥头；详细端点默认仅 MAX、ULTRA 可读。客户端使用逻辑模型 ID，不直接使用上游原始名。接口、流式事件与错误语义见 [API 文档](docs/api.md)。

真实上游验收不能只依赖中央 CI：先核对 `/health/ready` 的 SHA，再在受控环境运行真实请求脚本。图片生成必须显式 `--run-image`，可能产生费用：

```bash
node scripts/check-live-gateway-capabilities.ts --url https://your-gateway.example --chat-model YOUR_LOGICAL_TEXT_MODEL
```

## 安全边界

上游凭据和网关访问密钥只放 Secrets，不写入仓库、节点 JSON 或 URL。客户端 Authorization 与 Cookie 不转发上游；上游默认要求 HTTPS。仪表盘 `/` 与 `/readme-status.svg` 默认公开，可设 `AIG_PUBLIC_DASHBOARD=false` 关闭。Tier 2 只使用静态付费 API Token，不使用会员 OAuth。

## 文档

| 内容 | 文档 |
| --- | --- |
| 当前架构、设计决策与保留原因 | [architecture.md](docs/architecture.md) |
| 配置、变量名与绑定 | [configuration.md](docs/configuration.md) |
| 接口、协议兼容与错误 | [api.md](docs/api.md) |
| 构建、部署、预算与故障排查 | [deployment.md](docs/deployment.md) |
| 安全政策 | [SECURITY.md](SECURITY.md) |
| 版本变化 | [CHANGELOG.md](CHANGELOG.md) |

项目发布编号由人工管理；通用工程治理见 [Action Worker](https://github.com/fongap-labs/action-worker)。

## 许可证

本项目以 [MIT 许可证](LICENSE) 发布；第三方组件遵循各自许可。
