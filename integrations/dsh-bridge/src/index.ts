/**
 * AmberFlow bridge — the harness side of "the engine is called, not embedded".
 *
 * AmberFlow runs **flow apps**: one JS script per app (`apps/<id>/app.mjs` exporting `meta` and
 * `flow(ctx)`), where the script owns the control flow and the engine owns each step's target, gate,
 * action and completion signal. DOM signals are the only completion truth. This plugin turns the
 * checkout's CLIs into model-facing tools so a DSH session can drive them — and it deliberately adds
 * **no app logic of its own**:
 *
 * - `…_apps`      — list flow apps through `amber apps list --json` (no browser, no model).
 * - `…_app_show`  — metadata + the current `app.mjs` source + version anchors.
 * - `…_app_check` — load the script and dry-run its call sequence (no browser).
 * - `…_app_create`— generate a flow skeleton; the Agent edits the file itself.
 * - `…_run`       — run one flow app and return a compact summary of its artifacts.
 * - `…_status` / `…_test` — environment facts, real-site regression suite.
 * - `…_learn`     — one recording: induce signals and write a flow app only when a rules-only replay
 *                   of the generated script passes.
 *
 * `…_inspect` is **implemented but deliberately not registered** on the model surface: page
 * observation belongs to `…_session` `op:"observe"`, and one-shot read-only recon (AX evidence,
 * read-only CSS `probes`) stays on the CLI as `amber inspect --url <url> --json`. The tool body, the
 * `ctx.amberflow.inspect` service door and the ElementView `inspect` face are all kept intact — see
 * `EXPOSE_INSPECT_TOOL`.
 *
 * Trust boundary, stated out loud: the bridge spawns a foreign process from `repoPath`. It does not
 * route through the harness sandbox policy, so enabling this plugin means trusting that checkout.
 * @module @deepseek-ai/dsh-amberflow-bridge
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Volatile } from '@deepseek-ai/cordis'
// Type-only Context merges: `loader/volatile-update` (loader) and `ctx.settings` (settings).
// Erased at runtime — the running host provides both services.
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-settings'
import { decisionEndpointFromPage, fillArgMessage, listApps, type BridgeOptions, type JsonValue } from './bridge.ts'
import {
  appCheck, appShow, createApp, inspect, learn, runApp, status, test,
  createService, type AmberFlowRunArgs, type AmberFlowService,
} from './service.ts'
import { ELEMENT_DEFAULT_MAX, ELEMENT_MAX } from './element-view.ts'
import {
  RUN_BRIDGE_MESSAGES, RUN_TOOL_FIELDS, RUN_TOOL_PARAMETERS,
} from './run-contract.generated.ts'
// 语法/规划引导/概述层生成物（勿手改）：唯一出处是引擎的 grammar-prompt.ts、
// planning-playbook.ts 与 help-map.ts，这里只收字符串（桥不 import 引擎代码）；
// 漂移由 `npm run prompt-hit` 校验。
import { HINT_LEARN_NOTE, OVERVIEW_TEXT, STOP_ESCALATION_TEXT } from './grammar.generated.ts'
import {
  DEFAULT_MAX_SESSIONS, DEFAULT_SESSION_IDLE_MS, handleSessionTool, SessionManager, type SessionToolArgs,
} from './session.ts'
import {
  BRIDGE_ACT_OPS, BRIDGE_AMBIGUITY_MODES, BRIDGE_DRIVE_COMMANDS, BRIDGE_DRIVE_DRIVERS,
  BRIDGE_DRIVE_LIMITS, BRIDGE_EVIDENCE_AFTER_CAPS, BRIDGE_READ_WHATS, BRIDGE_SCROLL_TARGETS,
  BRIDGE_SESSION_CONCURRENCY,
  BRIDGE_SESSION_IDLE, BRIDGE_SESSION_OPS, BRIDGE_TAB_ACTIONS,
  BRIDGE_WINDOW_MODES,
} from './session-contract.generated.ts'

/**
 * C1：会话结果的模型可见渲染只给有界行数（完整形状在结构化 value 里，模型看不到）。
 * observe / extract 各显示 20 行；只有**溢出**时才追加两行（无溢出零新增文本）。
 * observe **没有 offset**（元素序随水合/动画变化，无稳定锚）：收窄用 selector/max，
 * 全量用 snapshot（pool-<n>.json）。
 */
const OBSERVE_DISPLAY = 20
const EXTRACT_DISPLAY = 20

/**
 * 驾驶回执里动作摘要的显示条数（本次响应 `events` 的 `type:"drive"` 行）。完整事件仍在结构化
 * value 里；文本面只给一眼能读完的量，溢出用计数收尾。
 */
const ACTIONS_DISPLAY = 6

/**
 * 模型可见工具面的开关：`…_inspect` 是否注册给模型。
 *
 * 产品决策（两派评估后的取舍）：`…_inspect` 与 `…_session` `op:"observe"` 都是"观察页面"，
 * 两个入口在模型面上抢同一个槽位，描述里的能力边界会被读成重复。因此**观察入口收敛到
 * `…_session` `op:"observe"`**；一次性只读勘察（AX 证据块、只读 CSS `probes`、`--summary`
 * 这类一次性面）留在人类/脚本可用的 CLI：`amber inspect --url <url> --json`。
 *
 * 「不可见」不等于「不存在」：工具定义、`ctx.amberflow.inspect` 服务门、CLI
 * `amber inspect`（`src/cli/commands/inspect.ts`）与合同表的 `inspect` face
 * （`SESSION_ELEMENT_VIEW_FACES`）全部原样保留；本开关置 `true` 即把工具放回模型面，
 * 无需改任何其它代码。类型写成 `boolean` 而不是字面量 `false`，避免 `if` 分支被判定为死代码。
 */
const EXPOSE_INSPECT_TOOL: boolean = false

// The package root is the consumer surface: another plugin imports these without reaching into `src/`
// (a published package ships only `lib/`).
export {
  appCheck, appShow, createApp, inspect, learn, newOutDir, runApp, status, test,
  type AmberFlowAppCheck, type AmberFlowAppDetail, type AmberFlowCreateArgs, type AmberFlowInspect,
  type AmberFlowInspectArgs, type AmberFlowLearnArgs, type AmberFlowTest, type AmberFlowTestArgs,
  type AmberFlowRunArgs, type AmberFlowService, type AmberFlowStatus,
} from './service.ts'
export {
  buildEnv, diagnoseFailure, firstLines, learnArgs, listApps, parseJsonDocument, parseSource,
  pruneRunDirs, runArgs, runProcess, stripAnsi, summarizeLearn, summarizeRun,
  type AppSummary, type BridgeOptions, type LearnSummary, type ProcessOutcome, type RunStep,
  type RunSummary,
} from './bridge.ts'

export const name = 'amberflow-bridge'
export const inject = ['tools']

/** Read one field of an opaque JSON object (CLI data, tool output) for rendering. */
function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? (value as { [key: string]: unknown })[key]
    : undefined
}

/** Deployment configuration for the bridge. */
export interface Config {
  /**
   * Absolute path of the AmberFlow checkout (the one holding `src/app/app-runner.ts`). Optional:
   * precedence is config > `AMBERFLOW_REPO` > the checkout this plugin module lives in
   * (a git-installed bundle contains the whole engine, so it self-locates).
   */
  repoPath?: string
  /** Node binary used for the external CLI; defaults to the running interpreter. */
  nodeBin?: string
  /** Hard wall-clock cap per call, ms (default 15 min: live runs are slow by nature). */
  timeoutMs?: number
  /** Whether this deployment permits dangerous tool steps (`--allow-dangerous`, dry-run gated). */
  allowDangerous?: boolean
  /** Model-visible tool-name prefix (default `amberflow`). */
  toolPrefix?: string
  /**
   * Environment policy for the engine child process: `inherit` (default) forwards everything, which
   * assumes the checkout is trusted with the session's environment; `allowlist` forwards only the
   * keys an engine run needs (PATH/HOME/certs/proxies/playwright) plus AMBERFLOW_* and `forwardEnv`.
   */
  envMode?: 'inherit' | 'allowlist'
  /** Extra environment variable NAMES forwarded when `envMode` is `allowlist` (exact keys). */
  forwardEnv?: string[]
  /**
   * How many newest per-call artifact directories (`$TMPDIR/dsh-amberflow-*`) to keep. Directories
   * stay removable only after an hour of age, so a live run is never pruned; 0 disables housekeeping.
   */
  keepRuns?: number
  /**
   * Override for the USER-scope apps root (`$AMBERFLOW_HOME`): the listing call runs with this
   * `AMBERFLOW_HOME`, so `amber apps list` resolves the same scope the CLI's runs write into.
   */
  appsHome?: string
  /**
   * Unified **decision service** endpoint.
   *
   * These three fields plus {@link Config.stepGapMs} and {@link Config.headful} are the ONLY
   * `.volatile()` fields in this Config, so the plugin's configuration page (`plugins.row.config`)
   * shows exactly them. The URL is forwarded to the engine child process **verbatim** (whitespace
   * trimmed only) as `AMBERFLOW_DECISION_BASE_URL`, together with `_API_KEY` / `_MODEL`; protocol
   * inference and endpoint suffixes happen in the engine (`src/model/decision-service.ts` /
   * `decision-openai.ts`), the only decision point. When the URL + token are both set the bridge
   * defaults runs to the `decision-service` provider. Empty means "not configured": runs keep the
   * local ONNX decision model (or rules-only).
   */
  modelBaseUrl?: Volatile<string>
  /** Bearer token for {@link modelBaseUrl}. Secret: the settings surface never reads it back. */
  modelApiKey?: Volatile<string | undefined>
  /** Decision model id (`AMBERFLOW_DECISION_MODEL`; empty = the provider's default). */
  modelName?: Volatile<string>
  /**
   * 步间距 (step gap, ms): minimum wait between two engine steps (`ctx.step` / `arrive` / `manual` /
   * `run`), forwarded to the engine child process as `AMBERFLOW_STEP_DELAY_MS`. The engine resolves
   * pace by precedence "explicit > `meta.pace` > env > 0", so an app that declares its own
   * `meta.pace` keeps winning over this machine-level default. `0` (default) adds nothing.
   */
  stepGapMs?: Volatile<number>
  /**
   * headful 开关（配置页）：浏览器窗口只有一个开关维度，所以只有一个 HEADFUL 布尔——勾选后
   * 引擎子进程一律注入 `AMBERFLOW_HEADFUL=1`（显示浏览器窗口），压过引擎配置层的
   * `runDefaults.headful=false`（env 层 > 配置文件层）；不勾选（默认）= 不注入任何东西，引擎按
   * 它自己的层叠走（CLI 旗标 > env > 配置文件，逐字节现状；想常驻无窗口在引擎 rc 里配
   * `AMBERFLOW_HEADFUL=0` 即可，工具调用显式给的 headful 参数是 CLI 旗标层，永远最优先）。
   */
  headful?: Volatile<boolean>
  /**
   * Idle TTL for `amberflow_session` sessions, ms (default 300_000). The BRIDGE owns this
   * semantic: the engine child is started with `--idle-timeout-ms 600000` as an orphan backstop
   * only (double-layer idle, Q3). `0`/absent = use the default; never creates a child by itself.
   */
  sessionIdleMs?: number
  /** Max concurrent `amberflow_session` sessions in this process (default 2). Q1: no identity binding. */
  maxSessions?: number
}

/** Schemastery schema for {@link Config}. */
export const Config = z.object({
  repoPath: z.string(),
  // No schema default on purpose: resolveOptions must tell "unset" from "set" to decide whether
  // the node_modules checkout needs the tsx launcher; `?? process.execPath` applies the fallback.
  nodeBin: z.string(),
  timeoutMs: z.natural().min(1000).default(900_000),
  allowDangerous: z.boolean().default(false),
  toolPrefix: z.string().default('amberflow'),
  envMode: z.union([z.const('inherit'), z.const('allowlist')]).default('inherit'),
  forwardEnv: z.array(z.string()).default([]),
  keepRuns: z.natural().default(30),
  appsHome: z.string(),
  // The plugin's configuration page shows exactly these three fields (settings projects only
  // volatile fields). They configure the unified decision service: the URL travels verbatim as
  // AMBERFLOW_DECISION_BASE_URL (the engine selects the protocol and appends the endpoint suffix),
  // while token/key/model become AMBERFLOW_DECISION_* for the engine CLI; a fully configured pair
  // makes app runs default to the `decision-service` provider.
  modelBaseUrl: z.string().default('').volatile(),
  // No schema default: the settings secret-presence marker is `value !== undefined`, so a default
  // would make an unset token read as "configured" in the configuration page.
  modelApiKey: z.string().role('secret').volatile(),
  modelName: z.string().default('').volatile(),
  // 步间距 (step gap): the pace field on the configuration page. Forwarded to the engine as
  // AMBERFLOW_STEP_DELAY_MS — the engine's `env` pace layer, which an app's own meta.pace still
  // overrides. 0..60000 ms like meta.pace; 0 (default) forwards nothing.
  stepGapMs: z.natural().max(60_000).default(0).volatile(),
  // headful 开关（取代本版本线里未发布的 headless 布尔与 windowMode 三态实验项）：勾选 → 子进程
  // 注入 AMBERFLOW_HEADFUL=1（显示窗口）；不勾选 → 不注入（引擎配置层叠决定）。工具显式 headful
  // 参数是 CLI 旗标层，仍最优先。
  headful: z.boolean().default(false).volatile(),
  // `amberflow_session` limits. Plain (non-volatile) fields on purpose: changing them means the
  // deployment restarts the session manager, while the tools themselves stay stateless per call.
  // Defaults never spawn anything: a session exists only after an explicit `open` op.
  sessionIdleMs: z.natural().min(BRIDGE_SESSION_IDLE.configMinMs).max(BRIDGE_SESSION_IDLE.configMaxMs)
    .default(DEFAULT_SESSION_IDLE_MS),
  maxSessions: z.natural().min(BRIDGE_SESSION_CONCURRENCY.configMinSessions)
    .max(BRIDGE_SESSION_CONCURRENCY.configMaxSessions).default(DEFAULT_MAX_SESSIONS),
})

