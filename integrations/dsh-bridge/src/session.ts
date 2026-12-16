/**
 * `amberflow_session` 的运行时（task-35 / Phase 3）：把引擎 CLI 的 `amber session` 暴露成
 * **跨工具调用的持续会话**（op + session_id）。
 *
 * 纪律（设计稿 iterations/interactive-session/phase3-design.md 的实现面）：
 *   - 一个 session = 一个常驻子进程（`stdin/stdout` JSONL 协议，与 CLI 的协议 1:1 透传，
 *     不新增任何引擎语义：不选元素、不归纳信号、不改动作）；
 *   - 桥独占 idle 语义（TTL 缺省 300s，reaper 每 5s 扫一次）；CLI 侧 `--idle-timeout-ms 600000`
 *     只作孤儿兜底（双层 idle，Lead 裁决 Q3）；
 *   - 一条命令失败 ≠ 工具失败：引擎结构化失败原样透传，会话继续；只有 session 不可用
 *     （child_exited / session_not_found / session_limit / bridge_timeout）才是工具级错误；
 *   - 无孤儿：dispose / TTL / close 都走 `close → 等退出 → kill 进程树`（POSIX 用
 *     detached 进程组的 `kill(-pid)`，引擎崩溃后孙进程仍在组里；Windows 用
 *     `taskkill /pid <pid> /T /F`，因为浏览器是孙进程）；
 *   - 证据路径固定（桥不接受用户提供的 out 路径）：`$AMBERFLOW_HOME/session/<session_id>/`。
 *
 * 本文件不 import 任何 Cordis/DSH 包：只依赖 `./bridge.ts` 与 node 内建模块，因此可以脱离
 * 桥的构建（其 `tsc -b` 有既存错误）独立做类型检查与单元测试。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { buildEnv, cliArgs, type BridgeOptions } from './bridge.ts'
import { clampElementMax, ELEMENT_DEFAULT_MAX, projectElementViews } from './element-view.ts'
import {
  BRIDGE_ACT_OPS, BRIDGE_AMBIGUITY_MODES, BRIDGE_DRIVE_COMMANDS, BRIDGE_DRIVE_DRIVERS,
  BRIDGE_DRIVE_LIMITS, BRIDGE_OP_ENGINE_TYPE, BRIDGE_READ_WHATS,
  BRIDGE_SESSION_CONCURRENCY, BRIDGE_SESSION_IDLE, BRIDGE_SESSION_OPS, BRIDGE_SESSION_TIMEOUTS,
  BRIDGE_SESSION_WATCHDOG,
  BRIDGE_TAB_ACTIONS, BRIDGE_WINDOW_MODES,
  type BridgeAmbiguousMode, type BridgeDriveCommand, type BridgeDriveDriver, type BridgeReadWhat,
  type BridgeScrollTarget, type BridgeTabAction, type BridgeWindowMode } from './session-contract.generated.ts'
import {
  BRIDGE_EVIDENCE_MISS_SHAPEPROBLEMKINDS,
  BRIDGE_EVIDENCE_AFTER_CAPS,
  BRIDGE_EVIDENCE_AMBIGUITY_CAPS,
  BRIDGE_EVIDENCE_MISS_CAPS,
  BRIDGE_EVIDENCE_WIDE_CAPS,
  BRIDGE_EVIDENCE_SCROLL_CAPS,
  BRIDGE_EVIDENCE_STARTED_CAPS,
  BRIDGE_EVIDENCE_SUMMARY_CAPS,
  BRIDGE_EVIDENCE_CONSULT_CAPS,
  BRIDGE_EVIDENCE_READINESS_DOCUMENTSTATES,
  BRIDGE_EVIDENCE_READINESS_VERDICTS,
  BRIDGE_EVIDENCE_READINESS_POOLVERDICTS,
  BRIDGE_EVIDENCE_READINESS_SETTLESENSORS,
  BRIDGE_EVIDENCE_READINESS_CAPS,
  BRIDGE_EVIDENCE_ENVIRONMENT_SOURCES,
  BRIDGE_EVIDENCE_ENVIRONMENT_CAPS,
  BRIDGE_EVIDENCE_ATTENTION_KINDS,
  BRIDGE_EVIDENCE_ATTENTION_CAPS,
  BRIDGE_EVIDENCE_EXPLORE_CAPS,
  BRIDGE_EVIDENCE_EXPLORE_PAGEROUTES,
  BRIDGE_EVIDENCE_EXPLORE_ROUTECLASSES,
  BRIDGE_HANDOFF_CAPS,
} from './session-contract.generated.ts'

/** 缺省 idle TTL（桥管理器与引擎 CLI 缺省同值；边界见生成物 `BRIDGE_SESSION_IDLE`）。 */
export const DEFAULT_SESSION_IDLE_MS = BRIDGE_SESSION_IDLE.defaultMs
/** 缺省同时在册会话上限。 */
export const DEFAULT_MAX_SESSIONS = BRIDGE_SESSION_CONCURRENCY.defaultMaxSessions
/** CLI 侧的孤儿兜底（缺省 TTL × orphanFactor；显式 ttl 按生成物里的区间钳制）。 */
export const CLI_ORPHAN_IDLE_MS = BRIDGE_SESSION_IDLE.orphanDefaultMs
/** 引擎 stdio 静默看门狗缺省（超时=真故障判定，不是预算；每来一行都复位）。 */
export const DEFAULT_ENGINE_SILENT_MS = BRIDGE_SESSION_WATCHDOG.engineSilentMs
/** 返回体有界裁剪（与设计 §6 一致）。observe 的元素行 cap/截断合同在 `./element-view.ts`。 */
export const EXTRACT_MAX_ROWS = 20
/**
 * 引擎失败响应里**机器可读** `error` 标记的闭集（桥只透传、不重算）：`bad_selector` 是脚本
 * 声明错，`transport_failed` / `page_builtins_clobbered` 是传输层失败（同一份闭集见引擎
 * `src/engine/observe.ts` 的 `OBSERVE_ERRORS`——桥包不能 import 仓库 src，故此处镜像）。
 */
export const BRIDGE_SESSION_ERROR_VALUES = ['bad_selector', 'transport_failed', 'page_builtins_clobbered'] as const
/** P1-B：observe `format:"tree"` 的模型可见文本上限（字符；行数上限仍由 `max` 决定）。 */
export const OBSERVE_TREE_MAX_CHARS = 6000
/**
 * C1：`save:true` 时桥内翻页的**每页行数**（引擎 extract 的 maxItems 上限同为 500）
 * 与硬顶（2000 行 / 4MB）——超过硬顶如实标 `truncated`，不假装取全。
 */
export const SAVE_PAGE = 500
export const SAVE_MAX = 2000
export const SAVE_MAX_BYTES = 4 * 1024 * 1024
export const READ_MAX_CHARS = 2000
export const STDERR_TAIL_BYTES = 2048
/** 桥侧 idle 回收的墓碑上限（id → 回收时刻）：只为了让"被 idle 回收"与"不存在"可区分，不含任何页面内容。 */
const REAPED_TOMBSTONES_MAX = 64
/** 单次在途请求的绝对上限：进度行能无限期喂饱看门狗，只有时间上限能判"这一条永远不回"。 */
const PENDING_MAX_MS = 30 * 60_000
/** `pendingMaxMs` 的下限：小于一个 reaper 周期的上限会在正常请求上误杀。 */
const PENDING_MAX_FLOOR_MS = 1_000

/**
 * P0-B：`config_error` 的 `problems[]` 透传上限（会话 `extract` 的 `fields` 闭集逐字段问题 /
 * `signal`·`waitFor` 的形状问题）。逐项与数组都有界——`reason` 是整句，`problems` 是逐字段定位，
 * 但桥不把无界结构塞进模型面。
 */
const PROBLEMS_MAX_ITEMS = 10
const PROBLEM_TEXT_MAX_CHARS = 300
const PROBLEM_FIELD_MAX_CHARS = 80

/** 工具级错误（会话不可用/桥故障）；引擎结构化失败不走这里。 */
export class SessionToolError extends Error {
  readonly code: string
  readonly extra: Record<string, unknown>
  constructor(code: string, message: string, extra: Record<string, unknown> = {}) {
    super(message)
    this.name = 'SessionToolError'
    this.code = code
    this.extra = extra
  }
}

export interface SessionManagerOptions {
  /** 桥已解析的部署选项（repoPath/nodeBin/tsxCli/env 策略）。 */
  bridge: BridgeOptions
  /** 桥 TTL（缺省 300s）。 */
  idleMs?: number
  /** 同时在册会话上限（缺省 2）。 */
  maxSessions?: number
  /**
   * 引擎 stdio 静默看门狗阈值（缺省 600s）：连续这么久一行都没有 = 引擎不再说话（真故障）。
   * 只在测试里调小；不是"读超时"，也不接受调用方逐次覆盖。
   */
  watchdogMs?: number
  /** 证据根（测试可注入；缺省 `$AMBERFLOW_HOME/session`）。 */
  evidenceRoot?: string
  /**
   * 测试缝：子进程 argv 构造器。缺省 = `cliArgs(bridge, ['session', …])`。
   * 真引擎与 fake engine 共用同一条 spawn 路径（fake 用它把 node 指向假引擎脚本）。
   */
  spawnArgv?: (spec: { url: string; outDir: string; recordPath: string | null; hosts: string[]; headful: boolean; window: BridgeWindowMode | null; /** F80：CLI 孤儿兜底（已按 openSession 规则算好；缺省 = CLI_ORPHAN_IDLE_MS 逐字节不变）。 */ orphanIdleMs?: number }) => string[]
  /** 测试缝：额外环境变量（在 buildEnv + appsEnv 之后合并）。 */
  env?: NodeJS.ProcessEnv
  /** reaper 扫描间隔（缺省 5s；测试可调小）。 */
  reaperMs?: number
  /**
   * 单次请求的在途上限（缺省 `PENDING_MAX_MS`，30 分钟；测试可调小）。在途请求不算空闲，
   * 但如果引擎**一直在说话却始终不回这一条**（进度行会复位看门狗），只有这个绝对上限能兜住。
   */
  pendingMaxMs?: number
}

interface Pending {
  resolve(value: Record<string, unknown>): void
  reject(error: Error): void
  /** 请求写出时刻（同一个 `since` 在 `pending` 里活多久 = 这次 op 已经等了多久）。 */
  since: number
}

interface SessionState {
  id: string
  child: ChildProcess
  stdoutBuf: string
  stdoutDecoder: StringDecoder
  stderrDecoder: StringDecoder
  stderrTail: string
  pending: Map<number, Pending>
  nextId: number
  queue: Promise<unknown>
  lastActivity: number
  /** stdio 静默看门狗：每来一行复位；到期 = 引擎不再说话（真故障，kill + 留证）。 */
  watchdog?: ReturnType<typeof setTimeout> | undefined
  /** F80：本会话的 idle TTL（open 的 idle_timeout_ms；undefined = 管理器缺省，`0` = reaper 跳过）。 */
  idleMs?: number
  /** 本会话的 `--record` 落点（open 时算好；`record:false` = null）。回执里回传，drive 家族共用。 */
  recordPath: string | null
  url: string
  title?: string | undefined
  actions: number
  requests: number
  /** C1：本会话已落盘的 extract 文件数（`extract-<n>.json` 的 n，从 1 起）。 */
  extractSaves: number
  dead: boolean
  deadReason?: string | undefined
  /** 主驾默认：本会话是否已经起过 `drive`（首个成功驾驶回执置位；未置位时手工 op 带 `next:`）。 */
  driveStarted: boolean
  /**
   * 上一段驾驶是否已经结束（`done`/`aborted`，或引擎的 `drive_terminal` 拒绝）：段级提醒的
   * 挂点判据。段终态之后 Agent 最容易在 `observe`/`act` 上继续手动做，而引擎只把「带新 goal
   * 的 drive」算下一段——提醒必须挂在它下一步真的会调用的那些 op 上。
   */
  lastSegmentEnded: boolean
  /** 已解析的第一条响应（auto-open 的 `{id:null,type:"open"}`）；ready 前到达的行进这里。 */
  readyLine?: Record<string, unknown> | undefined
  readyWaiter?: { resolve(v: Record<string, unknown>): void; reject(e: Error): void } | undefined
  exitPromise: Promise<void>
  closing: boolean
}

export interface SessionListRow {
  session_id: string
  url: string
  idle_ms: number
  /** F80：本会话的生效 idle TTL（显式 0 回显 0 = 不限；缺省 = 管理器缺省）。 */
  idle_timeout_ms: number
  actions: number
  requests: number
  evidence_dir: string
}

/** act `post` 对象的 `read` 子形状（与引擎 `after.read` 同一个字段面；桥只透传、引擎校验）。 */
export interface SessionPostReadArgs {
  selector: string
  what?: BridgeReadWhat
  attr?: string
}

/** act `post` 对象的 `extract` 子形状（与引擎 `after.extract` 同一个字段面；桥只透传、引擎校验）。 */
export interface SessionPostExtractArgs {
  rows: string
  fields: Record<string, unknown>
  maxItems?: number
  offset?: number
  waitSettled?: boolean
}

/**
 * act 的可选后置回读：boolean 走既有 `post:true/false` 形状；对象
 * `{read?, extract?}` 透传给引擎，动作成功后在同一 `after` 里带回子块。
 */
export type SessionPostArgs = boolean | { read?: SessionPostReadArgs; extract?: SessionPostExtractArgs }

export interface SessionToolArgs {
  op?: string
  session_id?: string
  url?: string
  hosts?: string[]
  headful?: boolean
  /** 有头窗口尺寸（open）：`maximized` | `fullscreen`；需有头（headful:true 或部署 Config.headful）。 */
  window?: BridgeWindowMode
  /**
   * P1-C3：declared-DOM 解析（open）。
   * `"declared"` = 池内落空后按同一份 hint 形状在 DOM 里结构化解析（含 `within:` 容器作用域），
   * 让 class-only 控件（无 id/data-test/aria-label）可寻址；`"off"` = 关掉这层兜底。
   * 不传 = 引擎缺省（`declared`），且 spawn argv 与本改动前逐字节一致。
   */
  target_resolution?: 'off' | 'declared'
  record?: boolean
  act_op?: string
  /** act：目标 hint 字符串；drive_command `resume`：字符串 value 的显式值袋键。 */
  target?: string
  consult_id?: string
  answer?: 'approve' | 'reject'
  reason?: string
  /** A2：不传 = 引擎缺省 fail（歧义不执行）；`"act"` 恢复旧行为。只在有值时透传。 */
  on_ambiguous?: BridgeAmbiguousMode
  /** F72：act 的 rehydrate 重扫 opt-in（true 才透传；缺省不传 = 引擎缺省关）。 */
  rehydrate_rescan?: boolean
  /**
   * act 的可选后置回读（缺省 false）：true = `after` 追加执行器稳定门 `settled`（仅
   * click/check）、`region_text`（主 frame）与 `admitted`（≤5 条可照抄 {label,hint}），
   * `title` 截断到 200；对象 = `{read?, extract?}`，动作成功后在同一 `after` 下回
   * `after.read`/`after.extract`（有界；失败只体现在子块 ok:false，不翻转动作 ok）。
   * 缺省 = 旧 `after` 形状与旧值逐字节不变。
   */
  post?: SessionPostArgs
  /**
   * act `fill`/`select`（string）/ `set_range`（`{value:number}` 或 `{percent:0..100}`，二选一）
   * / drive_command `resume`。原样透传，桥不猜值。
   */
  value?: unknown
  to?: BridgeScrollTarget
  by?: number
  selector?: string
  what?: BridgeReadWhat
  attr?: string
  rows?: string
  fields?: Record<string, string>
  max_items?: number
  /** C1：extract 续页起点（0-based 整数 0..10000；与 max_items 一起分页）。 */
  offset?: number
  /** C1：extract save:true = 桥内翻页取全并落盘（每页 ≤500，硬顶 2000 行/4MB）。 */
  save?: boolean
  /**
   * F89：extract 稳定读口径（缺省不传 = 双指标缺省门运行，响应恒带 settled；
   * `false` = 请求级 opt-out 跳过双门，settled 缺键；`true` = 冗余兼容）。
   */
  wait_settled?: boolean
  signal?: Record<string, unknown>
  timeout_ms?: number
  max?: number
  include_hidden?: boolean
  /** B 批：observe 的结构证据 opt-in（透传 `includeStructure`；缺省不传 = 引擎 false）。 */
  include_structure?: boolean
  /**
   * P1-B：observe 的展示形态——`rows`（缺省，响应逐字节不变）| `tree`（追加 YAML 风格缩进树
   * 文本 `tree` + `tree_chars`/`tree_bytes`）。引擎请求不变：JSON `elements` 仍是唯一事实面，
   * `tree` 只是同一批行的可读视图。
   */
  format?: 'rows' | 'tree'
  screenshot?: boolean
  /** F76：tab op 的动作（缺省 'list'；非法值 = config_error 报闭集）。 */
  tab_action?: BridgeTabAction
  /** F76：tab switch 的匹配条件（AND；至少一个键的语义校验在引擎 ctx-validate，桥只做形状校验）。 */
  match?: { index?: number; urlContains?: string; titleContains?: string }
  // ---- drive（pilot 在**同一会话页**上驾驶；不新增工具/命令，op 扩展）----
  /**
   * open：可选的一行目标——给了就打开后立即起驾驶（入场委托，结果带 `drive` 子块）；
   * drive：一行目标（首段必填；与 `engine pilot protocol goal` 同义）。
   */
  goal?: string
  /** drive：可选完成信号（与 run done / pilot --final-signal 同一信号语言）。 */
  final_signal?: Record<string, unknown>
  policy?: Record<string, unknown>
  intent?: Record<string, unknown>
  /** drive：L1 候选事实声明（封闭词汇；未声明 = 不注册端口，请求体与今天逐字节一致）。 */
  row_facts?: Record<string, unknown>
  /** drive：驾驶步预算 1..200（缺省引擎缺省）。 */
  max_steps?: number
  /** drive：置信下限 [0,1]（缺省引擎/provider 口径）。 */
  conf_floor?: number
  /** drive：任务页 URL 子串（每轮驾驶前不含即 off_task_page）。 */
  expect_url?: string
  /**
   * drive：声明式到站（与 `pilot --expect-arrival` 同义；只比 URL 的 host+path）。
   * 命中即停、不付模型票；停因仍是 `low_confidence` + arrival-suspected（到站 ≠ 完成）。
   */
  expect_arrival?: string
  /** drive：决策驱动档——model（模型投票，缺省）| agent（每步等 resume 点名，零模型票）。 */
  driver?: BridgeDriveDriver
  /** drive：槽位值（k=v 字符串；值只来自调用方显式给，桥不猜）。 */
  slots?: Record<string, string>
  /** drive_command：兜底指令闭集。 */
  cmd?: BridgeDriveCommand
  /** drive_command resume：点名收窄目标（hint 唯一命中即确定性执行）。 */
  hint?: string
  /** drive_command resume.skip：把最近一次驾驶选中的目标加入禁选后继续（不点名换目标的兜底）。 */
  skip?: boolean
  /** drive_command continue：追加的步数（1..200；缺省 = 引擎的 PILOT_BUDGET_EXTEND_STEPS）。 */
  extend_steps?: number
  /** drive_command：备注（finish/abort 的收尾说明）。 */
  note?: string
  /**
   * F80：open 专属的会话 idle TTL（ms）。undefined = 管理器缺省（逐字节不变）；`0` = 不限
   * （仅显式，reaper 跳过该会话）；非整数或 1..999 = config_error。**其他 op 传入 = config_error**。
   */
  idle_timeout_ms?: number
}

export type SessionToolResult = Record<string, unknown>

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''

/** 用户作用域主页（与 CLI 的 `$AMBERFLOW_HOME` 同口径）。 */
export function userHome(env: NodeJS.ProcessEnv): string {
  const raw = env.AMBERFLOW_HOME
  if (typeof raw === 'string' && raw.trim() !== '') return path.resolve(raw)
  return path.join(os.homedir(), '.amberflow')
}

/** session_id：`s-` + 10 位 base36 随机（不可预测、不含时间信息）。 */
function newSessionId(): string {
  const bytes = Buffer.from(Array.from({ length: 10 }, () => Math.floor(Math.random() * 256)))
  return `s-${bytes.toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 10)}`
}

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`
}

/**
 * P1-B：`observe` 的 `format:"tree"` 渲染（纯展示面——JSON 仍是唯一事实面）。
 *
 * 只读 `elements`/`counts`/`frames`/`title`/`url` 这些既有键，不重算、不发明事实：按 `frame`
 * 分组（组内保持原始行序），每行给 tag/label/text/label_source/hint_candidates，`actable`
 * 显式化（`admitted` 为真 = 可 act；否则给既有的 `why_not_admitted` 原文，不另造判断）。
 * 文本有界：至多 {@link OBSERVE_TREE_MAX_CHARS} 字符，行数上限仍由调用方的 `max` 决定；
 * `chars`/`bytes` 是**整棵**文本的真实大小（截断时也如实报全量），调用方据此决定是否收窄。
 */
export function observeTreeText(result: Record<string, unknown>): { text: string; chars: number; bytes: number; truncated: boolean } {
  const elements = Array.isArray(result['elements']) ? result['elements'].filter(isObj) : []
  const counts = isObj(result['counts']) ? result['counts'] : {}
  const frames = Array.isArray(result['frames'])
    ? result['frames'].filter((f): f is string => typeof f === 'string')
    : []
  const lines: string[] = []
  const title = typeof result['title'] === 'string' && result['title'] !== '' ? ` — ${result['title']}` : ''
  lines.push(`observe: ${String(result['url'] ?? '')}${title}`)
  const counter = ['elements', 'admitted', 'omitted']
    .map((k) => (typeof counts[k] === 'number' ? `${k}=${String(counts[k])}` : ''))
    .filter((s) => s !== '')
    .join(' · ')
  lines.push(`counts: ${counter === '' ? `elements=${String(elements.length)}` : counter}`)
  let current: number | undefined
  for (const el of elements) {
    const frame = typeof el['frame'] === 'number' ? el['frame'] : 0
    if (frame !== current) {
      current = frame
      const origin = typeof el['frame_origin'] === 'string' && el['frame_origin'] !== ''
        ? ` · origin: ${el['frame_origin']}` : ''
      const url = frames[frame]
      lines.push(`- frame: ${String(frame)}${origin}${url === undefined ? '' : ` · url: ${url}`}`)
    }
    const source = typeof el['label_source'] === 'string' && el['label_source'] !== '' ? el['label_source'] : 'none'
    const hints = Array.isArray(el['hint_candidates'])
      ? el['hint_candidates'].filter((h): h is string => typeof h === 'string')
      : []
    lines.push(`  - ref: ${String(el['ref'] ?? '')}`)
    lines.push(`    tag: ${String(el['tag'] ?? '')}`)
    lines.push(`    label: ${JSON.stringify(typeof el['label'] === 'string' ? el['label'] : '')}`)
    lines.push(`    text: ${JSON.stringify(typeof el['text'] === 'string' ? el['text'] : '')}`)
    lines.push(`    label_source: ${source}`)
    lines.push(`    actable: ${el['admitted'] === true ? 'true' : 'false'}`)
    if (el['admitted'] !== true && typeof el['why_not_admitted'] === 'string' && el['why_not_admitted'] !== '') {
      lines.push(`    why: ${JSON.stringify(clip(el['why_not_admitted'], 200))}`)
    }
    // P1-C3：容器链（内→外）——同 label 不同容器靠它区分：`<label> within:#<anchor>`。
    // 只在有 id 祖先时输出（缺省不带行，与 JSON 侧同口径）。
    const anchors = Array.isArray(el['anchor_ids'])
      ? el['anchor_ids'].filter((a): a is string => typeof a === 'string' && a !== '')
      : []
    if (anchors.length > 0) lines.push(`    anchors: ${JSON.stringify(anchors)}`)
    lines.push(`    hint_candidates: ${JSON.stringify(hints)}`)
  }
  const full = lines.join('\n')
  const chars = full.length
  const bytes = Buffer.byteLength(full, 'utf8')
  if (chars <= OBSERVE_TREE_MAX_CHARS) return { text: full, chars, bytes, truncated: false }
  const cut = full.lastIndexOf('\n', OBSERVE_TREE_MAX_CHARS)
  const head = cut > 0 ? full.slice(0, cut) : full.slice(0, OBSERVE_TREE_MAX_CHARS)
  return {
    text: `${head}\n# … truncated at ${OBSERVE_TREE_MAX_CHARS} chars (full tree: ${chars} chars / ${bytes} bytes) — narrow with selector or lower max`,
    chars,
    bytes,
    truncated: true,
  }
}

