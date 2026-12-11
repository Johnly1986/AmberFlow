/**
 * 传输失败事实（帧级）——`page-transport.evaluateJson` 的结构化失败到「哪一帧、哪个 pass、
 * 下一步看什么」的宿主侧投影。
 *
 * 不变量：
 *   - **不吞事实**：`ok:false` 一律记一条（rejected / swallowed / unserializable /
 *     page_builtins_clobbered），绝不改写成 `[]` 或 `ok:true`；
 *   - **有界**：单次抽池/观察最多 `FRAME_FAILURE_MAX` 条（超出丢弃，事实面不无限增长）；
 *   - **只读**：本模块不碰页面、不猜原因（kind / 错误名 / 消息原文透传）；
 *   - `page_builtins_clobbered` 只在传输层明确报该 kind 时出现，不用它冒充其它失败。
 */
import type { TransportFailureKind, TransportResult } from "./page-transport.ts";

/** 一条帧级传输失败（`{frame, pass, kind}` 是分类面，错误名/消息是有界上下文）。 */
export interface FrameFailure {
  /** `framesOf(page)` 的下标（0 = 主 frame）。 */
  frame: number;
  /** 页面 pass 名（extract / observe / near / heuristic）。 */
  pass: string;
  kind: TransportFailureKind;
  error_name?: string;
  message_head?: string;
}

export const FRAME_FAILURE_MAX = 6;
/** reason 总长上界（`docs` 与失败模式矩阵同一口径：≤400 字）。 */
export const FRAME_FAILURE_REASON_MAX = 400;

const clip = (text: string, max: number): string => (text.length > max ? text.slice(0, max) : text);

/** 记一条传输失败（成功结果不记；已满则丢弃）。 */
export function noteFrameFailure(
  list: FrameFailure[], frame: number, pass: string, sent: TransportResult,
): void {
  if (sent.ok || list.length >= FRAME_FAILURE_MAX) return;
  list.push({
    frame, pass, kind: sent.kind,
    ...(sent.error_name === undefined ? {} : { error_name: sent.error_name }),
    ...(sent.message_head === undefined ? {} : { message_head: sent.message_head }),
  });
}

/**
 * 记一条「pass 跑通但结果形状不可用」的失败（如 rows 不是数组）。真实传输失败另有 kind；
 * 这类形状违约归入 `swallowed`（结果被丢，调用方按该帧无数据处理），错误名标形状问题。
 */
export function noteFrameShapeFailure(
  list: FrameFailure[], frame: number, pass: string, detail: string,
): void {
  if (list.length >= FRAME_FAILURE_MAX) return;
  list.push({
    frame, pass, kind: "swallowed", error_name: "TypeError", message_head: clip(detail, 200),
  });
}

/**
 * 取一个页内数据字段的数组值：数组原样返回；非数组（且非缺省）记一条形状失败后按空处理。
 * 调用方据此永远拿到可迭代的数组，同时不把「结果被丢」静默洗成「这一帧没有数据」。
 */
export function arrayField<T>(
  value: unknown, frame: number, pass: string, field: string, list: FrameFailure[],
): T[] {
  if (Array.isArray(value)) return value as T[];
  if (value !== undefined && value !== null) {
    noteFrameShapeFailure(list, frame, pass, `${field} is ${typeof value}, expected an array`);
  }
  return [];
}

/** 指定帧/（可选）pass 的第一条失败。 */
export function frameFailureOf(
  failures: readonly FrameFailure[], frame: number, pass?: string,
): FrameFailure | undefined {
  return failures.find((f) => f.frame === frame && (pass === undefined || f.pass === pass));
}

/**
 * 抽池阶段的传输停因分类（只认主 frame 的抽池 pass + 池为 0 的前提，由调用方判断池大小）：
 * 传输层明确报内建被换 ⇒ `page_builtins_clobbered`，其余可归因的传输失败 ⇒ `config_error`。
 * 返回 null = 主 frame 的抽池 pass 没失败（池空是页面事实，不是传输故障）。
 */
export function transportPoolStopCode(
  failures: readonly FrameFailure[],
): "page_builtins_clobbered" | "config_error" | null {
  const main = frameFailureOf(failures, 0, "extract");
  if (main === undefined) return null;
  return main.kind === "page_builtins_clobbered" ? "page_builtins_clobbered" : "config_error";
}

/** observe 面主帧失败 = 观察错误码（与 `ObserveResult.error` 的两值一一对应）。 */
export function transportObserveError(
  failures: readonly FrameFailure[],
): "transport_failed" | "page_builtins_clobbered" | null {
  const main = frameFailureOf(failures, 0, "observe");
  if (main === undefined) return null;
  return main.kind === "page_builtins_clobbered" ? "page_builtins_clobbered" : "transport_failed";
}

/**
 * 传输失败的主因分类（`kind`）：主帧的**本次 pass** 是内建被换 ⇒ `page_builtins_clobbered`，
 * 其余 ⇒ `transport_failed`。`pass` 缺省 `observe`（观察面）；抽池面传 `extract`。
 */
export function transportAttentionKind(
  failures: readonly FrameFailure[], pass = "observe",
): "transport_failed" | "page_builtins_clobbered" {
  const main = frameFailureOf(failures, 0, pass);
  return main?.kind === "page_builtins_clobbered" ? "page_builtins_clobbered" : "transport_failed";
}

/** observe 面的 attention 块（无失败 = undefined ⇒ 键不出现）。 */
export function transportAttention(
  failures: readonly FrameFailure[],
): { kind: "transport_failed" | "page_builtins_clobbered"; frame_failures: FrameFailure[] } | undefined {
  if (failures.length === 0) return undefined;
  return { kind: transportAttentionKind(failures), frame_failures: [...failures] };
}

/**
 * 面向调用方的失败说明（≤400 字）：点名帧 / pass / 失败种类 / 下一步，附其余失败条数。
 * 只陈述事实；不猜页面语义、不把失败洗成「空结果」。
 */
export function transportFailureReason(
  failures: readonly FrameFailure[], scope: string,
): string {
  const first = failures[0];
  if (first === undefined) return `${scope}：传输层未给出可用数据（无失败明细）`;
  const name = first.error_name === undefined ? "" : ` ${clip(first.error_name, 40)}`;
  const message = first.message_head === undefined || first.message_head === ""
    ? "" : `: ${clip(first.message_head, 120)}`;
  const more = failures.length > 1 ? `；另有 ${failures.length - 1} 条帧失败` : "";
  // 下一步按**主因**（首条 = 主帧失败）给：子帧内建被换不该把处置引到 CDP。
  const next = first.kind === "page_builtins_clobbered"
    ? "下一步：改用 CDP 直连（--cdp attach）或让页面在引导后恢复原生内建；不要改 hint/hosts 声明"
    : "下一步：重开页面/重连浏览器后重试；持续出现就跑 amber doctor 体检";
  return clip(
    `${scope}：frame ${first.frame} 的 ${first.pass} pass 失败（${first.kind}${name}${message}）${more}。${next}`,
    FRAME_FAILURE_REASON_MAX,
  );
}
