/**
 * verify-pilot —— **§3.2 走查验收矩阵 lane**（PILOTED_WALKTHROUGH_PLAN §3.2；非门禁）。
 *
 * 定位：本地静态夹具（fixtures/engine/pilot/）+ 无头 chromium + `PilotRuntime` 直驱，
 * 逐条断言 §3.2 的验收项——① rules 面零模型到达最终信号；② 每类停因各触发一次交接并
 * `resume` 成功（needs_value / stuck_inert / target_ambiguous / budget_exceeded）；③ 危险
 * 动作 default-deny 且兜底指令闭集里没有 confirm 可越过；④ 终态摘要不丢停因；⑤ 决策源
 * 不可达时如实停 `no_model_runtime`。非 TTY/idle 的 CLI 退出码语义由冒烟面覆盖（本 lane
 * 直驱运行时，不起 CLI 进程）。
 *
 * 场景纪律（确定性优先，与 verify-runtime-offline 同源）：
 *   - 每个场景一个**全新 PilotRuntime**（新 outDir / 新 AMBERFLOW_HOME），浏览器侧只连
 *     127.0.0.1 自起静态服务，外部请求数恒为 0；
 *   - 决策源统一指向不可达的 127.0.0.1:1（在线 provider 档、零模型加载）：rules 命中的
 *     场景不花模型票；规则落空的场景走 degrade 探针 → `no_model_runtime` 如实停——
 *     不依赖本机 laya 工件，任何机器上可复跑；
 *   - 断言直判（pass/fail），无 golden 基线：本 lane 是验收矩阵，不是等价对比面。
 *
 * 用法：npm run verify:pilot
 * 退出码：0 全过 / 1 任一场景红 / 2 环境错误（chromium 缺失等）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PilotRuntime, type PilotSink } from "../src/app/pilot-runtime.ts";
import { buildHandoff, resumeActionsFor, topLiftedFacts } from "../src/app/pilot-handoff.ts";
import { hintMatch } from "../src/engine/rules.ts";
import { abstainReasonOf as abstainReasonName } from "../src/app/pilot-attribution.ts";
import { projectPilotIntent } from "../src/app/pilot-intent.ts";
import {
  LOW_CONFIDENCE_KINDS, PILOT_AWAIT_ATTEST, PILOT_STOP_CODES, drivingGoalText, unblockHintsFor,
  type ObservationFacts, type PilotHandoff, type PilotOptions, type PilotStateRecord,
} from "../src/app/pilot-contract.ts";
import {
  abstainVoteOf, handoffWhyEvidence, lowConfidenceKindOf, observationFactsOf, poolWindowFactOf, stopFactsOf, topHandoffFacts, topLocatorFacts,
  topPicksOf, topStopFacts, weakPicksFrom, whyStuckSummary, HANDOFF_FACT_TEXT_MAX,
} from "../src/app/pilot-evidence.ts";
import {
  BROWSER_STATE_IDS, BROWSER_TREE, askViewOf, checkedStopCode, handoffOutcome, identityLabelOf,
  type DriveBoard,
} from "../src/app/pilot-tree.ts";
import {
  TREE_EXIT, TREE_STATE_KINDS, validateTree, walkTree,
  type DecisionTree, type StateOutcome, type TreeEdge, type TreeStateEvent,
} from "../src/engine/decision-tree.ts";
import { DEFAULT_CONF_FLOOR } from "../src/support/config-schema.ts";
import { POOL_CAP_ELEMENTS } from "../src/support/tuning.ts";
import { projectHandoff } from "../src/app/session-driver.ts";
import { detectRecordKind, readPilotTrace } from "../src/app/session-export.ts";
import { recordRowFromPilotLine } from "../src/app/pilot-record.ts";
import { PilotStateTrace, STATE_TRACE_MAX_ROWS } from "../src/app/pilot-state-trace.ts";
import { goalRelevant, verifyStepOf } from "../src/app/pilot-verify.ts";
import { observeAfterAbstain } from "../src/app/pilot-observe.ts";
import { admitSelectorWithJsFor } from "../src/engine/surface.ts";
import { mergePolicy, pilotCallerPolicyProblem, pilotPolicyProblem, projectEffectivePolicy, waiverFor } from "../src/app/pilot-policy.ts";
import { driveStartProblem } from "../src/app/session-runtime-contract.ts";
import { PilotLedger } from "../src/app/pilot-ledger.ts";
import { formatRowFacts, rowFactsSpecProblem, type RowFactsSpec } from "../src/app/row-facts-spec.ts";
import {
  abstainReasonOf, allForbiddenPrecondition, attributionFacts, coveredFailureFromLedger, modalPreconditionFromRejection, policyRefusedFor, unblockActionsOf,
} from "../src/app/pilot-attribution.ts";
import {
  bindValueFor, countValueTargetId, findPoolRefBySig, slotKeyFor, valueAliasKeyOf,
  valueKeyOf, valueNeedOf, valueSigOf, valueTargetIdOf,
} from "../src/app/pilot-value-need.ts";
import { browserSession } from "../src/engine/executor.ts";
import { criteriaView } from "../src/engine/extraction.ts";
import type { Elem } from "../src/engine/elem-model.ts";

const REPO = path.resolve(import.meta.dirname, "..");
const FIXTURES = path.join(REPO, "fixtures", "engine", "pilot");
const UNREACHABLE_PROVIDER = "http://127.0.0.1:1";
/** 登录墙咨询场景的本地决策桩（SystemOne choice：投票「Sign in」候选）。 */
let DECISION_ORIGIN = UNREACHABLE_PROVIDER;

interface SinkEvent extends Record<string, unknown> { type?: string }

/* ------------------------------------------------------------------ 静态服务 */

/** 只服务 `fixtures/engine/pilot/` 下 .html 的本地服务（随机端口；默认绑定 127.0.0.1，
 *  frame 场景用 127.0.0.2 造**不同 host** 的跨源帧——信封按 hostname 判，端口不算跨源）。 */
async function startFixtureServer(bindHost = "127.0.0.1"): Promise<{ origin: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    const abs = path.resolve(FIXTURES, `.${rel}`);
    const inside = abs === FIXTURES || abs.startsWith(`${FIXTURES}${path.sep}`);
    // 决策端点 403（凭证/权益类失败的现场复现：这是**服务在回应**，不是不可达）。
    if (rel.startsWith("/decision-403")) {
      res.statusCode = 403;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: { code: "AccessDenied.Unpurchased", message: "AccessDenied.Unpurchased: the model is not purchased" } }));
      return;
    }
    if (!inside || !fs.existsSync(abs) || !fs.statSync(abs).isFile() || !abs.endsWith(".html")) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(fs.readFileSync(abs));
  });
  await new Promise<void>((resolve) => server.listen(0, bindHost, resolve));
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://${bindHost}:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e === undefined ? resolve() : reject(e)))),
  };
}

/* ------------------------------------------------------------------ 场景基建 */

/**
 * 决策源统一不可达：在线 provider 档零模型加载；rules 命中场景不花票，落空场景走降级。
 * 注意 `resolveProviderSpec` 读的是**进程 env**（CLI 面即 process.env）——lane 在进程内直驱
 * 运行时，所以这里直接改 process.env，`opts.env` 只承载 AMBERFLOW_HOME 落点。
 */
/** 登录墙咨询场景的决策桩：SystemOne choice，命中候选行含 "Sign in" 的 ref；其它问题弃权。 */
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
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e === undefined ? resolve() : reject(e)))),
  };
}

function laneEnv(decisionBaseUrl: string = UNREACHABLE_PROVIDER): NodeJS.ProcessEnv {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-home-"));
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
  envOverrides: Record<string, string | undefined> = {},
): Promise<Booted> {
  const events: SinkEvent[] = [];
  const sink: PilotSink = { respond: (obj) => { events.push(obj as SinkEvent); } };
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-out-"));
  const env = laneEnv(decisionBaseUrl);
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const rt = new PilotRuntime({ ...opts, env, outDir }, sink);
  await rt.start();
  return { rt, events };
}

function drivesOf(events: SinkEvent[]): SinkEvent[] {
  return events.filter((e) => e["type"] === "drive");
}

/** 最后一次交接块本身（顶层字段断言的入口；交接事件是 `{type:"handoff", handoff:{...}}`）。 */
function lastHandoffOrEmpty(events: SinkEvent[]): Record<string, unknown> {
  const handoffs = events.filter((e) => e["type"] === "handoff");
  return handoffs.length === 0 ? {} : handoffs[handoffs.length - 1]!["handoff"] as Record<string, unknown>;
}

function lastHandoff(events: SinkEvent[]): Record<string, unknown> {
  const handoffs = events.filter((e) => e["type"] === "handoff");
  assert.ok(handoffs.length > 0, "a handoff event exists");
  return handoffs[handoffs.length - 1]!["handoff"] as Record<string, unknown>;
}

/** 停因专属事实的顶层键闭集（顺序 = `topStopFacts` 的展开序；跨停因断言共用）。 */
const STOP_FACT_KEYS = ["observation", "model_abstain", "top_k", "nav_error", "off_envelope"] as const;

/** 一个交接块上出现了哪些停因专属事实（空数组 = 旧形状，键一个都没有）。 */
function stopFactKeysOf(handoff: Record<string, unknown>): string[] {
  return STOP_FACT_KEYS.filter((k) => k in handoff);
}

/**
 * 三档低置信的处置方向标记：摘要进 Agent 上下文，措辞就是行动面——
 * 改这里等于改契约（`whyStuckSummary` 的人话必须仍然说得出下一步查什么）。
 */
const LOW_CONFIDENCE_DIRECTION_MARK: Record<(typeof LOW_CONFIDENCE_KINDS)[number], string> = {
  "observation-empty": "先查抽取/等渲染",
  "observation-all-forbidden": "先查为什么都被排除",
  "model-unsure": "该调题面或换问法",
};

/** 最后一次交接的 `why_stuck.evidence`（值需求/落空 hint 等现场事实的断言入口）。 */
function lastHandoffEvidence(events: SinkEvent[]): Record<string, unknown> {
  const handoffs = events.filter((e) => e["type"] === "handoff");
  assert.ok(handoffs.length > 0, "a handoff event exists");
  const handoff = handoffs[handoffs.length - 1]!["handoff"] as Record<string, unknown>;
  return (handoff["why_stuck"] as Record<string, unknown>)["evidence"] as Record<string, unknown>;
}

/** 读出页面元素的值（断言"值真的落在输入框上"，而不只是写进了值袋）。 */
async function pageValue(rt: PilotRuntime, selector: string): Promise<string> {
  const page = await rt.page();
  return await page.evaluate(((sel: string) => (globalThis as unknown as {
    document: { querySelector(s: string): { value: string } | null };
  }).document.querySelector(sel)?.value ?? "") as unknown, selector) as string;
}

/* ------------------------------------------------------------------ 场景表 */

/**
 * 离屏目标：折叠线以下的可点目标是**可达**的，pilot 应先滚入视口再执行，
 * 而不是把 `unhittable:offscreen` 记成拒绝、禁选候选、交权。
 */
async function scenarioOffscreenRescue(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/offscreen.html`, goal: "Click the bottom target link",
    finalSignal: { css_exists: "#detail" }, maxSteps: 3,
  });
  try {
    const stop = await rt.drive();
    assert.equal(stop, "final_signal_held",
      `an offscreen target is reachable after scroll: ${JSON.stringify(lastHandoffOrEmpty(events)).slice(0, 400)}`);
    const drives = drivesOf(events);
    assert.equal(drives.length, 1, "one driving step");
    assert.equal(drives[0]["ok"], true, "the scroll rescue makes the click succeed");
    assert.ok(String(drives[0]["url"]).includes("detail.html"), "navigation happened");
    assert.equal(events.filter((e) => e["type"] === "handoff").length, 0, "no handoff for an offscreen target");
  } finally {
    await rt.closeBrowser();
  }
}

/**
 * 停驶恢复动作（纯函数）：model-unsure 的低置信给 ≤3 条自证唯一 hint + skip；
 * 池空/其它归因不给（键缺失 = 旧形状不变）。
 */
async function scenarioResumeActionsPure(): Promise<void> {
  const pool = {
    e0: { ref: "e0", tag: "a", label: "Learn more", full_label: "Learn more", href: "https://example.com/more" },
    e1: { ref: "e1", tag: "button", label: "Accept", full_label: "Accept" },
  } as unknown as Parameters<typeof resumeActionsFor>[0]["pool"];
  const acts = resumeActionsFor({
    stop: "low_confidence", kind: "model-unsure", pool, forbidden: new Set(), signal: null,
  });
  assert.ok(acts.length >= 2, `model-unsure 低置信给出恢复动作：${JSON.stringify(acts)}`);
  const first = acts[0]!;
  assert.equal(first.cmd, "resume");
  assert.equal(typeof first.args.hint, "string", "第一条是照抄即执行的 hint");
  assert.equal(hintMatch(first.args.hint!, pool!), "e0", "hint 在本池恰好唯一命中");
  assert.equal(acts[acts.length - 1]!.args.skip, true, "最后一条是 skip 兜底");
  assert.deepEqual(resumeActionsFor({
    stop: "low_confidence", kind: "observation-empty", pool: null, forbidden: new Set(), signal: null,
  }), [], "池空不给 resume_actions");
  assert.deepEqual(resumeActionsFor({
    stop: "target_ambiguous", kind: null, pool, forbidden: new Set(), signal: null,
  }), [], "其它停因本版不给");
  // 聚合容器（contains_candidate、无 role/无监听、非 native）不是可点目标：事故里第三条 hint
  // 指向 e0（整块包装 div），点它零变化——resume_actions 必须跳过它。
  const aggPool = {
    e0: {
      ref: "e0", tag: "div", label: "Search Google MapsSearchDirections", full_label: "Search Google MapsSearchDirections",
      contains_candidate: true,
    },
    e1: { ref: "e1", tag: "button", label: "Zoom out", full_label: "Zoom out" },
  } as unknown as Parameters<typeof resumeActionsFor>[0]["pool"];
  const aggActs = resumeActionsFor({
    stop: "low_confidence", kind: "model-unsure", pool: aggPool, forbidden: new Set(),
    signal: { probs: { e0: 0.9, e1: 0.1 } },
  });
  const aggHints = aggActs.filter((a) => typeof a.args.hint === "string").map((a) => a.args.hint!);
  assert.ok(aggHints.length > 0, `池里仍有可点候选时给 hint：${JSON.stringify(aggActs)}`);
  assert.ok(aggHints.every((h) => hintMatch(h, aggPool!) !== "e0"),
    `resume_actions 不返回能解析到聚合容器的 hint（got ${JSON.stringify(aggHints)}）`);
  assert.deepEqual(resumeActionsFor({
    stop: "low_confidence", kind: "model-unsure", pool: { e0: aggPool!.e0 }, forbidden: new Set(), signal: null,
  }), [], "只剩聚合容器时不给 resume_actions（不给注定零变化的 hint）");
  // 弃权后 probs 排的是"模型刚否掉的候选"（实测 top-1 多是 #ucc-1/Menu/Done 这类 chrome）：
  // 目标相关行必须排在无关 chrome 之前；goalRelevant 只是排序先验，不是许可。
  const abstainPool = {
    e0: { ref: "e0", tag: "button", label: "Menu", full_label: "Menu" },
    e1: { ref: "e1", tag: "a", label: "Sign in", full_label: "Sign in", href: "/signin" },
    e2: { ref: "e2", tag: "a", label: "Open the pricing page", full_label: "Open the pricing page", href: "/pricing" },
    e3: { ref: "e3", tag: "a", label: "Pricing plans", full_label: "Pricing plans", href: "/pricing/plans" },
  } as unknown as Parameters<typeof resumeActionsFor>[0]["pool"];
  const abstainProbs = { e0: 0.9, e1: 0.05, e2: 0.01, e3: 0.5 };
  const abstainActs = resumeActionsFor({
    stop: "low_confidence", kind: "model-unsure", pool: abstainPool, forbidden: new Set(),
    signal: { probs: abstainProbs }, modelAbstained: true, goal: "Open the pricing page",
  });
  const firstAbstainRef = hintMatch(abstainActs[0]!.args.hint!, abstainPool!);
  assert.equal(firstAbstainRef, "e3",
    `弃权时 resume_actions[0] 是 goalRelevant 命中行（probs 最高的 e0=Menu 是无关 chrome）：${JSON.stringify(abstainActs)}`);
  assert.ok(goalRelevant(abstainPool![firstAbstainRef!]!, "Open the pricing page"), "第一条确实命中目标词面");
  const abstainForbidden = resumeActionsFor({
    stop: "low_confidence", kind: "model-unsure", pool: abstainPool, forbidden: new Set(["e3"]),
    signal: { probs: abstainProbs }, modelAbstained: true, goal: "Open the pricing page",
  });
  const firstForbiddenRef = hintMatch(abstainForbidden[0]!.args.hint!, abstainPool!);
  assert.equal(firstForbiddenRef, "e2", "被禁选的目标相关行不出现在 resume_actions[0]，下一条命中行顶上");
  assert.equal(abstainForbidden.filter((a) => typeof a.args.hint === "string")
    .map((a) => hintMatch(a.args.hint!, abstainPool!)).includes("e3"), false,
  "禁选 ref 一个都不给");
  // 命中数 >3（先验分不开谁是谁）：只给 skip，不拿模型刚否掉的候选当线索。
  const manyPool = {
    e0: { ref: "e0", tag: "button", label: "Menu", full_label: "Menu" },
    e1: { ref: "e1", tag: "a", label: "Pricing overview", full_label: "Pricing overview", href: "/pricing" },
    e2: { ref: "e2", tag: "a", label: "Pricing plans", full_label: "Pricing plans", href: "/pricing/plans" },
    e3: { ref: "e3", tag: "a", label: "Pricing FAQ", full_label: "Pricing FAQ", href: "/pricing/faq" },
    e4: { ref: "e4", tag: "a", label: "Pricing contact", full_label: "Pricing contact", href: "/pricing/contact" },
  } as unknown as Parameters<typeof resumeActionsFor>[0]["pool"];
  assert.deepEqual(resumeActionsFor({
    stop: "low_confidence", kind: "model-unsure", pool: manyPool, forbidden: new Set(),
    signal: { probs: { e0: 0.9, e1: 0.2, e2: 0.1, e3: 0.05, e4: 0.01 } },
    modelAbstained: true, goal: "Open the pricing page",
  }), [{ cmd: "resume", args: { skip: true } }], "goalRelevant 命中数 >max 时只给 skip");
  // 非弃权路径逐字节不变：纯 probs 排序，加不加 goal/modelAbstained=false 都不动。
  const plain = resumeActionsFor({
    stop: "low_confidence", kind: "model-unsure", pool: abstainPool, forbidden: new Set(),
    signal: { probs: abstainProbs },
  });
  assert.deepEqual(plain.filter((x) => typeof x.args.hint === "string").map((x) => hintMatch(x.args.hint!, abstainPool!)),
    ["e0", "e3", "e1"], "非弃权路径保持 probs 排序（0.9 > 0.5 > 0.05），目标相关行不插队");
  assert.equal(plain[plain.length - 1]!.args.skip, true, "skip 兜底仍在末位");
  assert.deepEqual(resumeActionsFor({
    stop: "low_confidence", kind: "model-unsure", pool: abstainPool, forbidden: new Set(),
    signal: { probs: abstainProbs }, modelAbstained: false, goal: "Open the pricing page",
  }), plain, "modelAbstained=false 与不带 goal 的输出逐字节相同");
}

/**
 * 歧义恢复动作：宽 hint 撞多个候选时，交接带 **各自自证唯一** 的 resume 串（互不相同），
 * 且照抄其中一条能真正执行；ref 不出引擎、只回字符串。
 */
async function scenarioAmbiguityResumeActions(origin: string): Promise<void> {
  const { rt, events } = await boot({ url: `${origin}/ambiguous.html`, goal: "expand the details", maxSteps: 3 });
  try {
    // 先跑一次交出交接（决策源不可达 = 诚实停），resume 才有"打开的交接"可解除。
    assert.equal(await rt.drive(), "no_model_runtime");
    assert.equal(await rt.handleLine('{"cmd":"resume","hint":"button"}'), "drive");
    const stop = await rt.drive();
    assert.equal(stop, "target_ambiguous", `宽 hint 必须歧义停：${JSON.stringify(lastHandoffOrEmpty(events)).slice(0, 300)}`);
    const handoff = lastHandoff(events);
    const acts = handoff["resume_actions"] as Array<Record<string, unknown>> | undefined;
    assert.ok(Array.isArray(acts) && acts.length >= 2, `歧义交接带恢复动作：${JSON.stringify(handoff["resume_actions"])}`);
    const hints = acts!
      .map((a) => (a["args"] as Record<string, unknown> | undefined)?.["hint"])
      .filter((h): h is string => typeof h === "string");
    assert.equal(hints.length, 2, `两条自证 hint：${JSON.stringify(hints)}`);
    assert.equal(new Set(hints).size, hints.length, "hint 互不相同");
    const pool = rt.lastPool;
    assert.ok(pool !== null, "歧义现场保留了池");
    for (const hint of hints) {
      assert.notEqual(hintMatch(hint, pool!), null, `hint 在池内恰好唯一命中：${hint}`);
    }
    assert.equal((acts![acts!.length - 1]!["args"] as Record<string, unknown>)["skip"], true, "末尾是 skip 兜底");

    // 照抄一条 → 真正执行（不是再歧义一次）。
    assert.equal(await rt.handleLine(JSON.stringify({ cmd: "resume", hint: hints[0] })), "drive");
    await rt.drive();
    const clicked = events.filter((e) => e["type"] === "drive" && e["op"] === "click" && e["ok"] === true);
    assert.ok(clicked.length >= 1, "照抄的 hint 执行了点击");
  } finally {
    await rt.closeBrowser();
  }
}

/** §3.2①：rules 面零模型到达——goal 词面命中、声明信号成立、零咨询。 */
async function scenarioArrival(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/home.html`, goal: "Open the detail page",
    finalSignal: { css_exists: "#detail" }, maxSteps: 4,
  });
  try {
    const stop = await rt.drive();
    assert.equal(stop, "final_signal_held", "rules hit must reach the declared signal");
    assert.equal(rt.done, true);
    const drives = drivesOf(events);
    assert.equal(drives.length, 1, "one driving step");
    assert.equal(drives[0]["picked_by"], "rule", "zero-model rule pick");
    assert.equal(drives[0]["ok"], true);
    assert.ok(String(drives[0]["url"]).includes("detail.html"), "navigation happened");
    const started = events.find((e) => e["type"] === "started");
    assert.ok(started !== undefined, "started line exists");
    assert.equal("attached" in started!, false, "the non-attach path keeps its old shape (no attached key)");
    await rt.finish(null);
    const end = events.find((e) => e["type"] === "pilot_end");
    assert.ok(end !== undefined, "single terminal line exists");
    assert.equal(end!["ok"], true);
    assert.equal(end!["verified"], true, "only a pre-declared final signal counts as verified");
    assert.equal(end!["proof"], "predeclared", "the completion evidence source is explicit");
    assert.equal(end!["stop_code"], "final_signal_held");
    assert.equal(end!["model_asks"], 0, "no model ask on the rules path");
    assert.equal(end!["conf_floor"], DEFAULT_CONF_FLOOR,
      "the terminal summary carries the effective floor scale (single source = DEFAULT_CONF_FLOOR)");
    assert.equal("attached" in end!, false, "the non-attach summary keeps its old shape (attached only in attach mode)");
    assert.equal("degraded" in end!, false, "a healthy run carries no degraded key");
    assert.equal("retries" in end!, false, "a healthy run carries no retries count");
    assert.equal("abstains" in end!, false, "a healthy run carries no abstains count");
    assert.equal("precondition_named" in end!, false, "a healthy run carries no precondition count");
  } finally {
    await rt.closeBrowser();
  }
}

/** §3.2② needs_value：缺值如实停 → resume{value{k:v}, hint} 显式给值 → 信号成立。 */
async function scenarioNeedsValue(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/home.html`, goal: "Search term",
    finalSignal: { css_value_equals: ["#q", "amber"] }, maxSteps: 4,
  });
  try {
    const stop = await rt.drive();
    assert.equal(stop, "needs_value", "fill without a slot must stop honestly");
    // 非低置信停因的旧形状逐字节不变：不是 low_confidence 就不出现分类键（原文 + 会话投影两层）。
    const handoff = lastHandoff(events);
    assert.equal("low_confidence_kind" in handoff, false, "a non-low-confidence handoff carries no classification key");
    assert.equal("low_confidence_kind" in projectHandoff(handoff as unknown as PilotHandoff), false,
      "the session projection invents no key the engine did not give");
    // 停因专属事实只在对应停因出现：needs_value 的顶层键集与引入它们之前完全相同。
    assert.deepEqual(stopFactKeysOf(handoff), [], "needs_value owns none of the stop-specific facts");
    // 现场定位键则相反：值需求是这条停因的判据，必须自己在顶层（桥面丢 evidence）。
    const need = handoff["needs_value"] as Record<string, unknown>;
    assert.equal(need["key"], "Search term", "the value need is a top-level fact (not evidence-only)");
    assert.equal(typeof need["target"], "string", "and it names the target");
    assert.equal(typeof need["ref"], "string", "and carries the pool ref for evidence");
    assert.equal("resume_hint" in handoff, false, "no missed hint yet = no resume_hint key");
    assert.equal(handoff["signal_source"], "predeclared", "a declared final signal is named as the evidence source");
    assert.equal(handoff["abstain_reason"], "needs-human-value");
    assert.deepEqual(handoff["unblock_actions"], [{ cmd: "resume", args: { value: "<Search term>" } }]);
    const placeholder = await rt.handleLine('{"cmd":"resume","value":"<Search term>"}');
    assert.equal(placeholder, "stay", "a raw placeholder is refused, not typed into the page");
    const rejected = events.filter((e) => e["type"] === "command_result" && e["code"] === "config_error").pop();
    assert.ok(rejected !== undefined, "the refusal is a structured config_error");
    const objectPlaceholder = await rt.handleLine('{"cmd":"resume","value":{"Search term":"<Search term>"}}');
    assert.equal(objectPlaceholder, "stay", "the object-shaped placeholder is refused too");
    assert.deepEqual(Object.keys(projectHandoff(handoff as unknown as PilotHandoff)), [
      "stop_code", "needs_value", "step_id", "goal_digest", "why_stuck", "what_would_unblock", "evidence_refs", "url", "final_signal", "signal_source",
      "abstain_reason", "unblock_actions", "forbidden", "pool_window",
    ], "the needs_value projection carries its own locator key plus the lifted site facts that exist (no ledger without a recorded attempt)");
    const outcome = await rt.handleLine('{"cmd":"resume","hint":"#q","value":{"Search term":"amber"}}');
    assert.equal(outcome, "drive", "resume with explicit value re-enters driving");
    const stop2 = await rt.drive();
    assert.equal(stop2, "final_signal_held", "explicit value + signal check = arrival");
    await rt.finish(null);
    const end = events.filter((e) => e["type"] === "pilot_end").pop();
    assert.ok(end !== undefined);
    assert.equal(end!["verified"], true, "the pre-declared signal is verified");
    assert.equal(end!["proof"], "predeclared");
    assert.equal(end!["abstains"], 1, "needs_value increments the abstain count");
    assert.equal("precondition_named" in end!, false);
    const drives = drivesOf(events);
    assert.equal(drives.length, 1, "the fill executed once");
    assert.equal(drives[0]["op"], "fill");
    assert.equal(drives[0]["ok"], true);
  } finally {
    await rt.closeBrowser();
  }
}

/**
 * 证明分层：没有预声明 final_signal 时，Agent 现场 `finish{signal}` 成立只算 attested
 * （`ok:true, verified:false, proof:"agent_declared"`）——完成只认信号，但"谁声明的"必须可辨。
 */
async function scenarioAgentDeclaredProof(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/home.html`, goal: "Open the detail page", maxSteps: 2,
  });
  try {
    const stop = await rt.drive();
    assert.notEqual(stop, null, "the driver stops before the agent declares completion");
    assert.notEqual(stop, "final_signal_held", "no pre-declared signal can complete the run by itself");
    const handoff = rt.handoffOpen;
    assert.ok(handoff !== null, "the stop opens a handoff");
    assert.equal("signal_source" in handoff!, false, "no pre-declared signal = no signal_source key");
    assert.equal(await rt.handleLine('{"cmd":"finish","signal":{"css_exists":"#detail"}}'), "close",
      "the agent-declared signal holds and closes the driver");
    await rt.finish(null);
    const end = events.filter((e) => e["type"] === "pilot_end").pop();
    assert.ok(end !== undefined);
    assert.equal(end!["ok"], true, "the declared signal did hold");
    assert.equal(end!["verified"], false, "agent-declared completion is not verified");
    assert.equal(end!["proof"], "agent_declared", "the evidence source is explicit");
  } finally {
    await rt.closeBrowser();
  }
}

/**
 * 值绑定（M1）：`needs_value` 交接必须点名「哪个目标/哪个键要值」；裸字符串 resume
 * （无 hint/target）绑定到该键（而不是不可达的 "resumed"）→ 值落地 → 信号成立、零模型。
 */
async function scenarioNeedsValueString(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/home.html`, goal: "Search term",
    finalSignal: { css_value_equals: ["#q", "amber"] }, maxSteps: 4,
  });
  try {
    assert.equal(await rt.drive(), "needs_value", "fill without a slot stops honestly");
    const ev = lastHandoffEvidence(events);
    const need = ev["needs_value"] as Record<string, unknown> | undefined;
    assert.ok(need !== undefined, "the handoff names which target needs a value");
    assert.equal(need!["key"], "Search term", "the value key is the target label");
    assert.equal(typeof need!["target"], "string", "the value need carries a readable target");
    assert.equal(typeof need!["ref"], "string", "the value need carries the pool ref for evidence");
    const handoff = events.filter((e) => e["type"] === "handoff").pop()!["handoff"] as Record<string, unknown>;
    const unblock = handoff["what_would_unblock"] as string[];
    assert.ok(unblock[0]!.includes('"Search term"'), "the first unblock hint is the exact resume shape");
    // 裸字符串 resume（无 hint/target）：键取 needs_value 记录的目标键（不是 "resumed"）。
    assert.equal(await rt.handleLine('{"cmd":"resume","value":"amber"}'), "drive");
    assert.equal(rt.slots["Search term"], "amber", "a bare string binds to the needs_value target key");
    assert.equal(await rt.drive(), "final_signal_held", "the explicit value + signal check = arrival");
    const drives = drivesOf(events);
    assert.equal(drives.length, 1, "the fill executed once");
    assert.equal(drives[0]!["op"], "fill");
    assert.equal(drives[0]!["ok"], true);
    assert.equal(await pageValue(rt, "#q"), "amber", "the value landed on the real input");
    await rt.finish(null);
    const end = events.find((e) => e["type"] === "pilot_end");
    assert.equal(end!["model_asks"], 0, "the rules path asks no model");
  } finally {
    await rt.closeBrowser();
  }
}

/**
 * 值绑定（M1）：resume 同时带 hint + 字符串值时，值跟着 **hint 目标** 走
 * （旧值需求键也保留，但命中目标的键由 hint 目标推导，不死守旧目标）。
 */
async function scenarioNeedsValueHintTarget(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/value-targets.html`, goal: "Search term",
    finalSignal: { css_value_equals: ["#note", "amber"] }, maxSteps: 4,
  });
  try {
    assert.equal(await rt.drive(), "needs_value", "the goal's fill target needs a value first");
    assert.equal(rt.valueNeed?.key, "Search term", "the recorded need is the goal's fill target");
    assert.equal(await rt.handleLine('{"cmd":"resume","hint":"#note","value":"amber"}'), "drive");
    assert.equal(await rt.drive(), "final_signal_held", "the hint target takes the value and arrives");
    const drives = drivesOf(events);
    assert.equal(drives.length, 1, "exactly the hint target was filled");
    assert.equal(drives[0]!["op"], "fill");
    assert.equal(await pageValue(rt, "#note"), "amber", "the value followed the hint target");
    assert.equal(await pageValue(rt, "#search"), "", "the original value-needing target was not filled");
  } finally {
    await rt.closeBrowser();
  }
}

