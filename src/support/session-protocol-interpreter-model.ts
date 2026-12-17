/**
 * 会话协议的零依赖解释器 · 类型与错误边界模型（同层零依赖源，由生成器与核心源内联）。
 *
 * 纪律：本文件不得 import/require、不读环境、不做 I/O——它会被逐字内联进桥的生成物。
 * 生成器按 `session-protocol-interpreter-model.ts`（先）→ `session-protocol-interpreter.ts`（后）
 * 拼成单文件；只允许白名单相对 import（核心源 import 本文件），生成物内不得残留 import。
 */
export type ProtocolFace = "engine" | "bridge" | "cli";
export type ProtocolCode = "config_error" | "needs_value";

export interface ProtocolError { readonly code: ProtocolCode; readonly reason: string; readonly field?: string; readonly details?: Readonly<Record<string, unknown>>; readonly allowed?: readonly string[]; }

export type ProtocolRead<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ProtocolError };

export type ProtocolRuleKind =
  | "string" | "httpUrl" | "enum" | "boolean" | "booleanLoose" | "booleanNotFalse"
  | "integer" | "clampInt" | "number" | "hosts" | "pass" | "rejectIfPresent" | "rejectWhen"
  | "trueOnly" | "object" | "booleanOrObject" | "stringOrRecord" | "stringMap" | "delegate"
  | "requiredValue";

export interface ProtocolCondition { readonly field?: string; readonly raw?: string; readonly equals?: unknown; readonly in?: readonly unknown[]; readonly present?: boolean; readonly nonNull?: boolean; readonly nonEmpty?: boolean; readonly rawA?: string; readonly rawB?: string; readonly trimmedNotEqual?: boolean; readonly all?: readonly ProtocolCondition[]; readonly any?: readonly ProtocolCondition[]; readonly negate?: boolean; }

export interface ProtocolReasonField { readonly key: string; readonly from?: "raw" | "fields"; readonly json?: boolean; readonly trim?: boolean; }

export interface ProtocolAtLeastOne { readonly fields: readonly string[]; readonly reason: string; }

export interface ProtocolRule {
  readonly field: string;
  readonly raw?: string;
  readonly kind: ProtocolRuleKind;
  readonly required?: boolean;
  readonly nonEmpty?: boolean;
  readonly nullAsAbsent?: boolean;
  readonly trim?: boolean;
  readonly values?: readonly string[];
  readonly reason?: string;
  readonly emptyReason?: string;
  readonly notHttpReason?: string;
  readonly invalidReason?: string;
  readonly min?: number;
  readonly max?: number;
  readonly minChars?: number;
  readonly maxChars?: number;
  readonly tooLongReason?: string;
  readonly zeroOrAtLeast?: number;
  readonly coerceNumberString?: boolean;
  readonly coerceJsNumber?: boolean;
  readonly preserveNaN?: boolean;
  readonly default?: unknown;
  readonly wire?: true | "when-present" | "when-positive" | "when-true";
  readonly validateOnly?: boolean;
  readonly problem?: boolean;
  readonly skipOps?: readonly string[];
  readonly when?: ProtocolCondition;
  readonly condition?: ProtocolCondition;
  readonly reasonFields?: Readonly<Record<string, ProtocolReasonField>>;
  readonly minKeys?: number;
  readonly closedKeys?: readonly string[];
  readonly unknownKeyFirst?: boolean;
  readonly unknownKeysReason?: string;
  readonly nestedFields?: readonly ProtocolRule[];
  readonly atLeastOne?: ProtocolAtLeastOne;
  readonly delegate?: string;
  readonly delegateContext?: string;
  readonly delegateAbsent?: "run" | "skip";
  readonly entryReason?: string;
  readonly requiresHeaded?: boolean;
  readonly requiresHeadedReason?: string;
  readonly requiresHeadedDetails?: Readonly<Record<string, unknown>>;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly errorField?: string;
  /** `requiredValue`：缺失时错误码（缺省 config_error）；needs_value 时按 op/target 字段生成 details.needs_value。 */
  readonly requiredCode?: ProtocolCode;
  /** `requiredValue` + needs_value 时，取 op / target 事实的字段名（缺省 op / target）。 */
  readonly opField?: string;
  readonly targetField?: string;
}

export interface ProtocolUnknownKeys { readonly allow: readonly string[]; readonly reason: string; readonly skipUndefined?: boolean; readonly allowed?: readonly string[]; }

