/**
 * criteria 行去重的**纯函数**（从 `extraction.criteriaView` 拆出，守该文件的存量行基线）：
 * 同 label（同 near）的重复行只保留**可行动形态**——模型一票只能给一行，同一控件被渲染成
 * `span` + `button` 两行会把概率劈成两半（实测「所有过滤条件」span 9.42% + button 9.21%，
 * top1 落到一个纯文本节点上）。纯文本行只有在没有同名可行动行时才保留（它可能承载信息）。
 */
import type { Elem, ElemPool } from "./elem-model.ts";

/** 可投票的形态（与 hint 闭集里的可交互角色一致；`span/div` 文本节点不在其中）。 */
const ACTIONABLE_TAGS = new Set(["button", "a", "input", "select", "textarea", "label", "summary", "option"]);

/**
 * 只留可行动行：文本节点（span/div）在池里是**行内容**，不是可投票目标——模型一票只能给
 * 能点的东西。实测一页 109 行里 73 行是文本节点（62 span + 11 div），却吃掉 65.7% 的概率质量，
 * 导致 top1 落到「粤菜馆」这类不可点的标签上。池里全是文本节点时（纯文本页）不裁剪：
 * 那时它们就是仅有的可投票目标。
 */
export function keepActionableOnly(crit: Record<string, string>, elems: ElemPool): void {
  const refs = Object.keys(crit);
  const actionable = refs.filter((r) => ACTIONABLE_TAGS.has(String(elems[r]?.tag ?? "")));
  if (actionable.length === 0) return;
  const keep = new Set(actionable);
  for (const ref of refs) {
    if (!keep.has(ref)) delete crit[ref];
  }
}

export function dedupeCriteria(
  crit: Record<string, string>, elems: ElemPool, forbidden: Set<string>, ordered: ReadonlyArray<[string, Elem]>,
): void {
  const chosen = new Map<string, string>();
  for (const [ref, e] of ordered) {
    if (forbidden.has(ref) || crit[ref] === undefined) continue;
    const key = `${e.near ?? ""}\u0000${e.label}`;
    const cur = chosen.get(key);
    if (cur === undefined) { chosen.set(key, ref); continue; }
    const curEl = elems[cur];
    if (curEl !== undefined && !ACTIONABLE_TAGS.has(curEl.tag) && ACTIONABLE_TAGS.has(e.tag)) chosen.set(key, ref);
  }
  const kept = new Set(chosen.values());
  for (const ref of Object.keys(crit)) {
    if (!kept.has(ref)) delete crit[ref];
  }
}
