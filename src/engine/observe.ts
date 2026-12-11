/**
 * P0-A `ctx.observe()` —— **只读观察原语**的宿主侧实现。
 *
 * 语义（与 `ctx.ts`/`docs/APP_SCRIPT_AUTHORING.md` 是同一份口径）：
 *   - **免费**：不计 `ctx.step`/`arrive` 预算、不写 outDir、不进模型请求面（不调用任何
 *     provider / 不抽决策池）、不改页面状态（`page.evaluate` 只读 DOM；不点击/不滚动/
 *     不导航/不盖章）；
 *   - **观察 ≠ 池**：返回 DOM 侧真实存在的准入面元素（`selector` 给定时以它为准），
 *     不要求入池；`admitted` 才是"引擎今天能不能按声明指向它"的判据；
 *   - **不制造新的"照抄必失败"**：`hint_candidates` 每一条都用同一个 `rules.hintMatch`
 *     在**本次观察到的准入面元素集合**上自证（恰好唯一命中该元素才保留）。这比真实池
 *     （120 窗口/分桶子集）更严：能在观察集合里唯一命中的形状，在包含该元素的任何池子集
 *     里同样唯一；反过来，真实池没这个元素时 hint 仍会落空——窗口/分桶是池的事实，
 *     observe 只回答"准入面可解析"，不冒充"一定在本次窗口内"（inspect --json 的
 *     `window` 才答窗口问题）。
 *
 * 为什么不在 observe 里调 `extractElements`：那是池提取（盖章 `data-dshref`、跑 CDP
 * 监听探针 `data-js-ref`、按窗口/分桶裁序）——既改页面（写属性），又把一次观察的成本
 * 变成多次往返。observe 只做一次 DOM 读。
 *
 * dry：不访问浏览器，返回合成形状（`{ok:true, dry:true, counts 全 0, elements:[]}`）；
 * replay：不访问浏览器，按录制事件还原 `counts`/`truncated`（元素明细不进 trace，见
 * `trace.ts` 的 observe 事件），`elements: []`。两处实现分别在 ctx-dry.ts / ctx-replay.ts。
 */
import type { Elem, ElemPool, PageLike } from "./extraction.ts";
import { observeElements, urlOf, type ObserveRawRow } from "./extraction.ts";
import type { ElemLabelSource } from "./elem-model.ts";
import type { SurfacePolicy } from "./surface.ts";
import { suggestHints } from "./rules.ts";
import { countAxNotInPool, snapshotAx, type AxNode, type AxPageLike } from "./ax.ts";
import { transportAttention, transportFailureReason, transportObserveError, type FrameFailure } from "./transport-failures.ts";

/** `ctx.observe({max})` 的缺省与硬上限（有界：单次观察最多 200 行）。 */
export const OBSERVE_DEFAULT_MAX = 120;
export const OBSERVE_HARD_MAX = 200;
/** 可达子 frame 的观察上限（主 frame + ≤5 子 frame，与 framesOf 同口径）。 */
export const OBSERVE_FRAME_LIMIT = 6;

export interface ObserveOptions {
  /** 返回行数上限（缺省 120，硬上限 200；所有 frame 合计）。 */
  max?: number;
  /** 任意 CSS（只读过滤）；缺省 = 当前生效的准入面（ADMIT_SEL 投影 + JS 探针后缀）。 */
  selector?: string;
  /** 是否包含不可见元素（缺省 false；包含时该行 `visible:false`，且 `admitted:false`）。 */
  includeHidden?: boolean;
  /** 是否观察可达子 frame（缺省 true；主 frame + ≤5 子 frame）。 */
  includeFrames?: boolean;
  /**
   * B 批：是否附带**结构证据** `structure_path`（缺省 false）。true 时元素行多
   * `structure_path`（祖先 tag/`#id` + 同 tag 兄弟序号 + 帧下标前缀，≤160 字符）与
   * `structure_unstable:true`。只作诊断：动态页面（重排/虚拟列表/插入广告）随时失效，
   * **不可照抄进 hint/target**，也不进 hint 自证、歧义证据或模型请求面。
   */
  includeStructure?: boolean;
}

