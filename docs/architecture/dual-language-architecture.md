# AI-Gateway 双语言工程体系决策

状态：已采纳。决策日期：2026-12-14。

## 决策

AI-Gateway 最终形态为 **Rust + TypeScript 双语言工程体系**，两者都是一等实现，不再把任何一方视为等待删除的临时候选。前端可按需要采用其他必要语言或框架，但后端执行层不新增第三种语言，除非另行决策。

职责边界：

- **TypeScript**：控制面与策略面。包括公开 Gateway 的鉴权、准入、模型目录、策略解析、私有 Inference / Perception / Generation Center、D1 统计、仪表盘、部署与运维脚本。
- **Rust**：性能敏感的热路径。包括 WASM 路由规划、协议转换、SSE 首事件守卫与增量转换、请求体处理、缓存键计算和用量缓冲等可被 Worker 直接调用的组件。
- **前端**：允许按需要采用其他必要语言或框架；不把前端语言扩散到 Gateway 执行层。

## 运行时与部署边界

- TypeScript 生产请求路径在 P08 获批前保持不变。
- Rust 候选保留 `rust/` 独立 crate、测试、WASM 构建和 Worker 胶水，不因一次测量结果删除。
- 两种实现共享 HTTP/SSE 契约、配置 schema、D1 表结构和错误码；行为差异必须进入 `operations/rust-parity-matrix.json`，不能静默存在。
- TypeScript Gateway 通过 `AIG_INFERENCE_SERVICE` 等 Service Binding 调用私有中心；Rust 当前直接读取 `AIG_TIER1_NODES_01..10` 和 `AIG_TIER1_CREDENTIALS_01..10`。P08 前必须明确二选一或显式的双模式：Rust 接入中心绑定，或把直连节点定义为受控的替代执行模式。
- 生产切换只针对 Gateway 热路径；私有中心、D1/KV 和 TypeScript 控制面继续保留。

## 决策依据

- 用户明确要求最终形成 Rust + TypeScript 双语言工程体系。
- P04 已验收协议、接口、存储和错误包体；P06 契约矩阵当前为 20 项一致、1 项部分一致、1 项缺口。
- P05 的 CPU、内存、流式和存储测量用于决定哪些热路径优先迁移到 Rust，以及是否需要优化，而不是决定 Rust 是否继续存在。

## 影响

- P07 不再执行“删除失败候选”的步骤；改为记录双语言职责、共享契约和迁移优先级。
- P06 的对照矩阵成为长期契约，而不是一次性迁移检查。
- P08 生产切换只涉及 Gateway 路径，并保留 TypeScript 私有中心和控制面。
- CI 需要同时维护 TypeScript 测试和 Rust 测试；当前 Rust 门禁仍是本地 `check:rust-wasm` / `check:rust-e2e`，中央 CI 尚未执行 cargo。

## 风险与缓解

| 风险 | 缓解 |
| --- | --- |
| 双实现行为漂移 | 契约矩阵、workerd 端到端、共享 JSON 配置 fixture |
| 重复业务规则 | TypeScript 控制面为策略权威；Rust 只实现已声明的热路径契约 |
| 部署拓扑分叉 | P08 前固定 Gateway 与中心绑定关系，记录回滚版本和变量清单 |
| 两套依赖与构建成本 | 固定工具链、独立缓存、统一变更记录和发布门禁 |

## 未决事项

- P05 真实 Worker CPU/堆测量仍需要 Cloudflare 凭据和可访问的 staging。
- Rust 是接入私有中心 Service Binding，还是保留直连节点作为显式替代模式，需要在 P08 前决定。
- 中央 CI 是否执行 Rust cargo 测试和 WASM dry-run，仍需单独调整。
