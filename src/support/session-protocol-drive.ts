/**
 * 会话协议的 **drive 族**规格（drive / driveCommand / driveStatus / driveClose + open{goal} 的 drive 字段透传）。
 *
 * L0 数据；结构与解释器在 session-protocol-interpreter.ts。按 op 族与 act 族分模块承载。
 * 委托校验器由引擎 adapter 注入（ENGINE_DRIVE_DELEGATES）；桥只做协议层类型检查并转发。
 */
import {
  SESSION_DRIVE_COMMANDS,
  SESSION_DRIVE_DRIVERS,
  SESSION_DRIVE_LIMITS,
} from "./session-contract.ts";
import type { ProtocolOpSpec, ProtocolRule } from "./session-protocol-interpreter-model.ts";

export const ENGINE_DRIVE_DELEGATES = [
  "drive.intent",
  "drive.policy",
  "drive.row_facts",
  "drive.expect_arrival",
] as const;

const DRIVE_MAX_STEPS_MIN = SESSION_DRIVE_LIMITS.maxStepsMin;
const DRIVE_MAX_STEPS_MAX = SESSION_DRIVE_LIMITS.maxStepsMax;
const DRIVE_CONF_MIN = SESSION_DRIVE_LIMITS.confFloorMin;
const DRIVE_CONF_MAX = SESSION_DRIVE_LIMITS.confFloorMax;
const NOTE_MAX = SESSION_DRIVE_LIMITS.noteMaxChars;
const CONSULT_ID_MAX = SESSION_DRIVE_LIMITS.consultIdMaxChars;
const ANSWER_REASON_MAX = SESSION_DRIVE_LIMITS.answerReasonMaxChars;
const EXTEND_MIN = SESSION_DRIVE_LIMITS.extendStepsMin;
const EXTEND_MAX = SESSION_DRIVE_LIMITS.extendStepsMax;

const DRIVE_GOAL_REASON = "drive.goal must be a non-empty string when present";
const DRIVE_MAX_STEPS_REASON = `drive.max_steps must be an integer in [${DRIVE_MAX_STEPS_MIN}, ${DRIVE_MAX_STEPS_MAX}] (got {got})`;
const DRIVE_DRIVER_REASON = "drive.driver must be one of {allowed} (got {got})";
const DRIVE_CONF_FLOOR_REASON = `drive.conf_floor must be a number in [${DRIVE_CONF_MIN}, ${DRIVE_CONF_MAX}] (got {got})`;
const DRIVE_EXPECT_URL_REASON = "drive.expect_url must be a non-empty string when present";
const DRIVE_EXPECT_ARRIVAL_REASON = "drive.expect_arrival must be a non-empty string when present";
const DRIVE_FINAL_SIGNAL_REASON = "drive.final_signal must be a JSON object when present";
const DRIVE_INTENT_REASON = "drive.intent: intent must be an object";
const DRIVE_POLICY_REASON = "drive.policy must be a JSON object when present";
const DRIVE_ROW_FACTS_REASON = "row_facts must be a JSON object when present";
const DRIVE_SLOTS_REASON = "drive.slots must be a JSON object of slot name → string value";
const DRIVE_SLOTS_ENTRY_REASON = "drive.slots.{key} must be a string value";
const DCMD_CMD_REASON = "driveCommand.cmd must be one of {allowed} (got {got})";
const DCMD_SIGNAL_REASON = "driveCommand.signal must be a JSON object when present";
const DCMD_HINT_REASON = "driveCommand.hint must be a non-empty string when present";
const DCMD_TARGET_REASON = "driveCommand.target must be a non-empty string when present";
const DCMD_GOAL_REASON = "driveCommand.goal must be a non-empty string when present";
const DCMD_URL_REASON = "driveCommand.url must be a non-empty string when present";
const DCMD_NOTE_REASON = "driveCommand.note must be a non-empty string when present";
const DCMD_EXTEND_REASON = `driveCommand.extend_steps must be an integer ${EXTEND_MIN}..${EXTEND_MAX} (got {got})`;
const DCMD_ANSWER_REASON = "driveCommand.answer must be approve|reject";
const DCMD_CONSULT_REASON = "driveCommand.answer needs a non-empty consult_id";
const DCMD_ANSWER_REASON_REASON = "driveCommand.answer.reason must be a non-empty string ≤300 chars when present";
const DCMD_ANSWER_SCOPE_REASON = "driveCommand.answer is only accepted with cmd \"answer\"";
const DCMD_VALUE_REASON = "driveCommand.value must be a string or a JSON object of slot name → scalar";
const DCMD_CONSULT_TOO_LONG_REASON = "driveCommand.answer.consult_id must be ≤{max} chars";
const DCMD_NOTE_TOO_LONG_REASON = "driveCommand.note must be at most {max} characters (got {length})";

