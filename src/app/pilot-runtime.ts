/**
 * `amber pilot` 运行时——**模型驾驶走查面**（PW2；方案见 docs/PILOTED_WALKTHROUGH_PLAN.md）。
 *
 * 定位（与 session 同一份纪律的第三种面）：session 是「人一行一行试探」（authoring 面，决策
 * 模型零参与）；run 是「冻结计划 + 运行时消歧」（执行面，模型只票元素）；pilot 是「决策模型
 * 逐步投票驾驶 + Agent 兜底接管」——走查阶段的模型主控面。
 *
 * 同源纪律（红线①：模型只投票不生成）：
 *   - 驾驶问句 = `mw.pickProposal`（池内闭集 ref 投票；绝不生成自由文本动作）；
 *   - 规则档先行：`affordanceRule`/`navRule` 命中即确定性执行（零模型），与 run 同一序；
 *   - 低置信回流与 run 同序（红线②「不提前弹人」）：gated 意见先付一次宽扫重问（宽池真变大才
 *     重问），仍不过闸才 low_confidence 交接；弃权（choiceRef=null）同源，直接停不走宽扫；
 *   - 执行 = `mw.actOnce`（与 session.act / run 命令步同一条解析与执行链）；
 *   - 完成只认信号：`checkSignal`（--final-signal 每轮判 + finish 指令声明后验证，
 *     成立才记 final_signal_held）；产物恒带 `pilot:true`——走查证据，不冒充 run 结论；
 *   - 值不猜：fill/select 缺值 = `needs_value` 停 → 只接受 Agent resume 显式给值。
 *
 * 兜底协议（红线②：触发确定性）：停因闭集见 pilot-contract.ts；停止时投影 `PilotHandoff`
 * （intervention 合同形状），stdin JSONL 只认 resume/redirect/finish/abort。单行失败纪律与
 * session 同源：坏行只回执一条错误、继续等下一条；只有 finish(成立)/abort/EOF 关闭会话。
 */
import path from "node:path";
import { buildMiddleware } from "./middleware-factory.ts";
import { createCtx, type Ctx } from "./ctx.ts";
import { ensureDir } from "../support/amberflow-home.ts";
import { NAVIGATION_GOTO_TIMEOUT_MS } from "../support/tuning.ts";
import { parseRunDefaults } from "../support/run-defaults.ts";
import { inputsSha256, newTrace, sha256, writeTrace } from "./trace.ts";
import { MockAuditor } from "../engine/audit.ts";
import {
  BrowserMiddleware, browserSession, disallowedHost,
  type AnyPage, type BrowserSession, } from "../engine/executor.ts";
import { elemFamily, esig, urlOf } from "../engine/extraction.ts";
import type { Elem, ElemPool } from "../engine/elem-model.ts";
import { suggestHints } from "../engine/rules.ts";
import { pickRejection } from "../engine/executor-actionability.ts";
import { DEFAULT_SETTLE, settle } from "../engine/settle.ts";
import { transportPoolStopCode } from "../engine/transport-failures.ts";
import {
  activeProviderInfo, applySpecToRuntime, resolveProviderSpec, } from "../model/decision-provider.ts";
import { errMsg, isDeadPageError } from "./session-runtime-contract.ts";
import { walkTree, type StateOutcome, type TreeHandler } from "../engine/decision-tree.ts";
import {
  applyPick, BROWSER_TREE, pageWallBlocked, ruleEligibleRefs, ruleRefOf,
  type BrowserStateId, type DriveBoard, type DrivingStep, type PickAuthority, type PickEvidence,
} from "./pilot-tree.ts";
import {
  allowLoginWall, classifyPool, expectArrivalHit, matchFace, pageRouteOf, routeEligible,
  type RouteClass,
} from "./pilot-route.ts";
import { modelVote } from "./pilot-vote.ts";
import { bindValueFor, valueNeedOf, type ValueNeed } from "./pilot-value-need.ts";
import { clipText } from "../support/text.ts";
import {
  emitStepRequest as emitStepRequestEvidence, envelopeStopNow, envelopeStopOf, finalSignalHeldImpl,
  frameExclusionsOf, handoffEvidence,
} from "./pilot-evidence.ts";
import { handlePilotLine, type PilotCommandTarget } from "./pilot-commands.ts";

import { buildHandoff } from "./pilot-handoff.ts";
import { denyByPolicy } from "./pilot-deny.ts";
import { resumePickOf } from "./pilot-resume.ts";
import { poolForDriveOf } from "./pilot-pool.ts";
import { verifyStepApplied } from "./pilot-verify.ts";
import { runAttachStart } from "./pilot-attach.ts";
import { arrivalSuspectedOfPage } from "./pilot-arrival.ts";
import { evaluateIntent } from "./pilot-intent.ts";
import { PilotTraceWriter } from "./pilot-trace-writer.ts";
import {
  PILOT_ATTEST_TTL_MS, PILOT_AWAIT_ATTEST, PILOT_AWAIT_CONSULT, PILOT_AWAIT_PICK,
  PILOT_DEFAULT_SUPERVISION, drivingGoalText, pilotExitCode,
  type PilotEffectivePolicy, type PilotHandoff, type PilotConsultKind, type PilotRecordLine, type PilotStopCode,
} from "./pilot-contract.ts";
import { degradedOf } from "./pilot-degraded.ts";
import { waiverFor } from "./pilot-policy.ts";
import { pilotEndSummary, writePilotEnd } from "./pilot-end.ts";
import { policyRefusedFor } from "./pilot-attribution.ts";
import { PilotRuntimeState } from "./pilot-runtime-state.ts";
import {
  answerPilotConsult, expirePilotConsult, maybeOpenPilotConsult, resolveApprovedPilotConsult,
} from "./intervention-adapter.ts";
export type { PilotSink } from "./pilot-runtime-state.ts";
const MAX_LABEL = 40;
/** 动作目标上限：与 hint 匹配口径一致（`full_label` ≤200）。`label` 只是模型视图的 40 字前缀，
 *  拿它当动作目标会在长标签上精确匹配落空——跨 frame/AX 长标签元素尤其常见。 */
