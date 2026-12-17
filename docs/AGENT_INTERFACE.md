# Agent 接口（脚本化应用）

状态：现行接口。应用流程只有一种作者模型——`apps/<id>/app.mjs` 里的 `flow(ctx)`。
范围：DSH 桥工具、`amber` CLI、应用运行结果的 Agent 视图。
不在范围：执行器内部算法、决策模型协议、线上测试用例格式。

---

## 0. 单一模型

应用是**用户作用域的一段 JS 流程**，不是 JSON 声明：

```text
$AMBERFLOW_HOME/apps/<id>/app.mjs
  export const meta = (kit) => ({ id, label, goal, hosts, slots, invariants, ... })
  export async function flow(ctx) { ... }
```

- 流程默认由**决策语句**组成：一次 `ctx.step(goal, { done, ... })` 只写“要达到什么”和“怎么算完成”；
  点哪里由引擎的规则/决策层决定。`act`（`ctx.hint`/命令闭集）是可选锚点，不是默认写法。
- 控制流仍是脚本：分支是 `if`，循环是 `for`，重试是 `while`，子流程是函数；只用于真实业务分支，不用来手写引擎已能决策的选元素逻辑。
- 引擎只负责“一步之内”：元素池、目标解析、闸门、动作、完成信号、证据。
- 完成只认 `ctx.step(..., { done })` / `ctx.arrive(..., { done })` / `ctx.done()` 的信号；
  人工步用 `ctx.manual(desc, { done, instructions?, id? })`，`{manual:true}` 是人自证，
  DOM 信号会在人确认后再验一遍。
- `meta` 只描述应用级事实：允许的主机、槽位、站点角色、策略、节奏、结束态不变量、血统。
- 应用目录里不再有 `pack.json`，不再有 `@amberflow:declarative-data`，不再有 `flow.json` 语义模板。

**不存在**“按步骤序号定位/编辑流程”的接口。脚本没有静态步骤表，步骤是运行期事实；
调试靠 `ctx.step` 的 `id`、dry-run 调用序列、trace 和执行预算。

---

## 1. 作者与调试回路

```text
apps list → app_show（路径 + 当前源码）→ 编辑 app.mjs
          → app_check（加载 + dry 调用序列校验）
          → inspect（CLI `amber inspect`：看真实页面，给 hint 候选）
          → explain（dry 调用序列）
          → run --max-steps 1 --trace（执行预算，拿结构化反馈）
          → run（完整运行）
          → test（回归）
```

- `app_check` 不打开浏览器：它证明的是“脚本能加载、调用序列合法、信号/命令/槽位可校验”，
  不证明页面状态会成立。**dry 会真实执行 flow 脚本体**：浏览器调用被合成、不访问网络，
  但脚本自身的文件/进程副作用会真的发生（check 输出带一行提示；JSON 面 `data.dry_semantics`）。
  脚本两面判据用 `ctx.runtime.dry`（dry/replay `true`、真跑 `false`）；`epoch === 0` 不作 dry 判据。
  `app_create` 的骨架含「卡点→能力」cookbook 速查段；会话内实时观察用 `ctx.observe()`。
- `inspect` 只读：标题、URL、有界元素、候选 hint；`--json` 另带只读的可访问性树证据块 `ax`（浏览器 AX role/name/focusable/disabled + `not_in_pool` 近似口径，不进池/匹配/模型/运行路径）；不点击、不输入、不调模型。**inspect 是独立一次性会话**（新开浏览器、不 attach 运行会话）——会话内实时看当前页用应用内 `ctx.observe()`。元素行带 `frame_origin`/`frame_path`（帧链）；`hint_candidates` 在多 frame 同名场景会给 `<label> frame:<origin>` 或 ≤4 段完整链候选，同文案重复组会给 `<label> in-row:<token>` 行锚候选（F82），内容不可分网格会给 `<label> row-index:N` 顺序行锚候选（F83）；`structure_path`（若出现）只是诊断证据（`structure_unstable:true`，动态页面可能失效）——**不是 hint，不可照抄**。
- 走查（写应用前把流程走通）：四种走查面见 `docs/APP_SCRIPT_AUTHORING.md` §0.5——探针链 /
  plan 面草稿 / `amber run --walk` / `amber session` 的 drive 系列 op（模型驾驶 + Agent 兜底；
  协议与交接块见 §3.3；桥面走查入口已收敛到 `amberflow_session`）。pilot 产物带 `pilot:true`，
  **走查通过 ≠ 应用通过**；走通后用 `amber session export`（会话 `--record` 轨迹）导出 app.mjs：
  缺省只出骨架（done 是占位符）；`--induce` 用会话捕获的 before/after 快照归纳 done，
  `--final-signal` 映射成 `meta.invariants[0]`；未归纳步缺省失败（`--allow-unresolved` 才写 draft）；
  缺 `final_signal` 直接是 draft（不需要该旗标）。
- **learn 录制 hint vs inspect 候选**：learn 的 `hint` 是六形状闭集（可带 `within:#id` / `frame:<origin>` / `in-row:<token>` / `row-index:N` 尾缀，同一 `parseHint`）、属性白名单只认 `test`（→data-test）/`type`/`aria-label`；inspect 的 `hint_candidates` 是引擎经同一个 `hintMatch` 自证过的可照抄结果（输出的就是六形状之一；跨帧同名时可能是 `<label> frame:<origin>` / ≤4 段链，同名组可能是 `<label> within:#id`，同文案重复组可能是 `<label> in-row:<token>`，内容不可分网格可能是 `<label> row-index:N`）。inspect 候选可直接抄进 act/learn；自己挑的属性先过白名单。
- `run --max-steps N` 是**执行预算**，不是“从第 N 步开始”：脚本按自己的控制流执行，
  用满预算时以 `budget_exceeded` 停下，结果带已执行步骤与 trace。
- `run --trace` 把每个 `ctx.step` / `ctx.arrive` 的 `id`、`desc`、URL、结果带进 JSON。
- 失败看 `steps[]` 的第一条失败、`failure`、trace 里第一次 `ok:false` 的 `stop_code/reason`；
  再改 `app.mjs`。没有“只改第 7 步”的旁路——脚本版本就是唯一的流程版本。

脚本里给调试提供两个稳定锚点：

```js
const r = await ctx.step("提交表单", {
  id: "submit-order",                 // 稳定标识，进 trace / steps[] / failure
  done: ctx.judge.url("thanks"),      // 目标/动作由引擎决策
  // act: ctx.hint("button[type=submit]"),  // 可选锚点：只有需要收窄候选时才写
});
if (!r.ok) ctx.fail(r.stopCode ?? "step_failed", r.reason);
```

- `id` 缺省时 trace 仍按执行序号记录，但跨版本对比不稳定；作者接口建议每步给 `id`。
- `ctx.fail(code, reason)` 抛结构化 `StopError`，退出码/状态走引擎既有分类，不抛裸栈。
- 人工步：`const m = await ctx.manual("登录并完成 2FA", { done: { manual: true }, instructions: "..." });`
  非 TTY 且没有注入人工处理器时返回 `stopCode="needs_human"`，不拉有头浏览器；
  TTY 下提示人完成后继续。`meta.pace` 的步/动作间隔由运行器应用。

---

## 2. CLI 契约

CLI 的 `--json` 输出仍是统一 envelope（`schema_version / command / ok / exit_code / data? /
error?（错误码在 error.code） / diagnostics / next`）。以下是 `data` 的关键字段。

### `amber apps list --json`

```json
{
  "apps": [
    {
      "id": "my-app",
      "label": "我的应用",
      "goal": "一句话目标",
      "path": "/root/.amberflow/apps/my-app/app.mjs",
      "source": "user",
      "kind": "flow",
      "invariants": 2,
      "hosts": ["shop.example.com"],
      "error": null
    }
  ],
  "counts": { "total": 1, "user": 1, "builtin": 0 }
}
```

加载一个脚本会 import 它（用户作用域代码，这是既定信任边界）；列表不启动浏览器、不调模型。

### `amber apps show <id|app.mjs> --json [--code]`

```json
{
  "app": "my-app",
  "label": "我的应用",
  "goal": "一句话目标",
  "path": "/root/.amberflow/apps/my-app/app.mjs",
  "source": "user",
  "script_sha256": "…",
  "plan_sha256": "…",
  "hosts": ["shop.example.com"],
  "slots": { "coupon": "SAVE10" },
  "required_slots": ["coupon"],
  "sources": [],
  "invariants": [{ "id": "on-thanks", "desc": "结束时在感谢页", "signal": { "url_contains": "thanks" } }],
  "policy": {},                           // 可选：只在 meta 声明时出现
  "pace": { "between_steps_ms": 200 },    // 可选：只在 meta 声明时出现
  "code": "export const meta = …",
  "code_truncated": false
}
```

`path` 是唯一可写位置；`code` 只有 `--code` 时返回（桥总是要，便于 Agent 直接看见当前版本）。
`script_sha256` / `plan_sha256` 是“这次改的是哪一版”的版本锚点。

### `amber apps check [<id|app.mjs>] --json`

```json
{
  "checked": 1,
  "ok": false,
  "results": [
    { "app": "my-app", "path": "…/app.mjs", "problems": ["ctx.step: done signal is required"] }
  ]
}
```

退出码 2 = 有问题；0 = 全部通过。`problems` 带脚本路径/行号（能取到时）。

### `amber apps explain <id|app.mjs> --json`

```json
{
  "app": "my-app",
  "goal": "…",
  "path": "…/app.mjs",
  "script_sha256": "…",
  "plan_sha256": "…",
  "problems": [],
  "events": [
    { "i": 1, "call": "open", "desc": null, "url": "https://shop.example.com/", "ok": null },
    { "i": 2, "call": "step", "id": "add-to-cart", "desc": "加入清单", "url": "…", "ok": true }
  ],
  "invariants": [{ "id": "on-thanks", "desc": "…", "signal": {}, "done": "…" }]
}
```

`explain` 是 dry 跑一遍脚本，不开浏览器、不调模型；它展示的是**这一版脚本的调用序列**。

### `amber run <id|app.mjs> --json [--dry-run] [--trace] [--max-steps N]`

`data` 包含 `toAgentRunView` 的稳定字段：

```json
{
  "schema_version": 1,
  "ok": true,
  "status": "passed",
  "verified": true,
  "partial": false,
  "completed": "3 step(s) via flow(ctx)",
  "steps": [{ "index": 1, "id": "open-home", "desc": "打开首页", "status": "done" }],
  "truncated": false,
  "failure": null,
  "invariants": { "held": 2, "total": 2, "failed": [] },
  "artifacts": { "out_dir": "…", "result_json": "…", "report_md": "…" },
  "next": ["amber test --tier smoke", "amber apps show my-app"]
}
```

`status`: `passed | partial | failed | blocked | needs_human | dry`（当前运行视图实际只会产生这几种；类型里的 `invalid` / `skipped` / `infra_error` 是预留位，不应作为当前契约使用）。
`verified` 只在完整运行且所有不变量成立时为 true。
`--max-steps N` 用满预算时 `status=partial`、`verified=false`，`steps` 保留已执行事实。
`--dry-run` 不打开浏览器，返回 `status=dry` 和 dry 调用序列。
决策源退化（`data.provider_degraded` 非空）或某步以 `no_model_runtime` 停下时，`stderr` 与
`next[]` 会追加同一条「两条通道」恢复指引（桥 vs CLI 配置面，见 §3.1）。

### 应用创建/删除

```bash
amber apps new <id> --goal "…" --host shop.example.com [--url https://shop.example.com/] [--dir <目录>] [--print] [--force]
amber apps path <id> [--json]
amber apps remove <id> [--yes] [--force]
```

`apps new` 只生成 `app.mjs` 的 flow 骨架；没有 `--kind` / `--format` / step JSON。

### 已移除的 CLI 面

- `amber apps emit`：flow 没有静态 IR 可展开。
- `amber apps set-step` / `remove-step` / `set-invariant`：JSON/序号编辑随声明式流程一起移除。
- `amber run --only-step` / `--from-step`：脚本没有可按序号跳转的静态段。
- `--format pack` / `--kind data` / `--force-hints off` / `AMBERFLOW_NO_SCRIPTS`：
  没有第二种应用格式，也没有声明层可剥。

---

## 3. DSH 桥工具

桥只做三件事：拼 CLI 参数、解析 JSON envelope、投影有界摘要。业务语义仍在 CLI。

| 工具 | CLI | 用途 |
|---|---|---|
| `amberflow_status` | `amber doctor --json` | 环境、浏览器、模型层级、配置来源；缺省含 ask 探针（`data.provider.ask_probe`，一次最小真实 ask，只诊断）；密钥掩码 |
| `amberflow_apps` | `amber apps list --json` | 列出可运行应用 |
| `amberflow_app_show` | `amber apps show --json --code` | 路径、元数据、当前源码、版本锚点 |
| `amberflow_app_check` | `amber apps check --json` | 加载 + dry 调用序列校验 |
| `amberflow_session` | `amber session` | 跨工具调用保持页面状态的交互式试错会话（`open/goto/observe/explore/act/read/extract/signal/wait_for/snapshot/tab/drive/drive_command/drive_status/drive_close/close/list`）；不判完成、不写 run 结果；`explore` = 一次只读结构测量（零动作、零模型票）；`act` 缺省歧义零动作；`open{goal}` = 打开即起驾驶（**主驾优先**的产品默认路径，回执带 `drive` 子块）；`drive` 系列在**同一 page** 上跑 pilot 驾驶；`drive` 可带 `policy`（只能收紧，`completion.attest` 开终点 consult；caller 不能授 waiver/handoff）（`pilot:true`/`attached:true`，见下） |
| `amberflow_app_create` | `amber apps new … --json` | 生成 flow 骨架 |
| `amberflow_run` | `app-runner`（与 `amber run` 同一运行器） | 运行；**桥用部署配置**决策三件套；`max_steps` 是执行预算，`timeout_sec` 是本次墙钟上限；决策通道故障时结果带恢复指引 |
| `amberflow_learn` | `tools/learn.ts --json --yes`（`npm run learn` 同入口） | 一次录制 → 归纳信号 → 生成 `app.mjs` flow（回放门通过才落盘） |
| `amberflow_test` | `amber test … --json` | 真实站点回归；`max_steps` / `timeout_sec` 与 CLI 对齐 |

**`amberflow_inspect` 存在，但不再对模型暴露**（两派评估后的产品决策：它与 `op:"observe"`
在模型面上抢同一个"观察"槽位）。观察请用 **`amberflow_session` 的 `op:"observe"`**——同一会话内
保持页面状态，拿到 `hint_candidates` 后可直接 `act`；需要**一次性只读页面勘察**（不建会话、含
`ax` 可访问性证据块与只读 CSS `probes`）时，用 CLI **`amber inspect --url <url> --json`**。
工具定义、`ctx.amberflow.inspect` 服务门、`src/cli/commands/inspect.ts` 与 ElementView 合同的
`inspect` face 都原样保留，仅注册面关闭（桥侧开关 `EXPOSE_INSPECT_TOOL`，置 true 即恢复）。

**不再提供** `amberflow_plan`、`amberflow_app_set_step`、`amberflow_app_set_invariant`、
`amberflow_app_remove_step`。Agent 用文件系统读取/编辑 `app.mjs`；桥不写任意代码。

工具描述约定（条数与长度预算由 `npm run prompt-hit` 的 bridge_desc 组**以 warn-only 观测**，本文不抄数字；数量基线漂移只 warn，非门禁；新增/删除描述需重审长度预算）：目标先行——首句 ≤120 字符说明「何时用 + 做什么」；总长目标 ≤600 字符（硬上限 800）；`*_<name>` 参数前缀约定只在 `amberflow_app_check` 描述里声明一次，其它工具不重复；`amber <cmd>` 必须存在于 registry；不写站点/业务专名。**唯一例外是 `amberflow_session` 的 `op` 描述**：它承载主接口四件套的 Purpose / Usage / Example，是唯一需要超过 600 才说得清的一段，硬上限仍是 800。

`amberflow_run` 参数：

```json
{
  "app": "my-app",
  "dry": false,
  "trace": true,
  "max_steps": 3,
  "timeout_sec": 1800,
  "no_sources": false,
  "headful": false,
  "allow_dangerous": false,
  "confirm_safe": true,
  "tiered_hint": false,
  "ablate": null,
  "provider": null,
  "slots": { "coupon": "SAVE10" }
}
```

移除 `site`（没有语义模板门）、`only_step`、`from_step`。

`amberflow_run` 的墙钟上限由桥自己执行（不是引擎 CLI 旗标）：缺省 900 秒（部署配置
`timeoutMs`，15 分钟——真实站点流程本来就慢）；`timeout_sec`（整数，1–7200）只对本次调用
覆盖。超时或被杀的运行通常没有 result/report 工件，桥会在本次 outDir 落盘
`run-killed.json`（app、timedOut、exit_code、killed_at、timeout_ms、stdout/stderr 尾部与
note），并让错误消息引用该路径——已完成步骤的证据至少在目录被 prune 之前可查一次（该文件
与 outDir 一起被 `keepRuns` 清理，prune 策略不因此改变）。长流程（deep 层级、多页）应调大
`timeout_sec` 或拆成小应用，而不是默认在 15 分钟被杀。

`amberflow_test` 参数：

```json
{
  "action": "run",
  "tier": "deep",
  "case": "saucedemo-checkout",
  "site": "saucedemo",
  "headful": false,
  "require_all": false,
  "max_steps": 8,
  "timeout_sec": 60
}
```

`--headful` / `--headless`、`--out`、`--provider`、`--max-steps`、`--timeout` 与
`amber run` 同名同义；`--validate` / `--list` / `--dry-run` / `--tier` / `--case` /
`--site` / `--require-all` 是测试套件专属。

`amberflow_session` 的 `act` 参数（A2 歧义策略）：

