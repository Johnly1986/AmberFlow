/**
 * verify-refine-goal —— `resume{goal}` 题面细化通道的**受控验证 lane**（非门禁）。
 *
 * 定位：本地静态夹具（`fixtures/engine/pilot/refine-goal.html`）+ 无头 chromium + 真
 * `PilotRuntime` + 真 HTTP 决策桩（OpenAI Decisions 协议），整条链路直驱运行时。不是纯函数测试。
 *
 * 场景（三臂同一夹具、同一决策桩；桩只按**题面事实**投票，不按请求序号预设）：
 *   1. 目标在池里但题面模糊：含糊题面 `finish the task` 先被规则档点到死按钮 `Finish`
 *      （首轮留下一条已执行步史），随后模型在含糊题面下明确弃权 → 交接（model-unsure /
 *      no-valid-target / 双分支文案）→ 手动 `resume{goal:"<细化题面含 zenfrob>"}` →
 *      引擎以新题面再问（桩在 `input` 的 `Goal:` 行看到细化题面）→ 桩投目标按钮 →
 *      点击导航到完成页 → 预声明 final_signal 成立。断言步史在 resume 后保留。
 *   2. 对照 `redirect{goal}`：同样先跑出死按钮步史 + 弃权交接，再发 `redirect{goal}`；
 *      `redirectReset()` 清步史 → 下一次决策 `input` 的 `Goal:` 行不含 `已执行:`（对照臂 1 保留）。
 *   3. 对照「目标不在池里」：同一夹具换成池中无候选的目标词 `delete account`；模型同样明确
 *      弃权。引擎无法凭语义判定目标是否在池里（判据交给看得到池与 top-k 的调用方），因此交接
 *      仍给**双分支**文案（在 → resume{goal} 细化；不在 → 换入口/页面/会话），`unblock_actions`
 *      只给 `finish`；并断言 `resume{goal}` 未被自动化触发（goal 未改写、只问一次、零动作）。
 *
 * 夹具：`refine-goal.html` 有 ≥2 个可点候选；目标候选是按钮 `确认订单`（点击跳
 * `refine-goal-done.html`，是动作真的执行的证据）。目标按钮刻意不含英文 label / 数据属性，
 * 避免细化题面里的 `confirm`/`order` 先被规则档命中（那样就测不到模型按新题面改投）。
 *
 * 用法：node --experimental-strip-types tools/verify-refine-goal.ts（npm run verify:refine-goal）
 * 退出码：0 全过 / 1 任一场景红。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PilotRuntime, type PilotSink } from "../src/app/pilot-runtime.ts";
import type { PilotOptions } from "../src/app/pilot-contract.ts";
import { urlOf } from "../src/engine/extraction.ts";

const REPO = path.resolve(import.meta.dirname, "..");
const FIXTURES = path.join(REPO, "fixtures", "engine", "pilot");
const UNREACHABLE_PROVIDER = "http://127.0.0.1:1";

/** 含糊题面：不点名页面上的目标按钮，只撞到死按钮 `Finish` 的词面（规则档）。 */
const AMBIGUOUS_GOAL = "finish the task";
/** 细化题面：含决策桩认得的标记词 `zenfrob`，点名目标按钮（`confirm-order` 不撞规则档）。 */
const REFINE_GOAL = "tap the confirm-order button (zenfrob)";
const REFINE_MARK = "zenfrob";
/** 目标不在池里的对照臂：夹具里没有任何 delete/account 候选。 */
const ABSENT_GOAL = "delete account";
/** 目标按钮的可辨识 label（桩按 choices 的 description 找它）。 */
const TARGET_LABEL = "确认订单";
const DONE_URL_PART = "refine-goal-done.html";

interface SinkEvent extends Record<string, unknown> { type?: string }

/* ------------------------------------------------------------------ 静态夹具服务 */

