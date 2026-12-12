/**
 * `amber session export` —— 把 `--record` 动作轨迹还原成 `app.mjs` 骨架。
 *
 * 定位（design Q6 拍板口径）：
 *   - **只出骨架**：`meta` 占位 + `flow(ctx)` 的 steps 序列 + 每步 `observe_hints` 候选；
 *   - **不归纳 done 信号**：done 一律写成可过 `apps check`（dry 不评估信号）的占位
 *     `ctx.judge.url("TODO-REPLACE-ME")`，并把轨迹里观察到的落点 URL 作为**注释候选**给出——
 *     归纳/验证信号是 `record`/`learn` 的职责，export 不抢；
 *   - **不发明动作**：轨迹里 `ok:false` 的动作只以注释块保留（写明 code/reason），
 *     不生成假动作；`fill/select` 的值只记了 `value_hash`（安全），所以它们也以注释块
 *     保留"需要作者补值绑定"，不写空值/假值；
 *   - 生成的骨架必须能过 `amber apps check`（dry、无浏览器）——这是本工具的自检门。
 *
 * 输入契约（两种，`detectRecordKind` 按首行判别）：
 *   ① `amber session --record <file>` 产出的 JSONL（会话格式，动作行有顶层 `op`）；
 *   ② pilot 的 `pilot-trace.jsonl`（`type:"drive"` + `action` 子对象；`readPilotTrace` 兼容读）。
 *
 * 会话格式：
 *   {"type":"open","url":…,"title":…}                     入口页（meta.site.pages.entry 来源）
 *   {"type":"mark","note":…}                              人工标记（转成 flow 注释）
 *   {"i":N,"op":"click|check|fill|select|hover|scroll", "target":…, "to"?,"by"?,
 *    "scroll_mode"?:"container"|"into_view", "moved"?, "delta"?, "scrollTop"?,
 *    "ok":bool, "code"?, "ref", "how", "changed", "url", "observe_hints"?}
 *   {"i":N,"op":"tab","action":"switch","from":{url},"to":{index,url,title},
 *    "ok":true,"url":…}                     F81：switch → await ctx.switchTab({urlContains|index})
 *   `scroll_mode` 是 B2 起的滚动语义标记：旧轨迹没有它（导出与今天逐字节一致）；
 *   "container" = to/by 容器滚动（`ctx.scrollList`），"into_view" = 滚入视口（命令闭集的
 *   `ctx.command("scroll", …)`，无 to）。
 */
import fs from "node:fs";
import path from "node:path";
import { amberflowHome } from "../support/amberflow-home.ts";
import { recordRowFromPilotLine, type PilotDriveRecordInput } from "./pilot-record.ts";
import { induceDoneFor } from "./session-export-induce.ts";
import { validateSignalSpec, type SignalSpec } from "../engine/signals.ts";

/** 轨迹里动作事件的最小形状（缺字段按"未知"处理，不猜）。 */
export interface RecordedAction {
  /** 记录序号：pilot trace 是 0 基、会话 record 是 1 基（两 reader 原样保留；归纳只认 `step`）。 */
  i?: number;
  /** pilot 驾驶步号（1 基；状态快照 `states/<step>-*.json` 的键）。缺 = 手写 act 行，无快照。 */
  step?: number;
  op: string;
  target?: string | null;
  to?: string;
  by?: number;
  /** B2：滚动语义（新轨迹才有）。缺 = 旧轨迹（导出走既有映射）。 */
  scroll_mode?: "container" | "into_view";
  /** B2：引擎实测的滚动事实（只回显进注释，不参与生成动作）。 */
  moved?: boolean;
  delta?: number;
  scrollTop?: number;
  /**
   * F81：会话 tab op 轨迹行（`op:"tab"`；`action:"switch"` 才生成动作）。
   * `from_url`/`to_*` 来自轨迹的 from/to 事实对象——只进注释与匹配口径，不发明动作。
   */
  action?: string;
  from_url?: string;
  to_index?: number;
  to_url?: string;
  to_title?: string;
  ok: boolean;
  code?: string;
  reason?: string;
  ref?: string | null;
  how?: string | null;
  changed?: boolean;
  url?: string;
  observe_hints?: string[];
  value_hash?: string;
  value_len?: number;
  /** 明文值：仅当 `--record-values` 显式 opt-in 时存在（缺省只有 hash）。 */
  value?: string;
  /**
   * 范围原语 `set_range` 的轨迹字段（`op:"set_range"` 行才有）：引擎实测的
   * applied/accurate/achieved/requested/target_value/strategy 与吸附/多柄事实。
   * 只用于生成 `ctx.setRange(...)` 的**请求值**与注释事实——响应值不重算。
   */
  applied?: boolean;
  accurate?: boolean;
  achieved?: number;
  requested?: number;
  target_value?: number;
  snapped_to?: number;
  handles?: number;
  valuetext?: string;
  strategy?: string;
}

