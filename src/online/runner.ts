/**
 * 线上套件运行器：真实浏览器 + 生产执行器循环。
 *
 * 不新写执行器：每个子目标仍走 `runSubgoalWithRetries`，最终仍是
 * `BrowserMiddleware.run`。这里只负责“真实站点 + 用例账 + 证据 + 分类”。
 */
import path from "node:path";
import os from "node:os";
import {
  BrowserMiddleware, browserSession, type BrowserSession,
} from "../engine/executor.ts";
import { startHeadfulDisplay, lastXvfbProblem, type HeadfulDisplayHandle } from "../app/headful-display.ts";
import { buildMiddleware } from "../app/middleware-factory.ts";
import { runExecution } from "../engine/run-execution.ts";
import { TaskPlan } from "../engine/plan.ts";
import { runSubgoalWithRetries } from "../engine/planner.ts";
import { checkSignal } from "../engine/signals.ts";
import type { TraceStep } from "../engine/audit.ts";
import { DEFAULT_CONF_FLOOR } from "../support/config-schema.ts";
import {
  applySpecToRuntime, installDecisionProvider, resolveProviderSpec,
} from "../model/decision-provider.ts";
import { installLayaRuntime } from "../model/model.ts";
import { checkOracle } from "./oracle.ts";
import { expandEnvValue } from "./case.ts";
import { createRun, writeCaseEvidence, writeSummary } from "./report.ts";
import { applyProbeExpectations, suiteExitCode } from "./suite-aggregate.ts";
// B1 节奏统一：套件跟随 env 节奏（不显式关闭）；子目标/用例间/重试间都是
// 「最小步间距」（start-to-start ≥ gap）语义，与规划脸共用同一时钟实现。
import { envPace, newPaceClock, paceBeforeUnit, type PaceClock } from "../support/pace.ts";
import type { CaseOutcome, OnlineCase, OnlineSite, SuiteOutcome } from "./types.ts";

export interface RunOptions {
  headless?: boolean;
  provider?: string;
  out?: string;
  verbose?: boolean;
  tier?: string;
  requireAll?: boolean;
  /** 与 `run --max-steps` 同名的子目标执行预算；缺省 8。 */
  maxSteps?: number;
  /** 与 run 的 `--timeout` 对齐：覆盖 site/case 的毫秒超时。 */
  timeoutSec?: number;
  /**
   * 测试缝：注入会话工厂（缺省 = 本进程 `browserSession`）。与 `AppRunOptions.sessionFactory`
   * / `RunPlanOptions.sessionFactory` 同一语义：调用方拥有注入会话，适配器按租约关闭一次。
   */
  sessionFactory?: () => Promise<BrowserSession>;
}

type PageAny = any;

function isLocalhost(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "::1";
  } catch {
    return false;
  }
}

/** 先解析一次决策源：套件内所有 case 共用一个 provider/runtime。 */
export async function prepareDecisionSource(provider?: string): Promise<{ name: string; tier: string }> {
  const spec = await resolveProviderSpec(provider);
  if (spec.kind === "laya" && spec.tier === "off(missing)") {
    // 规则档：不装一个每步都抛的懒加载 runtime。
    installLayaRuntime(null);
    installDecisionProvider(null);
  } else {
    await applySpecToRuntime(spec);
  }
  return { name: spec.name, tier: spec.tier };
}

function tmo(site: OnlineSite, c: OnlineCase, timeoutSec?: number): number {
  const declared = c.timeout_ms ?? site.timeout_ms ?? 60_000;
  const override = timeoutSec === undefined ? undefined : timeoutSec * 1000;
  return Math.max(5_000, Math.min(300_000, override ?? declared));
}

async function pageText(page: PageAny): Promise<string> {
  try { return String(await page.locator("body").innerText({ timeout: 5_000 })); } catch { return ""; }
}

