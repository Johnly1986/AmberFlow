# 07: 动作/驾驶/启动选项语义统一

**What to build:** 把动作、标签、驾驶与启动选项中已确认的语义统一到引擎规则：缺值码、本地早拒、长度界、`answer` 的作用域、`open{goal}` 的拒绝与空闲 TTL 的边界；同时保住桥面既有的本地拒绝。

**Blocked by:** 01（首批 op 与启动选项）、02（读取/观察面）、03（1a 收尾）、04（错误对象与渲染）。

**Status:** completed

- [x] `act` 的 `fill`/`select` 缺 `value` 两面返回 `needs_value`（桥旧 `config_error` 改），`set_range` 缺值/值形状仍 `config_error`（`details.allowed_value_shapes`）；桥渲染 `details.needs_value` 一行；引擎缺值前已 `actionCount += 1`/record hints 的账有显式决定与测试（决定：保持现状，actionCount 仍 +1、record hints 仍 1 次 observe、不写 recordAction 行）。
- [x] `tab` 空/缺 `match` 的 switch 在桥本地由规格先拒；`match` 形状/键闭集两面同文案；0/多匹配仍由引擎裁决。
- [x] `drive`/`drive_command` 补齐与引擎一致的长度界（consult_id ≤200、reason ≤300、note ≤300、value 类型、extend_steps 1..200）；`answer` 仅随 `cmd=answer` 为新增 fail-closed（引擎同拒）；`open{goal}` 无 `goal` 带驱动字段改为拒绝（引擎直接 open 的 goal+drive 仍透传，本轮不委托驱动）；`open` 的 `idle_timeout_ms` 统一 0..24h（桥旧「0 或 ≥1000、无上限」退役）；window/headful/target_resolution/hosts 按 CLI 收口。
- [x] 桥面既有本地拒绝（idle_timeout_ms open-only、timeout_ms wait_for-only、act.selector scroll-only、drive 无 timeout_ms）在规格中按面登记并保留现状同文 reason，不被「统一」删掉。
- [x] 向量/`bridge:test`/`verify:session-drive`/`verify:session-range`/`verify:act-post`/`verify:pilot` 等断言迁移并通过；reason 使用引擎规范字段名，两面共享字段同字节。

依据：ADR-0001《会话协议规格：可执行规格 + 引擎/桥双面 adapter》（1a/1b/1c 与 §3.11）。

## Comments

- dev-01 落地：act fill/select 缺值桥不再本地拒、转发引擎走统一 `needs_value`（`details.needs_value`）；set_range 缺值/值形状仍 `config_error`+`details.allowed_value_shapes`；`tab` 桥 switch 缺/空 match 规格先拒且与引擎同文案，0/多匹配留引擎；`drive_command` 两面补 consult_id/reason/note 界与 value 类型；`answer` 仅 `cmd=answer` 两面 fail-closed（引擎 `driveCommandProblem`/`driveCommandLine` 双保险）；`open{goal}` 无 goal 带 drive 字段两面同拒；桥 `idle_timeout_ms` 统一 0..24h；桥既有本地拒绝原样保留。向量 216→236，桥测试 101/101；工具参数 schema 的 idle/answer 描述同步（54 参键集不变）。引擎缺值记账决定保持现状（actionCount +1、record hints 1 次 observe、不写 recordAction 行），lane 钉住。
- 验证：lead 独立复跑 `npm run check` exit 0、`verify:session-protocol` OK（236 条向量）、`verify:session-drive` OK、`verify:pilot-loop` OK、`verify:act-post` OK。改动未提交，留给 lead 审查。

- 复核修复（批 A，M1/M2/M3）落地补记：历史实施项中“桥 fill/select 缺值转发引擎”已按复核裁定 **M1 改回桥本地早拒（A 口径）**——fill/select 缺值本地 `needs_value`、set_range 缺值本地 `config_error`+`details.allowed_value_shapes`，不产生引擎往返；响应外壳同桥本地协议拒，只保留 `{ok:false,op:"act",code,reason,field?,details?,allowed?}`，不含引擎顶层 `op/target/executed`；共享字段与引擎运行时（同一坏请求的 needs_value 响应）逐字节一致；引擎缺值记账（`actionCount += 1`/record hints/无 recordAction 行）保持原决定。边界：`value === undefined` 才算缺值，`set_range` 值存在但形状非法与 `value:null` 仍按旧桥行为转发引擎。**M2** 删除会话路径的 `driveStartProblem`/`driveCommandProblem` 调用与 `runActPost` 的 `parseActPost` 二次解析（协议错误统一 `handleLine`/`engineErrorShape`；非会话调用方仅保留直调规格的薄包装；绕过规格的 `runActPost` 直接调用显式抛错、不静默丢块）。**M3** 引擎 act fallthrough 改结构性 fail-closed（`doAct`/`doActScroll` 在动作前拦截规格拒绝，保留旧 1a 副作用时序/旧错误合并与 extras），并加 597 组合（click 21 + scroll 576）规格⇔旧 handler 双向等价断言。向量 258 条、桥测试 101/101、lane 含新用例；`verify:pilot` 78/78。54 参快照来源比对见工单 03（仅 answer/idle 两条描述变化，已入 `--check`）。
- 复核/批 B 补记（M7/M8）：drive 族协议错误 `session_id` 口径保留并写注释/断言——`drive`/`driveCommand` 的协议字段错带 `session_id`（旧 driver 字段校验错误即有 join key），`driveStatus`/`driveClose` 的协议错不带（旧 runtime 对这两 op 无字段校验、无旧 `session_id` 错误形状）；`readEngineCall` 删除未使用的 `_opts` 参数（无调用方传第二参）。
