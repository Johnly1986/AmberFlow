# 「让 Agent 能正常使用 drive」架构评审

> 状态：**P0 已实施**（清单见 §4.1；实施相对评审有三处偏离，见文末「实施记录」）。范围：会话内托管
> 驾驶（`amberflow_session` 的 `drive` 系列 op）在 Agent 直接驾驶场景下的采用率与收尾问题。
>
> 证据基线（三轮子代理实测 + 语料 + 源码）：
> - 子代理会话记录：`$DSH_HOME/sessions/--root-coding-AmberFlow--/{a468786f…,26650669…,dce98911…}/session.v4.jsonl.zstd`
> - 引擎决策轨迹：`$AMBERFLOW_HOME/pilot/mxmrhe64-252871/pilot-trace.jsonl`、`mxmrjoeg-253636/pilot-trace.jsonl`
> - 会话动作与池：`$AMBERFLOW_HOME/session/{s-8DgQlb1y4b,s-RWu79lwSrp,s-yfTbXjW3Ig,s-aysm4rRBVc,s-SLJ1tAoN2u,s-iu4i2La9Cz}/`
> - 语料：`$AMBERFLOW_HOME/pilot/*/pilot-trace.jsonl`（212 条 handoff）
>
> 文中数量均为轨迹统计值或源码常量实测值，不是估计。红线：**完成只认信号**，模型票只是 advisory。

---

## 0. 结论摘要

| 项 | 结论 |
|---|---|
| **主因** | **契约缺口：drive 段的「达成态」没有可执行的出口。** 引擎把「动作成功 → 模型说没有下一个动作」编码成 `low_confidence` 交接（与「卡住」同一个停因、同一个弃权原因），而收据面唯一可执行的续法（`next:` 行）硬编码 `resume`；结构化的 `finish` 动作既不在文本面渲染、照抄也不可执行。Agent 读成失败 → 理性转手动。 |
| **推荐方案（一句话）** | **在桥面渲染层给「疑似达成」的交接一条可照抄的 `drive_command{cmd:"finish",signal:{…}}` 出口，并渲染本段已执行动作**——零引擎契约变更（停因闭集 / `abstain_reason` 闭集 / handoff 键集 / caps 表 / golden 全不动），单文件 + 单测试可回滚。 |
| 次因 | 产品缺陷三项：`open{goal}` 计入段配额且不拒绝不可动作目标（4/4 起驾驶的 open-goal 全部 0 步弃权）；收据不带本段动作列表；`drive_terminal` 文案在部署上不可执行（并发会话上限）。 |
| **不是**主因 | 提示面（run1 的 37 张成功手工回执**每张**都带 `DRIVE_NEXT` 提醒，仍 0 次 drive）、模型选点能力（run2 四个引擎动作全部成功，其中两段是零模型规则档）。 |
| 不做 | 让模型判完成；把 `model_abstain` 推断成 `arrival-suspected`；降 `conf_floor`；给 `unblock_actions.args` 加信号模板；本轮改 `MAX_SEGMENTS`。 |

---

## 1. 三轮实测基线（复核后）

| | run1（零提示） | run2（中性提示） | run3（中性提示） |
|---|---|---|---|
| 步数 / 工具调用 | 105 / 112 | 12 / 12 | 182 / 182 |
| `drive` 实调 | **0** | 3 | 5 |
| `open{goal}` 起驾驶 | 0 | 0（open 无 goal） | 4（另有 1 次被 `session_limit` 拒在 spawn 前） |
| 引擎段总数 | 0 | 3 | 9（8 交接 + 1 `drive_terminal`） |
| 引擎动作（成功/尝试） | 0 | **4 / 4** | 2 / 3 |
| 模型询问 | 0 | 5 | 11 |
| `drive_command` 实调 | 0 | 0 | **0** |
| `final_signal` / `expect_arrival` 声明 | 0 | 0 | **0** |
| 墙钟 | 13.2 min | ~1 min（上游 520 中断） | 26.5 min |

关键对照（同一子目标「应用菜单 → Maps」，同一站点同一地区）：

- run2 引擎：**2 步 / 3 次询问**——`pilot-trace.jsonl` 记 `model pick e1 conf 0.81 → click "Google apps" ok`、
  `model pick f1:e2 conf 0.93 → click "Maps, row 1 of 6…" ok → url_after=https://www.google.com/maps`（含跨源 iframe）。
