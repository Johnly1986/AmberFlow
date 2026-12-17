/**
 * verify-session-drive —— **非门禁**的本地 lane：session 子进程内托管 pilot 驾驶（零模型）。
 *
 * 驾驶者用 `driver:"agent"`（每步等兜底指令点名、零模型票），在本地静态夹具上把协议走通：
 * open → observe → drive（等交接）→ driveCommand resume{hint} → act（人工补一步）→
 * driveCommand resume → driveStatus → driveClose → close。断言：
 *   - drive 附着在宿主会话上：page 对象身份不变、起步不重新导航（goto 计数不增）、
 *     JS 标记在未导航的驾驶后仍存活；
 *   - 停驶等兜底时 session 的 act/read/observe 照常可用（两条面共用同一 page 的互证）；
 *   - pilot 证据目录独立于会话证据目录；pilot 动作**另写**会话 --record 流（同一导出器），
 *     pilot trace 仍是完整证据（两条流各司其职）；
 *   - 响应带 `session_id` join key，events 有界（≤40 条/单条 ≤2KB）且不含池/候选/槽值；
 *   - driveClose 只收尾驾驶、不关宿主浏览器：此后 session 仍可 observe/act，直到会话 close；
 *   - 已终态再 drive 返回结构化 `drive_terminal`；坏参数都是结构化 config_error；
 *   - 交接（off_task_page handoff）打开时 session 仍可用，finish 信号不成立只是单行被拒；
 *   - 校验先于浏览器惰性创建：未 open 的会话收到坏 drive 不启动浏览器。
 *
 * 不依赖决策服务与外部网络：决策源指向不可达本地端点（agent 驾驶不发模型票）。
 * 用法：node --experimental-strip-types tools/verify-session-drive.ts
 * 退出码：0 全过 / 1 任一断言红 / 2 环境错误（chromium 缺失等）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { SessionRuntime } from "../src/app/session-runtime.ts";
import { OUTCOME_TEXTS } from "../src/support/intervention-texts.ts";
import { lastXvfbProblem, startHeadfulDisplay } from "../src/app/headful-display.ts";
import type { SessionSink } from "../src/app/session-runtime-contract.ts";
import {
  projectFrameExclusions, projectHandoff, projectStarted, type SessionPilotDriver,
} from "../src/app/session-driver.ts";
import type { PilotHandoff } from "../src/app/pilot-contract.ts";
import { COMPLETION_UNJUDGED_WARNING } from "../src/app/session-driver-projection.ts";
import { detectRecordKind, readRecord } from "../src/app/session-export.ts";
import type { PilotRuntime } from "../src/app/pilot-runtime.ts";
import { hintMatch } from "../src/engine/rules.ts";
import type { AnyPage, BrowserMiddleware, BrowserSession } from "../src/engine/executor.ts";

const UNREACHABLE_PROVIDER = "http://127.0.0.1:1";
const RUN_ID = "verify-session-drive";

/* ------------------------------------------------------------------ 静态夹具 */

const PAGES: Record<string, string> = {
  "/home.html": `<!doctype html><html><head><meta charset="utf-8"><title>session drive home</title></head><body>
<h1>Home</h1>
<form id="f"><label for="name">Name</label><input id="name" name="name"></form>
<button id="go" onclick="location.href='/detail.html'">Continue</button>
</body></html>`,
  "/detail.html": `<!doctype html><html><head><meta charset="utf-8"><title>session drive detail</title></head><body>
<div id="detail">detail</div>
<label for="note">Note</label><input id="note" name="note">
<button id="finish" onclick="location.href='/done.html'">Finish</button>
</body></html>`,
  "/intent.html": `<!doctype html><html><head><meta charset="utf-8"><title>intent</title></head><body>
<div id="rating-options">4.0 4.5</div><a id="detail-link" href="/detail.html">Open detail</a>
</body></html>`,
  "/empty.html": `<!doctype html><html><head><meta charset="utf-8"><title>empty</title></head><body><p>no controls</p></body></html>`,
  "/retry.html": `<!doctype html><html><head><meta charset="utf-8"><title>retry</title></head><body>
    <a id="noop" href="#" onclick="return false">Zorb details</a>
    <a id="real" href="/detail.html?details=1">More</a>
  </body></html>`,
  "/covered.html": `<!doctype html><html><head><meta charset="utf-8"><title>covered</title></head><body>
    <div style="position:relative;width:240px;height:60px;border:1px solid #ccc">
      <button id="covered" type="button" style="width:100%;height:100%">确认筛选</button>
    </div>
    <div id="scrim" style="position:absolute;top:0;left:0;width:240px;height:60px;background:rgba(0,0,0,0.02)"></div>
  </body></html>`,
  "/wall-gate.html": `<!doctype html><html><head><meta charset="utf-8"><title>wall gate</title></head><body>
<main><h1>Dashboard</h1><a id="signin" href="/login.html">Sign in to continue</a><p>nothing else here</p></main>
</body></html>`,
  "/login.html": `<!doctype html><html><head><meta charset="utf-8"><title>Sign in</title></head><body>
<main><h1>Sign in</h1><p><label for="email">Email or phone</label></p>
<p><input id="email" name="identifier" type="text"></p>
<p><button id="next" type="button">Next</button></p></main></body></html>`,
  "/done.html": `<!doctype html><html><head><meta charset="utf-8"><title>session drive done</title></head><body>
<div id="done">done</div>
<button id="again" onclick="document.body.dataset.clicked='1'">Again</button>
</body></html>`,
  // 整页固定 + 内部面板滚动：文档自身不可滚，`scrollDocument` 回退到面板并回带 `container`。
  "/fixed.html": `<!doctype html><html><head><meta charset="utf-8"><title>fixed shell</title>
<style>html,body{height:100%;margin:0;overflow:hidden}#panel{height:120px;overflow:auto}</style></head><body>
<div id="panel"><div style="height:800px">panel content</div></div>
</body></html>`,
};

/** 读 pilot 自己的 trace（rescue_outcome 行的证据面）；文件缺失返回空数组。 */
function pilotsTraceOf(outDir: string): Array<Record<string, unknown>> {
  const file = path.join(outDir, "pilot-trace.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf-8").split("\n").filter((l) => l.trim() !== "")
    .map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {}; } });
}

/** 登录墙咨询场景的本地决策桩（SystemOne choice：投票候选行含 "Sign in" 的 ref）。 */
async function startLoginWallDecisionStub(): Promise<{ origin: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    let buf = "";
    req.on("data", (c) => { buf += c; });
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(buf) as Record<string, unknown>; } catch { /* 坏请求按弃权回 */ }
      const questions = (body["questions"] ?? {}) as Record<string, unknown>;
      const act = (questions["act"] ?? {}) as Record<string, unknown>;
      const criteria = (act["criteria"] ?? {}) as Record<string, string>;
      const ref = Object.keys(criteria).find((k) => String(criteria[k]).toLowerCase().includes("sign in"));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ answers: { act: { type: "choice", choice: ref ?? "<none>", confidence: 0.95,
        probabilities: { [ref ?? "<none>"]: 0.95 } } } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  return { origin: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function startFixtureServer(
  bind = "127.0.0.1", extra: Record<string, string> = {},
): Promise<{ origin: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const html = extra[pathname] ?? PAGES[pathname];
    if (html === undefined) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, bind, resolve));
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://${bind}:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e === undefined ? resolve() : reject(e)))),
  };
}

/**
 * 决策源统一不可达：在线 provider 档零模型加载（agent 驾驶本就不发投票；这里只保证
 * pilot 起步的决策源装配不落到本机 laya 工件）。`resolveProviderSpec` 读进程 env，
 * 所以直接写 process.env；`AMBERFLOW_HOME` 指到临时目录，证据不落用户主目录。
 */
function laneEnv(): NodeJS.ProcessEnv {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-home-"));
  Object.assign(process.env, {
    AMBERFLOW_HOME: home,
    AMBERFLOW_DECISION_BASE_URL: UNREACHABLE_PROVIDER,
    AMBERFLOW_DECISION_API_KEY: "unused-lane-key",
    AMBERFLOW_DECISION_MODEL: "unused-lane-model",
  });
  return process.env;
}

/* ------------------------------------------------------------------ 测试侧注入面 */

/** 测试侧只读窥视：只断言身份/状态，不改会话面行为（与 close 收口 lane 同一做法）。 */
interface SessionInternals {
  holder: { session: BrowserSession | null };
  mwHolder: { current: BrowserMiddleware | null };
  driver: SessionPilotDriver | null;
  actionCount: number;
}

