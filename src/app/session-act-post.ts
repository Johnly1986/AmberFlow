/**
 * 会话 `act` 的 `post` 对象协议：一次动作成功回执同时带回后置 `read` / `extract` 事实。
 *
 * 边界：`post` 的形状/键闭集/子形状/clamp 界在共享协议规格（`session-protocol-act.ts`
 * 的 `actPostRule`）一次校验；本模块**不再重解析**，只执行动作成功后已由规格校验过的
 * `post` 数据并做有界投影。真正的 read/extract 求值仍由会话既有的 `doRead` / `doExtract`
 * 入口完成——同一份校验与求值语义，不另起一套。
 * `post` 为 `true`/`false`/缺省时不进对象分支，既有 `after` 形状逐字节不变。
 *
 * 失败纪律：后置子块失败只写进 `after.read.ok:false` / `after.extract.ok:false`（附
 * `code`/`reason`），绝不改写动作的 `ok` 与动作证据。
 */
import { SESSION_EVIDENCE_CAP_TABLE } from "../support/session-contract.ts";
import { projectPostExtractEngine, projectPostRead } from "../support/session-projection-after.ts";
import { clipText } from "../support/text.ts";
import { errMsg } from "./session-runtime-contract.ts";

const AFTER_CAPS = SESSION_EVIDENCE_CAP_TABLE.after;

/** 后置读取的执行器：由会话层注入 `doRead` 与 `doExtract`（不复制求值语义）。 */
export interface ActPostExecutors {
  read: (req: Record<string, unknown>) => Promise<Record<string, unknown>>;
  extract: (req: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 动作成功后执行 `post` 对象里的 `read` / `extract`（顺序固定，互不阻断；永不抛）。
 *
 * `post` 必须是**已由共享规格校验过的对象**（`actPostRule`：至少一个 read/extract，子形状
 * 合法）。若调用方绕过规格传入非法形状，不静默丢块：直接抛错让会话面以 internal_error 显式
 * 可见（正常会话路径在动作前已被规格拒绝，到不了这里）。
 */
export async function runActPost(post: Record<string, unknown>, exec: ActPostExecutors | undefined): Promise<Record<string, unknown>> {
  const read = post["read"];
  const extract = post["extract"];
  if (read === undefined && extract === undefined) {
    throw new Error("act.post object has neither read nor extract (spec validation bypassed)");
  }
  if (read !== undefined && !isPlainObject(read)) {
    throw new Error("act.post.read must be an object (spec validation bypassed)");
  }
  if (extract !== undefined && !isPlainObject(extract)) {
    throw new Error("act.post.extract must be an object (spec validation bypassed)");
  }
  if (exec === undefined) return {};
  const out: Record<string, unknown> = {};
  if (read !== undefined) out["read"] = await runPostRead(read, exec);
  if (extract !== undefined) out["extract"] = await runPostExtract(extract, exec);
  return out;
}

async function runPostRead(spec: Record<string, unknown>, exec: ActPostExecutors): Promise<Record<string, unknown>> {
  const what = typeof spec["what"] === "string" ? spec["what"] : "text";
  const selector = String(spec["selector"]);
  // `attr` 只对 `what:"attr"` 有意义（与独立 read 的求值口径一致：其他 what 下不读属性）。
  const attr = what === "attr" && spec["attr"] !== undefined ? String(spec["attr"]) : undefined;
  const req: Record<string, unknown> = { selector, what, ...(attr === undefined ? {} : { attr }) };
  let raw: Record<string, unknown>;
  try {
    raw = await exec.read(req);
  } catch (e) {
    return { ok: false, code: "post_read_failed", reason: clipText(`post read failed: ${errMsg(e)}`, AFTER_CAPS.postReasonMaxChars) };
  }
  return projectPostRead(raw, "engine", { what, selector, ...(attr === undefined ? {} : { attr }) }) ?? {};
}

async function runPostExtract(spec: Record<string, unknown>, exec: ActPostExecutors): Promise<Record<string, unknown>> {
  // 缺省条数取投影上界（与桥面 extract 的 20 行同口径）；调用方显式给值时按既有 extract
  // 范围 1..500 求值，投影再按 receipt 上界（行/格/整块）裁剪并如实标 truncated。
  const maxItems = typeof spec["maxItems"] === "number" ? spec["maxItems"] : AFTER_CAPS.extractMaxRows;
  const req: Record<string, unknown> = { rows: spec["rows"], fields: spec["fields"], maxItems };
  if (spec["offset"] !== undefined) req["offset"] = spec["offset"];
  if (spec["waitSettled"] !== undefined) req["waitSettled"] = spec["waitSettled"];
  let raw: Record<string, unknown>;
  try {
    raw = await exec.extract(req);
  } catch (e) {
    return { ok: false, code: "post_extract_failed", reason: clipText(`post extract failed: ${errMsg(e)}`, AFTER_CAPS.postReasonMaxChars) };
  }
  return projectPostExtractEngine(raw, maxItems);
}
