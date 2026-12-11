/**
 * **三类入口，一个引擎。** 这个文件是无参 `learn`（人）与一次调用（外层 Agent）背后的同一件事：
 * 让流程从"写出来"变成**跑出来**。
 *
 *   人：      npm run learn                       # 连上你正开着的浏览器；你做一遍，或我按 goal 跑一遍
 *   Agent：   npm run agent -- --goal "…" --url <页面> --json   # 一次调用，返回结构化结果 + 验收候选
 *
 * 设计原则（都来自使用者反馈，不是我的偏好）：
 *   1. **零必填参数**：URL 从当前标签页取、目标默认用页面标题、id 从域名+标题生成、输出默认临时目录；
 *   2. **能推导的不问**：完成信号由"动作前 / 动作后"两个状态**归纳**出来（`induceSignals`），
 *      而不是让人写 `--verify 'url_contains=…'`；不变量由结束态归纳（`apps:induce` 的口径）；
 *   3. **不能推导的只让人确认**：每一步给一行"做了什么 → 归纳出的信号"，回一个 y/n，不用学信号语法；
 *   4. **落盘门槛是"零前向回放"**：写文件前用规则模式重跑一遍，要求**0 次模型调用**且通过——
 *      这样"方便"不会换来"不可复现"；回放不过 → 不写文件 + 报 exit 1。
 *      回放走 **walk 单会话**语义（`runScriptApp` 的既有 walk 旗标，A6）：验证的是这段录制
 *      在**一个连续会话**里能否走通——同 URL 后继步（弹层/SPA 型流程）不被 formal 的每步
 *      重导航关掉状态；formal 语义分叉零改动，walk 只进回放、不写进生成的应用。
 *
 * 边界（诚实写在这里）：`when`/`retries` 目前**不录制**（跳过与重试是运行时策略，不是演示出来的东西）；
 * 只录"点一下"和"填一个值"两类动作（其余形状要等动作模型扩展）。
 */
import crypto from "node:crypto";
import { isParseUsageError, stripArgSeparators, usageErrorLine } from "../src/support/cli-args.ts";
import { parseSlots } from "../src/cli/args.ts";
import { applyConfiguredEnv } from "../src/support/apply-config-env.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { validatePack, type AppPack } from "../src/app/app-pack.ts";
import { ensureDir, userAppsDir } from "../src/support/amberflow-home.ts";
import { runApp, runScriptApp, startUrl } from "../src/app/app-runner.ts";
import { browserSession } from "../src/engine/executor.ts";
import { extractElements } from "../src/app/candidate-scan.ts";
import { hintMatch } from "../src/engine/rules.ts";
import { installLayaRuntime, scriptedAgent, scriptedRuntime } from "../src/model/model.ts";
import { captureStateView, induceSignals } from "../src/flow/signal-induction.ts";
import { evalSignalOnState, type SignalSpec, type StateView } from "../src/engine/signals.ts";
// S2：录制前后各等一次页面静默（复用引擎同一份 settle；页面不可读时回退现状）。
import { settle, type SettlePage } from "../src/engine/settle.ts";
import { installNativeSnapshot } from "../src/engine/page-transport.ts";
import { packToFlowSource } from "../src/app/app-meta.ts";
import { loadScriptApp } from "../src/app/app-script.ts";

export const REPO = path.resolve(import.meta.dirname, "..");

/* ------------------------------------------------------------------ 录制 */

export interface RecordedAction {
  op: "click" | "type";
  /** 稳定句柄：`[data-test=x]` / `#id` / `[name=x]`（波动量一律不录）。 */
  hint: string;
  /** `type` 的值；敏感字段只记形状，不记明文。 */
  value?: string;
  label?: string;
  secret?: boolean;
}

/** 页面里注入的录制器：点一下、填一个值，都按**稳定句柄**记下来，录不到就明说。 */
export const RECORDER_JS = `(() => {
  if (window.__learnInstalled) return; window.__learnInstalled = true;
  window.__learn = [];
  const stable = (el) => {
    if (!el || el.nodeType !== 1) return null;
    const dt = el.getAttribute && el.getAttribute("data-test");
    if (dt) return "[data-test=" + dt + "]";
    if (el.id) return "#" + el.id;
    const nm = el.getAttribute && el.getAttribute("name");
    if (nm) return el.tagName.toLowerCase() + "[name=" + nm + "]";
    return null;
  };
  const label = (el) => (el && (el.getAttribute("aria-label") || el.innerText || el.value || el.tagName) || "").toString().trim().slice(0, 80);
  document.addEventListener("click", (e) => {
    const el = e.target.closest && e.target.closest("a,button,input,select,textarea,[data-test],[role=button]");
    const h = stable(el);
    window.__learn.push(h
      ? { op: "click", hint: h, label: label(el) }
      : { op: "skip", why: "点击的元素没有稳定句柄（data-test / id / name）", label: label(el) });
  }, true);
  document.addEventListener("change", (e) => {
    const el = e.target;
    if (!el || !("value" in el)) return;
    const h = stable(el);
    const type = (el.getAttribute && el.getAttribute("type")) || "";
    const secret = type === "password" || type === "file";
    if (!h) { window.__learn.push({ op: "skip", why: "输入框没有稳定句柄", label: label(el) }); return; }
    window.__learn.push({ op: "type", hint: h, value: secret ? "" : String(el.value), label: label(el), secret });
  }, true);
})()`;

interface PageLike {
  addInitScript(s: string): Promise<void>;
  evaluate(fn: unknown, arg?: unknown): Promise<unknown>;
  url(): string;
  title(): Promise<string>;
  goto(u: string, o?: unknown): Promise<unknown>;
  close(): Promise<void>;
}

/** Playwright 的 `page.url` 在不同类型定义里既可能是方法也可能是属性——两种都认。 */
export function pageUrl(page: unknown): string {
  const u = (page as { url?: unknown }).url;
  return typeof u === "function" ? String((u as () => string).call(page)) : String(u ?? "");
}

export async function startRecorder(page: unknown): Promise<void> {
  const p = page as unknown as PageLike;
  await p.addInitScript(RECORDER_JS);          // 跨导航仍然有效
  await p.evaluate(RECORDER_JS);
}

export async function readRecorded(page: unknown): Promise<Array<Record<string, unknown>>> {
  return (await (page as unknown as PageLike).evaluate("window.__learn || []")) as Array<Record<string, unknown>>;
}

/** 录下来的一串动作里，可执行的部分（`skip` 单独报出来，不静默丢）。 */
export function executableActions(bag: Array<Record<string, unknown>>): {
  actions: RecordedAction[]; skipped: string[];
} {
  const actions: RecordedAction[] = [];
  const skipped: string[] = [];
  for (const a of bag) {
    if (a["op"] === "skip") { skipped.push(String(a["why"] ?? "unrecordable")); continue; }
    const hint = String(a["hint"] ?? "");
    if (!hint) { skipped.push("空句柄"); continue; }
    actions.push({
      op: a["op"] === "type" ? "type" : "click", hint,
      ...(a["value"] === undefined ? {} : { value: String(a["value"]) }),
      ...(a["label"] === undefined ? {} : { label: String(a["label"]) }),
      ...(a["secret"] === true ? { secret: true } : {}),
    });
  }
  return { actions, skipped };
}

/* ------------------------------------------------------- 值管道小工具（U2b） */

const SECRET_INPUT_TYPES = new Set(["password", "file", "hidden"]);

/** 录制/抽池时看到的元素身份（只用于推导槽位键与敏感形态，不落包）。 */
interface ObservedTarget {
  tag: string;
  input_type: string;
  name: string;
  id: string;
  data_test: string;
  label: string;
}

/** 槽位键：name > id > data-test > label；都要 ASCII 安全（JS 标识符风格，最长 40）。 */
function slotKeyOf(raw: string): string {
  const k = String(raw ?? "").trim().toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
  if (!k) return "";
  return /^[0-9]/.test(k) ? `v_${k}` : k;
}