type Request = (type: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** 按 CLI 协议逐行发请求：id 匹配响应，且除 close 外的请求都不得结束会话。 */
function makeClient(rt: SessionRuntime, responses: Array<Record<string, unknown>>): Request {
  let seq = 0;
  return async (type, args = {}) => {
    const id = ++seq;
    const before = responses.length;
    const ended = await rt.handleLine(JSON.stringify({ id, type, ...args }));
    assert.equal(ended, false, `${type} must not end the session`);
    const resp = responses.slice(before).find((r) => r["id"] === id);
    assert.ok(resp !== undefined, `${type} must answer request ${id}`);
    return resp!;
  };
}

/** events 的有界与不泄露断言：≤40 条、单条 ≤2KB、不带池/候选/槽值，且每条标 pilot。 */
function assertBoundedEvents(raw: unknown, label: string): Array<Record<string, unknown>> {
  assert.ok(Array.isArray(raw), `${label}: events must be an array`);
  const events = raw as Array<Record<string, unknown>>;
  assert.ok(events.length <= 40, `${label}: events bounded to 40 (got ${events.length})`);
  for (const event of events) {
    assert.equal(event["pilot"], true, `${label}: every event is marked pilot`);
    const json = JSON.stringify(event);
    const bytes = Buffer.byteLength(json, "utf8");
    assert.ok(bytes <= 2048, `${label}: event ${String(event["type"])} must be ≤2KB (got ${bytes})`);
    assert.ok(!/"candidates"\s*:/.test(json), `${label}: candidate rows must not leave the pilot face`);
    assert.ok(!/"slots"\s*:/.test(json), `${label}: slot values must not leave the pilot face`);
    assert.ok(!/"pool"\s*:/.test(json), `${label}: the element pool must not leave the pilot face`);
  }
  return events;
}

const evaluator = <T>(page: AnyPage, fn: () => T): Promise<unknown> =>
  page.evaluate(fn as unknown) as Promise<unknown>;

/**
 * pilot trace 的行稳定读取：writer 是异步追加流（`fs.createWriteStream` flags:"a"），刚写完时
 * 文件可能只落了一部分。连续两次读到同一内容且以换行结尾，才当作「已落盘」——多段追加断言
 * 不能把「还在缓冲」误判成「截断」。
 */
async function settledTrace(file: string): Promise<string> {
  let last = "";
  for (let i = 0; i < 40; i += 1) {
    const now = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (now !== "" && now === last && now.endsWith("\n")) return now;
    last = now;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return last;
}

/** trace 全文 → 行对象（只解析非空行）。 */
function traceRows(text: string): Array<Record<string, unknown>> {
  return text.split("\n").filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/* ------------------------------------------------------------------ 场景 1：附着驾驶全链 */

/** 附着驾驶全链：drive 不新开浏览器/不重导航、session 与 pilot 共用 page、driveClose 不关宿主。 */
async function scenarioAttachDrive(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  const sessionOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-session-"));
  const responses: Array<Record<string, unknown>> = [];
  const sink: SessionSink = { respond: (o) => { responses.push(o); }, log: () => {} };
  const homeUrl = `${origin}/home.html`;
  const detailUrl = `${origin}/detail.html`;
  const doneUrl = `${origin}/done.html`;
  const rt = new SessionRuntime({
    url: homeUrl,
    hosts: [new URL(homeUrl).hostname],
    outDir: sessionOutDir,
    quiet: true,
    idleTimeoutMs: 0,
    env,
  }, sink, RUN_ID);
  let sessionClosed = false;
  try {
    await rt.start();   // --url 自动 open（响应 id:null，不是某一行请求的回显）
    const request = makeClient(rt, responses);
    const internals = rt as unknown as SessionInternals;
    const hostPage = (): AnyPage => {
      const session = internals.holder.session;
      assert.ok(session !== null, "host browser session exists");
      return session!.page;
    };
    const page0 = hostPage();

    // 起步导航的 goto 计数：附着驾驶不得再付一次入口导航（点击导航不经过 page.goto）。
    const realGoto = page0.goto.bind(page0);
    let gotoCalls = 0;
    page0.goto = async (...args: Parameters<typeof realGoto>) => {
      gotoCalls += 1;
      return await realGoto(...args);
    };
    // home 页 JS 标记：drive 只驾驶不重导航时它必须存活（新浏览器/重导航都会丢）。
    await evaluator(page0, () => {
      (globalThis as unknown as Record<string, unknown>)["__afDriveMarker"] = "home";
    });

    assert.equal(hostPage(), page0, "open keeps the host page object");

    // ---- 参数校验：坏请求都是结构化 config_error，且带 session_id join key ----
    const cases: Array<[Record<string, unknown>, string]> = [
      [{}, "empty goal"],
      [{ goal: "x", max_steps: 0 }, "max_steps out of range"],
      [{ goal: "x", max_steps: 201 }, "max_steps out of range"],
      [{ goal: "x", driver: "bogus" }, "driver closed set"],
      [{ goal: "x", final_signal: { bogus_op: 1 } }, "final_signal not valid"],
      [{ goal: "x", final_signal: "not-an-object" }, "final_signal must be object"],
      [{ goal: "x", conf_floor: 2 }, "conf_floor out of range"],
      [{ goal: "x", slots: { k: 1 } }, "slot value must be a string"],
    ];
    for (const [args, label] of cases) {
      const resp = await request("drive", args);
      assert.equal(resp["ok"], false, `drive/${label} must be rejected`);
      assert.equal(resp["code"], "config_error", `drive/${label} must be config_error`);
      assert.equal(resp["session_id"], RUN_ID, `drive/${label} keeps the join key`);
    }
    const badCmd = await request("driveCommand", { cmd: "confirm" });
    assert.equal(badCmd["ok"], false);
    assert.equal(badCmd["code"], "config_error");
    assert.equal(badCmd["session_id"], RUN_ID);
    // 07 语义统一：answer 仅随 cmd=answer 出现（新增 fail-closed，引擎面同拒）；长度界与 value 类型同表层。
    const commandRejects: Array<[Record<string, unknown>, string, string, string]> = [
      [{ cmd: "resume", answer: "approve" }, "driveCommand.answer", 'driveCommand.answer is only accepted with cmd "answer"', "answer only with cmd=answer"],
      [{ cmd: "finish", note: "x".repeat(301) }, "driveCommand.note", "driveCommand.note must be at most 300 characters (got 301)", "note >300"],
      [{ cmd: "answer", consult_id: "x".repeat(201), answer: "approve" }, "driveCommand.consult_id", "driveCommand.answer.consult_id must be ≤200 chars", "consult_id >200"],
      [{ cmd: "answer", consult_id: "c", answer: "approve", reason: "x".repeat(301) }, "driveCommand.reason", "driveCommand.answer.reason must be a non-empty string ≤300 chars when present", "answer.reason >300"],
      [{ cmd: "resume", value: 1 }, "driveCommand.value", "driveCommand.value must be a string or a JSON object of slot name → scalar", "value must be string/object"],
    ];
    for (const [args, field, reason, label] of commandRejects) {
      const rejected = await request("driveCommand", args);
      assert.equal(rejected["ok"], false, `driveCommand/${label} must be rejected`);
      assert.equal(rejected["code"], "config_error", `driveCommand/${label} must be config_error`);
      assert.equal(rejected["field"], field, `driveCommand/${label} field`);
      assert.equal(rejected["reason"], reason, `driveCommand/${label} reason`);
      assert.equal(rejected["session_id"], RUN_ID, `driveCommand/${label} keeps the join key`);
    }
    // 08 未知键 1c 首轮：drive 族 reject，allowed 列引擎面可用名（type/id + 字段；不是桥的 op/session_id）。
    const unknownRejects: Array<[string, Record<string, unknown>, string]> = [
      ["drive", { goal: "x", bogus_key: 1 }, "drive.bogus_key"],
      ["driveCommand", { cmd: "resume", bogus_key: 1 }, "driveCommand.bogus_key"],
      ["driveStatus", { bogus_key: 1 }, "driveStatus.bogus_key"],
      ["driveClose", { bogus_key: 1 }, "driveClose.bogus_key"],
    ];
    for (const [type, args, field] of unknownRejects) {
      const rejected = await request(type, args);
      assert.equal(rejected["ok"], false, `${type}/unknown key must be rejected`);
      assert.equal(rejected["code"], "config_error", `${type}/unknown key must be config_error`);
      assert.equal(rejected["field"], field, `${type}/unknown key field`);
      const allowed = rejected["allowed"] as unknown;
      assert.ok(Array.isArray(allowed) && allowed.includes("type") && allowed.includes("id")
        && !allowed.includes("op") && !allowed.includes("session_id"),
      `${type}/unknown key allowed must list engine-face names: ${JSON.stringify(allowed)}`);
      assert.ok(String(rejected["reason"]).includes("has unknown key"), `${type}/unknown key reason`);
      // M7：drive/driveCommand 沿用旧 driver 校验错误的 session_id join key；driveStatus/driveClose
      // 旧 runtime 无字段校验、无旧 session_id 错误形状，新协议错误按引擎通用形状（不带 session_id）。
      if (type === "drive" || type === "driveCommand") {
        assert.equal(rejected["session_id"], RUN_ID, `${type}/unknown key keeps the session_id join key`);
      } else {
        assert.ok(!("session_id" in rejected), `${type}/unknown key keeps the generic engine error shape (no session_id)`);
      }
      if (type === "driveCommand") {
        assert.ok((allowed as unknown[]).includes("skip"), "driveCommand allowed must include engine skip field");
      }
    }
    // 组合错误优先级：已知字段（goal）错误先于未知键。
    const goalBeforeUnknown = await request("drive", { goal: "", bogus_key: 1 });
    assert.equal(goalBeforeUnknown["field"], "drive.goal", "known-field error takes precedence over unknown key");
    const unknownType = await request("frobnicate");
    assert.equal(unknownType["ok"], false);
    assert.equal(unknownType["code"], "config_error");
    const allowedTypes = unknownType["allowed"] as string[];
    assert.ok(Array.isArray(allowedTypes)
      && ["drive", "driveCommand", "driveStatus", "driveClose"].every((t) => allowedTypes.includes(t)),
      "the drive ops join the closed request-type set");

    const idleStatus = await request("driveStatus");
    assert.equal(idleStatus["ok"], true);
    assert.equal(idleStatus["active"], false, "no driver is active before drive");
    assert.equal(idleStatus["status"], "idle");
    assert.equal(idleStatus["steps"], 0);
    assert.equal(idleStatus["session_id"], RUN_ID);
    // 未起驾驶就收尾：`closed:false` 必须带 `note` 说明为什么没关闭（不是静默 no-op）。
    const idleClose = await request("driveClose");
    assert.equal(idleClose["ok"], true);
    assert.equal(idleClose["closed"], false, "nothing to close before a driver exists");
    assert.equal(typeof idleClose["note"], "string", "the no-driver close carries its explanatory note");
    assert.ok(String(idleClose["note"]).length > 0, "the note is human-readable, not an empty string");

    // ---- drive：agent 驾驶（零模型）在宿主 page 上起步并停在步间等待 ----
    const drive1 = await request("drive", {
      goal: "zerblonix frobnicate", driver: "agent",
      final_signal: { url_contains: "/done.html" }, max_steps: 6,
    });
    assert.equal(drive1["ok"], true, `drive must start: ${JSON.stringify(drive1)}`);
    assert.equal(drive1["session_id"], RUN_ID);
    assert.equal(drive1["status"], "await_pick", "agent driving waits for a named pick");
    assert.equal(drive1["steps"], 0, "no step executed yet");
    assert.equal(drive1["model_asks"], 0, "agent driving asks no model");
    const started = drive1["started"] as Record<string, unknown>;
    assert.equal(started["ok"], true);
    assert.equal(started["attached"], true, "pilot attaches to the host session");
    assert.equal(started["url"], homeUrl, "started reports the host page as-is");
    assert.equal("frames_excluded" in started, false,
      "a page with no cross-origin sub-frame carries no frames_excluded key (old started shape)");
    const pilotOutDir = String(drive1["out_dir"]);
    assert.ok(fs.existsSync(pilotOutDir), "pilot evidence dir exists");
    assert.notEqual(path.resolve(pilotOutDir), path.resolve(sessionOutDir), "pilot evidence dir is independent");
    assert.equal(gotoCalls, 0, "attached start must not re-navigate");
    assert.equal(hostPage(), page0, "drive keeps the host page object");
    assert.equal(await evaluator(page0, () => (globalThis as unknown as Record<string, unknown>)["__afDriveMarker"]), "home",
      "a non-navigating drive keeps the page JS state");
    const events1 = assertBoundedEvents(drive1["events"], "drive#1");
    assert.ok(events1.some((e) => e["type"] === "started" && e["attached"] === true), "started event is captured and bounded");
    assert.ok(events1.some((e) => e["type"] === "step_request" && e["candidate_count"] !== undefined),
      "agent waiting projects candidate count only (never the rows)");
    const pilotRt = (internals.driver as unknown as { rt: PilotRuntime | null }).rt;
    assert.ok(pilotRt !== null, "pilot runtime exists after drive");
    assert.equal(await pilotRt!.page(), page0, "pilot drives the host session page object");

    // ---- 同一 session 只托管一个 driver：再次 drive 复用（不新建第二份账本） ----
    const driveAgain = await request("drive", { goal: "ignored while the driver is live", driver: "agent" });
    assert.equal(driveAgain["ok"], true);
    assert.equal(driveAgain["reused"], true, "a second drive reuses the live driver");
    assert.equal(driveAgain["status"], "await_pick");
    assert.equal(driveAgain["out_dir"], pilotOutDir, "the evidence dir does not change");
    assert.equal(driveAgain["goal_ignored"], true, "a reused driver reports that the request goal was not adopted");
    assert.equal(hostPage(), page0);

    // ---- driveCommand resume{hint}：点名确定性命中 → 点击导航到 detail ----
    const resume1 = await request("driveCommand", { cmd: "resume", hint: "#go" });
    assert.equal(resume1["ok"], true, `resume must drive: ${JSON.stringify(resume1).slice(0, 400)}`);
    assert.equal(resume1["outcome"], "drive");
    assert.equal(resume1["session_id"], RUN_ID);
    assert.equal(resume1["status"], "await_pick", "after the pick the driver waits again (no final signal yet)");
    assert.equal(resume1["url"], detailUrl, "the hint pick navigated the host page");
    assert.equal(gotoCalls, 0, "driving uses page controls, never page.goto");
    assert.equal(hostPage(), page0, "navigation keeps the host page object");
    const resumeEvents = assertBoundedEvents(resume1["events"], "resume#1");
    assert.ok(resumeEvents.some((e) => e["type"] === "command_result" && e["ok"] === true), "resume receipt is projected");
    const executed = resumeEvents.filter((e) => e["type"] === "drive");
    assert.equal(executed.length, 1, "exactly one executed driving step");
    assert.equal(executed[0]!["picked_by"], "rule", "the named hint executes deterministically (zero model)");
    assert.equal(executed[0]!["op"], "click");

    // ---- 停驶等兜底时 session 照常可用：人工补一步，同一 page/URL/表单值保持 ----
    const filled = await request("act", { op: "fill", target: "#note", value: "人工值" });
    assert.equal(filled["ok"], true, `manual fill must work while the pilot waits: ${JSON.stringify(filled).slice(0, 300)}`);
    assert.equal(filled["executed"], true);
    const readValue = await request("read", { selector: "#note", what: "value" });
    assert.equal(readValue["value"], "人工值", "the form value set by the manual step is kept");
    assert.equal(readValue["matched_count"], 1, "a unique selector reports its match count");
    assert.equal("matched_zero" in readValue, false, "a nonzero count never carries matched_zero");
    const readMissing = await request("read", { selector: "#no-such-element", what: "text" });
    assert.equal(readMissing["value"], null, "a missing element reads as null");
    assert.equal(readMissing["matched_count"], 0, "zero hits are reported as a count, not omitted");
    assert.equal(readMissing["matched_zero"], true, "'element absent' is distinguishable from 'element present but empty'");
    assert.equal(hostPage(), page0);
    const midStatus = await request("driveStatus");
    assert.equal(midStatus["status"], "await_pick");
    assert.equal(midStatus["active"], true);
    assert.equal(midStatus["url"], detailUrl, "the pilot sees the same page the session is on");
    assert.equal(midStatus["model_asks"], 0);

    // ---- 第二个 resume 走到声明信号：final_signal_held → 终态 ----
    const resume2 = await request("driveCommand", { cmd: "resume", hint: "#finish" });
    assert.equal(resume2["ok"], true);
    assert.equal(resume2["outcome"], "drive");
    assert.equal(resume2["status"], "done");
    assert.equal(resume2["stop_code"], "final_signal_held", "completion is a verified signal, not a model vote");
    assert.equal(resume2["terminal"], true);
    assert.equal(resume2["url"], doneUrl);
    assert.equal(resume2["session_id"], RUN_ID);
    assert.equal(hostPage(), page0);

    // 已完成的段不再续跑（resume/redirect 仍 drive_terminal）；带新 goal 的 drive 则是**新段**，
    // 那条语义与产物命名在 scenarioSecondSegment 里钉。
    const terminalResume = await request("driveCommand", { cmd: "resume", hint: "#again" });
    assert.equal(terminalResume["ok"], false);
    assert.equal(terminalResume["code"], "drive_terminal", "a terminal driver refuses resume with drive_terminal");
    assert.equal(terminalResume["stop_code"], "final_signal_held");
    assert.equal(typeof terminalResume["reason"], "string");
    assert.ok(String(terminalResume["reason"]).length > 0, "the terminal refusal carries a top-level reason");
    assert.equal("command" in terminalResume, false, "the terminal refusal is not a pilot single-line receipt");
    assert.equal((await request("observe", { max: 10 }))["ok"], true, "the session survives the terminal resume refusal");

    // ---- driveStatus：只读终态摘要 ----
    const status = await request("driveStatus");
    assert.equal(status["ok"], true);
    assert.equal(status["active"], false);
    assert.equal(status["terminal"], true);
    assert.equal(status["status"], "done");
    assert.equal(status["stop_code"], "final_signal_held");
    assert.equal(status["steps"], 2, "two executed driving steps");
    assert.equal(status["model_asks"], 0);
    assert.equal(status["out_dir"], pilotOutDir);
    assert.equal(status["session_id"], RUN_ID);
    assert.equal("handoff_open" in status, false, "a finished drive has no open handoff");

    // done 页 JS 标记：driveClose 之后必须还活着（宿主浏览器没被 pilot 收尾带走）。
    await evaluator(page0, () => {
      (globalThis as unknown as Record<string, unknown>)["__afDoneMarker"] = "survives";
    });

    // ---- driveClose：只终结驾驶，不关宿主浏览器 ----
    const droveClosed = await request("driveClose");
    assert.equal(droveClosed["ok"], true);
    assert.equal(droveClosed["closed"], true);
    assert.equal(droveClosed["session_id"], RUN_ID);
    assert.equal(droveClosed["stop_code"], "final_signal_held");
    const summary = droveClosed["summary"] as Record<string, unknown>;
    assert.ok(summary !== null && typeof summary === "object", "pilot_end summary is projected");
    assert.equal(summary["type"], "pilot_end");
    assert.equal(summary["attached"], true, "the terminal summary marks the attach mode");
    assert.equal(summary["stop_code"], "final_signal_held");
    assert.equal(summary["model_asks"], 0);
    assertBoundedEvents(droveClosed["events"], "driveClose");

    assert.equal(hostPage(), page0, "driveClose does not touch the host session");
    assert.equal(await evaluator(page0, () => (globalThis as unknown as Record<string, unknown>)["__afDoneMarker"]), "survives",
      "driveClose keeps the host page JS state");
    assert.equal(page0.isClosed?.() === true, false, "driveClose must not close the host page");

    const observed = await request("observe", { max: 20 });
    assert.equal(observed["ok"], true, "the session can observe after driveClose");
    assert.equal(observed["url"], doneUrl);
    const acted = await request("act", { op: "click", target: "#again" });
    assert.equal(acted["ok"], true, "the session can act after driveClose");
    assert.equal(acted["executed"], true);
    const clicked = await request("read", { selector: "body", what: "attr", attr: "data-clicked" });
    assert.equal(clicked["value"], "1");

    // ---- 会话自身 close：此刻才关宿主浏览器 ----
    const closeId = 9000;
    assert.equal(await rt.handleLine(JSON.stringify({ id: closeId, type: "close" })), true, "close ends the session");
    const closeResp = responses.find((r) => r["id"] === closeId);
    assert.ok(closeResp !== undefined);
    assert.equal(closeResp!["ok"], true);
    sessionClosed = true;
    assert.equal(internals.holder.session, null, "the session released its browser session");
    let pageClosed = false;
    try {
      pageClosed = page0.isClosed?.() === true;
    } catch {
      pageClosed = true;
    }
    assert.equal(pageClosed, true, "the host browser is closed by the session, not by driveClose");
  } finally {
    if (!sessionClosed) {
      try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ }
    }
  }
}

/* ------------------------------------------------------------------ 场景 7：pilot 动作进会话 --record */

/**
 * P0-1：pilot 的驾驶动作写进会话 `--record` 流（导出器只认一种格式）。
 * agent 驾驶（零模型）点名 `#go` 执行一步 → record 里出现可被 `readRecord` 还原的动作行。
 */
async function scenarioPilotRecord(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  const sessionOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-record-"));
  const recordPath = path.join(sessionOutDir, "actions.jsonl");
  const responses: Array<Record<string, unknown>> = [];
  const sink: SessionSink = { respond: (o) => { responses.push(o); }, log: () => {} };
  const homeUrl = `${origin}/home.html`;
  const rt = new SessionRuntime({
    url: homeUrl,
    hosts: [new URL(homeUrl).hostname],
    outDir: sessionOutDir,
    record: recordPath,
    quiet: true,
    idleTimeoutMs: 0,
    env,
  }, sink, `${RUN_ID}-record`);
  let sessionClosed = false;
  try {
    await rt.start();
    const request = makeClient(rt, responses);
    const started = await request("drive", { goal: "Continue", driver: "agent", max_steps: 2 });
    assert.equal(started["ok"], true);
    assert.equal(started["status"], "await_pick", "agent driver waits for a named target");
    // 记录落点：drive 回答**当场**就能核对（追加写；不必等到 close 才拿到路径）。
    assert.equal(started["record"], recordPath, "drive echoes the record path so the caller can read it mid-run");
    const resumed = await request("driveCommand", { cmd: "resume", hint: "#go" });
    assert.equal(resumed["ok"], true);
    assert.equal(resumed["outcome"], "drive");
    // 口径：动作行是追加写——**close 之前**就该可读，且 pilot 步以 `type:"drive"` 平铺进来。
    const midRun = fs.readFileSync(recordPath, "utf8").trim().split("\n").filter((l) => l !== "");
    assert.ok(midRun.length >= 1, "the record is readable before close (append-only, not buffered until flush)");
    assert.ok(midRun.some((line) => {
      const row = JSON.parse(line) as Record<string, unknown>;
      return row["type"] === "drive" && row["op"] === "click";
    }), "the pilot step lands in the session record as a flat drive row");
    const droveClosed = await request("driveClose");
    assert.equal(droveClosed["ok"], true);

    assert.equal(detectRecordKind(recordPath), "session", "the session record keeps the session format");
    const read = readRecord(recordPath);
    assert.deepEqual(read.problems, [], "the session record parses cleanly after the pilot adapter");
    assert.equal(read.entry, homeUrl, "the open row still supplies the entry page");
    assert.equal(read.actions.length, 1, "the pilot click is one exportable action");
    const action = read.actions[0]!;
    assert.equal(action.op, "click");
    assert.equal(action.ok, true);
    assert.equal(action.changed, true);
    assert.ok(String(action.url).includes("detail.html"), "the action carries its landing URL");
    assert.ok(Array.isArray(action.observe_hints) && (action.observe_hints as string[]).includes("#go"),
      "the record carries the copyable hint candidates");

    const closeId = 9001;
    assert.equal(await rt.handleLine(JSON.stringify({ id: closeId, type: "close" })), true);
    sessionClosed = true;
  } finally {
    if (!sessionClosed) {
      try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ }
    }
  }
}

/** 证明分层：会话面 `driveCommand finish{signal}` 能到达 pilot，summary 记 agent_declared。 */
async function scenarioAgentDeclaredFinish(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  const sessionOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-finish-"));
  const responses: Array<Record<string, unknown>> = [];
  const sink: SessionSink = { respond: (o) => { responses.push(o); }, log: () => {} };
  const homeUrl = `${origin}/home.html`;
  const rt = new SessionRuntime({
    url: homeUrl, hosts: [new URL(homeUrl).hostname], outDir: sessionOutDir,
    quiet: true, idleTimeoutMs: 0, env,
  }, sink, `${RUN_ID}-finish`);
  let sessionClosed = false;
  try {
    await rt.start();
    const request = makeClient(rt, responses);
    const started = await request("drive", { goal: "Continue", driver: "agent", max_steps: 2 });
    assert.equal(started["ok"], true);
    assert.equal((await request("driveCommand", { cmd: "resume", hint: "#go" }))["outcome"], "drive");
    const finished = await request("driveCommand", { cmd: "finish", signal: { css_exists: "#detail" } });
    assert.equal(finished["ok"], true, `finish signal must reach the pilot (${JSON.stringify(finished)})`);
    assert.equal(finished["outcome"], "close");
    const command = finished["command"] as Record<string, unknown>;
    assert.equal(command["ok"], true);
    assert.equal(command["signal_held"], true, "the receipt carries the held signal fact");
    const closed = await request("driveClose");
    const summary = closed["summary"] as Record<string, unknown>;
    assert.equal(summary["verified"], false, "agent-declared completion is not verified");
    assert.equal(summary["proof"], "agent_declared", "the evidence source survives the session layer");
    assert.equal("degraded" in summary, false, "a healthy run carries no degraded key in the close summary");
    const status = await request("driveStatus");
    assert.equal(status["proof"], "agent_declared", "drive_status exposes the terminal proof source");
    assert.equal(status["verified"], false);
    assert.equal(status["supervision"], "rescue", "status exposes the default supervision level");
    assert.equal("degraded" in status, false, "a healthy run carries no degraded key");
    assert.equal(await rt.handleLine(JSON.stringify({ id: 9101, type: "close" })), true);
    sessionClosed = true;
  } finally {
    if (!sessionClosed) {
      try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ }
    }
  }
}

/** 降级可见的正向会话链路：provider 不可达 → 停因交接 → drive_status/close 都带 degraded。 */
async function scenarioProviderDegradedStatus(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  const sessionOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-degraded-"));
  const responses: Array<Record<string, unknown>> = [];
  const sink: SessionSink = { respond: (o) => { responses.push(o); }, log: () => {} };
  const homeUrl = `${origin}/home.html`;
  const rt = new SessionRuntime({
    url: homeUrl, hosts: [new URL(homeUrl).hostname], outDir: sessionOutDir,
    quiet: true, idleTimeoutMs: 0, env,
  }, sink, `${RUN_ID}-degraded`);
  let sessionClosed = false;
  try {
    await rt.start();
    const request = makeClient(rt, responses);
    const started = await request("drive", {
      goal: "zerblonix frobnicate", max_steps: 2,
      policy: { completion: { attest: true }, budget: { max_steps: 2 } },
    });
    assert.equal(started["stop_code"], "no_model_runtime", "an unreachable provider stops honestly");
    const status = await request("driveStatus");
    const degraded = status["degraded"] as Record<string, unknown> | undefined;
    assert.ok(degraded !== undefined, "drive_status exposes the degraded fact");
    assert.equal(degraded!["reason"], "provider_degraded");
    assert.equal(status["supervision"], "rescue");
    const closed = await request("driveClose");
    const summary = closed["summary"] as Record<string, unknown>;
    const summaryDegraded = summary["degraded"] as Record<string, unknown> | undefined;
    assert.equal(summaryDegraded?.["reason"], "provider_degraded", "drive_close carries the same fact");
    assert.equal(summary["supervision"], "rescue");
    assert.equal(await rt.handleLine(JSON.stringify({ id: 9201, type: "close" })), true);
    sessionClosed = true;
  } finally {
    if (!sessionClosed) {
      try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ }
    }
  }
}

