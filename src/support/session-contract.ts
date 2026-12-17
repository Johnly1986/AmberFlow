/**
 * session / pilot 协议**闭集与边界的唯一数据表**（L0，纯数据：只有 type 与 const）。
 *
 * 为什么要有它：同一批闭集与数值界原先在引擎请求线闭集、桥工具 op 表、工具 schema 的
 * enum、逐 op 形状校验四处各写一份，且四面并不对称——引擎请求集有协议内部 op `mark`，
 * 桥另有只在本地处理的 `list`；act op、drive 的 cmd/driver、max_steps 与 idle 界也是多写。
 * 任一处漏改就是「模型能传但引擎不认」或「引擎支持但桥推不出」的静默漂移。
 *
 * 桥包自带 tsconfig（`rootDir=src`）不能 import 仓库 `src`，所以桥只收
 * `tools/session-contract-gen.ts` 从本表生成的确定性投影
 * `integrations/dsh-bridge/src/session-contract.generated.ts`（check in，`--check` 判过期）。
 * 生成器同时把本表与引擎契约 `src/app/session-runtime-contract.ts` 交叉校验（请求 type 集、
 * act op 集、drive 的 driver/cmd 闭集与 max_steps / note 界、缺省 idle），两侧不等即红；
 * 因此本表是桥面闭集的**单源**，并被钉在引擎实现上。
 *
 * 改一个值 = 改本表 + `tools/session-contract-gen.ts --write`；引擎侧也变时同步改
 * `src/app/session-runtime-contract.ts`（生成器会拦住漏改）。生成物禁止手改。
 *
 * 纪律：本模块只放数据。判定/校验逻辑留在消费侧（引擎、桥、工具 schema 各自组装）。
 */
import { SESSION_IDLE_TIMEOUT_MS } from "./tuning.ts";
import { SESSION_AFTER_CAP_TABLE } from "./session-projection-after.ts";

export { SESSION_HANDOFF_CAP_TABLE } from "./session-projection.ts";

/** 最长弃权原因（`blocking-precondition` = 21）；唯一出处 = projection 的 `ABSTAIN_REASON_MAX_CHARS`，这里只 re-export（生成器校验三层 cap 与闭集最长）。 */
export { ABSTAIN_REASON_MAX_CHARS as PILOT_ABSTAIN_REASON_MAX_CHARS } from "./session-projection.ts";

/* ------------------------------------------------------------ 请求 op（引擎协议 ↔ 桥工具面） */

/**
 * 引擎 session JSONL 请求线的 `type` 闭集（引擎序；唯一出处 = `SESSION_REQUEST_TYPES`）。
 *
 * 桥请求线使用其中除 `mark` 外的条目；`mark` 见 {@link SESSION_INTERNAL_OPS}。
 */
export const SESSION_ENGINE_REQUEST_TYPES = [
  "open", "goto", "observe", "explore", "act", "read", "extract", "waitFor", "signal", "snapshot", "mark",
  "tab", "drive", "driveCommand", "driveStatus", "driveClose", "close",
] as const;

/** 引擎支持、桥工具面不暴露的协议内部 op（`mark` = 人工标记写轨迹）。 */
export const SESSION_INTERNAL_OPS = ["mark"] as const;

/**
 * 桥工具 `op` 闭集（桥序；工具 schema 的 enum、op 校验报错文案、`op:"list"` 语义共用）。
 *
 * 其中 `list` 只在桥本地枚举会话、不进引擎请求线（见 {@link SESSION_BRIDGE_ONLY_OPS}）。
 */
export const SESSION_BRIDGE_OPS = [
  "open", "goto", "observe", "explore", "act", "read", "extract", "signal", "wait_for", "snapshot", "tab",
  "drive", "drive_command", "drive_status", "drive_close", "close", "list",
] as const;

/** 桥本地处理、不进引擎请求线的 op。 */
export const SESSION_BRIDGE_ONLY_OPS = ["list"] as const;

/**
 * 桥 op → 引擎请求 `type` 的显式映射：**只登记两侧名字不同的条目**，未登记的桥 op 与引擎
 * type 同名（`open`/`goto`/`observe`/…）。桥发请求时经生成物里的映射取字面量，避免逐 op
 * 手写 wire 名。
 */
export const SESSION_OP_ENGINE_TYPE = {
  wait_for: "waitFor",
  drive_command: "driveCommand",
  drive_status: "driveStatus",
  drive_close: "driveClose",
} as const;

/* ------------------------------------------------------------ act / drive / tab 闭集 */

/** act op 闭集（与引擎执行器的 authoring MVP 能力面一致）。 */
export const SESSION_ACT_OPS = ["click", "check", "fill", "select", "hover", "scroll", "set_range"] as const;
export type SessionActOp = (typeof SESSION_ACT_OPS)[number];

/** drive 的驾驶者闭集：model = 每步决策模型投票；agent = 每步等兜底指令点名（零模型票）。 */
export const SESSION_DRIVE_DRIVERS = ["model", "agent"] as const;
export type SessionDriveDriver = (typeof SESSION_DRIVE_DRIVERS)[number];

/** drive_command 的兜底指令闭集（与 pilot 面同一套指令）。 */
export const SESSION_DRIVE_COMMANDS = ["resume", "continue", "redirect", "finish", "abort", "answer"] as const;
export type SessionDriveCommand = (typeof SESSION_DRIVE_COMMANDS)[number];

