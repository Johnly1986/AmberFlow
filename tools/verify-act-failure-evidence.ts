/**
 * verify-act-failure-evidence —— act 失败面证据的**离线自证** lane（非门禁）。
 *
 * 定位：本地静态页 + 无头 chromium + `BrowserMiddleware` 直驱，零模型、零外部请求。
 * 回答两个具体问题：
 *   1. **宽扫发放判据**（F87 ③）：被第三方元素遮挡时，失败响应要带 `wide_scan` 且候选里
 *      含遮罩上的可点控件，作者才有替代路径可选；`offscreen` / `zero-size`（处置是滚动/
 *      换目标，不是"视野不够"）与 `stale_ref` 等其余停因一律不发。
 *   2. **落空诊断的轨迹归档**（F72 ③）：`missDiagRecord` 把 pool_size / 候选有界投影出来，
 *      使"写法不对"与"目标不在页"在事后可分；无相近候选时不造键（不补空数组）。
 *
 * 边界事实（不判 PASS/FAIL）：在 DOM 但不可见的目标会被 DRF/身份回捞解析到 locator，
 * 结果是 `action_failed` 而非 `target_not_found` —— 所以 `in_dom_but_not_admitted` 的
 * 触发窗口比字面窄，这里只作 INFO 记录。
 *
 * 用法：node --experimental-strip-types tools/verify-act-failure-evidence.ts
 * 退出码：0 全 PASS / 1 任一断言失败 / 2 环境错误（chromium 缺失等）。
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { actFailureEvidence, missDiagRecord } from "../src/app/session-act-failure-evidence.ts";
import { buildMiddleware } from "../src/app/middleware-factory.ts";
import { browserSession } from "../src/engine/executor.ts";
import type { AnyPage } from "../src/engine/executor-types.ts";
import { installDecisionProvider } from "../src/model/decision-provider.ts";
import { installLayaRuntime } from "../src/model/model.ts";

const PAGE = `<!DOCTYPE html>
<html lang="zh"><head><meta charset="utf-8"><title>covered</title></head>
<body>
  <main><button type="button" data-test="submit">提交申请</button></main>
  <div id="hidden-panel" style="display:none"><button id="ghost" type="button">幽灵按钮</button></div>
  <div id="banner" style="position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:9999">
    <button type="button" data-test="consent">同意</button>
  </div>
</body></html>`;

const REPO = path.resolve(import.meta.dirname, "..");

/** 修复记忆夹具：稳定句柄按钮（可走通）+ 裸词按钮 + 一个可 fill 的输入框（op 守卫用）。 */
const REPAIR_PAGE = `<!DOCTYPE html>
<html lang="zh"><head><meta charset="utf-8"><title>repair</title></head>
<body>
  <main>
    <button type="button" data-test="submit">提交</button>
    <button type="button" id="plain">继续</button>
    <input id="note" type="text" aria-label="备注">
  </main>
</body></html>`;

