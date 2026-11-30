/**
 * verify-pilot-loop —— **P0 产物链 lane**（`MAIN_DRIVER_IMPLEMENTATION_PLAN` W-P0-1；非门禁）。
 *
 * 验的是「pilot 驾驶 → 会话 `--record` / pilot trace → export → 骨架 → dry」整条链：
 *   ① 纯映射：`type:"drive"` → 会话 record 平铺行；handoff/command = null；hints 去重 ≤4；
 *   ② 端到端：真 `SessionRuntime` + agent 驾驶（零模型）走 2 步 → 会话 record 被 `readRecord`
 *      全量解析（`i` 严格递增）→ `exportSessionRecord` steps=2 → `apps check` 同源 dry 通过；
 *      同一 session 的 pilot trace 经 `readPilotTrace` 还原出**逐字段相同**的 actions；
 *   ③ 格式判别：会话首行 `type:"drive"`+`op` 仍判 session；纯证据 pilot trace / 空 record 导出**失败**
 *      （不得 `steps:0, ok:true` 静默流进落地率）；非 induce 模板与 draft 口径保持基线。
 *   ④ 有界捕获：`page.evaluate` 不返回时快照仍限时退出并落日志。
 *
 * 纪律：本地静态夹具 + 无头 chromium；决策源指向不可达的 127.0.0.1:1（agent 驾驶不发模型票）。
 * 用法：npm run verify:pilot-loop    退出码：0 全过 / 1 红 / 2 环境错误。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { SessionRuntime } from "../src/app/session-runtime.ts";
import type { SessionSink } from "../src/app/session-runtime-contract.ts";
import type { SessionPilotDriver } from "../src/app/session-driver.ts";
import { recordRowFromPilotLine } from "../src/app/pilot-record.ts";
import {
  EXPORT_DONE_PLACEHOLDER, detectRecordKind, exportSessionRecord, readPilotTrace, readRecord,
  type RecordedAction,
} from "../src/app/session-export.ts";
import { dryRunFlow, loadScriptApp } from "../src/app/app-script.ts";
import { runScriptApp } from "../src/app/app-runner.ts";
import { PilotStateCapture } from "../src/app/pilot-state-capture.ts";

const UNREACHABLE_PROVIDER = "http://127.0.0.1:1";
const RUN_ID = "pilot-loop";

/* ------------------------------------------------------------------ 静态夹具 */

const PAGES: Record<string, string> = {
  "/a.html": `<!doctype html><html><head><meta charset="utf-8"><title>loop a</title></head><body>
<a id="to-b" href="/b.html">Continue</a></body></html>`,
  "/b.html": `<!doctype html><html><head><meta charset="utf-8"><title>loop b</title></head><body>
<a id="to-c" href="/c.html">Continue</a></body></html>`,
  "/c.html": `<!doctype html><html><head><meta charset="utf-8"><title>loop c</title></head><body>
<div id="done">done</div><button id="noop" type="button">No-op</button>
<a id="to-d" href="/d.html">Continue</a></body></html>`,
  "/d.html": `<!doctype html><html><head><meta charset="utf-8"><title>loop d</title></head><body>
<div id="done2">done2</div></body></html>`,
};

async function startFixtureServer(): Promise<{ origin: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const html = PAGES[pathname];
    if (html === undefined) { res.statusCode = 404; res.end("not found"); return; }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e === undefined ? resolve() : reject(e)))),
  };
}

function laneEnv(): NodeJS.ProcessEnv {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-loop-home-"));
  Object.assign(process.env, {
    AMBERFLOW_HOME: home,
    AMBERFLOW_DECISION_BASE_URL: UNREACHABLE_PROVIDER,
    AMBERFLOW_DECISION_API_KEY: "unused-lane-key",
    AMBERFLOW_DECISION_MODEL: "unused-lane-model",
  });
  return process.env;
}

/* ------------------------------------------------------------------ 测试侧注入面 */