/** 只服务 `fixtures/engine/pilot/` 下 .html 的本地服务（随机端口，绑定 127.0.0.1）。 */
async function startFixtureServer(): Promise<{ origin: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    const abs = path.resolve(FIXTURES, `.${rel}`);
    const inside = abs === FIXTURES || abs.startsWith(`${FIXTURES}${path.sep}`);
    if (!inside || !fs.existsSync(abs) || !fs.statSync(abs).isFile() || !abs.endsWith(".html")) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(fs.readFileSync(abs));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e === undefined ? resolve() : reject(e)))),
  };
}

/* ------------------------------------------------------------------ 决策桩 */

/** 一次请求的题面事实（断言入口：`Goal:` 行与候选池都从真实请求记录读取）。 */
interface StubRecord {
  kind: "choice" | "other";
  /** 原始 `input`（OpenAI Decisions 的 pick 输入；首行即 `Goal: ...`）。 */
  input: string;
  /** `input` 首行（`Goal:` 行；`drivingGoalText` 会把当前页/步史也拼在同一行）。 */
  goalLine: string;
  /** `Goal:` 行里目标本体（去掉 ` | 当前页...` / ` | 已执行...` 后缀）。 */
  goalHead: string;
  /** 桩投出的值（`"none"` = 明确弃权）。 */
  choice: string;
  /** 命中并投票的目标候选 description（弃权 = null）。 */
  chosenDescription: string | null;
  /** 本次请求 `act.choices` 的 description 列表（证明目标在/不在池里）。 */
  descriptions: string[];
}

interface RefineDecisionStub {
  /** `AMBERFLOW_DECISION_BASE_URL` 用完整端点（`…/v1/decisions`）。 */
  origin: string;
  /** 每次请求（含非 choice 请求，供核对没有额外票）；按到达顺序。 */
  records: StubRecord[];
  close(): Promise<void>;
}

function goalLineOf(input: string): string {
  return input.split("\n")[0] ?? "";
}

function goalHeadOf(goalLine: string): string {
  const body = goalLine.startsWith("Goal: ") ? goalLine.slice("Goal: ".length) : goalLine;
  return body.split(" | ")[0] ?? "";
}

/**
 * 按**题面事实**投票的决策桩（OpenAI Decisions）：
 *   - `Goal:` 行含细化标记词 `zenfrob` → 在 `act.choices` 里找目标按钮（description 含
 *     「确认订单」）投其 `value`（confidence 0.9，probabilities 带该值）；
 *   - 否则（含糊题面）→ 明确弃权 `choice:"none"`（confidence 0.98，`<none>` 槽 0.98），
 *     另带首个候选 0.01 作为票面量化证据（不给 `<none>` 混进 top_k）。
 * 没有任何按请求序号预设的答案：若首问就看见了新 goal，桩会直接投目标（断言会响亮失败）；
 * 若 resume{goal} 没改掉题面，后续问仍会弃权。
 */