```json
{ "op": "act", "session_id": "s-…", "act_op": "click", "target": "关闭",
  "on_ambiguous": "fail" }
```

`on_ambiguous`（`fail` | `act`，缺省 `fail`）：目标 hint 命中多个**不同**候选时——`fail` = **零动作**，
返回 `{ok:false, code:"target_ambiguous", executed:false, ambiguity}`；`ambiguity` 是有界证据
（候选 ≤5；label/class/near ≤40、ref/tag/role ≤16、`suggested_hint` ≤200（B 批：可容 4 段
`frame:` 链）、候选另有 `frame_origin`（≤60，引擎给才有）；另有 `would_act_ref`/
`candidates_total`/`truncated`；`source:"dom_fallback"` 时不给 near/suggested_hint）。判据与
`amber run` 命令步的 `target_ambiguous` **同一份**（`hintCandidates` 非空 && `decided === null` &&
`refs.length > 1`），**run 面不受影响**。`act` = 恢复旧行为（直接执行可行动优先的第一个候选），
仅在复现旧流程/候选确知等价时用。歧义**只停不选**：用 `observe` 的 `hint_candidates` 收窄 `target`
（多 frame 同名时优先用 `<label> frame:<origin>` / 完整链候选），或显式 `on_ambiguous:"act"`
重放——都是人的决定；桥不据此猜测，也不自动重试。

`amberflow_session` 的 `act` 后置回读（`post`，缺省 `false`）：

`act` 的 `after` 缺省只回 `url/counts/truncated/title`。`post` 有三种形态：

1. **`post:true`**：让引擎把**本次动作后已经算出的**事实追加进同一个 `after`（不新增第二个事实源，
   也不新增 `post_state`）：
   - `settled?:{settled,waited_ms,mutations}`：仅 `click`/`check`；来自执行器动作后的稳定门
     `click_settled`（执行器没给该事实 = 键不出现，会话层不重算）。
   - `region_text?:string`：主 frame 正文，≤450 字符（复用决策面 `pageText`，长页保留头尾）。
   - `admitted?:Array<{label,hint}>`：≤5 条，来自本次回读的元素投影；`hint` 是同一份
     `hint_candidates` 里可照抄的候选，`ref` 永不作动作地址。
   - `title` 只在 `post:true` 时截断到 200 字符（`…` 收尾）。
2. **`post:{read?, extract?}`**（对象）：动作成功后在同一 `after` 下回 `after.read` / `after.extract`
   ——一次动作带回后置数据，替代「act 后再起一轮 read/extract」（动作→观察的补读对在 A/B 里 ≥93%
   必须补读）。基础 `after` 仍是缺省四键（**不**追加 `settled`/`region_text`/`admitted`、title 不按
   `post:true` 截断）。子形状：
   - `read`: `{selector, what?:"text"|"value"|"count"|"attr", attr?}`（`what` 缺省 `text`；`attr` 配
     `what:"attr"` 必填）。成功 `after.read` = `{ok:true, what, selector, attr?, value, matched_count?,
     matched_zero?, value_truncated?}`，读值 ≤2000 字符（超限带 `value_truncated:true`）、selector
     ≤300、attr ≤100；失败 = `{ok:false, code, reason, what, selector, attr?}`。**零命中**（非 `count`）
     记为 `ok:false, code:"matched_zero", matched_zero:true, value:null, matched_count:0`（后置读取
     的用途是核对动作效果，选择器没命中必须失败可见；独立 `read` 的 `ok:true,value:null,matched_zero:true`
     口径不变）。
   - `extract`: `{rows, fields, maxItems?, offset?, waitSettled?}`（与 `extract` op 同一批合法键、同一份
     `fields` 闭集校验，含 `selector@attr`）。成功 `after.extract` = 与独立 `extract` 同源的
     `rows/count/capped/max_items/blank_rows/settled…/offset?/total?/has_more?` 加裁剪标记
     `rows_truncated?/cells_truncated?`；投影上界 ≤20 行、每格 ≤2000 字符、整块 rows JSON ≤12000 字符
     （超限如实标 truncated、`count` 为投影行数、裁剪时 `capped/has_more` 置 true；`maxItems` 缺省 20、
     显式 1..500 交既有求值）；失败 = `{ok:false, code, reason, error?}`。**与独立 `extract` 的差别
     要记清**：独立 `extract` 缺省/上限 500 行，模型文本只显示前 20 行但结构化 `rows` 不截；这里的
     `after.extract` 是**独立有界回执**，缺省 20 行、投影硬顶 ≤20 行/≤12000 字符（显式 `maxItems`
     可到 500，但投影仍裁到 20 行并标 `rows_truncated`、`count` 为投影行数）——两套上限不互相替代。
   - **失败隔离**：`after.read`/`after.extract` 失败只落子块 `ok:false`（附 `code`/`reason`），**绝不
     翻转动作的 `ok` 与动作证据**。对象 `post` 对 `click/check/fill/select/hover/scroll/set_range` 成功
     回执生效（`set_range` 原本无 `after`，仅带对象 `post` 时新增）。
3. **`post:false`/缺省**：`after` 的键集与值与之前逐字节一致（`post:true` 也只多旧七键，无 `read`/`extract`）。

- 观察失败/超时只让对应键缺省，不改 `ok`/`changed`/`executed`，也不新增停因。
- 形状：`post` 非法（非 boolean/对象、数组、空对象 `{}`、未知键、`read`/`extract` 子形状非法、
  `fields` 闭集错误、`what` 闭集外、`maxItems`/`offset` 越界、`what:"attr"` 缺 `attr`）=
  `config_error`，且在**动作执行前**拒绝（零动作、`--record` 无动作行、页面不动）。其中 `post` 顶层/
  嵌套未知键闭集由**引擎**规格拒绝；**桥读层只验 `post` 为 boolean/object 并转发**（不本地早拒，引擎
  错误原样透传）；`act` 顶层其它未知键仍 deferred（忽略，运行时等同 ignore、仅审计元数据）。
- 桥渲染：`after.read` 渲染为 `after.read: <what>(<selector>[, attr]) = "<value>"`（失败
  `after.read: FAIL <code> — <subject> — <reason>`）；`after.extract` 渲染为
  `after.extract: N row(s) (flags)` + 行 JSON（有界，超出给 `… +N more`）。

`amberflow_session` 的**传输/就绪证据**（observe 与 act 共用；引擎给了才有，健康路径三个键都不出现）：

- `readiness:{document_state,elements,verdict,pool_verdict?,evidence?,hint?}`：**池为空**时出现
  （池非空 = 缺键）。两种口径**并存**：
  - `document_state` ∈ `loading|interactive|complete|unknown`、`elements`（观察到的元素数）、
    `verdict` ∈ `loading|empty`（`complete` ⇒ `empty`，其余 ⇒ `loading`）——**已发布的兼容口径**，
    键与值域不变（任何按 `verdict==="empty"` / `document_state` 分支的消费方继续可用）；
  - `pool_verdict` ∈ `navigating|not_ready|ready_empty|ready` + `evidence` + `hint`——引擎
    `_poolReadiness`（U3 判档表）的四档判档（唯一判据出处，会话面**只读**、判档失败不阻断动作；
    旧引擎缺这两个键 = 桥不补）。`evidence` 是同一份判据的观测事实：`ready_state` 同上四档、
    `settled`（`null` = 本面没有 settle 证据——observe 不跑 settle，绝不按"已静默"处理）、
    `settle_timed_out`、`pool_size`、`waited_ms`、`budget_ms`（会话面没有池就绪预算，恒 0）、
    `sniff{admitted,focusable,aria,frames,body_text}`，以及 **`settle_sensor:"unavailable"`**
    （settle 传感器读不到页面突变——此时 `settle_timed_out` **不**表示"页面在变"）。`hint` 是有界
    的下一步建议（桥面 ≤200 字符）。整块 ≤600 字符，超限先丢 `hint`、再丢 `evidence`，旧三键恒在。
- `environment:{builtins_clobbered[],probed:true,source}`：页面把 JS 内建换成非原生实现时出现。
  会话面**首次出现传输失败事实时探测一次并缓存**（`open` 不探测 ⇒ 健康会话零额外求值）；
  全部原生 = 缺键。`source` ∈ `snapshot|global|none`（原生别名的来源档：init script 快照 /
  页面自身 / 都拿不到）。
- `attention:{kind,frame_failures[]}`：帧级传输失败事实（与 `ObserveResult.attention` 同一形状）。
  `kind` ∈ `transport_failed|page_builtins_clobbered`；`frame_failures` ≤6 条
  `{frame,pass,kind,error_name?,message_head?}`。**部分子帧失败不影响其余帧的行**；主帧失败且
  0 行时 observe 直接是 `ok:false`（见下）。
- 失败面 `error` 闭集从 `bad_selector` 扩为三值：`bad_selector`（脚本声明错）/ `transport_failed`
  （主帧读取失败：pass reject / 信封被吞 / 结果不可序列化）/ `page_builtins_clobbered`（页面把 JS
  内建换成非原生实现且拿不到可用快照、**零动作**）。桥按同一闭集透传 `error`（不再只认
  `bad_selector`），并在模型可见文本里追加 `readiness:` / `hint:` / `environment:` /
  `attention:` 行——事实只在 JSON 里而不渲染，对调用方等于不存在。

`amberflow_session` 的 `act` 失败现场（B1）：

- `click`/`check` 的被遮挡证据由动作本身给出（探针即点击，无双点）：被覆盖约 0.8s 返回
  `{ok:false, code:"not-actionable-or-covered", actionability:{reason,bbox,blocker,requery}}`；
  探针超时且中心点无覆盖者、5s 重试仍失败 → `code:"action-timeout"` + 同一份 `actionability`。
  非 timeout 异常**不补点**：URL 已变则按已点击返回 `how:"clicked", probe_navigated:true`，否则
  `action_failed`。两个 code 都是既有 skip_reason 词面，不新增 stopCode。
- `screenshot:true`（缺省 `false`）：只在失败时写 `<evidence_dir>/act-<n>-failure.png`，结果只回
  `screenshot_file`。桥对 `actionability` 做有界透传（reason≤200、blocker/requery≤60、bbox 数值），
  模型可见的失败行在 `actionability` 存在时追加 `blocked by <blocker> (requery=…)`。

`amberflow_session` 的 `act` 落空判别（A4）：

- `target_not_found` 现在带 `diagnostics`（有界事实，不猜）：`target`/`pool_size`/`hint_shape`/
  `hint_len` + `candidates[]`（池内同档候选，≤5）/ `near[]`（池内词面近似，≤5，带 `why`）/
  `rejected[]`（池外回退扫描到但不可见，≤3，`why:"not visible"`）；`reason` 末尾另有一行
  `判别: …`（主 reason 前缀与停因码不变）。桥只做有界透传（candidates ≤3、near ≤3、
  rejected ≤2、label ≤40），模型可见的失败行追加一行
  `no match: hint <shape>/<len> pool <n> — near: tag "label" …`。
- `candidates` 用 `hintCandidates` 的 quiet 读法（`diag:false`）——**不污染** `ambiguous`/
  `matched_others` 回显；`near` 是纯内存前缀/包含（token 来自同一个 `parseHint`，不扩语法）；
  `rejected` 只对既有池外回退扫描的 ≤5 行做一次可见性判定。成功路径与非落空失败键集不变，
  run 面/命令步不传该开关，行为与产物逐字节不变。
- F72（重水合补偿）：落空响应 additive 两面——①步首 settle 未静默（timedOut）时 `diagnostics`
  多 `settle_timed_out`/`settle_waited_ms` 两键、`reason` 尾缀一行渲染提示（"可能仍在水合/渲染，
  建议 wait_for 锚定后重试"）；②显式 opt-in `rehydrate_rescan:true`（桥参数 / 单行请求字段
  `rehydrateRescan`）在 hint 真落空且页面未静默时等 2s 重抽池重解析同一 hint（至多 1 次）：
  命中 = 成功响应带 `resolved_via:"rehydrate-rescan"`；仍未命中 = 原停因不变 + `diagnostics.rescan`
  （`{waited_ms,pool_size}`）。缺省关 = 键集与 reason 逐字节不变。
- 修复记忆（`amber session --hint-memory on|FILE`，缺省 off）：会话把人/Agent 亲口给出的
  修复记进既有 hint 记忆（与 run 面同一份 sidecar，≤64 条 LRU），同一 url 上同一 target
  再落空时引擎响应 additive 带顶层 `remembered_hint`（字符串，≤200 字符）——**提示，不是
  证据块**：不进证据 cap 表、不解码成 ref、永不被自动执行（`executed:false`；`actionCount`
  不因此增加）。桥在 `engineFailure` 白名单里补 `remembered_hint`（`clip` 200 后原样透传，
  与 `recently_resolved` 不同——后者至今仍未过桥），并在模型可见的失败行追加一行
  `remembered: "<hint>" worked on this page last time (a hint, nothing was executed — resend
  act to run it)`；引擎没给该键 = 桥也不发（缺省 off 的响应键集逐字节不变）。桥当前不向
  会话子进程传 `--hint-memory`，所以该键只在引擎侧开了记忆时出现。
- F6（歧义/落空的宽扫回传）：`target_not_found` / `target_ambiguous` 停因时响应 additive 带
  `wide_scan`（其它停因不出键）——引擎**一次**有界宽扫（≤128）的全量候选
  `{ref, tag, label, hint?}`；`hint` 经引擎同一 `hintMatch` 自证"恰好唯一命中"才给出（引擎不自造
  词面，生成不出自证候选的行如实缺键）。**零动作**：宽扫不点击、不滚动、不重试——看完再决定
  是人的决定。桥对它做有界透传：candidates ≤40 行、带 hint 的行优先、tag ≤16/label ≤40/
  hint ≤200，完整口径由 `pool_size` 如实表达；模型可见的失败行追加一行
  `wide-scan: <n> candidate(s) (<m> with hints, showing <k>)`。

`amberflow_session` 的 `act_op:"scroll"` 语义（B2）：

- 带 `to`（`bottom`|`top`|`page`）或 `by`（像素） = **容器滚动**：目标元素自身或**最近可滚动祖先**
  滚到方向/像素（`by` 优先于 `to`；与 `ctx.scrollList`、run 的 `scroll` 命令**同一条实现**）。元素与
  祖先都没有可滚动容器 → `{ok:false, code:"not_scrollable"}`（不是静默无操作）。
- 不带 `to`/`by` = **滚入视口**（旧语义，`scrollIntoViewIfNeeded`）。
- 两种都带引擎**实测**的 `moved`（滚动容器 `scrollTop` 前后差非零）、`delta`、`scroll`
  （`{scrollTop,scrollHeight,clientHeight}`，三个都在才出现），且 `changed === moved`——
  桥只透传、不重算。`--record` 轨迹只记实际发生的事实（滚动没走通不记 `to`/`by`；另记
  `scroll_mode`/`moved`/`delta`/`scrollTop`，`session export` 按 `scroll_mode` 还原）。
- **run 面不受影响**：命令步 `ctx.command("scroll", sel, {to})`、`ctx.scrollList`、`scrollDocument`
  的语义与产物逐字节不变。

`amberflow_session` 的 `extract` 分页与落盘（C1；05 预注册 A/B `05-extract-20-vs-500.md` **NOT RUN**）：

- **`count` 是本页返回行数，不是总数**（旧语义不变）；分页用 `offset`（0-based 整数 0..10000，
  非法 = `config_error`）。引擎在 `capped` 或 `offset>0` 时给 `offset`/`total`/`has_more`
  （`has_more = offset+count < total`）——把 `offset` 加上本页 `count` 续页，`has_more:false` 即到底。
  `offset=0` 且未 cap 时响应键集与之前逐字节一致。每页 `maxItems` 缺省/上限 **500**（显式 1..500）。
- **结构化 `rows` 不按 20 行切**：桥回执的 `rows` 是本页全部行（缺省最多 500 行；`count` 与之一致）；
  只有**模型可见文本**用 `EXTRACT_DISPLAY=20` 只打印前 20 行，超出给 `… +N more` 与
  `total=T · offset=<offset+已显示行数> for the next page`（按**已显示行数**推进，避免下一页跳过
  本页未显示的其余行）。按引擎语义 `offset += count` 则直接跳过本页全部返回行；两种续页口径
  不要混用。`observe` 无 offset。
- **`save:true`** = 桥内翻页取全并落盘：每页 ≤500 行、硬顶 **2000 行 / 4MB**，文件
  `<evidence_dir>/extract-<n>.json`（n = 本会话落盘序号），结果带 `file`/`saved`/`bytes`；
  被硬顶截断时如实给 `truncated:true` + `save_limit`（`max_rows`|`max_bytes`）。`rows` 是本次
  请求首页的结构化行（缺省 `maxItems=500`，不是只给 20 行）；翻页取全的 2000 行在落盘文件里，
  不塞回 `rows`。
- **`save:true` 的内部续页同样受 `offset` 上限约束**：桥用 `offset+本页行数` 发下一张
  `extract` 请求，引擎上限 `offset ≤ 10000` 不因 save 放宽、桥也不 clamp——请求起点 > 8000
  且数据未到末页时，续页会越过 10000 并以 `config_error` 收尾（2000 行硬顶本身触不到该上限）。
  需要更高起点时从更低 `offset` 分段落盘，或收窄 `rows` 选择器。
- **`observe` 没有 offset**：元素序随水合/动画变化，无稳定锚——收窄用 `selector`、放宽用
  `max`（≤200），全量元素用 `snapshot`（`pool-<n>.json`）。模型可见渲染只在溢出时多两行
  （observe：`… +N more (M total, K omitted)` + selector/max/snapshot 指引；extract：
  `… +N more` + `total=T · offset=… 续页 · save:true → extract-<n>.json`），无溢出时输出不变。

