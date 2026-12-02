/**
 * L1 候选事实的**声明面**（应用层，纯数据 + 通用抽取词汇）。
 *
 * 纪律：本文件不含任何业务字段名——「时刻/金额/关键词」这类业务键由调用方（应用声明或
 * Agent 的 `drive.row_facts`）在数据里给出；共享层只实现**封闭的通用抽取词汇**
 * （time / currency / number / keyword / regex），引擎只收 `ref → 一行文本`、
 * 不解释语义，也不认识业务字段。
 *
 * 为什么是封闭词汇而不是"随便给正则"：声明可能来自 Agent，正则本身就是可执行输入；
 * 这里把 pattern 限长并编译校验，抽取只在**有界行文本**（≤400 字符）上跑，避免把
 * 声明面变成不受控的执行面。
 */

/** 抽取词汇闭集（新增 kind = 声明面变更，需同步校验与文档）。 */
export type RowFactPick =
  | { kind: "time"; nth?: number }
  | { kind: "currency"; symbol?: string }
  | { kind: "number"; nth?: number }
  | { kind: "keyword"; any: readonly string[]; value?: string }
  | { kind: "regex"; pattern: string; group?: number };

export interface RowFactField {
  /** 事实键名（`k=v` 的 k；由调用方定义，≤40 字符、本 spec 内唯一）。 */
  readonly key: string;
  readonly pick: RowFactPick;
}

export interface RowFactsSpec {
  /** 行容器的判定（缺省 = 至少 2 个 time 片段、文本 12..200 字符、向上爬 8 层）。 */
  readonly row?: { readonly minTimes?: number; readonly minChars?: number; readonly maxChars?: number; readonly climb?: number };
  readonly fields: readonly RowFactField[];
}

export const ROW_FACTS_LIMITS = {
  maxFields: 16,
  keyChars: 40,
  maxKeywords: 8,
  keywordChars: 40,
  patternChars: 120,
  valueChars: 60,
  nthAbs: 32,
  minTimesMax: 10,
  minCharsMin: 4,
  maxCharsMin: 40,
  maxCharsMax: 400,
  climbMin: 1,
  climbMax: 12,
} as const;

const KINDS: readonly string[] = ["time", "currency", "number", "keyword", "regex"];

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nonEmptyText(v: unknown, maxChars: number): v is string {
  return typeof v === "string" && v.trim() !== "" && v.length <= maxChars;
}

/** 声明形状校验（纯函数；返回 null = 合法，否则一句可读的 config_error 文案）。 */
export function rowFactsSpecProblem(spec: unknown): string | null {
  if (!isObj(spec)) return "row_facts must be a JSON object when present";
  const fields = spec["fields"];
  if (!Array.isArray(fields) || fields.length === 0) return "row_facts.fields must be a non-empty array";
  if (fields.length > ROW_FACTS_LIMITS.maxFields) {
    return `row_facts.fields supports at most ${ROW_FACTS_LIMITS.maxFields} entries (got ${fields.length})`;
  }
  const keys = new Set<string>();
  for (const [i, raw] of fields.entries()) {
    if (!isObj(raw)) return `row_facts.fields[${i}] must be an object`;
    const key = raw["key"];
    if (!nonEmptyText(key, ROW_FACTS_LIMITS.keyChars)) {
      return `row_facts.fields[${i}].key must be a non-empty string ≤${ROW_FACTS_LIMITS.keyChars} chars`;
    }
    if (keys.has(key)) return `row_facts.fields[${i}].key duplicates ${JSON.stringify(key)}`;
    keys.add(key);
    const problem = pickProblem(raw["pick"], `row_facts.fields[${i}].pick`);
    if (problem !== null) return problem;
  }
  const row = spec["row"];
  if (row !== undefined) {
    if (!isObj(row)) return "row_facts.row must be an object when present";
    const checks: Array<[string, number, number, number]> = [
      ["minTimes", row["minTimes"] as number, 0, ROW_FACTS_LIMITS.minTimesMax],
      ["minChars", row["minChars"] as number, ROW_FACTS_LIMITS.minCharsMin, ROW_FACTS_LIMITS.maxCharsMax],
      ["maxChars", row["maxChars"] as number, ROW_FACTS_LIMITS.maxCharsMin, ROW_FACTS_LIMITS.maxCharsMax],
      ["climb", row["climb"] as number, ROW_FACTS_LIMITS.climbMin, ROW_FACTS_LIMITS.climbMax],
    ];
    for (const [name, value, min, max] of checks) {
      if (row[name] === undefined) continue;
      if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
        return `row_facts.row.${name} must be an integer in [${min}, ${max}] (got ${JSON.stringify(row[name])})`;
      }
    }
    const minTimes = row["minTimes"];
    const maxChars = row["maxChars"];
    if (typeof minTimes === "number" && typeof maxChars === "number" && maxChars < ROW_FACTS_LIMITS.maxCharsMin) {
      return "row_facts.row.maxChars is below the supported minimum";
    }
  }
  return null;
}