/** `drive` 请求的形状边界。`maxStepsMin/Max` 与引擎 `SESSION_DRIVE_MAX_STEPS`、pilot `--max-steps` 同口径。 */
export const SESSION_DRIVE_LIMITS = {
  maxStepsMin: 1,
  maxStepsMax: 200,
  confFloorMin: 0,
  confFloorMax: 1,
  /** `drive_command.note` 上界（引擎 `SESSION_DRIVE_NOTE_MAX_CHARS`）。 */
  noteMaxChars: 300,
  /** `drive_command.answer.consult_id` / `answer.reason` 的上界（引擎 driveCommandProblem）。 */
  consultIdMaxChars: 200,
  answerReasonMaxChars: 300,
  /** `drive_command.continue.extend_steps` 的整数界。 */
  extendStepsMin: 1,
  extendStepsMax: 200,
} as const;

/** tab op 的动作闭集；缺省 `list`。 */
export const SESSION_TAB_ACTIONS = ["list", "switch"] as const;
/** tab switch 的 match 键闭集（按顺序用于错误文案；未知键在两面按各自文案拒绝）。 */
export const SESSION_TAB_MATCH_KEYS = ["index", "urlContains", "titleContains"] as const;
/** open 的有头窗口尺寸闭集（仅 headful 会话可用）。 */
export const SESSION_WINDOW_MODES = ["maximized", "fullscreen"] as const;
/** open 的 declared-DOM 解析开关闭集。 */
export const SESSION_TARGET_RESOLUTIONS = ["off", "declared"] as const;
/** 引擎 open/goto 请求的 `timeoutMs` 静默钳制区间（非数值忽略）。 */
export const SESSION_OPEN_LIMITS = {
  timeoutMsMin: 1,
  timeoutMsMax: 120_000,
} as const;
/** act 的歧义策略闭集；缺省 `fail`（零动作 + 结构化 target_ambiguous）。 */
export const SESSION_AMBIGUITY_MODES = ["fail", "act"] as const;
/** act `scroll` 的 `to` 闭集。 */
export const SESSION_SCROLL_TARGETS = ["bottom", "top", "page"] as const;
/** act 成功后的同标签页导航探测窗口（`navProbeMs`；旧面在动作后校验，1a 保留其位置）。 */
export const SESSION_ACT_LIMITS = {
  navProbeMsMin: 100,
  navProbeMsMax: 3_000,
} as const;
/** read 的 `what` 闭集。 */
export const SESSION_READ_WHATS = ["text", "value", "count", "attr"] as const;

/* ------------------------------------------------------------ idle / 并发 / 超时界 */

/**
 * 会话 idle TTL 的全部边界（双层 idle：桥管理器 TTL + 引擎子进程孤儿兜底）。
 *
 * - `defaultMs` 同时是引擎 `--idle-timeout-ms` 缺省值与桥管理器缺省（同值同义）；
 * - 桥显式 `idle_timeout_ms` 按会话启动选项规格接受 `[engineCliMinMs, engineCliMaxMs]`（`0` = 不限）；
 *   管理器缺省的 `minExplicitMs` 只约束部署/管理器缺省值；
 * - 引擎 CLI 的接受区间是 `[engineCliMinMs, engineCliMaxMs]`；
 * - 显式 ttl > 0 时下发给子进程的孤儿兜底 = clamp(`orphanFactor`×ttl, `orphanDefaultMs`, `orphanCapMs`)；
 * - 部署配置键 `sessionIdleMs` 的接受区间是 `[configMinMs, configMaxMs]`。
 */
export const SESSION_IDLE = {
  defaultMs: SESSION_IDLE_TIMEOUT_MS,
  minExplicitMs: 1_000,
  engineCliMinMs: 0,
  engineCliMaxMs: 24 * 60 * 60 * 1000,
  orphanDefaultMs: 2 * SESSION_IDLE_TIMEOUT_MS,
  orphanFactor: 2,
  orphanCapMs: 24 * 60 * 60 * 1000,
  configMinMs: 1_000,
  configMaxMs: 60 * 60 * 1000,
} as const;

/** 桥会话管理器的在册上限与部署配置 `maxSessions` 接受区间。 */
export const SESSION_CONCURRENCY = {
  defaultMaxSessions: 2,
  configMinSessions: 1,
  configMaxSessions: 8,
} as const;

/**
 * 桥会话管理器的超时面：**只剩两类真实语义**——
 * - idle reaper：会话"真的空闲"（无在途请求）才回收；
 * - `wait_for` 的 poll window：调用方声明的"等多久"。
 *
 * 读超时（`timeout_ms`）已移除：一次 op/drive 会一直等到引擎给出事实；引擎 stdio 长时间
 * 无任何行则由 `SESSION_WATCHDOG` 判为真故障（kill + 留证），不是"预算/时长"。
 */
export const SESSION_TIMEOUTS = {
  /** idle reaper 扫描间隔缺省。 */
  reaperDefaultMs: 5_000,
  /** reaper 间隔下界（测试可调小，但不低于该值）。 */
  reaperFloorMs: 50,
  waitMinMs: 0,
  /** `wait_for` 轮询窗口上界；必须小于 `SESSION_WATCHDOG.engineSilentMs`（留足看门狗余量）。 */
  waitMaxMs: 540_000,
  waitDefaultMs: 15_000,
} as const;

/**
 * `extract` 的分页/行数界（两面统一）：缺省 500、钳 1..500；offset 只接受 0..10000 的整数。
 * 桥结构化 `rows` 不再按 20 行硬切；`EXTRACT_DISPLAY=20` 只约束模型可见文本的显示行数。
 */