export interface ProtocolOpSpec {
  readonly kind: "request" | "open" | "list" | "forward";
  readonly rules: readonly ProtocolRule[];
  /**
   * 未知键策略：reject = 拒；ignore = 忽略；deferred 当前**等同 ignore**（运行时走同一忽略路径），
   * 仅作首轮灰度审计元数据（登记暂缓扩围的 op，供审计/后续决定），不是另一种运行时语义。
   */
  readonly unknown?: "reject" | "ignore" | "deferred";
  readonly fieldPrefix?: string;
  readonly collectProblems?: boolean;
  readonly startOptions?: boolean;
  readonly unknownKeys?: ProtocolUnknownKeys;
  readonly wireOrder?: readonly string[];
}

export interface ProtocolStartSpec { readonly rules: readonly ProtocolRule[]; }

export interface ProtocolSpec {
  readonly engineRequestTypes: readonly string[];
  readonly bridgeOps: readonly string[];
  readonly bridgeOpEngineType: Readonly<Record<string, string>>;
  readonly engineRequests: Readonly<Record<string, ProtocolOpSpec>>;
  readonly bridgeRequests: Readonly<Record<string, ProtocolOpSpec>>;
  readonly bridgeGlobalRules: readonly ProtocolRule[];
  readonly startOptions: Readonly<Record<"bridge" | "cli", ProtocolStartSpec>>;
  /** 两面缺省的显式登记：仅当同一字段两面故意不同时登记（生成器核对规则 default 且禁止未登记差异）。 */
  readonly faceDefaults?: readonly { readonly op: string; readonly field: string; readonly engine: unknown; readonly bridge: unknown; readonly reason: string }[];
}

export type ProtocolDelegate = (value: unknown, context?: string) => ProtocolError | undefined;

export interface ProtocolContext {
  readonly deploymentHeadful?: boolean;
  readonly delegates?: Readonly<Record<string, ProtocolDelegate>>;
}

export interface StartOptions {
  readonly headful: boolean;
  readonly headed: boolean;
  readonly window?: string;
  readonly hosts?: readonly string[];
  readonly targetResolution?: string;
  readonly idleTimeoutMs?: number;
}

export type InterpretedRequest =
  | {
    readonly kind: "request";
    readonly op: string;
    readonly fields: Readonly<Record<string, unknown>>;
  }
  | {
    readonly kind: "list" | "raw";
    readonly op: string;
    readonly fields: Readonly<Record<string, unknown>>;
  }
  | {
    readonly kind: "forward";
    readonly op: string;
    readonly fields: Readonly<Record<string, unknown>>;
    readonly wire: Readonly<Record<string, unknown>>;
  }
  | {
    readonly kind: "open";
    readonly op: string;
    readonly fields: Readonly<Record<string, unknown>>;
    readonly request?: Readonly<{ type: string; url: string }>;
    readonly start?: StartOptions;
    readonly record?: boolean;
  };

