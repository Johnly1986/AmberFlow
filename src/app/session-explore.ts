/**
 * `explore` —— 会话面的**只读结构测量**（页面结构未知时的第一步）。
 *
 * 为什么是独立 op 而不是 `drive` 的参数：drive 的回执面被既有 lane 钉成**永不携带候选行**
 * （`session-driver-projection` 把 `step_request.candidates` 压成 `candidate_count`），把候选塞进
 * drive 回执等于撕掉那条不变量。`observe`/`act` 本来就允许回候选，explore 落在同一面。
 *
 * **这里不声称"类型面拦得住动作"**：`AnyPage` 自带 `[k: string]: any` 与显式的 `goto`/`evaluate`/
 * `locator`（`src/engine/executor-types.ts`），所以在 `ExploreDeps.page()` 上写 `.click()` 照样能
 * typecheck；把 `page()` 换成更窄的 facade 也只能在 helper 边界用 cast 抹平，那是自欺。真正的
 * 三道保证是下面这三条，都能被机器检查：
 *   ① **调用链审计**：本模块不 import 动作原语/act 机具/决策 provider 的**值**（`AnyPage` 只是
 *      type import，运行期零能力）；页面句柄只交给只读 helper（`urlOf`/`envelopeStopOf`/
 *      `windowAudit`/`frameExclusionsOf`/`finalSignalHeldImpl`），自身不调 `mw.*`、不 act/goto、
 *      不 evaluate、不滚动；
 *   ② **门禁网关**：`tools/explore-readonly-check.ts`（在 `npm run check` 链上）扫它 `TARGETS`
 *      列出的文件（当前只有本文件）的动作原语标识符、`as any`/`as unknown as` 转义与动作/决策面
 *      的值 import，命中即红；每次运行都带负向自测（注入 `.click(` / `as any` / 动作模块 import
 *      必须红）。**覆盖面只到 `TARGETS`**——同层 helper 与接线不在网关内，属人工调用链审计项；
 *      今后拆 helper 必须登记进 `TARGETS`（漏登记 = 网关空转）。类型面拦不住的东西由它兜；
 *   ③ **契约面**：一次调用 = 一次测量——不设 stop_code、不碰 steps/actions/预算、不写 `--record`、
 *      不落证据文件、不置 `driveStarted`、不打开 consult/handoff；一次也不滚动（`scroll` 在会话
 *      契约里是 act op，"零个 act op"才是可机检的只读；长列表"还有多少没进池"由 `windowAudit`
 *      的一次只读 evaluate 回答）。失败复用既有码（host_not_allowed / unreachable / config_error /
 *      browser_dead），池为 0 是 `ok:true` + `pool.size:0`（不是失败）。
 *
 * 零模型票：不 import 决策 provider / 投票适配器——"模型只投票不生成"这条红线根本没被触到。
 *
 * 行投影**不复用** `element-view.ts`：explore 的行来自池（与 act/hintMatch/suggested 同一 ref
 * 空间），而 element-view 吃的是 observe 面行（另一 ref 空间）——混用会让 `suggested.ref`
 * 对不上号。界的单源是 `SESSION_EVIDENCE_CAP_TABLE.explore`，本模块不另造数值。
 */
import { esig, urlOf, windowAudit, type ElemPool } from "../engine/extraction.ts";
import type { Elem } from "../engine/elem-model.ts";
import type { AnyPage } from "../engine/executor.ts";
import { suggestHints } from "../engine/rules.ts";
import type { SignalSpec } from "../engine/signals.ts";
import { transportAttentionKind, type FrameFailure } from "../engine/transport-failures.ts";
import { SESSION_EVIDENCE_CAP_TABLE } from "../support/session-contract.ts";
import { clipText } from "../support/text.ts";
import { PilotLedger } from "./pilot-ledger.ts";
import { envelopeStopOf, finalSignalHeldImpl, frameExclusionsOf } from "./pilot-evidence.ts";
import { classifyPool, matchFace, pageRouteOf, routeOf, type RouteClass } from "./pilot-route.ts";
import { ruleEligibleRefs, ruleRefOf } from "./pilot-tree.ts";
import { exploreProblem } from "./session-runtime-contract.ts";
import { sha256 } from "./trace.ts";

