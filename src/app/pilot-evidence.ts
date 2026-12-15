/**
 * `amber pilot` 的现场证据与步间投影（pilot-runtime 拆分；方案见
 * docs/PILOTED_WALKTHROUGH_PLAN.md §PW1/§PW2）。
 *
 * 两件事共用一条纪律：**每件独立失败、独立缺字段——证据/投影失败不掩盖停因本身**。
 *   - 交接四件套（PW1）：截图 / DOM（>2MB 截断注明总长）/ 池快照（最近一轮抽池的
 *     ElemPool 原样落盘）/ observe 明细；
 *   - agent 驾驶的步间候选投影（--driver agent）：observe 契约行的有界子集
 *     （ref/tag/label/hint_candidates——hint_candidates 本就经 hintMatch 自证唯一命中）。
 */
import fs from "node:fs";
import path from "node:path";
import { urlOf } from "../engine/extraction.ts";
import { frameGateOf } from "../engine/frame-scope.ts";
import type { ObserveResult } from "../engine/observe.ts";
import type { AnyPage } from "../engine/executor.ts";
import { disallowedHost } from "../engine/host-envelope.ts";
import { describeIllegalHintShape } from "../engine/hint-shape.ts";
import type { ElemPool } from "../engine/elem-model.ts";
import { sleep } from "../support/sleep.ts";
import { isChromeErrorPage, pageNavError } from "../engine/nav-error.ts";
import { DEFAULT_CONF_FLOOR } from "../support/config-schema.ts";
import { POOL_CAP_ELEMENTS } from "../support/tuning.ts";
import { checkSignal, type SignalSpec } from "../engine/signals.ts";
import { clipText } from "../support/text.ts";
import { bounded, isObj } from "./session-runtime-contract.ts";
import type {
  FrameExclusion, HandoffValueNeed, LowConfidenceKind, ModelAbstainFacts, ObservationFacts, PilotHandoff, PilotHandoffStopFacts,
  PilotHandoffTopPick, PilotStopCode, WeakPick,
} from "./pilot-contract.ts";
import type { ObserveWaitFact } from "./pilot-observe.ts";

/** DOM 快照落盘上限（超长截断并注明总长，避免长页把证据目录写爆）。 */
const DOM_SNAPSHOT_CAP_BYTES = 2_000_000;
/** agent 步间投影的观察窗（观察面缺省档）：40 会先被侧栏/章元素占满，正文候选不可见。 */
const STEP_REQUEST_OBSERVE_MAX = 120;

/** 观察闭包的形状（pilot-runtime 注入 ctx().observe）。 */
export type PilotObserve = (opts: { max: number }) => Promise<ObserveResult>;

/**
 * 交接里被排除 frame 的**生成侧**条数上限（表里的 producer 列）：证据块 ≤6 的旧承诺由它兑现。
 * 顶层新增可见面的投影界更宽（引擎/桥 8 条），见 `SESSION_HANDOFF_CAP_TABLE`。
 */
export const FRAME_EXCLUSIONS_MAX = 6;

/**
 * 被 hosts 信封排除的子 frame（**显式信号**）：动作池按信封排除它们，但现场存在。
 * 交接块把它投影成结构化证据 + 解锁建议，避免把「目标在未声明 iframe 内」误判成
 * 「模型选不准」（Google 九宫格 = ogs.google.com 跨源 iframe 的走查实测）。
 * 有界（≤{@link FRAME_EXCLUSIONS_MAX} 帧）且只读；取不到 = 空数组（不掩盖停因）。
 */
export function frameExclusionsOf(page: AnyPage, hosts: string[] | null): FrameExclusion[] {
  try {
    const gate = frameGateOf(page as never, hosts);
    if (gate === null) return [];
    return gate.excluded.slice(0, FRAME_EXCLUSIONS_MAX)
      .map((e) => ({ origin: e.origin === "" ? "about:blank" : e.origin, index: e.index }));
  } catch {
    return [];
  }
}

/**
 * 池窗口事实：本步决策池的规模与总帽的关系。同一事实同时进 `why_stuck.evidence` 与交接块
 * 顶层（顶层 `pool_window` 由 `topLiftedFacts` 从证据块同名键提升，两处同源，不是另算的事实；
 * 桥面登记 `exposed` 后经顶层透传）。
 *
 * `at_cap` = `pool_size >= POOL_CAP_ELEMENTS`，**恒等变形，不含额外信息**——真正有信息量的
 * 是 `pool_size` 与"本步用的是哪个帽"。三条边界必须一起读：
 *
 * 1. **窄问弃权路径**（`executionPool=null` ⇒ `lastPool` 留原始池）：未达帽 ⇒ 顺延填充没停，
 *    总帽不可能逐出候选；达帽 ⇒ "可能被截断"。
 * 2. **模型票路径**：`lastPool` 是 `host.filter(原始池)`（剔聚合容器）——原始池 64 触帽后再剔掉
 *    几行 ⇒ `pool_size=50, at_cap:false`，**而帽确实逐出过候选**。所以这里 `at_cap:false`
 *    **不能**证明没被逐出。
 * 3. **宽扫池**（`WIDE_SCAN_POOL_ELEMENTS` 档）规模本就可以超过总帽，而 `cap` 恒报 64——
 *    对宽扫池它是错误事实，`at_cap:true` 读作"≥ 窄帽"，不是"被 64 帽截断"。
 *
 * 被逐出数**不可得**（`EXTRACT_JS` 只返回入选行，不回传 `slice` 之前的行数）：宁可缺字段，
 * 也不拿"观察面行数 − 池行数"这类近似值冒充精确值。要真可行动，得让 `PilotVote` 携带
 * 本步实际用的帽（当前不带），届时再加 `wide` / `narrow_cap` 判别。
 */
