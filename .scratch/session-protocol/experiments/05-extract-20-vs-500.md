# 05 / ADR §3.11 #2 — `extract.max_items` 缺省 20 vs 500 预注册 A/B

- **Status: NOT RUN**（未取得任何 A/B 实测数据；本文件只含预注册内容与未跑原因，不编造结果）
- 归属：ticket 05（等待与提取效率语义）/ ADR-0001 §3.1–§3.2、§3.11 第 2 项
- 记录时间：2026-12-16

## 1. 问题与假设（实现前预注册）

`extract.max_items` 缺省由桥面 20 收到两面统一的 500 后，一次 `extract` 的结构化 `rows` 不再在桥面被
硬切到 20 行，而模型可见文本仍只显示 `EXTRACT_DISPLAY=20` 行（`… +N more` 按已显示行数计算下一页
`offset`）。本实验回答：

1. 在**同一真实站点、同一走查题面、同一模型/配置、同隔离条件**下，把 `extract` 缺省从 20 改成 500，
   是否减少翻页 / `save:true` / `extract` 轮数，或改善模型可见内容（`… +N more` 与续页 offset 的正确性）？
2. 结构化回执字节与 `save` 落盘的增长是否换来可证成的效率收益？
3. 宿主实际是否把结构化 `rows`/`values` 喂进模型上下文？（若宿主只喂渲染文本，500 行只增加桥
   stdout/JSON/落盘开销，不直接增加模型 token；这是本实验的因变量边界。）

**主假设**：缺省 500 减少多页数据的翻页/`save` 轮数；**否证条件**：若 A/B 显示轮数/模型 token 无改善，
而结构化回执字节/落盘显著增加且宿主不把结构化 `rows` 喂进模型，则 500 不构成效率收益，按 ADR 回退
（回到桥面 20 行硬切/缺省 20，或仅保留显式 `max_items` 的 500 能力）。

## 2. 臂与变量

| 臂 | 缺省 `max_items` | 结构化回执 `rows` | 模型可见文本 | 其它 |
|---|---|---|---|---|
| A（现状基线） | 20 | 最多 20 行（旧桥硬切） | 前 20 行 | 与 B 完全相同 |
| B（候选） | 500 | 最多 500 行（不硬切） | 前 20 行 | 与 A 完全相同 |

- **只切换被检默认**：A 臂用 `SESSION_EXTRACT_LIMITS.bridgeDefaultMax = 20`（或等价的临时本地实验开关），
  B 臂用本票默认 500；不改模型/决策源/站点/浏览器/隔离/工具描述/其它工具参数。
- A/B 两臂各跑 **3 次**（同任务同站点、同题面、零额外提示、隔离浏览器 profile 与
  `$AMBERFLOW_HOME`/evidence 目录；记录每轮 DSH 会话 `.jsonl` 供 `tools/walkthrough-cost.ts` 复算）。
  报告每臂中位数与极差，不用单次点估计；污染轮（读了仓库文档/被人工干预/服务端中断未标注）作废重跑。
- 若同一轮出现显式 `max_items` 调用，按调用实际值记录，不篡改；`save:true` 调用单独记账。

## 3. 指标

**主指标**
- 每次走查的 `extract` 调用轮数、翻页轮数（`offset>0` 的 extract）、`save:true` 调用轮数；
- 总轮数 / 总 tokens / `c0` / `a_eff` / M1 / FAIL（`tools/walkthrough-cost.ts` 复算口径，沿用 §24）；
- 模型可见文本的 extract 行数与 `… +N more` / 下一页 `offset` 是否正确（按已显示行数 `shown = min(rows.length, 20)`、
  `more = max(0, total − offset − shown)`、下一页 `offset = offset + shown` 核对；不跳过未显示行）。

**辅指标**
- 结构化 `rows` 回执 JSON 字节（单次 extract 与整轮累计）、桥 stdout/传输字节；
- `save:true` 落盘字节与行数（`extract-<n>.json`）、`truncated` 命中；
- 抽取正确性：字段值与页面/动作记录对照，分页不重不漏，`count` 与 `rows.length` 一致，`total`/`has_more` 保留；
- 宿主是否把结构化 `rows`/`values` 喂进模型：按实际宿主版本核对（见第 5 节静态核实与实验时复核）。

**因变量边界**：模型可见内容（文本）才是模型上下文成本；结构化 `values` 是否进入模型由宿主决定，不能只凭
桥返回 500 行就宣称 token 收益。

## 4. 判定与回退

- **支持保留 500**：3 次中位数显示翻页/`save` 轮数下降或模型可见覆盖/正确性提升，且总轮数/tokens 不退化，
  抽取正确性 100%。
- **回退（负结果）**：无轮数/模型 token 收益，结构化回执字节/落盘显著增加（或宿主把结构化 `rows` 喂进模型
  导致 token 上升），则按 ADR §3.11 回退桥面缺省到 20（并保留显式 `max_items` 1..500 能力），记录回退决定与数据。
- 中间结果 / 不可判定：如实记录，不宣称效率收益，交 lead 决策。

## 5. 宿主是否把结构化 `values` 喂进模型：静态核实（设计依据，非 A/B 结果）

已从当前 DSH core（`/root/deepseek-harness`）源码核实模型可见面：

- `packages/core/tools/src/pipeline.ts` 的 `createSuccessResult`：校验/冻结结构化 `value` 后调用
  `tool.output.render(args, value)`，产出 `content`（content blocks）；**`value` 与 `content` 分开保存**。
- `packages/core/tools/src/batch.ts` 的 `BatchSettlement.commit`：写入 `tool/result` 的
  `message: createToolResultMessage({ callId, content: result.content, isError })`——即持久化/进入模型上下文的
  是 `output.render` 的 ContentBlocks；结构化 `value` 不写入 `tool/result`（仅 `meta`/`error.info` 另存）。
- AmberFlow 桥 `amberflow_session` 的 `output.render` = `renderSessionContent(value)`，它只返回
  `renderSessionResult(value)` 的文本（+ 可选截图 image block）；`renderSessionResult` 对 extract 只输出
  前 `EXTRACT_DISPLAY=20` 行。故在 DSH core 这一宿主上，结构化 `rows`/`values` **不进模型上下文**。

**实验时仍须复核**：不同宿主/客户端版本可能把结构化 `value` 传给模型或以 `presentationMeta` 展示；A/B 必须
记录实际宿主版本与核实结论。若宿主确实喂入结构化 `rows`，则 500 行会直接增加 token，按第 3/4 节重算因变量。

## 6. 未跑原因（NOT RUN）

当前环境为代码仓库离线工作区：

- 没有可合规执行真实站点走查的 DSH 会话/模型 harness（无真实站点任务运行器、无实时模型与走查会话日志可复算）；
- `tools/walkthrough-cost.ts` 只能复算已有真实会话 `.jsonl`，本环境没有两臂的原始会话日志，不能生成或伪造；
- 因此 **未执行 A/B、没有采样、没有结果数据**；本文件仅作为预注册记录。待具备真实站点走查条件时，按第 2–4 节
  执行并把原始会话与 `walkthrough-cost` 复算结果追加到本目录（新文件/本文件追加均可，保留 A/B 臂标签与污染记录）。
