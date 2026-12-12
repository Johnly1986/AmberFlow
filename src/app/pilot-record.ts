/**
 * pilot 记录行的**会话 record 适配**（唯一出处）：
 * `pilot-trace.jsonl` 的 `type:"drive"` 行 → `session --record` 的平铺动作行，
 * 让 `session export` 只保留一个消费者。
 *
 * 为什么需要它：pilot 与 session 是两条记录格式——pilot 把动作放在 `action` 子对象里
 * （`type:"drive"`），session 的 `readRecord` 只认**顶层 `op`**。不映射，导出器就得学
 * 两种格式，两套形状迟早漂移。
 *
 * 纪律：
 *   - 只映射**已发生的动作事实**；`handoff`/`command` 行不写会话 record（pilot trace 已存，
 *     且 export 不需要它们）；`state` 行是逐状态诊断事实，同样**不进**会话 record——
 *     它没有动作、没有 `op`，映射成动作行会让 export/复现凭空多出一步；
 *   - `fill/select` 的值不在轨迹里（pilot 不落明文），映射后仍没有值——导出器按缺值处理；
 *   - `observe_hints` 来自 `suggestHints`（同一 `hintMatch` 自证），有界 ≤4，供导出照抄；
 *   - 不补 `i`/`ts`：序号由会话 record 的 `recordAction` 统一发，适配器只交事实。
 */
/**
 * 适配器只读的字段子集：`PilotRecordLine`（运行期对象）与 `readPilotTrace` 解析出的
 * JSON 行都能满足。字段一律 `unknown`，由函数内 `typeof` 收窄——轨迹是外部文件，不能
 * 假定形状。
 */
export interface PilotDriveRecordInput {
  readonly type: string;
  readonly action?: {
    readonly op?: unknown;
    readonly target?: unknown;
    readonly ref?: unknown;
    readonly how?: unknown;
    readonly ok?: unknown;
    readonly changed?: unknown;
    readonly observe_hints?: unknown;
    readonly conf?: unknown;
    readonly step?: unknown;
    readonly code?: unknown;
    readonly reason?: unknown;
  } | null;
  readonly url_before?: unknown;
  readonly url_after?: unknown;
  readonly picked_by?: unknown;
  readonly goal?: unknown;
}

/** 有界观察候选（`suggestHints` 上限 4；这里再裁一次防未来变宽）。 */
const MAX_HINTS = 4;

/**
 * `type:"drive"` 行 → 会话 record 动作行；其它行（handoff/command）= `null`。
 * 返回对象**不含 `i`/`ts`**（由 `SessionRuntime.recordAction` 统一补），可安全序列化。
 */
export function recordRowFromPilotLine(line: PilotDriveRecordInput): Record<string, unknown> | null {
  if (line.type !== "drive") return null;
  const a = line.action;
  if (typeof a !== "object" || a === null || typeof a.op !== "string" || a.op === "") return null;
  const url = typeof line.url_after === "string" && line.url_after !== ""
    ? line.url_after
    : line.url_before;
  const hints = Array.isArray(a.observe_hints)
    ? [...new Set(a.observe_hints.filter((h): h is string => typeof h === "string" && h !== ""))].slice(0, MAX_HINTS)
    : [];
  return {
    type: "drive",
    op: a.op,
    ...(typeof a.target === "string" && a.target !== "" ? { target: a.target } : {}),
    ...(typeof a.ref === "string" ? { ref: a.ref } : {}),
    ...(typeof a.how === "string" ? { how: a.how } : {}),
    ok: a.ok === true,
    changed: a.changed === true,
    ...(typeof url === "string" && url !== "" ? { url } : {}),
    ...(hints.length > 0 ? { observe_hints: hints } : {}),
    ...(typeof line.picked_by === "string" ? { picked_by: line.picked_by } : {}),
    ...(typeof a.conf === "number" ? { conf: a.conf } : {}),
    ...(typeof a.step === "number" ? { step: a.step } : {}),
    ...(typeof line.goal === "string" && line.goal !== "" ? { goal: line.goal } : {}),
    ...(typeof a.code === "string" ? { code: a.code } : {}),
  };
}
