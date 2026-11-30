/**
 * 非门禁统计工具：扫 pilot run 的证据目录，输出可复算的 JSON + 人读摘要。
 *
 * 只读本地证据，不启动浏览器、不调用模型。缺 trace/end 时字段为 null 并进 problems，
 * 不把“读不到”冒充 0；真实站点证据只写 `$AMBERFLOW_HOME/pilot-stats/`，不提交仓库。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { amberflowHome } from "../src/support/amberflow-home.ts";

interface NamedCounts {
  abstain_reason: Record<string, number>;
  precondition_named: Record<string, number>;
  policy_refused: number;
  observation: number;
}

interface RunStats {
  run: string;
  trace: string | null;
  end: string | null;
  ok: boolean | null;
  verified: boolean | null;
  goal_reached: boolean | null;
  goal_evaluator: string | null;
  goal_mismatch: "signal_wrong" | "goal_without_proof" | null;
  proof: string | null;
  terminal_stop_code: string | null;
  degraded_reason: string | null;
  driver: string | null;
  steps: number | null;
  max_steps: number | null;
  asks: number | null;
  rule_picks: number | null;
  model_picks: number | null;
  failed_asks: number | null;
  handoffs: number | null;
  fallbacks: number | null;
  retries: number | null;
  abstains: number | null;
  precondition_named: number | null;
  commands: Record<string, number>;
  stop_codes: Record<string, number>;
  named: NamedCounts;
  exportability: null;
  replay: null;
  problems: string[];
}

interface Totals {
  runs: number;
  runs_with_trace: number;
  runs_with_end: number;
  verified_runs: number;
  goal_reached_runs: number;
  goal_failed_runs: number;
  goal_evaluated_runs: number;
  goal_unevaluated_runs: number;
  goal_mismatch_runs: number;
  goal_signal_wrong_runs: number;
  goal_without_proof_runs: number;
  evaluators: Record<string, number>;
  steps: number | null;
  asks: number | null;
  handoffs: number | null;
  fallbacks: number | null;
  retries: number | null;
  abstains: number | null;
  precondition_named: number | null;
  named: NamedCounts;
  commands: Record<string, number>;
  coverage: Record<string, number>;
  exportability: null;
  replay: null;
}

interface Scan {
  root: string;
  runs: RunStats[];
  totals: Totals;
  limitations: string[];
  root_problem: string | null;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function readJson(file: string): { value: Record<string, unknown> | null; problem: string | null } {
  if (!fs.existsSync(file)) return { value: null, problem: "missing" };
  try {
    const v: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
    return isObj(v) ? { value: v, problem: null } : { value: null, problem: "not a JSON object" };
  } catch (e) {
    return { value: null, problem: `invalid JSON: ${(e as Error).message}` };
  }
}

function readLines(file: string): { rows: Array<Record<string, unknown>>; bad: number; missing: boolean } {
  if (!fs.existsSync(file)) return { rows: [], bad: 0, missing: true };
  const rows: Array<Record<string, unknown>> = [];
  let bad = 0;
  for (const line of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
    const text = line.trim();
    if (text === "") continue;
    try {
      const v: unknown = JSON.parse(text);
      if (isObj(v)) rows.push(v); else bad += 1;
    } catch { bad += 1; }
  }
  return { rows, bad, missing: false };
}

function addCount(m: Record<string, number>, key: unknown): void {
  if (typeof key !== "string" || key === "") return;
  m[key] = (m[key] ?? 0) + 1;
}

const GOAL_EVALUATORS = ["human", "evaluator_model", "independent_agent"] as const;

/** 聚合一个 run 目录；trace 或 end 缺失是合法状态，只影响对应字段与 problems。 */
export function statsOfRun(dir: string): RunStats {
  const traceFile = path.join(dir, "pilot-trace.jsonl");
  const endFile = path.join(dir, "pilot-end.json");
  const trace = readLines(traceFile);
  const end = readJson(endFile);
  const goalResult = readJson(path.join(dir, "goal-result.json"));
  const e = end.value;
  const problems: string[] = [];
  if (trace.missing) problems.push("pilot-trace.jsonl missing");
  if (end.problem !== null) problems.push(`pilot-end.json ${end.problem}`);
  if (trace.bad > 0) problems.push(`${trace.bad} bad trace line(s)`);
  if (goalResult.problem !== null && goalResult.problem !== "missing") problems.push("goal-result.json " + goalResult.problem);
  let goalReached: boolean | null = null;
  let goalEvaluator: string | null = null;
  if (goalResult.value !== null) {
    const g = goalResult.value;
    const raw = g["goal_reached"];
    const quality: string[] = [];
    if (typeof raw !== "boolean") quality.push("goal_reached must be boolean");
    const evaluatorOk = typeof g["evaluator"] === "string"
      && (GOAL_EVALUATORS as readonly string[]).includes(g["evaluator"]);
    if (!evaluatorOk) quality.push("evaluator must be human|evaluator_model|independent_agent");
    const at = g["evaluated_at"];
    const atOk = typeof at === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(at)
      && !Number.isNaN(Date.parse(at));
    if (!atOk) quality.push("evaluated_at must be an ISO UTC timestamp");
    const ev = g["evidence"];
    const evOk = typeof ev === "string" && ev.trim() !== "" && !path.isAbsolute(ev)
      && !ev.split(/[\\/]/).includes("..") && fs.existsSync(path.join(dir, ev));
    const rubricOk = typeof g["rubric_sha256"] === "string" && /^[a-f0-9]{64}$/i.test(g["rubric_sha256"]);
    if (typeof raw === "boolean" && raw === false) {
      // 否定判定是保守的：缺证据/哈希只记 problem，仍计入 failed，绝不把失败洗成未评估。
      // 否定判定永远保留：元数据不合格只记 problem，不能把失败洗成未评估。
      goalReached = false;
      if (!evOk) problems.push("goal-result.json: false judgement without an existing evidence artifact");
      if (!rubricOk) problems.push("goal-result.json: false judgement without rubric_sha256");
      if (evaluatorOk) goalEvaluator = g["evaluator"] as string;
      if (!evaluatorOk || !atOk) problems.push("goal-result.json: " + quality.join("; "));
    } else if (typeof raw === "boolean" && raw === true) {
      if (!evOk) quality.push("evidence must be an existing relative artifact in the run dir");
      if (!rubricOk) quality.push("rubric_sha256 must be 64 hex chars");
      if (quality.length > 0) problems.push("goal-result.json: " + quality.join("; "));
      else { goalReached = true; goalEvaluator = g["evaluator"] as string; }
    } else {
      problems.push("goal-result.json: " + quality.join("; "));
    }
  }
  if (end.problem === null && e !== null && trace.missing) problems.push("pilot-end.json present without trace");

  const drives = trace.rows.filter((r) => r["type"] === "drive");
  const handoffRows = trace.rows.filter((r) => r["type"] === "handoff");
  const commands: Record<string, number> = {};
  for (const r of trace.rows.filter((x) => x["type"] === "command")) {
    addCount(commands, r["cmd"] ?? r["command"]);
  }
  const stops: Record<string, number> = {};
  const named: NamedCounts = { abstain_reason: {}, precondition_named: {}, policy_refused: 0, observation: 0 };
  for (const row of handoffRows) {
    const b = isObj(row["handoff"]) ? row["handoff"] : row;
    addCount(stops, b["stop_code"]);
    addCount(named.abstain_reason, b["abstain_reason"]);
    const pre = b["precondition_named"];
    if (isObj(pre)) addCount(named.precondition_named, pre["name"]);
    if (isObj(b["policy_refused"])) named.policy_refused += 1;
    if (isObj(b["observation"])) named.observation += 1;
  }
  const steps = num(e?.["steps"]) ?? (trace.missing ? null : drives.length);
  const handoffs = num(e?.["handoffs"]) ?? (trace.missing ? null : handoffRows.length);
  if (e !== null && trace.missing === false && num(e["steps"]) !== null && num(e["steps"]) !== drives.length) {
    problems.push(`steps mismatch: end=${String(e["steps"])} trace=${drives.length}`);
  }
  if (e !== null && trace.missing === false && num(e["handoffs"]) !== null && num(e["handoffs"]) !== handoffRows.length) {
    problems.push(`handoffs mismatch: end=${String(e["handoffs"])} trace=${handoffRows.length}`);
  }
  const traceRetries = trace.missing ? null : drives.filter((d) => d["retried"] === true).length;
  const traceAbstains = trace.missing ? null : handoffRows.filter((h) => {
    const b = isObj(h["handoff"]) ? h["handoff"] : h;
    return typeof b["abstain_reason"] === "string";
  }).length;
  const tracePre = trace.missing ? null : handoffRows.filter((h) => {
    const b = isObj(h["handoff"]) ? h["handoff"] : h;
    return isObj(b["precondition_named"]);
  }).length;
  const rawVerified = e !== null && typeof e["verified"] === "boolean" ? e["verified"] : null;
  const terminal = e !== null && typeof e["stop_code"] === "string" ? e["stop_code"] : null;
  const verified = rawVerified === true && terminal !== "final_signal_held" ? null : rawVerified;
  if (rawVerified === true && terminal !== "final_signal_held") problems.push("verified true without final_signal_held (excluded)");
  const degraded = e !== null && isObj(e["degraded"]) ? e["degraded"] : null;
  const mismatch = verified === null || goalReached === null ? null
    : verified && !goalReached ? "signal_wrong" : !verified && goalReached ? "goal_without_proof" : null;
  return {
    run: path.basename(dir), trace: trace.missing ? null : traceFile, end: end.problem === null ? endFile : null,
    ok: e !== null && typeof e["ok"] === "boolean" ? e["ok"] : null,
    verified,
    goal_reached: goalReached,
    goal_evaluator: goalEvaluator,
    goal_mismatch: mismatch,
    proof: e !== null && typeof e["proof"] === "string" ? e["proof"] : null,
    terminal_stop_code: terminal,
    degraded_reason: degraded !== null && typeof degraded["reason"] === "string" ? degraded["reason"] : null,
    driver: e !== null && typeof e["driver"] === "string" ? e["driver"] : null,
    steps, max_steps: num(e?.["max_steps"]),
    asks: num(e?.["model_asks"]), rule_picks: num(e?.["rule_picks"]), model_picks: num(e?.["model_picks"]),
    failed_asks: num(e?.["failed_asks"]), handoffs, fallbacks: num(e?.["fallbacks"]),
    retries: num(e?.["retries"]) ?? traceRetries,
    abstains: num(e?.["abstains"]) ?? traceAbstains,
    precondition_named: num(e?.["precondition_named"]) ?? tracePre,
    commands, stop_codes: stops, named, exportability: null, replay: null, problems,
  };
}

