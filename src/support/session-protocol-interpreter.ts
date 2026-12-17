/**
 * 会话协议的零依赖解释器：只认识规则种类，不认识具体 op / 字段名（全部来自规格数据）。
 *
 * 纪律：本文件不得 import/require 外部模块、不读环境、不做 I/O——它会被逐字内联进桥的生成物。
 * 类型与错误边界模型在同层 `session-protocol-interpreter-model.ts`（生成器按 model → 本文件
 * 内联，唯一允许的相对 import 就是它）；类型与规则说明是这份文件唯一的知识面；规格数据
 * （session-protocol.ts 及其 op 族模块）负责声明每个 op。
 */
import {
  fillTemplate,
  isRecord,
  renderGot,
  shapeRead,
} from "./session-protocol-interpreter-model.ts";
import type {
  InterpretedRequest,
  ProtocolCode,
  ProtocolCondition,
  ProtocolContext,
  ProtocolError,
  ProtocolFace,
  ProtocolOpSpec,
  ProtocolRead,
  ProtocolRule,
  ProtocolSpec,
  ProtocolVector,
  StartOptions,
} from "./session-protocol-interpreter-model.ts";
interface RuleValues {
  readonly fields: Record<string, unknown>;
  readonly problems: string[];
}

const fieldOf = (rule: ProtocolRule, prefix: string | undefined): string =>
  rule.errorField ?? (prefix === undefined ? rule.field : `${prefix}.${rule.field}`);

const makeError = (
  rule: ProtocolRule,
  prefix: string | undefined,
  vars: Readonly<Record<string, string>>,
  opts: { reason: string; allowed?: readonly string[]; details?: Readonly<Record<string, unknown>>; code?: ProtocolCode },
): ProtocolError => {
  const field = fieldOf(rule, prefix);
  const details = opts.details ?? rule.details;
  return {
    code: opts.code ?? "config_error",
    reason: fillTemplate(opts.reason, vars),
    field,
    ...(opts.allowed === undefined ? {} : { allowed: opts.allowed }),
    ...(details === undefined ? {} : { details }),
  };
};

const absentValue = (rule: ProtocolRule, value: unknown): boolean =>
  value === undefined || (rule.nullAsAbsent === true && value === null);

const conditionMatches = (
  condition: ProtocolCondition,
  fields: Readonly<Record<string, unknown>>,
  raw: Readonly<Record<string, unknown>>,
): boolean => {
  let ok = true;
  if (condition.all !== undefined) ok = ok && condition.all.every((c) => conditionMatches(c, fields, raw));
  if (condition.any !== undefined) ok = ok && condition.any.some((c) => conditionMatches(c, fields, raw));
  if (condition.trimmedNotEqual === true && condition.rawA !== undefined && condition.rawB !== undefined) {
    ok = ok && String(raw[condition.rawA] ?? "").trim() !== String(raw[condition.rawB] ?? "").trim();
  }
  if (condition.field !== undefined || condition.raw !== undefined) {
    const fromRaw = condition.raw !== undefined;
    const key = fromRaw ? condition.raw! : condition.field!;
    const value = fromRaw ? raw[key] : fields[key];
    if ("equals" in condition) ok = ok && value === condition.equals;
    if (condition.in !== undefined) ok = ok && condition.in.includes(value);
    if (condition.present !== undefined) ok = ok && (value !== undefined) === condition.present;
    if (condition.nonNull !== undefined) ok = ok && (value !== undefined && value !== null) === condition.nonNull;
    if (condition.nonEmpty !== undefined) ok = ok && (typeof value === "string" && value.trim() !== "") === condition.nonEmpty;
  }
  return condition.negate === true ? !ok : ok;
};

const reasonVarsFor = (
  rule: ProtocolRule,
  raw: Readonly<Record<string, unknown>>,
  fields: Readonly<Record<string, unknown>>,
  base: Readonly<Record<string, string>>,
): Record<string, string> => {
  const vars: Record<string, string> = { ...base };
  if (rule.reasonFields === undefined) return vars;
  for (const [name, field] of Object.entries(rule.reasonFields)) {
    let value = field.from === "fields" ? fields[field.key] : raw[field.key];
    if (field.trim === true && typeof value === "string") value = value.trim();
    vars[name] = field.json === true ? renderGot(value) : String(value ?? "");
  }
  return vars;
};