/**
 * 从演示动作推导槽位键。优先**观察到的控件身份**（name 是表单语义上最稳的键），
 * 池里没解析到时退到 hint 的稳定形状；都不行返回空串（调用方给 `field_N` 兜底）。
 */
function slotKeyFor(hint: string, observed: ObservedTarget | null): string {
  const candidates: string[] = [];
  if (observed !== null) candidates.push(observed.name, observed.id, observed.data_test, observed.label);
  const id = /^#([^#.\s]+)$/.exec(hint.trim());
  if (id) candidates.push(id[1]!);
  const attr = /\[(?:name|id|data-test)=["']?([^"'\]]+)["']?\]/.exec(hint);
  if (attr) candidates.push(attr[1]!);
  for (const c of candidates) {
    const k = slotKeyOf(c);
    if (k) return k;
  }
  return "";
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * 只改信号里的**值/文本操作数**，绝不碰选择器：`css_text_equals`/`css_value_equals`/
 * `css_text_contains`/`css_exists_text` 的第 2 元是值，第 1 元是选择器（选择器里出现
 * 演示值也不能替换，否则 `#name` 会被写坏）；`url_contains` 是整段 URL。
 */
function mapSignalText(signal: unknown, fn: (text: string) => string): unknown {
  if (!isPlainObj(signal)) return signal;
  const out: Record<string, unknown> = {};
  for (const [op, payload] of Object.entries(signal)) {
    if (op === "all_of" || op === "any_of") {
      out[op] = Array.isArray(payload) ? payload.map((s) => mapSignalText(s, fn)) : payload;
    } else if (op === "not") {
      out[op] = mapSignalText(payload, fn);
    } else if (op === "url_contains") {
      out[op] = typeof payload === "string" ? fn(payload) : payload;
    } else if (Array.isArray(payload) && payload.length === 2
      && typeof payload[0] === "string" && typeof payload[1] === "string") {
      out[op] = [payload[0], fn(payload[1])];
    } else {
      out[op] = payload;
    }
  }
  return out;
}

/** 把信号值操作数里的演示值换成 `{slot}` 占位符（长值优先，避免子串互吃）。 */
function parameterizeSignal(
  signal: unknown, entries: Array<{ key: string; value: string }>,
): unknown {
  const usable = entries.filter((e) => e.value.length > 0)
    .sort((a, b) => b.value.length - a.value.length);
  if (!usable.length) return signal;
  return mapSignalText(signal, (text) => {
    let out = text;
    for (const e of usable) out = out.split(e.value).join(`{${e.key}}`);
    return out;
  });
}

/** 人读文本里的敏感值 → `***`（effect/why/desc 这类诊断面；信号值面用占位符）。 */
function redactText(text: string, secrets: string[]): string {
  let out = text;
  for (const v of secrets.filter((x) => x.length > 0).sort((a, b) => b.length - a.length)) {
    out = out.split(v).join("***");
  }
  return out;
}

/* ------------------------------------------------------------------ 学习 */

export interface LearnedStep {
  desc: string;
  start_url: string;
  target_hint: string;
  signal: SignalSpec;
  effect: string[];
  /** 归纳出的前 3 个候选（给"确认"界面用；`signal` 就是第一个）。 */
  alternatives: SignalSpec[];
  /**
   * `type` 步写入的槽位键：`packFromLearning` 把它写成
   * `value_binding: {from:"slot",key}`，演示值进 `meta.slots` 当默认值。
   */
  value_key?: string;
  /**
   * `type` 步的**非敏感**演示值（敏感值不落任何结构——见 `secret`）。
   * 信号里出现这个值时会被参数化成 `{key}`，运行时由槽位值替换。
   */
  value?: string;
  /** 敏感字段（password/file/hidden）：值不录制、不落盘，回放需要 `--slot`/`--slot-file`。 */
  secret?: boolean;
}

export interface Learning {
  url: string;
  goal: string;
  steps: LearnedStep[];
  /** 结束态不变量候选（区分性 + 稳定句柄；措辞仍要人过一眼）。 */
  invariants: Array<{ id: string; desc: string; signal: SignalSpec }>;
  effect: string[];
}

/** 仓库相对路径（执行器与包里都用这个口径）。
 * Windows 有两处会把纯字符串口径咬掉：① file URL 的路径是 "/E:/…"，盘符前多一个斜杠，
 * 不归一掉就永远匹配不上前缀、把机器绝对路径录进包（回放器 path.resolve 出 E:\E:\…，
 * 每一步都打不开页面）；② REPO 自己是反斜杠的。查询串照旧原样保留（冻结语料的口径）。 */
export function relUrl(u: string): string {
  const m = /^file:\/\/(.*)$/.exec(u);
  if (!m) return u;
  let p = m[1]!;
  if (/^\/[A-Za-z]:(\/|\\)/.test(p)) p = p.slice(1);
  const repo = REPO.split(path.sep).join("/");
  return p.startsWith(repo + "/") ? p.slice(repo.length + 1) : p;
}

export interface LearnIO {
  /** 问一句（非交互时返回默认值）。 */
  askYesNo(question: string, dflt: boolean): Promise<boolean>;
  out(line: string): void;
}

/** S4：录制回放用的最小定位面（Playwright Locator 的 click/fill 子集）。 */
interface PlaybackLocator {
  click(opts?: Record<string, unknown>): Promise<void>;
  fill(value: string, opts?: Record<string, unknown>): Promise<void>;
}
interface PlaybackFrame {
  locator(selector: string): PlaybackLocator;
}

const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** CSS 属性选择器里的字符串：转义反斜杠与双引号即可（hint 句柄不会含控制字符）。 */
function attrLiteral(v: string): string {
  return String(v).replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
}

/**
 * S4 hint 池投影：把录下来的 hint 用**引擎同一套语义**（`rules.hintMatch`）解析到当次池里的
 * 那个元素，再用抽取期盖的稳定句柄（`data-dshref`）或稳定属性定位——而不是把 hint 当原生
 * CSS selector 直接丢给 Playwright。两个观察面不可互推：`[data-test=x]` / `#id` / 裸词
 * 在 hint 语法里是池投影，在 DOM 里未必是合法/唯一的选择器。
 *
 * 回退链（解析失败不猜，保留旧行为作为兜底）：
 *   ① 抽池 → hintMatch → 元素句柄（data-dshref → data-test → id → name）；
 *   ② 池里没有（或抽池本身失败）⇒ 原生 selector（旧行为：`page.click(hint)`）。
 */
async function resolvePlaybackTarget(
  pg: unknown, hint: string,
): Promise<{
  click: () => Promise<void>; fill: (v: string) => Promise<void>; via: string;
  observed: ObservedTarget | null;
}> {
  const page = pg as unknown as PageLike & PlaybackFrame & {
    click(sel: string, o?: unknown): Promise<void>;
    fill(sel: string, value: string, o?: unknown): Promise<void>;
  };
  let elems: Awaited<ReturnType<typeof extractElements>> | null = null;
  try {
    elems = await extractElements(page as never, false);
  } catch {
    elems = null;   // 页面已导航/不可读：回退原生 selector，不因传感器失败改动作语义
  }
  if (elems !== null) {
    const ref = hintMatch(hint, elems);
    const el = ref === null ? undefined : elems[ref];
    if (el !== undefined) {
      // 与 executor._locatorFor 同一优先级：抽取期唯一句柄优先，其次稳定属性。
      const dsh = typeof el["dsh_ref"] === "string" ? String(el["dsh_ref"]) : "";
      const dt = typeof el["data_test"] === "string" ? String(el["data_test"]) : "";
      const id = typeof el["id"] === "string" ? String(el["id"]) : "";
      const nm = typeof el["name"] === "string" ? String(el["name"]) : "";
      const selector = dsh ? `[data-dshref="${attrLiteral(dsh)}"]`
        : dt ? `[data-test="${attrLiteral(dt)}"]`
        : id ? `[id="${attrLiteral(id)}"]`
        : nm ? `${String(el.tag ?? "").toLowerCase() || "*"}[name="${attrLiteral(nm)}"]`
        : "";
      if (selector) {
        const frames = (page as unknown as { frames?: PlaybackFrame[] | (() => PlaybackFrame[]) }).frames;
        const list = typeof frames === "function" ? frames.call(page) : frames;
        const scope = (Array.isArray(list) && list[Number(el["frame"] ?? 0)]) || page;
        const loc = scope.locator(selector);
        const observed: ObservedTarget = {
          tag: String(el["tag"] ?? "").toLowerCase(),
          input_type: typeof el["input_type"] === "string" ? String(el["input_type"]) : "",
          name: typeof el["name"] === "string" ? String(el["name"]) : "",
          id: typeof el["id"] === "string" ? String(el["id"]) : "",
          data_test: typeof el["data_test"] === "string" ? String(el["data_test"]) : "",
          label: typeof el["label"] === "string" ? String(el["label"]) : "",
        };
        return {
          click: () => loc.click({ timeout: 10_000 }),
          fill: (v) => loc.fill(v, { timeout: 10_000 }),
          via: `pool:${selector}`,
          observed,
        };
      }
    }
  }
  return {
    click: () => page.click(hint, { timeout: 10_000 }),
    fill: (v) => page.fill(hint, v, { timeout: 10_000 }),
    via: "native-selector",
    observed: null,
  };
}

/**
 * 池解析失败（回退原生 selector）时的**兜底观测**：至少把 input type 读出来——敏感字段
 * 的判定不能依赖抽池成功，否则一个抽不到的 password 输入框会被当成普通文本把明文录下来。
 * hint 不是合法 selector 时返回 null（宁可后续按非敏感处理，也不猜）。
 */
async function observeInputFallback(pg: unknown, hint: string): Promise<ObservedTarget | null> {
  try {
    const raw = await (pg as { evaluate(fn: unknown, arg?: unknown): Promise<unknown> }).evaluate(
      (sel: string) => {
        // 这段函数在浏览器里执行（repo 的 tsconfig 不含 DOM lib，故用 globalThis 取 document）。
        const doc = (globalThis as unknown as {
          document?: { querySelector(s: string): unknown };
        }).document;
        if (!doc) return null;
        let el: unknown = null;
        try { el = doc.querySelector(sel); } catch { return null; }
        if (!el) return null;
        const node = el as { tagName: string; getAttribute(n: string): string | null };
        const attr = (name: string): string => node.getAttribute(name) || "";
        return {
          tag: node.tagName.toLowerCase(),
          input_type: attr("type"),
          name: attr("name"),
          id: attr("id"),
          data_test: attr("data-test"),
          label: attr("aria-label") || "",
        };
      },
      hint,
    );
    if (typeof raw !== "object" || raw === null) return null;
    const r = raw as Record<string, unknown>;
    return {
      tag: String(r["tag"] ?? ""), input_type: String(r["input_type"] ?? "").toLowerCase(),
      name: String(r["name"] ?? ""), id: String(r["id"] ?? ""),
      data_test: String(r["data_test"] ?? ""), label: String(r["label"] ?? ""),
    };
  } catch {
    return null;
  }
}

/** 导航竞态的可重试错误：执行上下文被导航销毁 / 帧被卸载（learn 录导航型点击的已知失败面）。 */
function isNavigationRace(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Execution context was destroyed|Cannot find context|Target page, context or browser has been closed|frame was detached|Element is not attached|detached from DOM/i.test(msg);
}

/**
 * **核心**：把一串动作跑一遍并逐步归纳信号。
 * `page` 已经停在起点；每个动作前/后各抓一份状态视图，`induceSignals` 从中挑完成信号。
 */
export async function learnFromActions(
  page: unknown,
  actions: RecordedAction[],
  io: LearnIO,
  opts: { slots?: Record<string, string> } = {},
): Promise<Learning> {
  /** U2b：`--slot`/`--slot-file` 的袋——**演示动作按它回放**（key 命中 type 步时覆盖脚本值），
   * 生成应用的 `meta.slots` 默认值也用它。敏感字段的值只从这里来，绝不从 `--script` 的明文来。 */
  const providedSlots = opts.slots ?? {};
  const pg = page as unknown as PageLike & {
    click(sel: string, o?: unknown): Promise<void>;
    fill(sel: string, value: string, o?: unknown): Promise<void>;
    waitForTimeout(ms: number): Promise<void>;
    waitForLoadState?(state?: string, o?: unknown): Promise<void>;
  };
  const startUrl0 = pageUrl(pg);
  /**
   * S4：动作后等的导航落地（`domcontentloaded`）。录导航型点击时，点击返回时新文档可能还在
   * 加载，紧接着的 `captureStateView` 会撞上 "Execution context was destroyed"。
   * 失败忽略：页面可能永不触发该事件，动作已经发生，不能让等待变成本地失败。
   */
  const waitLoad = async (): Promise<void> => {
    if (typeof pg.waitForLoadState !== "function") return;
    try {
      await pg.waitForLoadState("domcontentloaded", { timeout: 10_000 });
    } catch {
      /* the page may never fire it; the action already happened */
    }
  };
  /**
   * S4：`captureStateView` 失败时等一拍重试一次（第二次仍失败才如实抛）。
   *
   * U2a：**单步现场与 `--script` 回放两条路径的 before/after 都走这一个调用**——witness
   * 节点带 `visible`（两态都存在、只翻转 display 的面板/弹层因此能归纳出 `css_visible_exists`）
   * 与输入值（`type`/`fill` 之后优先 `css_value_equals`）。只加观测字段：learn 的落盘格式与
   * 成功判定不变，录下来的字面值回放进生成应用仍由值管道（U2b）负责。
   */
  const captureWithRetry = async (label: string): Promise<StateView> => {
    try {
      return await captureStateView(pg as never);
    } catch (first) {
      await sleepMs(300);
      await waitLoad();
      try {
        return await captureStateView(pg as never);
      } catch (second) {
        const msg = second instanceof Error ? second.message : String(second);
        const firstMsg = first instanceof Error ? first.message : String(first);
        throw new Error(`${label}：抓取页面状态失败（重试一次仍失败）：${msg}`
          + (firstMsg === msg ? "" : `（首次：${firstMsg}）`));
      }
    }
  };
  const startState = await captureWithRetry("起点");
  const steps: LearnedStep[] = [];
  /** 已用槽位键 → 演示值（同名字段重复出现且值相同就复用，不同则加后缀）。 */
  const usedKeys = new Map<string, string>();
  /** 本次录制里出现过的敏感值（后续步骤的信号/诊断也要按它清洗，不能只管自己那一步）。 */
  const secretEntries: Array<{ key: string; value: string }> = [];
  /**
   * S2：捕获前等页面静默（复用 `settle`）。录制工具的页面早已加载完，这里通常是 0 等待；
   * 动作后的异步渲染（菜单/局部刷新）则由它兜住。页面 evaluate 失败时静默回退现状。
   */
  const settleBeforeCapture = async (): Promise<void> => {
    try {
      await settle(pg as unknown as SettlePage);
    } catch {
      // 回退现状：录制不因传感器失败而中断
    }
  };

  for (const [i, action] of actions.entries()) {
    await settleBeforeCapture();
    const before = await captureWithRetry(`第 ${i + 1} 步动作前`);
    const beforeUrl = pageUrl(pg);
    // S4：动作经**池投影**定位（与引擎同一 hint 语义）；解析不到再回退原生 selector。
    const target = await resolvePlaybackTarget(pg, action.hint);
    // U2b：`type` 动作的值 + 槽位键（值只来自声明：--slot/--slot-file 覆盖，其次 --script 的
    // 非敏感值；敏感字段的值**只**认 --slot/--slot-file，脚本里的明文不参与回放）。
    let valueKey = "";
    let typeValue = "";
    let secret = false;
    if (action.op === "type") {
      const observed = target.observed ?? await observeInputFallback(pg, action.hint);
      const baseKey = slotKeyFor(action.hint, observed) || `field_${i + 1}`;
      secret = action.secret === true
        || (observed !== null && SECRET_INPUT_TYPES.has(observed.input_type));
      const provided = Object.prototype.hasOwnProperty.call(providedSlots, baseKey)
        ? providedSlots[baseKey]! : undefined;
      if (secret && (provided === undefined || provided === "")) {
        throw new Error(`第 ${i + 1} 步（type ${action.hint}）是敏感字段`
          + `（${observed?.input_type || "password/file/hidden"}）：值按纪律不录制、不落盘，`
          + `回放需要你提供值——用 --slot-file <json>（推荐，值不进 argv）或 --slot ${baseKey}=…。`);
      }
      typeValue = secret ? provided! : (provided ?? action.value ?? "");
      if (secret && typeValue.length > 0) {
        secretEntries.push({ key: baseKey, value: typeValue });
      }
      valueKey = baseKey;
      const previous = usedKeys.get(valueKey);
      if (previous !== undefined && previous !== typeValue) {
        let n = 2;
        while (usedKeys.has(`${baseKey}_${n}`)) n++;
        valueKey = `${baseKey}_${n}`;
      }
      usedKeys.set(valueKey, typeValue);
    }
    const runAction = async (t: typeof target): Promise<void> => {
      if (action.op === "click") await t.click();
      else await t.fill(typeValue);
    };
    try {
      await runAction(target);
    } catch (first) {
      // 导航竞态：点击已触发导航、执行上下文被销毁 ⇒ 等新文档落地后重定位并重试一次。
      if (!isNavigationRace(first)) {
        throw new Error(`第 ${i + 1} 步（${action.op} ${action.hint}）执行失败：${first instanceof Error ? first.message : String(first)}`);
      }
      await waitLoad();
      await sleepMs(200);
      const retry = await resolvePlaybackTarget(pg, action.hint);
      try {
        await runAction(retry);
      } catch (second) {
        throw new Error(`第 ${i + 1} 步（${action.op} ${action.hint}）执行失败（导航竞态重试一次仍失败）：`
          + `${second instanceof Error ? second.message : String(second)}`);
      }
    }
    // S4：动作后等导航落地（失败忽略），再让页面把非导航反应做完（菜单/局部刷新）。
    await waitLoad();
    await pg.waitForTimeout(300);
    await settleBeforeCapture();                       // S2：再等页面静默（有界；不含 300ms 的兼容等待）
    const after = await captureWithRetry(`第 ${i + 1} 步动作后`);
    const ind = induceSignals(before, after, { max: 3 });
    // 稳定句柄（data-test/id/name，stability ≥ 2）**或** URL 变化（`url_contains` 是我们五个算子里
    // 的一个；它的 stability 记 0 只表示"仅凭 URL"，不是"不可靠"）。
    const good = ind.candidates.filter((c) => c.stability >= 2 || c.kind === "url")
      .filter((c) => evalSignalOnState(c.signal, before) === false && evalSignalOnState(c.signal, after) === true);
    if (!good.length) {
      throw new Error(`第 ${i + 1} 步（${action.op} ${action.hint}）没有可判定的完成信号：`
        + `页面在这个动作前后没有稳定变化（${ind.effect.join("；") || "无变化"}）。`
        + "这一步要么什么都不做，要么变化只体现在波动量上——都不该写进流程。");
    }
    const desc = action.op === "click"
      ? `点击${action.label ? `「${action.label}」` : ""}`
      : `在${action.label ? `「${action.label}」` : "输入框"}填入一个值`;
    // 敏感值即使被页面回显也不进信号/诊断：信号值操作数写成 `{key}` 占位符（运行时由
    // 槽位值替换），人读文本一律 `***`。非敏感值的参数化在 packFromLearning 里统一做
    //（那时已知道全部演示值，跨步信号/不变量能一起替换）。
    const secretValues = secretEntries.map((e) => e.value);
    const signal = parameterizeSignal(good[0]!.signal, secretEntries) as SignalSpec;
    const alternatives = good.map((c) => parameterizeSignal(c.signal, secretEntries) as SignalSpec);
    const effect = ind.effect.map((e) => redactText(e, secretValues));
    const step: LearnedStep = {
      desc, start_url: relUrl(beforeUrl), target_hint: action.hint,
      signal, alternatives, effect,
      ...(action.op === "type" ? { value_key: valueKey } : {}),
      ...(secret ? { secret: true as const } : action.op === "type" ? { value: typeValue } : {}),
    };
    steps.push(step);
    io.out(`  ${i + 1}. ${desc} → ${JSON.stringify(step.signal)}`);
    io.out(`     （${effect.join("；") || "无变化"}）`);
  }

  // 结束态不变量：与"还没动手时"比，且必须落在稳定句柄上
  const end = await captureWithRetry("结束态");
  const ind = induceSignals(startState, end, { max: 8 });
  const kept = ind.candidates
    .filter((c) => c.stability >= 2 || c.kind === "url")
    .filter((c) => evalSignalOnState(c.signal, startState) === false && evalSignalOnState(c.signal, end) === true);
  // 去重：① URL 候选只留**最短**的（`/cart.html`、`/shop/cart.html`、`/checkout/cart.html`
  // 说的是同一件事，短的那个还是判别力最强的）；② 同一选择器的只剩一条。
  const urls = kept.filter((c) => c.kind === "url")
    .map((c) => String((c.signal as { url_contains?: string }).url_contains ?? ""))
    .filter(Boolean).sort((a, b) => a.length - b.length);
  const shortestUrl = urls[0];
  const seen = new Set<string>();
  const invariants = kept
    .filter((c) => {
      if (c.kind === "url") return String((c.signal as { url_contains?: string }).url_contains ?? "") === shortestUrl;
      const sel = JSON.stringify(c.signal);
      if (seen.has(sel)) return false;
      seen.add(sel);
      return true;
    })
    .slice(0, 3)
    .map((c) => {
      const secretValues = secretEntries.map((e) => e.value);
      const signal = parameterizeSignal(c.signal, secretEntries) as SignalSpec;
      const key = JSON.stringify(signal).replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40).toLowerCase();
      return {
        id: `learned-${key}`, desc: `（录制：跑完这条流程后必须成立）${redactText(c.why, secretValues)}`, signal,
      };
    });

  return {
    url: relUrl(startUrl0), goal: "", steps, invariants,
    effect: ind.effect.map((e) => redactText(e, secretEntries.map((x) => x.value))),
  };
}

