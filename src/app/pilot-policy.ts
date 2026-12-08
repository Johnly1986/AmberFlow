/**
 * 驾驶策略的声明面与**单调收紧** merge（P3-1）。
 *
 * engine/app 是授权层（可给 waiver/handoff），caller 只能收紧，不能自授 waiver/handoff：
 * - `risk.destructive`: deny 比 waiver 紧；
 * - `completion.attest`: true 比 false 紧；
 * - `drift.audit_every_n`: 更小的正数更紧（null = 不额外审计）；
 * - `budget.max_steps`: 更小的正数更紧（null = 不额外收紧）；
 * - `escalation.on_provider_down`: stop 比 handoff 紧。
 *
 * 本模块只做纯数据合并/形状校验；不执行动作、不碰页面、不判完成。
 */
import type { PilotEffectivePolicy, PilotPolicy, PilotRiskWaiver } from "./pilot-contract.ts";

const MANAGED_KEYS = ["account", "risk", "completion", "consult", "drift", "budget", "escalation"] as const;
const RISK_MODES = ["deny", "waiver"] as const;
const ESCALATIONS = ["stop", "handoff"] as const;

export const PILOT_DEFAULT_EFFECTIVE_POLICY: PilotEffectivePolicy = {
  // 缺省**不**把用户送进登录页；要登录必须由应用/引擎层显式声明（caller 一律不许自授）。
  account: { allow_login_wall: false },
  risk: { destructive: "deny", waivers: [] },
  completion: { attest: false },
  consult: { login_wall: "off" },
  drift: { audit_every_n: null },
  budget: { max_steps: null },
  escalation: { on_provider_down: "stop" },
};

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function validWaiver(v: unknown): v is PilotRiskWaiver {
  if (!isObj(v)) return false;
  if (typeof v["pattern"] !== "string" || v["pattern"].trim() === "" || v["pattern"].length > 200) return false;
  const scope = typeof v["scope"] === "string" ? v["scope"].trim() : "";
  if (scope === "" || scope === "*" || scope.length > 200 || !scope.includes(".")) return false;
  if (typeof v["expires"] !== "string" || v["expires"].length > 40
    || !/[zZ]$|[+-]\d{2}:\d{2}$/.test(v["expires"]) || Number.isNaN(Date.parse(v["expires"]))) return false;
  return v["max_uses"] === undefined
    || (typeof v["max_uses"] === "number" && Number.isInteger(v["max_uses"]) && v["max_uses"] > 0);
}

/** 声明面形状校验：返回 null = 合法；否则给调用方一条 `config_error` 文案。 */
export function pilotPolicyProblem(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (!isObj(raw)) return "drive.policy must be a JSON object when present";
  for (const key of Object.keys(raw)) {
    if (!(MANAGED_KEYS as readonly string[]).includes(key)) return `drive.policy.${key} is not a recognized policy key`;
  }
  const account = raw["account"];
  if (account !== undefined) {
    if (!isObj(account)) return "drive.policy.account must be an object";
    const allow = account["allow_login_wall"];
    if (allow !== undefined && typeof allow !== "boolean") {
      return "drive.policy.account.allow_login_wall must be a boolean";
    }
  }
  const risk = raw["risk"];
  if (risk !== undefined) {
    if (!isObj(risk)) return "drive.policy.risk must be an object";
    const mode = risk["destructive"];
    if (mode !== undefined && !(RISK_MODES as readonly unknown[]).includes(mode)) {
      return "drive.policy.risk.destructive must be deny|waiver";
    }
    const waivers = risk["waivers"];
    if (waivers !== undefined) {
      if (!Array.isArray(waivers)) return "drive.policy.risk.waivers must be an array";
      if (waivers.length > 8) return "drive.policy.risk.waivers must have at most 8 entries";
      for (let i = 0; i < waivers.length; i += 1) {
        if (!validWaiver(waivers[i])) return `drive.policy.risk.waivers[${i}] needs pattern/scope/expires`;
      }
    }
    if (mode === "waiver" && (!Array.isArray(waivers) || waivers.length === 0)) {
      return "drive.policy.risk.destructive=waiver needs at least one scoped, expiring waiver";
    }
  }
  const completion = raw["completion"];
  if (completion !== undefined) {
    if (!isObj(completion)) return "drive.policy.completion must be an object";
    if (completion["attest"] !== undefined && typeof completion["attest"] !== "boolean") {
      return "drive.policy.completion.attest must be a boolean";
    }
  }
  const consult = raw["consult"];
  if (consult !== undefined) {
    if (!isObj(consult)) return "drive.policy.consult must be an object";
    const v = consult["login_wall"];
    if (v !== undefined && v !== "off" && v !== "ask" && v !== "shadow") {
      return "drive.policy.consult.login_wall must be off|ask|shadow";
    }
  }
  const drift = raw["drift"];
  if (drift !== undefined) {
    if (!isObj(drift)) return "drive.policy.drift must be an object";
    const n = drift["audit_every_n"];
    if (n !== undefined && (typeof n !== "number" || !Number.isInteger(n) || n < 1)) {
      return "drive.policy.drift.audit_every_n must be a positive integer";
    }
  }
  const budget = raw["budget"];
  if (budget !== undefined) {
    if (!isObj(budget)) return "drive.policy.budget must be an object";
    const n = budget["max_steps"];
    if (n !== undefined && (typeof n !== "number" || !Number.isInteger(n) || n < 1)) {
      return "drive.policy.budget.max_steps must be a positive integer";
    }
  }
  const escalation = raw["escalation"];
  if (escalation !== undefined) {
    if (!isObj(escalation)) return "drive.policy.escalation must be an object";
    const v = escalation["on_provider_down"];
    if (v !== undefined && !(ESCALATIONS as readonly unknown[]).includes(v)) {
      return "drive.policy.escalation.on_provider_down must be stop|handoff";
    }
  }
  return null;
}

