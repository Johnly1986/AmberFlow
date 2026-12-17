# 08: 未知键 `reject` 灰度（1c）与 A/B

**What to build:** 按逐 op 灰度启用未知键默认拒绝：先只对 `explore`、`drive`/`drive_command` 族与 `act.post` 生效，经证实的合法调用登记忽略名单；带预注册 A/B 与独立回滚能力。

**Blocked by:** 02（读取/观察面）、03（1a 收尾）、04（错误对象与渲染）。

**Status:** completed

- [x] 未知键默认 `reject`（规格对所有 op 声明策略；`allowed` 列该面可用字段）；1a/1b 的按面忽略语义被逐 op 明确策略替换。
- [x] 1c 首轮仅 `explore`、`drive`/`drive_command` 族、`act.post` 生效，其余 op 暂缓（规格中显式标注）；经证实的合法调用（如 `open{goal}` 全量透传驱动字段）登记 `unknown: "ignore"`；错误 `allowed` 列该面可用名，不照抄另一面。（首轮名单裁定：drive 族整体含 drive_status/drive_close；`act.post` 嵌套闭集由引擎执行、桥转发；`open` 两面登记 ignore；其余全部 deferred。）
- [x] 预注册 A/B：按 `code` 分类的 `config_error` 率、同请求重试轮数、自纠正耗时；记录灰度 op 名单与是否扩围；可独立回滚到 1b（记录 `.scratch/session-protocol/experiments/08-unknown-key-reject-1c.md`，**Status: NOT RUN**）。
- [x] 向量/`bridge:test`/`verify:session-protocol` 覆盖默认 reject、忽略名单与逐 op 灰度；文档同步未知键纪律（整体文档收尾可留给 09）。
- [x] 引擎与桥对同一坏请求的拒绝 reason 同字节（共享字段），桥面专属字段按面列事实。

依据：ADR-0001《会话协议规格：可执行规格 + 引擎/桥双面 adapter》（1a/1b/1c 与 §3.11）。

## Comments

- dev-01 落地：解释器 `ProtocolOpSpec.unknown` 策略（reject/ignore/deferred）；每个引擎/桥 op 显式声明策略。首轮 reject：引擎 `explore`/`drive`/`driveCommand`/`driveStatus`/`driveClose`，桥 `explore`/`drive`/`drive_command`/`drive_status`/`drive_close`；`open` 两面 ignore；其余 deferred。`act` 顶层 deferred，`act.post` 顶层/read/extract 沿用既有闭集（引擎拒绝、桥读层转发）。`driveCommand.skip` 补为引擎布尔规则（桥一直转发，防 1c 误杀合法 `resume{skip:true}`）。未知键错误 field 用规范引擎路径，`allowed` 严格面事实（引擎含 type/id、桥含 op/session_id + 原始入参名）；生成器自检首轮名单/ignore 白名单/两面 reason 字节。向量 236→255；桥测试 101/101（用例扩充于既有测试）；`verify:session-drive` 增引擎未知键断言；`verify:session-protocol` 增逐 op 探针与渲染断言。A/B 记录 `.scratch/session-protocol/experiments/08-unknown-key-reject-1c.md` 为 **NOT RUN**，无效率收益声明。
- 验证：lead 独立复跑 `npm run check` exit 0、`verify:session-protocol` OK（255 条向量）。改动未提交，留给 lead 审查。

- 复核/批 B 补记（M4/M5 裁定）：1c 首轮 `reject` 名单已在 ADR §2/§7、`INTERACTIVE_SESSION.md`、`AGENT_INTERFACE.md`、`MAINLINE.md` 与 `experiments/08-unknown-key-reject-1c.md` 统一写明为 `explore` + **整个 drive 族**（引擎 `drive`/`driveCommand`/`driveStatus`/`driveClose`；桥 `drive`/`drive_command`/`drive_status`/`drive_close`）+ `act.post` 顶层/嵌套闭集；实验记录里的文件路径同步为 `session-protocol-drive.ts`。`act.post` 顶层/嵌套闭集明确为**引擎动作前拒绝、桥读层只验 boolean/object 并转发**（不是桥本地早拒）；`act` 顶层未知键仍 `deferred`；`ignore` 与 `deferred` 运行时完全等价，`deferred` 仅作首轮灰度审计元数据（解释器类型/实现注释、ADR、生成器说明同步）。`allowed` 超 200 截断显式标记与桥渲染、54 参快照入 `--check` 见 ADR §2/§5/§6。