/**
 * 一个桥进程内的会话管理器：spawn/行解析/请求配对/串行化/TTL/reaper/杀进程树。
 * **缺省配置下不创建任何子进程**（所有会话都是 open op 显式创建的）。
 */
/**
 * 会话不可用时的错误文案（唯一出处）：idle 回收是正常行为，但「不存在」与「因空闲超时被回收」
 * 是两件事——后者明说，并给出重开方式（否则调用方会去猜是不是传错 id 或会话崩了）。
 */
export function sessionGoneMessage(id: string, deadReason?: string): string {
  if (deadReason !== 'idle_timeout') return `no live session ${JSON.stringify(id)}`
  return `session ${JSON.stringify(id)} was reclaimed after idle timeout `
    + "(no request for longer than its TTL) — open a new session (optionally with a larger "
    + "idle_timeout_ms) and re-observe; page state is gone"
}

/**
 * 主驾优先（产品默认）的路径提醒：会话尚未 `drive` 过时，open/goto/observe/act/explore 的回执各带同一行
 * `next:`；一次 `drive`（完成或停在交接）即置位消失。只提示、不拒绝手工——`observe`/`act` 在交接后与
 * 决策源不可用时仍是正确路径；页面结构未知时 `explore` 先做一次只读测量（零动作、零模型票）。
 */
const DRIVE_NEXT = 'next: `op:"drive"` with a one-line goal is the product default — the engine steps inside one call. '
  + 'Structure unknown? `op:"explore"` first (read-only, zero model calls). '
  + '`observe`/`act` after a handoff or when the decision source is down; `read`/`extract` anytime.'

/**
 * 无头会话的受限页出口：只追加在 `open`（无 goal）的入场 advisory 后。headful 是 spawn 期参数，
 * 活会话不能中途切——出口只能是关掉旧会话再用 `open{headful:true}` 重开；已是有头（`headful:true`
 * 或部署 `Config.headful`）时不追加。`open{goal}` 走 drive 子块、本身不挂 advisory。
 */
const HEADLESS_LIMITED_NEXT = 'Page limited under headless (limited view / login wall)? '
  + 'Reopen with `open{headful:true}` for a headed window — headful is fixed at spawn and cannot be '
  + 'switched on a live session (close the old session first if the session limit is reached).'

/**
 * 段级提醒（上一段已结束）：与 `DRIVE_NEXT` 是两个不同的事实（入场 vs 出段），二者互斥——
 * 首个 drive 之后 `DRIVE_NEXT` 消失，段终态之后本行出现在后续手工 op 上。段终态之后模型会
 * 自然继续 `observe`/`act`，但引擎只把「带新 goal 的 drive」算下一段，`act` 只走一步、不接
 * 驾驶段——这句就是那个出口；`drive`/`drive_command` 自身不挂（渲染面已交代段账与下一段）。
 */
const SEGMENT_NEXT = 'next: the last drive segment is complete — start the next subgoal with '
  + 'drive{goal:"<the next subgoal>"} (a new goal opens the next segment on the same page); '
  + 'act is one step, not a continuation.'

/**
 * 驾驶响应把「段」推进到了哪：`undefined` = 本次响应不改变段状态（例如 config_error 之类
 * 的拒绝没动引擎的段），保持既有状态位。成功驾驶回执只有 `done`/`aborted` 是段终态；
 * `handoff` 仍是未决、可 `drive_command{cmd:"resume"}` 续跑的同一段，不算段终态。
 *
 * `drive_terminal` 要分两种：无 goal 的段终态探测（段已结束、新 goal 就是下一段入口）置位；
 * 带 goal 仍被拒 = 段数用满（或浏览器已死）——下一段不可达，回执自己的 close→open 才是出口，
 * 此时不置位，免得把「起下一段」的提醒给到一个引擎必然拒绝的形状。
 */
function segmentEndedBy(response: Record<string, unknown>, goalProvided: boolean): boolean | undefined {
  if (response['ok'] === true) return response['status'] === 'done' || response['status'] === 'aborted'
  if (response['code'] !== 'drive_terminal') return undefined
  if (response['stop_code'] === 'browser_dead') return false
  return !goalProvided
}

/**
 * 交接的现场事实三项（账本 / 禁选 / 池窗口）的桥侧透传：引擎投影已按表界有界化，桥面
 * **原样透传、不裁剪**（与 `evidence_refs` 同纪律：不加桥侧 cap）；只做形状校验——结构不完整的
 * 行/对象不进投影，桥不补键。空禁选集是事实（`[]`），保留该键。
 */
function liftedHandoffFacts(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (Array.isArray(raw['ledger'])) {
    const rows: Array<{ desc: string; tries: number; last_outcome: string }> = []
    for (const e of raw['ledger'] as unknown[]) {
      if (isObj(e) && typeof e['desc'] === 'string' && typeof e['tries'] === 'number' && typeof e['last_outcome'] === 'string') {
        rows.push({ desc: e['desc'], tries: e['tries'], last_outcome: e['last_outcome'] })
      }
    }
    if (rows.length > 0) out['ledger'] = rows
  }
  if (Array.isArray(raw['forbidden'])) {
    const refs: string[] = []
    for (const r of raw['forbidden'] as unknown[]) {
      if (typeof r === 'string') refs.push(r)
    }
    out['forbidden'] = refs
  }
  if (isObj(raw['pool_window'])) {
    const w = raw['pool_window']
    if (typeof w['cap'] === 'number' && typeof w['pool_size'] === 'number' && typeof w['at_cap'] === 'boolean') {
      out['pool_window'] = { cap: w['cap'], pool_size: w['pool_size'], at_cap: w['at_cap'] }
    }
  }
  return out
}

export class SessionManager {
  private readonly options: Required<Pick<SessionManagerOptions, 'idleMs' | 'maxSessions' | 'reaperMs' | 'watchdogMs' | 'pendingMaxMs'>> & SessionManagerOptions
  private readonly sessions = new Map<string, SessionState>()
  /** 本桥按 idle 回收掉的会话 id → 回收时刻（有界墓碑；只给 session_not_found 一个准确的说法）。 */
  private readonly reaped = new Map<string, number>()
  /** 本管理器 spawn 过的引擎子进程（不论是否还在 sessions 表、是否已终态）——teardown 兜底依据。 */
  private readonly children = new Set<ChildProcess>()
  private readonly evidenceRoot: string
  private readonly spawnCountRef: { count: number } = { count: 0 }
  private reaper: ReturnType<typeof setInterval> | undefined
  private disposed = false

  constructor(options: SessionManagerOptions) {
    this.options = {
      ...options,
      idleMs: Math.max(BRIDGE_SESSION_IDLE.minExplicitMs, options.idleMs ?? DEFAULT_SESSION_IDLE_MS),
      maxSessions: Math.max(BRIDGE_SESSION_CONCURRENCY.configMinSessions, options.maxSessions ?? DEFAULT_MAX_SESSIONS),
      watchdogMs: Math.max(BRIDGE_SESSION_WATCHDOG.floorMs, options.watchdogMs ?? DEFAULT_ENGINE_SILENT_MS),
      reaperMs: Math.max(BRIDGE_SESSION_TIMEOUTS.reaperFloorMs, options.reaperMs ?? BRIDGE_SESSION_TIMEOUTS.reaperDefaultMs),
    pendingMaxMs: Math.max(PENDING_MAX_FLOOR_MS, options.pendingMaxMs ?? PENDING_MAX_MS),
    }
    this.evidenceRoot = options.evidenceRoot
      ?? path.join(userHome({ ...buildEnv(options.bridge), ...(options.bridge.appsEnv ?? {}), ...(options.env ?? {}) }), 'session')
    this.reaper = setInterval(() => { void this.reap() }, this.options.reaperMs)
    // unref：reaper 不该单独撑住宿主进程（DSH 退出时 dispose 会兜底清理）。
    this.reaper.unref?.()
  }

  /** 已 spawn 的子进程数（测试断言「参数错误不 spawn」用）。 */
  spawnedCount(): number {
    return this.spawnCountRef.count
  }

  /** 当前在册会话（元数据，不含任何页面内容）。 */
  list(): SessionListRow[] {
    const now = Date.now()
    const rows: SessionListRow[] = []
    for (const s of this.sessions.values()) {
      rows.push({
        session_id: s.id,
        url: s.url,
        idle_ms: now - s.lastActivity,
        // F80：生效 TTL additive 回显（显式 0 回显 0 = 不限；缺省 = 管理器缺省）。
        idle_timeout_ms: s.idleMs ?? this.options.idleMs,
        actions: s.actions,
        requests: s.requests,
        evidence_dir: path.join(this.evidenceRoot, s.id),
      })
    }
    return rows
  }

