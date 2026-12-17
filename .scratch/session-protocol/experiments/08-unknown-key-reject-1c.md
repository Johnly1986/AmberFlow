# 08 / ADR §3.11 #3 — 未知键默认 `reject` 灰度（1c）预注册 A/B

- **Status: NOT RUN**（未取得任何 A/B 实测数据；本文件只含预注册内容与未跑原因，不编造结果）
- 归属：ticket 08 / ADR-0001 §2「未知键」、§3.11 第 3 项、§7 批 1c
- 记录时间：2026-12-17

## 1. 问题与假设（实现前预注册）

1c 把未知键从「逐 op 忽略/拒绝」改为**默认 `reject`**。`reject` 能抓 typo/拼错字段（fail-closed），
但风险是把合法调用方的额外透传字段挡成 `config_error`，增加重试/自纠正轮数。首轮只对
`explore`、drive 族（`drive`/`driveCommand`/`driveStatus`/`driveClose`；见 §2 名单）与 `act.post`
生效；其余 op 暂缓（保持 1b 忽略）。`open{goal}` 全量透传驱动字段经登记 `unknown: "ignore"`，
不参与拒绝。**本票不宣称任何效率收益**；是否有收益/是否会误伤必须由本实验判定。

**主假设（待证/否证）**：在首轮名单内，拒绝未知键能更早暴露拼写错误、减少「静默忽略后反复重试」；
**否证/回退条件**：若合法调用被 `config_error` 误伤（false positive > 0）、同请求重试轮数上升、
自纠正耗时变长，或错误率无改善，则回退对应/全部 op 到 1b（未知键忽略）。

## 2. 1c 首轮灰度名单与策略（预注册，不得事后悄悄扩围）

| 策略 | 引擎 op | 桥 op | 说明 |
|---|---|---|---|
| `reject` | `explore`, `drive`, `driveCommand`, `driveStatus`, `driveClose` | `explore`, `drive`, `drive_command`, `drive_status`, `drive_close` | 首轮生效；drive 族按 `session-protocol-drive.ts` 的 drive 族规格整体纳入（status/close 无字段，仍抓未知键 typo） |
| `ignore` | `open` | `open` | 已登记合法透传：`open{goal}` 全量驱动字段 + 额外未知字段不拒绝（ADR §2 的显式 ignore） |
| `deferred` | 其余全部 | 其余全部 | 保持 1b 忽略行为；包括 `goto`/`observe`/`read`/`extract`/`signal`/`waitFor`/`snapshot`/`tab`/`act` 顶层/`close`/`mark`/`list` |
| 既有闭集（非 op 级） | `act.post`（顶层 `read|extract`、嵌套 `post.read`、`post.extract`） | 桥读层委托引擎，运行时由引擎拒 | 维持现有闭集与 `allowed`；不误杀合法 `post` 调用；`tab.match` 闭集保持 |
| ignore 之外的合法字段 | `driveCommand.skip`（桥透传、引擎运行时支持） | `drive_command.skip` | 补为引擎规格字段并进入 allow/allowed，避免 1c 误杀合法 `resume{skip:true}` |

- 错误：`code:"config_error"`，`field` 用规范引擎字段路径（如 `drive.foo`、`driveCommand.foo`、
  `driveStatus.foo`、`driveClose.foo`、`explore.foo`，信封 `type`/`op`/`session_id`）；reason 两面同字节
  （`drive has unknown key "foo"` 等，不含面专属 allowed）；`allowed` **只列出错这一面的可用名**
  （引擎含 `type`/`id`，桥含 `op`/`session_id` + 桥原始入参名，不照抄另一面）。桥 `renderSessionResult`
  渲染 `field` 与 `allowed` 行（04 错误对象/渲染保持）。
- 灰度名单与 `reject`/`ignore`/`deferred` 策略由规格逐 op 显式声明；生成器自检强制「首轮外禁止
  reject、只允许 open ignore、allowed 等于该面规则派生名、两面 reason/field 前缀一致」，防止扩围漂移。

## 3. A/B 臂与变量

| 臂 | 未知键策略 | 其它 |
|---|---|---|
| A（1b 基线） | 首轮 op 全部按 1b 忽略（既有 `explore`/`act.post`/`tab.match` 闭集保持） | 两臂完全相同 |
| B（1c） | §2 首轮 `reject` + `ignore`/`deferred` 表 | 两臂完全相同 |