`amberflow_session` 的 `extract` 懒渲染稳定读（F89）：

- **双指标稳定门缺省开**：行数 AND 空行数（一次 evaluate 同时拿两个数）连续 2 轮相等才算
  稳定，与滚动稳定判定共用同一个轮询循环（600ms × 至多 5 轮窗口）——懒渲染页的行数可以先
  稳定（骨架已挂载）而内容还在灌，只看行数会提前放行。响应 `settled` **恒出现**（缺省路径）：
  稳定 = true；窗口内仍在变 = false（抽取照常发生——读到的就是此刻事实，不无界等）。
  `blank_rows` 恒带（本页全空字段的行数；settled:false 时以全帧 rowStats 为准）。
- **`settle_reason`（可选第三键，additive）**：稳定门**判不了**时出现——一次读指标返回 `null`
  即 `settled:false` + `settle_reason:"read_failed"`（失败即 false，绝不拿没读到的内容谎报稳定）。
  正常路径（稳定或窗口到点仍在变）**不带**该键；值闭集目前只有 `read_failed`。桥的 `extract`
  投影按「引擎有才有」同口径透传（四个键：`settled`/`blank_rows`/`scroll_settled`/`settle_reason`）。
- **`wait_settled` 请求级口径**：缺省不传 = 缺省门运行；`true` = 冗余兼容；`false` =
  **opt-out**（跳过双门，回到旧的行数单指标判定）——opt-out 与 `settle:"off"` 时 `settled`
  **缺席**（无门无证据，绝不谎报稳定）。桥对 `settled`/`blank_rows`/`scroll_settled` 做有界透传
  （引擎有才有）。
- 模型可见渲染：`settled:false` 或 `blank_rows>0` 时追加一行
  `lazy-render: blank_rows=<n>, settled=<b> — rows may still be hydrating; re-extract or read settled`。
- 离线锚：`fixtures/engine/hydrate-delay.html`（`?delay=ms` 参数化）三路径——缺省（水合在
  稳定窗口内）行内有值 + settled:true；opt-out（窗口外）空值 + blank_rows>0 + settled 缺席；
  静态页 settled:true（双门首轮即稳 ≈ 零额外等待）。

`amberflow_session` 的 `extract` 的 `fields` 闭集、`@self` 与 `selector@attr`：

- 值形态四种：**子 CSS**（取子元素文本）/ **`"."`**（行文本）/ **`"@attr"`**（行自身属性）/
  **`"selector@attr"`**（行内子元素属性，如 `".stars@aria-label"`：在行内取 `selector` 首个匹配元素
  ——与子 CSS 同口径（文档序、shadow DOM 深查）——并读 `attr`）。新增正式伪属性 **`"@self"`** =
  该行元素可见文本（`innerText`，trim），实现上归一成既有 `"."`（抽取语义零新增）。
- **`selector@attr`**（additive）：`@` 面闭集与 `@attr` 同一份（`EXTRACT_ATTR_WHITELIST`/`data-*`），
  未知属性名入口 `config_error`（`problems[]` 与 `@attr` 同形）。拆分规则：以 `@` 开头的串仍是行自身
  `@attr`；以 `text=`/`xpath=`/`css=`/`id=`/`role=` 等 Playwright 引擎前缀开头的值不拆；否则取**最后
  一个不在引号/方括号内**的 `@`，其前缀（selector）引号/圆括号/方括号配对且非空、后缀为非空合法属性名
  才成立，否则整串按原 CSS。`"selector@self"` 不支持（会话入口报 `unknown_attr`）。旧 `"."`/`":scope"`/
  `"@attr"` 语义不变。
- `@` 面是**闭集**：只认真实 HTML 属性（大小写不敏感）+ `@self`；`data-*` 是唯一开放族，`aria-*`
  与 `on<event>` 按表枚举。**DOM 属性名不是 HTML 属性**——`@innerText` 这类入口即 `config_error`
  （`problems[]` 逐字段点名 + `reason` 带闭集说明），不再静默返回空串；属性名合法但页面没有该属性
  仍是空串（与旧行为一致）。
- 清单唯一出处：`src/app/session-extract-fields.ts` 的 `EXTRACT_ATTR_WHITELIST` /
  `EXTRACT_ATTR_CLOSED_SET_TEXT`；文档不复述清单（防两处漂移）。
- 作用面：`selector@attr` 求值在 `ctx-read` 共享（应用脚本面 `ctx.extract`/`ctx.collect` 也自动可用，
  batch 快路径与旧逐行路径语义对齐）；`@` 白名单校验仍在会话 `extract` 入口（app 面 `@attr` 口径见
  `docs/APP_SCRIPT_AUTHORING.md` §5）。
- 预检：除 `"."`/`":scope"`/`"@attr"` 外，`selector@attr` 只预检 `selector` 部分（`bad_selector.selector`
  为该部分）。

`amberflow_session` 的 `observe` 树视图（`format:"tree"`，P1-B）：

- `format` 缺省不传 / `"rows"` = 现状：响应键集与之前**逐字节一致**（`elements` 等 JSON 照旧）。
- `format:"tree"` = **追加**一份展示文本，不改 JSON 事实面：`tree`（YAML 风格缩进 `- key: value`，
  按 `frame` 分组、组内保持原始行序）、`tree_chars`/`tree_bytes`（**整棵**文本的真实大小）。每个
  元素块给 `ref`/`tag`/`label`/`text`/`label_source`/`hint_candidates`，并把可 act 性写成
  `actable: true|false`；不可 act 时给 `why`（复用既有 `why_not_admitted` 原文，不另造判断）。
- 有界：行数仍受 `max` 限制；文本至多 6000 字符，超限截断并带 `tree_truncated:true`（截断行仍报
  全量 `chars/bytes`）。`tree` 只供人/模型阅读，**不是地址**——target 仍只认 `hint_candidates`。

`amberflow_session` 的 `extract` 选择器错误（C2）：

- 非法行/字段选择器不再被静默吞成 `[]`/`""`：引擎 `amber session` 的 extract 响应为
  `{ok:false, code:"config_error", error:"bad_selector", reason, diagnostics:{bad_selector:{selector, field?}}}`
  （与 `observe` 的 `error:"bad_selector"` 同一口径；停因码仍是 `config_error`，**不新增**）。
  桥按既有失败投影透出 `code` + `reason`（≤1000，点名行选择器还是哪个字段）+ `error:"bad_selector"`
  （引擎给才有）；`diagnostics.bad_selector` 留在 CLI 会话协议与 run 结果里。**合法但零命中仍是
  `rows:[]` / 字段 `""`**。
- 引擎在 `readRows`（`extract` 与 `collect` 的唯一实现）入口做一次 Playwright
  `locator(sel).count()` 预检（行 + 每个字段，除 `.`/`:scope`/`@attr`），真跑/会话多
  ≤1+字段数 次往返；只有**解析错误**才报（掉帧/超时维持旧行为）。dry 与 replay 不访问浏览器、
  不预检（`apps check` 不受影响）。
- 同一入口替换掉 `ctx.collect` 旧的 `document.querySelectorAll` 预检——Playwright 伪类
  （`:has-text(...)` 等）不再被误拒。

`amberflow_session` 的读侧帧限定（E4）：

- `read` 的 `selector` 与 `extract` 的 `rows` 可尾缀 `` ` frame:<origin链>` ``（与 hint 尾缀同一
  校验：`>` 分隔外→内、≤4 段、http(s) 规范 origin）；**值不合法 ⇒ 整串按原 CSS 处理**（显式
  落空，绝不半剥；E7 起另带引号/括号平衡守卫与空值拒因——纯 CSS 的该形态此前必然非法，
  `text=` 等非 CSS 引擎的作者需显式引用，含未闭合引号/括号的串会被守卫拒绝）。声明帧不在
  hosts 信封/不存在 → `read` 返回 `value:null`、`extract` 返回 `rows:[]`（**不抛** frame_not_allowed；
  引擎 trace 事件附 `frame_evidence`={declared,excluded,scanned} 证据）。带尾缀的 rows 与信封同
  口径（被排除帧不读）；`fields` 字段选择器是行内相对寻址、不支持尾缀。会话合同零变化：响应
  形状与无尾缀时一致（只回 null/miss）。
- 信号（`signal`/`wait_for`）的 css_* selector 同样支持尾缀（E4/F71）；done/when 的升级语义
  （声明帧指向被排除帧 → `frame_not_allowed`）只在 run 面生效，会话信号仍只回布尔。
- **`css_*` 走原始 DOM，`act` 的 `target` 走 hint**——同一个串可以一个命中、一个永不命中（最常见是
  把 act 用的 hint 串当 CSS 信号等，白等到超时）。`wait_for` 在**超时且信号是单个 `css_*` 算子**时
  补 `timeout_diagnostics: {css_selector, hint_matchable, hint_match_count, note}`，用 `waitForTarget`
  （与 act 同一份 `hintMatch`）判"这串能不能当 hint 用"。判定不可得（`dry`、或判定抛错）时只给
  `css_selector`，**不写** `hint_matchable`（"不是 hint"在没评过时同样是假话）。`held:true` 时该键不出现。

`amberflow_session` 的信号校验报错（C3）：

- 引擎 `amber session` 的形状失败是统一错误对象（04/§3.0）
  `{ok:false, code:"config_error", reason, field?, details:{problems:[…]}}`——**没有顶层 `problems`**
  （旧顶层键已退役；桥回执也不得再出现）。`reason` 带**合法形态**提示（叶 `{op:[arg…]}` 按位置放
  数组；组合 `all_of`/`any_of`/`not`；对象形 `{selector,text}` 非法），与 CLI/加载期同一出处
  （`src/engine/signals.ts` 的 `SIGNAL_SHAPE_HINT`）。`details.problems` 数组原样保留，调用方不用
  再拼提示；桥的失败投影原样透传 `details.problems`（引擎有才有、逐项有界：对象项按
  `field`/`kind`/`raw`/`attr`/`value` 投影，字符串项截 300 字符，至多 10 条；模型可见渲染在
  `problems:` 行下逐条列出）。

`amberflow_session` 的 `tab` op（F76/F77，P3）：

- `{"op":"tab","tab_action":"list"}`（`tab_action` 缺省 `list`）：枚举当前 browser context 里
  **未关闭**的标签页，返回 `tabs:[{index,url,title,active}]`（TabInfo 形状；枚举序 =
  `context.pages()` 序，0-based）+ 顶层 `active`（active 行的下标）。**免费只读**：不切页、不写
  轨迹、不记动作；列表可以包含 hosts 信封外的页面（与 `ctx.tabs()` 同一判定）。
- `{"op":"tab","tab_action":"switch","match":{…}}`：切到**恰好一个**匹配的标签页。`match` 是
  `{index}` | `{urlContains}` | `{titleContains}`（0-based 序；子串大小写不敏感；多键 AND 收窄）。
  `match` 缺失/空对象/未知键 ⇒ `config_error`（文案同 `ctx-validate.ts`）；0 个或 >1 个匹配 ⇒
  `config_error`（reason 带 `describeTabs` 现场，**不回退随便选一个**）；目标 URL 在 open 时声明
  的 hosts 信封外 ⇒ `host_not_allowed` 且**不切换**（与 `ctx.switchTab` 同一判定）。命中后引擎
  当前页指向目标页（bringToFront 有界 2s + domcontentloaded 有界 5s，均失败不致命——切页事实已
  发生）+ settle；成功返回 `{ok:true, switched:{index,url,title}}`，并写一条 JSONL 动作记录
  （与 `act` 的 record 同一条流；`list` 不写）。`switch` 刷新桥侧 idle TTL（与其它 op 同一记活
  语义），`list` 免费。
- 语义边界：**不迁移不重复 F2 newTab**——`ctx.step newTab`（动作前去重采用/动作开新标签自动
  跟随）语义留在 flow 面；会话 `tab` 只做显式枚举/显式切换（动作打开的新标签页不会自动跟随，
  先 `tab_action:"list"` 确认再 switch）。两个 op 共用同一份 TabInfo 序与信封判定——匹配/校验/
  现场描述复用 `ctx-validate.ts` 纯函数（`switchTabMatches`/`validateSwitchTabMatch`/
  `describeTabs`），不发明第二套匹配语义。桥只做形状校验（isObj + 字段类型 + 键闭集），结果
  透传引擎响应。

- record→export（F81）：`amber session export` 识别 `op:"tab"` switch 行——生成
  `await ctx.switchTab({ urlContains: 落点URL | index })` 原语（URL 子串优先、URL 缺失退
  index、两者都缺=注释块不发明；轨迹只存 from/to 事实，作者按现场核对匹配口径；
  `ctx.switchTab` 自身计 1 个 flow step）。

`amberflow_session` 的 `idle_timeout_ms`（F80，open 专属）：

- `open` 时可传 `idle_timeout_ms`（整数）：**本会话**的桥侧 idle TTL。缺省不传 = 部署管理器缺省
  （`Config.sessionIdleMs`，缺省 300s）——行为逐字节不变；`0` = **不限**（仅显式，reaper 跳过该
  会话）；合法值为**整数 0..86400000（0..24h；0 = 不限，1..999 显式值同样合法）**；非整数、负数或
  `>86400000` ⇒ `config_error`（`idle_timeout_ms must be an integer in [0, 86400000] (got …)`，
  字段 `open.idle_timeout_ms`）。per-session 显式值不受部署
  `sessionIdleMs` 的 1h 配置帽约束（那约束的是管理器缺省值的配置面）。其他 op 传入 ⇒ `config_error`
  （全局 open-only 规则，不静默忽略）。
- 引擎子进程**原样跟随**（F80 评审修正）：显式 `0` ⇒ 子进程 `--idle-timeout-ms 0`（真·不限，
  仅靠 stdin EOF 退出兜底）；显式 `>0` ⇒ `min(24h, max(600s, 2×ttl))`（仅孤儿兜底，且不越
  CLI 的 24h 帽）；缺省不传 ⇒ 子进程 600s（spawn argv 逐字节不变，回归不变量）。
- 回显：`op:"list"` 每行 additive 回显生效值 `idle_timeout_ms`（显式 0 回显 0）；`open` 响应的
  `idle_ttl_ms` 同口径回显本会话生效值（缺省不传 = 管理器缺省，不变）。

`amberflow_session` 的 `goto` op（受控导航）：

- `{"op":"goto","session_id":"s-…","url":"…"}`：受控导航——**与 open 同一条实现**
  （引擎 `CtxRuntime.navigate` 单一判定：hosts 信封前置检查 → goto(domcontentloaded) →
  `unreachable`/`config_error` 结构化分类 → 落地检查（302 跨主机 = `host_not_allowed`））；
  导航纪律缺省沿用会话 hosts（会话无 meta，entry-only 闸门对会话面恒放行，与 open 同口径）。
  **不带 referer 参数**：同源导航浏览器按自身策略自动带 referer；跨源 goto 携带旧页 referer
  无收益——桥/引擎都不发明 referer 语义，保持裸 goto 形态。
- 成功返回 `{ok:true, op:"goto", session_id, url, title?, hosts}`（与 open 同形；桥同步
  state.url/title，tab list/会话清单显示新页）；task-38 flap 监听与有界自愈对 goto 同样生效——
  判定 flap 时响应带 `code:"navigation_flapping"` + `navigations/window_ms/urls_sample/healed/
  heal_url?` 诊断组（自愈失败 = `ok:false` 结构化透传）。**桥面 `goto` 不接受 `timeout_ms`**——
  `timeout_ms` 只被 `wait_for` 接受（全局规则，其余 op 传入即 `config_error`）；引擎协议请求行
  `{"type":"goto","url":…,"timeoutMs?":…}` 的 `timeoutMs` 是整数 **1..120000**（缺省导航帽 30s；
  越界 = `config_error`，不静默钳制）。两个名字/两个面不要混用：桥面的 `timeout_ms` 不是
  `goto.timeoutMs` 的别名。
- 轨迹与导出：goto 记 `type:"goto"` 行（`amber session export` 只认 open/mark/act 行，goto 行被
  如实跳过——导出的骨架不含导航步，作者按现场手写 `ctx.open`/`ctx.arrive`）。换日期/换列表页
  从此不用关开会话改 URL（高频开关撞站点风控的动因由此消除）。

`amberflow_session` 的 `explore` op（页面结构未知时的只读测量）：

- `{"op":"explore","session_id":"s-…","goal?":"…"}`：**一次调用 = 一次只读测量**——不动作、不导航、
  不滚动（`act_op:"scroll"` 是另一回事，探索段一次也不滚），不调模型（**零模型票**），不耗步/动作
  预算，不写 `--record`，不落证据文件，**不置 `driveStarted`**（所以未驾驶前它和 `observe` 一样带
  `next:` 提醒），**不产生交接/consult**（账号墙只报 `page_route:"account-wall"` + `wall`，drive 可
  走 consult 或声明 `--allow-login-wall`）；已有未决交接时照常可用且**不退休它**。
- 参数只有可选的 `goal`（零票规则档预测的题面）；**其它参数两面都拒绝**（引擎 `config_error`，
  桥同样在发请求前拒绝——静默忽略会把"我传了这个参数"变成一个假事实）。
- 回执：`url` / `page_route`（`on-route`|`account-wall`）/ `pool{size,visible_interactive,
  out_of_window_total,dedup_dropped}`（`dedup_dropped` 是审计的**有界条数**：审计最多列 40 行，
  所以它表达"至少 N"，不是总数）/ `candidates[≤12]`（池序；`ref` 只是对账锚、**不是动作地址**，
  可执行的只有 `hints`——每条都经同一个 `hintMatch` 在本轮**同一池**上自证唯一）/
  `candidates_total` / `truncated`（截断必须自报）/ `suggested`（`{ref,hints,via:"rule"}` 或 `null`：
  **若此时从新段起点出发**，零票规则档会选谁的预测；规则落空就是 `null`，不编）/ `repeat` +
  `digest` / `next[≤3]`（拼装建议；`final_signal_held:true` 时写"用
  `drive_command{cmd:"finish",signal}` 或 `*_run` 验收"）。
