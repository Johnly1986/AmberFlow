# 决策引擎主驾 · Agent 副驾/护栏：实施方案

> 状态：**实施计划稿**（2026-11-29）。输入：`docs/MAIN_DRIVER_DIRECTION.md`（方向）、
> `docs/DECISION_ENGINE_TREE_DESIGN.md`（三层与状态机）、`docs/DECISION_ENGINE_ROADMAP.md`
> （F 排期）、`docs/WALKTHROUGH_TAKEOVER_ASSESSMENT.md`（实测基线）、`docs/INTERVENTION_RESCUE_MODULE.md`
> （求援合同先例）。
> 本文把方向落成**可施工的批次、工作项、验收与回滚**；机制细节不重复，只写"改哪里、怎么验"。
> 事实基线：提交 `8b93e24`（2026-11-28）。锚点一律用符号名，不用行号。

---

## 0. 总览

**目标**：让「零介入重放」可测、让「护栏」可挂、让「legs」可声明。
**范围**：P0–P4 是本计划；P5（学习/信任）只做接口预留。
**排序原则**：任何指标在「真相未修」时都会撒谎——P0 是测量仪器的校准，不是能力。

```
P0 真相修复 ──┬─> P1 命名与回环 ──> P2 F2b 复测 ──┬─> P3 监督点 v1 ──> P4 legs ──> P5 预留
              │                                    │
              └─ 新 lane: verify:pilot-loop        └─ go/no-go 门（不过就改口径/停）
```

| 批次 | 主题 | 估算（人日） | 出口判据 |
|---|---|---|---|
| **P0** | 产物链 + 证明分层 + 降级可见 + 归因 | 5–7 | 夹具上「导出 → 零介入重放」全绿 |
| **P1** | 命名（四义）+ 真发 retry + 结构化解锁建议 | 5–7 | 失败 100% 可命名；retry 真触发 |
| **P2** | F2b 真站复测 + 成本/介入税统计 | 3–5 | 报告出来，且过 go/no-go |
| **P3** | 策略对象 + 终点见证 + 风险 waiver | 10–15 | 无 waiver 必 deny；见证可拒；咨询 ≤2/leg |
| **P4** | legs + 每 leg 预算 + `on_stop` | 10–15 | 跳一段不杀整趟；预算不串 |
| **P5** | 锚点学习 + 信任升级/降档（预留） | 持续 | 二次走查介入为 0 |

> 估算按"单人有上下文"计，含 lane 与文档，不含真站环境排障；误差 ±50%。
> **引擎层零 diff 是本计划的目标**：P0–P4 的改动全部落在应用层（`src/app/`）与桥投影；
> `src/engine/decision-tree.ts` 的 kind/结果闭集/walker 不动。

### 实施状态（滚动 · 每项以架构审查为完成门）

| 工作项 | 状态 | 证据 |
|---|---|---|
| **W-P0-1** 记录适配（pilot 动作 → 会话 `--record`；导出兼容读） | **✅ 已审查通过**（ACCEPT WITH NITS；nits 已修） | `verify:pilot-loop`：真会话 2 步 → `readRecord` → `exportSessionRecord` steps=2 → dry 通过；同 session 的 pilot trace 与会话 record **逐字段等价**；纯证据 trace 导出失败；`verify:session-drive` 七场景；`verify:pilot` 38/38；`npm run check` 绿 |
| **W-P0-2** done 归纳（`--induce` + invariant + draft） | **✅ 已审查通过**（ACCEPT WITH NITS；nits 已修） | `verify:pilot-loop` 4 组：两步全归纳 + 零介入真跑 + 不变量 held；混用手写 act 不绑错快照；空 record/非法 final-signal 失败；缺快照失败/draft；无 final_signal draft；非 induce 模板逐字节回归；捕获有界/熔断；`pilot-runtime` 791、`session-export` 795 行 |
| **W-P0-3** 证明分层（`verified`/`proof`/`signal_source`） | **✅ 已审查通过**（ACCEPT WITH NITS；nits 已修） | `verify:pilot` 39/39；`verify:session-drive` 八场景（会话面 finish → agent_declared）；`bridge:test` 39/39（signal 透传/`signal_source`/summary/status 证明）；桥/契约生成物同步 |
| **W-P0-4** 降级可见（`degraded`/`supervision`） | **✅ 已审查通过**（ACCEPT WITH NITS；nits 已修） | `verify:pilot` 41/41：403 → `provider_degraded`、本地工件缺 → `config_error`、装配失败 → `rules_only`、健康 run 无 `degraded`；`verify:session-drive` 九场景：真实不可达 provider → `drive_status`/`drive_close` 同键；`bridge:test` 39/39 |
| **W-P0-5** 归因键（`policy_refused`/`precondition_named`/`internal_error`） | **✅ 已审查通过**（ACCEPT WITH NITS；nits 已修） | `verify:pilot` 42/42：拒绝→顶层 `policy_refused` + drive 行 `risk_declined`；遮挡→`precondition_named:"modal-blocking"`（无 `low_confidence_kind`）；异常→evidence `internal_error`；`bridge:test` 39/39 |
| **W-P1-1** 弃权原因 + 四义闭环 | **✅ 已审查通过**（ACCEPT WITH NITS；nits 已修） | `verify:pilot` 43/43：池空→`abstain_reason:"no-valid-target"`；`needs_value`→`needs-human-value` + `unblock_actions` 键名占位；遮挡/全排除只出 `precondition_named`；桥/契约同步 |

---

## 1. 设计决定（先拍这 10 条，后面工作项都依赖它们）