export interface PoolWindowFact {
  cap: number;
  pool_size: number;
  at_cap: boolean;
}

/** 池窗口事实的取数口（纯读）：无池 = null（调用方据此不出现该键）。 */
export function poolWindowFactOf(pool: ElemPool | null): PoolWindowFact | null {
  if (pool === null) return null;
  const poolSize = Object.keys(pool).length;
  return { cap: POOL_CAP_ELEMENTS, pool_size: poolSize, at_cap: poolSize >= POOL_CAP_ELEMENTS };
}

/**
 * 交接 evidence 的现场事实装配（inert/禁选/账本/frame/期望页/值需求/落空 hint/停因专属事实）。
 * 值需求只带 label/键/ref，**不带值**（与 resume.value 轨迹只留省略标记同一纪律）。
 * `stopFacts` 缺省 = 空：非对应停因的交接形状逐字节不变。
 */
export function handoffWhyEvidence(a: {
  inertRun: number;
  forbidden: ReadonlySet<string>;
  ledgerEvidence: object;
  framesExcluded: FrameExclusion[];
  expectUrl: string | null;
  valueNeed: { target: string; key: string; ref: string } | null;
  missedHint: string | null;
  /** 停因专属事实（`stopFactsOf` 装配；证据块与交接顶层同源）。 */
  stopFacts?: PilotHandoffStopFacts;
  /** 未预期异常原文（仅 `stuck_inert`；从日志提升为交接证据）。 */
  internalError?: string | null;
  /** 观察等待事实（抽池时目标不可见；只进证据块，不进顶层/桥 cap 表）。 */
  observeWait?: ObserveWaitFact | null;
  /** 池窗口事实（触帽/规模；同时进证据块与交接块顶层，顶层由同一批事实提升、桥面经顶层透传）。null/缺省 = 键不出现。 */
  poolWindow?: PoolWindowFact | null;
}): Record<string, unknown> {
  const facts = a.stopFacts ?? {};
  // 落空点名的**形状**判别（确定性词法事实，与"页面上没有这个元素"分开）：只有点名本身
  // 不在 6 形状闭集里才出现；合法形状落空（`#nope`）不带这个键。
  const missedShape = a.missedHint === null ? null : describeIllegalHintShape(a.missedHint);
  return {
    inert_run: a.inertRun,
    forbidden: [...a.forbidden].slice(0, 40),
    ...(a.ledgerEvidence as Record<string, unknown>),
    ...(a.framesExcluded.length === 0 ? {} : { frames_excluded: a.framesExcluded }),
    ...(a.expectUrl === null ? {} : { expect_url: a.expectUrl }),
    ...(a.valueNeed === null ? {} : { needs_value: a.valueNeed }),
    ...(a.missedHint === null ? {} : { resume_hint: { hint: a.missedHint, missed: true } }),
    ...(missedShape === null ? {} : { resume_hint_shape: clipText(missedShape, HANDOFF_FACT_TEXT_MAX) }),
    ...(a.internalError === null || a.internalError === undefined ? {}
      : { internal_error: clipText(a.internalError, HANDOFF_FACT_TEXT_MAX) }),
    // 越界落地页：给"是哪一步走出信封的"事实，人才能判断是加 host 还是换入口。
    ...(facts.off_envelope === undefined ? {} : { off_envelope: facts.off_envelope }),
    // 导航失败原文：落在 Chrome 错误页时唯一的原文来源（事后读页面拿不到），带码的判据。
    ...(facts.nav_error === undefined ? {} : { nav_error: facts.nav_error }),
    // 模型显式弃权：与"引擎没拿到选择"分开——只有这条能回答"模型看着 N 个候选说不行"。
    ...(facts.model_abstain === undefined ? {} : { model_abstain: facts.model_abstain }),
    // 观察等待：只在真等过时出现（未触发/窗口用完的路径形状不变）。
    ...(a.observeWait === null || a.observeWait === undefined ? {} : { observe_wait: a.observeWait }),
    // 观测体检：`low_confidence` 是三种完全不同的处境共用的一个码，靠这两键分开。
    ...(facts.observation === undefined
      ? {}
      : { observation: facts.observation, low_confidence_kind: lowConfidenceKindOf(facts.observation) }),
    // 池窗口：证据块与交接块顶层同源（顶层由 buildHandoff 从这同一批事实提升）；追加在末尾，既有键的插入序不变。
    ...(a.poolWindow === null || a.poolWindow === undefined ? {} : { pool_window: a.poolWindow }),
  };
}

/** 观测事实取数（纯读）：`lastPool` 是最近一次真抽到的池，`forbidden` 是当轮禁选集。 */
export function observationFactsOf(pool: ElemPool | null, forbidden: ReadonlySet<string>): ObservationFacts {
  const entries = Object.values(pool ?? {});
  return {
    pool_size: entries.length,
    forbidden: forbidden.size,
    empty_labels: entries.filter((e) => e.label === "").length,
  };
}

