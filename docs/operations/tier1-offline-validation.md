# Tier 1 离线验收记录

## 范围与复现

本记录用于复核 Tier 1 调度评分与并发/额度闭环的离线行为，不代表 Cloudflare Worker、真实 Provider 或生产流量的性能数据。

在仓库根目录运行：

```powershell
node --expose-gc scripts/check-effective-model-reliability.mjs
node scripts/check-free-tier-efficiency.mjs
node scripts/check-independent-retry-budget.mjs
node scripts/check-two-tier-runtime.mjs
```

2026-12-07，本地 Node.js `v26.13.0` 的固定随机种子模拟结果：

| 验收集 | 固定/无请求上下文评分 | 现有自适应评分 | 结果 |
| --- | ---: | ---: | --- |
| 固定种子，1,000 个合成请求 | 成功率 0.587，交付 14,675 tokens，23.11 tokens/s | 成功率 0.993，交付 24,825 tokens，50.43 tokens/s | P95/P99 从 700/700 ms 降至 569.5/629.5 ms；派发放大从 1.438 降至 1.086 |
| 7 个种子 × 4 类工作负载 | 成功率 0.240，交付 131,425 tokens，8.35 tokens/s | 成功率 0.379，交付 348,321 tokens，22.63 tokens/s | 成功请求总数不降；跨工作负载平均 P95/P99 从 675.3/690.3 ms 降至 651.5/664.3 ms |
| 小批量、独立额度域 | 成功率 1.000，交付 28,000 tokens，34.38 tokens/s | 成功率 1.000，交付 28,000 tokens，44.34 tokens/s | P95/P99 从 501.1/561.1 ms 降至 405.9/457.3 ms |
| 常规批量、共享额度域 | 成功率 0.591，交付 103,425 tokens，23.23 tokens/s | 成功率 0.591，交付 103,425 tokens，23.23 tokens/s | P95/P99 均为 700/700 ms，未观察到收益 |
| 大请求体、低可用容量 | 成功率 0，交付 0 tokens，0 tokens/s | 成功率 0.646，交付 216,896 tokens，42.79 tokens/s | P95/P99 均为 1,000 ms |
| 截止时间紧的突发批量 | 两种评分成功率均为 0，交付均为 0 | 两种评分成功率均为 0，交付均为 0 | 评分没有弥补不足的请求预算 |

工作负载及种子定义位于 `scripts/check-effective-model-reliability.mjs`。模拟结果支持保留 #631 的现有评分策略，但只说明这些合成条件下的相对行为；常规共享额度与截止时间紧的场景没有观察到收益。

## 评分 CPU 与内存观测

同一次命令对无请求上下文和自适应请求上下文各运行 5 轮，每轮预热后评分 250,000 次，并在每次样本前后强制 GC。五次独立复跑的范围如下；记录的是本地 Node 进程观测，不是每次评分的分配量或 Worker 配额：

| 样本 | 单次命令中位墙钟范围 | 单次命令中位 CPU 范围 | 采样峰值堆增量范围 | GC 后保留堆差范围 |
| --- | ---: | ---: | ---: | ---: |
| 无请求上下文 | 10.9–29.2 ms | 16–31 ms | 4,109,520–4,137,736 B | -1,080–9,168 B |
| 自适应请求上下文 | 13.9–24.0 ms | 16–31 ms | 4,065,120–4,066,640 B | -1,880–15,216 B |

五次复跑的墙钟与 CPU 区间有明显重叠，因此这组本机数据不能证明策略带来或避免 CPU 开销；GC 后堆差也接近进程噪声。峰值包含运行时/JIT 基线。脚本保留测量代码，可在同一环境复跑；线上 CPU、内存、KV/D1 与实际吞吐仍须由获准的 Worker 真实环境基准补齐。

## 单个可用节点的选择开销

选择器先过滤协议、Surface、冷却及额度不符合的节点。仅剩一个候选时不会运行 P2C 或计算候选评分，但原实现仍为所有配置节点生成容量预测。现在单候选路径直接认领槽位并返回，保留该节点的资格判定、额度预留、租约和亲和更新。

在 Node.js `v26.13.0` 下，使用同一脚本交替运行 `main` 基线 `62ae4d0a0bafe7f8c2f727a58d1e64d086d277a1` 与候选 `96c8b19bd0cffef02470de5e625461ae04e4e2b0` 三轮。每轮有 20,000 次迭代和 9 个样本。工作负载为 256 个配置节点，其中只有一个可处理 OpenAI Chat，其余 255 个节点属于不同协议和额度域。表中主值为三轮各自中位数的中位数，括号列出三轮中位数范围：

| 版本 | 单次选择墙钟中位数 | 20,000 次墙钟中位数 | 20,000 次 CPU 中位数 | 三轮单次选择中位数范围 |
| --- | ---: | ---: | ---: | ---: |
| `main` 基线 | 26.89 µs | 537.74 ms | 609 ms | 26.42–32.99 µs |
| 候选改动 | 4.12 µs | 82.42 ms | 78 ms | 4.09–4.23 µs |

本机合成结果的墙钟中位数下降约 84.7%，本地进程 CPU 采样中位数下降约 87.2%。三轮所有样本的墙钟范围分别为基线 508.21–1,603.79 ms、候选 80.05–95.76 ms；基线样本有明显离群值，因此同时列出跨轮中位数范围。CPU 为 Node 进程采样值。该 Node 版本比仓库要求的 `26.13.1` 低一个补丁版本。这个工作负载不访问 Provider、Cloudflare、KV 或 D1，不能证明 Worker CPU、端到端延迟或生产吞吐收益。两种版本均从固定提交 SHA 加载，复现命令：

