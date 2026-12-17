# 会话协议规格：可执行规格 + 引擎/桥双面 adapter（ADR-0001）

> 状态：**已裁决（2026-12-16，经以 driver 走查效率为基线的架构评审修订）；批 1a 已实施（全部 17 引擎/桥 op 接入规格 + 54 参工具 schema 生成）；批 1b 的错误对象形状与模型可见渲染、`wait_for` 540s/看门狗、`extract` 500/分页渲染、`observe.max` 非法值同拒、`snapshot` 缺省截图与 §3.5–§3.10 语义统一（needs_value/tab 本地拒/drive 界与 answer 作用域/open{goal}×idle 0..24h）已实施；批 1c 首轮未知键 `reject` 灰度（首轮覆盖 `explore` 与**整个 drive 族** `drive`/`driveCommand`/`driveStatus`/`driveClose` + `act.post` 顶层/嵌套闭集；其余 op 显式 deferred；open 登记 ignore）已实施；批 2（handoff/after 投影规格）已实施；架构复核修复已实施（桥 act 缺值本地早拒 A 口径、会话路径单源校验、act fallthrough fail-closed、drive 族 `session_id` 口径、`readEngineCall` 清理；文档裁定：1c 覆盖整个 drive 族、`act.post` 闭集由引擎拒绝/桥读层转发；规模拆分：act/drive 分模块、vectors 按族拆、start-rules 抽出、解释器 model+core 同层内联；54 参快照入 `--check`、`allowed` 截断显式标记、`ABSTAIN_REASON_MAX_CHARS` 单源、桥字段前缀不变量、prompt-hit 描述计数保持 warn-only）**。
> 索引：`CHANGELOG.md` D13；MAINLINE §1/§3/§4 已登记。
> 相关：`GLOSSARY.md`（会话协议、协议规格、委托校验器、引擎面、桥面、会话启动选项、闭集、投影规格、三层投影）、
> `docs/MAINLINE.md` §3/§4、`docs/INTERACTIVE_SESSION.md`、`docs/AGENT_INTERFACE.md`、`docs/MAIN_DRIVER_IMPLEMENTATION_PLAN.md`。

## 背景

会话面（`amber session` 的 JSONL 请求线 + `amberflow_session` 工具面）的闭集与界已有一张数据表
（`src/support/session-contract.ts`），但**逐 op 的字段/缺省/条件/错误语义**仍是引擎面与桥面各自手写，
再有生成器扫源码文本做交叉校验。结果是：

- 同一事实多处声明：`read.what` 在表、引擎 `doRead`、`session-act-post` 各一份；`onAmbiguous`/`scroll.to`/
  `tab.action`/`wait` 界/`drive` 子界在引擎侧是手写字面量；桥侧另有一份。生成器只交叉校验其中一部分。
- 两面行为已分叉：`wait_for` 上限 120s（桥钳制）vs 600s（引擎）；`extract.max_items` 缺省 20（桥）vs 500（引擎）；
  `observe.max` 桥缺省 60 静默钳制 vs 引擎缺省 120 且非法拒绝；`snapshot` 截图缺省桥 false vs 引擎 true；
  `act` fill/select 缺值桥 `config_error` vs 引擎 `needs_value`；`tab.match` 空/缺桥放行 vs 引擎拒；
  `drive`/`drive_command` 的作用域与长度界是桥的子集。同一坏请求两面给出的 reason 也不同。
- 响应投影（`handoff` / `after`）同一份有界事实实现三遍（producer / 引擎 / 桥），再用生成器扫源码文本钉住；
  桥 `driveHandoff` 还有 4 个手写 cap 数字，`after` 子键不在任何表里。
- 桥包 `rootDir=src` 不能 import 仓库 `src`，所以闭集/常量只能经 `tools/session-contract-gen.ts` 的生成物进桥。

这些漂移无法靠继续加交叉校验消灭：**同一事实有两个实现，就必然需要证明它们一致**。决定改为一份可执行规格，
让两面成为它的两个 adapter。

## 决定

### 1. 协议规格成为唯一实现源（L0）

- `src/support/session-contract.ts` **仍是数据叶子**（闭集、数值界、cap 表、ElementView 合同、idle/concurrency/
  watchdog）：既有导出保留；按本 ADR 的统一行为更新冲突值（如 `SESSION_TIMEOUTS.waitMaxMs` 540s）、补上缺失的
  协议界（`observe.max`、`extract.maxItems/offset`、`waitFor.pollMs`、`extend_steps`、`open/goto.timeoutMs`、
  `navProbeMs`、`snapshot.poolMax` 等）；「本模块只放数据」纪律**不变**。
- `src/support/session-protocol.ts`：**协议规格的声明式结构 + 入口**——17 个引擎请求类型（`open/goto/observe/
  explore/act/read/extract/signal/waitFor/snapshot/mark/tab/drive/driveCommand/driveStatus/driveClose/close`）与
  17 个桥 op（含 `list`）的字段/类型/必填/缺省/闭集/范围/未知键策略/条件规则/错误模板；**会话启动选项**
  （`open` 的 headful/window/hosts/target_resolution/idle_timeout_ms + `amber session` 对应旗标，按 CLI 口径）；
  委托校验器名；桥工具参数表与描述元数据。数据值引用 `session-contract.ts`，不重复写常量。规格数据按 op 族拆分：
  `session-protocol-start-rules.ts`（共享 reason 模板 + open/observe/goto/close/list/启动选项等基础规则构建器）、
  `session-protocol-act.ts`（act 规格）、`session-protocol-drive.ts`（drive 族 + open{goal} 的 drive 字段透传）、
  `session-protocol-open.ts`（open 共享辅助规则）与 `session-tool-parameters.ts`（54 参工具参数元数据）同层承载；
  `SESSION_PROTOCOL` 顶层导出/入口不变。
