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
| 文件 | `src/app/pilot-runtime.ts`、`src/app/pilot-contract.ts`（`PILOT_AGENT_COMMANDS` 本批 4→5 新增 `answer`；`continue` 落地后当前为 6 个指令）、`src/app/pilot-commands.ts`、`src/app/session-driver.ts`、`src/app/session-runtime-contract.ts`、`integrations/dsh-bridge/src/session.ts` + `index.ts`（桥 enum/参数/描述）、`src/support/session-contract.ts`（cap 表加 `consult` 块） |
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
| `consult` / `answer` | `pilot-runtime` / `session-driver` | `step` 响应 / `command` 回执 | `SESSION_EVIDENCE_CAP_TABLE.consult`（新块） | `driveResult` / `driveEvents` | `BRIDGE_DRIVE_COMMANDS`（本批 4→5 新增 `answer`；`continue` 落地后当前为 6 个指令）、`AGENT_INTERFACE` |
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

---

## 15. L1（走查成本削减）：drive 为主 / 副驾为辅

> 状态：**计划稿（只计划、不实施、不改源码）**。输入：`docs/DRIVE_ADOPTION_REVIEW.md`（根因分类 /
> 方案对比 / P0 落地清单 / 反证——本章**不重复它的论证**，只在其之上做增量与量化）。
> **前置依赖**：`DRIVE_ADOPTION_REVIEW.md` §4.1 的 P0（桥面达成态 `finish` 出口 = `next:` 分流 +
> `unblock_actions` 行 + 本段动作行 + `drive_terminal` 可执行文案）已由另一条线并行实施（下称 **L0**）。
> 本章**不改 L0 的桥面达成态渲染**，只在其后挂增量，并把新实现放进**新文件**以避开写面重叠。
>
> **命名告警**：本文 D11 / §0 里的「L1」指**监督档**（`supervision` = `rescue`）；本章的「L1」指
> **实施计划层级**（L0 = 桥面达成态出口，L1 = 本章）。两者同名不同义，本章一律写「L1（成本削减）」。

### 15.0 度量模型（本章所有收益数字的唯一出处）

**实测四点**（transcript 的 usage 字段，含 `cacheReadTokens`；c₀ = 第 1 步上下文，S = 末步 − 首步）：

| | 步数 N | c₀ | S | 总 token | 输出 token | 墙钟 |
|---|---|---|---|---|---|---|
| run1 纯手工 | 105 | 24.3k | 85.2k | 7.19M | 44.3k (0.6%) | 13.2 min |
| run2 drive 为主 | 11 | 24.4k | 7.6k | 0.31M | 3.6k (1.2%) | ~1 min |
| run3 混合 | 182 | 24.5k | 132.2k | 17.56M | 65.6k (0.4%) | 26.5 min |
| run4 混合（L0 上线后） | 114 | 24.4k | 79.7k | 7.52M | 40.1k (0.5%) | 11.8 min |

**c₀ 是常数**（24.3–24.5k）——它不随任务变，是每次调用都重读的固定税。§16.1 给出它的构成：
81% 的字符是工具 schema。

**模型**：输出只占 0.4%，所以总 token ≈ Σᵢ ctxᵢ，而 ctxᵢ = c₀ + Σ_{j<i} s_j（c₀ = 首步上下文，
s_j = 第 j 次调用写进上下文的体积）。N 次调用、总量 S = Σ s_j 时：

```
tokens ≈ N·c₀ + (N/2)·S        （等价写法：N·c₀ + Σ_j s_j·(N−j)）
```

**四点校验**——模型在四个样本上偏差 −6.1% ~ +0.5%：

| run | N | c₀ | S | 模型 | 实测 | 偏差 |
|---|---|---|---|---|---|---|
| run1 | 105 | 24.3k | 85.2k | 2.55M + 4.47M = **7.02M** | 7.19M | −2.3% |
| run2 | 11 | 24.4k | 7.6k | 0.269M + 0.042M = **0.31M** | 0.31M | +0.5% |
| run3 | 182 | 24.5k | 132.2k | 4.45M + 12.03M = **16.49M** | 17.56M | −6.1% |
| run4 | 114 | 24.4k | 79.7k | 2.78M + 4.55M = **7.32M** | 7.52M | −2.6% |

**单次调用实测增量**（`ctx(step+1) − ctx(step)` 按被调 op 归因，run3 全量）：

| 调用 | 每次增量 | 次数 | 合计 |
|---|---|---|---|
| `observe` | 1208 | 3 | 3623 |
| `open` | 1160 | 5 | 5799 |
| `bash`（扒池 / 快照 JSON） | 1057 | 40 | 42288 |
| `drive` | 1038 | 5 | 5188 |
| `read_image` | 877 | 14 | 12277 |
| `extract` | 760 | 4 | 3039 |
| `act` | 656 | 30 | 19691 |
| `goto` | 554 | 12 | 6643 |
| `read` | 503 | 34 | 17088 |
| `snapshot` | 349 | 27 | 9431 |
| `close` | 845 | 3 | 2535 |

聚合 = 132.3k ≈ S(run3) = 132.2k。**`drive` 的每次增量与 `act` 同量级（约 1.0k vs 0.66k），
它不省 token；它省的是轮数。**

**两条结论（决定后面所有取舍）**：

1. **N 是主杠杆，但不是唯一杠杆**：基底项 `N·c₀` 只能靠减步数压；累积项 `(N/2)·S` 同时被 N 和 S 压，
   在 run3 里占 73%（12.03M / 16.49M）。所以"少走几步"和"每次调用别把大块东西写进上下文"都要做。
2. **c₀ 是硬底，且大部分不在 AmberFlow 控制内**：c₀ = 24.4k（四轮恒定）。按 §16.1 的字符实测，
   其中 **81% 的字符是工具 schema**（50 条工具合计 58.5k 字符；本桥 9 条占其中 33% ≈ 6.6k token，
   `amberflow_session` 一条 ≈ 3.3k token），其余是宿主 system prompt（≈4.0k）与任务书。
   → **任何收据改动都碰不到 `N·c₀`**；这条只能由"更少步数"或"更小的工具 schema"压。

### 15.1 目标形态（先写死"drive 为主长什么样"）

本任务量级（导航 2 段 + 筛选 1–3 段 + 5 家 × 详情/评论 2 段）= **13–15 个子目标**，外加列表取数与收尾。
drive 为主的调用形状：

```
open{headful}                                  1
drive{goal:"开应用菜单并切到 Maps", expect_arrival:"/maps"}   1   ← 引擎 2 步 / 3 次询问（run2 实测）
drive_command{cmd:"finish", signal}                            1   ← 只在要验收该子目标时
drive{goal:"打开价格筛选并把上限设为 $$"}                        1
drive_command{cmd:"resume", value}                             1   ← 滑杆缺值（见 15.3 B3）
5 × ( drive{详情/评论} + explore{核对} + extract{取数} + finish ) 20
extract{列表字段} + 必要时重抽                                   2
drive_command{cmd:"continue"|"redirect"}                       2
close                                                         1
                                                    合计 ≈ 30–40 次 agent 调用
```

**目标线与硬底**（同一任务、同一站点、同一地区重跑；数字由 15.0 的模型算出，不是拍脑袋）：

| 场景 | N′ | S′ | tokens′ = N′·24.4k + (N′/2)·S′ | 相对 run3 | 墙钟估算 |
|---|---|---|---|---|---|
| 基线 run3 | 182 | 132k | 16.49M（实测 17.56M） | 1.0x | 26.5 min |
| 基线 run4（L0 上线后） | 114 | 80k | 7.32M（实测 7.52M） | 2.3x | 11.8 min |
| **R0**（收据自足 + 粒度 + 段链 + 两条文案） | 60 | 45k | 1.46M + 1.35M = **2.81M** | **6.2x** | ~10 min |
| **R0+R1**（+ 常量 / attr 诊断 / 到站描述） | 48 | 34k | 1.17M + 0.82M = **1.99M** | **8.8x** | ~8.5 min |
| **全 L1**（+ 页面状态摘要） | 40 | 25k | 0.98M + 0.50M = **1.48M** | **11.9x** | ~7.5 min |
| 乐观（无重试） | 30 | 19k | 0.73M + 0.29M = **1.02M** | **17.2x** | ~6 min |
| **硬底**（只剩基底项） | 40 | 0 | **0.98M** | — | — |

墙钟估算：`t_step ≈ 6–8 s`（run3 = 8.7 s/步 @41–156k 上下文；run2 = 5.5 s/步 @24–31k）+ 引擎
14 段 × ~12 s（2–3 步 + 1–2 次询问）≈ 2.8 min。

**与任务书口径的差异（必须写明，否则会承诺一个达不到的数）**：任务书按"同形状 ≈ 二次"给出
182→60 ≈ 9.2x（1.91M）、182→40 ≈ 20.7x（0.85M）。本模型给出 **6.2x / 11.9x**。差额来自基底项：
二次口径隐含 **c₀ 随 N 同比例缩小**（N′=60 时隐含 c₀ ≈ 13k），而实测 c₀ = 24.4k 是**固定**的
（工具 schema 占 81% 字符），**不随步数缩小**。
**结论：40 步的 0.85M 在任何收据改动下都不可达（光基底项就 0.98M）；可达上限由 `N′·c₀` 决定。**
若真要冲 20x，杠杆在 c₀（工具 schema / 宿主 prompt），不在引擎——见 15.9 反证 4。

### 15.2 四条工作流

> **数字口径**：本节各 W 条里的绝对 token 值是按 §15.0 原稿 c₀=41k 算的；c₀ 实测为 24.4k
> （见 §16.1），**绝对值已被 §16 取代**。相对比值（1.8x / 1.56x / 1.39x / 1.13x）只用于**排序**，
> 不要当绝对值引用；排序结论不变。

#### W1 收据自足（token 上限的决定项）

**问题**：交接后 Agent 必须先观察才知道"引擎做了什么 / 页面现在怎样"。run3 的观察成本 =
27 snapshot + 14 read_image + 35 read + 40 bash = **116/182 步（64%）**。

**关键事实（读源码得出，比评审 §7-3 更宽）**：桥面 `driveHandoff` **已经投影**但 `renderSessionResult`
**从不渲染**的键有：`low_confidence_kind`、`observation{pool_size,forbidden,empty_labels}`、
`model_abstain{pool_size,asks}`、`top_k[≤5{ref,label,score}]`、`abstain_reason`、`precondition_named`、
`weak_picks`、`evidence_refs{screenshot,dom,pool_snapshot,observe}`、`final_signal`、`signal_source`、
`stop_reason`、`route_kind`、`wall`、`from_url`，以及 **`events`（本次调用内引擎执行的动作行：
`type/step/op/target/ok/changed/url/conf`）**。

**L0 已落地的范围（工作树里已可见，本章不重复）**：`next:` 按「疑似达成」分流、`unblock_actions:` 行
（`finish` 给可照抄的 `signal` 占位）、`actions:` 行（`ACTIONS_DISPLAY = 6`，取自 `value.events` 的
`type:"drive"` 行）、`drive_terminal` 的「先 close 再 open 同 URL」文案。
**关键边界**：这四样**只在「疑似达成」档**（`abstain_reason ∈ {no-valid-target, arrival-suspected}`
且 `unblock_actions` 含 `finish`）出现——非该档的交接回执**没有** `actions:` 行。

**L1-W1a（零契约变更，P0）** 因此是两件互补的事：
① 把上面 14 个已投影键渲染成有界文本块（每块 ≤200 字符、单回执总增量 ≤~0.3k token）；
② 把 `actions:` 行**扩展到所有交接回执**（不只疑似达成档）——"引擎做了什么"在**每一次**交接都需要，
不是只在到站档需要。附带把 `picked_by` 补进桥的 `driveEvents` 投影（该事实已在引擎→桥边界上，
桥只是没留）——它回答"这步是零模型规则档还是模型票"。

**L1-W1a（零契约变更，P0）**：把上述已投影事实渲染成有界文本块（每块 ≤200 字符、单回执总增量
≤~0.3k token），并把本次调用的引擎动作渲染成 `actions:` 行。附带把 `picked_by` 补进桥的
`driveEvents` 投影（该事实已在引擎→桥边界上，桥只是没留）——它回答"这步是零模型规则档还是模型票"。

**L1-W1b（契约变更，单独门，P2）**：**页面状态摘要**。交接时引擎已落盘四件套
（`handoff-<tag>-<step>-h<N>.{png,dom.html,pool.json,observe.json}`），但 Agent 要读它们只能
`bash`/`read_image`（= 40 + 14 次调用的来源）。在 **drive 响应**（不是 handoff 块）上增一个
有界 `page_digest`（title + ≤N 行可见文本 + 计数），复用既有只读取文与 `windowAudit`。
**这是唯一能替代 snapshot+read_image+bash 三连的杠杆**，代价是五处契约同步（见 15.5）。

**L1-W1c（零契约变更，P0，与 W1a 同批）**：交接回执在"需要看页面"时点名 **`explore`**（一次只读
测量、零模型票、≈0.6k token）而不是 `snapshot`+`read_image`+`bash`（三次、≈2.8k token）。
工具描述里已有这句（"Page structure unknown? `explore` first"），但**交接回执里没有**——
而交接正是最需要它的那一刻。

**预期收益**（在"全 L1"目标形态上做减法：把 W1 拿掉）：

- 每次交接 +1.5 次观察调用（实测模式：observe/snapshot → read_image/bash → act）→ 14 次交接 =
  **+21 步、+21k S**。
- tokens′ = 61·41k + 30.5·46k = **3.90M** vs 全 L1 的 2.14M → **W1 值 1.8x**。
- 代价：W1a 让每次 drive 回执 +0.3k token × 14 次 ≈ 4k S；W1b 再 +0.3k × 14 ≈ 4k。
  **收支**：花 ≈4–8k S（收据变大），省 21 步（≈0.86M 基底项）+ 21k S → **净省 ≈0.9M**。
- 上界判断：**这是唯一能压观察成本的杠杆**——若 W1 做完步数不降，瓶颈就不在收据（见 15.9 反证 1）。

#### W2 目标粒度约定（粗粒度 goal）

**实测**：同一子目标「应用菜单 → Maps」——引擎合成一段 **2 步 / 3 次询问**成功；拆成两段时引擎
拿到的是**关闭态**、Agent 手动同样失败，代价 **17 步**。

**L1-W2（零引擎改动，P0）**：交接/拒绝回执给一条粒度提示（≤200 字符，只在"本段 0 步弃权"或
"目标不可动作"时出现）：把「开面板 + 点 X」合成一段；拆两段时引擎拿到的是关闭态。
`docs/AGENT_INTERFACE.md` 增「goal 粒度」小节（含 2 步 vs 17 步的实测对照）。

**预期收益**：**按事故计**。1 次拆段失败 = +17 步 / +10k S → 57·41k + 28.5·35k = 3.34M → **1.56x**；
2 次 → 74 步 / 45k → 3.03M + 1.67M = 4.70M → **2.2x**；0 次 → 1.0x（**条件性收益**，见反证 2）。

#### W3 段配额（`MAX_SEGMENTS = 4`）

**读源码得到的修正（与任务书/评审的判断不同）**：`MAX_SEGMENTS=4` **不是**"长任务结构上不可能
drive 为主"的硬墙——`drive_command{cmd:"redirect", goal}` 在**未决交接**上会
`redirectReset()` 并直接回驾驶轮：**不占段、预算不清零、同一 page、同一证据目录**
（`pilot-commands.ts` 的 `case "redirect"`；`docs/AGENT_INTERFACE.md:1051` 已有文档）。
`finish` 之后才必须换段（`finish` → `rt.finished` → `terminal` → `redirect`/`resume` 被 `drive_terminal` 拒）。

**代价与陷阱（必须写进文档/回执）**：
① `redirect` 清步史/禁选/账本（按设计：换子目标就是换语境），所以**每子目标一段 + finish** 的
"可验收"形态与 `redirect` 链的"省段"形态是**二选一**；
② 段级完成声明（`opts.finalSignal` / `expectArrival`）**跨 `redirect` 继续生效**会制造假裁决：给
子目标 A 声明信号后 `redirect` 到子目标 B，`finish` 仍按 A 的预声明裁决 B 的页面，可能报
`final_signal_held`；`expect_arrival` 命中则零模型立即停并反复报 `arrival-suspected`。
→ **已修**：`redirectReset()` 作废段级 `final_signal` / `expect_arrival`，会话面
（`session-driver` 的段级副本）同步清空；续做须重新声明，否则裸 `finish{}` = `config_error`
（`finish needs a signal`）。`redirect{url}` 导航失败（`nav_failed` + `stay`）不作废——语境没换。
③ **修完留下的缺口**：engine 面 redirect 之后**没有重新声明通道**——`finish{signal}` 是
`agent_declared`、不开 attest consult，`resume` / `continue` 不带声明参数。于是对一次性 pilot /
CLI，**一次成功 redirect = 本 run 余生没有段级完成判据**（只能 abort 或起新 run）；会话面靠
`drive`（新段）重新声明，而新段要花段配额——这正好抵消 `redirect` "不占段" 的收益。
→ 候选解（W3d）：给 `redirect` 加 `final_signal` / `expect_arrival` 参数。

**三条方案与取舍**：

| 方案 | 做法 | 要同步的 lane / 生成物 | 判定 |
|---|---|---|---|
| **W3a** | 不改配额；回执给两条可照抄行：① 未决交接 + 目标已变 → `drive_command{cmd:"redirect",goal:"<下一个子目标>"}`（不占段、预算不清零、**段级完成声明作废，续做须重新声明**）；② `drive_terminal` → 先 `drive_close` 再 `open` 同 URL（部署并发上限可低至 2） | `bridge:test`（新行 + 无交接逐字节不变）；无引擎/生成物 | **P0（推荐先做）** |
| **W3b** | 提高常量 `MAX_SEGMENTS` 4 → 16（仍是常量、仍不由调用方调——保留该常量自述的语义） | `tools/verify-session-drive.ts` 的 `scenarioSegmentCap`（4 处断言：reason 含 `4` / 含 `MAX_SEGMENTS` / 含 `new session`、`driveStatus.segment === 4`、`pilot-end-s4.json`）；无契约/生成物 | **P1（与 W3a 并存）** |
| W3c | 会话级声明 `max_segments`（`open` 一次） | 新请求字段 = `src/support/session-contract.ts` + `session-contract-gen` + 生成物 + 桥参数 + 描述 + `driveStartProblem`/`open` 校验（**五处同步**），且与"段数是引擎生命周期事实，不由调用方调"的常量自述冲突 | **不做** |
| W3d | 给 `drive_command{cmd:"redirect"}` 加 `final_signal` / `expect_arrival` 参数（换语境与重新声明同一次调用完成，不花段配额） | `driveCommandLine` 白名单 + 请求契约 + 生成物 + 桥参数 + 描述（**五处同步**）+ `verify:session-drive` 新场景 | **P1（补缺口③；本批不做）** |

**预期收益**（拿掉 W3 = 坚持"每子目标一段 + finish"、又只有 4 段 → 13–15 段需 3 次额外会话）：
每次额外会话 ≈ `drive_close` + `open` + 重新定位（explore/drive）= 4 次调用 / 2.5k S，且**账本与步史清零**
（会重踩死目标）、证据链断。3 次 → +12 步 / +7.5k S → 52·41k + 26·32.5k = **2.98M** → **1.39x**。
若同时用 W3a 的 `redirect` 链（不 finish），这项成本 ≈ 0——**W3a 是零成本的那一半**。

#### W4 导航型子目标声明 `expect_arrival`

**机制已活**：生产者唯一 = `pilot-runtime.selectTool` 的
`this.expectArrival !== null && expectArrivalHit(b.urlNow, this.expectArrival)`（抽池后、任何选点之前，
**零模型调用**，命中即 `arrivalSuspected=true` + `stopCode="low_confidence"`）；
`pilot-route.expectArrivalHit` 只比 host+path 的**分段包含**（`/maps` 不命中 `/maps-help`）；
`expectArrivalProblem` 在开浏览器前拒 query/fragment 与无路径声明。三轮实测 **0 次声明**
（`$AMBERFLOW_HOME/pilot/**` 中 `expect_arrival` 字符串 0 命中）——是"从未被喂过"，不是"该产生而没产生"。

**L1-W4（零引擎改动，P0 回执面 / P1 参数描述面）**：
- 回执面：交接带 `abstain_reason:"arrival-suspected"` 时给一行可照抄的
  「到站 ≠ 完成：声明 signal 后 `drive_command{cmd:"finish",signal:{…}}`」（完成只认信号）。
- 参数描述面：`expect_arrival` 的桥描述补"导航型子目标就声明它"。**这条是桥工具描述改动**，
  真实成本见 15.10 差异 3（warn-only，不是评审说的 D7 全套）。

**预期收益**：2–3 个导航型子目标 × (省 1–2 次观察 + 省 1–2 个引擎步) → +4 步 / +3k S →
44·41k + 22·28k = **2.42M** → **1.13x**。**但它是条件性的**：到站交接的 `unblock_actions:[finish]`
今天在文本面不可见，所以 **W4 的收益依赖 W1a/L0 先落地**（W4 ⊗ W1）。

### 15.3 三个硬阻塞

| # | 现象 | 读源码得到的定性 | 方案 | 预期收益 |
|---|---|---|---|---|
| **B1** | headless 下 Maps 返回 limited view（无 Reviews 标签/评论数），run3 撞上后**重开会话**才采到评论 | `headful` 是**会话 spawn 期**参数（桥 `openSession` → `--headful`，引擎 `startHeadfulDisplay` 自动 Xvfb），**会话中途不可切**；`open` 回执**不带 headful 事实**，且 `advisory`（`DRIVE_NEXT`）**只在 `open` 无 goal 时出现** | **P0**：把无 headful 的提醒并进 `DRIVE_NEXT` advisory（零新键；措辞禁站点专名，prompt-hit `bridge_desc` 会 warn）；`docs/AGENT_INTERFACE.md` 写明"已知站点对无头降级时，open 就要 `headful:true`；`open{goal}` 路径没有 advisory，要 headful 就别用 `open{goal}`"。**P1（可选）**：`open` 结果增 `headful` 事实键（桥本地）——代价 = `bridge:test` 新断言 + 成功响应形状变化 | 1 次重开 = +4 步 / +2.5k S → 2.41M → **1.13x**；更重要的是**任务正确性**（run3 是重开后才采到评论） |
| **B2** | `extract` 在懒渲染列表返回 15 行全 `{"text":""}` 却报 `settled=true`，Agent 被迫 `bash` 扒池 | `rowsSettledDual` 的双指标门只要求**行数与空行数连续两轮相等** → 全空行稳定 = `settled:true` **可达且语义正确**（"稳定"≠"已水合"）。桥面 `lazy-render` 行在「`settled` 为 false **或** `blank_rows>0`」时出现，文案**固定**说 "rows may still be hydrating; re-extract or read `settled`"——在 `settled=true` 时**自相矛盾且不给行动** | **P0（零键变更）**：改写该行，分两档：① `settled=false` → 仍在变，重抽或等；② `settled=true && blank_rows>0` → "行稳定但字段全空：字段选择器在行内没命中任何东西（先用 `read{what:"count",selector:"<字段 css>"}` 判），或列表是虚拟滚动（先 `act{scroll}` 再重抽）" | 把 N 次 `bash` 扒池换成 1 次 `read{count}` 或 1 次重抽。假设 40 次 bash 里有 6 次属此类 → −6 步 / −7.2k S、+2 次重抽 → 36·41k + 18·20.2k = **1.84M** → **1.16x** |
| **B3** | 价格滑块 20 步（`input[max=11]` 不在 6 形状闭集，靠 `row-index:2` 才拖上） | **三层原因，前两层都不是"闭集"问题**：① `input[max=11]` 解析为**合法形状** `attrEq(tag=input, attr=max, value=11)`，`illegalHintShape` / `hintShapeProblem` **都不报**（属性名不在池字段模型 ≠ 形状非法），落空回执只说"池中不存在精确命中"——**缺的诊断档是"属性名不在池字段模型"**；② **drive 面没有 `set_range`**：`resolveParam` 的 op 闭集只有 click/check/fill/select，`elemFamily` 把 `input[type=range]` 归 `fill`（→ 缺值即 `needs_value` 交接）、`div[role=slider]` 归 `click`（点不动）；③ 自绘 slider 在 drive 段里**结构上做不了** | **P0（走 drive 路径，零改动）**：滑块段按 W2 合成一段 goal，引擎给 `needs_value` → `drive_command{cmd:"resume",value}`（或预声明 `slots` 用控件 name/id 精确别名）。**这要求 L0/W1a 先把 `unblock_actions` 的 `<键名>` 占位渲染出来**。**P1（诊断补档）**：新增纯函数模块判"属性名不在池字段模型"，把一句话**追加到 act 失败响应的既有 `reason`**（不新增键） | drive 路径下 20 步 → 2 次调用（drive + resume），**这 20 步的节省记在 W1+W2 账上**；诊断补档只在**回退到手工**时值 ~5–8 步。**若站点是自绘 `div[role=slider]`，drive 做不了，本项无解**（见 15.8） |

### 15.4 文件级落地清单

> 纪律：**新实现进新文件**；行数棘轮（`tools/maintain/baseline.json` + `tools/maintain/size.ts`）——
> 新文件 ≤800 行、新函数 ≤150 行；**存量只减不增**。实测余量：`executor.ts` 2811/钉 2813（+2）、
> `session-runtime.ts` 982/钉 984（+2）、`pilot-runtime.ts` 788（不在基线，按 800 计，+12）、
> `executor-phases-c.ts` 800/800（**零余量**）、`executor-pure.ts` 938/钉 938（**零**）、
> `pool-js.ts` 907/钉 907（**零**）、`extraction.ts` 1072/钉 1072（**零**）。
> **size 组只扫 `src/**`**——桥面两个大文件（`index.ts` 1849 / `session.ts` 3032）不在棘轮内，
> 但新桥文件仍按 ≤800 行自律。

