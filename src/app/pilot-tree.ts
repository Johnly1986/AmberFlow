/**
 * 浏览器应用的决策树（**应用层：状态 + 转移表**）——引擎只定义接口，结构在这里声明。
 *
 * 分层出处 `docs/DECISION_ENGINE_TREE_DESIGN.md`；契约与 walker 在
 * `src/engine/decision-tree.ts`（状态类型闭集、逐 kind 结果闭集、加载期校验）。
 *
 * 这棵树把驾驶面的行为逻辑**作为数据**表达：一次驾驶尝试 = select → resolve → invoke → verify，
 * 四条不可继续的选点形态各自成事件并汇入交接叶，验证不达预期有纠正回环。
 * 状态实现薄调该类型的既有能力（`PilotRuntime` 的抽池/规则/投票/执行/验证），
 * 不在本文件里重写任何执行链——树是路由，不是第二执行器。
 *
 * 引擎不变量在本树上的落点：
 *   ① 一次 walk 的动作次数由 `maxSteps` 计（每次 `invoke` +1）：只有 `invoke` 落动作；
 *      `rejected`/`denied` 是动作前拒绝，直接收尾不耗步；观察/等待消耗独立的墙钟预算轴
 *      （不占步），状态数与两者都解耦。
 *   ② 路由是数据：改路由 = 改下面的 edges；新增可放置状态（如重述题面）= 加状态 + 改边。
 *   ③ 终态两种：动作叶收尾（`@exit`）或交接叶（`handoff`，停因由调用方闭集裁决）。
 */
import {
  TREE_EXIT, validateTree, type DecisionTree, type StateOutcome,
} from "../engine/decision-tree.ts";
import { allowLoginWall, pageRouteOf, routeEligible, routeOf, type RouteClass } from "./pilot-route.ts";
import type { AnyPage } from "../engine/executor.ts";
import type { Elem, ElemPool } from "../engine/elem-model.ts";
import type { ValueNeed } from "./pilot-value-need.ts";
import { PilotLedger } from "./pilot-ledger.ts";
import { affordanceRule, navRule } from "../engine/rules.ts";
import { PILOT_STOP_CODES, type PilotEffectivePolicy, type PilotPolicy, type PilotStopCode } from "./pilot-contract.ts";

/** 池内票面事实（低置信 `weak_picks` 的取数口；不参与驾驶问句/裁决）。 */
export interface PickEvidence {
  ref: string;
  conf: number;
  shape: string;
  pool_size: number;
  via?: "ask" | "discriminate" | "reobserve";
}

/** 一次动作的步记录（驾驶轨迹/交接证据的单元）。 */
export interface DrivingStep {
  op: "click" | "check" | "fill" | "select";
  target: string;
  ref: string | null;
  how: string | null;
  ok: boolean;
  changed: boolean;
  /** 票面事实（低置信 `weak_picks` 的取数口；不参与驾驶问句/裁决）。 */
  step: number; picked_by?: "rule" | "model"; conf?: number;
  /** 选点权威（`picked_by` 只分 rule/model，这一档才说得清"是点名/重试/规则/模型"）。 */
  pick_authority?: PickAuthority;
  /** 该步选中的候选的路线类（账号墙/跨站/同站）。 */
  route_kind?: RouteClass;
  /** 动作前登录墙经 Agent 批准后执行（一次性证据；普通步骤不出现）。 */
  wall_approved?: true;
  /** 观察侧可照抄候选（`suggestHints` 自证；≤4；只进记录/导出证据，不进驾驶问句）。 */
  observe_hints?: string[];
}

/**
 * 浏览器树的**黑板**：状态间传递的可变数据（引擎 walker 只透传，不解释）。
 * 三段各自填自己那格——select 填 pick，resolve 填 action，invoke/verify 填 step/urlAfter，
 * 任何状态要交接就把停因写进 stopCode 再走 handoff 叶。
 */
/** 选点权威闭集：`hint` = Agent 点名（一次性授权）｜`retry` = 验证回环的替代｜`rule` = 确定性规则｜`model` = 模型票。 */
export const PICK_AUTHORITIES = ["hint", "retry", "rule", "model"] as const;
export type PickAuthority = (typeof PICK_AUTHORITIES)[number];

export interface DriveBoard {
  readonly page: AnyPage;
  readonly urlNow: string;
  readonly goal: string;
  pick?: {
    ref: string; pool: ElemPool; by: "rule" | "model"; evidence: PickEvidence | null; poolSize: number;
    /** 谁选的（点名/重试/规则/模型）——`by` 把前三档合并成 rule，证据面靠这档区分。 */
    authority: PickAuthority;
    /** 选中候选的路线类（`off-site`/`account-wall` 在动作前就会被否决）。 */
    routeClass: RouteClass;
  };
  action?: {
    el: Elem; op: "click" | "check" | "fill" | "select";
    bind: { value: unknown } | null; need: ValueNeed | null;
    drift: { from: string; to: string } | null;
    targetFull: string; target: string; urlBefore: string;
  };
  step?: DrivingStep;
  urlAfter?: string;
  stopCode?: PilotStopCode;
}

