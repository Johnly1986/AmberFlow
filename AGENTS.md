# AGENTS.md — AmberFlow 工程指南（Agent 指令的唯一内容枢纽）

> 本文件是跨 harness 共享的 Agent 指令**唯一内容出处**：Claude Code 经 `CLAUDE.md`
> 薄壳 `@AGENTS.md` 导入；Cursor / Codex / Copilot 等各自的入口文件也只做指针到这。
> 各 harness 特有机制写在各自的薄壳里，不写在这里。
> 引用纪律：命令表的唯一出处是 `src/cli/registry.ts`；配置键的唯一出处是
> `src/support/config-schema.ts`；本文件不再手抄这两张表。

## 引擎概述（概述层 · 唯一出处 `src/support/help-map.ts`，勿手抄）

> 以下逐字来自 `OVERVIEW_TEXT`，`npm run prompt-hit` overview 组校验；改概述先改模块。
> 三层提示词系统（概述/工具/提示层）的设计出处见 `docs/PROMPT_SYSTEM.md`。

```text
AmberFlow 是决策引擎主驾的可验证流程引擎：你给目标与值，引擎选元素、执行、核对信号，卡住停驶交接；你把走查落成可重放的 app.mjs，完成只认信号。
什么时候用：真实网站上要证据与完成裁决的流程（采集、提交、巡检、回归）。
从哪开始：amber doctor 体检；checkout 内用 node --experimental-strip-types src/cli/main.ts doctor（裸 amber 不在 PATH，npx amber 会挂住）。
```

## 仓库是什么

决策引擎主驾的可验证浏览器流程引擎（TypeScript，Node ≥ 22.6）：计划由人给出，引擎逐步选元素、执行、核对信号；模型只做选择/风险/完成票，不生成动作。应用只有一种格式：`$AMBERFLOW_HOME/apps/<id>/app.mjs` 的 `meta` + `flow(ctx)` 脚本。仓库不包含单元测试（唯一例外：DSH 桥 fake-engine 透传 harness，`integrations/dsh-bridge/test/`，`npm run bridge:test`，进程内 stdio 桩、不启浏览器/不联网）、复刻站、内置应用或真实站点冻结证据；离线夹具仅用于非门禁本地等价验证（`fixtures/engine/`：`verify:offline` 抽取面 + `verify:runtime:offline` 运行期 lane），不进 `npm run check`；验证由 `online/` 真实站点套件承担。

## 命令

```bash
npm ci
npx playwright install chromium
npm run doctor                         # 环境 / 配置 / 决策源体检
npm run check                          # precheck + 契约生成物一致性 + typecheck + 配置/schema 一致性 + 提示词/站点词/泄露/示例/行锚/截断记账 + maintain/split + test:validate + 含 decision run-parity（chromium 必需）（PR 门禁）
npm run verify:offline                 # 非门禁等价验证（fixtures 抽取面；需 chromium，不进 check）
npm run verify:runtime:offline         # 非门禁运行期等价 lane（fixtures + BrowserMiddleware.run；需 chromium）
npm run verify:pilot                  # 非门禁：PILOTED_WALKTHROUGH §3.2 走查验收矩阵（停因/兜底/危险拒绝/降级；需 chromium）
npm run verify:pilot-loop              # 非门禁：P0 产物链 lane（pilot 动作→会话 record→export 骨架 dry 通过；需 chromium）
npm run verify:lanes                   # 非门禁：顺序跑本批证据面 27 条 lane（需 chromium；清单见「测试」节）
npm run test -- --tier smoke         # 真实站点快速可达性
npm run test -- --tier core          # 短流程
npm run test -- --tier deep          # 长流程
npm run test -- --tier probe         # 风控/可达性探针，非门禁
npm run test -- --case <id> --headful
npm start -- --goal "..." --url ...    # 一次性目标：演示 → 计划 → 执行
# ⚠ 在 checkout 目录里 `npx amber …` 会**解析到远端同名包**（npm 上的 amber 是无关实现，表现为挂住/跑错程序）：
# 本包的 bin 没链进 node_modules/.bin。就地可用的等价形式（下面每条 npx 行都适用）：
#   node --experimental-strip-types src/cli/main.ts <命令> …     或全局 `npm link` 后用 `amber …`
npx amber inspect --url <URL> --json   # 只读观察；写 done/act 之前先看这一页真的长什么样
npx amber apps new <id> --url <URL>    # 生成 flow 骨架（$AMBERFLOW_HOME/apps/<id>/app.mjs）
npx amber apps check <id>              # 加载 + dry 调用序列校验
npx amber apps explain <id>            # dry 调用序列
npx amber run <id> --trace             # 运行 flow 应用
npm run apps -- --app <id>             # 用户作用域应用（同一运行器）
npm run learn                          # 演示一次，录成应用
npx amber record https://<页面> --name <id>   # 同一入口的 CLI 形式
npm run model:fetch -- --from <url|路径>
npm run picker-server                 # DEPRECATED（P2-2.3）：MV3 extension 已删除；2.0.x 保留、2.1.0 移除，期间不新增消费者
```

