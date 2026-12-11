/**
 * dry 面的**声明校验**（`ctx.step` 的 step 形状 + 工具步声明）。
 *
 * 从 `ctx-dry.ts` 的 createDryCtx 闭包里提出来：两段校验与真实面共用同一批校验器
 * （`validateSignalSpec` / `validateCommands` / `validateToolSignal`）与同一套文案，dry 只是
 * 在**开浏览器之前**把它们跑一遍。提成纯函数后 `apps check` 的分支覆盖与真跑面仍同源。
 */
import { validateCommands } from "../engine/actions.ts";
import { validateSignalSpec } from "../engine/signals.ts";
import { validateToolSignal } from "../browser/tool-signals.ts";
import type { CommandDecl } from "./kit.ts";
import { normalizeCommandIds } from "./ctx-validate.ts";
import type { StepRequest } from "./ctx.ts";

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** `ctx.step` 的声明校验（dry 与真实面同文案；坏声明在 check 期红）。 */
export function validateDryStep(where: string, req: StepRequest, slotKeys?: ReadonlySet<string>): string[] {
  const p: string[] = [];
  if (req.done === undefined || req.done === null || !isObj(req.done) || !Object.keys(req.done).length) {
    p.push(`${where}: done signal is required`);
  } else {
    p.push(...validateSignalSpec(req.done, where));
  }
  if (req.act !== undefined && req.act !== null) {
    if (Array.isArray(req.act)) {
      for (const c of req.act) {
        if (!isObj(c) || typeof c.op !== "string") { p.push(`${where}: command needs {op, ...} (build with kit.command())`); continue; }
      }
      validateCommands(normalizeCommandIds(req.act as CommandDecl[]), where, p, slotKeys);
    } else if (!isObj(req.act) || (req.act.kind !== "hint" && req.act.kind !== "hints")) {
      p.push(`${where}: act must be kit.hint()/kit.hints() or an array of kit.command(...)`);
    } else if (req.act.kind === "hint") {
      if (typeof req.act.hint !== "string" || !req.act.hint.trim()) p.push(`${where}: hint must be a non-empty string`);
    } else if (!Array.isArray(req.act.hints) || !req.act.hints.length) {
      p.push(`${where}: hints must be a non-empty list`);
    }
  }
  if (req.when !== undefined && req.when !== null) p.push(...validateSignalSpec(req.when, `${where}.when`));
  // F2：newTab 声明形状 dry 期就红（与真实面 assertAct 同文案）；dry 无浏览器，
  // 标签行为（新标签出现/采用/去重）只能在真实运行验证。
  if (req.newTab !== undefined && req.newTab !== null) {
    if (typeof req.newTab !== "object" || Array.isArray(req.newTab)) {
      p.push(`${where}: newTab must be an object like { urlContains: "p2" }`);
    } else {
      const uc = (req.newTab as Record<string, unknown>)["urlContains"];
      if (uc !== undefined && (typeof uc !== "string" || !uc.trim())) {
        p.push(`${where}: newTab.urlContains must be a non-empty string (case-insensitive URL substring used for tab adoption/dedup)`);
      }
    }
  }
  return p;
}

/** 工具步的声明面校验（dry 也要查：未知信号算子 / 危险步缺干跑，都该在 check 里红）。 */
export function validateDryToolRun(
  source: unknown, args: unknown, req: { done?: unknown; dryRunArgs?: unknown },
  dangerous: boolean,
): string[] {
  const p: string[] = [];
  if (typeof source !== "string" || !source.trim()) p.push("source must be a non-empty string");
  if (args !== undefined && (!Array.isArray(args) || args.some((a) => typeof a !== "string"))) p.push("args must be a list of strings");
  if (req === null || typeof req !== "object" || req.done === undefined || req.done === null) {
    p.push("done signal is required");
  } else if (typeof req.done !== "object" || Array.isArray(req.done)) {
    p.push("done signal must be an object");
  } else {
    p.push(...validateToolSignal(req.done as never, "ctx.run"));
  }
  if (req !== null && typeof req === "object" && req.dryRunArgs !== undefined
    && (!Array.isArray(req.dryRunArgs) || req.dryRunArgs.some((a) => typeof a !== "string"))) {
    p.push("dryRunArgs must be a list of strings");
  }
  if (dangerous && (!Array.isArray(req?.dryRunArgs) || (req.dryRunArgs as unknown[]).length === 0)) {
    p.push("ctx.dangerous requires dryRunArgs (a failed dry run must never apply)");
  }
  if (dangerous && (req as { adapter?: unknown } | null | undefined)?.adapter !== undefined) {
    p.push("ctx.dangerous 只接受 cli 形式（source + args）：适配器步没有干跑与确认，不能声明为危险步");
  }
  const retries = Number((req as { retries?: unknown })?.retries ?? 0);
  if (retries > 0 && (req as { idempotent?: unknown })?.idempotent !== true) {
    // 08-A3：与运行期 ctx.ts 的同款校验**逐字同文案**（含 ctx.run: 前缀）——双拦面只差外层命名空间。
    p.push(`ctx.run: retries=${retries} needs idempotent: true (re-running a process can be irreversible)`);
  }
  return p;
}