**R0（零引擎改动、零契约变更）**

| 文件 | 动作 | 备注 |
|---|---|---|
| `integrations/dsh-bridge/src/session-receipt.ts` | **新增**（纯函数：已投影事实块 / 本次调用动作行 / 粒度提示 / redirect 链提示 / 到站提示 / explore 提示） | 新文件；**与 L0 的写面隔离**；纯文本拼接、零 import 仓库 `src` |
| `integrations/dsh-bridge/src/index.ts` | 改：`renderSessionResult` 的 `drive*` 分支**调用**新模块（一行接线）；`extract` 分支的 `lazy-render` 文案分两档（B2） | **只增不改 L0 的行**；**非疑似达成档**的 `next:` 行必须逐字节保留（含 `drive_command{cmd:"resume"` 与 `act is one step, not a continuation`，≤200 字符）；疑似达成档的 `next:` 由 L0 定义，本章不改 |
| `integrations/dsh-bridge/src/session.ts` | 改：`driveEvents` 增透 `picked_by`（事实已在边界上）；`DRIVE_NEXT` advisory 追加无 headful 提醒（B1） | 不新增响应键；advisory 仍 `startsWith('next:')` 且含 `drive`/`read`/`extract`（既有断言） |
| `integrations/dsh-bridge/test/passthrough.test.ts` | 改：新增断言（14 个已投影键进文本 / `actions:` 行在**所有**交接档出现 / 无交接逐字节不变 / 不出现 `candidates`·`pool`·`slots` / `picked_by` 透传 / extract 两档文案） | 既有全部 `test(` 不得退化（当前 68 条，含 L0 新增的 4 条） |
| `docs/AGENT_INTERFACE.md` | 改：交接回执文本面键清单；「达成 → finish / 未达成 → resume / 换子目标 → redirect」决策树；goal 粒度小节；段/子目标/预算三条边界 + **redirect 作废段级 `expect_arrival`/`final_signal`、续做须重新声明**的说明；headful 前置条件 | **不得删** `RESCUE_RESULT_SHAPE_TEXT` / `RESCUE_SHADOW_SWITCH_TEXT` 两句逐字（prompt-hit doc 组） |

**R1（小引擎改动 / 无契约变更）**

| 文件 | 动作 | 备注 |
|---|---|---|
| `src/app/session-driver.ts`（654 行，+146 余量） | 改：`MAX_SEGMENTS` 4 → 16 + reason 文案（W3b） | 仍是常量；reason 保留 `MAX_SEGMENTS` 与 `new session` 字样 |
| `tools/verify-session-drive.ts` | 改：`scenarioSegmentCap` 的 5 处断言（reason 含 `4` / 含 `MAX_SEGMENTS` / 含 `new session`、`driveStatus.segment === 4`、`pilot-end-s4.json`） | 场景语义不变（"用满后仍 `drive_terminal`、段号不再增长"） |
| `src/engine/hint-attr-model.ts` | **新增**（纯函数：`attrOutsidePoolModel(hint)`，复用 `parseHint` + `MATCHABLE_POOL_ATTRS` 单源，≤150 行） | B3 诊断补档的判定体；零池、零页面往返 |
| `src/app/session-runtime-evidence.ts`（743 行，+57 余量） | 改：act 失败响应把上一条的一句话**追加到既有 `reason`**（不新增键） | 失败面键集不变；reason 文本变化 → 见 15.5 |
| `integrations/dsh-bridge/src/index.ts` | 改：`expect_arrival` 参数描述补一句（W4 参数面） | prompt-hit `bridge_desc` = **warn-only**；≤800 字符；**禁站点专名**；description 条数基线 105（新增/删除要重审） |

**R2（契约变更，单独门）**

| 文件 | 动作 | 备注 |
|---|---|---|
| `src/app/pilot-page-digest.ts` | **新增**（纯读：title + ≤N 行可见文本 + 计数；复用既有只读取文与 `windowAudit`；函数 ≤150 行） | **只放可见文本与计数，不放候选行/池/hint**（`verify-session-drive` 的 "candidate rows must not leave the pilot face" 断言必须继续绿） |
| `src/app/session-driver.ts` | 改：`step()` / `statusBody()` 增 `page_digest`（**drive 响应键，不是 handoff 键**） | 不动 handoff 顶层键集（红线） |
| `src/support/session-contract.ts` | 改：`SESSION_EVIDENCE_CAP_TABLE` 增 `page_digest` 块（字段 + 字符界） | 单源表；改完必须重生成 |
| `tools/session-contract-gen.ts` + `integrations/dsh-bridge/src/session-contract.generated.ts` | 改 / 重生成（`npm run session-contract:gen`） | 生成物禁止手改；`bridge:drift` 会抓漂移 |
| `integrations/dsh-bridge/src/session.ts` + `index.ts` | 改：`driveResult` 增 `page_digest` 有界投影；渲染一行 | 桥不补键、引擎不给 ⇒ 整键不出现 |
| `tools/verify-session-drive.ts` | 改：新场景（出现/不出现双向 + 字符界 + 不含候选行） | |
| `docs/AGENT_INTERFACE.md` | 改：drive 响应键表 | |

**度量面（不进 `npm run check`）**：`/tmp/drive-metrics.py` 建议升格为 `tools/drive-adoption-stats.ts`
（**新增、非门禁**），并修一个口径缺口：它今天的 `MANUAL_OPS` 不含 `bash`/`read_image`，
所以它报的"手驾占比"**系统性低估**（run3 的 116 次观察调用里有 54 次不被计入）。
**注意依赖**：tokens/任务 与 agent 步数/任务 只能从**宿主 transcript** 读到（`$DSH_HOME/sessions/**`），
AmberFlow 自身产物（`actions.jsonl` / `pilot-trace.jsonl`）只能给动作数与交接分布——
**北极星指标有外部依赖，不要假装能自测**。

### 15.5 契约同步清单（每条会红哪些 lane / golden / 生成物）

| 工作项 | 必红（要同步改） | 应绿（回归验证） | 生成物 |
|---|---|---|---|
| **L1-W1a**（渲染已投影事实 + 动作行 + `picked_by`） | `npm run bridge:test`（drive 文本面 / events 投影断言）；`npm run bridge:typecheck` | `verify:session-drive`、`verify:pilot`、`verify:run-view-parity`（不改引擎/契约） | **无**（不动 `src/support/session-contract.ts`） |
| **L1-W1c**（explore 提示行） | `bridge:test` | 同上 | 无 |
| **L1-W2**（粒度提示行） | `bridge:test` | 同上 | 无 |
| **L1-W3a**（redirect / drive_terminal 提示行） | `bridge:test` | `verify:session-drive` 的段语义场景（不改） | 无 |
| **L1-W3b**（`MAX_SEGMENTS` 4→16） | `verify:session-drive` 的 `scenarioSegmentCap`（5 处断言）；`npm run check` 的 `maintain:check`（`session-driver.ts` 不在 baseline、按 800 计——654 → 656 仍有余量） | `verify:pilot`、`verify:pilot-loop` | 无 |
| **L1-W4**（回执行 + 参数描述） | `bridge:test`；`prompt-hit` 的 `bridge_desc` 组（**warn-only，不阻断**：长度 ≤800/条、条数基线 105、禁站点专名、禁模糊措辞） | `verify:pilot` 的 `scenarioExpectArrival`（机制不变） | 无 |
| **L1-B1**（advisory 追加） | `bridge:test`（advisory 断言：`startsWith('next:')` / 含 `drive` / 含 `read`+`extract`） | — | 无 |
| **L1-B2**（extract 两档文案） | `bridge:test`（extract 文本面） | `verify:ctx-validate`、`verify:offline`（抽取面不变） | 无 |
| **L1-B3**（attr 不在池字段模型 → 追加 reason） | `verify:act-failure-evidence`（若断言 reason 全文）、`bridge:test`（act 失败面）、可能 `verify:rehydrate-rescan` / `verify:poolless-actions`（落空文案） | `verify:offline`、`verify:runtime:offline` | 无（**不新增键**） |
| **L1-W1b**（`page_digest` 响应键） | `npm run session-contract:check`（→ `session-contract:gen --write` 重生成）、`bridge:drift`、`verify:session-drive`（新场景）、`bridge:test`、`maintain:check`（新文件 ≤800 / 新函数 ≤150）、`docs/AGENT_INTERFACE.md` | `verify:pilot`、`verify:pilot-loop`、`verify:run-view-parity` | **`integrations/dsh-bridge/src/session-contract.generated.ts`（重生成）** |
| 全部 | `npm run check`（precheck / run-args / session-contract / typecheck / config:example / schema / prompt-hit / site-knowledge / secret-scan / examples / bridge:drift / bridge:test / row-anchor / laya-truncation / verify:element-views / explore-readonly / maintain / split / test:validate / decision-run-parity） | `verify:lanes`（28 条，见 15.10 差异 5） | — |

**注释纪律提醒**（`tools/maintain/comments.ts` + `AGENTS.md`）：新代码注释**不得**出现日期戳、批次编号
（`L1` / `R0` / `C1` 这类——本章的编号只活在本文档与 `CHANGELOG.md`）、行号锚点、变更叙事；
失效引用（指向不存在的文件/lane）同样红。

### 15.6 验收指标与基线

**北极星**：**agent 步数/任务** 与 **tokens/任务**（数据源 = 宿主 transcript；AmberFlow 侧只能给动作数/交接分布）。

| 指标 | 基线（run3 / run4） | R0 门 | 全 L1 门 | 说明 |
|---|---|---|---|---|
| agent 步数/任务 | **182 / 114** | ≤60 | ≤40（stretch 30） | 同一任务、同一站点、同一地区重跑 |
| tokens/任务 | **17.56M / 7.52M** | ≤2.8M | ≤1.5M（stretch 1.0M） | 含 cacheRead；硬底 = N′·24.4k |
| 墙钟/任务 | **26.5 / 11.8 min** | ≤11 min | ≤8 min | |
| **决策支撑观察轮数**（explore+observe+snapshot+read_image+bash） | **85 / 47** | ≤20 | ≤5 | §16.3 的主指标：这些轮只因 Agent 在替引擎看页面而存在 |
| 观察类调用（snapshot+read_image+read+bash） | **116**（27/14/35/40） | ≤45 | ≤20 | W1 的直接指标 |
| 导航子目标步数 | **15–17**（手工） | ≤3 | ≤2 | 引擎实测 2 步/3 询问 |
| 引擎动作占会话动作比 | **3/32** | ≥1/3 | ≥1/2（导航型） | `actions.jsonl` 中 engine-picked / 全部 |
| `drive_command` 实调 / 交接数 | **0 / 11** | ≥1/4 | ≥1/2 | `finish` 与 `resume{value}` 都在内 |
| `expect_arrival` / `final_signal` 声明 | **0 / 0** | ≥1 | ≥1（每个导航型子目标） | |
| `open{goal}` 0 步弃权率 | **4/4** | ≤1/2 | ≤1/4 | 靠不给"等待/确认"类 goal |
| 交接后 1 次调用内 `finish` 的比例 | **0/8** | ≥1/3 | ≥1/2 | L0 的主指标，L1 继承 |
| 段数 / 会话数 | 撞 `MAX_SEGMENTS` + `session_limit` | ≤4 段或 ≥1 次 `redirect` 链 | 同 | W3 |
| **反指标**：模型询问数/任务 | 11 | ≤25 | ≤25 | drive 为主**不应**把询问数放大 |
| **反指标**：误点/破坏性动作 | 0 | 0 | 0 | 零容忍；出现即回退 |

**A/B 口径**：同任务同站点两臂（现状 vs L1），各 ≥3 次；报中位 + 极差，不用单次点估计。
`headful` 固定（否则 B1 会污染两臂）。

### 15.7 顺序与 go/no-go 门

| 批 | 内容 | 写面 | 门（全部满足才进下一批） | 失败回滚 |
|---|---|---|---|---|
| **R0** | L1-W1a + W1c + W2 + W3a + B1 + B2（**全部零引擎/零契约**） | 新桥文件 + `index.ts`/`session.ts` 的增量行 + `bridge:test` + `docs/AGENT_INTERFACE.md` | ① `bridge:test` 绿（既有全部 `test(` 不退化，当前 68 条含 L0 的 4 条）；② `npm run check` 绿；③ 无交接回执逐字节不变；④ **非疑似达成档**的 `next:` 行逐字节不变（≤200、含 `drive_command{cmd:"resume"` 与 `act is one step, not a continuation`）——疑似达成档由 L0 定义、本章不改；⑤ 重跑同任务：`drive_command` ≥1/交接 **且** 观察类调用 ≤45 **且** 步数 ≤60 | 删新桥文件 + 还原 3 处增量行 + 还原测试/文档；**无引擎/契约/生成物残留** |
| **R1** | L1-W3b（常量）+ L1-B3（attr 诊断）+ L1-W4 参数描述 | `session-driver.ts`（+2 行）、`verify-session-drive.ts`、新 `hint-attr-model.ts`、`session-runtime-evidence.ts`、`index.ts` 描述 | ① `verify:session-drive` 段上限场景绿（语义不变、只是 4→16）；② `verify:act-failure-evidence` / `verify:rehydrate-rescan` / `verify:poolless-actions` 绿；③ 无 `input[max=…]` 场景的 reason 不变（只有 attr 不在池字段模型时才追加）；④ `prompt-hit` 无**新增** fail（bridge_desc 仍 warn-only）；⑤ 重跑：步数 ≤48、tokens ≤2.9M | 常量回 4（并还原 lane 断言）；删新模块 + 还原 reason 追加；描述回原文 |
| **R2** | L1-W1b（`page_digest` 契约变更） | 新 `pilot-page-digest.ts` + `session-driver.ts` + `session-contract.ts` + 生成物 + 桥 + `verify-session-drive` + 文档 | ① `session-contract:check` / `bridge:drift` 绿（生成物已重生成）；② `verify-session-drive` 新场景绿，**且 "candidate rows must not leave the pilot face" 仍绿**；③ 无 `page_digest` 时逐字节不变；④ 重跑：观察类调用 ≤20、步数 ≤40、tokens ≤2.2M；⑤ 收据增量 ≤0.3k token/次 | 删响应键 + 删 cap 表块 + 重生成 + 删新模块（**五处一起回**，否则生成物校验红） |

**顺序理由**：R0 全部落在"桥面新文件 + 文档"，与 L0 的写面冲突最小、且**每一条都能独立证伪**；
R1 动了一个 lane 钉死的常量和一个 reason 文本，必须在 R0 证明"收据确实改变行为"之后才值得；
R2 是唯一的契约变更，且它的收益（页面状态摘要）**只有当 R0 的 explore 提示不足以替代
snapshot+read_image+bash 时才成立**——所以它的门是"观察类调用在 R0+R1 后仍 >20"。

**L0 依赖**：R0 的 W1a 与 L0 同改 `renderSessionResult` 的 drive 分支 → **R0 必须 blocked_by L0**，
且接线只增不改。若 L0 未落，R0 的 W1a 可先只落"已投影事实块 + 动作行"，把 `next:` 分流留给 L0。

### 15.8 不做清单

| 不做 | 理由 |
|---|---|
| 让模型判定完成 | 红线：完成只认信号，模型票 advisory |
| 新增停因（13 值闭集）/ `abstain_reason` 值（4 值闭集）/ handoff 顶层键 | 闭集与 caps 纪律；`page_digest` 刻意放在 **drive 响应**而非 handoff 块 |
| 动 `SESSION_HANDOFF_CAP_TABLE` 既有行 | 只增不改；既有行逐字节不变 |
| 降 `conf_floor` | 弃权在 `passesFloor` 之前短路（`decision-ask` 的 `choiceRef === null → abstained`），改闸门不改变弃权 |
| 引擎侧候选信号（`signal-induction` 运行期） | ① `captureStates` 仅 `--record` 会话开；② before/after 差分对**任何**动作都产生差分 → 过拟合（仓库已有 `verify:rule-vocab` 泛化护栏）；③ 需新承载面（`signal_source` 现为单值 `predeclared`） |
| 给 drive 加 `set_range` 原语（本轮） | 新动作 kind = 驾驶面 seam 变更（`resolveParam` op 闭集 + `pilot-tree` + 危险闸门 + lane）；**复活条件**：站点出现 `div[role=slider]` 且 drive 段无法完成（15.3 B3 第三层） |
| `model_abstain` → `arrival-suspected` | 把猜测写进"引擎可核对的事实"归因面 |
| `unblock_actions.args` 加信号模板 | 破 `verify-pilot` 的 "no invented args key" + `projectHandoff` 只透 `args.value` 的纪律；文本面给模板更安全 |
| 会话级 `max_segments` 声明（W3c） | 新请求字段 = 五处同步，且与常量"不由调用方调"的自述冲突 |
| 自动重试 / 自愈 / 自动续段 | 把交接语义变成隐式推进，破坏"卡住停驶交接" |
| 入口词面拒绝"等待/确认"类 goal | 词面表 = 过拟合 + 误伤合法目标 |
| 收据里放候选行 / 池 / 槽值 / 完整 DOM | `verify-session-drive` 的三条不泄露断言 + "candidate rows must not leave the pilot face" |
| 同一批里既改收据又削工具 schema | 会污染 A/B（分不清是 c₀ 变小还是收据变好）；schema 精简单独立项（15.9 反证 4） |

### 15.9 反证：什么情况下这套 L1 是错的

1. **收据自足做完，`finish` 率上去了但步数不降。** 这说明瓶颈**不在完成裁决，而在观察**：
   状态型子目标（筛选已应用 / 评论可见）**必须看页面**，`finish{signal}` 只是把"看了之后怎么办"
   变便宜，不减少"要看"。此时该做的是 **W1b（页面状态摘要）**，不是继续加信号。
   **判别式**：统计"finish 之后是否仍跟着一次观察调用"。若 `finish→observe` 成对出现 ≥50%，
   说明 finish 没有替代观察，而是**额外**加了一次调用 → L1-W1a 的收益被高估。
2. **观察成本是不可压缩的硬底。** 硬底的形式是 **`N_min · c₀`**，不是"每次观察的体积"：
   本任务 `N_min ≈ 25–30`（每子目标 drive + 裁决 + 取数）→ 硬底 ≈ **1.0–1.2M token**（14–17x）。
   若 R0+R1 后步数仍 >60，说明 `N_min` 估错了——要么任务分解还能更粗（W2 的反面），
   要么**每个状态型子目标真的需要一次页面测量**（那就接受 ~1.2M 的底，转而优化单次测量体积）。
   **判别式**：把"每子目标的观察调用数"作为独立指标；若它在 R0 后稳定在 ≥1，L1 已到顶。
3. **"引擎做成了"只是 run2 的偶然。** run2 的跨 iframe 点击成功，run3 同一动作失败（面板被 Agent
   多点一次关掉）；Agent 手动同样失败 → 不是引擎独有问题，但也不能说引擎更稳。
   若真站 A/B 显示引擎在同类目标上的成功率**不高于** Agent 手动，W2（粗粒度）就失去依据，
   L1 只是在把一个不稳定的收益包装成出口。**判别式**：引擎动作成功/尝试比（run2 = 4/4、
   run3 = 2/3）——低于 1/2 即停手。
4. **c₀ 才是真杠杆，而它不在本计划内。** c₀ ≈ 24.4k 里 **81% 的字符是工具 schema**，本桥 9 个工具
   占其中 33%（≈6.6k token；`amberflow_session` 一条 ≈3.3k）。在 N′=40 的目标形态里，
   基底项占 **0.98M / 1.48M = 66%**。也就是说：**把本桥工具 schema 从 6.6k 砍到 2k，40 步就再省
   0.18M（12%）；在 run3 的 182 步上则是 0.84M。** 若 R0/R1 的收益低于预期，真正该做的是
   **精简 `amberflow_session` 的 30 个参数描述**（drive 为主的路径用不到其中十余个），
   而不是继续往收据里加行。**风险**：描述是 Agent 正确调用的唯一依据，砍错会导致误用；
   `prompt-hit bridge_desc` 只 warn 不阻断，**没有门禁能挡住砍错** → 必须单独立项 + 真站 A/B。
5. **调用方根本不读文本。** 桥工具 `render` 只产出 text；若宿主把结构化 `value` 也喂给模型，
   W1a 的"渲染增量"收益归零（但 `picked_by` 透传与 W1b 的新键仍在）。**判别式**：
   看宿主是否把 `value` 注入上下文（run1/run2/run3 的 transcript 里 tool result 的形态）。
6. **段链（`redirect`）把语义弄脏。** 段级完成声明已随 `redirect` 作废（15.2 W3 陷阱②已修），
   残留风险变成"Agent 换语境后忘了重新声明"——表现为裸 `finish{}` 反复回
   `config_error: finish needs a signal`，或干脆不再收口。**判别式**：统计 `redirect` 之后
   出现的 `config_error` 与"交接后 0 次 finish"的样本数；>0 即说明 W3a 的提示行不够，需要在
   回执里显式提醒"换语境后须重新声明信号"。

### 15.10 读源码发现的与评审文档 / 任务书不符之处

| # | 文档说法 | 源码实测 | 影响 |
|---|---|---|---|
| 1 | 任务书：「`MAX_SEGMENTS=4` … 不改这一条，长任务在结构上不可能 drive 为主」；评审 §3.4 把段配额当成需要改常量或加字段的问题 | `drive_command{cmd:"redirect",goal}` 在**未决交接**上 `redirectReset()` 后直接回驾驶轮：**不占段、预算不清零、同一 page/证据目录**（`pilot-commands.ts` `case "redirect"`；`docs/AGENT_INTERFACE.md:1051` 已文档化）。只有 `finish` 之后（`rt.finished` → `terminal`）才必须换段 | 段配额有**零契约**解法（W3a）；`redirect` 曾**不清**段级 `expect_arrival`/`final_signal`（构造期 readonly）→ 跨 `redirect` 会零模型立即停并报 `arrival-suspected`、或用旧信号裁决新页面假完成——**已修**（`redirectReset()` 作废段级声明 + 会话面副本同步清空；导航失败不作废） |
| 2 | 评审 §7-3：「更重的一条被漏掉：`unblock_actions` 在文本面根本不渲染」 | 成立，但**同样不可见的还有 14 个已投影键**：`low_confidence_kind`、`observation`、`model_abstain`、`top_k`、`abstain_reason`、`precondition_named`、`weak_picks`、`evidence_refs`、`final_signal`、`signal_source`、`stop_reason`、`route_kind`、`wall`、`from_url`，以及 `events`（本次调用的引擎动作行） | "收据自足"的零契约面比评审估计的大得多——L0 的三条（A1/A2/A3）只是其中一部分 |
| 3 | 评审 §3.5 E1：改桥工具描述 = 「DC5② = D7 全套（version+1 + `tools/golden/prompts` 快照 + 真站 A/B）」 | `tools/golden/prompts/{snapshot,evidence}.json` 是**决策模型提示词**快照（prompt-hit 的 model / evidence 组），与桥工具描述无关；桥工具描述由 prompt-hit `bridge_desc` 组覆盖且**只 warn 不阻断**（≤800 字符/条、条数基线 105、`amber <cmd>` 死链、禁站点专名、禁模糊措辞）。DC5② 原文（`docs/DECISION_CONTEXT_CONTRACT.md:93`）说的是"**模型**提示词改动" | 桥描述改动的真实成本 = warn-only 预算 + 一次真站 A/B（产品判断，非门禁）；P2 提示词面的优先级可以上调 |
| 4 | 任务书行数棘轮：`executor.ts 2811` / `pilot-runtime.ts 788` 等 | `tools/maintain/baseline.json` 钉的是 `executor.ts **2813**`（余量 2）、`session-runtime.ts **984**`（当前 982，余量 2）；`pilot-runtime.ts` **不在** baseline（按新文件 800 计，余量 12）；`executor-phases-c.ts` 同样不在 baseline（800/800 **零余量**）；`pool-js.ts 907` / `extraction.ts 1072` / `executor-pure.ts 938` 是钉死值（零余量）。且 **size 组只扫 `src/**`**——桥面 `index.ts`(1849) / `session.ts`(3032) 不在棘轮内 | 落地清单的余量判断要按 baseline 而不是当前行数；桥面新文件虽无门禁，仍按 ≤800 自律 |
| 5 | `AGENTS.md`：「`npm run verify:lanes` 顺序跑上述 **27** 条」 | `package.json` 的 `verify:lanes` 实际跑 **28** 条并打印 "28 non-gated lanes passed"（多 `verify:clobbered-builtins`） | 文档与脚本不一致（本轮不改，登记待修） |
| 6 | 任务书：价格滑块「`input[max=11]` 不在 6 形状闭集」 | `input[max=11]` 解析为**合法形状** `attrEq(tag=input, attr=max, value=11)`；`illegalHintShape` 与 `hintShapeProblem` **都不报**（属性名不在池字段模型 ≠ 形状非法），落空回执只说"池中不存在精确命中"。真正的缺口是**第三档诊断："属性名不在池字段模型"**（`MATCHABLE_POOL_ATTRS` = test/type/aria-label/href/name/id/role/near）。另外 **drive 面没有 `set_range`**：`resolveParam` 只有 click/check/fill/select；`elemFamily` 把 `input[type=range]` 归 `fill`（缺值 → `needs_value`）、`div[role=slider]` 归 `click`（点不动） | "6 形状闭集"不足以解释这 20 步；且自绘 slider 在 drive 段里**结构上做不了**（→ 15.8 的复活条件） |
| 7 | 任务书：`extract` 全空行却报 `settled=true` | `rowsSettledDual` 只要求行数与空行数连续两轮相等 → 全空行稳定 = `settled:true` **可达且语义正确**；桥面 `lazy-render` 行在「`settled` 为 false **或** `blank_rows>0`」时出现，但文案**固定**说 "rows may still be hydrating; re-extract or read `settled`"——`settled=true` 时自相矛盾且不给行动 | 这是**文案缺陷**（零键变更可修），不是稳定门缺陷 |
| 8 | 评审 §2 R7：「收据不带本段做了什么」 | 引擎→会话投影**保留了** `picked_by`/`pick_authority`/`route_kind`/`elapsed_ms`；桥的 `driveEvents` 只留 `type/step/stop_code/op/target/ok/changed/url/conf`——**`picked_by` 在桥面被丢掉**（"这步是零模型规则档还是模型票"这个事实已在边界上） | 补 `picked_by` 是纯桥面投影增量、零引擎改动；对信任建立有实际价值（run2 有两段是 `picked_by=rule` 零模型） |
| 9 | 任务书/评审：headless limited view 是硬阻塞 | `headful` 是**会话 spawn 期**参数（桥 `openSession` → `--headful`；引擎 `startHeadfulDisplay` 自动 Xvfb），**中途不可切**；`open` 回执**不带 headful 事实**，且 `advisory`（`DRIVE_NEXT`）**只在 `open` 无 goal 时出现**（`open{goal}` 走 drive 子块、无 advisory） | 提醒只能落在 advisory + 文档；`open{goal}` 路径覆盖不到（要么不用 `open{goal}`，要么接受 `open` 增一个桥本地事实键的代价） |
| 10 | 任务书：182→60 ≈ 9.2x、182→40 ≈ 20.7x；本章 §15.0 原稿 c₀=41k、S=115k | c₀ 实测恒定 24.4k（41k 是第 22 步的上下文，不是首步）；S(run3)=132.2k。按 24.4k 重算：**6.2x @60 步 / 11.9x @40 步**，40 步硬底 0.98M | 承诺值改口；20x 只能靠 c₀（工具 schema），不在本计划内 |