- run1 手工：从 `open` 到点中 Maps 共 **15 个 agent 步**（explore / act×3 / observe×2 / snapshot×2 / read_image×2 / bash×4 / act）。
- run3：引擎在 iframe 目标上报 `not-actionable-or-covered`，**Agent 用 `act` 点同一元素同样失败**（`actions.jsonl` #3/#4），
  重开面板后成功（#5/#6）。

---

## 2. 根因分类

| # | 现象 | 类别 | 证据 |
|---|---|---|---|
| R1 | 引擎动作成功后仍以 `low_confidence` 交接（run2 3/3、run3 全部成功段） | **契约缺口（主因）** | `pilot-runtime` 的 `selectTool`：动作成功 → 下一步 `select` → 模型 abstain → `b.stopCode = "low_confidence"`；`abstainReasonOf` 把它归成 `no-valid-target` |
| R2 | `next:` 行永远只给 `resume` | **契约缺口（主因，同一条链）** | 桥 `renderSessionResult` 的 `continueLine` 是无条件模板，只随 `resume_actions` 有无变化 |
| R3 | 结构化 `unblock_actions:[{cmd:"finish",args:{}}]` 对模型不可见、且照抄不可执行 | **契约缺口（主因，同一条链）** | 桥工具 `render` 只产出 text；`renderSessionResult` 不渲染 `unblock_actions`；`pilot-commands` 的 `finish` 无信号时回 `config_error: finish needs a signal`；`projectHandoff` 的 `unblock_actions` 投影只透 `args.value` |
| R4 | `arrival-suspected` 语料 0 次 | **契约缺口（认知修正）** | 生产者唯一 = `selectTool` 里 `this.expectArrival !== null && expectArrivalHit(...)`；`$AMBERFLOW_HOME/pilot/**` 中 `expect_arrival` 字符串 **0 命中** → 从未被喂过，不是「该产生而没产生」 |
| R5 | `no-valid-target` 语义重载（池空 vs 模型弃权同值） | 契约缺口（潜在） | `abstainReasonOf` 两条分支同值；`unblockActionsOf` 对两者都给 `finish`。语料 38 条**全部**是 `model_abstain`（`pool_size≠0`），池空 0 条 → 目前未造成实际误判 |
| R6 | `open{goal}` 计入 `MAX_SEGMENTS`，且不可动作目标 0 步弃权 | **产品缺陷** | `session-driver.start()` 段终态 + 新 goal 才判 `segment >= MAX_SEGMENTS`；`open{goal}` 经桥 `driveOp` 起第 1 段。run3 的 4 次 open-goal（「若出现弹窗则接受」「等待加载确认评论区域」×3）全部 0 步弃权 |
| R7 | 收据不带本段做了什么 | **产品缺陷** | 文本面只有 `url/steps/model_asks/segment/handoff/unblock/resume/next/evidence`；Agent 只能 observe（run3 step5 原话「One step happened — maybe it clicked something」） |
| R8 | `drive_terminal` 不可执行 | **产品缺陷** | run3 撞段上限后，桥面 `open` 报 `session_limit — max 2 concurrent session(s)`；收据只说「start a new session」 |
| R9 | run1 零 drive（推理 7 次提到 drive、7 次否决） | **提示与文档 + 任务形状** | 37 张成功手工回执每张都带 `DRIVE_NEXT`（`op:"drive" … is the product default`）仍 0 次；否决理由恒为「slow/unreliable/不精确」，零实测 |
| R10 | 模型在 iframe 关闭态目标上弃权 | **模型行为 + 任务形状** | run3 段3；Agent 手动同样失败 → 不是引擎独有问题 |
| R11 | 5 家餐厅 × 详情 × 评论的量级 | **任务形状** | 状态型子目标（筛选已应用 / 评论可见）必须看页面才能判断达成 |

### 2.1 主因论证

**为什么是 R1–R3 而不是别的：**

1. **它是每一次 drive 段都会撞上的**。run2 的 3 段、run3 的 5 个成功段，**全部**以 handoff 收尾；弃权分 0.48–0.98
   （run3 段2 是 0.45 vs 0.48 的近似平票），收据自陈「本段未声明 final_signal / expect_arrival：无法裁决完成」。
