/**
 * 页面传输层（L2 叶子；只依赖 L0 的页面形状类型）。
 *
 * 为什么存在：Playwright 页内工具脚本对**对象/数组**入参与返回值各过一遍序列化器，两条路都
 * 依赖页内的 `new Map()`（入参解析的 `refs`、返回序列化的 `visited`）。页面在自己的引导脚本里
 * 把 `window.Map` 换成只有 `put/get/keySet/size/remove/getMsg` 的实现时，入参解析直接 reject、
 * 返回序列化抛错后被吞成 `undefined`——池与观察面因此整片拿不到数据。字符串入参与字符串返回
 * 两条路都不碰这两个 Map，本模块因此**只走字符串**：
 *   - 入参：宿主 `JSON.stringify` 后作为唯一实参下发，页内 `JSON.parse`；
 *   - 出参：页内把 pass 结果序列化成信封字符串，宿主 `JSON.parse`；
 *   - pass 源码：宿主把「原生内建 prelude + pass 源码」拼成一个函数体交给 `evaluate`
 *     （与任何既有 pass 同一条函数声明通道，pass 常量本身一字不动）。
 *
 * 不变量：
 *   - **绝不回写 globalThis**：页内只取原生别名。页面自身代码依赖被换掉的内建，回写即破坏它；
 *   - **原生不可用即零动作**：拿不到可用的原生 `Map`/`Set`（缺 `set/get/has/delete/forEach`）
 *     就如实返回 `page_builtins_clobbered`，不执行 pass、不探测式降级；
 *   - **健康页零副作用**：页面自身内建可用时既不建 iframe 也不碰 DOM；
 *   - 本模块**永不抛**：失败一律结构化（`kind` 闭集），由调用方按既有语义处理。
 *
 * 行形状口径（与 Playwright 的结构化序列化不同，调用方按既有容错读）：
 *   `undefined` 属性消失、`undefined` 返回值 → `null`、非有限数 → `null`、`bigint` → 字符串、
 *   `Date` → ISO 字符串；循环引用与 DOM 句柄 → `unserializable`。
 */
import type { FrameLike, PageLike } from "../support/page-like.ts";

/* ------------------------------------------------------------------ 类型 */

/** 传输失败闭集：pass reject / 信封被吞 / 结果不可序列化 / 页内原生内建拿不到。 */
export type TransportFailureKind = "rejected" | "swallowed" | "unserializable" | "page_builtins_clobbered";

export interface TransportOk {
  ok: true;
  value: unknown;
}

export interface TransportFailure {
  ok: false;
  kind: TransportFailureKind;
  error_name?: string;
  message_head?: string;
  stack_head?: string;
}

export type TransportResult = TransportOk | TransportFailure;

/** page 或 frame（两者都只需要 `evaluate`；第三项是只暴露 `evaluate` 的最小结构面）。 */
export type TransportTarget = FrameLike | PageLike | { evaluate(fn: unknown, arg?: unknown): Promise<unknown> };

/** `probeBuiltins` 的结构化读数（永不抛）。 */
export interface BuiltinProbe {
  /** 探测本身是否成功；false = 拿不到可判定的原生 `Function.prototype.toString`。 */
  ok: boolean;
  /** 被换成非原生实现的内建名（空 = 全部原生）。 */
  clobbered: string[];
  /** 原生来源：`snapshot`（init script 快照）/ `global`（页面自身）/ `none`（都拿不到）。 */
  source: "snapshot" | "global" | "none";
  reason?: string;
}

/* ------------------------------------------------------------------ 常量 */

/** 信封里 name/message/head 的上界（页内先裁、宿主再裁一次，防页内实现不守界）。 */
const HEAD_MAX = 400;
/** `arg === undefined` 的线上标记：JSON 没有 undefined，页内据此还原「没有实参」。 */
const UNDEFINED_ARG = "__AF_UNDEFINED__";
const PASS_SLOT = "/*__AF_PASS_SOURCE__*/";
const ARG_SLOT = "/*__AF_UNDEFINED_ARG__*/";

/** 页内信封里的两个保留 name（宿主据此分流 `kind`）。 */
const NAME_CLOBBERED = "PageBuiltinsClobbered";
const NAME_UNSERIALIZABLE = "ResultUnserializable";

/* ------------------------------------------------------------------ 页内 wrapper */

