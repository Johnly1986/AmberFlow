/**
 * resume 点名的**判定体**（从驾驶运行时拆出，守 800 行硬上限）。
 *
 * 语义由调用方持有（一次性消费、歧义只停不选、落空才回落）；本函数只回答"这串 hint 命中谁"，
 * 并把一次性副作用（待注入值落袋、落空证据）作为返回值交回，不持有任何驾驶状态。
 */
import type { AnyPage } from "../engine/executor.ts";
import type { BrowserMiddleware } from "../engine/executor.ts";
import type { ElemPool } from "../engine/elem-model.ts";
import { hintCandidates, hintMatch, suggestHints } from "../engine/rules.ts";
import { foldNestedDuplicates } from "../engine/executor-actionability.ts";
import { valueKeyOf } from "./pilot-value-need.ts";

type ResumePickOutcome =
  | { kind: "none" }
  | { kind: "miss"; missedHint: string | null }
  | { kind: "ambiguous"; hints: string[] }
  | { kind: "picked"; ref: string; missedHint: string | null };

/**
 * `hint` 唯一命中即返回该 ref；歧义（签名互异 >1）只停不选、不静默回落；落空返回 `miss`
 * （调用方据此记一次 `resume_hint.missed` 证据）。待注入值只在**真正点名成功**时落袋，
 * 且以元素的值键写入（`valueKeyOf`，与 fill/select 的值袋同源）。
 */
export async function resumePickOf(a: {
  hint: string | null;
  pendingValue: string | null;
  slots: Record<string, string>;
  elems: ElemPool;
  page: AnyPage;
  mw: () => BrowserMiddleware;
}): Promise<ResumePickOutcome> {
  if (a.hint === null) return { kind: "none" };
  const bind = (ref: string): void => {
    if (a.pendingValue !== null) a.slots[valueKeyOf(a.elems[ref]!)] = a.pendingValue;
  };
  const ref = hintMatch(a.hint, a.elems, {});
  if (ref !== null && a.elems[ref] !== undefined) { bind(ref); return { kind: "picked", ref, missedHint: null }; }
  const cands = hintCandidates(a.hint, a.elems, {});
  if (cands !== null && cands.refs.length > 1) {
    // 嵌套同目标折叠（与 actOnce 同一谓词面）：容器 vs 它自己的链接 = 同一单元，取后代执行。
    const folded = await foldNestedDuplicates(a.mw(), a.page, a.elems, a.hint, "click");
    if (folded !== null && a.elems[folded[0]!] !== undefined) {
      bind(folded[0]!);
      return { kind: "picked", ref: folded[0]!, missedHint: null };
    }
    // 歧义恢复素材：对候选 ref 各自生成**自证唯一**的串（ref 不出本模块，只回字符串）。
    const hints: string[] = [];
    // 折叠结果与原始候选取并集（folded 在前）：折叠已经把"容器 vs 它的链接"合成一个单元，
    // 但折叠可能只覆盖其中一部分，直接二选一会丢掉另一半候选的恢复素材。
    for (const r of new Set([...(folded ?? []), ...cands.refs])) {
      const el = a.elems[r];
      if (el === undefined) continue;
      const h = suggestHints(el, a.elems)[0];
      if (h === undefined || hints.includes(h)) continue;
      hints.push(h);
      if (hints.length >= 2) break;
    }
    return { kind: "ambiguous", hints };
  }
  return { kind: "miss", missedHint: a.hint };
}