- `src/support/session-protocol-interpreter-model.ts` + `src/support/session-protocol-interpreter.ts`：**零依赖纯解释器**
  （无外部 import、无 I/O、无环境读取）：model 承载类型与错误边界（`PROTOCOL_ERROR_LIMITS`/`boundProtocol*`/
  `shapeProtocolError`），core 承载规则求值、缺省物化、钳制 vs 拒绝、未知键策略、错误模板渲染、桥↔引擎字段名映射、
  启动选项规则。core 只允许 import 白名单相对源 `./session-protocol-interpreter-model.ts`；生成器经
  `tools/session-protocol-inline.ts` 按 **model → core** 顺序剥离白名单 import 并内联成单文件逐字嵌入，
  `--check` 自检两源零外部依赖/TS 语法/只允许白名单相对 import，且内联产物不得残留 `import`/`require`/`process`；
  解释器按桥 tsconfig 的更严选项（`noUncheckedIndexedAccess` / `exactOptionalPropertyTypes`）编写，生成物过
  `bridge:typecheck`。未来继续拆解释器须在白名单登记新同层零依赖源并保持内联顺序（model 在前、依赖方在后）；
  单文件目标 ≤750 行，超线按规则族继续拆。
- `src/support/session-protocol-vectors.ts`：**共享向量入口**（合法/非法请求 → 期望 `(ok, code, reason, field,
  allowed, details)` / 期望 `wire`/`fields`/`local`/`start`/`delegate`）——两面测试的同一份 oracle；
  向量按 op 族/批次拆在 `session-protocol-vectors-{engine,bridge,cli,ops,errors,unknown}.ts`，入口按原顺序汇总导出
  `SESSION_PROTOCOL_VECTORS`，生成器与 digest 仍覆盖完整向量。
- 六个**委托校验器**留在引擎（`signal` 语言、`extract.fields` 的 `selector@attr` + `@attr` 白名单、
  `drive.intent`、`drive.policy`、`drive.row_facts`、`drive.expect_arrival`）：规格按名引用；引擎 adapter 注入
  实现；桥面只验协议层类型并转发（`delegates: enforce | defer`）。
- **不在规格里**：驾驶状态机/首段 goal/终态、`tab` 匹配基数、信封外 host、页面可达性、`open{goal}` 带死会话的收尾、
  响应投影（批 2 的 `handoff`/`after` 除外）、`amberflow_inspect` 等其它工具面。

### 2. 两个面是规格的 adapter

- **引擎面**：`src/app/session-protocol-engine.ts`（新 L5）登记 6 个委托校验器并导出 `readEngineCall(raw)`
  → `ProtocolRead<EngineRequest>`（17 op 判别联合；`fields` 是**有效视图**：缺省已物化、钳制已做，handler
  直接读字段、不再自查协议形状/缺省）。`readEngineCall` 无第二参数；`driveStartProblem`/`driveCommandProblem`
  仅为非会话调用方（verify-pilot / prompt-hit）的薄包装，内部直接调同一规格，不保留并行字段规则。`SessionRuntime.handleLine` 的 line 长度/坏 JSON/
  非对象仍是传输层错误；`type` 闭集、逐 op 形状、`needs_value`、`allowed` 等由规格给出。
- **桥面**：`integrations/dsh-bridge/src/session.ts` 的 `handle` 调生成物的 `readBridgeCall(args,
  { deploymentHeadful? })` → `ProtocolRead<BridgeCall>`（`{kind:"open", request, start, record, delegate}` |
  `{kind:"list"}` | `{kind:"forward", op, wire, fields, local}`）。逐 op 方法只做「`this.request(state,
  call.wire)` + 既有响应投影/编排」；桥自己的 `save` 翻页、`format:"tree"`、`attachSessionScreenshot`、
  spawn/reaper/watchdog/证据目录仍留在桥。
  - `wire` 保持**稀疏**（只含调用方显式给出的字段按引擎名投影 + `type`），不改写既有未给字段的请求线；
    `fields` 是物化缺省后的有效视图（供桥侧投影，如 `observe.max` 用于 `projectElementViews`）。
    **消费纪律**：`fields` 只供投影/编排读，`wire` 只供下发；不得从 `wire` 反推有效值，也不得把 `fields` 当请求体。
  - `open{goal}`：`goal` 在场时 drive 字段同为 `open` 作用域，`delegate` 返回已校验的 `DriveRequest`；
    `goal` 缺席而带 drive 字段 → 拒绝（不静默忽略）。
- **CLI 启动选项**：`src/cli/commands/session.ts` 解析旗标后调 `readStartOptions("cli", raw, { deploymentHeadful })`；
  失败仍是 `usageError`（exit 2）；桥 `open` 在 `readBridgeCall` 内走同一份规则。
- **工具 schema**：`integrations/dsh-bridge/src/index.ts` 的 `amberflow_session` 54 个参数集**冻结不变**；
  `parameters` 换成生成物 `BRIDGE_SESSION_TOOL_PARAMETERS`（enum/范围/`oneOf`/描述由规格投影）；`op`/`session_id`
  仍是信封参数。
