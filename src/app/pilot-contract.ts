/**
 * `amber pilot` 的**契约面**（选项/停因闭集/兜底指令闭集/交接块类型，PW1+PW2）。
 *
 * 纪律（docs/PILOTED_WALKTHROUGH_PLAN.md §5 红线的类型化）：
 *   - 模型只投票不生成：驾驶问句走 `mw.pickProposal`（池内闭集 ref），动作类型由
 *     affordance 族判定；这里不存在「自由文本动作」类型。
 *   - 兜底触发确定性：停因全部是引擎既有停因码的确定性判定，模型不能自请兜底。
 *   - 完成只认信号：`final_signal_held` 只有 `checkSignal` 成立才成立；产物恒带
 *     `pilot:true`，不冒充 run 结论。
 *   - 值不猜：`needs_value` 停 → 只接受 Agent 兜底显式给值（`resume.value`）或
 *     预声明 `--slots`；两袋解析与 run 同一套（values → slots）。
 *
 * 停因全部来自引擎既有停因（见 executor/actOnce 的返回面），本表不新造语义；
 * 只有 `final_signal_held` 是 pilot 收尾语义（正因，不是失败）。
 */
import type { PilotIntentSpec } from "./pilot-intent.ts";
import type { RowFactsSpec } from "./row-facts-spec.ts";
// 会话注入 seam 的类型面走 type-only import：契约叶子不得因这一字段把执行器/决策/浏览器
// 那一串运行期模块拖进加载图（pilot-contract 被 CLI/导出面单独加载时也要能零副作用）。
import type { BrowserSession } from "../engine/executor.ts";
import { drivingGoalText } from "../engine/decision-goal-text.ts";

/** 降级原因闭集：决策源失败 / 只有规则面 / 本地模型装配错。 */
export const PILOT_DEGRADED_REASONS = ["provider_degraded", "rules_only", "config_error"] as const;
export type PilotDegradedReason = (typeof PILOT_DEGRADED_REASONS)[number];

/** 驾驶面降级事实（只在非空时出现；健康 run 不出现该键）。 */
export interface PilotDegraded {
  reason: PilotDegradedReason;
  /** 首次观测时**已完成**的驾驶步数（0 = 第一次动作前；不是 1 基失败步号）。 */
  since: number;
  scope: "run";
}

/** 监督档闭集（P3 前只有 rescue；P3 再扩 L2/L3）。 */
export const PILOT_SUPERVISION_LEVELS = ["rescue"] as const;
export type PilotSupervision = (typeof PILOT_SUPERVISION_LEVELS)[number];
export const PILOT_DEFAULT_SUPERVISION: PilotSupervision = "rescue";

/** 完成证据来源闭集：预声明信号 / Agent 现场声明 / 无（未完成）。 */
export const PILOT_PROOFS = ["predeclared", "agent_declared", "none"] as const;
export type PilotProof = (typeof PILOT_PROOFS)[number];

/** 驾驶停止原因闭集（引擎既有停因码 + pilot 收尾正因）。 */
export const PILOT_STOP_CODES = [
  "final_signal_held", // 声明的最终信号被 checkSignal 验证成立（正因收尾）
  "budget_exceeded",   // 步预算用满（可 continue 追加预算续跑；与 run 面同名同义）
  "off_task_page",     // 当前 URL 不含发起方声明的 --expect-url（页面漂移的确定性停因）
  "host_not_allowed",  // 当前 URL 越出 hosts 信封（与 run 面 hostGate / session 同一判定）
  "unreachable",       // 落在 Chrome 错误页且原文是连接/DNS/超时类（站点此刻不可达，不是越界）
  "config_error",      // 导航失败的其余归因（端口被拒/畸形 URL/原文不可得）——改声明，不重试
  "low_confidence",    // 模型 pick 低于闸门且 reobserve 更宽后仍低（run 同序）
  "target_ambiguous",  // 解析命中多个不同候选（run 命令步同一歧义谓词）
  "needs_value",       // fill/select 决策步缺值（绝不猜；Agent 兜底给值）
  "stuck_inert",       // 连续动作无变化（anti-repeat 同参数口径）
  "no_model_runtime",  // rules-only 环境需要模型选点（如实停，不装会抛的 runtime）
  "browser_dead",      // 页面/浏览器已死（isDeadPageError 同判据）
  "page_builtins_clobbered", // 页面内建被换且无法恢复：传输层抽池 0 行，引擎零动作
] as const;
export type PilotStopCode = (typeof PILOT_STOP_CODES)[number];

/**
 * **派生停因**（`PilotHandoff.stop_reason`）：不新增顶层码，只把 `off_task_page` 拆成
 * 「动作前否决」与「已落地在墙/已漂移」两处截然不同的处境——两者的解锁动作相反
 * （一个要说"给授权/换目标"，另一个才说"回任务页"）。
 *
 * - `account_wall_before`：候选是账号墙入口，未授权，**动作没发出**（页面还在任务域）；
 * - `account_wall_after`：已经站在登录/SSO 页（同 host 也算），未授权。
 *
 * 本版**不产**非登录型跨站漂移（那个方向由已声明 hosts 的信封负责，停因 `host_not_allowed`），
 * 所以闭集里没有 `url_drift`——宁缺一个值，不留一条永不发生的契约。
 *
 * 与 13 码的关系：两条都落 `stop_code:"off_task_page"`，本字段是它的细分。
 */
export const PILOT_STOP_REASONS = ["account_wall_before", "account_wall_after"] as const;
export type PilotStopReason = (typeof PILOT_STOP_REASONS)[number];

