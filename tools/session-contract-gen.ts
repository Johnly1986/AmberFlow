/**
 * `session-contract-gen` —— 把共享契约 `src/support/session-contract.ts` 的桥侧子集生成为
 * `integrations/dsh-bridge/src/session-contract.generated.ts`（check in）。
 *
 * 为什么要有生成物：桥包自带 tsconfig（`rootDir=src`），不能 import 仓库 `src`；而会话协议
 * 闭集与数值界必须单源，所以桥只收一份**确定性**投影。生成物的任何手改都会在 `--check` 下判红。
 *
 * 用法：
 *   node --experimental-strip-types tools/session-contract-gen.ts --write   # 重新生成（改契约后）
 *   node --experimental-strip-types tools/session-contract-gen.ts --check   # 校验生成物是否过期
 *
 * 生成物是唯一写点；`--check` 顺带做契约自检（引擎请求 type 集 / act op 集 / drive 的
 * driver·cmd 闭集与 max_steps·note 界 / 缺省 idle 与 `src/app/session-runtime-contract.ts`
 * 逐值相等；桥 op ↔ 引擎 type 为双射，`mark` internal、`list` bridgeOnly）。退出码：
 * 0 = 一致；1 = 过期/契约自检失败；2 = 用法。
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  SESSION_ACT_OPS as ENGINE_SESSION_ACT_OPS,
  SESSION_DEFAULT_IDLE_TIMEOUT_MS as ENGINE_SESSION_DEFAULT_IDLE_TIMEOUT_MS,
  SESSION_DRIVE_COMMANDS as ENGINE_SESSION_DRIVE_COMMANDS,
  SESSION_DRIVE_DRIVERS as ENGINE_SESSION_DRIVE_DRIVERS,
  SESSION_DRIVE_MAX_STEPS as ENGINE_SESSION_DRIVE_MAX_STEPS,
  SESSION_DRIVE_NOTE_MAX_CHARS as ENGINE_SESSION_DRIVE_NOTE_MAX_CHARS,
  SESSION_REQUEST_TYPES as ENGINE_SESSION_REQUEST_TYPES,
} from "../src/app/session-runtime-contract.ts";
import {
  SESSION_ACT_OPS,
  SESSION_AMBIGUITY_MODES,
  SESSION_BRIDGE_OPS,
  SESSION_BRIDGE_ONLY_OPS,
  SESSION_CONCURRENCY,
  SESSION_DRIVE_COMMANDS,
  SESSION_DRIVE_DRIVERS,
  SESSION_DRIVE_LIMITS,
  SESSION_ENGINE_REQUEST_TYPES,
  SESSION_IDLE,
  SESSION_INTERNAL_OPS,
  SESSION_OP_ENGINE_TYPE,
  SESSION_READ_WHATS,
  SESSION_SCROLL_TARGETS,
  SESSION_TAB_ACTIONS,
  SESSION_TIMEOUTS,
  SESSION_WAIT_FOR_LIMITS,
  SESSION_EXTRACT_LIMITS,
  SESSION_WATCHDOG,
  SESSION_WINDOW_MODES,
  SESSION_ELEMENT_VIEW_FACES,
  SESSION_ELEMENT_VIEW_FIELDS,
  SESSION_ELEMENT_VIEW_LIMITS,
  SESSION_OBSERVE_LIMITS,
  SESSION_SNAPSHOT_LIMITS,
  SESSION_EVIDENCE_CAP_TABLE,
  PILOT_ABSTAIN_REASON_MAX_CHARS, SESSION_HANDOFF_CAP_TABLE,
} from "../src/support/session-contract.ts";
import {
  AMBIGUITY_HINT_MAX as ENGINE_AMBIGUITY_HINT_MAX,
  AMBIGUITY_LABEL_MAX as ENGINE_AMBIGUITY_LABEL_MAX,
  AMBIGUITY_MAX_CANDIDATES as ENGINE_AMBIGUITY_MAX_CANDIDATES,
  AMBIGUITY_ORIGIN_MAX as ENGINE_AMBIGUITY_ORIGIN_MAX,
} from "../src/engine/ambiguity.ts";
import { FULL_LABEL_MAX as ENGINE_FULL_LABEL_MAX, type Elem, type ElemPool } from "../src/engine/elem-model.ts";
import { frameChainValueProblem } from "../src/engine/hint.ts";
import { OBSERVE_HARD_MAX as ENGINE_OBSERVE_HARD_MAX, OBSERVE_DEFAULT_MAX as ENGINE_OBSERVE_DEFAULT_MAX } from "../src/engine/observe.ts";
import { EXTRACT_JS, OBSERVE_JS, ROW_CLIMB_JS, STRUCTURE_HELPERS_JS } from "../src/engine/pool-js.ts";
import { suggestHints } from "../src/engine/rules.ts";
import { projectFrameExclusions, projectHandoff, projectStarted } from "../src/app/session-driver.ts";
import {
  FRAME_EXCLUSIONS_MAX, WEAK_PICKS_MAX, finalSignalFact, handoffWhyEvidence, topLocatorFacts, topPicksOf, topStopFacts, weakPicksFrom, HANDOFF_FACT_TEXT_MAX,
} from "../src/app/pilot-evidence.ts";
import { buildHandoff, topLiftedFacts } from "../src/app/pilot-handoff.ts";
import { PilotLedger } from "../src/app/pilot-ledger.ts";
import { ROUTE_CLASSES as ENGINE_ROUTE_CLASSES } from "../src/app/pilot-route.ts";
import { PILOT_ABSTAIN_REASONS, PILOT_STOP_CODES, unblockHintsFor, type ObservationFacts, type PilotHandoff } from "../src/app/pilot-contract.ts";
import { readBridgeCall, SESSION_PROTOCOL } from "../src/support/session-protocol.ts";
import { signalProblemText } from "../src/engine/signals.ts";
import { SESSION_PROTOCOL_VECTORS } from "../src/support/session-protocol-vectors.ts";
import { SESSION_HANDOFF_PROJECTION_SPEC, projectHandoff as projectHandoffShared } from "../src/support/session-projection.ts";
import { SESSION_AFTER_PROJECTION_SPEC, projectAfter, projectPostExtractEngine, projectPostRead } from "../src/support/session-projection-after.ts";
import { SESSION_TOOL_PARAMETERS, SESSION_TOOL_PARAMETER_KEYS } from "../src/support/session-tool-parameters.ts";
import { readInterpreterInlined, zeroDepSourceProblems } from "./session-protocol-inline.ts";

const REPO = path.resolve(import.meta.dirname, "..");
const GENERATED_PATH = path.join(REPO, "integrations", "dsh-bridge", "src", "session-contract.generated.ts");
const SESSION_PROTOCOL_GENERATED_PATH = path.join(
  REPO, "integrations", "dsh-bridge", "src", "session-protocol.generated.ts",
);
const PROJECTION_SRC_PATH = path.join(REPO, "src", "support", "session-projection.ts");
const PROJECTION_AFTER_SRC_PATH = path.join(REPO, "src", "support", "session-projection-after.ts");
const SESSION_PROJECTION_GENERATED_PATH = path.join(
  REPO, "integrations", "dsh-bridge", "src", "session-projection.generated.ts",
);
const ELEMENT_VIEW_GENERATED_PATH = path.join(
  REPO, "integrations", "dsh-bridge", "src", "element-view.constants.generated.ts",
);
const TOOL_PARAMETER_SNAPSHOT_PATH = path.join(
  REPO, "integrations", "dsh-bridge", "test", "session-tool-parameters.snapshot.json",
);
/** 字段合同的三个对端源码（双向交叉校验的数据源；只做源码文本扫描，不求值类型）。 */
const OBSERVE_SRC_PATH = path.join(REPO, "src", "engine", "observe.ts");
const INSPECT_SRC_PATH = path.join(REPO, "src", "cli", "commands", "inspect.ts");
const POOL_VIEW_SRC_PATH = path.join(REPO, "src", "engine", "pool-view.ts");
const ELEMENT_VIEW_SRC_PATH = path.join(REPO, "integrations", "dsh-bridge", "src", "element-view.ts");
/** 证据块投影的源码（白名单双向交叉校验的数据源：桥实际发哪些键）。 */
const SESSION_SRC_PATH = path.join(REPO, "integrations", "dsh-bridge", "src", "session.ts");
const AGENT_INTERFACE_PATH = path.join(REPO, "docs", "AGENT_INTERFACE.md");

type Value = string | number;
type Entries = ReadonlyArray<readonly [string, Value]>;

const isStringArray = (v: readonly unknown[]): boolean => v.every((x) => typeof x === "string" && x !== "");
const hasNoDuplicates = (v: readonly string[]): boolean => new Set(v).size === v.length;
const sameArray = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** 桥 op → 引擎 type 的完整映射（未登记别名 = 同名），按桥序。 */
function opEngineTypes(): Map<string, string> {
  const map = new Map<string, string>();
  for (const op of SESSION_BRIDGE_OPS) {
    if ((SESSION_BRIDGE_ONLY_OPS as readonly string[]).includes(op)) continue;
    const alias = (SESSION_OP_ENGINE_TYPE as Record<string, string>)[op];
    map.set(op, alias ?? op);
  }
  return map;
}

/** 闭集自身自检：非空、字符串、无重复。 */
function checkSets(): string[] {
  const problems: string[] = [];
  const sets: ReadonlyArray<readonly [string, readonly string[]]> = [
    ["SESSION_ENGINE_REQUEST_TYPES", SESSION_ENGINE_REQUEST_TYPES],
    ["SESSION_BRIDGE_OPS", SESSION_BRIDGE_OPS],
    ["SESSION_INTERNAL_OPS", SESSION_INTERNAL_OPS],
    ["SESSION_BRIDGE_ONLY_OPS", SESSION_BRIDGE_ONLY_OPS],
    ["SESSION_ACT_OPS", SESSION_ACT_OPS],
    ["SESSION_DRIVE_DRIVERS", SESSION_DRIVE_DRIVERS],
    ["SESSION_DRIVE_COMMANDS", SESSION_DRIVE_COMMANDS],
    ["SESSION_TAB_ACTIONS", SESSION_TAB_ACTIONS],
    ["SESSION_WINDOW_MODES", SESSION_WINDOW_MODES],
    ["SESSION_AMBIGUITY_MODES", SESSION_AMBIGUITY_MODES],
    ["SESSION_SCROLL_TARGETS", SESSION_SCROLL_TARGETS],
    ["SESSION_READ_WHATS", SESSION_READ_WHATS],
  ];
  for (const [name, values] of sets) {
    if (values.length === 0) problems.push(`${name}: 闭集为空`);
    if (!isStringArray(values)) problems.push(`${name}: 闭集只能是字符串（不允许空串/非字符串）`);
    if (!hasNoDuplicates(values)) problems.push(`${name}: 闭集有条目重复`);
  }
  for (const [key, value] of Object.entries(SESSION_OP_ENGINE_TYPE)) {
    if (!(SESSION_BRIDGE_OPS as readonly string[]).includes(key)) problems.push(`SESSION_OP_ENGINE_TYPE: 键 ${key} 不在桥 op 闭集`);
    if (!(SESSION_ENGINE_REQUEST_TYPES as readonly string[]).includes(value)) problems.push(`SESSION_OP_ENGINE_TYPE: 值 ${value} 不在引擎请求 type 闭集`);
    if (key === value) problems.push(`SESSION_OP_ENGINE_TYPE: ${key} 是同名映射，不应登记（未登记即同名）`);
  }
  return problems;
}

/** 引擎契约交叉校验：表里每个引擎面值都必须与 `session-runtime-contract.ts` 逐值相等。 */
function checkEngineContract(): string[] {
  const problems: string[] = [];
  const expectSame = (name: string, table: readonly string[], engine: readonly string[]): void => {
    if (!sameArray(table, engine)) problems.push(`${name}: 表 ${JSON.stringify(table)} ≠ 引擎 ${JSON.stringify(engine)}`);
  };
  expectSame("SESSION_ENGINE_REQUEST_TYPES", SESSION_ENGINE_REQUEST_TYPES, ENGINE_SESSION_REQUEST_TYPES);
  expectSame("SESSION_ACT_OPS", SESSION_ACT_OPS, ENGINE_SESSION_ACT_OPS);
  expectSame("SESSION_DRIVE_DRIVERS", SESSION_DRIVE_DRIVERS, ENGINE_SESSION_DRIVE_DRIVERS);
  expectSame("SESSION_DRIVE_COMMANDS", SESSION_DRIVE_COMMANDS, ENGINE_SESSION_DRIVE_COMMANDS);
  if (SESSION_DRIVE_LIMITS.maxStepsMin !== ENGINE_SESSION_DRIVE_MAX_STEPS.min
    || SESSION_DRIVE_LIMITS.maxStepsMax !== ENGINE_SESSION_DRIVE_MAX_STEPS.max) {
    problems.push(`SESSION_DRIVE_LIMITS.maxSteps*: 表 ${SESSION_DRIVE_LIMITS.maxStepsMin}..${SESSION_DRIVE_LIMITS.maxStepsMax} `
      + `≠ 引擎 SESSION_DRIVE_MAX_STEPS ${ENGINE_SESSION_DRIVE_MAX_STEPS.min}..${ENGINE_SESSION_DRIVE_MAX_STEPS.max}`);
  }
  if (SESSION_DRIVE_LIMITS.noteMaxChars !== ENGINE_SESSION_DRIVE_NOTE_MAX_CHARS) {
    problems.push(`SESSION_DRIVE_LIMITS.noteMaxChars: 表 ${SESSION_DRIVE_LIMITS.noteMaxChars} ≠ 引擎 ${ENGINE_SESSION_DRIVE_NOTE_MAX_CHARS}`);
  }
  if (SESSION_IDLE.defaultMs !== ENGINE_SESSION_DEFAULT_IDLE_TIMEOUT_MS) {
    problems.push(`SESSION_IDLE.defaultMs: 表 ${SESSION_IDLE.defaultMs} ≠ 引擎 ${ENGINE_SESSION_DEFAULT_IDLE_TIMEOUT_MS}`);
  }
  return problems;
}

/** op 两侧映射自检：internal 只在引擎侧、bridgeOnly 只在桥侧，其余桥 op ↔ 引擎 type 为双射。 */
function checkOpMapping(): string[] {
  const problems: string[] = [];
  const engine = SESSION_ENGINE_REQUEST_TYPES as readonly string[];
  const bridge = SESSION_BRIDGE_OPS as readonly string[];
  const internal = SESSION_INTERNAL_OPS as readonly string[];
  const bridgeOnly = SESSION_BRIDGE_ONLY_OPS as readonly string[];
  for (const op of internal) {
    if (!engine.includes(op)) problems.push(`SESSION_INTERNAL_OPS: ${op} 不在引擎请求 type 闭集`);
    if (bridge.includes(op)) problems.push(`SESSION_INTERNAL_OPS: ${op} 不应出现在桥 op 闭集`);
  }
  for (const op of bridgeOnly) {
    if (!bridge.includes(op)) problems.push(`SESSION_BRIDGE_ONLY_OPS: ${op} 不在桥 op 闭集`);
    if (engine.includes(op)) problems.push(`SESSION_BRIDGE_ONLY_OPS: ${op} 不应出现在引擎请求 type 闭集`);
  }
  const mapping = opEngineTypes();
  const targets = new Set<string>();
  for (const [op, type] of mapping) {
    if (internal.includes(type)) problems.push(`${op}: 映射目标 ${type} 是 internal op（桥不得发协议内部请求）`);
    if (!engine.includes(type)) problems.push(`${op}: 映射目标 ${type} 不在引擎请求 type 闭集`);
    if (targets.has(type)) problems.push(`${op}: 映射目标 ${type} 与其它桥 op 重复`);
    targets.add(type);
  }
  const expected = engine.filter((type) => !internal.includes(type));
  const missing = expected.filter((type) => !targets.has(type));
  if (missing.length > 0) problems.push(`桥 op 未覆盖引擎请求 type：${missing.join(", ")}`);
  if (targets.size !== expected.length) problems.push(`桥 op → 引擎 type 映射不是双射（${targets.size} vs ${expected.length}）`);
  return problems;
}