/* ------------------------------------------------------------ 写成应用包 */

/**
 * 应用 id：**ASCII 安全**、稳定、不依赖时钟。
 *
 * `file://` 页面没有 hostname，中文目标也不适合当目录名——所以：主机名（或页面文件名）打头，
 * 目标只保留 ASCII 部分；如果目标一个 ASCII 字符都没有（纯中文），缀上目标的短哈希，
 * 这样两个不同的中文目标不会撞到同一个 id。
 */
export function slugOf(url: string, goal: string): string {
  let host = "";
  try {
    const u = new URL(url.includes("://") ? url : startUrl(url));
    host = u.hostname || path.basename(u.pathname).replace(/\.[a-z0-9]+$/i, "");
  } catch { host = ""; }
  const ascii = (t: string): string => t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const head = ascii(host) || "learned-flow";
  const tail = ascii(goal);
  if (tail) return `${head}-${tail}`.slice(0, 48);
  const short = crypto.createHash("sha256").update(goal || url).digest("hex").slice(0, 6);
  return `${head}-${short}`;
}

export function learningSha(l: Learning): string {
  const semantic = {
    url: l.url,
    steps: l.steps.map((s) => ({
      desc: s.desc, start_url: s.start_url, target_hint: s.target_hint, signal: s.signal,
    })),
  };
  return crypto.createHash("sha256").update(JSON.stringify(semantic)).digest("hex");
}

