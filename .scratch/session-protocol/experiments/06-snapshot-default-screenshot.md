# 06 / ADR §3.11 #4 — `snapshot` 缺省截图否证项预注册 A/B

- **Status: NOT RUN**（未取得任何 A/B 实测数据；本文件只含预注册内容与未跑原因，不编造结果）
- 归属：ticket 06 / ADR-0001 §3.4、§3.11 第 4 项（否证项）
- 记录时间：2026-12-16

## 1. 问题与假设（实现前预注册）

本票把 `snapshot.screenshot` 两面统一为引擎语义：**缺省截图**（`screenshot !== false`；`screenshot:false`
仍可关闭）。`screenshot_file` 存在时，宿主挂载 attachments 则 `attachSessionScreenshot` 自动附图（image
block），否则保留落盘路径 + 回执带 `screenshot_file`（文本 `screenshot: <path>`）。这否定了
`MAIN_DRIVER_IMPLEMENTATION_PLAN` 中「桥默认不截图」的旧决定（当时理由：attachments 未在桥测通 + 收益
待 A/B）。

**否证项假设**：`A/B6/A/B8` 中 agent 已 96–100% 显式传 `screenshot:true`，缺省化最多省一次显式传参，
**预期轮数收益≈0**；代价是单图约 0.6–0.9k tokens/步，非视觉用途的 `snapshot` 也会付图 token。

**证伪/回退条件**：若无轮数收益，或非视觉 snapshot 的多模态 token 成本显著，则回退为缺省不截图
（保留显式 `screenshot:true` 逃生口）。在 A/B 证成前，本票不把缺省化计入效率收益（一致性收益 only）。

## 2. 臂与变量

| 臂 | `snapshot` 缺省 | `screenshot:false` | `screenshot:true` |
|---|---|---|---|
| A（旧基线） | 不截图（桥旧缺省） | 不截图 | 截图 |
| B（本票） | 截图（`!== false`） | 不截图（逃生口） | 截图 |

- 只切换被检桥面缺省（临时本地实验配置），其余模型/决策源/站点/题面/隔离/工具描述/`observe.max` 缺省等
  两臂完全相同；不改生产默认之外的配置。
- 同任务同站点、同题面、零额外提示、隔离 profile/`$AMBERFLOW_HOME`/evidence；每臂 **3 次**，中位数+极差；
  污染轮作废重跑；保留原始 DSH 会话 `.jsonl` 与截图附件计数供 `tools/walkthrough-cost.ts` 复算。

## 3. 指标

**主指标**
- 总轮数 N、总 tokens、c₀/a_eff/M1/FAIL（`walkthrough-cost` 复算）；
- 显式 `screenshot:true` 参数调用次数（缺省化应至少不再需要显式传，但轮数是否减少是判据）；
- 每轮/整轮 snapshot 调用次数、image block 数、多模态 token 成本（图片约 0.6–0.9k tokens/图，按实际宿主
  计费/估算如实记录）。

**辅指标**
- 非视觉用途 snapshot 占比（仅需 DOM/pool 证据、不需要看图的调用）；
- 模型可见文本/结构化回执字节（`screenshot_file`、`screenshot_image` 引用字段）；
- 截图正确性：附件可读、路径事实保留、无 attachments 时落盘+路径回退、`screenshot:false` 无图无行；
- 失败/重试/额外读图轮数（`read_image` 等）。

**否证判定**：若 B 臂轮数/tokens 无改善（预期≈0），且非视觉 snapshot 的图片 token 成本显著 → 回退缺省
不截图（显式 `screenshot:true`），并记录负结果与回退决定。

## 4. 未跑原因（NOT RUN）

当前环境为离线代码仓库工作区：没有真实站点走查的 DSH 会话/模型 harness，也没有两臂真实会话日志与真实
附件用量可合规复算；**未执行 A/B、未采样、未编造任何数据**。本文件仅作预注册；待具备真实站点走查条件后
按第 2–3 节执行，并把原始会话/复算/回退决定追加到本目录。
