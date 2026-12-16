# 贡献指南

本仓库只接受 feature 分支的 Pull Request，目标分支为 `main`。提交与 PR 标题用英文，类型仅 `feat`、`fix`、`chore`；破坏性变更用 `!`，不新增类型。权威规则见 [Action Worker 变更规范](https://github.com/fongap-labs/action-worker/blob/main/docs/04_CHANGELOG_CONVENTIONS.md)。

- ❌ `docs: update config guide`、`perf: optimize routing`
- ✅ `chore(docs): update config guide`、`fix: correct retry behavior`

维护文档用简体中文，接口、注释与日志用英文。变更记录只写 [CHANGELOG.md](../CHANGELOG.md) 的 `[Unreleased]`，不建 `changelog.d/`。

- ❌ `- fix: Improve reliability`（英文条目）
- ✅ `- 修复: 修复网关重试期间的连接中断`（中文、一项一记录）

合并前执行 `npm ci`、`npm run validate:merge`、`npm run check:deploy`。运行时、协议、配置或部署变更必须同步更新对应权威文档；一个 PR 只处理一个目标。

- ❌ 一个 PR 同时改路由协议和清理全部配置
- ✅ 拆成 `feat/routing-update` 与 `chore/docs-cleanup`

凭据只放 Cloudflare Secret，证据提交前脱敏；披露流程见 [SECURITY.md](../SECURITY.md)。文档结构与范例见 [architecture.md](../docs/architecture.md#仓库文档范本)。
