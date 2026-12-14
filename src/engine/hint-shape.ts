/**
 * hint 形状的**确定性非法判别**（`illegalHintShape`）——回答"这串写法本身不在 6 形状闭集里"，
 * 与"页面上没有这个元素"是两种失败，失败回执必须能分开。
 *
 * 分层（与 `hint.ts` 的 `hintShapeProblem` 落空后启发式各管一段）：
 *   - 本模块：**词法事实**。判据只来自这串 hint 自己的结构（引号/方括号掩码后的结构位），
 *     零池、零匹配结果——绝不因为"没命中"反推形状非法（那正是元素不存在）。
 *   - `hintShapeProblem`：落空之后的**可疑形态**启发式（`button 搜索` 这类合法裸词），
 *     它只在零命中时才有判别力，所以放在落空之后。
 *
 * 触发面（闭集表达不了的 CSS 选择器构造）：
 *   ① CSS 属性操作符并进属性名（`*=`/`^=`/`$=`/`|=`）；
 *   ② 一条 hint 里多个属性谓词 / 方括号后还有结构（未加引号的 `][`、`] …`）；
 *   ③ tag 位带选择器字符（`div.foo[aria-label=x]` 的 `div.foo`）；
 *   ④ `#id` 里带空白或组合符（`#outer input`）；
 *   ⑤ 伪类/伪元素（`:hover`、`:nth-child(2)`…）；
 *   ⑥ 类选择器（`div.foo`）；
 *   ⑦ 逗号分组（`button, a`）。
 *
 * 不误伤合法形状：`#id` / `tag[attr=value]` / `tag[attr~substr]` / `tag~token` / 角色词 / 裸词
 * 逐字节不变——**引号内的值不参与结构判别**（`button[aria-label="a][b"]` 仍合法），`~=` 是
 * 闭集操作符（`tag[attr~=x]` 与 `tag[attr~x]` 同义）。裸词里的 `.`/`:`/`,` 只在整串构成
 * 一个 CSS 选择器构造时才判（`Mr. Smith`、`10:30`、`A, B` 这类真 label 不动）。
 *
 * 契约：不新增停因码 / `abstain_reason` / `shape_problem.kind` 闭集——复用 `HintShapeProblemKind`
 * 既有的 `css-attr-operator` 与 `selector-syntax`（桥面按闭集过滤，新增类别会被静默丢掉）。
 */
import { parseHint, splitTailSuffixes, TAG_WORDS, type HintShapeProblem, type ParsedHint } from "./hint.ts";

/** 闭集角色词（与 `parseHint` 的 tag 形状同一份名单）。 */
const ROLE_WORDS = new Set(["button", "link", "input", "textarea", "select"]);

/** 合法形状清单（回执里给调用方照抄；≤200 字符，桥面按 200 裁剪后仍完整）。 */
export const HINT_LEGAL_SHAPES_TEXT =
  "改写成 6 种合法形状之一：#id ｜ tag[attr=value] ｜ tag[attr~substr] ｜ tag~token ｜ "
  + "角色词（button/link/input/textarea/select 单独一个词）｜ 裸词（整段就是元素的可见标签）";

/** 无参伪类/伪元素（紧跟选择器头、后面是串尾/空白/`)`/`,`）。 */
const SIMPLE_PSEUDOS = "hover|focus|focus-within|focus-visible|active|visited|checked|disabled|enabled"
  + "|empty|root|target|first-child|last-child|only-child|first-of-type|last-of-type"
  + "|before|after|placeholder-shown|read-only|read-write|required|optional|valid|invalid"
  + "|indeterminate|default";
/** 带参伪类（必须紧跟 `(`——否则 `:is`/`:has` 这类短词会撞真 label 的冒号写法）。 */
const PAREN_PSEUDOS = "not|is|where|has|lang|nth-child|nth-last-child|nth-of-type|nth-last-of-type";

const SIMPLE_PSEUDO_RE = new RegExp(`[\\w\\]#.)]:(${SIMPLE_PSEUDOS})(?=$|[\\s),])`);
const PAREN_PSEUDO_RE = new RegExp(`[\\w\\]#.)]:(${PAREN_PSEUDOS})\\(`);

