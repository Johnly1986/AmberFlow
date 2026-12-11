/**
 * **统一决策服务配置层** —— 用「服务地址 + 模型名 + 密钥」（+ 可选协议/刻度）替代
 * 每家 provider 各一套环境变量（`TOKEN_PLAN_*` / `BAILIAN_*` / `JEVK5_*` / `DASHSCOPE_*`）。
 *
 * 为什么需要它（项目方提出）：调研发现决策模型已经收敛成两条协议
 * （TypeSafe **System One**、OpenAI **Decisions API**），而本仓接一家服务就要记一套变量名。
 * 统一层把"接一个新服务"变成改三个值（地址/模型/密钥），provider 细节交给协议适配器。
 *
 * 选择规则（项目方纠正）：**有服务地址就是线上服务**，不再需要 provider 键；
 * 没有地址才用本地模型。地址/密钥/模型三件套本身就是完整的选择依据。
 *
 * 本轮支持：
 *   - `AMBERFLOW_DECISION_BASE_URL`  服务地址（host、`…/v1`、`…/compatible-mode/v1` 或完整
 *                                   `…/v1/systemone` 都行；System One 会自动补 `/v1/systemone`）
 *   - `AMBERFLOW_DECISION_MODEL`     模型名（随请求体 `model` 发；服务不要求时可空）
 *   - `AMBERFLOW_DECISION_API_KEY`   密钥（Bearer；本地自托管无认证可留空）
 *   - 可选：`AMBERFLOW_DECISION_PROTOCOL`（缺省按 URL 推断；显式可填 `systemone` /
 *     `openai-decisions`，两条协议都已实现）、
 *     `AMBERFLOW_DECISION_FLOOR`（闸门刻度）、`AMBERFLOW_DECISION_SCORE_KIND`、
 *     `AMBERFLOW_DECISION_TIMEOUT_MS`、`AMBERFLOW_DECISION_STATE_CONTEXT`（`0` 关闭带上文）、
 *     `AMBERFLOW_DECISION_MIN_OPTIONS`（choice 选项下限，自托管 JevK5 需要 2）
 *
 * 设计纪律：
 *   1. 端点/密钥**每次现读**（测试可临时注入；启动后改配置也生效）；
 *   2. 既然配了服务地址就是要用服务：缺密钥/坏协议在解析期响亮报错，不静默降级；
 *   3. 错误消息点名缺什么、怎么补；不把外部主机/密钥写进代码或默认值。
 */
import type { DecisionProvider, ProviderCapabilities } from "./decision-provider.ts";
import { stateText, urlOf } from "../engine/extraction.ts";
import { systemOneClient, type SystemOneProfile } from "./system-one-client.ts";
import { normalizeOpenAIDecisionsEndpoint, openaiDecisionsProvider } from "./decision-openai.ts";
import { DECISION_SERVICE_KEYS } from "../support/config-schema.ts";
import { DECISION_REQUEST_TIMEOUT_MS } from "../support/tuning.ts";
import { envText } from "../support/decision-env.ts";
import { choiceInstructions, RISK_INSTRUCTIONS_SHORT, doneInstructionsShort } from "../prompts/model-prompts.ts";

export { DECISION_SERVICE_KEYS };



export type DecisionServiceProtocol = "systemone" | "openai-decisions";

const CAPABILITIES: ProviderCapabilities = {
  choice: true,
  risk: true,
  done: true,
  shortlist: false,
  score_kind: "calibrated_prob",
  // DC4：决策服务档消费 L0–L4（goal/候选/注记/计划叙事/站点知识）。
  context: "full",
};

/** `AMBERFLOW_DECISION_BASE_URL`，空串 = 未配置。 */
export function serviceBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return envText(env, "AMBERFLOW_DECISION_BASE_URL");
}

export function serviceModel(env: NodeJS.ProcessEnv = process.env): string {
  return envText(env, "AMBERFLOW_DECISION_MODEL");
}

