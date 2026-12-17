/**
 * 生成物（勿手改）：由 tools/session-contract-gen.ts 从 src/support/session-contract.ts 生成。
 * 重新生成：node --experimental-strip-types tools/session-contract-gen.ts --write
 * 校验：node --experimental-strip-types tools/session-contract-gen.ts --check
 *
 * 桥包自带 tsconfig（rootDir=src）不能 import 仓库 src，所以会话协议闭集与数值界以常量投影
 * 到这里；引擎契约（src/app/session-runtime-contract.ts）与表的一致性由生成器交叉校验。
 */

/** 桥工具 op 闭集（桥序；工具 schema enum 与 op 校验共用）。 */
export const BRIDGE_SESSION_OPS = ["open", "goto", "observe", "explore", "act", "read", "extract", "signal", "wait_for", "snapshot", "tab", "drive", "drive_command", "drive_status", "drive_close", "close", "list"] as const;

/** 桥工具 op。 */
export type BridgeSessionOp = (typeof BRIDGE_SESSION_OPS)[number];

/** 桥 op → 引擎请求线 type（`list` 是桥本地 op，不在映射里）。 */
export const BRIDGE_OP_ENGINE_TYPE = {
  open: "open",
  goto: "goto",
  observe: "observe",
  explore: "explore",
  act: "act",
  read: "read",
  extract: "extract",
  signal: "signal",
  wait_for: "waitFor",
  snapshot: "snapshot",
  tab: "tab",
  drive: "drive",
  drive_command: "driveCommand",
  drive_status: "driveStatus",
  drive_close: "driveClose",
  close: "close",
} as const;

/** act op 闭集。 */
export const BRIDGE_ACT_OPS = ["click", "check", "fill", "select", "hover", "scroll", "set_range"] as const;

/** act op。 */
export type BridgeActOp = (typeof BRIDGE_ACT_OPS)[number];

/** drive 的驾驶者闭集。 */
export const BRIDGE_DRIVE_DRIVERS = ["model", "agent"] as const;

/** drive 驾驶者。 */
export type BridgeDriveDriver = (typeof BRIDGE_DRIVE_DRIVERS)[number];

/** drive_command 的兜底指令闭集。 */
export const BRIDGE_DRIVE_COMMANDS = ["resume", "continue", "redirect", "finish", "abort", "answer"] as const;

/** 兜底指令。 */
export type BridgeDriveCommand = (typeof BRIDGE_DRIVE_COMMANDS)[number];

/** tab op 的动作闭集。 */
export const BRIDGE_TAB_ACTIONS = ["list", "switch"] as const;

/** tab 动作。 */
export type BridgeTabAction = (typeof BRIDGE_TAB_ACTIONS)[number];

/** open 的有头窗口尺寸闭集。 */
export const BRIDGE_WINDOW_MODES = ["maximized", "fullscreen"] as const;

/** 有头窗口尺寸。 */
export type BridgeWindowMode = (typeof BRIDGE_WINDOW_MODES)[number];

/** act 的歧义策略闭集。 */
export const BRIDGE_AMBIGUITY_MODES = ["fail", "act"] as const;

/** 歧义策略。 */
export type BridgeAmbiguousMode = (typeof BRIDGE_AMBIGUITY_MODES)[number];

/** act scroll 的 `to` 闭集。 */
export const BRIDGE_SCROLL_TARGETS = ["bottom", "top", "page"] as const;

/** scroll 目标。 */
export type BridgeScrollTarget = (typeof BRIDGE_SCROLL_TARGETS)[number];

/** read 的 `what` 闭集。 */
export const BRIDGE_READ_WHATS = ["text", "value", "count", "attr"] as const;

/** read 读取面。 */
export type BridgeReadWhat = (typeof BRIDGE_READ_WHATS)[number];

/** drive 请求的形状边界（max_steps / conf_floor / note）。 */
export const BRIDGE_DRIVE_LIMITS = {
  maxStepsMin: 1,
  maxStepsMax: 200,
  confFloorMin: 0,
  confFloorMax: 1,
  noteMaxChars: 300,
} as const;

/** 会话 idle TTL 的全部边界（缺省 / 显式下界 / CLI / 孤儿兜底 / 部署配置）。 */
export const BRIDGE_SESSION_IDLE = {
  defaultMs: 300000,
  minExplicitMs: 1000,
  engineCliMinMs: 0,
  engineCliMaxMs: 86400000,
  orphanDefaultMs: 600000,
  orphanFactor: 2,
  orphanCapMs: 86400000,
  configMinMs: 1000,
  configMaxMs: 3600000,
} as const;