/**
 * 交接事实的文本上限（顶层投影与外层 cap 表同一界）：停因专属事实与现场定位键都是短文本
 * （浏览器原文 / 落地 URL / 值需求三键 / 落空点名 / 期望页），不清这一段就是几百字符的噪音。
 */
export const HANDOFF_FACT_TEXT_MAX = 300;

/**
 * 停因专属事实的装配（单源）：同一个对象既进 `why_stuck.evidence`，也展开进交接块顶层。
 *
 * **只在对应停因出现**——其它停因返回空对象，交接形状逐字节不变。`gate` 是最近一次
 * 信封/导航失败判定：越界落地 URL 只服务 `host_not_allowed`，错误页原文只服务
 * `unreachable`/`config_error`（两者是不同码，不能互串）。
 *
 * `model_abstain` 只在 `low_confidence` 且模型**显式弃权**时出现：与"引擎没拿到选择"分开，
 * 两者的摘要方向不同（弃权且池里有可用候选 → 先看池里有没有目标元素；没拿到选择 →
 * 该调题面或换问法）。
 */
export function stopFactsOf(a: {
  stop: PilotStopCode;
  gate: EnvelopeStop | null;
  modelAbstain: ModelAbstainFacts | null;
  pool: ElemPool | null;
  forbidden: ReadonlySet<string>;
}): PilotHandoffStopFacts {
  const facts: PilotHandoffStopFacts = {};
  if (a.stop === "low_confidence") {
    facts.observation = observationFactsOf(a.pool, a.forbidden);
    if (a.modelAbstain !== null) facts.model_abstain = a.modelAbstain;
    return facts;
  }
  if (a.stop === "host_not_allowed") {
    const off = a.gate?.offEnvelope ?? null;
    if (off !== null) facts.off_envelope = off;
    return facts;
  }
  if (a.stop === "unreachable" || a.stop === "config_error") {
    const reason = a.gate?.reason ?? null;
    if (reason !== null) facts.nav_error = reason;
  }
  return facts;
}

/**
 * 停因专属事实的**顶层投影**（Agent 可见面）：与 evidence 同源，文本项按
 * `HANDOFF_FACT_TEXT_MAX` 有界化，整数项原样（值域天然有界）；无事实 = 键不出现。
 *
 * 必须放顶层而不是只放 `why_stuck.evidence`：桥面整体丢弃 evidence（只投影交接块白名单），
 * 只有顶层才到得了 Agent 面前。
 */
export function topStopFacts(facts: PilotHandoffStopFacts): Record<string, unknown> {
  return {
    ...(facts.observation === undefined ? {} : { observation: facts.observation }),
    ...(facts.model_abstain === undefined ? {} : { model_abstain: facts.model_abstain }),
    ...(facts.top_k === undefined || facts.top_k.length === 0 ? {} : { top_k: facts.top_k.slice(0, 5) }),
    ...(facts.nav_error === undefined ? {} : { nav_error: clipText(facts.nav_error, HANDOFF_FACT_TEXT_MAX) }),
    ...(facts.off_envelope === undefined ? {} : { off_envelope: clipText(facts.off_envelope, HANDOFF_FACT_TEXT_MAX) }),
  };
}

/** 现场定位键的取数口（证据块与顶层同源；三者各自独立缺省）。 */
export interface HandoffLocatorSource {
  /** 发起方声明的任务页 URL 子串；null = 未声明。 */
  expectUrl: string | null;
  /** 未决值需求（只有 `needs_value` 停因给）；null = 无。 */
  valueNeed: HandoffValueNeed | null;
  /** 上一次 resume 点名落空的原文；null = 未落空。 */
  missedHint: string | null;
}

/**
 * 现场定位键的**顶层投影**（Agent 可见面）：`expect_url`（声明时）/ `needs_value`
 * （`needs_value` 停因）/ `resume_hint`（落空后第一次交接），文本项按
 * `HANDOFF_FACT_TEXT_MAX` 有界化；无事实 = 键不出现（其它情形的交接形状逐字节不变）。
 *
 * 必须放顶层而不是只放 `why_stuck.evidence`：桥面整体丢弃 evidence，只有顶层才到得了
 * Agent 面前——而这三项正是"停在哪、缺什么值、上次点名为什么落空"的判据。
 */
export function topLocatorFacts(a: HandoffLocatorSource): Record<string, unknown> {
  return {
    ...(a.expectUrl === null ? {} : { expect_url: clipText(a.expectUrl, HANDOFF_FACT_TEXT_MAX) }),
    ...(a.valueNeed === null ? {} : {
      needs_value: {
        target: clipText(a.valueNeed.target, HANDOFF_FACT_TEXT_MAX),
        key: clipText(a.valueNeed.key, HANDOFF_FACT_TEXT_MAX),
        ref: clipText(a.valueNeed.ref, HANDOFF_FACT_TEXT_MAX),
      },
    }),
    ...(a.missedHint === null
      ? {}
      : { resume_hint: { hint: clipText(a.missedHint, HANDOFF_FACT_TEXT_MAX), missed: true } }),
  };
}