2. **它直接生产「转手动」**。5/5 次 drive 之后的动作序列都是 `observe/snapshot → read_image/bash → act`：
   交接逼 Agent 先观察（收据不给动作），观察完手里已有具体 hint，此时 `act` 一次调用确定性返回，
   而 `resume` 要重进模型循环赌结果 → **交接本身把 Agent 永久推回手动**。
3. **去掉它，其余问题降级为成本问题**。R6/R7/R8 是「多花几步 / 多开一个会话」；R9 是先验；
   只有 R1–R3 让「引擎做成了」这件事**在调用方眼里等于失败**。run3 在撞段上限后写下决定性的一句
   （「deterministic acts, no model segments needed」），此后 118 步零 drive。
4. **反证检验**：如果主因是「模型不会选」，run2 不该出现 4/4 动作成功、其中两段 `picked_by=rule`（零模型）；
   如果主因是「提示不够」，run1 不该在 37 次显式提醒后仍然 0 次 drive。

### 2.2 `arrival-suspected` 的生产者（专项回答）

- **谁产生**：`pilot-runtime.selectTool` —— 抽池后、**任何选点之前**判
  `this.expectArrival !== null && expectArrivalHit(b.urlNow, this.expectArrival)`，命中即
  `this.arrivalSuspected = true; b.stopCode = "low_confidence"`，**零模型调用**；
  `abstainReasonOf` 见到 `arrivalSuspected === true` 才返回 `arrival-suspected`。
- **为什么 0 次**：`this.expectArrival` 只来自调用方声明（`drive.expect_arrival` / `PilotOptions.expectArrival`）。
  三轮子代理 **0 次声明**；整个语料目录 `expect_arrival` 字符串 **0 命中**。
  机制本身是活的——`tools/verify-pilot.ts` 的 `scenarioExpectArrival` 用本地夹具覆盖了它
  （断言 `abstain_reason === "arrival-suspected"` + `unblock_actions` 给 `finish` + 摘要含「已到站」）。
- **推论**：它**不是**模型侧或规则侧的推断，也不该是。把 `model_abstain` 推断成 `arrival-suspected`
  会把猜测写进 `pilot-attribution` 自述的「引擎可核对的事实」归因面——**不做**（见 §6）。

---

## 3. 方案空间与对比

### 3.1 收据面

| 方案 | 做法 | 取舍 | 判定 |
|---|---|---|---|
| **A1** | `next:` 按**交接事实**分流：`abstain_reason ∈ {no-valid-target, arrival-suspected}` 且 `unblock_actions` 含 `finish`（即无 `modal-blocking`）→ 给「先核对页面；成立就 `drive_command{cmd:"finish",signal:{…}}`；未达成才 `resume`」；其余逐字节不变 | 纯桥面渲染；不动引擎契约、不动 handoff 键集。既有断言 `line.length <= 200` 需守住（建议 finish 指引独立成行） | **推荐（P0）** |
| A2 | 文本面渲染 `unblock_actions` 行，并对 `finish` 补「needs a signal」的可照抄形状（信号位用 `<…>` 占位，与 `resume value` 的 `<键名>` 占位纪律一致，绝不发明值） | 让结构化事实可见；不碰 `projectHandoff`（其 `args` 投影只透 `value`） | **推荐（P0，与 A1 同批）** |
| A3 | 收据补一行本段动作摘要（从响应里已有的 `events` 中 `type:"drive"` 行取 `op/target/ok`） | 省掉 Agent 的「observe 一次才知道引擎做了什么」；纯渲染增量 | **推荐（P0）** |
| A4 | 给 `unblock_actions.args` 加信号模板 | 破 `verify-pilot` 的「the session projection keeps the finish action (no invented args key)」断言 + 破「投影只透 `value`」纪律 | **不做** |
| A5 | `open{goal}` 不计段配额 | 改 `session-driver.start()` 段语义 → 动 `verify-session-drive` 的 `scenarioSegmentCap`（钉死 4 段 + reason 文案） | 缓（P1，需 lane 同步） |
| A6 | 入口拒绝「等待/确认/若出现则」类 goal | 判据是词面表 = 过拟合风险 + 误伤合法目标 | **不做** |

### 3.2 停因 / 弃权面

