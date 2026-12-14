/**
 * `amber session` 内托管的 pilot 驾驶（SessionPilotDriver）——attach 驾驶面的组合层。
 *
 * 定位：session 是「人一行一行试探」的 authoring 面（act/observe 零模型）；pilot 是
 * 「决策模型逐步投票 + Agent 兜底」的走查面。本模块让 pilot 运行时**附着在会话自己的
 * page 上**驾驶，而不是像一次性 pilot 那样自建浏览器：
 *   - 宿主拥有浏览器（`ownsSession:false`）、起步不导航（`skipStartNavigation:true`），
 *     驾驶与 session 的 act/observe 共用同一个 page（停驶等兜底时人仍可手动补步，这是
 *     两条面的互证）；
 *   - pilot 事件经捕获式 sink 收成**有界** `events`（≤40 条、单条 ≤2KB），投影时剔除
 *     池/候选明细与槽值——会话响应不是证据文件的替代品，证据仍落 pilot 自己的目录；
 *   - 停因交接复用 pilot-contract 的闭集字段（stop_code/step_id/why_stuck/
 *     what_would_unblock），不在这里新增停因；
 *   - 每个响应都带 `session_id`（= SessionRuntime.runId），作为 session/桥/pilot 三面
 *     关联的 join key；同一 session 只托管一个 driver，driveUser 复用、driveClose 终结。
 *
 * 驾驶语义（模型只投票不生成、default-deny、值不猜、完成只认信号）全部仍在 PilotRuntime
 * 内生效；本层只做协议校验（契约面 helper）、生命周期状态机与响应投影。
 */
import path from "node:path";
import { amberflowHome } from "../support/amberflow-home.ts";import type { AnyPage, BrowserSession } from "../engine/executor.ts";
import { urlOf } from "../engine/extraction.ts";
import {
  PILOT_AWAIT_ATTEST, PILOT_AWAIT_CONSULT, PILOT_AWAIT_PICK, PILOT_BUDGET_EXTEND_STEPS, PILOT_BUDGET_TOTAL_CEILING,
  PILOT_DEFAULT_SUPERVISION, type PilotHandoff, type PilotOptions, type PilotRecordLine, type PilotStopCode,
} from "./pilot-contract.ts";
import { PilotRuntime } from "./pilot-runtime.ts";
import { PILOT_CONSULT_STOP_CODES } from "./intervention-adapter.ts";
import {
  driveCommandLine, driveCommandProblem, driveStartProblem, errMsg, isObj, nonEmpty,
} from "./session-runtime-contract.ts";
import { CaptureSink, mergeEvents, projectHandoff } from "./session-driver-projection.ts";
// 投影 helper 的外部消费面（tools 的契约交叉校验/投影断言）留在本模块的导出名上。
export { projectFrameExclusions, projectHandoff, projectStarted } from "./session-driver-projection.ts";

/**
 * `--record` 落点回执（open / drive 家族统一）：动作行是**追加写**，Agent 在 run 中途就该能
 * 核对"记录往哪写、现在写了什么"，而不是等 close 才拿到路径——否则极易读错目录、把旁路
 * 产物当成没写。没开记录 = 键不出现（旧响应形状逐字节不变）。
 */
export function withRecord(record: string | null | undefined, out: Record<string, unknown>): Record<string, unknown> {
  return record === null || record === undefined ? out : { ...out, record: path.resolve(record) };
}

