/**
 * `amber session` —— 交互式试错会话。
 *
 * 这是 **authoring 面**的薄入口：真正的事务在 `src/app/session-runtime.ts`
 *（createCtx + BrowserMiddleware.actOnce + checkSignal —— 与正式 run 同一份实现）。
 * 本文件只做 CLI 形状：解析 flags、建会话、按 stdin/`--input` 逐行驱动、把退出码翻成进程码。
 *
 * 协议（stdout 纯 JSONL，stderr 人话）：
 *   stdin  每行一个请求对象：{"type":"open|observe|act|read|extract|waitFor|signal|snapshot|mark|close", ...}
 *   stdout 每行一个响应对象：{"id":…, "type":…, "ok":…}（与请求一一对应、同序）
 *
 * 纪律：不改任何既有命令的默认行为；不新增依赖；不 import 决策 provider。
 */
import path from "node:path";
import { parseArgs } from "node:util";
import type { CliContext } from "../context.ts";
import { diag, emitJson, say } from "../context.ts";
import { EXIT, usageError, usageFromParseError } from "../errors.ts";
import { successEnvelope } from "../json.ts";
import { amberflowHome, ensureDir } from "../../support/amberflow-home.ts";
import { parseRunDefaults } from "../../support/run-defaults.ts";
import { SESSION_DEFAULT_IDLE_TIMEOUT_MS, type SessionSink } from "../../app/session-runtime.ts";
import { runSession } from "../../app/session-runtime-entry.ts";
import { createHintMemory, type HintMemoryLike } from "../../model/hint-memory.ts";
import { exportSessionRecord } from "../../app/session-export.ts";
import { hostsEnvelopeLogLine, normalizeHostsEnvelope } from "../../engine/host-envelope.ts";
import { commandHelp } from "../registry.ts";
import { stringValue } from "../args.ts";
import { readStartOptions, type StartOptions } from "../../support/session-protocol.ts";

const EXPORT_USAGE = `amber session export --record <轨迹文件> [--out <app.mjs|目录>] [--id <appId>]
                     [--goal "<一句话>"] [--host HOST]... [--force] [--json]
                     [--induce] [--allow-unresolved] [--final-signal <JSON>] [--states-dir <目录>]`;

/** 从 `--url` 推 hosts（与 apps new 的推断同口径：只取主机名）。 */
function inferHosts(url: string | undefined): string[] | null {
  if (url === undefined || url.trim() === "") return null;
  try {
    const u = new URL(url);
    return u.hostname ? [u.hostname] : null;
  } catch {
    return null; // 相对仓库路径（file://）没有主机信封
  }
}

/**
 * `amber session export`：把 `--record` 轨迹还原成 app.mjs。
 * 缺省只出骨架（done 占位符）；`--induce` 用 pilot 的 `states/` 快照归纳 done，
 * 并把 `--final-signal` 映射成 `meta.invariants[0]`。生成物必须能过 `amber apps check`。
 */