/**
 * 交接块**顶层可选事实**的单源投影（停因专属事实 + 现场定位键）：两者同一纪律——只在
 * 对应情形出现、文本有界、键集由投影固定（不是"把对象摊平"）。两个组成面各自导出，
 * 供上限表交叉校验与纯函数断言分开钉。
 */
export function topHandoffFacts(facts: PilotHandoffStopFacts, locator: HandoffLocatorSource): Record<string, unknown> {
  return { ...topStopFacts(facts), ...topLocatorFacts(locator) };
}

/**
 * 决策模型的**保留弃权槽** ref（单源 = `src/model/system-one-client.ts` 的 `DECISION_ABSTAIN_REF`）。
 *
 * 证据模块按字面量比对而不是 import：那个模块会把决策客户端/ONNX 一串运行期依赖拖进
 * 交接证据的加载图，而这里只需要一个字符串。改槽名时两处必须同步（单源仍是 system-one-client）。
 */
export const ABSTAIN_REF = "<none>";

/**
 * 弃权票面（纯函数）：`argmax(probs) === "<none>"` 就是"模型看着候选说都不行"的**第二条
 * 证据面**——`saidNone` 只判 `choice`，语料里确有 `top_k[0] === "<none>"` 却没有
 * `model_abstain` 事实的样本。同时取最高非弃权候选分与弃权槽分（摘要带量化证据用）。
 */
export function abstainVoteOf(probs: Record<string, number> | null | undefined): {
  abstained: boolean;
  top: number | null;
  abstain: number | null;
} {
  const entries = Object.entries(probs ?? {}).filter(([, v]) => typeof v === "number" && Number.isFinite(v));
  if (entries.length === 0) return { abstained: false, top: null, abstain: null };
  let bestRef = entries[0]![0];
  let bestScore = entries[0]![1];
  let top: number | null = null;
  let abstain: number | null = null;
  for (const [ref, score] of entries) {
    if (score > bestScore) { bestRef = ref; bestScore = score; }
    if (ref === ABSTAIN_REF) { abstain = score; continue; }
    if (top === null || score > top) top = score;
  }
  return { abstained: bestRef === ABSTAIN_REF, top, abstain };
}

/**
 * 低置信交接的 top-k（纯函数）：从模型的概率分布取前若干个，仅带 ref/label/score。
 * 有界（默认 5 条、label ≤40 字符），无信号/无概率 = null（交接形状不变）。
 *
 * **保留弃权槽不是候选**：`<none>` 是题面上"都不推进"的那一行，不属于元素池——
 * 按 ref 字符串剔除（不是按"该 ref 是否在池里"判：synth 池与真池的规模差异会让
 * 后者变成恒真/恒假）。
 */
export function topPicksOf(
  signal: { probs?: Record<string, number> } | null | undefined,
  pool: ElemPool | null,
  max = 5,
): PilotHandoffTopPick[] | null {
  if (signal === null || signal === undefined) return null;
  const entries = Object.entries(signal.probs ?? {})
    .filter(([ref, v]) => ref !== ABSTAIN_REF && typeof v === "number" && Number.isFinite(v));
  if (entries.length === 0) return null;
  entries.sort((a, b) => b[1] - a[1]);
  const out: PilotHandoffTopPick[] = entries.slice(0, Math.max(1, max)).map(([ref, score]) => ({
    ref: clipText(ref, 24),
    label: clipText(pool?.[ref]?.label ?? ref, 40),
    score: Math.round(score * 1000) / 1000,
  }));
  return out.length === 0 ? null : out;
}

/**
 * `low_confidence` 的三义分类（纯函数，单一出处）：
 *   - `observation-empty`：池里**一个候选都没有**——先查抽取/等渲染，不是问模型的问题；
 *   - `observation-all-forbidden`：抽到了但**全被禁选**——先查为什么都被排除；
 *   - `model-unsure`：池里有可用候选、模型没把握——非弃权路径的方向是调题面/换问法；
 *     显式弃权时目标也可能根本不在池里，方向先看池里有没有目标元素。
 */
export function lowConfidenceKindOf(f: ObservationFacts): LowConfidenceKind {
  if (f.pool_size === 0) return "observation-empty";
  if (f.forbidden >= f.pool_size) return "observation-all-forbidden";
  return "model-unsure";
}

/** 非弃权 `model-unsure` 的处置方向核心（`LOW_CONFIDENCE_DIRECTION` 使用）。 */
const MODEL_UNSURE_DIRECTION = "该调题面或换问法";
/**
 * 显式弃权且池里有可用候选时的方向核心：不自动断言题面不可达——目标在池里才是题面问题
 * （细化题面），不在池里是目标不在当前页（换入口/页面/会话）；判断交给看得到页面与 top-k 的调用方。
 */
const ABSTAIN_GOAL_DIRECTION = "先看池里有没有目标元素";
/**
 * 三档各自的**处置方向**（一档一句人话；键闭集 = `LOW_CONFIDENCE_KINDS`，新增档位必须
 * 同时给出方向，否则编译期报缺键）。摘要进 Agent 上下文，所以写"下一步查什么"，
 * 不写档位名——档位名本身没有行动含义。
 */
