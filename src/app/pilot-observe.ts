/**
 * 抽池时刻的**目标可见性观察等待**（pilot 驾驶面；只在模型显式弃权时付费）。
 *
 * 现场（Google Maps 结果页实测）：筛选按钮在抽池那一刻**在 DOM 里但不可见**（被祖先
 * `display:none` 藏住），3–4.6s 后才出现；模型在可见池里看不到它，因此弃权。这不是
 * 「页面还在加载」——长案例在抽池时 `readyState=complete`、无在途请求、近 400ms 无突变，
 * 任何通用加载状态判据都会判错。可判定的触发是**两侧同时成立**：
 *
 *   hiddenHit  = ADMIT_SEL 里存在不可见、且目标词命中（`goalRelevant`）的元素；
 *   visibleHit = 驾驶池里存在目标词命中（池内元素按构造都可见）；
 *   gate       = hiddenHit ∧ ¬visibleHit。
 *
 * 只判「页面上有隐藏控件」会把 Maps 首页 100% 误判（21% 假阳性）——必须收窄到目标本身；
 * 目标词只能取发起方的**原始 goal**（驾驶问句的 goal 是「总目标 + 当前页 + 步史」，把
 * 做过什么喂进匹配面会把历史当意图）。
 *
 * 有界性：等待窗口 = `min(PILOT_OBSERVE_WAIT_MS, PILOT_OBSERVE_BUDGET_MS - 本 run 已用)`；
 * 每 leg 至多一次（`observeWaitUsed`，改道清 leg 不清 run）；轮询循环复用 `support/poll`
 * 的唯一实现；见到可见立即提前退出。命中后重抽一次池，只有真引入新身份才重问一次模型；
 * 重问仍弃权 = 如实 `low_confidence`（不新增停因码）。
 *
 * 成本：happy path 零 evaluate；只有 `vote.abstained === true` 才付一次探测，触发后每
 * `PILOT_OBSERVE_POLL_MS` 一次只读 evaluate（不含滚动/点击/导航）。
 */
import type { AnyPage, BrowserMiddleware } from "../engine/executor.ts";
import type { Elem, ElemPool } from "../engine/elem-model.ts";
import { esig, introducesNewIdentity } from "../engine/elem-model.ts";
import { evaluateJson } from "../engine/page-transport.ts";
import { COLLECT_JS, LABEL_HELPERS_JS, compile } from "../engine/pool-js-core.ts";
import { admitSelectorWithJsFor, type SurfacePolicy } from "../engine/surface.ts";
import { pollUntil } from "../support/poll.ts";
import { PILOT_OBSERVE_BUDGET_MS, PILOT_OBSERVE_POLL_MS, PILOT_OBSERVE_WAIT_MS } from "../support/tuning.ts";
import type { PilotAskAdapter } from "./pilot-ask-adapter.ts";
import type { PilotOptions } from "./pilot-contract.ts";
import type { PilotLedger } from "./pilot-ledger.ts";
import { poolForDriveOf } from "./pilot-pool.ts";
import type { DriveBoard } from "./pilot-tree.ts";
import { goalRelevant } from "./pilot-verify.ts";
import { modelVote, type PilotVote } from "./pilot-vote.ts";

/** 探测行的上界（有界证据：够判「目标本身是否不可见」，不膨胀页面往返）。 */
const HIDDEN_ROWS_MAX = 24;

/** 目标不可见探测的一行（只留 `goalRelevant` 的匹配底座，不带节点句柄）。 */
interface HiddenRow {
  tag: string;
  label: string;
  text: string;
  href: string;
  data_test: string;
}

/**
 * 观察等待的事实（只进 `why_stuck.evidence`，不进顶层、不进桥 cap 表）。
 *
 * `probe` 是**探测侧**的闭集：`hidden` = 触发时刻确有目标相关元素在 DOM 但不可见；
 * `absent` = 等待期最后一看已找不到它（元素被移走/重渲染，且没有变成可见）；
 * `unavailable` = 探测面不可用（页面已死/传输失败），等待如实中止。
 */
