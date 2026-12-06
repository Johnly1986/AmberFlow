/**
 * 归因事实的唯一装配：策略拒绝（`policy_refused`）与引擎可命名的前置条件
 * （`precondition_named`）。两者都是**引擎现场事实**，不是模型文本；停因码不变。
 *
 * `all-forbidden` 从 `ObservationFacts` 直接读（forbidden ≥ pool_size）；
 * `modal-blocking` 只认**本次**动作前拒绝的瞬时事实（`unhittable:covered`），
 * 不翻账本；resume/成功动作由 runtime 清空。
 */
import { DESTRUCTIVE_PATTERNS } from "../engine/rules.ts";
import { clipText } from "../support/text.ts";
import type { ObservationFacts, PilotAbstainReason, PilotPolicyRefused, PilotPreconditionNamed, PilotStopCode, PilotUnblockAction } from "./pilot-contract.ts";

/** 动作是否撞危险模式；命中返回 `{key,requested,effective:"denied"}`，否则 null。 */
export function policyRefusedFor(op: string, targetFull: string): PilotPolicyRefused | null {
  const hay = `${op} ${targetFull}`.toLowerCase();
  const key = DESTRUCTIVE_PATTERNS.find((x) => hay.includes(x));
  if (key === undefined) return null;
  return { key, requested: clipText(`${op} ${targetFull}`, 200), effective: "denied" };
}

/** 本次交接前的瞬时拒绝是"被遮挡" → 命名 modal-blocking；没有就 null（不翻账本）。 */
export function modalPreconditionFromRejection(rejected: string | null): PilotPreconditionNamed | null {
  return rejected !== null && rejected.startsWith("unhittable:covered")
    ? { name: "modal-blocking", evidence: clipText(rejected, 200) }
    : null;
}

/** 池里候选全被排除 = all-forbidden；否则 null。 */
export function allForbiddenPrecondition(observation: ObservationFacts | undefined): PilotPreconditionNamed | null {
  if (observation === undefined || observation.pool_size === 0 || observation.forbidden < observation.pool_size) return null;
  return { name: "all-forbidden", evidence: `${observation.forbidden}/${observation.pool_size} candidates forbidden` };
}

/** 弃权原因归类（引擎可核对的事实；与 `precondition_named` 互斥）。 */
export function abstainReasonOf(a: {
  stop: PilotStopCode;
  observation: ObservationFacts | undefined;
  modelAbstained: boolean;
  hasPrecondition: boolean;
  arrivalSuspected?: boolean;
}): PilotAbstainReason | null {
  if (a.hasPrecondition) return null;
  if (a.stop === "needs_value") return "needs-human-value";
  if (a.stop !== "low_confidence") return null;
  // 到站优先于"池空"：声明式到达时池空正是*预期*（目标页没有可点的东西），
  // 把它报成 no-valid-target 会把"已到站"误导成"抽取坏了"。
  if (a.arrivalSuspected === true) return "arrival-suspected";
  if (a.observation !== undefined && a.observation.pool_size === 0) return "no-valid-target";
  if (a.modelAbstained) return "no-valid-target";
  return null;
}

/** `needs_value` 的结构化解锁动作：值位置只放键名占位，不发明值。 */
export function unblockActionsOf(a: { stop: PilotStopCode; valueKey: string | null }): PilotUnblockAction[] {
  if (a.stop !== "needs_value" || a.valueKey === null) return [];
  return [{ cmd: "resume", args: { value: `<${a.valueKey}>` } }];
}

/** 交接顶层归因键：每个事实只在非空时出现；不给默认值。 */
export function attributionFacts(a: {
  policy: PilotPolicyRefused | null;
  observation: ObservationFacts | undefined;
  modal: string | null;
  stop: PilotStopCode;
  modelAbstained: boolean;
  valueKey: string | null;
  arrivalSuspected?: boolean;
}): Record<string, unknown> {
  const precondition = modalPreconditionFromRejection(a.modal) ?? allForbiddenPrecondition(a.observation);
  const abstain = abstainReasonOf({
    stop: a.stop, observation: a.observation, modelAbstained: a.modelAbstained, hasPrecondition: precondition !== null,
    arrivalSuspected: a.arrivalSuspected === true,
  });
  const unblock = unblockActionsOf({ stop: a.stop, valueKey: a.valueKey });
  return {
    ...(a.policy === null ? {} : { policy_refused: a.policy }),
    ...(precondition === null ? {} : { precondition_named: precondition }),
    ...(abstain === null ? {} : { abstain_reason: abstain }),
    ...(unblock.length === 0 ? {} : { unblock_actions: unblock }),
  };
}