/** 计数穿越会话投影：空池弃权 → driveClose.summary.abstains，retries/precondition 不出现。 */
async function scenarioSessionAccounting(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  const sessionOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-account-"));
  const responses: Array<Record<string, unknown>> = [];
  const sink: SessionSink = { respond: (o) => { responses.push(o); }, log: () => {} };
  const url = `${origin}/empty.html`;
  const rt = new SessionRuntime({
    url, hosts: [new URL(url).hostname], outDir: sessionOutDir, quiet: true, idleTimeoutMs: 0, env,
  }, sink, `${RUN_ID}-account`);
  let sessionClosed = false;
  try {
    await rt.start();
    const request = makeClient(rt, responses);
    const started = await request("drive", {
      goal: "zerblonix frobnicate", max_steps: 2,
      policy: { completion: { attest: true }, budget: { max_steps: 2 } },
    });
    assert.equal(started["ok"], true);
    const closed = await request("driveClose");
    const summary = closed["summary"] as Record<string, unknown>;
    assert.equal(summary["abstains"], 1, "the abstain count survives the session projection");
    assert.equal("retries" in summary, false);
    assert.equal("precondition_named" in summary, false);
    const effective = summary["effective_policy"] as Record<string, unknown>;
    assert.equal((effective["completion"] as Record<string, unknown>)["attest"], true,
      "the compact effective policy reaches the session summary");
    assert.equal(await rt.handleLine(JSON.stringify({ id: 9301, type: "close" })), true);
    sessionClosed = true;
  } finally {
    if (!sessionClosed) {
      try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ }
    }
  }
}

/** 真实会话正例：retry 计数与 precondition 计数都穿过 driveClose.summary。 */
async function scenarioSessionCountPositive(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  for (const [pagePath, goal, key] of [
    ["/retry.html", "Zorb details", "retries"],
    ["/covered.html", "确认筛选", "precondition_named"],
  ] as const) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-count-"));
    const responses: Array<Record<string, unknown>> = [];
    const sink: SessionSink = { respond: (o) => { responses.push(o); }, log: () => {} };
    const url = `${origin}${pagePath}`;
    const rt = new SessionRuntime({
      url, hosts: [new URL(url).hostname], outDir: dir, quiet: true, idleTimeoutMs: 0, env,
    }, sink, `${RUN_ID}-count-${key}`);
    let closed = false;
    try {
      await rt.start();
      const request = makeClient(rt, responses);
      const started = await request("drive", { goal, max_steps: 4 });
      assert.equal(started["ok"], true);
      const summary = (await request("driveClose"))["summary"] as Record<string, unknown>;
      assert.equal(summary[key], 1, `${key} survives the real session projection (${JSON.stringify(summary)})`);
      assert.equal(await rt.handleLine(JSON.stringify({ id: 9401, type: "close" })), true);
      closed = true;
    } finally {
      if (!closed) { try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ } }
    }
  }
}

/**
 * 账号墙授权面的**用户可达性**：`--allow-login-wall`（`SessionOptions.allowLoginWall`）是
 * operator 层声明，映射到 `PilotOptions.appPolicy`（app/engine 授权层）。两条臂：
 *   ① 未授权 → 停在墙前（`off_task_page` + `stop_reason:account_wall_after`、零驾驶步），
 *      解锁文案只说**可达**的两条路（resume 点名 / `--allow-login-wall`），不提桥面
 *      `drive.policy`（那串会被 `pilotCallerPolicyProblem` 拒）；
 *   ② 授权 → 守卫放行，agent 驾驶照常进入等待点名的正常态。
 */
async function scenarioSessionLoginWall(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  const url = `${origin}/login.html`;
  const open = async (allow: boolean): Promise<{ rt: SessionRuntime; request: Request; responses: Array<Record<string, unknown>> }> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-wall-"));
    const responses: Array<Record<string, unknown>> = [];
    const sink: SessionSink = { respond: (o) => { responses.push(o); }, log: () => {} };
    const rt = new SessionRuntime({
      url, hosts: [new URL(url).hostname], outDir: dir, quiet: true, idleTimeoutMs: 0, env,
      ...(allow ? { allowLoginWall: true } : {}),
    }, sink, `${RUN_ID}-wall-${allow ? "on" : "off"}`);
    await rt.start();
    return { rt, request: makeClient(rt, responses), responses };
  };

  // ① 未授权：停在墙前。
  const off = await open(false);
  try {
    const drive = await off.request("drive", { goal: "Open the dashboard", driver: "agent", max_steps: 2 });
    assert.equal(drive["stop_code"], "off_task_page", "an undeclared login wall is not driven");
    const handoff = drive["handoff"] as Record<string, unknown>;
    assert.equal(handoff["stop_reason"], "account_wall_after", "the derived cause names the wall");
    assert.equal(handoff["route_kind"], "account-wall", "page route is surfaced");
    const wall = handoff["wall"] as Record<string, unknown> | undefined;
    assert.ok(wall !== undefined, "the wall face (host+path) reaches the session response");
    assert.equal(typeof wall["host"], "string", "wall host is a string (same-origin wall = empty)");
    assert.ok(String(wall["path"]).includes("login"),
      `wall path names the login page: ${JSON.stringify(wall)}`);
    const unblock = handoff["what_would_unblock"] as string[];
    assert.ok(unblock.some((h) => h.includes("--allow-login-wall")),
      `unblock names the reachable authorization: ${JSON.stringify(unblock)}`);
    assert.equal(unblock.some((h) => h.includes("drive.policy")), false,
      `unblock must not point at the caller-level key (rejected by the contract): ${JSON.stringify(unblock)}`);
    const events = (drive["events"] as Array<Record<string, unknown>> | undefined) ?? [];
    assert.equal(events.some((e) => e["type"] === "drive"), false, "zero driving steps on the wall");
  } finally {
    try { await off.rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ }
  }

  // ② 授权：同一页不再被拦（agent 驾驶于是回到"等待点名"的正常态）。
  const on = await open(true);
  try {
    const drive = await on.request("drive", { goal: "Open the dashboard", driver: "agent", max_steps: 2 });
    assert.equal(drive["status"], "await_pick", "the declared wall is drivable");
    assert.notEqual(drive["stop_code"], "off_task_page", "no wall stop after the declaration");
  } finally {
    try { await on.rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ }
  }
}

/**
 * 动作前登录墙咨询（会话面两臂 + 边界）：
 *   off（缺省）→ 与今天逐字节相同（handoff + `stop_reason:account_wall_before`、无 `consult` 键）；
 *   ask → `status:"consult"`（无 `stop_code`）→ approve 后同一元素执行（event 带 `wall_approved`）；
 *   reject/超时 → 落原停因、零动作；每段第 5 次直接落停因；allow 优先 → 不问。
 */
async function scenarioSessionLoginWallConsult(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  const stub = await startLoginWallDecisionStub();
  // `resolveProviderSpec` 读进程 env（app 面不把 env 透传给 provider）；本场景临时指向本地桩。
  const saved = {
    base: process.env.AMBERFLOW_DECISION_BASE_URL,
    key: process.env.AMBERFLOW_DECISION_API_KEY,
    model: process.env.AMBERFLOW_DECISION_MODEL,
  };
  process.env.AMBERFLOW_DECISION_BASE_URL = stub.origin;
  process.env.AMBERFLOW_DECISION_API_KEY = "unused-lane-key";
  process.env.AMBERFLOW_DECISION_MODEL = "unused-lane-model";
  const wallEnv = { ...env };
  const open = async (extra: Record<string, unknown> = {}): Promise<{ rt: SessionRuntime; request: Request }> => {
    const responses: Array<Record<string, unknown>> = [];
    const rt = new SessionRuntime({
      url: `${origin}/wall-gate.html`, hosts: [new URL(origin).hostname],
      outDir: fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-consult-")),
      quiet: true, idleTimeoutMs: 0, env: wallEnv, ...extra,
    }, { respond: (o) => { responses.push(o); }, log: () => {} }, `${RUN_ID}-consult-${Math.random().toString(36).slice(2)}`);
    await rt.start();
    return { rt, request: makeClient(rt, responses) };
  };
  const wallDrive = { goal: "Enter the customer console", driver: "model" as const, max_steps: 3 };
  try {
    // ① off（缺省）：既有 handoff，无 consult 键。
    {
      const { rt, request } = await open();
      try {
        const drive = await request("drive", wallDrive);
        assert.equal(drive["status"], "handoff");
        assert.equal(drive["stop_code"], "off_task_page");
        assert.equal("consult" in drive, false, "off 不产生 consult 键");
        const handoff = drive["handoff"] as Record<string, unknown>;
        assert.equal(handoff["stop_reason"], "account_wall_before");
        assert.equal(drive["steps"], 0);
        assert.equal(((drive["events"] as Array<Record<string, unknown>>) ?? []).some((e) => e["type"] === "drive"), false);
      } finally { await rt.finish("eof"); }
    }
    // ② shadow：复用 intervention-shadow 写 rescue-shadow.json；响应形状不变、不挂起。
    {
      const { rt, request } = await open({ consultLoginWall: "shadow" });
      try {
        const drive = await request("drive", wallDrive);
        assert.equal(drive["status"], "handoff", "shadow 不挂起");
        assert.equal(drive["stop_code"], "off_task_page");
        assert.equal("consult" in drive, false, "shadow 响应形状不变（无 consult 键）");
        assert.equal(drive["steps"], 0, "shadow 不耗驾驶步");
        await request("driveClose");
        const sidecar = JSON.parse(fs.readFileSync(path.join(String(drive["out_dir"]), "rescue-shadow.json"), "utf-8")) as Array<Record<string, unknown>>;
        assert.equal(sidecar.length, 1, "影子只记一条");
        const req = sidecar[0]!["request"] as Record<string, unknown>;
        assert.equal(typeof req["request_id"], "string");
        assert.equal(req["kind"], "login_wall");
        assert.equal((req["why_stuck"] as Record<string, unknown>)["stop_code"], "account_wall_before");
      } finally { await rt.finish("eof"); }
    }
    // ③ ask + approve：consult（无 stop_code）→ 同一元素执行（wall_approved）。
    {
      const { rt, request } = await open({ consultLoginWall: "ask" });
      try {
        const drive = await request("drive", wallDrive);
        assert.equal(drive["ok"], true);
        assert.equal(drive["status"], "consult", `ask 先挂起等批准：${JSON.stringify(drive).slice(0, 300)}`);
        assert.equal("stop_code" in drive, false, "consult 不是停因");
        assert.equal(drive["steps"], 0, "consult 不耗驾驶步");
        const consult = drive["consult"] as Record<string, unknown>;
        assert.equal(consult["kind"], "login_wall");
        assert.deepEqual(consult["answer_set"], ["approve", "reject"]);
        const blocked = await request("driveCommand", { cmd: "resume", hint: "#signin" });
        assert.equal(blocked["code"], "consult_open", "consult 期间只放行 answer/redirect/abort");
        const answered = await request("driveCommand", { cmd: "answer", consult_id: consult["id"], answer: "approve" });
        assert.equal(answered["ok"], true);
        assert.equal(answered["outcome"], "drive", "approve 回到驾驶轮执行");
        assert.equal(answered["steps"], 1, "批准后那一步正常计 1");
        const driveRows = ((answered["events"] as Array<Record<string, unknown>>) ?? []).filter((e) => e["type"] === "drive");
        assert.equal(driveRows.length, 1);
        assert.equal(driveRows[0]!["wall_approved"], true, "事件带 wall_approved");
        assert.equal(driveRows[0]!["route_kind"], "account-wall");
        assert.equal(answered["stop_code"], "off_task_page", "点进登录页后按页面级墙停");
        assert.equal(((answered["handoff"] as Record<string, unknown>)?.["stop_reason"]), "account_wall_after");
        const fulfilled = pilotsTraceOf(String(answered["out_dir"]))
          .filter((l) => l["type"] === "rescue_outcome" && l["request_id"] === consult["id"]);
        assert.equal(fulfilled.length, 1, "trace 里同 id 有且只有一条 rescue_outcome");
        assert.equal(fulfilled[0]!["status"], "fulfilled", "approve = fulfilled");
        assert.equal(fulfilled[0]!["i"], Number(String(consult["id"]).split(":").pop()),
          "trace 行号 = rescue 的 run 级序号（同段内单调、可与 request_id 末段对齐）");
        assert.ok(Number(fulfilled[0]!["i"]) >= 1, "行号从 1 起（不再是恒 0）");
      } finally { await rt.finish("eof"); }
    }
    // ④ ask + reject：落原停因、零动作、steps 不变。
    {
      const { rt, request } = await open({ consultLoginWall: "ask" });
      try {
        const drive = await request("drive", wallDrive);
        const consult = drive["consult"] as Record<string, unknown>;
        const rejected = await request("driveCommand", { cmd: "answer", consult_id: consult["id"], answer: "reject" });
        assert.equal(rejected["ok"], true);
        assert.equal(rejected["outcome"], "stay");
        assert.equal((rejected["command"] as Record<string, unknown>)["answer"], "rejected");
        const status = await request("driveStatus");
        assert.equal(status["status"], "handoff");
        assert.equal(status["stop_code"], "off_task_page");
        assert.equal((status["handoff_open"] as Record<string, unknown>)["stop_reason"], "account_wall_before");
        assert.equal(status["steps"], 0, "reject 零动作");
        const declined = pilotsTraceOf(String(status["out_dir"]))
          .filter((l) => l["type"] === "rescue_outcome" && l["request_id"] === consult["id"]);
        assert.equal(declined.length, 1);
        assert.equal(declined[0]!["status"], "declined");
        assert.equal(declined[0]!["reason"], OUTCOME_TEXTS.declined, "declined 经 OUTCOME_TEXTS 映射");
      } finally { await rt.finish("eof"); }
    }
    // ⑤ ask + 超时（120s）：consult_expired，落原停因、不挂住。
    {
      const { rt, request } = await open({ consultLoginWall: "ask" });
      try {
        const drive = await request("drive", wallDrive);
        const consult = drive["consult"] as Record<string, unknown>;
        const realNow = Date.now;
        Date.now = () => realNow() + 121_000;
        let expired: Record<string, unknown>;
        try {
          expired = await request("driveCommand", { cmd: "answer", consult_id: consult["id"], answer: "approve" });
        } finally { Date.now = realNow; }
        assert.equal(expired["ok"], false);
        assert.equal((expired["command"] as Record<string, unknown>)["code"], "consult_expired");
        const status = await request("driveStatus");
        assert.equal(status["stop_code"], "off_task_page");
        assert.equal(status["steps"], 0);
        assert.equal((status["handoff_open"] as Record<string, unknown>)["stop_reason"], "account_wall_before");
        const timedOut = pilotsTraceOf(String(status["out_dir"]))
          .filter((l) => l["type"] === "rescue_outcome" && l["request_id"] === consult["id"]);
        assert.equal(timedOut.length, 1);
        assert.equal(timedOut[0]!["status"], "timeout");
        assert.equal(timedOut[0]!["reason"], OUTCOME_TEXTS.timeout, "timeout 经 OUTCOME_TEXTS 映射");
      } finally { await rt.finish("eof"); }
    }
    // ⑥ 每段第 5 次：直接落停因，不再问。
    {
      const { rt, request } = await open({ consultLoginWall: "ask" });
      try {
        const internals = rt as unknown as SessionInternals & {
          driverFor(): { start(req: Record<string, unknown>): Promise<unknown>; rt: { consultCounts: Map<string, number> } | null };
        };
        const driver = internals.driverFor();
        await driver.start({ goal: wallDrive.goal, driver: "model", max_steps: 3 });
        assert.ok(driver.rt !== null);
        driver.rt!.consultCounts.set("login_wall", 4);
        const drive = await request("drive", wallDrive);
        assert.equal(drive["status"], "handoff");
        assert.equal(drive["stop_code"], "off_task_page");
        assert.equal("consult" in drive, false, "第 5 次不再打开 consult");
        assert.equal((drive["handoff"] as Record<string, unknown>)["stop_reason"], "account_wall_before");
      } finally { await rt.finish("eof"); }
    }
    // ⑧ 滚段：consult 随旧段作废并计入 previous_* 证据，不跨段挂起。
    {
      const { rt, request } = await open({ consultLoginWall: "ask" });
      try {
        const first = await request("drive", wallDrive);
        assert.equal(first["status"], "consult");
        assert.equal((await request("driveCommand", { cmd: "abort" }))["outcome"], "close",
          "consult 期间允许 abort（旧段带未决 consult 收尾）");
        const rolled = await request("drive", { goal: "second leg", driver: "model", max_steps: 3 });
        assert.equal(rolled["segment"], 2, "带新 goal = 新段");
        assert.equal(rolled["previous_stop_code"], "off_task_page", "旧段 consult 按原停因记入 previous 证据");
        assert.equal("previous_handoff" in rolled, false, "consult 不是交接，不回显 previous_handoff");
        assert.equal(rolled["status"], "consult", "新段自己的 consult 照常打开（旧段的不跨段挂起）");
        const oldConsult = first["consult"] as Record<string, unknown>;
        const consult = rolled["consult"] as Record<string, unknown>;
        assert.equal(typeof consult["id"], "string");
        assert.notEqual(consult["id"], oldConsult["id"], "新段 consult 是新的 rescue 请求（旧段的不跨段挂起）");
      } finally { await rt.finish("eof"); }
    }
    // ⑦ allow 优先：allow_login_wall=true + ask → 不问、直接放行。
    {
      const { rt, request } = await open({ consultLoginWall: "ask", allowLoginWall: true });
      try {
        const drive = await request("drive", wallDrive);
        assert.equal("consult" in drive, false, "allow 优先：永不问");
        assert.equal(drive["steps"], 1, "墙候选被直接执行");
        const driveRows = ((drive["events"] as Array<Record<string, unknown>>) ?? []).filter((e) => e["type"] === "drive");
        assert.equal(driveRows[0]?.["wall_approved"], undefined, "直接执行不是「批准后执行」");
      } finally { await rt.finish("eof"); }
    }
  } finally {
    for (const [k, v] of [["AMBERFLOW_DECISION_BASE_URL", saved.base], ["AMBERFLOW_DECISION_API_KEY", saved.key], ["AMBERFLOW_DECISION_MODEL", saved.model]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    await stub.close();
  }
}

/** W-INTENT-1a：intent 事实穿过真实 session 到 drive_close.summary。 */
async function scenarioSessionIntent(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-intent-"));
  const responses: Array<Record<string, unknown>> = [];
  const sink: SessionSink = { respond: (o) => { responses.push(o); }, log: () => {} };
  const rt = new SessionRuntime({ url: `${origin}/intent.html`, hosts: [new URL(origin).hostname], outDir: dir, quiet: true, idleTimeoutMs: 0, env }, sink, `${RUN_ID}-intent`);
  let closed = false;
  try {
    await rt.start();
    const request = makeClient(rt, responses);
    await request("drive", {
      goal: "Open detail", final_signal: { css_exists: "#detail-link" }, max_steps: 1,
      intent: { constraints: [{ key: "rating", op: "gt", value: 4.6,
        probe: { selector: "#rating-options", parse: "number_max" } }] },
    });
    const summary = (await request("driveClose"))["summary"] as Record<string, unknown>;
    const intent = summary["intent"] as Record<string, unknown>;
    assert.equal(intent["status"], "violated", "the intent fact reaches drive_close.summary");
    assert.equal((intent["constraints"] as Array<Record<string, unknown>>)[0]?.["status"], "violated");
    assert.equal(await rt.handleLine(JSON.stringify({ id: 9601, type: "close" })), true);
    closed = true;
  } finally {
    if (!closed) { try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ } }
  }
}

/** 终点见证穿过真实 session：consult → answer approve → verified。 */
async function scenarioSessionAttest(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-attest-"));
  const responses: Array<Record<string, unknown>> = [];
  const sink: SessionSink = { respond: (o) => { responses.push(o); }, log: () => {} };
  const url = `${origin}/home.html`;
  const rt = new SessionRuntime({ url, hosts: [new URL(url).hostname], outDir: dir, quiet: true, idleTimeoutMs: 0, env }, sink, `${RUN_ID}-attest`);
  let closed = false;
  try {
    await rt.start();
    const request = makeClient(rt, responses);
    const started = await request("drive", {
      goal: "Continue", final_signal: { css_exists: "#detail" }, max_steps: 2,
      policy: { completion: { attest: true } },
    });
    const consult = started["consult"] as Record<string, unknown> | undefined;
    assert.ok(consult !== undefined, "the session surfaces the attest consult");
    assert.equal(consult!["kind"], "attest");
    const answered = await request("driveCommand", {
      cmd: "answer", consult_id: String(consult!["id"]), answer: "approve",
    });
    assert.equal(answered["ok"], true, "answer command accepted (" + JSON.stringify(answered) + ")");
    const summary = (await request("driveClose"))["summary"] as Record<string, unknown>;
    assert.equal(summary["verified"], true, "approved attest is verified (" + JSON.stringify(summary) + ")");
    assert.equal(await rt.handleLine(JSON.stringify({ id: 9501, type: "close" })), true);
    closed = true;
  } finally {
    if (!closed) { try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ } }
  }
}