/** 在册会话上限与部署配置 `maxSessions` 接受区间。 */
export const BRIDGE_SESSION_CONCURRENCY = {
  defaultMaxSessions: 2,
  configMinSessions: 1,
  configMaxSessions: 8,
} as const;

/** idle reaper 与 `wait_for` poll window（读超时已移除：超时只表示真故障）。 */
export const BRIDGE_SESSION_TIMEOUTS = {
  reaperDefaultMs: 5000,
  reaperFloorMs: 50,
  waitMinMs: 0,
  waitMaxMs: 540000,
  waitDefaultMs: 15000,
} as const;

/** 引擎 stdio 静默看门狗（真故障判定，不是预算）。 */
export const BRIDGE_SESSION_WATCHDOG = {
  engineSilentMs: 600000,
  floorMs: 2000,
} as const;

/** 交接块桥面 cap（`bridge` 列；字段×各层全表见 src/support/session-contract.ts 的 SESSION_HANDOFF_CAP_TABLE）。 */
export const BRIDGE_HANDOFF_CAPS = {
  stopReasonMaxChars: 32,
  routeKindMaxChars: 32,
  wallHostMaxChars: 120,
  wallPathMaxChars: 200,
  fromUrlMaxChars: 400,
  lowConfidenceKindMaxChars: 32,
  navErrorMaxChars: 300,
  offEnvelopeMaxChars: 300,
  expectUrlMaxChars: 300,
  needsValueItemMaxChars: 300,
  resumeHintMaxChars: 300,
  resumeActionHintMaxChars: 300,
  framesExcludedMaxItems: 8,
  frameExcludedOriginMaxChars: 120,
  goalDigestMaxChars: 300,
  summaryMaxChars: 300,
  unblockMaxItems: 3,
  unblockItemMaxChars: 200,
  urlMaxChars: 300,
  finalSignalMaxChars: 200,
  signalSourceMaxChars: 20,
  abstainReasonMaxChars: 21,
  unblockActionsMaxItems: 3,
  unblockActionCmdMaxChars: 20,
  unblockActionArgsMaxChars: 200,
  policyRefusedKeyMaxChars: 40,
  policyRefusedRequestedMaxChars: 200,
  policyRefusedEffectiveMaxChars: 20,
  preconditionNameMaxChars: 20,
  preconditionEvidenceMaxChars: 200,
  weakPicksMax: 6,
  weakPickTargetMaxChars: 120,
  weakPickPickedByMaxChars: 20,
} as const;

/** after 证据块白名单（引擎给了才出现）。 */
export const BRIDGE_EVIDENCE_AFTER_FIELDS = ["url", "counts", "truncated", "title", "settled", "region_text", "admitted", "read", "extract"] as const;

/** after 证据块 settledFields 的闭集。 */
export const BRIDGE_EVIDENCE_AFTER_SETTLEDFIELDS = ["settled", "waited_ms", "mutations"] as const;

/** after 证据块的字段 cap（白名单见 BRIDGE_EVIDENCE_AFTER_FIELDS）。 */
export const BRIDGE_EVIDENCE_AFTER_CAPS = {
  titleMaxChars: 200,
  regionTextMaxChars: 450,
  admittedMaxItems: 5,
  admittedLabelMaxChars: 40,
  admittedHintMaxChars: 200,
  readValueMaxChars: 2000,
  readSelectorMaxChars: 300,
  readAttrMaxChars: 100,
  extractMaxRows: 20,
  extractCellMaxChars: 2000,
  extractMaxChars: 12000,
  postCodeMaxChars: 64,
  postReasonMaxChars: 1000,
} as const;

/** consult 证据块白名单（引擎给了才出现）。 */
export const BRIDGE_EVIDENCE_CONSULT_FIELDS = ["id", "kind", "question_digest", "answer_set", "deadline_ms", "evidence"] as const;

/** consult 证据块的字段 cap（白名单见 BRIDGE_EVIDENCE_CONSULT_FIELDS）。 */
export const BRIDGE_EVIDENCE_CONSULT_CAPS = {
  idMaxChars: 120,
  questionDigestMaxChars: 200,
  evidenceMaxChars: 200,
  answerSetMaxItems: 4,
} as const;

/** scroll 证据块白名单（引擎给了才出现）。 */
export const BRIDGE_EVIDENCE_SCROLL_FIELDS = ["moved", "delta", "scroll", "strategy", "at_bottom", "scroll_target", "scroll_target_source", "ambiguous_candidates", "container"] as const;