export interface ExportOptions {
  /** `--record` 轨迹文件（JSONL）。 */
  record: string;
  /** `--out`：app.mjs 文件路径或目录；缺省 `$AMBERFLOW_HOME/apps/<id>/app.mjs`。 */
  out?: string | null;
  /** `--id`：应用 id（缺省从轨迹文件名生成 `session-<slug>`）。 */
  id?: string | null;
  /** `--goal`：meta.goal 占位文案。 */
  goal?: string | null;
  /** `--hosts`：覆盖推导出的 hosts。 */
  hosts?: string[] | null;
  /** `--force`：覆盖已存在的 app.mjs。 */
  force?: boolean;
  /** `--induce`：读 `states/<step>-{before,after}.json` 归纳每步 `done`（不放宽完成判据）。 */
  induce?: boolean;
  /** `--allow-unresolved`：归纳不出 done 时仍写 draft（缺省失败，避免占位符骨架静默流进落地率）。 */
  allowUnresolved?: boolean;
  /** `--final-signal`：走查声明的终局信号，映射成 `meta.invariants[0]`（缺省 = draft）。 */
  finalSignal?: Record<string, unknown> | null;
  /** `--states-dir`：状态快照目录（缺省 `<record 所在目录>/states`）。 */
  statesDir?: string | null;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ExportResult {
  ok: boolean;
  problems: string[];
  warnings: string[];
  app_id: string;
  path: string;
  steps: number;
  failed_actions: number;
  unresolved_actions: number;
  /** 骨架里 done 占位符的正文（给人和断言看）。 */
  done_placeholder: string;
  /** `--induce` 实际写进文件的 done 数（只计 `ctx.step` 的 done；失败态归零）。 */
  induced: number;
  /** 仍是占位符的 done 数（`ctx.judge.url("TODO-REPLACE-ME")`；失败态归零）。 */
  placeholders: number;
  /** 仍是 draft（非 induce 骨架 / 缺 final_signal / 未归纳步 / fill 等未生成动作）：**不计落地率**。 */
  draft: boolean;
}

/** done 占位符：非空、合法信号，**故意**不可能在真跑里成立（作者必须替换）。 */
export const EXPORT_DONE_PLACEHOLDER = "TODO-REPLACE-ME";

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** slug：小写字母/数字/连字符；保证 app id 合法且稳定。 */
export function slugAppId(recordPath: string): string {
  const base = path.basename(recordPath).replace(/\.(jsonl|json|trace\.json)$/i, "");
  const slug = base.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return `session-${slug === "" ? "export" : slug}`.slice(0, 60);
}

function hostOf(url: string | undefined): string | null {
  if (typeof url !== "string" || url.trim() === "") return null;
  try {
    const h = new URL(url).hostname;
    return h === "" ? null : h;
  } catch {
    return null;
  }
}

/**
 * 读轨迹并分组：入口页（首个 open）、mark 序列、动作序列（保持先后）。
 * 坏行不静默：返回 problem 列表（调用方决定 exit 2）。
 */
export function readRecord(file: string): {
  problems: string[];
  entry: string | null;
  marks: string[];
  actions: RecordedAction[];
} {
  const problems: string[] = [];
  const marks: string[] = [];
  const actions: RecordedAction[] = [];
  let entry: string | null = null;
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch (e) {
    return { problems: [`cannot read record file ${JSON.stringify(file)}: ${(e as Error).message}`], entry, marks, actions };
  }
  const lines = raw.split(/\r?\n/);
  lines.forEach((line, idx) => {
    const text = line.trim();
    if (text === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      problems.push(`line ${idx + 1}: not valid JSON`);
      return;
    }
    if (!isObj(parsed)) {
      problems.push(`line ${idx + 1}: not a JSON object`);
      return;
    }
    if (parsed["type"] === "open") {
      if (entry === null && typeof parsed["url"] === "string" && parsed["url"].trim() !== "") entry = parsed["url"];
      return;
    }
    if (parsed["type"] === "mark") {
      if (typeof parsed["note"] === "string" && parsed["note"].trim() !== "") marks.push(parsed["note"]);
      return;
    }
    if (typeof parsed["op"] !== "string" || parsed["op"] === "") {
      problems.push(`line ${idx + 1}: neither an open/mark event nor an action with an op`);
      return;
    }
    // F81：tab 轨迹行的 from/to 事实提取（其余 op 恒空对象——展开零字段）。
    const tabFacts: Partial<RecordedAction> = (() => {
      if (parsed["op"] !== "tab") return {};
      const out: Partial<RecordedAction> = {};
      if (parsed["action"] === "switch" || parsed["action"] === "list") {
        out["action"] = parsed["action"] as string;
      }
      if (isObj(parsed["from"]) && typeof parsed["from"]["url"] === "string") {
        out["from_url"] = parsed["from"]["url"] as string;
      }
      if (isObj(parsed["to"])) {
        const t = parsed["to"] as Record<string, unknown>;
        if (typeof t["index"] === "number") out["to_index"] = t["index"];
        if (typeof t["url"] === "string") out["to_url"] = t["url"];
        if (typeof t["title"] === "string") out["to_title"] = t["title"];
      }
      return out;
    })();
    actions.push({
      ...(typeof parsed["i"] === "number" ? { i: parsed["i"] } : {}),
      ...(typeof parsed["step"] === "number" ? { step: parsed["step"] } : {}),
      op: parsed["op"],
      ...(typeof parsed["target"] === "string" ? { target: parsed["target"] } : {}),
      ...(typeof parsed["to"] === "string" ? { to: parsed["to"] } : {}),
      ...(typeof parsed["by"] === "number" ? { by: parsed["by"] } : {}),
      ...(parsed["scroll_mode"] === "container" || parsed["scroll_mode"] === "into_view"
        ? { scroll_mode: parsed["scroll_mode"] as "container" | "into_view" }
        : {}),
      ...(typeof parsed["moved"] === "boolean" ? { moved: parsed["moved"] } : {}),
      ...(typeof parsed["delta"] === "number" ? { delta: parsed["delta"] } : {}),
      ...(typeof parsed["scrollTop"] === "number" ? { scrollTop: parsed["scrollTop"] } : {}),
      // F81：tab 轨迹行的 from/to 事实对象（switch 行才有；只进注释/匹配口径，不发明动作）。
      ...tabFacts,
      ok: parsed["ok"] === true,
      ...(typeof parsed["code"] === "string" ? { code: parsed["code"] } : {}),
      ...(typeof parsed["reason"] === "string" ? { reason: parsed["reason"] } : {}),
      ...(typeof parsed["ref"] === "string" ? { ref: parsed["ref"] } : {}),
      ...(typeof parsed["how"] === "string" ? { how: parsed["how"] } : {}),
      ...(typeof parsed["changed"] === "boolean" ? { changed: parsed["changed"] } : {}),
      ...(typeof parsed["url"] === "string" ? { url: parsed["url"] } : {}),
      ...(Array.isArray(parsed["observe_hints"])
        ? { observe_hints: parsed["observe_hints"].filter((h): h is string => typeof h === "string") }
        : {}),
      ...(typeof parsed["value_hash"] === "string" ? { value_hash: parsed["value_hash"] } : {}),
      ...(typeof parsed["value_len"] === "number" ? { value_len: parsed["value_len"] } : {}),
      ...(typeof parsed["value"] === "string" ? { value: parsed["value"] } : {}),
      // set_range 行的事实字段（引擎给才有；用于生成 ctx.setRange 的请求值与注释事实）。
      ...(typeof parsed["applied"] === "boolean" ? { applied: parsed["applied"] } : {}),
      ...(typeof parsed["accurate"] === "boolean" ? { accurate: parsed["accurate"] } : {}),
      ...(typeof parsed["achieved"] === "number" ? { achieved: parsed["achieved"] } : {}),
      ...(typeof parsed["requested"] === "number" ? { requested: parsed["requested"] } : {}),
      ...(typeof parsed["target_value"] === "number" ? { target_value: parsed["target_value"] } : {}),
      ...(typeof parsed["snapped_to"] === "number" ? { snapped_to: parsed["snapped_to"] } : {}),
      ...(typeof parsed["handles"] === "number" ? { handles: parsed["handles"] } : {}),
      ...(typeof parsed["valuetext"] === "string" ? { valuetext: parsed["valuetext"] } : {}),
      ...(typeof parsed["strategy"] === "string" ? { strategy: parsed["strategy"] } : {}),
    });
  });
  return { problems, entry, marks, actions };
}

/**
 * 轨迹格式判别：pilot trace 的 `type:"drive"` 行把动作放在 `action` 子对象里，没有顶层
 * `op`；会话 `--record` 的动作行一定有顶层 `op`。`state` 是纯诊断行（可能先于动作落盘），
 * 跳过它继续找首个能定性的行；空/坏文件按会话格式交给 `readRecord` 如实报问题。
 */
export function detectRecordKind(file: string): "session" | "pilot" {
  let raw: string;
  try { raw = fs.readFileSync(file, "utf-8"); } catch { return "session"; }
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (text === "") continue;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isObj(parsed)) return "session";
      if (parsed["type"] === "state") continue;
      if (parsed["type"] === "drive" && !("op" in parsed)) return "pilot";
      if (parsed["type"] === "handoff" || parsed["type"] === "command") return "pilot";
      return "session";
    } catch {
      return "session";
    }
  }
  return "session";
}