### 15.11 一句话（L1）

**先让交接回执把"引擎做了什么、页面什么状态、现在该 finish 还是 resume 还是换子目标"说清楚
（零引擎改动、零契约变更、与 L0 写面隔离），把步数从 182 压到 60；确认观察成本确实下降后，
再动那一个钉死的常量与一条落空文案；只有当"每子目标仍要一次页面测量"被证实，才付五处同步的
代价换页面状态摘要——并始终记住：40 步的 1.48M 里有 0.98M 是宿主每步重读的 24.4k 基底，
那部分不归收据管（§16.1）。**

---

## 16. 第一性原理复核与最终方案

> 状态：**复核+决断稿**（不实施）。输入：第 4 轮实测（L0 上线后）+ 前三轮 transcript + 源码。
> 本章**修正 §15.0 的 c₀ 取值**（41k → 24.4k，原值为第 22 步上下文而非首步）并就地重算了 §15.1
> 的目标线；同时**重新定义**「drive 为主」的操作化口径——理由见 16.2：按"动作份额"定义，本任务
> 形状上不可达。

### 16.0 结论摘要（三句话）

1. **成本 = `N·c₀ + (N/2)·S`，c₀ 四轮恒为 24.4k（其中 81% 的字符是工具 schema）**。推论的那个数：
   **在 run4 量级上，多一轮 agent 调用 ≈ +104k token；run3 量级上 ≈ +157k**。所以唯一本质的杠杆是
   **减少 agent 轮数**，不是让回执更短、也不是让模型更省话（输出只占 0.5%）。
2. **agent 不用 `drive` 是理性的，不是被提示词带偏**：`act` 有 hint 时 = 1 轮 / 6.8 s / 确定性；
   `drive` = 1 轮 / 11.4 s / 覆盖 1–N 步且可能选错 → **盈亏平衡点是 2 步**。它真正的最优替代品甚至
   不是 `act` 而是 `goto`（已知 URL：1 轮 / 6.4 s / ~550 token）。**要改的是 affordance 的形状，
   不是再加提醒**——run1 有 37 次、run4 有 22 次「drive is the product default」，采用率分别 0/105 与 2/114。
3. **最终方案 = 三处 affordance 改造 + 两处成本结构改造 + 一条 kill criteria**：把「下一步该做什么」
   从**元素**改写成**段**（P0-1）、让 `done` 回执交代段账与下一段（P0-2）、把主驾提醒的挂点从
   「从未 drive 过」改成「上一次段结束」（P0-3）；然后把段配额 4→16（P1-4）、把本桥工具面 9→2（P1-5）。
   目标：agent 轮 114→≤45（P0）/≤25（P1），token 7.52M→≤2.0M/≤0.9M，硬底 ~0.45M。

### 16.1 成本分解（一切数字的唯一出处）

**模型与四点校验**（c₀ = 第 1 步上下文，S = 末步 − 首步；详见已更正的 §15.0）：

```
tokens ≈ N·c₀ + (N/2)·S
```

| run | N | c₀ | S | 模型 | 实测 | 偏差 |
|---|---|---|---|---|---|---|
| run1 纯手工 | 105 | 24.3k | 85.2k | 7.02M | 7.19M | −2.3% |
| run2 drive 为主 | 11 | 24.4k | 7.6k | 0.31M | 0.31M | +0.5% |
| run3 混合 | 182 | 24.5k | 132.2k | 16.49M | 17.56M | −6.1% |
| run4 混合（L0 后） | 114 | 24.4k | 79.7k | 7.32M | 7.52M | −2.6% |

**每轮边际成本 = c₀ + S**（因为 S 本身随 N 线性增长，`d(total)/dN = c₀ + S`）：

| 量级 | c₀ + S | 含义 |
|---|---|---|
| run4（114 轮） | 24.4k + 79.7k = **104k / 轮** | 少一轮 ≈ 省 10 万 token |
| run3（182 轮） | 24.4k + 132.2k = **157k / 轮** | 少一轮 ≈ 省 15 万 token |

**c₀ 的构成**（run3 transcript 实测字符，2.95 字符/token）：

| 组成 | 字符 | 占 c₀ 字符 | ≈token |
|---|---|---|---|
| 50 条工具 schema | 58,499 | **81.1%** | 19.8k |
| 　其中：本桥 9 条 `amberflow_*` | 19,519（占工具 33%） | 27.0% | 6.6k |
| 　　其中：`amberflow_session` 一条 | 9,872 | 13.7% | 3.3k |
| 宿主 system prompt | 11,860 | 16.4% | 4.0k |
| 首条任务书 | 1,813 | 2.5% | 0.6k |

**S 的构成**（run4 逐轮 `ctx(t+1) − ctx(t)` 按 op 归因，合计 79,744）：

| 类别 | token | 占 S | 说明 |
|---|---|---|---|
| **决策支撑观察**（observe 12,521 + bash 9,947 + read 9,466 + read_image 7,032 + snapshot 6,266） | **45,232** | **56.7%** | 这些轮只因 Agent 在替引擎看页面而存在 |
| `act`（38 次） | 25,181 | 31.6% | 手动作本身 |
| `open`/`explore`/`extract`/`close`（3/4/2/1 次） | 6,966 | 8.7% | 会话与环境成本 |
| **`drive`（2 次）** | **1,623** | **2.0%** | 引擎动作在 agent 上下文里几乎免费 |

**五类成本的本质判定**（回答"哪些是本质、哪些是 API 形状造成的"）：

| 成本 | 实测占比 | 本质 / API 形状 | 理由 |
|---|---|---|---|
| 上下文重读 `N·c₀` | run4 37%、run3 25% | **API 形状** | 工具 schema 注册方式 + 每轮全量重放；与任务无关 |
| 累积内容重读 `(N/2)·S` | run4 61%、run3 73% | **API 形状** | transcript 全量重放导致 N 平方项；与任务无关 |
| 模型询问（引擎内部 ask） | **0 token** | 本质成本但**不进 agent 上下文** | run4 drive 2 次共 2–4 次询问；只体现为延迟（11.4 s vs 6.8 s） |
| 决策支撑观察 | 57% of S | **一半本质一半 API** | "必须看才知道达成"是本质；"由 agent 看"是 API 形状 |
| 环境失败重试 | run4 3 会话、run3 5 会话 | **API 形状** | headful 是 spawn 期参数、`MAX_SEGMENTS=4`、并发上限 |
| 语义判断（200/4.6 页面不存在） | 不可量化 | **本质，不可委派** | 必须 Agent 读页面并决策 |
| 输出 token | 0.4–0.6% | 本质，可忽略 | — |

**一句话**：在一个 114 轮的会话里，**任务本身值不到 1%**；剩下的是"每轮重读 24k 固定税 + 每轮
把已经写过的东西再读一遍"。所以要压成本只有两条：**减轮数**、**减每轮新增**——而减每轮新增的
最大一块（57%）恰恰是 Agent 替引擎看页面。

### 16.2 为什么 agent 不用 drive：经济学，不是提示词

**它拿到的 affordance（run4 实测中位延迟 + 每次追加 token）**：

| 原语 | 轮数 | 追加 token | 中位延迟 | 确定性 | 覆盖步数 |
|---|---|---|---|---|---|
| `goto{url}`（已知 URL） | 1 | ~550 | 6.4 s | 确定 | **一整段导航**（直达目的地） |
| `act{target}`（有 hint） | 1 | ~660 | 6.8 s | 中高（**32/38 成功**；6 次失败＝2 歧义、1 未命中、2 参数错、1 不可滚动；另有 6 次歧义提示但已执行） | 1 步 |
| `drive_command{resume,hint}` | 1 | ~1,000 | ~7 s | 高（hint 命中即确定性） | 1 步 |
| `drive{goal}` | 1 | ~810 | **11.4 s** | 中（run4 两次：1 失败 1 成功） | 1–N 步 |
| `explore`/`observe` | 1 | ~870–900 | 3.5–6.1 s | — | 0（只测量） |

**6 次 act 失败里有 4 次落在"价格滑块 / 滚动容器"**——这不是手生的证据，而是**结构不可驾驶**：
`drive` 面的 `resolveParam` 只有 click/check/fill/select，`elemFamily` 把 `input[type=range]` 归 `fill`
（缺值 → `needs_value`）、`div[role=slider]` 归 `click`（点不动），所以自绘 slider 在段里**做不了**；
而 `act` 的 `set_range` 又因为"双句柄耦合范围"报 `config_error`。**这类子目标无论采用率多高都只能手动**
——M3 的天花板因此天然低于 100%。

**盈亏平衡点 = 2 步。** 单步子目标上 `act` 严格占优（延迟 0.6x、确定性更高、token 更少）；
2 步以上 `drive` 开始占优；而 `goto` 在"目的地 URL 已知"时**全面占优**（1 轮、~550 token、确定）。

于是 run4 的行为完全可以预测：**唯一的多步未知导航（应用菜单 → iframe 里的 Maps）它用了 drive
（2 步完成）；其余 38 次 act 全是单步动作（每个子目标 1–2 步即可完成）。** run3 更进一步：它直接用 `goto` 跳到每个
餐厅的 place URL（12 次），把"进店"整段省掉。

**所以"让 agent 用 drive"的正确做法是改 affordance，不是加提醒**，具体是改三处：

1. **它看到的"下一步"是元素，不是段**。`session-explore.ts` 的 `nextLines`：当页面有可点元素时只给
   「把首条 hint 照抄进 `act.target`，或 `drive_command{cmd:"resume",hint}`」——**两个选项都只走一步**，
   `drive{goal}` 根本不在这句话里；只有当页面**没有任何可点元素**时才说「`drive` 带一行 goal 起步」。
   run4 的 explore 三次命中该档。**这等于引擎自己把"首选项"定义成单步。**
2. **段结束后没有任何"下一段"的提示**。`done` 回执只有 `url/steps/segment/evidence`。虽然
   `SessionPilotDriver.start()` 的段终态分支明确支持「带新 goal = 下一段」（run4 只用了 2/4 段），
   但**这个事实只在"发一个不带 goal 的 drive"被拒时才出现**——agent 不会去试一个它不知道存在的东西。
3. **主驾提醒挂错了位置**。`SessionManager.withDriveNext` 只在 `state.driveStarted === false` 时附加
   `DRIVE_NEXT`，即"一次 drive 之后永久消失"。run4 的第二个会话（headful，专门解决 limited view）
   **从未 drive**，因此它是提醒密度最高的会话（22 次里有大半在此），却 0 次采用——**提醒出现在
   Agent 已经知道该干什么的地方（读数据），而不是它需要提示的地方（段结束）**。

### 16.3 重新定义原语：「drive 为主」到底是什么

**现行单位**：一次 `drive` = 一段 = 跑到交接或 `done` 为止；`MAX_SEGMENTS = 4` 段/会话；
`resume{hint}` = 指名一步（agent 驾驶模式下引擎执行后通常立刻再交接）。

**任务形状**（本轮实测）：导航 1 段 + 筛选 1–2 段 + 5 ×（进店 + 评论区）= **7–10 个 leg**，外加
5 次数据读取。与现行单位的关系：**段是对的，但"一个会话 4 段"装不下一个任务**（run3 撞上限后
118 步零 drive 正是这个后果），而"`resume` = 一步"又让续驾显得和 `act` 等价。

**结论：正确的单位是 leg（一个有可验证终点的子目标），段的执行是对的，但必须满足三条**：

- **记账单位是 leg**：Agent 应当能说出"这个任务有 7 个 leg，我在第 3 个"，而不是"我点了第 41 下"；
- **已知 URL 的里程碑不是 leg**（用 `goto`，不花段配额、不花模型询问）；
- **段的容量必须覆盖任务**（7–10 leg/任务 → 段上限至少 16，或段账/session 账分离）。

**「drive 为主」的可测定义**（取代"动作份额 ≥80%"——按实测它在本任务形状上不可达，见 16.6）：

| 指标 | 定义 | 基线 run4 | 目标 P0 | 目标 P1 |
|---|---|---|---|---|
| **M1 决策支撑观察轮数** | `explore + observe + snapshot + read_image + bash`（扒池） | **47**（41%） | ≤20 | ≤5 |
| **M2 agent 轮数** | transcript 的 step 数 | **114** | ≤45 | ≤25 |
| **M3 引擎动作占页面变更动作** | 引擎执行的 click/fill/select ÷ 全部页面变更动作（`goto` 单列，不计入分母） | 3/41 ≈ **7%** | ≥30% | ≥50% |
| **M4 段账** | `legs 完成数 / legs 总数`（Agent 自述，与回执 `segment` 交叉核对） | 无（不可见） | 可见 | 可见且 ≥80% |

M1 是主指标：**只有当 Agent 不再替引擎看页面，drive 才算"为主"**。M3 故意不设 80%——
`goto` 与数据读取是合法的非引擎动作，把它们算进分母会把一个正确的行为判成失败。

### 16.4 观察成本：是性能硬底，不是 token 硬底

前面 57% 的 S 是决策支撑观察，但**它是不是 token 的硬底，取决于"谁看"**：

- **Agent 看** → 池/截图/JSON 全进 transcript，且此后每一步都要重读一遍（`(N/2)·S` 里的 S 被永久放大）；
- **引擎看** → 只留一条 ~0.8k 的回执，**不进 transcript 的累积项**。

所以「状态型子目标必须看页面」是**正确的事实**，但它推出的是"必须有人看"，不是"必须 Agent 看"。
真正不可压缩的只有两块：

1. **数据读取**：最终要写进报告的内容必须进 Agent 上下文一次。本轮 = 5 家 × 首条评论（~1.5k）
   ≈ **7.5k token**，一次性。
2. **语义判断**：200/4.6 这类页面不存在的值，必须 Agent 读页面后决策（本轮花了数轮探索）。

**下界公式**（把两块不可压的 + 每轮固定税算进去）：

```
tokens_floor = N_min·c₀ + (N_min/2)·S_min
N_min  = 1（open） + legs（7–10） + 数据读取（5） + 收尾（1） ≈ 14–17 轮
S_min  = drive 回执（7–10 × 0.6–1.0k） + 数据（7.5k） + open 回执（1.2k） ≈ 14–20k
```

| N_min | c₀=24.4k | S_min | floor |
|---|---|---|---|
| 14 | 342k | 14k | **440k** |
| 17 | 415k | 20k | **585k** |

**即硬底 ≈ 0.44–0.59M，约为 run4 的 14–17x、run3 的 30–40x。** 其中 **71–78% 是 `N_min·c₀`**——
所以到了这个量级，**唯一还能压的杠杆是 c₀ 本身（工具 schema）**，而本桥 9 个工具占 c₀ 的 27%，
把它们从 6.6k 砍到 2k，floor 可以再降到 ~0.36M。

### 16.5 最终方案

#### 做（按此顺序，前三条是 P0，后两条是 P1）

| # | 做什么 | 落点 | 为什么是它 |
|---|---|---|---|
| **P0-1** | `nextLines` 段级化：把"下一步"从元素改成**段**——有可点元素时给 `drive{goal:"<这一段>"}` 为主选项，`act{target}` 降为"只走一步、不接驾驶段"的兜底；只有页面已收敛到单步终点（例如弹层里只剩 Apply）时才把 `act` 排前 | `src/app/session-explore.ts`（`nextLines`，265 行文件） | 这是 run4 最直接的推手：引擎自己的回执把 act 定义成首选项 |
| **P0-2** | `done`/段终态回执交代**段账**：`segment n/4`、剩余段数、下一段 `drive{goal}`；满段时给 close→open 两步 | 桥 `renderSessionResult`（`integrations/dsh-bridge/src/index.ts`）+ `session.ts` | 引擎已支持"带新 goal = 下一段"，但事实从不出现；run4 只用 2/4 段 |
| **P0-3** | `DRIVE_NEXT` 挂点从「从未 drive 过」改为「上一次段结束之后」，并把文案改成段级（"上一段已结束；下一段用 `drive{goal}`"） | `integrations/dsh-bridge/src/session.ts`（`withDriveNext`） | run4：从未 drive 的会话里提醒密度最高、采用 0 —— 位置错了 |
| **P1-4** | `MAX_SEGMENTS` 4 → 16 | `src/app/session-driver.ts` + `tools/verify-session-drive.ts`（`scenarioSegmentCap`） | 本任务 7–10 leg；4 段装不下 → 会话翻页成本（open + 重观察） |
| **P1-5** | 本桥工具面 9 → 2（`session` + `status`；`run/apps/learn/test/app_*` 按需懒注册） | `integrations/dsh-bridge/src/index.ts` 的注册面 | c₀ 的 27% 是本桥 schema；每轮都付 |
| P1-6（可选） | `driveEvents` 保留 `picked_by`/`pick_authority` | `integrations/dsh-bridge/src/session.ts` | 让"这步是零模型规则档"可见，建立信任（纯投影增量） |

#### 不做（明确）

| 不做 | 理由 |
|---|---|
| 继续加"该用 drive"的提醒 | run1 37 次 → 0/105；run4 22 次 → 2/114。**已证伪** |
| 降 `conf_floor` / 改弃权阈值 | 弃权在 `passesFloor` 之前短路，改闸门不改变弃权 |
| 让模型判定完成 | 红线：完成只认信号 |
| 引擎侧候选信号（`signal-induction` 运行期） | 过拟合 + 需新承载面；且 16.2 表明瓶颈不在"不知道该声明什么" |
| `open{goal}` 词面拒绝"等待/确认"类目标 | 词面表 = 过拟合 + 误伤 |
| 会话级 `max_segments` 字段 | 五处同步换一个常量能解决的问题，性价比低 |
| 追加 `unblock_actions.args` 信号模板 | 破"no invented args key"纪律；文本面已够 |

#### 契约同步清单

| 改动 | 会红的 lane / 生成物 |
|---|---|
| P0-1 | `verify:pilot`（explore 场景的 next 行断言可能钉了文案）；`prompt-hit` 的 explore 组（若进模型可见描述） |
| P0-2 / P0-3 / P1-6 | `npm run bridge:test`（回执断言 + 断字节不变的那些） |
| P1-4 | `tools/verify-session-drive.ts` 的 `scenarioSegmentCap`（4 处断言） |
| P1-5 | `npm run bridge:test`；`prompt-hit bridge_desc`（warn-only，不阻断） |

#### 验收（同一 Maps 任务、同一站点、同一地区重跑）

| 门 | M1 观察轮 | M2 轮数 | M3 引擎占比 | tokens | 墙钟 |
|---|---|---|---|---|---|
| 基线 run4 | 47 | 114 | 7% | 7.52M | 11.8 min |
| **P0 后** | ≤20 | ≤45 | ≥30% | ≤2.0M | ≤7 min |
| **P0+P1 后** | ≤5 | ≤25 | ≥50% | ≤0.9M | ≤4 min |

#### 回滚

- P0-1/P0-2/P0-3：三条都是**文本与挂点**，逐条独立还原（不共享状态）；
- P1-4：一个常量 + 一条 lane 的四处断言；
- P1-5：注册面的开关（保留 `defineTool` 定义、只改注册集合）。

#### Kill criteria（什么情况下承认这条路失败）

跑两次同一任务（P0 落地后）：

- **M1 未降到 ≤20**（Agent 仍在大量替引擎看页面）**或**
- **M2 未降 ≥30%**（<80 轮）

→ 承认「drive 为主」对**单次、读多写少**的任务不成立，**停止在该任务族投入 drive 优化**，
转向 **app-first**：把任务录成 `app.mjs`（`ctx.step` + 结束态 invariant），首次成本高，但复跑
≈ 一次 run（无 Agent 轮、无 transcript 重放）。**这不是否定 drive——drive 是"首次探索"的路径，
app 是"重复执行"的终局；把二者混为一谈才是真正的方向错误。**

### 16.6 反证与推算

#### 6.1 如果 drive 采用率提到 80%，这个任务会变成多少

**推算过程**（用 16.1 的模型，c₀=24.4k）：

| 项 | 现值（run4） | 80% 采用后 | 依据 |
|---|---|---|---|
| legs 由引擎完成 | 1 / 7 | 6 / 7 | 80% |
| Agent 轮数 | 114 | 1 open + 7 drive + 5 数据读 + 1 收尾 ≈ **14** | 每 leg 一次 `drive` |
| S | 79.7k | 7×0.8k（回执）+ 5×1.5k（评论）+ 1.2k（open）≈ **14.5k** | drive 回执 ~0.6–1.0k |
| tokens | 7.52M | 14×24.4k + 7×14.5k = 342k + 102k ≈ **0.44M** | 模型 |
| 墙钟 | 11.8 min | 14 轮 × ~6 s + 7 leg × ~12 s ≈ **2.8 min** | 实测延迟 |

**所以 80% 采用率下 ≈ 0.44M / 2.8 min（17x token、4x 时长）。** 但这个数有一半是假的，因为：

1. **本任务只有 7 个 leg，其中 5 个是"进店 + 读评论"**——`goto` 直达 place URL 比 drive 更便宜
   （1 轮 / ~550 token），所以真实的 80% 采用率不会落在这些 leg 上；
2. **Agent 仍必须自己读 5 条评论**（数据不可委派），这 5 轮 × 24.4k = 122k 是逃不掉的；
3. 因此在**本任务**上现实上限是 **0.6–0.9M / 3.5–4.5 min**，而不是 0.44M。

#### 6.2 什么情况下这套方案是错的

1. **任务以读为主**：本次 5 家评论 = 10 轮数据读，占轮数近一半。读多写少的任务里，drive 的
   可压缩空间本来就小——M3 会永远上不去，而那**不是失败**。
2. **语义判断不可委派**：200 与 4.6 在页面上不存在，Agent 必须自己看页面决定映射。这类判断
   每多一次，M1 就多 1–2 轮且**不该被优化掉**。
3. **站点可直达**：`goto` 是 drive 的直接竞争原语（run3 用了 12 次）。如果一个站点的主要里程碑
   都能用 URL 表达，那么"drive 为主"在这站上就没有意义——**该做的是 URL 模板化**，不是驾驶。
4. **任务重复**：若同一任务要跑 N 次，app-first 的边际成本曲线完全不同（复跑 ≈ 一次 run），
   此时任何 drive 优化都只是在优化"第一次"。
5. **宿主把结构化 `value` 也注入上下文**：那 16.4 的"引擎看不进 transcript"前提消失，收据自足的
   收益归零（但 P0-1/P0-2 仍在）。
6. **M3 上去了但 M1 没下来**：说明 Agent 只是把 `act` 换成了 `drive`，仍然每段先 explore 一次看页面
   ——**观察成本才是真瓶颈**，此时该继续压 P0-1（段级建议）与 P1-5（c₀），而不是加更多入口。

### 16.7 实测与既有结论不符（本章推翻的）

| # | 既有说法 | 实测 | 影响 |
|---|---|---|---|
| 1 | §15.0：run3 c₀=41k、run1 c₀=31k | **c₀ 四轮恒定 24.3–24.5k**；41k 是第 22 步上下文、31k 是第 13 步 | §15 的目标线全部重算（已就地更正）；硬底从 1.64M 降到 0.98M |
| 2 | §15.0：S(run3)=115k | **132.2k**（逐 op 归因聚合 = 132.3k） | 累积项被低估 15% |
| 3 | 任务书/我上一轮：`done` 回执是"死胡同" | **结构上不是**：`SessionPilotDriver.start()` 的段终态分支明确「带新 goal = 下一段」，run4 只用了 2/4 段。它是**引导**死胡同，不是通道死胡同 | 修法是"把已存在的事实写进回执"（P0-2），不动引擎 |
| 4 | 我上一轮：观察成本是 token 硬底 | **对性能是，对 token 不是**：引擎看页面不进 transcript；只有"数据读取"与"语义判断"是硬底 | 硬底从"不可估"变成可算的 0.44–0.59M（16.4） |
| 5 | 我上一轮：中性措辞能提升采用率（run2 3/3） | **部分成立但不可外推**：run2 是 12 轮短会话；run4 有 22 次提醒仍 2/114 | 提醒不是杠杆；P2 提示词面优先级降到最低 |
| 6 | 「`MAX_SEGMENTS=4` 是硬墙」 | **取决于任务腿数**：run4 只用 2 段（不是硬墙），run3 撞上限后 118 步零 drive（是硬墙） | 段配额按"任务 leg 数"设计（P1-4），不是按会话数 |
| 7 | 「`goto` 是某次性的取巧」 | run3 用 12 次 `goto` 直达 place URL，是它 182 步里最省的一段 | `goto` 是合法的竞争原语，M3 的分母必须把它单列（16.3） |