/** scroll 证据块的字段 cap（白名单见 BRIDGE_EVIDENCE_SCROLL_FIELDS）。 */
export const BRIDGE_EVIDENCE_SCROLL_CAPS = {
  scrollTargetMaxChars: 300,
  containerMaxChars: 120,
} as const;

/** range 证据块白名单（引擎给了才出现）。 */
export const BRIDGE_EVIDENCE_RANGE_FIELDS = ["applied", "accurate", "strategy", "achieved", "requested", "target_value", "clamped_from", "snapped_to", "handles", "handle_index", "peers", "row_index", "valuetext", "probe"] as const;

/** ambiguity 证据块白名单（引擎给了才出现）。 */
export const BRIDGE_EVIDENCE_AMBIGUITY_FIELDS = ["ambiguous", "matched_others", "hint_kind", "hint_tier", "hint_suspicious"] as const;

/** ambiguity 证据块的字段 cap（白名单见 BRIDGE_EVIDENCE_AMBIGUITY_FIELDS）。 */
export const BRIDGE_EVIDENCE_AMBIGUITY_CAPS = {
  matchedOthersMax: 3,
  labelMaxChars: 40,
  frameOriginMaxChars: 60,
  frameOriginEngineMaxChars: 120,
} as const;

/** miss 证据块白名单（引擎给了才出现）。 */
export const BRIDGE_EVIDENCE_MISS_FIELDS = ["target", "pool_size", "hint_shape", "hint_len", "settle_timed_out", "settle_waited_ms", "rescan", "candidates", "near", "rejected", "shape_problem"] as const;

/** miss 证据块 shapeProblemKinds 的闭集。 */
export const BRIDGE_EVIDENCE_MISS_SHAPEPROBLEMKINDS = ["tag-plus-text", "role-word-plus-text", "selector-syntax", "css-attr-operator"] as const;

/** miss 证据块的字段 cap（白名单见 BRIDGE_EVIDENCE_MISS_FIELDS）。 */
export const BRIDGE_EVIDENCE_MISS_CAPS = {
  candidatesMax: 3,
  nearMax: 3,
  rejectedMax: 2,
  refMaxChars: 16,
  tagMaxChars: 16,
  labelMaxChars: 40,
  whyMaxChars: 40,
  hintShapeMaxChars: 32,
} as const;

/** wide 证据块白名单（引擎给了才出现）。 */
export const BRIDGE_EVIDENCE_WIDE_FIELDS = ["candidates", "window", "pool_size"] as const;

/** wide 证据块的字段 cap（白名单见 BRIDGE_EVIDENCE_WIDE_FIELDS）。 */
export const BRIDGE_EVIDENCE_WIDE_CAPS = {
  candidatesMax: 40,
  tagMaxChars: 16,
  labelMaxChars: 40,
  hintMaxChars: 200,
} as const;

/** started 证据块白名单（引擎给了才出现）。 */
export const BRIDGE_EVIDENCE_STARTED_FIELDS = ["ok", "attached", "url", "out_dir", "expect_url", "frames_excluded", "code", "reason"] as const;

/** started 证据块的字段 cap（白名单见 BRIDGE_EVIDENCE_STARTED_FIELDS）。 */
export const BRIDGE_EVIDENCE_STARTED_CAPS = {
  urlMaxChars: 300,
  outDirMaxChars: 300,
  expectUrlMaxChars: 300,
  codeMaxChars: 120,
  reasonMaxChars: 300,
} as const;

/** summary 证据块白名单（引擎给了才出现）。 */
export const BRIDGE_EVIDENCE_SUMMARY_FIELDS = ["ok", "verified", "proof", "degraded", "effective_policy", "retries", "abstains", "precondition_named", "supervision", "pilot", "attached", "driver", "stop_code", "aborted", "steps", "max_steps", "conf_floor", "model_asks", "rule_picks", "model_picks", "handoffs", "fallbacks", "failed_asks", "cache", "url", "out_dir", "expect_url", "code", "reason", "last_error", "intent"] as const;

/** summary 证据块的字段 cap（白名单见 BRIDGE_EVIDENCE_SUMMARY_FIELDS）。 */
export const BRIDGE_EVIDENCE_SUMMARY_CAPS = {
  driverMaxChars: 60,
  proofMaxChars: 20,
  degradedReasonMaxChars: 40,
  degradedScopeMaxChars: 20,
  supervisionMaxChars: 20,
  stopCodeMaxChars: 60,
  effectivePolicyMaxChars: 500,
  urlMaxChars: 300,
  outDirMaxChars: 300,
  expectUrlMaxChars: 300,
  codeMaxChars: 120,
  reasonMaxChars: 300,
  lastErrorMaxChars: 300,
  intentMaxItems: 8,
  intentKeyMaxChars: 40,
  intentRequestedMaxChars: 80,
  intentObservedMaxChars: 80,
  intentReasonMaxChars: 40,
  cacheKeys: 2,
} as const;

