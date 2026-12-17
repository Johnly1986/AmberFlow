/**
 * verify-ctx-validate —— `ctx` 原语入参校验的验收 lane（纯离线，非门禁）。
 *
 * `validateExtractOptions` 是真实/dry/replay 共用的原语参数入口：inline spec 的 `maxItems`
 * 必须是整数 1..500（NaN/负数/小数/超界都是结构化 `config_error`，绝不静默 clamp/取整）。
 * `waitTiming` 是 `ctx.waitFor`/`ctx.waitForTarget` 真实面与 dry 面共用的轮询参数入口：
 * 两个返回值必须恒有限非负（`NaN` 会让 `deadline` 变 `NaN`、轮询永不退出）。本 lane 四层断言：
 *   - 共享校验器直测：非法值抛 `config_error`，合法值与 named form、第二参 offset 行为不变；
 *   - dry ctx 面：`createDryCtx` 的 `ctx.extract` / `ctx.waitFor` 同样在 check 期红（不是只拦真实面）；
 *   - `apps check` 同源路径：临时 app 脚本经 `loadScriptApp` + `dryRunFlow`，problems 点名 maxItems；
 *   - 轮询参数：缺省/钳制边界与合法输入的返回值逐值固定，非有限值在共享面与 dry 面都是 `config_error`。
 *
 * 用法：node --experimental-strip-types tools/verify-ctx-validate.ts
 * 退出码：0 绿 / 1 红。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDryCtx } from "../src/app/ctx-dry.ts";
import { newTrace } from "../src/app/trace.ts";
import { StopError } from "../src/app/ctx-types.ts";
import { validateExtractOptions, waitTiming } from "../src/app/ctx-validate.ts";
import { dryRunFlow, loadScriptApp } from "../src/app/app-script.ts";
import { doWaitFor } from "../src/app/session-runtime-evidence.ts";
import { SESSION_TIMEOUTS } from "../src/support/session-contract.ts";

const problems: string[] = [];

/** 断言抛结构化 `config_error`（返回消息给人读的断言用）。 */
function expectConfigError(fn: () => unknown, label: string): string {
  try {
    fn();
  } catch (e) {
    if (!(e instanceof StopError)) {
      problems.push(`${label}: 抛的不是 StopError（${e instanceof Error ? e.message : String(e)}）`);
      return "";
    }
    if (e.code !== "config_error") problems.push(`${label}: code=${e.code}（期望 config_error）`);
    return e.message;
  }
  problems.push(`${label}: 期望 config_error，但没有任何异常`);
  return "";
}

/** 异步面（dry ctx 的 waitFor/waitForTarget）同上。 */
async function expectConfigErrorAsync(fn: () => Promise<unknown>, label: string): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (!(e instanceof StopError) || e.code !== "config_error") {
      problems.push(`${label}: 期望 config_error（${e instanceof Error ? e.message : String(e)}）`);
    }
    return;
  }
  problems.push(`${label}: 期望 config_error，但调用成功`);
}

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** dry ctx 与它的轨迹（B/D 共用同一份装配；轨迹用于断言事件面未变）。 */
function newDryCtx() {
  const trace = newTrace({ app: "lane-ctx-validate", script_sha256: "lane", inputs_sha256: "lane" });
  const ctx = createDryCtx({
    pack: { id: "lane-ctx-validate", goal: "lane", hosts: null },
    slots: {},
    runtime: { outDir: "(dry)", runId: "lane", today: "" },
    trace,
    slotKeys: new Set(),
  });
  return { ctx, trace };
}

/** A：共享校验器直测（真实/dry/replay 同一个入口）。 */
function caseValidatorDirect(): void {
  const spec = { rows: "li.item", fields: { text: "." } };
  const invalid: unknown[] = [NaN, -5, 2.7, 0, 501, "5", Infinity, null, {}];
  const messages = new Map<string, string>();
  for (const maxItems of invalid) {
    const label = maxItems === null ? "null" : String(maxItems);
    const msg = expectConfigError(
      () => validateExtractOptions({ ...spec, maxItems }, undefined),
      `validator maxItems=${label}`,
    );
    messages.set(label, msg);
    if (msg !== "" && !/spec\.maxItems must be an integer in \[1, 500\]/.test(msg)) {
      problems.push(`validator maxItems=${label}: 文案未点名 spec.maxItems（${msg}）`);
    }
  }
  if (!(messages.get("NaN") ?? "").includes("NaN")) {
    problems.push("validator NaN: 文案应显示 got NaN（不是 JSON 的 null）");
  }
  for (const maxItems of [1, 500, undefined]) {
    try {
      validateExtractOptions({ ...spec, maxItems }, undefined);
    } catch (e) {
      problems.push(`validator maxItems=${String(maxItems)}: 合法值不应抛错（${e instanceof Error ? e.message : String(e)}）`);
    }
  }
  // named form 与第二参 offset 的既有行为不变。
  if (validateExtractOptions("named", undefined) !== 0) problems.push("validator: named form 缺省 offset 应为 0");
  if (validateExtractOptions(spec, { offset: 3 }) !== 3) problems.push("validator: opts.offset=3 应回 3");
  expectConfigError(() => validateExtractOptions(spec, { offset: -1 }), "validator: opts.offset=-1 仍应 config_error");
  console.log("A(validator direct): invalid=9 blocked, valid=3 pass, named/offset 行为不变");
}