```powershell
git fetch origin pull/639/head
node scripts/benchmark-tier1-selection.mjs --scheduler-ref=62ae4d0a0bafe7f8c2f727a58d1e64d086d277a1 --node-counts=256 --eligible-counts=1 --iterations=20000 --samples=9
node scripts/benchmark-tier1-selection.mjs --scheduler-ref=96c8b19bd0cffef02470de5e625461ae04e4e2b0 --node-counts=256 --iterations=20000 --samples=9
```

## 少量可用节点下的额度域预测开销

当有多个可选节点时，选择器只会给可选节点评分，但原实现仍为所有配置 Tier 1 节点构造容量预测。现在按可选节点的额度域筛选预测工作集，同时将配置中属于这些额度域的所有节点保留在聚合中，避免拆分共享额度或漏计同组容量。

以下三轮配对使用 Node.js `v26.13.0`、每轮 20,000 次迭代和 9 个样本。固定基线为 PR #639 中合并到 `main` 的调度器源码 `96c8b19bd0cffef02470de5e625461ae04e4e2b0`；候选使用当前工作树。主值是三轮各自中位数的中位数，范围是三轮中位数范围：

| 256 配置节点中的可选数 | 主线单次选择中位数 | 候选单次选择中位数 | 墙钟变化 | 主线/候选 20,000 次 CPU 中位数 | 三轮单次选择中位数范围（主线 → 候选） |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 2 | 46.02 µs | 6.74 µs | 下降 85.4% | 922 / 141 ms | 36.70–55.76 → 6.71–7.36 µs |
| 16 | 71.55 µs | 11.18 µs | 下降 84.4% | 1,375 / 234 ms | 49.02–77.47 → 10.88–11.25 µs |

这些数值只表示该 Node 工作负载的墙钟和进程 CPU 采样，不表示 Worker CPU 或生产请求吞吐。基线样本有较大离群范围（2 个可选时墙钟 541.41–2,098.67 ms；16 个可选时 577.96–2,170.71 ms），所以报告跨轮中位数范围。Node 版本比仓库要求的 `26.13.1` 低一个补丁版本。

```powershell
git fetch origin pull/639/head
node scripts/benchmark-tier1-selection.mjs --scheduler-ref=96c8b19bd0cffef02470de5e625461ae04e4e2b0 --node-counts=256 --eligible-counts=2,16 --iterations=20000 --samples=9
node scripts/benchmark-tier1-selection.mjs --node-counts=256 --eligible-counts=2,16 --iterations=20000 --samples=9
```

## T01、T03 与 T04 额度、并发和重试闭环

下列验证全部使用内存中的伪造节点和配额报告，不访问 Provider、Cloudflare、KV、D1 或远程协调服务：

| 范围 | 可复现检查 | 验收证据 |
| --- | --- | --- |
| T01 配额预留与结算 | `node scripts/check-free-tier-efficiency.mjs` | 可信输出上限预留；实测 usage 只结算一次；dispatch 前失败退款、dispatch 后不退款；未知 token 消耗使该额度域暂不可选，直到新报告；请求/Token 余额分别保留 provider 报告和本地估值；旧 reservation 序号不能覆盖新反馈。 |
| T01 容量趋势 | 同上 | 两次 Token 额度报告和实际 usage 形成消耗/恢复速率、预计耗尽时间、可持续吞吐；趋势因子进入既有 Tier 1 评分，未知额度没有合成成正余量。 |
| T01 窗口恢复 | 同上 | 额度窗口重置或旧报告过期后，账户级新报告重新进入容量预测；无在途请求时按最新账户报告估算可用 Token，在途用量未知时仍保留未知估值。 |
| T02 完成时延 | 同上及 `node scripts/check-effective-model-reliability.mjs` | 截止时间因子使用直接的成功请求时延或 TTFT；并发请求吞吐倒数不再充当单请求完成时延。 |
| T03 并发闭环 | 同上 | 容量 2 与 8 的合成阶梯、启动突发、过载收缩、冷却期和渐进恢复；跨凭据共享额度域共用并发租约；重复释放不会减少在途计数。 |
| T03 生命周期 | 同上、`node scripts/check-hedge-cancel.mjs`、`node scripts/check-two-tier-runtime.mjs` | 流完成、断流、客户端取消、hedge 败方取消和重试切换均验证租约释放；所有并发 scope 最终回到零。 |
| T04 动态重试预算 | `node scripts/check-independent-retry-budget.mjs` | 同样的硬上限下比较正常/独立域、低成功概率、低置信样本、低剩余容量、短截止时间、放大派发、协议故障和高实时负载；隔离域按 quota domain 去重，预算拒绝后 slot 释放。 |
| T04 故障域 | `node scripts/check-independent-retry-budget.mjs`、`node scripts/check-effective-model-reliability.mjs` 及中央 AI Gateway 测试包 | 共享分类器分别计算 Tier 重试凭据域、模型家族回退凭据域和 Provider 域；覆盖普通 5xx 的 Provider 优先、Tier 边界、无替代 Provider 时回退以及额度域隔离。 |

重试预算的离线观测输出为：有利独立域 39、低成功概率 33、低置信成功样本 36、低容量 34、截止时间紧 36、派发已放大 36、协议故障 37、高实时重试负载 0。数值是固定活动请求计数下可获得的预算槽位，不是线上重试成功率。独立域上限、每请求槽位幂等和不透明/已提交流式输出不重试仍由回归脚本约束。

并发控制保持 isolate 内局部状态，额度趋势读取也只是现有本地运行状态投影；没有新增逐请求远程状态调用。故障注入的合成结果不代表真实 Provider 容量，过载后的真实恢复时间、Cloudflare CPU 与跨 isolate 并发仍需受控环境证据。