export const SESSION_EXTRACT_LIMITS = {
  engineDefaultMax: 500,
  engineMax: 500,
  bridgeDefaultMax: 500,
  bridgeMax: 500,
  offsetMax: 10_000,
} as const;

/** `waitFor` 的等待/轮询界：两面 `timeoutMs` 都读 `SESSION_TIMEOUTS`（上界 540s，低于 600s 看门狗）。 */
export const SESSION_WAIT_FOR_LIMITS = {
  engineTimeoutMsMin: SESSION_TIMEOUTS.waitMinMs,
  engineTimeoutMsMax: SESSION_TIMEOUTS.waitMaxMs,
  engineTimeoutMsDefault: SESSION_TIMEOUTS.waitDefaultMs,
  enginePollMsMin: 1,
  enginePollMsMax: 60_000,
  enginePollMsDefault: 200,
  bridgeTimeoutMsMin: SESSION_TIMEOUTS.waitMinMs,
  bridgeTimeoutMsMax: SESSION_TIMEOUTS.waitMaxMs,
  bridgeTimeoutMsDefault: SESSION_TIMEOUTS.waitDefaultMs,
} as const;

/** `snapshot` 的池抽取界与两面截图缺省（统一：`screenshot !== false` 即截图）。 */
export const SESSION_SNAPSHOT_LIMITS = {
  poolMaxMin: 1,
  poolMaxMax: 200,
  poolMaxDefault: 120,
  engineScreenshotDefault: true,
  bridgeScreenshotDefault: true,
} as const;

/**
 * 引擎静默看门狗：stdio 上连续无任何行超过 `engineSilentMs` = 引擎不再说话（真故障），
 * 桥 kill 进程树并回 `engine_unresponsive`；每来一行（含进度行/不可解析行）都复位计时器。
 * 它与"预算"无关：预算只由 `stop_code:"budget_exceeded"` 表达，且一定以回执形式出现。
 */
export const SESSION_WATCHDOG = {
  engineSilentMs: 600_000,
  floorMs: 2_000,
} as const;

/* ------------------------------------------------------ handoff 投影 cap（三层） */

/**
 * 交接块（`PilotHandoff`）经 producer → 引擎 → 桥三层投影后的**字段 × 上限**表已迁入
 * `src/support/session-projection.ts`（ADR-0001 批 2：声明式投影规格 + 共用 projector）；
 * 本模块 re-export `SESSION_HANDOFF_CAP_TABLE` 保持旧导入面。表语义（三层列、`exposed`、
 * `bridgeKey`、`null` = 该层不设界）与迁移前逐行一致，生成器仍交叉校验三层 cap。
 */


/**
 * 会话响应**证据块**的白名单与 cap（桥面 `session.ts` 的十二个投影：滚动 / 范围 / 歧义
 * 诊断 / 落空判别 / 宽扫 / 驾驶 started / pilot_end 摘要 / act 后置回读 / 就绪判档 /
 * 环境读数 / 帧级传输失败 / explore 只读测量）。每块的 `fields`
 * 是白名单（引擎给了才出现，桥不补键），数值项是各块字段的上限。
 *
 * 每个块的 `fields` 与桥投影方法发的键**双向**相等（`tools/session-contract-gen.ts` 按
 * 源码扫描交叉校验：桥发而未登记、或登记而桥不发，都判红）——白名单漏登记会让事实
 * 静默消失，多登记会让 Agent 预期一个永不到来的键。
 *
 * `frame_origin` 的引擎界（120）与桥界（60）**有意不同**：桥对候选帧 origin 只做
 * 短标识，对齐引擎界属可见变化，需单独成批。
 */