async function classify(
  page: PageAny, site: OnlineSite, target: string, timeoutMs?: number,
): Promise<{ status: "blocked" | "unreachable" | "login_required" | "captured"; reason: string }> {
  try {
    const resp = await page.goto(target, { waitUntil: "domcontentloaded", timeout: timeoutMs ?? site.timeout_ms ?? 60_000 });
    const code = typeof resp?.status === "function" ? resp.status() : 0;
    if (code === 401 || code === 403 || code === 429) {
      return { status: "blocked", reason: `HTTP ${code}` };
    }
    if (code >= 500) return { status: "unreachable", reason: `HTTP ${code}` };
    const url = String(page.url?.() ?? "");
    const text = await pageText(page);
    for (const marker of site.login_markers ?? []) {
      if (url.includes(marker) || text.includes(marker)) return { status: "login_required", reason: `login marker ${JSON.stringify(marker)}` };
    }
    for (const marker of site.blocked_markers ?? []) {
      if (text.includes(marker)) return { status: "blocked", reason: `blocked marker ${JSON.stringify(marker)}` };
    }
    return { status: "captured", reason: `HTTP ${code || "ok"}` };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { status: "unreachable", reason: msg.split("\n")[0]!.slice(0, 300) };
  }
}

function newMiddleware(maxSteps = 8, actionDelayMs = 0): BrowserMiddleware {
  return buildMiddleware({
    face: "online",
    confirmPolicy: { kind: "allow-all" },
    options: {
      maxSteps,
      confFloor: DEFAULT_CONF_FLOOR,
      manualConfirmFn: null,
      // B1：动作间间距接线（env-only；缺省 0 = 行为不变）。
      actionDelayMs,
    },
  });
}

/** 真正执行过动作的 trace 词（与执行器汇总 `executed_actions` 的 executedRows 同一闭集）。 */
const EXECUTED_ACTION_HOWS: ReadonlySet<string> = new Set([
  "clicked", "filled", "scrolled", "dragged", "hovered", "uploaded",
]);

/**
 * 已执行动作行计数——`expect_zero_actions` 的执行期判据。
 *
 * 事实来源与执行器产出 `executed_actions` 时用的是**同一份 trace 口径**：行上
 * `executed === true` 且动作词在真实执行闭集内。`manual`（人工确认）、done 预评估、
 * 解析失败的 skipped 行都不算动作（它们没有执行任何东西）。
 */
function countExecutedActions(steps: readonly TraceStep[]): number {
  return steps.filter((t) => t.executed === true && EXECUTED_ACTION_HOWS.has(String(t["how"] ?? ""))).length;
}

