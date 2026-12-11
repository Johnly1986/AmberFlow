#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REPO } from "../support/paths.ts";
import { decisionBaseUrl, envText } from "../support/decision-env.ts";
import { resolveConfig } from "../support/config-store.ts";
import { applyEnvNoOverwrite, restoreEnv, type MergeEnvResult } from "../support/merge-env.ts";
import { commandHelp, commandSpec, COMMANDS, globalHelp, helpCommandsPayload, OWN_TIMEOUT_COMMANDS, suggestion } from "./registry.ts";
import { HOME_NEXT, OVERVIEW_TEXT } from "../support/help-map.ts";
import { makeContext, say, emitJson, type CliContext, type GlobalOptions } from "./context.ts";
import { CliError, EXIT, formatCliError, usageError } from "./errors.ts";
import { errorEnvelope, successEnvelope } from "./json.ts";
import { type EntryRunner } from "./process.ts";
import { detectCliInvocation, INVOKE_FALLBACKS, LINK_HINT } from "./invocation.ts";

export interface MainOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  stdin?: NodeJS.ReadStream;
  isTTY?: boolean;
  runEntry?: EntryRunner;
}

interface Invocation {
  command: string | null;
  rest: string[];
  /** 命令后的原始参数（仅兼容层需要逐字节转发旧旗标）。 */
  rawRest: string[];
  globals: GlobalOptions;
  explicitConfig: string | null;
  /**
   * `--timeout` 是否由命令自己解释（`registry.OWN_TIMEOUT_COMMANDS`）。非 undefined 时旗标已原样
   * 放进 `rest`，`globals.timeout` 保持 null——它**不是**本次命令的墙钟，套上去只会把整条命令
   * 按单次操作的上限掐死（`test` 的 per-case 秒数尤其明显）。
   */
  ownTimeout: "sec" | "ms" | undefined;
  /** 命令前出现的 -h/--help；命令后的 help 交给命令自己。 */
  helpBeforeCommand: boolean;
  version: boolean;
}

function readVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf-8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function extractConfig(argv: string[]): { args: string[]; config: string | null } {
  const out: string[] = [];
  let config: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--config") {
      const v = argv[i + 1];
      // 与 --timeout 同一口径：值以 `-` 开头说明用户漏写了路径，悄悄把后面的旗标
      // 当文件名会变成"配了却像没配"的静默失败。
      if (v === undefined || v.startsWith("-")) {
        throw usageError("--config 需要一个文件路径", { next: ["amber --help"] });
      }
      config = v;
      i++;
      continue;
    }
    if (a.startsWith("--config=")) {
      config = a.slice("--config=".length);
      continue;
    }
    out.push(a);
  }
  return { args: out, config };
}

