/**
 * `session export --induce` 的归纳面：动作记录 → 每步 done 候选。
 *
 * 与 `session-export.ts` 拆开的原因：导出器本体已接近 800 行硬顶，而「怎么从两份状态视图
 * 挑一个 done」是可独立审查的判定（false→true 判别、候选排序、弱否定加正向锚、缺口归因）。
 * 这里**不落盘、不拼 app.mjs**，只回答「哪一步能拿到什么信号、拿不到是哪种缺口」。
 *
 * 纪律：
 *   - 只认显式 `action.step`（pilot 驾驶步号，也是 `states/<step>-*.json` 的键）。手写
 *     `act` 行没有 step → **不可归纳**，绝不按数组位置猜（否则会把别人的快照绑到自己身上）。
 *   - 候选排序：`all_of`（URL+DOM 双证）> 非 URL 的 DOM 候选 > URL-only；裸否定（`not(...)`、
 *     `gone`/`hidden`）不单独采用，能用 URL 变化做正向锚时组合成 `all_of`，否则算缺口。
 *   - 一次归纳只是**候选**：false→true 只证明「这次动作改变了它」，不证明跨 run 稳定；
 *     稳定性由重放 lane 与调用方负责，不在这里假装。
 */
import fs from "node:fs";
import path from "node:path";
import { induceSignals, type StateView } from "../flow/signal-induction.ts";
import { isWeakNegativeSignal, type SignalSpec } from "../engine/signals.ts";

/** 归纳只需要的动作事实（`RecordedAction` 的结构子集，避免反向依赖导出器）。 */
export interface InducibleAction {
  ok: boolean;
  /** pilot 驾驶步号（1 基）；缺 = 手写 act 行，无法归纳。 */
  step?: number;
}

export type InduceGap =
  | "no-step"
  | "missing-before"
  | "missing-after"
  | "no-signal"
  | "weak-signal";

export interface InduceOutcome {
  /** 步号 → 候选 done；缺 = 该步不可归纳。 */
  doneByStep: Map<number, SignalSpec>;
  /** 不可归纳的步与原因（有界；给 CLI/失败文案用）。 */
  gaps: Array<{ step: number; reason: InduceGap }>;
  /** 实际查找的快照目录（绝对路径；失败文案要能指出找过哪里）。 */
  statesDir: string;
}

/** 读一份 `states/<step>-{before,after}.json`；形状不完整 = null（按缺口处理）。 */
export function readStateView(file: string): StateView | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec["url"] !== "string" || typeof rec["elems"] !== "object" || rec["elems"] === null) return null;
    if (Array.isArray(rec["elems"])) return null;
    return parsed as StateView;
  } catch {
    return null;
  }
}

/** URL 变化截一个路径锚（`/b.html`）；根路径/畸形 URL = 没有可用锚。 */
function urlAnchor(beforeUrl: string, afterUrl: string): SignalSpec | null {
  if (beforeUrl === afterUrl) return null;
  try {
    const pathname = new URL(afterUrl).pathname;
    // 锚必须在动作前为假：同 path 仅 query 变化时 pathname 在 before 已成立，不能当正向锚。
    if (pathname === "" || pathname === "/" || beforeUrl.includes(pathname)) return null;
    return { url_contains: pathname };
  } catch {
    return null;
  }
}

/** 从归纳候选里挑一个「够硬」的：all_of > DOM > URL；裸否定用 URL 正向锚兜底。 */
function pickSignal(before: StateView, after: StateView, ind: ReturnType<typeof induceSignals>): SignalSpec | null {
  const usable = (s: SignalSpec): boolean => !isWeakNegativeSignal(s);
  const strong = ind.candidates.find((c) => c.kind === "all_of" && usable(c.signal));
  if (strong !== undefined) return strong.signal;
  const dom = ind.candidates.find((c) => c.kind !== "url" && c.kind !== "all_of" && c.stability >= 1 && usable(c.signal));
  if (dom !== undefined) return dom.signal;
  const url = ind.candidates.find((c) => c.kind === "url" && usable(c.signal));
  if (url !== undefined) return url.signal;
  // 裸否定（gone/hidden）在「关弹层/删行」这类步上是合法翻转：加 URL 正向锚后可用。
  const weak = ind.candidates.find((c) => isWeakNegativeSignal(c.signal));
  if (weak === undefined) return null;
  const anchor = urlAnchor(before.url, after.url);
  return anchor === null ? null : { all_of: [anchor, weak.signal] };
}

/** 按显式 `step` 归纳；不做位置回退（见文件头纪律）。 */
export function induceDoneFor(
  actions: readonly InducibleAction[],
  recordPath: string,
  opts: { cwd?: string; statesDir?: string | null } = {},
): InduceOutcome {
  const statesDir = path.resolve(
    opts.cwd ?? process.cwd(),
    opts.statesDir ?? path.join(path.dirname(recordPath), "states"),
  );
  const doneByStep = new Map<number, SignalSpec>();
  const gaps: Array<{ step: number; reason: InduceGap }> = [];
  for (const [idx, a] of actions.entries()) {
    if (a.ok !== true) continue;
    if (typeof a.step !== "number") {
      gaps.push({ step: idx + 1, reason: "no-step" });
      continue;
    }
    const before = readStateView(path.join(statesDir, `${a.step}-before.json`));
    if (before === null) { gaps.push({ step: a.step, reason: "missing-before" }); continue; }
    const after = readStateView(path.join(statesDir, `${a.step}-after.json`));
    if (after === null) { gaps.push({ step: a.step, reason: "missing-after" }); continue; }
    const ind = induceSignals(before, after, { max: 12 });
    const signal = pickSignal(before, after, ind);
    if (signal === null) {
      const weakOnly = ind.candidates.length > 0 && ind.candidates.every((c) => isWeakNegativeSignal(c.signal));
      gaps.push({ step: a.step, reason: weakOnly ? "weak-signal" : "no-signal" });
      continue;
    }
    doneByStep.set(a.step, signal);
  }
  return { doneByStep, gaps, statesDir };
}