/** driver 的宿主面：由 SessionRuntime 注入（会话持有浏览器与 runId，本模块不另存一份）。 */
export interface SessionPilotDeps {
  /** 会话 runId（响应里的 `session_id` join key）。 */
  runId: string;
  /** 会话导航信封（null = 未声明，pilot 按当前页 host 推断）。 */
  hosts: string[] | null;
  env?: NodeJS.ProcessEnv;
  /** 宿主会话（惰性创建；会话当前的 page 就是驾驶现场）。 */
  session: () => Promise<BrowserSession>;
  /** 旁路记录钩子：pilot 的 `type:"drive"` 行并入会话 `--record` 流（缺省只写 pilot 自己的 trace）。 */
  recordPilot?: (line: PilotRecordLine) => void;
  /** 会话开了 `--record` 才捕获 before/after 状态（导出归纳 done 的原料；缺省不捕获）。 */
  captureStates?: boolean;
  allowLoginWall?: boolean;   // --allow-login-wall：终端授权 → PilotOptions.appPolicy（app/engine 层）
  /** 登录墙咨询（app/engine 层）：`ask` = 动作前墙候选先问 Agent；缺省/`off` = 既有 handoff。 */
  consultLoginWall?: "off" | "ask" | "shadow";
  /** 每步进度行出口（`type:"drive_progress"`，无 `id`）；缺省不转出（纯 pilot 路径逐字节不变）。 */
  emitProgress?: (line: Record<string, unknown>) => void;
}


/** 取 driver 的模型咨询数：provider 在场走它自己的计数，否则走 pilot 本面计数兜底。 */
interface PilotAskCounters {
  applied?: { asks?: (() => number) | null } | null;
  modelAsks?: number;
}
function askCountOf(rt: PilotRuntime): number {
  try {
    const src = rt as unknown as PilotAskCounters;
    const asks = src.applied?.asks;
    if (typeof asks === "function") {
      const n = asks();
      return Number.isFinite(n) ? n : 0;
    }
    return typeof src.modelAsks === "number" && Number.isFinite(src.modelAsks) ? src.modelAsks : 0;
  } catch {
    return 0;
  }
}

/**
 * 同一会话最多可起的驾驶段数：完成一段后带新 goal 再 `drive` = 下一段；用满后必须开新会话
 * （证据链随之断开）。常量而非请求字段/策略键：段数是引擎的生命周期事实，不由调用方调。
 */
const MAX_SEGMENTS = 4;

/**
 * 会话内托管驾驶的状态机：持有附着式 PilotRuntime，跨调用保留账本/步史/预算/交接。
 * 方法是协议的四个入口（drive/start、command、status、close）+ 单步 step；
 * 每个响应 `ok:true` 表示**请求被接受**，驾驶去向看 `status`/`stop_code`。
 */
export class SessionPilotDriver {
  readonly runId: string;
  readonly hosts: string[] | null;
  /** pilot 证据目录（独立于会话证据目录；驾驶动作由 `SessionRuntime.recordPilotLine` 另写会话
   *  `--record` 流，pilot trace 仍是完整证据——两条流各司其职）。 */
  readonly outDir: string;

  private readonly deps: SessionPilotDeps;
  private sink: CaptureSink | null = null;
  private rt: PilotRuntime | null = null;
  /** 当前驾驶段号（首次 drive = 1；段终态上带新 goal 的 drive 进入下一段）。 */
  private segment = 1;
  /** 新段首包要回显的上一段事实（stop_code + 被作废的未决交接）；单段会话恒 null。 */
  private previous: { stop_code: PilotStopCode | null; handoff: Record<string, unknown> | null } | null = null;
  private closed = false;
  private lastStatusName = "idle";
  /** 最后一段声明的结束态信号（`explore` 的 `final_signal_held` 取数口；null = 未声明；成功 redirect 即作废）。 */
  private segmentFinalSignal: Record<string, unknown> | null = null;
  /** 最后一段声明的到站锚点（`expect_arrival`；null = 未声明；成功 redirect 即作废）。只用于「本段能否裁决完成」的警告。 */
  private segmentExpectArrival: string | null = null;

  constructor(deps: SessionPilotDeps) {
    this.deps = deps;
    this.runId = deps.runId;
    this.hosts = deps.hosts;
    this.outDir = path.join(amberflowHome(deps.env ?? process.env), "pilot", deps.runId);
  }

  /** 会话面 join key（三面响应都带）。 */
  get sessionId(): string {
    return this.deps.runId;
  }

  /**
   * 最后一段声明的结束态信号（只读回显面）：`explore` 用它回答"声明的信号此刻成不成立"这个
   * 事实，不据此裁决完成、不触发驾驶、不改变任何段状态。
   */
  get declaredFinalSignal(): Record<string, unknown> | null {
    return this.segmentFinalSignal;
  }