  /** dispose 钩子：清 reaper + 关所有会话 + 杀残留子进程（幂等）。 */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.reaper !== undefined) clearInterval(this.reaper)
    this.reaper = undefined
    const ids = [...this.sessions.keys()]
    await Promise.all(ids.map(id => this.closeSession(id, 'dispose').catch(() => undefined)))
    // 最后一步（disposed 置位后仍执行）：不在册/已终态但仍挂着的子进程逐个杀树。
    // close 失败或被移出 sessions 表的引擎进程若留在这里，会带着 stdio socket 活到宿主退出。
    await this.reapLiveChildren()
  }

  /** 仍存活的引擎子进程数（测试断言 teardown 不泄漏用）。 */
  liveChildCount(): number {
    return this.children.size
  }

  /** 杀 children 里的残留：killTree 后等 exit（有界 2s），再移出集合。 */
  private async reapLiveChildren(): Promise<void> {
    const leftovers = [...this.children]
    await Promise.all(leftovers.map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
        this.children.delete(child)
        return
      }
      await killTree(child).catch(() => undefined)
      await new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const finish = (): void => {
          if (timer !== undefined) clearTimeout(timer)
          child.off('exit', finish)
          resolve()
        }
        child.once('exit', finish)
        if (child.exitCode !== null || child.signalCode !== null) { finish(); return }
        timer = setTimeout(finish, 2_000)
        timer.unref?.()
      })
      this.children.delete(child)
    }))
  }

  /**
   * 会话不可用的**唯一收尾**（open 失败与"委托驾驶把引擎带死"共用）：先出册再杀树——
   * 反过来的话，杀树期间到来的 op 还能拿到一个正在死的会话。
   */
  private async discard(state: SessionState): Promise<void> {
    this.sessions.delete(state.id)
    await this.terminate(state)
  }

  /** TTL：超过 idleMs 没活动的会话 → 先 close（能优雅就优雅）再杀树。 */
  private async reap(): Promise<void> {
    const now = Date.now()
    for (const [id, s] of this.sessions) {
      if (s.dead) { this.sessions.delete(id); continue }
      // F80：会话级 TTL —— `0` = 显式不限（reaper 跳过该会话）；undefined = 管理器缺省（逐字节不变）。
      const ttl = s.idleMs
      // 在途请求（或还没完成的 open）不算空闲：TTL 量的是"多久没有请求"，而一次长 drive
      // 发出后、回执前不刷新 lastActivity（进度行只复位看门狗）。在途期间回收会把会话从
      // 在册表摘掉，再把 close 排在它后面——回执照样返回，会话随后就没了。在途请求的活性
      // 由看门狗判（静默超阈 = 真故障并 kill），另有一条绝对上限兜住"一直在说话却永不回执"。
      if (s.pending.size > 0 || s.readyWaiter !== undefined) {
        const oldest = s.pending.size > 0 ? Math.min(...[...s.pending.values()].map((p) => p.since)) : now
        if (now - oldest > this.options.pendingMaxMs) {
          await this.onRequestStuck(s, now - oldest)
        }
        continue
      }
      if (ttl !== 0 && now - s.lastActivity > (ttl ?? this.options.idleMs)) {
        // closeSession 会把会话出册，回收原因随之丢失；留一张有界的墓碑，下一次按该 id 的
        // op 才能说清"是被 idle 回收的"而不是"不存在"（见 sessionGoneMessage）。
        this.reaped.set(id, now)
        while (this.reaped.size > REAPED_TOMBSTONES_MAX) {
          const oldest = this.reaped.keys().next().value
          if (oldest === undefined) break
          this.reaped.delete(oldest)
        }
        await this.closeSession(id, 'idle_timeout').catch(() => undefined)
      }
    }
  }

  /** 工具入口：所有 op 的唯一实现。 */
  async handle(args: SessionToolArgs): Promise<SessionToolResult> {
    const op = typeof args.op === 'string' ? args.op : ''
    if (!(BRIDGE_SESSION_OPS as readonly string[]).includes(op)) {
      throw new SessionToolError('config_error', `op must be one of ${BRIDGE_SESSION_OPS.join(' | ')} (got ${JSON.stringify(args.op)})`, {
        allowed_ops: [...BRIDGE_SESSION_OPS],
      })
    }
    // F80：idle_timeout_ms 是 open 专属参数——其他 op 传入 = config_error（不静默忽略）。
    if (op !== 'open' && args.idle_timeout_ms !== undefined) {
      throw new SessionToolError('config_error', `idle_timeout_ms is open-only; op ${JSON.stringify(op)} does not accept it`)
    }
    // 读超时已移除：`timeout_ms` 只剩 `wait_for` 的 poll window 一个消费者；其余 op 传入 = config_error。
    if (op !== 'wait_for' && args.timeout_ms !== undefined) {
      throw new SessionToolError('config_error',
        `timeout_ms is only accepted by wait_for (poll window); op ${JSON.stringify(op)} waits for a result or a real engine failure`,
        { removed_param: 'timeout_ms' })
    }
    if (op === 'list') return { ok: true, op, sessions: this.list() }
    if (op === 'open') return await this.openSession(args)
    const id = nonEmpty(args.session_id) ? args.session_id : ''
    if (id === '') {
      throw new SessionToolError('config_error', `op '${op}' needs session_id (open returns one)`, {
        sessions: this.list(),
      })
    }
    const state = this.sessions.get(id)
    if (state === undefined || state.dead) {
      // F80：idle 回收是正常行为，但「不存在」与「因空闲超时被回收」是两件事——后者要
      // 明说（否则调用方会去猜"是不是我传错 id / 会话崩了"），并给出重开方式。
      // 桥侧 reaper 回收的会话已出册（原因在墓碑里）；引擎自己报的 session_end(idle_timeout)
      // 则还留在册、带着 deadReason。
      const deadReason = state === undefined
        ? (this.reaped.has(id) ? 'idle_timeout' : undefined)
        : state.deadReason
      const reaped = deadReason === 'idle_timeout'
      throw new SessionToolError('session_not_found', sessionGoneMessage(id, deadReason), {
        sessions: this.list(),
        ...(deadReason === undefined ? {} : { last_code: deadReason }),
        ...(reaped ? { last_code: 'idle_timeout', reclaimed: true } : {}),
      })
    }
    try {
      switch (op) {
        case 'goto': return this.withDriveNext(state, await this.gotoOp(state, args))
        // 段级提醒挂在段终态之后真的会被调的五个 op 上（read/extract 只挂段级、不挂入场级：
        // 未驾驶过的取数回执不带任何提醒键，形状不变）。
        case 'observe': return this.withSegmentNext(state, this.withDriveNext(state, await this.observe(state, args)))
        case 'explore': return this.withSegmentNext(state, this.withDriveNext(state, await this.exploreOp(state, args)))
        case 'act': return this.withSegmentNext(state, this.withDriveNext(state, await this.act(state, args)))
        case 'read': return this.withSegmentNext(state, await this.read(state, args))
        case 'extract': return this.withSegmentNext(state, await this.extract(state, args))
        case 'signal': return await this.signal(state, args)
        case 'wait_for': return await this.waitFor(state, args)
        case 'snapshot': return await this.snapshot(state, args)
        case 'tab': return await this.tab(state, args)
        case 'drive': return await this.driveOp(state, args)
        case 'drive_command': return await this.driveCommandOp(state, args)
        case 'drive_status': return await this.driveStatusOp(state)
        case 'drive_close': return await this.driveCloseOp(state)
        case 'close': return await this.closeSessionOp(state)
        default:
          throw new SessionToolError('config_error', `unsupported op ${JSON.stringify(op)}`)
      }
    } catch (error) {
      // 引擎失败（ok:false 的响应）不是异常：在各自 op 里已按数据返回。这里只兜工具级错误。
      if (error instanceof SessionToolError) throw error
      throw new SessionToolError('internal_error', error instanceof Error ? error.message : String(error))
    }
  }

  /* ------------------------------------------------------------ open */

  private validateUrl(url: string): string {
    const trimmed = url.trim()
    if (!/^https?:\/\//i.test(trimmed)) {
      throw new SessionToolError('config_error', 'open needs an http(s) url (relative checkout paths are not allowed through the bridge)')
    }
    try {
      new URL(trimmed)
    } catch {
      throw new SessionToolError('config_error', `open url ${JSON.stringify(url)} is not a valid URL`)
    }
    return trimmed
  }

  private async openSession(args: SessionToolArgs): Promise<SessionToolResult> {
    if (!nonEmpty(args.url)) throw new SessionToolError('config_error', 'open needs a url')
    // P1 入场委托：goal 在 spawn 之前验形——空串/非串直接拒绝，不静默当成"没给"
    //（否则会先建会话再悄悄不驾驶，是最坏的假事实）。
    if (args.goal !== undefined && (typeof args.goal !== 'string' || args.goal.trim() === '')) {
      throw new SessionToolError('config_error', 'open.goal must be a non-empty string when present')
    }
    const url = this.validateUrl(args.url)
    // F80：open 专属 idle TTL。undefined = 管理器缺省（逐字节不变）；`0` = 不限（仅显式）；
    // 非整数或 1..999 = config_error（不静默取缺省）。没有上限帽——不受部署 sessionIdleMs
    // 的 1h 配置帽约束（那约束的是管理器缺省值，不是单会话显式值）。
    const idleTtl = args.idle_timeout_ms === undefined ? undefined : args.idle_timeout_ms
    if (args.idle_timeout_ms !== undefined
      && (typeof args.idle_timeout_ms !== 'number'
        || !Number.isInteger(args.idle_timeout_ms)
        || (args.idle_timeout_ms !== 0 && args.idle_timeout_ms < BRIDGE_SESSION_IDLE.minExplicitMs))) {
      throw new SessionToolError('config_error', `idle_timeout_ms must be 0 or an integer >= ${BRIDGE_SESSION_IDLE.minExplicitMs} (got ${JSON.stringify(args.idle_timeout_ms)})`)
    }
    const hosts: string[] = []
    if (args.hosts !== undefined) {
      if (!Array.isArray(args.hosts) || args.hosts.some(h => typeof h !== 'string' || h.trim() === '')) {
        throw new SessionToolError('config_error', 'hosts must be a list of non-empty host strings')
      }
      for (const h of args.hosts) hosts.push(h.trim())
    }
    const live = [...this.sessions.values()].filter(s => !s.dead)
    if (live.length >= this.options.maxSessions) {
      throw new SessionToolError('session_limit', `max ${this.options.maxSessions} concurrent session(s); close one first`, {
        max_sessions: this.options.maxSessions,
        sessions: this.list(),
      })
    }
    // 窗口尺寸（window）：值闭集 + 必须真有头。无头下静默忽略就是「配了没反应」——
    // 与引擎侧 session CLI 的校验同一条纪律，桥先拒（结构化 config_error），不靠子进程报错。
    if (args.window !== undefined && !(BRIDGE_WINDOW_MODES as readonly string[]).includes(args.window)) {
      throw new SessionToolError('config_error', `window must be one of ${BRIDGE_WINDOW_MODES.join(' | ')} (got ${JSON.stringify(args.window)})`)
    }
    const headed = args.headful === true || this.options.bridge.headful === true
    if (args.window !== undefined && !headed) {
      throw new SessionToolError('config_error',
        'window only applies to a headed session: pass headful:true (or enable Config.headful on this deployment)', {
          hint: 'without a visible window window would be a silent no-op, so it is rejected instead.',
        })
    }
    // P1-C3：declared-DOM 解析开关。值闭集 + 非法值结构化拒绝（与 window/on_ambiguous 同一纪律）；
    // 缺省不下发旗标（引擎缺省 = "declared"），spawn argv 与本改动前逐字节一致。
    if (args.target_resolution !== undefined
      && args.target_resolution !== 'off' && args.target_resolution !== 'declared') {
      throw new SessionToolError('config_error',
        `target_resolution must be one of off | declared (got ${JSON.stringify(args.target_resolution)})`,
        { allowed_modes: ['off', 'declared'] })
    }
    const id = newSessionId()
    const outDir = path.join(this.evidenceRoot, id)
    const recordPath = args.record === false ? null : path.join(outDir, 'actions.jsonl')
    // F80 spawn 联动（2026-11-16 评审收口）：子进程 idle 与 per-session TTL **同源**——
    // 显式 ttl 原样下发，否则 `idle_timeout_ms:0` 只是桥侧不限、子进程仍在 600s 后自杀
    // （headful 等人 >10min 照样死，F80 的动机没被解决）。规则：
    //   - 未显式（undefined）→ CLI_ORPHAN_IDLE_MS(600s)：缺省 300s 下 spawn argv 逐字节不变；
    //   - 显式 0 → 子进程 0（真·不限；桥 reaper 跳过 + 子进程 stdin EOF 退出兜底）；
    //   - 显式 >0 → min(24h, max(600s, 2×ttl))：孤儿兜底，且不再越 CLI --idle-timeout-ms 的 24h 帽
    //     （旧实现对 >12h 的 ttl 会生成 >24h argv 触发 spawn 用法错误）。
    const orphanIdleMs = idleTtl === undefined
      ? CLI_ORPHAN_IDLE_MS
      : (idleTtl === 0 ? 0 : Math.min(BRIDGE_SESSION_IDLE.orphanCapMs, Math.max(CLI_ORPHAN_IDLE_MS, BRIDGE_SESSION_IDLE.orphanFactor * idleTtl)))
    const argv = this.argvFor({
      url, outDir, recordPath, hosts,
      headful: args.headful === true,
      window: args.window ?? null,
      orphanIdleMs,
      targetResolution: args.target_resolution ?? null,
    })
    const env = {
      ...buildEnv(this.options.bridge),
      ...(this.options.bridge.appsEnv ?? {}),
      ...(this.options.env ?? {}),
    }
    const [bin, ...rest] = argv
    if (bin === undefined || bin === '') throw new SessionToolError('internal_error', 'empty spawn argv')
    fs.mkdirSync(outDir, { recursive: true })
    this.spawnCountRef.count += 1
    const child = spawn(bin, rest, {
      cwd: this.options.bridge.repoPath,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // POSIX：引擎自成进程组（组长 = 引擎 pid），killTree 按组杀才能带走浏览器孙进程。
      detached: process.platform !== 'win32',
    })
    this.children.add(child)
    trackGroup(child.pid)
    child.on('exit', () => {
      this.children.delete(child)
      untrackGroup(child.pid)
      // exit 后立刻销毁 stdio：残留 socket 会撑住宿主事件循环（bridge:test 不自行退出的根因）。
      child.stdout?.destroy()
      child.stderr?.destroy()
      child.stdin?.destroy()
    })
    child.on('error', () => { this.children.delete(child); untrackGroup(child.pid) })
    const state: SessionState = {
      id,
      child,
      stdoutBuf: '',
      stdoutDecoder: new StringDecoder('utf8'),
      stderrDecoder: new StringDecoder('utf8'),
      stderrTail: '',
      pending: new Map(),
      nextId: 1,
      queue: Promise.resolve(),
      lastActivity: Date.now(),
      // F80：显式给的会话级 TTL 才写入（缺省不出现 = 管理器缺省，reap/list 行为逐字节不变）。
      ...(idleTtl === undefined ? {} : { idleMs: idleTtl }),
      recordPath,
      url,
      actions: 0,
      requests: 0,
      extractSaves: 0,
      dead: false,
      driveStarted: false,
      lastSegmentEnded: false,
      exitPromise: Promise.resolve(),
      closing: false,
    }
    this.wire(state)
    this.sessions.set(id, state)
    this.armWatchdog(state)
    try {
      const ready = await this.waitReady(state)
      if (ready['ok'] !== true) {
        // 导航 flap 且自愈失败：CLI open 以 ok:false + 完整诊断组关闭——把诊断带进工具错误，
        // 不只留 code/reason（task-41：与 task-36 歧义透传同模式）。
        const failExtra: Record<string, unknown> = {}
        if (ready['code'] === 'navigation_flapping') {
          if (Array.isArray(ready['urls_sample'])) failExtra['urls_sample'] = (ready['urls_sample'] as unknown[]).slice(0, 5).map(String)
          if (typeof ready['navigations'] === 'number') failExtra['navigations'] = ready['navigations']
          if (typeof ready['healed'] === 'boolean') failExtra['healed'] = ready['healed']
        }
        await this.closeSession(id, 'open_failed').catch(() => undefined)
        throw new SessionToolError(
          typeof ready['code'] === 'string' ? ready['code'] : 'unreachable',
          typeof ready['reason'] === 'string' ? ready['reason'] : 'session open failed',
          failExtra,
        )
      }
      state.url = typeof ready['url'] === 'string' && ready['url'] !== '' ? ready['url'] : url
      if (typeof ready['title'] === 'string') state.title = ready['title']
      // task-41：CLI open 判定导航 flap（自愈成功）时透传诊断字段组；
      // 未判定 flap 时这些键不存在 → 响应键集与此前逐字节一致。
      const flapFields: Record<string, unknown> = ready['code'] === 'navigation_flapping'
        ? {
            code: 'navigation_flapping',
            ...(typeof ready['navigations'] === 'number' ? { navigations: ready['navigations'] } : {}),
            ...(typeof ready['window_ms'] === 'number' ? { window_ms: ready['window_ms'] } : {}),
            ...(Array.isArray(ready['urls_sample']) ? { urls_sample: (ready['urls_sample'] as unknown[]).slice(0, 5).map(String) } : {}),
            ...(typeof ready['healed'] === 'boolean' ? { healed: ready['healed'] } : {}),
            ...(typeof ready['heal_url'] === 'string' ? { heal_url: ready['heal_url'] } : {}),
            ...(typeof ready['reason'] === 'string' ? { reason: String(ready['reason']).slice(0, 200) } : {}),
            ...(typeof ready['suggestion'] === 'string' ? { suggestion: String(ready['suggestion']).slice(0, 200) } : {}),
          }
        : {}
      const opened: SessionToolResult = {
        ok: true,
        op: 'open',
        session_id: id,
        url: state.url,
        ...(state.title === undefined ? {} : { title: state.title }),
        hosts: Array.isArray(ready['hosts']) ? ready['hosts'] : hosts,
        evidence_dir: outDir,
        record: recordPath,
        // F80：回显本会话的生效 TTL（显式 0 = 不限；缺省 = 管理器缺省，逐字节不变）。
        idle_ttl_ms: state.idleMs ?? this.options.idleMs,
        ...flapFields,
      }
      // 入场委托（主驾优先的调用形状）：open{goal} 打开即起驾驶。驾驶失败不吞——会话仍活着时
      // open 仍成功（会话可用），结构化失败落在 `drive` 子块，调用方不会把"打开成功"误读成
      // "已驾驶"。同一请求里的其它 drive 参数（max_steps/final_signal/driver/policy/slots…）
      // 原样透传，不静默丢弃（否则"配了没生效"就是假事实）；op/url 等 open 专属字段 driveOp 不读。
      if (args.goal !== undefined) {
        const drive = await this.driveOp(state, { ...args, goal: args.goal.trim() }).catch((error: unknown) =>
          error instanceof SessionToolError
            ? { ok: false, op: 'drive', session_id: id, code: error.code, reason: error.message, ...error.extra }
            : {
              ok: false,
              op: 'drive',
              session_id: id,
              code: 'internal_error',
              reason: error instanceof Error ? error.message : String(error),
            })
        // open 的 `ok` 语义是"会话可用"：委托驾驶把引擎带死了（看门狗判死 / 子进程退出 /
        // session_end）就没有可用会话，不能再报成功——否则调用方拿着一个死 session_id 继续走。
        // 收尾与普通 open 失败同一条路（出册 + 杀残留进程组）。
        if (state.dead) {
          await this.discard(state)
          const code = typeof drive['code'] === 'string' ? drive['code'] : (state.deadReason ?? 'child_exited')
          return {
            ...opened,
            ok: false,
            code,
            reason: `the session opened, but the delegated drive ended the engine process (${code}); `
              + 'the session is not usable — open a new one',
            session_alive: false,
            drive,
          }
        }
        return { ...opened, drive }
      }
      return { ...opened, advisory: headed ? DRIVE_NEXT : `${DRIVE_NEXT} ${HEADLESS_LIMITED_NEXT}` }
    } catch (error) {
      await this.discard(state)
      if (error instanceof SessionToolError) throw error
      throw new SessionToolError('child_exited', error instanceof Error ? error.message : String(error), {
        stderr_tail: this.tail(state),
      })
    }
  }

  /* ------------------------------------------------------------ goto */

  /**
   * goto：受控导航——引擎侧与 open **同一条实现**（hosts 信封前置检查、goto(domcontentloaded)、
   * unreachable/config_error 结构化分类、落地后 302 跨主机拒绝；flap 监听与有界自愈同 open
   * 路径）。桥只做形状校验 + 透传，并维护 state.url/title（tab list/会话清单显示当前页）。
   * 成功响应与 open 同形（url/title/hosts）；flap 自愈成功 = additive 诊断字段组（与 open
   * 的 flapFields 同一组键）；自愈失败 = 引擎 ok:false → engineFailure 原样投影。
   */
  private async gotoOp(state: SessionState, args: SessionToolArgs): Promise<SessionToolResult> {
    if (!nonEmpty(args.url)) throw new SessionToolError('config_error', 'goto needs a url')
    const url = this.validateUrl(args.url)
    const response = await this.request(state, { type: BRIDGE_OP_ENGINE_TYPE.goto, url })
    if (response['ok'] !== true) return this.engineFailure(response, 'goto')
    if (typeof response['url'] === 'string' && response['url'] !== '') state.url = response['url']
    if (typeof response['title'] === 'string' && response['title'] !== '') state.title = response['title']
    return {
      ok: true,
      op: 'goto',
      session_id: state.id,
      url: response['url'],
      ...(typeof response['title'] === 'string' ? { title: response['title'] } : {}),
      ...(Array.isArray(response['hosts']) ? { hosts: response['hosts'] } : {}),
      // flap 自愈成功的诊断组（未判 flap 时键不存在 → 响应与普通导航一致）。
      ...(response['code'] === 'navigation_flapping' ? {
        code: 'navigation_flapping',
        ...(typeof response['navigations'] === 'number' ? { navigations: response['navigations'] } : {}),
        ...(typeof response['window_ms'] === 'number' ? { window_ms: response['window_ms'] } : {}),
        ...(Array.isArray(response['urls_sample']) ? { urls_sample: (response['urls_sample'] as unknown[]).slice(0, 5).map(String) } : {}),
        ...(response['healed'] === true ? { healed: true } : {}),
        ...(typeof response['heal_url'] === 'string' ? { heal_url: response['heal_url'] } : {}),
        ...(typeof response['reason'] === 'string' ? { reason: String(response['reason']).slice(0, 200) } : {}),
        ...(typeof response['suggestion'] === 'string' ? { suggestion: String(response['suggestion']).slice(0, 200) } : {}),
      } : {}),
    }
  }

  private argvFor(spec: { url: string; outDir: string; recordPath: string | null; hosts: string[]; headful: boolean; window: BridgeWindowMode | null; orphanIdleMs?: number; targetResolution?: 'off' | 'declared' | null }): string[] {
    if (this.options.spawnArgv !== undefined) return this.options.spawnArgv(spec)
    // F80：CLI 侧孤儿兜底只兜"桥进程整个没了"的会话（双层 idle）——openSession 已按
    // max(600s, 2×ttl) 算好传入；spec 没带（旧测试缝/直接调用）= 既有 600s 逐字节不变。
    const orphanIdleMs = spec.orphanIdleMs === undefined ? CLI_ORPHAN_IDLE_MS : spec.orphanIdleMs
    const args = ['session', '--url', spec.url, '--out', spec.outDir, '--idle-timeout-ms', String(orphanIdleMs)]
    for (const h of spec.hosts) args.push('--host', h)
    // headful 透传（task-37 后续修复）：工具参数 headful:true 时让引擎起可见窗口；
    // 缺省 false 不加旗标（产物/行为与此前逐字节一致）。
    if (spec.headful) args.push('--headful')
    // 有头窗口尺寸（--window）：bridge 已在 openSession 拒绝无头组合，这里只透传。
    if (spec.window !== null) args.push('--window', spec.window)
    // declared-DOM 解析（P1-C3）：只在显式声明时透传——引擎缺省已是 "declared"，
    // 不传旗标与本改动前 spawn argv 逐字节一致。
    if (spec.targetResolution !== undefined && spec.targetResolution !== null) {
      args.push('--target-resolution', spec.targetResolution)
    }
    if (spec.recordPath !== null) {
      fs.mkdirSync(path.dirname(spec.recordPath), { recursive: true })
      args.push('--record', spec.recordPath)
    }
    return cliArgs(this.options.bridge, args)
  }

  /* ------------------------------------------------------------ 子进程 I/O */

  private wire(state: SessionState): void {
    const child = state.child
    child.stdout?.on('data', (chunk: Buffer) => {
      const text = state.stdoutDecoder.write(chunk)
      state.stdoutBuf += text
      let idx = state.stdoutBuf.indexOf('\n')
      while (idx >= 0) {
        const line = state.stdoutBuf.slice(0, idx).trim()
        state.stdoutBuf = state.stdoutBuf.slice(idx + 1)
        if (line !== '') this.onLine(state, line)
        idx = state.stdoutBuf.indexOf('\n')
      }
      if (state.stdoutBuf.length > 4 * 1024 * 1024) state.stdoutBuf = '' // 防无换行的病态输出
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = state.stderrDecoder.write(chunk)
      state.stderrTail = (state.stderrTail + text).slice(-STDERR_TAIL_BYTES * 2)
    })
    state.exitPromise = new Promise<void>((resolve) => {
      child.on('exit', () => {
        state.dead = true
        state.deadReason = state.deadReason ?? 'child_exited'
        this.rejectAll(state, new SessionToolError('child_exited', 'engine session process exited', {
          stderr_tail: this.tail(state),
        }))
        state.readyWaiter?.reject(new SessionToolError('child_exited', 'engine session process exited before open completed', {
          stderr_tail: this.tail(state),
        }))
        state.readyWaiter = undefined
        resolve()
      })
    })
    child.on('error', (error) => {
      state.dead = true
      state.deadReason = 'child_exited'
      const err = new SessionToolError('child_exited', `cannot spawn/watch the engine session: ${error.message}`)
      this.rejectAll(state, err)
      state.readyWaiter?.reject(err)
      state.readyWaiter = undefined
    })
    child.stdin?.on('error', () => { /* 写失败由 exit/超时路径统一结算 */ })
  }

  private onLine(state: SessionState, line: string): void {
    // 任意一行（含进度行/不可解析行）都证明引擎还活着：先复位看门狗，再解析。
    this.armWatchdog(state)
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return // 非协议行（理论上没有；stderr 才是日志面）——忽略，不猜
    }
    if (!isObj(parsed)) return
    if (parsed['type'] === 'session_end') {
      const code = typeof parsed['code'] === 'string' ? parsed['code'] : 'child_exited'
      const reason = typeof parsed['reason'] === 'string' ? parsed['reason'] : 'session ended'
      state.dead = true
      state.deadReason = code
      const err = new SessionToolError('child_exited', `${code}: ${reason}`, {
        engine_code: code,
        stderr_tail: this.tail(state),
      })
      this.rejectAll(state, err)
      state.readyWaiter?.reject(err)
      state.readyWaiter = undefined
      return
    }
    const id = parsed['id']
    if (typeof id === 'number') {
      const pending = state.pending.get(id)
      if (pending === undefined) return // 迟到响应（理论上不会：只有 kill 之后才没有 pending）
      state.pending.delete(id)
      state.lastActivity = Date.now()
      pending.resolve(parsed)
      return
    }
    // id null = 自动 open 的响应（或极端情况下的 unsolicited 行）。
    if (state.readyWaiter !== undefined) {
      const waiter = state.readyWaiter
      state.readyWaiter = undefined
      waiter.resolve(parsed)
      return
    }
    if (state.readyLine === undefined && parsed['type'] === 'open') {
      state.readyLine = parsed
    }
  }

  private waitReady(state: SessionState): Promise<Record<string, unknown>> {
    if (state.readyLine !== undefined) {
      const line = state.readyLine
      state.readyLine = undefined
      return Promise.resolve(line)
    }
    // 不再有独立读超时：等待由看门狗兜底（引擎静默 = 真故障），或 exit/session_end 结算。
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      state.readyWaiter = { resolve, reject }
    })
  }

  /**
   * 复位看门狗：每来一行都重新计时。到期 = 引擎不再说话（真故障）：
   * 落 `<evidence_dir>/session-stalled.json` → 杀进程树 → 在途请求全部回 `engine_unresponsive`。
   * 它**不产生 `stop_code`**：预算只由回执表达（`stop_code:"budget_exceeded"`），静默永远不是预算。
   */
  private armWatchdog(state: SessionState): void {
    if (state.watchdog !== undefined) clearTimeout(state.watchdog)
    if (state.dead || this.disposed) return
    state.watchdog = setTimeout(() => { void this.onEngineSilent(state) }, this.options.watchdogMs)
    state.watchdog.unref?.()
  }

  /**
   * 在途请求超绝对上限：引擎还在说话（进度行喂着看门狗）却始终不回这一条。
   * 与静默判死同一收口（证据 → 杀树 → 在途请求回 `engine_unresponsive`），只是原因不同。
   */
  private async onRequestStuck(state: SessionState, waitedMs: number): Promise<void> {
    if (state.dead) return
    state.dead = true
    state.deadReason = 'engine_unresponsive'
    const evidence = path.join(this.evidenceRoot, state.id, 'session-stuck.json')
    try {
      fs.mkdirSync(path.dirname(evidence), { recursive: true })
      fs.writeFileSync(evidence, JSON.stringify({
        session_id: state.id, url: state.url, waited_ms: waitedMs,
        pending_requests: state.pending.size, stderr_tail: this.tail(state),
        at: new Date().toISOString(),
      }, null, 2), 'utf8')
    } catch { /* 证据落盘失败不掩埋故障本身 */ }
    this.rejectAll(state, new SessionToolError(
      'engine_unresponsive',
      `a request waited ${waitedMs}ms without a reply while the engine kept the line open — the session was terminated`,
      {
        waited_ms: waitedMs, session_alive: false, evidence, stderr_tail: this.tail(state),
        next: [
          'the engine answered other traffic but never this request — open a new session',
          'read the session evidence directory for the partial pilot trace',
        ],
      },
    ))
    state.readyWaiter?.reject(new SessionToolError('engine_unresponsive', 'the session was terminated while opening'))
    state.readyWaiter = undefined
    await this.terminate(state).catch(() => undefined)
  }

  private async onEngineSilent(state: SessionState): Promise<void> {
    if (state.dead) return
    state.dead = true
    state.deadReason = 'engine_unresponsive'
    const silentMs = this.options.watchdogMs
    const evidence = path.join(this.evidenceRoot, state.id, 'session-stalled.json')
    try {
      fs.mkdirSync(path.dirname(evidence), { recursive: true })
      fs.writeFileSync(evidence, JSON.stringify({
        session_id: state.id, url: state.url, silent_ms: silentMs,
        pending_requests: state.pending.size, stderr_tail: this.tail(state),
        at: new Date().toISOString(),
      }, null, 2), 'utf8')
    } catch { /* 证据落盘失败不掩埋故障本身 */ }
    const err = new SessionToolError(
      'engine_unresponsive',
      `the engine emitted no protocol line for ${silentMs}ms and was terminated`,
      {
        silent_ms: silentMs, session_alive: false, evidence, stderr_tail: this.tail(state),
        next: [
          'the engine stopped responding and was killed — open a new session',
          'read the session evidence directory for the partial pilot trace',
        ],
      },
    )
    this.rejectAll(state, err)
    state.readyWaiter?.reject(err)
    state.readyWaiter = undefined
    await this.terminate(state).catch(() => undefined)
  }

  private rejectAll(state: SessionState, error: Error): void {
    for (const [, pending] of state.pending) {
      pending.reject(error)
    }
    state.pending.clear()
  }

  private tail(state: SessionState): string {
    return clip(state.stderrTail.trim(), STDERR_TAIL_BYTES)
  }

  /* ------------------------------------------------------------ 请求（串行化 + 配对 + 超时） */

  private request(
    state: SessionState,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const run = async (): Promise<Record<string, unknown>> => {
      if (state.dead) {
        throw new SessionToolError('child_exited', 'engine session is no longer alive', { stderr_tail: this.tail(state) })
      }
      const id = state.nextId
      state.nextId += 1
      state.requests += 1
      state.lastActivity = Date.now()
      const line = JSON.stringify({ id, ...body })
      // 没有读超时：一次 op 一直等到引擎给出事实；引擎长时间不发任何行由看门狗判死。
      this.armWatchdog(state)
      const result = new Promise<Record<string, unknown>>((resolve, reject) => {
        state.pending.set(id, { resolve, reject, since: Date.now() })
      })
      state.child.stdin?.write(`${line}\n`)
      const response = await result
      if (body['type'] === BRIDGE_OP_ENGINE_TYPE.act) state.actions += 1
      return response
    }
    const queued = state.queue.then(run, run)
    // 队列本身吞掉失败，避免一次失败卡死后续请求（错误仍通过返回值抛给调用方）。
    state.queue = queued.catch(() => undefined)
    return queued
  }

  /* ------------------------------------------------------------ 各 op */

  /**
   * 入场级提醒的唯一注入点：只在会话尚未 `drive` 过、且本次 op **成功**时追加一行
   * `advisory`。失败回执已有自己的诊断行，不叠提醒；drive 回执本身不经过这里。
   */
  private withDriveNext(state: SessionState, result: SessionToolResult): SessionToolResult {
    if (state.driveStarted || result['ok'] !== true) return result
    return { ...result, advisory: DRIVE_NEXT }
  }

  /**
   * 段级提醒的唯一注入点：上一段结束后的手工 op（`observe`/`explore`/`act`/`read`/`extract`）
   * 成功回执各带一行，指向下一段的唯一入口。失败回执已有自己的诊断行，不叠提醒；`drive`
   * 家族自身不经过这里（它们的段终态回执由渲染面交代段账与下一段）。
   */
  private withSegmentNext(state: SessionState, result: SessionToolResult): SessionToolResult {
    if (!state.lastSegmentEnded || result['ok'] !== true) return result
    return { ...result, advisory: SEGMENT_NEXT }
  }

  private async observe(state: SessionState, args: SessionToolArgs): Promise<SessionToolResult> {
    // P1-B：展示形态只影响桥的输出（rows 缺省 = 逐字节不变；tree 追加一份可读视图）。
    const format = args.format ?? 'rows'
    if (format !== 'rows' && format !== 'tree') {
      throw new SessionToolError('config_error',
        `observe format must be one of rows | tree (got ${JSON.stringify(args.format)})`,
        { allowed_formats: ['rows', 'tree'] })
    }
    // 元素行投影走共享合同（element-view.ts）：与 …_inspect 同形同义（hint_candidates /
    // why_not_admitted / 同一 cap 表）。这里只决定行数钳制与信封字段，不手写字段裁剪。
    const max = clampElementMax(args.max, ELEMENT_DEFAULT_MAX)
    const response = await this.request(state, {
      type: BRIDGE_OP_ENGINE_TYPE.observe,
      max,
      ...(args.selector === undefined ? {} : { selector: args.selector }),
      ...(args.include_hidden === undefined ? {} : { includeHidden: args.include_hidden }),
      // B 批：结构证据 opt-in 只在显式给值时才进请求体（缺省由引擎给 false）。
      ...(args.include_structure === undefined ? {} : { includeStructure: args.include_structure }),
    })
    if (response['ok'] !== true) return this.engineFailure(response, 'observe')
    const { elements, truncated } = projectElementViews(response['elements'], max)
    const counts = isObj(response['counts']) ? response['counts'] : undefined
    const readiness = this.readinessEvidence(response['readiness'])
    const environment = this.environmentEvidence(response['environment'])
    const attention = this.attentionEvidence(response['attention'])
    const result: SessionToolResult = {
      ok: true,
      op: 'observe',
      session_id: state.id,
      url: response['url'],
      ...(typeof response['title'] === 'string' ? { title: response['title'] } : {}),
      ...(Array.isArray(response['frames']) ? { frames: response['frames'] } : {}),
      ...(counts !== undefined ? { counts } : {}),
      truncated,
      elements,
      ...(Array.isArray(response['frame_counts']) ? { frame_counts: response['frame_counts'] } : {}),
      // AX 证据块（引擎缺省附带，与 inspect 同口径）：原样透传——桥不发明、不重算；
      // 缺键 = 该响应没给（dry/replay 合成形状或旧引擎）。
      ...(isObj(response['ax']) ? { ax: response['ax'] } : {}),
      // 就绪判档 / 内建读数 / 帧级传输失败：引擎给了才有（池非空、全原生、无帧失败 = 三个键都不出现，
      // 形状与之前逐字节一致）。
      ...(readiness === undefined ? {} : { readiness }),
      ...(environment === undefined ? {} : { environment }),
      ...(attention === undefined ? {} : { attention }),
    }
    // P1-B：缺省（不传 / "rows"）不加任何键——响应形状与之前逐字节一致。
    if (format !== 'tree') return result
    const tree = observeTreeText(result)
    return {
      ...result,
      format: 'tree',
      tree: tree.text,
      tree_chars: tree.chars,
      tree_bytes: tree.bytes,
      ...(tree.truncated ? { tree_truncated: true } : {}),
    }
  }

  /**
   * `explore`：只读结构测量（页面结构未知时的第一步）。
   *
   * 桥只做两件事：把可选的 goal 原样传下去、把引擎的证据块有界投影上来。不重新抽池、不重算
   * 建议、不置 `driveStarted`（所以它会像 observe 一样带 `next:` 提醒）、不产生交接/consult。
   * 失败走既有 `engineFailure`（host_not_allowed / unreachable / config_error 都是引擎码）。
   */
  private async exploreOp(state: SessionState, args: SessionToolArgs): Promise<SessionToolResult> {
    if (args.goal !== undefined && (typeof args.goal !== 'string' || args.goal.trim() === '')) {
      throw new SessionToolError('config_error', 'explore.goal must be a non-empty string when present')
    }
    // 只读测量只有一个可选输入：其余参数在**引擎之前**拒绝（与引擎 `exploreProblem` 同一口径，
    // 两面都拒绝而不是桥静默忽略——静默忽略会把"我传了 max"变成一个假事实）。
    for (const key of Object.keys(args)) {
      if (key === 'op' || key === 'session_id' || key === 'goal') continue
      if ((args as Record<string, unknown>)[key] === undefined) continue
      throw new SessionToolError('config_error', `explore takes only an optional goal (got ${JSON.stringify(key)})`)
    }
    const response = await this.request(state, {
      type: BRIDGE_OP_ENGINE_TYPE.explore,
      ...(nonEmpty(args.goal) ? { goal: args.goal } : {}),
    })
    if (response['ok'] !== true) return this.engineFailure(response, 'explore')
    if (typeof response['url'] === 'string' && response['url'] !== '') state.url = response['url']
    return {
      ok: true,
      op: 'explore',
      session_id: state.id,
      ...(this.exploreEvidence(response) ?? {}),
    }
  }

  private async act(state: SessionState, args: SessionToolArgs): Promise<SessionToolResult> {
    const actOp = typeof args.act_op === 'string' ? args.act_op : ''
    if (!(BRIDGE_ACT_OPS as readonly string[]).includes(actOp)) {
      throw new SessionToolError('config_error', `act needs act_op one of ${BRIDGE_ACT_OPS.join(' | ')} (got ${JSON.stringify(args.act_op)})`, {
        allowed_act_ops: [...BRIDGE_ACT_OPS],
      })
    }
    if (!nonEmpty(args.target) && actOp !== 'scroll') {
      throw new SessionToolError('config_error', `act op '${actOp}' needs a non-empty target (hint string)`)
    }
    if ((actOp === 'fill' || actOp === 'select' || actOp === 'set_range') && args.value === undefined) {
      throw new SessionToolError('config_error', `act op '${actOp}' needs a value parameter (the tool never invents values)`)
    }
    // P1-D-1：`selector` 在 act 面是 **CSS 查询面**，不是 hint。它只对 `scroll` 有意义
    // （= 要滚的那个容器，与 `rows` 同一条路径）；其余 op 收到它 = 调用方把 CSS 当目标了，
    // 必须说出来——静默忽略会让"我指定了目标"变成一个假事实。
    if (args.selector !== undefined && actOp !== 'scroll') {
      throw new SessionToolError('config_error',
        `act op '${actOp}' does not take selector: selector is the CSS query surface, not a target hint — `
        + `use target ("#id" / "tag[attr~substr]" / role word / bare token) for ${actOp}; `
        + 'selector is only meaningful with act_op:"scroll" (the container to scroll)',
        { allowed_act_ops_with_selector: ['scroll'] })
    }
    const body: Record<string, unknown> = { type: BRIDGE_OP_ENGINE_TYPE.act, op: actOp, target: args.target ?? '' }
    // A2：歧义策略只在显式给值时进请求体（缺省由引擎给 fail）；引擎/CLI 仍是唯一的语义面，
    // 桥只做形状校验 + 透传。
    if (args.on_ambiguous !== undefined) {
      const mode: unknown = args.on_ambiguous
      if (!(BRIDGE_AMBIGUITY_MODES as readonly unknown[]).includes(mode)) {
        throw new SessionToolError('config_error', `on_ambiguous must be one of ${BRIDGE_AMBIGUITY_MODES.join(' | ')} (got ${JSON.stringify(args.on_ambiguous)})`, {
          allowed_modes: [...BRIDGE_AMBIGUITY_MODES],
        })
      }
      body['onAmbiguous'] = mode
    }
    if (args.value !== undefined) body['value'] = args.value
    if (args.to !== undefined) body['to'] = args.to
    if (args.by !== undefined) body['by'] = args.by
    // P1-D-1：容器寻址的 CSS 面（引擎里与 `rows` 同一条路径、同一组几何证据）。不放进请求体
    // 的话，引擎只能按合成目标走 `scrollDocument` 的"溢出最大元素"兜底——同一个 `by` 在每次
    // 都被重渲染的页面（懒加载/地图面板）上会滚到不同容器，delta 与 scrollTop 对不上。
    if (args.selector !== undefined) body['selector'] = args.selector
    // B1：失败截图 opt-in（缺省不传 = 会话不碰截图；只在动作失败时落盘）。
    if (args.screenshot === true) body['screenshot'] = true
    // F72：解析落空 + 页面未静默时的有界重扫 opt-in（true 才透传；缺省不传 = 引擎关）。
    if (args.rehydrate_rescan !== undefined) {
      if (args.rehydrate_rescan !== true) {
        throw new SessionToolError('config_error', `rehydrate_rescan must be true when present (got ${JSON.stringify(args.rehydrate_rescan)})`)
      }
      body['rehydrateRescan'] = true
    }
    // 后置回读 opt-in（缺省不传 = 引擎缺省 false）。形状先校验：既非 boolean 也非合法对象
    // 在**发出动作前**拒绝，绝不让"先点再报错"发生。对象内部的子形状/闭集由引擎在动作前
    // 校验（桥只透传，不复制求值语义）。
    const post: unknown = args.post
    if (post !== undefined) {
      if (typeof post !== 'boolean' && !isObj(post)) {
        throw new SessionToolError('config_error', `post must be a boolean or an object {read?, extract?} (got ${JSON.stringify(post)})`)
      }
      body['post'] = post
    }
    const response = await this.request(state, body)
    const base = { op: 'act', session_id: state.id, act_op: actOp, target: args.target ?? null }
    // task-36：歧义诊断**原样透传**（引擎有这些键才出现）——交互试错第一诉求是"为什么点错/
    // 是不是多个候选"，而 CLI 会话面已经用 B1 旁路算好了；bridge 只做有界映射，不重算、不猜。
    // 语义纪律：ambiguous 是**诊断事实**不是错误（ok:true 也回显）；缺键 = 精确形状，响应不变。
    const ambiguity = this.ambiguityDiagnostics(response)
    // B2：滚动证据（moved/delta/scroll）同样只透传、不重算——引擎给什么就回什么（成功/失败
    // 同一口径：not_scrollable 也带 moved:false 与当时的容器几何）。
    const scroll = this.scrollDiagnostics(response)
    // A3：set_range 证据（applied/accurate/strategy/requested/target_value…）只透传、不重算——
    // 越界/不可设置的 ok:false 由 engineFailure 的 code/reason 承担，绝不补成成功事实。
    // 只对 set_range 启用：其余 act op 的响应键集逐字节不变（不因引擎未来多字段而漂移）。
    const range = actOp === 'set_range' ? this.rangeDiagnostics(response) : {}
    // 传输/就绪证据（引擎给了才有：健康动作三个键都不出现，成功/失败形状与之前逐字节一致）。
    const readiness = this.readinessEvidence(response['readiness'])
    const environment = this.environmentEvidence(response['environment'])
    const attention = this.attentionEvidence(response['attention'])
    const evidence = {
      ...(readiness === undefined ? {} : { readiness }),
      ...(environment === undefined ? {} : { environment }),
      ...(attention === undefined ? {} : { attention }),
    }
    if (response['ok'] !== true) {
      // B1：被遮挡/超时失败现场 + opt-in 失败截图路径（只在引擎给了才出现；不内联图片）。
      const actionability = this.actionabilityEvidence(response['actionability'])
      return {
        ...this.engineFailure(response, 'act'),
        ...ambiguity,
        ...scroll,
        ...range,
        ...evidence,
        // 超时对账（引擎给才有）：`execution_state:"unknown"` = 点击可能已派发但无法证实——
        // 调用方不得据此重试破坏性动作。桥只透传这一个闭集值，不重算、不改 ok。
        ...(response['execution_state'] === 'unknown' ? { execution_state: 'unknown' as const } : {}),
        ...(actionability === undefined ? {} : { actionability }),
        ...(typeof response['screenshot_file'] === 'string' ? { screenshot_file: response['screenshot_file'] } : {}),
        ...base,
      }
    }
    // 后置回读块（引擎给才有）：缺省 post 时只逐键复制旧四键，形状与旧值逐字节不变；
    // post:true 才对新键（settled/region_text/admitted）与 title 做桥面有界化。
    const after = this.afterEvidence(response['after'], post === true)
    return {
      ok: true,
      ...base,
      executed: response['executed'] === true,
      // F72：解析通道证据透传（引擎给才有：#id 直查兜底 / rehydrate 重扫命中）。
      ...(typeof response['resolved_via'] === 'string' ? { resolved_via: response['resolved_via'] } : {}),
      ref: response['ref'] ?? null,
      how: response['how'] ?? null,
      changed: response['changed'] === true,
      url: response['url'] ?? state.url,
      ...scroll,
      ...range,
      ...evidence,
      ...(after === undefined ? {} : { after }),
      ...ambiguity,
    }
  }

  /**
   * `after` 块的**有界透传**（白名单与 cap 的唯一出处 = `SESSION_EVIDENCE_CAP_TABLE.after`
   * 的生成物）。
   *
   * 缺键不补：引擎没给 = 桥不发明；`post` 缺省时 title 与旧值逐字节一致（cap 只服务
   * post:true 的新形状，不改旧回执）；`admitted` 的 hint 是可照抄的候选，`ref` 永不作动作地址；
   * 对象 `post` 的 `after.read` / `after.extract` 走各自的 cap 复制（不重算、不补键）。
   */
  private afterEvidence(raw: unknown, post: boolean): Record<string, unknown> | undefined {
    if (!isObj(raw)) return undefined
    const out: Record<string, unknown> = {}
    if (typeof raw['url'] === 'string') out['url'] = raw['url']
    if (isObj(raw['counts'])) out['counts'] = raw['counts']
    if (typeof raw['truncated'] === 'boolean') out['truncated'] = raw['truncated']
    if (typeof raw['title'] === 'string') {
      out['title'] = post ? clip(raw['title'], BRIDGE_EVIDENCE_AFTER_CAPS.titleMaxChars) : raw['title']
    }
    const settled = raw['settled']
    if (post && isObj(settled) && typeof settled['settled'] === 'boolean') {
      const waited = Number(settled['waited_ms'])
      const mutations = Number(settled['mutations'])
      if (Number.isFinite(waited) && Number.isFinite(mutations)) {
        out['settled'] = {
          settled: settled['settled'],
          waited_ms: Math.max(0, Math.round(waited)),
          mutations: Math.max(0, Math.round(mutations)),
        }
      }
    }
    if (post && typeof raw['region_text'] === 'string') {
      out['region_text'] = clip(raw['region_text'], BRIDGE_EVIDENCE_AFTER_CAPS.regionTextMaxChars)
    }
    if (post && Array.isArray(raw['admitted'])) {
      const rows: Array<Record<string, unknown>> = []
      for (const entry of raw['admitted']) {
        if (rows.length >= BRIDGE_EVIDENCE_AFTER_CAPS.admittedMaxItems) break
        if (!isObj(entry) || typeof entry['label'] !== 'string' || typeof entry['hint'] !== 'string') continue
        rows.push({
          label: clip(entry['label'], BRIDGE_EVIDENCE_AFTER_CAPS.admittedLabelMaxChars),
          hint: clip(entry['hint'], BRIDGE_EVIDENCE_AFTER_CAPS.admittedHintMaxChars),
        })
      }
      if (rows.length > 0) out['admitted'] = rows
    }
    if (isObj(raw['read'])) {
      const read = this.postReadEvidence(raw['read'])
      if (read !== undefined) out['read'] = read
    }
    if (isObj(raw['extract'])) {
      const extract = this.postExtractEvidence(raw['extract'])
      if (extract !== undefined) out['extract'] = extract
    }
    return out
  }

  /**
   * `after.read` 的有界复制（`SESSION_EVIDENCE_CAP_TABLE.after` 的 cap 生成物为唯一出处）：
   * `value` ≤ `readValueMaxChars`（超限带 `value_truncated:true`），selector/attr/code/reason
   * 同表有界；非字符串标量只做有限性/取整。不重算、不补键（引擎没给 = 桥不发明）。
   */
  private postReadEvidence(raw: Record<string, unknown>): Record<string, unknown> | undefined {
    const out: Record<string, unknown> = {}
    if (typeof raw['ok'] === 'boolean') out['ok'] = raw['ok']
    if (typeof raw['code'] === 'string') out['code'] = clip(raw['code'], BRIDGE_EVIDENCE_AFTER_CAPS.postCodeMaxChars)
    if (typeof raw['reason'] === 'string') out['reason'] = clip(raw['reason'], BRIDGE_EVIDENCE_AFTER_CAPS.postReasonMaxChars)
    if (typeof raw['what'] === 'string' && (BRIDGE_READ_WHATS as readonly string[]).includes(raw['what'])) out['what'] = raw['what']
    if (typeof raw['selector'] === 'string') out['selector'] = clip(raw['selector'], BRIDGE_EVIDENCE_AFTER_CAPS.readSelectorMaxChars)
    if (typeof raw['attr'] === 'string') out['attr'] = clip(raw['attr'], BRIDGE_EVIDENCE_AFTER_CAPS.readAttrMaxChars)
    const value = raw['value']
    if (typeof value === 'string') {
      out['value'] = clip(value, BRIDGE_EVIDENCE_AFTER_CAPS.readValueMaxChars)
      if (value.length > BRIDGE_EVIDENCE_AFTER_CAPS.readValueMaxChars || raw['value_truncated'] === true) out['value_truncated'] = true
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out['value'] = value
    } else if (typeof value === 'boolean' || value === null) {
      out['value'] = value
    }
    if (typeof raw['matched_count'] === 'number' && Number.isFinite(raw['matched_count'])) {
      out['matched_count'] = Math.max(0, Math.round(raw['matched_count']))
    }
    if (raw['matched_zero'] === true) out['matched_zero'] = true
    return Object.keys(out).length > 0 ? out : undefined
  }

  /**
   * `after.extract` 的有界复制（cap 唯一出处 = `SESSION_EVIDENCE_CAP_TABLE.after` 生成物）：
   * 行数 ≤ `extractMaxRows`、每格 ≤ `extractCellMaxChars`、rows 整块 ≤ `extractMaxChars`；
   * 发生在桥面的裁剪以 `rows_truncated` / `cells_truncated` 如实标出，引擎事实（count/
   * capped/max_items/blank_rows/settled…/offset/total/has_more）原样复制、不重算。
   */
  private postExtractEvidence(raw: Record<string, unknown>): Record<string, unknown> | undefined {
    const out: Record<string, unknown> = {}
    if (typeof raw['ok'] === 'boolean') out['ok'] = raw['ok']
    if (typeof raw['code'] === 'string') out['code'] = clip(raw['code'], BRIDGE_EVIDENCE_AFTER_CAPS.postCodeMaxChars)
    if (typeof raw['reason'] === 'string') out['reason'] = clip(raw['reason'], BRIDGE_EVIDENCE_AFTER_CAPS.postReasonMaxChars)
    if (typeof raw['error'] === 'string') out['error'] = clip(raw['error'], BRIDGE_EVIDENCE_AFTER_CAPS.postCodeMaxChars)
    let rowsTruncated = raw['rows_truncated'] === true
    let cellsTruncated = raw['cells_truncated'] === true
    if (Array.isArray(raw['rows'])) {
      const rows: Array<Record<string, unknown>> = []
      let used = 0
      for (const entry of raw['rows']) {
        if (rows.length >= BRIDGE_EVIDENCE_AFTER_CAPS.extractMaxRows) { rowsTruncated = true; break }
        if (!isObj(entry)) continue
        const row: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(entry)) {
          if (typeof value === 'string') {
            const clipped = clip(value, BRIDGE_EVIDENCE_AFTER_CAPS.extractCellMaxChars)
            if (clipped.length !== value.length) cellsTruncated = true
            row[key] = clipped
          } else if (typeof value === 'number' && Number.isFinite(value)) {
            row[key] = value
          } else if (typeof value === 'boolean' || value === null) {
            row[key] = value
          }
        }
        const size = JSON.stringify(row).length + 2
        if (used + size > BRIDGE_EVIDENCE_AFTER_CAPS.extractMaxChars - 2) { rowsTruncated = true; break }
        rows.push(row)
        used += size
      }
      out['rows'] = rows
    }
    if (typeof raw['count'] === 'number' && Number.isFinite(raw['count'])) out['count'] = Math.max(0, Math.round(raw['count']))
    if (typeof raw['capped'] === 'boolean') out['capped'] = raw['capped']
    if (typeof raw['max_items'] === 'number' && Number.isFinite(raw['max_items'])) out['max_items'] = Math.max(1, Math.round(raw['max_items']))
    if (typeof raw['blank_rows'] === 'number' && Number.isFinite(raw['blank_rows'])) out['blank_rows'] = Math.max(0, Math.round(raw['blank_rows']))
    if (typeof raw['settled'] === 'boolean') out['settled'] = raw['settled']
    if (typeof raw['settle_reason'] === 'string') out['settle_reason'] = clip(raw['settle_reason'], BRIDGE_EVIDENCE_AFTER_CAPS.postCodeMaxChars)
    if (typeof raw['scroll_settled'] === 'boolean') out['scroll_settled'] = raw['scroll_settled']
    if (typeof raw['offset'] === 'number' && Number.isFinite(raw['offset'])) out['offset'] = Math.max(0, Math.round(raw['offset']))
    if (typeof raw['total'] === 'number' && Number.isFinite(raw['total'])) out['total'] = Math.max(0, Math.round(raw['total']))
    if (typeof raw['has_more'] === 'boolean') out['has_more'] = raw['has_more']
    if (rowsTruncated) out['rows_truncated'] = true
    if (cellsTruncated) out['cells_truncated'] = true
    return Object.keys(out).length > 0 ? out : undefined
  }

  /**
   * B2：act 滚动证据的有界透传（引擎响应里有才有；不重算 moved/delta、不补字段）。
   *
   * 来源：`mw.scrollIntoView` / `mw.scrollContainer` / `mw.scrollDocument` 的**实测**读数——
   * `moved` 是容器 scrollTop 前后差非零，`delta` 是差值，`scroll` 是容器三件套（三个都在
   * 才算数）。像素值取整并夹到非负（DOM scrollTop/scrollHeight/clientHeight 的取值面），
   * 只是有界化，不改变事实。
   */
  private scrollDiagnostics(response: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    if (typeof response['moved'] === 'boolean') out['moved'] = response['moved']
    if (typeof response['delta'] === 'number' && Number.isFinite(response['delta'])) {
      out['delta'] = Math.round(response['delta'])
    }
    // 滚动策略与到底事实（引擎给才有）：策略是闭集 `programmatic`（非标准滚动器回退），
    // at_bottom 只增不减的解释力——它们回答"为什么没动"与"用的是哪条路径"。
    if (response['strategy'] === 'programmatic') out['strategy'] = 'programmatic'
    if (response['at_bottom'] === true) out['at_bottom'] = true
    // P1-D-2：**容器身份**（引擎给才有）。只有 scrollTop/delta 时读者不知道滚的是哪个元素；
    // `scroll_target_source:"fallback"` 明示"引擎在候选里替你挑了一个"，于是这件事不会被读成
    // "按我说的滚了"；`ambiguous_candidates` 是那次挑选的候选数（>1 才出现，不阻断）。
    const surface = response['scroll_target']
    if (typeof surface === 'string' && surface !== '') {
      out['scroll_target'] = clip(surface, BRIDGE_EVIDENCE_SCROLL_CAPS.scrollTargetMaxChars)
    }
    const source = response['scroll_target_source']
    if (source === 'explicit' || source === 'rows' || source === 'fallback') out['scroll_target_source'] = source
    const candidates = response['ambiguous_candidates']
    if (typeof candidates === 'number' && Number.isFinite(candidates)) {
      out['ambiguous_candidates'] = Math.max(0, Math.round(candidates))
    }
    // 引擎回退到内部滚动容器时实际滚的是谁（稳定描述 `tag#id` / `tag.class`；标准路径不出现）。
    const container = response['container']
    if (typeof container === 'string' && container !== '') {
      out['container'] = clip(container, BRIDGE_EVIDENCE_SCROLL_CAPS.containerMaxChars)
    }
    const raw = response['scroll']
    if (isObj(raw)) {
      const geo: Record<string, number> = {}
      for (const key of ['scrollTop', 'scrollHeight', 'clientHeight'] as const) {
        const v = raw[key]
        if (typeof v === 'number' && Number.isFinite(v)) geo[key] = Math.max(0, Math.round(v))
      }
      if (typeof geo['scrollTop'] === 'number' && typeof geo['scrollHeight'] === 'number'
        && typeof geo['clientHeight'] === 'number') {
        out['scroll'] = geo
      }
    }
    return out
  }

  /**
   * A3：`act set_range` 证据的有界透传（引擎 RangeOutcome 有才有；不重算 applied/accurate、
   * 不补字段）。越界/不可设置的失败由 `engineFailure` 的 `code`/`reason` 承担（`stopCode`
   * 不再重复回显）；数值目标落在 `target_value`——`target` 已是 hint 字符串，同名两义会误读。
   */
  private rangeDiagnostics(response: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    if (typeof response['applied'] === 'boolean') out['applied'] = response['applied']
    if (typeof response['accurate'] === 'boolean') out['accurate'] = response['accurate']
    for (const strategy of ['fill', 'keyboard', 'pointer'] as const) {
      if (response['strategy'] === strategy) out['strategy'] = strategy
    }
    for (const key of ['achieved', 'requested', 'target_value', 'clamped_from', 'snapped_to', 'handles', 'handle_index', 'row_index'] as const) {
      const v = response[key]
      if (typeof v === 'number' && Number.isFinite(v)) out[key] = v
    }
    // 多柄各柄自己的值域（≤8 行；引擎给才有）。越界拒绝时"这个值对另一柄合法"只有它说得清。
    if (Array.isArray(response['peers'])) {
      const peers = (response['peers'] as unknown[]).slice(0, 8)
        .filter((raw): raw is Record<string, unknown> => typeof raw === 'object' && raw !== null)
        .map((raw) => {
          const row: Record<string, unknown> = {}
          for (const key of ['handle', 'min', 'max', 'value'] as const) {
            const v = raw[key]
            if (typeof v === 'number' && Number.isFinite(v)) row[key] = v
          }
          if (typeof raw['valuetext'] === 'string' && raw['valuetext'] !== '') row['valuetext'] = clip(raw['valuetext'], 60)
          return row
        })
      if (peers.length > 0) out['peers'] = peers
    }
    // 档位人读文本（页面给才有；只透传，不重算）。
    if (typeof response['valuetext'] === 'string' && response['valuetext'] !== '') {
      out['valuetext'] = clip(response['valuetext'], 60)
    }
    for (const probe of ['value_unreadable', 'home_ignored', 'lattice_unreachable'] as const) {
      if (response['probe'] === probe) out['probe'] = probe
    }
    return out
  }

  /**
   * task-36：act 歧义诊断的有界透传（引擎响应里有才有；精确形状的响应键集不变）。
   *
   * 来源：CLI 会话面用 B1 旁路（与 run 的 matched_others 同一份）算出的当场事实——
   * `ambiguous:boolean`、`matched_others[]`（≤3；ref/tag/class/label≤40）、弱档标记
   * `hint_kind`/`hint_tier`/`hint_suspicious`。bridge 只做形状裁剪，不改语义、不补字段。
   */
  private ambiguityDiagnostics(response: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    if (typeof response['ambiguous'] === 'boolean') out['ambiguous'] = response['ambiguous']
    const rawOthers = response['matched_others']
    if (Array.isArray(rawOthers)) {
      const rows = rawOthers.slice(0, BRIDGE_EVIDENCE_AMBIGUITY_CAPS.matchedOthersMax).map((raw) => {
        const o: Record<string, unknown> = isObj(raw) ? raw : {}
        return {
          ...(typeof o['ref'] === 'string' ? { ref: o['ref'] } : {}),
          ...(typeof o['tag'] === 'string' ? { tag: o['tag'] } : {}),
          ...(typeof o['class'] === 'string' ? { class: o['class'] } : {}),
          ...(typeof o['label'] === 'string' ? { label: clip(o['label'], BRIDGE_EVIDENCE_AMBIGUITY_CAPS.labelMaxChars) } : {}),
        }
      })
      if (rows.length > 0) out['matched_others'] = rows
    }
    if (typeof response['hint_kind'] === 'string') out['hint_kind'] = response['hint_kind']
    if (typeof response['hint_tier'] === 'number') out['hint_tier'] = response['hint_tier']
    if (response['hint_suspicious'] === true) out['hint_suspicious'] = true
    return out
  }

  /**
   * B1：act 失败现场（`actionability`）的**有界透传**（引擎有才有；不重算、不补键）。
   *
   * 来源：引擎 `occludedReason` / `_readActionabilityDetail` 的 `ActionabilityDetail`——
   * `reason`（≤200）、`bbox`（四个有限数才收，否则 `null` 照实保留）、`blocker`（≤60）、
   * `requery`（present|detached|unknown，≤60）。bridge 只裁剪形状，不改事实。
   */
  private actionabilityEvidence(raw: unknown): Record<string, unknown> | undefined {
    if (!isObj(raw)) return undefined
    const out: Record<string, unknown> = {}
    if (typeof raw['reason'] === 'string') out['reason'] = clip(raw['reason'], 200)
    const bbox = raw['bbox']
    if (isObj(bbox)) {
      const b: Record<string, number> = {}
      for (const key of ['x', 'y', 'width', 'height'] as const) {
        const v = bbox[key]
        if (typeof v === 'number' && Number.isFinite(v)) b[key] = v
      }
      if (Object.keys(b).length === 4) out['bbox'] = b
    } else if (bbox === null) {
      out['bbox'] = null
    }
    if (typeof raw['blocker'] === 'string') out['blocker'] = clip(raw['blocker'], 60)
    if (raw['requery'] === 'present' || raw['requery'] === 'detached' || raw['requery'] === 'unknown') {
      out['requery'] = raw['requery']
    }
    return Object.keys(out).length > 0 ? out : undefined
  }

  /**
   * F6：act 歧义/落空时引擎宽扫回传的**有界透传**（引擎有才有；不重算、不补 hint）。
   *
   * 来源：引擎 doAct 失败路径的 `wide_scan`（target_not_found/target_ambiguous 停因专属；
   * 零动作的一次 ≤128 宽扫）——`window`/`pool_size`/`candidates[{ref,tag,label,hint?}]`。
   * 裁剪：candidates ≤40 行，**带自证 hint 的行优先**（组内保持引擎顺序——作者先看可寻址
   * 词面），每行 tag ≤16 / label ≤40 / hint ≤200（hint 引擎已自证，桥不重算、不发明）；
   * 完整口径由 `pool_size` 如实表达。其它停因引擎不带该键 ⇒ 缺键 = 响应形状不变。
   */
  private wideScanEvidence(raw: unknown): Record<string, unknown> | undefined {
    if (!isObj(raw)) return undefined
    const rawRows = raw['candidates']
    if (!Array.isArray(rawRows)) return undefined
    const rows = rawRows.filter((r): r is Record<string, unknown> => isObj(r))
    const hasHint = (r: Record<string, unknown>): boolean => typeof r['hint'] === 'string' && r['hint'] !== ''
    const picked = [...rows.filter(hasHint), ...rows.filter((r) => !hasHint(r))].slice(0, BRIDGE_EVIDENCE_WIDE_CAPS.candidatesMax)
    const out: Record<string, unknown> = {
      candidates: picked.map((r) => ({
        ...(typeof r['ref'] === 'string' ? { ref: r['ref'] } : {}),
        ...(typeof r['tag'] === 'string' ? { tag: clip(r['tag'], BRIDGE_EVIDENCE_WIDE_CAPS.tagMaxChars) } : {}),
        ...(typeof r['label'] === 'string' ? { label: clip(r['label'], BRIDGE_EVIDENCE_WIDE_CAPS.labelMaxChars) } : {}),
        ...(hasHint(r) ? { hint: clip(String(r['hint']), BRIDGE_EVIDENCE_WIDE_CAPS.hintMaxChars) } : {}),
      })),
    }
    if (typeof raw['window'] === 'number') out['window'] = raw['window']
    if (typeof raw['pool_size'] === 'number') out['pool_size'] = raw['pool_size']
    return out
  }

  /**
   * §15：快照响应 `window` 审计块（windowAudit）的**有界透传**（引擎有才有；不重算、不补键）。
   *
   * 来源：引擎 doSnapshot 的 additive `window`（一次只读 evaluate：池外可见交互 + 被剔账）。
   * 裁剪：out_of_window ≤10 行、dedup_dropped ≤40 行（引擎已各自限界，桥按同值复核）；
   * 每行 tag ≤16 / label ≤40 / why ≤32，prio/bucket 原样（有界枚举值）；surface_counts 只收
   * 有限数。缺键 = 引擎没提供（旧快照响应形状不变）。
   */
  private windowAuditEvidence(raw: unknown): Record<string, unknown> | undefined {
    if (!isObj(raw)) return undefined
    const out: Record<string, unknown> = {}
    if (typeof raw['visible_interactive'] === 'number') out['visible_interactive'] = raw['visible_interactive']
    if (typeof raw['shown'] === 'number') out['shown'] = raw['shown']
    if (typeof raw['out_of_window_total'] === 'number') out['out_of_window_total'] = raw['out_of_window_total']
    const rows = (key: string, cap: number, clipWhy: boolean): Array<Record<string, unknown>> | undefined => {
      const list = raw[key]
      if (!Array.isArray(list)) return undefined
      const mapped = list.slice(0, cap).map((rawRow) => {
        const r = isObj(rawRow) ? rawRow : {}
        const row: Record<string, unknown> = {}
        if (typeof r['tag'] === 'string') row['tag'] = clip(r['tag'], 16)
        if (typeof r['label'] === 'string') row['label'] = clip(r['label'], 40)
        if (typeof r['prio'] === 'number') row['prio'] = r['prio']
        if (typeof r['bucket'] === 'string') row['bucket'] = clip(r['bucket'], 16)
        if (clipWhy && typeof r['why'] === 'string') row['why'] = clip(r['why'], 32)
        return row
      })
      return mapped.length > 0 ? mapped : undefined
    }
    const oow = rows('out_of_window', 10, false)
    if (oow !== undefined) out['out_of_window'] = oow
    const drops = rows('dedup_dropped', 40, true)
    if (drops !== undefined) out['dedup_dropped'] = drops
    const countsRaw = raw['surface_counts']
    if (isObj(countsRaw)) {
      const counts: Record<string, number> = {}
      for (const [k, v] of Object.entries(countsRaw)) {
        if (typeof v === 'number' && Number.isFinite(v)) counts[k] = v
      }
      if (Object.keys(counts).length > 0) out['surface_counts'] = counts
    }
    return Object.keys(out).length > 0 ? out : undefined
  }

  private async read(state: SessionState, args: SessionToolArgs): Promise<SessionToolResult> {
    const what = typeof args.what === 'string' ? args.what : ''
    if (!(BRIDGE_READ_WHATS as readonly string[]).includes(what)) {
      throw new SessionToolError('config_error', `read needs what one of ${BRIDGE_READ_WHATS.join(' | ')} (got ${JSON.stringify(args.what)})`)
    }
    if (!nonEmpty(args.selector)) throw new SessionToolError('config_error', 'read needs a selector')
    const body: Record<string, unknown> = { type: BRIDGE_OP_ENGINE_TYPE.read, what, selector: args.selector }
    if (what === 'attr') {
      if (!nonEmpty(args.attr)) throw new SessionToolError('config_error', "read what='attr' needs attr")
      body['attr'] = args.attr
    }
    const response = await this.request(state, body)
    if (response['ok'] !== true) return this.engineFailure(response, 'read')
    const value = response['value']
    const matched = response['matched_count']
    return {
      ok: true,
      op: 'read',
      session_id: state.id,
      what,
      selector: args.selector,
      value: typeof value === 'string' ? clip(value, READ_MAX_CHARS) : value,
      ...(typeof value === 'string' && value.length > READ_MAX_CHARS ? { value_truncated: true } : {}),
      // 命中数事实（引擎给才有）：text/value 命中多个时值只取第一个，桥必须把「几个」
      // 与「零命中」两件事一起交给调用方——它们区分「唯一元素、值如此」与「有多个，这是
      // 第一个」/「不存在、空值」。count 读不到/不是有限数 = 缺键，桥不补默认值。
      ...(typeof matched === 'number' && Number.isFinite(matched)
        ? { matched_count: Math.max(0, Math.round(matched)) }
        : {}),
      ...(response['matched_zero'] === true ? { matched_zero: true } : {}),
    }
  }

  private async extract(state: SessionState, args: SessionToolArgs): Promise<SessionToolResult> {
    if (!nonEmpty(args.rows)) throw new SessionToolError('config_error', 'extract needs rows (a CSS selector)')
    if (!isObj(args.fields) || Object.keys(args.fields).length === 0) {
      throw new SessionToolError('config_error', 'extract needs fields ({name: css | "." | "@attr"})')
    }
    // C1：offset 只做续页起点（0-based 整数 0..10000）；非整数/越界 = config_error，不 clamp。
    const offset = args.offset === undefined ? 0 : args.offset
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > 10_000) {
      throw new SessionToolError('config_error', `extract offset must be an integer in [0, 10000] (got ${JSON.stringify(args.offset)})`, {
        hint: 'count is the rows returned on THIS page, not the total; advance offset by count to page through.',
      })
    }
    const maxItems = Math.max(1, Math.min(EXTRACT_MAX_ROWS, Math.floor(args.max_items ?? EXTRACT_MAX_ROWS)))
    // F89：wait_settled 请求级口径（true = 冗余兼容 / false = 跳过双指标门 opt-out；
    // 缺省 = 缺省门运行）。非法值 = config_error，不静默取缺省。
    if (args.wait_settled !== undefined && typeof args.wait_settled !== 'boolean') {
      throw new SessionToolError('config_error', `extract wait_settled must be a boolean (got ${JSON.stringify(args.wait_settled)})`)
    }
    const rows = args.rows
    const fields = args.fields
    const response = await this.request(state, {
      type: BRIDGE_OP_ENGINE_TYPE.extract, rows, fields, maxItems,
      ...(offset > 0 ? { offset } : {}),
      ...(args.wait_settled === undefined ? {} : { waitSettled: args.wait_settled }),
    })
    if (response['ok'] !== true) return this.engineFailure(response, 'extract')
    const page = Array.isArray(response['rows']) ? response['rows'] as Array<Record<string, unknown>> : []
    const result: SessionToolResult = {
      ok: true,
      op: 'extract',
      session_id: state.id,
      rows: page.slice(0, EXTRACT_MAX_ROWS),
      count: typeof response['count'] === 'number' ? response['count'] : page.length,
      capped: response['capped'] === true,
      // F89：稳定读证据（引擎有才有——缺省路径恒带 settled；opt-out/settle-off 缺键）。
      // blank_rows 恒带（引擎侧本就恒带，此前被本投影丢弃——F6 教训：不透传=白做）。
      ...(typeof response['blank_rows'] === 'number' ? { blank_rows: response['blank_rows'] } : {}),
      ...(typeof response['settled'] === 'boolean' ? { settled: response['settled'] } : {}),
      ...(typeof response['scroll_settled'] === 'boolean' ? { scroll_settled: response['scroll_settled'] } : {}),
      // P0-B：稳定门判不了时的失败原因（引擎有才有——稳定/超窗路径引擎不带，正常响应键集逐字节不变）。
      ...(typeof response['settle_reason'] === 'string' ? { settle_reason: response['settle_reason'] } : {}),
      // C1：分页事实只在引擎给的时候透传（capped 或 offset>0 才出现）——旧响应键集逐字节不变。
      ...(typeof response['offset'] === 'number' ? { offset: response['offset'] } : {}),
      ...(typeof response['total'] === 'number' ? { total: response['total'] } : {}),
      ...(typeof response['has_more'] === 'boolean' ? { has_more: response['has_more'] } : {}),
    }
    if (args.save === true) {
      const saved = await this.saveExtract(state, { rows, fields, offset })
      if (saved.ok !== true) return saved.response
      Object.assign(result, saved.fields)
    }
    return result
  }

  /**
   * C1：`save:true` 的桥内翻页（**只组合，不新增引擎语义**）——每页一个 `extract` 请求
   * （maxItems = SAVE_PAGE、offset 递增），终止判据来自引擎的 `has_more`；引擎没给
   * （本页未被 cap 且 offset=0）就按「本页行数 < 页大小 = 末页」。硬顶 2000 行 / 4MB，
   * 超过就少写并如实标 `truncated` + `save_limit`——绝不假装取全。
   *
   * 文件名 `<evidenceRoot>/<session_id>/extract-<n>.json`，n 是本会话的落盘序号（从 1 起）。
   * 文件是合法 JSON：`{session_id, rows_selector, fields, offset, saved, truncated?, save_limit?, rows:[…]}`，
   * 一行一个行对象（便于直接看/数行，也不把 2000 行压成一行）。
   */
  private async saveExtract(
    state: SessionState,
    req: { rows: string; fields: Record<string, string>; offset: number },
  ): Promise<{ ok: true; fields: Record<string, unknown> } | { ok: false; response: SessionToolResult }> {
    /** 每行格式 = `<compact JSON>,\n`；元数据/括号预留（字段名很长的极端场景由收尾字节校验兜底）。 */
    const OVERHEAD = 4096
    const serialized: string[] = []
    let offset = req.offset
    let bytes = 0
    let stop: 'end' | 'max_rows' | 'max_bytes' = 'end'
    for (;;) {
      const page = await this.request(state, {
        type: BRIDGE_OP_ENGINE_TYPE.extract, rows: req.rows, fields: req.fields, maxItems: SAVE_PAGE,
        ...(offset > 0 ? { offset } : {}),
      })
      if (page['ok'] !== true) return { ok: false, response: this.engineFailure(page, 'extract') }
      const pageRows = Array.isArray(page['rows']) ? (page['rows'] as unknown[]) : []
      for (const row of pageRows) {
        if (serialized.length >= SAVE_MAX) { stop = 'max_rows'; break }
        const json = JSON.stringify(row)
        const rowBytes = Buffer.byteLength(json, 'utf8') + 2
        if (bytes + rowBytes + OVERHEAD > SAVE_MAX_BYTES) { stop = 'max_bytes'; break }
        serialized.push(json)
        bytes += rowBytes
      }
      if (stop !== 'end') break
      const hasMore = typeof page['has_more'] === 'boolean' ? page['has_more'] : pageRows.length >= SAVE_PAGE
      if (!hasMore || pageRows.length === 0) break
      offset += pageRows.length
    }
    /** 合法 JSON（`rows` 一行一个对象）：`header` + `"rows":[\n` + rows + `\n]}\n`。 */
    const render = (rows: string[]): string => {
      const meta = JSON.stringify({
        session_id: state.id,
        rows_selector: req.rows,
        fields: req.fields,
        offset: req.offset,
        saved: rows.length,
        truncated: stop !== 'end',
        ...(stop === 'end' ? {} : { save_limit: stop }),
      })
      return `${meta.slice(0, -1)},"rows":[\n${rows.join(',\n')}\n]}\n`
    }
    let text = render(serialized)
    while (Buffer.byteLength(text, 'utf8') > SAVE_MAX_BYTES && serialized.length > 0) {
      serialized.pop()
      stop = 'max_bytes'
      text = render(serialized)
    }
    const n = state.extractSaves + 1
    state.extractSaves = n
    const file = path.join(this.evidenceRoot, state.id, `extract-${n}.json`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text, 'utf8')
    return {
      ok: true,
      fields: {
        file,
        saved: serialized.length,
        bytes: Buffer.byteLength(text, 'utf8'),
        ...(stop === 'end' ? {} : { truncated: true, save_limit: stop }),
      },
    }
  }

  private async signal(state: SessionState, args: SessionToolArgs): Promise<SessionToolResult> {
    if (!isObj(args.signal)) throw new SessionToolError('config_error', 'signal needs a signal object')
    const response = await this.request(state, { type: BRIDGE_OP_ENGINE_TYPE.signal, signal: args.signal })
    if (response['ok'] !== true) return this.engineFailure(response, 'signal')
    return { ok: true, op: 'signal', session_id: state.id, held: response['held'] === true }
  }

  private async waitFor(state: SessionState, args: SessionToolArgs): Promise<SessionToolResult> {
    if (!isObj(args.signal)) throw new SessionToolError('config_error', 'wait_for needs a signal object')
    const timeoutMs = Math.max(BRIDGE_SESSION_TIMEOUTS.waitMinMs, Math.min(BRIDGE_SESSION_TIMEOUTS.waitMaxMs,
      Math.floor(args.timeout_ms ?? BRIDGE_SESSION_TIMEOUTS.waitDefaultMs)))
    const response = await this.request(
      state,
      { type: BRIDGE_OP_ENGINE_TYPE.wait_for, signal: args.signal, timeoutMs },
    )
    if (response['ok'] !== true) return this.engineFailure(response, 'wait_for')
    return {
      ok: true,
      op: 'wait_for',
      session_id: state.id,
      held: response['held'] === true,
      elapsed_ms: typeof response['elapsed_ms'] === 'number' ? response['elapsed_ms'] : undefined,
      // P1-B3：超时诊断（仅 `held:false` + 单个 css 族信号时引擎才给）。有才出——成功路径形状不变。
      ...(isObj(response['timeout_diagnostics']) ? { timeout_diagnostics: response['timeout_diagnostics'] } : {}),
    }
  }

  private async snapshot(state: SessionState, args: SessionToolArgs): Promise<SessionToolResult> {
    const response = await this.request(state, {
      type: BRIDGE_OP_ENGINE_TYPE.snapshot,
      // 设计 Q4：桥缺省不截图（模型面只看路径）；显式 screenshot:true 才截。
      screenshot: args.screenshot === true,
    })
    if (response['ok'] !== true) return this.engineFailure(response, 'snapshot')
    // §15：windowAudit 证据（引擎有才有——doSnapshot additive；缺键 = 旧快照响应形状不变）。
    const window = this.windowAuditEvidence(response['window'])
    return {
      ok: true,
      op: 'snapshot',
      session_id: state.id,
      url: response['url'],
      title: response['title'],
      snapshot_file: response['snapshot_file'],
      pool_file: response['pool_file'],
      ...(response['screenshot_file'] === undefined ? {} : { screenshot_file: response['screenshot_file'] }),
      ...(window === undefined ? {} : { window }),
      counts: response['counts'],
    }
  }

  /**
   * F76/P3：tab op——`tab_action:"list"`（缺省）免费只读枚举标签页；`"switch"` 显式切到恰好一个
   * 匹配的标签页。桥只做**形状校验**（isObj + 字段类型 + 键闭集，非法 = config_error 报闭集），
   * 匹配语义/信封判定/文案全部在引擎 `amber session`（ctx-validate 纯函数层同一份）；结果
   * 透传引擎响应（tabs/active/switched），桥不重算、不补键。switch 刷新 idle TTL（与其它 op
   * 同一记活语义——request() 统一更新 lastActivity），list 免费。
   */
  private async tab(state: SessionState, args: SessionToolArgs): Promise<SessionToolResult> {
    const action = args.tab_action === undefined ? 'list' : args.tab_action
    if (!(BRIDGE_TAB_ACTIONS as readonly string[]).includes(action)) {
      throw new SessionToolError('config_error', `tab_action must be one of ${BRIDGE_TAB_ACTIONS.join(' | ')} (got ${JSON.stringify(args.tab_action)})`, {
        allowed_actions: [...BRIDGE_TAB_ACTIONS],
      })
    }
    const body: Record<string, unknown> = { type: BRIDGE_OP_ENGINE_TYPE.tab }
    if (args.tab_action !== undefined) body['action'] = action
    if (args.match !== undefined) {
      const m: unknown = args.match
      if (!isObj(m)) {
        throw new SessionToolError('config_error', `tab match must be an object like {index} | {urlContains} | {titleContains} (got ${JSON.stringify(m)})`)
      }
      const unknown = Object.keys(m).filter(k => k !== 'index' && k !== 'urlContains' && k !== 'titleContains')
      if (unknown.length > 0) {
        throw new SessionToolError('config_error', `tab match has unknown key(s) ${unknown.map(k => JSON.stringify(k)).join(', ')} (allowed: index, urlContains, titleContains)`)
      }
      const index = m['index']
      if (index !== undefined && (typeof index !== 'number' || !Number.isInteger(index) || index < 0)) {
        throw new SessionToolError('config_error', `tab match.index must be a 0-based integer (got ${JSON.stringify(index)})`)
      }
      for (const k of ['urlContains', 'titleContains'] as const) {
        const v = m[k]
        if (v !== undefined && (typeof v !== 'string' || v.trim() === '')) {
          throw new SessionToolError('config_error', `tab match.${k} must be a non-empty string (got ${JSON.stringify(v)})`)
        }
      }
      body['match'] = m
    }
    const response = await this.request(state, body)
    if (response['ok'] !== true) return this.engineFailure(response, 'tab')
    const switched = isObj(response['switched']) ? response['switched'] : undefined
    // 换页成功后同步桥侧记账（list 行的 url 与 act 失败回退的 state.url 保持真实）。
    if (action === 'switch' && switched !== undefined && typeof switched['url'] === 'string' && switched['url'] !== '') {
      state.url = switched['url']
      if (typeof switched['title'] === 'string') state.title = switched['title']
    }
    return {
      ok: true,
      op: 'tab',
      session_id: state.id,
      action,
      ...(Array.isArray(response['tabs']) ? { tabs: response['tabs'] } : {}),
      ...(typeof response['active'] === 'number' ? { active: response['active'] } : {}),
      ...(switched !== undefined ? { switched } : {}),
    }
  }

  /* ------------------------------------------------------------ drive（pilot 驾驶，与 session 共用同一 page） */

  /**
   * drive：在**当前会话页**上开始/继续模型驱动走查（pilot face，产物 pilot:true/attached:true）。
   *
   * 与 session 的 act/observe 共用同一 browser/page（不新开浏览器、不重新导航）；停在交接处返回，
   * Agent 可先用 act/observe 人工补一步，再 drive_command 继续——"切换互证"的入口。缺省不创建
   * 任何进程/浏览器（会话已由 open 建好）；不新增工具、不新增 CLI 命令。
   */
  private async driveOp(state: SessionState, args: SessionToolArgs): Promise<SessionToolResult> {
    // goal 可缺省：缺省 = 透传给引擎（未决交接 → handoff_open；活跃段 → 复用继续；首段 →
    // 引擎自己 config_error）。桥只在「给了但空」时本地拒绝，错误语义以引擎为准。
    const body: Record<string, unknown> = { type: BRIDGE_OP_ENGINE_TYPE.drive }
    if (args.goal !== undefined && args.goal !== null) {
      if (!nonEmpty(args.goal)) {
        throw new SessionToolError('config_error',
          'drive.goal must be a non-empty string when present (omit it to reuse the active segment or to get handoff_open/drive_terminal)')
      }
      body['goal'] = args.goal.trim()
    }
    if (args.max_steps !== undefined) {
      if (typeof args.max_steps !== 'number' || !Number.isInteger(args.max_steps)
        || args.max_steps < BRIDGE_DRIVE_LIMITS.maxStepsMin || args.max_steps > BRIDGE_DRIVE_LIMITS.maxStepsMax) {
        throw new SessionToolError('config_error',
          `max_steps must be an integer ${BRIDGE_DRIVE_LIMITS.maxStepsMin}..${BRIDGE_DRIVE_LIMITS.maxStepsMax} (got ${JSON.stringify(args.max_steps)})`)
      }
      body['max_steps'] = args.max_steps
    }
    if (args.final_signal !== undefined) {
      if (!isObj(args.final_signal)) {
        throw new SessionToolError('config_error', `final_signal must be a JSON object (got ${JSON.stringify(args.final_signal)})`)
      }
      body['final_signal'] = args.final_signal
    }
    if (args.intent !== undefined) {
      if (!isObj(args.intent)) throw new SessionToolError('config_error', 'intent must be a JSON object when present')
      body['intent'] = args.intent
    }
    if (args.policy !== undefined) {
      if (!isObj(args.policy)) throw new SessionToolError('config_error', 'policy must be a JSON object when present')
      body['policy'] = args.policy
    }
    // L1 候选事实声明：桥只验"是对象"（深校验在引擎，开浏览器前 config_error 拒）。
    if (args.row_facts !== undefined) {
      if (!isObj(args.row_facts)) throw new SessionToolError('config_error', 'row_facts must be a JSON object when present')
      body['row_facts'] = args.row_facts
    }
    if (args.conf_floor !== undefined) {
      if (typeof args.conf_floor !== 'number' || !Number.isFinite(args.conf_floor)
        || args.conf_floor < BRIDGE_DRIVE_LIMITS.confFloorMin || args.conf_floor > BRIDGE_DRIVE_LIMITS.confFloorMax) {
        throw new SessionToolError('config_error',
          `conf_floor must be a number in [${BRIDGE_DRIVE_LIMITS.confFloorMin},${BRIDGE_DRIVE_LIMITS.confFloorMax}] (got ${JSON.stringify(args.conf_floor)})`)
      }
      body['conf_floor'] = args.conf_floor
    }
    if (args.expect_url !== undefined) {
      if (!nonEmpty(args.expect_url)) {
        throw new SessionToolError('config_error', 'expect_url must be a non-empty string when present')
      }
      body['expect_url'] = args.expect_url
    }
    // 声明式到站：与 expect_url 同型（引擎在开浏览器前校验形状：路径级、禁 query/fragment）。
    if (args.expect_arrival !== undefined) {
      if (!nonEmpty(args.expect_arrival)) {
        throw new SessionToolError('config_error', 'expect_arrival must be a non-empty string when present')
      }
      body['expect_arrival'] = args.expect_arrival
    }
    if (args.driver !== undefined) {
      if (!(BRIDGE_DRIVE_DRIVERS as readonly string[]).includes(args.driver)) {
        throw new SessionToolError('config_error', `driver must be one of ${BRIDGE_DRIVE_DRIVERS.join(' | ')} (got ${JSON.stringify(args.driver)})`, {
          allowed_drivers: [...BRIDGE_DRIVE_DRIVERS],
        })
      }
      body['driver'] = args.driver
    }
    if (args.slots !== undefined) {
      const slots: unknown = args.slots
      if (!isObj(slots) || Object.values(slots).some((v) => typeof v !== 'string')) {
        throw new SessionToolError('config_error', 'slots must be an object of string values (the bridge never invents values)')
      }
      body['slots'] = slots
    }
    // `timeout_ms` 已从 drive 面移除：一次 drive 会一直跑到停因；预算用 max_steps / continue。
    if (args.timeout_ms !== undefined) {
      throw new SessionToolError('config_error',
        'drive no longer accepts timeout_ms (the call waits for a stop code); use max_steps or drive_command{cmd:"continue"} to change the step budget',
        { removed_param: 'timeout_ms' })
    }
    const response = await this.request(state, body)
    const result = this.driveResult(state, 'drive', response)
    // 首个**成功**驾驶回执即置位：停在交接/咨询/完成都算"已经交给主驾"，此后手工 op 不再带
    // 入场级 `next:`；引擎拒绝（handoff_open/drive_terminal/config_error）不置位。段终态另行
    // 记账（`lastSegmentEnded`），供后续手工 op 的段级提醒使用。
    if (response['ok'] === true) state.driveStarted = true
    const ended = segmentEndedBy(response, args.goal !== undefined)
    if (ended !== undefined) state.lastSegmentEnded = ended
    return result
  }

  /** drive_command：把兜底指令（resume/redirect/finish/abort 闭集）交给驾驶面；drive 时继续一轮。 */
  private async driveCommandOp(state: SessionState, args: SessionToolArgs): Promise<SessionToolResult> {
    const cmd = args.cmd
    if (cmd === undefined || !(BRIDGE_DRIVE_COMMANDS as readonly string[]).includes(cmd)) {
      throw new SessionToolError('config_error', `cmd must be one of ${BRIDGE_DRIVE_COMMANDS.join(' | ')} (got ${JSON.stringify(args.cmd)})`, {
        allowed_cmds: [...BRIDGE_DRIVE_COMMANDS],
      })
    }
    const body: Record<string, unknown> = { type: BRIDGE_OP_ENGINE_TYPE.drive_command, cmd }
    if (args.signal !== undefined) {
      if (!isObj(args.signal)) throw new SessionToolError('config_error', 'signal must be a JSON object when present')
      body['signal'] = args.signal
    }
    if (args.hint !== undefined) {
      if (!nonEmpty(args.hint)) throw new SessionToolError('config_error', 'hint must be a non-empty string when present')
      body['hint'] = args.hint
    }
    if (args.value !== undefined) body['value'] = args.value
    // resume 字符串值 + target = 显式值袋键（AGENT_INTERFACE 文档承诺的"键取 target"，
    // 此前桥静默丢弃；对象值不需要它）。
    if (args.target !== undefined) {
      if (!nonEmpty(args.target)) throw new SessionToolError('config_error', 'target must be a non-empty string when present')
      body['target'] = args.target
    }
    if (args.goal !== undefined) {
      if (!nonEmpty(args.goal)) throw new SessionToolError('config_error', 'goal must be a non-empty string when present')
      body['goal'] = args.goal
    }
    if (args.url !== undefined) {
      if (!nonEmpty(args.url)) throw new SessionToolError('config_error', 'url must be a non-empty string when present')
      body['url'] = args.url
    }
    if (args.note !== undefined) {
      if (!nonEmpty(args.note)) throw new SessionToolError('config_error', 'note must be a non-empty string when present')
      body['note'] = args.note
    }
    if (args.skip !== undefined) {
      if (typeof args.skip !== 'boolean') throw new SessionToolError('config_error', 'skip must be a boolean when present')
      body['skip'] = args.skip
    }
    // `continue.extend_steps`：显式预算授予，1..200 整数；越界/非整数 = config_error（不静默 clamp）。
    if (args.extend_steps !== undefined) {
      const extend = args.extend_steps
      if (typeof extend !== 'number' || !Number.isInteger(extend) || extend < 1 || extend > 200) {
        throw new SessionToolError('config_error',
          `extend_steps must be an integer 1..200 (got ${JSON.stringify(extend)})`)
      }
      body['extend_steps'] = extend
    }
    if (args.consult_id !== undefined) {
      if (!nonEmpty(args.consult_id)) throw new SessionToolError('config_error', 'consult_id must be a non-empty string when present')
      body['consult_id'] = args.consult_id
    }
    if (args.answer !== undefined) {
      if (args.answer !== 'approve' && args.answer !== 'reject') throw new SessionToolError('config_error', 'answer must be approve|reject')
      body['answer'] = args.answer
    }
    if (args.reason !== undefined) {
      if (!nonEmpty(args.reason)) throw new SessionToolError('config_error', 'reason must be a non-empty string when present')
      body['reason'] = args.reason
    }
    const response = await this.request(state, body)
    const result = this.driveResult(state, 'drive_command', response)
    const ended = segmentEndedBy(response, false)
    if (ended !== undefined) state.lastSegmentEnded = ended
    return result
  }

  /** drive_status：只读回显（url/步数/咨询数/未决交接/证据目录；不推进驾驶）。 */
  private async driveStatusOp(state: SessionState): Promise<SessionToolResult> {
    const response = await this.request(state, { type: BRIDGE_OP_ENGINE_TYPE.drive_status })
    return this.driveResult(state, 'drive_status', response)
  }

  /** drive_close：收尾驾驶面（宿主浏览器归 session 所有，不在这里关闭）。 */
  private async driveCloseOp(state: SessionState): Promise<SessionToolResult> {
    const response = await this.request(state, { type: BRIDGE_OP_ENGINE_TYPE.drive_close })
    return this.driveResult(state, 'drive_close', response)
  }

  /**
   * 驾驶结果有界投影：白名单字段（status/stop_code/url/steps/model_asks/out_dir/attached +
   * 有界 handoff/events）；**不回**池/候选/槽值/完整 DOM。引擎 ok:false 走既有 engineFailure
   * （失败形状与其它会话 op 同源，session 继续存活）。
   */
  private driveResult(state: SessionState, op: string, response: Record<string, unknown>): SessionToolResult {
    const ok = response['ok'] === true
    const out: SessionToolResult = ok
      ? { ok: true, op, session_id: state.id }
      : { ...this.engineFailure(response, op), op, session_id: state.id }
    // record 落点：drive 家族每个回执都带（动作行是追加写，Agent 中途就能核对往哪写、写了什么）。
    if (state.recordPath !== null) out['record'] = state.recordPath
    // 桥层兜底：引擎失败回执的顶层 reason 为空时回落到单行回执（command.reason）——
    // 渲染只读顶层 reason，嵌套 reason 到不了调用方。
    if (out['ok'] === false && out['reason'] === '' && isObj(response['command'])
      && typeof response['command']['reason'] === 'string' && response['command']['reason'] !== '') {
      out['reason'] = clip(response['command']['reason'], 1000)
    }
    // 驾驶面白名单（t7 契约：pilot/attached/status/.../terminal/active/closed/cmd/outcome）。
    // segment 只在多段会话出现（`done` 后带新 goal 再 drive = 新段）；桥是手写白名单，
    // 不登记进 session-contract 字段表，避免生成物 diff。
    for (const key of ['status', 'proof', 'stop_code', 'steps', 'model_asks', 'out_dir', 'cmd', 'outcome', 'segment'] as const) {
      const v = response[key]
      if (typeof v === 'string' || typeof v === 'number') out[key] = v
    }
    for (const key of ['pilot', 'verified', 'attached', 'terminal', 'active', 'closed', 'already', 'reused', 'goal_ignored', 'can_continue'] as const) {
      if (response[key] === true || response[key] === false) out[key] = response[key]
    }
    // 预算停因的授予事实（仅引擎给这个键时出现；其它停因形状逐字节不变）。
    if (isObj(response['budget'])) {
      const b = response['budget']
      out['budget'] = {
        granted: typeof b['granted'] === 'number' ? b['granted'] : null,
        used: typeof b['used'] === 'number' ? b['used'] : null,
        remaining: typeof b['remaining'] === 'number' ? b['remaining'] : null,
        extend_default: typeof b['extend_default'] === 'number' ? b['extend_default'] : null,
        ceiling: typeof b['ceiling'] === 'number' ? b['ceiling'] : null,
      }
    }
    // `drive_close` 的两种无驾驶面形态：从未驾驶带 `note`（解释为什么没关闭）、重复关闭
    // 带 `already:true`。两者都是驾驶面生命周期事实，不能因为「没起过驾驶」就丢掉。
    if (typeof response['note'] === 'string' && response['note'] !== '') {
      out['note'] = clip(response['note'], BRIDGE_DRIVE_LIMITS.noteMaxChars)
    }
    // 未决交接时的显式 next（≤3 条：继续本 run 的 drive_command / 起新 session）。
    if (Array.isArray(response['next'])) {
      const next = response['next'].filter((x): x is string => typeof x === 'string').slice(0, 3).map((s) => clip(s, 300))
      if (next.length > 0) out['next'] = next
    }
    if (typeof response['url'] === 'string' && response['url'] !== '') {
      out['url'] = response['url']
      state.url = response['url']   // 驾驶换页后桥侧记账（list/失败回退）保持真实
    }
    // 两个键名是不同事实，不能互换：`handoff` = 本次停驶**新开**的交接；`handoff_open` =
    // 已开交接的**回显**（引擎在 `statusBody` 与 `code:"handoff_open"` 拒绝回执里发它）。
    if (typeof response['supervision'] === 'string') {
      out['supervision'] = clip(response['supervision'], BRIDGE_EVIDENCE_SUMMARY_CAPS.supervisionMaxChars)
    }
    const degraded = this.driveDegraded(response['degraded'])
    if (degraded !== undefined) out['degraded'] = degraded
    const handoff = this.driveHandoff(response['handoff'])
    if (handoff !== undefined) out['handoff'] = handoff
    const openHandoff = this.driveHandoff(response['handoff_open'])
    if (openHandoff !== undefined) out['handoff_open'] = openHandoff
    // 新段首包：上一段停因与被新段作废的未决交接（同一 driveHandoff 有界投影，形状同 handoff_open）。
    const previousHandoff = this.driveHandoff(response['previous_handoff'])
    if (previousHandoff !== undefined) out['previous_handoff'] = previousHandoff
    if (response['previous_stop_code'] === null || typeof response['previous_stop_code'] === 'string') {
      out['previous_stop_code'] = response['previous_stop_code']
    }
    const started = this.driveStarted(response['started'])
    if (started !== undefined) out['started'] = started
    const consult = this.driveConsult(response['consult'])
    if (consult !== undefined) out['consult'] = consult
    const command = this.driveCommandSummary(response['command'])
    if (command !== undefined) out['command'] = command
    const summary = this.driveSummary(response['summary'])
    if (summary !== undefined) out['summary'] = summary
    const events = this.driveEvents(response['events'])
    if (events !== undefined) out['events'] = events
    return out
  }

  /**
   * 被排除 frame 的有界投影（`started` 事件与交接块**共用**；`[]`/非数组 = 键不出现）。
   *
   * 只认结构完整的行（`index` 是数字），`origin` 按生成物 cap 裁剪——桥不补默认值，
   * 引擎不给 ⇒ 整键不出现（旧形状不变）。
   */
  private frameExclusions(raw: unknown): Array<{ origin: string; index: number }> | undefined {
    if (!Array.isArray(raw)) return undefined
    const out: Array<{ origin: string; index: number }> = []
    for (const item of raw) {
      if (out.length >= BRIDGE_HANDOFF_CAPS.framesExcludedMaxItems) break
      if (!isObj(item) || typeof item['index'] !== 'number') continue
      const origin = typeof item['origin'] === 'string' ? item['origin'] : ''
      out.push({ origin: clip(origin, BRIDGE_HANDOFF_CAPS.frameExcludedOriginMaxChars), index: item['index'] })
    }
    return out.length === 0 ? undefined : out
  }

  /** 降级事实的有界投影：reason/scope 有界，since 只认数字；缺键 = 桥不补。 */
  private driveDegraded(raw: unknown): Record<string, unknown> | undefined {
    if (!isObj(raw)) return undefined
    const reason = raw['reason']
    const scope = raw['scope']
    const since = raw['since']
    if (typeof reason !== 'string' || typeof scope !== 'string' || typeof since !== 'number') return undefined
    return {
      reason: clip(reason, BRIDGE_EVIDENCE_SUMMARY_CAPS.degradedReasonMaxChars),
      since,
      scope: clip(scope, BRIDGE_EVIDENCE_SUMMARY_CAPS.degradedScopeMaxChars),
    }
  }

  /** 交接块有界投影（step_id/stop_code/低置信分类/停因专属事实/现场定位键/现场事实三项（账本·禁选·池窗口）/被排除 frame/goal_digest/summary/url/≤3 条解锁建议/证据路径 + 结束态可见性）。 */
  private driveHandoff(raw: unknown): Record<string, unknown> | undefined {
    if (!isObj(raw)) return undefined
    const out: Record<string, unknown> = {}
    if (typeof raw['step_id'] === 'number') out['step_id'] = raw['step_id']
    if (typeof raw['stop_code'] === 'string') out['stop_code'] = raw['stop_code']    // 停驶恢复动作：桥只做有界投影（引擎已按 ≤3 生成；hint 按 cap 裁剪）。
    if (Array.isArray(raw['resume_actions'])) {
      const acts = (raw['resume_actions'] as unknown[]).filter(isObj).slice(0, 3).map((a) => {
        const args = isObj(a['args']) ? a['args'] : {}
        const hint = typeof args['hint'] === 'string' ? clip(args['hint'], BRIDGE_HANDOFF_CAPS.resumeActionHintMaxChars) : undefined
        const skip = args['skip'] === true
        return { cmd: 'resume' as const, args: { ...(hint === undefined ? {} : { hint }), ...(skip ? { skip: true } : {}) } }
      }).filter((a) => a.args.hint !== undefined || a.args.skip === true)
      if (acts.length > 0) out['resume_actions'] = acts
    }

    // 路线事实（驾驶准入批次）：派生停因/页面级路线/动作前否决/墙面/回程 URL。
    // 键缺省 = 桥不补（旧形状不变）；墙面固定 host/path 两键，host 同源时为空串。
    if (typeof raw['stop_reason'] === 'string') {
      out['stop_reason'] = clip(raw['stop_reason'], BRIDGE_HANDOFF_CAPS.stopReasonMaxChars)
    }
    if (typeof raw['route_kind'] === 'string') {
      out['route_kind'] = clip(raw['route_kind'], BRIDGE_HANDOFF_CAPS.routeKindMaxChars)
    }
    if (raw['blocked_before_action'] === true) out['blocked_before_action'] = true
    if (isObj(raw['wall'])) {
      const wall = raw['wall']
      out['wall'] = {
        host: typeof wall['host'] === 'string' ? clip(wall['host'], BRIDGE_HANDOFF_CAPS.wallHostMaxChars) : '',
        path: typeof wall['path'] === 'string' ? clip(wall['path'], BRIDGE_HANDOFF_CAPS.wallPathMaxChars) : '',
      }
    }
    if (typeof raw['from_url'] === 'string') {
      out['from_url'] = clip(raw['from_url'], BRIDGE_HANDOFF_CAPS.fromUrlMaxChars)
    }
    // 被 hosts 信封排除的 frame（引擎只给事实；`what_would_unblock` 已按它给出加 hosts 的建议）。
    const frames = this.frameExclusions(raw['frames_excluded'])
    if (frames !== undefined) out['frames_excluded'] = frames
    // 低置信三义分类（引擎只在这个档位上给；其它停因键不出现 = 旧形状不变）。
    if (typeof raw['low_confidence_kind'] === 'string') {
      out['low_confidence_kind'] = clip(raw['low_confidence_kind'], BRIDGE_HANDOFF_CAPS.lowConfidenceKindMaxChars)
    }
    // 停因专属事实（引擎只在对应停因给；其它停因键不出现 = 旧形状不变）。
    // 文本项按桥界裁剪；整数项**全有才透出**（只认固定键，形状恒为紧凑形，桥不补键）。
    if (typeof raw['nav_error'] === 'string') out['nav_error'] = clip(raw['nav_error'], BRIDGE_HANDOFF_CAPS.navErrorMaxChars)
    if (typeof raw['off_envelope'] === 'string') out['off_envelope'] = clip(raw['off_envelope'], BRIDGE_HANDOFF_CAPS.offEnvelopeMaxChars)
    if (isObj(raw['model_abstain'])) {
      const ab = raw['model_abstain']
      if (typeof ab['pool_size'] === 'number' && typeof ab['asks'] === 'number') {
        out['model_abstain'] = { pool_size: ab['pool_size'], asks: ab['asks'] }
      }
    }
    // 低置信 top-k（引擎只在有模型信号时给）：最多 5 条，ref/label 有界，score 原样。
    if (Array.isArray(raw['top_k'])) {
      const picks = (raw['top_k'] as unknown[]).filter(isObj).slice(0, 5).map((p) => ({
        ref: typeof p['ref'] === 'string' ? clip(p['ref'], 24) : '',
        label: typeof p['label'] === 'string' ? clip(p['label'], 40) : '',
        score: typeof p['score'] === 'number' ? p['score'] : 0,
      })).filter((p) => p.ref !== '')
      if (picks.length > 0) out['top_k'] = picks
    }
    if (isObj(raw['observation'])) {
      const ob = raw['observation']
      if (typeof ob['pool_size'] === 'number' && typeof ob['forbidden'] === 'number' && typeof ob['empty_labels'] === 'number') {
        out['observation'] = { pool_size: ob['pool_size'], forbidden: ob['forbidden'], empty_labels: ob['empty_labels'] }
      }
    }
    // 现场定位键（期望页 / 值需求 / 落空点名）：引擎只在对应情形给，缺键 = 桥不补。
    // 文本按桥界裁剪；对象按固定键重建（三键全在 / missed:true 才透出），形状恒为紧凑形。
    if (typeof raw['expect_url'] === 'string') out['expect_url'] = clip(raw['expect_url'], BRIDGE_HANDOFF_CAPS.expectUrlMaxChars)
    if (isObj(raw['needs_value'])) {
      const need = raw['needs_value']
      if (typeof need['target'] === 'string' && typeof need['key'] === 'string' && typeof need['ref'] === 'string') {
        out['needs_value'] = {
          target: clip(need['target'], BRIDGE_HANDOFF_CAPS.needsValueItemMaxChars),
          key: clip(need['key'], BRIDGE_HANDOFF_CAPS.needsValueItemMaxChars),
          ref: clip(need['ref'], BRIDGE_HANDOFF_CAPS.needsValueItemMaxChars),
        }
      }
    }
    if (isObj(raw['resume_hint']) && raw['resume_hint']['missed'] === true && typeof raw['resume_hint']['hint'] === 'string') {
      out['resume_hint'] = {
        hint: clip(raw['resume_hint']['hint'], BRIDGE_HANDOFF_CAPS.resumeHintMaxChars),
        missed: true,
      }
    }
    // 现场事实三项（账本 / 禁选 / 池窗口）：引擎投影已按表界有界化，桥面原样透传、不裁剪；
    // 形状校验在 liftedHandoffFacts（畸形行/半截对象不进投影，桥不补键）。
    const lifted = liftedHandoffFacts(raw)
    for (const k of ['ledger', 'forbidden', 'pool_window'] as const) {
      if (lifted[k] !== undefined) out[k] = lifted[k]
    }
    if (typeof raw['goal_digest'] === 'string') out['goal_digest'] = clip(raw['goal_digest'], BRIDGE_HANDOFF_CAPS.goalDigestMaxChars)
    if (typeof raw['url'] === 'string') out['url'] = clip(raw['url'], BRIDGE_HANDOFF_CAPS.urlMaxChars)
    // 结束态可见性（evidence-only）：无完成信号声明 = 显式 null；无低置信票 = 键不出现。
    if (raw['final_signal'] === null) out['final_signal'] = null
    else if (typeof raw['final_signal'] === 'string') out['final_signal'] = clip(raw['final_signal'], BRIDGE_HANDOFF_CAPS.finalSignalMaxChars)
    if (typeof raw['signal_source'] === 'string') {
      out['signal_source'] = clip(raw['signal_source'], BRIDGE_HANDOFF_CAPS.signalSourceMaxChars)
    }
    if (isObj(raw['policy_refused'])) {
      const p = raw['policy_refused']
      if (typeof p['key'] === 'string' && typeof p['requested'] === 'string' && p['effective'] === 'denied') {
        out['policy_refused'] = {
          key: clip(p['key'], BRIDGE_HANDOFF_CAPS.policyRefusedKeyMaxChars),
          requested: clip(p['requested'], BRIDGE_HANDOFF_CAPS.policyRefusedRequestedMaxChars),
          effective: 'denied',
        }
      }
    }
    if (typeof raw['abstain_reason'] === 'string') {
      out['abstain_reason'] = clip(raw['abstain_reason'], BRIDGE_HANDOFF_CAPS.abstainReasonMaxChars)
    }
    if (Array.isArray(raw['unblock_actions'])) {
      const actions = raw['unblock_actions'].filter(isObj).slice(0, BRIDGE_HANDOFF_CAPS.unblockActionsMaxItems).map((a) => {
        const args: Record<string, string> = {}
        if (isObj(a['args']) && typeof a['args']['value'] === 'string') {
          args['value'] = clip(a['args']['value'], BRIDGE_HANDOFF_CAPS.unblockActionArgsMaxChars)
        }
        return {
          cmd: clip(typeof a['cmd'] === 'string' ? a['cmd'] : '', BRIDGE_HANDOFF_CAPS.unblockActionCmdMaxChars),
          args,
        }
      })
      if (actions.length > 0) out['unblock_actions'] = actions
    }
    if (isObj(raw['precondition_named'])) {
      const p = raw['precondition_named']
      if (typeof p['name'] === 'string' && typeof p['evidence'] === 'string') {
        out['precondition_named'] = {
          name: clip(p['name'], BRIDGE_HANDOFF_CAPS.preconditionNameMaxChars),
          evidence: clip(p['evidence'], BRIDGE_HANDOFF_CAPS.preconditionEvidenceMaxChars),
        }
      }
    }
    if (Array.isArray(raw['weak_picks'])) {
      const picks = raw['weak_picks'].filter(isObj).slice(0, BRIDGE_HANDOFF_CAPS.weakPicksMax).map((p) => {
        const row: Record<string, unknown> = {}
        if (typeof p['step'] === 'number') row['step'] = p['step']
        if (typeof p['target'] === 'string') row['target'] = clip(p['target'], BRIDGE_HANDOFF_CAPS.weakPickTargetMaxChars)
        if (typeof p['conf'] === 'number') row['conf'] = p['conf']
        if (typeof p['picked_by'] === 'string') row['picked_by'] = clip(p['picked_by'], BRIDGE_HANDOFF_CAPS.weakPickPickedByMaxChars)
        return row
      })
      if (picks.length > 0) out['weak_picks'] = picks
    }
    const why = isObj(raw['why_stuck']) ? raw['why_stuck'] : undefined
    if (why !== undefined && typeof why['summary'] === 'string') out['summary'] = clip(why['summary'], BRIDGE_HANDOFF_CAPS.summaryMaxChars)
    if (Array.isArray(raw['what_would_unblock'])) {
      out['what_would_unblock'] = raw['what_would_unblock']
        .filter((x): x is string => typeof x === 'string')
        .slice(0, BRIDGE_HANDOFF_CAPS.unblockMaxItems)
        .map((s) => clip(s, BRIDGE_HANDOFF_CAPS.unblockItemMaxChars))
    }
    if (isObj(raw['evidence_refs'])) {
      const refs: Record<string, unknown> = {}
      for (const k of ['screenshot', 'dom', 'pool_snapshot', 'observe'] as const) {
        if (typeof raw['evidence_refs'][k] === 'string') refs[k] = raw['evidence_refs'][k]
      }
      if (Object.keys(refs).length > 0) out['evidence_refs'] = refs
    }
    return Object.keys(out).length > 0 ? out : undefined
  }

  /** drive_command 的单行回执（command_result/error）有界投影：ok/code/reason + 少量事实键。 */
  /** consult 的有界投影（kind 闭集 = attest + RESCUE_KINDS，v1 另有 login_wall；六字段同形）。 */
  private driveConsult(raw: unknown): Record<string, unknown> | undefined {
    if (!isObj(raw)) return undefined
    const kind = raw['kind'] === 'attest' || raw['kind'] === 'login_wall' ? raw['kind'] : undefined
    if (typeof raw['id'] !== 'string' || kind === undefined) return undefined
    if (typeof raw['question_digest'] !== 'string' || typeof raw['evidence'] !== 'string') return undefined
    if (typeof raw['deadline_ms'] !== 'number' || !Array.isArray(raw['answer_set'])) return undefined
    const answerSet = raw['answer_set'].filter((x): x is string => typeof x === 'string')
    return {
      id: clip(raw['id'], BRIDGE_EVIDENCE_CONSULT_CAPS.idMaxChars), kind,
      question_digest: clip(raw['question_digest'], BRIDGE_EVIDENCE_CONSULT_CAPS.questionDigestMaxChars),
      answer_set: answerSet.slice(0, BRIDGE_EVIDENCE_CONSULT_CAPS.answerSetMaxItems),
      deadline_ms: raw['deadline_ms'],
      evidence: clip(raw['evidence'], BRIDGE_EVIDENCE_CONSULT_CAPS.evidenceMaxChars),
    }
  }

  /** 声明式意图事实的有界投影（只有 status + constraints 行；无声明不出现）。 */
  private driveIntent(raw: unknown): Record<string, unknown> | undefined {
    if (!isObj(raw)) return undefined
    const status = raw['status']
    if (status !== 'enforced' && status !== 'violated' && status !== 'undecidable') return undefined
    if (!Array.isArray(raw['constraints'])) return undefined
    const rows: Array<Record<string, unknown>> = []
    for (const item of raw['constraints']) {
      if (rows.length >= BRIDGE_EVIDENCE_SUMMARY_CAPS.intentMaxItems) break
      if (!isObj(item) || typeof item['key'] !== 'string' || typeof item['status'] !== 'string') continue
      const next = {
        key: clip(item['key'], BRIDGE_EVIDENCE_SUMMARY_CAPS.intentKeyMaxChars),
        status: clip(item['status'], 20),
        requested: typeof item['requested'] === 'string' ? clip(item['requested'], BRIDGE_EVIDENCE_SUMMARY_CAPS.intentRequestedMaxChars) : '',
        observed: typeof item['observed'] === 'string' ? clip(item['observed'], BRIDGE_EVIDENCE_SUMMARY_CAPS.intentObservedMaxChars) : null,
        ...(typeof item['reason'] === 'string' ? { reason: clip(item['reason'], BRIDGE_EVIDENCE_SUMMARY_CAPS.intentReasonMaxChars) } : {}),
      }
      if (Buffer.byteLength(JSON.stringify({ status, constraints: [...rows, next] }), 'utf8') > 600) break
      rows.push(next)
    }
    return { status, constraints: rows }
  }

  private driveCommandSummary(raw: unknown): Record<string, unknown> | undefined {
    if (!isObj(raw)) return undefined
    const out: Record<string, unknown> = {}
    if (raw['ok'] === true || raw['ok'] === false) out['ok'] = raw['ok']
    if (typeof raw['code'] === 'string') out['code'] = clip(raw['code'], 60)
    if (typeof raw['reason'] === 'string') out['reason'] = clip(raw['reason'], 300)
    if (typeof raw['answer'] === 'string') out['answer'] = clip(raw['answer'], 40)
    for (const k of ['resumed', 'skipped', 'closed', 'finished', 'signal_held'] as const) {
      if (raw[k] === true || raw[k] === false) out[k] = raw[k]
    }
    if (typeof raw['proof'] === 'string') out['proof'] = clip(raw['proof'], 20)
    return Object.keys(out).length > 0 ? out : undefined
  }

  /**
   * driveClose 的 pilot_end 摘要（有界白名单；不回落盘路径以外的敏感键）。
   *
   * 摘要里的计数（`failed_asks`）、缓存命中（`cache`）、驱动身份（`driver`/`stop_code`）、
   * 现场键（`expect_url`）与异常路径的 `code`/`reason`/`last_error` 都是「这一轮怎么结束
   * 的」事实——缺它们时 Agent 只能从 `ok` 反推。`cache` 固定只投影 `hits`/`misses` 两键。
   */
  private driveSummary(raw: unknown): Record<string, unknown> | undefined {
    if (!isObj(raw)) return undefined
    const out: Record<string, unknown> = {}
    for (const k of ['ok', 'verified', 'pilot', 'attached', 'aborted'] as const) {
      if (raw[k] === true || raw[k] === false) out[k] = raw[k]
    }
    if (typeof raw['driver'] === 'string') out['driver'] = clip(raw['driver'], BRIDGE_EVIDENCE_SUMMARY_CAPS.driverMaxChars)
    if (typeof raw['proof'] === 'string') out['proof'] = clip(raw['proof'], BRIDGE_EVIDENCE_SUMMARY_CAPS.proofMaxChars)
    if (typeof raw['stop_code'] === 'string') out['stop_code'] = clip(raw['stop_code'], BRIDGE_EVIDENCE_SUMMARY_CAPS.stopCodeMaxChars)
    for (const k of ['steps', 'max_steps', 'conf_floor', 'model_asks', 'rule_picks', 'model_picks',
      'handoffs', 'fallbacks', 'failed_asks', 'retries', 'abstains', 'precondition_named'] as const) {
      if (typeof raw[k] === 'number') out[k] = raw[k]
    }
    if (typeof raw['supervision'] === 'string') {
      out['supervision'] = clip(raw['supervision'], BRIDGE_EVIDENCE_SUMMARY_CAPS.supervisionMaxChars)
    }
    const degraded = this.driveDegraded(raw['degraded'])
    if (degraded !== undefined) out['degraded'] = degraded
    const intent = this.driveIntent(raw['intent'])
    if (intent !== undefined) out['intent'] = intent
    const effective = raw['effective_policy']
    if (isObj(effective)) {
      const risk = isObj(effective['risk']) ? effective['risk'] : {}
      const completion = isObj(effective['completion']) ? effective['completion'] : {}
      const drift = isObj(effective['drift']) ? effective['drift'] : {}
      const budget = isObj(effective['budget']) ? effective['budget'] : {}
      const escalation = isObj(effective['escalation']) ? effective['escalation'] : {}
      const compact = {
        risk: {
          destructive: risk['destructive'] === 'waiver' ? 'waiver' : 'deny',
          waiver_count: typeof risk['waiver_count'] === 'number' ? risk['waiver_count'] : 0,
        },
        completion: { attest: completion['attest'] === true },
        drift: { audit_every_n: typeof drift['audit_every_n'] === 'number' ? drift['audit_every_n'] : null },
        budget: { max_steps: typeof budget['max_steps'] === 'number' ? budget['max_steps'] : null },
        escalation: { on_provider_down: escalation['on_provider_down'] === 'handoff' ? 'handoff' : 'stop' },
      }
      if (JSON.stringify(compact).length <= BRIDGE_EVIDENCE_SUMMARY_CAPS.effectivePolicyMaxChars) out['effective_policy'] = compact
    }
    const cache = raw['cache']
    if (isObj(cache)) {
      const bounded: Record<string, number> = {}
      for (const k of ['hits', 'misses'] as const) {
        if (typeof cache[k] === 'number') bounded[k] = cache[k]
      }
      if (Object.keys(bounded).length === BRIDGE_EVIDENCE_SUMMARY_CAPS.cacheKeys) out['cache'] = bounded
    }
    if (typeof raw['url'] === 'string') out['url'] = clip(raw['url'], BRIDGE_EVIDENCE_SUMMARY_CAPS.urlMaxChars)
    if (typeof raw['out_dir'] === 'string') out['out_dir'] = clip(raw['out_dir'], BRIDGE_EVIDENCE_SUMMARY_CAPS.outDirMaxChars)
    if (typeof raw['expect_url'] === 'string') out['expect_url'] = clip(raw['expect_url'], BRIDGE_EVIDENCE_SUMMARY_CAPS.expectUrlMaxChars)
    if (typeof raw['code'] === 'string') out['code'] = clip(raw['code'], BRIDGE_EVIDENCE_SUMMARY_CAPS.codeMaxChars)
    if (typeof raw['reason'] === 'string') out['reason'] = clip(raw['reason'], BRIDGE_EVIDENCE_SUMMARY_CAPS.reasonMaxChars)
    if (typeof raw['last_error'] === 'string') out['last_error'] = clip(raw['last_error'], BRIDGE_EVIDENCE_SUMMARY_CAPS.lastErrorMaxChars)
    return Object.keys(out).length > 0 ? out : undefined
  }

  /**
   * `started` 块/事件的有界投影（`drive` 首轮顶层 `started` 与 `events[]` 的
   * type:"started" 行共用一份）：附着与否、落在哪一页、证据目录、期望页与被排除 frame。
   * 引擎给才有、桥不补键；`frames_excluded` 复用交接块同一份有界投影。
   */
  private driveStarted(raw: unknown): Record<string, unknown> | undefined {
    if (!isObj(raw)) return undefined
    const out: Record<string, unknown> = {}
    if (raw['ok'] === true || raw['ok'] === false) out['ok'] = raw['ok']
    if (raw['attached'] === true) out['attached'] = true
    if (typeof raw['url'] === 'string' && raw['url'] !== '') out['url'] = clip(raw['url'], BRIDGE_EVIDENCE_STARTED_CAPS.urlMaxChars)
    if (typeof raw['out_dir'] === 'string' && raw['out_dir'] !== '') out['out_dir'] = clip(raw['out_dir'], BRIDGE_EVIDENCE_STARTED_CAPS.outDirMaxChars)
    if (typeof raw['expect_url'] === 'string' && raw['expect_url'] !== '') out['expect_url'] = clip(raw['expect_url'], BRIDGE_EVIDENCE_STARTED_CAPS.expectUrlMaxChars)
    const frames = this.frameExclusions(raw['frames_excluded'])
    if (frames !== undefined) out['frames_excluded'] = frames
    if (typeof raw['code'] === 'string') out['code'] = clip(raw['code'], BRIDGE_EVIDENCE_STARTED_CAPS.codeMaxChars)
    if (typeof raw['reason'] === 'string') out['reason'] = clip(raw['reason'], BRIDGE_EVIDENCE_STARTED_CAPS.reasonMaxChars)
    return Object.keys(out).length > 0 ? out : undefined
  }

  /** 驾驶事件有界投影（≤20 条；每字段 clip；不回池/候选/DOM）。 */
  private driveEvents(raw: unknown): Array<Record<string, unknown>> | undefined {
    if (!Array.isArray(raw)) return undefined
    return raw.slice(0, 20).map((entry) => {
      const e = isObj(entry) ? entry : {}
      const out: Record<string, unknown> = {}
      if (typeof e['type'] === 'string') out['type'] = clip(e['type'], 40)
      if (typeof e['step'] === 'number') out['step'] = e['step']
      if (typeof e['stop_code'] === 'string') out['stop_code'] = clip(e['stop_code'], 40)
      if (typeof e['op'] === 'string') out['op'] = clip(e['op'], 20)
      if (typeof e['target'] === 'string') out['target'] = clip(e['target'], 120)
      if (e['ok'] === true || e['ok'] === false) out['ok'] = e['ok']
      if (e['changed'] === true || e['changed'] === false) out['changed'] = e['changed']
      if (typeof e['url'] === 'string') out['url'] = clip(e['url'], 300)
      if (typeof e['conf'] === 'number') out['conf'] = e['conf']
      // `started` 证据的被排除 frame 走同一份有界投影（引擎给才出现）。
      const frames = this.frameExclusions(e['frames_excluded'])
      if (frames !== undefined) out['frames_excluded'] = frames
      // `started` 行的现场三件套（引擎给才出现）：附着模式、证据目录、期望页子串。
      // 与顶层 `started` 块同一投影、同一组 cap——同一事实在两处不会长出两种界。
      if (e['type'] === 'started') {
        const started = this.driveStarted(e)
        for (const key of ['attached', 'out_dir', 'expect_url'] as const) {
          if (started?.[key] !== undefined) out[key] = started[key]
        }
      }
      // `handoff` 事件携带**完整交接块**（pilot 自己在停驶时发的 unsolicited 行）；
      // 只留白名单会把 Agent 最需要的停因事实整块丢掉——与顶层 `handoff` 同一投影。
      if (e['type'] === 'handoff') {
        const handoff = this.driveHandoff(e['handoff'])
        if (handoff !== undefined) out['handoff'] = handoff
      }
      return out
    })
  }

  private async closeSessionOp(state: SessionState): Promise<SessionToolResult> {
    const summary = await this.closeSession(state.id, 'closed')
    return {
      ok: true,
      op: 'close',
      session_id: state.id,
      closed: true,
      requests: summary.requests,
      actions: summary.actions,
      duration_ms: summary.duration_ms,
      urls: summary.urls,
      evidence_dir: summary.evidence_dir,
      ...(summary.record === undefined ? {} : { record: summary.record }),
      next: summary.record === undefined
        ? ['sessions are gone; evidence dir kept for inspection']
        : [`amber session export --record ${summary.record} --id <appId>  (then: amber apps check <appId>)`],
    }
  }

  /**
   * P0-B：`config_error` 的结构化逐字段问题（有才出，逐项有界）。
   *
   * 两个来源共用本键：会话 `extract` 的 `fields` 闭集（对象项 `field`/`kind`/`raw`/`attr`/`value`）
   * 与 `signal`/`waitFor` 的形状校验（字符串项）。桥不重算、不补默认值——引擎不给 ⇒ 整键不出现，
   * 失败面既有键集逐字节不变。`reason` 是给人读的整句，`problems` 是给机器/模型逐字段定位的。
   */
  private errorProblems(raw: unknown): Array<string | Record<string, unknown>> | undefined {
    if (!Array.isArray(raw) || raw.length === 0) return undefined
    const out: Array<string | Record<string, unknown>> = []
    for (const item of raw.slice(0, PROBLEMS_MAX_ITEMS)) {
      if (typeof item === 'string') {
        out.push(clip(item, PROBLEM_TEXT_MAX_CHARS))
        continue
      }
      if (!isObj(item)) continue
      const row: Record<string, unknown> = {}
      for (const k of ['field', 'kind', 'raw', 'attr'] as const) {
        if (typeof item[k] === 'string') row[k] = clip(item[k], PROBLEM_FIELD_MAX_CHARS)
      }
      const value = item['value']
      if (typeof value === 'string') row['value'] = clip(value, PROBLEM_FIELD_MAX_CHARS)
      else if (typeof value === 'number' || typeof value === 'boolean' || value === null) row['value'] = value
      if (Object.keys(row).length === 0) continue
      out.push(row)
    }
    return out.length === 0 ? undefined : out
  }

  /**
   * 就绪判档（`readiness`）的**有界透传**：引擎给才有（池非空 = 缺键）。
   *
   * 两种口径并存：`document_state`/`elements`/`verdict`（`loading|empty`）是**已发布的兼容
   * 契约**，键与值域一字不动；`pool_verdict`（四档）+ `evidence` + `hint` 是新引擎的增量事实
   * （旧引擎缺 key = 桥不补）。桥不重算判据：闭集外的值按缺键处理、`evidence` 只留登记的事实
   * （`settle_sensor:"unavailable"` = 传感器读不到，此时 `settle_timed_out` **不表示页面在变**）、
   * `hint` 截到契约上限。
   */
  private readinessEvidence(raw: unknown): Record<string, unknown> | undefined {
    if (!isObj(raw)) return undefined
    const documentState = raw['document_state']
    const verdict = raw['verdict']
    if (!(BRIDGE_EVIDENCE_READINESS_DOCUMENTSTATES as readonly unknown[]).includes(documentState)) return undefined
    if (!(BRIDGE_EVIDENCE_READINESS_VERDICTS as readonly unknown[]).includes(verdict)) return undefined
    const out: Record<string, unknown> = {}
    out['document_state'] = documentState
    const elements = Number(raw['elements'])
    if (Number.isFinite(elements)) out['elements'] = Math.max(0, Math.round(elements))
    out['verdict'] = verdict
    // 四档判档是新引擎的增量事实：旧引擎缺 key = 桥不补、也不因此丢掉整块兼容口径。
    const poolVerdict = raw['pool_verdict']
    if ((BRIDGE_EVIDENCE_READINESS_POOLVERDICTS as readonly unknown[]).includes(poolVerdict)) {
      out['pool_verdict'] = poolVerdict
    }
    const evidence = this.readinessFacts(raw['evidence'])
    if (evidence !== undefined) out['evidence'] = evidence
    if (typeof raw['hint'] === 'string' && raw['hint'] !== '') {
      out['hint'] = clip(raw['hint'], BRIDGE_EVIDENCE_READINESS_CAPS.hintMaxChars)
    }
    return out
  }

  /** `readiness.evidence` 的字段白名单（键名与引擎 `_poolReadiness` 的 evidence 一一对应）。 */
  private readinessFacts(raw: unknown): Record<string, unknown> | undefined {
    if (!isObj(raw)) return undefined
    const readyState = raw['ready_state']
    if (!(BRIDGE_EVIDENCE_READINESS_DOCUMENTSTATES as readonly unknown[]).includes(readyState)) return undefined
    const facts: Record<string, unknown> = { ready_state: readyState }
    const settled = raw['settled']
    facts['settled'] = typeof settled === 'boolean' ? settled : null
    facts['settle_timed_out'] = raw['settle_timed_out'] === true
    for (const key of ['pool_size', 'waited_ms', 'budget_ms'] as const) {
      const n = Number(raw[key])
      if (Number.isFinite(n)) facts[key] = Math.max(0, Math.round(n))
    }
    const sniff = raw['sniff']
    if (isObj(sniff)) {
      const row: Record<string, number> = {}
      for (const key of ['admitted', 'focusable', 'aria', 'frames', 'body_text'] as const) {
        const n = Number((sniff as Record<string, unknown>)[key])
        if (Number.isFinite(n)) row[key] = Math.max(0, Math.round(n))
      }
      facts['sniff'] = row
    }
    const sensor = raw['settle_sensor']
    if ((BRIDGE_EVIDENCE_READINESS_SETTLESENSORS as readonly unknown[]).includes(sensor)) facts['settle_sensor'] = sensor
    return facts
  }

  /**
   * 内建被换的现场读数（`environment`）的有界透传：只有引擎探测到被换时才出现（全部原生 =
   * 缺键）；名字逐项截断、条数封顶。`source` 是原生来源档（snapshot/global/none）。
   */
  private environmentEvidence(raw: unknown): Record<string, unknown> | undefined {
    if (!isObj(raw) || raw['probed'] !== true) return undefined
    const source = raw['source']
    if (!(BRIDGE_EVIDENCE_ENVIRONMENT_SOURCES as readonly unknown[]).includes(source)) return undefined
    const listed = Array.isArray(raw['builtins_clobbered']) ? raw['builtins_clobbered'] : []
    const names = listed
      .filter((name): name is string => typeof name === 'string' && name !== '')
      .slice(0, BRIDGE_EVIDENCE_ENVIRONMENT_CAPS.clobberedMaxItems)
      .map((name) => clip(name, BRIDGE_EVIDENCE_ENVIRONMENT_CAPS.clobberedNameMaxChars))
    if (names.length === 0) return undefined
    const out: Record<string, unknown> = {}
    out['builtins_clobbered'] = names
    out['probed'] = true
    out['source'] = source
    return out
  }

  /**
   * 帧级传输失败事实（`attention`）的有界透传：主因 `kind` 按闭集过滤；逐帧行 ≤ 契约上限，
   * `pass`/`error_name`/`message_head` 各自截断。无失败 = 缺键（健康路径逐字节不变）。
   */
  private attentionEvidence(raw: unknown): Record<string, unknown> | undefined {
    if (!isObj(raw)) return undefined
    const kind = raw['kind']
    if (!(BRIDGE_EVIDENCE_ATTENTION_KINDS as readonly unknown[]).includes(kind)) return undefined
    const listed = Array.isArray(raw['frame_failures']) ? raw['frame_failures'] : []
    const rows: Array<Record<string, unknown>> = []
    for (const item of listed) {
      if (rows.length >= BRIDGE_EVIDENCE_ATTENTION_CAPS.frameFailuresMax) break
      if (!isObj(item)) continue
      const frame = Number(item['frame'])
      if (!Number.isFinite(frame)) continue
      const row: Record<string, unknown> = { frame: Math.max(0, Math.round(frame)) }
      for (const key of ['pass', 'error_name'] as const) {
        if (typeof item[key] === 'string' && item[key] !== '') {
          row[key] = clip(item[key] as string, key === 'pass'
            ? BRIDGE_EVIDENCE_ATTENTION_CAPS.passMaxChars : BRIDGE_EVIDENCE_ATTENTION_CAPS.errorNameMaxChars)
        }
      }
      if (typeof item['kind'] === 'string') row['kind'] = clip(item['kind'], 40)
      if (typeof item['message_head'] === 'string' && item['message_head'] !== '') {
        row['message_head'] = clip(item['message_head'], BRIDGE_EVIDENCE_ATTENTION_CAPS.messageHeadMaxChars)
      }
      rows.push(row)
    }
    if (rows.length === 0) return undefined
    const out: Record<string, unknown> = {}
    out['kind'] = kind
    out['frame_failures'] = rows
    return out
  }

  /**
   * `explore` 证据块的有界透传（白名单与 cap 的唯一出处 = `SESSION_EVIDENCE_CAP_TABLE.explore`
   * 的生成物）。
   *
   * 三个不许：不重算建议（`next`/`suggested` 原样过界）、不发明行（引擎没给 `hints` 就空数组，
   * 绝不从 label 拼一个"像地址"的串）、不补键（引擎缺字段 = 桥缺键）。`ref` 只是与池/suggested
   * 对账的锚（address:false）；可执行的只有 `hints`。
   */
  private exploreEvidence(raw: unknown): Record<string, unknown> | undefined {
    if (!isObj(raw)) return undefined
    const out: Record<string, unknown> = {}
    if (typeof raw['url'] === 'string') out['url'] = clip(raw['url'], BRIDGE_EVIDENCE_EXPLORE_CAPS.urlMaxChars)
    const pageRoute = raw['page_route']
    if ((BRIDGE_EVIDENCE_EXPLORE_PAGEROUTES as readonly unknown[]).includes(pageRoute)) out['page_route'] = pageRoute
    const wall = raw['wall']
    if (isObj(wall)) {
      out['wall'] = {
        host: clip(typeof wall['host'] === 'string' ? wall['host'] : '', BRIDGE_EVIDENCE_EXPLORE_CAPS.wallHostMaxChars),
        path: clip(typeof wall['path'] === 'string' ? wall['path'] : '', BRIDGE_EVIDENCE_EXPLORE_CAPS.wallPathMaxChars),
      }
    }
    const pool = raw['pool']
    if (isObj(pool)) {
      const count = (value: unknown): number => (Number.isFinite(Number(value)) ? Math.max(0, Math.round(Number(value))) : 0)
      out['pool'] = {
        size: count(pool['size']),
        visible_interactive: count(pool['visible_interactive']),
        out_of_window_total: count(pool['out_of_window_total']),
        dedup_dropped: count(pool['dedup_dropped']),
      }
    }
    const rows: Array<Record<string, unknown>> = []
    for (const item of Array.isArray(raw['candidates']) ? raw['candidates'] : []) {
      if (rows.length >= BRIDGE_EVIDENCE_EXPLORE_CAPS.candidatesMaxItems) break
      if (!isObj(item)) continue
      const hints = (Array.isArray(item['hints']) ? item['hints'] : [])
        .filter((hint): hint is string => typeof hint === 'string' && hint !== '')
        .slice(0, BRIDGE_EVIDENCE_EXPLORE_CAPS.hintsPerCandidate)
        .map((hint) => clip(hint, BRIDGE_EVIDENCE_EXPLORE_CAPS.hintMaxChars))
      const route = item['route_class']
      rows.push({
        ref: clip(typeof item['ref'] === 'string' ? item['ref'] : '', BRIDGE_EVIDENCE_EXPLORE_CAPS.refMaxChars),
        tag: clip(typeof item['tag'] === 'string' ? item['tag'] : '', BRIDGE_EVIDENCE_EXPLORE_CAPS.tagMaxChars),
        ...(typeof item['label'] === 'string' && item['label'] !== ''
          ? { label: clip(item['label'], BRIDGE_EVIDENCE_EXPLORE_CAPS.labelMaxChars) } : {}),
        ...(typeof item['role'] === 'string' && item['role'] !== ''
          ? { role: clip(item['role'], BRIDGE_EVIDENCE_EXPLORE_CAPS.roleMaxChars) } : {}),
        ...(typeof item['href'] === 'string' && item['href'] !== ''
          ? { href: clip(item['href'], BRIDGE_EVIDENCE_EXPLORE_CAPS.hrefMaxChars) } : {}),
        ...((BRIDGE_EVIDENCE_EXPLORE_ROUTECLASSES as readonly unknown[]).includes(route)
          ? { route_class: route } : {}),
        hints,
      })
    }
    out['candidates'] = rows
    const total = Number(raw['candidates_total'])
    if (Number.isFinite(total)) out['candidates_total'] = Math.max(0, Math.round(total))
    if (typeof raw['truncated'] === 'boolean') out['truncated'] = raw['truncated']
    const suggested = raw['suggested']
    if (suggested === null) out['suggested'] = null
    else if (isObj(suggested) && typeof suggested['ref'] === 'string') {
      out['suggested'] = {
        ref: clip(String(suggested['ref']), BRIDGE_EVIDENCE_EXPLORE_CAPS.refMaxChars),
        hints: (Array.isArray(suggested['hints']) ? suggested['hints'] : [])
          .filter((hint): hint is string => typeof hint === 'string' && hint !== '')
          .slice(0, BRIDGE_EVIDENCE_EXPLORE_CAPS.hintsPerCandidate)
          .map((hint) => clip(hint, BRIDGE_EVIDENCE_EXPLORE_CAPS.hintMaxChars)),
        ...(suggested['via'] === 'rule' ? { via: 'rule' as const } : {}),
      }
    }
    const frames = (Array.isArray(raw['frames_excluded']) ? raw['frames_excluded'] : [])
      .filter(isObj)
      .slice(0, BRIDGE_EVIDENCE_EXPLORE_CAPS.framesExcludedMaxItems)
      .map((frame) => ({
        origin: clip(typeof frame['origin'] === 'string' ? frame['origin'] : '',
          BRIDGE_EVIDENCE_EXPLORE_CAPS.frameExcludedOriginMaxChars),
        index: Number.isFinite(Number(frame['index'])) ? Math.max(0, Math.round(Number(frame['index']))) : 0,
      }))
    if (frames.length > 0) out['frames_excluded'] = frames
    if (typeof raw['final_signal_held'] === 'boolean') out['final_signal_held'] = raw['final_signal_held']
    if (typeof raw['repeat'] === 'boolean') out['repeat'] = raw['repeat']
    if (typeof raw['digest'] === 'string') out['digest'] = clip(raw['digest'], BRIDGE_EVIDENCE_EXPLORE_CAPS.digestMaxChars)
    if (Array.isArray(raw['next'])) {
      out['next'] = raw['next']
        .filter((line): line is string => typeof line === 'string' && line !== '')
        .slice(0, BRIDGE_EVIDENCE_EXPLORE_CAPS.nextMaxItems)
        .map((line) => clip(line, BRIDGE_EVIDENCE_EXPLORE_CAPS.nextMaxChars))
    }
    const attention = this.attentionEvidence(raw['attention'])
    if (attention !== undefined) out['attention'] = attention
    return out
  }

  private engineFailure(response: Record<string, unknown>, op: string): SessionToolResult {
    const ambiguity = this.ambiguityEvidence(response['ambiguity'])
    // A4：落空判别证据（引擎有才有；act 的 target_not_found 路径）。其它 op 的失败不带它。
    const diagnostics = this.missDiagnosticsEvidence(response['diagnostics'])
    // F6：歧义/落空的宽扫回传（引擎有才有——只在这两个停因出现；其它 op/停因缺键形状不变）。
    const wide = this.wideScanEvidence(response['wide_scan'])
    // P0-B：逐字段结构化问题（extract 的 fields 闭集 / 信号形状；引擎有才有）。
    const problems = this.errorProblems(response['problems'])
    return {
      ok: false,
      op,
      code: typeof response['code'] === 'string' ? response['code'] : 'engine_error',
      reason: typeof response['reason'] === 'string' ? clip(response['reason'], 1000) : '',
      // C2：引擎的机器可读错误标记原样透传（闭集见 BRIDGE_SESSION_ERROR_VALUES；传输失败两值
      // 是「失败必须可见」的一部分——把 `page_builtins_clobbered` 洗成裸 code 会让调用方
      // 把「页面把内建换了」误当成目标写错。其它失败面不设置 ⇒ 键集与之前逐字节一致）。桥不重算/不补键。
      ...((BRIDGE_SESSION_ERROR_VALUES as readonly unknown[]).includes(response['error'])
        ? { error: response['error'] as string } : {}),
      session_alive: true,
      ...(problems === undefined ? {} : { problems }),
      ...(ambiguity === undefined ? {} : { ambiguity }),
      ...(diagnostics === undefined ? {} : { diagnostics }),
      // 形状判别提到顶层（与 diagnostics.shape_problem 同值）：agent 读失败面时"我写错了吗"
      // 与"页面有没有"是两件事，埋进 diagnostics 里常被跳过。键只在引擎给时出现。
      ...(diagnostics?.['shape_problem'] === undefined ? {} : { shape_problem: diagnostics['shape_problem'] }),
      ...(wide === undefined ? {} : { wide_scan: wide }),
      // 修复记忆提示（`--hint-memory` 默认 off，引擎给才有）。它只是**提示**：
      // 未自动执行、未解码成 ref；桥只做有界透传，不据此重发 act。
      ...(typeof response['remembered_hint'] === 'string' && response['remembered_hint'] !== ''
        ? { remembered_hint: clip(response['remembered_hint'], 200) } : {}),
    }
  }

  /**
   * A4：落空判别证据的**有界透传**（引擎有才有；不重算、不补键、不改语义）。
   *
   * 上限：`candidates` ≤3、`near` ≤3、`rejected` ≤2 行；每行 `ref`/`tag` ≤16、`label`/`why`
   * ≤40；`hint_shape` ≤32。缺键 = 引擎没提供，桥不发明（与 `ambiguityEvidence` 同一纪律）。
   * F72：`settle_timed_out`/`settle_waited_ms`（渲染可疑信号）与 `rescan.{waited_ms,pool_size}`
   * （显式重扫未命中事实）同样只透传、不改语义。
   */
  private missDiagnosticsEvidence(raw: unknown): Record<string, unknown> | undefined {
    if (!isObj(raw)) return undefined
    const out: Record<string, unknown> = {}
    if (typeof raw['target'] === 'string') out['target'] = raw['target']
    if (typeof raw['pool_size'] === 'number') out['pool_size'] = raw['pool_size']
    if (typeof raw['hint_shape'] === 'string') out['hint_shape'] = clip(raw['hint_shape'], BRIDGE_EVIDENCE_MISS_CAPS.hintShapeMaxChars)
    if (typeof raw['hint_len'] === 'number') out['hint_len'] = raw['hint_len']
    // 形状判别（引擎给才有）：kind 闭集 + 有界 reason/suggestion（≤200）。桥只裁剪不重算。
    const shape = raw['shape_problem']
    if (isObj(shape)) {
      const out_shape: Record<string, unknown> = {}
      const kind = shape['kind']
      // 闭集来自契约表（`SESSION_EVIDENCE_CAP_TABLE.miss.shapeProblemKinds`）的生成物——
      // 引擎新增类别时这里自动跟随，不会静默丢诊断。
      for (const k of BRIDGE_EVIDENCE_MISS_SHAPEPROBLEMKINDS) {
        if (kind === k) out_shape['kind'] = k
      }
      if (typeof shape['reason'] === 'string' && shape['reason'] !== '') out_shape['reason'] = clip(shape['reason'], 200)
      if (typeof shape['suggestion'] === 'string' && shape['suggestion'] !== '') out_shape['suggestion'] = clip(shape['suggestion'], 200)
      if (typeof out_shape['kind'] === 'string') out['shape_problem'] = out_shape
    }
    // F72：渲染可疑信号与显式重扫事实（引擎给才有；只透传）。
    if (raw['settle_timed_out'] === true) out['settle_timed_out'] = true
    if (typeof raw['settle_waited_ms'] === 'number') out['settle_waited_ms'] = raw['settle_waited_ms']
    if (isObj(raw['rescan'])) {
      const rs: Record<string, unknown> = {}
      if (typeof raw['rescan']['waited_ms'] === 'number') rs['waited_ms'] = raw['rescan']['waited_ms']
      if (typeof raw['rescan']['pool_size'] === 'number') rs['pool_size'] = raw['rescan']['pool_size']
      if (Object.keys(rs).length > 0) out['rescan'] = rs
    }
    const rows = (key: string, cap: number): Array<Record<string, unknown>> | undefined => {
      const list = raw[key]
      if (!Array.isArray(list)) return undefined
      return list.slice(0, cap).map((entry) => {
        const row = isObj(entry) ? entry : {}
        const projected: Record<string, unknown> = {}
        if (typeof row['ref'] === 'string') projected['ref'] = clip(row['ref'], BRIDGE_EVIDENCE_MISS_CAPS.refMaxChars)
        if (typeof row['tag'] === 'string') projected['tag'] = clip(row['tag'], BRIDGE_EVIDENCE_MISS_CAPS.tagMaxChars)
        if (typeof row['label'] === 'string') projected['label'] = clip(row['label'], BRIDGE_EVIDENCE_MISS_CAPS.labelMaxChars)
        if (typeof row['why'] === 'string') projected['why'] = clip(row['why'], BRIDGE_EVIDENCE_MISS_CAPS.whyMaxChars)
        return projected
      })
    }
    const candidates = rows('candidates', BRIDGE_EVIDENCE_MISS_CAPS.candidatesMax)
    if (candidates !== undefined) out['candidates'] = candidates
    const near = rows('near', BRIDGE_EVIDENCE_MISS_CAPS.nearMax)
    if (near !== undefined) out['near'] = near
    const rejected = rows('rejected', BRIDGE_EVIDENCE_MISS_CAPS.rejectedMax)
    if (rejected !== undefined) out['rejected'] = rejected
    return Object.keys(out).length > 0 ? out : undefined
  }

  /**
   * A2：`ambiguity` 证据的**有界透传**（引擎有才有；不重算、不补键、不改语义）。
   *
   * 上限与引擎侧同一张表：候选 ≤5 行、ref/tag/role ≤16、label/class/near ≤40、
   * suggested_hint ≤200（B 批：可容 4 段 `frame:` 链；与引擎 AMBIGUITY_HINT_MAX /
   * ElementView HINT_MAX_CHARS 同口径）、target ≤120；候选 additive `frame_origin`
   * 与 ElementView 的短标识同口径（≤60）。缺键 = 引擎没提供，桥不发明。
   */
  private ambiguityEvidence(raw: unknown): Record<string, unknown> | undefined {
    if (!isObj(raw)) return undefined
    const out: Record<string, unknown> = {}
    if (typeof raw['target'] === 'string') out['target'] = clip(raw['target'], 120)
    if (raw['source'] === 'pool' || raw['source'] === 'dom_fallback') out['source'] = raw['source']
    if (typeof raw['tier'] === 'number') out['tier'] = raw['tier']
    if (typeof raw['would_act_ref'] === 'string') out['would_act_ref'] = clip(raw['would_act_ref'], 16)
    if (typeof raw['candidates_total'] === 'number') out['candidates_total'] = raw['candidates_total']
    if (typeof raw['truncated'] === 'boolean') out['truncated'] = raw['truncated']
    if (Array.isArray(raw['candidates'])) {
      out['candidates'] = raw['candidates'].slice(0, 5).map((rawRow) => {
        const row = isObj(rawRow) ? rawRow : {}
        const projected: Record<string, unknown> = {}
        if (typeof row['ref'] === 'string') projected['ref'] = clip(row['ref'], 16)
        if (typeof row['tag'] === 'string') projected['tag'] = clip(row['tag'], 16)
        if (typeof row['role'] === 'string') projected['role'] = clip(row['role'], 16)
        if (typeof row['label'] === 'string') projected['label'] = clip(row['label'], 40)
        if (typeof row['class'] === 'string') projected['class'] = clip(row['class'], 40)
        if (typeof row['near'] === 'string') projected['near'] = clip(row['near'], 40)
        if (typeof row['frame'] === 'number') projected['frame'] = row['frame']
        // B 批：候选帧 origin（引擎有才出现；跨帧同名时区分是哪一帧）。
        if (typeof row['frame_origin'] === 'string') {
          // 桥面带窄于引擎界（120 → 60）：对齐引擎属可见变化，需单独成批（见契约表字段注释）。
          projected['frame_origin'] = clip(row['frame_origin'], BRIDGE_EVIDENCE_AMBIGUITY_CAPS.frameOriginMaxChars)
        }
        if (typeof row['same_label'] === 'boolean') projected['same_label'] = row['same_label']
        if (typeof row['suggested_hint'] === 'string') projected['suggested_hint'] = clip(row['suggested_hint'], 200)
        return projected
      })
    }
    return Object.keys(out).length > 0 ? out : undefined
  }

  /* ------------------------------------------------------------ 关闭 / 杀进程树 */

  private async closeSession(id: string, reason: string): Promise<{
    requests: number; actions: number; duration_ms: number; urls: string[]; evidence_dir: string; record?: string
  }> {
    const state = this.sessions.get(id)
    if (state === undefined) {
      throw new SessionToolError('session_not_found', `no live session ${JSON.stringify(id)}`)
    }
    this.sessions.delete(id)
    const started = Date.now()
    let summary: Record<string, unknown> = {}
    if (!state.dead && !state.closing) {
      state.closing = true
      try {
        summary = await this.request(state, { type: BRIDGE_OP_ENGINE_TYPE.close })
      } catch {
        // close 失败不影响"会话必须结束"：走 kill 树兜底。
      }
    }
    await this.terminate(state, 3_000)
    void reason
    return {
      requests: typeof summary['requests'] === 'number' ? summary['requests'] : state.requests,
      actions: typeof summary['actions'] === 'number' ? summary['actions'] : state.actions,
      duration_ms: typeof summary['duration_ms'] === 'number' ? summary['duration_ms'] : Date.now() - started,
      urls: Array.isArray(summary['urls']) ? (summary['urls'] as unknown[]).filter((u): u is string => typeof u === 'string') : [],
      evidence_dir: typeof summary['evidence_dir'] === 'string' ? summary['evidence_dir'] : path.join(this.evidenceRoot, state.id),
      ...(typeof summary['record'] === 'string' ? { record: summary['record'] } : {}),
    }
  }

  /** 等子进程自然退出；超时 → 杀整棵进程树（浏览器是孙进程，必须按树杀）。 */
  private async terminate(state: SessionState, graceMs = 3_000): Promise<void> {
    if (state.dead) {
      await Promise.race([state.exitPromise, Promise.resolve()])
      // 引擎是崩溃死的（不是我们杀的）：孙进程还在它的进程组里，组长没了组还在 → 仍要杀组。
      if (state.child.pid !== undefined) killGroup(state.child.pid)
      return
    }
    const exited = await Promise.race([
      state.exitPromise.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), graceMs)),
    ])
    if (exited) return
    await killTree(state.child)
    await Promise.race([state.exitPromise, new Promise<void>((resolve) => setTimeout(resolve, 2_000))])
  }
}