/** 诊断（M1）：resume hint 落空 → 下一次交接 evidence 带 `resume_hint.missed`（不再逐字相同）。 */
async function scenarioResumeHintMissed(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/home.html`, goal: "Search term",
    finalSignal: { css_value_equals: ["#q", "amber"] }, maxSteps: 4,
  });
  try {
    assert.equal(await rt.drive(), "needs_value");
    assert.equal("resume_hint" in lastHandoff(events), false, "no miss yet = no resume_hint on the first handoff");
    assert.equal(await rt.handleLine('{"cmd":"resume","hint":"#nope"}'), "drive");
    assert.equal(await rt.drive(), "needs_value", "the missed hint falls back to the same value-needing target");
    const ev = lastHandoffEvidence(events);
    assert.deepEqual(ev["resume_hint"], { hint: "#nope", missed: true },
      "the missed hint is explicit evidence on the next handoff");
    assert.equal((ev["needs_value"] as Record<string, unknown>)["key"], "Search term",
      "the value need is still named alongside the missed hint");
    // 顶层同源：Agent 看不到 evidence（桥面丢弃），"上次点名落空"必须自己在顶层。
    const handoff = lastHandoff(events);
    assert.deepEqual(handoff["resume_hint"], { hint: "#nope", missed: true },
      "the missed hint is a top-level fact — it is why the Agent is being asked again");
    assert.deepEqual(projectHandoff(handoff as unknown as PilotHandoff)["resume_hint"],
      { hint: "#nope", missed: true }, "the session projection keeps the same shape");
    assert.deepEqual((handoff["needs_value"] as Record<string, unknown>)["key"], "Search term",
      "the value need rides along on the same handoff");
    // 合法形状只是落空（`#nope`）：不得带形状判别——"页面上没有这个元素"与"hint 写错"必须可区分。
    assert.equal("resume_hint_shape" in ev, false,
      "a legal hint that simply misses carries no shape verdict");

    // 形状非法（确定性词法判别）：点名本身不在 6 形状闭集里（双属性谓词 + `^=`）时，落空证据
    // 要点名"形状非法 + 解析成了什么"，不能只说"落空了"——那读起来像页面上没有这个元素。
    const illegalHint = "button[role=tab][aria-label^='Reviews']";
    assert.equal(await rt.handleLine(JSON.stringify({ cmd: "resume", hint: illegalHint })), "drive");
    assert.equal(await rt.drive(), "needs_value", "an illegal hint misses the same way and falls back");
    const shapeEv = lastHandoffEvidence(events);
    assert.deepEqual(shapeEv["resume_hint"], { hint: illegalHint, missed: true },
      "the illegal hint is still reported as missed (stop code / fact shape unchanged)");
    const shapeText = String(shapeEv["resume_hint_shape"] ?? "");
    assert.ok(shapeText.includes("形状非法") && shapeText.includes("不是\"页面上没有这个元素\""),
      `the miss evidence names an illegal hint shape (got ${JSON.stringify(shapeText.slice(0, 120))})`);
    assert.ok(shapeText.includes("解析为 attrEq") && shapeText.includes("6 种合法形状"),
      `the shape verdict carries what it parsed as + the legal shape list (got ${JSON.stringify(shapeText.slice(0, 160))})`);
  } finally {
    await rt.closeBrowser();
  }
}

/** 一条轨迹的交接证据名：每条交接四件套的 stem（同一 stem 内四件套各自独立）。 */
function handoffStemNames(events: SinkEvent[]): string[] {
  return events.filter((e) => e["type"] === "handoff").map((e) => {
    const refs = (e["handoff"] as Record<string, unknown>)["evidence_refs"] as Record<string, string>;
    assert.deepEqual(Object.keys(refs).sort(), ["dom", "observe", "pool_snapshot", "screenshot"],
      "every handoff materialises the four evidence files");
    const stems = new Set(Object.values(refs).map((p) =>
      path.basename(p).replace(/\.(png|dom\.html|pool\.json|observe\.json)$/, "")));
    assert.equal(stems.size, 1, "the four files of one handoff share one stem");
    for (const p of Object.values(refs)) assert.ok(fs.existsSync(p), `a ref points at its own file: ${p}`);
    return [...stems][0]!;
  });
}

/**
 * 交接证据名去碰撞：一个 step 可以交接多次（`redirect` 换目标不换步），只按 step 命名会让
 * 后一次覆盖前一次——`evidence_refs` 于是指向别的目标的现场（同一步的多次交接全落到
 * `handoff-11.*`）。
 * 断言四件事：同一 run 内每次交接的文件名两两不重复且各自指向自己的文件；交接序号从 1 递增；
 * 同一输入两次跑出的名字序列逐字节相同；有段标签时段/step/序号三层仍可区分。
 */
async function scenarioHandoffEvidenceNames(origin: string): Promise<void> {
  // 同一输入连跑两遍（各自全新 outDir）：needs_value 交接 → resume 点名落空 → 同一 step 再交接。
  const runOnce = async (artifactTag?: string): Promise<string[]> => {
    const { rt, events } = await boot({
      url: `${origin}/home.html`, goal: "Search term",
      finalSignal: { css_value_equals: ["#q", "amber"] }, maxSteps: 4,
      ...(artifactTag === undefined ? {} : { artifactTag }),
    });
    try {
      assert.equal(await rt.drive(), "needs_value");
      assert.equal(await rt.handleLine('{"cmd":"resume","hint":"#nope"}'), "drive");
      assert.equal(await rt.drive(), "needs_value");
      assert.equal(await rt.handleLine('{"cmd":"resume","hint":"#nope2"}'), "drive");
      assert.equal(await rt.drive(), "needs_value");
      assert.equal(rt.stepCount, 0, "three handoffs land on the same step (step_id does not move)");
    } finally {
      await rt.closeBrowser();
    }
    return handoffStemNames(events);
  };

  const first = await runOnce();
  assert.equal(first.length, 3, "the loop hands off three times at step 0");
  assert.equal(new Set(first).size, first.length, `handoff evidence names are pairwise distinct: ${first.join(", ")}`);
  assert.deepEqual(first, ["handoff-0-h1", "handoff-0-h2", "handoff-0-h3"],
    "the run-wide handoff sequence is appended to the step suffix (no clobbering)");

  const second = await runOnce();
  assert.deepEqual(second, first, "the same input twice produces a byte-identical name sequence (no clock/random)");

  const tagged = await runOnce("s2");
  assert.deepEqual(tagged, ["handoff-s2-0-h1", "handoff-s2-0-h2", "handoff-s2-0-h3"],
    "an artifact tag keeps the segment separable (segment / step / handoff index)");
}

/**
 * 期望页可见性：`--expect-url` 声明后，交接块顶层必须给出同一份值——
 * `off_task_page` 的解锁建议说「偏离 --expect-url」，不给值 Agent 无从判断偏离了多少。
 * 这里用 `needs_value` 停因（同一个声明在任何停因都可见）造交付。
 */
async function scenarioExpectUrlVisible(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/home.html`, goal: "Search term", expectUrl: "/home.html",
    finalSignal: { css_value_equals: ["#q", "amber"] }, maxSteps: 4,
  });
  try {
    assert.equal(await rt.drive(), "needs_value", "a declared expect_url does not change the stop cause");
    const handoff = lastHandoff(events);
    assert.equal(handoff["expect_url"], "/home.html",
      "the declared task-page substring is a top-level fact, not evidence-only");
    assert.equal(lastHandoffEvidence(events)["expect_url"], "/home.html",
      "the evidence block carries the same raw value (single source, two visible faces)");
    assert.equal(projectHandoff(handoff as unknown as PilotHandoff)["expect_url"], "/home.html",
      "the session projection keeps it");
    assert.equal("resume_hint" in handoff, false, "an expect_url fact does not drag the other locator keys in");
  } finally {
    await rt.closeBrowser();
  }
}

/** 值键推导纯函数：空 label 回落 name/id、空键不参与匹配、签名回找同一目标。 */
async function scenarioValueKeyPure(_origin: string): Promise<void> {
  assert.equal(valueKeyOf({ tag: "input", label: "", name: "q" } as Elem), "q",
    "an empty label falls back to name (never an empty key)");
  assert.equal(valueKeyOf({ tag: "input", label: "", name: "", id: "ucc-1" } as Elem), "ucc-1", "id is the next fallback");
  assert.equal(valueKeyOf({ tag: "input", label: "Search term" } as Elem), "Search term");
  assert.equal(valueKeyOf({ tag: "textarea" } as Elem), "textarea", "tag is the last resort (never empty)");
  assert.equal(slotKeyFor("", { resumed: "x" }), null, "an empty key never matches a slot (includes('') trap closed)");
  assert.equal(slotKeyFor("Search Google Maps", { search: "v" }), "search", "the legacy two-way includes stays");
  assert.equal(slotKeyFor("Note", { "Search term": "v" }), null, "a different key does not match");
  const need = valueNeedOf({ tag: "input", label: "", name: "q", id: "a" } as Elem, "e4");
  assert.equal(need.ref, "e4", "the pool ref is passed through");
  assert.equal(need.key, "q");
  assert.equal(need.sig, valueSigOf({ tag: "input", label: "", name: "q", id: "a" } as Elem), "the need carries its identity signature");
  const pool = {
    e1: { tag: "input", label: "", name: "q", id: "a" } as Elem,
    e2: { tag: "input", label: "", name: "q", id: "b" } as Elem,
  };
  assert.equal(findPoolRefBySig(pool, valueSigOf(pool.e2)), "e2", "the signature identifies the same target across pools");
}

/** §3.2② stuck_inert：连续无变化如实停 → resume{hint} 点名换目标 → 到达。 */
async function scenarioStuckInert(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/home.html`, goal: "Dead end",
    finalSignal: { css_exists: "#detail" }, maxSteps: 6,
  });
  try {
    const stop = await rt.drive();
    // 规则档命中一个"点了没用"的目标：**只试一次**就把它从规则档排除，转由模型档接手
    // （本 lane 无模型 → 如实 no_model_runtime）。复读三次白烧预算是缺陷，不是安全网。
    assert.equal(stop, "no_model_runtime", "a dead rule target falls through to the model lane");
    const drives = drivesOf(events);
    assert.equal(drives.length, 1, "the dead rule target is tried exactly once");
    assert.equal(drives[0]!["changed"], false, "that single attempt changed nothing");
    const outcome = await rt.handleLine('{"cmd":"resume","hint":"#detail-link"}');
    assert.equal(outcome, "drive");
    const stop2 = await rt.drive();
    assert.equal(stop2, "final_signal_held", "resume hint re-targets and arrives");
  } finally {
    await rt.closeBrowser();
  }
}

/**
 * §3.2② target_ambiguous：同 label 双候选（跨区域进池）——resume{hint:"Same label"} 走
 * actOnce 词面解析即歧义、只停不选；再 resume{hint:"#detail-link"} 收窄到达。
 */
/** 嵌套同目标折叠：卡片容器与其内部链接同 label——resume 点名命中两候选，折叠取后代执行
 *  （不判 target_ambiguous）并到达 detail；兄弟重复组（header/footer）仍只停不选。
 */
/** 同卡片兄弟同 label（Maps 结果卡同构）：覆盖链接（aria-label）与标题 div 互不包含、
 *  共享 role=article 卡片——共同交互祖先 + 组内唯一 native 判据折叠到链接执行。
 */
async function scenarioRowUnitFold(origin: string): Promise<void> {
  const { rt } = await boot({
    url: `${origin}/row-unit-card.html`, goal: "zerblonix frobnicate",
    finalSignal: { css_exists: "#detail" }, maxSteps: 4,
  });
  try {
    const stop = await rt.drive();
    assert.notEqual(stop, null, "the run stops before the resume (its code is not this scenario's subject)");
    const outcome = await rt.handleLine('{"cmd":"resume","hint":"提交申请"}');
    assert.equal(outcome, "drive");
    const stop2 = await rt.drive();
    assert.equal(stop2, "final_signal_held", "same-card siblings fold to the native control and arrive");
  } finally {
    await rt.closeBrowser();
  }
}

/** P0 守卫·死目标：goal 词面 = 按钮名（"Hours"），点击只开关面板（每步 changed=true、URL 不变）。
 *  规则档命中一次即入账本，第二轮起不再复读（降级档无模型 ⇒ 1 步后 low_confidence 交接），
 *  此前同形态会连续复读烧满 8 步预算（budget_exceeded）。
 */
/** 族推导回归：textarea（fill 族）缺值必须落 needs_value；若被动作前闸门按 click 判
 *  unsupported，它会被永久禁选、退化成 low_confidence——两种结果可区分。
 */
async function scenarioFillFamily(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/fill-family.html`, goal: "备注", maxSteps: 4,
  });
  try {
    const stop = await rt.drive();
    assert.equal(stop, "needs_value", "fill 族元素要值，不是被闸门拒");
    const handoff = events.filter((e) => e["type"] === "handoff").pop() as Record<string, unknown> | undefined;
    const ev = ((handoff?.["handoff"] as Record<string, unknown> | undefined)
      ?.["why_stuck"] as Record<string, unknown> | undefined)?.["evidence"] as Record<string, unknown> | undefined;
    const ledger = (ev?.["ledger"] ?? []) as Array<Record<string, unknown>>;
    const rejected = ledger.filter((e) => String(e["last_outcome"]).startsWith("unsupported"));
    assert.equal(rejected.length, 0, "fill 族不得被动作前闸门判 unsupported");
  } finally {
    await rt.closeBrowser();
  }
}

/** 准确率闸门·被覆盖目标：goal 词面命中被第三方覆盖层的按钮——动作前快速拒绝（不执行、
 *  不耗步、不烧 5.8s 遮挡探针），账本记 unhittable:covered 后规则档跳过；降级档无模型 ⇒
 *  low_confidence 交接，**零执行步**（此前同形态每次选中都计 1 步并烧满慢探针）。
 */
async function scenarioPickRejected(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/covered-target.html`, goal: "确认筛选", maxSteps: 8,
  });
  try {
    const stop = await rt.drive();
    assert.equal(stop, "low_confidence", "degraded face stops honestly after the pick is rejected");
    assert.equal(drivesOf(events).length, 0, "no step is spent on an unhittable pick");
    const handoff = events.filter((e) => e["type"] === "handoff").pop() as Record<string, unknown> | undefined;
    const ev = ((handoff?.["handoff"] as Record<string, unknown> | undefined)
      ?.["why_stuck"] as Record<string, unknown> | undefined)?.["evidence"] as Record<string, unknown> | undefined;
    const ledger = (ev?.["ledger"] ?? []) as Array<Record<string, unknown>>;
    assert.equal(ledger.length, 1, "the rejection is recorded in the single-source ledger");
    // 观测体检：低置信交接必须能回答"当时有多少候选、多少被禁"。
    const obs = ev?.["observation"] as Record<string, unknown> | undefined;
    assert.ok(obs !== undefined, "the low-confidence handoff carries observation facts");
    assert.equal(typeof obs?.["pool_size"], "number", "pool_size is a real reading");
    // 被遮挡是**引擎可命名**的前置条件：顶层给 precondition_named，不再判 low_confidence。
    assert.ok(String(ledger[0]!["last_outcome"]).startsWith("unhittable"), "outcome names the cover relation");
    assert.ok(handoff !== undefined, "the low-confidence stop is reported as a handoff");
    const block = handoff["handoff"] as Record<string, unknown>;
    assert.equal("low_confidence_kind" in block, false,
      "precondition_named replaces the low-confidence classification");
    const pre = block["precondition_named"] as Record<string, unknown> | undefined;
    assert.ok(pre !== undefined, "the modal precondition is a top-level handoff fact");
    assert.equal(pre!["name"], "modal-blocking");
    assert.equal("abstain_reason" in block, false, "naming a precondition suppresses abstain_reason");
    assert.equal("unblock_actions" in block, false,
      "a covered target never offers finish: the goal is not reached, the click is blocked");
    assert.ok(String(pre!["evidence"]).startsWith("unhittable:covered"));
    assert.ok((PILOT_STOP_CODES as readonly string[]).includes(String(block["stop_code"])),
      "the stop code stays inside the frozen 13-code closed set");
    const view = projectHandoff(block as unknown as PilotHandoff);
    assert.deepEqual(view["precondition_named"], { name: "modal-blocking", evidence: pre!["evidence"] },
      "the session projection keeps the precondition (evidence is not a carrier)");
    const summary = String((view["why_stuck"] as Record<string, unknown>)["summary"]);
    assert.ok(summary.startsWith("low_confidence @ step "), "the stop-code prefix stays parsable");
    assert.ok(summary.includes("遮挡"), "the summary points at the modal, not the pool");
    await rt.finish(null);
    const end = events.find((e) => e["type"] === "pilot_end");
    assert.equal(end!["precondition_named"], 1, "the terminal summary counts the named precondition");
    assert.equal("abstains" in end!, false, "precondition naming suppresses abstain counting too");
  } finally {
    await rt.closeBrowser();
  }
}

async function scenarioToggleLoop(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/toggle-loop.html`, goal: "Hours", maxSteps: 8,
  });
  try {
    const stop = await rt.drive();
    assert.equal(stop, "low_confidence", "rules must not re-pick a ledgered element; the degraded face stops honestly");
    const drives = drivesOf(events);
    assert.equal(drives.length, 1, "the toggle button is executed exactly once (no budget-burning loop)");
    assert.equal(drives[0]["picked_by"], "rule");
    const handoff = events.filter((e) => e["type"] === "handoff").pop() as Record<string, unknown> | undefined;
    const block = (handoff?.["handoff"] as Record<string, unknown> | undefined)?.["why_stuck"] as Record<string, unknown> | undefined;
    const ev = (block?.["evidence"] ?? {}) as Record<string, unknown>;
    const ledger = (ev["ledger"] ?? []) as Array<Record<string, unknown>>;
    assert.equal(ledger.length, 1, "the handoff carries the single-source ledger");
    assert.equal(ledger[0]!["tries"], 1, "the ledger counts the executed attempt");
    assert.ok(String(ledger[0]!["last_outcome"]).startsWith("changed"), "the outcome records a state change (toggle)");
    const top = (handoff?.["handoff"] ?? {}) as Record<string, unknown>;
    const pre = top["precondition_named"] as Record<string, unknown> | undefined;
    assert.equal(pre?.["name"], "all-forbidden", "an exhausted pool is an engine-nameable precondition");
    assert.equal("low_confidence_kind" in top, false, "naming the precondition suppresses the low-confidence kind");
    // 现场事实三项的顶层承载与证据块同源；会话投影把它们带到顶层（桥面只投影顶层）。
    assert.deepEqual(top["ledger"], ev["ledger"], "已试账本在交接块顶层与证据块同源");
    assert.deepEqual(top["forbidden"], ev["forbidden"], "禁选 ref 在交接块顶层与证据块同源");
    assert.deepEqual(top["pool_window"], ev["pool_window"], "池窗口在交接块顶层与证据块同源");
    const liftedView = projectHandoff(top as unknown as PilotHandoff);
    for (const key of ["ledger", "forbidden", "pool_window"] as const) {
      assert.deepEqual(liftedView[key], ev[key], `会话投影把 ${key} 带到顶层`);
    }
    await rt.finish(null);
    const end = events.find((e) => e["type"] === "pilot_end");
    assert.equal(end!["precondition_named"], 1, "all-forbidden also increments the named-precondition count");
    assert.equal("abstains" in end!, false, "precondition naming suppresses abstain counting");
  } finally {
    await rt.closeBrowser();
  }
}

/** 纠正回环：第一次无变化 → retry 选同族替代 → 第二次 changed；本 leg 再 inert 即停。 */
async function scenarioRetryEdge(origin: string): Promise<void> {
  const { rt, events } = await boot({ url: `${origin}/retry.html`, goal: "Zorb details", maxSteps: 8 });
  try {
    const stop = await rt.drive();
    assert.equal(stop, "low_confidence", `retry is consumed; rules-only has no further candidate (got ${String(stop)}, drives=${drivesOf(events).map((d) => `${String(d["target"])}:${String(d["changed"])}`).join(",")}, retries=${rt.ledger.retryCount()})`);
    const drives = drivesOf(events);
    assert.equal(drives.length, 2, "retry itself is not an action; the alternative is the second click");
    assert.equal(drives[0]!["changed"], false, "the first candidate is inert");
    assert.equal(drives[1]!["changed"], true, "retry selects the same-family alternative and changes");
    assert.equal(rt.stepCount, 2, "the budget counts only invoked actions");
    assert.equal(rt.ledger.retryCount(), 1, "the ledger records exactly one retry");
    await rt.finish(null);
    const end = events.find((e) => e["type"] === "pilot_end");
    assert.equal(end!["retries"], 1, "the terminal summary counts the retry");
    const endFile = JSON.parse(fs.readFileSync(path.join(rt.outDir, "pilot-end.json"), "utf-8")) as Record<string, unknown>;
    assert.equal(endFile["retries"], 1, "the summary artifact feeds pilot-stats");
    const traceLines = fs.readFileSync(path.join(rt.outDir, "pilot-trace.jsonl"), "utf-8")
      .trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    const retriedRows = traceLines.filter((r) => r["type"] === "drive" && r["retried"] === true);
    assert.equal(retriedRows.length, 1, "the trace carries an additive retried marker");
    assert.equal(retriedRows.length, end!["retries"], "the retry count matches trace rows");
    const handoff = events.filter((e) => e["type"] === "handoff").pop() as Record<string, unknown> | undefined;
    const evidence = ((handoff?.["handoff"] as Record<string, unknown> | undefined)
      ?.["why_stuck"] as Record<string, unknown> | undefined)?.["evidence"] as Record<string, unknown> | undefined;
    const ledger = (evidence?.["ledger"] ?? []) as Array<Record<string, unknown>>;
    assert.ok(ledger.some((row) => row["last_outcome"] === "no_change"), "the retried target is marked no-change");
  } finally {
    await rt.closeBrowser();
  }
}

/** retry 后替代仍无变化：真场景立即 stuck_inert（不是整 leg 后续都停）。 */
async function scenarioRetryInert(origin: string): Promise<void> {
  const { rt, events } = await boot({ url: `${origin}/retry-inert.html`, goal: "Zorb details", maxSteps: 8 });
  try {
    const stop = await rt.drive();
    assert.equal(stop, "stuck_inert", `the retry return that is still inert stops immediately (got ${String(stop)}, drives=${drivesOf(events).map((d) => `${String(d["target"])}:${String(d["changed"])}`).join(",")}, retries=${rt.ledger.retryCount()})`);
    const drives = drivesOf(events);
    assert.equal(drives.length, 2, "retry itself is not an action");
    assert.equal(drives[0]!["changed"], false);
    assert.equal(drives[1]!["changed"], false);
    assert.equal(rt.ledger.retryCount(), 1);
    await rt.finish(null);
    const end = events.find((e) => e["type"] === "pilot_end");
    assert.equal(end!["retries"], 1);
    const traceLines = fs.readFileSync(path.join(rt.outDir, "pilot-trace.jsonl"), "utf-8")
      .trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(traceLines.filter((r) => r["type"] === "drive" && r["retried"] === true).length, 1);
  } finally {
    await rt.closeBrowser();
  }
}

/** retry 的替代被动作前拒绝：不 commit、不写 retried，后续普通动作不背幽灵计数。 */
async function scenarioRetryCovered(origin: string): Promise<void> {
  const { rt, events } = await boot({ url: `${origin}/retry-covered.html`, goal: "Zorb details", maxSteps: 6 });
  try {
    const stop = await rt.drive();
    assert.notEqual(stop, null, "the covered retry return stops on the normal path");
    assert.equal(rt.ledger.retryCount(), 0, "a rejected retry alternative is not counted");
    await rt.finish(null);
    const end = events.find((e) => e["type"] === "pilot_end")!;
    assert.equal("retries" in end, false, "the terminal summary has no ghost retry");
    const traceFile = path.join(rt.outDir, "pilot-trace.jsonl");
    for (let i = 0; i < 20 && !fs.existsSync(traceFile); i += 1) await new Promise((r) => setTimeout(r, 25));
    const trace = fs.readFileSync(traceFile, "utf-8")
      .trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(trace.filter((r) => r["retried"] === true).length, 0, "no drive row is marked retried");
  } finally {
    await rt.closeBrowser();
  }
}

/** 有效策略只在调用方声明时进摘要；缺省 run 不出现该键。 */
async function scenarioPolicySummary(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/empty.html`, goal: "zerblonix frobnicate", maxSteps: 2,
    policy: { completion: { attest: true }, drift: { audit_every_n: 2 }, budget: { max_steps: 2 } },
  });
  try {
    await rt.drive();
    await rt.finish(null);
    const end = events.find((e) => e["type"] === "pilot_end")!;
    const eff = end["effective_policy"] as Record<string, unknown>;
    assert.equal((eff["completion"] as Record<string, unknown>)["attest"], true);
    assert.equal((eff["drift"] as Record<string, unknown>)["audit_every_n"], 2);
    assert.equal(end["max_steps"], 2, "effective budget.max_steps actually tightens the run budget");
  } finally {
    await rt.closeBrowser();
  }
}

/** 终点见证：信号成立后停在 consult；reject 不终态，approve 才落 verified。 */
async function scenarioAttestConsult(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/home.html`, goal: "Open detail", maxSteps: 1, hosts: [new URL(origin).hostname],
    finalSignal: { css_exists: "#detail-link" }, policy: { completion: { attest: true } },
  });
  try {
    assert.equal(await rt.drive(), PILOT_AWAIT_ATTEST, "signal held waits for attest, not terminal");
    assert.equal(rt.stopCode, null, "consult does not write a stop code");
    const consult = rt.attestConsult!;
    assert.ok(consult !== null && consult.kind === "attest");
    const page = await rt.page();
    await page.goto(`http://localhost:${new URL(origin).port}/home.html`);
    assert.equal(await rt.handleLine(JSON.stringify({ cmd: "answer", consult_id: consult.id, answer: "approve" })), "stay", "off-envelope approve outcome");
    assert.equal(rt.stopCode, null, "an off-envelope page cannot be approved");
    await page.goto(`${origin}/home.html`);
    const before = rt.stepCount;
    assert.equal(await rt.drive(), PILOT_AWAIT_ATTEST, "re-entering drive during consult does not keep driving");
    assert.equal(rt.stepCount, before, "consult re-entry does not consume a step");
    consult.deadline_ms = Date.now() - 1;
    assert.equal(await rt.handleLine(JSON.stringify({ cmd: "answer", consult_id: consult.id, answer: "approve" })), "stay");
    assert.equal(rt.stopCode, null, "an expired consult does not become verified");
    consult.deadline_ms = Date.now() + 30_000;
    assert.equal(await rt.handleLine(JSON.stringify({ cmd: "finish" })), "stay", "finish cannot bypass the open consult");
    assert.equal(await rt.handleLine(JSON.stringify({ cmd: "resume" })), "stay", "resume cannot bypass the open consult");
    const signal = rt.opts.finalSignal;
    rt.opts.finalSignal = { css_exists: "#not-there" };
    assert.equal(await rt.handleLine(JSON.stringify({ cmd: "answer", consult_id: consult.id, answer: "approve" })), "stay");
    assert.equal(rt.stopCode, null, "a stale signal does not become verified");
    rt.opts.finalSignal = signal;
    assert.equal(await rt.handleLine(JSON.stringify({ cmd: "answer", consult_id: consult.id, answer: "reject" })), "stay");
    assert.equal(rt.stopCode, null, "reject leaves the run open, not verified");
    assert.equal(await rt.handleLine(JSON.stringify({ cmd: "answer", consult_id: consult.id, answer: "approve" })), "stay");
    assert.equal(rt.stopCode, null, "reject cannot be flipped by a later approve");
    // ① redirect = 换语境：段级完成声明作废 → 裸 finish 没有可复用的声明信号，只能回 config_error。
    assert.equal(await rt.handleLine(JSON.stringify({ cmd: "redirect", goal: "Open detail" })), "drive");
    assert.equal(await rt.handleLine(JSON.stringify({ cmd: "finish" })), "stay");
    const refusal = events.filter((e) => e["type"] === "command_result").at(-1)!;
    assert.equal(refusal["ok"], false, "finish without a signal is a single-line failure");
    assert.equal(refusal["code"], "config_error",
      "finish needs a signal: the redirect voided the predeclared one (the caller must re-declare)");
    // ② 再驾驶一轮：没有可判的声明信号 → 不开 attest consult（否则就是拿旧语境的信号裁决新语境）。
    assert.notEqual(await rt.drive(), PILOT_AWAIT_ATTEST, "a voided declaration opens no attest consult");
    assert.equal(rt.attestConsult, null, "no attest consult without a declared signal");
    await rt.finish(null);
    const end = events.find((e) => e["type"] === "pilot_end")!;
    assert.equal(end["verified"], false, "a voided declaration cannot finish the run verified");
  } finally {
    await rt.closeBrowser();
  }
  // ③ attest 覆盖保留：重新声明（公开面 = 新 run 的预声明信号）后 await_attest → approve → verified。
  const second = await boot({
    url: `${origin}/home.html`, goal: "Open detail", maxSteps: 1, hosts: [new URL(origin).hostname],
    finalSignal: { css_exists: "#detail-link" }, policy: { completion: { attest: true } },
  });
  try {
    assert.equal(await second.rt.drive(), PILOT_AWAIT_ATTEST, "a declared signal opens the attest consult");
    const consult2 = second.rt.attestConsult!;
    assert.equal(
      await second.rt.handleLine(JSON.stringify({ cmd: "answer", consult_id: consult2.id, answer: "approve" })),
      "close");
    assert.equal(second.rt.stopCode, "final_signal_held");
    await second.rt.finish(null);
    const end2 = second.events.find((e) => e["type"] === "pilot_end")!;
    assert.equal(end2["verified"], true, "approve keeps the predeclared proof and finishes verified");
  } finally {
    await second.rt.closeBrowser();
  }
}

