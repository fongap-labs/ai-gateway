<div align="center">

# AI Gateway

**基于 Cloudflare Workers 的自托管 AI API 网关，将多个模型提供方、API 密钥和额度整合为一个稳定的 OpenAI / Anthropic 兼容入口。**

[![CI 状态](https://img.shields.io/github/actions/workflow/status/fongap-labs/ai-gateway/ci.yml?branch=main&label=CI&style=flat-square&labelColor=1D3F45)](https://github.com/fongap-labs/ai-gateway/actions/workflows/ci.yml)
[![许可证](https://img.shields.io/github/license/fongap-labs/ai-gateway?label=许可证&style=flat-square&labelColor=1D3F45&color=0f5d53)](LICENSE)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-0f5d53?style=flat-square&logo=cloudflare&logoColor=ffffff&labelColor=1D3F45)
![Node.js](https://img.shields.io/badge/Node.js-26.13.1-0f5d53?style=flat-square&logo=node.js&logoColor=ffffff&labelColor=1D3F45)

[快速开始](#快速开始) · [接入](#接入) · [架构](#架构概览) · [配置](docs/configuration.md) · [API](docs/api.md) · [部署](docs/deployment.md) · [安全](SECURITY.md)

</div>

## 项目定位

本项目是面向个人、家庭和可信小团队的私有网关。客户端只持有网关访问密钥，上游 Provider 凭据保存在私有能力中心中。

本项目**不是公共转售服务**，也不提供多租户隔离、计费或企业级权限管理。使用 Cloudflare Workers 免费额度可以起步，但整体运行成本并不为零，实际费用取决于上游调用量和平台用量。

## 核心能力

| 能力 | 说明 |
| --- | --- |
| 统一接口 | 支持 OpenAI Chat Completions、Responses 和 Anthropic Messages，并按需进行协议转换。 |
| 分层调度 | Tier 1 使用免费 API Key，Tier 2 使用付费 API Token，不存在隐式的第三层。 |
| 故障恢复 | 提供有界重试、冷却、模型与协议回退以及对冲请求。输出开始后不再透明切换上游。 |
| 权限隔离 | 提供 AIR、PRO、MAX、ULTRA、AGENT 五组独立密钥，每组拥有独立的模型允许列表。 |
| 运行观测 | 提供健康检查、指标、仪表盘，以及可选的 D1 / Analytics Engine 用量统计。 |

## 架构概览

公开的 Gateway 只负责鉴权、准入、路由、调度、重试、状态管理和响应交付。真实的 Provider 请求由三个私有能力中心通过 Service Binding 执行，Gateway 本身不持有上游 Provider 凭据。Operations 模块由 Gateway 的 `scheduled` 入口触发执行。

```text
客户端（OpenAI / Anthropic SDK）
  │
  ▼
Gateway（公开入口）── 鉴权 · 准入 · 路由 · 调度 · 重试 · 结算
  │  Service Binding + 内部认证
  ├──▶ Inference Center   文本推理
  ├──▶ Perception Center  图像识别
  └──▶ Generation Center  图片生成

三个能力中心 ──▶ 上游 Provider（Tier 1 免费 Key → Tier 2 付费 Token）
```

默认入口已打包 Rust WASM 可靠性核心。线上的 CPU、内存占用和性能收益需要部署后实测，源码层面的验证不能代表线上结果。部署边界、请求流程、协议矩阵和可靠性状态详见[架构文档](docs/architecture.md)。

## 快速开始

### 前置条件

- Node.js **26.13.1**，支持 Windows、macOS 和 Linux
- Cloudflare 账户（可按 Workers Free 方案起步）
- 至少一个可用的上游节点及其 API Key
- HTTPS 入口，可使用 `workers.dev` 子域名或自定义域名

### 安装与本地运行

```bash
git clone https://github.com/fongap-labs/ai-gateway.git
cd ai-gateway
npm ci
```

将 [.dev.vars.example](.dev.vars.example) 复制为 `.dev.vars`（该文件已被 Git 忽略），至少填入一组访问密钥、节点定义和凭据，然后启动本地开发服务：

```bash
npm run dev
```

### 配置与部署

1. 参考[节点示例](config/tier1-nodes.example.json)编写节点 JSON 文件，文件中不包含密钥。
2. 参考[本地配置示例](config/wrangler/wrangler.user.jsonc.example)创建 `wrangler.user.jsonc`，并配置 Worker、亲和性 KV，以及按需配置的 D1 和域名。该文件不应提交到 Git。
3. 配置 `AIG_TIER{1,2}_NODES_01`、对应的凭据 Secret，以及至少一组 `AIG_ACCESS_KEY_<GROUP>` 和 `AIG_ACCESS_MODELS_<GROUP>`。Config 与 Secret 的分片后缀相互独立，并按 Tier 和节点 ID 绑定。
4. 按照[配置文档](docs/configuration.md)完成变量、密钥和绑定的设置。

```bash
npm run cf:login
npm run config:check -- --tier1 ./my-nodes.json --secrets ./my-secrets.json
npm run validate:merge
npm run deploy
```

`config:check` 仅在本地校验文件，不会上传任何配置。`.github/deploy.json` 当前已关闭自动部署，生产发布由运营者按精确的 commit SHA 通过 Action Worker 执行，详见[部署文档](docs/deployment.md)。

## 接入

| 客户端协议 | 网关地址 | 请求入口 |
| --- | --- | --- |
| OpenAI 兼容 | `https://your-gateway.example/v1` | `/chat/completions`、`/responses`、`/models` |
| Anthropic 兼容 | `https://your-gateway.example` | `/v1/messages`、`/v1/messages/count_tokens` |

现有 SDK 只需替换网关地址和密钥，无需修改业务代码：

```bash
# OpenAI SDK
export OPENAI_BASE_URL="https://your-gateway.example/v1"
export OPENAI_API_KEY="<AIG_ACCESS_KEY_GROUP>"

# Anthropic SDK
export ANTHROPIC_BASE_URL="https://your-gateway.example"
export ANTHROPIC_API_KEY="<AIG_ACCESS_KEY_GROUP>"
```

```bash
curl https://your-gateway.example/v1/chat/completions \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "YOUR_LOGICAL_TEXT_MODEL",
    "messages": [{ "role": "user", "content": "Hello" }]
  }'
```

客户端应始终使用**逻辑模型 ID**，而不是上游的原始模型名。要查看当前密钥可用的模型目录，请运行：

```bash
curl https://your-gateway.example/v1/models \
  -H "Authorization: Bearer $OPENAI_API_KEY"
```

接口、流式事件、推理意图和错误语义详见 [API 文档](docs/api.md)。

## 运行验证

```bash
curl https://your-gateway.example/health/ready
```

`/health/ready` 公开返回构建 SHA、就绪状态和降级状态。`/health`、`/metrics` 和 `/v1/models` 需要在请求头中提供对应分组的网关访问密钥。诊断端点默认仅 MAX 和 ULTRA 分组可以访问。

真实上游验收不能只依赖中央 CI。请先核对 `/health/ready` 返回的 SHA，再在受控环境中运行真实请求脚本。图片生成需要显式添加 `--run-image` 参数，且可能产生费用：

```bash
node scripts/check-live-gateway-capabilities.ts --url https://your-gateway.example --chat-model YOUR_LOGICAL_TEXT_MODEL
```

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 启动本地开发 |
| `npm run deploy` | 部署到 Cloudflare |
| `npm run tail` | 查看实时日志 |
| `npm run config:check` | 校验本地节点与密钥文件 |
| `npm run check:deploy` | 构建并 dry-run 所有 Worker |
| `npm run validate:merge` | 执行 PR 合并前的全量检查 |
| `npm run test` | 运行测试 |

## 项目结构

```text
apps/         公开 Gateway，以及 Inference / Perception / Generation 私有能力中心
operations/   定时用量统计与数据保留
packages/     共享契约、传输层与协议核心
src/          共享配置、可靠性、用量统计与协议模块
rust/         Rust WASM 可靠性核心
docs/         架构、API、配置与部署文档
config/       节点、策略、模型与访问密钥示例
migrations/   D1 数据库迁移
scripts/      校验、构建与运维脚本
```

## 安全边界

上游凭据和网关访问密钥只能保存在 Secrets 中，不得写入代码仓库、节点 JSON 或 URL。客户端的 Authorization 和 Cookie 不会转发给上游。上游默认要求 HTTPS。仪表盘 `/` 和 `/readme-status.svg` 默认公开，如需关闭，可设置 `AIG_PUBLIC_DASHBOARD=false`。Tier 2 只使用静态付费 API Token，不使用会员 OAuth。

漏洞报告流程、限流边界、公开仪表盘和部署职责详见[安全政策](SECURITY.md)。

## 文档索引

| 内容 | 文档 |
| --- | --- |
| 当前架构、设计决策与保留原因 | [architecture.md](docs/architecture.md) |
| 配置项、变量名与绑定 | [configuration.md](docs/configuration.md) |
| 接口、协议兼容性与错误码 | [api.md](docs/api.md) |
| 构建、部署、预算与故障排查 | [deployment.md](docs/deployment.md) |
| 安全政策 | [SECURITY.md](SECURITY.md) |
| 版本变更记录 | [CHANGELOG.md](CHANGELOG.md) |

## 贡献指南

- 所有变更通过 Pull Request 合并到 `main`，不直接推送。仓库保护规则要求 PR 通过 `validate-merge` 检查。
- 提交前运行 `npm run validate:merge`。涉及构建或部署的改动，还需运行 `npm run check:deploy`。
- 行为或配置变更需同步更新对应的规范文档。接口、代码注释和日志使用英文，维护文档使用中文。
- 通用的提交、测试和发布规范由 [Action Worker](https://github.com/fongap-labs/action-worker) 统一维护，本仓库不重复说明。

## 许可证

本项目基于 [MIT 许可证](LICENSE) 发布，第三方组件遵循各自的许可证。
