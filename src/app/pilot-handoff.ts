/**
 * 停驶交接块的唯一装配（从 `pilot-runtime` 拆出，守 800 行硬上限）。
 *
 * 只做投影：停因/证据/归因全部由既有模块产出；不执行动作、不改驾驶状态。运行时负责
 * stopCode/handoffCount、计数与 trace/事件写出，本函数只返回交接块与两项计数事实。
 */
import type { AnyPage } from "../engine/executor.ts";
import { hintMatch, suggestHints } from "../engine/rules.ts";
import type { PickProposal } from "../engine/executor-types.ts";
import { urlOf } from "../engine/extraction.ts";
import type { ElemPool } from "../engine/elem-model.ts";
import { clipText } from "../support/text.ts";
import type { EnvelopeStop } from "./pilot-evidence.ts";
import {
  abstainVoteOf, finalSignalFact, handoffWhyEvidence, lowConfidenceKindOf, poolWindowFactOf, stopFactsOf,
  topHandoffFacts, topPicksOf, weakPicksFrom, whyStuckSummary, type PoolWindowFact,
} from "./pilot-evidence.ts";
import { attributionFacts, coveredFailureFromLedger } from "./pilot-attribution.ts";
import { goalRelevant } from "./pilot-verify.ts";
import { pageRouteOf } from "./pilot-route.ts";
import { unblockHintsFor } from "./pilot-contract.ts";
import type { FrameExclusion, PilotHandoff, PilotPolicyRefused, PilotResumeAction, PilotStopCode, PilotStopReason } from "./pilot-contract.ts";
import { PilotLedger } from "./pilot-ledger.ts";
import type { DrivingStep } from "./pilot-tree.ts";
import type { ValueNeed } from "./pilot-value-need.ts";
import type { ObserveWaitFact } from "./pilot-observe.ts";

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
  /** 声明式到站命中（`expect_arrival` 的 host+path 命中）：只影响弃权原因归因，不判完成。 */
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
  /** 派生停因（路线类）：`stop_code` 不变，这一类说明"为什么停在这"。 */
  stopReason?: PilotStopReason | null;
  /** 撞墙/漂移后要回来的任务页（动作前否决时 = 当前页）。 */
  routeFromUrl?: string | null;
  /** 被否决/撞上的账号墙入口面（host+path）。 */
  wallFace?: string | null;
  /** 歧义恢复素材（自证唯一 hint 串；只来自 target_ambiguous）。 */
  stuckHints?: string[];
  /** 观察等待事实（抽池时目标不可见；只照原样进证据/摘要/解锁方向，不参与裁决）。 */
  observeWait?: ObserveWaitFact | null;
}

export interface HandoffResult {
  handoff: PilotHandoff;
  abstain: boolean;
  precondition: boolean;
}

/** `host/path` 面拆成结构化 `{host, path}`（`/path` 形态 = 同源，host 留空）。 */
function wallFaceOf(face: string): { host: string; path: string } {
  if (face.startsWith("/")) return { host: "", path: face };
  const slash = face.indexOf("/");
  return slash < 0 ? { host: face, path: "" } : { host: face.slice(0, slash), path: face.slice(slash) };
}

/**
 * 交接顶层的**现场事实三项**（`ledger` / `forbidden` / `pool_window`）：从已装配的
 * `why_stuck.evidence` 的同名键**提升**（不是另算一套）——同一对象、同一批读数、同一批界。
 *
 * 为什么要有顶层承载：桥面只投影交接块的顶层键（`why_stuck.evidence` 整体丢弃），只放证据块
 * 等于副驾驶永远读不到「哪些目标试过几次、禁选了什么、池窗口怎样」。
 *
 * 界随证据块：账本 ≤8 条（`PilotLedger.evidence` 自身有界）、禁选 ≤40 条、池窗口三键；
 * 无账本 / 无池 = 键不出现，禁选集恒在（空集如实给 `[]`）。
 */
export interface HandoffLiftedFacts {
  /** 已试目标账本（≤8 条：人读摘要 + 累计次数 + 最近结果）。 */
  ledger?: Array<{ desc: string; tries: number; last_outcome: string }>;
  /** 当轮禁选 ref（≤40 条；空集 = `[]`，不省略）。 */
  forbidden: string[];
  /** 池窗口事实（无池 = 键不出现）。 */
  pool_window?: PoolWindowFact;
}

