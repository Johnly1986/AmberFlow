# 会话协议规格：可执行规格 + 引擎/桥双面 adapter（ADR-0001）

> 状态：**已裁决（2026-12-16）；批 1（请求协议 + 启动选项）与批 2（handoff/after 投影规格）待实施**。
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
  watchdog）：既有导出保留；按本 ADR 的统一行为更新冲突值（如 `SESSION_TIMEOUTS.waitMaxMs` 600s）、补上缺失的
  协议界（`observe.max`、`extract.maxItems/offset`、`waitFor.pollMs`、`extend_steps`、`open/goto.timeoutMs`、
  `navProbeMs`、`snapshot.poolMax` 等）；「本模块只放数据」纪律**不变**。
- `src/support/session-protocol.ts`：**协议规格的声明式结构 + 入口**——17 个引擎请求类型（`open/goto/observe/
  explore/act/read/extract/signal/waitFor/snapshot/mark/tab/drive/driveCommand/driveStatus/driveClose/close`）与
  17 个桥 op（含 `list`）的字段/类型/必填/缺省/闭集/范围/未知键策略/条件规则/错误模板；**会话启动选项**
  （`open` 的 headful/window/hosts/target_resolution/idle_timeout_ms + `amber session` 对应旗标，按 CLI 口径）；
  委托校验器名；桥工具参数表与描述元数据。数据值引用 `session-contract.ts`，不重复写常量。
- `src/support/session-protocol-interpreter.ts`：**零依赖纯解释器**（无 import、无 I/O、无环境读取）；校验顺序、
  缺省物化、钳制 vs 拒绝、未知键策略、错误模板渲染、桥↔引擎字段名映射、启动选项规则都在这里；
  解释器不认识具体 op/字段名（全从规格数据读）。
- `src/support/session-protocol-vectors.ts`：**共享向量**（合法/非法请求 → 期望 `(ok, code, reason, field,
  allowed, details)` / 期望 `wire`/`fields`/`local`/`start`/`delegate`）——两面测试的同一份 oracle。
- 六个**委托校验器**留在引擎（`signal` 语言、`extract.fields` 的 `selector@attr` + `@attr` 白名单、
  `drive.intent`、`drive.policy`、`drive.row_facts`、`drive.expect_arrival`）：规格按名引用；引擎 adapter 注入
  实现；桥面只验协议层类型并转发（`delegates: enforce | defer`）。
- **不在规格里**：驾驶状态机/首段 goal/终态、`tab` 匹配基数、信封外 host、页面可达性、`open{goal}` 带死会话的收尾、
  响应投影（批 2 的 `handoff`/`after` 除外）、`amberflow_inspect` 等其它工具面。

### 2. 两个面是规格的 adapter

- **引擎面**：`src/app/session-protocol-engine.ts`（新 L5）登记 6 个委托校验器并导出 `readEngineCall(raw,
  { onAmbiguous? })` → `ProtocolRead<EngineRequest>`（17 op 判别联合；`fields` 是**有效视图**：缺省已物化、
  钳制已做，handler 直接读字段、不再自查协议形状/缺省）。`SessionRuntime.handleLine` 的 line 长度/坏 JSON/
  非对象仍是传输层错误；`type` 闭集、逐 op 形状、`needs_value`、`allowed` 等由规格给出。
