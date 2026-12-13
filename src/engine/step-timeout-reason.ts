/**
 * 步级挂钟帽（`step_timeout`）的停因文案：**按本次 run 实测的时间构成拼装**。
 *
 * 为什么单独成文件：`executor.ts` 的唯一执行循环是存量只减不增的行预算文件，文案构造
 * 必须是纯函数才能被离线断言——这里只读事实（时间账 + 本 run 的梯级轮数），不发起任何
 * 页面往返，也不改任何执行语义。
 *
 * 诚实纪律（停因文案不许替人归因）：
 *   - 账本轮数 = **本 run 自己的 trace**（与 app 层 `summarizeDecisions` 同口径：读 trace 行的
 *     `method` / `decision_kind`）；`reobserve + escalate === 0` 时文案**不得**说宽扫/升级循环
 *     还在搜索——那轮根本没跑过。
 *   - 时间去向 = 各阶段自己累加的墙钟（动作后 done 轮询 / 选择段 / 动作执行 / 静默等待），
 *     差额记为 other（导航、抽池、收尾观察）。主耗时桶在文案里点名。
 *   - 「下一步建议」按构成回流：done 轮询主导 ⇒ 指向 done 信号/选择器（放宽 `timeoutMs`
 *     只会拉长同一段等待，不会让信号成立）；宽扫/升级轮主导 ⇒ 才建议放宽 `timeoutMs` /
 *     收窄该步；两者都占 ⇒ 两段都给。
 */
import type { TraceStep } from "./audit.ts";

/** 本次 run 的时间账（毫秒；各阶段往里累加，停因文案只读）。 */
export interface StepTimeLedger {
  /** 动作后 done 轮询（`done_timeout_ms` 窗口内的 SPA settle 循环）累计。 */
  donePollMs: number;
  /** 页面静默等待（稳定门 settle）与水合重扫等待累计。 */
  settleMs: number;
  /** 动作执行（stale 重试 + 分派 + 取证）累计。 */
  actionMs: number;
  /** 选择段（规则命中 + 模型咨询 + 宽扫/升级轮）累计。 */
  decideMs: number;
}

/** 新建一本空账（run() 开头一笔；每阶段就地累加）。 */
export function createStepTimeLedger(): StepTimeLedger {
  return { donePollMs: 0, settleMs: 0, actionMs: 0, decideMs: 0 };
}

/**
 * 给一个阶段计时并累加进账本（缺账 = 不计时，原样执行）。
 *
 * 记账出口只有两个：`timed`（阶段墙钟）与 `addMs`（阶段自己已经拿到的等待读数，如 settle 的
 * `waitedMs`）——调用点不自己算差值。
 */
export async function timed<T>(
  ledger: StepTimeLedger | undefined, key: keyof StepTimeLedger, fn: () => Promise<T>,
): Promise<T> {
  const started = Date.now();
  try {
    return await fn();
  } finally {
    addMs(ledger, key, Date.now() - started);
  }
}

/** 把一个已知的等待读数累加进账本（缺账/非有限值 = 不记）。 */
export function addMs(ledger: StepTimeLedger | undefined, key: keyof StepTimeLedger, ms: number): void {
  if (ledger === undefined || !Number.isFinite(ms) || ms <= 0) return;
  ledger[key] += ms;
}

/**
 * 本 run 自己的梯级轮数——与 app 层 `summarizeDecisions` 同口径（trace 行的
 * `decision_kind` 优先，旧行按精确串回退）。停因文案只认这份账，不认任何假设。
 */
export function countLadderRounds(trace: readonly TraceStep[]): { reobserve: number; escalate: number } {
  let reobserve = 0;
  let escalate = 0;
  for (const t of trace) {
    const m = typeof t["method"] === "string" ? String(t["method"]) : "other";
    const kind = t["decision_kind"];
    const isModel = kind === "model"
      || (kind === undefined && (m === "laya" || m === "laya:reobserve" || m === "laya:adjudicated"));
    if (isModel) {
      if (m.endsWith(":reobserve")) reobserve += 1;
    } else if (kind === "escalate" || (kind === undefined && m === "escalate")) {
      escalate += 1;
    }
  }
  return { reobserve, escalate };
}

/** `timeoutMs` 的语义说明（整步挂钟帽；两种构成下都在）。 */
export const STEP_TIMEOUT_CAP_NOTE =
  "timeoutMs is the WHOLE-STEP wall-clock cap (settle, wider re-look, escalation and actions inside this step all share it), "
  + "not a per-action timeout";

/** 下一步建议 · done 轮询主导（放宽 `timeoutMs` 不会让信号成立）。 */
export const STEP_TIMEOUT_NEXT_DONE =
  "the step's done signal never held inside the post-action done-poll window — fix the done signal/selector "
  + "(or the action that should make it hold); raising timeoutMs only lengthens that same wait, it will not make the signal hold";

/** 下一步建议 · 宽扫/升级轮主导（此时放宽 `timeoutMs` / 收窄该步才有用）。 */
export const STEP_TIMEOUT_NEXT_LOOP =
  "the wider re-look/escalation loop was still searching when the cap ran out — raise timeoutMs, "
  + "narrow this step's done/target, or split the flow";

/** 本 run 账本轮数在 reason 里的写法（`stepTimeoutReason` 拼装；解析与产出同源）。 */
const LEDGER_ROUNDS_RE = /reobserve (\d+), escalate (\d+)/;