| # | 决定 | 理由 | 替代方案（为何不选） |
|---|---|---|---|
| **D1** | **记录格式单一化**：pilot 动作适配成会话 `--record` 契约，`session export` 仍是唯一导出器；pilot trace 只作证据 | 一个消费者才不会被两套格式漂移咬；`readRecord` 只认顶层 `op`，适配器加平铺字段即可复用 | 让 `readRecord` 也认 pilot 嵌套行——两种格式长期并存，导出器分叉 |
| **D2** | **产物最小形态**：零接管导出单决策步；有接管/失败才加锚点（方向文档 §3.2） | 产物 = 不可再推导的知识；步骤可重推导，验收不能 | 一律导出录制步——确定性强但脆，且把偶然写死 |
| **D3** | **证明分层**：`pilot_end.ok` 语义不变；新增 `verified: boolean` + `proof: predeclared｜agent_declared｜none`；`finish{signal}` 只算 `attested` | 不破坏既有消费者；落地率只认 `verified` | 改 `ok` 语义——旧调用方全部受影响 |
| **D4** | **监督点复用 `suspend`**，v1 只在步边界（终点见证）；`risk` 先做**声明期 waiver**，不做 mid-walk 挂起 | `suspend` 返回即中止整次 walk，不是续跑游标；mid-walk 批准需要 cursor | 新增 `consult` 状态 kind——可被"少挂一个节点"绕过（设计文档反模式②）。**例外（已实现）**：`login_wall` 是**动作前特例**——consult 在 `selectTool` 的墙否决分支内部打开，approve 后重走 select、按 esig 重定位同一元素，不需要 walker cursor；仍只挂起、不新增状态 kind |
| **D5** | **leg 由调用方声明**（`drive.legs[]`），不是树节点；预算仍按**动作**计 | 顺序与路由是应用数据；树只认状态 | 把 leg 放进树——预算单位与跨步账本会被拆散 |
| **D6** | **策略三层 + 单调收紧**（引擎/应用/调用方取最紧）；策略**不进树** | 进树就能被"少声明一个节点"绕过 | 只放 `meta.policy`——调用方无法再收紧 |
| **D7** | **证据四义**：模型不确定 / `precondition_named` / `observation` / `policy_refused`；全部顶层键 | 桥整体丢 `why_stuck.evidence`，只有顶层到得了 Agent | 继续塞 evidence——Agent 永远读不到 |
| **D8** | **新键只在对应情形出现**；producer → 引擎投影 → cap 表 → 桥投影 → 文档五处同步 | 与 `session-contract-gen` 的双向校验同一纪律 | 加默认值——旧形状不再逐字节不变 |
| **D9** | **学习只进应用层**（锚点/槽位/信号），策略永不自学 | 一次偶然不能固化成全局回归 | 从轨迹自动改闸门/策略——不可回滚 |
| **D10** | **兼容性默认不变**：不加 leg/不开 policy 时行为与今天逐字节一致；不新增停因码 | 12 停因是交接终态原因闭集，动它要重开所有校验 | 用新停因表达新语义——破坏 Agent 的闭集分支 |
| **D11** | **新站点默认 L1（2026-11-29 已定）**：未声明 `supervision` 的 `drive` 一律按 `rescue` 解释；调用方省略不代表授权升级，应用也不能自声明 L3 | 沉默 = 最小授权，与「危险动作默认拒绝」同一条 fail-closed 纪律；新站点没有重放证据可依 | 默认 L2——把未知站点的边界交给一个尚未验证的咨询通道 |

---

## 2. P0 真相修复（5–7 人日）

**目标**：让「导出 → 零介入重放」真的可测；让证明、降级、归因三件事有可读的事实。

### W-P0-1 记录适配：pilot 动作进会话 record

| 项 | 内容 |
|---|---|
| 改动 | ① `SessionPilotDriver` 注入 `recordPilot(line)`；`SessionRuntime.driverFor()` 传入 `(line) => this.recordPilotLine(line)`。② 新增纯函数 `toRecordAction(line)`：把 pilot 的 `type:"drive"` 行映射为 `{i, ts, type:"drive", op, target, ref, how, ok, changed, url, observe_hints?, picked_by?, conf?, step?, goal?}`。③ **只写动作行**；`handoff`/`command` 行不写会话 record（pilot trace 已有），避免 `readRecord` 把无 `op` 行判 problem。④ `session-export` 增加 `readPilotTrace`（直读 `pilot-trace.jsonl` 的 `drive` 行）作为**旧轨迹/无会话**的兼容入口。 |
| 文件 | `src/app/session-driver.ts`、`src/app/session-runtime.ts`、`src/app/session-export.ts` |
| 验收 | `verify:pilot-loop`：fixture 上跑 2 步 → 会话 record 行可被 `readRecord` 全量解析（problems=0）→ `buildAppSource` steps=2；`apps check` 通过；`readPilotTrace` 对同一批 trace 得到同样的 actions。 |
| 风险 | 双写漂移：以**会话 record 为导出输入**、pilot trace 为证据；lane 断言两边步数相等（不是逐字节相等）。 |

### W-P0-2 done 归纳：导出物不再有 `TODO-REPLACE-ME`