`npm run test` 是真实站点套件，不是单元测试；没有 `npm run verify`。PR 门禁只走 `npm run check`（需本机 chromium：`npx playwright install chromium`），真实站点回归走 `npm run test`（声明数据在 `online/`）。

> 应用运行优先走桥工具（`amberflow_run`）：桥用**部署配置**的决策三件套；CLI 直跑读本机用户配置，
> 两者可能不同——`amber doctor` 缺省对在线决策源发一次最小 ask 探针，401/403 会直接点出来。

## 应用模型

- 只有一种格式：`$AMBERFLOW_HOME/apps/<id>/app.mjs`（也接受 `app.js` / `app.ts`），导出 `meta(kit)` 与 `flow(ctx)`。
- `meta` 是唯一声明面（id/label/goal/hosts/slots/requiredSlots/secretSlots/sources/device/site/notes/policy/pace/invariants/recordedFrom/generatedFrom）；未知字段加载期报错。
- 流程默认由决策语句组成（`ctx.step(goal, { done })`）；控制流只用于真实分支/循环/重试。没有静态步骤表。
- `ctx.step(goal, { id?, act?, done, url?, slots?, when?, timeoutMs? })`；`done` 必填，`act` 省略 = 引擎决策目标（默认决策语句写法）。`id` 进 trace / `step_traces` / failure；`ctx.fail(code, reason)` 抛结构化停因。
- `amber run --max-steps N` 是 `ctx.step` / `ctx.arrive` 的执行预算，不是“从第 N 步开始”；用满时 `status=partial`、exit 0、`verified=false`。
- 仓库 `apps/`（若存在）只是开发夹具；没有内置 demo 应用。应用正文以用户目录里的 `app.mjs` 为准。
- 硬编码 hint/URL/业务值只作为必要锚点/数据：优先 `meta.site.pages` + `ctx.openPage`、`meta.slots`/`ctx.source`，不要把选择逻辑写死在流程里。
- Agent / DSH 桥的稳定契约见 `docs/AGENT_INTERFACE.md`；作者指南见 `docs/APP_SCRIPT_AUTHORING.md`。

## 测试

`online/` 是唯一测试声明层：

```
online/sites/*.json
online/cases/smoke/*.json
online/cases/core/*.json
online/cases/deep/*.json
online/cases/probe/*.json
```

- Case 只能引用真实 `http(s)` URL；`file://` 与旧夹具路径在 `src/online/case.ts` 加载期拒绝。
- 非 probe 至少一条结束态 `invariant`；`subgoals` 复用 `TaskPlan` 语法。
- 日期用 `{{today}}` / `{{today+7d}}` / `{{next_monday}}`；凭据只允许 `{{env:NAME|default}}`。
- 运行证据写 `$AMBERFLOW_HOME/online-runs/<run-id>/`，**不要提交**；失败截图/DOM 只作为本次观察。
- 退出码 0 全过、1 真失败、2 校验/用法、3 blocked/unreachable/未执行（跳过 ≠ 通过）。
- 不绕过反爬（不伪造指纹、不轮换代理、不规避风控/速率限制）；验证环节（登录/2FA/验证码等）可在用户授权下代过；凭据可由用户在本机配置/环境变量/受支持的凭据存储中保存、引擎按名读取，明文凭据不得进入用例/产物/仓库；探针只记录环境事实。

非门禁证据 lane（本地 fixtures / 静态源码，不是完成裁决；单条 script = `verify:<lane>`，脚本清单唯一出处是 `package.json`）：