/**
 * Agent 兜底指令闭集（stdin JSONL；观察类指令复用 session 请求面）。形状：
 *   resume { hint?, value?, target?, skip? }（value 对象 = 多槽 k:v；字符串 = 单值，键序
 *     target → needs_value 记录的目标键 → "resumed"；带 hint 时值跟着 hint 目标走）｜
 *   continue { extend_steps? }（预算停因专用：追加步数并接上同一驾驶段，状态全保留）｜
 *   redirect { url? | goal? }（步史/禁选清段重新累计，预算不清零）｜
 *   finish { signal }（或复用预声明的 --final-signal；checkSignal 验证成立才记 held）｜
 *   abort {}。
 */
export const PILOT_AGENT_COMMANDS = ["resume", "continue", "redirect", "finish", "abort", "answer"] as const;
export type PilotAgentCommand = (typeof PILOT_AGENT_COMMANDS)[number];

/**
 * agent 驾驶模式的步间等待标记（不是停因）：drive() 返回它 = 本步无 hint 待选，
 * 已投影 `step_request` 候选、在等 Agent 的 `resume{hint}` 点名（零模型票）。
 */
export const PILOT_AWAIT_PICK = "await_pick";
/** 完成信号已成立、等待 Agent 终点见证（consult）的哨兵；不是停因。 */
export const PILOT_AWAIT_ATTEST = "await_attest";
/** 动作前登录墙等待 Agent 批准（consult）的哨兵；不是停因。 */
export const PILOT_AWAIT_CONSULT = "await_consult";

/** 终点见证（attest）的一次性期限；动作前 consult 的 TTL 由各自 kind spec 声明。 */
export const PILOT_ATTEST_TTL_MS = 30_000;

/**
 * consult 的 kind 闭集：`attest` 终点见证 / `login_wall` 动作前登录墙批准。
 * `human_verification` 为将来预留（需新的停因码与人工验证语义，v1 不注册）。
 */
export const PILOT_CONSULT_KINDS = ["attest", "login_wall"] as const;
export type PilotConsultKind = (typeof PILOT_CONSULT_KINDS)[number];

/** 一次咨询（`attest` 终点见证 / `login_wall` 动作前登录墙批准；形状沿用方向文档 `consult`）。 */
export interface PilotConsult {
  id: string;
  kind: PilotConsultKind;
  question_digest: string;
  answer_set: readonly string[];
  deadline_ms: number;
  evidence: string;
}
/** 完成信号已成立、等待 Agent 终点见证（consult）的哨兵；不是停因。 */


/**
 * `low_confidence` 停因背后的三种处境（闭集，单源 = `pilot-evidence` 的 `lowConfidenceKindOf`）。
 *
 * 同一个码的处置方向相反：池里没有候选要查抽取/等渲染，全被排除要查为什么都被排除，
 * 只有「有可用候选、模型没把握」才该调题面。
 */
export const LOW_CONFIDENCE_KINDS = ["observation-empty", "observation-all-forbidden", "model-unsure"] as const;
export type LowConfidenceKind = (typeof LOW_CONFIDENCE_KINDS)[number];

/**
 * 被 hosts 信封排除出解析面的子 frame（**显式现场事实**，不是推断）：`index` 是池内真实
 * frame 下标（排除只影响解析面，不重编号），`origin` 是它的 origin。
 */
export interface FrameExclusion {
  origin: string;
  index: number;
}

/**
 * 观测体检事实（`low_confidence` 三义分类的取数口，全部取自当场读数而非推断）：
 * `pool_size = 0` 与 `forbidden >= pool_size` 是两种"根本没什么可问"，与"模型看过可用候选
 * 仍不确定"处置方向相反。
 */
export interface ObservationFacts {
  pool_size: number;
  /** 被禁选/已证明无效的候选数（含本轮与账本累积）。 */
  forbidden: number;
  /** 池内空标签候选数（渲染兜底前的读数；有身份字段的行仍可能可读）。 */
  empty_labels: number;
}

/**
 * 模型**显式弃权**的事实（看过多少候选之后说都不行）：唯一能把
 * 「模型看着 N 个候选说不行」与「引擎根本没拿到选择」分开的取数口——两者同落
 * `low_confidence`，没有它摘要可能对第二种说"该调题面"，方向是错的。
 */
export interface ModelAbstainFacts {
  /** 本轮驾驶池的候选数（与 `ObservationFacts.pool_size` 同一份读数）。 */
  pool_size: number;
  /** 本轮决策询问次数（含低置信宽扫重问）。 */
  asks: number;
}

/** 低置信时模型实际给了分的候选（有界：最多前 5 个；只带 ref/label/score，不带正文）。 */
export interface PilotHandoffTopPick {
  ref: string;
  label: string;
  score: number;
}

/**
 * 停因专属的现场事实（**只在对应停因出现**）：同一个对象既进 `why_stuck.evidence`，
 * 也展开进交接块顶层。桥面整体丢弃 evidence（只投影交接块白名单字段），只放 evidence
 * 等于 Agent 永远读不到——而这几项恰是分辨同码不同处境的判据。
 */
