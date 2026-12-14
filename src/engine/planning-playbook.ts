/**
 * 高效规划流程（Planning Playbook）的**唯一出处**——引擎不只被动报错，要在规划路径的
 * 每个节点主动告诉 Agent「下一步怎么走最高效」。
 *
 * 文本由六个面投放（同一句话，不许各面手抄）：
 *   ① `apps new` 骨架注释（commands/apps.ts，Agent 建应用的第一眼，工具结果直接带源码）；
 *   ② `inspect` 的 next 建议（commands/inspect.ts，按池状态**条件触发**，空池才引导）；
 *   ③ run 失败的 next 建议（app-runner.ts CLI 输出与 report.md，按 stop_code 映射）；
 *   ④ executor 停因 reason（hint 未命中附闭集——闭集文本仍由 `grammar-prompt.ts` 生成）；
 *   ⑤ 桥生成物（grammar.generated.ts 的 PLAN_PLAYBOOK_SHORT，桥 "called, not embedded"）；
 *   ⑥ 文档快速路径（docs/APP_SCRIPT_AUTHORING.md 逐字嵌入，prompt-hit 第 6 层校验）。
 *
 * 蒸馏自双代理实测（93 min 任务分解：纯执行 4%、取证 26%、迭代改版 16%——
 * 本 playbook 压的就是那 42% 的规划期信息获取成本）。v2.2（六步、决策驾驶优先）并入 12 轮
 * 真站实测的结论：骨架正确但覆盖不全，最贵的返工全部发生在「静态看页面 → 直接写正式
 * 应用」的缺口里——②委托驾驶就是补这个缺口（走查工具与产出物详见
 * docs/APP_SCRIPT_AUTHORING.md「决策驾驶优先」节）。
 *
 * 数字单源 = `src/support/tuning.ts`：③ 的候选窗口容量从 `POOL_CAP_ELEMENTS` /
 * `WIDE_SCAN_POOL_ELEMENTS` 渲染（同一纪律见 `grammar-prompt.ts` 的 `CANDIDATE_WINDOW_TEXT`）。
 * 改容量常量必须重录 prompt-hit 快照并同步 `docs/APP_SCRIPT_AUTHORING.md` §0 的逐字嵌入段。
 */

import { POOL_CAP_ELEMENTS, WIDE_SCAN_POOL_ELEMENTS } from "../support/tuning.ts";
import { stepTimeoutNextArms } from "./step-timeout-reason.ts";

/** 六步法 v2.2 全文（文档逐字嵌入 + apps new 骨架注释逐字插入，prompt-hit 校验）。 */
export const PLAN_PLAYBOOK_TEXT = `高效规划六步法 v2.2（决策驾驶优先）
前提：驾驶权在引擎，证明权在信号，产出是 app.mjs。
① inspect 先看：\`amber inspect --url <页> --json\`；hint_candidates 有候选就照抄，核对 op 能力面与词面在池（probe/DOM 命中 ≠ hint 可命中）。
② 委托驾驶（三步）：
a) 起会话并记轨迹：\`amber session --url <入口页> --record <轨迹文件>\`（要导出骨架就必须在 open 时加 --record）。
b) 驾驶：stdin 发 \`{"type":"drive","goal":"<一句话>","max_steps":N}\`（桥：\`amberflow_session\` 的 \`op:"drive"\`）；决策源可用性看 \`amberflow_status\` 的 decision/ask probe，CLI 看 \`amber doctor\` 的决策源行。停驶按 handoff 解锁：先 observe/act 补步 → 再 resume 带 hint/value；换题面用 redirect，收尾 finish/abort；只有决策源不可用或必须真人验证才降级纯手工。
c) 落资产：\`amber session export --record <轨迹文件> --id <appId>\`（只出骨架，不归纳 done；--force 覆盖 apps new 的同名骨架），再进 ③。
探针链/plan/walk 仅作单步取证或决策源不可用时的替代走查。带出五样：能力墙（卡在哪）、产品事实、提槽清单（值→slots）、done 素材、绕行决策（换入口/来源）。
③ 规划应用：done 四形态——正向锚、否定配 exists、多动作后判、状态前进自检；值只认 slot（缺值如实 needs_value）；候选窗口每步 ${POOL_CAP_ELEMENTS}（宽扫 ${WIDE_SCAN_POOL_ELEMENTS}）；长列表用 ctx.scrollList/ctx.expand（各计 1 步），范围控件用 ctx.setRange；hint 用完整 label（≤200）。
④ 落地应用：单段/单城 + slots，1 步 flow；早停守卫（ctx.fail("blocked:…")）+ meta.policy.done_timeout_ms；\`amber apps check <id> --slot k=v\`，改掉裸 not / any 含 not(exists)。
⑤ 真跑留证：\`amber run <id> --trace\`；失败先看 stopCode/reason，再看 executed/changed、skipped_actions、done_preheld。
⑥ 失败取证：探针先分引擎缺陷/产品事实/任务口径（A/B、对照、双腿）；判别不了就上报。`;