export const SESSION_EVIDENCE_CAP_TABLE = {
  after: SESSION_AFTER_CAP_TABLE,
  consult: {
    bridgeKey: "consult",
    fields: ["id", "kind", "question_digest", "answer_set", "deadline_ms", "evidence"],
    idMaxChars: 120, questionDigestMaxChars: 200, evidenceMaxChars: 200, answerSetMaxItems: 4,
    note: "终点见证咨询（v1 只 attest；answer_set 由 consult 声明，answer 走 drive_command）",
  },
  scroll: {
    bridgeKey: "scroll",
    fields: ["moved", "delta", "scroll", "strategy", "at_bottom",
      "scroll_target", "scroll_target_source", "ambiguous_candidates", "container"],
    strategies: ["programmatic"],
    scrollTargetMaxChars: 300,
    containerMaxChars: 120,
    note: "滚动实测读数（三件套全在才出现；像素取整非负）；strategy 只在非标准滚动器回退时出现，at_bottom 只在已到底时出现；scroll_target 点名滚的是谁、scroll_target_source 是 explicit|rows|fallback，container 只在引擎回退到内部容器时出现，ambiguous_candidates 只在兜底候选 >1 时出现",
  },
  range: {
    bridgeKey: "range",
    fields: ["applied", "accurate", "strategy", "achieved", "requested", "target_value", "clamped_from",
      "snapped_to", "handles", "handle_index", "peers", "row_index", "valuetext", "probe"],
    strategies: ["fill", "keyboard", "pointer"],
    probes: ["value_unreadable", "home_ignored", "lattice_unreachable"],
    note: "范围控件实测（strategy/probe 是引擎闭集；数值字段无字符界）",
  },
  ambiguity: {
    bridgeKey: "ambiguity",
    fields: ["ambiguous", "matched_others", "hint_kind", "hint_tier", "hint_suspicious"],
    matchedOthersMax: 3,
    labelMaxChars: 40,
    /** 候选 `frame_origin`：引擎上界 120，桥面带 60（有意更窄，对齐引擎属可见变化）。 */
    frameOriginMaxChars: 60,
    frameOriginEngineMaxChars: 120,
    note: "act 当场歧义旁路（撞词候选 ≤3 行、label ≤40；frame_origin 两层界不同，见字段注释）",
  },
  miss: {
    bridgeKey: "miss",
    fields: ["target", "pool_size", "hint_shape", "hint_len", "settle_timed_out", "settle_waited_ms",
      "rescan", "candidates", "near", "rejected", "shape_problem"],
    candidatesMax: 3,
    nearMax: 3,
    rejectedMax: 2,
    refMaxChars: 16,
    tagMaxChars: 16,
    labelMaxChars: 40,
    whyMaxChars: 40,
    hintShapeMaxChars: 32,
    /**
     * `shape_problem.kind` 的**唯一闭集**（桥按它过滤：引擎新增类别必须同步这里，
     * 否则桥面会静默丢掉诊断，变成「引擎说写法可疑、Agent 看不到原因」）。
     */
    shapeProblemKinds: ["tag-plus-text", "role-word-plus-text", "selector-syntax", "css-attr-operator"],
    note: "落空判别证据（候选/near/rejected 三组各自限行；shape_problem.kind 按闭集过滤）",
  },
  wide: {
    bridgeKey: "wide",
    fields: ["candidates", "window", "pool_size"],
    candidatesMax: 40,
    tagMaxChars: 16,
    labelMaxChars: 40,
    hintMaxChars: 200,
    note: "宽扫回传（带自证 hint 的行优先、组内保持引擎序）",
  },
  started: {
    bridgeKey: "started",
    fields: ["ok", "attached", "url", "out_dir", "expect_url", "frames_excluded", "code", "reason"],
    urlMaxChars: 300,
    outDirMaxChars: 300,
    expectUrlMaxChars: 300,
    codeMaxChars: 120,
    reasonMaxChars: 300,
    note: "驾驶起步现场（`drive` 首轮 `started` 块与 `events[]` 的 type:'started' 行共用一份投影）：attached 只在附着模式出现、out_dir/expect_url 只在非空时出现、frames_excluded 复用交接块同一份有界投影",
  },
  summary: {
    bridgeKey: "summary",
    fields: ["ok", "verified", "proof", "degraded", "effective_policy", "retries", "abstains", "precondition_named", "supervision", "pilot", "attached", "driver", "stop_code", "aborted",
      "steps", "max_steps", "conf_floor", "model_asks", "rule_picks", "model_picks",
      "handoffs", "fallbacks", "failed_asks", "cache", "url", "out_dir", "expect_url",
      "code", "reason", "last_error", "intent"],
    driverMaxChars: 60,
    proofMaxChars: 20,
    degradedReasonMaxChars: 40,
    degradedScopeMaxChars: 20,
    supervisionMaxChars: 20,
    stopCodeMaxChars: 60,
    effectivePolicyMaxChars: 500,
    urlMaxChars: 300,
    outDirMaxChars: 300,
    expectUrlMaxChars: 300,
    codeMaxChars: 120,
    reasonMaxChars: 300,
    lastErrorMaxChars: 300,
    intentMaxItems: 8, intentKeyMaxChars: 40, intentRequestedMaxChars: 80,
    intentObservedMaxChars: 80, intentReasonMaxChars: 40,
    cacheKeys: 2,
    note: "`drive_close` 的 pilot_end 摘要（有界白名单；cache 固定只投影 hits/misses 两个整数，异常路径另带 code/reason，last_error 只在有值时出现）",
  },
  readiness: {
    bridgeKey: "readiness",
    fields: ["document_state", "elements", "verdict", "pool_verdict", "evidence", "hint"],
    documentStates: ["loading", "interactive", "complete", "unknown"],
    verdicts: ["loading", "empty"],
    poolVerdicts: ["navigating", "not_ready", "ready", "ready_empty"],
    settleSensors: ["unavailable"],
    hintMaxChars: 200,
    note: "会话 observe/act 的就绪判档（池非空时缺键）：document_state/elements/verdict（loading|empty）是**已发布的兼容口径**（按 document.readyState 二档判读，键与值域不动）；pool_verdict 是引擎 `_poolReadiness` 的四档判档、evidence 是同一份判据的观测事实（settle_sensor:\"unavailable\" = 传感器读不到，此时 settle_timed_out 不表示页面在变）、hint 是有界的下一步建议（旧引擎缺 pool_verdict/evidence = 桥不补键）",
  },
  environment: {
    bridgeKey: "environment",
    fields: ["builtins_clobbered", "probed", "source"],
    sources: ["snapshot", "global", "none"],
    clobberedMaxItems: 20,
    clobberedNameMaxChars: 32,
    note: "内建被换的现场读数（会话面：首次出现传输失败事实时探测一次并缓存；全部原生 = 缺键）：builtins_clobbered 是被换成非原生实现的内建名，source 是原生来源档",
  },
  attention: {
    bridgeKey: "attention",
    fields: ["kind", "frame_failures"],
    kinds: ["transport_failed", "page_builtins_clobbered"],
    frameFailuresMax: 6,
    frameMax: 10_000,
    passMaxChars: 32,
    errorNameMaxChars: 64,
    messageHeadMaxChars: 120,
    note: "帧级传输失败事实（observe/act 面共用；无帧失败 = 缺键）：kind 是主因闭集，frame_failures 逐帧点名失败种类与有界上下文",
  },
  explore: {
    bridgeKey: "explore",
    fields: ["url", "page_route", "wall", "pool", "candidates", "candidates_total", "truncated",
      "suggested", "frames_excluded", "final_signal_held", "repeat", "digest", "next", "attention"],
    /**
     * `fields` 中**只在对应情形出现**的键（其余键恒在）。缺省语义：`wall` 只在
     * `page_route:"account-wall"` 时出现；`frames_excluded` 只在确有被 envelopes 排除的子 frame 时
     * 出现；`final_signal_held` 只在**最后一段**声明了 `final_signal` 时出现；`attention` 只在确有
     * 帧级传输失败时出现。等键集断言必须先读这张表，否则会把"设计上的缺省"误判成"字段丢了"。
     */
    optional: ["wall", "frames_excluded", "final_signal_held", "attention"],
    /** 页面级路线闭集（`pilot-route.pageRouteOf`；离开任务域的其它形态归 hosts 信封）。 */
    pageRoutes: ["on-route", "account-wall"],
    /** 候选级路线闭集（`pilot-route.ROUTE_CLASSES`；`unknown` = 没有可判的链接面）。 */
    routeClasses: ["on-route", "off-site", "account-wall", "unknown"],
    urlMaxChars: 300,
    candidatesMaxItems: 12,
    refMaxChars: 24,
    tagMaxChars: 16,
    labelMaxChars: 40,
    roleMaxChars: 20,
    hrefMaxChars: 160,
    hintsPerCandidate: 2,
    hintMaxChars: 200,
    digestMaxChars: 16,
    nextMaxItems: 3,
    nextMaxChars: 300,
    wallHostMaxChars: 120,
    wallPathMaxChars: 200,
    framesExcludedMaxItems: 6,
    frameExcludedOriginMaxChars: 120,
    note: "只读结构测量（零动作、零模型票、零预算）：候选行按池序 ≤12 且自报 candidates_total/truncated；hints 只来自 suggestHints 并逐条经同一 hintMatch 在本轮同一池上自证唯一（**唯一可执行地址**），ref 只是与池/suggested 对账的锚（address:false）；suggested 是零票规则档的预测（via:\"rule\"；规则落空 = null，不编；预测口径 = 空账本的\"新段起点\"）；account-wall 时 wall 给 {host,path}；frames_excluded 是被 envelopes 排除的子 frame；attention 是帧级传输失败块（池空不是失败）；final_signal_held 只报声明信号此刻是否成立，不设码、不裁决完成；repeat/digest 的去重判据是「同 face + 同有序池签名 + 同可见计数」——不是同一 URL，也不是整页内容；repeat 只与**本会话上一次成功的 explore** 相比（新会话/失败后重探 = false）；`optional` 列出的键按情形缺省，其余恒在",
  },
} as const;

