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
