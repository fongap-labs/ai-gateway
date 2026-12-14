# Perception Center

Perception Center 是默认 Gateway 链路中的私有图像输入执行服务。它复用现有 Chat Completions、Responses 和 Anthropic Messages 请求合同，不提供独立 OCR、Audio 或 Video API。

## 图像输入边界

| 请求 surface | 图像结构 | 执行规则 |
| --- | --- | --- |
| Chat Completions | `messages[].content[]` 中的 `image_url` | 仅允许明确声明视觉能力的逻辑模型和支持图像输入的 Provider |
| Responses | `input_image` | 按同一视觉能力和 Provider Profile 校验后执行 |
| Anthropic Messages | `messages[].content[]` 中的 `type: "image"` | 按同一视觉能力和 Provider Profile 校验后执行 |

Gateway 不会自动把图片委托给另一个视觉模型，也不会把图片内容转换成文字。纯文本模型收到图片时返回 400。中心缺失、认证失败、模型映射无效或图像格式不支持时失败关闭，不会直连 Provider。

## 配置与安全

- Gateway 固定使用 `AIG_PERCEPTION_SERVICE` Service Binding 和独立 `AIG_PERCEPTION_AUTH_KEY` Secret。
- `AIG_MODELS_CONFIG` 必须显式声明 `capabilities.vision: true`；Provider Profile 必须声明支持图像输入。
- Provider 凭据仅保存在 Perception Worker 的 `AIG_TIER{1,2}_CREDENTIALS_XX` Secrets；公开 Gateway 不加载这些凭据。
- 中心验证模型、节点、截止时间、请求大小和图像结构；请求头中的客户端凭据不会被转发。

## 部署与验证

`scripts/deploy.sh` 会按同一源码 SHA 部署 Inference、Perception、Generation 三个私有中心，再部署默认 Gateway。Operations 定时维护由 Gateway 自身的 `scheduled` 入口运行。`.github/deploy.json` 保持手动 Cloudflare 部署；这不阻止代码进入 `main`，也不要求 staging 或线上流量作为开发验收。

本地检查包括 `npm run check:perception`、`npm run check:perception-contract`、`npm run check:private-center-config` 和 `npm run check:deploy`。它们验证 bundle、能力筛选、凭据归属与默认绑定；Cloudflare 线上 CPU、内存、TTFT 和真实性能收益尚未测量。