/* ------------------------------------------------------ ElementView 合同常量 */

/**
 * 桥面 ElementView 行合同的全部上限（唯一出处）。生成器把这些值投影成
 * `integrations/dsh-bridge/src/element-view.constants.generated.ts`（check in）。
 *
 * 上限只答"多少"，字段本身（哪一面有、叫什么、能不能当动作地址）见
 * {@link SESSION_ELEMENT_VIEW_FIELDS}——两张表是同一份合同的两个维度，改其一必须同步另一。
 *
 * `note` 是生成物里的 JSDoc：写契约事实（与哪一层的口径同界），不是变更记录。
 * 引擎侧同界由生成器逐项交叉校验（`elementMax` ↔ `observe` 硬上限、`labelMaxChars` ↔
 * `elem-model` 的 full_label、`hintMaxChars` ↔ `ambiguity` 的 hint 界、类名/结构/行上下文
 * ↔ 池抽取 JS 的内嵌常量）。
 *
 * `hintsPerElement` 是**兼容性 cap**：引擎 `suggestHints` 实际最多给 4 条，桥按 6 收集
 * （多出的两条永不会出现）；保留 6 是为了不改变既有输出形状，引擎侧上限才是真界。
 */
export const SESSION_ELEMENT_VIEW_LIMITS = {
  elementDefaultMax: { value: 60, note: "元素行数缺省（inspect 与桥 observe 缺省 60；引擎 observe 缺省 120 为显式面绑定，见 SESSION_FACE_DEFAULTS）" },
  elementMax: { value: 200, note: "元素行数硬上限（引擎 observe 硬上限同界）" },
  hintsPerElement: { value: 6, note: "每元素 hint_candidates 收集上限（兼容性 cap，引擎实际最多 4 条）" },
  hintMaxChars: { value: 200, note: "单条 hint 字符串上限（与引擎歧义证据 hint 界同口径）" },
  labelMaxChars: { value: 200, note: "label 上限（与引擎 full_label 口径同界）" },
  hrefMaxChars: { value: 160, note: "href 展示投影上限（桥侧独立界）" },
  whyNotAdmittedMaxChars: { value: 400, note: "why_not_admitted 诊断文本上限（词边界截断，寻址 token 不切中）" },
  classNamesPerElement: { value: 8, note: "class_names 条数上限（与引擎池抽取的 8 个同界）" },
  classNameMaxChars: { value: 40, note: "单个 class 名上限（与引擎池抽取的 40 字符同界）" },
  identityMaxChars: { value: 60, note: "role/id/name 等短标识上限（桥侧独立界）" },
  framePathMaxItems: { value: 4, note: "frame_path 条数上限（与 hint 的 ≤4 段帧链声明同口径）" },
  framePathSegmentMaxChars: { value: 64, note: "单段帧 origin 上限（桥侧有界化，规范 origin 通常远小于此）" },
  structurePathMaxChars: { value: 160, note: "structure_path 上限（结构证据不是 hint，与 hint 的界分开）" },
  rowTextsMaxLines: { value: 6, note: "row_texts 行数上限（与引擎行上文的 ≤6 行同界）" },
  rowTextsLineMaxChars: { value: 40, note: "row_texts 单行上限（与引擎的 ≤40 字符行过滤同界）" },
} as const;

