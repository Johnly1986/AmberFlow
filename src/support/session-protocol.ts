/**
 * 会话协议的声明式规格与入口（L0）。
 *
 * 协议字段规则单源在这里；桥侧生成物把解释器源码、本规格、共享向量与 digest 一起投影过去。
 * 当前只登记已迁移的 op；未登记的 op 由解释器原样透传（行为由既有实现负责）。
 */
import {
  SESSION_BRIDGE_OPS,
  SESSION_ENGINE_REQUEST_TYPES,
  SESSION_EXTRACT_LIMITS,
  SESSION_IDLE,
  SESSION_OBSERVE_LIMITS,
  SESSION_READ_WHATS,
  SESSION_SNAPSHOT_LIMITS,
  SESSION_TAB_ACTIONS,
  SESSION_TAB_MATCH_KEYS,
  SESSION_TARGET_RESOLUTIONS,
  SESSION_WAIT_FOR_LIMITS,
  SESSION_WINDOW_MODES,
} from "./session-contract.ts";
import { PROTOCOL_INTERPRETER } from "./session-protocol-interpreter.ts";
import type {
  InterpretedRequest,
  ProtocolContext,
  ProtocolDelegate,
  ProtocolOpSpec,
  ProtocolRead,
  ProtocolRule,
  ProtocolSpec,
  StartOptions,
} from "./session-protocol-interpreter-model.ts";
import { bridgeActSpec, engineActSpec } from "./session-protocol-act.ts";
import {
  bridgeDriveCloseSpec,
  bridgeDriveCommandSpec,
  bridgeDriveSpec,
  bridgeDriveStatusSpec,
  engineDriveCloseSpec,
  engineDriveCommandSpec,
  engineDriveSpec,
  engineDriveStatusSpec,
} from "./session-protocol-drive.ts";

export type { ProtocolContext, ProtocolDelegate, ProtocolError, ProtocolFace, ProtocolRead, ProtocolVector, StartOptions } from "./session-protocol-interpreter-model.ts";
export {
  boundProtocolAllowed,
  boundProtocolDetails,
  PROTOCOL_ERROR_LIMITS,
  shapeProtocolError,
} from "./session-protocol-interpreter-model.ts";
export type EngineCall = InterpretedRequest;
export type BridgeCall = InterpretedRequest;
export const verifyProtocolVectors = PROTOCOL_INTERPRETER.verifyProtocolVectors;

import {
  READ_WHAT_REASON,
  READ_SELECTOR_REASON,
  READ_ATTR_REASON,
  EXTRACT_ROWS_REASON,
  EXTRACT_FIELDS_REASON,
  EXTRACT_OFFSET_REASON,
  EXTRACT_WAIT_SETTLED_REASON,
  TAB_ACTION_REASON,
  TAB_MATCH_OBJECT_REASON,
  TAB_MATCH_UNKNOWN_KEYS_REASON,
  TAB_MATCH_INDEX_REASON,
  TAB_MATCH_URLCONTAINS_REASON,
  TAB_MATCH_TITLECONTAINS_REASON,
  SIGNAL_OBJECT_REASON,
  SIGNAL_OBJECT_DETAILS,
  bridgeOpEngineType,
  engineOpenRules,
  engineObserveSpec,
  bridgeOpenRules,
  bridgeGotoRules,
  bridgeObserveRules,
  bridgeInitRules,
  bridgeCloseRules,
} from "./session-protocol-start-rules.ts";

const engineReadSpec: ProtocolOpSpec = {
  kind: "request", fieldPrefix: "read", unknown: "deferred",
  rules: [
    {
      field: "what",
      kind: "enum",
      values: SESSION_READ_WHATS,
      required: true,
      reason: READ_WHAT_REASON,
    },
    { field: "selector", kind: "string", required: true, nonEmpty: true, reason: READ_SELECTOR_REASON },
    {
      field: "attr",
      kind: "string",
      required: true,
      nonEmpty: true,
      when: { field: "what", equals: "attr" },
      reason: READ_ATTR_REASON,
    },
  ],
};