export interface PilotHandoffStopFacts {
  /** 观测体检计数（仅 `low_confidence`）：档位在 `low_confidence_kind`，计数在这里才能核对。 */
  observation?: ObservationFacts;
  /** 模型显式弃权（仅 `low_confidence` 且真弃权）。 */
  model_abstain?: ModelAbstainFacts;
  /** 低置信时模型给出的前若干候选（有界；交接面据此判断“差在哪、该补什么题面”）。 */
  top_k?: PilotHandoffTopPick[];
  /** 导航失败原文（仅 `unreachable`/`config_error`）：错误页事后读不到，这是唯一原文来源。 */
  nav_error?: string;
  /** 走出 hosts 信封的落地 URL（仅 `host_not_allowed`）：「该加 host 还是换入口」的唯一判据。 */
  off_envelope?: string;
  /** 策略拒绝（顶层；与 drive 行 `code:"risk_declined"` 可 join）。 */
  policy_refused?: PilotPolicyRefused;
  /** 引擎可命名的前置条件（顶层；`modal-blocking`/`all-forbidden`）。 */
  precondition_named?: PilotPreconditionNamed;
  /** 弃权原因（顶层；仅对应现场出现，与 `precondition_named` 互斥）。 */
  abstain_reason?: PilotAbstainReason;
  /** 结构化解锁动作（additive；`what_would_unblock` 字符串保留兼容）。 */
  unblock_actions?: PilotUnblockAction[];
}

/** 归因：危险动作被策略拒绝（顶层键；停因仍 `stuck_inert`，不新增码）。 */
export interface PilotPolicyRefused {
  /** 命中的 `DESTRUCTIVE_PATTERNS` 词面（闭集来源 = 引擎规则）。 */
  key: string;
  /** 请求原文（`op target`，≤200）。 */
  requested: string;
  /** 实际处置（当前只有 `denied`）。 */
  effective: "denied";
}

/**
 * 弃权原因闭集（引擎侧按现场事实归类；不是模型自由文本）。
 * `blocking-precondition` 在 v1 没有生产者：弹层/全排除由 `precondition_named` 命名，
 * 两者互斥；保留该值给 P1 未命名阻塞前置条件。
 */
export const PILOT_ABSTAIN_REASONS = ["no-valid-target", "blocking-precondition", "needs-human-value", "arrival-suspected"] as const;
export type PilotAbstainReason = (typeof PILOT_ABSTAIN_REASONS)[number];

/** 结构化解锁动作：`what_would_unblock` 的字符串兼容面之外的 additive 面。 */
export interface PilotUnblockAction {
  cmd: PilotAgentCommand;
  args: Record<string, string>;
}

/**
 * **可直接执行**的停驶恢复动作（与 `unblock_actions` 的"人填占位"通道分开：那一路故意
 * fail-closed，hint 则是照抄即执行）。只对 `low_confidence(model-unsure)` 生成，≤3 条；
 * hint 由 `suggestHints` 按当时池快照自证唯一，池过期时按既有 `missedHint` 路径落空停机。
 */
export interface PilotResumeAction {
  cmd: "resume";
  args: { hint?: string; skip?: true };
}

/** 归因：引擎可命名的前置条件（从 `low_confidence` 分出；一次命名即停因之外的独立事实）。 */
export interface PilotPreconditionNamed {
  name: "all-forbidden" | "modal-blocking";
  /** 有界现场证据（计数或遮挡命中原文）。 */
  evidence: string;
}

/**
 * 未决值需求的交接投影（`PilotHandoff.needs_value`）：仅 `needs_value` 停因出现。
 * 只带目标/键/ref，**不带值**——值是 Agent 显式给定的，引擎不猜也不回显。
 */
export interface HandoffValueNeed {
  /** 目标描述（可读提示；与驾驶步 `target` 同口径）。 */
  target: string;
  /** 值袋键（`resume.value` 字符串形式的确定性绑定键）。 */
  key: string;
  /** 池内 ref（证据定位，不是动作地址）。 */
  ref: string;
}

/**
 * 落空的 resume 点名（`PilotHandoff.resume_hint`）：仅 `missed` 为真时出现。
 * `missed` 是字面量类型：出现即落空，读方不必再判第二种取值。
 */
export interface HandoffMissedHint {
  /** 落空时 Agent 给的点名原文（不含值）。 */
  hint: string;
  /** 恒 `true`（本键的存在本身就是"上次点名落空了"的证据）。 */
  missed: true;
}

/**
 * 停因交接块（PW1 冻结面）：pilot 停止时向 Agent 投影的结构化现场。
 * 借 intervention 合同的证据形状（why_stuck / what_would_unblock），不接 rescue 通道。
 * 可选事实继承自 {@link PilotHandoffStopFacts}（停因专属、只在对应停因出现）；现场定位键
 * （{@link HandoffValueNeed} / {@link HandoffMissedHint} / `expect_url`）同样只在对应情形出现。
 */