/** 学习结果 → 应用包（`journey` 是录下来的，`invariants` 是归纳出来的候选）。
 *
 * **U2b 值管道**：`type` 步的演示值不再丢——写成
 *   `value_binding: {from:"slot", key}` + `slots[key] = 演示值`（默认值），
 * 并把所有信号/不变量里出现的演示值参数化成 `{key}`（pack 面的槽位占位符；展开期按运行槽位
 * 替换，所以 `--slot name=Bob` 的 pack 回放也按 Bob 判）。敏感字段只写绑定与空串占位，
 * 值不进 `slots`/信号/notes/recorded_from（`LearnStep.secret`，见上）。
 */
export function packFromLearning(l: Learning, id: string): AppPack {
  const hosts = [...new Set(l.steps.map((s) => {
    try { return new URL(startUrl(s.start_url)).hostname; } catch { return ""; }
  }).filter((h) => h && h !== ""))];
  const slots: Record<string, unknown> = {};
  const secretSlots: string[] = [];
  const valueEntries: Array<{ key: string; value: string }> = [];
  for (const step of l.steps) {
    if (!step.value_key) continue;
    if (step.secret === true) {
      slots[step.value_key] = "";
      secretSlots.push(step.value_key);
    } else {
      const value = step.value ?? "";
      slots[step.value_key] = value;
      if (value.length > 0) valueEntries.push({ key: step.value_key, value });
    }
  }
  const parameterize = (signal: unknown): unknown => parameterizeSignal(signal, valueEntries);
  const notes = [
    "本文件由 `npm run learn` 从**一次真实演示**录制：`journey` 是录下来的，`invariants` 是结束态归纳出来的候选。",
    "`when` / `retries` 不录制（它们是运行时策略，不是演示出来的东西）；要加就手写这两项。",
    "回放不成立时会报 `recorded-flow drift`——那时重新演示一次，而不是改信号让它变绿。",
    ...l.steps.flatMap((s, i) => s.effect.length ? [`第 ${i + 1} 步观察到的变化：${s.effect.join("；")}`] : []),
  ];
  if (valueEntries.length > 0) {
    notes.push(`演示值已写成槽位绑定：${valueEntries.map((e) => JSON.stringify(e.key)).join(", ")}`
      + "（`meta.slots` 里的默认值就是演示值；运行时用 `--slot key=…` 覆盖，信号的 `{key}` 占位符会跟着替换）");
  }
  if (secretSlots.length > 0) {
    notes.push(`敏感槽位的值**不录制、不落盘**：${[...new Set(secretSlots)].map((k) => JSON.stringify(k)).join(", ")}`
      + " 在 `meta.slots` 里是空串占位，运行时用 `--slot-file <json>` 提供（`--slot` 会进进程参数/argv）。");
  }
  return {
    spec_version: 1,
    id,
    label: `录制的流程（${l.steps.length} 步，来自 ${l.url}）`,
    goal: l.goal || `在 ${l.url} 上完成演示的那条流程`,
    model: "english",
    max_subgoals: Math.max(4, l.steps.length + 2),
    hosts,
    slots,
    required_slots: [...new Set(secretSlots)],
    ...(secretSlots.length ? { secret_slots: [...new Set(secretSlots)] } : {}),
    sources: [],
    journey: l.steps.map((s) => ({
      desc: s.desc, start_url: s.start_url, target_hint: s.target_hint,
      signal: parameterize(s.signal),
      ...(s.value_key ? { value_binding: { from: "slot", key: s.value_key } } : {}),
    })),
    invariants: l.invariants.map((inv) => ({ ...inv, signal: parameterize(inv.signal) })),
    notes,
    recorded_from: { url: l.url, steps: l.steps.length, sha256: learningSha(l) },
  } as unknown as AppPack;
}

