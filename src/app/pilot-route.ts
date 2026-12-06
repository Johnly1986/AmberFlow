/**
 * 驾驶面的**路线分类**（应用层纯函数）：一个候选/一页会把人带到哪里，能不能由零票的规则档
 * 直接执行、能不能自动停。
 *
 * 起因（真站轨迹）：选点与达成共用"目标词在原始 href 里出现"这一判据，而跨源链接的
 * `href` 保留 host、`href_full` 保留 query —— 于是目标词命中的是**登录链接的主机名/回跳参数**
 * （`accounts.google.com/ServiceLogin?...continue=.../maps`），规则档零票把驾驶带进登录页。
 * 所以相关性的取数源必须与"导航语义"对齐：只认 **host + path**，query/fragment 永不参与。
 *
 * 本模块只回答"这是哪一类"，不改任何匹配器的词面（`navRule`/`affordanceRule` 零 diff）：
 * 调用方（`selectTool` 的 `classifyPool`、`ruleRefOf` 的候选过滤、页面级守卫、
 * `expectArrivalHit`）用它做准入判断。
 *
 * 账号墙判据的**唯一出处**是引擎既有的 `LOGIN_WALL_URL_RE`（与 run 面 `ctx.judge.loginWall()`
 * 同一正则）；这里不另写一份登录特征表。标题**不参与**判定：真站 accounts 页的 title 实测
 * 就是 "Google Maps"，拿原始标题子串判"到达/墙"都会指错。
 */
import { LOGIN_WALL_URL_RE } from "../engine/signals.ts";
import type { Elem } from "../engine/elem-model.ts";
import type { PilotEffectivePolicy, PilotPolicy } from "./pilot-contract.ts";

/** 路线类闭集（候选级）：`unknown` = 没有可判的链接面（无 href / 解析不了），按 on-route 处理。 */
export const ROUTE_CLASSES = ["on-route", "off-site", "account-wall", "unknown"] as const;
export type RouteClass = (typeof ROUTE_CLASSES)[number];

/** 页面级路线（只有两值：离开任务域的其它形态由已声明的 hosts 信封负责）。 */
const PAGE_ROUTES = ["on-route", "account-wall"] as const;
type PageRoute = (typeof PAGE_ROUTES)[number];

/**
 * 导航语义面：`host + path`，大小写折叠，**剥掉 query 与 fragment**。
 *
 * 三种输入都要能处理：绝对 URL、协议相对 `//host/path`、以及抽取器给的展示投影
 * （同源剥成 `/path`，跨源留成 `host/path`）。投影形态不能被当作相对路径丢掉 host ——
 * 跨源与否正是这条判据要回答的东西。
 */