export function serviceApiKey(env: NodeJS.ProcessEnv = process.env): string {
  return envText(env, "AMBERFLOW_DECISION_API_KEY");
}

/**
 * 额外请求头（`AMBERFLOW_DECISION_HEADERS`，JSON 对象；空/坏 JSON = 不带头）。
 * 只服务"网关要求路由头"这一类真实 provider（如 `{"x-opencode-session":"..."}`）——
 * 与 Authorization 分开：前者是路由，后者是身份。坏 JSON 静默降级为不带头（不崩整条计划），
 * 因为头的缺失只会让服务端拒绝，而拒绝会以 provider 失败如实上报。
 */
export function serviceHeaders(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const raw = envText(env, "AMBERFLOW_DECISION_HEADERS").trim();
  if (raw === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && k.trim() !== "") out[k.trim()] = v;
    }
    return out;
  } catch { return {}; }
}

/** 协议：显式 `AMBERFLOW_DECISION_PROTOCOL` 优先；否则按 URL 形状推断（默认 systemone）。 */
export function serviceProtocol(env: NodeJS.ProcessEnv = process.env): DecisionServiceProtocol | string {
  const declared = envText(env, "AMBERFLOW_DECISION_PROTOCOL").toLowerCase() || null;
  if (declared !== null) return declared;
  const raw = serviceBaseUrl(env);
  if (raw === "") return "systemone";
  let pathname = "";
  try {
    pathname = new URL(withScheme(raw)).pathname.toLowerCase();
  } catch {
    return "systemone";
  }
  if (/\/(decisions)(\/)?$/.test(pathname) || pathname.includes("/v1/decisions")) return "openai-decisions";
  return "systemone";
}

/** 没写 scheme 时按 https 补（本地 http 必须显式写 `http://`——不要猜"localhost 是 http"）。 */
function withScheme(raw: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
}

/**
 * 把用户给的服务地址归一成 System One 端点：
 *   `<host>`（裸域名）                            → `https://<host>/v1/systemone`
 *   `http://localhost:8008`                      → `http://localhost:8008/v1/systemone`
 *   `<base>/compatible-mode/v1`                  → `<base>/compatible-mode/v1/systemone`
 *   `<base>/compatible-mode/v1/systemone`        → 原样（去掉尾部 `/`）
 * 其它自定义 base path（反代前缀）也按 `<base>/v1/systemone` 补。
 */
export function normalizeSystemOneEndpoint(raw: string): string {
  const url = new URL(withScheme(raw.trim()));
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`服务地址必须是 http(s) URL（收到 ${JSON.stringify(raw)}）`);
  }
  if (url.search !== "" || url.hash !== "") {
    throw new Error(`服务地址不能带查询串/片段（收到 ${JSON.stringify(raw)}）`);
  }
  let pathname = url.pathname.replace(/\/+$/, "");
  if (!/\/systemone$/i.test(pathname)) {
    if (/\/(compatible-mode\/)?v1$/i.test(pathname)) pathname += "/systemone";
    else if (/\/compatible-mode$/i.test(pathname)) pathname += "/v1/systemone";
    else pathname += "/v1/systemone";
  }
  url.pathname = pathname;
  return url.toString().replace(/\/$/, "");
}

function isLocalHost(raw: string): boolean {
  try {
    const host = new URL(withScheme(raw)).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host.endsWith(".local");
  } catch {
    return false;
  }
}

