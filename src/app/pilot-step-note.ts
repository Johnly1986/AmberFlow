/**
 * 上一步动作结果的一行注记（纯函数）：模型看到"刚点了 X 但页面没变"才不会把它当进展继续复读。
 * 它挂不到池内某一行（不是元素证据），所以作为页面级保留注记 `last_action` 上 wire
 * （与 `site_facts` 同族，见 `RESERVED_NOTE_KEYS`）。
 */
import type { DrivingStep } from "./pilot-tree.ts";

export function lastActionNote(history: readonly DrivingStep[]): string | null {
  const s = history[history.length - 1];
  if (s === undefined) return null;
  const outcome = s.ok !== true ? "failed" : s.changed === true ? "changed" : "no_change";
  return `last: ${s.target.slice(0, 40)} → ${outcome}`;
}
