/**
 * verify-act-post —— **非门禁**的本地 lane：session act `post` 对象协议的端到端验收。
 *
 * 夹具 `fixtures/engine/pilot/act-post.html`（5 张基础卡 + 3 张 More 展开卡；点 More 后
 * 卡内 `.note` 显现、`#state` 变 `expanded`；点 Toggle 后 `#state` 变 `toggled`、按钮
 * `aria-label` 变 `State toggled`）。起本地静态服务后跑**真实 `amber session` 子进程**
 * （`--input` JSONL）断言：
 *   1. `act click + post:{extract:{rows,fields}}` 一次请求带回 5 行×4 字段（20/20）；与
 *      「act + 独立 extract」两轮对照字段逐字节一致（轮数 2→1）；
 *   2. `post:{read:{selector,what:"text"}}` 与 `what:"attr"` 读回动作后的页面事实；
 *   3. `post:true` 只回既有七键（无 read/extract）；`post:false` 与缺省 `after` 逐字节一致；
 *   4. 非法 `post`（空 selector / 未知键 / 字段闭集 / maxItems 越界 / 非法 what / 空对象）→
 *      动作**前** `config_error`，页面未动且 `--record` 零动作行；
 *   5. 后置读取失败（selector 零命中 / extract 非法 CSS）→ 动作仍 `ok:true`，失败只落在
 *      `after.read.ok:false` / `after.extract.ok:false`，不翻转动作事实。
 *
 * 与 verify-session-range 同定位：需要 chromium，不进 `npm run check`。决策源统一不可达
 * （本 lane 零模型，全部确定性路径）。
 *
 * 用法：node --experimental-strip-types tools/verify-act-post.ts
 * 退出码：0 全过 / 1 任一断言红或环境错误（chromium 缺失等）。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const REPO = path.resolve(import.meta.dirname, "..");
const SESSION_TIMEOUT_MS = 180_000;
const UNREACHABLE_PROVIDER = "http://127.0.0.1:1";
const FIXTURE_REL = "fixtures/engine/pilot/act-post.html";

/** 5 张基础卡的真值（与夹具正文一致；抽取 5 行 × 4 字段 = 20 个值）。 */
const BASE_CARDS = [
  { id: "card-1", title: "Card 1", rating: "4.5", note: "Note for card 1 — revealed after More." },
  { id: "card-2", title: "Card 2", rating: "4.0", note: "Note for card 2 — revealed after More." },
  { id: "card-3", title: "Card 3", rating: "3.5", note: "Note for card 3 — revealed after More." },
  { id: "card-4", title: "Card 4", rating: "5.0", note: "Note for card 4 — revealed after More." },
  { id: "card-5", title: "Card 5", rating: "4.5", note: "Note for card 5 — revealed after More." },
] as const;

const EXTRACT_REQUEST = {
  rows: ".card:not(.extra)",
  fields: { id: "@data-id", title: ".title", rating: ".rating", note: ".note" },
};

/** 动作后读值的两条页面真值（与夹具脚本一致）。 */
const STATE_AFTER_MORE = "expanded";
const STATE_AFTER_TOGGLE = "toggled";
const ARIA_AFTER_TOGGLE = "State toggled";

/* ------------------------------------------------------------------ 本地夹具 */

