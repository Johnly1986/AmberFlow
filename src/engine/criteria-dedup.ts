/**
 * criteria 行去重的**纯函数**（从 `extraction.criteriaView` 拆出，守该文件的存量行基线）：
 * 同 label（同 near）的重复行只保留**可投票形态**（分级：原生控件 > 显式 ARIA role > 文本行）——
 * 模型一票只能给一行，同一控件被渲染成 `span` + `button` 两行会把概率劈成两半（实测「所有过滤
 * 条件」span 9.42% + button 9.21%，top1 落到一个纯文本节点上）。纯文本行只有在同键组里没有
 * 可投票行时才保留（它可能承载信息）。
 */
import type { Elem, ElemPool } from "./elem-model.ts";

/** 可投票的形态（与 hint 闭集里的可交互角色一致；`span/div` 文本节点不在其中）。 */
const ACTIONABLE_TAGS = new Set(["button", "a", "input", "select", "textarea", "label", "summary", "option"]);

/**
 * 题面可投票的**显式 ARIA 角色**（小写；与 surface 的"准入角色"是两回事，别合并）。
 * 引擎自己承认可点的控件（`div[role=button]`、`g-menu-item[role=menuitem]`）按 tag 认不出来，
 * 只能按 role 认。**不收** `listbox` / `menulist`：复合容器的交互单元是内部的 option 行
 * （语料 2 个 listbox 行各带 5 个 option 行）。
 */
const ACTIONABLE_ROLES = new Set([
  "button", "link", "checkbox", "radio", "switch", "tab", "menuitem", "menuitemcheckbox",
  "menuitemradio", "option", "combobox", "textbox", "searchbox", "spinbutton", "slider",
]);

/**
 * 行是否**可投票**：原生控件（`ACTIONABLE_TAGS`）或显式 ARIA 角色（`ACTIONABLE_ROLES`；
 * role 是空白分隔的 token 列表，任一命中即算，大小写不敏感）。tag 不额外归一——池 tag 恒小写。
 *
 * 命名刻意避开 "actionable"：执行器侧 `executor-actionability` 的 actionable 是命中测试语义
 * （遮挡/零尺寸/祖衔接管），这里只回答"题面上值不值得让模型投这一票"，两者不是一回事。
 */
export function isVotable(e: Elem): boolean {
  if (ACTIONABLE_TAGS.has(String(e.tag ?? ""))) return true;
  const tokens = String(e.role ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  return tokens.some((t) => ACTIONABLE_ROLES.has(t));
}

/**
 * 可投票**分级**：2 = 原生控件（`ACTIONABLE_TAGS`），1 = 显式 ARIA 角色，0 = 文本行。
 * 去重的替换判据是**严格分级**（高者胜），所以：只要组里有原生行，赢家恒为最早出现的原生行；
 * 无原生行的组由 role 行胜出（而不是先到先得的文本行）。
 *
 * 为什么必须有这一级：role 行与文本行同键时，若让文本先到先得，role 行被删、文本行随后又被
 * `keepActionableOnly` 裁掉——两行一起从题面消失（语料 15 行：`div[role=switch]` 9 +
 * `g-menu-item[role=menuitem]` 6）。
 */
export function votableRank(e: Elem): 0 | 1 | 2 {
  if (ACTIONABLE_TAGS.has(String(e.tag ?? ""))) return 2;
  return isVotable(e) ? 1 : 0;
}

/**
 * 只留可投票行：文本节点（span/div）在池里是**行内容**，不是可投票目标——模型一票只能给
 * 能点的东西。实测一页 109 行里 73 行是文本节点（62 span + 11 div），却吃掉 65.7% 的概率质量，
 * 导致 top1 落到「粤菜馆」这类不可点的标签上。
 *
 * 早退语义：池里**一行可投票的都没有**时才全保留——纯文本页的文本行是仅有的可投票目标，
 * 裁掉它们等于让这一步无选项。可投票 = 原生控件 ∪ 显式 ARIA 角色，所以只要池里有任意一个
 * role 控件，文本行就照裁；全保留只留给"连一个可投票行都没有"的纯文本池。
 */
export function keepActionableOnly(crit: Record<string, string>, elems: ElemPool): void {
  const refs = Object.keys(crit);
  const actionable = refs.filter((r) => isVotable(elems[r]));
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
    if (curEl !== undefined && votableRank(e) > votableRank(curEl)) chosen.set(key, ref);
  }
  const kept = new Set(chosen.values());
  for (const ref of Object.keys(crit)) {
    if (!kept.has(ref)) delete crit[ref];
  }
}
