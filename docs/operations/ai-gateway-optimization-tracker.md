# AI Gateway T00–T11 优化验收追踪

更新日期：2026-12-07。开发基线与调度审计基线均为 `108f245871b858bcf5cb79a484782c9a7c9ff9b4`（#631）。本表只记录源码和可复现验收证据；离线模拟不等同于真实 Worker、Provider 或生产结果。每次合并后须从最新 `main` 重新核对源码、CI SHA 与本表状态。

| 任务 | 当前状态 | 已有证据 | 仍需完成 |
| --- | --- | --- | --- |
| T00 真实环境基线 | 等待获准的 staging/Cloudflare 观测 | `scripts/benchmark-gateway.mjs` 支持固定 SHA、请求数、并发、轮次和可脱敏报告；本地 mock 与报告合同由中央测试包覆盖 | 在获准的免费隔离池测量吞吐、延迟、CPU、内存、KV/D1、派发放大和恢复时间；未取得的指标继续记为未知 |
| T01 额度与容量趋势 | 离线实现和回归已合并，线上额度验证待补 | #632 已合并；`node scripts/check-free-tier-efficiency.mjs` 验证 Token 预留/结算/释放、可信输出上限、报告优先、未知用量隔离、乱序报告、容量恢复与趋势评分 | 真实额度头、并发窗口和预计耗尽时间须在 staging 对照；不得把未观测额度当作无限 |
| T02 评分验证 | 离线对照已合并，线上验证待补 | #631 调度策略保留；固定种子及 7 种子 × 4 负载覆盖冷启动、探索、异常、低流量和亲和；`scripts/check-effective-model-reliability.mjs` 记录 CPU/堆观测，结果见 [Tier 1 离线验收记录](tier1-offline-validation.md) | staging 验证实际请求完成耗时与评分预测的一致性、异构负载收益和 Worker CPU/内存；无实证收益的策略不设为默认 |
| T03 动态并发 | 离线闭环与生命周期回归已合并，真实容量验证待补 | #627 并发闭环和 #632 生命周期回归覆盖合成容量阶梯、突发、收缩、恢复、流完成/中断、取消、超时、hedge 与重试切换；租约重复释放检查通过 | 在授权隔离池验证持续稳定、快速收缩和渐进恢复；继续确认跨 isolate 的实际容量边界 |
| T04 动态重试预算 | 离线预算与故障域分层分类已实现，当前变更待中央门禁 | #632 引入自适应预算；`classifyRequestFailureDomains` 统一输出 Tier 重试凭据、模型家族回退凭据和 Provider 范围；定向测试覆盖普通 5xx 的 Provider 优先及 Tier 隔离 | 完成当前变更的中央门禁；之后在真实负载验证无重试风暴或重复交付 |
| T05 运行状态和生命周期 | 最新 main 源码复核及中央 CI 通过 | #628 已收敛 Tier 1 状态投影；对合并提交 `b5aacf9` 的 Central CI Security、Linux 全量及 Main Write Guard 均成功 | staging 验证跨 isolate 状态寿命和运行时淘汰；本地 Node 模拟不能代替 Worker 生命周期 |
| T06 请求链路与 Worker 架构 | 已有局部优化，整体实证未完成 | 现有源码优化与风险边界记录于 [Free Workers 流式可靠性调参](free-worker-runtime-tuning.md)；本批没有新增逐请求远程状态调用 | 基于基线和 Cloudflare 指标继续审查热路径、分配、序列化、流式读取和 Worker 架构；只保留有测量支撑的优化 |
| T07 免费资源预算与自动调优 | 预算边界已记录，自动调优未完成 | [免费额度预算与统计边界](free-tier-budget.md) 区分平台限制、估算与实测，现有调参文档要求逐项对照 | 获得账户指标后建立预算输入、约束、建议/回滚及效果验证；未获得数据前不自动修改生产配置 |
| T08 Provider 发现到回滚 | 工作流已记录，运营闭环待授权验证 | [Provider Discovery](provider-discovery.md) 记录发现、脱敏校验、人工决策、配置 PR、staging 对照、受控放量和回滚 | 在获准环境完成一轮端到端证据链；保持 Discovery 只读，不把产物自动同步到运行配置 |
| T09 迁移与冗余清理 | 基线边界审计通过，增量审计未完成 | [模块边界审计](../architecture/module-boundary-audit.md) 记录既有 P1/P2 结论和有意保留的重复；当前变更遵循这些边界 | 完成 T00–T08 后，以调用关系、体积和行为证据审计转发层、重复模块、脚本与硬编码；集中提交有依据的清理 |
| T10 UI 与 API 回归 | 最新 main 的 API 全量门禁通过 | #632 的 `npm test` 为 48 suites、229/229；合并提交 `b5aacf9` 的中央 Linux 全量及 Security 通过；本批不涉及 Dashboard UI | 每次 PR 及合并后对受影响 API/界面补回归；界面改变时保存可复核的界面证据 |
| T11 综合验收与受控发布 | 最新 main 中央 CI 已通过，线上发布验收待授权环境 | 合并提交 `b5aacf9` 的 Central CI、Security、Main Write Guard 均成功；离线门禁与合成调度结果见本记录及离线验收记录 | 取得获准 staging 性能和受控发布证据；不以本地模拟替代生产性能结论 |

## 本次可复现门禁

2026-12-07，本地通过：

```text
npm test                                      48 suites, 229/229
npm run lint                                  exit 0（Biome 有仓库级信息提示）
npm run typecheck                             exit 0
npm run check:docs                            40 passed, 0 failed
npm run security:scan                         passed
npm run discovery:check                       schema valid
npm run check:provider-profiles               passed
npm run check:stream                          passed
node scripts/check-free-tier-efficiency.mjs   passed
node scripts/check-independent-retry-budget.mjs passed
node scripts/check-two-tier-runtime.mjs       passed
```

`npm run validate:merge` 当前未能完成：本机未缓存仓库固定版本的 Wrangler，网络访问受限，`check:deployment-config` 的 Wrangler dry-run 获取依赖超时。该门禁没有跳过或降级；需由中央 CI 在线环境重新验证。真实 Cloudflare 指标及 staging 压测也尚未取得授权环境证据。
