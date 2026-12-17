# 06: 观察与截图的效率语义（observe.max、snapshot）

**What to build:** 让 `observe.max` 的非法值在两面被同样拒绝而缺省仍保留桥面 60（回执体积的显式面绑定），并让 `snapshot` 采用引擎的缺省截图行为；两项都按 ADR §3.11 用预注册实验决定缺省归属，不把未证成的体积变化算作效率收益。

**Blocked by:** 01（首批 op 与启动选项）、02（读取/观察面）、03（1a 收尾）、04（错误对象与渲染）。

**Status:** completed

- [x] `observe.max`：非整数/越界两面返回 `config_error`（引擎 1..200 规则），不再静默钳制/回退；缺省保持桥 60/引擎 120，并在规格中以 `faceDefaults` 显式登记；`amberflow_inspect` 缺省 60 不变。
- [x] `snapshot.screenshot`：两面缺省截图（`!== false`）；有 attachments 时自动附图（image block），否则落盘 + 回执带 `screenshot_file`；`screenshot:false` 仍可关闭；计划文档中「不做默认截图」的旧决定作废（交 09 收尾记录）。
- [x] 预注册 A/B 并记录：observe 60 vs 120（tokens/轮数、admitted 行 >60 的页面占比、回执字节）；snapshot 缺省截图作为否证项（预期轮数收益≈0，比较多模态 token 成本）；按结论保持或回退，未证成前不切换 observe 缺省（两份记录均 **NOT RUN**）。
- [x] 共享向量/`bridge:test`/`verify:session-protocol` 覆盖 `observe.max` 非法与缺省、`snapshot` 默认/显式 false；相关既有 lane（如 `verify:element-views`/`verify:walk-r1`）保持通过。
- [x] 规格 `faceDefaults` 与 ADR §3.3/§3.4 一致，无静默两面差异。

依据：ADR-0001《会话协议规格：可执行规格 + 引擎/桥双面 adapter》（1a/1b/1c 与 §3.11）。

## Comments

- dev-01 落地：桥 `observe.max` 改 `integer` 1..200 与引擎同模板同字段（不再静默钳制）；`ProtocolSpec.faceDefaults` + `SESSION_FACE_DEFAULTS` 显式登记 observe.max（引擎 120 / 桥 60），生成器新增缺省差异/登记一致/两面 snapshot 缺省 true 三项自检；`SESSION_SNAPSHOT_LIMITS.bridgeScreenshotDefault` 改 true，桥 `snapshot.screenshot` 改 `booleanNotFalse`（`!== false` 语义），既有 `attachSessionScreenshot` 自动附图路径复用。向量 209→216，桥测试 99/99；新增 observe.max 非法（0/999/1.5/"60"）、默认 60 与 snapshot 默认/显式 false 断言。A/B 两份记录在 `.scratch/session-protocol/experiments/`，均为 **NOT RUN**（无真实站点走查/模型 harness，未编造数据）。
- 验证：lead 独立复跑 `npm run check` exit 0、`verify:session-protocol` OK（216 条向量 / faceDefaults / snapshot 缺省截图）。改动未提交，留给 lead 审查。