| 项 | 内容 |
|---|---|
| 改动 | ① `PilotOptions` 加内部 `captureStates?: boolean`（仅 `record` 开时生效）。② `PilotRuntime.invokeAction` 前后调 `captureStateView`（复用 `src/flow/signal-induction.ts`），落 `outDir/states/<step>-{before,after}.json`（`maxWitness: 120`，有界）。③ `session-export` 加 `--induce`：读 states → `induceSignals(before, after, {max:12})` → 排序 `all_of` > 非 URL DOM > URL（裸否定加 URL 正向锚）写成 `done: <对象字面量>`（`SignalSpec` 可直接作为 `DomSignal`）。④ **终点信号 → 不变量**：`final_signal` 非空时写 `invariants: [{id:"final", signal:<finalSignal>}]`；为空时不写 `invariants` 并标 `draft: true`（`--induce` 只归纳每步 done，不产不变量；draft 计分母、不计分子）。⑤ 弱信号（`isWeakNegativeSignal`）不单独采用；可用 URL 正向锚组合成 `all_of`，否则记缺口。 |
| 文件 | `src/app/pilot-runtime.ts`、`src/app/session-export.ts`、`src/flow/signal-induction.ts`（复用，不改） |
| 验收 | 夹具：导出物 `done` 不含占位符、`invariants` ≥1、`amber run` 零介入通过。反向：无信号页 → `--induce` **失败**（exit 2 + unresolved 步骤清单），不写 TODO 骨架；`draft` 产物在报告里单列，不计落地率。 |
| 风险 | 归纳出弱信号（`css_exists` 恒真）：lint + 必须"false before / true after" + 重放复核；不承诺一次归纳即终稿。 |

### W-P0-3 证明分层

| 项 | 内容 |
|---|---|
| 改动 | ① `PilotRuntime` 记录 `finish` 的信号来源（`opts.finalSignal` vs `finish{signal}`）。② `pilot_end` 加 `verified`（仅预声明信号成立时 true）、`proof: "predeclared"｜"agent_declared"｜"none"`；`handoff` 加 `signal_source`（同闭集）。③ `SessionPilotDriver` 的 `PILOT_END_KEYS` 与 `projectHandoff` 同步。④ **`pilot_end.ok` 保持不变**（停在 `final_signal_held` 即 true）。 |
| 文件 | `src/app/pilot-runtime.ts`、`src/app/pilot-contract.ts`、`src/app/session-driver.ts`、`src/support/session-contract.ts` |
| 验收 | 场景 A：`--final-signal` 预声明且 held → `ok:true, verified:true, proof:"predeclared"`。场景 B：`finish{signal:{css_exists:"body"}}` → `ok:true, verified:false, proof:"agent_declared"`。桥面同形（`verify:run-view-parity`）。 |
| 风险 | 旧消费者把 `ok` 当"已验证"：文档与 `next` 里明确 `ok` 只表示"停在终点"，`verified` 才是验收。 |

### W-P0-4 降级可见

| 项 | 内容 |
|---|---|
| 改动 | ① `PilotRuntime` 暴露 `degraded`（`{reason,since,scope}`；来源：`providerDegraded`、`rulesOnly`、`configError`、`applied==null`；装配失败时清空进程内全局安装）。② `pilot_end` 加 `degraded`（仅非空）与 `supervision`（P3 前恒 `"rescue"`）；`SessionPilotDriver.statusBody` 加同两键。③ 桥 `driveResult`/`driveSummary` 白名单加同键。④ 决策 ask seam 的 `ready()` 增 `configError?`，本地工件错按 no-model（不伪装 low_confidence）。 |
| 文件 | `src/app/pilot-runtime.ts`、`src/app/session-driver.ts`、`integrations/dsh-bridge/src/session.ts`、`src/support/session-contract.ts` |
| 验收 | 403 stub → `stop_code:no_model_runtime` + `degraded.reason:"provider_degraded"`；`drive_status` 同键可见；健康 run **不出现** `degraded` 键（旧形状不变）。 |
| 风险 | 把 403 误报成低置信的旧路径回潮：断言"403 时 `low_confidence_kind` 不出现"。 |

### W-P0-5 归因键

| 项 | 内容 |
|---|---|
| 改动 | ① `invokeAction` 的 `DESTRUCTIVE_PATTERNS` 命中分支：handoff 顶层加 `policy_refused{key,requested,effective}`（停因仍 `stuck_inert`，不加新码）。② `drive()` 的未预期异常：`last_error` 进 handoff evidence 的 `internal_error`（不再只映射成 `stuck_inert` 无语义）。③ `precondition_named` 只做**引擎可命名的**形态：`all-forbidden`（池里候选全被排除）、`modal-blocking`（池可见性显示被弹层遮挡）。 |
| 文件 | `src/app/pilot-runtime.ts`、`src/app/pilot-evidence.ts`、`src/app/pilot-contract.ts`、`src/app/session-driver.ts` |
| 验收 | deny 夹具 → handoff 顶层 `policy_refused`，`drive` 行 `code:"risk_declined"` 可 join；弹层夹具 → `precondition_named.name:"modal-blocking"`；未知异常夹具 → evidence 有 `internal_error`。 |
| 风险 | 与 `low_confidence_kind` 语义重叠：规定 `precondition_named` 一旦命名就**不**再判 `low_confidence`（停因仍是 `stuck_inert`/`stuck_inert` 前的交接点按场景定）。 |

### P0 出口（DoD）

- 夹具上：pilot 走查 → 会话 record/`pilot trace` → `export --induce` → `apps check` → `amber run` **零介入**通过。
- `finish` 自声明不能拿到 `verified`；降级 run 100% 带 `degraded`；策略拒绝 100% 带 `policy_refused`。
- `npm run check` 绿；`verify:pilot` 既有 38 场景不退化；新增 `verify:pilot-loop` 绿。
- 旧 trace（手工录的会话 record）导出行为逐字节不变。

> **P0 出口已达成**：W-P0-1..W-P0-5 全部通过架构审查（最后一项 ACCEPT WITH NITS，nits 已修）；
> `npm run check` exit 0，`verify:pilot` 42/42、`verify:pilot-loop` 4 组、`verify:session-drive`
> 九场景、`bridge:test` 39/39。下一阶段从 P1-1 弃权原因 + 四义闭环开始。

