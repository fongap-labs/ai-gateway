# 智能体指南
中央规范：https://github.com/fongap-labs/action-worker/blob/main/docs/AGENT_POLICY.md
项目事实见 docs/；受保护分支走 PR。接口、注释、日志用英文，维护文档用中文。上游使用物理模型 ID，回退仅在网关内；保留流式、调度、冷却和 Token 计量合同。只维护一份当前契约，不恢复退役垫片。验证后如实报告，禁止泄露凭据。

## 架构与语言

- 目标双栈为 **Rust + TypeScript**（strict）：TypeScript / Node.js 用于 UI、业务编排、API/网关、MCP、插件与跨平台工程/CI 脚本；Rust 用于性能敏感路径、底层系统能力、安全核心与零运行时依赖的跨平台单文件组件。
- 新增严控、存量渐进、零破坏、性能不降、少专用、跨平台复用；禁止无明确收益引入第三门语言或将简单胶水强行改为 Rust；公共脚本优先 Node 内置与 Web 标准 API，OS 专用实现收口到薄适配层；存量 JS/TS 混杂与非 Rust/TS 脚本按清单渐进收敛。

## 协作规则

- 按任务要求做到位，不自行增加额外门禁或流程。
- 解释设计原因必查 git commit / PR 历史；查不到直说未知。
- PR 正文不超过 40 行，按 Why / What changed / Scope / Tradeoffs / Blast Radius / Verification 组织；日志与长表格贴链接，不直接粘贴。