  /** 运行终态：**只有** driveClose（closed）与 browser_dead 终结整个会话驾驶面。 */
  private get runTerminal(): boolean {
    const rt = this.rt;
    return this.closed || (rt !== null && rt.stopCode === "browser_dead");
  }

  /** 段终态：`done` | `aborted` | 未决交接；可被「带新 goal 的 drive」换成下一段。 */
  private get segmentEnded(): boolean {
    const rt = this.rt;
    return rt !== null && (rt.done || rt.aborted || rt.handoffOpen !== null);
  }

  /**
   * 续跑面终态（`driveCommand resume|redirect` 与 `status.active` 的判据）：运行终态，或段已
   * 正因/中止收尾。未决交接**不在**此列——resume/redirect 正是解除它的通道。
   */
  private get terminal(): boolean {
    const rt = this.rt;
    return this.runTerminal || (rt !== null && (rt.done || rt.aborted));
  }

  /** 段号只在多段会话的响应里出现（单段响应逐字节不变）。 */
  private segmentField(): Record<string, unknown> {
    return this.segment > 1 ? { segment: this.segment } : {};
  }

  /**
   * 已完成段让位给新段：先结清旧 run 的 trace 流与终态摘要（同 outDir 下按段命名），
   * 再把 `rt` 交还给新段构造；旧 sink 的残留事件丢弃（响应只带本段事件）。
   */
  private async retireSegment(): Promise<void> {
    const old = this.rt;
    if (old === null) return;
    try { await old.finish(null); } catch { /* 旧段收尾失败不阻断新段 */ }
    this.rt = null;
    this.takeEvents();
  }

  private statusName(): string {
    if (this.closed) return "closed";
    const rt = this.rt;
    if (rt === null) return "idle";
    if (rt.aborted) return "aborted";
    if (rt.stopCode === "final_signal_held" || rt.done) return "done";
    if (rt.stopCode === "browser_dead") return "browser_dead";
    if (rt.attestConsult !== null || rt.pendingConsult !== null) return "consult";
    if (rt.handoffOpen !== null) return "handoff";
    return this.lastStatusName;
  }

  private takeEvents(): Array<Record<string, unknown>> {
    return this.sink === null ? [] : this.sink.take();
  }

  private async urlNow(): Promise<string> {
    const rt = this.rt;
    if (rt === null) return "";
    try {
      return urlOf(await rt.page()) || "";
    } catch {
      return "";
    }
  }

  /**
   * 本段是否**缺完成判据**（既无 `final_signal` 也无 `expect_arrival`）：只在交接投影的摘要尾句
   * 显式警告「无法裁决完成」，不改执行、不新增键/停因。空对象 `final_signal` = 未声明（与
   * `finalSignalHeldImpl` 同一口径）；`expect_arrival` 的形状由 `driveStartProblem` 先拒过。
   */
  private get completionUnjudged(): boolean {
    const signal = this.segmentFinalSignal;
    return (signal === null || Object.keys(signal).length === 0) && this.segmentExpectArrival === null;
  }

  /** 交接块投影（带本段的完成判据警告；声明面只读，不触发任何驾驶）。 */
  private handoffView(h: PilotHandoff): Record<string, unknown> {
    return projectHandoff(h, this.completionUnjudged);
  }

  private statusBody(rt: PilotRuntime): Record<string, unknown> {
    return {
      status: this.statusName(),
      ...this.segmentField(),
      supervision: PILOT_DEFAULT_SUPERVISION,
      ...(rt.stopCode === null ? {} : { stop_code: rt.stopCode }),
      steps: rt.stepCount,
      model_asks: askCountOf(rt),
      out_dir: rt.outDir,
      ...(rt.stopCode === null ? {}
        : {
          verified: rt.stopCode === "final_signal_held" && !rt.aborted && rt.proof === "predeclared",
          proof: rt.proof,
        }),
      ...(rt.degraded === null ? {} : { degraded: rt.degraded }),
      ...(rt.handoffOpen === null ? {} : { handoff_open: this.handoffView(rt.handoffOpen) }),
      ...(rt.attestConsult === null && rt.pendingConsult === null
        ? {} : { consult: rt.attestConsult ?? rt.pendingConsult }),
    };
  }