function mergeWaivers(a: PilotRiskWaiver[], b: PilotRiskWaiver[]): PilotRiskWaiver[] {
  const byKey = new Map<string, PilotRiskWaiver>();
  for (const w of [...a, ...b]) {
    const key = `${w.pattern}\u0000${w.scope}`;
    const prev = byKey.get(key);
    if (prev === undefined) { byKey.set(key, w); continue; }
    const cap = (x: PilotRiskWaiver): number => x.max_uses ?? 1;
    byKey.set(key, {
      pattern: w.pattern, scope: w.scope,
      expires: Date.parse(w.expires) < Date.parse(prev.expires) ? w.expires : prev.expires,
      max_uses: Math.min(cap(w), cap(prev)),
    });
  }
  return [...byKey.values()].slice(0, 8).map((w) => ({
    pattern: w.pattern, scope: w.scope, expires: w.expires,
    ...(w.max_uses === undefined ? {} : { max_uses: w.max_uses }),
  }));
}

export interface PilotWaiverMatch { key: string; expires: string; pattern: string; scope: string; destructive_key: string }

/** 危险动作的声明期授权匹配：模式 + scope + 未过期 + 剩余次数，四条同时成立。 */
export function waiverFor(
  policy: PilotEffectivePolicy | null,
  op: string,
  targetFull: string,
  currentHost: string | null,
  used: ReadonlyMap<string, number>,
  dangerousKey: string,
  now: number = Date.now(),
): PilotWaiverMatch | null {
  if (policy === null || policy.risk.destructive !== "waiver" || currentHost === null) return null;
  const hay = `${op} ${targetFull}`.toLowerCase();
  const host = currentHost.toLowerCase();
  for (const w of policy.risk.waivers) {
    const pattern = w.pattern.toLowerCase();
    if (!hay.includes(pattern) || !pattern.includes(dangerousKey.toLowerCase())) continue;
    const scope = w.scope.trim().toLowerCase();
    const isIp = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(scope);
    if (!(host === scope || (!isIp && host.endsWith("." + scope)))) continue;
    if (Number.isNaN(Date.parse(w.expires)) || Date.parse(w.expires) <= now) continue;
    const cap = Number.isInteger(w.max_uses) && (w.max_uses as number) > 0 ? w.max_uses as number : 1;
    const key = `${w.pattern}\u0000${w.scope}`;
    if ((used.get(key) ?? 0) >= cap) continue;
    return { key, expires: w.expires, pattern: w.pattern, scope: w.scope, destructive_key: dangerousKey };
  }
  return null;
}

/** 摘要里的紧凑策略视图（waiver 明细留在证据目录；只给计数）。 */
export interface PilotEffectivePolicyView {
  risk: { destructive: "deny" | "waiver"; waiver_count: number };
  completion: { attest: boolean };
  drift: { audit_every_n: number | null };
  budget: { max_steps: number | null };
  escalation: { on_provider_down: "stop" | "handoff" };
}

