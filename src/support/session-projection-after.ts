/**
 * 会话响应的 **after 块声明式投影规格 + 共用 projector**（ADR-0001 批 2，handoff 的同层姊妹模块）。
 *
 * 纪律：本文件不得 import/require、不读环境、不做 I/O——与 session-projection.ts 一起被逐字嵌入
 * 桥的生成物（生成器按 handoff 在前、after 在后拼成同一模块；helper 一律 after* 前缀避免重名）。
 * 引擎面（session-runtime-evidence.ts / session-act-post.ts）与桥面（session.ts 的 after 投影）
 * 共用 projectAfter/projectPostRead/projectPostExtract*；cap 单源 = 本文件的 SESSION_AFTER_CAP_TABLE。
 */

/* ------------------------------------------------------------------------- after cap（迁自 session-contract） */

export const SESSION_AFTER_CAP_TABLE = {
  bridgeKey: "after",
  fields: ["url", "counts", "truncated", "title", "settled", "region_text", "admitted", "read", "extract"],
  titleMaxChars: 200,
  regionTextMaxChars: 450,
  admittedMaxItems: 5,
  admittedLabelMaxChars: 40,
  admittedHintMaxChars: 200,
  /** `settled` 的形状（键数固定）：`{settled, waited_ms, mutations}`。 */
  settledFields: ["settled", "waited_ms", "mutations"],
  /** `post:{read}` 的读值界（与桥 `read` 的 READ_MAX_CHARS 同口径；超限 `value_truncated:true`）。 */
  readValueMaxChars: 2000,
  readSelectorMaxChars: 300,
  readAttrMaxChars: 100,
  /** `post:{extract}` 投影界：最多保留 20 行、每格 ≤2000 字符、整块 rows JSON ≤12000 字符。 */
  extractMaxRows: 20,
  extractCellMaxChars: 2000,
  extractMaxChars: 12000,
  /** `after.read` / `after.extract` 失败面的 `code` / `reason` 字符界（与桥 failure 的 1000 同口径）。 */
  postCodeMaxChars: 64,
  postReasonMaxChars: 1000,
  note: "act 后的有界回读：url/counts/truncated 与既有形状逐字节一致；post:true 才追加 settled（仅 click/check，执行器稳定门实测）、region_text（主 frame，≤450）与 admitted（≤5 条 {label,hint}；hint 可照抄，ref 永不作动作地址），title 也只在 post:true 截断到 200——缺省 post 的形状与旧值不变；post:{read|extract} 才追加 after.read（读值 ≤2000、selector ≤300、attr ≤100；零命中 = ok:false, code:matched_zero）与 after.extract（≤20 行、每格 ≤2000、整块 ≤12000 字符；超限带 rows_truncated/cells_truncated），子块失败只体现在 after.read.ok:false / after.extract.ok:false，不翻转动作 ok",
} as const;


type AfterFace = "engine" | "bridge";
type AfterRule = Readonly<Record<string, unknown>> & { readonly id: string; readonly kind: string };
const AFTER_OMIT: unique symbol = Symbol("omit");
type AfterOmit = typeof AFTER_OMIT;

const afterIsObj = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const afterClipText = (text: string, max: number): string => {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  return `${text.slice(0, max - 1)}…`;
};
const afterRuleStr = (rule: AfterRule, key: string): string | undefined =>
  typeof rule[key] === "string" ? rule[key] as string : undefined;