async function runOneCase(
  c: OnlineCase, site: OnlineSite, runDir: string, opts: RunOptions,
  paceClock: PaceClock, actionDelayMs: number,
): Promise<{ outcome: CaseOutcome; page?: PageAny }> {
  const t0 = Date.now();
  c = expandEnvValue(c, process.env) as OnlineCase;
  const caseTimeout = tmo(site, c, opts.timeoutSec);
  const out: CaseOutcome = {
    id: c.id, site: c.site, tier: c.tier, status: "failed",
    duration_ms: 0, subgoals: [], invariants: [],
    actions_executed: 0,
    evidence_dir: runDir,
  };
  // `expect_zero_actions` 的执行期判据：从 trace 的已执行动作行汇总（跨子目标/跨重试），
  // 在 finally 里统一裁决——classify 提前返回、异常、正常完成三条路径都走同一处。
  let actionsExecuted = 0;
  // 内核组合根：RunScope（outDir/runId = 用例证据目录）+ 会话租约 + 执行器装配入口 +
  // attempt 账本；用例语义（preflight 分类 / 子目标 / 不变量 / oracle / 证据）留在本适配器。
  const displayRef: { current: HeadfulDisplayHandle | null } = { current: null };
  try {
  return await runExecution({
    source: "suite",
    appId: `case-${c.id}`,
    outDir: runDir,
    runId: path.basename(runDir),
    pace: { clock: paceClock, betweenActionsMs: actionDelayMs },
    createSession: opts.sessionFactory
      ?? (async () => {
        displayRef.current = await startHeadfulDisplay(opts.headless === false);
        if (displayRef.current === null && lastXvfbProblem() !== null) console.error(`display: xvfb failed — ${lastXvfbProblem()}`);
        return browserSession(opts.headless !== false, c.device ?? site.device ?? null);
      }),
  }, async (run) => {
    let pageRef: PageAny | undefined;
    try {
      const session = await run.session();
      const page: PageAny = session.page;
      pageRef = page;
      page.setDefaultTimeout?.(caseTimeout);
      const target = c.start_url ?? site.home;
      if (!/^https?:\/\//i.test(target)) throw new Error(`start_url must be http(s): ${target}`);
      if (isLocalhost(target) && site.allow_local !== true) throw new Error("localhost is not allowed by site.allow_local");

      const pre = await classify(page, site, target, caseTimeout);
      if (pre.status !== "captured") {
        out.status = pre.status === "blocked" ? "blocked" : pre.status === "login_required" ? "login_required" : "unreachable";
        out.reason = pre.reason;
        out.duration_ms = Date.now() - t0;
        return { outcome: out, page };
      }

      if ((c.subgoals ?? []).length > 0) {
        const plan = new TaskPlan(c.goal, c.subgoals ?? [], path.join(os.tmpdir(), `online-${c.id}.json`), c.slots ?? {});
        const mw = run.middleware(() => newMiddleware(opts.maxSteps, actionDelayMs));
        for (let si = 0; si < plan.subgoals.length; si++) {
          const sg = plan.subgoals[si]!;
          // B1：同一用例内子目标之间的最小间距（start-to-start ≥ gap；首个子目标之前不等
          // ——用例级的间距已由 runSuite 的用例间 paceBeforeUnit 覆盖，这里只记录开始时刻）。
          if (si > 0) await paceBeforeUnit(paceClock);
          else if (paceClock.gapMs > 0) paceClock.lastStart = Date.now();
          const { rep, attempt, steps } = await runSubgoalWithRetries(
            mw as never, sg, plan, String(sg.start_url), page, session.pw, false, {}, paceClock,
          );
          // 本次子目标全部 attempt 的已执行动作（`steps` 是执行器 trace，跨重试累积）。
          actionsExecuted += countExecutedActions(steps);
          const last = (steps.length ? steps[steps.length - 1] : rep.steps[rep.steps.length - 1]) as
            { method?: string; confidence?: number } | undefined;
          out.subgoals.push({
            desc: sg.desc,
            done: rep.done === true,
            attempts: run.attempts.record(`case:${c.id}:${si}`, attempt),
            stop_reason: String(rep.stop_reason ?? ""),
            ...(rep.stop_code === undefined ? {} : { stop_code: String(rep.stop_code) }),
            steps: steps.length || rep.steps.length,
            ...(last?.method === undefined ? {} : { method: last.method }),
            ...(last?.confidence === undefined ? {} : { confidence: last.confidence }),
          });
          if (!rep.done) {
            out.reason = `subgoal ${out.subgoals.length}: ${rep.stop_reason}`;
            break;
          }
        }
      }

      for (const inv of c.invariants ?? []) {
        const held = await checkSignal(page as never, inv.signal);
        out.invariants.push({ id: inv.id, desc: inv.desc, held });
      }
      if (c.oracle) out.oracle = await checkOracle(page, c.oracle);

      const allSub = out.subgoals.every((s) => s.done);
      const allInv = out.invariants.every((i) => i.held);
      const oracleOk = out.oracle?.ok ?? true;
      out.status = allSub && allInv && oracleOk ? "passed" : "failed";
      if (out.status === "failed" && !out.reason) {
        out.reason = [
          ...out.subgoals.filter((s) => !s.done).map((s) => `subgoal: ${s.desc}`),
          ...out.invariants.filter((i) => !i.held).map((i) => `invariant: ${i.id}`),
          ...(out.oracle && !out.oracle.ok ? [`oracle: ${out.oracle.detail}`] : []),
        ].join("; ");
      }
    } catch (e) {
      out.status = "failed";
      out.reason = e instanceof Error ? e.message : String(e);
    } finally {
      out.duration_ms = Date.now() - t0;
      // expect_zero_actions 裁决（声明面可证伪）：0 条动作不改变结论（probe 照旧是 skipped
      // 环境观测，跳过 ≠ 通过）；N>0 条动作 = 声明被证伪，判**真失败**（套件退出码 1）。
      // 放在 finally：classify 提前返回 / 异常 / 正常完成三条路径都要过同一道门。
      out.actions_executed = actionsExecuted;
      if (c.expect_zero_actions === true && actionsExecuted > 0) {
        out.zero_action_violation = true;
        out.status = "failed";
        out.reason = `expected zero actions, ${actionsExecuted} executed`
          + (out.reason ? ` — otherwise observed: ${out.reason}` : "");
      }
      // 证据必须在 close 之前取（截图/DOM 是页面上的事实）；close 后只剩结果账。
      try {
        await writeCaseEvidence({ runId: path.basename(runDir), dir: runDir }, out, pageRef);
      } catch { /* 证据失败不改变结论 */ }
      await run.close();
    }
    return { outcome: out };
  });
  } finally {
    await displayRef.current?.close();
  }
}

export async function runSuite(
  cases: OnlineCase[], sites: Map<string, OnlineSite>, opts: RunOptions = {},
): Promise<{ suite: SuiteOutcome; code: number; dir: string }> {
  const started = Date.now();
  const run = createRun(opts.out);
  const sel = opts.tier ?? "default";
  const provider = await prepareDecisionSource(opts.provider);
  // B1：套件跟随 env 节奏（拍板：不显式关闭）；坏 env 值在任何用例之前响亮报错。
  const paceEnv = envPace(process.env);
  const paceActionsMs = paceEnv.between_actions_ms ?? 0;
  const paceClock = newPaceClock(paceEnv.between_steps_ms ?? 0);
  const outcomes: CaseOutcome[] = [];
  for (const c of cases) {
    const site = sites.get(c.site);
    if (!site) {
      outcomes.push({
        id: c.id, site: c.site, tier: c.tier, status: "failed", duration_ms: 0,
        reason: `unknown site ${c.site}`, subgoals: [], invariants: [],
        // 没拿到 site 就一个动作都没跑；字段是 CaseOutcome 的诚实事实（加载期校验会先拦掉
        // unknown site，这条分支只防手搓/绕过校验的调用方）。
        actions_executed: 0,
      });
      continue;
    }
    if (opts.verbose !== false) console.error(`=== ${c.id} (${c.site}, ${c.tier}) ===`);
    // B1：用例之间的最小间距（start-to-start ≥ gap；首个用例之前不等）。
    await paceBeforeUnit(paceClock);
    const base = (await runOneCase(c, site, run.dir, opts, paceClock, paceActionsMs)).outcome;
    const outcome = c.tier === "probe" ? applyProbeExpectations(c, base) : base;
    outcomes.push(outcome);
    if (opts.verbose !== false) console.error(`  -> ${outcome.status}${outcome.reason ? ` (${outcome.reason})` : ""}`);
  }

  const passed = outcomes.filter((c) => c.status === "passed").length;
  const failed = outcomes.filter((c) => c.status === "failed").length;
  const skipped = outcomes.filter((c) => c.status !== "passed" && c.status !== "failed").length;
  const suite: SuiteOutcome = {
    run_id: run.runId,
    started_at: new Date(started).toISOString(),
    tier: `${sel} (provider=${provider.name}, tier=${provider.tier})`,
    cases: outcomes,
    passed, failed, skipped,
    duration_ms: Date.now() - started,
    // B1 节奏标注（拍板：跟随 env + 标注）：全 0 时省略（默认档产物逐字节不变）。
    ...(paceClock.gapMs > 0 || paceClock.waitedMs > 0 || paceActionsMs > 0 ? {
      pace: {
        between_steps_ms: paceClock.gapMs,
        source: paceEnv.between_steps_ms === undefined ? "default" as const : "env" as const,
        total_waited_ms: paceClock.waitedMs,
      },
    } : {}),
  };
  writeSummary(run, suite);
  const code = suiteExitCode(failed, skipped, opts.requireAll);
  return { suite, code, dir: run.dir };
}