const bridgeReadSpec: ProtocolOpSpec = {
  kind: "forward", fieldPrefix: "read", unknown: "deferred",
  rules: [
    {
      field: "what",
      kind: "enum",
      values: SESSION_READ_WHATS,
      required: true,
      reason: READ_WHAT_REASON,
      wire: true,
    },
    { field: "selector", kind: "string", required: true, nonEmpty: true, reason: READ_SELECTOR_REASON, wire: true },
    {
      field: "attr",
      kind: "string",
      required: true,
      nonEmpty: true,
      when: { field: "what", equals: "attr" },
      reason: READ_ATTR_REASON,
      wire: true,
    },
  ],
};

const engineExtractSpec: ProtocolOpSpec = {
  kind: "request", fieldPrefix: "extract", unknown: "deferred",
  rules: [
    { field: "rows", kind: "string", required: true, nonEmpty: true, reason: EXTRACT_ROWS_REASON },
    {
      field: "fields",
      kind: "object",
      required: true,
      minKeys: 1,
      reason: EXTRACT_FIELDS_REASON,
    },
    { field: "fields", kind: "delegate", delegate: "extract.fields", validateOnly: true },
    {
      field: "maxItems",
      kind: "clampInt",
      coerceNumberString: true,
      min: 1,
      max: SESSION_EXTRACT_LIMITS.engineMax,
      default: SESSION_EXTRACT_LIMITS.engineDefaultMax,
    },
    {
      field: "offset",
      kind: "integer",
      min: 0,
      max: SESSION_EXTRACT_LIMITS.offsetMax,
      default: 0,
      reason: EXTRACT_OFFSET_REASON,
    },
    { field: "waitSettled", kind: "boolean", reason: EXTRACT_WAIT_SETTLED_REASON },
  ],
};

const bridgeExtractSpec: ProtocolOpSpec = {
  kind: "forward", fieldPrefix: "extract", unknown: "deferred",
  rules: [
    { field: "rows", kind: "string", required: true, nonEmpty: true, reason: EXTRACT_ROWS_REASON, wire: true },
    {
      field: "fields",
      kind: "object",
      required: true,
      minKeys: 1,
      reason: EXTRACT_FIELDS_REASON,
      wire: true,
    },
    {
      field: "maxItems",
      raw: "max_items",
      kind: "clampInt",
      coerceJsNumber: true,
      nullAsAbsent: true,
      preserveNaN: true,
      min: 1,
      max: SESSION_EXTRACT_LIMITS.bridgeMax,
      default: SESSION_EXTRACT_LIMITS.bridgeDefaultMax,
      wire: true,
    },
    {
      field: "offset",
      kind: "integer",
      min: 0,
      max: SESSION_EXTRACT_LIMITS.offsetMax,
      default: 0,
      reason: EXTRACT_OFFSET_REASON,
      details: { hint: "count is the rows returned on THIS page, not the total; advance offset by count to page through." },
      wire: "when-positive",
    },
    {
      field: "waitSettled",
      raw: "wait_settled",
      kind: "boolean",
      reason: EXTRACT_WAIT_SETTLED_REASON,
      wire: "when-present",
    },
    { field: "save", kind: "booleanLoose", default: false },
  ],
};

const engineSignalSpec: ProtocolOpSpec = {
  kind: "request", fieldPrefix: "signal", unknown: "deferred",
  rules: [
    { field: "signal", kind: "object", required: true, reason: SIGNAL_OBJECT_REASON, details: SIGNAL_OBJECT_DETAILS },
    { field: "signal", kind: "delegate", delegate: "signal" },
  ],
};

const bridgeSignalSpec: ProtocolOpSpec = {
  kind: "forward", fieldPrefix: "signal", unknown: "deferred",
  rules: [{
    field: "signal", kind: "object", required: true,
    reason: SIGNAL_OBJECT_REASON, details: SIGNAL_OBJECT_DETAILS, wire: true,
  }],
};

