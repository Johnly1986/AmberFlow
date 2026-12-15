/**
 * `amber pilot` 的**兜底指令分派面**（从 pilot-runtime 拆出，守其 800 行硬上限）。
 *
 * 纪律不变（与 session 同源）：stdin 每行一个 JSON 对象；resume/redirect/finish/abort
 * 闭集；单行失败 = 回执一条错误后继续等下一条，不杀会话；只有 finish(信号验证成立)/
 * abort/EOF 关闭会话。状态所有权仍在 PilotRuntime——本模块只经 `PilotCommandTarget`
 * 读写它的公开面，不持有第二份状态（拆文件不是第二套语义）。
 */
import { NAVIGATION_GOTO_TIMEOUT_MS } from "../support/tuning.ts";
import type { ElemPool } from "../engine/elem-model.ts";
import { disallowedHost, type AnyPage } from "../engine/executor.ts";
import { urlOf } from "../engine/extraction.ts";
import { envelopeStopNow } from "./pilot-evidence.ts";
import { settle } from "../engine/settle.ts";
import type { PilotLedger } from "./pilot-ledger.ts";
import {
  PILOT_AGENT_COMMANDS, PILOT_BUDGET_EXTEND_STEPS, PILOT_BUDGET_TOTAL_CEILING,
  type PilotAgentCommand, type PilotConsult, type PilotHandoff, type PilotOptions, type PilotProof, type PilotRecordLine, type PilotStopCode,
} from "./pilot-contract.ts";
import { errMsg, isObj, nonEmpty } from "./session-runtime-contract.ts";
import { clipText } from "../support/text.ts";

/** 分派面需要的运行时公开面（唯一实现 = PilotRuntime；本模块不另存状态）。 */
export interface PilotCommandTarget {
  readonly driverMode: "model" | "agent";
  readonly opts: PilotOptions;
  readonly hosts: string[] | null;
  readonly slots: Record<string, string>;
  readonly forbidden: Set<string>;
  readonly ledger: PilotLedger;
  readonly lastPool: ElemPool | null;
  readonly lastPickedRef: string | null;
  readonly stepCount: number;
  /** 已授予的步预算；`continue` 追加它（预算段可变，驾驶循环每次读）。 */
  maxSteps: number;
  handoffOpen: PilotHandoff | null;
  attestConsult: PilotConsult | null;
  pendingConsult: PilotConsult | null;
  resumeHint: string | null;
  /** resume 字符串值的待注入值（hint 命中时按命中目标的键落地）。 */
  pendingValue: string | null;
  inertRun: number;
  finished: boolean;
  aborted: boolean;
  stopCode: PilotStopCode | null;
  proof: PilotProof;
  fallbackCount: number;
  respond(obj: Record<string, unknown>): void;
  /** 未决值需求的值袋键（needs_value 记录的键；null = 无未决值需求）。 */
  valueNeedKey(): string | null;
  page(): Promise<AnyPage>;
  redirectReset(): void;
  signalHeld(spec: Record<string, unknown>): Promise<boolean>;
  answerAttest(answer: "approve" | "reject"): Promise<"approved" | "rejected" | "expired" | "stale" | "off_envelope" | "none">;
  answerConsult(answer: "approve" | "reject"): Promise<"approved" | "rejected" | "expired" | "none">;
  record(line: PilotRecordLine): void;
}

/**
 * 兜底指令入口：空行/坏 JSON/未知指令都只是**单行失败**（回执已发、继续等下一条）。
 * 返回 "stay"（继续等）| "drive"（回驾驶轮）| "close"（收尾）。
 *
 * 预算停因（`budget_exceeded`）只认 `continue`：其余指令（含坏行）保持既有
 * `budget_exhausted` 拒绝——"消费了却无效"是最坏形态，所以不做静默放行。
 */