export interface ObserveWaitFact {
  trigger: "hidden-target";
  waited_ms: number;
  polls: number;
  found: boolean;
  probe: "hidden" | "absent" | "unavailable";
}

/** 等待期身份比对键（与池同口径的 `esig`：tag + label + data-test）。 */
const sigKey = (e: Elem): string => esig(e).join("\u0000");

/**
 * 隐藏侧探测 pass：ADMIT_SEL（含 JS 探针后缀）里**不可见**的元素，标签口径与池行同源
 * （`LABEL_HELPERS_JS` 的 `labelInfoOf`，含敏感输入不读活值）。可见性口径与抽池逐字一致：
 * `checkVisibility({checkVisibilityCSS:true, checkOpacity:false})` 且 `getClientRects()`
 * 任一非零盒——不能用 `getBoundingClientRect` 的弱口径（内联锚点的首个矩形常是 0×0）。
 *
 * 只跑主 frame（单次只读 evaluate）：跨源 iframe 的不可见目标由既有 frame 排除证据面
 * 负责，不在这里做第二次帧遍历。
 */
const HIDDEN_PROBE_JS = String.raw`(arg) => {
  const all = [];
  __collectAll(document, arg.sel, all);
  const rows = [];
  for (let i = 0; i < all.length && rows.length < arg.max; i++) {
    const e = all[i];
    const hasBox = (() => {
      const r = e.getClientRects();
      for (let k = 0; k < r.length; k++) if (r[k].width > 0 && r[k].height > 0) return true;
      return false;
    })();
    let vis;
    if (e.checkVisibility) vis = hasBox && e.checkVisibility({checkVisibilityCSS: true, checkOpacity: false});
    else {
      const cs = getComputedStyle(e);
      vis = cs.display !== 'none' && cs.visibility !== 'hidden' && hasBox;
    }
    if (vis) continue;
    const tag = String(e.tagName || '').toLowerCase();
    const info = labelInfoOf(e, tag, true);
    const href = String(e.getAttribute('href') || '');
    const dataTest = String(e.getAttribute('data-test') || '');
    if (!info.label && !info.text && !href && !dataTest) continue;
    rows.push({ tag: tag, label: info.label, text: info.text, href: href, data_test: dataTest });
  }
  return { rows: rows };
}`;

/**
 * 等待期轮询 pass：只回答「触发时那批隐藏目标里，有没有一个已经可见」，不返回行
 * （每 500ms 一次，payload 与页面大小无关）。身份键由宿主在触发时算好下发——标签在
 * 隐藏/可见两态之间通常不变，键不匹配即如实按「未出现」处理，绝不猜。
 */
const HIDDEN_POLL_JS = String.raw`(arg) => {
  const want = new Set(arg.keys || []);
  const all = [];
  __collectAll(document, arg.sel, all);
  let hidden = false;
  for (let i = 0; i < all.length; i++) {
    const e = all[i];
    const tag = String(e.tagName || '').toLowerCase();
    const info = labelInfoOf(e, tag, false);
    const key = tag + '\u0000' + info.label + '\u0000' + String(e.getAttribute('data-test') || '');
    if (!want.has(key)) continue;
    const hasBox = (() => {
      const r = e.getClientRects();
      for (let k = 0; k < r.length; k++) if (r[k].width > 0 && r[k].height > 0) return true;
      return false;
    })();
    let vis;
    if (e.checkVisibility) vis = hasBox && e.checkVisibility({checkVisibilityCSS: true, checkOpacity: false});
    else {
      const cs = getComputedStyle(e);
      vis = cs.display !== 'none' && cs.visibility !== 'hidden' && hasBox;
    }
    if (vis) return { visible: true, hidden: hidden };
    hidden = true;
  }
  return { visible: false, hidden: hidden };
}`;