async function startRefineDecisionStub(): Promise<RefineDecisionStub> {
  const records: StubRecord[] = [];
  const server = http.createServer((req, res) => {
    let buf = "";
    req.on("data", (c: Buffer | string) => { buf += String(c); });
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(buf) as Record<string, unknown>; } catch { /* 坏请求按弃权/空答回 */ }
      const questions = Array.isArray(body["questions"]) ? body["questions"] as Array<Record<string, unknown>> : [];
      const act = questions.find((q) => q["name"] === "act" && q["type"] === "choice");
      const rawInput = body["input"];
      const input = typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput ?? "");
      res.setHeader("content-type", "application/json");
      if (act === undefined) {
        // 本场景只应发生 pick（act.choice）请求；其它题型如实留痕并回空答，不伪装成 choice。
        records.push({
          kind: "other", input, goalLine: "", goalHead: "", choice: "", chosenDescription: null, descriptions: [],
        });
        res.end(JSON.stringify({ answers: [] }));
        return;
      }
      const rawChoices = Array.isArray(act["choices"]) ? act["choices"] as Array<Record<string, unknown>> : [];
      const choices = rawChoices.map((c) => ({
        value: String(c["value"] ?? ""),
        description: String(c["description"] ?? ""),
      }));
      const goalLine = goalLineOf(input);
      const goalHead = goalHeadOf(goalLine);
      const refined = goalLine.includes(REFINE_MARK);
      const hit = refined ? (choices.find((c) => c.description.includes(TARGET_LABEL)) ?? null) : null;
      const choice = hit === null ? "none" : hit.value;
      const confidence = hit === null ? 0.98 : 0.9;
      const probabilities = hit === null
        ? [
          { value: "<none>", probability: 0.98 },
          ...(choices[0] === undefined ? [] : [{ value: choices[0].value, probability: 0.01 }]),
        ]
        : [{ value: hit.value, probability: 0.9 }];
      records.push({
        kind: "choice", input, goalLine, goalHead, choice,
        chosenDescription: hit === null ? null : hit.description,
        descriptions: choices.map((c) => c.description),
      });
      res.end(JSON.stringify({ answers: [{ type: "choice", name: "act", choice, confidence, probabilities }] }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}/v1/decisions`,
    records,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/* ------------------------------------------------------------------ 场景基建 */

function laneEnv(decisionBaseUrl: string): NodeJS.ProcessEnv {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-refine-goal-home-"));
  Object.assign(process.env, {
    AMBERFLOW_HOME: home,
    AMBERFLOW_DECISION_BASE_URL: decisionBaseUrl,
    AMBERFLOW_DECISION_API_KEY: "unused-lane-key",
    AMBERFLOW_DECISION_MODEL: "unused-lane-model",
  });
  return process.env;
}

interface Booted {
  rt: PilotRuntime;
  events: SinkEvent[];
}

async function boot(
  opts: Omit<PilotOptions, "env" | "outDir">,
  decisionBaseUrl: string = UNREACHABLE_PROVIDER,
): Promise<Booted> {
  const events: SinkEvent[] = [];
  const sink: PilotSink = { respond: (obj) => { events.push(obj as SinkEvent); } };
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-refine-goal-out-"));
  const env = laneEnv(decisionBaseUrl);
  const rt = new PilotRuntime({ ...opts, env, outDir }, sink);
  await rt.start();
  return { rt, events };
}

function drivesOf(events: SinkEvent[]): SinkEvent[] {
  return events.filter((e) => e["type"] === "drive");
}

function handoffsOf(events: SinkEvent[]): SinkEvent[] {
  return events.filter((e) => e["type"] === "handoff");
}

function lastHandoff(events: SinkEvent[]): Record<string, unknown> {
  const handoffs = handoffsOf(events);
  assert.ok(handoffs.length > 0, "a handoff event exists");
  return handoffs[handoffs.length - 1]!["handoff"] as Record<string, unknown>;
}

function lastCommandResult(events: SinkEvent[]): Record<string, unknown> {
  const results = events.filter((e) => e["type"] === "command_result");
  assert.ok(results.length > 0, "a command_result event exists");
  return results[results.length - 1]!;
}

function pickRecords(stub: RefineDecisionStub): StubRecord[] {
  return stub.records.filter((r) => r.kind === "choice");
}

function summaryOf(handoff: Record<string, unknown>): string {
  return String((handoff["why_stuck"] as Record<string, unknown>)["summary"] ?? "");
}

function hintsOf(handoff: Record<string, unknown>): string[] {
  const hints = handoff["what_would_unblock"];
  assert.ok(Array.isArray(hints), "what_would_unblock is an array");
  return hints as string[];
}

/**
 * 弃权交接的公共断言（两臂共用）：
 *   - 停因码/档位/归因：`low_confidence` + `model-unsure` + `no-valid-target` + `model_abstain`；
 *   - 摘要方向「先看池里有没有目标元素」（不再把"该调题面"当唯一原因）；
 *   - 首条 `unblock` 是可核对的双分支（在池里 → resume{goal} 细化；不在池里 → 换入口/页面/会话，
 *     含 headless 受限视图的 open{headful:true}），且 `unblock_actions` 只给 `finish`（不自动给
 *     resume{goal}）；每条 ≤200 字（桥面单条上限）。
 */
function assertAbstainHandoff(handoff: Record<string, unknown>, arm: string): void {
  assert.equal(handoff["stop_code"], "low_confidence", `${arm}: the stop code is low_confidence`);
  assert.equal(handoff["low_confidence_kind"], "model-unsure", `${arm}: candidates were available, so the model is the bottleneck`);
  assert.equal(handoff["abstain_reason"], "no-valid-target", `${arm}: an explicit abstain is attributed no-valid-target`);
  assert.ok("model_abstain" in handoff, `${arm}: the explicit model_abstain fact is present`);
  const abstain = handoff["model_abstain"] as { pool_size?: unknown; asks?: unknown };
  assert.ok(Number(abstain.pool_size) >= 2, `${arm}: the abstain saw at least two candidates in the pool (got ${JSON.stringify(abstain)})`);
  assert.ok(Number(abstain.asks) >= 1, `${arm}: an abstain costs at least one model ask (got ${JSON.stringify(abstain)})`);
  const summary = summaryOf(handoff);
  assert.ok(summary.includes("模型明确弃权"), `${arm}: the summary attributes the stop to an explicit abstain (got ${summary})`);
  assert.ok(summary.includes("先看池里有没有目标元素"), `${arm}: the summary first asks whether the goal is in the pool (got ${summary})`);
  assert.equal(summary.includes("该调题面或换问法"), false,
    `${arm}: an explicit abstain does not assert prompt tuning as the sole cause (got ${summary})`);
  const hints = hintsOf(handoff);
  const first = hints[0] ?? "";
  assert.ok(first.includes("先看 top-k/池里有没有目标本身"),
    `${arm}: the first hint asks the caller to check the pool/top-k for the goal itself (got ${first})`);
  assert.ok(first.includes("在 → 题面不可达") && first.includes("resume{goal}") && first.includes("细化题面"),
    `${arm}: the in-pool branch routes to resume{goal} refinement (got ${first})`);
  assert.ok(first.includes("不在 → 目标不在当前页") && first.includes("换入口/换页面/换会话"),
    `${arm}: the not-in-pool branch offers changing entry/page/session (got ${first})`);
  assert.ok(hints.some((h) => h.includes("open{headful:true}")),
    `${arm}: the not-in-pool branch keeps the headless-limited-view escape (open{headful:true}) (got ${JSON.stringify(hints)})`);
  assert.ok(hints.every((h) => h.length <= 200), `${arm}: every unblock hint fits the bridge item cap (200 chars)`);
  assert.deepEqual(handoff["unblock_actions"], [{ cmd: "finish", args: {} }],
    `${arm}: the structured unblock action is finish only — resume{goal} is never emitted as an automatic action`);
}

/* ------------------------------------------------------------------ 场景 1：resume{goal} 细化 */

/**
 * 目标在池里但题面模糊：含糊题面 → 规则档先点死按钮（留下已执行步史）→ 模型弃权交接 →
 * 手动 `resume{goal}` 细化题面 → 桩在 `Goal:` 行看到新题面改投目标 → 动作执行 → 到达/信号成立，
 * 且步史在 resume 后保留（对比场景 2 的 redirect{goal}）。
 */
async function scenarioResumeGoalRefines(origin: string): Promise<void> {
  const stub = await startRefineDecisionStub();
  const { rt, events } = await boot({
    url: `${origin}/refine-goal.html`, goal: AMBIGUOUS_GOAL,
    finalSignal: { css_exists: "#refine-done" },
    // 两步真实动作（死按钮 + 目标按钮）+ 一步留在循环里判 final_signal；预算不是本场景的考点。
    maxSteps: 3,
  }, stub.origin);
  try {
    // 1) 首轮：规则档点死按钮 Finish（no_change），随后模型在含糊题面下明确弃权。
    const stop1 = await rt.drive();
    assert.equal(stop1, "low_confidence", `ambiguous goal stops at low_confidence (got ${String(stop1)})`);
    assert.equal(rt.stepCount, 1, "the first leg executed exactly one rule step before the abstain");
    const firstDrives = drivesOf(events);
    assert.equal(firstDrives.length, 1, "the first leg has one action row (the dead Finish target)");
    assert.equal(firstDrives[0]!["picked_by"], "rule", "the ambiguous-goal rule lane picks the dead Finish target");
    assert.equal(firstDrives[0]!["ok"], true, "the dead target click executes");
    assert.equal(firstDrives[0]!["changed"], false, "the dead target changes nothing (history outcome no_change)");
    assert.ok(String(firstDrives[0]!["target"]).includes("Finish"),
      `the first step target is the Finish button (got ${String(firstDrives[0]!["target"])})`);

    // 首次弃权交接：model-unsure / no-valid-target / model_abstain + 双分支文案。
    const handoff = lastHandoff(events);
    assert.equal(handoff["goal_digest"], AMBIGUOUS_GOAL, "the handoff digest is still the ambiguous goal");
    assertAbstainHandoff(handoff, "resume{goal} arm");

    // 首问的题面事实：Goal: 行 = 含糊题面（带首轮已执行步史）；候选池里目标按钮从一开始就在。
    let picks = pickRecords(stub);
    assert.equal(picks.length, 1, "an abstain does not trigger an automatic second ask");
    assert.equal(stub.records.length, 1, "only one decision request before resume{goal}");
    assert.equal(goalHeadOf(picks[0]!.goalLine), AMBIGUOUS_GOAL,
      `the first ask's Goal: line carries the ambiguous goal (got ${picks[0]!.goalLine})`);
    assert.equal(picks[0]!.goalLine.includes(REFINE_MARK), false, "the first ask has not seen the refine marker");
    assert.equal(picks[0]!.choice, "none", "the stub abstains on the ambiguous goal");
    assert.ok(picks[0]!.descriptions.some((d) => d.includes(TARGET_LABEL)),
      `the target candidate is in the pool from the first ask (choices: ${JSON.stringify(picks[0]!.descriptions)})`);
    assert.ok(picks[0]!.goalLine.includes("已执行:"),
      `the first ask already carries the executed step in its Goal: line (got ${picks[0]!.goalLine})`);
    assert.ok(picks[0]!.goalLine.includes("Finish[no_change]"),
      `the carried history names the first-leg Finish step and its outcome (got ${picks[0]!.goalLine})`);
    // 未自动触发 resume{goal}：交接停在这里，goal 未被改写/清史，驱动没有继续。
    assert.equal(rt.opts.goal, AMBIGUOUS_GOAL, "the engine does not rewrite the goal on its own");
    assert.equal(urlOf(await rt.page()).includes("refine-goal.html"), true, "the page stays on the entry fixture before resume");

    // 2) 手动 resume{goal}：回执带 goal_digest = 细化题面，返回 "drive" 进入驾驶轮。
    const resumed = await rt.handleLine(JSON.stringify({ cmd: "resume", goal: REFINE_GOAL }));
    assert.equal(resumed, "drive", "resume{goal} re-enters the driving loop");
    const receipt = lastCommandResult(events);
    assert.equal(receipt["ok"], true, "resume{goal} succeeds");
    assert.equal(receipt["resumed"], true, "the receipt is a resume");
    assert.equal(receipt["goal_digest"], REFINE_GOAL,
      `resume{goal} receipt carries the refined goal digest (got ${JSON.stringify(receipt["goal_digest"])})`);

    // 3) 第二次驾驶：新题面再问 → 桩改投目标 → 动作执行 → 到达 + 预声明信号成立。
    const stop2 = await rt.drive();
    assert.equal(stop2, "final_signal_held", `the refined leg reaches the declared signal (got ${String(stop2)})`);
    assert.equal(rt.done, true, "the run is marked done by the held predeclared signal");
    const drives = drivesOf(events);
    assert.equal(drives.length, 2, "two actions total: the dead Finish step and the target click (no retry storm)");
    const targetDrive = drives[1]!;
    assert.equal(targetDrive["picked_by"], "model", "the refined ask is answered by the model vote");
    assert.equal(targetDrive["ok"], true, "the model-voted target action succeeds");
    assert.equal(targetDrive["changed"], true, "the target click changes the page");
    assert.ok(String(targetDrive["target"]).includes(TARGET_LABEL),
      `the executed target is the confirm-order button (got ${String(targetDrive["target"])})`);
    assert.ok(String(targetDrive["url"]).includes(DONE_URL_PART),
      `the action really navigated to the done page (got ${String(targetDrive["url"])})`);
    assert.equal("retried" in targetDrive, false, "no retry was needed or issued on the refined leg");
    assert.ok(urlOf(await rt.page()).includes(DONE_URL_PART), "the live page is the done page");
    assert.equal(handoffsOf(events).length, 1, "the only handoff is the first-leg abstain (no second stall)");

    // 桩记录证据：首问 Goal: 行 = 含糊题面，后续 Goal: 行 = 细化题面；resume 保留步史。
    picks = pickRecords(stub);
    assert.equal(picks.length, 2, "exactly two model pick asks (one per leg)");
    assert.equal(stub.records.length, 2, "no extra non-choice decision requests");
    assert.equal(goalHeadOf(picks[0]!.goalLine), AMBIGUOUS_GOAL,
      `first request Goal: head = ambiguous goal (got ${picks[0]!.goalLine})`);
    assert.equal(goalHeadOf(picks[1]!.goalLine), REFINE_GOAL,
      `second request Goal: head = refined goal (got ${picks[1]!.goalLine})`);
    assert.ok(picks[1]!.goalHead === REFINE_GOAL, "the refined goal is the first segment of the Goal: line");
    assert.ok(picks[1]!.goalLine.includes("已执行:"),
      `resume{goal} keeps the step history in the next Goal: line (got ${picks[1]!.goalLine})`);
    assert.ok(picks[1]!.goalLine.includes("Finish[no_change]"),
      `the kept history still names the first leg's Finish step and its outcome (got ${picks[1]!.goalLine})`);
    assert.ok(picks[1]!.choice !== "none", "the stub votes for a candidate on the refined goal");
    assert.ok(String(picks[1]!.chosenDescription ?? "").includes(TARGET_LABEL),
      `the stub voted the confirm-order target (got ${String(picks[1]!.chosenDescription)})`);

    // 终态摘要：predeclared 信号验收；两次模型问；无 retry 记录。
    await rt.finish(null);
    const end = events.filter((e) => e["type"] === "pilot_end").pop();
    assert.ok(end !== undefined, "the terminal summary is emitted");
    assert.equal(end!["stop_code"], "final_signal_held", "the terminal stop code is final_signal_held");
    assert.equal(end!["verified"], true, "only the pre-declared signal counts as verified");
    assert.equal(end!["proof"], "predeclared", "the completion proof source is predeclared");
    assert.equal(end!["model_asks"], 2, "exactly two model asks in the whole run");
    assert.equal(end!["steps"], 2, "two executed steps in the whole run");
    assert.equal("retries" in end!, false, "no retry was booked (no retry storm)");
  } finally {
    await rt.closeBrowser();
    await stub.close();
  }
}