/**
 * 读 pilot 自己的 `pilot-trace.jsonl`（没有会话 `--record` 时的兼容入口）。
 *
 * 只认 `type:"drive"` 行的 `action` 子对象；`handoff`/`command`/`state` 行是证据不是动作，跳过
 * （`state` = 逐状态诊断事实，见 `pilot-state-trace`）。形状映射与会话 record 适配器
 * （`pilot-record.recordRowFromPilotLine`）保持同一组字段，出口仍是 `RecordedAction`。
 */
export function readPilotTrace(file: string): {
  problems: string[];
  entry: string | null;
  marks: string[];
  actions: RecordedAction[];
} {
  const problems: string[] = [];
  const actions: RecordedAction[] = [];
  let entry: string | null = null;
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch (e) {
    return { problems: [`cannot read pilot trace ${JSON.stringify(file)}: ${(e as Error).message}`], entry, marks: [], actions };
  }
  raw.split(/\r?\n/).forEach((line, idx) => {
    const text = line.trim();
    if (text === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      problems.push(`line ${idx + 1}: not valid JSON`);
      return;
    }
    if (!isObj(parsed)) {
      problems.push(`line ${idx + 1}: not a JSON object`);
      return;
    }
    const type = parsed["type"];
    if (type === "handoff" || type === "command" || type === "state") return;   // 证据行，不是动作
    if (type !== "drive") {
      problems.push(`line ${idx + 1}: unknown pilot record type ${JSON.stringify(type)}`);
      return;
    }
    if (entry === null && typeof parsed["url_before"] === "string" && parsed["url_before"] !== "") {
      entry = parsed["url_before"];
    }
    // 与运行期适配器共用同一映射（唯一出处 `pilot-record`）：两条导出输入不许各长一套形状。
    const row = recordRowFromPilotLine(parsed as unknown as PilotDriveRecordInput);
    if (row === null) {
      problems.push(`line ${idx + 1}: drive row without an action.op`);
      return;
    }
    const a = parsed["action"];
    actions.push({
      ...(typeof parsed["i"] === "number" ? { i: parsed["i"] } : {}),
      ...(typeof row["step"] === "number" ? { step: row["step"] } : {}),
      op: String(row["op"]),
      ...(typeof row["target"] === "string" ? { target: row["target"] } : {}),
      ok: row["ok"] === true,
      ...(typeof row["code"] === "string" ? { code: row["code"] } : {}),
      ...(isObj(a) && typeof a["reason"] === "string" ? { reason: a["reason"] } : {}),
      ...(typeof row["ref"] === "string" ? { ref: row["ref"] } : {}),
      ...(typeof row["how"] === "string" ? { how: row["how"] } : {}),
      ...(typeof row["changed"] === "boolean" ? { changed: row["changed"] } : {}),
      ...(typeof row["url"] === "string" ? { url: row["url"] } : {}),
      ...(Array.isArray(row["observe_hints"]) ? { observe_hints: row["observe_hints"] as string[] } : {}),
    });
  });
  return { problems, entry, marks: [], actions };
}