/** 数值界自检：区间有序、缺省落在区间内、派生孤儿兜底与因子自洽。 */
function checkBounds(): string[] {
  const problems: string[] = [];
  const range = (name: string, min: number, max: number): void => {
    if (!Number.isInteger(min) || !Number.isInteger(max) || min > max) problems.push(`${name}: 区间非法 ${min}..${max}`);
  };
  range("SESSION_DRIVE_LIMITS.maxSteps", SESSION_DRIVE_LIMITS.maxStepsMin, SESSION_DRIVE_LIMITS.maxStepsMax);
  range("SESSION_DRIVE_LIMITS.confFloor", SESSION_DRIVE_LIMITS.confFloorMin, SESSION_DRIVE_LIMITS.confFloorMax);
  range("SESSION_TIMEOUTS.wait", SESSION_TIMEOUTS.waitMinMs, SESSION_TIMEOUTS.waitMaxMs);
  range("SESSION_WATCHDOG.engineSilent", SESSION_WATCHDOG.floorMs, SESSION_WATCHDOG.engineSilentMs);
  // wait_for 长等不得撞引擎静默看门狗：上界必须严格低于看门狗并留 ≥60s 余量。
  if (SESSION_TIMEOUTS.waitMaxMs >= SESSION_WATCHDOG.engineSilentMs) {
    problems.push("SESSION_TIMEOUTS.waitMaxMs 必须小于 SESSION_WATCHDOG.engineSilentMs（长等会被判 engine_unresponsive）");
  } else if (SESSION_WATCHDOG.engineSilentMs - SESSION_TIMEOUTS.waitMaxMs < 60_000) {
    problems.push("SESSION_TIMEOUTS.waitMaxMs 与 SESSION_WATCHDOG.engineSilentMs 的余量必须 ≥60s");
  }
  if (SESSION_WAIT_FOR_LIMITS.engineTimeoutMsMax !== SESSION_TIMEOUTS.waitMaxMs
    || SESSION_WAIT_FOR_LIMITS.bridgeTimeoutMsMax !== SESSION_TIMEOUTS.waitMaxMs) {
    problems.push("SESSION_WAIT_FOR_LIMITS 两面 timeoutMax 必须都读 SESSION_TIMEOUTS.waitMaxMs");
  }
  const extractLimits = [
    SESSION_EXTRACT_LIMITS.engineDefaultMax, SESSION_EXTRACT_LIMITS.engineMax,
    SESSION_EXTRACT_LIMITS.bridgeDefaultMax, SESSION_EXTRACT_LIMITS.bridgeMax,
  ];
  if (extractLimits.some((v) => v !== extractLimits[0]) || extractLimits[0]! < 1) {
    problems.push("SESSION_EXTRACT_LIMITS：两面 max_items 缺省/上界必须同为合法正整数");
  }
  range("SESSION_IDLE.engineCli", SESSION_IDLE.engineCliMinMs, SESSION_IDLE.engineCliMaxMs);
  range("SESSION_IDLE.config", SESSION_IDLE.configMinMs, SESSION_IDLE.configMaxMs);
  range("SESSION_CONCURRENCY.config", SESSION_CONCURRENCY.configMinSessions, SESSION_CONCURRENCY.configMaxSessions);
  if (SESSION_IDLE.minExplicitMs < 1) problems.push("SESSION_IDLE.minExplicitMs 必须 ≥ 1（`0` 是独立的“不限”语义）");
  if (!(SESSION_IDLE.defaultMs >= SESSION_IDLE.minExplicitMs)) problems.push("SESSION_IDLE.defaultMs 必须 ≥ minExplicitMs");
  if (SESSION_IDLE.orphanDefaultMs !== SESSION_IDLE.defaultMs * SESSION_IDLE.orphanFactor) {
    problems.push(`SESSION_IDLE.orphanDefaultMs 应为 defaultMs × orphanFactor（${SESSION_IDLE.defaultMs * SESSION_IDLE.orphanFactor}）`);
  }
  if (SESSION_IDLE.orphanCapMs < SESSION_IDLE.orphanDefaultMs) problems.push("SESSION_IDLE.orphanCapMs 必须 ≥ orphanDefaultMs");
  if (SESSION_IDLE.defaultMs > SESSION_IDLE.engineCliMaxMs || SESSION_IDLE.defaultMs > SESSION_IDLE.configMaxMs) {
    problems.push("SESSION_IDLE.defaultMs 必须落在引擎 CLI / 部署配置的接受区间内");
  }
  if (SESSION_TIMEOUTS.waitDefaultMs < SESSION_TIMEOUTS.waitMinMs || SESSION_TIMEOUTS.waitDefaultMs > SESSION_TIMEOUTS.waitMaxMs) {
    problems.push("SESSION_TIMEOUTS.waitDefaultMs 必须落在 wait 区间内");
  }
  if (SESSION_TIMEOUTS.reaperFloorMs > SESSION_TIMEOUTS.reaperDefaultMs) {
    problems.push("SESSION_TIMEOUTS.reaperFloorMs 不能高于 reaper 间隔缺省");
  }
  if (SESSION_DRIVE_LIMITS.noteMaxChars < 1) problems.push("SESSION_DRIVE_LIMITS.noteMaxChars 必须 ≥ 1");
  return problems;
}

/** 桥侧投影需要的常量文本（生成物 = 这些片段的拼接，顺序固定）。 */
function tupleSource(name: string, values: readonly string[], doc: string): string {
  return `/** ${doc} */\nexport const ${name} = [${values.map((v) => JSON.stringify(v)).join(", ")}] as const;\n`;
}

function typeSource(name: string, tupleName: string, doc: string): string {
  return `/** ${doc} */\nexport type ${name} = (typeof ${tupleName})[number];\n`;
}

function objectSource(name: string, doc: string, entries: Entries): string {
  const lines = entries.map(([key, value]) => `  ${key}: ${typeof value === "number" ? String(value) : JSON.stringify(value)},`);
  return `/** ${doc} */\nexport const ${name} = {\n${lines.join("\n")}\n} as const;\n`;
}

/** 全部生成片段；`main` 只负责比对/落盘，便于 `--check` 与 `--write` 共用同一份文本。 */
function renderGenerated(): string {
  const mapping = opEngineTypes();
  const mapEntries: Entries = [...mapping].map(([op, type]) => [op, type] as const);
  const parts: string[] = [];
  parts.push(
    "/**\n"
    + " * 生成物（勿手改）：由 tools/session-contract-gen.ts 从 src/support/session-contract.ts 生成。\n"
    + " * 重新生成：node --experimental-strip-types tools/session-contract-gen.ts --write\n"
    + " * 校验：node --experimental-strip-types tools/session-contract-gen.ts --check\n"
    + " *\n"
    + " * 桥包自带 tsconfig（rootDir=src）不能 import 仓库 src，所以会话协议闭集与数值界以常量投影\n"
    + " * 到这里；引擎契约（src/app/session-runtime-contract.ts）与表的一致性由生成器交叉校验。\n"
    + " */\n",
  );
  parts.push(tupleSource("BRIDGE_SESSION_OPS", SESSION_BRIDGE_OPS, "桥工具 op 闭集（桥序；工具 schema enum 与 op 校验共用）。"));
  parts.push(typeSource("BridgeSessionOp", "BRIDGE_SESSION_OPS", "桥工具 op。"));
  parts.push(objectSource("BRIDGE_OP_ENGINE_TYPE", "桥 op → 引擎请求线 type（`list` 是桥本地 op，不在映射里）。", mapEntries));
  parts.push(tupleSource("BRIDGE_ACT_OPS", SESSION_ACT_OPS, "act op 闭集。"));
  parts.push(typeSource("BridgeActOp", "BRIDGE_ACT_OPS", "act op。"));
  parts.push(tupleSource("BRIDGE_DRIVE_DRIVERS", SESSION_DRIVE_DRIVERS, "drive 的驾驶者闭集。"));
  parts.push(typeSource("BridgeDriveDriver", "BRIDGE_DRIVE_DRIVERS", "drive 驾驶者。"));
  parts.push(tupleSource("BRIDGE_DRIVE_COMMANDS", SESSION_DRIVE_COMMANDS, "drive_command 的兜底指令闭集。"));
  parts.push(typeSource("BridgeDriveCommand", "BRIDGE_DRIVE_COMMANDS", "兜底指令。"));
  parts.push(tupleSource("BRIDGE_TAB_ACTIONS", SESSION_TAB_ACTIONS, "tab op 的动作闭集。"));
  parts.push(typeSource("BridgeTabAction", "BRIDGE_TAB_ACTIONS", "tab 动作。"));
  parts.push(tupleSource("BRIDGE_WINDOW_MODES", SESSION_WINDOW_MODES, "open 的有头窗口尺寸闭集。"));
  parts.push(typeSource("BridgeWindowMode", "BRIDGE_WINDOW_MODES", "有头窗口尺寸。"));
  parts.push(tupleSource("BRIDGE_AMBIGUITY_MODES", SESSION_AMBIGUITY_MODES, "act 的歧义策略闭集。"));
  parts.push(typeSource("BridgeAmbiguousMode", "BRIDGE_AMBIGUITY_MODES", "歧义策略。"));
  parts.push(tupleSource("BRIDGE_SCROLL_TARGETS", SESSION_SCROLL_TARGETS, "act scroll 的 `to` 闭集。"));
  parts.push(typeSource("BridgeScrollTarget", "BRIDGE_SCROLL_TARGETS", "scroll 目标。"));
  parts.push(tupleSource("BRIDGE_READ_WHATS", SESSION_READ_WHATS, "read 的 `what` 闭集。"));
  parts.push(typeSource("BridgeReadWhat", "BRIDGE_READ_WHATS", "read 读取面。"));
  parts.push(objectSource("BRIDGE_DRIVE_LIMITS", "drive 请求的形状边界（max_steps / conf_floor / note）。", [
    ["maxStepsMin", SESSION_DRIVE_LIMITS.maxStepsMin],
    ["maxStepsMax", SESSION_DRIVE_LIMITS.maxStepsMax],
    ["confFloorMin", SESSION_DRIVE_LIMITS.confFloorMin],
    ["confFloorMax", SESSION_DRIVE_LIMITS.confFloorMax],
    ["noteMaxChars", SESSION_DRIVE_LIMITS.noteMaxChars],
  ]));
  parts.push(objectSource("BRIDGE_SESSION_IDLE", "会话 idle TTL 的全部边界（缺省 / 显式下界 / CLI / 孤儿兜底 / 部署配置）。", [
    ["defaultMs", SESSION_IDLE.defaultMs],
    ["minExplicitMs", SESSION_IDLE.minExplicitMs],
    ["engineCliMinMs", SESSION_IDLE.engineCliMinMs],
    ["engineCliMaxMs", SESSION_IDLE.engineCliMaxMs],
    ["orphanDefaultMs", SESSION_IDLE.orphanDefaultMs],
    ["orphanFactor", SESSION_IDLE.orphanFactor],
    ["orphanCapMs", SESSION_IDLE.orphanCapMs],
    ["configMinMs", SESSION_IDLE.configMinMs],
    ["configMaxMs", SESSION_IDLE.configMaxMs],
  ]));
  parts.push(objectSource("BRIDGE_SESSION_CONCURRENCY", "在册会话上限与部署配置 `maxSessions` 接受区间。", [
    ["defaultMaxSessions", SESSION_CONCURRENCY.defaultMaxSessions],
    ["configMinSessions", SESSION_CONCURRENCY.configMinSessions],
    ["configMaxSessions", SESSION_CONCURRENCY.configMaxSessions],
  ]));
  parts.push(objectSource("BRIDGE_SESSION_TIMEOUTS", "idle reaper 与 `wait_for` poll window（读超时已移除：超时只表示真故障）。", [
    ["reaperDefaultMs", SESSION_TIMEOUTS.reaperDefaultMs],
    ["reaperFloorMs", SESSION_TIMEOUTS.reaperFloorMs],
    ["waitMinMs", SESSION_TIMEOUTS.waitMinMs],
    ["waitMaxMs", SESSION_TIMEOUTS.waitMaxMs],
    ["waitDefaultMs", SESSION_TIMEOUTS.waitDefaultMs],
  ]));
  parts.push(objectSource("BRIDGE_SESSION_WATCHDOG", "引擎 stdio 静默看门狗（真故障判定，不是预算）。", [
    ["engineSilentMs", SESSION_WATCHDOG.engineSilentMs],
    ["floorMs", SESSION_WATCHDOG.floorMs],
  ]));
  parts.push(handoffCapsSource());
  parts.push(evidenceCapsSource());
  return parts.join("\n");
}

/* ------------------------------------------------------------- 三张 cap 表的交叉校验 */

/** 表里某行的引擎列（缺行 = 交叉校验无法进行，判红）。 */
function capRow(field: string): (typeof SESSION_HANDOFF_CAP_TABLE)[number] | undefined {
  return SESSION_HANDOFF_CAP_TABLE.find((row) => row.field === field);
}

/** 引擎列是否等于表值（`null` = 该层不设界，调用方不该出现）。 */
function expectEngineCap(problems: string[], field: string, actual: number): void {
  const row = capRow(field);
  if (row === undefined) { problems.push(`SESSION_HANDOFF_CAP_TABLE 缺行 ${JSON.stringify(field)}`); return; }
  if (row.engine !== actual) problems.push(`handoff ${field}: 表里 engine=${String(row.engine)}，引擎实测 ${actual}`);
}