  /**
   * 起驾驶：首次 = 第 1 段（必须给 goal）；活跃段 = 复用（不新建第二份账本/浏览器）；段终态
   * （done/aborted/未决交接）+ 新 goal = 下一段（同一 page、段号 +1，段数上限见
   * `MAX_SEGMENTS`）；段终态无 goal = `drive_terminal`（done/aborted）或 `handoff_open`
   * （未决交接）；运行终态（browser_dead）或段数用满 = `drive_terminal`。
   */
  async start(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const invalid = driveStartProblem(req);
    if (invalid !== null) {
      return { ok: false, session_id: this.sessionId, code: "config_error", reason: invalid };
    }
    if (this.closed) {
      return {
        ok: false, session_id: this.sessionId, code: "drive_closed",
        reason: "the pilot driver was closed by driveClose; start a new session to drive again",
      };
    }
    // 首段必须有 goal；后续无 goal 是「段终态探测 / 活跃段复用」的合法请求（见下方分支）。
    if (this.rt === null && !nonEmpty(req["goal"])) {
      return { ok: false, session_id: this.sessionId, code: "config_error", reason: "drive needs a non-empty goal string" };
    }
    const current = this.rt;
    if (current !== null) {
      // 运行终态只有 browser_dead（closed 已在上面 drive_closed）：整个驾驶面结束。
      if (current.stopCode === "browser_dead") {
        return {
          ok: false, session_id: this.sessionId, code: "drive_terminal",
          reason: "the pilot driver is terminal (browser_dead); start a new session to drive again",
          stop_code: current.stopCode,
        };
      }
      // 段终态（done/aborted/未决交接）：带新 goal = 下一段；没 goal = 各自的拒绝形态。
      if (this.segmentEnded) {
        if (!nonEmpty(req["goal"])) {
          if (current.handoffOpen !== null) return this.handoffOpenReply(current);
          return {
            ok: false, session_id: this.sessionId, code: "drive_terminal",
            reason: "the pilot driver segment is terminal (done/aborted); send drive with a new goal"
              + " to start the next segment, or start a new session",
            stop_code: current.stopCode,
          };
        }
        if (this.segment >= MAX_SEGMENTS) {
          return {
            ok: false, session_id: this.sessionId, code: "drive_terminal",
            reason: `the pilot driver has run its maximum of ${MAX_SEGMENTS} segments (MAX_SEGMENTS);`
              + " start a new session to drive again",
            stop_code: current.stopCode,
          };
        }
        // 记录上一段事实（未决交接按有界投影回显，随后随新段作废），再 retire 旧段。
        this.previous = {
          // 未决的登录墙咨询随旧段作废；它没有 stopCode，按它本会落到的原停因记入 previous 证据。
          stop_code: current.stopCode ?? (current.pendingConsult === null
            ? null : PILOT_CONSULT_STOP_CODES[current.pendingConsult.kind] ?? null),
          // abort 不清 handoffOpen（driveStatus 形状不变），但用户主动放弃的交接**不是**被新段丢弃的：
          // aborted 时一律不回显 previous_handoff。
          handoff: current.aborted || current.handoffOpen === null ? null : this.handoffView(current.handoffOpen),
        };
        await this.retireSegment();
        this.segment += 1;
      } else {
        return { ok: true, session_id: this.sessionId, reused: true, ...this.statusBody(current) };
      }
    }
    try {
      const session = await this.deps.session();
      const page = session.page as AnyPage;
      const url = urlOf(page) || "about:blank";
      const sink = new CaptureSink(this.deps.emitProgress, () => this.completionUnjudged);
      this.sink = sink;
      // 段的声明信号随段一起换代：新段声明什么就记什么（复用活跃段时走上面的 early return，不重置）。
      this.segmentFinalSignal = isObj(req["final_signal"]) ? req["final_signal"] as Record<string, unknown> : null;
      this.segmentExpectArrival = nonEmpty(req["expect_arrival"]) ? String(req["expect_arrival"]) : null;
      const opts: PilotOptions = {
        url,
        goal: String(req["goal"]).trim(),
        hosts: this.hosts !== null && this.hosts.length > 0 ? [...this.hosts] : undefined,
        finalSignal: isObj(req["final_signal"]) ? req["final_signal"] as Record<string, unknown> : null,
        intent: isObj(req["intent"]) ? req["intent"] as never : null,
        expectUrl: nonEmpty(req["expect_url"]) ? String(req["expect_url"]) : null,
        expectArrival: nonEmpty(req["expect_arrival"]) ? String(req["expect_arrival"]) : null,
        maxSteps: typeof req["max_steps"] === "number" ? req["max_steps"] : undefined,
        confFloor: typeof req["conf_floor"] === "number" ? req["conf_floor"] : undefined,
        policy: isObj(req["policy"]) ? req["policy"] as never : null,
        // 终端授权走 app/engine 层（caller 的 drive.policy 仍被拒）。
        appPolicy: this.deps.allowLoginWall === true || (this.deps.consultLoginWall ?? "off") !== "off"
          ? {
              ...(this.deps.allowLoginWall === true ? { account: { allow_login_wall: true } } : {}),
              ...((this.deps.consultLoginWall ?? "off") === "off" ? {} : { consult: { login_wall: this.deps.consultLoginWall! } }),
            }
          : null,
        rowFacts: isObj(req["row_facts"]) ? req["row_facts"] as never : null,
        driver: req["driver"] === "agent" ? "agent" : "model",
        slots: isObj(req["slots"]) ? { ...(req["slots"] as Record<string, string>) } : {},
        captureStates: this.deps.captureStates === true,
        outDir: this.outDir,
        // 多段会话：同一 outDir 下按段隔离 handoff-/pilot-end-/states 文件名（首段 = 旧名）。
        artifactTag: this.segment > 1 ? `s${this.segment}` : undefined,
        sessionFactory: this.deps.session,
        ownsSession: false,
        skipStartNavigation: true,
        env: this.deps.env,
      };
      this.rt = new PilotRuntime(opts, sink, `${this.sessionId}-pilot`, this.deps.recordPilot);
      await this.rt.start();
      const events = this.takeEvents();
      const started = events.find((e) => e["type"] === "started");
      if (started === undefined || started["ok"] !== true) {
        this.lastStatusName = "browser_dead";
        this.previous = null;   // 失败分支同样消费掉上一段事实，避免跨段泄漏到下一次成功开段
        return {
          ok: false,
          session_id: this.sessionId,
          code: typeof started?.["code"] === "string" ? started["code"] : "browser_dead",
          reason: typeof started?.["reason"] === "string" ? started["reason"] : "pilot could not attach to the session page",
          out_dir: this.outDir,
          events,
        };
      }
      this.lastStatusName = "driving";
      const previous = this.previous;
      this.previous = null;
      return {
        ok: true,
        session_id: this.sessionId,
        ...this.segmentField(),
        ...(previous === null ? {} : {
          ...(previous.stop_code === null ? {} : { previous_stop_code: previous.stop_code }),
          ...(previous.handoff === null ? {} : {
            previous_handoff: previous.handoff,
            next: [
              "the previous segment's open handoff was dropped when this new segment started",
              "continue this segment with driveCommand resume|redirect|finish|abort",
            ],
          }),
        }),
        attached: true,
        started,
        url: started["url"],
        out_dir: this.outDir,
        steps: 0,
        model_asks: 0,
        events,
      };
    } catch (e) {
      this.lastStatusName = "browser_dead";
      this.previous = null;     // 同上：attach/start 抛错也不能留下 previous
      return { ok: false, session_id: this.sessionId, code: "browser_dead", reason: errMsg(e), out_dir: this.outDir };
    }
  }

