/**
 * 驾驶状态 `verify` 的唯一判定：信封 → 无变化记账 → 纠正回环 retry → 连续无变化停车。
 *
 * retry 是既有树上的边（`verify --retry→ select`），这里只负责**发不发**：
 * 同一 leg 最多一次；替代候选必须同 affordance family + 同 tag、与目标词面相关、
 * 未禁选且不是聚合容器；刚试过的目标记入账本 `no_change`。retry 本身不产生动作、
 * 不计预算（下一次 `invoke` 才计一步）；替代用**身份签名**跨重抽池定位，不用位置 ref。
 */
import { elemFamily, esig } from "../engine/extraction.ts";
import { FILLER_TOKENS, ROLE_TOKENS, STOP_TOKENS } from "../engine/rules.ts";
import { ASCII2, CJK1, words } from "../engine/rule-vocab.ts";
import type { Elem } from "../engine/elem-model.ts";
import type { StateOutcome } from "../engine/decision-tree.ts";
import { envelopeStopOf, type EnvelopeStop } from "./pilot-evidence.ts";
import { PILOT_INERT_LIMIT, type PilotStopCode } from "./pilot-contract.ts";
import { PilotLedger } from "./pilot-ledger.ts";
import type { DrivingStep } from "./pilot-tree.ts";
import type { AnyPage } from "../engine/executor.ts";

export interface VerifyInput {
  page: AnyPage;
  urlAfter: string;
  hosts: string[] | null;
  step: DrivingStep;
  goal: string;
  pickRef: string;
  pickedEl: Elem;
  target: string;
  pool: Record<string, Elem>;
  forbidden: Set<string>;
  ledger: PilotLedger;
  inertRun: number;
  retryUsed: boolean;
  retryPending: boolean;
}

export interface VerifyResult {
  outcome: StateOutcome;
  gate: EnvelopeStop | null;
  inertRun: number;
  retryUsed: boolean;
  retryPending: boolean;
  stopCode: PilotStopCode | null;
  /** 替代目标身份（esig + tag）；select 在新池按身份解析。 */
  retrySig: string | null;
  retryTag: string | null;
}

/**
 * 目标相关：goal 的内容实词必须出现在候选的 label/text/href/data-test 中；STOP/ROLE/FILLER
 * 先剥。CJK 保持 `affordanceRule` 的连续 token/首尾语义，另加单向 fallback
 * `goal.includes(label)`（覆盖「打开详情页」里的「详情」，同时挡住「打开菜单」）。
 */
export function goalRelevant(cand: Elem, goal: string): boolean {
  const toks = new Set(words(goal.toLowerCase(), ASCII2));
  for (const t of [...toks]) if (STOP_TOKENS.has(t) || ROLE_TOKENS.has(t) || FILLER_TOKENS.has(t)) toks.delete(t);
  // href 用展示投影，并剥掉 origin/query 域名，避免绝对 URL 把每个同源链接判成相关。
  const href = (() => {
    // `href_full` 是原始 URL；`href` 是展示投影（可能剥成 `host/path`）。只剥像 host 的首段，
    // 协议相对 `//host/path` 也走 URL 解析；相对目录 `products/details` 保留（可能是 goal 词）。
    const raw = String(cand.href_full ?? cand.href ?? "");
    if (raw.startsWith("//")) {
      try { const u = new URL(`http:${raw}`); return `${u.pathname}${u.search}`; } catch { return raw; }
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      try { const u = new URL(raw); return `${u.pathname}${u.search}`; } catch { return raw; }
    }
    const slash = raw.indexOf("/");
    const first = slash > 0 ? raw.slice(0, slash) : "";
    return slash > 0 && (first.includes(".") || first.includes(":")) ? raw.slice(slash) : raw;
  })();
  const hay = `${cand.label} ${cand.text ?? ""} ${href} ${cand.data_test ?? ""}`.toLowerCase();
  const candToks = new Set(words(hay, ASCII2));
  if ([...toks].some((t) => candToks.has(t))) return true;
  // CJK 与 affordanceRule 同一「连续 token/首尾」语义，不做双向任意子串。
  const rawGoal = goal.toLowerCase();
  const rawLabel = `${cand.label} ${cand.text ?? ""}`.toLowerCase();
  const candCjk = words(rawLabel, CJK1);
  return candCjk.some((c) => (` ${rawGoal} `.includes(` ${c} `) || rawGoal.startsWith(c)
    || rawGoal.endsWith(c) || rawGoal.includes(c)));
}

/** 同族、同 tag、目标相关、非聚合容器、未禁选、非本步目标的替代候选。 */
function alternativeOf(a: VerifyInput): { ref: string; el: Elem } | null {
  const family = elemFamily(a.pickedEl);
  for (const [ref, el] of Object.entries(a.pool)) {
    if (ref === a.pickRef || a.forbidden.has(ref)) continue;
    if (esig(el).join("\u0000") === esig(a.pickedEl).join("\u0000")) continue;
    if (elemFamily(el) !== family || el.tag !== a.pickedEl.tag) continue;
    if (PilotLedger.aggregateContainer(el) || !goalRelevant(el, a.goal)) continue;
    return { ref, el };
  }
  return null;
}

export async function verifyStepOf(a: VerifyInput): Promise<VerifyResult> {
  const base = {
    gate: null, inertRun: a.inertRun, retryUsed: a.retryUsed, retryPending: a.retryPending,
    stopCode: null, retrySig: null, retryTag: null,
  };
  const tail = await envelopeStopOf(a.page, a.urlAfter, a.hosts);
  if (tail !== null) return { ...base, outcome: { stop: tail.stop }, gate: tail };
  const inert = !a.step.ok || a.step.changed !== true;
  const inertRun = inert ? a.inertRun + 1 : 0;
  if (!inert) {
    // 成功动作清掉「刚发过 retry」的回程标记；后续无变化重新按连续阈值计数。
    return { ...base, outcome: { result: "as-expected" }, inertRun, retryPending: false };
  }
  // 本 leg 刚 retry 过，替代候选仍无变化 = 本次回程失败，立即停（不是整 leg 后续都停）。
  if (a.retryPending) {
    return { ...base, outcome: { result: "inert" }, inertRun, retryPending: true, stopCode: "stuck_inert" };
  }
  // 本 leg 已 retry 过：不再排第二次，回到连续 inert 阈值。
  if (!a.retryUsed) {
    const alt = alternativeOf(a);
    if (alt !== null) {
      a.ledger.retry(a.pickedEl, a.target);
      return {
        ...base, outcome: { result: "retry" }, inertRun, retryUsed: true, retryPending: true,
        retrySig: esig(alt.el).join("\u0000"), retryTag: alt.el.tag,
      };
    }
  }
  if (inertRun >= PILOT_INERT_LIMIT) {
    return { ...base, outcome: { result: "inert" }, inertRun, retryPending: false, stopCode: "stuck_inert" };
  }
  return { ...base, outcome: { result: "as-expected" }, inertRun, retryPending: false };
}

/**
 * 状态 `verify` 的应用面：判定体仍是 `verifyStepOf`（单一实现），这里只做命名区分——
 * 运行时按返回的字段回写黑板，不在这里另写一套记账。
 */
export async function verifyStepApplied(a: VerifyInput): Promise<VerifyResult> {
  return await verifyStepOf(a);
}