- **错误对象**：`SessionProtocolError { code: "config_error" | "needs_value"; reason; field; details?; allowed? }`。
  - `field` = 引擎规范路径（如 `act.post.extract.maxItems`、`drive.max_steps`、`tab.match`、`open.window`；
    信封为 `type`/`op`/`session_id`）。
  - `allowed` = 闭集/未知 op/未知键的允许值（字符串闭集；未知键列**出错这一面**自己的可用名，否则不可照抄）。
  - `details` = 有界机器事实：`got/min/max`、`problems`、`needs_value` 的 `op/target/executed`、站点键
    （如 `allowed_value_shapes`）等；不放无界原对象。**`allowed` 截断必须显式可见**：`shapeProtocolError`
    裁掉列表尾部时追加 `details.allowed_truncated:true`，桥渲染独立一行 `allowed_truncated: true`（`allowed:`
    行仍 ≤200 字符）；未超限不出现该键/行。
  - 旧顶层 `allowed_types`/`allowed_ops`/`allowed_modes`/`allowed_cmds`/`allowed_value_shapes`/`problems`/
    `needs_value` 顶层 `op/target/executed` 退役（收进 `allowed`/`details`）；`verify-session-drive:293` 等少量
    断言与渲染/文档同步改。
  - **共享字段的协议错误两面同字节**（同一模板 + 同一规范路径 + 同一 `got` 渲染）；信封错误、未知键的
    `allowed`、桥面专属规则（http(s) URL、启动选项、`format`/`save`/`record`）按面列该面事实。
  - **模型可见面必须同批收口**：桥 `renderSessionResult` 的 `!ok` 分支现只渲染 `code`/`reason`/`problems`，
    `allowed_*` 从未渲染。本批需渲染 `field`、`allowed`（若有）与 `details.problems`（保持现有逐字段 `problems`
    行），`details.needs_value`（op/target/executed）渲染为一行；`allowed` 限长 ≤200 字符，`details` 有界。否则
    形状统一对模型可见面零收益，且把 `problems` 挪进 `details` 是净损失。
  - **缺值语义（复核最终裁定）**：`needs_value` 只用于 `act` 的 `fill`/`select` 缺 `value`；`set_range` 缺值
    是 `config_error`（`details.allowed_value_shapes`）。**桥面对这两种缺值都在本地早拒**（A 口径：在
    `readBridgeCall` 阶段按桥旧优先级 `act_op→target→value→selector/on_ambiguous` 拒绝，不发出引擎请求、
    不 spawn/不动作；响应外壳同桥本地协议拒——只含 `{ok:false, op:"act", code, reason, field, details?}`，
    不携带引擎运行时顶层的 `op/target/executed`）。引擎面对同一坏请求仍由运行时返回 `needs_value`
    （引擎响应另带顶层 `op/target/executed`）并保留既有记账（`actionCount`/record hints）；两面共享字段
    `code/reason/field/details` 逐字节一致。边界：桥只在 `value === undefined` 时本地缺值；`set_range` 值
    存在但形状非法与 `value:null` 仍按旧桥行为转发引擎（由引擎 `set_range` 校验），`value:null` 不算缺值。
- **未知键**：默认 **`reject`**（所有 op；`allowed` 列该面可用字段），fail-closed、抓 typo；迁移期只对经 A/B
  证实会被合法调用方踩到的 op 显式登记 `unknown: "ignore"`。**分阶段**：默认 `reject` 放 1c（可独立回滚），
  1a/1b 保持逐 op 忽略语义；**1c 首轮 `reject` 覆盖 `explore` 与整个 drive 族**（引擎 `drive`/`driveCommand`/
  `driveStatus`/`driveClose`，桥 `drive`/`drive_command`/`drive_status`/`drive_close`；status/close 虽无字段，
  仍抓未知键 typo）以及 **`act.post` 顶层/嵌套闭集**；其余 op 暂缓；经 A/B 证实会被合法调用方踩到的
  （如 `open{goal}` 全量透传驱动字段的调用）登记 `ignore`；并预注册 `config_error` 率与重试轮数（见 §3.11）。
  名单与 `.scratch/session-protocol/experiments/08-unknown-key-reject-1c.md` 一致。
  - **`ignore` vs `deferred`**：二者在当前解释器中**运行时完全等价**（都忽略未知键）；`deferred` 仅作 1c 灰度
    审计元数据（记录「首轮暂缓扩围的 op」名单），不是另一种运行时语义，未来是否扩围另行决定。解释器
    `unknownKeyError` 只在 `reject` 时生成错误，注释与生成器/本 ADR 同步说明这一点。
  - **`act.post` 顶层/嵌套闭集**：`read|extract` 顶层键与 `post.read`/`post.extract` 子键闭集由**引擎规格**
    在动作执行前拒绝（`config_error`，`field:"act.post..."`、`allowed` 列该 subnet）；**桥读层只验 `post` 是
    boolean 或对象并转发**（不是桥本地早拒），引擎错误原样透传。`act` **顶层**其它未知键仍 `deferred`（忽略）。
    这不与桥本地早拒（`fill/select/set_range` 缺值、`act.selector` 面绑定、`target`/`on_ambiguous` 等桥面
    显式登记规则）矛盾：本地早拒只覆盖规格中为桥面显式登记、且在动作前必须零往返的形状规则；`post` 闭集
    按引擎面事实保留。

### 3. 统一语义（以引擎为准，显式面绑定除外）

已确认的清单（每项都改桥；除注明外 `bridge:test` 断言与文档同步）。按 §7 的批次，**1a 先让规格精确复现两面
现状（行为与字节不变），1b 才执行本节的语义统一**；涉及缺省值/回执体积的项先跑 §3.11 的预注册实验。

1. `wait_for.timeout_ms`：桥 120s 上限 → 引擎 `intIn` 静默钳制、缺省 15000，**上限统一为 540_000**（引擎现接受
   0..600_000，与静默看门狗 `SESSION_WATCHDOG.engineSilentMs = 600_000` 同刻竞态：`doWaitFor` 在 `await` 期间
   不向 stdout 写任何行，桥 `onLine` 只在收到行时复位看门狗，600s 等待会被判 `engine_unresponsive` 并杀会话）；
   `SESSION_TIMEOUTS.waitMaxMs` 设为 540_000，两面都读它。**不变量 `waitMaxMs < engineSilentMs`**（余量 ≥60s）由
   `--check` 断言，lane 加「等待到上限不误杀」正反例。若产品坚持 600s，则改为等待期间向 stdout 发进度行
   （间隔 < `engineSilentMs`；桥任意行复位看门狗）替代收窄。
2. `extract.max_items`：桥缺省 20/钳 1..20 → 引擎缺省 500/钳 1..500；**去掉桥结构化回执 `rows` 的 20 行硬切**
   （`count` 与 `rows.length` 一致；模型可见文本仍按 `EXTRACT_DISPLAY=20` 显示前 20 行，要更多用 `offset`/`save`；
   `act.post.extract` 的 `after.extract` 20 行属批 2 投影，不动）。**同批修渲染口径**：桥 `renderSessionResult`
   的 `more = total − offset − rows.length`；`rows` 全量 500 回传时 `more=0`，`… +N more` 与分页指引消失、指引
   还会指向 `offset + rows.length`（跳过未显示的 480 行）。统一按**已显示行数**算：`shown = min(rows.length,
   EXTRACT_DISPLAY)`，`more = max(0, total − offset − shown)`，下一页 `offset = offset + shown`；保留
   `total`/`has_more`。A/B 的因变量是模型可见内容（宿主不把结构化 `rows` 喂给模型时，500 行只是回执体积成本）。