const LOW_CONFIDENCE_DIRECTION: Record<LowConfidenceKind, (f: ObservationFacts) => string> = {
  "observation-empty": () => "池里一个候选都没有——先查抽取/等渲染，不要调题面",
  "observation-all-forbidden": (f) => `抽到 ${f.pool_size} 个候选但全部被排除——先查为什么都被排除，不要调题面`,
  "model-unsure": (f) =>
    `池里至少 ${Math.max(1, f.pool_size - f.forbidden)} 个可用候选、模型给分低于闸门——这才${MODEL_UNSURE_DIRECTION}`,
};

/**
 * 弃权方向句（**只用中文**：桥面 300 字符预算下，最坏拼装 = where 148 + 死目标 102，
 * 只剩 ~50 字符；英文版约 367 字符会被桥截断）。按事实分流：
 *   - 池里有可用候选、模型弃权、无到站证据：方向是「先看池里有没有目标元素」——目标在池里
 *     才是题面不可达（细化题面），不在池里是目标不在当前页（换入口/页面/会话）；引擎没有
 *     可靠的语义匹配，不自动二选一。同时保住弃权证据（候选数 + 最高候选分/弃权槽分）；
 *     整句「池里至少 N 个可用候选、模型给分低于闸门」描述的是非弃权路径，显式弃权
 *     的现场事实是弃权票面，不照搬"给分低于闸门"；
 *   - 池召回（空池/全禁选）：先核对是否已达成，再查池召回。
 * 具体调用形状（resume{goal} / finish / 换入口）由 `unblock` 行承载，摘要不重复。
 */
function abstainDirectionOf(a: {
  observation: ObservationFacts | null;
  abstainScores?: { top: number; abstain: number } | null;
}, modelUnsureAbstain: boolean): string {
  const seen = a.observation === null ? "" : `${String(a.observation.pool_size)} 候选不推进`;
  const scores = a.abstainScores === null || a.abstainScores === undefined
    ? ""
    : `，最高 ${a.abstainScores.top.toFixed(2)}、弃权 ${a.abstainScores.abstain.toFixed(2)}`;
  const head = seen === "" ? `模型明确弃权${scores}` : `模型明确弃权（${seen}${scores}）`;
  const direction = modelUnsureAbstain ? ABSTAIN_GOAL_DIRECTION : "先核对是否已达成，再查池召回";
  return `：${head}——${direction}`;
}

/**
 * 观察等待的方向句：回答"下一步查什么"——目标曾在 DOM 但不可见、等到窗口结束仍没出现，
 * 方向是动画/iframe/换入口，**不是**调题面（题面再改也不会让隐藏目标出现）。等待后已
 * 可见而模型仍弃权时，方向回到"先核对是否已达成"。
 */
function observeWaitDirectionOf(f: ObserveWaitFact): string {
  return f.found
    ? `：已等 ${String(f.waited_ms)} ms、隐藏目标已可见但模型仍弃权——先核对是否已达成，再查入口（不是调题面）`
    : `：已等 ${String(f.waited_ms)} ms、探测到隐藏目标仍未可见——查动画/iframe/换入口，不要调题面`;
}

/**
 * 停因摘要（`why_stuck.summary` 的单源拼装）：**停因码恒在行首**（结构可解析，闭集值），
 * 其后是停驶页锚点与低置信档位的处置方向，`dead target` 事实只在账本有死目标时追加。
 *
 * 摘要会进 Agent 上下文且有 300 字符上限（桥面 `BRIDGE_HANDOFF_CAPS.summaryMaxChars`）：
 * 除停驶页 URL 外不放随时间漂移的内容（时间戳/随机 id）——同一现场的两次交接必须同文。
 */