- **`repeat`/`digest` 的实际判据**：`digest = face + 有序池签名 + visible_interactive`，`repeat` =
  本次 digest 与本会话**上一次成功的** explore 相同。所以：只改非交互文本（标题/正文文案）**不会**
  翻新签名，仍可能 `repeat:true`；新会话没有历史、**失败后重探**（签名被清空）恒 `false`；交互元素
  换代（增删/标签/href/签名）或可见交互计数变化才翻新。它不是"同一 URL"的判据，也不是"整页内容
  变了没有"的判据。
- **可选键（按情形缺省，不是字段丢了）**：`wall`（仅 `account-wall`）、`frames_excluded`（仅确有被
  envelopes 排除的子 frame）、`final_signal_held`（仅**最后一段**声明了 `final_signal`；只是"此刻
  是否成立"的事实，不设停因码、不裁决完成）、`attention`（仅确有帧级传输失败）。其余键恒在。
  契约表的权威出处是 `SESSION_EVIDENCE_CAP_TABLE.explore.optional`（等键集断言先读它）。
- 失败复用既有码：`host_not_allowed` / `unreachable` / `config_error` / `browser_dead`；**池为 0 不是
  失败**（`ok:true` + `pool.size:0`，帧级传输失败另带 `attention`）。没有"完成"概念：回执没有
  `stop_code`、`verified`、`steps`、`events`。
- 典型用法：`open` → `explore{goal}`（看清池/路线/建议入口）→ `drive{goal}`（同一页；
  `suggested.hints` 可当 `drive_command{cmd:"resume",hint}` 的点名，或直接 `act`）。

`amberflow_session` 的 `drive` 系列 op（pilot 在会话现场驾驶；不新增工具）：

- 定位：`amber session` 子进程是**唯一 host**（一个 browser/page）；`drive` 在该 page 上跑 pilot
  驾驶（`pilot:true`/`attached:true`），与 `act/observe` 共用同一现场——**切换互证**：`drive` 停在
  交接处返回 → Agent 用 `act/observe` 人工补一步 → `drive_command{cmd:"resume",hint?/value?/target?/skip?}`
  继续。`drive` 内部的抽池/取证**不替代**会话的 `observe`/`read`/`extract`：三者语义与缺省不变，
  需要完整元素明细或自定义字段时继续用它们。不新开浏览器、不重新导航；跨工具调用由 session 子进程保状态。这是 **agent 侧唯一走查入口**；原 `amberflow_pilot` one-shot 工具已移除（独立会话无登录态，易撞登录墙）。
- **主驾优先（产品默认路径）**：两档提醒，各挂各的位置，互斥。
  - **入场级**：会话尚未首次 `drive` 前，`open`/`goto`/`observe`/`explore`/`act` 的**成功**回执各带一行 `advisory`（`next: op:"drive" …`，同一个字符串，桥侧状态位 `driveStarted` 置位即消失）。首个成功 `drive`（完成/交接/咨询都算）置位。`read`/`extract` 取数不带入场级提醒（始终可用）。
  - **段级**：上一段驾驶已结束（`drive`/`drive_command` 回执 `status` 为 `done`/`aborted`，或引擎以 `drive_terminal` 拒绝且本次**未给 goal**——段终态探测）之后，`observe`/`explore`/`act`/`read`/`extract` 的成功回执各带一行 `advisory`（`next: the last drive segment is complete — start the next subgoal with drive{goal:"<the next subgoal>"} …`）。段号只在 `drive` 家族回执的 `segment:` 行给（引擎只对第 2 段起给），桥不发明 `n/N`。带 goal 仍被 `drive_terminal` 拒（段数用满 / 浏览器已死）**不挂**段级提醒——那一档的出口是回执自己的 close→open 两步。新的 `drive{goal}` 一开段即清除。
  - **`done` 回执自带下一段出口**：`drive`/`drive_command` 的 `status:"done"` 回执渲染 `next: this segment is complete — start the next subgoal with drive{goal:"<the next subgoal>"} (a new goal opens the next segment on the same page; act is one step, not a continuation)`；`drive_status` 是只读回显，不带。
  - 例外的可命名条件只有三条：交接已开（`handoff`/`handoff_open` 指向 `observe`/`act`）、决策源不可用（`amberflow_status` 的 decision / ask probe）、以及 `read`/`extract` 取数（始终可用）。**页面结构未知先 `explore`**：一次只读测量拿到候选行、自证 hint、路线类与确定性建议入口，再 `drive` 同一页；`explore` 的 `next` 建议以**段**为单位（多步页面给 `drive{goal}` 首选、`act` 降为单步兜底；结构上已收敛到单步终点时才把 `act` 排前）。**已知下一步也要先 `drive`**：点名入口是交接后的 `drive_command{cmd:"resume",hint}`，不是 `act`；桥不拒绝手工 `act`（默认 ≠ 禁止），但未驾驶前它会带提醒。
- `{"op":"open","url":"…","goal":"…"}`：**入场委托**——打开成功后，桥立即在同一会话跑一轮 `drive{goal}`；回执 = open 字段 + `drive` 子块（`drive` 失败不把 open 判失败：会话已可用，驾驶失败结构化落在子块；**例外**：委托驾驶把引擎带死（看门狗/子进程退出/`session_end`）时会话已不可用，open 报 `ok:false` + `session_alive:false`，`drive` 子块仍带停因）。同一请求里的其它驾驶参数（`max_steps`/`final_signal`/`driver`/`policy`/`slots`…）原样透传给这一轮；`open.goal` 空串 = `config_error`（字段 `open.goal`，在 spawn 之前拒绝）。**无 goal 却带任何驱动字段**（`max_steps`/`final_signal`/`intent`/`policy`/`row_facts`/`conf_floor`/`expect_url`/`expect_arrival`/`driver`/`slots`）同样在 spawn 前 `config_error`（字段 `open.goal`，`reason:"open with drive fields requires a non-empty goal"`）；`open` 的未知额外键按 1c 登记 `ignore` 放行。
- `{"op":"drive","session_id":"s-…","goal":"…","max_steps?":1..200,"final_signal?":{…},
  "conf_floor?":0..1,"expect_url?":"…","expect_arrival?":"…","driver?":"model"|"agent","slots?":{"k":"v"}}`：首次调用
  构造附着式 pilot（`ownsSession:false`、`skipStartNavigation:true`、hosts=会话信封、独立 pilot 证据
  目录）并跑一轮驾驶；停在停因交接处返回。`max_steps` 缺省 **32**（`PILOT_DEFAULT_MAX_STEPS`）；
  它是一次**驾驶段**的预算，不是整轮 run 的上限——用满走 `continue`（见下）。
  `timeout_ms` **不再被任何会话 op 接受**（`wait_for` 的 poll window 除外）：一次 `drive` 会一直
  跑到停因；引擎静默超阈由桥的看门狗判 `engine_unresponsive`（真故障，不是预算）。
  `driver:"agent"` = 每步等 `drive_command{cmd:"resume",hint}` 点名（零模型票），便于本地零模型验收。
  `expect_arrival` = **声明式到站**：只比 URL 的 host+path（写到路径层，如 `"/maps"`；query/fragment 拒绝），
  命中即停、**不付模型票**；停因仍是 `low_confidence` + arrival-suspected——到站 ≠ 完成，完成只认
  `final_signal`（到站停的 `what_would_unblock` 会给可照抄的信号形状）。与 `expect_url` 分工：
  后者是"偏离即停"的护栏，前者是"到达即停"的契约。
- `{"op":"drive_command","cmd":"resume"|"continue"|"redirect"|"finish"|"abort"|"answer","signal?":{…},"hint?","value?","target?","skip?","extend_steps?","goal?","url?","note?","consult_id?","answer?","reason?"}`：
  `continue` 只在 `stop_code:"budget_exceeded"` 的交接上可用：追加 `extend_steps` 步（缺省 32、
  单次 1..200、累计上限 400）并**接上同一驾驶段**（步史/禁选/账本/trace/record 全保留，不是新 run）；
  显式值越界一律 `config_error`（不 clamp），累计超上限回 `budget_ceiling` + `can_continue:false`。
  `answer` 只应答 `consult`（`{id,kind,question_digest,answer_set,deadline_ms,evidence}`；`kind` 闭集 = `attest` 终点见证 / `login_wall` 动作前登录墙批准）。**内部单一事实源 = intervention 的 `RescueRequest`**（`RescueRequest.id` = `consult.id`；`consult` 只是对外投影），pilot 不调 `resolveRescue`（会话串行 + 同步挂起会死锁，通道只有 driver 挂起 / `answer`）。TTL：`attest` 30s、`login_wall` 120s。`deadline_ms` 是绝对 epoch；consult 打开期间只放行 `answer`/`redirect`/`abort`，`finish`/`resume` 返回 `consult_open`。
  - `attest`：approve 前会重验信封与信号，越界回 `consult_off_envelope`、信号不成立回 `consult_stale`；reject 成功回 `{ok:true,answer:"rejected"}`，同一 consult 再 approve 回 `consult_rejected`；拒绝/超时不伪造 `verified`。
  - `login_wall`：rescue `kind` 注册在 `RESCUE_KINDS`、文案在 `RESCUE_TEXTS.login_wall`；approve 只搬**一次性**批准（不直接点），下一轮在新池按元素签名（esig）重定位同一元素再执行；找不到 = `low_confidence`（绝不误点），批准过期 = 回原停因 `account_wall_before`。reject/超时 = rescue outcome `declined`/`timeout` 经 `OUTCOME_TEXTS` 映射回 `account_wall_before`（零动作、`steps` 不变），trace 里同 `request_id` 记 `rescue_outcome`。consult 不耗驾驶步，approve 后那一步正常计 1；每段最多 4 次，超出直接落停因；`redirect` 清 consult；滚段时 consult 随旧段作废（不跨段挂起）。
  兜底指令闭集（与引擎 pilot 驾驶协议的兜底指令同一套语义）；`resume`/`redirect` 会继续驾驶并返回
  下一步结果；`redirect` 换语境即作废段级 `final_signal` / `expect_arrival`（续做须重新声明）；单行失败 = 结构化回执（顶层带 `reason`）、会话与驾驶面继续。
  `note?` = 指令备注（非空字符串、≤300 字符）：只随该指令记入 pilot 自身 trace/record
  （`out_dir/pilot-trace.jsonl` 的 `command` 行 `args.note`），**不回显**在响应/run 结果里；
  空串或超长 = `config_error`。
  `answer` / `consult_id` / `reason` **只允许随 `cmd:"answer"`**；其它 cmd 带这些字段 = `config_error`
  （`driveCommand.answer is only accepted with cmd "answer"` / `driveCommand.answer.consult_id` /
  `driveCommand.answer.reason`；`reason` ≤300 字符、`consult_id` ≤200 字符）；`extend_steps` 只在
  `cmd:"continue"` 下有意义（缺省 32、单次 1..200、累计上限 400）；未知键按 1c `driveCommand`
  策略拒绝（`allowed` 列桥面原始入参名，含 `skip`/`extend_steps`/`consult_id`/`reason`）。
  `resume.value` 是字符串时：值的键序 = 显式 `target` → 交接块顶层的 `needs_value.key`（引擎记录的
  未决目标键；evidence 里另有一份原始值，但桥面不投影 evidence）→ 历史兜底 `resumed`；同时带
  `hint` 时值跟着 **hint 命中目标** 走（值绑定到该目标的键）。对象值（`{"<key>":"<值>"}`）= 多槽
  并入值袋，语义不变。`needs_value` 交接的 `what_would_unblock` 里有**一条**可直接照抄的
  `resume 带 value：{"<key>":"<值>"}` 形状：基础建议按停因查表顺序给（value 形状是基础建议的
  第一条），**存在被排除 frame 时** frame 建议固定插在最前，value 形状随之为第二条——按形状找
  那一条，不要死认 `[0]`（生成规则唯一出处 = `unblockHintsFor`，总条数 ≤3）。
- `{"op":"drive", "goal": "...", "intent"?: {...}, "policy"?: {...}, "row_facts"?: {...}}`：`intent.constraints[]` 是声明式事实（enforced/violated/undecidable），引擎只判声明值、不改动作；`policy` 只允许收紧；`completion.attest` 开启终点 consult，caller 不能授 waiver/handoff；`consult.login_wall:"off"|"ask"|"shadow"`（动作前登录墙：问 Agent / 只记影子）**只能由 app/engine 层声明**，caller 自授 = `config_error`；`shadow` 复用 `intervention-shadow` 写 `outDir/rescue-shadow.json`、**不挂起且响应形状不变**；`account.allow_login_wall=true` 时永不问（allow 优先）。非法 policy 在构造 pilot 前 `config_error`。
  `row_facts` = **L1 候选事实声明**（可选）：`{row?:{minTimes?,minChars?,maxChars?,climb?}, fields:[{key, pick}]}`，`pick.kind` 闭集 `time|currency|number|keyword|regex`（`time/number` 用 `nth` 取第几个，负数为从尾数；`keyword` 给 `any[]` 与可选 `value`；`regex` 给限长 `pattern` 与可选 `group`）。**未声明 = 不注册候选事实端口 = 请求体与没有该功能时逐字节一致**；声明后也只在「同质候选」或闸门低置信时由引擎取一次。业务字段名只在声明里，引擎与共享适配器不认识任何业务键；形状不合法在开浏览器前 `config_error`。
- `{"op":"drive_status"}`：只读回显（`status,url,steps,model_asks,out_dir,pilot:true,
  attached:true,active,terminal,supervision,stop_code?,verified?,proof?,degraded?,handoff_open?,consult?`）。已开交接
  的回显走 `handoff_open`（与下面「段终态 ≠ 运行终态」同一键名），`handoff` 只表示**本次新开**的交接。
- `{"op":"drive_close"}`：收尾驾驶面（结束 pilot、保留证据；**不关闭宿主浏览器**，session 仍可
  `act/observe/close`）。
- 响应（有界投影）：`{ok, op, session_id, status?, stop_code?, steps?, model_asks?, out_dir?, cmd?,
  outcome?, pilot?, attached?, terminal?, active?, closed?, already?, note?, reused?, goal_ignored?,
  segment?, previous_stop_code?|null, previous_handoff?{…同上},
  can_continue?, budget?{granted,used,remaining,extend_default,ceiling},
  supervision?, degraded?{reason,since,scope}, next?≤3,
  url?, started?{ok,attached?,url?,out_dir?,expect_url?,frames_excluded?,code?,reason?},
  handoff?{step_id,stop_code,low_confidence_kind?,observation?,model_abstain?,top_k?≤5[{ref,label,score}],nav_error?,off_envelope?,
  expect_url?,needs_value?{target,key,ref},resume_hint?{hint,missed},frames_excluded?≤8,goal_digest?,
  policy_refused?{key,requested,effective},precondition_named?{name,evidence},
  abstain_reason?,unblock_actions?≤3,summary,url,what_would_unblock≤3,evidence_refs,final_signal?,signal_source?,weak_picks?≤6}, handoff_open?{…同上},
  command?{ok,code?,reason?,resumed?,skipped?,closed?,finished?,signal_held?,proof?,answer?},
  intent?{status,constraints?≤8[{key,status,requested,observed,reason?}]},
  consult?{id,kind:"attest"|"login_wall",question_digest,answer_set,deadline_ms,evidence}, summary?{ok?,verified?,proof?,degraded?,supervision?,pilot?,attached?,driver?,stop_code?,
  aborted?,url?,out_dir?,expect_url?,steps?,max_steps?,conf_floor?,model_asks?,rule_picks?,model_picks?,
  retries?:number,abstains?:number,precondition_named?:number,
  effective_policy?:{risk:{destructive,waiver_count},completion:{attest},drift,budget,escalation},
  handoffs?,fallbacks?,failed_asks?,cache?{hits,misses},code?,reason?,last_error?},
  events?≤20（每行 type,step?,stop_code?,op?,target?,ok?,changed?,url?,conf?,attached?,out_dir?,expect_url?,
  frames_excluded?,handoff?{…同上}）}`；
  失败分两种：**引擎失败** = `{ok:false, code, reason, session_id, op, session_alive:true}`（`code`
  是自由字符串、additive；`next` 只在引擎给时出现）；**桥面参数错** = `{ok:false, op,
  code:"config_error", reason}`（未建/未消费驾驶面，因此没有 `session_id`/`session_alive`）。
  **不回**池/候选/槽值/完整 DOM。
  在成功回执与引擎失败回执里，`session_id` 都是三面 join key；桥面参数错没有它，用 `op` +
  `reason` 定位是哪个请求。pilot 证据目录经 `out_dir` 给出。两个交接键名分工见下：`handoff` =
  本次停驶**新开**的交接，`handoff_open` = 已开交接的**回显**（拒绝回执与只读状态）。