/** 现场事实三项的顶层提升：入参 = 已装配的 `why_stuck.evidence`（同一批事实；无事实 = 键不出现）。 */
export function topLiftedFacts(evidence: Record<string, unknown>): HandoffLiftedFacts {
  const ledgerRaw = evidence["ledger"];
  const forbiddenRaw = evidence["forbidden"];
  const windowRaw = evidence["pool_window"];
  const ledger = Array.isArray(ledgerRaw) ? ledgerRaw as HandoffLiftedFacts["ledger"] : undefined;
  const forbidden = Array.isArray(forbiddenRaw)
    ? forbiddenRaw.filter((r): r is string => typeof r === "string") : [];
  const poolWindow = typeof windowRaw === "object" && windowRaw !== null
    ? windowRaw as PoolWindowFact : undefined;
  return {
    ...(ledger === undefined ? {} : { ledger }),
    forbidden,
    ...(poolWindow === undefined ? {} : { pool_window: poolWindow }),
  };
}

/**
 * 停驶恢复动作：把"resume 带 hint 点名"从一句人话变成**可照抄的字符串**。
 *
 * 只服务 `low_confidence(model-unsure)`——池空（observation-empty）无串可给，
 * all-forbidden 给了也会被账本挡，arrival/账号墙不属于这一类。
 * hint 由 `suggestHints` 自证唯一（`hintMatch` + `hintCandidates` 双证）；池在 resume 前
 * 过期时，消费端走既有 `missedHint` fail-closed 路径，不会误点。
 *
 * 模型弃权后按 `(goalRelevant desc, probs desc)` 排序：`probs` 此时排的是**模型刚否掉的候选**
 * （实测 top-1 多是 `#ucc-1`/`Menu`/`Done`/`See more` 这类 chrome），按它点名等于把否决票再点一遍。
 * `goalRelevant` 在复合目标上噪声大（泛词命中一大片）——它只是排序先验，**不是许可**：
 * 命中数超过 `max` 说明这一页上先验分不开谁是谁，此时只给 `skip`，不拿候选当线索。
 * 非弃权路径保持纯 probs 排序（正常交接的行为不变）。
 */
