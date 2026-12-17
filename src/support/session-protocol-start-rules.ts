/**
 * 会话协议规格的公共 reason 模板与启动/观察/基础 op 规则构建器（L0 数据辅助）。
 *
 * 由 `session-protocol.ts` 按 op 族拆出（保持 `SESSION_PROTOCOL` 顶层导出/入口不变），
 * 供主规格与启动选项组合使用。
 */
import {
  SESSION_BRIDGE_OPS,
  SESSION_BRIDGE_ONLY_OPS,
  SESSION_OBSERVE_LIMITS,
  SESSION_OPEN_LIMITS,
  SESSION_OP_ENGINE_TYPE,
  SESSION_TAB_MATCH_KEYS,
} from "./session-contract.ts";
import type { ProtocolOpSpec } from "./session-protocol-interpreter-model.ts";
import { OPEN_GOAL_REASON, engineOpenGoalRule, openDriveWithoutGoalRule } from "./session-protocol-open.ts";
import { bridgeOpenDrivePassRules, engineOpenDrivePassRules } from "./session-protocol-drive.ts";

const TAB_MATCH_TEXT = SESSION_TAB_MATCH_KEYS.join(", ");

/** 两面共享字段的 reason 模板（引擎规范字段路径；引擎/桥同用一份常量，保证 byte 相同）。 */
export const READ_WHAT_REASON = "read.what must be one of {allowed} (got {got})";
export const READ_SELECTOR_REASON = "read needs a non-empty selector string";
export const READ_ATTR_REASON = "read.what='attr' needs a non-empty attr string";
export const EXTRACT_ROWS_REASON = "extract needs a non-empty rows CSS selector string";
export const EXTRACT_FIELDS_REASON = "extract needs a non-empty fields object {name: css | \".\" | \"@attr\" | \"@self\"}";
export const EXTRACT_OFFSET_REASON = "extract.offset must be an integer in [0, 10000] (got {got})";
export const EXTRACT_WAIT_SETTLED_REASON = "extract.waitSettled must be a boolean (got {got})";
export const TAB_ACTION_REASON = "tab.action must be one of {allowed} (got {got})";
export const TAB_MATCH_OBJECT_REASON = "ctx.switchTab: match must be an object like { index } | { urlContains } | { titleContains }";
export const TAB_MATCH_UNKNOWN_KEYS_REASON = `ctx.switchTab: unknown match key(s) {unknownKeys} (allowed: ${TAB_MATCH_TEXT})`;
export const TAB_MATCH_INDEX_REASON = "ctx.switchTab: match.index must be a 0-based integer (got {got})";
export const TAB_MATCH_URLCONTAINS_REASON = "ctx.switchTab: match.urlContains must be a non-empty string (got {got})";
export const TAB_MATCH_TITLECONTAINS_REASON = "ctx.switchTab: match.titleContains must be a non-empty string (got {got})";
const OPEN_MISSING_URL_REASON = "open needs a non-empty url string";
const GOTO_MISSING_URL_REASON = "goto needs a non-empty url string";
/**
 * signal / waitFor 的非对象（或缺失）signal：与引擎委托 `signalProblemText(["signal: signal
 * must be an object"], "json")` 逐字节一致（`session-contract-gen` 有交叉校验，防文案漂移）。
 */
export const SIGNAL_OBJECT_REASON = "signal: signal must be an object；合法写法：{ url_contains: \"page2\" } / { css_exists: \"#main\" } / { css_exists_text: [\"#h1\", \"Saved\"] } / { css_value_equals: [\"#i\", \"0\"] } / { manual: true }；组合算子：{ all_of: [ {…}, … ] } / { any_of: [ {…}, … ] } / { not: {…} }（not 收单个对象）";
export const SIGNAL_OBJECT_DETAILS = { problems: ["signal: signal must be an object"] };

const bridgeOnly = new Set<string>(SESSION_BRIDGE_ONLY_OPS);
export const bridgeOpEngineType: Record<string, string> = {};
for (const op of SESSION_BRIDGE_OPS) {
  if (bridgeOnly.has(op)) continue;
  bridgeOpEngineType[op] = (SESSION_OP_ENGINE_TYPE as Readonly<Record<string, string>>)[op] ?? op;
}