  /**
   * 预算停因的交接事实（**仅在** `budget_exceeded` 时出现；其它停因形状逐字节不变）。
   * 引擎只陈事实与通道，不阻塞、不替人做决定——"要不要继续"由调用方/宿主问用户。
   */
  private budgetBody(rt: PilotRuntime): Record<string, unknown> {
    return {
      can_continue: rt.maxSteps < PILOT_BUDGET_TOTAL_CEILING,
      budget: {
        granted: rt.maxSteps,
        used: rt.stepCount,
        remaining: Math.max(0, rt.maxSteps - rt.stepCount),
        extend_default: PILOT_BUDGET_EXTEND_STEPS,
        ceiling: PILOT_BUDGET_TOTAL_CEILING,
      },
    };
  }

  /** 驾驶一步（一次 `PilotRuntime.drive()`：直到停因/交接/步间等待/终态）。 */
  async step(): Promise<Record<string, unknown>> {
    const rt = this.rt;
    if (rt === null) {
      return { ok: false, session_id: this.sessionId, code: "config_error", reason: "drive has not been started; send drive first" };
    }
    if (this.closed) {
      return { ok: false, session_id: this.sessionId, code: "drive_closed", reason: "the pilot driver is already closed" };
    }
    if (this.terminal) {
      return {
        ok: false, session_id: this.sessionId, code: "drive_terminal",
        reason: "the pilot driver is terminal; start a new session to drive again",
        stop_code: rt.stopCode,
      };
    }
    let stop: PilotStopCode | typeof PILOT_AWAIT_PICK | typeof PILOT_AWAIT_ATTEST | typeof PILOT_AWAIT_CONSULT | null;
    try {
      stop = await rt.drive();
    } catch (e) {
      this.lastStatusName = "browser_dead";
      return { ok: false, session_id: this.sessionId, code: "browser_dead", reason: errMsg(e), events: this.takeEvents() };
    }
    this.lastStatusName = stop === PILOT_AWAIT_PICK ? "await_pick"
      : stop === PILOT_AWAIT_ATTEST || stop === PILOT_AWAIT_CONSULT ? "consult"
        : stop === "final_signal_held" ? "done"
        : stop === "browser_dead" ? "browser_dead"
          : stop !== null ? "handoff"
            : rt.done ? "done" : "driving";
    return {
      ok: true,
      session_id: this.sessionId,
      ...this.segmentField(),
      pilot: true,
      attached: true,
      status: this.statusName(),
      ...(stop === null || stop === PILOT_AWAIT_PICK || stop === PILOT_AWAIT_ATTEST || stop === PILOT_AWAIT_CONSULT
        ? {} : { stop_code: stop }),
      ...(rt.attestConsult === null && rt.pendingConsult === null
        ? {} : { consult: rt.attestConsult ?? rt.pendingConsult }),
      url: await this.urlNow(),
      steps: rt.stepCount,
      model_asks: askCountOf(rt),
      out_dir: rt.outDir,
      ...(rt.handoffOpen === null ? {} : { handoff: this.handoffView(rt.handoffOpen) }),
      ...(stop === "budget_exceeded" ? this.budgetBody(rt) : {}),
      terminal: this.terminal,
      events: this.takeEvents(),
    };
  }

