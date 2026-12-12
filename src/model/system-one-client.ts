/**
 * **SystemOne 客户端**——本项目对决策服务的全部知识。
 *
 * laya、JevK5、百炼 decision-model-preview 说的是同一种协议（TypeSafe System One）：
 *   请求 `{ [extra...], state, questions: { qid: { type: choice|noul|score, instructions, criteria } } }`
 *   响应 `{ answers: { qid: { type, choice|noul|score, confidence?, probabilities? } }, usage?, latency_ms? }`
 * 一次前向、返回概率分布与置信度、**不生成文本**。模型加载、checkpoint 路由、shortlist 重问、
 * 温度标定、多语言权重——**全是服务侧的事**，本项目只做这一层适配。
 *
 * 所以这里只有**一份**线协议实现；服务之间的差异（认证、model 字段、选项下限、
 * 提示词、错误指路串）全部走 `SystemOneProfile`。加一个 SystemOne 服务 = 给一份 profile，不写新适配器。
 * 闭集校验不是差异：它由本客户端统一保证（见下方「闭集不变量」），profile 无权关闭。
 *
 * 抽象的判据是"同一份考卷"：不同 provider 的线协议映射产出同一份 choice 结果——
 * 重写到本客户端上时请求/响应映射**逐字段不变**，这保证"抽取"没有偷改行为。
 *
 * **闭集不变量（客户端单一出处）**：答复的 choice 只允许落在**本次 wire 的 `criteria` 键**里
 * （+ 弃权哨兵）。池规模不是题面——criteriaView 的可行动裁剪/去重会把行从题面里删掉，模型
 * 从未见过这些 ref；接受它等于让引擎执行一个模型没见过的元素。这条不变量对四个 profile
 * （百炼 / token-plan / 统一服务 / JevK5）无条件生效，profile 无权豁免。
 */
import type {
  ChoiceOutcome, ChoiceRequest, ClosedSetChoice, ClosedSetRequest, DecisionProvider, ProviderCapabilities,
} from "./decision-provider.ts";
import { DECISION_REQUEST_TIMEOUT_MS } from "../support/tuning.ts";
import { appendDecisionLog } from "../support/decision-log.ts";
import { ariaInteractiveLines, criteriaView } from "../engine/extraction.ts";
import { RESERVED_NOTE_KEYS } from "../engine/decision-request.ts";

/**
 * 弃权保留槽位：不是池内 ref（池里永远不会出现这个键），只用于让打分头表达"都不行"。
 * instructions 早就允许 `answer none`，但概率只在 criteria 上归一——没有槽位就只能硬选一个。
 */
export const DECISION_ABSTAIN_REF = "<none>";
/** 弃权行的模型可见文本（中性、不含站点词）。 */
export const DECISION_ABSTAIN_HINT = "以上都不能推进目标（弃权）";

/** SystemOne 的一个答案（choice/noul/score 共用一个形状，字段按类型出现）。 */
export interface SystemOneAnswer {  type?: "choice" | "noul" | "score";
  choice?: string;
  noul?: number;
  score?: number;
  confidence?: number;
  probabilities?: Record<string, number>;
}
export interface SystemOneReply {
  answers?: Record<string, SystemOneAnswer>;
  usage?: { input_tokens?: number };
  latency_ms?: number;
  // 错误体形状各家不同：可能是字符串，也可能是嵌套对象（实测百炼 429 返回 `{"error":{...}}`）。
  code?: unknown;
  message?: unknown;
  error?: unknown;
}

