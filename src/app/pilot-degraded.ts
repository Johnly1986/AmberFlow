/**
 * 驾驶面降级事实的唯一判定：决策源装配失败/无决策源 = rules-only；运行中 provider 降级
 * = provider-degraded。只回答「降级了吗、为什么、从第几步开始」，不碰驾驶语义/停因码。
 *
 * 健康 run 必须**没有** degraded 键：因此 null 是缺省，只有这两个事实成立才返回对象。
 */
import type { AppliedSpec } from "../model/decision-provider.ts";
import type { PilotDegraded } from "./pilot-contract.ts";

export function degradedOf(
  applied: AppliedSpec | null,
  providerDegraded: string,
  step: number,
  rulesOnly = false,
  configError = "",
): PilotDegraded | null {
  if (configError !== "") {
    return { reason: "config_error", since: step, scope: "run" };
  }
  if (providerDegraded !== "") {
    return { reason: "provider_degraded", since: step, scope: "run" };
  }
  // 装配失败（applied 为 null）、运行时判定无模型（rulesOnly）或解析到 none（无 stats/asks）。
  if (rulesOnly || applied === null || (applied.asks === null && applied.stats === null)) {
    return { reason: "rules_only", since: 0, scope: "run" };
  }
  return null;
}