---

## 17. P0 落地后的 A/B 实测与 kill 判定

> 输入：同一 Maps 任务、同一零提示（纯任务描述，不含任何操作提示）、两次**跑完**的对照。
> A/B1 = P0 文字未生效（见 17.2）；A/B2 = P0 三条全部生效。基线取 run3（中性提示、L0 之前、已跑完）。

### 17.1 数据

| | A/B1（P0 未生效） | A/B2（P0 生效） | run3（中性提示，L0 前） |
|---|---|---|---|
| agent 轮数 | 198 | 232 | 182 |
| 工具调用 | 263 | 232 | 182 |
| **M1 决策支撑观察** | 111 | **78** | 85 |
| drive 实调 | **0** | **4** | 5 |
| act / goto | 92 / 4 | 87 / 11 | 30 / 12 |
| tokens | 28.87M | 24.68M | 17.56M |

### 17.2 P0 是否真的生效

- **A/B1 未生效**：`nextLines` 的段级建议当时门控在「零票规则档有自证地址」上，而该轮两次 explore 都是
  `suggested: none` → 走的是未改动的兜底句。**即：只在 `act` 最划算的页面才推荐 `drive`，方向反了。**
  门控已改为「池非空即给」。
- **A/B2 生效**：新文案在回执里全部出现（段级建议 2 次、`done` 段账 1 次、段级提醒 2 次、`finish:` 行 3 次）；
  agent 推理里多次出现 "Let's drive."，drive 从 0 次变成 4 次。

### 17.3 4 次 drive 的实际结果

| 目标 | 结果 |
|---|---|
| 打开应用菜单并点 Maps | `done`，**3 步 / 2 次模型询问**（同一子目标手驾 15–17 步） |
| 点 Restaurants 分类 chip | step 0 弃权 0.91（30 候选；chip 要先缩放地图才进池 → **池召回**） |
| 搜索框输入 Singapore | `needs_value`（引擎按红线不猜值；回执已给 `resume 带 value` 形状，调用方未用） |
| 展开第一条评论的 More | step 0 弃权 0.66 |

调用方在 A/B2 的结论原文：**"The drive engine seems weak."** —— 反复的零步弃权把"愿意试"转成了负面先验，
这比"不肯试"更伤后续轮次。

### 17.4 kill 判定（按 16.5）

| 门 | 目标 | A/B2 | 判定 |
|---|---|---|---|
| M1 决策支撑观察轮数 | ≤20 | **78** | 未达标 |
| M2 agent 轮数 | 降 ≥30%（vs 182 → <128） | **232** | 未达标 |

干预确实生效（不是"没测到"），两条门都未达标。

### 17.5 决定与理由

1. **本任务族转 app-first**：把流程录成 `app.mjs`（`ctx.step` + 结束态 invariant）。首次成本高，但复跑
   ≈ 一次 run（无 agent 轮、无 transcript 重放）。drive 保留为**首次探索**的路径，不是重复执行的终局。
2. **P0 三条保留并提交**：它们修的是真缺口（`done` 段账与下一段出口、段终态后的段级提醒、explore 的
   段级建议），且实测把 drive 从 0 拉到 4、M1 降 30%。不是它们无效，是**不够**。
3. **瓶颈已经转移**：从"agent 不肯试"（P0 已解决）变成**引擎在状态型子目标上的 step-0 弃权**——
   池召回（目标要缩放/滚动才进池）、值注入（`needs_value` 的形状给了但调用方没用）、隐藏元素。
   **文案层到此为止**，再改提示词/回执不解决这三项。
4. **若将来要重启 drive 优化**，先攻这三项（池召回 / 值注入 / 隐藏元素），不要回到文案层。

### 17.6 与 16 章结论的修正

- 16.2 的经济学结论**成立**（`act` 确定性、`goto` 更省、drive 动作面与 act 同构），A/B2 再次印证：
  agent 试了 drive，但引擎在单步/状态型子目标上零步弃权，于是又退回手驾。
- 16.4 的 token 下界（0.44–0.59M）**在 app-first 下才可达**；agent 轮数下界（14–17 轮）在本任务族
  没有被 drive 路径实现——A/B2 是 232 轮。
- 16.5 的 kill criteria 已按 17.4 执行：**该任务族停止投入 drive 优化**。

---

## 18. 题面可达性：弃权即细化请求

> 状态：**评审 + 实施方案**（不实施）。输入：第 4 轮 / A/B1 / A/B2 实测、引擎源码、桥面投影与渲染、
> `docs/DECISION_ENGINE_TREE_DESIGN.md` 与 `docs/DECISION_ENGINE_ROADMAP.md` 的既有设计。
> 红线：完成只认信号；不新增停因（13 值）/ `abstain_reason` 值（4 值）/ handoff 顶层键；不动 caps 表；
> 不降 `conf_floor`（弃权在 `passesFloor` 之前短路）。

### 18.0 结论摘要

1. **这个方向不是新想法，是引擎里已经被写好、但被弃权分支抢占掉的意图**。`pilot-evidence.ts` 的
   `LOW_CONFIDENCE_DIRECTION` 三档里，`model-unsure` 档的处置方向原文就是「**这才该调题面或换问法**」；
   另两档（`observation-empty` / `observation-all-forbidden`）明写「不要调题面」。但停因摘要的方向句
   是一条**优先级链**：`arrivalDirection` → `routeDirection` → `modal-blocking` → `observeWait` →
   **`abstainDirection`** → `LOW_CONFIDENCE_DIRECTION[kind]`。模型弃权时 `abstainDirection` 恒非空，
   于是 `model-unsure` 那句**在它唯一适用的场景里被抢占**——实际落到 Agent 上下文的是「先核对是否已
   达成，再查池召回」，`pilot-unblock` 的弃权分支还追加一句「缺的是达成确认或入口召回，**不是把目标
   换个说法**」。**引擎同时持有两个相反的答案，弃权分支赢。**
2. **题面已经带决策历史，弃权时丢的不是历史而是出口**。驾驶问句由 `drivingGoalText` 单源拼装：
   `goal | 当前页 | 期望页 | 已执行: 1.{target}[changed/no_change/failed] ×N`（步史 ≤`DECISION_HISTORY_STEPS`
   折叠）。`redirectReset()` 清 `history` / `ledger` / 调 `noteRedirect()`，正是"细化题面后清掉本轮决策
   历史"；而 `opts.goal` **全仓只有一处**会被改（`pilot-commands` 的 `redirect{goal}`），且紧接着就是
   `redirectReset()`——**细化题面今天没有调用形状**。
3. **交接不是缺观察，是观察没进文本面**。桥 `driveHandoff` 投影 **32 个键**，文本面只渲染 **5 个**
   （`summary` / `what_would_unblock` / `unblock_actions` / `abstain_reason` / `resume_actions`）；
   账本（已试 N 次 · outcome，≤8 条）、禁选集合、池窗口在 `why_stuck.evidence` 里，**桥面整体丢弃**。
   副驾驶要分析只能去读证据文件（`pool.json` ~20KB / `observe.json` ~37KB / `dom.html` ~490KB）——
   按 §16.1，每多一轮 agent 调用 ≈ +104k token。

### 18.1 复核：四条主张逐条回源码

| 主张 | 复核结果 |
|---|---|
| `redirectReset()` 清决策历史 | **成立**。清 `history` / `forbidden` / `ledger`，调 `askAdapter.noteRedirect()`（leg 自增 + 账本实例重建），并清 `opts.finalSignal` / `expectArrival` |
| handoff 已有 `top_k[].observation` | **不成立（需更正）**。`PilotHandoffTopPick` 只有 `ref` / `label` / `score`；`observation?: ObservationFacts` 是**交接顶层**字段，且只有三个数：`pool_size` / `forbidden` / `empty_labels`。`model_abstain` 也只有 `pool_size` / `asks` |
| 桥面文本只渲染一小部分 | **成立且更严重**：投影 32 键、渲染 5 键；`why_stuck.evidence` 整块不投影（契约注释自述「桥面整体丢弃 evidence」，停因专属事实是靠"同时展开进交接块顶层"才活到桥面的） |
| `arrival-suspected` 怎么解释 | 生产者唯一是 `selectTool` 里 `this.expectArrival !== null && expectArrivalHit(...)`（声明式、零模型、抽池后任何选点之前）；语料 0 次触发是因为**从未被喂过** |

**新核出的三条（既有文档没有）**：

1. **`resume{goal}` 今天会被静默丢弃**。`driveCommandLine` 无条件透传 `goal`，`driveCommandProblem`
   已校验它非空，但 `pilot-commands` 的 `resume` 分支只读 `value` / `target` / `skip` / `hint`——
   **从不读 `goal`**。任何"用 `resume{goal}` 细化题面"的说法在今天都是空操作。
2. **跨轮决策记忆在 `ledger`，不在 `forbidden`**。`extractPoolForDrive` 每轮 `this.forbidden.clear()`
   后从 `poolForDriveOf({ledger})` 重建禁选；`PilotLedger` 按 `esig` 键记账（ref 重编号不失效），
   同时喂三处：`notesFor`（模型看到的「已试 N 次 · outcome」）、禁选平移、`guardStop`
   （`PILOT_REPEAT_LIMIT = 3` → `stuck_inert`）。**保留历史 = 保留 `history` + `ledger` + 不调
   `noteRedirect()`；`forbidden` 无需特殊处理。**
3. **树里已经给"重述题面"留了位置**。`pilot-tree.ts` 的 `select --abstain--> handoff` 边上写着
   「abstain 的落点就是"重述题面"将来的挂载位：把这条边改指一个新状态即可，不必动 walker」；
   `docs/DECISION_ENGINE_TREE_DESIGN.md` §3 的应用树写明 `below-floor → [rephrase?] → 重述 → 回注入面
   ｜穷尽 → [handoff]`，并在"树形态解锁"里把 `rephrase` 列为可放置单元（Roadmap F3a，L 级，依赖 F2b 数据）。

### 18.2 重新定义弃权：四个 `abstain_reason` 在新语义下

**一句话**：弃权 = 引擎在说「**按这个题面我无法决策**」，正确响应是**细化题面**（补背景 / 补值 /
补前置条件），不是接管任务。四个值在新语义下**够用**，但必须与随附事实一起读——单看值会把两类
不同处境混在一起。

| 值 | 生产条件（`abstainReasonOf`） | 新语义 | 细化题面能修吗 |
|---|---|---|---|
| `needs-human-value` | `stop === "needs_value"` | **题面缺值**：值只来自声明/观察，引擎按红线不猜 | **能，且是最纯粹的一类**——把值写进题面或 `slots` |
| `no-valid-target` + `model_abstain` | `low_confidence` 且模型看过候选后弃权 | **题面不可达**（或目标已达成）——两者必须靠观察事实分辨 | **能**：补背景/前置条件；已达成则 `finish` 验信号 |
| `no-valid-target` + `pool_size === 0` | `low_confidence` 且池空（无 `model_abstain`） | **不是题面问题**：抽取/渲染没给候选 | **不能**——先查抽取/等渲染（`observation-empty` 档已明写「不要调题面」） |
| `arrival-suspected` | 声明式 `expect_arrival` 命中 | **题面可能已达成**：到站 ≠ 完成 | 不需要细化题面——声明 `final_signal` 后 `finish`（完成只认信号） |

**`no-valid-target` 的二分必须靠随附事实**（都在交接里、都不在文本面）：`model_abstain` 是否存在、
`observation.pool_size` / `forbidden` / `empty_labels`、`top_k`（模型给了分的候选）、`low_confidence_kind`
（`observation-empty` / `observation-all-forbidden` / `model-unsure`）、`url` / `from_url`。

**实测支持**（两轮都是真数据，不是推断）：

- run2 / run3 的弃权是**目标已达成**（页面已在 `/maps`、已在 `/maps/search/Restaurants`、筛选面板已开）——
  "先核对是否已达成"是对的；
- A/B2 的 3 次 step-0 弃权是**题面不可达**：点 Restaurants chip（chip 要先缩放地图才进池 → 题面缺前置条件）、
  搜索框输入 Singapore（`needs_value` → 题面缺值）、展开评论 More（64 候选、弃权 0.66 → 需看池才能判断）。
  **3 次里 2 次细化题面可修，1 次需要池事实。**

**不变的部分**：`blocking-precondition`（遮挡）不是弃权——`abstainReasonOf` 在 `hasPrecondition` 时
返回 `null`，方向句是「先关闭遮罩或换入口，不要调题面」。新语义不动它。

### 18.3 题面契约：背景与目标怎么进题面

**现状**：题面 = `drivingGoalText(goal, history, url, expectUrl)`，即 `goal | 当前页 | 期望页 | 已执行: …`。
背景只有三样：当前页、期望页、步史。此外 `pilot-ask-adapter` 的 ports 已提供三条背景通道：
`rowFacts`（L1 候选事实，声明式）、`siteFacts`（L4 站点知识，按 hosts 匹配）、`stepNotes`（上一步动作）。

**结论：本轮不需要新增请求字段。** 背景与目标都由调用方写进 `goal` 自由文本（引擎无法替调用方判断
"这个页面上什么算背景"），引擎侧要补的是**让题面可见**——`goal_digest` 已投影但**不在文本面**，副驾驶
看不到自己上一轮问的是什么，也就无从判断"题面哪里不可达"。

**若将来要结构化背景**（不在本轮）：`drive.background` 字段的代价是五处同步
（`driveStartProblem` + `session-runtime-contract` + `src/support/session-contract.ts` + 生成物 + 桥参数与描述），
且 `drivingGoalText` 是 run/pilot **两面同源**的题面单源，改它会同时动 run 面——**触发条件**是
实测出现"调用方写了背景但引擎仍 step-0 弃权、且背景在题面里可辨识"的样本，本轮没有这样的证据。

### 18.4 细化题面 ≠ 换语境

**调用形状（推荐）**：`drive_command{cmd:"resume", goal:"<细化后的题面>"}`

理由（逐条可核）：

- `goal` **已在** `driveCommandLine` 白名单与 `driveCommandProblem` 校验里——**零枚举、零生成物、零 caps**；
- `resume` 要求有未决交接（model 模式），而弃权交接正是那个请求——**语义天然对齐**；
- 与既有 `resume{hint}`（点名一步、唯一命中即确定性、零模型）成对：**`hint` = 更尖的目标，`goal` = 更可达的题面**；
- `redirect{goal}` 保持"换语境"语义不变（清历史/账本/leg），**两种意图不再共用一个调用**。

**必须改的实现**：`pilot-commands` 的 `resume` 分支读 `args.goal` → 写 `target.opts.goal`，
**不调 `redirectReset()`**（这是与 redirect 的唯一实质差别），并回执标出"题面已细化、决策历史保留"。
`pilot-runtime` 的 `drivingGoal()` 每轮从 `this.opts.goal` 现取，细化后的题面下一轮即生效。

**保留决策历史的具体后果与防护**（不是"保留就好"）：

| 保留项 | 保留后的行为 | 防护（已存在，不新增） |
|---|---|---|
| `history`（≤6 步折叠） | 题面 `已执行:` 段继续显示做过什么、结果如何 | 折叠同名同结果步（`foldSteps`），不重复占题面预算 |
| `ledger`（esig 键记账） | 模型在题面看到每个候选「已试 N 次 · outcome」；禁选平移继续生效 | **`guardStop` 在 `PILOT_REPEAT_LIMIT = 3` 停 `stuck_inert`**（13 值闭集内）——重试风暴的硬界 |
| leg 作用域（不调 `noteRedirect()`） | 决策账本实例不重建，跨轮记账连续 | 账本实例按 lifetime 绑定，leg 不变则不重置 |
| `forbidden` | 每轮从 ledger 重建，**无跨轮副作用** | 不需要特殊处理 |

**已知代价（必须写进回执/文档，不许靠清账本绕过）**：细化后的正确目标若恰好已被试满 3 次，
`guardStop` 会停 `stuck_inert`。这是**诚实结果**——回执带账本证据，逃生口是 `redirect`（真换语境）
或换目标。**不许**为了 refine 去清 `ledger` 的 tries 计数：那正是重试风暴的入口。

**`cbec7ef` 与本方向的关系**：`redirect` 作废 `final_signal` / `expect_arrival` 是**完成判据**语义
（"什么证明做完了"），与**决策历史**（"我试过什么"）是两条正交的线，**可以也必须分开**：

- `redirect`（换语境）= 换目标 → 判据作废 + 历史清空（现状，保留）；
- `refine`（`resume{goal}`）= 同一目标补背景 → **判据保留**（目标意图没变、页面没变）+ **历史保留**。

`refine` 保留判据的残余风险：调用方借 refine 把目标收窄成子目标，而旧 `final_signal` 描述的是整体
目标 → 可能提前判完成。**缓解**：回执必须回显**当前生效的完成判据**（`final_signal` /
`expect_arrival`），让副驾驶看得见；真要换判据就用 `redirect` 或起新段。

### 18.5 决策树：弃权路由

**本轮不动树**。理由：`TREE_STATE_KINDS` 是 5 值闭集且注明「新增 kind = 改引擎（须过架构评审）」；
`validateTree` 要求**每个已声明结果都有出边**（`handoff` kind 零结果，故不需要边），新增
`rephrase` 单元要么加 kind（引擎改动）、要么借用 `handoff` kind 返回 `{suspend}`（语义借用）。
Roadmap 把 F3a（步级 done + 阶梯第 5 档重述题面）定为 **L 级、依赖 F2b 数据**。

**树侧的可选路径（P1，需架构评审）**：`StateOutcome` 已有 `{suspend}`，`walkTree` 返回
`{kind:"suspend", reason}`，`pilot-runtime` 把 `await-consult` 映射成 `PILOT_AWAIT_CONSULT`、其余映射成
`PILOT_AWAIT_PICK`，`session-driver` 把后者映射成 `status:"await_pick"`——**"题面不可达，请细化"
可以是一个挂起而不是停因**，因此**不需要新停因**。`select --abstain-->` 这条边改指新状态即可，
walker 不动（`pilot-tree.ts` 注释已如此预告）。

**P0 用交接内容表达同一语义**（不动树）：弃权交接的文本面直接说"题面不可达：请用
`resume{goal}` 细化题面（保留决策历史）；若目标其实已达成，声明信号后 `finish`"。

### 18.6 交接携带本轮观察：最小事实集

**目标**：副驾驶拿到交接后**不需要再 observe / 读证据文件**就能开始分析。

**缺口分两层**：

- **渲染缺口（零契约、零 caps）**：已投影未渲染的键里，与"判断题面可达性"直接相关的是
  `goal_digest`（题面回显）、`top_k`（≤5：ref/label/score）、`observation`（pool_size/forbidden/empty_labels）、
  `model_abstain`（pool_size/asks）、`low_confidence_kind`、`precondition_named`、`needs_value`、
  `from_url`、`stop_reason`、`blocked_before_action`、`wall`、`frames_excluded`、`evidence_refs`、
  `weak_picks`、`policy_refused`、`nav_error`、`off_envelope`、`expect_url`、`final_signal` / `signal_source`。
- **投影缺口（需动 caps 表，本轮不做）**：`why_stuck.evidence` 里的 `ledger`（≤8：desc/tries/last_outcome）、
  `forbidden`（≤40）、`pool_window`（cap/pool_size/at_cap）、`observe_wait`、`inert_run`。
  `BRIDGE_HANDOFF_CAPS` 在**生成物**里，新增带界的投影键 = 动 caps 表 + 重生成 → **须显式批准**。
  引擎侧已有先例（停因专属事实"既进 `why_stuck.evidence` 也展开进交接块顶层"），账本可照此上提。

**P0 最小事实集（全部来自已投影键）**，按"副驾驶要回答的三个问题"组织：

| 副驾驶要判断 | 需要的已投影事实 |
|---|---|
| 题面问的是什么 | `goal_digest` + `url` / `from_url` / `expect_url` |
| 模型看到了什么、为什么不肯选 | `top_k`（≤5：label + score）+ `model_abstain`（pool_size/asks）+ `observation`（pool_size/forbidden/empty_labels）+ `low_confidence_kind` |
| 目标在不在池里 / 是不是遮挡 / 是不是缺值 | `precondition_named` + `needs_value` + `frames_excluded` + `wall` + `stop_reason` |
| 完成判据现在是什么 | `final_signal` / `signal_source` / `expect_url` |

渲染位置建议：题面回显与候选摘要放在 `handoff:` 之前（先"问了什么、看到了什么"，再"为什么停"）；
其余按现有行序追加。**不新增 handoff 顶层键、不动 caps 表**——全部是既有键的文本化。

### 18.7 与已推送三个 commit 的冲突处置

| commit | 判定 | 处置 |
|---|---|---|
| `cbec7ef` fix(engine)：redirect 作废段级 `final_signal` / `expect_arrival` | **保留，不改** | 它清的是完成判据（防假完成），与决策历史正交。`refine` 走 `resume{goal}`，**不经过** `redirectReset()`，因此天然不受影响 |
| `a826d7e` feat(explore)：`next` 建议以段为单位、drive 首选 | **保留，补一句** | 它把建议单位从元素改成段，方向一致；但段级建议目前只说"这一段用 `drive{goal}` 一次走完"，**未覆盖"题面不可达时该细化题面"**。P0-2 改弃权方向句时一并覆盖 |
| `fdf9e60` feat(bridge)：`done` 段账 + 段终态段级提醒 | **保留，不改** | `done`（段终态）与弃权交接（未决）是两条不同出口；段级提醒挂在段终态之后，语义正确。P0-1 的渲染增量与它同文件同函数，注意不破坏"无交接回执逐字节不变"的既有纪律 |

**三者都不需要回滚**。本方向是在它们之上补"弃权交接的语义与事实"，不是改它们的结论。

### 18.8 实施方案

#### 做（按此顺序）

| # | 做什么 | 落点 | 契约代价 |
|---|---|---|---|
| **P0-1** | 交接文本面渲染已投影事实（18.6 最小事实集）：题面回显 + 候选摘要 + 池构成 + 判据现状 | 桥 `renderSessionResult`（`integrations/dsh-bridge/src/index.ts`）+ `passthrough.test.ts` | 零（不新增键、不动 caps、不动生成物） |
| **P0-2** | 弃权方向句改为"题面不可达 → 细化题面"：把 `abstainDirectionOf` 与 `pilot-unblock` 弃权分支里「不是把目标换个说法」改成按事实分流（已达成 → `finish` 验信号；未达成 → `resume{goal}` 细化题面），并让 `model-unsure` 档既有的「这才该调题面或换问法」不再被抢占 | `src/app/pilot-evidence.ts`（`abstainDirectionOf` / 优先级链）、`src/app/pilot-unblock.ts`（`baseUnblockHints` 弃权分支） | 零（只改文本，不改停因/弃权值/键集） |
| **P0-3** | `resume{goal}` = 细化题面：读 `goal` 写 `opts.goal`、**不调 `redirectReset()`**、回执标出"题面已细化、决策历史保留" | `src/app/pilot-commands.ts`（`resume` 分支）+ 桥回执 + `docs/AGENT_INTERFACE.md` | 零（`goal` 已在白名单与校验里；不新增指令枚举） |
| **P0-4** | 账本进交接（可选，需批准）：`ledger` / `forbidden` / `pool_window` 从 `why_stuck.evidence` 上提到交接顶层 + 桥投影 + caps 条目 | `src/app/pilot-handoff.ts`（沿用 `PilotHandoffStopFacts` 先例）+ `src/support/session-contract.ts` + 生成物 + 桥 | **动 caps 表**（须显式批准） |
| **P1-5** | 决策树 abstain 路由：`select --abstain--> rephrase`（挂起而非停因） | `src/app/pilot-tree.ts` + 引擎 `TREE_STATE_KINDS`（若新增 kind） | **改引擎**，须过架构评审（Roadmap F3a，L 级） |

#### 不做

| 不做 | 理由 |
|---|---|
| 新增停因 / 新增 `abstain_reason` 值 | 红线；四个值 + 随附事实已够（18.2） |
| 新增 handoff 顶层键（除 P0-4 显式批准外） | 红线；P0-1 只做既有键的文本化 |
| 让模型判定完成 / 引擎自动重述题面 | 红线（完成只认信号）；自动重述会把"卡住停驶交接"变成隐式推进 |
| 降 `conf_floor` | 弃权在 `passesFloor` 之前短路，改闸门不改变弃权 |
| 用词面表判"题面是否可达" | 过拟合 + 误伤；可达性由事实（池构成/候选/账本）判断 |
| 让 `refine` 清 `ledger` 的 tries 以避开 `stuck_inert` | 重试风暴入口；`guardStop` 是硬界 |
| 改 `drivingGoalText`（run/pilot 两面同源题面单源） | 会同时动 run 面；本轮无证据支持 |

#### 契约同步清单