export interface SystemOneProfile {
  /** provider id（注册表用，如 "bailian"）。 */
  name: string;
  version: string;
  /** 错误串里的显示名（如 "百炼决策模型" / "JevK5"）。 */
  label: string;
  capabilities: ProviderCapabilities;
  /** 解析端点；返回 null = 未配置（客户端抛 endpointHint 指路）。每次调用现读，便于测试注入。 */
  resolveEndpoint(): string | null;
  /** 端点缺失时的指路串。 */
  endpointHint: string;
  /** 认证 token（返回串→`Authorization: Bearer <串>`；抛错=缺凭据自报指路；undefined=不发认证头）。 */
  resolveAuth?(): string;
  /**
   * 每个请求都带的**额外请求头**（缺省不发）。
   * 存在的理由：有些网关要求路由头而非仅仅 Bearer（如 OpenCode Go 的 `x-opencode-session`），
   * 只给 Authorization 会让请求停在鉴权前一步，且错误串读起来像"模型没权限"。头名保持原样，
   * 值只来自配置——客户端不合成、不推断。
   */
  resolveHeaders?(): Record<string, string>;
  /** 每个请求都带的额外字段（如百炼的 `{model:"decision-model-preview"}`；JevK5 给 `{}`）。 */
  extraBody(): Record<string, unknown>;
  /** choice 的选项下限；候选数不足则**不发请求**、直接"结构上没得选"（JevK5=2，百炼=1）。 */
  minOptions: number;
  /** 三段的提示词（各家措辞不同，会影响模型行为，故由 profile 提供、不在客户端硬编码）。 */
  choiceInstructions(goal: string): string;
  /**
   * choice 题的 `state` 构造（可异步读页面：url/标题/正文窗口）。
   * 缺省不声明 ⇒ `{goal}` 逐字节照旧（默认等价纪律；jevk5/bailian 今天就是这形状）。
   * 存在的理由（实测）：token-plan 的 choice conf 0.03、风险票 0.47——而它
   * 被问时**看不见页面**（state 只有 goal、criteria 只有 label）。本地 laya 分支从来带
   * `url/title/main_text`（decision-provider.ts 的 layaProvider.pick）——同一个决策问题，
   * 两条分支的信息量不该不对称；"pool 是模型的全世界"这条认识论同样适用于观察侧。
   * 服务端把 state 当不透明包（risk/done 题的 `{action, user_goal}` 已被同一网关接受）。
   */
  stateBuilder?(req: ChoiceRequest): Promise<Record<string, unknown>>;
  /**
   * S5b：是否接受结构化 `state_digest`（缺省 false = 执行器整段跳过并记 `context_skipped`）。
   * SystemOne 的 `state` 本来就是不透明包（risk/done 的 `{action,user_goal}` 同一条通道），
   * 所以支持的服务只是多一个可选键：`state.state_digest = {...}`，无协议版本字段可升，
   * 老服务忽略未知键即向后兼容。
   */
  stateDigest?: boolean;
  riskInstructions(goal: string, actionDesc: string): string;
  doneInstructions(goal: string): string;
  /** 服务不可达时的指路串。 */
  unreachableHint: string;
  /** 是否已配置到可用（缺凭据/端点→一句指路串；就绪→null）。供 resolveProviderSpec 解析时判定显式/默认。 */
  configError?(): string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * 从错误体抽一句人读的原因——对象字段先挖 .message/.code，再兜底 stringify，绝不 [object Object]。
 * A3（实测 token-plan 403）：`.code`（AccessDenied.Unpurchased）与 `.message`（人话）
 * 是两句话，message-first 的旧口径会把可检索的 machine code 整个丢掉——负路径排查靠的就是
 * 这个 code。现在 code 与人话并排透出；非 JSON 错误体（网关 HTML/纯文本兜底页）也把原文
 * 关键句带回来，不再输出「(HTTP 403，无 error 字段)」这种没内容的行。
 * 密钥纪律：这里只碰**响应体**与状态码——请求头（Authorization）永不进入错误文本。
 */
export function systemOneErrorText(json: SystemOneReply, status: number, rawBody = ""): string {
  const pick = (v: unknown): string | null => {
    if (typeof v === "string" && v.trim()) return v.trim();
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      const inner = o.message ?? o.code;
      if (typeof inner === "string" && inner.trim()) return inner.trim();
      return JSON.stringify(v);
    }
    return null;
  };
  const code = pick(json.code) ?? pick((json.error as Record<string, unknown> | undefined)?.code) ?? "";
  let text = pick(json.message) ?? pick(json.error) ?? pick(json.code)
    ?? (rawBody.trim() ? rawBody.trim().slice(0, 200) : `(HTTP ${status}，无 error 字段)`);
  if (code !== "" && !text.includes(code)) text = `${code}：${text}`;
  return text.slice(0, 200);
}

/** Node 的 fetch 网络失败把真话放在 `cause` 链里（getaddrinfo ENOTFOUND / ECONNREFUSED /
 *  TimeoutError）——只透出顶层 "fetch failed" 等于没说。沿 cause 走到底，把每层 message
 *  拼成一行（有深度上限，防循环引用）；首层带 Error.name（TimeoutError 这类机器可查的名字）。 */