const afterRuleMap = (rule: AfterRule, key: string): Readonly<Record<string, string>> | undefined => {
  const value = rule[key];
  if (!afterIsObj(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") return undefined;
    out[k] = v;
  }
  return out;
};

/* ----------------------------------------------------------- 声明式投影规格（after） */

const AFTER_ORDER: readonly string[] = ["url", "counts", "truncated", "title", "settled", "region_text", "admitted", "read", "extract"];
const AFTER_RULES: readonly AfterRule[] = [
  { id: "url", kind: "raw", source: "url", check: "string" },
  { id: "counts", kind: "raw", source: "counts", check: "object" },
  { id: "truncated", kind: "raw", source: "truncated", check: "boolean" },
  { id: "title", kind: "afterTitle", source: "title" },
  { id: "settled", kind: "afterSettled", source: "settled" },
  { id: "region_text", kind: "afterRegion", source: "region_text" },
  { id: "admitted", kind: "afterAdmitted", sourceByFace: { engine: "elements", bridge: "admitted" } },
  { id: "read", kind: "afterRead", source: "read" },
  { id: "extract", kind: "afterExtract", source: "extract" },
] as const;

function afterCap(key: string): number | null {
  const value = (SESSION_AFTER_CAP_TABLE as unknown as Record<string, unknown>)[key];
  return typeof value === "number" ? value : null;
}

const READ_WHATS: readonly string[] = ["text", "value", "count", "attr"];

/** `after.read`（引擎面：含 matched_zero 语义与 req 兜底；桥面：有界复制）。 */
export function projectPostRead(
  raw: Record<string, unknown>, face: AfterFace,
  req?: { what: string; selector: string; attr?: string },
): Record<string, unknown> | undefined {
  const valueCap = afterCap("readValueMaxChars") ?? 2000;
  const selectorCap = afterCap("readSelectorMaxChars") ?? 300;
  const attrCap = afterCap("readAttrMaxChars") ?? 100;
  const codeCap = afterCap("postCodeMaxChars") ?? 64;
  const reasonCap = afterCap("postReasonMaxChars") ?? 1000;
  if (face === "bridge") {
    const out: Record<string, unknown> = {};
    if (typeof raw["ok"] === "boolean") out["ok"] = raw["ok"];
    if (typeof raw["code"] === "string") out["code"] = afterClipText(raw["code"], codeCap);
    if (typeof raw["reason"] === "string") out["reason"] = afterClipText(raw["reason"], reasonCap);
    if (typeof raw["what"] === "string" && READ_WHATS.includes(raw["what"])) out["what"] = raw["what"];
    if (typeof raw["selector"] === "string") out["selector"] = afterClipText(raw["selector"], selectorCap);
    if (typeof raw["attr"] === "string") out["attr"] = afterClipText(raw["attr"], attrCap);
    const rawValue = raw["value"];
    if (typeof rawValue === "string") {
      out["value"] = afterClipText(rawValue, valueCap);
      if (rawValue.length > valueCap || raw["value_truncated"] === true) out["value_truncated"] = true;
    } else if (typeof rawValue === "number" && Number.isFinite(rawValue)) out["value"] = rawValue;
    else if (typeof rawValue === "boolean" || rawValue === null) out["value"] = rawValue;
    if (typeof raw["matched_count"] === "number" && Number.isFinite(raw["matched_count"])) {
      out["matched_count"] = Math.max(0, Math.round(raw["matched_count"]));
    }
    if (raw["matched_zero"] === true) out["matched_zero"] = true;
    return Object.keys(out).length === 0 ? undefined : out;
  }
  const what = typeof raw["what"] === "string" ? raw["what"] : (req?.what ?? "text");
  const rawSelector = typeof raw["selector"] === "string" ? raw["selector"] : (req?.selector ?? "");
  const selector = afterClipText(rawSelector, selectorCap);
  const attrRaw = typeof raw["attr"] === "string" ? raw["attr"] : req?.attr;
  const attr = attrRaw === undefined ? undefined : afterClipText(attrRaw, attrCap);
  if (raw["ok"] !== true) {
    return {
      ok: false,
      code: afterClipText(typeof raw["code"] === "string" ? raw["code"] : "post_read_failed", codeCap),
      reason: afterClipText(typeof raw["reason"] === "string" ? raw["reason"] : "post read failed", reasonCap),
      what, selector, ...(attr === undefined ? {} : { attr }),
    };
  }
  const matchedZero = raw["matched_zero"] === true && what !== "count";
  const rawValue = raw["value"];
  const valueTruncated = typeof rawValue === "string" && rawValue.length > valueCap;
  const value = typeof rawValue === "string" && valueTruncated ? afterClipText(rawValue, valueCap) : rawValue;
  return {
    ok: !matchedZero,
    ...(matchedZero ? { code: "matched_zero", reason: `post read ${what}(${afterClipText(req?.selector ?? "", 120)}) matched 0 elements` } : {}),
    what, selector, ...(attr === undefined ? {} : { attr }),
    value,
    ...(valueTruncated ? { value_truncated: true } : {}),
    ...(typeof raw["matched_count"] === "number" && Number.isFinite(raw["matched_count"])
      ? { matched_count: Math.max(0, Math.round(raw["matched_count"])) } : {}),
    ...(raw["matched_zero"] === true ? { matched_zero: true } : {}),
  };
}

interface BoundedRows { rows: Array<Record<string, unknown>>; rowsTruncated: boolean; cellsTruncated: boolean; }

/** 引擎 `after.extract` 的行投影（≤20 行/每格 ≤2000/整块 ≤12000；超限如实截断）。 */
function boundExtractRows(rawRows: readonly unknown[]): BoundedRows {
  const maxRows = afterCap("extractMaxRows") ?? 20;
  const cellChars = afterCap("extractCellMaxChars") ?? 2000;
  const maxChars = afterCap("extractMaxChars") ?? 12000;
  const rows: Array<Record<string, unknown>> = [];
  let rowsTruncated = false;
  let cellsTruncated = false;
  let used = 0;
  const budget = Math.max(0, maxChars - 4);
  const clipOne = (rawRow: Record<string, unknown>): { row: Record<string, unknown>; clipped: boolean } => {
    const row: Record<string, unknown> = {};
    let clipped = false;
    for (const [key, value] of Object.entries(rawRow)) {
      if (typeof value === "string" && value.length > cellChars) { row[key] = afterClipText(value, cellChars); clipped = true; }
      else if (typeof value === "string" || typeof value === "boolean" || value === null
        || (typeof value === "number" && Number.isFinite(value))) row[key] = value;
      else { row[key] = afterClipText(String(value), cellChars); clipped = true; }
    }
    return { row, clipped };
  };
  const clipTo = (row: Record<string, unknown>, cap: number): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) out[key] = typeof value === "string" ? afterClipText(value, cap) : value;
    return out;
  };
  for (const rawRow of rawRows) {
    if (rows.length >= maxRows) { rowsTruncated = true; break; }
    if (!afterIsObj(rawRow)) { rowsTruncated = true; continue; }
    const { row, clipped } = clipOne(rawRow);
    if (clipped) cellsTruncated = true;
    const size = JSON.stringify(row).length + 2;
    if (used + size > budget) {
      if (rows.length === 0) {
        const keys = Object.keys(row);
        let cap = Math.max(0, Math.floor(budget / Math.max(1, keys.length)));
        let shrunk = clipTo(row, cap);
        for (let i = 0; i < 8 && JSON.stringify(shrunk).length > budget && cap > 0; i += 1) {
          cap = Math.floor(cap / 2);
          shrunk = clipTo(row, cap);
        }
        rows.push(JSON.stringify(shrunk).length > budget ? {} : shrunk);
        cellsTruncated = true;
      }
      rowsTruncated = true;
      break;
    }
    rows.push(row);
    used += size;
  }
  return { rows, rowsTruncated, cellsTruncated };
}