const engineWaitForSpec: ProtocolOpSpec = {
  kind: "request", fieldPrefix: "waitFor", unknown: "deferred",
  rules: [
    { field: "signal", kind: "object", required: true, reason: SIGNAL_OBJECT_REASON, details: SIGNAL_OBJECT_DETAILS },
    { field: "signal", kind: "delegate", delegate: "signal" },
    {
      field: "timeoutMs",
      kind: "clampInt",
      coerceNumberString: true,
      min: SESSION_WAIT_FOR_LIMITS.engineTimeoutMsMin,
      max: SESSION_WAIT_FOR_LIMITS.engineTimeoutMsMax,
      default: SESSION_WAIT_FOR_LIMITS.engineTimeoutMsDefault,
    },
    {
      field: "pollMs",
      kind: "clampInt",
      coerceNumberString: true,
      min: SESSION_WAIT_FOR_LIMITS.enginePollMsMin,
      max: SESSION_WAIT_FOR_LIMITS.enginePollMsMax,
      default: SESSION_WAIT_FOR_LIMITS.enginePollMsDefault,
    },
  ],
};

const bridgeWaitForSpec: ProtocolOpSpec = {
  kind: "forward", fieldPrefix: "waitFor", unknown: "deferred",
  rules: [
    {
      field: "signal", kind: "object", required: true,
      reason: SIGNAL_OBJECT_REASON, details: SIGNAL_OBJECT_DETAILS, wire: true,
    },
    {
      field: "timeoutMs",
      raw: "timeout_ms",
      kind: "clampInt",
      coerceJsNumber: true,
      nullAsAbsent: true,
      preserveNaN: true,
      min: SESSION_WAIT_FOR_LIMITS.bridgeTimeoutMsMin,
      max: SESSION_WAIT_FOR_LIMITS.bridgeTimeoutMsMax,
      default: SESSION_WAIT_FOR_LIMITS.bridgeTimeoutMsDefault,
      wire: true,
    },
  ],
};

const engineExploreSpec: ProtocolOpSpec = {
  kind: "request", fieldPrefix: "explore", unknown: "reject",
  rules: [
    {
      field: "goal",
      kind: "string",
      nonEmpty: true,
      reason: "explore.goal must be a non-empty string when present",
    },
  ],
  unknownKeys: {
    allow: ["type", "id", "goal"],
    reason: "explore takes only an optional goal (got {key})",
    allowed: ["type", "id", "goal"],
  },
};

const bridgeExploreSpec: ProtocolOpSpec = {
  kind: "forward", fieldPrefix: "explore", unknown: "reject",
  rules: [
    {
      field: "goal",
      kind: "string",
      nonEmpty: true,
      reason: "explore.goal must be a non-empty string when present",
      wire: "when-present",
    },
  ],
  unknownKeys: {
    allow: ["op", "session_id", "goal"],
    reason: "explore takes only an optional goal (got {key})",
    skipUndefined: true,
    allowed: ["op", "session_id", "goal"],
  },
};

const engineSnapshotSpec: ProtocolOpSpec = {
  kind: "request", fieldPrefix: "snapshot", unknown: "deferred",
  rules: [
    {
      field: "poolMax",
      kind: "clampInt",
      coerceNumberString: true,
      min: SESSION_SNAPSHOT_LIMITS.poolMaxMin,
      max: SESSION_SNAPSHOT_LIMITS.poolMaxMax,
      default: SESSION_SNAPSHOT_LIMITS.poolMaxDefault,
    },
    { field: "screenshot", kind: "booleanNotFalse", default: SESSION_SNAPSHOT_LIMITS.engineScreenshotDefault },
  ],
};

const bridgeSnapshotSpec: ProtocolOpSpec = {
  kind: "forward", fieldPrefix: "snapshot", unknown: "deferred",
  rules: [
    {
      field: "screenshot",
      kind: "booleanNotFalse",
      default: SESSION_SNAPSHOT_LIMITS.bridgeScreenshotDefault,
      wire: true,
    },
  ],
};

