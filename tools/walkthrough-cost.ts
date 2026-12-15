/**
 * 走查成本记账：从 DSH 原始会话日志复算 c0、tokens 结构、按 op 加权成本、成本模型与 10× 情景。
 *
 * 只读本地会话文件（`.jsonl` 或 zstd 压缩的 `.jsonl.zstd`），不启动浏览器、不调用模型。
 * tokens 全部来自 `assistant/message.usage`（实测）；c0 组成只统计 chars（文本字符数与工具
 * schema 的紧凑 JSON 字符数），不把 chars 当 tokens，只给 c0 tokens / chars 的聚合比值。
 *
 * 用法:
 *   node --experimental-strip-types tools/walkthrough-cost.ts <session.jsonl[.zstd]>... \
 *     [--json] [--target <tokens>] [--baseline <id|label>[,...]]
 *
 * 口径要点（实现即文档）:
 * - 轮数 N = `assistant/message` 条数；turn 内 step 重编号，轮次归属用 `(turn, step)`。
 * - a_eff = 2 * (ΣtotalTokens - N*c0) / (N*(N-1))，由总 token 反解，使
 *   `N*c0 + a_eff*N*(N-1)/2` 与实测 total 恒等；故“总残差”是恒等 0，拟合好坏看逐轮残差
 *   （T_i vs c0 + a_eff*i）以及独立斜率 a_ls / a_slope 的总量残差。
 * - 第 i 轮新增 a_i = T_{i+1} - T_i，权重 N-1-i；同轮多调用均分 a_i；无调用轮若产生 Δ
 *   记入 `(no-tool-call)`。加权和 = ΣtotalTokens - N*c0（望远镜求和恒等式）。
 * - 失败 = `tool/result` 渲染文本以 `FAIL <op>` 开头；code 取第一个 ` — ` 前冒号后的词。
 * - `message.isError` 但不是 `FAIL` 的宿主工具错误单列，不混进 FAIL 计数。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

type JsonObject = Record<string, unknown>;
type TurnValue = number | string;

interface RawEvent {
  type: string;
  data?: unknown;
  seq?: unknown;
  time?: unknown;
  id?: unknown;
  [key: string]: unknown;
}

interface ParsedUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  missingUsage: boolean;
  derivedTotal: boolean;
  missingCacheRead: boolean;
}

interface CallRecord {
  turn: TurnValue | null;
  step: number | null;
  name: string;
  op: string;
  callId: string | null;
}

interface RoundRecord {
  index: number;
  turn: TurnValue;
  step: number;
  usage: ParsedUsage;
  modelIndex: number | null;
  calls: CallRecord[];
}

interface SystemMessageRecord {
  index: number;
  chars: number;
  preview: string;
}

interface UserMessageRecord {
  index: number;
  chars: number;
  tag: string;
  preview: string;
}

interface HeaderRecord {
  reason: string | null;
  tools: unknown[] | null;
}

interface ContextRecord {
  provider: string | null;
  model: string | null;
  contextWindow: number | null;
}

interface TurnEndInfo {
  kind: string;
  code: string | null;
  status: number | null;
  messagePreview: string | null;
}

interface ModelCoverage {
  provider: string | null;
  model: string | null;
  contextWindow: number | null;
  rounds: number;
  firstRound: number | null;
  lastRound: number | null;
}

interface TurnReport {
  turn: TurnValue;
  rounds: number;
  c0Tokens: number;
  lastTokens: number;
  totalTokens: number;
  firstStep: number;
  lastStep: number;
  endReason: string | null;
  endCode: string | null;
  endStatus: number | null;
  endMessagePreview: string | null;
  aEffTokensPerRound: number | null;
}

interface C0MessageItem {
  tag?: string;
  chars: number;
  preview: string;
}

interface C0MessageGroup {
  messages: number;
  chars: number;
  items: C0MessageItem[];
}

interface ToolCharInfo {
  name: string;
  chars: number;
  isAmberflow: boolean;
}

interface C0ToolsComposition {
  available: boolean;
  headerReason: string | null;
  headerCount: number;
  headerReasons: Array<string | null>;
  schemaChangedAcrossHeaders: boolean;
  count: number | null;
  totalChars: number | null;
  amberflowCount: number | null;
  amberflowChars: number | null;
  amberflowShareOfTools: number | null;
  amberflowShareOfC0Chars: number | null;
  nonAmberflowChars: number | null;
  top5: ToolCharInfo[];
  all: ToolCharInfo[];
}

interface C0Composition {
  c0Tokens: number;
  initialSystem: C0MessageGroup;
  initialUser: C0MessageGroup;
  runtimeUser: C0MessageGroup;
  runtimeSystem: C0MessageGroup;
  tools: C0ToolsComposition;
  c0CharsTotal: number | null;
  systemShare: number | null;
  toolsShare: number | null;
  initialUserShare: number | null;
  tokensPerChar: number | null;
  charsPerToken: number | null;
}

interface OpReport {
  op: string;
  calls: number;
  m1Calls: number;
  isM1: boolean;
  rounds: number;
  deltaRounds: number;
  avgRoundDeltaTokens: number | null;
  attributedDeltaTokens: number;
  weightedContributionTokens: number;
  weightedShare: number | null;
  byTool: Record<string, number>;
}

interface M1Report {
  ops: string[];
  calls: number;
  weightedContributionTokens: number;
  weightedShare: number | null;
}

interface FailureReport {
  count: number;
  byCode: Record<string, number>;
  byOp: Record<string, number>;
  toolCalls: number;
  ratePerToolCall: number | null;
  nonFailToolErrors: number;
}

interface RoundSeriesRow {
  index: number;
  turn: TurnValue;
  step: number;
  totalTokens: number;
  deltaTokens: number | null;
  weight: number | null;
  callCount: number;
  ops: string[];
}

interface ModelFitReport {
  c0Tokens: number;
  aEffTokensPerRound: number | null;
  aSlopeTokensPerRound: number | null;
  aLsTokensPerRound: number | null;
  predictedTotalTokens: number | null;
  totalResidualTokens: number | null;
  totalResidualIsIdentity: boolean;
  perRoundResidual: {
    maeTokens: number;
    rmseTokens: number;
    maxAbsTokens: number;
    maxAbsRound: { index: number; turn: TurnValue; step: number } | null;
    r2: number | null;
  } | null;
  aLsPredictedTotalTokens: number | null;
  aLsResidualTokens: number | null;
  aSlopePredictedTotalTokens: number | null;
  aSlopeResidualTokens: number | null;
  weightedExpectedTokens: number;
  weightedSumTokens: number;
  weightedResidualTokens: number;
  deltaSumTokens: number;
  deltaMeanTokens: number | null;
  deltaMinTokens: number | null;
  deltaMaxTokens: number | null;
  negativeDeltaRounds: Array<{ index: number; turn: TurnValue; step: number; deltaTokens: number }>;
}

interface SessionReport {
  file: string;
  format: "jsonl" | "jsonl.zstd";
  sessionId: string;
  shortId: string;
  label: string | null;
  badLines: number;
  identity: {
    turns: number;
    rounds: number;
    toolCalls: number;
    toolResults: number;
    m1Calls: number;
    m1ShareOfCalls: number | null;
    retries: number;
  };
  model: {
    provider: string | null;
    model: string | null;
    contextWindow: number | null;
    initialProvider: string | null;
    initialModel: string | null;
    unmodeledRounds: number;
    models: ModelCoverage[];
  };
  usage: {
    totalTokens: number;
    cacheReadTokens: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadShare: number | null;
    outputShare: number | null;
    inputShare: number | null;
    componentSumDeltaTokens: number;
    missingUsageRounds: number;
    derivedTotalRounds: number;
    missingCacheReadRounds: number;
  };
  context: {
    c0Tokens: number;
    lastTokens: number;
    meanTokens: number;
    maxTokens: number;
    maxRound: { index: number; turn: TurnValue; step: number };
    S: number;
  };
  turns: TurnReport[];
  modelFit: ModelFitReport;
  c0Composition: C0Composition;
  ops: OpReport[];
  m1: M1Report;
  failures: FailureReport;
  rounds: RoundSeriesRow[];
  notes: string[];
}

interface MedianStats {
  totalTokens: number | null;
  rounds: number | null;
  c0Tokens: number | null;
  aEffTokensPerRound: number | null;
  aEffRuns: number;
  m1Calls: number | null;
}

interface FailureAggregate {
  count: number;
  byCode: Record<string, number>;
  byOp: Record<string, number>;
  toolCalls: number;
  ratePerToolCall: number | null;
  nonFailToolErrors: number;
}

interface ScenarioRow {
  c0Tokens: number;
  aEffTokensPerRound: number;
  exactN: number;
  nearestN: number;
  meetsTargetAtNearest: boolean;
  totalAtNearestTokens: number;
  multipleAtNearest: number;
  maxMeetingTargetN: number;
  totalAtMaxMeetingTargetTokens: number;
  multipleAtMaxMeetingTarget: number;
}

interface ScenarioReport {
  targetTokens: number;
  targetSource: "baselineMedian/10" | "explicit";
  baselineMedianTokens: number;
  baselineMedianRounds: number | null;
  baselineMedianC0Tokens: number;
  baselineMedianAEffTokensPerRound: number;
  formula: string;
  current: ScenarioRow;
  aHalved: ScenarioRow;
  c0Halved: ScenarioRow;
  grid: Array<{ n: number; predictedTotalTokens: number; multipleOfBaseline: number }>;
}

interface BaselineSummary {
  selection: { mode: "all" | "explicit"; specs: string[]; shortIds: string[]; labels: Array<string | null> };
  count: number;
  medians: MedianStats;
  failures: FailureAggregate;
}

interface Report {
  tool: "walkthrough-cost";
  schemaVersion: 1;
  method: {
    tokens: string;
    c0: string;
    rounds: string;
    modelFit: string;
    weightedContribution: string;
    m1: string[];
    failure: string;
    chars: string;
  };
  runs: SessionReport[];
  summary: {
    allRuns: { count: number; medians: MedianStats; failures: FailureAggregate };
    baseline: BaselineSummary;
    scenario: ScenarioReport | null;
    scenarioNote: string | null;
  };
}

interface CliOptions {
  files: string[];
  json: boolean;
  target: number | null;
  baselineSpecs: string[];
  help: boolean;
}

const M1_OPS = ["explore", "observe", "snapshot", "read_image", "bash"] as const;
const M1_SET = new Set<string>(M1_OPS);
const NO_CALL_BUCKET = "(no-tool-call)";
const SCENARIO_N = [225, 175, 150, 112, 80, 58] as const;
const MAX_ZSTD_BUFFER = 1024 * 1024 * 1024;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function numOrZero(value: unknown): number {
  return asFiniteNumber(value) ?? 0;
}

function normTurn(value: unknown): TurnValue | null {
  const n = asFiniteNumber(value);
  if (n !== null) return n;
  const s = asString(value);
  return s !== null && s.trim() !== "" ? s : null;
}

function normStep(value: unknown): number | null {
  const n = asFiniteNumber(value);
  if (n !== null) return n;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function eventData(event: RawEvent): JsonObject | null {
  return isRecord(event.data) ? event.data : null;
}

function textBlocks(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  const blocks: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") blocks.push(block.text);
  }
  return blocks;
}

function previewText(text: string, max = 80): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

function tagUserMessage(text: string): string {
  const trimmed = text.trimStart();
  if (trimmed.includes("继续刚才的任务")) return "resume";
  if (trimmed.startsWith("Agent lead sent a message:")) return "task";
  if (trimmed.startsWith("<system-reminder>")) {
    if (trimmed.includes("Time sampled while preparing")) return "time";
    if (trimmed.includes("workspace instructions")) return "workspace";
    if (trimmed.includes("information describes your current session")) return "session";
    if (trimmed.includes("skill is a reusable") || trimmed.includes("skill catalog")) return "skills";
    return "reminder";
  }
  return "other";
}

function addCount(map: Record<string, number>, key: string, amount = 1): void {
  map[key] = (map[key] ?? 0) + amount;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortedCounts(record: Record<string, number>): Record<string, number> {
  const entries = Object.entries(record).sort((a, b) => b[1] - a[1] || compareStrings(a[0], b[0]));
  return Object.fromEntries(entries) as Record<string, number>;
}

function median(values: number[]): number | null {
  const usable = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (usable.length === 0) return null;
  const mid = Math.floor(usable.length / 2);
  if (usable.length % 2 === 1) return usable[mid] ?? null;
  const left = usable[mid - 1];
  const right = usable[mid];
  return left === undefined || right === undefined ? null : (left + right) / 2;
}

function safeDivide(numerator: number, denominator: number): number | null {
  return denominator === 0 || !Number.isFinite(denominator) ? null : numerator / denominator;
}

function fmt(value: number | null | undefined, maxFrac = 0): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "n/a";
  const abs = Math.abs(value);
  const factor = 10 ** maxFrac;
  const rounded = Math.round(abs * factor) / factor;
  const negative = value < 0 && rounded !== 0;
  const fixed = rounded.toFixed(maxFrac);
  const dot = fixed.indexOf(".");
  const intPart = dot >= 0 ? fixed.slice(0, dot) : fixed;
  const fracRaw = dot >= 0 ? fixed.slice(dot + 1) : "";
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = fracRaw.replace(/0+$/, "");
  return `${negative ? "-" : ""}${grouped}${frac ? `.${frac}` : ""}`;
}

function fmtPct(share: number | null | undefined): string {
  if (share === null || share === undefined || !Number.isFinite(share)) return "n/a";
  const rounded = Math.round(share * 1000) / 10;
  return `${(rounded === 0 ? 0 : rounded).toFixed(1)}%`;
}

function fmtFixed(value: number | null | undefined, frac: number): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "n/a";
  return value.toFixed(frac);
}

function resolveSessionFile(input: string): string {
  const resolved = path.resolve(input);
  if (!fs.existsSync(resolved)) throw new Error(`session file not found: ${input}`);
  const stat = fs.statSync(resolved);
  if (stat.isDirectory()) {
    for (const name of ["session.v4.jsonl.zstd", "session.v4.jsonl", "session.jsonl.zstd", "session.jsonl"]) {
      const candidate = path.join(resolved, name);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    throw new Error(`no session.v4.jsonl[.zstd] in directory: ${input}`);
  }
  if (!stat.isFile()) throw new Error(`not a regular file: ${input}`);
  return resolved;
}

function readZstdText(file: string): string {
  const result = spawnSync("zstd", ["-dc", file], { maxBuffer: MAX_ZSTD_BUFFER });
  if (result.error) throw new Error(`zstd failed for ${file}: ${result.error.message}`);
  if (result.status !== 0) {
    const stderr = result.stderr ? result.stderr.toString("utf8").trim() : "";
    throw new Error(`zstd -dc failed for ${file} (exit ${String(result.status)}): ${stderr}`);
  }
  return result.stdout.toString("utf8");
}

function readSessionText(file: string): { text: string; format: "jsonl" | "jsonl.zstd" } {
  const fd = fs.openSync(file, "r");
  const head = Buffer.alloc(4);
  try {
    fs.readSync(fd, head, 0, 4, 0);
  } finally {
    fs.closeSync(fd);
  }
  const zstdMagic = head.length === 4 && head[0] === 0x28 && head[1] === 0xb5 && head[2] === 0x2f && head[3] === 0xfd;
  const ext = path.extname(file).toLowerCase();
  if (zstdMagic || ext === ".zstd" || ext === ".zst") {
    return { text: readZstdText(file), format: "jsonl.zstd" };
  }
  return { text: fs.readFileSync(file, "utf8"), format: "jsonl" };
}

function parseEvents(text: string): { events: RawEvent[]; badLines: number } {
  const events: RawEvent[] = [];
  let badLines = 0;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      badLines += 1;
      continue;
    }
    if (isRecord(value) && typeof value.type === "string") {
      events.push(value as RawEvent);
    } else {
      badLines += 1;
    }
  }
  return { events, badLines };
}

function fallbackSessionId(file: string): string {
  const dir = path.basename(path.dirname(file));
  if (dir !== "" && dir !== "." && dir !== path.sep) return dir;
  return path.basename(file).replace(/\.(jsonl|zstd|zst|json)$/gi, "");
}

function readUsage(data: JsonObject | null): ParsedUsage {
  const raw = data !== null && isRecord(data.usage) ? data.usage : null;
  const inputTokens = numOrZero(raw?.inputTokens);
  const outputTokens = numOrZero(raw?.outputTokens);
  const cacheReadTokens = numOrZero(raw?.cacheReadTokens);
  const totalRaw = asFiniteNumber(raw?.totalTokens);
  const totalTokens = totalRaw ?? inputTokens + outputTokens + cacheReadTokens;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    totalTokens,
    missingUsage: raw === null,
    derivedTotal: raw !== null && totalRaw === null,
    missingCacheRead: raw !== null && raw.cacheReadTokens === undefined,
  };
}

function opOfCall(name: string, rawArguments: unknown): string {
  if (name === "amberflow_session") {
    let args: unknown = rawArguments;
    if (typeof rawArguments === "string") {
      try {
        args = JSON.parse(rawArguments);
      } catch {
        return "amberflow_session:parse_error";
      }
    }
    if (isRecord(args) && typeof args.op === "string" && args.op.trim() !== "") return args.op;
    return "amberflow_session:?";
  }
  return name === "" ? "(unknown)" : name;
}

function parseFailText(trimmed: string): { op: string; code: string } {
  const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? "";
  const rest = firstLine.replace(/^FAIL\s+/, "");
  const colon = rest.indexOf(":");
  if (colon < 0) {
    const opMatch = /^([^\s\[]+)/.exec(rest);
    return { op: opMatch?.[1] ?? "unknown", code: "(unparsed)" };
  }
  const head = rest.slice(0, colon).trim();
  const opMatch = /^([^\s\[]+)/.exec(head);
  const op = opMatch?.[1] ?? (head === "" ? "unknown" : head);
  let after = rest.slice(colon + 1);
  const emDash = after.indexOf(" — ");
  if (emDash >= 0) after = after.slice(0, emDash);
  else {
    const enDash = after.indexOf(" – ");
    if (enDash >= 0) after = after.slice(0, enDash);
  }
  const words = after.trim().split(/\s+/);
  return { op, code: words[0] ?? "(empty)" };
}

function summarizeMessages(
  records: Array<{ chars: number; preview: string; tag?: string }>,
): C0MessageGroup {
  const items: C0MessageItem[] = records.map((record) => {
    const item: C0MessageItem = { chars: record.chars, preview: record.preview };
    if (record.tag !== undefined) item.tag = record.tag;
    return item;
  });
  return {
    messages: items.length,
    chars: items.reduce((sum, item) => sum + item.chars, 0),
    items,
  };
}

function analyzeSessionFile(inputFile: string): SessionReport {
  const file = resolveSessionFile(inputFile);
  const { text, format } = readSessionText(file);
  const { events, badLines } = parseEvents(text);

  const notes: string[] = [];
  if (badLines > 0) notes.push(`${badLines} malformed JSONL line(s) skipped`);

  const sessionEvent = events.find((event) => event.type === "session");
  const sessionId = sessionEvent !== undefined && typeof sessionEvent.id === "string" && sessionEvent.id !== ""
    ? sessionEvent.id
    : fallbackSessionId(file);
  const shortId = sessionId.slice(0, 8);
  let label: string | null = null;

  const systemMessages: SystemMessageRecord[] = [];
  const userMessages: UserMessageRecord[] = [];
  const headers: HeaderRecord[] = [];
  const contexts: ContextRecord[] = [];
  const roundRecords: RoundRecord[] = [];
  const callRecords: CallRecord[] = [];
  const turnEndMap = new Map<string, TurnEndInfo>();

  let firstAssistantIndex = -1;
  let currentModelIndex = -1;
  let toolResults = 0;
  let retryCount = 0;
  let nonFailToolErrors = 0;
  let failCount = 0;
  const failByCode: Record<string, number> = {};
  const failByOp: Record<string, number> = {};
  let missingUsageRounds = 0;
  let derivedTotalRounds = 0;
  let missingCacheReadRounds = 0;
  let unkeyedTurnEnds = 0;
  const fallbackSteps = new Map<string, number>();

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event === undefined) continue;
    const data = eventData(event);
    switch (event.type) {
      case "subagent/descriptor": {
        const descriptorLabel = asString(data?.label);
        if (descriptorLabel !== null) label = descriptorLabel;
        break;
      }
      case "request/context": {
        contexts.push({
          provider: asString(data?.provider),
          model: asString(data?.model),
          contextWindow: asFiniteNumber(data?.contextWindow),
        });
        currentModelIndex = contexts.length - 1;
        break;
      }
      case "request/header": {
        const header = data !== null && isRecord(data.header) ? data.header : null;
        const tools = header !== null && Array.isArray(header.tools) ? header.tools : null;
        headers.push({ reason: asString(data?.reason), tools });
        break;
      }
      case "assistant/message": {
        const turn = normTurn(data?.turn) ?? 1;
        const turnKey = String(turn);
        let step = normStep(data?.step);
        if (step === null) {
          const next = (fallbackSteps.get(turnKey) ?? 0) + 1;
          fallbackSteps.set(turnKey, next);
          step = next;
        }
        const usage = readUsage(data);
        if (usage.missingUsage) missingUsageRounds += 1;
        if (usage.derivedTotal) derivedTotalRounds += 1;
        if (usage.missingCacheRead) missingCacheReadRounds += 1;
        roundRecords.push({
          index: roundRecords.length,
          turn,
          step,
          usage,
          modelIndex: currentModelIndex >= 0 ? currentModelIndex : null,
          calls: [],
        });
        if (firstAssistantIndex < 0) firstAssistantIndex = index;
        break;
      }
      case "tool/call": {
        const name = asString(data?.name) ?? "(unknown)";
        callRecords.push({
          turn: normTurn(data?.turn),
          step: normStep(data?.step),
          name,
          op: opOfCall(name, data?.arguments),
          callId: asString(data?.callId),
        });
        break;
      }
      case "tool/result": {
        toolResults += 1;
        const message = data !== null && isRecord(data.message) ? data.message : null;
        const resultText = textBlocks(message?.content).join("\n");
        const trimmed = resultText.trimStart();
        const isError = message?.isError === true;
        if (/^FAIL\s/.test(trimmed)) {
          const parsed = parseFailText(trimmed);
          failCount += 1;
          addCount(failByCode, parsed.code);
          addCount(failByOp, parsed.op);
        } else if (isError) {
          nonFailToolErrors += 1;
        }
        break;
      }
      case "system/message": {
        const message = data !== null && isRecord(data.message) ? data.message : null;
        const content = message?.content ?? data?.content;
        const messageText = textBlocks(content).join("");
        systemMessages.push({ index, chars: messageText.length, preview: previewText(messageText) });
        break;
      }
      case "user/message": {
        const message = data !== null && isRecord(data.message) ? data.message : null;
        const content = data?.content ?? message?.content;
        const messageText = textBlocks(content).join("");
        userMessages.push({
          index,
          chars: messageText.length,
          tag: tagUserMessage(messageText),
          preview: previewText(messageText),
        });
        break;
      }
      case "turn/end": {
        const turn = normTurn(data?.turn);
        const reason = data !== null && isRecord(data.reason) ? data.reason : null;
        const error = reason !== null && isRecord(reason.error) ? reason.error : null;
        const info: TurnEndInfo = {
          kind: asString(reason?.kind) ?? "unknown",
          code: asString(error?.code),
          status: asFiniteNumber(error?.status),
          messagePreview: (() => {
            const message = asString(error?.message);
            return message === null ? null : previewText(message, 120);
          })(),
        };
        if (turn === null) {
          unkeyedTurnEnds += 1;
        } else {
          turnEndMap.set(String(turn), info);
        }
        break;
      }
      case "llm/retry": {
        retryCount += 1;
        break;
      }
      default:
        break;
    }
  }

  if (roundRecords.length === 0 || firstAssistantIndex < 0) {
    throw new Error(`no assistant/message rounds in ${file}`);
  }
  if (unkeyedTurnEnds > 0) notes.push(`${unkeyedTurnEnds} turn/end event(s) without a turn id`);

  const initialSystem = systemMessages.filter((message) => message.index < firstAssistantIndex);
  const runtimeSystem = systemMessages.filter((message) => message.index >= firstAssistantIndex);
  const initialUser = userMessages.filter((message) => message.index < firstAssistantIndex);
  const runtimeUser = userMessages.filter((message) => message.index >= firstAssistantIndex);

  const N = roundRecords.length;
  const totals = roundRecords.map((round) => round.usage.totalTokens);
  const totalTokens = totals.reduce((sum, value) => sum + value, 0);
  const c0 = totals[0] ?? 0;
  const last = totals[N - 1] ?? 0;
  const meanTokens = totalTokens / N;

  let maxTokens = totals[0] ?? 0;
  let maxIndex = 0;
  for (let i = 1; i < N; i += 1) {
    const value = totals[i] ?? 0;
    if (value > maxTokens) {
      maxTokens = value;
      maxIndex = i;
    }
  }
  const maxRoundRecord = roundRecords[maxIndex];
  const maxRound = {
    index: maxIndex,
    turn: maxRoundRecord?.turn ?? 1,
    step: maxRoundRecord?.step ?? 1,
  };

  let sumInput = 0;
  let sumOutput = 0;
  let sumCacheRead = 0;
  for (const round of roundRecords) {
    sumInput += round.usage.inputTokens;
    sumOutput += round.usage.outputTokens;
    sumCacheRead += round.usage.cacheReadTokens;
  }
  const componentSum = sumInput + sumOutput + sumCacheRead;
  const componentSumDelta = totalTokens - componentSum;

  // turn 级统计：多 turn 时各自 c0 / rounds；缺 turn/end 不崩，显式标 null。
  const turnOrder: TurnValue[] = [];
  for (const round of roundRecords) {
    if (!turnOrder.includes(round.turn)) turnOrder.push(round.turn);
  }
  const turns: TurnReport[] = turnOrder.map((turn) => {
    const rounds = roundRecords.filter((round) => round.turn === turn);
    const first = rounds[0];
    const lastRound = rounds[rounds.length - 1];
    const turnC0 = first?.usage.totalTokens ?? 0;
    const turnLast = lastRound?.usage.totalTokens ?? 0;
    const turnTotal = rounds.reduce((sum, round) => sum + round.usage.totalTokens, 0);
    const n = rounds.length;
    const end = turnEndMap.get(String(turn)) ?? null;
    return {
      turn,
      rounds: n,
      c0Tokens: turnC0,
      lastTokens: turnLast,
      totalTokens: turnTotal,
      firstStep: first?.step ?? 0,
      lastStep: lastRound?.step ?? 0,
      endReason: end === null ? null : end.kind,
      endCode: end === null ? null : end.code,
      endStatus: end === null ? null : end.status,
      endMessagePreview: end === null ? null : end.messagePreview,
      aEffTokensPerRound: n > 1 ? (2 * (turnTotal - n * turnC0)) / (n * (n - 1)) : null,
    };
  });
  const missingEndTurns = turns.filter((turn) => turn.endReason === null).map((turn) => String(turn.turn));
  if (missingEndTurns.length > 0) notes.push(`missing turn/end for turn(s): ${missingEndTurns.join(", ")}`);

  // 模型覆盖：按 request/context 事件顺序记录每轮实际所用 provider/model。
  const models: ModelCoverage[] = contexts.map((context) => ({
    provider: context.provider,
    model: context.model,
    contextWindow: context.contextWindow,
    rounds: 0,
    firstRound: null,
    lastRound: null,
  }));
  let unmodeledRounds = 0;
  for (const round of roundRecords) {
    if (round.modelIndex !== null && models[round.modelIndex] !== undefined) {
      const entry = models[round.modelIndex];
      if (entry !== undefined) {
        entry.rounds += 1;
        if (entry.firstRound === null) entry.firstRound = round.index + 1;
        entry.lastRound = round.index + 1;
      }
    } else {
      unmodeledRounds += 1;
    }
  }
  if (contexts.length === 0) notes.push("no request/context event: provider/model unavailable");
  if (unmodeledRounds > 0) notes.push(`${unmodeledRounds} round(s) before any request/context`);

  let dominantModel: ModelCoverage | null = null;
  for (const entry of models) {
    if (dominantModel === null || entry.rounds >= dominantModel.rounds) dominantModel = entry;
  }
  const initialContext = contexts[0] ?? null;

  // 调用归轮：按 (turn, step) 关联；同 key 重复时取后出现的轮并记 note。
  const roundByKey = new Map<string, number>();
  const duplicateRoundKeys: string[] = [];
  for (const round of roundRecords) {
    const key = `${String(round.turn)}:${String(round.step)}`;
    if (roundByKey.has(key)) duplicateRoundKeys.push(key);
    roundByKey.set(key, round.index);
  }
  if (duplicateRoundKeys.length > 0) {
    notes.push(`duplicate (turn,step) round keys: ${[...new Set(duplicateRoundKeys)].join(", ")}`);
  }
  const orphanCalls: CallRecord[] = [];
  for (const call of callRecords) {
    if (call.turn === null || call.step === null) {
      orphanCalls.push(call);
      continue;
    }
    const key = `${String(call.turn)}:${String(call.step)}`;
    const roundIndex = roundByKey.get(key);
    if (roundIndex === undefined) {
      orphanCalls.push(call);
      continue;
    }
    const round = roundRecords[roundIndex];
    if (round !== undefined) round.calls.push(call);
  }
  if (orphanCalls.length > 0) notes.push(`${orphanCalls.length} tool/call event(s) could not be matched to a round`);

  // 按 op 加权成本：a_i = T_{i+1} - T_i，权重 N-1-i；同轮多调用均分 a_i。
  interface OpAccumulator {
    op: string;
    calls: number;
    m1Calls: number;
    rounds: number;
    deltaRounds: number;
    rawDeltaSum: number;
    attributedDelta: number;
    weighted: number;
    byTool: Record<string, number>;
  }
  const opAcc = new Map<string, OpAccumulator>();
  const getOpAcc = (op: string): OpAccumulator => {
    const existing = opAcc.get(op);
    if (existing !== undefined) return existing;
    const created: OpAccumulator = {
      op,
      calls: 0,
      m1Calls: 0,
      rounds: 0,
      deltaRounds: 0,
      rawDeltaSum: 0,
      attributedDelta: 0,
      weighted: 0,
      byTool: {},
    };
    opAcc.set(op, created);
    return created;
  };
  for (const call of callRecords) {
    const acc = getOpAcc(call.op);
    acc.calls += 1;
    if (M1_SET.has(call.op)) acc.m1Calls += 1;
    addCount(acc.byTool, call.name);
  }

  const weightedExpected = totalTokens - N * c0;
  const roundSeries: RoundSeriesRow[] = [];
  let weightedSeriesSum = 0;
  let deltaSum = 0;
  const negativeDeltaRounds: Array<{ index: number; turn: TurnValue; step: number; deltaTokens: number }> = [];
  let deltaMin: number | null = null;
  let deltaMax: number | null = null;

  for (let i = 0; i < N; i += 1) {
    const round = roundRecords[i];
    if (round === undefined) continue;
    let delta: number | null = null;
    let weight: number | null = null;
    if (i < N - 1) {
      const next = roundRecords[i + 1];
      delta = (next?.usage.totalTokens ?? 0) - round.usage.totalTokens;
      weight = N - 1 - i;
      deltaSum += delta;
      weightedSeriesSum += delta * weight;
      deltaMin = deltaMin === null ? delta : Math.min(deltaMin, delta);
      deltaMax = deltaMax === null ? delta : Math.max(deltaMax, delta);
      if (delta < 0) {
        negativeDeltaRounds.push({ index: i, turn: round.turn, step: round.step, deltaTokens: delta });
      }

      const uniqueOps = [...new Set(round.calls.map((call) => call.op))];
      for (const op of uniqueOps) {
        const acc = getOpAcc(op);
        acc.deltaRounds += 1;
        acc.rawDeltaSum += delta;
      }
      if (round.calls.length === 0) {
        const bucket = getOpAcc(NO_CALL_BUCKET);
        bucket.rounds += 1;
        bucket.deltaRounds += 1;
        bucket.rawDeltaSum += delta;
        bucket.attributedDelta += delta;
        bucket.weighted += delta * weight;
      } else {
        const share = delta / round.calls.length;
        for (const call of round.calls) {
          const acc = getOpAcc(call.op);
          acc.attributedDelta += share;
          acc.weighted += share * weight;
        }
      }
    }
    for (const op of new Set(round.calls.map((call) => call.op))) getOpAcc(op).rounds += 1;
    roundSeries.push({
      index: i,
      turn: round.turn,
      step: round.step,
      totalTokens: round.usage.totalTokens,
      deltaTokens: delta,
      weight,
      callCount: round.calls.length,
      ops: round.calls.map((call) => call.op),
    });
  }
  if (negativeDeltaRounds.length > 0) {
    const first = negativeDeltaRounds[0];
    if (first !== undefined) {
      notes.push(
        `${negativeDeltaRounds.length} negative Δ round(s); first: round ${first.index + 1} (turn ${String(first.turn)} step ${first.step}) ${first.deltaTokens} tokens`,
      );
    }
  }

  const ops: OpReport[] = [...opAcc.values()]
    .filter((acc) => acc.calls > 0 || acc.deltaRounds > 0)
    .map((acc) => ({
      op: acc.op,
      calls: acc.calls,
      m1Calls: acc.m1Calls,
      isM1: M1_SET.has(acc.op),
      rounds: acc.rounds,
      deltaRounds: acc.deltaRounds,
      avgRoundDeltaTokens: acc.deltaRounds > 0 ? acc.rawDeltaSum / acc.deltaRounds : null,
      attributedDeltaTokens: acc.attributedDelta,
      weightedContributionTokens: acc.weighted,
      weightedShare: safeDivide(acc.weighted, weightedExpected),
      byTool: sortedCounts(acc.byTool),
    }))
    .sort((a, b) => b.weightedContributionTokens - a.weightedContributionTokens || b.calls - a.calls || compareStrings(a.op, b.op));

  const weightedOpSum = ops.reduce((sum, op) => sum + op.weightedContributionTokens, 0);
  const weightedResidual = weightedExpected - weightedOpSum;
  if (Math.abs(weightedResidual) > 1e-6) {
    notes.push(`weighted-sum identity residual ${weightedResidual} tokens (expected 0)`);
  }

  const m1Calls = callRecords.filter((call) => M1_SET.has(call.op)).length;
  const m1Weighted = ops.filter((op) => op.isM1).reduce((sum, op) => sum + op.weightedContributionTokens, 0);
  const m1: M1Report = {
    ops: [...M1_OPS],
    calls: m1Calls,
    weightedContributionTokens: m1Weighted,
    weightedShare: safeDivide(m1Weighted, weightedExpected),
  };

  // 成本模型拟合：a_eff 由 total 反解（总量恒等）；另给 OLS 斜率与端点斜率作交叉检查。
  const aEff = N > 1 ? (2 * (totalTokens - N * c0)) / (N * (N - 1)) : null;
  const aSlope = N > 1 ? (last - c0) / (N - 1) : null;
  let aLs: number | null = null;
  if (N > 1) {
    let numerator = 0;
    let denominator = 0;
    for (let i = 0; i < N; i += 1) {
      numerator += ((totals[i] ?? 0) - c0) * i;
      denominator += i * i;
    }
    aLs = denominator > 0 ? numerator / denominator : null;
  }
  const costTotal = (a: number): number => N * c0 + (a * N * (N - 1)) / 2;
  const predictedTotal = aEff === null ? null : costTotal(aEff);
  const totalResidual = predictedTotal === null ? null : predictedTotal - totalTokens;
  const aLsPredictedTotal = aLs === null ? null : costTotal(aLs);
  const aLsResidual = aLsPredictedTotal === null ? null : aLsPredictedTotal - totalTokens;
  const aSlopePredictedTotal = aSlope === null ? null : costTotal(aSlope);
  const aSlopeResidual = aSlopePredictedTotal === null ? null : aSlopePredictedTotal - totalTokens;

  let perRoundResidual: ModelFitReport["perRoundResidual"] = null;
  if (aEff !== null) {
    let absSum = 0;
    let squaredResidualSum = 0;
    let maxAbs = 0;
    let maxAbsIndex = 0;
    for (let i = 0; i < N; i += 1) {
      const residual = (totals[i] ?? 0) - (c0 + aEff * i);
      absSum += Math.abs(residual);
      squaredResidualSum += residual * residual;
      if (Math.abs(residual) > maxAbs) {
        maxAbs = Math.abs(residual);
        maxAbsIndex = i;
      }
    }
    let squaredTotal = 0;
    for (const value of totals) squaredTotal += (value - meanTokens) * (value - meanTokens);
    const maxRoundRecordForResidual = roundRecords[maxAbsIndex];
    perRoundResidual = {
      maeTokens: absSum / N,
      rmseTokens: Math.sqrt(squaredResidualSum / N),
      maxAbsTokens: maxAbs,
      maxAbsRound: maxRoundRecordForResidual === undefined
        ? null
        : { index: maxAbsIndex, turn: maxRoundRecordForResidual.turn, step: maxRoundRecordForResidual.step },
      r2: squaredTotal > 0 ? 1 - squaredResidualSum / squaredTotal : null,
    };
  }
  const normalizedTotalResidual = totalResidual !== null && Math.abs(totalResidual) < 1e-6 ? 0 : totalResidual;
  const normalizedWeightedResidual = Math.abs(weightedResidual) < 1e-6 ? 0 : weightedResidual;
  const modelFit: ModelFitReport = {
    c0Tokens: c0,
    aEffTokensPerRound: aEff,
    aSlopeTokensPerRound: aSlope,
    aLsTokensPerRound: aLs,
    predictedTotalTokens: predictedTotal,
    totalResidualTokens: normalizedTotalResidual,
    totalResidualIsIdentity: aEff !== null,
    perRoundResidual,
    aLsPredictedTotalTokens: aLsPredictedTotal,
    aLsResidualTokens: aLsResidual,
    aSlopePredictedTotalTokens: aSlopePredictedTotal,
    aSlopeResidualTokens: aSlopeResidual,
    weightedExpectedTokens: weightedExpected,
    weightedSumTokens: weightedOpSum,
    weightedResidualTokens: normalizedWeightedResidual,
    deltaSumTokens: deltaSum,
    deltaMeanTokens: N > 1 ? deltaSum / (N - 1) : null,
    deltaMinTokens: deltaMin,
    deltaMaxTokens: deltaMax,
    negativeDeltaRounds,
  };

  // c0 字符口径（不是 token）：初始 system + 初始 user + 初始 request/header 的工具 schema。
  const initialHeader = headers[0] ?? null;
  const headerReasons = headers.map((header) => header.reason);
  const headerSignatures = headers.map((header) => (header.tools === null ? "null" : JSON.stringify(header.tools)));
  const schemaChangedAcrossHeaders = headerSignatures.some((signature) => signature !== headerSignatures[0]);
  if (initialHeader === null) {
    notes.push("no request/header event: tool schema chars unavailable");
  } else if (headers.length > 1 && schemaChangedAcrossHeaders) {
    notes.push(`tool schema changed across ${headers.length} request/header events; c0 composition uses the initial header`);
  }
  if (runtimeSystem.length > 0) {
    notes.push(
      `${runtimeSystem.length} runtime system/message(s) (${runtimeSystem.reduce((sum, message) => sum + message.chars, 0)} chars) not included in initial c0 composition`,
    );
  }

  const initialSystemGroup = summarizeMessages(initialSystem);
  const initialUserGroup = summarizeMessages(initialUser);
  const runtimeUserGroup = summarizeMessages(runtimeUser);
  const runtimeSystemGroup = summarizeMessages(runtimeSystem);
  let toolsComposition: C0ToolsComposition;
  let c0CharsTotal: number | null = null;
  if (initialHeader !== null && initialHeader.tools !== null) {
    const allTools: ToolCharInfo[] = initialHeader.tools.map((tool) => {
      const record = isRecord(tool) ? tool : null;
      const name = asString(record?.name) ?? "(unnamed)";
      return { name, chars: JSON.stringify(tool ?? null).length, isAmberflow: name.startsWith("amberflow_") };
    });
    const totalToolChars = allTools.reduce((sum, tool) => sum + tool.chars, 0);
    const amberflowTools = allTools.filter((tool) => tool.isAmberflow);
    const amberflowChars = amberflowTools.reduce((sum, tool) => sum + tool.chars, 0);
    c0CharsTotal = initialSystemGroup.chars + initialUserGroup.chars + totalToolChars;
    const top5 = [...allTools]
      .sort((a, b) => b.chars - a.chars || compareStrings(a.name, b.name))
      .slice(0, 5);
    toolsComposition = {
      available: true,
      headerReason: initialHeader.reason,
      headerCount: headers.length,
      headerReasons,
      schemaChangedAcrossHeaders,
      count: allTools.length,
      totalChars: totalToolChars,
      amberflowCount: amberflowTools.length,
      amberflowChars,
      amberflowShareOfTools: safeDivide(amberflowChars, totalToolChars),
      amberflowShareOfC0Chars: c0CharsTotal > 0 ? amberflowChars / c0CharsTotal : null,
      nonAmberflowChars: totalToolChars - amberflowChars,
      top5,
      all: allTools,
    };
  } else {
    toolsComposition = {
      available: false,
      headerReason: initialHeader === null ? null : initialHeader.reason,
      headerCount: headers.length,
      headerReasons,
      schemaChangedAcrossHeaders,
      count: null,
      totalChars: null,
      amberflowCount: null,
      amberflowChars: null,
      amberflowShareOfTools: null,
      amberflowShareOfC0Chars: null,
      nonAmberflowChars: null,
      top5: [],
      all: [],
    };
  }
  const c0Composition: C0Composition = {
    c0Tokens: c0,
    initialSystem: initialSystemGroup,
    initialUser: initialUserGroup,
    runtimeUser: runtimeUserGroup,
    runtimeSystem: runtimeSystemGroup,
    tools: toolsComposition,
    c0CharsTotal,
    systemShare: c0CharsTotal !== null && c0CharsTotal > 0 ? initialSystemGroup.chars / c0CharsTotal : null,
    toolsShare: c0CharsTotal !== null && c0CharsTotal > 0 && toolsComposition.totalChars !== null
      ? toolsComposition.totalChars / c0CharsTotal
      : null,
    initialUserShare: c0CharsTotal !== null && c0CharsTotal > 0 ? initialUserGroup.chars / c0CharsTotal : null,
    tokensPerChar: c0CharsTotal !== null && c0CharsTotal > 0 ? c0 / c0CharsTotal : null,
    charsPerToken: c0CharsTotal !== null && c0 > 0 ? c0CharsTotal / c0 : null,
  };

  const toolCalls = callRecords.length;
  const failures: FailureReport = {
    count: failCount,
    byCode: sortedCounts(failByCode),
    byOp: sortedCounts(failByOp),
    toolCalls,
    ratePerToolCall: safeDivide(failCount, toolCalls),
    nonFailToolErrors,
  };

  if (missingUsageRounds > 0) notes.push(`${missingUsageRounds} round(s) without usage (total treated as 0)`);
  if (derivedTotalRounds > 0) notes.push(`${derivedTotalRounds} round(s) without totalTokens (derived from components)`);
  if (missingCacheReadRounds > 0) notes.push(`${missingCacheReadRounds} usage record(s) omit cacheReadTokens (counted as 0)`);

  return {
    file,
    format,
    sessionId,
    shortId,
    label,
    badLines,
    identity: {
      turns: turns.length,
      rounds: N,
      toolCalls,
      toolResults,
      m1Calls,
      m1ShareOfCalls: safeDivide(m1Calls, toolCalls),
      retries: retryCount,
    },
    model: {
      provider: dominantModel?.provider ?? null,
      model: dominantModel?.model ?? null,
      contextWindow: dominantModel?.contextWindow ?? null,
      initialProvider: initialContext?.provider ?? null,
      initialModel: initialContext?.model ?? null,
      unmodeledRounds,
      models,
    },
    usage: {
      totalTokens,
      cacheReadTokens: sumCacheRead,
      inputTokens: sumInput,
      outputTokens: sumOutput,
      cacheReadShare: safeDivide(sumCacheRead, totalTokens),
      outputShare: safeDivide(sumOutput, totalTokens),
      inputShare: safeDivide(sumInput, totalTokens),
      componentSumDeltaTokens: componentSumDelta,
      missingUsageRounds,
      derivedTotalRounds,
      missingCacheReadRounds,
    },
    context: {
      c0Tokens: c0,
      lastTokens: last,
      meanTokens,
      maxTokens,
      maxRound,
      S: last - c0,
    },
    turns,
    modelFit,
    c0Composition,
    ops,
    m1,
    failures,
    rounds: roundSeries,
    notes,
  };
}

function medianStats(runs: SessionReport[]): MedianStats {
  const aEffValues = runs
    .map((run) => run.modelFit.aEffTokensPerRound)
    .filter((value): value is number => value !== null);
  return {
    totalTokens: median(runs.map((run) => run.usage.totalTokens)),
    rounds: median(runs.map((run) => run.identity.rounds)),
    c0Tokens: median(runs.map((run) => run.context.c0Tokens)),
    aEffTokensPerRound: median(aEffValues),
    aEffRuns: aEffValues.length,
    m1Calls: median(runs.map((run) => run.identity.m1Calls)),
  };
}

function aggregateFailures(runs: SessionReport[]): FailureAggregate {
  let count = 0;
  let toolCalls = 0;
  let nonFailToolErrors = 0;
  const byCode: Record<string, number> = {};
  const byOp: Record<string, number> = {};
  for (const run of runs) {
    count += run.failures.count;
    toolCalls += run.failures.toolCalls;
    nonFailToolErrors += run.failures.nonFailToolErrors;
    for (const [code, amount] of Object.entries(run.failures.byCode)) addCount(byCode, code, amount);
    for (const [op, amount] of Object.entries(run.failures.byOp)) addCount(byOp, op, amount);
  }
  return {
    count,
    byCode: sortedCounts(byCode),
    byOp: sortedCounts(byOp),
    toolCalls,
    ratePerToolCall: safeDivide(count, toolCalls),
    nonFailToolErrors,
  };
}

function selectBaseline(runs: SessionReport[], specs: string[]): { mode: "all" | "explicit"; runs: SessionReport[]; specs: string[] } {
  if (specs.length === 0) return { mode: "all", runs, specs: [] };
  const selected: SessionReport[] = [];
  const unmatched: string[] = [];
  for (const spec of specs) {
    const needle = spec.toLowerCase();
    const matched = runs.filter((run) => {
      const haystacks = [run.sessionId, run.shortId, run.label ?? "", path.basename(path.dirname(run.file)), run.file];
      return haystacks.some((value) => value.toLowerCase().includes(needle));
    });
    if (matched.length === 0) unmatched.push(spec);
    for (const run of matched) {
      if (!selected.includes(run)) selected.push(run);
    }
  }
  if (unmatched.length > 0) {
    const available = runs.map((run) => `${run.shortId}${run.label === null ? "" : ` (${run.label})`}`).join(", ");
    throw new Error(`--baseline matched no run for: ${unmatched.join(", ")}; available: ${available}`);
  }
  if (selected.length === 0) throw new Error("--baseline selected no runs");
  return { mode: "explicit", runs: selected, specs };
}

function costAt(c0: number, a: number, n: number): number {
  return n * c0 + (a * n * (n - 1)) / 2;
}

function solveN(c0: number, a: number, target: number): number {
  if (a === 0) return c0 > 0 ? target / c0 : Number.NaN;
  const quadraticA = a / 2;
  const quadraticB = c0 - a / 2;
  const discriminant = quadraticB * quadraticB + 2 * a * target;
  if (discriminant < 0) return Number.NaN;
  const root = Math.sqrt(discriminant);
  const roots = [
    (-quadraticB + root) / (2 * quadraticA),
    (-quadraticB - root) / (2 * quadraticA),
  ].filter((value) => Number.isFinite(value) && value > 0);
  return roots.length > 0 ? Math.min(...roots) : Number.NaN;
}

function scenarioRow(c0: number, a: number, target: number, baselineTokens: number): ScenarioRow | null {
  if (!(c0 > 0) || !(a > 0) || !(target > 0) || !(baselineTokens > 0)) return null;
  const exactN = solveN(c0, a, target);
  if (!Number.isFinite(exactN) || exactN <= 0) return null;
  const nearestN = Math.max(1, Math.round(exactN));
  let maxMeetingTargetN = Math.max(0, Math.floor(exactN));
  while (maxMeetingTargetN > 0 && costAt(c0, a, maxMeetingTargetN) > target + 1e-9) maxMeetingTargetN -= 1;
  while (costAt(c0, a, maxMeetingTargetN + 1) <= target + 1e-9) maxMeetingTargetN += 1;
  const totalAtNearest = costAt(c0, a, nearestN);
  const totalAtMax = costAt(c0, a, maxMeetingTargetN);
  return {
    c0Tokens: c0,
    aEffTokensPerRound: a,
    exactN,
    nearestN,
    meetsTargetAtNearest: totalAtNearest <= target + 1e-9,
    totalAtNearestTokens: totalAtNearest,
    multipleAtNearest: baselineTokens / totalAtNearest,
    maxMeetingTargetN,
    totalAtMaxMeetingTargetTokens: totalAtMax,
    multipleAtMaxMeetingTarget: maxMeetingTargetN > 0 ? baselineTokens / totalAtMax : 0,
  };
}

function buildScenario(
  baseline: BaselineSummary,
  explicitTarget: number | null,
): { scenario: ScenarioReport | null; note: string | null } {
  const medianTokens = baseline.medians.totalTokens;
  const medianC0 = baseline.medians.c0Tokens;
  const medianA = baseline.medians.aEffTokensPerRound;
  if (medianTokens === null || medianTokens <= 0 || medianC0 === null || medianC0 <= 0 || medianA === null || medianA <= 0) {
    return {
      scenario: null,
      note: "baseline needs positive median tokens, c0 and a_eff (at least one run with N > 1)",
    };
  }
  const target = explicitTarget ?? medianTokens / 10;
  const targetSource: ScenarioReport["targetSource"] = explicitTarget === null ? "baselineMedian/10" : "explicit";
  const current = scenarioRow(medianC0, medianA, target, medianTokens);
  const aHalved = scenarioRow(medianC0, medianA / 2, target, medianTokens);
  const c0Halved = scenarioRow(medianC0 / 2, medianA, target, medianTokens);
  if (current === null || aHalved === null || c0Halved === null) {
    return { scenario: null, note: "quadratic has no positive root for these inputs" };
  }
  const grid = SCENARIO_N.map((n) => {
    const predicted = costAt(medianC0, medianA, n);
    return {
      n,
      predictedTotalTokens: predicted,
      multipleOfBaseline: predicted > 0 ? medianTokens / predicted : Number.POSITIVE_INFINITY,
    };
  });
  return {
    scenario: {
      targetTokens: target,
      targetSource,
      baselineMedianTokens: medianTokens,
      baselineMedianRounds: baseline.medians.rounds,
      baselineMedianC0Tokens: medianC0,
      baselineMedianAEffTokensPerRound: medianA,
      formula: "cost(N) = N*c0 + a*N*(N-1)/2",
      current,
      aHalved,
      c0Halved,
      grid,
    },
    note: null,
  };
}

function buildReport(files: string[], options: { target: number | null; baselineSpecs: string[] }): Report {
  const runs = files.map((file) => analyzeSessionFile(file));
  const baselineSelection = selectBaseline(runs, options.baselineSpecs);
  const baseline: BaselineSummary = {
    selection: {
      mode: baselineSelection.mode,
      specs: baselineSelection.specs,
      shortIds: baselineSelection.runs.map((run) => run.shortId),
      labels: baselineSelection.runs.map((run) => run.label),
    },
    count: baselineSelection.runs.length,
    medians: medianStats(baselineSelection.runs),
    failures: aggregateFailures(baselineSelection.runs),
  };
  const { scenario, note } = buildScenario(baseline, options.target);
  return {
    tool: "walkthrough-cost",
    schemaVersion: 1,
    method: {
      tokens: "usage-measured from assistant/message.usage (totalTokens = inputTokens + cacheReadTokens + outputTokens; omitted cacheReadTokens counted as 0)",
      c0: "first assistant/message totalTokens for the run; per-turn c0 reported separately",
      rounds: "number of assistant/message events; turn-local step numbers reset per turn, calls join rounds by (turn, step)",
      modelFit: "a_eff = 2*(total - N*c0)/(N*(N-1)); predicted total = N*c0 + a_eff*N*(N-1)/2 equals actual by construction (residual 0); fit quality is per-round residual of c0 + a_eff*i plus a_ls/a_slope total residuals",
      weightedContribution: "a_i = total[i+1] - total[i] for global 0-based round i (includes round i tool results, runtime injections before round i+1 and tokenizer effects); weight = N-1-i; split equally across calls in round i; sum over ops = total - N*c0; avgRoundDeltaTokens uses raw round delta over rounds containing the op",
      m1: [...M1_OPS],
      failure: "tool/result rendered text starts with FAIL <op>; code is the word after the colon and before the first em dash; message.isError without FAIL prefix is reported separately as nonFailToolErrors",
      chars: "character counts only: text chars for messages, compact JSON length per tool schema; no per-component tokenization",
    },
    runs,
    summary: {
      allRuns: {
        count: runs.length,
        medians: medianStats(runs),
        failures: aggregateFailures(runs),
      },
      baseline,
      scenario,
      scenarioNote: note,
    },
  };
}

function parseTokenCount(raw: string): number {
  const compact = raw.trim().replace(/,/g, "");
  const match = /^(\d+(?:\.\d+)?)\s*([km])?$/i.exec(compact);
  if (match === null) throw new Error(`invalid token count: ${raw}`);
  const base = Number(match[1]);
  const unit = (match[2] ?? "").toLowerCase();
  const value = base * (unit === "k" ? 1_000 : unit === "m" ? 1_000_000 : 1);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`token count must be positive: ${raw}`);
  return value;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { files: [], json: false, target: null, baselineSpecs: [], help: false };
  let positionalOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (positionalOnly) {
      options.files.push(arg);
      continue;
    }
    if (arg === "--") {
      positionalOnly = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--target" || arg.startsWith("--target=")) {
      const value = arg.startsWith("--target=") ? arg.slice("--target=".length) : argv[++i];
      if (value === undefined || value === "") throw new Error("--target requires a token count");
      options.target = parseTokenCount(value);
      continue;
    }
    if (arg === "--baseline" || arg.startsWith("--baseline=")) {
      const value = arg.startsWith("--baseline=") ? arg.slice("--baseline=".length) : argv[++i];
      if (value === undefined || value === "") throw new Error("--baseline requires an id or label");
      const specs = value.split(",").map((spec) => spec.trim()).filter((spec) => spec !== "");
      if (specs.length === 0) throw new Error("--baseline requires an id or label");
      options.baselineSpecs.push(...specs);
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") throw new Error(`unknown option: ${arg}`);
    options.files.push(arg);
  }
  return options;
}

function usageText(): string {
  return [
    "walkthrough-cost: recompute walkthrough session cost from raw DSH JSONL logs",
    "",
    "Usage:",
    "  node --experimental-strip-types tools/walkthrough-cost.ts <session.jsonl[.zstd]>... [options]",
    "",
    "Options:",
    "  --json                        Emit machine-readable JSON (no human output)",
    "  --target <tokens>             10x target tokens (default: baseline median total tokens / 10; accepts 3.05M / 3050000)",
    "  --baseline <id|label>[,...]   Runs used for baseline medians and 10x scenario (default: all runs)",
    "  -h, --help                    Show this help",
    "",
    "Inputs may be .jsonl or zstd-compressed .jsonl.zstd; a session directory containing session.v4.jsonl[.zstd] is also accepted.",
    "Tokens are usage-measured; c0 composition counts chars only (text chars + compact JSON tool schemas).",
  ].join("\n");
}

function formatModelLine(run: SessionReport): string {
  const models = run.model.models;
  if (models.length === 0) return "model unknown (no request/context)";
  const sequence = models
    .map((entry) => {
      const name = `${entry.provider ?? "?"}/${entry.model ?? "?"}`;
      if (entry.rounds === 0) return `${name} (0 rounds)`;
      return `${name} (rounds ${entry.firstRound ?? "?"}-${entry.lastRound ?? "?"}, ${entry.rounds}r)`;
    })
    .join(" → ");
  const windowText = run.model.contextWindow === null ? "" : `; contextWindow ${fmt(run.model.contextWindow)}`;
  return `model ${sequence}${windowText}`;
}

function formatEndReason(turn: TurnReport): string {
  if (turn.endReason === null) return "end missing";
  if (turn.endReason === "completed") return "end completed";
  const bits: string[] = [];
  if (turn.endStatus !== null) bits.push(`status ${turn.endStatus}`);
  if (turn.endCode !== null) bits.push(turn.endCode);
  const suffix = bits.length > 0 ? ` (${bits.join(" ")})` : "";
  return `end ${turn.endReason}${suffix}`;
}

function formatShareList(items: C0MessageItem[]): string {
  return items
    .map((item) => `${item.tag === undefined ? "msg" : item.tag} ${fmt(item.chars)}`)
    .join("; ");
}

function countUnit(count: number, singular: string, plural = `${singular}s`): string {
  return `${fmt(count)} ${count === 1 ? singular : plural}`;
}

function renderHuman(report: Report): string {
  const lines: string[] = [];
  lines.push(`walkthrough-cost — ${report.runs.length} run(s)`);
  lines.push("tokens are usage-measured; c0 composition below is chars only (not converted to tokens).");
  lines.push("");

  for (const run of report.runs) {
    const titleLabel = run.label === null ? "" : ` · ${run.label}`;
    lines.push(`=== ${run.shortId}${titleLabel} ===`);
    lines.push(
      `  rounds ${fmt(run.identity.rounds)} | turns ${fmt(run.identity.turns)} | tool_calls ${fmt(run.identity.toolCalls)} | m1_calls ${fmt(run.identity.m1Calls)} (${fmtPct(run.identity.m1ShareOfCalls)} of calls) | retries ${fmt(run.identity.retries)}`,
    );
    lines.push(`  ${formatModelLine(run)}`);
    lines.push(
      `  usage total ${fmt(run.usage.totalTokens)} | cacheRead ${fmt(run.usage.cacheReadTokens)} (${fmtPct(run.usage.cacheReadShare)}) | input(non-cache) ${fmt(run.usage.inputTokens)} (${fmtPct(run.usage.inputShare)}) | output ${fmt(run.usage.outputTokens)} (${fmtPct(run.usage.outputShare)})`,
    );
    lines.push(
      `  context c0 ${fmt(run.context.c0Tokens)} | last ${fmt(run.context.lastTokens)} | mean ${fmt(run.context.meanTokens)} | max ${fmt(run.context.maxTokens)} (round ${run.context.maxRound.index + 1}) | S ${fmt(run.context.S)}`,
    );
    const turnsText = run.turns
      .map((turn) => `t${String(turn.turn)} ${fmt(turn.rounds)}r, c0 ${fmt(turn.c0Tokens)}, ${formatEndReason(turn)}`)
      .join(" | ");
    lines.push(`  turns: ${turnsText}`);

    const fit = run.modelFit;
    if (fit.aEffTokensPerRound === null) {
      lines.push("  model fit: n/a (N=1)");
    } else {
      lines.push(
        `  model fit: c0 ${fmt(fit.c0Tokens)} | a_eff ${fmtFixed(fit.aEffTokensPerRound, 1)} tok/round (a_ls ${fmtFixed(fit.aLsTokensPerRound, 1)}, a_slope ${fmtFixed(fit.aSlopeTokensPerRound, 1)}) | predicted total ${fmt(fit.predictedTotalTokens)} = actual (residual ${fmt(fit.totalResidualTokens, 2)}; a_eff is total-matched by definition)`,
      );
      const perRound = fit.perRoundResidual;
      const perRoundText = perRound === null
        ? "n/a"
        : `MAE ${fmt(perRound.maeTokens)} / RMSE ${fmt(perRound.rmseTokens)} / max ${fmt(perRound.maxAbsTokens)} @ round ${perRound.maxAbsRound === null ? "?" : perRound.maxAbsRound.index + 1}${perRound.r2 === null ? "" : ` / R2 ${fmtFixed(perRound.r2, 3)}`}`;
      const lsPct = fit.aLsResidualTokens === null ? null : safeDivide(fit.aLsResidualTokens, run.usage.totalTokens);
      const slopePct = fit.aSlopeResidualTokens === null ? null : safeDivide(fit.aSlopeResidualTokens, run.usage.totalTokens);
      lines.push(
        `  fit check: per-round T_i vs c0+a_eff*i -> ${perRoundText} | independent totals: a_ls residual ${fmt(fit.aLsResidualTokens)} (${fmtPct(lsPct)}), a_slope residual ${fmt(fit.aSlopeResidualTokens)} (${fmtPct(slopePct)})`,
      );
    }

    const c0 = run.c0Composition;
    const charsText = c0.c0CharsTotal === null
      ? `initial system ${fmt(c0.initialSystem.chars)} + initial user ${fmt(c0.initialUser.chars)} chars (tools unavailable); ratio n/a`
      : `c0 chars (initial request): ${fmt(c0.c0CharsTotal)} chars = system ${fmt(c0.initialSystem.chars)} (${fmtPct(c0.systemShare)}) + tools ${fmt(c0.tools.totalChars)} (${fmtPct(c0.toolsShare)}) + initial user ${fmt(c0.initialUser.chars)} (${fmtPct(c0.initialUserShare)}); c0 ${fmt(c0.c0Tokens)} tokens / ${fmt(c0.c0CharsTotal)} chars = ${fmtFixed(c0.tokensPerChar, 3)} tok/char (${fmtFixed(c0.charsPerToken, 2)} chars/tok)`;
    lines.push(`  ${charsText}`);
    if (c0.tools.available) {
      const headerNote = c0.tools.headerCount > 1 ? `; initial header of ${c0.tools.headerCount}${c0.tools.schemaChangedAcrossHeaders ? " (schema changed)" : ""}` : "";
      lines.push(
        `    tools: ${fmt(c0.tools.count)} tools, ${fmt(c0.tools.totalChars)} chars; amberflow_* ${fmt(c0.tools.amberflowCount)} tools ${fmt(c0.tools.amberflowChars)} chars (${fmtPct(c0.tools.amberflowShareOfTools)} of tools, ${fmtPct(c0.tools.amberflowShareOfC0Chars)} of c0 chars); non-amberflow ${fmt(c0.tools.nonAmberflowChars)}${headerNote}`,
      );
      lines.push(`    top5: ${c0.tools.top5.map((tool) => `${tool.name} ${fmt(tool.chars)}`).join("; ")}`);
    } else {
      lines.push("    tools: n/a (no request/header tools)");
    }
    lines.push(
      `    initial user: ${countUnit(c0.initialUser.messages, "msg")}, ${fmt(c0.initialUser.chars)} chars [${formatShareList(c0.initialUser.items)}]`,
    );
    lines.push(
      `    runtime user: ${countUnit(c0.runtimeUser.messages, "msg")}, ${fmt(c0.runtimeUser.chars)} chars${c0.runtimeUser.messages > 0 ? ` [${formatShareList(c0.runtimeUser.items)}]` : ""}`,
    );
    if (c0.runtimeSystem.messages > 0) {
      lines.push(`    runtime system: ${countUnit(c0.runtimeSystem.messages, "msg")}, ${fmt(c0.runtimeSystem.chars)} chars`);
    }

    const opWidth = Math.max(4, ...run.ops.map((op) => op.op.length));
    lines.push(
      `  ops (weighted contribution: a_i = total[i+1]-total[i], weight N-1-i; sum = total - N*c0 = ${fmt(fit.weightedExpectedTokens)}, residual ${fmt(fit.weightedResidualTokens, 2)}):`,
    );
    lines.push(`    ${"op".padEnd(opWidth)}  ${"calls".padStart(5)}  ${"rnds".padStart(4)}  ${"m1".padStart(4)}  ${"avgΔ/rnd".padStart(10)}  ${"weighted".padStart(12)}  ${"share".padStart(7)}`);
    for (const op of run.ops) {
      const avg = op.avgRoundDeltaTokens === null ? "n/a" : fmt(op.avgRoundDeltaTokens);
      lines.push(
        `    ${op.op.padEnd(opWidth)}  ${fmt(op.calls).padStart(5)}  ${fmt(op.deltaRounds).padStart(4)}  ${fmt(op.m1Calls).padStart(4)}  ${avg.padStart(10)}  ${fmt(op.weightedContributionTokens).padStart(12)}  ${fmtPct(op.weightedShare).padStart(7)}`,
      );
    }
    lines.push(
      `    M1 (${M1_OPS.join("/")}): ${fmt(run.m1.calls)} calls, weighted share ${fmtPct(run.m1.weightedShare)}`,
    );

    const fail = run.failures;
    const codeText = Object.entries(fail.byCode).map(([code, amount]) => `${code} ${amount}`).join(", ");
    lines.push(
      `  failures: FAIL ${fmt(fail.count)}${fail.ratePerToolCall === null ? "" : ` (${fmtPct(fail.ratePerToolCall)} of tool_calls)`}${codeText === "" ? "" : ` [${codeText}]`}; non-FAIL isError ${fmt(fail.nonFailToolErrors)}`,
    );
    if (run.notes.length > 0) lines.push(`  notes: ${run.notes.join(" | ")}`);
    lines.push("");
  }

  const summary = report.summary;
  lines.push("=== Summary ===");
  const all = summary.allRuns;
  lines.push(
    `all runs (n=${all.count}): median tokens ${fmt(all.medians.totalTokens, 2)} | rounds ${fmt(all.medians.rounds, 1)} | c0 ${fmt(all.medians.c0Tokens, 2)} | a_eff ${fmtFixed(all.medians.aEffTokensPerRound, 2)} tok/round (${all.medians.aEffRuns} runs) | M1 ${fmt(all.medians.m1Calls, 1)}`,
  );
  const base = summary.baseline;
  const baseLabel = base.selection.mode === "all"
    ? `all runs`
    : `--baseline ${base.selection.specs.join(",")}`;
  lines.push(
    `baseline (n=${base.count}; ${baseLabel}): median tokens ${fmt(base.medians.totalTokens, 2)} | rounds ${fmt(base.medians.rounds, 1)} | c0 ${fmt(base.medians.c0Tokens, 2)} | a_eff ${fmtFixed(base.medians.aEffTokensPerRound, 2)} tok/round (${base.medians.aEffRuns} runs) | M1 ${fmt(base.medians.m1Calls, 1)}`,
  );
  lines.push(
    `baseline runs: ${base.selection.shortIds.map((id, index) => `${id}${base.selection.labels[index] === null ? "" : ` (${base.selection.labels[index]})`}`).join(", ")}`,
  );
  if (base.selection.mode === "all" && report.runs.length > 1) {
    lines.push("  (baseline defaults to all runs; pass --baseline <id|label>[,...] to select a subset)");
  }
  lines.push("");

  const scenario = summary.scenario;
  if (scenario === null) {
    lines.push(`10x scenario: unavailable — ${summary.scenarioNote ?? "insufficient baseline"}`);
  } else {
    const targetNote = scenario.targetSource === "explicit"
      ? "--target"
      : `baseline median tokens ${fmt(scenario.baselineMedianTokens, 2)} / 10`;
    lines.push(`10x target: ${fmt(scenario.targetTokens, 2)} tokens (${targetNote})`);
    lines.push(
      `  cost(N) = N*c0 + a*N*(N-1)/2 with baseline median c0 ${fmt(scenario.baselineMedianC0Tokens, 2)}, a_eff ${fmtFixed(scenario.baselineMedianAEffTokensPerRound, 2)} tok/round; baseline median tokens ${fmt(scenario.baselineMedianTokens, 2)}`,
    );
    const renderScenarioRow = (label: string, row: ScenarioRow): string => {
      const meets = row.meetsTargetAtNearest ? "meets target" : "over target";
      const maxText = row.maxMeetingTargetN > 0
        ? `max int N meeting target ${fmt(row.maxMeetingTargetN)} -> ${fmt(row.totalAtMaxMeetingTargetTokens)} tokens = ${fmtFixed(row.multipleAtMaxMeetingTarget, 2)}x baseline`
        : "no positive integer N meets target";
      return `  ${label}: N* ${fmtFixed(row.exactN, 2)} -> nearest ${fmt(row.nearestN)} -> ${fmt(row.totalAtNearestTokens)} tokens = ${fmtFixed(row.multipleAtNearest, 2)}x baseline (${meets}); ${maxText}`;
    };
    lines.push(renderScenarioRow("current   ", scenario.current));
    lines.push(renderScenarioRow("a halved  ", scenario.aHalved));
    lines.push(renderScenarioRow("c0 halved ", scenario.c0Halved));
    lines.push(`    N     predicted total   x baseline`);
    for (const row of scenario.grid) {
      lines.push(`    ${String(row.n).padStart(4)}  ${fmt(row.predictedTotalTokens).padStart(15)}  ${fmtFixed(row.multipleOfBaseline, 2).padStart(7)}x`);
    }
  }
  lines.push("");

  const allFail = all.failures;
  const baseFail = base.failures;
  const formatFailureCodes = (failure: FailureAggregate): string => {
    const entries = Object.entries(failure.byCode).map(([code, amount]) => `${code} ${amount}`);
    return entries.length === 0 ? "none" : entries.join(", ");
  };
  lines.push(
    `FAIL: baseline ${fmt(baseFail.count)} [${formatFailureCodes(baseFail)}] | all runs ${fmt(allFail.count)} [${formatFailureCodes(allFail)}]`,
  );
  lines.push(
    `non-FAIL tool errors (message.isError, not FAIL text): baseline ${fmt(baseFail.nonFailToolErrors)} | all runs ${fmt(allFail.nonFailToolErrors)}`,
  );
  lines.push("");
  lines.push("method: rounds = assistant/message count; c0 = first round totalTokens; M1 = explore/observe/snapshot/read_image/bash.");
  lines.push("method: c0 chars = initial system/message text + initial user/message text + initial request/header tool schemas (compact JSON); no per-component tokenization.");
  lines.push("method: a_eff = 2*(total - N*c0)/(N*(N-1)); predicted total equals actual by construction, so fit quality is the per-round residual and a_ls/a_slope comparison.");
  lines.push("method: ops weighted contribution splits a_i equally across calls in round i (a_i includes round i tool results, runtime injections before round i+1 and tokenizer effects); avgΔ/rnd is the raw round Δ mean over rounds containing the op (multi-op rounds count for each op); rnds counts those Δ-bearing rounds.");
  return lines.join("\n");
}

function main(argv: string[]): number {
  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`walkthrough-cost: ${(error as Error).message}`);
    console.error(usageText());
    return 2;
  }
  if (options.help) {
    console.log(usageText());
    return 0;
  }
  if (options.files.length === 0) {
    console.error("walkthrough-cost: at least one session file is required");
    console.error(usageText());
    return 2;
  }
  let report: Report;
  try {
    report = buildReport(options.files, { target: options.target, baselineSpecs: options.baselineSpecs });
  } catch (error) {
    console.error(`walkthrough-cost: ${(error as Error).message}`);
    return 2;
  }
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(renderHuman(report));
  }
  return 0;
}

const invokedPath = process.argv[1] === undefined ? "" : path.resolve(process.argv[1]);
if (invokedPath !== "" && invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  // 不直接 process.exit：大 JSON/长文本写到管道时 console.log 是异步的，立即退出会截断（set exitCode 让尾部刷完）。
  process.exitCode = main(process.argv.slice(2));
}

export {
  analyzeSessionFile,
  buildReport,
  main,
  parseArgs,
  renderHuman,
};
export type {
  BaselineSummary,
  C0Composition,
  FailureReport,
  MedianStats,
  ModelFitReport,
  OpReport,
  Report,
  RoundSeriesRow,
  ScenarioReport,
  SessionReport,
  TurnReport,
};