interface SessionInternals { driver: SessionPilotDriver | null }

type Request = (type: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** 按 CLI 协议逐行发请求（id 匹配响应；close 之外的请求不得结束会话）。 */
function makeClient(rt: SessionRuntime, responses: Array<Record<string, unknown>>): Request {
  let seq = 0;
  return async (type, args = {}) => {
    const id = ++seq;
    const before = responses.length;
    assert.equal(await rt.handleLine(JSON.stringify({ id, type, ...args })), false, `${type} must not end the session`);
    const resp = responses.slice(before).find((r) => r["id"] === id);
    assert.ok(resp !== undefined, `${type} must answer request ${id}`);
    return resp!;
  };
}

/* ------------------------------------------------------------------ 场景 */

/** ① 纯映射：drive → 平铺行；handoff/command → null；字段有界。 */
function scenarioPureMapping(): void {
  const line = {
    i: 0, ts: "2026-01-01T00:00:00.000Z", type: "drive",
    goal: "Open the detail page", picked_by: "rule",
    action: {
      op: "click", target: "Open the detail page", ref: "e1", how: "click",
      ok: true, changed: true, elapsed_ms: 42, step: 1, picked_by: "rule",
      observe_hints: ["#detail-link", "link[href=detail.html]", "#detail-link", ""],
    },
    url_before: "http://127.0.0.1/home.html",
    url_after: "http://127.0.0.1/detail.html",
  };
  const row = recordRowFromPilotLine(line);
  assert.ok(row !== null, "drive line maps to a record row");
  assert.equal(row!["type"], "drive");
  assert.equal(row!["op"], "click");
  assert.equal(row!["target"], "Open the detail page");
  assert.equal(row!["ok"], true);
  assert.equal(row!["changed"], true);
  assert.equal(row!["url"], "http://127.0.0.1/detail.html");
  assert.deepEqual(row!["observe_hints"], ["#detail-link", "link[href=detail.html]"],
    "hints are de-duplicated in order and bounded");
  assert.equal(row!["i"], undefined, "adapter does not invent the record index");

  assert.equal(recordRowFromPilotLine({ type: "handoff" }), null, "handoff is evidence, not an action");
  assert.equal(recordRowFromPilotLine({ type: "command" }), null, "command is evidence, not an action");
  assert.equal(recordRowFromPilotLine({ type: "drive", action: {} }), null, "drive without op is not an action");
  assert.equal(recordRowFromPilotLine({ type: "drive", action: { op: "" } }), null, "empty op is not an action");
}

/** 等 trace 里至少出现 n 条 `type:"drive"` 行（`close()` 的 stream.end 是异步 flush）。 */
async function waitForTraceLines(file: string, n: number, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = fs.readFileSync(file, "utf-8");
      const count = raw.split(/\r?\n/).filter((line) => line.includes('"type":"drive"')).length;
      if (count >= n) return;
    } catch { /* 文件还没创建：继续等 */ }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`pilot trace ${JSON.stringify(file)} did not reach ${n} drive rows within ${timeoutMs}ms`);
}