/** 诊断里展示的字符串上界（与 `hint.ts` 的诊断面同口径）。 */
function clip(s: string): string {
  return s.length <= 80 ? s : `${s.slice(0, 77)}...`;
}

/**
 * 把引号内片段（以及可选的方括号内片段）置成等长空白——规则只看**结构位**上的字符，
 * 于是 `button[aria-label="a][b"]` 这类带引号的值不会把 `][` 当成结构。
 */
function mask(src: string, brackets: boolean): string {
  let out = "";
  let quote = "";
  let depth = 0;
  for (const ch of src) {
    if (quote !== "") {
      out += " ";
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; out += " "; continue; }
    if (brackets) {
      if (ch === "[") depth += 1;
      else if (ch === "]") depth = Math.max(0, depth - 1);
      if (depth > 0 || ch === "[" || ch === "]") { out += " "; continue; }
    }
    out += ch;
  }
  return out;
}

/** 解析结果的一句话（回执要带"解析成了什么"，调用方才知道该改哪一段）。 */
export function describeParsedHint(p: ParsedHint): string {
  switch (p.kind) {
    case "id": return `id(#${clip(p.value)})`;
    case "attrEq": return `attrEq(tag=${JSON.stringify(clip(p.tag))}, attr=${JSON.stringify(clip(p.attr))}, value=${JSON.stringify(clip(p.value))})`;
    case "attrSubstr": return `attrSubstr(tag=${JSON.stringify(clip(p.tag))}, attr=${JSON.stringify(clip(p.attr))}, value=${JSON.stringify(clip(p.value))})`;
    case "nearToken": return `nearToken(tag=${JSON.stringify(clip(p.tag))}, token=${JSON.stringify(clip(p.token))})`;
    case "tag": return `tag(${p.tag})`;
    case "bare": return `bare(${JSON.stringify(clip(p.token))})`;
  }
}