/**
 * 报告面分流用的事实：**本次 run 的 reason 给了哪几段建议**。
 *
 * 为什么不直接读结构化账本：账本只在执行器 `run()` 闭包里活着，唯一出口是这条 reason 字符串
 * （`step_timeout` 停因的 `stop_reason`），产物 JSON 里没有它的结构化投影。
 *
 * 判定口径：
 *   - `rounds` = reason 里点名的账本轮数（解析不出来 ⇒ null ⇒ 视同"轮数不可证"）；
 *   - `done`   = reason 是否给了 done 主导那段建议（整段常量包含，不解析散文）；
 *   - `loop`   = reason 是否给了宽扫/升级那段建议 **且** 轮数 > 0——零轮时恒 false：
 *     「放宽 timeoutMs」在 done 永不成立时必然无效，报告面不许在零轮 run 上给这段。
 */
export function stepTimeoutNextArms(reason: string): { rounds: number | null; done: boolean; loop: boolean } {
  const found = LEDGER_ROUNDS_RE.exec(reason);
  const rounds = found === null ? null : Number(found[1]) + Number(found[2]);
  return {
    rounds,
    done: reason.includes(STEP_TIMEOUT_NEXT_DONE),
    loop: rounds !== null && rounds > 0 && reason.includes(STEP_TIMEOUT_NEXT_LOOP),
  };
}

/** 停因文案的输入事实（全部来自本次 run；无一项是推断）。 */
export interface StepTimeoutReasonInput extends StepTimeLedger {
  stepNo: number;
  /** 步级声明的整步挂钟帽（毫秒）。 */
  timeoutMs: number;
  /** 整步实际墙钟（毫秒）。 */
  elapsedMs: number;
  /** 本步动作后 done 轮询窗口（毫秒；`done_timeout_ms`）。 */
  doneTimeoutMs: number;
  /** 本 run 账本里的宽扫重看轮数。 */
  reobserve: number;
  /** 本 run 账本里的升级（老师点名）轮数。 */
  escalate: number;
}

type BucketKey = "donePoll" | "decide" | "action" | "settle" | "other";

const BUCKET_LABEL: Record<BucketKey, string> = {
  donePoll: "post-action done polling",
  decide: "decision rounds (rule hits / model asks)",
  action: "action execution",
  settle: "settle waits",
  other: "other (navigation / pool extraction / observation)",
};

function ms(v: number): number {
  return Math.max(0, Math.round(Number.isFinite(v) ? v : 0));
}

/**
 * 按实测构成拼 `step_timeout` 的 reason。
 *
 * 硬约束：`reobserve + escalate === 0` 时文案不出现「宽扫/升级循环还在搜索」或任何等价说法，
 * 并点名时间实际花在哪；下一步建议按主耗时桶分流。
 */
export function stepTimeoutReason(i: StepTimeoutReasonInput): string {
  const elapsed = ms(i.elapsedMs);
  const rounds = i.reobserve + i.escalate;
  const buckets: Array<{ key: BucketKey; ms: number }> = [
    { key: "donePoll", ms: ms(i.donePollMs) },
    { key: "decide", ms: ms(i.decideMs) },
    { key: "action", ms: ms(i.actionMs) },
    { key: "settle", ms: ms(i.settleMs) },
  ];
  const known = buckets.reduce((sum, b) => sum + b.ms, 0);
  buckets.push({ key: "other", ms: Math.max(0, elapsed - known) });
  const dominant = buckets.reduce((top, b) => (b.ms > top.ms ? b : top), buckets[0]!);
  const labelOf = (key: BucketKey): string => key === "decide" && rounds > 0
    ? `${BUCKET_LABEL.decide}, incl. the wider re-look/escalation rounds`
    : BUCKET_LABEL[key];
  const composition = buckets
    .map((b) => `${labelOf(b.key)} ~${b.ms} ms${b.key === "donePoll" ? ` (done_timeout_ms=${i.doneTimeoutMs} per action)` : ""}`)
    .join(", ");
  const searched = rounds === 0
    ? "no wider re-look or escalation round ran in this run"
    : `the wider re-look/escalation loop ran ${rounds} round(s) and was still searching when the cap ran out`;
  const doneDominant = dominant.key === "donePoll" && dominant.ms > 0;
  const next: string[] = [];
  if (doneDominant) next.push(STEP_TIMEOUT_NEXT_DONE);
  if (rounds > 0 && (dominant.key === "decide" || doneDominant)) next.push(STEP_TIMEOUT_NEXT_LOOP);
  if (next.length === 0) {
    next.push(
      `the cap ran out while ${labelOf(dominant.key)} was still working — raise timeoutMs only if that work `
      + `legitimately needs longer; otherwise narrow this step's done/target or split the flow`,
    );
  }
  return `step-level timeoutMs=${i.timeoutMs} exhausted on step ${i.stepNo} (step wall clock ~${elapsed} ms) — `
    + `this run's ledger: reobserve ${i.reobserve}, escalate ${i.escalate} (${searched}); `
    + `time went mainly to ${labelOf(dominant.key)} (~${dominant.ms} ms of ~${elapsed} ms): ${composition}; `
    + `no further round starts past the declared step deadline; `
    + `${STEP_TIMEOUT_CAP_NOTE}. Next: ${next.join(" ")}`;
}