3. `observe.max`：**非法值**统一为引擎行为——整数 1..200，非整数/越界 `config_error`（桥现为静默钳制/回退 60）；
   **缺省值保留桥面 60、引擎 120 的显式面绑定**（`observe.max` 直接决定回执体积：§24.1 成本模型中内容项占 ~80%
   且逐轮重读，桥 60→120 是无轮数收益证据的纯体积回归）。规格以 `faceDefaults` 显式登记这一例外（见 §3.11
   第 1 项）；实验证成前不统一缺省。`amberflow_inspect` 缺省 60 保留。
4. `snapshot.screenshot`：桥缺省不截图 → 引擎缺省截图（`!== false`）；有 attachments 时由 `attachSessionScreenshot`
   自动附图（image block），否则仅落盘 + 回执带 `screenshot_file`。作废 `MAIN_DRIVER_IMPLEMENTATION_PLAN` 中
   「不做默认截图」的旧决定（当时理由是 attachments 未在桥测通 + 收益待 A/B）。**效率预期≈0**：A/B6/A/B8 中
   agent 已 96–100% 显式传 `screenshot:true`，缺省化只省一次显式传参；单图约 0.6–0.9k tokens/步，非视觉用途的
   `snapshot` 也会付图 token。作为否证项预注册 A/B（§3.11 第 4 项），证成前不计入效率收益；`screenshot:false`
   逃生口保留。
5. `act` 的 `fill/select` 缺 `value`：两面统一 `needs_value`（`details.needs_value` 渲染为一行）；复核最终裁定
   **桥面本地早拒**——在发出引擎请求/动作前按 A 口径拒绝（无引擎往返，响应不含引擎顶层 `op/target/executed`），
   引擎面对同一坏请求仍由运行时返回 `needs_value`（带引擎顶层键）并保留既有记账（`actionCount += 1`/record
   hints；见 Consequences 迁移风险②）。`set_range` 缺值仍 `config_error`（`details.allowed_value_shapes`），桥面
   同样本地早拒；`set_range` 值存在但形状非法与 `value:null` 仍按旧桥行为转发引擎。
6. `tab`：空/缺 `match` 的 switch 也在桥本地由规格先拒；`match` 形状/键闭集两面同文案（`tab.match …`）；0/多匹配
   仍是引擎语义。
7. `drive`/`drive_command`：桥补齐与引擎一致的长度界（`consult_id` ≤200、`reason` ≤300、`note` ≤300、`value` 类型、
   `extend_steps` 1..200 等）；**`answer` 仅允许随 `cmd=answer` 出现是新增 fail-closed 规则（不是「与引擎一致」）**：
   引擎现只在 `cmd === "answer"` 分支校验 `answer`/`consult_id`/`reason`，而 `driveCommandLine` 白名单对任意 cmd
   透传 `answer`（`session-runtime-contract.ts` 的 `driveCommandLine`）——本批两面同拒并加向量。`explore` 未知键、
   `post` 内层、`tab.match` 等按规格同拒。
8. 桥 `open` 启动选项按 CLI 收口：`idle_timeout_ms` 整数 0..24h（0=不限；旧桥「0 或 ≥1000、无上限」退役）；
   `window` 需有效有头（显式 `headful` 或部署 `Config.headful`）；`target_resolution` ∈ {off, declared}；
   `hosts` 非空字符串数组、归一化以 CLI 为准。
9. 协议字段 reason 用引擎规范字段名（`tab.action`、`drive.max_steps`、`act.post`、`read.what`…），两面同字节；
   桥入参名只做映射（`tab_action→action`、`act_op→op`、`on_ambiguous→onAmbiguous`、`max_items→maxItems`、
   `wait_settled→waitSettled`、`include_hidden→includeHidden`、`include_structure→includeStructure`、
   `timeout_ms→timeoutMs`（仅 `wait_for`）、`idle_timeout_ms→idleTimeoutMs`、`target_resolution→targetResolution`）。
10. **保留为桥工具面规则**：`open`/`goto` 的 http(s) URL 校验（引擎面仍只验非空）；桥工具参数集不变
    （不新增 `wait_for.poll_ms`、`observe.include_frames`、`goto`/`open` 的 `timeout_ms`、`open.on_ambiguous`；
    引擎 `open/goto.timeoutMs`、`observe.includeFrames`、`snapshot.poolMax`、`act.rows` 等为引擎面字段）。
    **桥面既有的本地拒绝必须在规格里按面显式登记、不得在「统一」中丢失**（引擎面没有等价拒绝）：`idle_timeout_ms`
    仅 `open`、`timeout_ms` 仅 `wait_for`、`act.selector` 仅 `act_op:"scroll"`、`drive` 不接受 `timeout_ms`；
    reason 与现状同文（这些是面绑定条件规则，不是未知键规则）。

**§3.11 效率证据与预注册实验**

缺省值/上限/拒绝策略的改动会改模型可见回执与往返轮数；以下四项在实施批次（1b/1c）前挂
`docs/MAIN_DRIVER_IMPLEMENTATION_PLAN.md` 的走查成本实验体系（§26 起的预注册 A/B 体例；同题面、同隔离、
`tools/walkthrough-cost.ts` 复算），**不得只凭代码推断宣称效率收益**：

1. `observe.max` 缺省 60 vs 120：主指标 tokens/轮数；辅指标 admitted 行 >60 的页面占比、回执字节；实验前桥面
   保持 60（§3.3 显式面绑定）。
2. `extract.max_items` 缺省 20 vs 500：翻页/`save` 轮数、模型可见文本行数、结构化 `rows` 回执字节与落盘；
   因变量限定为模型可见内容（宿主不把结构化 `values` 喂进模型时，增大的 `rows` 不构成收益）。
3. 未知键默认 `reject`：按 `code` 分类的 `config_error` 率、同请求重试轮数、自纠正耗时；灰度 op 名单见 §2。
4. `snapshot` 缺省截图：否证项——A/B6/A/B8 中 agent 已 96–100% 显式 `screenshot:true`，预期轮数收益≈0；若无收益
   或非视觉 snapshot 的多模态 token 成本显著，则回退为缺省不截图（显式 `screenshot:true`）。