export interface PilotHandoff extends PilotHandoffStopFacts {
  /** 停因闭集（`PilotStopCode`）。 */
  stop_code: PilotStopCode;
  /** 停在第几驾驶步（0-based；budget_exceeded 时 = max_steps）。 */
  step_id: number;
  /** 总目标摘要（发起方给的 goal 的有界投影，≤200 字符）。 */
  goal_digest: string;
  /** 卡住原因的一句话摘要（≤400 字符）。 */
  why_stuck: { summary: string; evidence: Record<string, unknown> };
  /** 「怎样解锁」的建议闭集（≤3 条，按停因确定性生成，不是模型建议）。 */
  what_would_unblock: string[];
  /** 现场证据引用（四件套落盘路径：截图 / DOM / 池快照 / observe 明细；各自独立失败独立缺字段）。 */
  evidence_refs: {
    screenshot?: string;
    dom?: string;
    pool_snapshot?: string;
    observe?: string;
  };
  /** 停驶页 URL（Agent resume/redirect 的现场锚点）。 */
  url: string;
  /**
   * 任务页期望 URL 子串（可选；**已声明时出现，任何停因**）：Agent 拿它核对「偏到哪去了」。
   * 顶层字段——`why_stuck.evidence` 有同一份原始值，但桥面整体丢弃 evidence；而
   * `off_task_page` 的解锁建议正说「偏离 --expect-url」，不给值就无法判断偏离了多少。
   */
  expect_url?: string;
  /**
   * 未决值需求（可选；**仅 `needs_value` 停因出现**）：`{target,key,ref}`。
   * 顶层字段——桥面丢弃 evidence，只读 `what_would_unblock` 的建议文本就只剩键名可猜，
   * `target`/`ref` 全丢（Agent 无从核对停驶现场是哪个控件要值）。
   */
  needs_value?: HandoffValueNeed;
  /**
   * 落空的 resume 点名（可选；**仅落空后第一次交接出现**）：`{hint,missed:true}`。
   * 顶层字段——"你上次的点名落空了"正是 Agent 被再问的原因，只在 evidence 里等于不可见。
   */
  resume_hint?: HandoffMissedHint;
  /**
   * 被 hosts 信封排除的子 frame（可选，无排除则键不出现）：`[{origin,index}]`。
   * 顶层字段——`why_stuck.evidence` 有同一份原始值，但桥面整体丢弃 evidence；
   * `what_would_unblock` 已按它给出「把 origin 加进 hosts」的建议，Agent 需要同一份结构化事实。
   */
  frames_excluded?: FrameExclusion[];
  /**
   * 低置信模型票（可选，≤6；**无则键不出现**）。纯 evidence-only：只报票面事实，
   * 不判错、不阻断、不新增停因。必须放顶层而不是 `why_stuck.evidence`——桥面整体丢弃
   * evidence（只投影交接块白名单字段），只有顶层才到得了 Agent 面前。
   */
  weak_picks?: WeakPick[];
  /**
   * 低置信三义分类（`LOW_CONFIDENCE_KINDS`）：**仅 `low_confidence` 停因时出现**，
   * 其它停因缺键（旧形状逐字节不变）。必须放顶层而不是 `why_stuck.evidence`——桥面整体
   * 丢弃 evidence（只投影交接块白名单字段），只有顶层才到得了 Agent 面前。
   * 同一档位的人话处置方向写在 `why_stuck.summary`（`low_confidence` 前缀之后）。
   */
  low_confidence_kind?: LowConfidenceKind;
  /**
   * 结束态校验声明（显式 fact）：`null` = 本 run **没有声明完成信号**，结束态**未被验证**
   * （`budget_exceeded`/`needs_value` 不是"做完了"）；有声明时是有界摘要。与 `stop_code`
   * 分工：`stop_code` 说停在哪，本字段说"有没有可校验的完成真值"。
   */
  final_signal?: null | string;
  /**
   * 完成信号来源（仅交接时**已预声明** final_signal 才出现）：`predeclared`。
   * Agent 现场 `finish{signal}` 的来源只进 `pilot_end.proof`（交接块不透传未验证的声明）。
   */
  signal_source?: "predeclared";
  /**
   * 派生停因（见 `PILOT_STOP_REASONS`）：`stop_code` 仍是闭集 13 码，这一层回答"为什么停在这"。
   * 顶层字段——桥面丢弃 `why_stuck.evidence`，只有顶层到得了 Agent。
   */
  stop_reason?: PilotStopReason;
  /**
   * 页面级路线类（本版只有两值）：跨站（非登录）不在这里产出——启用 hosts 信封时由
   * `host_not_allowed` 负责；未声明信封时本版不停跨站。步骤级 `route_kind` 仍可含
   * `off-site`（模型票可以选到跨站候选），两者口径不同，别混用。
   */
  route_kind?: "account-wall" | "on-route";
  /** 动作前否决时为 true（页面没离开任务域）；`stop_reason` 的解锁分支据此走。 */
  blocked_before_action?: boolean;
  /** 违规元素的落下地址（host+path，剥 query）：`from_url` 是"从哪一步走出去的"现场。 */
  wall?: { host: string; path: string };
  /** 停下前一刻的任务页 URL：动作前否决时就是可 `redirect` 回到的现场（一键回）。 */
  from_url?: string;
  /** 照抄即可执行的恢复动作（≤3；`args.hint` 自证唯一；`args.skip` 跳过上次目标）。 */
  resume_actions?: PilotResumeAction[];
}

/**
 * 低置信模型票的票面事实（`PilotHandoff.weak_picks`）。
 * 只收 **model** 票且 `conf < DEFAULT_CONF_FLOOR`（全局缺省，单源）：这是"这一票低于文档
 * 默认刻度却过了闸"的可复现解释——闸门刻度可被 provider 自报/CLI 下调，票面本身不撒谎。
 */
export interface WeakPick {
  /** 1-based 驾驶步号（与 `PilotHandoff.step_id`/轨迹 `i+1` 对齐）。 */
  step: number;
  /** 选中的目标（≤40 字，与驾驶轨迹同口径）。 */
  target: string;
  /** 模型票置信度原值（0–1）。 */
  conf: number;
  /** 票来源；闭集为未来规则票对照保留，当前 weak_picks 只会有 "model"。 */
  picked_by: "rule" | "model";
}