const MAX_HINT = 200;
export class PilotRuntime extends PilotRuntimeState implements PilotCommandTarget {
  respond(obj: Record<string, unknown>): void {
    this.sink.respond(obj);
  }
  valueNeedKey(): string | null {
    return this.valueNeed === null ? null : this.valueNeed.key;
  }
  policyOf(): PilotEffectivePolicy | null {
    return this.effectivePolicy;
  }
  /** 驾驶面 middleware（惰性建）。公开是给证据/校验面读同一份实例，不是给状态改它。 */
  mw(): BrowserMiddleware {
    if (this.mwHolder === null) {
      const { defaults } = parseRunDefaults(this.opts.env ?? process.env);
      this.mwHolder = buildMiddleware({ face: "pilot", confirmPolicy: { kind: "default-deny" }, options: {
        modelId: this.checkpointId,
        auditor: new MockAuditor(),
        hosts: this.hosts,
        maxSteps: this.maxSteps,
        reobserve: true,
        settle: DEFAULT_SETTLE,
        confFloor: this.confFloor,
        ...(defaults.ambiguousOrdering === undefined ? {} : { ambiguousOrdering: defaults.ambiguousOrdering }),
        ...(defaults.idFallback === undefined ? {} : { idFallback: defaults.idFallback }),
        ...(defaults.actPoolCap === undefined ? {} : { actPoolCap: defaults.actPoolCap }),
        ...(defaults.poolQuotaMode === undefined ? {} : { poolQuotaMode: defaults.poolQuotaMode }),
      } });
    }
    return this.mwHolder;
  }
  private ctx(): Ctx {
    if (this.ctxHolder !== null) return this.ctxHolder;
    const trace = newTrace({
      app: `pilot:${this.runId}`,
      script_sha256: sha256("amber-pilot"),
      inputs_sha256: inputsSha256({ goal: this.opts.goal }, this.hosts ?? []),
    });
    this.traceRef = trace;
    this.ctxHolder = createCtx({
      pack: { id: `pilot:${this.runId}`, goal: this.opts.goal, hosts: this.hosts },
      slots: {},
      runtime: { outDir: this.outDir, runId: this.runId, today: "" },
      ensureSession: async () => this.ensureSession(),
      mw: () => this.mw(),
      trace,
      verbose: this.opts.verbose === true,
    });
    return this.ctxHolder;
  }
  private async ensureSession(): Promise<BrowserSession> {
    if (this.session === null) {
      // 注入会话 = 宿主已经起好浏览器：不打印启动行，也不把启动失败算成 pilot 的导航失败。
      if (this.opts.sessionFactory !== undefined) {
        this.session = await this.opts.sessionFactory();
      } else {
        this.log(`starting ${this.opts.headful === true ? "headful" : "headless"} browser`);
        this.session = await browserSession(this.opts.headful !== true, null, null, null);
      }
    }
    return this.session;
  }
  async page(): Promise<AnyPage> {
    const s = await this.ensureSession();
    return s.page as AnyPage;
  }
  record(line: PilotRecordLine): void {
    // 旁路钩子先走：它的可用性不该被 pilot trace 的写失败连坐。
    if (this.recordSink !== null) {
      try { this.recordSink(line); } catch (e) { this.log(`session record hook failed: ${errMsg(e)}`); }
    }
    this.traceWriter?.record(line);
  }
  /**
   * 停驶现场四件套（截图/DOM/池快照/observe）：实现拆在 pilot-evidence.ts
   * （每件独立失败、独立缺字段——一件失败不掩盖停因本身）。
   */
  private async evidenceRefs(page: AnyPage): Promise<PilotHandoff["evidence_refs"]> {
    return await handoffEvidence({
      page, outDir: this.outDir, stepCount: this.stepCount,
      lastPool: this.lastPool, observe: (o) => this.ctx().observe(o),
      // 多段会话：同一 outDir 下按段隔离现场证据文件名（首段 = 旧名）。
      ...(this.opts.artifactTag === undefined ? {} : { artifactTag: this.opts.artifactTag }),
    });
  }
  /** 驾驶问句的 goal 底座（总目标 + 当前页/期望页 + 有界步史；实现见 pilot-contract.drivingGoalText）。 */
  private drivingGoal(url = ""): string {
    return drivingGoalText(this.opts.goal, this.history, url, this.expectUrl ?? "");
  }
  /**
   * 一步驾驶 = **走一遍浏览器决策树**（状态与转移表在 `pilot-tree.ts`，walker 在引擎
   * `decision-tree.ts`）。前置壳（任务页守卫 → 导航信封）由本方法强制、不在应用树里，因此
   * 不可绕过——守卫先于完成裁决与抽池，漂走后的候选不是任务语境。
   * 返回 null = 本轮收尾；PilotStopCode = 停止（兜底协议接管）；PILOT_AWAIT_PICK = agent 步间等待。
   */
  private async driveOnce(): Promise<PilotStopCode | typeof PILOT_AWAIT_PICK | typeof PILOT_AWAIT_CONSULT | null> {
    const page = await this.page();
    const urlNow = urlOf(page);
    this.excludedFrames = [];
    // 任务页守卫（确定性）：发起方声明了 --expect-url 而当前 URL 不含它 = 页面已漂移。
    if (this.expectUrl !== null && !urlNow.includes(this.expectUrl)) return "off_task_page";
    // 导航信封（与 run 面 hostGate 同一判定）：轮首判 = 不拿漂走后的候选问模型。
    const head = await envelopeStopOf(page, urlNow, this.hosts);
    if (head !== null) { this.gate = head; return head.stop; }
    const board: DriveBoard = { page, urlNow, goal: this.drivingGoal(urlNow) };
    // 状态 id → 实现绑定：树的结构是数据，这里只绑定，不承载路由。
    const handlers: Record<BrowserStateId, TreeHandler<DriveBoard>> = {
      select: (b) => this.selectTool(b), resolve: (b) => this.resolveParam(b),
      invoke: (b) => this.invokeAction(b), verify: (b) => this.verifyStep(b),
      handoff: async (b) => ({ stop: b.stopCode ?? "stuck_inert" }),
    };
    const out = await walkTree(BROWSER_TREE, handlers, board, {
      // 预算边界钉在调用方：一次 walk 一次动作尝试（状态再多也不通胀）。
      shouldContinue: () => this.stepCount < this.maxSteps,
    });
    if (out.kind === "suspend") return out.reason === "await-consult" ? PILOT_AWAIT_CONSULT : PILOT_AWAIT_PICK;
    if (out.kind === "stop") return out.code as PilotStopCode;
    return null;
  }
  private async selectTool(b: DriveBoard): Promise<StateOutcome> {
    // 页面级账号墙守卫（**先于**到达判定与一切选点）：已经站在登录/SSO 页、且没声明
    // `account.allow_login_wall` → 本轮不选点、不投票、不动作。同 host 的 /login 同样命中
    // （判据是 URL 特征，不是 host）——跨域跳转也可能由服务端重定向产生，候选级过滤管不到。
    if (pageWallBlocked(b.urlNow, this.effectivePolicy)) {
      this.stopReason = "account_wall_after";
      this.routeFromUrl = this.lastOnRouteUrl;
      this.wallFace = matchFace(b.urlNow);
      return { stop: "off_task_page" };
    }
    // 任务域页面：记住它，动作前否决时 Agent 才能"一键回"。
    if (pageRouteOf(b.urlNow) === "on-route") this.lastOnRouteUrl = b.urlNow;
    const elems = await this.extractPoolForDrive(b.page);
    const poolSize = Object.keys(elems).length;
    // 抽池 0 行 + 主帧抽池 pass 报内建被换：候选面本身坏了，点名/规则/投票都没有意义——零动作即停。
    const poolStop = poolSize === 0 ? transportPoolStopCode(this.mw()._lastFrameFailures) : null;
    if (poolStop === "page_builtins_clobbered") { b.stopCode = poolStop; return { stop: poolStop }; }
    // 候选级分类：一次遍历（纯函数，不重抽/不读 DOM）。所有选点权共用这一份结果——
    // 规则档的准入过滤、模型票的否决都读它，不各写一套词面。
    const classes = classifyPool(elems, b.urlNow);
    // 声明式到站（`expect_arrival`）：墙已判过，这里只比 URL 的 host+path（标题不参与）。
    // 停因仍是 low_confidence + arrival_suspected——到站不等于完成，完成只认信号。
    if (this.expectArrival !== null && expectArrivalHit(b.urlNow, this.expectArrival)) {
      this.arrivalSuspected = true; b.stopCode = "low_confidence";
      return { result: "below-floor" };
    }
    const hint = await this.takeResumeHint(elems, b.page);
    if (hint.kind === "ambiguous") { b.stopCode = "target_ambiguous"; return { result: "ambiguous" }; }
    // Agent 点名 = 一次性授权：点名即执行（含账号墙候选），不花模型票；未执行的批准随之作废。
    if (hint.kind === "picked") { this.consultApproved = null; return this.picked(b, elems, hint.ref, "hint", null, poolSize, classes); }
    // 已批准的 consult（一次性）：在新池按 spec.approve 重定位同一元素再执行；
    // 找不到 = low_confidence（绝不误点别的候选），批准过期 = 回 spec 声明的原停因。
    if (this.consultApproved !== null) {
      const approval = resolveApprovedPilotConsult(this, elems);
      if (approval.outcome === "hit") { this.consultRef = approval.ref; return this.picked(b, elems, approval.ref, "model", null, poolSize, classes); }
      if (approval.outcome === "expired") {
        this.stopReason = "account_wall_before"; this.routeFromUrl = b.urlNow; b.stopCode = "off_task_page";
      } else b.stopCode = "low_confidence";
      return { result: "below-floor" };
    }
    const want = this.retryPick; this.retryPick = null;
    const retryRef = want === null ? undefined : Object.entries(elems).find(([, el]) => el.tag === want.tag
      && esig(el).join("\u0000") === want.sig)?.[0];
    // 回环替代与规则档同一准入：跨站/账号墙候选不能靠"重试"绕回。
    if (retryRef !== undefined && routeEligible(classes.get(retryRef))) {
      this.retryInFlight = true;
      return this.picked(b, elems, retryRef, "retry", null, poolSize, classes);
    }
    // 身份落空不是 retry 回程：清回程标记，后续 inert 回到连续阈值，不能误判成 retry 失败。
    if (want !== null) this.retryPending = false;
    // 规则档只吃 on-route 候选（污染的产生点是 navRule 拿全池做 href 词面匹配，
    // 所以准入必须发生在命中之前，而不是命中之后再否决）。
    const ruleRef = ruleRefOf(this.opts.goal, elems, this.ledger, ruleEligibleRefs(classes));
    if (ruleRef !== null) return this.picked(b, elems, ruleRef, "rule", null, poolSize, classes);
    // agent 驾驶（消融对照臂）：决策权交还 Agent，不发模型票。
    if (this.driverMode === "agent") return { suspend: "await-pick" };
    // 达成态门：没有声明信号、URL/标题命中目标词、可行动行却一个都不相关 = 这页没有推进目标的入口。 不付模型票（让它硬选只会烧 token），交接"疑似已达成"——完成仍只认信号。
    if (this.opts.finalSignal === undefined && await arrivalSuspectedOfPage(b.page, elems, this.opts.goal, b.urlNow)) {
      this.arrivalSuspected = true; b.stopCode = "low_confidence"; return { result: "below-floor" };
    }
    const vote = await modelVote({
      mw: this.mw(), page: b.page, goal: b.goal, elems, forbidden: this.forbidden,
      notes: this.ledger.notesFor(elems), confFloor: this.confFloor, hosts: this.hosts,
      ask: this.askAdapter,
    });
    if (vote.kind === "no_model_runtime") { b.stopCode = "no_model_runtime"; return { result: "no-model" }; }
    this.modelAsks += vote.asked;
    if (vote.pool !== null) this.lastPool = vote.pool;
    if (vote.kind === "low_confidence") {
      // 决策源降级（403/权益/不可达/坏端点）不伪装成低置信：这不是"模型没把握"，一次就如实停。
      if (this.mw().providerDegraded !== "") { b.stopCode = "no_model_runtime"; return { result: "no-model" }; }
      // 弃权的池大小取**本轮驾驶池**（弃权时 vote.pool 为 null，拿它算会把"看着 N 个候选说不行"报成 0）。
      if (vote.abstained === true) this.modelAbstain = { pool_size: poolSize, asks: vote.asked };
      this.lastVoteSignal = vote.signal ?? null; b.stopCode = "low_confidence";
      // 弃权与"没拿到可用选择"分成两个事件：前者是可归因的负面证据，将来的路由落点不同。
      return { result: vote.abstained === true ? "abstain" : "below-floor" };
    }
    // 模型票命中账号墙候选：无授权就否决并停（0 动作、0 新增票）。为什么不"降为再问一次模型"：
    // 题面里没有路线标签，同一枚硬币只会再抛一次，而这次真站的代价是离开任务页 + 上下文重建。
    if (classes.get(vote.ref) === "account-wall" && !allowLoginWall(this.effectivePolicy)) {
      this.stopReason = "account_wall_before"; this.routeFromUrl = b.urlNow;
      const wallEl = elems[vote.ref];
      this.wallFace = matchFace(wallEl?.href_full ?? wallEl?.href);
      // 动作前登录墙咨询：注册表决定 ask/shadow/off（off 时逐字节不变）。
      if (this.maybeConsult("login_wall", wallEl, b.urlNow, {
        trigger: "account_wall_before", wall: this.wallFace, from: b.urlNow,
      })) {
        return { suspend: "await-consult" };
      }
      return { stop: "off_task_page" };
    }
    const evidence: PickEvidence = { ref: vote.ref, conf: vote.conf, shape: vote.shape,
      pool_size: Object.keys(vote.pool).length, via: vote.via };
    return this.picked(b, vote.pool, vote.ref, "model", evidence, Object.keys(vote.pool).length, classes);
  }
  /** 抽池（settle 门 + 与 run 同一条抽取链）并重建本轮禁选集合（实现见 pilot-pool.ts）。 */
  private async extractPoolForDrive(page: AnyPage): Promise<ElemPool> {
    const out = await poolForDriveOf({ mw: this.mw(), page, hosts: this.hosts, ledger: this.ledger });
    this.lastPool = out.elems; this.excludedFrames = out.excludedFrames;
    this.forbidden.clear();
    for (const r of out.forbiddenRefs) this.forbidden.add(r);
    return out.elems;
  }
  /** resume 点名（Agent 兜底）：hint 唯一命中即执行，不花模型票；歧义（签名互异 >1）只停不选、不静默回落；
   *  落空才回落规则档/模型路径。待注入值与点名**一次性消费**（不粘到更晚的点名）。 */
  private async takeResumeHint(elems: ElemPool, page: AnyPage): Promise<{ kind: "none" } | { kind: "miss" }
    | { kind: "ambiguous" } | { kind: "picked"; ref: string }> {
    // 点名/待注入值都是一次性消费：先取走再判（本方法的唯一状态副作用）。
    const hint = this.resumeHint; const value = this.pendingValue;
    this.resumeHint = null; this.pendingValue = null;
    const out = await resumePickOf({
      hint, pendingValue: value, slots: this.slots, elems, page, mw: () => this.mw(),
    });
    this.missedHint = "missedHint" in out ? out.missedHint : null;
    this.stuckHints = out.kind === "ambiguous" ? out.hints : [];
    return out.kind === "picked" ? { kind: "picked", ref: out.ref } : { kind: out.kind };
  }
  private picked(
    b: DriveBoard, pool: ElemPool, ref: string, authority: PickAuthority,
    evidence: PickEvidence | null, poolSize: number, classes: ReadonlyMap<string, RouteClass>,
  ): StateOutcome {
    applyPick(b, pool, ref, authority, evidence, poolSize, classes);
    return { result: "picked" };
  }
  /**
   * 状态 resolve：族判定 → 值绑定。族判定单源 `elemFamily`（textarea/contenteditable/
   * role=textbox|combobox|listbox 都归 fill/select，只看原生 tag 会推成不可执行的 click）。
   * 值不猜（红线②）：值只来自声明 slots 或 resume 显式 value；缺值 = needs_value 交接。
   */
  private async resolveParam(b: DriveBoard): Promise<StateOutcome> {
    const pick = b.pick!;
    const el = pick.pool[pick.ref] as Elem | undefined;
    if (el === undefined) return { stop: "low_confidence" };
    this.lastPickedRef = pick.ref;
    if (pick.by === "model") this.modelPicks += 1; else this.rulePicks += 1;
    const urlBefore = urlOf(b.page);
    const fam = elemFamily(el);
    const op: "click" | "check" | "fill" | "select" =
      fam === "check" ? "check" : fam === "fill" ? "fill" : fam === "select" ? "select" : "click";
    let bind: { value: unknown } | null = null;
    let need: ValueNeed | null = null;
    let drift: { from: string; to: string } | null = null;
    if (op === "fill" || op === "select") {
      need = valueNeedOf(el, pick.ref);
      const prev = this.valueNeed ?? this.lastValueNeed;
      const gate = bindValueFor({ slots: this.slots, need, el, pool: pick.pool, prev });
      if (gate.kind === "needs_value") { this.valueNeed = need; return { stop: "needs_value" }; }
      drift = gate.drift;
      bind = { value: gate.value };
    }
    // 动作解析口径 = hint 匹配口径（`full_label`）：40 字前缀会在长标签上精确匹配落空。
    const targetFull = clipText(String(el.full_label ?? el.label ?? el.text ?? el.tag ?? pick.ref), MAX_HINT);
    const target = clipText(targetFull, MAX_LABEL);
    b.action = { el, op, bind, need, drift, targetFull, target, urlBefore };
    return { result: "bound" };
  }
  /** 把选中的元素滚入视口（离屏救援；一次动作只试一次）。只用 locator.evaluate 的 `scrollIntoView`，
   *  不点、不耗步、不改池；滚动失败按"仍不可达"继续走拒绝路径。 */
  private async scrollPickIntoView(page: AnyPage, el: Elem): Promise<boolean> {
    try {
      const loc = await this.mw()._locatorFor(page, el);
      if (loc === null) return false;
      await loc.evaluate(
        (node: { scrollIntoView(opts?: { block?: string; inline?: string }): void }) => {
          node.scrollIntoView({ block: "center", inline: "center" });
        }, undefined, { timeout: 2000 });
      return true;
    } catch {
      return false;
    }
  }

