/**
 * verify-observe-yield —— **非门禁**本地实验原型：量化「观察面替代」与「动作后观察合并」的收益。
 *
 * 问题（见 docs/MAIN_DRIVER_IMPLEMENTATION_PLAN.md §24）：走查里 observation 类调用占近半轮数；
 * 对同一组 5 张评论卡、同一组 4 字段（author/stars/time/body），逐条 read/observe 与一次批量
 * extract 各需要多少轮、回执多少字符、字段是否都取到？点 More 展开全文时，逐张 act+read 与
 * 「先点完、再一次性抽取」又差多少？
 *
 * 实验设计（确定性、零模型、真实 `amber session --input` 子进程；决策源设不可达）：
 *   - 夹具 `fixtures/engine/pilot/review-cards.html`：5 张评论卡（author/stars/time/body），
 *     默认全文；`?more=1` 时正文截断 + More 按钮，点击展开该卡全文。
 *   - 策略 A（逐条配方）：observe 一次 + 每卡 read text 整卡 + read attr 取星级。
 *   - 策略 B（批量替代）：一次 extract（rows=article.review，4 字段，maxItems=5；星级走行内
 *     子元素属性 `stars: ".stars@aria-label"`——夹具的 aria-label 只在子 `.stars` 上，行自身无）。
 *   - 策略 C1/C2（动作后观察）：`?more=1`，C1 每卡 act 点 More + read 正文；C2 先点完 5 次
 *     More 再用一次 extract 合并读取；另测 act 默认回执 / post:true 回执是否带正文。
 *   - 探针：分页（maxItems=4 → offset=4）、`@attr` 行作用域（.meta 行 → 全空）、
 *     `selector@attr` 子元素属性（`.meta` 行内 `.stars@aria-label` → 5/5；`span[role=img]@aria-label`）、
 *     `@` 闭集拒入（@innerText 与 `.stars@innerText`）。
 *
 * 口径与边界：
 *   - rounds = 观察/动作类协议请求数（read/observe/extract/act；不含 open/close）；
 *     chars = 这些回执的 JSONL 行字符数合计；act 回执里的机器计时数字（elapsed_ms /
 *     waited_ms / mutations）归一为单字符 0 以消除运行间抖动（A/B 无计时字段，等于原始长度）；
 *     est_tokens = chars / 2.8（**估算**；只算回执内容，不含每轮固定上下文税 c₀）。
 *   - 字段正确性 = 与夹具真值逐字段空白归一后完全一致；A/B 比 5 卡 × 4 字段 = 20/20。
 *   - 本工具只做本地 fixture 上的确定性 bench，不是完成裁决，不进 `npm run check` /
 *     `verify:lanes`；完成裁决仍在 `amber run` / `online/` 套件。
 *
 * 用法：node --experimental-strip-types tools/verify-observe-yield.ts
 * 退出码：0 全部断言通过 / 1 任一断言红或环境错误（chromium 缺失等）。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  EXTRACT_ATTR_CLOSED_SET_TEXT,
  EXTRACT_ATTR_WHITELIST,
  EXTRACT_FIELD_SELF,
} from "../src/app/session-extract-fields.ts";
import { SESSION_EVIDENCE_CAP_TABLE } from "../src/support/session-contract.ts";

const REPO = path.resolve(import.meta.dirname, "..");
const FIXTURE_REL = "fixtures/engine/pilot/review-cards.html";
const FIXTURE_PATH = path.join(REPO, FIXTURE_REL);
const SESSION_TIMEOUT_MS = 180_000;
const UNREACHABLE_PROVIDER = "http://127.0.0.1:1";
/** 字符 → token 的粗估口径（与 §24 账口径一致；是估算，不是 tokenizer 实测）。 */
const CHARS_PER_TOKEN = 2.8;
const AFTER_CAPS = SESSION_EVIDENCE_CAP_TABLE.after;

/* ------------------------------------------------------------------ 夹具真值 */

interface CardTruth {
  card: number;
  author: string;
  stars: number;
  time: string;
  lead: string;
  rest: string;
  body: string;
  glyphs: string;
}

/**
 * 5 张卡的唯一真值源；夹具里每张卡的 `.body` 被拆成 [`lead`, `rest`] 两个 `<span>`：
 * 默认全文；`?more=1` 时隐藏 `rest`，点 More 后 `lead+rest` 恰等于 `body`。
 */
const CARDS: readonly CardTruth[] = [
  {
    card: 1, author: "Kavi P", stars: 5, time: "2 weeks ago",
    lead: "The broth was rich and the noodles had a perfect chew; I",
    rest: " would come back for the breakfast bowl alone.",
    body: "The broth was rich and the noodles had a perfect chew; I would come back for the breakfast bowl alone.",
    glyphs: "★★★★★",
  },
  {
    card: 2, author: "Mara Lin", stars: 5, time: "3 days ago",
    lead: "A quiet corner with warm light and quick service. The seasonal plate was bright",
    rest: " and balanced, and the staff remembered our order from last time.",
    body: "A quiet corner with warm light and quick service. The seasonal plate was bright and balanced, and the staff remembered our order from last time.",
    glyphs: "★★★★★",
  },
  {
    card: 3, author: "Tomas R", stars: 4, time: "1 month ago",
    lead: "We came on a rainy Sunday and stayed for two hours. The soup was comforting, though the wait",
    rest: " for a table was longer than the sign promised; still worth a second visit.",
    body: "We came on a rainy Sunday and stayed for two hours. The soup was comforting, though the wait for a table was longer than the sign promised; still worth a second visit.",
    glyphs: "★★★★☆",
  },
  {
    card: 4, author: "Ines Duarte", stars: 5, time: "5 days ago",
    lead: "Everything felt considered from the first greeting to the last bite. The bread was still warm, the vegetables tasted",
    rest: " like they had just been picked, and the dessert menu alone deserves another trip across town.",
    body: "Everything felt considered from the first greeting to the last bite. The bread was still warm, the vegetables tasted like they had just been picked, and the dessert menu alone deserves another trip across town.",
    glyphs: "★★★★★",
  },
  {
    card: 5, author: "Noah K", stars: 3, time: "2 months ago",
    lead: "The room is pleasant and the coffee is strong, but our mains arrived lukewarm and the music made conversation hard. I would give it another chance on a quieter",
    rest: " weekday, though I would not plan a celebration here; next time I will ask for a seat by the window and order the smaller plates.",
    body: "The room is pleasant and the coffee is strong, but our mains arrived lukewarm and the music made conversation hard. I would give it another chance on a quieter weekday, though I would not plan a celebration here; next time I will ask for a seat by the window and order the smaller plates.",
    glyphs: "★★★☆☆",
  },
];
const CARD_COUNT = CARDS.length;
const starsLabel = (stars: number): string => `${stars} stars`;

/** 策略 A 从整卡 `innerText` 里解析字段时用的相对时间行形状。 */
const TIME_RE = /^\d+ (?:day|week|month|year)s? ago$/;

/**
 * 批量抽取字段：星级 aria-label 只在子 `.stars` 上（行元素无该属性），所以用行内子元素属性
 * `selector@attr`；行自身 `@attr` 的语义由 probes 里的 `.meta` 行对照钉住（仍为空）。
 */
const READ_FIELDS = { author: ".author", stars: ".stars@aria-label", time: ".time", body: ".body" } as const;

/* ------------------------------------------------------------------ 本地夹具服务 */