/** 压缩版（桥 `_app_create` 工具描述用；生成物逐字分发，工具描述不能太长）。 */
export const PLAN_PLAYBOOK_SHORT = `高效规划六步法 v2.2（决策驾驶优先）。
① inspect 先看：hint_candidates 照抄，核对 op 与词面在池。
② 委托驾驶：开会话加 --record → 发 \`drive\` 驾驶 → 停驶 observe/act 补步再 resume → \`session export --record <轨迹> --id <app>\` 还原骨架（只出骨架）；决策源不可用才纯手工。
③ 规划应用：done 正向锚、否定配 exists、多动作后判、状态前进自检；值只认 slot。
④ \`amber apps check <id> --slot k=v\` 离线验分支，改掉裸 not / any 含 not(exists)。
⑤ \`amber run <id> --trace\` 真跑，失败先看 stopCode/reason。
⑥ 失败取证：分引擎缺陷/产品事实/任务口径，判别不了就上报。`;

/**
 * 失败特征速查（**通用风控判定，只判不绕反爬风控**：判定 + 早停，不含任何绕反爬手段；验证环节可代过）。
 * 实测来源：多轮移动站取证，特征本身是通用模式。
 */
export const FAILURE_SIGNS_TEXT = `失败特征速查（只判不绕过反爬风控；验证环节可代过）：
- body 极短（<200 字符）+「登录/注册」浮层 = 登录墙：换可匿名读的来源，或凭据+验证步骤；无凭据/未授权 → blocked，别重试表单。
- 关键字段位显示「登录可见」= 服务端门禁：匿名会话拿不到该字段，不是渲染问题，早停。
- 关键列全为占位文案 + 页尾报错 = 站点限流：等待/重试无效，早停。
- 「依次点击图标 / 滑动拼图」= 验证码：用户授权后可用人工步或处理器代过；站点同时以风控/限流拦截（反爬）→ 不绕，立即早停。`;

/** inspect 的空池判定（绝对近空，或相对近空：页面上交互元素多而池几乎没收进来）。 */
export function poolNearEmpty(poolCount: number, interactiveOnPage: number): boolean {
  if (poolCount === 0) return true;
  if (interactiveOnPage < 10) return false;
  return poolCount * 5 < interactiveOnPage;
}

/**
 * inspect 的 `next` 建议：池正常时与历史文案逐字一致（缺省等价），空池才给取证配方。
 */
export function nextForInspect(poolCount: number, interactiveOnPage: number, url: string): string[] {
  if (!poolNearEmpty(poolCount, interactiveOnPage)) {
    return [
      `amber run --goal "<目标>" --url ${url}   # 单次执行`,
      "走查先用 amber session --record + drive，export 还原骨架（六步法②）",
      "amber doctor",
    ];
  }
  return [
    `amber inspect --url ${url} --wide --pool   # 宽扫：含启发式伪按钮的真实 label（heuristic 标记可辨）`,
    "六步法②（委托驾驶）：决策源可用先用 drive，停驶按 handoff 解锁；不可用才用单步探针（arrive + read）验证可达/登录与验证可处理/无风控拦截/数据在 DOM",
    "probe/DOM 命中 ≠ hint 可命中；反爬风控/登录墙等失败特征与早停/代过配方见 docs/APP_SCRIPT_AUTHORING.md 快速路径",
  ];
}

/**
 * run 失败的下一步建议（按停因映射；只收实测验证过的停因，未知 code 返回 null——
 * 宁可不建议，不给泛泛而谈）。hint 未命中的语法纠正由 executor 停因 reason 自带。
 * 键集纪律：schema-gen 的 STOPCODE_MEANING 键集 ⊆ STOP_NEXT ∪ EXEMPT_NEXT
 * （prompt-hit coverage 组断言）——新增停因要么给 next，要么显式豁免。
 */