/** 驾驶步的轨迹行（`--record` JSONL；export 的输入）。 */
export interface PilotStepRecord {
  i: number;
  ts: string;
  type: "drive";
  /** 驾驶问句的目标（总目标 + 有界步史摘要）。 */
  goal: string;
  /** 本步选择来源：rule = 规则档命中（零模型）；model = 决策 pick。 */
  picked_by: "rule" | "model";
  /**
   * 选点权威（additive）：hint = Agent 点名｜retry = 验证回环的替代｜rule = 确定性规则｜model = 模型票。
   * `picked_by` 把前三档合并成 `rule`，停因复盘需要这一档才说得清"是规则误点还是点名"。
   */
  pick_authority?: "hint" | "retry" | "rule" | "model";
  /** 本步选中候选的路线类（账号墙/跨站/同站）：与交接的 `route_kind` 同源。 */
  route_kind?: "account-wall" | "off-site" | "on-route" | "unknown";
  /** 模型票（picked_by=model 才有；闭集 ref + conf + shape + 轮次来源）。 */
  pick?: {
    ref: string;
    conf: number;
    shape: string;
    pool_size: number;
    /** 票来自首轮问句还是低置信后的宽扫重问（run 4d 的 reobserve 同款）。 */
    via?: "ask" | "discriminate" | "reobserve";
  };
  /** 本步是 retry 的替代执行（additive；普通步不出现）。 */
  retried?: true;
  /** 本次动作用了哪条 waiver（additive；普通步不出现）。 */
  waiver_used?: { pattern: string; scope: string; expires: string; destructive_key: string };
  /** 执行事实（actOnce 同口径）。 */
  action: {
    op: "click" | "check" | "fill" | "select";
    target: string;
    ref: string | null;
    how: string | null;
    ok: boolean;
    changed: boolean;
    /**
     * 观察侧的**可照抄**候选（`suggestHints` 生成、同一 `hintMatch` 自证；≤4）。
     * 仅作导出/证据用，不参与驾驶问句，也不改变动作语义——导出器把它写进骨架**注释**，
     * 供作者照抄进 `ctx.hint`/`ctx.command`；动作目标仍由 `target` 决定。
     */
    observe_hints?: string[];
    elapsed_ms: number;
    [k: string]: unknown;
  };
  /** 动作前 URL（before/after 供信号归纳）。 */
  url_before: string;
  /** 动作后 URL（含导航）。 */
  url_after: string;
}

/** 一次交接的轨迹行（PilotHandoff 的落盘形态 + 兜底指令回执）。 */
export interface PilotHandoffRecord {
  i: number;
  ts: string;
  type: "handoff";
  handoff: PilotHandoff;
  /** Agent 用哪条指令应答（null = 尚未应答，进程收尾时遗留）。 */
  resolved_by: PilotAgentCommand | null;
}

/** 一条兜底指令的轨迹行。 */
export interface PilotCommandRecord {
  i: number;
  ts: string;
  type: "command";
  command: PilotAgentCommand;
  args: Record<string, unknown>;
  /** 被 consult 闸门拒绝时的事实；正常执行不出现。 */
  rejected?: "consult_open";
}

/** 一次 consult 的 rescue Outcome 事实（与 rescue 请求同 id；进 trace）。 */
export interface PilotRescueOutcomeRecord {
  i: number;
  ts: string;
  type: "rescue_outcome";
  request_id: string;
  status: string;
  reason?: string;
}

export type PilotRecordLine = PilotStepRecord | PilotHandoffRecord | PilotCommandRecord | PilotRescueOutcomeRecord;

/** 风险豁免条目（P3-2 消费；声明期授权，不挂起）。 */
export interface PilotRiskWaiver {
  /** 命中的 `DESTRUCTIVE_PATTERNS` 词面或 `op target` 片段。 */
  pattern: string;
  /** 作用域（host/leg；空/缺省一律无效）。 */
  scope: string;
  /** ISO 到期时间；过期不放行。 */
  expires: string;
  /** 最多使用次数（缺省 1；P3-2 的“计数”约束）。 */
  max_uses?: number;
}

/** 三层策略声明（engine/app/caller 任一可缺省；每键只能收紧）。 */
export interface PilotPolicy {
  /**
   * 账号墙授权（唯一来源 = 声明，**不由 hosts 推断**）：`allow_login_wall=true` 才允许规则档/
   * 模型票把驾驶带进登录/SSO 页。缺省 false = 默认不把用户送进登录页。
   * hosts 只回答"可达范围"，回答不了"意图"——同 host 的 `/login` 也必须在 hosts 里，
   * 拿 hosts 当授权等于永久放行最常见的一类登录墙。
   */
  account?: { allow_login_wall?: boolean };
  risk?: { destructive?: "deny" | "waiver"; waivers?: PilotRiskWaiver[] };
  completion?: { attest?: boolean };
  /**
   * 登录墙咨询：`ask` = 动作前撞到账号墙候选时先问 Agent（approve/reject），缺省 `off`。
   * 只允许 app/engine 层声明；`account.allow_login_wall=true` 时永不问（allow 优先）。
   */
  consult?: { login_wall?: "off" | "ask" | "shadow" };
  drift?: { audit_every_n?: number };
  budget?: { max_steps?: number };
  escalation?: { on_provider_down?: "stop" | "handoff" };
}

/** merge 后的有效策略（每键都有确定值；`null` = 该层不额外设界）。 */
export interface PilotEffectivePolicy {
  account: { allow_login_wall: boolean };
  risk: { destructive: "deny" | "waiver"; waivers: PilotRiskWaiver[] };
  completion: { attest: boolean };
  consult: { login_wall: "off" | "ask" | "shadow" };
  drift: { audit_every_n: number | null };
  budget: { max_steps: number | null };
  escalation: { on_provider_down: "stop" | "handoff" };
}