**复核补充（缺值早拒的裁定与证据边界）**：`act` 的 `fill`/`select` 缺 `value` 与 `set_range` 缺 `value` 改回
**桥本地早拒**（A 口径：fill/select `needs_value`、set_range 缺值 `config_error`+`details.allowed_value_shapes`；
无引擎往返、不含引擎响应顶层 `op/target/executed`，共享字段与引擎运行时同字节）是 §3 第 5 项的最终语义；
复用的是既有「桥本地早拒确定变好」判断，不新增 A/B 项，也不宣称额外效率收益。引擎侧缺值记账按迁移风险②
保持现状；`act.post` 顶层/嵌套闭集由引擎拒绝、桥读层转发（§2 未知键条），不属桥本地早拒。

**净影响判断**（评审基线：driver 走查效率）：确定变好 = 桥本地早拒（§3 第 5 项 `act` 缺值、§3.6 `tab.match`、
§3.7 `answer`/长度界等新增早拒）与 `drive` 族界补齐（少「静默丢弃后重试」）；需 A/B = §3.11 四项；纯一致性投入 =
1a 规格化本身（不直接降轮数/token，它消除两面持续漂移；效率收益来自 1b/1c 的行为统一）。

### 4. 接口形态（design-it-twice 结论）

- 入口（源 module 的 interface）：`readEngineRequest(raw, { delegates, defaults? })`（L0，委托端口显式注入）、
  `readBridgeCall(raw, ctx?)`、`readStartOptions(face, raw, ctx?, only?)`、`verifyProtocolVectors(vectors, face, read)`；
  L5 `readEngineCall(raw)` 是引擎 handler 的日常入口。结果 `ProtocolRead<T> = { ok: true; value }
  | { ok: false; error: SessionProtocolError }`；`T` 是 `EngineRequest`（17 op 判别联合，有效视图）或
  `BridgeCall`（`open`/`list`/`forward` 判别联合）。`only` 是分段取字段的可选过滤（CLI 保持旧校验顺序用；仍是同一份
  规格规则，不是第二套校验）。
- **生成物只发布桥面 port**：`readBridgeCall` + 规格数据 + 向量 + `BRIDGE_SESSION_TOOL_PARAMETERS` +
  `BRIDGE_SESSION_PROTOCOL_DIGEST`（不发布 `readEngineRequest`/`readEngineCall` 与委托端口）；逐字嵌入的解释器
  自带的运行期出口 `PROTOCOL_INTERPRETER` 随源导出（桥只消费 `readBridgeCall`）。
- `EngineRequest`/`BridgeCall` 类型化保留；`--check` 用 TS AST 对账规格字段名 ↔ 接口字段名。**类型对账不得阻塞
  批 1**：若不接受该对账成本，可退化为 `fields: Record<string, unknown>`（接口其余不变），共享向量与 `wire` 行为
  不受影响，typed 对账后补。
- `bridge:drift`：生成物内函数导出此前被 `comparable` 跳过；新增 `DIGEST`（覆盖解释器源码 + 规范规格 JSON）+
  行为探针（用向量对跑 `src` 与 `lib` 的 `readBridgeCall`）补洞。

### 5. 跨包投影与守卫

`tools/session-contract-gen.ts --write/--check` 新增投影：**零依赖解释器两源（`session-protocol-interpreter-model.ts`
→ `session-protocol-interpreter.ts`）经 `tools/session-protocol-inline.ts` 内联 + 解析后的规格/向量/工具参数规范
JSON + digest** → `integrations/dsh-bridge/src/session-protocol.generated.ts`（零 import）。内联只剥离白名单相对
import（唯一允许：core 的 `./session-protocol-interpreter-model.ts`），再按 model→core 拼接；`--check`（在
`npm run check` 链）整文件字节比较 + 自检（op 双射、字段/条件/委托/启动选项/工具参数键集与 54 参冻结清单、
向量结构、旧 `session-contract` 导出对账；**两源零外部依赖/TS 语法/只允许白名单相对 import + 内联产物不得
残留 `import`/`require`/`process`**）。
**54 参快照自证**：`integrations/dsh-bridge/test/session-tool-parameters.snapshot.json` 是 1a 前 HEAD
`amberflow_session` inline schema 的 54 参冻结值；与 HEAD 参数逐项比对：54 键与键序一致，**仅 `answer` 与
`idle_timeout_ms` 两条描述**按 07 语义更新（`answer` 增 `(only with cmd=answer)`；`idle_timeout_ms` 从
「0 或 ≥1000/无上限」改为 0..24h、非整数/越界拒），其余 52 条描述逐字节不变。比较已纳入生成器 `--check`
（不只 `bridge:test`）；后续任何描述/schema 变化须评审后显式更新快照。
部署流程：改源 → `npm run session-contract:gen` → `cd integrations/dsh-bridge && npm run build`；`bridge:drift`
拦漏 build。**`bridge:drift` 现于 `lib/` 未构建时整条 `exit 0`（跳过期检查），新 digest/探针不得继承该跳过**：
行为探针放 `--check`/独立离线 lane（无 `lib/` 时跑源侧对账），`lib/` 存在时才跑编译产物探针；`bridge:typecheck`
进 `check`（或在 `--check` 内对嵌入解释器做同一套严格选项自检——桥 tsconfig 的 `noUncheckedIndexedAccess` /
`exactOptionalPropertyTypes` 比根 tsconfig 严，根 `typecheck` 不覆盖嵌入源码）。
**规模**：`session-contract.ts` 现 735 行且不在 `maintain` 基线，补界后若超 800 行须拆分（数值界表按域拆到同层
叶子并 re-export，导出面不变）；`session-protocol.ts` 若超 800 行按 op 族拆同层数据模块；`verify:import-graph` 防
L0 值环。