/** ② 端到端：真会话（agent 驾驶 2 步 + 手写 act + 第 3 个 pilot 步）→ 导出/归纳/真跑/混用不绑错。 */
async function scenarioEndToEnd(origin: string): Promise<void> {
  const env = laneEnv();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-loop-out-"));
  const recordPath = path.join(outDir, "actions.jsonl");
  const responses: Array<Record<string, unknown>> = [];
  const sink: SessionSink = { respond: (o) => { responses.push(o); }, log: () => {} };
  const rt = new SessionRuntime({
    url: `${origin}/a.html`,
    hosts: [new URL(origin).hostname],
    outDir,
    record: recordPath,
    quiet: true,
    idleTimeoutMs: 0,
    env,
  }, sink, RUN_ID);
  let sessionClosed = false;
  try {
    await rt.start();
    const request = makeClient(rt, responses);
    const started = await request("drive", { goal: "Continue", driver: "agent", max_steps: 5 });
    assert.equal(started["ok"], true);
    assert.equal(started["status"], "await_pick", "agent driver waits for the first named target");
    const step1 = await request("driveCommand", { cmd: "resume", hint: "#to-b" });
    assert.equal(step1["outcome"], "drive");
    const step2 = await request("driveCommand", { cmd: "resume", hint: "#to-c" });
    assert.equal(step2["outcome"], "drive");

    // ---- happy path（此刻 record 只有 2 个 pilot 动作）：export + 归纳 + 真跑 ----
    const read2 = readRecord(recordPath);
    assert.deepEqual(read2.problems, []);
    assert.equal(read2.entry, `${origin}/a.html`, "the open row still supplies the entry page");
    assert.equal(read2.actions.length, 2, "two pilot actions are two exportable actions");
    assert.deepEqual(read2.actions.map((a) => a.i), [1, 2], "record indices increase from 1 without holes");
    const appDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-loop-app-"));
    const exported = exportSessionRecord({ record: recordPath, out: appDir, id: "pilot-loop-fixture", force: true });
    assert.equal(exported.ok, true, `export must succeed (problems=${exported.problems.join("；")})`);
    assert.equal(exported.steps, 2, "the exported skeleton has two steps");
    assert.equal(exported.draft, true, "a non-induce skeleton is explicitly a draft (placeholders remain)");
    assert.ok(exported.placeholders > 0, "the skeleton reports its placeholder count");
    const loaded = await loadScriptApp(path.join(appDir, "app.mjs"));
    const dry = await dryRunFlow(loaded, {});
    assert.deepEqual(dry.problems, [], "the exported skeleton passes the apps-check dry path");

    const driver = (rt as unknown as SessionInternals).driver;
    assert.ok(driver !== null, "the session hosts one pilot driver");
    const statesDir = path.join(driver!.outDir, "states");
    assert.ok(fs.existsSync(path.join(statesDir, "1-before.json")), "captureStates writes step 1 before");
    assert.ok(fs.existsSync(path.join(statesDir, "2-after.json")), "captureStates writes step 2 after");
    const inducedDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-loop-induced-"));
    const induced = exportSessionRecord({
      record: recordPath, statesDir, induce: true,
      finalSignal: { css_exists: "#done" },
      out: inducedDir, id: "pilot-loop-induced", force: true,
    });
    assert.equal(induced.ok, true, `induced export must succeed (problems=${induced.problems.join("；")})`);
    assert.equal(induced.steps, 2);
    assert.equal(induced.induced, 2, "both steps get an induced done");
    assert.equal(induced.draft, false, "final_signal present + all steps induced = not a draft");
    const inducedSource = fs.readFileSync(path.join(inducedDir, "app.mjs"), "utf-8");
    assert.equal(inducedSource.includes(EXPORT_DONE_PLACEHOLDER), false, "no TODO placeholder in an induced export");
    assert.equal(induced.placeholders, 0, "the placeholder count is zero when every done is induced");
    assert.ok(inducedSource.includes("all_of"), "compound (all_of) evidence is preferred when available");
    assert.ok(inducedSource.includes('invariants: [{ id: "final", signal:'), "final_signal is mapped to meta.invariants");
    const inducedLoaded = await loadScriptApp(path.join(inducedDir, "app.mjs"));
    const inducedDry = await dryRunFlow(inducedLoaded, {});
    assert.deepEqual(inducedDry.problems, [], "induced export passes apps-check dry");
    const replay = await runScriptApp(inducedLoaded, { outDir: fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-loop-replay-")), verbose: false });
    assert.equal(replay.ok, true, `induced app must replay with zero intervention (ok=${replay.ok}, completed=${replay.completed})`);
    assert.ok(replay.invariants.length > 0 && replay.invariants.every((i) => i.held), "replay end-state invariants hold");

    // ---- 缺快照：--induce 缺省失败；--allow-unresolved 才写 draft（TODO 仍在） ----
    const emptyStates = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-loop-nostate-"));
    const noState = exportSessionRecord({
      record: recordPath, statesDir: emptyStates, induce: true,
      finalSignal: { css_exists: "#done" },
      out: fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-loop-nostate-out-")),
      id: "pilot-loop-nostate", force: true,
    });
    assert.equal(noState.ok, false, "missing states must fail without --allow-unresolved");
    assert.ok(noState.problems.some((p) => p.includes("could not induce done")), "the failure names the unresolved steps");
    const draftDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-loop-draft-"));
    const draft = exportSessionRecord({
      record: recordPath, statesDir: emptyStates, induce: true, allowUnresolved: true,
      finalSignal: { css_exists: "#done" },
      out: draftDir, id: "pilot-loop-draft", force: true,
    });
    assert.equal(draft.ok, true, "allow-unresolved writes a draft");
    assert.equal(draft.draft, true, "the draft flag is explicit");
    assert.ok(fs.readFileSync(path.join(draftDir, "app.mjs"), "utf-8").includes(EXPORT_DONE_PLACEHOLDER), "draft keeps TODO placeholders");

    // ---- 有快照但无 final_signal：draft（invariants 空；不计落地率） ----
    const noFinalDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-loop-nofinal-"));
    const noFinal = exportSessionRecord({
      record: recordPath, statesDir, induce: true,
      out: noFinalDir, id: "pilot-loop-nofinal", force: true,
    });
    assert.equal(noFinal.ok, true);
    assert.equal(noFinal.draft, true, "no final_signal = draft even when all steps induced");
    assert.ok(fs.readFileSync(path.join(noFinalDir, "app.mjs"), "utf-8").includes("invariants: [],"), "no invariant without final_signal");

    // ---- 混用：手写 act（无 step）不得绑定 pilot 第 3 步的快照 ----
    const manual = await request("act", { op: "click", target: "#noop" });
    assert.equal(manual["ok"], true, "manual act on the same session succeeds");
    const step3 = await request("driveCommand", { cmd: "resume", hint: "#to-d" });
    assert.equal(step3["outcome"], "drive");
    const droveClosed = await request("driveClose");
    assert.equal(droveClosed["ok"], true);

    await waitForTraceLines(path.join(driver!.outDir, "pilot-trace.jsonl"), 3);
    const readAll = readRecord(recordPath);
    assert.deepEqual(readAll.problems, []);
    assert.equal(readAll.actions.length, 4, "two pilot + one manual + one pilot");
    assert.deepEqual(readAll.actions.map((a) => a.i), [1, 2, 3, 4], "record indices stay strictly increasing");
    const manualRow = readAll.actions[2]!;
    assert.equal(manualRow.step, undefined, "a manual act row carries no pilot step");
    const trace = readPilotTrace(path.join(driver!.outDir, "pilot-trace.jsonl"));
    assert.deepEqual(trace.problems, []);
    assert.equal(trace.actions.length, 3, "the pilot trace restores three actions");
    const shape = (a: RecordedAction) => ({
      op: a.op, target: a.target, ok: a.ok, changed: a.changed, url: a.url, hints: a.observe_hints,
    });
    assert.deepEqual(
      readAll.actions.filter((a) => a.step !== undefined).map(shape),
      trace.actions.map(shape),
      "pilot rows agree field-for-field; the manual row is excluded by lack of step",
    );

    const mixedDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-loop-mixed-"));
    const mixed = exportSessionRecord({
      record: recordPath, statesDir, induce: true, allowUnresolved: true,
      finalSignal: { css_exists: "#done2" },
      out: mixedDir, id: "pilot-loop-mixed", force: true,
    });
    assert.equal(mixed.ok, true);
    assert.equal(mixed.steps, 4, "manual act is also a flow step");
    assert.equal(mixed.induced, 3, "three pilot steps get induced done");
    assert.equal(mixed.placeholders, 1, "only the manual step keeps a placeholder");
    assert.equal(mixed.draft, true, "the manual step has no snapshot = draft");
    const mixedSource = fs.readFileSync(path.join(mixedDir, "app.mjs"), "utf-8");
    const stepBlock = (n: number): string => {
      const i = mixedSource.indexOf(`const s${n} = `);
      assert.ok(i >= 0, `generated step s${n} exists`);
      return mixedSource.slice(i, mixedSource.indexOf("});", i));
    };
    assert.ok(stepBlock(3).includes(EXPORT_DONE_PLACEHOLDER),
      "the manual step keeps the TODO placeholder (not another step's snapshot)");
    assert.equal(stepBlock(4).includes(EXPORT_DONE_PLACEHOLDER), false,
      "the third pilot step gets its own induced done");

    // ---- pilot trace 的「成功导出」分支（3 步） ----
    const traceAppDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-loop-trace-app-"));
    const traceExport = exportSessionRecord({
      record: path.join(driver!.outDir, "pilot-trace.jsonl"), out: traceAppDir, id: "pilot-loop-trace", force: true,
    });
    assert.equal(traceExport.ok, true, `pilot trace export must succeed (problems=${traceExport.problems.join("；")})`);
    assert.equal(traceExport.steps, 3, "pilot trace export has three steps");
    assert.equal(traceExport.draft, true, "a non-induce trace export is a draft");
    assert.ok(traceExport.placeholders > 0, "a non-induce trace export reports placeholders");
    const traceLoaded = await loadScriptApp(path.join(traceAppDir, "app.mjs"));
    const traceDry = await dryRunFlow(traceLoaded, {});
    assert.deepEqual(traceDry.problems, [], "pilot trace export also passes the apps-check dry path");

    assert.equal(await rt.handleLine(JSON.stringify({ id: 999, type: "close" })), true);
    sessionClosed = true;
  } finally {
    if (!sessionClosed) {
      try { await rt.finish("eof"); } catch { /* 收尾失败不掩盖断言 */ }
    }
  }
}

/** ④ 有界捕获：evaluate 不返回时 before/after 仍限时返回（不挂住驾驶热路径）。 */
async function scenarioBoundedCapture(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-loop-capture-"));
  const logs: string[] = [];
  const cap = new PilotStateCapture(dir, (l) => logs.push(l));
  const stuck = { evaluate: () => new Promise(() => {}) } as never;
  const startedAt = Date.now();
  await cap.before(1, stuck);
  await cap.after(1, stuck);
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 8000, `capture must return within the bound (took ${elapsed}ms)`);
  assert.ok(logs.some((l) => l.includes("timed out")), "the timeout is logged (no silent hang)");
}

/** ③ 格式判别与「纯证据 trace 不得假装成功」。 */
function scenarioFormatAndEmpty(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-loop-detect-"));

  // 会话首行恰好是 `type:"drive"` 且有顶层 op：判别子必须仍判 session（脆边界，钉住）。
  const session = path.join(dir, "session-drive-first.jsonl");
  fs.writeFileSync(session, [
    JSON.stringify({ type: "drive", op: "click", target: "Continue", ok: true, changed: true, url: "http://127.0.0.1/b.html" }),
    JSON.stringify({ type: "open", url: "http://127.0.0.1/a.html" }),
  ].join("\n"), "utf-8");
  assert.equal(detectRecordKind(session), "session", "flat rows stay on the session reader even when type is drive");
  const flat = readRecord(session);
  assert.deepEqual(flat.problems, []);
  assert.equal(flat.actions.length, 1, "the flat drive row is still an action");

  // 缺省导出（非 induce）必须保持基线模板与 draft 口径（占位符 = draft，不冒充可落地）。
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-loop-legacy-"));
  const legacy = exportSessionRecord({ record: session, out: legacyDir, id: "pilot-legacy", force: true });
  assert.equal(legacy.ok, true, `legacy export must succeed (problems=${legacy.problems.join("；")})`);
  assert.equal(legacy.draft, true, "a non-induce skeleton is a draft");
  const legacySource = fs.readFileSync(path.join(legacyDir, "app.mjs"), "utf-8");
  assert.ok(legacySource.includes(" *   - 只还原**动作序列**"), "the baseline header keep its ` * ` prefix");
  assert.ok(legacySource.includes("  // 结束态不变量：导出不发明，留空由作者补（空数组 = ctx.done() 恒过）。"),
    "the non-induce invariant note is byte-identical to the baseline");

  // 空会话 record + --induce：不得写 steps:0 的「非 draft」产物。
  const emptyRecord = path.join(dir, "empty.jsonl");
  fs.writeFileSync(emptyRecord, "", "utf-8");
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-loop-emptyrec-"));
  const empty = exportSessionRecord({
    record: emptyRecord, induce: true, finalSignal: { css_exists: "#done" }, out: emptyDir, id: "pilot-empty-record", force: true,
  });
  assert.equal(empty.ok, false, "an empty session record cannot be induced");
  assert.ok(empty.problems.some((p) => p.includes("needs driving actions")), "the empty-record failure names the reason");
  assert.equal(fs.existsSync(path.join(emptyDir, "app.mjs")), false, "no file is written for an empty record");

  // 非法 --final-signal：即使不带 --induce 也必须被校验，不得原样写进 invariants。
  const badSignal = exportSessionRecord({
    record: session, finalSignal: { css_exists: "#done", bogus_op: 1 },
    out: fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-loop-badsig-")), id: "pilot-badsig", force: true,
  });
  assert.equal(badSignal.ok, false, "an invalid final signal is rejected without --induce too");

  // 纯证据 pilot trace：0 动作 → 导出必须失败，且不写 app.mjs。
  const evidenceOnly = path.join(dir, "pilot-only.jsonl");
  fs.writeFileSync(evidenceOnly, [
    JSON.stringify({ type: "handoff", handoff: { stop_code: "needs_value" } }),
    JSON.stringify({ type: "command", command: "resume", args: {} }),
  ].join("\n"), "utf-8");
  assert.equal(detectRecordKind(evidenceOnly), "pilot");
  const read = readPilotTrace(evidenceOnly);
  assert.deepEqual(read.problems, []);
  assert.equal(read.actions.length, 0, "evidence-only trace yields no actions");
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-loop-empty-"));
  const exported = exportSessionRecord({ record: evidenceOnly, out, id: "pilot-empty", force: true });
  assert.equal(exported.ok, false, "an evidence-only pilot trace must fail loudly");
  assert.ok(exported.problems.some((p) => p.includes("no driving actions")),
    `the failure names the reason (got ${exported.problems.join("；")})`);
  assert.equal(fs.existsSync(path.join(out, "app.mjs")), false, "no skeleton is written on failure");
}

async function main(): Promise<number> {
  const server = await startFixtureServer();
  try {
    scenarioPureMapping();
    console.log("PASS ① pilot drive 行 → 会话 record 平铺行（handoff/command/缺 op 不映射）");
    await scenarioBoundedCapture();
    console.log("PASS ①b 状态捕获有界：evaluate 不返回也能限时退出并落日志");
    await scenarioEndToEnd(server.origin);
    console.log("PASS ② 真会话（2 pilot + 手写 act + 第 3 pilot）→ export/归纳/真跑；混用不绑错快照；draft 口径");
    scenarioFormatAndEmpty();
    console.log("PASS ③ 格式判别（含脆边界）与纯证据 trace 导出失败（不写空骨架）");
    console.log("verify-pilot-loop: OK（4 组断言）");
    return 0;
  } finally {
    await server.close();
  }
}

main().then((code) => { process.exitCode = code; }).catch((e) => {
  console.error(`verify-pilot-loop: FAIL — ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  process.exitCode = 1;
});