/**
 * 页内函数体模板。两个占位符由宿主用**函数式** `replace` 注入（pass 源码里可能含 `$&` 之类
 * 的替换模式，字符串替换会把它吃掉）。
 *
 * prelude 只在 wrapper 作用域内取原生别名；解析顺序 = init script 快照 → 页面自身 → 同源
 * iframe 的 `contentWindow`（文档已加载、快照装不上的附着形态）。后两档之间**先验可用性**，
 * 页面自身可用时绝不建 iframe——否则每次求值都会给 DOM 添一次突变，稳定门与页面观察都被
 * 自己的插桩弄脏。
 */
const WRAPPER_JS = String.raw`
const __afUsable = (N) => {
  try {
    if (N === null || N === undefined || (typeof N !== "object" && typeof N !== "function")) return false;
    const M = N.Map, S = N.Set;
    if (typeof M !== "function" || typeof S !== "function") return false;
    const m = new M();
    if (typeof m.set !== "function" || typeof m.get !== "function" || typeof m.has !== "function"
      || typeof m.delete !== "function" || typeof m.forEach !== "function") return false;
    const s = new S();
    if (typeof s.add !== "function" || typeof s.has !== "function" || typeof s.delete !== "function"
      || typeof s.forEach !== "function") return false;
    const J = N.JSON;
    if (J === null || typeof J !== "object" || typeof J.parse !== "function" || typeof J.stringify !== "function") return false;
    if (typeof N.Object !== "function" || N.Object.prototype === null || typeof N.Object.prototype !== "object") return false;
    if (typeof N.Function !== "function" || typeof N.Function.prototype.toString !== "function") return false;
    return true;
  } catch (e) { return false; }
};
const __afIframeNatives = () => {
  try {
    const g = globalThis;
    const doc = g.document;
    if (doc === null || doc === undefined || typeof doc.createElement !== "function") return null;
    const host = doc.body || doc.documentElement;
    if (host === null || host === undefined || typeof host.appendChild !== "function") return null;
    const fr = doc.createElement("iframe");
    fr.setAttribute("aria-hidden", "true");
    fr.style.display = "none";
    host.appendChild(fr);
    const w = fr.contentWindow;
    let out = null;
    if (w !== null && w !== undefined) {
      out = { Map: w.Map, Set: w.Set, WeakMap: w.WeakMap, WeakSet: w.WeakSet, Object: w.Object, Array: w.Array,
        JSON: w.JSON, Promise: w.Promise, Symbol: w.Symbol, Reflect: w.Reflect, Proxy: w.Proxy,
        Date: w.Date, RegExp: w.RegExp, Error: w.Error, Math: w.Math, String: w.String,
        Number: w.Number, Boolean: w.Boolean, Function: w.Function };
    }
    try { host.removeChild(fr); } catch (e) { try { fr.remove(); } catch (e2) { /* 已脱离 */ } }
    return out;
  } catch (e) { return null; }
};
const __afPickNatives = () => {
  let snap = null;
  try { snap = globalThis.__afNative; } catch (e) { snap = null; }
  if (__afUsable(snap)) return snap;
  if (__afUsable(globalThis)) return globalThis;
  return __afIframeNatives();
};
const __N = __afPickNatives();
if (!__afUsable(__N)) {
  return '{"ok":false,"e":{"name":"PageBuiltinsClobbered","message":"page replaced JS builtins and no usable native snapshot could be recovered","head":""}}';
}
const Map = __N.Map, Set = __N.Set, WeakMap = __N.WeakMap, WeakSet = __N.WeakSet;
const Object = __N.Object, Array = __N.Array, JSON = __N.JSON, Promise = __N.Promise;
const Symbol = __N.Symbol, Reflect = __N.Reflect, Proxy = __N.Proxy, Date = __N.Date;
const RegExp = __N.RegExp, Error = __N.Error, Math = __N.Math, String = __N.String;
const Number = __N.Number, Boolean = __N.Boolean, Function = __N.Function;
const __afObjToString = Object.prototype.toString;
const __afClip = (v) => {
  try {
    const t = typeof v === "string" ? v : String(v);
    return t.length > ${HEAD_MAX} ? t.slice(0, ${HEAD_MAX}) : t;
  } catch (e) { return ""; }
};
const __afErrName = (e) => {
  try { return (e !== null && typeof e === "object" && typeof e.name === "string") ? e.name : typeof e; }
  catch (x) { return "unknown"; }
};
const __afErrMessage = (e) => {
  try {
    if (e !== null && typeof e === "object" && typeof e.message === "string") return e.message;
    return String(e);
  } catch (x) { return "unknown"; }
};
const __afErrHead = (e) => {
  try { return (e !== null && typeof e === "object" && typeof e.stack === "string") ? e.stack : ""; }
  catch (x) { return ""; }
};
const __afEnvelope = (name, message, head) =>
  '{"ok":false,"e":' + JSON.stringify({ name: __afClip(name), message: __afClip(message), head: __afClip(head) }) + '}';
const __afReplacer = function (key, value) {
  if (typeof value === "bigint") return String(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value !== null && typeof value === "object") {
    const tag = __afObjToString.call(value);
    if (tag === "[object Window]" || tag === "[object Document]" || tag === "[object HTMLDocument]"
      || (typeof value.nodeType === "number" && typeof value.nodeName === "string")) {
      throw new Error("result carries a DOM handle");
    }
  }
  return value;
};
const __afPass = (${PASS_SLOT});
const __afFinish = (value) => {
  let text;
  try { text = JSON.stringify(value, __afReplacer); }
  catch (e) {
    return __afEnvelope("${NAME_UNSERIALIZABLE}", "result is not JSON-serializable: " + __afErrMessage(e), __afErrHead(e));
  }
  return '{"ok":true,"v":' + (text === undefined ? "null" : text) + '}';
};
let __afArg;
try { __afArg = argJson === ${ARG_SLOT} ? undefined : JSON.parse(argJson); }
catch (e) { return __afEnvelope(__afErrName(e), __afErrMessage(e), __afErrHead(e)); }
let __afValue;
try { __afValue = __afPass(__afArg); }
catch (e) { return __afEnvelope(__afErrName(e), __afErrMessage(e), __afErrHead(e)); }
if (__afValue !== null && (typeof __afValue === "object" || typeof __afValue === "function")
  && typeof __afValue.then === "function") {
  return Promise.resolve(__afValue).then(__afFinish,
    (e) => __afEnvelope(__afErrName(e), __afErrMessage(e), __afErrHead(e)));
}
return __afFinish(__afValue);
`;