/* ------------------------------------------------------------------ 场景 2：redirect{goal} 清史对照 */

/**
 * 对照臂：`redirect{goal}` 经 `redirectReset()` 清步史/禁选/账本（预算不清零）。同一夹具与桩：
 * 首轮死按钮留下步史 + 弃权，redirect{goal} 后下一次决策 `input` 的 `Goal:` 行不含 `已执行:`
 * ——与臂 1 的 resume{goal}（保留步史）形成可核对差异。
 */
async function scenarioRedirectGoalResetsHistory(origin: string): Promise<void> {
  const stub = await startRefineDecisionStub();
  const { rt, events } = await boot({
    url: `${origin}/refine-goal.html`, goal: AMBIGUOUS_GOAL,
    // 步 1 死按钮 + 步 2 目标按钮 = 预算满 → budget_exceeded；redirectReset 同时作废了段级
    // final_signal，所以这里不声明完成信号，只核对「redirect 后题面与历史」。
    maxSteps: 2,
  }, stub.origin);
  try {
    const stop1 = await rt.drive();
    assert.equal(stop1, "low_confidence", `ambiguous goal stops at low_confidence (got ${String(stop1)})`);
    let picks = pickRecords(stub);
    assert.equal(picks.length, 1, "one abstain ask before redirect");
    assert.ok(picks[0]!.goalLine.includes("已执行:") && picks[0]!.goalLine.includes("Finish[no_change]"),
      `premise: the pre-redirect request carries the first-leg Finish step in its Goal: line (got ${picks[0]!.goalLine})`);

    const redirected = await rt.handleLine(JSON.stringify({ cmd: "redirect", goal: REFINE_GOAL }));
    assert.equal(redirected, "drive", "redirect{goal} re-enters the driving loop");
    const receipt = lastCommandResult(events);
    assert.equal(receipt["ok"], true, "redirect{goal} succeeds");
    assert.equal(receipt["redirected"], true, "the receipt is a redirect");
    assert.equal(receipt["goal_digest"], REFINE_GOAL, "redirect{goal} receipt carries the new goal digest");

    const stop2 = await rt.drive();
    assert.equal(stop2, "budget_exceeded", `the second executed step fills maxSteps=2 (got ${String(stop2)})`);
    picks = pickRecords(stub);
    assert.equal(picks.length, 2, "exactly two pick asks: before and after redirect");
    assert.equal(stub.records.length, 2, "no extra non-choice decision requests");
    assert.equal(goalHeadOf(picks[1]!.goalLine), REFINE_GOAL,
      `post-redirect Goal: head = refined goal (got ${picks[1]!.goalLine})`);
    assert.equal(picks[1]!.goalLine.includes("已执行:"), false,
      `redirect{goal} clears the step history via redirectReset() (got ${picks[1]!.goalLine})`);
    assert.equal(picks[1]!.goalLine.includes("Finish"), false,
      `the first-leg Finish step is gone from the post-redirect Goal: line (got ${picks[1]!.goalLine})`);
    assert.equal(picks[1]!.choice !== "none", true, "the stub still votes the target on the refined goal");
    // 目标动作确实执行（redirect 后新题面仍有效）：步 2 点击确认订单 → 完成页。
    const drives = drivesOf(events);
    assert.equal(drives.length, 2, "two actions total across the redirect");
    assert.equal(drives[1]!["picked_by"], "model", "the post-redirect pick is the model vote");
    assert.equal(drives[1]!["ok"], true, "the post-redirect target click succeeds");
    assert.ok(String(drives[1]!["url"]).includes(DONE_URL_PART),
      `the post-redirect target click navigated to the done page (got ${String(drives[1]!["url"])})`);
  } finally {
    await rt.closeBrowser();
    await stub.close();
  }
}