/* ------------------------------------------------------------------ 场景 2：交接打开时的互证 */

/**
 * 交接（handoff）打开时 session 照常可用：零模型造一个确定性停因（任务页漂移
 * off_task_page）→ 停驶交接 → session 的 observe/act/read 在交接期间可用 →
 * finish（redirect 已作废段级声明，无信号可复用）= 单行被拒（outcome=stay，会话不杀）→ redirect 回任务页解除。
 */
async function scenarioHandoffPlay(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  const sessionOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-handoff-"));
  const responses: Array<Record<string, unknown>> = [];
  const sink: SessionSink = { respond: (o) => { responses.push(o); }, log: () => {} };
  const homeUrl = `${origin}/home.html`;
  const detailUrl = `${origin}/detail.html`;
  const rt = new SessionRuntime({
    url: homeUrl,
    hosts: [new URL(homeUrl).hostname],
    outDir: sessionOutDir,
    quiet: true,
    idleTimeoutMs: 0,
    env,
  }, sink, "verify-session-drive-handoff");
  let closed = false;
  try {
    await rt.start();
    const request = makeClient(rt, responses);
    const internals = rt as unknown as SessionInternals;
    const hostPage = (): AnyPage => {
      const session = internals.holder.session;
      assert.ok(session !== null, "handoff: host browser session exists");
      return session!.page;
    };
    const page0 = hostPage();

    const drive = await request("drive", {
      goal: "zerblonix frobnicate", driver: "agent",
      expect_url: "/home.html",
      final_signal: { url_contains: "/never-holds.html" },
      max_steps: 4,
    });
    assert.equal(drive["ok"], true);
    assert.equal(drive["status"], "await_pick");

    // 同 host 改道到非任务页：驾驶前的 expect_url 守卫确定性停 off_task_page 并交接。
    const drifted = await request("driveCommand", { cmd: "redirect", url: detailUrl });
    assert.equal(drifted["ok"], true);
    assert.equal(drifted["outcome"], "drive");
    assert.equal(drifted["status"], "handoff", "URL drift stops into a handoff");
    assert.equal(drifted["stop_code"], "off_task_page");
    const handoff = drifted["handoff"] as Record<string, unknown>;
    assert.ok(handoff !== null && typeof handoff === "object", "handoff block is projected");
    assert.equal(handoff["stop_code"], "off_task_page", "handoff reuses the pilot-contract stop codes");
    assert.equal(handoff["expect_url"], "/home.html",
      "the declared expect_url is a top-level fact — the off_task_page advice says 'deviated from --expect-url'");
    assert.equal(typeof handoff["step_id"], "number", "handoff carries the step id");
    assert.equal(typeof (handoff["why_stuck"] as Record<string, unknown>)["summary"], "string", "why_stuck summary is bounded text");
    const unblock = handoff["what_would_unblock"] as string[];
    assert.ok(Array.isArray(unblock) && unblock.length > 0 && unblock.length <= 3, "unblock hints are bounded");
    assert.ok(unblock.some((h) => h.includes("redirect")), "unblock names the deterministic recovery");
    assert.equal(handoff["final_signal"], null,
      "the redirect voided the declared final signal: the handoff no longer echoes it");
    assert.equal("signal_source" in handoff, false,
      "a voided declaration leaves no signal_source (this context declares no end state)");
    assert.equal("weak_picks" in handoff, false,
      "no sub-floor model vote (agent driving asks no model) = no weak_picks key");
    assert.equal("frames_excluded" in handoff, false,
      "no cross-origin sub-frame = no frames_excluded key (old handoff shape)");
    // 现场事实三项的顶层承载与证据块同源（此停因没有动作，账本与池窗口不出现；禁选恒在）。
    const driftEvidence = (handoff["why_stuck"] as Record<string, unknown>)["evidence"] as Record<string, unknown>;
    assert.deepEqual(handoff["forbidden"], driftEvidence["forbidden"], "forbidden refs are top-level and match evidence");
    assert.equal("ledger" in handoff, false, "no executed step = no ledger key");
    assert.equal(handoff["pool_window"], driftEvidence["pool_window"], "pool window top-level matches evidence (absent when no pool)");
    const driftView = projectHandoff(handoff as unknown as PilotHandoff);
    assert.deepEqual(driftView["forbidden"], handoff["forbidden"], "the projection carries forbidden refs");
    const driftEvents = assertBoundedEvents(drifted["events"], "handoff/drift");
    const handoffEvent = driftEvents.find((e) => e["type"] === "handoff") as Record<string, unknown> | undefined;
    assert.ok(handoffEvent !== undefined, "the handoff event is projected into events[]");
    const eventHandoff = handoffEvent["handoff"] as Record<string, unknown> | undefined;
    assert.ok(eventHandoff !== undefined, "the events[] handoff row carries the full handoff block");
    assert.equal(eventHandoff["stop_code"], "off_task_page", "the event handoff block states the same stop code");
    assert.equal(eventHandoff["step_id"], handoff["step_id"], "the event and the response block are the same fact");

    // 交接打开 = pilot 暂停；session 的 observe/act/read 必须照常可用（同一 page）。
    const observed = await request("observe", { max: 20 });
    assert.equal(observed["ok"], true, "the session can observe while a handoff is open");
    assert.equal(observed["url"], detailUrl);
    const filled = await request("act", { op: "fill", target: "#note", value: "交接中的人工步" });
    assert.equal(filled["ok"], true, "the session can act while a handoff is open");
    assert.equal(filled["executed"], true);
    assert.equal((await request("read", { selector: "#note", what: "value" }))["value"], "交接中的人工步");
    assert.equal(hostPage(), page0);
    const openStatus = await request("driveStatus");
    assert.equal(openStatus["status"], "handoff");
    assert.equal(openStatus["active"], true);
    assert.equal((openStatus["handoff_open"] as Record<string, unknown>)["stop_code"], "off_task_page",
      "status exposes the open handoff");
    assert.equal("handoff" in openStatus, false, "the read-only echo keeps its own key (no new handoff happened)");

    // ---- 未决交接 + **不带 goal** 的 drive：显式 handoff_open（无 goal_ignored） ----
    const stepsBefore = Number(openStatus["steps"]);
    const noGoalDrive = await request("drive", { driver: "agent" });
    assert.equal(noGoalDrive["ok"], false, "drive without a goal while a handoff is open is an explicit refusal");
    assert.equal(noGoalDrive["code"], "handoff_open", "the refusal names the open handoff");
    assert.equal(noGoalDrive["session_id"], "verify-session-drive-handoff");
    assert.equal(noGoalDrive["reused"], true, "the compat reuse fact stays visible");
    assert.equal("goal_ignored" in noGoalDrive, false, "no goal was sent, so goal_ignored must not appear");
    assert.equal(noGoalDrive["status"], "handoff");
    assert.equal(noGoalDrive["stop_code"], "off_task_page");
    assert.equal(noGoalDrive["steps"], stepsBefore, "no silent extra driving step");
    assert.equal("handoff" in noGoalDrive, false,
      "the open-handoff echo is NOT renamed to handoff (that key means a newly opened handoff)");
    const echoed = noGoalDrive["handoff_open"] as Record<string, unknown>;
    assert.ok(echoed !== null && typeof echoed === "object", "the open handoff is echoed structurally");
    assert.equal(echoed["stop_code"], "off_task_page", "the echo carries the open stop code");
    assert.equal(typeof echoed["step_id"], "number", "the echo carries the handoff step");
    assert.equal(typeof echoed["goal_digest"], "string", "the echo carries the active goal digest");
    const next = noGoalDrive["next"] as string[];
    assert.ok(Array.isArray(next)
      && next.some((s) => s.includes("driveCommand")) && next.some((s) => s.includes("new goal")),
      "next names both ways forward (continue this handoff / send a new goal for the next segment)");
    assert.equal((await request("driveStatus"))["status"], "handoff", "the handoff stays open and unchanged");
    assert.equal(hostPage(), page0, "the refused drive touches nothing");

    // 段级声明已被上面的 redirect 作废：裸 finish 无信号可复用，只是单行被拒（交接保持打开，不杀会话）。
    const refused = await request("driveCommand", { cmd: "finish" });
    assert.equal(refused["ok"], false);
    assert.equal(refused["outcome"], "stay");
    assert.equal(refused["code"], "config_error",
      "after the redirect voided the declaration, a bare finish needs an explicit signal");
    assert.equal(typeof refused["reason"], "string");
    assert.ok(String(refused["reason"]).length > 0, "a single-line refusal promotes its reason to the top level");
    assert.equal((await request("driveStatus"))["status"], "handoff", "the handoff stays open after the refusal");

    // redirect 回任务页：守卫放行，驾驶重新可继续。
    const back = await request("driveCommand", { cmd: "redirect", url: homeUrl });
    assert.equal(back["ok"], true);
    assert.equal(back["outcome"], "drive");
    assert.notEqual(back["stop_code"], "off_task_page", "back on the task page the drift guard releases");
    assert.equal(hostPage(), page0);

    const droveClosed = await request("driveClose");
    assert.equal(droveClosed["ok"], true);
    assert.equal(droveClosed["closed"], true, "driveClose closes the driving face");
    assert.equal(hostPage(), page0, "driveClose keeps the host session alive");
    const afterClose = await request("observe", { max: 10 });
    assert.equal(afterClose["ok"], true, "the session still works after driveClose");

    closed = true;
    assert.equal(await rt.handleLine(JSON.stringify({ id: 9100, type: "close" })), true);
    assert.equal(internals.holder.session, null);
  } finally {
    if (!closed) {
      try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ }
    }
  }
}

/* ------------------------------------------------------------------ 场景 2b：未声明完成判据的显式警告 */

/** 一次「声明面 → 停驶交接」的最小走法（agent 驾驶、零模型）；返回行为指纹与三处交接摘要。 */
async function unjudgedRun(
  env: NodeJS.ProcessEnv, origin: string, declare: Record<string, unknown>, runId: string,
): Promise<{ stopCode: string; steps: number; fingerprint: string[]; summaries: string[] }> {
  const sessionOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-unjudged-"));
  const responses: Array<Record<string, unknown>> = [];
  const sink: SessionSink = { respond: (o) => { responses.push(o); }, log: () => {} };
  const homeUrl = `${origin}/home.html`;
  const detailUrl = `${origin}/detail.html`;
  const rt = new SessionRuntime({
    url: homeUrl,
    hosts: [new URL(homeUrl).hostname],
    outDir: sessionOutDir,
    quiet: true,
    idleTimeoutMs: 0,
    env,
  }, sink, runId);
  let closed = false;
  try {
    await rt.start();
    const request = makeClient(rt, responses);
    const drive = await request("drive", {
      goal: "zerblonix frobnicate", driver: "agent", expect_url: "/home.html", max_steps: 4, ...declare,
    });
    assert.equal(drive["ok"], true, `drive must start: ${JSON.stringify(drive)}`);
    assert.equal(drive["status"], "await_pick", "agent driving waits for a named pick");
    // 同 host 改道到非任务页：驾驶前的 expect_url 守卫确定性停 off_task_page 并交接。
    const drifted = await request("driveCommand", { cmd: "redirect", url: detailUrl });
    assert.equal(drifted["ok"], true);
    assert.equal(drifted["outcome"], "drive");
    const handoff = drifted["handoff"] as Record<string, unknown> | undefined;
    assert.ok(handoff !== undefined, "the stop projects a handoff block");
    const summaries = [String((handoff["why_stuck"] as Record<string, unknown>)["summary"])];
    const events = assertBoundedEvents(drifted["events"], "unjudged/drift");
    const eventHandoff = events.find((e) => e["type"] === "handoff") as Record<string, unknown> | undefined;
    assert.ok(eventHandoff !== undefined, "the handoff event is projected into events[]");
    summaries.push(String(
      ((eventHandoff["handoff"] as Record<string, unknown>)["why_stuck"] as Record<string, unknown>)["summary"]));
    const status = await request("driveStatus");
    const open = status["handoff_open"] as Record<string, unknown> | undefined;
    assert.ok(open !== undefined, "status echoes the open handoff");
    summaries.push(String((open["why_stuck"] as Record<string, unknown>)["summary"]));
    // 行为指纹：只取动作面事实（类型/动作/目标/步/成败/落点），不含交接文本。
    const fingerprint = events
      .filter((e) => e["type"] !== "handoff")
      .map((e) => JSON.stringify({
        type: e["type"], op: e["op"], target: e["target"], step: e["step"], ok: e["ok"], url: e["url"],
      }));
    const stopCode = String(drifted["stop_code"]);
    const steps = Number(drifted["steps"]);
    closed = true;
    assert.equal(await rt.handleLine(JSON.stringify({ id: 9300, type: "close" })), true);
    return { stopCode, steps, fingerprint, summaries };
  } finally {
    if (!closed) {
      try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ }
    }
  }
}

/**
 * 未声明 `final_signal` / `expect_arrival` 的段：照常执行，但交接摘要尾句显式写明「无法裁决完成」；
 * 声明面（`final_signal` 或 `expect_arrival`）在**成功 redirect 之后**同样回到缺判据状态（段级声明
 * 随之作废）→ 摘要带该句。动作、停因、步数声明前后逐字节一致。
 */
async function scenarioCompletionUnjudged(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  // ---- 纯投影面：警告只进摘要文本，键集不变；长摘要时警告仍活到桥面 300 界内 ----
  const base = {
    stop_code: "low_confidence", step_id: 1, goal_digest: "g",
    why_stuck: { summary: "s".repeat(600), evidence: {} },
    what_would_unblock: ["u"], evidence_refs: {}, url: "u",
  } as unknown as PilotHandoff;
  const plain = projectHandoff(base);
  const warned = projectHandoff(base, true);
  assert.equal(String((plain["why_stuck"] as Record<string, unknown>)["summary"]).includes("无法裁决完成"), false,
    "缺省（不传声明面）= 旧形状逐字节不变");
  const warnedSummary = String((warned["why_stuck"] as Record<string, unknown>)["summary"]);
  assert.ok(warnedSummary.endsWith(COMPLETION_UNJUDGED_WARNING),
    `警告是摘要尾句：${warnedSummary}`);
  assert.ok(warnedSummary.length <= 300,
    `警告句必须活到桥面 summary 界（300）内，实际 ${String(warnedSummary.length)}`);
  assert.deepEqual(Object.keys(warned), Object.keys(plain), "警告不新增交接键（caps 表与顶层键集不动）");
  assert.deepEqual(warned["what_would_unblock"], plain["what_would_unblock"], "除摘要外其余字段不变");
  assert.deepEqual(warned["why_stuck"] !== undefined && (warned["why_stuck"] as Record<string, unknown>)["evidence"],
    (plain["why_stuck"] as Record<string, unknown>)["evidence"], "evidence 不因警告改变");

  // ---- 端到端：同一路径两次（不声明 vs 声明永不成立的 final_signal），行为必须一致 ----
  const undeclared = await unjudgedRun(env, origin, {}, "verify-session-drive-unjudged-a");
  const declared = await unjudgedRun(env, origin,
    { final_signal: { url_contains: "/never-holds.html" } }, "verify-session-drive-unjudged-b");
  for (const summary of undeclared.summaries) {
    assert.ok(summary.includes("无法裁决完成"),
      `未声明完成判据的交接（顶层 / events[] / handoff_open 三处）必须带警告：${summary}`);
  }
  for (const summary of declared.summaries) {
    assert.ok(summary.includes("无法裁决完成"),
      `redirect 作废声明后警告回归：${summary}`);
  }
  assert.equal(declared.stopCode, undeclared.stopCode, "声明前后停因一致");
  assert.equal(declared.steps, undeclared.steps, "声明前后步数一致");
  assert.deepEqual(declared.fingerprint, undeclared.fingerprint,
    "声明前后动作逐字节一致（警告不改执行行为）");

  // ---- expect_arrival 也是声明面：redirect 作废后同样带警告 ----
  const arrival = await unjudgedRun(env, origin, { expect_arrival: "/detail.html" }, "verify-session-drive-unjudged-c");
  for (const summary of arrival.summaries) {
    assert.ok(summary.includes("无法裁决完成"),
      `redirect 作废声明后警告回归：${summary}`);
  }
}

