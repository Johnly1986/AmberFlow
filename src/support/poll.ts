/**
 * 有界轮询的**唯一循环实现**（`ctx.waitFor`/`ctx.waitForTarget` 与 pilot 的观察等待共用）。
 *
 * 语义（不可漂移，三面同款）：至少检查一次（先判后睡）；`now >= deadline` 退出，**不**把
 * 「下一次会越界」提前当成超时；最后一次 sleep 裁到 `deadline`，不越过窗口再多睡一个周期。
 * `pollMs` 的地板由调用方（`waitTiming`）保证 ≥1，这里仍取 `Math.max(1, …)` 兜底。
 *
 * 为什么必须单源：同一个窗口语义在三处手写，报时钟与「至少查一次」任一处分叉都会让
 * 「回执说等了 N 秒」与「实际只查了一次」对不上——那是证据面最不该有的偏差。
 *
 * 边界：`ctx.arrive` 的导航轮询（`ctx-nav.ts`）语义不同（每轮带 URL/host 守卫与正文采样），
 * **不在本单源内**——别把它当成漏网的手写副本。
 */
import { sleep } from "./sleep.ts";

export interface PollOptions {
  /** 绝对截止时刻（epoch ms；由调用方按自己的计时起点算，含启动成本的口径不丢）。 */
  deadline: number;
  /** 相邻两次检查的最大间隔（毫秒）。 */
  pollMs: number;
  /** 检查一次；返回 true = 命中并提前退出。允许抛（调用方自己转结构化错误）。 */
  check: () => Promise<boolean>;
}

/** 轮询直到命中或越过 deadline；返回是否命中。 */
export async function pollUntil(a: PollOptions): Promise<boolean> {
  while (true) {
    if (await a.check()) return true;
    const now = Date.now();
    if (now >= a.deadline) return false;
    await sleep(Math.max(1, Math.min(a.pollMs, a.deadline - now)));
  }
}