- **桥面**：`integrations/dsh-bridge/src/session.ts` 的 `handle` 调生成物的 `readBridgeCall(args,
  { deploymentHeadful? })` → `ProtocolRead<BridgeCall>`（`{kind:"open", request, start, record, delegate}` |
  `{kind:"list"}` | `{kind:"forward", op, wire, fields, local}`）。逐 op 方法只做「`this.request(state,
  call.wire)` + 既有响应投影/编排」；桥自己的 `save` 翻页、`format:"tree"`、`attachSessionScreenshot`、
  spawn/reaper/watchdog/证据目录仍留在桥。
  - `wire` 保持**稀疏**（只含调用方显式给出的字段按引擎名投影 + `type`），不改写既有未给字段的请求线；
    `fields` 是物化缺省后的有效视图（供桥侧投影，如 `observe.max` 用于 `projectElementViews`）。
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
  - `details` = 有界机器事实：`got/min/max`、`problems`、`needs_value` 的 `op/target/executed`、站点旧键
    （如 `allowed_value_shapes`）等；不放无界原对象。
  - 旧顶层 `allowed_types`/`allowed_ops`/`allowed_modes`/`allowed_cmds`/`allowed_value_shapes`/`problems`/
    `needs_value` 顶层 `op/target/executed` 退役（收进 `allowed`/`details`）；`verify-session-drive:293` 等少量
    断言与渲染/文档同步改。
  - **共享字段的协议错误两面同字节**（同一模板 + 同一规范路径 + 同一 `got` 渲染）；信封错误、未知键的
    `allowed`、桥面专属规则（http(s) URL、启动选项、`format`/`save`/`record`）按面列该面事实。
  - `needs_value` 只用于 `act` 的 `fill`/`select` 缺 `value`（桥旧 `config_error` → 引擎码，两面同 reason）；
    `set_range` 缺值仍是 `config_error`（`details.allowed_value_shapes`）。
- **未知键**：默认 **`reject`**（所有 op；`allowed` 列该面可用字段），fail-closed、抓 typo；迁移期只对经 A/B
  证实会被合法调用方踩到的 op 显式登记 `unknown: "ignore"`。

### 3. 统一为引擎行为（桥向引擎看齐）

已确认的清单（每项都改桥；除注明外 `bridge:test` 断言与文档同步）：

1. `wait_for.timeout_ms`：桥 120s 上限 → 引擎 0..600s（`intIn` 静默钳制，缺省 15000）；`SESSION_TIMEOUTS.waitMaxMs`
   更新为 600_000。
2. `extract.max_items`：桥缺省 20/钳 1..20 → 引擎缺省 500/钳 1..500；**去掉桥结构化回执 `rows` 的 20 行硬切**
   （`count` 与 `rows.length` 一致；模型可见文本仍按 `EXTRACT_DISPLAY=20` 显示前 20 行 + `… +N more`，要更多用
   `offset`/`save`；`act.post.extract` 的 `after.extract` 20 行属批 2 投影，不动）。
3. `observe.max`：桥缺省 60、静默钳制 → 引擎缺省 120、非整数/越界 `config_error`；`amberflow_inspect` 缺省 60 保留。
4. `snapshot.screenshot`：桥缺省不截图 → 引擎缺省截图（`!== false`）；有 attachments 时由 `attachSessionScreenshot`
   自动附图（image block），否则仅落盘 + 回执带 `screenshot_file`。作废 `MAIN_DRIVER_IMPLEMENTATION_PLAN` 中
   「不做默认截图」的旧决定。
5. `act` 的 `fill/select` 缺 `value`：桥 `config_error` → 引擎 `needs_value`；`set_range` 缺值 / 值形状仍 `config_error`。
6. `tab`：空/缺 `match` 的 switch 也在桥本地由规格先拒；`match` 形状/键闭集两面同文案（`tab.match …`）；0/多匹配
   仍是引擎语义。
7. `drive`/`drive_command`：桥补齐与引擎一致的作用域与长度界（`answer` 仅 `cmd=answer`；`consult_id` ≤200、
   `reason` ≤300、`note` ≤300、`value` 类型、`extend_steps` 1..200 等）；`explore` 未知键、`post` 内层、`tab.match`
   等按规格同拒。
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

### 4. 接口形态（design-it-twice 结论）

- 入口（源 module 的 interface）：`readEngineRequest(raw, { delegates, defaults? })`（L0，委托端口显式注入）、
  `readBridgeCall(raw, ctx?)`、`readStartOptions(face, raw, ctx?)`、`verifyProtocolVectors(vectors, face, read)`；
  L5 `readEngineCall(raw, { onAmbiguous? })` 是引擎 handler 的日常入口。结果 `ProtocolRead<T> = { ok: true; value }
  | { ok: false; error: SessionProtocolError }`；`T` 是 `EngineRequest`（17 op 判别联合，有效视图）或
  `BridgeCall`（`open`/`list`/`forward` 判别联合）。
