# Rust 候选生产切换与回滚手册

更新日期：2026-12-14。适用候选：`rust/` WASM Worker。生产请求当前仍由 TypeScript Worker 提供；本手册未执行生产切换，执行前必须取得明确批准和 Cloudflare 凭据。

## 1. 执行边界

- 生产切换属于 P08，必须单独批准；合并到 main 不等于发布。
- 不在仓库写入真实 Cloudflare Token、D1 ID 或上游密钥。
- 切换前必须冻结 TypeScript 与 Rust 的固定 SHA，并保留可重建的 WASM 产物。
- 任何健康检查、模型目录、鉴权、流式或用量异常都应立即回滚。

## 2. 切换前快照

| 项目 | 记录值 |
| --- | --- |
| TypeScript 生产基线 | `5fe97f605b029617cadef65b69237b83660d258b` |
| Rust 候选 SHA | 当前 main 的 Rust 批次 SHA |
| Rust WASM SHA-256 | 构建后写入 `operations/rust-cutover-baseline.json` |
| WASM 上传体积 | `wrangler deploy --dry-run` 输出 |
| D1 迁移 | `0001` 至 `0010` 已应用，写入路径与 TypeScript 兼容 |
| 生产入口 | `wrangler.jsonc`，切换前不得改动 |
| 回滚入口 | Cloudflare 上一版本 + Git Revert |

## 3. 批准与凭据

执行人必须先确认：

1. 变更单或 Issue 记录明确批准生产切换。
2. Cloudflare 账号具备 Workers、D1、KV 和版本回滚权限。
3. `AIG_USAGE_D1_ID`、`AIG_EDGE_CACHE_HMAC_KEY` 等运行时变量由受控流程注入。
4. 已记录当前生产 Worker 版本 ID 和流量入口。

缺少任一项即停止，不进入部署。

## 4. 部署步骤

```text
npm run check:rust-wasm
npm run check:rust-e2e
npm run typecheck
npm test
npx wrangler deploy --dry-run --config rust/wrangler.toml
```

本地门禁全部通过后：

1. 在受控 staging 或临时预览环境部署候选，保持生产入口不变。
2. 验证 `/health`、`/health/ready`、`/v1/models`、`/metrics`。
3. 验证 `/v1/messages/count_tokens` 与一个非流式 Chat 请求。
4. 验证流式 Chat、Anthropic 转换、Responses 转换、工具调用和图片输入。
5. 验证 `x-gateway-cache` 的 MISS/HIT 与用量写入。
6. 记录响应头、错误码、延迟和 D1 行数。
7. 只有 staging 全部通过且批准仍在有效期内，才切换生产流量。

## 5. 生产切换检查

- `/health` 返回 200。
- `/health/ready` 返回 `ready` 且可用节点数与预期一致。
- `/v1/models` 只返回授权模型。
- `/metrics` 在无诊断凭据时 fail closed，有凭据时计数增长。
- 非流式与流式 Chat 均成功。
- Anthropic 与 Responses 转换均成功。
- 工具调用、图片输入和图片生成路由均成功。
- 边缘缓存 MISS/HIT 符合预期。
- D1 delivered/upstream 行新增且无异常写入。
- 5xx、超时、转换失败和客户端错误码未出现异常放大。

## 6. 回滚步骤

触发条件：健康检查失败、鉴权异常、流式中断率上升、错误码异常、D1 写入失败或延迟明显恶化。

1. 立即将生产流量切回上一版本 TypeScript Worker（或上一 Cloudflare 版本）。
2. 记录回滚时间、版本 ID、触发指标和影响范围。
3. 保留不可变日志、请求 ID、错误码和 D1 统计。
4. 使用 Git Revert 回滚引入问题的 Rust 批次；不重写共享 main 历史。
5. 重新验证 TypeScript 生产健康与请求路径。
6. 在 P08 记录中标记回滚原因与后续修复项。

## 7. 验收记录

切换完成后必须记录：

- 切换前后 Worker 版本 ID。
- TypeScript 与 Rust 固定 SHA。
- WASM SHA-256 与上传体积。
- 健康、模型、流式、转换、缓存、用量检查结果。
- 回滚是否执行及原因。
- 明确结论：保留 Rust、回退 TypeScript，或继续观察。