export function projectEffectivePolicy(v: unknown): PilotEffectivePolicyView | null {
  if (!isObj(v)) return null;
  const risk = isObj(v["risk"]) ? v["risk"] : {};
  const completion = isObj(v["completion"]) ? v["completion"] : {};
  const drift = isObj(v["drift"]) ? v["drift"] : {};
  const budget = isObj(v["budget"]) ? v["budget"] : {};
  const escalation = isObj(v["escalation"]) ? v["escalation"] : {};
  const mode = risk["destructive"] === "waiver" ? "waiver" : "deny";
  const count = typeof risk["waiver_count"] === "number" ? risk["waiver_count"]
    : Array.isArray(risk["waivers"]) ? risk["waivers"].length : 0;
  const view: PilotEffectivePolicyView = {
    risk: { destructive: mode, waiver_count: count },
    completion: { attest: completion["attest"] === true },
    drift: { audit_every_n: typeof drift["audit_every_n"] === "number" ? drift["audit_every_n"] : null },
    budget: { max_steps: typeof budget["max_steps"] === "number" ? budget["max_steps"] : null },
    escalation: { on_provider_down: escalation["on_provider_down"] === "handoff" ? "handoff" : "stop" },
  };
  return JSON.stringify(view).length <= 500 ? view : null;
}

/** caller 面（Agent/session request）额外限制：不能授予 waiver 或放宽 escalation。 */
export function pilotCallerPolicyProblem(raw: unknown): string | null {
  const base = pilotPolicyProblem(raw);
  if (base !== null) return base;
  if (!isObj(raw)) return null;
  const risk = raw["risk"];
  if (isObj(risk) && risk["destructive"] === "waiver") {
    return "drive.policy.risk.destructive=waiver is only allowed from the app/engine layer, not the caller";
  }
  const escalation = raw["escalation"];
  if (isObj(escalation) && escalation["on_provider_down"] === "handoff") {
    return "drive.policy.escalation.on_provider_down=handoff is only allowed from the app/engine layer, not the caller";
  }
  // 登录墙咨询 = 暂停驾驶等人类批准，caller 自授等于给自己开免费暂停通道。
  const consult = raw["consult"];
  if (isObj(consult) && (consult["login_wall"] === "ask" || consult["login_wall"] === "shadow")) {
    return "drive.policy.consult.login_wall=ask|shadow is only allowed from the app/engine layer, not the caller";
  }
  // 账号墙授权只能由 app/engine 层给：caller（Agent/会话请求）自授等于把"默认不进登录页"关掉。
  const account = raw["account"];
  if (isObj(account) && account["allow_login_wall"] === true) {
    return "drive.policy.account.allow_login_wall is only allowed from the app/engine layer, not the caller";
  }
  return null;
}

/** 纯 merge：engine/app 是授权层，caller 只能收紧；caller 不能自授 waiver/handoff。 */
export function mergePolicy(
  engine?: PilotPolicy | null,
  app?: PilotPolicy | null,
  caller?: PilotPolicy | null,
): PilotEffectivePolicy {
  const eff = structuredClone(PILOT_DEFAULT_EFFECTIVE_POLICY);
  let hasWaiver = false;
  let hasDeny = false;
  let hasHandoff = false;
  let hasStop = false;
  const waivers: PilotRiskWaiver[] = [];
  // engine/app：可授予 waiver/handoff；caller：只能 deny/stop/attest/缩小预算。
  for (const [source, authoritative] of [[engine, true], [app, true], [caller, false]] as const) {
    if (source === undefined || source === null) continue;
    const risk = source.risk;
    if (risk !== undefined) {
      if (risk.destructive === "deny") hasDeny = true;
      if (risk.destructive === "waiver" && authoritative) hasWaiver = true;
      if (authoritative) waivers.push(...(risk.waivers ?? []));
    }
    if (source.account?.allow_login_wall === true && authoritative) eff.account.allow_login_wall = true;
    if (source.completion?.attest === true) eff.completion.attest = true;
    // 登录墙咨询只能由 app/engine 层打开（caller 自授在 pilotCallerPolicyProblem 拒绝）。
    if (authoritative && source.consult?.login_wall === "ask") eff.consult.login_wall = "ask";
    else if (authoritative && source.consult?.login_wall === "shadow" && eff.consult.login_wall === "off") {
      eff.consult.login_wall = "shadow";
    }
    const n = source.drift?.audit_every_n;
    if (typeof n === "number" && Number.isInteger(n) && n > 0) {
      eff.drift.audit_every_n = eff.drift.audit_every_n === null ? n : Math.min(eff.drift.audit_every_n, n);
    }
    const m = source.budget?.max_steps;
    if (typeof m === "number" && Number.isInteger(m) && m > 0) {
      eff.budget.max_steps = eff.budget.max_steps === null ? m : Math.min(eff.budget.max_steps, m);
    }
    if (source.escalation?.on_provider_down === "stop") hasStop = true;
    if (source.escalation?.on_provider_down === "handoff" && authoritative) hasHandoff = true;
  }
  eff.risk.destructive = hasWaiver && !hasDeny && waivers.length > 0 ? "waiver" : "deny";
  eff.risk.waivers = eff.risk.destructive === "waiver" ? mergeWaivers([], waivers) : [];
  eff.escalation.on_provider_down = hasHandoff && !hasStop ? "handoff" : "stop";
  return eff;
}