export async function runSessionExport(args: string[], ctx: CliContext): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    say(ctx, `session export —— 把 --record 动作轨迹导出成 app.mjs（缺省骨架；--induce 归纳 done）\n\n语法：\n  ${EXPORT_USAGE}`);
    return EXIT.OK;
  }
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: false,
      options: {
        record: { type: "string" },
        out: { type: "string" },
        id: { type: "string" },
        goal: { type: "string" },
        host: { type: "string", multiple: true },
        hosts: { type: "string" },
        force: { type: "boolean" },
        induce: { type: "boolean" },
        "allow-unresolved": { type: "boolean" },
        "final-signal": { type: "string" },
        "states-dir": { type: "string" },
      },
    });
  } catch (err) {
    throw usageFromParseError(err);
  }
  const v = parsed.values;
  if (typeof v.record !== "string" || v.record.trim() === "") {
    throw usageError("session export 需要 --record <轨迹文件>（就是 `amber session --record` 写出的 JSONL）", {
      hint: "先跑一次 amber session --record <file>，再 export。",
      next: ["amber session --help", "amber help session"],
    });
  }
  const hosts: string[] = [];
  for (const h of v.host ?? []) for (const part of h.split(",")) if (part.trim()) hosts.push(part.trim());
  if (typeof v.hosts === "string") for (const part of v.hosts.split(",")) if (part.trim()) hosts.push(part.trim());
  let finalSignal: Record<string, unknown> | null = null;
  if (typeof v["final-signal"] === "string") {
    try {
      const parsed: unknown = JSON.parse(v["final-signal"]);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("must be a JSON object");
      }
      finalSignal = parsed as Record<string, unknown>;
    } catch (e) {
      throw usageError(`--final-signal 不是合法 JSON 对象：${(e as Error).message}`, {
        hint: '例：--final-signal \'{"css_exists":"#done"}\'',
      });
    }
  }
  const result = exportSessionRecord({
    record: v.record,
    out: typeof v.out === "string" ? v.out : null,
    id: typeof v.id === "string" ? v.id : null,
    goal: typeof v.goal === "string" ? v.goal : null,
    hosts: hosts.length > 0 ? hosts : null,
    force: v.force === true,
    induce: v.induce === true,
    allowUnresolved: v["allow-unresolved"] === true,
    finalSignal,
    statesDir: typeof v["states-dir"] === "string" ? v["states-dir"] : null,
    cwd: ctx.cwd,
    env: ctx.env,
  });
  if (!result.ok) {
    throw usageError(`session export 失败：\n  - ${result.problems.join("\n  - ")}`, {
      next: ["amber session --help"],
    });
  }
  if (ctx.globals.json) {
    emitJson(ctx, successEnvelope("session export", {
      app_id: result.app_id,
      path: result.path,
      steps: result.steps,
      failed_actions: result.failed_actions,
      unresolved_actions: result.unresolved_actions,
      done_placeholder: result.done_placeholder,
      induced: result.induced,
      placeholders: result.placeholders,
      draft: result.draft,
      warnings: result.warnings,
      next: [`amber apps check ${result.app_id}`, `amber run ${result.app_id}`],
    }));
    return EXIT.OK;
  }
  say(ctx, `导出 app.mjs：${result.path}`);
  say(ctx, `  app id: ${result.app_id}`);
  say(ctx, `  steps: ${result.steps}（失败动作 ${result.failed_actions} 条以注释保留，待补值/待手写 ${result.unresolved_actions} 条）`);
  if (result.induced > 0) say(ctx, `  done: 归纳 ${result.induced} 步（before/after 判别式；未归纳步仍是占位符）`);
  if (result.placeholders > 0) {
    say(ctx, `  done: 占位符 ${JSON.stringify(result.done_placeholder)} ×${result.placeholders} —— 真跑前必须替换`);
  }
  if (result.draft) say(ctx, "  draft: true（缺 final_signal 或仍有未归纳步；不计落地率）");
  for (const w of result.warnings) say(ctx, `  ⚠ ${w}`);
  say(ctx, `下一步：amber apps check ${result.app_id} → 补 done/slot → amber run ${result.app_id}`);
  diag(ctx, `[session export] 轨迹 ${path.resolve(ctx.cwd, v.record)} → ${result.path}`);
  return EXIT.OK;
}


/** `--hint-memory` 的显式关闭词（大小写不敏感）：与不传同义，不建目录/不建文件。 */
const OFF_WORDS = new Set(["off", "none", "false"]);

/**
 * `--hint-memory` 的落点解析与 sidecar 构造（缺省 off = null）。
 *
 * 落点只在用户作用域：`on` = `$AMBERFLOW_HOME/hint-memory/session.json`，其它非关闭词 = 显式
 * 文件（相对路径按 cwd 解析）。`off`/`none`/`false`（大小写不敏感）= 显式关闭 = 不传。
 * **不读 env、不写仓库**——与 run 面共用同一份 sidecar 格式，所以这里不新增元数据/TTL；
 * 上限 64 条由既有 LRU 实现承担。
 */
function sessionHintMemory(
  arg: string | undefined, cwd: string, env: NodeJS.ProcessEnv,
): { memory: HintMemoryLike | null; path: string | null } {
  const value = arg === undefined ? "" : arg.trim();
  // 模式词一律小写折叠后再判定（`ON`/`Off` 与 `on`/`off` 同义）：否则 `--hint-memory ON`
  // 会变成 cwd 下一个名为 ON 的 sidecar——和把 `off` 当文件写盘是同一类事故。
  const mode = value.toLowerCase();
  // 关闭词必须在落点解析之前拦下（而不是等 path.resolve 之后）：否则 `--hint-memory off`
  // 会变成 cwd 下一个名为 off 的 sidecar——用户以为关掉了，实际在写盘。
  if (value === "" || OFF_WORDS.has(mode)) return { memory: null, path: null };
  const hintPath = mode === "on"
    ? path.join(amberflowHome(env), "hint-memory", "session.json")
    : path.resolve(cwd, value);
  try {
    ensureDir(path.dirname(hintPath));
  } catch (e) {
    throw usageError(`--hint-memory 落点建不出来：${hintPath}（${e instanceof Error ? e.message : String(e)}）`, {
      next: ["amber session --help"],
    });
  }
  return { memory: createHintMemory({ path: hintPath, max: 64 }), path: hintPath };
}