/* ------------------------------------------- 不变量：从**回放形状的运行**里归纳

  为什么不能从"人演示的那一次"里归纳：演示是**一个连续会话**（页面上会累积状态），而回放是
  **每个子目标重新导航**（执行器的既定语义，为的是"一步 = 一个确定性状态"）。两者结束态可以不同——
  实测过一次：演示里购物车角标走到 2，回放只走到 1，于是"角标=2"这条不变量在回放里不成立。
  结论：**演示只用来学动作；验收必须从将要被重复的那次运行里归纳**。 */

/** 只打开一个 URL、不做动作，抓一份状态（回放意义的"动手前"）。 */
async function captureFirstStep(pack: AppPack): Promise<StateView> {
  const first = (pack.journey ?? []).find((s) => (s as { source?: unknown }).source === undefined) as
    { start_url?: string } | undefined;
  const raw = first?.start_url;
  if (!raw) throw new Error("包里的旅程没有浏览器步，无法归纳结束态不变量");
  const session = await browserSession(true, (pack.device ?? null) as never);
  try {
    await (session.page as unknown as { goto(u: string, o?: unknown): Promise<unknown> })
      .goto(startUrl(raw), { waitUntil: "domcontentloaded", timeout: 30_000 });
    return await captureStateView(session.page as never);
  } finally {
    await session.close();
  }
}

/** 归纳结束态不变量：起点 = 只打开第一步，终点 = **回放形状运行**留下的状态。 */
export async function induceInvariantsFromRunner(
  pack: AppPack, outDir: string, slots: Record<string, string> = {},
): Promise<{ invariants: Array<{ id: string; desc: string; signal: SignalSpec }>; run: ReplayResult }> {
  const asked: string[] = [];
  installLayaRuntime(scriptedRuntime(scriptedAgent((key) => { asked.push(key); return { noul: 0.05 }; })));
  let end: StateView | undefined;
  let ok = false, completed = "", held = "0/0";
  try {
    const res = await runApp(pack, {
      verbose: false, sources: false, outDir, captureState: true,
      planPath: path.join(outDir, `${pack.id}-plan.json`),
      // U2b：槽位袋 = 包默认 + --slot/--slot-file（敏感值只在这里出现，绝不进包）。
      slots,
    });
    ok = res.ok; completed = res.completed; end = res.end_state;
    held = `${res.invariants.filter((i) => i.held).length}/${res.invariants.length}`;
  } finally {
    installLayaRuntime(null);
  }
  if (!end) throw new Error("回放形状的运行没有抓到结束状态（它可能没跑到浏览器步）");
  const start = await captureFirstStep(pack);
  const ind = induceSignals(start, end, { max: 8 });
  const kept = ind.candidates
    .filter((c) => c.stability >= 2 || c.kind === "url")
    .filter((c) => evalSignalOnState(c.signal, start) === false && evalSignalOnState(c.signal, end) === true);
  const urls = kept.filter((c) => c.kind === "url")
    .map((c) => String((c.signal as { url_contains?: string }).url_contains ?? "")).filter(Boolean)
    .sort((a, b) => a.length - b.length);
  const shortestUrl = urls[0];
  const seen = new Set<string>();
  const invariants = kept.filter((c) => {
    if (c.kind === "url") return String((c.signal as { url_contains?: string }).url_contains ?? "") === shortestUrl;
    const sig = JSON.stringify(c.signal);
    if (seen.has(sig)) return false;
    seen.add(sig);
    return true;
  }).slice(0, 3).map((c) => {
    // 不变量同样参数化：演示值 → `{slot}`（pack 展开期按运行槽位替换）；敏感值若被页面
    // 回显，也只以 `{slot}` 出现，人读 desc 里一律 `***`。
    const signal = parameterizeSignal(c.signal, bindingEntries(pack, slots)) as SignalSpec;
    const secretValues = secretValuesOf(pack, slots);
    const key = JSON.stringify(signal).replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40).toLowerCase();
    return { id: `learned-${key}`, desc: `（录制：跑完这条流程后必须成立）${redactText(c.why, secretValues)}`, signal };
  });
  return {
    invariants,
    run: { ok, forwards: asked.filter((k) => k === "act").length, asked, completed, invariants: held, failing: [] },
  };
}

/* ------------------------------------------------------- 零前向回放（落盘门槛） */

export interface ReplayResult {
  ok: boolean; forwards: number; asked: string[]; completed: string; invariants: string;
  /** 具体哪几条不变量在这一次运行里不成立（写回/剔除要精确到 id）。 */
  failing: string[];
  /** 脚本无法加载/运行时的原因（产物生成器自己的错误，不是“流程失败”）。 */
  error?: string;
}