/* ------------------------------------------------------------------ 场景 3：校验先于浏览器 */

/** 校验先于浏览器惰性创建：未 open 的会话收到坏 drive 不启动浏览器（0 进程）。 */
async function scenarioValidationBeforeBrowser(env: NodeJS.ProcessEnv): Promise<void> {
  const responses: Array<Record<string, unknown>> = [];
  const rt = new SessionRuntime({
    quiet: true, idleTimeoutMs: 0, env,
  }, { respond: (o) => { responses.push(o); }, log: () => {} }, "verify-session-drive-bare");
  try {
    await rt.start();
    const request = makeClient(rt, responses);
    const rejected = await request("drive", { max_steps: 5 });
    assert.equal(rejected["ok"], false);
    assert.equal(rejected["code"], "config_error");
    // M2：状态机错误（首段无 goal）保持旧 {ok:false,session_id,code,reason} 字节，不凭空造 field/details/allowed；
    // 协议字段错误（如 max_steps=0）才走 engineErrorShape 带 field。
    assert.equal(rejected["reason"], "drive needs a non-empty goal string");
    assert.equal(rejected["session_id"], "verify-session-drive-bare");
    assert.ok(!("field" in rejected) && !("details" in rejected) && !("allowed" in rejected),
      "state-machine error keeps old shape (no field/details/allowed)");
    const badField = await request("drive", { goal: "x", max_steps: 0 });
    assert.equal(badField["ok"], false);
    assert.equal(badField["code"], "config_error");
    assert.equal(badField["field"], "drive.max_steps", "protocol field error goes through engineErrorShape with field");
    assert.equal(badField["session_id"], "verify-session-drive-bare");
    const noDriver = await request("driveCommand", { cmd: "resume", hint: "#go" });
    assert.equal(noDriver["ok"], false);
    assert.equal(noDriver["code"], "config_error", "driveCommand before drive is a structured config error");
    assert.equal(noDriver["reason"], "driveCommand needs an active pilot driver; send drive first");
    assert.ok(!("field" in noDriver) && !("details" in noDriver) && !("allowed" in noDriver),
      "driveCommand state-machine error keeps old shape (no field/details/allowed)");
    assert.equal((rt as unknown as SessionInternals).holder.session, null,
      "an invalid drive must not launch the browser");
  } finally {
    await rt.finish("eof");
  }
}

/* ------------------------------------------------------------------ 场景 4：预算终态诊断 */

/**
 * 预算用尽（budget_exceeded）后 resume：保留既有 `budget_exhausted` 码（不是通用
 * drive_terminal），并把 reason 提升到顶层；session 仍可用。
 */
async function scenarioBudgetTerminal(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  const responses: Array<Record<string, unknown>> = [];
  const rt = new SessionRuntime({
    url: `${origin}/home.html`,
    hosts: [new URL(origin).hostname],
    outDir: fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-budget-")),
    quiet: true,
    idleTimeoutMs: 0,
    env,
  }, { respond: (o) => { responses.push(o); }, log: () => {} }, "verify-session-drive-budget");
  let closed = false;
  try {
    await rt.start();
    const request = makeClient(rt, responses);
    const drive = await request("drive", {
      goal: "zerblonix frobnicate", driver: "agent",
      final_signal: { url_contains: "/done.html" }, max_steps: 1,
    });
    assert.equal(drive["ok"], true);
    assert.equal(drive["status"], "await_pick", "agent driving waits for the named pick");
    const resumed = await request("driveCommand", { cmd: "resume", hint: "#go" });
    assert.equal(resumed["ok"], true);
    assert.equal(resumed["outcome"], "drive");
    assert.equal(resumed["stop_code"], "budget_exceeded", "the one-step budget is spent on the pick");
    // 现场事实三项（账本 / 禁选 / 池窗口）：交接块顶层与证据块同源，会话投影原样带到顶层。
    const budgetHandoff = resumed["handoff"] as Record<string, unknown>;
    const budgetEvidence = (budgetHandoff["why_stuck"] as Record<string, unknown>)["evidence"] as Record<string, unknown>;
    assert.equal((budgetHandoff["ledger"] as unknown[]).length, 1, "the executed pick is recorded in the ledger");
    for (const key of ["ledger", "forbidden", "pool_window"] as const) {
      assert.deepEqual(budgetHandoff[key], budgetEvidence[key], `budget handoff top-level ${key} matches the evidence block`);
    }
    const budgetView = projectHandoff(budgetHandoff as unknown as PilotHandoff);
    for (const key of ["ledger", "forbidden", "pool_window"] as const) {
      assert.deepEqual(budgetView[key], budgetHandoff[key], `session projection carries top-level ${key}`);
    }
    // 每步进度行：无 id 的 unsolicited 行（桥据此续期看门狗），且不干扰请求/响应配对。
    const progress = responses.filter((r) => r["type"] === "drive_progress");
    assert.ok(progress.length >= 1, "a step emits a drive_progress line");
    assert.equal(progress[0]!["id"], undefined, "the progress line carries no request id");
    assert.equal(progress[0]!["step"], 1, "the progress line reports the step just completed");
    const refused = await request("driveCommand", { cmd: "resume", hint: "#finish" });
    assert.equal(refused["ok"], false);
    assert.equal(refused["code"], "budget_exhausted", "a budget terminal keeps its own code (not a generic terminal)");
    assert.equal(refused["stop_code"], "budget_exceeded");
    assert.equal(typeof refused["reason"], "string");
    assert.ok(String(refused["reason"]).length > 0, "the budget refusal carries a top-level reason");
    assert.equal((await request("observe", { max: 10 }))["ok"], true, "the session keeps working after the budget refusal");
    const budgetStatus = await request("driveStatus");
    assert.equal(budgetStatus["stop_code"], "budget_exceeded");
    const budgetEcho = budgetStatus["handoff_open"] as Record<string, unknown>;
    assert.deepEqual(budgetEcho["ledger"], budgetHandoff["ledger"], "the open-handoff echo carries the same ledger");
    assert.deepEqual(budgetEcho["forbidden"], budgetHandoff["forbidden"], "the open-handoff echo carries the same forbidden refs");
    assert.deepEqual(budgetEcho["pool_window"], budgetHandoff["pool_window"], "the open-handoff echo carries the same pool window");
    // 预算停是段终态：**不带 goal** 的 drive 回 handoff_open + can_continue/budget（不是 drive_terminal）。
    const reuse = await request("drive", { driver: "agent" });
    assert.equal(reuse["ok"], false);
    assert.equal(reuse["code"], "handoff_open", "a budget stop keeps the handoff open instead of ending the driver");
    assert.equal(reuse["terminal"], false, "the driver is still alive");
    assert.equal(reuse["can_continue"], true, "the reply offers the continue channel");
    assert.deepEqual(reuse["budget"], { granted: 1, used: 1, remaining: 0, extend_default: 32, ceiling: 400 });
    // continue 追加预算并接上同一驾驶段（不是新跑）。
    const continued = await request("driveCommand", { cmd: "continue", extend_steps: 1 });
    assert.equal(continued["ok"], true);
    assert.equal(continued["outcome"], "drive", "continue resumes the driving loop");
    assert.equal(continued["status"], "await_pick", "agent driving asks for the next pick on the same runtime");
    const afterContinue = await request("driveCommand", { cmd: "resume", hint: "#finish" });
    assert.equal(afterContinue["stop_code"], "budget_exceeded", "the extended budget is spent honestly");
    assert.equal((await request("driveStatus"))["steps"], 2, "the same runtime kept its step history");

    // 段终态 + 新 goal = 下一段（预算停与 done/handoff 同一路径）：旧段 retire、segment+1、新预算。
    const roll = await request("drive", { goal: "next leg", driver: "agent", max_steps: 1 });
    assert.equal(roll["ok"], true, `预算停上带新 goal 应开新段：${JSON.stringify(roll).slice(0, 300)}`);
    assert.equal(roll["segment"], 2);
    assert.equal(roll["steps"], 0, "新段首包 steps 只数本段");
    assert.equal(roll["previous_stop_code"], "budget_exceeded", "首包回显旧段停因");
    assert.equal((roll["previous_handoff"] as Record<string, unknown>)["stop_code"], "budget_exceeded",
      "旧段的未决交接随新段作废并回显");
    assert.equal((await request("driveStatus"))["steps"], 0, "新段的步账从 0 开始");
    const droveClosed = await request("driveClose");
    assert.equal(droveClosed["ok"], true);
    closed = true;
    assert.equal(await rt.handleLine(JSON.stringify({ id: 9200, type: "close" })), true);
  } finally {
    if (!closed) {
      try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ }
    }
  }
}

/* ------------------------------------------------------------------ 场景 5：被排除 frame 的两层可见性 */

/**
 * `frames_excluded` 的**真可见性**（文档承诺）：`started` 事件与交接块顶层各一份有界投影
 * （两道白名单同一 helper），无排除帧时两处都不出现键；投影侧上界 = 8 条 / origin 120 字符。
 *
 * 现场造法：主页面（`127.0.0.1`，hosts 只声明它）内嵌一个 `127.0.0.2` 的跨源 iframe——
 * IP 只认精确相等，所以该帧被排除出解析面。驾驶用 agent 档（零模型），点名 `#note` 是主
 * frame 内的输入 → 缺值停 `needs_value`，交接在抽池之后，两层的 frame 事实都齐。
 */
async function scenarioFrameExclusions(env: NodeJS.ProcessEnv): Promise<void> {
  const child = await startFixtureServer("127.0.0.2", {
    "/inner.html": `<!doctype html><html><head><meta charset="utf-8"><title>inner</title></head><body>
<button id="inner">Inner only</button></body></html>`,
  });
  const outer = await startFixtureServer("127.0.0.1", {
    "/frame-host.html": `<!doctype html><html><head><meta charset="utf-8"><title>frame host</title></head><body>
<label for="note">Note</label><input id="note" name="note">
<iframe src="${child.origin}/inner.html" width="400" height="200"></iframe></body></html>`,
  });
  const responses: Array<Record<string, unknown>> = [];
  const rt = new SessionRuntime({
    url: `${outer.origin}/frame-host.html`,
    hosts: [new URL(outer.origin).hostname],
    outDir: fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-frames-")),
    quiet: true,
    idleTimeoutMs: 0,
    env,
  }, { respond: (o) => { responses.push(o); }, log: () => {} }, "verify-session-drive-frames");
  let closed = false;
  try {
    await rt.start();
    await new Promise((resolve) => setTimeout(resolve, 800));   // 等跨源 iframe 载入（帧门禁按 frames() 分类）
    const request = makeClient(rt, responses);

    const drive = await request("drive", { goal: "zerblonix frobnicate", driver: "agent", max_steps: 4 });
    assert.equal(drive["ok"], true, `drive attaches on the frame page: ${JSON.stringify(drive).slice(0, 300)}`);
    assert.equal(drive["status"], "await_pick");
    const started = drive["started"] as Record<string, unknown>;
    const startedFrames = started["frames_excluded"] as Array<{ origin: string; index: number }> | undefined;
    assert.ok(Array.isArray(startedFrames) && startedFrames.length > 0,
      "the started evidence carries the excluded-frame fact (first whitelist)");
    assert.ok(startedFrames!.some((f) => f.origin === child.origin && f.index >= 1),
      "the excluded frame keeps its real origin + pool frame index");
    assert.ok(startedFrames!.every((f) => f.origin.length <= 120), "each origin is projected under the origin cap");
    const events = assertBoundedEvents(drive["events"], "frames/started");
    const startedEvent = events.find((e) => e["type"] === "started");
    assert.ok(startedEvent !== undefined, "the started event is projected into events");
    assert.deepEqual(startedEvent!["frames_excluded"], started["frames_excluded"],
      "the event projection and the top-level started block carry the same bounded fact");

    // 交接层：点名主 frame 内的输入 → 缺值停（零模型），交接块顶层同样带该事实。
    const stepped = await request("driveCommand", { cmd: "resume", hint: "#note" });
    assert.equal(stepped["ok"], true);
    assert.equal(stepped["outcome"], "drive");
    assert.equal(stepped["stop_code"], "needs_value", "the named fill needs a value ⇒ deterministic handoff");
    assert.equal("handoff_open" in stepped, false, "a newly opened handoff is NOT reported under the open-handoff key");
    const handoff = stepped["handoff"] as Record<string, unknown>;
    assert.ok(handoff !== null && typeof handoff === "object", "handoff block is projected");
    const need = handoff["needs_value"] as Record<string, unknown> | undefined;
    assert.equal(typeof need?.["key"], "string",
      "the value need is a top-level fact (evidence is dropped before it reaches the Agent)");
    const handoffFrames = handoff["frames_excluded"] as Array<{ origin: string; index: number }> | undefined;
    assert.ok(Array.isArray(handoffFrames) && handoffFrames.some((f) => f.origin === child.origin),
      "the handoff block carries the same fact at the top level (second whitelist)");
    const evidence = (handoff["why_stuck"] as Record<string, unknown>)["evidence"] as Record<string, unknown>;
    assert.deepEqual(evidence["frames_excluded"], handoffFrames,
      "engine evidence keeps the same rows (the bridge drops evidence; the top-level copy is what reaches the Agent)");
    const evidenceNeed = evidence["needs_value"] as Record<string, unknown>;
    assert.deepEqual(need, { target: evidenceNeed["target"], key: evidenceNeed["key"], ref: evidenceNeed["ref"] },
      "the top-level value need is the same fact the evidence block carries (single source, two faces)");
    const unblock = handoff["what_would_unblock"] as string[];
    assert.ok(unblock.some((h) => h.includes("hosts") && h.includes(child.origin)),
      "the unblock advice names the same origin the structured fact exposes");

    // 只读状态回显的键名：同一交接的回显走 handoff_open（不是「新开交接」的 handoff）。
    const status = await request("driveStatus");
    assert.equal(status["status"], "handoff");
    assert.equal("handoff" in status, false, "a read-only echo is not reported as a newly opened handoff");
    assert.ok((status["handoff_open"] as Record<string, unknown>) !== undefined, "the open handoff is echoed under its own key");

    const droveClosed = await request("driveClose");
    assert.equal(droveClosed["ok"], true);
    closed = true;
    assert.equal(await rt.handleLine(JSON.stringify({ id: 9300, type: "close" })), true);
  } finally {
    if (!closed) { try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ } }
    await outer.close();
    await child.close();
  }
}

/** `frames_excluded` 的投影上界与缺键语义（纯函数：两道白名单都实测，含 started 层）。 */
async function scenarioFrameExclusionCaps(): Promise<void> {
  const longOrigin = `http://frame.test/${"y".repeat(400)}`;
  const many = Array.from({ length: 12 }, (_, i) => ({ origin: longOrigin, index: i + 1 }));
  const base: PilotHandoff = {
    stop_code: "low_confidence", step_id: 1, goal_digest: "g",
    why_stuck: { summary: "s", evidence: {} }, what_would_unblock: [], evidence_refs: {}, url: "u",
  };
  const projected = projectHandoff({ ...base, frames_excluded: many })["frames_excluded"] as Array<{ origin: string; index: number }>;
  assert.equal(projected.length, 8, "handoff projection caps excluded frames at 8 (table engine column)");
  for (const row of projected) {
    assert.equal(row.origin.length, 120, "each origin is clipped to 120 chars (table engine column)");
    assert.equal(typeof row.index, "number", "the real frame index survives projection");
  }
  const startedMany = projectStarted({ ok: true, frames_excluded: many })["frames_excluded"] as unknown[];
  assert.equal(startedMany.length, 8, "started projection shares the same 8-row cap (two whitelists, one bound)");
  assert.equal((projectFrameExclusions(many) ?? []).length, 8, "both entry points go through the same bounded projection");
  assert.equal("frames_excluded" in projectHandoff(base), false,
    "no exclusions = no key on the handoff block (old shape byte-identical)");
  assert.equal("frames_excluded" in projectStarted({ ok: true }), false,
    "no exclusions = no key on the started block either");
  assert.equal(projectFrameExclusions([{ origin: "http://x.test" }]), undefined,
    "a malformed row (no index) is dropped instead of padded into a shape");
}

/* ------------------------------------------------------------------ 场景 6：滚动回退的容器身份 */

/**
 * `act scroll` 的合成目标在「整页固定 + 内部面板滚动」布局上会回退到面板：响应必须同时
 * 给出 `container`（实际滚的是谁）、`scroll_target`/`scroll_target_source:"fallback"`
 * （不是按调用方点名滚的）与实测 `moved`——三条事实缺一就会把「引擎替我挑了个容器」
 * 读成「按我说的滚了」。标准滚动路径不出这些键（既有形状不变）。
 */
async function scenarioScrollContainer(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  const responses: Array<Record<string, unknown>> = [];
  const rt = new SessionRuntime({
    url: `${origin}/fixed.html`,
    hosts: [new URL(origin).hostname],
    outDir: fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-scroll-")),
    quiet: true,
    idleTimeoutMs: 0,
    env,
  }, { respond: (o) => { responses.push(o); }, log: () => {} }, "verify-session-drive-scroll");
  let closed = false;
  try {
    await rt.start();
    const request = makeClient(rt, responses);
    const scrolled = await request("act", { op: "scroll", target: "page", to: "bottom" });
    assert.equal(scrolled["ok"], true, `document fallback scroll must succeed: ${JSON.stringify(scrolled).slice(0, 300)}`);
    assert.equal(scrolled["executed"], true);
    assert.equal(scrolled["moved"], true, "the measured displacement is reported");
    assert.equal(scrolled["container"], "div#panel", "the engine names the inner container it actually scrolled");
    assert.equal(scrolled["scroll_target"], "div#panel", "scroll_target is the container, not the caller's spelling");
    assert.equal(scrolled["scroll_target_source"], "fallback", "the engine picked the container, not the caller");
    assert.equal("ambiguous_candidates" in scrolled, false,
      "a single fallback candidate is not an ambiguity (no key)");
    closed = true;
    assert.equal(await rt.handleLine(JSON.stringify({ id: 9400, type: "close" })), true);
  } finally {
    if (!closed) { try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ } }
  }
}

