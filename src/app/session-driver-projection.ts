/**
 * 会话响应的**有界投影**（`amber session` 的 pilot 驾驶面）：交接块/事件的白名单、文本与条数
 * 上限、捕获式 sink。与 `session-driver.ts` 的生命周期状态机分开成文件——这里全是纯函数与单层
 * 包装，拆出只为守单文件行数硬上限，**投影口径不变**（键集、上限、顺序与拆前逐字节一致）。
 *
 * 三条硬约束：不回池/候选/槽值、每条事件带 `pilot:true`、超过单条上限时退化为「类型 + 截断
 * 标记」而不是把大对象塞进响应；交接块 evidence 超限退化为键名清单（保现场定位键）。
 */
import { clipText } from "../support/text.ts";
import { PILOT_ABSTAIN_REASON_MAX_CHARS, SESSION_HANDOFF_CAP_TABLE } from "../support/session-contract.ts";
import { projectEffectivePolicy } from "./pilot-policy.ts";
import { projectPilotIntent } from "./pilot-intent.ts";
import { isObj, nonEmpty } from "./session-runtime-contract.ts";
import { routeFactsOf } from "./pilot-handoff.ts";
import { progressLineOf } from "./pilot-progress.ts";
import type { PilotHandoff } from "./pilot-contract.ts";
import type { PilotSink } from "./pilot-runtime-state.ts";

/** 事件缓冲上限与单条上限（会话响应里的事件是**有界证据**，不是完整轨迹）。 */
const MAX_EVENT_COUNT = 40;
const MAX_EVENT_BYTES = 2048;
const MAX_TEXT = 200;
const MAX_WHY = 400;
const MAX_HANDOFF_EVIDENCE_CHARS = 900;

/** 未知值先按字符串强转再截断（截断语义唯一出处 = support/text.ts 的 `clipText`）。 */
const clip = (v: unknown, max = MAX_TEXT): string => {
  const text = typeof v === "string" ? v : String(v ?? "");
  return clipText(text, max);
};

/**
 * 本段**既没声明 `final_signal` 也没声明 `expect_arrival`** 时的警告：这一段跑完也没有完成裁决
 * （完成只认信号）。只进摘要文本——不新增键、不新增停因、不改执行行为。
 */
export const COMPLETION_UNJUDGED_WARNING =
  "本段未声明 final_signal / expect_arrival：无法裁决完成（完成只认信号；声明 final_signal 后 finish 验信号才会 pass）";

/**
 * 带警告的摘要总长界 = 交接表 `why_stuck.summary` 的 **bridge** 列：警告句被桥面裁掉就到不了
 * 调用方，所以宁可截摘要本身，不截警告（引擎列 400 仍是不裁剪的硬界）。
 */
const UNJUDGED_SUMMARY_MAX =
  SESSION_HANDOFF_CAP_TABLE.find((row) => row.field === "why_stuck.summary")?.bridge ?? MAX_WHY;
const UNJUDGED_SEPARATOR = " — ";

/** 摘要尾句接警告：先给警告腾出界（截断标记 `…` 与分隔符都算进界内）。 */
function summaryWithUnjudgedWarning(summary: string): string {
  const room = UNJUDGED_SUMMARY_MAX - COMPLETION_UNJUDGED_WARNING.length - UNJUDGED_SEPARATOR.length;
  const base = summary.length <= room ? summary : `${summary.slice(0, Math.max(0, room - 1))}…`;
  return `${base}${UNJUDGED_SEPARATOR}${COMPLETION_UNJUDGED_WARNING}`;
}

/** pilot_end 摘要里值得回给会话的字段（其余键不进事件投影）。 */
const PILOT_END_KEYS = [
  "ok", "verified", "proof", "degraded", "effective_policy", "intent", "retries", "abstains", "precondition_named", "supervision", "stop_code", "steps", "max_steps", "conf_floor", "model_asks", "rule_picks", "model_picks",
  "handoffs", "fallbacks", "driver", "aborted", "failed_asks", "cache", "url", "attached",
  "expect_url", "out_dir", "code", "reason", "last_error",
] as const;

/** weak_picks 有界投影（≤6：step/target/conf/picked_by；只报票面事实，不判优劣）。 */
function projectWeakPicks(picks: PilotHandoff["weak_picks"]): Array<Record<string, unknown>> {
  return (picks ?? []).slice(0, 6).map((p) => ({
    step: p.step, target: clip(p.target, 120), conf: p.conf, picked_by: p.picked_by,
  }));
}