/** handoff 三层 cap 表：引擎列按实测行为校验，producer 列按可导入的生成侧校验。 */
function checkHandoffCaps(): string[] {
  const problems: string[] = [];
  const maxAbstain = Math.max(...PILOT_ABSTAIN_REASONS.map((r) => r.length));
  if (maxAbstain !== PILOT_ABSTAIN_REASON_MAX_CHARS) {
    problems.push(`handoff abstain_reason：闭集最长 ${maxAbstain} ≠ PILOT_ABSTAIN_REASON_MAX_CHARS ${PILOT_ABSTAIN_REASON_MAX_CHARS}`);
  }
  const longText = "x".repeat(1200);
  const evidence: Record<string, unknown> = {};
  for (let i = 0; i < 12; i += 1) evidence[`k${i}`] = longText;
  const picks = Array.from({ length: 8 }, (_, i) => ({
    step: i + 1, target: longText, conf: 0.1, picked_by: "model" as const,
  }));
  const view = projectHandoff({
    stop_code: PILOT_STOP_CODES[0], step_id: 3, goal_digest: longText,
    why_stuck: { summary: longText, evidence },
    what_would_unblock: Array.from({ length: 5 }, () => longText),
    evidence_refs: { screenshot: longText, dom: longText, pool_snapshot: longText, observe: longText },
    url: longText, weak_picks: picks, final_signal: longText,
  });
  const why = view["why_stuck"] as Record<string, unknown>;
  const bounded = why["evidence"] as Record<string, unknown>;
  const keys = bounded["keys"];
  expectEngineCap(problems, "goal_digest", String(view["goal_digest"]).length);
  expectEngineCap(problems, "why_stuck.summary", String(why["summary"]).length);
  const rowEvidenceKeys = capRow("why_stuck.evidence.keys");
  if (rowEvidenceKeys === undefined || rowEvidenceKeys.engine === null || !Array.isArray(keys)
    || keys.length > rowEvidenceKeys.engine) {
    problems.push("handoff why_stuck.evidence.keys：超限退化清单必须 ≤ 表列（8 条）");
  }
  if (bounded["truncated"] !== true) problems.push("handoff why_stuck.evidence：整块超表列时必须退化为 truncated 清单");
  problems.push(...checkEvidenceKeyPriority());
  const unblock = view["what_would_unblock"] as string[];
  const rowUnblock = capRow("what_would_unblock");
  if (rowUnblock === undefined || rowUnblock.engine !== unblock.length) problems.push("handoff what_would_unblock：引擎列与投影条数不等");
  for (const item of unblock) expectEngineCap(problems, "what_would_unblock[]", item.length);
  const refs = view["evidence_refs"] as Record<string, string>;
  for (const ref of Object.values(refs)) expectEngineCap(problems, "evidence_refs[]", ref.length);
  expectEngineCap(problems, "url", String(view["url"]).length);
  expectEngineCap(problems, "final_signal", String(view["final_signal"]).length);
  const viewPicks = view["weak_picks"] as Array<Record<string, unknown>>;
  const rowPicks = capRow("weak_picks");
  if (rowPicks === undefined || rowPicks.engine !== viewPicks.length) problems.push("handoff weak_picks：引擎列与投影条数不等");
  for (const pick of viewPicks) expectEngineCap(problems, "weak_picks[].target", String(pick["target"]).length);
  // producer 列：可由 pilot-evidence / pilot-contract 直接校验的两项。
  const rowWeak = capRow("weak_picks");
  if (rowWeak === undefined || rowWeak.producer !== WEAK_PICKS_MAX) problems.push("handoff weak_picks：producer 列必须等于 WEAK_PICKS_MAX");
  const weak = weakPicksFrom([{ step: 1, target: longText, picked_by: "model", conf: 0.01 }]);
  const weakTarget = weak === undefined ? 0 : weak[0]!.target.length;
  const rowWeakTarget = capRow("weak_picks[].target");
  if (rowWeakTarget === undefined || rowWeakTarget.producer !== weakTarget) problems.push("handoff weak_picks[].target：producer 列与 weakPicksFrom 实测不等");
  const finalFact = finalSignalFact({ goal: longText });
  const rowFinal = capRow("final_signal");
  if (rowFinal === undefined || rowFinal.producer !== (finalFact === null ? 0 : finalFact.length)) {
    problems.push("handoff final_signal：producer 列与 finalSignalFact 缺省界不等");
  }
  // 停因专属事实：文本项按引擎投影实测（超长必须裁到表列），整数项按键数实测，
  // producer 列按生成侧常量/实测顶层投影（不是只声明一个数字）。
  const factsView = projectHandoff({
    stop_code: "low_confidence", step_id: 1, goal_digest: "g",
    why_stuck: { summary: "s", evidence: {} }, what_would_unblock: [], evidence_refs: {}, url: "u",
    nav_error: longText, off_envelope: longText,
    model_abstain: { pool_size: 3, asks: 2, extra: 1 } as unknown as { pool_size: number; asks: number },
    observation: { pool_size: 3, forbidden: 1, empty_labels: 0, extra: 1 } as unknown as ObservationFacts,
    top_k: Array.from({ length: 9 }, (_, i) => ({ ref: `${"r".repeat(60)}${i}`, label: longText, score: 0.123456 })),
  });
  expectEngineCap(problems, "nav_error", String(factsView["nav_error"]).length);
  expectEngineCap(problems, "off_envelope", String(factsView["off_envelope"]).length);
  expectEngineCap(problems, "model_abstain", Object.keys(factsView["model_abstain"] as object).length);
  expectEngineCap(problems, "observation", Object.keys(factsView["observation"] as object).length);
  const topView = Array.isArray(factsView["top_k"]) ? factsView["top_k"] as Array<Record<string, unknown>> : [];
  const topRef = topView[0]?.["ref"];
  const topLabel = topView[0]?.["label"];
  expectEngineCap(problems, "top_k", topView.length);
  expectEngineCap(problems, "top_k[].ref", typeof topRef === "string" ? topRef.length : 0);
  expectEngineCap(problems, "top_k[].label", typeof topLabel === "string" ? topLabel.length : 0);
  if (topView[0]?.["score"] !== 0.123) problems.push("handoff top_k[].score：必须收敛到三位小数（不把浮点尾巴交给 Agent）");
  const topFacts = topStopFacts({
    nav_error: longText, off_envelope: longText,
    model_abstain: { pool_size: 3, asks: 2 }, observation: { pool_size: 3, forbidden: 1, empty_labels: 0 },
  });
  const producerOf = (field: string): number | null => capRow(field)?.producer ?? -1;
  if (producerOf("nav_error") !== HANDOFF_FACT_TEXT_MAX
    || (topFacts["nav_error"] as string).length !== HANDOFF_FACT_TEXT_MAX) {
    problems.push("handoff nav_error：producer 列必须等于顶层投影实测界（HANDOFF_FACT_TEXT_MAX）");
  }
  if (producerOf("off_envelope") !== HANDOFF_FACT_TEXT_MAX
    || (topFacts["off_envelope"] as string).length !== HANDOFF_FACT_TEXT_MAX) {
    problems.push("handoff off_envelope：producer 列必须等于顶层投影实测界（HANDOFF_FACT_TEXT_MAX）");
  }
  if (producerOf("model_abstain") !== Object.keys(topFacts["model_abstain"] as object).length
    || producerOf("observation") !== Object.keys(topFacts["observation"] as object).length) {
    problems.push("handoff model_abstain/observation：producer 列必须等于顶层投影实测键数");
  }
  // producer 列同样按生成侧实测（`topPicksOf`）：条数 5 / ref 24 / label 40。
  const longRef = "r".repeat(60);
  const producerTop = topPicksOf(
    { probs: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`${longRef}${i}`, 1 - i / 10])) },
    { [longRef]: { label: "L".repeat(80) } } as unknown as ElemPool,
  );
  if (producerOf("top_k") !== (producerTop?.length ?? -1)) problems.push("handoff top_k：producer 列必须等于 topPicksOf 实测条数");
  if (producerOf("top_k[].ref") !== String(producerTop?.[0]?.ref ?? "").length) problems.push("handoff top_k[].ref：producer 列必须等于 topPicksOf 实测文本界");
  if (producerOf("top_k[].label") !== String(producerTop?.[0]?.label ?? "").length) problems.push("handoff top_k[].label：producer 列必须等于 topPicksOf 实测文本界");
  const abuse = projectHandoff({
    stop_code: "needs_value", step_id: 1, goal_digest: "g",
    why_stuck: { summary: "s", evidence: {} }, what_would_unblock: [], evidence_refs: {}, url: "u",
    abstain_reason: longText,
    unblock_actions: Array.from({ length: 5 }, () => ({ cmd: longText, args: { value: longText, extra: longText } })),
  } as unknown as PilotHandoff);
  expectEngineCap(problems, "abstain_reason", String(abuse["abstain_reason"]).length);
  const actions = abuse["unblock_actions"] as Array<Record<string, unknown>>;
  const rowActions = capRow("unblock_actions");
  if (rowActions === undefined || rowActions.engine !== actions.length) problems.push("handoff unblock_actions：引擎列与投影条数不等");
  expectEngineCap(problems, "unblock_actions[].cmd", String(actions[0]?.["cmd"]).length);
  expectEngineCap(problems, "unblock_actions[].args", String((actions[0]?.["args"] as Record<string, unknown>)["value"]).length);
  const rowArgKeys = capRow("unblock_actions[].args.keys");
  if (rowArgKeys === undefined || rowArgKeys.engine !== Object.keys(actions[0]?.["args"] as object).length) {
    problems.push("handoff unblock_actions[].args.keys：args 必须收窄到固定键数");
  }
  // 现场定位键：文本项按引擎投影实测（超长必须裁到表列），对象按键数实测；producer 列按
  // 生成侧顶层投影实测（`topLocatorFacts`，不是只声明一个数字），缺省时三个键都不出现。
  const locatorView = projectHandoff({
    stop_code: "needs_value", step_id: 1, goal_digest: "g",
    why_stuck: { summary: "s", evidence: {} }, what_would_unblock: [], evidence_refs: {}, url: "u",
    expect_url: longText,
    needs_value: { target: longText, key: longText, ref: longText },
    resume_hint: { hint: longText, missed: true },
  });
  expectEngineCap(problems, "expect_url", String(locatorView["expect_url"]).length);
  const needView = locatorView["needs_value"] as Record<string, string>;
  expectEngineCap(problems, "needs_value", Object.keys(needView).length);
  for (const text of Object.values(needView)) expectEngineCap(problems, "needs_value[]", text.length);
  const missedView = locatorView["resume_hint"] as Record<string, unknown>;
  expectEngineCap(problems, "resume_hint", Object.keys(missedView).length);
  expectEngineCap(problems, "resume_hint[].hint", String(missedView["hint"]).length);
  const topLocator = topLocatorFacts({
    expectUrl: longText, valueNeed: { target: longText, key: longText, ref: longText }, missedHint: longText,
  });
  const needTop = topLocator["needs_value"] as Record<string, string>;
  const needTopTexts = Object.values(needTop).map((text) => text.length);
  if (producerOf("expect_url") !== HANDOFF_FACT_TEXT_MAX
    || (topLocator["expect_url"] as string).length !== HANDOFF_FACT_TEXT_MAX) {
    problems.push("handoff expect_url：producer 列必须等于顶层投影实测界（HANDOFF_FACT_TEXT_MAX）");
  }
  if (producerOf("needs_value") !== Object.keys(needTop).length
    || producerOf("needs_value[]") !== Math.max(...needTopTexts)) {
    problems.push("handoff needs_value：producer 列必须等于顶层投影实测键数/文本界");
  }
  if (producerOf("resume_hint") !== Object.keys(topLocator["resume_hint"] as object).length
    || producerOf("resume_hint[].hint") !== String((topLocator["resume_hint"] as Record<string, unknown>)["hint"]).length) {
    problems.push("handoff resume_hint：producer 列必须等于顶层投影实测键数/文本界");
  }
  const noLocator = topLocatorFacts({ expectUrl: null, valueNeed: null, missedHint: null });
  if (Object.keys(noLocator).length !== 0 || Object.keys(projectHandoff({
    stop_code: "budget_exceeded", step_id: 1, goal_digest: "g",
    why_stuck: { summary: "s", evidence: {} }, what_would_unblock: [], evidence_refs: {}, url: "u",
  })).some((key) => ["expect_url", "needs_value", "resume_hint"].includes(key))) {
    problems.push("handoff 现场定位键：无事实时三个键都不得出现（其它情形的旧形状逐字节不变）");
  }
  const rowUnblockProducer = capRow("what_would_unblock");
  // 被排除 frame：`started` 事件与交接块顶层共用 `projectFrameExclusions`，所以表列一处实测
  // 即钉住两个入口（`projectStarted` 不是导出符号，枚举面由 verify-session-drive 承担）。
  const longOrigin = `http://origin.test/${"z".repeat(400)}`;
  const exclusions = Array.from({ length: 12 }, (_, i) => ({ origin: longOrigin, index: i }));
  const framesView = projectHandoff({
    stop_code: "low_confidence", step_id: 1, goal_digest: "g",
    why_stuck: { summary: "s", evidence: {} }, what_would_unblock: [], evidence_refs: {}, url: "u",
    frames_excluded: exclusions,
  });
  const frames = framesView["frames_excluded"] as Array<{ origin: string; index: number }>;
  expectEngineCap(problems, "frames_excluded", frames.length);
  for (const row of frames) expectEngineCap(problems, "frames_excluded[].origin", row.origin.length);
  if (capRow("frames_excluded")?.producer !== FRAME_EXCLUSIONS_MAX) {
    problems.push("handoff frames_excluded：producer 列必须等于 FRAME_EXCLUSIONS_MAX");
  }
  if ((projectFrameExclusions(exclusions) ?? []).length !== frames.length) {
    problems.push("frames_excluded：started/handoff 共用的有界投影与交接块实测条数不等");
  }
  // 两道白名单各自实测：只投影一处 = 另一半 Agent 仍然看不到事实（本条把两处钉在一起）。
  const startedFrames = projectStarted({ ok: true, frames_excluded: exclusions })["frames_excluded"];
  if (!Array.isArray(startedFrames) || startedFrames.length !== frames.length) {
    problems.push("frames_excluded：started 事件与交接块投影的条数不等（两道白名单必须同界）");
  }
  if ("frames_excluded" in projectStarted({ ok: true })) {
    problems.push("started frames_excluded：无排除帧时必须键不出现（旧形状逐字节不变）");
  }
  const noFramesView = projectHandoff({
    stop_code: "low_confidence", step_id: 1, goal_digest: "g",
    why_stuck: { summary: "s", evidence: {} }, what_would_unblock: [], evidence_refs: {}, url: "u",
  });
  if ("frames_excluded" in noFramesView) {
    problems.push("handoff frames_excluded：无排除帧时必须键不出现（旧形状逐字节不变）");
  }
  if (projectFrameExclusions([{ origin: "x" }]) !== undefined) {
    problems.push("frames_excluded：缺 index 的畸形行不得被补齐成形状");
  }
  // 现场事实（被排除帧 / 值需求）会让建议条数变多，故按最宽上下文取实测上界。
  const widest = {
    framesExcluded: ["http://frame-a.test", "http://frame-b.test"],
    needsValueKey: "value_key",
    needsValueTarget: "target label",
  };
  const unblockCount = Math.max(...PILOT_STOP_CODES.map((stop) => unblockHintsFor(stop, widest).length));
  if (rowUnblockProducer === undefined || rowUnblockProducer.producer !== unblockCount || unblockCount > 3) {
    problems.push("handoff what_would_unblock：producer 列必须等于闭集生成上限（≤3）");
  }
  return problems;
}

/**
 * 超限退化清单的**保现场**断言（可失败回归）：定位键优先保留，其余按原序补足到 8 条；
 * 未超限时投影逐字节等于原 evidence（`truncated` 键不出现）。
 *
 * `off_envelope` 在 evidence 里恰是第 9 个键（inert_run/forbidden/ledger/... 之后），纯按插入序
 * 截前 8 键会把它切掉——那正是真实停驶现场最需要的「是哪一步走出信封」的事实。
 */
function checkEvidenceKeyPriority(): string[] {
  const problems: string[] = [];
  const pad = "x".repeat(200);
  const longText = "x".repeat(1200);
  const project = (evidence: Record<string, unknown>): Record<string, unknown> => {
    const view = projectHandoff({
      stop_code: "host_not_allowed", step_id: 1, goal_digest: "g",
      why_stuck: { summary: "s", evidence }, what_would_unblock: [], evidence_refs: {}, url: "u",
    });
    return ((view["why_stuck"] as Record<string, unknown>)["evidence"] ?? {}) as Record<string, unknown>;
  };
  const padded = (keys: string[]): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = pad;
    return out;
  };
  // ① 真实停驶现场量级（9 键，off_envelope 第 9）：定位键必须在退化清单里。
  const scene = project({
    inert_run: 3, forbidden: Array.from({ length: 40 }, (_, i) => `e${String(i)}`),
    ledger: [{ key: "k", tries: 3, last_outcome: longText }],
    loop_stop: { desc: longText, tries: 3 },
    frames_excluded: Array.from({ length: 6 }, (_, i) => ({ origin: `http://f${String(i)}.test`, index: i })),
    expect_url: "/maps", needs_value: { target: longText, key: "k", ref: "e1" },
    resume_hint: { hint: longText, missed: true }, off_envelope: "http://away.invalid/x",
  });
  if (scene["truncated"] !== true) problems.push("evidence 键优先级：9 键超限必须退化为 truncated 清单");
  const sceneKeys = Array.isArray(scene["keys"]) ? scene["keys"] as string[] : [];
  if (!sceneKeys.includes("off_envelope")) {
    problems.push("evidence 键优先级：真实停驶现场量级下 off_envelope 被截掉（截断须保定位键）");
  }
  for (const required of ["expect_url", "needs_value", "resume_hint"]) {
    if (!sceneKeys.includes(required)) problems.push(`evidence 键优先级：定位键 ${required} 被截掉`);
  }
  if (sceneKeys.length > 8) problems.push(`evidence 键优先级：退化清单 ${String(sceneKeys.length)} 条 > 8`);
  // ② 10 键且 off_envelope 在末尾：仍 ≤8 且保留它。
  const tail = project(padded([...Array.from({ length: 9 }, (_, i) => `k${String(i)}`), "off_envelope"]));
  const tailKeys = Array.isArray(tail["keys"]) ? tail["keys"] as string[] : [];
  if (tailKeys.length !== 8) problems.push(`evidence 键优先级：10 键退化清单应恰 8 条（实际 ${String(tailKeys.length)}）`);
  if (!tailKeys.includes("off_envelope")) problems.push("evidence 键优先级：off_envelope 在末尾时被截掉");
  // ③ 未超限：投影逐字节等于原 evidence，且不出现 truncated 键。
  const small = { inert_run: 0, forbidden: ["a"], off_envelope: "http://away.invalid/x" };
  const smallView = project(small);
  if (JSON.stringify(smallView) !== JSON.stringify(small)) {
    problems.push("evidence 键优先级：未超限时投影必须逐字节等于原 evidence");
  }
  return problems;
}