const clampNumber = (value: unknown, rule: ProtocolRule): number | undefined => {
  if (rule.coerceJsNumber === true) {
    const floored = Math.floor(Number(value));
    if (Number.isNaN(floored)) return rule.preserveNaN === true ? NaN : undefined;
    const lo = rule.min ?? -Infinity;
    const hi = rule.max ?? Infinity;
    return Math.max(lo, Math.min(hi, floored));
  }
  const n = rule.coerceNumberString === true
    ? (typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN)
    : (typeof value === "number" ? value : NaN);
  if (!Number.isFinite(n)) return undefined;
  const lo = rule.min ?? -Infinity;
  const hi = rule.max ?? Infinity;
  return Math.max(lo, Math.min(hi, Math.floor(n)));
};

const validInteger = (value: unknown, rule: ProtocolRule): number | undefined => {
  const n = rule.coerceNumberString === true ? Number(value) : (typeof value === "number" ? value : NaN);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return undefined;
  if (rule.zeroOrAtLeast !== undefined) return n === 0 || n >= rule.zeroOrAtLeast ? n : undefined;
  if (rule.min !== undefined && n < rule.min) return undefined;
  if (rule.max !== undefined && n > rule.max) return undefined;
  return n;
};

const validateString = (
  rule: ProtocolRule, value: unknown, vars: Readonly<Record<string, string>>, prefix: string | undefined,
): ProtocolError | string => {
  if (typeof value !== "string") return makeError(rule, prefix, vars, { reason: rule.reason ?? "must be a string when present" });
  const text = rule.trim === true ? value.trim() : value;
  if (rule.nonEmpty === true && text.trim() === "") {
    return makeError(rule, prefix, vars, { reason: rule.reason ?? "must be a non-empty string when present" });
  }
  if (rule.maxChars !== undefined && text.length > rule.maxChars) {
    return makeError(rule, prefix, { ...vars, length: String(text.length), max: String(rule.maxChars) }, {
      reason: rule.tooLongReason ?? rule.reason ?? "string is too long",
    });
  }
  return text;
};

const validateHttpUrl = (
  rule: ProtocolRule, value: unknown, vars: Readonly<Record<string, string>>, prefix: string | undefined,
): ProtocolError | string => {
  if (typeof value !== "string" || value.trim() === "") {
    return makeError(rule, prefix, vars, { reason: rule.emptyReason ?? rule.reason ?? "needs a url" });
  }
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    return makeError(rule, prefix, vars, { reason: rule.notHttpReason ?? rule.reason ?? "url must be http(s)" });
  }
  try {
    new URL(trimmed);
  } catch {
    return makeError(rule, prefix, vars, { reason: rule.invalidReason ?? rule.reason ?? "url is not a valid URL" });
  }
  return trimmed;
};

const ruleVars = (rule: ProtocolRule, op: string, value: unknown): Readonly<Record<string, string>> => ({
  op,
  opJson: JSON.stringify(op),
  got: renderGot(value),
  min: String(rule.min ?? rule.zeroOrAtLeast ?? ""),
  max: String(rule.max ?? ""),
  allowed: (rule.values ?? []).join(" | "),
});

/**
 * 逐条规则求值：校验/物化/收集多字段问题。返回 fields 与（可选）首错。
 * `prefix` 是错误字段的 op 前缀；`skipOps` 只用于全局规则。
 */
/** `requiredValue` 规则：字段缺失时按配置产出错误；present 由 runRules 赋值（validateOnly 时不入 fields）。 */
const requiredValueError = (
  rule: ProtocolRule, raw: Record<string, unknown>, fields: Record<string, unknown>,
  prefix: string | undefined, vars: Readonly<Record<string, string>>,
): ProtocolError | undefined => {
  if (!absentValue(rule, raw[rule.raw ?? rule.field])) return undefined;
  const opKey = rule.opField ?? "op", targetKey = rule.targetField ?? "target";
  const opValue = fields[opKey] ?? raw[opKey], targetValue = fields[targetKey] ?? raw[targetKey];
  const details = rule.requiredCode === "needs_value"
    ? { needs_value: { op: opValue ?? "", target: targetValue ?? "", executed: false } }
    : rule.details;
  return makeError(rule, prefix, vars, {
    reason: rule.reason ?? `${rule.field} is required`,
    ...(rule.requiredCode === undefined ? {} : { code: rule.requiredCode }),
    ...(details === undefined ? {} : { details }),
  });
};