---

## 3. P1 命名与回环（5–7 人日）

**目标**：失败 100% 可命名；「不达预期 → 重选」这条边真的发出一次。

### W-P1-1 弃权原因 + 四义闭环

| 项 | 内容 |
|---|---|
| 改动 | ① `PILOT_ABSTAIN_REASONS = ["no-valid-target","blocking-precondition","needs-human-value"]`（模型弃权只能给 `none`，所以 v1 由**引擎侧**按现场事实归类：池空/全排除/弹层遮挡/缺值）。② handoff 加 `abstain_reason`（仅 `abstain` 结果出现）；`precondition_named` 与 `abstain_reason` 互斥。③ `unblock_actions: [{cmd,args}]`（additive；`what_would_unblock` 字符串保留兼容）。 |
| 文件 | `src/app/pilot-contract.ts`、`src/app/pilot-evidence.ts`、`src/app/pilot-runtime.ts`、`src/app/session-driver.ts`、`src/support/session-contract.ts` |
| 验收 | 弹层夹具 → `precondition_named`；池空 → `abstain_reason:"no-valid-target"`；`needs_value` → `unblock_actions[0].cmd==="resume"` 且 `args.value` 是键名占位（不发明值）。 |
| 风险 | "命名"变成"猜原因"：只允许引擎可核对的事实（池计数/可见性/排除集），不允许模型自由文本。 |

### W-P1-2 真发 `retry` 边

| 项 | 内容 |
|---|---|
| 改动 | `verifyStep`：当本步 `changed !== true`、本 leg 未用过 retry、且池中存在**同族且未禁选**的替代候选时，返回 `{result:"retry"}`（走既有 `verify --retry→ select`），并把刚试过的 ref 加入 `forbidden`。每 leg 上限 1 次；否则按 `inertRun` 走 `inert`。 |
| 文件 | `src/app/pilot-verify.ts`（verification/retry 判定）、`src/app/pilot-runtime.ts`（select 消费身份）、`src/app/pilot-tree.ts`（边已存在，不改）、`src/app/pilot-ledger.ts`（记 retry） |
| 验收 | `retry.html`：第一次无变化 → retry → 第二次选到同族相关替代 → `changed`；`retry-inert.html`：retry 回程仍无变化 → `stuck_inert`；`stepCount` 只计 invoke。 |
| 风险 | retry 掩盖真停：上限 1/leg（v1 leg = `drive()` 入口；P4 `legs[]` 落地时移到 leg 边界）+ 替代必须同族 + lane 钉住"不无限循环"。 |

### W-P1-3 记账

| 项 | 内容 |
|---|---|
| 改动 | `pilot_end` 加 `retries`、`abstains`、`precondition_named` 计数（仅非零出现）；`PILOT_END_KEYS` 同步；桥 `summary` 白名单同步。 |
| 验收 | 场景断言计数与轨迹行数一致；旧 run 不出现新键。 |

---

## 4. P2 F2b 真站复测（3–5 人日，只跑不改）

**目标**：用新口径拿到第一批可信数字；决定 P3/P4 是否继续。

| 项 | 内容 |
|---|---|
| 工具 | **✅ 已审查通过**（ACCEPT）`tools/pilot-stats.ts`（非门禁）：按 run 目录聚合 trace + `pilot-end.json` + 可选 `goal-result.json`（verified/terminal/degraded/asks/...）；四义分别计数；totals 带 coverage；exportability/重放 `null`；`--self-test` 覆盖 end-only/trace-only/坏行/缺 root/坏 goal-result/否定判定/不一致样本/verified 矛盾。 |
| 运行 | **待真站执行**（工具已审查通过；需要 Maps 三段任务/专用 `AMBERFLOW_HOME`；完成信号可选）：Maps 三段任务全量重跑；每段记录：`goal_reached` 目标达成率、导出物落地率（app 级重放 + 全部 `verified` + 不变量成立）、介入税（每成功 leg）、四义分布、每落地 app 的成本（墙钟/token/人时，中位 + p90）。 |
| 门 | **go/no-go**：三项联合判定，不互相替换——①「每落地 app 的成本」不优于直驾基线；② `goal_reached` 目标达成率低于开跑前写死的阈值且失败不可命名；③ 导出物落地率低于方向文档的 ≥70% 且失败不可命名。任一项不达标 → 不进入 P4 的扩张，按方向文档 §8 改口径（只承诺"可交付、可解释"）。`verified` 覆盖率单列，不与任一口径混用。 |
| 产物 | `$AMBERFLOW_HOME/pilot-stats/<run>.json`；仓库内只放脱敏汇总（不提交真实站点证据）。 |
| 风险 | 403/权益：F0 预检先跑；403 时只验证 F1c 的带类型停因，不把它算作模型能力。 |

**成功口径（2026-11-29 按用户反馈修正）**：完成信号不是使用门槛，也不是每步必需。
- **落地率（原义不动）**：app 级——导出物在留出数据上零介入重放，且全部 `verified`、不变量
  成立；目标沿用方向文档 §6.1 的 ≥70%。不变量**只**来自 `--final-signal`；`--induce` 只归纳
  每步 `done`，不产不变量。无 `--final-signal` = draft：**分母 = 全部导出 app，draft 计分母、
  不计分子**，原因 `no_invariant` 单列（不把落地率缩成“预声明子集率”）。
