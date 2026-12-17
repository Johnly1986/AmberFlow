# 01: 协议规格内核 + 首批 op 纵向闭环（observe、open/goto/close/list、启动选项）

**What to build:** 让 `observe`、`open`/`goto`/`close`/`list` 与 `open` 的启动选项在引擎请求线和桥工具面上经同一份 L0 协议规格校验与物化，作为 1a 的等价重构样板：合法/非法输入的请求 `wire`、回执、错误码与文案都与旧实现逐字节一致。同时把生成物投影、守卫和离线测试面立起来，后续 op 可直接沿用这条垂直路径。

**Blocked by:** 无（可以立刻开始）。

**Status:** completed

- [x] `observe`、`open`/`goto`/`close`/`list` 与 `open` 启动选项（有头/窗口/hosts/解析模式/空闲 TTL，含 CLI 旗标与桥参数）由同一份协议规格校验/物化；用共享向量与 fake-engine 证明合法/非法输入的 `wire`、回执、错误码与文案与旧实现逐字节一致（1a 不引入行为变化，过渡期面绑定显式登记）。
- [x] 桥生成物内嵌零依赖解释器 + 规格/向量/digest；`--check` 自检覆盖 op 映射、旧导出对账、解释器源码零 `import`/`require` 与 TS 语法诊断；`bridge:drift` 以 digest + 行为探针覆盖函数导出，且不再因 `lib/` 未构建而整条跳过。
- [x] `bridge:typecheck` 进入 `check`（或在 `--check` 内按桥 tsconfig 的严格选项自检嵌入源码）；嵌入解释器在桥 tsconfig 下通过。
- [x] 新增纯离线 `verify:session-protocol` lane 挂入 `verify:lanes`；`bridge:test` 对这两个面的向量、拒绝 reason 与工具快照通过。
- [x] 新支持层文件守 maintain 规模（≤800 行/≤150 行）；`session-contract.ts` 若因补界超 800 行，则按同层叶子拆分并保持导出面不变；`verify:import-graph` 通过。
- [x] ADR-0001 §1/§2/§5 的决定落地（零依赖解释器、稀疏 `wire`、生成物只发布桥面 port），MAINLINE seam 登记同步。

依据：ADR-0001《会话协议规格：可执行规格 + 引擎/桥双面 adapter》（1a/1b/1c 与 §3.11）。

## Comments

- dev-01 落地：协议规格/零依赖解释器/共享向量、生成物 + `--check` 自检、引擎/桥/CLI adapter、`verify:session-protocol` lane（44 条向量）、`bridge:drift` 源侧探针与 `bridge:typecheck` 门禁；组合错误优先级已按旧顺序对齐（桥的会话查找/`session_limit`、CLI 分段校验、引擎死页守卫）。生成物逐字嵌入解释器，因此其运行期符号 `PROTOCOL_INTERPRETER` 随源导出（无引擎入口/委托端口）——lead 接受并已同步 ADR/MAINLINE 措辞。
- 验证：`npm run check` exit 0；`npm run verify:session-protocol` OK。改动未提交，留给 lead 审查。
