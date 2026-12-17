# 02: 读取/观察面接入规格（read/extract/signal/wait_for/explore/snapshot/mark/tab）

**What to build:** 让 `read`、`extract`、`signal`、`wait_for`、`explore`、`snapshot`、`mark`、`tab` 八个 op 在引擎与桥两面都经同一份协议规格校验，信号语言与 `extract.fields` 的深校验走引擎委托校验器。1a 下这些 op 的缺省、钳制、错误和回执保持现状，规格用显式过渡面记录当前差异。

**Blocked by:** 01（协议规格内核 + 首批 op 纵向闭环）。

**Status:** completed

- [x] 八个 op 的形状/缺省/范围/条件规则由规格校验，两面同源；1a 下缺省、钳制、错误码与文案、`wire` 字节与旧实现一致（过渡面绑定显式登记，留待后续批次删除）。
- [x] `signal` 语言与 `extract.fields` 的 `selector@attr`/`@attr` 白名单由引擎委托校验器执行，桥只做协议层类型检查并转发；坏形状两面的 reason 字节相同。
- [x] 共享向量覆盖合法/非法/边界输入（含 `tab.match`、`snapshot.poolMax`、`extract.offset` 等）；`verify:session-protocol` lane 扩展并通过；既有 `verify:session-range`/`verify:act-post`/`verify:ctx-validate`/`bridge:test` 保持通过。
- [x] 手写在桥面的本地条件规则有明确归属：属于协议/面绑定者已入规格，其余在桥面保留清单中显式列出，现状 reason 不丢失。
- [x] ADR-0001 §1/§3 对应的规格数据与文档注记更新（本票不执行 §3 语义变更，行为保持一致）。

依据：ADR-0001《会话协议规格：可执行规格 + 引擎/桥双面 adapter》（1a/1b/1c 与 §3.11）。

## Comments

- dev-01 落地：八个 op 接入协议规格（引擎/桥两面同源，过渡面绑定显式保留）；`signal`/`extract.fields` 委托校验器注册到引擎 adapter，桥只做协议层并转发；共享向量 44→93、桥协议测试 4→8（ticket 01 后期起算的累计）、`verify:session-protocol` lane 扩展；桥/引擎组合错误优先级、死页守卫与 `problems`/`allowed_actions` 旧顶层形状保持。
- Lead 复核补充：修复桥面 `wait_for.timeout_ms` / `extract.max_items` 对 ±Infinity 的钳制（旧 `Math.floor` 语义：Infinity→max、-Infinity→min），NaN 仍按旧语义保留；新增直接 `readBridgeCall` 断言。
- 验证：`npm run check` exit 0（bridge:test 91/91）；`npm run verify:session-protocol` OK（93 条共享向量）；`verify:ctx-validate`/`verify:act-post`/`verify:session-range`/`verify:import-graph`/`bridge:drift`/`typecheck`/`bridge:typecheck`/`maintain:check` 通过。改动未提交，留给 lead 审查。
