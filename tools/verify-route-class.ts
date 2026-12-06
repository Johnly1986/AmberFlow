/**
 * verify-route-class —— **非门禁**的路线分类证据 lane（零网络、零浏览器、零模型）。
 *
 * 回答一个问题：一次真实事故里"目标词命中了登录链接的 host/回跳参数，零票规则档把驾驶带进
 * 账号页"这条路径，现在的**候选级/页面级准入**是否真的挡住了；以及"到站"这个声明面
 * 会不会被同一条污染判据装回去。
 *
 * 断言分五组（全部是纯函数对合成池；不读 `~/.amberflow`，事故里的 `href_full` 原样内联）：
 *   A 词面卫生：`matchFace` 只留 host+path；query/fragment（含 `continue=…/maps`）永不参与。
 *   B 候选级：事故里的 Sign in 锚点 → `account-wall`；同域 `/maps` → `on-route`；
 *     规则档**只吃**准入集（同一池，准入集为空时零命中）。
 *   C 页面级：已站在登录/SSO 页（**同 host 也算**）且未声明授权 → 停；声明后放行。
 *   D 到站声明：`expect_arrival` 只比 host+path、按路径段命中；带 query 的声明被拒；
 *     accounts 页的 title 就是目标站名，所以到站判定不碰标题。
 *   E 授权面：`account.allow_login_wall` 默认 false；caller（桥面 `drive.policy`）不能自授。
 *
 * 用法：node --experimental-strip-types tools/verify-route-class.ts [--json]
 * 退出码：0 = 全绿；1 = 有断言失败；2 = 用法错误。
 */
import assert from "node:assert/strict";
import {
  classifyPool, expectArrivalHit, matchFace, pageRouteOf, routeEligible, routeOf, ROUTE_CLASSES,
  siteOf,
} from "../src/app/pilot-route.ts";
import { pageWallBlocked, ruleEligibleRefs, ruleRefOf } from "../src/app/pilot-tree.ts";
import { PilotLedger } from "../src/app/pilot-ledger.ts";
import { arrivalSuspected } from "../src/app/pilot-arrival.ts";
import { mergePolicy, pilotCallerPolicyProblem, pilotPolicyProblem, PILOT_DEFAULT_EFFECTIVE_POLICY } from "../src/app/pilot-policy.ts";
import { expectArrivalProblem, PILOT_STOP_REASONS, validatePilotOptions } from "../src/app/pilot-contract.ts";
import type { Elem, ElemPool } from "../src/engine/elem-model.ts";

const JSON_OUT = process.argv.includes("--json");
if (process.argv.slice(2).some((a) => a !== "--json")) {
  console.error("usage: node --experimental-strip-types tools/verify-route-class.ts [--json]");
  process.exit(2);
}

const failures: string[] = [];
const rows: Array<Record<string, unknown>> = [];
function check(id: string, group: string, fn: () => void): void {
  try { fn(); rows.push({ id, group, ok: true }); } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    failures.push(`${id}: ${msg}`); rows.push({ id, group, ok: false, error: msg });
  }
}

const el = (tag: string, label: string, href?: string, hrefFull?: string): Elem => ({
  tag, label, ...(href === undefined ? {} : { href }), ...(hrefFull === undefined ? {} : { href_full: hrefFull }),
});
const pool = (entries: Record<string, Elem>): ElemPool => entries as ElemPool;

/* 事故现场（`/root/.amberflow/pilot/mx7hv35x-3443680/pilot-trace.jsonl` 第 3 行的 observe_hints 原串）。 */
const ACCIDENT_SIGNIN_FULL =
  "https://accounts.google.com/ServiceLogin?hl=en&passive=true&continue=https%3A%2F%2Fwww.google.com%2Fmaps"
  + "%2Fsearch%2Frestaurants%2F%401.3315597%2C103.8116623%2C12z%2Fdata%3D!3m1!4b1%3Fved%3D1t%253A314688"
  + "&service=local&ec=GAZAcQ";
const ACCIDENT_SIGNIN_HREF = "accounts.google.com/ServiceLogin";
const ACCIDENT_ARRIVED_URL =
  "https://accounts.google.com/v3/signin/identifier?continue=https://www.google.com/maps?ved%3D1t%253A314688"
  + "&ec=GAZAcQ&hl=en&passive=true&service=local&flowName=WebLiteSignIn&flowEntry=ServiceLogin";
const GOAL = "From the Google homepage, open the Google Apps (九宫格/application launcher) menu "
  + "and click the Maps app to switch to Google Maps.";

/* ---------------------------------------------------------------- A 词面卫生 */