/** 交接事实（停因专属事实 + 现场定位键）的文本上限（与 `SESSION_HANDOFF_CAP_TABLE` 的 engine 列同一界）。 */
const MAX_HANDOFF_FACT_TEXT = 300;

/** 低置信 top-k 的投影上界（条数 / ref / label；与 `SESSION_HANDOFF_CAP_TABLE` 的 engine 列同界）。 */
const MAX_HANDOFF_TOP_K = 5;
const MAX_TOP_K_REF_CHARS = 24;
const MAX_TOP_K_LABEL_CHARS = 40;

/** 被排除 frame 的投影上界（条数 / 单条 origin 字符；与 `SESSION_HANDOFF_CAP_TABLE` 的 engine 列同界）。 */
const MAX_FRAME_EXCLUSIONS = 8;
const MAX_FRAME_ORIGIN_CHARS = 120;

/**
 * 被排除 frame 的有界投影（`started` 事件与交接块**共用**，两个入口同一形状）。
 *
 * 只认结构完整的行（`index` 是数字），`origin` 按表界裁剪；空数组/非数组/全是被丢弃的
 * 畸形行 = `undefined`，调用方据此**不出现该键**（无排除帧时旧形状逐字节不变）。
 */
export function projectFrameExclusions(raw: unknown): PilotHandoff["frames_excluded"] {
  if (!Array.isArray(raw)) return undefined;
  const out: Array<{ origin: string; index: number }> = [];
  for (const item of raw) {
    if (out.length >= MAX_FRAME_EXCLUSIONS) break;
    if (!isObj(item) || typeof item["index"] !== "number" || !Number.isFinite(item["index"])) continue;
    out.push({ origin: clip(item["origin"], MAX_FRAME_ORIGIN_CHARS), index: item["index"] });
  }
  return out.length === 0 ? undefined : out;
}

/**
 * 停因专属事实的顶层投影（无事实 = 键不出现，非对应停因的交接形状逐字节不变）。
 *
 * 文本项按表界裁剪；整数项按**固定键**重建（只认 `pool_size`/`asks` 与
 * `pool_size`/`forbidden`/`empty_labels`，多出的键不进投影），形状因此恒为紧凑形。
 */
function projectStopFacts(h: PilotHandoff): Record<string, unknown> {
  return {
    ...(typeof h.nav_error === "string" ? { nav_error: clip(h.nav_error, MAX_HANDOFF_FACT_TEXT) } : {}),
    ...(typeof h.off_envelope === "string" ? { off_envelope: clip(h.off_envelope, MAX_HANDOFF_FACT_TEXT) } : {}),
    ...(isObj(h.model_abstain)
      ? { model_abstain: { pool_size: h.model_abstain.pool_size, asks: h.model_abstain.asks } } : {}),
    ...(Array.isArray(h.top_k) && h.top_k.length > 0
      ? {
        top_k: h.top_k.slice(0, MAX_HANDOFF_TOP_K).map((p) => ({
          ref: clip(p.ref, MAX_TOP_K_REF_CHARS),
          label: clip(p.label, MAX_TOP_K_LABEL_CHARS),
          score: Math.round(p.score * 1000) / 1000,
        })),
      }
      : {}),
    ...(isObj(h.observation)
      ? { observation: { pool_size: h.observation.pool_size, forbidden: h.observation.forbidden, empty_labels: h.observation.empty_labels } }
      : {}),
  };
}

/**
 * 现场定位键的顶层投影（`expect_url` / `needs_value` / `resume_hint`）：无事实 = 键不出现
 * （其它情形的交接形状逐字节不变）。
 *
 * 文本按表界裁剪；对象按**固定键**重建（`needs_value` 三键全在才投影、`resume_hint` 只认
 * `missed:true`），多出的键不进投影——引擎不补桥也不补，形状因此恒为紧凑形。
 */
function projectLocatorFacts(h: PilotHandoff): Record<string, unknown> {
  const need = h.needs_value;
  const missed = h.resume_hint;
  const needComplete = isObj(need)
    && typeof need.target === "string" && typeof need.key === "string" && typeof need.ref === "string";
  const missedComplete = isObj(missed) && missed.missed === true && typeof missed.hint === "string";
  return {
    ...(typeof h.expect_url === "string" ? { expect_url: clip(h.expect_url, MAX_HANDOFF_FACT_TEXT) } : {}),
    ...(needComplete
      ? { needs_value: {
        target: clip(need.target, MAX_HANDOFF_FACT_TEXT),
        key: clip(need.key, MAX_HANDOFF_FACT_TEXT),
        ref: clip(need.ref, MAX_HANDOFF_FACT_TEXT),
      } }
      : {}),
    ...(missedComplete
      ? { resume_hint: { hint: clip(missed.hint, MAX_HANDOFF_FACT_TEXT), missed: true } }
      : {}),
  };
}