/* ------------------------------------------------------------------ 场景 3：目标不在池里的对照 */

/**
 * 对照臂：目标词在池中无候选（夹具没有 delete/account 候选，`delete account` 只可能弃权）。
 * 引擎没有可靠语义匹配来判定「目标在不在池里」，所以交接文案仍是**双分支**（在 → 细化题面；
 * 不在 → 换入口/页面/会话，含 open{headful:true}）——这臂核对：
 *   - 交接仍是 model-unsure / no-valid-target / model_abstain；
 *   - 首条说的是双分支（不把 resume{goal} 细化当唯一出路），「不在 → 换入口」分支在；
 *   - `unblock_actions` 只有 finish（不自动给 resume{goal}），resume_actions 不携带 goal；
 *   - `resume{goal}` 没有被自动化触发：goal 未改写、只问一次、零动作、没有 command_result。
 */
async function scenarioGoalAbsentFromPoolStillDualBranch(origin: string): Promise<void> {
  const stub = await startRefineDecisionStub();
  const { rt, events } = await boot({
    url: `${origin}/refine-goal.html`, goal: ABSENT_GOAL, maxSteps: 2,
  }, stub.origin);
  try {
    const stop = await rt.drive();
    assert.equal(stop, "low_confidence", `a goal absent from the pool stops low_confidence (got ${String(stop)})`);
    assert.equal(rt.stepCount, 0, "no rule match for a goal absent from the pool: zero actions");
    assert.equal(drivesOf(events).length, 0, "no drive event is emitted");

    const handoff = lastHandoff(events);
    assert.equal(handoff["goal_digest"], ABSENT_GOAL, "the handoff digest is the absent-target goal");
    assertAbstainHandoff(handoff, "absent-target arm");
    // 文案双分支是实际读到的（不是只在纯函数里成立）：首条同时含两支 → resume{goal} 不是唯一出路。
    const first = hintsOf(handoff)[0] ?? "";
    assert.ok(first.includes("在 → 题面不可达，resume{goal}") && first.includes("不在 → 目标不在当前页：换入口"),
      `the first hint carries both branches, so resume{goal} is not the only way out (got ${first})`);
    assert.equal(first.startsWith("不在 →"), false, "the first hint leads with the check, not with one branch only");

    // 前提事实：池里没有与 absent goal 相关的候选（目标词在池中无候选）。
    const picks = pickRecords(stub);
    assert.equal(picks.length, 1, "only one pick ask: no automatic re-ask/resume");
    assert.equal(stub.records.length, 1, "no extra non-choice decision requests");
    assert.equal(goalHeadOf(picks[0]!.goalLine), ABSENT_GOAL,
      `the only ask carries the absent-target goal (got ${picks[0]!.goalLine})`);
    assert.equal(picks[0]!.goalLine.includes(REFINE_MARK), false, "no refine marker was injected");
    assert.equal(picks[0]!.choice, "none", "the stub abstains (nothing in the pool names delete/account)");
    assert.equal(picks[0]!.descriptions.some((d) => /delete|account/i.test(d)), false,
      `no candidate in the pool matches the absent goal (choices: ${JSON.stringify(picks[0]!.descriptions)})`);

    // resume{goal} 未被自动化触发：没有自动改写 goal、没有自动发 resume、没有自动动作/二次交接。
    assert.equal(rt.opts.goal, ABSENT_GOAL, "the engine never rewrites the goal on its own");
    assert.equal(rt.stepCount, 0, "zero actions after the abstain");
    assert.equal(handoffsOf(events).length, 1, "the handoff stays open: only one handoff was emitted");
    assert.equal(events.some((e) => e["type"] === "command_result" && e["resumed"] === true), false,
      "no resume{goal} command was issued or auto-triggered");
    const resumeActions = (handoff["resume_actions"] ?? []) as Array<{ cmd?: unknown; args?: Record<string, unknown> }>;
    assert.ok(resumeActions.every((a) => a.cmd !== "resume" || a.args?.["goal"] === undefined),
      `no resume_actions item carries a goal (got ${JSON.stringify(resumeActions)})`);
    assert.ok(urlOf(await rt.page()).includes("refine-goal.html"), "the page never moved");
  } finally {
    await rt.closeBrowser();
    await stub.close();
  }
}