- 交接块字段口径（**evidence-only**；不改驾驶行为、不新增停因、不阻断）：**唯一权威表是下方
  「`PilotHandoff` 交接块」**（字段冻结，单源 `src/app/pilot-contract.ts`），本节不逐字段复述。
  桥面视角只记三条：可选字段**一律只在对应情形出现**（其它停因的顶层键集与投影结果逐字节不变）；
  桥面整体丢弃 `why_stuck.evidence`，所以停因判据（低置信三义 / 观测计数 / 模型弃权 / 导航原文 /
  越界落地 URL / 期望页 / 值需求 / 落空点名 / 被排除 frame）必须在**顶层**才到得了 Agent；
  `drive_close.summary.degraded` 只在决策源降级时出现（`{reason:"provider_degraded"|"rules_only"|
  "config_error", since, scope:"run"}`；`since` = 首次观测时**已完成**的驾驶步数，0 = 第一次
  动作前）；健康 run **没有**该键。`supervision` 当前恒为 `"rescue"`
  （P3 前；`pilot_end` 与 `drive_status` 都带）。
  `drive_close.summary.ok` 只表示**停在终点**（`final_signal_held` 且未 abort）；`verified` 才是
  「预声明信号成立」的验收面（Agent 现场 `finish{signal}` 记 `proof:"agent_declared"`、
  `verified:false`）。`drive_status` 在有 `stop_code` 时（含未决交接）同样带 `verified`/`proof`。
  预算用尽是**预算段的边界**：最后一步用满 `max_steps` 后不再补判完成（既有 `ok` 语义不变），
  此时 `pilot_end.proof` 为 `none`；`continue` 追加预算后从同一状态继续，但"完成"仍只由信号决定。
  **`continue` = 同段加钱（追加预算、段号不变）；滚段 = 新预算段**（带新 goal 开下一段，预算/账本
  从头、段号 +1）。
  **预算停不是终态**：回执带 `status:"handoff"`、`stop_code:"budget_exceeded"`、`terminal:false`、
  `can_continue:true`、`budget{granted,used,remaining,extend_default,ceiling}` 与
  `what_would_unblock`（≤3 条，指向 `continue`）；**不带 `unblock_actions`**——结构化解锁动作只在
  `needs_value`（`{cmd:"resume",args:{value:"<键名>"}}`）与弃权归因（`{cmd:"finish",args:{}}`）两类
  交接上给（唯一出处 = `unblockActionsOf`），预算停的续做通道是 `drive_command{cmd:"continue"}`。
  **询问是否继续是宿主/Agent 的事**：引擎只陈事实与通道，
  绝不阻塞等人类答复。`bridge_timeout` 已移除：超时只表示真故障（`engine_unresponsive` 引擎静默
  被杀、`nav_error` 浏览器原文、`model_timeout` 决策服务超时）。**`ok:false` 不得解读为“目标失败”**：它只说明没有停在已成立的
  机器信号上；目标是否达到看 run 目录可选 `goal-result.json`（独立评估者写，工具只读），
  不在 `pilot_end` 里。`verified:false` 也只表示没有预声明信号证明，不是失败。
  `drive_close.summary.conf_floor` 是本次驾驶的**有效闸门刻度**（CLI > provider 自报 > 全局缺省），
  用来解释 `weak_picks` 的阈值事实。
- **交接后该 `finish` 还是 `resume`（决策树）**：桥工具的 `render` **只产出文本**——结构化 `value` 里的键
  （`unblock_actions` / `events` / …）不进模型上下文，所以**桥面文本是 Agent 唯一可见面**：一个事实
  不渲染就等于不存在。回执里与本决策有关的行：`actions:`（本次响应里引擎实际执行的动作 `op/target/ok`，
  ≤6 条 + 溢出计数；**凡有交接且响应带 `type:"drive"` 事件就渲染**——判"达成没达成"或"下一步该补什么"
  都要先知道引擎做了什么，否则只能再 `observe` 一次）→ `handoff:`（`why_stuck.summary`）→ `unblock:`
  （`what_would_unblock` ≤3 条）→ `unblock_actions:`（结构化解锁动作，仅疑似达成档）→ `finish:`（疑似
  达成档的收口指引，在 `next:` 之前）→ `next:`（续法，**所有交接档同一模板**）。无交接的回执不出现
  上述任何新行。
  1. **疑似达成**（`abstain_reason` 为 `no-valid-target` 或 `arrival-suspected`，**且** `unblock_actions`
     里有 `finish`；遮挡 `precondition_named:"modal-blocking"` 不给 `finish`——那一类是"点不动"，不是
     "做成了"）：多出两行——`unblock_actions:` 把 `finish` 渲染成
     `finish (needs a signal) → drive_command{cmd:"finish",signal:{<signal>}}`（裸 `{cmd:"finish"}` 会被
     驾驶面结构化拒绝），`finish:` 给出「先核对页面 → 达成即 `drive_command{cmd:"finish",signal:{…}}`
     （完成只认信号）」；未达成就走与其它档相同的 `next:`（`drive_command{cmd:"resume"}`）。**信号由
     调用方声明**——桥只给 `<signal>` 占位、绝不发明信号值；裁决仍只认 `checkSignal`：不成立 =
     `signal_not_held` 单行拒绝、交接保持打开，成立才记 `final_signal_held`（`proof:"agent_declared"`）。
     页面状态不明就先 `observe`/`explore` 一次再决定；已知终点 URL 的导航型子目标可在 `drive` 时声明
     `expect_arrival`（命中即停、零模型票，到站 ≠ 完成）。
  2. **其余交接**（`needs_value` / 遮挡 / 预算停 / 越界 / 不可达 / 歧义…）：`next:` 恒为
     `drive_command{cmd:"resume"}` 模板（**所有档同一行，含疑似达成**），不出现 `unblock_actions:` /
     `finish:` 行；除 `actions:` 外回执逐字节不变。`needs_value` 照抄 `unblock:` 里的
     `resume 带 value：{"<键名>":"<值>"}` 形状（结构化 `unblock_actions.args.value` 是**键名占位**，
     原样转发会被拒）。
  3. **未声明完成信号的段**：`handoff:` 摘要尾句会带「本段未声明 final_signal / expect_arrival：无法
     裁决完成」——这一段跑完也没有完成裁决，`finish`（带信号）是唯一能把"引擎其实做成了"落成终态的出口；
     `abort` 停在已走轨迹，`resume` 回去再赌一轮模型。
  4. **模型弃权（`low_confidence_kind:"model-unsure"` 且 `abstain_reason:"no-valid-target"`）**：摘要尾句是
     「先看池里有没有目标元素」；`unblock:` 首条给双分支——**在** top-k/池里 → 题面不可达：
     `resume{goal}` 细化题面（补背景 / 补目标 / 补前置条件；步史与账本保留）；**不在**池里 → 目标不在当前页：
     换入口 / 换页面 / 换会话（headless 受限视图可 `open{headful:true}` 重开，`headful` 是 spawn 期参数、活会话
     不能中途切）。引擎没有可靠的"目标是否在池里"语义匹配，所以不替你二选一。池召回（空池 / 全禁选）
     是另一条既有分支：「先核对是否已达成，再查池召回」。
- **段终态 ≠ 运行终态**（`handoff_open`）：**段终态** = `done` | `aborted` | 未决交接；
  **运行终态** = `drive_closed`（driveClose）| `drive_terminal`（`browser_dead`）——**只有
  driveClose / browser_dead 终结整个会话驾驶面**（session 本身仍可 `act/observe`）。未决交接时
  再次 `op:"drive"`：
  - **不带 goal** → 显式拒绝 `{ok:false, code:"handoff_open", reused:true, status:"handoff",
    stop_code, handoff_open{step_id,stop_code,goal_digest,…}, next}`（桥面**保留 `handoff_open`
    键名**，不改写成 `handoff`——后者只表示本次停驶新开的交接），且**不执行任何动作**
    （`steps` 不变、页面不动）。**不再出现 `goal_ignored`**（请求本就没给 goal）。继续本段用
    `drive_command resume|continue|redirect|finish|abort`（预算停因只认 `continue`）。
  - **带新 goal** → 旧段 retire、`segment` +1、新预算/账本，**同一 page** 开下一段；首包回显
    `previous_stop_code`（旧段停因）与 `previous_handoff`（仅旧段确有未决交接时，形状同
    `handoff_open`），`next` 明示「上一段未决交接已随新段作废」。
- **段终态上再 `drive`（新 goal）= 新段**：`done`/`aborted`/未决交接之后带新 goal 再 `drive`
  复用同一 page（列表/筛选/滚动状态保留；**不重放旧导航**）、新预算与账本、段号 +1（仅多段
  响应带 `segment`），产物按段命名（`handoff-s<N>-*` / `states/s<N>-*` / `pilot-end-s<N>.json`，
  首段保持旧名）。段终态上**不带 goal** 的 `drive` 才是 `drive_terminal`（done/aborted）或
  `handoff_open`（未决交接）；段数上限 4 段，第 5 段仍 `drive_terminal`，reason 含
  `MAX_SEGMENTS`（明说开新会话）。
- 终态与拒绝码（`code` 是自由字符串，additive；全部带顶层 `reason`，桥/渲染直接可读）。
  **只有 `handoff_open` 带 `next[]`**（≤3 条）——其余四类的继续方式写在这里，回执本身不带
  `next`：
  - `drive_terminal` —— 运行终态 `browser_dead`；或段终态但**没给新 goal**（done/aborted；
    未决交接给的是 `handoff_open`）；或段数用满（reason 含 `MAX_SEGMENTS`）。`drive` 返回它
    （带 `stop_code`）；`drive_command{cmd:"resume"|"redirect"}` 也返回它（段终态同样不续跑）。
    继续方式 = 带新 goal 开下一段（段数未满时）或**起新 session**。预算停因**不在**此列。
    桥面回执把「起新 session」写成可照抄的两步（`next:` 行）：先 `op:"close"` 本会话——会话仍
    登记时 `open` 会回 `session_limit`（部署 `maxSessions` 默认 2），再 `op:"open"` 同一 URL 续做
    （引擎没给 URL 时该位置是占位）。
  - `budget_exhausted` —— 预算停因（`stop_code:"budget_exceeded"`）下 `drive_command{cmd:"resume"|
    "redirect"}` 的专属码：该停因只认 `continue`。继续方式 = `drive_command{cmd:"continue",
    extend_steps?}`（接上同一驾驶段），或 `abort` 停在已走轨迹；**不要**默认起新 session
    （会断开证据链）。
  - `drive_closed` —— 已 `drive_close` 终结的驾驶面：`drive`/`drive_command` 均拒绝（`drive_status`
    仍可只读回显、`drive_close` 幂等收尾）；session 本身仍可 `act/observe`。继续方式 = 起新
    session（或继续用 session 手工步）。
  - `handoff_open` —— 交接未决时**不带 goal** 的 `op:"drive"` 的显式拒绝（完整语义见上方
    「段终态 ≠ 运行终态」）；带新 goal 则不是拒绝，而是开下一段（回执 `ok:true` + `segment`）。
    它是本节**唯一带 `next`** 的码（回执另带 `reused:true`、`handoff_open` 回显；不再带 `goal_ignored`）。
  - `config_error` —— 参数形状错（未知 cmd、`hint`/`target`/`url`/`goal`/`note` 空串、`note`
    超 300 字符、`max_steps`/`conf_floor` 越界等）；不消费会话、session 仍可用。继续方式 =
    按 `reason` 改参数重发（回执不带 `next`）。
  - `finish`/`abort` 在终态保持幂等收尾；`finish` 信号不成立 = `signal_not_held` 单行拒绝（顶层
    `reason`），交接保持打开。
- 红线：`drive` 走 pilot face（`default-deny` 危险闸门），session 的 `act/observe` 仍零模型；两者
  共用 page 但不共享 middleware/账本；`drive` 产物恒 `pilot:true`/`attached:true`，不冒充 run 结论。
- 单驾驶员：同一 session 同一时刻只有一个驾驶面；`drive` 停在 handoff 后 `act/observe` 可用
  （人工切换），`drive` 进行中 session 请求天然串行。

**`amberflow_session` 工具描述的分工与移出的实现细节**

模型面（工具描述 + `op` 描述 + 参数描述）一律英文，只留用途 / 用法 / 关键约束 / 可照抄示例：工具描述是
主驾优先的定调 + 红线句（`*_run` 是完成真相，`drive` 不裁决完成）；`op` 描述是主接口
`open`/`drive`/`explore`/`drive_command` 各一块 `Purpose` / `Usage` / `Example`，`read`/`extract`（取数，随时
可用）与副驾驶兜底（`observe`/`act`/`snapshot`/`tab`/`goto`/`signal`/`wait_for`/`close`/`list`，
仅在 drive 交接后或决策源不可用时）压在最后。下面是从参数描述移出的实现细节——权威表述在这里，
工具面不再重复；本节未展开的见 §3 各小节（歧义 A2 / 后置回读 / 落空判别 / 滚动语义 / 分页与落盘 /
懒渲染稳定读 / `fields` 闭集 / 树视图 / `tab` / idle TTL / `target_resolution` / `drive` 系列）。

- **`open{goal}`** = 打开成功后立即在同一会话跑一轮 `drive{goal}`，回执 = open 字段 + `drive` 子块
  （驾驶失败不把 open 判失败；见「`drive` 系列 op」的入场委托条）。
- **`headful`**：有头窗口在引擎主机上由 auto-Xvfb 提供（主机无 `DISPLAY` 时自动起）；用在站点对
  无头浏览器隐藏内容的场景（登录墙、受限视图、交互检查）。**spawn 期固定**：活会话中途不能切，要换需
  `close` 旧会话再 `open{headful:true}`。headless 下 `open`（无 goal）的 `advisory` 会让出这条出口。
- **`window`**：`maximized` 保留浏览器外框、`fullscreen` 铺满屏幕；需要可见窗口（`headful` 或部署
  配置），无头会话传入会被拒。
- **`record`**：动作轨迹 JSONL 写在会话证据目录下；`close` 回执返回记录路径，供
  `amber session export` 使用。
- **`hosts`**：导航信封；重定向与跨站落地都算在信封内，缺省 = `url` 的 host。
- **`act_op:"set_range"`**：范围/滑杆控件走引擎的 fill→keyboard→pointer 策略（与 `ctx.setRange`
  同一原语）；越界请求被拒为 `code:"value_out_of_range"` 且**零交互**，绝不钳制到边界。`value` 给
  `{value: <number>}` 或 `{percent: 0..100}` 二选一（`percent` 是区间比例，恒在值域内）。
  **目标落空（`target_not_found`）会带诊断**：`reason` 含 `判别:` 行（池构成/近似候选）+ 同一份
  6 形状闭集文本 + 滑块专句——`input[type=range]` 可用（`type→input_type`）；多个同 tag 滑块按池行
  序号写 `row-index:N`（如 `input[type=range] row-index:2`，`row_index` 只编在同 tag+label 重复组的
  成员上）；`max`/`value`/`aria-valuetext` 不在池字段模型里、永不命中（想按值/范围定位时先
  `observe` 拿候选再按 `type` + `row-index:N` 点名）。它不再只说「匹配不到」。
- **`target`**：hint 是六形状闭集（属性名只认 `test`→data-test / `type` / `aria-label` 等池字段，
  见 §3.2 与 `docs/APP_SCRIPT_AUTHORING.md` 的语法闭集条），**不是任意 CSS**——容器/后代选择器
  （如 `#outer input`）能解析但永不命中（`target_not_found`）。这类闭集表达不了的写法（后代、
  双属性谓词、类选择器、伪类、逗号分组、属性操作符）落空时，回执**不再只说"没命中"**：
  `diagnostics.shape_problem` 的 reason 写明「hint 形状非法（不是页面上没有这个元素）」+ 解析成了什么
  + 6 形状清单（判据是这串 hint 自己的词法结构，不靠零命中反推）；合法形状零命中（如 `#nope`）不带该判别。`drive_command resume` 的 `target` =
  字符串 `value` 的显式槽键（缺省 = 报 `needs_value` 的目标键，再兜底 `resumed`；优先用交接
  `needs_value` 证据里的键）。
- **`selector`**（CSS 查询面，**不是** hint）：`act scroll` 的滚动容器、`read` 的元素、`extract` 的
  行、`observe` 的观察集——`observe` 传 `selector` 会**替换**准入面，要区域内的控件就写后代选择器
  （如 `#region button, #region a`）。
- **`what`（read）**：`text` = innerText、`value` = inputValue、`count` = 匹配数、`attr` = 属性值
  （配 `attr` 参数给属性名；`what:"attr"` 缺 `attr` = `config_error`）。
- **`screenshot`**：`snapshot` **缺省写一张视口截图**（`screenshot !== false` 即截图；显式
  `screenshot:false` 关闭；06 默认截图否证项 A/B 预注册 NOT RUN）；`act` 的 `screenshot` 缺省
  `false`，只在失败时写 `<evidence_dir>/act-<n>-failure.png`。桥通道下，宿主挂载了附件服务且图片可读时，截图**随回执
  内联为 image block**（文本行 `screenshot: <path> (attached inline — no read_image needed)`），
  不需要再调一次 `read_image`；宿主无附件服务 / 读不到 / 非 PNG / 超限时退回旧行为（只回路径、
  逐字节不变）。路径事实始终保留（可再 `read_image` / 作产物）。
- **`timeout_ms`**：只有 `wait_for` 接受（poll window = 调用方要求等信号多久；桥面 `timeout_ms`
  0..540000ms、缺省 15000；引擎协议行 `timeoutMs` 0..540000 / `pollMs` 1..60000 缺省 200）；其余
  op 一直等到有结果或真引擎故障——调用方自带的传输期限会变成隐藏预算，所以其它 op 传入即
  `config_error`。引擎 stdio 连续 600s 无任何协议行 = 真故障 `engine_unresponsive`。
- **`final_signal`（drive）**：信号必须**动作之后**才成立；开跑前已成立的信号会让这一轮 0 步结束、
  不点击。
- **`goal`**：`open.goal` 空串 = `config_error`（spawn 之前拒绝）；`drive` 省略 goal = 复用当前段
  （未决交接 → `handoff_open`，段终态 → `drive_terminal`）；`explore` 省略 = 不做规则档预测。
- **`cmd:"continue"`**：是否追加预算继续走查是宿主/Agent 的决定——引擎只陈事实与通道、绝不阻塞等
  人类答复；Agent 应先征询人是否继续（累计上限 400，见「`drive` 系列 op」）。
- **`hint`（`drive_command resume`）**：点名更准的目标；唯一命中时确定性执行，零模型票。
- **`skip`（`drive_command resume`）**：把上一次选中的目标加入禁选集，不点名替代直接继续。