check("A1 matchFace 剥 query/fragment", "A", () => {
  // 归一含**驼峰拆连字符**：/ServiceLogin 不拆的话词边界正则匹配不上 `login`（最有代表性的一类）。
  assert.equal(matchFace(ACCIDENT_SIGNIN_FULL), "accounts.google.com/service-login");
  assert.equal(matchFace("https://www.google.com/maps?q=1#frag"), "www.google.com/maps");
});

check("A2 投影形态保留 host（跨源可判）", "A", () => {
  assert.equal(matchFace(ACCIDENT_SIGNIN_HREF), "accounts.google.com/service-login");
  assert.equal(matchFace("/maps/search?x=1"), "/maps/search");
  assert.equal(matchFace("//maps.google.com/maps"), "maps.google.com/maps");
});

check("A3 站点归一（同站子域视作同站）", "A", () => {
  assert.equal(siteOf("www.google.com"), siteOf("maps.google.com"));
  assert.notEqual(siteOf("www.google.com"), siteOf("example.com"));
});

/* ---------------------------------------------------------------- B 候选级 */

check("B1 事故 Sign in 锚点 → account-wall（与 host 无关）", "B", () => {
  const e = el("a", "Sign in", ACCIDENT_SIGNIN_HREF, ACCIDENT_SIGNIN_FULL);
  assert.equal(routeOf(e, "https://www.google.com/maps"), "account-wall");
  // 同 host 的登录页也要判墙：判据是 URL 特征，不是"跨不跨域"。
  const sameHost = el("a", "Sign in", "example.com/login", "https://example.com/login?next=/dashboard");
  assert.equal(routeOf(sameHost, "https://example.com/dashboard"), "account-wall");
});

check("B2 同域 /maps 链接 → on-route", "B", () => {
  assert.equal(routeOf(el("a", "Maps", "/maps"), "https://www.google.com/"), "on-route");
  assert.equal(routeOf(el("a", "Mail", "mail.google.com/mail/", "https://mail.google.com/mail/"), "https://www.google.com/"), "on-route");
});

check("B3 无链接面 → unknown（按可用处理）", "B", () => {
  assert.equal(routeOf(el("button", "Search"), "https://www.google.com/maps"), "unknown");
  assert.deepEqual([...ROUTE_CLASSES], ["on-route", "off-site", "account-wall", "unknown"]);
});

check("B4 规则档只吃准入集（同一池，准入为空 = 零命中）", "B", () => {
  const p = pool({ "w-signin": el("a", "Sign in", ACCIDENT_SIGNIN_HREF, ACCIDENT_SIGNIN_FULL) });
  const ledger = new PilotLedger();
  assert.equal(ruleRefOf(GOAL, p, ledger), "w-signin", "全池时污染判据确实命中（本 lane 的对照臂）");
  const classes = classifyPool(p, "https://www.google.com/maps");
  assert.equal(classes.get("w-signin"), "account-wall");
  assert.equal(ruleEligibleRefs(classes).size, 0);
  assert.equal(ruleRefOf(GOAL, p, ledger, ruleEligibleRefs(classes)), null, "准入过滤后不得命中账号墙锚点");
  assert.equal(routeEligible("account-wall"), false);
  assert.equal(routeEligible("off-site"), false);
  assert.equal(routeEligible("on-route"), true);
});

check("B5 准入不误杀同站目标（规则档仍命中）", "B", () => {
  const p = pool({ "w-maps": el("a", "Maps", "/maps"), "w-login": el("a", "Sign in", ACCIDENT_SIGNIN_HREF, ACCIDENT_SIGNIN_FULL) });
  const classes = classifyPool(p, "https://www.google.com/");
  assert.equal(ruleRefOf(GOAL, p, new PilotLedger(), ruleEligibleRefs(classes)), "w-maps");
});

/* ---------------------------------------------------------------- C 页面级 */

check("C1 已落地登录页 → 页面级守卫停（同 host 也算）", "C", () => {
  assert.equal(pageRouteOf(ACCIDENT_ARRIVED_URL), "account-wall");
  assert.equal(pageRouteOf("https://www.google.com/maps"), "on-route");
  assert.equal(pageWallBlocked(ACCIDENT_ARRIVED_URL, PILOT_DEFAULT_EFFECTIVE_POLICY), true);
  assert.equal(pageWallBlocked("https://example.com/login", PILOT_DEFAULT_EFFECTIVE_POLICY), true);
});

check("C2 声明 allow_login_wall 后放行", "C", () => {
  const policy = mergePolicy(null, { account: { allow_login_wall: true } }, null);
  assert.equal(policy.account.allow_login_wall, true);
  assert.equal(pageWallBlocked(ACCIDENT_ARRIVED_URL, policy), false);
});

