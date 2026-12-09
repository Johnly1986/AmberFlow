/**
 * `suggestHints` —— 候选 hint 的**生成**面（从 `rules.ts` 纯搬移的同层模块）。
 *
 * 生成纪律：每条候选都交给同一个 `hintMatch` 自证「恰好唯一命中该元素」才保留；
 * 语法解析的唯一出处是 `hint.ts`，匹配的唯一出处是 `rules.ts`——本模块不复制任何一套。
 * `rules.ts` 以再导出保持既有 import 路径（再导出不进值 SCC），调用点无需改动。
 */
import type { Elem, ElemPool } from "./extraction.ts";
import { hintCandidates, hintMatch } from "./rules.ts";

/**
 * 给一个已观察到的元素生成**可验证的**候选 hint。
 *
 * 这不是第二套 hint 语法：每个候选都交给同一个 `hintMatch` 验证，只有
 * “恰好命中该元素（不是别的元素、不是多个元素）”的才保留。Agent 的 inspect
 * 因此拿到的是可直接写进 `target_hint` 的安全候选，而不是猜出来的选择器。
 *
 * 顺序：data-test / id / name / href 精确值，最后是唯一可见文本。最多 4 条。
 *
 * E3 闭环：同名元素组（两个 `aria-label="Close"`）没有任何身份形状、文本候选也不唯一时，
 * 若该元素有 `anchor_ids`（EXTRACT_JS / OBSERVE_JS 提取期算好的祖先 id 链），再按
 * 「最近祖先优先」尝试 `<label> within:#<ancestor-id>`——仍走同一个 push → hintMatch
 * 自证（恰好唯一命中该元素才保留），命中一条即停。
 * E2（M6⑤）：单层不自证唯一时**从最近祖先向外生长**链候选 `within:#a2>#a1` →
 * `within:#a3>#a2>#a1`…（≤4 段、每步同一 push 自证；判别力来自 anchor_ids ≤8 截断的
 * 深度不对称——链每加一段多一个必经锚点）。无 anchor_ids 或文本候选本就唯一时不产生
 * within（既有建议内容/顺序不变；首候选 = 单层最近祖先，与 E3 逐字节一致）。
 *
 * B 批（frame:<origin> 闭环，spec §12.3/R2-6）：文本候选不唯一且元素带帧链时，
 * 先在 label 之后、within 之前给帧限定候选——单段 `<label> frame:<自身 origin>`；
 * 单段仍不唯一且 `frame_path` 非空时再给完整链 `<label> frame:<祖先…>自身>`（≤4 段，
 * 与 parseHint 声明上限同口径；>4 段不生成）。仍走同一个 push 自证。无 frame 字段
 * 或无可用 label 时不产生任何新候选（旧输出逐字节不变）。
 *
 * F82 第 5 档（in-row 行锚闭环）：within 全部落空后，从 `row_texts`（同文案重复组的行
 * 上下文，extraction.addNearContext 采集）逐行取词元生成 `<label> in-row:<token>`——同一
 * push 自证、命中即停；词元启发式跳价格/时段词元（生成期护栏，R4）。observe/inspect 的
 * hint_candidates 与歧义证据的 suggested_hint（ambiguity.suggestHints[0]）自动受益。
 * `out.slice(0, 4)` cap 不动（R-10：链候选与 frame 候选互不挤占的顺序纪律不变；within
 * 恒空的页面 in-row 拿得到槽位）。
 *
 * F84 批 3（deny-list 可配化）：第 5 档词元护栏（tokenOk）的**放行词元表**可由调用方注入
 * ——`opts.tokenAllow`（小写折叠比较；缺省 undefined = 既有护栏行为逐字节不变）。目的：
 * 纯数字标号被数值/时段 deny 模式误杀时的外科调优出口（deny 追加不解决误杀，放行才
 * 解决——按语义命名 `tokenAllow` 不按"deny-list"代号，实施记录报备）。结构约束（非空/
 * 禁 `>`/≤40 字符）不受放行表影响（词法卫生不退让）。
 *
 * 第 7 档（角色词 + 祖先锚）：label 不可用（空 / 1 字符 / >80）且元素 tag 是闭集角色词
 * （button/a/input/textarea/select）且 `anchor_ids` 为数组时，从最近祖先向外生长
 * `<角色词> within:#a>` → `<角色词> within:#a2>#a1>`…（≤4 段，每条同一 push 自证、首次
 * 成功即停）。无 anchor_ids、tag 不在闭集（div/span 等）或 label 可用时不产。
 */