/** readiness 证据块白名单（引擎给了才出现）。 */
export const BRIDGE_EVIDENCE_READINESS_FIELDS = ["document_state", "elements", "verdict", "pool_verdict", "evidence", "hint"] as const;

/** readiness 证据块 documentStates 的闭集。 */
export const BRIDGE_EVIDENCE_READINESS_DOCUMENTSTATES = ["loading", "interactive", "complete", "unknown"] as const;

/** readiness 证据块 verdicts 的闭集。 */
export const BRIDGE_EVIDENCE_READINESS_VERDICTS = ["loading", "empty"] as const;

/** readiness 证据块 poolVerdicts 的闭集。 */
export const BRIDGE_EVIDENCE_READINESS_POOLVERDICTS = ["navigating", "not_ready", "ready", "ready_empty"] as const;

/** readiness 证据块 settleSensors 的闭集。 */
export const BRIDGE_EVIDENCE_READINESS_SETTLESENSORS = ["unavailable"] as const;

/** readiness 证据块的字段 cap（白名单见 BRIDGE_EVIDENCE_READINESS_FIELDS）。 */
export const BRIDGE_EVIDENCE_READINESS_CAPS = {
  hintMaxChars: 200,
} as const;

/** environment 证据块白名单（引擎给了才出现）。 */
export const BRIDGE_EVIDENCE_ENVIRONMENT_FIELDS = ["builtins_clobbered", "probed", "source"] as const;

/** environment 证据块 sources 的闭集。 */
export const BRIDGE_EVIDENCE_ENVIRONMENT_SOURCES = ["snapshot", "global", "none"] as const;

/** environment 证据块的字段 cap（白名单见 BRIDGE_EVIDENCE_ENVIRONMENT_FIELDS）。 */
export const BRIDGE_EVIDENCE_ENVIRONMENT_CAPS = {
  clobberedMaxItems: 20,
  clobberedNameMaxChars: 32,
} as const;

/** attention 证据块白名单（引擎给了才出现）。 */
export const BRIDGE_EVIDENCE_ATTENTION_FIELDS = ["kind", "frame_failures"] as const;

/** attention 证据块 kinds 的闭集。 */
export const BRIDGE_EVIDENCE_ATTENTION_KINDS = ["transport_failed", "page_builtins_clobbered"] as const;

/** attention 证据块的字段 cap（白名单见 BRIDGE_EVIDENCE_ATTENTION_FIELDS）。 */
export const BRIDGE_EVIDENCE_ATTENTION_CAPS = {
  frameFailuresMax: 6,
  frameMax: 10000,
  passMaxChars: 32,
  errorNameMaxChars: 64,
  messageHeadMaxChars: 120,
} as const;

/** explore 证据块白名单（引擎给了才出现）。 */
export const BRIDGE_EVIDENCE_EXPLORE_FIELDS = ["url", "page_route", "wall", "pool", "candidates", "candidates_total", "truncated", "suggested", "frames_excluded", "final_signal_held", "repeat", "digest", "next", "attention"] as const;

/** explore 证据块 optional 的闭集。 */
export const BRIDGE_EVIDENCE_EXPLORE_OPTIONAL = ["wall", "frames_excluded", "final_signal_held", "attention"] as const;

/** explore 证据块 pageRoutes 的闭集。 */
export const BRIDGE_EVIDENCE_EXPLORE_PAGEROUTES = ["on-route", "account-wall"] as const;

/** explore 证据块 routeClasses 的闭集。 */
export const BRIDGE_EVIDENCE_EXPLORE_ROUTECLASSES = ["on-route", "off-site", "account-wall", "unknown"] as const;

/** explore 证据块的字段 cap（白名单见 BRIDGE_EVIDENCE_EXPLORE_FIELDS）。 */
export const BRIDGE_EVIDENCE_EXPLORE_CAPS = {
  urlMaxChars: 300,
  candidatesMaxItems: 12,
  refMaxChars: 24,
  tagMaxChars: 16,
  labelMaxChars: 40,
  roleMaxChars: 20,
  hrefMaxChars: 160,
  hintsPerCandidate: 2,
  hintMaxChars: 200,
  digestMaxChars: 16,
  nextMaxItems: 3,
  nextMaxChars: 300,
  wallHostMaxChars: 120,
  wallPathMaxChars: 200,
  framesExcludedMaxItems: 6,
  frameExcludedOriginMaxChars: 120,
} as const;