/** `amber pilot` 的选项面（CLI 解析后传入；缺省值见 `PILOT_DEFAULTS`）。 */
export interface PilotOptions {
  /** 入口页（必填；与 session --url 同语义，自动 open）。 */
  url: string;
  /** 总目标（发起方给的一句话；驾驶问句的 goal 底座）。 */
  goal: string;
  /**
   * 导航信封（单一来源 = 声明本身；未声明/`null`/`[]`/全空串 = 不设防，**不**按 `url` 推断）。
   * 空串条目在此归一并剔除。CLI `amber session --url` 的面由 CLI 的 `inferHosts` 显式声明
   * 后传入，所以那条默认路径的信封不受这里的「未声明」语义影响。
   */
  hosts?: string[] | null;
  /** 最终信号声明（缺省 = 无信号收尾：预算内推进、连续 inert 即停）。 */
  finalSignal?: Record<string, unknown> | null;
  /**
   * 任务页**期望 URL 子串**（可选，缺省 null = 不判）。
   * 每轮驾驶前检查当前 URL 是否包含它；不包含即确定性停 `off_task_page` 并交接。
   * 它是发起方的任务约束（不是模型裁量）：导航漂移（如从 /maps 漂到 /preferences）不得
   * 默默继续烧预算。裁剪在归因面：只用于守卫与题面提示，不参与 hint/候选解析。
   */
  expectUrl?: string | null;
  /**
   * 到站锚点（声明式；缺省 null = 不判）：URL 的 **host+path** 命中它即视为已到达，
   * 停在 `low_confidence` + `arrival_suspected`（**不判完成**，完成仍只认信号）。
   *
   * 为什么必须是声明：rich 页面（如 /maps）的自身 chrome 永远含目标词，
   * "无可行动相关行"这类推断判据永不成立；而只按 URL 推断会把"任务已完成却继续走"
   * 从可观测问题变成不可见问题。非空值必须带 `/`、不得带 query/fragment（加载期校验）。
   */
  expectArrival?: string | null;
  /** 驾驶步预算（缺省 12；与 run --max-steps 同名同义）。 */
  maxSteps?: number;
  /** 置信闸门覆盖（CLI --conf-floor > provider 自报 floor > 全局缺省 `DEFAULT_CONF_FLOOR`）。 */
  confFloor?: number;
  /** 预声明槽位值（决策 fill/select 的值袋；缺省空）。 */
  slots?: Record<string, string>;
  /** 声明式意图约束（W-INTENT-1a；缺省 = 不判、不出现 `intent`）。 */
  intent?: PilotIntentSpec | null;
  /**
   * L1 候选事实的**声明**（缺省 null = 不注册端口 = 今天没有 facts 的行为）。
   * 字段名与抽取词汇全在声明里（`row-facts-spec.ts`），共享适配器不认识任何业务字段；
   * 声明了也只在「同质候选」或「闸门低置信」时由引擎取一次。
   */
  rowFacts?: RowFactsSpec | null;
  /** 调用方声明的策略（与 engine/app 单调 merge；缺省 = 不出现 effective_policy）。 */
  policy?: PilotPolicy | null;
  /** app/engine 授权层（内部 seam；只有这一层能授予 waiver/handoff）。 */
  appPolicy?: PilotPolicy | null;
  /** Agent 兜底指令文件（非 TTY 剧本；对齐 session --input 先例）。 */
  inputFile?: string | null;
  /** 证据/轨迹落点（缺省 $AMBERFLOW_HOME/pilot/<runId>）。 */
  outDir?: string | null;
  /** 驾驶轨迹 JSONL 落点（给了才写；缺省 = outDir/pilot-trace.jsonl）。 */
  record?: string | null;
  /**
   * 内部缝：捕获每步 before/after 状态快照（`states/<step>-{before,after}.json`），
   * 供 `session export --induce` 归纳 `done`。会话 `--record` 开时由 driver 注入；
   * 不声明 = 不捕获（默认行为与今天一致）。
   */
  captureStates?: boolean;
  /**
   * 证据文件名标签（attach 会话的内部 seam；CLI 无对应 flag）：多段驾驶在同一 `outDir`
   * 下按段隔离 `handoff-<tag>-*` / `pilot-end-<tag>.json` / `states/<tag>-*` 文件名。
   * 缺省 = 旧文件名逐字节不变；只改落盘名，不改任何驾驶语义。
   */
  artifactTag?: string;
  /** 驾驶者（缺省 model = 决策模型投票；agent = 每步等 Agent `resume{hint}` 点名，零模型票——消融对照臂）。 */
  driver?: "model" | "agent";
  /** 无人兜底时的静默上限（缺省 SESSION_IDLE_TIMEOUT_MS；0 = 不限）。 */
  idleTimeoutMs?: number;
  headful?: boolean;
  verbose?: boolean;
  quiet?: boolean;
  /**
   * **attach 会话注入 seam（内部；CLI 无对应 flag）**：由宿主提供已存在的浏览器会话，
   * pilot 在宿主页面上驾驶而不是自建浏览器。三字段共同表达 attach 模式；全缺省 = 既有
   * 一次性 pilot（自建会话 → 导航入口页 → 自己关浏览器）行为逐字节不变。
   */
  /** 注入会话工厂：给了就直接用（不打印 starting browser、不承担启动失败语义）。 */
  sessionFactory?: () => Promise<BrowserSession>;
  /** 浏览器所有权：false = 宿主拥有（`closeBrowser()` no-op）；缺省 true。 */
  ownsSession?: boolean;
  /** 起步导航：true = 不 goto / 不 settle，直接驾驶当前页；缺省 false。 */
  skipStartNavigation?: boolean;
  env?: NodeJS.ProcessEnv;
}

export const PILOT_DEFAULT_MAX_STEPS = 32;
/** `continue` 的缺省追加步数（与默认预算同值：一次续跑 = 一个完整预算段）。 */
export const PILOT_BUDGET_EXTEND_STEPS = 32;
/** `continue` 的累计上限：预算是成本护栏，不是难度计分——超过它基本该拆任务而不是加预算。 */
export const PILOT_BUDGET_TOTAL_CEILING = 400;
/** 连续 inert 判定阈值（与执行器 maxEffectiveRepeats 缺省同源的驾驶面口径）。 */
export const PILOT_INERT_LIMIT = 3;
/** 同一元素（按 esig）被驱动达上限而最终信号仍未成立 = 死目标（run 面 `maxEffectiveRepeats`
 *  缺省同口径的驾驶面版）：到达上限即守停，不再执行——防 toggle/复读形态无声烧预算。 */