export interface ObserveBBox { x: number; y: number; w: number; h: number }

/** `ctx.observe()` 的元素行（MVP 稳定字段）。 */
export interface ObserveElement {
  /** 观察序号 `o0/o1…`（**不是**池 ref `eN`，也不冒充）。 */
  ref: string;
  tag: string;
  role?: string;
  label?: string;
  /**
   * P1-A（additive）：元素**可见文本**（去掉 style/script 子树后的内容文本，≤`labelMaxChars` 200）。
   * 与 `label` 分开：`aria-label` 优先时 `label` 是属性值，`text` 才是页面上的可见名。
   * 人读信息，**不是地址**（target 只认 `hint_candidates`）。
   */
  text?: string;
  /** P1-A（additive）：`label` 的取值档位（闭集见 `elem-model.ELEM_LABEL_SOURCES`）；空标签为 `none`。 */
  label_source?: ElemLabelSource;
  id?: string;
  name?: string;
  data_test?: string;
  type?: string;
  /** DOM 原始 `getAttribute('href')`（T9 href_full 口径：query/fragment/origin 都在）。 */
  href?: string;
  /** 有界类名（≤8 个、每项 ≤40 字符）。 */
  class_names?: string[];
  /**
   * E3 additive：祖先 **`id`** 链（**内→外**、≤8 项、**小写**、元素自身不入链）——与 `declared.ts`
   * 的 `anchor_ids` **同一口径**（共享 `ANCHOR_JS` 单源），所以 `within:<id>` 在池面与声明面同义。
   * **它是地址素材，不是地址**：单独照抄不构成 hint；写进 target 必须配合 `within:`（`<label>
   * within:#<id>`，链按**外→内**写）。无 id 祖先的行不带该键（缺键 = 该元素没有可声明的容器 id）。
   * 实现界：≤8 项 × 每项 ≤40 字符（超出截断；截断后的 id 不可寻址）。
   */
  anchor_ids?: string[];
  visible: boolean;
  bbox?: ObserveBBox;
  /** 当前准入面（匹配 ADMIT_SEL + 可见 + 至少一条 hintMatch 自证 hint）可解析。 */
  admitted: boolean;
  why_not_admitted?: string;
  /** 经同一个 hintMatch 在本次观察集合上自证的形状（可照抄进 ctx.hint/命令 target）。 */
  hint_candidates?: string[];
  /** 0 = 主 frame；与 `frames[]` 的下标一致。 */
  frame?: number;
  /**
   * A 批数据面 / B 批观察面透传：元素所在帧的 origin 与祖先 origin 链（外→内；主帧
   * `frame_path` 省略；两字段都缺 = 未知 origin 帧，如 about:blank/srcdoc）。`frame:`
   * 候选与匹配判定的底座；非空才出现（与既有可选字段同口径）。
   */
  frame_origin?: string;
  frame_path?: string[];
  /**
   * F82（in-row 观察面闭环）：行上下文文本（≤6 行 × ≤40 字符）——**仅同文案重复组元素
   * 携带**（OBSERVE_JS dup 门控；无 dup 页不出字段 ⇒ 观察 JSON 逐字节不变）。in-row 匹配
   * 底座与 suggestHints 第 5 档的词元来源；不进模型面。边界：dup 判定只对观察集合内可见
   * 同文案计数执行（max 截断边界见 APP_SCRIPT_AUTHORING §4.12）。
   */
  row_texts?: string[];
  /**
   * F83（row-index 观察面闭环）：dup 组内 DOM 先序位次（1-based）——**仅同文案重复组元素
   * 携带**（帧内同组；无 dup 页不出字段 ⇒ 观察 JSON 逐字节不变）。row-index 匹配底座与
   * suggestHints 第 6 档的序号来源（内容不可分网格的可行动出口）；不进模型面。序号即语义
   * 的序漂移责任在作者（APP_SCRIPT_AUTHORING §4.13）。
   */
  row_index?: number;
  /**
   * B 批：**结构证据**（仅 `includeStructure:true` 时出现；≤160 字符）。祖先 tag/`#id` +
   * 同 tag 兄弟序号 + 帧下标前缀（如 `f2>div#panel>button[2]`）——只回答"在哪个子树"，
   * **不是 hint**：动态页面可能失效、不可照抄。
   */
  structure_path?: string;
  /** 结构证据的不稳定标记（与 `structure_path` 同出现：一眼看出"不是 hint"）。 */
  structure_unstable?: true;
}