/** observe 请求的行数界（引擎缺省 120 / 桥缺省 60 是显式面绑定，登记在规格 `faceDefaults`；硬上限 200）。 */
export const SESSION_OBSERVE_LIMITS = {
  engineDefaultMax: 120,
  bridgeDefaultMax: 60,
  hardMax: 200,
} as const;

/* ------------------------------------------------------ ElementView 字段合同 */

/** 元素行字段的出现面闭集：两面 / 只有 observe / 只有 inspect（桥输出面口径）。 */
export const SESSION_ELEMENT_VIEW_FACES = ["both", "observe", "inspect"] as const;
export type SessionElementViewFace = (typeof SESSION_ELEMENT_VIEW_FACES)[number];

/** `SESSION_ELEMENT_VIEW_FIELDS` 的一行形状（表用显式类型标注，便于生成器按行遍历）。 */
export interface SessionElementViewField {
  /** 桥面（消费面）字段名；也是本表的唯一键。 */
  field: string;
  /** 引擎 observe 面（`ObserveElement`）的键名；`null` = 该面没有这一键。 */
  engineObserve: string | null;
  /**
   * 引擎 inspect 面元素行的键名（inspect 命令从池投影 + `PoolView.extras` 组出的行）；
   * `null` = 该面没有这一键。
   */
  engineInspect: string | null;
  /** 桥面字段名（`ElementView`）；`null` = 桥面整体丢弃该引擎字段（当前无此情形）。 */
  bridge: string | null;
  /** 哪一面会带这个字段（桥输出面）。 */
  faces: SessionElementViewFace;
  /**
   * 引擎有、桥面**不给**该面的键（如实记录，不是缺陷）：`observe` = 引擎 observe 面产出但
   * 桥投影不读（键名不一致或桥不投影），`inspect` = inspect 面同理。生成器据此断言两侧的
   * 现状：登记了 `observe` 而桥投影竟然读了该键，或桥不读却没登记，都判红。
   */
  engineOnly?: readonly SessionElementViewFace[];
  /**
   * 桥侧**派生**出现面：引擎在该面不产这个键，桥自己置位（截断标记这类投影事实）。
   * 生成器用它校验 `faces` 不虚报引擎产出。
   */
  derived?: readonly SessionElementViewFace[];
  /** 该字段的上限键（`SESSION_ELEMENT_VIEW_LIMITS` 的键名；`null` = 无字符/条数界）。 */
  caps: readonly string[] | null;
  /** 能否直接作为 act/read target 的**动作地址**。闭集保证：全表有且只有 `hint_candidates`。 */
  address: boolean;
  /** 一句话语义。 */
  semantics: string;
  /** 契约事实（键名差异、采集面与投影面的差异、不可照抄的原因等）。 */
  note?: string;
}

/**
 * 观察面**元素行字段合同**的唯一出处：字段 × 引擎两面键名 × 桥面键名 × cap × 出现面 ×
 * 能否作动作地址。
 *
 * 为什么要这张表：元素行是 Agent 看页面的唯一入口，但它的描述此前只有桥面（`ElementView`）
 * 一处结构化清单，引擎侧 `ObserveElement` 与 inspect 面元素行没有可断言的对照物；三面各自
 * 加减字段时，"桥给了引擎没给""引擎给了桥不给""某个字段被当成地址用"都只能靠读代码发现。
 * 本表把三面收进一张可机检的表：生成器 `checkElementViewFields` 拿它做双向交叉校验——表里
 * 每个非 `null` 的引擎键必须真实存在于对应面的源码，两面源码里的每个键也必须在表里有行
 * （任一方向漏登记 = 红）。
 *
 * **核心不变量（机制化，不靠文档自觉）**：地址只来自 `hint_candidates`。`ref` 是展示/对账锚，
 * `structure_path` 是诊断证据，`label`/`bbox`/`class_names` 是人读信息；`act`/`read`/`extract`
 * 的 target 只认 hint 字符串或 CSS。生成器断言 `address:true` 的行**有且只有** `hint_candidates`。
 *
 * 改字段 = 改本表 + `tools/session-contract-gen.ts --write`（生成桥侧常量）；引擎面新增/删除
 * 字段时同步改表，否则 `--check` 红。
 */