- **`goal_reached` 目标达成率（run 级，新增，不是落地率）**：用户真正关心的“提示词目标是否
  达到”，由跑前写死的 rubric + 最终页证据交给**独立**评估者判定；`goal-result.json` 形状：
  `{goal_reached:boolean, evaluator:"human"|"evaluator_model"|"independent_agent",
  evaluated_at:"ISO 8601 UTC（必须 Z）", rubric_sha256:64hex, evidence:"<run 目录内相对路径，必须存在>"}`。驾驶者/同一 Agent 会话不得评估；
  P3 的 `attest` 不是评估者，不写此文件。工具只读、不替判；缺失/坏形状/无证据记 `null` + problem。
- **`verified`**：预声明 `final_signal` 成立才为 true，是**机器可复算的健壮性证明**覆盖率；
  没有信号不阻塞驾驶、不阻塞 F2b。`pilot_end.ok=false` 不得被解读为“目标失败”。
- F2b 报告同时给三个数：`goal_reached`、`verified` 覆盖率、落地率，以及 `goal_reached` 与
  `verified` 的双向不一致样本（`signal_wrong` = 信号选错题面；`goal_without_proof` = 预期形状）。
- “失败不可命名”指：`goal_reached=false` 且没有 terminal `stop_code`/四义键可归因；
  `verified=true & goal_reached=false` 是**测量缺陷**（信号选错题面），单列 `signal_wrong`，不计入 driver 失败。
- 阈值：落地率 ≥70%（方向文档）；`goal_reached` **暂定 ≥70%**（独立口径，与落地率同数值但
  不互相替代），PM 在开跑前写进 rubric/报告；正式判定每段 n≥30，或报 Wilson 95% 区间，
  不用 3×5 的点估计。

---

## 5. P3 监督点 v1（10–15 人日）

**目标**：Agent 第一次能在**成功路径**上出现，且只出现一次（终点见证）；危险动作有声明期授权通道。

> v1 收窄：只做 **`attest`（终点见证）+ `risk` waiver**；`audit` 与 mid-walk 审批留到 P4/P5。
> 理由：`attest` 只需在 `final_signal_held` 之后挂起一次，不需要 walker cursor。
> **边界**：`attest` 是监督点，不是 `goal_reached` 评估者；它的输入已经是信号成立，不能用来
> 反过来判目标达成（循环论证），也不得计入落地率。

**默认档（D11，已定）**：未声明 `supervision` 的 `drive` 一律 **L1 `rescue`**——只停因交接，
不见证、不咨询、不自动续。P3 的 `attest` 只有策略显式要求且调用方显式声明时才出现；
升级到 L2/L3 必须由重放证据触发并写进产物，不能靠"这次先开着试试"。

### W-P3-1 策略对象与单调 merge

| 项 | 内容 |
|---|---|
| 改动 | ① `PilotPolicy`：`{risk:{destructive:"deny"｜"waiver", waivers:[{pattern,scope,expires}]}, completion:{attest:boolean}, drift:{audit_every_n?:number}, budget:{...}, escalation:{...}}`。② 新文件 `src/app/pilot-policy.ts`：`mergePolicy(engine, app, caller)`，每键定义紧/松方向，`effective = max_tightness`；`effective_policy` 进 `pilot_end`。③ `driveStartProblem` 校验 `policy` 形状；`PilotOptions.policy` 接入。 |
| 验收 | engine/app 写 `waiver`、caller 写 `deny` → deny 且 waivers 清空；caller 自授 waiver/handoff 在 `driveStartProblem` 直接 `config_error`；`effective_policy` 以紧凑视图进摘要；无 policy 时旧键集不变。caller 桥参数在 P3-2 同批补。 |

### W-P3-2 风险 waiver（声明期，不挂起）

| 项 | 内容 |
|---|---|
| 改动 | `invokeAction` 的 deny 分支：先 `policyRefusedFor` 命中危险键，再查 `effective.policy.risk.waivers`（pattern 覆盖危险键、scope = **当前页 host** 精确/子域、未过期、`max_uses` 未用尽）→ 放行并写 `waiver_used:{pattern,scope,expires,destructive_key}`；无则 deny + `policy_refused`。**默认仍是 deny**。 |
| 验收 | 无 waiver 危险动作 100% deny；有 waiver 放行且四字段 `waiver_used` 入 trace；过期/scope/次数用尽不放行；普通步不消耗。 |
| 风险 | "批准变成默认放行"：waiver 必须有 scope + expires + 计数，且默认策略仍是 deny；lane 断言"无 scope 的 waiver 无效"。 |

### W-P3-3 终点见证（`attest` consult）— ✅ 已审查通过（ACCEPT）