let failures = 0;
function check(label: string, ok: boolean, detail: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail === "" ? "" : ` — ${detail}`}`);
  if (!ok) failures += 1;
}

/** 反向断言用的 mock 会话面：不抽池、不真开页面（offscreen/zero-size 本就不该走到宽扫）。 */
function mockDeps(): Parameters<typeof actFailureEvidence>[1] {
  return {
    page: { url: () => "https://example.test/" } as unknown as AnyPage,
    target: "t", actOp: "click", req: {}, startedAt: Date.now(), actionCount: 1,
    outDir: "", hosts: null,
    mw: () => ({ overlayEvidence: async () => null }) as never,
    log: () => {}, recentHint: () => ({ diag: {}, reasonLine: "" }), rememberedHint: () => null, amb: {},
  };
}

/* ------------------------------------------------------------------ 修复记忆（会话面） */

interface RepairStep { id: number; request: Record<string, unknown> }

interface SessionRun {
  exitCode: number;
  responses: Map<number, Record<string, unknown>>;
  stderrTail: string;
}

const REPAIR_TIMEOUT_MS = 180_000;
/** 决策源统一不可达：本 lane 零模型（会话 act 面不 import provider），避免装配本机工件。 */
const UNREACHABLE_PROVIDER = "http://127.0.0.1:1";

/**
 * 一次会话的剧本（id 顺序即断言顺序；值只来自本工具显式给出）。
 * 第 2 步落空 → 第 3 步换稳定句柄走通（学）→ 第 4 步同一 target 再落空（该带提示）；
 * 第 5 步落空 → 第 6 步用**裸词**走通（值守卫：裸词不是更可寻址的修复，不学）→
 * 第 7 步同一 target 再落空（不该带提示）；第 8 步落空 → 第 9 步换**不同 op**（fill）走通
 * 不配对（op 守卫）→ 第 10 步同一 target 再落空（不该带提示）。
 */
function repairScript(origin: string): RepairStep[] {
  return [
    { id: 1, request: { type: "open", url: `${origin}/repair.html` } },
    { id: 2, request: { type: "act", op: "click", target: "#missing-one" } },
    { id: 3, request: { type: "act", op: "click", target: "[data-test=submit]" } },
    { id: 4, request: { type: "act", op: "click", target: "#missing-one" } },
    { id: 5, request: { type: "act", op: "click", target: "#missing-two" } },
    { id: 6, request: { type: "act", op: "click", target: "提交" } },
    { id: 7, request: { type: "act", op: "click", target: "#missing-two" } },
    { id: 8, request: { type: "act", op: "click", target: "#missing-three" } },
    { id: 9, request: { type: "act", op: "fill", target: "#note", value: "x" } },
    { id: 10, request: { type: "act", op: "click", target: "#missing-three" } },
    { id: 11, request: { type: "close" } },
  ];
}

/** 落空响应里"修复记忆"那一层：命中才有 `remembered_hint`（提示，不是证据块）。 */
function rememberedOf(resp: Record<string, unknown> | undefined): string | null {
  const v = resp?.["remembered_hint"];
  return typeof v === "string" && v !== "" ? v : null;
}

const keySet = (resp: Record<string, unknown> | undefined): string =>
  resp === undefined ? "<missing>" : Object.keys(resp).sort().join(",");

/**
 * 跑一次真实 `amber session` 子进程（`--input` JSONL），按 id 收协议响应。
 * `memory`：true = `on`；false = 不传；字符串 = 原样作为 `--hint-memory <值>`。
 * `cwd` 可覆盖（测"关闭词不能在 cwd 落盘"时换成临时目录，避免误伤仓库）。
 */
async function runRepairSession(
  steps: RepairStep[], home: string, memory: boolean | string, cwd: string = REPO,
): Promise<SessionRun> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amberflow-repair-run-"));
  const inputFile = path.join(dir, "requests.jsonl");
  fs.writeFileSync(inputFile, `${steps.map((x) => JSON.stringify({ id: x.id, ...x.request })).join("\n")}\n`);
  fs.mkdirSync(home, { recursive: true });
  const child = spawn(process.execPath, [
    "--experimental-strip-types", path.join(REPO, "src/cli/main.ts"), "session",
    "--input", inputFile,
    "--out", path.join(dir, "evidence"),
    "--idle-timeout-ms", String(REPAIR_TIMEOUT_MS),
    ...(memory === false ? [] : ["--hint-memory", memory === true ? "on" : memory]),
  ], {
    cwd,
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
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    for (const line of chunk.split("\n")) {
      const text = line.trim();
      if (text === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        continue;
      }
      if (typeof parsed !== "object" || parsed === null) continue;
      const obj = parsed as Record<string, unknown>;
      if (typeof obj["id"] === "number") responses.set(obj["id"] as number, obj);
    }
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-4_000); });
  const exitCode = await new Promise<number>((resolve) => {
    const timer = setTimeout(() => { try { child.kill(); } catch { /* already dead */ } resolve(-99); }, REPAIR_TIMEOUT_MS);
    child.on("exit", (code) => { clearTimeout(timer); resolve(code ?? -1); });
  });
  return { exitCode, responses, stderrTail };
}

/** 仓库工作区是否被这次 lane 改动（只比较开关前后的 git status 文本）。 */
function gitStatus(): string {
  try {
    return execFileSync("git", ["status", "--porcelain"], { cwd: REPO, encoding: "utf8" }).trim();
  } catch {
    return "<git unavailable>";
  }
}

/**
 * 修复记忆的 A/B/C/D 四跑 + 关闭词四值（同一台机器、同一夹具；HOME 与 cwd 全部是临时目录）：
 *   A（`--hint-memory on`，HOME=H）：学一条并落盘；
 *   B（`--hint-memory on`，HOME=H）：新会话直接读盘上的记忆（持久化）；
 *   C（缺省 off，HOME=H2 全新）：响应**零新键**、且 H2 下不产生任何文件；
 *   D（`--hint-memory off`，HOME=H3 全新、cwd=临时目录）：与缺省 off 同形，且 cwd 不出现
 *     名为 `off` 的 sidecar（曾把 off 当文件写进 cwd）；`OFF`/`none`/`false` 同口径。
 *   另有模式词大小写（`ON`）与显式文件落点：两者都不得在 cwd 生成 sidecar。
 * 关键不是"键出现过"，而是"它只是提示"：各跑 `close.actions` 都等于发出的 act 条数。
 */
async function checkRepairMemory(origin: string): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "amberflow-repair-home-"));
  const homeOn = path.join(root, "home-on");
  const homeOff = path.join(root, "home-off");
  const memoryFile = path.join(homeOn, "hint-memory", "session.json");
  const statusBefore = gitStatus();
  const ACTS = 9;

  const script = repairScript(origin);
  const runA = await runRepairSession(script, homeOn, true);
  const runB = await runRepairSession(script.slice(0, 2).concat([{ id: 3, request: { type: "close" } }]), homeOn, true);
  const runC = await runRepairSession(script, homeOff, false);

  check("修复记忆：A/B/C 会话子进程都干净退出", runA.exitCode === 0 && runB.exitCode === 0 && runC.exitCode === 0,
    `exit=${runA.exitCode}/${runB.exitCode}/${runC.exitCode} stderr=${runA.stderrTail.slice(-200)}`);

  // ---- ① 默认 off ⇒ 零新键：off 响应的键集 = on 响应去掉 remembered_hint 后的键集。
  check("默认 off：同一 target 再落空不带 remembered_hint",
    rememberedOf(runC.responses.get(4)) === null && rememberedOf(runC.responses.get(7)) === null
      && rememberedOf(runC.responses.get(10)) === null,
    `#4 keys=${keySet(runC.responses.get(4))}`);
  const onKeys4 = keySet(runA.responses.get(4)).split(",").filter((k) => k !== "remembered_hint").sort().join(",");
  check("默认 off ⇒ 响应零新键（键集与开启记忆时逐键相同）",
    keySet(runC.responses.get(4)) === onKeys4,
    `off=${keySet(runC.responses.get(4))} on-minus=${onKeys4}`);
  check("默认 off：连记忆 sidecar 都不创建（新 HOME 下无 hint-memory）",
    !fs.existsSync(path.join(homeOff, "hint-memory")),
    `exists=${fs.existsSync(path.join(homeOff, "hint-memory"))}`);

  // ---- ② 学到的只是提示：带键、executed:false、零额外动作。
  const learned = rememberedOf(runA.responses.get(4));
  check("开启记忆：同一 target 再落空带 remembered_hint = 上次走通的 target",
    learned === "[data-test=submit]", `remembered_hint=${JSON.stringify(learned)}`);
  check("提示未自动执行：executed:false 且 close.actions 恰等于 act 请求数",
    runA.responses.get(4)?.["executed"] === false
      && runA.responses.get(11)?.["actions"] === ACTS
      && runC.responses.get(11)?.["actions"] === ACTS,
    `executed=${String(runA.responses.get(4)?.["executed"])} `
      + `actionsA=${String(runA.responses.get(11)?.["actions"])} actionsC=${String(runC.responses.get(11)?.["actions"])}`);
  check("值守卫：走通的值是裸词 ⇒ 不学（再落空不带提示）",
    rememberedOf(runA.responses.get(7)) === null, `#7 remembered=${JSON.stringify(rememberedOf(runA.responses.get(7)))}`);
  check("op 守卫：失败 click + 成功 fill 不配对（再落空不带提示）",
    rememberedOf(runA.responses.get(10)) === null,
    `#10 remembered=${JSON.stringify(rememberedOf(runA.responses.get(10)))}`);
  const reason4 = String(runA.responses.get(4)?.["reason"] ?? "");
  check("提示文案在 reason 尾部（说明未自动执行）",
    reason4.includes("走通过") && reason4.includes("未自动执行"), `reason4 tail=${reason4.slice(-120)}`);

  // ---- ③ 持久化只落 HOME：文件在 $AMBERFLOW_HOME/hint-memory/session.json，仓库 git status 不变。
  check("写入落在 $AMBERFLOW_HOME/hint-memory/session.json",
    fs.existsSync(memoryFile), `memoryFile=${memoryFile}`);
  let entries: Array<[string, string]> = [];
  try {
    entries = (JSON.parse(fs.readFileSync(memoryFile, "utf8")) as { hints?: Array<[string, string]> }).hints ?? [];
  } catch { /* 读不动 = 下面断言红 */ }
  check("sidecar 只有一条 (url+#hash → hint)，形状与 run 面共用格式一致",
    entries.length === 1 && entries[0]?.[1] === "[data-test=submit]"
      && entries[0]?.[0]?.startsWith(`${origin}/repair.html#`),
    JSON.stringify(entries).slice(0, 200));
  check("新会话读回盘上的记忆（跨会话持久化，不是只在内存）",
    rememberedOf(runB.responses.get(2)) === "[data-test=submit]",
    `#2 remembered=${JSON.stringify(rememberedOf(runB.responses.get(2)))}`);

  // ---- ④ 显式关闭词：--hint-memory off/OFF/none/false = 不传（不建目录、不建文件、不读）。
  const offWords = ["off", "OFF", "none", "false"];
  for (const word of offWords) {
    const homeWord = path.join(root, `home-${word.toLowerCase()}`);
    const cwdWord = fs.mkdtempSync(path.join(os.tmpdir(), `amberflow-repair-cwd-${word.toLowerCase()}-`));
    const run = await runRepairSession(
      [{ id: 1, request: { type: "open", url: `${origin}/repair.html` } },
        { id: 2, request: { type: "act", op: "click", target: "#missing-one" } },
        { id: 3, request: { type: "close" } }],
      homeWord, word, cwdWord,
    );
    const cwdFiles = fs.readdirSync(cwdWord);
    check(`--hint-memory ${word}：不在 cwd 落盘（不得出现名为 ${word} 的 sidecar）`,
      run.exitCode === 0 && !cwdFiles.includes(word) && cwdFiles.length === 0,
      `exit=${run.exitCode} cwd=${JSON.stringify(cwdFiles)} stderr=${run.stderrTail.slice(-160)}`);
    check(`--hint-memory ${word}：不建 hint-memory 目录、响应不带 remembered_hint`,
      !fs.existsSync(path.join(homeWord, "hint-memory"))
        && rememberedOf(run.responses.get(2)) === null
        && keySet(run.responses.get(2)) === keySet(runC.responses.get(2)),
      `home=${fs.existsSync(path.join(homeWord, "hint-memory"))} #2=${keySet(run.responses.get(2))}`);
  }

  // ---- ⑤ 模式词大小写：`ON` 与 `on` 同义（否则会在 cwd 生成名为 ON 的 sidecar）。
  const homeUpper = path.join(root, "home-on-upper");
  const cwdUpper = fs.mkdtempSync(path.join(os.tmpdir(), "amberflow-repair-cwd-on-"));
  const runUpper = await runRepairSession(script, homeUpper, "ON", cwdUpper);
  const upperCwdFiles = fs.readdirSync(cwdUpper);
  check("--hint-memory ON：按 on 处理（落 $AMBERFLOW_HOME，不在 cwd 生成 ON 文件）",
    runUpper.exitCode === 0 && upperCwdFiles.length === 0
      && fs.existsSync(path.join(homeUpper, "hint-memory", "session.json"))
      && rememberedOf(runUpper.responses.get(4)) === rememberedOf(runA.responses.get(4)),
    `exit=${runUpper.exitCode} cwd=${JSON.stringify(upperCwdFiles)} `
      + `home=${fs.existsSync(path.join(homeUpper, "hint-memory"))} `
      + `#4=${JSON.stringify(rememberedOf(runUpper.responses.get(4)))}`);

  check("仓库工作区未被本 lane 改动（git status 前后一致）",
    gitStatus() === statusBefore && !fs.existsSync(path.join(REPO, "hint-memory")),
    `before=${statusBefore.slice(0, 120)}`);
}