const PASS_HIDDEN = compile("arg", `${COLLECT_JS}\n${LABEL_HELPERS_JS}\nreturn (${HIDDEN_PROBE_JS})(arg);`);
const PASS_POLL = compile("arg", `${COLLECT_JS}\n${LABEL_HELPERS_JS}\nreturn (${HIDDEN_POLL_JS})(arg);`);

/** 观察等待需要读的运行时面（结构类型：不回写别的状态，只累计本功能自己的账）。 */
export interface ObserveCarrier {
  readonly opts: PilotOptions;
  readonly hosts: string[] | null;
  readonly forbidden: Set<string>;
  readonly ledger: PilotLedger;
  /** 本 run 已等待毫秒（跨 leg 累计；`PILOT_OBSERVE_BUDGET_MS` 的消耗侧）。 */
  observeMsUsed: number;
  /** 本 leg 是否已等过一次（每 leg 至多一次；改道只清它）。 */
  observeWaitUsed: boolean;
  /** 最近一次等待的事实（交接证据；交接后清空）。 */
  observeWaitFact: ObserveWaitFact | null;
}

/** 模型重问所需的既有装配（与首问同一条 `modelVote` 阶梯；只传值，不传运行时实例）。 */
export interface ObserveAsk {
  mw: BrowserMiddleware;
  confFloor: number;
  ask: PilotAskAdapter;
}

