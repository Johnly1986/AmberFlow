# 09: 协议文档真相对齐

**What to build:** 把会话接口、Agent 接口、实施计划与走查评估等文档更新到已实现的协议语义，清除互相矛盾的旧说法和已完成待办，使后续 Agent 读文档时得到一致答案。

**Blocked by:** 04（错误对象与渲染）、05（等待/提取）、06（观察/截图）、07（动作/驾驶/启动语义）、08（未知键灰度）。

**Status:** completed

- [x] 会话接口文档更新：请求表补 goto/explore、`drive_command` 闭集 4→6、`needs_value`/`set_range` 口径、extract 分页/回执、桥/引擎缺省对照（含 observe 60/120 面绑定）、错误渲染形状。
- [x] Agent 接口文档更新：goto `timeout_ms` 自相矛盾句、1065 的 observe 缺省、错误形状及模型可见渲染、§3.3 手写表。
- [x] 实施计划/走查评估文档更新：默认截图旧决定作废、`4→5` stale、`after.extract` 20 行与 maxItems 张力、闭集计数、snapshot 缺省结论（引用 A/B 记录）。
- [x] `MAINLINE.md`/`GLOSSARY.md`/`CHANGELOG.md` 的协议登记与新语义一致（含显式面绑定、1a/1b/1c 状态）；不再保留已完成的「七块→13 块」之类待办。
- [x] `src/cli/schema-gen.ts` 的 F57「桥 `rows` 仍给首页 ≤20」等旧措辞按已实现的 500 缺省/按已显示行数分页改写；核对 `AGENT_INTERFACE.md` 中 extract 回执/分页与 observe 缺省描述。
- [x] `AGENT_INTERFACE.md:593` 的 `idle_timeout_ms`「非整数或 1..999 / 0 或 ≥1000」与 `src/cli/schema-gen.ts` F80 的旧 idle 规则按 0..24h 改写；核对 `answer` 仅 `cmd=answer` 与 `open{goal}` 无 goal 带驱动字段拒绝的描述。
- [x] 未知键纪律按 1c 首轮灰度同步（`explore`/drive 族/`act.post` reject，其余 op deferred，`open` 登记 ignore；`allowed` 是面事实）；核对 1b 已落的错误对象/渲染、`wait_for` 540s、`extract` 500、`observe.max` 120/60、`snapshot` 缺省截图在 `AGENT_INTERFACE.md`/`INTERACTIVE_SESSION.md`/`docs/MAIN_DRIVER_IMPLEMENTATION_PLAN.md`/`WALKTHROUGH_TAKEOVER_ASSESSMENT.md` 的表述。
- [x] `npm run check` 全绿（含 `prompt-hit` 对桥描述扫描的新口径）。

依据：ADR-0001《会话协议规格：可执行规格 + 引擎/桥双面 adapter》（Consequences「文档同步」）。

## Comments

- dev-01 落地：`INTERACTIVE_SESSION.md`、`AGENT_INTERFACE.md`、`MAIN_DRIVER_IMPLEMENTATION_PLAN.md`、`WALKTHROUGH_TAKEOVER_ASSESSMENT.md` 与 `src/cli/schema-gen.ts`（F54/F57/F80 文案）对齐已实现协议语义；补充错误对象/渲染/未知键 1c、桥/引擎缺省对照、extract 500×20 分页、wait_for 540s、snapshot 缺省截图、idle 0..24h、answer 作用域、open{goal} 与闭集计数；`dist/schema/ctx.json` 重新生成（ignored）。`npm run check` exit 0。
- Lead 复核：补修 `docs/MAINLINE.md:113/:138` 的批状态、`src/support/session-contract.ts` 的两处旧注释；`consult 待补` 经核对仍指生成器投影检查未覆盖 consult（非 stale），保留原文。未改历史 A/B 实测数据，只标注缺省截图旧决定作废与实验 NOT RUN。

- 复核/批 B 补记：文档再次对齐复核后的最终语义——M1 桥 act 缺值本地早拒 A 口径与 set_range 边界、`act.post` 引擎拒绝/桥转发、`deferred` 等同 `ignore` 仅审计元数据、`allowed` 截断显式标记（`details.allowed_truncated` + 桥 `allowed_truncated:` 行）、54 参快照来源与 `--check`、`prompt-hit` `bridge_desc` 保持 **warn-only** 的定位、解释器 model+core 拆分与门禁自检、`ABSTAIN_REASON_MAX_CHARS` 单源、桥字段前缀不变量、`session-projection-after` 引擎直通前提；涉及 `docs/adr/0001-session-protocol-spec.md`、`docs/MAINLINE.md`、`docs/INTERACTIVE_SESSION.md`、`docs/AGENT_INTERFACE.md`、`GLOSSARY.md`、`CHANGELOG.md` 与工单 03/07/08/09/10。