| 方案 | 做法 | 取舍 | 判定 |
|---|---|---|---|
| B1 | 保持 `arrival-suspected` 纯声明式；只把「知道终点 URL 就声明 `expect_arrival`」写进收据/描述 | 不碰闭集；`expect_arrival` 命中零模型调用即停 | **推荐（P0 提示面）** |
| B2 | `model_abstain`（本段已有成功动作、无 precondition）改报 `arrival-suspected` | 把猜测写进「引擎可核对的事实」；且 `no-valid-target` 与 `arrival-suspected` 在 `unblockActionsOf` 里同权，改值不改变建议 | **不做** |
| B3 | 修 `unblockActionsOf`：池空（`pool_size === 0`）不给 `finish`（抽取/入口问题不是达成） | 语义更诚实；需在 `verify-pilot` 加一条断言。语料里该分支 0 条实测 | 缓（P1，低优先） |
| B4 | 新增停因 / 新增 `abstain_reason` 值 | 破 13 值 / 4 值闭集 | **不做（红线）** |

### 3.3 信号面：Agent 不知道页面长什么样时，`final_signal` 从哪来

| 方案 | 做法 | 取舍 | 判定 |
|---|---|---|---|
| **C1** | 两条现成通道写进收据：① 导航型子目标声明 `expect_arrival`（host+path，零模型调用即停）；② 状态型子目标在交接后 `observe`/`explore` 一次，再用 `drive_command{cmd:"finish",signal:{…}}` 现场声明（`pilot-commands` 校验 `validateSignalSpec` → `checkSignal` 裁决 → `proof:"agent_declared"`） | 不破红线：信号仍由调用方声明、`checkSignal` 裁决；`finish` 是**一次调用、零模型询问、不占新段** | **推荐（P0）** |
| C2 | 教 Agent 用 `explore` 的 `final_signal_held`（只读探测**已声明**信号是否成立） | 已有能力（`session-explore` 在 `declaredSignal` 时探 `finalSignalHeldImpl`）；不能回答「该声明什么」 | 推荐（P0 提示面，与 C1 同批） |
| C3 | 引擎在「模型弃权 + 本段已有成功动作」时用 `signal-induction` 提候选信号 | ① `captureStates` 仅 `--record` 会话开启（`session-driver` 传 `captureStates`）；② 归纳信号来自 before/after 差分，**任何**动作都会产生差分 → 过拟合风险（仓库已有 `verify:rule-vocab` 泛化/过拟合护栏）；③ 需新增候选承载面（`signal_source` 现为单值 `"predeclared"`） | **不做（本轮）**；若做，候选只进文本面、仍须调用方声明 + `checkSignal` 裁决 |
| C4 | 复用 `completion.attest` consult（`policy.completion.attest:true` → 信号成立时挂 `kind:"attest"` consult → `drive_command{cmd:"answer",consult_id,answer:"approve"}`） | 它是**已成立信号之上的人工见证**，不解决「信号从哪来」；caller 只能收紧（`pilot-policy` 已允许 `completion.attest:true`） | 不解决本问题；不纳入 |

### 3.4 段配额面

> **交互提醒**：`finish` 成功即**收尾当前段**（`pilot-commands` 的 `case "finish"` 置 `finished` 并回 `close`），
> 继续做下一个子目标必须 `drive` 带新 goal = **下一段**。因此「每个子目标一段 + `finish` 收口」的模式会让
> `MAX_SEGMENTS` 更快成为约束：本轮任务量级（导航 2 段 + 筛选 1–3 段 + 5 家 × 详情/评论 2 段）远超 4 段。
> 这不影响 P0 的正确性，但决定了 P0 的收益集中在**前几段导航型子目标**（见 §6.1 反证 1）。

| 方案 | 做法 | 取舍 | 判定 |
|---|---|---|---|
| D1 | 提高 `MAX_SEGMENTS` 常量 | `verify-session-drive` 的 `scenarioSegmentCap` 钉死 4（断言 reason 含 `4` / `MAX_SEGMENTS` / `new session`、段号不再增长、超限后 `resume` 同样 `drive_terminal`）；常量注释自述「段数是引擎的生命周期事实，不由调用方调」 | 缓（需 lane 同步 + 证据链评估） |
| D2 | 会话级声明 `max_segments`（`open` 一次，不进 `drive` 请求） | 新请求字段 = 契约变更（`run-args-contract` 生成链 + schema-gen） | 缓（P2） |
| **D3** | 不改配额；把 `drive_terminal` 的**桥面文案**改成可执行：先 `close` 释放并发（部署 `maxSessions` 可低至 2），再 `open` 同一 URL 续做 | 零契约变更；把「开新会话」从口号变成可照抄步骤 | **推荐（P0）** |