- 抽取/运行期：`verify:offline`（16 个夹具页的抽取面，比较按元素身份归一、ref 编号漂移不算差异）、`verify:runtime:offline`（唯一执行循环 8 场景）
- 编排/话术：`verify:run-execution`（四源归一化产物 vs golden；池构成/排序/容量变更后须重录基线）、`golden-manual`（六条人工路径话术基线；静态源码扫描，毫秒级）
- 会话/动作面：`verify:act-lock`、`verify:session-range`、`verify:session-drive`、`verify:poolless-actions`、`verify:dedup-controls`、`verify:frame-budget`、`verify:frame-exempt`、`verify:walk-r1`
- 决策/结果面：`verify:app-stop-context`、`verify:decision-accounting`、`verify:decision-ask-parity`、`verify:decision-endpoint-parity`（端点归一化差异白名单）、`verify:decision-headers`（SystemOne 线面：额外请求头真的上路——路由头与 Authorization 分离、坏配置降级不崩；闭集只认题面键——池内题面外判 null / `decision.options` = 题面行数 / `askChoice` 同纪律）、`verify:run-view-parity`（agent/桥 run 视图差异白名单）
- 规则/词面：`verify:rule-vocab`（规则词面归一单源 + 泛化/过拟合护栏：正向命中、明确内容词反例、无关场景反例、纯通用按钮反例、无新词面）、`verify:role-within-hints`（候选生成第 7 档「角色词 + 祖先锚」：单字符 label 正靶、无锚/非法段不产、4 段上限、label 可用与 div 不产、submit 偏好 fail-closed、E7 外层补偿、既有 7 档候选固定期望串回归；合成池、19 断言、毫秒级）
- 走查/产物链：`verify:pilot-loop`（pilot 的 `type:"drive"` 行 → 会话 `--record` 平铺行 → `export` 骨架过 `apps check` 同源 dry；含格式判别与纯证据 trace 零动作）
- 失败路径/校验：`verify:record-failure`（`--record` 写失败不崩）、`verify:ctx-validate`（extract maxItems 等入参）、`verify:rehydrate-rescan`（strict-miss 重扫证据）、`verify:act-failure-evidence`（遮挡宽扫发放正反向 + 落空 diag 有界归档 + 会话修复记忆 A/B/C/D 四跑 + 关闭词四值 + `ON` 大小写：默认 off 零新键 / 提示不自动执行 / 只落 `$AMBERFLOW_HOME`）、`verify:element-eval-timeout`（元素卸载时取证读取限时返回：30s 默认超时黑洞的正反向自证）、`verify:kill-tree`（POSIX 引擎进程组杀树：正常 killTree 带走孙进程 / 引擎崩溃后 terminate(dead) 仍杀组 / 组已散时幂等不抛；win32 skip）
- 静态结构：`verify:import-graph`（按 MAINLINE §1.1 目录→层映射静态扫描：禁向上 import（§1.2 反向边白名单 engine↔model）、`src/data` 值环必须为 0、`src/model/**` 不得 import `src/flow/**`、**全图值 SCC ⊆ 允许清单**（仅 engine 唯一执行循环 5 节点阶段拆分组；import type / 再导出 / 动态 import 不进 SCC））
- 聚合：`npm run verify:lanes` 顺序跑上述 27 条（不含较重的 `verify:runtime:offline`），任一红即停。

## 架构

- `src/engine/executor.ts`：唯一执行循环 `BrowserMiddleware.run`。不要为应用层/线上套件另写执行器。
- `src/engine/signals.ts`：完成信号语言；`checkSignal` 同时回答“完成”和“when 是否适用”。
- `src/engine/plan.ts` / `planner.ts`：TaskPlan、PlanningRules、`runPlan`、`runSubgoalWithRetries`。
- `src/app/app-script.ts`：`loadScriptApp`（import → `meta(kit)` → `lowerMeta` → `validateApp`）与 `dryRunFlow`。
- `src/app/app-meta.ts`：`meta` → 内部 IR 的唯一字段映射；未知字段在此拒绝。
- `src/app/ctx.ts`：`flow(ctx)` 的唯一运行期面（`step` / `arrive` / `manual` / `run` / `read` / `extract` / `done` / `fail` / 预算 / `meta.pace`）。
- `src/engine/run-execution.ts`：S1 执行内核 `runExecution(deps, source)` 组合根（SessionLease / RunScope / 执行器装配入口 / pace 时钟 / attempt 账本 / 停因分类 / artifact 交接）；flow/declared-flow/plan/suite 四源适配器共用，不承接重试/sleep/业务判定。
- `src/app/app-runner.ts`：`runScriptApp` 经 `runExecution` 跑脚本、在 `ctx.done()` 验收不变量、写 trace / result / report。
- `src/app/`：适配器、轨迹、数据集与运行器；应用层只有 flow 这一种作者模型。
- `src/flow/signal-induction.ts`：从演示 before/after 归纳候选信号（录制用）。
- `src/model/`：决策提供者、SystemOne/OpenAI Decisions、缓存、学习、ONNX。
- `src/cli/`：amber 命令与 `test` 入口。`src/cli/registry.ts` 是帮助与命令表的唯一出处。
- `src/online/`：线上用例加载、校验、运行、独立 oracle、证据。
- `src/data/datasource.ts`：通用数据腿；站点知识放配置，不写进引擎。