async function startFixtureServer(): Promise<{ origin: string; close(): Promise<void> }> {
  const page = fs.readFileSync(path.join(REPO, FIXTURE_REL), "utf-8");
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname !== "/act-post.html") {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(page);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/* ------------------------------------------------------------------ 子进程驱动 */

interface Step { id: number; request: Record<string, unknown>; label: string }

interface SessionRun {
  exitCode: number;
  responses: Map<number, Record<string, unknown>>;
  sessionEnd: Record<string, unknown> | undefined;
  stderrTail: string;
  recordRows: Array<Record<string, unknown>>;
}

/** 写 `--input` 文件并跑真实 `amber session`；按 id 收集协议响应与 `--record` 轨迹行。 */
async function runSession(steps: Step[], dir: string, name: string, record: boolean): Promise<SessionRun> {
  const inputFile = path.join(dir, `${name}.requests.jsonl`);
  fs.writeFileSync(inputFile, `${steps.map((s) => JSON.stringify({ id: s.id, ...s.request })).join("\n")}\n`);
  const outDir = path.join(dir, `${name}-evidence`);
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  const recordPath = record ? path.join(dir, `${name}.record.jsonl`) : null;
  const child = spawn(process.execPath, [
    "--experimental-strip-types", "src/cli/main.ts", "session",
    "--input", inputFile,
    "--out", outDir,
    "--idle-timeout-ms", String(SESSION_TIMEOUT_MS),
    ...(recordPath === null ? [] : ["--record", recordPath]),
  ], {
    cwd: REPO,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      AMBERFLOW_HOME: home,
      AMBERFLOW_DECISION_BASE_URL: UNREACHABLE_PROVIDER,
      AMBERFLOW_DECISION_API_KEY: "unused-lane-key",
      AMBERFLOW_DECISION_MODEL: "unused-lane-model",
    },
  });
  const responses = new Map<number, Record<string, unknown>>();
  let stderrTail = "";
  let sessionEnd: Record<string, unknown> | undefined;
  let buf = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    buf += chunk;
    let idx = buf.indexOf("\n");
    while (idx >= 0) {
      const text = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      idx = buf.indexOf("\n");
      if (text === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        continue;
      }
      if (typeof parsed !== "object" || parsed === null) continue;
      const obj = parsed as Record<string, unknown>;
      if (obj["type"] === "session_end") { sessionEnd = obj; continue; }
      const id = typeof obj["id"] === "number" ? obj["id"] : null;
      if (id !== null) responses.set(id, obj);
    }
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-4_000); });
  const exitCode = await new Promise<number>((resolve) => {
    const timer = setTimeout(() => { try { child.kill(); } catch { /* already dead */ } resolve(-99); }, SESSION_TIMEOUT_MS);
    child.on("exit", (code) => { clearTimeout(timer); resolve(code ?? -1); });
  });
  const recordRows: Array<Record<string, unknown>> = [];
  if (recordPath !== null && fs.existsSync(recordPath)) {
    for (const line of fs.readFileSync(recordPath, "utf-8").split(/\r?\n/)) {
      const text = line.trim();
      if (text === "") continue;
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (typeof parsed === "object" && parsed !== null) recordRows.push(parsed);
      } catch { /* 坏行由数量/字段断言兜底 */ }
    }
  }
  return { exitCode, responses, sessionEnd, stderrTail, recordRows };
}

/* ------------------------------------------------------------------ 剧本 */

/** 后置对象协议主剧本：非法 post 零动作 → extract/read/attr/失败面/组合面。 */
function postScript(origin: string): Step[] {
  return [
    { id: 1, label: "open", request: { type: "open", url: `${origin}/act-post.html` } },
    { id: 2, label: "read-initial-state", request: { type: "read", what: "text", selector: "#state" } },
    // 以下 6 条都是非法 post：必须在动作前 config_error，且不产生 --record 动作行。
    { id: 3, label: "invalid-empty-selector", request: { type: "act", op: "click", target: "#toggle", post: { read: { selector: "" } } } },
    { id: 4, label: "invalid-unknown-key", request: { type: "act", op: "click", target: "#toggle", post: { bogus: 1 } } },
    { id: 5, label: "invalid-field-closed-set", request: { type: "act", op: "click", target: "#toggle", post: { extract: { rows: ".card", fields: { bad: "@bogus" } } } } },
    { id: 6, label: "invalid-maxitems", request: { type: "act", op: "click", target: "#toggle", post: { extract: { rows: ".card", fields: { title: ".title" }, maxItems: 501 } } } },
    { id: 7, label: "invalid-what", request: { type: "act", op: "click", target: "#toggle", post: { read: { selector: "#state", what: "bogus" } } } },
    { id: 8, label: "invalid-empty-object", request: { type: "act", op: "click", target: "#toggle", post: {} } },
    { id: 9, label: "read-state-after-invalid", request: { type: "read", what: "text", selector: "#state" } },
    // 一次 act click + post extract 取回 5 行×4 字段（20/20）。
    { id: 10, label: "click-more-post-extract", request: { type: "act", op: "click", target: "#more", post: { extract: EXTRACT_REQUEST } } },
    { id: 11, label: "read-state-after-more", request: { type: "read", what: "text", selector: "#state" } },
    { id: 12, label: "post-read-text", request: { type: "act", op: "click", target: "#toggle", post: { read: { selector: "#state", what: "text" } } } },
    { id: 13, label: "post-read-attr", request: { type: "act", op: "click", target: "#toggle", post: { read: { selector: "#toggle", what: "attr", attr: "aria-label" } } } },
    { id: 14, label: "post-read-missing", request: { type: "act", op: "click", target: "#toggle", post: { read: { selector: "#missing-node", what: "text" } } } },
    { id: 15, label: "post-extract-bad-selector", request: { type: "act", op: "click", target: "#toggle", post: { extract: { rows: "##", fields: { title: ".title" } } } } },
    // read 缺省 what 应为 text（与独立 read 的闭集缺省口径一致）。
    { id: 16, label: "post-read-extract-combined", request: { type: "act", op: "click", target: "#toggle", post: { read: { selector: "#state" }, extract: EXTRACT_REQUEST } } },
    { id: 17, label: "read-state-final", request: { type: "read", what: "text", selector: "#state" } },
    { id: 18, label: "close", request: { type: "close" } },
  ];
}