const runRules = (
  rules: readonly ProtocolRule[],
  raw: Record<string, unknown>,
  op: string,
  ctx: ProtocolContext | undefined,
  prefix: string | undefined,
  collect: boolean,
): { values: RuleValues; error?: ProtocolError } => {
  const fields: Record<string, unknown> = {};
  const problems: string[] = [];
  let firstError: ProtocolError | undefined;
  for (const rule of rules) {
    if (rule.skipOps !== undefined && rule.skipOps.includes(op)) continue;
    const key = rule.raw ?? rule.field;
    const rawValue = raw[key];
    const vars = reasonVarsFor(rule, raw, fields, ruleVars(rule, op, rawValue));
    let error: ProtocolError | undefined;
    let value: unknown;
    if (rule.kind === "rejectWhen") {
      if ((rule.when === undefined || conditionMatches(rule.when, fields, raw))
        && rule.condition !== undefined && conditionMatches(rule.condition, fields, raw)) {
        return { values: { fields, problems }, error: makeError(rule, prefix, vars, { reason: rule.reason ?? "combination is not accepted" }) };
      }
      continue;
    }
    if (rule.when !== undefined && !conditionMatches(rule.when, fields, raw)) continue;
    if (rule.kind === "requiredValue") {
      const missing = requiredValueError(rule, raw, fields, prefix, vars);
      if (missing !== undefined) error = missing;
      else value = rawValue;
    } else if (rule.kind === "delegate") {
      if (rule.delegateAbsent === "skip" && absentValue(rule, rawValue)) continue;
      const delegate = rule.delegate === undefined ? undefined : ctx?.delegates?.[rule.delegate];
      if (delegate === undefined) {
        error = makeError(rule, prefix, vars, { reason: `protocol delegate unavailable: ${rule.delegate ?? "?"}` });
      } else {
        const result = delegate(rawValue, rule.delegateContext);
        if (result !== undefined) error = { ...result, field: result.field ?? fieldOf(rule, prefix) };
        else if (rule.validateOnly !== true && rawValue !== undefined) value = rawValue;
      }
    } else if (absentValue(rule, rawValue)) {
      if (rule.required === true) {
        error = makeError(rule, prefix, vars, { reason: rule.reason ?? `${rule.field} is required` });
      } else if (rule.default !== undefined) {
        value = rule.default;
      }
    } else if (rule.kind === "string") {
      const checked = validateString(rule, rawValue, vars, prefix);
      if (typeof checked === "string") value = checked;
      else error = checked;
    } else if (rule.kind === "httpUrl") {
      const checked = validateHttpUrl(rule, rawValue, vars, prefix);
      if (typeof checked === "string") value = checked;
      else error = checked;
    } else if (rule.kind === "enum") {
      if (typeof rawValue === "string" && (rule.values ?? []).includes(rawValue)) value = rawValue;
      else error = makeError(rule, prefix, vars, { reason: rule.reason ?? "not in closed set", ...(rule.values === undefined ? {} : { allowed: rule.values }) });
      if (error === undefined && rule.requiresHeaded === true && !(fields["headful"] === true || ctx?.deploymentHeadful === true)) {
        error = makeError(rule, prefix, vars, {
          reason: rule.requiresHeadedReason ?? "requires a headed session",
          ...(rule.requiresHeadedDetails === undefined ? {} : { details: rule.requiresHeadedDetails }),
        });
      }
    } else if (rule.kind === "boolean") {
      if (typeof rawValue === "boolean") value = rawValue;
      else error = makeError(rule, prefix, vars, { reason: rule.reason ?? "must be a boolean when present" });
    } else if (rule.kind === "booleanLoose") value = rawValue === true;
    else if (rule.kind === "booleanNotFalse") value = rawValue !== false;
    else if (rule.kind === "integer") {
      const n = validInteger(rawValue, rule);
      if (n === undefined) error = makeError(rule, prefix, vars, { reason: rule.reason ?? "not a valid integer" });
      else value = n;
    } else if (rule.kind === "clampInt") {
      value = clampNumber(rawValue, rule) ?? rule.default;
    } else if (rule.kind === "number") {
      if (typeof rawValue === "number" && Number.isFinite(rawValue)
        && (rule.min === undefined || rawValue >= rule.min)
        && (rule.max === undefined || rawValue <= rule.max)) {
        value = rawValue;
      } else {
        error = makeError(rule, prefix, vars, { reason: rule.reason ?? "must be a finite number" });
      }
    } else if (rule.kind === "hosts") {
      if (Array.isArray(rawValue) && rawValue.every((h) => typeof h === "string" && h.trim() !== "")) {
        value = rawValue.map((h) => String(h).trim());
      } else {
        error = makeError(rule, prefix, vars, { reason: rule.reason ?? "must be a list of non-empty strings" });
      }
    } else if (rule.kind === "pass") {
      value = rawValue;
    } else if (rule.kind === "rejectIfPresent") {
      error = makeError(rule, prefix, vars, { reason: rule.reason ?? "field is not accepted" });
    } else if (rule.kind === "trueOnly") {
      if (rawValue === true) value = true;
      else error = makeError(rule, prefix, vars, { reason: rule.reason ?? "must be true when present" });
    } else if (rule.kind === "object") {
      if (!isRecord(rawValue)) {
        error = makeError(rule, prefix, vars, { reason: rule.reason ?? "must be an object" });
      } else if (rule.minKeys !== undefined && Object.keys(rawValue).length < rule.minKeys) {
        error = makeError(rule, prefix, vars, { reason: rule.reason ?? "must be a non-empty object" });
      } else {
        const objectError = validateObjectValue(rule, rawValue, op, ctx, prefix, vars);
        if (objectError !== undefined) error = objectError;
        else value = rawValue;
      }
    } else if (rule.kind === "booleanOrObject") {
      if (typeof rawValue === "boolean") value = rawValue;
      else if (isRecord(rawValue)) {
        const objectError = validateObjectValue(rule, rawValue, op, ctx, prefix, vars);
        if (objectError !== undefined) error = objectError;
        else value = rawValue;
      } else {
        error = makeError(rule, prefix, vars, { reason: rule.reason ?? "must be a boolean or an object" });
      }
    } else if (rule.kind === "stringOrRecord") {
      if (typeof rawValue === "string" || isRecord(rawValue)) value = rawValue;
      else error = makeError(rule, prefix, vars, { reason: rule.reason ?? "must be a string or an object" });
    } else if (rule.kind === "stringMap") {
      if (!isRecord(rawValue)) {
        error = makeError(rule, prefix, vars, { reason: rule.reason ?? "must be an object of string values" });
      } else {
        const badKey = Object.entries(rawValue).find(([, v]) => typeof v !== "string")?.[0];
        if (badKey !== undefined) {
          error = makeError(rule, prefix, { ...vars, key: badKey }, {
            reason: rule.entryReason ?? rule.reason ?? "must be an object of string values",
          });
        } else {
          value = rawValue;
        }
      }
    }
    if (error !== undefined) {
      if (collect === true && rule.problem === true) {
        problems.push(error.reason);
        firstError ??= error;
        continue;
      }
      return { values: { fields, problems }, error };
    }
    if (rule.validateOnly !== true && value !== undefined) fields[rule.field] = value;
  }
  if (problems.length > 0 && firstError !== undefined) {
    return {
      values: { fields, problems },
      error: { code: firstError.code, reason: problems.join("；"), ...(firstError.field === undefined ? {} : { field: firstError.field }) },
    };
  }
  return { values: { fields, problems } };
};