- 只切未知键策略（同一份规格的逐 op 数据，可按 op 单独回退到 `deferred`）；模型/决策源/站点/题面/
  隔离 profile/`$AMBERFLOW_HOME`/evidence/其它默认（`observe.max`、`snapshot` 截图等）两臂一致。
- 同任务同站点、同题面、零额外提示、隔离浏览器 profile 与 evidence；每臂 **3 次**，中位数 + 极差；
  污染轮（读仓库文档/人工干预/未标注中断）作废重跑；保留原始 DSH 会话 `.jsonl` 供
  `tools/walkthrough-cost.ts` 复算；原始错误与纠正序列一并留存。

## 4. 指标

**主指标（预注册）**
- **按 `code` 分类的 `config_error` 率**：总请求/总轮内 `config_error` 占比；同时记录全部错误 code
  分布（`config_error`/`needs_value`/`target_not_found`/…）；`config_error` 内再按 `field` 分为
  `unknown_key`（`drive.*`/`driveCommand.*`/`driveStatus.*`/`driveClose.*`/`explore.*`/`act.post*` 未知键）
  与其它（界/形状/缺值等），并按 op 拆分（`explore`/`drive`/`drive_command`/`drive_status`/`drive_close`/
  `act.post`/其它）。
- **同请求重试轮数**：一次未知键 `config_error` 后，在接下来 N 轮内重复同一/近似同一坏请求的轮数；
  以及「首次报错 → 修正后成功」所需轮数；未纠正即放弃/转人工的计数。
- **自纠正耗时**：从首次未知键 `config_error` 到同一目标下一次合法成功调用的轮数/步数/墙钟时间
  （分别记，避免把模型思考时间误当协议成本）。
- **误伤（false positive）**：合法调用被 1c 拒的条数（尤其 `open{goal}` 全量透传、`drive_command.skip`、
  `act.post` 合法 `read`/`extract`）；预注册阈值 **0**。

**辅指标**
- 总轮数/tokens（`walkthrough-cost` 复算）、成功完成率、放弃率；
- 未知键错误的 `allowed` 是否可照抄（模型是否在下一轮改用 allowed 内的字段/去键）；
- `driveStatus`/`driveClose` 未知键命中数（判断是否值得保留/扩围）；
- 延迟/响应字节（`config_error` 早拒应减少请求往返，但不得以误伤换）。

**因变量边界**：模型可见内容（桥渲染的 `field`/`allowed` 行）与结构化回执分别记；宿主是否把结构化
错误喂进模型须实验时复核（同 05 记录）。

## 5. 判定、扩围与独立回滚

- **保留首轮名单**：误伤=0，未知键错误可快速自纠正（中位重试/耗时下降），且无总轮数/tokens 退化。
- **扩围**：仅当 A/B 或后续走查证实某暂缓 op 有真实 typo 风险且不误伤合法调用时，才把该 op 从
  `deferred` 改 `reject` 并更新生成器首轮名单与预注册记录；**不得凭猜测扩围**。
- **回退**：误伤>0、重试/耗时变差或收益为零 → 把对应 op（或全部首轮 op）的 `unknown` 策略改回
  `"deferred"`（`open` 保持 `"ignore"`），重新生成并重建桥 `lib`；必要时连 `driveCommand.skip` 等字段
  调整一起回滚。回滚只改规格逐 op 策略数据，不触及 1b 错误对象/渲染/05–07 语义；`verify:session-protocol`
  的 255 向量 + 桥测试 + `npm run check` 作为回滚后回归基线。
- **独立回滚到 1b**：1c 的运行时行为集中在 `ProtocolOpSpec.unknown`/`unknownKeys` 数据与解释器
  `unknownKeyError` 一处开关；无引擎/桥 handler 专属分支。将首轮 op 的 `unknown` 设为 `deferred`
  （并令对应 `unknownKeys` 移除）即可回到 1b 忽略语义；生成器自检会要求同步首轮名单（回滚时把
  期望名单改为空或移除对应 op），避免半回滚状态。

## 6. 未跑原因（NOT RUN）

当前环境为离线代码仓库工作区：没有真实站点走查的 DSH 会话/模型 harness，也没有两臂真实会话 `.jsonl`
与错误重试序列可合规复算；**未执行 A/B、未采样、未编造任何数据**。本文件仅作预注册；待具备真实站点
走查条件后按 §3–§5 执行，并把原始会话/复算/误伤清单/扩围或回滚决定追加到本目录。