| 改动 | 会红的 lane / 生成物 |
|---|---|
| P0-1 | `npm run bridge:test`（回执断言 + "无交接逐字节不变"纪律）；`verify:session-drive` 的 explore/handoff 断言（若钉了文案） |
| P0-2 | `verify:pilot`（停因摘要/解锁文案断言）、`verify:app-stop-context`（若钉了弃权方向句） |
| P0-3 | `verify:pilot`（`resume` 分支行为）、`verify:session-drive`（`drive_command` 场景）、`npm run bridge:test` |
| P0-4 | `src/support/session-contract.ts` + `session-contract.generated.ts` + `bridge:drift` + `bridge:test` |
| P1-5 | `verify:pilot`（树结构）、引擎 `validateTree` 相关 lane |

#### 验收（同一 Maps 任务、零提示、与 A/B2 同口径）

| 指标 | 基线（A/B2） | P0 目标 |
|---|---|---|
| 弃权交接后 1 次调用内出现 `resume{goal}` 的比例 | **0 / 3** | ≥ 1/3 |
| M1 决策支撑观察轮数 | 78 | ≤ 40（P0-1 直接砍掉"交接后重新 observe"） |
| agent 轮数 | 232 | ≤ 150 |
| 细化后重试风暴（同一 esig 试满 `guardStop` 的次数） | 0 | 仍为 0（>1 即失败） |
| 交接后读证据文件的轮数（bash 扒池） | 有（未计数） | 0 |

#### 回滚

P0-1 / P0-2 / P0-3 各自独立：P0-1 是渲染增量（还原函数即可）；P0-2 是两句文本 + 一条优先级链分支；
P0-3 是 `resume` 分支的一个 `if`。三者不共享状态，可逐条回滚。P0-4 需连生成物一起还原。

#### Kill criteria

P0 落地后同一任务重跑 **2 次**，任一条命中即停：

1. **弃权交接后 `resume{goal}` 比例 < 1/3** → 题面细化这条路不通（副驾驶宁可手驾），停止在该方向投入；
2. **M1 未降到 ≤ 40** → 说明"交接自足"没成立（副驾驶仍在替引擎看页面），回到 §17 的 app-first 结论；
3. **细化后出现重试风暴**（同一 esig 试满 `guardStop` ≥ 1 次）→ 保留历史的代价不可控，改为
   "细化时清 `history` 但保留 `ledger`"的折中再测一轮，仍风暴则停。

### 18.9 反证

1. **如果细化题面后引擎仍然 step-0 弃权**，说明不可达不在题面而在**池召回**：目标根本不在决策池里
   （A/B2 的 Restaurants chip 就是这种——题面写"先放大地图直到分类 chip 出现"能修，但那是**改变页面
   状态**的指令，引擎的动作面未必做得了）。判别式：细化后 `observation.pool_size` 不变且 `top_k`
   里没有目标相关候选 → 池召回缺口，题面层到顶。
2. **如果保留历史导致重试风暴**，早期信号是 `ledger` 的 tries 在细化后继续增长到 `guardStop`、
   或 `inert_run` 上升；这两个事实都在 `why_stuck.evidence` 里——**所以 P0-4（账本进交接）不是可选项，
   而是 P0-3 的可观测性前提**：没有账本，kill criteria 第 3 条测不了。
3. **如果副驾驶根本不读文本**（宿主把结构化 `value` 也注入上下文），P0-1 的收益归零——但 P0-2 / P0-3
   仍在。
4. **如果"已达成"与"题面不可达"在事实层仍分不开**（`top_k` 只有 label/score，没有 role/tag/hint，
   副驾驶看不出"这个候选是不是我要的那个"），则细化会退化成"再试一次"——此时 P0-4 的账本 + 候选
   hints 上提是必要条件，而不是可选。
5. **如果任务本身是读多写少**（本任务 5 家评论 = 数据读取为主），题面细化的收益上限本来就低——
   §17 的 app-first 结论不受本方向推翻。

### 18.10 实测与既有结论不符

| # | 既有说法 | 实测 | 影响 |
|---|---|---|---|
| 1 | handoff 的 `top_k[]` 每条带 `observation` | **不成立**：`PilotHandoffTopPick` 只有 `ref` / `label` / `score`；`observation` 是交接顶层字段且只有 `pool_size` / `forbidden` / `empty_labels` 三个数 | "交接已带观察"被高估；候选摘要里没有 role/tag/hint，副驾驶无法判断"这个候选是不是目标" |
| 2 | 桥面文本只渲染"一小部分"已投影键 | **成立且更严重**：投影 32 键、渲染 5 键；`why_stuck.evidence`（账本/禁选/池窗口）**整块不投影** | 18.6 拆成"渲染缺口（零契约）"与"投影缺口（动 caps）"两层 |
| 3 | 弃权时引擎建议"先核对是否已达成，再查池召回" | **是其中一条分支的文本，不是引擎的判据**：`LOW_CONFIDENCE_DIRECTION.model-unsure` 原文是「这才该调题面或换问法」，但被 `abstainDirection` 在优先级链上抢占 | 本方向 = 恢复被抢占的既有设计意图，不是新造语义 |
| 4 | 细化题面可以用 `resume{goal}` | **今天会被静默丢弃**：`driveCommandLine` 透传 `goal`，`resume` 分支从不读它 | P0-3 必须改实现，否则文档承诺是空操作 |
| 5 | 保留决策历史要处理 `forbidden` | **不必**：`extractPoolForDrive` 每轮清空并从 `ledger` 重建；跨轮记忆在 `ledger`（esig 键）+ `history`（题面） | 保留项从三项收敛为两项，防护靠既有 `guardStop` |
| 6 | `redirectReset()` 清历史与本方向冲突 | **部分冲突**：它同时清"完成判据"与"决策历史"，两者正交；`refine` 不走 `redirectReset()` 即天然分离 | `cbec7ef` 保留不改 |

---

## 19. 实施计划：让「细化题面」真的可达（两刀）

> 依据 §18。本章是**可开工**的落地清单：上游/下游现状已复核到符号级，两刀的写面互不重叠。

### 19.0 两刀与判据

| 刀 | 做什么 | 现状（已核） |
|---|---|---|
| **刀一** | `drive_command{cmd:"resume", goal}` 真的生效 | 通道**物理通、语义不可见、功能死**：桥参数面有 `goal`（描述只提 `open`/`drive`/`explore`，未提 `drive_command`）；`driveCommandProblem` 只验非空即放行；`driveCommandLine` 透传；**`resume` 分支只读 `value`/`target`/`skip`/`hint`，从不读 `goal`** → 静默丢弃，无错误无效果 |
| **刀二** | 弃权方向句按事实分流（已达成 → `finish`；题面不可达 → 细化题面） | `abstainDirectionOf` 是**常量句**「先核对是否已达成，再查池召回」，只要 `modelAbstained` 就非空；优先级链把 `LOW_CONFIDENCE_DIRECTION["model-unsure"]`（「这才该调题面或换问法」）挡在后面 → **那句话在它唯一适用的场景里取不到**；`pilot-unblock` 弃权分支还追加「不是把目标换个说法」 |

**判据（两刀共用）**：`HandoffContext` 里可取 `arrivalSuspected` / `finalSignal` / `observation`（`pool_size` / `forbidden` / `empty_labels`）/ `modelAbstain`（`pool_size` / `asks`）/ `stepCount` / `ledger` / `history`。

- **已达成**：`arrivalSuspected === true`，或已声明的 `finalSignal` 成立 → 出口是 `finish{signal}`（既有分支，优先级链里已在最前）。
- **题面不可达**：`low_confidence_kind === "model-unsure"`（池里有可用候选、模型弃权）且无到站证据 → 出口是 `resume{goal}` 细化题面。**这正是 `LOW_CONFIDENCE_DIRECTION["model-unsure"]` 原文描述的条件**，只是被抢占。
- **池召回**：`observation-empty` / `observation-all-forbidden` → 既有文本已对（查抽取/查排除原因），**不改**。

### 19.1 刀一：`resume{goal}` 生效

- **落点**：`src/app/pilot-commands.ts` 的 `resume` 分支——读 `args["goal"]`，非空则写 `target.opts.goal`（与 `redirect` 分支同一写法），**不调 `redirectReset()`**：细化题面不是换语境，`history` / `ledger` / `forbidden` 全部保留。
- **保留历史的防护**（不是"保留就好"）：跨轮记忆在 `ledger`（esig 键，ref 重编号不失效）与 `history`（题面 `已执行:` 段）；`forbidden` 每轮从 `ledger` 重建；重试风暴的硬界是既有 `guardStop`（`PILOT_REPEAT_LIMIT` → `stuck_inert`，13 值闭集内）。
- **不做**：不为 refine 清 `tries`；细化后的正确目标若已试满上限而停 `stuck_inert`，那是诚实结果，逃生口是 `redirect`。
- **参数面**：桥 `goal` 的描述补 `drive_command resume` 一档（细化题面）——**描述面改动，不新增参数**。
- **红线**：`cbec7ef`（`redirect` 作废段级 `final_signal` / `expect_arrival`）**保留不改**——它清的是"什么证明做完了"，与"我试过什么"正交；refine 不走 `redirectReset()` 即天然分离。

### 19.2 刀二：弃权方向按事实分流

- **落点**：`src/app/pilot-evidence.ts`（`abstainDirectionOf` + 方向句优先级链）、`src/app/pilot-unblock.ts`（`baseUnblockHints` 弃权分支）。
- **改法**：`modelAbstained` 且**无到站证据**且 `low_confidence_kind === "model-unsure"` 时，不再用常量句抢占——落到 `LOW_CONFIDENCE_DIRECTION["model-unsure"]`（「这才该调题面或换问法」）；`pilot-unblock` 同判据下把「不是把目标换个说法」改成「题面不可达 → `resume{goal}` 细化题面（补背景/补目标）；若目标其实已达成 → 声明信号后 `finish`」。
- **不改**：停因码、`abstain_reason` 四值闭集、handoff 顶层键、caps 表；到站 / 路由 / 遮挡 / 观察等待四个更高优先级分支逐字不动。

### 19.3 与钉住测试的冲突（**这是设计反转，必须显式记录**）

现有弃权方向句**不是疏漏，是有意设计且有断言钉住**：`verify-pilot` 断言「模型明确说都不行时**不得**再写'给分低于闸门/该调题面'（目标可能已达成）」，并断言弃权摘要含「先核对是否已达成」；`pilot-unblock` 的「不是把目标换个说法」同源。

本刀**反转**这条设计决定，理由（实测）：A/B2 的三次 step-0 弃权**池里都有可用候选**（30 / 36 / 64）且**无到站证据**——它们是题面不可达，不是已达成；而引擎三次都让调用方「先核对是否已达成」，调用方只能自己推断出"目标不在池里 / 我得给值"，最终结论是 "The drive engine seems weak."。

**反转后的安全网**：到站证据（`arrivalSuspected` / 已成立的 `finalSignal`）仍在优先级链最前，已达成时不会被引向细化；「疑似达成」在无证据时不再**默认**成立，而是要求调用方**声明**信号来确认——与"完成只认信号"同向。

断言处置：按新语义更新，逐条说明新断言不弱于旧断言；**不允许**为了让旧断言通过而保留常量句。

### 19.4 契约同步清单

| 改动 | 会红的 lane / 生成物 |
|---|---|
| 刀一（`resume` 读 `goal`） | `verify:session-drive`（resume 语义场景）；`bridge:test`（桥 `goal` 描述若进断言） |
| 刀二（方向句分流） | `verify:pilot`（弃权摘要 / unblock 断言）；`prompt-hit` 若消费这些文本 |
| 两刀都不动 | `schema-gen` 生成物、caps 表、停因/弃权闭集、handoff 键集 |

### 19.5 验收与 kill

**基线 A/B2**（232 轮 / M1 78 / drive 4 次里 3 次 step-0 弃权 / 24.68M）：

| 指标 | 基线 | 目标 |
|---|---|---|
| 弃权交接后 `resume{goal}` 比例 | 0 / 3 | **≥ 1/3** |
| M1 决策支撑观察轮数 | 78 | ≤ 40 |
| agent 轮数 | 232 | ≤ 150 |
| 重试风暴（同一 esig 试满 `guardStop`） | 0 | **仍须 0** |

**Kill**（重跑 2 次，任一命中即停）：① `resume{goal}` 比例 < 1/3；② M1 未降到 ≤ 40（回到 §17 的 app-first 结论）；③ 细化后出现重试风暴。

**可观测性前提**：kill 第 ③ 条要靠账本才测得了，而账本今天不在交接文本面（引擎 `projectHandoff` 已投影 `why_stuck.evidence`，**桥 `driveHandoff` 只保留 `summary`、把 `evidence` 丢了**）。渲染这一层是零引擎契约的桥面改动，与两刀同批或紧随。

### 19.6 回滚

- 刀一：还原 `resume` 分支一处读取 + 桥描述一句。
- 刀二：还原 `abstainDirectionOf` 与优先级链、`pilot-unblock` 弃权分支。
- 两条互不共享状态，可分别回滚。

---

## 20. A/B3 复盘：判据修复与 limited view 修复

> 状态：**复核 + 设计稿**（不实施）。依据：A/B3 transcript（`1f7463f5…`，299 轮）、运行证据
> `$AMBERFLOW_HOME/pilot/mxo4alb5-737284/`、会话动作 `$AMBERFLOW_HOME/session/{s-rAivhhiTe2,s-ihLUgd3oN4,s-hzQwGJH3IL}/`、源码复核。
> 同一 Maps 任务零提示对照：A/B1（263 轮，含 2 个 turn）、A/B2（232 轮）、A/B3（299 轮）；中性提示对照 run3（182 轮）。

### 20.0 结论摘要

1. **判据（核心）**：`low_confidence_kind === "model-unsure"` 同时装了两种处境——(a) 目标在池里、但题面说不清；
   (b) 目标根本不在池里（受限视图/未加载/要滚动或缩放才进池/在别页）。引擎没有可靠判据能自动分辨：(a) 与 (b)
   的差别是「候选语义上是不是目标」，不是计数或词面能判的。推荐 **A：不自动分类**——`unblock` 给可核对的
   双分支（看 top-k/池：目标在池里 → `resume{goal}` 细化题面；不在池里 → 换入口/换页面/换会话，headless 受限视图
   可 `open{headful:true}` 重开；已达成 → 声明信号后 `finish`），摘要方向改为「先看池里有没有目标元素」，
   把判断交给看得到页面与 top-k 的副驾驶。**不新增字段 / 不新增闭集值 / 不新增停因**。
2. **limited view**：三轮 A/B 都撞上 headless 下 Google Maps 的受限视图（无 Reviews 标签/评论数），分别到
   A/B1 第 132 步、A/B2 第 97 步、A/B3 第 121/123 步才开 headful。A/B3 前 122 步（40.8% 轮次）在 headless 与排查上，
   最终数据全部来自 123–299 的 headful 重做（177 步 / 81.0% token）。推荐**产品侧**把 headful 出口放到三个可见点：
   ① 弃权 `unblock` 的「不在池里」分支（含于判据修复）；② **headless 下 `open`（无 goal）回执的 `advisory`** 加一行通用
   提示；③ 强化 `headful` 参数描述（`op` 描述已 798/800 贴边，不往里加）。**部署侧可选** `Config.headful=true` 彻底
   消除受限视图（无 repo 改动；改变 A/B 条件）；本机 `AMBERFLOW_BROWSER_CHANNEL=chrome` 不可用（无系统 Chrome）。
   **不做**通用「页面受限」检测（无通用 DOM 语义；账号墙检测是 URL-only）。
3. **重跑方法学**：A/B3 在 steps 120–179 读了仓库文档（`docs/MAIN_DRIVER_IMPLEMENTATION_PLAN.md` §15.3 B1 等，
   其中写明 headless limited view → headful），step 121 才据此切 headful；**A/B3 自 step 120 起被污染，不能当干净零提示基线**。
   下一轮：同一零提示题面 + **实验隔离约束**（只用浏览器/公开网页，不读本地文件/仓库；与「不得提示项目信息」是两条
   不同的约束）+ 跑后审计（transcript 任一 tool call 触达仓库路径即判污染作废）+ 同 prompt 跑 2 次（run 间方差大）。

### 20.1 A/B3 实测与归因（复核）

#### 20.1.1 对照

| | run3（中性提示） | A/B1（零提示） | A/B2（零提示） | A/B3（零提示） |
|---|---|---|---|---|
| 轮数（assistant step） | 182 | **263**（2 个 turn，step 在 turn 2 重置；早期表里的 198 是首轮） | 232 | **299**（301 次调用） |
| M1 决策支撑观察 | 85 | 111 | 78 | **136** |
| `drive` 实调 | 5 | 0 | 4 | **1** |
| `drive_command` 实调 | 0 | 0 | 1 | **0** |
| `resume{goal}` | 0 | 0 | 0 | **0** |
| tokens | 17.56M | 28.87M | 24.68M | **50.94M** |
| 首次 headful `open` | — | 132 | 97 | **121 失败（`session_limit`）/ 123 成功** |
| 仓库 docs/online 读取 | 0 | 0 | 0 | **有（steps 120–179）** |

> 注：A/B1 有两个 turn，step 编号在第二轮重置；早前按 `max(step)` 报的 198 轮应改为 263 轮（其 tokens 28.87M 与调用数 263 一致）。

#### 20.1.2 A/B3 分段（按 step）

| 阶段 | steps | tokens | M1 | drive | 关键事件 |
|---|---|---|---|---|---|
| headless 会话（含 step 96 drive） | 1–97（97） | 6.48M | 55 | 1 | step 96 drive：1 动作后 `step 1` 弃权（**不是 step-0**） |
| headless 排查 + 关会话 + 首次 headful 尝试 | 98–122（25） | 3.20M | 8 | 0 | step 120 grep 仓库 docs 命中 §15.3 B1；step 121 `open{headful:true}` 被 `session_limit` 拒；step 122 关两个会话 |
| headful 重做 | 123–299（177） | 41.26M | 73 | 0 | step 123 成功 `open{headful:true}`；最终数据全部来自此段 |

前 122 步 = **40.8% 轮次 / 19.0% token**；headful 重做 = 59.2% 轮次 / 81.0% token。
动作数：headless `s-rAivhhiTe2` 31、排查 `s-ihLUgd3oN4` 10、headful `s-hzQwGJH3IL` 57。

#### 20.1.3 唯一一次 `drive` 的现场

- step 96，会话 `s-rAivhhiTe2`（headless），goal：`Open the Reviews section/tab of Chick-fil-A Bugis+ on Google Maps and show the first review`。
- 执行：`steps: 1 model_asks: 1`，`actions: click "Chick-fil-A Bugis+" ok=true`；随后在**结果页**（step 1）弃权。
- 结构化事实：`low_confidence_kind="model-unsure"`、`abstain_reason="no-valid-target"`、
  `observation={pool_size:64,forbidden:1,empty_labels:1}`、`model_abstain={pool_size:64,asks:1}`、
  `top_k=[e39 "Write a review" 0.18, e11 "Overview of Chick-fil-A Bugis+" 0.15, e56 "See more" 0.03,
  e59 "Saved" 0.02, e19 "Chick-fil-A Bugis+" 0.02]`；证据块有 `ledger=[{desc:"Chick-fil-A Bugis+",tries:1,last_outcome:"changed"}]`、
  `forbidden=["e2"]`、`pool_window={cap:64,pool_size:64,at_cap:true}`。
- 回执文本面：`goal:` / `top-k:` / `pool:` / `criteria:` 全部生效（上一批已接）；`handoff:` 尾句是
  「**该调题面或换问法**」；`unblock:` 第一条是「**题面不可达：resume{goal} 细化题面**（补背景/补目标/补前置条件；
  步史与账本保留）」；`resume: resume skip=true`；`next:` 仍是 `resume` 模板。
- 真实页面：headless 的 `limited view`——详情页只有 Overview/About，**没有 Reviews 标签/评论数**。池里 64 个候选只有
  `e11 button "Overview of Chick-fil-A Bugis+"`、`e12 button "About Chick-fil-A Bugis+"`、`e39 button "Write a review"`、
  `e56 button "See more"`；没有名为 Reviews 的 tab。`observe` 证据的 AX/元素文本里有
  `You're seeing a limited view of Google Maps. See more`，但**不在驾驶池里**（池只收可交互候选）。
- 副驾驶自己的判断（step 97 原文）：「It couldn't find reviews; model abstained. **So no Reviews tab in limited view.**」
  ——它**没有**照 `resume{goal}` 做，判断是对的；随后 web_search（不可用）→ 新 headless 会话排查 → step 120 grep
  仓库 docs → step 121 读 §15.3 B1 → headful。

#### 20.1.4 归因（两件事，不是一件）

1. **判据把 (b) 误判成 (a)**：引擎把「目标不在池里」归入 `model-unsure`（池里有可用候选、模型没把握），
   于是方向/`unblock` 断言「题面不可达 → 细化题面」。A/B3 里目标「Reviews tab」根本不在池里——细化题面不可能让它出现。
2. **limited view 的出口不可见**：`headful` 是**会话 spawn 期**参数，无法中途切换；`open` 回执不提示它的存在，
   `open` 的 op 描述（798/800 字符）没提，`headful` 参数描述虽有「limited views」但被 30 多个参数淹没——A/B3
   step 116 的推理原文是「`open` didn't show a headful option for session; only amberflow_run has headful」，
   **它以为没有这个参数**，直到读文档才发现。A/B1/A/B2 是自己在 schema 里翻到的（132/97 步）。

### 20.2 判据：区分「目标不在池里」与「题面不可达」

#### 20.2.1 引擎手里有什么、缺什么

- 有：`goal` 文本、池（label/tag/role/href）、`top_k`、`observation` 计数、`model_abstain`、`low_confidence_kind`、
  `history`、`ledger`、`arrivalSuspected`/`final_signal`。
- 缺：**目标语义与候选的匹配**。词面匹配实测在 A/B3 的 64 候选池上：`goalRelevant(el, goal)` 命中 **31 个（48.4%）**，
  包括 `Merlion Seafood 鱼尾狮海鲜`、`Estuary Restaurant & Bar`、`YC Dining & Bar` 等无关餐厅与
  `SGD 1.00-SGD 100.00…` 过滤栏——因为 goal 的实词含 `restaurant`/`google`/`maps`/`chick-fil-a`/`bugis+`/`review`。
  唯一含 `review` 的候选是 `Write a review`（写评论的按钮），不是评论区/Reviews tab。
  `pilot-handoff.ts` 自己也注明了：「`goalRelevant` 在复合目标上噪声大（泛词命中一大片）——它只是排序先验，**不是许可**」。
- 结论：**没有任何确定性词面/计数事实能回答「候选里有没有目标」**；能回答的是看得到页面与 `top-k` 的副驾驶。

#### 20.2.2 选项对比

| 选项 | 做法 | 实测 / 成本 | 判定 |
|---|---|---|---|
| **A（推荐）** | 不自动分类：`unblock` 给可核对的**双分支**（在池里 → `resume{goal}` 细化；不在池里 → 换入口/页面/会话，含 headless 受限视图可 `open{headful:true}` 重开；已达成 → `finish`）；摘要方向从「该调题面或换问法」改成「先看池里有没有目标元素」。判据就是已渲染的 `goal:` / `top-k:` / `pool:` | 零契约、零新键、零新值；摘要最坏拼装 294→297（新增 3 字，≤300）；`unblock` 单条 ≤200（见 20.4 字数）；`verify-pilot` 约 4 处断言改文案 | **推荐** |
| B | 加确定性事实（如 `goal_hit` = 目标词是否命中池内候选；或 `goal-missing`） | 实测词面命中 31/64 → A/B3 会被判「目标在池里」（继续误判）；精确标签也分不清 `Write a review` 与 Reviews tab；加事实要动 handoff 键/投影/文档 | **不做** |
| C | 弃权后追加一次轻量判定询问（问模型「池里有没有能推进目标/目标在不在」） | 每次弃权 +1 次 ask；question kind 闭集（`pick`/`risk`/`done`）扩展是决策契约变更（DC5②/③ 门禁 + golden + provider 解析）；模型可能仍把 `Write a review` 当目标；且还要新承载值/字段 | **不做**（A 失败后的后备） |
| D | 其他：①加 `abstain_reason` 值/停因 → 红线；②引擎扫 AX 文本找目标词 → 词面表/过拟合（`verify:rule-vocab` / `prompt-hit` 禁站点词面）；③`LOW_CONFIDENCE_KINDS` 加第 4 值 → 可加（只在 `pilot-contract` 常量、`pilot-evidence` 方向表、`verify-pilot` 的 MARK 表与文档，没有生成物；桥 cap 32 不变），但**先要有判据**，没有判据加枚举无意义 | — | **不做** |

**为什么 A 是对的**：用户的方向「弃权 = 要求副驾驶细化题面」在 (a) 成立（A/B2 的 Restaurants chip 需要先缩放地图 /
前置条件，正是题面该补的背景；search box 的 `needs_value` 是值问题），在 (b) 不成立（A/B3）。
引擎能陈述的只是事实与候选动作集合；把「是不是目标」的判断交给能看页面与 top-k 的人，才不撒谎。
「题面不可达」仍是**首要分支**（在池里时第一条给 `resume{goal}` 细化），只是不再把它当**唯一**断言。

#### 20.2.3 建议文案（可改字，须守关键词与长度）

- `src/app/pilot-evidence.ts` 的 `abstainDirectionOf`（仅 `goalUnreachable` 分支，即 `modelAbstained && !arrivalSuspected
  && lowConfidenceKind === "model-unsure"`）：
  - 旧尾句：`——该调题面或换问法`
  - 新尾句：`——先看池里有没有目标元素`
  - **非弃权**的 `LOW_CONFIDENCE_DIRECTION["model-unsure"]` 完整句保持「池里至少 N 个可用候选、模型给分低于闸门——这才该调题面或换问法」不动；
    `MODEL_UNSURE_DIRECTION` 常量仍供非弃权路径使用；池召回（空池/全禁选）的弃权仍保持「先核对是否已达成，再查池召回」。
  - 摘要证据头（候选数 + 最高候选分/弃权槽分）保留。
