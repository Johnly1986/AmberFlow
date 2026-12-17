# 03: 动作与驾驶面接入规格 + 1a 收尾（act、drive 族、open{goal}、工具 schema 生成、全量等价）

**What to build:** 让 `act`、`drive`/`drive_command`/`drive_status`/`drive_close` 与 `open{goal}` 的驱动字段也接入协议规格，并完成 1a 收尾：`amberflow_session` 的 54 个参数 schema 改由规格生成，全部 17 个引擎 op 与桥 op 的请求线和回执对旧实现逐字节等价。

**Blocked by:** 01（协议规格内核与首批 op）、02（读取/观察面接入规格）。

**Status:** completed

- [x] `act`（含 `post` 对象、`rows`、`on_ambiguous`、`scroll` 条件规则）、`drive`/`drive_command`/`drive_status`/`drive_close` 与 `open{goal}` 的驱动字段由规格校验；四个驾驶委托校验器（intent/policy/row_facts/expect_arrival）与 `open{goal}` 的 DriveRequest 在引擎面执行，桥只做协议层并转发；1a 行为字节不变（今天 `open{goal}` 的透传现状保持，语义改动留给 07）。
- [x] `amberflow_session` 的 54 个参数 schema 改为生成物 `BRIDGE_SESSION_TOOL_PARAMETERS`：键集冻结，enum/范围/`oneOf`/描述由规格投影；`bridge:test` 的 54 参快照保持。
- [x] 全 17 个引擎 op / 17 个桥 op 的 `wire` 与回执对旧实现逐字节等价：用冻结旧行为的向量 + fake-engine 端到端证明，`verify:session-protocol` 覆盖全量。
- [x] 桥侧除明确保留的 `format`/`save`/`record`、翻页、spawn/reaper/watchdog、URL 与启动选项规则外，不再手写协议形状校验；`wire` 的稀疏语义（只含显式字段）有断言。
- [x] `bridge:test`、`verify:lanes`（含新 lane）、maintain 与类型门禁通过；ADR §7 批 1a 清单可勾完（`verify:lanes` 中 `verify:walk-r1` 的 A4 为既有问题：HEAD 干净 worktree 同样失败；其余受影响 lane 逐条通过）。

依据：ADR-0001《会话协议规格：可执行规格 + 引擎/桥双面 adapter》（1a/1b/1c 与 §3.11）。

## Comments

- dev-01 落地：act/drive 族接入规格；四个驾驶委托校验器注册；`open{goal}` 保持 1a 透传（拒绝留 07）；54 参 schema 生成物与冻结快照逐字节一致；全局 17/17 引擎与桥 op 覆盖，向量 93→146；桥协议测试扩至 11 项；`prompt-hit.ts` 扫描生成物并覆盖 54 参描述（基线 105 不变）。
- Lead 复核补充：引擎 act 的 `target`/scroll 条件错误恢复旧 `doAct` 前置副作用时序（`page()`/`actionCount`/`hintsForRecord`），由 fallthrough 走既有 handler 校验；新增无浏览器副作用时序断言。`verify:walk-r1` A4 在 HEAD 临时 worktree 同样失败，确认既有环境/时序问题，非本票引入。
- 验证：`npm run check` exit 0（bridge:test 94/94、prompt-hit 105/105、bridge:drift/bridge:typecheck/maintain/decision-run-parity 全过）；`npm run verify:session-protocol` OK（146 条共享向量/54 参 schema/act 1a 副作用时序）；`verify:session-drive`、`verify:act-post`、`verify:session-range` 通过。改动未提交，留给 lead 审查。

- 复核/批 B 补记（54 参快照自证）：冻结快照来源 = 1a 前 HEAD `integrations/dsh-bridge/src/index.ts` 的 `amberflow_session` 54 参 inline schema；与 HEAD 参数逐项比对：54 个键与键序完全一致，description 仅 `answer`（HEAD `drive_command answer: approve | reject.` → 快照加 `(only with cmd=answer)`）与 `idle_timeout_ms`（HEAD `open only: idle TTL in ms; omit = deployment default, 0 = unlimited; non-integer, 1..999 or other ops = config_error.` → 快照 `... 0 = unlimited, integer 0..86400000 (24h); invalid or other ops = config_error.`）两条不同，其余 52 条逐字节相同；该比较已纳入 `tools/session-contract-gen.ts --check`（不只 `bridge:test`），后续描述/schema 变更须评审后显式更新快照。见 ADR §5 与工单 07。