## 决策模型配置

线上只用三件套：`AMBERFLOW_DECISION_BASE_URL` / `_MODEL` / `_API_KEY`。有地址即线上；无地址用本地 `laya-onnx`，`AMBERFLOW_DECISION_MODEL=english|multilingual` 选 checkpoint。`AMBERFLOW_DECISION_PROTOCOL` 可选覆盖协议；`--provider` 仅本次实验/消融，不写进配置。详细说明 `docs/DECISION_SERVICE_CONFIG.md`。

## 硬规则

- 完成只认信号；模型 done 票只是 advisory。
- 值只来自计划/观察；缺值返回 `needs_value`，不猜。
- 动作失败/不可达/配置错误变成结构化结果与 trace，不抛裸栈给用户。
- 危险工具步必须干跑 + 人类确认；默认拒绝。
- **浏览器腿（M0 起默认安全）**：应用批量运行给执行器装的 `confirmFn` 缺省按干跑证据拒绝破坏性动作；`--confirm-unsafe` 或 `AMBERFLOW_CONFIRM_SAFE=0` 才恢复旧的「风险只记录不阻断」（`src/app/app-runner.ts` 的 `confirmSafe` 分支）。执行器自带的拒绝型 `DEFAULT_CONFIRM` 仍只在没人覆盖它时生效。
- 人工步不自动过；非 TTY 不假装有人。
- 凭据由用户在本机配置/环境变量/受支持的凭据存储中保存，引擎按名读取（本机配置文件已被 .gitignore）；用例里只允许 env 占位符，任何明文凭据不得进入用例/产物/仓库。
- 敏感槽位在 `meta.secretSlots` 声明（加载期校验必须是已声明槽位）；result/report/stdout/dry 输出前一律掩码为 `***`。`--slot k=v` 的明文会进进程参数/桥 argv，敏感值用 `--slot-file`（JSON）或 env/本机配置。
- 运行产物、截图、DOM、真实站点记录不进仓库；`.gitignore` 已覆盖 `online-runs/`。
- 新增站点/用例优先写成数据；共享层不认识具体站点。
- 应用脚本是进程内任意代码：信任边界 = “用户作用域 + 不放仓库”；结果带 `script_sha256`，沙箱未做。

## 注释规约

注释解释**代码本身说不出来的事**，不是变更日志。历史归宿是 `CHANGELOG.md`（不新建 `docs/DECISIONS.md`）；设计取舍进既有 docs 设计文档。中英文注释同规。

- **写**：契约与不变量（必填/缺省语义、fail-closed 边界）、安全语义（红线/掩码/危险动作）、非显然 why（为什么必须 A 不能 B、踩过的约束）、符号指针（"唯一出处 = `rules.anchorChainMatch`"）。
- **不写**：日期戳（`2026-xx-xx`）；方案/批次编号（`Fxx` / `批 N` / `task-N` / `L1` / `C1`——实施记录进 CHANGELOG，代码里只在必要时引用已存在的编号，且必须能在 `CHANGELOG.md` 或 `src/cli/schema-gen.ts` 解析）；行号锚点（`executor.ts:1234` / `L1234`——改指符号名，行号必然漂移）；变更叙事（"以前/现在改成/旧实现是"——`git log` / `git blame` 是权威）。
- **失效引用**：不得引用仓库中不存在的文件、测试或套件（已删除的回归套件、缺失的 docs、旧 `src/app/**` 路径）；写引用前先确认目标存在。
- **TODO/FIXME**：默认禁止；确需遗留时必须在 CHANGELOG 或 issue 有归属，注释只写"待办 → 归属"，不写裸 TODO。