  /**
   * 递一条兜底指令给 pilot 的闭集分派面（resume/redirect/finish/abort）。outcome=drive 时
   * 立刻再驾驶一步并把该步结果合并进同一响应；stay/close 原样回执（单行失败不杀会话）。
   */
  async command(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const invalid = driveCommandProblem(req);
    if (invalid !== null) {
      return { ok: false, session_id: this.sessionId, code: "config_error", reason: invalid };
    }
    if (this.closed) {
      return { ok: false, session_id: this.sessionId, code: "drive_closed", reason: "the pilot driver is already closed" };
    }
    const rt = this.rt;
    if (rt === null) {
      return {
        ok: false, session_id: this.sessionId, code: "config_error",
        reason: "driveCommand needs an active pilot driver; send drive first",
      };
    }
    const cmd = String(req["cmd"]);
    // 终态短路（仅续跑类指令）：driver 已终态 = 本 run 不能再续驾驶，复用 start()/step() 的
    // 同一分类；finish/abort 保持既有幂等收尾语义（不动收尾链）。预算停因不是终态：
    // 非 continue 指令由 pilot 分派面自己回 `budget_exhausted`，continue 直接续跑。
    if (this.terminal && (cmd === "resume" || cmd === "redirect")) {
      return {
        ok: false, session_id: this.sessionId, pilot: true, attached: true, cmd, outcome: "stay",
        code: "drive_terminal",
        reason: "the pilot driver is terminal; start a new session to drive again",
        ...(rt.stopCode === null ? {} : { stop_code: rt.stopCode }),
        status: this.statusName(),
      };
    }
    const line = driveCommandLine(req);
    let outcome: "stay" | "drive" | "close";
    try {
      outcome = await rt.handleLine(line);
    } catch (e) {
      return { ok: false, session_id: this.sessionId, code: "browser_dead", reason: errMsg(e), events: this.takeEvents() };
    }
    const cmdEvents = this.takeEvents();
    const result = cmdEvents.find((e) => e["type"] === "command_result")
      ?? cmdEvents.find((e) => e["type"] === "error") ?? null;
    // redirect 成功 = 换语境：pilot 侧已作废段级完成声明，会话面这份副本同步清空——否则交接摘要
    // 与 explore 仍会暗示一个已作废的信号。导航失败的 redirect（nav_failed/stay）不清：语境没换。
    if (cmd === "redirect" && outcome === "drive" && result !== null && result["ok"] === true) {
      this.segmentFinalSignal = null;
      this.segmentExpectArrival = null;
    }
    if (outcome === "drive") {
      const stepped = await this.step();
      const stepEvents = Array.isArray(stepped["events"]) ? stepped["events"] as Array<Record<string, unknown>> : [];
      return { ...stepped, cmd, outcome, command: result, events: mergeEvents(cmdEvents, stepEvents) };
    }
    if (outcome === "close") {
      return {
        ok: true, session_id: this.sessionId, pilot: true, attached: true, cmd, outcome,
        command: result, status: this.statusName(),
        ...(rt.stopCode === null ? {} : { stop_code: rt.stopCode }),
        steps: rt.stepCount,
        model_asks: askCountOf(rt),
        out_dir: rt.outDir,
        events: cmdEvents,
      };
    }
    const accepted = result !== null && result["ok"] === true;
    return {
      ok: accepted,
      session_id: this.sessionId,
      pilot: true,
      attached: true,
      cmd,
      outcome,
      ...(accepted || typeof result?.["code"] !== "string" ? {} : { code: result["code"] }),
      // reason 一并提升到顶层：桥/渲染只读顶层 reason，嵌套 command.reason 到不了调用方。
      ...(typeof result?.["reason"] === "string" ? { reason: result["reason"] } : {}),
      command: result,
      status: this.statusName(),
      ...(rt.stopCode === null ? {} : { stop_code: rt.stopCode }),
      events: cmdEvents,
    };
  }