const wrapperCache = new WeakMap<Function, (argJson: string) => unknown>();

/** 拼一个「prelude + pass 源码」的宿主函数；同一 pass 只拼一次。 */
function wrapperFor(pass: Function): (argJson: string) => unknown {
  const cached = wrapperCache.get(pass);
  if (cached !== undefined) return cached;
  const body = WRAPPER_JS.replace(PASS_SLOT, () => String(pass)).replace(ARG_SLOT, () => JSON.stringify(UNDEFINED_ARG));
  const fn = new Function("argJson", body) as (argJson: string) => unknown;
  wrapperCache.set(pass, fn);
  return fn;
}

function clipHead(text: string): string {
  return text.length > HEAD_MAX ? text.slice(0, HEAD_MAX) : text;
}

function failureOf(kind: TransportFailureKind, e: unknown): TransportFailure {
  const name = (e !== null && typeof e === "object" && typeof (e as { name?: unknown }).name === "string")
    ? (e as { name: string }).name : undefined;
  const message = (e !== null && typeof e === "object" && typeof (e as { message?: unknown }).message === "string")
    ? (e as { message: string }).message : String(e);
  const stack = (e !== null && typeof e === "object" && typeof (e as { stack?: unknown }).stack === "string")
    ? (e as { stack: string }).stack : undefined;
  return {
    ok: false, kind,
    ...(name === undefined ? {} : { error_name: clipHead(name) }),
    message_head: clipHead(message),
    ...(stack === undefined ? {} : { stack_head: clipHead(stack) }),
  };
}

/* ------------------------------------------------------------------ evaluateJson */

/**
 * 走 JSON 字符串通道执行一个页面 pass。
 *
 * `pass` 必须是可内联的函数（`String(pass)` 能被括号包成函数表达式）；`arg` 必须可 JSON 序列化
 * （循环引用/句柄在这里就判 `rejected`，不下发）。返回值恒为结构化结果，**不抛**。
 */
