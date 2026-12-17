/**
 * 会话响应的**有界投影**（`amber session` 的 pilot 驾驶面）：交接块/事件的白名单、文本与条数
 * 上限、捕获式 sink。与 `session-driver.ts` 的生命周期状态机分开成文件——这里全是纯函数与单层
 * 包装，拆出只为守单文件行数硬上限，**投影口径不变**（键集、上限、顺序与拆前逐字节一致）。
 *
 * 三条硬约束：不回池/候选/槽值、每条事件带 `pilot:true`、超过单条上限时退化为「类型 + 截断
 * 标记」而不是把大对象塞进响应；交接块 evidence 超限退化为键名清单（保现场定位键）。
 * handoff 的字段计划/三层 cap 已迁入 support/session-projection.ts（批 2）；本模块只保留事件/
 * started/摘要等其它证据块与薄包装，交接投影走共用 projector（引擎面）。
 */
import { clipText } from "../support/text.ts";
import { projectFrameExclusions as sharedFrameExclusions, projectHandoff as sharedProjectHandoff } from "../support/session-projection.ts";
import { projectEffectivePolicy } from "./pilot-policy.ts";
import { projectPilotIntent } from "./pilot-intent.ts";
import { isObj, nonEmpty } from "./session-runtime-contract.ts";
import { progressLineOf } from "./pilot-progress.ts";
import type { PilotHandoff } from "./pilot-contract.ts";
import type { PilotSink } from "./pilot-runtime-state.ts";

/** 事件缓冲上限与单条上限（会话响应里的事件是**有界证据**，不是完整轨迹）。 */
const MAX_EVENT_COUNT = 40;
const MAX_EVENT_BYTES = 2048;
const MAX_TEXT = 200;
const MAX_WHY = 400;

/** 未知值先按字符串强转再截断（截断语义唯一出处 = support/text.ts 的 `clipText`）。 */
const clip = (v: unknown, max = MAX_TEXT): string => {
  const text = typeof v === "string" ? v : String(v ?? "");
  return clipText(text, max);
};

/** pilot_end 摘要里值得回给会话的字段（其余键不进事件投影）。 */
const PILOT_END_KEYS = [
  "ok", "verified", "proof", "degraded", "effective_policy", "intent", "retries", "abstains", "precondition_named", "supervision", "stop_code", "steps", "max_steps", "conf_floor", "model_asks", "rule_picks", "model_picks",
  "handoffs", "fallbacks", "driver", "aborted", "failed_asks", "cache", "url", "attached",
  "expect_url", "out_dir", "code", "reason", "last_error",
] as const;

/**
 * 交接块的有界投影（薄包装）：字段计划与三层 cap 在 `support/session-projection.ts` 的共用 projector；
 * 本函数只固定引擎面。`unjudged = true` 时摘要尾句接警告（与规格同源），缺省 false = 旧形状。
 */
export function projectHandoff(h: PilotHandoff, unjudged = false): Record<string, unknown> {
  return sharedProjectHandoff(h, "engine", { unjudged }) ?? {};
}

/** 被排除 frame 的共用投影（引擎面）。 */
export function projectFrameExclusions(raw: unknown): PilotHandoff["frames_excluded"] {
  return sharedFrameExclusions(raw, "engine");
}

/** 未声明完成判据的警告原文（与投影规格同源；keep 旧导入面）。 */
export { COMPLETION_UNJUDGED_WARNING } from "../support/session-projection.ts";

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