/**
 * 空标签候选的**身份兜底**（浏览器树的注入段：只作用于"模型看到的那一行"，不碰执行面）。
 *
 * 池里有 `role` / `name` / `input_type` 三个身份字段，而渲染只给 label——标签为空时模型看到
 * 的是 `input ""`，等于让它在无法区分的行里投票（走查实测：池 32 候选、模型只看到 5 行、
 * 3 次决策 0 次有效推进）。这里按固定序补最多三个身份 token。
 *
 * **只对空标签生效**：有标签的行逐字节不变（有 aria 名的行仍以 aria 名为准，见 `criteriaView`
 * 的 aligned 分支——它优先用 aria name，本函数填的 label 只在无 aria 名时兜底）。
 */
export function identityLabelOf(e: Elem): string | null {
  const parts: string[] = [];
  if (e.role) parts.push(e.role);
  if (e.name) parts.push(`[name=${e.name}]`);
  if (e.input_type) parts.push(`[type=${e.input_type}]`);
  return parts.length === 0 ? null : parts.join(" ");
}

/**
 * 提问视图：仅把**空标签**行的 label 换成身份串（浅拷贝，ref 与顺序不动——回票与执行面
 * 用同一份 ref 空间）。无空标签可补时**原样返回同一对象**（题面逐字节不变，不制造新分配）。
 */
export function askViewOf(pool: ElemPool): ElemPool {
  let changed = false;
  const out: ElemPool = {};
  for (const [ref, e] of Object.entries(pool)) {
    const id = e.label === "" ? identityLabelOf(e) : null;
    if (id === null) { out[ref] = e; continue; }
    out[ref] = { ...e, label: id };
    changed = true;
  }
  return changed ? out : pool;
}

/**
 * 规则档：导航规则 → affordance 规则（与 run 的 hybrid picking 同一序）。只吃发起方的原始
 * goal——步史摘要若进匹配面，"做过什么"会被当成"要做什么"反复复读。exclude 排两类复读：
 * 乒乓形态（`changedLoop`）与**已证明无变化**（`inertNoChange`）。命中即确定性执行、零模型票。
 */
export function ruleRefOf(
  goal: string, elems: ElemPool, ledger: PilotLedger, eligible?: ReadonlySet<string>,
): string | null {
  // 候选级准入：只把 `on-route` 候选交给规则档。过滤发生在**命中之前**（不是命中之后再否决），
  // 因为污染的产生点就是 `navRule` 本身拿全池做 href 词面匹配——它一旦命中跨源登录锚点，
  // 后续再"否决"也只是把一次错误的确定性执行换成一次多余的模型票。
  const pool: ElemPool = eligible === undefined
    ? elems
    : Object.fromEntries(Object.entries(elems).filter(([ref]) => eligible.has(ref)));
  const navRef = navRule(goal, pool);
  const ruleRef = navRef !== null ? navRef : affordanceRule(goal, pool, null, {});
  const ruleEl = ruleRef !== null ? elems[ruleRef] : undefined;
  const skip = ruleEl !== undefined
    && (ledger.changedLoop(ruleEl) || ledger.unhittable(ruleEl) || ledger.inertNoChange(ruleEl)
      || PilotLedger.aggregateContainer(ruleEl));
  return ruleRef !== null && elems[ruleRef] !== undefined && !skip ? ruleRef : null;
}

/**
 * 页面级账号墙守卫：**已经站在**登录/SSO 页（同 host 也算）且没有声明 `account.allow_login_wall`
 * → 这一轮不选点、不投票、不动作，直接交接。
 *
 * 为什么必须看页面而不只看候选：跨域跳转可以由服务端重定向、上一轮动作、甚至用户手点产生，
 * 候选级过滤管不到"已经落地"。两个面（页面级 + 候选级）用同一份 `pageRouteOf`/`routeOf`。
 */
export function pageWallBlocked(url: string, policy: PilotEffectivePolicy | PilotPolicy | null): boolean {
  return pageRouteOf(url) === "account-wall" && !allowLoginWall(policy);
}

/**
 * 把一次选择写进黑板（`picked` 状态的唯一实现）。
 *
 * `picked_by` 的值域不动（rule|model，契约/证据面按它分账）；`authority` 才区分
 * 点名/重试/规则/模型。路线类优先用本轮类表；模型可能回一个"宽扫重问"后的池，
 * 类表里没有就现算，不回退成 unknown 丢掉路线事实。
 */
export function applyPick(
  b: DriveBoard, pool: ElemPool, ref: string, authority: PickAuthority,
  evidence: PickEvidence | null, poolSize: number, classes: ReadonlyMap<string, RouteClass>,
): void {
  const by: "rule" | "model" = authority === "model" ? "model" : "rule";
  const el = pool[ref];
  const routeClass = classes.get(ref) ?? (el === undefined ? "unknown" : routeOf(el, b.urlNow));
  b.pick = { ref, pool, by, evidence, poolSize, authority, routeClass };
}