export async function evaluateJson(target: TransportTarget, pass: unknown, arg?: unknown): Promise<TransportResult> {
  if (typeof pass !== "function") {
    return { ok: false, kind: "rejected", error_name: "TypeError", message_head: "pass must be a function" };
  }
  const evaluate = (target as { evaluate?: unknown }).evaluate;
  if (typeof evaluate !== "function") {
    return { ok: false, kind: "rejected", error_name: "TypeError", message_head: "target has no evaluate()" };
  }
  let argJson: string;
  try {
    const encoded = arg === undefined ? UNDEFINED_ARG : JSON.stringify(arg);
    if (typeof encoded !== "string") {
      return { ok: false, kind: "rejected", error_name: "TypeError", message_head: "arg is not JSON-serializable" };
    }
    argJson = encoded;
  } catch (e) {
    return failureOf("rejected", e);
  }
  let raw: unknown;
  try {
    raw = await (evaluate as (fn: unknown, a?: unknown) => Promise<unknown>).call(target, wrapperFor(pass), argJson);
  } catch (e) {
    return failureOf("rejected", e);
  }
  // 信封恒为字符串：非字符串 = 页内返回被工具脚本吞掉，绝不当成"空结果"放过。
  if (typeof raw !== "string") {
    return { ok: false, kind: "swallowed", error_name: "TypeError", message_head: `transport returned ${typeof raw}, expected a string envelope` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { ok: false, kind: "swallowed", error_name: "SyntaxError", message_head: `transport envelope is not JSON: ${clipHead(String(e))}` };
  }
  const env = (parsed !== null && typeof parsed === "object" ? parsed : {}) as { ok?: unknown; v?: unknown; e?: unknown };
  if (env.ok === true) return { ok: true, value: env.v };
  const err = (env.e !== null && typeof env.e === "object" ? env.e : {}) as { name?: unknown; message?: unknown; head?: unknown };
  const errorName = typeof err.name === "string" ? err.name : undefined;
  const kind: TransportFailureKind = errorName === NAME_CLOBBERED
    ? "page_builtins_clobbered"
    : errorName === NAME_UNSERIALIZABLE ? "unserializable" : "rejected";
  return {
    ok: false, kind,
    ...(errorName === undefined ? {} : { error_name: clipHead(errorName) }),
    message_head: clipHead(typeof err.message === "string" ? err.message : ""),
    ...(typeof err.head === "string" && err.head !== "" ? { stack_head: clipHead(err.head) } : {}),
  };
}

/* ------------------------------------------------------------------ 原生快照 */

/**
 * 文档起始装一份不可删改的原生内建快照（`globalThis.__afNative`）。
 *
 * 有 context 用 `context.addInitScript`（覆盖该 context 之后打开的所有页面），否则退回
 * `page.addInitScript`。幂等（同一宿主只装一次 + 页内已存在即跳过），失败不抛，返回是否装上。
 */
const NATIVE_SNAPSHOT_JS =
  "(() => { try { if (globalThis.__afNative) return;"
  + " Object.defineProperty(globalThis, '__afNative', { value: Object.freeze({"
  + " Map: Map, Set: Set, WeakMap: WeakMap, WeakSet: WeakSet, Object: Object, Array: Array, JSON: JSON,"
  + " Promise: Promise, Symbol: Symbol, Reflect: Reflect, Proxy: Proxy, Date: Date, RegExp: RegExp,"
  + " Error: Error, Math: Math, String: String, Number: Number, Boolean: Boolean, Function: Function"
  + " }), writable: false, enumerable: false, configurable: false }); } catch (e) { /* 装不上：调用方如实报 */ } })();";

const snapshotHosts = new WeakSet<object>();

export async function installNativeSnapshot(pageOrContext: unknown): Promise<boolean> {
  try {
    if (pageOrContext === null || typeof pageOrContext !== "object") return false;
    const target = pageOrContext as { addInitScript?: unknown; context?: unknown };
    const ctx = typeof target.context === "function"
      ? (target.context as () => unknown).call(pageOrContext)
      : target.context;
    const ctxInit = (ctx !== null && typeof ctx === "object") ? (ctx as { addInitScript?: unknown }).addInitScript : undefined;
    const host = typeof ctxInit === "function"
      ? (ctx as object)
      : (typeof target.addInitScript === "function" ? target : null);
    if (host === null) return false;
    if (snapshotHosts.has(host)) return true;
    await (host as { addInitScript(script: string): Promise<unknown> | unknown })
      .addInitScript(NATIVE_SNAPSHOT_JS);
    snapshotHosts.add(host);
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ probeBuiltins */

const PROBE_JS = String.raw`
const __afProbeNatives = () => {
  const pick = (N) => {
    try {
      if (N === null || N === undefined || (typeof N !== "object" && typeof N !== "function")) return null;
      if (typeof N.Function !== "function" || typeof N.Function.prototype.toString !== "function") return null;
      if (typeof N.Object !== "function" || typeof N.Object.prototype.toString !== "function") return null;
      return N;
    } catch (e) { return null; }
  };
  let snap = null;
  try { snap = globalThis.__afNative; } catch (e) { snap = null; }
  const fromSnap = pick(snap);
  if (fromSnap !== null) return { N: fromSnap, source: "snapshot" };
  const fromGlobal = pick(globalThis);
  if (fromGlobal !== null) return { N: fromGlobal, source: "global" };
  return { N: null, source: "none" };
};
const __afPicked = __afProbeNatives();
const __afProbeFail = '{"ok":false,"source":"none","clobbered":[],"reason":"no native Function.prototype.toString available"}';
if (__afPicked.N === null) return __afProbeFail;
const __afFnToString = __afPicked.N.Function.prototype.toString;
const __afObjToString = __afPicked.N.Object.prototype.toString;
const __afIsNativeFn = (v) => {
  try { return typeof v === "function" && /\[native code\]/.test(__afFnToString.call(v)); }
  catch (e) { return false; }
};
const __afFns = ["Map", "Set", "WeakMap", "WeakSet", "Object", "Array", "Promise", "Symbol", "Proxy",
  "Date", "RegExp", "Error", "String", "Number", "Boolean", "Function"];
const __afObjs = [["JSON", "[object JSON]", ["parse", "stringify"]],
  ["Math", "[object Math]", ["max"]],
  ["Reflect", "[object Reflect]", ["get", "apply"]]];
const __afClobbered = [];
for (let i = 0; i < __afFns.length; i++) {
  const name = __afFns[i];
  let v;
  try { v = globalThis[name]; } catch (e) { __afClobbered.push(name); continue; }
  if (!__afIsNativeFn(v)) __afClobbered.push(name);
}
for (let i = 0; i < __afObjs.length; i++) {
  const name = __afObjs[i][0], tag = __afObjs[i][1], methods = __afObjs[i][2];
  let v;
  try { v = globalThis[name]; } catch (e) { __afClobbered.push(name); continue; }
  let ok = false;
  try {
    ok = v !== null && typeof v === "object" && __afObjToString.call(v) === tag;
    for (let k = 0; ok && k < methods.length; k++) ok = __afIsNativeFn(v[methods[k]]);
  } catch (e) { ok = false; }
  if (!ok) __afClobbered.push(name);
}
try {
  return __afPicked.N.JSON.stringify({ ok: true, source: __afPicked.source, clobbered: __afClobbered });
} catch (e) { return __afProbeFail; }
`;

let probeFn: ((argJson: string) => unknown) | null = null;

/**
 * 只读探测页面把哪些 JS 内建换成了非原生实现。
 *
 * 判据 = 原生 `Function.prototype.toString` 里有没有 `[native code]`（对象型内建再核一次
 * `Object.prototype.toString` 标签与关键方法）。**只读**：不建 iframe、不写 DOM、不回写内建。
 * 页内恒返回字符串信封，宿主解析；永不抛。
 */
export async function probeBuiltins(page: TransportTarget): Promise<BuiltinProbe> {
  const fallback: BuiltinProbe = { ok: false, clobbered: [], source: "none", reason: "probe could not run" };
  try {
    const evaluate = (page as { evaluate?: unknown }).evaluate;
    if (typeof evaluate !== "function") return fallback;
    if (probeFn === null) probeFn = new Function("argJson", PROBE_JS) as (argJson: string) => unknown;
    const raw = await (evaluate as (fn: unknown, a?: unknown) => Promise<unknown>).call(page, probeFn, "null");
    if (typeof raw !== "string") return { ...fallback, reason: "probe result was not a string" };
    const parsed = JSON.parse(raw) as { ok?: unknown; source?: unknown; clobbered?: unknown; reason?: unknown };
    const source = parsed.source === "snapshot" || parsed.source === "global" ? parsed.source : "none";
    const clobbered = Array.isArray(parsed.clobbered)
      ? parsed.clobbered.filter((x): x is string => typeof x === "string") : [];
    return {
      ok: parsed.ok === true,
      clobbered,
      source,
      ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
    };
  } catch (e) {
    return { ...fallback, reason: clipHead(String(e)) };
  }
}