  /** 只读状态（不驱动、不新建浏览器；未起驾驶时 status=idle）。 */
  async status(): Promise<Record<string, unknown>> {
    const rt = this.rt;
    const base = {
      ok: true,
      session_id: this.sessionId,
      pilot: true,
      attached: true,
      active: rt !== null && !this.terminal,
      terminal: this.terminal,
    };
    if (rt === null) {
      return { ...base, status: "idle", steps: 0, model_asks: 0, out_dir: this.outDir };
    }
    return { ...base, ...this.statusBody(rt), url: await this.urlNow() };
  }

  /** 收尾驾驶：只落 pilot 自己的产物，**不关宿主浏览器**（会话继续可用）。 */
  async close(): Promise<Record<string, unknown>> {
    const rt = this.rt;
    if (rt === null) {
      return { ok: true, session_id: this.sessionId, closed: false, note: "no pilot driver was started in this session" };
    }
    if (this.closed) {
      return { ok: true, session_id: this.sessionId, closed: true, already: true, out_dir: rt.outDir };
    }
    this.closed = true;
    try {
      // ownsSession:false 的兜底在 PilotRuntime.finish/closeBrowser；本层连 closeBrowser 都不调，
      // 宿主 page 必须活到会话自己 close。
      await rt.finish(null);
    } catch (e) {
      return { ok: false, session_id: this.sessionId, code: "internal_error", reason: errMsg(e), out_dir: rt.outDir };
    }
    this.lastStatusName = "closed";
    const events = this.takeEvents();
    const summary = events.find((e) => e["type"] === "pilot_end") ?? null;
    return {
      ok: true,
      session_id: this.sessionId,
      pilot: true,
      attached: true,
      closed: true,
      ...(rt.stopCode === null ? {} : { stop_code: rt.stopCode }),
      steps: rt.stepCount,
      model_asks: askCountOf(rt),
      out_dir: rt.outDir,
      summary,
      events,
    };
  }