/** 槽位键 → 演示值（只取**已声明且非敏感**的槽位；敏感值不在包里，只能从本次 --slot 袋取）。 */
function bindingEntries(pack: AppPack, slots: Record<string, string> = {}): Array<{ key: string; value: string }> {
  const secret = new Set((pack.secret_slots ?? []).map(String));
  const entries: Array<{ key: string; value: string }> = [];
  for (const step of pack.journey ?? []) {
    const vb = step["value_binding"];
    if (!isPlainObj(vb) || vb["from"] !== "slot" || typeof vb["key"] !== "string") continue;
    if (secret.has(vb["key"])) continue;
    const value = String((pack.slots ?? {})[vb["key"]] ?? "");
    if (value.length > 0) entries.push({ key: vb["key"], value });
  }
  for (const key of secret) {
    const value = String(slots[key] ?? "");
    if (value.length > 0) entries.push({ key, value });
  }
  return entries;
}

/** 本次运行里出现过的敏感值（只用于把诊断文本里的明文换成 `***`）。 */
function secretValuesOf(pack: AppPack, slots: Record<string, string> = {}): string[] {
  return (pack.secret_slots ?? []).map(String)
    .map((k) => String(slots[k] ?? "")).filter((v) => v.length > 0);
}

/** 用规则模式重跑一遍：**0 次模型调用**且通过，才算这份录制的流程可复现。 */
export async function replayCheck(
  pack: AppPack, outDir: string, slots: Record<string, string> = {},
): Promise<ReplayResult> {
  const asked: string[] = [];
  installLayaRuntime(scriptedRuntime(scriptedAgent((key) => { asked.push(key); return { noul: 0.05 }; })));
  try {
    const res = await runApp(pack, {
      verbose: false, sources: false, outDir, planPath: path.join(outDir, `${pack.id}-plan.json`),
      slots,
    });
    return {
      ok: res.ok, forwards: asked.filter((k) => k === "act").length, asked,
      completed: res.completed,
      invariants: `${res.invariants.filter((i) => i.held).length}/${res.invariants.length}`,
      failing: res.invariants.filter((i) => !i.held).map((i) => String(i.id)),
    };
  } finally {
    installLayaRuntime(null);
  }
}

/** 生成的 flow 脚本的落盘门槛：零前向 replay 必须通过。
 * 回放走 **walk 单会话**语义（`ScriptRunOptions.walk`——`amber run --walk` 的同一条 plumbing，
 * A6 已有）：它验证的是"这段录制在**一个连续会话**里能否走通"，属调试面——同 URL 后继步
 * （弹层/SPA 型流程）不被 formal 的每步重导航关掉上一步打开的状态；跨页显式 url 照常导航
 * （真导航流程不受影响）。pack 门（`replayCheck`，声明式路径）没有 walk 面、保持 formal——
 * 两条门的口径差异是**显式的**，最终判据落在脚本门上（main 的"最后一道门"）。
 * walk 只进回放：不写进生成的应用，也不改 formal/walk 的语义分叉（ctx.ts）。 */