export const SESSION_ELEMENT_VIEW_FIELDS: readonly SessionElementViewField[] = [
  // ---- 身份与地址 ----
  {
    field: "ref", engineObserve: "ref", engineInspect: "ref", bridge: "ref", faces: "both", caps: null, address: false,
    semantics: "展示/对账锚：observe 面是观察序号 `oN`，inspect 面是池 ref `eN`",
    note: "不是动作地址：act/read/extract 的 target 只认 hint 字符串或 CSS",
  },
  {
    field: "hint_candidates", engineObserve: "hint_candidates", engineInspect: "hint_candidates", bridge: "hint_candidates",
    faces: "both", caps: ["hintsPerElement", "hintMaxChars"], address: true,
    semantics: "自证 hint 候选：每条经同一个 `hintMatch` 在对应集合上验证「恰好唯一命中该元素」",
    note: "**唯一可作动作地址的字段**；跨帧为 `<label> frame:<origin链>`，同名组为 `within:`，同文案重复组为 `in-row:`/`row-index:`",
  },
  {
    field: "tag", engineObserve: "tag", engineInspect: "tag", bridge: "tag", faces: "both", caps: null, address: false,
    semantics: "元素标签名（小写）",
  },
  {
    field: "role", engineObserve: "role", engineInspect: "role", bridge: "role", faces: "both", caps: ["identityMaxChars"], address: false,
    semantics: "显式 ARIA 角色（`role` 属性，小写）；没有角色时缺键",
  },
  {
    field: "label", engineObserve: "label", engineInspect: "label", bridge: "label", faces: "both", caps: ["labelMaxChars"], address: false,
    semantics: "可见标签（匹配口径是引擎 `full_label` 的 ≤200 前缀）",
    note: "人读信息：可读、不可当地址；照抄进 target 不构成寻址",
  },
  {
    field: "text", engineObserve: "text", engineInspect: null, bridge: "text", faces: "observe",
    caps: ["labelMaxChars"], address: false,
    semantics: "元素**可见文本**（去掉 style/script 子树后的内容文本）——`aria-label` 优先时 label 是属性值，text 才是页面上的可见名",
    note: "人读信息，不可寻址；引擎侧上限 = labelMaxChars（`elem-model` 的 `__TEXT_MAX`），桥再按同一界裁剪",
  },
  {
    field: "label_source", engineObserve: "label_source", engineInspect: null, bridge: "label_source",
    faces: "observe", caps: null, address: false,
    semantics: "`label` 的取值档位（闭集 `aria-label` / `label` / `text` / `title` / `none`）",
    note: "与 `label` 同一取值链、同一处产出（`pool-js-core` 的 `labelInfoOf`）；`name`/`id`/`data-test` 是保留位、当前不产出",
  },
  {
    field: "label_truncated", engineObserve: null, engineInspect: "label_truncated", bridge: "label_truncated",
    faces: "both", derived: ["observe"], caps: null, address: false,
    semantics: "`label` 被截断过（引擎匹配口径 200，或桥层按 `labelMaxChars` 再裁）",
    note: "inspect 面由引擎置位；observe 面引擎不产此键，桥在裁剪时自己置位",
  },
  {
    field: "hints_truncated", engineObserve: null, engineInspect: null, bridge: "hints_truncated",
    faces: "both", derived: ["observe", "inspect"], caps: null, address: false,
    semantics: "引擎给的候选条数多于桥收集上限（桥侧独立置位）",
    note: "兼容位：当前两侧候选生成上限都低于收集上限，实际不会出现",
  },
  // ---- 展示与属性（人读，不可寻址） ----
  {
    field: "href", engineObserve: "href", engineInspect: "href", bridge: "href", faces: "both", caps: ["hrefMaxChars"], address: false,
    semantics: "链接地址（inspect 面是去 origin/query 的展示投影，observe 面是 DOM 原始属性）",
  },
  {
    field: "href_full", engineObserve: null, engineInspect: "href_full", bridge: "href_full", faces: "inspect",
    caps: ["hrefMaxChars"], address: false,
    semantics: "原始 `getAttribute('href')`（query/fragment/origin 都在）",
    note: "observe 面的 `href` 本身就是原始属性；此键只在 inspect 面出现",
  },
  {
    field: "class_names", engineObserve: "class_names", engineInspect: "class_names", bridge: "class_names", faces: "both",
    caps: ["classNamesPerElement", "classNameMaxChars"], address: false,
    semantics: "有界类名清单",
  },
  {
    field: "anchor_ids", engineObserve: "anchor_ids", engineInspect: null, bridge: "anchor_ids", faces: "observe",
    caps: null, address: false,
    semantics: "祖先 `id` 链（内→外、≤8 项、小写）——`within:#<id>` 的取值来源",
    note: "**地址素材不是地址**：单独照抄不构成 hint，写进 target 必须配合 `within:`（链外→内）；"
      + "与 `declared.ts` 的 `anchor_ids` 同一口径（共享 `ANCHOR_JS` 单源，池面/声明面 `within:` 同义）；"
      + "无 id 祖先时缺键；实现界 ≤8 项 × 每项 ≤40 字符（截断后的 id 不可寻址），故不占 contract cap；"
      + "只在 observe 元素行投影（inspect 元素行不带），不进模型面/`esig`/`firstIfSame`",
  },
  {
    field: "id", engineObserve: "id", engineInspect: "id", bridge: "id", faces: "both", caps: ["identityMaxChars"], address: false,
    semantics: "`id` 属性（空值缺键）",
  },
  {
    field: "name", engineObserve: "name", engineInspect: "name", bridge: "name", faces: "both", caps: ["identityMaxChars"], address: false,
    semantics: "`name` 属性（空值缺键）",
  },
  {
    field: "data_test", engineObserve: "data_test", engineInspect: "data_test", bridge: "data_test", faces: "both",
    caps: ["identityMaxChars"], address: false,
    semantics: "`data-test` 属性（空值缺键）",
  },
  {
    field: "input_type", engineObserve: "type", engineInspect: "input_type", bridge: "input_type", faces: "both",
    caps: ["identityMaxChars"], address: false,
    semantics: "`type` 属性（input 族语义）",
    note: "同一事实两个引擎键名：observe 面 `type`、inspect 面 `input_type`。桥投影两个键名都读（先 `input_type` 再回退 `type`），"
      + "输出**恒为 `input_type`**——所以两面在桥侧同名同义，键名差异不外泄",
  },
  {
    field: "bbox", engineObserve: "bbox", engineInspect: null, bridge: "bbox", faces: "observe", caps: null, address: false,
    semantics: "视口坐标盒 `{x,y,w,h}`（人读几何，不可寻址）",
  },
  // ---- 观察面准入诊断 ----
  {
    field: "visible", engineObserve: "visible", engineInspect: null, bridge: "visible", faces: "observe", caps: null, address: false,
    semantics: "可见性（`includeHidden:true` 时不可见行也会出现）",
  },
  {
    field: "admitted", engineObserve: "admitted", engineInspect: null, bridge: "admitted", faces: "observe", caps: null, address: false,
    semantics: "当前准入面（准入选择器 + 可见 + 至少一条自证 hint）可解析",
  },
  {
    field: "why_not_admitted", engineObserve: "why_not_admitted", engineInspect: null, bridge: "why_not_admitted",
    faces: "observe", caps: ["whyNotAdmittedMaxChars"], address: false,
    semantics: "不满足 `admitted` 的可行动原因（不是错误码堆叠）",
    note: "桥按词边界截断：`#id` / `[data-test=…]` / `[name=…]` / `role=…` 寻址 token 不从中间切断",
  },
  // ---- 帧链 ----
  {
    field: "frame", engineObserve: "frame", engineInspect: null, bridge: "frame", faces: "observe", caps: null, address: false,
    semantics: "元素所在帧下标（0 = 主 frame，对应 `frames[]`）",
  },
  {
    field: "frame_origin", engineObserve: "frame_origin", engineInspect: "frame_origin", bridge: "frame_origin", faces: "both",
    caps: ["identityMaxChars"], address: false,
    semantics: "元素所在帧的 origin",
    note: "未知 origin 帧（about:blank/srcdoc）两面都不出此键——这类帧不可被任何 `frame:` 命中",
  },
  {
    field: "frame_path", engineObserve: "frame_path", engineInspect: "frame_path", bridge: "frame_path", faces: "both",
    caps: ["framePathMaxItems", "framePathSegmentMaxChars"], address: false,
    semantics: "帧 origin 祖先链（外→内；主帧省略）",
  },
  // ---- 行锚底座 ----
  {
    field: "row_texts", engineObserve: "row_texts", engineInspect: null, bridge: "row_texts", faces: "observe",
    caps: ["rowTextsMaxLines", "rowTextsLineMaxChars"], address: false,
    semantics: "行上下文文本（`in-row:` 匹配底座与词元来源）",
    note: "引擎两面都采集，但 inspect 的元素行不投影此键；仅同文案重复组元素携带，不进模型面",
  },
  {
    field: "row_index", engineObserve: "row_index", engineInspect: null, bridge: "row_index", faces: "observe", caps: null,
    address: false,
    semantics: "同文案重复组内的 DOM 先序位次（1-based；`row-index:` 匹配底座）",
    note: "与 `row_texts` 同采集面，同样只在 observe 元素行投影；序漂移责任在作者",
  },
  // ---- 诊断证据（不是地址） ----
  {
    field: "structure_path", engineObserve: "structure_path", engineInspect: "structure_path", bridge: "structure_path",
    faces: "both", caps: ["structurePathMaxChars"], address: false,
    semantics: "结构证据：祖先 tag/`#id` + 同 tag 兄弟序号 + 帧下标前缀",
    note: "**诊断证据，不可照抄**：动态页面（重排/虚拟列表/插入广告）随时失效，不是 hint",
  },
  {
    field: "structure_unstable", engineObserve: "structure_unstable", engineInspect: "structure_unstable",
    bridge: "structure_unstable", faces: "both", caps: null, address: false,
    semantics: "结构证据的不稳定标记（与 `structure_path` 同出现，一眼看出不是 hint）",
  },
  // ---- 池投影附加（inspect 面的动作能力与宽扫标记） ----
  {
    field: "action_family", engineObserve: null, engineInspect: "action_family", bridge: "action_family", faces: "inspect",
    caps: ["identityMaxChars"], address: false,
    semantics: "动作族（池投影 `elemFamily`：click/fill/select/check/upload）",
  },
  {
    field: "action_capabilities", engineObserve: null, engineInspect: "action_capabilities", bridge: "action_capabilities",
    faces: "inspect", caps: ["identityMaxChars"], address: false,
    semantics: "动作能力面（含 slider/scroll/drag/hover/upload 等特殊控件能力）",
    note: "条数由桥投影按字面量 8 收集（`ACTION_ADAPTERS` 共 10 种，单元素同时具备 >8 种能力的页面上会被裁到 8）——"
      + "该条数界没有进 SESSION_ELEMENT_VIEW_LIMITS，故 caps 只记单项字符界；改它先补上限键再改这里",
  },
  {
    field: "near", engineObserve: null, engineInspect: "near", bridge: "near", faces: "inspect", caps: ["identityMaxChars"],
    address: false,
    semantics: "近邻上下文锚（既有 `near~` 属性词匹配的池字段）",
  },
  {
    field: "surface", engineObserve: null, engineInspect: "surface", bridge: "surface", faces: "inspect",
    caps: ["identityMaxChars"], address: false,
    semantics: "准入类目标记（native-control / aria-role / …，只进 inspect 与类目计数）",
  },
  {
    field: "heuristic", engineObserve: null, engineInspect: "heuristic", bridge: "heuristic", faces: "inspect",
    caps: ["identityMaxChars"], address: false,
    semantics: "启发式伪按钮标记（宽扫通道专属，审计可辨）",
  },
];