**批 2 实施形态**：`handoff` 规格/projector 在 `src/support/session-projection.ts`，`after` 规格/projector 在同层
`session-projection-after.ts`（均零依赖、无 I/O，逐字嵌入桥生成物）；桥投影生成物为
`integrations/dsh-bridge/src/session-projection.generated.ts`（两源 + `BRIDGE_SESSION_PROJECTION_SPEC` + digest，
`--check` 字节比较；`bridge:drift` 增 digest/spec 与源↔生成物行为探针）。两块保留 producer/engine/bridge 三层 cap
语义与既有回执字节；引擎/桥既有行为差异在规格里按 face 维度显式保留并逐条记录于工单 10（未静默修复）；其余 11 块
证据与 ElementView 不随批 2 迁移。桥不再有 `driveHandoff`/`afterEvidence`/`postReadEvidence`/`postExtractEvidence`
的逐字段复制与手写 cap 数字，生成器对这两块的源码文本扫描已删除（行为断言保留）。

### 6. 测试面

- 共享向量 → `bridge:test`（门禁；桥面向量 + fake-engine 端到端断言 `wire`/拒绝 reason 字节/54 参快照）。
- 新纯离线 lane `tools/verify-session-protocol.ts`（挂 `verify:lanes`，无浏览器/网络/模型）：引擎 adapter + 真实
  委托校验器跑向量；源 ↔ 生成物 spec/向量/参数表/digest 对账；两面共享字段 reason 字节相等；`SessionRuntime`
  无浏览器坏请求（未知 type、`needs_value`、drive 族 `session_id` 等）。
- **新增行为断言**：`wait_for` 长等不触发 `engine_unresponsive`（上限 540s 与看门狗 600s 的正反例）；`extract`
  `rows.length > EXTRACT_DISPLAY` 时 `… +N more` 与下一页 offset 正确；错误对象经桥渲染出现 `field`/`allowed`/
  `details.problems`/`details.needs_value`；未知键灰度名单逐 op 的 `reject`/`ignore`；桥面本地拒绝 reason 同文。
- **门禁加严**：`bridge:drift` 行为探针不因 `lib/` 未构建而跳过（见 §5）；`bridge:typecheck` 进 `check`。
- **复核自检加严**：`session-contract-gen --check` 纳入 54 参快照比较；生成器断言所有非 open/list 桥 op 的
  `spec.fieldPrefix === bridge canonicalOp` 且显式 `errorField` 落在该前缀下（保证桥 handle 的「会话查找先于
  字段错」`startsWith` 判定不因未来改名静默跳过；lane 独立复算）；`allowed` 超 200 截断时
  `shapeProtocolError` 追加 `details.allowed_truncated:true`，桥渲染 `allowed_truncated: true` 行且 `allowed:`
  行仍 ≤200（未超限不出现，lane/bridge:test 有超限断言）；`ABSTAIN_REASON_MAX_CHARS` 单源在
  `session-projection.ts`，`session-contract.ts` 仅 re-export 为 `PILOT_ABSTAIN_REASON_MAX_CHARS`（生成器只断言
  闭集最长/三层 cap 与该单源一致）；`session-projection-after.ts` 的引擎 read/extract 直通前提（`runActPost`
  已投影、不二次重算）由源注释 + lane 逐字节断言钉住；桥 `goto`/`observe` 删除 `call.wire === undefined`
  死分支（forward wire 恒有）。
- **`prompt-hit` 描述计数定位**：`bridge_desc` 组保持 **warn-only**（只观测、不阻断退出码；本轮评审决定不改成
  fail）：扫桥手写/生成描述的条数、长度预算、`amber <cmd>` 死链、站点/业务专名；条数相对基线漂移只 warn（新增/
  删除描述需重审长度预算）。理由是桥描述正常演进不应阻断 PR，但长度/死链/专名需可见；若未来升级为 fail，须先
  单独评审并处理基线与新增描述的评审流程。详见 `tools/prompt-hit.ts` 该组注释。
- 现有 `verify:session-drive` / `verify:act-post` / `verify:session-range` / `verify:ctx-validate` 保留端到端与旧行为
  回归；坏参数断言可缩/迁移（`allowed_types` → `allowed` 等）。

### 7. 交付批次

- **批 1a（等价重构，行为字节不变）**：请求协议 + 启动选项的规格/解释器/生成物 + 引擎/桥/CLI adapter + 工具 schema +
  向量/两条测试面 + 文档同步 + MAINLINE §3/§4 落地；**缺省/钳制/错误形状/未知键语义全部沿用两面现状**（规格以
  过渡期面绑定逐项显式列出，1b 删除），`wire` 与回执逐字节不变。目的：先让规格接管而不引入行为变化。**首批
  与读取/观察面（observe/open/goto/close/list、read/extract/signal/wait_for/explore/snapshot/mark/tab + open
  启动选项）与 act/drive 族、54 参工具 schema 均已实施；`open{goal}` 无 goal 带驱动字段的拒绝等语义统一留 1b/07。**
- **批 1b（统一语义 + 错误形状）**：§3 统一清单（含 wait/看门狗耦合与 extract 渲染修正、observe 保留缺省 60 的
  显式面绑定）+ 错误对象 `{code, reason, field, details?, allowed?}` + 桥 `renderSessionResult` 的 `!ok` 渲染同步 +
  §3.11 的 1/2/4 号预注册 A/B（负结果按 §3.11 回退）；`unknown` 语义仍沿用 1a。**已实施**（A/B 记录 NOT RUN）。
- **批 1c（未知键拒绝）**：默认 `reject` + 逐 op `ignore` 灰度名单（首轮生效 `explore` + **整个 drive 族**：
  引擎 `drive`/`driveCommand`/`driveStatus`/`driveClose` 与桥 `drive`/`drive_command`/`drive_status`/`drive_close`
  + `act.post` 顶层/嵌套闭集；其余 op 暂缓）+ §3.11 的 3 号预注册 A/B；可独立回滚到 1b。`ignore` 与 `deferred`
  运行时等价，`deferred` 仅作灰度审计元数据（见 §2）。**首轮已实施**（名单/回滚记录见
  `.scratch/session-protocol/experiments/08-unknown-key-reject-1c.md`、A/B 记录 NOT RUN；“1c 覆盖整个 drive 族、
  `act.post` 由引擎拒绝/桥读层转发”已在 §2 与本条写定；`act.post` 不属桥本地早拒）。