export const engineOpenRules = (prefix: "open" | "goto"): ProtocolOpSpec => ({
  kind: "request",
  fieldPrefix: prefix,
  unknown: prefix === "open" ? "ignore" : "deferred",
  rules: [
    {
      field: "url",
      kind: "string",
      required: true,
      nonEmpty: true,
      reason: "{op} needs a non-empty url string",
    },
    {
      field: "timeoutMs",
      kind: "clampInt",
      coerceNumberString: true,
      min: SESSION_OPEN_LIMITS.timeoutMsMin,
      max: SESSION_OPEN_LIMITS.timeoutMsMax,
    },
    ...(prefix === "open"
      ? [engineOpenGoalRule, ...engineOpenDrivePassRules, openDriveWithoutGoalRule]
      : []),
  ],
});

export const engineObserveSpec: ProtocolOpSpec = {
  kind: "request", fieldPrefix: "observe", unknown: "deferred",
  collectProblems: true,
  rules: [
    {
      field: "max",
      kind: "integer",
      min: 1,
      max: SESSION_OBSERVE_LIMITS.hardMax,
      default: SESSION_OBSERVE_LIMITS.engineDefaultMax,
      problem: true,
      reason: "ctx.observe: opts.max must be an integer {min}..{max} (got {got})",
    },
    {
      field: "selector",
      kind: "string",
      nonEmpty: true,
      nullAsAbsent: true,
      problem: true,
      reason: "ctx.observe: opts.selector must be a non-empty CSS string (got {got})",
    },
    {
      field: "includeHidden",
      kind: "boolean",
      default: false,
      problem: true,
      reason: "ctx.observe: opts.includeHidden must be a boolean (got {got})",
    },
    {
      field: "includeFrames",
      kind: "boolean",
      default: true,
      problem: true,
      reason: "ctx.observe: opts.includeFrames must be a boolean (got {got})",
    },
    {
      field: "includeStructure",
      kind: "boolean",
      default: false,
      problem: true,
      reason: "ctx.observe: opts.includeStructure must be a boolean (got {got})",
    },
  ],
};

export const bridgeOpenRules: ProtocolOpSpec = {
  kind: "open", fieldPrefix: "open", unknown: "ignore",
  startOptions: true,
  rules: [
    { field: "url", kind: "string", required: true, nonEmpty: true, reason: OPEN_MISSING_URL_REASON },
    {
      field: "goal",
      kind: "string",
      nonEmpty: true,
      reason: OPEN_GOAL_REASON,
    },
    openDriveWithoutGoalRule,
    {
      field: "url",
      kind: "httpUrl",
      required: true,
      emptyReason: OPEN_MISSING_URL_REASON,
      notHttpReason: "open needs an http(s) url (relative checkout paths are not allowed through the bridge)",
      invalidReason: "open url {got} is not a valid URL",
    },
    { field: "record", kind: "booleanNotFalse", default: true },
    ...bridgeOpenDrivePassRules,
  ],
};

export const bridgeGotoRules: ProtocolOpSpec = {
  kind: "forward", fieldPrefix: "goto", unknown: "deferred",
  rules: [
    {
      field: "url",
      kind: "httpUrl",
      required: true,
      reason: GOTO_MISSING_URL_REASON,
      emptyReason: GOTO_MISSING_URL_REASON,
      notHttpReason: "open needs an http(s) url (relative checkout paths are not allowed through the bridge)",
      invalidReason: "open url {got} is not a valid URL",
      wire: true,
    },
  ],
};

export const bridgeObserveRules: ProtocolOpSpec = {
  kind: "forward", fieldPrefix: "observe", unknown: "deferred",
  rules: [
    {
      field: "format",
      kind: "enum",
      values: ["rows", "tree"],
      default: "rows",
      nullAsAbsent: true,
      reason: "observe format must be one of rows | tree (got {got})",
    },
    {
      field: "max",
      kind: "integer",
      min: 1,
      max: SESSION_OBSERVE_LIMITS.hardMax,
      default: SESSION_OBSERVE_LIMITS.bridgeDefaultMax,
      reason: "ctx.observe: opts.max must be an integer {min}..{max} (got {got})",
      wire: true,
    },
    { field: "selector", kind: "pass", wire: "when-present" },
    { field: "includeHidden", raw: "include_hidden", kind: "pass", wire: "when-present" },
    { field: "includeStructure", raw: "include_structure", kind: "pass", wire: "when-present" },
  ],
};

export const bridgeInitRules: ProtocolOpSpec = { kind: "list", unknown: "deferred", rules: [] };
export const bridgeCloseRules: ProtocolOpSpec = { kind: "forward", unknown: "deferred", rules: [] };
