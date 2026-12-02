/**
 * 达成态门（arrival gate）：**不发模型票**也要能识别"这页已经没有推进目标的可操作入口"。
 *
 * 实测一次 8 问的走查里 67.7% 的 token 花在**已经满足**的页面上（模型被问到"下一步做什么"，
 * 只能在无关行里硬选一个）。这里只用确定性的词面事实判一个**疑似的**达成态：
 *   - 页面 URL/标题命中目标词（"到地方了"），且
 *   - 可行动行里没有任何一个跟目标词有关（"没地方可去了"）。
 * 命中就交接，**不判完成**（完成只认信号）；人/Agent 用 continue/resume/abort 决定下一步。
 */
import type { ElemPool } from "../engine/elem-model.ts";
import { lexWords } from "../engine/executor-pure.ts";

/** 可操作形态（与 hint 闭集一致）；纯文本行不是"可去的地方"。 */
const ACTIONABLE = new Set(["button", "a", "input", "select", "textarea", "label", "summary", "option"]);

/** 目标词里的指代/动作词：它们出现在任意行上都不代表"这行在推进这个目标"。 */
const NOISE = new Set([
  "the", "a", "an", "to", "on", "in", "of", "and", "for", "with", "please",
  "打开", "点击", "进入", "前往", "当前页", "已执行", "目标", "页面",
]);

/** 一个元素的可检索词面：label + test id + href（判定"这行跟目标有关"的同一份输入）。 */
function textOf(e: { label?: string; data_test?: string; href?: string }): string {
  return [e.label ?? "", e.data_test ?? "", e.href ?? ""].join(" ").toLowerCase();
}

/** 词面相关：双向包含，照顾 CJK 短语（目标"预订酒店" vs 行"酒店"）；CJK 再放宽到共享 ≥2 个连续字符。 */
function related(text: string, tokens: readonly string[]): boolean {
  for (const t of tokens) {
    if (text.includes(t) || (text.length >= 2 && t.includes(text))) return true;
    for (let i = 0; i + 2 <= t.length; i++) {
      if (text.includes(t.slice(i, i + 2))) return true;
    }
  }
  return false;
}

/**
 * 疑似达成：URL/标题命中目标词，且池内可行动行一个都不相关。
 * 池为空/无可行动行 = false（那是"没候选"，走既有的 no-valid-target，不冒充达成）。
 */
export function arrivalSuspected(
  elems: ElemPool, baseGoal: string, url: string, title: string,
): boolean {
  const tokens = lexWords(baseGoal).filter((w) => w.length >= 2 && !NOISE.has(w));
  if (tokens.length === 0) return false;
  const rows = Object.entries(elems).filter(([, e]) => ACTIONABLE.has(e.tag));
  if (rows.length === 0) return false;
  // 已有可行动行与目标相关 = 还有活可干，绝不拦。
  if (rows.some(([, e]) => related(textOf(e), tokens))) return false;
  return related(url.toLowerCase(), tokens) || related(title.toLowerCase(), tokens);
}

/** 现场取数版：标题读不到 = 少一条证据（不阻止判定，URL 仍可命中）。 */
export async function arrivalSuspectedOfPage(
  page: { title(): Promise<string> }, elems: ElemPool, goal: string, url: string,
): Promise<boolean> {
  let title = "";
  try { title = await page.title(); } catch { /* 浏览器已死：只用 URL 判定 */ }
  return arrivalSuspected(elems, goal, url, title);
}