| 项 | 内容 |
|---|---|
| 改动 | ① `PilotRuntime` 在 `final_signal_held` 之后、`finished=true` 之前：若 `effective.policy.completion.attest`，返回新哨兵 `PILOT_AWAIT_ATTEST`（不写 stop_code、不终态）。② `SessionPilotDriver.step()` 映射 `status:"consult"` + 顶层 `consult{id,kind:"attest",question_digest,answer_set:["approve","reject"],deadline_ms,evidence}`。③ 第 5 条兜底指令 **`answer`**：协议形状沿用方向文档原有设计 `answer{kind, reason?, value_key?, evidence_ref}`（`kind` 由 `consult` 给出；`answer_set` 由 consult 声明），外层包 `cmd:"answer"` 与 `consult_id` 只为会话分派；`attest` 的 `answer_set=["approve","reject"]`：approve → `verified=true`、`proof` 保持、收尾；reject → 停在 consult，**不判 verified**；同一 consult 内不可再 approve 翻盘，续法是 `redirect`（复位并发起新 consult）/`abort`/`drive_close`。④ 超时：按 `deadline_ms` 回 `consult_expired`，不睡等人；consult 保持打开，不判 verified（沿用 intervention 的缺席语义）。 |
| 文件 | `src/app/pilot-runtime.ts`、`src/app/pilot-contract.ts`（`PILOT_AGENT_COMMANDS` 4→5）、`src/app/pilot-commands.ts`、`src/app/session-driver.ts`、`src/app/session-runtime-contract.ts`、`integrations/dsh-bridge/src/session.ts` + `index.ts`（桥 enum/参数/描述）、`src/support/session-contract.ts`（cap 表加 `consult` 块） |
| 验收 | 预声明信号 + `attest:true` → 停在 `consult`（无 stop_code）；`answer approve` → `pilot_end.verified=true`；`answer reject` → 不进终态、不 verified，宿主可继续；超时 → `consult_expired` 且不 verified。无 policy 时行为与今天逐字节一致。 |
| v1 范围 | consult 收窄为六字段（无 `trigger/step_id/default`）；`answer` 用 `consult_id`/`answer` 外层，`kind` 可选；段级 `leg_id` 留 P4。 |
| 风险 | `answer` 的**设计**在方向文档已存在（`consult`/`answer` 协议），本项是把设计落成第 5 指令；代码面仍是闭集变更：桥 enum、`AGENT_INTERFACE`、`bridge:test`、`verify:pilot` 同批改。旧调用方不受影响（不声明 policy 不会出现 consult）。替代方案：塞进 `resume` —— 拒绝，语义会把"补信息"与"给边界"混成一种证据。 |

**W-P3-3 遗留 P2/P3**：无。已收：reject 不可翻盘、`drive.policy` 只收紧、闸门拒绝进 trace、consult 期间重入 `drive` 只回同一 consult、cap 表数值界 + 生成物单源、approve 前信封复检（含 lane 反例与“越界/不可达”措辞）、`bridge_desc` 压缩/基线重审、v1 字段收窄已记录。

### P3 出口

- 无 waiver 必 deny、有 waiver 可审计；终点见证可拒、可超时、不假装 verified。
- 咨询 ≤2/leg（v1 只 0/1 次/run）；`supervised:false` 在用尽时出现。
- `npm run check` + `bridge:test` + `verify:pilot` + `verify:pilot-supervise` 全绿；旧形状逐字节不变。

---

### W-INTENT-1a 声明式意图事实（先于 P4）

| 项 | 内容 |
|---|---|
| 改动 | `PilotIntentSpec{constraints[]}` 进 drive；约束 = `{key,op,value,unit?,currency?,probe{selector,attr?,parse?,unit?,currency?}}`；信封检查后、抽池/settle 前的入口快照求值 `enforced/violated/undecidable`（不等待懒水合），只写 `pilot_end.intent`/trace 事实，**不咨询、不改动作**。 |
| 语义 | 引擎不判断“接近/可接受”；只比声明值与 typed probe。缺 selector/解析失败/单位或币种不一致 = `undecidable`；无声明 = 不出现 `intent`。 |
| 验收 | 4.6 vs 4.5+ = `violated`；缺 currency = `undecidable`；无声明旧形状逐字节不变；会话/桥 summary 可见；`verify:pilot` 50/50。 |
| 不做 | `relax`、动作前咨询、`skip_filter_verify`、元素级 mid-walk、`goal_reached` 写入。 |

## 6. P4 legs（10–15 人日）

**目标**：把失败作用域从「整趟」缩到「一段」，让见证/预算有段级单位。

### W-P4-1 leg 声明与完成

| 项 | 内容 |
|---|---|
| 改动 | ① `LegSpec {id, goal, done, budget_actions?, on_stop?:"handoff"｜"skip"｜"abort", attest?:boolean}`；`PilotOptions.legs`；`driveStartProblem` 用 `validateSignalSpec` 校验每个 `done`。② `PilotRuntime.drive()`：每轮开始先判当前 leg 的 `done`（与 `final_signal` 同一校验器，作用域不同）；held → 记 leg 结果、`legIndex++`、重置 inert/禁选、继续；全部 leg 完成 → 若 `final_signal` 存在再判它，否则以"全部 leg done"为完成（`proof:"predeclared"`，因为 leg done 也是预声明信号）。③ `budget_actions` 与 `maxSteps` 取 `min`；超限 → `budget_exceeded` + handoff `leg_id`。④ `on_stop:"skip"` → 记洞、继续；必选 leg 被跳 → 整 run `verified:false`。 |
| 文件 | `src/app/pilot-contract.ts`、`src/app/pilot-runtime.ts`、`src/app/pilot-ledger.ts`、`src/app/session-driver.ts`、`src/app/session-runtime-contract.ts`、桥 |
| 验收 | 3-leg 夹具：中途 skip 一段仍能完成；必选段 skip → `verified:false`；每 leg 预算独立且不超 run 预算；无 `legs` 时行为逐字节不变。 |
| 风险 | 预算语义变化：默认无 legs 时 `maxSteps` 语义不动；lane 对照旧行为。 |

### W-P4-2 段级见证

| 项 | 内容 |
|---|---|
| 改动 | `leg.attest:true` 时，leg done held 后挂起 `consult{kind:"attest", leg_id}`；`answer` 闭集同上；reject → 该 leg 记洞，按 `on_stop` 决定继续/停。 |
| 验收 | 段级见证只在该 leg 出现一次；reject 后 `on_stop:"skip"` 继续下一段、`verified:false`。 |
| 风险 | 咨询数随 leg 线性增长：`max_per_leg=1`，且只对声明 `attest:true` 的 leg 生效（默认 0）。 |