export function whyStuckSummary(a: {
  stop: PilotStopCode;
  step: number;
  url: string;
  /** 观测事实（只有 `low_confidence` 停因给）；null = 本停因不分类。 */
  observation: ObservationFacts | null;
  /** 已命名的前置条件：modal 的方向是"关遮罩"，不是"调题面"。 */
  precondition?: "all-forbidden" | "modal-blocking" | null;
  /** 账本里的死目标事实（连续驱动同一目标而信号未成立）；null = 无。 */
  loopTrip: { desc: string; tries: number } | null;
  /** 路线事实（账号墙/跨站）：有值时方向改走路线分支，不再套低置信的"调题面"。 */
  routeKind?: "account-wall" | "off-site" | "on-route" | "unknown" | null;
  /** 动作前否决（页面没离开任务域）——方向是"给授权/换目标"，绝不说"回任务页"。 */
  blockedBefore?: boolean;
  /** 到站停（声明锚点）：方向是"完成信号"，不是"调题面/查抽取"。 */
  arrivalSuspected?: boolean;
  /**
   * 模型**显式弃权**（`model_abstain` 事实，或概率头 argmax 落在保留弃权槽）：方向按池构成
   * 分流——池召回（空池/全禁选）是"先核对是否已达成，再查池召回"；池里有可用候选
   * （`model-unsure`）且无到站证据时方向是「先看池里有没有目标元素」（目标在池里才是
   * 题面不可达；不在池里是目标不在当前页）。到站证据在优先级链最前，已达成不会被引向细化。
   */
  modelAbstained?: boolean;
  /** 弃权票面（最高非弃权候选分 / 弃权槽分）：只有概率面可得时给，摘要据此带上量化证据。 */
  abstainScores?: { top: number; abstain: number } | null;
  /** 观察等待事实（仅 `low_confidence` 用它的方向句：动画/iframe/换入口，不调题面）。 */
  observeWait?: ObserveWaitFact | null;
  /** 账本里"动作失败于被遮挡"的现场：摘要据此点名目标与已试次数（点了点不动 ≠ 模型不敢选）。 */
  coveredFailure?: { desc: string; tries: number; outcome: string } | null;
}): string {
  const where = `${a.stop} @ step ${a.step}${a.url === "" ? "" : ` (${clipText(a.url, 120)})`}`;
  const routeDirection = a.routeKind !== "account-wall" && a.routeKind !== "off-site"
    ? null
    : a.routeKind === "account-wall"
      ? (a.blockedBefore === true
        ? "：候选是登录/SSO 入口且未授权——动作未发出、页面没离开，需要登录就在 CLI 声明 --allow-login-wall，否则换任务域内的目标"
        : "：已落在账号域（登录/SSO 不作为驾驶面）——回任务页，或在 CLI 声明 --allow-login-wall")
      : "：已走出任务站（跨站落地）——回任务页，不要把题面写成站点名";
  const arrivalDirection = a.arrivalSuspected === true
    ? "：已到站（完成只认信号）——声明 --final-signal 后 finish 验信号才会 pass，不要调题面/查抽取"
    : null;
  const lowConfidenceKind = a.observation === null ? null : lowConfidenceKindOf(a.observation);
  // 弃权且池里有可用候选：模型弃权、无到站证据——方向是「先看池里有没有目标元素」，
  // 不自动断言题面不可达；弃权证据（候选数/票面分）留在摘要里（300 字符界下塞不下完整 model-unsure 整句）。
  const modelUnsureAbstain = a.modelAbstained === true
    && a.arrivalSuspected !== true && lowConfidenceKind === "model-unsure";
  const abstainDirection = a.modelAbstained === true ? abstainDirectionOf(a, modelUnsureAbstain) : null;
  const observeDirection = a.stop !== "low_confidence" || a.observeWait === null || a.observeWait === undefined
    ? null : observeWaitDirectionOf(a.observeWait);
  const direction = arrivalDirection !== null
    ? arrivalDirection
    : routeDirection !== null
    ? routeDirection
    : a.precondition === "modal-blocking"
    ? "：动作被弹层/遮罩遮挡——先关闭遮罩或换入口，不要调题面"
    : observeDirection !== null
    ? observeDirection
    : abstainDirection !== null
    ? abstainDirection
    : a.observation === null || lowConfidenceKind === null
      ? ""
      : `：${LOW_CONFIDENCE_DIRECTION[lowConfidenceKind](a.observation)}`;
  const trip = a.loopTrip === null ? "" : ` — dead target: "${clipText(a.loopTrip.desc, 40)}"`
    + ` driven ${String(a.loopTrip.tries)} time(s) without the signal holding`;
  const covered = a.coveredFailure === null || a.coveredFailure === undefined ? ""
    : ` — 目标 "${clipText(a.coveredFailure.desc, 40)}" 已试 ${String(a.coveredFailure.tries)} 次、`
      + `outcome=${a.coveredFailure.outcome}（点了点不动，不是模型不敢选）`;
  return `${where}${direction}${trip}${covered}`;
}

/** 停驶现场四件套：各自独立落盘、独立失败、独立缺字段。 */
export async function handoffEvidence(a: {
  page: AnyPage;
  outDir: string;
  stepCount: number;
  /** 本 run 内第几次交接（运行时的 `handoffCount`，唯一出处；与 `pilot-end.handoffs` 同源）。 */
  handoffCount: number;
  lastPool: ElemPool | null;
  observe: PilotObserve;
  /** 多段会话的段标签：文件名前缀 `handoff-<tag>-<step>-h<N>`；缺省 = 不带段前缀。 */
  artifactTag?: string;
}): Promise<PilotHandoff["evidence_refs"]> {
  const { page, outDir, stepCount, handoffCount, lastPool, observe } = a;
  const tag = a.artifactTag === undefined || a.artifactTag === "" ? "" : `${a.artifactTag}-`;
  // 序号取交接计数而不是 step：`redirect` 换目标不换步，一个 step 可以交接多次，只按 step
  // 命名会让后一次覆盖前一次，`evidence_refs` 于是指向别的目标的现场。
  const stem = `handoff-${tag}${stepCount}-h${handoffCount}`;
  const refs: PilotHandoff["evidence_refs"] = {};
  try {
    const shot = path.join(outDir, `${stem}.png`);
    await bounded(() => page.screenshot?.({ path: shot }), 5000);
    refs.screenshot = shot;
  } catch { /* 截图失败不掩盖停因 */ }
  try {
    const dom = path.join(outDir, `${stem}.dom.html`);
    // DOM 读取有界（卡死页面不能拖住交接）：bounded 是弃值 race，这里要拿回文本，
    // 用 Promise.race 自己兜超时；失败/无 content = 如实缺字段。
    const html = await Promise.race([
      Promise.resolve().then(() => page.content?.() ?? "").catch(() => ""),
      sleep(5000).then(() => ""),
    ]);
    if (html !== "") {
      fs.writeFileSync(
        dom,
        html.length > DOM_SNAPSHOT_CAP_BYTES
          ? `${html.slice(0, DOM_SNAPSHOT_CAP_BYTES)}\n<!-- truncated: ${html.length} bytes total -->`
          : html,
        "utf8",
      );
      refs.dom = dom;
    }
  } catch { /* DOM 落盘失败不掩盖停因 */ }
  try {
    if (lastPool !== null) {
      const p = path.join(outDir, `${stem}.pool.json`);
      fs.writeFileSync(p, JSON.stringify(lastPool, null, 2), "utf8");
      refs.pool_snapshot = p;
    }
  } catch { /* 池快照失败不掩盖停因 */ }
  try {
    const obs = await observe({ max: 120 });
    const p = path.join(outDir, `${stem}.observe.json`);
    fs.writeFileSync(p, JSON.stringify(obs, null, 2), "utf8");
    refs.observe = p;
  } catch { /* observe 失败如实缺字段 */ }
  return refs;
}