/* ------------------------------------------------------------------ 场景：同会话多段驾驶 */

/**
 * `done` 之后再 `drive`（新 goal）= 新段：同一 page + 新预算/账本 + 段号 +1 + 按段命名产物；
 * `abort` 之后仍是 `drive_terminal`（不可续终态不因多段语义而放宽）。
 *
 * 夹具：home --#go--> detail --#finish--> done。段 1 走到声明信号；段 2 从 done 页起步
 * （expect_url 仍是 /done.html），点一次 `#again`（状态快照），再 redirect 到 detail 触发
 * 同段停因 off_task_page（交接四件套），最后 abort。
 */
async function scenarioSecondSegment(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  const sessionOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-segments-"));
  const recordPath = path.join(sessionOutDir, "actions.jsonl");
  const responses: Array<Record<string, unknown>> = [];
  const sink: SessionSink = { respond: (o) => { responses.push(o); }, log: () => {} };
  const homeUrl = `${origin}/home.html`;
  const detailUrl = `${origin}/detail.html`;
  const doneUrl = `${origin}/done.html`;
  const rt = new SessionRuntime({
    url: homeUrl, hosts: [new URL(homeUrl).hostname], outDir: sessionOutDir,
    record: recordPath, quiet: true, idleTimeoutMs: 0, env,
  }, sink, `${RUN_ID}-segments`);
  let sessionClosed = false;
  try {
    await rt.start();
    const request = makeClient(rt, responses);
    const internals = rt as unknown as SessionInternals;
    const hostPage = (): AnyPage => {
      const session = internals.holder.session;
      assert.ok(session !== null, "segments: host browser session exists");
      return session!.page;
    };
    const pageA = hostPage();
    // 附着驾驶的起步导航计数：新段按当前 URL 起段，不得再付一次入口导航（点击导航不走 goto）。
    const realGoto = pageA.goto.bind(pageA);
    let gotoCalls = 0;
    pageA.goto = async (...args: Parameters<typeof realGoto>) => {
      gotoCalls += 1;
      return await realGoto(...args);
    };

    // ---- 段 1：A 目标走到声明信号（零模型；停在 detail 页） ----
    const driveA = await request("drive", {
      goal: "zerblonix alpha", driver: "agent",
      final_signal: { css_exists: "#note" }, max_steps: 4,
    });
    assert.equal(driveA["status"], "await_pick");
    assert.equal("segment" in driveA, false, "单段响应不带 segment（旧形状逐字节不变）");
    // 点一步 #go 导航到 detail；同一驾驶轮在轮首验声明信号 → 到站即完成（完成只认信号）。
    const endA = await request("driveCommand", { cmd: "resume", hint: "#go" });
    assert.equal(endA["status"], "done");
    assert.equal(endA["steps"], 1, "段 1 一步完成");
    assert.equal(endA["stop_code"], "final_signal_held");
    assert.equal(endA["url"], detailUrl, "段 1 的终点在 detail（声明信号成立）");
    const pilotOutDir = String(driveA["out_dir"]);
    const tracePath = path.join(pilotOutDir, "pilot-trace.jsonl");
    const prefix1 = await settledTrace(tracePath);
    const rows1 = traceRows(prefix1);
    assert.ok(rows1.length > 0, "段 1 写入了 pilot trace");
    assert.ok(rows1.some((r) => r["type"] === "drive" && String(r["goal"]).startsWith("zerblonix alpha")),
      "段 1 的驾驶行按目标可辨");

    // ---- 段 2：done 之后再 drive（新 goal）= 新段 ----
    const driveB = await request("drive", {
      goal: "quorbit beta", driver: "agent", max_steps: 4, expect_url: "/detail.html",
    });
    assert.notEqual(driveB["code"], "drive_terminal", "① 已完成段上带新 goal 的 drive 不是 drive_terminal");
    assert.equal(driveB["ok"], true, `新段必须起步：${JSON.stringify(driveB).slice(0, 400)}`);
    assert.equal(driveB["segment"], 2, "④ 响应带段号 2");
    assert.equal("reused" in driveB, false, "新段不是「复用旧 driver」");
    const startedB = driveB["started"] as Record<string, unknown>;
    assert.equal(startedB["url"], detailUrl, "② 新段起点 == 上段终点（按当前 URL 起段）");
    assert.equal(gotoCalls, 0, "② 新段起步不重新导航（goto 计数为 0）");
    assert.equal(driveB["steps"], 0, "③ steps 只数本段（新 runtime 的步账从 0 开始）");
    assert.equal(driveB["status"], "await_pick", "agent 新段等点名");
    assert.equal(driveB["out_dir"], pilotOutDir, "新段沿用同一证据目录");
    assert.equal(hostPage(), pageA, "新段复用同一宿主 page");
    const segRt = (internals.driver as unknown as { rt: PilotRuntime | null }).rt;
    assert.ok(segRt !== null, "新段有独立的 pilot runtime");
    assert.ok(Object.is(await segRt!.page(), pageA),
      "⑦ 新段 runtime 拿到的是同一个 page 对象（Object.is，复用而非重开）");

    // 段 2 第一步（带显式值）：状态快照按段命名（`states/s2-*`）。
    const steppedB = await request("driveCommand", { cmd: "resume", hint: "#note", value: "leg-two-value" });
    assert.equal(steppedB["ok"], true, `新段点名必须执行：${JSON.stringify(steppedB).slice(0, 400)}`);
    assert.equal(steppedB["outcome"], "drive");
    assert.equal(steppedB["steps"], 1, "③ 段 2 的步账只数本段");
    assert.equal(steppedB["segment"], 2);
    assert.ok(fs.existsSync(path.join(pilotOutDir, "states", "s2-1-before.json")),
      "⑤ 新段状态快照按段命名（states/s2-1-before.json）");

    // 段 2 第二步：点击导航到 done 页（段内步账继续累计）。
    const steppedB2 = await request("driveCommand", { cmd: "resume", hint: "#finish" });
    assert.equal(steppedB2["ok"], true, `段 2 第二步：${JSON.stringify(steppedB2).slice(0, 400)}`);
    assert.equal(steppedB2["steps"], 2);
    assert.equal(steppedB2["url"], doneUrl);
    assert.ok(fs.existsSync(path.join(pilotOutDir, "states", "s2-2-before.json")),
      "⑤ 段 2 第二步的状态快照也带段标签");

    // 再驾驶一轮：声明的任务页已漂移 → 同段停 off_task_page，交接四件套按段命名。
    const drifted = await request("driveCommand", { cmd: "resume" });
    assert.equal(drifted["ok"], true);
    assert.equal(drifted["outcome"], "drive");
    assert.equal(drifted["stop_code"], "off_task_page");
    assert.equal(drifted["status"], "handoff");
    assert.equal(drifted["steps"], 2, "停因不改变本段已执行步数");
    // 交接四件套：**回执声明的文件真的存在** + 命名契约（段标签/step 仍在、交接序号是数字）。
    // 不写死序号：`-h<N>` 的 N 是本 run 第几次交接，属于运行时事实，抄进断言就是猜。
    const driftRefs = (drifted["handoff"] as Record<string, unknown>)["evidence_refs"] as Record<string, string>;
    assert.deepEqual(Object.keys(driftRefs).sort(), ["dom", "observe", "pool_snapshot", "screenshot"],
      "⑤ 新段交接声明四件套齐全");
    for (const [kind, file] of Object.entries(driftRefs)) {
      assert.ok(fs.existsSync(file), `⑤ 新段交接证据 ${kind} 指向的文件真的存在：${file}`);
      assert.ok(file.startsWith(pilotOutDir + path.sep), `⑤ 新段证据落在本 run 目录：${file}`);
      assert.match(path.basename(file), /^handoff-s2-2-h\d+\./, `⑤ 交接证据命名契约（段/step/数字序号）：${file}`);
    }

    // redirect = 同段换目标：解除交接、不清步账、段号不变。
    const redirected = await request("driveCommand", { cmd: "redirect", url: detailUrl });
    assert.equal(redirected["ok"], true);
    assert.equal(redirected["outcome"], "drive");
    assert.equal(redirected["status"], "await_pick");
    assert.equal(redirected["segment"], 2, "redirect = 同段换目标（段号不变）");
    assert.equal(redirected["steps"], 2, "redirect 不清零本段已执行步数");

    // trace 是追加：段 1 的前缀原样保留，段 2 的行接在后面。
    const text2 = await settledTrace(tracePath);
    assert.ok(text2.startsWith(prefix1), "⑤ pilot-trace.jsonl 是追加（段 1 前缀逐字节保留）");
    const rows2 = traceRows(text2);
    assert.ok(rows2.length > rows1.length, "⑤ 段 2 在段 1 之后继续写 trace");
    assert.ok(rows2.slice(rows1.length).some((r) => r["type"] === "drive" && String(r["goal"]).startsWith("quorbit beta")),
      "⑤ 段 2 的驾驶行接在段 1 之后（两段行数 = 各自行数之和）");

    // ---- ⑥ abort 是段终态：不带 goal 仍 drive_terminal；带新 goal 开下一段 ----
    const aborted = await request("driveCommand", { cmd: "abort" });
    assert.equal(aborted["ok"], true);
    assert.equal(aborted["outcome"], "close");
    const afterAbortNoGoal = await request("drive", { driver: "agent" });
    assert.equal(afterAbortNoGoal["ok"], false);
    assert.equal(afterAbortNoGoal["code"], "drive_terminal", "⑥ abort 后不带 goal 仍 drive_terminal");
    const afterAbortResume = await request("driveCommand", { cmd: "resume", hint: "#again" });
    assert.equal(afterAbortResume["ok"], false);
    assert.equal(afterAbortResume["code"], "drive_terminal", "⑥ abort 后 resume 仍 drive_terminal（段终态不续跑）");
    assert.equal((await request("observe", { max: 10 }))["ok"], true, "abort 不杀会话");

    const seg3 = await request("drive", { goal: "third leg", driver: "agent", max_steps: 2 });
    assert.equal(seg3["ok"], true, `⑥ abort 后带新 goal 开新段：${JSON.stringify(seg3).slice(0, 400)}`);
    assert.equal(seg3["segment"], 3, "abort 之后带新 goal = 第 3 段");
    assert.equal(seg3["steps"], 0, "新段首包 steps 只数本段");
    assert.equal(seg3["status"], "await_pick");
    assert.equal(seg3["previous_stop_code"], aborted["stop_code"], "previous_stop_code = abort 时的旧停因");
    assert.equal("previous_handoff" in seg3, false, "无未决交接时首包不带 previous_handoff");

    // 收尾：段 2 的终态摘要按段命名，段 1 的旧名产物保留。
    const droveClosed = await request("driveClose");
    assert.equal(droveClosed["ok"], true);
    assert.ok(fs.existsSync(path.join(pilotOutDir, "pilot-end-s2.json")), "段 2 终态摘要：pilot-end-s2.json");
    assert.ok(fs.existsSync(path.join(pilotOutDir, "pilot-end-s3.json")), "段 3 终态摘要：pilot-end-s3.json");
    assert.ok(fs.existsSync(path.join(pilotOutDir, "pilot-end.json")), "段 1 的终态摘要保留旧名 pilot-end.json");

    assert.equal(await rt.handleLine(JSON.stringify({ id: 9701, type: "close" })), true);
    sessionClosed = true;
  } finally {
    if (!sessionClosed) { try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ } }
  }
}

/**
 * 段数上限：同一会话最多 4 段；第 5 次带新 goal 的 drive 仍是 `drive_terminal`，reason 明说
 * 开新会话，且段号不再增长（上限是常量，不是请求字段/策略键）。
 */
async function scenarioSegmentCap(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-cap-"));
  const responses: Array<Record<string, unknown>> = [];
  const sink: SessionSink = { respond: (o) => { responses.push(o); }, log: () => {} };
  const homeUrl = `${origin}/home.html`;
  const rt = new SessionRuntime({
    url: homeUrl, hosts: [new URL(homeUrl).hostname], outDir: dir, quiet: true, idleTimeoutMs: 0, env,
  }, sink, `${RUN_ID}-cap`);
  let closed = false;
  try {
    await rt.start();
    const request = makeClient(rt, responses);
    const startLeg = async (goal: string, expectSegment: number): Promise<Record<string, unknown>> => {
      const drive = await request("drive", { goal, driver: "agent", max_steps: 2 });
      assert.equal(drive["ok"], true, `段 ${expectSegment} 起步：${JSON.stringify(drive).slice(0, 300)}`);
      if (expectSegment === 1) assert.equal("segment" in drive, false, "首段不带段号键");
      else assert.equal(drive["segment"], expectSegment, `段号按顺序推进到 ${expectSegment}`);
      const finished = await request("driveCommand", { cmd: "finish", signal: { css_exists: "#go" } });
      assert.equal(finished["ok"], true, `段 ${expectSegment} finish：${JSON.stringify(finished).slice(0, 300)}`);
      assert.equal(finished["outcome"], "close");
      assert.equal((await request("driveStatus"))["status"], "done");
      return drive;
    };
    const legs = ["cap leg 1", "cap leg 2", "cap leg 3", "cap leg 4"];
    let pilotOutDir = "";
    for (let i = 0; i < legs.length; i += 1) {
      const leg = await startLeg(legs[i]!, i + 1);
      if (i === 0) pilotOutDir = String(leg["out_dir"]);
    }

    const overflow = await request("drive", { goal: "cap leg 5", driver: "agent" });
    assert.equal(overflow["ok"], false);
    assert.equal(overflow["code"], "drive_terminal", "第 5 段 = drive_terminal（段数上限）");
    assert.equal("segment" in overflow, false, "超限回执不新增 segment 键");
    assert.ok(String(overflow["reason"]).includes("4"), "reason 点名段数上限 4");
    assert.ok(String(overflow["reason"]).includes("MAX_SEGMENTS"), "reason 含 MAX_SEGMENTS");
    assert.ok(String(overflow["reason"]).includes("new session"), "reason 明说开新会话");
    assert.equal((await request("driveStatus"))["segment"], 4, "超限不改写当前段号");
    const resume = await request("driveCommand", { cmd: "resume", hint: "#go" });
    assert.equal(resume["code"], "drive_terminal", "用满段数后 resume 同样 drive_terminal");

    assert.equal(await rt.handleLine(JSON.stringify({ id: 9801, type: "close" })), true);
    closed = true;
    // 会话级 close（不是 driveClose）也要结清最后一段：终态摘要按段命名落盘。
    assert.ok(fs.existsSync(path.join(pilotOutDir, "pilot-end-s4.json")),
      "会话级 close 也写最后一段的终态摘要（pilot-end-s4.json）");
  } finally {
    if (!closed) { try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ } }
  }
}

/* ------------------------------------------------------------------ 交接段卷段 / 运行终态 */

/**
 * 未决交接 + **带新 goal** 的 drive = 新段：旧段 retire、segment+1、同一 page、首包回显
 * `previous_stop_code` / `previous_handoff`（旧段未决交接随新段作废），旧段与新段终态摘要都落盘。
 */
async function scenarioHandoffRollover(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-rollover-"));
  const responses: Array<Record<string, unknown>> = [];
  const sink: SessionSink = { respond: (o) => { responses.push(o); }, log: () => {} };
  const homeUrl = `${origin}/home.html`;
  const detailUrl = `${origin}/detail.html`;
  const rt = new SessionRuntime({
    url: homeUrl, hosts: [new URL(homeUrl).hostname], outDir: dir, quiet: true, idleTimeoutMs: 0, env,
  }, sink, `${RUN_ID}-rollover`);
  let closed = false;
  try {
    await rt.start();
    const request = makeClient(rt, responses);
    const internals = rt as unknown as SessionInternals;
    const hostPage = (): AnyPage => {
      const session = internals.holder.session;
      assert.ok(session !== null, "rollover: host browser session exists");
      return session!.page;
    };
    const page0 = hostPage();
    const drive1 = await request("drive", {
      goal: "zerblonix alpha", driver: "agent", expect_url: "/home.html",
      final_signal: { url_contains: "/never-holds.html" }, max_steps: 4,
    });
    assert.equal(drive1["status"], "await_pick");
    const outDir = String(drive1["out_dir"]);
    const drift = await request("driveCommand", { cmd: "redirect", url: detailUrl });
    assert.equal(drift["status"], "handoff");
    assert.equal(drift["stop_code"], "off_task_page");

    const roll = await request("drive", { goal: "quorbit beta", driver: "agent", max_steps: 2 });
    assert.equal(roll["ok"], true, `段终态 + 新 goal 必须开新段：${JSON.stringify(roll).slice(0, 400)}`);
    assert.equal(roll["code"], undefined, "段终态 + 新 goal 不是拒绝");
    assert.equal(roll["segment"], 2, "旧段未决交接上带新 goal = 第 2 段");
    assert.equal(roll["steps"], 0, "新段首包 steps 只数本段");
    assert.equal(roll["status"], "await_pick");
    assert.equal(roll["previous_stop_code"], "off_task_page", "首包回显旧段停因");
    const prev = roll["previous_handoff"] as Record<string, unknown> | undefined;
    assert.ok(prev !== null && typeof prev === "object", "旧段未决交接随首包回显");
    assert.equal(prev!["stop_code"], "off_task_page", "回显的交接块带原停因");
    const next = roll["next"] as string[];
    assert.ok(Array.isArray(next) && next.some((x) => x.includes("dropped")),
      "next 明示上一段未决交接已随新段作废");
    const newRt = (internals.driver as unknown as { rt: { page(): Promise<AnyPage> } | null }).rt;
    assert.ok(newRt !== null);
    assert.ok(Object.is(await newRt!.page(), page0), "新段复用同一 page（Object.is）");

    // 旧段 retire 已落盘（无 tag），新段由 driveClose 按段命名落盘。
    assert.ok(fs.existsSync(path.join(outDir, "pilot-end.json")), "旧段终态摘要 pilot-end.json 已落盘");
    const droveClosed = await request("driveClose");
    assert.equal(droveClosed["ok"], true);
    assert.ok(fs.existsSync(path.join(outDir, "pilot-end-s2.json")), "新段终态摘要 pilot-end-s2.json");

    assert.equal(await rt.handleLine(JSON.stringify({ id: 9602, type: "close" })), true);
    closed = true;
  } finally {
    if (!closed) { try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ } }
  }
}