function parseFloatInRange(raw: string | undefined, _key: string): number | null {
  const text = (raw ?? "").trim();
  if (text === "") return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

/**
 * 统一配置的可用性检查（`null` = 可用的；字符串 = 缺什么/错在哪）。
 * 与旧 provider 同一口径：**重配置错误在解析期就红**，不等到第一个需要模型的步。
 */
export function serviceConfigError(env: NodeJS.ProcessEnv = process.env): string | null {
  const base = serviceBaseUrl(env);
  if (base === "") {
    return "缺服务地址：设 AMBERFLOW_DECISION_BASE_URL（如 https://<服务地址> 或 "
      + "http://localhost:8008；也可直接给完整 …/v1/systemone）";
  }
  const protocol = serviceProtocol(env);
  if (protocol !== "systemone" && protocol !== "openai-decisions") {
    return `AMBERFLOW_DECISION_PROTOCOL=${JSON.stringify(protocol)} 不支持`
      + "（当前支持 systemone / openai-decisions）";
  }
  try {
    if (protocol === "openai-decisions") normalizeOpenAIDecisionsEndpoint(base);
    else normalizeSystemOneEndpoint(base);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  if (serviceApiKey(env) === "" && !isLocalHost(base)) {
    return "缺 API key：设 AMBERFLOW_DECISION_API_KEY（只从环境/配置按名读，不写进代码/产物）；"
      + "本地自托管（localhost/127.0.0.1）可留空";
  }
  const floor = parseFloatInRange(env.AMBERFLOW_DECISION_FLOOR, "AMBERFLOW_DECISION_FLOOR");
  if (envText(env, "AMBERFLOW_DECISION_FLOOR") !== "" && (floor === null || floor < 0 || floor > 1)) {
    return "AMBERFLOW_DECISION_FLOOR 必须是 0–1 的数字";
  }
  const kind = envText(env, "AMBERFLOW_DECISION_SCORE_KIND");
  if (kind !== "" && !["calibrated_prob", "entropy_conf", "rank_only"].includes(kind)) {
    return "AMBERFLOW_DECISION_SCORE_KIND 只能是 calibrated_prob / entropy_conf / rank_only";
  }
  const timeout = envText(env, "AMBERFLOW_DECISION_TIMEOUT_MS");
  if (timeout !== "" && (!Number.isFinite(Number(timeout)) || Number(timeout) <= 0)) {
    return "AMBERFLOW_DECISION_TIMEOUT_MS 必须是正整数";
  }
  const minOptions = envText(env, "AMBERFLOW_DECISION_MIN_OPTIONS");
  if (minOptions !== "" && (!Number.isInteger(Number(minOptions)) || Number(minOptions) < 1)) {
    return "AMBERFLOW_DECISION_MIN_OPTIONS 必须 ≥1 的整数";
  }
  // OpenAI Decisions 协议没有"选项下限/状态上下文/score 语义/调试日志"这几个面：设了却没生效
  // 就是"配置了没反应"，与坏值同一条纪律——解析期就说清（而不是让操作者以为它生效了）。
  if (protocol === "openai-decisions") {
    const ignored = ["AMBERFLOW_DECISION_MIN_OPTIONS", "AMBERFLOW_DECISION_STATE_CONTEXT",
      "AMBERFLOW_DECISION_SCORE_KIND", "AMBERFLOW_DECISION_LOG"]
      .filter((k) => envText(env, k) !== "");
    if (ignored.length > 0) {
      return `${ignored.join(" / ")} 只在 systemone 协议生效；当前 AMBERFLOW_DECISION_PROTOCOL=openai-decisions，`
        + "这些键不会影响请求——删掉它们，或改用 systemone 协议";
    }
  }
  return null;
}

/** 读统一配置的 profile；`systemOneClient(profile)` 就是 provider。 */
export function systemOneServiceProfile(env: NodeJS.ProcessEnv = process.env): SystemOneProfile {
  const model = serviceModel(env);
  const floorKind = envText(env, "AMBERFLOW_DECISION_SCORE_KIND") || CAPABILITIES.score_kind;
  const scoreKind = floorKind as ProviderCapabilities["score_kind"];
  const timeout = Number(envText(env, "AMBERFLOW_DECISION_TIMEOUT_MS") || String(DECISION_REQUEST_TIMEOUT_MS));
  const minOptions = Number(envText(env, "AMBERFLOW_DECISION_MIN_OPTIONS") || "1");
  const stateContext = envText(env, "AMBERFLOW_DECISION_STATE_CONTEXT") !== "0";
  return {
    name: "decision-service",
    version: model !== "" ? model : "systemone",
    label: "统一决策服务",
    capabilities: { ...CAPABILITIES, score_kind: scoreKind },
    resolveEndpoint: () => {
      const raw = serviceBaseUrl(env);
      if (raw === "") return null;
      return normalizeSystemOneEndpoint(raw);
    },
    endpointHint: "设 AMBERFLOW_DECISION_BASE_URL（服务地址；System One 会自动补 /v1/systemone）",
    resolveAuth: () => {
      const key = serviceApiKey(env);
      if (!key) return "";          // 本地自托管可无认证：不发 Authorization 头
      return key;
    },
    resolveHeaders: () => serviceHeaders(env),
    extraBody: () => (model !== "" ? { model } : {}),
    minOptions: Number.isInteger(minOptions) && minOptions >= 1 ? minOptions : 1,
    validateChoiceInPool: true,
    // S5b：SystemOne 的 state 是不透明包 ⇒ 统一决策服务接受结构化 state_digest
    // （`meta.policy.decision_state.context: "delta"` 时执行器才会真的带上；缺省不带）。
    // 协议没有版本字段：这是 state 内的**可选**键，老服务忽略未知键即向后兼容。
    stateDigest: true,
    choiceInstructions,
    ...(stateContext ? {
      stateBuilder: async (req) => {
        const st: Record<string, unknown> = { goal: req.goal };
        try { st.url = urlOf(req.page); } catch { /* 无 url 就不带 */ }
        try { st.title = await req.page.title(); } catch { /* 同上 */ }
        try {
          const text = await stateText(req.page, req.goal);
          if (text) st.main_text = text;
        } catch { /* fake page/死页：少正文，题照问 */ }
        return st;
      },
    } : {}),
    riskInstructions: () => RISK_INSTRUCTIONS_SHORT,
    doneInstructions: doneInstructionsShort,
    unreachableHint: "检查网络与 AMBERFLOW_DECISION_BASE_URL；密钥只从环境/配置按名读："
      + "AMBERFLOW_DECISION_API_KEY。",
    configError: () => serviceConfigError(env),
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DECISION_REQUEST_TIMEOUT_MS,
  };
}

/** 统一配置 → DecisionProvider（名字固定 `decision-service`，协议由 AMBERFLOW_DECISION_PROTOCOL 决定）。 */
export function decisionServiceProvider(env: NodeJS.ProcessEnv = process.env): DecisionProvider {
  const floor = parseFloatInRange(env.AMBERFLOW_DECISION_FLOOR, "AMBERFLOW_DECISION_FLOOR");
  if (serviceProtocol(env) === "openai-decisions") {
    return openaiDecisionsProvider({
      // 地址**每次现读**（端点/密钥/头都跟着当前配置走）：启动后改配置也生效；地址为空/畸形
      // 时由 configError 在解析期先说清，这里不再在构造期硬归一（那会抛裸 TypeError）。
      endpoint: "",
      resolveEndpoint: () => {
        const raw = serviceBaseUrl(env);
        return raw === "" ? null : normalizeOpenAIDecisionsEndpoint(raw);
      },
      resolveHeaders: () => serviceHeaders(env),
      model: serviceModel(env),
      apiKey: serviceApiKey(env),
      resolveApiKey: () => serviceApiKey(env),
      ...(floor === null ? {} : { floor }),
      timeoutMs: Number(envText(env, "AMBERFLOW_DECISION_TIMEOUT_MS") || String(DECISION_REQUEST_TIMEOUT_MS)),
      configError: () => serviceConfigError(env),
    });
  }
  const profile = systemOneServiceProfile(env);
  const provider = systemOneClient(profile);
  return floor === null ? provider : { ...provider, floor };
}

let registered = false;
/** 注册进 provider 注册表（有服务地址时自动选中；`--provider decision-service` 也可显式点名）。幂等。 */
export async function registerDecisionService(): Promise<void> {
  if (registered) return;
  const { registerDecisionProvider } = await import("./decision-provider.ts");
  registerDecisionProvider("decision-service", () => decisionServiceProvider());
  registered = true;
}