function countMapAdd(target: Record<string, number>, src: Record<string, number>): void {
  for (const [k, v] of Object.entries(src)) target[k] = (target[k] ?? 0) + v;
}

/** 扫 root 下一层各 run；root 本身是一个 run 也接受。目录不存在时 root_problem 非空。 */
export function statsOfRoot(root: string): Scan {
  if (!fs.existsSync(root)) {
    return { root, runs: [], root_problem: `root not found: ${root}`, totals: emptyTotals(), limitations: limitationsOf() };
  }
  if (!fs.statSync(root).isDirectory()) {
    return { root, runs: [], root_problem: `root is not a directory: ${root}`, totals: emptyTotals(), limitations: limitationsOf() };
  }
  const dirs = new Set<string>();
  if (fs.existsSync(path.join(root, "pilot-trace.jsonl")) || fs.existsSync(path.join(root, "pilot-end.json"))) dirs.add(root);
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(root, ent.name);
    if (fs.existsSync(path.join(dir, "pilot-trace.jsonl")) || fs.existsSync(path.join(dir, "pilot-end.json"))) dirs.add(dir);
  }
  const runs = [...dirs].sort().map(statsOfRun);
  const withField = (key: keyof RunStats): number => runs.filter((r) => r[key] !== null).length;
  const sum = (key: keyof RunStats): number | null => {
    if (runs.length === 0 || withField(key) !== runs.length) return null;
    return runs.reduce((n, r) => n + (typeof r[key] === "number" ? r[key] as number : 0), 0);
  };
  const named: NamedCounts = { abstain_reason: {}, precondition_named: {}, policy_refused: 0, observation: 0 };
  const commands: Record<string, number> = {};
  const evaluators: Record<string, number> = {};
  const coverage: Record<string, number> = {};
  for (const key of ["asks", "fallbacks", "retries", "abstains", "precondition_named", "steps", "handoffs"] as const) {
    coverage[key] = withField(key);
  }
  coverage["goal_reached"] = runs.filter((r) => r.goal_reached !== null).length;
  coverage["verified"] = runs.filter((r) => r.verified !== null).length;
  for (const r of runs) {
    countMapAdd(named.abstain_reason, r.named.abstain_reason);
    countMapAdd(named.precondition_named, r.named.precondition_named);
    named.policy_refused += r.named.policy_refused;
    named.observation += r.named.observation;
    countMapAdd(commands, r.commands);
    if (r.goal_evaluator !== null) addCount(evaluators, r.goal_evaluator);
  }
  return {
    root, runs, root_problem: null,
    totals: {
      runs: runs.length, runs_with_trace: withField("trace"), runs_with_end: withField("end"),
      verified_runs: runs.filter((r) => r.verified === true).length,
      goal_reached_runs: runs.filter((r) => r.goal_reached === true).length,
      goal_failed_runs: runs.filter((r) => r.goal_reached === false).length,
      goal_evaluated_runs: runs.filter((r) => r.goal_reached !== null).length,
      goal_unevaluated_runs: runs.filter((r) => r.goal_reached === null).length,
      goal_mismatch_runs: runs.filter((r) => r.goal_mismatch !== null).length,
      goal_signal_wrong_runs: runs.filter((r) => r.goal_mismatch === "signal_wrong").length,
      goal_without_proof_runs: runs.filter((r) => r.goal_mismatch === "goal_without_proof").length,
      evaluators,
      steps: sum("steps"), asks: sum("asks"), handoffs: sum("handoffs"), fallbacks: sum("fallbacks"),
      retries: sum("retries"), abstains: sum("abstains"), precondition_named: sum("precondition_named"),
      named, commands, coverage, exportability: null, replay: null,
    },
    limitations: limitationsOf(),
  };
}

