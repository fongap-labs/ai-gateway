<div align="center">

<img src="resources/brand/ai-gateway-logo-256x256.png" width="112" alt="AI Gateway 标志">

# AI Gateway

**面向个人、家庭及可信小团队的自托管 AI API 网关。**

统一接入 · 集中调度 · 可靠执行 · 凭据隔离 · 运行观测

<!-- README badges: generated centrally at fongap-labs/action-worker/governance/readme-badges. Do not edit colors locally. -->
[![CI](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Ffongap-labs%2Faction-worker%2Faw-state%2Fbadges%2Fv1%2Fai-gateway%2Fmain%2Fci.yml.json)](https://github.com/fongap-labs/ai-gateway/actions/workflows/ci.yml) [![License](https://img.shields.io/badge/License-MIT-005A9C?style=flat-square&labelColor=15171B)](LICENSE)

[项目定位](#项目定位) · [核心能力](#核心能力) · [系统架构](#系统架构) · [快速接入](#快速接入) · [项目治理](#项目治理)

</div>

## 项目定位

AI Gateway 基于 Cloudflare Workers，将多个模型提供方与容量整合到统一的 OpenAI / Anthropic 兼容入口。客户端仅持有网关访问密钥，网关集中调度请求，上游凭据由私有能力中心隔离管理。

本项目不提供公共 API 转售、多租户隔离、计费及企业级权限管理。通用工程治理由 [Action Worker](https://github.com/fongap-labs/action-worker) 负责，不属于网关运行时。

## 核心能力

| 能力 | 当前职责 |
| :--- | :--- |
| 协议兼容 | 支持 OpenAI Chat Completions、Responses、Anthropic Messages，按规范化 IR 矩阵直接转换；不支持无损转换时跳过回退。 |
| 模型管理 | 客户端使用逻辑模型 ID，上游使用物理模型 ID；`AIR`、`PRO`、`MAX`、`ULTRA`、`AGENT` 五组密钥各自限定模型允许列表。 |
| 容量调度 | 固定 Tier 1 免费或实际上免费的 API Key → Tier 2 付费 API Token；没有第三层，不接入会员 OAuth 或订阅 Token。 |
| 可靠执行 | 有界重试、冷却、对冲请求、模型与协议回退共享请求级预算；流式首个有效输出提交后不再透明切换上游。 |
| 安全隔离 | Gateway 处理鉴权与准入，Service Binding + 内部认证调用私有中心；客户端 Authorization、Cookie 不转发至上游。 |
| 运行观测 | 公开就绪检查、受权健康诊断与指标、可配置仪表盘；可选 D1 / Analytics Engine 用量与尝试证据，不参与路由决策。 |

图像输入仅对显式声明视觉能力且节点支持的模型开放；图片生成需显式启用，可能产生上游费用。详细兼容性、错误和推理意图见 [API 文档](docs/api.md)。

## 系统架构

<div align="center">
<img src="docs/assets/architecture.svg" width="680" alt="AI Gateway 当前架构：客户端经兼容协议进入公开网关，网关调度请求，以 Service Binding 和内部认证调用三个私有能力中心；能力中心使用对应 Tier 1 或 Tier 2 上游凭据；运行观测与定时维护在网关边界内，Action Worker 独立负责工程治理。">
</div>

公开 Gateway（TypeScript + Rust/WASM）承载协议处理、路由、调度、预算与响应结算，不持有上游 Provider 凭据。真实 Provider 请求由 Inference、Perception、Generation 三个独立私有 Worker 执行，各自仅接收所需的凭据分片。Operations 使用 Gateway 的定时入口，并非独立 Worker。协议模块可独立构建，当前生产部署清单不部署独立 Protocol Center；转换能力在现有链路内实现。详见[架构文档](docs/architecture.md)。

## 快速接入

1. **配置**：准备 Node.js `24.24.0`、Cloudflare 账户、至少一个上游节点及对应静态凭据、HTTPS 入口。复制 [.dev.vars.example](.dev.vars.example) 为本地 `.dev.vars`，参考[节点示例](config/tier1-nodes.example.json)与 [Wrangler 覆盖示例](config/wrangler/wrangler.user.jsonc.example)，按[配置文档](docs/configuration.md)配置访问密钥、节点及私有中心凭据分片。真实凭据不得提交 Git。
2. **部署**：本地开发与验证参见下列命令；生产部署由授权运营者在 Action Worker 以精确的 `main` commit SHA 启动，先发布三个私有中心，再发布 Gateway。合并不自动部署；以 `GET /health/ready` 返回的就绪状态及构建 SHA 验收，详见[部署文档](docs/deployment.md)。
3. **接入**：OpenAI 兼容客户端使用 `https://<host>/v1`，Anthropic 兼容客户端使用 `https://<host>`，填入相应分组访问密钥；调用 `GET /v1/models` 获取当前授权的逻辑模型。请求示例、协议路径与限制见 [API 文档](docs/api.md)。

```sh
npm ci
npm run validate:merge
npm run check:deploy
npm run dev
```

`check:deploy` 为本地 dry-run 构建验证，不发布生产。单独 Gateway 的本地启动不代表三个实际私有服务均已配置或就绪。

## 项目治理

| 分类 | 入口 |
| :--- | :--- |
| 工程规范 | [Action Worker 共用治理](https://github.com/fongap-labs/action-worker/blob/main/docs/01_SHARED_GOVERNANCE.md) · [中央 README 规范](https://github.com/fongap-labs/action-worker/blob/main/governance/readme/README.md) · [贡献规范](.github/CONTRIBUTING.md) |
| 架构与开发 | [系统架构](docs/architecture.md) · [开发约定](AGENTS.md) |
| 配置与接入 | [配置](docs/configuration.md) · [API](docs/api.md) · [部署与运维](docs/deployment.md) |
| 安全与版本 | [安全策略与私密报告](SECURITY.md) · [变更记录](CHANGELOG.md) |

本项目采用 MIT 开源许可证，详见 [LICENSE](LICENSE)。