/** 只服务夹具页（`?more=1` 只改查询串，仍走同一路径）；监听随机端口，仅 127.0.0.1。 */
async function startFixtureServer(html: string): Promise<{
  origin: string;
  requests: string[];
  close(): Promise<void>;
}> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    requests.push(pathname);
    if (pathname !== "/review-cards.html") {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/* ------------------------------------------------------------------ 会话子进程 */

interface Step { id: number; request: Record<string, unknown> }

interface ResponseEntry {
  id: number;
  type: string;
  /** 原始 JSONL 行（一行一个响应）；receiptChars() 在它的基础上做计时常量归一后计 chars。 */
  line: string;
  obj: Record<string, unknown>;
}

interface SessionRun {
  label: string;
  exitCode: number;
  timedOut: boolean;
  entries: ResponseEntry[];
  byId: Map<number, ResponseEntry>;
  sessionEnds: Array<Record<string, unknown>>;
  stdoutLines: number;
  stderrTail: string;
  inputPath: string;
  evidenceDir: string;
}

/** 写 `--input` 文件并跑真实 `amber session`；按 id 收集协议响应（保留原始行用于 chars 口径）。 */
async function runSession(label: string, steps: Step[], rootDir: string): Promise<SessionRun> {
  const sessionDir = path.join(rootDir, label);
  fs.mkdirSync(sessionDir, { recursive: true });
  const inputFile = path.join(sessionDir, "requests.jsonl");
  fs.writeFileSync(inputFile, `${steps.map((s) => JSON.stringify({ id: s.id, ...s.request })).join("\n")}\n`);
  const home = path.join(sessionDir, "home");
  fs.mkdirSync(home, { recursive: true });
  const evidenceDir = path.join(sessionDir, "evidence");
  const child = spawn(process.execPath, [
    "--experimental-strip-types", "src/cli/main.ts", "session",
    "--input", inputFile,
    "--out", evidenceDir,
    "--idle-timeout-ms", String(SESSION_TIMEOUT_MS),
  ], {
    cwd: REPO,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      AMBERFLOW_HOME: home,
      // 决策源统一不可达：本实验只走 read/observe/extract/act 的确定性路径，不装配模型。
      AMBERFLOW_DECISION_BASE_URL: UNREACHABLE_PROVIDER,
      AMBERFLOW_DECISION_API_KEY: "unused-lane-key",
      AMBERFLOW_DECISION_MODEL: "unused-lane-model",
    },
  });
  const entries: ResponseEntry[] = [];
  const byId = new Map<number, ResponseEntry>();
  const sessionEnds: Array<Record<string, unknown>> = [];
  let stdoutLines = 0;
  let pending = "";
  let stderrTail = "";
  let timedOut = false;
  const handleLine = (raw: string): void => {
    const text = raw.trim();
    if (text === "") return;
    stdoutLines += 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return; // 非协议行不入账；最后按 id 缺失判红
    }
    if (typeof parsed !== "object" || parsed === null) return;
    const obj = parsed as Record<string, unknown>;
    if (obj["type"] === "session_end") { sessionEnds.push(obj); return; }
    const id = typeof obj["id"] === "number" ? (obj["id"] as number) : null;
    if (id === null) return;
    const entry: ResponseEntry = { id, type: String(obj["type"] ?? ""), line: text, obj };
    entries.push(entry);
    byId.set(id, entry);
  };
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    pending += chunk;
    let nl = pending.indexOf("\n");
    while (nl >= 0) {
      handleLine(pending.slice(0, nl));
      pending = pending.slice(nl + 1);
      nl = pending.indexOf("\n");
    }
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-4_000); });
  let timer: NodeJS.Timeout | undefined;
  const exitCode = await new Promise<number>((resolve) => {
    const finish = (code: number): void => {
      if (timer !== undefined) clearTimeout(timer);
      resolve(code);
    };
    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* already dead */ }
      finish(-99);
    }, SESSION_TIMEOUT_MS);
    child.on("close", (code) => {
      if (pending.trim() !== "") handleLine(pending);
      finish(code ?? -1);
    });
  });
  return { label, exitCode, timedOut, entries, byId, sessionEnds, stdoutLines, stderrTail, inputPath: inputFile, evidenceDir };
}

/* ------------------------------------------------------------------ 策略剧本 */

interface Script { steps: Step[]; ids: Map<string, number> }

function buildScript(build: (add: (key: string, request: Record<string, unknown>) => void) => void): Script {
  const ids = new Map<string, number>();
  const steps: Step[] = [];
  const add = (key: string, request: Record<string, unknown>): void => {
    const id = steps.length + 1;
    steps.push({ id, request });
    ids.set(key, id);
  };
  build(add);
  return { steps, ids };
}

function sid(script: Script, key: string): number {
  const id = script.ids.get(key);
  if (id === undefined) throw new Error(`剧本缺少步骤 ${key}`);
  return id;
}

function scriptA(origin: string): Script {
  return buildScript((add) => {
    add("open", { type: "open", url: `${origin}/review-cards.html` });
    add("observe", { type: "observe" });
    for (let i = 1; i <= CARD_COUNT; i++) {
      add(`read-text-${i}`, { type: "read", what: "text", selector: `article.review:nth-of-type(${i})` });
      add(`read-attr-${i}`, { type: "read", what: "attr", attr: "aria-label", selector: `article.review:nth-of-type(${i}) .stars` });
    }
    add("close", { type: "close" });
  });
}

function scriptB(origin: string): Script {
  return buildScript((add) => {
    add("open", { type: "open", url: `${origin}/review-cards.html` });
    add("extract", { type: "extract", rows: "article.review", fields: READ_FIELDS, maxItems: CARD_COUNT });
    add("close", { type: "close" });
  });
}

function scriptC1(origin: string): Script {
  return buildScript((add) => {
    add("open", { type: "open", url: `${origin}/review-cards.html?more=1` });
    for (let i = 1; i <= CARD_COUNT; i++) {
      add(`act-${i}`, { type: "act", op: "click", target: `#more-${i}` });
      add(`read-body-${i}`, { type: "read", what: "text", selector: `article.review:nth-of-type(${i}) .body` });
    }
    add("close", { type: "close" });
  });
}

function scriptC2(origin: string): Script {
  return buildScript((add) => {
    add("open", { type: "open", url: `${origin}/review-cards.html?more=1` });
    for (let i = 1; i <= CARD_COUNT; i++) add(`act-${i}`, { type: "act", op: "click", target: `#more-${i}` });
    add("extract", { type: "extract", rows: "article.review", fields: READ_FIELDS, maxItems: CARD_COUNT });
    add("close", { type: "close" });
  });
}

function scriptCProbe(origin: string): Script {
  return buildScript((add) => {
    add("open", { type: "open", url: `${origin}/review-cards.html?more=1` });
    for (let i = 1; i <= CARD_COUNT; i++) {
      add(`act-${i}`, { type: "act", op: "click", target: `#more-${i}`, post: true });
    }
    add("close", { type: "close" });
  });
}

function scriptProbes(origin: string): Script {
  return buildScript((add) => {
    add("open", { type: "open", url: `${origin}/review-cards.html` });
    add("page1", { type: "extract", rows: "article.review", fields: READ_FIELDS, maxItems: 4 });
    add("page2", { type: "extract", rows: "article.review", fields: READ_FIELDS, maxItems: 4, offset: 4 });
    // `.meta` 行有子 `.stars`（带 aria-label），但行元素本身没有 aria-label：行自身 `@attr` 空，
    // 行内子元素 `selector@attr` 取到——同一行上对照新旧语义。
    add("meta-row", { type: "extract", rows: "article.review .meta", fields: { stars: "@aria-label" }, maxItems: CARD_COUNT });
    add("meta-row-cell-attr", { type: "extract", rows: "article.review .meta", fields: { stars: ".stars@aria-label" }, maxItems: CARD_COUNT });
    // 快路径拒入检查只看 selector 部分：`:has-text(...)` 命中 PW-only → 回退逐行 locator 旧路径，
    // 仍然读行内 `.stars` 的 aria-label（同一字段语义在两套求值路径上对齐）。
    add("meta-row-legacy-cell-attr", { type: "extract", rows: "article.review .meta", fields: { stars: ".stars:has-text(\"★\")@aria-label" }, maxItems: CARD_COUNT });
    add("stars-row", { type: "extract", rows: ".stars", fields: { stars: "@aria-label" }, maxItems: CARD_COUNT });
    add("role-img-attr", { type: "extract", rows: "article.review", fields: { stars: "span[role=img]@aria-label" }, maxItems: CARD_COUNT });
    add("stars-text", { type: "extract", rows: "article.review", fields: { stars: ".stars" }, maxItems: CARD_COUNT });
    add("bad-attr", { type: "extract", rows: "article.review", fields: { body: "@innerText" }, maxItems: CARD_COUNT });
    add("bad-child-attr", { type: "extract", rows: "article.review", fields: { stars: ".stars@innerText" }, maxItems: CARD_COUNT });
    add("close", { type: "close" });
  });
}

/* ------------------------------------------------------------------ 断言/度量 helpers */

function check(problems: string[], condition: boolean, message: string): void {
  if (!condition) problems.push(message);
}

