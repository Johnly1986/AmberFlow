/**
 * **OpenAI Decisions API 适配器**（`POST /v1/decisions`，2026 GA，当前唯一原生模型 `gpt-6-luna`）。
 *
 * 与 System One 的差异（这是两个协议，不是一种协议的两个方言）：
 *   - 题型叫 `predicate`（≈ noul）、`choice`、`score`；题目是**数组**（`name` 标识），不是 map；
 *   - 请求是 `input`（字符串或消息数组）+ `questions[]`；响应是 `answers[]`；
 *   - choice/score 的 `probabilities` 是**数组** `[{value, probability}]`，System One 是 map；
 *   - 显式的 `refusal` 答案：我们把它映射成"没答"（pick 返回 null），不拿它当低置信。
 *
 * 本文件只实现本项目用到的三种能力：pick（choice）/ risk（predicate）/ doneVote（predicate）/
 * askChoice（闭集 choice）。协议差异全部收在这里；执行器仍只认 `DecisionProvider`。
 */
import type {
  ChoiceOutcome, ChoiceRequest, ClosedSetChoice, ClosedSetRequest, DecisionProvider,
  ProviderCapabilities,
} from "./decision-provider.ts";
import { DECISION_REQUEST_TIMEOUT_MS } from "../support/tuning.ts";
import { ariaInteractiveLines, criteriaView, stateText, urlOf } from "../engine/extraction.ts";
import { choiceInstructions, RISK_INSTRUCTIONS_SHORT, doneInstructionsShort } from "../prompts/model-prompts.ts";

const CAPABILITIES: ProviderCapabilities = {
  choice: true,
  risk: true,
  done: true,
  shortlist: false,
  score_kind: "calibrated_prob",
  // DC4：OpenAI Decisions 档消费 L0–L4（与统一决策服务同档）。
  context: "full",
};

/** 当前 OpenAI 原生 Decisions 唯一的模型；留空时用它。 */
export const OPENAI_DECISIONS_DEFAULT_MODEL = "gpt-6-luna";

export interface OpenAIDecisionsOptions {
  /** 完整端点（已归一成 `…/v1/decisions`）。 */
  endpoint: string;
  /**
   * 端点**每次现读**（与 System One 同一纪律：启动后改配置也生效）。给了就以它为准，
   * `endpoint` 只作静态缺省（测试/直连）。返回 null = 没配地址。
   */
  resolveEndpoint?: () => string | null;
  model?: string;
  apiKey?: string;
  /** 密钥**每次现读**（同端点：运行期轮换/改配置生效）；缺省用上面的 `apiKey` 静态值。 */
  resolveApiKey?: () => string | null;
  floor?: number;
  timeoutMs?: number;
  /** 额外请求头，每次现读（`AMBERFLOW_DECISION_HEADERS`；路由头与 Authorization 分开）。 */
  resolveHeaders?: () => Record<string, string> | null;
  /** 解析期健康检查（缺地址/缺 key 等）；由统一配置层传入。 */
  configError?: () => string | null;
  fetchImpl?: typeof fetch;
}

/** OpenAI Decisions 端点归一化：host → `/v1/decisions`；`…/v1` → `…/v1/decisions`。 */
export function normalizeOpenAIDecisionsEndpoint(raw: string): string {
  const text = raw.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  const url = new URL(withScheme);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`服务地址必须是 http(s) URL（收到 ${JSON.stringify(raw)}）`);
  }
  // userinfo 会被原样带进错误消息（`不可达（${endpoint}）`）与 report：凭据走 `_API_KEY`，不进 URL。
  if (url.username !== "" || url.password !== "") {
    throw new Error(`服务地址不能带 user:password（凭据请用 AMBERFLOW_DECISION_API_KEY）`);
  }
  if (url.search !== "" || url.hash !== "") {
    throw new Error(`服务地址不能带查询串/片段（收到 ${JSON.stringify(raw)}）`);
  }
  let pathname = url.pathname.replace(/\/+$/, "");
  if (!/\/decisions$/i.test(pathname)) {
    pathname = /\/v1$/i.test(pathname) ? `${pathname}/decisions` : `${pathname}/v1/decisions`;
  }
  url.pathname = pathname;
  return url.toString().replace(/\/$/, "");
}

type OpenAIDecisionType = "predicate" | "choice" | "score" | "refusal";
interface OpenAIDecisionAnswer {
  type?: OpenAIDecisionType;
  name?: string;
  choice?: string | boolean;
  probability?: number;
  score?: number;
  confidence?: number;
  probabilities?: Array<{ value?: string | number | boolean; label?: string; probability?: number }>;
}
interface OpenAIDecisionsReply {
  answers?: OpenAIDecisionAnswer[];
  usage?: { input_tokens?: number };
  error?: { message?: string; type?: string; code?: string } | string;
}

