/**
 * 停驶交接块的唯一装配（从 `pilot-runtime` 拆出，守 800 行硬上限）。
 *
 * 只做投影：停因/证据/归因全部由既有模块产出；不执行动作、不改驾驶状态。运行时负责
 * stopCode/handoffCount、计数与 trace/事件写出，本函数只返回交接块与两项计数事实。
 */
import type { AnyPage } from "../engine/executor.ts";
import type { PickProposal } from "../engine/executor-types.ts";
import { urlOf } from "../engine/extraction.ts";
import type { ElemPool } from "../engine/elem-model.ts";
import { clipText } from "../support/text.ts";
import type { EnvelopeStop } from "./pilot-evidence.ts";
import {
  finalSignalFact, handoffWhyEvidence, lowConfidenceKindOf, stopFactsOf,
  topHandoffFacts, topPicksOf, weakPicksFrom, whyStuckSummary,
} from "./pilot-evidence.ts";
import { attributionFacts } from "./pilot-attribution.ts";
import { unblockHintsFor } from "./pilot-contract.ts";
import type { FrameExclusion, PilotHandoff, PilotPolicyRefused, PilotStopCode } from "./pilot-contract.ts";
import type { PilotLedger } from "./pilot-ledger.ts";
import type { DrivingStep } from "./pilot-tree.ts";
import type { ValueNeed } from "./pilot-value-need.ts";

export interface HandoffContext {
  stop: PilotStopCode;
  stepCount: number;
  goal: string;
  page: () => Promise<AnyPage | null>;
  evidenceRefs: (page: AnyPage) => Promise<PilotHandoff["evidence_refs"]>;
  lastPool: ElemPool | null;
  forbidden: ReadonlySet<string>;
  history: readonly DrivingStep[];
  ledger: PilotLedger;
  gate: EnvelopeStop | null;
  modelAbstain: { pool_size: number; asks: number } | null;
  /** 达成态门命中（URL/标题命中目标词且无可行动相关行）：只影响弃权原因归因，不判完成。 */
  arrivalSuspected?: boolean;
  /** 低置信时模型投票信号（交接面据此产 top-k；无信号 = null，交接形状不变）。 */
  signal?: PickProposal | null;
  policyRefused: PilotPolicyRefused | null;
  modalCovered: string | null;
  lastError: string | null;
  inertRun: number;
  excludedFrames: FrameExclusion[];
  expectUrl: string | null;
  valueNeed: ValueNeed | null;
  missedHint: string | null;
  finalSignal: Record<string, unknown> | null;
}

export interface HandoffResult {
  handoff: PilotHandoff;
  abstain: boolean;
  precondition: boolean;
}

export async function buildHandoff(a: HandoffContext): Promise<HandoffResult> {
  let page: AnyPage | null = null;
  try { page = await a.page(); } catch { /* 浏览器已死：证据缺字段 */ }
  const url = page === null ? "" : urlOf(page);
  const valueNeed = a.stop === "needs_value" ? a.valueNeed : null;
  const facts = stopFactsOf({
    stop: a.stop, gate: a.gate, modelAbstain: a.modelAbstain, pool: a.lastPool, forbidden: a.forbidden,
  });
  // 低置信的 top-k 只在这一停因出现；无信号 = 键不出现（既有交接形状不变）。
  // 装配放在这里（而不是运行时）——交接块形状的单源就在本模块。
  const topK = a.stop === "low_confidence" ? topPicksOf(a.signal, a.lastPool) : null;
  if (topK !== null && topK.length > 0) facts.top_k = topK;
  const observation = facts["observation"];
  const weakPicks = weakPicksFrom([...a.history]);
  const attribution = a.stop === "low_confidence" || a.stop === "stuck_inert" || a.stop === "needs_value"
    ? attributionFacts({
      policy: a.stop === "needs_value" ? null : a.policyRefused, observation,
      modal: a.stop === "needs_value" ? null : a.modalCovered,
      stop: a.stop, modelAbstained: facts["model_abstain"] !== undefined, valueKey: valueNeed?.key ?? null,
      arrivalSuspected: a.arrivalSuspected === true,
    })
    : {};
  const precondition = (attribution["precondition_named"] as { name?: "all-forbidden" | "modal-blocking" } | undefined)?.name ?? null;
  const handoff: PilotHandoff = {
    stop_code: a.stop,
    step_id: a.stepCount,
    goal_digest: clipText(a.goal, 200),
    why_stuck: {
      summary: whyStuckSummary({
        stop: a.stop, step: a.stepCount, url, observation: observation ?? null,
        precondition, loopTrip: a.ledger.loopTrip,
      }),
      evidence: handoffWhyEvidence({
        inertRun: a.inertRun, forbidden: a.forbidden, ledgerEvidence: a.ledger.evidence(),
        framesExcluded: a.excludedFrames, expectUrl: a.expectUrl, valueNeed, missedHint: a.missedHint,
        stopFacts: facts, internalError: a.stop === "stuck_inert" ? a.lastError : null,
      }),
    },
    what_would_unblock: unblockHintsFor(a.stop, {
      framesExcluded: a.excludedFrames.map((f) => f.origin),
      ...(valueNeed === null ? {} : { needsValueKey: valueNeed.key, needsValueTarget: valueNeed.target }),
    }),
    evidence_refs: page === null ? {} : await a.evidenceRefs(page),
    url,
    ...(observation === undefined || attribution["precondition_named"] !== undefined ? {}
      : { low_confidence_kind: lowConfidenceKindOf(observation) }),
    ...topHandoffFacts(facts, { expectUrl: a.expectUrl, valueNeed, missedHint: a.missedHint }),
    ...(a.excludedFrames.length === 0 ? {} : { frames_excluded: a.excludedFrames }),
    ...(weakPicks === undefined ? {} : { weak_picks: weakPicks }),
    ...attribution,
    final_signal: finalSignalFact(a.finalSignal),
    ...(finalSignalFact(a.finalSignal) === null ? {} : { signal_source: "predeclared" as const }),
  };
  return {
    handoff,
    abstain: attribution["abstain_reason"] !== undefined,
    precondition: attribution["precondition_named"] !== undefined,
  };
}