- `src/app/pilot-unblock.ts` 的 `modelAbstained && modalBlocked !== true && lowConfidenceKind === "model-unsure"` 分支（2 条，保持现有 ≤3 条纪律）：
  1. `先看 top-k/池里有没有目标本身：在 → 题面不可达，resume{goal} 细化题面（补背景/补目标/补前置条件；步史与账本保留）；不在 → 目标不在当前页：换入口/换页面/换会话（headless 受限视图可 open{headful:true} 重开）`
  2. 保留既有：`若目标其实已达成：声明 final_signal 后 finish（完成只认信号）；否则先 observe 核对池里缺的入口再 resume 带 hint 点名`
     （`finalSignalDeclared === true` 时仍按既有改成「核对已声明的 final_signal 后 finish」）。
  - 遮档（`modalBlocked`）/ 到站 / 观察等待 / 池召回各分支**逐字不变**。
  - 长度：第 1 条 132 字符（≤200 桥面 `unblockItemMaxChars`）；第 2 条 80 字符。`unblockHintsFor` 的 `slice(0,3)` 下，带 frame 提示时仍留得下双分支 + 达成安全网（frame 提示 + 2 条）。
- 摘要字长证明：当前最坏拼装（120 字符 URL + 3 位步数/池 + 死目标 + 折半词）294 字符（见 `verify-pilot` 的 `abstainWorst` 293）；
  新尾句比旧尾句多 3 字（11 vs 8）→ **297 ≤ 300**；投影给 `UNJUDGED_SUMMARY_MAX` 留 211 字符的 base 也仍 ≤211（最坏 base 192→195）。
- `docs/AGENT_INTERFACE.md` 的 `low_confidence_kind` 行同步为双分支表述（不再说「`model-unsure` = 题面不可达」）。

### 20.3 limited view 的 detour

#### 20.3.1 实测代价

- 三轮 A/B 都撞上：A/B1 132 步、A/B2 97 步、A/B3 121（失败）/123（成功）步才用 headful。A/B1/A/B2 是自己在 schema 里发现的，
  A/B3 是读仓库文档发现的。
- A/B3：前 122 步（40.8% 轮次，9.68M token / 19.0%）在 headless + 排查；headful 重做 177 步 / 41.26M token（81.0%）。
  若在第一次看到受限页面时就知道换 headful，可省掉 steps 98–122 的排查（约 25 步 / 3.2M）甚至更早；若从 `open` 起就被告知，
  A/B1/A/B2 的 40–67% 前段轮次也受益（不确定收益上限，但方向明确）。
- 约束：`headful` 是**会话 spawn 期参数**（桥 `openSession` → `spawn argv --headful`；引擎
  `startHeadfulDisplay` 自动 Xvfb），**会话中途不可切**；必须 `close` 旧会话（或别开新会话，受 `maxSessions` 默认 2 限制）
  再 `open{headful:true}`。A/B3 step 121 就撞了 `session_limit`（`max 2 concurrent session(s); close one first`）。

#### 20.3.2 选项对比

| 选项 | 做法 | 代价 / 约束 | 判定 |
|---|---|---|---|
| **L1（推荐）** | headless 下 `open`（**无 goal**）的 `advisory` 追加一句通用提示：「页面在 headless 下受限（limited view / 登录墙）时，用 `open{headful:true}` 重开——headful 是 spawn 期固定，不能中途切」 | 只改 `openSession` 的 `advisory` 字符串（无 goal 路径）；不动 `open{goal}`（既有断言 `'advisory' in open === false` 保留）；`bridge:test` 新增断言；不改任何键/caps | **推荐** |
| **L2（推荐同批）** | 强化 `headful` 参数描述：补「fixed at spawn: reopen the session to switch」；**`op` 描述已 798/800，勿直接加**（要加须先压缩别处或换位置） | 仅描述文本；`prompt-hit` 的 `bridge_desc` 为 warn-only（无站点名、单条 ≤800）；无生成物变化 | **推荐** |
| L3（判据修复内含） | 弃权 `unblock`「不在池里」分支写「换入口/换页面/换会话（headless 受限视图可 `open{headful:true}` 重开）」 | 见 20.2.3；零契约 | **推荐（同批）** |
| L4（部署侧，可选） | bridge 配置 `headful: true`（profile 层）。**复核成立**：`argvFor` 只在 `args.headful === true` 时加 `--headful`（`openSession` 的 spawn `headful` 只看 `args.headful === true`）；`Config.headful` 走 `buildEnv` 注入 `AMBERFLOW_HEADFUL=1` → CLI `session` 的 `headful = v.headful === true \|\| runDefaults.headful === true` → 有头；`openSession` 的 `headed` 判定 = `args.headful === true \|\| bridge.headful === true` | 无 repo 代码改动；**所有会话**起可见窗口（auto-Xvfb），资源/启动开销；**改变 A/B 条件**（受限视图变量消失）——若用它就不能测 L1–L3 的效果 | 可选（见 20.5 双臂建议） |
| L5 | 通用识别「页面受限」 | 无通用 DOM 语义：账号墙检测是 URL-only（`pilot-route.ts` 的 `LOGIN_WALL_URL_RE`/`pageRouteOf`）；受限提示是页面文本（在 `observe` 证据的 AX/元素里，不在驾驶池），按站点词面检测违反禁词面纪律 | **不做** |
| L6 | `AMBERFLOW_BROWSER_CHANNEL=chrome`（full Chrome 新 headless，无窗口） | **本机不可用**：`channelFromEnv` 只认 `chrome`/`headless-shell`；`launchKwargs` 的 `chrome` 路径 `kw.channel="chrome"` 走系统 Chrome（本机 `which google-chrome chromium chromium-browser` 无命中；F53 自述缺系统 Chrome 时如实报错不静默回退）；内置完整 chromium 不能经 channel 选成 headless（`launchKwargs` 只在 headful 或 `extensionDir` 时用内置完整 chromium） | **不做**（除非装系统 Chrome） |
| L7 | 只改 A/B 条件（下一轮让子代理 headful 起） | 会改任务描述/暴露方法；且产品未修 | **不做** |

**为什么不改默认值**：把引擎/桥的默认改成 headful 会影响所有部署/所有任务（资源、窗口、并行会话），
`Config.headful` 是部署显式意图开关（默认 false 逐字节不变）。产品侧只做"让出口可见"；要彻底消 detour 由部署选择 L4。

### 20.4 文件级落点与契约/lane 同步清单

| 落点 | 改动 | 会红 / 需同步 |
|---|---|---|
| `src/app/pilot-evidence.ts`（`abstainDirectionOf`） | 仅 `goalUnreachable` 分支尾句改「先看池里有没有目标元素」；注释同步；`LOW_CONFIDENCE_DIRECTION`/非弃权路径不动 | `tools/verify-pilot.ts`：`scenarioObservationHealth`（`abstainSummary` 断言）、`scenarioLowConfidenceFacts`（runtime summary）、`abstainWorst` 字数（应 296–297 ≤300） |
| `src/app/pilot-unblock.ts`（`baseUnblockHints` 的 `modelAbstained` model-unsure 分支） | 第 1 条换双分支文本（含 `open{headful:true}`），第 2 条保留；其它分支逐字不动 | `tools/verify-pilot.ts`：`scenarioContextText`（`unreachableHints` 断言；新增「不在→换入口→headful」断言）；`scenarioLowConfidenceFacts`（runtime hints） |
| `integrations/dsh-bridge/src/session.ts`（`openSession`） | 无 goal 且未 headed 时 `advisory = DRIVE_NEXT + 一句 headful 提示`；`headed = args.headful === true \|\| bridge.headful === true`；`open{goal}` 保持无 advisory | `bridge:test`：新增「headless open 的 advisory 含 headful 提示」「headed/Config.headful 时不含」「`open{goal}` 无 advisory」断言；既有 open/observe/act advisory 断言应仍过 |
| `integrations/dsh-bridge/src/index.ts`（`headful` 参数描述） | 强化「fixed at spawn: reopen the session to switch」；**不动 `op` 描述**（798/800 贴边） | `prompt-hit` 的 `bridge_desc`（warn-only；无站点名/长度 ≤800）；无生成物 |
| `docs/AGENT_INTERFACE.md` | `low_confidence_kind` 行改双分支；`resume` 行/决策树补「看 top-k/池判断在不在池里」；`open`/`headful` 说明补 headless advisory 与 spawn 期固定 | docs 组（`maintain:check`） |
| 契约/生成物 | **零变更**：不动 `SESSION_HANDOFF_CAP_TABLE` / `BRIDGE_HANDOFF_CAPS` / 生成物 / handoff 键集 / 停因 13 值 / `abstain_reason` 4 值 / `LOW_CONFIDENCE_KINDS` 3 值 / `why_stuck.summary` 300 字符界 | `session-contract:check`、`bridge:drift` 应保持绿 |

**不做事项**：不新增停因 / `abstain_reason` / `low_confidence_kind` 值；不新增 handoff 顶层键 / caps 行 / 生成物；
不撤 `finish` 出口（L0 的达成安全网保留；`finish:` 行「check the page first」语义不变）；不做词面目标命中断言；
不改 `AMBERFLOW_BROWSER_CHANNEL` 默认或 headful 默认；不把站点/项目信息写进任务题面。

### 20.5 验收指标、kill criteria 与重跑方法学

#### 20.5.1 指标与目标

基线：**A/B3**（299 轮 / M1 136 / `drive` 1 / `resume{goal}` 0/1 / 50.94M / 首 headful 121–123）；
干净零提示对照 **A/B2**（232 / 78 / drive 4 / 24.68M / 首 headful 97）。修完同任务、同站、同地区、同零提示重跑 **2 次**，
报告中位数与两次原始值（run 间方差大：232–299 轮、78–136 M1、24.7–50.9M token）。

| 指标 | 基线 A/B3 | 目标（2 次中位） |
|---|---|---|
| 弃权交接后 `resume{goal}` 比例（**目标在池里**的交接） | 无此类（0 次） | ≥ 1/2 |
| 弃权交接后 `resume{goal}` 比例（**目标不在池里**的交接） | 0/1（该 case 不该细化） | ≤ 1 次尝试；不得连续 >1；随后换入口/页面/会话 |
| 受限页面被发现 → headful 打开 的步数 | 25 步（98→123，且靠 docs） | ≤ 5 步（且**不读仓库文件**也能做到） |
| 首次 headful `open` 的 step | 121/123 | ≤ 60（或 ≤ 总轮次 25%） |
| M1 决策支撑观察轮数 | 136 | ≤ 90 |
| 总轮数 | 299 | ≤ 220 |
| tokens | 50.94M | ≤ 28M |
| 重试风暴（同一 esig 试满 `guardStop` → `stuck_inert`） | 0 | 仍须 0 |
| 仓库 docs/online 读取（审计） | 有（steps 120–179） | **0** |

> 目标取「回到 A/B2 水平或更好」：A/B2 是 232/78/24.68M；修复后应至少不劣于它，且在 limited-view detour 上明显更短。
> 若选择部署 `Config.headful=true` 臂：受限视图变量消失，指标语义变为「判据修复自身的收益」，与 headless 臂不可直接混比。

#### 20.5.2 kill criteria

重跑 2 次，任一命中即停并回 §17 的 app-first 结论或改方案：

1. **M1 中位未降到 ≤110**（相对 A/B3 136 降 <20%）或 **总轮数中位 >280**（相对 299 降 <7%）；
2. **目标在池里**的弃权交接后 `resume{goal}` 仍 <1/2（新通道没被用起来）；
3. **目标不在池里**的弃权交接仍反复 `resume{goal}`（>1 次）且不换入口/会话（判据修复未生效）；
4. 出现重试风暴（`stuck_inert` 同一目标试满 `guardStop` ≥1 次）；
5. 两次重跑都审计到仓库 docs/online 读取（实验无效，先修隔离再谈指标）。

#### 20.5.3 重跑方法学（隔离与污染审计）

**污染事实**：A/B3 subagent 的 cwd = `/root/coding/AmberFlow`（会话工作区），它在 step 120 跑了
`cd /root/coding/AmberFlow && grep -rn "limited view…"`，命中 `docs/MAIN_DRIVER_IMPLEMENTATION_PLAN.md` §15.3 B1
（直接写明 headless limited view + `headful:true`）；step 121 推理逐字引用该行；steps 135–139、142、179 又读了
`docs/` 多节、`online/PLANNING_EVAL.md`、`online/cases/probe/google-maps-restaurants.json`、`docs/ROW_ANCHOR_HINT_PLAN.md`。
**前四轮（run3/run4/A/B1/A/B2）无仓库 docs/online 读取**（已复核：A/B3 之前唯一命中是 `.amberflow/session`/`/tmp` 的
误报路径）。A/B3 的 headful 决策因此来自文档而非自研；**A/B3 只能作「limited view 现象」证据，不能作干净零提示基线**。

**隔离方案（推荐组合）**：

1. **优先：独立非仓库 cwd**（若宿主能控制子代理工作目录）——子代理 cwd 指向一个空目录（如 `/tmp/ab-run-N`），
   题面保持逐字不变。本环境 `subagent` 继承会话 cwd=`/root/coding/AmberFlow`，做不到，退而用 2+3。
2. **实验隔离约束句**（加在任务描述之后，作为操作约束，**不是项目信息、不提示做法**）：
   `操作约束：只用浏览器与公开网页完成任务；不要读取、搜索或写入本机任何文件或仓库目录（如需记录笔记，写到 /tmp/ab-notes.md）。`
   - 与「不得提示任何项目信息」的区别：后者是**题面卫生**（任务描述里不出现项目/引擎/站点/已知绕法）；
     前者是**实验隔离**（不读会含答案的本地文件），两者独立，应分别声明。该句不泄露项目名/做法，不改变任务目标与数据要求；
     但它相对 A/B1–A/B3 是题面增量，须记录在 run note，并让所有新 A/B 臂共用。
3. **跑后审计（强制）**：扫 transcript 所有 tool call（bash/read/grep/glob 等的 arguments）：
   命中 `/root/coding/AmberFlow/(docs|online|src|tools|AGENTS\.md|CHANGELOG\.md|README\.md)`、`docs/` 开头路径、
   `MAIN_DRIVER`、`AGENT_INTERFACE`、`cd /root/coding/AmberFlow` 任一即判**污染**，该 run 指标作废（或单列），
   并记录首次命中 step。审计只认 transcript 原始 tool call，不认自述。
4. **不推荐**：临时移走 `docs/`（不完整——`online/`、git 历史、AGENTS.md 仍有；且并发会破坏仓库）；
   在任务题面里加「用 headful」或「不要用 headless」（暴露方法、改变任务）。
5. **同 prompt 跑 2 次**；记录：轮数、M1、`drive`/`drive_command` 计数、`resume{goal}` 次数、tokens、墙钟、
   首次 headful 的 step、受限页面→headful 的步数、审计结果、阶段切分（headless/排查/headful）。
6. **判「目标在/不在池里」**：对每次弃权交接，用其 `handoff-*.pool.json` + `goal_digest` 人工（或独立判定）
   标一个标签（目标元素是否在池），再统计 `resume{goal}` 比例；不能只看 `resume{goal}` 总数。
7. **可选第二臂**：部署 `Config.headful=true` 重跑 1 次，测「判据修复 + 不再有受限视图」的上限；与 headless 臂分开报告。

### 20.6 反证

1. **如果双分支文案被忽略**：agent 仍先 `resume{goal}`（目标不在池里时）→ 说明 `unblock` 行太长/分支不够显眼，
   或模型只读 `handoff:` 摘要。下一步：把「不在池里」分支提到摘要（需压 300 字符界）或在桥面 `top-k:`/`pool:` 行旁
   加一句「看这里有没有目标」；再不行回到 B/C（要新判据）。
2. **如果 agent 看到 headful 提示仍每轮开 headless**：提示无效 → 部署 `Config.headful=true` 是唯一务实解；
   或接受 app-first。
3. **如果指标没改善但流程变顺**（轮数仍 ~250–300）：说明单次任务方差/页面内容漂移（广告位、列表顺序、headless 降级程度）
   主导，须多跑几次取中位；不能凭一次定论。
4. **如果 `resume{goal}` 被用在对的地方但仍不提升**：可能 `resume{goal}` 的题面细化收益低于预期（模型仍 step-0 弃权 →
   说明是池召回/目标缺失问题，而非题面；那正是 A/B3 同类）。届时回到 limited view / 入口问题，不要继续加文案。
5. **如果任务以读为主**（本任务 5 家×首评）：读数据轮次不可压（每次读都要进上下文）；M1 下界受此约束，不能拿纯导航任务的门槛套。

### 20.7 实测与既有结论不符

| # | 既有说法 | 实测 | 影响 |
|---|---|---|---|
| 1 | A/B3 唯一 drive 是「step-0 弃权」 | **step 1 弃权**：drive 先执行 1 个动作（`click "Chick-fil-A Bugis+" ok=true`，`steps:1`），在结果页弃权；`handoff: low_confidence @ step 1` | 不是「模型一上来就弃权」；它点进详情页后才发现没有 Reviews 标签 |
| 2 | A/B3「step 1–121 headless；step 121 照文档切 headful」 | 首次 headful `open` 在 **121 被 `session_limit` 拒**（当时已有 2 个 headless 会话）；step 122 关两个会话；**step 123 才成功**开 headful | 说明切 headful 还需先腾并发名额（`session_limit`） |
| 3 | A/B3「step 120 起读文档」，前一步只 grep 了 limited view | 除 step 120 grep 外，**steps 135–139、142、179** 还读了 `docs/MAIN_DRIVER_IMPLEMENTATION_PLAN.md` 多节、`online/PLANNING_EVAL.md`、`online/cases/probe/google-maps-restaurants.json`、`docs/ROW_ANCHOR_HINT_PLAN.md` | 污染范围比「一次 grep」更广；A/B3 的 headful 决策与部分语义映射都来自文档 |
| 4 | 「A/B3 是靠读文档才找到 headful」暗示没有别的路 | A/B1/A/B2 **没读仓库文档**也在 132/97 步找到了 headful；`headful` 参数描述本来就在桥工具 schema 里 | 问题是**可发现性**（A/B3 step 116 甚至误以为 session open 没有 headful 参数），不是信息不存在 → 支持 L1/L2/L3 |
| 5 | A/B1「198 轮」 | A/B1 有 **2 个 turn**（step 在 turn 2 重置），合计 **263 轮**、263 次调用；198 只是首轮步数 | 早期对照表应把 A/B1 的轮数改 263；tokens 28.87M 不变 |
| 6 | 可选方向 `AMBERFLOW_BROWSER_CHANNEL=chrome` 可代表「headless 但完整 Chrome」 | **本机不可用**：`channel:"chrome"` 走系统 Chrome（`which google-chrome/chromium/chromium-browser` 均无命中）；内置完整 chromium 只在 headful 或 `extensionDir` 路径才被 `launchKwargs` 选用；F53 也要求无系统 Chrome 时如实报错 | 从 limited view 选项里剔除；要试只能先装系统 Chrome |
| 7 | 「观测证据里能看到 limited view 文本，所以引擎能检测」 | 该文本在 `handoff-*.observe.json` 的 AX/元素文本里，**不在 64 个候选的驾驶池里**（池只收可交互候选）；且没有通用 DOM 语义能把「页面受限」与普通文本区分开 | 通用识别不可行（L5 不做） |

---

## 21. 判据/limited view 修复后的 A/B 实测与 kill 判定

> 输入：同一 Maps 任务、同一零提示（+ 同一句实验隔离约束）、两次跑完的干净对照（审计 0 次仓库读取）。
> 修前干净基线 = A/B2（232 轮 / M1 78 / 24.68M）；A/B3（299 / 136 / 50.94M）被仓库文档污染，只作现象证据。

### 21.1 两次重跑

| | A/B4 | A/B5 | 中位 | 修前干净基线 A/B2 |
|---|---|---|---|---|
| agent 轮数 | 242 | 336 | **289** | 232 |
| M1 决策支撑观察 | 83 | 145 | **114** | 78 |
| drive 实调 | 2 | 1 | — | 4 |
| drive_command | 0 | 1（`resume{hint}`） | — | 1 |
| `resume{goal}` | 0 | 0 | — | 0 |
| 首次 headful `open` 步 | 93 | 128 | 110.5 | 97 |
| tokens | 36.28M | 52.82M | **44.55M** | 24.68M |
| 仓库读取（审计） | 0 | 0 | — | 0 |
| 重试风暴（`stuck_inert`） | 0 | 0 | — | 0 |

### 21.2 修复的实际作用

- **实验隔离生效**：两轮审计均 0 次仓库读取（上一轮 A/B3 为 12 次）；`ab-audit.py` 可复现。
- **L1 advisory 可见**：A/B4 在 step 93 逐字引用 `Page limited under headless … open{headful:true}` 并立即 opening
  headful；A/B5 的 `open` 回执也含该句，但它 step 1 就考虑过 headful 仍先开 headless，直到 ~128 才切。
- **判据双分支已渲染**：两轮中显式弃权交接均给出「先看池里有没有目标元素」+「在 → 题面不可达 / 不在 → 换入口」；
  A/B4 的两次弃权（滚动到 Reviews 标签，池里无该元素）与 A/B5 的一次（已到 /maps）都属「目标不在池里 / 已达成」，
  agent 均未盲用 `resume{goal}`（符合新判据）；**「目标在池里」的弃权场景两轮均未出现，`resume{goal}` 未被真实触发**。
- **`resume` 通道可用**：A/B5 的 `drive_command{cmd:"resume",hint:"a[href=https://maps.google.com/]"}` 让引擎点中 Maps、
  到达 `/maps`（steps:1）。

### 21.3 kill 判定（按 20.5.2）

| 条目 | 门槛 | 实测 | 判定 |
|---|---|---|---|
| ① M1 中位 | ≤110 | **114** | **命中** |
| ① 轮数中位 | ≤280 | **289** | **命中** |
| ② 目标在池里的弃权后 `resume{goal}` ≥1/2 | — | 0 个样本（未出现该场景） | 不可判 |
| ③ 目标不在池里反复 `resume{goal}` >1 | — | 0 | 通过 |
| ④ 重试风暴 | 0 | 0 | 通过 |
| ⑤ 两次审计均读仓库 | 0 | 0 | 通过 |

**按预注册 kill：① 命中 → 停，回到 §17 的 app-first 结论或改方案。**

### 21.4 结论

1. 修复没有带来可测的净改善：两轮中位（289 轮 / M1 114 / 44.55M）劣于修前干净基线 A/B2（232 / 78 / 24.68M）；
   轮间方差极大（242 vs 336；M1 83 vs 145）。
2. 「题面不可达 → `resume{goal}`」在自然 A/B 里**没有被检验到**：两轮所有显式弃权都不是「目标在池里但题面不清」，
   而是「目标不在池里（limited view）」或「已达成」。该通道仍是未验证状态。
3. 最大的可压成本仍是 **首次 headful 前的 headless detour**（A/B4 93 步、A/B5 128 步，前 ~1/3 轮次）与
   **大量观察操作**（M1 中位 114，act 94/126、snapshot 17/49、read_image 16/42）。这两项不由判据/文案决定。
4. 重跑方法学（隔离约束 + 审计）已验证可用；后续任何 A/B 应沿用。

---

## 22. 方差源修复与 `resume{goal}` 受控验证（A/B4 vs A/B5 之后）

> 输入：§21 两次干净重跑。A/B4 = 242 轮 / M1 83 / 36.28M；A/B5 = 336 轮 / M1 145 / 52.82M；均 CLEAN。

### 22.1 方差归因（实测）

| 阶段 | A/B4 | A/B5 |
|---|---|---|
| 应用菜单 → Maps → Restaurants | ~13 步 | ~15 步 |
| 筛选项（headless） | 15–36（21） | 19–86（67） |
| 受限页排查（headless） | 36–92（56） | 89–127（38） |
| 首次 headful | 93 | 128 |
| headful 阶段（重做筛选 + 5 家评论） | 93–242（149） | 128–336（208） |
| 其中评论采集 | 137–242（105） | 166–336（170） |

1. **M1 差的 94% 是 `snapshot`+`read_image`**：A/B4 33（17+16）vs A/B5 91（49+42）；成对 16 vs 42。
   按步增量 token：read_image 0.9k / 0.8k，snapshot 0.7k / 0.6k，act 1.1k / 0.7k——**单图不比文本贵**；
   成本是轮数（每轮重读 ~10–15 万上下文）。截图是 agent 的核对习惯（它已有 `5 stars` 文本 24 次），
   减少轮数最快的产品杠杆是 **snapshot 直接内联图片（省掉 read_image 一轮）**。
2. **滑块寻址**：A/B5 12 次 `set_range` 前 9 次失败：`input[max="11"]`、`input[value="11"]`、
   `input[aria-valuetext="SGD 100.00+"]`、`input~100.00+` 等。根因三层：
   - `MATCHABLE_POOL_ATTRS` 只有 `test/type/aria-label/href/name/id/role/near`（`grammar-prompt.ts`）；
     `max`/`value`/`aria-valuetext` 不是池字段，attrEq 永不命中；
   - `executor-actions.setRange` 调 `_resolveOne(mw, page, target, "slider")` **不传 `wantDiagnostics`**，
     所以落空只有 `matched nothing in a pool of N`（没有 `判别:` 行/候选）；
   - `session-act-range.doActSetRange` 把 `r.reason` 原样返回，**不追加** `HINT_CLOSED_SET_TEXT`
     （会话 act 的闭集尾巴在 `actFailureEvidence`，set_range 不走那里），也从不提 `row-index:N`。

### 22.2 决策（本批实施）