function errorText(reply: OpenAIDecisionsReply | null, status: number): string {
  const e = reply?.error;
  if (typeof e === "string" && e.trim()) return e.trim();
  if (e && typeof e === "object") {
    return [e.message, e.code, e.type].filter((x): x is string => typeof x === "string" && x.trim() !== "").join(" · ")
      || `(HTTP ${status})`;
  }
  return `(HTTP ${status}，无 error 字段)`;
}

function probRecord(answer: OpenAIDecisionAnswer | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of answer?.probabilities ?? []) {
    if (item.value === undefined) continue;
    if (typeof item.probability === "number") out[String(item.value)] = item.probability;
  }
  return out;
}

function outcomeFromChoice(
  answer: OpenAIDecisionAnswer | undefined, asked: string[], scoreKind: ProviderCapabilities["score_kind"],
): ChoiceOutcome {
  const probs = probRecord(answer);
  const sorted = Object.values(probs).sort((a, b) => b - a);
  const rawChoice = answer?.choice;
  // 显式弃权：`none` 是池外值，被判为 null 之前先记下模型"确实说不行"这个判断。
  const saidNone = typeof rawChoice === "string" && rawChoice.trim().toLowerCase() === "none";
  const ref = !saidNone && typeof rawChoice === "string" && asked.includes(rawChoice) ? rawChoice : null;
  return {
    ref,
    score: answer?.confidence ?? sorted[0] ?? 0,
    scoreKind,
    signals: {
      pTop1: sorted[0] ?? null,
      pTop2: sorted[1] ?? null,
      margin: sorted.length >= 2 ? sorted[0]! - sorted[1]! : (sorted[0] ?? null),
    },
    options: sorted.length || asked.length,
    passthrough: true,
    probs,
    ...(saidNone ? { abstained: true } : {}),
  };
}

const emptyChoiceOutcome = (scoreKind: ProviderCapabilities["score_kind"], asked: number): ChoiceOutcome => ({
  ref: null, score: 0, scoreKind,
  signals: { pTop1: null, pTop2: null, margin: null },
  options: asked, passthrough: true, probs: {},
});

/** 把页面/目标压成 `input` 字符串（OpenAI Decisions 的 input 可以是字符串）。 */
async function pickInput(req: ChoiceRequest): Promise<string> {
  const parts = [`Goal: ${req.goal}`];
  try {
    const url = urlOf(req.page);
    if (url) parts.push(`URL: ${url}`);
  } catch { /* fake page 无 url */ }
  try {
    const title = await req.page.title();
    if (title) parts.push(`Title: ${title}`);
  } catch { /* 同上 */ }
  try {
    const text = await stateText(req.page, req.goal);
    if (text) parts.push(`Page:\n${text}`);
  } catch { /* fake page/死页：少正文 */ }
  return parts.join("\n");
}

/**
 * 一个 OpenAI Decisions 服务 → 一个 `DecisionProvider`。
 * 名字固定 `decision-service`（和 System One 的统一配置层共用 provider id），
 * 具体协议由统一配置的 `AMBERFLOW_DECISION_PROTOCOL` 决定。
 */
