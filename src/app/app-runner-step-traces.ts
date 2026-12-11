/**
 * flow 运行产物的 `step_traces` 投影（从 `app-runner.ts` 的 `runScriptApp` 提出）。
 *
 * 口径（投影准入与预算口径必须一致，否则"用了预算的 flow"会在产物里显示成 0 step）：
 *   - 计步事件：`step`/`arrive`/`scrollList`/`expand`/`setRange`/`collect`，以及 `tab` 的
 *     `action="switch"`（`action="list"` = `ctx.tabs()` 是免费只读观察）；
 *   - 非计步但入表：`manual`（人工步必须可审计）、`run`/`dangerous`（进程步的产物形状）；
 *   - 动作证据按**事件序号**配对（`run` 用它自己的 `step` 事件序号登记）：newTab 采用已有
 *     标签、导航闸门拒绝也会落 `call:"step"` 但没有执行器 run，顺序配对会把后一步的动作
 *     错记到它们头上；配不上宁可不给这一行，也不错记（完整证据仍在 result.decisions 与 trace）。
 */
import type { AppRunResult } from "./app-runner-types.ts";
import { asAfterSignature } from "./app-runner-types.ts";
import type { TraceEvent, AppTrace } from "./trace.ts";
import type { ExecutedAction, SkippedAction, StepStateRecord } from "../engine/executor-types.ts";
import type { TraceStep } from "../engine/audit.ts";

/** 计 1 个 flow step 的调用（与 `ctx.budget.stepsUsed` 同一闭集）。 */
const FLOW_STEP_CALLS: ReadonlySet<string> = new Set(["step", "arrive", "scrollList", "expand", "setRange", "collect"]);

/** 这个 trace 事件是否计 1 个 flow step。 */
export function isFlowStepEvent(e: TraceEvent): boolean {
  return FLOW_STEP_CALLS.has(e.call) || (e.call === "tab" && e.action === "switch");
}

/** 重试后恢复的瞬时停因（只影响 `status` 渲染，不改完成真值）。 */
const TRANSIENT_STOP_CODES: ReadonlySet<string> = new Set([
  "page_not_ready", "space_empty", "action_space_exhausted", "low_confidence",
  "no_progress", "stale_ref", "hint_matched_nothing",
]);

export interface StepTraceProjection {
  stepTraces: NonNullable<AppRunResult["step_traces"]>;
  stepEvents: TraceEvent[];
  /** 计步事件数（`script.steps` 的唯一口径）。 */
  stepCount: number;
  manualSteps: NonNullable<AppRunResult["manual_steps"]>;
}

/** 一次 flow 运行的 step_traces / manual_steps 投影（纯函数；只读 trace 与动作分组）。 */
export function projectStepTraces(
  trace: AppTrace,
  decisionStepGroups: ReadonlyArray<{ at: number; steps: TraceStep[] }>,
): StepTraceProjection {
  const stepEvents = trace.events.filter((e) =>
    isFlowStepEvent(e) || e.call === "manual" || e.call === "run" || e.call === "dangerous");
  const stepCount = trace.events.filter(isFlowStepEvent).length;
  const manualSteps = trace.events.filter((e) => e.call === "manual").map((e, i) => ({
    index: i,
    desc: e.desc ?? "",
    done: e.ok === true,
    ...(e.ok === true && typeof e.result === "object" && e.result !== null
      && (e.result as Record<string, unknown>)["attested"] === true ? { attested: true } : {}),
    ...(e.stop_code === undefined ? {} : { reason: e.stop_code }),
  }));
  const stepsByEvent = new Map<number, TraceStep[]>();
  for (const g of decisionStepGroups) stepsByEvent.set(g.at, g.steps);
  const stepTraces: NonNullable<AppRunResult["step_traces"]> = stepEvents.map((e, i) => {
    const laterOk = stepEvents.slice(i + 1).find((s) => s.ok === true);
    const recovered = e.ok === false
      && e.stop_code !== undefined && TRANSIENT_STOP_CODES.has(e.stop_code)
      && laterOk !== undefined;
    // 只给 `ctx.step` 补动作证据；`ctx.arrive` / `ctx.manual` 不走 mw.run，没有动作 trace。
    // `desc` 条件排除"没跑执行器"的 step 事件（newTab 采用已有标签、导航闸门拒绝）：它们也落
    // `call:"step"`，但从不带脚本给的 desc，占用同一事件序号时不能继承上一步的动作证据。
    const group = e.call === "step" && typeof e.desc === "string" ? stepsByEvent.get(e.i) ?? [] : [];
    const executed = group.filter((s) => s.executed === true);
    // A1 子改动③：after 签名与 hows 一一对齐；全 null 时整字段省略（产物最小纪律）。
    const afters = executed.map((s) => asAfterSignature(s.after));
    // A1：动作执行证据来自该步 trace event 的 result（ctx 从 RunReport 原样透出；缺省不出现）。
    const evResult = (typeof e.result === "object" && e.result !== null && !Array.isArray(e.result))
      ? e.result as Record<string, unknown>
      : {};
    const evExecuted = evResult["executed"];
    const evExecActions = evResult["executed_actions"];
    const evSkipped = evResult["skipped_actions"];
    const evPreheld = evResult["done_preheld"];
    const evWarnings = evResult["warnings"];
    const evState = evResult["state"];
    // when 守卫跳过的步（ok:false + precondition_skipped）不是失败：与声明式路径同一口径记成
    // "skipped"，审计者扫表即可分清"执行完成/不适用/失败"。
    const skippedStep = e.ok === false && e.stop_code === "precondition_skipped";
    return {
      index: i,
      id: e.id ?? null,
      desc: e.desc ?? "",
      status: recovered ? "recovered" : (e.ok === false ? (skippedStep ? "skipped" : "failed") : "done"),
      hows: executed.map((s) => String(s.how ?? "")),
      descs: executed.map((s) => String(s.desc ?? "")),
      methods: group.map((s) => String(s.method ?? "")).filter(Boolean),
      ...(afters.some((a) => a !== null) ? { afters } : {}),
      ...(e.url === undefined ? {} : { url: e.url }),
      // `dom_goal_signal` 这类是"done 已成立"的执行事实，不是失败；成功步不把它渲染成停因。
      ...(e.ok === false && e.stop_code !== undefined ? { stop_code: e.stop_code } : {}),
      ...(e.result === undefined ? {} : { result: e.result }),
      ...(recovered ? { recovered: true, recovered_by: laterOk!.id ?? laterOk!.desc ?? null } : {}),
      ...(typeof evExecuted === "boolean" ? { executed: evExecuted } : {}),
      ...(Array.isArray(evExecActions) && evExecActions.length
        ? { executed_actions: evExecActions as ExecutedAction[] } : {}),
      ...(Array.isArray(evSkipped) && evSkipped.length
        ? { skipped_actions: evSkipped as SkippedAction[] } : {}),
      ...(typeof evPreheld === "boolean" ? { done_preheld: evPreheld } : {}),
      ...(Array.isArray(evWarnings) && evWarnings.length
        ? { warnings: evWarnings.map(String) } : {}),
      ...(evState !== null && typeof evState === "object" && !Array.isArray(evState)
        ? { state: evState as StepStateRecord } : {}),
    };
  });
  return { stepTraces, stepEvents, stepCount, manualSteps };
}