### W-P4-3 导出与摘要

| 项 | 内容 |
|---|---|
| 改动 | `pilot_end` 加 `legs:[{id,status,steps,stop_code?}]`（有界 ≤8）；桥 `summary.legs` 同形；`session-export` 把 leg 作为注释分段（`app.mjs` 无 leg 概念，不发明声明）。 |
| 验收 | 摘要与 trace 的 leg 结果一致；导出物仍 `apps check` 通过。 |

---

## 7. 契约与生成物清单（防漂移的五处同步）

> 纪律：每个新键必须同时出现在这五处；`tools/session-contract-gen.ts` 的双向校验会抓漏。

| 新键/变更 | producer | 引擎投影 | cap 表 | 桥投影 | 生成物/文档 |
|---|---|---|---|---|---|
| `verified` / `proof` / `signal_source` | `pilot-runtime` `pilot_end` / `handoff` | `session-driver` `PILOT_END_KEYS` / `projectHandoff` | `SESSION_HANDOFF_CAP_TABLE`（值域有界/字符界） | `session.ts` `driveSummary` / `driveHandoff` | `session-contract.generated.ts`、`AGENT_INTERFACE` §drive |
| `degraded` | `pilot-runtime` | `statusBody` / `pilot_end` | `SESSION_EVIDENCE_CAP_TABLE.summary` | `driveResult` / `driveSummary` | 同上 |
| `policy_refused` | `pilot-runtime`（deny 分支） | `projectHandoff` | 新行（键数/字符界） | `driveHandoff` | 同上 |
| `precondition_named` / `abstain_reason` | `pilot-attribution`（`attributionFacts`） | `projectHandoff` | 新行 | `driveHandoff` | 同上 |
| `unblock_actions` | `pilot-attribution`（`unblockActionsOf`） | `projectHandoff` | 条数（≤3）+ 单条字符界 | `driveHandoff` | 同上 |
| `consult` / `answer` | `pilot-runtime` / `session-driver` | `step` 响应 / `command` 回执 | `SESSION_EVIDENCE_CAP_TABLE.consult`（新块） | `driveResult` / `driveEvents` | `BRIDGE_DRIVE_COMMANDS` 4→5、`AGENT_INTERFACE` |
| `legs` / `leg_id` | `pilot-contract` / `pilot-runtime` | `driveStartProblem` / `pilot_end` / handoff | `legs` ≤8、`id` ≤40 | `summarize` / `driveHandoff` | 同上 |
| `supervision` / `effective_policy` | `pilot-policy` | `pilot_end` / `statusBody` | summary 白名单 | `driveSummary` / `driveStatus` | `AGENT_INTERFACE` §drive |

**生成/校验命令**：
`npm run session-contract:check`（或 `tools/session-contract-gen.ts --check`）、`npm run bridge:typecheck`、`npm run prompt-hit`（桥描述长度）、`npm run check`（全链）。

---

## 8. 验证矩阵

### 8.1 既有门禁（每批必跑）

| 面 | 命令 | 关注 |
|---|---|---|
| PR 门禁 | `npm run check` | typecheck / 契约生成物 / schema / prompt-hit / maintain / split / test:validate / decision parity |
| 驾驶验收 | `npm run verify:pilot` | 38 场景；新增场景追加，不替换 |
| 桥 | `npm run bridge:test` | 38 → +N（consult/answer、degraded、legs） |
| 会话 | `npm run verify:session-drive` | drive/command/status/close 键名与投影 |
| 决策面 | `npm run verify:decision-*` | ask/endpoint/accounting/context parity 不漂移 |

### 8.2 新增 lane（建议 3 条，接入 `verify:lanes`）

| lane | 覆盖 | 关键断言 |
|---|---|---|
| `verify:pilot-loop` | P0/P1：record 适配、导出、done 归纳、proof 分层、四义归因 | 夹具导出可零介入重放；`finish` 自声明 → attested；无信号导出失败；`policy_refused`/`precondition_named` 顶层可见 |
| `verify:pilot-supervise` | P3：policy merge、waiver、终点见证、answer、超时 | 无 waiver 必 deny；有 waiver 记账；approve → verified；reject/超时 → 不 verified 且停在 consult；无 policy 旧形状不变 |
| `verify:pilot-legs` | P4：legs、每 leg 预算、skip、段级见证 | 跳一段不杀整趟；必选段洞 → verified=false；预算不串；无 legs 旧行为逐字节 |

> 接入时同步改 `package.json` scripts、`AGENTS.md` 的 lane 清单与条数（23 → 26）、`verify:lanes` 聚合链。

### 8.3 证据与样本

- 所有 lane 用 `fixtures/engine/pilot/` 本地静态页，零外网；真站证据只进 `$AMBERFLOW_HOME`。
- 每个新键至少一条"出现/不出现"双向断言（旧形状逐字节不变）。

---

## 9. 兼容性与迁移

| 面 | 策略 |
|---|---|
| 旧 `pilot-trace.jsonl` | `readPilotTrace` 兼容读取；新导出不再依赖会话 record 是否开 |
| 旧会话 record | `readRecord` 零改动；新加行只多字段，不改既有字段 |
| 旧 `pilot_end` 消费者 | `ok` 不变；新增 `verified`/`proof` 是**附加**，读方不升级也不坏 |
| 旧桥调用方 | 不传 `policy`/`legs`/`supervision` → 行为与今天逐字节一致；新 `answer` 只在 consult 时出现 |
| 旧 `handoff` 形状 | 新键只在对应情形出现；cap 表逐行登记 |
| 旧 trace 重放 | 不要求；`trace_mismatch` 语义不变（这是执行轨迹重放，不是零介入重放） |
| 生成物 | `session-contract.generated.ts` 由 `--write` 重生成；`dist/schema` 仅在 `ctx` 面变化时重生成（本计划不动 `ctx`） |