function pickProblem(pick: unknown, at: string): string | null {
  if (!isObj(pick)) return `${at} must be an object`;
  const kind = pick["kind"];
  if (typeof kind !== "string" || !KINDS.includes(kind)) {
    return `${at}.kind must be one of ${KINDS.join(" | ")} (got ${JSON.stringify(kind)})`;
  }
  const nth = pick["nth"];
  if (nth !== undefined) {
    if (typeof nth !== "number" || !Number.isInteger(nth) || Math.abs(nth) > ROW_FACTS_LIMITS.nthAbs) {
      return `${at}.nth must be an integer in [-${ROW_FACTS_LIMITS.nthAbs}, ${ROW_FACTS_LIMITS.nthAbs}]`;
    }
  }
  if (kind === "currency") {
    const symbol = pick["symbol"];
    if (symbol !== undefined && (typeof symbol !== "string" || symbol.length === 0 || symbol.length > 4)) {
      return `${at}.symbol must be a 1..4 char string when present`;
    }
  }
  if (kind === "keyword") {
    const any = pick["any"];
    if (!Array.isArray(any) || any.length === 0 || any.length > ROW_FACTS_LIMITS.maxKeywords) {
      return `${at}.any must be a non-empty array of at most ${ROW_FACTS_LIMITS.maxKeywords} keywords`;
    }
    for (const [i, word] of any.entries()) {
      if (!nonEmptyText(word, ROW_FACTS_LIMITS.keywordChars)) {
        return `${at}.any[${i}] must be a non-empty string ≤${ROW_FACTS_LIMITS.keywordChars} chars`;
      }
    }
    const value = pick["value"];
    if (value !== undefined && !nonEmptyText(value, ROW_FACTS_LIMITS.valueChars)) {
      return `${at}.value must be a non-empty string ≤${ROW_FACTS_LIMITS.valueChars} chars`;
    }
  }
  if (kind === "regex") {
    const pattern = pick["pattern"];
    if (!nonEmptyText(pattern, ROW_FACTS_LIMITS.patternChars)) {
      return `${at}.pattern must be a non-empty string ≤${ROW_FACTS_LIMITS.patternChars} chars`;
    }
    try { new RegExp(pattern); } catch { return `${at}.pattern is not a valid regular expression`; }
    const group = pick["group"];
    if (group !== undefined && (typeof group !== "number" || !Number.isInteger(group) || group < 0 || group > 9)) {
      return `${at}.group must be an integer in [0, 9] when present`;
    }
  }
  return null;
}

function nthIndex(length: number, nth: number): number | null {
  const index = nth < 0 ? length + nth : nth;
  return index >= 0 && index < length ? index : null;
}

/**
 * 从一行文本抽一个事实值（纯函数；`null` = 这一行没有该字段——**缺值不猜**）。
 * 值统一折叠空白并截到 60 字符（有界；引擎侧再有总预算）。
 */
export function pickRowFactValue(raw: string, pick: RowFactPick): string | null {
  switch (pick.kind) {
    case "time": {
      const all = raw.match(/\d{1,2}:\d{2}/g) ?? [];
      const at = nthIndex(all.length, pick.nth ?? 0);
      return at === null ? null : all[at]!;
    }
    case "number": {
      const all = raw.match(/\d+(?:\.\d+)?/g) ?? [];
      const at = nthIndex(all.length, pick.nth ?? 0);
      return at === null ? null : all[at]!;
    }
    case "currency": {
      const symbol = pick.symbol ?? "¥￥$€£";
      const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const m = raw.match(new RegExp(`[${escaped}]\\s*(\\d{1,9}(?:\\.\\d+)?)`));
      return m === null ? null : m[1]!;
    }
    case "keyword": {
      const hit = pick.any.find((w) => raw.includes(w));
      return hit === undefined ? null : (pick.value ?? "1");
    }
    case "regex": {
      let re: RegExp;
      try { re = new RegExp(pick.pattern); } catch { return null; }
      const m = raw.match(re);
      if (m === null) return null;
      const value = String(pick.group === undefined ? (m[1] ?? m[0]) : (m[pick.group] ?? "")).replace(/\s+/g, " ").trim();
      return value === "" ? null : value.slice(0, ROW_FACTS_LIMITS.valueChars);
    }
  }
}

/** 一行文本 → `k=v k=v`（只输出真抽到的字段；全空 = 空串，调用方丢弃）。 */
export function formatRowFacts(raw: string, spec: RowFactsSpec): string {
  const parts: string[] = [];
  for (const field of spec.fields) {
    const value = pickRowFactValue(raw, field.pick);
    if (value !== null) parts.push(`${field.key}=${value}`);
  }
  return parts.join(" ");
}
