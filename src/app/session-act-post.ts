/**
 * 会话 `act` 的 `post` 对象协议：一次动作成功回执同时带回后置 `read` / `extract` 事实。
 *
 * 边界：本模块负责（1）动作**前**的形状校验（未知键/非对象/子形状非法/闭集越界 →
 * `config_error`，零动作）与（2）动作**后**结果的有界投影。真正的 read/extract 求值仍由
 * 会话既有的 `doRead` / `doExtract` 入口完成——同一份校验与求值语义，不另起一套。
 * `post` 为 `true`/`false`/缺省时不进对象分支，既有 `after` 形状逐字节不变。
 *
 * 失败纪律：后置子块失败只写进 `after.read.ok:false` / `after.extract.ok:false`（附
 * `code`/`reason`），绝不改写动作的 `ok` 与动作证据。
 */
import { SESSION_EVIDENCE_CAP_TABLE } from "../support/session-contract.ts";
import { clipText } from "../support/text.ts";
import { extractFieldsReason, normalizeExtractFields } from "./session-extract-fields.ts";
import { errMsg, nonEmpty } from "./session-runtime-contract.ts";

const AFTER_CAPS = SESSION_EVIDENCE_CAP_TABLE.after;

/** `post.read.what` 的闭集（与 `amber session read` 同一组值；缺省 `text`）。 */
export const ACT_POST_READ_WHATS = ["text", "value", "count", "attr"] as const;

const POST_KEYS: ReadonlySet<string> = new Set(["read", "extract"]);
const READ_KEYS: ReadonlySet<string> = new Set(["selector", "what", "attr"]);
const EXTRACT_KEYS: ReadonlySet<string> = new Set(["rows", "fields", "maxItems", "offset", "waitSettled"]);
/** `extract.maxItems` 的引擎既有界（与 `doExtract` 的 `intIn(..., 1, 500)` 同值）。 */
const EXTRACT_MAX_ITEMS = 500;
const EXTRACT_MAX_OFFSET = 10_000;

/** 解析后的 `post` 形状：`off`/`legacy` 走既有 boolean 路径，`object` 才执行后置读取。 */
export type ActPostSpec =
  | { kind: "off" }
  | { kind: "legacy" }
  | { kind: "object"; read?: Record<string, unknown>; extract?: Record<string, unknown> };

export type ActPostParse =
  | { ok: true; spec: ActPostSpec }
  | { ok: false; problem: Record<string, unknown> };

