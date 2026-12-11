/**
 * 会话面的**传输/环境证据**：`attention`（第 ② 步的帧级失败事实）与 `environment`（内建被换
 * 的现场读数）。
 *
 * 成本纪律（本模块存在的理由）：`probeBuiltins` 一次页面求值，健康页面上它是纯浪费——
 * 所以**不**在 `open` 时探测，而是等**首次出现传输失败事实**才跑一次，结果按会话缓存：
 * 同一个会话里后面的失败不再付页面往返，健康会话零额外求值、响应零新增键。
 *
 * 键纪律：`environment` 只在**确有内建被换**时出现（全部原生 = 键不出现，健康路径逐字节
 * 不变）；`attention` 只在确有帧失败时出现。两者都只投影引擎已给出的事实，不补键、不重算。
 */
import { probeBuiltins, type TransportTarget } from "../engine/page-transport.ts";
import { transportAttentionKind, type FrameFailure } from "../engine/transport-failures.ts";

/** 内建名与来源的展示界（探测器的内建名来自闭集，这里再兜一层有界）。 */
const CLOBBERED_MAX_ITEMS = 20;
const CLOBBERED_MAX_CHARS = 32;

/** 会话级探测缓存（`probed` 保证一辈子至多一次页面求值）。 */
export interface EnvironmentProbeCache {
  probed: boolean;
  /** 已投影好的响应片段（`{environment}` 或空对象）；`probed` 后原样复用。 */
  block: Record<string, unknown>;
}

/** 新会话的空缓存（`probed:false` = 还没付过探测成本）。 */
export function newEnvironmentProbeCache(): EnvironmentProbeCache {
  return { probed: false, block: {} };
}

/**
 * 投影 `environment` 证据块。
 *
 * `transportFailure` = 本次响应已经带着传输失败事实（`attention` / `error` / 抽池帧失败）；
 * false 时**一次求值都不付**（健康路径）。探测失败或全部原生 ⇒ `{}`。
 */
export async function environmentEvidence(
  page: TransportTarget, cache: EnvironmentProbeCache, transportFailure: boolean,
): Promise<Record<string, unknown>> {
  if (!transportFailure) return {};
  if (cache.probed) return cache.block;
  cache.probed = true;
  try {
    const probe = await probeBuiltins(page);
    const clobbered = probe.clobbered
      .filter((name) => typeof name === "string" && name !== "")
      .slice(0, CLOBBERED_MAX_ITEMS)
      .map((name) => (name.length > CLOBBERED_MAX_CHARS ? name.slice(0, CLOBBERED_MAX_CHARS) : name));
    if (clobbered.length > 0) {
      cache.block = {
        environment: { builtins_clobbered: clobbered, probed: true, source: probe.source },
      };
    }
  } catch {
    // 探测是证据增强：失败 = 缺键，不影响响应本身。
  }
  return cache.block;
}

/**
 * `act` 面的一次性传输证据：抽池阶段确有帧失败时给 `attention` +（若内建被换）`environment`；
 * 否则 `{}`（健康动作响应键集与之前逐字节一致）。
 *
 * 数据源是执行器的 `_lastFrameFailures`——它每次抽池被重写，正是本次动作的失败事实。
 */
export async function transportFacts(
  mw: { _lastFrameFailures?: readonly FrameFailure[] }, page: TransportTarget, cache: EnvironmentProbeCache,
): Promise<Record<string, unknown>> {
  // 形状兜底：直调方/替身可能没有该字段（真实执行器恒为数组）——没有事实 = 缺键，不崩。
  const failures = Array.isArray(mw._lastFrameFailures) ? mw._lastFrameFailures : [];
  if (failures.length === 0) return {};
  // 抽池面的主帧 pass 是 `extract`：主因分类按它判（`page_builtins_clobbered` 不被洗成泛传输失败）。
  const attention = { kind: transportAttentionKind(failures, "extract"), frame_failures: [...failures] };
  return { attention, ...(await environmentEvidence(page, cache, true)) };
}