function validateObjectValue(
  rule: ProtocolRule,
  rawValue: Record<string, unknown>,
  op: string,
  ctx: ProtocolContext | undefined,
  prefix: string | undefined,
  vars: Readonly<Record<string, string>>,
): ProtocolError | undefined {
  if (rule.closedKeys !== undefined) {
    const unknown = Object.keys(rawValue).filter((k) => !rule.closedKeys!.includes(k));
    if (unknown.length > 0) {
      const shown = rule.unknownKeyFirst === true ? unknown.slice(0, 1) : unknown;
      const unknownKeys = shown.map((k) => JSON.stringify(k)).join(", ");
      return makeError(rule, prefix, { ...vars, unknownKeys }, {
        reason: rule.unknownKeysReason ?? "unknown key(s) {unknownKeys}",
        ...(rule.closedKeys === undefined ? {} : { allowed: rule.closedKeys }),
      });
    }
  }
  if (rule.nestedFields !== undefined) {
    const nested = runRules(rule.nestedFields, rawValue, op, ctx, fieldOf(rule, prefix), false);
    if (nested.error !== undefined) return nested.error;
  }
  if (rule.atLeastOne !== undefined) {
    const present = rule.atLeastOne.fields.some((f) => rawValue[f] !== undefined);
    if (!present) return makeError(rule, prefix, vars, { reason: rule.atLeastOne.reason });
  }
  return undefined;
}