/** 轨迹读入的唯一分派：pilot trace 与会话 record 走不同 reader，出口形状相同。 */
function readAnyRecord(file: string): ReturnType<typeof readRecord> & { kind: "session" | "pilot" } {
  const kind = detectRecordKind(file);
  return { ...(kind === "pilot" ? readPilotTrace(file) : readRecord(file)), kind };
}

/** JS 字符串字面量（`null/undefined` 折成空串——轨迹缺字段时不猜内容）。 */
function js(s: string | null | undefined): string {
  return JSON.stringify(s ?? "");
}

interface BuiltFile {
  source: string;
  steps: number;
  failed: number;
  unresolved: number;
  warnings: string[];
}

/** 该动作是否真的生成一个带 `done` 的 `ctx.step`（scroll 只有 into_view 生成）。 */
function usesDoneStep(a: RecordedAction): boolean {
  return a.op === "scroll" ? a.scroll_mode === "into_view" : a.op !== "set_range" && a.op !== "tab";
}

/** 由轨迹生成 app.mjs 源码（纯函数：不写盘、不做 I/O，便于单测/离线校验）。 */
export function buildAppSource(input: {
  actions: RecordedAction[];
  entry: string | null;
  marks: string[];
  appId: string;
  goal: string;
  hosts: string[];
  /** `--induce`：本批是否在归纳模式（决定未归纳步计入 `unresolvedDone`/draft 口径）。 */
  induce?: boolean;
  /** 步号 → 归纳出的 done 信号；缺 = 该步仍是占位符。 */
  doneByStep?: Map<number, SignalSpec>;
  /** 终局信号：映射成 `meta.invariants[0]`；缺 = draft。 */
  finalSignal?: Record<string, unknown> | null;
}): BuiltFile & { unresolvedDone: number[]; emittedDone: number } {
  const { actions, entry, marks, appId, goal, hosts } = input;
  const warnings: string[] = [];
  const unresolvedDone: number[] = [];
  let emittedDone = 0;
  let failed = 0;
  let unresolved = 0;
  const body: string[] = [];
  let stepNo = 0;

  const stepIdOf = (n: number, op: string): string => `step-${n}-${op}`;

  for (const [idx, a] of actions.entries()) {
    const where = `step ${idx + 1} (${a.op}${a.target === undefined ? "" : ` ${js(a.target)}`})`;
    if (!a.ok) {
      failed += 1;
      body.push(
        `  // ── ✗ ${where} —— 轨迹里这一步**没有走通**，骨架不生成假动作 ──────────────`,
        `  // code: ${a.code ?? "unknown"}${a.reason === undefined ? "" : ` · reason: ${a.reason}`}`,
        `  // 现场核对后手写这一步（换目标/换入口/换控件族），不要照抄失败动作。`,
        "",
      );
      continue;
    }
    if (a.op === "fill" || a.op === "select") {
      unresolved += 1;
      const key = a.op === "fill" ? "TODO_VALUE" : "TODO_OPTION";
      const plaintext = typeof a.value === "string"
        ? [`  // 轨迹记录了明文值（作者显式 --record-values 开启）：${js(a.value)}`,
          `  //   可作 meta.slots 默认值候选，但仍建议走槽位声明（值不写死进 flow）。`]
        : [`  // 轨迹事实: value_len=${a.value_len ?? "?"} value_hash=${a.value_hash ?? "?"}`];
      body.push(
        `  // ── ⚠ ${where} —— 值未落明文，骨架不生成假值 ──────────────────────────────`,
        ...plaintext,
        `  // 作者补值：meta.slots 声明槽位后写成`,
        `  //   act: [ctx.command(${js(a.op)}, ${js(a.target ?? "")}, ctx.value.slot(${js(key)}))]`,
        `  // 然后把它包进同样的 ctx.step(desc, { act, done: … }) 结构。`,
        "",
      );
      continue;
    }
    if (a.op === "tab" && a.action !== "switch") {
      // F81：tab list/未知动作行不生成动作也不计步（list 免费只读；不发明）。
      body.push(`  // tab ${a.action ?? "?"} 轨迹行不生成动作（list 免费只读/未知动作，不发明）`, "");
      continue;
    }
    stepNo += 1;
    const id = stepIdOf(stepNo, a.op);
    const desc = `${a.op}${a.target === undefined ? "" : ` ${a.target}`}`.slice(0, 80);
    const hints = Array.isArray(a.observe_hints) && a.observe_hints.length > 0 ? a.observe_hints : [];
    const marker = a.changed === false ? "（轨迹 changed=false：页面无变化，done 需特别核对）" : "";
    // 只认显式 pilot 步号：手写 act 行没有 step，不能按骨架位置猜（会绑到别人的快照）。
    const induced = a.step === undefined ? null : input.doneByStep?.get(a.step) ?? null;
    body.push(`  // ── step ${stepNo} · ${desc}${marker}`);
    if (hints.length > 0) {
      body.push(`  // observe_hints（采自观察面，同一 hintMatch 自证；可照抄进 ctx.hint/command）：`);
      for (const h of hints.slice(0, 6)) body.push(`  //   - ${js(h)}`);
    } else {
      body.push(`  // observe_hints：轨迹未采到候选（观察面未命中）——先用 amber session observe 或 inspect 核对。`);
    }
    const doneCandidate = doneCandidateFor(a);
    const emitsDone = usesDoneStep(a);
    if (induced !== null && emitsDone) {
      emittedDone += 1;
      body.push(`  // done：由动作前/后状态归纳（判别式：动作前 false、动作后 true；一次归纳=候选，未做多次重放）；轨迹落点 ${js(a.url ?? "")}`);
    } else if (induced === null) {
      if (input.induce === true && emitsDone) unresolvedDone.push(stepNo);
      body.push(`  // TODO done（未归纳）：轨迹落点 ${js(a.url ?? "")}`);
      if (doneCandidate !== null) {
        body.push(`  //   候选信号（未验证，按站点实况核对后再启用）：${doneCandidate}`);
      } else {
        body.push(`  //   候选信号：本步没有可用的落点 URL；用 actions 之后的页面证据（如 css_exists_text）自拟。`);
      }
      body.push(`  //   替换下面的占位符 ${js(EXPORT_DONE_PLACEHOLDER)} 后，真跑才会认完成。`);
    }
    const doneExpr = induced === null ? `ctx.judge.url(${js(EXPORT_DONE_PLACEHOLDER)})` : JSON.stringify(induced);
    if (a.op === "scroll") {
      body.push(...scrollExportOf(a, { stepNo, id, desc, doneExpr }));
      continue;
    }
    if (a.op === "set_range") { body.push(...rangeStepOf(a, where)); continue; }
    if (a.op === "tab") {
      // F81：switch 生成 ctx.switchTab 原语（自身计 1 个 flow step）。轨迹只存了**落点事实**
      //（from/to），没存当时的 match 口径——导出按 URL 子串重建（确定性最高），URL 缺失退
      // index；作者可按现场改 titleContains/index。ctx.switchTab 要求恰好 1 个匹配
      //（0/多 = config_error 响亮失败，不静默选）。
      const matchParts: string[] = [];
      if (typeof a.to_url === "string" && a.to_url.trim() !== "") {
        matchParts.push(`urlContains: ${js(a.to_url)}`);
      }
      if (matchParts.length === 0 && typeof a.to_index === "number") {
        matchParts.push(`index: ${a.to_index}`);
      }
      const titleAlt = typeof a.to_title === "string" && a.to_title.trim() !== ""
        ? `；备选口径：titleContains ${js(a.to_title)}`
        : "";
      if (matchParts.length === 0) {
        body.push(
          `  // ── ⚠ ${where} —— tab switch 缺落点事实（无 url/index），未生成动作 ──────────────`,
          `  // 按现场手写：await ctx.switchTab({ urlContains: "…" });${titleAlt}`,
          "",
        );
        continue;
      }
      body.push(
        `  // 导出为 ctx.switchTab（自身计 1 个 flow step；轨迹事实 from=${js(a.from_url ?? "")}${titleAlt}）：`,
        `  await ctx.switchTab({ ${matchParts.join(", ")} });`,
        "",
      );
      continue;
    }
    const act = a.op === "click"
      ? `ctx.hint(${js(a.target ?? "")})`
      : `[ctx.command(${js(a.op)}, ${js(a.target ?? "")})]`;
    body.push(
      `  const s${stepNo} = await ctx.step(${js(desc)}, {`,
      `    id: ${js(id)},`,
      `    act: ${act},`,
      `    done: ${doneExpr},`,
      `  });`,
      `  if (!s${stepNo}.ok) ctx.fail(s${stepNo}.stopCode ?? "step_failed", s${stepNo}.reason);`,
      "",
    );
  }

  for (const m of marks) body.push(`  // mark: ${m}`);

  if (input.induce === true) {
    if (input.finalSignal === null || input.finalSignal === undefined) {
      warnings.push("未声明 final_signal：meta.invariants 为空，导出是 draft（不计落地率）");
    }
    if (unresolvedDone.length > 0) {
      warnings.push(`第 ${unresolvedDone.join(", ")} 步未能归纳 done（缺 before/after 快照或没有判别信号）：仍是占位符（draft）`);
    }
  }
  if (!actions.some((a) => a.ok)) warnings.push("轨迹里没有成功的动作：骨架只有注释，真跑前请补动作");
  if (entry === null) warnings.push("轨迹里没有 open 事件：meta.site.pages.entry 未生成，第一步需要作者补 url 或先 open 入口页");
  if (hosts.length === 0) warnings.push("无法从轨迹推导 hosts（没有 open/动作 URL）：请在 meta.hosts 补允许主机");

  const pagesLine = entry === null
    ? `// TODO 入口页未记录：补 site.pages.entry 后把 flow 开头的 openPage 打开。\n  site: { pages: {} },`
    : `site: { pages: { entry: ${js(entry)} } },`;
  const openLine = entry === null
    ? `// TODO 入口页：轨迹里没有 open 事件——补 meta.site.pages.entry 后再启用下一行。\n  // await ctx.openPage("entry");`
    : `await ctx.openPage("entry");`;
  const invariantsLine = input.finalSignal === null || input.finalSignal === undefined
    ? "invariants: [],"
    : `invariants: [{ id: "final", signal: ${JSON.stringify(input.finalSignal)} }],`;
  const hasFinal = input.finalSignal !== null && input.finalSignal !== undefined;
  const invariantNote = hasFinal
    ? "  // 结束态不变量：走查声明的 final_signal（导出只搬运，不发明）。"
    : input.induce === true
      ? "  // 结束态不变量：未声明 final_signal（draft；不计落地率），留空由作者补。"
      : "  // 结束态不变量：导出不发明，留空由作者补（空数组 = ctx.done() 恒过）。";
  const inducedAll = input.induce === true && hasFinal && unresolvedDone.length === 0;
  const discipline = input.induce === true
    ? ` *   - done 由动作前/后状态归纳（判别式：动作前 false、动作后 true；一次归纳=候选，未做多次重放）；${inducedAll
      ? "final_signal 已映射成 meta.invariants[0]。"
      : `仍有未归纳步或未声明 final_signal：这是 draft，不计落地率；未归纳步仍是占位符 ${js(EXPORT_DONE_PLACEHOLDER)}。`}`
    : ` *   - 只还原**动作序列**；done 信号**未归纳**，每步是占位符 ${js(EXPORT_DONE_PLACEHOLDER)}，\n *     轨迹观察到的落点 URL 只作为注释候选；归纳/验证信号请走 amber record（learn）通道。`;
  const flowNote = input.induce === true
    ? hasFinal && unresolvedDone.length === 0
      ? "  // done 由 before/after 归纳；预声明 final_signal 已映射成 meta.invariants。"
      : "  // 部分/全部 done 已由 before/after 归纳；未归纳步仍是占位符（draft）。"
    : `  // TODO done 待作者补：下面每个 step 的 done 都是占位符 ${js(EXPORT_DONE_PLACEHOLDER)}。`;

  const header = `/**
 * ${appId} —— 由 \`amber session export\` 从动作轨迹（--record）生成的 **app.mjs 骨架**。
 *
 * 生成纪律（不要期待它"直接能跑"）：
${discipline}
 *   - fill/select 的值在轨迹里只有 hash（--record 不落明文），以注释块保留，需作者补 slot 绑定。
 *   - 轨迹里失败的动作（ok:false）以注释块保留，不生成假动作。
 *   - 本骨架保证能过 \`amber apps check\`（dry、无浏览器）；真跑前必须补 done 并逐条核对。
 *
 * 下一步：amber apps check <id> → 编辑补 done/slot → amber run <id>（失败看 stopCode/reason）。
 */
`;

  const meta = `export const meta = (kit) => ({
  id: ${js(appId)},
  label: ${js(appId)},
  goal: ${js(goal)},
  hosts: ${JSON.stringify(hosts)},
  ${pagesLine}
  slots: {},
${invariantNote}
  ${invariantsLine}
});

export async function flow(ctx) {
${flowNote}
  // 骨架的最短演化路径：先跑 apps check（dry 必过）→ 补一个真实 done → run 单步试通 → 再补全。
  ${openLine}

${body.join("\n")}${body.length > 0 ? "\n" : ""}  await ctx.done();
}
`;

  return { source: header + meta, steps: stepNo, failed, unresolved, warnings, unresolvedDone, emittedDone };
}

