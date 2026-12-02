/**
 * 决策上下文日志（opt-in 调试面）：`AMBERFLOW_DECISION_LOG=<path>` 时，把决策服务**线请求**
 * （`state`/`questions`/`criteria` 全量）与答复投影按 JSONL 追加入该文件；未配置 = no-op。
 *
 * 为什么记「线上体」而不是内部 `ChoiceRequest`：复盘时要比对的正是**模型实际收到的那份上下文**
 * （含 L0 状态、L2 候选行渲染、L4 site_facts），内部结构少了渲染层，复现不出模型看到的东西。
 *
 * 纪律：调试旁路——写失败只吞掉（不打断会话），且不改变任何请求/答复形状；日志含页面文本，
 * 属证据面产物，落点必须由用户显式给（不要写进仓库）。
 */
import fs from "node:fs";
import path from "node:path";

/** 日志落点（空串/未配置 = 关闭）。 */
export function decisionLogPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env["AMBERFLOW_DECISION_LOG"];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed;
}

/** 追加一条记录（`phase` = request/response/…；同步写、失败吞掉、自动建目录）。 */
export function appendDecisionLog(phase: string, payload: unknown, env: NodeJS.ProcessEnv = process.env): void {
  const file = decisionLogPath(env);
  if (file === null) return;
  try {
    const line = JSON.stringify({ ts: new Date().toISOString(), phase, ...(payload as Record<string, unknown>) });
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.appendFileSync(path.resolve(file), line + "\n", "utf8");
  } catch {
    // 旁路产物：写失败不影响决策（与 `--record` 的降级纪律同源）。
  }
}
