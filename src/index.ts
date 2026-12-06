/**
 * **INTERNAL barrel（不是公共 API，P2-2.3）**：包身份 = CLI + DSH 插件；
 * `package.json` 的 `exports["."]` 指向 DSH 桥（插件安装门），不指向本文件。
 * 仓内 importer = 0；不要把这里当作引擎库导入面。唯一公共入口是 `amber` CLI 与 DSH 桥契约。
 *
 * 2.0.x 弃用窗口：本文件的公开导出面与 `picker-server` 同窗口——2.1.0 一起移除；
 * 窗口期内不新增消费者（新代码不得 import 本文件）。
 */
export * from "./engine/extraction.ts";
export * from "./engine/rules.ts";
export * from "./engine/signals.ts";
// Signal induction (teach a step once -> a plan-ready, discriminating signal) and
// the witness capture it needs. See README: a human should not have to author
// signals by hand, but nothing here weakens what counts as evidence.
export {
  captureStateView, diffStates, induceSignals, selectorFor,
  signalReproducible, stableToken, WITNESS_SEL,
} from "./flow/signal-induction.ts";
export * as signalInduction from "./flow/signal-induction.ts";
// 稳定字面量判定是 L0 纯正则：从 support 直接导出（公共名/签名不变，signalInduction 面不再含它）。
export { isVolatile } from "./support/token-stability.ts";
// Decision memory: exact-key memoisation of a deterministic model + a JSONL
// decision log (retries/replans/resumes re-ask what was already answered).
export { withDecisionCache, type CachedRuntime, type DecisionCacheStats } from "./model/decision-cache.ts";
export * as decisionCache from "./model/decision-cache.ts";
// Outcome memory: the other half — remember elements that proved INERT on a
// page+subgoal so a retry/resume does not repeat a dead action.
export { OutcomeMemory, createOutcomeMemory, type OutcomeMemoryLike, type OutcomeMemoryStats } from "./model/outcome-memory.ts";
export * as outcomeMemory from "./model/outcome-memory.ts";
// Learned hints: turn an OBSERVED success into a rule for the next run (stable
// handles only), so a subgoal that needed the model once may cost nothing later.
export { HintMemory, createHintMemory, induceHint, type HintMemoryLike, type HintMemoryStats } from "./model/hint-memory.ts";
export * as hintMemory from "./model/hint-memory.ts";
export * from "./engine/plan.ts";
export * from "./model/model.ts";
export * from "./engine/audit.ts";
export * from "./engine/picker.ts";
export * from "./browser/browser-env.ts";
export * from "./model/laya-format.ts";
export * from "./model/laya-onnx.ts";
export * from "./engine/executor.ts";
export * from "./engine/planner.ts";
export * from "./flow/flow.ts";
export * from "./cli/plan-cli.ts";
// Path B：MV3 扩展用的本地模型服务（命名空间导出，避免 `main` 冲突）。
export { createPickerServer, startPickerServer } from "./cli/picker-server.ts";
export * as pickerServer from "./cli/picker-server.ts";
// 通用数据腿：站点知识在配置里，引擎本身不认识站点。
export * as datasource from "./data/datasource.ts";