const engineMarkSpec: ProtocolOpSpec = {
  kind: "request", fieldPrefix: "mark", unknown: "deferred",
  rules: [
    { field: "note", kind: "string", required: true, nonEmpty: true, reason: "mark needs a non-empty note string" },
  ],
};

const tabMatchFields: readonly ProtocolRule[] = [
  {
    field: "index",
    kind: "integer",
    min: 0,
    reason: TAB_MATCH_INDEX_REASON,
  },
  {
    field: "urlContains",
    kind: "string",
    nonEmpty: true,
    reason: TAB_MATCH_URLCONTAINS_REASON,
  },
  {
    field: "titleContains",
    kind: "string",
    nonEmpty: true,
    reason: TAB_MATCH_TITLECONTAINS_REASON,
  },
];

const engineTabSpec: ProtocolOpSpec = {
  kind: "request", fieldPrefix: "tab", unknown: "deferred",
  rules: [
    {
      field: "action",
      kind: "enum",
      values: SESSION_TAB_ACTIONS,
      default: "list",
      reason: TAB_ACTION_REASON,
    },
    {
      field: "match",
      kind: "object",
      required: true,
      when: { field: "action", equals: "switch" },
      reason: TAB_MATCH_OBJECT_REASON,
      closedKeys: SESSION_TAB_MATCH_KEYS,
      unknownKeysReason: TAB_MATCH_UNKNOWN_KEYS_REASON,
      nestedFields: tabMatchFields,
      atLeastOne: {
        fields: SESSION_TAB_MATCH_KEYS,
        reason: "ctx.switchTab: match needs at least one of index | urlContains | titleContains (refusing to pick a tab implicitly)",
      },
    },
  ],
};

const bridgeTabSpec: ProtocolOpSpec = {
  kind: "forward", fieldPrefix: "tab", unknown: "deferred",
  rules: [
    {
      field: "action",
      raw: "tab_action",
      kind: "enum",
      values: SESSION_TAB_ACTIONS,
      default: "list",
      reason: TAB_ACTION_REASON,
      wire: "when-present",
    },
    {
      field: "match",
      kind: "object",
      required: true,
      when: { field: "action", equals: "switch" },
      reason: TAB_MATCH_OBJECT_REASON,
      closedKeys: SESSION_TAB_MATCH_KEYS,
      unknownKeysReason: TAB_MATCH_UNKNOWN_KEYS_REASON,
      nestedFields: tabMatchFields,
      atLeastOne: {
        fields: SESSION_TAB_MATCH_KEYS,
        reason: "ctx.switchTab: match needs at least one of index | urlContains | titleContains (refusing to pick a tab implicitly)",
      },
      wire: "when-present",
    },
  ],
};

/**
 * 桥面保留清单（不属于上面的协议字段规则，留在桥 adapter / 引擎语义）：
 * - `signal` / `wait_for` 的信号语言、`extract.fields` 的 `selector@attr`/`@attr` 白名单由引擎
 *   委托校验器执行；桥只做协议层类型检查并把原始字段转发进 `wire`（delegates: defer）。
 * - `extract.save` 的翻页/落盘、`extract` 回执 20 行切分与显示页、`snapshot` 截图附件内联、
 *   `observe` tree 渲染、`wait_for` 超时诊断透传属于桥的编排/投影，不是协议校验。
 * - `tab` 的 0/多匹配与 hosts 信封、`explore` 的页面可达性、`drive` 状态机仍由引擎语义负责；
 *   `tab.match` 的 switch 缺/空 match 已在两面规格先拒，0/多匹配仍归引擎裁决。
 * - 桥面本地拒绝（idle_timeout_ms open-only、timeout_ms wait_for-only、act.selector scroll-only、
 *   drive 无 timeout_ms、act fill/select/set_range 缺 value）由 bridgeGlobalRules / act 条件规则保留；
 *   缺值错误字段与引擎运行时逐字节一致（needs_value 或 config_error+allowed_value_shapes）。
 * - 组合错误的旧优先级（信封/全局规则 → 会话查找 → op 字段错；open 的 `session_limit` 先于
 *   `window`/`target_resolution`）由 `handle` 与 `stateFor`/`sessionLimitError` 组合既有规格结果，
 *   不是新的字段规则；字段仍只在规格定义一次。
 */