export async function handlePilotLine(target: PilotCommandTarget, line: string): Promise<"stay" | "drive" | "close"> {
  const raw = line.charCodeAt(0) === 0xfeff ? line.slice(1) : line;
  if (target.stopCode === "budget_exceeded") {
    const cont = budgetContinueArgs(raw);
    if (cont === null) {
      target.respond({ type: "command_result", ok: false, code: "budget_exhausted", reason: "max steps reached — resume/redirect are refused; send continue to extend the budget" });
      return "stay";
    }
    return await handlePilotCommand(target, "continue", cont);
  }
  if (raw.trim() === "") return "stay";
  let req: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isObj(parsed)) throw new Error("not an object");
    req = parsed;
  } catch (e) {
    target.respond({ type: "error", ok: false, code: "config_error", reason: `bad JSONL: ${errMsg(e)}` });
    return "stay";
  }
  const cmd = req["cmd"] ?? req["type"];
  if (typeof cmd !== "string" || !(PILOT_AGENT_COMMANDS as readonly string[]).includes(cmd)) {
    target.respond({
      type: "error", ok: false, code: "config_error",
      reason: `pilot commands are ${PILOT_AGENT_COMMANDS.join(" | ")} (got ${JSON.stringify(cmd)})`,
    });
    return "stay";
  }
  return await handlePilotCommand(target, cmd as PilotAgentCommand, req);
}

/** 预算停因下唯一放行的行：`{"cmd":"continue",…}`；坏行或别的指令一律返回 null（保持既有拒绝）。 */
function budgetContinueArgs(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isObj(parsed)) return null;
    return (parsed["cmd"] ?? parsed["type"]) === "continue" ? parsed : null;
  } catch {
    return null;
  }
}

function maskAnswerArgs(args: Record<string, unknown>): Record<string, unknown> {  return {
    ...args, ...(args["value"] === undefined ? {} : { value: "<已省略>" }),
    ...(typeof args["consult_id"] === "string" ? { consult_id: clipText(args["consult_id"], 200) } : {}),
    ...(typeof args["reason"] === "string" ? { reason: clipText(args["reason"], 300) } : {}),
  };
}

function consultGate(target: PilotCommandTarget, cmd: PilotAgentCommand): "stay" | null {
  if ((target.attestConsult !== null || target.pendingConsult !== null)
    && cmd !== "answer" && cmd !== "redirect" && cmd !== "abort") {
    target.record({ i: target.stepCount, ts: new Date().toISOString(), type: "command", command: cmd, args: {}, rejected: "consult_open" });
    target.respond({ type: "command_result", ok: false, code: "consult_open", reason: `consult is open; answer or redirect/abort (got ${cmd})` });
    return "stay";
  }
  return null;
}