export interface HintSuggestOptions {
  /**
   * 第 5 档词元护栏的**放行词元表**（小写折叠比较）：表内词元跳过价格/时段 deny 模式直接
   * 参与候选生成。缺省 undefined = 既有护栏行为逐字节不变。配置链 = meta.policy.
   * hint_token_allow（app-pack 校验/EffectivePolicy + executor 字段 → ambiguity 面；+
   * CtxDeps → ctx.observe → observePage 面审查批——单点消费在本函数 tokenOk）。
   */
  tokenAllow?: readonly string[];
}

const validSeg = (a: string): boolean => /^[a-z0-9_\-.:]+$/.test(a);

/**
 * E7 同型补偿（label 档与第 7 档共用这一份）：锚链在**首个非法段**停下是正确的（更深链必含
 * 它 = 整组拒绝），但该段**之后**的外层合法祖先仍是可用单层锚——链候选没自证成功时逐个试
 * 这些单层，仍走调用方的同一个 `push` 自证（恰好唯一命中才保留），首次成功即停。
 * 为什么抽出来：两档各抄一遍循环就是"同一纪律两个实现"，改一处漏一处只会在一种 tag 上复现。
 */
function pushOuterSingles(
  push: (hint: string) => boolean, anchors: readonly unknown[], firstBad: number, prefix: string,
): boolean {
  for (let i = firstBad + 1; i < anchors.length; i += 1) {
    const a = String(anchors[i]);
    if (!validSeg(a)) continue;
    if (push(`${prefix} within:#${a}`)) return true;
  }
  return false;
}

