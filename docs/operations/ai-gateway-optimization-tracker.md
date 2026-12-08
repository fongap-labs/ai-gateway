# AI Gateway T00–T11 优化验收追踪

更新日期：2026-12-08。最新功能验收基线为 #642 合并后的 `c7192e0333ee3234287951f981fe526bb61b47b2`；调度策略审计基线仍为 `108f245871b858bcf5cb79a484782c9a7c9ff9b4`（#631）。本表只记录源码和可复现验收证据；离线模拟不等同于真实 Worker、Provider 或生产结果。后续功能变更须在合并后重新核对最新 `main`、CI SHA 与任务状态。

| 任务 | 当前状态 | 已有证据 | 仍需完成 |
| --- | --- | --- | --- |
| T00 真实环境基线 | 等待获准的 staging/Cloudflare 观测 | `scripts/benchmark-gateway.mjs` 支持固定 SHA、请求数、并发、轮次和可脱敏报告；本地 mock 与报告合同由中央测试包覆盖 | 在获准的免费隔离池测量吞吐、延迟、CPU、内存、KV/D1、派发放大和恢复时间；未取得的指标继续记为未知 |
| T01 额度与容量趋势 | 离线功能与回归已合并；真实额度验证待补 | #632、#635 已合并；`node scripts/check-free-tier-efficiency.mjs` 覆盖可信 Token 预留/结算/释放、未知用量隔离、乱序反馈、窗口重置/报告过期后的账户回退、恢复趋势及评分接入 | 在获准 staging 对照真实额度头、并发窗口与预计耗尽时间；未知额度不得视为无限 |
| T02 评分验证 | 多种子离线对照及开销观测已完成；真实 Worker 验证待补 | 保留 #631 已验证策略；固定种子、7 种子 × 4 负载覆盖冷启动、有界探索、异常、低流量和亲和。评分 CPU/堆观测已扩至 5 次独立复跑，详见 [Tier 1 离线验收记录](tier1-offline-validation.md) | 在获准 staging 比对预测与单请求真实完成耗时，并测 Worker CPU/内存；合成收益不作为生产结论 |
| T03 动态并发 | 离线闭环与生命周期回归已合并，真实容量验证待补 | #627 并发闭环和 #632 生命周期回归覆盖合成容量阶梯、突发、收缩、恢复、流完成/中断、取消、超时、hedge 与重试切换；租约重复释放检查通过 | 在授权隔离池验证持续稳定、快速收缩和渐进恢复；继续确认跨 isolate 的实际容量边界 |
| T04 动态重试预算 | 离线预算与故障域分类已合并，主线门禁通过 | #632 自适应预算与 #633 `classifyRequestFailureDomains` 合并；定向覆盖 Tier 重试凭据、模型家族回退凭据、Provider 优先、无替代 Provider 恢复及额度域隔离；#635 合并后的 main CI 通过 | 在获准真实负载验证无重试风暴、重复交付或已提交流式输出后的透明重试 |
| T05 运行状态和生命周期 | isolate 内生命周期回归通过；真实 Worker 回收与跨 isolate 观测待补 | #628 提供只读状态投影；节点、额度/容量及并发域有显式上限，淘汰保留活动、探测中、冷却或失败状态；Tier 1 账号/模型键来自配置节点与已知模型。租约释放、状态投影及 hedge/流/重试切换离线检查通过 | 在获准环境观测 isolate 回收、跨 isolate 生命周期和真实并发边界；不增加逐请求远程状态调用 |
| T06 请求链路与 Worker 架构 | PR #642 已合并；Tier 1 仅预测候选相关额度域并通过离线回归，真实 Worker 实证未完成 | 单候选 256 节点选择中位数 26.89→4.12 µs（下降 84.7%）；256 节点中有 2 个/16 个可选时分别为 46.02→6.74 µs（85.4%）和 71.55→11.18 µs（84.4%）。共享额度成员仍完整参与域预测；所有数据均为 Node 本机合成测量，见 [Tier 1 离线验收记录](tier1-offline-validation.md)。真实 Worker 收益仍未知；流解码记录见 [Free Workers 流式可靠性调参](free-worker-runtime-tuning.md) | 获准 staging 验证真实 Worker CPU/内存、流式端到端延迟与故障取消释放；继续按实测审查分配、序列化和 Worker 架构 |
| T07 免费资源预算与自动调优 | 预算合同通过；账户级调优输入待授权 | [免费额度预算与统计边界](free-tier-budget.md) 区分平台限制、估算与实测；`npm run check:operations-maintenance` 与发布预检通过；目前没有 Cloudflare 账户实际 CPU、KV/D1 行数或利用率数据 | 取得账户指标后建立预算输入、约束、建议/回滚及效果验证；未获得数据前不自动修改生产配置 |
| T08 Provider 发现到回滚 | 离线流程和基线校验通过，真实运营闭环待授权 | [Provider Discovery](provider-discovery.md) 记录发现、脱敏校验、人工决策、配置 PR、staging 对照、受控放量和回滚；样例 schema 校验通过；指定的历史快照缺失或无效现已失败关闭 | 在获准环境完成一轮端到端证据链；保持 Discovery 只读，不把产物自动同步到运行配置 |
| T09 迁移与冗余清理 | 模块边界门禁通过；未发现有证据支持的独立删除项 | `scripts/check-module-boundaries.mjs` 检查 142 个文件通过；重复/转发目标路径已对照调用与中央门禁，受显式契约锁定的入口保留；既有有意差异见[模块边界审计](../architecture/module-boundary-audit.md) | T00–T08 获得必要证据后继续按调用关系、行为和实测收益审计；集中处理可证明安全的冗余，避免纯行数式清理 |
| T10 UI 与 API 回归 | PR #642 的中央回归与合并后主线门禁通过；本批无 UI 改动 | PR #642 的 Central CI Security、Linux (all) 与 PR Governance 通过；main `c7192e0333ee3234287951f981fe526bb61b47b2` 的 Central CI Evidence run `47997575622` 与 Main Write Guard run `47997482601` 均成功；本批未修改 UI 或对外 API | 后续每个受影响 PR 继续跑 API/UI 回归；界面变化保存可复核证据 |
| T11 综合验收与受控发布 | #642 合并后的 main 中央 CI 与写入保护通过；本机 Wrangler dry-run 受环境限制；线上验收待授权环境 | main `c7192e0333ee3234287951f981fe526bb61b47b2` 的 Central CI Evidence run `47997575622`、Main Write Guard run `47997482601` 均成功；`Notify Action Worker` run `47997459881` 成功。PR #642 的 Central CI Security、Linux (all) 与 PR Governance 通过。当前 Windows 本地 `npm test` 为 228/229，唯一失败项因 Git Bash 无法创建 MSYS 命名对象（`0xC0000022`）且进程返回 `0xC0000142`；本机重跑 `npm run validate:merge` 在 `check:deployment-config` 调用 Wrangler dry-run 时因进程 `ETIMEDOUT` 未完成；没有执行 Cloudflare 或生产操作 | 在可取得固定 Wrangler 的环境完成部署 dry-run；在获准 staging 取得性能及受控发布证据；不以本地模拟替代生产性能结论 |

