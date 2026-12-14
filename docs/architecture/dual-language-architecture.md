# AI-Gateway 双语言工程体系

状态：已采纳并完成生产入口接入。

## 最终形态

AI-Gateway 是 **Rust + TypeScript 双语言工程体系**。Rust 提供性能敏感的热路径核心，TypeScript 承担控制面、平台适配和必要的异步 I/O。两者共用一套 HTTP/SSE 契约、配置 schema、D1 表结构和稳定错误码。

## 运行时边界

- **默认生产入口**：`wrangler.jsonc` 的 `main` 为 `src/index.ts`，委托 `apps/gateway/index.ts` 处理请求。`wrangler.jsonc` 与 `wrangler.gateway-build.jsonc` 均声明 `CompiledWasm` 规则，将随源码提交的 Rust 产物 `rust/wasm/ai-gateway-worker.wasm` 打包进默认 Worker。
- **Rust 核心**：`rust/core.ts` 是类型化的 WASM 绑定，负责请求路由规划、上游失败分类、重试预算仲裁和协议转换。默认 Worker 在首次请求时通过 `apps/gateway/rust-core-init.ts` 初始化 Rust 核心；本地 Node 单测缺少 WASM 绑定时由 TypeScript 控制面兜底。
- **TypeScript 控制面**：鉴权、准入、模型目录、策略、私有推理/感知/生成中心、D1 用量、仪表盘、部署与运维脚本继续由 TypeScript 实现。服务对象绑定（`AIG_INFERENCE_SERVICE` 等）与 D1/KV 绑定只存在于 TypeScript 侧。
- **前端**：允许按需要采用其他语言或框架；不向后端执行层引入第三种语言。

## 已完成的收敛

- 删除独立 Rust 候选 Worker 及其单独部署配置（`rust/wrangler.toml`、`rust/worker.ts`），不再存在可单独部署的第二套网关。
- 删除候选专用的 e2e、基准与对照脚本；以本地 `cargo test`、`npm test`、Wrangler dry-run 和 D1 本地绑定作为有效验证。
- 删除迁移任务台账、阶段审批、契约对照矩阵和临时基准文件；保留产品文档、部署文档和有效功能测试。
- 仓库自有手写 JavaScript 全部统一为 TypeScript（`.mjs`CLI 由 Node 26 原生类型剥离执行；运行时模块为 `.ts`）。

## 生产部署边界

- `main` 是唯一正式生产代码来源；用户使用既有 `npm run deploy` / `scripts/deploy.sh` 直接部署最终架构，无需额外部署 Rust 服务或手动切换运行模式。
- 兼容 Cloudflare 免费计划：Rust 核心随默认 Worker 一起发布，不新增独立 Worker 或 paid-only 绑定。
- 生产线上性能数据（CPU、堆、TTFT）需在部署后由实际流量测量；仓库不声称已取得真实线上性能提升。

## 验证

- `npm test`：全量功能契约测试。
- 静态校验命令：`npm run typecheck`、`npm run lint`、`npm run check:docs`、`npm run check:links`。
- `npm run check:deploy`：默认 Worker、私有中心和独立 app 的 Wrangler dry-run，确认 WASM 打包与绑定配置有效。
- `npm run check:rust-wasm`：Rust 单元与 WASM 构建。