### 3.5 提示面

| 方案 | 做法 | 取舍 | 判定 |
|---|---|---|---|
| E1 | 工具描述 `drive` 段补一句「drive 做完了会交接（不是失败）；交接后先判断达成，成立就 `finish{signal}`」 | 工具描述进模型上下文 = **提示词改动 → DC5② = D7 全套**（version+1 + `tools/golden/prompts` 快照 + 真站 A/B 一条） | P2（走 D7） |
| E2 | `docs/AGENT_INTERFACE.md` 补「交接 → 达成判定 → finish / resume」决策树 | 文档面，不进模型上下文；但桥面文本才是 Agent 唯一可见面（`render` 只产出 text） | **推荐（P0 文档）** |
| E3 | 继续加强「该用 drive」的提醒 | run1 已有 37 次提醒仍 0 次 → 无效 | **不做** |

---

## 4. 推荐方案落地清单

### 4.1 P0：达成态可执行出口（零引擎契约变更）

**改哪些既有文件**

| 文件 | 职责与改动 |
|---|---|
| `integrations/dsh-bridge/src/index.ts`（`renderSessionResult` 的 `drive`/`drive_command`/`drive_status`/`drive_close` 分支） | ① `next:` 按 `handoff.abstain_reason` + `handoff.unblock_actions` 分流（达成分支给 finish 指引，其余逐字节不变）；② 新增 `unblock_actions:` 文本行，`finish` 动作附「needs a signal」的可照抄形状（`<…>` 占位）；③ 新增本段动作摘要行（取 `value.events` 中 `type:"drive"` 行）；④ `drive_terminal` 的桥面文案补「先 close 再 open 同 URL（并发上限）」 |
| `integrations/dsh-bridge/test/passthrough.test.ts` | 同步既有断言（handoff 续驾行、bare handoff 行、`line.length <= 200`），并新增：达成态交接含 finish 指引 + 信号占位；未达成态逐字节不变；无交接回执不出现新行 |
| `docs/AGENT_INTERFACE.md` | 补「交接后该 finish 还是 resume」的决策树；标注桥面文本是 Agent 唯一可见面 |

**不改**：`src/**`（引擎/驾驶/契约/投影/caps/golden 全不动）、`PILOT_STOP_CODES`、`PILOT_ABSTAIN_REASONS`、
handoff 顶层键集、`SESSION_HANDOFF_CAP_TABLE`、行数棘轮文件（`executor.ts` 2811 / `executor-pure.ts` 938 /
`executor-phases-c.ts` 800 / `pool-js.ts` 907 / `extraction.ts` 1072 / `pilot-runtime.ts` 788）。

**契约同步清单（P0 会红的）**

- `npm run bridge:test`（`passthrough.test.ts` 的续驾行断言）——必改。
- `npm run check` 的「契约生成物一致性」：P0 不动 `schema-gen` 的表来源（`SIGNAL_OPS`/`COMMAND_OPS`/`nextForStop`），
  若新增一条 `CTX_FACTS` 语义事实则需重生成 `amber schema ctx` 快照——**建议本轮不加事实条目**，避免动生成物。
- `verify:pilot` / `verify:session-drive` / `verify:app-stop-context` / `verify:decision-*`：**不应红**（P0 不碰引擎）。

**验收指标（可量化，基线来自本轮三轮）**

| 指标 | 基线 | 目标 |
|---|---|---|
| 达成态交接后 1 次调用内 `finish` 的比例 | 0 / 8 | ≥ 1/2（同一任务重跑） |
| `drive_command{cmd:"finish"}` 实调次数 | 0 | ≥ 1 / 达成态交接 |
| `drive_command` 总实调 / 交接数 | 0 / 11 | ≥ 1/3 |
| 引擎动作占会话动作比（`actions.jsonl` 中 engine-picked / 全部） | run3 = 3/32（四个会话合计） | ≥ 1/2（导航型子目标） |
| `open{goal}` 0 步弃权率 | 4/4 | ≤ 1/2（靠不给不可动作 goal） |
| 转手动步数占比（drive 段之后的手工 op / 总步） | run3 118/182 | 下降（导航型阶段） |

