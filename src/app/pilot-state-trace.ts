/**
 * 决策树的逐状态证据写入器（`pilot-trace.jsonl` 的 `type:"state"` 行）。
 *
 * 为什么单列行型：`drive` 行只在 `invoke` 之后出现（纠正回环可在同一次 walk 内再 `invoke`），交接行只在停时
 * 出现——只靠它们答不出「这次走过了哪些状态、每个状态返回了什么、花了多久」，事后复盘只能
 * 按代码路径反推。本模块只把 walker **已经发生**的求值事实落盘，不参与任何驾驶判定。
 *
 * 有界（诊断产物必须有界，跑飞的树不能把轨迹文件写成无界）：
 *   - 每次 walk：walker 的 `maxStates`（缺省 32）已限住求值次数，一个状态至多一次求值、
 *     一次求值至多一条事件——所以「每次 walk ≤ 32 行」由 walker 结构性保证，这里不重复计数；
 *   - 每个 run：`STATE_TRACE_MAX_ROWS` 总量上限，超出即停写并置 truncated（由调用方把事实
 *     落进 pilot-end 的 `state_trace_truncated`）。
 *
 * **计数契约：按段独立计数，不做跨段共享账本。** 会话多段共享同一个 `pilot-trace.jsonl` 时，
 * 文件里 `state` 行的总量上界 = `STATE_TRACE_MAX_ROWS` × 段数（段数由会话层另外封顶）。
 * 为什么不做跨段账本：段是独立的运行时应答单元，跨段计数要在文件层做读-改-写协调，而段数
 * 本身已有硬上限——乘法上界已经是有界的，不值得把文件 I/O 变成段间共享状态。
 *
 * 写入纪律与 `PilotTraceWriter` 同源：诊断产物，写失败只降级为一条日志，不影响驾驶。
 */
import type { TreeStateEvent } from "../engine/decision-tree.ts";
import type { PilotStateRecord } from "./pilot-contract.ts";

/** 单次 run 的 state 行硬上限：4096 = 32 行 × 128 次 walk（远大于一段驾驶的真实状态数，又恒有界）。 */
export const STATE_TRACE_MAX_ROWS = 4096;

export class PilotStateTrace {
  private readonly write: (line: PilotStateRecord) => void;
  private readonly log: (line: string) => void;
  private rows = 0;
  private stopped = false;
  private truncated = false;

  constructor(write: (line: PilotStateRecord) => void, log: (line: string) => void) {
    this.write = write;
    this.log = log;
  }

  /** 是否因行数上限停写（pilot-end 的 `state_trace_truncated` 唯一来源）。 */
  get truncatedByLimit(): boolean { return this.truncated; }

  /** 落一条状态事实。停写判定先于写入：越界后不再尝试 I/O。 */
  record(e: TreeStateEvent): void {
    if (this.stopped) return;
    if (this.rows >= STATE_TRACE_MAX_ROWS) {
      this.truncated = true;
      this.stopped = true;
      this.log(`state trace truncated at ${STATE_TRACE_MAX_ROWS} rows`);
      return;
    }
    try {
      this.write({
        type: "state", id: e.id, kind: e.kind, outcome: e.outcome,
        ...(e.result === undefined ? {} : { result: e.result }), ms: e.ms,
      });
      this.rows += 1;
    } catch (err) {
      // 写失败即永久停写（与 PilotTraceWriter 同义）：不重试、不刷屏、不影响驾驶。
      this.stopped = true;
      this.log(`state trace write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
