import { Buffer } from "node:buffer";
/**
 * 声明式意图约束的**观测求值**（W-INTENT-1a）。
 *
 * 引擎只判断“声明约束 vs 页面已类型化的事实”，不判断“4.5 是否接近 4.6”，也不改任何动作。
 * 三种状态必须显式：enforced / violated / undecidable——无法判定不能静默当成满足。
 */
import type { AnyPage } from "../engine/executor.ts";

export type PilotIntentOp = "gt" | "gte" | "lt" | "lte" | "eq" | "in";
export type PilotIntentParse = "number_max" | "number_min" | "text";

/** 值只来自声明的 selector/attr/regex 类抽取，不从 label 自由文本推断。 */
export interface PilotIntentProbe {
  selector: string;
  attr?: string;
  parse?: PilotIntentParse;
  /** 页面实际单位/币种；与约束不一致 = undecidable，不做换算。 */
  unit?: string;
  currency?: string;
}

export interface PilotIntentConstraint {
  key: string;
  op: PilotIntentOp;
  value: number | string;
  unit?: string;
  currency?: string;
  probe: PilotIntentProbe;
}

export interface PilotIntentSpec {
  constraints: PilotIntentConstraint[];
}

export interface PilotIntentConstraintFact {
  key: string;
  status: "enforced" | "violated" | "undecidable";
  requested: string;
  observed: string | null;
  reason?: "probe_missing" | "parse_failed" | "probe_timeout" | "unit_mismatch" | "currency_mismatch";
}

export interface PilotIntentResult {
  status: "enforced" | "violated" | "undecidable";
  constraints: PilotIntentConstraintFact[];
}

function numbersOf(text: string): number[] {
  // 范围连字符（1-100）不是负号：只在前面不是数字/小数点时把 `-` 当符号。
  // 只把“数字后紧跟的 -”当范围分隔；词首/空白后的 - 仍是负号。
  const normalized = text.replace(/(\d)\s*-\s*(?=\d)/g, "$1 ");
  return [...normalized.matchAll(/-?\d+(?:\.\d+)?/g)]
    .map((m) => Number(m[0])).filter((n) => Number.isFinite(n));
}

/** 声明形状/闭集/上限校验；非法声明在开浏览器前 config_error。 */
export function pilotIntentProblem(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "intent must be an object";
  const spec = raw as Record<string, unknown>;
  const constraints = spec["constraints"];
  if (!Array.isArray(constraints) || constraints.length === 0) return "intent.constraints must be a non-empty array";
  if (constraints.length > 8) return "intent.constraints supports at most 8 entries";
  for (const [i, item] of constraints.entries()) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return `intent.constraints[${i}] must be an object`;
    const c = item as Record<string, unknown>;
    if (typeof c["key"] !== "string" || c["key"].trim() === "" || c["key"].length > 40) return `intent.constraints[${i}].key must be 1..40 chars`;
    if (!["gt", "gte", "lt", "lte", "eq", "in"].includes(String(c["op"]))) return `intent.constraints[${i}].op is not a closed value`;
    if (typeof c["value"] !== "number" && typeof c["value"] !== "string") return `intent.constraints[${i}].value must be number|string`;
    if (typeof c["value"] === "string" && c["value"].length > 200) return `intent.constraints[${i}].value must be ≤200 chars`;
    for (const k of ["unit", "currency"] as const) {
      if (c[k] !== undefined && (typeof c[k] !== "string" || c[k].length > 40)) return `intent.constraints[${i}].${k} must be a string ≤40 chars`;
    }
    const probe = c["probe"];
    if (typeof probe !== "object" || probe === null || Array.isArray(probe)) return `intent.constraints[${i}].probe must be an object`;
    const p = probe as Record<string, unknown>;
    if (typeof p["selector"] !== "string" || p["selector"].trim() === "" || p["selector"].length > 300) return `intent.constraints[${i}].probe.selector must be 1..300 chars`;
    if (p["parse"] !== undefined && !["number_max", "number_min", "text"].includes(String(p["parse"]))) return `intent.constraints[${i}].probe.parse is not a closed value`;
    for (const k of ["attr", "unit", "currency"] as const) {
      if (p[k] !== undefined && (typeof p[k] !== "string" || p[k].length > 40)) return `intent.constraints[${i}].probe.${k} must be a string ≤40 chars`;
    }
  }
  return null;
}

function errText(e: unknown): string { return e instanceof Error ? e.message : String(e); }

function requestedOf(c: PilotIntentConstraint): string {
  return `${c.op} ${String(c.value)}${c.unit === undefined ? "" : ` ${c.unit}`}${c.currency === undefined ? "" : ` ${c.currency}`}`.trim();
}