**验证 lane**：复用 `npm run bridge:test`（渲染面单测，毫秒级）+ 一条真实站点 A/B（Maps 应用菜单→分类切换，
`npm run test -- --tier core` 或新增一条 `online/cases/core` 用例；本轮只作观察，不作门禁）。

**回滚**：P0 全部落在 `renderSessionResult` + 其测试 + 一段文档；回滚 = 还原这三处，
无引擎/契约/生成物残留（未改 `src/**`，未新增文件）。

### 4.2 P1：语义与配额修正（需 lane 同步，不需提示词版本）

1. `unblockActionsOf`：池空（`pool_size === 0`）不给 `finish`；`verify-pilot` 加一条断言。
2. `open{goal}` 的桥面描述补「goal 必须可动作（引擎选元素并执行；它不能『等待并确认』）」——**描述面**，
   不改段配额语义。
3. 若要真正解决段配额：改 `MAX_SEGMENTS` 或加会话级声明 → 走 DC5③（seam 变更，先改 `docs/MAINLINE.md`）
   + `verify-session-drive` 的 `scenarioSegmentCap` 同步。

### 4.3 P2：提示词面（DC5② = D7 全套）

工具描述 `drive` 段补「交接 ≠ 失败；达成就 `finish{signal}`」。**必须**走：契约版本 +1 +
`tools/golden/prompts` 快照 + 一条真实站点 A/B（同 label 七选一 + 停因恢复两条锚）。

---

## 5. 分期与 go/no-go

| 期 | 内容 | 风险 | go/no-go 门 |
|---|---|---|---|
| **P0** | 桥面渲染三件套（next 分流 / unblock_actions 行 / 本段动作行）+ `drive_terminal` 可执行文案 + 文档决策树 | 低（单文件 + 单测试，不碰引擎） | ① `bridge:test` 绿；② `npm run check` 绿；③ 同一 Maps 任务重跑，`finish` 实调 ≥ 1 且五家数据仍交付；④ 未达成态回执逐字节不变 |
| **P1** | 池空不给 `finish`；`open.goal` 描述补「必须可动作」；（可选）段配额 | 中（动 `verify-pilot` / `verify-session-drive` 断言） | ① 两条 lane 同步后绿；② 语料回放：38 条 `no-valid-target` 的 `unblock_actions` 不变（它们全是 `model_abstain`） |
| **P2** | 工具描述改写 | 中（提示词面 = D7 全套） | ① version+1 + prompts 快照一致；② 真站 A/B：达成态交接后的 `finish` 率上升，且停因分布不恶化 |
| **P3** | 引擎提候选信号（`signal-induction` 运行期） | 高（过拟合 + 新承载面） | 仅当 P0/P1 后「达成态交接」仍 >50% 未被 `finish` 收口时才启动；需先证明 `captureStates` 可在非 `--record` 会话开启 |

---

## 6. 反证与不做清单

### 6.1 什么情况下这个方案是错的

1. **如果 Agent 只是需要更便宜的观察手段，加信号救不了采用率。** run3 的成本大头是观察：
   27 次 `snapshot` + 14 次 `read_image` + 35 次 `read` + 40 次 `bash`。状态型子目标（筛选已应用、评论可见）
   **必须**看页面才能判断达成，`finish{signal}` 只是把「看了之后怎么办」变便宜，不减少「要看」。
   若重跑后 `finish` 率上去了但总步数不降，说明瓶颈在观察成本而非完成裁决 → 应转而做观察面
   （例如把交接证据里的截图/池快照直接渲染成文本摘要），而不是继续加信号。
2. **如果「引擎做成了」其实只是 run2 的偶然。** run2 段1 的跨 iframe 点击成功，run3 同一动作失败
   （面板被 Agent 多点一次关掉）。若真实站点 A/B 显示引擎在同类目标上的成功率并不高于 Agent 手动，
   那 P0 只是在把一个不稳定的收益包装成出口——此时更该做的是**目标粒度**约定（把「开面板 + 点 Maps」
   合成一段，别拆），而不是收据。