export function suggestHints(
  elem: Elem,
  elems: ElemPool,
  opts?: HintSuggestOptions,
): string[] {
  const out: string[] = [];
  const push = (hint: string): boolean => {
    if (!hint || out.includes(hint)) return false;
    if (hintMatch(hint, elems) !== elem.ref) return false;
    const cand = hintCandidates(hint, elems);
    if (cand === null || cand.refs.length !== 1) return false;
    out.push(hint);
    return true;
  };
  if (elem.data_test) {
    push(`[data-test=${elem.data_test}]`);
    push(`${elem.tag}[data-test=${elem.data_test}]`);
  }
  if (elem.id) push(`#${elem.id}`);
  if (elem.name) {
    push(`[name=${elem.name}]`);
    push(`${elem.tag}[name=${elem.name}]`);
  }
  // T9：href 建议用**原始属性值**（空则退回投影）——投影值可能被 hintMatch 命中但 DOM
  // 回捞面（活页面原始属性）永远比不到；仍经同一个 push→hintMatch 自证，中不了就不建议。
  const hrefHint = elem.href_full || elem.href;
  if (hrefHint) {
    push(`${elem.tag}[href=${hrefHint}]`);
  }
  const label = String(elem.label ?? "").trim();
  const labelUsable = label.length >= 2 && label.length <= 80;
  const labelPushed = labelUsable && push(label);
  if (!labelPushed && labelUsable && typeof elem.frame_origin === "string" && elem.frame_origin !== "") {
    const frameOrigin = elem.frame_origin;
    const originPushed = push(`${label} frame:${frameOrigin}`);
    // 单段没自证成功（同 origin 多帧/同签名）才尝试完整链；链长含自身帧 >4 段时
    // parseHint 会整组拒绝，因此不生成（单段候选仍可作后缀命中）。
    if (!originPushed && Array.isArray(elem.frame_path) && elem.frame_path.length > 0) {
      const chain = [...elem.frame_path, frameOrigin];
      if (chain.length <= 4) push(`${label} frame:${chain.join(">")}`);
    }
  }
  // 唯一文本候选没进 out（同名组/闭集重复）才退到 within 尾缀。
  // E3 闭环（单层）：最近祖先优先 = anchor_ids[0]。
  // E2（M6⑤，within 语义链）：单层 `within:#a1` push 失败（不自证唯一）且 anchor_ids ≥2 时，
  // **从最近祖先向外生长**链候选：`within:#a2>#a1` → `within:#a3>#a2>#a1`…——声明链外→内 =
  // anchor_ids（内→外）前 k 段反转；≤4 段（parseHint 声明上限，>4 不生成）。每步走同一个
  // push → hintMatch/hintCandidates 自证（恰好唯一命中才保留），命中一条即停。
  // 为什么向外生长是有判别力的（不是死代码）：anchor_ids ≤8 截断按元素深度不同——同 label
  // 的浅元素留得住外层段、深元素被截掉，链每加一段 = 多一个必经锚点，匹配集严格变窄。
  // 顺序仍 身份→label→frame→within、上限 4（R-10：链候选与 frame 候选互不挤占——顺序不变）。
  // F83：第 5 档（in-row）是否已产出候选——内容可分 ⇒ 第 6 档（位置候选）不产，见函数尾。
  let inRowPushed = false;
  if (!labelPushed && labelUsable) {
    const anchors: string[] = (elem.anchor_ids ?? []).map((aid) => String(aid));
    // 段 charset 与 parseHint 归一口径一致；遇第一个非法 id 段停（更深链必含它 = 必非法）。
    const segs: string[] = [];
    let firstBad = -1;
    for (let i = 0; i < anchors.length; i++) {
      if (!validSeg(anchors[i]!)) { firstBad = i; break; }
      segs.push(anchors[i]!);
    }
    let chained = false;
    let withinPushed = false;   // F82：within 档是否已产出候选（第 5 档只在 within 全部落空后跑）
    for (let k = 1; k <= Math.min(segs.length, 4); k++) {
      const chain = segs.slice(0, k).reverse();   // 外→内（anchor_ids 内→外 → 反转）
      if (push(`${label} within:${chain.map((a) => `#${a}`).join(">")}`)) { chained = true; withinPushed = true; break; }
    }
    // E7（N6）：生长链在**首个非法段**停下是正确的（更深链必含它 = 整组拒绝），但非法段
    // **之后**的外层合法祖先仍是可用单层锚——E3 旧行为会跳过非法段继续逐个尝试，E2 生长
    // 循环把它吃掉了（非法段靠后时外层单层候选凭空消失）。链候选未命中时补回这一段：
    // 只对"其后"的合法段单独试单层，push 仍自证唯一，顺序（身份→label→frame→within）与
    // 上限 4 不变；链候选一旦自证成功即停（与旧行为"首次成功即停"一致）。
    if (!chained && firstBad >= 0 && pushOuterSingles(push, anchors, firstBad, label)) withinPushed = true;
    // F82 第 5 档（in-row 建议闭环）：within 全部落空后，从 `row_texts` 逐行取词元生成
    // `<label> in-row:<token>`——同一个 push → hintMatch 自证（恰好唯一命中才保留），命中
    // 即停。词元启发式是**生成期护栏**（R4）：优先"类标识符"词元（字母+数字混合，如
    // `t-1042`、`t-2048`），跳过纯价格/货币/百分比词元与时段词元——带 unstable 警告的
    // 候选是半成品承诺，作者会照抄且警告没人读，宁可不产出交回人（不产 unstable 标记机制）。
    // 无 row_texts（非重复组）时此档天然不产出（fail-closed 与匹配面同一对称）。
    // F84 批 3（deny-list 可配化）：opts.tokenAllow 在场的词元**跳过价格/时段 deny 模式**
    // 直接参与生成（结构约束不退让）；缺省 undefined = 护栏行为逐字节不变。
    if (!withinPushed && Array.isArray(elem.row_texts) && elem.row_texts.length > 0) {
      const allow = opts?.tokenAllow;
      const tokenOk = (t: string): boolean => {
        if (t === "" || t.includes(">") || t.length > 40) return false;
        if (allow !== undefined && allow.some((a) => a.toLowerCase() === t)) return true;
        return !/^[¥$€£\d.,%*\s]+$/.test(t) && !/^\d{1,2}:\d{2}$/.test(t);
      };
      const identifierLike = (t: string): boolean => /[a-z]/i.test(t) && /\d/.test(t);
      const tokens: string[] = [];
      for (const line of elem.row_texts) {
        for (const w of String(line).trim().split(/\s+/)) {
          const tok = w.toLowerCase();
          if (!tokenOk(tok) || tokens.includes(tok)) continue;
          tokens.push(tok);
        }
      }
      const ordered = [...tokens.filter(identifierLike), ...tokens.filter((t) => !identifierLike(t))];
      for (const tok of ordered) {
        if (push(`${label} in-row:${tok}`)) { inRowPushed = true; break; }
      }
    }
  }
  // F83 第 6 档（row-index 建议闭环，生成纪律 v1.0 §3.6；id 无关的补充形态）：元素是同文案
  // 重复组成员（`row_index` 在场）**即产** `<label> row-index:N`（N = dup 组内 DOM 先序位次，
  // 1-based）——与身份/label/frame/within 档**并行**：within 命中时照产（`within:#id` 更精确，
  // 但 id 由渲染序生成——Google 评价页那种 `#ucc-14` 跨会话会漂，作者照抄会碎；id 无关的
  // row-index 必须同时在清单里，作者才有可抄的稳定形态）；within 全落空时本档独立产出。
  // **第 5 档已命中（内容可分）则不产**：`row-index` 错位不报错、会点错东西，比
  // `target_ambiguous` 更坏——内容定位已经唯一，就不再递位置耦合的选项给作者。仍走同一个
  // push → hintMatch 自证（恰好唯一命中才保留；0/多命中不产）；label 不可用（空 /
  // `label_source:"none"`，同 labelUsable）不产。**单用 only**（生成器不产组合候选，Q3 仲裁）。
  if (labelUsable && !inRowPushed && elem.row_index !== undefined) {
    push(`${label} row-index:${elem.row_index}`);
  }
  // 第 7 档（角色词 + 祖先锚）：label 不可用（空 / 1 字符 / >80，同 labelUsable）时，用**闭集
  // 角色词** + within 链换身份——这是 label 档不再可用时唯一还能自证的形状。链从 `anchor_ids`
  // （内→外）取前 k 段反转成声明链（外→内），与 label 档同口径：首个非法段停、≤4 段，每条仍走
  // 同一个 push 自证「恰好唯一命中」，首次自证成功即停（更长的链只会更窄，继续生长无意义）。
  // 不产出：无 `anchor_ids`（`Array.isArray` 守——非数组值会在 inspect/observe 主路径抛穿）、
  // tag 不在闭集五角色词（div/span 等**不覆盖**：hint 闭集没有「任意 tag + 限定后缀」，
  // `div within:#modal` 会被 parseHint 解析成裸词 = 死 hint，宁可不产）、label 可用（label 档
  // 已覆盖）。记忆面不学本档（`hint-memory` 只复用 label 档的 in-row 内容候选）。
  const ROLE_OF: Record<string, string> = { button: "button", a: "link", input: "input", textarea: "textarea", select: "select" };
  const role = ROLE_OF[String(elem.tag ?? "").toLowerCase()];
  if (!labelUsable && role !== undefined && Array.isArray(elem.anchor_ids)) {
    const segs: string[] = [];
    let firstBad = -1;
    for (let i = 0; i < elem.anchor_ids.length; i += 1) {
      const a = String(elem.anchor_ids[i]);
      if (!validSeg(a)) { firstBad = i; break; }   // 与 label 档同口径：首个非法段停
      segs.push(a);
    }
    let chained = false;
    for (let k = 1; k <= Math.min(segs.length, 4); k += 1) {
      const chain = segs.slice(0, k).reverse();   // anchor_ids 内→外 ⇒ 声明链外→内
      if (push(`${role} within:${chain.map((a) => `#${a}`).join(">")}`)) { chained = true; break; }  // 首次自证唯一即停
    }
    // E7 同型补偿（与 label 档「首个非法段之后逐个试单层」同一条纪律）：生长链在首个非法段
    // 停下是正确的（更深链必含它 = 整组拒绝），但该段**之后**的外层合法祖先仍是可用单层锚；
    // 链候选没自证成功时补回这些单层候选，否则 `["a>b","good"]` 这类输入会凭空丢掉 #good。
    // 仍走同一个 push 自证（恰好唯一命中才保留），首次成功即停——不产弱于链的复合形状。
    if (!chained && firstBad >= 0) pushOuterSingles(push, elem.anchor_ids, firstBad, role);
  }
  return out.slice(0, 4);
}
