/**
 * 归因事实的唯一装配：策略拒绝（`policy_refused`）与引擎可命名的前置条件
 * （`precondition_named`）。两者都是**引擎现场事实**，不是模型文本；停因码不变。
 *
 * `all-forbidden` 从 `ObservationFacts` 直接读（forbidden ≥ pool_size）；
 * `modal-blocking` 认两种引擎判据：本次动作前拒绝的瞬时事实（`unhittable:covered`），
 * 以及账本里动作**执行失败于被遮挡**的现场（`not-actionable-or-covered`）——后者不认就会把
 * "点了点不动"归因成"模型没把握"，调用方照着去改问句（无效）。`resume`/成功动作由 runtime 清空。
 */
import { DESTRUCTIVE_PATTERNS } from "../engine/rules.ts";
import { clipText } from "../support/text.ts";
import type { PilotLedgerEvidence } from "./pilot-ledger.ts";
import type { ObservationFacts, PilotAbstainReason, PilotPolicyRefused, PilotPreconditionNamed, PilotStopCode, PilotUnblockAction } from "./pilot-contract.ts";

/** 动作是否撞危险模式；命中返回 `{key,requested,effective:"denied"}`，否则 null。 */
export function policyRefusedFor(op: string, targetFull: string): PilotPolicyRefused | null {
  const hay = `${op} ${targetFull}`.toLowerCase();
  const key = DESTRUCTIVE_PATTERNS.find((x) => hay.includes(x));
  if (key === undefined) return null;
  return { key, requested: clipText(`${op} ${targetFull}`, 200), effective: "denied" };
}

/**
 * "被遮挡"的两种引擎判据（同一闭集值 `modal-blocking`，不新增值）：
 * `unhittable:covered` = 动作前快速拒绝；`not-actionable-or-covered` = 动作真发出后失败于
 * 被遮挡/不可动作（引擎面同一族原因，执行器失败码带 `failed:` 前缀落账本）。
 */
const COVERED_MARKERS = ["unhittable:covered", "not-actionable-or-covered"] as const;

/** 拒绝串点名"被遮挡" → 命名 modal-blocking；没有就 null（不猜）。 */
export function modalPreconditionFromRejection(rejected: string | null): PilotPreconditionNamed | null {
  return rejected !== null && COVERED_MARKERS.some((m) => rejected.includes(m))
    ? { name: "modal-blocking", evidence: clipText(rejected, 200) }
    : null;
}

/** 账本里"点了点不动"的现场（目标 + 已试次数 + 最近结果）；没有就 null。 */
export interface PilotCoveredFailure { desc: string; tries: number; outcome: string; text: string }

/**
 * 从账本取"动作失败于被遮挡"的最新现场，写成 `modalPreconditionFromRejection` 的输入串。
 *
 * 只认 `not-actionable-or-covered`（执行器失败码）；动作前拒绝的 `unhittable:covered` 走
 * runtime 的瞬时事实，不在这里翻账本（否则同一现场会被记两遍）。多个目标命中时取账本里
 * 最后记的那条，`why_stuck.evidence.ledger` 保留全部现场。
 */
export function coveredFailureFromLedger(ledger: PilotLedgerEvidence | undefined | null): PilotCoveredFailure | null {
  const rows = ledger?.ledger ?? [];
  const row = rows.filter((r) => String(r.last_outcome).includes("not-actionable-or-covered")).pop();
  if (row === undefined) return null;
  const outcome = String(row.last_outcome);
  const text = `${outcome} · 目标 "${clipText(String(row.desc), 60)}" 已试 ${String(row.tries)} 次、outcome=${outcome}`;
  return { desc: String(row.desc), tries: row.tries, outcome, text };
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

/**
 * 结构化解锁动作（复用既有键与形状，不新增停因码）。
 *
 * `needs_value`：`resume` 的值位置只放键名占位，不发明值。
 * 模型弃权（`no-valid-target` / `arrival-suspected`）：目标很可能**已经达成**，给一条 `finish`——
 * 它的语义是"若目标其实已达成：声明 final_signal 后 finish（完成只认信号）"，不是"直接 finish"
 * （与 `resume{value:"<键名>"}` 同一条人填占位通道：无信号直发会被 `finish` 面结构化拒绝）。
 * `args` 留空：投影只透 `value` 键，塞进去的别的东西到不了调用方，语义由
 * `what_would_unblock` 的同义文字承载。
 * 遮挡（`precondition_named.name === "modal-blocking"`）不给：那一类目标没达成、是点不动，
 * 给 `finish` 会把"点不动"误导成"已完成"。
 */
export function unblockActionsOf(a: {
  stop: PilotStopCode;
  valueKey: string | null;
  /** 弃权原因（缺省 = 不走弃权分支，旧形状逐字节不变）。 */
  abstain?: PilotAbstainReason | null;
  /** 已命名的前置条件（缺省 = 无）。 */
  precondition?: PilotPreconditionNamed | null;
}): PilotUnblockAction[] {
  if (a.stop === "needs_value") {
    return a.valueKey === null ? [] : [{ cmd: "resume", args: { value: `<${a.valueKey}>` } }];
  }
  const reached = a.abstain === "no-valid-target" || a.abstain === "arrival-suspected";
  if (!reached || a.precondition?.name === "modal-blocking") return [];
  return [{ cmd: "finish", args: {} }];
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
  /** 账本证据（`PilotLedger.evidence()`；缺省 = 不翻账本，旧形状逐字节不变）。 */
  ledger?: PilotLedgerEvidence;
}): Record<string, unknown> {
  // 瞬时事实优先（动作前拒绝由 runtime 在成功/resume 时清空）；没有它才看账本里的遮挡失败现场。
  const modal = a.modal ?? coveredFailureFromLedger(a.ledger)?.text ?? null;
  const precondition = modalPreconditionFromRejection(modal) ?? allForbiddenPrecondition(a.observation);
  const abstain = abstainReasonOf({
    stop: a.stop, observation: a.observation, modelAbstained: a.modelAbstained, hasPrecondition: precondition !== null,
    arrivalSuspected: a.arrivalSuspected === true,
  });
  const unblock = unblockActionsOf({ stop: a.stop, valueKey: a.valueKey, abstain, precondition });
  return {
    ...(a.policy === null ? {} : { policy_refused: a.policy }),
    ...(precondition === null ? {} : { precondition_named: precondition }),
    ...(abstain === null ? {} : { abstain_reason: abstain }),
    ...(unblock.length === 0 ? {} : { unblock_actions: unblock }),
  };
}