/** 证据块表：白名单非空 + 引擎侧可导入的界逐项相等（`frame_origin` 两层不同值在此钉住）。 */
function checkEvidenceCaps(): string[] {
  const problems: string[] = [];
  const ambiguity = SESSION_EVIDENCE_CAP_TABLE.ambiguity;
  if (ambiguity.matchedOthersMax !== 3) problems.push("evidence ambiguity.matchedOthersMax 必须为 3（引擎旁路与桥面同界）");
  if (ambiguity.matchedOthersMax > ENGINE_AMBIGUITY_MAX_CANDIDATES) problems.push("evidence ambiguity.matchedOthersMax 不得超过引擎候选上限");
  if (ambiguity.labelMaxChars !== ENGINE_AMBIGUITY_LABEL_MAX) problems.push("evidence ambiguity.labelMaxChars 与引擎 AMBIGUITY_LABEL_MAX 不等");
  if (ambiguity.frameOriginEngineMaxChars !== ENGINE_AMBIGUITY_ORIGIN_MAX) problems.push("evidence ambiguity.frameOriginEngineMaxChars 与引擎 AMBIGUITY_ORIGIN_MAX 不等");
  if (ambiguity.frameOriginMaxChars >= ambiguity.frameOriginEngineMaxChars) problems.push("evidence ambiguity.frameOriginMaxChars 必须窄于引擎界（两层界不同的现状）");
  // explore 的行界与既有候选行块**复用同一批数值**（label 40 / hint 200）：另造数值 = 同一批行
  // 在不同面被截成不同长度，模型会照抄一个在别处不成立的串。
  const explore = SESSION_EVIDENCE_CAP_TABLE.explore;
  if (explore.labelMaxChars !== ambiguity.labelMaxChars) problems.push("evidence explore.labelMaxChars 与 ambiguity.labelMaxChars 不等（候选行 label 必须同一界）");
  if (explore.hintMaxChars !== SESSION_EVIDENCE_CAP_TABLE.wide.hintMaxChars) problems.push("evidence explore.hintMaxChars 与 wide.hintMaxChars 不等（hint 必须同一界）");
  if (!sameArray(explore.routeClasses, ENGINE_ROUTE_CLASSES)) {
    problems.push("evidence explore.routeClasses 与 pilot-route 的 ROUTE_CLASSES 不等（候选级路线闭集漂移）");
  }
  for (const [name, block] of Object.entries(SESSION_EVIDENCE_CAP_TABLE)) {
    if ((block as { fields: readonly string[] }).fields.length === 0) problems.push(`evidence ${name}.fields 白名单为空`);
  }
  return problems;
}

/**
 * 证据块白名单 ↔ 桥投影源码的**双向**交叉校验。
 *
 * 表的 `fields` 是对 Agent 的承诺（桥发它），桥的投影方法才是"真的发不发"。只做
 * 「源码 ⊆ 表」会漏掉反向漂移：表里登记了字段而桥根本不再发（Agent 预期一个永不到来的
 * 键）；只做「表 ⊆ 源码」则漏掉漏登记（事实静默消失）。两个方向任一不等都判红。
 *
 * 扫描面是投影方法体里的**顶层** `out[...]` 赋值：直接赋值、`const out = {...}` 初始化器、
 * 以及 `for (const k of [字面量] as const)` + `out[k]` 的键集写法。方法体或键集扫不到 =
 * 断言空转，同样判红（源码形状变了必须回来改这里，而不是让门禁静默通过）。
 */
const EVIDENCE_PROJECTIONS = [
  ["consult", "driveConsult"],
  ["scroll", "scrollDiagnostics"],
  ["range", "rangeDiagnostics"],
  ["ambiguity", "ambiguityDiagnostics"],
  ["miss", "missDiagnosticsEvidence"],
  ["wide", "wideScanEvidence"],
  ["started", "driveStarted"],
  ["summary", "driveSummary"],
  ["readiness", "readinessEvidence"],
  ["environment", "environmentEvidence"],
  ["attention", "attentionEvidence"],
  ["explore", "exploreEvidence"],
] as const;

/** `private <name>(…)` 的方法体（花括号配对；签名里没有对象字面量）。 */
function projectionBody(text: string, name: string): string | null {
  const start = text.search(new RegExp(`private (?:async )?${name}\\(`));
  if (start < 0) return null;
  const open = text.indexOf("{", start);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return null;
}

/** 对象初始化器的顶层键（只认花括号/圆括号/方括号深度为 0 的 `key:`）。 */
function topLevelObjectKeys(block: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  for (let i = 0; i < block.length; i += 1) {
    const ch = block[i]!;
    if (ch === "{" || ch === "(" || ch === "[") { depth += 1; continue; }
    if (ch === "}" || ch === ")" || ch === "]") { depth -= 1; continue; }
    if (depth !== 0) continue;
    const m = /^([a-z][a-z0-9_]*)\s*:/.exec(block.slice(i));
    if (m === null) continue;
    if (i > 0 && !/[\s,]/.test(block[i - 1]!)) continue;
    keys.push(m[1]!);
    i += m[0].length - 1;
  }
  return keys;
}

/** `const out: Record<string, unknown> = { … }` 初始化器的顶层键（宽扫的 candidates 就在这里）。 */
function outInitializerKeys(body: string): string[] {
  const marker = /const out: Record<string, unknown> = \{/.exec(body);
  if (marker === null) return [];
  const open = marker.index + marker[0].length - 1;
  let depth = 0;
  for (let i = open; i < body.length; i += 1) {
    if (body[i] === "{") depth += 1;
    else if (body[i] === "}") {
      depth -= 1;
      if (depth === 0) return topLevelObjectKeys(body.slice(open + 1, i));
    }
  }
  return [];
}

/** `for (const k of [字面量…] as const) { … out[k] … }`：键名写在数组字面量里的字段集。 */
function loopAssignedOutKeys(body: string): string[] {
  const keys: string[] = [];
  for (const m of body.matchAll(/for \(const (\w+) of \[([^\]]*)\] as const\) \{([\s\S]*?)\n    \}/g)) {
    const varName = m[1]!;
    const literals = m[2]!;
    const inner = m[3]!;
    if (!new RegExp(`out\\[${varName}\\]`).test(inner)) continue;
    for (const lit of literals.matchAll(/'([a-z][a-z0-9_]*)'/g)) keys.push(lit[1]!);
  }
  return keys;
}

/** 一个投影方法实际会发出的顶层键（三个写法取并集）。 */
function emittedProjectionKeys(body: string): string[] {
  const keys = new Set<string>();
  for (const m of body.matchAll(/out\['([a-z][a-z0-9_]*)'\]/g)) keys.add(m[1]!);
  for (const key of outInitializerKeys(body)) keys.add(key);
  for (const key of loopAssignedOutKeys(body)) keys.add(key);
  return [...keys].sort();
}

/** 双向：桥发的字段必须都在表里；表里的字段必须真的被桥发。 */
function checkEvidenceProjections(): string[] {
  const problems: string[] = [];
  // 覆盖性：表里的每一块都必须被扫描面覆盖（`after` 由 `checkProjectionSpec` 行为断言覆盖），否则新增/漏登记
  // 的块会像 consult 一样静默逃过白名单 ↔ 桥投影源码的双向校验。
  const covered = new Set<string>([...EVIDENCE_PROJECTIONS.map(([block]) => block), "after"]);
  for (const block of Object.keys(SESSION_EVIDENCE_CAP_TABLE)) {
    if (!covered.has(block)) {
      problems.push(`evidence ${block}：未纳入白名单 ↔ 桥投影源码双向校验（也不属投影规格行为断言覆盖）——新增证据块必须登记扫描面`);
    }
  }
  const text = fs.existsSync(SESSION_SRC_PATH) ? fs.readFileSync(SESSION_SRC_PATH, "utf8") : "";
  if (text === "") {
    problems.push("evidence：桥 session.ts 读不到——白名单 ↔ 源码的双向校验空转");
    return problems;
  }
  for (const [block, method] of EVIDENCE_PROJECTIONS) {
    const body = projectionBody(text, method);
    if (body === null) {
      problems.push(`evidence ${block}：桥投影方法 ${method} 扫不到（源码形状变了，断言空转）`);
      continue;
    }
    const emitted = emittedProjectionKeys(body);
    if (emitted.length === 0) {
      problems.push(`evidence ${block}：投影方法 ${method} 扫不到任何 out 键（源码形状变了，断言空转）`);
      continue;
    }
    const declared = SESSION_EVIDENCE_CAP_TABLE[block].fields;
    for (const key of emitted) {
      if (!(declared as readonly string[]).includes(key)) {
        problems.push(`evidence ${block}：桥投影发 '${key}'，但 SESSION_EVIDENCE_CAP_TABLE.${block}.fields 未登记（白名单漏登记 = 事实对 Agent 静默消失）`);
      }
    }
    for (const key of declared) {
      if (!emitted.includes(key)) {
        problems.push(`evidence ${block}：表登记 '${key}'，但桥投影 ${method} 不产它（表与源码脱钩 = Agent 预期一个永不到来的键）`);
      }
    }
  }
  return problems;
}

/**
 * 交接块**引擎列**的通用覆盖断言（防止「表登记、码不产」静默复发——只校验桥面与表时，
 * 引擎列可以长期是没人核对的假事实）：构造一个**满载**交接对象（每个可选事实都填满），
 * 断言表里 `exposed !== null` 的每个顶层键都真的出现在 `projectHandoff` 视图里，并反向
 * 断言引擎发的每个顶层键都在表里登记。`summary` 是桥面改名键（引擎侧在 `why_stuck.summary`）。
 */
function checkHandoffEngineCoverage(): string[] {
  const problems: string[] = [];
  const text = "x".repeat(1200);
  const loaded = projectHandoff({
    stop_code: "low_confidence", step_id: 7, goal_digest: text,
    why_stuck: { summary: text, evidence: {} }, what_would_unblock: [text, text],
    evidence_refs: { screenshot: text, dom: text }, url: text,
    low_confidence_kind: "model-unsure", nav_error: text, off_envelope: text,
    model_abstain: { pool_size: 3, asks: 2 }, top_k: [{ ref: "e1", label: "L", score: 0.5 }],
    observation: { pool_size: 3, forbidden: 1, empty_labels: 0 }, expect_url: text,
    needs_value: { target: text, key: text, ref: text }, resume_hint: { hint: text, missed: true },
    frames_excluded: [{ origin: text, index: 0 }], final_signal: text, signal_source: "predeclared",
    abstain_reason: "no-valid-target", unblock_actions: [{ cmd: "resume", args: { value: text } }],
    policy_refused: { key: text, requested: text, effective: "denied" },
    precondition_named: { name: "modal-blocking", evidence: text },
    stop_reason: "account_wall_after", route_kind: "account-wall", blocked_before_action: true,
    wall: { host: "accounts.example.com", path: "/signin" }, from_url: text,
    resume_actions: [{ cmd: "resume", args: { hint: "a[href=/next]" } }, { cmd: "resume", args: { skip: true } }],
    weak_picks: [{ step: 1, target: text, conf: 0.1, picked_by: "model" }],
    ledger: [{ desc: "target", tries: 2, last_outcome: "no_change" }],
    forbidden: ["e1"],
    pool_window: { cap: 64, pool_size: 3, at_cap: false },
  } as unknown as PilotHandoff);
  const declared = new Set<string>();
  const allowedTop = new Set<string>();
  for (const row of SESSION_HANDOFF_CAP_TABLE) {
    if (typeof row.exposed === "string") declared.add(row.exposed);
    // 反向断言按**字段首段**归一（`why_stuck.summary` → why_stuck、`top_k[].ref` → top_k）：
    // 表以「字段路径」记账，引擎以「顶层对象」发键，两者只共享首段。
    allowedTop.add(row.field.split(".")[0]!.replace(/\[\]$/, ""));
  }
  for (const key of declared) {
    const present = key === "summary"
      ? typeof (loaded["why_stuck"] as Record<string, unknown>)["summary"] === "string"
      : key in loaded;
    if (!present) {
      problems.push(`handoff：表登记 exposed '${key}'，但引擎 projectHandoff 满载视图不产它（引擎列与表脱钩；桥会等一个永不到来的键）`);
    }
  }
  for (const key of Object.keys(loaded)) {
    if (!declared.has(key) && !allowedTop.has(key)) {
      problems.push(`handoff：引擎 projectHandoff 发 '${key}'，但 SESSION_HANDOFF_CAP_TABLE 未登记 exposed`);
    }
  }
  return problems;
}

/**
 * 现场事实三项（账本 / 禁选 / 池窗口）的 cap 交叉校验：引擎列按投影实测（超界必须被截到表列、
 * 多出的键不进投影），producer 列按生成侧实测（`PilotLedger.evidence` + `topLiftedFacts`），
 * 顶层承载与 `why_stuck.evidence` 的同名键逐值相等；交接块不带这三键时投影一项都不出现。
 */
async function checkLiftedFactsCaps(): Promise<string[]> {
  const problems: string[] = [];
  const refs = Array.from({ length: 60 }, (_, i) => `e${String(i)}`);
  const manyRows = Array.from({ length: 12 }, (_, i) => ({ desc: `target ${String(i)}`, tries: i, last_outcome: "changed" }));
  const view = projectHandoff({
    stop_code: "stuck_inert", step_id: 1, goal_digest: "g",
    why_stuck: { summary: "s", evidence: {} }, what_would_unblock: [], evidence_refs: {}, url: "u",
    ledger: manyRows, forbidden: refs,
    pool_window: { cap: 64, pool_size: 30, at_cap: false, extra: 1 },
  } as unknown as PilotHandoff);
  // 引擎列按投影实测：条数（账本 / 禁选）与键数（池窗口）超界必须被截到表列。
  const measured = (key: string): number => {
    const value = view[key];
    const count = Array.isArray(value) ? value.length
      : (typeof value === "object" && value !== null ? Object.keys(value).length : -1);
    if (count < 0) problems.push(`handoff ${key}：引擎投影没有给出可测的数组/对象（实测 ${JSON.stringify(value ?? null)}）`);
    return count;
  };
  expectEngineCap(problems, "ledger", measured("ledger"));
  expectEngineCap(problems, "forbidden", measured("forbidden"));
  expectEngineCap(problems, "pool_window", measured("pool_window"));
  const ledger = new PilotLedger();
  for (let i = 0; i < 12; i += 1) {
    ledger.bump({ tag: "button", label: `target ${String(i)}` } as unknown as Elem, `target ${String(i)}`, "changed");
  }
  const ledgerEvidence = ledger.evidence();
  const poolWindow = { cap: 64, pool_size: 30, at_cap: false };
  const evidence = handoffWhyEvidence({
    inertRun: 0, forbidden: new Set(refs), ledgerEvidence, framesExcluded: [],
    expectUrl: null, valueNeed: null, missedHint: null, poolWindow,
  });
  const top = topLiftedFacts(evidence);
  const producerOf = (field: string): number | null => capRow(field)?.producer ?? -1;
  if (producerOf("ledger") !== (top.ledger?.length ?? -1)) problems.push("handoff ledger：producer 列必须等于 topLiftedFacts 实测条数");
  if (producerOf("forbidden") !== top.forbidden.length) problems.push("handoff forbidden：producer 列必须等于 topLiftedFacts 实测条数");
  if (producerOf("pool_window") !== Object.keys(top.pool_window ?? {}).length) problems.push("handoff pool_window：producer 列必须等于 topLiftedFacts 实测键数");
  for (const key of ["ledger", "forbidden", "pool_window"] as const) {
    if (JSON.stringify(top[key]) !== JSON.stringify(evidence[key])) {
      problems.push(`handoff ${key}：顶层承载与 why_stuck.evidence 同名键不同值（两项必须同源）`);
    }
  }
  // 生产侧同一性：调真实 `buildHandoff`（同一份输入），顶层三键必须与它自己产出的
  // `why_stuck.evidence` 同名键逐值相等——「顶层另算一份事实」在门禁里直接红，不只靠纯函数投影。
  const builtLedger = new PilotLedger();
  for (let i = 0; i < 12; i += 1) {
    builtLedger.bump({ tag: "button", label: `row ${String(i)}` } as unknown as Elem, `row ${String(i)}`, "changed");
  }
  const builtPool: ElemPool = { e0: { tag: "button", label: "A" }, e1: { tag: "a", label: "B" } };
  const built = (await buildHandoff({
    stop: "stuck_inert", stepCount: 1, goal: "g",
    page: async () => null, evidenceRefs: async () => ({}),
    lastPool: builtPool, forbidden: new Set(refs), history: [], ledger: builtLedger,
    gate: null, modelAbstain: null, policyRefused: null, modalCovered: null, lastError: null,
    inertRun: 1, excludedFrames: [], expectUrl: null, valueNeed: null, missedHint: null, finalSignal: null,
  })).handoff;
  const builtEvidence = built.why_stuck.evidence;
  for (const key of ["ledger", "forbidden", "pool_window"] as const) {
    if (JSON.stringify(built[key]) !== JSON.stringify(builtEvidence[key])) {
      problems.push(`handoff ${key}：buildHandoff 顶层与它自己产出的证据块同名键不同值（顶层另算了一份事实）`);
    }
  }
  const bare = projectHandoff({
    stop_code: "budget_exceeded", step_id: 1, goal_digest: "g",
    why_stuck: { summary: "s", evidence: {} }, what_would_unblock: [], evidence_refs: {}, url: "u",
  });
  if (["ledger", "forbidden", "pool_window"].some((key) => key in bare)) {
    problems.push("handoff 现场事实三项：交接块不带这三键时投影一项都不得出现");
  }
  const empty = topLiftedFacts({ forbidden: [] });
  if (Object.keys(empty).join(",") !== "forbidden" || empty.forbidden.length !== 0) {
    problems.push("handoff 现场事实三项：无账本/无池只留禁选键（空集如实给 []）");
  }
  return problems;
}