/* ---------------------------------------------------------------- D 到站声明 */

check("D1 expect_arrival 只比 host+path：accounts 页的 continue 不算到达", "D", () => {
  assert.equal(expectArrivalHit(ACCIDENT_ARRIVED_URL, "/maps"), false);
  assert.equal(expectArrivalHit("https://www.google.com/maps", "/maps"), true);
  assert.equal(expectArrivalHit("https://www.google.com/maps/@1.3,103.8,12z?entry=ttu", "/maps"), true);
});

check("D2 按路径段命中：/maps 不命中 /maps-help", "D", () => {
  assert.equal(expectArrivalHit("https://example.com/maps-help", "/maps"), false);
  assert.equal(expectArrivalHit("https://example.com/maps", "/maps"), true);
  assert.equal(expectArrivalHit("https://maps.example.com/maps", "/maps"), true);
  assert.equal(expectArrivalHit("https://example.com/maps/", "/maps/"), true);
});

check("D3 声明形状：必须带路径段，不得带 query/fragment", "D", () => {
  assert.equal(expectArrivalProblem("/maps"), null);
  assert.equal(expectArrivalProblem("example.com/maps"), null);
  assert.notEqual(expectArrivalProblem("maps"), null, "裸 token 会命中 host 与 /maps-help，必须拒");
  assert.notEqual(expectArrivalProblem("/maps?x=1"), null);
  assert.notEqual(expectArrivalProblem(""), null);
  assert.notEqual(expectArrivalProblem(42), null);
  assert.equal(expectArrivalProblem(undefined), null);
  assert.equal(validatePilotOptions({ url: "https://a.example/", goal: "g", expectArrival: "maps" } as never) !== null, true);
  assert.equal(validatePilotOptions({ url: "https://a.example/", goal: "g", expectArrival: "/maps" } as never), null);
});

check("D4 到达启发式：query 里的目标词不算'还有活可干'", "D", () => {
  // 空标签行：目标词只出现在 href 的 query 里（`continue=…/maps`）⇒ 不得算"还有活可干"。
  // （带文案的行不能用来断言：启发式里还有 2 字符 bigram 兜底，任意英文行都可能沾到词边。）
  const p = pool({
    "w-back": el("a", "", "/x", "https://example.com/x?continue=https://www.google.com/maps"),
  });
  assert.equal(arrivalSuspected(p, GOAL, "https://www.google.com/maps", ""), true);
  const live = pool({ "w-res": el("a", "Restaurants", "/maps/search/restaurants") });
  assert.equal(arrivalSuspected(live, "List restaurants and their first review", "https://www.google.com/maps", ""), false);
});

/* ---------------------------------------------------------------- E 授权面 */

check("E1 默认不授权；caller 不能自授", "E", () => {
  assert.equal(PILOT_DEFAULT_EFFECTIVE_POLICY.account.allow_login_wall, false);
  assert.equal(pilotPolicyProblem({ account: { allow_login_wall: "yes" } }) !== null, true);
  assert.equal(pilotPolicyProblem({ account: { allow_login_wall: true } }), null);
  assert.notEqual(pilotCallerPolicyProblem({ account: { allow_login_wall: true } }), null);
  assert.equal(pilotCallerPolicyProblem({ account: { allow_login_wall: false } }), null);
  // caller 只能收紧：即使绕过校验直接 merge，caller 层的 true 也不生效。
  assert.equal(mergePolicy(null, null, { account: { allow_login_wall: true } }).account.allow_login_wall, false);
});

check("E2 派生停因闭集与 12 码不冲突", "E", () => {
  assert.deepEqual([...PILOT_STOP_REASONS], ["account_wall_before", "account_wall_after"], "闭集里不留永不产出的值");
});

/* ---------------------------------------------------------------- 输出 */

const line = (s: string): void => { if (!JSON_OUT) console.log(s); };
for (const r of rows) line(`${String(r["group"])}\t${String(r["id"])}\t${r["ok"] === true ? "OK" : "FAIL"}`);
if (JSON_OUT) console.log(JSON.stringify({ ok: failures.length === 0, rows, failures }, null, 2));
if (failures.length > 0) {
  console.error(`verify-route-class: FAIL ${failures.length} 项`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
line(`verify-route-class: PASS ${rows.length} 组断言（A 词面 ${rows.filter((r) => r.group === "A").length} / B 候选级 ${rows.filter((r) => r.group === "B").length} / C 页面级 ${rows.filter((r) => r.group === "C").length} / D 到站 ${rows.filter((r) => r.group === "D").length} / E 授权 ${rows.filter((r) => r.group === "E").length}）`);
