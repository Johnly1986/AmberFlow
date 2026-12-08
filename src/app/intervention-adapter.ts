/**
 * 介入 / 救援中断模块 —— 唯一 app ↔ 模块适配层（§2 分层表钦点位）。
 *
 * 设计出处：docs/INTERVENTION_RESCUE_MODULE.md（v2）§2/§3/§8 步 3。
 * 职责（严格限定）：
 *   - 把「谁能应答人工步」的**通道顺序链**（显式 handler > TTY > 无）收敛成单一解析函数，
 *     journey `runManualStep` 与 flow `ctx.manual` 共用同一份选路——「只换确认提供者，
 *     不改判定」的落点；判定（approved→done / declined→原文 / handler 抛错→
 *     `manual_handler_error: ` 原文前缀）全部留在既有调用点，本文件零停因知识。
 *   - 影子模式旁路（§8 步 2 三决定）：开关默认关；开启时只构造 RescueRequest + 记录
 *     计算 outcome，不调任何交互通道、不改任何返回值（recorder 见 intervention-shadow.ts）。
 * 红线（§1）：模块不感知浏览器/meta/flow/DSH；本文件不解释 kind 语义、不渲染文案、
 * 不装信号处理器；StopError 由调用点抛，本文件零停因映射。
 */

import type { RescueKind, RescueOutcome, RescueRequest } from "../support/intervention-contract.ts";
import { OUTCOME_TEXTS, RESCUE_TEXTS } from "../support/intervention-texts.ts";
import { clipText } from "../support/text.ts";
import { shadowRescue } from "../intervention/index.ts";
import type { ShadowRecorder } from "./intervention-shadow.ts";
import { esig } from "../engine/extraction.ts";
import type { Elem, ElemPool } from "../engine/elem-model.ts";
import type { PilotConsult, PilotConsultKind, PilotEffectivePolicy, PilotRecordLine, PilotStopCode, PilotStopReason } from "./pilot-contract.ts";
import { buildLoginWallRescueRequest } from "./intervention-result.ts";
import { createShadowRecorder } from "./intervention-shadow.ts";
// `--rescue` 的 result.rescue 生产面（stop 模式）单列在 intervention-result.ts；本文件做转口，
// 让 app-runner 只依赖唯一适配层（与 shadowManualOutcome 同一个入口）。
export {
  RescueRequestBuilder, buildRescueRequest, journeyRescueInput, lastManualFactsFromTrace,
  rescueField, rescueKindForStopCode,
  type JourneyManualFact, type JourneyToolFact, type LastManualFacts, type RescueField, type RescueInput,
  type RescueRequest,
} from "./intervention-result.ts";

/** RescueKind 品牌化 string——app 层以受控断言落地（与契约注册表同键集）。 */
const ACTION_KIND = "action" as RescueKind;

/** evidence 里 instructions 的摘要上限（≤120 字；红线：evidence 无敏感值）。 */
const INSTRUCTIONS_EVIDENCE_MAX = 120;

function clipInstructionsEvidence(instructions: string): string {
  return clipText(instructions.replace(/\s+/g, " ").trim(), INSTRUCTIONS_EVIDENCE_MAX);
}

/** 人工步现场事实（adapter 视角的最小形状——通道接口不得收 `index`（§7 冻结约束））。 */
export interface ManualStepFacts {
  /** 声明点描述（desc；journey 是声明步、flow 是 ctx.manual 第一参）。 */
  readonly desc: string;
  /** 声明步 id（journey 声明步号/id；flow 恒缺省空——去重键 (run_id, kind, step_id) 用）。 */
  readonly stepId: string;
  /** 指引原文（可为空）。 */
  readonly instructions: string;
  /** 现场页面 URL（可为 null——无 start_url 且未开浏览器）。 */
  readonly pageUrl: string | null;
}