/** 引擎 `after.extract`（`effectiveMaxItems` 缺省 20；显式 ≤500 仍受投影上界裁）。 */
export function projectPostExtractEngine(raw: Record<string, unknown>, effectiveMaxItems: number): Record<string, unknown> {
  const codeCap = afterCap("postCodeMaxChars") ?? 64;
  const reasonCap = afterCap("postReasonMaxChars") ?? 1000;
  if (raw["ok"] !== true) {
    return {
      ok: false,
      code: afterClipText(typeof raw["code"] === "string" ? raw["code"] : "post_extract_failed", codeCap),
      reason: afterClipText(typeof raw["reason"] === "string" ? raw["reason"] : "post extract failed", reasonCap),
      ...(typeof raw["error"] === "string" ? { error: afterClipText(raw["error"], codeCap) } : {}),
    };
  }
  const rawRows = Array.isArray(raw["rows"]) ? raw["rows"] as unknown[] : [];
  const bounded = boundExtractRows(rawRows);
  const blankRows = bounded.rowsTruncated
    ? bounded.rows.filter((row) => Object.values(row).every((v) => String(v ?? "").trim() === "")).length
    : typeof raw["blank_rows"] === "number" ? raw["blank_rows"]
      : bounded.rows.filter((row) => Object.values(row).every((v) => String(v ?? "").trim() === "")).length;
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
      ? { has_more: bounded.rowsTruncated ? true : raw["has_more"] } : {}),
    ...(bounded.rowsTruncated ? { rows_truncated: true } : {}),
    ...(bounded.cellsTruncated ? { cells_truncated: true } : {}),
  };
}