## 本次可复现门禁

2026-12-07，本轮本地 Windows 工作副本通过：

```text
npm run lint                                  exit 0（Biome 有仓库级 schema/info 提示）
npm run typecheck                             exit 0
npm run check:docs                            40 passed, 0 failed
npm run check:links                           45 files passed
npm run security:scan                         passed
npm run discovery:check                       passed
npm run discovery:summary                     passed
npm run check:provider-profiles               passed
npm run check:stream                          passed
npm run check:operations-maintenance          passed
npm run check:production-release-preflight    passed
node scripts/check-free-tier-efficiency.mjs   passed
node --expose-gc scripts/check-effective-model-reliability.mjs 通过（7 个 seed × 4 类合成负载；性能范围见离线记录）
node scripts/check-independent-retry-budget.mjs passed
node scripts/check-two-tier-runtime.mjs       passed
node scripts/check-hedge-cancel.mjs           passed
node scripts/check-module-boundaries.mjs      通过（142 个文件）
Provider Discovery 历史快照失败关闭检查通过（文件缺失、JSON 损坏、结构错误）
git diff --check                              passed
```

本机完整 `npm test` 为 228/229；唯一失败是 deployment-governance 的 Git Bash 子进程因沙盒中的 `NtCreateDirectoryObject` 访问被拒，未修改测试或降低门禁。#635 PR 的中央 Security、Linux 全量、PR Governance 与 `validate-merge` 均通过；合并后 main SHA `2dd840da47408672a38a43d3c42b14131965f98d` 的 Central CI Evidence `47798825765` 和 Main Write Guard `47798772998` 均成功。

`npm run validate:merge` 本机未能完成：固定版本 Wrangler 未缓存，网络访问受限，`check:deployment-config` 的 Wrangler dry-run 获取依赖超时；未跳过或降级。#635 PR 的中央 `validate-merge` 已通过。真实 Cloudflare 指标及 staging 压测仍须获准环境证据。

2026-12-08 本机复测：`npm run validate:merge` 通过语法和重试恢复检查；`check:deployment-config` 调用 `scripts/cloudflare-wrangler.mjs deploy --dry-run` 时子进程以 `ETIMEDOUT` 退出，后续预检未完成。未跳过检查，也未执行 Cloudflare 或生产操作。

