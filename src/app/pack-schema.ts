/**
 * 应用 pack 的**声明面常量、步键与展开/校验共用的纯 helper**（从 `app-pack.ts` /
 * `pack-expand.ts` 拆出的叶子）。
 *
 * 拆出的理由：`SPEC_VERSION` / `PACK_KEYS` / `DEVICE_KEYS` / `appStepKeys` 同时被加载期校验
 * （`validate-pack.ts`）与展开面消费，经 `app-pack.ts` 中转会形成
 * `app-pack → validate-pack → app-pack` 的值环；下沉成叶子后 `app-pack` 只剩 `export *`
 * 表面，校验面直接读叶子。内容与搬移前逐字节一致。
 */
import { getAppAdapter, SHARED_STEP_KEYS, listAppAdapterObjects } from "./app-adapters.ts";
import { isDict } from "../support/pystr.ts";

export const SPEC_VERSION = 1;

/** 包级允许的键；未知键在加载期报错（配置写错了要响亮，不静默）。 */
export const PACK_KEYS = [
  "spec_version", "id", "label", "goal", "model", "max_subgoals", "hosts",
  "slots", "required_slots", "secret_slots", "sources", "source_slots", "roles", "journey", "invariants", "notes",
  "probe", "device", "site",
  "max_step_visits", "generated_from", "recorded_from", "policy", "pace",
] as const;

/**
 * `device` 允许的键（与 `DeviceSpec` 一一对应）。理由是**只有手机版页面存在**的站点：
 * 桌面 UA/视口下 DOM 不同、计划点名的目标不在池里，hint 必然落空。设备是站点知识，所以进声明面；
 * 未知键在加载期报错（写错了要响亮）。
 */
export const DEVICE_KEYS = [
  "user_agent", "viewport", "is_mobile", "has_touch", "locale", "timezone", "device_scale_factor",
] as const;

/**
 * **当前已注册适配器的全部步键**（动态）：共享键 + 每个适配器的专属键 + `adjudicate`。
 * 校验用这个而不是 `STEP_KEYS` 常量——注册一个新类型后，它的键立刻成为合法键。
 */
export function appStepKeys(): string[] {
  return [...new Set([
    ...SHARED_STEP_KEYS,
    ...listAppAdapterObjects().flatMap((a) => [...a.stepKeys]),
    "adjudicate",
  ])];
}

/**
 * **运行期占位符**：由运行器提供，不属于计划的数据袋（值是"写到哪儿"，不是业务数据）。
 * 目前只有 `{out_dir}`（本次运行的输出目录）——不可逆动作的产物几乎总要落到一个运行期目录里，
 * 写死绝对路径会让应用包换台机器就不可跑。
 */
export const RUNTIME_PLACEHOLDERS: Readonly<Record<string, string>> = {
  out_dir: "{out_dir}",
  /**
   * G-K：**每次运行唯一**的标识。`{out_dir}` 是跨运行复用的，所以把"跨调用的状态"（重试计数、
   * 临时锁、一次性令牌）写在 out_dir 里会让**第二次运行的行为与第一次不同**——实测：
   * `cli-report` 的"前两次失败"在同一条命令第二次执行时第一次尝试就通过了，验收变成了
   * 不可复现。要跨调用有状态又不想污染运行之间，就用 `{run_id}`。
   */
  run_id: "{run_id}",
};

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** 只替换**已声明**的槽位，其余花括号原样保留（工具参数/JSON 里到处是花括号）。 */
export function substitute(value: unknown, slots: Record<string, unknown>, out: string[]): unknown {
  if (typeof value === "string") {
    return value.replace(PLACEHOLDER, (m, k: string) => {
      if (!(k in slots)) {
        out.push(`unknown slot placeholder {${k}}`);
        return m;
      }
      return String(slots[k]);
    });
  }
  if (Array.isArray(value)) return value.map((v) => substitute(v, slots, out));
  if (isDict(value)) {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) o[k] = substitute(v, slots, out);
    return o;
  }
  return value;
}

export function adapterKind(step: Record<string, unknown>): string {
  const explicit = step["adapter"];
  if (explicit !== undefined && explicit !== null) return String(explicit).trim().toLowerCase();
  return step["source"] === undefined ? "web" : "cli";
}

/**
 * 兼容视图（既有消费者按 `"browser" | "tool"` 读 `ExpandedStep.kind`）。
 * 未知类型返回 "browser"（加载期必红，跑到这里之前就失败了）。
 */
export function stepKind(step: Record<string, unknown>): "browser" | "tool" {
  return getAppAdapter(adapterKind(step))?.legacyKind ?? "browser";
}