- **批 2**：`handoff` + `after` 投影规格：新 `src/support/session-projection.ts`（声明式投影规格 + 共用 projector，
  解释器/规格同样投影进桥）；**保留 producer/engine/bridge 三层 cap 语义**（行为字节不变）；`SESSION_HANDOFF_CAP_TABLE`
  与 `SESSION_EVIDENCE_CAP_TABLE.after` 的 cap 行迁入/由规格派生，旧表其余 11 块留待后续；删桥 `driveHandoff`/
  `afterEvidence`/`postReadEvidence`/`postExtractEvidence` 的逐字段复制与 4 个手写数字（3/5/24/40）；删生成器
  `checkHandoffProjection`/`checkEvidenceProjections` 对这两块的源码文本扫描（保留行为断言）。
  **已实施**：after 规格同层拆到 `session-projection-after.ts`；桥生成物 `session-projection.generated.ts`；
  两块既有行为差异逐条记录在工单 10（按 face 显式保留，未改字节）。引擎面 `after.read`/`after.extract` 为
  `{...value}` 直通，前提是 `runActPost` 已用子 projector 投影（不得二次重算覆盖 `value_truncated`/`rows_truncated`
  等事实）；源注释 + lane 直通断言已钉住。
- **复核修复（批 A/B，已实施）**：M1 桥 act 缺值改回本地早拒 A 口径（fill/select `needs_value`、set_range 缺值
  `config_error`；共享字段与引擎运行时同字节、无引擎往返；引擎向量与记账不变）；M2 删除 `session-driver` 对
  `driveStartProblem`/`driveCommandProblem` 的调用与 `runActPost` 的 `parseActPost` 二次解析（协议字段错误统一
  走 `handleLine` 的 `engineErrorShape`，状态机错误保留旧 `{ok:false,session_id,code,reason}` 字节；非会话调用方
  薄包装；绕过规格的 `runActPost` 直接调用显式抛错不静默丢块）；M3 引擎 act fallthrough 结构性 fail-closed
  （`doAct`/`doActScroll` 在动作前拦规格拒绝，保留 1a 副作用时序与旧错误字节/合并行为）+ 597 组合双向等价枚举；
  M7 drive 族协议错误 `session_id` 口径注释+断言（drive/driveCommand 带、driveStatus/driveClose 不带）；M8
  `readEngineCall` 删除未使用 `_opts`。文档裁定与规模/自检项见 §2/§5/§6 及工单 07/08/09/10。
  **门禁补洞**：`consult` 证据块纳入 `EVIDENCE_PROJECTIONS` 白名单 ↔ 桥投影源码双向校验（桥 `driveConsult`
  改 `out[...]` 顶层赋值以纳入扫描面；负向自测确认「表多登记/桥少发」判红；13 块证据全部纳入校验，
  `after` 由批 2 投影规格断言覆盖）。
- **不在本次**：其余响应证据块（scroll/range/ambiguity/…）与 ElementView 的规格化、`amberflow_run` 等其它工具
  入参、桥工具参数集增删、委托校验器搬进 L0/生成物、`ctx` 三面统一。

## Considered Options

- **只做数据表 + 生成器交叉校验（不建可执行规格）**：不动现有两面手写校验，只扩表与交叉校验。放弃——漂移的
  根因是两个实现，交叉校验只是把发现推迟到门禁；行为分叉（缺省/钳制/错误码）不会被消除。
- **只做 §3 行为统一 + 继续扩表交叉校验（不建可执行规格）**：能更快拿到 §3 的走查效率收益（桥本地早拒、界补齐、
  渲染修正），不引入解释器/生成物。放弃——行为统一照做（1b/1c），但它不解决「同一事实两面各写一份、验证靠扫源码
  文本」的根因；每加一条统一项仍要在两面各写一遍并再补一条交叉校验，验证成本随规则数增长。1a 等价重构把风险与
  收益分开，不阻塞 1b。
- **桥不校验、引擎唯一裁决**：桥只映射转发，请求形状交引擎。放弃——启动选项必须在 spawn 前校验（CLI/桥都
  需要规则）；会失去 `bridge:test` 这一门禁单测面；桥本地早拒的模型体验变差；桥仍需要启动选项的解释器。
- **生成物只带规格数据 + 桥手写通用解释器**：不把解释器投影进桥。放弃——两份解释器实现，两面同字节只能靠有限
  向量证明；新增规则种类要改两处实现，locality 变差。生成物自包含是同时满足「同字节」「桥零手写校验」「桥包
  不能 import src」的形态，代价用 digest + 行为探针 + `--check` + `bridge:test`/离线 lane 消化。
- **两面 profile 各留其缺省/钳制（保留行为差异）**：把桥的 120s/20 行/60 缺省/不截图等登记为桥面 profile。放弃——
  这些差异是漂移而非刻意面语义；统一为引擎行为后两面语义一致，启动选项/桥独有参数仍由面绑定显式表达。
  **唯一显式例外**：`observe.max` 的**缺省值**先按面绑定（桥 60 / 引擎 120），依据是回执体积（§3.3/§3.11），
  不是静默漂移；须在规格 `faceDefaults` 登记，实验证成后再统一。
- **Interface 备选（design-it-twice 四案）**：
  - A 最小 surface（`SESSION_PROTOCOL` + `bindSessionProtocol(face, {surface, raw})`）：depth 最高但 handler
    无 typed 请求、`fields` 按名取、错误无显式 `field`、drift 守函数要另补。
  - B 可扩展描述子 DSL（组合子 + `checkSessionRequest(spec, face, raw, ctx)` + `projectToolSchema`）：扩展性最好，
    但概念最多、运行时无 typed 请求；其「作者面 vs 运行时面分离」「稀疏 `engineRequest`」「`unknown` 逐 op」
    被吸收。
  - C 调用者优先（`readEngineCall`/`readBridgeCall` + typed 判别联合 + `verifyProtocolVectors`）：调用点最省事、
    错误最结构化；其 `wire` 物化缺省会改桥→引擎请求线字节、生成物多带引擎入口、typed 接口需对账——取调用者面
    与错误形状，wire 改稀疏、生成物只发布桥面 port。
  - D 围绕包 seam（3 个 check 函数 + 生成物只发布桥面 port + 稀疏 `engineBody` + digest/探针）：seam 最干净；
    错误对象 `{code, reason, extra}` 偏松、`fields` 无类型——取 seam/稀疏/digest/探针，错误升级为结构化形状。
  - **采用混合**：A 内核（数据 + 零依赖解释器）+ D seam（生成物只发布桥面 port、digest/探针）+ C 调用者面
    （typed 判别联合、`readStartOptions`、`verifyProtocolVectors`）+ B/D 稀疏 wire + C/A 结构化错误。