/** observe 面展示的 AX 节点数上限（与 inspect 的 nodes 展示口径一致）。 */
export const OBSERVE_AX_NODES_SHOWN = 50;

/**
 * observe 面 `not_in_pool` 的口径说明。判定函数与 inspect 共用 ax.ts 的 `countAxNotInPool`
 * （不复制实现），只是对照底座不同：inspect 对照运行池投影 label，observe 对照**本次观察的
 * 准入元素** label。
 */
export const OBSERVE_AX_NOT_IN_POOL_BASIS =
  "近似口径：AX 可交互且有名字的节点中，name 与本次观察的准入元素（admitted）label 归一化后全等/互相包含算“已指向”，否则计未指向；空名节点不参与（看 interactive_count），有界节点内计算；观察集合被 max 截断时以截断后集合为准";

/**
 * observe 面的 AX 证据块（与 `inspect --json` 的 `ax` 同口径；同一取树实现 `snapshotAx`）。
 * 浏览器自己算的 accessibility 语义——回答「浏览器认为可交互/有名字的节点有哪些、哪些没被
 * 本次观察的准入元素指向」。**只读证据**：不进模型请求面、不参与 admitted 判定、不改页面
 * 状态；取树失败/无 CDP 会话/超时 ≤3s = `{available:false, reason}`，绝不抛栈、不阻断其余
 * 观察面。dry/replay 不访问浏览器，无此键。
 */
export type ObserveAxEvidence = {
  available: true;
  /** 树从哪个 API 取到：playwright（旧运行时仍有的 API）或 cdp。 */
  source: "playwright" | "cdp";
  /** 全树可交互节点数（不受 nodes 有界截断影响）。 */
  interactive_count: number;
  /** 全树（非 ignored、非文本叶子）按 role 计数；空名节点同样计入 role。 */
  counts_by_role: Record<string, number>;
  /** 可交互节点的 role 计数（人读摘要）。 */
  interactive_counts_by_role: Record<string, number>;
  /** 有界节点（≤ OBSERVE_AX_NODES_SHOWN，"可交互→有名→其余" + 文档树序）。 */
  nodes: AxNode[];
  /** nodes 被截断过（> 展示上限，或取树层 > 200）。 */
  nodes_truncated: boolean;
  /** 全树参与统计的节点数。 */
  total_nodes: number;
  /** 本次观察的准入元素数（`not_in_pool` 的对照底座大小）。 */
  pool_size: number;
  /** 近似口径：AX 可交互有名节点中未被本次准入元素 label 指向的数量（只指出信息差，不作断言）。 */
  not_in_pool: number;
  /** `not_in_pool` 的口径说明（observe 面：对照底座是本次观察的准入元素）。 */
  not_in_pool_basis: string;
} | {
  available: false;
  reason: string;
};

/**
 * observe 面结构化错误闭集：`bad_selector` = 脚本声明错；`transport_failed` = 主帧读取失败
 * （pass reject / 信封被吞 / 结果不可序列化）；`page_builtins_clobbered` = 传输层明确报页面
 * 把 JS 内建换成非原生实现且拿不到可用快照（**只按该 kind 使用，不拿它冒充其它失败**）。
 */
export const OBSERVE_ERRORS = ["bad_selector", "transport_failed", "page_builtins_clobbered"] as const;
export type ObserveError = (typeof OBSERVE_ERRORS)[number];