/** 确认提供者解析结果：§4 顺序链（handler > TTY > none）的 app 层投影。 */
export interface ManualApprover {
  /** 通道 id：`handler`（显式注入）/ `tty`（终端在）/ `none`（批处理——立即停，绝不 sleep 等人）。 */
  readonly channel: "handler" | "tty" | "none";
  /** 是否可应答：none = 不可（调用点按既有 needs_human 路径停）。 */
  readonly answerable: boolean;
}

/**
 * 解析人工步的可应答通道（§4 顺序链的 app 层投影；纯函数、无副作用）。
 *
 * 与既有代码的对应关系（不改判定，只收敛选路来源）：
 *   - 显式注入 handler → `handler`（journey 1492-1494 / flow ctx.manual 现状）；
 *   - 无 handler 且 stdin 是 TTY → `tty`（promptManualOnTty 内部自检不变）；
 *   - 都没有 → `none`（非 TTY 无 handler 的既有 needs_human 路径，绝不 sleep 等人）。
 */
export function pickManualApprover(hasHandler: boolean, isTty: boolean): ManualApprover {
  if (hasHandler) return { channel: "handler", answerable: true };
  if (isTty) return { channel: "tty", answerable: true };
  return { channel: "none", answerable: false };
}

/** 影子记录的现场结局（computed outcome 五态映射的输入——由调用点在**既有判定之后**填）。 */
export interface ManualShadowOutcome {
  status: "fulfilled" | "declined" | "timeout" | "cancelled" | "unavailable";
  by: string;
  /** 既有停因原样透传（needs_human / manual_declined / manual_signal_not_held / manual_handler_error）。 */
  legacyStopCode?: string;
}

/**
 * 影子旁路：构造 RescueRequest + 记录计算 outcome（§8 步 2 ①②——不调通道、不改行为）。
 * 开关未开启时 recorder 为 null，本函数为完全空操作（零开销、零产物）。
 * 去重键 = (run_id, kind, step_id)：同一声明点重复记录（幂等重放/handler 重试）只记第一条。
 */
export function shadowManualOutcome(
  recorder: ShadowRecorder | null,
  facts: ManualStepFacts,
  outcome: ManualShadowOutcome,
): void {
  if (recorder === null) return;
  const state = recorder.chain.state;
  if (state.dry) return; // dry/replay 红线：不产生真实求援（双保险；recorder 构造时 dry 恒 false）。
  const stepId = facts.stepId !== "" ? facts.stepId : facts.desc.slice(0, 80);
  if (state.dedupe(ACTION_KIND, stepId) !== null) return; // 同一声明点只记第一条。
  const unblock: string[] = [];
  const instructions = facts.instructions.trim();
  if (instructions !== "") unblock.push(`按说明完成该步后确认：${instructions.slice(0, 80)}`);
  else unblock.push(`完成「${facts.desc.slice(0, 40)}」后在交互终端确认`);
  if (unblock.length < 2) unblock.push("无法完成时放弃（输入 n）：已完成的步骤与证据保留，流程如实停止");
  const seq = state.nextSeq();
  const legacy = outcome.legacyStopCode !== undefined && outcome.legacyStopCode !== "" ? outcome.legacyStopCode : undefined;
  const req: RescueRequest = {
    request_id: `${state.run_id}:${seq}`,
    run_id: state.run_id,
    seq,
    kind: ACTION_KIND,
    mode: "suspend",
    why_stuck: {
      summary: RESCUE_TEXTS.action.summary.length <= 400
        ? RESCUE_TEXTS.action.summary
        : RESCUE_TEXTS.action.summary.slice(0, 400),
      ...(legacy !== undefined ? { stop_code: legacy } : {}),
      step_id: stepId,
      evidence: {
        ...(facts.pageUrl !== null && facts.pageUrl !== "" ? { url: facts.pageUrl } : {}),
        desc: facts.desc.slice(0, 120),
        ...(instructions !== "" ? { instructions: clipInstructionsEvidence(instructions) } : {}),
      },
    },
    what_would_unblock: unblock,
  };
  shadowRescue(recorder.chain, req, { status: outcome.status, by: outcome.by }, legacy);
  state.register(req);
}