/** 逗号分组的一段是不是"选择器头"（`#`/`.`/`[`/`:`/`*` 开头，或首词是标签/角色词）。 */
function isSelectorHead(seg: string): boolean {
  if (/^[#.[:*]/.test(seg)) return true;
  const first = seg.split(/\s+/)[0]!.toLowerCase();
  return TAG_WORDS.has(first) || ROLE_WORDS.has(first);
}

/**
 * 这串 hint 是不是**闭集表达不了的写法**；是则给 `HintShapeProblem`（kind 落在既有闭集内），
 * 否（合法形状 / 看不出 CSS 构造）= null。
 *
 * 尾缀被整组回退（`within:`/`frame:`/`in-row:`/`row-index:` 重复或值非法）时返回 null——
 * 那是 `describe*SuffixRejection` 的地盘，形状本身未必非法，别把两件事混成一句。
 */
export function illegalHintShape(hint: string): HintShapeProblem | null {
  const raw = String(hint ?? "").trim();
  if (raw === "") return null;
  const low = raw.toLowerCase();
  const split = splitTailSuffixes(low);
  const stripped = split.within !== undefined || split.frameChain !== undefined
    || split.inRow !== undefined || split.rowIndex !== undefined;
  if (!stripped && /\s(?:within|frame|in-row|row-index):/.test(low)) return null;
  const base = split.base;
  if (base === "") return null;
  const parsed = parseHint(raw);
  const parsedAs = describeParsedHint(parsed);
  const quoted = mask(base, false);
  const structural = mask(base, true);
  const problem = (kind: HintShapeProblem["kind"], why: string): HintShapeProblem => ({
    kind,
    // 「解析成了什么」紧跟判词：桥面把 reason 裁到 200 字符，裁完也还在。
    reason: `hint 形状非法（不是"页面上没有这个元素"）：解析为 ${parsedAs}；${why}`,
    suggestion: HINT_LEGAL_SHAPES_TEXT,
  });
  // ① CSS 属性操作符并进属性名——池字段与 DOM 属性名上都不存在这个属性名。
  if ((parsed.kind === "attrEq" || parsed.kind === "attrSubstr") && /[*^$|]$/.test(parsed.attr)) {
    const op = parsed.attr.slice(-1);
    return problem("css-attr-operator",
      `属性名 ${JSON.stringify(clip(parsed.attr))} 末尾的 \`${op}\` 是 CSS 选择器操作符（\`[${clip(parsed.attr.slice(0, -1))}${op}=…]\`），不是属性名的一部分`);
  }
  // ② 多个属性谓词 / 方括号后还有结构（未加引号）。
  if (/\]\s*[^\s\]]/.test(quoted)) {
    return problem("selector-syntax",
      "一条 hint 只认一个属性谓词：方括号后还有结构（未加引号的 `][` 或 `] …`）");
  }
  // ③ tag 位带选择器字符——HTML 标签名不可能含 `.`/`:`/`#`/`>`/逗号/空白。
  if ((parsed.kind === "attrEq" || parsed.kind === "attrSubstr" || parsed.kind === "nearToken")
      && !/^[a-z][a-z0-9-]*$/.test(parsed.tag)) {
    return problem("selector-syntax", `tag 位 ${JSON.stringify(clip(parsed.tag))} 带选择器字符，HTML 标签名里没有这些字符`);
  }
  // ④ `#id` 里带空白或组合符——HTML id 不含空白，闭集也没有后代/兄弟组合。
  if (parsed.kind === "id" && /[\s>+~,]/.test(parsed.value)) {
    return problem("selector-syntax",
      `\`#\` 只认单个 id 词元，这串在 id 里带了空白/组合符（${JSON.stringify(clip(parsed.value))}）`);
  }
  // ⑤ 伪类/伪元素（闭集名单；紧跟选择器头才算）。
  const pseudo = SIMPLE_PSEUDO_RE.exec(structural) ?? PAREN_PSEUDO_RE.exec(structural);
  if (pseudo !== null) {
    return problem("selector-syntax", `\`:${pseudo[1]}\` 是 CSS 伪类/伪元素，闭集里没有伪类语法`);
  }
  // ⑥ 类选择器（整串无空白、标签头 + `.class`）。
  const cls = /^([a-z][a-z0-9-]*)((?:\.[a-z_-][a-z0-9_-]*)+)$/.exec(structural.trim());
  if (cls !== null && (TAG_WORDS.has(cls[1]!) || ROLE_WORDS.has(cls[1]!))) {
    return problem("selector-syntax", `${JSON.stringify(clip(base))} 是 CSS 类选择器，闭集不认 class 选择器`);
  }
  // ⑦ 逗号分组（每段都是选择器头；`A, B` 这类真 label 段首词不是标签/角色词，不判）。
  const segs = structural.split(",").map((s) => s.trim()).filter((s) => s !== "");
  if (segs.length >= 2 && segs.every(isSelectorHead)) {
    return problem("selector-syntax", "逗号分组是 CSS 选择器列表，一条 hint 只能写一个目标");
  }
  return null;
}

/** 一行可行动的文本（lint / 交接证据用）；合法形状 = null。 */
export function describeIllegalHintShape(hint: string): string | null {
  const p = illegalHintShape(hint);
  return p === null ? null : `${p.reason}——${p.suggestion}`;
}

/** 命令空间里「非法 target」与「合法 target」的分拣结果（`pendingUnresolved` 逐条判）。 */
export interface IllegalCommandTargets {
  /** 逐条点名"command id target …：形状非法…"（已含解析结果与 6 形状清单）。 */
  notes: string[];
  /** 形状合法的未解命令 id——"页面上没有词面匹配"的判别只对它们成立。 */
  legal: string[];
}

/**
 * 命令空间未解 target 的形状分拣（唯一出处）：非法形状逐条出声，合法形状留给
 * `cmdDiscrimination` 的"页面上不存在词面匹配"判别——同一份 reason 不说相反的话。
 * 形状判别只认 target 自己的词法结构，不看匹配结果。
 */
export function splitIllegalCommandTargets(
  cmdSpace: readonly { id: string; target?: string }[],
  pending: readonly string[],
): IllegalCommandTargets {
  const notes: string[] = [];
  const legal: string[] = [];
  for (const id of pending) {
    const target = cmdSpace.find((c) => c.id === id)?.target ?? "";
    const illegal = target === "" ? null : describeIllegalHintShape(target);
    if (illegal === null) legal.push(id);
    else notes.push(`command ${JSON.stringify(id)} target ${JSON.stringify(target)}：${illegal}`);
  }
  return { notes, legal };
}