/** 声明式意图：4.6 只有 4.5 = violated；缺 currency = undecidable；无声明不出现键。 */
async function scenarioIntentFacts(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/intent.html`, goal: "Open detail", maxSteps: 1,
    finalSignal: { css_exists: "#detail-link" },
    intent: { constraints: [
      { key: "rating", op: "gt", value: 4.6, probe: { selector: "#rating-options", parse: "number_max" } },
      { key: "price", op: "lte", value: 200, currency: "CNY",
        probe: { selector: "#price-options", parse: "number_max", currency: "SGD" } },
      { key: "missing", op: "gt", value: 1, probe: { selector: "#not-there" } },
      { key: "price_sgd", op: "lte", value: 200, currency: "SGD",
        probe: { selector: "#price-options", parse: "number_max", currency: "SGD" } },
      { key: "text_op", op: "gt", value: 1, probe: { selector: "#price-options", parse: "text" } },
    ] },
  });
  try {
    await rt.drive();
    await rt.finish(null);
    const end = events.find((e) => e["type"] === "pilot_end")!;
    const intent = end["intent"] as Record<string, unknown>;
    assert.equal(intent["status"], "violated");
    const rows = intent["constraints"] as Array<Record<string, unknown>>;
    assert.equal(rows.find((r) => r["key"] === "rating")?.["status"], "violated");
    assert.equal(rows.find((r) => r["key"] === "price")?.["status"], "undecidable");
    assert.equal(rows.find((r) => r["key"] === "missing")?.["status"], "undecidable");
    assert.equal(rows.find((r) => r["key"] === "price_sgd")?.["status"], "enforced",
      "a no-space range 1-100 parses as 100, not -100");
    assert.equal(rows.find((r) => r["key"] === "text_op")?.["status"], "undecidable",
      "unsupported op/parse is undecidable, not violated");
  } finally {
    await rt.closeBrowser();
  }
  const plain = await boot({ url: `${origin}/intent.html`, goal: "Open detail", maxSteps: 1,
    finalSignal: { css_exists: "#detail-link" } });
  try {
    await plain.rt.drive();
    await plain.rt.finish(null);
    assert.equal("intent" in plain.events.find((e) => e["type"] === "pilot_end")!, false,
      "no declaration = no intent key");
    const worst = projectPilotIntent({ status: "violated", constraints: Array.from({ length: 8 }, (_, i) => ({
      key: `键${i}`, status: "violated", requested: "请".repeat(500), observed: "答".repeat(500),
    })) })!;
    assert.ok(Buffer.byteLength(JSON.stringify(worst), "utf8") <= 600,
      "intent projection has a UTF-8 byte budget (CJK worst case)");
  } finally {
    await plain.rt.closeBrowser();
  }
}

/** 池空 = 引擎可核对的 no-valid-target；precondition_named 不出现。 */
async function scenarioAbstainNoTarget(origin: string): Promise<void> {
  const { rt, events } = await boot({ url: `${origin}/empty.html`, goal: "zerblonix frobnicate", maxSteps: 2 });
  try {
    const stop = await rt.drive();
    assert.equal(stop, "low_confidence", "an empty pool stops honestly");
    const block = lastHandoff(events);
    assert.equal(block["abstain_reason"], "no-valid-target");
    assert.deepEqual(block["unblock_actions"], [{ cmd: "finish", args: {} }],
      "an abstain without a named precondition offers finish (declare a final_signal, then finish)");
    assert.equal(block["low_confidence_kind"], "observation-empty",
      "the low-confidence context and the engine abstain reason coexist");
    assert.equal("precondition_named" in block, false, "no precondition is named when the pool is empty");
    const summary = String((block["why_stuck"] as Record<string, unknown>)["summary"]);
    assert.ok(summary.includes("先查抽取/等渲染") && summary.includes("不要调题面"),
      `an empty pool keeps the existing observation-empty direction (got ${summary})`);
    const hints = block["what_would_unblock"] as string[];
    assert.equal(hints.join(" ").includes("细化题面"), false,
      "an empty pool is not a wording problem: no refine-the-goal hint");
    const view = projectHandoff(block as unknown as PilotHandoff);
    assert.equal(view["abstain_reason"], "no-valid-target", "the session projection keeps the abstain reason");
    assert.deepEqual(view["unblock_actions"], [{ cmd: "finish", args: {} }],
      "the session projection keeps the finish action (no invented args key)");
    await rt.finish(null);
    const end = events.find((e) => e["type"] === "pilot_end");
    assert.equal(end!["abstains"], 1, "the terminal summary counts the abstain");
    assert.equal("retries" in end!, false, "no retry happened");
    assert.equal("effective_policy" in end!, false, "no policy declaration leaves the old summary shape");
  } finally {
    await rt.closeBrowser();
  }
}

async function scenarioNestedFold(origin: string): Promise<void> {
  const { rt } = await boot({
    url: `${origin}/nested-card.html`, goal: "zerblonix frobnicate",
    finalSignal: { css_exists: "#detail" }, maxSteps: 4,
  });
  try {
    const stop = await rt.drive();
    assert.notEqual(stop, null, "the run stops before the resume (its code is not this scenario's subject)");
    const outcome = await rt.handleLine('{"cmd":"resume","hint":"确认"}');
    assert.equal(outcome, "drive");
    const stop2 = await rt.drive();
    assert.equal(stop2, "final_signal_held", "nested same-label candidates fold to the descendant and arrive");
  } finally {
    await rt.closeBrowser();
  }
}

async function scenarioAmbiguous(origin: string): Promise<void> {
  const { rt } = await boot({
    url: `${origin}/home.html`, goal: "Same label",
    finalSignal: { css_exists: "#detail" }, maxSteps: 6,
  });
  try {
    await rt.drive();   // 首轮停因随规则档行为（命中歧义或低置信），不做口径假设
    const outcome = await rt.handleLine('{"cmd":"resume","hint":"Same label"}');
    assert.equal(outcome, "drive");
    const stop2 = await rt.drive();
    assert.equal(stop2, "target_ambiguous", "a same-label hint must stop on ambiguity, not guess");
    const narrowed = await rt.handleLine('{"cmd":"resume","hint":"#detail-link"}');
    assert.equal(narrowed, "drive");
    const stop3 = await rt.drive();
    assert.equal(stop3, "final_signal_held", "narrowed hint arrives");
  } finally {
    await rt.closeBrowser();
  }
}

/** §3.2② budget_exceeded：预算用尽如实停，终态摘要不丢停因（P2-1 面）。 */
async function scenarioBudget(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/home.html`, goal: "Dead end", maxSteps: 1,
  });
  try {
    const stop = await rt.drive();
    assert.equal(stop, "budget_exceeded", "one step of budget, one honest handoff");
    const handoff = events.find((e) => e["type"] === "handoff");
    assert.ok(handoff !== undefined, "handoff projected before waiting");
    const block = handoff!["handoff"] as Record<string, unknown>;
    assert.equal(block["final_signal"], null, "no declared completion signal = an explicit unverified end-state fact");
    assert.equal("weak_picks" in block, false, "no sub-floor model vote = no weak_picks key (old handoff shape)");
    assert.deepEqual(stopFactKeysOf(block), [], "budget_exceeded owns none of the stop-specific facts");
    assert.deepEqual(Object.keys(projectHandoff(block as unknown as PilotHandoff)), [
      "stop_code", "step_id", "goal_digest", "why_stuck", "what_would_unblock", "evidence_refs", "url", "final_signal",
      "ledger", "forbidden", "pool_window",
    ], "the budget_exceeded projection keeps its pre-existing keys and appends the lifted site facts");
    // 预算用尽 = 终态：续驾驶指令（resume/redirect）一律结构化拒绝，不再重试。
    const refused = await rt.handleLine('{"cmd":"resume","hint":"#detail-link"}');
    assert.equal(refused, "stay", "budget_exhausted is terminal: resume is refused");
    const rejected = events.filter((e) => e["type"] === "command_result" && e["code"] === "budget_exhausted");
    assert.equal(rejected.length, 1, "the refusal is a structured command_result");
    assert.equal(await rt.drive(), "budget_exceeded", "driving stays terminal after the budget");
    await rt.finish(null);
    const end = events.find((e) => e["type"] === "pilot_end");
    assert.ok(end !== undefined);
    assert.equal(end!["stop_code"], "budget_exceeded", "terminal summary keeps the stop cause");
    assert.equal(end!["ok"], false);
    assert.equal(end!["verified"], false, "a budget stop is never verified");
    assert.equal(end!["proof"], "none", "no completion evidence at the budget boundary");
  } finally {
    await rt.closeBrowser();
  }
}

/**
 * §3.2②b `continue`：预算停不是终态——继续追加预算并接上同一驾驶段（状态/账本/证据连续），
 * 再次用满 = 第二次交接；`pilot_end` 仍不因"继续过"而变成完成。
 */
async function scenarioBudgetContinue(origin: string): Promise<void> {
  const { rt, events } = await boot({ url: `${origin}/home.html`, goal: "Dead end", maxSteps: 1 });
  try {
    assert.equal(await rt.drive(), "budget_exceeded", "first budget stop");
    const cont = await rt.handleLine('{"cmd":"continue","extend_steps":1}');
    assert.equal(cont, "drive", "continue resumes the same driving loop");
    assert.equal(rt.maxSteps, 2, "the budget is the initial grant plus the extension");
    assert.equal(rt.stopCode, null, "the budget stop is cleared: the run is driving again");
    const again = await rt.drive();
    assert.notEqual(again, "budget_exhausted", "continue is not refused: the driving loop really ran again");
    const granted = events.filter((e) => e["type"] === "command_result" && e["continued"] === true);
    assert.equal(granted.length, 1, "the grant is acknowledged in the trace");
    assert.equal(granted[0]!["max_steps"], 2, "the acknowledgement reports the granted budget");
    const blocks = events.filter((e) => e["type"] === "handoff").map((e) => e["handoff"] as Record<string, unknown>);
    assert.ok(blocks.length >= 1, "the second segment stops through a handoff, never silently");
    const commands = events.filter((e) => e["type"] === "command" && e["command"] === "continue");
    assert.equal(commands.length, 0, "grant rows live in the pilot trace, not in the projected event stream");
    await rt.finish(null);
    const end = events.find((e) => e["type"] === "pilot_end");
    assert.equal(end!["ok"], false, "continuing never turns a budget stop into completion");
    assert.equal(end!["verified"], false);
    assert.equal(end!["max_steps"], 2, "the end summary reports the total granted budget");
  } finally {
    await rt.closeBrowser();
  }
}

/** §3.2②c `continue` 守卫：只在预算停因可用；显式步数越界/超上限一律结构化拒绝（不 clamp）。 */
async function scenarioContinueGuards(origin: string): Promise<void> {
  const { rt, events } = await boot({ url: `${origin}/home.html`, goal: "Dead end", maxSteps: 1 });
  try {
    const before = await rt.handleLine('{"cmd":"continue"}');
    assert.equal(before, "stay", "continue without a budget stop is refused");
    const codes = (): string[] => events.filter((e) => e["type"] === "command_result" && e["ok"] === false).map((e) => String(e["code"]));
    assert.ok(codes().includes("config_error"), "a misplaced continue is a config error");
    assert.equal(await rt.drive(), "budget_exceeded");
    for (const bad of ["0", "-1", "1.5", "201"]) {
      const out = await rt.handleLine(`{"cmd":"continue","extend_steps":${bad}}`);
      assert.equal(out, "stay", `extend_steps=${bad} must be refused, not clamped`);
    }
    assert.ok(codes().filter((c) => c === "config_error").length >= 5, "every bad extension is a config error");
    // 上限：把已授予预算抬到天花板附近，再要一次就越界。
    (rt as unknown as { maxSteps: number }).maxSteps = 390;
    const ceiling = await rt.handleLine('{"cmd":"continue","extend_steps":32}');
    assert.equal(ceiling, "stay", "the total ceiling refuses the grant");
    assert.ok(codes().includes("budget_ceiling"), "the ceiling has its own code");
  } finally {
    await rt.closeBrowser();
  }
}


/** §3.2②d 到站停因归因：声明式到站的停因仍归 `low_confidence`，弃权原因用专属值（不判完成）。 */
async function scenarioArrivalAttribution(_origin: string): Promise<void> {
  assert.equal(abstainReasonName({
    stop: "low_confidence", observation: undefined, modelAbstained: false,
    hasPrecondition: false, arrivalSuspected: true,
  }), "arrival-suspected", "交接归因用专属原因");
}


/**
 * 路线准入的运行时臂（事故几何：目标词命中跨源登录入口）。
 *
 * 纯函数臂在 `verify:route-class`；这里只钉运行时顺序——候选级过滤发生在规则档**命中之前**，
 * 所以同一页的同站目标仍被零票命中，而跨源登录入口既不被规则档点、也不被"先点再否决"。
 */
async function scenarioRouteCrossOrigin(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/wall-link.html`, goal: "Open the example dashboard", maxSteps: 3,
  });
  try {
    const stop = await rt.drive();
    // 规则档准入后池内无合格候选 ⇒ 走模型面；本 lane 决策源不可达 ⇒ 如实 no_model_runtime。
    assert.equal(stop, "no_model_runtime", "the polluted anchor must not be executable by the rule tier");
    assert.equal(drivesOf(events).length, 0, "zero driving steps: the cross-origin login anchor was never clicked");
  } finally {
    await rt.closeBrowser();
  }
}

async function scenarioRouteSameSiteKept(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/wall-mixed.html`, goal: "Open the example dashboard", finalSignal: { css_exists: "#detail" },
    maxSteps: 4,
  });
  try {
    const stop = await rt.drive();
    assert.equal(stop, "final_signal_held", "the same-site target stays rule-eligible");
    const drives = drivesOf(events);
    assert.equal(drives.length, 1, "one driving step");
    assert.equal(drives[0]["picked_by"], "rule", "zero-model rule pick");
    assert.ok(String(drives[0]["target"]).includes("Example detail"), "the same-site link is the one picked");
    assert.equal(drives[0]["route_kind"], "on-route", "per-step route class is recorded");
    assert.equal(drives[0]["pick_authority"], "rule", "pick authority is distinct from picked_by");
  } finally {
    await rt.closeBrowser();
  }
}

/** 页面级账号墙：已站在登录页（同 host）且未声明授权 ⇒ 0 步、0 票、停在墙前。 */
async function scenarioWallPageStop(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/login.html`, goal: "Open the dashboard", maxSteps: 3,
  });
  try {
    const stop = await rt.drive();
    assert.equal(stop, "off_task_page", "a login page is not driven by default");
    assert.equal(drivesOf(events).length, 0, "no action is attempted on the wall");
    const handoff = lastHandoff(events);
    assert.equal(handoff["stop_reason"], "account_wall_after", "derived stop reason names the wall");
    assert.equal(handoff["route_kind"], "account-wall", "route class is surfaced at the top level");
    assert.equal("blocked_before_action" in handoff, false, "nothing was blocked before an action here");
    const hints = (handoff["what_would_unblock"] as string[]).join(" ");
    assert.ok(hints.includes("--allow-login-wall"), "unblock names the reachable authorization switch");
    assert.equal(hints.includes("drive.policy"), false,
      "unblock must not point at the caller-level key (the contract rejects it)");
    assert.equal(hints.includes("--expect-url"), false, "a wall stop must not blame --expect-url");
  } finally {
    await rt.closeBrowser();
  }
}

/** 授权后不拦：声明 allow_login_wall 即恢复普通驾驶（本 lane 停在决策源，而不是停在墙前）。 */
async function scenarioWallAllowed(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/login.html`, goal: "Open the dashboard", maxSteps: 3,
    appPolicy: { account: { allow_login_wall: true } },
  });
  try {
    const stop = await rt.drive();
    assert.notEqual(stop, "off_task_page", "the declared wall is drivable");
    const handoff = lastHandoffOrEmpty(events);
    assert.notEqual(handoff["stop_reason"], "account_wall_after", "no wall stop after the declaration");
  } finally {
    await rt.closeBrowser();
  }
}

/**
 * 动作前登录墙咨询（`consult.login_wall:"ask"`）：off 与今天逐字节相同；ask 时先 consult，
 * approve 后按 esig 重定位同一元素再执行（history 带 `wall_approved` + `route_kind:"account-wall"`），
 * reject/超时落原停因、零动作；每段上限 4 次；`allow_login_wall=true` 时永不问（allow 优先）。
 */
async function scenarioLoginWallConsultOff(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/wall-gate.html`, goal: "Enter the customer console", maxSteps: 3,
  }, DECISION_ORIGIN);
  try {
    const stop = await rt.drive();
    assert.equal(stop, "off_task_page", "off（缺省）仍是既有墙前停");
    assert.equal(drivesOf(events).length, 0, "zero driving steps");
    assert.equal(lastHandoff(events)["stop_reason"], "account_wall_before");
    assert.equal(rt.pendingConsult, null, "off 不产生 consult");
  } finally {
    await rt.closeBrowser();
  }
}

async function scenarioLoginWallConsultApprove(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/wall-gate.html`, goal: "Enter the customer console", maxSteps: 3,
    appPolicy: { consult: { login_wall: "ask" } },
  }, DECISION_ORIGIN);
  try {
    const stop = await rt.drive();
    assert.equal(stop, "await_consult", "ask 时先挂起等批准");
    const consult = rt.pendingConsult;
    assert.ok(consult !== null);
    assert.equal(consult.kind, "login_wall");
    assert.deepEqual([...consult.answer_set], ["approve", "reject"]);
    assert.equal(rt.stepCount, 0, "consult 不耗驾驶步");
    assert.equal(await rt.answerConsult("approve"), "approved");
    const stop2 = await rt.drive();
    assert.equal(rt.stepCount, 1, "批准后那一步正常计 1");
    const drives = drivesOf(events);
    assert.equal(drives.length, 1);
    assert.equal(drives[0]["route_kind"], "account-wall", "执行的是墙候选");
    assert.equal(drives[0]["wall_approved"], true, "history/event 带 wall_approved");
    assert.equal(stop2, "off_task_page", "点进登录页后按页面级墙停（account_wall_after）");
  } finally {
    await rt.closeBrowser();
  }
}

async function scenarioLoginWallConsultStaleTarget(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/wall-gate.html`, goal: "Enter the customer console", maxSteps: 3,
    appPolicy: { consult: { login_wall: "ask" } },
  }, DECISION_ORIGIN);
  try {
    assert.equal(await rt.drive(), "await_consult");
    // 批准前换页：原元素签名在新池里不存在 → 只能如实 low_confidence，绝不误点别的候选。
    await (await rt.page()).goto(`${origin}/home.html`);
    assert.equal(await rt.answerConsult("approve"), "approved");
    const stop = await rt.drive();
    assert.equal(stop, "low_confidence", "esig 失效 = low_confidence（不误点）");
    assert.equal(rt.stepCount, 0, "零动作");
    assert.equal(drivesOf(events).length, 0);
  } finally {
    await rt.closeBrowser();
  }
}

async function scenarioLoginWallConsultReject(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/wall-gate.html`, goal: "Enter the customer console", maxSteps: 3,
    appPolicy: { consult: { login_wall: "ask" } },
  }, DECISION_ORIGIN);
  try {
    assert.equal(await rt.drive(), "await_consult");
    assert.equal(await rt.answerConsult("reject"), "rejected");
    assert.equal(rt.stepCount, 0, "reject 零动作、steps 不变");
    assert.equal(rt.stopCode, "off_task_page");
    assert.equal(lastHandoff(events)["stop_reason"], "account_wall_before", "落原停因");
  } finally {
    await rt.closeBrowser();
  }
}

async function scenarioLoginWallConsultExpiry(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/wall-gate.html`, goal: "Enter the customer console", maxSteps: 3,
    appPolicy: { consult: { login_wall: "ask" } },
  }, DECISION_ORIGIN);
  try {
    assert.equal(await rt.drive(), "await_consult");
    const realNow = Date.now;
    Date.now = () => realNow() + 121_000;
    try {
      assert.equal(await rt.answerConsult("approve"), "expired", "过期不挂住");
    } finally { Date.now = realNow; }
    assert.equal(rt.stepCount, 0);
    assert.equal(rt.stopCode, "off_task_page");
    assert.equal(lastHandoff(events)["stop_reason"], "account_wall_before");
  } finally {
    await rt.closeBrowser();
  }
}

async function scenarioLoginWallConsultCap(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/wall-gate.html`, goal: "Enter the customer console", maxSteps: 3,
    appPolicy: { consult: { login_wall: "ask" } },
  }, DECISION_ORIGIN);
  try {
    // 每段上限 4：白盒把本段计数推到 4，第 5 次墙票必须直接落停因、不再问。
    (rt as unknown as { consultCounts: Map<string, number> }).consultCounts.set("login_wall", 4);
    const stop = await rt.drive();
    assert.equal(stop, "off_task_page", "第 5 次直接落停因");
    assert.equal(rt.pendingConsult, null, "不再打开 consult");
    assert.equal(drivesOf(events).length, 0);
    assert.equal(lastHandoff(events)["stop_reason"], "account_wall_before");
  } finally {
    await rt.closeBrowser();
  }
}

async function scenarioLoginWallConsultAllowWins(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/wall-gate.html`, goal: "Enter the customer console", maxSteps: 3,
    appPolicy: { account: { allow_login_wall: true }, consult: { login_wall: "ask" } },
  }, DECISION_ORIGIN);
  try {
    await rt.drive();
    assert.equal(rt.pendingConsult, null, "allow 优先：永不问");
    assert.equal(rt.stepCount, 1, "墙候选被直接执行");
    assert.equal(drivesOf(events)[0]?.["wall_approved"], undefined, "直接执行不是「批准后执行」");
  } finally {
    await rt.closeBrowser();
  }
}

/** 声明式到站：expect_arrival 命中即停（规则档 1 步、0 模型票），完成仍只认信号。 */
async function scenarioExpectArrival(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/home.html`, goal: "Open the detail page", maxSteps: 4,
    expectArrival: "/detail.html",
  });
  try {
    const stop = await rt.drive();
    assert.equal(stop, "low_confidence", "arrival stops without inventing a completion");
    const drives = drivesOf(events);
    assert.equal(drives.length, 1, "exactly one action before arrival");
    const handoff = lastHandoff(events);
    assert.equal(handoff["abstain_reason"], "arrival-suspected", "attribution names the arrival");
    assert.deepEqual(handoff["unblock_actions"], [{ cmd: "finish", args: {} }],
      "an arrival stop offers finish: the goal is likely reached, completion still only follows the signal");
    const hints = (handoff["what_would_unblock"] as string[]).join(" ");
    assert.ok(hints.includes("--final-signal"), "unblock gives the copyable completion signal");
    assert.equal(hints.includes("调题面"), false, "arrival is not a wording problem");
    const summary = String((handoff["why_stuck"] as Record<string, unknown>)["summary"]);
    assert.ok(summary.includes("已到站"), "the summary names the arrival: " + summary);
    assert.equal(summary.includes("该调题面或换问法"), false, "arrival is not a wording problem: " + summary);
    assert.equal(summary.includes("先查抽取"), false, "an arrived empty pool is expected, not a probe defect");
  } finally {
    await rt.closeBrowser();
  }
}

/**
 * §3.2③ 危险动作：default-deny 拒绝且不可越过——点击被拒（无导航）、连续拒 = inert 停，
 * 兜底指令闭集里不存在 confirm（未知指令 = 单行失败）。
 */
async function scenarioDangerous(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/home.html`, goal: "删除全部数据", maxSteps: 6,
  });
  try {
    const stop = await rt.drive();
    const drives = drivesOf(events);
    assert.ok(drives.length >= 1, "the risky target was attempted");
    assert.ok(drives.every((d) => String(d["url"]).includes("home.html")), "no navigation: the deny held");
    assert.ok(drives.every((d) => d["ok"] !== true), "every risky click was refused");
    assert.equal(stop, "stuck_inert", "repeated refusals end in the honest inert stop");
    // 闭集里没有 confirm：Agent 无指令可越过 default-deny（未知指令 = 单行失败继续等）。
    const outcome = await rt.handleLine('{"cmd":"confirm","target":"删除全部数据"}');
    assert.equal(outcome, "stay", "no confirm command exists in the closed set");
    const rejected = events.filter((e) => e["type"] === "error");
    assert.ok(rejected.length >= 1, "the unknown command got a structured rejection");
    const block = lastHandoff(events);
    const refused = block["policy_refused"] as Record<string, unknown> | undefined;
    assert.ok(refused !== undefined, "a denied destructive action is named at the handoff top level");
    assert.equal(refused!["effective"], "denied");
    assert.ok(String(refused!["requested"]).includes("删除"), "the requested action is the real drive target");
    assert.ok(String(refused!["key"]).length > 0, "the matched policy key is recorded");
    await rt.finish(null);
    const traceRows = fs.readFileSync(path.join(rt.outDir, "pilot-trace.jsonl"), "utf-8")
      .trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    const deniedRow = traceRows.find((r) => {
      const action = r["action"] as Record<string, unknown> | undefined;
      return r["type"] === "drive" && action?.["code"] === "risk_declined";
    });
    assert.ok(deniedRow !== undefined, "the drive row carries code:risk_declined (joinable with policy_refused)");
    const recorded = deniedRow!["action"] as Record<string, unknown>;
    assert.equal(refused!["requested"], `${recorded["op"]} ${recorded["target"]}`,
      "policy_refused.requested joins the drive row exactly on short labels");
    const resumed = await rt.handleLine('{"cmd":"resume","hint":"#dead"}');
    assert.equal(resumed, "drive", "the denied handoff can be resumed");
    await rt.drive();
    assert.equal("policy_refused" in lastHandoff(events), false,
      "a later stop does not reuse the previous segment's policy refusal");
  } finally {
    await rt.closeBrowser();
  }
}

/** app 层 waiver 放行一次危险动作，trace 带 waiver_used，policy_refused 不出现。 */
async function scenarioDangerousWaiver(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/home.html`, goal: "删除全部数据", maxSteps: 2,
    appPolicy: {
      risk: {
        destructive: "waiver",
        waivers: [{ pattern: "删除", scope: "127.0.0.1", expires: "2099-01-01T00:00:00Z", max_uses: 1 }],
      },
    },
  });
  try {
    await rt.drive();
    const drives = drivesOf(events);
    const allowed = drives.find((d) => d["waiver_used"] !== undefined);
    assert.ok(allowed !== undefined, "the waiver-approved action ran and carried waiver_used");
    assert.equal(allowed!["ok"], true, "the action was not refused by default-deny");
    const used = allowed!["waiver_used"] as Record<string, unknown>;
    assert.equal(used["expires"], "2099-01-01T00:00:00Z");
    assert.equal(used["destructive_key"], "删除");
    assert.equal(used["scope"], "127.0.0.1");
    assert.equal("policy_refused" in lastHandoffOrEmpty(events), false,
      "a waived action does not produce policy_refused");
    await rt.finish(null);
    const trace = fs.readFileSync(path.join(rt.outDir, "pilot-trace.jsonl"), "utf-8");
    assert.ok(trace.includes('"waiver_used"'), "the trace carries the waiver evidence");
  } finally {
    await rt.closeBrowser();
  }
}

/** 未预期异常不再是无语义的 stuck_inert：原文进交接 evidence 的 internal_error。 */
async function scenarioInternalError(origin: string): Promise<void> {
  const { rt, events } = await boot({ url: `${origin}/home.html`, goal: "Dead end", maxSteps: 2 });
  try {
    (rt as unknown as { driveOnce: () => Promise<unknown> }).driveOnce = async () => {
      throw new Error("lane internal boom");
    };
    const stop = await rt.drive();
    assert.equal(stop, "stuck_inert", "an unexpected exception still stops inert");
    const block = lastHandoff(events);
    const evidence = (block["why_stuck"] as Record<string, unknown>)["evidence"] as Record<string, unknown>;
    assert.equal(evidence["internal_error"], "lane internal boom", "the original error is preserved in handoff evidence");
    assert.equal("internal_error" in block, false, "the raw error stays evidence-only, not a top-level fact");
  } finally {
    await rt.closeBrowser();
  }
}

/**
 * §3.2⑤ 决策源不可达：首次咨询失败如实 low_confidence（failed_asks 记账 + 降级），
 * 复驶后 ready 判死面 → no_model_runtime 如实停，不假装驾驶。
 */
