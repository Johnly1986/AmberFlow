/**
 * 生成物（勿手改）：由 tools/session-contract-gen.ts 从下面的源逐字投影。
 * 重新生成：npm run session-contract:gen；校验：npm run session-contract:check。
 *
 * 源：src/support/session-projection.ts（handoff 规格 + projector，零依赖，逐字嵌入）+
 * src/support/session-projection-after.ts（after 规格 + projector，零依赖，逐字嵌入）。
 * 桥包自带 tsconfig（rootDir=src）不能 import 仓库 src，故规格/三层 cap 与 projector 投影到这里；
 * 引擎面与桥面共用同一份 projector 实现。
 */
/**
 * 会话响应的**声明式投影规格 + 共用 projector**（ADR-0001 批 2：handoff / after 两块）。
 *
 * 纪律：本文件不得 import/require、不读环境、不做 I/O——它会被逐字嵌入桥的生成物。
 * 数据与判定都从本文件的规格读取；引擎面（src/app/session-driver-projection.ts /
 * session-runtime-evidence.ts / session-act-post.ts）与桥面（integrations/dsh-bridge/src/session.ts）
 * 共用同一个 projector（解释器按 face 取规格计划），不在消费侧逐字段复制。
 *
 * 三层 cap 语义：producer（驾驶生成侧）/ engine（会话响应投影）/ bridge（桥面再投影）各自保界，
 * 后一层不因前一层已裁而省略自己的界。旧表其余 11 个证据块与 ElementView 不在这里。
 *
 * 本文件是 handoff 的 cap 单源（`SESSION_HANDOFF_CAP_TABLE` 由本模块导出；after 的 cap 在同层
 * `session-projection-after.ts`）；`session-contract.ts` 只 re-export / 挂回证据表，生成器再把两源
 * 规格与 projector 逐字投影进桥生成物并做 --check 字节比较与行为自检。
 */

/** 最长弃权原因（`blocking-precondition` = 21）；三层 cap 与闭集最长的唯一出处，session-contract re-export 为 `PILOT_ABSTAIN_REASON_MAX_CHARS`。 */
export const ABSTAIN_REASON_MAX_CHARS = 21;

/* --------------------------------------------------------------- handoff 三层 cap（迁自 session-contract） */

export const SESSION_HANDOFF_CAP_TABLE = [
  // 停因闭集字段：值域有界（`PILOT_STOP_CODES` / 步号），三层都不裁剪。
  { field: "step_id", exposed: "step_id", producer: null, engine: null, bridge: null, note: "步号（整数，值域有界）" },
  { field: "stop_code", exposed: "stop_code", producer: null, engine: null, bridge: null, note: "停因闭集（`PILOT_STOP_CODES`，不裁剪）" },
  // 路线事实（驾驶准入批次）：停因闭集之外的**派生**口径，值域都是闭集/布尔，只做有界化。
  { field: "stop_reason", exposed: "stop_reason", bridgeKey: "stopReasonMaxChars", producer: null, engine: null, bridge: 32, note: "派生停因闭集（`PILOT_STOP_REASONS`；仅 off_task_page 出现）" },
  { field: "route_kind", exposed: "route_kind", bridgeKey: "routeKindMaxChars", producer: null, engine: null, bridge: 32, note: "页面级路线类（闭集；本版只产 account-wall/on-route）" },
  { field: "blocked_before_action", exposed: "blocked_before_action", producer: null, engine: null, bridge: null, note: "动作前否决（布尔；真才出现，键缺省不补）" },
  { field: "wall", exposed: "wall", producer: 2, engine: 2, bridge: 2, note: "被否决/撞上的账号墙面键数（host/path 两键；无墙不出现）" },
  { field: "wall[].host", exposed: "wall", bridgeKey: "wallHostMaxChars", producer: 120, engine: 120, bridge: 120, note: "墙面的 host（字符；同源墙为空串）" },
  { field: "wall[].path", exposed: "wall", bridgeKey: "wallPathMaxChars", producer: 200, engine: 200, bridge: 200, note: "墙面的 path（字符；剥 query/fragment）" },
  { field: "from_url", exposed: "from_url", bridgeKey: "fromUrlMaxChars", producer: 400, engine: 400, bridge: 400, note: "停下前一刻的任务页 URL（字符；动作前否决时可 redirect 回去）" },
  // 低置信三义分类：值域是闭集（`LOW_CONFIDENCE_KINDS`），桥面只做有界化（闭集外的值原样透传）。
  { field: "low_confidence_kind", exposed: "low_confidence_kind", bridgeKey: "lowConfidenceKindMaxChars", producer: null, engine: null, bridge: 32, note: "低置信三义分类（闭集；仅 low_confidence 停因出现）" },
  // 停因专属事实：文本项 300 三层同界（producer 界 = `pilot-evidence` 的 HANDOFF_FACT_TEXT_MAX）；
  // 整数项登记**键数**界（值域天然有界，无字符界；只登记这几个键 = 桥面不补键）。
  { field: "nav_error", exposed: "nav_error", bridgeKey: "navErrorMaxChars", producer: 300, engine: 300, bridge: 300, note: "导航失败原文（字符；仅 unreachable/config_error 出现）" },
  { field: "off_envelope", exposed: "off_envelope", bridgeKey: "offEnvelopeMaxChars", producer: 300, engine: 300, bridge: 300, note: "走出信封的落地 URL（字符；仅 host_not_allowed 出现）" },
  { field: "model_abstain", exposed: "model_abstain", producer: 2, engine: 2, bridge: 2, note: "模型显式弃权的键数（pool_size/asks 两个整数；仅 low_confidence 且真弃权时出现）" },
  { field: "top_k", exposed: "top_k", producer: 5, engine: 5, bridge: 5, note: "低置信 top-k 条数（≤5；仅 low_confidence 且有模型信号时出现）" },
  { field: "top_k[].ref", exposed: "top_k", producer: 24, engine: 24, bridge: 24, note: "单条候选 ref（字符）" },
  { field: "top_k[].label", exposed: "top_k", producer: 40, engine: 40, bridge: 40, note: "单条候选 label（字符）" },
  { field: "observation", exposed: "observation", producer: 3, engine: 3, bridge: 3, note: "观测体检的键数（pool_size/forbidden/empty_labels 三个整数；仅 low_confidence 出现）" },
  // 现场定位键（期望页 / 值需求 / 落空点名）：与停因专属事实同一顶层纪律——只在对应情形出现、
  // 桥面不补键；文本项 300 三层同界（producer 界 = `topLocatorFacts`），对象登记**键数**界。
  { field: "expect_url", exposed: "expect_url", bridgeKey: "expectUrlMaxChars", producer: 300, engine: 300, bridge: 300, note: "任务页期望 URL 子串（字符；声明时出现，任何停因）" },
  { field: "needs_value", exposed: "needs_value", producer: 3, engine: 3, bridge: 3, note: "未决值需求的键数（target/key/ref 三键；仅 needs_value 停因出现）" },
  { field: "needs_value[]", exposed: "needs_value", bridgeKey: "needsValueItemMaxChars", producer: 300, engine: 300, bridge: 300, note: "单条值需求文本（target/key/ref 各自；字符）" },
  { field: "resume_hint", exposed: "resume_hint", producer: 2, engine: 2, bridge: 2, note: "落空点名事实的键数（hint/missed 两键；仅落空后第一次交接出现）" },
  { field: "resume_hint[].hint", exposed: "resume_hint", bridgeKey: "resumeHintMaxChars", producer: 300, engine: 300, bridge: 300, note: "落空的 resume 点名原文（字符）" },
  // 可直接执行的停驶恢复（只对 low_confidence(model-unsure) 给；≤3 条，hint 自证唯一）。
  { field: "resume_actions", exposed: "resume_actions", producer: 3, engine: 3, bridge: 3, note: "照抄即执行的 resume 动作条数（hint 或 skip；其它停因不出现）" },
  { field: "resume_actions[].args.hint", exposed: "resume_actions", bridgeKey: "resumeActionHintMaxChars", producer: null, engine: 300, bridge: 300, note: "单条恢复 hint（字符；自证唯一，池过期按 missedHint 落空）" },
  // 被排除 frame：`started` 事件与交接块顶层**共用**一份有界投影（引擎 `projectFrameExclusions`）。
  // 条数 producer ≤6（`frameExclusionsOf`；同一份数组也进 `why_stuck.evidence`，那处 ≤6 的旧承诺
  // 不变）→ 引擎/桥投影界 8 条；单条 origin 未设生成侧界 → 120 → 120 字符。
  { field: "frames_excluded", exposed: "frames_excluded", bridgeKey: "framesExcludedMaxItems", producer: 6, engine: 8, bridge: 8, note: "被 hosts 信封排除的子 frame 条数（`started` 事件与交接块顶层；无排除 = 键不出现）" },
  { field: "frames_excluded[].origin", exposed: "frames_excluded", bridgeKey: "frameExcludedOriginMaxChars", producer: null, engine: 120, bridge: 120, note: "单条被排除 frame 的 origin（字符；`index` 是池内真实 frame 下标，排除不重编号）" },
  // 字符界：goal_digest 200 → 200 → 300。
  { field: "goal_digest", exposed: "goal_digest", bridgeKey: "goalDigestMaxChars", producer: 200, engine: 200, bridge: 300, note: "总目标摘要（字符）" },
  { field: "why_stuck.summary", exposed: "summary", bridgeKey: "summaryMaxChars", producer: null, engine: 400, bridge: 300, note: "卡住原因摘要（字符；producer 由值域拼装）" },
  // 交接证据块：900 是**整块 JSON** 的界（超限退化为键名清单 ≤8）。
  { field: "why_stuck.evidence", exposed: null, producer: null, engine: 900, bridge: null, note: "现场证据块（整块 JSON 字符；桥面丢弃）" },
  { field: "why_stuck.evidence.keys", exposed: null, producer: null, engine: 8, bridge: null, note: "证据超限时的键名清单条数（桥面丢弃）" },
  // 现场事实三项（账本 / 禁选 / 池窗口）：与 `why_stuck.evidence` 的同名键同源——桥面丢弃证据块，
  // 只有交接块顶层到得了 Agent。登记**条数/键数**界（producer = 引擎实测）；文本项在生成侧已有界
  // （账本摘要是驾驶目标的有界投影、禁选 ref 是池键、池窗口值域有界），桥面原样透传、不裁剪。
  { field: "ledger", exposed: "ledger", producer: 8, engine: 8, bridge: null, note: "已试目标账本条数（≤8；`PilotLedger.evidence` 自身有界；无账本不出现）" },
  { field: "forbidden", exposed: "forbidden", producer: 40, engine: 40, bridge: null, note: "当轮禁选 ref 条数（≤40；空集如实给 `[]`）" },
  { field: "pool_window", exposed: "pool_window", producer: 3, engine: 3, bridge: null, note: "池窗口事实的键数（cap/pool_size/at_cap；无池不出现）" },
  // 解锁建议：条数 3（producer 闭集生成）→ 3 → 3；每条字符 null → 400 → 200。
  { field: "what_would_unblock", exposed: "what_would_unblock", bridgeKey: "unblockMaxItems", producer: 3, engine: 3, bridge: 3, note: "解锁建议条数（3 = 闭集生成上限）" },
  { field: "what_would_unblock[]", exposed: "what_would_unblock", bridgeKey: "unblockItemMaxChars", producer: null, engine: 400, bridge: 200, note: "单条解锁建议（字符）" },
  // 现场证据引用：四件套各自独立；桥面原样透传（不裁剪）。
  { field: "evidence_refs[]", exposed: "evidence_refs", producer: null, engine: 400, bridge: null, note: "单条落盘路径（字符；桥面不裁剪）" },
  { field: "url", exposed: "url", bridgeKey: "urlMaxChars", producer: null, engine: 200, bridge: 300, note: "停驶页 URL（字符）" },
  { field: "final_signal", exposed: "final_signal", bridgeKey: "finalSignalMaxChars", producer: 200, engine: 400, bridge: 200, note: "结束态声明摘要（字符；`null` 原样透传）" },
  { field: "signal_source", exposed: "signal_source", bridgeKey: "signalSourceMaxChars", producer: null, engine: 20, bridge: 20, note: "完成信号来源（当前只有 `predeclared`；仅交接时已预声明 final_signal 出现）" },
  { field: "abstain_reason", exposed: "abstain_reason", bridgeKey: "abstainReasonMaxChars", producer: ABSTAIN_REASON_MAX_CHARS, engine: ABSTAIN_REASON_MAX_CHARS, bridge: ABSTAIN_REASON_MAX_CHARS, note: "弃权原因闭集（`PILOT_ABSTAIN_REASONS`；仅对应现场出现）" },
  { field: "unblock_actions", exposed: "unblock_actions", bridgeKey: "unblockActionsMaxItems", producer: 3, engine: 3, bridge: 3, note: "结构化解锁动作条数（≤3；与 what_would_unblock 并存）" },
  { field: "unblock_actions[].cmd", exposed: "unblock_actions", bridgeKey: "unblockActionCmdMaxChars", producer: 20, engine: 20, bridge: 20, note: "指令闭集（字符）" },
  { field: "unblock_actions[].args", exposed: "unblock_actions", bridgeKey: "unblockActionArgsMaxChars", producer: 200, engine: 200, bridge: 200, note: "args 值占位（字符；不发明值）" },
  { field: "unblock_actions[].args.keys", exposed: "unblock_actions", producer: 1, engine: 1, bridge: 1, note: "args 键数上界（`value` 为 1 键；`finish` 为 0 键）" },
  { field: "policy_refused", exposed: "policy_refused", producer: 3, engine: 3, bridge: 3, note: "策略拒绝三键（key/requested/effective；仅拒绝事实出现）" },
  { field: "policy_refused.key", exposed: "policy_refused", bridgeKey: "policyRefusedKeyMaxChars", producer: 40, engine: 40, bridge: 40, note: "命中的危险模式词面（字符）" },
  { field: "policy_refused.requested", exposed: "policy_refused", bridgeKey: "policyRefusedRequestedMaxChars", producer: 200, engine: 200, bridge: 200, note: "请求原文（op target；字符）" },
  { field: "policy_refused.effective", exposed: "policy_refused", bridgeKey: "policyRefusedEffectiveMaxChars", producer: 20, engine: 20, bridge: 20, note: "实际处置（闭集 `denied`）" },
  { field: "precondition_named", exposed: "precondition_named", producer: 2, engine: 2, bridge: 2, note: "命名前置条件两键（name/evidence）" },
  { field: "precondition_named.name", exposed: "precondition_named", bridgeKey: "preconditionNameMaxChars", producer: 20, engine: 20, bridge: 20, note: "闭集 `all-forbidden|modal-blocking`" },
  { field: "precondition_named.evidence", exposed: "precondition_named", bridgeKey: "preconditionEvidenceMaxChars", producer: 200, engine: 200, bridge: 200, note: "有界现场证据（字符）" },
  { field: "weak_picks", exposed: "weak_picks", bridgeKey: "weakPicksMax", producer: 6, engine: 6, bridge: 6, note: "低置信票条数" },
  { field: "weak_picks[].target", exposed: "weak_picks", bridgeKey: "weakPickTargetMaxChars", producer: 40, engine: 120, bridge: 120, note: "票面目标文本（字符）" },
  { field: "weak_picks[].picked_by", exposed: "weak_picks", bridgeKey: "weakPickPickedByMaxChars", producer: null, engine: null, bridge: 20, note: "票来源（闭集 `rule|model`，桥面只做有界化）" },
] as const;