/** B：dry ctx 面（`apps check` 的同一落法）也拦非法 maxItems。 */
async function caseDryCtx(): Promise<void> {
  const { ctx, trace } = newDryCtx();
  for (const maxItems of [NaN, -5, 2.7]) {
    try {
      await ctx.extract({ rows: "li.item", fields: { text: "." }, maxItems });
      problems.push(`dry maxItems=${String(maxItems)}: 期望 config_error，但调用成功`);
    } catch (e) {
      if (!(e instanceof StopError) || e.code !== "config_error") {
        problems.push(`dry maxItems=${String(maxItems)}: 不是 config_error（${e instanceof Error ? e.message : String(e)}）`);
      }
    }
  }
  const rows = await ctx.extract({ rows: "li.item", fields: { text: "." }, maxItems: 500 });
  if (rows.length !== 0) problems.push("dry 合法 maxItems=500: dry 应恒返回 []");
  const last = trace.events[trace.events.length - 1];
  if (last?.call !== "extract" || last.desc !== "inline:li.item") problems.push("dry 合法 maxItems=500: 轨迹事件与既有一致性丢失");
  console.log("B(dry ctx): NaN/-5/2.7 blocked, maxItems=500 pass, trace extract 事件照记");
}

/** C：`loadScriptApp` + `dryRunFlow`（apps check 的同源路径）把非法声明判 FAIL。 */
async function caseDryRunFlow(): Promise<void> {
  const dir = tmp("af-ctx-validate-app-");
  const badScript = path.join(dir, "bad-app.mjs");
  fs.writeFileSync(badScript, [
    "export function meta(kit) {",
    "  return { id: \"lane-extract-maxitems\", label: \"lane\", goal: \"lane\", hosts: [\"lane.example\"] };",
    "}",
    "export async function flow(ctx) {",
    "  await ctx.open(\"https://lane.example/probe.html\");",
    "  await ctx.extract({ rows: \"li.item\", fields: { text: \".\" }, maxItems: NaN });",
    "}",
    "",
  ].join("\n"));
  const bad = await dryRunFlow(await loadScriptApp(badScript), {});
  if (bad.problems.length === 0) problems.push("dryRunFlow: 非法 maxItems 未判 FAIL");
  else if (!bad.problems.some((p) => p.includes("spec.maxItems"))) {
    problems.push(`dryRunFlow: problems 未点名 spec.maxItems（${bad.problems.join(" | ")}）`);
  }
  const goodScript = path.join(dir, "good-app.mjs");
  fs.writeFileSync(goodScript, fs.readFileSync(badScript, "utf8").replace("maxItems: NaN", "maxItems: 500"));
  const good = await dryRunFlow(await loadScriptApp(goodScript), {});
  if (good.problems.length > 0) problems.push(`dryRunFlow: 合法 maxItems=500 被判 FAIL（${good.problems.join(" | ")}）`);
  console.log(`C(dryRunFlow): bad=${bad.problems.length > 0 ? "FAIL" : "PASS(漏拦)"} good=${good.problems.length === 0 ? "PASS" : "FAIL"}`);
}