/** 引擎常量/内嵌 JS 里的静态 pin：值必须与本表相等（漂移即红）。 */
function checkElementViewLimits(): string[] {
  const problems: string[] = [];
  const limits = SESSION_ELEMENT_VIEW_LIMITS;
  const at = (key: keyof typeof limits): number => (limits[key] as { value: number }).value;
  if (at("elementMax") !== ENGINE_OBSERVE_HARD_MAX) problems.push("ElementView elementMax 与引擎 OBSERVE_HARD_MAX 不等");
  if (at("elementDefaultMax") >= at("elementMax")) problems.push("ElementView elementDefaultMax 必须小于 elementMax");
  if (at("elementDefaultMax") !== ENGINE_OBSERVE_DEFAULT_MAX && at("elementDefaultMax") !== 60) problems.push("ElementView elementDefaultMax 只允许 60（桥/CLI 缺省）");
  if (at("hintMaxChars") !== ENGINE_AMBIGUITY_HINT_MAX) problems.push("ElementView hintMaxChars 与引擎 AMBIGUITY_HINT_MAX 不等");
  if (at("labelMaxChars") !== ENGINE_FULL_LABEL_MAX) problems.push("ElementView labelMaxChars 与引擎 FULL_LABEL_MAX 不等");
  const pins: ReadonlyArray<[string, string, string]> = [
    ["EXTRACT_JS", EXTRACT_JS, "slice(0, 8).map((c) => String(c).slice(0, 40))"],
    ["OBSERVE_JS", OBSERVE_JS, "slice(0, 8).map(function (c) { return String(c).slice(0, 40); })"],
    ["STRUCTURE_HELPERS_JS", STRUCTURE_HELPERS_JS, "__STRUCTURE_PATH_MAX = 160"],
    // ROW_CLIMB_JS 的行累加器在 rows 独立行走后改名 acc；pin 钉的是"行预算上界 = 6"
    // 这条不变量（数字侧另有 rowTextsMaxLines !== 6 守着），不是变量名。
    ["ROW_CLIMB_JS", ROW_CLIMB_JS, "acc.length < 6"],
  ];
  for (const [name, text, needle] of pins) {
    if (!text.includes(needle)) problems.push(`ElementView 静态 pin 丢失：${name} 不再包含 ${JSON.stringify(needle)}`);
  }
  if (!EXTRACT_JS.includes("slice(0, 8)") || !OBSERVE_JS.includes("slice(0, 8)")) problems.push("ElementView 类名条数 pin 失效");
  if (at("classNamesPerElement") !== 8) problems.push("ElementView classNamesPerElement 必须为 8（引擎内嵌 JS 口径）");
  if (at("classNameMaxChars") !== 40) problems.push("ElementView classNameMaxChars 必须为 40（引擎内嵌 JS 口径）");
  if (at("structurePathMaxChars") !== 160) problems.push("ElementView structurePathMaxChars 与引擎 __STRUCTURE_PATH_MAX 不等");
  if (at("rowTextsMaxLines") !== 6) problems.push("ElementView rowTextsMaxLines 必须为 6（引擎 row 爬上界）");
  if (at("rowTextsLineMaxChars") !== 40) problems.push("ElementView rowTextsLineMaxChars 必须为 40（引擎行过滤口径）");
  const fourSegments = "http://a.test>http://b.test>http://c.test>http://d.test";
  const fiveSegments = `${fourSegments}>http://e.test`;
  if (frameChainValueProblem(fourSegments) !== null) problems.push("ElementView framePathMaxItems 与 hint 帧链判定不符（4 段应合法）");
  const tooLong = frameChainValueProblem(fiveSegments);
  if (tooLong === null || tooLong.kind !== "too-long") problems.push("ElementView framePathMaxItems 与 hint 帧链判定不符（5 段应 too-long）");
  const hintCount = suggestHints(
    { ref: "e0", tag: "button", label: "Go", data_test: "go-x", id: "go-id", name: "go-name" },
    { e0: { ref: "e0", tag: "button", label: "Go", data_test: "go-x", id: "go-id", name: "go-name" }, e1: { ref: "e1", tag: "a", label: "Go" } },
  ).length;
  if (hintCount > at("hintsPerElement")) problems.push("ElementView hintsPerElement 小于引擎 suggestHints 实测条数");
  if (at("hintsPerElement") !== 6) problems.push("ElementView hintsPerElement 必须为 6（兼容性 cap，宽于引擎实际上限）");
  return problems;
}

/**
 * 字段合同的**双向交叉校验**：表 ↔ 三面源码（引擎 observe / inspect 元素行 / 桥投影）。
 *
 * 用源码文本扫描而不是类型：桥包 tsconfig（rootDir=src）不能 import 仓库 `src`，inspect 的元素
 * 行又是命令内的局部类型。表要钉的事实正是"某个键在那一面的源码里到底在不在"——漏登记/多登记
 * 一律红，键名漂移（引擎 `type` ↔ 桥 `input_type`）必须在表里显式写成不同列。
 */
function sourceFieldNames(text: string, iface: string): string[] {
  const body = new RegExp(`export interface ${iface} \\{([\\s\\S]*?)\\n\\}`).exec(text)?.[1];
  if (body === undefined) return [];
  return [...body.matchAll(/^\s{2}([A-Za-z_][A-Za-z0-9_]*)\??:/gm)].map((m) => m[1]!);
}

/** 对象字面量里出现的键（`{ k: …` / `, k: …` / `{ k }` 简写）。 */
function objectKeysIn(text: string): string[] {
  return [...new Set([...text.matchAll(/(?:^|[{,]\s*)([a-z][a-z0-9_]*)\s*[:,}]/gm)].map((m) => m[1]!))];
}

/**
 * inspect 元素行的键：行字面量本身的键 + `PoolView.extras` 的键。
 *
 * extras 的键名唯一出处是 `PoolElemView.extras` 的类型声明（`Partial<Record<…>>`）——行里用
 * `...e.extras` 整块展开，字面量扫描看不见这些键。
 */
function inspectRowKeys(inspectText: string, poolViewText: string): string[] {
  const start = inspectText.indexOf("const elements: InspectElement[] = view.elements.map((e) => {");
  const end = start < 0 ? -1 : inspectText.indexOf("const text = wantText", start);
  if (start < 0 || end < 0) return [];
  const extras = /extras: Partial<Record<([\s\S]*?)>>/.exec(poolViewText)?.[1] ?? "";
  const extrasKeys = [...extras.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!);
  return [...new Set([...objectKeysIn(inspectText.slice(start, end)), ...extrasKeys])];
}

/** 桥 `projectElementView` 的函数体（读引擎键 + 组装桥行的唯一写点）。 */
function bridgeProjectionBody(elementViewText: string): string {
  const start = elementViewText.indexOf("export function projectElementView(raw: unknown): ElementView | null {");
  const end = start < 0 ? -1 : elementViewText.indexOf("\nexport function projectElementViews", start);
  return start < 0 || end < 0 ? "" : elementViewText.slice(start, end);
}

function checkElementViewFields(): string[] {
  const problems: string[] = [];
  const read = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
  const observeText = read(OBSERVE_SRC_PATH);
  const inspectKeys = inspectRowKeys(read(INSPECT_SRC_PATH), read(POOL_VIEW_SRC_PATH));
  const elementViewText = read(ELEMENT_VIEW_SRC_PATH);
  const projection = bridgeProjectionBody(elementViewText);

  const engineObserve = sourceFieldNames(observeText, "ObserveElement");
  const bridgeFields = sourceFieldNames(elementViewText, "ElementView");
  if (engineObserve.length === 0) problems.push("字段合同：src/engine/observe.ts 的 ObserveElement 接口扫不到字段（源码形状变了，断言空转）");
  if (bridgeFields.length === 0) problems.push("字段合同：element-view.ts 的 ElementView 接口扫不到字段（源码形状变了，断言空转）");
  if (inspectKeys.length === 0) problems.push("字段合同：inspect 元素行扫不到键（源码形状变了，断言空转）");
  if (projection === "") problems.push("字段合同：element-view.ts 的 projectElementView 函数体扫不到（源码形状变了，断言空转）");

  const tableFields = SESSION_ELEMENT_VIEW_FIELDS.map((row) => row.field);
  const dups = tableFields.filter((f, i) => tableFields.indexOf(f) !== i);
  if (dups.length > 0) problems.push(`字段合同：字段重复登记 ${[...new Set(dups)].join(", ")}`);

  const engineObserveInTable = new Set(SESSION_ELEMENT_VIEW_FIELDS.map((row) => row.engineObserve).filter((v): v is string => v !== null));
  const engineInspectInTable = new Set(SESSION_ELEMENT_VIEW_FIELDS.map((row) => row.engineInspect).filter((v): v is string => v !== null));
  const bridgeInTable = new Set(SESSION_ELEMENT_VIEW_FIELDS.map((row) => row.bridge).filter((v): v is string => v !== null));

  // ① 表 → 源码：每个登记的键必须真的在那一面存在。
  for (const row of SESSION_ELEMENT_VIEW_FIELDS) {
    if (row.engineObserve !== null && !engineObserve.includes(row.engineObserve)) {
      problems.push(`字段合同：${row.field}.engineObserve=${row.engineObserve} 不在 ObserveElement`);
    }
    if (row.engineInspect !== null && !inspectKeys.includes(row.engineInspect)) {
      problems.push(`字段合同：${row.field}.engineInspect=${row.engineInspect} 不在 inspect 元素行`);
    }
    if (row.bridge !== null && !bridgeFields.includes(row.bridge)) {
      problems.push(`字段合同：${row.field}.bridge=${row.bridge} 不在 ElementView`);
    }
  }
  // ② 源码 → 表：三面里的每个键都必须在表里有行（任一方向漏登记 = 红）。
  for (const name of engineObserve) {
    if (!engineObserveInTable.has(name)) problems.push(`字段合同：ObserveElement.${name} 未登记进 SESSION_ELEMENT_VIEW_FIELDS`);
  }
  for (const name of inspectKeys) {
    if (!engineInspectInTable.has(name)) problems.push(`字段合同：inspect 元素行 ${name} 未登记进 SESSION_ELEMENT_VIEW_FIELDS`);
  }
  for (const name of bridgeFields) {
    if (!bridgeInTable.has(name)) problems.push(`字段合同：ElementView.${name} 未登记进 SESSION_ELEMENT_VIEW_FIELDS`);
  }

  // ③ 核心不变量：地址只来自 hint_candidates（全表 address:true 有且只有它）。
  const addressFields = SESSION_ELEMENT_VIEW_FIELDS.filter((row) => row.address).map((row) => row.field);
  if (addressFields.length !== 1 || addressFields[0] !== "hint_candidates") {
    problems.push(`字段合同：address:true 必须恰好是 hint_candidates（实际 ${JSON.stringify(addressFields)}）——地址只来自自证 hint 候选`);
  }

  // ③b. `shape_problem.kind` 闭集必须与引擎侧 union 一致（新增类别忘了同步表 = 桥面静默丢诊断）。
  const declaredKinds = SESSION_EVIDENCE_CAP_TABLE.miss.shapeProblemKinds;
  const hintSrc = fs.readFileSync(path.join(REPO, "src/engine/hint.ts"), "utf-8");
  const unionBlock = hintSrc.split("export type HintShapeProblemKind")[1]?.split(";")[0] ?? "";
  for (const k of declaredKinds) {
    if (!unionBlock.includes(`"${k}"`)) problems.push(`证据块 miss.shapeProblemKinds 含 ${JSON.stringify(k)}，但 HintShapeProblemKind union 里没有`);
  }
  for (const m of unionBlock.matchAll(/"([a-z-]+)"/g)) {
    if (!(declaredKinds as readonly string[]).includes(m[1]!)) {
      problems.push(`HintShapeProblemKind 有 ${JSON.stringify(m[1])}，但 miss.shapeProblemKinds 未登记（桥面会丢掉该类别）`);
    }
  }

  // ④ 出现面自洽：只有一面产出的键不能声称另一面有；桥侧派生位（截断标记等）要显式登记。
  for (const row of SESSION_ELEMENT_VIEW_FIELDS) {
    const only = row.engineOnly ?? [];
    const derived = row.derived ?? [];
    const bridgedObserve = (row.engineObserve !== null && !only.includes("observe")) || derived.includes("observe");
    const bridgedInspect = (row.engineInspect !== null && !only.includes("inspect")) || derived.includes("inspect");
    const expected = bridgedObserve && bridgedInspect ? "both" : bridgedObserve ? "observe" : bridgedInspect ? "inspect" : null;
    if (expected === null) {
      problems.push(`字段合同：${row.field} 在两面桥输出里都不会出现（登记它没有意义）`);
    } else if (row.faces !== expected) {
      problems.push(`字段合同：${row.field} 的 faces=${row.faces}，按键名与派生位推导应为 ${expected}`);
    }
    for (const face of [row.faces, ...derived]) {
      if (!(SESSION_ELEMENT_VIEW_FACES as readonly string[]).includes(face)) {
        problems.push(`字段合同：${row.field} 的出现面 ${face} 不在闭集`);
      }
    }
  }

  // ⑤ 桥投影赋值点：每个引擎键都要么被桥读、要么在表里显式登记为「引擎有桥不给」。
  for (const row of SESSION_ELEMENT_VIEW_FIELDS) {
    const only = row.engineOnly ?? [];
    for (const [face, key] of [["observe", row.engineObserve], ["inspect", row.engineInspect]] as const) {
      if (key === null) continue;
      const readByBridge = projection.includes(`raw['${key}']`);
      if (only.includes(face) && readByBridge) {
        problems.push(`字段合同：${row.field} 登记了 engineOnly:${face}（引擎有桥不给），但桥投影确实读了 raw['${key}']`);
      }
      if (!only.includes(face) && !readByBridge) {
        problems.push(`字段合同：${row.field} 在 ${face} 面有引擎键 ${key}，但桥投影没有读它（要么接线，要么登记 engineOnly:${face}）`);
      }
    }
    if (row.bridge !== null && !new RegExp(`(?:^|[{,]\\s*)${row.field}\\s*[:,}]`, "m").test(projection)) {
      problems.push(`字段合同：${row.field} 在 ElementView 合同里，但 projectElementView 没有赋值点（字段名出现性检查）`);
    }
  }

  // ⑥ caps 必须指向真实上限键，且每个上限键至少被一处引用（不留死引用；行数上限键除外）。
  const limitKeys = Object.keys(SESSION_ELEMENT_VIEW_LIMITS);
  const usedCaps = new Set(SESSION_ELEMENT_VIEW_FIELDS.flatMap((row) => [...(row.caps ?? [])]));
  for (const cap of usedCaps) {
    if (!limitKeys.includes(cap)) problems.push(`字段合同：caps 引用了不存在的上限键 ${cap}`);
  }
  for (const key of limitKeys) {
    if (!usedCaps.has(key) && key !== "elementDefaultMax" && key !== "elementMax") {
      problems.push(`字段合同：上限键 ${key} 没有被任何字段行引用（行数上限键除外）`);
    }
  }

  // ⑦ 文档表 = 本表的渲染，不许手写漂移：§3.2 的行集合与地址标记必须逐行一致。
  const section = read(AGENT_INTERFACE_PATH).split("### 3.2 观察面元素投影合同")[1]?.split("\n### ")[0] ?? "";
  if (section === "") problems.push("字段合同：docs/AGENT_INTERFACE.md §3.2 锚点丢失（文档表断言失去锚点）");
  else {
    const rows = new Map([...section.matchAll(/^\| `([a-z_]+)` \|([^\n]*)$/gm)].map((m) => [m[1]!, m[2]!]));
    for (const row of SESSION_ELEMENT_VIEW_FIELDS) {
      const cells = rows.get(row.field);
      if (cells === undefined) { problems.push(`字段合同：§3.2 表缺 ${row.field} 行`); continue; }
      if ((cells.split("|")[3] ?? "").includes("✅") !== row.address) {
        problems.push(`字段合同：§3.2 表 ${row.field} 的「可作地址」标记与表不一致`);
      }
    }
    for (const name of rows.keys()) {
      if (!SESSION_ELEMENT_VIEW_FIELDS.some((r) => r.field === name)) problems.push(`字段合同：§3.2 表多出未登记字段 ${name}`);
    }
  }
  return problems;
}

