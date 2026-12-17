# 05: 等待与提取的效率语义（wait_for 540s/看门狗、extract 500/渲染修正）

**What to build:** 让长等待不再撞上引擎静默看门狗而被误杀，让 `extract` 默认一次取回 500 行且模型可见文本仍给出正确的 `… +N more` 与下一页 offset。两项都附 ADR §3.11 的预注册实验与回退条件。

**Blocked by:** 02（读取/观察面接入规格）、03（动作与驾驶面规格 + 1a 收尾）、04（错误对象与渲染）。

**Status:** completed

- [x] `wait_for` 上限两面统一为 540_000ms（读取共享 `SESSION_TIMEOUTS.waitMaxMs`，引擎不再写死 600s）；`waitMaxMs < SESSION_WATCHDOG.engineSilentMs` 由 `--check` 断言；fake-engine 正反例证明接近上限不触发 `engine_unresponsive`、看门狗真故障仍判失败。
- [x] `extract.max_items` 缺省 500、范围 1..500；桥结构化 `rows` 不再 20 行硬切，`count` 与 `rows.length` 一致；模型可见文本仍显示 20 行，按 `shown = min(rows.length, EXTRACT_DISPLAY)`、`more = max(0, total − offset − shown)`、下一页 `offset = offset + shown` 显示，保留 `total`/`has_more`。
- [x] `after.extract` 的 20 行投影在本批保持不动（留给 10）。
- [x] 预注册 A/B（extract 20 vs 500）按 §3.11 记录：翻页/`save` 轮数、模型可见行数、结构化回执字节与落盘，以及宿主是否把结构化 `values` 喂进模型的核实结论；负结果按 ADR 条件回退并留档（记录见 `.scratch/session-protocol/experiments/05-extract-20-vs-500.md`，**Status: NOT RUN** — 无真实站点走查 harness，未编造数据）。
- [x] `bridge:test`、`verify:session-protocol`、`verify:session-drive`、`verify:act-post` 回归通过；`extract` 新渲染断言（`rows.length > EXTRACT_DISPLAY` 时出现 `more` 与正确 offset）通过。
- [x] 变更涉及的文档/ADR 实施记录更新（文档整体收尾可留给 09）。

依据：ADR-0001《会话协议规格：可执行规格 + 引擎/桥双面 adapter》（1a/1b/1c 与 §3.11）。

## Comments

- dev-01 落地：`SESSION_TIMEOUTS.waitMaxMs` 120s→540s，会话 `doWaitFor` 与两面 `wait_for` 规格读共享常量；生成器 `checkBounds` 断言 `waitMaxMs < engineSilentMs` 且余量 ≥60s；ctx 面 `WAIT_TIMEOUT_HARD_MAX` 保持独立 600s 仅改注释，`verify-ctx-validate` 只迁移会话 `doWaitFor` 断言。`SESSION_EXTRACT_LIMITS` 两面 500，桥删除 `EXTRACT_MAX_ROWS=20` 与 `rows.slice(0,20)`，文本渲染按 `shown/more/next offset` 修正（`total` 未给时按本页未触上限推断）。共享向量 206→209，bridge 测试 97/97，新增看门狗正反例与 45/500 行分页渲染断言。
- A/B 预注册记录 `.scratch/session-protocol/experiments/05-extract-20-vs-500.md` 为 **NOT RUN**（无真实站点走查/模型 harness，无两臂会话日志可复算）；第 5 节记录宿主静态核实（DSH `tool/result` 的模型 message content 只取 `output.render` ContentBlocks，结构化 `value` 不入模型上下文；实验时仍需按宿主版本复核）。真实 540s 长等未墙钟等待，由常量不变量 + 缩放 fake-engine 正反例覆盖。
- 验证：lead 独立复跑 `npm run check` exit 0、`verify:session-protocol` OK（209 条向量 / 看门狗不变量 / 分页渲染断言）。改动未提交，留给 lead 审查。