/** 两轮对照剧本：act 与独立 extract 分开请求（同一页面、同一字段）。 */
function controlScript(origin: string): Step[] {
  return [
    { id: 1, label: "open", request: { type: "open", url: `${origin}/act-post.html` } },
    { id: 2, label: "click-more", request: { type: "act", op: "click", target: "#more" } },
    { id: 3, label: "extract-separate", request: { type: "extract", ...EXTRACT_REQUEST } },
    { id: 4, label: "close", request: { type: "close" } },
  ];
}

/** 旧形状剧本：缺省 / post:false / post:true。 */
function legacyScript(origin: string): Step[] {
  return [
    { id: 1, label: "open", request: { type: "open", url: `${origin}/act-post.html` } },
    { id: 2, label: "click-more-default", request: { type: "act", op: "click", target: "#more" } },
    { id: 3, label: "click-more-post-false", request: { type: "act", op: "click", target: "#more", post: false } },
    { id: 4, label: "click-toggle-post-true", request: { type: "act", op: "click", target: "#toggle", post: true } },
    { id: 5, label: "close", request: { type: "close" } },
  ];
}

/* ------------------------------------------------------------------ 断言 helper */

function check(problems: string[], condition: boolean, message: string): void {
  if (!condition) problems.push(message);
}

function respOf(run: SessionRun, steps: Step[], id: number, problems: string[]): Record<string, unknown> | undefined {
  const resp = run.responses.get(id);
  if (resp === undefined) {
    problems.push(`#${id}（${steps.find((s) => s.id === id)?.label ?? "?"}）没有协议响应`);
    return undefined;
  }
  return resp;
}

function baseRunChecks(run: SessionRun, steps: Step[], problems: string[], label: string): void {
  if (run.exitCode !== 0) problems.push(`${label}: amber session exit=${run.exitCode}（应 0）`);
  if (run.sessionEnd !== undefined) problems.push(`${label}: 非预期 session_end（${JSON.stringify(run.sessionEnd)}）`);
  if (run.responses.size !== steps.length) {
    problems.push(`${label}: 协议响应数 ${run.responses.size} ≠ 请求数 ${steps.length}`);
  }
}

const objectValue = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : undefined;

/* ------------------------------------------------------------------ 断言：post 对象主剧本 */

