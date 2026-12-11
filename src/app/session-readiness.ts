/**
 * 会话 `observe` / `act` 的**就绪判档**（additive 证据键 `readiness`）：池为空时回答
 * 「页面还没就绪」还是「页面确实没有可解析的候选」。
 *
 * 两块事实**并存**（旧契约不可破坏）：
 *   - `document_state` / `elements` / `verdict`（`loading|empty`）= **已发布、已桥暴露**的旧口径
 *     （按 `document.readyState` 二档判读）：任何按 `verdict === "empty"` 或 `document_state`
 *     分支的消费方继续可用，键与值域一字不动；
 *   - `pool_verdict`（`navigating|not_ready|ready|ready_empty`）+ `evidence` + `hint` = 引擎
 *     `_poolReadiness` 的四档判档（判据唯一出处，不另写一套）。`evidence.settled` 为 `null`
 *     表示本面**没有 settle 证据**（observe 不跑 settle，一次安装最少要等一个 quietMs）；
 *     `evidence.settle_sensor:"unavailable"` = 传感器读不到页面突变，此时 `settle_timed_out`
 *     **不**表示页面在变（口径见 `engine/settle.ts`），不得谎报。
 *
 * 纪律：**池非空时不出现**（健康路径响应逐字节不变）；整块 ≤600 字符，超限先丢 `hint`、再丢
 * `evidence`（旧三键恒在）；判档失败 = 缺键、不阻断动作。
 */
import type { AnyPage, Readiness } from "../engine/executor-types.ts";
import type { SettleResult } from "../engine/settle.ts";

/** `readiness` 整块的序列化字符上限（有界优先于信息量）。 */
const READINESS_BLOCK_MAX_CHARS = 600;
/** `hint` 的字符上限。 */
const READINESS_HINT_MAX_CHARS = 160;
/** 旧口径 `document_state` 的闭集（`document.readyState` 读不到 = `unknown`）。 */
const DOCUMENT_STATES = ["loading", "interactive", "complete", "unknown"] as const;

/** 判档器的最小结构面（只读；`BrowserMiddleware._poolReadiness` 是唯一实现）。 */
export interface PoolReadinessJudge {
  _poolReadiness(
    page: AnyPage, settleRes: SettleResult | null, waitedMs: number, budgetMs: number, poolSize: number,
  ): Promise<Readiness>;
}

export interface SessionReadinessDeps {
  /** 判档器访问器（在 try 内调用：构造/判档失败都只是缺键，不阻断动作）。 */
  mw: () => PoolReadinessJudge;
  page: AnyPage;
  /** 本次判档针对的池大小（池空 = 0）。 */
  poolSize: number;
  /** 旧口径 `elements`（观察到的元素数）；缺省 = 池大小。 */
  elementCount?: number;
  /** `act` 面的 settle 结论；`observe` 面没有 settle ⇒ 缺省 null（evidence.settled 随之为 null）。 */
  settle?: SettleResult | null;
  /** settle 实际等待的毫秒；缺省 0。 */
  waitedMs?: number;
  /** 池就绪预算；会话面没有该闸门，缺省 0（证据里的 budget_ms 因此恒 0）。 */
  budgetMs?: number;
}

/** 旧口径的 `document_state`：`_poolReadiness` 的 sniff 读的就是 `document.readyState`，同一事实。 */
function documentStateOf(raw: unknown): (typeof DOCUMENT_STATES)[number] {
  return typeof raw === "string" && (DOCUMENT_STATES as readonly string[]).includes(raw)
    ? raw as (typeof DOCUMENT_STATES)[number] : "unknown";
}

/** 四档判档的下一步建议（固定文案，不含页面内容；`ready` 档不需要）。 */
function hintFor(verdict: Readiness["verdict"], evidence: Record<string, unknown>): string | undefined {
  if (verdict === "ready") return undefined;
  if (evidence["settle_sensor"] === "unavailable") {
    return "settle 传感器不可读（读不到页面突变）：本次没有静默证据，不代表页面在变——重试 observe，或用 waitFor 锚定目标出现";
  }
  if (verdict === "ready_empty") {
    return "页面已静默且加载完成，但池里没有任何可解析元素：换 selector、放宽 includeHidden，或确认页面确实为空";
  }
  const readyState = typeof evidence["ready_state"] === "string" ? evidence["ready_state"] : "unknown";
  const settled = evidence["settled"];
  if (readyState === "loading") {
    return "页面仍在加载（readyState=loading）：重试 observe，或用 waitFor 等到目标出现";
  }
  if (settled === null) {
    return `页面未确认就绪（readyState=${readyState}，本面没有 settle 证据）：重试 observe，或用 waitFor 锚定目标出现`;
  }
  return `页面未静默完成（readyState=${readyState}）：重试 observe，或用 waitFor 锚定目标出现`;
}

/** 整块 ≤600 字符：超限先丢 `hint`，仍超限丢 `evidence`——旧三键 + `pool_verdict` 恒在。 */
function boundBlock(block: Record<string, unknown>): Record<string, unknown> {
  if (JSON.stringify(block).length <= READINESS_BLOCK_MAX_CHARS) return block;
  const { hint: _hint, ...noHint } = block as Record<string, unknown> & { hint?: unknown };
  if (JSON.stringify(noHint).length <= READINESS_BLOCK_MAX_CHARS) return noHint;
  return {
    document_state: block["document_state"],
    elements: block["elements"],
    verdict: block["verdict"],
    pool_verdict: block["pool_verdict"],
  };
}

/**
 * 判一次档并投影成 `{ readiness: { document_state, elements, verdict, pool_verdict, evidence, hint? } }`；
 * 判档失败/池非空 = `{}`。调用方直接 `Object.assign` 合并——包一层是为了不与既有响应键撞名。
 */
export async function sessionReadiness(deps: SessionReadinessDeps): Promise<Record<string, unknown>> {
  try {
    const settleRes = deps.settle ?? null;
    const readiness = await deps.mw()._poolReadiness(
      deps.page, settleRes, deps.waitedMs ?? 0, deps.budgetMs ?? 0, deps.poolSize,
    );
    const evidence: Record<string, unknown> = {
      ...readiness.evidence,
      ...(settleRes?.sensor_unavailable === true ? { settle_sensor: "unavailable" } : {}),
    };
    // 旧口径：`document_state` 由 sniff 的 ready_state 给出（同一份 document.readyState 读数），
    // `verdict` 仍是二档（complete ⇒ empty，其余 ⇒ loading）。
    const documentState = documentStateOf(evidence["ready_state"]);
    const counted = Number(deps.elementCount ?? deps.poolSize);
    const hint = hintFor(readiness.verdict, evidence);
    return {
      readiness: boundBlock({
        document_state: documentState,
        elements: Number.isFinite(counted) ? Math.max(0, Math.round(counted)) : 0,
        verdict: documentState === "complete" ? "empty" : "loading",
        pool_verdict: readiness.verdict,
        evidence,
        ...(hint === undefined ? {} : { hint: hint.length <= READINESS_HINT_MAX_CHARS ? hint : `${hint.slice(0, READINESS_HINT_MAX_CHARS - 1)}…` }),
      }),
    };
  } catch {
    return {};
  }
}