/** 空白归一：`read` 返回的 innerText 未 trim、`extract` 的字段值 trim 过，比对前统一成单空格。 */
function norm(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

/**
 * chars 口径 = 回执原始 JSONL 行字符数，但把 act 回执里的机器计时数字
 * （`elapsed_ms` / `waited_ms` / `mutations`）归一到单字符 `0`，消除运行间位数抖动。
 * A/B 的回执没有计时字段，因此 chars 与原始行长度逐字节相同；原始长度另存 rawChars。
 */
function receiptChars(line: string): number {
  return line.replace(/"(elapsed_ms|waited_ms|mutations)":\d+/g, '"$1":0').length;
}

function fmtInt(value: number): string {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function fmtTokens(chars: number): string {
  return (chars / CHARS_PER_TOKEN).toFixed(1);
}

function fmtRatio(a: number, b: number): string {
  return b === 0 ? "n/a" : (a / b).toFixed(2);
}

function fmtPctSaved(before: number, after: number): string {
  return before === 0 ? "n/a" : (((before - after) / before) * 100).toFixed(1);
}

function responseOf(run: SessionRun, script: Script, key: string, problems: string[]): ResponseEntry | undefined {
  const id = sid(script, key);
  const entry = run.byId.get(id);
  if (entry === undefined) {
    problems.push(`${run.label}: 步骤 ${key}（#${id}）无协议响应`);
    return undefined;
  }
  return entry;
}

function expectOk(entry: ResponseEntry | undefined, label: string, problems: string[]): boolean {
  if (entry === undefined) return false;
  const ok = entry.obj["ok"] === true;
  if (!ok) {
    problems.push(`${label}: ok 应 true（code=${JSON.stringify(entry.obj["code"])} reason=${JSON.stringify(entry.obj["reason"])}）`);
  }
  return ok;
}

function expectOpenClose(run: SessionRun, script: Script, problems: string[]): void {
  const open = responseOf(run, script, "open", problems);
  if (open !== undefined && expectOk(open, `${run.label}#open`, problems)) {
    check(problems, String(open.obj["url"] ?? "").includes("/review-cards.html"),
      `${run.label}#open: 应落到 /review-cards.html（拿到 ${JSON.stringify(open.obj["url"])}）`);
  }
  const close = responseOf(run, script, "close", problems);
  expectOk(close, `${run.label}#close`, problems);
}

interface ReceiptMetric {
  id: number;
  type: string;
  /** 计时归一后的回执字符数（用于跨次比较；A/B 等于 rawChars）。 */
  chars: number;
  /** 原始 JSONL 行字符数（含机器计时数字）。 */
  rawChars: number;
  ok: boolean;
}

interface Metrics {
  label: string;
  /** 观察/动作类请求数（read/observe/extract/act；不含 open/close）。 */
  opRounds: number;
  expectedOpRounds: number;
  /** 协议请求总数（含 open/close）。 */
  protocolMessages: number;
  opChars: number;
  rawOpChars: number;
  allChars: number;
  openChars: number;
  closeChars: number;
  estTokens: number;
  perKey: Record<string, ReceiptMetric>;
}

function collectMetrics(run: SessionRun, script: Script, problems: string[]): Metrics {
  const perKey: Record<string, ReceiptMetric> = {};
  let expectedOpRounds = 0;
  for (const step of script.steps) {
    const type = String(step.request["type"]);
    if (type !== "open" && type !== "close") expectedOpRounds += 1;
  }
  let opRounds = 0;
  let opChars = 0;
  let rawOpChars = 0;
  let allChars = 0;
  let openChars = 0;
  let closeChars = 0;
  for (const [key, id] of script.ids) {
    const step = script.steps.find((s) => s.id === id);
    const type = step === undefined ? "?" : String(step.request["type"]);
    const entry = run.byId.get(id);
    if (entry === undefined) {
      problems.push(`${run.label}: 步骤 ${key}（#${id} ${type}）无协议响应`);
      continue;
    }
    const chars = receiptChars(entry.line);
    const rawChars = entry.line.length;
    perKey[key] = { id, type, chars, rawChars, ok: entry.obj["ok"] === true };
    allChars += chars;
    if (type === "open") { openChars += chars; continue; }
    if (type === "close") { closeChars += chars; continue; }
    opRounds += 1;
    opChars += chars;
    rawOpChars += rawChars;
  }
  if (run.timedOut) problems.push(`${run.label}: 会话超时（${SESSION_TIMEOUT_MS}ms）`);
  if (run.exitCode !== 0) problems.push(`${run.label}: amber session 退出码 ${run.exitCode}（应 0）`);
  if (run.sessionEnds.length > 0) {
    problems.push(`${run.label}: 出现非预期 session_end（${JSON.stringify(run.sessionEnds[0])}）`);
  }
  if (run.byId.size !== script.steps.length) {
    problems.push(`${run.label}: 协议响应数 ${run.byId.size} ≠ 请求数 ${script.steps.length}`);
  }
  if (opRounds !== expectedOpRounds) {
    problems.push(`${run.label}: 观察/动作响应数 ${opRounds} ≠ 预期 ${expectedOpRounds}`);
  }
  return {
    label: run.label,
    opRounds,
    expectedOpRounds,
    protocolMessages: script.steps.length,
    opChars,
    rawOpChars,
    allChars,
    openChars,
    closeChars,
    estTokens: opChars / CHARS_PER_TOKEN,
    perKey,
  };
}

function sumType(metrics: Metrics, type: string): number {
  return Object.values(metrics.perKey).filter((m) => m.type === type).reduce((sum, m) => sum + m.chars, 0);
}

function countType(metrics: Metrics, type: string): number {
  return Object.values(metrics.perKey).filter((m) => m.type === type).length;
}

/** 策略 A 的整卡文本解析（模拟 agent 的常见手工配方：按行取 author/time/body）。 */
function parseCardText(raw: string): { author: string; time: string; body: string } | null {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
  if (lines.length < 3) return null;
  const timeIdx = lines.findIndex((l) => TIME_RE.test(l));
  if (timeIdx < 1) return null;
  return {
    author: lines[0]!,
    time: lines[timeIdx]!,
    body: lines.slice(timeIdx + 1).join(" "),
  };
}

function expectFields(
  actual: Record<string, unknown>, card: CardTruth, where: string, problems: string[],
): number {
  let ok = 0;
  const pairs: Array<[string, string, string]> = [
    ["author", card.author, String(actual["author"] ?? "")],
    ["stars", starsLabel(card.stars), String(actual["stars"] ?? "")],
    ["time", card.time, String(actual["time"] ?? "")],
    ["body", card.body, String(actual["body"] ?? "")],
  ];
  for (const [field, want, got] of pairs) {
    if (norm(want) === norm(got)) ok += 1;
    else problems.push(`${where}: 字段 ${field} 不一致（want=${JSON.stringify(norm(want))} got=${JSON.stringify(norm(got))}）`);
  }
  return ok;
}

/* ------------------------------------------------------------------ 夹具自检 */

function assertFixture(html: string, problems: string[]): void {
  check(problems, html.includes('class="review"'), "夹具缺少 article.review 卡片");
  check(problems, !/https?:\/\//i.test(html), "夹具含外部 URL——应零外部请求");
  check(problems, !/<script[^>]+\bsrc\s*=/i.test(html), "夹具含外部脚本 src——应零外部请求");
  check(problems, html.includes('params.get("more") === "1"'), "夹具缺少 ?more=1 截断模式开关");
  for (const card of CARDS) {
    check(problems, card.lead + card.rest === card.body, `真值卡 ${card.card}: lead+rest 应逐字节等于 body`);
    check(problems, card.glyphs.length === 5, `真值卡 ${card.card}: glyphs 应 5 颗星`);
    // 真实评论卡形状：aria-label 只在子 `.stars` 上，行元素自身没有——旧 `@attr` 行语义读不到，
    // 行内子元素属性 `selector@attr` 才取得到。
    check(problems, html.includes(`<article class="review" data-card="${card.card}">`),
      `夹具缺卡 ${card.card} 的行元素（行元素不应镜像 aria-label）`);
    check(problems, !/<article[^>]*\baria-label=/.test(html),
      "夹具行元素不应带 aria-label（星级 aria-label 只放在子 .stars 上，模拟真实评论卡）");
    check(problems, html.includes(`<span class="author">${card.author}</span>`), `夹具缺卡 ${card.card} 的 author`);
    check(problems, html.includes(`<span class="stars" role="img" aria-label="${starsLabel(card.stars)}">${card.glyphs}</span>`),
      `夹具缺卡 ${card.card} 的 stars aria-label/glyphs`);
    check(problems, html.includes(`<span class="time">${card.time}</span>`), `夹具缺卡 ${card.card} 的 time`);
    check(problems, html.includes(`<span class="lead">${card.lead}</span>`), `夹具缺卡 ${card.card} 的 lead 段`);
    check(problems, html.includes(`<span class="rest">${card.rest}</span>`), `夹具缺卡 ${card.card} 的 rest 段`);
    check(problems, html.includes(`<button class="more" id="more-${card.card}" data-card="${card.card}"`),
      `夹具缺卡 ${card.card} 的 More 按钮`);
  }
}

/* ------------------------------------------------------------------ 各臂分析 */

interface ResultA {
  metrics: Metrics;
  observeChars: number;
  observeElements: number;
  observeAdmitted: number;
  observeBodyHits: number;
  readsChars: number;
  readsRounds: number;
  fieldsOk: number;
  fieldsTotal: number;
}

function analyzeA(run: SessionRun, script: Script, problems: string[]): ResultA {
  expectOpenClose(run, script, problems);
  const metrics = collectMetrics(run, script, problems);
  const observeChars = metrics.perKey["observe"]?.chars ?? 0;
  let observeElements = 0;
  let observeAdmitted = 0;
  let observeBodyHits = 0;
  const obs = responseOf(run, script, "observe", problems);
  if (obs !== undefined && expectOk(obs, `${run.label}#observe`, problems)) {
    const elements = Array.isArray(obs.obj["elements"]) ? obs.obj["elements"] as Array<Record<string, unknown>> : [];
    observeElements = elements.length;
    const counts = (obs.obj["counts"] ?? {}) as Record<string, unknown>;
    observeAdmitted = typeof counts["admitted"] === "number" ? counts["admitted"] : 0;
    const hasMoreRow = elements.some((e) => String(e["label"] ?? "") === "More");
    check(problems, observeElements > 0, `${run.label}#observe: 观察面为空（应至少含页面控件）`);
    check(problems, !hasMoreRow, `${run.label}#observe: 默认全文页不应出现 More 按钮`);
    // observe 是动作池面：本页 5 张评论卡不在 elements 里，正文也不应混进回执。
    observeBodyHits = CARDS.filter((c) => obs.line.includes(c.body)).length;
    check(problems, observeBodyHits === 0, `${run.label}#observe: observe 回执含 ${observeBodyHits}/${CARD_COUNT} 张卡的正文（动作池面不应含正文）`);
  }
  const fieldsTotal = CARD_COUNT * 4;
  let fieldsOk = 0;
  for (const card of CARDS) {
    const textEntry = responseOf(run, script, `read-text-${card.card}`, problems);
    const attrEntry = responseOf(run, script, `read-attr-${card.card}`, problems);
    if (textEntry === undefined || attrEntry === undefined) continue;
    const textOk = expectOk(textEntry, `${run.label}#read-text-${card.card}`, problems);
    const attrOk = expectOk(attrEntry, `${run.label}#read-attr-${card.card}`, problems);
    const textValue = textEntry.obj["value"];
    const starsValue = attrEntry.obj["value"];
    if (textOk) {
      check(problems, textEntry.obj["matched_count"] === 1,
        `${run.label}#read-text-${card.card}: 应命中 1 张卡（matched_count=${JSON.stringify(textEntry.obj["matched_count"])}）`);
    }
    if (attrOk) {
      check(problems, typeof starsValue === "string" && norm(starsValue) !== "",
        `${run.label}#read-attr-${card.card}: 星级 attr 为空`);
    }
    const parsed = typeof textValue === "string" ? parseCardText(textValue) : null;
    if (parsed === null) {
      problems.push(`${run.label}#read-text-${card.card}: 整卡文本无法解析出 author/time/body（value=${JSON.stringify(String(textValue ?? "").slice(0, 120))}）`);
      continue;
    }
    fieldsOk += expectFields({ author: parsed.author, stars: starsValue ?? "", time: parsed.time, body: parsed.body },
      card, `${run.label}#card-${card.card}`, problems);
  }
  check(problems, fieldsOk === fieldsTotal, `${run.label}: 字段一致 ${fieldsOk}/${fieldsTotal}（应 ${fieldsTotal}/${fieldsTotal}）`);
  const readsRounds = countType(metrics, "read");
  const readsChars = sumType(metrics, "read");
  check(problems, metrics.opRounds === 11, `${run.label}: op rounds 应 11（observe 1 + read 10），实得 ${metrics.opRounds}`);
  check(problems, readsRounds === 10, `${run.label}: 逐卡 read 应 10 次，实得 ${readsRounds}`);
  check(problems, observeChars > 0, `${run.label}: observe 回执字符数应 > 0`);
  return { metrics, observeChars, observeElements, observeAdmitted, observeBodyHits, readsChars, readsRounds, fieldsOk, fieldsTotal };
}

interface ResultB {
  metrics: Metrics;
  rows: number;
  count: number;
  capped: boolean;
  hasMore: boolean;
  total: number | undefined;
  blankRows: number;
  settled: boolean | undefined;
  fieldsOk: number;
  fieldsTotal: number;
}

function analyzeB(run: SessionRun, script: Script, problems: string[]): ResultB {
  expectOpenClose(run, script, problems);
  const metrics = collectMetrics(run, script, problems);
  const fieldsTotal = CARD_COUNT * 4;
  let fieldsOk = 0;
  let rows = 0;
  let count = -1;
  let capped = false;
  let hasMore = false;
  let total: number | undefined;
  let blankRows = -1;
  let settled: boolean | undefined;
  const ex = responseOf(run, script, "extract", problems);
  if (ex !== undefined && expectOk(ex, `${run.label}#extract`, problems)) {
    const rawRows = Array.isArray(ex.obj["rows"]) ? ex.obj["rows"] as Array<Record<string, unknown>> : [];
    rows = rawRows.length;
    count = typeof ex.obj["count"] === "number" ? ex.obj["count"] : -1;
    capped = ex.obj["capped"] === true;
    hasMore = ex.obj["has_more"] === true;
    total = typeof ex.obj["total"] === "number" ? ex.obj["total"] : undefined;
    blankRows = typeof ex.obj["blank_rows"] === "number" ? ex.obj["blank_rows"] : -1;
    settled = typeof ex.obj["settled"] === "boolean" ? ex.obj["settled"] : undefined;
    check(problems, rows === CARD_COUNT, `${run.label}#extract: rows=${rows} 应 ${CARD_COUNT}`);
    check(problems, count === CARD_COUNT, `${run.label}#extract: count=${count} 应 ${CARD_COUNT}`);
    check(problems, ex.obj["max_items"] === CARD_COUNT, `${run.label}#extract: max_items=${JSON.stringify(ex.obj["max_items"])} 应 ${CARD_COUNT}`);
    check(problems, blankRows === 0, `${run.label}#extract: blank_rows=${blankRows} 应 0`);
    check(problems, hasMore === false, `${run.label}#extract: has_more 应 false（一页够即止）`);
    check(problems, total === CARD_COUNT, `${run.label}#extract: total=${JSON.stringify(total)} 应 ${CARD_COUNT}`);
    check(problems, settled === true, `${run.label}#extract: settled=${JSON.stringify(ex.obj["settled"])} 应 true`);
    for (const card of CARDS) {
      const row = rawRows[card.card - 1];
      if (row === undefined) {
        problems.push(`${run.label}#extract: 缺第 ${card.card} 行`);
        continue;
      }
      fieldsOk += expectFields(row, card, `${run.label}#row-${card.card}`, problems);
    }
  }
  check(problems, fieldsOk === fieldsTotal, `${run.label}: 字段一致 ${fieldsOk}/${fieldsTotal}`);
  check(problems, metrics.opRounds === 1, `${run.label}: op rounds 应 1（一次 extract），实得 ${metrics.opRounds}`);
  return { metrics, rows, count, capped, hasMore, total, blankRows, settled, fieldsOk, fieldsTotal };
}

interface ResultC1 {
  metrics: Metrics;
  bodiesOk: number;
  actBodyHits: number;
  actChars: number;
  readChars: number;
}

function analyzeC1(run: SessionRun, script: Script, problems: string[]): ResultC1 {
  expectOpenClose(run, script, problems);
  const metrics = collectMetrics(run, script, problems);
  let bodiesOk = 0;
  let actBodyHits = 0;
  for (const card of CARDS) {
    const act = responseOf(run, script, `act-${card.card}`, problems);
    if (act !== undefined) {
      const ok = expectOk(act, `${run.label}#act-${card.card}`, problems);
      if (ok) {
        check(problems, act.obj["executed"] === true, `${run.label}#act-${card.card}: executed 应 true`);
        check(problems, act.obj["changed"] === true, `${run.label}#act-${card.card}: changed 应 true（展开改动了页面文本）`);
      }
      // 默认 act（无 post）的回执不应携带页面正文：全文 body 不出现在原始 JSON 行里。
      const hit = act.line.includes(card.body);
      if (hit) actBodyHits += 1;
      check(problems, !hit, `${run.label}#act-${card.card}: 默认 act 回执不应已含正文`);
      const after = (act.obj["after"] ?? {}) as Record<string, unknown>;
      check(problems, !("region_text" in after), `${run.label}#act-${card.card}: 默认 act 不应带 after.region_text`);
      check(problems, !("body" in act.obj), `${run.label}#act-${card.card}: act 顶层不应有 body 键`);
    }
    const read = responseOf(run, script, `read-body-${card.card}`, problems);
    if (read !== undefined && expectOk(read, `${run.label}#read-body-${card.card}`, problems)) {
      check(problems, read.obj["matched_count"] === 1, `${run.label}#read-body-${card.card}: matched_count 应 1`);
      if (norm(read.obj["value"]) === norm(card.body)) bodiesOk += 1;
      else problems.push(`${run.label}#read-body-${card.card}: 展开后正文不完整（want=${JSON.stringify(norm(card.body))} got=${JSON.stringify(norm(read.obj["value"]))}）`);
    }
  }
  check(problems, bodiesOk === CARD_COUNT, `${run.label}: 正文一致 ${bodiesOk}/${CARD_COUNT}`);
  check(problems, actBodyHits === 0, `${run.label}: 默认 act 回执含正文 ${actBodyHits}/${CARD_COUNT}（应 0）`);
  check(problems, metrics.opRounds === 10, `${run.label}: op rounds 应 10（5 act + 5 read），实得 ${metrics.opRounds}`);
  return { metrics, bodiesOk, actBodyHits, actChars: sumType(metrics, "act"), readChars: sumType(metrics, "read") };
}

interface ResultC2 {
  metrics: Metrics;
  actOk: number;
  fieldsOk: number;
  fieldsTotal: number;
  actChars: number;
  extractChars: number;
}

function analyzeC2(run: SessionRun, script: Script, problems: string[]): ResultC2 {
  expectOpenClose(run, script, problems);
  const metrics = collectMetrics(run, script, problems);
  const fieldsTotal = CARD_COUNT * 4;
  let actOk = 0;
  for (const card of CARDS) {
    const act = responseOf(run, script, `act-${card.card}`, problems);
    if (act === undefined) continue;
    if (expectOk(act, `${run.label}#act-${card.card}`, problems)) {
      if (act.obj["executed"] === true && act.obj["changed"] === true) actOk += 1;
      else problems.push(`${run.label}#act-${card.card}: executed/changed 应均 true（executed=${JSON.stringify(act.obj["executed"])} changed=${JSON.stringify(act.obj["changed"])}）`);
    }
  }
  let fieldsOk = 0;
  const ex = responseOf(run, script, "extract", problems);
  if (ex !== undefined && expectOk(ex, `${run.label}#extract`, problems)) {
    const rawRows = Array.isArray(ex.obj["rows"]) ? ex.obj["rows"] as Array<Record<string, unknown>> : [];
    check(problems, rawRows.length === CARD_COUNT, `${run.label}#extract: rows=${rawRows.length} 应 ${CARD_COUNT}`);
    check(problems, ex.obj["count"] === CARD_COUNT, `${run.label}#extract: count 应 ${CARD_COUNT}`);
    check(problems, ex.obj["has_more"] === false, `${run.label}#extract: has_more 应 false`);
    check(problems, ex.obj["blank_rows"] === 0, `${run.label}#extract: blank_rows 应 0`);
    for (const card of CARDS) {
      const row = rawRows[card.card - 1];
      if (row === undefined) {
        problems.push(`${run.label}#extract: 缺第 ${card.card} 行`);
        continue;
      }
      fieldsOk += expectFields(row, card, `${run.label}#row-${card.card}`, problems);
    }
  }
  check(problems, actOk === CARD_COUNT, `${run.label}: 5 次点击应全部 executed+changed（${actOk}/${CARD_COUNT}）`);
  check(problems, fieldsOk === fieldsTotal, `${run.label}: 字段一致 ${fieldsOk}/${fieldsTotal}`);
  check(problems, metrics.opRounds === 6, `${run.label}: op rounds 应 6（5 act + 1 extract），实得 ${metrics.opRounds}`);
  return { metrics, actOk, fieldsOk, fieldsTotal, actChars: sumType(metrics, "act"), extractChars: sumType(metrics, "extract") };
}

interface ResultCProbe {
  metrics: Metrics;
  ownBodyHits: number;
  regionMaxChars: number;
  admittedMaxItems: number;
  postChars: number;
}

function analyzeCProbe(run: SessionRun, script: Script, problems: string[]): ResultCProbe {
  expectOpenClose(run, script, problems);
  const metrics = collectMetrics(run, script, problems);
  let ownBodyHits = 0;
  let regionMaxChars = 0;
  let admittedMaxItems = 0;
  for (const card of CARDS) {
    const act = responseOf(run, script, `act-${card.card}`, problems);
    if (act === undefined) continue;
    if (!expectOk(act, `${run.label}#act-${card.card}`, problems)) continue;
    check(problems, act.obj["changed"] === true, `${run.label}#act-${card.card}: changed 应 true`);
    const after = (act.obj["after"] ?? {}) as Record<string, unknown>;
    const region = after["region_text"];
    check(problems, typeof region === "string" && region !== "", `${run.label}#act-${card.card}: post:true 应带 after.region_text`);
    if (typeof region === "string") {
      regionMaxChars = Math.max(regionMaxChars, region.length);
      check(problems, region.length <= AFTER_CAPS.regionTextMaxChars,
        `${run.label}#act-${card.card}: region_text ${region.length} 超上限 ${AFTER_CAPS.regionTextMaxChars}`);
      // 关键问题：这一次点击后的 act 回执里，能否拿到“被点卡片”的完整正文？
      if (norm(region).includes(norm(card.body))) ownBodyHits += 1;
    }
    const admitted = after["admitted"];
    check(problems, Array.isArray(admitted), `${run.label}#act-${card.card}: post:true 应带 after.admitted`);
    if (Array.isArray(admitted)) {
      admittedMaxItems = Math.max(admittedMaxItems, admitted.length);
      check(problems, admitted.length <= AFTER_CAPS.admittedMaxItems,
        `${run.label}#act-${card.card}: after.admitted ${admitted.length} 条超上限 ${AFTER_CAPS.admittedMaxItems}`);
    }
    check(problems, !("body" in act.obj), `${run.label}#act-${card.card}: act 顶层不应有 body 键`);
  }
  check(problems, ownBodyHits < CARD_COUNT,
    `${run.label}: post:true 的 region_text 覆盖被点卡片全文 ${ownBodyHits}/${CARD_COUNT}——不能假定 act 回执可替代 read/extract`);
  check(problems, metrics.opRounds === CARD_COUNT, `${run.label}: op rounds 应 ${CARD_COUNT}（5 次 post:true click），实得 ${metrics.opRounds}`);
  return { metrics, ownBodyHits, regionMaxChars, admittedMaxItems, postChars: metrics.opChars };
}

interface ResultProbes {
  metrics: Metrics;
  page1Rows: number;
  page2Rows: number;
  paginationFieldsOk: number;
  metaRowStars: string[];
  metaRowCellStars: string[];
  legacyCellStars: string[];
  starsRowStars: string[];
  roleImgStars: string[];
  glyphStars: string[];
  badAttrCode: string;
  badAttrProblems: unknown;
  badChildAttrCode: string;
  badChildAttrProblems: unknown;
}

function analyzeProbes(run: SessionRun, script: Script, problems: string[]): ResultProbes {
  expectOpenClose(run, script, problems);
  const metrics = collectMetrics(run, script, problems);
  let paginationFieldsOk = 0;
  const paginationTotal = CARD_COUNT * 4;

  // 分页：maxItems=4 → 第 1 页 4 行（has_more=true）；offset=4 → 第 2 页 1 行（has_more=false）。
  let page1Rows = 0;
  const p1 = responseOf(run, script, "page1", problems);
  if (p1 !== undefined && expectOk(p1, `${run.label}#page1`, problems)) {
    const rows = Array.isArray(p1.obj["rows"]) ? p1.obj["rows"] as Array<Record<string, unknown>> : [];
    page1Rows = rows.length;
    check(problems, rows.length === 4, `${run.label}#page1: rows=${rows.length} 应 4`);
    check(problems, p1.obj["count"] === 4, `${run.label}#page1: count 应 4`);
    check(problems, p1.obj["has_more"] === true, `${run.label}#page1: has_more 应 true（还有第 5 行）`);
    check(problems, p1.obj["total"] === CARD_COUNT, `${run.label}#page1: total 应 ${CARD_COUNT}`);
    check(problems, p1.obj["offset"] === 0, `${run.label}#page1: offset 应 0`);
    for (let i = 0; i < 4; i++) {
      const card = CARDS[i]!;
      const row = rows[i];
      if (row === undefined) { problems.push(`${run.label}#page1: 缺第 ${i + 1} 行`); continue; }
      paginationFieldsOk += expectFields(row, card, `${run.label}#page1-row-${i + 1}`, problems);
    }
  }
  let page2Rows = 0;
  const p2 = responseOf(run, script, "page2", problems);
  if (p2 !== undefined && expectOk(p2, `${run.label}#page2`, problems)) {
    const rows = Array.isArray(p2.obj["rows"]) ? p2.obj["rows"] as Array<Record<string, unknown>> : [];
    page2Rows = rows.length;
    check(problems, rows.length === 1, `${run.label}#page2: rows=${rows.length} 应 1`);
    check(problems, p2.obj["count"] === 1, `${run.label}#page2: count 应 1`);
    check(problems, p2.obj["has_more"] === false, `${run.label}#page2: has_more 应 false`);
    check(problems, p2.obj["total"] === CARD_COUNT, `${run.label}#page2: total 应 ${CARD_COUNT}`);
    check(problems, p2.obj["offset"] === 4, `${run.label}#page2: offset 应 4`);
    const row = rows[0];
    if (row === undefined) problems.push(`${run.label}#page2: 缺第 5 行`);
    else paginationFieldsOk += expectFields(row, CARDS[4]!, `${run.label}#page2-row-5`, problems);
  }
  check(problems, paginationFieldsOk === paginationTotal, `${run.label}: 分页两页合计字段一致 ${paginationFieldsOk}/${paginationTotal}`);

  // @attr 作用域：.meta 行（子 .stars 有 aria-label、行本身没有）→ 行自身 @attr 全空；
  // 行内子元素属性 selector@attr 取到；.stars 作行时 @attr 仍取到（行自身有该属性）。
  const metaStars: string[] = [];
  const metaRow = responseOf(run, script, "meta-row", problems);
  if (metaRow !== undefined && expectOk(metaRow, `${run.label}#meta-row`, problems)) {
    const rows = Array.isArray(metaRow.obj["rows"]) ? metaRow.obj["rows"] as Array<Record<string, unknown>> : [];
    check(problems, rows.length === CARD_COUNT, `${run.label}#meta-row: rows=${rows.length} 应 ${CARD_COUNT}`);
    for (const row of rows) metaStars.push(String(row["stars"] ?? ""));
    check(problems, metaStars.every((v) => v === ""),
      `${run.label}#meta-row: @aria-label 只读行元素自身——.meta 行应全空（实得 ${JSON.stringify(metaStars)}）`);
  }
  const metaCellStars: string[] = [];
  const metaCell = responseOf(run, script, "meta-row-cell-attr", problems);
  if (metaCell !== undefined && expectOk(metaCell, `${run.label}#meta-row-cell-attr`, problems)) {
    const rows = Array.isArray(metaCell.obj["rows"]) ? metaCell.obj["rows"] as Array<Record<string, unknown>> : [];
    check(problems, rows.length === CARD_COUNT, `${run.label}#meta-row-cell-attr: rows=${rows.length} 应 ${CARD_COUNT}`);
    for (const row of rows) metaCellStars.push(String(row["stars"] ?? ""));
    check(problems, metaCellStars.every((v, i) => norm(v) === starsLabel(CARDS[i]!.stars)),
      `${run.label}#meta-row-cell-attr: 行内 .stars@aria-label 应取到 ${JSON.stringify(CARDS.map((c) => starsLabel(c.stars)))}（实得 ${JSON.stringify(metaCellStars)}）`);
  }
  const legacyCellStars: string[] = [];
  const legacyCell = responseOf(run, script, "meta-row-legacy-cell-attr", problems);
  if (legacyCell !== undefined && expectOk(legacyCell, `${run.label}#meta-row-legacy-cell-attr`, problems)) {
    const rows = Array.isArray(legacyCell.obj["rows"]) ? legacyCell.obj["rows"] as Array<Record<string, unknown>> : [];
    check(problems, rows.length === CARD_COUNT, `${run.label}#meta-row-legacy-cell-attr: rows=${rows.length} 应 ${CARD_COUNT}`);
    for (const row of rows) legacyCellStars.push(String(row["stars"] ?? ""));
    check(problems, legacyCellStars.every((v, i) => norm(v) === starsLabel(CARDS[i]!.stars)),
      `${run.label}#meta-row-legacy-cell-attr: PW-only 子选择器回退旧路径后 .stars@aria-label 应取到 ${JSON.stringify(CARDS.map((c) => starsLabel(c.stars)))}（实得 ${JSON.stringify(legacyCellStars)}）`);
  }
  const starsRowStars: string[] = [];
  const starsRow = responseOf(run, script, "stars-row", problems);
  if (starsRow !== undefined && expectOk(starsRow, `${run.label}#stars-row`, problems)) {
    const rows = Array.isArray(starsRow.obj["rows"]) ? starsRow.obj["rows"] as Array<Record<string, unknown>> : [];
    check(problems, rows.length === CARD_COUNT, `${run.label}#stars-row: rows=${rows.length} 应 ${CARD_COUNT}`);
    for (const row of rows) starsRowStars.push(String(row["stars"] ?? ""));
    check(problems, starsRowStars.every((v, i) => norm(v) === starsLabel(CARDS[i]!.stars)),
      `${run.label}#stars-row: .stars 作行时 @aria-label 应取到 ${JSON.stringify(CARDS.map((c) => starsLabel(c.stars)))}（实得 ${JSON.stringify(starsRowStars)}）`);
  }
  const roleImgStars: string[] = [];
  const roleImg = responseOf(run, script, "role-img-attr", problems);
  if (roleImg !== undefined && expectOk(roleImg, `${run.label}#role-img-attr`, problems)) {
    const rows = Array.isArray(roleImg.obj["rows"]) ? roleImg.obj["rows"] as Array<Record<string, unknown>> : [];
    check(problems, rows.length === CARD_COUNT, `${run.label}#role-img-attr: rows=${rows.length} 应 ${CARD_COUNT}`);
    for (const row of rows) roleImgStars.push(String(row["stars"] ?? ""));
    check(problems, roleImgStars.every((v, i) => norm(v) === starsLabel(CARDS[i]!.stars)),
      `${run.label}#role-img-attr: span[role=img]@aria-label 应取到 ${JSON.stringify(CARDS.map((c) => starsLabel(c.stars)))}（实得 ${JSON.stringify(roleImgStars)}）`);
  }
  const glyphStars: string[] = [];
  const starsText = responseOf(run, script, "stars-text", problems);
  if (starsText !== undefined && expectOk(starsText, `${run.label}#stars-text`, problems)) {
    const rows = Array.isArray(starsText.obj["rows"]) ? starsText.obj["rows"] as Array<Record<string, unknown>> : [];
    check(problems, rows.length === CARD_COUNT, `${run.label}#stars-text: rows=${rows.length} 应 ${CARD_COUNT}`);
    for (const row of rows) glyphStars.push(String(row["stars"] ?? ""));
    check(problems, glyphStars.every((v, i) => norm(v) === CARDS[i]!.glyphs),
      `${run.label}#stars-text: 子 .stars 文本应得到星级字形 ${JSON.stringify(CARDS.map((c) => c.glyphs))}（实得 ${JSON.stringify(glyphStars)}）`);
  }

  // `@` 闭集：@aria-label 在白名单；@innerText 不是 HTML 属性 → 入口 config_error。
  let badAttrCode = "";
  let badAttrProblems: unknown;
  const bad = responseOf(run, script, "bad-attr", problems);
  if (bad !== undefined) {
    badAttrCode = String(bad.obj["code"] ?? "");
    badAttrProblems = bad.obj["problems"];
    check(problems, bad.obj["ok"] === false, `${run.label}#bad-attr: @innerText 应 ok:false`);
    check(problems, badAttrCode === "config_error", `${run.label}#bad-attr: 应 code:config_error（拿到 ${JSON.stringify(badAttrCode)}）`);
    const reason = String(bad.obj["reason"] ?? "");
    check(problems, reason.includes(EXTRACT_ATTR_CLOSED_SET_TEXT), `${run.label}#bad-attr: reason 应带闭集说明`);
    check(problems, reason.includes("@innerText"), `${run.label}#bad-attr: reason 应点名 @innerText`);
    check(problems, Array.isArray(badAttrProblems) && (badAttrProblems as Array<Record<string, unknown>>).some((p) => p["kind"] === "unknown_attr" && p["attr"] === "innerText"),
      `${run.label}#bad-attr: problems 应含 {kind:"unknown_attr", attr:"innerText"}`);
  }
  // `selector@attr` 同一白名单/同一报错口径：`.stars@innerText` 也必须在入口 config_error。
  let badChildAttrCode = "";
  let badChildAttrProblems: unknown;
  const badChild = responseOf(run, script, "bad-child-attr", problems);
  if (badChild !== undefined) {
    badChildAttrCode = String(badChild.obj["code"] ?? "");
    badChildAttrProblems = badChild.obj["problems"];
    check(problems, badChild.obj["ok"] === false, `${run.label}#bad-child-attr: .stars@innerText 应 ok:false`);
    check(problems, badChildAttrCode === "config_error",
      `${run.label}#bad-child-attr: 应 code:config_error（拿到 ${JSON.stringify(badChildAttrCode)}）`);
    const reason = String(badChild.obj["reason"] ?? "");
    check(problems, reason.includes(EXTRACT_ATTR_CLOSED_SET_TEXT), `${run.label}#bad-child-attr: reason 应带闭集说明`);
    check(problems, reason.includes("@innerText"), `${run.label}#bad-child-attr: reason 应点名 @innerText`);
    check(problems, reason.includes("selector@attr"), `${run.label}#bad-child-attr: 闭集说明应提示 selector@attr 可用`);
    check(problems, Array.isArray(badChildAttrProblems)
      && (badChildAttrProblems as Array<Record<string, unknown>>).some((p) => p["kind"] === "unknown_attr" && p["attr"] === "innerText" && p["raw"] === ".stars@innerText"),
      `${run.label}#bad-child-attr: problems 应含 {kind:"unknown_attr", attr:"innerText", raw:".stars@innerText"}`);
  }
  check(problems, EXTRACT_ATTR_WHITELIST.includes("aria-label"), "EXTRACT_ATTR_WHITELIST 应包含 aria-label");
  check(problems, !EXTRACT_ATTR_WHITELIST.includes("innertext"), "EXTRACT_ATTR_WHITELIST 不应包含 innertext");
  check(problems, EXTRACT_FIELD_SELF === "@self", "EXTRACT_FIELD_SELF 应为 @self");
  check(problems, EXTRACT_ATTR_CLOSED_SET_TEXT.includes("selector@attr"), "闭集说明应提示 selector@attr 可用");
  check(problems, metrics.opRounds === 10, `${run.label}: op rounds 应 10（10 次 extract），实得 ${metrics.opRounds}`);
  return { metrics, page1Rows, page2Rows, paginationFieldsOk, metaRowStars: metaStars, metaRowCellStars: metaCellStars,
    legacyCellStars, starsRowStars, roleImgStars, glyphStars, badAttrCode, badAttrProblems, badChildAttrCode, badChildAttrProblems };
}

/* ------------------------------------------------------------------ 入口 */

async function main(): Promise<number> {
  const problems: string[] = [];
  const html = fs.readFileSync(FIXTURE_PATH, "utf-8");
  assertFixture(html, problems);
  if (problems.length > 0) {
    for (const p of problems) console.error(`verify-observe-yield: FAIL — ${p}`);
    return 1;
  }
  const server = await startFixtureServer(html);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-verify-observe-yield-"));
  try {
    const origin = server.origin;
    const sA = scriptA(origin);
    const sB = scriptB(origin);
    const sC1 = scriptC1(origin);
    const sC2 = scriptC2(origin);
    const sCProbe = scriptCProbe(origin);
    const sProbes = scriptProbes(origin);
    const runA = await runSession("A", sA.steps, dir);
    const runB = await runSession("B", sB.steps, dir);
    const runC1 = await runSession("C1", sC1.steps, dir);
    const runC2 = await runSession("C2", sC2.steps, dir);
    const runCProbe = await runSession("C-probe", sCProbe.steps, dir);
    const runProbes = await runSession("probes", sProbes.steps, dir);
    const a = analyzeA(runA, sA, problems);
    const b = analyzeB(runB, sB, problems);
    const c1 = analyzeC1(runC1, sC1, problems);
    const c2 = analyzeC2(runC2, sC2, problems);
    const cprobe = analyzeCProbe(runCProbe, sCProbe, problems);
    const probes = analyzeProbes(runProbes, sProbes, problems);

    // 夹具服务只应收到 /review-cards.html（零外部路径；?more=1 也只是查询串）。
    // favicon 请求可能因浏览器版本出现，属于无害的本地 404，不计作外部路径。
    const stray = server.requests.filter((p) => p !== "/review-cards.html" && p !== "/favicon.ico");
    check(problems, stray.length === 0, `夹具服务收到非预期路径：${JSON.stringify(stray)}`);

    // ---- 主比较：策略 A（逐条 read+observe）vs 策略 B（一次 extract） ----
    const aObserveChars = a.observeChars;
    const aOpChars = a.metrics.opChars;
    const bOpChars = b.metrics.opChars;
    const aRounds = a.metrics.opRounds;
    const bRounds = b.metrics.opRounds;
    const aReadsOnlyRounds = a.readsRounds;
    const aReadsOnlyChars = a.readsChars;
    const roundRatio = fmtRatio(aRounds, bRounds);
    const charRatio = fmtRatio(aOpChars, bOpChars);
    const readsCharRatio = fmtRatio(aReadsOnlyChars, bOpChars);
    const bWithObserveRounds = bRounds + 1;
    const bWithObserveChars = bOpChars + aObserveChars;

    // ---- 动作后观察合并：C1（逐张 act+read）vs C2（5 act + 1 extract） ----
    const cRoundSaved = c1.metrics.opRounds - c2.metrics.opRounds;
    const cRoundPct = fmtPctSaved(c1.metrics.opRounds, c2.metrics.opRounds);
    const cCharRatio = fmtRatio(c1.metrics.opChars, c2.metrics.opChars);
    const cCharsSaved = c1.metrics.opChars - c2.metrics.opChars;
    const cReadVsExtractRatio = fmtRatio(c1.readChars, c2.extractChars);
    // C-probe 与 C2 的 5 次 act 恰好占同一组协议 id（2..6），比较 post:true 的额外开销时用 C2 的 act 合计更 apples-to-apples。
    const postExtraChars = cprobe.postChars - c2.actChars;
    const observedCheck = EXTRACT_ATTR_WHITELIST.length;
    const probeMatched = (vals: string[]): number =>
      vals.filter((v, i) => CARDS[i] !== undefined && norm(v) === starsLabel(CARDS[i]!.stars)).length;

    // 结构性断言（相对收益与字段断言之外，钉住策略形状本身）。
    check(problems, bRounds < aRounds, `脚本形状异常：B 轮数 ${bRounds} 应少于 A ${aRounds}`);
    check(problems, c2.metrics.opRounds < c1.metrics.opRounds, `脚本形状异常：C2 轮数 ${c2.metrics.opRounds} 应少于 C1 ${c1.metrics.opRounds}`);

    // ---- 输出 ----
    console.log(`verify-observe-yield: 夹具 ${FIXTURE_REL}（${CARD_COUNT} 张评论卡 × 4 字段；默认全文，?more=1 截断+More）`);
    console.log(`verify-observe-yield: 策略A（逐条：observe 1 + 每卡 read text 整卡 + read attr 星级）: rounds=${aRounds} op（协议 ${a.metrics.protocolMessages}，含 open/close）, chars=${fmtInt(aOpChars)}, est_tokens≈${fmtTokens(aOpChars)}（${CHARS_PER_TOKEN} chars/token 估算）`);
    console.log(`verify-observe-yield:   A 字段 ${a.fieldsOk}/${a.fieldsTotal} 一致；observe 参照：1 轮 ${fmtInt(aObserveChars)} chars（${a.observeElements} 元素/${a.observeAdmitted} admitted，正文 ${a.observeBodyHits}/${CARD_COUNT}）；逐卡 10 次 read：${fmtInt(aReadsOnlyChars)} chars`);
    console.log(`verify-observe-yield: 策略B（批量：1×extract rows=article.review, 4 字段, maxItems=${CARD_COUNT}）: rounds=${bRounds} op（协议 ${b.metrics.protocolMessages}）, chars=${fmtInt(bOpChars)}, est_tokens≈${fmtTokens(bOpChars)}`);
    console.log(`verify-observe-yield:   B 字段 ${b.fieldsOk}/${b.fieldsTotal} 一致；rows=${b.rows}, count=${b.count}, capped=${b.capped}, has_more=${b.hasMore}, total=${String(b.total)}, blank_rows=${b.blankRows}, settled=${String(b.settled)}`);
    console.log(`verify-observe-yield: 节省（A→B）: rounds ${aRounds}→${bRounds}（省 ${aRounds - bRounds} 轮，${roundRatio}×）；chars ${fmtInt(aOpChars)}→${fmtInt(bOpChars)}（省 ${fmtInt(aOpChars - bOpChars)}，${charRatio}×）；est_tokens≈${fmtTokens(aOpChars)}→≈${fmtTokens(bOpChars)}（${charRatio}×，估算）`);
    console.log(`verify-observe-yield:   参照①只算 A 的 10 次逐卡 read：${fmtInt(aReadsOnlyChars)} chars → B ${fmtInt(bOpChars)} chars（${readsCharRatio}×）；参照②B 若也先 observe 一次：${bWithObserveRounds} 轮 / ${fmtInt(bWithObserveChars)} chars（vs A ${aRounds} 轮 / ${fmtInt(aOpChars)} chars，${fmtRatio(aOpChars, bWithObserveChars)}×）；参照③单次 observe：${fmtInt(aObserveChars)} chars`);
    console.log(`verify-observe-yield:   注：est_tokens 仅按回执字符/${CHARS_PER_TOKEN} 估算，不含每轮固定上下文税 c₀；轮数节省的杠杆见上（少 ${aRounds - bRounds} 轮）。`);
    console.log(`verify-observe-yield:   chars 口径：回执 JSONL 行字符数；act 的 elapsed_ms/waited_ms/mutations 计时数字归一为单字符 0（消除运行抖动；A/B 无计时字段，等于原始长度；原始长度见 report.json 的 rawOpChars）。`);
    console.log(`verify-observe-yield: 策略C1（?more=1：逐张 5×(act 点 More + read 正文)）: rounds=${c1.metrics.opRounds} op（协议 ${c1.metrics.protocolMessages}）, chars=${fmtInt(c1.metrics.opChars)}, est_tokens≈${fmtTokens(c1.metrics.opChars)}；正文 ${c1.bodiesOk}/${CARD_COUNT} 一致；act 回执含正文 ${c1.actBodyHits}/${CARD_COUNT}（默认无 post，回执无正文字段）`);
    console.log(`verify-observe-yield: 策略C2（?more=1：先点完 5 次 More，再 1×extract 4 字段）: rounds=${c2.metrics.opRounds} op（协议 ${c2.metrics.protocolMessages}）, chars=${fmtInt(c2.metrics.opChars)}, est_tokens≈${fmtTokens(c2.metrics.opChars)}；字段 ${c2.fieldsOk}/${c2.fieldsTotal} 一致`);
    console.log(`verify-observe-yield: 动作后观察合并（C1→C2）: rounds ${c1.metrics.opRounds}→${c2.metrics.opRounds}（省 ${cRoundSaved} 轮，${cRoundPct}%）；chars ${fmtInt(c1.metrics.opChars)}→${fmtInt(c2.metrics.opChars)}（省 ${fmtInt(cCharsSaved)}，${cCharRatio}×）；5 次 act ${fmtInt(c1.actChars)}/${fmtInt(c2.actChars)} chars 不可合并（session act 单目标；C1/C2 同一点击、差 1 字符来自响应 id 位数），5 次 read 正文 ${fmtInt(c1.readChars)} chars → 1 次 extract ${fmtInt(c2.extractChars)} chars（${cReadVsExtractRatio}×，且 extract 同时取回 author/stars/time/body）`);
    console.log(`verify-observe-yield: act 回执探针（post:true）：默认 act 0/${CARD_COUNT} 含正文；post:true 仅带 after.region_text（≤${AFTER_CAPS.regionTextMaxChars} 字符，实测最大 ${cprobe.regionMaxChars}）与 after.admitted（≤${AFTER_CAPS.admittedMaxItems} 条，实测最多 ${cprobe.admittedMaxItems}），被点卡片全文命中 ${cprobe.ownBodyHits}/${CARD_COUNT}；post 回执合计 ${fmtInt(cprobe.postChars)} chars vs 默认 act ${fmtInt(c2.actChars)} chars（同 5 次点击，+${fmtInt(postExtraChars)} chars）——不能替代 read/extract`);
    console.log(`verify-observe-yield: 分页探针：maxItems=4 → rows=${probes.page1Rows}, has_more=true, total=5；offset=4 → rows=${probes.page2Rows}, has_more=false；两页合计字段 ${probes.paginationFieldsOk}/${CARD_COUNT * 4} 一致。注：B 的 capped=true 是「count>=cap」口径（5 行 + maxItems=5），一页是否够看 has_more=false/total=5`);
    console.log(`verify-observe-yield: @ 属性探针：EXTRACT_ATTR_WHITELIST 含 aria-label（${observedCheck} 项）；@attr 只读行元素自身——rows=article.review .meta @aria-label=${probes.metaRowStars.filter((v) => v === "").length}/${CARD_COUNT} 为空（子 .stars 有而 .meta 行没有），同行 fields:{stars:".stars@aria-label"}=${probeMatched(probes.metaRowCellStars)}/${CARD_COUNT} 取到（PW-only 子选择器回退旧路径=${probeMatched(probes.legacyCellStars)}/${CARD_COUNT}）；rows=.stars @aria-label=${probeMatched(probes.starsRowStars)}/${CARD_COUNT} 取到，rows=article.review span[role=img]@aria-label=${probeMatched(probes.roleImgStars)}/${CARD_COUNT} 取到，rows=article.review .stars=${probes.glyphStars.length}/${CARD_COUNT} 取到字形；@innerText → ${probes.badAttrCode}（闭集拒入），.stars@innerText → ${probes.badChildAttrCode}（闭集拒入）`);
    console.log(`verify-observe-yield: 证据目录 ${dir}`);

    const report = {
      fixture: FIXTURE_REL,
      charsPerToken: CHARS_PER_TOKEN,
      charsNote: "chars 为回执 JSONL 字符数，act 的 elapsed_ms/waited_ms/mutations 计时数字归一为单字符 0；rawOpChars 为未归一原始长度（A/B 两者相等）",
      tokenEstimateNote: "est_tokens = receipt chars / 2.8；仅为回执字符估算，不含每轮固定上下文税 c₀",
      cards: CARDS.map((c) => ({ card: c.card, author: c.author, stars: starsLabel(c.stars), time: c.time, body: c.body })),
      recipes: {
        A: sA.steps,
        B: sB.steps,
        C1: sC1.steps,
        C2: sC2.steps,
        CProbe: sCProbe.steps,
        probes: sProbes.steps,
      },
      arms: {
        A: {
          rounds: aRounds, protocolMessages: a.metrics.protocolMessages, chars: aOpChars,
          rawOpChars: a.metrics.rawOpChars,
          estTokens: a.metrics.estTokens, observeChars: aObserveChars,
          observeElements: a.observeElements, observeAdmitted: a.observeAdmitted, observeBodyHits: a.observeBodyHits,
          readsChars: aReadsOnlyChars, readsRounds: aReadsOnlyRounds,
          fieldsOk: a.fieldsOk, fieldsTotal: a.fieldsTotal,
          perKey: a.metrics.perKey,
        },
        B: {
          rounds: bRounds, protocolMessages: b.metrics.protocolMessages, chars: bOpChars,
          rawOpChars: b.metrics.rawOpChars,
          estTokens: b.metrics.estTokens, fieldsOk: b.fieldsOk, fieldsTotal: b.fieldsTotal,
          rows: b.rows, count: b.count, capped: b.capped, hasMore: b.hasMore, total: b.total,
          blankRows: b.blankRows, settled: b.settled, perKey: b.metrics.perKey,
        },
        C1: {
          rounds: c1.metrics.opRounds, protocolMessages: c1.metrics.protocolMessages,
          chars: c1.metrics.opChars, rawOpChars: c1.metrics.rawOpChars, estTokens: c1.metrics.estTokens,
          actChars: c1.actChars, readChars: c1.readChars,
          bodiesOk: c1.bodiesOk, actBodyHits: c1.actBodyHits, perKey: c1.metrics.perKey,
        },
        C2: {
          rounds: c2.metrics.opRounds, protocolMessages: c2.metrics.protocolMessages,
          chars: c2.metrics.opChars, rawOpChars: c2.metrics.rawOpChars, estTokens: c2.metrics.estTokens,
          actChars: c2.actChars, extractChars: c2.extractChars,
          fieldsOk: c2.fieldsOk, fieldsTotal: c2.fieldsTotal, perKey: c2.metrics.perKey,
        },
        CProbe: {
          rounds: cprobe.metrics.opRounds, chars: cprobe.postChars, rawOpChars: cprobe.metrics.rawOpChars,
          regionMaxChars: cprobe.regionMaxChars, admittedMaxItems: cprobe.admittedMaxItems,
          ownBodyHits: cprobe.ownBodyHits, perKey: cprobe.metrics.perKey,
        },
        probes: {
          rounds: probes.metrics.opRounds, chars: probes.metrics.opChars, rawOpChars: probes.metrics.rawOpChars,
          page1Rows: probes.page1Rows, page2Rows: probes.page2Rows,
          paginationFieldsOk: probes.paginationFieldsOk,
          metaRowStars: probes.metaRowStars, starsRowStars: probes.starsRowStars,
          metaRowCellStars: probes.metaRowCellStars, legacyCellStars: probes.legacyCellStars,
          roleImgStars: probes.roleImgStars,
          glyphStars: probes.glyphStars, badAttrCode: probes.badAttrCode, badChildAttrCode: probes.badChildAttrCode,
          perKey: probes.metrics.perKey,
        },
      },
      savings: {
        A_to_B: {
          rounds: { from: aRounds, to: bRounds, saved: aRounds - bRounds, ratio: aRounds / bRounds },
          chars: { from: aOpChars, to: bOpChars, saved: aOpChars - bOpChars, ratio: aOpChars / bOpChars },
          tokens: { from: a.metrics.estTokens, to: b.metrics.estTokens, ratio: a.metrics.estTokens / b.metrics.estTokens },
          A_reads_only: { rounds: aReadsOnlyRounds, chars: aReadsOnlyChars, charRatio: aReadsOnlyChars / bOpChars },
          B_with_observe: { rounds: bWithObserveRounds, chars: bWithObserveChars, charRatio: aOpChars / bWithObserveChars },
        },
        C1_to_C2: {
          rounds: { from: c1.metrics.opRounds, to: c2.metrics.opRounds, saved: cRoundSaved, pct: (cRoundSaved / c1.metrics.opRounds) * 100 },
          chars: { from: c1.metrics.opChars, to: c2.metrics.opChars, saved: cCharsSaved, ratio: c1.metrics.opChars / c2.metrics.opChars },
          reads_vs_extract: { readChars: c1.readChars, extractChars: c2.extractChars, ratio: c1.readChars / c2.extractChars },
          acts: { c1Chars: c1.actChars, c2Chars: c2.actChars },
        },
      },
      problems: [...problems],
    };
    const reportPath = path.join(dir, "report.json");
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);

    if (problems.length > 0) {
      for (const p of problems) console.error(`verify-observe-yield: FAIL — ${p}`);
      for (const run of [runA, runB, runC1, runC2, runCProbe, runProbes]) {
        if (run.stderrTail.trim() !== "") {
          console.error(`verify-observe-yield: ${run.label} stderr tail:\n${run.stderrTail.trim()}`);
        }
      }
      return 1;
    }

    console.log(`verify-observe-yield: OK — A（逐条 read+observe）rounds=${aRounds} chars=${fmtInt(aOpChars)} est_tokens≈${fmtTokens(aOpChars)}；B（一次 extract）rounds=${bRounds} chars=${fmtInt(bOpChars)} est_tokens≈${fmtTokens(bOpChars)}；节省 rounds ${aRounds}→${bRounds}（${roundRatio}×）、chars/tokens ${charRatio}×；字段 A ${a.fieldsOk}/${a.fieldsTotal}、B ${b.fieldsOk}/${b.fieldsTotal}；C1→C2 rounds ${c1.metrics.opRounds}→${c2.metrics.opRounds}（省 ${cRoundSaved} 轮，${cRoundPct}%）、chars ${fmtInt(c1.metrics.opChars)}→${fmtInt(c2.metrics.opChars)}（${cCharRatio}×）；C1 正文 ${c1.bodiesOk}/${CARD_COUNT}、C2 字段 ${c2.fieldsOk}/${c2.fieldsTotal}、默认 act 含正文 ${c1.actBodyHits}/${CARD_COUNT}、post:true 仅 ${cprobe.ownBodyHits}/${CARD_COUNT}；@attr 行作用域/selector@attr 子元素属性/分页/闭集探针通过`);
    return 0;
  } catch (e) {
    console.error(`verify-observe-yield: FAIL — ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    return 1;
  } finally {
    await server.close();
  }
}

process.exitCode = await main();