### 3.0 会话协议错误对象、模型可见渲染与未知键（1c 灰度）

`amberflow_session` 的桥面与引擎面共享**同一个错误对象**（统一形状与边界唯一出处 =
`src/support/session-protocol-interpreter-model.ts` 的 `PROTOCOL_ERROR_LIMITS`；04 收口，旧顶层
`allowed_types`/`allowed_fields` 等已退役）：

```json
{ "ok": false, "code": "config_error", "reason": "drive has unknown key \"foo\"",
  "field": "drive.foo", "allowed": ["op", "session_id", "goal", "…"] }
```

- `code` + `reason`：`config_error`（形状/未知键/闭集/越界）、`needs_value`（`act` 的 fill/select
  缺值）等；`reason` 是完整可读句，不被 `field` 取代。
- `field`：op 字段用**规范引擎字段路径**（如 `drive.foo`、`driveCommand.foo`、`driveStatus.foo`、
  `driveClose.foo`、`explore.foo`、`act.post.read.selector`、`tab.match`）；信封/全局级错误直接用
  对应键名（未知 `type`/`op` 或缺失 `session_id` 的 field 就是 `type`/`op`/`session_id`；桥全局
  规则是 `timeout_ms` 等）。`allowed` 是**出错这一面的可用名**，不照抄另一面：字段/未知键错误时，
  引擎面 = `type`/`id` + 该 op 字段，桥面 = `op`/`session_id` + 桥原始入参名（如 `timeout_ms`、
  `extend_steps`、`on_ambiguous`、`tab_action`）；未知 `type`/`op` 的 `allowed` 列该面 17 种
  type/op 闭集。两面共享字段（如 `drive` 的 `goal`/`max_steps`）的 `reason` 与 `field` 同字节。
- `allowed` 的 JSON 序列化长度 ≤200 字符（超长时只保留能放下的项，并**显式**追加
  `details.allowed_truncated:true`；未超限不出现该键）；`details` 是有界机器事实：
  `details.problems`（`fields` 闭集/信号形状问题数组，至多 10 项、逐项有界；桥原样透传）、
  `details.needs_value`（`{op,target,executed:false}`：fill/select 缺值；`value` 绝不猜、动作不执行）、
  `details.allowed_value_shapes`（`set_range` 缺值/形状非法时的合法形状清单）。
- **桥面缺值本地早拒（A 口径）**：桥在发出引擎请求/动作前本地校验——`act` `fill`/`select` 缺 `value` 直接回
  `needs_value`（`field:"act.value"`、`details.needs_value`；共享字段与引擎运行时同字节，但响应外壳同桥本地
  协议拒，不含引擎顶层 `op/target/executed`，**无引擎往返**）；`set_range` 缺 `value` 本地回 `config_error` +
  `details.allowed_value_shapes`。引擎面对同一坏请求仍由运行时返回 `needs_value` 并保留既有记账。边界：
  桥仅在 `value === undefined` 时本地缺值；`set_range` 值存在但形状非法与 `value:null` 仍按旧桥行为转发引擎
  （`value:null` 不算缺值）。`act.post` 顶层/嵌套闭集不属桥本地早拒（见未知键条）。
- **模型可见渲染**（桥 `renderSessionResult`，04 定稿）：失败首行 `FAIL <op> [<sid>]: <code> —
  <reason>`（引擎失败另附 `(session still alive)`）；其后按出现键逐行渲染 `field: <path>`、
  `allowed: a | b`（再截到 200 字符）、`allowed_truncated: true`（仅 `details.allowed_truncated:true` 时）、
  `problems:`（逐条）、`needs_value: op=… target=… executed=…`。
  结构化 `value` 是权威；渲染只是把同一份事实送进模型上下文（只存在 JSON 里等于没给）。引擎直接
  调用（非桥）只见错误对象，不见这些渲染行。
- **未知键纪律（1c 首轮灰度；A/B 预注册 `08-unknown-key-reject-1c.md`，NOT RUN，无已证成收益）**：
  - **reject**：引擎 `explore`、`drive`、`driveCommand`、`driveStatus`、`driveClose`；桥
    `explore`、`drive`、`drive_command`、`drive_status`、`drive_close`。
  - **ignore**：`open`（两面）。`open{goal}` 全量驱动字段与额外未知字段合法透传；但**无 goal 带
    驱动字段**仍拒（`field:"open.goal"`，`reason:"open with drive fields requires a non-empty goal"`），
    `open.goal` 空串同样拒。
  - **deferred**：其余全部 op（保持 1b 忽略未知键；**`deferred` 运行时等同 `ignore`**，仅作首轮灰度审计
    元数据，未来是否扩围另行决定）。`act` **顶层**未知键 deferred；`act.post` 顶层与嵌套 `read`/`extract`
    的闭集由**引擎**在动作前拒绝（`field:"act.post..."`、`allowed` 列该层键；**桥读层只验 boolean/object
    并转发，不是桥本地早拒**，引擎错误原样透传），不算 op 级未知键灰度；与桥本地早拒（缺值、`act.selector`
    面绑定、target/on_ambiguous 等桥面显式规则）不矛盾。
  - 新 reject 的 reason 例：`drive has unknown key "foo"`、`driveCommand has unknown key "foo"`、
    `driveStatus has unknown key "foo"`、`driveClose has unknown key "foo"`；`explore` 沿用
    `explore takes only an optional goal (got "foo")`。
  - 优先级保持：全局规则（`timeout_ms` 仅 wait_for、open 专属 `idle_timeout_ms`）与已知字段规则
    （如 `drive.goal` 空串）先于未知键；引擎死页守卫先于已知 type 的协议错误。
  - `driveCommand.skip` 是已声明的合法 Boolean 字段（桥透传、引擎运行时消费），纳入 allowed；
    `drive_command` 的 `answer`/`consult_id`/`reason`/`extend_steps` 等同样按面列入 allowed。

### 3.1 决策通道：桥 vs CLI（A5）

同一份决策三件套有两个注入面：**桥通道**（DSH 插件配置页 → 桥注入子进程环境变量，部署配置，
最高优先）与 **CLI 直跑**（本机用户配置层叠）。两条面喂进同一个装配路径，所以"桥能跑、CLI 直跑
401/403"不是引擎分叉，而是凭据不同。完整矩阵与 403 判读见
[docs/DECISION_SERVICE_CONFIG.md](DECISION_SERVICE_CONFIG.md) §7。

- `amber doctor` **缺省**对在线决策源（`AMBERFLOW_DECISION_BASE_URL` 存在时）发一次最小 ask
  探针；`--no-ask-probe` 关闭。JSON 在 `data.provider.ask_probe = {ok, provider, ref?, conf?, error?}`
  （失败不影响 doctor 的 ok/退出码）。
- 运行结果里 `provider_degraded` 非空、或有步以 `no_model_runtime` 停下时，CLI/桥的
  `stderr` 与 envelope `next[]` 追加同一条指引：

  > 本机若通过 DSH 桥运行：改用桥工具 amberflow_run（桥使用部署配置）；或 amber config set
  > AMBERFLOW_DECISION_* 更新用户配置（见 docs/DECISION_SERVICE_CONFIG.md）

- 指引**只提示、不自动切换**，也不含任何密钥。走桥的场景请优先用 `amberflow_run`：桥注入的是
  部署配置，CLI 直跑读的是另一份用户配置。
- **端点原值透传**：配置页的「决策模型 URL」只去掉首尾空白（空 = 不注入
  `AMBERFLOW_DECISION_BASE_URL`），其余**原样**交给引擎；协议推断与端点后缀（`…/v1/systemone`
  / `…/v1/decisions`）只在引擎（`normalizeSystemOneEndpoint` / `normalizeOpenAIDecisionsEndpoint`）
  这一处发生。所以页面填值与 CLI 侧 `AMBERFLOW_DECISION_BASE_URL` 含义一致（见
  [docs/DECISION_SERVICE_CONFIG.md](DECISION_SERVICE_CONFIG.md) §2）；部署面若曾经依赖桥补
  `/systemone`，升级时按该文档 §7.1 显式填完整端点，并**重启已加载的 DSH 宿主**。
  `verify:decision-endpoint-parity` 是这条的 tripwire（同一值两面有效端点必须相同）。

### 3.2 观察面元素投影合同（ElementView）：字段唯一权威表

> **本文是元素字段的唯一权威表。** 其它文档（`APP_SCRIPT_AUTHORING.md`、`INTERACTIVE_SESSION.md`、
> `ROW_ANCHOR_HINT_PLAN.md`、`ROW_INDEX_HINT_PLAN.md` 等）只写**性质**与**用法**，不重复字段清单；
> 需要字段全集时回到本节。表的机器可读真源是 `src/support/session-contract.ts` 的
> `SESSION_ELEMENT_VIEW_FIELDS`（字段 × 引擎两面键名 × 桥面键名 × 出现面 × cap × 可否作地址），
> 桥侧常量 `ELEMENT_VIEW_FIELDS` 由 `tools/session-contract-gen.ts` 生成；`npm run session-contract:check`
> 对它做**双向交叉校验**（表里的键必须在源码里，三面源码里的键也必须在表里），任何一面加减字段
> 而表没跟上都判红。

CLI `amber inspect --json` 与 `amberflow_session op:"observe"` 的元素行共用
`integrations/dsh-bridge/src/element-view.ts` 的**同一份投影合同**（同形同义）：只有信封不同——
inspect 是一次性无状态面（`url` 入参、顶层 `element_count`/`ax`/`advisories`/`window`），
observe 是会话内状态保持面（`session_id`、`counts={elements,admitted,omitted}`，多帧另有 `frame_counts`，
顶层另有 `ax` 证据块，见下）。桥不再把 inspect 注册成模型工具（模型面观察走 `observe`），但投影合同的
`inspect` face 仍服务 CLI 与 `ctx.amberflow.inspect` 服务门，下表照旧覆盖两面。

**核心不变量（机制保证）**：**地址只来自 `hint_candidates`。** `ref` 是**展示/对账锚，不是动作地址**；
`structure_path` 是诊断证据（动态页面会失效）；`label` / `bbox` / `class_names` / `row_texts` / `anchor_ids` 都是
人读信息或作用域素材。`act` / `read` / `extract` 的 `target` 只认 **hint 字符串**（六形状闭集 + 尾缀）或 CSS。
把 `ref`、`structure_path` 或快照文本照抄进 target 只会得到 `target_not_found`——这条由
`npm run session-contract:check` 的字段合同断言钉住：`address:true` 的行**有且只有** `hint_candidates`。

**候选的生命周期：`hint_candidates` 是「当次会话有效」，不是永久地址。**

这一点必须写进任何 `app.mjs` 的写法里：观察面给出的候选（尤其是
`<label> within:#<id>` 这种）**由引擎在当次 observe 时自证产生**，其中 `<id>` 往往来自站点的
渲染序号（Google 地图的 `ucc-N` 就是典型），**跨会话会变**。

- ✅ **照抄当次候选**：`const [row] = await ctx.observe(...)` → 取 `row.hint_candidates[0]` → 立即 `act`。
- ❌ **把候选写死进 `app.mjs`**：等价于把"当次自证"误当"稳定契约"，下一次运行大概率 `target_not_found`。
- ⚠️ **`row-index:N` 是 id 无关的次选**：它绑定"同文案重复组内的 DOM 先序位次"，页面多一个同名
  控件就会错位——**而错位不会报错，会点错东西**（比 `target_ambiguous` 更坏的失败形态）。因此
  任何用 `row-index` 的流程，`done` 信号必须断言"目标行变了、其他行没变"，不能只断言 `ok:true`。
- ⚠️ **`in-row:<token>` 的 token 不能含空白**（≤40 字符、小写折叠），且只在**同文案重复组**上采集
  `row_texts`——非重复组恒落空。这是名字上看不出来的能力边界，用它之前先确认元素带 `row_texts`。


**`anchor_ids` + `within:`：同 label 不同容器的唯一区分手段**

观察行在有 `id` 祖先时带 `anchor_ids`（祖先 `id` 链、内→外、小写、≤8 条 × ≤40 字符）。
它是**地址素材，不是地址**：单独照抄不构成 hint，必须配合 `within:`：

```
observe 行:  tag=button  label="查看更多"  text="展开"  anchor_ids=["ucc-14"]   ← 评论正文的展开器
observe 行:  tag=button  label="查看更多"  text="展开"  anchor_ids=["503__uuxhif0"] ← 侧栏那个
target:      查看更多 within:#ucc-14
```

Google 地图的评价页就有 3 个同名「查看更多」，裸词永远 `target_ambiguous`；靠 `anchor_ids`
给出的容器链才能精确点到评论正文那一个（实测：点前正文 70 字符折叠，点后 493 字符全文，
另外两条评论不受影响）。

**label 不可用时的兜底形态（角色词 + 祖先锚）**：`label` 不可用（空 / 1 字符 / >80——
单字符图标按钮 `×` 是典型）时，上面那条 `<label> within:#…` 根本生成不出来；此时若元素
`tag` 是**闭集五角色词**（`button`/`a`/`input`/`textarea`/`select`，分别映射为
`button`/`link`/`input`/`textarea`/`select`）且带 `anchor_ids`，`hint_candidates` 会改给
`<角色词> within:#最近祖先` → `<角色词> within:#次近>#最近`…（锚链从最近祖先向外生长、
≤4 段，每条仍经同一 `hintMatch` 自证「恰好唯一命中」，首次成功即停；锚链因首个非法段停下时，
段**之后**的外层合法单层锚仍逐个试——`["a>b","good"]` 会补出 `<角色词> within:#good`）。
**不产出的情形**：
无 `anchor_ids`（数组守——非数组值不产也不抛）、`tag` 不在闭集（`div`/`span` 自绘控件仍
不覆盖，任意 tag + 限定后缀不是 hint 闭集）、`label` 可用（label 档已覆盖）。照抄前仍需
用一次默认观察/运行复核锚在当前页唯一。

**`target_resolution`（open 参数）：class-only 控件的可达性开关**

`open` 传 `target_resolution: "off" | "declared"`。`declared`（引擎缺省）表示：池内落空后，
仍按**同一份 hint 形状**在 DOM 里做结构化解析（含 `within:` 容器作用域），从而让
**无 id / data-test / aria-label 的 class-only 控件**可寻址；`off` 关闭这层兜底。
不传 = 引擎缺省，且 spawn argv 不变。

- 该解析**绝不猜**：DOM 里可见匹配 >1 → `target_ambiguous` + 零动作；只有全部隐藏 → 视为未命中。
- 池内命中仍然优先，`stopCode` 闭集不变。
- 判定与池面**同一份 `hintMatch`**，所以 `within:<id>` 在池面与声明面语义一致。

**`readiness`（候选为空时才出现）**：`observe` 在 `ok:true` 且候选为空时补一个 `readiness` 块，
用来区分"页面确实没有可用元素"与"页面还没加载完"——没有它时两者都是 `ok:true + elements:[]`：

```json
"readiness": {"document_state":"loading","elements":0,"verdict":"loading",
              "pool_verdict":"not_ready",
              "evidence":{"ready_state":"loading","settled":null,"settle_timed_out":false,
                          "pool_size":0,"waited_ms":0,"budget_ms":0,"sniff":{…}},
              "hint":"页面仍在加载（document.readyState=loading）：重试 observe，或用 waitFor 等到目标出现"}
```

`document_state` ∈ `loading|interactive|complete|unknown`（`unknown` = 读不到，按 `loading` 处理）；
`verdict` 两档：`complete` ⇒ `empty`（已就绪、确实没有候选），其余 ⇒ `loading`——**这两个键与值域
是已发布的兼容契约，不变**。`pool_verdict` ∈ `navigating|not_ready|ready_empty|ready` 是引擎
`_poolReadiness` 的四档判档（配 `evidence` 观测事实与有界 `hint`；旧引擎缺这两个键 = 桥不补），
口径见 §3「传输/就绪证据」节。整块 ≤600 字符，超限先丢 `hint`、再丢 `evidence`，旧三键恒在。
**元素非空时这个键不出现**（响应形状与改动前逐字节一致）。它是**事实不是门**：不改 `ok`、不阻断、不判完成。

列说明：**引擎 observe** = `src/engine/observe.ts` 的 `ObserveElement` 键（`—` = 该面不产）；
**引擎 inspect** = `amber inspect --json` 元素行的键（`—` = 该面不产）；**出现面** 是桥输出面
（两面 / 仅 observe / 仅 inspect）；**可作地址** = 能否直接作为 act/read 的 target；
**上限** = 桥 `ElementView` 投影的界（`src/support/session-contract.ts` 的
`SESSION_ELEMENT_VIEW_LIMITS`）。缺键 = 该面引擎未提供，桥**透传不补算**。