export const PILOT_REPEAT_LIMIT = 3;
/** 驾驶问句的 goal 底座（总目标 + 当前页/期望页 + 有界步史；实现单源在引擎 `decision-goal-text`）。 */
export { drivingGoalText };

/** 解锁建议的可选现场事实（确定性生成用；不是模型建议，也不进 hint 解析面）。 */
export interface PilotUnblockContext {
  /** 被 hosts 信封排除的子 frame origins（handoff 证据同源）。 */
  framesExcluded?: readonly string[];
  /** 派生停因（决定 `off_task_page` 的解锁方向：给授权 vs 回任务页）。 */
  stopReason?: PilotStopReason;
  /** 动作前否决（页面没离开）：此时**不能**说"回任务页/核对 --expect-url"。 */
  blockedBeforeAction?: boolean;
  /** 到站停（`low_confidence` + arrival-suspected）：解锁要给可照抄的完成信号形状。 */
  arrivalSuspected?: boolean;
  /** 本次 run 已预声明完成信号（到站停的方向变成"核对信号"，不是"去声明一个"）。 */
  finalSignalDeclared?: boolean;
  /** 未决值需求的值袋键（needs_value 停时由驾驶面记录；用于生成可照抄的 resume 形状）。 */
  needsValueKey?: string;
  /** 未决值需求的目标描述（可读提示用；不参与解析）。 */
  needsValueTarget?: string;
}

/** 停因 → 基础解锁建议闭集（确定性生成；按停因查表，不是模型建议）。 */
function baseUnblockHints(stop: PilotStopCode, ctx?: PilotUnblockContext): string[] {
  switch (stop) {
    case "low_confidence":
      // 到站停是"已到达"，不是"模型选不准"：方向必须指向完成信号，否则声明了到达也永远 exit 3。
      if (ctx?.arrivalSuspected === true) {
        if (ctx.finalSignalDeclared === true) {
          return [
            "已到站但 final_signal 未成立：核对信号的选择器/URL（expect_arrival 只决定何时停，不判完成）",
            "finish 现场给信号形状同样只认 checkSignal 的裁决结果",
          ];
        }
        return [
          "已到站但未声明完成信号：声明 --final-signal（如 {\"url_contains\":\"/maps\"}）后 finish 验信号才会 pass；"
            + "否则 exit 3（停因=已到站，不是失败）",
          "起会话时预声明 final_signal（expect_arrival 只决定何时停，不判完成）",
        ];
      }
      return [
        "resume 带 hint 点名更精确的目标（hint 唯一命中即确定性执行，不花模型）",
        "redirect 换更具体的总目标后重驾驶",
      ];
    case "target_ambiguous":
      return [
        "resume 带 hint 收窄（闭集：#id | tag[attr=value] | bare-token 等既有 hint 语法）",
        "重新 observe 看候选证据后点名",
      ];
    case "needs_value": {
      // 已知目标键时给可照抄的形状：Agent 照抄即确定性绑定到产生 needs_value 的目标；
      // 键未知（无记录/异常路径）退回无键建议，绝不发明键。
      const key = ctx?.needsValueKey ?? "";
      const target = ctx?.needsValueTarget ?? "";
      const named = key === ""
        ? "resume 带 value 显式给值（值来自 Agent = 显式给定，引擎绝不猜）"
        : `resume 带 value：{"${key}":"<值>"}${target === "" ? "" : `（目标：${target}）`}（值来自 Agent，引擎绝不猜）`;
      return [named, "起会话时预声明 --slots k=v"];
    }
    case "stuck_inert":
      return [
        "resume 带 hint 换目标（连续无变化的元素已被禁）",
        "redirect 换入口或目标",
      ];
    case "no_model_runtime":
      return [
        "amber doctor 体检决策源；模型产物不齐时 npm run model:fetch",
        "resume 带 hint 走确定性解析（规则档不花模型）",
      ];
    case "budget_exceeded":
      return [
        `continue 追加 ${PILOT_BUDGET_EXTEND_STEPS} 步并接上同一驾驶段（步史/禁选/账本/证据都不丢）`,
        `要加多少步显式给 continue{extend_steps:N}（1..200，累计上限 ${PILOT_BUDGET_TOTAL_CEILING}）`,
        "不值得继续就 abort 停在已走轨迹：起新 session 会断开证据链，别默认这么做",
      ];
    case "off_task_page":
      // 动作前否决 = 页面**没**离开：说"回任务页/核对 --expect-url"是错误建议（无路可回）。
      if (ctx?.stopReason === "account_wall_before") {
        return [
          "这一步会被带进登录/SSO 页且未授权：需要登录就在 CLI 声明 --allow-login-wall"
            + "（桥面 drive.policy 不可自授），或 resume 点名该入口（只授权这一步）",
          "不需要登录就换一个任务域内的推进目标（redirect 改目标，别走登录入口）",
        ];
      }
      if (ctx?.stopReason === "account_wall_after") {
        return [
          "redirect 回任务页（上一步把驾驶带进了账号域；登录/SSO 不作为驾驶面）",
          "确认这一跳是任务需要的：需要就在 CLI 声明 --allow-login-wall（应用层可写同一键），或 resume 点名该入口",
        ];
      }
      return [
        "redirect 回任务页（当前 URL 已偏离发起方声明的 --expect-url）",
        "核对 --expect-url 与入口 URL：只写稳定的路径片段（如 /maps），不要写 query",
      ];
    case "host_not_allowed":
      return [
        "redirect 回信封内的页面（驾驶已走出 hosts：登录/第三方跳转不作为驾驶面）",
        "确认这一步导航是任务需要的：需要就把它加进 hosts，不需要就别点那个入口",
      ];
    case "unreachable":
      return [
        "先验证站点可达（curl/fetch）：不可达就等站点恢复或换入口，不是改 hosts/声明",
        "可达则放宽 --timeout 或稍后重试（交接块顶层的 nav_error 带浏览器原文 net::ERR_*）",
      ];
    case "config_error":
      return [
        "核对交接块顶层的 nav_error：端口被拒（ERR_UNSAFE_PORT）/URL 畸形 = 改入口 URL，不要重试",
        "确认声明的 hosts 与实际入口一致后 redirect 回可用页面",
      ];
    case "browser_dead":
      return ["redirect 重开入口页（浏览器已死，现场不可恢复）"];
    case "page_builtins_clobbered":
      // 零动作的页面故障：不走 hint/hosts（那两步不会让页面恢复内建），现场只有两条真解。
      return [
        "改 --cdp attach 直连（或让页面在引导后恢复原生 JS 内建）后重试；不要改 hint/hosts 声明",
        "先只读核对被换的内建（probeBuiltins），确认恢复不了再换入口或放弃该页",
      ];
    case "final_signal_held":
      return []; // 正因收尾，无需解锁
  }
}