const bridgeGlobalRules: ProtocolSpec["bridgeGlobalRules"] = [
  {
    field: "idle_timeout_ms",
    kind: "rejectIfPresent",
    skipOps: ["open"],
    reason: "idle_timeout_ms is open-only; op {opJson} does not accept it",
  },
  {
    field: "timeout_ms",
    kind: "rejectIfPresent",
    skipOps: ["wait_for"],
    reason: "timeout_ms is only accepted by wait_for (poll window); op {opJson} waits for a result or a real engine failure",
    details: { removed_param: "timeout_ms" },
  },
  {
    field: "session_id",
    kind: "string",
    required: true,
    nonEmpty: true,
    skipOps: ["open", "list"],
    reason: "op '{op}' needs session_id (open returns one)",
  },
];

const bridgeStartRules: ProtocolSpec["startOptions"]["bridge"] = {
  rules: [
    { field: "headful", kind: "booleanLoose", default: false },
    {
      field: "idleTimeoutMs",
      raw: "idle_timeout_ms",
      kind: "integer",
      min: SESSION_IDLE.engineCliMinMs,
      max: SESSION_IDLE.engineCliMaxMs,
      errorField: "open.idle_timeout_ms",
      reason: "idle_timeout_ms must be an integer in [{min}, {max}] (got {got})",
    },
    {
      field: "hosts",
      kind: "hosts",
      errorField: "open.hosts",
      reason: "hosts must be a list of non-empty host strings",
    },
    {
      field: "window",
      kind: "enum",
      values: SESSION_WINDOW_MODES,
      errorField: "open.window",
      reason: "window must be one of {allowed} (got {got})",
      requiresHeaded: true,
      requiresHeadedReason: "window only applies to a headed session: pass headful:true (or enable Config.headful on this deployment)",
      requiresHeadedDetails: { hint: "without a visible window window would be a silent no-op, so it is rejected instead." },
    },
    {
      field: "targetResolution",
      raw: "target_resolution",
      kind: "enum",
      values: SESSION_TARGET_RESOLUTIONS,
      errorField: "open.target_resolution",
      reason: "target_resolution must be one of {allowed} (got {got})",
    },
  ],
};

const cliStartRules: ProtocolSpec["startOptions"]["cli"] = {
  rules: [
    { field: "headful", kind: "booleanLoose", default: false },
    {
      field: "idleTimeoutMs",
      kind: "integer",
      coerceNumberString: true,
      min: SESSION_IDLE.engineCliMinMs,
      max: SESSION_IDLE.engineCliMaxMs,
      errorField: "open.idle_timeout_ms",
      reason: "--idle-timeout-ms 需要 {min}..{max} 的整数（拿到 {got}）",
      details: { next: ["amber session --help"] },
    },
    {
      field: "hosts",
      kind: "hosts",
      errorField: "open.hosts",
      reason: "hosts must be a list of non-empty host strings",
    },
    {
      field: "targetResolution",
      kind: "enum",
      values: SESSION_TARGET_RESOLUTIONS,
      errorField: "open.target_resolution",
      reason: "--target-resolution 需要 off 或 declared（拿到 {got}）",
      details: {
        hint: "缺省 declared：class-only 控件（无 id/data-test/aria-label）要靠它在池落空后按 DOM 结构解析才可寻址；off = 关掉这层兜底（池内解析逐字节不变）。",
        next: ["amber session --help"],
      },
    },
    {
      field: "window",
      kind: "enum",
      values: SESSION_WINDOW_MODES,
      errorField: "open.window",
      reason: "--window 只接受 maximized 或 fullscreen（拿到 {got}）",
      requiresHeaded: true,
      requiresHeadedReason: "--window 只在有头模式生效：与 --headful 一起用（或配置层 AMBERFLOW_HEADFUL=1）",
      requiresHeadedDetails: { next: ["amber session --url <页面> --headful --window maximized"] },
      details: { next: ["amber session --url <页面> --headful --window maximized"] },
    },
  ],
};