---

## 10. 风险登记

| 风险 | 触发 | 缓解 | 回滚 |
|---|---|---|---|
| 导出 done 归纳质量差 | 弱信号/恒真选择器 | lint + false→true 判别 + 重放复核；弱则 `draft` 不计落地 | 关 `--induce`，回 TODO 骨架（标注 draft） |
| 双写漂移 | 会话 record 与 pilot trace 步数不一致 | 单一导出输入 + lane 断言步数相等 | 关适配器，export 只读 pilot trace |
| retry 掩盖真停 / 烧预算 | 替代候选很多 | 1/leg + 同族 + 不同 esig；lane 钉不循环 | 关 retry（边退回死数据） |
| 咨询变遥控器 | 每步都问 | 只步边界 + 每 leg 硬顶 + `supervised:false` | 关 policy，回 rescue |
| 见证变橡皮图章 | approve 率 100% | waiver 有 scope/expires/计数；reject 必须可用；抽样审计 | 关 attest，verified 只认预声明 |
| 桥描述超预算 | 新增 drive 参数 | 只加一个 `delegation` 对象；描述复用既有段落 | 拆到 `policy` 参数 |
| 契约五处漂移 | 新键漏登记 | `session-contract-gen` 双向校验 + 清单表 | 回滚该键（只删新增，不动旧） |
| legs 改预算语义 | 旧调用方传了 `legs` | 无 legs 时逐字节不变；`min(leg, run)` | 忽略 `legs`，回 run 预算 |
| F2b 真站不可控 | 403/风控 | F0 预检；只验证"带类型停因" | 复测预期降级，不阻塞代码批次 |

---

## 11. 排期与里程碑

| 周 | 批次 | 里程碑 | 出口检查 |
|---|---|---|---|
| W1 | P0 | **M1：导出物可零介入重放** | 夹具全绿 + 旧 trace 不退化 |
| W2 | P1 | **M2：失败 100% 可命名** | retry 真触发；四义分布可读 |
| W3 | P2 | **M3：F2b 报告 + go/no-go** | 成本/介入税/`goal_reached`/`verified` 覆盖/落地率分布 |
| W4–W5 | P3 | **M4：终点见证可用** | 无 waiver 必 deny；answer 闭集闭环 |
| W6–W7 | P4 | **M5：legs 可用** | skip 不杀整趟；预算不串 |
| W8+ | P5 | 预留 | 二次走查介入为 0 的观察 |

**批间门**：P2 的 go/no-go 是硬门——不过就改口径或停，不进入 P4 的扩张。
**每批结束**：`CHANGELOG.md` 记一条（含验证数字），文档按 `AGENTS.md` 的纪律同步。

---

## 12. 72 小时首批任务（直接可开工）

1. **T1（P0-1）**：`toRecordAction` 纯函数 + `SessionPilotDriver` 注入 `recordPilot` + `readPilotTrace`；写 `verify:pilot-loop` 的骨架场景（2 步 → 导出 → steps=2）。
2. **T2（P0-3）**：`verified`/`proof` 字段贯通（runtime → statusBody → bridge）；一条场景钉住 `finish{css_exists:"body"}` 只算 attested。
3. **T3（P0-4/5）**：`degraded` 与 `policy_refused` 顶层键 + cap 表 + bridge 白名单；403/deny 场景各一条。
4. **T4（P0-2）**：`--induce` 最小闭环（state 捕获 → `induceSignals` → 写 `done`）；先在 1 个夹具页打通，再扩到"无信号即失败"。

> 这四件的共同点：都不碰引擎契约，都能用本地夹具自证，都能在 3 天内看到红/绿。

---

## 13. 待拍板（开工前确认）

| # | 问题 | 推荐 |
|---|---|---|
| 1 | 第 5 条兜底指令 `answer` 是否接受？ | **接受**（consult 不是 resume；拒绝把"补信息"与"给边界"混成一种证据）。若必须零闭集变更，则退化为 `resume{answer}`，但要在文档写明语义。 |
| 2 | 无信号时导出默认行为 | **失败**（`--allow-unresolved` 才出 draft），避免 TODO 骨架静默流进落地率。 |
| 3 | 落地率是否要求 ≥1 条不变量 | **要求**（不变量只来自 `--final-signal`；`--induce` 不产不变量；空不变量 = draft，计分母、不计分子，原因单列）。 |
| 4 | P3 是否只做终点见证 | **是**（段级见证留到 P4；mid-walk 审批留到 P5）。 |
| 5 | P2 的 go/no-go 阈值 | 成本/`goal_reached`/落地率三项联合；成本不优于直驾 → 改口径；`goal_reached` 或落地率低于开跑前阈值且失败不可命名 → 不扩张；`verified` 覆盖单列。 |

**已定（2026-11-29）**：新站点默认 **L1 `rescue`**（D11）；不再作为待拍板项。
实现落点：`supervision` 未声明 → `PilotRuntime` 按 L1 解释；`driveStartProblem` 不接受
应用侧自声明 L3；升级只在 P5 的信任账里由证据触发。

---

## 14. 一句话

**先把「导出 → 重放」这条链修成真的，再把失败命名成四义，再用真站数据决定要不要继续扩张；
护栏只加在步边界与终点，危险动作仍默认拒绝。** 引擎契约在 P0–P4 不动——这是本计划最大的一处克制，
也是它能在两周内看到第一个红/绿信号的原因。