export interface ProtocolVector {
  readonly id: string;
  readonly face: ProtocolFace;
  readonly input: unknown;
  readonly context?: ProtocolContext;
  readonly expect: unknown;
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const renderGot = (value: unknown): string => {
  if (value === undefined) return "undefined";
  const text = JSON.stringify(value);
  return text === undefined ? String(value) : text;
};

export const fillTemplate = (text: string, vars: Readonly<Record<string, string>>): string =>
  text.replace(/\{([A-Za-z]+)\}/g, (whole, key: string) => vars[key] ?? whole);

/**
 * 错误对象的公共边界：`allowed` 的 JSON 序列化长度 ≤200 字符；`details` 只留有界机器事实
 * （problems ≤10 项，字符串项 ≤300、对象项字段 ≤80；其余嵌套 ≤2 层/≤10 项/≤16 键）。
 * 解释器在入口统一收口，两面走同一实现，桥面就能直接透传而不必各写一份裁剪。
 * 裁剪 `allowed` 发生时必须显式可见：`shapeProtocolError` 追加 `details.allowed_truncated:true`，
 * 桥渲染出独立一行；不得静默丢列表尾部。
 */
export const PROTOCOL_ERROR_LIMITS = { allowedMaxChars: 200, problemsMaxItems: 10, problemTextMaxChars: 300, problemObjectStringMaxChars: 80, problemObjectKeysMax: 8, detailTextMaxChars: 300, detailArrayMaxItems: 10, detailKeysMax: 16, detailDepthMax: 2 } as const;
const clipBound = (text: string, max: number): string => text.length <= max ? text : text.slice(0, max);
const scalarBound = (value: unknown): boolean =>
  typeof value === "number" || typeof value === "boolean" || value === null;
const boundAllowed = (values: readonly string[]): { allowed: string[]; truncated: boolean } => {
  const out: string[] = [];
  for (const value of values) {
    if (JSON.stringify([...out, value]).length > PROTOCOL_ERROR_LIMITS.allowedMaxChars) {
      return { allowed: out, truncated: true };
    }
    out.push(value);
  }
  return { allowed: out, truncated: false };
};
const boundProblemItem = (item: unknown): unknown => {
  if (typeof item === "string") return clipBound(item, PROTOCOL_ERROR_LIMITS.problemTextMaxChars);
  if (!isRecord(item)) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(item).slice(0, PROTOCOL_ERROR_LIMITS.problemObjectKeysMax)) {
    const value = item[key];
    if (typeof value === "string") out[key] = clipBound(value, PROTOCOL_ERROR_LIMITS.problemObjectStringMaxChars);
    else if (scalarBound(value)) out[key] = value;
  }
  return Object.keys(out).length === 0 ? undefined : out;
};
const boundDetailValue = (value: unknown, depth: number): unknown => {
  if (typeof value === "string") return clipBound(value, PROTOCOL_ERROR_LIMITS.detailTextMaxChars);
  if (scalarBound(value)) return value;
  if (depth >= PROTOCOL_ERROR_LIMITS.detailDepthMax) return undefined;
  if (Array.isArray(value)) {
    return value.slice(0, PROTOCOL_ERROR_LIMITS.detailArrayMaxItems)
      .map((item) => boundDetailValue(item, depth + 1)).filter((item) => item !== undefined);
  }
  if (!isRecord(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).slice(0, PROTOCOL_ERROR_LIMITS.detailKeysMax)) {
    const bound = boundDetailValue(value[key], depth + 1);
    if (bound !== undefined) out[key] = bound;
  }
  return out;
};
/** `details` 的统一有界投影（幂等：已裁剪过的对象再次通过结果逐字节相同）。 */
export function boundProtocolDetails(details: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> | undefined {
  if (details === undefined) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(details).slice(0, PROTOCOL_ERROR_LIMITS.detailKeysMax)) {
    const value = details[key];
    const bound = key === "problems" && Array.isArray(value)
      ? value.slice(0, PROTOCOL_ERROR_LIMITS.problemsMaxItems).map(boundProblemItem).filter((item) => item !== undefined)
      : boundDetailValue(value, 0);
    if (bound !== undefined) out[key] = bound;
  }
  return out;
}
/** `allowed` 的统一投影（≤200 字符；过滤非字符串；空 = 不出现）；截断标记由 `shapeProtocolError` 负责。 */
export function boundProtocolAllowed(allowed: readonly string[] | undefined): string[] | undefined {
  if (allowed === undefined) return undefined;
  const filtered = allowed.filter((value) => typeof value === "string");
  const out = boundAllowed(filtered).allowed;
  return out.length === 0 ? undefined : out;
}
/** 统一错误对象的规范键序：`{ code, reason, field?, details?, allowed? }`；`allowed` 截断时追加 `details.allowed_truncated:true`。 */
export function shapeProtocolError(error: ProtocolError): ProtocolError {
  const details = boundProtocolDetails(error.details);
  const filtered = error.allowed?.filter((value) => typeof value === "string");
  const bounded = filtered === undefined ? undefined : boundAllowed(filtered);
  const allowed = bounded === undefined || bounded.allowed.length === 0 ? undefined : bounded.allowed;
  const withTruncation = bounded?.truncated === true
    ? boundProtocolDetails({ ...(details ?? {}), allowed_truncated: true })
    : details;
  return {
    code: error.code, reason: error.reason,
    ...(error.field === undefined ? {} : { field: error.field }),
    ...(withTruncation === undefined ? {} : { details: withTruncation }),
    ...(allowed === undefined ? {} : { allowed }),
  };
}
export const shapeRead = <T>(result: ProtocolRead<T>): ProtocolRead<T> =>
  result.ok ? result : { ok: false, error: shapeProtocolError(result.error) };
