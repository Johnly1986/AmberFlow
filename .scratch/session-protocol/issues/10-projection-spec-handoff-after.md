# 10: 批 2 投影规格化：handoff + after

**What to build:** 把 `handoff` 与 `after` 两块响应投影改成声明式投影规格 + 共用 projector，保持 producer/engine/bridge 三层 cap 语义与回执字节不变；删除桥上的逐字段复制、手写数字和生成器对这两块的源码文本扫描。

**Blocked by:** 03（1a 收尾）、04（错误对象与渲染）、05（等待/提取）、06（观察/截图）、07（动作/驾驶/启动语义）、08（未知键灰度）。

**Status:** completed

- [x] 新建声明式投影规格 + 共用 projector，使 `handoff` 与 `after` 的三层 cap 语义、回执字节与现状一致；三列 cap 表/after cap 行迁入或由规格派生，旧表其余 11 块留待后续。
- [x] 桥 `driveHandoff`/`afterEvidence`/`postReadEvidence`/`postExtractEvidence` 的逐字段复制与 4 个手写数字（3/5/24/40）删除；生成器对这两块的源码文本扫描删除或改扫规格，行为断言保留。
- [x] 规格/解释器/投影同样投影进桥生成物；`--check` 字节比较、digest/行为探针、`bridge:test` 与 `verify:session-protocol`/`verify:session-drive`/`verify:act-post` 回归通过。
- [x] 两块的行为差异被显式记录或修复；不改变其余证据块与 ElementView。
- [x] 相关文档/ADR 实施记录更新（或由 09 收尾）。

依据：ADR-0001《会话协议规格：可执行规格 + 引擎/桥双面 adapter》（§7 批 2）。

## 实施记录（本批已落盘）

- 规格/共用 projector：`src/support/session-projection.ts`（handoff 三层 cap 表 + 规则/每面排序 + `projectHandoff`/`projectFrameExclusions`）与同层 `src/support/session-projection-after.ts`（after cap + `projectAfter`/`projectPostRead`/`projectPostExtractEngine`/`projectPostExtractBridge`）。两文件零 import/require、无 I/O，均 ≤800 行。
- cap 单源：`SESSION_HANDOFF_CAP_TABLE` 与 `SESSION_AFTER_CAP_TABLE` 迁入上两模块；`session-contract.ts` 仅 re-export / 把 `SESSION_EVIDENCE_CAP_TABLE.after` 指向规格；旧表其余 11 块原样保留。
- 引擎：`session-driver-projection.ts` 的 `projectHandoff`/`projectFrameExclusions` 改薄包装共用 projector（保留旧导出面与 `COMPLETION_UNJUDGED_WARNING`）；`session-act-post.ts` 的 `projectRead`/`projectExtract`/`boundRows`/`shrinkRow` 等删除改调共用子 projector；`session-runtime-evidence.ts` 的 `observeAfter` 构造原始事实后交 `projectAfter`（删除原地裁剪/`admittedFacts`/`settledFact`）。
- 桥：`session.ts` 删除 `driveHandoff`/`liftedHandoffFacts`/`afterEvidence`/`postReadEvidence`/`postExtractEvidence` 与手写数字 3/5/24/40；`drive`/事件 handoff、`act` after、`frameExclusions` 改调生成物的共用 projector。
- 生成物：新增 `integrations/dsh-bridge/src/session-projection.generated.ts`（两源逐字嵌入 + `BRIDGE_SESSION_PROJECTION_SPEC` + digest）。生成器 `--check` 字节比较；`checkProjectionSpec()` 做源零依赖、规则/排序/cap 引用一致、桥面 handoff 满载双向覆盖与 bridge 列 cap、after 两面键序/裁剪/引擎子 projector 行为自检。删除 `checkHandoffProjection` 与 `EVIDENCE_PROJECTIONS.after` 源码文本扫描；其余 11 块扫描与既有行为断言全部保留。`check-generated-drift.mjs` 增投影 digest/spec 与源↔生成物行为探针；bridge lib 重建后 `bridge:drift` 通过。

### 行为差异记录（保留现状字节，不静默修复）

以下为两块在迁移前就存在的引擎面/桥面差异；声明式规格在 `face` 维度显式保留它们（未改任何既有回执字节）：