/**
 * agent 驾驶的步间候选投影：observe 契约行的 ref/tag/label/hint_candidates 有界子集
 * （Agent 照抄 hint_candidates 进 resume.hint 即确定性执行）。observe 失败 = 空候选，
 * Agent 仍可读证据目录/redirect/abort。
 */
/**
 * agent 驾驶的步间投影（`--driver agent`）：候选行有界投影后经 respond 写出；浏览器已死 =
 * 空候选（投影失败不掩盖收尾）。与 `handoffEvidence` 同族：每件事实独立失败，不抛整块。
 */
export async function emitStepRequest(args: {
  respond: (obj: Record<string, unknown>) => void;
  page: AnyPage | null;
  observe: PilotObserve;
  lastPool: ElemPool | null;
  goal: string;
  step: number;
}): Promise<void> {
  const view = args.page === null
    ? { url: "", poolSize: 0, candidates: [] as Array<Record<string, unknown>> }
    : await agentStepCandidates({ page: args.page, observe: args.observe, lastPool: args.lastPool });
  args.respond({
    type: "step_request", unsolicited: true, pilot: true, driver: "agent",
    step: args.step, goal: args.goal, url: view.url, pool_size: view.poolSize, candidates: view.candidates,
  });
}

export async function agentStepCandidates(a: {
  page: AnyPage;
  observe: PilotObserve;
  lastPool: ElemPool | null;
}): Promise<{ url: string; poolSize: number; candidates: Array<Record<string, unknown>> }> {
  const { page, observe, lastPool } = a;
  let url = "";
  const candidates: Array<Record<string, unknown>> = [];
  let poolSize = lastPool === null ? 0 : Object.keys(lastPool).length;
  try {
    url = urlOf(page);
    const obs = await observe({ max: STEP_REQUEST_OBSERVE_MAX });
    poolSize = obs.counts?.elements ?? poolSize;
    for (const el of obs.elements ?? []) {
      if (!isObj(el)) continue;
      const row: Record<string, unknown> = {};
      for (const k of ["ref", "tag", "label", "hint_candidates"] as const) {
        const v = (el as Record<string, unknown>)[k];
        if (v !== undefined) row[k] = v;
      }
      if (Object.keys(row).length > 0) candidates.push(row);
    }
  } catch { /* observe 失败 = 空候选：如实投影，Agent 仍有 redirect/abort 出口 */ }
  return { url, poolSize, candidates };
}

/* ------------------------------------------------ 结束态可见性（evidence-only，不改驾驶行为） */

/** weak_picks 上限（有界证据：够解释最近的回退，不膨胀交接块）。 */
export const WEAK_PICKS_MAX = 6;
/** weak_picks 目标文本上限（与驾驶轨迹的 40 字截断同口径；截断唯一出处 = support/text.ts）。 */
const WEAK_TARGET_MAX = 40;

/**
 * 低置信模型票筛选（纯函数）：只收 **model** 票且 `conf < floor`（缺省 = 全局单源 `DEFAULT_CONF_FLOOR`，
 * 静态阈值——不随 provider 自报刻度漂移，才解释得了"低于文档默认却过了闸"），取最近 ≤6 条。
 * 返回 `undefined` = 无此类票（调用方据此不出现该键，旧形状逐字节不变）。
 * 不判错、不阻断：它只来自票面，与 DOM/页面合法变化无关，因此不会误报"回退"。
 */
export function weakPicksFrom(
  history: ReadonlyArray<{ step?: number; target: string; picked_by?: "rule" | "model"; conf?: number }>,
  opts: { floor?: number; max?: number } = {},
): WeakPick[] | undefined {
  const floor = typeof opts.floor === "number" && Number.isFinite(opts.floor) ? opts.floor : DEFAULT_CONF_FLOOR;
  const max = Math.max(1, Math.min(WEAK_PICKS_MAX, opts.max ?? WEAK_PICKS_MAX));
  const out: WeakPick[] = [];
  for (let i = 0; i < history.length; i += 1) {
    const s = history[i]!;
    if (s.picked_by !== "model") continue;
    const conf = s.conf;
    if (typeof conf !== "number" || !Number.isFinite(conf) || conf >= floor) continue;
    out.push({
      step: typeof s.step === "number" ? s.step : i + 1,
      target: clipText(s.target, WEAK_TARGET_MAX),
      conf,
      picked_by: "model",
    });
  }
  return out.length === 0 ? undefined : out.slice(-max);
}