/** 候选级准入集：交给规则档的 ref 集合（`unknown` 按可用处理，见 `pilot-route.routeOf`）。 */
export function ruleEligibleRefs(classes: ReadonlyMap<string, RouteClass>): ReadonlySet<string> {
  const ok = new Set<string>();
  for (const [ref, cls] of classes) if (routeEligible(cls)) ok.add(ref);
  return ok;
}

/**
 * 状态 id 闭集——**与 `BROWSER_TREE.states` 必须一致**（下面模块求值时断言）。
 * 它的真正用途是给实现绑定加类型约束：`Record<BrowserStateId, TreeHandler>` 下
 * 少一个状态的实现就是编译错，不必等到运行时才炸。
 */
export const BROWSER_STATE_IDS = ["select", "resolve", "invoke", "verify", "handoff"] as const;
export type BrowserStateId = (typeof BROWSER_STATE_IDS)[number];

/**
 * 停因闭集闸门（唯一出处 = `pilot-contract.PILOT_STOP_CODES`）：树出口与交接叶共用。
 *
 * 未知值一律抛出（不 `as` 强转、不兜底）：调用方的未预期错误路径会把原值写进交接证据。
 * 静默兜底成 `stuck_inert` 会把"实现漏写停因"伪装成"连续动作无变化"——归因面最危险的假事实。
 */
export function checkedStopCode(raw: string, where: string): PilotStopCode {
  if (!(PILOT_STOP_CODES as readonly string[]).includes(raw)) {
    throw new Error(`${where} 返回停因闭集之外的停因：${JSON.stringify(raw)}`);
  }
  return raw as PilotStopCode;
}

/**
 * 交接叶：树只声明"这里交出去"，**停因必须由某个状态显式写进黑板**。
 * 缺失 = 接线错误（没有可交接的原因），抛出而不是替调用方挑一个码。
 */
export async function handoffOutcome(b: DriveBoard): Promise<StateOutcome> {
  if (b.stopCode === undefined) {
    throw new Error("handoff 叶没有 stopCode：交接必须由状态显式写停因（缺省不兜底）");
  }
  return { stop: checkedStopCode(b.stopCode, "handoff 叶") };
}

export const BROWSER_TREE: DecisionTree = {
  name: "browser",
  entry: "select",
  states: [
    // 选择工具：池内闭集选点（resume 点名 / 规则档 / 模型票三档同源）。
    { id: "select", kind: "select-tool" },
    // 获取参数：族判定 + 值绑定（值只来自声明/观察）。
    { id: "resolve", kind: "resolve-param" },
    // 调用工具：动作前拒绝 → 危险闸门 → actOnce（唯一执行器）。
    { id: "invoke", kind: "invoke" },
    // 是否符合预期：步尾信封 + anti-repeat 记账。
    { id: "verify", kind: "verify-step" },
    // 交接叶：停因闭集由调用方裁决，树只声明"这里交出去"。
    { id: "handoff", kind: "handoff" },
  ],
  edges: [
    // 选到点 → 解析参数。四种不可继续的形态各自独立成边——其中 abstain 的落点就是
    // "重述题面"将来的挂载位：把这条边改指一个新状态即可，不必动 walker。
    { from: "select", result: "picked", to: "resolve" },
    { from: "select", result: "below-floor", to: "handoff" },
    { from: "select", result: "abstain", to: "handoff" },
    { from: "select", result: "no-model", to: "handoff" },
    { from: "select", result: "ambiguous", to: "handoff" },
    // 参数解析 → 执行；缺值是交接事件，不是失败。
    { from: "resolve", result: "bound", to: "invoke" },
    { from: "resolve", result: "needs-value", to: "handoff" },
    // 执行 → 验证（三种动作后果都要验）；动作前拒绝直接收尾（不耗步、不进验证）。
    { from: "invoke", result: "changed", to: "verify" },
    { from: "invoke", result: "no-change", to: "verify" },
    { from: "invoke", result: "failed", to: "verify" },
    { from: "invoke", result: "rejected", to: TREE_EXIT },
    { from: "invoke", result: "denied", to: TREE_EXIT },
    // 验证：通过则本轮收尾（下一轮从入口重进）；不达预期走纠正回环重选工具；
    // 连续无变化达阈值 = 交接。
    { from: "verify", result: "as-expected", to: TREE_EXIT },
    { from: "verify", result: "retry", to: "select" },
    { from: "verify", result: "inert", to: "handoff" },
  ],
};

/** 加载期校验（模块求值即执行）：结构非法在 import 时就红，不进运行时。 */
const problems = validateTree(BROWSER_TREE);
if (problems.length > 0) throw new Error(`浏览器决策树非法：${problems.join("；")}`);
const declared = BROWSER_TREE.states.map((s) => s.id).sort().join(",");
if (declared !== [...BROWSER_STATE_IDS].sort().join(",")) {
  throw new Error(`浏览器决策树的状态 id 与 BROWSER_STATE_IDS 不一致：${declared}`);
}