handoff：
1. 顶层键顺序两面不同（引擎按停因/摘要序，桥按传输序）；规格里以 `engineOrder`/`bridgeOrder` 两张排序表保留。
2. 引擎恒发空 `evidence_refs:{}`、`what_would_unblock:[]` 等部分默认键；桥对空对象/空数组/空数组项省略（如 `resume_actions`/`unblock_actions`/`top_k`/`frames_excluded`/`weak_picks`/`ledger`/`pool_window`/`evidence_refs`）。
3. `routeFactsOf`：引擎 `from_url`/`wall[].host`/`wall[].path` 用 `slice(0,n)+"…"`（结果 n+1 字符，表 engine 列记 n）；桥 `clip` 恰 n 字符。`stop_reason`/`route_kind`/`low_confidence_kind` 引擎面原样透传、桥面按 32 裁。
4. `precondition_named.name`：引擎原样不裁（表 engine=20），桥裁到 20；`evidence` 两面均 200。
5. `top_k`：引擎对数组项盲取并四舍五入 score 到 3 位小数；桥过滤非对象项与非空 ref、score 原样/缺省 0。合法 producer 输入下两面一致。
6. `model_abstain` / `observation`：引擎 `isObj` 后拷贝固定键；桥要求所有登记键均为数值类型才输出。
7. `wall`：引擎 `isObj` 后对 host/path 强转+plusEllipsis；桥要求对象、非字符串补 `""` 后恰 cap 裁剪。
8. `frames_excluded`：引擎要求 `index` 为有限数、origin 强转裁剪；桥 `index` 仅要求 number、origin 非字符串补 `""`。`started`/事件共用同一实现（按 face 分支）。
9. `resume_actions`/`unblock_actions`：引擎输入 defined 即输出数组（可空、不过滤非对象项）；桥要求数组、过滤非对象项、空则省略。
10. `weak_picks`：引擎不过滤行类型、`picked_by` 原样（engine 列 null）；桥按字段类型收集、`picked_by` 裁 20。
11. `evidence_refs`：引擎每项裁 400 且恒返回对象；桥只收字符串、原样不裁、空则省略。
12. `ledger`/`forbidden`/`pool_window`：引擎截断 8/40/3 且 ledger tries 要求有限数；桥只做形状校验不截断、tries 仅 number；`forbidden` 空数组两面都保留、空 ledger/pool 省略。
13. `why_stuck.evidence`：引擎超 900 退化为 `{truncated:true,keys:[…≤8，保定位键]}`；桥面整体丢弃 evidence、只留 `summary`（桥 cap 300）。
14. `final_signal`/`signal_source`/`abstain_reason`：引擎对 defined 值强转字符串再裁；桥只接字符串（`final_signal` 另保留 null）。
15. unjudged 警告：摘要按引擎 400 先裁、再按桥列 300 收窄后接 ` — <warning>`；`summary` 总长 ≤300。

after：
1. 直接喂畸形 `extract`：引擎 `boundRows` 预算 `extractMaxChars-4`、非对象行标 `rows_truncated`、首行超预算 shrink、非标量 cell 转字符串裁 2000；桥 `postExtractEvidence` 预算 `extractMaxChars-2`、跳过非对象行不标记、不 shrink、丢弃非标量 cell。合法引擎输出（已裁剪）再过桥字节稳定。
2. 直接喂畸形 `read`：引擎 `projectRead` 做 `matched_zero` 转换并用 `req` 兜底 what/selector；桥 `postReadEvidence` 只复制且 `matched_zero` 原样。合法引擎 read 再过桥字节稳定。
3. 引擎 `runPostRead`/`runPostExtract` 的 exec 抛错 catch 路径直接返回 `{ok:false,code,reason}`（无 `what`/`selector` 等）；正常执行但结果 `ok:false` 走 projector 带完整字段；差异保留。
4. `settled.waited_ms` 小数：引擎保留原值，桥面 `Math.max(0, Math.round(waited))` 取整（producer 正常为整数毫秒）；`admitted` 引擎事实源是 observe 的 `elements`，投影键为 `admitted`；桥面源是引擎已投影的 `admitted`（spec 以 `sourceByFace` 显式区分）。
5. `post:true` 才追加 `settled`/`region_text`/`admitted` 并把 `title` 裁到 200；`post:false`/缺省仍只回 `url`/`counts`/`truncated`/`title`（title 不裁）逐字节不变；`post:{read?,extract?}` 追加子块、不追加 settled/region/admitted；桥面对含 read/extract 的输入在 `post:false` 时仍保留子块（cap 不依赖 post 开关）。
6. 引擎 `projectAfter` 假定 `read`/`extract` 已由 `runActPost` 子 projector 处理（如实拷贝）；桥面收到的是引擎 after，按桥面 cap 再投影。

## Comments

- dev-01 落地：批 2 投影规格化完成（`session-projection.ts` + `session-projection-after.ts` + 桥生成物 `session-projection.generated.ts`）；桥逐字段复制与手写数字（3/5/24/40）删除，生成器 handoff/after 源码文本扫描删除并新增 `checkProjectionSpec`/`--check` 字节比较/`bridge:drift` 投影探针，既有行为断言保留。两块既有行为差异共 21 条全部保留现状字节并记录于本文件；其余 11 块证据与 ElementView 未迁移。
- Lead 复核：独立复跑 `npm run check` exit 0、`verify:session-protocol` OK（255 条向量 + 投影源↔生成物行为断言）；A/B 状态未变；ADR/MAINLINE/CHANGELOG 的批 2 实施记录已由 lead 同步。

- 复核/批 B 补记：`session-projection-after.ts` 的引擎面 `after.read`/`after.extract` 仍是 `{...value}` 直通，已在源注释写明前提（`runActPost` 已用子 projector 投影、不得二次重算覆盖 `value_truncated`/`rows_truncated`），并在 `verify:session-protocol` 增逐字节直通断言（引擎面投影结果 === `projectPostRead/ExtractEngine` 输出且截断标记保留）。`ABSTAIN_REASON_MAX_CHARS` 单源迁到 `session-projection.ts`（`session-contract.ts` re-export），不影响回执字节。