function parseInvocation(rawArgv: string[]): Invocation {
  const { args: argv, config } = extractConfig(rawArgv);
  const globals: GlobalOptions = { json: false, quiet: false, verbose: false, yes: false, noColor: false, timeout: null };
  let helpBeforeCommand = false;
  let version = false;
  let i = 0;
  while (i < argv.length) {
    const a = argv[i]!;
    if (a === "--json") { globals.json = true; i++; continue; }
    if (a === "--quiet" || a === "-q") { globals.quiet = true; i++; continue; }
    if (a === "--verbose") { globals.verbose = true; i++; continue; }
    if (a === "--yes") { globals.yes = true; i++; continue; }
    if (a === "--no-color") { globals.noColor = true; i++; continue; }
    if (a === "--timeout") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("-")) {
        throw usageError("--timeout 需要秒数", { next: ["amber --help"] });
      }
      globals.timeout = value;
      i += 2;
      continue;
    }
    if (a.startsWith("--timeout=")) {
      globals.timeout = a.slice("--timeout=".length);
      i++;
      continue;
    }
    if (a === "--help" || a === "-h") { helpBeforeCommand = true; i++; continue; }
    if (a === "--version" || a === "-V") { version = true; i++; continue; }
    if (a.startsWith("-") && i === 0) {
      throw usageError(`未知全局选项 '${a}'`, {
        hint: "全局选项只有 --json / --quiet / --verbose / --no-color / --yes / --config / --help / --version。",
        next: ["amber --help"],
      });
    }
    break;
  }
  // 全局 --no-color / --json / --yes 允许出现在命令后；命令解析器自己会再看到一次。
  if (argv.includes("--no-color")) globals.noColor = true;
  if (argv.includes("--json")) globals.json = true;
  if (argv.includes("--yes")) globals.yes = true;
  const command = argv[i] ?? null;
  const rawRest = argv.slice(i + 1);
  if (rawRest.includes("--version") || rawRest.includes("-V")) version = true;
  // 自己解析 `--timeout` 的命令面（registry.OWN_TIMEOUT_COMMANDS）：毫秒档原样留给命令，
  // 秒档照旧记进 globals（墙钟包装 + 命令各取所需）。不在表里的命令照旧全局吞掉。
  // 命令面在**剥掉全局旗标之后**判定（`commandPath` 同一份推导）：`apps --timeout 5000 rehearsal`
  // 与 `apps rehearsal --timeout 5000` 必须同判，而 `test --timeout 60` 的 `60` 不是子命令。
  const timeoutTokens: string[] = [];
  const rest: string[] = [];
  for (let j = 0; j < rawRest.length; j++) {
    const a = rawRest[j]!;
    if (a === "--quiet" || a === "-q") { globals.quiet = true; continue; }
    if (a === "--verbose") { globals.verbose = true; continue; }
    if (a === "--yes") { globals.yes = true; continue; }
    if (a === "--no-color") { globals.noColor = true; continue; }
    if (a === "--timeout") {
      const value = rawRest[j + 1];
      if (value === undefined || value.startsWith("-")) {
        throw usageError("--timeout 需要一个数值", { next: ["amber --help"] });
      }
      timeoutTokens.push(a, value);
      j++;
      continue;
    }
    if (a.startsWith("--timeout=")) { timeoutTokens.push(a); continue; }
    rest.push(a);
  }
  const ownTimeout = command === null ? undefined : OWN_TIMEOUT_COMMANDS[commandPath(command, rest)];
  if (timeoutTokens.length > 0) {
    // 自己的旗标：原样还给命令（毫秒/秒档都不进 globals 墙钟，单位由命令自己校验）。
    if (ownTimeout !== undefined) rest.push(...timeoutTokens);
    else globals.timeout = timeoutTokens.length === 1 ? timeoutTokens[0]!.slice("--timeout=".length) : timeoutTokens[1]!;
  }
  return { command, rest, rawRest, globals, ownTimeout, explicitConfig: config, helpBeforeCommand, version };
}

/** 有子命令（第二段）的命令面：帮助/分发与命令路径共用这一份名单。 */
const SUBCOMMAND_COMMANDS = ["apps", "config", "plan", "model", "test", "schema"];

function commandPath(command: string | null, rest: string[]): string {
  if (!command) return "amber";
  if (SUBCOMMAND_COMMANDS.includes(command) && rest[0] && !rest[0].startsWith("-")) {
    return `${command} ${rest[0]}`;
  }
  return command;
}

function syncConfigEnv(baseEnv: NodeJS.ProcessEnv, effective: NodeJS.ProcessEnv): MergeEnvResult {
  // 「已设键不覆盖」合并语义单源在 support/merge-env.ts（CLI 与原始工具入口共用）。
  return applyEnvNoOverwrite(baseEnv, effective);
}

function restoreConfigEnv(target: NodeJS.ProcessEnv, previous: Readonly<Record<string, string | undefined>>): void {
  restoreEnv(target, previous);
}

function reportError(ctx: CliContext, command: string, err: unknown, json: boolean): number {
  const cliErr = err instanceof CliError
    ? err
    : new CliError("INTERNAL", err instanceof Error ? err.message : String(err), {
      exitCode: EXIT.INCOMPLETE,
      hint: "这是未预期的内部错误；加 --verbose 可看堆栈。",
    });
  if (json) {
    emitJson(ctx, errorEnvelope(command, cliErr));
  } else {
    for (const line of formatCliError(cliErr)) ctx.stderr(line);
    if (ctx.globals.verbose && err instanceof Error && err.stack) ctx.stderr(err.stack);
  }
  return cliErr.exitCode;
}

class HelpRequested extends Error {}