const whenCmdAnswer = { field: "cmd", equals: "answer" } as const;
const whenNotCmdAnswer = { field: "cmd", equals: "answer", negate: true } as const;

export const engineDriveSpec: ProtocolOpSpec = {
  kind: "request", fieldPrefix: "drive", unknown: "reject",
  unknownKeys: { allow: ["type", "id", "goal", "row_facts", "max_steps", "driver", "conf_floor", "expect_url", "expect_arrival", "final_signal", "intent", "policy", "slots"], allowed: ["type", "id", "goal", "row_facts", "max_steps", "driver", "conf_floor", "expect_url", "expect_arrival", "final_signal", "intent", "policy", "slots"], reason: "drive has unknown key {key}" },
  rules: [
    {
      field: "goal",
      kind: "string",
      nonEmpty: true,
      nullAsAbsent: true,
      trim: true,
      reason: DRIVE_GOAL_REASON,
    },
    { field: "row_facts", kind: "delegate", delegate: "drive.row_facts", delegateAbsent: "skip" },
    {
      field: "max_steps",
      kind: "integer",
      min: DRIVE_MAX_STEPS_MIN,
      max: DRIVE_MAX_STEPS_MAX,
      reason: DRIVE_MAX_STEPS_REASON,
    },
    {
      field: "driver",
      kind: "enum",
      values: SESSION_DRIVE_DRIVERS,
      reason: DRIVE_DRIVER_REASON,
    },
    {
      field: "conf_floor",
      kind: "number",
      min: DRIVE_CONF_MIN,
      max: DRIVE_CONF_MAX,
      reason: DRIVE_CONF_FLOOR_REASON,
    },
    {
      field: "expect_url",
      kind: "string",
      nonEmpty: true,
      reason: DRIVE_EXPECT_URL_REASON,
    },
    {
      field: "expect_arrival",
      kind: "delegate",
      delegate: "drive.expect_arrival",
      delegateAbsent: "skip",
      nullAsAbsent: true,
      validateOnly: true,
    },
    {
      field: "final_signal",
      kind: "object",
      nullAsAbsent: true,
      reason: DRIVE_FINAL_SIGNAL_REASON,
    },
    {
      field: "final_signal",
      kind: "delegate",
      delegate: "signal",
      delegateContext: "drive.final_signal",
      delegateAbsent: "skip",
      nullAsAbsent: true,
      validateOnly: true,
    },
    { field: "intent", kind: "delegate", delegate: "drive.intent", delegateAbsent: "skip", validateOnly: true },
    {
      field: "policy",
      kind: "delegate",
      delegate: "drive.policy",
      delegateAbsent: "skip",
      nullAsAbsent: true,
      validateOnly: true,
    },
    {
      field: "slots",
      kind: "stringMap",
      nullAsAbsent: true,
      reason: DRIVE_SLOTS_REASON,
      entryReason: DRIVE_SLOTS_ENTRY_REASON,
    },
  ],
};

export const bridgeDriveSpec: ProtocolOpSpec = {
  kind: "forward", fieldPrefix: "drive", unknown: "reject",
  unknownKeys: { allow: ["op", "session_id", "goal", "max_steps", "final_signal", "intent", "policy", "row_facts", "conf_floor", "expect_url", "expect_arrival", "driver", "slots"], allowed: ["op", "session_id", "goal", "max_steps", "final_signal", "intent", "policy", "row_facts", "conf_floor", "expect_url", "expect_arrival", "driver", "slots"], reason: "drive has unknown key {key}" },
  rules: [
    {
      field: "goal",
      kind: "string",
      nonEmpty: true,
      nullAsAbsent: true,
      trim: true,
      reason: DRIVE_GOAL_REASON,
      wire: "when-present",
    },
    {
      field: "max_steps",
      kind: "integer",
      min: DRIVE_MAX_STEPS_MIN,
      max: DRIVE_MAX_STEPS_MAX,
      reason: DRIVE_MAX_STEPS_REASON,
      wire: "when-present",
    },
    {
      field: "final_signal",
      kind: "object",
      reason: DRIVE_FINAL_SIGNAL_REASON,
      wire: "when-present",
    },
    {
      field: "intent",
      kind: "object",
      reason: DRIVE_INTENT_REASON,
      wire: "when-present",
    },
    {
      field: "policy",
      kind: "object",
      reason: DRIVE_POLICY_REASON,
      wire: "when-present",
    },
    {
      field: "row_facts",
      kind: "object",
      reason: DRIVE_ROW_FACTS_REASON,
      wire: "when-present",
    },
    {
      field: "conf_floor",
      kind: "number",
      min: DRIVE_CONF_MIN,
      max: DRIVE_CONF_MAX,
      reason: DRIVE_CONF_FLOOR_REASON,
      wire: "when-present",
    },
    {
      field: "expect_url",
      kind: "string",
      nonEmpty: true,
      reason: DRIVE_EXPECT_URL_REASON,
      wire: "when-present",
    },
    {
      field: "expect_arrival",
      kind: "string",
      nonEmpty: true,
      reason: DRIVE_EXPECT_ARRIVAL_REASON,
      wire: "when-present",
    },
    {
      field: "driver",
      kind: "enum",
      values: SESSION_DRIVE_DRIVERS,
      reason: DRIVE_DRIVER_REASON,
      wire: "when-present",
    },
    {
      field: "slots",
      kind: "stringMap",
      reason: DRIVE_SLOTS_REASON,
      entryReason: DRIVE_SLOTS_ENTRY_REASON,
      wire: "when-present",
    },
  ],
};

