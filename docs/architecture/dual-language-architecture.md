# AI-Gateway 双语言工程体系

状态：已采纳并完成生产入口接入。

## 最终形态

AI-Gateway 是 **Rust + TypeScript 双语言工程体系**。Rust 提供性能敏感的热路径核心，TypeScript 承担控制面、平台适配和必要的异步 I/O。两者共用一套 HTTP/SSE 契约、配置 schema、D1 表结构和稳定错误码。

## 运行时边界

- **默认生产入口**：`wrangler.jsonc` 的 `main` 为 `src/index.ts`，委托 `apps/gateway/index.ts` 处理请求。`wrangler.jsonc` 与 `wrangler.gateway-build.jsonc` 均声明 `CompiledWasm` 规则，将随源码提交的 Rust 产物 `rust/wasm/ai-gateway-worker.wasm` 打包进默认 Worker。
- **Rust 核心**：`rust/core.ts` 是类型化 WASM 绑定，只负责上游 5xx 分类和固定重试预算仲裁。接口通过整数参数与标志位交换数据，不序列化请求、响应或运行配置。Worker isolate 首次请求时只实例化一次 WASM；实例化并发请求共享同一个 Promise。WASM 不可用时，TypeScript 维持原有可靠性行为。
- **TypeScript 控制面**：鉴权、路由、准入、模型目录、策略、协议转换、流处理、缓存、故障转移、用量聚合、私有推理/感知/生成中心、D1、仪表盘、部署与运维脚本继续由 TypeScript 实现。服务对象绑定（`AIG_INFERENCE_SERVICE` 等）与 D1/KV 绑定只存在于 TypeScript 侧。Rust 不读取节点、Provider 凭据或 D1 配置，也不保留未接入生产的候选路由器。
- **前端**：允许按需要采用其他语言或框架；不向后端执行层引入第三种语言。

## 已完成的收敛

- 删除独立 Rust 候选 Worker、Rust 侧路由器与协议转换实现，不再存在第二套网关或重复契约。
- 以本地 `cargo test`、`npm test`、Wrangler dry-run 和 D1 本地绑定作为有效验证；生产性能收益在实际部署测量前保持未测量。
- 删除迁移任务台账、阶段审批、契约对照矩阵和临时基准文件；保留产品文档、部署文档和有效功能测试。
- 仓库自有 Worker、运维与校验脚本统一为 TypeScript；CLI 使用项目固定的 Node.js 运行时执行。

## 生产部署边界

- `main` 是唯一正式生产代码来源；用户使用既有 `npm run deploy` / `scripts/deploy.sh` 直接部署最终架构，无需额外部署 Rust 服务或手动切换运行模式。
- 兼容 Cloudflare 免费计划：Rust 核心随默认 Worker 一起发布，不新增独立 Worker 或 paid-only 绑定。
- 生产线上性能数据（CPU、堆、TTFT）需在部署后由实际流量测量；仓库不声称已取得真实线上性能提升。

## 验证

- `npm test`：全量功能契约测试。
- 静态校验命令：`npm run typecheck`、`npm run lint`、`npm run check:docs`、`npm run check:links`。
- `npm run check:deploy`：默认 Worker、私有中心和独立 app 的 Wrangler dry-run，确认 WASM 打包与绑定配置有效。
- `npm run check:rust-wasm`：Rust 单元测试、WASM 构建及默认 Worker WASM 产物刷新。