/**
 * Walk up from a directory looking for a AmberFlow checkout (one holding `src/app/app-runner.ts`).
 * Used when no repoPath was configured: a git-installed bundle contains the whole engine, so the
 * plugin can locate its own checkout — a link/path install resolves to the same tree it always used.
 * @param fromDir - the directory to start from (typically this module's).
 * @returns the checkout root, or undefined when no ancestor is one.
 */
export function findCheckout(fromDir: string): string | undefined {
  let dir = path.resolve(fromDir)
  for (;;) {
    if (fs.existsSync(path.join(dir, 'src', 'app', 'app-runner.ts'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/** Whether a path sits inside a `node_modules` tree, where Node refuses its own type stripping. */
function underNodeModules(dir: string): boolean {
  return dir.split(/[\\/]/).includes('node_modules')
}

/**
 * Walk up each root chain looking for an installed tsx entry (`node_modules/tsx/dist/cli.mjs`).
 * The DSH host runs on tsx, so its install tree usually provides it; a profile that installed the
 * engine with hoisted deps may provide it too.
 * @param fromDirs - ancestor chains to search, in order.
 * @returns the absolute cli.mjs path, or undefined.
 */
function findTsxCli(fromDirs: string[]): string | undefined {
  for (const start of fromDirs) {
    let dir = path.resolve(start)
    for (;;) {
      const cli = path.join(dir, 'node_modules', 'tsx', 'dist', 'cli.mjs')
      if (fs.existsSync(cli)) return cli
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return undefined
}

/**
 * Read the current value behind a loader Volatile reference. Volatile Config fields are wrapped by
 * the loader (so an update can commit a new value without remounting the plugin); plain values pass
 * through unchanged (tests and older loader shapes).
 * @param value - a volatile reference or a plain config value.
 * @returns the current plain value, or undefined.
 */
function volatileValue<T>(value: T | { get(): T } | undefined): T | undefined {
  if (value !== undefined && typeof value === 'object' && value !== null
    && typeof (value as { get?: unknown }).get === 'function') {
    return (value as { get(): T }).get()
  }
  return value as T | undefined
}

/** Resolve defaults and verify the checkout really is one, at LOAD time rather than first call. */
function resolveOptions(config: Config): BridgeOptions {
  // Precedence: explicit config (a patch line) > AMBERFLOW_REPO > the pre-rename LAYAWEBUSE_REPO
  // (still honored so deployments written before the rename keep working) > own checkout.
  const envRepo = process.env.AMBERFLOW_REPO ?? process.env.LAYAWEBUSE_REPO
  const repoPath = config.repoPath !== undefined && config.repoPath !== ''
    ? path.resolve(config.repoPath)
    : envRepo !== undefined && envRepo !== ''
      ? path.resolve(envRepo)
      : findCheckout(path.dirname(fileURLToPath(import.meta.url)))
  if (repoPath === undefined) {
    throw new Error('amberflow-bridge: no AmberFlow checkout found — set Config.repoPath or AMBERFLOW_REPO')
  }
  if (!fs.existsSync(path.join(repoPath, 'src', 'app', 'app-runner.ts'))) {
    throw new Error(`amberflow-bridge: ${repoPath} is not an AmberFlow checkout (missing src/app/app-runner.ts)`)
  }
  const prefix = config.toolPrefix ?? 'amberflow'
  if (!/^[a-z][a-z0-9_]*$/.test(prefix)) {
    throw new Error(`amberflow-bridge: toolPrefix ${JSON.stringify(prefix)} must be lower_snake_case`)
  }
  // Node's own type stripping refuses .ts files under a node_modules tree (Node 22-24, no flag
  // overrides it). A git-installed bundle lives exactly there, so spawn through tsx instead —
  // unless the deployment already named its own launcher via nodeBin (a tsx binary also works).
  let tsxCli: string | undefined
  if (underNodeModules(repoPath) && config.nodeBin === undefined) {
    tsxCli = findTsxCli([
      repoPath,
      process.argv[1] === undefined ? path.dirname(process.execPath) : path.dirname(path.resolve(process.argv[1])),
    ])
    if (tsxCli === undefined) {
      throw new Error(
        `amberflow-bridge: the checkout ${repoPath} sits under node_modules, where Node cannot run `
        + 'its TypeScript CLIs (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING). No tsx was found from '
        + 'the checkout or the host install tree: install tsx into this profile, point '
        + 'Config.nodeBin at a tsx binary, or set AMBERFLOW_REPO to a checkout outside node_modules.',
      )
    }
  }
  // 步间距 from the configuration page: read through the volatile wrapper like the model fields.
  // Defensively clamped to 0..60000 (the schema already enforces it; NaN/debris reads as 0).
  const rawStepGapMs = Number(volatileValue(config.stepGapMs) ?? 0)
  return {
    repoPath,
    nodeBin: config.nodeBin ?? process.execPath,
    ...(tsxCli === undefined ? {} : { tsxCli }),
    timeoutMs: config.timeoutMs ?? 900_000,
    allowDangerous: config.allowDangerous ?? false,
    toolPrefix: prefix,
    envMode: config.envMode ?? 'inherit',
    forwardEnv: config.forwardEnv ?? [],
    keepRuns: config.keepRuns ?? 30,
    decisionModel: {
      endpoint: decisionEndpointFromPage(volatileValue(config.modelBaseUrl) ?? ''),
      apiKey: (volatileValue(config.modelApiKey) ?? '').trim(),
      model: (volatileValue(config.modelName) ?? '').trim(),
    },
    stepGapMs: Number.isFinite(rawStepGapMs)
      ? Math.min(60_000, Math.max(0, Math.floor(rawStepGapMs)))
      : 0,
    // headful 开关：volatile 布尔，只有显式 true 才生效（默认 false = 不注入，逐字节现状）。
    headful: volatileValue(config.headful) === true,
    // Auto-select the online decision provider only when the endpoint AND token are both present:
    // a half-configured page must not break runs that otherwise work on the local model.
    ...(decisionEndpointFromPage(volatileValue(config.modelBaseUrl) ?? '') !== ''
      && (volatileValue(config.modelApiKey) ?? '').trim() !== ''
      ? { decisionProvider: 'decision-service' as const }
      : {}),
    ...(config.appsHome === undefined ? {} : { appsEnv: { AMBERFLOW_HOME: config.appsHome } }),
  }
}

/**
 * Register the bridge tools on the calling context.
 * @param ctx - the Cordis context (must expose `ctx.tools`).
 * @param config - deployment configuration; a checkout that does not exist fails here, loudly.
 */
export function apply(ctx: Context, config: Config): void {
  const options = resolveOptions(config)
  const { toolPrefix } = options
  // Layer-1 overview (single source: engine help-map.ts, distributed verbatim via the
  // generated module — the bridge-side Agent has no AGENTS.md to read). Logging it once
  // here makes the plugin's index description and every tool registration share one text.
  ctx.logger.info(`amberflow-bridge: ${OVERVIEW_TEXT}`)
  // The plugin ships its own configuration page (the three model fields plus the step gap), so the
  // generic settings page must not also generate one for this entry. Optional service: a deployment
  // without Settings keeps working (page simply absent).
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), 'amberflow-bridge: own config page')
  })
  // Loader commits `.volatile()` field updates into the running references without remounting the
  // plugin, then emits this event. Re-resolve into the SAME options object so the tools and the
  // service (both closed over it) see the new endpoint immediately.
  ctx.on('loader/volatile-update', () => {
    try {
      Object.assign(options, resolveOptions(config))
    } catch (error) {
      ctx.logger.warn('amberflow-bridge: could not apply the updated model configuration; keeping the previous values')
      ctx.logger.warn(error)
    }
  })

  // Plugin-to-plugin door: another plugin injects `amberflow` and calls the engine directly, running
  // exactly the code the tools run (same options, same gates, same diagnostics).
  const service: AmberFlowService = createService(options)
  ctx.provide('amberflow', service)

  ctx.tools.register(defineTool({
    name: `${toolPrefix}_apps`,
    description:
      'List runnable flow apps and their metadata; use it to pick an app id for `*_run`, `*_app_show` '
        + 'or `*_app_check`. Here `*_<name>` means this bridge\'s tool of that name under any prefix. Each '
        + 'row gives id, label, goal, script path, source, invariant count and allowed hosts; a row with '
        + '`error` failed to load. `filter` matches id, label or goal case-insensitively. Starts no browser '
        + 'and calls no model.',
    parameters: {
      filter: { type: 'string', description: 'Case-insensitive substring match on app id, label or goal.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          apps: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                label: { type: 'string', required: true },
                goal: { type: 'string', required: true },
                path: { type: 'string', required: true },
                source: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                invariants: { type: 'integer', required: true },
                hosts: { type: 'array', required: true, items: { type: 'string' } },
                error: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.apps.length === 0
          ? 'No apps matched.'
          : value.apps.map(a => `${a.id}${a.label === '' || a.label === a.id ? '' : ` — ${a.label}`}`
            + ` (${String(a.invariants)} invariants, ${a.source}`
            + `${a.hosts.length ? `, hosts: ${a.hosts.join(',')}` : ''})`
            + `\n  app.mjs: ${a.path}`
            + (a.error === undefined ? '' : `\n  load error: ${a.error}`)).join('\n'),
      }],
    },
    async execute(args) {
      const apps = await listApps(options, args.filter ?? '')
      return {
        apps: apps.map(a => ({
          id: a.id,
          label: a.label,
          goal: a.goal,
          path: a.path,
          source: a.source,
          kind: a.kind,
          invariants: a.invariants,
          hosts: a.hosts,
          ...(a.error === undefined ? {} : { error: a.error }),
        })),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: `${toolPrefix}_run`,
    description:
      'Proof only: run one flow app end to end; declared end-state invariants decide pass/fail, a drive '
      + 'that looked right is not a verdict. Returns `status`, '
      + '`verified`, failed steps and report paths. `max_steps` is a budget, not a step index; used up = '
      + '`budget_exceeded` (status=partial, verified=false). `dry` dry-runs without a browser; '
      + '`ablate`/`provider` are experiment-only overrides. A killed call writes `run-killed.json`; raise '
      + '`timeout_sec` for long flows. Navigate via page controls; direct URL jumps can trip site risk '
      + 'controls. Escalation rule: '
      + STOP_ESCALATION_TEXT,
    // The parameter schema is the bridge projection of the shared run-args contract (generated by
    // `npm run run-args:gen`), so a new bridge field is added there rather than here. One fact from
    // that schema worth repeating where the tool is declared: `max_steps` is an EXECUTION BUDGET,
    // not a 1-based step index.
    parameters: RUN_TOOL_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          exitCode: { type: 'integer' },
          dry: { type: 'boolean', required: true },
          completed: { type: 'string', required: true },
          blocked: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                desc: { type: 'string', required: true },
                obstacle: { type: 'string', required: true },
              },
            },
          },
          blockedTotal: { type: 'integer', required: true },
          refused: { type: 'array', required: true, items: { type: 'string' } },
          failedTools: { type: 'array', required: true, items: { type: 'string' } },
          invariants: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              held: { type: 'integer', required: true },
              total: { type: 'integer', required: true },
              failed: { type: 'array', required: true, items: { type: 'string' } },
            },
          },
          reportPath: { type: 'string', required: true },
          timedOut: { type: 'boolean', required: true },
          stdoutTail: { type: 'string', required: true },
          // Which tier executed (`on` / `off(missing)` / `off(rules-only)` / `off(scripted)`) and the
          // decision-source tally. Absent only on older artifacts.
          model: { type: 'string' },
          decisions: { type: 'string' },
          status: { type: 'string' },
          verified: { type: 'boolean' },
          partial: { type: 'boolean' },
          resultPath: { type: 'string' },
          outDir: { type: 'string' },
          steps: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                index: { type: 'integer', required: true },
                desc: { type: 'string', required: true },
                status: { type: 'string', required: true },
                id: { type: 'string' },
                call: { type: 'string' },
                url: { type: 'string' },
                method: { type: 'string' },
                stop_code: { type: 'string' },
                obstacle: { type: 'string' },
              },
            },
          },
          // 06-C：dry/real 摘要的展示截断标注（配合 bridge.ts 的 steps_total 透传）。
          steps_total: { type: 'integer' },
          steps_truncated: { type: 'boolean' },
          failure: {
            type: 'object',
            additionalProperties: false,
            properties: {
              step: { type: 'integer', required: true },
              desc: { type: 'string', required: true },
              stop_code: { type: 'string' },
              obstacle: { type: 'string' },
            },
          },
          // S1：引擎 result 的 warnings[]（前进性 flags 等）；缺省不出现（旧产物同形状）。
          warnings: { type: 'array', items: { type: 'string' } },
          // §8 步 5：真实求援的结构化请求（stop 模式）；只在引擎写了 result.rescue 时出现。
          rescue: {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', required: true },
              mode: { type: 'string', required: true },
              why_stuck: {
                type: 'object',
                additionalProperties: false,
                required: true,
                properties: {
                  summary: { type: 'string', required: true },
                  stop_code: { type: 'string' },
                  step_id: { type: 'string' },
                },
              },
              what_would_unblock: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
      render: (_args, value) => {
        if (value.dry) {
          return [{
            type: 'text',
            text: `DRY ${String(value.steps?.length ?? 0)} call(s)`
              + (value.steps_truncated === true
                ? ` (display truncated: showing ${String(value.steps?.length ?? 0)} of ${String(value.steps_total ?? '?')}; the full sequence was validated)`
                : '')
              + ` — nothing executed, nothing verified`
              + (value.model ? ` (model tier: ${value.model})` : '')
              + (value.steps && value.steps.length
                ? `:\n${value.steps.map(s => `${String(s.index)}. [${s.call ?? 'step'}] ${s.desc}`
                  + `${s.url ? ` → ${s.url}` : ''}`).join('\n')}`
                : ''),
          }]
        }
        const named = value.blockedTotal + value.failedTools.length + value.refused.length
        // A run can also stop without a failed step to name — killed at the timeout, or a non-zero
        // exit the artifact does not reflect — so say that rather than printing a bare FAIL.
        // C8 (round 04, 已改待重启验证): a PARTIAL budget stop is an intended stop and already
        // carries its own "(partial run: execution budget used up)" note — the bare
        // "; stopped: exit 0" suffix read like an abnormal halt, so suppress it for partial runs.
        const stopped = !value.ok && named === 0 && value.partial !== true
          ? value.timedOut
            ? '; stopped: timed out'
            : value.exitCode === undefined ? '' : `; stopped: exit ${String(value.exitCode)}`
          : ''
        const status = value.status ?? (value.ok ? 'passed' : 'failed')
        return [{
          type: 'text',
          text: `${status.toUpperCase()} ${value.completed}`
            + `; verified ${value.verified === true ? 'yes' : 'no'}`
            + (value.partial ? ' (partial run: execution budget used up)' : '')
            + `; invariants ${String(value.invariants.held)}/${String(value.invariants.total)}`
            + (value.blockedTotal ? `; blocked ${String(value.blockedTotal)}: `
              + value.blocked.map(b => `${b.desc} (${b.obstacle})`).join(' | ') : '')
            + (value.failedTools.length ? `; tool steps failed: ${value.failedTools.join(' | ')}` : '')
            + (value.refused.length ? `; not executed: ${value.refused.join(', ')}` : '')
            // S0：first-failure 只在**非 passed** 时输出——passed 同屏出现 “first failure” 会把
            // 一次成功的运行读成失败（脚本已处理/恢复的 transient 失败不是最终结论）。
            + (status !== 'passed' && value.failure
              ? `; first failure: step ${String(value.failure.step)} ${value.failure.desc}`
                + `${value.failure.stop_code ? ` (${value.failure.stop_code})` : ''}`
              : '')
            + (value.warnings?.length
              ? `\nwarnings: ${value.warnings.map(w => `- ${w}`).join(' | ')}`
              : '')
            // §8 步 5：真实求援透传——Agent 第一眼看到「为什么需要人」与解锁路径。
            + (value.rescue
              ? `\nrescue: ${value.rescue.kind} (${value.rescue.mode}) — ${value.rescue.why_stuck.summary}`
                + `${value.rescue.why_stuck.stop_code ? ` [${value.rescue.why_stuck.stop_code}]` : ''}`
                + (value.rescue.what_would_unblock?.length
                  ? `\nunblock: ${value.rescue.what_would_unblock.map(u => `- ${u}`).join(' | ')}`
                  : '')
              : '')
            + stopped
            + (value.model ? `; model: ${value.model}` : '')
            + (value.decisions ? `\ndecisions: ${value.decisions}` : '')
            + (value.resultPath ? `\nresult: ${value.resultPath}` : '')
            + (value.reportPath ? `\nreport: ${value.reportPath}` : '\nno report was written'),
        }]
      },
    },
    async execute(args) {
      // A Map, not an object: `slots['__proto__'] = v` writes through the prototype setter, which
      // silently drops the value and hides the key from both the duplicate check and `Object.entries`.
      const slots = new Map<string, string>()
      for (const entry of args.slots ?? []) {
        const at = entry.indexOf('=')
        if (at <= 0) {
          throw new Error(fillArgMessage(RUN_BRIDGE_MESSAGES.slotFormat, { value: JSON.stringify(entry) }))
        }
        const key = entry.slice(0, at)
        // The CLI treats a repeated slot as a usage error; catching it here keeps the bridge from
        // silently dropping the first value before the CLI ever sees the duplicate.
        if (slots.has(key)) {
          throw new Error(fillArgMessage(RUN_BRIDGE_MESSAGES.slotDuplicate, { value: JSON.stringify(key) }))
        }
        slots.set(key, entry.slice(at + 1))
      }
      // Tool parameter → camelCase comes from the shared contract; only the slot bag needs its own
      // collection step (array of `k=v` → record) because the engine CLI takes repeated flags.
      const runValues: Record<string, unknown> = {}
      for (const field of RUN_TOOL_FIELDS) {
        const value = (args as unknown as Readonly<Record<string, unknown>>)[field.param]
        if (value === undefined) continue
        // `Object.fromEntries` defines own properties, so even a `__proto__` slot reaches the CLI.
        runValues[field.key] = field.collect === 'slots' ? Object.fromEntries(slots) : value
      }
      // The deployment gate lives in the shared call, so the service refuses it identically.
      const { summary } = await runApp(options, runValues as unknown as AmberFlowRunArgs)
      return {
        ok: summary.ok,
        ...(summary.exitCode === null ? {} : { exitCode: summary.exitCode }),
        dry: summary.dry,
        completed: summary.completed,
        blocked: summary.blocked,
        blockedTotal: summary.blockedTotal,
        refused: summary.refused,
        failedTools: summary.failedTools,
        invariants: summary.invariants,
        reportPath: summary.reportPath,
        timedOut: summary.timedOut,
        stdoutTail: summary.stdoutTail,
        ...(summary.model === undefined ? {} : { model: summary.model }),
        ...(summary.decisions === undefined ? {} : { decisions: summary.decisions }),
        ...(summary.status === undefined ? {} : { status: summary.status }),
        ...(summary.verified === undefined ? {} : { verified: summary.verified }),
        ...(summary.partial === undefined ? {} : { partial: summary.partial }),
        ...(summary.resultPath === undefined ? {} : { resultPath: summary.resultPath }),
        outDir: summary.outDir,
        ...(summary.steps === undefined ? {} : { steps: summary.steps }),
        ...(summary.failure === undefined ? {} : { failure: summary.failure }),
        ...(summary.warnings === undefined ? {} : { warnings: summary.warnings }),
        ...(summary.rescue === undefined ? {} : { rescue: summary.rescue }),
      }
    },
  }))

  const appDetailSchema = {
    type: 'object' as const,
    additionalProperties: false,
    properties: {
      app: { type: 'string', required: true },
      label: { type: 'string', required: true },
      goal: { type: 'string', required: true },
      /** The ONE writable location: `apps/<id>/app.mjs`. */
      path: { type: 'string', required: true },
      source: { type: 'string', required: true },
      script_sha256: { type: 'string', required: true },
      plan_sha256: { type: 'string', required: true },
      hosts: { type: 'array', required: true, items: { type: 'string' } },
      slots: { type: 'object', required: true, additionalProperties: true },
      required_slots: { type: 'array', required: true, items: { type: 'string' } },
      sources: { type: 'array', required: true, items: { type: 'string' } },
      invariants: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
      policy: { type: 'object', additionalProperties: true },
      pace: { type: 'object', additionalProperties: true },
      /** Current script source (`--code`). */
      code: { type: 'string' },
      code_truncated: { type: 'boolean' },
    },
  } as const

  ctx.tools.register(defineTool({
    name: `${toolPrefix}_status`,
    description:
      OVERVIEW_TEXT + '\n\n'
        + 'Environment check (no browser/model): node, chromium, model, decision source + ask probe.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          node: { type: 'object', required: true, additionalProperties: true },
          chromium: { type: 'object', required: true, additionalProperties: true },
          model: { type: 'object', required: true, additionalProperties: true },
          provider: { type: 'object', required: true, additionalProperties: true },
          llm: { type: 'object', required: true, additionalProperties: true },
        },
      },
      render: (_args, value) => {
        // A5：探针只在它真跑过时出现（无在线决策源 / 部署侧关掉时缺省缺席，旧输出不变）。
        const probe = field(value.provider, 'ask_probe')
        const probeTag = probe === undefined
          ? ''
          : `; ask probe ${field(probe, 'ok') === true ? 'ok' : 'FAILED'}`
        return [{
          type: 'text',
          text: `${value.ok ? 'READY' : 'CHECK'}; node ${String(field(value.node, 'version') ?? '?')}; `
            + `chromium ${field(value.chromium, 'ok') === true ? 'ok' : 'missing'}; `
            + `model ${field(value.model, 'ready') === true ? 'ready' : 'missing'}; `
            + `decision ${String(field(field(value.provider, 'default'), 'name') ?? '?')}`
            + `${probeTag}; `
            + `outer LLM ${field(value.llm, 'configured') === true ? 'configured' : 'stub'}`,
        }]
      },
    },
    async execute() {
      return status(options)
    },
  }))

  ctx.tools.register(defineTool({
    name: `${toolPrefix}_app_show`,
    description:
      'Read one flow app before editing it: metadata, writable script path, version anchors and current '
        + '`app.mjs` source. Loads the script without a browser or run; the bridge never writes app code, '
        + 'you edit the file yourself.',
    parameters: {
      app: { type: 'string', required: true, description: 'App id from `*_apps`.' },
    },
    output: {
      schema: appDetailSchema,
      render: (_args, value) => [{
        type: 'text',
        text: `${value.app} — ${value.goal}`
          + `\npath: ${value.path} (${value.source})`
          + `\nhosts: ${value.hosts.join(',') || '-'}`
          + ` · slots: ${Object.keys(value.slots).join(',') || '-'}`
          + ` · required: ${value.required_slots.join(',') || '-'}`
          + ` · invariants: ${String(value.invariants.length)}`
          + `\nscript_sha256: ${value.script_sha256} · plan_sha256: ${value.plan_sha256}`
          + (value.code_truncated === true ? '\n(code truncated by the CLI; read the path for the rest)' : '')
          + (value.code === undefined ? '' : `\n\n${value.code}`),
      }],
    },
    async execute(args) {
      return appShow(options, args.app)
    },
  }))

  ctx.tools.register(defineTool({
    name: `${toolPrefix}_app_check`,
    description:
      'Offline gate before spending a run: validate a flow app — load `app.mjs`, dry-run its `flow(ctx)` '
        + 'call sequence. Checks '
        + 'targets, signals, slots and commands without a browser; returns per-app problems with the script '
        + 'line when available. An empty list means the script loads and its call sequence is legal, not '
        + 'that page state will hold.',
    parameters: {
      app: { type: 'string', required: true, description: 'App id from `*_apps`.' },
      slots: {
        type: 'array', items: { type: 'string' },
        description: 'Slot values for the offline branch check, in the same `key=value` format as `*_run` slots. '
          + 'Required slots still need a declared default in meta.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          checked: { type: 'integer', required: true },
          results: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                app: { type: 'string', required: true },
                path: { type: 'string', required: true },
                problems: { type: 'array', required: true, items: { type: 'string' } },
              },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? 'VALID'
          : value.results.map(r => `${r.app}: ${r.problems.join('; ')}`).join('\n'),
      }],
    },
    async execute(args) {
      return appCheck(options, args.app, args.slots)
    },
  }))

  // 工具体保留、注册受开关控制（模型面不再有这个工具）：见 EXPOSE_INSPECT_TOOL 的取舍说明。
  const inspectTool = defineTool({
    name: `${toolPrefix}_inspect`,
    description:
      'Read-only probe before delegating: title, URL and verified hint candidates on a live page. '
        + 'Returns elements with `hint_candidates`, AX-tree evidence and engine advisories. '
        + 'Element rows use the same ElementView contract as `*_session` `op:"observe"`; `ref` is a display '
        + 'anchor, not an act address, and the `hint_candidates` are the strings to copy: never invent CSS. '
        + '`structure_path` is diagnostic only, not a target. Starts its own one-shot session; use '
        + '`*_session` for repeated in-page steps. No clicks, typing or model calls; http(s) URLs only.',
    parameters: {
      url: { type: 'string', required: true, description: 'http(s) page to observe; the bridge rejects checkout-relative paths.' },
      max_elements: {
        type: 'integer',
        description: `Maximum element rows to return (default ${ELEMENT_DEFAULT_MAX}, max ${ELEMENT_MAX}).`,
      },
      include_text: { type: 'boolean', description: 'Include a bounded body-text excerpt.' },
      headful: { type: 'boolean', description: 'Show a browser window on the engine host.' },
      probes: {
        type: 'array', items: { type: 'string' },
        description:
          'Read-only CSS selector probes (repeatable, max 10): match count plus up to 5 text excerpts each. '
            + 'Use for non-interactive done signals that the element pool cannot expose.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          url: { type: 'string', required: true },
          requested_url: { type: 'string' },
          title: { type: 'string', required: true },
          saw_at: { type: 'string' },
          wait_ms: { type: 'integer' },
          hint_syntax: { type: 'string' },
          elements: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
          element_count: { type: 'integer', required: true },
          truncated: { type: 'boolean', required: true },
          window: { type: 'object', additionalProperties: true },
          ax: { type: 'object', additionalProperties: true },
          advisories: { type: 'array', items: { type: 'object', additionalProperties: true } },
          pool_near_empty: { type: 'boolean' },
          interactive_on_page: { type: 'integer' },
          probes: { type: 'array', items: { type: 'object', additionalProperties: true } },
          text: { type: 'string' },
          screenshot_path: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `${value.title} — ${value.url}\n`
          + (value.pool_near_empty === true
            ? `⚠ pool_near_empty (page has ${String(value.interactive_on_page ?? '?')} interactive elements; main pool barely picked any - heavy JS SPA). Try --wide --pool, or a 1-step probe app first.\n`
            : '')
          + value.elements.map(e => {
            const hints = field(e, 'hint_candidates')
            return `  ${String(field(e, 'ref') ?? '')} ${String(field(e, 'tag') ?? '')} ${String(field(e, 'label') ?? '')}`
              + `${Array.isArray(hints) && hints.length ? `  hints: ${hints.map(String).join(' | ')}` : ''}`
          }).join('\n')
          + (value.truncated ? `\n(truncated to ${String(value.element_count)} elements)` : '')
          + (Array.isArray(value.probes) && value.probes.length
            ? `\nprobes:\n${value.probes.map(p => `  ${String(field(p, 'selector') ?? '')} → `
              + (field(p, 'error') !== undefined ? String(field(p, 'error'))
                : `${String(field(p, 'count') ?? '')} hit ${JSON.stringify((field(p, 'texts') as unknown[] ?? []).slice(0, 1))}`)).join('\n')}`
            : '')
          + (Array.isArray(value.advisories) && value.advisories.length
            ? `\nadvisories:\n${value.advisories.map(a => `  [${String(field(a, 'kind') ?? '?')}] `
              + `${String(field(a, 'message') ?? '').slice(0, 200)}`).join('\n')}`
            : '')
          + (field(value, 'ax') !== undefined && field(value, 'ax') !== null
            ? `\nax: ${renderAxSummary(field(value, 'ax') as Record<string, unknown>)}`
            : ''),
      }],
    },
    async execute(args) {
      return inspect(options, {
        url: args.url,
        ...(args.max_elements === undefined ? {} : { maxElements: args.max_elements }),
        ...(args.include_text === undefined ? {} : { includeText: args.include_text }),
        ...(args.headful === undefined ? {} : { headful: args.headful }),
        ...(args.probes === undefined ? {} : { probes: args.probes }),
      })
    },
  })
  if (EXPOSE_INSPECT_TOOL) ctx.tools.register(inspectTool)

  ctx.tools.register(defineTool({
    name: `${toolPrefix}_test`,
    description:
      'Run the real-site regression suite: list cases, validate declarations offline, or run a tier. '
        + 'Blocked, unreachable and skipped are never counted as passed; evidence is written outside the '
        + 'repo and its path is returned.',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'validate', 'run'] },
      tier: { type: 'string', description: 'Suite tier to run; the closed set is declared in the schema.' },
      case: { type: 'string', description: 'Run one case id instead of a whole tier.' },
      site: { type: 'string', description: 'Restrict to one site declared under `online/sites`.' },
      headful: { type: 'boolean' },
      require_all: { type: 'boolean', description: 'Treat skipped or blocked cases as failures (for scheduled runs).' },
      max_steps: { type: 'integer', description: 'Execution budget per case subgoal.' },
      timeout_sec: { type: 'integer', description: 'Per-site or per-case timeout override, in seconds.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          tier: { type: 'string' },
          sites: { type: 'integer' },
          cases: { type: 'integer' },
          valid: { type: 'boolean' },
          passed: { type: 'integer' },
          failed: { type: 'integer' },
          skipped: { type: 'integer' },
          evidence_dir: { type: 'string' },
          cases_detail: { type: 'array', items: { type: 'object', additionalProperties: true } },
          reason: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.action === 'validate'
          ? `VALID ${String(value.sites)} sites / ${String(value.cases)} cases`
          : value.action === 'list'
            ? `${String(value.cases_detail?.length ?? 0)} cases`
            : `${value.ok ? 'PASS' : 'FAIL'} ${String(value.passed)} passed / ${String(value.failed)} failed / ${String(value.skipped)} skipped`
              + (value.evidence_dir ? `\nevidence: ${value.evidence_dir}` : ''),
      }],
    },
    async execute(args) {
      return test(options, {
        action: args.action as 'list' | 'validate' | 'run',
        ...(args.tier === undefined ? {} : { tier: args.tier }),
        ...(args.case === undefined ? {} : { case: args.case }),
        ...(args.site === undefined ? {} : { site: args.site }),
        ...(args.headful === undefined ? {} : { headful: args.headful }),
        ...(args.require_all === undefined ? {} : { requireAll: args.require_all }),
        ...(args.max_steps === undefined ? {} : { maxSteps: args.max_steps }),
        ...(args.timeout_sec === undefined ? {} : { timeoutSec: args.timeout_sec }),
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: `${toolPrefix}_app_create`,
    description:
      'Create a blank flow app skeleton under the user scope via `amber apps new`; the skeleton carries '
        + 'the planning playbook and a `flow(ctx)` stub. Export a recorded drive with '
        + '`amber session export --record <trace> --id <app>` and edit that `app.mjs`. Returns the app id, '
        + 'path and source.',
    parameters: {
      id: { type: 'string', required: true, description: 'Lowercase id; also the directory name.' },
      goal: { type: 'string', description: 'One-line goal written into `meta.goal`.' },
      hosts: { type: 'array', items: { type: 'string' }, description: 'Allowed hosts, repeatable (`--host`).' },
      url: {
        type: 'string',
        description: 'Entry page forwarded as `--url`: `site.pages.home` becomes this page and its host joins the '
          + 'allowed hosts.',
      },
    },
    output: {
      schema: appDetailSchema,
      render: (_args, value) => [{
        type: 'text',
        text: `CREATED ${value.app} at ${value.path}; next: edit the app.mjs, then `
          + `${toolPrefix}_app_check, then ${toolPrefix}_run`,
      }],
    },
    async execute(args) {
      return createApp(options, {
        id: args.id,
        ...(args.goal === undefined ? {} : { goal: args.goal }),
        ...(args.hosts === undefined ? {} : { hosts: args.hosts }),
        ...(args.url === undefined ? {} : { url: args.url }),
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: `${toolPrefix}_learn`,
    description:
      'Record one browser flow into a flow app from a recorded action list plus its start page. The '
        + 'engine runs the list once, induces each step\'s completion signal and the end-state invariants, '
        + 'and writes `apps/<id>/app.mjs` only when a rules-only replay with zero model calls still passes. '
        + 'The result reports that replay honestly; a flow that cannot be reproduced is never reported as '
        + 'learned. A live demo is unavailable through a tool call, so `script` is required. Needs a '
        + 'browser and the local decision runtime on the engine host.',
    parameters: {
      goal: { type: 'string', required: true, description: 'One line describing the flow to perform.' },
      url: { type: 'string', required: true, description: 'http(s) page to start the recording from.' },
      script: {
        type: 'string',
        required: true,
        description:
          'Path to the recorded action list: a JSON array of action entries. Each entry is '
            + '`{"op":"click"|"type","hint":"<selector hint>","value"?,"label"?}`. Required; the only action '
            + 'source that works without a terminal. '
            + HINT_LEARN_NOTE,
      },
      id: { type: 'string', description: 'App id to save under; defaults to a slug of host plus goal.' },
      cdp: { type: 'string', description: 'CDP WebSocket URL of the browser to attach to; selects the browser, not the actions.' },
      headful: { type: 'boolean', description: 'Launch a visible browser for the recording (debug aid for flaky flows).' },
      apps_dir: {
        type: 'string',
        description: 'Directory to write the flow app into (the CLI\'s `--apps-dir`); defaults to the user-scope apps '
          + 'dir, never the checkout. Recorded apps are user config; checkout `apps/` are development '
          + 'fixtures.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', required: true },
          app: { type: 'string', required: true },
          steps: { type: 'integer', required: true },
          verified: { type: 'boolean', required: true },
          forwards: { type: 'integer', required: true },
          completed: { type: 'string', required: true },
          invariants: { type: 'string', required: true },
          problems: { type: 'array', items: { type: 'string' } },
          saved: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `${value.status}: ${value.app} (${String(value.steps)} steps) — rules-only replay of the `
          + `generated script: ${value.completed}, ${value.invariants}, ${String(value.forwards)} model call(s); `
          + (value.saved ? `saved as a flow app at ${value.saved}` : 'NOT saved')
          + (value.problems && value.problems.length ? `; failed invariants: ${value.problems.join(', ')}` : ''),
      }],
    },
    async execute(args) {
      const summary = await learn(options, {
        url: args.url,
        goal: args.goal,
        script: args.script,
        ...(args.id === undefined ? {} : { id: args.id }),
        ...(args.cdp === undefined ? {} : { cdp: args.cdp }),
        ...(args.headful === undefined ? {} : { headful: args.headful }),
        ...(args.apps_dir === undefined ? {} : { appsDir: args.apps_dir }),
      })
      return {
        status: summary.status,
        app: summary.app,
        steps: summary.steps,
        verified: summary.verified,
        forwards: summary.forwards,
        completed: summary.completed,
        invariants: summary.invariants,
        ...(summary.problems === undefined ? {} : { problems: summary.problems }),
        ...(summary.saved ? { saved: summary.saved } : {}),
      }
    },
  }))

  // ---------- `amberflow_session`（task-35 / Phase 3）：决策驾驶 + 停驶接管面 ----------
  // 纯增量：不改任何既有工具的参数/返回/描述；缺省不创建子进程（只有 open 才 spawn 一个
  // 常驻引擎子进程）。工具失败语义：引擎结构化失败原样透传且会话继续；只有会话不可用/桥故障
  // 才是 {ok:false, code} 的工具级错误（见 iterations/interactive-session/phase3-design.md §5）。
  const sessions = new SessionManager({
    bridge: options,
    ...(config.sessionIdleMs === undefined ? {} : { idleMs: config.sessionIdleMs }),
    ...(config.maxSessions === undefined ? {} : { maxSessions: config.maxSessions }),
  })
  // 插件卸载 / 宿主退出：关掉所有会话（close → 等退出 → 杀进程树），不留孤儿浏览器。
  ctx.effect(() => () => { void sessions.dispose() }, 'amberflow-bridge: session manager (kill children)')
  ctx.tools.register(defineTool({
    name: `${toolPrefix}_session`,
    description:
      'Drive first — the product default: after `open`, call `drive` with a one-line goal. The engine '
        + 'runs the whole step loop (pick → act → verify) inside your single call, so one round-trip and '
        + 'one bounded receipt cover a segment instead of one per step. Page structure unknown? `explore` '
        + 'first (read-only, zero model calls), then `drive` on the same page. `observe`/`act` are the '
        + 'handoff fallback (or when the decision source is down); `read`/`extract` fetch data anytime. '
        + '`*_run` is completion truth; drive never judges it.',
    parameters: {
      op: {
        type: 'string', required: true,
        enum: BRIDGE_SESSION_OPS,
        // 主接口（open/drive/explore/drive_command）各占一块 Purpose/Usage/Example；副驾驶兜底压在最后
        // 一块——模型读 op 描述是为了选路，主次不分就会把兜底当成与主接口同级的常规路径。
        description: 'open — Purpose: open the page\n'
          + '  Usage: goal = engine drives; no goal = you step\n'
          + '  Example: {"op":"open","url":"https://example.com/","goal":"open menu"}\n'
          + '  {"op":"open","url":"https://example.com/"}\n'
          + 'drive — Purpose: engine reaches a state\n'
          + '  Usage: one-line goal; final_signal optional (held = verified)\n'
          + '  Example: {"op":"drive","session_id":"s-1","goal":"open filter"}\n'
          + 'explore — Purpose: measure an unknown page; 0 actions, 0 model calls\n'
          + '  Usage: goal optional (adds a suggested entry)\n'
          + '  Example: {"op":"explore","session_id":"s-1","goal":"find filter"}\n'
          + 'drive_command — Purpose: steer a stopped drive\n'
          + '  Usage: cmd=resume|continue|redirect|finish|abort|answer\n'
          + 'read/extract — data anytime\n'
          + 'observe/act/snapshot/tab/goto/signal/wait_for/close/list — fallback only: after handoff or decision source down.',
      },
      session_id: { type: 'string', description: 'Session id returned by `open`; required for every op except `open` and `list`.' },
      url: {
        type: 'string',
        description: 'open/goto: entry page (http(s) only; relative paths are rejected); redirect/finish may carry it too.',
      },
      hosts: {
        type: 'array', items: { type: 'string' },
        description: 'open: navigation envelope — every host the goal may touch (redirects, cross-site landings); default = the url host.',
      },
      headful: {
        type: 'boolean',
        description: 'open: headed window — for sites that hide content from headless (login walls, limited views); auto-Xvfb without DISPLAY. Fixed at spawn: cannot be switched on a live session; close and reopen with headful:true to switch.',
      },
      window: {
        type: 'string', enum: BRIDGE_WINDOW_MODES,
        description: 'open: headed window size — maximized keeps browser chrome, fullscreen covers it; needs a visible window.',
      },
      record: {
        type: 'boolean',
        description: 'open: record the action trajectory JSONL; close returns its path for `amber session export`; false disables.',
      },
      act_op: {
        type: 'string', enum: BRIDGE_ACT_OPS,
        description: 'act: action; set_range for sliders (out-of-range refused)',
      },
      target: {
        type: 'string',
        description: 'act: target hint — 6-shape closed set (`#id` | `tag[attr=value]` | `tag[attr~substr]` | `tag~token` | role word | bare word), '
          + 'not CSS; drive_command resume: slot key for a string value (default = the needs_value key).',
      },
      on_ambiguous: {
        type: 'string', enum: BRIDGE_AMBIGUITY_MODES,
        description: 'act: fail (default, zero action) | act (first candidate)',
      },
      rehydrate_rescan: {
        type: 'boolean',
        description: 'act: one 2s rescan when the first resolve misses',
      },
      post: {
        oneOf: [
          { type: 'boolean' },
          {
            type: 'object', additionalProperties: true,
            properties: {
              read: {
                type: 'object', additionalProperties: true,
                properties: {
                  selector: { type: 'string', required: true },
                  what: { type: 'string', enum: BRIDGE_READ_WHATS },
                  attr: { type: 'string' },
                },
              },
              extract: {
                type: 'object', additionalProperties: true,
                properties: {
                  rows: { type: 'string', required: true },
                  fields: { type: 'object', additionalProperties: true },
                  maxItems: { type: 'integer' },
                  offset: { type: 'integer' },
                  waitSettled: { type: 'boolean' },
                },
              },
            },
          },
        ],
        description: 'act: true = region text + candidate rows in after; or {read:{selector,what?,attr?}, '
          + 'extract:{rows,fields,maxItems?,offset?,waitSettled?}} to return post-act read/extract data in the same '
          + 'receipt (bounded: read value <=2000 chars, extract <=20 rows / <=12000 chars). A failed post read/extract '
          + 'stays visible under after.read.ok:false / after.extract.ok:false and never flips the action ok.',
      },
      value: {
        oneOf: [
          { type: 'string' },
          {
            type: 'object', additionalProperties: false,
            properties: { value: { type: 'number', required: true } },
          },
          {
            type: 'object', additionalProperties: false,
            properties: { percent: { type: 'number', required: true } },
          },
        ],
        description: 'act fill/select + drive_command resume value; set_range {value}|{percent}; never invented',
      },
      to: {
        type: 'string', enum: BRIDGE_SCROLL_TARGETS,
        description: 'act scroll: bottom|top|page; omit to/by = into view',
      },
      by: {
        type: 'integer',
        description: 'act scroll: pixel delta (beats to); finite, non-zero',
      },
      selector: {
        type: 'string',
        description: 'CSS for scroll / read / observe / extract (not a hint)',
      },
      what: {
        type: 'string', enum: BRIDGE_READ_WHATS,
        description: 'read: text | value | count | attr',
      },
      attr: { type: 'string', description: 'read what=attr: attribute name.' },
      rows: { type: 'string', description: 'extract: row CSS selector.' },
      fields: {
        type: 'object', additionalProperties: true,
        description: 'extract: {name: css | row text | @attr}; @ closed set',
      },
      max_items: { type: 'integer', description: 'extract: rows per page; count is this page, not total' },
      offset: {
        type: 'integer',
        description: 'extract: next page offset (0-based); advance by count',
      },
      save: {
        type: 'boolean',
        description: 'extract: page through + save (cap 2000 rows / 4MB)',
      },
      wait_settled: {
        type: 'boolean',
        description: 'extract: wait for stable row + blank counts (default on)',
      },
      signal: {
        type: 'object', additionalProperties: true,
        description: 'signal/`wait_for`: verifiable-signal object, same operator set as run done/when signals. '
          + 'Operators: `url_contains`, `css_exists`, `css_exists_text`, `css_visible_exists`, '
          + '`css_text_contains`, `css_text_equals`, `css_value_equals`, `css_count_equals`, '
          + '`css_count_min`, `all_of`, `any_of`, `not`, `manual`.',
      },
      timeout_ms: {
        type: 'integer',
        description: 'wait_for only: poll window (ms); other ops = config_error',
      },
      max: { type: 'integer', description: 'observe: max rows (ElementView cap).' },
      include_hidden: { type: 'boolean', description: 'observe: include invisible elements.' },
      include_structure: {
        type: 'boolean',
        description: 'observe: add structure_path evidence (never a hint)',
      },
      format: {
        type: 'string', enum: ['rows', 'tree'],
        description: 'observe: rows (default) | tree',
      },
      screenshot: {
        type: 'boolean',
        description: 'snapshot: screenshot; act: failure only; image attached inline when available (no read_image needed), else path only',
      },
      tab_action: {
        type: 'string', enum: BRIDGE_TAB_ACTIONS,
        description: 'tab: list (no switch) | switch (the one match)',
      },
      match: {
        type: 'object', additionalProperties: true,
        description: 'tab switch: {index|urlContains|titleContains}, AND, 1 hit',
      },
      goal: {
        type: 'string',
        description: 'open: with it, open + drive at once. drive: one-line goal (omit = reuse the segment, else '
          + 'handoff_open / drive_terminal). explore: optional (adds a suggested entry). '
          + 'drive_command resume: refine the question in place — a sharper goal on the same open handoff '
          + '(decision history kept; unlike redirect, nothing is reset).',
      },
      final_signal: {
        type: 'object', additionalProperties: true,
        description: 'drive: optional completion signal (run done language); it must hold only after the action — '
          + 'already true at start = 0 steps, no click.',
      },
      intent: {
        type: 'object', additionalProperties: true,
        description: 'drive: declared intent constraints; the engine reports enforced/violated/undecidable, never relaxes.',
      },
      row_facts: {
        type: 'object', additionalProperties: true,
        description: 'drive: L1 candidate facts {row?, fields:[{key, pick}]}, pick in time|currency|number|keyword|regex; omit = none.',
      },
      policy: {
        type: 'object', additionalProperties: true,
        description: 'drive: caller policy, tighten only; completion.attest opens the endpoint consult; no self-granted waiver.',
      },
      max_steps: {
        type: 'integer',
        description: `drive: step budget ${BRIDGE_DRIVE_LIMITS.maxStepsMin}..${BRIDGE_DRIVE_LIMITS.maxStepsMax} (default 32); `
          + 'a budget stop is not terminal — continue with drive_command{cmd:"continue"}, not a new session.',
      },
      conf_floor: {
        type: 'number',
        description: `drive: confidence floor [${BRIDGE_DRIVE_LIMITS.confFloorMin},${BRIDGE_DRIVE_LIMITS.confFloorMax}] (default: engine/provider floor).`,
      },
      expect_url: {
        type: 'string',
        description: 'drive: expected URL substring; stops with off_task_page when the current URL lacks it (no model call).',
      },
      expect_arrival: {
        type: 'string',
        description: 'drive: declarative arrival (host+path only, e.g. "/maps"); a hit stops with low_confidence + '
          + 'abstain_reason:"arrival-suspected" (no model call) — arrival is not completion: declare final_signal to finish.',
      },
      driver: {
        type: 'string', enum: BRIDGE_DRIVE_DRIVERS,
        description: 'drive: model (default, one vote per step) | agent (waits for resume{hint} per step, 0 model calls).',
      },
      slots: {
        type: 'object', additionalProperties: true,
        description: 'drive: slot values {name: "value"}; from the caller only, never invented.',
      },
      cmd: {
        type: 'string', enum: BRIDGE_DRIVE_COMMANDS,
        description: 'drive_command: resume | continue (add budget, same segment) | redirect (new goal/url) | '
          + 'finish (signal check) | abort | answer (approve|reject a consult).',
      },
      extend_steps: {
        type: 'integer',
        description: 'drive_command continue: steps to add 1..200 (default 32, ceiling 400); rejected, not clamped.',
      },
      hint: {
        type: 'string',
        description: 'drive_command resume: a sharper target (unique hit = deterministic, no model call).',
      },
      consult_id: { type: 'string', description: 'drive_command answer: id from the consult block.' },
      answer: { type: 'string', enum: ['approve', 'reject'], description: 'drive_command answer: approve | reject.' },
      reason: { type: 'string', description: 'drive_command answer: optional reason.' },
      skip: {
        type: 'boolean',
        description: 'drive_command resume: skip the last picked target, continue without a replacement.',
      },
      note: { type: 'string', description: 'drive_command: short note recorded with the instruction (e.g. why finishing).' },
      idle_timeout_ms: {
        type: 'integer',
        description: `open only: idle TTL in ms; omit = deployment default, 0 = unlimited; non-integer, `
          + `1..${BRIDGE_SESSION_IDLE.minExplicitMs - 1} or other ops = config_error.`,
      },
      target_resolution: {
        type: 'string', enum: ['off', 'declared'],
        description: 'open: declared (default — a pool miss still resolves the same hint shapes in the DOM, '
          + 'which makes class-only controls addressable) | off',
      },
    },
    output: {
      // 结果形态按 op 不同（设计师 §2/§3）：只声明公共 ok/op/session_id 与额外的宽松键。
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => renderSessionContent(value as Record<string, unknown>),
    },
    async execute(args) {
      // 结果是按 op 不同的紧凑 JSON（schema 面宽松，见上）；这里只是把 unknown 收窄回 JsonValue。
      const result = await handleSessionTool(args as SessionToolArgs, sessions)
      const value = await attachSessionScreenshot(result, ctx)
      return value as unknown as Record<string, JsonValue>
    },
  }))
}