/**
 * 两面缺省的显式登记（生成器核对规则 default，并禁止任何未登记的两面缺省差异）。
 * 当前唯一例外：`observe.max` 缺省桥 60 / 引擎 120——回执体积实验证成前不统一（ADR §3.3/§3.11 #1）。
 */
export const SESSION_FACE_DEFAULTS: NonNullable<ProtocolSpec["faceDefaults"]> = [
  {
    op: "observe",
    field: "max",
    engine: SESSION_OBSERVE_LIMITS.engineDefaultMax,
    bridge: SESSION_OBSERVE_LIMITS.bridgeDefaultMax,
    reason: "observe.max 直接决定回执体积：A/B 证成前桥面保持 60、引擎 120（ADR §3.3/§3.11 #1）",
  },
];

export const SESSION_PROTOCOL: ProtocolSpec = {
  engineRequestTypes: SESSION_ENGINE_REQUEST_TYPES,
  bridgeOps: SESSION_BRIDGE_OPS,
  bridgeOpEngineType,
  engineRequests: {
    open: engineOpenRules("open"),
    goto: engineOpenRules("goto"),
    observe: engineObserveSpec,
    read: engineReadSpec,
    extract: engineExtractSpec,
    signal: engineSignalSpec,
    waitFor: engineWaitForSpec,
    explore: engineExploreSpec,
    snapshot: engineSnapshotSpec,
    mark: engineMarkSpec,
    tab: engineTabSpec,
    act: engineActSpec,
    drive: engineDriveSpec,
    driveCommand: engineDriveCommandSpec,
    driveStatus: engineDriveStatusSpec,
    driveClose: engineDriveCloseSpec,
    close: { kind: "request", fieldPrefix: "close", unknown: "deferred", rules: [] },
  },
  bridgeRequests: {
    open: bridgeOpenRules,
    goto: bridgeGotoRules,
    observe: bridgeObserveRules,
    read: bridgeReadSpec,
    extract: bridgeExtractSpec,
    signal: bridgeSignalSpec,
    wait_for: bridgeWaitForSpec,
    explore: bridgeExploreSpec,
    snapshot: bridgeSnapshotSpec,
    tab: bridgeTabSpec,
    act: bridgeActSpec,
    drive: bridgeDriveSpec,
    drive_command: bridgeDriveCommandSpec,
    drive_status: bridgeDriveStatusSpec,
    drive_close: bridgeDriveCloseSpec,
    close: bridgeCloseRules,
    list: bridgeInitRules,
  },
  bridgeGlobalRules,
  startOptions: { bridge: bridgeStartRules, cli: cliStartRules },
  faceDefaults: SESSION_FACE_DEFAULTS,
};

export function readEngineRequest(
  raw: unknown,
  opts?: Readonly<{ delegates?: Readonly<Record<string, ProtocolDelegate>> }>,
): ProtocolRead<EngineCall> {
  const ctx = opts?.delegates === undefined ? undefined : { delegates: opts.delegates };
  return PROTOCOL_INTERPRETER.interpretRequest(SESSION_PROTOCOL, "engine", raw, ctx);
}

export function readBridgeCall(raw: unknown, ctx?: ProtocolContext): ProtocolRead<BridgeCall> {
  return PROTOCOL_INTERPRETER.interpretRequest(SESSION_PROTOCOL, "bridge", raw, ctx);
}

export function readStartOptions(
  face: "bridge" | "cli",
  raw: unknown,
  ctx?: ProtocolContext,
  only?: readonly string[],
): ProtocolRead<StartOptions> {
  return PROTOCOL_INTERPRETER.interpretStartOptions(SESSION_PROTOCOL, face, raw, ctx, only);
}