/* ---------------------------------------------------------------- pilot 动作前咨询（非阻塞）

 * 会话串行 + `resolveRescue` 同步挂起会死锁：pilot 的通道就是 driver 的挂起/应答，这里只做
 * ①RescueRequest 构造、②目标绑定（esig+tag+step+TTL）、③应答裁决（Outcome→原停因/继续）、
 * ④影子 sidecar（复用 intervention-shadow，不写自造计数）。
 */

/** 动作前咨询的 TTL（login_wall，PM 意见 120s）；attest 仍是 30s。 */
/** login_wall 的 TTL 唯一出处 = 本常量；消费链：`PILOT_CONSULT_RULES.login_wall.ttlMs` → 构造 `deadline_ms`。 */
export const PILOT_LOGIN_WALL_TTL_MS = 120_000;

export interface PilotConsultTarget {
  sig: string;
  tag: string;
  step: number;
  expires_at: number;
}

/** pilot 动作前咨询的 per-kind 规则（数据；runtime 不写各 kind 的 if）。 */
export const PILOT_CONSULT_RULES: Readonly<Record<string, {
  ttlMs: number;
  maxPerSegment: number;
  suppressedBy(policy: import("./pilot-contract.ts").PilotEffectivePolicy | null): boolean;
}>> = {
  login_wall: {
    ttlMs: PILOT_LOGIN_WALL_TTL_MS,
    maxPerSegment: 4,
    suppressedBy: (policy) => policy?.account.allow_login_wall === true,
  },
};

/** 咨询被拒绝/过期时落回的停因（滚段/证据用；与 rescue kind 的 stop_code 同源）。 */
export const PILOT_CONSULT_STOP_CODES: Readonly<Record<string, PilotStopCode>> = {
  login_wall: "off_task_page",
};

export interface PilotConsultOpen {
  consult: PilotConsult;
  target: PilotConsultTarget;
  rescue: RescueRequest;
}

/** 把 rescue 请求投影成对外的 `PilotConsult` 形状（id = request_id）。 */
export function pilotConsultOfRescue(req: RescueRequest, target: PilotConsultTarget): PilotConsult {
  return {
    id: req.request_id,
    kind: "login_wall",
    question_digest: clipText(req.why_stuck.summary, 200),
    answer_set: ["approve", "reject"] as const,
    deadline_ms: target.expires_at,
    evidence: clipText(JSON.stringify(req.why_stuck.evidence ?? {}), 300),
  };
}

/** 构造一次登录墙咨询：rescue 是内部单一事实源，consult 只是对外投影。 */
export function buildPilotLoginWallConsult(input: {
  runId: string; seq: number; el: Elem; url: string; wall: string | null; from: string; ttlMs: number;
}): PilotConsultOpen {
  const label = String(input.el.full_label ?? input.el.label ?? input.el.text ?? input.el.tag ?? "");
  const rescue = buildLoginWallRescueRequest({
    runId: input.runId, seq: input.seq, pageUrl: input.url, wall: input.wall, from: input.from, label,
  });
  const target: PilotConsultTarget = {
    sig: esig(input.el).join("\u0000"), tag: input.el.tag, step: rescue.seq,
    expires_at: Date.now() + input.ttlMs,
  };
  return { consult: pilotConsultOfRescue(rescue, target), rescue, target };
}

/** per-kind 构造（v1 只接了 login_wall；其余 rescue kind 不在 pilot 通道上）。 */
export function buildPilotConsult(kind: string, input: {
  runId: string; seq: number; el: Elem; url: string; wall: string | null; from: string; ttlMs: number;
}): PilotConsultOpen | null {
  return kind === "login_wall" ? buildPilotLoginWallConsult(input) : null;
}

