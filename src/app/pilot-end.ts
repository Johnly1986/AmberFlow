/**
 * `pilot_end` 终态摘要的唯一构造：停止原因 / 完成证据（`ok`、`verified`、`proof`）/
 * 降级事实 / 计数与现场键。抽出来的原因只有行数上限，不是新语义：`ok` 仍只表示
 * 停在 `final_signal_held` 且未 abort，`verified` 仍只认预声明信号。
 */
import fs from "node:fs";
import path from "node:path";
import type { PilotDegraded, PilotEffectivePolicy, PilotProof, PilotStopCode, PilotSupervision } from "./pilot-contract.ts";
import type { PilotIntentResult } from "./pilot-intent.ts";

export interface PilotEndInput {
  finalStop: PilotStopCode | null;
  aborted: boolean;
  proof: PilotProof;
  degraded: PilotDegraded | null;
  effectivePolicy: PilotEffectivePolicy | null;
  intent: PilotIntentResult | null;
  retries: number;
  abstains: number;
  preconditions: number;
  supervision: PilotSupervision;
  stepCount: number;
  maxSteps: number;
  confFloor: number;
  asks: number;
  rulePicks: number;
  modelPicks: number;
  handoffCount: number;
  fallbackCount: number;
  driverMode: string;
  failedAsks: number | null;
  cache: { hits: number; misses: number } | null;
  url: string;
  attached: boolean;
  expectUrl: string | null;
  outDir: string;
  note: { code: string; reason: string } | null;
  lastError: string | null;
  /** 逐状态证据是否因行数上限停写（true 才出现 `state_trace_truncated`）。 */
  stateTraceTruncated: boolean;
}

export function pilotEndSummary(input: PilotEndInput): Record<string, unknown> {
  const held = input.finalStop === "final_signal_held" && !input.aborted && input.proof !== "none";
  const proof: PilotProof = held ? input.proof : "none";
  return {
    type: "pilot_end", unsolicited: true, pilot: true,
    ok: held,
    verified: held && proof === "predeclared",
    proof,
    ...(input.degraded === null ? {} : { degraded: input.degraded }),
    ...(input.effectivePolicy === null ? {} : { effective_policy: input.effectivePolicy }),
    ...(input.intent === null ? {} : { intent: input.intent }),
    ...(input.retries === 0 ? {} : { retries: input.retries }),
    ...(input.abstains === 0 ? {} : { abstains: input.abstains }),
    ...(input.preconditions === 0 ? {} : { precondition_named: input.preconditions }),
    supervision: input.supervision,
    stop_code: input.finalStop, steps: input.stepCount, max_steps: input.maxSteps, conf_floor: input.confFloor,
    model_asks: input.asks, rule_picks: input.rulePicks, model_picks: input.modelPicks,
    handoffs: input.handoffCount, fallbacks: input.fallbackCount,
    ...(input.driverMode === "agent" ? { driver: "agent" } : {}),
    ...(input.aborted ? { aborted: true } : {}),
    ...(input.failedAsks !== null && input.failedAsks > 0 ? { failed_asks: input.failedAsks } : {}),
    ...(input.cache !== null ? { cache: { hits: input.cache.hits, misses: input.cache.misses } } : {}),
    url: input.url,
    ...(input.attached ? { attached: true } : {}),
    ...(input.expectUrl === null ? {} : { expect_url: input.expectUrl }),
    // file-only 证据：只进 pilot-end.json 落盘；不在 `PILOT_END_KEYS`、桥摘要与 pilot-stats 都不读，程序不消费。
    ...(input.stateTraceTruncated ? { state_trace_truncated: true } : {}),
    out_dir: input.outDir,
    ...(input.note !== null ? { code: input.note.code, reason: input.note.reason } : {}),
    ...(input.lastError !== null ? { last_error: input.lastError } : {}),
  };
}

/**
 * 把终态摘要落到 run 目录（`pilot-end.json`；多段会话为 `pilot-end-<tag>.json`），
 * 供非门禁 `tools/pilot-stats.ts` 读 asks/fallbacks 等。
 */
export function writePilotEnd(outDir: string, summary: Record<string, unknown>, artifactTag?: string): boolean {
  try {
    fs.mkdirSync(outDir, { recursive: true });
    const name = artifactTag === undefined || artifactTag === "" ? "pilot-end.json" : `pilot-end-${artifactTag}.json`;
    fs.writeFileSync(path.join(outDir, name), JSON.stringify(summary, null, 2) + "\n");
    return true;
  } catch { return false; }
}