/** scroll 三条路径（into_view / container / 旧轨迹）的导出：返回要写进 body 的行，不碰 buildAppSource 的计数。 */
function scrollExportOf(
  a: RecordedAction,
  ctx: { stepNo: number; id: string; desc: string; doneExpr: string },
): string[] {
  const { stepNo, id, desc, doneExpr } = ctx;
  if (a.scroll_mode === "into_view" || a.scroll_mode === "container") {
    // B2：新轨迹带 scroll_mode，按**实际发生的那一种**滚动导出。旧轨迹（无 mode）走下面
    // 既有映射，逐字节不变。
    const scrollTarget = a.target !== undefined && a.target !== "" ? a.target : "document";
    const fact = `moved=${a.moved === true}${a.delta === undefined ? "" : ` delta=${a.delta}`}`
      + `${a.scrollTop === undefined ? "" : ` scrollTop=${a.scrollTop}`}`;
    if (a.scroll_mode === "into_view") {
      // 滚入视口 = 命令闭集里**不带 to** 的 scroll（与 run 命令步同一条执行路径：
      // `_executeElement` 的 scroll 分支 → scrollIntoViewIfNeeded），不是容器滚动。
      return [
        `  // scroll 导出为命令闭集的 scroll（无 to = 滚入视口；轨迹事实 ${fact}）：`,
        `  const s${stepNo} = await ctx.step(${js(desc)}, {`,
        `    id: ${js(id)},`,
        `    act: [ctx.command("scroll", ${js(scrollTarget)})],`,
        `    done: ${doneExpr},`,
        `  });`,
        `  if (!s${stepNo}.ok) ctx.fail(s${stepNo}.stopCode ?? "step_failed", s${stepNo}.reason);`,
        "",
      ];
    }
    // 容器滚动 = `ctx.scrollList`（to/by 语义与 `_scrollWithLoc` 同一实现，by 优先于 to）。
    const parts: string[] = [];
    if (typeof a.by === "number" && Number.isFinite(a.by) && a.by !== 0) parts.push(`by: ${a.by}`);
    if (a.to === "top" || a.to === "page" || a.to === "bottom") parts.push(`to: ${js(a.to)}`);
    if (parts.length === 0) {
      // by=0 / 非法方向：轨迹里那次滚动不可能移动任何像素，不生成假动作。
      return [`  // 轨迹里的容器滚动没有可导出的方向（${fact}），未生成动作——按现场手写。`, ""];
    }
    return [
      `  // scroll 导出为容器滚动原语（轨迹 scroll_mode=container；事实 ${fact}）：`,
      `  await ctx.scrollList(${js(scrollTarget)}, { ${parts.join(", ")} });`,
      "",
    ];
  }
  // 旧轨迹（无 scroll_mode）：scroll 是纯 DOM 滚动原语（元素 scrollIntoView / document
  // scrollTop），导出用同一族原语 scrollList（各计 1 flow step），不伪装成点击。
  const target = a.target !== undefined && a.target !== "" && a.target !== "document" ? a.target : "document";
  const to = a.to === "top" || a.to === "page" ? a.to : "bottom";
  return [
    `  // scroll 导出为原语（轨迹里是 ${a.target === "document" ? "mw.scrollDocument" : "元素 scrollIntoView"}）：`,
    `  await ctx.scrollList(${js(target === "document" ? "document" : target)}, { to: ${js(to)} });`,
    "",
  ];
}

