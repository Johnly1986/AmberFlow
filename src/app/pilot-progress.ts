/**
 * 驾驶进度行：pilot 每走完一步，就把**一行有界投影**立即写到会话 stdout（无 `id` 的
 * unsolicited 行）。它只回答一个问题——"引擎还动不动"：桥的静默看门狗靠它续期，
 * 人也能在 long drive 中途看见进展。不认识的消费者按 unsolicited 行忽略（与
 * `open(id:null)`、`session_end(unsolicited)` 同一先例）。
 *
 * 为什么不直接把整条 `drive` 事件转出：那条事件带 pick 证据与目标文本，属于轨迹面
 * （会话 `--record` / pilot trace），不是协议面；进度行只留计数与动作结果。
 */
export function progressLineOf(event: Record<string, unknown>): Record<string, unknown> | null {
  if (event["type"] !== "drive") return null;
  return {
    type: "drive_progress",
    pilot: true,
    unsolicited: true,
    step: typeof event["step"] === "number" ? event["step"] : null,
    ...(typeof event["op"] === "string" ? { op: event["op"] } : {}),
    ...(event["ok"] === true || event["ok"] === false ? { ok: event["ok"] } : {}),
    ...(event["changed"] === true || event["changed"] === false ? { changed: event["changed"] } : {}),
  };
}