/**
 * 探索段的注入面：本模块需要的全部只读输入（没有 `mw`，也没有任何动作/导航/滚动方法）。
 *
 * 为什么接口上不写"类型面拿不到动作"：`AnyPage` 带索引签名与显式动作方法，`page()` 的静态
 * 类型拦不住 `.click()`；边界由文件头的 ①②（调用链 + 门禁网关）兑现，而不是由这张接口兑现。
 * `page()` 的用途只有一个：作为句柄喂给只读 helper。
 */
export interface ExploreDeps {
  /** 会话当前页（惰性创建：没碰过浏览器就不启动它）。 */
  page(): Promise<AnyPage>;
  /** 导航信封（null = 未声明）。 */
  hosts: string[] | null;
  /**
   * 本轮候选池：调用方绑 `mw._extractPoolSettled`（经 `pilot-pool` 的同一条 settle 与空池重抽
   * 语义）。explore 与 drive 首轮必须抽到**同一个池**，否则"规则档会选谁"的预测没有意义。
   */
  pool(): Promise<{ elems: ElemPool }>;
  /**
   * 抽池阶段的帧级传输失败（`mw._lastFrameFailures` 的只读投影）。
   *
   * 为什么需要它：`_extractPoolSettled` 只回 elems，而"池空是传输失败还是页面真没控件"这个
   * 区分只存在于那个字段；它是同一件事的第二个只读面，不引入任何动作能力。
   */
  frameFailures?(): readonly FrameFailure[];
  /** 会话**最后一段**声明的结束态信号（缺省/null = 未声明）；只用来回显"此刻是否成立"这个事实。 */
  finalSignal?: SignalSpec | null;
  /** 上一次 explore 的池签名（去重锚；判据见 `digestOf`）。 */
  previousDigest?: string | null;
}

/** 本模块用到的全部界（唯一出处 = `SESSION_EVIDENCE_CAP_TABLE.explore`）。 */
const CAPS = SESSION_EVIDENCE_CAP_TABLE.explore;

/** `windowAudit` 的返回形状（一次只读 evaluate 的读数；失败时内部兜底为零值事实）。 */
type WindowAudit = Awaited<ReturnType<typeof windowAudit>>;

/** 声明信号是否"真的声明了"（空对象 = 未声明，与 `finalSignalHeldImpl` 同一口径）。 */
function declaredSignal(spec: SignalSpec | null | undefined): spec is SignalSpec {
  return spec !== null && spec !== undefined && Object.keys(spec).length > 0;
}

/**
 * 自证 hint 的有界投影：每条都来自 `suggestHints`（其 push 已用同一个 `hintMatch` +
 * `hintCandidates` 验证"恰好唯一命中该元素"），本轮只截条数与长度，不重算、不发明词面。
 * 生成失败/生成不出 = 空数组（宁可少给一条地址，也不给一个照抄会落空的串）。
 */
function selfCertifiedHints(el: Elem, pool: ElemPool): string[] {
  try {
    return suggestHints(el, pool)
      .slice(0, CAPS.hintsPerCandidate)
      .map((hint) => clipText(hint, CAPS.hintMaxChars));
  } catch {
    return [];
  }
}

/**
 * 一条候选行（池序）：`ref` 只是展示/对账锚（**不是动作地址**），可执行的只有 `hints`。
 * 空 label/role/href 缺键（与池行投影同一纪律，避免把空串当事实）。
 */
function candidateRow(
  ref: string, el: Elem, pool: ElemPool, classes: ReadonlyMap<string, RouteClass>, currentUrl: string,
): Record<string, unknown> {
  return {
    ref: clipText(ref, CAPS.refMaxChars),
    tag: clipText(String(el.tag ?? ""), CAPS.tagMaxChars),
    ...(String(el.label ?? "") === "" ? {} : { label: clipText(String(el.label), CAPS.labelMaxChars) }),
    ...(String(el.role ?? "") === "" ? {} : { role: clipText(String(el.role), CAPS.roleMaxChars) }),
    ...(String(el.href ?? "") === "" ? {} : { href: clipText(String(el.href), CAPS.hrefMaxChars) }),
    route_class: classes.get(ref) ?? routeOf(el, currentUrl),
    hints: selfCertifiedHints(el, pool),
  };
}

