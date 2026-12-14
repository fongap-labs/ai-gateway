# Inference Center

Inference Center 是默认 Gateway 链路中的私有推理执行服务。Gateway 负责认证、模型授权、路由与重试；Inference Center 负责 Provider 凭据、单次物理请求和协议执行。默认配置固定声明 `AIG_INFERENCE_SERVICE`，没有目标选择器或 Gateway 直连 Provider 的备用实现。

## 配置与凭据

| 项目 | 所有者 | 说明 |
| --- | --- | --- |
| `AIG_INFERENCE_SERVICE` | Gateway Service Binding | 固定指向 `ai-inference-center` |
| `AIG_INFERENCE_AUTH_KEY` | Gateway 与 Inference Secret | 至少 32 字符的独立内部认证密钥 |
| `AIG_TIER{1,2}_NODES_XX` | Inference Variables | 仅包含符合推理能力的节点及映射 |
| `AIG_TIER{1,2}_CREDENTIALS_XX` | Inference Secrets | 节点对应的 Provider 凭据；不进入 Gateway |
| `AIG_MODELS_CONFIG` | Gateway 与私有中心 Variables | 逻辑模型目录 |

不再使用 `AIG_INFERENCE_TARGET` 或 `AIG_INFERENCE_ACTIVE`。Service Binding、中心配置或认证密钥不可用时请求失败关闭，不会退回旧直连路径。

## 执行合同

- Gateway 选择节点并发送带版本、请求 ID、模型、surface 和绝对截止时间的内部执行请求。
- Inference Center 校验内部认证、节点和模型映射；一次内部请求最多发起一次 Provider 请求。后续故障转移由 Gateway 按现有请求预算决定。
- 响应流原样交回 Gateway；Gateway 管理首个有效输出前的失败分类、用量结算和客户端提交点。
- 客户端认证头、Cookie 与网关访问密钥不会发送给 Provider。Provider 凭据只由中心从 Worker Secret 读取。
- Provider 原生协议与 Chat、Responses、Messages 兼容转换遵守现有 API 合同；D1 schema 和用量聚合仍由 Gateway 的统计路径管理。

## 部署与验证

组织现有部署入口 `scripts/deploy.sh` 会用同一源码 SHA 准备并部署三个私有能力中心，然后部署默认 Gateway。用户部署 `main` 即使用 Rust WASM 与 TypeScript 组合链路，不需要单独 Rust 服务或手动运行模式开关。`.github/deploy.json` 的 `automatic: false` 表示 Cloudflare 部署由用户启动，不构成源码门禁。

本地可运行 `npm run check:inference` 构建 Worker bundle，`npm run check:inference-contract` 验证内部执行合同，`npm run check:private-center-config` 验证配置筛选和凭据归属，`npm run check:deploy` 验证默认 Gateway 与私有中心的 Wrangler dry-run。真实 Worker CPU、内存、TTFT 和流量收益尚未测量，由部署后观测确定。