function assertPostRun(run: SessionRun, steps: Step[]): string[] {
  const problems: string[] = [];
  baseRunChecks(run, steps, problems, "post");

  // #2/#9：初始状态 closed；6 条非法 post 后仍是 closed（零动作）。
  const initial = respOf(run, steps, 2, problems);
  if (initial !== undefined) {
    check(problems, initial["ok"] === true, "#2 初始 read 应 ok:true");
    check(problems, initial["value"] === "closed", `#2 #state 初始应为 "closed"（拿到 ${JSON.stringify(initial["value"])}）`);
  }
  const afterInvalid = respOf(run, steps, 9, problems);
  if (afterInvalid !== undefined) {
    check(problems, afterInvalid["value"] === "closed",
      `#9 非法 post 之后 #state 仍应为 "closed"（拿到 ${JSON.stringify(afterInvalid["value"])}）——非法 post 不得触发动作`);
  }
  for (const id of [3, 4, 5, 6, 7, 8] as const) {
    const bad = respOf(run, steps, id, problems);
    if (bad === undefined) continue;
    check(problems, bad["ok"] === false, `#${id} 非法 post 应 ok:false`);
    check(problems, bad["code"] === "config_error",
      `#${id} 非法 post 应 code:"config_error"（拿到 ${JSON.stringify(bad["code"])}）`);
    check(problems, bad["executed"] !== true, `#${id} 非法 post 不得 executed:true（形状校验先于动作）`);
    check(problems, !("after" in bad), `#${id} 非法 post 响应不得带 after`);
  }
  const closedSetErr = respOf(run, steps, 5, problems);
  if (closedSetErr !== undefined) {
    const details = objectValue(closedSetErr["details"]);
    const probs = details !== undefined && Array.isArray(details["problems"]) ? details["problems"] as unknown[] : [];
    check(problems, probs.length > 0, "#5 字段闭集错误应在 details.problems 带逐字段定位");
    check(problems, closedSetErr["field"] === "act.post.extract.fields",
      `#5 字段闭集错误 field 应为 act.post.extract.fields（拿到 ${JSON.stringify(closedSetErr["field"])}）`);
    check(problems, !("problems" in closedSetErr), "#5 旧顶层 problems 不再出现");
  }
  // 轨迹：只有 6 次合法 click 成行（#10/#12/#13/#14/#15/#16）；6 条非法 post 零动作行。
  const recordedClicks = run.recordRows.filter((r) => r["op"] === "click");
  check(problems, recordedClicks.length === 6,
    `--record 里 click 动作行应为 6（拿到 ${recordedClicks.length}）——非法 post 不得记账零动作`);

  // #10：一次 act + post extract = 5 行 × 4 字段（20/20）。
  const postExtract = respOf(run, steps, 10, problems);
  if (postExtract !== undefined) {
    check(problems, postExtract["ok"] === true,
      `#10 act+post extract 应 ok:true（code=${JSON.stringify(postExtract["code"])} reason=${JSON.stringify(postExtract["reason"])}）`);
    check(problems, postExtract["executed"] === true, "#10 动作应 executed:true");
    check(problems, postExtract["changed"] === true, "#10 点 More 应 changed:true");
    const after = objectValue(postExtract["after"]);
    const extract = after === undefined ? undefined : objectValue(after["extract"]);
    check(problems, extract !== undefined, "#10 应在 after.extract 带回抽取结果");
    if (extract !== undefined) {
      check(problems, extract["ok"] === true, `#10 after.extract 应 ok:true（拿到 ${JSON.stringify(extract["ok"])}）`);
      const rows = Array.isArray(extract["rows"]) ? extract["rows"] as Array<Record<string, unknown>> : [];
      check(problems, rows.length === 5, `#10 after.extract 应有 5 行（拿到 ${rows.length}）`);
      check(problems, extract["count"] === 5, `#10 after.extract.count 应为 5（拿到 ${JSON.stringify(extract["count"])}）`);
      check(problems, rows.length === BASE_CARDS.length && rows.every((row, i) =>
        (BASE_CARDS[i] as unknown as Record<string, unknown>) !== undefined
        && JSON.stringify(row) === JSON.stringify(BASE_CARDS[i])),
        `#10 after.extract 字段应与页面真值 20/20 一致（拿到 ${JSON.stringify(rows)}）`);
      check(problems, typeof extract["settled"] === "boolean",
        `#10 after.extract 应带稳定门事实 settled（拿到 ${JSON.stringify(extract["settled"])}）`);
    }
  }
  // #11：动作事实独立可见（不靠回包自证）：页面 #state 变 expanded。
  const stateAfterMore = respOf(run, steps, 11, problems);
  if (stateAfterMore !== undefined) {
    check(problems, stateAfterMore["value"] === STATE_AFTER_MORE,
      `#11 点 More 后 #state 应为 "${STATE_AFTER_MORE}"（拿到 ${JSON.stringify(stateAfterMore["value"])}）`);
  }

  // #12：post read text。
  const readText = respOf(run, steps, 12, problems);
  if (readText !== undefined) {
    check(problems, readText["ok"] === true, `#12 act+post read text 应 ok:true（code=${JSON.stringify(readText["code"])}）`);
    const after = objectValue(readText["after"]);
    const read = after === undefined ? undefined : objectValue(after["read"]);
    check(problems, read !== undefined, "#12 应在 after.read 带回读值");
    if (read !== undefined) {
      check(problems, read["ok"] === true, `#12 after.read.ok 应 true（拿到 ${JSON.stringify(read["ok"])} reason=${JSON.stringify(read["reason"])}）`);
      check(problems, read["what"] === "text", `#12 after.read.what 应 text（拿到 ${JSON.stringify(read["what"])}）`);
      check(problems, read["selector"] === "#state", `#12 after.read.selector 应 #state（拿到 ${JSON.stringify(read["selector"])}）`);
      check(problems, read["value"] === STATE_AFTER_TOGGLE,
        `#12 after.read.value 应为 "${STATE_AFTER_TOGGLE}"（拿到 ${JSON.stringify(read["value"])}）`);
      check(problems, read["matched_count"] === 1, `#12 after.read.matched_count 应为 1（拿到 ${JSON.stringify(read["matched_count"])}）`);
    }
  }
  // #13：post read attr。
  const readAttr = respOf(run, steps, 13, problems);
  if (readAttr !== undefined) {
    check(problems, readAttr["ok"] === true, `#13 act+post read attr 应 ok:true（code=${JSON.stringify(readAttr["code"])}）`);
    const after = objectValue(readAttr["after"]);
    const read = after === undefined ? undefined : objectValue(after["read"]);
    if (read === undefined) {
      problems.push("#13 应在 after.read 带回 attr 读值");
    } else {
      check(problems, read["ok"] === true, `#13 after.read.ok 应 true（拿到 ${JSON.stringify(read["ok"])}）`);
      check(problems, read["what"] === "attr", `#13 after.read.what 应 attr（拿到 ${JSON.stringify(read["what"])}）`);
      check(problems, read["attr"] === "aria-label", `#13 after.read.attr 应 aria-label（拿到 ${JSON.stringify(read["attr"])}）`);
      check(problems, read["value"] === ARIA_AFTER_TOGGLE,
        `#13 after.read.value 应为 "${ARIA_AFTER_TOGGLE}"（拿到 ${JSON.stringify(read["value"])}）`);
    }
  }

  // #14：后置读取零命中 = after.read.ok:false，但动作仍是 ok:true（事实不被翻转）。
  const missingRead = respOf(run, steps, 14, problems);
  if (missingRead !== undefined) {
    check(problems, missingRead["ok"] === true, "#14 后置 read 零命中不得翻转动作 ok:true");
    check(problems, missingRead["executed"] === true, "#14 动作应 executed:true");
    check(problems, missingRead["op"] === "click" && missingRead["target"] === "#toggle", "#14 动作事实（op/target）应保留");
    check(problems, typeof missingRead["url"] === "string" && String(missingRead["url"]).includes("/act-post.html"),
      "#14 动作证据 url 应保留");
    check(problems, !("code" in missingRead), "#14 动作响应不得出现顶层 code（失败只在子块）");
    const after = objectValue(missingRead["after"]);
    const read = after === undefined ? undefined : objectValue(after["read"]);
    check(problems, read !== undefined, "#14 应在 after.read 带回失败事实");
    if (read !== undefined) {
      check(problems, read["ok"] === false, `#14 after.read.ok 应为 false（拿到 ${JSON.stringify(read["ok"])}）`);
      check(problems, read["code"] === "matched_zero", `#14 after.read.code 应为 matched_zero（拿到 ${JSON.stringify(read["code"])}）`);
      check(problems, read["matched_zero"] === true, "#14 after.read.matched_zero 应为 true");
      check(problems, read["value"] === null, `#14 after.read.value 应为 null（拿到 ${JSON.stringify(read["value"])}）`);
    }
  }
  // #15：后置 extract 非法 CSS = after.extract.ok:false，动作仍 ok:true。
  const badExtract = respOf(run, steps, 15, problems);
  if (badExtract !== undefined) {
    check(problems, badExtract["ok"] === true, "#15 后置 extract 失败不得翻转动作 ok:true");
    check(problems, badExtract["executed"] === true, "#15 动作应 executed:true");
    check(problems, !("code" in badExtract), "#15 动作响应不得出现顶层 code（失败只在子块）");
    const after = objectValue(badExtract["after"]);
    const extract = after === undefined ? undefined : objectValue(after["extract"]);
    if (extract !== undefined) {
      check(problems, extract["ok"] === false, `#15 after.extract.ok 应为 false（拿到 ${JSON.stringify(extract["ok"])}）`);
      check(problems, extract["code"] === "config_error", `#15 after.extract.code 应为 config_error（拿到 ${JSON.stringify(extract["code"])}）`);
      check(problems, extract["error"] === "bad_selector", `#15 after.extract.error 应为 bad_selector（拿到 ${JSON.stringify(extract["error"])}）`);
    } else {
      problems.push("#15 应在 after.extract 带回失败事实");
    }
  }
  // #16：同一 act 同时带 read + extract。
  const combined = respOf(run, steps, 16, problems);
  if (combined !== undefined) {
    check(problems, combined["ok"] === true, "#16 组合 post（read+extract）应 ok:true");
    const after = objectValue(combined["after"]);
    const read = after === undefined ? undefined : objectValue(after["read"]);
    const extract = after === undefined ? undefined : objectValue(after["extract"]);
    check(problems, read !== undefined && read["ok"] === true,
      "#16 after.read 应 ok:true");
    check(problems, read !== undefined && read["what"] === "text",
      `#16 read 缺省 what 应为 text（拿到 ${JSON.stringify(read?.["what"])}）`);
    check(problems, read !== undefined && read["value"] === STATE_AFTER_TOGGLE,
      `#16 after.read.value 应为 "${STATE_AFTER_TOGGLE}"（拿到 ${JSON.stringify(read?.["value"])}）`);
    const rows = extract !== undefined && Array.isArray(extract["rows"]) ? extract["rows"] : [];
    check(problems, extract !== undefined && extract["ok"] === true && rows.length === 5,
      `#16 after.extract 应 ok:true 且 5 行（拿到 ${JSON.stringify(extract?.["ok"])}/${rows.length}）`);
    check(problems, JSON.stringify(rows) === JSON.stringify(BASE_CARDS), "#16 after.extract 行应与真值一致");
  }
  // #17：非法 post 与失败后置读取都不改页面状态；动作历史保持。
  const finalState = respOf(run, steps, 17, problems);
  if (finalState !== undefined) {
    check(problems, finalState["value"] === STATE_AFTER_TOGGLE,
      `#17 最终 #state 应为 "${STATE_AFTER_TOGGLE}"（拿到 ${JSON.stringify(finalState["value"])}）`);
  }
  // #18 close。
  const close = respOf(run, steps, 18, problems);
  if (close !== undefined) check(problems, close["ok"] === true, "#18 close 应 ok:true");
  return problems;
}