- **生成物只发布桥面 port**：`readBridgeCall` + 规格数据 + 向量 + `BRIDGE_SESSION_TOOL_PARAMETERS` +
  `BRIDGE_SESSION_PROTOCOL_DIGEST`（不发布 `readEngineRequest`/`readEngineCall` 与委托端口）。
- `EngineRequest`/`BridgeCall` 类型化保留；`--check` 用 TS AST 对账规格字段名 ↔ 接口字段名（若不接受该对账成本，
  可退化为 `fields: Record<string, unknown>`，接口其余不变）。
- `bridge:drift`：生成物内函数导出此前被 `comparable` 跳过；新增 `DIGEST`（覆盖解释器源码 + 规范规格 JSON）+
  行为探针（用向量对跑 `src` 与 `lib` 的 `readBridgeCall`）补洞。

### 5. 跨包投影与守卫

`tools/session-contract-gen.ts --write/--check` 新增投影：**零依赖解释器源码逐字嵌入 + 解析后的规格/向量/
工具参数规范 JSON + digest** → `integrations/dsh-bridge/src/session-protocol.generated.ts`（零 import）。
`--check`（在 `npm run check` 链）整文件字节比较 + 自检（op 双射、字段/条件/委托/启动选项/工具参数键集与 54 参
冻结清单、向量结构、旧 `session-contract` 导出对账）。部署流程：改源 → `npm run session-contract:gen` →
`cd integrations/dsh-bridge && npm run build`；`bridge:drift` 拦漏 build。`bridge:typecheck` 仍非门禁；新 `src/support`
文件守 `maintain` 规模（≤800 行/≤150 行）；`verify:import-graph` 防 L0 值环。

### 6. 测试面

- 共享向量 → `bridge:test`（门禁；桥面向量 + fake-engine 端到端断言 `wire`/拒绝 reason 字节/54 参快照）。
- 新纯离线 lane `tools/verify-session-protocol.ts`（挂 `verify:lanes`，无浏览器/网络/模型）：引擎 adapter + 真实
  委托校验器跑向量；源 ↔ 生成物 spec/向量/参数表/digest 对账；两面共享字段 reason 字节相等；`SessionRuntime`
  无浏览器坏请求（未知 type、`needs_value`、drive 族 `session_id` 等）。
- 现有 `verify:session-drive` / `verify:act-post` / `verify:session-range` / `verify:ctx-validate` 保留端到端与旧行为
  回归；坏参数断言可缩/迁移（`allowed_types` → `allowed` 等）。

### 7. 交付批次

- **批 1**：请求协议 + 启动选项（规格 + 解释器 + 生成物 + 引擎/桥/CLI adapter + 工具 schema + 统一清单 +
  错误形状 + 未知键 + 向量/两条测试面 + 文档同步 + MAINLINE §3/§4 落地）。
- **批 2**：`handoff` + `after` 投影规格：新 `src/support/session-projection.ts`（声明式投影规格 + 共用 projector，
  解释器/规格同样投影进桥）；**保留 producer/engine/bridge 三层 cap 语义**（行为字节不变）；`SESSION_HANDOFF_CAP_TABLE`
  与 `SESSION_EVIDENCE_CAP_TABLE.after` 的 cap 行迁入/由规格派生，旧表其余 11 块留待后续；删桥 `driveHandoff`/
  `afterEvidence`/`postReadEvidence`/`postExtractEvidence` 的逐字段复制与 4 个手写数字（3/5/24/40）；删生成器
  `checkHandoffProjection`/`checkEvidenceProjections` 对这两块的源码文本扫描（保留行为断言）。
- **不在本次**：其余响应证据块（scroll/range/ambiguity/…）与 ElementView 的规格化、`amberflow_run` 等其它工具
  入参、桥工具参数集增删、委托校验器搬进 L0/生成物、`ctx` 三面统一。

## Considered Options

- **只做数据表 + 生成器交叉校验（不建可执行规格）**：不动现有两面手写校验，只扩表与交叉校验。放弃——漂移的
  根因是两个实现，交叉校验只是把发现推迟到门禁；行为分叉（缺省/钳制/错误码）不会被消除。