3. **如果调用方根本不读文本。** 桥工具只返回 text；若宿主把结构化 `value` 也喂给模型，
   `unblock_actions` 其实可见，P0 的 A2 收益归零（但 A1/A3 仍在）。

### 6.2 不做清单（附理由）

| 不做 | 理由 |
|---|---|
| 让模型判定完成 | 红线：完成只认信号，模型票 advisory |
| `model_abstain` → `arrival-suspected` | 把猜测写进「引擎可核对的事实」归因面；且两者在 `unblockActionsOf` 同权，改值不改建议 |
| 新增停因 / 新增 `abstain_reason` 值 / 新增 handoff 顶层键 / 动 caps 表 | 闭集与 caps 纪律 |
| 降 `conf_floor` | 弃权在 `passesFloor` 之前短路（`decision-ask` 的 `choiceRef === null → abstained`），改闸门不改变弃权 |
| `unblock_actions.args` 加信号模板 | 破 `verify-pilot` 的「no invented args key」+ `projectHandoff` 只透 `value` 的纪律；文本面给模板更安全 |
| 本轮改 `MAX_SEGMENTS` | lane 钉死 + 证据链理由（常量注释自述不由调用方调） |
| 入口词面拒绝「等待/确认」类 goal | 词面表 = 过拟合 + 误伤 |
| 给 drive 加自动重试/自愈 | 把交接语义变成隐式推进，破坏「卡住停驶交接」 |

---

## 7. 实测与既有结论不符之处

| # | 既有结论 | 实测 | 影响 |
|---|---|---|---|
| 1 | `arrival-suspected` 机制端到端存在但 0 次触发（谁该产生它？） | 生产者**唯一**是 `selectTool` 的 `this.expectArrival !== null && expectArrivalHit(...)`（声明式、零模型）；语料目录中 `expect_arrival` 字符串 **0 命中** → **从未被喂过**，不是「该产生而没产生」。`verify-pilot` 的 `scenarioExpectArrival` 用夹具覆盖了它 | 修正归因：不要去「接上模型侧推断」，要去**让调用方声明** |
| 2 | run3 「5/5 的 open goal 全部 0 步弃权」 | **5 次 `open{goal}` 中 1 次被 `session_limit`（max 2 并发）拒在 spawn 前**，真正起驾驶的 4 次全部 0 步弃权 | off-by-one；且暴露并发上限这条独立约束 |
| 3 | 「11 张 handoff 收据的 `next:` 全部是 `resume`」 | **成立**（run2 3 + run3 8），但更重的一条被漏掉：`unblock_actions` **在文本面根本不渲染**，且桥工具 `render` 只产出 text → 结构化 `{cmd:"finish"}` 对模型**完全不可见** | 收据面缺口比原判断更大 |
| 4 | 「`unblock_actions` 给了 `finish` 就够」 | **不成立**：`{cmd:"finish",args:{}}` 照抄会被 `pilot-commands` 结构化拒绝（`finish needs a signal`）；`projectHandoff` 的投影只透 `args.value`，信号模板**无法**经 `unblock_actions` 传到调用方。唯一可执行形状是 `drive_command{cmd:"finish",signal:{…}}` | 方案必须给**可照抄的调用形状**，不能只渲染结构化动作 |
| 5 | 「run1 手工 16 步 vs 引擎 2 步」 | run1 从 `open` 到点中 Maps 是 **15 个 agent 步**（不含 `open`）；run2 引擎 2 步 / 3 次询问 | 方向成立，数字精确化 |
| 6 | 「`MAX_SEGMENTS=4` 是硬墙」 | 成立，且**把 `open{goal}` 算进配额**（s-yfTbXjW3Ig：open-goal=段1 + 3 次 drive=段2/3/4 → 第 4 次 drive 直接 `drive_terminal`）；「开新会话」在部署上会撞 `session_limit` | 段配额与并发上限是两条独立约束 |
| 7 | 「drive 做成了最难的一步」 | 成立且可量化（run2 段1 两步、含跨源 iframe；段2/段3 是 `picked_by=rule` 零模型）。但 run3 同一动作失败，**Agent 手动同样失败** → 不是「引擎稳定更强」，而是「目标合成一段时引擎能自开面板再点；拆成两段时拿到的是关闭态」 | 结论要带条件：目标粒度决定成败 |
| 8 | 「run1 零 drive 是提示问题」 | **部分推翻**：run1 的 37 张成功手工回执**每张**都带 `DRIVE_NEXT` 提醒，仍 0 次 drive → 提示不是瓶颈；瓶颈是它对 drive 后果的先验（7 次提及、7 次否决、零实测）+ 缺少达成态出口 | P2（提示词面）优先级应低于 P0 |