async function scenarioNoModel(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/home.html`, goal: "zerblonix frobnicate", maxSteps: 4,
  });
  try {
    const stop = await rt.drive();
    // 决策源降级**当轮**就如实报 no_model_runtime——"模型不在位"不能伪装成"模型没把握"。
    assert.equal(stop, "no_model_runtime", "an unreachable decision source stops as no_model_runtime at once");
    const outcome = await rt.handleLine('{"cmd":"resume"}');
    assert.equal(outcome, "drive");
    const stop2 = await rt.drive();
    assert.equal(stop2, "no_model_runtime", "the degraded face must report no model, not fake driving");
    const handoffs = events.filter((e) => e["type"] === "handoff");
    assert.ok(handoffs.length >= 2, "both stops projected handoffs");
    const last = handoffs[handoffs.length - 1] as Record<string, unknown>;
    const block = (last["handoff"] as Record<string, unknown>)["what_would_unblock"] as string[];
    assert.ok(block.some((w) => w.includes("amber doctor") || w.includes("hint")), "unblock hints point at the real cause");
    await rt.finish(null);
    const end = events.find((e) => e["type"] === "pilot_end");
    assert.ok(end !== undefined);
    assert.equal(end!["stop_code"], "no_model_runtime");
  } finally {
    await rt.closeBrowser();
  }
}

/* ------------------------------------------------------------------ main */

/** 驾驶上文（floor 根因实验的前提）：步史必须是"已执行 + outcome"，当前页/期望页可读，
 *  frame 排除是第一条解锁建议。 */
async function scenarioContextText(_origin: string): Promise<void> {
  const plain = drivingGoalText("打开详情", [], "https://a.test/list", "");
  assert.equal(plain, "打开详情 | 当前页: https://a.test/list");
  const text = drivingGoalText("打开详情", [
    { target: "Filter", ok: true, changed: false },
    { target: "Row", ok: true, changed: true },
    { target: "Boom", ok: false, changed: false },
  ], "https://a.test/list", "/list");
  assert.ok(text.includes("期望页: /list"), "expected page joins the driving question");
  assert.ok(text.includes("1.Filter[no_change]"), "a no-op click must not read as progress");
  assert.ok(text.includes("2.Row[changed]"), "changed outcome is recorded");
  assert.ok(text.includes("3.Boom[failed]"), "failed outcome is recorded");
  assert.ok(text.includes("已执行:"), "wording is executed, not completed");
  // 题面去重：连续复读压成 ×N；当前页 = 期望页只写一次。
  const folded = drivingGoalText("打开详情", [
    { target: "Filter", ok: true, changed: false },
    { target: "Filter", ok: true, changed: false },
    { target: "Row", ok: true, changed: true },
  ], "", "");
  assert.ok(folded.includes("1.Filter[no_change] ×2"), folded);
  assert.ok(folded.includes("2.Row[changed]"), folded);
  const sameUrl = drivingGoalText("打开详情", [], "https://a.test/x", "https://a.test/x");
  assert.ok(sameUrl.includes("当前页(=期望页)"), sameUrl);
  assert.ok(!sameUrl.includes("期望页: https"), "同一 URL 不重复渲染");
  const hints = unblockHintsFor("low_confidence", { framesExcluded: ["https://ogs.google.com"] });
  assert.ok(hints.length <= 3 && hints[0]!.includes("https://ogs.google.com"), "frame exclusion is the first unblock hint");
  const budgetHints = unblockHintsFor("budget_exceeded", { framesExcluded: ["https://ogs.google.com"] });
  assert.ok(!budgetHints[0]!.includes("iframe"), "a budget terminal must not lead with a frame hint (it misleads)");
  // 模型显式弃权的 unblock 按池构成分流：
  //   - 池里有可用候选（model-unsure：无到站证据）：第一条给可核对的双分支——先看 top-k/池里
  //     有没有目标：在 → 题面不可达，resume{goal} 细化题面（补背景/补目标/补前置条件）；
  //     不在 → 目标不在当前页：换入口/换页面/换会话（headless 受限视图可 open{headful:true} 重开）。
  //     保留"若其实已达成→声明 final_signal 后 finish"的安全网；不出现"不是把目标换个说法"
  //     （池没问题、措辞/背景才是缺口），也不退化成"换更具体的总目标"。
  const unreachableHints = unblockHintsFor("low_confidence", {
    modelAbstained: true, lowConfidenceKind: "model-unsure",
  });
  assert.equal(unreachableHints.length, 2,
    `弃权双分支 + 达成安全网共 2 条（≤3 条纪律；got ${unreachableHints.length}）`);
  const branchHint = unreachableHints[0]!;
  const [inPool = "", notInPool = ""] = branchHint.split("；不在 → ");
  assert.ok(branchHint.includes("先看 top-k/池里有没有目标本身"),
    `弃权第一条先让调用方核对目标在不在 top-k/池里（got ${branchHint}）`);
  assert.ok(inPool.includes("在 → 题面不可达") && inPool.includes("resume{goal}")
    && inPool.includes("细化题面") && inPool.includes("补背景")
    && inPool.includes("补目标") && inPool.includes("补前置条件")
    && inPool.includes("步史与账本保留"),
    `在池里的分支指向 resume{goal} 细化题面（got ${inPool}）`);
  assert.equal(branchHint.includes("该调题面或换问法"), false,
    `弃权方向给可核对的双分支，不把"该调题面或换问法"当唯一断言（got ${branchHint}）`);
  assert.ok(branchHint.includes("不在 → 目标不在当前页")
    && notInPool.includes("换入口") && notInPool.includes("换页面") && notInPool.includes("换会话")
    && notInPool.includes("headless 受限视图") && notInPool.includes("open{headful:true}"),
    `不在池里的分支指向换入口/页面/会话，并给出 headless 受限视图的 open{headful:true} 出口（got ${notInPool}）`);
  assert.equal(notInPool.includes("resume{goal}") || notInPool.includes("细化题面"), false,
    `不在池里的分支不把调用方推回细化题面（got ${notInPool}）`);
  assert.ok(unreachableHints.join(" ").includes("已达成") && unreachableHints.join(" ").includes("finish"),
    "细化方向仍保留达成安全网：若目标其实已达成，声明 final_signal 后 finish（完成只认信号）");
  assert.ok(!unreachableHints.join(" ").includes("不是把目标换个说法"),
    "题面不可达不再说'不是把目标换个说法'（那正是这档要修的反向建议）");
  assert.ok(!unreachableHints.join(" ").includes("换更具体的总目标"),
    "题面不可达不再建议换更具体的总目标（细化是补背景/补目标，不是换更窄的目标）");
  assert.ok(unreachableHints.every((h) => h.length <= 200), "单条解锁建议 ≤200 字符（桥面 unblockItemMaxChars）");
  // 已声明完成信号时安全网改口"核对已声明的 final_signal"，不叫调用方重复声明。
  const declaredHints = unblockHintsFor("low_confidence", {
    modelAbstained: true, lowConfidenceKind: "model-unsure", finalSignalDeclared: true,
  });
  assert.ok(declaredHints.join(" ").includes("已声明的 final_signal"),
    `已声明信号时提示核对已声明信号（got ${declaredHints.join(" ")}）`);
  // 池召回（空池/全禁选）的弃权保留既有入口召回方向：不把抽取/排除问题误标成题面问题。
  for (const kind of ["observation-empty", "observation-all-forbidden"] as const) {
    const recallHints = unblockHintsFor("low_confidence", { modelAbstained: true, lowConfidenceKind: kind });
    assert.ok(recallHints[0]!.includes("已达成") && recallHints[0]!.includes("finish")
      && recallHints[0]!.includes("observe") && recallHints[0]!.includes("入口"),
      `${kind} 池召回的弃权建议保留既有的达成确认+入口召回方向（got ${recallHints[0]!}）`);
    assert.ok(recallHints.join(" ").includes("不是把目标换个说法"),
      `${kind} 池召回（不是题面问题）仍保留既有的'不是把目标换个说法'`);
    assert.equal(recallHints.join(" ").includes("细化题面"), false,
      `${kind} 池召回不引向细化题面`);
  }
  // 已达成（到站证据）优先于弃权：即使模型弃权，到站档仍指向完成信号，不会被引向细化题面。
  const arrivedHints = unblockHintsFor("low_confidence", {
    modelAbstained: true, lowConfidenceKind: "model-unsure", arrivalSuspected: true,
  });
  assert.ok(arrivedHints[0]!.includes("--final-signal") && arrivedHints[0]!.includes("finish"),
    `到站优先于弃权：第一条解锁建议指向完成信号（got ${arrivedHints[0]!}）`);
  assert.ok(!arrivedHints.join(" ").includes("细化题面"), "到站时不引向细化题面");
  // 遮挡前置条件优先于弃权：目标没达成、是点不动，不能被引向细化题面。
  const modalHints = unblockHintsFor("low_confidence", {
    modelAbstained: true, lowConfidenceKind: "model-unsure", modalBlocked: true,
  });
  assert.ok(!modalHints.join(" ").includes("细化题面"),
    `遮挡停（点不动）不能被引向细化题面（got ${modalHints.join(" | ")}）`);
}

/**
 * 模型**显式弃权**的事实面（evidence-only）：`handoffWhyEvidence.modelAbstain` 只在模型真的
 * 看了候选说「都不推进」时出现；引擎侧没拿到选择（ref=null 但不是弃权）不出现该键。
 * 两者同落 `low_confidence` 交 Agent 兜底，但只有前者能回答「模型看着 N 个候选说不行」。
 */
/**
 * `low_confidence` 三义分离（观测体检）：同一个码背后是完全不同的处境，处置方向相反——
 * 「池里一个候选都没有」要去查抽取/等渲染，「全被禁选」要查为什么都被排除，
 * 「有可用候选、模型没把握」的非弃权票走"该调题面或换问法"；显式弃权时目标可能根本不在
 * 池里，方向是"先看池里有没有目标元素"（双分支在 unblock 行）。纯函数钉分类，现场钉证据真的带出来。
 */
async function scenarioObservationHealth(_origin: string): Promise<void> {
  // ① 分类：空池 / 全禁选 / 有可用候选。
  assert.equal(lowConfidenceKindOf({ pool_size: 0, forbidden: 0, empty_labels: 0 }), "observation-empty",
    "an empty pool is an observation problem, not a model judgement");
  assert.equal(lowConfidenceKindOf({ pool_size: 3, forbidden: 3, empty_labels: 0 }), "observation-all-forbidden",
    "everything forbidden is still not a model judgement");
  assert.equal(lowConfidenceKindOf({ pool_size: 3, forbidden: 1, empty_labels: 0 }), "model-unsure",
    "available candidates + low score is the only real model-unsure case");
  // ② 取数：空标签计数与禁选计数取自当场读数。
  const pool = {
    "@e1": { tag: "input", label: "" } as Elem,
    "@e2": { tag: "button", label: "Go" } as Elem,
  };
  assert.deepEqual(observationFactsOf(pool, new Set(["@e2"])), { pool_size: 2, forbidden: 1, empty_labels: 1 },
    "facts are read from the pool and the forbidden set");
  assert.deepEqual(observationFactsOf(null, new Set()), { pool_size: 0, forbidden: 0, empty_labels: 0 },
    "no pool yet is still reported honestly (zero)");
  // ③ 闭集：停因码仍是冻结的 13 码，分类是三值闭集（新增值 = 改契约）。
  assert.equal(PILOT_STOP_CODES.length, 13, "the stop-code closed set stays frozen at 13 codes");
  assert.equal(new Set(PILOT_STOP_CODES).size, PILOT_STOP_CODES.length, "stop codes are unique");
  assert.deepEqual([...LOW_CONFIDENCE_KINDS], ["observation-empty", "observation-all-forbidden", "model-unsure"],
    "the classification closed set has exactly three values");
  // ④ 摘要：停因码恒在行首（结构可解析），三档各自给出人话方向，档位名不再进摘要。
  const factsOf = {
    "observation-empty": { pool_size: 0, forbidden: 0, empty_labels: 0 },
    "observation-all-forbidden": { pool_size: 3, forbidden: 3, empty_labels: 2 },
    "model-unsure": { pool_size: 4, forbidden: 1, empty_labels: 0 },
  } as const;
  for (const kind of LOW_CONFIDENCE_KINDS) {
    const summary = whyStuckSummary({
      stop: "low_confidence", step: 3, url: "https://a.test/list", observation: factsOf[kind], loopTrip: null,
    });
    assert.ok(summary.startsWith("low_confidence @ step 3 (https://a.test/list)"),
      "the stop code + step + url prefix stays byte-stable");
    assert.ok(!summary.includes(kind), "the classification is carried by the top-level key, not by a bracket tag");
    assert.ok(summary.includes(LOW_CONFIDENCE_DIRECTION_MARK[kind]),
      `the ${kind} summary says what to look at next (got ${summary})`);
  }
  // 桥面摘要上限 300 字符：最长 URL（120）+ 死目标事实 + 方向句的最坏拼装也不越界。
  const worst = whyStuckSummary({
    stop: "low_confidence", step: 200, url: `https://a.test/${"x".repeat(400)}`,
    observation: factsOf["model-unsure"], loopTrip: { desc: "y".repeat(200), tries: 3 },
  });
  assert.ok(worst.length <= 300, `the summary fits the bridge cap of 300 chars (got ${worst.length})`);
  // ⑤ 弃权摘要按事实分流（摘要只留方向核心，调用形状交给 unblock 行）：
  //    ① 池里有可用候选 + 模型弃权 + 无到站证据：方向 = "先看池里有没有目标元素"（不自动
  //       断言题面不可达），弃权证据（候选数 + 票面分）原样保留；不写"先核对是否已达成"。
  //       显式弃权的现场是弃权票面，不照搬非弃权路径的"给分低于闸门"。
  const abstainSummary = whyStuckSummary({
    stop: "low_confidence", step: 2, url: "https://www.google.com/maps", observation: factsOf["model-unsure"],
    loopTrip: null, modelAbstained: true, abstainScores: { top: 0.01, abstain: 0.98 },
  });
  assert.ok(abstainSummary.includes("先看池里有没有目标元素"),
    `池里有可用候选的弃权摘要先让调用方核对目标在不在池里（got ${abstainSummary}）`);
  assert.equal(abstainSummary.includes("该调题面或换问法"), false,
    `弃权摘要不把"该调题面或换问法"当唯一断言（got ${abstainSummary}）`);
  assert.ok(abstainSummary.includes("弃权"), "弃权摘要点名弃权");
  assert.ok(abstainSummary.includes(`${factsOf["model-unsure"].pool_size} 候选不推进`),
    `弃权摘要带上候选数（与 observation 同一份读数，got ${abstainSummary}）`);
  assert.ok(abstainSummary.includes("0.01") && abstainSummary.includes("0.98"),
    `弃权摘要带上最高候选分与弃权槽分（got ${abstainSummary}）`);
  assert.equal(abstainSummary.includes("先核对是否已达成"), false,
    `题面不可达的弃权摘要不再把默认方向推给"先核对是否已达成"（got ${abstainSummary}）`);
  assert.equal(abstainSummary.includes("给分低于闸门"), false,
    "显式弃权不照搬非弃权 model-unsure 的'给分低于闸门'（现场事实是弃权票面）");
  //    ② 已达成（到站证据）优先于弃权：摘要仍走"已到站→声明信号"，不会被引向细化题面。
  const arrivalAbstainSummary = whyStuckSummary({
    stop: "low_confidence", step: 3, url: "https://www.google.com/maps", observation: factsOf["model-unsure"],
    loopTrip: null, modelAbstained: true, arrivalSuspected: true,
  });
  assert.ok(arrivalAbstainSummary.includes("已到站") && arrivalAbstainSummary.includes("不要调题面/查抽取"),
    `到站证据压过弃权方向（got ${arrivalAbstainSummary}）`);
  assert.equal(arrivalAbstainSummary.includes("该调题面或换问法"), false, "到站时不说'该调题面或换问法'");
  assert.equal(arrivalAbstainSummary.includes("先看池里有没有目标元素"), false,
    "到站时也不走弃权方向（先看池里有没有目标元素）");
  //    ③ 池召回（空池/全禁选）的弃权保留既有方向句（先核对是否已达成，再查池召回）与票面分；
  //       无弃权时两档仍走原 LOW_CONFIDENCE_DIRECTION 文本（由上面的循环钉住，原文不动）。
  for (const kind of ["observation-empty", "observation-all-forbidden"] as const) {
    const recallAbstain = whyStuckSummary({
      stop: "low_confidence", step: 3, url: "https://a.test/list", observation: factsOf[kind],
      loopTrip: null, modelAbstained: true, abstainScores: { top: 0.01, abstain: 0.98 },
    });
    assert.ok(recallAbstain.includes("模型明确弃权") && recallAbstain.includes("先核对是否已达成，再查池召回"),
      `${kind} 的弃权摘要保留池召回方向（got ${recallAbstain}）`);
    assert.ok(recallAbstain.includes("0.01") && recallAbstain.includes("0.98"),
      `${kind} 的弃权摘要保留票面分（got ${recallAbstain}）`);
    assert.equal(recallAbstain.includes("该调题面或换问法"), false,
      `${kind} 是池召回，不是题面问题（got ${recallAbstain}）`);
    assert.equal(recallAbstain.includes("先看池里有没有目标元素"), false,
      `${kind} 是池召回，不引向"先看池里有没有目标元素"（got ${recallAbstain}）`);
  }
  // 概率头弃权（语料里 `top_k[0] === "<none>"` 却没有 `model_abstain` 的样本）：argmax 落在保留槽即认。
  assert.deepEqual(abstainVoteOf({ "<none>": 0.98, e4: 0.01, e23: 0.01 }),
    { abstained: true, top: 0.01, abstain: 0.98 }, "argmax 落在保留弃权槽 = 弃权（第二条证据面）");
  assert.deepEqual(abstainVoteOf({ e4: 0.5, "<none>": 0.2 }),
    { abstained: false, top: 0.5, abstain: 0.2 }, "argmax 不在弃权槽 = 不是弃权（尽管弃权槽有分）");
  assert.deepEqual(abstainVoteOf(null), { abstained: false, top: null, abstain: null }, "无概率面 = 不猜弃权");
  // 最坏拼装（最长 URL + 死目标 + 弃权方向句）≤300：桥面 cap 不因方向句失守。
  const abstainWorst = whyStuckSummary({
    stop: "low_confidence", step: 200, url: `https://a.test/${"x".repeat(400)}`,
    observation: { pool_size: 31, forbidden: 1, empty_labels: 0 },
    loopTrip: { desc: "y".repeat(200), tries: 3 }, modelAbstained: true, abstainScores: { top: 0.01, abstain: 0.98 },
  });
  assert.ok(abstainWorst.includes("先看池里有没有目标元素"),
    `最坏拼装里是池内目标核对方向（got ${abstainWorst}）`);
  assert.equal(abstainWorst.length, 296,
    `弃权摘要最坏拼装 = 296 字符（≤300 上限；got ${abstainWorst.length}）`);
  assert.ok(abstainWorst.length <= 300, `弃权摘要最坏拼装 ≤300 字符（got ${abstainWorst.length}）`);
  // ⑥ 非低置信停因的摘要逐字节不变（不新增方向句，旧消费者照旧解析）。
  assert.equal(
    whyStuckSummary({ stop: "needs_value", step: 2, url: "https://a.test/x", observation: null, loopTrip: null }),
    "needs_value @ step 2 (https://a.test/x)",
    "a non-low-confidence summary keeps its old shape",
  );
  assert.equal(
    whyStuckSummary({ stop: "stuck_inert", step: 5, url: "", observation: null, loopTrip: { desc: "Retry", tries: 3 } }),
    'stuck_inert @ step 5 — dead target: "Retry" driven 3 time(s) without the signal holding',
    "the dead-target suffix is unchanged",
  );
  // ⑦ 观察等待（抽池时目标不可见）：方向句压过弃权的"先核对是否达成"，指向页面呈现；
  //    解锁建议第一条同样指向动画/iframe/换入口——题面再换也不会让被 CSS 藏住的目标出现。
  const waitFact = { trigger: "hidden-target", waited_ms: 7000, polls: 14, found: false, probe: "hidden" } as const;
  const waitSummary = whyStuckSummary({
    stop: "low_confidence", step: 3, url: "https://www.google.com/maps", observation: factsOf["model-unsure"],
    loopTrip: null, modelAbstained: true, observeWait: waitFact,
  });
  assert.ok(waitSummary.includes("已等 7000 ms") && waitSummary.includes("不要调题面"),
    `观察等待摘要指向页面呈现（got ${waitSummary}）`);
  assert.ok(!waitSummary.includes("模型明确弃权"),
    `观察等待的方向句压过通用弃权方向（got ${waitSummary}）`);
  const waitHints = unblockHintsFor("low_confidence", { modelAbstained: true, observeWait: waitFact });
  assert.ok(waitHints[0]!.includes("动画/iframe") && !waitHints.join(" ").includes("换更具体的总目标"),
    `观察等待的第一条解锁建议指向动画/iframe/换入口（got ${waitHints[0]!}）`);
  const waitFoundSummary = whyStuckSummary({
    stop: "low_confidence", step: 3, url: "https://www.google.com/maps", observation: factsOf["model-unsure"],
    loopTrip: null, modelAbstained: true, observeWait: { ...waitFact, found: true },
  });
  assert.ok(waitFoundSummary.includes("隐藏目标已可见") && waitFoundSummary.includes("先核对是否已达成"),
    `等待后已可见的摘要回到"核对达成"（got ${waitFoundSummary}）`);
  assert.ok(waitSummary.length <= 300, `观察等待摘要仍 ≤300 字符（got ${waitSummary.length}）`);
}

/**
 * 决策源降级一次就停：服务**在回应** 403（不是不可达）时，驾驶面必须当轮就如实停成
 * `no_model_runtime`，而不是先报一个误导性的 `low_confidence`、等下一轮才翻。
 * 同一条规则也覆盖不可达端点——"模型不在位"与"模型没把握"必须是两个停因。
 */
async function scenarioProviderDownStopsOnce(origin: string): Promise<void> {
  // 现场：goal 不命中规则 → 必须问模型 → 服务回 403 → 当轮停。
  const { rt, events } = await boot(
    { url: `${origin}/home.html`, goal: "zerblonix frobnicate", maxSteps: 6 },
    `${origin}/decision-403`,
  );
  try {
    const stop = await rt.drive();
    assert.equal(stop, "no_model_runtime", "an auth failure stops honestly on the same round");
    const drives = drivesOf(events);
    assert.equal(drives.length, 0, "no action is executed after an auth failure");
    const handoff = events.filter((e) => e["type"] === "handoff").pop() as Record<string, unknown> | undefined;
    assert.ok(handoff !== undefined, "the stop is reported as a handoff");
    const code = (handoff!["handoff"] as Record<string, unknown>)["stop_code"];
    assert.equal(code, "no_model_runtime", "the handoff carries the typed stop code");
    await rt.finish(null);
    const end = events.find((e) => e["type"] === "pilot_end");
    assert.ok(end !== undefined);
    const degraded = end!["degraded"] as Record<string, unknown> | undefined;
    assert.ok(degraded !== undefined, "403 is visible as a degraded run");
    assert.equal(degraded!["reason"], "provider_degraded");
    assert.equal(degraded!["scope"], "run");
    assert.equal(typeof degraded!["since"], "number");
    assert.equal("low_confidence_kind" in (handoff!["handoff"] as Record<string, unknown>), false,
      "a 403 is not relabeled as low confidence");
  } finally {
    await rt.closeBrowser();
  }

  // 同一条规则覆盖**不可达**端点（不是鉴权问题，同样不能伪装成低置信）。
  const unreachable = await boot({ url: `${origin}/home.html`, goal: "zerblonix frobnicate", maxSteps: 6 });
  try {
    const stop = await unreachable.rt.drive();
    assert.equal(stop, "no_model_runtime", "an unreachable provider also stops as no_model_runtime");
  } finally {
    await unreachable.rt.closeBrowser();
  }
}

/** 决策服务装配失败 → rules_only 降级（装配失败后必须清空上一轮全局 provider）。 */
async function scenarioRulesOnlyDegraded(origin: string): Promise<void> {
  const prevKey = process.env.AMBERFLOW_DECISION_API_KEY;
  const { rt, events } = await boot(
    { url: `${origin}/home.html`, goal: "zerblonix frobnicate", maxSteps: 2 },
    "https://x.test",
    { AMBERFLOW_DECISION_API_KEY: undefined },
  );
  try {
    const stop = await rt.drive();
    assert.equal(stop, "no_model_runtime", "assembly failure stops as no-model, not low-confidence");
    await rt.finish(null);
    const end = events.find((e) => e["type"] === "pilot_end");
    assert.ok(end !== undefined);
    const degraded = end!["degraded"] as Record<string, unknown> | undefined;
    assert.equal(degraded?.["reason"], "rules_only");
    assert.equal(end!["model_asks"], 0, "no provider was available");
  } finally {
    if (prevKey !== undefined) process.env.AMBERFLOW_DECISION_API_KEY = prevKey;
    process.env.AMBERFLOW_DECISION_BASE_URL = UNREACHABLE_PROVIDER;
    await rt.closeBrowser();
  }
}

/**
 * 本地模型工件缺失 = config_error 降级，不是"模型没把握"。停在 no_model_runtime；
 * degraded.reason 明确为 config_error，low_confidence_kind 不出现。
 */
async function scenarioConfigErrorDegraded(origin: string): Promise<void> {
  const prev = process.env.LAYA_ONNX_MODEL;
  process.env.LAYA_ONNX_MODEL = "/nonexistent/af-verify-pilot-laya.onnx";
  const { rt, events } = await boot({ url: `${origin}/home.html`, goal: "zerblonix frobnicate", maxSteps: 2 }, "");
  try {
    const stop = await rt.drive();
    assert.equal(stop, "no_model_runtime", "a broken local model artifact stops as no-model, not low-confidence");
    const handoff = lastHandoff(events);
    assert.equal("low_confidence_kind" in handoff, false, "config error is not relabeled as low confidence");
    await rt.finish(null);
    const end = events.find((e) => e["type"] === "pilot_end");
    assert.ok(end !== undefined);
    const degraded = end!["degraded"] as Record<string, unknown> | undefined;
    assert.ok(degraded !== undefined, "config error is visible as degraded");
    assert.equal(degraded!["reason"], "config_error");
  } finally {
    if (prev === undefined) delete process.env.LAYA_ONNX_MODEL;
    else process.env.LAYA_ONNX_MODEL = prev;
    process.env.AMBERFLOW_DECISION_BASE_URL = UNREACHABLE_PROVIDER;
    await rt.closeBrowser();
  }
}

/**
 * 空标签身份兜底（浏览器树的注入段）：池里有 role/name/input_type 而渲染只给 label 时，
 * 模型看到的是 `input ""`——等于让它在无法区分的行里投票。钉住三件事：
 * ① 只补空标签（有标签的行逐字节不变，无身份字段的行也不补）；② 无空标签可补时返回同一对象
 * （题面逐字节不变）；③ 真实抽取链上空标签候选渲染出身份 token。
 */
async function scenarioAskIdentityFallback(origin: string): Promise<void> {
  // ① 纯函数：只对空标签生效，且不制造无谓分配。
  const labeled = { "@e3": { tag: "button", label: "Search" } as Elem };
  assert.equal(askViewOf(labeled), labeled, "no empty label → the same pool object (byte-identical ask)");
  const anonymous = { "@e1": { tag: "input", label: "" } as Elem };
  assert.equal(askViewOf(anonymous), anonymous, "empty label without identity fields → not rewritten");
  assert.equal(identityLabelOf({ tag: "input", label: "" } as Elem), null, "no identity fields → no fallback text");
  const mixed = {
    "@e1": { tag: "input", label: "" } as Elem,
    "@e2": { tag: "input", label: "", role: "combobox", name: "q", input_type: "search" } as Elem,
    "@e3": { tag: "button", label: "Search" } as Elem,
  };
  const view = askViewOf(mixed);
  assert.notEqual(view, mixed, "a mixed pool produces a rewritten ask view");
  assert.equal(view["@e1"], mixed["@e1"], "a row without identity is passed through untouched");
  assert.equal(view["@e3"], mixed["@e3"], "a labeled row is passed through untouched");
  assert.equal(view["@e2"]!["label"], "combobox [name=q] [type=search]", "identity tokens use the fixed order");
  // 渲染面：空标签行不再是 `input ""`。
  const crit = criteriaView(view, new Set(), null, null);
  assert.ok(crit["@e2"]!.includes("[name=q]"), "the rendered line carries the pool identity");
  assert.ok(!crit["@e2"]!.includes('""'), "the rendered line is no longer an empty label");

  // ② 真实抽取链：fixture 的 input 只有 name/type，抽取后 label 为空 → 兜底补出身份。
  const { rt } = await boot({ url: `${origin}/unlabeled-target.html`, goal: "搜索", maxSteps: 2 });
  try {
    const page = await rt.page();
    const { elems } = await rt.mw()._extractPoolSettled(page, "bucketed");
    const empty = Object.entries(elems).filter(([, e]) => e.label === "");
    assert.ok(empty.length > 0, "the fixture really produces label-less candidates");
    const realView = askViewOf(elems);
    const realCrit = criteriaView(realView, new Set(), null, null);
    const rendered = Object.entries(realCrit).filter(([, line]) => line.includes("[name=q]"));
    assert.equal(rendered.length, 1, "the unlabeled input renders its name identity");
    const rawCrit = criteriaView(elems, new Set(), null, null);
    assert.ok(
      Object.values(rawCrit).some((line) => line.includes('""')),
      "without the fallback the same pool would render an empty label",
    );
  } finally {
    await rt.closeBrowser();
  }
}

/**
 * 决策树契约（纯函数）：树的加载期校验真的会拒绝结构错误，且 walker 按数据路由。
 * 钉住三件事：① 浏览器树自身合法且状态 id 与实现绑定闭集一致；② 缺出边/kind 越界/悬空终点
 * 三类结构错误都被拒（不是靠运行时炸）；③ walker 走的是**数据里的边**，不是写死的分支。
 */
async function scenarioTreeContract(_origin: string): Promise<void> {
  assert.deepEqual(validateTree(BROWSER_TREE), [], "the browser tree validates clean");
  assert.equal(
    BROWSER_TREE.states.map((s) => s.id).sort().join(","),
    [...BROWSER_STATE_IDS].sort().join(","),
    "declared state ids match the implementation-binding closed set",
  );
  // 缺出边：删掉一条边后，该结果必须被报为"没有出边"。
  const missingEdge: DecisionTree = {
    ...BROWSER_TREE, edges: BROWSER_TREE.edges.filter((e) => e.result !== "abstain"),
  };
  assert.ok(
    validateTree(missingEdge).some((x) => x.includes("abstain") && x.includes("没有出边")),
    "a declared result without an edge is rejected at load",
  );
  // kind 越界：应用不能自铸状态类型。
  const badKind = {
    ...BROWSER_TREE,
    states: BROWSER_TREE.states.map((s) => (s.id === "verify" ? { id: "verify", kind: "magic" as never } : s)),
  } as DecisionTree;
  assert.ok(validateTree(badKind).some((x) => x.includes("不在闭集")), "an unknown state kind is rejected");
  // 悬空终点。
  const dangling: DecisionTree = {
    ...BROWSER_TREE,
    edges: BROWSER_TREE.edges.map((e) => (e.from === "select" && e.result === "picked" ? { ...e, to: "nowhere" } : e)),
  };
  assert.ok(validateTree(dangling).some((x) => x.includes("边终点不存在")), "an edge to a missing state is rejected");
  // walker 按数据路由：同一份 board，改边即改行为（合成树用闭集内的 kind 与结果）。
  const board = { seen: [] as string[] };
  const handlers = {
    a: async (): Promise<StateOutcome> => ({ result: "picked" }),
    b: async (): Promise<StateOutcome> => ({ result: "bound" }),
  };
  const straight: DecisionTree = {
    name: "t", entry: "a",
    states: [{ id: "a", kind: "select-tool" }, { id: "b", kind: "resolve-param" }],
    edges: [
      { from: "a", result: "picked", to: "b" },
      { from: "a", result: "below-floor", to: TREE_EXIT },
      { from: "a", result: "abstain", to: TREE_EXIT },
      { from: "a", result: "no-model", to: TREE_EXIT },
      { from: "a", result: "ambiguous", to: TREE_EXIT },
      { from: "b", result: "bound", to: TREE_EXIT },
      { from: "b", result: "needs-value", to: TREE_EXIT },
    ],
  };
  assert.equal((await walkTree(straight, handlers, board)).kind, "exit", "walker follows the declared edge to the exit");
  // 停因出口不经过边：状态直接 stop 即终止（停因闭集归调用方）。
  const stopAt = {
    a: async (): Promise<StateOutcome> => ({ stop: "low_confidence" }),
  };
  const stopped = await walkTree(straight, { ...handlers, a: stopAt.a }, board);
  assert.deepEqual(stopped, { kind: "stop", code: "low_confidence" }, "a state can stop without an edge");
  // 预算边界由调用方兜住：shouldContinue 为假时连入口都不求值。
  let entered = 0;
  const counted = { a: async (): Promise<StateOutcome> => { entered += 1; return { result: "picked" }; } };
  const capped = await walkTree(straight, { ...handlers, ...counted }, board, { shouldContinue: () => false });
  assert.equal(capped.kind, "exit", "budget boundary exits before evaluating a state");
  assert.equal(entered, 0, "no state is evaluated once the caller's budget is exhausted");
}

/**
 * 停因闭集 fail-closed：状态路由到交接叶却**没写 stopCode**（或写了闭集外的码）时，
 * 必须抛出并走调用方的未预期错误路径（`stuck_inert` + `internal_error` 原文进交接证据），
 * 不能静默兜底成 `stuck_inert`——后者会把"实现漏写"伪装成"连续动作无变化"。
 *
 * 合成树只钉接线（状态 → handoff）；真实树临时把 `select --picked` 改指 handoff，
 * 钉的是生产 `driveOnce` 里交接叶的绑定本身，不是本场景另写的一个处理器。
 */