/** handoff 三层 cap 表的桥侧投影：只取有 `bridgeKey` 的行（桥透出条目的桥列为准）。 */
function handoffCapsSource(): string {
  const rows = SESSION_HANDOFF_CAP_TABLE.filter((row) => "bridgeKey" in row);
  const entries: Entries = rows.map((row) => {
    const key = (row as { bridgeKey: string }).bridgeKey;
    return [key, (row as { bridge: number }).bridge] as const;
  });
  return objectSource(
    "BRIDGE_HANDOFF_CAPS",
    "交接块桥面 cap（`bridge` 列；字段×各层全表见 src/support/session-contract.ts 的 SESSION_HANDOFF_CAP_TABLE）。",
    entries,
  );
}

/** 证据块白名单与 cap 的桥侧投影（每个投影一块）。 */
function evidenceCapsSource(): string {
  const blocks: string[] = [];
  for (const [name, block] of Object.entries(SESSION_EVIDENCE_CAP_TABLE)) {
    const table = block as Record<string, unknown>;
    const fields = table["fields"] as readonly string[];
    const tupleName = `BRIDGE_EVIDENCE_${name.toUpperCase()}_FIELDS`;
    blocks.push(tupleSource(tupleName, fields, `${name} 证据块白名单（引擎给了才出现）。`));
    const caps: Entries = Object.entries(table)
      .filter(([key, value]) => key !== "fields" && key !== "bridgeKey" && key !== "note" && typeof value === "number")
      .map(([key, value]) => [key, value as number] as const);
    // 闭集列（字符串数组，如 shape_problem.kind）：投影成 tuple，桥按它过滤——引擎新增
    // 类别必须同步契约表，否则桥面会静默丢掉该类别（诊断变哑）。
    for (const [key, value] of Object.entries(table)) {
      if (!Array.isArray(value)) continue;
      if (key === "fields" || key === "strategies" || key === "probes") continue;  // 已由各自的 tuple 覆盖
      blocks.push(tupleSource(
        `BRIDGE_EVIDENCE_${name.toUpperCase()}_${key.toUpperCase()}`,
        value as readonly string[],
        `${name} 证据块 ${key} 的闭集。`,
      ));
    }
    if (caps.length === 0) continue; // 无字符/条数界的块只投影白名单（像素/数值类不受界）
    blocks.push(objectSource(
      `BRIDGE_EVIDENCE_${name.toUpperCase()}_CAPS`,
      `${name} 证据块的字段 cap（白名单见 ${tupleName}）。`,
      caps,
    ));
  }
  return blocks.join("\n");
}

/** ElementView 常量生成物文本（独立文件；桥 `element-view.ts` 从这里读值）。 */
function renderElementViewConstants(): string {
  const lines: string[] = [
    "/**",
    " * 生成物（勿手改）：tools/session-contract-gen.ts 从 src/support/session-contract.ts 的",
    " * SESSION_ELEMENT_VIEW_LIMITS 与 SESSION_ELEMENT_VIEW_FIELDS 生成（check in）。",
    " * 重新生成 / 校验：session-contract-gen --write | --check。",
    " * 桥包 tsconfig（rootDir=src）不能 import 仓库 src，故上限与字段合同以常量投影到这里。",
    " */",
    "",
  ];
  for (const [key, spec] of Object.entries(SESSION_ELEMENT_VIEW_LIMITS)) {
    const { value, note } = spec as { value: number; note: string };
    lines.push(`/** ${note} */`);
    lines.push(`export const ${key} = ${value};`);
    lines.push("");
  }
  lines.push(...elementViewFieldsSource());
  return lines.join("\n");
}

/**
 * 字段合同投影：桥侧只需要「字段名 + 出现面 + 能否作地址 + cap 键」这四件事实。
 * 语义/差异说明留在仓库表里（`src/support/session-contract.ts`），桥侧不重复一份散文——
 * 散文一进生成物就会和权威表说法对不上。
 */
function elementViewFieldsSource(): string[] {
  const lines: string[] = [
    "/* ----------------------------------------------------- 字段合同（生成） */",
    "",
    "/**",
    " * 元素行字段的出现面闭集（与仓库表 `SESSION_ELEMENT_VIEW_FIELDS.faces` 同值域）。",
    " * `both` = inspect 与 session `observe` 两面都带；另两值表示只有该面带。",
    " */",
    `export const ELEMENT_VIEW_FACES = [${SESSION_ELEMENT_VIEW_FACES.map((f) => JSON.stringify(f)).join(", ")}] as const;`,
    "export type ElementViewFace = (typeof ELEMENT_VIEW_FACES)[number];",
    "",
    "/** 一个元素行字段的桥侧合同事实（键名以桥面为准）。 */",
    "export interface ElementViewFieldSpec {",
    "  field: string;",
    "  faces: ElementViewFace;",
    "  /** 能否直接作为 act/read 的动作地址（全表有且只有 `hint_candidates`）。 */",
    "  address: boolean;",
    "  /** 关联的上限键（`null` = 无字符/条数界）。 */",
    "  caps: readonly string[] | null;",
    "}",
    "",
    "/**",
    " * 元素行字段合同（唯一出处 = src/support/session-contract.ts 的 SESSION_ELEMENT_VIEW_FIELDS）。",
    " *",
    " * **地址只来自 `hint_candidates`**：`address` 字段在整张表里恰好一条为 `true`，生成器断言。",
    " * `ref` 是展示/对账锚，`structure_path` 是诊断证据，`label`/`bbox`/`class_names` 是人读信息——",
    " * 它们都不可当 target；act/read/extract 的 target 只认 hint 字符串或 CSS。",
    " */",
    "export const ELEMENT_VIEW_FIELDS: readonly ElementViewFieldSpec[] = [",
  ];
  for (const row of SESSION_ELEMENT_VIEW_FIELDS) {
    const caps = row.caps === null ? "null" : `[${row.caps.map((c) => JSON.stringify(c)).join(", ")}]`;
    lines.push(`  { field: ${JSON.stringify(row.field)}, faces: ${JSON.stringify(row.faces)}, address: ${row.address ? "true" : "false"}, caps: ${caps} },`);
  }
  lines.push("];");
  lines.push("");
  return lines;
}

/* ------------------------------------------------------------- 会话协议规格投影 */

/**
 * 54 参工具 schema 的冻结快照自证（committed 文件，--check 与 --write 都先比）：
 * 快照是 1a 前 HEAD 基线 54 参键集的冻结值；本轮仅 `answer` / `idle_timeout_ms` 两条描述
 * 随 07 语义统一更新（键集不变），来源与差异见 ticket 03/07 与 ADR §6。这里把比较纳入
 * 生成器自检，不只靠 bridge:test；任何后续描述/形状变化都须评审后显式更新快照。
 */
function checkToolParameterSnapshot(): string[] {
  const problems: string[] = [];
  if (!fs.existsSync(TOOL_PARAMETER_SNAPSHOT_PATH)) {
    return [`54 参快照缺失：${path.relative(REPO, TOOL_PARAMETER_SNAPSHOT_PATH)}`];
  }
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(fs.readFileSync(TOOL_PARAMETER_SNAPSHOT_PATH, "utf8"));
  } catch (error) {
    return [`54 参快照不是合法 JSON：${error instanceof Error ? error.message : String(error)}`];
  }
  if (JSON.stringify(snapshot) !== JSON.stringify(SESSION_TOOL_PARAMETERS)) {
    const snapRecord = typeof snapshot === "object" && snapshot !== null && !Array.isArray(snapshot)
      ? snapshot as Record<string, unknown> : {};
    const expected = SESSION_TOOL_PARAMETERS as unknown as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(snapRecord), ...Object.keys(expected)])];
    const changed = keys.filter((key) => JSON.stringify(snapRecord[key]) !== JSON.stringify(expected[key]));
    problems.push(`54 参工具快照与规格不一致（差异键：${changed.join(", ") || "?"}）——schema 变化须评审后显式更新 ${path.relative(REPO, TOOL_PARAMETER_SNAPSHOT_PATH)}`);
  }
  return problems;
}