---

## 8. 证据索引

| 事实 | 位置 |
|---|---|
| 段上限与段终态分支 | `src/app/session-driver.ts`（`MAX_SEGMENTS`、`start()` 的 `segmentEnded`/`segment >= MAX_SEGMENTS`、`completionUnjudged`、`handoffOpenReply`） |
| 到站判定与生产者 | `src/app/pilot-route.ts`（`expectArrivalHit`）、`src/app/pilot-runtime.ts`（`selectTool` 的到站分支、`drive()` 的信号裁决与 attest consult） |
| 弃权归因与 finish 动作 | `src/app/pilot-attribution.ts`（`abstainReasonOf`、`unblockActionsOf`、`attributionFacts`） |
| 解锁文案闭集 | `src/app/pilot-unblock.ts`（`baseUnblockHints` 的到站/弃权分支） |
| `finish` 语义 | `src/app/pilot-commands.ts`（`case "finish"`：需信号、信封先判、`proof` 预声明优先） |
| handoff 投影 | `src/app/session-driver-projection.ts`（`projectHandoff`：`unblock_actions` 只透 `args.value`） |
| 请求形状校验 | `src/app/session-runtime-contract.ts`（`driveStartProblem`、`driveCommandProblem`、`driveCommandLine` 白名单） |
| 桥面渲染与工具描述 | `integrations/dsh-bridge/src/index.ts`（`renderSessionResult` 的 `continueLine`、工具 `render` 只产出 text、`drive` 参数描述）、`integrations/dsh-bridge/src/session.ts`（`DRIVE_NEXT`、`open{goal}` → `driveOp`、`session_limit`） |
| 只读信号探测 | `src/app/session-explore.ts`（`final_signal_held`） |
| 策略面 | `src/app/pilot-policy.ts`（caller 只能收紧，`completion.attest` 可开） |
| 契约闭集 | `src/app/pilot-contract.ts`（`PILOT_STOP_CODES` 13 值、`PILOT_ABSTAIN_REASONS` 4 值、`PILOT_PROOFS`） |
| lane 断言 | `tools/verify-pilot.ts`（`scenarioExpectArrival`、弃权给 `finish`、`no invented args key`、covered 不给 finish）、`tools/verify-session-drive.ts`（`scenarioSegmentCap`）、`integrations/dsh-bridge/test/passthrough.test.ts`（续驾行） |

---

## 9. 实施记录（相对本评审的偏离）

P0 已按 §4.1 落地，实施中相对评审做了三处调整：

1. **`actions:` 行的渲染范围比 A3 宽**：渲染在**所有**「有交接且响应含 `type:"drive"` 事件」的回执上，
   不只疑似达成档。理由：agent 恰恰在**非达成**交接（遮挡 / 弃权 / 无 finish）时更需要知道引擎做了什么，
   否则只能再 `observe` 一次——那正是本评审 §6.1 反证 1 说的观察成本。`unblock_actions:` 仍只在疑似
   达成档（它承载的是 finish 形状，不是通用事实）。无交接的回执不出现任何新行。
2. **`next:` 不分档（偏离 A1）**：达成档不改写 `next:`，而是新增独立的 `finish:` 行（排在 `next:` 之前）。
   理由：A1 的写法要守住 `next:` ≤200 字符就得丢掉护栏句「act is one step, not a continuation」，
   而那句在达成档同样需要。`next:` 因此对所有交接档与实施前逐字节相同。
3. **评审之外新增一处引擎修复**：`redirect` 作废段级 `final_signal` / `expect_arrival`（`redirectReset()`
   + 会话面 `session-driver` 的段级副本同步清空）。起因是 P0 让 `finish` 路径变可执行之后，旧语境信号
   跨 `redirect` 裁决新页面会造成**假完成**。修完留下的缺口（engine 面 redirect 后无重新声明通道）与
   后续方案见 `docs/MAIN_DRIVER_IMPLEMENTATION_PLAN.md` §15 的 W3 陷阱②与 W3d。