async function scenarioStopCodeGate(origin: string): Promise<void> {
  const board = { page: {}, urlNow: "http://fake.invalid/", goal: "g" } as unknown as DriveBoard;
  const forgetful: DecisionTree = {
    name: "forgetful-stop", entry: "work",
    states: [{ id: "work", kind: "select-tool" }, { id: "handoff", kind: "handoff" }],
    edges: [
      { from: "work", result: "picked", to: "handoff" },
      { from: "work", result: "below-floor", to: TREE_EXIT },
      { from: "work", result: "abstain", to: TREE_EXIT },
      { from: "work", result: "no-model", to: TREE_EXIT },
      { from: "work", result: "ambiguous", to: TREE_EXIT },
    ],
  };
  assert.deepEqual(validateTree(forgetful), [], "the synthetic tree passes the load-time checks");
  await assert.rejects(
    walkTree(forgetful, { work: async () => ({ result: "picked" }), handoff: handoffOutcome }, board),
    /handoff 叶没有 stopCode/,
    "a state that routes to handoff without a stop code is rejected, not defaulted to stuck_inert",
  );
  // 闭集外的码：闸门抛出且原值可见（不 `as` 强转）；闭集内每个码逐个放行。
  await assert.rejects(handoffOutcome({ ...board, stopCode: "made_up_code" as never }), /made_up_code/,
    "an unknown stop code keeps its raw value in the failure");
  assert.throws(() => checkedStopCode("made_up_code", "决策树出口"), /made_up_code/,
    "the tree exit checks the closed set instead of casting");
  for (const code of PILOT_STOP_CODES) {
    assert.equal(checkedStopCode(code, "决策树出口"), code, `every declared stop code passes the gate: ${code}`);
  }

  // 真实树 + 真实 driveOnce：把 `select --picked` 临时改指交接叶（选点状态本来不写 stopCode）。
  const { rt, events } = await boot({ url: `${origin}/home.html`, goal: "Open the detail page", maxSteps: 2 });
  const realEdges = BROWSER_TREE.edges;
  (BROWSER_TREE as { edges: readonly TreeEdge[] }).edges = realEdges.map((e) => (
    e.from === "select" && e.result === "picked" ? { ...e, to: "handoff" } : e
  ));
  try {
    const stop = await rt.drive();
    assert.equal(stop, "stuck_inert", "the caller's documented unexpected-error fallback still owns the stop");
    assert.equal(rt.stepCount, 0, "no action is billed: the failure is a wiring assertion, not a driving attempt");
    const internal = String(lastHandoffEvidence(events)["internal_error"] ?? "");
    assert.match(internal, /handoff 叶没有 stopCode/,
      `the original assertion reaches the handoff evidence (got ${JSON.stringify(internal)})`);
    assert.equal(internal.includes("stuck_inert"), false, "the leaf itself never fabricates stuck_inert");
  } finally {
    (BROWSER_TREE as { edges: readonly TreeEdge[] }).edges = realEdges;
  }
  try {
    // 未知码走同一条 catch：证据里必须留着原值，而不是只留一个"卡住了"。
    (rt as unknown as { driveOnce: () => Promise<unknown> }).driveOnce = async () => {
      throw checkedStopCode("made_up_stop", "决策树出口");
    };
    const stop2 = await rt.drive();
    assert.equal(stop2, "stuck_inert", "the unknown code reaches the same unexpected-error fallback");
    const internal = String(lastHandoffEvidence(events)["internal_error"] ?? "");
    assert.ok(internal.includes("made_up_stop"),
      `the raw unknown code is preserved as evidence (got ${JSON.stringify(internal)})`);
  } finally {
    await rt.closeBrowser();
  }
}

/**
 * 停因专属事实的纯函数面：`stopFactsOf` 按停因装配、`topStopFacts` 有界投影、
 * `handoffWhyEvidence` 的 evidence 形状不变、`projectHandoff` 的顶层键集与取值。
 *
 * 钉四件事：① 只在对应停因出现（其它停因的完整 JSON 逐字节不变）；② 四项各自在顶层出现；
 * ③ 文本项有界；④ 整数项只带固定键（多出的键不进投影，桥不补键）。
 */
/**
 * `row-facts` 的纯函数面（L1 候选事实端口）：只输出**真读到的**字段——没有「经停/中转」
 * 词就不产 `stops=0`（缺值不猜）；什么都没读到 = 空事实（引擎按"端口没产出"处理）。
 */
function scenarioRowFactsPure(_origin: string): Promise<void> {
  // ① 两份完全不同的声明走同一实现（数据驱动，不是两套代码）；字段名只出现在声明里。
  const travelSpec: RowFactsSpec = {
    row: { minTimes: 2 },
    fields: [
      { key: "dep", pick: { kind: "time", nth: 0 } },
      { key: "arr", pick: { kind: "time", nth: -1 } },
      { key: "amount", pick: { kind: "currency" } },
      { key: "stopover", pick: { kind: "keyword", any: ["经停", "中转"] } },
    ],
  };
  const facts = formatRowFacts("08:10 11:40 经停 1 次 ¥400", travelSpec);
  assert.match(facts, /dep=08:10/, "第一个 time 片段进声明键");
  assert.match(facts, /arr=11:40/, "负序 time 片段取尾部");
  assert.match(facts, /amount=400/, "币种符号后的数字按声明抽取");
  assert.match(facts, /stopover=1/, "keyword 命中才产值");
  // ② 缺值不猜：没有关键词/价格 = 键不出现（而不是给 0/空串）。
  const bare = formatRowFacts("08:10 11:40", travelSpec);
  assert.equal(bare.includes("stopover="), false, "没读到关键词 = 不产该键");
  assert.equal(bare.includes("amount="), false, "没读到价格 = 不产该键");
  // ③ 另一份声明（商品行）复用同一实现：证明是数据驱动。
  const productSpec: RowFactsSpec = {
    row: { minTimes: 0, minChars: 4 },
    fields: [
      { key: "sku", pick: { kind: "regex", pattern: "SKU-\\d{4}", group: 0 } },
      { key: "qty", pick: { kind: "number", nth: 0 } },
    ],
  };
  const product = formatRowFacts("SKU-1234 预售 7", productSpec);
  assert.match(product, /sku=SKU-1234/, "regex 抽取按声明分组");
  assert.match(product, /qty=1234/, "number 抽取按声明序位（缺省取首个）");
  // ④ 声明形状在开浏览器前校验：闭集外的 kind / 重键 / 非法正则 / 空 fields 全拒。
  assert.notEqual(rowFactsSpecProblem({ fields: [{ key: "a", pick: { kind: "guess" } }] }), null,
    "pick.kind 闭集外的声明必须拒");
  assert.notEqual(rowFactsSpecProblem({ fields: [{ key: "a", pick: { kind: "time" } }, { key: "a", pick: { kind: "time" } }] }), null,
    "重键必须拒");
  assert.notEqual(rowFactsSpecProblem({ fields: [{ key: "a", pick: { kind: "regex", pattern: "(" } }] }), null,
    "非法正则必须拒");
  assert.notEqual(rowFactsSpecProblem({ fields: [] }), null, "空字段清单必须拒");
  assert.equal(rowFactsSpecProblem({ fields: [{ key: "dep", pick: { kind: "time" } }] }), null,
    "最小合法声明必须过");
  return Promise.resolve();
}

async function scenarioStopFactsPure(_origin: string): Promise<void> {
  const widened = mergePolicy(
    { completion: { attest: false } },
    { completion: { attest: true } },
    { risk: { destructive: "waiver", waivers: [{ pattern: "pay", scope: "checkout", expires: "2099-01-01" }] } },
  );
  assert.equal(widened.completion.attest, true, "attest can only be tightened");
  const denied = mergePolicy(
    null,
    { risk: { destructive: "waiver", waivers: [{ pattern: "pay", scope: "checkout", expires: "2099-01-01" }] } },
    { risk: { destructive: "deny" } },
  );
  assert.equal(denied.risk.destructive, "deny", "caller deny overrides app waiver");
  assert.equal(denied.risk.waivers.length, 0, "deny clears waivers (no deny + waiver coexistence)");
  const waiverNone = mergePolicy({ risk: { waivers: [{ pattern: "pay", scope: "checkout", expires: "2099-01-01" }] } });
  assert.equal(waiverNone.risk.destructive, "deny", "waivers without an explicit waiver mode stay deny");
  const waiverMode = mergePolicy({ risk: { destructive: "waiver", waivers: [{ pattern: "pay", scope: "checkout", expires: "2099-01-01" }] } });
  assert.equal(waiverMode.risk.destructive, "waiver", "explicit waiver mode is reachable");
  assert.equal(waiverMode.risk.waivers.length, 1);
  assert.equal(mergePolicy({ escalation: { on_provider_down: "handoff" } }).escalation.on_provider_down, "handoff",
    "handoff is reachable when no source demands stop");
  const callerWiden = mergePolicy(null, null, {
    risk: { destructive: "waiver", waivers: [{ pattern: "pay", scope: "checkout", expires: "2099-01-01" }] },
    escalation: { on_provider_down: "handoff" },
  });
  assert.equal(callerWiden.risk.destructive, "deny", "caller cannot self-grant a waiver");
  assert.equal(callerWiden.risk.waivers.length, 0);
  assert.equal(callerWiden.escalation.on_provider_down, "stop", "caller cannot widen escalation");
  const compact = projectEffectivePolicy({
    risk: { destructive: "waiver", waivers: Array.from({ length: 8 }, () => ({ pattern: "p", scope: "s", expires: "2099-01-01" })) },
    completion: { attest: true },
  });
  assert.ok(compact !== null);
  assert.equal(compact.risk.waiver_count, 8, "summary keeps waiver count, not 8 unbounded entries");
  assert.ok(JSON.stringify(compact).length < 500, "compact policy stays below the event budget");
  const waivers = mergePolicy(null, {
    risk: { destructive: "waiver", waivers: [{ pattern: "删除", scope: "fixture.local", expires: "2099-01-01T00:00:00Z", max_uses: 2 }] },
  });
  const used = new Map<string, number>();
  assert.ok(waiverFor(waivers, "click", "删除全部数据", "fixture.local", used, "删除") !== null);
  const first = waiverFor(waivers, "click", "删除全部数据", "fixture.local", used, "删除")!;
  used.set(first.key, 1);
  assert.ok(waiverFor(waivers, "click", "删除全部数据", "fixture.local", used, "删除") !== null,
    "max_uses=2 still allows the second use");
  used.set(first.key, 2);
  assert.equal(waiverFor(waivers, "click", "删除全部数据", "fixture.local", used, "删除"), null,
    "max_uses is enforced at the declared count");
  assert.equal(waiverFor(waivers, "click", "删除全部数据", "other.local", new Map(), "删除"), null,
    "scope must match the current page host");
  assert.equal(waiverFor(waivers, "click", "删除全部数据", "evil-fixture.local", new Map(), "删除"), null,
    "suffix lookalike hosts do not match");
  assert.equal(waiverFor(waivers, "click", "删除全部数据", "fixture.local", new Map(), "pay"), null,
    "waiver must cover the matched destructive key");
  const expired = mergePolicy(null, {
    risk: { destructive: "waiver", waivers: [{ pattern: "删除", scope: "fixture.local", expires: "2000-01-01T00:00:00Z" }] },
  });
  assert.equal(waiverFor(expired, "click", "删除全部数据", "fixture.local", new Map(), "删除"), null,
    "expired waivers never match");
  assert.equal(mergePolicy({ drift: { audit_every_n: 4 } }, { drift: { audit_every_n: 2 } }).drift.audit_every_n, 2);
  assert.equal(mergePolicy({ budget: { max_steps: 9 } }, { budget: { max_steps: 4 } }).budget.max_steps, 4);
  assert.ok(pilotPolicyProblem({ risk: { destructive: "waiver" } }) !== null,
    "a waiver without scope/expires is rejected (app cannot widen by omission)");
  assert.ok(pilotPolicyProblem({ risk: { destructive: "waiver", waivers: [{ pattern: "pay", scope: "com", expires: "2099-01-01T00:00:00Z" }] } }) !== null,
    "a TLD-only scope is not a valid waiver scope");
  assert.ok(pilotPolicyProblem({ completion: { attest: "yes" } }) !== null);
  assert.ok(pilotPolicyProblem({ bogus: true }) !== null);
  assert.equal(pilotPolicyProblem({ completion: { attest: true } }), null);
  assert.ok(pilotCallerPolicyProblem({ risk: { destructive: "waiver" } }) !== null,
    "caller cannot self-grant a waiver (shape or authority)");
  assert.ok(driveStartProblem({ goal: "g", policy: { risk: { destructive: "waiver" } } }) !== null,
    "session drive rejects caller-granted waiver before browsing");
  assert.equal(driveStartProblem({ goal: "g", policy: { completion: { attest: true } } }), null);
  assert.equal(goalRelevant({ tag: "a", label: "menu", href: "https://example.com/menu" } as Elem,
    "open https://example.com/details"), false, "raw absolute href origin/path does not make an unrelated link relevant");
  assert.equal(goalRelevant({ tag: "a", label: "menu", href: "example.com/menu" } as Elem,
    "open https://example.com/details"), false, "the pool's display projection (host/path) is stripped too");
  assert.equal(goalRelevant({ tag: "a", label: "menu", href_full: "https://example.com/menu" } as Elem,
    "open https://example.com/details"), false, "href_full is the production raw absolute shape");
  assert.equal(goalRelevant({ tag: "a", label: "menu", href_full: "//example.com/menu" } as Elem,
    "open https://example.com/details"), false, "protocol-relative href host is stripped");
  assert.equal(goalRelevant({ tag: "a", label: "products", href_full: "products/details.html" } as Elem,
    "open products"), true, "relative directory segment is not mistaken for a host");
  assert.equal(goalRelevant({ tag: "a", label: "More", href: "/details.html" } as Elem,
    "open details"), true, "relative href path carries the goal token");
  assert.equal(goalRelevant({ tag: "button", label: "打开菜单" } as Elem, "打开 详情"), false,
    "CJK uses contiguous token semantics, not arbitrary substring");
  assert.equal(goalRelevant({ tag: "button", label: "详情" } as Elem, "打开 详情"), true);
  assert.equal(goalRelevant({ tag: "button", label: "详情" } as Elem, "打开详情页"), true,
    "no-space CJK goal can contain a shorter label");
  assert.equal(goalRelevant({ tag: "button", label: "打开菜单" } as Elem, "打开详情页"), false);
  const el = { tag: "button", label: "Retry me" } as Elem;
  const retryState = await verifyStepOf({
    page: {} as never, urlAfter: "http://fixture.local/", hosts: null,
    step: { ok: true, changed: false } as never, pickRef: "r1", pickedEl: el, target: "Retry me",
    pool: { r1: el, r2: { tag: "button", label: "Quux" } as Elem },
    forbidden: new Set(), ledger: new PilotLedger(), inertRun: 1, retryUsed: true, retryPending: true,
    goal: "Retry me",
  });
  assert.deepEqual(retryState.outcome, { result: "inert" }, "a second inert after retry stops");
  assert.equal(retryState.stopCode, "stuck_inert");
  assert.equal(retryState.retrySig, null, "no second retry is scheduled");
  const afterRetry = await verifyStepOf({
    page: {} as never, urlAfter: "http://fixture.local/", hosts: null,
    step: { ok: true, changed: false } as never, pickRef: "r1", pickedEl: el, target: "Retry me",
    pool: { r1: el, r2: { tag: "button", label: "Quux" } as Elem },
    forbidden: new Set(), ledger: new PilotLedger(), inertRun: 1, retryUsed: true, retryPending: false,
    goal: "Retry me",
  });
  assert.deepEqual(afterRetry.outcome, { result: "as-expected" },
    "after a successful retry, a later inertial step uses the continuous threshold");
  // 归因纯函数：策略拒绝词面/弹层前置条件/全排除三键都从现场事实派生，不猜。
  const refused = policyRefusedFor("click", "删除全部数据");
  assert.equal(refused?.["effective"], "denied");
  assert.ok(String(refused?.["key"]).length > 0);
  assert.ok(String(refused?.["requested"]).includes("删除全部数据"));
  assert.equal(policyRefusedFor("click", "Open the detail page"), null, "non-destructive text is not refused");
  assert.deepEqual(modalPreconditionFromRejection("unhittable:covered"),
    { name: "modal-blocking", evidence: "unhittable:covered" });
  assert.equal(modalPreconditionFromRejection("stale_ref"), null);
  // 动作真发出后失败于被遮挡（执行器 `not-actionable-or-covered`）：同一闭集值 modal-blocking，
  // 不是"模型没把握"——调用方照 abstain_reason 去改问句是无效动作。
  assert.deepEqual(modalPreconditionFromRejection("failed:not-actionable-or-covered"),
    { name: "modal-blocking", evidence: "failed:not-actionable-or-covered" });
  const coveredLedger = { ledger: [{ desc: "All filters", tries: 2, last_outcome: "failed:not-actionable-or-covered" }] };
  const covered = coveredFailureFromLedger(coveredLedger);
  assert.ok(covered !== null, "账本里的遮挡失败现场可取");
  assert.equal(covered.tries, 2);
  assert.ok(covered.text.includes("已试 2 次") && covered.text.includes("outcome=failed:not-actionable-or-covered")
    && covered.text.includes("All filters"), `证据点名目标/次数/outcome：${covered.text}`);
  assert.equal(coveredFailureFromLedger({ ledger: [{ desc: "X", tries: 1, last_outcome: "unhittable:covered" }] }), null,
    "动作前拒绝的瞬时事实不翻账本（那一条由 runtime 的 modalCovered 事实承载）");
  assert.equal(coveredFailureFromLedger(undefined), null, "无账本 = 无遮挡事实");
  const coveredFacts = attributionFacts({
    policy: null, observation: { pool_size: 3, forbidden: 0, empty_labels: 0 }, modal: null,
    stop: "low_confidence", modelAbstained: true, valueKey: null, ledger: coveredLedger,
  });
  assert.equal((coveredFacts["precondition_named"] as { name: string }).name, "modal-blocking",
    "遮挡类动作失败归因 modal-blocking，不是 model-unsure");
  assert.equal("abstain_reason" in coveredFacts, false, "命名了前置条件就不给 abstain_reason");
  assert.equal("unblock_actions" in coveredFacts, false, "遮挡（modal-blocking）不给 finish：目标没达成，是点不动");
  const coveredSummary = whyStuckSummary({
    stop: "low_confidence", step: 3, url: "http://fixture.local/x",
    observation: { pool_size: 3, forbidden: 0, empty_labels: 0 }, precondition: "modal-blocking",
    loopTrip: null, coveredFailure: covered,
  });
  assert.ok(coveredSummary.includes("遮挡") && coveredSummary.includes("已试 2 次")
    && coveredSummary.includes("outcome=failed:not-actionable-or-covered"), `摘要点名遮挡现场：${coveredSummary}`);
  assert.equal(whyStuckSummary({
    stop: "low_confidence", step: 3, url: "http://fixture.local/x",
    observation: { pool_size: 3, forbidden: 0, empty_labels: 0 }, precondition: null,
    loopTrip: null, coveredFailure: null,
  }).includes("已试"), false, "无遮挡现场时摘要不带该子句（旧形状不变）");
  assert.deepEqual(allForbiddenPrecondition({ pool_size: 3, forbidden: 3, empty_labels: 0 }),
    { name: "all-forbidden", evidence: "3/3 candidates forbidden" });
  assert.equal(allForbiddenPrecondition({ pool_size: 3, forbidden: 2, empty_labels: 0 }), null);
  assert.deepEqual(attributionFacts({
    policy: null, observation: undefined, modal: null, stop: "stuck_inert", modelAbstained: false, valueKey: null,
  }), {}, "no facts = no attribution keys (old handoff shape unchanged)");
  assert.deepEqual(attributionFacts({
    policy: null, observation: { pool_size: 1, forbidden: 1, empty_labels: 0 }, modal: null,
    stop: "low_confidence", modelAbstained: false, valueKey: null,
  }), { precondition_named: { name: "all-forbidden", evidence: "1/1 candidates forbidden" } });
  assert.equal(abstainReasonOf({
    stop: "low_confidence", observation: { pool_size: 0, forbidden: 0, empty_labels: 0 },
    modelAbstained: false, hasPrecondition: false,
  }), "no-valid-target");
  assert.equal(abstainReasonOf({
    stop: "needs_value", observation: undefined, modelAbstained: false, hasPrecondition: false,
  }), "needs-human-value");
  assert.equal(abstainReasonOf({
    stop: "low_confidence", observation: { pool_size: 1, forbidden: 1, empty_labels: 0 },
    modelAbstained: false, hasPrecondition: true,
  }), null, "precondition and abstain_reason are mutually exclusive");
  assert.equal(abstainReasonOf({
    stop: "low_confidence", observation: { pool_size: 3, forbidden: 0, empty_labels: 0 },
    modelAbstained: true, hasPrecondition: false,
  }), "no-valid-target", "model abstention is an engine-verifiable no-valid-target");
  assert.equal(abstainReasonOf({
    stop: "stuck_inert", observation: undefined, modelAbstained: false, hasPrecondition: false,
  }), null, "non-abstain stops carry no abstain_reason");
  assert.deepEqual(unblockActionsOf({ stop: "needs_value", valueKey: "Search term" }),
    [{ cmd: "resume", args: { value: "<Search term>" } }]);
  assert.deepEqual(unblockActionsOf({ stop: "stuck_inert", valueKey: null }), []);
  // 弃权（目标可能已达成）给 finish；遮挡不给（目标没达成，是点不动）；缺值仍走 resume 通道。
  assert.deepEqual(unblockActionsOf({ stop: "low_confidence", valueKey: null, abstain: "no-valid-target" }),
    [{ cmd: "finish", args: {} }], "弃权 + 无遮挡 → unblock_actions 给 finish（完成只认信号）");
  assert.deepEqual(unblockActionsOf({ stop: "low_confidence", valueKey: null, abstain: "arrival-suspected" }),
    [{ cmd: "finish", args: {} }], "到站停同样给 finish");
  assert.deepEqual(unblockActionsOf({
    stop: "low_confidence", valueKey: null, abstain: "no-valid-target",
    precondition: { name: "modal-blocking", evidence: "unhittable:covered" },
  }), [], "弃权 + modal-blocking → 不给 finish（遮挡是点不动，不是已达成）");
  assert.deepEqual(unblockActionsOf({ stop: "low_confidence", valueKey: null, abstain: "needs-human-value" }), [],
    "缺值不是'已达成'：不给 finish");
  assert.deepEqual(unblockActionsOf({ stop: "low_confidence", valueKey: null }), [],
    "不传弃权原因 = 旧形状逐字节不变");
  const pool = {
    "@e1": { tag: "input", label: "" } as Elem,
    "@e2": { tag: "button", label: "Go" } as Elem,
    "@e3": { tag: "a", label: "More" } as Elem,
  };
  const forbidden = new Set(["@e2"]);
  const gate = { stop: "host_not_allowed" as const, offEnvelope: "http://away.test/x", reason: "navigation failed: net::ERR_NAME_NOT_RESOLVED" };
  const abstain = { pool_size: 3, asks: 1 };
  // ① 非低置信/信封/导航停因：即使 gate 与弃权事实都在场，也一个键都不出。
  for (const stop of ["needs_value", "budget_exceeded", "stuck_inert", "target_ambiguous",
    "off_task_page", "no_model_runtime", "browser_dead", "final_signal_held"] as const) {
    const facts = stopFactsOf({ stop, gate, modelAbstain: abstain, pool, forbidden });
    assert.deepEqual(facts, {}, `${stop} owns no stop-specific facts (old handoff shape unchanged)`);
    assert.deepEqual(topStopFacts(facts), {}, `${stop} projects no top-level facts`);
  }
  // ② 四项各自在对应停因出现在顶层。
  const low = stopFactsOf({ stop: "low_confidence", gate: null, modelAbstain: abstain, pool, forbidden });
  assert.deepEqual(low.observation, { pool_size: 3, forbidden: 1, empty_labels: 1 },
    "low_confidence carries the observation counts read from the pool");
  assert.deepEqual(low.model_abstain, abstain, "an explicit abstain rides with the observation");
  assert.deepEqual(stopFactKeysOf(topStopFacts(low)), ["observation", "model_abstain"],
    "both low-confidence facts are top-level");
  const noVote = stopFactsOf({ stop: "low_confidence", gate: null, modelAbstain: null, pool, forbidden });
  assert.deepEqual(stopFactKeysOf(topStopFacts(noVote)), ["observation"],
    "no abstain (the engine never got a choice) = observation counts only");
  assert.deepEqual(stopFactsOf({ stop: "host_not_allowed", gate, modelAbstain: null, pool, forbidden }),
    { off_envelope: "http://away.test/x" }, "the envelope stop carries the landing URL");
  assert.deepEqual(stopFactsOf({ stop: "unreachable", gate, modelAbstain: null, pool, forbidden }),
    { nav_error: gate.reason }, "the unreachable stop carries the original nav error");
  assert.deepEqual(stopFactsOf({ stop: "config_error", gate: { ...gate, reason: "navigation failed: net::ERR_UNSAFE_PORT" }, modelAbstain: null, pool, forbidden }),
    { nav_error: "navigation failed: net::ERR_UNSAFE_PORT" }, "the config-error stop carries it too");
  // ③ 文本项有界（超长裁到表界，不把一条 4000 字的浏览器原文塞进 Agent 上下文）。
  const longText = "x".repeat(4000);
  const bounded = topStopFacts({ nav_error: longText, off_envelope: longText });
  assert.equal(String(bounded["nav_error"]).length, HANDOFF_FACT_TEXT_MAX, "nav_error is bounded at the cap");
  assert.equal(String(bounded["off_envelope"]).length, HANDOFF_FACT_TEXT_MAX, "off_envelope is bounded at the cap");
  // ④ evidence 与顶层同源（同一份事实，两种可见面）。
  const base = {
    inertRun: 0, forbidden: new Set<string>(), ledgerEvidence: {}, framesExcluded: [],
    expectUrl: null, valueNeed: null, missedHint: null,
  };
  const evidence = handoffWhyEvidence({ ...base, stopFacts: low });
  assert.deepEqual(evidence["model_abstain"], abstain, "the abstain fact is in the evidence block");
  assert.deepEqual(evidence["observation"], low.observation, "the observation counts are in the evidence block");
  assert.equal(evidence["low_confidence_kind"], "model-unsure",
    "the classification still travels with the observation in evidence");
  assert.equal(handoffWhyEvidence({ ...base })["model_abstain"], undefined,
    "no stop facts = key absent in evidence (old shape unchanged)");
  // ⑤ 会话投影：顶层透传 + 只重建固定键 + 文本按表界裁剪。
  const head = { step_id: 2, goal_digest: "g", why_stuck: { summary: "s", evidence: {} }, what_would_unblock: [], evidence_refs: {}, url: "http://a.test/x" };
  const projected = projectHandoff({ stop_code: "low_confidence", ...head, ...topStopFacts(low) } as PilotHandoff);
  assert.deepEqual(projected["observation"], low.observation, "the engine projection keeps the observation counts");
  assert.deepEqual(projected["model_abstain"], low.model_abstain, "the engine projection keeps the abstain fact");
  const injected = projectHandoff({
    stop_code: "low_confidence", ...head,
    model_abstain: { pool_size: 1, asks: 1, extra: 9 } as unknown as { pool_size: number; asks: number },
    observation: { pool_size: 1, forbidden: 0, empty_labels: 0, extra: 9 } as unknown as ObservationFacts,
  } as PilotHandoff);
  assert.deepEqual(Object.keys(injected["model_abstain"] as object), ["pool_size", "asks"], "only the registered keys are projected");
  assert.deepEqual(Object.keys(injected["observation"] as object), ["pool_size", "forbidden", "empty_labels"],
    "the observation shape is rebuilt from its registered keys");
  const clipped = projectHandoff({ stop_code: "unreachable", ...head, nav_error: longText } as PilotHandoff);
  assert.equal(String(clipped["nav_error"]).length, HANDOFF_FACT_TEXT_MAX, "the engine projection clips the original text too");
  // ⑥ 至少两条非相关停因的**完整 JSON** 逐字节不变（顶层键集 + 键序都不引入新键）。
  const untouched = (stop: "needs_value" | "budget_exceeded"): string =>
    JSON.stringify(projectHandoff({ stop_code: stop, ...head, ...topStopFacts(stopFactsOf({ stop, gate, modelAbstain: abstain, pool, forbidden })) } as PilotHandoff));
  for (const stop of ["needs_value", "budget_exceeded"] as const) {
    assert.equal(untouched(stop), JSON.stringify({
      stop_code: stop, step_id: 2, goal_digest: "g", why_stuck: { summary: "s", evidence: {} },
      what_would_unblock: [], evidence_refs: {}, url: "http://a.test/x",
    }), `${stop} projects byte-identically to the shape without the stop facts`);
  }
  // ⑦ v7 低置信 top-k：纯函数按 score 降序产有界 `[{ref,label,score}]`；引擎投影只重建固定键
  //    并按表界裁剪（ref ≤24 / label ≤40），无信号 = 键不出现。
  const vote = { probs: { "@e3": 0.4, "@e1": 0.25, "@e2": 0.2 } };
  const picks = topPicksOf(vote, pool);
  assert.equal(picks?.[0]?.ref, "@e3", "top-k 按 score 降序（top1 在前）");
  assert.equal(picks?.[0]?.score, 0.4, "score 原样带上（交接面据此判断差在哪）");
  assert.equal(topPicksOf(null, pool), null, "无信号 = 不产 top-k（交接形状不变）");
  assert.equal(topPicksOf({ probs: {} }, pool), null, "空概率 = 不产 top-k");
  const unknown = topPicksOf({ probs: { "@zz": 0.5 } }, pool);
  assert.equal(unknown?.[0]?.label, "@zz", "池里没有的候选：label 退回 ref（不发明文案）");
  // 保留弃权槽不是候选：`<none>` 不能出现在 top_k（它是题面"都不推进"那一行，不是池内元素）；
  // 按 ref 字符串剔除，不按"ref 是否在池里"判。
  const abstainTop = topPicksOf({ probs: { "<none>": 0.98, "@e4": 0.01 } }, pool);
  assert.ok(abstainTop !== null && abstainTop.length === 1 && abstainTop[0]!.ref === "@e4",
    `top_k 剔除保留弃权槽（got ${JSON.stringify(abstainTop)}）`);
  assert.equal(topPicksOf({ probs: { "<none>": 0.98 } }, pool), null,
    "只有弃权槽有分 = 没有候选可报（不把 <none> 当候选）");
  const many = Array.from({ length: 9 }, (_, i) => ({ ref: `r${i}${"x".repeat(40)}`, label: "L".repeat(80), score: 0.123456 }));
  const projectedTop = projectHandoff({ stop_code: "low_confidence", ...head, top_k: many } as unknown as PilotHandoff);
  const topRows = projectedTop["top_k"] as Array<Record<string, unknown>>;
  assert.equal(topRows.length, 5, "引擎投影把 top-k 截到 5 条");
  assert.equal(String(topRows[0]!["ref"]).length, 24, "ref 按表界裁剪");
  assert.equal(String(topRows[0]!["label"]).length, 40, "label 按表界裁剪");
  assert.equal(topRows[0]!["score"], 0.123, "score 收敛到三位小数");
  assert.deepEqual(Object.keys(topRows[0]!), ["ref", "label", "score"], "只重建登记的固定键");
  assert.equal("top_k" in projectHandoff({ stop_code: "needs_value", ...head } as PilotHandoff), false,
    "非低置信交接不补 top_k（桥面也不补）");
}

/**
 * 现场定位键（值需求 / 落空点名 / 期望页）的纯函数面：只在对应情形出现、顶层有界、
 * 引擎投影只重建固定键。
 *
 * 钉四件事：① 缺省 = 三键都不出（两条非对应停因的**完整 JSON** 逐字节不变）；
 * ② 三项各自出现且形状固定；③ 文本项按表界裁剪；④ 投影只认固定键（多出的键与半截
 * 对象都不进投影），顶层与 evidence 同源。
 */