/** 现场事实三项的投影上界（账本条数 / 禁选条数；与 `SESSION_HANDOFF_CAP_TABLE` 的 engine 列同界）。 */
const MAX_HANDOFF_LEDGER = 8;
const MAX_HANDOFF_FORBIDDEN = 40;

/** 账本行（结构完整才进投影；缺键的行不补默认值）。 */
function isLedgerRow(v: unknown): v is { desc: string; tries: number; last_outcome: string } {
  return isObj(v) && typeof v["desc"] === "string"
    && typeof v["tries"] === "number" && Number.isFinite(v["tries"])
    && typeof v["last_outcome"] === "string";
}

/** 池窗口事实（三键齐全且类型正确才进投影）。 */
function isPoolWindow(v: unknown): v is { cap: number; pool_size: number; at_cap: boolean } {
  return isObj(v) && typeof v["cap"] === "number" && Number.isFinite(v["cap"])
    && typeof v["pool_size"] === "number" && Number.isFinite(v["pool_size"])
    && typeof v["at_cap"] === "boolean";
}

/**
 * 现场事实三项（账本 / 禁选 / 池窗口）的顶层投影：无事实 = 键不出现。
 *
 * 只重建登记的固定键（账本三键、池窗口三键），结构不完整的行/对象不进投影（不补默认值）；
 * 条数按表界截断。文本项在生成侧已有界（账本摘要是驾驶目标的有界投影、禁选 ref 是池键），
 * 引擎不再设字符界。
 */
function projectLiftedFacts(h: PilotHandoff): Record<string, unknown> {
  // 交接块也可能来自事件行的未知 JSON（`projectEvent` 的强转），三项都做结构校验。
  const ledger = Array.isArray(h.ledger)
    ? h.ledger.filter(isLedgerRow).slice(0, MAX_HANDOFF_LEDGER)
      .map((e) => ({ desc: e.desc, tries: e.tries, last_outcome: e.last_outcome }))
    : [];
  const forbidden = Array.isArray(h.forbidden)
    ? h.forbidden.filter((r): r is string => typeof r === "string").slice(0, MAX_HANDOFF_FORBIDDEN)
    : null;
  const w = h.pool_window;
  const window = isPoolWindow(w) ? { cap: w.cap, pool_size: w.pool_size, at_cap: w.at_cap } : null;
  return {
    ...(ledger.length === 0 ? {} : { ledger }),
    ...(forbidden === null ? {} : { forbidden }),
    ...(window === null ? {} : { pool_window: window }),
  };
}

/**
 * evidence 超限退化后的键名清单（≤8 条）。
 *
 * 优先保留**停驶现场定位键**（存在就留），再按 evidence 的原插入序补足；输出仍按原插入序，
 * 所以未超限的投影逐字节不变，超限时的键序也不引入新的排列语义。
 */
const EVIDENCE_LOCATOR_KEYS: readonly string[] = ["off_envelope", "expect_url", "needs_value", "resume_hint", "internal_error"];
const EVIDENCE_KEY_LIMIT = 8;

function boundedEvidenceKeys(evidence: Record<string, unknown>): string[] {
  const present = Object.keys(evidence);
  const pinned = present.filter((k) => EVIDENCE_LOCATOR_KEYS.includes(k));
  const rest = present.filter((k) => !pinned.includes(k));
  const picked = new Set([...pinned, ...rest.slice(0, Math.max(0, EVIDENCE_KEY_LIMIT - pinned.length))]);
  return present.filter((k) => picked.has(k)).slice(0, EVIDENCE_KEY_LIMIT);
}

/**
 * 交接块的有界投影：只保留 caps 表登记的字段（`SESSION_HANDOFF_CAP_TABLE`）；evidence 超限退化为键名清单。
 *
 * 键名清单**保现场**：优先留能定位停驶原因的键（越界落地页 / 期望页 / 未决值 / 落空点名），
 * 其余按原序补足。纯按插入序截前 8 键会把越界落地 URL 这类现场事实切掉——键序是实现细节，
 * 停驶现场不是（`off_envelope` 在 evidence 里恰是第 9 个键）。
 *
 * `unjudged = true`（调用方声明面：本段既无 `final_signal` 也无 `expect_arrival`）时，摘要尾句
 * 接 `COMPLETION_UNJUDGED_WARNING`；键集不变，其余字段逐字节不变。缺省 false = 旧形状。
 */