/** `answer` 的应答面：只认 open consult + 匹配 id + answer_set 内的值；超时不落终态。 */
async function answerConsult(target: PilotCommandTarget, args: Record<string, unknown>): Promise<"stay" | "close" | "drive"> {
  const consult = target.pendingConsult ?? target.attestConsult;
  if (consult === null) {
    target.respond({ type: "command_result", ok: false, code: "config_error", reason: "answer without an open consult" });
    return "stay";
  }
  if (String(args["consult_id"] ?? "") !== consult.id) {
    target.respond({ type: "command_result", ok: false, code: "config_error", reason: "answer.consult_id does not match the open consult" });
    return "stay";
  }
  if (args["kind"] !== undefined && args["kind"] !== consult.kind) {
    target.respond({ type: "command_result", ok: false, code: "config_error", reason: "answer.kind does not match the open consult" });
    return "stay";
  }
  if (args["answer"] !== "approve" && args["answer"] !== "reject") {
    target.respond({ type: "command_result", ok: false, code: "config_error", reason: "answer must be approve|reject" });
    return "stay";
  }
  // 登录墙咨询：approve 只搬一次性批准并回驾驶轮（真正执行在 selectTool 按 esig 重定位）；
  // reject/过期落原停因 account_wall_before（零动作、不耗步）。
  if (consult.kind !== "attest") {
    if (args["answer"] === "reject") {
      const rejected = await target.answerConsult("reject");
      if (rejected === "expired") {
        target.respond({ type: "command_result", ok: false, code: "consult_expired", reason: "consult deadline passed" });
        return "stay";
      }
      target.respond({ type: "command_result", ok: true, answer: "rejected" });
      return "stay";
    }
    const approved = await target.answerConsult("approve");
    if (approved === "expired") {
      target.respond({ type: "command_result", ok: false, code: "consult_expired", reason: "consult deadline passed" });
      return "stay";
    }
    if (approved === "none") {
      target.respond({ type: "command_result", ok: false, code: "config_error", reason: "consult has no pending wall candidate" });
      return "stay";
    }
    target.respond({ type: "command_result", ok: true, answer: "approved" });
    return "drive";
  }
  if (args["answer"] === "reject") {
    const rejected = await target.answerAttest("reject");
    if (rejected === "expired") {
      target.respond({ type: "command_result", ok: false, code: "consult_expired", reason: "consult deadline passed" });
      return "stay";
    }
    target.respond({ type: "command_result", ok: true, answer: "rejected" });
    return "stay";
  }
  const result = await target.answerAttest("approve");
  if (result === "expired" || result === "stale" || result === "off_envelope") {
    target.respond({
      type: "command_result", ok: false,
      code: result === "expired" ? "consult_expired" : result === "off_envelope" ? "consult_off_envelope" : "consult_stale",
      reason: result === "expired" ? "consult deadline passed"
        : result === "off_envelope" ? "the page is outside the declared host envelope or unreachable"
          : "final signal is no longer held",
    });
    return "stay";
  }
  if (result === "rejected") {
    target.respond({ type: "command_result", ok: false, code: "consult_rejected", reason: "consult was rejected; redirect/abort to continue" });
    return "stay";
  }
  target.respond({ type: "command_result", ok: true, answer: "approved" });
  return "close";
}

/**
 * `continue` 的实现（从分派 switch 拆出，守 150 行新函数上限）：预算停因专用，
 * 追加步数并接上同一驾驶段（状态/账本/证据连续，不是新 pilot）。
 */
async function applyBudgetContinue(target: PilotCommandTarget, args: Record<string, unknown>): Promise<"stay" | "drive"> {
  if (target.stopCode !== "budget_exceeded") {
    target.respond({ type: "command_result", ok: false, code: "config_error", reason: `continue needs an open budget_exceeded stop (current: ${target.stopCode ?? "none"})` });
    return "stay";
  }
  const rawExtend = args["extend_steps"];
  const extend = rawExtend === undefined
    ? PILOT_BUDGET_EXTEND_STEPS
    : (typeof rawExtend === "number" && Number.isInteger(rawExtend) && rawExtend >= 1 && rawExtend <= 200 ? rawExtend : null);
  if (extend === null) {
    // 显式给值就按显式判定：拒绝而不是静默 clamp（静默改写调用方预算 = 无效消费）。
    target.respond({
      type: "command_result", ok: false, code: "config_error",
      reason: `extend_steps must be an integer 1..200 (got ${JSON.stringify(rawExtend)})`,
    });
    return "stay";
  }
  if (target.maxSteps + extend > PILOT_BUDGET_TOTAL_CEILING) {
    target.respond({
      type: "command_result", ok: false, code: "budget_ceiling", can_continue: false,
      reason: `granted ${target.maxSteps} + ${extend} exceeds the total ceiling ${PILOT_BUDGET_TOTAL_CEILING} — split the task instead of extending`,
    });
    return "stay";
  }
  target.maxSteps += extend;
  target.handoffOpen = null;
  target.stopCode = null;   // 预算停因解除：回到驾驶轮，下一轮从同一状态继续
  target.inertRun = 0;
  target.respond({ type: "command_result", ok: true, continued: true, extend_steps: extend, max_steps: target.maxSteps, step: target.stepCount });
  return "drive";
}

/**
 * `resume.goal` 细化题面：弃权是「按这个题面无法决策」，正确响应是把题面改得更可达（补背景 /
 * 补目标），而不是接管任务。**不调 `redirectReset()`**——细化不是换语境：步史、账本、禁选全部
 * 保留，同一目标再试仍受 `guardStop` 约束（重试风暴的硬界在既有停因里）。返回回执用的题面摘要；
 * `null` = 本次没给 goal（回执不出现该键）。
 */