- **桥不校验、引擎唯一裁决**：桥只映射转发，请求形状交引擎。放弃——启动选项必须在 spawn 前校验（CLI/桥都
  需要规则）；会失去 `bridge:test` 这一门禁单测面；桥本地早拒的模型体验变差；桥仍需要启动选项的解释器。
- **生成物只带规格数据 + 桥手写通用解释器**：不把解释器投影进桥。放弃——两份解释器实现，两面同字节只能靠有限
  向量证明；新增规则种类要改两处实现，locality 变差。生成物自包含是同时满足「同字节」「桥零手写校验」「桥包
  不能 import src」的形态，代价用 digest + 行为探针 + `--check` + `bridge:test`/离线 lane 消化。
- **两面 profile 各留其缺省/钳制（保留行为差异）**：把桥的 120s/20 行/60 缺省/不截图等登记为桥面 profile。放弃——
  这些差异是漂移而非刻意面语义；统一为引擎行为后两面语义一致，启动选项/桥独有参数仍由面绑定显式表达。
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
- **桥可见行为变化**（按 §3 清单）：`wait_for` 可等 600s；`extract` 缺省 500 行（结构化回执不再切 20；渲染仍显示
  20 行 + more）；`observe` 缺省 120 且非法拒；`snapshot` 缺省截图/附图；`act` fill/select 缺值 `needs_value`；
  `tab` 空 match 桥本地拒；`drive`/`drive_command` 补界（`open{goal}` 无 goal 带 drive 字段拒）；`open` 启动选项
  `idle_timeout_ms` 0..24h；未知键默认拒；错误形状统一（旧 `allowed_*`/`problems`/`needs_value` 顶层键迁移）。
- **文档同步**：`INTERACTIVE_SESSION.md`（15 行请求表缺 explore/goto、driveCommand 闭集 4→6、`needs_value` 与
  `set_range` 口径、extract 分页/回执、桥/引擎缺省对照）；`AGENT_INTERFACE.md`（goto `timeout_ms` 自相矛盾句、
  1065 的 observe 缺省、错误形状、§3.3 手写表）；`MAIN_DRIVER_IMPLEMENTATION_PLAN.md`（默认截图旧决定、`4→5`
  stale、`after.extract` 20 行与 maxItems 张力）；`WALKTHROUGH_TAKEOVER_ASSESSMENT.md`（闭集计数）；`MAINLINE.md`
  §3（「七块」→ 13 块）。
- **测试同步**：`bridge:test` 83 例（约 11 例/16 条 `config_error` 断言、25 例 handoff/after 批 2 断言）需按新
  错误形状/缺省/`wire` 复核；`verify-session-drive:293` 的 `allowed_types` → `allowed`；`verify-pilot`/
  `prompt-hit` 对 `driveStartProblem`/`driveCommandProblem`/`driveCommandLine` 的调用改新入口；`prompt-hit` 的
  桥描述扫描改扫规格/生成物；`verify:session-range`/`verify:act-post` 的 post/range 断言按 `details` 复核。
- **迁移风险**：① 未知键默认 `reject` 会收紧引擎/桥既有静默忽略的调用（先按 op 灰度）；② `act fill/select` 缺值
  由 `config_error` 变 `needs_value`，引擎侧旧路径在缺值前已 `actionCount += 1`/record hints，需确认是否保留该账；
  ③ `open{goal}` 无 goal 带 drive 字段由忽略变拒绝；④ 桥 `idle_timeout_ms` 1..999 现在接受、>24h 现在拒绝；
  ⑤ `bridge:test` 对请求线/回执字节的断言、`verify-session-drive` 的 drive 参数用例；⑥ 生成器「源文件逐字投影」
  是新模式（解释器必须零 import；`--check` + 自检断言 + `bridge:typecheck` 守）；⑦ typed `EngineRequest`/`BridgeCall`
  与规格数据的对账成本（`--check` AST 对账；退路是 `Record<string, unknown>`）。
- **非目标**：见 §7「不在本次」；响应投影其余块与 ElementView 不因本 ADR 自动规格化。