function netErrorText(e: unknown): string {
  const parts: string[] = [];
  let cur: unknown = e;
  for (let depth = 0; depth < 4; depth++) {
    if (!(cur instanceof Error)) {
      if (typeof cur === "string" && cur.trim()) parts.push(cur.trim());
      break;
    }
    const m = cur.message.trim();
    const withName = cur.name && cur.name !== "Error" ? `${cur.name}: ${m}` : m;
    if (withName && !parts.includes(withName)) parts.push(withName);
    cur = cur.cause;
    if (cur === undefined || cur === null) break;
  }
  return (parts.length ? parts.join(" ← ") : "未知网络错误").slice(0, 200);
}

/** 把一次 pick 请求组装成 SystemOne 的 choice 题；候选不足下限则返回 empty。
 *  async 只为 `stateBuilder` 读页面而存在；profile 不带 builder 时是纯同步形状 `{goal}`。
 *  `shown` = 本次 wire 的选项键（`criteria` 的键，含弃权哨兵）——**闭集校验的唯一依据**。 */
async function buildChoiceBody(p: SystemOneProfile, req: ChoiceRequest):
  Promise<{ body: object; shown: string[] } | { empty: true; asked: number }> {
  const refs = (req.narrow ?? Object.keys(req.elems)).filter(
    (r) => !req.forbidden.has(r) && req.elems[r] !== undefined,
  );
  if (refs.length < p.minOptions) return { empty: true, asked: refs.length };
  // 候选渲染与 laya 同一张 criteriaView（role+label+attrs+[near] 消歧）：裸 label 会把
  // 同文案候选渲染成逐字相同的选项行——网格/分页场景下模型只能靠 ref 序号猜（B4）。
  // aria 对齐失败（行数不齐）时 criteriaView 自动退回 tag+label，无第二实现。
  const pool = Object.fromEntries(refs.map((r) => [r, req.elems[r]!]));
  let criteria: Record<string, string>;
  try {
    criteria = criteriaView(pool, new Set(), await ariaInteractiveLines(req.page), req.notes);
  } catch {
    criteria = Object.fromEntries(refs.map((r) => [r, String(req.elems[r]?.["label"] ?? r)]));
  }
  // L1 候选事实（引擎已按预算裁剪）：渲染进候选行尾——只在这里落地，criteriaView 保持
  // 单一职责（候选身份与注记），不因新档位改变既有渲染签名。
  if (req.facts !== undefined && req.facts !== null) {
    for (const [ref, fact] of Object.entries(req.facts)) {
      const base = criteria[ref];
      if (base !== undefined && fact !== "") criteria[ref] = `${base} ${fact}`;
    }
  }
  // 弃权槽位：instructions 允许 "answer none"，但打分头只在 criteria 上归一——没有槽位，
  // 模型在"这些都不行"时也只能给某个候选分概率（实测已达成页/死路上全线乱选）。
  // 追加一条保留行（不是池内元素）：答复映射回 abstained，引擎侧仍按"没拿到选择"处理。
  criteria[DECISION_ABSTAIN_REF] = DECISION_ABSTAIN_HINT;
  // 题面在此最终确定（落事实/裁剪/去重/弃权行都在上面走完）：`shown` 就是模型实际看到的
  // 选项键集合，闭集校验与 `state.decision.options` 都只认它。池 ref（`refs`）不是题面——
  // 被 criteriaView 裁掉的行模型从未见过。
  const shown = Object.keys(criteria);
  // 注记按 ref 落地，而 ref 是**位置键**（每次抽取重编号、且可能被聚合容器过滤掉）：指不到
  // 本次候选的注记一律不带上 wire——一行"已试 N 次"落在不存在的元素上只会被模型当成某行的证据。
  // `site_facts` 是页面级事实，不受位置键影响，原样保留。
  let wireNotes = req.notes;
  if (wireNotes !== null && wireNotes !== undefined) {
    const kept: Record<string, string> = {};
    for (const [key, note] of Object.entries(wireNotes)) {
      if (RESERVED_NOTE_KEYS.has(key) || criteria[key] !== undefined) kept[key] = note;
    }
    wireNotes = Object.keys(kept).length === 0 ? null : kept;
  }
  const state = p.stateBuilder ? await p.stateBuilder(req) : { goal: req.goal };
  // 决策元信息：让模型知道这一问有多少个**真实候选**（47 个选项与 3 个选项不是一个难度，
  // 池规模相同、题面行数不同时两者长得一样）。只报规模，不携带引擎内部状态；弃权行不是候选，
  // 不计入。计数来自渲染后的 `shown`，不是池规模（被裁剪的行没有出现在题面上）。
  state["decision"] = { options: shown.filter((r) => r !== DECISION_ABSTAIN_REF).length };
  // S5b：结构化状态摘要挂在 state 包内的可选键上（不并入正文、不改 questions、不发明协议字段）。
  // 只有 profile 声明 stateDigest 才会走到这里；执行器端已按能力过滤，双保险。
  if (req.state_digest !== undefined && p.stateDigest === true) {
    state["state_digest"] = req.state_digest;
  }
  // notes 通用上 wire：普通负面注记（已试/无变化）与 L4 site-facts 都经这里挂到不透明
  // state；旧服务忽略未知键即向后兼容（与 state_digest 同一条先例）。空对象/缺省 = 不出现
  // 键（请求体形状不变）；此前只在含 `site_facts` 时挂载，普通负面注记被静默丢弃。
  if (wireNotes !== null && wireNotes !== undefined && Object.keys(wireNotes).length > 0) {
    state["notes"] = wireNotes;
  }
  return {
    shown,
    body: {
      ...p.extraBody(),
      state,
      questions: { act: { type: "choice", instructions: p.choiceInstructions(req.goal), criteria } },
    },
  };
}