/** 两轮对照：post extract 行 vs 独立 extract 行应逐字节一致；轮数 2→1。 */
function assertControl(run: SessionRun, steps: Step[], postRun: SessionRun, postSteps: Step[]): string[] {
  const problems: string[] = [];
  baseRunChecks(run, steps, problems, "control");
  const extractResp = respOf(run, steps, 3, problems);
  if (extractResp === undefined) return problems;
  check(problems, extractResp["ok"] === true, "#3 独立 extract 应 ok:true");
  const controlRows = Array.isArray(extractResp["rows"]) ? extractResp["rows"] as unknown[] : [];
  check(problems, controlRows.length === 5, `#3 独立 extract 应有 5 行（拿到 ${controlRows.length}）`);
  check(problems, JSON.stringify(controlRows) === JSON.stringify(BASE_CARDS),
    `#3 独立 extract 字段应与真值 20/20 一致（拿到 ${JSON.stringify(controlRows)}）`);
  const postResp = postRun.responses.get(10);
  const postAfter = postResp === undefined ? undefined : objectValue(postResp["after"]);
  const postExtract = postAfter === undefined ? undefined : objectValue(postAfter["extract"]);
  const postRows = postExtract !== undefined && Array.isArray(postExtract["rows"]) ? postExtract["rows"] : [];
  check(problems, JSON.stringify(postRows) === JSON.stringify(controlRows),
    "post extract 与「act + 独立 extract」两轮对照的行字段应逐字节一致");
  // 轮数：同一采集目标下，post 路径 1 条 act 请求带回数据；两轮对照需要 act + extract 两条。
  const postStepsForCollect = postSteps.filter((s) => s.id === 10).length;
  const controlStepsForCollect = steps.filter((s) => s.id === 2 || s.id === 3).length;
  check(problems, postStepsForCollect === 1 && controlStepsForCollect === 2,
    `轮数对照应为 2→1（post=${postStepsForCollect}, control=${controlStepsForCollect}）`);
  return problems;
}