export function resumeActionsFor(a: {
  stop: PilotStopCode;
  kind: string | null;
  pool: ElemPool | null;
  forbidden: ReadonlySet<string>;
  signal: { probs?: Record<string, number> } | null | undefined;
  max?: number;
  /** 模型显式弃权（`model_abstain` 事实或概率头 argmax 落在保留弃权槽）；只有它启用目标相关性排序。 */
  modelAbstained?: boolean;
  /** 原始总目标（`PilotOptions.goal`；不是驾驶问句那种拼了当前页/步史的文本）。 */
  goal?: string;
}): PilotResumeAction[] {
  if (a.stop !== "low_confidence" || a.kind !== "model-unsure" || a.pool === null) return [];
  const max = a.max ?? 3;
  const refs = Object.keys(a.pool).filter((ref) => !a.forbidden.has(ref));
  if (refs.length === 0) return [];
  const prob = (ref: string): number => a.signal?.probs?.[ref] ?? 0;
  const byGoal = a.modelAbstained === true && a.goal !== undefined && a.goal !== "";
  if (byGoal) {
    const goal = a.goal ?? "";
    const hit = (ref: string): boolean => {
      const el = a.pool?.[ref];
      return el !== undefined && !PilotLedger.aggregateContainer(el) && goalRelevant(el, goal);
    };
    // 命中数按**可给 hint 的候选**计（未禁选、非聚合容器）：先验要排序的正是这一批。
    const hits = refs.filter(hit);
    if (hits.length > max) return [{ cmd: "resume", args: { skip: true } }];
    const hitRefs = new Set(hits);
    refs.sort((x, y) => (hitRefs.has(y) ? 1 : 0) - (hitRefs.has(x) ? 1 : 0) || prob(y) - prob(x));
  } else {
    refs.sort((x, y) => prob(y) - prob(x));
  }
  const out: PilotResumeAction[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    if (out.length >= max) break;
    const el = a.pool[ref];
    if (el === undefined) continue;
    // 聚合容器（含候选后代、无角色/无监听）点它通常零变化：hint 指过去只会再烧一步预算。
    if (PilotLedger.aggregateContainer(el)) continue;
    const hint = suggestHints(el, a.pool)[0];
    if (hint === undefined || seen.has(hint)) continue;
    seen.add(hint);
    out.push({ cmd: "resume", args: { hint } });
  }
  if (out.length === 0) return [];
  out.push({ cmd: "resume", args: { skip: true } });
  return out;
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
  // 弃权有两条证据面：显式事实（`model_abstain`）与概率头（argmax 落在保留弃权槽）。
  // 后者覆盖"`top_k[0] === "<none>"` 却没有 `model_abstain`"的样本——摘要不能对它们说"该调题面"。
  const abstainVote = abstainVoteOf(a.stop === "low_confidence" ? a.signal?.probs : null);
  const modelAbstained = a.stop === "low_confidence"
    && (facts["model_abstain"] !== undefined || abstainVote.abstained);
  const abstainScores = modelAbstained && abstainVote.top !== null && abstainVote.abstain !== null
    ? { top: abstainVote.top, abstain: abstainVote.abstain }
    : null;
  const weakPicks = weakPicksFrom([...a.history]);
  // 账本证据单次取数：归因（遮挡失败现场）与 `why_stuck.evidence` 同源。
  const ledgerEvidence = a.ledger.evidence();
  // 池窗口事实取自**本步决策池**（`lastPool`），纯读、零页面往返：无池 = 键不出现。
  const poolWindow = poolWindowFactOf(a.lastPool);
  // `needs_value` 的归因面不翻账本（那一支的现场是值需求，不是遮挡）。
  const coveredFailure = a.stop === "needs_value" ? null : coveredFailureFromLedger(ledgerEvidence);
  const attribution = a.stop === "low_confidence" || a.stop === "stuck_inert" || a.stop === "needs_value"
    ? attributionFacts({
      policy: a.stop === "needs_value" ? null : a.policyRefused, observation,
      modal: a.stop === "needs_value" ? null : a.modalCovered,
      stop: a.stop, modelAbstained: facts["model_abstain"] !== undefined, valueKey: valueNeed?.key ?? null,
      arrivalSuspected: a.arrivalSuspected === true,
      ...(a.stop === "needs_value" ? {} : { ledger: ledgerEvidence }),
    })
    : {};
  const precondition = (attribution["precondition_named"] as { name?: "all-forbidden" | "modal-blocking" } | undefined)?.name ?? null;
  const route = pageRouteOf(url);
  const blockedBefore = a.stopReason === "account_wall_before";
  const routeKind = a.stopReason === null || a.stopReason === undefined
    ? (route === "account-wall" ? "account-wall" as const : null)
    : ("account-wall" as const);
  const wall = a.wallFace === null || a.wallFace === undefined ? null : wallFaceOf(a.wallFace);
  // 停驶恢复动作：model-unsure 用池内自证串；target_ambiguous 用歧义现场给的自证串（都 ≤2 + skip）。
  // 弃权时传 `modelAbstained` + **原始总目标**（`HandoffContext.goal` 来自 `PilotOptions.goal`；
  // 驾驶问句那种拼了当前页/步史的文本会把"做过什么"当"要做什么"，不能拿来排序）。
  const ambiguityResume: PilotResumeAction[] = (() => {
    if (a.stop !== "target_ambiguous") return [];
    const pool = a.lastPool;
    const out: PilotResumeAction[] = [];
    const seenRefs = new Set<string>();
    const seenHints = new Set<string>();
    for (const hint of a.stuckHints ?? []) {
      if (out.length >= 2) break;
      if (pool === null) continue;
      // 按**元素 ref**去重：同一候选的不同 hint 串（id vs label）只发一条；池已换代、
      // 解析不到 ref 时退回按 hint 字符串去重（照抄落空有结构化证据，不在这里吞掉）。
      const ref = hintMatch(hint, pool);
      if (ref !== null) {
        if (seenRefs.has(ref)) continue;
        seenRefs.add(ref);
      } else if (seenHints.has(hint)) {
        continue;
      }
      seenHints.add(hint);
      out.push({ cmd: "resume", args: { hint } });
    }
    if (out.length === 0) return out;
    out.push({ cmd: "resume", args: { skip: true } });
    return out;
  })();
  const resumeActions: PilotResumeAction[] | null = a.stop === "target_ambiguous"
    ? (ambiguityResume.length === 0 ? null : ambiguityResume)
    : (() => {
        const actions = resumeActionsFor({
          stop: a.stop,
          kind: observation === undefined ? null : lowConfidenceKindOf(observation),
          pool: a.lastPool, forbidden: a.forbidden, signal: a.signal, max: 3,
          modelAbstained, goal: a.goal,
        });
        return actions.length === 0 ? null : actions;
      })();
  // 现场证据块单次装配：`why_stuck.evidence` 与顶层现场事实三项（`topLiftedFacts`）读同一批事实。
  const evidence = handoffWhyEvidence({
    inertRun: a.inertRun, forbidden: a.forbidden, ledgerEvidence,
    framesExcluded: a.excludedFrames, expectUrl: a.expectUrl, valueNeed, missedHint: a.missedHint,
    stopFacts: facts, internalError: a.stop === "stuck_inert" ? a.lastError : null,
    observeWait: a.observeWait ?? null,
    poolWindow,
  });
  const lifted = topLiftedFacts(evidence);
  const handoff: PilotHandoff = {
    stop_code: a.stop,
    step_id: a.stepCount,
    goal_digest: clipText(a.goal, 200),
    why_stuck: {
      summary: whyStuckSummary({
        stop: a.stop, step: a.stepCount, url, observation: observation ?? null,
        precondition, loopTrip: a.ledger.loopTrip,
        routeKind, blockedBefore, arrivalSuspected: a.arrivalSuspected === true,
        modelAbstained, abstainScores, observeWait: a.observeWait ?? null,
        coveredFailure,
      }),
      evidence,
    },
    what_would_unblock: unblockHintsFor(a.stop, {
      framesExcluded: a.excludedFrames.map((f) => f.origin),
      ...(observation === undefined ? {} : { lowConfidenceKind: lowConfidenceKindOf(observation) }),
      ...(precondition === "modal-blocking" ? { modalBlocked: true } : {}),
      ...(valueNeed === null ? {} : { needsValueKey: valueNeed.key, needsValueTarget: valueNeed.target }),
      ...(a.stopReason === null || a.stopReason === undefined ? {} : { stopReason: a.stopReason }),
      ...(blockedBefore ? { blockedBeforeAction: true } : {}),
      ...(a.arrivalSuspected === true ? { arrivalSuspected: true } : {}),
      ...(modelAbstained ? { modelAbstained: true } : {}),
      ...(a.observeWait == null ? {} : { observeWait: a.observeWait }),
      ...(a.finalSignal === null ? {} : { finalSignalDeclared: true }),
    }),
    evidence_refs: page === null ? {} : await a.evidenceRefs(page),
    url,
    ...(observation === undefined || attribution["precondition_named"] !== undefined ? {}
      : { low_confidence_kind: lowConfidenceKindOf(observation) }),
    ...(resumeActions === null ? {} : { resume_actions: resumeActions }),
    ...topHandoffFacts(facts, { expectUrl: a.expectUrl, valueNeed, missedHint: a.missedHint }),
    ...(a.excludedFrames.length === 0 ? {} : { frames_excluded: a.excludedFrames }),
    ...(weakPicks === undefined ? {} : { weak_picks: weakPicks }),
    ...attribution,
    ...(a.stopReason === null || a.stopReason === undefined ? {} : { stop_reason: a.stopReason }),
    ...(routeKind === null ? {} : { route_kind: routeKind }),
    ...(blockedBefore ? { blocked_before_action: true } : {}),
    ...(wall === null ? {} : { wall }),
    ...(a.routeFromUrl === null || a.routeFromUrl === undefined ? {} : { from_url: a.routeFromUrl }),
    final_signal: finalSignalFact(a.finalSignal),
    ...(finalSignalFact(a.finalSignal) === null ? {} : { signal_source: "predeclared" as const }),
    ...lifted,
  };
  return {
    handoff,
    abstain: attribution["abstain_reason"] !== undefined,
    precondition: attribution["precondition_named"] !== undefined,
  };
}

/**
 * 交接块的**路线事实**投影（additive；`stop_code` 仍是 13 码闭集）。
 *
 * 有界：`stop_reason`/`route_kind` 是闭集小值，`wall` 只留 host+path（剥 query 后本来就不含参数），
 * `from_url` 与其它 URL 字段同口径裁剪。键缺省不补——旧形状逐字节不变。
 */
export function routeFactsOf(h: PilotHandoff): Record<string, unknown> {
  const clip = (v: string, n: number): string => (v.length <= n ? v : `${v.slice(0, n)}…`);
  return {
    ...(h.stop_reason === undefined ? {} : { stop_reason: h.stop_reason }),
    ...(h.route_kind === undefined ? {} : { route_kind: h.route_kind }),
    ...(h.blocked_before_action === true ? { blocked_before_action: true } : {}),
    ...(h.wall === undefined ? {} : { wall: { host: clip(h.wall.host, 120), path: clip(h.wall.path, 200) } }),
    ...(h.from_url === undefined ? {} : { from_url: clip(h.from_url, 400) }),
  };
}