/** 页内行的形状校验（页面返回值不可信：只认字符串字段，标签为空的行直接丢）。 */
function hiddenRowsOf(raw: unknown): HiddenRow[] {
  const container = (raw === null || typeof raw !== "object" ? {} : raw) as { rows?: unknown };
  const rows = container.rows;
  if (!Array.isArray(rows)) return [];
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  const out: HiddenRow[] = [];
  for (const item of rows) {
    if (out.length >= HIDDEN_ROWS_MAX) break;
    if (item === null || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const tag = str(row["tag"]);
    if (tag === "") continue;
    out.push({
      tag, label: str(row["label"]), text: str(row["text"]),
      href: str(row["href"]), data_test: str(row["data_test"]),
    });
  }
  return out;
}

/** 隐藏行 → `goalRelevant` 的匹配底座（池行同名字段；缺省键不出现 = 与池口径一致）。 */
function hiddenElemOf(row: HiddenRow): Elem {
  return {
    tag: row.tag, label: row.label,
    ...(row.text === "" ? {} : { text: row.text }),
    ...(row.href === "" ? {} : { href: row.href, href_full: row.href }),
    ...(row.data_test === "" ? {} : { data_test: row.data_test }),
  };
}

/** 可见侧：驾驶池里有没有目标词命中（池内元素按构造都可见，不再读页面）。 */
export function poolHasGoalHit(pool: ElemPool, goal: string): boolean {
  for (const el of Object.values(pool)) if (goalRelevant(el, goal)) return true;
  return false;
}

/** 隐藏侧探测一次（单次只读 evaluate）；目标相关行有界返回。 */
async function probeHiddenTarget(a: {
  page: AnyPage; goal: string; surface?: SurfacePolicy;
}): Promise<{ probe: "hidden" | "absent" | "unavailable"; hits: Elem[] }> {
  const sent = await evaluateJson(a.page, PASS_HIDDEN, {
    sel: admitSelectorWithJsFor(a.surface), max: HIDDEN_ROWS_MAX,
  });
  if (sent.ok !== true) return { probe: "unavailable", hits: [] };
  const hits = hiddenRowsOf(sent.value).map(hiddenElemOf).filter((el) => goalRelevant(el, a.goal));
  return { probe: hits.length === 0 ? "absent" : "hidden", hits };
}

/** 等待期的一次只读核对：触发时那批身份里有没有一个已经可见（以及是否还藏着）。 */
async function probeVisibleByKey(a: {
  page: AnyPage; surface?: SurfacePolicy; keys: string[];
}): Promise<"visible" | "hidden" | "absent" | "unavailable"> {
  const sent = await evaluateJson(a.page, PASS_POLL, { sel: admitSelectorWithJsFor(a.surface), keys: a.keys });
  if (sent.ok !== true) return "unavailable";
  const v = (sent.value === null || typeof sent.value !== "object" ? {} : sent.value) as {
    visible?: unknown; hidden?: unknown;
  };
  if (v.visible === true) return "visible";
  return v.hidden === true ? "hidden" : "absent";
}

/** 重问票的 `asked` 合并（首问 + 重问都是真实咨询；`no_model_runtime` 不计咨询）。 */
function mergedVote(v: PilotVote, asked: number): PilotVote {
  if (v.kind === "no_model_runtime") return { kind: "no_model_runtime", asked: 0, pool: null };
  return v.kind === "low_confidence" ? { ...v, asked } : { ...v, asked };
}

/**
 * 弃权后的观察等待（调用点只做「值回写」；全部实现体在本文件）。
 *
 * 返回 null = **维持今天的路径**（未触发/窗口用完/等待未命中/重抽没有新身份），调用方
 * 保留原弃权票；返回新票 = 重问过，票面 `asked` 已合并首问与重问两次真实咨询。
 */
export async function observeAfterAbstain(
  carrier: ObserveCarrier, b: DriveBoard, pool: ElemPool, base: PilotVote, seam: ObserveAsk,
): Promise<PilotVote | null> {
  if (carrier.observeWaitUsed) return null;
  if (poolHasGoalHit(pool, carrier.opts.goal)) return null;
  const seen = await probeHiddenTarget({
    page: b.page, goal: carrier.opts.goal, surface: seam.mw.surfacePolicy,
  });
  if (seen.probe !== "hidden") return null;
  const remaining = Math.min(PILOT_OBSERVE_WAIT_MS, PILOT_OBSERVE_BUDGET_MS - carrier.observeMsUsed);
  if (remaining <= 0) return null;
  carrier.observeWaitUsed = true;
  const keys = seen.hits.map(sigKey);
  const started = Date.now();
  let polls = 0;
  let lastProbe: "hidden" | "absent" | "unavailable" = "hidden";
  let found = false;
  await pollUntil({
    deadline: started + remaining, pollMs: PILOT_OBSERVE_POLL_MS,
    check: async () => {
      polls += 1;
      const verdict = await probeVisibleByKey({ page: b.page, surface: seam.mw.surfacePolicy, keys });
      if (verdict === "unavailable") { lastProbe = "unavailable"; return true; }
      if (verdict === "visible") { found = true; return true; }
      lastProbe = verdict;
      return false;
    },
  });
  const waited = Math.max(0, Date.now() - started);
  carrier.observeMsUsed += waited;
  carrier.observeWaitFact = {
    trigger: "hidden-target", waited_ms: waited, polls, found,
    probe: found ? "hidden" : lastProbe,
  };
  if (!found) return null;
  const rePool = await poolForDriveOf({
    mw: seam.mw, page: b.page, hosts: carrier.hosts, ledger: carrier.ledger,
  });
  if (!introducesNewIdentity(rePool.elems, pool)) return null;
  const again = await modelVote({
    mw: seam.mw, page: b.page, goal: b.goal, elems: rePool.elems, forbidden: carrier.forbidden,
    notes: carrier.ledger.notesFor(rePool.elems), confFloor: seam.confFloor, hosts: carrier.hosts, ask: seam.ask,
  });
  // 已知偏差（本批不改）：重问仍弃权时 `model_abstain.pool_size` 仍是**重抽前**的驾驶池规模——
  // 弃权票的 `pool` 为 null（拿不到重问池的规模），且既有断言要求它与 `observation.pool_size`
  // 是同一次读数。等待事实由 `observe_wait`（waited_ms/found）承载，不靠池规模表达。
  return mergedVote(again, base.asked + again.asked);
}
