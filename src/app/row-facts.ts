/**
 * L1 候选事实的**端口实现**（应用层，领域无关）：按 ref 找到候选所在的「一行」容器、读其
 * innerText，再按**调用方声明的 spec** 抽字段（封闭词汇见 `row-facts-spec.ts`）。
 *
 * 本文件不含任何业务字段名或业务正则——时刻/金额/关键词这类业务键只出现在声明里（应用
 * `meta` 或 Agent 的 `drive.row_facts`）。共享层只做「取行文本 + 通用抽取」。
 *
 * 数据来源：抽池时每个候选都盖了 `data-dshref=<实例>-<ref>` 章（引擎提取期内部句柄；
 * 章语义的契约化收口见 `docs/BACKLOG.md` #23）。
 *
 * 失败语义：未声明 / 读不到 / 无 ref / evaluate 抛错 = null（引擎按「端口没产出」处理，
 * 请求体形状与既有路径逐字节不变）。**何时真被调用**由声明与引擎档位共同决定：
 * 未声明 = 端口根本不注册；声明了也只在「同质候选」或「闸门低置信」时取一次。
 */
import type { AnyPage } from "../engine/executor.ts";
import { formatRowFacts, type RowFactsSpec } from "./row-facts-spec.ts";

/** 行容器的缺省判定（可被 spec.row 覆盖）：≥2 个 time 片段、文本 12..200 字符、向上爬 8 层。 */
const ROW_DEFAULTS = { minTimes: 2, minChars: 12, maxChars: 200, climb: 8 } as const;

interface RowProbe {
  refs: string[];
  minTimes: number;
  minChars: number;
  maxChars: number;
  climb: number;
}

/** 页内执行体（被序列化后送进页面，因此 DOM 全局只能经 globalThis 取）。 */
const EXTRACT_ROWS = (arg: RowProbe): Record<string, string> => {
  const doc = (globalThis as unknown as {
    document: {
      querySelectorAll(sel: string): ArrayLike<{
        getAttribute(name: string): string | null;
        innerText?: string;
        parentElement?: unknown;
      }>;
    };
  }).document;
  // 章值形如 af5-e0；端口只认 ref 尾段，不假设前缀。
  const byRef = new Map<string, { innerText?: string; parentElement?: unknown }>();
  const stamped = doc.querySelectorAll("[data-dshref]");
  for (let i = 0; i < stamped.length; i += 1) {
    const node = stamped[i]!;
    const stamp = node.getAttribute("data-dshref") ?? "";
    if (stamp === "") continue;
    const tail = stamp.slice(stamp.lastIndexOf("-") + 1);
    if (tail !== "") byRef.set(tail, node);
  }
  const out: Record<string, string> = {};
  for (const ref of arg.refs) {
    const el = byRef.get(ref);
    if (el === undefined) continue;
    let node: { innerText?: string; parentElement?: unknown } | null = el;
    let picked = "";
    for (let i = 0; i < arg.climb && node !== null; i += 1) {
      const text = String(node.innerText ?? "").replace(/\s+/g, " ").trim();
      const times = text.match(/\d{1,2}:\d{2}/g) ?? [];
      if (times.length >= arg.minTimes && text.length >= arg.minChars && text.length <= arg.maxChars) {
        picked = text;
        break;
      }
      node = (node.parentElement as typeof node) ?? null;
    }
    if (picked !== "") out[ref] = picked;
  }
  return out;
};

/** 端口入口：ref → 有界一行事实（按 spec 抽字段；无产出 = null）。 */
export async function rowFactsOf(
  page: AnyPage, refs: readonly string[], spec: RowFactsSpec,
): Promise<Record<string, string> | null> {
  if (refs.length === 0) return null;
  const row = spec.row ?? {};
  const probe: RowProbe = {
    refs: [...refs],
    minTimes: row.minTimes ?? ROW_DEFAULTS.minTimes,
    minChars: row.minChars ?? ROW_DEFAULTS.minChars,
    maxChars: row.maxChars ?? ROW_DEFAULTS.maxChars,
    climb: row.climb ?? ROW_DEFAULTS.climb,
  };
  let raw: Record<string, string> | null = null;
  try {
    const evaluator = page as unknown as {
      evaluate<T>(fn: (arg: RowProbe) => T, arg: RowProbe): Promise<T>;
    };
    raw = await evaluator.evaluate(EXTRACT_ROWS, probe);
  } catch {
    return null;
  }
  if (raw === null) return null;
  const out: Record<string, string> = {};
  for (const [ref, text] of Object.entries(raw)) {
    if (typeof text !== "string" || text.trim() === "") continue;
    const line = formatRowFacts(text, spec);
    if (line !== "") out[ref] = line;
  }
  return Object.keys(out).length === 0 ? null : out;
}