/** 池读数（`windowAudit` 只答"页面有多少 / 窗口外还有多少 / 被同区域重复裁决剔掉多少"）。 */
function poolBlock(size: number, audit: WindowAudit): Record<string, unknown> {
  const count = (n: unknown): number => Math.max(0, Math.trunc(Number(n) || 0));
  return {
    size,
    visible_interactive: count(audit.visible_interactive),
    out_of_window_total: count(audit.out_of_window_total),
    // `windowAudit` 自身把被剔行截到 40：这里报的是**有界条数**，与证据面同界。
    dedup_dropped: Array.isArray(audit.dedup_dropped) ? audit.dedup_dropped.length : 0,
  };
}

/**
 * 零票规则档的**预测**（"如果现在就 drive，规则档会选谁"）：与驾驶面同一份
 * `ruleRefOf` + `ruleEligibleRefs`，账本用一个空 `PilotLedger`（没有步史可排除）。
 * 规则落空 = null——不编一个"大概会选"的目标。
 */
function suggestedEntry(
  goal: string, elems: ElemPool, classes: ReadonlyMap<string, RouteClass>,
): { ref: string; hints: string[]; via: "rule" } | null {
  if (goal.trim() === "") return null;
  const ref = ruleRefOf(goal, elems, new PilotLedger(), ruleEligibleRefs(classes));
  const el = ref === null ? undefined : elems[ref];
  if (ref === null || el === undefined) return null;
  return { ref: clipText(ref, CAPS.refMaxChars), hints: selfCertifiedHints(el, elems), via: "rule" };
}

/** `host/path` 面拆成结构化 `{host, path}`（`/path` 形态 = 同源，host 留空）。 */
function wallOf(face: string): { host: string; path: string } {
  if (face.startsWith("/")) return { host: "", path: clipText(face, CAPS.wallPathMaxChars) };
  const slash = face.indexOf("/");
  return {
    host: clipText(slash < 0 ? face : face.slice(0, slash), CAPS.wallHostMaxChars),
    path: clipText(slash < 0 ? "" : face.slice(slash), CAPS.wallPathMaxChars),
  };
}

/**
 * 池签名（去重锚）：`face + 有序池签名 + 可见交互计数`——**不是** URL 相等，也**不是**整页内容
 * 相等。事实边界：只改非交互文本（标题、正文文案）时池签名不变 ⇒ 仍然 `repeat:true`；交互元素
 * 换代（增删/标签/href/签名）或可见交互计数变化才翻新。`repeat` 只回答"与本会话**上一次成功的**
 * explore 相比"：新会话没有可比基线、失败后重探（签名被清空）恒 `false`。
 */
function digestOf(
  url: string, entries: ReadonlyArray<readonly [string, Elem]>, visibleInteractive: number,
): string {
  const sig = entries.map(([, el]) => esig(el).join("\u0001")).join("\u0000");
  return sha256(`${matchFace(url)}\u0000${sig}\u0000${String(visibleInteractive)}`).slice(0, CAPS.digestMaxChars);
}

/** 下一步建议（≤3 条 × 有界字符）：只说**本页可执行**的事，不推荐不存在的旋钮。 */
function nextLines(a: {
  repeat: boolean;
  wall: { host: string; path: string } | null;
  poolSize: number;
  suggested: { ref: string; hints: string[]; via: "rule" } | null;
  finalSignalHeld: boolean | null;
}): string[] {
  const out: string[] = [];
  if (a.repeat) out.push("页面与池自上次探查未变——`drive` 去动作，或 `act` 去滚动/导航");
  if (a.wall !== null) {
    out.push("这是账号墙（登录/SSO 页）：`drive` 可走 consult 请求批准，或在 app/CLI 侧声明"
      + " account.allow_login_wall=true（CLI 为 --allow-login-wall）；explore 永不动作");
  }
  if (a.poolSize === 0) {
    out.push("池为 0：页面可能仍在渲染，或传输层失败（见 attention）——稍后重探，或直接 `drive` 让引擎等页面就绪");
  }
  if (a.suggested !== null && a.suggested.hints.length > 0) {
    out.push(`零票规则档会选 ${a.suggested.ref}：把首条 hint 照抄进 act.target，或 drive_command{cmd:"resume",hint}`);
  }
  if (a.finalSignalHeld === true) {
    out.push("声明的结束态信号此刻成立——用 drive_command{cmd:\"finish\",signal} 或 *_run 验收；explore 永不裁决完成");
  }
  if (out.length === 0) {
    out.push("`drive` 带一行 goal 在本页起步——引擎在一次调用内完成选点、动作与校验");
  }
  return out.slice(0, CAPS.nextMaxItems).map((line) => clipText(line, CAPS.nextMaxChars));
}