| 字段 | 引擎 observe | 引擎 inspect | 出现面 | 可作地址 | 上限 | 语义 / 契约事实 |
|---|---|---|---|---|---|---|
| `ref` | `ref` | `ref` | 两面 | 否 | — | 展示/对账锚：observe 面是观察序号 `oN`，inspect 面是池 ref `eN`；不是动作地址：act/read/extract 的 target 只认 hint 字符串或 CSS |
| `hint_candidates` | `hint_candidates` | `hint_candidates` | 两面 | **✅ 地址** | ≤6 条 × ≤200 字符 | 自证 hint 候选：每条经同一个 `hintMatch` 在对应集合上验证「恰好唯一命中该元素」；**唯一可作动作地址的字段**；跨帧为 `<label> frame:<origin链>`，同名组为 `within:`，同文案重复组为 `in-row:`/`row-index:`，label 不可用时为 `<角色词> within:#…`（闭集五角色词 + 祖先链 ≤4 段；无 `anchor_ids` 或 `div`/`span` 等非闭集标签不产） |
| `tag` | `tag` | `tag` | 两面 | 否 | — | 元素标签名（小写） |
| `role` | `role` | `role` | 两面 | 否 | ≤60 字符 | 显式 ARIA 角色（`role` 属性，小写）；没有角色时缺键 |
| `label` | `label` | `label` | 两面 | 否 | ≤200 | 可见标签（匹配口径是引擎 `full_label` 的 ≤200 前缀）；人读信息：可读、不可当地址；照抄进 target 不构成寻址 |
| `text` | `text` | — | 仅 observe | 否 | ≤200 | 元素**可见文本**（去掉 style/script 子树后的内容文本）；`aria-label` 优先时 `label` 是属性值、`text` 才是页面上的可见名；人读信息，不可寻址 |
| `label_source` | `label_source` | — | 仅 observe | 否 | — | `label` 的取值档位（闭集 `aria-label` / `label` / `text` / `title` / `none`；`name`/`id`/`data-test` 是保留位、当前不产出） |
| `label_truncated` | — | `label_truncated` | 两面 | 否 | — | `label` 被截断过（引擎匹配口径 200，或桥层按 `labelMaxChars` 再裁）；inspect 面由引擎置位；observe 面引擎不产此键，桥在裁剪时自己置位 |
| `hints_truncated` | — | — | 两面 | 否 | — | 引擎给的候选条数多于桥收集上限（桥侧独立置位）；兼容位：当前两侧候选生成上限都低于收集上限，实际不会出现 |
| `href` | `href` | `href` | 两面 | 否 | ≤160 字符 | 链接地址（inspect 面是去 origin/query 的展示投影，observe 面是 DOM 原始属性） |
| `href_full` | — | `href_full` | 仅 inspect | 否 | ≤160 字符 | 原始 `getAttribute('href')`（query/fragment/origin 都在）；observe 面的 `href` 本身就是原始属性；此键只在 inspect 面出现 |
| `class_names` | `class_names` | `class_names` | 两面 | 否 | ≤8 条 × ≤40 字符 | 有界类名清单 |
| `anchor_ids` | `anchor_ids` | — | 仅 observe | 否 | ≤8 条 × ≤40 字符（实现界） | 祖先 `id` 链（内→外、小写）——**地址素材不是地址**：单独照抄不构成 hint，写进 target 必须配合 `within:`（如 `展开 within:#review-a`）；与 `declared.ts` 的 `anchor_ids` 同一口径（共享 `ANCHOR_JS` 单源），无 id 祖先时缺键 |
| `id` | `id` | `id` | 两面 | 否 | ≤60 字符 | `id` 属性（空值缺键） |
| `name` | `name` | `name` | 两面 | 否 | ≤60 字符 | `name` 属性（空值缺键） |
| `data_test` | `data_test` | `data_test` | 两面 | 否 | ≤60 字符 | `data-test` 属性（空值缺键） |
| `input_type` | `type` | `input_type` | 仅 inspect | 否 | ≤60 字符 | `type` 属性（input 族语义）；同一事实三面两个键名：引擎 observe 面叫 `type`、inspect 面叫 `input_type`；桥的投影只读 `input_type`，所以 observe 面桥不收这个引擎键（引擎有、桥面不给）——如实的现状，不改运行时输出 |
| `bbox` | `bbox` | — | 仅 observe | 否 | — | 视口坐标盒 `{x,y,w,h}`（人读几何，不可寻址） |
| `visible` | `visible` | — | 仅 observe | 否 | — | 可见性（`includeHidden:true` 时不可见行也会出现） |
| `admitted` | `admitted` | — | 仅 observe | 否 | — | 当前准入面（准入选择器 + 可见 + 至少一条自证 hint）可解析 |
| `why_not_admitted` | `why_not_admitted` | — | 仅 observe | 否 | ≤400 字符 | 不满足 `admitted` 的可行动原因（不是错误码堆叠）；桥按词边界截断：`#id` / `[data-test=…]` / `[name=…]` / `role=…` 寻址 token 不从中间切断 |
| `frame` | `frame` | — | 仅 observe | 否 | — | 元素所在帧下标（0 = 主 frame，对应 `frames[]`） |
| `frame_origin` | `frame_origin` | `frame_origin` | 两面 | 否 | ≤60 字符 | 元素所在帧的 origin；未知 origin 帧（about:blank/srcdoc）两面都不出此键——这类帧不可被任何 `frame:` 命中 |
| `frame_path` | `frame_path` | `frame_path` | 两面 | 否 | ≤4 段 × ≤64 字符 | 帧 origin 祖先链（外→内；主帧省略） |
| `row_texts` | `row_texts` | — | 仅 observe | 否 | ≤6 行 × ≤40 字符 | 行上下文文本（`in-row:` 匹配底座与词元来源）；引擎两面都采集，但 inspect 的元素行不投影此键；仅同文案重复组元素携带，不进模型面 |
| `row_index` | `row_index` | — | 仅 observe | 否 | — | 同文案重复组内的 DOM 先序位次（1-based；`row-index:` 匹配底座）；与 `row_texts` 同采集面，同样只在 observe 元素行投影；序漂移责任在作者 |
| `structure_path` | `structure_path` | `structure_path` | 两面 | 否 | ≤160 字符 | 结构证据：祖先 tag/`#id` + 同 tag 兄弟序号 + 帧下标前缀；**诊断证据，不可照抄**：动态页面（重排/虚拟列表/插入广告）随时失效，不是 hint |
| `structure_unstable` | `structure_unstable` | `structure_unstable` | 两面 | 否 | — | 结构证据的不稳定标记（与 `structure_path` 同出现，一眼看出不是 hint） |
| `action_family` | — | `action_family` | 仅 inspect | 否 | ≤60 字符 | 动作族（池投影 `elemFamily`：click/fill/select/check/upload） |
| `action_capabilities` | — | `action_capabilities` | 仅 inspect | 否 | ≤60 字符 | 动作能力面（含 slider/scroll/drag/hover/upload 等特殊控件能力）；条数由桥投影按字面量 8 收集（`ACTION_ADAPTERS` 共 10 种，单元素同时具备 >8 种能力的页面上会被裁到 8）——该条数界没有进 `SESSION_ELEMENT_VIEW_LIMITS`，故「上限」列只记单项字符界 |
| `near` | — | `near` | 仅 inspect | 否 | ≤60 字符 | 近邻上下文锚（既有 `near~` 属性词匹配的池字段） |
| `surface` | — | `surface` | 仅 inspect | 否 | ≤60 字符 | 准入类目标记（native-control / aria-role / …，只进 inspect 与类目计数） |
| `heuristic` | — | `heuristic` | 仅 inspect | 否 | ≤60 字符 | 启发式伪按钮标记（宽扫通道专属，审计可辨） |

**引擎 ↔ 桥的差异（如实记录，不是缺陷）**：`label_truncated` / `hints_truncated` 是桥侧派生位
（引擎不产，桥在裁剪时置位）；`input_type` 是同一事实的**两个引擎键名**——引擎 observe 面叫 `type`、
inspect 面叫 `input_type`，桥投影**两个键名都读**（先 `input_type` 再回退 `type`），
所以两面经桥看过去同名同义，键名差异不外泄；
`row_texts` / `row_index` 引擎两面都采集，但只有 observe 元素行投影（inspect 元素行不带）；
`href_full` / `action_family` / `action_capabilities` / `near` / `surface` / `heuristic` 是 inspect 面
独有（池投影与宽扫标记），observe 面不带；`bbox` / `visible` / `admitted` / `why_not_admitted` /
`frame` 是 observe 面独有（准入诊断与几何），inspect 面不带。差异本身是各面的职责分工，
改它属可见的契约变化，需单独成批。

- 行数 cap：**硬上限 200**；缺省按面绑定——桥面 observe 与 `amber inspect` 缺省 **60**，引擎面
  observe 缺省 **120**（`observe.max` 是规格 `faceDefaults` 的显式面绑定；06 A/B 预注册
  `06-observe-60-vs-120.md` **NOT RUN**，证成前桥保持 60）。参数名：inspect 用 `max_elements`、
  observe 用 `max`；observe 帧上限 ≤6。
- `ambiguity`（会话 `act` 歧义停，A2/F55）：`target ≤120`、`source`、`tier`、`would_act_ref`、
  `candidates_total`/`truncated`，候选 ≤5 行（`ref`/`tag`/`role` ≤16、`label`/`class`/`near` ≤40、
  `frame`、`frame_origin`（引擎 ≤120，桥 clip ≤60）、`same_label`、`suggested_hint` ≤200——B 批后
  可容 4 段 `frame:` 链，F82 起可容 `in-row:<token>` 行锚候选，F83 起可容 `row-index:N`
  顺序行锚候选）。`source:"dom_fallback"` 不给
  `near`/`suggested_hint`。判据与 run 命令步
  同一份 `hintCandidates` 谓词，**run 面不受影响**。
- `row_evidence`（run 面动作 trace 行，F83）：声明 `row-index:`/`in-row:` 的目标解析成功后
  additive `{row_index?, row_texts?}`（所选 Elem 实值，字段存在才出现；缺省路径零新字段）——
  事后可审计"点的是哪一行"（row_index 回答第几个成员、row_texts 回答那一行长什么样）；
  事后归因用途见 APP_SCRIPT_AUTHORING §4.13 的 done 断言纪律。
- `ax`（observe 顶层证据块，引擎缺省随观察附带）：与 `inspect --json` 的 `ax` 同一取树实现
  （`src/engine/ax.ts`）同一口径——`{available:true, source:"playwright"|"cdp", interactive_count,
  counts_by_role, interactive_counts_by_role, nodes(≤50), nodes_truncated, total_nodes, pool_size,
  not_in_pool, not_in_pool_basis}`；与 inspect 的唯一差异是 `pool_size`/`not_in_pool` 的对照底座：
  inspect 对照运行池投影 label，observe 对照**本次观察的准入元素**（admitted）label（`not_in_pool_basis`
  随块给出口径原文）。近似口径只用于指出"浏览器认为可交互而观察集合没指向"的信息差，不作
  可点击/存在性断言。取树失败/无 CDP 会话/超时 ≤3s = `{available:false, reason}`，不抛栈、
  不阻断其余观察面；只读证据：不进模型面、不参与 admitted 判定；dry/replay 不访问浏览器 =
  无此键（缺键 = 引擎没给，桥透传不补算）。

### 3.3 pilot 驾驶协议（引擎库面；CLI 入口已移除，agent 面经 `amberflow_session` 的 drive 系列 op）

stdout 纯 JSONL：`started` / `drive` / `handoff` / `command_result` / `log`（unsolicited
诊断行，`{type:"log",unsolicited:true,line}`；桥面投影只留 `type`）/ `pilot_end` 每行一个
JSON 对象（`drive` 行在值键漂移回放步另带 `value_target_drift:{from,to}`——只两个键名，
不含值；无回放则键不出现）；`pilot_end` 只发一条（idle/中断/异常的 `code`/`reason` 并进汇总行），摘要恒含
`steps`/`stop_code`/`conf_floor`/`model_asks`/`rule_picks`/`model_picks`/`handoffs`/`fallbacks`
（laya 档另带 `cache:{hits,misses}`），恒带 `pilot:true`。桥面 `events[]` 的 `type:"handoff"` 行按交接块
同一有界白名单投影（键名 `handoff`，`why_stuck.evidence` 仍整体丢弃）；`drive` 首轮的 `started`
块与 `events[]` 的 `type:"started"` 行共用一份有界投影。`conf_floor` 是本次驾驶的**有效闸门
刻度**（CLI > provider 自报 > 全局缺省），与 `weak_picks`（固定按全局默认刻度筛票面）分工不同：
前者说"闸门实际在哪"，后者说"哪些票低于文档默认刻度"。退出码：0 = `final_signal_held`；
1 = `browser_dead`；3 = 被停因挡住（含 abort / idle 超时）。

驾驶问句 = 总目标 + `当前页: <url>` +（声明了 `--expect-url` 时）`期望页: <子串>` +
`已执行: 1.<label>[changed|no_change|failed]; …`（最近 ≤6 步、每步 ≤40 字）。步史只记
**已执行 + outcome**，不写"已完成"——no-op 点击若被当成进展，模型会复读烧预算。

`--expect-url <子串>`（可选）：每轮驾驶前检查当前 URL 是否包含它；不包含 = 确定性停
`off_task_page`，不继续在漂移页上抽池/问模型。`started` 事件（引擎面）与 handoff **顶层**（以及
evidence）都回显 `expect_url`；桥面 `events[]` 的 `started` 行投影
`type/ok/url/attached/out_dir/expect_url/frames_excluded`（`attached` 只在附着模式出现，
`out_dir`/`expect_url` ≤300 字符），`drive` 首轮的 `started` 块走同一投影——Agent 既能读交接块
顶层，也能读起步现场。`started`/`handoff` 证据还回显 `frames_excluded:[{origin,index}]`（被 hosts
信封排除的**跨注册域**子 frame——与声明条目同注册域的子帧免检进池，见下）。这一份事实的
可见性由**两道白名单**共同兑现：引擎的会话投影（`started` 事件与交接块顶层）与桥面投影都放行它
（条数 ≤8、单条 `origin` ≤120 字符，共用同一份有界投影；无排除帧 = 两处都不出现该键，旧形状
逐字节不变），Agent 因此能拿结构化事实核对 `what_would_unblock` 第一条那句
"把 origin 加入 hosts 后重试"。桥面仍整体丢弃 `why_stuck.evidence`——读顶层那个。

`hosts` 信封（声明才生效）：判定的唯一来源是发起方声明，`null`/`[]`/全空串 = **不设防**（不按
入口 URL 推断）。声明后信封在驾驶中途生效，与 run 面 `hostGate` 同一谓词（`disallowedHost`，
主页面 URL 判定；popup/新标签不在该判定内，run 面另有 `popup_not_allowed`）。
**子 frame 的解析面免检**：子帧 hostname 与任一声明条目**同注册域**（双向两段近似；IP
只认精确相等，协议/端口不参与）就不需要声明进 hosts——天然进池/hint/done/when 解析面；
只有跨注册域子帧被排除出解析面（`frames_excluded`）：
- 轮首：当前页 URL 越界 = 确定性停 `host_not_allowed`——在抽池/问模型**之前**，且在最终信号判定
  **之前**（越界页上的信号成立不算完成）；
- 步尾：动作把主页面带出信封即停，交接**顶层** `off_envelope`（= 落地 URL，区别于
  `handoff.url` 的停驶页锚点）写明是哪一步走出的；engine 面 `why_stuck.evidence.off_envelope`
  有同一份原始值，但桥面丢弃 evidence，读顶层那个。
- `finish` 在越界页 = `code:"host_not_allowed"` 单行拒绝（既有码），交接保持打开，先 `redirect` 回内。
`started` 不新增**信封字段**（被排除 frame 的 `frames_excluded` 见上段，信封本身不另立字段）；
生效信封在会话 `open`/`goto` 响应的 `hosts` 与 `drive_status` 的 `stop_code` 上可见。CLI `amber session --url` 不带 `--host` 时由 CLI 从 `--url` 推断入口 host
并显式传给 pilot——所以**那条默认路径的信封是生效的**（与"引擎库面未声明 = 不设防"是两层口径）。

stdin 兜底指令闭集（每行一个 JSON 对象；单行失败纪律与 session 同源——坏 JSON/未知/被拒
指令只回执一条错误、继续等下一条，不杀会话）：

| 指令 | 形状 | 语义 |
|---|---|---|
| `resume` | `{hint?, goal?, value?, target?, skip?}` | `goal` = **细化题面**（弃权是"按这个题面无法决策"，正确响应是把题面改得更可达——补背景 / 补目标 / 补前置条件，而不是接管任务）：写进总目标、**不调 `redirectReset()`**，所以步史 / 账本 / 禁选全部保留，同一目标再试仍受 `guardStop` 约束；与 `hint` 成对——`hint` 点名一步，`goal` 换更可达的题面；回执带 `goal_digest` 证明细化已落地。`value` 对象 = 多槽 k:v 并入值袋；字符串 = 单值，键序 `target` → 交接块顶层 `needs_value.key`（引擎记录的未决目标键）→ `resumed`（历史兜底；真实标签永不命中它），带 `hint` 时值跟 hint 命中目标走；**值键跨轮漂移**（同控件的抽池 label 形状变了，如首轮 `label="Search Google Maps"`、次轮只剩 `name=q`）不必照最新交接键重发：引擎按 name/id 稳定身份把已给过的值回放到本轮键（池内该身份唯一才回放；身份变了/无法证明则不粘，如实再要值）；`hint` 唯一命中即确定性执行（零模型），撞歧义（多候选签名互异）= `target_ambiguous` 只停不选，落空 = 下次交接**顶层**带 `resume_hint:{hint,missed:true}`（evidence 里有同一份原始值；若点名本身是闭集表达不了的 CSS 构造，evidence 另带 `resume_hint_shape` 点名「形状非法 + 解析成了什么」——与「页面上没有这个元素」可区分；合法形状落空不带该键）；`skip:true` 把最近一次驾驶选中的目标加入禁选后继续 |
| `continue` | `{extend_steps?}` | 预算停因（`stop_code:"budget_exceeded"`）专用：追加 `extend_steps` 步（缺省 32、单次 1..200、累计上限 400）并接上同一驾驶段（步史/禁选/账本/trace/record 全保留）；单次越界 = `config_error`（不 clamp），累计超上限 = `budget_ceiling` + `can_continue:false`；步史与段级 `final_signal`/`expect_arrival` 保留（只有 `redirect` 清段级声明） |
| `redirect` | `{url? \| goal?}` | 换入口或换目标；步史与禁选清段重新累计，**预算不清零**（预算重置请起新 pilot）；**段级完成声明随之作废**——`final_signal` / `expect_arrival` 不跨 redirect 生效，续做须重新声明（之后 `finish` 不带 `signal` 且无新预声明 = `config_error: finish needs a signal`；`expect_arrival` 不再命中旧锚点） |
| `answer` | `{consult_id, answer:"approve"\|"reject", reason?}` | 应答 `consult`（`kind:"attest"` 终点见证 / `kind:"login_wall"` 动作前登录墙）。`attest.approve` 仅把已成立的预声明信号落成终态，`reject`/超时保持 consult、不 `verified`；`login_wall.approve` 只搬一次性批准，下一轮按 esig 重定位执行（找不到 = `low_confidence`），`reject`/超时落 `account_wall_before`、零动作；无 consult 或 id 不匹配 = `config_error` |
| `finish` | `{signal?}` | 声明最终信号（或复用预声明的 `--final-signal`）；`checkSignal` 验证成立才记 `final_signal_held`。**预声明成立优先**（记 `proof:"predeclared"`、`verified:true`）；预声明不成立而 Agent 信号成立 → `proof:"agent_declared"`；都不成立 = `code:"signal_not_held"` 单行拒绝，交接保持打开。`signal` 走 `drive_command` 白名单（`validateSignalSpec` 同一校验器） |
| `abort` | `{}` | 终止，落已走轨迹（exit 3） |