export type ProjectionFace = "engine" | "bridge";

/* ----------------------------------------------------------- 声明式投影规格（handoff） */

type Rule = Readonly<Record<string, unknown>> & { readonly id: string; readonly kind: string };
const OMIT: unique symbol = Symbol("omit");
type Omit = typeof OMIT;

const isObj = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const clipText = (text: string, max: number): string => {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  return `${text.slice(0, max - 1)}…`;
};
/** 引擎 `routeFactsOf` 的旧截断语义（slice(0,n)+"…"，结果长度 n+1）；为字节不变原样保留。 */
const plusEllipsis = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max)}…`;
const coerceText = (value: unknown): string =>
  typeof value === "string" ? value : String(value ?? "");
const ruleStr = (rule: Rule, key: string): string | undefined =>
  typeof rule[key] === "string" ? rule[key] as string : undefined;
const ruleBool = (rule: Rule, key: string): boolean => rule[key] === true;
const ruleStrings = (rule: Rule, key: string): readonly string[] | undefined => {
  const value = rule[key];
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? value as readonly string[] : undefined;
};
const ruleMap = (rule: Rule, key: string): Readonly<Record<string, string>> | undefined => {
  const value = rule[key];
  if (!isObj(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") return undefined;
    out[k] = v;
  }
  return out;
};

const HANDOFF_RULES: readonly Rule[] = [
  { id: "step_id", kind: "raw", source: "step_id", check: "number", engineAlways: true },
  { id: "stop_code", kind: "raw", source: "stop_code", check: "string", engineAlways: true },
  { id: "stop_reason", kind: "clip", source: "stop_reason", capRow: "stop_reason", engineRawWhenDefined: true },
  { id: "route_kind", kind: "clip", source: "route_kind", capRow: "route_kind", engineRawWhenDefined: true },
  { id: "blocked_before_action", kind: "raw", source: "blocked_before_action", check: "true" },
  { id: "wall", kind: "wall", source: "wall", capRows: { host: "wall[].host", path: "wall[].path" } },
  { id: "from_url", kind: "clip", source: "from_url", capRow: "from_url", enginePlusEllipsis: true },
  { id: "frames_excluded", kind: "frames", source: "frames_excluded", capRows: { count: "frames_excluded", origin: "frames_excluded[].origin" } },
  { id: "low_confidence_kind", kind: "clip", source: "low_confidence_kind", capRow: "low_confidence_kind", engineRawWhenDefined: true },
  { id: "nav_error", kind: "clip", source: "nav_error", capRow: "nav_error" },
  { id: "off_envelope", kind: "clip", source: "off_envelope", capRow: "off_envelope" },
  { id: "model_abstain", kind: "fixedObject", source: "model_abstain", fields: ["pool_size", "asks"], bridgeRequire: "numbers" },
  { id: "top_k", kind: "topK", source: "top_k", capRows: { count: "top_k", ref: "top_k[].ref", label: "top_k[].label" } },
  { id: "observation", kind: "fixedObject", source: "observation", fields: ["pool_size", "forbidden", "empty_labels"], bridgeRequire: "numbers" },
  { id: "expect_url", kind: "clip", source: "expect_url", capRow: "expect_url" },
  { id: "needs_value", kind: "needsValue", source: "needs_value", capRow: "needs_value[]", countRow: "needs_value" },
  { id: "resume_hint", kind: "resumeHint", source: "resume_hint", capRow: "resume_hint[].hint", countRow: "resume_hint" },
  { id: "liftedFacts", kind: "liftedFacts", source: "liftedFacts", capRows: { ledger: "ledger", forbidden: "forbidden", pool_window: "pool_window" } },
  { id: "goal_digest", kind: "clip", source: "goal_digest", capRow: "goal_digest", engineAlways: true },
  { id: "url", kind: "clip", source: "url", capRow: "url", engineAlways: true },
  { id: "final_signal", kind: "finalSignal", source: "final_signal", capRow: "final_signal" },
  { id: "signal_source", kind: "clip", source: "signal_source", capRow: "signal_source", engineCoerceDefined: true },
  { id: "policy_refused", kind: "policyRefused", source: "policy_refused", capRows: { key: "policy_refused.key", requested: "policy_refused.requested" } },
  { id: "precondition_named", kind: "preconditionNamed", source: "precondition_named", capRows: { name: "precondition_named.name", evidence: "precondition_named.evidence" } },
  { id: "abstain_reason", kind: "clip", source: "abstain_reason", capRow: "abstain_reason", engineCoerceDefined: true },
  { id: "resume_actions", kind: "resumeActions", source: "resume_actions", capRows: { count: "resume_actions", hint: "resume_actions[].args.hint" } },
  { id: "unblock_actions", kind: "unblockActions", source: "unblock_actions", capRows: { count: "unblock_actions", cmd: "unblock_actions[].cmd", arg: "unblock_actions[].args" } },
  { id: "weak_picks", kind: "weakPicks", source: "weak_picks", capRows: { count: "weak_picks", target: "weak_picks[].target", picked_by: "weak_picks[].picked_by" } },
  { id: "why_stuck", kind: "whyStuck", source: "why_stuck", targetByFace: { engine: "why_stuck", bridge: "summary" }, capRows: { summary: "why_stuck.summary", evidence: "why_stuck.evidence", keys: "why_stuck.evidence.keys" } },
  { id: "what_would_unblock", kind: "stringArray", source: "what_would_unblock", capRows: { count: "what_would_unblock", item: "what_would_unblock[]" } },
  { id: "evidence_refs", kind: "evidenceRefs", source: "evidence_refs", fields: ["screenshot", "dom", "pool_snapshot", "observe"], capRow: "evidence_refs[]" },
] as const;

const HANDOFF_ENGINE_ORDER: readonly string[] = [
  "stop_code", "low_confidence_kind", "nav_error", "off_envelope", "model_abstain", "top_k", "observation",
  "expect_url", "needs_value", "resume_hint", "frames_excluded", "step_id", "goal_digest", "why_stuck",
  "what_would_unblock", "evidence_refs", "url", "final_signal", "signal_source", "policy_refused",
  "precondition_named", "abstain_reason", "stop_reason", "route_kind", "blocked_before_action", "wall",
  "from_url", "resume_actions", "unblock_actions", "weak_picks", "liftedFacts",
];

const HANDOFF_BRIDGE_ORDER: readonly string[] = [
  "step_id", "stop_code", "resume_actions", "stop_reason", "route_kind", "blocked_before_action", "wall",
  "from_url", "frames_excluded", "low_confidence_kind", "nav_error", "off_envelope", "model_abstain", "top_k",
  "observation", "expect_url", "needs_value", "resume_hint", "liftedFacts", "goal_digest", "url", "final_signal",
  "signal_source", "policy_refused", "abstain_reason", "unblock_actions", "precondition_named", "weak_picks",
  "why_stuck", "what_would_unblock", "evidence_refs",
];


/** 现场证据超限退化的键名清单（保现场定位键；与既有实现逐字节一致）。 */
const EVIDENCE_LOCATOR_KEYS: readonly string[] = ["off_envelope", "expect_url", "needs_value", "resume_hint", "internal_error"];
function boundedEvidenceKeys(evidence: Record<string, unknown>, limit: number): string[] {
  const present = Object.keys(evidence);
  const pinned = present.filter((k) => EVIDENCE_LOCATOR_KEYS.includes(k));
  const rest = present.filter((k) => !pinned.includes(k));
  const picked = new Set([...pinned, ...rest.slice(0, Math.max(0, limit - pinned.length))]);
  return present.filter((k) => picked.has(k)).slice(0, limit);
}

export const COMPLETION_UNJUDGED_WARNING = "本段未声明 final_signal / expect_arrival：无法裁决完成（完成只认信号；声明 final_signal 后 finish 验信号才会 pass）";
const UNJUDGED_SEPARATOR = " — ";

/** handoff 声明式投影规格（排序、字段计划与三层 cap 行；生成物与自检读这里）。 */
export const SESSION_HANDOFF_PROJECTION_SPEC = {
  rows: SESSION_HANDOFF_CAP_TABLE,
  rules: HANDOFF_RULES,
  engineOrder: HANDOFF_ENGINE_ORDER,
  bridgeOrder: HANDOFF_BRIDGE_ORDER,
  unjudgedWarning: COMPLETION_UNJUDGED_WARNING,
  unjudgedSeparator: UNJUDGED_SEPARATOR,
} as const;


function handoffCap(field: string, face: ProjectionFace): number | null {
  const row = SESSION_HANDOFF_CAP_TABLE.find((entry) => entry.field === field);
  if (row === undefined) return null;
  const value = face === "engine" ? row.engine : row.bridge;
  return typeof value === "number" ? value : null;
}

function capOf(rule: Rule, key: string, face: ProjectionFace): number | null {
  const map = ruleMap(rule, "capRows");
  const row = map?.[key] ?? ruleStr(rule, "capRow");
  return row === undefined ? null : handoffCap(row, face);
}

function rawValueFor(rule: Rule, raw: Record<string, unknown>): unknown {
  const source = ruleStr(rule, "source");
  return source === undefined ? undefined : raw[source];
}

function handoffRaw(rule: Rule, raw: Record<string, unknown>, face: ProjectionFace): unknown | Omit {
  const value = rawValueFor(rule, raw);
  const check = ruleStr(rule, "check") ?? "defined";
  if (check === "always") return value;
  if (check === "defined") return value === undefined ? OMIT : value;
  if (check === "string") return typeof value === "string" ? value : OMIT;
  if (check === "number") return typeof value === "number" ? value : OMIT;
  if (check === "true") return value === true ? true : OMIT;
  if (check === "object") return isObj(value) ? value : OMIT;
  if (check === "array") return Array.isArray(value) ? value : OMIT;
  if (face === "engine" && ruleBool(rule, "engineAlways")) return value;
  return OMIT;
}

function handoffClip(rule: Rule, raw: Record<string, unknown>, face: ProjectionFace): unknown | Omit {
  const value = rawValueFor(rule, raw);
  const cap = capOf(rule, "capRow", face);
  const clipWith = (text: string): string => {
    if (cap === null) return text;
    return ruleBool(rule, "enginePlusEllipsis") && face === "engine"
      ? plusEllipsis(text, cap) : clipText(text, cap);
  };
  if (face === "engine") {
    if (ruleBool(rule, "engineAlways")) return clipWith(coerceText(value));
    if (ruleBool(rule, "engineCoerceDefined")) return value === undefined ? OMIT : clipWith(coerceText(value));
    if (ruleBool(rule, "engineRawWhenDefined")) return value === undefined ? OMIT : value;
    if (ruleBool(rule, "enginePlusEllipsis")) {
      if (value === undefined) return OMIT;
      return clipWith(coerceText(value));
    }
  }
  return typeof value === "string" ? clipWith(value) : OMIT;
}

function handoffFixedObject(rule: Rule, raw: Record<string, unknown>, face: ProjectionFace): unknown | Omit {
  const value = rawValueFor(rule, raw);
  if (!isObj(value)) return OMIT;
  const fields = ruleStrings(rule, "fields") ?? [];
  const required = ruleStr(rule, "bridgeRequire");
  if (face === "bridge" && required === "numbers") {
    if (!fields.every((field) => typeof value[field] === "number")) return OMIT;
  }
  if (face === "bridge" && required === "strings") {
    if (!fields.every((field) => typeof value[field] === "string")) return OMIT;
  }
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (value[field] !== undefined) out[field] = value[field];
  }
  return Object.keys(out).length === 0 ? OMIT : out;
}

function handoffNeedsValue(rule: Rule, raw: Record<string, unknown>, face: ProjectionFace): unknown | Omit {
  const value = rawValueFor(rule, raw);
  if (!isObj(value)) return OMIT;
  const fields = ["target", "key", "ref"] as const;
  if (!fields.every((field) => typeof value[field] === "string")) return OMIT;
  const cap = capOf(rule, "capRow", face);
  const out: Record<string, string> = {};
  for (const field of fields) out[field] = cap === null ? value[field] as string : clipText(value[field] as string, cap);
  return out;
}

function handoffResumeHint(rule: Rule, raw: Record<string, unknown>, face: ProjectionFace): unknown | Omit {
  const value = rawValueFor(rule, raw);
  if (!isObj(value) || value["missed"] !== true || typeof value["hint"] !== "string") return OMIT;
  const cap = capOf(rule, "capRow", face);
  return { hint: cap === null ? value["hint"] : clipText(value["hint"], cap), missed: true };
}

function handoffTopK(rule: Rule, raw: Record<string, unknown>, face: ProjectionFace): unknown | Omit {
  const value = rawValueFor(rule, raw);
  if (!Array.isArray(value)) return OMIT;
  const count = capOf(rule, "count", face) ?? 5;
  const refCap = capOf(rule, "ref", face) ?? 24;
  const labelCap = capOf(rule, "label", face) ?? 40;
  if (face === "engine") {
    if (value.length === 0) return OMIT;
    return value.slice(0, count).map((entry) => {
      const p = isObj(entry) ? entry : {};
      const score = typeof p["score"] === "number" ? Math.round(p["score"] * 1000) / 1000 : p["score"];
      return { ref: clipText(coerceText(p["ref"]), refCap), label: clipText(coerceText(p["label"]), labelCap), score };
    });
  }
  const rows: Array<Record<string, unknown>> = [];
  for (const entry of value) {
    if (rows.length >= count) break;
    if (!isObj(entry)) continue;
    const ref = typeof entry["ref"] === "string" ? clipText(entry["ref"], refCap) : "";
    const label = typeof entry["label"] === "string" ? clipText(entry["label"], labelCap) : "";
    const score = typeof entry["score"] === "number" ? entry["score"] : 0;
    if (ref === "") continue;
    rows.push({ ref, label, score });
  }
  return rows.length === 0 ? OMIT : rows;
}

function handoffFrames(rule: Rule, raw: Record<string, unknown>, face: ProjectionFace): unknown | Omit {
  const value = rawValueFor(rule, raw);
  if (!Array.isArray(value)) return OMIT;
  const count = capOf(rule, "count", face) ?? 8;
  const originCap = capOf(rule, "origin", face) ?? 120;
  const rows: Array<{ origin: string; index: number }> = [];
  for (const entry of value) {
    if (rows.length >= count) break;
    if (!isObj(entry) || typeof entry["index"] !== "number") continue;
    if (face === "engine" && !Number.isFinite(entry["index"])) continue;
    const origin = face === "engine"
      ? clipText(coerceText(entry["origin"]), originCap)
      : clipText(typeof entry["origin"] === "string" ? entry["origin"] : "", originCap);
    rows.push({ origin, index: entry["index"] });
  }
  return rows.length === 0 ? OMIT : rows;
}

function handoffStringArray(rule: Rule, raw: Record<string, unknown>, face: ProjectionFace): unknown | Omit {
  const value = rawValueFor(rule, raw);
  const count = capOf(rule, "count", face) ?? 3;
  const itemCap = capOf(rule, "item", face) ?? 200;
  if (face === "engine") {
    const list = Array.isArray(value) ? value : [];
    return list.slice(0, count).map((item) => {
      const text = coerceText(item);
      return itemCap === null ? text : clipText(text, itemCap);
    });
  }
  if (!Array.isArray(value)) return OMIT;
  return value.filter((item): item is string => typeof item === "string")
    .slice(0, count)
    .map((item) => itemCap === null ? item : clipText(item, itemCap));
}

function handoffEvidenceRefs(rule: Rule, raw: Record<string, unknown>, face: ProjectionFace): unknown | Omit {
  const value = rawValueFor(rule, raw);
  const fields = ruleStrings(rule, "fields") ?? [];
  const cap = capOf(rule, "capRow", face);
  if (face === "engine") {
    const refs = isObj(value) ? value : {};
    const out: Record<string, unknown> = {};
    for (const field of fields) {
      if (refs[field] === undefined) continue;
      out[field] = cap === null ? refs[field] : clipText(coerceText(refs[field]), cap);
    }
    return out;
  }
  if (!isObj(value)) return OMIT;
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (typeof value[field] === "string") out[field] = value[field];
  }
  return Object.keys(out).length === 0 ? OMIT : out;
}

function handoffResumeActions(rule: Rule, raw: Record<string, unknown>, face: ProjectionFace): unknown | Omit {
  const value = rawValueFor(rule, raw);
  const count = capOf(rule, "count", face) ?? 3;
  const hintCap = capOf(rule, "hint", face);
  const mapOne = (entry: unknown): { cmd: "resume"; args: Record<string, unknown> } => {
    const a = isObj(entry) ? entry : {};
    const args = isObj(a["args"]) ? a["args"] : {};
    const hint = typeof args["hint"] === "string" ? (hintCap === null ? args["hint"] : clipText(args["hint"], hintCap)) : undefined;
    return {
      cmd: "resume",
      args: { ...(hint === undefined ? {} : { hint }), ...(args["skip"] === true ? { skip: true } : {}) },
    };
  };
  if (face === "engine") {
    if (value === undefined) return OMIT;
    const list = Array.isArray(value) ? value : [];
    return list.slice(0, count).map(mapOne).filter((a) => a.args["hint"] !== undefined || a.args["skip"] === true);
  }
  if (!Array.isArray(value)) return OMIT;
  const acts = value.filter((entry) => isObj(entry)).slice(0, count).map(mapOne)
    .filter((a) => a.args["hint"] !== undefined || a.args["skip"] === true);
  return acts.length === 0 ? OMIT : acts;
}

function handoffUnblockActions(rule: Rule, raw: Record<string, unknown>, face: ProjectionFace): unknown | Omit {
  const value = rawValueFor(rule, raw);
  const count = capOf(rule, "count", face) ?? 3;
  const cmdCap = capOf(rule, "cmd", face) ?? 20;
  const argCap = capOf(rule, "arg", face) ?? 200;
  const mapOne = (entry: Record<string, unknown>): Record<string, unknown> => {
    const args: Record<string, string> = {};
    if (isObj(entry["args"]) && typeof entry["args"]["value"] === "string") {
      args["value"] = argCap === null ? entry["args"]["value"] : clipText(entry["args"]["value"], argCap);
    }
    const cmd = face === "engine" ? coerceText(entry["cmd"]) : (typeof entry["cmd"] === "string" ? entry["cmd"] : "");
    return { cmd: clipText(cmd, cmdCap), args };
  };
  if (face === "engine") {
    if (value === undefined) return OMIT;
    const list = Array.isArray(value) ? value : [];
    return list.slice(0, count).map((entry) => mapOne(isObj(entry) ? entry : {}));
  }
  if (!Array.isArray(value)) return OMIT;
  const actions = value.filter((entry) => isObj(entry)).slice(0, count).map(mapOne);
  return actions.length === 0 ? OMIT : actions;
}

function handoffWeakPicks(rule: Rule, raw: Record<string, unknown>, face: ProjectionFace): unknown | Omit {
  const value = rawValueFor(rule, raw);
  const count = capOf(rule, "count", face) ?? 6;
  const targetCap = capOf(rule, "target", face) ?? 120;
  const pickedByCap = capOf(rule, "picked_by", face);
  if (face === "engine") {
    if (!Array.isArray(value) || value.length === 0) return OMIT;
    return value.slice(0, count).map((entry) => {
      const p = isObj(entry) ? entry : {};
      const target = targetCap === null ? coerceText(p["target"]) : clipText(coerceText(p["target"]), targetCap);
      const pickedBy = pickedByCap === null ? p["picked_by"] : clipText(coerceText(p["picked_by"]), pickedByCap);
      return { step: p["step"], target, conf: p["conf"], picked_by: pickedBy };
    });
  }
  if (!Array.isArray(value)) return OMIT;
  const picks: Array<Record<string, unknown>> = [];
  for (const entry of value) {
    if (picks.length >= count) break;
    if (!isObj(entry)) continue;
    const row: Record<string, unknown> = {};
    if (typeof entry["step"] === "number") row["step"] = entry["step"];
    if (typeof entry["target"] === "string") row["target"] = clipText(entry["target"], targetCap);
    if (typeof entry["conf"] === "number") row["conf"] = entry["conf"];
    if (typeof entry["picked_by"] === "string") {
      row["picked_by"] = pickedByCap === null ? entry["picked_by"] : clipText(entry["picked_by"], pickedByCap);
    }
    picks.push(row);
  }
  return picks.length === 0 ? OMIT : picks;
}

function handoffLiftedFacts(rule: Rule, raw: Record<string, unknown>, face: ProjectionFace): unknown | Omit {
  const out: Record<string, unknown> = {};
  const ledgerRows = raw["ledger"];
  if (Array.isArray(ledgerRows)) {
    const rows: Array<{ desc: string; tries: number; last_outcome: string }> = [];
    for (const entry of ledgerRows) {
      if (!isObj(entry) || typeof entry["desc"] !== "string" || typeof entry["tries"] !== "number"
        || !(face === "bridge" || Number.isFinite(entry["tries"])) || typeof entry["last_outcome"] !== "string") continue;
      rows.push({ desc: entry["desc"], tries: entry["tries"], last_outcome: entry["last_outcome"] });
    }
    const cap = capOf(rule, "ledger", face);
    const bounded = cap === null ? rows : rows.slice(0, cap);
    if (bounded.length > 0) out["ledger"] = bounded;
  }
  if (Array.isArray(raw["forbidden"])) {
    const refs = (raw["forbidden"] as unknown[]).filter((item): item is string => typeof item === "string");
    const cap = capOf(rule, "forbidden", face);
    out["forbidden"] = cap === null ? refs : refs.slice(0, cap);
  }
  if (isObj(raw["pool_window"])) {
    const w = raw["pool_window"];
    if (typeof w["cap"] === "number" && typeof w["pool_size"] === "number" && typeof w["at_cap"] === "boolean") {
      out["pool_window"] = { cap: w["cap"], pool_size: w["pool_size"], at_cap: w["at_cap"] };
    }
  }
  return Object.keys(out).length === 0 ? OMIT : out;
}

function handoffWhyStuck(rule: Rule, raw: Record<string, unknown>, face: ProjectionFace, unjudged: boolean): unknown | Omit {
  const why = raw["why_stuck"];
  const whyObj = isObj(why) ? why : {};
  if (face === "bridge") {
    if (typeof whyObj["summary"] !== "string") return OMIT;
    const cap = capOf(rule, "summary", face);
    return cap === null ? whyObj["summary"] : clipText(whyObj["summary"], cap);
  }
  const summaryCap = capOf(rule, "summary", face) ?? 400;
  let summary = clipText(coerceText(whyObj["summary"]), summaryCap);
  if (unjudged) {
    const bridgeCap = handoffCap("why_stuck.summary", "bridge") ?? summaryCap;
    const room = bridgeCap - COMPLETION_UNJUDGED_WARNING.length - UNJUDGED_SEPARATOR.length;
    const base = summary.length <= room ? summary : `${summary.slice(0, Math.max(0, room - 1))}…`;
    summary = `${base}${UNJUDGED_SEPARATOR}${COMPLETION_UNJUDGED_WARNING}`;
  }
  const evidenceCap = capOf(rule, "evidence", face) ?? 900;
  const keysCap = capOf(rule, "keys", face) ?? 8;
  const evidence = whyObj["evidence"] ?? {};
  let bounded: unknown = evidence;
  try {
    if (JSON.stringify(evidence).length > evidenceCap) {
      bounded = { truncated: true, keys: boundedEvidenceKeys(isObj(evidence) ? evidence : {}, keysCap) };
    }
  } catch {
    bounded = {};
  }
  return { summary, evidence: bounded };
}

function handoffFinalSignal(rule: Rule, raw: Record<string, unknown>, face: ProjectionFace): unknown | Omit {
  const value = rawValueFor(rule, raw);
  if (value === undefined) return OMIT;
  if (value === null) return null;
  const cap = capOf(rule, "capRow", face);
  if (typeof value === "string") return cap === null ? value : clipText(value, cap);
  if (face === "engine") return cap === null ? coerceText(value) : clipText(coerceText(value), cap);
  return OMIT;
}

function handoffPolicyRefused(rule: Rule, raw: Record<string, unknown>, face: ProjectionFace): unknown | Omit {
  const value = rawValueFor(rule, raw);
  if (face === "engine") {
    if (value === undefined || !isObj(value)) return OMIT;
    const keyCap = capOf(rule, "key", face) ?? 40;
    const reqCap = capOf(rule, "requested", face) ?? 200;
    return {
      key: clipText(coerceText(value["key"]), keyCap),
      requested: clipText(coerceText(value["requested"]), reqCap),
      effective: value["effective"],
    };
  }
  if (!isObj(value) || typeof value["key"] !== "string" || typeof value["requested"] !== "string" || value["effective"] !== "denied") return OMIT;
  const keyCap = capOf(rule, "key", face) ?? 40;
  const reqCap = capOf(rule, "requested", face) ?? 200;
  return { key: clipText(value["key"], keyCap), requested: clipText(value["requested"], reqCap), effective: "denied" };
}

function handoffPreconditionNamed(rule: Rule, raw: Record<string, unknown>, face: ProjectionFace): unknown | Omit {
  const value = rawValueFor(rule, raw);
  if (face === "engine") {
    if (value === undefined || !isObj(value)) return OMIT;
    const evCap = capOf(rule, "evidence", face) ?? 200;
    return { name: value["name"], evidence: clipText(coerceText(value["evidence"]), evCap) };
  }
  if (!isObj(value) || typeof value["name"] !== "string" || typeof value["evidence"] !== "string") return OMIT;
  const nameCap = capOf(rule, "name", face) ?? 20;
  const evCap = capOf(rule, "evidence", face) ?? 200;
  return { name: clipText(value["name"], nameCap), evidence: clipText(value["evidence"], evCap) };
}

function handoffWall(rule: Rule, raw: Record<string, unknown>, face: ProjectionFace): unknown | Omit {
  const value = rawValueFor(rule, raw);
  if (!isObj(value)) return OMIT;
  const hostCap = capOf(rule, "host", face) ?? 120;
  const pathCap = capOf(rule, "path", face) ?? 200;
  if (face === "engine") {
    return {
      host: plusEllipsis(coerceText(value["host"]), hostCap),
      path: plusEllipsis(coerceText(value["path"]), pathCap),
    };
  }
  return {
    host: typeof value["host"] === "string" ? clipText(value["host"], hostCap) : "",
    path: typeof value["path"] === "string" ? clipText(value["path"], pathCap) : "",
  };
}

function applyHandoffRule(rule: Rule, raw: Record<string, unknown>, face: ProjectionFace, opts: { unjudged?: boolean }): unknown | Omit {
  switch (rule.kind) {
    case "raw": return handoffRaw(rule, raw, face);
    case "clip": return handoffClip(rule, raw, face);
    case "fixedObject": return handoffFixedObject(rule, raw, face);
    case "needsValue": return handoffNeedsValue(rule, raw, face);
    case "resumeHint": return handoffResumeHint(rule, raw, face);
    case "topK": return handoffTopK(rule, raw, face);
    case "frames": return handoffFrames(rule, raw, face);
    case "stringArray": return handoffStringArray(rule, raw, face);
    case "evidenceRefs": return handoffEvidenceRefs(rule, raw, face);
    case "resumeActions": return handoffResumeActions(rule, raw, face);
    case "unblockActions": return handoffUnblockActions(rule, raw, face);
    case "weakPicks": return handoffWeakPicks(rule, raw, face);
    case "liftedFacts": return handoffLiftedFacts(rule, raw, face);
    case "whyStuck": return handoffWhyStuck(rule, raw, face, opts.unjudged === true);
    case "finalSignal": return handoffFinalSignal(rule, raw, face);
    case "policyRefused": return handoffPolicyRefused(rule, raw, face);
    case "preconditionNamed": return handoffPreconditionNamed(rule, raw, face);
    case "wall": return handoffWall(rule, raw, face);
    default: return OMIT;
  }
}

/**
 * 交接块共用 projector：`face` 选择该面的字段计划/三层 cap 列（引擎面返回嵌套 `why_stuck`，
 * 桥面返回扁平 `summary` 并丢弃 evidence）。非对象输入/空投影 → `undefined`。
 */
export function projectHandoff(
  raw: unknown, face: ProjectionFace, opts: { unjudged?: boolean } = {},
): Record<string, unknown> | undefined {
  if (!isObj(raw)) return undefined;
  const rules = new Map(HANDOFF_RULES.map((rule) => [rule.id, rule]));
  const order = face === "engine" ? HANDOFF_ENGINE_ORDER : HANDOFF_BRIDGE_ORDER;
  const out: Record<string, unknown> = {};
  for (const id of order) {
    const rule = rules.get(id);
    if (rule === undefined) continue;
    const value = applyHandoffRule(rule, raw, face, opts);
    if (value === OMIT) continue;
    if (id === "liftedFacts") {
      if (isObj(value)) Object.assign(out, value);
      continue;
    }
    const targets = ruleMap(rule, "targetByFace");
    const target = targets?.[face] ?? id;
    out[target] = value;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

/** 被排除 frame 的共用投影（`started`/`events` 与交接块共用同一事实；默认引擎面）。 */
export function projectFrameExclusions(
  raw: unknown, face: ProjectionFace = "engine",
): Array<{ origin: string; index: number }> | undefined {
  const value = handoffFrames(
    { id: "frames_excluded", kind: "frames", source: "frames_excluded", capRows: { count: "frames_excluded", origin: "frames_excluded[].origin" } },
    { frames_excluded: raw }, face,
  );
  return value === OMIT ? undefined : value as Array<{ origin: string; index: number }>;
}

/**
 * 会话响应的 **after 块声明式投影规格 + 共用 projector**（ADR-0001 批 2，handoff 的同层姊妹模块）。
 *
 * 纪律：本文件不得 import/require、不读环境、不做 I/O——与 session-projection.ts 一起被逐字嵌入
 * 桥的生成物（生成器按 handoff 在前、after 在后拼成同一模块；helper 一律 after* 前缀避免重名）。
 * 引擎面（session-runtime-evidence.ts / session-act-post.ts）与桥面（session.ts 的 after 投影）
 * 共用 projectAfter/projectPostRead/projectPostExtract*；cap 单源 = 本文件的 SESSION_AFTER_CAP_TABLE。
 */

/* ------------------------------------------------------------------------- after cap（迁自 session-contract） */

export const SESSION_AFTER_CAP_TABLE = {
  bridgeKey: "after",
  fields: ["url", "counts", "truncated", "title", "settled", "region_text", "admitted", "read", "extract"],
  titleMaxChars: 200,
  regionTextMaxChars: 450,
  admittedMaxItems: 5,
  admittedLabelMaxChars: 40,
  admittedHintMaxChars: 200,
  /** `settled` 的形状（键数固定）：`{settled, waited_ms, mutations}`。 */
  settledFields: ["settled", "waited_ms", "mutations"],
  /** `post:{read}` 的读值界（与桥 `read` 的 READ_MAX_CHARS 同口径；超限 `value_truncated:true`）。 */
  readValueMaxChars: 2000,
  readSelectorMaxChars: 300,
  readAttrMaxChars: 100,
  /** `post:{extract}` 投影界：最多保留 20 行、每格 ≤2000 字符、整块 rows JSON ≤12000 字符。 */
  extractMaxRows: 20,
  extractCellMaxChars: 2000,
  extractMaxChars: 12000,
  /** `after.read` / `after.extract` 失败面的 `code` / `reason` 字符界（与桥 failure 的 1000 同口径）。 */
  postCodeMaxChars: 64,
  postReasonMaxChars: 1000,
  note: "act 后的有界回读：url/counts/truncated 与既有形状逐字节一致；post:true 才追加 settled（仅 click/check，执行器稳定门实测）、region_text（主 frame，≤450）与 admitted（≤5 条 {label,hint}；hint 可照抄，ref 永不作动作地址），title 也只在 post:true 截断到 200——缺省 post 的形状与旧值不变；post:{read|extract} 才追加 after.read（读值 ≤2000、selector ≤300、attr ≤100；零命中 = ok:false, code:matched_zero）与 after.extract（≤20 行、每格 ≤2000、整块 ≤12000 字符；超限带 rows_truncated/cells_truncated），子块失败只体现在 after.read.ok:false / after.extract.ok:false，不翻转动作 ok",
} as const;


type AfterFace = "engine" | "bridge";
type AfterRule = Readonly<Record<string, unknown>> & { readonly id: string; readonly kind: string };
const AFTER_OMIT: unique symbol = Symbol("omit");
type AfterOmit = typeof AFTER_OMIT;

const afterIsObj = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const afterClipText = (text: string, max: number): string => {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  return `${text.slice(0, max - 1)}…`;
};
const afterRuleStr = (rule: AfterRule, key: string): string | undefined =>
  typeof rule[key] === "string" ? rule[key] as string : undefined;
const afterRuleMap = (rule: AfterRule, key: string): Readonly<Record<string, string>> | undefined => {
  const value = rule[key];
  if (!afterIsObj(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") return undefined;
    out[k] = v;
  }
  return out;
};

/* ----------------------------------------------------------- 声明式投影规格（after） */

const AFTER_ORDER: readonly string[] = ["url", "counts", "truncated", "title", "settled", "region_text", "admitted", "read", "extract"];
const AFTER_RULES: readonly AfterRule[] = [
  { id: "url", kind: "raw", source: "url", check: "string" },
  { id: "counts", kind: "raw", source: "counts", check: "object" },
  { id: "truncated", kind: "raw", source: "truncated", check: "boolean" },
  { id: "title", kind: "afterTitle", source: "title" },
  { id: "settled", kind: "afterSettled", source: "settled" },
  { id: "region_text", kind: "afterRegion", source: "region_text" },
  { id: "admitted", kind: "afterAdmitted", sourceByFace: { engine: "elements", bridge: "admitted" } },
  { id: "read", kind: "afterRead", source: "read" },
  { id: "extract", kind: "afterExtract", source: "extract" },
] as const;

function afterCap(key: string): number | null {
  const value = (SESSION_AFTER_CAP_TABLE as unknown as Record<string, unknown>)[key];
  return typeof value === "number" ? value : null;
}

const READ_WHATS: readonly string[] = ["text", "value", "count", "attr"];

/** `after.read`（引擎面：含 matched_zero 语义与 req 兜底；桥面：有界复制）。 */
export function projectPostRead(
  raw: Record<string, unknown>, face: AfterFace,
  req?: { what: string; selector: string; attr?: string },
): Record<string, unknown> | undefined {
  const valueCap = afterCap("readValueMaxChars") ?? 2000;
  const selectorCap = afterCap("readSelectorMaxChars") ?? 300;
  const attrCap = afterCap("readAttrMaxChars") ?? 100;
  const codeCap = afterCap("postCodeMaxChars") ?? 64;
  const reasonCap = afterCap("postReasonMaxChars") ?? 1000;
  if (face === "bridge") {
    const out: Record<string, unknown> = {};
    if (typeof raw["ok"] === "boolean") out["ok"] = raw["ok"];
    if (typeof raw["code"] === "string") out["code"] = afterClipText(raw["code"], codeCap);
    if (typeof raw["reason"] === "string") out["reason"] = afterClipText(raw["reason"], reasonCap);
    if (typeof raw["what"] === "string" && READ_WHATS.includes(raw["what"])) out["what"] = raw["what"];
    if (typeof raw["selector"] === "string") out["selector"] = afterClipText(raw["selector"], selectorCap);
    if (typeof raw["attr"] === "string") out["attr"] = afterClipText(raw["attr"], attrCap);
    const rawValue = raw["value"];
    if (typeof rawValue === "string") {
      out["value"] = afterClipText(rawValue, valueCap);
      if (rawValue.length > valueCap || raw["value_truncated"] === true) out["value_truncated"] = true;
    } else if (typeof rawValue === "number" && Number.isFinite(rawValue)) out["value"] = rawValue;
    else if (typeof rawValue === "boolean" || rawValue === null) out["value"] = rawValue;
    if (typeof raw["matched_count"] === "number" && Number.isFinite(raw["matched_count"])) {
      out["matched_count"] = Math.max(0, Math.round(raw["matched_count"]));
    }
    if (raw["matched_zero"] === true) out["matched_zero"] = true;
    return Object.keys(out).length === 0 ? undefined : out;
  }
  const what = typeof raw["what"] === "string" ? raw["what"] : (req?.what ?? "text");
  const rawSelector = typeof raw["selector"] === "string" ? raw["selector"] : (req?.selector ?? "");
  const selector = afterClipText(rawSelector, selectorCap);
  const attrRaw = typeof raw["attr"] === "string" ? raw["attr"] : req?.attr;
  const attr = attrRaw === undefined ? undefined : afterClipText(attrRaw, attrCap);
  if (raw["ok"] !== true) {
    return {
      ok: false,
      code: afterClipText(typeof raw["code"] === "string" ? raw["code"] : "post_read_failed", codeCap),
      reason: afterClipText(typeof raw["reason"] === "string" ? raw["reason"] : "post read failed", reasonCap),
      what, selector, ...(attr === undefined ? {} : { attr }),
    };
  }
  const matchedZero = raw["matched_zero"] === true && what !== "count";
  const rawValue = raw["value"];
  const valueTruncated = typeof rawValue === "string" && rawValue.length > valueCap;
  const value = typeof rawValue === "string" && valueTruncated ? afterClipText(rawValue, valueCap) : rawValue;
  return {
    ok: !matchedZero,
    ...(matchedZero ? { code: "matched_zero", reason: `post read ${what}(${afterClipText(req?.selector ?? "", 120)}) matched 0 elements` } : {}),
    what, selector, ...(attr === undefined ? {} : { attr }),
    value,
    ...(valueTruncated ? { value_truncated: true } : {}),
    ...(typeof raw["matched_count"] === "number" && Number.isFinite(raw["matched_count"])
      ? { matched_count: Math.max(0, Math.round(raw["matched_count"])) } : {}),
    ...(raw["matched_zero"] === true ? { matched_zero: true } : {}),
  };
}

interface BoundedRows { rows: Array<Record<string, unknown>>; rowsTruncated: boolean; cellsTruncated: boolean; }

/** 引擎 `after.extract` 的行投影（≤20 行/每格 ≤2000/整块 ≤12000；超限如实截断）。 */
function boundExtractRows(rawRows: readonly unknown[]): BoundedRows {
  const maxRows = afterCap("extractMaxRows") ?? 20;
  const cellChars = afterCap("extractCellMaxChars") ?? 2000;
  const maxChars = afterCap("extractMaxChars") ?? 12000;
  const rows: Array<Record<string, unknown>> = [];
  let rowsTruncated = false;
  let cellsTruncated = false;
  let used = 0;
  const budget = Math.max(0, maxChars - 4);
  const clipOne = (rawRow: Record<string, unknown>): { row: Record<string, unknown>; clipped: boolean } => {
    const row: Record<string, unknown> = {};
    let clipped = false;
    for (const [key, value] of Object.entries(rawRow)) {
      if (typeof value === "string" && value.length > cellChars) { row[key] = afterClipText(value, cellChars); clipped = true; }
      else if (typeof value === "string" || typeof value === "boolean" || value === null
        || (typeof value === "number" && Number.isFinite(value))) row[key] = value;
      else { row[key] = afterClipText(String(value), cellChars); clipped = true; }
    }
    return { row, clipped };
  };
  const clipTo = (row: Record<string, unknown>, cap: number): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) out[key] = typeof value === "string" ? afterClipText(value, cap) : value;
    return out;
  };
  for (const rawRow of rawRows) {
    if (rows.length >= maxRows) { rowsTruncated = true; break; }
    if (!afterIsObj(rawRow)) { rowsTruncated = true; continue; }
    const { row, clipped } = clipOne(rawRow);
    if (clipped) cellsTruncated = true;
    const size = JSON.stringify(row).length + 2;
    if (used + size > budget) {
      if (rows.length === 0) {
        const keys = Object.keys(row);
        let cap = Math.max(0, Math.floor(budget / Math.max(1, keys.length)));
        let shrunk = clipTo(row, cap);
        for (let i = 0; i < 8 && JSON.stringify(shrunk).length > budget && cap > 0; i += 1) {
          cap = Math.floor(cap / 2);
          shrunk = clipTo(row, cap);
        }
        rows.push(JSON.stringify(shrunk).length > budget ? {} : shrunk);
        cellsTruncated = true;
      }
      rowsTruncated = true;
      break;
    }
    rows.push(row);
    used += size;
  }
  return { rows, rowsTruncated, cellsTruncated };
}

/** 引擎 `after.extract`（`effectiveMaxItems` 缺省 20；显式 ≤500 仍受投影上界裁）。 */
export function projectPostExtractEngine(raw: Record<string, unknown>, effectiveMaxItems: number): Record<string, unknown> {
  const codeCap = afterCap("postCodeMaxChars") ?? 64;
  const reasonCap = afterCap("postReasonMaxChars") ?? 1000;
  if (raw["ok"] !== true) {
    return {
      ok: false,
      code: afterClipText(typeof raw["code"] === "string" ? raw["code"] : "post_extract_failed", codeCap),
      reason: afterClipText(typeof raw["reason"] === "string" ? raw["reason"] : "post extract failed", reasonCap),
      ...(typeof raw["error"] === "string" ? { error: afterClipText(raw["error"], codeCap) } : {}),
    };
  }
  const rawRows = Array.isArray(raw["rows"]) ? raw["rows"] as unknown[] : [];
  const bounded = boundExtractRows(rawRows);
  const blankRows = bounded.rowsTruncated
    ? bounded.rows.filter((row) => Object.values(row).every((v) => String(v ?? "").trim() === "")).length
    : typeof raw["blank_rows"] === "number" ? raw["blank_rows"]
      : bounded.rows.filter((row) => Object.values(row).every((v) => String(v ?? "").trim() === "")).length;
  return {
    ok: true,
    rows: bounded.rows,
    count: bounded.rows.length,
    capped: raw["capped"] === true || bounded.rowsTruncated,
    max_items: typeof raw["max_items"] === "number" ? raw["max_items"] : effectiveMaxItems,
    blank_rows: blankRows,
    ...(typeof raw["settled"] === "boolean" ? { settled: raw["settled"] } : {}),
    ...(typeof raw["settle_reason"] === "string" ? { settle_reason: raw["settle_reason"] } : {}),
    ...(typeof raw["scroll_settled"] === "boolean" ? { scroll_settled: raw["scroll_settled"] } : {}),
    ...(typeof raw["offset"] === "number" ? { offset: raw["offset"] } : {}),
    ...(typeof raw["total"] === "number" ? { total: raw["total"] } : {}),
    ...(typeof raw["has_more"] === "boolean" || bounded.rowsTruncated
      ? { has_more: bounded.rowsTruncated ? true : raw["has_more"] } : {}),
    ...(bounded.rowsTruncated ? { rows_truncated: true } : {}),
    ...(bounded.cellsTruncated ? { cells_truncated: true } : {}),
  };
}

/** 桥 `after.extract` 的有界复制（行/格/整块 caps；发生在桥面的裁剪如实标）；空对象 → undefined。 */
export function projectPostExtractBridge(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const maxRows = afterCap("extractMaxRows") ?? 20;
  const cellChars = afterCap("extractCellMaxChars") ?? 2000;
  const maxChars = afterCap("extractMaxChars") ?? 12000;
  const codeCap = afterCap("postCodeMaxChars") ?? 64;
  const reasonCap = afterCap("postReasonMaxChars") ?? 1000;
  const out: Record<string, unknown> = {};
  if (typeof raw["ok"] === "boolean") out["ok"] = raw["ok"];
  if (typeof raw["code"] === "string") out["code"] = afterClipText(raw["code"], codeCap);
  if (typeof raw["reason"] === "string") out["reason"] = afterClipText(raw["reason"], reasonCap);
  if (typeof raw["error"] === "string") out["error"] = afterClipText(raw["error"], codeCap);
  let rowsTruncated = raw["rows_truncated"] === true;
  let cellsTruncated = raw["cells_truncated"] === true;
  if (Array.isArray(raw["rows"])) {
    const rows: Array<Record<string, unknown>> = [];
    let used = 0;
    for (const entry of raw["rows"]) {
      if (rows.length >= maxRows) { rowsTruncated = true; break; }
      if (!afterIsObj(entry)) continue;
      const row: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(entry)) {
        if (typeof value === "string") {
          const clipped = afterClipText(value, cellChars);
          if (clipped.length !== value.length) cellsTruncated = true;
          row[key] = clipped;
        } else if (typeof value === "number" && Number.isFinite(value)) row[key] = value;
        else if (typeof value === "boolean" || value === null) row[key] = value;
      }
      const size = JSON.stringify(row).length + 2;
      if (used + size > maxChars - 2) { rowsTruncated = true; break; }
      rows.push(row);
      used += size;
    }
    out["rows"] = rows;
  }
  const copyInt = (key: string, min: number): void => {
    const value = raw[key];
    if (typeof value === "number" && Number.isFinite(value)) out[key] = Math.max(min, Math.round(value));
  };
  copyInt("count", 0);
  if (typeof raw["capped"] === "boolean") out["capped"] = raw["capped"];
  copyInt("max_items", 1);
  copyInt("blank_rows", 0);
  if (typeof raw["settled"] === "boolean") out["settled"] = raw["settled"];
  if (typeof raw["settle_reason"] === "string") out["settle_reason"] = afterClipText(raw["settle_reason"], codeCap);
  if (typeof raw["scroll_settled"] === "boolean") out["scroll_settled"] = raw["scroll_settled"];
  copyInt("offset", 0);
  copyInt("total", 0);
  if (typeof raw["has_more"] === "boolean") out["has_more"] = raw["has_more"];
  if (rowsTruncated) out["rows_truncated"] = true;
  if (cellsTruncated) out["cells_truncated"] = true;
  return Object.keys(out).length === 0 ? undefined : out;
}

function afterAdmitted(rule: AfterRule, raw: Record<string, unknown>, face: AfterFace, post: boolean): unknown | AfterOmit {
  if (!post) return AFTER_OMIT;
  const count = afterCap("admittedMaxItems") ?? 5;
  const labelCap = afterCap("admittedLabelMaxChars") ?? 40;
  const hintCap = afterCap("admittedHintMaxChars") ?? 200;
  const sourceMap = afterRuleMap(rule, "sourceByFace");
  const source = sourceMap?.[face] ?? afterRuleStr(rule, "source") ?? "admitted";
  const value = raw[source];
  if (!Array.isArray(value)) return AFTER_OMIT;
  const rows: Array<{ label: string; hint: string }> = [];
  if (face === "engine") {
    for (const entry of value) {
      if (rows.length >= count) break;
      if (!afterIsObj(entry) || entry["admitted"] !== true) continue;
      const candidates = Array.isArray(entry["hint_candidates"]) ? entry["hint_candidates"] as unknown[] : [];
      const hint = candidates.find((h): h is string => typeof h === "string" && h.trim() !== "");
      if (hint === undefined) continue;
      const label = String(entry["label"] ?? entry["text"] ?? "").trim();
      if (label === "") continue;
      rows.push({ label: afterClipText(label, labelCap), hint: afterClipText(hint, hintCap) });
    }
  } else {
    for (const entry of value) {
      if (rows.length >= count) break;
      if (!afterIsObj(entry) || typeof entry["label"] !== "string" || typeof entry["hint"] !== "string") continue;
      rows.push({ label: afterClipText(entry["label"], labelCap), hint: afterClipText(entry["hint"], hintCap) });
    }
  }
  return rows.length === 0 ? AFTER_OMIT : rows;
}

function applyAfterRule(rule: AfterRule, raw: Record<string, unknown>, face: AfterFace, post: boolean): unknown | AfterOmit {
  const sourceMap = afterRuleMap(rule, "sourceByFace");
  const source = sourceMap?.[face] ?? afterRuleStr(rule, "source") ?? rule.id;
  const value = raw[source];
  switch (rule.kind) {
    case "raw": {
      const check = afterRuleStr(rule, "check") ?? "defined";
      if (check === "string") return typeof value === "string" ? value : AFTER_OMIT;
      if (check === "object") return afterIsObj(value) ? value : AFTER_OMIT;
      if (check === "boolean") return typeof value === "boolean" ? value : AFTER_OMIT;
      return value === undefined ? AFTER_OMIT : value;
    }
    case "afterTitle": {
      if (typeof value !== "string") return AFTER_OMIT;
      const cap = afterCap("titleMaxChars") ?? 200;
      return post ? afterClipText(value, cap) : value;
    }
    case "afterSettled": {
      if (!post || !afterIsObj(value)) return AFTER_OMIT;
      if (face === "engine") {
        return { settled: value["settled"] === true, waited_ms: value["waited_ms"], mutations: value["mutations"] };
      }
      if (typeof value["settled"] !== "boolean") return AFTER_OMIT;
      const waited = Number(value["waited_ms"]);
      const mutations = Number(value["mutations"]);
      if (!Number.isFinite(waited) || !Number.isFinite(mutations)) return AFTER_OMIT;
      return {
        settled: value["settled"], waited_ms: Math.max(0, Math.round(waited)),
        mutations: Math.max(0, Math.round(mutations)),
      };
    }
    case "afterRegion": {
      if (!post || typeof value !== "string") return AFTER_OMIT;
      return afterClipText(value, afterCap("regionTextMaxChars") ?? 450);
    }
    case "afterAdmitted": return afterAdmitted(rule, raw, face, post);
    // 引擎面直通前提：runActPost 已在动作后把 read/extract 子块经 projectPostRead/ExtractEngine 投影
    // （形状 + 有界 + value_truncated 等事实已就位）。此处只做 {...value} 拷贝，不能二次投影——
    // 重投影会按原始长度重算 truncated 并覆盖已投影事实。verify-session-protocol 有逐字节直通断言。
    case "afterRead": {
      if (!afterIsObj(value)) return AFTER_OMIT;
      return face === "engine" ? { ...value } : (projectPostRead(value, "bridge") ?? AFTER_OMIT);
    }
    case "afterExtract": {
      if (!afterIsObj(value)) return AFTER_OMIT;
      if (face === "engine") return { ...value };
      const projected = projectPostExtractBridge(value);
      return projected === undefined ? AFTER_OMIT : projected;
    }
    default: return AFTER_OMIT;
  }
}

/** `after` 共用 projector：`face` 选择引擎/桥面语义；`post` 控制 post:true 追加键。 */
export function projectAfter(
  raw: unknown, face: AfterFace, opts: { post?: boolean } = {},
): Record<string, unknown> | undefined {
  if (!afterIsObj(raw)) return undefined;
  const post = opts.post === true;
  const rules = new Map(AFTER_RULES.map((rule) => [rule.id, rule]));
  const out: Record<string, unknown> = {};
  for (const id of AFTER_ORDER) {
    const rule = rules.get(id);
    if (rule === undefined) continue;
    const value = applyAfterRule(rule, raw, face, post);
    if (value === AFTER_OMIT) continue;
    out[id] = value;
  }
  return out;
}

/** 桥/引擎共用的投影入口集合（生成物只发布本对象与源导出，便于行为探针调用）。 */
export const SESSION_AFTER_PROJECTION_SPEC = {
  caps: SESSION_AFTER_CAP_TABLE,
  rules: AFTER_RULES,
  order: AFTER_ORDER,
} as const;

/** 桥/引擎共用的 after 投影入口集合。 */
export const SESSION_AFTER_PROJECTION = {
  projectAfter,
  projectPostRead,
  projectPostExtractEngine,
  projectPostExtractBridge,
} as const;

export const BRIDGE_SESSION_PROJECTION_DIGEST = "a253c5912b5799bdcb9ffba9b9eab3e45f50119be58f2ea4ae8a6125c12d18e9";
export const BRIDGE_SESSION_PROJECTION_SPEC: unknown = {"handoff":{"rows":[{"field":"step_id","exposed":"step_id","producer":null,"engine":null,"bridge":null,"note":"步号（整数，值域有界）"},{"field":"stop_code","exposed":"stop_code","producer":null,"engine":null,"bridge":null,"note":"停因闭集（`PILOT_STOP_CODES`，不裁剪）"},{"field":"stop_reason","exposed":"stop_reason","bridgeKey":"stopReasonMaxChars","producer":null,"engine":null,"bridge":32,"note":"派生停因闭集（`PILOT_STOP_REASONS`；仅 off_task_page 出现）"},{"field":"route_kind","exposed":"route_kind","bridgeKey":"routeKindMaxChars","producer":null,"engine":null,"bridge":32,"note":"页面级路线类（闭集；本版只产 account-wall/on-route）"},{"field":"blocked_before_action","exposed":"blocked_before_action","producer":null,"engine":null,"bridge":null,"note":"动作前否决（布尔；真才出现，键缺省不补）"},{"field":"wall","exposed":"wall","producer":2,"engine":2,"bridge":2,"note":"被否决/撞上的账号墙面键数（host/path 两键；无墙不出现）"},{"field":"wall[].host","exposed":"wall","bridgeKey":"wallHostMaxChars","producer":120,"engine":120,"bridge":120,"note":"墙面的 host（字符；同源墙为空串）"},{"field":"wall[].path","exposed":"wall","bridgeKey":"wallPathMaxChars","producer":200,"engine":200,"bridge":200,"note":"墙面的 path（字符；剥 query/fragment）"},{"field":"from_url","exposed":"from_url","bridgeKey":"fromUrlMaxChars","producer":400,"engine":400,"bridge":400,"note":"停下前一刻的任务页 URL（字符；动作前否决时可 redirect 回去）"},{"field":"low_confidence_kind","exposed":"low_confidence_kind","bridgeKey":"lowConfidenceKindMaxChars","producer":null,"engine":null,"bridge":32,"note":"低置信三义分类（闭集；仅 low_confidence 停因出现）"},{"field":"nav_error","exposed":"nav_error","bridgeKey":"navErrorMaxChars","producer":300,"engine":300,"bridge":300,"note":"导航失败原文（字符；仅 unreachable/config_error 出现）"},{"field":"off_envelope","exposed":"off_envelope","bridgeKey":"offEnvelopeMaxChars","producer":300,"engine":300,"bridge":300,"note":"走出信封的落地 URL（字符；仅 host_not_allowed 出现）"},{"field":"model_abstain","exposed":"model_abstain","producer":2,"engine":2,"bridge":2,"note":"模型显式弃权的键数（pool_size/asks 两个整数；仅 low_confidence 且真弃权时出现）"},{"field":"top_k","exposed":"top_k","producer":5,"engine":5,"bridge":5,"note":"低置信 top-k 条数（≤5；仅 low_confidence 且有模型信号时出现）"},{"field":"top_k[].ref","exposed":"top_k","producer":24,"engine":24,"bridge":24,"note":"单条候选 ref（字符）"},{"field":"top_k[].label","exposed":"top_k","producer":40,"engine":40,"bridge":40,"note":"单条候选 label（字符）"},{"field":"observation","exposed":"observation","producer":3,"engine":3,"bridge":3,"note":"观测体检的键数（pool_size/forbidden/empty_labels 三个整数；仅 low_confidence 出现）"},{"field":"expect_url","exposed":"expect_url","bridgeKey":"expectUrlMaxChars","producer":300,"engine":300,"bridge":300,"note":"任务页期望 URL 子串（字符；声明时出现，任何停因）"},{"field":"needs_value","exposed":"needs_value","producer":3,"engine":3,"bridge":3,"note":"未决值需求的键数（target/key/ref 三键；仅 needs_value 停因出现）"},{"field":"needs_value[]","exposed":"needs_value","bridgeKey":"needsValueItemMaxChars","producer":300,"engine":300,"bridge":300,"note":"单条值需求文本（target/key/ref 各自；字符）"},{"field":"resume_hint","exposed":"resume_hint","producer":2,"engine":2,"bridge":2,"note":"落空点名事实的键数（hint/missed 两键；仅落空后第一次交接出现）"},{"field":"resume_hint[].hint","exposed":"resume_hint","bridgeKey":"resumeHintMaxChars","producer":300,"engine":300,"bridge":300,"note":"落空的 resume 点名原文（字符）"},{"field":"resume_actions","exposed":"resume_actions","producer":3,"engine":3,"bridge":3,"note":"照抄即执行的 resume 动作条数（hint 或 skip；其它停因不出现）"},{"field":"resume_actions[].args.hint","exposed":"resume_actions","bridgeKey":"resumeActionHintMaxChars","producer":null,"engine":300,"bridge":300,"note":"单条恢复 hint（字符；自证唯一，池过期按 missedHint 落空）"},{"field":"frames_excluded","exposed":"frames_excluded","bridgeKey":"framesExcludedMaxItems","producer":6,"engine":8,"bridge":8,"note":"被 hosts 信封排除的子 frame 条数（`started` 事件与交接块顶层；无排除 = 键不出现）"},{"field":"frames_excluded[].origin","exposed":"frames_excluded","bridgeKey":"frameExcludedOriginMaxChars","producer":null,"engine":120,"bridge":120,"note":"单条被排除 frame 的 origin（字符；`index` 是池内真实 frame 下标，排除不重编号）"},{"field":"goal_digest","exposed":"goal_digest","bridgeKey":"goalDigestMaxChars","producer":200,"engine":200,"bridge":300,"note":"总目标摘要（字符）"},{"field":"why_stuck.summary","exposed":"summary","bridgeKey":"summaryMaxChars","producer":null,"engine":400,"bridge":300,"note":"卡住原因摘要（字符；producer 由值域拼装）"},{"field":"why_stuck.evidence","exposed":null,"producer":null,"engine":900,"bridge":null,"note":"现场证据块（整块 JSON 字符；桥面丢弃）"},{"field":"why_stuck.evidence.keys","exposed":null,"producer":null,"engine":8,"bridge":null,"note":"证据超限时的键名清单条数（桥面丢弃）"},{"field":"ledger","exposed":"ledger","producer":8,"engine":8,"bridge":null,"note":"已试目标账本条数（≤8；`PilotLedger.evidence` 自身有界；无账本不出现）"},{"field":"forbidden","exposed":"forbidden","producer":40,"engine":40,"bridge":null,"note":"当轮禁选 ref 条数（≤40；空集如实给 `[]`）"},{"field":"pool_window","exposed":"pool_window","producer":3,"engine":3,"bridge":null,"note":"池窗口事实的键数（cap/pool_size/at_cap；无池不出现）"},{"field":"what_would_unblock","exposed":"what_would_unblock","bridgeKey":"unblockMaxItems","producer":3,"engine":3,"bridge":3,"note":"解锁建议条数（3 = 闭集生成上限）"},{"field":"what_would_unblock[]","exposed":"what_would_unblock","bridgeKey":"unblockItemMaxChars","producer":null,"engine":400,"bridge":200,"note":"单条解锁建议（字符）"},{"field":"evidence_refs[]","exposed":"evidence_refs","producer":null,"engine":400,"bridge":null,"note":"单条落盘路径（字符；桥面不裁剪）"},{"field":"url","exposed":"url","bridgeKey":"urlMaxChars","producer":null,"engine":200,"bridge":300,"note":"停驶页 URL（字符）"},{"field":"final_signal","exposed":"final_signal","bridgeKey":"finalSignalMaxChars","producer":200,"engine":400,"bridge":200,"note":"结束态声明摘要（字符；`null` 原样透传）"},{"field":"signal_source","exposed":"signal_source","bridgeKey":"signalSourceMaxChars","producer":null,"engine":20,"bridge":20,"note":"完成信号来源（当前只有 `predeclared`；仅交接时已预声明 final_signal 出现）"},{"field":"abstain_reason","exposed":"abstain_reason","bridgeKey":"abstainReasonMaxChars","producer":21,"engine":21,"bridge":21,"note":"弃权原因闭集（`PILOT_ABSTAIN_REASONS`；仅对应现场出现）"},{"field":"unblock_actions","exposed":"unblock_actions","bridgeKey":"unblockActionsMaxItems","producer":3,"engine":3,"bridge":3,"note":"结构化解锁动作条数（≤3；与 what_would_unblock 并存）"},{"field":"unblock_actions[].cmd","exposed":"unblock_actions","bridgeKey":"unblockActionCmdMaxChars","producer":20,"engine":20,"bridge":20,"note":"指令闭集（字符）"},{"field":"unblock_actions[].args","exposed":"unblock_actions","bridgeKey":"unblockActionArgsMaxChars","producer":200,"engine":200,"bridge":200,"note":"args 值占位（字符；不发明值）"},{"field":"unblock_actions[].args.keys","exposed":"unblock_actions","producer":1,"engine":1,"bridge":1,"note":"args 键数上界（`value` 为 1 键；`finish` 为 0 键）"},{"field":"policy_refused","exposed":"policy_refused","producer":3,"engine":3,"bridge":3,"note":"策略拒绝三键（key/requested/effective；仅拒绝事实出现）"},{"field":"policy_refused.key","exposed":"policy_refused","bridgeKey":"policyRefusedKeyMaxChars","producer":40,"engine":40,"bridge":40,"note":"命中的危险模式词面（字符）"},{"field":"policy_refused.requested","exposed":"policy_refused","bridgeKey":"policyRefusedRequestedMaxChars","producer":200,"engine":200,"bridge":200,"note":"请求原文（op target；字符）"},{"field":"policy_refused.effective","exposed":"policy_refused","bridgeKey":"policyRefusedEffectiveMaxChars","producer":20,"engine":20,"bridge":20,"note":"实际处置（闭集 `denied`）"},{"field":"precondition_named","exposed":"precondition_named","producer":2,"engine":2,"bridge":2,"note":"命名前置条件两键（name/evidence）"},{"field":"precondition_named.name","exposed":"precondition_named","bridgeKey":"preconditionNameMaxChars","producer":20,"engine":20,"bridge":20,"note":"闭集 `all-forbidden|modal-blocking`"},{"field":"precondition_named.evidence","exposed":"precondition_named","bridgeKey":"preconditionEvidenceMaxChars","producer":200,"engine":200,"bridge":200,"note":"有界现场证据（字符）"},{"field":"weak_picks","exposed":"weak_picks","bridgeKey":"weakPicksMax","producer":6,"engine":6,"bridge":6,"note":"低置信票条数"},{"field":"weak_picks[].target","exposed":"weak_picks","bridgeKey":"weakPickTargetMaxChars","producer":40,"engine":120,"bridge":120,"note":"票面目标文本（字符）"},{"field":"weak_picks[].picked_by","exposed":"weak_picks","bridgeKey":"weakPickPickedByMaxChars","producer":null,"engine":null,"bridge":20,"note":"票来源（闭集 `rule|model`，桥面只做有界化）"}],"rules":[{"id":"step_id","kind":"raw","source":"step_id","check":"number","engineAlways":true},{"id":"stop_code","kind":"raw","source":"stop_code","check":"string","engineAlways":true},{"id":"stop_reason","kind":"clip","source":"stop_reason","capRow":"stop_reason","engineRawWhenDefined":true},{"id":"route_kind","kind":"clip","source":"route_kind","capRow":"route_kind","engineRawWhenDefined":true},{"id":"blocked_before_action","kind":"raw","source":"blocked_before_action","check":"true"},{"id":"wall","kind":"wall","source":"wall","capRows":{"host":"wall[].host","path":"wall[].path"}},{"id":"from_url","kind":"clip","source":"from_url","capRow":"from_url","enginePlusEllipsis":true},{"id":"frames_excluded","kind":"frames","source":"frames_excluded","capRows":{"count":"frames_excluded","origin":"frames_excluded[].origin"}},{"id":"low_confidence_kind","kind":"clip","source":"low_confidence_kind","capRow":"low_confidence_kind","engineRawWhenDefined":true},{"id":"nav_error","kind":"clip","source":"nav_error","capRow":"nav_error"},{"id":"off_envelope","kind":"clip","source":"off_envelope","capRow":"off_envelope"},{"id":"model_abstain","kind":"fixedObject","source":"model_abstain","fields":["pool_size","asks"],"bridgeRequire":"numbers"},{"id":"top_k","kind":"topK","source":"top_k","capRows":{"count":"top_k","ref":"top_k[].ref","label":"top_k[].label"}},{"id":"observation","kind":"fixedObject","source":"observation","fields":["pool_size","forbidden","empty_labels"],"bridgeRequire":"numbers"},{"id":"expect_url","kind":"clip","source":"expect_url","capRow":"expect_url"},{"id":"needs_value","kind":"needsValue","source":"needs_value","capRow":"needs_value[]","countRow":"needs_value"},{"id":"resume_hint","kind":"resumeHint","source":"resume_hint","capRow":"resume_hint[].hint","countRow":"resume_hint"},{"id":"liftedFacts","kind":"liftedFacts","source":"liftedFacts","capRows":{"ledger":"ledger","forbidden":"forbidden","pool_window":"pool_window"}},{"id":"goal_digest","kind":"clip","source":"goal_digest","capRow":"goal_digest","engineAlways":true},{"id":"url","kind":"clip","source":"url","capRow":"url","engineAlways":true},{"id":"final_signal","kind":"finalSignal","source":"final_signal","capRow":"final_signal"},{"id":"signal_source","kind":"clip","source":"signal_source","capRow":"signal_source","engineCoerceDefined":true},{"id":"policy_refused","kind":"policyRefused","source":"policy_refused","capRows":{"key":"policy_refused.key","requested":"policy_refused.requested"}},{"id":"precondition_named","kind":"preconditionNamed","source":"precondition_named","capRows":{"name":"precondition_named.name","evidence":"precondition_named.evidence"}},{"id":"abstain_reason","kind":"clip","source":"abstain_reason","capRow":"abstain_reason","engineCoerceDefined":true},{"id":"resume_actions","kind":"resumeActions","source":"resume_actions","capRows":{"count":"resume_actions","hint":"resume_actions[].args.hint"}},{"id":"unblock_actions","kind":"unblockActions","source":"unblock_actions","capRows":{"count":"unblock_actions","cmd":"unblock_actions[].cmd","arg":"unblock_actions[].args"}},{"id":"weak_picks","kind":"weakPicks","source":"weak_picks","capRows":{"count":"weak_picks","target":"weak_picks[].target","picked_by":"weak_picks[].picked_by"}},{"id":"why_stuck","kind":"whyStuck","source":"why_stuck","targetByFace":{"engine":"why_stuck","bridge":"summary"},"capRows":{"summary":"why_stuck.summary","evidence":"why_stuck.evidence","keys":"why_stuck.evidence.keys"}},{"id":"what_would_unblock","kind":"stringArray","source":"what_would_unblock","capRows":{"count":"what_would_unblock","item":"what_would_unblock[]"}},{"id":"evidence_refs","kind":"evidenceRefs","source":"evidence_refs","fields":["screenshot","dom","pool_snapshot","observe"],"capRow":"evidence_refs[]"}],"engineOrder":["stop_code","low_confidence_kind","nav_error","off_envelope","model_abstain","top_k","observation","expect_url","needs_value","resume_hint","frames_excluded","step_id","goal_digest","why_stuck","what_would_unblock","evidence_refs","url","final_signal","signal_source","policy_refused","precondition_named","abstain_reason","stop_reason","route_kind","blocked_before_action","wall","from_url","resume_actions","unblock_actions","weak_picks","liftedFacts"],"bridgeOrder":["step_id","stop_code","resume_actions","stop_reason","route_kind","blocked_before_action","wall","from_url","frames_excluded","low_confidence_kind","nav_error","off_envelope","model_abstain","top_k","observation","expect_url","needs_value","resume_hint","liftedFacts","goal_digest","url","final_signal","signal_source","policy_refused","abstain_reason","unblock_actions","precondition_named","weak_picks","why_stuck","what_would_unblock","evidence_refs"],"unjudgedWarning":"本段未声明 final_signal / expect_arrival：无法裁决完成（完成只认信号；声明 final_signal 后 finish 验信号才会 pass）","unjudgedSeparator":" — "},"after":{"caps":{"bridgeKey":"after","fields":["url","counts","truncated","title","settled","region_text","admitted","read","extract"],"titleMaxChars":200,"regionTextMaxChars":450,"admittedMaxItems":5,"admittedLabelMaxChars":40,"admittedHintMaxChars":200,"settledFields":["settled","waited_ms","mutations"],"readValueMaxChars":2000,"readSelectorMaxChars":300,"readAttrMaxChars":100,"extractMaxRows":20,"extractCellMaxChars":2000,"extractMaxChars":12000,"postCodeMaxChars":64,"postReasonMaxChars":1000,"note":"act 后的有界回读：url/counts/truncated 与既有形状逐字节一致；post:true 才追加 settled（仅 click/check，执行器稳定门实测）、region_text（主 frame，≤450）与 admitted（≤5 条 {label,hint}；hint 可照抄，ref 永不作动作地址），title 也只在 post:true 截断到 200——缺省 post 的形状与旧值不变；post:{read|extract} 才追加 after.read（读值 ≤2000、selector ≤300、attr ≤100；零命中 = ok:false, code:matched_zero）与 after.extract（≤20 行、每格 ≤2000、整块 ≤12000 字符；超限带 rows_truncated/cells_truncated），子块失败只体现在 after.read.ok:false / after.extract.ok:false，不翻转动作 ok"},"rules":[{"id":"url","kind":"raw","source":"url","check":"string"},{"id":"counts","kind":"raw","source":"counts","check":"object"},{"id":"truncated","kind":"raw","source":"truncated","check":"boolean"},{"id":"title","kind":"afterTitle","source":"title"},{"id":"settled","kind":"afterSettled","source":"settled"},{"id":"region_text","kind":"afterRegion","source":"region_text"},{"id":"admitted","kind":"afterAdmitted","sourceByFace":{"engine":"elements","bridge":"admitted"}},{"id":"read","kind":"afterRead","source":"read"},{"id":"extract","kind":"afterExtract","source":"extract"}],"order":["url","counts","truncated","title","settled","region_text","admitted","read","extract"]}};