function emptyTotals(): Totals {
  return {
    runs: 0, runs_with_trace: 0, runs_with_end: 0, verified_runs: 0, goal_reached_runs: 0,
    goal_failed_runs: 0, goal_evaluated_runs: 0, goal_unevaluated_runs: 0, goal_mismatch_runs: 0,
    goal_signal_wrong_runs: 0, goal_without_proof_runs: 0, evaluators: {}, steps: null, asks: null,
    handoffs: null, fallbacks: null, retries: null, abstains: null, precondition_named: null,
    named: { abstain_reason: {}, precondition_named: {}, policy_refused: 0, observation: 0 },
    commands: {}, coverage: {}, exportability: null, replay: null,
  };
}

function limitationsOf(): string[] {
  return [
    "pilot-trace.jsonl 没有 pilot_end/asks/fallbacks；这些取 pilot-end.json（缺失时为 null，不冒充 0）",
    "goal_reached 来自可选的 goal-result.json（评估者判定）；缺失为 null，工具不代替评估",
    "工具只校验 evaluator/时间/哈希/证据路径的形状；rubric 哈希与时序是承诺，不是工具可验证的独立性证明",
    "落地率由 F2b 报告侧按导出物重放计算；本工具只覆盖 pilot run 证据，不产出落地率",
    "exportability/replay 需要导出/重放产物，本工具不读、不推断",
    "steps 优先读 pilot-end.json，缺 end 才是 drive 行数；abstains/precondition_named 是 handoff 事件数",
    "totals 的数值只在所有 run 都有该字段时才给数，coverage 给出实际覆盖数",
  ];
}