export function projectHandoff(h: PilotHandoff, unjudged = false): Record<string, unknown> {
  const why = h.why_stuck;
  const evidence = why.evidence ?? {};
  let boundedEvidence: Record<string, unknown> = evidence;
  try {
    if (JSON.stringify(evidence).length > MAX_HANDOFF_EVIDENCE_CHARS) {
      boundedEvidence = { truncated: true, keys: boundedEvidenceKeys(evidence) };
    }
  } catch {
    boundedEvidence = {};
  }
  const refs = h.evidence_refs ?? {};
  const frames = projectFrameExclusions(h.frames_excluded);
  const summary = clip(why.summary, MAX_WHY);
  return {
    stop_code: h.stop_code,
    ...(h.low_confidence_kind === undefined ? {} : { low_confidence_kind: h.low_confidence_kind }),
    ...projectStopFacts(h),
    ...projectLocatorFacts(h),
    ...(frames === undefined ? {} : { frames_excluded: frames }),
    step_id: h.step_id,
    goal_digest: clip(h.goal_digest),
    why_stuck: {
      summary: unjudged ? summaryWithUnjudgedWarning(summary) : summary,
      evidence: boundedEvidence,
    },
    what_would_unblock: (h.what_would_unblock ?? []).slice(0, 3).map((s) => clip(s, MAX_WHY)),
    evidence_refs: {
      ...(refs.screenshot === undefined ? {} : { screenshot: clip(refs.screenshot, MAX_WHY) }),
      ...(refs.dom === undefined ? {} : { dom: clip(refs.dom, MAX_WHY) }),
      ...(refs.pool_snapshot === undefined ? {} : { pool_snapshot: clip(refs.pool_snapshot, MAX_WHY) }),
      ...(refs.observe === undefined ? {} : { observe: clip(refs.observe, MAX_WHY) }),
    },
    url: clip(h.url),
    ...(h.final_signal === undefined ? {}
      : { final_signal: h.final_signal === null ? null : clip(h.final_signal, MAX_WHY) }),
    ...(h.signal_source === undefined ? {} : { signal_source: clip(h.signal_source, 20) }),
    ...(h.policy_refused === undefined ? {} : {
      policy_refused: {
        key: clip(h.policy_refused.key, 40),
        requested: clip(h.policy_refused.requested, 200),
        effective: h.policy_refused.effective,
      },
    }),
    ...(h.precondition_named === undefined ? {} : {
      precondition_named: {
        name: h.precondition_named.name,
        evidence: clip(h.precondition_named.evidence, 200),
      },
    }),
    ...(h.abstain_reason === undefined ? {} : { abstain_reason: clip(h.abstain_reason, PILOT_ABSTAIN_REASON_MAX_CHARS) }),
    ...routeFactsOf(h),
    // 停驶恢复动作：照抄即执行（与 unblock_actions 的占位通道分开）；≤3 条，hint 有界。
    ...(h.resume_actions === undefined ? {} : {
      resume_actions: h.resume_actions.slice(0, 3).map((a) => ({
        cmd: "resume" as const,
        args: {
          ...(typeof a.args.hint === "string" ? { hint: clip(a.args.hint, 300) } : {}),
          ...(a.args.skip === true ? { skip: true } : {}),
        },
      })).filter((a) => a.args.hint !== undefined || a.args.skip === true),
    }),
    ...(h.unblock_actions === undefined ? {} : {
      unblock_actions: h.unblock_actions.slice(0, 3).map((a) => ({
        cmd: clip(a.cmd, 20),
        args: typeof a.args["value"] === "string" ? { value: clip(a.args["value"], 200) } : {},
      })),
    }),
    ...(h.weak_picks === undefined || h.weak_picks.length === 0 ? {} : { weak_picks: projectWeakPicks(h.weak_picks) }),
    ...projectLiftedFacts(h),
  };
}

/** `started` 事件的有界投影（开车现场：附着与否、落在哪一页、证据目录、被排除的 frame）。 */
export function projectStarted(obj: Record<string, unknown>): Record<string, unknown> {
  const frames = projectFrameExclusions(obj["frames_excluded"]);
  return {
    type: "started",
    ok: obj["ok"] === true,
    ...(obj["attached"] === true ? { attached: true } : {}),
    ...(nonEmpty(obj["url"]) ? { url: clip(obj["url"]) } : {}),
    ...(nonEmpty(obj["out_dir"]) ? { out_dir: clip(obj["out_dir"], MAX_WHY) } : {}),
    ...(nonEmpty(obj["expect_url"]) ? { expect_url: clip(obj["expect_url"]) } : {}),
    ...(frames === undefined ? {} : { frames_excluded: frames }),
    ...(obj["code"] === undefined ? {} : { code: clip(obj["code"], 120) }),
    ...(obj["reason"] === undefined ? {} : { reason: clip(obj["reason"], MAX_WHY) }),
  };
}