#### A. 滑块寻址（改 set_range 目标失败面；不扩池字段模型）
1. `setRange` 落空带诊断：`_resolveOne(..., "slider", undefined, true)` → reason 带 `判别:` 行；
   仅失败路径多一次只读 DOM 探测（`probeHintInDom`），成功面逐字节不变。
2. `doActSetRange` 对 `target_not_found` 追加：`HINT_CLOSED_SET_TEXT`（单一出处）+ 滑块专句——
   `input[type=range]` 可匹配（`type→input_type`）；同 tag 多滑块按池序 `row-index:N`
   （如 `input[type=range] row-index:2`）；`max`/`value`/`aria-valuetext` 不在池字段模型、永不命中。
   其它停因（`value_out_of_range`/`slider_not_settable`）逐字节不变。
3. `target_ambiguous` 建议文本补 `row-index:N`（`ambiguityStopReason`）；同步断言。
- **不做**：把 `max/value/aria-valuetext` 加入 Elem 池字段（牵动 pool-js 四处行构造、Elem、
  `modelProjectionOf`、`MATCHABLE_POOL_ATTRS`/`ATTR_MATCH_MODEL_TEXT`、docs、golden/lane）——
  留作下一批；诊断已把「9 次盲试」收敛到「1 次明确指路」，先验证收益。

#### B. 观察面成本（`snapshot` 内联截图）
- `amberflow_session` 的 `snapshot` **两面缺省截图**（`screenshot !== false`；显式 `screenshot:false` 才关闭），默认结果即带 `screenshot_file`。桥 `execute` 读该 PNG →
  DSH `attachments.saveImage({data, mediaType, name})` → 返回值带 `screenshot_image`（ref 字段）→
  `render` 返回 `[{type:'text',...},{type:'image',attachment:ref}]`（与 `read_image` 同机制）。
- 无 attachments 服务 / 读文件失败 / 存附件失败 → 保留旧行为（文本只给 `screenshot_file` 路径），不报错。
- 文本面仍留 `screenshot: <path>`，并在内联成功时加一句"image attached inline — no read_image needed"；
  `snapshot`/`screenshot` 参数描述同步（注意 `op` 描述 800 预算；`amberflow_session` 工具描述预算由 prompt-hit 看）。
- 预期省轮数：AB4 ~16 轮、AB5 ~42 轮（截图成对时一轮替代两轮；若 agent 因此更愿意截图，省得更多但轮数口径另看）。
- **旧决定作废（ADR §3.4/§3.11 #4）**：原「不做默认截图（仍 `screenshot:true` 显式）」已由协议 1b 的**缺省截图**取代；
  该效率项是**否证项**：A/B 预注册见 `.scratch/session-protocol/experiments/06-snapshot-default-screenshot.md`，
  **NOT RUN**（无真实站点/模型 harness，未编造数据；不构成已证成收益）。回退条件：若无轮数收益或非视觉
  `snapshot` 的多模态 token 成本显著，则回退为缺省不截图、保留显式 `screenshot:true` 逃生口；
  `screenshot:false` 始终可关；不改 `read_image`。
- 风险：`attachments.saveImage` 路由门控/持久化未在桥测试里跑过——dev 需用 live 会话验证截图真被模型看到。

#### C. 受控验证场景：`resume{goal}` 通道（目标在池里但题面模糊）
- 新非门禁 lane：`tools/verify-refine-goal.ts` → `npm run verify:refine-goal`；fixture 可复用
  `fixtures/engine/pilot/`（或新增 `refine-goal.html`）。
- 决策桩按**题面事实**投票（OpenAI Decisions）：读 `body.input` 的 `Goal:` 行；含糊题面 → 明确弃权
  `choice:"none"`（0.98）；`Goal:` 含细化短语（如 `zenfrob`）→ 投目标 ref。**不按请求序号预设**。
- 流程：`drive`（含糊题面）→ 交接（`model_abstain` + 新双分支文案）→ `drive_command{cmd:"resume",goal:"<细化>"}`
  → 引擎以新题面再问（桩在 `input` 里看到新 `Goal:`）→ 选目标执行 → done/信号。
- 断言：
  1. 首次弃权 `low_confidence_kind:"model-unsure"`、`abstain_reason:"no-valid-target"`、`model_abstain` 在；
     摘要「先看池里有没有目标元素」+ `unblock` 首条含「在 → 题面不可达，resume{goal}」；
  2. `resume{goal}` 回执 `goal_digest` = 细化题面；下一次决策 `input` 的 `Goal:` 行 = 细化题面（桩记录）；
  3. **步史/账本保留**：第二次决策 `input` 含 `已执行:` 段（与 `redirect{goal}` 对照：`redirectReset` 后不含）；
  4. 细化后桩投票 → 动作执行 → 到达/信号；不出现重试风暴；
  5. 对照（目标不在池里）：含糊题面 + 目标词在池中无候选 → `unblock` 走「不在 → 换入口」分支，不推 `resume{goal}`。
- 诚实边界：证明通道生效（题面真的被改写、历史真的保留、模型确实据此改选）；不证明真实任务里
  「题面不可达」是常见瓶颈。

### 22.3 实施结果（本批已落地）

| 线 | 文件 | 内容 |
|---|---|---|
| A 滑块 | `src/engine/executor-actions.ts` | `setRange` 的 `_resolveOne(..., "slider", undefined, true)` 开诊断；落空拒 `stale_ref` 判据补 `diagnostics !== undefined` |
| A 滑块 | `src/app/session-act-range.ts` | `target_not_found` 时 `reason` 追加 `HINT_CLOSED_SET_TEXT` + `SLIDER_HINT_GUIDE`（`input[type=range]`；`row-index:N`；`max/value/aria-valuetext` 不可寻址）；其它停因不变 |
| A 滑块 | `src/engine/executor.ts` | `ambiguityStopReason` 建议补 `row-index:N for repeated same-tag+label items` |
| A 滑块 | `tools/verify-session-range.ts` | 加 `input[max="11"]` 落空（带诊断/闭集/滑块指路）与 `input[type=range] row-index:2` 落地两条真场景 |
| B 观察 | `integrations/dsh-bridge/src/index.ts` | `snapshot{screenshot:true}`（及 act 失败截图）在宿主挂 attachments 时内联 image block：`attachSessionScreenshot`→`saveImage`→`screenshot_image`；`renderSessionContent` 返回 `[text, image]`；无服务/读失败/非 PNG/>5MB 退回旧行为；`screenshot` 参数描述同步 |
| B 观察 | `integrations/dsh-bridge/test/passthrough.test.ts` | 6 个新测例（image block 重建、畸形 ref 退回、act 失败文本、attach 成功/无服务/缺文件/非 PNG/超限/拒绝/旧形状） |
| C 场景 | `tools/verify-refine-goal.ts` + `fixtures/engine/pilot/refine-goal*.html` + `package.json` | 新非门禁 lane `verify:refine-goal`：三臂（`resume{goal}` 细化 / `redirect{goal}` 清史对照 / 目标不在池里对照），决策桩按 `input` 的 `Goal:` 行事实投票 |
| 文档 | `docs/AGENT_INTERFACE.md` | `set_range` 落空诊断与滑块指路；`screenshot` 内联与回退 |

**实跑（lead 复跑）**：`tsc` 0；`verify:pilot` 78/78；`verify:session-drive` 27；`verify:session-range`
九条路径；`verify:refine-goal` 两跑全过；`verify:runtime:offline` 8 场景；`bridge:test` 82/82；
`prompt-hit` 十三组（bridge_desc 13319 字符、>800: 0）；`maintain:check` OK；`session-contract:check` 一致。

**live 抽查**：`amberflow_session snapshot{screenshot:true}` 回执内联 1280×720 image block
（文本 `screenshot: … (attached inline — no read_image needed)`，无需 `read_image`）；
`act set_range target input[max="11"]` 落空回执含 `判别:` + 闭集 + 滑块专句。

**受控场景证据**（`verify:refine-goal` 决策桩记录）：首问 `Goal: finish the task | 当前页… | 已执行: 1.Finish[no_change]`
→ 桩 `choice=none`；`resume{goal:"tap the confirm-order button (zenfrob)"}` 回执 `goal_digest` 同值，
次问 `Goal: tap the confirm-order button (zenfrob) | … | 已执行: 1.Finish[no_change]` → 桩改投
`确认订单` → 点击到完成页、预声明信号成立；`redirect{goal}` 对照次问**无** `已执行:`；目标不在池里
对照仍给双分支、`unblock_actions` 仅 `finish`、`resume{goal}` 未被自动触发。

**遗留风险**：
1. 内联图片未做模型路由门控——纯文本路由下 DSH 会投影为占位文本，而回执仍写 attached inline（当前路由支持 image，实测到达）。
2. `set_range` 落空 `reason` 变长（~700+ 字符）；`target_not_found` 的 `probeHintInDom` 在 2 次尝试循环里会跑两遍（间隔 300ms）。
3. `row-index:N` 只对同 tag+label 重复组成员可命中：两个滑块 label 不同时宜用 `type`+`row-index` 或 `aria-label`（夹具 `range.html` 的双柄即重复组）；
   `max/value/aria-valuetext` 仍不可寻址（扩池字段模型留作下一批）。
4. 内联截图的真实省轮收益需在 A/B 里量（A/B 任务族另论）；受控场景只证明通道生效，不证明真实任务里「题面不可达」是常见瓶颈。

---

## 23. 方差源修复后的 A/B 重跑（A/B6 / A/B8）

> 条件：同任务、同零提示 + 同隔离约束（`操作约束：只用浏览器与公开网页完成任务；不要读取、搜索或写入本机任何文件…`）。
> 代码 = `e330338`（滑块诊断 + snapshot 内联截图 + `resume{goal}` 受控 lane）；与 A/B4/A/B5（`1bce3ff` 之后、方差源修复前）逐字同题面。
> 审计：`/tmp/ab-audit.py` 扫全部 tool call 原始参数（含 `grep`/`read` 相对路径）。

### 23.1 结果

| | A/B4 | A/B5 | **A/B6** | **A/B8** | **中位（修后）** | 中位（修前 A/B4/5） |
|---|---|---|---|---|---|---|
| agent 轮数 | 242 | 336 | **225** | **226** | **225.5** | 289 |
| M1 决策支撑观察 | 83 | 145 | **58** | **69** | **63.5** | 114 |
| drive 实调 | 2 | 1 | 1 | 0 | 0.5 | 1.5 |
| drive_command | 0 | 1 | 0 | 0 | 0 | 0.5 |
| `resume{goal}` | 0 | 0 | 0 | 0 | 0 | 0 |
| 首次 headful 步（尝试） | 93 | 128 | **84**（被 session_limit 拒；86 成功） | **77** | **80.5** | 110.5 |
| tokens | 36.28M | 52.82M | **28.29M** | **32.76M** | **30.53M** | 44.55M |
| `read_image` 调用 | 16 | 42 | **0** | **0** | **0** | 29 |
| `snapshot{screenshot}` | 16 | 43 | 24 | 27 | 25.5 | 29.5 |
| 内联 image block | 0 | 0 | 24 | 27 | 25.5 | 0 |
| 仓库读取（审计） | 0 | 0 | 0 | 0 | 0 | 0 |
| `set_range` 调用 / 成功前失败 | 8 / 1 | 9 / 9 | 5 / 1 | 6 / 2 | 5.5 / 1.5 | 8.5 / 5 |
| 新滑块指引文本出现 | 0 | 0 | 0 | 1 | 0.5 | 0 |

A/B6 失败总计 10 次（均被正确处理，无重试风暴）；A/B8 无 `stuck_inert`。两轮审计 CLEAN。

### 23.2 对 §20.5 / §22 门槛的判定

| 门槛 | 目标 | 实测中位 | 判定 |
|---|---|---|---|
| M1 | ≤90（kill >110） | **63.5** | **达标** |
| 轮数 | ≤220（kill >280） | **225.5** | 接近（差 5.5） |
| tokens | ≤28M | **30.53M** | 接近（差 2.5M） |
| 首次 headful（尝试） | ≤60 | **80.5** | 未达 |
| 目标不在池反复 `resume{goal}` | 0 | 0 | 通过 |
| 污染 | 0 | 0 | 通过 |

**§20.5.2 kill 未命中**（M1 中位 63.5 ≤110；轮数中位 225.5 ≤280）。

### 23.3 归因（能说与不能说）

**能说**：
- **内联截图直接生效**：A/B6/A/B8 的 `read_image` 均为 **0**（修前 16/42），截图全部经 `snapshot{screenshot:true}`
  内联到达（24/27 个 image block；当时调用方显式传 `screenshot:true`，1b 起缺省即截图，06 否证项 A/B 仍 NOT RUN）；
  两轮推理里不再出现"再 `read_image` 看截图"的动作。
  headful 阶段 M1 从 A/B4 47 / A/B5 83 降到 **A/B6 23**（等量观察改为文本 `read`/`extract` 或内联图）。
- **滑块收敛变快**：A/B6 step 37 `input[type=range]`（多柄 `config_error`）→ step 38 `row-index:2` 成功；
  A/B8 step 30 `div[class~GPk0jc]`（class 选择器）落空回执带新的 `滑块寻址` 指引 → step 34 改用
  `input[type=range] row-index:2`，step 35 成功。对比 A/B5 的 9 次失败盲试。**注意**：A/B6 未触发新
  `滑块寻址` 文本（多柄 `config_error` 的既有 `handles` 处方已足够）；A/B8 触发 1 次。
- **首次 headful 提前**：93/128 → 84/77（A/B6 的 84 尝试被 `session_limit` 拒、86 才成功；但 headless detour 仍 ~80 步，离 ≤60 目标差）。
- **总轮数/tokens 下降**：242–336 → 225–226；36.28–52.82M → 28.29–32.76M（−22% / −31% 中位）。

**不能说**：
1. 两处修正同批上线，**无法拆分**各自的贡献；从 A/B6 看内联截图的贡献更大（`read_image` 归零、headful M1 大降），
   滑块指路只在 A/B8 触发 1 次。
2. **`resume{goal}` 在自然 A/B 仍是 0 次**：A/B6 的 `open{goal:"打开 Google 首页"}` 弃权是"已到首页/目标不明"，
   A/B8 的 `drive` 根本没调；目标在池且题面模糊的弃权场景依旧没在自然任务里出现（通道有效性只由 `verify:refine-goal`
   受控场景证明）。
3. **A/B8 是中断续跑**：服务端 524 在 turn1 第 98 轮打断（A/B7 同样 524，26 轮后作废），同一操作员会话在 turn2
   续跑完成；总轮数 226 = 98 + 128。A/B8 的 `first_headful=77` 发生在 turn1。A/B6 为单轮完整跑。
4. 轮数中位 225.5 仍略高于 §20.5.1 目标 220、tokens 30.53M 略高于 28M；`drive` 使用率仍低（1 / 0 次）——
   本任务大部分步骤仍是手工 `act/read/observe`，不是 `drive` 段。
5. 方差仍在：A/B6 225 / M1 58 vs A/B8 226 / M1 69（窄多了）；与 A/B4/5 的 242/336 相比，方差显著收窄，但 n=2。

**原始复核修正（§24 复算时发现）**：A/B8 的 `set_range` 失败是 **2 次**（T1S30 class 选择器、T1S34 percent 多柄），不是 3；
A/B6 的 `open{goal}` pilot 是 `mxodyvfy-849006`（`mxof896l-859158` 属 A/B7）；A/B8 的加权占比里 `extract` 大头来自 T1S70 一次
`extract rows=a` 的 25,388 字符回执（单次贡献 3.14M 持久成本）。

---

## 24. 走查效率 10×：账、下界与杠杆

### 24.0 预注册（先于实现与实测）

- **问题**：把「真实网站走查」的单位正确交付成本降到现值的 **1/10**。先算账、再找杠杆、用原型和实验定夺；不先改 prompt/文案。
- **现基准（待 §24.2 原始复算）**：A/B6 + A/B8（同任务、同题面 + 隔离约束、审计 CLEAN）中位
  **30.53M tokens / 225.5 轮**；两次都交付了 5 家餐厅首评与路径报告。
- **效率定义**：`单位正确交付成本 = session 端 tokens ÷ 一次可验收交付`（交付字段完整且可核对；
  未完成/失败按 0 交付计并同时报成功率）。主指标 = tokens/正确交付（每臂中位，n≥2）；次指标 = 轮数、M1、
  墙钟、交付完整度。
  - **边界**：DSH session `usage` 只计 Agent 侧上下文；`drive` 内部决策服务的调用不计入
    （pilot trace 无 usage，只有 `model_asks`/`rule_picks`/`model_picks`）——账里单列，不混算。
- **10× 目标**：≤ **3.05M tokens/正确交付**（现基准 30.53M 的 1/10）。
- **可行性门槛（先算后做）**：`Cost(N) = N·c₀ + a·N(N−1)/2`；以 c₀≈24.8k、a≈985（待复算）反解：
  10× 需要 **N≈58 轮**（或 N≈72 + 每轮内容减半 / N≈68 + c₀ 减半）。N 到不了 58 则交互式 10× 不成立——
  此时给实测最好倍数与下界，不粉饰。
- **本轮范围**：账 + 下界 + 杠杆数量级 + 1–2 个最小原型实验；不做大规模真实站点 A/B（除非原型明确需要）。
- **kill**：若实测/模型显示交互式路径最优也只能 ≤2×（N≥150）且无数量级杠杆 → 明确报「交互式无 10×；
  app-first/架构级是唯一路径」并停（不继续挤牙膏）。
- **实验纪律**：同题面 + 隔离约束 + 跑后审计；一次一个可归因变量；原型先在本地 fixture 做确定性 bench，
  再决定是否上真实站点 A/B。原型须给出「假设 → 改动面 → 实验 → 实测 → 推荐/不推荐」。
- **正确性口径**：交付字段与页面/动作记录对照；A/B6 vs A/B8 交叉核对共同餐厅首评（4 家重叠）；
  完整度 = 5/5 家 × 必填字段（名称/价格档位/评分/营业状态/首评原文/作者/星级/时间）。
- **决策边界**：能靠实验定夺的（观察面形态、往返合并、drive 入口、c₀ 瘦身、是否 app-first 为主）做原型并按数据
  推荐；实验定不了的产品/偏好选择（默认主驾/副驾姿态、为效率可牺牲哪些能力、可接受的成功率下限）列证据留人定。

### 24.1 账：从原始 usage 复算

工具：[`tools/walkthrough-cost.ts`](../tools/walkthrough-cost.ts)（`npm run walkthrough:cost -- <session.jsonl[.zstd]>... [--baseline id,id] [--json]`）。
全部数字来自会话原始事件（`assistant/message.usage`、`tool/call|result`、`request/header`、`system|user/message`）；不读摘要。

| run | 轮数 | total tokens | c0 | a_eff | M1 | 备注 |
|---|---:|---:|---:|---:|---:|---|
| A/B2 | 232 | 24,679,944 | 24,152 | 711.9 | 78 | 混模型（5 轮 minimax + 227 轮 deepseek）→ 不混入基准 |
| A/B3 | 299 | 50,936,040 | 24,768 | 977.1 | 136 | 污染，仅作现象参考 |
| A/B4 | 242 | 36,282,654 | 24,984 | 1,036.9 | 83 | |
| A/B5 | 336 | 52,818,867 | 24,853 | 790.1 | 145 | |
| **A/B6** | **225** | **28,285,114** | **24,670** | **902.2** | **58** | 单轮完整 |
| **A/B8** | **226** | **32,763,403** | **24,867** | **1,067.6** | **69** | turn1 98 轮被 524 中断 + turn2 128 轮续跑 |
| A/B7 | 26 | 1,004,431 | 24,769 | 1,109.0 | 13 | 524 中断，作废 |
| run3 | 182 | 17,561,268 | 24,573 | 794.7 | 85 | 中性提示、旧模型，不同条件 |

**基准（A/B6 + A/B8 中位）**：**30,524,258.5 tokens / 225.5 轮 / c0 24,768.5 / a_eff 984.87 / M1 63.5 / FAIL 15**。
成本模型 `Cost = N·c0 + a·N(N−1)/2`：c0 项占 **19.6% / 17.2%**，内容项占 **80.4% / 82.8%**；
`cacheRead` 占 99.1% / 99.2%，`output` 仅 0.3% / 0.3%。拟合：独立斜率 `a_ls` 与 `a_eff` 差 ≤2.3%，逐轮 R² 0.973–0.998，
MAE 1,893（A/B6）/ 4,678（A/B8，多 turn）。

**c₀ 构成（字符口径；A/B6 = 85,266 chars ≈ 24,670 tokens，3.46 chars/tok）**：
system **9,103**（10.7%）+ tools **56,943**（**66.8%**）+ 初始 user **19,220**（22.5%）。
tools 50 个：`amberflow_*` 9 个 19,182 chars（33.7% of tools / **22.5% of c0 chars**）；非 amberflow 37,761（**44.3% of c0**）。
初始 user 明细：task 1,285 + **workspace 13,214** + session 1,770 + skills 2,653 + time 298。
运行期注入 user 3,593（skills 目录更新 2,735 + 3 次 time）；这些计入每轮 a。
**修正 §16 口径**：工具 schema 占 c0 **66.4–66.8%**（不是 81%）、chars/token **3.43–3.51**（不是 2.95）——旧数只计了工具+system+首条任务书，
漏了 DSH 注入的 workspace（13.2k）+skills（2.6–3.1k）+session（1.8k）。方向不变（工具 schema 仍是最大单块），但**不再引用 81%**。

**按 op 的加权贡献**（第 i 轮新增 `a_i` 被其后每轮重读 → 权重 `N−1−i`；Σ 精确等于 total−N·c0）：

| op | A/B6 加权占比 | A/B8 加权占比 |
|---|---:|---:|
| snapshot | **26.3%**（25 次，avgΔ 1,776） | 22.1%（27 次，1,458） |
| observe | 10.8%（14 次，945） | **23.4%**（41 次，1,342） |
| read | 13.3%（37 次，1,077） | 19.0%（49 次，1,315） |
| extract | 15.2%（53 次，1,066） | 12.7%（4 次，**5,552**） |
| act | 21.5%（94 次，607） | 21.1%（103 次，686） |
| explore | 5.9% | 0.8% |
| bash | 4.4% | 0% |
| 其余 | open 1.3 / drive 0.5 / close 0.3 … | open 0.4 / tab 0.3 … |

M1 五 op 合计加权 **47.4% / 46.3%**；把 read+extract 也算进「观察类」→ **75.9% / 78.0%**。
A/B8 的 extract 12.7% 几乎全部来自 T1S70 一次 `extract rows=a` 回执 25,388 chars（单次贡献 3.14M 持久成本）——**单次大回执很贵**。

### 24.2 下界与 10× 可行性（先算后做）

- 10× 目标 = **3,052,425.85 tokens**。
- `Cost(N)=N·c0+a·N(N−1)/2`（c0 24,768.5，a 984.87）：

| 情景 | N*（解） | 最近整数 / 成本 / 相对基准 | 满足 ≤目标的 max N |
|---|---:|---|---:|
| 当前 c0,a | 57.85 | 58 → 3,064,569（9.96×，超 0.4%） | **57** → 2,983,662（10.23×） |
| a 减半 | 72.17 | 72 → 3,042,000（10.03×，达标） | 72 |
| c0 减半 | 67.58 | 68 → 3,085,671（9.89×，超 0.4%） | **67** → 3,007,300（10.15×） |

| N | 225 | 175 | 150 | 112 | 80 | 58 |
|---|---:|---:|---:|---:|---:|---:|
| 预测 total | 30.39M | 19.33M | 14.72M | 8.90M | 5.09M | 3.06M |
| 相对基准 | 1.00× | 1.58× | 2.07× | 3.43× | 5.99× | 9.96× |

- **c0 单独永远不够**：N=225 时 `N·c0 = 5.57M > 3.05M`；即使 c0→0，内容项 24.9M 仍远超目标。10× 必须把 **N 压到 ~57–72**。
- **oracle / 下界**（analyst，见 `/tmp/lever-analysis.md`）：乐观批量下界 **12–15 轮 / 0.36–0.60M / 50–85×**；
  **现实当前工具下界 45–55 轮 / 2.2–3.0M / 10–14×**（需预知选择器、headful、无额外/无重试）；headful-first 仅 103–105 轮 / ~7.8–8.1M（3.8–3.9×）；
  实际 headful-first 保守 1.50×/1.64×、上界 2.42×/2.35×。
- **判定：10× 恰好落在「现实 oracle 边界」，没有余量；靠 prompt/文案/零散观察替代到不了。** 交互式要么做到接近 oracle 的直接度（N≈57），要么走 app-first。

### 24.3 杠杆排序（数量级 × 可行性；数字标来源）

| # | 杠杆 | 预期节省 | 依据类型 | 代码/实验 |
|---|---|---|---|---|
| ① | **headful-first / 去 headless detour** | 1.50–1.64×（上界 2.35–2.42×） | analyst 从 A/B 数据外推 | 部署 `Config.headful` 或默认；**需 A/B** |
| ② | **审查批量抽取 recipe** | 5–8M（约 2–3× 若覆盖 reviews 段）；bench 单测 11→1 轮 / chars 4.49× | bench 实测 + A/B8 阶段账外推 | 先修 `@attr` 行作用域 + `capped`；引导 extract-first（已在 A/B6 自发 53 次） |
| ③ | 任务口径清理（organic-only、200→100 / 4.6→4.5 策略、紧凑笔记） | 5–7M（极限 8–10M） | analyst 阶段账 | 任务设计，不是引擎 |
| ④ | 动作后观察批量（act→obs merge） | 3.4–9.0M（11.9–27.5%）；bench C2 省 4/10 轮 | 反事实 + bench | 需引擎改：不是 `post:true`（1/5），而是观察后置批量 |
| ⑤ | **app-first / 录制复用** | 复跑 agent 侧 1–5 轮 / 0.03–0.13M → **250–1000×** | 导出+dry+估算 | 骨架需补全（58/76 done 占位）；复跑摊薄，一次性不省 |
| ⑥ | drive 采用 | 入口 1.6–2.6M（有 A/B2 实证）；列表+筛选 2.2–5.1M；详情 6.4–9.8M（当前阻塞） | 日志+pilot | 入口可试；详情被 step-0 弃权/needs_value/无 actions 收据挡住 |
| ⑦ | c0 瘦身 | 减半省 2.8M；N10 58→67 | chars 构成 + 数学 | harness 配置/工具渐进披露；非 amberflow 工具占 c0 44.3% |
| ⑧ | 观察批量（A/B8） | 5–8 轮 / 1–2M | 日志 | 同 ② |