export const STOP_NEXT: Readonly<Record<string, string>> = {
  max_steps: "预算用尽：先看 trace 各步的 stopCode/reason 找第一个失败；多数是目标不可分辨或页面未变——按六步法② 先用 drive 把该步走通，不可用再单步探针",
  budget_exceeded: "ctx.step 预算用满（status=partial、verified=false）：调高 --max-steps，或按六步法② 用 drive 走查收窄流程（分块/找等价路径）",
  arrive_signal_not_held: "导航完成但 done 信号未成立：确认「动作前不成立、动作后成立」；重 JS SPA 先 inspect --wide --pool 或运行时取证",
  done_not_held: "命令闭集已走完但 done 未成立：检查 done 信号是否真的会在动作后成立",
  low_confidence: "决策低置信：看 trace.decisions 与候选 label；有稳定句柄（id / data-test / 唯一 label）就写 act hint 收窄（六形状见 docs/APP_SCRIPT_AUTHORING.md）",
  decision_service_choice_limit: "候选窗口超过决策服务上限（MAX_CHOICES=200，服务侧 255）：不要放大窗口——用更窄的 act hint 收窄候选，或接受分桶优先级（chrome/viewport 先入池）",
  no_model_runtime: "rules-only 模式需要规则命中：加 target_hint，或配置决策源（docs/DECISION_SERVICE_CONFIG.md）",
  config_error: "停因 reason 自带具体声明错误；改 meta/声明后先 amber apps check <id>（离线）再重跑",
  unreachable: "站点此刻不可达：先 curl/fetch 验证可达——DNS/连接类稍后重试或换入口；导航超时是固定窗口（放宽 --timeout 无效，flow 面用 ctx.open/arrive({timeoutMs})）；改 meta 无效",
  host_not_allowed: "目标主机加进 meta.hosts，或改用 meta.site.pages + ctx.openPage；amber apps check 离线可验",
  navigation_forbidden: "entry-only 拦下入口外直达：改经页面元素导航；确需直达就移除该 policy（`amber apps check` 离线可验）",
  invariant_failed: "看 steps[] 最后一步是否真的到达结束页；amber inspect --probe 实证不变量选择器后再改",
  missing_done: "flow 末尾补 ctx.done()；声明了结束态不变量就必须验收，不能跳过",
  needs_value: "slot 缺值：值必须来自任务输入或数据源（--slot k=v 传入）；没有真实值就如实返回 needs_value 给上游，不要造默认值",
  trace_mismatch: "重放条件不符（脚本版本/输入变了）：重新完整运行，不要重放",
  precondition_skipped: "不是失败：按 stopCode 分支继续；误跳则修 when 条件（先 inspect 实证前提信号）",
  hint_matched_nothing: "hint 在池内零命中：reason 自带六形状闭集提示；先 inspect 拿验证过的 hint_candidates 再改（别自创选择器）",
  needs_human: "非 TTY 遇到人工步：换交互终端重跑，或 --headful 让真人完成后再继续；引擎不假装有人（docs/MANUAL_STEPS_AND_PACE.md）",
  frame_not_allowed: "frame origin 不在信封内：把该 origin 加进 meta.hosts（或改用 meta.site.pages + ctx.openPage）；apps check 离线可验",
  popup_not_allowed: "popup origin 不在信封内：把该 origin 加进 meta.hosts；apps check 离线可验",
  manual_signal_not_held: "人已确认但 DOM 信号复核未过：确认该步真的完成，并复核 done 信号选择器（inspect --probe 实证）；不会静默算绿",
  action_unsupported: "动作不在能力面内：查 amber schema ctx --topic commands 的命令闭集，换成支持的动作或改目标",
  target_not_found: "目标零命中：按 reason 的六形状闭集提示改 hint；先 inspect 拿验证过的 hint_candidates（别自创选择器）",
  target_ambiguous: "多候选歧义：按 trace 候选 label 收窄 hint（id / data-test / 唯一 label）；inspect 拿 hint_candidates",
  hint_matched_no_target: "target_hint 在池内零命中：按 reason 的闭集提示改 hint；先 inspect 拿候选",
  step_names_no_target: "步骤未点名目标且无候选：写明目标或加 target_hint（先 inspect）；属声明层修复，apps check 离线可验",
  noul_unverified: "模型声称 done 但无 DOM 信号可验证：补一个可验证的完成信号（url/css_*）；不要依赖模型口头 done",
  no_progress: "同一元素有效执行多次而信号从不成立：目标疑似死元素或信号永不成立——换目标/修 done 信号（inspect 实证）",
  done_preheld: "done 在动作前已成立（done_preheld=\"fail\" 才停）：换成动作后才出现的证据；确需先动作再判用步级 forceAct:true，或把 policy 改回 warn",
  false_done: "done 只读复核命中假绿（done_guard=\"fail\" 才停）：登录墙/跨出 hosts/否定式 done 零前进——加正向锚，如 all_of(not(...), 正向锚)；误报改回 warn",
  step_timeout: "步级整步挂钟帽用完：先读 stop_reason 的实测构成——零宽扫/升级轮 ⇒ 修 done 信号/选择器或动作（放宽 timeoutMs 无效）；有轮 ⇒ 才放宽 timeoutMs、收窄该步或拆步",
  space_empty: "声明的命令空间在页面无任何可解析元素：先 inspect --wide --pool 实证页面；环境与声明严重不符时修声明",
  nominated_family_empty: "提名族在该页无候选：inspect 实证该族元素是否存在；修 roles/meta 提名或放宽提名",
  nominated_family_mismatch: "动作族与提名不符：按 inspect 实证改提名，或改用页面真实控件族",
  page_builtins_clobbered: "页面内建被换且无法恢复：引擎零动作；让页面在引导后恢复原生内建后重试（直连只在 amber record --cdp / amberflow_learn.cdp），不要改 hint/hosts 声明",
};

