/**
 * 本地模型产物的**落点与路径优先级**（唯一出处）。
 *
 * 为什么单独成 L0 叶子：产物探测（`model-artifacts.ts`）与运行期装载（`laya-onnx.ts`）
 * 必须对"图在哪"给出同一个答案——两处各写一份时曾出现"doctor 认 LAYA_*、运行期先读
 * LAYAA_*"的分叉，两个名字都设时"产物齐全"与实际加载的图会指向不同文件。
 * 不能互相 import（`model-artifacts` 已经 import `laya-onnx` 的 tokenizer 发现），
 * 所以共同的事实放这里，两边都只 import 本模块。
 */
import path from "node:path";

import { MODELS_DIR } from "../support/paths.ts";

/** 默认图路径：项目目录 `models/laya_dec.onnx`（`MODELS_DIR` 是这一落点的单一出处）。 */
export const DEFAULT_ONNX_PATH = path.join(MODELS_DIR, "laya_dec.onnx");

/** 约定的图路径：`LAYA_ONNX_MODEL` 是规范名，`LAYAA_ONNX_MODEL` 是兼容旧名（规范名优先）。 */
export function onnxModelPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.LAYA_ONNX_MODEL ?? env.LAYAA_ONNX_MODEL ?? DEFAULT_ONNX_PATH;
}