async function dispatch(command: string, rest: string[], ctx: CliContext): Promise<number> {
  switch (command) {
    case "run": {
      const { runRun } = await import("./commands/run.ts");
      return runRun(rest, ctx);
    }
    case "record": {
      const { runRecord } = await import("./commands/record.ts");
      return runRecord(rest, ctx);
    }
    case "plan": {
      const { runPlan } = await import("./commands/plan.ts");
      return runPlan(rest, ctx);
    }
    case "apps": {
      const { runApps } = await import("./commands/apps.ts");
      return runApps(rest, ctx);
    }
    case "inspect": {
      const { runInspect } = await import("./commands/inspect.ts");
      return runInspect(rest, ctx);
    }
    case "session": {
      const { runSessionCommand } = await import("./commands/session.ts");
      return runSessionCommand(rest, ctx);
    }
    case "schema": {
      const { runSchema } = await import("./commands/schema.ts");
      return runSchema(rest, ctx);
    }
    case "doctor": {
      const { runDoctor } = await import("./commands/doctor.ts");
      return runDoctor(rest, ctx);
    }
    case "config": {
      const { runConfig } = await import("./commands/config.ts");
      return runConfig(rest, ctx);
    }
    case "model": {
      const { runModel } = await import("./commands/model.ts");
      return runModel(rest, ctx);
    }
    case "test": {
      const { main: testMain } = await import("./test.ts");
      return testMain(rest);
    }
    case "completion": {
      return completion(rest, ctx);
    }
    case "version": {
      const version = readVersion();
      if (ctx.globals.json) emitJson(ctx, successEnvelope("version", { version }));
      else say(ctx, `AmberFlow ${version}`);
      return 0;
    }
    case "help": {
      throw new HelpRequested();
    }
    default: {
      const names = COMMANDS.map((c) => c.name);
      const near = suggestion(command, names);
      throw usageError(`未知命令 '${command}'`, {
        hint: near ? `你是不是想用 '${near}'？` : "用 amber --help 查看可用命令。",
        next: [near ? `amber ${near} --help` : "amber --help"],
      });
    }
  }
}

async function home(ctx: CliContext): Promise<number> {
  const version = readVersion();
  let node = process.versions.node;
  let nodeOk = Number(node.split(".")[0] ?? 0) >= 22;
  let chromium: string | null = null;
  let modelReady = false;
  try {
    const { preflight } = await import("./start.ts");
    const p = preflight();
    node = p.node;
    nodeOk = p.nodeOk;
    chromium = p.chromium;
    modelReady = p.model;
  } catch {
    // 首页是轻量状态页：体检模块自己坏了也不该让 amber 无输出。
  }
  const serviceUrl = decisionBaseUrl(ctx.env);
  const modelName = envText(ctx.env, "AMBERFLOW_DECISION_MODEL");
  const provider = serviceUrl
    ? `service → ${serviceUrl}${modelName ? `（${modelName}）` : ""}`
    : modelReady
      ? `local → ${modelName || "english"}`
      : "rules-only";
  const { listAppInfos } = await import("./commands/apps.ts");
  const apps = await listAppInfos(ctx);
  const user = apps.filter((a) => a.source === "user").length;
  const invocation = detectCliInvocation(ctx.baseEnv);

  if (ctx.globals.json) {
    emitJson(ctx, successEnvelope("amber", {
      version,
      overview: OVERVIEW_TEXT,
      node: { version: node, ok: nodeOk },
      chromium,
      modelReady,
      provider,
      apps: { total: apps.length, user, builtin: apps.length - user },
      shown: apps.slice(0, 10),
      // 裸 `amber` 不在 PATH 时，`next` 里的写法照抄会 CommandNotFound——先说清楚。
      cli: { linked: invocation.linked, path: invocation.path, fallbacks: invocation.linked ? [] : [...INVOKE_FALLBACKS] },
    }, { next: HOME_NEXT.map((h) => "amber " + [h.cmd, h.args ?? ""].filter(Boolean).join(" ")) }));
    return 0;
  }

  // 概述层（层 1，唯一出处 help-map）：首页是纯 CLI 用户的第一眼。
  for (const line of OVERVIEW_TEXT.split("。")) {
    if (line.trim()) say(ctx, line.trim() + "。");
  }
  say(ctx, "");
  say(ctx, `AmberFlow ${version}`);
  say(ctx, "");
  say(ctx, `  Node        ${node}  ${nodeOk ? "✓" : "✗ 需要 ≥ 22.6"}`);
  say(ctx, `  Chromium    ${chromium ? "✓" : "✗ 未找到"}${chromium ? `  ${chromium}` : ""}`);
  say(ctx, `  决策源      ${provider}`);
  say(ctx, "");
  say(ctx, `应用（${apps.length} 个用户）`);
  const shown = apps.slice(0, 10);
  if (!shown.length) say(ctx, "  （没有发现应用）");
  for (const a of shown) {
    say(ctx, `  ${a.id.padEnd(16)} ${a.label.padEnd(28)} ${a.source === "user" ? "用户" : "内置"}`);
  }
  if (apps.length > shown.length) say(ctx, `  … 还有 ${apps.length - shown.length} 个，运行 amber apps list 查看。`);
  say(ctx, "");
  say(ctx, "规划新流程（高效规划六步法 v2.2 全文见 apps new 骨架注释）：");
  say(ctx, "  ① amber inspect 先看 → ② amber session --record <轨迹> + drive 委托驾驶（停驶接管）→ ③ export 还原骨架 + slots/done 清单");
  say(ctx, "  ④ amber apps check <id> --slot k=v 离线分支校验 + 信号 lint → ⑤ amber run <id> --trace 真跑留证 → ⑥ 失败取证判别");
  say(ctx, "");
  say(ctx, "下一步：");
  for (const h of HOME_NEXT) {
    say(ctx, `  ${("amber " + [h.cmd, h.args ?? ""].filter(Boolean).join(" ")).padEnd(44)} ${h.why}`);
  }
  if (!invocation.linked) {
    // 只在这条捷径真的不存在时说：否则就是把"照抄报错"留给用户自己踩。
    say(ctx, "");
    say(ctx, "提示：裸 amber 还不在 PATH（npm ci 不会装根包的 bin）。");
    say(ctx, `  现在可用：${INVOKE_FALLBACKS.join("  或  ")}`);
    say(ctx, `  想直接敲 amber：执行一次 ${LINK_HINT}`);
  }
  return 0;
}