function human(report: Scan): string {
  if (report.root_problem !== null) return `pilot stats: ${report.root_problem}`;
  const t = report.totals;
  const rows = report.runs.map((r) => r.run + ": goal=" + String(r.goal_reached)
    + " mismatch=" + String(r.goal_mismatch) + " verified=" + String(r.verified) + " steps=" + String(r.steps)
    + " retries=" + String(r.retries) + " terminal=" + String(r.terminal_stop_code)
    + " problems=" + (r.problems.length === 0 ? "-" : r.problems.join("; ")));
  return ["pilot stats: " + t.runs + " run(s), goal_reached=" + t.goal_reached_runs + "/" + t.goal_evaluated_runs
    + " evaluated (" + t.goal_unevaluated_runs + " unevaluated, " + t.goal_failed_runs + " failed), verified="
    + t.verified_runs + "/" + t.runs + ", mismatch=" + t.goal_mismatch_runs
    + " (signal_wrong=" + t.goal_signal_wrong_runs + ", goal_without_proof=" + t.goal_without_proof_runs + ")"
    + ", with_trace=" + t.runs_with_trace + ", with_end=" + t.runs_with_end,
    "steps=" + String(t.steps) + " asks=" + String(t.asks) + " handoffs=" + String(t.handoffs)
    + " fallbacks=" + String(t.fallbacks) + " retries=" + String(t.retries)
    + " abstains=" + String(t.abstains) + " precondition_named=" + String(t.precondition_named),
    "exportability=null replay=null coverage=" + JSON.stringify(t.coverage),
    ...rows].join("\n");
}

