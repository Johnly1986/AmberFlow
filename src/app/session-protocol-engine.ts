/**
 * 会话协议的引擎面 adapter：把共享规格解释器的结果收成引擎 handler 的日常入口。
 *
 * 引擎面独占这里对旧错误形状的兼容投影；协议字段/缺省/文案都在 L0 规格，不在这里重写。
 */
import {
  readEngineRequest,
  shapeProtocolError,
  type EngineCall,
  type ProtocolDelegate,
  type ProtocolError,
  type ProtocolRead,
} from "../support/session-protocol.ts";
import { signalProblemText, validateSignalSpec } from "../engine/signals.ts";
import { extractFieldsReason, normalizeExtractFields } from "./session-extract-fields.ts";
import { expectArrivalProblem } from "./pilot-contract.ts";
import { pilotIntentProblem } from "./pilot-intent.ts";
import { pilotCallerPolicyProblem } from "./pilot-policy.ts";
import { rowFactsSpecProblem } from "./row-facts-spec.ts";

/** 留在引擎的委托校验器：规格按名引用，桥面只做协议层类型检查并转发。 */
const ENGINE_DELEGATES: Readonly<Record<string, ProtocolDelegate>> = {
  signal: (value, context) => {
    const problems = validateSignalSpec(value, context ?? "signal");
    return problems.length === 0
      ? undefined
      : { code: "config_error", reason: signalProblemText(problems, "json"), details: { problems } };
  },
  "extract.fields": (value) => {
    const fields = typeof value === "object" && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
    const checked = normalizeExtractFields(fields);
    return checked.ok
      ? undefined
      : { code: "config_error", reason: extractFieldsReason(checked.problems), details: { problems: checked.problems } };
  },
  "drive.intent": (value) => {
    const problem = pilotIntentProblem(value);
    return problem === null ? undefined : { code: "config_error", reason: `drive.intent: ${problem}` };
  },
  "drive.policy": (value) => {
    const problem = pilotCallerPolicyProblem(value);
    return problem === null ? undefined : { code: "config_error", reason: problem };
  },
  "drive.row_facts": (value) => {
    const problem = rowFactsSpecProblem(value);
    return problem === null ? undefined : { code: "config_error", reason: problem };
  },
  "drive.expect_arrival": (value) => {
    const problem = expectArrivalProblem(value);
    return problem === null ? undefined : { code: "config_error", reason: `drive.${problem}` };
  },
};

export function readEngineCall(raw: unknown): ProtocolRead<EngineCall> {
  return readEngineRequest(raw, { delegates: ENGINE_DELEGATES });
}

/**
 * 1a 时序过渡（fail-closed）：旧 `doAct` 在字段校验前已有副作用（`page()`、`actionCount += 1`、
 * `hintsForRecord` 的只读观察）；其中 `target` 与 scroll 条件字段（`to`/`by`/`rows`/`selector`）
 * 是在这些副作用之后才校验的。协议错误命中这些字段时，runtime 不提前返回，而是落回既有
 * `dispatch(parsed)` 由 handler 按旧顺序校验；但 handler 一旦通过旧校验、准备执行动作前，
 * 会看到规格已拒标记并直接返回 `ok:false`（不 dispatch 动作），再由 handleLine 合并规格错误
 * 字段。这样旧副作用时序/旧错误 extras 保留，同时消除「规格拒、handler 放行 → 动作执行」的
 * fail-open。`post`/`op`/`onAmbiguous`/`rehydrateRescan` 仍在副作用前拒绝；`navProbeMs`/
 * `value` 本就不在规格内，继续由 handler 校验。规格仍是唯一规则出处；这里只决定错误发生
 * 时机，不复制规则文案。
 */
const ACT_POST_SIDE_EFFECT_FIELDS: ReadonlySet<string> = new Set([
  "act.target", "act.to", "act.by", "act.rows", "act.selector",
]);

export function engineActErrorFallthrough(error: ProtocolError): boolean {
  return error.code === "config_error" && error.field !== undefined
    && ACT_POST_SIDE_EFFECT_FIELDS.has(error.field);
}

/** 引擎面统一错误对象的规范键序：`{code, reason, field?, details?, allowed?}`（已按协议边界裁剪）。 */
export function engineErrorFields(error: ProtocolError): Record<string, unknown> {
  const shaped = shapeProtocolError(error);
  return {
    code: shaped.code,
    reason: shaped.reason,
    ...(shaped.field === undefined ? {} : { field: shaped.field }),
    ...(shaped.details === undefined ? {} : { details: shaped.details }),
    ...(shaped.allowed === undefined ? {} : { allowed: shaped.allowed }),
  };
}

/** 引擎面协议错误的统一公共形状（drive 族仍在 code 前保留 `session_id` join key）。 */
export function engineErrorShape(error: ProtocolError, sessionId?: string): Record<string, unknown> {
  return {
    ...(sessionId === undefined ? {} : { session_id: sessionId }),
    ...engineErrorFields(error),
  };
}

/**
 * act 回退错误：字段/允许值/细节取规格的规范错误，handler 只保留旧动作回执的附加事实
 * （`executed`/`op`/`target` 等）。这样副作用时序保持旧路径，错误对象仍与规格一致。
 */
export function mergeEngineActFallthrough(
  response: Record<string, unknown>,
  error: ProtocolError,
): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(response)) {
    if (["ok", "code", "reason", "field", "details", "allowed"].includes(key)) continue;
    extras[key] = value;
  }
  return { ok: false, ...engineErrorFields(error), ...extras };
}