/** 后置读取的执行器：由会话层注入 `doRead` 与 `doExtract`（不复制求值语义）。 */
export interface ActPostExecutors {
  read: (req: Record<string, unknown>) => Promise<Record<string, unknown>>;
  extract: (req: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

function badPost(reason: string, extra: Record<string, unknown> = {}): ActPostParse {
  return { ok: false, problem: { ok: false, code: "config_error", reason, ...extra } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownKeyProblem(scope: string, obj: Record<string, unknown>, allowed: ReadonlySet<string>): string | null {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return `${scope} has unknown key ${JSON.stringify(key)} (allowed: ${[...allowed].join(" | ")})`;
  }
  return null;
}

/** `post.read` 子形状校验：`selector` 必填；`what` 在闭集内且缺省 text；`what:"attr"` 必填 `attr`。 */
function readSpecProblem(raw: unknown): string | null {
  if (!isPlainObject(raw)) return `act.post.read must be an object {selector, what?, attr?} (got ${JSON.stringify(raw)})`;
  const unknown = unknownKeyProblem("act.post.read", raw, READ_KEYS);
  if (unknown !== null) return unknown;
  if (!nonEmpty(raw["selector"])) return "act.post.read needs a non-empty selector string";
  const what = raw["what"];
  if (what !== undefined && !(ACT_POST_READ_WHATS as readonly unknown[]).includes(what)) {
    return `act.post.read.what must be one of ${ACT_POST_READ_WHATS.join(" | ")} (got ${JSON.stringify(what)})`;
  }
  if (what === "attr") {
    if (!nonEmpty(raw["attr"])) return "act.post.read.what='attr' needs a non-empty attr string";
  } else if (raw["attr"] !== undefined && !nonEmpty(raw["attr"])) {
    return `act.post.read.attr must be a non-empty string when present (got ${JSON.stringify(raw["attr"])})`;
  }
  return null;
}

/**
 * `post.extract` 子形状校验：与 `extract` 请求同一批合法键 + 同一份 fields 闭集校验
 * （`normalizeExtractFields` 是唯一出处，新增字段语法由它自动继承）；`maxItems`/`offset`
 * 越界 = `config_error`（不 clamp，避免悄悄改分页/条数事实）。
 */
function extractSpecProblem(raw: unknown): { reason: string; extra?: Record<string, unknown> } | null {
  if (!isPlainObject(raw)) {
    return { reason: `act.post.extract must be an object {rows, fields, maxItems?, offset?, waitSettled?} (got ${JSON.stringify(raw)})` };
  }
  const unknown = unknownKeyProblem("act.post.extract", raw, EXTRACT_KEYS);
  if (unknown !== null) return { reason: unknown };
  if (!nonEmpty(raw["rows"])) return { reason: "act.post.extract needs a non-empty rows CSS selector string" };
  const fields = raw["fields"];
  if (!isPlainObject(fields) || Object.keys(fields).length === 0) {
    return { reason: 'act.post.extract needs a non-empty fields object {name: css | "." | "@attr" | "@self"}' };
  }
  const fieldsCheck = normalizeExtractFields(fields);
  if (!fieldsCheck.ok) return { reason: extractFieldsReason(fieldsCheck.problems), extra: { problems: fieldsCheck.problems } };
  const maxItems = raw["maxItems"];
  if (maxItems !== undefined && (typeof maxItems !== "number" || !Number.isInteger(maxItems)
    || maxItems < 1 || maxItems > EXTRACT_MAX_ITEMS)) {
    return { reason: `act.post.extract.maxItems must be an integer in [1, ${EXTRACT_MAX_ITEMS}] (got ${JSON.stringify(maxItems)})` };
  }
  const offset = raw["offset"];
  if (offset !== undefined && (typeof offset !== "number" || !Number.isInteger(offset)
    || offset < 0 || offset > EXTRACT_MAX_OFFSET)) {
    return { reason: `act.post.extract.offset must be an integer in [0, ${EXTRACT_MAX_OFFSET}] (got ${JSON.stringify(offset)})` };
  }
  const waitSettled = raw["waitSettled"];
  if (waitSettled !== undefined && typeof waitSettled !== "boolean") {
    return { reason: `act.post.extract.waitSettled must be a boolean (got ${JSON.stringify(waitSettled)})` };
  }
  return null;
}

/**
 * 解析并校验 `act.post`（动作**前**调用）。
 *
 * 返回值 `problem` 即结构化 `config_error` 响应体（含 `problems` 时与 extract 的闭集错误同形）。
 */
export function parseActPost(raw: unknown): ActPostParse {
  if (raw === undefined || raw === false) return { ok: true, spec: { kind: "off" } };
  if (raw === true) return { ok: true, spec: { kind: "legacy" } };
  if (!isPlainObject(raw)) {
    return badPost(`act.post must be a boolean or an object {read?, extract?} (got ${JSON.stringify(raw)})`);
  }
  const unknown = unknownKeyProblem("act.post", raw, POST_KEYS);
  if (unknown !== null) return badPost(unknown);
  if (raw["read"] === undefined && raw["extract"] === undefined) {
    return badPost("act.post object needs at least one of read | extract");
  }
  let read: Record<string, unknown> | undefined;
  if (raw["read"] !== undefined) {
    const problem = readSpecProblem(raw["read"]);
    if (problem !== null) return badPost(problem);
    read = raw["read"] as Record<string, unknown>;
  }
  let extract: Record<string, unknown> | undefined;
  if (raw["extract"] !== undefined) {
    const problem = extractSpecProblem(raw["extract"]);
    if (problem !== null) return badPost(problem.reason, problem.extra);
    extract = raw["extract"] as Record<string, unknown>;
  }
  return {
    ok: true,
    spec: {
      kind: "object",
      ...(read === undefined ? {} : { read }),
      ...(extract === undefined ? {} : { extract }),
    },
  };
}

/** 动作成功后执行 `post` 对象里的 `read` / `extract`（顺序固定，互不阻断；永不抛）。 */
export async function runActPost(raw: unknown, exec: ActPostExecutors | undefined): Promise<Record<string, unknown>> {
  if (exec === undefined) return {};
  const parsed = parseActPost(raw);
  if (!parsed.ok || parsed.spec.kind !== "object") return {};
  const out: Record<string, unknown> = {};
  if (parsed.spec.read !== undefined) out["read"] = await runPostRead(parsed.spec.read, exec);
  if (parsed.spec.extract !== undefined) out["extract"] = await runPostExtract(parsed.spec.extract, exec);
  return out;
}

async function runPostRead(spec: Record<string, unknown>, exec: ActPostExecutors): Promise<Record<string, unknown>> {
  const what = typeof spec["what"] === "string" ? spec["what"] : "text";
  const selector = String(spec["selector"]);
  // `attr` 只对 `what:"attr"` 有意义（与独立 read 的求值口径一致：其他 what 下不读属性）。
  const attr = what === "attr" && spec["attr"] !== undefined ? String(spec["attr"]) : undefined;
  const req: Record<string, unknown> = { selector, what, ...(attr === undefined ? {} : { attr }) };
  let raw: Record<string, unknown>;
  try {
    raw = await exec.read(req);
  } catch (e) {
    return { ok: false, code: "post_read_failed", reason: clipText(`post read failed: ${errMsg(e)}`, AFTER_CAPS.postReasonMaxChars) };
  }
  return projectRead(raw, { what, selector, attr });
}

/**
 * `after.read` 的紧致投影（`ok/what/selector/attr?/value/matched_count?/matched_zero?`）。
 *
 * 与独立 `read` 的唯一差别：零命中（`matched_zero` 且非 count）记为 `ok:false,
 * code:"matched_zero"`——后置读取的用途是核对动作效果，「选择器没命中」必须以失败可见；
 * 独立 `read` 的零命中口径（`ok:true, value:null, matched_zero:true`）保持不变。
 * 读值 ≤ `readValueMaxChars`（超限带 `value_truncated:true`），selector/attr 同表有界。
 */
function projectRead(
  raw: Record<string, unknown>,
  req: { what: string; selector: string; attr: string | undefined },
): Record<string, unknown> {
  const what = typeof raw["what"] === "string" ? raw["what"] : req.what;
  const selector = clipText(typeof raw["selector"] === "string" ? raw["selector"] : req.selector, AFTER_CAPS.readSelectorMaxChars);
  const attrRaw = typeof raw["attr"] === "string" ? raw["attr"] : req.attr;
  const attr = attrRaw === undefined ? undefined : clipText(attrRaw, AFTER_CAPS.readAttrMaxChars);
  if (raw["ok"] !== true) {
    return {
      ok: false,
      code: clipText(typeof raw["code"] === "string" ? raw["code"] : "post_read_failed", AFTER_CAPS.postCodeMaxChars),
      reason: clipText(typeof raw["reason"] === "string" ? raw["reason"] : "post read failed", AFTER_CAPS.postReasonMaxChars),
      what,
      selector,
      ...(attr === undefined ? {} : { attr }),
    };
  }
  const matchedZero = raw["matched_zero"] === true && what !== "count";
  const rawValue = raw["value"];
  const valueTruncated = typeof rawValue === "string" && rawValue.length > AFTER_CAPS.readValueMaxChars;
  const value = typeof rawValue === "string" && valueTruncated ? clipText(rawValue, AFTER_CAPS.readValueMaxChars) : rawValue;
  return {
    ok: !matchedZero,
    ...(matchedZero
      ? { code: "matched_zero", reason: `post read ${what}(${clipText(req.selector, 120)}) matched 0 elements` }
      : {}),
    what,
    selector,
    ...(attr === undefined ? {} : { attr }),
    value,
    ...(valueTruncated ? { value_truncated: true } : {}),
    ...(typeof raw["matched_count"] === "number" && Number.isFinite(raw["matched_count"])
      ? { matched_count: Math.max(0, Math.round(raw["matched_count"])) }
      : {}),
    ...(raw["matched_zero"] === true ? { matched_zero: true } : {}),
  };
}

async function runPostExtract(spec: Record<string, unknown>, exec: ActPostExecutors): Promise<Record<string, unknown>> {
  // 缺省条数取投影上界（与桥面 extract 的 20 行同口径）；调用方显式给值时按既有 extract
  // 范围 1..500 求值，投影再按 receipt 上界（行/格/整块）裁剪并如实标 truncated。
  const maxItems = typeof spec["maxItems"] === "number" ? spec["maxItems"] : AFTER_CAPS.extractMaxRows;
  const req: Record<string, unknown> = { rows: spec["rows"], fields: spec["fields"], maxItems };
  if (spec["offset"] !== undefined) req["offset"] = spec["offset"];
  if (spec["waitSettled"] !== undefined) req["waitSettled"] = spec["waitSettled"];
  let raw: Record<string, unknown>;
  try {
    raw = await exec.extract(req);
  } catch (e) {
    return { ok: false, code: "post_extract_failed", reason: clipText(`post extract failed: ${errMsg(e)}`, AFTER_CAPS.postReasonMaxChars) };
  }
  return projectExtract(raw, maxItems);
}

interface BoundedRows {
  rows: Array<Record<string, unknown>>;
  rowsTruncated: boolean;
  cellsTruncated: boolean;
}

/** 行对象的有界投影：≤ `extractMaxRows` 行、每格字符串 ≤ `extractCellMaxChars`、rows JSON ≤ `extractMaxChars`。 */
function boundRows(rawRows: readonly unknown[]): BoundedRows {
  const rows: Array<Record<string, unknown>> = [];
  let rowsTruncated = false;
  let cellsTruncated = false;
  let used = 0;
  // 预算按「每行 JSON + 2（分隔符/括号余量）」累加，留 4 字符给数组括号与桥面同界裁剪。
  const budget = Math.max(0, AFTER_CAPS.extractMaxChars - 4);
  for (const rawRow of rawRows) {
    if (rows.length >= AFTER_CAPS.extractMaxRows) { rowsTruncated = true; break; }
    if (!isPlainObject(rawRow)) { rowsTruncated = true; continue; }
    const { row, clipped } = clipRow(rawRow);
    if (clipped) cellsTruncated = true;
    const size = JSON.stringify(row).length + 2;
    if (used + size > budget) {
      if (rows.length === 0) {
        const shrunk = shrinkRow(row, budget);
        rows.push(shrunk.row);
        if (shrunk.clipped) cellsTruncated = true;
      }
      rowsTruncated = true;
      break;
    }
    rows.push(row);
    used += size;
  }
  return { rows, rowsTruncated, cellsTruncated };
}

/** 单个行对象：字符串格截到 `extractCellMaxChars`；非字符串格原样保留（有限数值/布尔/null）。 */
function clipRow(rawRow: Record<string, unknown>): { row: Record<string, unknown>; clipped: boolean } {
  const row: Record<string, unknown> = {};
  let clipped = false;
  for (const [key, value] of Object.entries(rawRow)) {
    if (typeof value === "string" && value.length > AFTER_CAPS.extractCellMaxChars) {
      row[key] = clipText(value, AFTER_CAPS.extractCellMaxChars);
      clipped = true;
    } else if (typeof value === "string" || typeof value === "boolean" || value === null
      || (typeof value === "number" && Number.isFinite(value))) {
      row[key] = value;
    } else {
      row[key] = clipText(String(value), AFTER_CAPS.extractCellMaxChars);
      clipped = true;
    }
  }
  return { row, clipped };
}

/** 首行就超出整块预算时的兜底：继续收紧字符串格直到整行 JSON ≤ 预算（保证 receipt 有界）。 */
function shrinkRow(row: Record<string, unknown>, budget: number): { row: Record<string, unknown>; clipped: boolean } {
  const keys = Object.keys(row);
  let cap = Math.max(0, Math.floor(budget / Math.max(1, keys.length)));
  let out = clipRowTo(row, cap);
  for (let i = 0; i < 8 && JSON.stringify(out).length > budget && cap > 0; i += 1) {
    cap = Math.floor(cap / 2);
    out = clipRowTo(row, cap);
  }
  // 字段名/非字符串格本身就撑爆预算时宁可整行置空，也不让单行突破整块上界。
  if (JSON.stringify(out).length > budget) return { row: {}, clipped: true };
  return { row: out, clipped: true };
}

function clipRowTo(row: Record<string, unknown>, cap: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = typeof value === "string" ? clipText(value, cap) : value;
  }
  return out;
}

function blankRowCount(rows: readonly Record<string, unknown>[]): number {
  let blank = 0;
  for (const row of rows) {
    if (Object.values(row).every((value) => String(value ?? "").trim() === "")) blank += 1;
  }
  return blank;
}

/**
 * `after.extract` 的紧致投影：与独立 `extract` 的成功键同源（rows/count/capped/max_items/
 * blank_rows/settled…/offset/total/has_more），另按 receipt 上界裁剪并如实标
 * `rows_truncated` / `cells_truncated`。失败面只保留 `ok:false, code, reason, error?`。
 */
function projectExtract(raw: Record<string, unknown>, effectiveMaxItems: number): Record<string, unknown> {
  if (raw["ok"] !== true) {
    return {
      ok: false,
      code: clipText(typeof raw["code"] === "string" ? raw["code"] : "post_extract_failed", AFTER_CAPS.postCodeMaxChars),
      reason: clipText(typeof raw["reason"] === "string" ? raw["reason"] : "post extract failed", AFTER_CAPS.postReasonMaxChars),
      ...(typeof raw["error"] === "string" ? { error: clipText(raw["error"], AFTER_CAPS.postCodeMaxChars) } : {}),
    };
  }
  const rawRows = Array.isArray(raw["rows"]) ? raw["rows"] as unknown[] : [];
  const bounded = boundRows(rawRows);
  const blankRows = bounded.rowsTruncated
    ? blankRowCount(bounded.rows)
    : typeof raw["blank_rows"] === "number" ? raw["blank_rows"] : blankRowCount(bounded.rows);
  return {
    ok: true,
    rows: bounded.rows,
    count: bounded.rows.length,
    capped: raw["capped"] === true || bounded.rowsTruncated,
    max_items: typeof raw["max_items"] === "number" ? raw["max_items"] : effectiveMaxItems,
    blank_rows: blankRows,
    ...(typeof raw["settled"] === "boolean" ? { settled: raw["settled"] } : {}),
    ...(typeof raw["settle_reason"] === "string" ? { settle_reason: raw["settle_reason"] } : {}),
    ...(typeof raw["scroll_settled"] === "boolean" ? { scroll_settled: raw["scroll_settled"] } : {}),
    ...(typeof raw["offset"] === "number" ? { offset: raw["offset"] } : {}),
    ...(typeof raw["total"] === "number" ? { total: raw["total"] } : {}),
    ...(typeof raw["has_more"] === "boolean" || bounded.rowsTruncated
      ? { has_more: bounded.rowsTruncated ? true : raw["has_more"] }
      : {}),
    ...(bounded.rowsTruncated ? { rows_truncated: true } : {}),
    ...(bounded.cellsTruncated ? { cells_truncated: true } : {}),
  };
}