/** One context-cheap line for the inspect `ax` block: counts + not_in_pool gap, or the reason it is unavailable. */
function renderAxSummary(ax: Record<string, unknown>): string {
  if (ax['available'] !== true) {
    return `unavailable — ${String(ax['reason'] ?? 'accessibility tree not readable; other observation unchanged')}`
  }
  const notInPool = typeof ax['not_in_pool'] === 'number' ? ax['not_in_pool'] : undefined
  const interactive = typeof ax['interactive_count'] === 'number' ? ax['interactive_count'] : undefined
  const poolSize = typeof ax['pool_size'] === 'number' ? ax['pool_size'] : undefined
  return `interactive=${String(interactive ?? '?')} pool=${String(poolSize ?? '?')}`
    + (notInPool === undefined ? '' : ` named-interactive-not-in-pool=${String(notInPool)} (approximate; see ax.nodes)`)
}

/**
 * 会话传输/就绪证据的**模型可见**渲染（≤3 行；缺键 = 空串，既有输出逐字节不变）。
 *
 * 为什么必须渲染：`readiness` / `environment` / `attention` 只在失败或可疑现场出现，结构化
 * value 里的键在文本回执里看不见——"事实在 JSON 里但模型没看见"与"事实不存在"对调用方
 * 是同一件事。只陈述引擎已给出的事实，不重算判据、不猜原因。
 */