- **JSON Schema / ajv**：放弃——L0 只允许 `node:*`/同层；且无法表达 `needs_value`、委托名、启动选项、错误模板、
  两面名映射；最终仍需一层规则 DSL。
- **未知键逐 op 保现状 / 桥严引擎宽**：放弃——默认 `reject` 与仓库 fail-closed 纪律一致；迁移期留逐 op
  `ignore` 逃生门。**错误保留旧 `allowed_*` 顶层键**：放弃——统一 `{code, reason, field, details?, allowed?}`，
  旧键收进 `details`，避免两套形状。

## Consequences

- **`session-contract.ts` 的「只放数据」纪律不变**；变的是「校验逻辑留在消费侧」——校验移入共享的 L0 协议规格
  module，引擎面/桥面/CLI 是它的 adapter。MAINLINE §3/§4 已按本 ADR 更新（新增 seam 登记）。
- **效率账**：1a（规格化）本身不降 walkthrough 轮数/token；可测收益来自 1b/1c 的行为统一（桥本地早拒、界补齐、
  渲染修正），且缺省类改动以 §3.11 的预注册 A/B 为准；`observe.max` 缺省保留 60、`snapshot` 缺省化的效率预期≈0。
- **桥可见行为变化**（按 §3 清单，1b/1c 落地）：`wait_for` 可等 540s（不变量 `waitMaxMs < engineSilentMs`）；
  `extract` 缺省 500 行（结构化回执不再切 20；渲染仍显示 20 行/页，`… +N more` 与下一页 offset 改按已显示行数算）；
  `observe.max` 非法拒、**缺省保留 60**（显式面绑定）；`snapshot` 缺省截图/附图；`act` fill/select 缺值桥**本地早拒**
  `needs_value`（A 口径：无引擎往返、不含引擎顶层键；共享字段与引擎运行时同字节）、`set_range` 缺值本地
  `config_error`（值存在但形状非法 / `value:null` 仍转发引擎）；`tab` 空 match 桥本地拒；`drive`/`drive_command`
  补界（`answer` 仅随 `cmd=answer` 为新增 fail-closed）；`open` 启动选项 `idle_timeout_ms` 0..24h；未知键默认拒
  （1c 覆盖 `explore` + 整个 drive 族 + `act.post` 闭集；`act.post` 引擎拒绝/桥读层转发；`deferred` 等同 `ignore`
  仅作灰度审计元数据）；错误形状统一且桥渲染 `field`/`allowed`/`details`/`allowed_truncated`（旧
  `allowed_*`/`problems`/`needs_value` 顶层键迁移）。
- **文档同步**：`INTERACTIVE_SESSION.md`（15 行请求表缺 explore/goto、driveCommand 闭集 4→6、`needs_value` 与
  `set_range` 口径、extract 分页/回执、桥/引擎缺省对照）；`AGENT_INTERFACE.md`（goto `timeout_ms` 自相矛盾句、
  1065 的 observe 缺省、错误形状（含 `field`/`allowed`/`details` 的模型可见渲染）、§3.3 手写表）；
  `MAIN_DRIVER_IMPLEMENTATION_PLAN.md`（默认截图旧决定、`4→5` stale、`after.extract` 20 行与 maxItems 张力）；
  `WALKTHROUGH_TAKEOVER_ASSESSMENT.md`（闭集计数）。
- **测试同步**：`bridge:test` 83 例（约 11 例/16 条 `config_error` 断言、25 例 handoff/after 批 2 断言）需按新
  错误形状/缺省/`wire` 复核；`verify-session-drive:293` 的 `allowed_types` → `allowed`；`verify-pilot`/
  `prompt-hit` 对 `driveStartProblem`/`driveCommandProblem`/`driveCommandLine` 的调用改新入口；`prompt-hit` 的
  桥描述扫描改扫规格/生成物；`verify:session-range`/`verify:act-post` 的 post/range 断言按 `details` 复核。
- **迁移风险**：① 未知键默认 `reject` 会收紧引擎/桥既有静默忽略的调用（1c 独立批次 + 按 op 灰度；`open{goal}`
  全量透传先登记 `ignore`）；② `act fill/select` 缺值由 `config_error` 变 `needs_value`；复核最终裁定桥面本地早拒
  （A 口径，无引擎往返），引擎侧缺值前既有 `actionCount += 1`/record hints 记账保持不变，两面共享字段同字节；
  ③ `open{goal}` 无 goal 带 drive 字段由忽略变拒绝；
  ④ 桥 `wait_for` 上限由 120s 到 540s（长等待占住一个请求槽；看门狗不变量必须守住）；⑤ 桥 `idle_timeout_ms` 1..999
  现在接受、>24h 现在拒绝；⑥ `extract` 结构化回执 500 行 + `rows` 不切 20 后，宿主内存/落盘与模型是否可见须核实
  （§3.11 第 2 项）；⑦ `bridge:test` 对请求线/回执字节的断言、`verify-session-drive` 的 drive 参数用例；⑧ 生成器
  「源文件逐字投影」是新模式（解释器零 import/零 require；`--check` 自检 + `bridge:typecheck` 进 `check`）；
  ⑨ typed `EngineRequest`/`BridgeCall` 与规格数据的对账成本（`--check` AST 对账；退路是 `Record<string, unknown>`，
  不阻塞批 1）；⑩ 桥面既有本地拒绝（idle_timeout_ms/timeout_ms/selector/drive timeout_ms）必须随面绑定保住，
  不能被「统一为引擎行为」删掉。
- **非目标**：见 §7「不在本次」；响应投影其余块与 ElementView 不因本 ADR 自动规格化。