async function main(): Promise<number> {
  installLayaRuntime(null);
  installDecisionProvider(null);
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    res.end(pathname === "/repair.html" ? REPAIR_PAGE : PAGE);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  if (addr === null || typeof addr === "string") return 2;
  const origin = `http://127.0.0.1:${addr.port}`;
  let session: Awaited<ReturnType<typeof browserSession>> | null = null;
  try {
    session = await browserSession(true);
    const page: AnyPage = session.page;
    await page.goto(`${origin}/x.html`, { waitUntil: "domcontentloaded", timeout: 15_000 });
    const mw = buildMiddleware({
      face: "session",
      confirmPolicy: { kind: "default-deny" },
      options: { hosts: ["127.0.0.1"], maxSteps: 1, gotoTimeout: 15_000 },
    });

    // ---- 正向：被 fixed 背板盖住 → 遮挡停因 + blocker 是真实第三方元素
    const out = await mw.actOnce(page, "提交申请", "click", null, "fail", undefined,
      { occlusionProbe: true, diagnostics: true });
    check("遮挡场景 → not-actionable-or-covered",
      out.ok === false && out.stopCode === "not-actionable-or-covered",
      `ok=${String(out.ok)} stopCode=${String(out.stopCode)}`);
    const blocker = out.actionability?.blocker ?? null;
    check("blocker 是真实第三方元素（非 offscreen/zero-size）",
      typeof blocker === "string" && blocker !== ""
        && blocker !== "offscreen" && blocker !== "zero-size", `blocker=${String(blocker)}`);

    const resp = await actFailureEvidence(out, {
      page, target: "提交申请", actOp: "click", req: {}, startedAt: Date.now(),
      actionCount: 1, outDir: "", hosts: ["127.0.0.1"],
      mw: () => mw, log: () => {},
      recentHint: () => ({ diag: {}, reasonLine: "" }), rememberedHint: () => null, amb: {},
    });
    const wide = resp["wide_scan"] as { candidates?: Array<{ label?: string }> } | undefined;
    check("遮挡 → 响应带 wide_scan", wide !== undefined, `keys=${Object.keys(resp).join(",")}`);
    const labels = (wide?.candidates ?? []).map((c) => String(c.label ?? ""));
    check("wide_scan 候选里含遮罩上的可点控件（同意）",
      labels.some((l) => l.includes("同意")), `labels=${JSON.stringify(labels.slice(0, 8))}`);

    // ---- 反向：offscreen / zero-size / stale_ref 都不发放
    const off = await actFailureEvidence({
      stopCode: "not-actionable-or-covered", reason: "offscreen",
      actionability: { reason: "offscreen", bbox: null, blocker: "offscreen", requery: "present" },
    }, mockDeps());
    check("offscreen → 不发 wide_scan", off["wide_scan"] === undefined,
      `keys=${Object.keys(off).join(",")}`);

    const zero = await actFailureEvidence({
      stopCode: "not-actionable-or-covered", reason: "zero-size",
      actionability: { reason: "zero-size", bbox: null, blocker: "zero-size", requery: "present" },
    }, mockDeps());
    check("zero-size → 不发 wide_scan", zero["wide_scan"] === undefined,
      `keys=${Object.keys(zero).join(",")}`);

    const stale = await actFailureEvidence({ stopCode: "stale_ref", reason: "stale" }, mockDeps());
    check("stale_ref → 不发 wide_scan", stale["wide_scan"] === undefined,
      `keys=${Object.keys(stale).join(",")}`);

    // ---- C 边界观察（诚实，不作判据）：在 DOM 但不可见的目标会被 DRF/身份回捞解析到
    //      locator，结果是 action_failed 而非 target_not_found。
    const ghost = await mw.actOnce(page, "幽灵按钮", "click", null, "fail", undefined,
      { occlusionProbe: true, diagnostics: true });
    console.log(`INFO 在 DOM 不可见目标 → stopCode=${String(ghost.stopCode)}（回捞接管即 action_failed）`);

    // ---- C：连 DOM 都没有 → target_not_found，且轨迹 diag 有界落盘
    const absent = await mw.actOnce(page, "#definitely-not-here", "click", null, "fail", undefined,
      { occlusionProbe: true, diagnostics: true });
    const absentReason = String(absent.reason ?? "");
    check("完全不存在 → reason 不带 DOM 前置（既有形状不变）",
      absent.ok === false && absent.stopCode === "target_not_found"
        && !absentReason.includes("exists in the DOM"), `reason=${absentReason.slice(0, 110)}`);
    const absentDiag = missDiagRecord(absent.diagnostics);
    check("轨迹 diag 落盘 pool_size（归因可读，不必重跑）",
      typeof absentDiag["pool_size"] === "number", JSON.stringify(absentDiag).slice(0, 160));
    check("无相近候选时 diag 不造键（candidates/near 缺省，不补空数组）",
      absentDiag["candidates"] === undefined && absentDiag["near"] === undefined,
      JSON.stringify(absentDiag).slice(0, 160));

    // ---- 会话面修复记忆：真 `amber session` 子进程 A/B/C 三跑（先放掉直驱会话，
    //      让子进程吃干净的 chromium 配额；服务器留着给夹具页用）。
    await session.close();
    session = null;
    await checkRepairMemory(origin);
  } catch (err) {
    console.error(`verify-act-failure-evidence: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  } finally {
    if (session !== null) await session.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
  console.log(failures === 0 ? "verify-act-failure-evidence: OK" : `verify-act-failure-evidence: ${failures} FAILED`);
  return failures === 0 ? 0 : 1;
}

process.exit(await main());