/**
 * 运行终态只有两个：`driveClose`（`drive_closed`）与 `browser_dead`（`drive_terminal`）。
 * 两者之后带新 goal 的 drive 都开不出下一段。
 */
async function scenarioRunTerminals(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  // ① driveClose
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-closed-"));
    const responses: Array<Record<string, unknown>> = [];
    const rt = new SessionRuntime({
      url: `${origin}/home.html`, hosts: [new URL(origin).hostname], outDir: dir,
      quiet: true, idleTimeoutMs: 0, env,
    }, { respond: (o) => { responses.push(o); }, log: () => {} }, `${RUN_ID}-closed`);
    let closed = false;
    try {
      await rt.start();
      const request = makeClient(rt, responses);
      assert.equal((await request("drive", { goal: "zerblonix alpha", driver: "agent", max_steps: 2 }))["ok"], true);
      assert.equal((await request("driveClose"))["closed"], true);
      const after = await request("drive", { goal: "another leg", driver: "agent" });
      assert.equal(after["ok"], false);
      assert.equal(after["code"], "drive_closed", "driveClose 之后带新 goal 仍 drive_closed（运行终态）");
      const resume = await request("driveCommand", { cmd: "resume", hint: "#go" });
      assert.equal(resume["code"], "drive_closed");
      assert.equal(await rt.handleLine(JSON.stringify({ id: 9603, type: "close" })), true);
      closed = true;
    } finally {
      if (!closed) { try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ } }
    }
  }
  // ② browser_dead：宿主浏览器死了 = 运行终态——会话自己终结（session_end），不可能再开新段。
  //    注：死页在会话入口（assertPageAlive）就先判死，轮不到 driver 的 browser_dead 分支；
  //    这里钉的是更强的事实：浏览器死亡会结束整个驾驶面，而不是静默换段。
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-dead-"));
    const responses: Array<Record<string, unknown>> = [];
    const rt = new SessionRuntime({
      url: `${origin}/home.html`, hosts: [new URL(origin).hostname], outDir: dir,
      quiet: true, idleTimeoutMs: 0, env,
    }, { respond: (o) => { responses.push(o); }, log: () => {} }, `${RUN_ID}-dead`);
    try {
      await rt.start();
      const request = makeClient(rt, responses);
      assert.equal((await request("drive", { goal: "zerblonix alpha", driver: "agent", max_steps: 2 }))["ok"], true);
      const internals = rt as unknown as SessionInternals;
      await internals.holder.session!.close();
      const ended = await rt.handleLine(JSON.stringify({ id: 9402, type: "drive", driver: "agent" }));
      assert.equal(ended, true, "browser_dead 终结整个会话驾驶面（不可能静默开新段）");
      const deadResp = responses.find((r) => r["id"] === 9402);
      assert.equal(deadResp?.["ok"], false);
      assert.equal(deadResp?.["code"], "browser_dead", "死浏览器的 drive 如实报 browser_dead");
      const sessionEnd = responses.find((r) => r["type"] === "session_end");
      assert.equal(sessionEnd?.["code"], "browser_dead", "会话以 session_end(browser_dead) 收口");
    } finally {
      try { await rt.finish("eof"); } catch { /* 会话已终结 */ }
    }
  }
  // ③ done 段上 driveClose：仍是 drive_closed，页面不被收尾带走。
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-close-done-"));
    const responses: Array<Record<string, unknown>> = [];
    const rt = new SessionRuntime({
      url: `${origin}/home.html`, hosts: [new URL(origin).hostname], outDir: dir,
      quiet: true, idleTimeoutMs: 0, env,
    }, { respond: (o) => { responses.push(o); }, log: () => {} }, `${RUN_ID}-close-done`);
    let closed = false;
    try {
      await rt.start();
      const request = makeClient(rt, responses);
      const internals = rt as unknown as SessionInternals;
      assert.equal((await request("drive", { goal: "zerblonix alpha", driver: "agent", max_steps: 2 }))["ok"], true);
      const done = await request("driveCommand", { cmd: "finish", signal: { css_exists: "#go" } });
      assert.equal(done["status"], "done", "段以完成收尾");
      const page0 = internals.holder.session!.page;
      assert.equal((await request("driveClose"))["closed"], true);
      assert.ok(Object.is(internals.holder.session!.page, page0), "driveClose 不动页面");
      const after = await request("drive", { goal: "next leg", driver: "agent" });
      assert.equal(after["code"], "drive_closed", "done 段上 driveClose 仍 drive_closed（运行终态）");
      assert.equal(await rt.handleLine(JSON.stringify({ id: 9606, type: "close" })), true);
      closed = true;
    } finally {
      if (!closed) { try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ } }
    }
  }
  // ④ aborted 段上 driveClose：同样 drive_closed。
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-close-aborted-"));
    const responses: Array<Record<string, unknown>> = [];
    const rt = new SessionRuntime({
      url: `${origin}/home.html`, hosts: [new URL(origin).hostname], outDir: dir,
      quiet: true, idleTimeoutMs: 0, env,
    }, { respond: (o) => { responses.push(o); }, log: () => {} }, `${RUN_ID}-close-aborted`);
    let closed = false;
    try {
      await rt.start();
      const request = makeClient(rt, responses);
      const internals = rt as unknown as SessionInternals;
      assert.equal((await request("drive", { goal: "zerblonix alpha", driver: "agent", max_steps: 2 }))["ok"], true);
      assert.equal((await request("driveCommand", { cmd: "abort" }))["outcome"], "close");
      const page0 = internals.holder.session!.page;
      assert.equal((await request("driveClose"))["closed"], true);
      assert.ok(Object.is(internals.holder.session!.page, page0), "driveClose 不动页面");
      const after = await request("drive", { goal: "next leg", driver: "agent" });
      assert.equal(after["code"], "drive_closed", "aborted 段上 driveClose 仍 drive_closed（运行终态）");
      assert.equal(await rt.handleLine(JSON.stringify({ id: 9607, type: "close" })), true);
      closed = true;
    } finally {
      if (!closed) { try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ } }
    }
  }
  // ⑤ 没有停因的 aborted（stop_code=null）滚段：previous_stop_code 按「缺省即不出现」省略。
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-null-stop-"));
    const responses: Array<Record<string, unknown>> = [];
    const rt = new SessionRuntime({
      url: `${origin}/home.html`, hosts: [new URL(origin).hostname], outDir: dir,
      quiet: true, idleTimeoutMs: 0, env,
    }, { respond: (o) => { responses.push(o); }, log: () => {} }, `${RUN_ID}-null-stop`);
    let closed = false;
    try {
      await rt.start();
      const request = makeClient(rt, responses);
      assert.equal((await request("drive", { goal: "zerblonix alpha", driver: "agent", max_steps: 2 }))["ok"], true);
      assert.equal((await request("driveCommand", { cmd: "abort" }))["stop_code"], undefined, "abort 前没有停因（键不出现）");
      const rolled = await request("drive", { goal: "next leg", driver: "agent", max_steps: 2 });
      assert.equal(rolled["ok"], true);
      assert.equal(rolled["segment"], 2);
      assert.equal("previous_stop_code" in rolled, false, "stop_code=null 时不写 previous_stop_code（缺省即不出现）");
      assert.equal((await request("driveClose"))["closed"], true);
      assert.equal(await rt.handleLine(JSON.stringify({ id: 9608, type: "close" })), true);
      closed = true;
    } finally {
      if (!closed) { try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ } }
    }
  }
}

/* ------------------------------------------------------------------ 复审补钉（跨段泄漏 / 主动放弃交接 / 连续滚段） */

/**
 * **未决交接 → abort → 新 goal**：用户主动放弃的交接**不得**回显成"被新段丢弃"。
 * abort 不清 `handoffOpen`（driveStatus 形状不变），所以滚段时必须按 `aborted` 语义把它过滤掉；
 * `previous_stop_code` 用 abort 保留的旧停因，段号照常 +1。
 */
async function scenarioAbortWithOpenHandoff(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-abort-ho-"));
  const responses: Array<Record<string, unknown>> = [];
  const rt = new SessionRuntime({
    url: `${origin}/home.html`, hosts: [new URL(origin).hostname], outDir: dir,
    quiet: true, idleTimeoutMs: 0, env,
  }, { respond: (o) => { responses.push(o); }, log: () => {} }, `${RUN_ID}-abort-handoff`);
  let closed = false;
  try {
    await rt.start();
    const request = makeClient(rt, responses);
    const internals = rt as unknown as SessionInternals;
    const page0 = internals.holder.session!.page;
    assert.equal((await request("drive", {
      goal: "zerblonix alpha", driver: "agent", expect_url: "/home.html",
      final_signal: { url_contains: "/never-holds.html" }, max_steps: 4,
    }))["status"], "await_pick");
    const drift = await request("driveCommand", { cmd: "redirect", url: `${origin}/detail.html` });
    assert.equal(drift["stop_code"], "off_task_page", "先把未决交接打开");
    const aborted = await request("driveCommand", { cmd: "abort" });
    assert.equal(aborted["ok"], true);
    assert.equal(aborted["outcome"], "close");

    const seg2 = await request("drive", { goal: "second leg", driver: "agent", max_steps: 2 });
    assert.equal(seg2["ok"], true, `abort 后带新 goal 开新段：${JSON.stringify(seg2).slice(0, 400)}`);
    assert.equal(seg2["segment"], 2, "段号递增");
    assert.equal(seg2["steps"], 0, "新段首包 steps 只数本段");
    assert.equal("previous_handoff" in seg2, false, "用户主动 abort 的交接不得回显成被新段丢弃");
    assert.equal(seg2["previous_stop_code"], aborted["stop_code"], "previous_stop_code = abort 保留的旧停因");
    assert.ok(Object.is(await (internals.driver as unknown as { rt: { page(): Promise<AnyPage> } }).rt.page(), page0),
      "新段仍是同一 page");
    const droveClosed = await request("driveClose");
    assert.equal(droveClosed["ok"], true);
    assert.equal(await rt.handleLine(JSON.stringify({ id: 9604, type: "close" })), true);
    closed = true;
  } finally {
    if (!closed) { try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ } }
  }
}

/**
 * **连续滚段**：第 2 段自己走一步、进交接，再带新 goal 开第 3 段——段号 2→3、每段 `steps`
 * 独立、`previous_*` 只关于第 2 段（step_id 钉住交接发生在本段）。
 */
async function scenarioConsecutiveRollovers(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-roll2-"));
  const responses: Array<Record<string, unknown>> = [];
  const rt = new SessionRuntime({
    url: `${origin}/home.html`, hosts: [new URL(origin).hostname], outDir: dir,
    quiet: true, idleTimeoutMs: 0, env,
  }, { respond: (o) => { responses.push(o); }, log: () => {} }, `${RUN_ID}-roll2`);
  let closed = false;
  try {
    await rt.start();
    const request = makeClient(rt, responses);
    const internals = rt as unknown as SessionInternals;
    const page0 = internals.holder.session!.page;
    assert.equal((await request("drive", {
      goal: "zerblonix alpha", driver: "agent", expect_url: "/home.html",
      final_signal: { url_contains: "/never-holds.html" }, max_steps: 4,
    }))["status"], "await_pick");
    assert.equal((await request("driveCommand", { cmd: "redirect", url: `${origin}/detail.html` }))["stop_code"],
      "off_task_page", "第 1 段以未决交接结束");

    const seg2 = await request("drive", {
      goal: "quorbit beta", driver: "agent", expect_url: "/detail.html", max_steps: 4,
    });
    const outDir = String(seg2["out_dir"]);
    assert.equal(seg2["segment"], 2);
    assert.equal(seg2["steps"], 0, "第 2 段步账从 0 开始");
    assert.equal(seg2["previous_stop_code"], "off_task_page");
    assert.equal((seg2["previous_handoff"] as Record<string, unknown>)["step_id"], 0, "第 1 段交接 step_id = 0");

    // 第 2 段自己走一步（fill），随后漂移进交接（step_id = 1）。
    const step2 = await request("driveCommand", { cmd: "resume", hint: "#note", value: "leg-two" });
    assert.equal(step2["outcome"], "drive");
    assert.equal(step2["steps"], 1, "第 2 段只数自己的步");
    assert.equal(step2["segment"], 2);
    const drift2 = await request("driveCommand", { cmd: "redirect", url: `${origin}/home.html` });
    assert.equal(drift2["stop_code"], "off_task_page", "第 2 段以未决交接结束");
    assert.equal(drift2["steps"], 1, "交接停不改变本段已执行步数");

    const seg3 = await request("drive", { goal: "gamma leg", driver: "agent", max_steps: 2 });
    assert.equal(seg3["ok"], true, `连续滚段：${JSON.stringify(seg3).slice(0, 400)}`);
    assert.equal(seg3["segment"], 3, "段号 2→3");
    assert.equal(seg3["steps"], 0, "第 3 段步账从 0 开始");
    assert.equal(seg3["previous_stop_code"], "off_task_page");
    const prev3 = seg3["previous_handoff"] as Record<string, unknown>;
    assert.equal(prev3["step_id"], 1, "previous_handoff 只关于第 2 段（其交接 step_id = 1）");
    assert.ok(Object.is(await (internals.driver as unknown as { rt: { page(): Promise<AnyPage> } }).rt.page(), page0),
      "连续滚段仍复用同一 page");
    assert.ok(fs.existsSync(path.join(outDir, "pilot-end.json")), "第 1 段摘要在第 2 段起始时落盘");
    assert.ok(fs.existsSync(path.join(outDir, "pilot-end-s2.json")), "第 2 段摘要在第 3 段起始时落盘");
    const droveClosed = await request("driveClose");
    assert.equal(droveClosed["ok"], true);
    assert.ok(fs.existsSync(path.join(outDir, "pilot-end-s3.json")), "第 3 段摘要由 driveClose 落盘");
    assert.equal(await rt.handleLine(JSON.stringify({ id: 9605, type: "close" })), true);
    closed = true;
  } finally {
    if (!closed) { try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ } }
  }
}

/* ------------------------------------------------------------------ 场景：explore 只读测量 */

/**
 * `explore`（只读结构测量）的证据面：
 *   - 一次调用 = 一次测量：不耗步/动作、不写 `--record`、不落证据文件、不置驾驶状态；
 *   - 池口径与 drive 首轮**同一个池**（`pilot-pool` 的 settle/空池重抽语义）；
 *   - 候选行的 hints 在同一池上经同一个 `hintMatch` 自证唯一（行级地址的唯一来源）；
 *   - 去重判据 = 同 face + 同有序池签名 + 同可见计数（同一页第二次 = repeat）；
 *   - 未决交接存在时照常可用且**不退休交接**；账号墙只报路线事实（不建 consult、不停驶）；
 *   - 声明的结束态信号只作事实回显（不设码、不裁决完成）。
 */
