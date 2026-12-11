/**
 * verify-clobbered-builtins —— **非门禁**证据 lane：页面把 JS 内建换成非原生实现时，
 * 传输层加固（`src/engine/page-transport.ts`）能不能把数据重新拿回来，以及健康页面是否
 * 逐字节不变。
 *
 * 定位（为什么不进 `npm run check`）：需要 chromium；PR 门禁保持纯离线。本 lane 只连
 * 127.0.0.1 上自己起的静态夹具服务，不联网、不调模型、不写仓库文件。
 *
 * 四组断言：
 *   A 页（`clobbered-builtins.html`，引导末尾把 `window.Map` 换成与设备同形的 shim）
 *     - `probeBuiltins` 报出 `Map` 被换成非原生实现；
 *     - **未加固对照**（直接 `evaluate(PASS_EXTRACT, 对象入参)`）仍以 `refs.set` reject；
 *     - 加固后：`evaluateJson` 的池行非空、`extractElements` 池非空、`observeElements` 行数 >0、
 *       settle 传感器可读、`poolSniff`/`candidateMeta`/`windowAudit` 都拿到事实；
 *     - **信封分流负向**：页内 pass 抛错 → `rejected`（错误名/消息保真）；循环引用与 DOM 句柄
 *       → `unserializable`——两者都不是 `swallowed`（信封本身被吞才是 `swallowed`）。
 *   B 页（`unrendered-then-shown.html`，主容器起始 `display:none`、自引导后显示）
 *     - open 后立即抽池 = 0 行（证明夹具能复现「未渲染」）；
 *     - 渲染完成后抽池非空（证明 0 行不是传输层故障）。
 *   健康页（既有夹具，无 shim）
 *     - 同一入参下 `evaluateJson` 与直接 `evaluate` 的结果**逐字节一致**（pass 级对拍）；
 *     - `probeBuiltins` 不报任何被换的内建；`ctx.observe` 成功且不带 `attention` 键。
 *   失败面（进程内假页面，无需浏览器）
 *     - `candidateMeta` 的 ok:true/非数组 → `[]`；`extractRowsPerElement` 形状违约/异常 → `[]` 不抛；
 *     - 抽池/观察记帧失败事实；`observePage` 主帧失败 → ok:false(error/attention)；
 *     - act 传输停因映射（主帧内建被换 → 新码 / 其余 → `config_error`）；settle 传感器不可读。
 *   attach 形态（无快照 + 无注入导航：另开一个不装 init script 的浏览器上下文）
 *     - 页面已加载且 `Map` 被换、`__afNative` 不存在时，`evaluateJson` 仍靠页内 iframe 原生
 *       恢复拿到数据（`probeBuiltins` 此时 `source:"global"`）；
 *     - 变体页 `?iframe=off`（`document.createElement` 被打断）⇒ 原生恢复失败：
 *       `evaluateJson` 报 `kind:"page_builtins_clobbered"`，`observePage` 报
 *       `ok:false, error:"page_builtins_clobbered"` + attention，零动作、不猜。
 *
 * 用法：node --experimental-strip-types tools/verify-clobbered-builtins.ts [--headful]
 * 退出码：0 全过 / 1 有断言失败（响亮）/ 2 环境错误（chromium 缺失等）。
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { browserSession } from "../src/engine/executor.ts";
import { extractElements, extractElementsDetailed, extractRowsPerElement } from "../src/app/candidate-scan.ts";
import { observeElements, INTERACTIVE_ALL, poolSniff, candidateMeta, windowAudit } from "../src/engine/extraction.ts";
import { observePage } from "../src/engine/observe.ts";
import { settle } from "../src/engine/settle.ts";
import { transportPoolStopCode } from "../src/engine/transport-failures.ts";
import { framesOf } from "../src/engine/page-shapes.ts";
import { PASS_EXTRACT, PASS_META, PASS_OBSERVE, PASS_WINDOW } from "../src/engine/pool-js.ts";
import { SURFACE_SELECTORS, WINDOW_CAPS, admitSelectorWithJsFor, poolSelectorWithJsFor } from "../src/engine/surface.ts";
import { POOL_QUOTAS } from "../src/engine/elem-model.ts";
import { evaluateJson, probeBuiltins } from "../src/engine/page-transport.ts";
import { installSettle } from "../src/engine/settle.ts";
import { errStackHead } from "../src/app/session-runtime-contract.ts";
import type { AnyPage } from "../src/engine/executor-types.ts";
import type { ElemPool } from "../src/engine/elem-model.ts";
import type { FrameLike, PageLike } from "../src/support/page-like.ts";

const REPO = path.resolve(import.meta.dirname, "..");
const FIXTURES = path.join(REPO, "fixtures", "engine");
const PAGE_A = "clobbered-builtins.html";
const PAGE_B = "unrendered-then-shown.html";
/** 健康对照夹具（既有、无 shim；覆盖原生控件 + 敏感输入 + 重复标签）。 */
const HEALTHY_PAGES = ["secret-input.html", "filter-bar.html", "ambiguity-order.html"] as const;