function refineGoal(target: PilotCommandTarget, args: Record<string, unknown>): string | null {
  const goal = args["goal"];
  if (typeof goal !== "string" || !nonEmpty(goal)) return null;
  target.opts.goal = clipText(goal, 400);
  return clipText(goal, 200);
}

/** 一条已校验指令的分派（resume/redirect/finish/abort 闭集）。 */
export async function handlePilotCommand(
  target: PilotCommandTarget, cmd: PilotAgentCommand, args: Record<string, unknown>,
): Promise<"stay" | "drive" | "close"> {
  target.fallbackCount += 1;
  const gate = consultGate(target, cmd);
  if (gate !== null) return gate;
  // 值不落明文轨迹（与 pilot export 的「值已省略」同一纪律）：record 里 value 只留省略标记。
  // `note` 等非敏感协议字段刻意保留在 command 行：它唯一出口就是 pilot 自身 trace/record，
  // 不进会话/桥响应投影（投影只回 cmd/outcome 等固定键）。
  const masked = maskAnswerArgs(args);
  target.record({ i: target.stepCount, ts: new Date().toISOString(), type: "command", command: cmd, args: masked });
  switch (cmd) {
    case "resume": {
      // agent 驾驶模式：resume 就是每步点名，无需 open handoff；model 模式 = 解除停因交接。
      if (target.handoffOpen === null && target.driverMode !== "agent") {
        target.respond({ type: "command_result", ok: false, code: "config_error", reason: "resume without an open handoff" });
        return "stay";
      }
      // resume.value 显式给值（红线②：值只能从这里或预声明 slots 来）：
      // 对象 = 多槽 k:v 全并入值袋（语义逐字节不变）；字符串 = 单值，键序
      // target（显式命名）→ needs_value 记录的目标键 → "resumed"（缺省兜底，真实标签永不命中它）。
      // 同时记 pendingValue：resume 另带 hint 时值跟 hint 目标走（命中时注入命中元素的键）。
      const value = args["value"];
      if (isObj(value)) {
        for (const [k, v] of Object.entries(value)) {
          // 对象形的首选给值路径同样可能是占位直传；字符串/对象两臂必须同一 fail-closed。
          if (typeof v === "string" && /^<[^<>]+>$/.test(v)) {
            target.respond({
              type: "command_result", ok: false, code: "config_error",
              reason: "resume value is a key placeholder (<...>) — supply the real value explicitly",
            });
            return "stay";
          }
          if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
            target.slots[clipText(String(k), 40)] = String(v);
          }
        }
      } else if (typeof value === "string" && nonEmpty(value)) {
        // `unblock_actions` 的值位是 `<键名>` 占位；原样直传必须 fail-closed，不能把占位写进页面。
        if (/^<[^<>]+>$/.test(value)) {
          target.respond({
            type: "command_result", ok: false, code: "config_error",
            reason: "resume value is a key placeholder (<...>) — supply the real value explicitly",
          });
          return "stay";
        }
        const key = clipText(String(args["target"] ?? ""), 40) || target.valueNeedKey() || "resumed";
        target.slots[key] = value;
        target.pendingValue = value;
      }
      // resume.skip：把最近一次驾驶选中的目标加入禁选后继续（不点名换目标的兜底）。
      const skipped = args["skip"] === true && target.lastPickedRef !== null;
      if (skipped) {
        target.forbidden.add(target.lastPickedRef as string);
        const skippedEl = target.lastPool?.[target.lastPickedRef as string];
        if (skippedEl !== undefined) target.ledger.bump(skippedEl, "resume.skip", "skipped");
      }
      // resume.hint 点名收窄：写进下一步的规则档（hint 命中即确定性执行，零模型）。
      const hint = args["hint"];
      if (typeof hint === "string" && hint.trim() !== "") target.resumeHint = hint.trim();
      const goalDigest = refineGoal(target, args);
      target.inertRun = 0;
      target.handoffOpen = null;
      target.respond({ type: "command_result", ok: true, resumed: true, step: target.stepCount, ...(skipped ? { skipped: target.lastPickedRef } : {}), ...(goalDigest === null ? {} : { goal_digest: goalDigest }) });
      return "drive";
    }
    case "continue": return await applyBudgetContinue(target, args);
    case "redirect": {
      const url = args["url"];
      const goal = args["goal"];
      if (typeof url === "string" && nonEmpty(url)) {
        try {
          const page = await target.page();
          const bad = disallowedHost(url, target.hosts ?? undefined);
          if (bad !== null) throw new Error(bad);
          await page.goto(url, { timeout: NAVIGATION_GOTO_TIMEOUT_MS, waitUntil: "domcontentloaded" });
          try { await settle(page as never); } catch { /* settle 不抛 */ }
          target.redirectReset();
          target.respond({ type: "command_result", ok: true, redirected: true, url: urlOf(page) });
          return "drive";
        } catch (e) {
          target.respond({ type: "command_result", ok: false, code: "nav_failed", reason: errMsg(e) });
          return "stay";
        }
      }
      if (typeof goal === "string" && nonEmpty(goal)) {
        // redirect 只有 goal = 换总目标重驾驶（预算不清零；预算重置请起新 pilot）。
        target.opts.goal = clipText(goal, 400);
        target.redirectReset();
        target.respond({ type: "command_result", ok: true, redirected: true, goal_digest: clipText(goal, 200) });
        return "drive";
      }
      target.respond({ type: "command_result", ok: false, code: "config_error", reason: "redirect needs url or goal" });
      return "stay";
    }
    case "finish": {
      // 完成只认信号（红线③）：finish 声明最终信号（args.signal 或起会话时预声明的
      // --final-signal），checkSignal 验证成立才记 final_signal_held；不成立 = 单行被拒，
      // 交接保持打开，Agent 可 resume/redirect/abort。
      const argSig = args["signal"];
      const agentDeclared = isObj(argSig) && Object.keys(argSig).length > 0;
      const pre = isObj(target.opts.finalSignal) && Object.keys(target.opts.finalSignal).length > 0
        ? target.opts.finalSignal
        : null;
      const spec = agentDeclared ? argSig : pre;
      if (spec === null) {
        target.respond({
          type: "command_result", ok: false, code: "config_error",
          reason: 'finish needs a signal: {"cmd":"finish","signal":{...}} or a pre-declared --final-signal',
        });
        return "stay";
      }
      // 信封外的「信号成立」不是完成：与轮首/步尾同一判定（越界/导航失败回既有码，交接保持打开）。
      const gate = await envelopeStopNow(() => target.page(), target.hosts);
      if (gate !== null) {
        target.respond({
          type: "command_result", ok: false, code: gate.stop, pilot: true,
          reason: gate.reason
            ?? `the page left the hosts envelope (${gate.offEnvelope ?? ""}) — redirect back inside before finishing`,
        });
        return "stay";
      }
      // verified 只认预声明：预声明成立优先于 Agent 现场声明（否则「双成立」反而拿不到 verified）。
      let proof: PilotProof | null = null;
      if (pre !== null && await target.signalHeld(pre)) proof = "predeclared";
      else if (agentDeclared && await target.signalHeld(spec)) proof = "agent_declared";
      if (proof === null) {
        target.respond({
          type: "command_result", ok: false, code: "signal_not_held", pilot: true,
          reason: "declared final signal does not hold on the current page",
        });
        return "stay";
      }
      target.finished = true;
      target.stopCode = "final_signal_held";
      target.proof = proof;
      target.respond({ type: "command_result", ok: true, finished: true, signal_held: true, proof, pilot: true });
      return "close";
    }
    case "answer": return await answerConsult(target, args);
    case "abort": {
      target.finished = true;
      target.aborted = true;   // 终止（落已走轨迹）：stop_code 保持最近一次停因
      target.proof = "none";
      target.respond({ type: "command_result", ok: true, aborted: true });
      return "close";
    }
  }
}