const wireFor = (
  opSpec: ProtocolOpSpec, fields: Record<string, unknown>, raw: Record<string, unknown>, engineType: string,
): Record<string, unknown> => {
  const wire: Record<string, unknown> = { type: engineType };
  const wireRules = new Map<string, ProtocolRule>();
  for (const rule of opSpec.rules) {
    if (rule.wire === undefined || rule.validateOnly === true) continue;
    wireRules.set(rule.field, rule);
  }
  const order = opSpec.wireOrder ?? [...wireRules.keys()];
  const seen = new Set<string>();
  for (const fieldName of order) {
    if (seen.has(fieldName)) continue;
    seen.add(fieldName);
    const rule = wireRules.get(fieldName);
    if (rule === undefined) continue;
    const rawValue = raw[rule.raw ?? rule.field];
    if (rule.wire === "when-present" && rawValue === undefined) continue;
    const wireValue = fields[rule.field];
    if (rule.wire === "when-positive" && !(typeof wireValue === "number" && wireValue > 0)) continue;
    if (rule.wire === "when-true" && wireValue !== true) continue;
    if (fieldName in fields) wire[fieldName] = wireValue;
  }
  for (const [fieldName, rule] of wireRules) {
    if (seen.has(fieldName)) continue;
    const rawValue = raw[rule.raw ?? rule.field];
    if (rule.wire === "when-present" && rawValue === undefined) continue;
    const wireValue = fields[fieldName];
    if (rule.wire === "when-positive" && !(typeof wireValue === "number" && wireValue > 0)) continue;
    if (rule.wire === "when-true" && wireValue !== true) continue;
    if (fieldName in fields) wire[fieldName] = wireValue;
  }
  return wire;
};

const startOptionsOf = (
  spec: ProtocolSpec, face: "bridge" | "cli", raw: Record<string, unknown>, ctx: ProtocolContext | undefined,
  only?: readonly string[],
): ProtocolRead<StartOptions> => {
  const all = spec.startOptions[face].rules;
  const rules = only === undefined ? all : all.filter((rule) => only.includes(rule.field));
  const result = runRules(rules, raw, face, ctx, undefined, false);
  if (result.error !== undefined) return { ok: false, error: result.error };
  const fields = result.values.fields;
  const headful = fields["headful"] === true;
  const headed = headful || ctx?.deploymentHeadful === true;
  return {
    ok: true,
    value: {
      headful,
      headed,
      ...(typeof fields["window"] === "string" ? { window: fields["window"] } : {}),
      ...(Array.isArray(fields["hosts"]) ? { hosts: fields["hosts"].map(String) } : {}),
      ...(typeof fields["targetResolution"] === "string" ? { targetResolution: fields["targetResolution"] } : {}),
      ...(typeof fields["idleTimeoutMs"] === "number" ? { idleTimeoutMs: fields["idleTimeoutMs"] } : {}),
    },
  };
};

function interpretStartOptionsRaw(
  spec: ProtocolSpec,
  face: "bridge" | "cli",
  raw: unknown,
  ctx?: ProtocolContext,
  only?: readonly string[],
): ProtocolRead<StartOptions> {
  if (!isRecord(raw)) return { ok: false, error: { code: "config_error", reason: "start options must be an object", field: "start" } };
  return startOptionsOf(spec, face, raw, ctx, only);
}

const interpretStartOptions = (
  spec: ProtocolSpec, face: "bridge" | "cli", raw: unknown, ctx?: ProtocolContext, only?: readonly string[],
): ProtocolRead<StartOptions> => shapeRead(interpretStartOptionsRaw(spec, face, raw, ctx, only));

const unknownKeyError = (
  opSpec: ProtocolOpSpec,
  raw: Record<string, unknown>,
  op: string,
): ProtocolError | undefined => {
  // 只有 reject 生成错误；ignore 与 deferred 共用同一忽略路径。deferred 仅作首轮灰度审计元数据
  // （记录暂缓扩围的 op），未来是否扩围另行决定；解释器不为它保留第二套语义。
  const policy = opSpec.unknown === "reject" ? opSpec.unknownKeys : undefined;
  if (policy === undefined) return undefined;
  for (const key of Object.keys(raw)) {
    if (policy.allow.includes(key)) continue;
    if (policy.skipUndefined === true && raw[key] === undefined) continue;
    return {
      code: "config_error",
      reason: fillTemplate(policy.reason, { key: JSON.stringify(key), op, opJson: JSON.stringify(op) }),
      field: `${opSpec.fieldPrefix ?? op}.${key}`,
      ...(policy.allowed === undefined ? {} : { allowed: policy.allowed }),
    };
  }
  return undefined;
};

