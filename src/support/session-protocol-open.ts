/**
 * `open` 的共享辅助规则（供 session-protocol.ts 引用，控制主规格文件行数）。
 * `open{goal}` 的 drive 字段只允许在非空 goal 在场时出现（ADR §2/§3.7）；缺 goal 带
 * 驱动字段必须拒绝，不静默忽略。goal 本身在两面都要求非空字符串（共享 reason）。
 */
import type { ProtocolRule } from "./session-protocol-interpreter-model.ts";

export const OPEN_GOAL_REASON = "open.goal must be a non-empty string when present";

const OPEN_DRIVE_SCOPE_FIELDS = [
  "max_steps", "final_signal", "intent", "policy", "row_facts", "conf_floor",
  "expect_url", "expect_arrival", "driver", "slots",
] as const;

export const engineOpenGoalRule: ProtocolRule = {
  field: "goal",
  kind: "string",
  nonEmpty: true,
  reason: OPEN_GOAL_REASON,
};

export const openDriveWithoutGoalRule: ProtocolRule = {
  field: "goal",
  kind: "rejectWhen",
  when: { field: "goal", nonEmpty: true, negate: true },
  condition: { any: OPEN_DRIVE_SCOPE_FIELDS.map((field) => ({ raw: field, present: true })) },
  errorField: "open.goal",
  reason: "open with drive fields requires a non-empty goal",
};