interface FixtureServer { origin: string; close(): Promise<void> }

async function startFixtureServer(root: string): Promise<FixtureServer> {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    const abs = path.resolve(root, `.${rel}`);
    const inside = abs === root || abs.startsWith(`${root}${path.sep}`);
    if (!inside || !fs.existsSync(abs) || !fs.statSync(abs).isFile() || !abs.endsWith(".html")) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(fs.readFileSync(abs));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("夹具服务没有拿到端口");
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Check { id: string; ok: boolean; detail: string }

const checks: Check[] = [];
function check(id: string, ok: boolean, detail: string): void {
  checks.push({ id, ok, detail });
}

/** 池行的可读摘要（只取稳定字段，便于人读）。 */
function poolSummary(pool: ElemPool): string {
  const rows = Object.values(pool);
  return `rows=${rows.length} first=${rows.slice(0, 3).map((r) => `${r.tag}:${r.label}`).join(" | ")}`;
}

/** pass 级对拍：同一入参下新旧两条通道的结果逐字节比较。 */
async function transportParity(page: PageLike, pass: unknown, arg: unknown): Promise<{ same: boolean; detail: string }> {
  const frame = framesOf(page)[0] as FrameLike;
  let legacy: unknown;
  try {
    legacy = await frame.evaluate(pass, arg);
  } catch (e) {
    return { same: false, detail: `旧通道 reject：${e instanceof Error ? e.message : String(e)}` };
  }
  const hardened = await evaluateJson(frame, pass, arg);
  if (!hardened.ok) return { same: false, detail: `新通道失败：${hardened.kind} ${hardened.message_head ?? ""}` };
  // EXTRACT_JS 的 `data-dshref` 章值带页内递增批次号（`af<批>-e<位>`）：两次调用必然差一个批号，
  // 与传输层无关，对拍前归一（其余字段一字不动）。
  const stamp = /af\d+-/g;
  const a = JSON.stringify(legacy ?? null).replace(stamp, "af-");
  const b = JSON.stringify(hardened.value ?? null).replace(stamp, "af-");
  return { same: a === b, detail: a === b ? `逐字节一致（${a.length} 字符）` : `不一致\n    legacy: ${a.slice(0, 400)}\n    new:    ${b.slice(0, 400)}` };
}

/** 页内只读探针（本文件不引入 DOM 类型；页内运行时取的是真实 document）。 */
const renderedPass = (): unknown =>
  (globalThis as unknown as { document: { documentElement: { getAttribute(name: string): string | null } } })
    .document.documentElement.getAttribute("data-rendered");

/** 负向夹具：页内 pass 抛错（信封必须落到 `rejected`，不能被误判成 `swallowed`）。 */
const throwingPass = (): unknown => { throw new TypeError("lane-boom"); };
/** 负向夹具：结果不可 JSON 序列化（循环引用）。 */
const circularPass = (): unknown => { const o: any = {}; o.self = o; return o; };
/** 负向夹具：结果里带 DOM 句柄（不可序列化）。 */
const domHandlePass = (): unknown => (globalThis as any).document.body;

async function run(headful: boolean): Promise<number> {
  for (const rel of [PAGE_A, PAGE_B, ...HEALTHY_PAGES]) {
    if (!fs.existsSync(path.join(FIXTURES, rel))) {
      console.error(`verify-clobbered-builtins: 夹具缺失 fixtures/engine/${rel}`);
      return 2;
    }
  }

  /* ------------------------------------------- internal_error 的有界栈头（纯函数，无需浏览器） */
  // `internal_error` 只吐一行 message 时事后无法定位；有界栈头是诊断面，不是判定。
  const headOf = errStackHead(new TypeError("lane-boom"));
  check("stack_head 有栈时给出消息行 + 前三帧",
    typeof headOf === "string" && headOf.includes("lane-boom") && headOf.split("\n").length <= 4,
    headOf === undefined ? "undefined" : `lines=${headOf.split("\n").length} head=${headOf.slice(0, 120)}`);
  check("stack_head 无栈时返回 undefined（键不出现）",
    errStackHead("plain string") === undefined && errStackHead(undefined) === undefined && errStackHead(null) === undefined,
    `string=${String(errStackHead("plain string"))} undefined=${String(errStackHead(undefined))} null=${String(errStackHead(null))}`);
  const deep = new Error("deep");
  deep.stack = ["Error: deep", ...Array.from({ length: 40 }, (_, i) => `    at frame${i} (file.js:${i}:1)`)].join("\n");
  const clipped = errStackHead(deep);
  check("stack_head 只取消息行 + 前三帧（第四十帧不在内）",
    typeof clipped === "string" && clipped.split("\n").length === 4 && !clipped.includes("frame39"),
    clipped === undefined ? "undefined" : `lines=${clipped.split("\n").length} len=${clipped.length}`);
  // 裁剪路径要真跑到：前四行里就有一行超长，`.slice(0, max)` 才生效。
  const wide = new Error("wide");
  wide.stack = ["Error: wide", `    at ${"x".repeat(600)} (file.js:1:1)`].join("\n");
  const truncated = errStackHead(wide);
  check("stack_head 单行超长时被裁到 400 字符",
    typeof truncated === "string" && truncated.length === 400 && !truncated.includes("x".repeat(401)),
    truncated === undefined ? "undefined" : `len=${truncated.length}`);

  const server = await startFixtureServer(FIXTURES);
  let session: Awaited<ReturnType<typeof browserSession>> | null = null;
  try {
    try {
      session = await browserSession(!headful);
    } catch (err) {
      console.error(`verify-clobbered-builtins: 启动无头 chromium 失败：${err instanceof Error ? err.message : String(err)}`);
      console.error("  补齐环境：npm ci && npx playwright install chromium；体检：npm run doctor");
      return 2;
    }
    const page = session.page as unknown as AnyPage;
    const pageLike = page as unknown as PageLike;
    const frames = (): FrameLike[] => framesOf(pageLike);

    /* ---------------------------------------------------------- A 页：内建被换 */
    await page.goto(`${server.origin}/${PAGE_A}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const probe = await probeBuiltins(pageLike);
    check("A probe 报出 Map 被换", probe.ok && probe.clobbered.includes("Map"),
      `ok=${probe.ok} source=${probe.source} clobbered=${JSON.stringify(probe.clobbered)}`);

    const extractArg = {
      sel: poolSelectorWithJsFor(), max: 40, quotas: POOL_QUOTAS,
      cats: SURFACE_SELECTORS, caps: WINDOW_CAPS,
    };
    // 未加固对照：对象入参在页内过 `parseEvaluationResultValue` 的 `refs.set`。
    let controlError = "";
    try {
      await frames()[0]!.evaluate(PASS_EXTRACT, extractArg);
    } catch (e) {
      controlError = e instanceof Error ? e.message : String(e);
    }
    check("A 未加固对照仍报 refs.set", /refs\.set/.test(controlError),
      controlError === "" ? "未加固通道没有 reject（夹具不再能复现根因）" : controlError.slice(0, 200));

    const hardened = await evaluateJson(frames()[0]!, PASS_EXTRACT, extractArg);
    const hardenedRows = hardened.ok && Array.isArray(hardened.value) ? hardened.value.length : 0;
    check("A evaluateJson 池行非空", hardened.ok && hardenedRows > 0,
      hardened.ok ? `rows=${hardenedRows}` : `${hardened.kind} ${hardened.message_head ?? ""}`);

    const poolA = await extractElements(pageLike, false, 40);
    check("A extractElements 池非空", Object.keys(poolA).length > 0, poolSummary(poolA));

    const observedA = await observeElements(pageLike, { max: 60 });
    check("A observe 行数 > 0 且无帧失败事实", observedA.rows.length > 0 && observedA.frameFailures.length === 0,
      `rows=${observedA.rows.length} total=${observedA.total} failures=${observedA.frameFailures.length}`);

    const settleReadable = await installSettle(page as never);
    check("A settle 传感器可读", settleReadable === true, `installSettle=${settleReadable}`);

    // 其余切到新传输的面（内联 pass 的 poolSniff / candidateMeta / windowAudit）同样要拿到数据。
    const sniffA = await poolSniff(pageLike);
    check("A poolSniff 有事实（非全 0/unknown）", sniffA.admitted > 0 && sniffA.ready_state !== "unknown",
      `admitted=${sniffA.admitted} ready_state=${sniffA.ready_state}`);
    const metaA = await candidateMeta(pageLike);
    check("A candidateMeta 是非空数组", Array.isArray(metaA) && metaA.length > 0,
      `isArray=${Array.isArray(metaA)} len=${Array.isArray(metaA) ? metaA.length : 0}`);
    const windowA = await windowAudit(pageLike, 0);
    check("A windowAudit 计数 > 0", windowA.visible_interactive > 0, `visible_interactive=${windowA.visible_interactive}`);

    /* --------------------------------------------- 失败可见 / 兜底不许崩（进程内假页面） */
    // 假 page 的 evaluate 直接回传输层信封：验证宿主侧分类与兜底，与浏览器行为无关。
    const ENV_NULL = '{"ok":true,"v":null}';
    const ENV_CLOBBERED = '{"ok":false,"e":{"name":"PageBuiltinsClobbered","message":"no usable native snapshot","head":""}}';
    const ENV_REJECTED = '{"ok":false,"e":{"name":"TypeError","message":"execution context lost","head":""}}';
    const fake = (envelope: unknown, extra: Record<string, unknown> = {}): PageLike => {
      const p: Record<string, unknown> = {
        url: "http://fake.invalid/", evaluate: async () => envelope, frames: () => [p], ...extra,
      };
      return p as unknown as PageLike;
    };

    const metaNull = await candidateMeta(fake(ENV_NULL));
    check("失败面 candidateMeta 的 null 值 → []（不返回 null）",
      Array.isArray(metaNull) && metaNull.length === 0, `isArray=${Array.isArray(metaNull)}`);
    const rowsNoLocator = await extractRowsPerElement(fake(ENV_NULL));
    check("失败面 extractRowsPerElement 无 locator → [] 不抛",
      Array.isArray(rowsNoLocator) && rowsNoLocator.length === 0, `rows=${rowsNoLocator.length}`);
    const rowsNullAll = await extractRowsPerElement(fake(ENV_NULL, { locator: { all: async () => null } }));
    check("失败面 extractRowsPerElement handles 非数组 → [] 不抛",
      Array.isArray(rowsNullAll) && rowsNullAll.length === 0, `rows=${rowsNullAll.length}`);

    const detailed = await extractElementsDetailed(fake(ENV_CLOBBERED), false, 40);
    const detailFacts = detailed.frame_failures.map((f) => `${f.frame}/${f.pass}/${f.kind}`).join(",");
    check("失败面 抽池记一条主帧内建被换事实",
      Object.keys(detailed.elems).length === 0 && detailed.frame_failures.length === 1
      && detailed.frame_failures[0]!.kind === "page_builtins_clobbered"
      && detailed.frame_failures[0]!.frame === 0 && detailed.frame_failures[0]!.pass === "extract",
      detailFacts);
    const legacyPool = await extractElements(fake(ENV_CLOBBERED), false, 40);
    check("失败面 旧 extractElements 仍只返回池（签名/形状不变）",
      Object.keys(legacyPool).length === 0, `rows=${Object.keys(legacyPool).length}`);

    const observedFake = await observeElements(fake(ENV_CLOBBERED), { max: 20 });
    check("失败面 observeElements 记帧失败事实",
      observedFake.rows.length === 0 && observedFake.frameFailures.length === 1
      && observedFake.frameFailures[0]!.kind === "page_builtins_clobbered",
      observedFake.frameFailures.map((f) => `${f.frame}/${f.pass}/${f.kind}`).join(","));

    const observeClobbered = await observePage(fake(ENV_CLOBBERED));
    const clobberedReason = observeClobbered.reason ?? "";
    check("失败面 主帧内建被换 → ok:false/page_builtins_clobbered + attention",
      observeClobbered.ok === false && observeClobbered.error === "page_builtins_clobbered"
      && observeClobbered.attention?.kind === "page_builtins_clobbered"
      && (observeClobbered.attention?.frame_failures.length ?? 0) === 1
      && clobberedReason.length > 0 && clobberedReason.length <= 400,
      `ok=${observeClobbered.ok} error=${observeClobbered.error ?? "<无>"} reason=${clobberedReason.slice(0, 180)}`);
    const observeRejected = await observePage(fake(ENV_REJECTED));
    check("失败面 主帧 pass reject → ok:false/transport_failed（不冒充内建被换）",
      observeRejected.ok === false && observeRejected.error === "transport_failed"
      && observeRejected.attention?.kind === "transport_failed",
      `ok=${observeRejected.ok} error=${observeRejected.error ?? "<无>"}`);

    const clobberedFacts = [{ frame: 0, pass: "extract", kind: "page_builtins_clobbered" as const }];
    const rejectedFacts = [{ frame: 0, pass: "extract", kind: "rejected" as const }];
    const childFacts = [{ frame: 1, pass: "extract", kind: "page_builtins_clobbered" as const }];
    check("失败面 act 传输停因映射（主帧内建被换 → 新码 / 其余 → config_error / 子帧 → 不改判）",
      transportPoolStopCode(clobberedFacts) === "page_builtins_clobbered"
      && transportPoolStopCode(rejectedFacts) === "config_error"
      && transportPoolStopCode(childFacts) === null && transportPoolStopCode([]) === null,
      `clobbered=${transportPoolStopCode(clobberedFacts)} rejected=${transportPoolStopCode(rejectedFacts)} child=${transportPoolStopCode(childFacts)}`);

    const deadSensor = await settle({ evaluate: async () => { throw new Error("page gone"); } }, { timeoutMs: 100 });
    check("失败面 settle 传感器不可读 → sensor_unavailable（不判页面死）",
      deadSensor.settled === false && deadSensor.timedOut === true && deadSensor.sensor_unavailable === true,
      `settled=${deadSensor.settled} timedOut=${deadSensor.timedOut} unavailable=${deadSensor.sensor_unavailable === true}`);

    /* ---------------------------------------------------------- 负向：信封分流 */
    // 页内真异常必须落 `rejected`（错误名/消息保真），不可序列化必须落 `unserializable`——
    // 两者都**不是** `swallowed`（信封本身被吞才是 `swallowed`）。
    const rejected = await evaluateJson(frames()[0]!, throwingPass);
    check("负向 页内 pass 抛错 → rejected（错误名/消息保真）",
      !rejected.ok && rejected.kind === "rejected" && rejected.error_name === "TypeError"
      && typeof rejected.message_head === "string" && rejected.message_head.includes("lane-boom"),
      rejected.ok ? "意外成功" : `kind=${rejected.kind} name=${rejected.error_name ?? "<无>"} head=${(rejected.message_head ?? "").slice(0, 120)}`);

    const circular = await evaluateJson(frames()[0]!, circularPass);
    check("负向 循环引用 → unserializable（不是 swallowed）",
      !circular.ok && circular.kind === "unserializable",
      circular.ok ? "意外成功" : `kind=${circular.kind} name=${circular.error_name ?? "<无>"}`);

    const domHandle = await evaluateJson(frames()[0]!, domHandlePass);
    check("负向 DOM 句柄 → unserializable（不是 swallowed）",
      !domHandle.ok && domHandle.kind === "unserializable",
      domHandle.ok ? "意外成功" : `kind=${domHandle.kind} name=${domHandle.error_name ?? "<无>"}`);

    /* ---------------------------------------------------------- B 页：未渲染 → 渲染 */
    await page.goto(`${server.origin}/${PAGE_B}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const poolEarly = await extractElements(pageLike, false, 40);
    check("B open 后立即抽池 0 行", Object.keys(poolEarly).length === 0, poolSummary(poolEarly));

    let poolLate: ElemPool = {};
    for (let i = 0; i < 60; i += 1) {
      const rendered = await evaluateJson(frames()[0]!, renderedPass);
      if (rendered.ok && rendered.value === "1") {
        await sleep(120);
        poolLate = await extractElements(pageLike, false, 40);
        break;
      }
      await sleep(100);
    }
    check("B 渲染后抽池非空", Object.keys(poolLate).length > 0, poolSummary(poolLate));

    /* ---------------------------------------------------------- 健康页：对拍 */
    for (const rel of HEALTHY_PAGES) {
      await page.goto(`${server.origin}/${rel}`, { waitUntil: "load", timeout: 30_000 });
      const healthyProbe = await probeBuiltins(pageLike);
      check(`健康页 ${rel} 无内建被换`, healthyProbe.ok && healthyProbe.clobbered.length === 0,
        `ok=${healthyProbe.ok} source=${healthyProbe.source} clobbered=${JSON.stringify(healthyProbe.clobbered)}`);

      const extractParity = await transportParity(pageLike, PASS_EXTRACT, extractArg);
      check(`健康页 ${rel} PASS_EXTRACT 逐字节一致`, extractParity.same, extractParity.detail);

      const observeArg = { sel: admitSelectorWithJsFor(), max: 60, includeHidden: false, admitSel: admitSelectorWithJsFor() };
      const observeParity = await transportParity(pageLike, PASS_OBSERVE, observeArg);
      check(`健康页 ${rel} PASS_OBSERVE 逐字节一致`, observeParity.same, observeParity.detail);

      const metaParity = await transportParity(pageLike, PASS_META, INTERACTIVE_ALL);
      check(`健康页 ${rel} PASS_META 逐字节一致`, metaParity.same, metaParity.detail);

      const windowParity = await transportParity(pageLike, PASS_WINDOW, { sel: admitSelectorWithJsFor(), limit: 10, cats: SURFACE_SELECTORS });
      check(`健康页 ${rel} PASS_WINDOW 逐字节一致`, windowParity.same, windowParity.detail);

      const sniffHealthy = await poolSniff(pageLike);
      check(`健康页 ${rel} poolSniff 有事实`, sniffHealthy.admitted > 0 && sniffHealthy.ready_state !== "unknown",
        `admitted=${sniffHealthy.admitted} ready_state=${sniffHealthy.ready_state}`);

      const observeHealthy = await observePage(pageLike, { max: 30 });
      check(`健康页 ${rel} observe 成功且无 attention 键`,
        observeHealthy.ok === true && observeHealthy.attention === undefined,
        `ok=${observeHealthy.ok} attention=${observeHealthy.attention === undefined ? "absent" : "present"}`);
    }

    /* ------------------------------------------- attach 形态（无快照 + 无注入导航） */
    // 模拟 attach 到**已加载**页面：新开一个没有 init script 的上下文（browserSession 会给它
    // 自己的页面装 `__afNative` 快照；这里的上下文故意不装），页面在这里才加载、内建已被换。
    // 覆盖第 ① 步遗留项 #1 的两条路径：页内 iframe 原生恢复成功 / 恢复失败必须零动作。
    const attachBrowser = (session as unknown as {
      browser: { newContext(): Promise<{ newPage(): Promise<AnyPage>; close(): Promise<void> }> };
    }).browser;
    const attachCtx = await attachBrowser.newContext();
    try {
      const attachPage = await attachCtx.newPage();
      await attachPage.goto(`${server.origin}/${PAGE_A}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      const snapshotAbsent = await evaluateJson(attachPage, () => (globalThis as unknown as { __afNative?: unknown }).__afNative === undefined);
      check("attach 无快照（__afNative 不存在）",
        snapshotAbsent.ok && snapshotAbsent.value === true,
        snapshotAbsent.ok ? `__afNative absent=${String(snapshotAbsent.value)}` : `${snapshotAbsent.kind} ${snapshotAbsent.message_head ?? ""}`);

      const attachProbe = await probeBuiltins(attachPage);
      check("attach probe 报 Map 被换（source=global，无快照可读）",
        attachProbe.ok && attachProbe.clobbered.includes("Map") && attachProbe.source === "global",
        `ok=${attachProbe.ok} source=${attachProbe.source} clobbered=${JSON.stringify(attachProbe.clobbered)}`);

      const attachPool = await extractElements(attachPage as unknown as PageLike, false, 40);
      check("attach 无快照仍能靠页内 iframe 原生恢复取到池",
        Object.keys(attachPool).length > 0, poolSummary(attachPool));

      // 终态：页内 iframe 原生恢复也失败（createElement 被打断）⇒ 传输层如实报 clobbered、零动作。
      await attachPage.goto(`${server.origin}/${PAGE_A}?iframe=off`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      const blocked = await evaluateJson(attachPage, PASS_EXTRACT, extractArg);
      check("attach 原生恢复失败 → kind:page_builtins_clobbered（不猜、不降级）",
        !blocked.ok && blocked.kind === "page_builtins_clobbered",
        blocked.ok ? "意外拿到结果" : `kind=${blocked.kind} name=${blocked.error_name ?? "<无>"}`);

      const observeBlocked = await observePage(attachPage as unknown as PageLike, { max: 20 });
      check("attach 原生恢复失败 → observe ok:false/page_builtins_clobbered + attention",
        observeBlocked.ok === false && observeBlocked.error === "page_builtins_clobbered"
        && observeBlocked.attention?.kind === "page_builtins_clobbered"
        && observeBlocked.elements.length === 0,
        `ok=${observeBlocked.ok} error=${observeBlocked.error ?? "<无>"} rows=${observeBlocked.elements.length}`);
    } finally {
      await attachCtx.close().catch(() => { /* 收尾失败不覆盖主结果 */ });
    }

    const failed = checks.filter((c) => !c.ok);
    for (const c of checks) console.log(`  ${c.ok ? "✓" : "✗"} ${c.id} — ${c.detail}`);
    if (failed.length > 0) {
      console.error(`verify-clobbered-builtins: FAIL — ${failed.length}/${checks.length} 条断言未过（${failed.map((c) => c.id).join("；")}）`);
      return 1;
    }
    console.log(`verify-clobbered-builtins: OK — ${checks.length} 条断言全过（A 页池/observe 恢复 + 未加固对照仍报 refs.set；B 页 0 行→非空；健康页 ${HEALTHY_PAGES.length} 页 pass 级逐字节一致）`);
    return 0;
  } finally {
    if (session !== null) { try { await session.close(); } catch { /* 关闭失败不覆盖主结果 */ } }
    await server.close();
  }
}

process.exitCode = await run(process.argv.includes("--headful"));