function interpretRequestRaw(
  spec: ProtocolSpec,
  face: "engine" | "bridge",
  rawInput: unknown,
  ctx?: ProtocolContext,
): ProtocolRead<InterpretedRequest> {
  const raw = isRecord(rawInput) ? rawInput : {};
  if (face === "engine") {
    const type = raw["type"];
    const op = typeof type === "string" ? type : "";
    if (!spec.engineRequestTypes.includes(op)) {
      return {
        ok: false,
        error: {
          code: "config_error",
          reason: `unknown request type ${renderGot(type)}`,
          field: "type",
          allowed: spec.engineRequestTypes,
        },
      };
    }
    const opSpec = spec.engineRequests[op];
    if (opSpec === undefined) return { ok: true, value: { kind: "raw", op, fields: raw } };
    const result = runRules(opSpec.rules, raw, op, ctx, opSpec.fieldPrefix, opSpec.collectProblems === true);
    if (result.error !== undefined) return { ok: false, error: result.error };
    const unknown = unknownKeyError(opSpec, raw, op);
    if (unknown !== undefined) return { ok: false, error: unknown };
    return { ok: true, value: { kind: "request", op, fields: result.values.fields } };
  }
  const rawOp = raw["op"];
  const op = typeof rawOp === "string" ? rawOp : "";
  if (!spec.bridgeOps.includes(op)) {
    return {
      ok: false,
      error: {
        code: "config_error",
        reason: `op must be one of ${spec.bridgeOps.join(" | ")} (got ${renderGot(rawOp)})`,
        field: "op",
        allowed: spec.bridgeOps,
      },
    };
  }
  const global = runRules(spec.bridgeGlobalRules, raw, op, ctx, undefined, false);
  if (global.error !== undefined) return { ok: false, error: global.error };
  const opSpec = spec.bridgeRequests[op];
  if (opSpec === undefined) return { ok: true, value: { kind: "raw", op, fields: raw } };
  const result = runRules(opSpec.rules, raw, op, ctx, opSpec.fieldPrefix, opSpec.collectProblems === true);
  if (result.error !== undefined) return { ok: false, error: result.error };
  const unknown = unknownKeyError(opSpec, raw, op);
  if (unknown !== undefined) return { ok: false, error: unknown };
  const fields = result.values.fields;
  if (opSpec.kind === "open") {
    const start = opSpec.startOptions === true
      ? startOptionsOf(spec, "bridge", raw, ctx)
      : { ok: true as const, value: { headful: false, headed: false } };
    if (!start.ok) return { ok: false, error: start.error };
    return {
      ok: true,
      value: {
        kind: "open",
        op,
        fields: {},
        request: { type: spec.bridgeOpEngineType[op] ?? op, url: String(fields["url"]) },
        start: start.value,
        record: fields["record"] === true,
      },
    };
  }
  if (opSpec.kind === "list") return { ok: true, value: { kind: "list", op, fields } };
  const engineType = spec.bridgeOpEngineType[op] ?? op;
  return {
    ok: true,
    value: { kind: "forward", op, fields, wire: wireFor(opSpec, fields, raw, engineType) },
  };
}

const interpretRequest = (
  spec: ProtocolSpec, face: "engine" | "bridge", raw: unknown, ctx?: ProtocolContext,
): ProtocolRead<InterpretedRequest> => shapeRead(interpretRequestRaw(spec, face, raw, ctx));

const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
};

function verifyProtocolVectors(
  vectors: readonly ProtocolVector[],
  face: ProtocolFace,
  read: (input: unknown, ctx?: ProtocolContext) => ProtocolRead<unknown>,
): string[] {
  const problems: string[] = [];
  for (const vector of vectors) {
    if (vector.face !== face) continue;
    const got = read(vector.input, vector.context);
    if (JSON.stringify(canonical(got)) !== JSON.stringify(canonical(vector.expect))) {
      problems.push(`${vector.id}: got ${JSON.stringify(got)} ≠ expect ${JSON.stringify(vector.expect)}`);
    }
  }
  return problems;
}

/** 解释器运行期入口集合；源与桥生成物共用同一份实现。 */
export const PROTOCOL_INTERPRETER = {
  interpretStartOptions,
  interpretRequest,
  verifyProtocolVectors,
} as const;