/**
 * 显式豁免清单：确实没有可建议下一跳的停因（不进 STOP_NEXT，coverage 组放行）。
 * 每条豁免必须写理由——新增停因时若给不出工程动作，也必须在这里留理由，不许静默漏。
 */
export const EXEMPT_NEXT: Readonly<Record<string, string>> = {
  manual_declined: "人主动放弃人工步——没有工程动作可建议，交给人决策",
  page_not_ready: "页面未稳定是暂态：执行器已带重试；反复出现才需要人查页面本身，无确定性回流动作",
  action_space_exhausted: "候选被禁用到只剩边界，或模型显式弃权（run 面两者同码，看 reason 区分）：按 reason 定位后重评目标与声明，无自动回流",
};

/**
 * 停手出口（兜底规则，层 3 终止条件）：回流建议必须带"何时停止自愈"——
 * 调用方 Agent 最危险的行为是反复改脚本重跑真实站点。投放面：run 失败输出
 * （runNextHint 附在 next 之后）、桥生成物、文档逐字块。
 */
export const STOP_ESCALATION_TEXT =
  "同一停因按 next 修正后重跑仍出现 2 次以上 → 停手：如实上报 stopCode / reason / 已试过的修正，等待人或上游决策；不要再自行迭代脚本或重试。";

export function nextForStop(code: string): string | null {
  return STOP_NEXT[code] ?? null;
}

/** `step_timeout` · 本 run 时间主要花在等 done 信号上（放宽 `timeoutMs` 不会让信号成立）。 */
export const STEP_TIMEOUT_RUN_DONE =
  "步级整步挂钟帽用完、时间主要花在等 done 信号上：修该步的 done 信号/选择器，或修本该让它成立的动作；"
  + "放宽 timeoutMs 只会拉长同一段等待，不会让信号成立";

/** `step_timeout` · 宽扫/升级轮还在搜索（此时放宽 `timeoutMs` / 收窄该步 / 拆步才有用）。 */
export const STEP_TIMEOUT_RUN_LOOP =
  "步级整步挂钟帽用完且宽扫/升级轮还在搜索：放宽该步 timeoutMs、收窄 done/target，或把长流程拆步；"
  + "脆弱页必须显式声明 timeoutMs";

/** `step_timeout` · 两段构成：两段建议如实都给（与 reason 的两段 `Next:` 同口径）。 */
export const STEP_TIMEOUT_RUN_BOTH =
  "步级整步挂钟帽用完：done 信号在窗口内从未成立（修 done 信号/选择器或动作），"
  + "同时宽扫/升级轮还在搜索（放宽该步 timeoutMs、收窄该步或拆步）";

/** `step_timeout` · 时间花在动作/静默等待等非 done 轮询段（放宽只在确需更久时才是解）。 */
export const STEP_TIMEOUT_RUN_OTHER =
  "步级整步挂钟帽用完、时间花在动作执行与静默等待上：先修该步的动作或收窄 done/target；"
  + "这段工作确需更久才放宽 timeoutMs";

/**
 * `step_timeout` 的**本次 run** 建议（报告面）：按停因 reason 的实测构成分流。
 *
 * 报告面手里有本次 run 的停因文案，就不许再给与它矛盾的通用建议——done 永不成立时
 * 「放宽 timeoutMs」必然无效（reason 自己就写了这一条）。构成分流的事实来自
 * `stepTimeoutNextArms`（与 reason 同源的整段常量判定 + 账本轮数）；零轮时宽扫/升级那段
 * 恒不给。
 *
 * 读不出本 run 账本（reason 缺席，或不是执行器按实测构成拼的那条）时回落静态契约条目
 * `STOP_NEXT.step_timeout`——它只说"先读 stop_reason 的实测构成"，不给未经验证的归因。
 */
export function nextForStepTimeoutReason(reason: string | null | undefined): string {
  const fallback = STOP_NEXT["step_timeout"]!;
  if (typeof reason !== "string" || reason === "") return fallback;
  const arms = stepTimeoutNextArms(reason);
  if (arms.rounds === null) return fallback;
  if (arms.done && arms.loop) return STEP_TIMEOUT_RUN_BOTH;
  if (arms.done) return STEP_TIMEOUT_RUN_DONE;
  if (arms.loop) return STEP_TIMEOUT_RUN_LOOP;
  return STEP_TIMEOUT_RUN_OTHER;
}