export function openaiDecisionsProvider(opts: OpenAIDecisionsOptions): DecisionProvider {
  const staticEndpoint = opts.endpoint;
  const model = opts.model?.trim() || OPENAI_DECISIONS_DEFAULT_MODEL;
  const apiKey = opts.apiKey?.trim() ?? "";
  const timeoutMs = opts.timeoutMs ?? DECISION_REQUEST_TIMEOUT_MS;
  const doFetch = opts.fetchImpl ?? fetch;

  async function ask(input: string, questions: Array<Record<string, unknown>>): Promise<OpenAIDecisionsReply> {
    // 端点/密钥/请求头**每次现读**：服务地址与凭据可以在进程运行期间被配置层改写，构造期冻结
    // 会让"改了配置要重启"变成静默的旧值。
    let endpoint: string | null;
    try {
      endpoint = opts.resolveEndpoint === undefined ? staticEndpoint : opts.resolveEndpoint();
    } catch (e) {
      // 归一化的畸形 URL/查询串/userinfo 在这一层抛：那是配置错误，不是网络故障。
      throw new Error(`统一决策服务（OpenAI Decisions）配置错误：${(e as Error).message}`);
    }
    if (endpoint === null || endpoint === "") {
      throw new Error("统一决策服务（OpenAI Decisions）没有配置地址：设 AMBERFLOW_DECISION_BASE_URL"
        + "（也可直接给完整 …/v1/decisions）");
    }
    const headers: Record<string, string> = { "content-type": "application/json" };
    const liveKey = (opts.resolveApiKey === undefined ? apiKey : (opts.resolveApiKey() ?? "").trim());
    if (liveKey !== "") headers.authorization = `Bearer ${liveKey}`;
    Object.assign(headers, opts.resolveHeaders?.() ?? {});
    let res: Response;
    try {
      res = await doFetch(endpoint, {
        method: "POST", headers,
        body: JSON.stringify({ model, input, questions }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      // 地址归一化（畸形 URL/查询串）在这一层也可能抛：那是配置错误，不是网络故障——
      // 分开说，否则兜底方会去查网线。
      const msg = (e as Error).message;
      if (/服务地址/.test(msg)) throw new Error(`统一决策服务（OpenAI Decisions）配置错误：${msg}`);
      throw new Error(`统一决策服务（OpenAI Decisions）不可达（${endpoint}）：`
        + `${msg}。检查网络与 AMBERFLOW_DECISION_BASE_URL。`);
    }
    // 响应体先按文本读一次再解析：非 JSON 的 2xx 不能静默变成"没答/低分"——那是把基础设施
    // 故障（网关登录页、HTML 错误页）伪装成模型意见；非 JSON 的错误体原文也能进错误消息。
    const raw = await res.text().catch(() => "");
    let json: OpenAIDecisionsReply | null = null;
    try { json = raw === "" ? null : (JSON.parse(raw) as OpenAIDecisionsReply); } catch { /* 非 JSON：走下方透传 */ }
    if (!res.ok) throw new Error(`统一决策服务（OpenAI Decisions）返回 ${res.status}：${errorText(json, res.status)}`);
    if (json === null) {
      throw new Error(`统一决策服务（OpenAI Decisions）返回 ${res.status}，但响应体不是 JSON：`
        + `${raw.trim().slice(0, 200) || "（空 body）"}`);
    }
    return json;
  }

  async function predicate(state: string, instructions: string): Promise<number | null> {
    const reply = await ask(state, [{ type: "predicate", name: "q", instructions }]);
    const answer = reply.answers?.find((a) => a.name === "q");
    if (!answer || answer.type === "refusal") return null;
    return typeof answer.probability === "number" ? answer.probability : null;
  }

  return {
    name: "decision-service",
    version: model,
    capabilities: CAPABILITIES,
    ...(opts.floor === undefined ? {} : { floor: opts.floor }),
    ...(opts.configError === undefined ? {} : { configError: opts.configError }),

    async pick(req: ChoiceRequest): Promise<ChoiceOutcome> {
      const refs = (req.narrow ?? Object.keys(req.elems)).filter(
        (r) => !req.forbidden.has(r) && req.elems[r] !== undefined,
      );
      if (refs.length < 1) return emptyChoiceOutcome(CAPABILITIES.score_kind, refs.length);
      // 候选渲染与 laya/SystemOne 同一张 criteriaView（同文案选项行带 [near] 消歧）；
      // fake page（无 locator）抛错时退回裸 label——题照问，不因测试桩缺形状而崩（B4）。
      let criteria: Record<string, string>;
      try {
        const pool = Object.fromEntries(refs.map((r) => [r, req.elems[r]!]));
        criteria = criteriaView(pool, new Set(), await ariaInteractiveLines(req.page), req.notes);
      } catch {
        criteria = Object.fromEntries(refs.map((r) => [r, String(req.elems[r]?.["label"] ?? r)]));
      }
      const reply = await ask(await pickInput(req), [{
        type: "choice",
        name: "act",
        instructions: choiceInstructions(req.goal),
        choices: refs.map((ref) => ({
          value: ref,
          description: criteria[ref] ?? String(req.elems[ref]?.["label"] ?? ref),
        })),
      }]);
      const answer = reply.answers?.find((a) => a.name === "act");
      if (!answer || answer.type === "refusal") return emptyChoiceOutcome(CAPABILITIES.score_kind, refs.length);
      return outcomeFromChoice(answer, refs, CAPABILITIES.score_kind);
    },

    async askChoice(req: ClosedSetRequest): Promise<ClosedSetChoice | null> {
      const refs = Object.keys(req.criteria);
      if (refs.length < 1) return null;
      const reply = await ask(JSON.stringify({ ...(req.state ?? {}), goal: req.goal }), [{
        type: "choice", name: "act", instructions: req.instructions,
        choices: refs.map((ref) => ({ value: ref, description: req.criteria[ref] })),
      }]);
      const answer = reply.answers?.find((a) => a.name === "act");
      if (!answer || answer.type === "refusal") return null;
      const probs = probRecord(answer);
      const sorted = Object.values(probs).sort((a, b) => b - a);
      const choice = typeof answer.choice === "string" && refs.includes(answer.choice) ? answer.choice : null;
      return {
        ref: choice,
        score: answer.confidence ?? sorted[0] ?? 0,
        scoreKind: CAPABILITIES.score_kind,
        probs,
      };
    },

    risk: async (goal: string, actionDesc: string) => {
      const p = await predicate(
        JSON.stringify({ action: actionDesc, user_goal: goal }),
        RISK_INSTRUCTIONS_SHORT,
      );
      if (p === null) throw new Error("统一决策服务（OpenAI Decisions）拒绝回答风险题（refusal）");
      return p;
    },

    doneVote: async (goal: string, state: unknown) => {
      const p = await predicate(
        typeof state === "string" ? state : JSON.stringify(state),
        doneInstructionsShort(goal),
      );
      return p ?? 0;
    },
  };
}