async function scenarioExplore(env: NodeJS.ProcessEnv, origin: string): Promise<void> {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-explore-"));
  const recordPath = path.join(outDir, "actions.jsonl");
  const responses: Array<Record<string, unknown>> = [];
  const sink: SessionSink = { respond: (o) => { responses.push(o); }, log: () => {} };
  const homeUrl = `${origin}/home.html`;
  const rt = new SessionRuntime({
    url: homeUrl,
    hosts: [new URL(origin).hostname],
    outDir,
    record: recordPath,
    quiet: true,
    idleTimeoutMs: 0,
    env,
  }, sink, "verify-session-drive-explore");
  let closed = false;
  // `--record` 是异步追加流：基线必须等它落盘稳定，否则「explore 没写」会被误判成写入了
  // （buffer 在 explore 期间才 flush）。
  const recordBytes = async (): Promise<number> => (await settledTrace(recordPath)).length;
  const evidenceFiles = (): string[] => fs.readdirSync(outDir).sort();
  try {
    await rt.start();
    const request = makeClient(rt, responses);
    const internals = rt as unknown as SessionInternals;
    const page = (): AnyPage => {
      const session = internals.holder.session;
      assert.ok(session !== null, "explore: host browser session exists");
      return session!.page;
    };

    // ---- 正常页：候选行/界/suggested/池读数 ----
    const actionsBefore = internals.actionCount;
    const recordBefore = await recordBytes();
    const filesBefore = evidenceFiles();
    const explored = await request("explore", { goal: "continue to detail" });
    assert.equal(explored["ok"], true, `explore must succeed: ${JSON.stringify(explored).slice(0, 300)}`);
    assert.equal(explored["url"], homeUrl);
    assert.equal(explored["page_route"], "on-route");
    // 契约面：不是驾驶回执、不是停驶回执。
    for (const key of ["stop_code", "handoff", "handoff_open", "steps", "actions", "verified", "next_handoff"]) {
      assert.equal(key in explored, false, `explore must not carry ${key}`);
    }
    assert.equal(internals.actionCount, actionsBefore, "explore performs zero actions");
    assert.equal(await recordBytes(), recordBefore, "explore writes no --record lines");
    assert.deepEqual(evidenceFiles(), filesBefore, "explore writes no evidence files");
    const pool = explored["pool"] as Record<string, unknown>;
    assert.equal(pool["size"], explored["candidates_total"], "candidates_total equals the pool size");
    assert.ok(Number(pool["size"]) > 0, "the home fixture has controls in the pool");
    assert.equal(typeof pool["visible_interactive"], "number");
    assert.equal(typeof pool["out_of_window_total"], "number");
    assert.equal(typeof pool["dedup_dropped"], "number");
    const rows = explored["candidates"] as Array<Record<string, unknown>>;
    assert.ok(rows.length <= 12 && rows.length === Number(pool["size"]), "rows are pool-ordered and capped at 12");
    assert.equal(explored["truncated"], false);
    const routes = new Set(["on-route", "off-site", "account-wall", "unknown"]);
    // 行级地址的证据：同一页再抽一次同一个池（静态夹具 = 同池），逐条 hint 用同一个
    // `hintMatch` 验证「恰好命中该行」。这是"照抄 hint 就能点中"的机器可检版本。
    const { elems: verifyPool } = await internals.mwHolder.current!._extractPoolSettled(page(), "bucketed");
    for (const row of rows) {
      assert.ok(String(row["ref"]).length <= 24, "ref is bounded");
      assert.ok(String(row["tag"]).length <= 16, "tag is bounded");
      assert.ok(row["label"] === undefined || String(row["label"]).length <= 40, "label is bounded");
      assert.ok(row["href"] === undefined || String(row["href"]).length <= 160, "href is bounded");
      assert.ok(routes.has(String(row["route_class"])), "route_class is a closed-set value");
      const hints = row["hints"] as string[];
      assert.ok(Array.isArray(hints) && hints.length <= 2, "hints are capped at 2");
      for (const h of hints) assert.ok(h.length <= 200, "each hint is bounded");
      for (const h of hints) assert.equal(hintMatch(h, verifyPool), row["ref"],
        `hint ${JSON.stringify(h)} must self-certify to ${String(row["ref"])} on the same pool`);
    }
    const suggested = explored["suggested"] as Record<string, unknown> | null;
    if (suggested !== null) {
      assert.equal(suggested["via"], "rule");
      assert.ok((suggested["hints"] as string[]).length <= 2);
      assert.ok(rows.some((row) => row["ref"] === suggested["ref"]), "the suggested ref is a pool ref (the reconciliation anchor)");
    }
    const next = explored["next"] as string[];
    assert.ok(Array.isArray(next) && next.length >= 1 && next.length <= 3, "next is bounded to 3 lines");
    for (const line of next) assert.ok(line.length <= 300, "each next line is bounded");

    // ---- 去重：同一页同一池 = repeat（判据不是 URL 相等）----
    const again = await request("explore", { goal: "continue to detail" });
    assert.equal(again["repeat"], true, "the second identical measurement is flagged as a repeat");
    assert.equal(again["digest"], explored["digest"], "the digest is stable across identical measurement");
    assert.match(String(explored["digest"]), /^[0-9a-f]{16}$/, "digest is 16 hex chars");
    assert.ok((again["next"] as string[])[0]!.includes("未变"), "the repeat line is the first next entry");

    // ---- 池口径与 drive 首轮同源：同一夹具同一个池大小 ----
    const drive = await request("drive", {
      goal: "zerblonix frobnicate", driver: "agent", expect_url: "/home.html",
      // 声明一个此刻不成立的信号：首轮仍按 agent 驾驶停等点名（成立会直接走正因收尾）。
      final_signal: { url_contains: "/never-holds.html" },
    });
    assert.equal(drive["ok"], true);
    assert.equal(drive["status"], "await_pick");
    const driverRt = (internals.driver as unknown as { rt: { lastPool: Record<string, unknown>; stepCount: number } }).rt;
    const drivePoolSize = Object.keys(driverRt.lastPool).length;
    const afterDriveExplore = await request("explore", { goal: "continue to detail" });
    assert.equal((afterDriveExplore["pool"] as Record<string, unknown>)["size"], drivePoolSize,
      "explore.pool.size equals the drive first-round pool size (same pool source)");
    assert.equal(afterDriveExplore["final_signal_held"], false,
      "the declared end-state signal is echoed as a fact when it does not hold");
    assert.equal("stop_code" in afterDriveExplore, false, "final_signal_held is a fact, not a stop code");
    const stepsBefore = Number((await request("driveStatus"))["steps"]);
    await request("explore");
    assert.equal(Number((await request("driveStatus"))["steps"]), stepsBefore, "explore consumes zero steps");

    // ---- 未决交接：explore 照常可用且不退休它 ----
    const drifted = await request("driveCommand", { cmd: "redirect", url: `${origin}/detail.html` });
    assert.equal(drifted["status"], "handoff", "redirect off the declared expect_url opens a handoff");
    assert.equal(drifted["stop_code"], "off_task_page");
    const duringHandoff = await request("explore");
    assert.equal(duringHandoff["ok"], true, "explore works while a handoff is open");
    assert.equal(duringHandoff["url"], `${origin}/detail.html`);
    assert.equal("final_signal_held" in duringHandoff, false,
      "the redirect voided the declaration: explore echoes no signal fact at all");
    const status = await request("driveStatus");
    assert.equal(status["status"], "handoff", "explore does not retire the open handoff");
    assert.equal((status["handoff_open"] as Record<string, unknown>)["stop_code"], "off_task_page");
    assert.equal("consult" in status, false, "explore opens no consult");

    // ---- 声明信号成立 = 只报事实：新段声明一个此刻成立的信号，explore 回 true 但不裁决完成 ----
    const finalized = await request("drive", {
      goal: "finish on the detail page", final_signal: { url_contains: "/detail.html" },
    });
    assert.equal(finalized["ok"], true);
    assert.equal(finalized["status"], "done", "a signal already true ends the segment without an action");
    assert.equal(finalized["stop_code"], "final_signal_held", "completion is a signal, and it is the pilot's verdict");
    const held = await request("explore");
    assert.equal(held["final_signal_held"], true, "explore echoes the declared signal's current truth");
    for (const key of ["stop_code", "verified", "handoff", "handoff_open"]) {
      assert.equal(key in held, false, `explore never carries ${key} (it does not judge completion)`);
    }
    assert.ok((held["next"] as string[]).some((line) => line.includes("finish")),
      "next points at the verification path (drive_command finish / *_run)");
    closed = true;
    assert.equal(await rt.handleLine(JSON.stringify({ id: 9300, type: "close" })), true);
    assert.equal(internals.holder.session, null);
  } finally {
    if (!closed) {
      try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ }
    }
  }

  // ---- 账号墙：只报路线事实（wall），不建 consult、不停驶 ----
  const wallOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-explore-wall-"));
  const wallResponses: Array<Record<string, unknown>> = [];
  const wallRt = new SessionRuntime({
    url: `${origin}/login.html`,
    hosts: [new URL(origin).hostname],
    outDir: wallOutDir,
    quiet: true,
    idleTimeoutMs: 0,
    env,
  }, { respond: (o) => { wallResponses.push(o); }, log: () => {} }, "verify-session-drive-explore-wall");
  let wallClosed = false;
  try {
    await wallRt.start();
    const request = makeClient(wallRt, wallResponses);
    const wall = await request("explore");
    assert.equal(wall["ok"], true);
    assert.equal(wall["page_route"], "account-wall");
    const face = wall["wall"] as Record<string, unknown>;
    assert.equal(face["host"], new URL(origin).hostname);
    assert.equal(face["path"], "/login.html");
    assert.equal("consult" in wall, false, "an account wall is a route fact, not a consult");
    assert.equal("stop_code" in wall, false, "explore never opens a handoff");
    // 会话仍然可用：同一 page 上的 observe 照常（wall 不改变任何状态）。
    assert.equal((await request("observe", { max: 5 }))["ok"], true);
    wallClosed = true;
    assert.equal(await wallRt.handleLine(JSON.stringify({ id: 9400, type: "close" })), true);
  } finally {
    if (!wallClosed) {
      try { await wallRt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ }
    }
  }

  // ---- 池为 0 不是失败：ok:true + pool.size:0 ----
  const emptyOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-explore-empty-"));
  const emptyResponses: Array<Record<string, unknown>> = [];
  const emptyRt = new SessionRuntime({
    url: `${origin}/empty.html`,
    hosts: [new URL(origin).hostname],
    outDir: emptyOutDir,
    quiet: true,
    idleTimeoutMs: 0,
    env,
  }, { respond: (o) => { emptyResponses.push(o); }, log: () => {} }, "verify-session-drive-explore-empty");
  let emptyClosed = false;
  try {
    await emptyRt.start();
    const request = makeClient(emptyRt, emptyResponses);
    const empty = await request("explore");
    assert.equal(empty["ok"], true, "an empty pool is a measurement, not a failure");
    assert.equal((empty["pool"] as Record<string, unknown>)["size"], 0);
    assert.deepEqual(empty["candidates"], []);
    assert.equal(empty["candidates_total"], 0);
    assert.equal(empty["truncated"], false);
    assert.equal(empty["suggested"], null, "no candidates = no deterministic pick to predict");
    emptyClosed = true;
    assert.equal(await emptyRt.handleLine(JSON.stringify({ id: 9500, type: "close" })), true);
  } finally {
    if (!emptyClosed) {
      try { await emptyRt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ }
    }
  }
}

/** `explore` 的失败面与校验面：坏参数零浏览器成本；信封/导航失败复用既有引擎码。 */
async function scenarioExploreFailures(env: NodeJS.ProcessEnv): Promise<void> {
  // 坏参数（多给一个只读测量不接受的参数 / goal 为空串）都在取页之前拒绝。
  const responses: Array<Record<string, unknown>> = [];
  const rt = new SessionRuntime({
    hosts: ["example.test"],
    outDir: fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-session-drive-explore-bad-")),
    quiet: true,
    idleTimeoutMs: 0,
    env,
  }, { respond: (o) => { responses.push(o); }, log: () => {} }, "verify-session-drive-explore-bad");
  try {
    assert.equal(await rt.handleLine(JSON.stringify({ id: 9600, type: "explore", max: 5 })), false);
    const extra = responses.find((r) => r["id"] === 9600)!;
    assert.equal(extra["code"], "config_error");
    assert.ok(String(extra["reason"]).includes("goal"), "the reason names the only accepted parameter");
    assert.equal(await rt.handleLine(JSON.stringify({ id: 9601, type: "explore", goal: "   " })), false);
    assert.equal(responses.find((r) => r["id"] === 9601)!["code"], "config_error");
    // `goal:null` 同样拒绝：桥面把它当"非字符串"，引擎侧口径必须一致（不静默当缺省）。
    assert.equal(await rt.handleLine(JSON.stringify({ id: 9602, type: "explore", goal: null })), false);
    assert.equal(responses.find((r) => r["id"] === 9602)!["code"], "config_error");
    assert.equal((rt as unknown as SessionInternals).holder.session, null,
      "a bad explore never starts the browser (validation precedes the lazy session)");
  } finally {
    try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ }
  }
}


/* ------------------------------------------------------------------ main */

/**
 * 应用层显示兜底：headless / 已有 DISPLAY / 无 Xvfb 三种情况**不改变**原行为；
 * 只有"headful + 无 DISPLAY + 有 Xvfb"才补一块虚拟屏，且关闭时还原环境、回收进程。
 */
/**
 * 应用层显示兜底：headless / 已有 DISPLAY / 无 Xvfb 三种情况**不改变**原行为；
 * 只有"headful + 无 DISPLAY + 有 Xvfb"才补一块虚拟屏，且：
 *   - 就绪判据是"**我们自己的** lock PID"，不是"该号有人占"；
 *   - 同进程复用同一座屏，先关的持有者不会把后来者带走；
 *   - 进程退出兜底只挂一个 listener（不随句柄数增长）；
 *   - 最后一个持有者关闭后还原 DISPLAY、回收进程。
 */
async function scenarioHeadfulDisplayFallback(): Promise<void> {
  const prevDisplay = process.env.DISPLAY;
  const prevPath = process.env.PATH;
  const lockPidOf = (n: string): number | null => {
    try { const pid = Number.parseInt(fs.readFileSync(`/tmp/.X${n}-lock`, "utf-8").trim(), 10); return Number.isFinite(pid) ? pid : null; }
    catch { return null; }
  };
  const waitGone = async (n: string): Promise<boolean> => {
    for (let i = 0; i < 40; i += 1) {
      if (!fs.existsSync(`/tmp/.X11-unix/X${n}`)) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return !fs.existsSync(`/tmp/.X11-unix/X${n}`);
  };
  try {
    delete process.env.DISPLAY;
    const listeners0 = process.listenerCount("exit");
    assert.equal(await startHeadfulDisplay(false), null, "headless 不起屏");
    process.env.AMBERFLOW_XVFB_BIN = "/nonexistent/Xvfb";
    process.env.PATH = "";
    assert.equal(await startHeadfulDisplay(true), null, "无 Xvfb 时维持既有失败路径");
    assert.equal(lastXvfbProblem(), null, "没尝试过 ≠ 尝试失败（旧失败形态不变）");
    process.env.PATH = prevPath;
    delete process.env.AMBERFLOW_XVFB_BIN;

    const h = await startHeadfulDisplay(true);
    assert.ok(h !== null, "有 Xvfb 时补屏");
    assert.equal(process.env.DISPLAY, h.display, "DISPLAY 已指向虚拟屏");
    const n = h.display.slice(1);
    // 就绪判据是 lock 里的 PID（`headful-display` 的口径）；socket 由 Xvfb 随后创建，
    // 高负载下与 lock 之间有一个可观测的时间窗——断言按其上限等，而不是抢那一瞬。
    const socketReady = async (): Promise<boolean> => {
      for (let i = 0; i < 40; i += 1) {
        if (fs.existsSync(`/tmp/.X11-unix/X${n}`)) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      return fs.existsSync(`/tmp/.X11-unix/X${n}`);
    };
    assert.ok(await socketReady(), "X socket 就绪");
    assert.equal(lockPidOf(n), h.pid, "就绪判据归属：lock 的 PID 就是本次 spawn 的 Xvfb");

    // 复用：第二个持有者不新起进程；先关第一个，屏与第二个句柄都还活着。
    const h2 = await startHeadfulDisplay(true);
    assert.ok(h2 !== null, "同进程第二个 headful 复用同一座屏");
    assert.equal(h2.display, h.display, "复用同一个显示号");
    assert.equal(h2.pid, h.pid, "不新起 Xvfb 进程");
    await h.close();
    assert.ok(fs.existsSync(`/tmp/.X11-unix/X${n}`), "先关的持有者不回收整座屏");
    assert.equal(process.env.DISPLAY, h2.display, "复用者的 DISPLAY 不被前一个 close 抹掉");
    await h2.close();
    assert.ok(await waitGone(n), "最后一个持有者关闭后回收");
    assert.equal(process.env.DISPLAY, prevDisplay, "关闭后还原 DISPLAY");

    // listener：连续 12 次起/关，exit 监听不随句柄数增长。
    for (let i = 0; i < 12; i += 1) {
      const x = await startHeadfulDisplay(true);
      assert.ok(x !== null, `第 ${String(i + 1)} 次起屏`);
      await x.close();
    }
    assert.ok(process.listenerCount("exit") - listeners0 <= 1, "进程退出兜底只有一个 listener");

    // F5：自定义 env 的写入/还原按「真正写过的 env 对象」逐个做（undefined 必须 delete）。
    delete process.env.DISPLAY;
    const customEnv: NodeJS.ProcessEnv = { ...process.env };
    const hc = await startHeadfulDisplay(true, customEnv);
    assert.ok(hc !== null, "自定义 env 也补屏");
    assert.equal(customEnv.DISPLAY, hc.display, "自定义 env 的 DISPLAY 指向虚拟屏");
    assert.equal(process.env.DISPLAY, hc.display, "进程环境同时写入（浏览器继承进程环境）");
    await hc.close();
    assert.equal("DISPLAY" in customEnv, false, "自定义 env 的 DISPLAY 还原为 delete（不是字符串 \"undefined\"）");
    assert.equal("DISPLAY" in process.env, false, "进程环境同样 delete");

    process.env.DISPLAY = ":0";
    assert.equal(await startHeadfulDisplay(true), null, "已有 DISPLAY 不重复起屏");
  } finally {
    delete process.env.AMBERFLOW_XVFB_BIN;
    process.env.PATH = prevPath;
    if (prevDisplay === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = prevDisplay;
  }
}

async function main(): Promise<number> {
  const env = laneEnv();
  const server = await startFixtureServer();
  try {
    await scenarioAttachDrive(env, server.origin);
    await scenarioPilotRecord(env, server.origin);
  await scenarioAgentDeclaredFinish(env, server.origin);
  await scenarioProviderDegradedStatus(env, server.origin);
  await scenarioSessionAccounting(env, server.origin);
  await scenarioSessionCountPositive(env, server.origin);
  await scenarioSessionIntent(env, server.origin);
  await scenarioSessionAttest(env, server.origin);
  await scenarioSessionLoginWall(env, server.origin);
  await scenarioSessionLoginWallConsult(env, server.origin);
    await scenarioHandoffPlay(env, server.origin);
    await scenarioCompletionUnjudged(env, server.origin);
    await scenarioValidationBeforeBrowser(env);
    await scenarioBudgetTerminal(env, server.origin);
    await scenarioFrameExclusions(env);
    await scenarioFrameExclusionCaps();
    await scenarioScrollContainer(env, server.origin);
    await scenarioSecondSegment(env, server.origin);
    await scenarioHandoffRollover(env, server.origin);
    await scenarioAbortWithOpenHandoff(env, server.origin);
    await scenarioConsecutiveRollovers(env, server.origin);
    await scenarioSegmentCap(env, server.origin);
    await scenarioRunTerminals(env, server.origin);
    await scenarioExplore(env, server.origin);
    await scenarioExploreFailures(env);
    await scenarioHeadfulDisplayFallback();
  } finally {
    await server.close();
  }
  console.log("verify-session-drive: OK — 附着驾驶全链 + 交接期间 session 互证 + 校验先于浏览器 + 终态诊断 + 被排除 frame 两层可见性 + 滚动回退容器身份 + pilot 动作进会话 record + Agent finish 证明分层 + provider 降级可见 + 记账投影 + 终点见证 + 意图事实 + 账号墙授权 + 同会话多段驾驶（done/aborted/未决交接 + 新 goal = 新段，未决交接无 goal = handoff_open，4 段上限，driveClose/browser_dead 仍运行终态）+ explore 只读测量（零动作/零步/零记录/同池/去重/登录墙/交接不退休）+ 未声明完成判据的显式警告（摘要尾句、声明前后行为逐字节一致）二十七场景全过（零模型、同一 page、宿主浏览器不被 pilot 关闭）");
  return 0;
}

try {
  process.exit(await main());
} catch (e) {
  const message = e instanceof Error ? e.message : String(e);
  console.error(`verify-session-drive: FAIL — ${message}`);
  const environment = /Executable doesn't exist|Failed to launch|browserType\.launch|Executable path/i.test(message);
  process.exit(environment ? 2 : 1);
}