export function renderSessionEvidence(value: Record<string, unknown>): string {
  const obj = (raw: unknown): Record<string, unknown> | undefined =>
    (typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : undefined)
  const lines: string[] = []
  const readiness = obj(value['readiness'])
  if (readiness !== undefined && typeof readiness['verdict'] === 'string') {
    const ev = obj(readiness['evidence']) ?? {}
    const sensor = ev['settle_sensor'] === 'unavailable' ? ', settle sensor unavailable' : ''
    const settled = ev['settled']
    const poolVerdict = typeof readiness['pool_verdict'] === 'string' ? ` / pool=${readiness['pool_verdict']}` : ''
    lines.push(`readiness: ${readiness['verdict']}${poolVerdict} (ready_state=${String(ev['ready_state'] ?? readiness['document_state'] ?? '?')}`
      + `, settled=${settled === undefined || settled === null ? 'null' : String(settled)}`
      + `, pool=${String(ev['pool_size'] ?? readiness['elements'] ?? '?')}${sensor})`)
    if (typeof readiness['hint'] === 'string' && readiness['hint'] !== '') lines.push(`hint: ${readiness['hint']}`)
  }
  const environment = obj(value['environment'])
  if (environment !== undefined) {
    const raw = environment['builtins_clobbered']
    const names = Array.isArray(raw) ? raw.filter((n): n is string => typeof n === 'string').slice(0, 20) : []
    if (names.length > 0) {
      lines.push(`environment: page replaced JS builtins [${names.join(', ')}]`
        + ` (probe source: ${String(environment['source'] ?? '?')})`
        + ' — the engine used native aliases; the page still sees its own shims')
    }
  }
  const attention = obj(value['attention'])
  if (attention !== undefined && typeof attention['kind'] === 'string') {
    const raw = Array.isArray(attention['frame_failures']) ? attention['frame_failures'].slice(0, 6) : []
    const detail = raw.map((item) => {
      const row = obj(item) ?? {}
      return `frame ${String(row['frame'] ?? '?')}/${String(row['pass'] ?? '?')}=${String(row['kind'] ?? '?')}`
    }).join(', ')
    lines.push(`attention: ${attention['kind']}${detail === '' ? '' : ` — ${detail}`}`)
  }
  return lines.length === 0 ? '' : `\n${lines.join('\n')}`
}