/** 桥 `after.extract` 的有界复制（行/格/整块 caps；发生在桥面的裁剪如实标）；空对象 → undefined。 */
export function projectPostExtractBridge(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const maxRows = afterCap("extractMaxRows") ?? 20;
  const cellChars = afterCap("extractCellMaxChars") ?? 2000;
  const maxChars = afterCap("extractMaxChars") ?? 12000;
  const codeCap = afterCap("postCodeMaxChars") ?? 64;
  const reasonCap = afterCap("postReasonMaxChars") ?? 1000;
  const out: Record<string, unknown> = {};
  if (typeof raw["ok"] === "boolean") out["ok"] = raw["ok"];
  if (typeof raw["code"] === "string") out["code"] = afterClipText(raw["code"], codeCap);
  if (typeof raw["reason"] === "string") out["reason"] = afterClipText(raw["reason"], reasonCap);
  if (typeof raw["error"] === "string") out["error"] = afterClipText(raw["error"], codeCap);
  let rowsTruncated = raw["rows_truncated"] === true;
  let cellsTruncated = raw["cells_truncated"] === true;
  if (Array.isArray(raw["rows"])) {
    const rows: Array<Record<string, unknown>> = [];
    let used = 0;
    for (const entry of raw["rows"]) {
      if (rows.length >= maxRows) { rowsTruncated = true; break; }
      if (!afterIsObj(entry)) continue;
      const row: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(entry)) {
        if (typeof value === "string") {
          const clipped = afterClipText(value, cellChars);
          if (clipped.length !== value.length) cellsTruncated = true;
          row[key] = clipped;
        } else if (typeof value === "number" && Number.isFinite(value)) row[key] = value;
        else if (typeof value === "boolean" || value === null) row[key] = value;
      }
      const size = JSON.stringify(row).length + 2;
      if (used + size > maxChars - 2) { rowsTruncated = true; break; }
      rows.push(row);
      used += size;
    }
    out["rows"] = rows;
  }
  const copyInt = (key: string, min: number): void => {
    const value = raw[key];
    if (typeof value === "number" && Number.isFinite(value)) out[key] = Math.max(min, Math.round(value));
  };
  copyInt("count", 0);
  if (typeof raw["capped"] === "boolean") out["capped"] = raw["capped"];
  copyInt("max_items", 1);
  copyInt("blank_rows", 0);
  if (typeof raw["settled"] === "boolean") out["settled"] = raw["settled"];
  if (typeof raw["settle_reason"] === "string") out["settle_reason"] = afterClipText(raw["settle_reason"], codeCap);
  if (typeof raw["scroll_settled"] === "boolean") out["scroll_settled"] = raw["scroll_settled"];
  copyInt("offset", 0);
  copyInt("total", 0);
  if (typeof raw["has_more"] === "boolean") out["has_more"] = raw["has_more"];
  if (rowsTruncated) out["rows_truncated"] = true;
  if (cellsTruncated) out["cells_truncated"] = true;
  return Object.keys(out).length === 0 ? undefined : out;
}

function afterAdmitted(rule: AfterRule, raw: Record<string, unknown>, face: AfterFace, post: boolean): unknown | AfterOmit {
  if (!post) return AFTER_OMIT;
  const count = afterCap("admittedMaxItems") ?? 5;
  const labelCap = afterCap("admittedLabelMaxChars") ?? 40;
  const hintCap = afterCap("admittedHintMaxChars") ?? 200;
  const sourceMap = afterRuleMap(rule, "sourceByFace");
  const source = sourceMap?.[face] ?? afterRuleStr(rule, "source") ?? "admitted";
  const value = raw[source];
  if (!Array.isArray(value)) return AFTER_OMIT;
  const rows: Array<{ label: string; hint: string }> = [];
  if (face === "engine") {
    for (const entry of value) {
      if (rows.length >= count) break;
      if (!afterIsObj(entry) || entry["admitted"] !== true) continue;
      const candidates = Array.isArray(entry["hint_candidates"]) ? entry["hint_candidates"] as unknown[] : [];
      const hint = candidates.find((h): h is string => typeof h === "string" && h.trim() !== "");
      if (hint === undefined) continue;
      const label = String(entry["label"] ?? entry["text"] ?? "").trim();
      if (label === "") continue;
      rows.push({ label: afterClipText(label, labelCap), hint: afterClipText(hint, hintCap) });
    }
  } else {
    for (const entry of value) {
      if (rows.length >= count) break;
      if (!afterIsObj(entry) || typeof entry["label"] !== "string" || typeof entry["hint"] !== "string") continue;
      rows.push({ label: afterClipText(entry["label"], labelCap), hint: afterClipText(entry["hint"], hintCap) });
    }
  }
  return rows.length === 0 ? AFTER_OMIT : rows;
}