**组合外推（标记：外推，不是实测）**：headful-first（N−50~75）+ 审查批量（N−50~65）+ 观察合并（N−25~35）→ N≈90–100、a≈850–900
→ **约 5–6M / 5–6×**。到 10×（N≈57）还差一倍多——需要 drive 段或 app-first 补上。

### 24.4 原型与实验（本轮实际做的）

**P1 观察面产出（`tools/verify-observe-yield.ts`，非门禁；fixture `fixtures/engine/pilot/review-cards.html`）**
真 `amber session` 子进程 + 5 张评论卡（4 字段：author/stars/time/body），两次运行逐行一致：

| 策略 | op 轮数 | chars（原始） | 字段 | 说明 |
|---|---:|---:|---|---|
| A 逐条（observe + 每卡 read text + read attr 星级） | 11 | 6,449 | 20/20 | 参照 observe 一次 4,128 chars，正文 0/5 |
| **B 一次 extract（rows+4 fields）** | **1** | **1,435** | **20/20** | rows=5, has_more=false |
| C1 `?more=1` 5×(act+read 正文) | 10 | 3,433 | 正文 5/5 | act 回执含正文 0/5 |
| **C2 `?more=1` 5×act + 1×extract** | **6** | **3,335** | **20/20** | 动作后观察批量 |

- **A→B：轮数 11→1（11×，省 10 轮）；chars 6,449→1,435（4.49×）**；只算 10 次逐卡 read（2,321→1,435 chars，1.62×）。
- **C1→C2：轮数 10→6（省 40%）；chars 仅 −3%**（act 本身 1,901 chars 不可省）。
- `act post:true` 探针：默认 act 无正文；`post:true` 仅 `after.region_text`（≤450）与 `after.admitted`（≤5 条），被点卡片全文命中 **1/5**，
  5 次点击合计 5,573 chars（vs 默认 1,900）→ **不能用 post:true 代替正文读取**。
- 顺带发现（引擎局限）：`extract` 的 `@attr` 只读**行元素自身**不读子元素（子元素 `.stars` 上的 aria-label 取不到，行本身有才行）；
  `capped` 是 `count>=cap` 口径（5 行 + maxItems=5 → capped=true 但 `has_more=false`）；`act` 单目标（5 次 More = 5 轮）；`observe` 只给动作池（0/5 正文）。

**P2 动作→观察合并（反事实，原始日志）**：跨轮 act→观察 54（A/B6）/62（A/B8）对；观察回执 1,585/1,353 chars；
**≥93% 必须补读**（act 回执无 DOM 内容；纯确认仅 3/54、4/62）。合并后 N'=171/164：乐观省 **24.1%/27.5%**；每轮新增升 20% 时省 **11.9%/15.5%**；
盈亏平衡 x≈**39.5%/45.9%**。→ 合并有正收益区间，但需引擎给「目标级动作后内容」；bench 的 C2 是更稳的落点。

**P3 app-first 基线**：把 A/B8 headful 的 `actions.jsonl` 用临时 HOME 导出 → **76 步**（58 个 click step 带 `done` 占位、17 `scrollList`、1 `setRange`），
`apps check` dry 通过；但 **58/76 done 仍是 `TODO-REPLACE-ME`、1 个 fill 槽、无抽取/invariants**，不能直接产出报告。
复跑 agent 侧估 **1–5 轮 / 0.03–0.13M**（hint 全中）→ **250–1000×**；一次性不省（建 app 要一次走查）；动态排序/广告/评论计数会漂，需按题面写稳健不变量。
入口/筛选段的 drive 有历史实证（A/B2 一次 `rule_picks`）；reviews 段当前 **0 段完成**（step-0 弃权、needs_value、收据无 actions、无 final_signal）。

**P4 drive 采用（日志 + pilot）**：A/B6 = 1×`open{goal:"打开 Google 首页"}`（step-0 弃权）+1×`drive`（滑块 goal → needs_value，0 步）；**A/B8 = 0 次**；
最新两轮 `rule_picks` 均为 0；A/B2/A/B3/A/B5 各 1 次成功 rule pick。**pilot 归属修正**：`mxof896l-859158` 是 A/B7（非 A/B6），A/B6 为 `mxodyvfy-849006`；A/B8 无 pilot。

**P5 c0 瘦身（纯构成 + 数学）**：见 24.1/24.2——c0 减半可省 2.8M 并让 N10 从 58 变 67；但非 amberflow 工具（44.3%）与 workspace/skills 是 harness 注入，
需部署配置/渐进披露，AmberFlow 自身 22.5%。

### 24.5 正确性（成本能不能在不降正确性的前提下压）

- A/B6 vs A/B8 **4 家共同餐厅**（Citrus Kitchen / YOUNGS / Lazy Lizard - Pasir Panjang / Lazy Lizard - The Promenade）首评**正文逐字符一致**
  （282/203/1,016/1,365 chars），作者、星级（含 4 星）、相对时间、评分、营业状态、「价格档位页面上不可见」全部一致；
  A/B5 对 Citrus/YOUNGS 同样逐字符一致（Pasir 仅作者照片数 419 vs 441 的实时元数据漂移）。
- 两轮都是 **5/5 家 × 必填字段**交付；分歧来自**任务口径**（A/B5 把 Sponsored 计入主表，A/B6/A/B8 排除）与**自然排序动态**（top5 重合 4/5）。
- 保证面：交付文本+会话原始回执可复核；**未做**独立盲评 verifier（见 24.6 缺口）。

### 24.6 结论、推荐与留人决策

**结论**
1. **交互式走查的 10× 在本轮没有达到，也不在「调观察面/文案」能到的范围**：10× 要 N≈57（当前 225.5，差 4×）；
   现实 oracle 边界 45–55 轮 / 2.2–3.0M（10–14×）几乎没有余量；实测/外推的交互式组合约 **3–6×**（N≈90–150）。
2. **唯一稳过 10× 的路线是 app-first**：复跑 agent 侧约 0.03–0.13M（1–5 轮）→ 250–1000×；但要补全导出骨架（done/slots/invariants），
   且只对**重复任务**摊薄。这与 §17 的 app-first 结论一致。
3. **本轮最值钱的单点是「审查段」与「headful-first」**：review 段占 A/B6 45.8% 轮 / 62.4% 加权、A/B8 50.9% / 70.3%；
   batch extract 在同质记录上实测 11→1 轮 / 4.49× chars；headful-first 估算 1.5–2.4×。
4. **观察面替代的实证**：`extract` 批量是明确赢家（轮数 11×、chars 4.49×、字段 20/20）；`post:true` 不是正文读取的替代；
   动作后观察应做**批量后置**（C2 省 40% 轮）而不是塞进 act 回执。
5. 修正：tools 占 c0 chars 66–67%（非 81%）；a_eff 是恒等式口径（不能当拟合优度，用逐轮 R²/独立斜率验证）。
6. 未做/边界：本轮无新的真实站点 A/B；bench 为本地 fixture；app-first 成本是 dry+估算；drive 的决策服务 token 不在 session usage 里（单列 model_asks）。

**推荐（可实验定夺的，按推荐顺序）**
- R1 **先做 headful-first 的 A/B**（部署 `Config.headful=true` 或走查默认 headful）：低成本、预期 1.5–2.4×、可直接测；若同时把「去 headless detour」与「审查批量 recipe」一起上，需分两臂以归因。
- R2 **把批量 extract 做成默认配方并修两个坑**：`@attr` 支持子元素/行内锚（或明确文档让行带属性）、`capped` 改 `has_more` 语义；A/B6 已自发用 53 次 extract——降低其发现与使用成本。
- R3 **补全 app-first 导出链**：把 `TODO-REPLACE-ME` done 填模板、slot/invariants 生成、抽取段；量「复跑成本 vs 一次走查成本」的摊薄点；作为 10× 路径主推。
- R4 若继续投交互式：做 **动作后观察批量**（C2 模式）、**drive 仅入口段**（A/B2 有正例）——不要先做 `post:true` 与详情段 drive。
- R5 评估 c0 瘦身（harness 侧工具集裁剪/渐进披露）：线性收益、可量化，但需部署层改动。

**留给你定的（实验定不了的产品/偏好选择）**
1. 重复走查是否以 **app-first 为主路径**（交互式只做探索/录一次）？还是继续投交互式到 2–4×？
2. 走查默认 **headful** 吗（成本/体验 vs 反爬/资源）？
3. 任务口径：**是否默认排除 Sponsored**、筛选档位缺失时**取最近档**（200→100、4.6→4.5）、是否要求紧凑笔记——这些是任务设计偏好，不是引擎能力。
4. 可接受的**成功率/完整度下限**（当前 5/5 字段一致）与为省成本的让步边界。
5. 是否为 act→观察批量、drive 详情段、工具集裁剪投入引擎/harness 改动（成本 vs 只走 app-first）。

---

## 25. 引擎侧重排：只考虑引擎侧优化

> 用户约束：**只考虑引擎侧的优化**（AmberFlow 引擎/会话运行时/会话协议与桥的会话工具面）。
> 排除：DSH harness 配置与 c0 工具 schema/workspace/skills、任务题面与口径（organic-only 等）、
> app-first/录制工作流、部署偏好（默认 headful 等——除非作为引擎可控行为单独决策）。

### 25.0 引擎侧天花板算术（先算）

基线（§24）：N=225.5 轮、c0 24,768.5、a_eff 984.87、total 30.52M；**10× = 3.05M ⇔ N≈57**（a 减半 72；c0 减半 67）。
非引擎杠杆（c0 瘦身、任务清理、app-first）已被排除，c0 与 a 只能在引擎自己可控的输出面上压。

**引擎侧能做的是「每轮做更多 + 每轮回更少」**：
| 引擎侧杠杆 | 机制 | 预期效果（外推，非实测） |
|---|---|---|
| A `extract` 子元素属性 `selector@attr` | 批量抽取能读子元素（星级 aria-label 等），不再逐卡 `read attr` | 解除 R2 批量抽取的真实阻塞；A/B8 有 20 轮星级复查可回收一部分 |
| B `act post:{read|extract}` | 一次 act 同时带回后置 read/extract，省掉 93% 必须补读的观察轮 | 合并 54/62 对（N−25%）→ **1.3–1.5×**（理想全并） |
| C 观察面批量/压缩（extract-first、read 批量、回执瘦身） | 同质记录 11→1 轮（bench 已证）；payload a 降 30–50% | N −20~30% + a −30% → **1.5–2.2×** |
| D 引擎可控 limited-view 处理（检测→headful 重开/默认 headful） | 去掉 headless detour（77–93 轮） | **1.4–1.6×**（上界 2.4×） |
| E drive 段（入口/筛选/详情） | 引擎内部多步决策，agent 只发 1 次 | 入口 1.6–2.6M 有实证；详情段 0 段完成（阻塞） |
| F **多步批量会话原语（batch：一轮提交 k 个 op）** | 唯一能把 N 压到 ~40–70 的结构 | **潜在 5–15×**（bench 外推） |

**A–E 叠加**（N≈150–180、a≈650–800）→ 约 **2.5–4×**；**10× 只能靠 F（batch）**——它需要扩会话协议
（新 op + 桥工具面 + 契约/生成物），属产品/协议选择 → 留人决策（§25.3）。

### 25.1 本轮预注册（E1/E2 两个引擎侧原型）

- **E1 `extract` 字段语法 `selector@attr`（引擎侧）**
  - 现状：字段值只支持 `.`/`:scope`（行文本）、`@attr`（**行自身**属性）、`selector`（子元素文本）。真实站点星级
    aria-label 在子元素（`span[role=img]`），行自身没有 → 批量 `extract` 取不到，只能逐卡 `read attr`。
  - 改：字段值增加 `selector@attr`（在**行内**取该 selector 首个元素并读 attr；attr 仍走 `EXTRACT_ATTR_WHITELIST`/`data-*`）；
    旧三形态语义逐字节不变；批量快路径与旧路径语义对齐；错值仍 config_error。
  - 验收：fixture 把 aria-label 只放子元素 `.stars`；`fields:{stars:".stars@aria-label"}` 20/20 且旧 `@aria-label`(row) 仍为空（不改旧义）；
    `verify:observe-yield` 两跑一致；`verify:offline`/`verify:runtime:offline`/`prompt-hit`/`maintain:check`/`tsc` 不回归。
- **E2 `act post` 对象（引擎侧）**
  - 现状：`post:true` 只回 counts/url/title/region_text/admitted；正文仍需另起 `read`/`extract` 一轮（≥93% 的 post-act 观察必须补读）。
  - 改：`post` 允许对象 `{ "read": {selector, what?, attr?}, "extract": {rows, fields, maxItems?, offset?} }`（可与 true/false 并存）；
    动作成功后在同一回执的 `after` 下回 `read`/`extract` 结果（有界；失败不翻转动作 ok；非法形状在动作前 config_error）；
    桥面透传 `post` 并渲染 `after.read`/`after.extract`；`post:true`/false 旧形状逐字节不变。
  - 验收：fixture（5 卡 + More 展开）上，一次 act `post:{extract}` 取回该卡字段；bench：C1（5×act+5×read=10 轮）→ 5 轮；
    C3（5×(act post extract)）vs C2（5 act + 1 extract=6 轮）；bridge:test 新增 post 对象断言；旧 post 形状不回归。
- **kill**：E1/E2 在 bench 上无轮数/字段收益，或破坏既有契约/生成物/lane → 撤销并如实报告。
- 明确不做（本轮）：扩 `batch` 新 op（§25.3 决策 1）、默认 headful/自动重开（决策 2）、drive 详情段（决策 3）、
  c0/harness 层（范围外）。

### 25.2 结果（E1 + E2 已落地）

**E1 `extract` 字段 `selector@attr`（引擎侧，additive）**

| 文件 | 内容 |
|---|---|
| `src/app/session-extract-fields.ts` | 唯一拆分母 `findSelectorAttrSplit` + 求值分类 `parseExtractFieldTarget`；`normalizeExtractFields` 支持 `selector@attr` 校验（未知属性名同 `@attr` 闭集 `unknown_attr`）；`selector@self` 不支持；闭集文案补 `selector@attr` |
| `src/app/ctx-read.ts` | `tryBatchExtractRows`（页内快路径）与 `extractRowsLegacy`（语义源）共用拆分母；`selector@attr` 只预检 `selector` 部分；`:scope` 自匹配 / 行自身 shadowRoot 深查对齐 legacy |
| `tools/verify-observe-yield.ts` + `fixtures/engine/pilot/review-cards.html` | 夹具改为**真实形状**（`aria-label` 只在子 `.stars`，行上不再镜像）；B 字段改 `.stars@aria-label`；新增行内子元素/`span[role=img]@aria-label`/PW-only legacy 回退/闭集拒入探针 |
| `package.json` | 新增 `verify:observe-yield`（lane 非门禁） |

- 实测：B（一次 `extract`）`rounds=1, chars=1,435, 字段 20/20`（A 逐条 `11 轮 / 6,414 chars`）；**行内子元素探针**
  `rows="article.review .meta", fields:{stars:"@aria-label"}` 仍 5/5 空（旧行语义未变）、同形 `.stars@aria-label` 5/5 取到；
  `@innerText`/`.stars@innerText` 均 `config_error`；batch vs legacy 对拍全一致（真实 chromium：`.stars@aria-label`、
  `span[role=img]@aria-label`、`:scope`、shadow host、非法选择器同错）。
- 意义：解除 §24 的 R2 阻塞——真实站点星级这类**子元素属性**现在可以一次批量 extract 读走，不必逐卡 `read attr`
  （A/B8 有 20 轮只用来复查星级）。

**E2 `act post` 对象 `{read?, extract?}`（引擎侧 + 桥会话面，additive）**

| 文件 | 内容 |
|---|---|
| `src/app/session-act-post.ts`（新） | `parseActPost` 动作**前**校验（非 boolean/对象、数组、`{}`、未知键、子形状/闭集/范围越界 → `config_error` 零动作）；`runActPost` 动作**后**执行并做有界投影 |
| `src/app/session-runtime-evidence.ts` / `session-runtime.ts` / `session-act-scroll.ts` | `observeAfter` 合并 `after.read`/`after.extract`（失败只落子块 `ok:false`，不翻转动作 ok）；`doAct` 注入 `doRead`/`doExtract` 执行器；`set_range`/scroll 成功同样支持对象 `post` |
| `src/support/session-contract.ts` + 生成物 | `SESSION_EVIDENCE_CAP_TABLE.after` 追加 `read`/`extract` 字段与 caps（readValue 2000 / selector 300 / attr 100；extract ≤20 行 / 每格 ≤2000 / 整块 ≤12000；code 64 / reason 1000） |
| 桥 `session.ts` / `index.ts` | `post` 允许 boolean 或对象（子形状交引擎校验）；`afterEvidence` 有界复制 `after.read`/`after.extract`（不重算）；`post` 参数 schema `oneOf[boolean, object]` + 描述；`renderAfterRead`/`renderAfterExtract` 在 act 普通/`set_range` 分支渲染（旧路径无这两键 = 输出空串） |
| 新 lane `tools/verify-act-post.ts` + 夹具 `fixtures/engine/pilot/act-post.html` + `package.json` `verify:act-post` + `bridge:test` 新用例 | 五条验收断言 |
| `docs/AGENT_INTERFACE.md` / `docs/INTERACTIVE_SESSION.md` / `docs/APP_SCRIPT_AUTHORING.md` | 同步 `selector@attr` 与 `post` 对象/`after.read|extract` 形状、上界、零命中、失败隔离 |

- 实测（真 `amber session` 子进程 + 夹具，`verify:act-post` 两次稳定过）：`act click + post:{extract}` **一次回执
  5 行×4 字段 = 20/20**，对照「act + 独立 extract」两轮 → **轮数 2→1、字段逐字节一致**；`post:{read text/attr}`、
  组合 `read+extract`、缺省 `what=text` 正确；6 种非法 `post` 全 `config_error` 且**页面未动**（`#state` 仍 closed、
  `--record` 0 动作行）；后置 read 零命中 / 后置 extract 非法 CSS 均 `after.*.ok:false` 动作仍 `ok:true`；
  `post:true` 仅旧七键、`post:false` 与缺省 `after` **JSON 逐字节相等**（改动前后整包响应 SHA256 剔除计时字段后
  5/5 恒等）。
- 桥面：`bridge:test` **83/83**（含新 post 对象透传/有界复制/渲染/失败不翻转动作）；`node --experimental-strip-types tools/verify-act-post.ts`
  OK；`bridge:drift`、`session-contract:check` 一致；`prompt-hit` 105 desc / 13,655 chars / >800: 0；`maintain:check` **0 warn**。
- 回执口径：`post:{...}` 基础 `after` 仍是缺省四键（不附带 `settled/region_text/admitted`、title 不按 `post:true`
  截断）；`after.read` 零命中按后置语义记 `ok:false, code:"matched_zero"`（独立 `read` 的 `ok:true` 不变）。

**叠加与边界（外推，非实测）**

- 引擎侧可做的：A `selector@attr`（解除批量抽取阻塞）+ B `act post` 对象（合并 act→观察，乐观 24–27% → **1.3–1.4×**）
  + C 观察批量/回执瘦身（bench 11→1 轮、chars 4.5× → **1.5–2.2×**）+ D 引擎可控 limited-view 处理（**1.4–1.6×**，上界 2.4×）
  + E drive 段（入口有实证、详情阻塞）。**A–E 叠加约 2.5–4×**（N≈150–180、a≈650–800）。
- **10×（N≈57）仍需多步批量会话原语（F：一轮提交 k 个 op）**——那是扩会话协议/桥工具面的产品决策（§25.3），
  本批未做。
- 本轮未跑真实站点 A/B（E1/E2 用确定性 bench/lane 验证；对真实 A/B 轮数的收益是外推）。
- 未改：harness 层 c0（范围外）、默认 headful/自动重开（决策 2）、drive 详情段（决策 3）、多步 batch op（决策 1）。

### 25.3 留给人定的引擎侧产品选择

1. **是否扩会话协议加「多步批量 op」（F）**——引擎侧唯一能把 N 压到 ~40–70 的结构（潜在 5–15×）；代价是
   新 op/桥工具面/契约/生成物/错误语义与安全（批量里某步失败怎么停）设计与实现量。列为 10× 的引擎侧入口。
2. **引擎是否默认 headful / 受限视图自动重开**（D）：去掉 headless detour（A/B6 84 轮尝试、A/B8 77）——
   节省估算 1.4–1.6×；属部署/引擎行为偏好（资源、反爬与体验）。
3. **drive 详情段**（E）：每店 Reviews+展开 30–40 轮（6.4–9.8M）潜力，但当前 0 段完成（step-0 弃权、
   needs_value、收据无 actions、无 final_signal）；要先决定是否投入把详情段做通。
4. **`act post` 的投影策略（现状已明，产品选择仍开放）**：独立 `extract` 缺省/上限 500 行（结构化 `rows` 全量回本页，模型可见文本只显示前 20 行，续页 `offset` 按已显示行数推进）；`after.extract` 是**独立有界回执**：`maxItems` 缺省 20、显式允许 1..500，投影固定 ≤20 行/≤12000 字符（超限截断并标 `rows_truncated`，`count` 为投影行数）。是否把 `after.extract` 改为「`maxItems` 严格 ≤20 直接 config_error」或「不截断、只按 `maxItems`」，仍属回执大小 vs 完整性偏好；本批不改现状；05 提取 A/B 预注册（`.scratch/session-protocol/experiments/05-extract-20-vs-500.md`）**NOT RUN**，不主张已证成收益。
5. **是否把对象 `post` 的 `settled/region_text/admitted` 一并带上**（当前只有 `post:true` 带）——
   会加大回执；默认不带是小回执取向。

> **协议 1b/1c 预注册 A/B 状态（2026-12-17）**：`.scratch/session-protocol/experiments/` 下
> `05-extract-20-vs-500.md`、`06-observe-60-vs-120.md`、`06-snapshot-default-screenshot.md`、
> `08-unknown-key-reject-1c.md` 均为 **NOT RUN**（离线工作区无真实站点走查/模型 harness，无两臂会话
> `.jsonl` 可复算；未采样、未编造数据）。它们只是预注册，**不构成已证成收益**：`observe.max` 的
> 桥 60 / 引擎 120 是规格 `faceDefaults` 显式面绑定（A/B 证成前桥保持 60）；`extract.max_items` 缺省
> 500、`snapshot` 缺省截图与未知键 1c 灰度均按实现语义落地并保留独立回退条件/回滚路径（见各记录）；
> `wait_for` 的 540s 轮询上界与引擎静默 600s 看门狗（`engine_unresponsive`）是安全边界，不是 A/B 收益项。

---

## 26. 引擎侧 E1/E2 的真实站点 A/B 重跑（A/B9 / A/B10）

### 26.0 预注册

- **问题**：§25 的引擎侧两个原语——E1 `extract` 字段 `selector@attr`、E2 `act post` 对象 `{read?, extract?}`——
  在真实站点走查里的**实际**轮数/tokens 收益与采用情况，而非 bench/外推。
- **条件**：同任务（Maps 餐厅筛选 + 前 5 家首评）、同零提示 + 同实验隔离约束；代码 = `062ef18`（`e330338` 之后
  的引擎侧 E1/E2 + 文档）；与 A/B4–A/B8 逐字同题面。跑 2 次取中位。
- **基准**：修前方差源前 A/B6/A/B8 中位（`e330338` 之前、无 E1/E2）：**225.5 轮 / 30.52M / M1 63.5 /
  首次 headful 80.5 / read_image 0**。
- **指标**：
  1. 主：轮数、tokens（`tools/walkthrough-cost.ts` 复算）、M1、首次 headful；`cacheRead`/`output`/c0/a_eff。
  2. 采用（关键）：`extract` 里 `selector@attr` 字段的次数（E1）、`act` 里 `post` 对象 `{read|extract}` 的次数（E2）；
     `extract`/`read`/`observe`/`act` 调用数；act→观察对数量（是否下降）；失败/重试。
  3. 正确性：5/5 家 × 必填字段；与 A/B6/A/B8 共同餐厅首评正文/作者/星级/时间一致性。
  4. 隔离：`/tmp/ab-audit.py` 扫全部 tool call 原始参数（须 CLEAN）。
- **预期（§25.2 外推）**：E2 全量采用（act→观察对 54–62 对全部合并）乐观上界 24–27% 轮数 → 约 165–170 轮 /
  ~22–24M；E1 采用可减少逐卡星级 `read attr`。**若两轮采用为 0 且中位无改善 → 如实报「原语未被自发采用」，
  不归因失败于原语本身**（bench/lane 已证其能力）。
- **kill/处置**：污染 → 该轮指标作废并重跑；服务端中断（524）→ 同会话续跑并标注（沿用 A/B8 处置）；
  两轮无改善且采用 0 → 停，不再盲跑，转为「让原语可发现/默认化」的决策项（提示/默认行为属产品选择）。
