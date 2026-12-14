# Generation Center

Generation Center 是默认 Gateway 链路中的私有同步图片生成服务。支持 `openai-image`、`google-image` 和 `cloudflare-image` Provider；不实现视频、长时间异步任务、任务存储或生成请求去重。

## 配置与执行

| 项目 | 所有者 | 说明 |
| --- | --- | --- |
| `AIG_GENERATION_SERVICE` | Gateway Service Binding | 固定指向 `ai-generation-center` |
| `AIG_GENERATION_AUTH_KEY` | Gateway 与 Generation Secret | 至少 32 字符的独立内部认证密钥 |
| `AIG_TIER{1,2}_NODES_XX` | Generation Variables | 仅允许支持的图片生成节点及模型映射 |
| `AIG_TIER{1,2}_CREDENTIALS_XX` | Generation Secrets | 图片 Provider 凭据，不进入 Gateway |
| `AIG_MODELS_CONFIG` | Gateway 与中心 Variables | 逻辑图片模型目录 |

不再使用 `AIG_GENERATION_TARGET` 或 `AIG_GENERATION_ACTIVE`。Gateway 校验模型授权、节点、请求字段和截止时间；中心每次请求最多执行一次 Provider `fetch`。结果未知或 Provider 已接收请求时不盲目重放。原生图片响应可流式转发；需要统一格式的响应按当前有界转换规则处理。上游未报告的 Token 用量保持未知，不进行估算。

普通 Chat 请求不会因自然语言自动触发付费图片生成。已授权 AGENT 客户端可以显式声明唯一 `generate_image` 工具并要求选择该工具，再通过现有 Generation Service Binding 执行一次图片生成。没有选择该工具时，普通 Chat 路由保持原有行为。

## 部署与验证

`scripts/deploy.sh` 会在部署默认 Gateway 前准备并部署三个私有能力中心；用户无需额外部署 Rust 服务或切换运行模式。默认 `wrangler.jsonc` 已声明所有 Service Binding，Rust WASM 随 Gateway bundle 发布。Cloudflare 部署由用户执行；线上 CPU、内存、TTFT 和真实性能收益尚未测量。

本地检查包括 `npm run check:generation`、`npm run check:generation-contract`、`npm run check:private-center-config` 和 `npm run check:deploy`。这些检查构建本地 bundle 并验证节点筛选与配置合同，不声称已验证真实 Provider 或生产性能。