/** 影子 recorder 工厂（sidecar 写 `outDir/rescue-shadow.json`）。 */
export function createPilotShadowRecorder(runId: string): ShadowRecorder {
  return createShadowRecorder(runId);
}

/** 批准后的重定位裁决：在新池按 esig+tag 找同一元素；找不到/过期都不误点。 */
export function resolvePilotConsultTarget(
  target: PilotConsultTarget, elems: ElemPool, now: number = Date.now(),
): { outcome: "hit"; ref: string } | { outcome: "expired" } | { outcome: "missing" } {
  if (now > target.expires_at) return { outcome: "expired" };
  const ref = Object.entries(elems).find(([, el]) => el.tag === target.tag
    && esig(el).join("\u0000") === target.sig)?.[0];
  return ref === undefined ? { outcome: "missing" } : { outcome: "hit", ref };
}

/** 一次 rescue Outcome 的落地：fulfilled = 继续（重定位执行）；其余 = 原停因 + OUTCOME_TEXTS 人话。 */
export type PilotRescueDecision =
  | { action: "continue" }
  | { action: "stop"; stopCode: PilotStopCode; stopReason: PilotStopReason | null; reason: string };

export function recordPilotRescueOutcome(
  req: RescueRequest,
  outcome: RescueOutcome,
  record?: (line: PilotRecordLine) => void,
): PilotRescueDecision {
  const reason = outcome.status === "fulfilled"
    ? outcome.reason
    : OUTCOME_TEXTS[outcome.status] ?? outcome.reason ?? `rescue ${outcome.status}`;
  // i = rescue 的 run 级序号（同段内单调递增、可与 request_id 末段对齐）；step_id 是描述串，不能当行号。
  record?.({ i: req.seq, ts: new Date().toISOString(),
    type: "rescue_outcome", request_id: req.request_id, status: outcome.status,
    ...(reason === undefined ? {} : { reason }) });
  if (outcome.status === "fulfilled") return { action: "continue" };
  return { action: "stop", stopCode: "off_task_page", stopReason: "account_wall_before", reason: reason ?? `rescue ${outcome.status}` };
}

/**
 * 影子旁路：复用 intervention-shadow 的 recorder（写 rescue-shadow.json），不改返回值。
 * `computed_outcome:{status:"timeout",by:"shadow"}` 是**占位语义**（影子期不真正挂起/应答）；
 * 消费侧以 sidecar 的 `request.kind` + `legacy_stop_code` 为准，不看这个占位 outcome。
 */
export function shadowPilotLoginWall(recorder: ShadowRecorder | null, opened: PilotConsultOpen, legacyStopCode = "off_task_page"): void {
  if (recorder === null) return;
  shadowRescue(recorder.chain, opened.rescue, { status: "timeout", by: "shadow" }, legacyStopCode);
  recorder.chain.state.register(opened.rescue);
}

/** pilot 运行时交给 adapter 的 consult 面（字段由 adapter 直接维护；运行时不写 kind if）。 */
export interface PilotConsultRuntime {
  readonly runId: string;
  readonly stepCount: number;
  /** 多段会话的段标签（同一 runId 下 request_id 仍唯一）。 */
  readonly opts: { artifactTag?: string };
  readonly consultCounts: Map<string, number>;
  pendingConsult: PilotConsult | null;
  pendingRescue: RescueRequest | null;
  consultTarget: PilotConsultTarget | null;
  consultApproved: { kind: PilotConsultKind; target: PilotConsultTarget } | null;
  consultRef: string | null;
  rescueSeq: number;
  shadowRecorder: ShadowRecorder | null;
  policyOf(): PilotEffectivePolicy | null;
  record(line: PilotRecordLine): void;
}