/**
 * 仍在世的引擎进程组（组长 pid）：spawn 时登记、exit 时移除。宿主退出兜底据此杀组——
 * 只 kill 不接管信号（不挂 SIGINT/SIGTERM，也不 unref 任何句柄）。
 */
const liveGroups = new Set<number>()
let exitGroupHookInstalled = false

/** 只杀进程组：pid = 组长（spawn detached）；ESRCH/EPERM（组已散/非组长）一律吞。 */
function killGroup(pid: number): void {
  if (process.platform === 'win32') return
  try { process.kill(-pid, 'SIGKILL') } catch { /* ESRCH/EPERM：组已不存在或不是组长 */ }
}

function trackGroup(pid: number | undefined): void {
  if (process.platform === 'win32' || pid === undefined) return
  liveGroups.add(pid)
  if (exitGroupHookInstalled) return
  exitGroupHookInstalled = true
  process.once('exit', () => { for (const groupPid of liveGroups) killGroup(groupPid) })
}

function untrackGroup(pid: number | undefined): void {
  if (pid !== undefined) liveGroups.delete(pid)
}

/** 杀进程树：Windows 用 taskkill /T（浏览器孙进程），POSIX 杀 detached 进程组（回退单进程 kill）。 */
export function killTree(child: ChildProcess): Promise<void> {
  const pid = child.pid
  if (pid === undefined) return Promise.resolve()
  if (process.platform === 'win32') {
    return new Promise<void>((resolve) => {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      killer.on('exit', () => resolve())
      killer.on('error', () => { try { child.kill('SIGKILL') } catch { /* already gone */ } resolve() })
      setTimeout(resolve, 3_000)
    })
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // 非组长/老路径（组不存在或没有权限）：回退只杀直接子进程。
    try { child.kill('SIGKILL') } catch { /* already gone */ }
  }
  return Promise.resolve()
}

/**
 * 工具执行入口（`amberflow_session` 的 execute）。所有失败都以 `{ok:false, code, reason}`
 * 返回（工具级错误 = 会话不可用/桥故障；引擎结构化失败原样透传且 == 会话仍存活）。
 */
export async function handleSessionTool(
  args: SessionToolArgs,
  manager: SessionManager,
): Promise<SessionToolResult> {
  try {
    return await manager.handle(args)
  } catch (error) {
    if (error instanceof SessionToolError) {
      return { ok: false, op: typeof args.op === 'string' ? args.op : '', code: error.code, reason: error.message, ...error.extra }
    }
    return {
      ok: false,
      op: typeof args.op === 'string' ? args.op : '',
      code: 'internal_error',
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}