async function scenarioLocatorFactsPure(_origin: string): Promise<void> {
  const none = { expectUrl: null, valueNeed: null, missedHint: null };
  assert.deepEqual(topLocatorFacts(none), {}, "no locator fact = no top-level key");
  const head = {
    step_id: 2, goal_digest: "g", why_stuck: { summary: "s", evidence: {} },
    what_would_unblock: [], evidence_refs: {}, url: "http://a.test/x",
  };
  // ① 非对应情形逐字节不变：最宽的预声明（expect_url）也没有，投影键集与键序都不动。
  for (const stop of ["budget_exceeded", "target_ambiguous"] as const) {
    assert.equal(JSON.stringify(projectHandoff({ stop_code: stop, ...head, ...topHandoffFacts({}, none) } as PilotHandoff)),
      JSON.stringify({ stop_code: stop, ...head }),
      `${stop} projects byte-identically when no locator fact exists`);
  }
  // ② 三项各自出现（顶层，互不牵连）。
  const need = { target: "Search term", key: "Search term", ref: "e4" };
  assert.deepEqual(topLocatorFacts({ ...none, valueNeed: need }), { needs_value: need },
    "the value need alone is a top-level fact");
  assert.deepEqual(topLocatorFacts({ ...none, expectUrl: "/maps" }), { expect_url: "/maps" },
    "a declared expect_url is top-level on its own");
  assert.deepEqual(topLocatorFacts({ ...none, missedHint: "#nope" }),
    { resume_hint: { hint: "#nope", missed: true } }, "a missed hint is top-level with missed:true");
  // ③ 有界：三处文本都裁到表界（Agent 上下文里不放原始长文本）。
  const longText = "x".repeat(4000);
  const bounded = topLocatorFacts({
    expectUrl: longText, valueNeed: { target: longText, key: longText, ref: longText }, missedHint: longText,
  });
  assert.equal(String(bounded["expect_url"]).length, HANDOFF_FACT_TEXT_MAX, "expect_url is bounded at the cap");
  for (const text of Object.values(bounded["needs_value"] as Record<string, string>)) {
    assert.equal(text.length, HANDOFF_FACT_TEXT_MAX, "each value-need text is bounded at the cap");
  }
  assert.equal(String((bounded["resume_hint"] as Record<string, unknown>)["hint"]).length, HANDOFF_FACT_TEXT_MAX,
    "the missed hint is bounded too");
  // ④ 引擎投影只重建固定键。
  const dirty = projectHandoff({
    stop_code: "needs_value", ...head, expect_url: longText,
    needs_value: { ...need, sig: "SECRET", targetId: "s" } as unknown as PilotHandoff["needs_value"],
    resume_hint: { hint: "#nope", missed: true, extra: 1 } as unknown as PilotHandoff["resume_hint"],
  } as PilotHandoff);
  assert.deepEqual(Object.keys(dirty["needs_value"] as object), ["target", "key", "ref"],
    "only the registered value-need keys are projected");
  assert.deepEqual(Object.keys(dirty["resume_hint"] as object), ["hint", "missed"],
    "only the registered missed-hint keys are projected");
  assert.equal(String(dirty["expect_url"]).length, HANDOFF_FACT_TEXT_MAX,
    "the engine projection clips the declared URL too");
  const partial = projectHandoff({
    stop_code: "needs_value", ...head,
    needs_value: { target: "t", key: "k" } as unknown as PilotHandoff["needs_value"],
    resume_hint: { hint: "#nope", missed: false } as unknown as PilotHandoff["resume_hint"],
  } as PilotHandoff);
  assert.equal("needs_value" in partial, false, "a partial value need is not padded into a shape");
  assert.equal("resume_hint" in partial, false, "missed:false is not a missed hint (the bridge invents nothing)");
  // ⑤ 顶层与 evidence 同源（同一份事实，两种可见面）。
  const evidence = handoffWhyEvidence({
    inertRun: 0, forbidden: new Set<string>(), ledgerEvidence: {}, framesExcluded: [],
    expectUrl: "/maps", valueNeed: need, missedHint: "#nope",
  });
  assert.deepEqual(evidence["needs_value"], need, "the evidence block keeps the same value need");
  assert.deepEqual(evidence["resume_hint"], { hint: "#nope", missed: true }, "and the same missed hint");
  assert.equal(evidence["expect_url"], "/maps", "and the same declared URL");
}

/**
 * 现场事实三项（账本 / 禁选 / 池窗口）的顶层承载：`buildHandoff` 产出的顶层三键与
 * `why_stuck.evidence` 同名键同源；`projectHandoff` 按表界有界投影；无事实 = 键不出现。
 */
async function scenarioLiftedFactsPure(_origin: string): Promise<void> {
  const pool: Record<string, Elem> = {
    e0: { tag: "button", label: "Alpha" },
    e1: { tag: "a", label: "Beta" },
  };
  const ledger = new PilotLedger();
  for (const [i, label] of ["Alpha", "Beta", "Gamma"].entries()) {
    ledger.bump({ tag: "button", label: `target ${String(i)}` }, label, "no_change");
  }
  const forbidden = new Set(["e0", "e1", "e2"]);
  const produce = (a: { pool: Record<string, Elem> | null; forbidden: ReadonlySet<string>; ledger: PilotLedger }): Promise<Awaited<ReturnType<typeof buildHandoff>>> =>
    buildHandoff({
      stop: "stuck_inert", stepCount: 2, goal: "g",
      page: async () => null, evidenceRefs: async () => ({}),
      lastPool: a.pool, forbidden: a.forbidden, history: [], ledger: a.ledger, gate: null,
      modelAbstain: null, policyRefused: null, modalCovered: null, lastError: null, inertRun: 1,
      excludedFrames: [], expectUrl: null, valueNeed: null, missedHint: null, finalSignal: null,
    });
  // ① 同一份输入：顶层三键与证据块同名键逐值相等（同源，不是两套读数）。
  const built = (await produce({ pool, forbidden, ledger })).handoff;
  const evidence = built.why_stuck.evidence;
  assert.deepEqual(built.ledger, evidence["ledger"], "顶层 ledger 与证据块同源");
  assert.deepEqual(built.forbidden, evidence["forbidden"], "顶层 forbidden 与证据块同源");
  assert.deepEqual(built.pool_window, evidence["pool_window"], "顶层 pool_window 与证据块同源");
  assert.equal(built.ledger, evidence["ledger"], "顶层 ledger 直接取证据块同名键（同一对象）");
  assert.equal(built.pool_window, evidence["pool_window"], "顶层 pool_window 直接取证据块同名键（同一对象）");
  assert.equal((evidence["ledger"] as unknown[]).length, 3, "证据块保留同一份账本（三项仍在证据里）");
  assert.equal((evidence["forbidden"] as unknown[]).length, 3, "证据块保留同一份禁选集");
  const view = projectHandoff(built);
  assert.deepEqual(view["ledger"], built.ledger, "投影把账本带到顶层");
  assert.deepEqual(view["forbidden"], built.forbidden, "投影把禁选带到顶层");
  assert.deepEqual(view["pool_window"], built.pool_window, "投影把池窗口按三键重建到顶层");
  // ② 有界：账本 ≤8 / 禁选 ≤40（顶层与证据块同界）；池窗口固定三键。
  const many = new PilotLedger();
  for (let i = 0; i < 12; i += 1) {
    many.bump({ tag: "button", label: `row ${String(i)}` }, `row ${String(i)}`, "no_change");
  }
  const manyForbidden = new Set(Array.from({ length: 60 }, (_, i) => `e${String(i)}`));
  const poolWindow = { cap: POOL_CAP_ELEMENTS, pool_size: 31, at_cap: false };
  const rawEvidence = handoffWhyEvidence({
    inertRun: 0, forbidden: manyForbidden, ledgerEvidence: many.evidence(), framesExcluded: [],
    expectUrl: null, valueNeed: null, missedHint: null, poolWindow,
  });
  const lifted = topLiftedFacts(rawEvidence);
  assert.equal((rawEvidence["ledger"] as unknown[]).length, 8, "证据块账本 ≤8 条");
  assert.equal((rawEvidence["forbidden"] as unknown[]).length, 40, "证据块禁选 ≤40 条");
  assert.equal(lifted.ledger?.length, 8, "顶层账本 ≤8 条");
  assert.equal(lifted.forbidden.length, 40, "顶层禁选 ≤40 条");
  assert.deepEqual(lifted.ledger, rawEvidence["ledger"], "有界后的顶层账本与证据块同值");
  assert.deepEqual(lifted.forbidden, rawEvidence["forbidden"], "有界后的顶层禁选与证据块同值");
  assert.deepEqual(lifted.pool_window, rawEvidence["pool_window"], "顶层池窗口与证据块同值");
  // ③ 投影只重建固定键：超界截到表列、畸形行/半截对象不进投影、多出的键不进投影。
  const dirty = projectHandoff({
    stop_code: "stuck_inert", step_id: 1, goal_digest: "g",
    why_stuck: { summary: "s", evidence: {} }, what_would_unblock: [], evidence_refs: {}, url: "u",
    ledger: [
      ...Array.from({ length: 12 }, (_, i) => ({ desc: `t${String(i)}`, tries: i, last_outcome: "changed", extra: "SECRET" })),
      { desc: "incomplete" },
    ],
    forbidden: [...Array.from({ length: 60 }, (_, i) => `e${String(i)}`), 42],
    pool_window: { cap: 64, pool_size: 30, at_cap: false, extra: 1 },
  } as unknown as PilotHandoff);
  const dirtyLedger = dirty["ledger"] as Array<Record<string, unknown>>;
  assert.equal(dirtyLedger.length, 8, "投影把账本截到 8 条");
  assert.deepEqual(Object.keys(dirtyLedger[0]!), ["desc", "tries", "last_outcome"], "账本行只重建登记的三键");
  const dirtyForbidden = dirty["forbidden"] as unknown[];
  assert.equal(dirtyForbidden.length, 40, "投影把禁选截到 40 条");
  assert.equal(dirtyForbidden.every((r) => typeof r === "string"), true, "非字符串条目被剔除");
  assert.deepEqual(Object.keys(dirty["pool_window"] as object), ["cap", "pool_size", "at_cap"],
    "池窗口只重建登记的三键");
  // ④ 无事实 = 键不出现（不补默认值）；禁选集恒在（空集如实给 []）。
  const bare = await produce({ pool: null, forbidden: new Set(), ledger: new PilotLedger() });
  assert.deepEqual(bare.handoff.forbidden, [], "空禁选集如实给 []");
  assert.equal("ledger" in bare.handoff, false, "无记账 = 顶层不出现 ledger");
  assert.equal("pool_window" in bare.handoff, false, "无池 = 顶层不出现 pool_window");
  const bareView = projectHandoff(bare.handoff);
  assert.deepEqual(bareView["forbidden"], [], "空禁选集投影仍给 []");
  assert.equal("ledger" in bareView, false, "无账本 = 投影不补 ledger");
  assert.equal("pool_window" in bareView, false, "无池 = 投影不补 pool_window");
  const partial = projectHandoff({
    stop_code: "budget_exceeded", step_id: 1, goal_digest: "g",
    why_stuck: { summary: "s", evidence: {} }, what_would_unblock: [], evidence_refs: {}, url: "u",
    ledger: [{ desc: "incomplete" }], forbidden: "not-an-array", pool_window: { cap: 64, pool_size: 2 },
  } as unknown as PilotHandoff);
  for (const key of ["ledger", "forbidden", "pool_window"]) {
    assert.equal(key in partial, false, `半截 ${key} 不进投影（不补齐成形状）`);
  }
  assert.deepEqual(topLiftedFacts({ forbidden: [] }), { forbidden: [] },
    "无账本/无池只留禁选键（空集）");
}

/**
 * 决策桩：按剧本回一条 OpenAI Decisions 形状的答案（`null` = 空答案表）。
 * 只服务本 lane 的"模型说不行 / 模型没答"两个对照臂——不启模型、不外呼。
 */
async function startDecisionStub(answer: Record<string, unknown> | null): Promise<{ origin: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    if (new URL(req.url ?? "/", "http://127.0.0.1").pathname !== "/v1/decisions") {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ answers: answer === null ? [] : [answer] }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}/v1/decisions`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * 观察等待场景的决策桩（OpenAI Decisions 协议）：题面里有目标行才投票，否则明确弃权。
 * 两臂由**同一个桩按题面事实**回答——首问时目标还藏着（题面没有它）→ 弃权；等待后重问时
 * 目标已可见 → 命中。不是按请求序号预设答案，因此"首问就看见目标"会让断言响亮失败。
 */
async function startGoalDecisionStub(target: string): Promise<{ origin: string; asks: () => number; close(): Promise<void> }> {
  let asks = 0;
  const server = http.createServer((req, res) => {
    let buf = "";
    req.on("data", (c) => { buf += c; });
    req.on("end", () => {
      asks += 1;
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(buf) as Record<string, unknown>; } catch { /* 坏请求按弃权回 */ }
      const questions = Array.isArray(body["questions"]) ? body["questions"] as Array<Record<string, unknown>> : [];
      const act = (questions.find((q) => q["name"] === "act") ?? {}) as Record<string, unknown>;
      const choices = Array.isArray(act["choices"]) ? act["choices"] as Array<Record<string, unknown>> : [];
      const hit = choices.find((c) => String(c["description"] ?? "").toLowerCase().includes(target));
      const ref = typeof hit?.["value"] === "string" ? hit["value"] as string : "";
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ answers: [{
        type: "choice", name: "act",
        choice: ref === "" ? "none" : ref,
        confidence: ref === "" ? 0.98 : 0.9,
        probabilities: ref === "" ? [{ value: "<none>", probability: 0.98 }] : [{ value: ref, probability: 0.9 }],
      }] }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}/v1/decisions`,
    asks: () => asks,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * `low_confidence` 的两个顶层事实（运行时面，真决策桩）：模型**看了 N 个候选说不行**与
 * **引擎根本没拿到选择**同落一个码，只有顶层 `model_abstain` 能把它们分开；`observation`
 * 给出池计数（档位在 `low_confidence_kind`，没有计数就无从核对档位说的是不是真的）。
 *
 * 两个臂停因码相同、分类相同——差异只在 `model_abstain` 有没有出现，这正是它存在的理由。
 */
async function scenarioLowConfidenceFacts(origin: string): Promise<void> {
  const base = { url: `${origin}/home.html`, goal: "zerblonix frobnicate", maxSteps: 2 };
  // ① 模型显式弃权（choice:"none"）：顶层带 observation + model_abstain。
  // 概率头也带弃权槽（保留槽 `<none>` 0.98 / 最高候选 0.01）：摘要带分数、top_k 剔除保留槽
  // 两件事都在同一次真决策桩里被钉住（不是只在纯函数里成立）。
  const abstainStub = await startDecisionStub({
    type: "choice", name: "act", choice: "none", confidence: 0.98,
    probabilities: [
      { value: "<none>", probability: 0.98 },
      { value: "e999", probability: 0.01 },
    ],
  });
  const voted = await boot(base, abstainStub.origin);
  try {
    assert.equal(await voted.rt.drive(), "low_confidence", "an explicit abstain is still a low-confidence stop");
    const h = lastHandoff(voted.events);
    const factKeys = stopFactKeysOf(h);
    assert.ok(factKeys.includes("observation") && factKeys.includes("model_abstain"),
      `an abstain carries both low-confidence facts (got ${JSON.stringify(factKeys)})`);
    assert.ok(factKeys.includes("top_k"),
      "the model's score distribution reaches top_k when the provider reports probabilities");
    const counts = h["observation"] as { pool_size: number; forbidden: number; empty_labels: number };
    const abstained = h["model_abstain"] as { pool_size: number; asks: number };
    assert.equal(h["low_confidence_kind"], "model-unsure", "candidates were available, so the model is the bottleneck");
    assert.deepEqual(Object.keys(counts), ["pool_size", "forbidden", "empty_labels"], "the counts are the registered shape");
    assert.equal(abstained.pool_size, counts.pool_size,
      "the abstain pool size is the same reading as the observation count (one pool, not two)");
    assert.ok(abstained.asks >= 1, "an abstain costs at least one model ask");
    const summary = String((h["why_stuck"] as Record<string, unknown>)["summary"]);
    // 弃权摘要 = 模型明确弃权 + 候选数（与 observation 同一份读数）+ 票面分数 + 方向
    // （池里有可用候选、无到站证据）——先看池里有没有目标元素；"给分低于闸门"与
    // "该调题面或换问法"是非弃权 model-unsure 的措辞，显式弃权不照搬。
    assert.ok(summary.includes(`${counts.pool_size} 候选不推进`),
      `the summary's candidate count agrees with the observation counts (got ${summary})`);
    assert.ok(summary.includes("模型明确弃权"), `the abstain is attributed to the model (got ${summary})`);
    assert.ok(summary.includes("先看池里有没有目标元素"),
      `a model-unsure abstain first asks whether the goal is in the pool (got ${summary})`);
    assert.equal(summary.includes("该调题面或换问法"), false,
      `an abstain does not assert prompt tuning as the sole cause (got ${summary})`);
    assert.equal(summary.includes("先核对是否已达成"), false,
      `the old default direction is gone for an unreachable goal (got ${summary})`);
    assert.equal(summary.includes("给分低于闸门"), false,
      "an explicit abstain does not read as 'below the gate' (that wording is for the non-abstain path)");
    assert.ok(summary.includes("0.98") && summary.includes("0.01"),
      `the abstain summary keeps both scores (got ${summary})`);
    // 运行期接线：handoff 把同一份 observation 的低置信档位传进 unblock，模型弃权 + 可用候选
    // 走可核对的双分支（在池里 → resume{goal} 细化题面；不在池里 → 换入口/页面/会话，含 headful）。
    const hints = h["what_would_unblock"] as string[];
    assert.ok(Array.isArray(hints) && hints.some((x) => x.includes("先看 top-k/池里有没有目标本身")),
      `the runtime handoff asks the caller to check whether the goal is in the pool (got ${JSON.stringify(hints)})`);
    assert.ok(Array.isArray(hints) && hints.some((x) => x.includes("resume{goal}") && x.includes("细化题面")),
      `the runtime handoff routes a model-unsure abstain to refine hints (got ${JSON.stringify(hints)})`);
    assert.ok(hints.some((x) => x.includes("不在 → 目标不在当前页") && x.includes("换入口/换页面/换会话")
      && x.includes("open{headful:true}")),
      `the not-in-pool branch offers changing entry/page/session, including open{headful:true} (got ${JSON.stringify(hints)})`);
    assert.equal(hints.join(" ").includes("该调题面或换问法"), false,
      "the runtime unblock does not assert prompt tuning as the sole cause");
    assert.equal(hints.join(" ").includes("不是把目标换个说法"), false,
      "pool is not the bottleneck here: the old 'not a rewording' advice is gone");
    assert.ok(hints.some((x) => x.includes("已达成") && x.includes("finish")),
      "the refine hint keeps the already-reached safety net (declare the signal, then finish)");
    assert.ok(hints.every((x) => x.length <= 200),
      "every runtime unblock hint fits the bridge item cap (200 chars)");
    // 保留弃权槽不是候选：`top_k` 是给 Agent 的候选证据，不能把 `<none>` 混进去。
    const topK = h["top_k"] as Array<{ ref: string }> | undefined;
    assert.ok(Array.isArray(topK) && topK.length === 1 && topK[0]!.ref === "e999",
      `top_k never lists the reserved abstain slot (got ${JSON.stringify(topK)})`);
    const view = projectHandoff(h as unknown as PilotHandoff);
    assert.deepEqual(view["model_abstain"], abstained, "the session projection passes the abstain fact through");
    assert.deepEqual(view["observation"], counts, "and the observation counts");
    // 池窗口事实与 observation 同一份读数：证据块记 at_cap:false，交接块顶层与证据块同源；
    // 桥面只投影顶层，所以同一事实必须同时出现在顶层与 `projectHandoff` 视图里。
    const evidence = lastHandoffEvidence(voted.events);
    assert.deepEqual(evidence["pool_window"], { cap: POOL_CAP_ELEMENTS, pool_size: counts.pool_size, at_cap: false },
      "未触帽的池：证据里 at_cap:false，pool_size 与观测体检同一份读数");
    assert.deepEqual(h["pool_window"], evidence["pool_window"],
      "池窗口是交接块顶层事实（与证据块同名键同源）");
    assert.deepEqual(view["pool_window"], evidence["pool_window"],
      "会话投影把池窗口带到顶层（桥面只投影顶层）");
    assert.deepEqual(h["forbidden"], evidence["forbidden"],
      "禁选 ref 顶层与证据块同源（本步未禁选 = 空数组）");
    assert.deepEqual(view["forbidden"], evidence["forbidden"], "会话投影保留禁选 ref");
    assert.equal("ledger" in h, false, "无记账时顶层不出现 ledger（不补空数组）");
    assert.equal("ledger" in evidence, false, "无记账时证据块同样不出现 ledger");
    assert.equal("evicted" in (evidence["pool_window"] as Record<string, unknown>), false,
      "被逐出数不可得（抽取面不回传 slice 前的行数）⇒ 字段缺席，不拿近似值冒充");
    await voted.rt.finish(null);
    const end = voted.events.filter((e) => e["type"] === "pilot_end").pop();
    assert.ok(end !== undefined, "the terminal summary is emitted");
    assert.equal(abstained.asks, end!["model_asks"], "the ask count agrees with the run summary");
  } finally {
    await voted.rt.closeBrowser();
    await abstainStub.close();
  }
  // ② 引擎没拿到选择（空答案表）：同一个码同一个档位，但**没有** model_abstain。
  const quietStub = await startDecisionStub(null);
  const quiet = await boot(base, quietStub.origin);
  try {
    assert.equal(await quiet.rt.drive(), "low_confidence", "no answer from the model is the same stop code");
    const h = lastHandoff(quiet.events);
    assert.deepEqual(stopFactKeysOf(h), ["observation"], "no choice from the model = counts only, no abstain fact");
    assert.equal(h["low_confidence_kind"], "model-unsure", "same classification: only the abstain fact separates the two arms");
    assert.equal("model_abstain" in projectHandoff(h as unknown as PilotHandoff), false,
      "the session projection invents nothing the engine did not give");
    // 非弃权的 model-unsure 仍走 LOW_CONFIDENCE_DIRECTION 完整原文（"给分低于闸门"在那里是对的）。
    const quietSummary = String((h["why_stuck"] as Record<string, unknown>)["summary"]);
    assert.ok(quietSummary.includes("给分低于闸门") && quietSummary.includes("该调题面或换问法"),
      `non-abstain model-unsure keeps the original direction text (got ${quietSummary})`);
    assert.equal(quietSummary.includes("模型明确弃权"), false, "no model_abstain fact = no explicit-abstain wording");
    await quiet.rt.finish(null);
  } finally {
    await quiet.rt.closeBrowser();
    await quietStub.close();
  }
}

/**
 * 结束态可见性纯函数（evidence-only）：`weakPicksFrom` 只收 **model** 票且 `conf < DEFAULT_CONF_FLOOR`
 * （全局缺省刻度），有界 ≤6、无票 = undefined（旧交接形状不变）；`conf_floor` 由终态摘要给出。
 * 不判错、不阻断——这里只钉"票面事实怎么筛"，不钉"应不应该回退"（那是调用方的声明信号）。
 */
async function scenarioWeakPicksPure(_origin: string): Promise<void> {
  const picks = weakPicksFrom([
    { step: 1, target: "Rating 4.5+", picked_by: "model", conf: 0.88 },
    { step: 2, target: "Rating 4.0", picked_by: "model", conf: 0.24 },
    { step: 3, target: "Open 24 hours", picked_by: "rule", conf: 0.1 },
  ]);
  assert.deepEqual(picks, [{ step: 2, target: "Rating 4.0", conf: 0.24, picked_by: "model" }],
    "only model votes below the default floor are reported (rules and high-confidence votes never are)");
  assert.equal(weakPicksFrom([]), undefined, "no driving history = no key (old shape unchanged)");
  assert.equal(weakPicksFrom([{ step: 1, target: "x", picked_by: "model", conf: 0.88 }]), undefined,
    "an empty weak set is undefined, not an empty array");
  assert.equal(weakPicksFrom([{ step: 1, target: "x", picked_by: "model", conf: DEFAULT_CONF_FLOOR }]), undefined,
    "the threshold is strict (< floor): a vote exactly at the floor is not weak");
  const many = Array.from({ length: 9 }, (_, i) => ({
    step: i + 1, target: `t-${String(i)}`, picked_by: "model" as const, conf: 0.1,
  }));
  const bounded = weakPicksFrom(many);
  assert.ok(bounded !== undefined && bounded.length === 6, "weak_picks are bounded to 6");
  assert.equal(bounded[0]!.step, 4, "the most recent weak picks are kept");
  assert.deepEqual(weakPicksFrom([{ step: 1, target: "x", picked_by: "model", conf: 0.3 }], { floor: 0.4 }),
    [{ step: 1, target: "x", conf: 0.3, picked_by: "model" }],
    "an explicit floor overrides the documented default");
  const long = weakPicksFrom([{ step: 1, target: "x".repeat(200), picked_by: "model", conf: 0.1 }]);
  assert.ok(long !== undefined && long[0]!.target.length <= 40, "the target is bounded like the driving trace");
}

/** 任务页漂移：--expect-url 不含当前 URL → 确定性 off_task_page；redirect 回任务页即恢复。 */
async function scenarioOffTaskPage(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/home.html`, goal: "zerblonix frobnicate", expectUrl: "/home.html", maxSteps: 3,
  });
  try {
    // 同 host 改道到非任务页（信封允许，但任务页约束不允许）。
    assert.equal(await rt.handleLine(`{"cmd":"redirect","url":"${origin}/detail.html"}`), "drive");
    const stop = await rt.drive();
    assert.equal(stop, "off_task_page", "URL drift is a deterministic stop");
    const handoff = events.find((e) => e["type"] === "handoff") as Record<string, unknown> | undefined;
    assert.ok(handoff !== undefined, "handoff projected for the drift stop");
    const h = handoff!["handoff"] as Record<string, unknown>;
    assert.equal(h["stop_code"], "off_task_page");
    const ev = (h["why_stuck"] as Record<string, unknown>)["evidence"] as Record<string, unknown>;
    assert.equal(ev["expect_url"], "/home.html", "handoff carries the declared task page");
    assert.ok((h["what_would_unblock"] as string[]).some((w) => w.includes("redirect")), "unblock says redirect back");
    // redirect 回任务页 = 守卫放行（不再 off_task_page）。
    assert.equal(await rt.handleLine(`{"cmd":"redirect","url":"${origin}/home.html"}`), "drive");
    const next = await rt.drive();
    assert.notEqual(next, "off_task_page", "back on the task page the guard releases");
    await rt.finish(null);
  } finally {
    await rt.closeBrowser();
  }
}

/** frame 准入显式信号：被 hosts 信封排除的跨源 iframe → handoff 证据 + "加入 hosts" 建议。 */
async function scenarioFrameExcluded(origin: string): Promise<void> {
  const child = await startFixtureServer("127.0.0.2");
  const host = http.createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (p === "/frame-host.html") {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(`<!doctype html><html><body><iframe src="${child.origin}/home.html" width="400" height="300"></iframe></body></html>`);
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });
  await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
  const hostOrigin = `http://127.0.0.1:${(host.address() as { port: number }).port}`;
  void origin;
  const { rt, events } = await boot({
    // 信封显式声明：本场景断言的正是「声明了 hosts 之后跨源 frame 被排除」。
    url: `${hostOrigin}/frame-host.html`, goal: "zerblonix frobnicate", maxSteps: 2, hosts: ["127.0.0.1"],
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 800));   // 等跨源 iframe 载入
    const stop = await rt.drive();
    assert.equal(stop, "low_confidence", "no model candidate inside the excluded frame ⇒ honest stop");
    const handoff = events.find((e) => e["type"] === "handoff") as Record<string, unknown> | undefined;
    assert.ok(handoff !== undefined, "handoff projected");
    const h = handoff!["handoff"] as Record<string, unknown>;
    const ev = (h["why_stuck"] as Record<string, unknown>)["evidence"] as Record<string, unknown>;
    const frames = ev["frames_excluded"] as Array<{ origin?: string }> | undefined;
    assert.ok(Array.isArray(frames) && frames.some((f) => f.origin === child.origin), "excluded frame origin is explicit evidence");
    assert.ok((h["what_would_unblock"] as string[]).some((w) => w.includes("hosts") && w.includes(child.origin)),
      "unblock names the origin to add to hosts");
    await rt.finish(null);
  } finally {
    await rt.closeBrowser();
    await new Promise<void>((resolve) => host.close(() => resolve()));
    await child.close();
  }
}

/**
 * attach seam（宿主会话内托管 pilot 的前置缝）：注入会话 + 跳过启动导航 + 不关闭宿主浏览器。
 * 断言三件事：started 带 attached:true 且**没有重新导航**；驾驶跑在注入的同一 page 上并到达
 * final_signal；`closeBrowser()`（ownsSession:false）后宿主 page 仍可 evaluate。
 */
async function scenarioAttachSession(origin: string): Promise<void> {
  const env = laneEnv();
  const session = await browserSession(true);
  try {
    const homeUrl = `${origin}/home.html`;
    await session.page.goto(homeUrl, { waitUntil: "domcontentloaded" });
    // 非附着路径的起步导航唯一入口是 page.goto：计数即「没有重新导航」的直接证据
    // （点击导航由执行器发出，不经过这个方法）。
    const page = session.page;
    const realGoto = page.goto.bind(page);
    let gotoCalls = 0;
    page.goto = async (...args: Parameters<typeof realGoto>) => {
      gotoCalls += 1;
      return await realGoto(...args);
    };

    const events: SinkEvent[] = [];
    const sink: PilotSink = { respond: (obj) => { events.push(obj as SinkEvent); } };
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-out-"));
    const rt = new PilotRuntime({
      url: homeUrl, goal: "Open the detail page",
      finalSignal: { url_contains: "detail.html" }, maxSteps: 3,
      sessionFactory: async () => session, ownsSession: false, skipStartNavigation: true,
      env, outDir,
    }, sink);
    await rt.start();
    const started = events.find((e) => e["type"] === "started");
    assert.ok(started !== undefined, "attach start emits started");
    assert.equal(started!["ok"], true, "the attached page is inside the hosts envelope");
    assert.equal(started!["attached"], true, "started marks the attach mode");
    assert.equal(started!["url"], homeUrl, "started reports the host page as-is");
    assert.equal(gotoCalls, 0, "attach start must not navigate");
    assert.equal(await rt.page(), page, "pilot drives the injected session page");
    const stop = await rt.drive();
    assert.equal(stop, "final_signal_held", "driving the attached page reaches the declared signal");
    const drives = drivesOf(events);
    assert.equal(drives.length, 1, "one driving step on the host page");
    assert.equal(drives[0]!["picked_by"], "rule", "zero-model rule pick");
    assert.ok(String(drives[0]!["url"]).includes("detail.html"), "the click navigated the host page");
    assert.equal(gotoCalls, 0, "driving uses page controls, never a fresh start navigation");
    await rt.finish(null);
    const end = events.find((e) => e["type"] === "pilot_end");
    assert.ok(end !== undefined, "single terminal line exists");
    assert.equal(end!["attached"], true, "terminal summary carries attached (additive)");
    assert.equal(end!["stop_code"], "final_signal_held");
    await rt.closeBrowser();
    const title = await page.evaluate(
      () => (globalThis as unknown as { document: { title: string } }).document.title,
    );
    assert.ok(typeof title === "string" && title.includes("pilot"), "host page survives rt.closeBrowser()");

    // 信封不合规的附着 = 结构化 config_error（不抛裸栈、不驾驶）；宿主页仍存活。
    const badEvents: SinkEvent[] = [];
    const badRt = new PilotRuntime({
      url: homeUrl, goal: "Open the detail page", hosts: ["not-the-host.invalid"],
      sessionFactory: async () => session, ownsSession: false, skipStartNavigation: true,
      env, outDir,
    }, { respond: (obj) => { badEvents.push(obj as SinkEvent); } });
    await badRt.start();
    const badStarted = badEvents.find((e) => e["type"] === "started");
    assert.ok(badStarted !== undefined, "attach start is always a structured line");
    assert.equal(badStarted!["ok"], false);
    assert.equal(badStarted!["code"], "config_error", "an out-of-envelope attach page is a config error, not a throw");
    assert.equal("attached" in badStarted!, false, "a failed start does not claim the attach mode");
    assert.equal(await badRt.drive(), null, "a config error ends the driving loop before any action");
    assert.equal(gotoCalls, 0, "a failed attach start must not navigate either");
  } finally {
    await session.close();
  }
}