  /**
   * 未决交接 + 未给新 goal 的显式拒绝：不静默复用/重放同一交接（steps 不变、页面不动），
   * 也不出现 `goal_ignored`（请求本就没给 goal）；继续用 resume/redirect/finish/abort，
   * 或带新 goal 的 drive 开下一段。
   */
  private handoffOpenReply(rt: PilotRuntime): Record<string, unknown> {
    const budgetStop = rt.stopCode === "budget_exceeded";
    return {
      ok: false,
      session_id: this.sessionId,
      code: "handoff_open",
      reason: budgetStop
        ? "the step budget is exhausted; use driveCommand continue to add steps and resume the same pilot,"
          + " or send drive with a new goal to start the next segment"
        : "a handoff is open; use driveCommand resume|redirect|finish|abort to continue this segment,"
          + " or send drive with a new goal to start the next segment",
      pilot: true,
      attached: true,
      reused: true,
      ...this.statusBody(rt),
      terminal: this.terminal,
      ...(budgetStop ? this.budgetBody(rt) : {}),
      next: budgetStop
        ? [
            `driveCommand continue extends the budget by ${PILOT_BUDGET_EXTEND_STEPS} steps and resumes the same pilot state`,
            "send drive with a new goal to drop this handoff and start the next segment; abort stops on the walked path",
          ]
        : [
            "driveCommand resume|redirect|finish|abort continues the open handoff on this session",
            "send drive with a new goal to drop this handoff and start the next segment",
          ],
    };
  }

  /** 复用分支：请求里的新 goal 是否被忽略（与活跃 driver 的总目标不同即为 true）。 */
  private requestGoalIgnored(req: Record<string, unknown>): boolean {
    const goal = typeof req["goal"] === "string" ? req["goal"].trim() : "";
    const active = (this.rt?.opts.goal ?? "").trim();
    return goal !== "" && goal !== active;
  }

  /**
   * `drive` 协议入口：首次 = start + 一步驾驶；活跃段 = 复用并继续驾驶一步；段终态 =
   * 带新 goal 开下一段（start 负责 retire/segment+1）。未决交接**没给 goal** 时由 start 回
   * `handoff_open`；给了新 goal 则随新段作废并在首包回显 `previous_handoff`。
   */
  async drive(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const started = await this.start(req);
    if (started["ok"] !== true) return started;
    const goalIgnored = this.requestGoalIgnored(req);
    if (started["reused"] === true) {
      // 段未结束（段的终态含未决交接，已在 start 里拒绝或换段）：同段复用驾驶。
      const stepped = await this.step();
      return { ...stepped, reused: true, ...(goalIgnored ? { goal_ignored: true } : {}) };
    }
    const stepped = await this.step();
    const startEvents = Array.isArray(started["events"]) ? started["events"] as Array<Record<string, unknown>> : [];
    const stepEvents = Array.isArray(stepped["events"]) ? stepped["events"] as Array<Record<string, unknown>> : [];
    // 新段首包：上一段事实（start 的返回值只在这里合并进 drive 响应）。
    const previous: Record<string, unknown> = {};
    for (const key of ["previous_stop_code", "previous_handoff", "next"] as const) {
      if (started[key] !== undefined) previous[key] = started[key];
    }
    return {
      ...stepped, ...previous,
      started: started["started"] ?? null,
      events: mergeEvents(startEvents, stepEvents),
    };
  }
}