/** 读一个 probe 的原值；页面/选择器缺失 = null（不是空串）。 */
async function readProbe(page: AnyPage, p: PilotIntentProbe): Promise<string | null> {
  const call = page.evaluate((arg: { selector: string; attr?: string }) => {
    const doc = (globalThis as unknown as { document: { querySelector(s: string): { textContent: string | null; getAttribute(a: string): string | null } | null } }).document;
    const el = doc.querySelector(arg.selector);
    if (el === null) return null;
    return arg.attr === undefined || arg.attr === "" ? (el.textContent ?? "") : el.getAttribute(arg.attr);
  }, { selector: p.selector, ...(p.attr === undefined ? {} : { attr: p.attr }) }) as Promise<string | null>;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("probe_timeout")), 5_000);
  });
  let raw: string | null;
  try { raw = await Promise.race([call, timeout]); } finally { if (timer !== null) clearTimeout(timer); }
  return raw === null ? null : raw.slice(0, 200);
}

function decide(c: PilotIntentConstraint, raw: string | null): PilotIntentConstraintFact {
  const requested = requestedOf(c);
  if (raw === null) return { key: c.key, status: "undecidable", requested, observed: null, reason: "probe_missing" };
  if (c.currency !== undefined && c.probe.currency !== c.currency) {
    return { key: c.key, status: "undecidable", requested, observed: raw, reason: "currency_mismatch" };
  }
  if (c.unit !== undefined && c.probe.unit !== c.unit) {
    return { key: c.key, status: "undecidable", requested, observed: raw, reason: "unit_mismatch" };
  }
  const parse = c.probe.parse ?? (typeof c.value === "number" ? "number_max" : "text");
  if (parse === "text") {
    if (c.op !== "eq" && c.op !== "in") return { key: c.key, status: "undecidable", requested, observed: raw, reason: "parse_failed" };
    const hit = c.op === "eq" ? raw.trim() === String(c.value)
      : String(c.value).split(",").map((s) => s.trim()).includes(raw.trim());
    return { key: c.key, status: hit ? "enforced" : "violated", requested, observed: raw };
  }
  if (c.op === "in") return { key: c.key, status: "undecidable", requested, observed: raw, reason: "parse_failed" };
  const nums = numbersOf(raw);
  if (nums.length === 0) return { key: c.key, status: "undecidable", requested, observed: raw, reason: "parse_failed" };
  const observed = parse === "number_max" ? Math.max(...nums) : Math.min(...nums);
  const want = Number(c.value);
  const hit = c.op === "gt" ? observed > want
    : c.op === "gte" ? observed >= want
      : c.op === "lt" ? observed < want
        : c.op === "lte" ? observed <= want
          : c.op === "eq" ? observed === want
            : false;
  return { key: c.key, status: hit ? "enforced" : "violated", requested, observed: raw.slice(0, 200) };
}

/** 求值全部声明约束；无约束 = enforced（调用方不声明时根本不调用）。 */
export async function evaluateIntent(spec: PilotIntentSpec, page: AnyPage): Promise<PilotIntentResult> {
  const constraints: PilotIntentConstraintFact[] = [];
  for (const c of spec.constraints) {
    let raw: string | null = null;
    try { raw = await readProbe(page, c.probe); } catch (e) {
      constraints.push({
        key: c.key, status: "undecidable", requested: requestedOf(c), observed: null,
        reason: errText(e).includes("probe_timeout") ? "probe_timeout" : "probe_missing",
      });
      continue;
    }
    constraints.push(decide(c, raw));
  }
  const status = constraints.some((c) => c.status === "violated") ? "violated"
    : constraints.some((c) => c.status === "undecidable") ? "undecidable" : "enforced";
  return { status, constraints };
}

/** 有界投影：只接受声明/结果形状；超限裁剪，非法返回 null。 */
export function projectPilotIntent(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const status = obj["status"];
  if (status !== "enforced" && status !== "violated" && status !== "undecidable") return null;
  if (!Array.isArray(obj["constraints"])) return null;
  const constraints: Array<Record<string, unknown>> = [];
  for (const row of obj["constraints"].slice(0, 8)) {
    if (typeof row !== "object" || row === null) continue;
    const r = row as Record<string, unknown>;
    const st = r["status"];
    if (typeof r["key"] !== "string" || typeof st !== "string") continue;
    if (st !== "enforced" && st !== "violated" && st !== "undecidable") continue;
    const next = {
      key: r["key"].slice(0, 40), status: st,
      requested: typeof r["requested"] === "string" ? r["requested"].slice(0, 80) : "",
      observed: typeof r["observed"] === "string" ? r["observed"].slice(0, 80) : null,
      ...(typeof r["reason"] === "string" ? { reason: r["reason"].slice(0, 40) } : {}),
    };
    const trial = { status, constraints: [...constraints, next] };
    if (Buffer.byteLength(JSON.stringify(trial), "utf8") > 600) break;
    constraints.push(next);
  }
  return { status, constraints };
}