  /** 状态 invoke：动作前拒绝 → 危险闸门 → 执行。动作类型来自 affordance 族（红线①，永不来自模型文本）；
   *  危险闸门 default-deny（单源 DESTRUCTIVE_PATTERNS，actOnce 不经 run 的风险闸门）。 */
  private async invokeAction(b: DriveBoard): Promise<StateOutcome> {
    const pick = b.pick!;
    const { el, op, bind, need, drift, targetFull, target, urlBefore } = b.action!;
    // 观察侧可照抄候选（导出器写 ctx.hint/ctx.command 用）：同一 `hintMatch` 自证唯一， 有界 ≤4；只进记录/证据，不参与动作语义，也不改变驾驶问句。
    const observeHints = suggestHints(el, pick.pool);
    const stepNo = this.stepCount + 1;
    const retried = this.retryInFlight;
    this.retryInFlight = false;
    // 连续拒绝达阈值 = 如实停（不做无意义重试）。
    if (this.ledger.guardStop(el, target)) { this.retryPending = false; return { stop: "stuck_inert" }; }
    // 动作前快速拒绝（pickRejection）：被覆盖/离屏的选中不执行、不耗步、不烧探针。
    let rejected = await pickRejection(this.mw(), b.page, pick.pool, pick.ref, op);
    // 离屏不是"不可达"，是"还没滚进来"——长页面上目标常在折叠线以下。滚入视口后重判一次；
    // 仍不可命中才禁选。不这么做，pilot 会在任何长页面直接把权交出去（手工 agent 却能先滚动再点）。
    if (rejected === "unhittable:offscreen" && await this.scrollPickIntoView(b.page, el)) {
      rejected = await pickRejection(this.mw(), b.page, pick.pool, pick.ref, op);
    }
    if (rejected !== null) {
      this.modalCovered = rejected.startsWith("unhittable:covered") ? rejected : null;
      this.retryPending = false;
      this.forbidden.add(pick.ref); this.ledger.bump(el, target, rejected); return { result: "rejected" };
    }
    const refused = policyRefusedFor(op, targetFull);
    const currentHost = (() => { try { return new URL(urlBefore).hostname; } catch { return null; } })();
    const waiver = refused === null ? null : waiverFor(this.effectivePolicy, op, targetFull, currentHost, this.waiverUses, refused.key);
    if (waiver !== null) this.waiverUses.set(waiver.key, (this.waiverUses.get(waiver.key) ?? 0) + 1);
    if (refused !== null && waiver === null) {
      this.policyRefused = refused;
      const denied = denyByPolicy({
        goal: b.goal, op, target, ref: pick.ref, el, by: pick.by, authority: pick.authority,
        routeClass: pick.routeClass, evidence: pick.evidence, observeHints, urlBefore,
        stepCount: this.stepCount, inertRun: this.inertRun, history: this.history,
        forbidden: this.forbidden, ledger: this.ledger,
        record: (line) => this.record(line), respond: (event) => this.sink.respond(event),
      });
      this.stepCount = denied.stepCount; this.inertRun = denied.inertRun;
      this.retryPending = false;
      return denied.stop === undefined ? { result: "denied" } : { stop: denied.stop };
    }
    // 决策 ref 执行锁（engine `ActLock`）：按同一轮抽池的身份定位（签名 + 活章双证），不还原 成 label 重解析——同名重复候选（两个 "4.5"）必撞 target_ambiguous，高置信票会被丢弃。
    await this.stateCapture?.before(stepNo, b.page);
    const started = Date.now();
    const out = await this.mw().actOnce(b.page, targetFull, op, bind, "fail", undefined, {
      ...(op === "click" || op === "check" ? { occlusionProbe: true } : {}),
      diagnostics: true,
      lock: { pool: pick.pool, ref: pick.ref, sig: esig(el) },
    });
    if (retried) this.ledger.commitRetry();
    if (out.ok === true) { this.policyRefused = null; this.lastError = null; this.modalCovered = null; }
    const elapsedMs = Date.now() - started;
    const urlAfter = urlOf(b.page);
    await this.stateCapture?.after(stepNo, b.page);
    const approved = this.consultRef !== null && b.pick?.ref === this.consultRef;
    if (approved) this.consultRef = null;
    const step: DrivingStep = { op, target, ref: out.ref ?? null, how: out.how ?? null, ok: out.ok === true,
      ...(approved ? { wall_approved: true as const } : {}),
      changed: out.changed === true, step: this.stepCount + 1, picked_by: pick.by,
      pick_authority: pick.authority, route_kind: pick.routeClass,
      ...(pick.evidence === null ? {} : { conf: pick.evidence.conf }),
      ...(observeHints.length === 0 ? {} : { observe_hints: observeHints }) };
    this.history.push(step);
    this.stepCount += 1;
    this.record({
      i: this.stepCount - 1, ts: new Date().toISOString(), type: "drive", goal: b.goal,
      picked_by: pick.by, pick_authority: pick.authority, route_kind: pick.routeClass,
      ...(pick.evidence === null ? {} : { pick: pick.evidence }),
      ...(retried ? { retried: true as const } : {}),
      ...(waiver === null ? {} : { waiver_used: { pattern: waiver.pattern, scope: waiver.scope, expires: waiver.expires, destructive_key: waiver.destructive_key } }),
      action: {
        ...step, elapsed_ms: elapsedMs,
        ...(out.ok === true ? {} : { code: String(out.stopCode ?? "action_failed") }),
        ...(out.resolved_via === undefined ? {} : { resolved_via: out.resolved_via }),
        ...(drift === null ? {} : { value_target_drift: drift }),
      },
      url_before: urlBefore, url_after: urlAfter,
    });
    this.sink.respond({
      type: "drive", ok: out.ok === true, step: this.stepCount, picked_by: pick.by,
      pick_authority: pick.authority, route_kind: pick.routeClass,
      op, target, ref: step.ref, changed: step.changed, url: urlAfter, elapsed_ms: elapsedMs,
      ...(approved ? { wall_approved: true as const } : {}),     // 仅动作前登录墙批准后的那一步
      ...(drift === null ? {} : { value_target_drift: drift }),   // 只出现在 fill/select 步
      ...(out.resolved_via === undefined ? {} : { resolved_via: out.resolved_via }),
      ...(pick.evidence === null ? {} : { conf: pick.evidence.conf, shape: pick.evidence.shape, pool_size: pick.poolSize, via: pick.evidence.via }),
      ...(waiver === null ? {} : { waiver_used: { pattern: waiver.pattern, scope: waiver.scope, expires: waiver.expires, destructive_key: waiver.destructive_key } }),
    });
    b.step = step;
    b.urlAfter = urlAfter;
    if (out.ok !== true) {
      // 执行失败不立即停：连续落空由 inert 判定兜住（同一元素禁再选）。
      const code = String(out.stopCode ?? "action_failed");
      this.ledger.bump(el, target, `failed:${code}`);
      if (code === "target_ambiguous") {
        // 动作面歧义：把候选的**自证唯一**串留给交接（ref 不进契约）。
        const cands = out.ambiguity?.candidates ?? [];
        this.stuckHints = cands.map((c) => c.suggested_hint).filter((h): h is string => typeof h === "string");
        return { stop: "target_ambiguous" };
      }
      if (code === "needs_value") { if (need !== null) this.valueNeed = need; return { stop: "needs_value" }; }
      // 传输层已判死（内建被换）：重选/重投都没有意义——立即停，不记 inert、不入禁选。
      if (code === "page_builtins_clobbered") { b.stopCode = code; return { stop: code }; }
      if (step.ref !== null) this.forbidden.add(step.ref);
      return { result: "failed" };
    }
    this.ledger.bump(el, target, step.changed === true ? "changed" : "no_change");
    if (step.ref !== null && step.changed !== true) this.forbidden.add(step.ref);
    // 值已消费：值需求与待注入值一起清（下一次 needs_value 重新记录目标）。
    if (need !== null) {
      this.pendingValue = null; this.valueNeed = null;
      this.lastValueNeed = urlBefore === urlAfter ? need : null;   // 换页后同 id 不是同一控件
    }
    return { result: step.changed === true ? "changed" : "no-change" };
  }
  /** 状态 verify：步尾信封 + anti-repeat 记账（判定体在 pilot-verify.ts）。 */
  private async verifyStep(b: DriveBoard): Promise<StateOutcome> {
    const r = await verifyStepApplied({
      page: b.page, urlAfter: b.urlAfter!, hosts: this.hosts, step: b.step!,
      pickRef: b.pick!.ref, pickedEl: b.action!.el, target: b.action!.target, pool: b.pick!.pool,
      forbidden: this.forbidden, ledger: this.ledger, inertRun: this.inertRun,
      retryUsed: this.retryUsed, retryPending: this.retryPending, goal: this.opts.goal,
    });
    if (r.gate !== null) this.gate = r.gate;
    this.inertRun = r.inertRun; this.retryUsed = r.retryUsed; this.retryPending = r.retryPending;
    if (r.stopCode !== null) b.stopCode = r.stopCode;
    if (r.retrySig !== null && r.retryTag !== null) this.retryPick = { sig: r.retrySig, tag: r.retryTag };
    return r.outcome;
  }
  /** checkSignal 验证一条信号声明在当前页是否成立（--final-signal 每轮判与 finish 指令共用）。 */
  async signalHeld(spec: Record<string, unknown>): Promise<boolean> {
    return await finalSignalHeldImpl(spec, () => this.page(), this.hosts);
  }
  private async finalSignalHeld(): Promise<boolean> { return await finalSignalHeldImpl(this.opts.finalSignal, () => this.page(), this.hosts); }
  /** 终点见证应答：approve 前重验信号，过期/reject/信号不再成立都不落终态。 */
  async answerAttest(answer: "approve" | "reject"): Promise<"approved" | "rejected" | "expired" | "stale" | "off_envelope" | "none"> {
    const c = this.attestConsult;
    if (c === null) return "none";
    if (Date.now() > c.deadline_ms) return "expired";
    if (answer === "reject") { this.attestRejected = true; return "rejected"; }
    if (this.attestRejected) return "rejected";
    if (await envelopeStopNow(() => this.page(), this.hosts) !== null) return "off_envelope";
    if (!(await this.finalSignalHeld())) return "stale";
    this.attestApproved = true;
    this.stopCode = "final_signal_held";
    this.finished = true;
    this.attestConsult = null;
    return "approved";
  }
  /** 动作前咨询入口（adapter 裁决 policy/上限/shadow）；shadow 不挂起、返回值不变。 */
  private maybeConsult(kind: PilotConsultKind, el: Elem | undefined, url: string, facts: { trigger: string; wall: string | null; from: string }): boolean {
    return maybeOpenPilotConsult(this, kind, el, url, facts);
  }