function checkSessionProtocol(): string[] {
  const problems: string[] = [];
  // 同层零依赖源内联自检：model → core 白名单相对 import、两源语法/零外部依赖、内联产物无 import。
  problems.push(...readInterpreterInlined(REPO).problems);
  if (!sameArray(SESSION_PROTOCOL.engineRequestTypes, SESSION_ENGINE_REQUEST_TYPES)) {
    problems.push("SESSION_PROTOCOL.engineRequestTypes ≠ SESSION_ENGINE_REQUEST_TYPES");
  }
  if (!sameArray(SESSION_PROTOCOL.bridgeOps, SESSION_BRIDGE_OPS)) {
    problems.push("SESSION_PROTOCOL.bridgeOps ≠ SESSION_BRIDGE_OPS");
  }
  const expectedTypes = opEngineTypes();
  for (const [op, type] of expectedTypes) {
    if (SESSION_PROTOCOL.bridgeOpEngineType[op] !== type) {
      problems.push(`SESSION_PROTOCOL.bridgeOpEngineType.${op} ≠ ${type}`);
    }
  }
  // 桥 handle 的「会话查找先于字段错」按 error.field 是否以引擎规范 op 名为前缀判定（open/list 除外）。
  // 对所有桥 op（含 deferred/ignore，不只 reject）断言：有 fieldPrefix 则等于 bridge canonical op 名，
  // 且显式 errorField 都落在该前缀下；无 fieldPrefix 仅允许无字段规则且非 reject（list/close）。
  // 这样未来 errorField 显式改名或 fieldPrefix 漂移会在 --check 判红，不会静默跳过会话查找顺序。
  for (const [op, spec] of Object.entries(SESSION_PROTOCOL.bridgeRequests)) {
    const canonical = SESSION_PROTOCOL.bridgeOpEngineType[op] ?? op;
    if (spec.fieldPrefix === undefined) {
      if (spec.rules.length > 0 || spec.unknown === "reject") {
        problems.push(`bridge ${op}: 无 fieldPrefix 却声明了字段/未知键拒绝规则（会话查找先于字段错的前缀契约）`);
      }
      continue;
    }
    if (spec.fieldPrefix !== canonical) {
      problems.push(`bridge ${op}: fieldPrefix ${JSON.stringify(spec.fieldPrefix)} ≠ canonicalOp ${JSON.stringify(canonical)}（会话查找先于字段错的前缀契约）`);
    }
    for (const rule of spec.rules) {
      if (rule.errorField !== undefined && !rule.errorField.startsWith(`${canonical}.`)) {
        problems.push(`bridge ${op}: 显式 errorField ${JSON.stringify(rule.errorField)} 不以 ${canonical}. 开头（会话查找先于字段错的前缀契约）`);
      }
    }
  }
  for (const op of Object.keys(SESSION_PROTOCOL.engineRequests)) {
    if (!(SESSION_ENGINE_REQUEST_TYPES as readonly string[]).includes(op)) {
      problems.push(`SESSION_PROTOCOL.engineRequests 含未知 op ${JSON.stringify(op)}`);
    }
  }
  for (const op of Object.keys(SESSION_PROTOCOL.bridgeRequests)) {
    if (!(SESSION_BRIDGE_OPS as readonly string[]).includes(op)) {
      problems.push(`SESSION_PROTOCOL.bridgeRequests 含未知 op ${JSON.stringify(op)}`);
    }
  }
  const ids = new Set<string>();
  for (const vector of SESSION_PROTOCOL_VECTORS) {
    if (ids.has(vector.id)) problems.push(`SESSION_PROTOCOL_VECTORS 重复 id ${JSON.stringify(vector.id)}`);
    ids.add(vector.id);
    if (!["engine", "bridge", "cli"].includes(vector.face)) {
      problems.push(`SESSION_PROTOCOL_VECTORS ${vector.id} face 非法 ${JSON.stringify(vector.face)}`);
    }
    if (vector.expect === undefined) problems.push(`SESSION_PROTOCOL_VECTORS ${vector.id} 缺 expect`);
  }
  for (const face of ["engine", "bridge", "cli"] as const) {
    if (!SESSION_PROTOCOL_VECTORS.some((v) => v.face === face)) {
      problems.push(`SESSION_PROTOCOL_VECTORS 缺 ${face} 面子向量`);
    }
  }
  if (SESSION_TOOL_PARAMETER_KEYS.length !== 54) {
    problems.push(`SESSION_TOOL_PARAMETERS 键数应为 54（当前 ${SESSION_TOOL_PARAMETER_KEYS.length}）`);
  }
  if (new Set(SESSION_TOOL_PARAMETER_KEYS).size !== SESSION_TOOL_PARAMETER_KEYS.length) {
    problems.push("SESSION_TOOL_PARAMETERS 存在重复键");
  }
  const opParam = SESSION_TOOL_PARAMETERS.op;
  if (!sameArray(opParam.enum, SESSION_BRIDGE_OPS)) {
    problems.push("SESSION_TOOL_PARAMETERS.op.enum ≠ SESSION_BRIDGE_OPS");
  }
  if (SESSION_OBSERVE_LIMITS.engineDefaultMax !== ENGINE_OBSERVE_DEFAULT_MAX) {
    problems.push(`SESSION_OBSERVE_LIMITS.engineDefaultMax ≠ OBSERVE_DEFAULT_MAX (${ENGINE_OBSERVE_DEFAULT_MAX})`);
  }
  if (SESSION_OBSERVE_LIMITS.hardMax !== ENGINE_OBSERVE_HARD_MAX) {
    problems.push(`SESSION_OBSERVE_LIMITS.hardMax ≠ OBSERVE_HARD_MAX (${ENGINE_OBSERVE_HARD_MAX})`);
  }
  if (SESSION_OBSERVE_LIMITS.bridgeDefaultMax !== SESSION_ELEMENT_VIEW_LIMITS.elementDefaultMax.value) {
    problems.push(`SESSION_OBSERVE_LIMITS.bridgeDefaultMax ≠ SESSION_ELEMENT_VIEW_LIMITS.elementDefaultMax`);
  }
  // faceDefaults 自检：登记项必须匹配两面规则 default；共同字段缺省不同必须登记；禁止静默两面差异。
  // 唯一例外 observe.max（桥 60 / 引擎 120，回执体积实验证成前）必须显式登记。
  const bridgeOpOf = (engineOp: string): string | undefined =>
    SESSION_BRIDGE_OPS.find((op) => SESSION_PROTOCOL.bridgeOpEngineType[op] === engineOp);
  const ruleDefault = (face: "engine" | "bridge", engineOp: string, field: string): unknown => {
    const spec = face === "engine"
      ? SESSION_PROTOCOL.engineRequests[engineOp]
      : SESSION_PROTOCOL.bridgeRequests[bridgeOpOf(engineOp) ?? ""];
    return spec?.rules.find((rule) => rule.field === field && rule.default !== undefined)?.default;
  };
  const declaredFaceDefaults = new Set<string>();
  for (const entry of SESSION_PROTOCOL.faceDefaults ?? []) {
    const key = `${entry.op}.${entry.field}`;
    declaredFaceDefaults.add(key);
    const engineDefault = ruleDefault("engine", entry.op, entry.field);
    const bridgeDefault = ruleDefault("bridge", entry.op, entry.field);
    if (!Object.is(engineDefault, entry.engine) || !Object.is(bridgeDefault, entry.bridge)) {
      problems.push(`faceDefaults ${key} 与规则 default 不一致（声明 ${JSON.stringify(entry.engine)}/${JSON.stringify(entry.bridge)}，规则 ${JSON.stringify(engineDefault)}/${JSON.stringify(bridgeDefault)}）`);
    }
  }
  for (const [engineOp, engineSpec] of Object.entries(SESSION_PROTOCOL.engineRequests)) {
    const bridgeOp = bridgeOpOf(engineOp);
    if (bridgeOp === undefined) continue;
    const bridgeSpec = SESSION_PROTOCOL.bridgeRequests[bridgeOp];
    const sharedFields = new Set<string>();
    for (const rule of engineSpec.rules) {
      if (rule.default !== undefined && bridgeSpec?.rules.some((b) => b.field === rule.field && b.default !== undefined)) {
        sharedFields.add(rule.field);
      }
    }
    for (const field of sharedFields) {
      const engineDefault = ruleDefault("engine", engineOp, field);
      const bridgeDefault = ruleDefault("bridge", engineOp, field);
      if (Object.is(engineDefault, bridgeDefault)) continue;
      const key = `${engineOp}.${field}`;
      if (!declaredFaceDefaults.has(key)) {
        problems.push(`两面缺省不同但未在 faceDefaults 登记：${key}（engine=${JSON.stringify(engineDefault)} bridge=${JSON.stringify(bridgeDefault)}）`);
      }
    }
  }
  if (SESSION_SNAPSHOT_LIMITS.engineScreenshotDefault !== true || SESSION_SNAPSHOT_LIMITS.bridgeScreenshotDefault !== true) {
    problems.push("SESSION_SNAPSHOT_LIMITS 两面 screenshot 缺省必须均为 true（!== false 即截图）");
  }
  // 引擎委托的 signal 非对象问题（validateSignalSpec → signalProblemText）与桥面共享规则
  // 必须逐字节一致：漂移即打断生成，而不是等运行时两面各说各话。
  const signalObjectReason = signalProblemText(["signal: signal must be an object"], "json");
  const expectedSignalObject = {
    ok: false,
    error: {
      code: "config_error",
      reason: signalObjectReason,
      field: "signal.signal",
      details: { problems: ["signal: signal must be an object"] },
    },
  };
  if (JSON.stringify(readBridgeCall({ op: "signal", session_id: "s1" })) !== JSON.stringify(expectedSignalObject)) {
    problems.push("桥 signal 非对象错误与引擎 signalProblemText 不一致（SIGNAL_OBJECT_REASON 漂移）");
  }
  const expectedWaitFor = { ok: false, error: { ...expectedSignalObject.error, field: "waitFor.signal" } };
  if (JSON.stringify(readBridgeCall({ op: "wait_for", session_id: "s1" })) !== JSON.stringify(expectedWaitFor)) {
    problems.push("桥 wait_for 非对象错误与引擎 signalProblemText 不一致");
  }
  // 未知键逐 op 灰度策略自检（1c）：所有 op 必须显式声明 reject/ignore/deferred；
  // 首轮 reject 仅限 explore + 整个 drive 族 + act.post（act 顶层暂缓，post 闭集由 actPostRule 拒）；
  // open 经证实可全量透传驱动字段，登记 ignore；其余一律 deferred。
  // ignore 与 deferred 在解释器里运行时完全等价（deferred 仅作首轮灰度审计元数据）；这里只校验
  // 名单/面事实与 reason 字节，不赋予 deferred 另一套行为。
  const firstRoundEngineReject = ["explore", "drive", "driveCommand", "driveStatus", "driveClose"];
  const firstRoundBridgeReject = ["explore", "drive", "drive_command", "drive_status", "drive_close"];
  const expectIgnoreEngine = ["open"];
  const unknownModes = new Set(["reject", "ignore", "deferred"]);
  for (const [engineOp, engineSpec] of Object.entries(SESSION_PROTOCOL.engineRequests)) {
    const bridgeOp = bridgeOpOf(engineOp);
    if (engineSpec.unknown === undefined || !unknownModes.has(engineSpec.unknown)) {
      problems.push(`未知键策略缺失/非法：engine ${engineOp} unknown=${JSON.stringify(engineSpec.unknown)}`);
    }
    const wantReject = firstRoundEngineReject.includes(engineOp);
    if (wantReject && engineSpec.unknown !== "reject") problems.push(`1c 首轮 op ${engineOp} 必须 unknown:"reject"（当前 ${JSON.stringify(engineSpec.unknown)}）`);
    if (!wantReject && engineSpec.unknown === "reject") problems.push(`1c 首轮外 op ${engineOp} 不得 reject（当前 reject；其余应 deferred/ignore）`);
    if (expectIgnoreEngine.includes(engineOp) && engineSpec.unknown !== "ignore") problems.push(`已登记 ignore 的 op ${engineOp} 必须 unknown:"ignore"`);
    if (!expectIgnoreEngine.includes(engineOp) && engineSpec.unknown === "ignore") problems.push(`未经登记 ignore 的 op ${engineOp}（当前 ignore）`);
    if (engineSpec.unknown === "reject") {
      const policy = engineSpec.unknownKeys;
      const derived = ["type", "id", ...new Set(engineSpec.rules.map((r) => r.field))];
      if (policy === undefined) {
        problems.push(`未知键 reject 缺 unknownKeys：engine ${engineOp}`);
      } else {
        if (!sameArray(policy.allow, derived)) problems.push(`engine ${engineOp} unknownKeys.allow ≠ 该面可用名（${JSON.stringify(policy.allow)} vs ${JSON.stringify(derived)}）`);
        if (!sameArray(policy.allowed ?? [], derived)) problems.push(`engine ${engineOp} unknownKeys.allowed ≠ 该面可用名（${JSON.stringify(policy.allowed)} vs ${JSON.stringify(derived)}）`);
        if (policy.reason.trim() === "") problems.push(`engine ${engineOp} unknownKeys.reason 为空`);
        if (bridgeOp !== undefined) {
          const bridgeSpec = SESSION_PROTOCOL.bridgeRequests[bridgeOp];
          if (bridgeSpec?.unknown !== "reject") problems.push(`桥映射 op ${bridgeOp} 必须随 engine ${engineOp} 同步 reject`);
          const bridgePolicy = bridgeSpec?.unknownKeys;
          const bridgeDerived = ["op", "session_id", ...new Set((bridgeSpec?.rules ?? []).map((r) => r.raw ?? r.field))];
          if (bridgePolicy === undefined) {
            problems.push(`未知键 reject 缺 unknownKeys：bridge ${bridgeOp}`);
          } else {
            if (!sameArray(bridgePolicy.allow, bridgeDerived)) problems.push(`bridge ${bridgeOp} unknownKeys.allow ≠ 该面可用名（${JSON.stringify(bridgePolicy.allow)} vs ${JSON.stringify(bridgeDerived)}）`);
            if (!sameArray(bridgePolicy.allowed ?? [], bridgeDerived)) problems.push(`bridge ${bridgeOp} unknownKeys.allowed ≠ 该面可用名（${JSON.stringify(bridgePolicy.allowed)} vs ${JSON.stringify(bridgeDerived)}）`);
            if (bridgePolicy.reason !== policy.reason) problems.push(`未知键 reason 两面不同：engine ${engineOp} ≠ bridge ${bridgeOp}`);
            if ((bridgeSpec?.fieldPrefix ?? bridgeOp) !== (engineSpec.fieldPrefix ?? engineOp)) {
              problems.push(`未知键 field 前缀两面不同：engine ${engineOp} vs bridge ${bridgeOp}`);
            }
          }
        }
      }
    } else if (engineSpec.unknownKeys !== undefined) {
      problems.push(`非 reject op ${engineOp} 不应携带 unknownKeys`);
    }
  }
  for (const [bridgeOp, bridgeSpec] of Object.entries(SESSION_PROTOCOL.bridgeRequests)) {
    if (bridgeSpec.unknown === undefined || !unknownModes.has(bridgeSpec.unknown)) {
      problems.push(`未知键策略缺失/非法：bridge ${bridgeOp} unknown=${JSON.stringify(bridgeSpec.unknown)}`);
    }
    if (bridgeSpec.unknown === "reject" && bridgeSpec.unknownKeys === undefined) {
      problems.push(`未知键 reject 缺 unknownKeys：bridge ${bridgeOp}`);
    }
    if (bridgeSpec.unknown === "reject" && !firstRoundBridgeReject.includes(bridgeOp)) {
      problems.push(`1c 首轮外桥 op ${bridgeOp} 不得 reject（应 deferred/ignore）`);
    }
    if (bridgeSpec.unknown === "ignore" && bridgeOp !== "open") {
      problems.push(`未经登记 ignore 的桥 op ${bridgeOp}（当前 ignore）`);
    }
    if (bridgeSpec.unknown !== "reject" && bridgeSpec.unknownKeys !== undefined) {
      problems.push(`非 reject op bridge ${bridgeOp} 不应携带 unknownKeys`);
    }
  }
  for (const engineOp of expectIgnoreEngine) {
    const bridgeOp = bridgeOpOf(engineOp);
    if (bridgeOp !== undefined && SESSION_PROTOCOL.bridgeRequests[bridgeOp]?.unknown !== "ignore") {
      problems.push(`已登记 ignore 的桥 op ${bridgeOp} 必须 unknown:"ignore"`);
    }
  }
  if (SESSION_PROTOCOL.engineRequests["act"]?.unknown !== "deferred" || SESSION_PROTOCOL.bridgeRequests["act"]?.unknown !== "deferred") {
    problems.push("act 顶层未知键应暂缓（deferred），仅 act.post 闭集 reject");
  }
  const enginePostRule = SESSION_PROTOCOL.engineRequests["act"]?.rules.find((r) => r.field === "post");
  if (enginePostRule?.closedKeys === undefined || enginePostRule.unknownKeyFirst !== true
    || !sameArray(enginePostRule.closedKeys, ["read", "extract"])) {
    problems.push("act.post 未知键闭集丢失（engine act.post 应 closedKeys read|extract + unknownKeyFirst）");
  }
  return problems;
}

function renderSessionProtocolGenerated(): string {
  const inlined = readInterpreterInlined(REPO);
  if (inlined.problems.length > 0) {
    throw new Error(`解释器零依赖源内联自检失败：\n${inlined.problems.join("\n")}`);
  }
  const source = inlined.source;
  const specJson = JSON.stringify(SESSION_PROTOCOL);
  const vectorsJson = JSON.stringify(SESSION_PROTOCOL_VECTORS);
  const digest = createHash("sha256")
    .update(source)
    .update("\n")
    .update(specJson)
    .update("\n")
    .update(vectorsJson)
    .digest("hex");
  const parts: string[] = [];
  parts.push(
    "/**\n"
    + " * 生成物（勿手改）：由 tools/session-contract-gen.ts 从下面的源逐字投影。\n"
    + " * 重新生成：npm run session-contract:gen；校验：npm run session-contract:check。\n"
    + " *\n"
    + " * 源：src/support/session-protocol-interpreter-model.ts → session-protocol-interpreter.ts\n"
    + " * （同层零依赖解释器，按 model→core 内联为单文件逐字嵌入；仅允许白名单相对 import）+\n"
    + " * src/support/session-protocol.ts 及 act/drive/start-rules 族（规格）+\n"
    + " * src/support/session-protocol-vectors.ts 及 vectors-* 族（共享向量，按 op 族/批次汇总）。\n"
    + " * 桥包自带 tsconfig（rootDir=src）不能 import 仓库 src，所以只发布桥面 port 与数据；\n"
    + " * 解释器运行期入口是 PROTOCOL_INTERPRETER（源里本就导出）；不发布引擎面 readEngine* 入口。\n"
    + " */\n",
  );
  parts.push(source);
  parts.push(`export const BRIDGE_SESSION_PROTOCOL_DIGEST = ${JSON.stringify(digest)};\n`);
  parts.push(`export const BRIDGE_SESSION_PROTOCOL_SPEC: unknown = ${specJson};\n`);
  parts.push(`export const BRIDGE_SESSION_PROTOCOL_VECTORS: readonly unknown[] = ${vectorsJson};\n`);
  parts.push(`export const BRIDGE_SESSION_TOOL_PARAMETERS = ${JSON.stringify(SESSION_TOOL_PARAMETERS)} as const;\n`);
  parts.push("export type BridgeCall = InterpretedRequest;\n");
  parts.push("export type BridgeProtocolError = ProtocolError;\n");
  parts.push(
    "export function readBridgeCall(\n"
    + "  raw: unknown,\n"
    + "  ctx?: ProtocolContext,\n"
    + "): ProtocolRead<BridgeCall> {\n"
    + "  return PROTOCOL_INTERPRETER.interpretRequest(\n"
    + "    BRIDGE_SESSION_PROTOCOL_SPEC as ProtocolSpec, \"bridge\", raw, ctx,\n"
    + "  );\n"
    + "}\n",
  );
  return parts.join("");
}

/**
 * 批 2 投影生成物：handoff / after 的声明式规格 + 共用 projector（两个零依赖源逐字嵌入）。
 * 源顺序 = handoff 模块在前、after 模块在后；两者的 helper 已分别前缀（after*）避免重名。
 */
function renderSessionProjectionGenerated(): string {
  const handoffSource = fs.readFileSync(PROJECTION_SRC_PATH, "utf8");
  const afterSource = fs.readFileSync(PROJECTION_AFTER_SRC_PATH, "utf8");
  const spec = { handoff: SESSION_HANDOFF_PROJECTION_SPEC, after: SESSION_AFTER_PROJECTION_SPEC };
  const specJson = JSON.stringify(spec);
  const digest = createHash("sha256")
    .update(handoffSource).update("\n").update(afterSource).update("\n").update(specJson).digest("hex");
  return "/**\n"
    + " * 生成物（勿手改）：由 tools/session-contract-gen.ts 从下面的源逐字投影。\n"
    + " * 重新生成：npm run session-contract:gen；校验：npm run session-contract:check。\n"
    + " *\n"
    + " * 源：src/support/session-projection.ts（handoff 规格 + projector，零依赖，逐字嵌入）+\n"
    + " * src/support/session-projection-after.ts（after 规格 + projector，零依赖，逐字嵌入）。\n"
    + " * 桥包自带 tsconfig（rootDir=src）不能 import 仓库 src，故规格/三层 cap 与 projector 投影到这里；\n"
    + " * 引擎面与桥面共用同一份 projector 实现。\n"
    + " */\n"
    + handoffSource + "\n" + afterSource + "\n"
    + `export const BRIDGE_SESSION_PROJECTION_DIGEST = ${JSON.stringify(digest)};\n`
    + `export const BRIDGE_SESSION_PROJECTION_SPEC: unknown = ${specJson};\n`;
}