/**
 * 停因 → 解锁建议闭集（确定性生成；≤3 条）。
 *
 * frame 排除只在「候选面可能因此残缺」的停因上当根因级解锁项（low_confidence /
 * target_ambiguous / needs_value / stuck_inert）——budget_exceeded 是"这一预算段走满"，
 * 把 frame 建议放它前面会误导（实测 Maps 页常驻一个与任务无关的 ogs launcher frame）。
 */
export function unblockHintsFor(stop: PilotStopCode, ctx?: PilotUnblockContext): string[] {
  // 走查实测：目标在跨源 iframe（ogs.google.com 九宫格）时，动作池里根本没有候选——
  // 只看 stop_code 会误判成"模型选不准"。把 frame 排除事实变成可执行的 envelope 建议。
  const frameStop = stop === "low_confidence" || stop === "target_ambiguous"
    || stop === "needs_value" || stop === "stuck_inert";
  const frames = frameStop
    ? [...new Set((ctx?.framesExcluded ?? []).filter((o) => o !== ""))].slice(0, 2)
    : [];
  const frameHint = frames.length === 0
    ? [] : [`目标可能在未声明的 iframe 内：把 ${frames.join(", ")} 加入 hosts（--host / hosts 参数）后重试`];
  return [...frameHint, ...baseUnblockHints(stop, ctx)].slice(0, 3);
}

/** 退出码：0 = final_signal_held 或干净收尾 / 1 = browser_dead / 3 = 被挡住（停因待兜底）。 */
export function pilotExitCode(stop: PilotStopCode): number {
  if (stop === "final_signal_held") return 0;
  if (stop === "browser_dead") return 1;
  return 3;
}

/** 形状判断（契约叶子不引入运行期 helper 模块，见文件头注释）。 */
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * `expect_arrival` 的声明形状（加载期与 `apps check` 共用；契约叶子自带，不引运行期模块）。
 *
 * 命中是在 `host+path` 上做**分段包含**，所以声明必须写到路径层：`"maps"` 会同时命中
 * `maps.example.com` 与 `/maps-help`。query/fragment 一律拒绝——`?continue=…/maps` 正是
 * 本批要剥掉的污染源，声明面不能把它装回"到达"口。
 */
export function expectArrivalProblem(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return "expect_arrival must be a string when present";
  const v = value.trim();
  if (v === "") return "expect_arrival must be a non-empty string when present";
  if (v.includes("?") || v.includes("#")) {
    return "expect_arrival must not carry query/fragment (only host+path is compared)";
  }
  if (!v.includes("/")) {
    return "expect_arrival needs a path segment (write \"/maps\" or \"host/path\")";
  }
  return null;
}

/** 一次性校验 pilot 选项面（CLI 入口先跑；非法 = 结构化错误，不猜）。 */
export function validatePilotOptions(opts: PilotOptions): string | null {
  if (typeof opts.url !== "string" || opts.url.trim() === "") return "pilot needs a non-empty --url";
  try { new URL(opts.url); } catch { return `pilot --url is not a valid URL: ${JSON.stringify(opts.url)}`; }
  if (typeof opts.goal !== "string" || opts.goal.trim() === "") return "pilot needs a non-empty --goal";
  if (opts.finalSignal != null && !isObj(opts.finalSignal)) return "pilot --final-signal must be a JSON object when present";
  if (opts.maxSteps !== undefined && (!Number.isInteger(opts.maxSteps) || opts.maxSteps! < 1 || opts.maxSteps! > 200)) {
    return "pilot --max-steps must be an integer in [1, 200]";
  }
  if (opts.confFloor !== undefined && (typeof opts.confFloor !== "number" || opts.confFloor! < 0 || opts.confFloor! > 1)) {
    return "pilot --conf-floor must be a number in [0, 1]";
  }
  if (opts.driver !== undefined && opts.driver !== "model" && opts.driver !== "agent") {
    return "pilot --driver must be model|agent";
  }
  if (opts.expectUrl !== undefined && opts.expectUrl !== null
    && (typeof opts.expectUrl !== "string" || opts.expectUrl.trim() === "")) {
    return "pilot --expect-url must be a non-empty string when present";
  }
  const arrivalProblem = expectArrivalProblem(opts.expectArrival);
  if (arrivalProblem !== null) return arrivalProblem;
  return null;
}
