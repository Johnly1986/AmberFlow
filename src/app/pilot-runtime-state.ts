/**
 * 驾驶运行时的**状态面**（字段 + 构造 + 日志）：与 `PilotRuntime` 的方法面分开成文件，
 * 守"单文件 ≤800 行"的硬上限（拆出的是声明与初始化，不是行为）。
 *
 * 可见性规约：字段一律 `protected`——只有这个文件声明它们，只有子类使用它们；
 * 对外只读面（`stepCount`/`lastPool`/`ledger`/`stopCode` 等）保持 public，别在这里收窄。
 */
import path from "node:path";
import type { BrowserSession, BrowserMiddleware } from "../engine/executor.ts";
import type { ElemPool } from "../engine/elem-model.ts";
import type { AppTrace } from "./trace.ts";
import type { Ctx } from "./ctx.ts";
import { amberflowHome } from "../support/amberflow-home.ts";
import { DEFAULT_CONF_FLOOR } from "../support/config-schema.ts";
import { resolveLocalCheckpoint } from "../model/checkpoint.ts";
import { mergePolicy, pilotPolicyProblem } from "./pilot-policy.ts";
import { expectArrivalProblem, PILOT_DEFAULT_MAX_STEPS, pilotExitCode, type PilotConsult, type PilotConsultKind, type PilotDegraded, type PilotEffectivePolicy, type PilotHandoff, type PilotOptions , type PilotProof, type PilotRecordLine, type PilotStopCode, type PilotStopReason } from "./pilot-contract.ts";
import type { PilotConsultTarget } from "./intervention-adapter.ts";
import type { RescueRequest } from "../support/intervention-contract.ts";
import type { ShadowRecorder } from "./intervention-shadow.ts";
import { PilotLedger } from "./pilot-ledger.ts";
import { PilotAskAdapter } from "./pilot-ask-adapter.ts";
import { PilotStateCapture } from "./pilot-state-capture.ts";
import { PilotTraceWriter } from "./pilot-trace-writer.ts";
import { PilotStateTrace } from "./pilot-state-trace.ts";
import type { TreeStateEvent } from "../engine/decision-tree.ts";
import type { ValueNeed } from "./pilot-value-need.ts";
import type { DrivingStep } from "./pilot-tree.ts";
import type { EnvelopeStop } from "./pilot-evidence.ts";
import type { AppliedSpec } from "../model/decision-provider.ts";
import type { PilotIntentResult } from "./pilot-intent.ts";
import { lastActionNote } from "./pilot-step-note.ts";
import type { ObserveWaitFact } from "./pilot-observe.ts";

/** 驾驶日志/交接的输出面（CLI 注入 stdout JSONL；测试可替换）。 */
export interface PilotSink {
  respond(obj: Record<string, unknown>): void;
}