export function matchFace(raw: string | null | undefined): string {
  const s = String(raw ?? "").trim();
  if (s === "") return "";
  try {
    const u = new URL(s);
    if (u.protocol === "http:" || u.protocol === "https:") return normalizeFace(u.hostname + u.pathname);
  } catch { /* 不是绝对 URL：继续按投影形态处理 */ }
  if (s.startsWith("//")) {
    try { const v = new URL(`http:${s}`); return normalizeFace(v.hostname + v.pathname); } catch { return ""; }
  }
  const cut = s.search(/[?#]/);
  return normalizeFace(cut < 0 ? s : s.slice(0, cut));
}

/**
 * 面的归一：驼峰拆成连字符 + 小写。
 *
 * 为什么不是只 `toLowerCase()`：登录页的路径大量是驼峰（真站的 `/ServiceLogin`），
 * 而账号墙特征（`LOGIN_WALL_URL_RE`）是词边界匹配——`servicelogin` 匹配不上 `login`，
 * 只小写会把最典型的一类账号墙放过去。拆连字符后仍复用**同一个**正则，不新增词表。
 */
function normalizeFace(face: string): string {
  return face.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}

/** 面里的路径段（`host/path` → `/path`；`/path` 原样）：行相关性别拿 host 当证据。 */
export function pathOfFace(face: string): string {
  if (face === "" || face.startsWith("/")) return face;
  const slash = face.indexOf("/");
  return slash < 0 ? "" : face.slice(slash);
}

/** 原始串是否"带 origin"（绝对 URL 或协议相对）。相对路径（含 `detail.html`）一律同源。 */
function hasOrigin(raw: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || raw.startsWith("//");
}

function originOf(raw: string): string {
  try { return new URL(raw.startsWith("//") ? `http:${raw}` : raw).hostname; } catch { return ""; }
}

/**
 * 站点（近似）= 末两段标签：`www.google.com`/`maps.google.com`/`accounts.google.com` 同站。
 * 为什么只需要近似：真正危险的一类是账号墙（由 URL 特征判，与 host 无关）；跨站只影响
 * "规则档能否零票执行"，判宽一点（同站放行）比判窄（误杀同站正常跳转）安全。
 */
export function siteOf(host: string): string {
  const h = String(host).toLowerCase();
  // IPv4 字面量没有"站点后缀"可言：末两段会把 127.0.0.1 变成 0.1，按整串比。
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return h;
  const parts = h.split(".").filter((p) => p !== "");
  return parts.slice(-2).join(".");
}

/**
 * 候选级分类：`href_full`（原始，含 query/host）与展示投影 `href` 都看，取更有信息的一份。
 * 无链接面的元素（按钮/输入框）不导航到别处 → `unknown`（调用方按可用处理）。
 */
export function routeOf(elem: Pick<Elem, "href" | "href_full">, currentUrl: string): RouteClass {
  const raw = String(elem.href_full ?? elem.href ?? "").trim();
  if (raw === "") return "unknown";
  const face = matchFace(raw);
  if (face === "") return "unknown";
  if (LOGIN_WALL_URL_RE.test(face)) return "account-wall";
  // 相对路径（`detail.html`、`/maps`、`../x`）= 同源：**不能**把首段当 host，
  // 否则 `detail.html` 会被判成跨站（站点归一后与入口 host 不同）而挡掉合法的规则命中。
  if (!hasOrigin(raw)) return "on-route";
  const destHost = originOf(raw);
  if (destHost === "") return "unknown";
  let curHost = "";
  try { curHost = new URL(currentUrl).hostname; } catch { curHost = ""; }
  if (curHost === "") return "on-route";                        // 当前页取不到 host = 不判（不猜）
  return siteOf(destHost) === siteOf(curHost) ? "on-route" : "off-site";
}

/** 页面级分类：只看 URL（host+path），标题不参与。 */
export function pageRouteOf(url: string): PageRoute {
  return LOGIN_WALL_URL_RE.test(matchFace(url)) ? "account-wall" : "on-route";
}

/** 账号墙授权（唯一来源 = 声明；词面推断永不构成授权）。 */
export function allowLoginWall(policy: PilotEffectivePolicy | PilotPolicy | null | undefined): boolean {
  return policy?.account?.allow_login_wall === true;
}

/**
 * 到达判定：`matchFace(url)` 里**按路径段**包含声明值。
 *
 * 分段（而不是裸子串）：`/maps` 不命中 `/maps-help`；声明值尾部的 `/` 表示"目录前缀"。
 * 只比 URL，不比标题/正文——accounts 页的 title 就是 "Google Maps"。
 */
export function expectArrivalHit(url: string, expected: string | null | undefined): boolean {
  if (expected === null || expected === undefined) return false;
  const needle = matchFace(expected);
  if (needle === "") return false;
  const face = matchFace(url);
  if (needle.endsWith("/")) return face.includes(needle);
  for (let at = face.indexOf(needle); at >= 0; at = face.indexOf(needle, at + 1)) {
    const after = at + needle.length;
    // 两端都要落在段边界上：`/maps` 不命中 `/maps-help`（尾部是 `-`）。
    // 声明值自带前导 `/` 时，那个 `/` 本身就是段边界（否则 "/maps" 在 "host/maps" 上永远判不中）。
    const startOk = needle.startsWith("/") || at === 0 || face[at - 1] === "/";
    const tail = after >= face.length ? "/" : face[after];
    if (startOk && (tail === "/" || tail === ".")) return true;
  }
  return false;
}

/** 候选级准入的单点判定：账号墙与跨站候选不进零票规则档（`unknown` 按可用处理）。 */
export function routeEligible(cls: RouteClass | undefined): boolean {
  return cls !== "account-wall" && cls !== "off-site";
}

/** 一次遍历给整池打路线标签（ref → 类）。不重抽、不读 DOM；所有选点权共用这一份。 */
export function classifyPool(
  elems: Readonly<Record<string, Pick<Elem, "href" | "href_full">>>, currentUrl: string,
): Map<string, RouteClass> {
  const out = new Map<string, RouteClass>();
  for (const [ref, e] of Object.entries(elems)) out.set(ref, routeOf(e, currentUrl));
  return out;
}