/** 渲染面的有界截断（结构化 value 已按表界有界；这里只防文本行被超长单值拖长）。 */
function renderClip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

/** `after.read` 的一行渲染（失败面显式 FAIL + code；成功面打出值，值截断标 truncated）。 */
function renderAfterRead(read: Record<string, unknown>): string {
  const what = typeof read['what'] === 'string' ? read['what'] : 'read'
  const selector = typeof read['selector'] === 'string' ? read['selector'] : '?'
  const attr = typeof read['attr'] === 'string' && read['attr'] !== '' ? `, ${read['attr']}` : ''
  const subject = `${what}(${selector}${attr})`
  if (read['ok'] !== true) {
    const code = typeof read['code'] === 'string' ? read['code'] : 'failed'
    const reason = typeof read['reason'] === 'string' && read['reason'] !== ''
      ? ` — ${renderClip(read['reason'], 300)}` : ''
    return `after.read: FAIL ${code} — ${subject}${reason}`
  }
  const rawValue = read['value']
  const valueText = JSON.stringify(rawValue === undefined ? null : rawValue)
  const clipped = renderClip(valueText, BRIDGE_EVIDENCE_AFTER_CAPS.readValueMaxChars)
  const truncated = read['value_truncated'] === true || clipped.length !== valueText.length
  const matched = typeof read['matched_count'] === 'number' && read['matched_count'] > 1
    ? ` [matched ${String(read['matched_count'])}]` : ''
  return `after.read: ${subject} = ${clipped}${truncated ? ' (truncated)' : ''}${matched}`
}

/** `after.extract` 的块渲染（行 JSON 与 `extract` op 同形；行数/字符预算有界，溢出给 more 行）。 */
function renderAfterExtract(extract: Record<string, unknown>): string {
  if (extract['ok'] !== true) {
    const code = typeof extract['code'] === 'string' ? extract['code'] : 'failed'
    const reason = typeof extract['reason'] === 'string' && extract['reason'] !== ''
      ? ` — ${renderClip(extract['reason'], 300)}` : ''
    return `after.extract: FAIL ${code}${reason}`
  }
  const rows = Array.isArray(extract['rows'])
    ? extract['rows'].filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null)
    : []
  const count = typeof extract['count'] === 'number' ? extract['count'] : rows.length
  const flags = (extract['capped'] === true ? ' (capped)' : '')
    + (extract['rows_truncated'] === true ? ' (rows truncated)' : '')
    + (extract['cells_truncated'] === true ? ' (cells truncated)' : '')
  const head = `after.extract: ${String(count)} row(s)${flags}`
  if (rows.length === 0) return head
  const budget = Math.max(0, BRIDGE_EVIDENCE_AFTER_CAPS.extractMaxChars - head.length - 64)
  const shown: string[] = []
  let used = 0
  for (const row of rows.slice(0, EXTRACT_DISPLAY)) {
    const line = `  ${JSON.stringify(row)}`
    const cost = line.length + 1
    if (used + cost > budget) break
    shown.push(line)
    used += cost
  }
  const more = rows.length - shown.length
  return head
    + (shown.length > 0 ? `\n${shown.join('\n')}` : '')
    + (more > 0 ? `\n… +${more} more (see after.extract.rows)` : '')
}

/**
 * `after.read` / `after.extract` 的模型可见渲染（只渲染引擎已给出的事实，不重算）。
 * 没有这两个键时返回空串——`post:true/false`/缺省 的 act 文本回执逐字节不变。
 */
function renderActAfter(value: Record<string, unknown>): string {
  const after = typeof value['after'] === 'object' && value['after'] !== null
    ? value['after'] as Record<string, unknown> : undefined
  if (after === undefined) return ''
  const lines: string[] = []
  if (typeof after['read'] === 'object' && after['read'] !== null) {
    lines.push(renderAfterRead(after['read'] as Record<string, unknown>))
  }
  if (typeof after['extract'] === 'object' && after['extract'] !== null) {
    lines.push(renderAfterExtract(after['extract'] as Record<string, unknown>))
  }
  return lines.length === 0 ? '' : `\n${lines.join('\n')}`
}

/**
 * 交接的现场事实三行（池窗口 / 已试账本 / 禁选 ref）：把**已投影**的交接键文本化，让副驾驶拿到
 * 回执就能判断「池窗口怎样、哪些目标试过几次、禁选了什么」，不必再 observe 一次。只读既有键、
 * 不发明事实；键缺省 = 行不出现（没有这些键的交接回执与无交接的回执逐字节不变）。引擎投影已按
 * 表界有界化（账本 ≤8 条、禁选 ≤40 条），桥面不裁剪，这里只排版。
 */