`--driver agent`（消融对照臂）：每步投影 `step_request`（有界候选：`ref`/`tag`/`label`/
`hint_candidates`，≤40 行——hint_candidates 经引擎 `hintMatch` 自证唯一命中，照抄进
`resume.hint` 即确定性执行）后等待点名，零模型票；`resume` 无需 open handoff；
`pilot_end` 摘要带 `driver:"agent"`；桥面 `drive_close.summary` 投影同一白名单
（`failed_asks`/`cache`/`expect_url`/`code`/`reason`/`last_error` 都保留，`cache` 只留 `hits`/`misses`）。

危险闸门：每个待执行动作过 `DESTRUCTIVE_PATTERNS` 关键词闭集（单源 rules.ts，与桥
denyDestructive 同源）——命中 = `risk_declined` 结构化失败 + 禁选，绝不静默执行；连续
拒绝达 inert 阈值 = `stuck_inert`；兜底指令闭集里没有 confirm，Agent 无法越过。

桥面入口：**agent 侧走查统一经 `amberflow_session` 的 `drive/drive_command/drive_status/
drive_close` op**（同一 session 子进程/同一 page，跨调用保状态；带登录态后再驾驶）。原
`amberflow_pilot` one-shot 工具已移除——它每次起独立浏览器、无 cookie/登录态，真实站点极易撞
登录墙，且与 session drive 重复。引擎 `amber pilot` CLI **已移除**；驾驶协议保留在引擎库面（`PilotRuntime`，`verify:pilot`
lane 直接驱动）。交互式常驻驾驶（跨调用同现场、逐交接喂指令）**已落地**：host 是 `amber session` 子进程，经 `amberflow_session` 的 `drive/drive_command/drive_status/drive_close` op 实现（同一 page、`pilot:true`/`attached:true`；见本文件「`amberflow_session` 的 `drive` 系列 op」段）。

`PilotHandoff` 交接块（停因投影；字段冻结，单源 `src/app/pilot-contract.ts`）：

| 字段 | 口径 | 说明 |
|---|---|---|
| `stop_code` | 闭集 13 码 | `final_signal_held` / `budget_exceeded` / `off_task_page` / `host_not_allowed` / `unreachable` / `config_error` / `low_confidence` / `target_ambiguous` / `needs_value` / `stuck_inert` / `no_model_runtime` / `browser_dead` / `page_builtins_clobbered` |
| `low_confidence_kind` | 可选，仅 `low_confidence` 且未被 `precondition_named` 命名 | 三义分类闭集 `observation-empty` / `observation-all-forbidden` / `model-unsure`：池里没候选 / 抽到但全被排除 / 有可用候选但模型没把握（**声明式到站停时模型未被询问，此处仍按池计数发 `model-unsure`——读到它请先看 `abstain_reason`**）。同一码的三种处置方向相反；`summary` 里带同档位的人话方向（"先查抽取/等渲染，不要调题面" / "先查为什么都被排除" / "这才该调题面或换问法"）。**模型显式弃权时方向按池构成分流**：`model-unsure` 且无到站证据 → 方向是"**先看池里有没有目标元素**"（**不自动断言题面不可达**——目标在 top-k/池里才是题面问题，用 `resume{goal}` 细化；不在池里是目标不在当前页：换入口/换页面/换会话，headless 受限视图可 `open{headful:true}` 重开；判断交给看得到 top-k 与池的调用方）；空池 / 全禁选 = 池召回 → 仍"先核对是否已达成，再查池召回"。两种都带票面分数（最高候选 / 弃权槽）——弃权证据始终留在摘要里。其它停因**键不出现**（旧形状不变）；必须放顶层（桥面丢 `why_stuck.evidence`） |
| `observation` | 可选，仅 `low_confidence` | `{pool_size,forbidden,empty_labels}`（三个整数，取自当场池与禁选集）：档位说处境，计数说"是不是真的"——两者必须一起读。必须放顶层（理由同 `low_confidence_kind`） |
| `model_abstain` | 可选，仅 `low_confidence` 且模型显式弃权 | `{pool_size,asks}`：区分「模型看了 N 个候选说都不行」与「引擎根本没拿到选择」——两者同落一个码，没有它摘要可能对第二种说"该调题面"。摘要同时认**概率头**：`argmax(probs)` 落在保留弃权槽（`<none>`）即按弃权走方向，所以个别没有本键的样本也不会被误判。`pool_size` 与 `observation.pool_size` 同一份读数，`asks` 与 `drive_close.summary.model_asks` 同口径 |
| `top_k` | 可选，≤5 条，仅 `low_confidence` 且拿到模型投票信号 | 低置信时模型实际给分的候选 `[{ref,label,score}]`（按 score 降序；`ref` ≤24、`label` ≤40 字符、`score` 三位小数；保留弃权槽 `<none>` 不是候选，永不出现在这里）：回答「差在哪、该补什么题面」——`observation` 说池子本身有没有病，`top_k` 说模型把票投给了谁。无模型信号（连池都没抽到、`no_model`）时**键不出现**；必须放顶层（桥面整体丢弃 `why_stuck.evidence`） |
| `nav_error` | 可选，仅 `unreachable` / `config_error`，≤300 字符 | 落在 Chrome 错误页时还原的浏览器原文（`net::ERR_*`）。错误页事后读不到正文，这是唯一原文来源；`what_would_unblock` 的对应两条直接指向它 |
| `off_envelope` | 可选，仅 `host_not_allowed`，≤300 字符 | 走出 hosts 信封的**落地 URL**：「该加 host 还是换入口」的唯一判据 |
| `expect_url` | 可选，已声明即出现（任何停因），≤300 字符 | 任务页期望 URL 子串：`off_task_page` 的建议说「偏离 --expect-url」，这里给出**值**。必须放顶层（桥面丢 `why_stuck.evidence`）；evidence 与 `started` 事件（引擎面）另有同名副本；桥面 `events[]` 的 `started` 行与 `drive` 首轮 `started` 块同样投影它（≤300 字符） |
| `needs_value` | 可选，仅 `needs_value` 停因，3 键 | `{target,key,ref}`：哪个目标要值（`target` 可读、`key` 是 `resume.value` 字符串形式的绑定键、`ref` 是池内定位），**不含值**。必须放顶层：桥面丢 evidence 时只剩建议文本可猜，`target`/`ref` 全丢 |
| `resume_hint` | 可选，仅落空后第一次交接，2 键 | `{hint,missed:true}`：上次 `resume.hint` 落空的原文（**不含值**）——这正是 Agent 被再问的原因。必须放顶层（理由同 `needs_value`） |
| `ledger` | 可选，≤8 条，无记账不出现 | `[{desc,tries,last_outcome}]`：已试目标账本——**细化题面前先读它**（哪个目标试过几次、末次结果如何），避免把已经证明走不通的路再走一遍。与 `why_stuck.evidence.ledger` **同源**（顶层不是新算的事实）；必须放顶层——桥面整体丢弃 `why_stuck.evidence` |
| `forbidden` | 可选，≤40 条，空集如实给 `[]` | 当轮禁选 ref 清单：与 `observation.forbidden` 的**计数**同源，这里给**具体 ref**——`top_k` 里出现某个 ref 时，先看它是否已被禁选（禁选不是"模型没看上"，是"试过走不通"）。与 `why_stuck.evidence.forbidden` 同源；必须放顶层（理由同 `ledger`） |
| `pool_window` | 可选，无池不出现 | `{cap,pool_size,at_cap}`：决策池的窗口事实——`at_cap` 只说明池大小触到窗口上限（证据面，不改驾驶行为）。与 `why_stuck.evidence.pool_window` 同源；必须放顶层（理由同 `ledger`） |
| `frames_excluded` | 可选，≤8（无排除帧则键不出现） | `[{origin,index}]`：被 hosts 信封排除出解析面的**跨注册域子 frame**（`index` = 池内真实 frame 下标，排除不重编号；`origin` ≤120 字符）。生成侧 ≤6（`why_stuck.evidence.frames_excluded` 同一份数组、同一旧承诺），引擎/桥投影界 8 条。必须放顶层：桥面整体丢弃 evidence，而 `what_would_unblock` 已按它给出「把某 origin 加进 hosts」的建议。`started` 事件（`events[]` 里 `type:"started"`）与 `drive` 首轮 `started` 块回显同一形状与同一上界（桥面两处都投影） |
| `step_id` | 0-based 驾驶步号 | `budget_exceeded` 时 = `max_steps` |
| `goal_digest` | ≤200 字符 | 总目标有界投影 |
| `why_stuck` | `{summary, evidence}` | 一句话摘要 + 有界证据（`inert_run` / `forbidden` ≤40；`frames_excluded` ≤6（同顶层那份数组，顶层界更宽）；声明时 `expect_url`；`needs_value:{target,key,ref,sig,targetId}`（**证据面 5 键**：前 3 键同顶层投影，`sig` = 停驶现场池身份签名（同池定位用）、`targetId` = 稳定身份（跨轮键漂移回放的取数口）；桥面只收到顶层那 3 键）；`resume_hint:{hint,missed:true}`；`resume_hint_shape`（落空 hint 是闭集表达不了的写法时点名"解析成了什么"）；`pool_window:{cap,pool_size,at_cap}`（交接时的池窗口事实）；`observe_wait`（弃权后观察等待的触发/等待/探测结论）；`off_envelope` / `nav_error` / `model_abstain` / `observation` 各带一份原始值）。**未声明 `final_signal`/`expect_arrival` 的段，`summary` 尾句会带"本段未声明 final_signal / expect_arrival：无法裁决完成"**（警告级，不改执行）。**桥面整体丢弃 evidence**：Agent 只读**本表列出的顶层键**（`summary` 是 `why_stuck.summary` 的桥面字段名），evidence 里的同名键只对引擎侧有用 |
| `what_would_unblock` | ≤3 条 | 按停因查表确定性生成，不是模型建议 |
| `evidence_refs` | 四件套落盘路径 | 截图 `.png` / DOM `.dom.html`（>2MB 截断）/ 池快照 `.pool.json` / observe `.observe.json`；各自独立失败、独立缺字段 |
| `url` | — | 停驶页现场锚点 |
| `weak_picks` | 可选，≤6 | 低置信模型票票面事实 `[{step,target,conf,picked_by}]`：只收 **model** 票且 `conf < DEFAULT_CONF_FLOOR`（全局默认刻度）；无则键不出现。**evidence-only**：不判错、不阻断、不新增停因；桥只投影顶层字段（`why_stuck.evidence` 被整体丢弃），故它必须是交接顶层字段 |
| `final_signal` | 可选 | `null` = 无完成信号声明（本 run 的结束态**未被验证**）；有声明 = 有界摘要。结束态真值仍只认 `stop_code:"final_signal_held"`（引擎 `checkSignal`）或调用方信号声明 |
| `policy_refused` | 可选，仅策略拒绝过危险动作 | `{key,requested,effective:"denied"}`：`key` = 命中的 `DESTRUCTIVE_PATTERNS` 词面，`requested` = `op target`（≤200），可与会话 record/pilot trace 里 `action.code:"risk_declined"` 的 drive 行 join。停因仍是 `stuck_inert`，不新增码 |
| `precondition_named` | 可选，仅引擎可命名的前置条件 | `{name,evidence}`：`name` 闭集 `all-forbidden`（池里候选全被排除）/`modal-blocking`（动作前闸门读到遮挡，**或**账本里动作已发出但失败于遮挡 `failed:not-actionable-or-covered`）。**一旦命名，顶层就不再输出 `low_confidence_kind`，也不输出 `abstain_reason`**（precondition 与后两者互斥）；停因码不变，`evidence` 有界 |
| `abstain_reason` | 可选，仅放弃继续驾驶时 | 闭集 `no-valid-target`（池空/模型显式弃权）/`blocking-precondition`（保留给未命名的阻塞前置条件）/`needs-human-value`（`needs_value`）/`arrival-suspected`（声明式到站：`expect_arrival` 的 host+path 命中，**不判完成**；用 `continue`/`resume{...}` 继续或 `abort`）。与 `precondition_named` 互斥；**可与 `low_confidence_kind` 并存**（后者说池/模型处境，前者说引擎为何不再前进）。由引擎按池计数/排除集/缺值事实归类，不是模型自由文本 |
| `unblock_actions` | 可选，≤3 | `[{cmd,args}]`：`what_would_unblock` 字符串的 additive 结构化面。`needs_value` 先给 `{cmd:"resume",args:{value:"<键名>"}}`（值位置只放键名占位，引擎不发明值；**这是占位，不可直接转发**——原样发回会被 `config_error` 拒绝）。弃权（`abstain_reason` 为 `no-valid-target`/`arrival-suspected`）且**未被 `precondition_named` 命名**时给 `{cmd:"finish",args:{}}`：**args 为空 = 人填占位**，语义是"若目标其实已达成，先声明 `final_signal` 再 `finish`"——无信号直发会被 `finish` 面结构化拒绝（`signal_not_held`）；遮挡（`modal-blocking`）场景**不给** `finish`（目标没达成，是点不动） |
| `signal_source` | 可选，仅交接时已预声明 `final_signal` | `predeclared`：本 run 有预声明完成信号（是否成立仍看 `stop_code`）。Agent 现场 `finish{signal}` 的来源只在 `pilot_end.proof`，不在交接块（未验证的声明不透传） |

---

## 4. 职责边界

| 层 | 负责 | 不负责 |
|---|---|---|
| Agent | 目标、脚本、目标 hint、完成信号、控制流、下一步编辑 | 完成裁决、安全闸门、浏览器生命周期、证据格式 |
| 引擎 | `checkSignal` 完成真值、风险/危险闸门、动作、trace、预算、清理 | 替 Agent 猜流程、静默补步骤、自报完成 |
| 桥 | 参数适配、JSON 解析、有界摘要 | 重新实现参数语义、编辑应用源码 |

危险工具步仍然是：干跑 → 人工确认 → 执行；默认拒绝。人工步不自动过；非 TTY 返回 `needs_human`。
Agent 不能自己确认危险动作；确认必须来自部署配置或人类。`meta.pace` 只降低请求频率，
不是反爬对抗。

### 4.1 救援中断（result.rescue，v1）

- `result.rescue` **只在真实求援出现**；权威形状句（逐字来自 `schema-gen.ts` 的
  `RESCUE_RESULT_SHAPE_TEXT`，prompt-hit doc 组闸门，勿手抄改写）：

  > result.rescue 只在真实求援出现：{kind, mode:'stop'|'suspend', why_stuck:{summary(≤400字zh), stop_code?, step_id?}, what_would_unblock[≤3]}；stop = 序列化进结果，suspend = 调用栈内等待（必须显式）；其余运行产物逐字节不变

  Agent 读到它时应把 `why_stuck.summary`（zh 权威）与 `what_would_unblock` 如实转述给人，
  不要自己编下一步。
- v1 三 kind：`action` / `value` / `authorization`（谁能修分别为人操作 / 人供值 / 人授权）；
  零新增停因——只复用 `needs_human` / `needs_value` 等既有停因，schema 见
  `amber schema ctx --topic intervention`。
- 机器层 `agent_hint`（en，`{fact, recommended_action, stop_condition}`）经桥生成物
  `RESCUE_AGENT_HINTS` 分发——面向模型的事实/建议/停手条件，不是给人看的翻译。
- 影子开关权威句（逐字来自 `schema-gen.ts` 的 `RESCUE_SHADOW_SWITCH_TEXT`，prompt-hit doc 组闸门）：

  > 影子开关 AMBERFLOW_RESCUE_SHADOW=1：影子期只构造求援请求 + 计算结局写 sidecar（rescue-shadow.json），不调任何交互通道、旧路径权威、默认产物零字节不变；其余值一律视为关

  设计出处 `docs/INTERVENTION_RESCUE_MODULE.md`。

---

## 5. 验证

- 作者回路用用户作用域临时应用验证：`new → check → explain → run --dry-run → run --max-steps`。
- 完整运行用真实站点（`online/` 或临时应用），证据写仓库外。
- 桥验证：重建 `integrations/dsh-bridge`，由子代理只通过 `amberflow_*` 工具完成
  “inspect → app_create → 编辑 app.mjs → app_check → run” 的端到端流程。
- 元素字段合同（§3.2）由 `npm run session-contract:check` 守卫：表 ↔ 三面源码双向交叉校验 +
  「动作地址只来自 `hint_candidates`」不变量。改 observe/ElementView 的字段先改
  `src/support/session-contract.ts` 的 `SESSION_ELEMENT_VIEW_FIELDS`，再 `--write` 重生成桥侧常量。
