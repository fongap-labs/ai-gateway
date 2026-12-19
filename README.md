<div align="center">

# AI Gateway

**面向个人、家庭与可信小团队的自托管 AI API 网关，将多个模型提供方、API 密钥与额度整合为一个稳定的 OpenAI / Anthropic 兼容入口。**

<!-- README badges: generated centrally at fongap-labs/action-worker/governance/readme-badges. Do not edit colors locally. -->
[![CI](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Ffongap-labs%2Faction-worker%2Faw-state%2Fbadges%2Fv1%2Fai-gateway%2Fmain%2Fci.yml.json)](https://github.com/fongap-labs/ai-gateway/actions/workflows/ci.yml) [![License](https://img.shields.io/badge/License-MIT-376D9C?style=flat-square&labelColor=19283E)](LICENSE)

[快速开始](#快速开始) · [系统架构](#系统架构) · [文档导航](#文档导航) · [安全策略](SECURITY.md)

</div>

## 项目定位

本项目是面向个人、家庭和可信小团队的私有 AI API 网关。客户端只持有网关访问密钥，上游 Provider 凭据由三个私有能力中心持有；本项目不是公共转售服务，不提供多租户隔离、计费或企业级权限管理。通用治理与发布规范以 [Action Worker](https://github.com/fongap-labs/action-worker) 为权威，本仓库只维护网关实现、配置示例与权威文档。

| 职责 | 原则 |
|---|---|
| 统一协议入口 | 提供 OpenAI Chat Completions、Responses 与 Anthropic Messages 兼容接口，按需转换协议并使用逻辑模型 ID。 |
| 两层容量调度 | 固定 Tier 1 免费 API Key → Tier 2 付费 API Token，不存在隐式第三层。 |
| 故障恢复 | 提供有界重试、冷却、模型与协议回退及对冲请求；首个有意义输出提交后不透明切换上游。 |
| 凭据隔离 | Gateway 不持有上游 Provider 凭据，仅通过 Service Binding 与内部认证调用私有能力中心。 |
| 权限边界 | `AIR`、`PRO`、`MAX`、`ULTRA`、`AGENT` 五组访问密钥各自拥有独立的模型允许列表。 |
| 运行观测 | 提供健康检查、指标、仪表盘，以及可选的 D1 / Analytics Engine 用量统计。 |

## 系统架构

```mermaid
flowchart LR
    Client["客户端<br/>OpenAI / Anthropic SDK"] --> Gateway["Gateway（公开入口）<br/>鉴权 · 准入 · 路由 · 调度 · 重试 · 结算"]

    subgraph Private["私有信任边界（Service Binding + 内部认证）"]
        Inference["Inference Center<br/>文本推理"]
        Perception["Perception Center<br/>图像识别"]
        Generation["Generation Center<br/>图片生成"]
    end

    Gateway --> Inference
    Gateway --> Perception
    Gateway --> Generation

    Inference --> Providers["上游 Provider<br/>Tier 1 免费 Key → Tier 2 付费 Token"]
    Perception --> Providers
    Generation --> Providers
```

详细说明见[系统架构文档](docs/architecture.md)。

## 快速开始

### 开始使用

1. 准备 Node.js **26.13.1**、Cloudflare 账户、至少一个上游节点及其 API Key，以及 HTTPS 入口（可使用 `workers.dev` 子域名或自定义域名）。
2. 复制 [.dev.vars.example](.dev.vars.example) 为 `.dev.vars`，参考[节点示例](config/tier1-nodes.example.json)与[本地配置示例](config/wrangler/wrangler.user.jsonc.example)，按[配置文档](docs/configuration.md)填写访问密钥、节点定义与凭据分片。
3. 运行 `npm run dev` 并在本地验证 `/health/ready`；生产发布由运营者按精确 commit SHA 通过 Action Worker 执行，详见[部署文档](docs/deployment.md)。客户端按 [API 文档](docs/api.md) 使用逻辑模型 ID 接入 OpenAI / Anthropic SDK。

### 本地开发

```sh
npm ci
npm run validate:merge
```

本地启动使用 `npm run dev`。更多说明见[贡献指南](.github/CONTRIBUTING.md)与[部署文档](docs/deployment.md)。

## 目录结构

| 路径 | 用途 |
|---|---|
| `apps/` | 公开 Gateway 与 Inference / Perception / Generation / Protocol 应用 |
| `operations/` | 定时用量统计与数据保留 |
| `packages/` | 共享契约、传输层与协议核心 |
| `src/` | 共享配置、可靠性、用量统计与协议模块 |
| `rust/` | Rust WASM 可靠性核心 |
| `docs/` | 架构、配置、API 与部署四份权威文档 |
| `config/` | 节点、策略、模型、访问密钥与 Wrangler 示例 |
| `migrations/` | D1 数据库迁移 |
| `scripts/` | 校验、构建与运维脚本 |

## 文档导航

| 分类 | 入口 |
|---|---|
| 规则与治理 | [贡献指南](.github/CONTRIBUTING.md)、[安全策略](SECURITY.md) |
| 接入与运维 | [配置文档](docs/configuration.md)、[API 文档](docs/api.md)、[部署文档](docs/deployment.md) |
| 架构与开发 | [架构文档](docs/architecture.md) |
| 协作与变更 | [变更记录](CHANGELOG.md) |

## 贡献与安全

- 所有变更通过 feature 分支 PR 合并到 `main`，合并前运行 `npm run validate:merge` 与 `npm run check:deploy`，变更记录写入 [CHANGELOG.md](CHANGELOG.md) 的 `[Unreleased]`；详见[贡献指南](.github/CONTRIBUTING.md)。
- 安全问题勿公开披露，请使用[私密安全报告](SECURITY.md)；许可证为 [MIT](LICENSE)。