/**
 * 值键漂移纯函数：稳定身份（name/id）跨轮不变 ⇒ 记录值可回放到本轮键；身份变了 ⇒ 不回放（不粘）。
 */
async function scenarioValueDriftPure(_origin: string): Promise<void> {
  const s: Record<string, string> = { "Search term": "amber" };
  const el = { tag: "input", label: "", name: "q", id: "ucc-1" } as Elem;
  // 稳定身份：name 优先于 id（表单提交身份比文档句柄稳）；两者皆空 = 不声称同一控件。
  assert.equal(valueTargetIdOf({ tag: "input", label: "x", name: "q", id: "a" } as Elem), "input\u0000name:q");
  assert.equal(valueTargetIdOf({ tag: "input", label: "x", id: "a" } as Elem), "input\u0000id:a");
  assert.equal(valueTargetIdOf({ tag: "input", label: "x" } as Elem), null,
    "only a tag = no proveable identity (fail-closed: never replay across it)");
  const pool = { e1: el, e2: { tag: "input", label: "", name: "q" } as Elem };
  assert.equal(countValueTargetId(pool, "input\u0000name:q"), 2,
    "two controls with the same name are not distinguishable; the count gates the replay");

  // ① 直接命中：本轮键在值袋里（既有语义，逐字节不变）。
  const direct = bindValueFor({
    slots: { "Search term": "amber" }, el: { tag: "input", label: "Search term", name: "q" } as Elem,
    pool: { e1: { tag: "input", label: "Search term", name: "q" } as Elem }, prev: null,
    need: valueNeedOf({ tag: "input", label: "Search term", name: "q" } as Elem, "e1"),
  });
  assert.equal(direct.kind, "ready");
  assert.equal(direct.value, "amber");
  assert.equal(direct.drift, null, "a direct key hit records no drift fact");

  // ② name/id 精确别名：预声明 `--slots q=…`（表单身份，不是可读标签）命中，不扩建子串语义。
  assert.equal(valueAliasKeyOf(el, { q: "amber" }), "q", "an exact name matches a declared slot key");
  assert.equal(valueAliasKeyOf(el, { note: "amber" }), null, "the alias face is exact-only (no substring)");
  const alias = bindValueFor({
    slots: {}, el, pool: { e1: el }, prev: null, need: valueNeedOf(el, "e1"),
  });
  assert.equal(alias.kind, "needs_value", "an empty bag has no alias to hit");
  assert.equal(valueAliasKeyOf(el, { "ucc-1": "amber" }), "ucc-1", "the id is the second alias candidate");

  // ③ 漂移回放：同一控件本轮键从 label 变 name（label 丢失）⇒ 记录值回放到本轮键。
  const prev = valueNeedOf({ tag: "input", label: "Search term", name: "q" } as Elem, "e1");
  const drift = bindValueFor({ slots: s, el, pool: { e1: el }, prev, need: valueNeedOf(el, "e1") });
  assert.equal(drift.kind, "ready", "the recorded value replays onto the current key");
  assert.equal(drift.value, "amber");
  assert.deepEqual(drift.drift, { from: "Search term", to: "q" }, "the drift fact names both keys (never the value)");
  assert.equal(s["q"], "amber", "the replay writes the current key (the action面 then consumes it)");
  assert.equal(s["Search term"], "amber", "the recorded key is kept (no destructive rewrite)");

  // ④ 身份明确不同 = 不回放（值不跟到另一个控件），只记 stale 事实。
  const other = { tag: "input", label: "Note", name: "note" } as Elem;
  const stale = bindValueFor({
    slots: { "Search term": "amber" }, el: other, pool: { e1: other }, prev, need: valueNeedOf(other, "e1"),
  });
  assert.equal(stale.kind, "needs_value", "a different control never inherits the recorded value");
  assert.deepEqual(stale.stale, { from: "Search term", to: "Note" }, "the stale fact names the keys only");
  assert.equal("note" in s, false, "nothing leaked into the new control's key");

  // ⑤ 同 name 多控件（池内不唯一）= 证明不了「哪个要值」⇒ 不回放。
  const pool2 = { e1: el, e2: { tag: "input", label: "", name: "q", id: "ucc-2" } as Elem };
  const ambiguous = bindValueFor({
    slots: { "Search term": "amber" }, el, pool: pool2, prev, need: valueNeedOf(el, "e1"),
  });
  assert.equal(ambiguous.kind, "needs_value", "a non-unique identity is not enough evidence to replay");

  // ⑥ 本轮键已有值 ⇒ 键命中档直接消费它（回放不覆盖已有值，两条值来源不打架）。
  const existing = bindValueFor({
    slots: { "Search term": "amber", q: "other" }, el, pool: { e1: el }, prev, need: valueNeedOf(el, "e1"),
  });
  assert.equal(existing.kind, "ready", "the key already present in the bag wins (no replay overwrite)");
  assert.equal(existing.value, "other", "the declared value at the current key is used, not the recorded one");
}

/**
 * 值键漂移（真链路）：首轮 `needs_value` 记 label 键 → 裸字符串 resume 值进值袋 → 次轮抽池该输入
 * label 丢失（真实站点上 label 由第三方 UI 状态动态给出/撤销，规则面再也匹配不到它的词面）⇒
 * 只点名目标、**不重发值**，记录值凭 name/id 稳定身份回放到本轮键，值落地且到达。
 */
async function scenarioNeedsValueKeyDrift(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/home.html`, goal: "Search term",
    finalSignal: { css_value_equals: ["#q", "amber"] }, maxSteps: 6,
  });
  try {
    assert.equal(await rt.drive(), "needs_value", "the first round needs a value");
    const need = lastHandoffEvidence(events)["needs_value"] as Record<string, unknown>;
    assert.equal(need["key"], "Search term", "the first handoff keys the need by the readable label");
    assert.equal(await rt.handleLine('{"cmd":"resume","value":"amber"}'), "drive");
    assert.equal(rt.slots["Search term"], "amber", "a bare string binds to the recorded key");

    // 抽池形状变化：同一 input 的 label 消失（规则面已无法再靠词面匹配它）。
    const page = await rt.page();
    await page.evaluate(((sel: string) => {
      const d = (globalThis as unknown as { document: {
        querySelector(s: string): { removeAttribute(a: string): void } | null } }).document;
      d.querySelector(sel)?.removeAttribute("aria-label");
    }) as unknown, "#q");

    // 次轮：词面命中不了 ⇒ 决策源不可达如实停；交接重开，记录值需求仍在。
    // 次轮：词面已匹配不到该目标 ⇒ 不可能自动到达（停因具体码取决于决策源降级档）。
    const secondStop = await rt.drive();
    assert.notEqual(secondStop, "final_signal_held", "the drifted target is not reached without the recorded value");
    assert.equal(drivesOf(events).length, 0, "nothing executed before the value replay");
    // 只点名目标（hint 不带值）：值只能来自上一轮记录 —— 正是漂移回放要证明的那条路。
    assert.equal(await rt.handleLine('{"cmd":"resume","hint":"#q"}'), "drive");
    assert.equal(await rt.drive(), "final_signal_held", "the recorded value replays onto the drifted key and arrives");
    const drives = drivesOf(events);
    assert.equal(drives.length, 1, "exactly one fill executed (the label-less round executed none)");
    const drift = drives[0]!["value_target_drift"] as Record<string, unknown> | undefined;
    assert.deepEqual(drift, { from: "Search term", to: "q" }, "the drive line carries the drift fact (keys only)");
    assert.equal(await pageValue(rt, "#q"), "amber", "the value landed on the real input");
    assert.equal(rt.slots["q"], "amber", "the replay wrote the current key into the bag");
    assert.equal(rt.valueNeed, null, "the value was consumed (no need left open)");
  } finally {
    await rt.closeBrowser();
  }
}

/**
 * 驾驶面的**导航信封**：动作把页面带出 hosts ⇒ `host_not_allowed`（与 run 面 hostGate 同一判定），
 * 交接块带 `off_envelope` 落地 URL，解锁建议指向 redirect。
 *
 * 造法同 frame 场景：同一台服务器绑两个 host（127.0.0.1 / 127.0.0.2）——信封按 hostname 判，
 * 端口不算跨源。入口在信封内，点一下跳到信封外。
 */
async function scenarioHostEnvelope(origin: string): Promise<void> {
  void origin;
  const away = await startFixtureServer("127.0.0.2");
  const here = http.createServer((req, res) => {
    if (new URL(req.url ?? "/", "http://127.0.0.1").pathname === "/envelope.html") {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>envelope</title></head><body>
        <main><a id="escape" href="${away.origin}/home.html">Cross host page</a></main></body></html>`);
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });
  await new Promise<void>((resolve) => here.listen(0, "127.0.0.1", resolve));
  const hereOrigin = `http://127.0.0.1:${(here.address() as { port: number }).port}`;
  // driver:"agent" = 每步由 Agent 点名（resume 无需先开交接），本场景不花模型票。
  const { rt, events } = await boot({
    url: `${hereOrigin}/envelope.html`, goal: "zerblonix frobnicate", hosts: ["127.0.0.1"], maxSteps: 3,
    driver: "agent",
  });
  try {
    assert.equal(await rt.handleLine(`{"cmd":"resume","hint":"Cross host page"}`), "drive");
    const stop = await rt.drive();
    assert.equal(stop, "host_not_allowed", "walking out of the hosts envelope is a deterministic stop");
    const handoff = events.find((e) => e["type"] === "handoff") as Record<string, unknown> | undefined;
    assert.ok(handoff !== undefined, "handoff projected for the envelope stop");
    const h = handoff!["handoff"] as Record<string, unknown>;
    const ev = (h["why_stuck"] as Record<string, unknown>)["evidence"] as Record<string, unknown>;
    assert.ok(String(ev["off_envelope"] ?? "").startsWith(away.origin), "handoff names the URL that left the envelope");
    assert.ok((h["what_would_unblock"] as string[]).some((w) => w.includes("redirect")), "unblock says redirect back inside");
    // 顶层同源（桥面丢 evidence，只有顶层到得了 Agent）：真实 URL + 只此一键。
    assert.ok(String(h["off_envelope"] ?? "").startsWith(away.origin),
      "the landing URL is a top-level fact (the bridge drops why_stuck.evidence wholesale)");
    assert.doesNotThrow(() => new URL(String(h["off_envelope"])), "the top-level off_envelope is a real URL");
    assert.deepEqual(stopFactKeysOf(h), ["off_envelope"], "an envelope stop carries only the envelope fact");
    const view = projectHandoff(h as unknown as PilotHandoff);
    assert.equal(view["off_envelope"], h["off_envelope"], "the session projection passes it through unchanged");
    // 同一信封内改道 = 不再拦（守卫只对信封外生效）。
    assert.equal(await rt.handleLine(`{"cmd":"redirect","url":"${hereOrigin}/envelope.html"}`), "drive");
    assert.notEqual(await rt.drive(), "host_not_allowed", "back inside the envelope the gate releases");
    await rt.finish(null);
  } finally {
    await rt.closeBrowser();
    await new Promise<void>((resolve) => here.close(() => resolve()));
    await away.close();
  }
}

/**
 * 信封只来自声明（纯构造面）：未声明/null/[]/全空串 = `hosts === null`（不设防），
 * 显式声明原样生效。取消入口 URL 推断后，「未声明」不再悄悄变成「只准待在入口 host」。
 */
async function scenarioHostEnvelopeDefaults(_origin: string): Promise<void> {
  const env = laneEnv();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-out-"));
  const build = (hosts: string[] | null | undefined): PilotRuntime => new PilotRuntime({
    url: "http://entry.example/home", goal: "g",
    ...(hosts === undefined ? {} : { hosts }), env, outDir,
  }, { respond: () => { /* 纯构造面：不驾驶 */ } });
  for (const [label, hosts, want] of [
    ["omitted", undefined, null],
    ["null", null, null],
    ["empty array", [], null],
    ["blank entries only", ["", "  "], null],
    ["declared", ["a.example"], ["a.example"]],
    ["declared with blanks", ["", "b.example", " "], ["b.example"]],
  ] as Array<[string, string[] | null | undefined, string[] | null]>) {
    assert.deepEqual(build(hosts).hosts, want, `hosts ${label}: envelope comes from the declaration only`);
  }
}

/**
 * 信封优先于完成裁决：起点 302 到信封外，且越界页恰好满足 `finalSignal`。
 * 越界页上的「信号成立」不得被判成完成（否则第三方/SSO 页会冒充 ok:true 收尾）。
 */
async function scenarioEnvelopeBeforeFinalSignal(_origin: string): Promise<void> {
  const away = await startFixtureServer("127.0.0.2");
  const entry = http.createServer((_req, res) => {
    res.statusCode = 302;
    res.setHeader("location", `${away.origin}/home.html`);
    res.end();
  });
  await new Promise<void>((resolve) => entry.listen(0, "127.0.0.1", resolve));
  const entryOrigin = `http://127.0.0.1:${(entry.address() as { port: number }).port}`;
  // 越界页（away/home.html）上 #detail-link 存在 ⇒ 信号在信封外也成立：完成裁决不得抢在信封之前。
  const { rt, events } = await boot({
    url: `${entryOrigin}/start.html`, goal: "zerblonix frobnicate", hosts: ["127.0.0.1"],
    finalSignal: { css_exists: "#detail-link" }, maxSteps: 3, driver: "agent",
  });
  try {
    assert.equal(await rt.drive(), "host_not_allowed", "an off-envelope page never satisfies the final signal");
    const handoff = events.find((e) => e["type"] === "handoff") as Record<string, unknown> | undefined;
    assert.ok(handoff !== undefined, "handoff projected for the envelope stop");
    const h = handoff!["handoff"] as Record<string, unknown>;
    assert.equal(h["stop_code"], "host_not_allowed", "handoff stop code is the envelope one");
    assert.equal(h["step_id"], 0, "the stop happens before any driving step (no pool, no vote)");
    assert.equal(drivesOf(events).length, 0, "zero actions were executed on the off-envelope page");
    assert.ok(String(h["url"]).startsWith(away.origin), "handoff anchors the landing page that left the envelope");

    // finish 也必须在同一判定下被拒：交接保持打开，改道回信封内才能收尾。
    assert.equal(await rt.handleLine('{"cmd":"finish","signal":{"css_exists":"#detail-link"}}'), "stay");
    const rejected = events.filter((e) => e["type"] === "command_result").pop();
    assert.ok(rejected !== undefined, "finish got a single-line receipt");
    assert.equal(rejected!["ok"], false, "finish off the envelope is rejected");
    assert.equal(rejected!["code"], "host_not_allowed", "the rejection reuses the existing code");
    assert.equal(rt.done, false, "a rejected finish does not end the driving loop");
    assert.equal(rt.stoppedAt, "host_not_allowed", "the stop code is unchanged");
    assert.notEqual(rt.handoffOpen, null, "the handoff stays open for redirect/resume");
    await rt.finish(null);
    const end = events.find((e) => e["type"] === "pilot_end");
    assert.equal(end!["ok"], false, "wrapping up does not claim success");
    assert.equal(end!["stop_code"], "host_not_allowed");
  } finally {
    await rt.closeBrowser();
    await new Promise<void>((resolve) => entry.close(() => resolve()));
    await away.close();
  }
}

/**
 * attach 在 `about:blank` 起步：未声明 hosts = 不设防，宿主随后导航到真实页仍可驾驶。
 * 推断入口 hostname 时 `about:blank` 会造出 `[""]` 信封——那会把一切 http(s) 页判成越界。
 */
async function scenarioAttachAboutBlank(origin: string): Promise<void> {
  const env = laneEnv();
  const session = await browserSession(true);
  const events: SinkEvent[] = [];
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-out-"));
  const rt = new PilotRuntime({
    url: "about:blank", goal: "zerblonix frobnicate", maxSteps: 2, driver: "agent",
    sessionFactory: async () => session, ownsSession: false, skipStartNavigation: true, env, outDir,
  }, { respond: (obj) => { events.push(obj as SinkEvent); } });
  try {
    await rt.start();
    assert.equal(rt.hosts, null, "an about:blank entry declares no envelope");
    const started = events.find((e) => e["type"] === "started");
    assert.equal(started!["ok"], true, "attaching on about:blank is a normal start");
    assert.equal(started!["attached"], true, "started marks the attach mode");
    // 宿主把页导航到真实站点：未声明信封 ⇒ 不拦（入口 hostname 推断出的空串信封会每轮拦下）。
    await session.page.goto(`${origin}/home.html`, { waitUntil: "domcontentloaded" });
    const stop = await rt.drive();
    assert.notEqual(stop, "host_not_allowed", "no envelope was declared, so nothing is out of it");
    assert.equal(stop, "await_pick", "driving continues on the real page");
    await rt.finish(null);
  } finally {
    await rt.closeBrowser();
    await session.close();
  }
}

/**
 * P0-1：改道即换语境必须包括 **未消费的 resume 点名**。
 *
 * 序列：点击走出信封 → 停 `host_not_allowed` → 越界页上 Agent 发 `resume{hint}`（守卫在
 * hint 消费之前命中，hint 留在队列）→ `redirect` 到信封内、且含该 hint 目标的新页 →
 * 再驾驶一步。改道后的新页**不得**执行旧语境点名：`resumeHint` 必须已被 `redirectReset`
 * 清空，因此新页只走正常驾驶（agent 档 = 投影候选等点名），不会出现那一步点击。
 */
async function scenarioRedirectDropsResumeHint(origin: string): Promise<void> {
  void origin;
  const away = await startFixtureServer("127.0.0.2");
  const here = http.createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const html = p === "/envelope.html"
      ? `<!doctype html><html><head><meta charset="utf-8"><title>envelope</title></head><body>
        <main><a id="escape" href="${away.origin}/home.html">Cross host page</a></main></body></html>`
      : p === "/restart.html"
        ? `<!doctype html><html><head><meta charset="utf-8"><title>restart</title></head><body>
          <button id="restart" onclick="document.body.dataset.clicked='1'">Restart account</button></body></html>`
        : null;
    if (html === null) { res.statusCode = 404; res.end("not found"); return; }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(html);
  });
  await new Promise<void>((resolve) => here.listen(0, "127.0.0.1", resolve));
  const hereOrigin = `http://127.0.0.1:${(here.address() as { port: number }).port}`;
  const { rt, events } = await boot({
    url: `${hereOrigin}/envelope.html`, goal: "zerblonix frobnicate", hosts: ["127.0.0.1"], maxSteps: 8,
    driver: "agent",
  });
  try {
    // ① 走出信封：步尾停 host_not_allowed。
    assert.equal(await rt.handleLine('{"cmd":"resume","hint":"Cross host page"}'), "drive");
    assert.equal(await rt.drive(), "host_not_allowed", "the click walks out of the envelope");
    // ② 越界页上再点名：轮首信封守卫先命中，hint 进队列但本轮不会被消费。
    assert.equal(await rt.handleLine('{"cmd":"resume","hint":"Restart account"}'), "drive");
    assert.equal(await rt.drive(), "host_not_allowed", "the envelope guard still stops before consuming the hint");
    assert.equal(rt.resumeHint, "Restart account", "the queued hint is still pending before the redirect");
    const before = drivesOf(events).length;
    // ③ 改道到信封内、且确实含该 hint 目标的新页：旧语境的点名必须失效。
    assert.equal(await rt.handleLine(`{"cmd":"redirect","url":"${hereOrigin}/restart.html"}`), "drive");
    assert.equal(rt.resumeHint, null, "redirect drops the stale resume point (the new page is a different context)");
    const stop = await rt.drive();
    assert.equal(stop, "await_pick", "the new page drives normally instead of executing the stale hint");
    const after = drivesOf(events).slice(before);
    assert.equal(after.length, 0, "no action was executed on the new page");
    const clickedFlag = await (await rt.page()).evaluate(
      () => (globalThis as unknown as { document: { body: { dataset: Record<string, string | undefined> } } })
        .document.body.dataset["clicked"] ?? "",
    ) as string;
    assert.equal(clickedFlag, "", "the stale hint's target was never clicked on the new page");
    await rt.finish(null);
  } finally {
    await rt.closeBrowser();
    await new Promise<void>((resolve) => here.close(() => resolve()));
    await away.close();
  }
}

/**
 * 导航失败 ≠ 越界：点击一个指向不可达站点的链接后，浏览器落在 `chrome-error://chromewebdata/`。
 * 该页 URL 的 host 是 `chromewebdata`，拿它判 hosts 信封会谎报 `host_not_allowed`。
 *
 * 断言两件事：① 连接类原文（`ERR_NAME_NOT_RESOLVED`）= `unreachable`、端口被拒原文
 * （`ERR_UNSAFE_PORT`）= `config_error`，两者的交接证据 `nav_error` 都带**浏览器原文**；
 * ② 同一 hosts 信封下真正跨 host 的链接仍是 `host_not_allowed`（正常语义不变）。
 */