/**
 * 批 2 投影规格自检：源零依赖（可逐字嵌入）+ 规则/排序/三层 cap 引用一致 + 行为断言
 * （桥面 handoff 满载覆盖与 bridge 列 cap、after 桥/引擎两面的键序/有界/裁剪）。
 * 源码文本扫描（checkHandoffProjection / EVIDENCE_PROJECTIONS.after）已删除；行为断言保留。
 */
function checkProjectionSpec(): string[] {
  const problems: string[] = [];
  for (const [label, file] of [["session-projection.ts", PROJECTION_SRC_PATH], ["session-projection-after.ts", PROJECTION_AFTER_SRC_PATH]] as const) {
    problems.push(...zeroDepSourceProblems(fs.readFileSync(file, "utf8"), label));
  }
  const handoffSpec = SESSION_HANDOFF_PROJECTION_SPEC;
  const afterSpec = SESSION_AFTER_PROJECTION_SPEC;
  const ruleIds = new Set<string>(handoffSpec.rules.map((r) => r.id));
  if (ruleIds.size !== handoffSpec.rules.length) problems.push("projection handoff: rule id 重复");
  for (const [face, order] of [["engine", handoffSpec.engineOrder], ["bridge", handoffSpec.bridgeOrder]] as const) {
    if (new Set(order).size !== order.length) problems.push(`projection handoff ${face}: order 有重复 id`);
    for (const id of order) if (!ruleIds.has(id)) problems.push(`projection handoff ${face}: order 引用未定义 rule ${id}`);
    for (const id of ruleIds) if (!order.includes(id)) problems.push(`projection handoff ${face}: rule ${id} 未进 order（该面永不投影）`);
  }
  const rows = new Set<string>(handoffSpec.rows.map((r) => r.field));
  for (const rule of handoffSpec.rules) {
    const refs = [rule.capRow, ...Object.values(rule.capRows ?? {})].filter((v): v is string => typeof v === "string");
    for (const ref of refs) if (!rows.has(ref)) problems.push(`projection handoff: rule ${rule.id} 引用未知 cap 行 ${ref}`);
  }
  const abstain = capRow("abstain_reason");
  // 单源：projection 导出 ABSTAIN_REASON_MAX_CHARS，session-contract 仅 re-export 为 PILOT_ABSTAIN_REASON_MAX_CHARS；
  // 这里只断言行 cap / 闭集最长都等于该唯一值，不再维护第二处字面量对账。
  if (abstain === undefined || abstain.producer !== PILOT_ABSTAIN_REASON_MAX_CHARS || abstain.engine !== PILOT_ABSTAIN_REASON_MAX_CHARS) {
    problems.push("projection handoff: abstain_reason 三层 cap 必须等于 PILOT_ABSTAIN_REASON_MAX_CHARS");
  }
  const afterRuleIds = new Set(afterSpec.rules.map((r) => r.id));
  if (afterRuleIds.size !== afterSpec.rules.length) problems.push("projection after: rule id 重复");
  if (new Set(afterSpec.order).size !== afterSpec.order.length) problems.push("projection after: order 有重复 id");
  for (const id of afterSpec.order) if (!afterRuleIds.has(id)) problems.push(`projection after: order 引用未定义 rule ${id}`);
  for (const id of afterRuleIds) if (!afterSpec.order.includes(id)) problems.push(`projection after: rule ${id} 未进 order`);
  if (!sameArray(afterSpec.caps.fields, afterSpec.order)) problems.push("projection after: caps.fields 必须等于 order");
  if (JSON.stringify(afterSpec.caps) !== JSON.stringify(SESSION_EVIDENCE_CAP_TABLE.after)) {
    problems.push("projection after: SESSION_EVIDENCE_CAP_TABLE.after 必须由 after spec 派生（内容漂移）");
  }
  // ---- 行为断言 1：桥面 handoff 满载视图 ↔ 表 exposed 键双向覆盖 + bridge 列 cap ----
  const text = "x".repeat(1200);
  const loaded = {
    stop_code: "low_confidence", step_id: 7, goal_digest: text, why_stuck: { summary: text, evidence: {} },
    what_would_unblock: [text, text, text, text], evidence_refs: { screenshot: text, dom: text, pool_snapshot: text, observe: text },
    url: text, low_confidence_kind: "model-unsure", nav_error: text, off_envelope: text,
    model_abstain: { pool_size: 3, asks: 2 }, top_k: [{ ref: "r".repeat(60), label: text, score: 0.123456 }],
    observation: { pool_size: 3, forbidden: 1, empty_labels: 0 }, expect_url: text,
    needs_value: { target: text, key: text, ref: text }, resume_hint: { hint: text, missed: true },
    frames_excluded: Array.from({ length: 12 }, (_, i) => ({ origin: text, index: i })),
    final_signal: text, signal_source: "predeclared", abstain_reason: "no-valid-target",
    unblock_actions: Array.from({ length: 5 }, () => ({ cmd: text, args: { value: text } })),
    policy_refused: { key: text, requested: text, effective: "denied" },
    precondition_named: { name: text, evidence: text }, stop_reason: text, route_kind: text,
    blocked_before_action: true, wall: { host: text, path: text }, from_url: text,
    resume_actions: [{ args: { hint: text, skip: true } }, { args: { skip: true } }],
    weak_picks: Array.from({ length: 8 }, (_, i) => ({ step: i + 1, target: text, conf: 0.1, picked_by: "model" })),
    ledger: [{ desc: "t", tries: 1, last_outcome: "changed" }], forbidden: ["e1"], pool_window: { cap: 64, pool_size: 3, at_cap: false },
  };
  const bridgeView = projectHandoffShared(loaded, "bridge");
  if (bridgeView === undefined) { problems.push("projection handoff: 桥面满载投影为空"); return problems; }
  const exposed: string[] = [];
  for (const row of handoffSpec.rows) if (typeof row.exposed === "string" && !exposed.includes(row.exposed)) exposed.push(row.exposed);
  for (const key of Object.keys(bridgeView)) if (!exposed.includes(key)) problems.push(`projection handoff: 桥面发 '${key}'，cap 表 exposed 未登记`);
  for (const key of exposed) if (!(key in bridgeView)) problems.push(`projection handoff: 表 exposed '${key}'，桥面满载视图不产它`);
  const arr = (v: unknown): Array<Record<string, unknown>> => Array.isArray(v) ? v as Array<Record<string, unknown>> : [];
  const strLen = (v: unknown): number => typeof v === "string" ? v.length : -1;
  const maxStr = (v: unknown, key?: string): number => Math.max(0, ...arr(v).map((x) => strLen(key === undefined ? x : x[key])));
  const measurements: Array<[string, number]> = [
    ["goal_digest", strLen(bridgeView["goal_digest"])], ["why_stuck.summary", strLen(bridgeView["summary"])],
    ["url", strLen(bridgeView["url"])], ["final_signal", strLen(bridgeView["final_signal"])],
    ["what_would_unblock", arr(bridgeView["what_would_unblock"]).length],
    ["what_would_unblock[]", maxStr(bridgeView["what_would_unblock"])],
    ["evidence_refs[]", maxStr(Object.values(bridgeView["evidence_refs"] ?? {}))],
    ["weak_picks", arr(bridgeView["weak_picks"]).length],
    ["weak_picks[].target", maxStr(bridgeView["weak_picks"], "target")],
    ["weak_picks[].picked_by", maxStr(bridgeView["weak_picks"], "picked_by")],
    ["top_k", arr(bridgeView["top_k"]).length], ["top_k[].ref", maxStr(bridgeView["top_k"], "ref")],
    ["top_k[].label", maxStr(bridgeView["top_k"], "label")],
    ["unblock_actions", arr(bridgeView["unblock_actions"]).length],
    ["unblock_actions[].cmd", maxStr(bridgeView["unblock_actions"], "cmd")],
    ["unblock_actions[].args", Math.max(0, ...arr(bridgeView["unblock_actions"]).map((x) => strLen((x["args"] as Record<string, unknown> | undefined)?.["value"])))],
    ["policy_refused.key", strLen((bridgeView["policy_refused"] as Record<string, unknown> | undefined)?.["key"])],
    ["policy_refused.requested", strLen((bridgeView["policy_refused"] as Record<string, unknown> | undefined)?.["requested"])],
    ["precondition_named.name", strLen((bridgeView["precondition_named"] as Record<string, unknown> | undefined)?.["name"])],
    ["precondition_named.evidence", strLen((bridgeView["precondition_named"] as Record<string, unknown> | undefined)?.["evidence"])],
    ["abstain_reason", strLen(bridgeView["abstain_reason"])],
    ["frames_excluded", arr(bridgeView["frames_excluded"]).length],
    ["frames_excluded[].origin", maxStr(bridgeView["frames_excluded"], "origin")],
    ["wall[].host", strLen((bridgeView["wall"] as Record<string, unknown> | undefined)?.["host"])],
    ["wall[].path", strLen((bridgeView["wall"] as Record<string, unknown> | undefined)?.["path"])],
    ["from_url", strLen(bridgeView["from_url"])], ["stop_reason", strLen(bridgeView["stop_reason"])],
    ["route_kind", strLen(bridgeView["route_kind"])], ["low_confidence_kind", strLen(bridgeView["low_confidence_kind"])],
    ["nav_error", strLen(bridgeView["nav_error"])], ["off_envelope", strLen(bridgeView["off_envelope"])],
    ["expect_url", strLen(bridgeView["expect_url"])], ["needs_value[]", maxStr([bridgeView["needs_value"]], "target")],
    ["resume_hint[].hint", strLen((bridgeView["resume_hint"] as Record<string, unknown> | undefined)?.["hint"])],
    ["resume_actions", arr(bridgeView["resume_actions"]).length],
    ["resume_actions[].args.hint", Math.max(0, ...arr(bridgeView["resume_actions"]).map((x) => strLen((x["args"] as Record<string, unknown> | undefined)?.["hint"])))],
  ];
  for (const [field, actual] of measurements) {
    const row = capRow(field);
    if (row === undefined) { problems.push(`projection handoff: 行为断言引用未知 cap 行 ${field}`); continue; }
    if (row.bridge !== null && actual > row.bridge) problems.push(`projection handoff bridge: ${field} 实测 ${actual} > bridge cap ${row.bridge}`);
  }
  // ---- 行为断言 2：after 两面（键序 = caps.fields、post 开关、行/格/整块/读值 cap） ----
  const readLong = "y".repeat(2500);
  const rawAfter = {
    url: "http://fixture.local/page", counts: { elements: 1, admitted: 1, omitted: 0 }, truncated: false, title: text,
    settled: { settled: true, waited_ms: 1.5, mutations: 2.6 }, region_text: text,
    admitted: Array.from({ length: 8 }, (_, i) => ({ label: "L".repeat(80), hint: "H".repeat(300) + String(i) })),
    read: { ok: true, what: "text", selector: "#state", value: readLong, matched_count: 1 },
    extract: { ok: true, rows: Array.from({ length: 25 }, (_, i) => ({ title: "t" + String(i), note: "N".repeat(2500) })),
      count: 25, capped: true, max_items: 25, blank_rows: 0, settled: true, scroll_settled: true, offset: 0, total: 50, has_more: true },
  };
  const bAfter = projectAfter(rawAfter, "bridge", { post: true });
  const caps = afterSpec.caps;
  if (bAfter === undefined || !sameArray(Object.keys(bAfter), caps.fields)) problems.push("projection after bridge: 键序必须等于 caps.fields");
  if (bAfter !== undefined) {
    if (strLen(bAfter["title"]) > caps.titleMaxChars) problems.push("projection after bridge: title 超界");
    if (strLen(bAfter["region_text"]) > caps.regionTextMaxChars) problems.push("projection after bridge: region_text 超界");
    if (arr(bAfter["admitted"]).length > caps.admittedMaxItems) problems.push("projection after bridge: admitted 超界");
    const read = bAfter["read"] as Record<string, unknown> | undefined;
    if (strLen(read?.["value"]) > caps.readValueMaxChars || read?.["value_truncated"] !== true) problems.push("projection after bridge: read.value 未按 readValueMaxChars 裁剪并标 value_truncated");
    const ext = bAfter["extract"] as Record<string, unknown> | undefined;
    const extRows = arr(ext?.["rows"]);
    if (extRows.length > caps.extractMaxRows) problems.push("projection after bridge: extract.rows 超 extractMaxRows");
    const jsonLen = JSON.stringify(extRows).length;
    if (jsonLen > caps.extractMaxChars) problems.push(`projection after bridge: extract.rows JSON ${jsonLen} 超 extractMaxChars`);
    if (ext?.["rows_truncated"] !== true && ext?.["cells_truncated"] !== true) problems.push("projection after bridge: 裁剪未如实标 rows_truncated/cells_truncated");
  }
  const bBase = projectAfter({ url: "http://fixture.local/page", counts: { elements: 1 }, truncated: false, title: text }, "bridge", { post: false });
  if (bBase === undefined || !sameArray(Object.keys(bBase), ["url", "counts", "truncated", "title"]) || bBase["title"] !== text) {
    problems.push("projection after bridge: post!==true 只回旧四键且 title 不裁剪");
  }
  const engRead = projectPostRead(rawAfter.read, "engine", { what: "text", selector: "#state" });
  if (engRead === undefined || strLen(engRead["value"]) > caps.readValueMaxChars || engRead["value_truncated"] !== true) {
    problems.push("projection after engine: read.value 裁剪/value_truncated 不符");
  }
  const engExt = projectPostExtractEngine(rawAfter.extract, 25);
  const engRows = arr(engExt["rows"]);
  if (engRows.length > caps.extractMaxRows || JSON.stringify(engRows).length > caps.extractMaxChars
    || engExt["rows_truncated"] !== true || engExt["cells_truncated"] !== true) {
    problems.push("projection after engine: extract 行/整块裁剪不符");
  }
  return problems;
}

async function main(argv: readonly string[]): Promise<number> {
  const write = argv.includes("--write");
  const check = argv.includes("--check");
  if (write === check) {
    console.error("usage: session-contract-gen (--write | --check)");
    return 2;
  }
  const problems = [
    ...checkSets(), ...checkEngineContract(), ...checkOpMapping(), ...checkBounds(),
    ...checkHandoffCaps(), ...(await checkLiftedFactsCaps()), ...checkHandoffEngineCoverage(), ...checkEvidenceCaps(), ...checkEvidenceProjections(), ...checkProjectionSpec(),
    ...checkElementViewLimits(), ...checkElementViewFields(), ...checkSessionProtocol(), ...checkToolParameterSnapshot(),
  ];
  // 生成物快照先算齐（契约自检失败时也要能报错，故 render 只在通过后调用）。
  if (problems.length > 0) {
    for (const problem of problems) console.error(`session-contract: ${problem}`);
    console.error("session-contract: 契约自检失败——先修 src/support/session-contract.ts（或引擎契约）");
    return 1;
  }
  const artifacts: ReadonlyArray<{ path: string; source: string }> = [
    { path: GENERATED_PATH, source: renderGenerated() },
    { path: ELEMENT_VIEW_GENERATED_PATH, source: renderElementViewConstants() },
    { path: SESSION_PROTOCOL_GENERATED_PATH, source: renderSessionProtocolGenerated() },
    { path: SESSION_PROJECTION_GENERATED_PATH, source: renderSessionProjectionGenerated() },
  ];
  if (write) {
    for (const artifact of artifacts) {
      fs.writeFileSync(artifact.path, artifact.source);
      console.log(`session-contract-gen: 已写入 ${path.relative(REPO, artifact.path)}`);
    }
    return 0;
  }
  const stale = artifacts.filter((artifact) => {
    const current = fs.existsSync(artifact.path) ? fs.readFileSync(artifact.path, "utf8") : "";
    return current !== artifact.source;
  });
  if (stale.length > 0) {
    for (const artifact of stale) {
      console.error(`session-contract: ${path.relative(REPO, artifact.path)} 与契约不一致——运行 node --experimental-strip-types tools/session-contract-gen.ts --write`);
    }
    return 1;
  }
  console.log(`session-contract: 生成物与契约一致（${artifacts.map((a) => path.relative(REPO, a.path)).join(" / ")}）`);
  return 0;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  process.exit(await main(process.argv.slice(2)));
}