/** D：轮询参数 `waitTiming`（waitFor/waitForTarget × 真实/dry 四调用点的同一份）。 */
async function caseWaitTiming(): Promise<void> {
  const same = (label: string, opts: { timeoutMs?: unknown; pollMs?: unknown },
    want: { timeoutMs: number; pollMs: number }): void => {
    const got = waitTiming(opts);
    if (got.timeoutMs !== want.timeoutMs || got.pollMs !== want.pollMs) {
      problems.push(`waitTiming ${label}: 期望 ${JSON.stringify(want)}，得到 ${JSON.stringify(got)}`);
    }
  };
  same("缺省", {}, { timeoutMs: 15_000, pollMs: 200 });
  same("timeoutMs=0", { timeoutMs: 0 }, { timeoutMs: 0, pollMs: 1 });
  same("timeoutMs 负数", { timeoutMs: -5 }, { timeoutMs: 0, pollMs: 1 });
  same("timeoutMs=600_000 上界", { timeoutMs: 600_000 }, { timeoutMs: 600_000, pollMs: 200 });
  same("timeoutMs=600_001 钳上界", { timeoutMs: 600_001 }, { timeoutMs: 600_000, pollMs: 200 });
  same("timeoutMs=1e9", { timeoutMs: 1e9 }, { timeoutMs: 600_000, pollMs: 200 });
  same("pollMs 超过 timeoutMs", { timeoutMs: 5_000, pollMs: 60_000 }, { timeoutMs: 5_000, pollMs: 5_000 });
  same("pollMs 下限", { timeoutMs: 5_000, pollMs: 0 }, { timeoutMs: 5_000, pollMs: 1 });
  // 非有限值 = 声明错误：返回 NaN 会让调用方 deadline 变 NaN、轮询永不退出（不终止的忙等）。
  const invalid: ReadonlyArray<readonly ["timeoutMs" | "pollMs", unknown]> = [
    ["timeoutMs", "abc"], ["timeoutMs", NaN], ["timeoutMs", Infinity], ["timeoutMs", -Infinity],
    ["pollMs", "abc"], ["pollMs", NaN], ["pollMs", Infinity],
  ];
  for (const [key, value] of invalid) {
    const label = `waitTiming ${key}=${String(value)}`;
    const msg = expectConfigError(() => waitTiming({ [key]: value }), label);
    if (msg !== "" && !(msg.includes("finite number of milliseconds") && msg.includes(key))) {
      problems.push(`${label}: 文案未点名 ${key} 的有限性（${msg}）`);
    }
  }
  // dry 面同一份 waitTiming：apps check 在 check 期就红，不等真跑。
  const { ctx, trace } = newDryCtx();
  await expectConfigErrorAsync(() => ctx.waitFor({ css_exists: "#x" }, { timeoutMs: "abc" } as never),
    "dry waitFor timeoutMs='abc'");
  await expectConfigErrorAsync(() => ctx.waitForTarget("#x", { pollMs: NaN }), "dry waitForTarget pollMs=NaN");
  // 合法值的 dry 回执不变（缺省 15000/200 与 trace 事件同源）。
  const held = await ctx.waitFor({ css_exists: "#x" });
  const last = trace.events[trace.events.length - 1];
  const timing = last?.result as { timeout_ms?: number; poll_ms?: number } | undefined;
  if (!held || last?.call !== "waitFor" || timing?.timeout_ms !== 15_000 || timing?.poll_ms !== 200) {
    problems.push(`dry waitFor 缺省回执变了：held=${String(held)} call=${String(last?.call)} result=${JSON.stringify(timing)}`);
  }
  // 会话面 `wait_for` 的上界读共享 `SESSION_TIMEOUTS.waitMaxMs`（540s，低于 600s 看门狗）；
  // ctx 原语面保留独立 600s 硬上限（可宽于会话面）。这里验会话面超界请求钳到共享上界，
  // 且回执与实际等待的 timeoutMs 不再分叉。
  const received: Array<{ timeoutMs?: number; pollMs?: number }> = [];
  const spyCtx = {
    waitFor: async (_sig: unknown, opts: { timeoutMs?: number; pollMs?: number }): Promise<boolean> => {
      received.push(opts);
      return true;
    },
  };
  const sessionResp = await doWaitFor(spyCtx as never, () => { /* 会话日志不参与断言 */ },
    { signal: { css_exists: "#x" }, timeoutMs: 600_000 });
  if (received[0]?.timeoutMs !== SESSION_TIMEOUTS.waitMaxMs) {
    problems.push(`session wait_for: ctx.waitFor 收到 timeoutMs=${String(received[0]?.timeoutMs)}（期望 ${SESSION_TIMEOUTS.waitMaxMs}，须读共享 waitMaxMs）`);
  }
  if (sessionResp["timeout_ms"] !== SESSION_TIMEOUTS.waitMaxMs) {
    problems.push(`session wait_for: 回执 timeout_ms=${String(sessionResp["timeout_ms"])}（期望 ${SESSION_TIMEOUTS.waitMaxMs}）`);
  }
  console.log(`D(waitTiming): 缺省/钳制边界逐值固定（ctx 1e9→600000）；NaN/Infinity/非数字串在共享面与 dry 面都是 config_error；dry 合法回执不变；会话 wait_for 600s 请求钳到共享 waitMaxMs=${SESSION_TIMEOUTS.waitMaxMs}`);
}

async function main(): Promise<number> {
  caseValidatorDirect();
  await caseDryCtx();
  await caseDryRunFlow();
  await caseWaitTiming();
  if (problems.length > 0) {
    for (const p of problems) console.error(`verify-ctx-validate: FAIL — ${p}`);
    return 1;
  }
  console.log("verify-ctx-validate: OK — maxItems 非整数/越界与轮询参数非有限值在共享校验器、dry ctx、dryRunFlow 三面都是 config_error；合法值行为不变");
  return 0;
}

process.exitCode = await main();