const emptyOutcome = (scoreKind: ProviderCapabilities["score_kind"], asked: number): ChoiceOutcome => ({
  // 候选不足下限：结构上的没得选，不是"模型没把握"——signals 一律 null。
  ref: null, score: 0, scoreKind,
  signals: { pTop1: null, pTop2: null, margin: null },
  options: asked, passthrough: true, probs: {},
});

/** 一个 SystemOne 服务 → 一个 DecisionProvider。这是本项目对决策服务的全部适配。 */
export function systemOneClient(p: SystemOneProfile): DecisionProvider {
  const doFetch = p.fetchImpl ?? fetch;
  const timeoutMs = p.timeoutMs ?? DECISION_REQUEST_TIMEOUT_MS;

  async function ask(body: object): Promise<SystemOneReply> {
    const url = p.resolveEndpoint();
    if (!url) throw new Error(`${p.label} 缺端点：${p.endpointHint}`);
    // 调试旁路：`AMBERFLOW_DECISION_LOG` 在场才落盘（请求体是模型实际收到的全量上下文）。
    appendDecisionLog("request", { provider: p.name, url, body });
    // 认证在 fetch 之前解析：缺 key 时不该去敲门（测试据此断言"根本没发请求"）。
    const auth = p.resolveAuth?.();
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (auth) headers.authorization = `Bearer ${auth}`;
    // 额外头在认证之后合并：配置里的同名头会覆盖缺省（配置是显式意图）。
    for (const [k, v] of Object.entries(p.resolveHeaders?.() ?? {})) headers[k.toLowerCase()] = v;
    let res: Response;
    try {
      res = await doFetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      // A3：网络层失败（DNS/拒连/超时）把 cause 链里的真话带出去，不再只有笼统的 "fetch failed"。
      throw new Error(`${p.label} 服务不可达（${url}）：${netErrorText(e)}。${p.unreachableHint}`);
    }
    // A3：响应体先按文本读一次再解析——非 JSON 的 2xx 不再静默变成"没答/低分"
    // （那是把基础设施故障伪装成模型意见），非 JSON 的错误体原文也能进错误消息。
    const raw = await res.text().catch(() => "");
    let json: SystemOneReply | null = null;
    try { json = raw === "" ? null : (JSON.parse(raw) as SystemOneReply); } catch { /* 非 JSON：走下方透传 */ }
    appendDecisionLog("response", {
      provider: p.name, url, status: res.status,
      answers: json?.answers ?? null,
      usage: json?.usage ?? null,
      latency_ms: json?.latency_ms ?? null,
      ...(json === null ? { raw_tail: raw.trim().slice(0, 500) } : {}),
    });
    if (!res.ok) throw new Error(`${p.label} 返回 ${res.status}：${systemOneErrorText(json ?? {}, res.status, raw)}`);
    if (json === null) {
      throw new Error(`${p.label} 返回 ${res.status}，但响应体不是 JSON：${raw.trim().slice(0, 200) || "（空 body）"}`);
    }
    return json;
  }

  async function noul(state: object, instructions: string): Promise<number> {
    const reply = await ask({ ...p.extraBody(), state, questions: { q: { type: "noul", instructions } } });
    return reply.answers?.["q"]?.noul ?? 0;
  }

  return {
    name: p.name,
    version: p.version,
    // S5b：能力与 profile 的声明一致——profile 不收 digest 时，执行器看到的就是"不支持"。
    capabilities: p.stateDigest === true ? { ...p.capabilities, state_digest: true } : p.capabilities,
    ...(p.configError ? { configError: () => p.configError!() } : {}),

    async pick(req: ChoiceRequest): Promise<ChoiceOutcome> {
      const built = await buildChoiceBody(p, req);
      if ("empty" in built) return emptyOutcome(p.capabilities.score_kind, built.asked);
      const reply = await ask(built.body);
      const a = reply.answers?.["act"];
      if (!a) return {
        ref: null, score: 0, scoreKind: p.capabilities.score_kind,
        signals: { pTop1: null, pTop2: null, margin: null },
        options: built.shown.length, passthrough: false, probs: {},
      };
      const probs = a.probabilities ?? {};
      const sorted = Object.values(probs).sort((x, y) => y - x);
      // 显式弃权：模型按 instructions 回答 `none`（永远不是题面键，也不该被当成 ref）。
      // 与"答复不在题面被判无效"区别开——后者是引擎侧的闭集校验结果，前者是模型侧的判断。
      const saidNone = typeof a.choice === "string"
        && (a.choice.trim().toLowerCase() === "none" || a.choice.trim() === DECISION_ABSTAIN_REF);
      // 闭集校验（本文件头部的单一出处）：只认本次 wire 的 `criteria` 键，池内但被裁剪掉的
      // ref 一律判 null——否则引擎会执行一个模型从未见过的元素。
      const shown = new Set(built.shown);
      const chosen = !saidNone && typeof a.choice === "string" && shown.has(a.choice) ? a.choice : null;
      return {
        ref: chosen,
        // score 一律读 confidence（三家代码路径一致）；缺则退回 max(prob)。含义由 score_kind 声明。
        score: a.confidence ?? sorted[0] ?? 0,
        scoreKind: p.capabilities.score_kind,
        signals: {
          pTop1: sorted[0] ?? null,
          pTop2: sorted[1] ?? null,
          margin: sorted.length >= 2 ? sorted[0]! - sorted[1]! : (sorted[0] ?? null),
        },
        options: sorted.length || built.shown.length,
        passthrough: true,          // 客户端不问子集；收窄/shortlist 是服务侧的事
        probs,
        ...(saidNone ? { abstained: true } : {}),
      };
    },

    async askChoice(req: ClosedSetRequest): Promise<ClosedSetChoice | null> {
      const refs = Object.keys(req.criteria);
      // 与 pick 同一条候选下限：结构上没得选就不发请求（JevK5 会 400）。
      if (refs.length < p.minOptions) return null;
      const reply = await ask({
        ...p.extraBody(),
        state: { ...(req.state ?? {}), goal: req.goal },
        questions: { act: { type: "choice", instructions: req.instructions, criteria: req.criteria } },
      });
      const a = reply.answers?.["act"];
      if (!a) return null;
      const probs = a.probabilities ?? {};
      const sorted = Object.values(probs).sort((x, y) => y - x);
      // 与 pick 同一条闭集不变量：题面就是 `req.criteria`（这条通道不裁剪），题面外的名字不采纳。
      const ref = typeof a.choice === "string" && refs.includes(a.choice) ? a.choice : null;
      return {
        ref,
        score: a.confidence ?? sorted[0] ?? 0,
        scoreKind: p.capabilities.score_kind,
        probs,
      };
    },

    risk: p.capabilities.risk
      ? async (goal: string, actionDesc: string) => noul({ action: actionDesc, user_goal: goal }, p.riskInstructions(goal, actionDesc))
      : undefined,

    doneVote: p.capabilities.done
      ? async (goal: string, state: unknown) => noul(state as object, p.doneInstructions(goal))
      : undefined,
  };
}