/**
 * `set_range` 轨迹行 → `ctx.setRange` 骨架（**只出请求值**，响应事实进注释）。
 *
 * 请求值取 `requested`（引擎对账用的原始请求数）——轨迹没有它就不生成动作（骨架不发明值）。
 * 响应事实（applied/accurate/achieved/strategy/吸附/多柄/档位文本）只进注释：作者核对用，
 * 不进代码（把它们写成动作会让骨架"重放一个观测值"，而不是重放一次请求）。
 */
function rangeStepOf(a: RecordedAction, where: string): string[] {
  const facts = `applied=${a.applied === true} accurate=${a.accurate === true}`
    + (typeof a.achieved === "number" ? ` achieved=${a.achieved}` : "")
    + (typeof a.strategy === "string" ? ` strategy=${a.strategy}` : "")
    + (typeof a.snapped_to === "number" ? ` snapped_to=${a.snapped_to}（请求值不在页面格点上，已吸附）` : "")
    + (typeof a.handles === "number" ? ` handles=${a.handles}（多柄控件）` : "")
    + (typeof a.valuetext === "string" ? ` valuetext=${js(a.valuetext)}` : "");
  if (typeof a.requested !== "number" || !Number.isFinite(a.requested)) {
    return [`  // ── ⚠ ${where} —— 轨迹没有请求值事实，未生成动作（按现场手写 ctx.setRange）。`, ""];
  }
  return [
    `  // set_range 导出为 ctx.setRange（轨迹事实 ${facts}）：`,
    `  await ctx.setRange(${js(a.target ?? "")}, { value: ${a.requested} });`,
    "",
  ];
}