export const engineDriveCommandSpec: ProtocolOpSpec = {
  kind: "request", fieldPrefix: "driveCommand", unknown: "reject",
  unknownKeys: { allow: ["type", "id", "cmd", "answer", "hint", "skip", "consult_id", "reason", "target", "url", "goal", "value", "note", "signal", "extend_steps"], allowed: ["type", "id", "cmd", "answer", "hint", "skip", "consult_id", "reason", "target", "url", "goal", "value", "note", "signal", "extend_steps"], reason: "driveCommand has unknown key {key}" },
  rules: [
    {
      field: "cmd",
      kind: "enum",
      values: SESSION_DRIVE_COMMANDS,
      required: true,
      reason: DCMD_CMD_REASON,
    },
    {
      field: "answer",
      kind: "rejectIfPresent",
      when: whenNotCmdAnswer,
      reason: DCMD_ANSWER_SCOPE_REASON,
    },
    {
      field: "hint",
      kind: "string",
      nonEmpty: true,
      reason: DCMD_HINT_REASON,
    },
    { field: "skip", kind: "boolean", reason: "driveCommand.skip must be a boolean when present" },
    {
      field: "consult_id",
      kind: "string",
      required: true,
      nonEmpty: true,
      maxChars: CONSULT_ID_MAX,
      when: whenCmdAnswer,
      reason: DCMD_CONSULT_REASON,
      tooLongReason: DCMD_CONSULT_TOO_LONG_REASON,
    },
    {
      field: "answer",
      kind: "enum",
      values: ["approve", "reject"],
      required: true,
      when: whenCmdAnswer,
      reason: DCMD_ANSWER_REASON,
    },
    {
      field: "reason",
      kind: "string",
      nonEmpty: true,
      maxChars: ANSWER_REASON_MAX,
      when: whenCmdAnswer,
      reason: DCMD_ANSWER_REASON_REASON,
      tooLongReason: DCMD_ANSWER_REASON_REASON,
    },
    {
      field: "target",
      kind: "string",
      nonEmpty: true,
      reason: DCMD_TARGET_REASON,
    },
    {
      field: "url",
      kind: "string",
      nonEmpty: true,
      reason: DCMD_URL_REASON,
    },
    {
      field: "goal",
      kind: "string",
      nonEmpty: true,
      reason: DCMD_GOAL_REASON,
    },
    {
      field: "value",
      kind: "stringOrRecord",
      reason: DCMD_VALUE_REASON,
    },
    {
      field: "note",
      kind: "string",
      nonEmpty: true,
      maxChars: NOTE_MAX,
      reason: DCMD_NOTE_REASON,
      tooLongReason: DCMD_NOTE_TOO_LONG_REASON,
    },
    {
      field: "signal",
      kind: "object",
      nullAsAbsent: true,
      reason: DCMD_SIGNAL_REASON,
    },
    {
      field: "signal",
      kind: "delegate",
      delegate: "signal",
      delegateContext: "driveCommand.signal",
      delegateAbsent: "skip",
      nullAsAbsent: true,
      validateOnly: true,
    },
    {
      field: "extend_steps",
      kind: "integer",
      min: EXTEND_MIN,
      max: EXTEND_MAX,
      reason: DCMD_EXTEND_REASON,
    },
  ],
};