function renderHandoffFacts(h: Record<string, unknown> | undefined): string {
  if (h === undefined) return ''
  const lines: string[] = []
  const window = h['pool_window']
  if (typeof window === 'object' && window !== null) {
    const w = window as Record<string, unknown>
    if (typeof w['pool_size'] === 'number' && typeof w['cap'] === 'number' && typeof w['at_cap'] === 'boolean') {
      lines.push(`pool_window: pool_size=${String(w['pool_size'])} cap=${String(w['cap'])} at_cap=${String(w['at_cap'])}`)
    }
  }
  const ledger = Array.isArray(h['ledger'])
    ? (h['ledger'] as unknown[])
      .filter((e): e is Record<string, unknown> => typeof e === 'object' && e !== null)
      .filter((e) => typeof e['desc'] === 'string' && typeof e['tries'] === 'number' && typeof e['last_outcome'] === 'string')
      .map((e) => `"${String(e['desc'])}" tries=${String(e['tries'])} last=${String(e['last_outcome'])}`)
    : []
  if (ledger.length > 0) lines.push(`ledger: ${ledger.join(' | ')}`)
  if (Array.isArray(h['forbidden'])) {
    const refs = (h['forbidden'] as unknown[]).filter((r): r is string => typeof r === 'string')
    lines.push(`forbidden: ${refs.length === 0 ? 'none' : refs.join(', ')}`)
  }
  return lines.length === 0 ? '' : `\n${lines.join('\n')}`
}

/**
 * `amberflow_session` 的截图内联（attachments 服务是可选依赖：桥不 import 它的类型/实现）。
 * 宿主挂载了 attachments 时把 `screenshot_file`（PNG）存成附件，把引用挂到机器键
 * `screenshot_image`；无服务、读不到、非 PNG、超限或 `saveImage` 拒绝都返回原值——
 * `screenshot_file` 路径事实保留，文本面退回 `screenshot: <path>`。
 */
interface SessionImageAttachmentStore {
  saveImage(input: { data: Uint8Array; mediaType: 'image/png'; name?: string }): Promise<unknown>
}

const SESSION_IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
type SessionImageMediaType = typeof SESSION_IMAGE_MEDIA_TYPES[number]

/** 与 DSH `ImageAttachmentRef` 同形的纯 JSON 字段（不含品牌类型，可进结果/日志）。 */
interface SessionScreenshotImageRef {
  attachmentId: string
  mediaType: SessionImageMediaType
  bytes: number
  width: number
  height: number
  name?: string
  originalDimensions?: { width: number; height: number }
}

/** 截图内联的字节上限：视口 PNG 远小于此；超限退回路径，不把大图塞进模型上下文。 */
const SESSION_SCREENSHOT_MAX_BYTES = 5 * 1024 * 1024

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

function isPngBytes(data: Uint8Array): boolean {
  if (data.byteLength < PNG_MAGIC.length) return false
  return PNG_MAGIC.every((byte, index) => data[index] === byte)
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

/**
 * 校验并重建一份截图附件引用（纯函数，不信任外部 JSON）：字段齐全且媒体类型在闭集内才算
 * 可内联；缺项/畸形 = undefined，调用方据此退回纯文本。
 */
function sessionImageRef(raw: unknown): SessionScreenshotImageRef | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const r = raw as Record<string, unknown>
  const attachmentId = r['attachmentId']
  if (typeof attachmentId !== 'string' || attachmentId === '') return undefined
  const mediaType = r['mediaType']
  if (typeof mediaType !== 'string' || !(SESSION_IMAGE_MEDIA_TYPES as readonly string[]).includes(mediaType)) return undefined
  const { bytes, width, height } = r
  if (!positiveInteger(bytes) || !positiveInteger(width) || !positiveInteger(height)) return undefined
  const name = typeof r['name'] === 'string' && r['name'] !== '' ? r['name'] : undefined
  const rawOriginal = r['originalDimensions']
  const original = typeof rawOriginal === 'object' && rawOriginal !== null
    ? rawOriginal as Record<string, unknown>
    : undefined
  const originalWidth = original?.['width']
  const originalHeight = original?.['height']
  const originalDimensions = positiveInteger(originalWidth) && positiveInteger(originalHeight)
    ? { width: originalWidth, height: originalHeight }
    : undefined
  return {
    attachmentId,
    mediaType: mediaType as SessionImageMediaType,
    bytes,
    width,
    height,
    ...(name === undefined ? {} : { name }),
    ...(originalDimensions === undefined ? {} : { originalDimensions }),
  }
}

/** 从结果值的 `screenshot_image` 重建模型可见的 image block；不是合法引用 = undefined。 */
export function sessionImageBlock(value: Record<string, unknown>): ContentBlock | undefined {
  const ref = sessionImageRef(value['screenshot_image'])
  if (ref === undefined) return undefined
  // 桥不依赖 @deepseek-ai/dsh-attachment：attachmentId 在类型面是品牌串、运行时就是普通 JSON 字符串。
  return { type: 'image', attachment: ref } as unknown as ContentBlock
}

/**
 * 取可选 attachments 服务（Cordis `ctx.get` 不要求 inject；取不到 = 未挂载或未激活）。
 * 窄结构校验只认 `saveImage`，避免把别的服务误当附件库。
 */
function sessionAttachmentStore(ctx: { get?: (name: string) => unknown }): SessionImageAttachmentStore | undefined {
  if (typeof ctx.get !== 'function') return undefined
  const store = ctx.get('attachments')
  if (typeof store !== 'object' || store === null) return undefined
  return typeof (store as { saveImage?: unknown }).saveImage === 'function'
    ? store as SessionImageAttachmentStore
    : undefined
}

/**
 * 把会话结果里的 `screenshot_file`（PNG）存入 DSH 附件库，并把引用挂到新键 `screenshot_image`
 * （机器面；文本面仍渲染路径与内联提示）。每一步失败都返回原值：无 attachments 服务、
 * 文件不存在/非 PNG、超限、saveImage 拒绝，均不改变旧回执。
 */
export async function attachSessionScreenshot(
  value: Record<string, unknown>,
  ctx: { get?: (name: string) => unknown },
): Promise<Record<string, unknown>> {
  const file = value['screenshot_file']
  if (typeof file !== 'string' || file === '') return value
  try {
    const store = sessionAttachmentStore(ctx)
    if (store === undefined) return value
    const stat = await fs.promises.stat(file)
    if (!stat.isFile() || stat.size <= 0 || stat.size > SESSION_SCREENSHOT_MAX_BYTES) return value
    const data = await fs.promises.readFile(file)
    if (data.byteLength > SESSION_SCREENSHOT_MAX_BYTES || !isPngBytes(data)) return value
    const saved = await store.saveImage({ data, mediaType: 'image/png', name: path.basename(file) })
    const ref = sessionImageRef(saved)
    return ref === undefined ? value : { ...value, screenshot_image: ref }
  } catch {
    return value
  }
}

/**
 * 截图的模型可见行：路径事实始终保留；只有同一回执真的携带合法内联图时才加内联提示。
 * 未内联（无服务/失败/旧回执）输出与原有 `screenshot: <path>` 逐字节一致。
 */
function renderScreenshotLine(value: Record<string, unknown>): string {
  if (typeof value['screenshot_file'] !== 'string') return ''
  const inline = sessionImageRef(value['screenshot_image']) === undefined
    ? ''
    : ' (attached inline — no read_image needed)'
  return `\nscreenshot: ${value['screenshot_file']}${inline}`
}

/**
 * `amberflow_session` 的模型可见 content：原有文本回执 + 可选内联截图 image block。
 * `render` 只调这一个纯函数；图片块与文本提示共用同一份引用校验，不会出现"文本说已内联
 * 但没有图"或相反的半截事实。
 */
export function renderSessionContent(value: Record<string, unknown>): ContentBlock[] {
  const text: ContentBlock = { type: 'text', text: renderSessionResult(value) }
  const image = sessionImageBlock(value)
  return image === undefined ? [text] : [text, image]
}