export abstract class PilotRuntimeState {
  readonly runId: string;
  readonly outDir: string;
  readonly opts: PilotOptions;
  readonly sink: PilotSink;
  readonly hosts: string[] | null;
  /** 已授予的步预算（`continue` 会追加；驾驶循环每次都读它，预算段可变）。 */
  maxSteps: number;
  protected confFloor: number;
  readonly slots: Record<string, string>;
  protected session: BrowserSession | null = null;
  protected mwHolder: BrowserMiddleware | null = null;
  protected ctxHolder: Ctx | null = null;
  protected traceRef: AppTrace | null = null;
  protected traceWriter: PilotTraceWriter | null = null;
  /** 逐状态证据写入器（首次状态求值才创建；与动作行共用 traceWriter 的同一个流）。 */
  private stateTrace: PilotStateTrace | null = null;
  protected readonly recordSink: ((line: PilotRecordLine) => void) | null;
  protected readonly stateCapture: PilotStateCapture | null;
  resumeHint: string | null = null;
  protected lastError: string | null = null;
  protected gate: EnvelopeStop | null = null;
  readonly driverMode: "model" | "agent";
  protected readonly checkpointId: string;
  protected readonly expectUrl: string | null;
  protected readonly attached: boolean;
  protected excludedFrames: Array<{ origin: string; index: number }> = [];
  protected applied: AppliedSpec | null = null;
  lastPool: ElemPool | null = null;
  /** 歧义恢复素材（自证唯一 hint 串；由 resume/act 歧义分支写入，交接后清空）。 */
  stuckHints: string[] = [];
  lastPickedRef: string | null = null;
  valueNeed: ValueNeed | null = null;
  protected lastValueNeed: ValueNeed | null = null;
  pendingValue: string | null = null;
  protected missedHint: string | null = null;
  protected modelAbstain: { pool_size: number; asks: number } | null = null;
  protected lastVoteSignal: import("../engine/executor-types.ts").PickProposal | null = null;
  aborted = false;
  protected retryUsed = false;
  protected retryPending = false;
  protected abstainCount = 0;
  protected arrivalSuspected = false;
  /** 派生停因（`account_wall_before|after`）：顶层交接字段的唯一来源。 */
  protected stopReason: PilotStopReason | null = null;
  /** 动作前否决/撞墙时"从哪个任务页来"（Agent 一键 redirect 回）。 */
  protected routeFromUrl: string | null = null;
  /** 本轮最近一次仍处在任务域的 URL（撞墙后回程的锚点）。 */
  protected lastOnRouteUrl: string | null = null;
  /** 被否决/撞上的账号墙入口（host+path，剥 query）。 */
  protected wallFace: string | null = null;
  /** 声明式到站锚点（`expect_arrival`；null = 未声明，本版不承诺到站即停）。 */
  protected readonly expectArrival: string | null;
  protected preconditionCount = 0;
  protected readonly effectivePolicy: import("./pilot-contract.ts").PilotEffectivePolicy | null;
  protected retryPick: { sig: string; tag: string } | null = null;
  protected retryInFlight = false;
  protected readonly waiverUses = new Map<string, number>();
  protected policyRefused: import("./pilot-contract.ts").PilotPolicyRefused | null = null;
  protected modalCovered: string | null = null;
  stepCount = 0; inertRun = 0;
  protected modelAsks = 0; rulePicks = 0; modelPicks = 0;
  protected handoffCount = 0;
  fallbackCount = 0;
  protected readonly history: DrivingStep[] = [];
  /** 守卫账本（单源，见 pilot-ledger）：禁选/守停/证据都从它派生。 */
  readonly ledger = new PilotLedger();
  protected readonly askAdapter = new PilotAskAdapter(() => this.mw(), this.ledger, () => this.hosts, "pilot", () => this.opts?.rowFacts ?? null, () => lastActionNote(this.history)); // 模型询问单点（pilot-ask-adapter；改道换 leg）
  /** 本轮 ref 键禁选视图（每轮抽池后由账本按新 esig 重算；模型票/证据消费）。 */
  readonly forbidden = new Set<string>();
  handoffOpen: PilotHandoff | null = null;
  attestConsult: PilotConsult | null = null;
  /** 未决的动作前 consult（v1 = login_wall）；与 attestConsult 互斥使用。 */
  pendingConsult: PilotConsult | null = null;
  /** consult 的内部单一事实源：rescue 请求（id 与 pendingConsult.id 相同）。 */
  pendingRescue: RescueRequest | null = null;
  /** 待批准的元素身份（approve 时搬进 consultApproved；按 esig 一次性重定位）。 */
  consultTarget: PilotConsultTarget | null = null;
  /** Agent 已批准、等待下一轮按 esig 重定位执行的目标（一次性）。 */
  consultApproved: { kind: PilotConsultKind; target: PilotConsultTarget } | null = null;
  /** 本步执行的 ref 是否来自 consultApproved（证据标记，不参与选点）。 */
  consultRef: string | null = null;
  /** 每 kind 本段已打开次数（上限见 adapter 的 per-kind 规则）。 */
  readonly consultCounts = new Map<string, number>();
  /** rescue 请求的 run 级计数（request_id = `${runId}:${seq}`）。 */
  rescueSeq = 0;
  /** 影子 recorder（policy=shadow 时按需创建；sidecar 写 outDir/rescue-shadow.json）。 */
  shadowRecorder: ShadowRecorder | null = null;
  protected intentResult: PilotIntentResult | null = null;
  protected attestApproved = false;
  protected attestRejected = false;
  finished = false; stopCode: PilotStopCode | null = null;
  proof: PilotProof = "none";
  degraded: PilotDegraded | null = null;
  /** 观察等待在本 run 已用毫秒（跨 leg 累计；改道不清）。 */
  observeMsUsed = 0;
  /** 本 leg 是否已触发过一次观察等待（每 leg 至多一次；改道只清它，不清 run 累计）。 */
  observeWaitUsed = false;
  /** 最近一次观察等待的事实（交接证据面读它；交接后清空）。 */
  observeWaitFact: ObserveWaitFact | null = null;
  respond(obj: Record<string, unknown>): void {
    this.sink.respond(obj);
  }
  valueNeedKey(): string | null {
    return this.valueNeed === null ? null : this.valueNeed.key;
  }
  policyOf(): PilotEffectivePolicy | null {
    return this.effectivePolicy;
  }
  /** 驾驶是否已被 finish/abort 终结。 */
  get done(): boolean { return this.finished; }
  get stoppedAt(): PilotStopCode | null { return this.stopCode; }
  get exitCode(): number {
    if (this.stopCode !== null) return pilotExitCode(this.stopCode);
    return 3;
  }
  /** 决策面中间件的是惰性构造的，初始化顺序由子类掌握；这里只要形状。 */
  abstract mw(): BrowserMiddleware;
  constructor(
    opts: PilotOptions,
    sink: PilotSink,
    runId?: string,
    recordSink?: (line: PilotRecordLine) => void,
  ) {
    this.opts = opts; this.sink = sink; this.recordSink = recordSink ?? null;
    const appProblem = opts.appPolicy == null ? null : pilotPolicyProblem(opts.appPolicy);
    this.effectivePolicy = (opts.policy == null && opts.appPolicy == null) || appProblem !== null
      ? null : mergePolicy(null, opts.appPolicy, opts.policy);
    this.runId = runId ?? `${Date.now().toString(36)}-${process.pid}`;
    // 信封只来自声明：未声明 = 不设防（不推断入口 URL——那会把「未声明」变成「只准待在入口 host」）。
    const declared = (opts.hosts ?? []).map((h) => h.trim()).filter((h) => h !== "");
    this.hosts = declared.length > 0 ? declared : null;
    this.maxSteps = Math.max(1, Math.min(200, opts.maxSteps ?? PILOT_DEFAULT_MAX_STEPS));
    if (this.effectivePolicy?.budget.max_steps != null) this.maxSteps = Math.min(this.maxSteps, this.effectivePolicy.budget.max_steps);
    this.confFloor = typeof opts.confFloor === "number" && Number.isFinite(opts.confFloor)
      ? Math.max(0, Math.min(1, opts.confFloor)) : DEFAULT_CONF_FLOOR;   // 单源：全局缺省
    this.slots = { ...(opts.slots ?? {}) };
    this.driverMode = opts.driver === "agent" ? "agent" : "model";
    this.expectUrl = typeof opts.expectUrl === "string" && opts.expectUrl.trim() !== ""
      ? opts.expectUrl.trim() : null;
    if (expectArrivalProblem(opts.expectArrival) !== null) {
      // 形状非法只可能来自绕过加载期校验的调用方：不猜，按未声明处理并留结构化事实。
      this.lastError = expectArrivalProblem(opts.expectArrival);
      this.expectArrival = null;
    } else {
      this.expectArrival = typeof opts.expectArrival === "string" && opts.expectArrival.trim() !== ""
        ? opts.expectArrival.trim() : null;
    }
    this.attached = opts.skipStartNavigation === true;
    try {
      this.checkpointId = resolveLocalCheckpoint(opts.env ?? process.env);
    } catch {
      // 非法 AMBERFLOW_DECISION_MODEL 由决策源装配面（resolveProviderSpec）如实报； 这里保底缺省档，mw 构造面不崩成未结构化错误。
      this.checkpointId = "english";
    }
    this.outDir = opts.outDir && opts.outDir.trim() !== ""
      ? path.resolve(opts.outDir)
      : path.join(amberflowHome(opts.env ?? process.env), "pilot", this.runId);
    this.stateCapture = opts.captureStates === true
      ? new PilotStateCapture(path.join(this.outDir, "states"), (l) => this.log(l), opts.artifactTag)
      : null;
  }
  protected log(line: string): void {
    this.sink.respond({ type: "log", unsolicited: true, line });
  }

  /**
   * walker 的逐状态观察钩子（`driveOnce` 把它传给 `walkTree`）：落 `type:"state"` 行。
   * 与动作行共用同一份 trace 流——顺序、写失败降级、关流都只有一套；写入器懒创建，
   * 没有驾驶就不在用户目录留空文件。
   */
  protected readonly onState = (e: TreeStateEvent): void => {
    this.stateTrace ??= new PilotStateTrace((line) => this.traceWriter?.record(line), (l) => this.log(l));
    this.stateTrace.record(e);
  };

  /** 本次 run 的 state 行是否因上限停写（`finish` 写进 pilot-end 的 `state_trace_truncated`）。 */
  get stateTraceTruncated(): boolean { return this.stateTrace?.truncatedByLimit === true; }
}