export const bridgeDriveCommandSpec: ProtocolOpSpec = {
  kind: "forward", fieldPrefix: "driveCommand", unknown: "reject",
  unknownKeys: { allow: ["op", "session_id", "cmd", "answer", "signal", "hint", "value", "target", "goal", "url", "note", "skip", "extend_steps", "consult_id", "reason"], allowed: ["op", "session_id", "cmd", "answer", "signal", "hint", "value", "target", "goal", "url", "note", "skip", "extend_steps", "consult_id", "reason"], reason: "driveCommand has unknown key {key}" },
  rules: [
    {
      field: "cmd",
      kind: "enum",
      values: SESSION_DRIVE_COMMANDS,
      required: true,
      reason: DCMD_CMD_REASON,
      wire: true,
    },
    {
      field: "answer",
      kind: "rejectIfPresent",
      when: whenNotCmdAnswer,
      reason: DCMD_ANSWER_SCOPE_REASON,
    },
    {
      field: "signal",
      kind: "object",
      reason: DCMD_SIGNAL_REASON,
      wire: "when-present",
    },
    {
      field: "hint",
      kind: "string",
      nonEmpty: true,
      reason: DCMD_HINT_REASON,
      wire: "when-present",
    },
    { field: "value", kind: "stringOrRecord", reason: DCMD_VALUE_REASON, wire: "when-present" },
    {
      field: "target",
      kind: "string",
      nonEmpty: true,
      reason: DCMD_TARGET_REASON,
      wire: "when-present",
    },
    {
      field: "goal",
      kind: "string",
      nonEmpty: true,
      reason: DCMD_GOAL_REASON,
      wire: "when-present",
    },
    {
      field: "url",
      kind: "string",
      nonEmpty: true,
      reason: DCMD_URL_REASON,
      wire: "when-present",
    },
    {
      field: "note",
      kind: "string",
      nonEmpty: true,
      maxChars: NOTE_MAX,
      reason: DCMD_NOTE_REASON,
      tooLongReason: DCMD_NOTE_TOO_LONG_REASON,
      wire: "when-present",
    },
    {
      field: "skip",
      kind: "boolean",
      reason: "driveCommand.skip must be a boolean when present",
      wire: "when-present",
    },
    {
      field: "extend_steps",
      kind: "integer",
      min: EXTEND_MIN,
      max: EXTEND_MAX,
      reason: DCMD_EXTEND_REASON,
      wire: "when-present",
    },
    {
      field: "consult_id",
      kind: "string",
      required: true,
      nonEmpty: true,
      maxChars: CONSULT_ID_MAX,
      when: whenCmdAnswer,
      reason: DCMD_CONSULT_REASON,
      tooLongReason: DCMD_CONSULT_TOO_LONG_REASON,
      wire: "when-present",
    },
    {
      field: "answer",
      kind: "enum",
      values: ["approve", "reject"],
      required: true,
      when: whenCmdAnswer,
      reason: DCMD_ANSWER_REASON,
      wire: "when-present",
    },
    {
      field: "reason",
      kind: "string",
      nonEmpty: true,
      maxChars: ANSWER_REASON_MAX,
      when: whenCmdAnswer,
      reason: DCMD_ANSWER_REASON_REASON,
      tooLongReason: DCMD_ANSWER_REASON_REASON,
      wire: "when-present",
    },
  ],
};

export const engineDriveStatusSpec: ProtocolOpSpec = { kind: "request", fieldPrefix: "driveStatus", unknown: "reject", unknownKeys: { allow: ["type", "id"], allowed: ["type", "id"], reason: "driveStatus has unknown key {key}" }, rules: [] };
export const bridgeDriveStatusSpec: ProtocolOpSpec = { kind: "forward", fieldPrefix: "driveStatus", unknown: "reject", unknownKeys: { allow: ["op", "session_id"], allowed: ["op", "session_id"], reason: "driveStatus has unknown key {key}" }, rules: [] };
export const engineDriveCloseSpec: ProtocolOpSpec = { kind: "request", fieldPrefix: "driveClose", unknown: "reject", unknownKeys: { allow: ["type", "id"], allowed: ["type", "id"], reason: "driveClose has unknown key {key}" }, rules: [] };
export const bridgeDriveCloseSpec: ProtocolOpSpec = { kind: "forward", fieldPrefix: "driveClose", unknown: "reject", unknownKeys: { allow: ["op", "session_id"], allowed: ["op", "session_id"], reason: "driveClose has unknown key {key}" }, rules: [] };

/** 桥 `open{goal}` 透传的 drive 字段：1a 只声明/携带、不在 open 阶段校验（spawn 后由 drive 规格验）。 */
export const bridgeOpenDrivePassRules: readonly ProtocolRule[] = [
  "max_steps", "final_signal", "intent", "policy", "row_facts", "conf_floor",
  "expect_url", "expect_arrival", "driver", "slots",
].map((field) => ({ field, kind: "pass" as const }));

/** 引擎 `open{goal}` 的 drive 字段：1a 只声明透传（不提前校验；语义收敛留后续票）。 */
export const engineOpenDrivePassRules: readonly ProtocolRule[] = [
  "goal", ...bridgeOpenDrivePassRules.map((rule) => rule.field),
].map((field) => ({ field, kind: "pass" as const }));