export async function replayScriptCheck(
  source: string, outDir: string, slots: Record<string, string> = {},
): Promise<ReplayResult> {
  const dir = fs.mkdtempSync(path.join(outDir, "learn-script-"));
  const file = path.join(dir, "app.mjs");
  fs.writeFileSync(file, source, "utf-8");
  const asked: string[] = [];
  installLayaRuntime(scriptedRuntime(scriptedAgent((key) => { asked.push(key); return { noul: 0.05 }; })));
  try {
    const loaded = await loadScriptApp(file);
    const res = await runScriptApp(loaded, {
      verbose: false, sources: false,
      walk: true,   // 落盘回放 = walk 单会话（见上方函数注释）
      outDir: path.join(dir, "out"),
      planPath: path.join(dir, "plan.json"),
      // U2b：生成的脚本按值绑定读槽位；非敏感默认值在 meta.slots，敏感值只从 --slot 袋来。
      slots,
    });
    return {
      ok: res.ok,
      forwards: asked.filter((k) => k === "act").length,
      asked,
      completed: res.completed,
      invariants: `${res.invariants.filter((i) => i.held).length}/${res.invariants.length}`,
      failing: res.invariants.filter((i) => !i.held).map((i) => String(i.id)),
    };
  } catch (e) {
    return {
      ok: false, forwards: asked.filter((k) => k === "act").length, asked,
      completed: "", invariants: "0/0", failing: [],
      error: e instanceof Error ? e.message : String(e),
    };
  } finally {
    installLayaRuntime(null);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

/* ------------------------------------------------------------------ CLI */

const USAGE = `usage: learn [--url <页面>] [--goal "<一句话>"] [--id <应用名>] [--cdp <ws://…>]
             [--script <录好的动作.json>] [--slot k=v]… [--slot-file <json>]
             [--yes] [--json] [--apps-dir DIR] [--out DIR] [--headful]

  不做任何参数也能用：连上你正在用的浏览器，用当前页；目标回车即用页面标题。
  --script    用一串录好的动作代替人现场演示（CI/测试用；格式见 README）
  --slot      k=v，可重复；key 命中某个 type 动作时用它回放演示，并作为生成应用的
              meta.slots 默认值（非敏感）。敏感值请用 --slot-file（值不进 argv）。
  --slot-file 从 JSON 对象读槽位（敏感值的推荐入口；与 run 的 --slot-file 同格式）
  --yes       不再逐条确认（外层 Agent 用；等价于 npm run agent）
  --json      输出结构化结果（一次调用的形状）
  --apps-dir  应用落点；默认 $AMBERFLOW_HOME/apps（用户作用域，不写进 checkout）
退出码：0=已录制且零前向回放通过 ｜ 1=录了但回放不过（**不落盘**）｜ 2=用法/环境问题`;

/** id 的唯一出处（演示前后来回用，避免两处算法漂移）。 */
function id0(l: Learning, goal: string, explicit?: string): string {
  return explicit ?? slugOf(l.url, goal);
}

/**
 * 录制的**相邻两步共享同一起点 URL**（`start_url` 逐字相等；两值都过 `relUrl` 归一）
 * = 弹层/SPA 型流程的信号。formal 运行（`ctx.step` 声明了 url 就重导航的既定语义，
 * `src/app/ctx.ts`）会在每一步把上一步打开的页面状态关掉；这类流程要用 `--walk` 跑
 * （运行期旗标，**不写进生成的应用**——落盘输出会点名这条限制，不是自动改语义）。
 * 判定故意保持最简：相邻两条 `start_url` 字符串相等即算；query/hash 不同的两步不算
 * （formal 会导航到各自声明的 URL，与录制一致，不属于"同 URL 多步"）。
 */
function adjacentStepsShareUrl(steps: LearnedStep[]): boolean {
  return steps.some((s, i) => i > 0 && s.start_url === steps[i - 1]!.start_url);
}

async function connectPage(opts: {
  cdp?: string; url?: string; headless: boolean;
}): Promise<{ page: unknown; close: () => Promise<void>; attached: boolean; url: string; title: string }> {
  const pw = await import("playwright");
  if (opts.cdp) {
    const browser = await pw.chromium.connectOverCDP(opts.cdp);
    const ctx = browser.contexts()[0] ?? await browser.newContext();
    const page = ctx.pages()[0] ?? await ctx.newPage();
    // 挂载形态：文档已加载，快照只覆盖后续导航；当前文档由求值面自己的原生恢复兜底。
    await installNativeSnapshot(page);
    // 挂载模式**也认 `--url`**：给了就导航到那一页（实测过一次：不给会停在 about:blank，
    // 然后拿着用户给的选择器点不到东西，报出来的是"找不到元素"而不是"你其实在空白页"）。
    if (opts.url) {
      await (page as unknown as { goto(u: string, o?: unknown): Promise<unknown> })
        .goto(startUrl(opts.url), { waitUntil: "domcontentloaded", timeout: 30_000 });
    }
    return {
      page, attached: true,
      url: pageUrl(page),
      title: await page.title().catch(() => ""),
      // 挂上去的浏览器**不关**：只断开连接（别人的窗口里有别人的会话）
      close: async () => { await browser.close().catch(() => {}); },
    };
  }
  if (!opts.url) {
    // 新 `amber record` 在 TTY 下允许空白页起步：打开可见浏览器，让用户自己导航。
    // 回放仍必须给 --url / --cdp（否则不知道要回到哪一页），由 wrapper 在入口挡住。
    const session = await browserSession(opts.headless);
    const page = session.page;
    return {
      page, attached: false,
      url: pageUrl(page), title: await page.title().catch(() => ""),
      close: () => session.close(),
    };
  }
  const session = await browserSession(opts.headless);
  const page = session.page;
  await (page as unknown as { goto(u: string, o?: unknown): Promise<unknown> })
    .goto(startUrl(opts.url), { waitUntil: "domcontentloaded", timeout: 30_000 });
  return {
    page, attached: false,
    url: pageUrl(page), title: await page.title().catch(() => ""),
    close: () => session.close(),
  };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  // rc 文件坏 = 配置类用法错误：在任何腿出场之前逐行点名并 exit 2（src/support/rcfile.ts）。
  { const rc = applyConfiguredEnv(); if (rc.errors.length) { for (const e of rc.errors) console.error(e); return 2; } }
  let values;
  // 打错的参数 → 一行点名 + usage，绝不甩 parseArgs 的堆栈（src/support/cli-args.ts 的体例）。
  try {
    ({ values } = parseArgs({
    args: stripArgSeparators(argv),
    options: {
      url: { type: "string" }, goal: { type: "string" }, id: { type: "string" },
      cdp: { type: "string" }, script: { type: "string" }, yes: { type: "boolean" },
      json: { type: "boolean" }, "apps-dir": { type: "string" }, "pack-dir": { type: "string" }, out: { type: "string" },
      headful: { type: "boolean" }, quiet: { type: "boolean" }, help: { type: "boolean" },
      // U2b：演示值入口。`--slot` 会进 argv（敏感值用 --slot-file）。
      slot: { type: "string", multiple: true }, "slot-file": { type: "string" },
    },
  }));
  } catch (err) {
    if (!isParseUsageError(err)) throw err;
    console.error(usageErrorLine(err));
    console.error();
    console.error(USAGE);
    return 2;
  }
  if (values.help) { console.log(USAGE); return 0; }

  const interactive = Boolean(process.stdin.isTTY) && !values.yes;
  // `--json` 时 stdout 只能有一个对象；交互提示必须走 stderr。
  const promptOut = values.json ? process.stderr : process.stdout;
  const say = (l: string): void => { if (!values.json) console.log(l); };
  const io: LearnIO = {
    out: say,
    askYesNo: async (q, dflt) => {
      if (values.yes) return true;
      if (!process.stdin.isTTY) {
        throw new Error(`需要确认但没有终端：${q}（CI/Agent 请加 --yes）`);
      }
      const rl = await import("node:readline/promises");
      const r = rl.createInterface({ input: process.stdin, output: promptOut });
      try {
        const a = (await r.question(`${q} [${dflt ? "y" : "n"}] `)).trim().toLowerCase();
        return a === "" ? dflt : a.startsWith("y");
      } finally { r.close(); }
    },
  };

  const outDir = path.resolve(values.out ?? fs.mkdtempSync(path.join(os.tmpdir(), "learn-")));
  fs.mkdirSync(outDir, { recursive: true });

  // U2b：演示值入口。与 `run --slot/--slot-file` 同格式；`--slot-file` 覆盖同名 `--slot`
  // 时 warn（与 run 同一口径），敏感值只该走文件（不进 argv/进程列表）。
  let providedSlots: Record<string, string> = {};
  try {
    providedSlots = parseSlots(values.slot as string[] | undefined);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    console.error(USAGE);
    return 2;
  }
  if (values["slot-file"] !== undefined) {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(path.resolve(values["slot-file"]), "utf-8"));
    } catch (e) {
      console.error(`--slot-file 读不了或不是 JSON：${e instanceof Error ? e.message : String(e)}`);
      return 2;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      console.error("--slot-file 顶层必须是对象（槽位名 → 值）");
      return 2;
    }
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
        console.error(`--slot-file 的 ${JSON.stringify(key)} 必须是字符串/数字/布尔`);
        return 2;
      }
      if (key in providedSlots) console.error(`[warn] --slot-file 的 ${JSON.stringify(key)} 被 --slot 覆盖`);
      providedSlots[key] = String(value);
    }
  }

  let conn;
  try {
    conn = await connectPage({
      ...(values.cdp ? { cdp: values.cdp } : {}),
      ...(values.url ? { url: values.url } : {}),
      headless: !values.headful,
    });
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    console.error(USAGE);
    return 2;
  }

  try {
    say(`页面：${conn.url}${conn.attached ? "（连的是你正在用的浏览器，退出只断开不关闭）" : ""}`);
    const goal = values.goal ?? conn.title ?? "";
    if (!goal && !interactive) {
      console.error("没有目标：给 --goal，或在终端里跑（默认用页面标题）");
      return 2;
    }
    if (interactive && !values.goal) {
      const rl = await import("node:readline/promises");
      const r = rl.createInterface({ input: process.stdin, output: promptOut });
      try {
        const a = (await r.question(`你要做什么？（直接回车 = 「${conn.title}」）\n> `)).trim();
        if (a) values.goal = a;
      } finally { r.close(); }
    }
    const finalGoal = values.goal ?? conn.title ?? "完成演示的那条流程";

    // 动作来源：录好的脚本（Agent/CI）或人现场演示
    let recorded: RecordedAction[];
    let skipped: string[] = [];
    if (values.script) {
      const bag = JSON.parse(fs.readFileSync(path.resolve(values.script), "utf-8")) as Array<Record<string, unknown>>;
      ({ actions: recorded, skipped } = executableActions(bag));
    } else {
      if (!interactive) {
        console.error("没有动作来源：给 --script <录好的动作.json>，或在终端里现场演示给 learn 看");
        return 2;
      }
      await startRecorder(conn.page);
      say("");
      say("现在请你在页面上按正常方式把这件事做一遍（我只能录「点击」和「填值」两种动作，");
      say("元素没有 data-test / id / name 的话我会拒绝录制并告诉你）。做完回到这里按回车。");
      const rl = await import("node:readline/promises");
      const r = rl.createInterface({ input: process.stdin, output: promptOut });
      try { await r.question("做完按回车 > "); } finally { r.close(); }
      // 重新回到起点，按录下来的动作"正式"跑一遍并逐步抓状态
      const bag = await readRecorded(conn.page);
      ({ actions: recorded, skipped } = executableActions(bag));
      const back = await connectPage({
        ...(values.cdp ? { cdp: values.cdp } : {}),
        ...(values.url ? { url: values.url } : {}),
        headless: !values.headful,
      });
      await conn.close();
      conn = back;
      await (conn.page as unknown as { goto(u: string, o?: unknown): Promise<unknown> })
        .goto(startUrl(values.url ?? conn.url), { waitUntil: "domcontentloaded", timeout: 30_000 });
    }
    for (const s of skipped) say(`（跳过一条录不下来的动作：${s}）`);
    if (!recorded.length) {
      console.error("没有录到任何可执行动作——检查元素是否有 data-test / id / name 稳定句柄");
      return 2;
    }

    say("");
    say(`按 ${recorded.length} 个动作跑一遍（本地决策模型只在需要时兜底）：`);
    let learning: Learning;
    try {
      learning = await learnFromActions(conn.page, recorded, io, { slots: providedSlots });
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      return 1;
    }
    learning.goal = finalGoal;

    // U2b：--slot/--slot-file 的键必须真的命中某个 type 动作的槽位（写了没用 = 用法错误，
    // 与 run 的未知槽位同一纪律；否则用户以为覆盖了值，实际演示/生成都没用它）。
    const valueKeys = new Set(learning.steps.map((s) => s.value_key).filter((k): k is string => Boolean(k)));
    const unusedSlots = Object.keys(providedSlots).filter((k) => !valueKeys.has(k));
    if (unusedSlots.length > 0) {
      console.error(`--slot/--slot-file 的 ${unusedSlots.map((k) => JSON.stringify(k)).join(", ")} `
        + `没有匹配任何 type 动作的槽位（本次录到的槽位键：${[...valueKeys].join(", ") || "无"}）`);
      return 2;
    }
    // 敏感槽位必须真有值才可能回放：空串占位不是值（生成的 flow 会结构化 needs_value）。
    const missingSecrets = learning.steps
      .filter((s) => s.secret === true && s.value_key !== undefined && !providedSlots[s.value_key])
      .map((s) => s.value_key!);
    if (missingSecrets.length > 0) {
      console.error(`敏感槽位 ${missingSecrets.map((k) => JSON.stringify(k)).join(", ")} 没有值：`
        + `录制回放需要它——用 --slot-file <json>（推荐）或 --slot ${missingSecrets[0]}=…，再录一次。`);
      return 1;
    }

    // 不变量改从"回放形状的运行"归纳（演示只学动作）——见文件上方那段注释的实测理由
    const provisional = packFromLearning({ ...learning, invariants: [] }, id0(learning, finalGoal, values.id));
    const induced = await induceInvariantsFromRunner(provisional, outDir, providedSlots);
    learning.invariants = induced.invariants;

    // 人只做确认，不写信号语法
    if (learning.invariants.length) {
      say("");
      say("结束状态不变量候选（跑完这条流程后必须成立）：");
      const kept: typeof learning.invariants = [];
      for (const inv of learning.invariants) {
        const ok = await io.askYesNo(`  + ${inv.desc}\n    ${JSON.stringify(inv.signal)} —— 收下？`, true);
        if (ok) kept.push(inv);
      }
      learning.invariants = kept;
    }

    const id = id0(learning, finalGoal, values.id);
    const pack = packFromLearning(learning, id);
    const problems = validatePack(pack);
    if (problems.length) {
      console.error(`生成的包不合法（这是工具的 bug，不是你的输入）：\n  - ${problems.join("\n  - ")}`);
      return 1;
    }

    // **落盘门槛**：规则模式零前向回放必须通过。
    // 若某条不变量在**第二次运行**里不成立，说明它不可复现（第一次是归纳用的那次）——
    // 按"区分性 / 稳定句柄 / 复跑一致"三关，把它剔除并写进 notes，而不是留着或改信号。
    let replay = await replayCheck(pack, outDir, providedSlots);
    const dropped: string[] = [];
    const dropFailing = (failing: string[]): string[] => {
      const out: string[] = [];
      for (const fid of failing) {
        const idx = (pack.invariants ?? []).findIndex((i) => i.id === fid);
        if (idx < 0) continue;
        const inv = (pack.invariants as Array<{ id: string; signal: unknown }>)[idx]!;
        out.push(`${fid} ${JSON.stringify(inv.signal)}`);
        (pack.invariants as unknown[]).splice(idx, 1);
      }
      return out;
    };
    if (replay.failing.length) {
      const removed = dropFailing(replay.failing);
      dropped.push(...removed);
      if (removed.length) {
        say("");
        say(`复跑里不成立的候选不变量已剔除（不可复现，按三关纪律不该留在应用里）：`);
        for (const d of removed) say(`  - ${d}`);
        (pack.notes as string[]).push(
          `演示/归纳时出现过、但复跑不成立的候选（**故意不写进 invariants**，因为复现不了）：${removed.join("；")}`);
        replay = await replayCheck(pack, outDir, providedSlots);
      }
    }

    // 最后一道门必须落在**生成出来的 flow 脚本**上：pack 回放通过不等于脚本语义等价。
    let source = packToFlowSource(pack);
    let scriptReplay = await replayScriptCheck(source, outDir, providedSlots);
    if (!scriptReplay.ok && scriptReplay.failing.length) {
      const removed = dropFailing(scriptReplay.failing);
      dropped.push(...removed);
      if (removed.length) {
        say("");
        say(`生成脚本里不成立的不变量已剔除：`);
        for (const d of removed) say(`  - ${d}`);
        (pack.notes as string[]).push(
          `生成脚本复跑时出现过、但不成立的候选（故意不写进 invariants）：${removed.join("；")}`);
        source = packToFlowSource(pack);
        scriptReplay = await replayScriptCheck(source, outDir, providedSlots);
      }
    }
    const verified = scriptReplay.ok && scriptReplay.forwards === 0;
    // 结果里的槽位面：非敏感给默认值，敏感一律掩码（明文绝不进 stdout/证据目录）。
    const secretSlotNames = new Set((pack.secret_slots ?? []).map(String));
    const resultSlots: Record<string, string> = {};
    for (const [key, value] of Object.entries(pack.slots ?? {})) {
      resultSlots[key] = secretSlotNames.has(key) ? "***" : String(value);
    }
    const result = {
      app: id, url: learning.url, goal: finalGoal, steps: learning.steps.length,
      signals: learning.steps.map((s) => s.signal),
      slots: resultSlots,
      secret_slots: [...secretSlotNames],
      invariants: learning.invariants.map((i) => ({ id: i.id, signal: i.signal })),
      replay: {
        ok: scriptReplay.ok, forwards: scriptReplay.forwards,
        completed: scriptReplay.completed, invariants: scriptReplay.invariants,
        failing: scriptReplay.failing,
        ...(scriptReplay.error === undefined ? {} : { error: scriptReplay.error }),
      },
      verified,
      saved: false as boolean | string,
    };

    if (!verified) {
      console.error(`回放没通过（walk 单会话回放；${scriptReplay.completed}，不变量 ${scriptReplay.invariants}`
        + `${scriptReplay.failing.length ? `，不成立：${scriptReplay.failing.join(", ")}` : ""}`
        + `${scriptReplay.error ? `，错误：${scriptReplay.error}` : ""}，`
        + `模型调用 ${scriptReplay.forwards} 次）`
        + "：这次录制**没有落盘**——流程要么不稳定，要么某一步的信号不是真正判据。重新演示一次。");
      if (values.json) console.log(JSON.stringify({ ...result, status: "replay-failed" }, null, 2));
      return 1;
    }

    // 落点默认移出 checkout：应用是用户本地产物，录一次不该写进引擎的安装目录。
    const packDir = ensureDir(path.resolve(values["apps-dir"] ?? values["pack-dir"] ?? userAppsDir()));
    const dir = path.join(packDir, id);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "app.mjs");
    fs.writeFileSync(file, source);
    const rel = path.relative(REPO, file);
    result.saved = rel.startsWith("..") ? file : rel;   // 用户作用域的应用显示绝对路径，仓库内的保持相对

    if (values.json) {
      console.log(JSON.stringify({ ...result, status: "ok" }, null, 2));
    } else {
      say("");
      say(`✓ 已写 ${result.saved}`);
      say(`✓ 生成脚本的规则模式回放（walk 单会话回放）：**0 次模型调用**，${scriptReplay.completed} 完成，不变量 ${scriptReplay.invariants}`);
      say(`  跑它：npm run apps -- --app ${id} --no-sources`);
      // 相邻步同 URL（弹层/SPA 型流程）：formal 运行会重导航关掉会话状态——如实提示，
      // 不替用户决定（walk 是运行期旗标；formal 的既定语义零改动）。
      if (adjacentStepsShareUrl(learning.steps)) {
        say("  （含同 URL 多步：formal 运行会重导航，SPA 状态流程请加 --walk）");
      }
      say("  要加条件/重试就直接改 flow(ctx) 里的 JS；页面变了会报 recorded-flow drift，重新演示即可。");
    }
    return 0;
  } finally {
    await conn.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  // 不用 process.exit：stdout 被管道捕获时，它可能在 JSON 写完前截断流。
  process.exitCode = await main();
}