## 文档

`README.md`、`ARCHITECTURE.md`、`docs/AGENT_INTERFACE.md`、`docs/APP_SCRIPT_AUTHORING.md`、`docs/MANUAL_STEPS_AND_PACE.md`、`docs/DECISION_SERVICE_CONFIG.md`、`docs/PROMPT_SYSTEM.md`（三层提示词系统设计与审查记录）、`docs/ROW_ANCHOR_HINT_PLAN.md` / `docs/ROW_INDEX_HINT_PLAN.md`（行锚 `in-row:` / `row-index:` 两方案 v1.0 已实施 + 实施记录）、`docs/INTERVENTION_RESCUE_MODULE.md`（2026-11-12 介入/救援中断模块设计方案：产品+架构双视角研判合成；**v1 实施完成（2026-11-17）——步 0-5 落地，含 --rescue 真实 result.rescue 默认切换**；captcha/credential 二期）、`docs/DECISION_CONTEXT_CONTRACT.md`（决策上下文契约 v1.0 已实施：上文 L0–L4 分层闭集/溯源强制/有界裁剪序/裁决权不变；DC1–DC6 条款落地，契约 v6（question kind 闭集），实施记录见 CHANGELOG 与文件内复核记录）、`docs/SESSION_TAX_REDUCTION_PLAN.md`（会话操作税削减方案：盲测复盘 S1–S5/O1，滚动容器寻址/extract 稳定读/act 导航事实/行锚漂移提示/观察面截断/编排划界）、`docs/BACKLOG.md`（工程优化待办：决策入口统一/候选列表应用层化/候选窗口指数递增）、`docs/MAINLINE.md`（依赖分层 L0–L6+L1.5 / 执行阶段 S0–S5 / 三类入口 / seam 冻结表；`npm run maintain:check` 的 mainline 组校验）、`docs/P2_READINESS.md`（P2 决策请求包：发布/冻结、INTERVENTION 收尾、BACKLOG #2/#3/#4 顺序、freeze window 参数；含推荐与回执表）、`docs/IMPROVEMENT_PLAN.md`（2026-11-17 可维护性/可扩展性治理方案 v2.1：五项问题→五条治理线 + 证据 lane/门禁 + 条件化 P0/P1/P2 路线图；已过架构评审，记录见 `docs/IMPROVEMENT_PLAN_REVIEW.md`；基线 `main @ 91bf379`；**P0/P1/P2 已收口（2026-11-17；P2 出口核对见其 §6.5；§6.5 D 四项条件项 + 桥 TS2375 已由 §6.10 收口；仅余 ctx conformance/handler 内化（BACKLOG #3 已于 2026-11-24 完成））**；取代 2026-11-10 v1）、`docs/WALKTHROUGH_TAKEOVER_ASSESSMENT.md`（走查画像与「决策模型主驾 / Agent 副驾」可行性研判：流程图 + 闭集清单 + 产品/架构双视角 + 反事实推演；P0-① 元素求值限时已实施）、`docs/DECISION_ENGINE_TREE_DESIGN.md`（决策引擎分层设计 v5：引擎层拥状态机执行器与状态契约 × 应用层挂决策树（状态+转移表）× 应用实例挂参数；节点=状态、结果驱动转移（有限状态机），12 停因即交接终态原因闭集，`AppAdapter` 为既有先例）、`docs/DECISION_ENGINE_ROADMAP.md`（实施计划与预期：F0–F3 排期、每阶段可测预期、三条诚实声明与延后项复活条件）、`docs/MAIN_DRIVER_DIRECTION.md`（决策引擎主驾 / Agent 副驾·护栏的方向性行动建议：三视角研判合成、五个断点、五契约、P0–P5 排序、指标与反指标、两周证伪包）、`docs/MAIN_DRIVER_IMPLEMENTATION_PLAN.md`（上述方向的实施方案：D1–D11 设计决定、P0–P4 工作项/验收/回滚、契约五处同步清单、三条新 lane、排期与 go/no-go 门；新站点默认 L1 已定；§15 增补「drive 为主 / 副驾为辅」的走查成本削减 L1 计划）、`docs/DRIVE_ADOPTION_REVIEW.md`（让 Agent 能正常使用 drive 的架构评审：三轮子代理实测与 token 模型、根因分类、方案对比、P0 落地清单与实施记录）。不要引用已删除的旧报告/基准/应用清单。
