/**
 * 选择段执行臂：默认走统一入口 `decision-pick-unified.ts`；`AMBERFLOW_DECISION_LADDER=phase`
 * 切到 `decision-pick-phase.ts` 的旧编排作 A/B 对照（一版后退役）。
 *
 * 只做装配 + 分派：两臂共用 `createRunPickWiring` 的 (host, ctx) 形状，返回 `ModelPickPhase`
 * 不变；环境变量只用于本地 A/B lane，不进入任何产物。
 */
import { readString } from "../support/env.ts";
import type { BrowserMiddleware, ModelPickPhase } from "./executor.ts";
import type { RunPickArgs } from "./decision-pick-host.ts";
import { createRunPickWiring } from "./decision-pick-host.ts";
import { runDecisionPick } from "./decision-pick-phase.ts";
import { runDecisionPickUnified, stopOnUnknownRef } from "./decision-pick-unified.ts";
import { timed } from "./step-timeout-reason.ts";

/** 执行一次选择段（默认统一入口；`phase` = 对照臂）。整段墙钟经 `timed` 记进 `decideMs`（可选）。 */
export async function runPickPhase(mw: BrowserMiddleware, a: RunPickArgs): Promise<ModelPickPhase> {
  return timed(a.timeLedger, "decideMs", async () => {
    const [host, ctx] = createRunPickWiring(mw, a);
    const phase = readString("AMBERFLOW_DECISION_LADDER") === "phase"
      ? await runDecisionPick(host, ctx)
      : await runDecisionPickUnified(host, ctx);
    // 最后一道闸：ref 是位置键（视图换池后已按元素签名迁移），这里仍落空 = 提名不在本步池里。
    // 宁可结构化停，也不在"模型没选过的元素"上执行动作（空位强转会变成裸 TypeError，或更糟——
    // 静默点到同位置的另一个元素）。停因与文案复用分支④的唯一出处。
    if (phase.ref !== null && phase.elems[phase.ref] === undefined) {
      stopOnUnknownRef(host, ctx, phase.elems);
      return { ...phase, ref: null, stopped: true };
    }
    return phase;
  });
}