/**
 * 交接的结束态声明事实：无声明（含空对象）= `null`（结束态**未被验证**的显式 fact）；
 * 有声明 = ≤200 字的有界摘要（声明内容本就来自调用方，不引入新敏感面）。
 */
export function finalSignalFact(spec: Record<string, unknown> | null | undefined, max = 200): string | null {
  if (spec === null || spec === undefined || !isObj(spec) || Object.keys(spec).length === 0) return null;
  try {
    return clipText(JSON.stringify(spec), max);
  } catch {
    return null;
  }
}

/**
 * 驾驶面的**导航信封**判定（轮首与步尾共用；越界返回落地 URL，未越界 null）。
 *
 * 与 run 面 `hostGate`、session 的 `open`/`goto`/`tab` 同一判定：走出 hosts 就不再是任务语境
 * （登录跳转、第三方重定向会把后续模型票带离任务页）。轮首判是为了不拿漂走后的候选问模型；
 * 步尾判是为了把"是哪一步走出的"写进交接证据。
 */
export function envelopeEscape(url: string, hosts: string[] | null): string | null {
  if (hosts === null || hosts.length === 0) return null;
  return disallowedHost(url, hosts) === null ? null : url;
}

/** 信封/导航判定的一次结果：停因 + 交接证据（`offEnvelope` 只在真越界时给）。 */
export interface EnvelopeStop {
  stop: PilotStopCode;
  offEnvelope: string | null;
  reason: string | null;
}

/**
 * 信封或**导航失败**判定（轮首/步尾/finish 共用）。
 *
 * 落在 Chrome 错误页不等于越界：错误页 URL 的 host 是 `chromewebdata`，拿它判信封会把
 * 「网络不通」说成「走出 hosts」。错误页一律先还原原文再按引擎既有码归类
 * （`unreachable` = 站点此刻不可达；`config_error` = 端口/URL 等声明问题或原文不可得）。
 */
export async function envelopeStopOf(page: AnyPage, url: string, hosts: string[] | null): Promise<EnvelopeStop | null> {
  if (isChromeErrorPage(url)) {
    const failure = await pageNavError(page);
    return { stop: failure?.code ?? "config_error", offEnvelope: null, reason: failure?.reason ?? null };
  }
  if (envelopeEscape(url, hosts) === null) return null;
  // 浏览器版本差异：有的 Chrome 把中断导航的 URL 报成目标地址而不是 chrome-error://，
  // 也不渲染错误原文。原文可得就按原文归类；文档为空 = 导航没有落地（网络/解析失败），
  // 同样是 unreachable 而不是"走出 hosts"。
  const failure = await pageNavError(page);
  if (failure !== null && failure !== undefined) {
    return { stop: failure.code, offEnvelope: null, reason: failure.reason };
  }
  if (await pageHasNoDocument(page)) {
    return {
      stop: "unreachable", offEnvelope: null,
      reason: "navigation produced no document (network/name resolution failure); "
        + "this browser build hides the chrome error page, so no net::ERR_* text is available",
    };
  }
  return { stop: "host_not_allowed", offEnvelope: url, reason: null };
}

/** 页面是否"没有文档"（错误页的自动化可见形态：body 缺失或正文为空）。读不到 = false（不猜）。 */
async function pageHasNoDocument(page: AnyPage): Promise<boolean> {
  try {
    const empty = await (page as unknown as { evaluate<T>(expr: string): Promise<T> })
      .evaluate<boolean>("document.body === null || (document.body.innerText || '').trim() === ''");
    return empty === true;
  } catch {
    return false;
  }
}

/**
 * 信封判定的**页面取址体**（轮首与 finish 共用）。
 *
 * 取址失败 = null（不越界）：页面已死由既有 `browser_dead` / 信号不成立路径如实收口，
 * 不把「读不到 URL」冒充成「越界」（那会把死页诊断成信封问题，解锁建议也就指向错处）。
 */
export async function envelopeStopNow(
  page: () => Promise<AnyPage>,
  hosts: string[] | null,
): Promise<EnvelopeStop | null> {
  try {
    const p = await page();
    return await envelopeStopOf(p, urlOf(p), hosts);
  } catch {
    return null;
  }
}

/**
 * 最终信号的判定体（`--final-signal` 每轮判与 `finish` 指令共用同一实现）。
 *
 * 只回答"此刻是否成立"，**不判完成**：pilot 的正因收尾是 `final_signal_held`，
 * 信号不成立只是继续驾驶。页面已死/信号形状非法一律 false（不抛）。
 */
export async function finalSignalHeldImpl(
  spec: Record<string, unknown> | null | undefined,
  page: () => Promise<AnyPage>,
  hosts: string[] | null,
): Promise<boolean> {
  if (spec === null || spec === undefined || !isObj(spec) || Object.keys(spec).length === 0) return false;
  try {
    return await checkSignal(await page() as never, spec as SignalSpec, { hosts });
  } catch {
    return false;
  }
}