function completion(args: string[], ctx: CliContext): number {
  const shell = args[0];
  const commands = COMMANDS.map((c) => c.name).join(" ");
  const scripts: Record<string, string> = {
    bash: `_amber_complete() {\n  local cur="\${COMP_WORDS[COMP_CWORD]}"\n  COMPREPLY=( $(compgen -W "${commands} help completion version" -- "$cur") )\n}\ncomplete -F _amber_complete amber`,
    zsh: `#compdef amber\n_arguments '1:command:(${commands} help completion version)'`,
    fish: `complete -c amber -f -a "${commands} help completion version"`,
    powershell: `Register-ArgumentCompleter -CommandName amber -ScriptBlock { param($wordToComplete) "${commands} help completion version".Split(' ') | Where-Object { $_ -like "$wordToComplete*" } }`,
  };
  if (!shell || !scripts[shell]) {
    throw usageError("completion 需要 bash / zsh / fish / powershell 之一", {
      hint: Object.keys(scripts).join(" / "),
      next: ["amber completion powershell"],
    });
  }
  say(ctx, scripts[shell]!);
  return 0;
}

export async function main(argv: string[] = process.argv.slice(2), options: MainOptions = {}): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  const baseEnv = { ...(options.env ?? process.env) };
  const jsonRequested = argv.includes("--json");
  const ctx = makeContext({
    cwd,
    env: { ...baseEnv },
    baseEnv,
    ...(options.stdout ? { stdout: options.stdout } : {}),
    ...(options.stderr ? { stderr: options.stderr } : {}),
    ...(options.stdin ? { stdin: options.stdin } : {}),
    ...(options.isTTY !== undefined ? { isTTY: options.isTTY } : {}),
    ...(options.runEntry ? { runEntry: options.runEntry } : {}),
    globals: {
      json: jsonRequested,
      quiet: false,
      verbose: false,
      yes: false,
      noColor: baseEnv.NO_COLOR !== undefined,
      timeout: null,
    },
  });

  let invocation: Invocation;
  try {
    invocation = parseInvocation(argv);
  } catch (err) {
    return reportError(ctx, "amber", err, jsonRequested);
  }
  ctx.globals = {
    ...invocation.globals,
    noColor: invocation.globals.noColor || baseEnv.NO_COLOR !== undefined,
  };
  ctx.explicitConfig = invocation.explicitConfig;

  if (invocation.ownTimeout === undefined && ctx.globals.timeout !== null) {
    const seconds = Number(ctx.globals.timeout);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return reportError(ctx, "amber", usageError("--timeout 需要正数秒", {
        next: ["amber --help"],
      }), jsonRequested);
    }
    const timeoutMs = seconds * 1000;
    const baseRunEntry = ctx.runEntry;
    ctx.runEntry = (entry, args, opts = {}) => baseRunEntry(entry, args, { ...opts, timeoutMs });
  }

  if (invocation.version) {
    const version = readVersion();
    if (ctx.globals.json) emitJson(ctx, successEnvelope("version", { version }));
    else say(ctx, `AmberFlow ${version}`);
    return 0;
  }
  if (invocation.helpBeforeCommand) {
    if (invocation.command && COMMANDS.some((c) => c.name === invocation.command)) {
      say(ctx, commandHelp(invocation.command));
    } else {
      say(ctx, globalHelp());
    }
    return 0;
  }
  if (invocation.command === "help") {
    const all = invocation.rest.includes("--all") || invocation.rest.includes("-a");
    const topic = invocation.rest.find((a) => !a.startsWith("-"));
    // 层 2 的 Agent 正规通道（docs/PROMPT_SYSTEM.md §3.2）：`--json` 下输出
    // 结构化 CommandSpec（含 when/flow），人类文本与机器契约并存。
    if (topic && COMMANDS.some((c) => c.name === topic) && ctx.globals.json) {
      const spec = commandSpec(topic)!;
      emitJson(ctx, successEnvelope("help", {
        command: spec.name,
        summary: spec.summary,
        when: spec.when ?? null,
        flow: spec.flow ?? [],
        usage: spec.usage,
        examples: spec.examples,
        flags: spec.flags,
        related: spec.related,
        semantic_contract: "amber schema ctx --json",
      }));
      return 0;
    }
    // 层 2 索引面：`amber help --json`（无命令名）输出结构化命令清单（不再回落人类文本）。
    if (ctx.globals.json) {
      emitJson(ctx, successEnvelope("help", {
        commands: helpCommandsPayload(),
        semantic_contract: "amber schema ctx --json",
        detail: "amber help <命令> --json",
      }));
      return 0;
    }
    if (!topic || all) {
      say(ctx, globalHelp(all));
      return 0;
    }
    if (topic === "all") {
      say(ctx, globalHelp(true));
      return 0;
    }
    if (!COMMANDS.some((c) => c.name === topic)) {
      return reportError(ctx, "help", usageError(`帮助主题 '${topic}' 不存在`, {
        hint: `可用：${COMMANDS.map((c) => c.name).join(" / ")}`,
        next: ["amber --help"],
      }), jsonRequested);
    }
    say(ctx, commandHelp(topic));
    return 0;
  }

  const resolved = resolveConfig(baseEnv, cwd, invocation.explicitConfig);
  const command = invocation.command;
  const exemptConfigErrors = command === "config" || command === "doctor"
    || command === "test" || command === null;
  if (resolved.errors.length && !exemptConfigErrors) {
    return reportError(ctx, commandPath(command, invocation.rest), new CliError("CONFIG",
      `配置不合法：\n${resolved.errors.map((e) => `  - ${e}`).join("\n")}`, {
        hint: "先修配置；amber config show 可以查看层叠与错误。",
        next: ["amber config show"],
      }), jsonRequested);
  }

  ctx.env = resolved.env;
  ctx.baseEnv = baseEnv;
  if (invocation.globals.noColor) {
    ctx.env.NO_COLOR = "1";
    process.env.NO_COLOR = "1";
  }
  // 合并作用于真实 process.env，快照与还原也必须针对它（拿副本还原 = 空操作）。
  const appliedEnv = syncConfigEnv(process.env, resolved.env);

  try {
    if (!command) {
      return await home(ctx);
    }
    try {
      return await dispatch(command, invocation.rest, ctx);
    } catch (err) {
      if (err instanceof HelpRequested) {
        say(ctx, globalHelp());
        return 0;
      }
      return reportError(ctx, commandPath(command, invocation.rest), err, jsonRequested || ctx.globals.json);
    }
  } finally {
    restoreConfigEnv(process.env, appliedEnv.previous);
    if (invocation.globals.noColor) {
      if (baseEnv.NO_COLOR === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = baseEnv.NO_COLOR;
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await main();
  process.exitCode = code;
}