/** 旧形状：缺省 / post:false 逐字节一致；post:true 只有既有七键（无 read/extract）。 */
function assertLegacy(run: SessionRun, steps: Step[]): string[] {
  const problems: string[] = [];
  baseRunChecks(run, steps, problems, "legacy");
  const def = respOf(run, steps, 2, problems);
  const off = respOf(run, steps, 3, problems);
  const on = respOf(run, steps, 4, problems);
  if (def !== undefined) {
    const after = objectValue(def["after"]);
    check(problems, after !== undefined, "#2 缺省 act 应带 after");
    if (after !== undefined) {
      check(problems, JSON.stringify(Object.keys(after)) === JSON.stringify(["url", "counts", "truncated", "title"]),
        `#2 缺省 after 键集应恰为旧四键（拿到 ${JSON.stringify(Object.keys(after))}）`);
      check(problems, typeof after["title"] === "string" && String(after["title"]).length > 200,
        `#2 缺省 after.title 不应截断（拿到长度 ${String(after["title"] ?? "").length}）`);
      check(problems, !("read" in after) && !("extract" in after), "#2 缺省 after 不得出现 read/extract");
    }
  }
  if (def !== undefined && off !== undefined) {
    check(problems, JSON.stringify(off["after"]) === JSON.stringify(def["after"]),
      "#3 post:false 的 after 应与缺省逐字节一致");
  }
  if (on !== undefined) {
    const after = objectValue(on["after"]);
    check(problems, after !== undefined, "#4 post:true 应带 after");
    if (after !== undefined) {
      const keys = Object.keys(after).sort();
      const expected = ["admitted", "counts", "region_text", "settled", "title", "truncated", "url"];
      check(problems, JSON.stringify(keys) === JSON.stringify(expected),
        `#4 post:true after 应只有既有七键（拿到 ${JSON.stringify(keys)}）`);
      check(problems, !("read" in after) && !("extract" in after), "#4 post:true after 不得出现 read/extract");
      check(problems, String(after["title"] ?? "").length === 200,
        `#4 post:true title 应截断到 200（拿到 ${String(after["title"] ?? "").length}）`);
      check(problems, String(after["region_text"] ?? "").length > 0
        && String(after["region_text"] ?? "").length <= 450,
        `#4 post:true region_text 应非空且 ≤450（拿到 ${String(after["region_text"] ?? "").length}）`);
      const admitted = Array.isArray(after["admitted"]) ? after["admitted"] as Array<Record<string, unknown>> : [];
      check(problems, admitted.length > 0 && admitted.length <= 5,
        `#4 post:true admitted 应 1..5 条（拿到 ${admitted.length}）`);
      check(problems, admitted.every((row) => typeof row["label"] === "string" && typeof row["hint"] === "string"),
        "#4 admitted 每行应为 {label,hint}");
    }
  }
  return problems;
}