/** CLI 启动选项的共享规格校验：按旧顺序分段取字段，失败转 usageError。 */
function readCliStartOptions(raw: Record<string, unknown>, only: readonly string[]): StartOptions {
  const read = readStartOptions("cli", raw, { deploymentHeadful: false }, only);
  if (!read.ok) {
    const details = read.error.details;
    const hint = typeof details?.["hint"] === "string" ? details["hint"] : undefined;
    const nextRaw = details?.["next"];
    const next = Array.isArray(nextRaw) ? nextRaw.filter((x): x is string => typeof x === "string") : undefined;
    throw usageError(read.error.reason, {
      ...(hint === undefined ? {} : { hint }),
      ...(next === undefined ? {} : { next }),
    });
  }
  return read.value;
}

export async function runSessionCommand(args: string[], ctx: CliContext): Promise<number> {
  // Phase 2：`session export` 是同一命令下的子动词（聚合在 session 面，见 docs）。
  if (args[0] === "export") return runSessionExport(args.slice(1), ctx);
  if (args.includes("--help") || args.includes("-h")) {
    say(ctx, commandHelp("session"));
    return EXIT.OK;
  }
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: false,
      options: {
        url: { type: "string" },
        host: { type: "string", multiple: true },
        hosts: { type: "string" },
        headful: { type: "boolean" },
        input: { type: "string" },
        out: { type: "string" },
        record: { type: "string" },
        "record-values": { type: "boolean" },
        "idle-timeout-ms": { type: "string" },
        "max-request-bytes": { type: "string" },
        // A2：act 缺省歧义策略（fail = 歧义不执行；act = 恢复旧行为）。
        "on-ambiguous": { type: "string" },
        // declared-DOM 解析开关（class-only 控件的唯一处方；缺省 declared）。
        "target-resolution": { type: "string" },
        // 有头窗口尺寸：maximized（最大化，保留浏览器 chrome）| fullscreen（全屏，F11 语义）。
        window: { type: "string" },
        // 操作者显式授权账号墙（缺省拒绝）：驾驶面默认不把用户送进登录页。
        "allow-login-wall": { type: "boolean" },
        // 修复记忆（缺省 off）："on" = 缺省落点；其它值 = 显式 sidecar 文件。
        "hint-memory": { type: "string" },
      },
    });
  } catch (err) {
    throw usageFromParseError(err);
  }
  const v = parsed.values;

  // hosts：--host 可重复 > --hosts 逗号表 > 从 --url 推断（与 meta.hosts 同一信封语义）。
  const explicitHosts: string[] = [];
  for (const h of v.host ?? []) for (const part of h.split(",")) if (part.trim()) explicitHosts.push(part.trim());
  if (typeof v.hosts === "string") for (const part of v.hosts.split(",")) if (part.trim()) explicitHosts.push(part.trim());

  const runId = `${Date.now().toString(36)}-${process.pid}`;
  const outDir = typeof v.out === "string" && v.out.trim() !== ""
    ? path.resolve(ctx.cwd, v.out)
    : path.join(amberflowHome(ctx.env), "session", runId);

  const num = (raw: string | undefined, flag: string, lo: number, hi: number, allowZero: boolean): number | undefined => {
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < lo || n > hi || (!allowZero && n === lo)) {
      throw usageError(`${flag} 需要 ${lo}..${hi} 的整数（拿到 ${JSON.stringify(raw)}）`, {
        next: [`amber session --help`],
      });
    }
    return n;
  };
  // 运行参数的配置默认值（AMBERFLOW_HEADFUL 等 env 层）：--headful 旗标仍最优先。坏配置响亮报错。
  const { defaults: runDefaults, errors: runDefaultErrors } = parseRunDefaults();
  const headful = v.headful === true || runDefaults.headful === true;
  const rawWindow = typeof v.window === "string" ? v.window.trim() : "";
  const rawHosts = explicitHosts.length > 0 ? explicitHosts : inferHosts(v.url);
  const startRaw = {
    headful,
    ...(rawWindow === "" ? {} : { window: rawWindow }),
    ...(rawHosts === null ? {} : { hosts: rawHosts }),
    ...(v["idle-timeout-ms"] === undefined ? {} : { idleTimeoutMs: v["idle-timeout-ms"] }),
    ...(v["target-resolution"] === undefined ? {} : { targetResolution: v["target-resolution"] }),
  };
  // 启动选项的共享规格按旧 CLI 校验顺序分段取值（同源规则，无第二套实现）。
  const startHead = readCliStartOptions(startRaw, ["headful", "idleTimeoutMs", "hosts"]);
  const idleTimeoutMs = startHead.idleTimeoutMs;
  // P1-B：声明期归一化 + 校验（`hostMatchesEnv` 只做全等/子域后缀，所以一条带
  // scheme/port/path/query 的声明**永远不可能**命中——它是一条永假规则）。这里把每条解释成
  // 它想说的 host，单条告警在会话起来后打到 stderr；解释结果本身也回显成人话（见下方 sink.log）。
  const hostsNorm = normalizeHostsEnvelope(startHead.hosts === undefined ? null : [...startHead.hosts]);
  const hosts = hostsNorm.hosts;

  const maxRequestBytes = num(v["max-request-bytes"], "--max-request-bytes", 1024, 16 * 1024 * 1024, false);
  // A2：--on-ambiguous 闭集 fail|act；非法值 = 用法错误（exit 2 系），不静默取缺省。
  const onAmbiguousRaw = v["on-ambiguous"];
  if (onAmbiguousRaw !== undefined && onAmbiguousRaw !== "fail" && onAmbiguousRaw !== "act") {
    throw usageError(`--on-ambiguous 需要 fail 或 act（拿到 ${JSON.stringify(onAmbiguousRaw)}）`, {
      hint: "缺省 fail（歧义不执行，回结构化 target_ambiguous + 候选证据）；act 恢复旧行为（直接执行可行动优先的第一个候选）。",
      next: ["amber session --help"],
    });
  }
  const startTarget = readCliStartOptions(startRaw, ["headful", "targetResolution"]);
  const targetResolutionRaw = startTarget.targetResolution === "off" || startTarget.targetResolution === "declared"
    ? startTarget.targetResolution
    : undefined;

  const { memory: hintMemory, path: hintMemoryPath } = sessionHintMemory(stringValue(v["hint-memory"]), ctx.cwd, ctx.env);

  const sink: SessionSink = {
    // stdout 只能是协议行：一行一个 JSON 对象（不缩进，绝不混人话）。
    respond: (obj) => ctx.stdout(JSON.stringify(obj)),
    log: (line) => diag(ctx, `[session] ${line}`),
  };
  diag(ctx, `[session] ${runId}  idle=${idleTimeoutMs ?? SESSION_DEFAULT_IDLE_TIMEOUT_MS}ms  out=${outDir}`);
  // P1-B：把"我传的 N 条被解释成了什么"与改写事实各回显一行（stderr 人话；无声明/无改写时
  // 分别是 null 与不出现，键集不变）。
  const hostsLog = hostsEnvelopeLogLine(hostsNorm);
  if (hostsLog !== null) sink.log(hostsLog);
  if (hostsNorm.warning !== null) sink.log(hostsNorm.warning);
  if (runDefaultErrors.length) {
    for (const e of runDefaultErrors) console.error(e);
    return 2;
  }
  const startWindow = readCliStartOptions(startRaw, ["headful", "window"]);
  const windowMode = startWindow.window === "maximized" || startWindow.window === "fullscreen"
    ? startWindow.window
    : undefined;
  if (hintMemoryPath !== null) diag(ctx, `[session] 修复记忆 ${hintMemory?.stats?.().entries ?? 0} 条（sidecar ${hintMemoryPath}；只作落空提示，不自动执行）`);
  const code = await runSession({
    url: v.url ?? null,
    hosts,
    // --headful（CLI 旗标）> AMBERFLOW_HEADFUL（env 层，桥配置页勾选 HEADFUL 时注入）
    // > 缺省 headless：与 run 的层叠同一条纪律。
    headful,
    ...(windowMode === undefined ? {} : { window: windowMode }),
    outDir,
    record: typeof v.record === "string" ? path.resolve(ctx.cwd, v.record) : null,
    // task-34：明文值只在作者显式 opt-in 时进轨迹（缺省仍只记 value_hash）。
    recordValues: v["record-values"] === true,
    inputFile: typeof v.input === "string" ? path.resolve(ctx.cwd, v.input) : null,
    // A2：缺省 fail（会话不再在歧义上"随便点第一个"）；--on-ambiguous act 恢复旧行为。
    onAmbiguous: onAmbiguousRaw === "act" ? "act" : "fail",
    // 账号墙授权：终端 flag 是 operator 层，进 pilot 的 appPolicy（不是 caller 的 drive.policy）。
    ...(v["allow-login-wall"] === true ? { allowLoginWall: true } : {}),
    // P0-C：缺省由 sessionTargetResolution 归一成 "declared"（这里只透传显式声明）。
    ...(targetResolutionRaw === undefined ? {} : { targetResolution: targetResolutionRaw }),
    ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
    ...(maxRequestBytes === undefined ? {} : { maxRequestBytes }),
    ...(hintMemory === null ? {} : { hintMemory }),
    verbose: ctx.globals.verbose,
    quiet: ctx.globals.quiet,
    env: ctx.env,
  }, sink);
  return code;
}