/**
 * 一次只读测量（`explore` 的全部实现；调用方只接线，不加工）。
 *
 * 顺序有讲究：形状校验 → 取页 → 信封/导航判定 → 抽池 → 一次性只读读数。校验在取页之前，
 * 所以坏参数零浏览器成本；信封判定在抽池之前，所以走出 hosts 的页面不会被当成"页面没控件"。
 */
export async function exploreRequest(
  req: Record<string, unknown>, deps: ExploreDeps,
): Promise<Record<string, unknown>> {
  const invalid = exploreProblem(req);
  if (invalid !== null) return { ok: false, code: "config_error", reason: invalid };
  const goal = typeof req["goal"] === "string" ? req["goal"] : "";
  const page = await deps.page();
  const url = urlOf(page);
  // 信封/导航失败复用驾驶面的同一个判定（Chrome 错误页先还原原文再按引擎既有码归类）。
  const gate = await envelopeStopOf(page, url, deps.hosts);
  if (gate !== null) {
    return {
      ok: false, code: gate.stop,
      reason: gate.reason ?? (gate.stop === "host_not_allowed"
        ? `the current page ${clipText(url, CAPS.urlMaxChars)} is outside the declared hosts envelope`
        : "the current page is not usable (the navigation did not produce a document)"),
    };
  }
  const { elems } = await deps.pool();
  const entries = Object.entries(elems);
  const size = entries.length;
  const audit = await windowAudit(page, size, 10);
  const classes = classifyPool(elems, url);
  const rows = entries.slice(0, CAPS.candidatesMaxItems)
    .map(([ref, el]) => candidateRow(ref, el, elems, classes, url));
  const pageRoute = pageRouteOf(url);
  const wall = pageRoute === "account-wall" ? wallOf(matchFace(url)) : null;
  const suggested = suggestedEntry(goal, elems, classes);
  const framesExcluded = frameExclusionsOf(page, deps.hosts)
    .map((frame) => ({ origin: clipText(frame.origin, CAPS.frameExcludedOriginMaxChars), index: frame.index }));
  const held = declaredSignal(deps.finalSignal)
    ? await finalSignalHeldImpl(deps.finalSignal, deps.page, deps.hosts)
    : null;
  const digest = digestOf(url, entries, audit.visible_interactive);
  const repeat = deps.previousDigest !== undefined && deps.previousDigest !== null
    && deps.previousDigest === digest;
  // 帧失败是**证据增强**：读不到就缺 attention 键，绝不把一次测量变成崩溃。
  let failures: readonly FrameFailure[] = [];
  try { failures = typeof deps.frameFailures === "function" ? deps.frameFailures() : []; } catch { /* 缺键 */ }
  return {
    ok: true,
    url: clipText(url, CAPS.urlMaxChars),
    page_route: pageRoute,
    ...(wall === null ? {} : { wall }),
    pool: poolBlock(size, audit),
    candidates: rows,
    candidates_total: size,
    truncated: size > rows.length,
    suggested,
    ...(framesExcluded.length === 0 ? {} : { frames_excluded: framesExcluded }),
    ...(held === null ? {} : { final_signal_held: held }),
    repeat,
    digest,
    next: nextLines({ repeat, wall, poolSize: size, suggested, finalSignalHeld: held }),
    ...(failures.length === 0 ? {} : {
      attention: { kind: transportAttentionKind([...failures], "extract"), frame_failures: [...failures] },
    }),
  };
}