/* ------------------------------------------------------------------ 入口 */

async function main(): Promise<number> {
  const server = await startFixtureServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-act-post-"));
  try {
    const postSteps = postScript(server.origin);
    const controlSteps = controlScript(server.origin);
    const legacySteps = legacyScript(server.origin);
    const postRun = await runSession(postSteps, dir, "post", true);
    const controlRun = await runSession(controlSteps, dir, "control", false);
    const legacyRun = await runSession(legacySteps, dir, "legacy", false);
    const problems = [
      ...assertPostRun(postRun, postSteps),
      ...assertControl(controlRun, controlSteps, postRun, postSteps),
      ...assertLegacy(legacyRun, legacySteps),
    ];
    if (problems.length > 0) {
      for (const p of problems) console.error(`verify-act-post: FAIL — ${p}`);
      for (const [label, run] of [["post", postRun], ["control", controlRun], ["legacy", legacyRun]] as const) {
        if (run.stderrTail.trim() !== "") console.error(`verify-act-post: ${label} stderr tail:\n${run.stderrTail.trim()}`);
      }
      return 1;
    }
    assert.equal(postRun.exitCode, 0);
    console.log("verify-act-post: OK — act+post:{extract} 一次带回 5 行×4 字段（20/20），对照二轮→一轮字段一致；"
      + "post:{read text/attr}、组合 read+extract、非法 post 零动作（页面未动+record 零行）、"
      + "后置读失败不翻转动作 ok、post:true/false/缺省 旧形状逐字节不变 全部对上");
    return 0;
  } catch (e) {
    console.error(`verify-act-post: FAIL — ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  } finally {
    await server.close();
  }
}

process.exitCode = await main();