/** One context-cheap textual line (or block) for one `amberflow_session` result. */
export function renderSessionResult(value: Record<string, unknown>): string {
  const ok = value.ok === true
  const op = typeof value.op === 'string' ? value.op : '?'
  const sid = typeof value.session_id === 'string' ? value.session_id : ''
  const tag = `${ok ? 'ok' : 'FAIL'} ${op}${sid === '' ? '' : ` [${sid}]`}`
  // 主驾默认提醒：会话尚未 drive 前，每个**成功**手工 op 的回执都带同一行（见 session.ts 的
  // DRIVE_NEXT）。每个渲染分支都要带上它——只在结构化 value 里而不渲染，模型就看不见。
  const nextLine = typeof value.advisory === 'string' ? `\n${value.advisory}` : ''
  // 入场委托：open{goal} 的驾驶回执作为子块透传——打开成功与会话可用是事实，
  // 驾驶成败单独可见（失败不把整次 open 伪装成失败；open 自身失败时也照样带这一块）。
  const driveBlock = typeof value.drive === 'object' && value.drive !== null
    ? `\n${renderSessionResult(value.drive as Record<string, unknown>)}`
    : ''
  if (!ok) {
    const amb = typeof value.ambiguity === 'object' && value.ambiguity !== null
      ? value.ambiguity as Record<string, unknown>
      : undefined
    const rows = amb !== undefined && Array.isArray(amb.candidates)
      ? amb.candidates.filter((raw): raw is Record<string, unknown> => typeof raw === 'object' && raw !== null).slice(0, 5)
      : []
    const header = amb === undefined
      ? ''
      : `\nambiguous: ${String(amb.candidates_total ?? rows.length)} candidate(s) for ${JSON.stringify(amb.target ?? '')}`
        + ` — would have acted on ${String(amb.would_act_ref ?? '-')}; nothing was executed`
        + (amb.source === 'dom_fallback' ? ' (DOM fallback candidates, outside the visible pool)' : '')
        + ' — narrow the hint or set on_ambiguous:"act" to reproduce the old click'
    const detail = rows.map((c) => {
      const ref = String(c.ref ?? '?')
      const tag = String(c.tag ?? '')
      const role = typeof c.role === 'string' && c.role !== '' ? `[role=${c.role}]` : ''
      const label = String(c.label ?? '')
      const near = typeof c.near === 'string' && c.near !== '' ? ` near="${c.near}"` : ''
      // B 批：候选帧 origin（引擎给了才有）——跨帧同名时先看这一项，再用 hint 的 frame: 尾缀收窄。
      const origin = typeof c.frame_origin === 'string' && c.frame_origin !== '' ? ` frame=${c.frame_origin}` : ''
      const hint = typeof c.suggested_hint === 'string' ? `  hint=${c.suggested_hint}` : ''
      return `\n  ${ref} ${tag}${role} "${label}"${c.same_label === true ? ' (same label as others)' : ''}${near}${origin}${hint}`
    }).join('')
    // B1：动作失败现场（引擎给了 actionability 才有这一行）——直接被谁挡住、节点是否还在。
    const actionability = typeof value.actionability === 'object' && value.actionability !== null
      ? value.actionability as Record<string, unknown>
      : undefined
    const blocked = actionability === undefined
      ? ''
      : `\nblocked by ${String(actionability.blocker ?? 'unknown')} (requery=${String(actionability.requery ?? 'unknown')})`
    // A4：落空判别（引擎 `diagnostics` 存在才有这一行）——池里有什么/近似什么/为何没解析成目标。
    const miss = typeof value.diagnostics === 'object' && value.diagnostics !== null
      ? value.diagnostics as Record<string, unknown>
      : undefined
    const missRows = (key: string): string => {
      const list = miss?.[key]
      if (!Array.isArray(list)) return ''
      return list.map((raw) => {
        const row = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
        const why = typeof row.why === 'string' && row.why !== '' ? ` (${row.why})` : ''
        return `${String(row.tag ?? '')} "${String(row.label ?? '')}"${why}`
      }).join(' | ')
    }
    // 形状判别（引擎给才有）：把"写法不在闭集"与"页面没有"分开说——这是 agent 最容易误判的一类。
    const shapeRaw = miss === undefined ? undefined : miss['shape_problem']
    const shapeProblem = typeof shapeRaw === 'object' && shapeRaw !== null
      ? shapeRaw as Record<string, unknown>
      : undefined
    const shapeLine = shapeProblem === undefined
      ? ''
      : `\nhint shape: ${String(shapeProblem.kind ?? '?')} — ${String(shapeProblem.reason ?? '')}`
        + (typeof shapeProblem.suggestion === 'string' ? `\nfix: ${shapeProblem.suggestion}` : '')
    const missLine = miss === undefined
      ? ''
      : `\nno match: hint ${String(miss.hint_shape ?? '?')}/${String(miss.hint_len ?? '?')} pool ${String(miss.pool_size ?? '?')}`
        + (missRows('candidates') === '' ? '' : ` — candidates: ${missRows('candidates')}`)
        + (missRows('near') === '' ? '' : ` — near: ${missRows('near')}`)
        + (missRows('rejected') === '' ? '' : ` — rejected: ${missRows('rejected')}`)
    // F6：宽扫回传摘要（引擎给了 wide_scan 才有这一行）——总数/自证 hint 行数/展示行数，≤1 行。
    const wide = typeof value.wide_scan === 'object' && value.wide_scan !== null
      ? value.wide_scan as Record<string, unknown>
      : undefined
    const wideRows = wide !== undefined && Array.isArray(wide.candidates)
      ? wide.candidates.filter((raw): raw is Record<string, unknown> => typeof raw === 'object' && raw !== null)
      : []
    const withHints = wideRows.filter((c) => typeof c.hint === 'string' && c.hint !== '').length
    const wideLine = wide === undefined
      ? ''
      : `\nwide-scan: ${String(wide.pool_size ?? '?')} candidate(s) (${withHints} with hints, showing ${wideRows.length} — see wide_scan.candidates)`
    // 修复记忆提示（引擎 `--hint-memory` 开着且命中才有）——明说"这是提示、没有执行"，
    // 否则模型会以为动作已经替它试过。
    const rememberedLine = typeof value.remembered_hint === 'string' && value.remembered_hint !== ''
      ? `\nremembered: ${JSON.stringify(value.remembered_hint)} worked on this page last time`
        + ' (a hint, nothing was executed — resend act to run it)'
      : ''
    // 超时对账（引擎给才有 execution_state 时的一行）：把"未知"明说成未知，避免调用方当成
    // "没执行"而重试破坏性动作。
    const dispatchLine = value.execution_state === 'unknown'
      ? '\ndispatch: unknown — the action may already have been dispatched (URL unchanged); '
        + 'do NOT retry a destructive action on this result, re-observe first'
      : ''
    // P0-B：逐字段结构化问题（引擎给才有：extract 的 `fields` 闭集 / 信号形状）。`reason` 是
    // 给人读的整句（可能被截断），`problems` 是逐字段定位——渲染成有界行，模型才能用上。
    const problems = Array.isArray(value.problems) ? value.problems.slice(0, 10) : []
    const problemLines = problems.map((raw) => {
      if (typeof raw === 'string') return `  - ${raw.slice(0, 300)}`
      const row = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
      const field = typeof row.field === 'string' ? row.field : '?'
      const kind = typeof row.kind === 'string' ? row.kind : '?'
      const what = typeof row.raw === 'string' ? row.raw : typeof row.attr === 'string' ? row.attr : ''
      return `  - ${field}: ${kind}${what === '' ? '' : ` ${what}`}`
    })
    const problemsLine = problemLines.length === 0 ? '' : `\nproblems:\n${problemLines.join('\n')}`
    // `drive_terminal` 的续做在部署上会被并发上限挡住（会话仍登记时 `open` 回 `session_limit`）：
    // 把「起新会话」写成可照抄的两步——先 close 释放一个名额，再 open 同一 URL。引擎没给 URL
    // 就留占位，桥不发明现场值。
    const terminalNext = value.code === 'drive_terminal'
      ? `\nnext: close this session first (op:"close"${sid === '' ? '' : `, session_id:"${sid}"`})`
        + ' — open is refused with session_limit while it stays registered —'
        + ` then op:"open", url:"${typeof value.url === 'string' && value.url !== '' ? value.url : '<the same url>'}" to continue`
      : ''
    return `${tag}: ${String(value.code ?? 'error')}${value.reason === undefined ? '' : ` — ${String(value.reason)}`}`
      + (value.session_alive === true ? ' (session still alive)' : '')
      + problemsLine
      + header
      + detail
      + blocked
      + dispatchLine
      + shapeLine
      + missLine
      + wideLine
      + rememberedLine
      + terminalNext
      + renderScreenshotLine(value)
      + renderSessionEvidence(value)
      + driveBlock
  }
  /** `matched_others` 的人读形式（歧义停与 advisory 两条渲染共用一份）。 */
  const otherCandidateLabels = (list: unknown[]): string => list.map((raw) => {
    const c = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
    return `${String(c.tag ?? '')}${typeof c.class === 'string' && c.class !== '' ? `.${c.class}` : ''} "${String(c.label ?? '')}"`
  }).join(' | ')
  switch (op) {
    case 'open':
      return `${tag}: ${String(value.url ?? '')}${value.title === undefined ? '' : ` — ${String(value.title)}`}`
        + (value.code === 'navigation_flapping'
          ? `\nnavigation flap: ${value.healed === true
            ? `healed — re-nav to ${String(value.heal_url ?? '')}`
            : 'NOT healed'} (${String(value.navigations ?? '?')} navs in ${String(value.window_ms ?? '?')}ms)`
          : '')
        + `\nevidence: ${String(value.evidence_dir ?? '')}`
        + (value.record === undefined || value.record === null ? '\nrecord: off' : `\nrecord: ${String(value.record)}`)
        + `\nidle TTL: ${String(value.idle_ttl_ms ?? '?')}ms`
        + nextLine
        + driveBlock
    case 'goto':
      return `${tag}: ${String(value.url ?? '')}${value.title === undefined ? '' : ` — ${String(value.title)}`}`
        + (value.code === 'navigation_flapping'
          ? `\nnavigation flap: ${value.healed === true
            ? `healed — re-nav to ${String(value.heal_url ?? '')}`
            : 'NOT healed'} (${String(value.navigations ?? '?')} navs in ${String(value.window_ms ?? '?')}ms)`
          : '')
        + nextLine
    case 'observe': {
      // P1-B：format:"tree" 的展示面（JSON 事实面仍由结构化 value 承载；默认路径不变）。
      if (value.format === 'tree' && typeof value.tree === 'string') {
        return `${tag}\n${value.tree}${renderSessionEvidence(value)}` + nextLine
      }
      const el = Array.isArray(value.elements) ? value.elements : []
      // 行首 ✓/✗ 是**可寻址性**（不是好坏）：✓ = 有自证 hint，可直接抄进 act target；
      // ✗ = 这一行没有地址（容器/无唯一词面），抄它的 label 只会得到 target_not_found。
      // 地址单独一列（`addr:`），从此不会把人读摘要当成地址。
      const lines = el.slice(0, OBSERVE_DISPLAY).map((raw) => {
        const e = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
        const hints = Array.isArray(e.hint_candidates) ? e.hint_candidates.filter((h): h is string => typeof h === 'string') : []
        const why = typeof e.why_not_admitted === 'string' && e.why_not_admitted !== '' ? e.why_not_admitted : undefined
        const head = `  ${hints.length > 0 ? '✓' : '✗'} ${String(e.ref ?? '')} ${String(e.tag ?? '')} "${String(e.label ?? '')}"`
        if (hints.length > 0) return `${head}  addr: ${hints.join(' | ')}`
        return `${head}  — no address${why === undefined ? '' : ` [why: ${why.slice(0, 80)}]`}`
      })
      const counts = typeof value.counts === 'object' && value.counts !== null
        ? value.counts as Record<string, unknown>
        : undefined
      const total = counts !== undefined && typeof counts['elements'] === 'number' ? counts['elements'] : el.length
      const omitted = counts !== undefined && typeof counts['omitted'] === 'number' ? counts['omitted'] : undefined
      const more = el.length - OBSERVE_DISPLAY
      return `${tag}: ${String(value.url ?? '')} elements ${String(el.length)}`
        + (value.counts === undefined ? '' : ` counts ${JSON.stringify(value.counts)}`)
        + (value.truncated === true ? ' (truncated)' : '')
        + (lines.length ? `\n${lines.join('\n')}` : '')
        // C1：只有溢出才追加两行（≤20 行时输出与此前逐字节一致；observe 没有 offset——
        // 元素序随水合/动画变化，收窄用 selector，全量用 snapshot）。
        + (more > 0
          ? `\n… +${more} more (${String(total)} total${omitted === undefined ? '' : `, ${String(omitted)} omitted`})`
            + `\nnext: selector="<css>" to narrow · max=<n≤${ELEMENT_MAX}> to widen · snapshot → pool-<n>.json (full element list)`
          : '')
        + renderSessionEvidence(value)
        + nextLine
    }
    case 'explore': {
      // 只读测量的文本面（结构化 value 只是同一批事实的载体）：候选行必须把 **hints** 摆出来
      // ——那是唯一可照抄的地址；`ref` 只是对账锚。行数由桥投影有界，这里不再截断。
      const pool = typeof value.pool === 'object' && value.pool !== null ? value.pool as Record<string, unknown> : {}
      const rows = Array.isArray(value.candidates) ? value.candidates : []
      const total = typeof value.candidates_total === 'number' ? value.candidates_total : rows.length
      const more = total - rows.length
      const lines = rows.map((raw) => {
        const row = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
        const hints = Array.isArray(row.hints) ? row.hints.filter((h): h is string => typeof h === 'string') : []
        const label = typeof row.label === 'string' && row.label !== '' ? ` "${row.label}"` : ''
        const route = typeof row.route_class === 'string' ? ` [${row.route_class}]` : ''
        return `\n  ${String(row.ref ?? '?')} ${String(row.tag ?? '')}${route}${label}`
          + (hints.length === 0 ? '  (no self-certified hint — not directly addressable)' : `  hint: ${hints.join(' | ')}`)
      }).join('')
      const wall = typeof value.wall === 'object' && value.wall !== null ? value.wall as Record<string, unknown> : undefined
      const frames = (Array.isArray(value.frames_excluded) ? value.frames_excluded : [])
        .filter((frame): frame is Record<string, unknown> => typeof frame === 'object' && frame !== null)
      const suggested = typeof value.suggested === 'object' && value.suggested !== null
        ? value.suggested as Record<string, unknown> : undefined
      const suggestedHints = suggested !== undefined && Array.isArray(suggested.hints)
        ? suggested.hints.filter((h): h is string => typeof h === 'string') : []
      const next = Array.isArray(value.next) ? value.next.filter((n): n is string => typeof n === 'string') : []
      return `${tag}: ${String(value.url ?? '')} [${String(value.page_route ?? '?')}]`
        + (wall === undefined ? ''
          : `\nwall: ${String(wall.host ?? '')}${String(wall.path ?? '')} — account wall: drive may ask through consult,`
            + ' or declare allow_login_wall; explore never acts')
        + `\npool: ${String(pool.size ?? '?')} row(s), ${String(pool.visible_interactive ?? '?')} visible interactive,`
        + ` ${String(pool.out_of_window_total ?? '?')} out of window, `
        + `${String(pool.dedup_dropped ?? '?')}+ deduped (the audit reports at most 40)`
        + (more > 0 ? ` (+${String(more)} not shown)` : '')
        + (frames.length === 0 ? '' : `\nframes excluded: ${frames.map((frame) => `${String(frame.origin)}#${String(frame.index)}`).join(', ')}`)
        + lines
        + (suggested === undefined
          ? '\nsuggested: none (the deterministic rule entry predicted nothing)'
          : `\nsuggested: ${String(suggested.ref ?? '')} (via rule)` + (suggestedHints.length === 0
            ? ' — no self-certified hint on that row (not directly executable)'
            : `  hint: ${suggestedHints.join(' | ')}`))
        + (value.repeat === true ? '\nrepeat: page and pool unchanged since the last explore' : '')
        + (typeof value.final_signal_held === 'boolean'
          ? `\nfinal signal held: ${String(value.final_signal_held)}`
            + (value.final_signal_held === true
              ? ' — verify with drive_command{cmd:"finish",signal} or *_run (explore never judges completion)' : '')
          : '')
        + next.map((line) => `\nnext: ${line}`).join('')
        + renderSessionEvidence(value)
        + nextLine
    }
    case 'act':
      // A3：set_range 的 `how`/`ref`/`changed` 不适用（引擎只给策略与读回事实），单独一行渲染；
      // 其它 act op 的输出保持逐字节不变（下方原表达式不动）。
      if (value.act_op === 'set_range') {
        return `${tag}: set_range ${String(value.target ?? '')} → applied=${String(value.applied === true)}`
          + ` accurate=${String(value.accurate === true)}`
          + (typeof value.strategy === 'string' ? ` strategy=${value.strategy}` : '')
          + (typeof value.target_value === 'number' ? ` value=${String(value.target_value)}` : '')
          + (typeof value.requested === 'number' ? ` requested=${String(value.requested)}` : '')
          + (typeof value.clamped_from === 'number' ? ` clamped_from=${String(value.clamped_from)}` : '')
          + (typeof value.snapped_to === 'number' ? ` snapped_to=${String(value.snapped_to)}` : '')
          + (typeof value.handles === 'number' ? ` handles=${String(value.handles)}` : '')
          + (typeof value.valuetext === 'string' ? ` valuetext=${value.valuetext}` : '')
          + (typeof value.probe === 'string' ? ` probe=${value.probe}` : '')
          + `\nurl: ${String(value.url ?? '')}`
          + renderActAfter(value)
          + nextLine
      }
      return `${tag}: ${String(value.act_op ?? '')} ${String(value.target ?? '')} → ${String(value.how ?? '?')}`
        + ` ref=${String(value.ref ?? '-')} changed=${String(value.changed === true)}`
        + (value.act_op === 'scroll'
          ? ` moved=${String(value.moved === true)}`
            + (typeof value.delta === 'number' ? ` delta=${String(value.delta)}px` : '')
            + (typeof value.scroll === 'object' && value.scroll !== null
              ? ` scrollTop=${String((value.scroll as Record<string, unknown>).scrollTop ?? '?')}`
              : '')
          : '')
        + `\nurl: ${String(value.url ?? '')}`
        + (value.ambiguous === true
          ? `\nambiguous: yes${Array.isArray(value.matched_others) && value.matched_others.length > 0
            ? ` — other candidates: ${otherCandidateLabels(value.matched_others)}`
            : ''}; nothing was executed — re-observe and retry with a narrower hint`
          // advisory：引擎已执行但池里另有撞词候选（弱档旁路提示，与歧义判决无关）。
          // 渲染开关是"有没有 matched_others"，不是 ambiguous——后者现在只在零动作歧义停时出现。
          : (Array.isArray(value.matched_others) && value.matched_others.length > 0
            ? `\nadvisory: action executed, but other candidates matched too: ${otherCandidateLabels(value.matched_others)} — verify the effect (read back url/title or the done signal)`
            : ''))
        + (value.hint_suspicious === true
          ? `\nweak-tier hit (${String(value.hint_kind ?? '?')} tier ${String(value.hint_tier ?? '?')}) — the element may be a container/same-prefix node, not the intended target`
          : '')
        + renderActAfter(value)
        + renderSessionEvidence(value)
        + nextLine
    case 'read':
      return `${tag}: ${String(value.what ?? '')}(${String(value.selector ?? '')}) = ${JSON.stringify(value.value ?? null)}`
        + (value.value_truncated === true ? ' (truncated)' : '')
        + nextLine
    case 'extract': {
      const rows = Array.isArray(value.rows) ? value.rows : []
      const total = typeof value.total === 'number' ? value.total : undefined
      const offset = typeof value.offset === 'number' ? value.offset : 0
      const more = total === undefined ? 0 : total - offset - rows.length
      const savedLine = typeof value.file === 'string'
        ? `\nsaved: ${String(value.file)} (${String(value.saved ?? rows.length)} row(s), ${String(value.bytes ?? 0)} bytes)`
          + (value.truncated === true
            ? ` — truncated${typeof value.save_limit === 'string' ? ` at ${value.save_limit}` : ''}`
            : '')
        : ''
      return `${tag}: ${String(value.count ?? rows.length)} row(s)${value.capped === true ? ' (capped)' : ''}`
        + (rows.length ? `\n${rows.slice(0, EXTRACT_DISPLAY).map(r => `  ${JSON.stringify(r)}`).join('\n')}` : '')
        // C1：只有还有行没显示时才追加两行（≤20 行且无续页时输出与此前逐字节一致）。
        + (more > 0
          ? `\n… +${more} more`
            + `\ntotal=${String(total)} · offset=${String(offset + rows.length)} for the next page · save:true → extract-<n>.json`
          : '')
        // F89：懒渲染提示（≤1 行；settled=false 或 blank_rows>0 时才有——骨架/未渲染完的
        // 判别线索：blank_rows>0 = 有行无值，settled=false = 窗口内仍在变化）。
        + (value.settled === false || (typeof value.blank_rows === 'number' && value.blank_rows > 0)
          ? `\nlazy-render: blank_rows=${String(value.blank_rows ?? '?')}, settled=${String(value.settled)}`
            + ' — rows may still be hydrating; re-extract or read `settled`'
          : '')
        + savedLine
        + nextLine
    }
    case 'signal':
      return `${tag}: held=${String(value.held === true)}`
    case 'wait_for':
      return `${tag}: held=${String(value.held === true)} after ${String(value.elapsed_ms ?? '?')}ms`
    case 'snapshot':
      return `${tag}: ${String(value.url ?? '')}`
        + `\nsnapshot: ${String(value.snapshot_file ?? '')}`
        + `\npool: ${String(value.pool_file ?? '')}`
        + renderScreenshotLine(value)
    case 'drive':
    case 'drive_command':
    case 'drive_status':
    case 'drive_close': {
      const status = String(value.status ?? value.stop_code ?? '?')
      // `handoff` = 本次新开的交接；`handoff_open` = 已开交接的回显（拒绝回执/只读状态）。
      const raw = value.handoff ?? value.handoff_open
      const h = typeof raw === 'object' && raw !== null
        ? raw as Record<string, unknown>
        : undefined
      const unlock = h !== undefined && Array.isArray(h.what_would_unblock)
        ? h.what_would_unblock.filter((x): x is string => typeof x === 'string').slice(0, 3)
        : []
      // 停驶恢复动作：模型可见的照抄形态（与 unblock 文字并列，handoff 只有一类会给）。
      const resumeLines = h !== undefined && Array.isArray(h.resume_actions)
        ? (h.resume_actions as unknown[]).filter((a): a is Record<string, unknown> => typeof a === 'object' && a !== null)
          .map((a) => {
            const args = typeof a['args'] === 'object' && a['args'] !== null ? a['args'] as Record<string, unknown> : {}
            if (args['skip'] === true) return 'resume skip=true'
            return typeof args['hint'] === 'string' ? `resume hint=${args['hint']}` : ''
          }).filter((x) => x !== '')
        : []
      // 「疑似达成」= 引擎的弃权归因落在 no-valid-target / arrival-suspected **且**结构化动作里有
      // finish（遮挡类前置条件不给 finish：目标没达成，是点不动）。这一档多给一条 finish 指引；
      // `next:` 不分档——它承载的护栏句（「act 只是一步，不是续驾」）每一档都要。
      const unblockActions = h !== undefined && Array.isArray(h['unblock_actions'])
        ? (h['unblock_actions'] as unknown[])
          .filter((a): a is Record<string, unknown> => typeof a === 'object' && a !== null)
          .slice(0, 3)
        : []
      const abstainReason = h !== undefined && typeof h['abstain_reason'] === 'string' ? h['abstain_reason'] : ''
      const maybeReached = unblockActions.some((a) => a['cmd'] === 'finish')
        && (abstainReason === 'no-valid-target' || abstainReason === 'arrival-suspected')
      // 结构化解锁动作（`what_would_unblock` 的结构化面）必须进文本面：只躺在结构化 value 里
      // 而不渲染，对模型等于不存在。`finish` 的 args 恒为空（投影只透 `value`）且无信号直发
      // 会被驾驶面结构化拒绝，所以这里给出可照抄的调用形状；信号位是**占位**——桥不知道页面
      // 长什么样，绝不发明信号值，信号仍由调用方声明、由 `checkSignal` 裁决。`finish` 形状只在
      // 疑似达成档渲染（其余档的结构化动作不带 finish，给它形状只会诱导错误的收口）。
      const unblockActionRows = maybeReached
        ? unblockActions.map((a) => {
          const cmd = typeof a['cmd'] === 'string' && a['cmd'] !== '' ? a['cmd'] : '?'
          if (cmd === 'finish') return 'finish (needs a signal) → drive_command{cmd:"finish",signal:{<signal>}}'
          const args = typeof a['args'] === 'object' && a['args'] !== null ? a['args'] as Record<string, unknown> : {}
          return typeof args['value'] === 'string' && args['value'] !== '' ? `${cmd} value=${args['value']}` : cmd
        })
        : []
      // 疑似达成档的 finish 指引：先核对页面，达成即声明信号 finish（完成只认信号）；未达成走
      // 下面的 `next:` 续驾模板。独立成行，`next:` 因此不分档、不为它让出字符预算。
      const finishLine = maybeReached
        ? '\nfinish: check the page first — met?: drive_command{cmd:"finish",signal:{<signal>}}'
          + ' (completion is judged by the signal only)'
        : ''
      // 本次响应里引擎实际执行的动作（`events` 的 `type:"drive"` 行，桥投影只留 op/target/ok 等）：
      // 判「达成没达成」或「下一步该补什么」都要先知道引擎做了什么，否则只能再 observe 一次。
      // 事件由捕获式 sink 按响应排空，响应只带本次调用产生的动作；无交接的回执不渲染这一行。
      const driveEvents = h !== undefined && Array.isArray(value.events)
        ? (value.events as unknown[])
          .filter((e): e is Record<string, unknown> =>
            typeof e === 'object' && e !== null && (e as Record<string, unknown>)['type'] === 'drive')
        : []
      const actionRows = driveEvents.slice(0, ACTIONS_DISPLAY).map((e) => {
        const op = typeof e['op'] === 'string' && e['op'] !== '' ? e['op'] : '?'
        const target = typeof e['target'] === 'string' && e['target'] !== '' ? ` "${e['target']}"` : ''
        const ok = typeof e['ok'] === 'boolean' ? ` ok=${String(e['ok'])}` : ''
        return `${op}${target}${ok}`
      })
      const actionsLine = actionRows.length === 0
        ? ''
        : `\nactions: ${actionRows.join(' | ')}`
          + (driveEvents.length > actionRows.length ? ` (+${String(driveEvents.length - actionRows.length)} more)` : '')
      // 交接自足的事实行：把**已投影**的交接键文本化，让副驾驶拿到回执就能判断「题面问的是什么、
      // 模型看到了什么、池里有什么、完成判据是什么」，不必再 observe 一次。只读既有键、不发明
      // 事实；键缺省 = 行不出现（没有这些事实的交接回执与无交接的回执逐字节不变）。
      // 位置：题面回显 / 候选摘要 / 池构成在 `handoff:` 之前（先"问了什么、看到了什么"，再"为什么
      // 停"）；完成判据现状接在 resume 之后、finish 指引之前。
      const goalDigest = h === undefined ? undefined : h['goal_digest']
      const goalLine = typeof goalDigest === 'string' && goalDigest !== '' ? `\ngoal: ${goalDigest}` : ''
      const topK = h === undefined || !Array.isArray(h['top_k'])
        ? []
        : (h['top_k'] as unknown[])
          .filter((p): p is Record<string, unknown> => typeof p === 'object' && p !== null)
          .slice(0, 5)
      const topKLine = topK.length === 0
        ? ''
        : `\ntop-k: ${topK.map((p) => `${String(p['ref'] ?? '?')} "${String(p['label'] ?? '')}" score=${String(p['score'] ?? '?')}`).join(' | ')}`
      const observation = h === undefined ? undefined : h['observation']
      const modelAbstain = h === undefined ? undefined : h['model_abstain']
      const poolParts: string[] = []
      if (typeof observation === 'object' && observation !== null) {
        const o = observation as Record<string, unknown>
        poolParts.push(`${String(o['pool_size'] ?? '?')} candidate(s), ${String(o['forbidden'] ?? '?')} forbidden, ${String(o['empty_labels'] ?? '?')} empty-label`)
      }
      if (typeof modelAbstain === 'object' && modelAbstain !== null) {
        const a = modelAbstain as Record<string, unknown>
        poolParts.push(`model abstained after ${String(a['asks'] ?? '?')} ask(s) on a pool of ${String(a['pool_size'] ?? '?')}`)
      }
      const poolLine = poolParts.length === 0 ? '' : `\npool: ${poolParts.join(' — ')}`
      // 现场事实三行（池窗口 / 已试账本 / 禁选 ref）：接在池构成之后、`handoff:` 之前。
      const liftedLines = renderHandoffFacts(h)
      // 完成判据现状：`null` 是引擎的显式事实（本 run 没声明完成信号 → 结束态未被验证），不是缺键。
      const finalSignal = h === undefined ? undefined : h['final_signal']
      const signalSource = h === undefined || typeof h['signal_source'] !== 'string' ? '' : h['signal_source']
      const criteriaLine = finalSignal === undefined
        ? ''
        : finalSignal === null
          ? '\ncriteria: no final signal declared — the end state is unverified'
          : `\ncriteria: final signal declared: ${String(finalSignal)}${signalSource === '' ? '' : ` (${signalSource})`}`
      // 续驾引导：本行是回执里**唯一**把「回主驾」与「走兜底」分开的地方。停驶后 `act` 只是
      // 一步的兜底（动作会执行，但驾驶段不因此接上），模型若把它当续驾就会一直手动做下去；
      // 想继续驾驶只能 `drive_command{cmd:"resume"}`，hint 逐字来自本次交接的 resume 行。
      // 有界 ≤200 字符；只有交接在时出现（无交接的 status 回执逐字节不变）。
      const resumeCall = `drive_command{cmd:"resume"${resumeLines.length > 0 ? ',hint:"<one of the resume hints above>"' : ''}}`
      const continueLine = h === undefined
        ? ''
        : `continue driving with ${resumeCall}; act is one step, not a continuation`
      // 段终态的段账与下一段出口：`done` 回执是 Agent 最容易以为「走查结束、手动做完剩下子目标」
      // 的地方，而引擎只把「带新 goal 的 drive」算新段（`act` 只走一步、不接驾驶段）。段号已由
      // 上面的 `segment:` 行给出（引擎只对第 2 段起给），这里不重复；响应不带最大段数，桥不发明 `n/N`。
      // `drive`/`drive_command` 的段终态各自交代，后续 op 的段级提醒由 session 侧另行挂上。
      const doneNext = (op === 'drive' || op === 'drive_command') && value.status === 'done'
        ? `\nnext: this segment is complete — start the next subgoal with drive{goal:"<the next subgoal>"}`
          + ' (a new goal opens the next segment on the same page; act is one step, not a continuation)'
        : ''
      return `${tag}: ${status}`
        + (value.url === undefined ? '' : `\nurl: ${String(value.url)}`)
        + (value.steps === undefined ? '' : `\nsteps: ${String(value.steps)}`)
        + (value.model_asks === undefined ? '' : ` model_asks: ${String(value.model_asks)}`)
        // 多段会话：段号进文本回执（白名单已放行；不渲染等于调用方看不见）。
        + (typeof value.segment === 'number' ? `\nsegment: ${String(value.segment)}` : '')
        + actionsLine
        + goalLine
        + topKLine
        + poolLine
        + liftedLines
        + (h !== undefined && h.summary !== undefined ? `\nhandoff: ${String(h.summary)}` : '')
        + (unlock.length > 0 ? `\nunblock: ${unlock.join(' | ')}` : '')
        + (unblockActionRows.length > 0 ? `\nunblock_actions: ${unblockActionRows.join(' | ')}` : '')
        + (resumeLines.length > 0 ? `\nresume: ${resumeLines.join(' | ')}` : '')
        + criteriaLine
        + finishLine
        + (continueLine === '' ? '' : `\nnext: ${continueLine}`)
        + doneNext
        + (value.out_dir === undefined ? '' : `\nevidence: ${String(value.out_dir)}`)
    }
    case 'tab': {
      const sw = typeof value.switched === 'object' && value.switched !== null
        ? value.switched as Record<string, unknown>
        : undefined
      if (value.action === 'switch' || sw !== undefined) {
        return `${tag}: switched → #${String(sw?.index ?? '?')} ${String(sw?.url ?? '')}`
          + (sw?.title === undefined || sw?.title === '' ? '' : ` — ${String(sw?.title)}`)
      }
      const tabs = Array.isArray(value.tabs) ? value.tabs : []
      const lines = tabs.slice(0, 10).map((raw) => {
        const t = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
        return `  #${String(t.index ?? '?')} ${String(t.url ?? '')}`
          + (t.title === undefined || t.title === '' ? '' : ` — ${String(t.title)}`)
          + (t.active === true ? ' [active]' : '')
      })
      const more = tabs.length - lines.length
      return `${tag}: ${tabs.length} tab(s), active=#${String(value.active ?? '?')}`
        + (lines.length ? `\n${lines.join('\n')}` : '')
        + (more > 0 ? `\n… +${more} more (full list in the JSON result)` : '')
    }
    case 'close':
      return `${tag}: closed after ${String(value.requests ?? 0)} request(s), ${String(value.actions ?? 0)} action(s);`
        + ` evidence: ${String(value.evidence_dir ?? '')}`
        + (value.record === undefined ? '' : `\nnext: amber session export --record ${String(value.record)} --id <appId>`)
    case 'list': {
      const rows = Array.isArray(value.sessions) ? value.sessions : []
      return rows.length === 0
        ? `${tag}: no live sessions`
        : `${tag}:\n${rows.map((r) => {
          const s = typeof r === 'object' && r !== null ? r as Record<string, unknown> : {}
          return `  ${String(s.session_id ?? '')} ${String(s.url ?? '')} idle=${String(s.idle_ms ?? 0)}ms actions=${String(s.actions ?? 0)}`
        }).join('\n')}`
    }
    default:
      return `${tag}: ${JSON.stringify(value).slice(0, 500)}`
  }
}