function selfTest(): number {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "af-pilot-stats-"));
  const full = path.join(root, "run-full");
  fs.mkdirSync(full, { recursive: true });
  const trace = [
    { i: 0, type: "drive", picked_by: "rule", action: { op: "click", target: "A", ok: true, changed: false } },
    { i: 1, type: "drive", picked_by: "rule", retried: true, action: { op: "click", target: "B", ok: true, changed: true } },
    { type: "handoff", handoff: { stop_code: "low_confidence", abstain_reason: "no-valid-target" } },
    { type: "command", cmd: "resume" },
  ];
  fs.writeFileSync(path.join(full, "pilot-trace.jsonl"), trace.map((l) => JSON.stringify(l)).join("\n") + "\n");
  fs.writeFileSync(path.join(full, "evidence.html"), "<div>target reached</div>");
  fs.writeFileSync(path.join(full, "goal-result.json"), JSON.stringify({
    goal_reached: true, evaluator: "human", evaluated_at: "2026-11-29T00:00:00Z",
    rubric_sha256: "a".repeat(64), evidence: "evidence.html",
  }));
  fs.writeFileSync(path.join(full, "pilot-end.json"), JSON.stringify({
    verified: true, ok: false, proof: "predeclared", stop_code: "final_signal_held",
    steps: 2, model_asks: 3, fallbacks: 1, retries: 1, abstains: 1, handoffs: 1,
  }));
  const endOnly = path.join(root, "run-end-only");
  fs.mkdirSync(endOnly, { recursive: true });
  fs.writeFileSync(path.join(endOnly, "pilot-end.json"), JSON.stringify({
    verified: true, stop_code: "final_signal_held", steps: 0, ok: true,
  }));
  const traceOnly = path.join(root, "run-trace-only");
  fs.mkdirSync(traceOnly, { recursive: true });
  fs.writeFileSync(path.join(traceOnly, "pilot-trace.jsonl"), JSON.stringify({ i: 0, type: "drive", action: { op: "click", target: "X", ok: true } }) + "\n");
  const signalWrong = path.join(root, "run-signal-wrong");
  fs.mkdirSync(signalWrong, { recursive: true });
  fs.writeFileSync(path.join(signalWrong, "pilot-trace.jsonl"), JSON.stringify({ type: "drive", action: { op: "click", ok: true } }) + "\n");
  fs.writeFileSync(path.join(signalWrong, "pilot-end.json"), JSON.stringify({
    verified: true, stop_code: "final_signal_held", steps: 1, model_asks: 1,
  }));
  fs.writeFileSync(path.join(signalWrong, "evidence.html"), "<div>wrong screen</div>");
  fs.writeFileSync(path.join(signalWrong, "goal-result.json"), JSON.stringify({
    goal_reached: false, evaluator: "evaluator_model", evaluated_at: "2026-11-29T00:00:00Z",
    rubric_sha256: "b".repeat(64), evidence: "evidence.html",
  }));
  const verifiedMismatch = path.join(root, "run-verified-mismatch");
  fs.mkdirSync(verifiedMismatch, { recursive: true });
  fs.writeFileSync(path.join(verifiedMismatch, "pilot-end.json"), JSON.stringify({
    verified: true, stop_code: "low_confidence", steps: 0,
  }));
  const thinFalse = path.join(root, "run-failed-thin");
  fs.mkdirSync(thinFalse, { recursive: true });
  fs.writeFileSync(path.join(thinFalse, "pilot-end.json"), JSON.stringify({ steps: 1 }));
  fs.writeFileSync(path.join(thinFalse, "goal-result.json"), JSON.stringify({
    goal_reached: false, evaluator: "human", evaluated_at: "2026-11-29T00:00:00Z",
  }));
  const badGoal = path.join(root, "run-bad-goal");
  fs.mkdirSync(badGoal, { recursive: true });
  fs.writeFileSync(path.join(badGoal, "pilot-end.json"), JSON.stringify({ steps: 1 }));
  fs.writeFileSync(path.join(badGoal, "goal-result.json"), JSON.stringify({ goal_reached: true }));
  const bad = path.join(root, "run-bad");
  fs.mkdirSync(bad, { recursive: true });
  fs.writeFileSync(path.join(bad, "pilot-trace.jsonl"), "not json\n");
  const report = statsOfRoot(root);
  const fullStats = report.runs.find((r) => r.run === "run-full")!;
  const endStats = report.runs.find((r) => r.run === "run-end-only")!;
  const traceStats = report.runs.find((r) => r.run === "run-trace-only")!;
  const checks: Array<[string, boolean]> = [
    ["runs", report.totals.runs === 8],
    ["verified", report.totals.verified_runs === 3],
    ["verified-mismatch", report.runs.find((r) => r.run === "run-verified-mismatch")!.verified === null
      && report.runs.find((r) => r.run === "run-verified-mismatch")!.problems.some((p) => p.includes("excluded"))],
    ["goal-reached", report.totals.goal_reached_runs === 1 && report.totals.goal_evaluated_runs === 3
      && report.totals.goal_failed_runs === 2 && fullStats.goal_reached === true],
    ["failed-thin", report.runs.find((r) => r.run === "run-failed-thin")!.goal_reached === false
      && report.runs.find((r) => r.run === "run-failed-thin")!.problems.length > 0],
    ["goal-failed-total", report.totals.goal_failed_runs === 2],
    ["goal-invalid", report.runs.find((r) => r.run === "run-bad-goal")!.goal_reached === null
      && report.runs.find((r) => r.run === "run-bad-goal")!.problems.some((p) => p.includes("goal-result.json"))],
    ["signal-wrong", report.totals.goal_mismatch_runs === 1 && report.totals.goal_signal_wrong_runs === 1
      && report.runs.find((r) => r.run === "run-signal-wrong")!.goal_mismatch === "signal_wrong"],
    ["steps", fullStats.steps === 2 && fullStats.retries === 1 && fullStats.asks === 3],
    ["end-only", endStats.steps === 0 && endStats.verified === true && (endStats.trace === null)],
    ["trace-only", traceStats.problems.some((p) => p.includes("pilot-end.json")) && traceStats.asks === null],
    ["bad-line", report.runs.find((r) => r.run === "run-bad")!.problems.some((p) => p.includes("bad trace line"))],
    ["coverage", report.totals.asks === null && report.totals.coverage["asks"] === 2
      && report.totals.goal_unevaluated_runs === 5],
    ["commands", fullStats.commands["resume"] === 1],
    ["named", fullStats.named.abstain_reason["no-valid-target"] === 1],
    ["missing-root", statsOfRoot(path.join(root, "nope")).root_problem !== null],
  ];
  const failed = checks.filter(([, ok]) => !ok).map(([k]) => k);
  if (failed.length > 0) {
    console.error("pilot-stats self-test FAIL: " + failed.join(","));
    console.error(JSON.stringify({ totals: report.totals, runs: report.runs.map((r) => [r.run, r.verified, r.goal_reached, r.stop_codes, r.problems]) }, null, 2));
    return 1;
  }
  console.log("pilot-stats self-test OK: " + human(report));
  return 0;
}

function main(argv: string[]): number {
  if (argv.includes("--self-test")) return selfTest();
  const valueOf = (flag: string): string | null => {
    const i = argv.indexOf(flag);
    if (i < 0) return null;
    const v = argv[i + 1];
    return v === undefined || v === "" ? null : v;
  };
  const root = valueOf("--root") ?? path.join(amberflowHome(), "pilot");
  const outDir = path.resolve(valueOf("--out") ?? path.join(amberflowHome(), "pilot-stats"));
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    console.error("pilot-stats: --root must be an existing directory: " + root);
    return 2;
  }
  const report = statsOfRoot(root);
  if (report.root_problem !== null) { console.error("pilot-stats: " + report.root_problem); return 2; }
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(outDir, stamp + ".json");
  fs.writeFileSync(file, JSON.stringify({ generated_at: new Date().toISOString(), ...report }, null, 2) + "\n");
  console.log(human(report));
  console.log("pilot-stats: wrote " + file);
  return 0;
}

const invoked = process.argv[1] === undefined ? "" : path.resolve(process.argv[1]);
if (invoked !== "" && invoked === path.resolve(fileURLToPath(import.meta.url))) process.exit(main(process.argv.slice(2)));