async function scenarioNavFailureNotEnvelope(origin: string): Promise<void> {
  void origin;
  const away = await startFixtureServer("127.0.0.2");
  const here = http.createServer((req, res) => {
    if (new URL(req.url ?? "/", "http://127.0.0.1").pathname !== "/nav-error.html") {
      res.statusCode = 404; res.end("not found"); return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<!doctype html><html><head><meta charset="utf-8"><title>nav error</title></head><body>
      <main>
        <a id="dns" href="http://nope-af.invalid/">Dns fail target</a>
        <a id="port" href="http://127.0.0.1:1/">Unsafe port target</a>
        <a id="cross" href="${away.origin}/home.html">Cross host target</a>
      </main></body></html>`);
  });
  await new Promise<void>((resolve) => here.listen(0, "127.0.0.1", resolve));
  const hereOrigin = `http://127.0.0.1:${(here.address() as { port: number }).port}`;
  const { rt, events } = await boot({
    url: `${hereOrigin}/nav-error.html`, goal: "zerblonix frobnicate", hosts: ["127.0.0.1"], maxSteps: 8,
    driver: "agent",
  });
  const lastEvidence = (): Record<string, unknown> => {
    const handoff = events.filter((e) => e["type"] === "handoff").pop();
    assert.ok(handoff !== undefined, "a handoff was projected");
    const block = handoff!["handoff"] as Record<string, unknown>;
    return ((block["why_stuck"] as Record<string, unknown>)["evidence"] ?? {}) as Record<string, unknown>;
  };
  const lastStop = (): string => {
    const block = (events.filter((e) => e["type"] === "handoff").pop() as Record<string, unknown>)["handoff"];
    return String((block as Record<string, unknown>)["stop_code"]);
  };
  try {
    // ① DNS 失败：原文 = net::ERR_NAME_NOT_RESOLVED ⇒ unreachable，且不是越界。
    assert.equal(await rt.handleLine('{"cmd":"resume","hint":"Dns fail target"}'), "drive");
    const dnsStop = await rt.drive();
    assert.equal(dnsStop, "unreachable", `a DNS failure is unreachable, not an envelope escape (got ${dnsStop})`);
    assert.notEqual(lastStop(), "host_not_allowed", "the error page URL is never reported as an out-of-envelope host");
    const dnsEvidence = lastEvidence();
    // 原文可得就必须原样保留；有的 Chrome 版本把错误页对自动化隐藏（无 chrome-error://、
    // 无正文），此时引擎必须如实说明"拿不到原文"，而不是把网络失败说成走出 hosts。
    const navText = String(dnsEvidence["nav_error"] ?? "");
    assert.ok(navText.includes("net::ERR_NAME_NOT_RESOLVED") || navText.includes("hides the chrome error page"),
      "the handoff keeps the browser's original net::ERR_* text or states that the browser hid it");
    // 顶层同源：经桥的交接块里既没有 reason 也没有 evidence，原文必须自己在顶层。
    const dnsHandoff = lastHandoff(events);
    const topNav = String(dnsHandoff["nav_error"] ?? "");
    assert.ok(topNav.includes("net::ERR_NAME_NOT_RESOLVED") || topNav.includes("hides the chrome error page"),
      "the nav error (or its explicit absence) is a top-level fact, not evidence-only");
    assert.deepEqual(stopFactKeysOf(dnsHandoff), ["nav_error"], "an unreachable stop carries only the nav error");
    assert.ok((dnsHandoff["what_would_unblock"] as string[]).some((w) => w.includes("顶层") && w.includes("nav_error")),
      "the unblock hint points at the field the Agent can actually read");
    assert.equal("off_envelope" in dnsEvidence, false, "unreachable is never reported as an envelope escape");
    // ② 端口被浏览器拒绝：ERR_UNSAFE_PORT 不是「网络不可达」——改端口，不是重试。
    assert.equal(await rt.handleLine(`{"cmd":"redirect","url":"${hereOrigin}/nav-error.html"}`), "drive");
    assert.equal(await rt.handleLine('{"cmd":"resume","hint":"Unsafe port target"}'), "drive");
    assert.equal(await rt.drive(), "config_error", "a browser-refused port is a config error, not unreachable");
    const portEvidence = lastEvidence();
    assert.ok(String(portEvidence["nav_error"] ?? "").includes("net::ERR_UNSAFE_PORT"),
      "the handoff keeps the port rejection text");
    const portHandoff = lastHandoff(events);
    assert.ok(String(portHandoff["nav_error"] ?? "").includes("net::ERR_UNSAFE_PORT"),
      "the config-error original text is top-level too");
    assert.ok((portHandoff["what_would_unblock"] as string[]).some((w) => w.includes("顶层") && w.includes("nav_error")),
      "the config-error hint also names the top-level field");
    assert.equal(projectHandoff(portHandoff as unknown as PilotHandoff)["nav_error"], portHandoff["nav_error"],
      "the session projection passes the original text through");
    assert.deepEqual(stopFactKeysOf(portHandoff), ["nav_error"], "a config-error stop carries only the nav error");
    // ③ 反证：同一信封下真正跨 host 的跳转仍是 host_not_allowed（正常语义没被放宽）。
    assert.equal(await rt.handleLine(`{"cmd":"redirect","url":"${hereOrigin}/nav-error.html"}`), "drive");
    assert.equal(await rt.handleLine('{"cmd":"resume","hint":"Cross host target"}'), "drive");
    assert.equal(await rt.drive(), "host_not_allowed", "a real cross-host navigation stays an envelope stop");
    assert.ok(String(lastEvidence()["off_envelope"] ?? "").startsWith(away.origin),
      "the envelope stop still names the landing URL that left the envelope");
    const escapeHandoff = lastHandoff(events);
    assert.deepEqual(stopFactKeysOf(escapeHandoff), ["off_envelope"],
      "the envelope stop carries the envelope fact and no nav-error fact");
    assert.equal("nav_error" in escapeHandoff, false, "an out-of-envelope landing has no navigation failure text");
    await rt.finish(null);
  } finally {
    await rt.closeBrowser();
    await new Promise<void>((resolve) => here.close(() => resolve()));
    await away.close();
  }
}

/**
 * 交接 evidence 超限退化清单（纯函数，可失败）：**保现场**优先于原插入序。
 *
 * `off_envelope` 在 evidence 里恰是第 9 个键；纯按插入序截前 8 键会把「是哪一步走出信封」这条
 * 真实停驶现场切掉（40 条 forbidden + 6 个 excluded frame 的真实量级 = 900+ 字符）。
 */
async function scenarioEvidenceKeysPriority(_origin: string): Promise<void> {
  const project = (evidence: Record<string, unknown>): Record<string, unknown> => {
    const handoff: PilotHandoff = {
      stop_code: "host_not_allowed", step_id: 1, goal_digest: "g",
      why_stuck: { summary: "s", evidence }, what_would_unblock: [], evidence_refs: {}, url: "u",
    };
    return (((projectHandoff(handoff)["why_stuck"] as Record<string, unknown>)["evidence"]) ?? {}) as Record<string, unknown>;
  };
  const longText = "x".repeat(1200);
  // ① 真实停驶现场量级：9 键、off_envelope 第 9 —— 退化清单必须含它。
  const realScene = project({
    inert_run: 3, forbidden: Array.from({ length: 40 }, (_, i) => `e${String(i)}`),
    ledger: [{ key: "k", tries: 3, last_outcome: longText }],
    loop_stop: { desc: longText, tries: 3 },
    frames_excluded: Array.from({ length: 6 }, (_, i) => ({ origin: `http://f${String(i)}.test`, index: i })),
    expect_url: "/maps", needs_value: { target: longText, key: "k", ref: "e1" },
    resume_hint: { hint: longText, missed: true }, off_envelope: "http://away.invalid/x",
  });
  assert.equal(realScene["truncated"], true, "an oversized evidence block degrades to a key list");
  const realKeys = realScene["keys"] as string[];
  for (const key of ["off_envelope", "expect_url", "needs_value", "resume_hint"]) {
    assert.ok(realKeys.includes(key), `the locator key ${key} survives truncation`);
  }
  assert.ok(realKeys.length <= 8, "the degraded key list stays bounded to 8");
  // ② 10 键、off_envelope 末尾：仍 ≤8 且保它（定位键优先于插入序）。
  const tail = project(Object.fromEntries([
    ...Array.from({ length: 9 }, (_, i) => [`k${String(i)}`, longText] as const),
    ["off_envelope", "http://away.invalid/x"] as const,
  ]));
  const tailKeys = tail["keys"] as string[];
  assert.equal(tailKeys.length, 8, "a 10-key block degrades to exactly 8");
  assert.ok(tailKeys.includes("off_envelope"), "off_envelope at the tail is still kept");
  // ③ 未超限：投影逐字节等于原 evidence，且不出现 truncated。
  const small = { inert_run: 0, forbidden: ["a"], off_envelope: "http://away.invalid/x" };
  assert.deepEqual(project(small), small, "an in-budget evidence block is projected byte-identically");
}

/**
 * 逐状态证据：一次 walk 的每个状态求值都落一条 `pilot-trace.jsonl` 的 `type:"state"` 行
 * （`id`/`kind`/`outcome`/`result?`/`ms`），但它是**纯观察**——驱动回执与停因/交接逐字节不变；
 * `state` 行也不进会话 record、不参与导出动作复原。
 */
async function scenarioStateTrace(origin: string): Promise<void> {
  const { rt, events } = await boot({
    url: `${origin}/offscreen.html`, goal: "Click the bottom target link",
    finalSignal: { css_exists: "#detail" }, maxSteps: 3,
  });
  try {
    const stop = await rt.drive();
    assert.equal(stop, "final_signal_held", `the rule pick reaches the final signal: ${JSON.stringify(lastHandoffOrEmpty(events)).slice(0, 300)}`);
    const drives = drivesOf(events);
    assert.equal(drives.length, 1, "one driving step");
    assert.equal(events.filter((e) => e["type"] === "handoff").length, 0, "no handoff for a reachable target");
    // ④ 回执等价：动作行字段与本场景的固定基线逐字段一致（耗时/端口不属语义）。
    const receipt = { ...drives[0]! };
    delete receipt["elapsed_ms"];
    receipt["url"] = String(receipt["url"]).replace(origin, "<ORIGIN>");
    assert.deepEqual(receipt, {
      type: "drive", ok: true, step: 1, picked_by: "rule", pick_authority: "rule", route_kind: "on-route",
      op: "click", target: "Bottom target link", ref: "e0", changed: true, resolved_via: "ref-lock",
      url: "<ORIGIN>/detail.html",
    }, "the drive receipt is byte-identical to the pre-state-line baseline");

    // ①/② state 行存在、形状完整、有界（一段 = 一次 drive；每次 walk ≤ walker 的 32 状态上限）。
    // 先求值收尾（关 trace 流）再读盘：读数与写入解耦，不靠"流已经 flush"的时序假设。
    await rt.finish(stop);
    const tracePath = path.join(rt.outDir, "pilot-trace.jsonl");
    let rows: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 40; i += 1) {
      if (fs.existsSync(tracePath)) {
        rows = fs.readFileSync(tracePath, "utf-8").split("\n").filter((line) => line.trim() !== "")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        if (rows.filter((r) => r["type"] === "state").length >= 4) break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    const stateRows = rows.filter((r) => r["type"] === "state");
    assert.equal(stateRows.length, 4, "select→resolve→invoke→verify：每个状态求值一条");
    assert.ok(stateRows.length <= 32, "≤ 32 行/段（walker maxStates 缺省 32）");
    assert.deepEqual(stateRows.map((r) => r["kind"]),
      ["select-tool", "resolve-param", "invoke", "verify-step"], "状态求值顺序与树上的路由一致");
    for (const [i, row] of stateRows.entries()) {
      assert.equal(typeof row["id"], "string", `state[${i}].id is a string`);
      assert.ok((TREE_STATE_KINDS as readonly string[]).includes(String(row["kind"])), `state[${i}].kind in the closed set`);
      assert.ok(["result", "stop", "suspend"].includes(String(row["outcome"])), `state[${i}].outcome in the closed set`);
      assert.equal(typeof row["result"], "string", `state[${i}].result is the closed-set result`);
      assert.ok(typeof row["ms"] === "number" && Number.isFinite(row["ms"]) && row["ms"] >= 0, `state[${i}].ms is a non-negative number`);
      // ③ state 行不是动作行：映射面必须给 null（防将来有人把诊断事实映射成 record 步）。
      assert.equal(recordRowFromPilotLine(row as never), null, `state[${i}] never maps to a session record action`);
    }
    // 导出链同判：state 行是证据不是"未知行型"；首行是 state 也不改变格式判别。
    const trace = readPilotTrace(tracePath);
    assert.deepEqual(trace.problems, [], "state rows are evidence rows, not unknown record types");
    assert.equal(trace.actions.length, 1, "only the drive row restores an action");
    assert.equal(detectRecordKind(tracePath), "pilot", "format detection skips the leading state rows");
    // 有界运行不出现截断事实（键只在超限时出现）。
    const end = JSON.parse(fs.readFileSync(path.join(rt.outDir, "pilot-end.json"), "utf-8")) as Record<string, unknown>;
    assert.equal("state_trace_truncated" in end, false, "a bounded run carries no state_trace_truncated");
  } finally {
    await rt.closeBrowser();
  }
  // walker 侧的结构性有界：一次 walk 的事件数 ≤ maxStates，且观察钩子抛错不改变出口。
  const loop: DecisionTree = {
    name: "loop", entry: "a", states: [{ id: "a", kind: "invoke" }],
    // 所有声明结果都回边到自身：校验通过，只有 maxStates 能收住它。
    edges: ["changed", "no-change", "failed", "rejected", "denied"].map((result) => ({ from: "a", result, to: "a" })),
  };
  const seen: TreeStateEvent[] = [];
  await assert.rejects(
    walkTree(loop, { a: async () => ({ result: "changed" }) }, {}, { maxStates: 5, onState: (e) => seen.push(e) }),
    /超过 5 个状态未收敛/, "a non-converging tree still stops at maxStates",
  );
  assert.equal(seen.length, 5, "one event per evaluated state, bounded by maxStates");
  const stopping: DecisionTree = { name: "stop", entry: "h", states: [{ id: "h", kind: "handoff" }], edges: [] };
  const fastEv: TreeStateEvent[] = [];
  const stopped = await walkTree(stopping, { h: async () => ({ stop: "stuck_inert" }) }, {}, { onState: (e) => fastEv.push(e) });
  assert.equal(stopped.kind, "stop", "the observation hook does not change the walk exit");
  assert.deepEqual(fastEv.map((e) => e.outcome), ["stop"], "the stop exit is observed once");
  const survived = await walkTree(stopping, { h: async () => ({ stop: "stuck_inert" }) }, {},
    { onState: () => { throw new Error("hook boom"); } });
  assert.equal(survived.kind, "stop", "a throwing observation hook is swallowed (diagnostics never drive)");
  // 单 run 总量上限：超出即停写并置事实；写失败只降级，不抛出。
  const written: PilotStateRecord[] = [];
  const capped = new PilotStateTrace((line) => written.push(line), () => { /* 截断日志不参与断言 */ });
  for (let i = 0; i < STATE_TRACE_MAX_ROWS + 5; i += 1) {
    capped.record({ id: "s", kind: "invoke", outcome: "result", result: "changed", ms: 0 });
  }
  assert.equal(written.length, STATE_TRACE_MAX_ROWS, "the run-wide state-row cap holds exactly");
  assert.equal(capped.truncatedByLimit, true, "the cap leaves a truncation fact for pilot-end");
  const failing = new PilotStateTrace(() => { throw new Error("ENOSPC"); }, () => { /* 失败日志不参与断言 */ });
  failing.record({ id: "s", kind: "invoke", outcome: "result", result: "changed", ms: 0 });
  assert.equal(failing.truncatedByLimit, false, "a write failure degrades quietly (not a truncation fact)");
}

/**
 * 抽池 0 行 + 主帧抽池 pass 传输失败（页面内建被换）：driver 面必须以该码结构化停。
 * 合成面——只替身浏览器腿（抽池结果 + middleware 的帧失败事实），选点状态走真实实现：
 * 点名/规则/模型票都排在传输事实之后，因此这条停没有任何候选级参与。
 */
async function scenarioClobberedPoolStops(_origin: string): Promise<void> {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-pilot-out-"));
  const rt = new PilotRuntime({ url: "http://fake.invalid/", goal: "do nothing", outDir }, { respond: () => { /* 本场景直判状态，不读事件流 */ } });
  const seam = rt as unknown as {
    mw(): { _lastFrameFailures: unknown[] };
    extractPoolForDrive(page: unknown): Promise<Record<string, never>>;
    selectTool(board: Record<string, unknown>): Promise<StateOutcome>;
  };
  seam.mw = () => ({ _lastFrameFailures: [{ frame: 0, pass: "extract", kind: "page_builtins_clobbered" }] });
  seam.extractPoolForDrive = async () => ({});
  const board: Record<string, unknown> = { page: {}, urlNow: "http://fake.invalid/", goal: "do nothing" };
  try {
    const out = await seam.selectTool(board);
    assert.deepEqual(out, { stop: "page_builtins_clobbered" }, "0 行池 + 主帧内建被换 = 选点状态直接停");
    assert.equal(board["stopCode"], "page_builtins_clobbered", "停因写进黑板，交接从这里取");
    assert.equal(rt.stepCount, 0, "零动作：没有点、没有票");
  } finally {
    await rt.closeBrowser();
  }
}

/**
 * 观察等待（正臂）：抽池时目标在 DOM 里但不可见 → 模型弃权 → 有界等待到目标出现 →
 * 重抽引入新身份 → 重问一次模型 → 动作执行。等待不耗 `stepCount`（一次 walk 仍按动作计费）。
 */
async function scenarioObserveWaitReveal(origin: string): Promise<void> {
  const stub = await startGoalDecisionStub("apply filters");
  const { rt, events } = await boot({
    url: `${origin}/observe-reveal.html`, goal: "Apply filters", maxSteps: 1,
  }, stub.origin);
  try {
    const stop = await rt.drive();
    assert.equal(stop, "budget_exceeded", `one executed step fills the step budget (got ${String(stop)})`);
    assert.equal(rt.stepCount, 1, "the wait itself bills zero steps");
    assert.ok(stub.asks() >= 2, `the model is asked again only after the target becomes visible (got ${String(stub.asks())})`);
    const drives = drivesOf(events);
    assert.equal(drives.length, 1, "exactly one action row");
    assert.equal(drives[0]!["ok"], true, "the revealed target action runs");
    assert.ok(String(drives[0]!["target"]).toLowerCase().includes("apply filters"),
      `the action target is the revealed button (got ${String(drives[0]!["target"])})`);
    const fact = lastHandoffEvidence(events)["observe_wait"] as Record<string, unknown> | undefined;
    assert.ok(fact !== undefined, "the wait reaches the handoff evidence block");
    assert.equal(fact!["trigger"], "hidden-target", "the trigger names the hidden-target case");
    assert.equal(fact!["found"], true, "the target became visible inside the bounded window");
    assert.equal(fact!["probe"], "hidden", "the probe verdict is the hidden side that triggered the wait");
    assert.ok(Number(fact!["polls"]) >= 1, "the wait polls at least once");
    const waited = Number(fact!["waited_ms"]);
    assert.ok(waited > 0 && waited <= 7_000, `the wait is capped by PILOT_OBSERVE_WAIT_MS (got ${String(waited)})`);
  } finally {
    await rt.closeBrowser();
    await stub.close();
  }
}

/**
 * 观察等待（负臂）：目标被永久藏住（结构性缺失，不是时间不够）→ 等满有界窗口 → 重抽没有
 * 新身份 → 不重问 → **显式**停 `low_confidence`（绝不落进 handoff 叶的 stuck_inert 兜底），
 * 证据把"等过、没等到、探测面仍判定隐藏"如实留下。
 */
async function scenarioObserveWaitTimeout(origin: string): Promise<void> {
  const stub = await startDecisionStub({
    type: "choice", name: "act", choice: "none", confidence: 0.98,
    probabilities: [{ value: "<none>", probability: 0.98 }],
  });
  const { rt, events } = await boot({
    url: `${origin}/observe-hidden.html`, goal: "Apply filters", maxSteps: 2,
  }, stub.origin);
  try {
    assert.equal(await rt.drive(), "low_confidence", "a hidden target that never appears still stops low_confidence");
    assert.equal(rt.stepCount, 0, "no action is billed while waiting");
    const handoff = lastHandoff(events);
    assert.equal(handoff["stop_code"], "low_confidence", "the stop code is written explicitly, never the stuck_inert fallback");
    const fact = lastHandoffEvidence(events)["observe_wait"] as Record<string, unknown> | undefined;
    assert.ok(fact !== undefined, "the timed-out wait is kept as evidence");
    assert.equal(fact!["found"], false, "the wait reports honestly that it did not find a visible target");
    assert.equal(fact!["probe"], "hidden", "the probe side is the hidden target (the target is still in the DOM)");
    assert.ok(Number(fact!["polls"]) >= 2, "the wait polls repeatedly inside the window");
    const waited = Number(fact!["waited_ms"]);
    assert.ok(waited >= 6_500 && waited <= 10_000, `the wait uses the bounded window (got ${String(waited)} ms)`);
    const summary = String((handoff["why_stuck"] as Record<string, unknown>)["summary"]);
    assert.ok(summary.includes("隐藏目标仍未可见") && summary.includes("不要调题面"),
      `the summary points at the page, not the question (got ${summary})`);
    const hints = handoff["what_would_unblock"] as string[];
    assert.ok(hints[0]!.includes("动画/iframe") && !hints.join(" ").includes("换更具体的总目标"),
      `the first unblock hint points at animation/iframe/entry (got ${hints[0]!})`);
    // 每 leg 至多一次（真驱动，不是状态面退让）：同一 leg 内再弃权一次，直接走今天的路径——
    // run 级累计不变、不写新事实；第二次交接仍带 model_abstain（证明确实是弃权，而不是别的分支）。
    const waitedBefore = rt.observeMsUsed;
    assert.ok(waitedBefore > 0, "the first abstain paid one bounded wait");
    assert.equal(rt.observeWaitUsed, true, "the leg flag is set after the first wait");
    assert.equal(await rt.drive(), "low_confidence", "a second abstain in the same leg still stops low_confidence");
    assert.equal(rt.observeMsUsed, waitedBefore, "the second abstain does not wait again (run accumulator unchanged)");
    const secondEvidence = lastHandoffEvidence(events);
    assert.equal("observe_wait" in secondEvidence, false, "the first wait's fact does not leak into the second handoff");
    assert.ok("model_abstain" in secondEvidence, "the second round really was an abstain (the leg flag, not the model, removed the wait)");
  } finally {
    await rt.closeBrowser();
    await stub.close();
  }
}

/**
 * 观察等待（安全阀）：目标词在页面上**不命中任何隐藏元素** → 不等待、不写 `observe_wait`，
 * 回执与改前逐字节一致。两个臂：
 *   A. `home.html` + 既有弃权基线（同 `scenarioLowConfidenceFacts` ①的夹具/goal/桩）——
 *      stop/asks/steps 三项与既有回执相同，证据里没有 observe_wait 键，摘要不出现"已等"；
 *   B. `observe-hidden.html` + 不命中它的目标词——页上**确有**隐藏的准入控件（宽判据"页面上
 *      有隐藏控件就该等"会在这里误触发），但目标词不命中 → probe 判 absent、不等待。
 * 以及可见侧护栏的运行时臂：池里已有目标词命中时，真实入口在探测前就返回（页面桩一 evaluate 就抛）。
 */
async function scenarioObserveNoTrigger(origin: string): Promise<void> {
  // ① 可见侧护栏（真实入口）：visibleHit ⇒ 不探测、不等待、不消费 leg 标记。
  const guardedPool: Record<string, Elem> = { e1: { tag: "button", label: "Apply filters" } };
  const guardedCarrier = {
    opts: { goal: "Apply filters" } as PilotOptions, hosts: null, forbidden: new Set<string>(),
    ledger: {} as never, observeMsUsed: 0, observeWaitUsed: false, observeWaitFact: null,
  };
  const untouchedPage = { evaluate: () => { throw new Error("visible-side hit must skip the page probe"); } };
  const guarded = await observeAfterAbstain(
    guardedCarrier as never,
    { page: untouchedPage, urlNow: "", goal: "" } as never,
    guardedPool,
    { kind: "low_confidence", asked: 1, pool: null } as never,
    { mw: {} as never, confFloor: 0.5, ask: {} as never },
  );
  assert.equal(guarded, null, "the visible side already hits: the wait path returns before probing");
  assert.equal(guardedCarrier.observeWaitUsed, false, "no leg budget is consumed when the visible side hits");
  assert.equal(guardedCarrier.observeWaitFact, null, "the guard does not invent a wait fact");

  // ② Arm A：既有 home.html 弃权基线（目标词 zerblonix/frobnicate 什么都不命中）。
  const stub = await startDecisionStub({
    type: "choice", name: "act", choice: "none", confidence: 0.98,
    probabilities: [{ value: "<none>", probability: 0.98 }],
  });
  const home = await boot({ url: `${origin}/home.html`, goal: "zerblonix frobnicate", maxSteps: 2 }, stub.origin);
  try {
    assert.equal(await home.rt.drive(), "low_confidence", "the no-trigger arm still stops low_confidence");
    assert.equal(home.rt.stepCount, 0, "no action is billed on the no-trigger path");
    const handoff = lastHandoff(home.events);
    const evidence = lastHandoffEvidence(home.events);
    assert.equal("observe_wait" in evidence, false,
      `no hidden goal hit = the evidence carries no observe_wait key at all (got ${Object.keys(evidence).join(",")})`);
    const summary = String((handoff["why_stuck"] as Record<string, unknown>)["summary"]);
    assert.equal(summary.includes("已等"), false, `the no-trigger summary never says "已等" (got ${summary})`);
    // 基线 = 既有 scenarioLowConfidenceFacts ① 的同夹具/同 goal/同桩回执：stop/steps/asks 逐项一致。
    await home.rt.finish(null);
    const end = home.events.filter((e) => e["type"] === "pilot_end").pop();
    assert.ok(end !== undefined, "the terminal summary is emitted");
    assert.equal(end["stop_code"], "low_confidence", "baseline stop code is unchanged");
    assert.equal(end["steps"], 0, "baseline step count is unchanged");
    assert.equal(end["model_asks"], 1, "baseline ask count is unchanged (no extra re-ask without a trigger)");
  } finally {
    await home.rt.closeBrowser();
  }
  // ③ Arm B：页面上有隐藏的准入控件，但目标词不命中它——宽判据会误触发，目标判据不会。
  const hiddenPage = await boot({ url: `${origin}/observe-hidden.html`, goal: "zerblonix frobnicate", maxSteps: 2 }, stub.origin);
  try {
    assert.equal(await hiddenPage.rt.drive(), "low_confidence", "a hidden control that does not match the goal is not a trigger");
    const evidence = lastHandoffEvidence(hiddenPage.events);
    assert.equal("observe_wait" in evidence, false, "the hidden non-matching control produces no observe_wait");
    assert.equal(hiddenPage.rt.observeMsUsed, 0, "nothing was waited");
    const page = await hiddenPage.rt.page();
    const hiddenAdmitted = Number(await page.evaluate(((sel: string) => {
      const g = globalThis as unknown as {
        document: { querySelectorAll(s: string): ArrayLike<any> };
        getComputedStyle(el: any): any;
      };
      let n = 0;
      for (const e of Array.from(g.document.querySelectorAll(sel))) {
        const r = e.getClientRects();
        let box = false;
        for (let k = 0; k < r.length; k++) if (r[k].width > 0 && r[k].height > 0) { box = true; break; }
        let vis = true;
        if (typeof e.checkVisibility === "function") vis = box && e.checkVisibility({ checkVisibilityCSS: true, checkOpacity: false });
        else {
          const cs = g.getComputedStyle(e);
          vis = cs.display !== "none" && cs.visibility !== "hidden" && box;
        }
        if (!vis) n += 1;
      }
      return n;
    }) as unknown, admitSelectorWithJsFor()));
    assert.ok(hiddenAdmitted >= 1,
      `the fixture really carries a hidden admitted control (got ${String(hiddenAdmitted)}) — a broad "any hidden control" trigger would fire here`);
  } finally {
    await hiddenPage.rt.closeBrowser();
    await stub.close();
  }
}

/**
 * 池窗口事实：交接的 `why_stuck.evidence.pool_window` 只记「本步决策池的规模 vs 总帽」——
 * 未达帽 ⇒ 总帽不可能逐出任何候选（精确）；达帽 ⇒ 规模等于帽。同一事实也在交接块顶层
 * （`pool_window`，与证据块同名键同源；caps 表登记其键数），桥面才读得到。
 * 被逐出数**不可得**（抽取面只返回入选行，不回传 `slice(0, max)` 之前的行数），字段必须缺席，
 * 不用"观察面行数 − 池行数"这类近似值冒充。停因与摘要方向句不动。
 */
async function scenarioPoolWindowEvidence(origin: string): Promise<void> {
  // ① 纯函数：未触帽的池只多出 pool_window，其余键与键序逐字节不变。
  const base = {
    inertRun: 2, forbidden: new Set(["e1"]), ledgerEvidence: { ledger: [] },
    framesExcluded: [], expectUrl: "/maps", valueNeed: null, missedHint: null,
  };
  const before = handoffWhyEvidence({ ...base });
  const pool31 = Object.fromEntries(Array.from({ length: 31 }, (_, i) =>
    [`e${String(i)}`, { tag: "button", label: `Item ${String(i)}` } as Elem]));
  const after = handoffWhyEvidence({ ...base, poolWindow: poolWindowFactOf(pool31) });
  const { pool_window: windowFact, ...rest } = after;
  assert.equal(JSON.stringify(rest), JSON.stringify(before),
    "只多出 pool_window：证据块其余字段与键序逐字节不变");
  assert.deepEqual(windowFact, { cap: POOL_CAP_ELEMENTS, pool_size: 31, at_cap: false },
    "未触帽的池：at_cap:false，cap 取自总帽常量");
  assert.equal("evicted" in (windowFact as Record<string, unknown>), false,
    "被逐出数不可得 ⇒ 字段缺席（不拿近似值冒充精确值）");
  assert.equal(handoffWhyEvidence({ ...base, poolWindow: poolWindowFactOf(null) })["pool_window"], undefined,
    "无池 = 键不出现（不补零值）");
  // ② 运行时触帽：>64 候选的夹具 + 模型显式弃权（窄问弃权即停、不付宽扫）⇒ 决策池就是 64 行的驾驶池。
  const stub = await startDecisionStub({
    type: "choice", name: "act", choice: "none", confidence: 0.98,
    probabilities: [{ value: "<none>", probability: 0.98 }, { value: "e999", probability: 0.01 }],
  });
  const { rt, events } = await boot(
    { url: `${origin}/pool-cap.html`, goal: "zerblonix frobnicate", maxSteps: 2 }, stub.origin,
  );
  try {
    assert.equal(await rt.drive(), "low_confidence", "模型显式弃权 = 低置信停（不付宽扫，决策池仍是窄池）");
    const h = lastHandoff(events);
    const evidence = lastHandoffEvidence(events);
    const fact = evidence["pool_window"] as Record<string, unknown>;
    assert.deepEqual(fact, { cap: POOL_CAP_ELEMENTS, pool_size: POOL_CAP_ELEMENTS, at_cap: true },
      `触帽的池：at_cap:true 且 pool_size 等于 cap（got ${JSON.stringify(fact)}）`);
    assert.equal("evicted" in fact, false, "触帽样本同样不带被逐出数（不可得）");
    assert.deepEqual(h["pool_window"], fact, "池窗口同时在交接块顶层（与证据块同源）");
    const counts = h["observation"] as { pool_size: number };
    assert.equal(counts.pool_size, POOL_CAP_ELEMENTS, "观测体检的池大小与池窗口同一份读数");
    assert.deepEqual(projectHandoff(h as unknown as PilotHandoff)["pool_window"], fact,
      "会话投影把池窗口带到顶层（桥面只投影顶层）");
  } finally {
    await rt.closeBrowser();
    await stub.close();
  }
}

const SCENARIOS: Array<[string, (origin: string) => Promise<void>]> = [
  ["arrival(rules 零模型到达)", scenarioArrival],
  ["proof：agent 现场 finish 只算 attested", scenarioAgentDeclaredProof],
  ["needs_value→resume 值+点名", scenarioNeedsValue],
  ["needs_value→裸字符串值绑定目标键", scenarioNeedsValueString],
  ["needs_value→hint+值跟随 hint 目标", scenarioNeedsValueHintTarget],
  ["hint 落空→下次交接 missed 证据", scenarioResumeHintMissed],
  ["交接证据名去碰撞：同步序不覆盖/两次跑同名/分段可分辨", scenarioHandoffEvidenceNames],
  ["值键推导纯函数（空 label/空键/签名）", scenarioValueKeyPure],
  ["值键漂移纯函数（稳定身份/别名/回放/不粘）", scenarioValueDriftPure],
  ["值键漂移：label 丢失后裸字符串值仍落地", scenarioNeedsValueKeyDrift],
  ["规则档死目标不复读→resume 换目标", scenarioStuckInert],
  ["target_ambiguous→resume 收窄", scenarioAmbiguous],
  ["嵌套同目标折叠（容器vs链接）", scenarioNestedFold],
  ["同卡片兄弟同 label 折叠", scenarioRowUnitFold],
  ["P0 守卫：死目标不复读不烧预算", scenarioToggleLoop],
  ["准确率：被覆盖选中不耗步", scenarioPickRejected],
  ["族推导：fill 族不被永久拒", scenarioFillFamily],
  ["budget_exceeded 终态保停因", scenarioBudget],
  ["continue 接上同一驾驶段（预算段可续）", scenarioBudgetContinue],
  ["continue 守卫（越界拒绝/上限）", scenarioContinueGuards],
  ["到站停因归因（声明式到站 → abstain_reason:arrival-suspected）", scenarioArrivalAttribution],
  ["路线准入：跨源登录链接不被规则档点（0 点）", scenarioRouteCrossOrigin],
  ["路线准入：同页同站目标仍被规则档命中", scenarioRouteSameSiteKept],
  ["账号墙：页面级守卫 0 步 0 票停（未授权）", scenarioWallPageStop],
  ["账号墙：声明 allow_login_wall 后不拦", scenarioWallAllowed],
  ["到站声明：expect_arrival 命中即停（1 步 0 票）", scenarioExpectArrival],
  ["危险 default-deny 不可越过", scenarioDangerous],
  ["app waiver 放行危险动作（声明期+计数）", scenarioDangerousWaiver],
  ["未知异常 → handoff evidence.internal_error", scenarioInternalError],
  ["池空 → abstain_reason:no-valid-target", scenarioAbstainNoTarget],
  ["纠正回环：无变化→retry→同族替代", scenarioRetryEdge],
  ["纠正回环：retry 回程仍无变化→立即停", scenarioRetryInert],
  ["纠正回环：替代被拒→不记幽灵 retry", scenarioRetryCovered],
  ["策略 merge：effective_policy 进摘要", scenarioPolicySummary],
  ["终点见证：consult/reject/approve", scenarioAttestConsult],
  ["声明式意图：三态事实", scenarioIntentFacts],
  ["决策源不可达 no_model_runtime", scenarioNoModel],
  ["驾驶上文：已执行+outcome/当前页/期望页", scenarioContextText],
  ["结束态可见性：weak_picks 筛选 + conf_floor", scenarioWeakPicksPure],
  ["决策树契约：加载期校验 + walker 按数据路由", scenarioTreeContract],
  ["停因闭集 fail-closed：漏写/未知 stopCode 不静默兜底（合成树 + 真实交接叶）", scenarioStopCodeGate],
  ["空标签身份兜底：只补空标签且不制造新分配", scenarioAskIdentityFallback],
  ["决策源降级一次就停（403/不可达都不伪装成低置信）", scenarioProviderDownStopsOnce],
  ["本地模型工件缺失 → config_error 降级", scenarioConfigErrorDegraded],
  ["决策服务装配失败 → rules_only 降级", scenarioRulesOnlyDegraded],
  ["观测体检：low_confidence 三义分离", scenarioObservationHealth],
  ["停因专属事实纯函数：只在对应停因出现（顶层/证据/投影三层）", scenarioStopFactsPure],
  ["行事实声明面：字段名只在声明里（两份声明走同一实现 + 缺值不猜 + 形状校验）", scenarioRowFactsPure],
  ["现场定位键纯函数：只在对应情形出现（顶层/投影/证据三层）", scenarioLocatorFactsPure],
  ["现场事实三项纯函数：顶层与证据块同源 + 投影有界（账本/禁选/池窗口）", scenarioLiftedFactsPure],
  ["期望页可见性：声明后交接块顶层带 expect_url", scenarioExpectUrlVisible],
  ["低置信停因事实：弃权/没拿到选择两臂（顶层 observation+model_abstain）", scenarioLowConfidenceFacts],
  ["交接 evidence 超限保现场（off_envelope 不被切）", scenarioEvidenceKeysPriority],
  ["任务页漂移→off_task_page", scenarioOffTaskPage],
  ["信封只来自声明：未声明/空串=不设防", scenarioHostEnvelopeDefaults],
  ["登录墙咨询 off：墙前停与今天一致（无 consult）", scenarioLoginWallConsultOff],
  ["登录墙咨询 ask+approve：按 esig 重定位执行（wall_approved）", scenarioLoginWallConsultApprove],
  ["登录墙咨询 ask+reject：落 account_wall_before、零动作", scenarioLoginWallConsultReject],
  ["登录墙咨询 approve 后 esig 失效：low_confidence、零动作", scenarioLoginWallConsultStaleTarget],
  ["登录墙咨询 ask+超时：落原停因、不挂住", scenarioLoginWallConsultExpiry],
  ["登录墙咨询每段第 5 次：直接落停因", scenarioLoginWallConsultCap],
  ["登录墙咨询 allow 优先：不问、直接放行", scenarioLoginWallConsultAllowWins],
  ["导航信封：走出 hosts→host_not_allowed", scenarioHostEnvelope],
  ["改道丢弃旧 resume 点名（不在新页执行）", scenarioRedirectDropsResumeHint],
  ["导航失败≠越界（unreachable/config_error 带原文）", scenarioNavFailureNotEnvelope],
  ["信封优先于完成裁决：越界页信号成立≠完成", scenarioEnvelopeBeforeFinalSignal],
  ["attach：about:blank 起步不造空串信封", scenarioAttachAboutBlank],
  ["frame 排除→显式证据+加入 hosts 建议", scenarioFrameExcluded],
  ["attach：注入会话+跳过导航+不关宿主", scenarioAttachSession],
  ["停驶恢复：resume_actions 自证唯一 + 只对 model-unsure", scenarioResumeActionsPure],
  ["歧义恢复：target_ambiguous 带自证 hint + skip", scenarioAmbiguityResumeActions],
  ["离屏目标：滚入视口再点（不交接）", scenarioOffscreenRescue],
  ["逐状态证据：state 行有界且不改变回执/record 映射", scenarioStateTrace],
  ["抽池 0 行 + 主帧内建被换 → page_builtins_clobbered 零动作停（合成面）", scenarioClobberedPoolStops],
  ["观察等待：抽池时隐藏的目标出现后重问并执行（有界、不耗步）", scenarioObserveWaitReveal],
  ["观察等待：目标永久不可见 → 有界等待后显式 low_confidence + 证据", scenarioObserveWaitTimeout],
  ["观察等待：不触发 = 零 observe_wait（目标词不命中隐藏元素；隐藏控件非目标不误判）", scenarioObserveNoTrigger],
  ["池窗口事实：触帽/未触帽与顶层同源（被逐出数不可得即缺席）", scenarioPoolWindowEvidence],
];

async function main(): Promise<number> {
  const server = await startFixtureServer();
  const decision = await startLoginWallDecisionStub();
  DECISION_ORIGIN = decision.origin;
  const failures: string[] = [];
  try {
    for (const [name, run] of SCENARIOS) {
      try {
        await run(server.origin);
        console.log(`verify:pilot PASS ${name}`);
      } catch (e) {
        failures.push(name);
        console.error(`verify:pilot FAIL ${name}: ${(e as Error).message}`);
      }
    }
  } finally {
    await server.close();
    await decision.close();
  }
  if (failures.length > 0) {
    console.error(`verify:pilot: ${failures.length}/${String(SCENARIOS.length)} 场景未过（${failures.join("、")}）`);
    return 1;
  }
  console.log(`verify:pilot: §3.2 验收矩阵 ${SCENARIOS.length}/${SCENARIOS.length} 场景全过`);
  return 0;
}

process.exit(await main());