/** `pilot_end` 摘要的有界投影（只回驱动事实，不回轨迹/证据内容）。 */
function projectPilotEnd(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of PILOT_END_KEYS) {
    const value = obj[key];
    if (value === undefined) continue;
    if (typeof value === "string") out[key] = clip(value, 300);
    else if (typeof value === "number" || typeof value === "boolean") out[key] = value;
    else if (key === "effective_policy" && isObj(value)) {
      const policy = projectEffectivePolicy(value);
      if (policy !== null) out[key] = policy;
    } else if (key === "intent") {
      const intent = projectPilotIntent(value);
      if (intent !== null) out[key] = intent;
    } else if (isObj(value) && JSON.stringify(value).length <= 300) out[key] = value;
  }
  return out;
}

/**
 * 单条 pilot 事件 → 会话事件投影。三条硬约束：不回池/候选/槽值、每条带 `pilot:true`、
 * 超过单条上限时退化为「类型 + 截断标记」而不是把大对象塞进响应。
 *
 * `unjudged` 与 `projectHandoff` 的同名参数同义：事件里的交接块与顶层交接块必须是同一事实。
 */
function projectEvent(obj: Record<string, unknown>, unjudged = false): Record<string, unknown> {
  const type = typeof obj["type"] === "string" ? obj["type"] : "event";
  let out: Record<string, unknown>;
  if (type === "handoff") {
    const handoff = obj["handoff"];
    out = {
      type, pilot: true, unsolicited: true,
      ...(isObj(handoff) ? { handoff: projectHandoff(handoff as unknown as PilotHandoff, unjudged) } : {}),
    };
  } else if (type === "step_request") {
    // agent 驾驶的候选投影：只回候选**条数**，明细留在 pilot 证据目录/会话 observe 面。
    out = {
      type, pilot: true, driver: obj["driver"], step: obj["step"], url: clip(obj["url"]),
      pool_size: obj["pool_size"],
      candidate_count: Array.isArray(obj["candidates"]) ? obj["candidates"].length : 0,
    };
  } else if (type === "started") {
    out = { ...projectStarted(obj), pilot: true };
  } else if (type === "pilot_end") {
    out = { type, pilot: true, ...projectPilotEnd(obj) };
  } else if (type === "log") {
    out = { type, pilot: true, line: clip(obj["line"], 300) };
  } else {
    out = { ...obj, pilot: true };
  }
  const bytes = Buffer.byteLength(JSON.stringify(out), "utf8");
  if (bytes <= MAX_EVENT_BYTES) return out;
  return { type, pilot: true, truncated: true, bytes };
}

/** 捕获式 sink：把 pilot 运行时写出的 JSONL 事件收成有界缓冲区（按拍取走给响应）。 */
export class CaptureSink implements PilotSink {
  private readonly buffer: Array<Record<string, unknown>> = [];
  private readonly emit: ((line: Record<string, unknown>) => void) | undefined;
  private readonly unjudged: (() => boolean) | undefined;

  constructor(emit?: (line: Record<string, unknown>) => void, unjudged?: () => boolean) {
    this.emit = emit;
    this.unjudged = unjudged;
  }

  respond(obj: Record<string, unknown>): void {
    const projected = projectEvent(obj, this.unjudged?.() === true);
    this.buffer.push(projected);
    if (this.buffer.length > MAX_EVENT_COUNT) this.buffer.shift();
    // 进度行立即转出（缓冲照旧）：让桥/人看见"这一步走完了"，而不是等 drive 返回。
    if (this.emit !== undefined) {
      const line = progressLineOf(obj);
      if (line !== null) {
        try { this.emit(line); } catch { /* 进度是旁路：转出失败不影响驾驶 */ }
      }
    }
  }

  /** 取走自上次取走以来的事件（响应里的事件是「本次调用产生的」，不是整段轨迹）。 */
  take(): Array<Record<string, unknown>> {
    return this.buffer.splice(0, this.buffer.length);
  }
}

/** 两次响应的事件合并（仍按会话响应的条数上限截尾：合并不是新的放行通道）。 */
export function mergeEvents(
  a: Array<Record<string, unknown>>,
  b: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const out = [...a, ...b];
  return out.length <= MAX_EVENT_COUNT ? out : out.slice(out.length - MAX_EVENT_COUNT);
}