/** 帧级传输失败的结构化事实（**仅在确有帧失败时出现**；部分帧失败不影响其余帧的成功行）。 */
export interface ObserveAttention {
  kind: "transport_failed" | "page_builtins_clobbered";
  frame_failures: FrameFailure[];
}

export interface ObserveResult {
  ok: boolean;
  url: string;
  title?: string;
  /** 主 frame + 可达子 frame 的 URL 摘要（`frame` 字段是它的下标）。 */
  frames?: string[];
  counts: { elements: number; admitted: number; omitted: number };
  truncated: boolean;
  elements: ObserveElement[];
  /**
   * AX 证据块（缺省随观察附带；与 inspect 的既有纪律同一份：观察面证据、取树超时 ≤3s、
   * 失败即 `{available:false, reason}`）。缺键发生在 dry/replay（不访问浏览器）与
   * `ok:false` 的结构化错误响应（bad_selector 走早期返回）。
   */
  ax?: ObserveAxEvidence;
  /**
   * 结构化错误（闭集 `OBSERVE_ERRORS`）；`ok:false` 时出现，不抛栈、不中断 flow。
   * 主帧 pass 失败且 0 行 = 传输层故障（不是「页面没有元素」），绝不 ok:true。
   */
  error?: ObserveError;
  reason?: string;
  /**
   * 帧级传输失败证据（additive；**无帧失败 = 键不出现**，既有产物逐字节不变）。
   * `ok:true` 也可能带它：部分子帧读取失败、其余帧的行照常返回。
   */
  attention?: ObserveAttention;
  /** dry 面合成标记（无页面观察）。 */
  dry?: true;
  /** replay 面合成标记（元素明细未进 trace，只还原 counts/truncated）。 */
  replay?: true;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** 声明面形状校验（真实/dry/replay 共用；非法值 = 结构化 config_error，不做静默截断）。 */
export function validateObserveOptions(opts: unknown): string[] {
  if (opts === undefined) return [];
  if (!isObj(opts)) return ["ctx.observe: options must be an object like { max, selector, includeHidden, includeFrames, includeStructure }"];
  const p: string[] = [];
  const allowed = new Set(["max", "selector", "includeHidden", "includeFrames", "includeStructure"]);
  for (const k of Object.keys(opts)) {
    if (!allowed.has(k)) p.push(`ctx.observe: unknown option ${JSON.stringify(k)} (allowed: max, selector, includeHidden, includeFrames, includeStructure)`);
  }
  const { max, selector, includeHidden, includeFrames, includeStructure } = opts;
  if (max !== undefined && (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > OBSERVE_HARD_MAX)) {
    p.push(`ctx.observe: opts.max must be an integer 1..${OBSERVE_HARD_MAX} (got ${JSON.stringify(max)})`);
  }
  if (selector !== undefined && (typeof selector !== "string" || selector.trim() === "")) {
    p.push(`ctx.observe: opts.selector must be a non-empty CSS string (got ${JSON.stringify(selector)})`);
  }
  if (includeHidden !== undefined && typeof includeHidden !== "boolean") {
    p.push(`ctx.observe: opts.includeHidden must be a boolean (got ${JSON.stringify(includeHidden)})`);
  }
  if (includeFrames !== undefined && typeof includeFrames !== "boolean") {
    p.push(`ctx.observe: opts.includeFrames must be a boolean (got ${JSON.stringify(includeFrames)})`);
  }
  if (includeStructure !== undefined && typeof includeStructure !== "boolean") {
    p.push(`ctx.observe: opts.includeStructure must be a boolean (got ${JSON.stringify(includeStructure)})`);
  }
  return p;
}

/** 规范化（调用前必须已过 validateObserveOptions）。 */
export function normalizeObserveOptions(opts: ObserveOptions = {}): Required<Pick<ObserveOptions, "max" | "includeHidden" | "includeFrames" | "includeStructure">> & Pick<ObserveOptions, "selector"> {
  return {
    max: opts.max ?? OBSERVE_DEFAULT_MAX,
    ...(opts.selector === undefined ? {} : { selector: opts.selector }),
    includeHidden: opts.includeHidden === true,
    includeFrames: opts.includeFrames !== false,
    includeStructure: opts.includeStructure === true,
  };
}

/** 池的 href 展示投影（与 EXTRACT_JS 逐字节同口径；只用于观察集合内的 hint 匹配）。 */
function projectHref(href: string): string {
  return href ? href.split("?")[0]!.replace(/\/+$/, "").split("/").slice(-2).join("/") : "";
}

/**
 * 把一条观察行变成**与池同构**的 `Elem`（只用于同一个 `suggestHints`/`hintMatch` 自证）。
 * 关键口径与 EXTRACT_JS 一致：`label` 是模型视图前缀 40、`full_label` 是 ≤200 的匹配串、
 * `href` 是展示投影而 `href_full` 是原始属性。
 */
function syntheticElem(row: ObserveRawRow, ref: string): Elem {
  const labelFull = String(row.label ?? "");
  return {
    ref,
    tag: row.tag,
    // A1 不变量：label === full_label 的前 40 字（同一 labelFull 截断）。
    label: labelFull.slice(0, 40),
    full_label: labelFull.slice(0, 200),
    // P1-A：可见文本与来源档位透传（自证池与池行同构；两者都不参与 hint 匹配 / 去重签名）。
    ...(row.text !== undefined && row.text !== "" ? { text: row.text } : {}),
    ...(row.label_source === undefined ? {} : { label_source: row.label_source }),
    ...(row.data_test ? { data_test: row.data_test } : {}),
    ...(row.name ? { name: row.name } : {}),
    ...(row.id ? { id: row.id } : {}),
    ...(row.type ? { input_type: row.type } : {}),
    ...(row.href ? { href: projectHref(row.href), href_full: row.href } : {}),
    ...(row.role ? { role: row.role } : {}),
    // E3：OBSERVE_JS 采集的祖先 id 链（≤8、小写、最近祖先在前）——within:#id 的
    // observe 侧底座；无 id 祖先时字段不出现（观察集合形状与池行一致）。
    ...(Array.isArray(row.anchor_ids) && row.anchor_ids.length > 0 ? { anchor_ids: row.anchor_ids } : {}),
    // F82（in-row 观察面闭环）：OBSERVE_JS dup 门控采集的行上下文透传——observe 自证池
    // 与池行同构，suggestHints 第 5 档据此给出 in-row 候选（anchor_ids 先例：无 dup 组时
    // 字段不出现，观察集合形状不变）。
    ...(Array.isArray(row.row_texts) && row.row_texts.length > 0 ? { row_texts: row.row_texts } : {}),
    // F83（row-index 观察面闭环）：dup 组内 DOM 先序位次透传——suggestHints 第 6 档据此给出
    // row-index 候选（内容不可分网格的可行动出口）；无 dup 组时字段不出现。
    ...(typeof row.row_index === "number" ? { row_index: row.row_index } : {}),
    // A 批（frame:<origin>）：observeElements 宿主侧按帧打点的帧链两字段透传——observe
    // 自证池与池行同构，帧限定候选（frame:<origin>）因此可被自证/给出（R2-9）。
    ...(row.frame_origin !== undefined ? { frame_origin: row.frame_origin } : {}),
    ...(row.frame_path !== undefined ? { frame_path: row.frame_path } : {}),
  };
}

const orUndef = (s: string | undefined): string | undefined =>
  typeof s === "string" && s !== "" ? s : undefined;

/**
 * E3：`ObserveElement.anchor_ids` 的有界投影——≤8 项 × 每项 ≤40 字符（超出截断，空/缺 = 不带键）。
 * 取数不在 TS 侧：OBSERVE_JS 经共享 `ANCHOR_JS` 产出（与 `declared.ts`/池面**同一份实现**，不另写一份）。
 */
function projectAnchorIds(ids: string[] | undefined): string[] | undefined {
  if (!Array.isArray(ids) || ids.length === 0) return undefined;
  return ids.slice(0, 8).map((id) => String(id).slice(0, 40));
}

/** 不可入池/不可解析的**可行动**原因（给 Agent 看的下一步，不是错误码堆叠）。 */
function whyNotAdmitted(row: ObserveRawRow, classNames: string[] | undefined): string {
  const tag = row.tag;
  const cls = classNames !== undefined && classNames.length > 0 ? ` class="${classNames.join(" ")}"` : "";
  const handle = orUndef(row.id) !== undefined ? `#${row.id}`
    : orUndef(row.data_test) !== undefined ? `[data-test=${row.data_test}]`
      : orUndef(row.name) !== undefined ? `[name=${row.name}]`
        : orUndef(row.role) !== undefined ? `role=${row.role}` : undefined;
  if (row.visible !== true) {
    return `${tag}${cls}: not visible (display:none / visibility:hidden / zero-size box) — the pool only holds visible elements; pass includeHidden:true to inspect it anyway`;
  }
  if (row.in_surface !== true) {
    const base = handle === undefined
      ? `class-only ${tag}${cls}: no role/id/data-test/aria-label/href and not in the admission surface`
      : `${tag}${cls}: has a stable handle (${handle}) but is outside the admission surface`;
    return `${base} — add a supported role (role="button") or [onclick]/[tabindex] to enter the admission surface; `
      + `a stable handle alone is only usable by declared-target identity recovery (FW8), not by the pool`;
  }
  return `${tag}${cls}: in the admission surface but no uniquely-resolvable hint shape `
    + `(label empty or shared with another candidate) — add id/name/data-test, make the visible label unique, `
    + "or scope a shared label with `<label> within:#<ancestor-id>`"
    + " (E2 chains also supported: `<label> within:#outer>#inner`, outer-to-inner, <=4 segments)"
    + " — for identical-text row grids (same-label buttons/cards), anchor by row content instead:"
    + " copy a self-verified `<label> in-row:<token>` from hint_candidates (`row_texts` rows carry"
    + " the tokens; row context is collected for same-text duplicate groups ONLY — a non-duplicate"
    + " element can never match `in-row:`, by design); when every row's content is identical (no"
    + " distinguishing tokens), use `<label> row-index:N` to pick by grid order instead (1-based"
    + " DOM order within the duplicate group — the order IS the semantics, the author owns order"
    + " drift; pairing it with an in-row guard or a content done-assertion turns silent mis-picks"
    + " into explicit misses). Boundary: hint_candidates self-verify against"
    + " THIS observation set, not the run pool window (admitted ≠ in the 40/120 pool)";
}

/** 观察面结构化失败信封：主帧读取失败与非法 selector 都走这里（绝不把失败洗成 ok:true 空池）。 */
function observeErrorResult(
  url: string, attention: ObserveAttention | undefined, error: ObserveError, reason: string,
): ObserveResult {
  return {
    ok: false, url,
    counts: { elements: 0, admitted: 0, omitted: 0 }, truncated: false, elements: [],
    error, reason,
    ...(attention === undefined ? {} : { attention }),
  };
}

/**
 * 在当前会话页上做一次只读观察。**不**调用 provider、**不**抽决策池、**不**写文件。
 * 非法 selector 返回 `{ok:false, error:"bad_selector", reason}`（不抛栈、不中断 flow）。
 *
 * F84 批 3（deny-list 可配化）：`extras.hintTokenAllow`（meta.policy.hint_token_allow 经
 * CtxDeps 下传）直达自证池的 suggestHints 词元护栏（单点消费）；缺省 undefined = 护栏行为
 * 逐字节不变。会话/桥面无 meta policy → 缺省（面边界与 F58 attr_value_match 同款）。
 */
export async function observePage(
  page: PageLike,
  opts: ObserveOptions = {},
  surface?: SurfacePolicy,
  extras?: { hintTokenAllow?: readonly string[] },
): Promise<ObserveResult> {
  const normalized = normalizeObserveOptions(opts);
  const collected = await observeElements(page, {
    ...(normalized.selector === undefined ? {} : { selector: normalized.selector }),
    max: normalized.max,
    includeHidden: normalized.includeHidden,
    includeFrames: normalized.includeFrames,
    includeStructure: normalized.includeStructure,
    ...(surface === undefined ? {} : { surface }),
  });
  const url = urlOf(page);
  const frames = collected.frames.slice(0, OBSERVE_FRAME_LIMIT);
  const attention = transportAttention(collected.frameFailures);
  if (collected.badSelector !== undefined) {
    const reason = `selector ${JSON.stringify(normalized.selector)} is not valid CSS: ${collected.badSelector}`;
    return observeErrorResult(url, attention, "bad_selector", reason);
  }
  const transportError = collected.rows.length === 0 ? transportObserveError(collected.frameFailures) : null;
  if (transportError !== null) {
    return observeErrorResult(url, attention, transportError, transportFailureReason(collected.frameFailures, "ctx.observe"));
  }
  const elements: ObserveElement[] = collected.rows.map((row, i) => {
    const classNames = Array.isArray(row.class_names) && row.class_names.length > 0 ? row.class_names.slice(0, 8) : undefined;
    // E3：祖先 id 链（内→外、≤8、小写）——`within:#id` 的地址素材；无 id 祖先 = 不带键。
    const anchorIds = projectAnchorIds(row.anchor_ids);
    // A 批数据面 / B 批观察面：帧链两字段非空才出现（与既有可选字段同口径）；未知 origin
    // 帧两字段都缺（与池行一致，不编造 "null"/空串）。
    const frameOrigin = orUndef(row.frame_origin);
    const framePath = Array.isArray(row.frame_path) && row.frame_path.length > 0 ? row.frame_path : undefined;
    // B 批结构证据只由 opt-in 的 OBSERVE_JS 产出；空串不出现（诊断字段不冒充事实）。
    const structurePath = orUndef(row.structure_path);
    // F82：dup 门控采集的行上下文（仅重复组携带；无 dup 页不出字段 ⇒ 观察 JSON 逐字节不变）。
    const rowTexts = Array.isArray(row.row_texts) && row.row_texts.length > 0 ? row.row_texts : undefined;
    // F83：dup 组内 DOM 先序位次（仅重复组携带；无 dup 页不出字段 ⇒ 观察 JSON 逐字节不变）。
    const rowIndex = typeof row.row_index === "number" ? row.row_index : undefined;
    return {
      ref: `o${i}`,
      tag: row.tag,
      ...(orUndef(row.role) === undefined ? {} : { role: row.role }),
      ...(orUndef(row.label) === undefined ? {} : { label: row.label }),
      // P1-A：可见文本与来源档位（空文本/未知档位不出现 ⇒ 无该事实的行形状不变）。
      ...(orUndef(row.text) === undefined ? {} : { text: row.text }),
      ...(row.label_source === undefined ? {} : { label_source: row.label_source }),
      ...(orUndef(row.id) === undefined ? {} : { id: row.id }),
      ...(orUndef(row.name) === undefined ? {} : { name: row.name }),
      ...(orUndef(row.data_test) === undefined ? {} : { data_test: row.data_test }),
      ...(orUndef(row.type) === undefined ? {} : { type: row.type }),
      ...(orUndef(row.href) === undefined ? {} : { href: row.href }),
      ...(classNames === undefined ? {} : { class_names: classNames }),
      ...(anchorIds === undefined ? {} : { anchor_ids: anchorIds }),
      visible: row.visible === true,
      ...(row.bbox === undefined ? {} : { bbox: row.bbox }),
      admitted: false,
      ...(row.frame === undefined ? {} : { frame: row.frame }),
      ...(frameOrigin === undefined ? {} : { frame_origin: frameOrigin }),
      ...(framePath === undefined ? {} : { frame_path: framePath }),
      ...(structurePath === undefined ? {} : { structure_path: structurePath, structure_unstable: true as const }),
      ...(rowTexts === undefined ? {} : { row_texts: rowTexts }),
      ...(rowIndex === undefined ? {} : { row_index: rowIndex }),
    };
  });
  // 自证池 = 本次观察到的**准入面 + 可见**元素（真实池的上界；隐藏/池外元素不在其中，
  // 所以它们的任何 hint 形状都不会被冒充为"可命中"）。
  const pool: ElemPool = {};
  collected.rows.forEach((row, i) => {
    if (row.in_surface !== true || row.visible !== true) return;
    const e = syntheticElem(row, `o${i}`);
    pool[e.ref!] = e;
  });
  let admittedCount = 0;
  // F84 批 3（deny-list 可配化）：放行词元表直达自证池的 suggestHints（单点消费）。
  const suggestExtras = extras?.hintTokenAllow !== undefined
    ? { tokenAllow: extras.hintTokenAllow } : undefined;
  for (const view of elements) {
    const e = pool[view.ref];
    if (e !== undefined) {
      const hints = suggestHints(e, pool, suggestExtras);
      if (hints.length > 0) {
        view.admitted = true;
        view.hint_candidates = hints;
      }
    }
    if (view.admitted) admittedCount += 1;
    else {
      const row = collected.rows[Number(view.ref.slice(1))]!;
      view.why_not_admitted = whyNotAdmitted(row, view.class_names);
    }
  }
  // AX 证据块（缺省随观察附带）：与 inspect 的既有纪律同一份——观察面证据、取树超时 ≤3s
  // （snapshotAx 内建）、失败即 {available:false, reason}，绝不抛栈、不阻断其余观察面。
  // 不做 opt-in：作者「不知道也不开」正是要消除的诊断盲区；waitFor/waitForTarget 的轮询
  // 不走本原语（直接 extractElements），唯一重复付费点是会话 observeAfter（每 act 至多一次
  // 有界取树）。对照底座 = 本次观察的准入元素 label（inspect 面对照运行池投影）；admitted
  // 环在上面已定，这里只读结果——AX 不参与 admitted 判定，也不进模型面。
  const axSnap = await snapshotAx(page as unknown as AxPageLike);
  const admittedLabels = elements
    .filter((e) => e.admitted)
    .map((e) => e.label ?? "")
    .filter((s) => s !== "");
  const ax: ObserveAxEvidence = axSnap
    ? {
        available: true,
        source: axSnap.source,
        interactive_count: axSnap.interactive_count,
        counts_by_role: axSnap.counts_by_role,
        interactive_counts_by_role: axSnap.interactive_counts_by_role,
        nodes: axSnap.nodes.slice(0, OBSERVE_AX_NODES_SHOWN),
        nodes_truncated: axSnap.nodes.length > OBSERVE_AX_NODES_SHOWN || axSnap.truncated,
        total_nodes: axSnap.total_nodes,
        pool_size: admittedCount,
        not_in_pool: countAxNotInPool(axSnap, admittedLabels),
        not_in_pool_basis: OBSERVE_AX_NOT_IN_POOL_BASIS,
      }
    : {
        available: false,
        reason: "AX 树不可用（该运行时无 accessibility API / 无 CDP 会话 / 取树失败或超时 ≤3s）；其余观察面照常",
      };
  const omitted = Math.max(0, collected.total - elements.length);
  let title: string | undefined;
  try {
    const t = (page as unknown as { title?(): Promise<string> }).title;
    if (typeof t === "function") {
      // 有界 2s：卡死的页面不能拖住一次免费观察；计时器要清掉（否则它会把事件循环多留 2s）。
      let timer: ReturnType<typeof setTimeout> | undefined;
      const raw = await Promise.race([
        Promise.resolve().then(() => t.call(page)),
        new Promise<string>((resolve) => { timer = setTimeout(() => resolve(""), 2000); }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      const s = String(raw ?? "").trim();
      if (s) title = s;
    }
  } catch { /* title 读不到不影响观察事实 */ }
  return {
    ok: true,
    url,
    ...(title === undefined ? {} : { title }),
    ...(frames.length === 0 ? {} : { frames }),
    counts: { elements: elements.length, admitted: admittedCount, omitted },
    truncated: omitted > 0,
    elements,
    ax,
    ...(attention === undefined ? {} : { attention }),
  };
}