/** 动作前咨询的统一入口：policy off/allow 优先/上限/shadow 都在这里裁决，true = 已挂起。 */
export function maybeOpenPilotConsult(
  rt: PilotConsultRuntime, kind: PilotConsultKind, el: Elem | undefined, url: string,
  facts: { trigger: string; wall: string | null; from: string },
): boolean {
  const rule = PILOT_CONSULT_RULES[kind]; const policy = rt.policyOf();
  if (rule === undefined || el === undefined || policy === null || rule.suppressedBy(policy)) return false;
  const mode = (policy.consult as Record<string, string | undefined>)[kind] ?? "off";
  if (mode === "off") return false;
  const runId = rt.opts.artifactTag === undefined ? rt.runId : `${rt.runId}@${rt.opts.artifactTag}`;
  const build = (): PilotConsultOpen | null => buildPilotConsult(kind, {
    runId, seq: rt.rescueSeq + 1, el, url, wall: facts.wall, from: facts.from, ttlMs: rule.ttlMs,
  });
  if (mode === "shadow") {
    const shadowed = build();
    if (shadowed === null) return false;
    rt.rescueSeq = shadowed.rescue.seq;
    rt.shadowRecorder ??= createPilotShadowRecorder(rt.runId);
    shadowPilotLoginWall(rt.shadowRecorder, shadowed);
    return false;
  }
  if ((rt.consultCounts.get(kind) ?? 0) >= rule.maxPerSegment) return false;
  const opened = build();
  if (opened === null) return false;
  rt.rescueSeq = opened.rescue.seq;
  rt.consultCounts.set(kind, (rt.consultCounts.get(kind) ?? 0) + 1);
  rt.pendingConsult = opened.consult; rt.pendingRescue = opened.rescue;
  rt.consultTarget = opened.target; rt.consultApproved = null;
  return true;
}

/** 一次应答的落地：记录 rescue outcome；stop 由调用方交接，continue 只搬一次性批准。 */
export function answerPilotConsult(
  rt: PilotConsultRuntime, answer: "approve" | "reject",
): { outcome: "approved" | "rejected" | "expired" | "none"; stop?: PilotStopCode; reason?: PilotStopReason | null } {
  const c = rt.pendingConsult;
  if (c === null) return { outcome: "none" };
  const rescue = rt.pendingRescue; const target = rt.consultTarget;
  rt.pendingConsult = null; rt.pendingRescue = null; rt.consultTarget = null;
  if (rescue === null) return { outcome: "none" };
  const expired = Date.now() > c.deadline_ms;
  const decision = recordPilotRescueOutcome(rescue, {
    status: expired ? "timeout" : answer === "reject" ? "declined" : "fulfilled", at: Date.now(),
  }, (line) => rt.record(line));
  if (decision.action === "stop") return { outcome: expired ? "expired" : "rejected", stop: decision.stopCode, reason: decision.stopReason };
  if (target === null) return { outcome: "none" };
  rt.consultApproved = { kind: c.kind, target };
  return { outcome: "approved" };
}

/** 轮首过期裁决：timeout outcome → 原停因（不挂住）。 */
export function expirePilotConsult(rt: PilotConsultRuntime): { code: PilotStopCode; reason: PilotStopReason | null } | null {
  const rescue = rt.pendingRescue;
  rt.pendingConsult = null; rt.pendingRescue = null; rt.consultTarget = null;
  if (rescue === null) return null;
  const decision = recordPilotRescueOutcome(rescue, { status: "timeout", at: Date.now() }, (line) => rt.record(line));
  return decision.action === "stop" ? { code: decision.stopCode, reason: decision.stopReason } : null;
}

/** 已批准目标的重定位裁决（一次性；找不到/过期都不误点）。 */
export function resolveApprovedPilotConsult(
  rt: PilotConsultRuntime, elems: ElemPool,
): { outcome: "hit"; ref: string } | { outcome: "expired" } | { outcome: "missing" } {
  const approved = rt.consultApproved;
  rt.consultApproved = null;
  return approved === null ? { outcome: "missing" } : resolvePilotConsultTarget(approved.target, elems);
}