/** done 候选只作为注释：从轨迹记录的落点 URL 取一个有辨识度的路径段（不验证、不归纳）。 */
function doneCandidateFor(a: RecordedAction): string | null {
  if (typeof a.url !== "string" || a.url.trim() === "") return null;
  try {
    const u = new URL(a.url);
    const segs = u.pathname.split("/").filter((s) => s !== "");
    const clean = (s: string): string => s.replace(/\.(html?|php|aspx?)$/i, "");
    let token = segs.length > 0 ? clean(segs[segs.length - 1]!) : "";
    // 默认页（index.html/空串）没有辨识度：退回上一段（.../travel_2/index.html → travel_2）。
    if ((token === "" || token === "index" || token === "default") && segs.length >= 2) {
      token = clean(segs[segs.length - 2]!);
    }
    if (token !== "" && token.length >= 3) {
      return `ctx.judge.url(${js(token)})${u.search === "" ? "" : " （或含 query 的更精确写法）"}`;
    }
    return u.hostname === "" ? null : `ctx.judge.url(${js(u.hostname)})`;
  } catch {
    return null;
  }
}

/** 写盘 + 自检形状（不跑 apps check；那一步由调用方/验收执行）。 */
export function exportSessionRecord(opts: ExportOptions): ExportResult {
  const record = path.resolve(opts.cwd ?? process.cwd(), opts.record);
  const read = readAnyRecord(record);
  const problems = [...read.problems];
  // pilot 格式空动作 = 大声失败（方向文档 §13 #2：无信号/无动作不得写成 `steps:0` 骨架；
  // 会话格式保持既有行为，D10）。`--allow-unresolved` 的 draft 口径留给 P0-2 的 done 归纳。
  if (read.kind === "pilot" && read.actions.length === 0) {
    problems.push("pilot trace contains no driving actions — nothing to export (drive at least one step, or export the session --record file)");
  }
  const appId = opts.id !== null && opts.id !== undefined && opts.id.trim() !== ""
    ? opts.id.trim()
    : slugAppId(record);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(appId)) {
    problems.push(`app id ${JSON.stringify(appId)} must be lowercase letters/digits/hyphens (use --id)`);
  }
  const induce = opts.induce === true;
  const finalSignal = opts.finalSignal ?? null;
  // 新键先校验再落盘：--final-signal 不带 --induce 也要过同一校验器（不得原样写进 invariants）。
  if (finalSignal !== null) {
    const sigProblems = validateSignalSpec(finalSignal, "session export --final-signal");
    if (sigProblems.length > 0) problems.push(...sigProblems);
  }
  if (induce && read.actions.length === 0) {
    problems.push("--induce needs driving actions in the record — an empty record cannot yield a replayable app");
  }
  const induced = induce
    ? induceDoneFor(read.actions, record, { cwd: opts.cwd, statesDir: opts.statesDir })
    : null;
  const doneByStep = induced?.doneByStep;
  const hosts = opts.hosts !== null && opts.hosts !== undefined && opts.hosts.length > 0
    ? [...opts.hosts]
    : dedupe([
      ...(read.entry === null ? [] : [hostOf(read.entry)]),
      ...read.actions.map((a) => hostOf(a.url)),
    ].filter((h): h is string => h !== null));
  const goal = opts.goal !== null && opts.goal !== undefined && opts.goal.trim() !== ""
    ? opts.goal.trim()
    : "（待作者补：一句话目标——轨迹只记录动作，不记录意图）";
  const built = buildAppSource({
    actions: read.actions, entry: read.entry, marks: read.marks, appId, goal, hosts,
    induce, ...(doneByStep === undefined ? {} : { doneByStep }), finalSignal,
  });
  if (induce && built.steps === 0) {
    problems.push("--induce produced no flow steps — nothing replayable to write");
  }
  if (induce && built.unresolvedDone.length > 0 && opts.allowUnresolved !== true) {
    const why = induced === null ? "" : ` (looked under ${induced.statesDir};`
      + ` gaps: ${induced.gaps.map((g) => `${g.step}=${g.reason}`).join(", ") || "none"})`;
    problems.push(
      `could not induce done for step(s) ${built.unresolvedDone.join(", ")}${why};`
      + " pass --allow-unresolved to write a draft",
    );
  }
  // draft 从**产物事实**算：非 induce 的占位符骨架、空 final_signal、未归纳步、fill 等未生成动作都算 draft。
  const draft = !induce || finalSignal === null || built.unresolvedDone.length > 0 || built.unresolved > 0;
  const placeholders = built.source.split(`done: ctx.judge.url(${JSON.stringify(EXPORT_DONE_PLACEHOLDER)})`).length - 1;
  if (induce && built.emittedDone > 0) {
    built.warnings.push("done 为一次归纳候选（动作前 false、动作后 true）；跨 run 稳定性未验证（重放由调用方/lane 负责）");
  }
  let outPath: string;
  const out = opts.out;
  if (out !== null && out !== undefined && out.trim() !== "") {
    const resolved = path.resolve(opts.cwd ?? process.cwd(), out);
    outPath = resolved.toLowerCase().endsWith(".mjs") ? resolved : path.join(resolved, "app.mjs");
  } else {
    outPath = path.join(amberflowHome(opts.env ?? process.env), "apps", appId, "app.mjs");
  }
  if (problems.length === 0) {
    if (fs.existsSync(outPath) && opts.force !== true) {
      problems.push(`${outPath} already exists (use --force to overwrite)`);
    } else {
      try {
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, built.source, "utf-8");
      } catch (e) {
        problems.push(`cannot write ${outPath}: ${(e as Error).message}`);
      }
    }
  }
  return {
    ok: problems.length === 0,
    problems,
    warnings: built.warnings,
    app_id: appId,
    path: outPath,
    steps: built.steps,
    failed_actions: built.failed,
    unresolved_actions: built.unresolved,
    done_placeholder: EXPORT_DONE_PLACEHOLDER,
    induced: problems.length === 0 ? built.emittedDone : 0,
    placeholders: problems.length === 0 ? placeholders : 0,
    draft: problems.length === 0 ? draft : true,
  };
}

function dedupe(xs: string[]): string[] {
  const out: string[] = [];
  for (const x of xs) if (!out.includes(x)) out.push(x);
  return out;
}
