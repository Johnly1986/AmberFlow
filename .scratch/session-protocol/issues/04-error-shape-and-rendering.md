# 04: 协议错误对象统一与模型可见渲染

**What to build:** 把两面共享的协议错误统一成 `{code, reason, field, details?, allowed?}`，让桥的失败文本真正渲染 `field`、`allowed`、`details.problems` 与 `details.needs_value`。模型看到的是一份能拿来纠正请求的结构化错误，而不是只在 JSON 里改了形状却看不见。

**Blocked by:** 03（动作与驾驶面接入规格 + 1a 收尾）。

**Status:** completed

- [x] 两面协议错误统一为 `{code, reason, field, details?, allowed?}`；旧顶层 `allowed_types`/`allowed_ops`/`allowed_modes`/`allowed_cmds`/`allowed_value_shapes`/`problems`/`needs_value` 退役，信息收进 `allowed`/`details`。
- [x] 共享字段错误两面同字节（同模板、同规范路径、同 `got` 渲染）；`allowed` 列该面可用名并限长；`details` 有界（got/min/max、problems、needs_value 的 op/target/executed、站点旧键等）。
- [x] 桥 `renderSessionResult` 的 `!ok` 分支渲染 `field`、`allowed`、`details.problems`（保留现有逐字段行）与 `details.needs_value`（一行）；`problems` 不因迁移从模型可见文本消失；`allowed` 长度上限有断言。
- [x] `bridge:test`、`verify:session-drive`（`allowed_types` → `allowed`）、`verify:pilot`/`prompt-hit` 的调用点与断言按新形状迁移；`verify:session-protocol` 增加两面 reason 字节相等与渲染断言。
- [x] 旧的错误形状交叉校验/源码扫描同步删除或改扫规格；错误形状描述与实现一致。

依据：ADR-0001《会话协议规格：可执行规格 + 引擎/桥双面 adapter》（1a/1b/1c 与 §3.11）。

## Comments

- dev-01 落地：错误对象统一 + 解释器内 `shapeProtocolError`/`boundProtocolAllowed`/`boundProtocolDetails` 边界单源；handler 错误（act 缺值、act.post、signal/waitFor）一并统一；桥 `renderSessionResult` 渲染 `field`/`allowed`/`details.problems`/`details.needs_value`。共享向量 146→206，桥协议测试 12 项，受影响 lane 与断言按新形状迁移。`act` 的 `needs_value` 码变化（桥 `config_error`→`needs_value`）仍留 07。
- 验证：lead 独立复跑 `npm run check` exit 0、`verify:session-protocol` OK（206 条向量 / 生成物对账 / 54 参 schema / 统一错误对象+两面字节+渲染）。改动未提交，留给 lead 审查。