/* ------------------------------------------------------------------ 入口 */

const SCENARIOS: Array<[string, (origin: string) => Promise<void>]> = [
  ["resume{goal} 细化：目标在池里、题面模糊 → 下一问 Goal: 行改写 + 步史保留 + 桩改投到达", scenarioResumeGoalRefines],
  ["redirect{goal} 对照：换总目标清步史 → 下一次问的 Goal: 行不含 已执行:", scenarioRedirectGoalResetsHistory],
  ["目标不在池里对照：双分支文案仍在、unblock_actions 仅 finish、resume{goal} 不被自动触发", scenarioGoalAbsentFromPoolStillDualBranch],
];

async function main(): Promise<number> {
  const server = await startFixtureServer();
  const failures: string[] = [];
  try {
    for (const [name, run] of SCENARIOS) {
      try {
        await run(server.origin);
        console.log(`verify-refine-goal PASS ${name}`);
      } catch (e) {
        failures.push(name);
        console.error(`verify-refine-goal FAIL ${name}: ${(e as Error).message}`);
      }
    }
  } finally {
    await server.close();
  }
  if (failures.length > 0) {
    console.error(`verify-refine-goal: ${failures.length}/${String(SCENARIOS.length)} 场景未过（${failures.join("、")}）`);
    return 1;
  }
  console.log(`verify-refine-goal: OK — ${SCENARIOS.map(([name]) => name).join("；")}`);
  return 0;
}

process.exit(await main());