  /** 未决 consult 的应答：adapter 记录 rescue outcome；stop 由本方法交接。 */
  async answerConsult(answer: "approve" | "reject"): Promise<"approved" | "rejected" | "expired" | "none"> {
    const d = answerPilotConsult(this, answer);
    if (d.stop !== undefined && d.reason !== undefined) {
      this.stopReason = d.reason;
      await this.handoff(d.stop);
    }
    return d.outcome;
  }

  /* ---------------------------------------------------------------- 兜底协议 */
  /** 停止时投影交接块（intervention 合同形状）并写记录；返回交接块。
   *  停因同时钉进 this.stopCode：无人应答（EOF/idle）时终态摘要不失停因。 */
  private async handoff(stop: PilotStopCode): Promise<PilotHandoff> {
    this.stopCode = stop;
    this.handoffCount += 1;
    const r = await buildHandoff({
      stop, stepCount: this.stepCount, goal: this.opts.goal,
      page: async () => { try { return await this.page(); } catch { return null; } },
      evidenceRefs: (p) => this.evidenceRefs(p), lastPool: this.lastPool,
      forbidden: this.forbidden, history: this.history, ledger: this.ledger, gate: this.gate,
      modelAbstain: this.modelAbstain, signal: this.lastVoteSignal, policyRefused: this.policyRefused, modalCovered: this.modalCovered,
      lastError: this.lastError, inertRun: this.inertRun, excludedFrames: this.excludedFrames,
      expectUrl: this.expectUrl, valueNeed: this.valueNeed, missedHint: this.missedHint,
      finalSignal: this.opts.finalSignal ?? null, arrivalSuspected: this.arrivalSuspected,
      // 路线事实：动作前否决 vs 已撞墙/漂移，解锁方向相反（见 pilot-contract.unblockHintsFor）。
      stopReason: this.stopReason, routeFromUrl: this.routeFromUrl, wallFace: this.wallFace,
      stuckHints: this.stuckHints,
    });
    this.missedHint = null; this.modelAbstain = null; this.lastVoteSignal = null; this.arrivalSuspected = false;
    this.stuckHints = [];
    if (r.abstain) this.abstainCount += 1;
    if (r.precondition) this.preconditionCount += 1;
    this.handoffOpen = r.handoff;
    this.record({ i: this.stepCount, ts: new Date().toISOString(), type: "handoff", handoff: r.handoff, resolved_by: null });
    this.sink.respond({ type: "handoff", unsolicited: true, pilot: true, handoff: r.handoff });
    return r.handoff;
  }
  /**
   * agent 驾驶的步间投影（--driver agent）：候选行拆在 pilot-evidence.ts
   * （observe 契约行的有界子集，hint_candidates 经 hintMatch 自证唯一命中，Agent 照抄进
   * resume.hint 即确定性执行）。不进驾驶轨迹记录（记录的是已执行动作）。
   */
  private async emitStepRequest(): Promise<void> {
    let page: AnyPage | null = null;
    try { page = await this.page(); } catch { /* 浏览器已死：空候选投影 */ }
    await emitStepRequestEvidence({
      respond: (o) => this.sink.respond(o), page,
      observe: (o) => this.ctx().observe(o), lastPool: this.lastPool,
      goal: this.drivingGoal(page === null ? "" : urlOf(page)), step: this.stepCount,
    });
  }
  /** 改道即换语境：步史与禁选清段重新累计（预算不清零——它是已执行驾驶步的事实）。 */
  redirectReset(): void {
    this.history.length = 0;
    this.forbidden.clear();
    this.ledger.clear();
    this.askAdapter.noteRedirect();
    this.lastPool = null;
    this.excludedFrames = [];
    this.inertRun = 0;
    this.handoffOpen = null;
    // 改道即换语境：值需求/待注入值/落空 hint/键漂移现场都失效（新页面的目标不是同一目标）。
    this.valueNeed = null;
    this.pendingValue = null;
    this.missedHint = null;
    this.lastValueNeed = null;
    this.resumeHint = null;
    this.gate = null;
    this.attestConsult = null; this.attestApproved = false; this.attestRejected = false;
    this.pendingConsult = null; this.pendingRescue = null; this.consultTarget = null;
    this.consultApproved = null; this.consultRef = null;
  }
  /** 起飞：解析决策源 → 开入口页 → 驾驶直到停因/预算/信号。 */
  async start(): Promise<void> {
    ensureDir(this.outDir);
    const recordPath = this.opts.record !== null && this.opts.record !== undefined
      ? path.resolve(this.opts.record)
      : path.join(this.outDir, "pilot-trace.jsonl");
    ensureDir(path.dirname(recordPath));
    this.traceWriter = new PilotTraceWriter(recordPath, (l) => this.log(l));
    // 决策源装配（与 run 面同一序列：resolveProviderSpec → applySpecToRuntime）。
    // floor 优先级与 run 同链（app-runner-policy 的 conf_floor）：CLI --conf-floor > provider 自报（ProviderInfo.floor）> 全局缺省（`DEFAULT_CONF_FLOOR`）——mw 惰性构造，此处改写后首个驾驶轮才读。
    try {
      const spec = await resolveProviderSpec(undefined, undefined);
      this.applied = await applySpecToRuntime(spec);
      if (this.opts.confFloor === undefined) {
        const pf = activeProviderInfo()?.floor;
        if (typeof pf === "number" && pf >= 0 && pf <= 1) this.confFloor = pf;
      }
    } catch (e) {
      this.log(`决策源装配失败（继续以 rules-only 探路）：${errMsg(e)}`);
      // 清掉进程内安装：否则同一 lane 进程里的下一次 boot 会串用 provider。
      try {
        await applySpecToRuntime({ kind: "none", name: "none", tier: "off(ablation:rules-only)", ablation: true });
      } catch { /* 清空失败也继续 */ }
    }
    this.degraded = degradedOf(this.applied, "", 0);
    if (this.attached) {
      await this.startAttached();
      return;
    }
    try {
      const page = await this.page();
      const bad = disallowedHost(this.opts.url, this.hosts ?? undefined);
      if (bad !== null) throw new Error(bad);
      await page.goto(this.opts.url, { timeout: NAVIGATION_GOTO_TIMEOUT_MS, waitUntil: "domcontentloaded" });
      try { await settle(page as never); } catch { /* settle 不抛 */ }
      this.excludedFrames = frameExclusionsOf(page, this.hosts);
      this.sink.respond({
        type: "started", ok: true, url: urlOf(page), out_dir: this.outDir,
        ...(this.excludedFrames.length === 0 ? {} : { frames_excluded: this.excludedFrames }),
        ...(this.expectUrl === null ? {} : { expect_url: this.expectUrl }),
      });
    } catch (e) {
      this.finished = true;
      this.stopCode = "browser_dead";
      this.sink.respond({ type: "started", ok: false, code: "browser_dead", reason: errMsg(e) });
      return;
    }
  }
  /**
   * 附着起步（attach seam）：宿主已打开页面——不导航、不 settle，只校验当前页在 hosts
   * 信封内后如实发 `started(attached)`。越界 = 结构化 `config_error` 且停止驾驶：动作/导航
   * 守卫都会拒绝越界 host，继续只会把配置错误拖成驾驶停因，误导兜底方。
   */
  private async startAttached(): Promise<void> {
    const start = await runAttachStart({
      page: () => this.page(), hosts: this.hosts, outDir: this.outDir, expectUrl: this.expectUrl,
      respond: (o) => this.sink.respond(o),
    });
    this.finished = start.finished;
    if (start.stopCode !== null) this.stopCode = start.stopCode;
    this.excludedFrames = start.frames;
  }
  /**
   * 驾驶主循环：每轮先判信封/导航失败、再判最终信号 → 驾驶一步 → 停因投影交接 → 等兜底指令。
   * 返回最终停因（null = 被中断/abort）；agent 模式另返回 PILOT_AWAIT_PICK（等 resume{hint}）。
   */
  async drive(): Promise<PilotStopCode | typeof PILOT_AWAIT_PICK | typeof PILOT_AWAIT_ATTEST | typeof PILOT_AWAIT_CONSULT | null> {
    if (this.attestConsult !== null) return PILOT_AWAIT_ATTEST;   // 见证期间重入只回同一 consult，不继续驾驶
    if (this.pendingConsult !== null) {
      // 未决的动作前 consult：过期走 adapter 的 timeout outcome 落原停因；否则只回同一 consult。
      if (Date.now() <= this.pendingConsult.deadline_ms) return PILOT_AWAIT_CONSULT;
      const expired = expirePilotConsult(this);
      if (expired !== null) { this.stopReason = expired.reason; await this.handoff(expired.code); return expired.code; }
    }
    // 每次进入驾驶轮都清瞬时归因：resume/成功动作不应复用上一段的拒绝/异常。
    this.policyRefused = null; this.lastError = null; this.modalCovered = null;
    this.retryUsed = false; this.retryPending = false; this.retryPick = null; this.retryInFlight = false;
    // 路线事实是"本段停在哪里"的证据：每轮重置，避免上一段的撞墙原因粘到下一次交接。
    this.stopReason = null; this.routeFromUrl = null; this.wallFace = null;
    while (!this.finished && this.stepCount < this.maxSteps) {
      // 信封先于完成裁决：越界页上的「信号成立」不是完成（SSO/第三方页能偶然满足选择器）。
      const first = await envelopeStopNow(() => this.page(), this.hosts);
      if (first !== null) { this.gate = first; await this.handoff(first.stop); return this.stopCode; }
      if (this.opts.intent != null && this.intentResult === null) {
        try { this.intentResult = await evaluateIntent(this.opts.intent, await this.page()); }
        catch { this.intentResult = { status: "undecidable", constraints: [] }; }
      }
      // 完成只认信号（每步动作后判一次；动作前不判——forceAct 语义）。
      if (await this.finalSignalHeld()) {
        this.proof = "predeclared";
        if (this.effectivePolicy?.completion.attest === true && !this.attestApproved) {
          this.attestConsult ??= {
            id: `${this.runId}-attest-${this.stepCount}`, kind: "attest",
            question_digest: clipText(this.opts.goal, 200),
            answer_set: ["approve", "reject"] as const,
            deadline_ms: Date.now() + PILOT_ATTEST_TTL_MS,
            evidence: `final signal held at step ${this.stepCount}`,
          };
          return PILOT_AWAIT_ATTEST;
        }
        this.stopCode = "final_signal_held";
        this.finished = true;
        return this.stopCode;
      }
      let stop: PilotStopCode | typeof PILOT_AWAIT_PICK | typeof PILOT_AWAIT_CONSULT | null = null;
      try {
        stop = await this.driveOnce();
      } catch (e) {
        const msg = errMsg(e);
        if (isDeadPageError(msg)) stop = "browser_dead";
        else {
          // 未预期错误如实投影（不吞）：错误细节进交接块 evidence，停因按兜底档处理。
          this.lastError = msg;
          stop = "stuck_inert";
        }
      }
      this.degraded = this.degraded
        ?? degradedOf(this.applied, this.mw().providerDegraded, this.stepCount, this.mw().rulesOnly, this.mw().configError ?? "");
      if (stop === PILOT_AWAIT_CONSULT) return stop;   // 登录墙咨询：挂起等 answer，不交接
      if (stop === PILOT_AWAIT_PICK) {
        // agent 驾驶的步间等待：投影候选（step_request）后回入口等 resume{hint}；不是停因。
        await this.emitStepRequest();
        return stop;
      }
      if (stop !== null) {
        if (stop === "browser_dead") { this.stopCode = stop; return stop; }
        await this.handoff(stop);
        // 交接后回到等待：入口层把 stdin 交给 command 分派；驾驶暂停由 awaiting 标志表达。
        return stop; // 首个停因即返回；兜底指令经 resumePilot 再进下一轮
      }
    }
    if (this.stepCount >= this.maxSteps && this.handoffOpen === null) {
      this.stopCode = "budget_exceeded";
      await this.handoff(this.stopCode);
      return this.stopCode;
    }
    return this.stopCode;
  }
  /**
   * 兜底指令入口（外部 readline 循环把每行递进来）。单行失败纪律与 session 同源：
   * 空行/坏 JSON/未知指令/被拒指令都只是**单行失败**——回执已发、继续等下一条，不杀会话。
   * 返回 "stay"（继续等）| "drive"（回驾驶轮）| "close"（收尾）。
   */
  async handleLine(line: string): Promise<"stay" | "drive" | "close"> {
    return await handlePilotLine(this, line);
  }
  /**
   * 收尾：产物落盘（trace + 汇总）。终态行 `pilot_end` 只在这里发一条——入口层的
   * idle/中断/异常路径把 {code, reason} 作为 note 并进来，不各自再发一条。
   * 浏览器关闭由入口层负责。
   */
  async finish(stop: PilotStopCode | null, note: { code: string; reason: string } | null = null): Promise<void> {
    const finalStop = this.stopCode ?? stop;
    const cache = this.applied !== null && this.applied.stats !== null ? this.applied.stats() : null;
    // 模型咨询数：provider 在场走它自己的计数（缓存命中也算咨询，与 run 摘要同口径）； 装配失败（rules-only 探路）走本面计数兜底。
    const asks = this.applied !== null && this.applied.asks !== null ? this.applied.asks() : this.modelAsks;
    const failedAsks = this.applied !== null && this.applied.failedAsks != null ? this.applied.failedAsks() : null;
    this.degraded = this.degraded
      ?? degradedOf(this.applied, this.mw().providerDegraded, this.stepCount, this.mw().rulesOnly, this.mw().configError ?? "");
    if (this.opts.intent != null && this.intentResult === null) {
      this.intentResult = { status: "undecidable", constraints: [] };
    }
    const summary = pilotEndSummary({
      finalStop, aborted: this.aborted, proof: this.proof, degraded: this.degraded,
      effectivePolicy: this.effectivePolicy, intent: this.intentResult, supervision: PILOT_DEFAULT_SUPERVISION,
      retries: this.ledger.retryCount(), abstains: this.abstainCount, preconditions: this.preconditionCount,
      stepCount: this.stepCount, maxSteps: this.maxSteps, confFloor: this.confFloor,
      asks, rulePicks: this.rulePicks, modelPicks: this.modelPicks,
      handoffCount: this.handoffCount, fallbackCount: this.fallbackCount, driverMode: this.driverMode,
      failedAsks, cache, url: (() => { try { return urlOf(this.session?.page as never); } catch { return ""; } })(),
      attached: this.attached, expectUrl: this.expectUrl, outDir: this.outDir, note, lastError: this.lastError,
    });
    if (!writePilotEnd(this.outDir, summary as unknown as Record<string, unknown>, this.opts.artifactTag)) this.log("pilot-end write failed");
    this.shadowRecorder?.flush(this.outDir);
    if (this.traceRef !== null) {
      try { writeTrace(path.join(this.outDir, "pilot-trace.json"), this.traceRef); } catch { /* 落盘失败不掩盖停因 */ }
    }
    this.traceWriter?.close();
    this.sink.respond(summary);
  }
  async closeBrowser(): Promise<void> {
    // 宿主拥有浏览器（attach seam）：pilot 的收尾不得关掉宿主仍在用的会话。
    if (this.opts.ownsSession === false) return;
    try { await this.session?.close(); } catch { /* 幂等收尾 */ }
  }
  /** 驾驶是否已被 finish/abort 终结。 */
  get done(): boolean { return this.finished; }
  get stoppedAt(): PilotStopCode | null { return this.stopCode; }
  get exitCode(): number {
    if (this.stopCode !== null) return pilotExitCode(this.stopCode);
    return 3;
  }
}
/** 选项面校验的单一实现在契约模块（本文件只 re-export，公开面不变）。 */
export { validatePilotOptions } from "./pilot-contract.ts";