function applyAfterRule(rule: AfterRule, raw: Record<string, unknown>, face: AfterFace, post: boolean): unknown | AfterOmit {
  const sourceMap = afterRuleMap(rule, "sourceByFace");
  const source = sourceMap?.[face] ?? afterRuleStr(rule, "source") ?? rule.id;
  const value = raw[source];
  switch (rule.kind) {
    case "raw": {
      const check = afterRuleStr(rule, "check") ?? "defined";
      if (check === "string") return typeof value === "string" ? value : AFTER_OMIT;
      if (check === "object") return afterIsObj(value) ? value : AFTER_OMIT;
      if (check === "boolean") return typeof value === "boolean" ? value : AFTER_OMIT;
      return value === undefined ? AFTER_OMIT : value;
    }
    case "afterTitle": {
      if (typeof value !== "string") return AFTER_OMIT;
      const cap = afterCap("titleMaxChars") ?? 200;
      return post ? afterClipText(value, cap) : value;
    }
    case "afterSettled": {
      if (!post || !afterIsObj(value)) return AFTER_OMIT;
      if (face === "engine") {
        return { settled: value["settled"] === true, waited_ms: value["waited_ms"], mutations: value["mutations"] };
      }
      if (typeof value["settled"] !== "boolean") return AFTER_OMIT;
      const waited = Number(value["waited_ms"]);
      const mutations = Number(value["mutations"]);
      if (!Number.isFinite(waited) || !Number.isFinite(mutations)) return AFTER_OMIT;
      return {
        settled: value["settled"], waited_ms: Math.max(0, Math.round(waited)),
        mutations: Math.max(0, Math.round(mutations)),
      };
    }
    case "afterRegion": {
      if (!post || typeof value !== "string") return AFTER_OMIT;
      return afterClipText(value, afterCap("regionTextMaxChars") ?? 450);
    }
    case "afterAdmitted": return afterAdmitted(rule, raw, face, post);
    // 引擎面直通前提：runActPost 已在动作后把 read/extract 子块经 projectPostRead/ExtractEngine 投影
    // （形状 + 有界 + value_truncated 等事实已就位）。此处只做 {...value} 拷贝，不能二次投影——
    // 重投影会按原始长度重算 truncated 并覆盖已投影事实。verify-session-protocol 有逐字节直通断言。
    case "afterRead": {
      if (!afterIsObj(value)) return AFTER_OMIT;
      return face === "engine" ? { ...value } : (projectPostRead(value, "bridge") ?? AFTER_OMIT);
    }
    case "afterExtract": {
      if (!afterIsObj(value)) return AFTER_OMIT;
      if (face === "engine") return { ...value };
      const projected = projectPostExtractBridge(value);
      return projected === undefined ? AFTER_OMIT : projected;
    }
    default: return AFTER_OMIT;
  }
}

/** `after` 共用 projector：`face` 选择引擎/桥面语义；`post` 控制 post:true 追加键。 */
export function projectAfter(
  raw: unknown, face: AfterFace, opts: { post?: boolean } = {},
): Record<string, unknown> | undefined {
  if (!afterIsObj(raw)) return undefined;
  const post = opts.post === true;
  const rules = new Map(AFTER_RULES.map((rule) => [rule.id, rule]));
  const out: Record<string, unknown> = {};
  for (const id of AFTER_ORDER) {
    const rule = rules.get(id);
    if (rule === undefined) continue;
    const value = applyAfterRule(rule, raw, face, post);
    if (value === AFTER_OMIT) continue;
    out[id] = value;
  }
  return out;
}

/** 桥/引擎共用的投影入口集合（生成物只发布本对象与源导出，便于行为探针调用）。 */
export const SESSION_AFTER_PROJECTION_SPEC = {
  caps: SESSION_AFTER_CAP_TABLE,
  rules: AFTER_RULES,
  order: AFTER_ORDER,
} as const;

/** 桥/引擎共用的 after 投影入口集合。 */
export const SESSION_AFTER_PROJECTION = {
  projectAfter,
  projectPostRead,
  projectPostExtractEngine,
  projectPostExtractBridge,
} as const;
