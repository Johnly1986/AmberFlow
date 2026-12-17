/**
 * verify-session-protocol —— 会话协议规格的纯离线 lane（无浏览器/网络/模型）。
 *
 * 断言：共享向量在引擎/桥/CLI 启动选项三面通过；桥生成物的 spec/向量/digest 与源一致且行为一致；
 * 引擎 L5 adapter 与协议入口一致；无浏览器坏请求返回统一错误对象 `{code, reason, field,
 * details?, allowed?}`（旧顶层 `allowed_*`/`problems`/`needs_value` 等退役，handler 生成的
 * `needs_value`/`set_range` 与委托 errors 同形）；共享字段两面 reason 字节相等；桥
 * `renderSessionResult` 渲染 `field`/`allowed`/`details.problems`/`details.needs_value` 且有界；
 * `wait_for` 540s 上界/看门狗不变量、`extract` 500 界与模型可见 20 行分页（more/下一页 offset 按已显示行数）；
 * 引擎 act 在旧 `doAct` 副作用之后才校验的 target/scroll 字段仍按旧时序落回 handler
 * （`actionCount`/record hints 观察不变）；CLI 非法启动选项仍是 usage 错误（exit 2）。
 *
 * 用法：node --experimental-strip-types tools/verify-session-protocol.ts
 * 退出码：0 全过 / 1 任一断言红。
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { inlinedInterpreterProblems, readInterpreterInlined, zeroDepSourceProblems } from "./session-protocol-inline.ts";
import { SessionRuntime } from "../src/app/session-runtime.ts";
import { readEngineCall } from "../src/app/session-protocol-engine.ts";
import { runActPost } from "../src/app/session-act-post.ts";
import { doWaitFor } from "../src/app/session-runtime-evidence.ts";
import {
  SESSION_EXTRACT_LIMITS,
  SESSION_ELEMENT_VIEW_LIMITS,
  SESSION_OBSERVE_LIMITS,
  SESSION_SNAPSHOT_LIMITS,
  SESSION_TIMEOUTS,
  SESSION_WAIT_FOR_LIMITS,
  SESSION_WATCHDOG,
} from "../src/support/session-contract.ts";
import {
  boundProtocolAllowed,
  boundProtocolDetails,
  readBridgeCall,
  readStartOptions,
  SESSION_PROTOCOL,
  shapeProtocolError,
  verifyProtocolVectors,
} from "../src/support/session-protocol.ts";
import { SESSION_PROTOCOL_VECTORS } from "../src/support/session-protocol-vectors.ts";
import { SESSION_TOOL_PARAMETERS } from "../src/support/session-tool-parameters.ts";
import {
  BRIDGE_SESSION_PROTOCOL_DIGEST,
  BRIDGE_SESSION_PROTOCOL_SPEC,
  BRIDGE_SESSION_TOOL_PARAMETERS,
  BRIDGE_SESSION_PROTOCOL_VECTORS,
  readBridgeCall as readGeneratedBridgeCall,
} from "../integrations/dsh-bridge/src/session-protocol.generated.ts";
import { renderSessionResult } from "../integrations/dsh-bridge/src/index.ts";
import { ELEMENT_DEFAULT_MAX } from "../integrations/dsh-bridge/src/element-view.ts";
import { SESSION_EVIDENCE_CAP_TABLE, SESSION_HANDOFF_CAP_TABLE } from "../src/support/session-contract.ts";
import { projectHandoff as sourceProjectHandoff } from "../src/support/session-projection.ts";
import {
  projectAfter as sourceProjectAfter,
  projectPostExtractBridge as sourceProjectPostExtractBridge,
  projectPostExtractEngine as sourceProjectPostExtractEngine,
  projectPostRead as sourceProjectPostRead,
} from "../src/support/session-projection-after.ts";
import {
  BRIDGE_SESSION_PROJECTION_DIGEST,
  BRIDGE_SESSION_PROJECTION_SPEC,
  projectAfter as generatedProjectAfter,
  projectHandoff as generatedProjectHandoff,
} from "../integrations/dsh-bridge/src/session-projection.generated.ts";

const REPO = path.resolve(import.meta.dirname, "..");
const problems: string[] = [];

const show = (value: unknown): string => {
  const text = JSON.stringify(value);
  return text === undefined ? String(value) : text.length > 500 ? `${text.slice(0, 500)}…` : text;
};

const check = (label: string, ok: boolean, detail = ""): void => {
  if (!ok) problems.push(`${label}${detail === "" ? "" : `: ${detail}`}`);
};

const sameJson = (a: unknown, b: unknown): boolean => {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (typeof v === "object" && v !== null) {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v as Record<string, unknown>).sort()) {
        out[key] = norm((v as Record<string, unknown>)[key]);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
};

// 旧顶层错误键已退役：响应里出现任一即红（问题/允许值/缺值一律走 details/allowed/field）。
const LEGACY_ERROR_KEYS = [
  "allowed_types", "allowed_ops", "allowed_modes", "allowed_cmds", "allowed_actions",
  "allowed_formats", "allowed_drivers", "allowed_act_ops", "allowed_act_ops_with_selector",
  "allowed_value_shapes", "problems", "removed_param", "hint",
];
const checkNoLegacyKeys = (label: string, response: Record<string, unknown> | undefined): void => {
  const hit = LEGACY_ERROR_KEYS.filter((key) => response !== undefined && key in response);
  check(`legacy-key ${label}`, response === undefined || hit.length === 0, `unexpected ${hit.join(",")}`);
};

/* ------------------------------------------------------------ 源共享向量 */
for (const [face, read] of [
  ["engine", (raw: unknown) => readEngineCall(raw)],
  ["bridge", readBridgeCall],
  ["cli", (raw: unknown, ctx?: { deploymentHeadful?: boolean }) => readStartOptions("cli", raw, ctx)],
] as const) {
  for (const problem of verifyProtocolVectors(SESSION_PROTOCOL_VECTORS, face, read)) problems.push(`${face}: ${problem}`);
}

/* ------------------------------------------------------------ 引擎 L5 adapter */
for (const vector of SESSION_PROTOCOL_VECTORS) {
  if (vector.face !== "engine") continue;
  const viaAdapter = readEngineCall(vector.input);
  check(`engine adapter ${vector.id}`, sameJson(viaAdapter, vector.expect));
}

/* ------------------------------------------------------------ 桥生成物与源对账 */
check("生成物 spec 与源一致", sameJson(BRIDGE_SESSION_PROTOCOL_SPEC, SESSION_PROTOCOL));
check("生成物向量与源一致", sameJson(BRIDGE_SESSION_PROTOCOL_VECTORS, SESSION_PROTOCOL_VECTORS));
check("生成物 54 参 schema 与源一致", sameJson(BRIDGE_SESSION_TOOL_PARAMETERS, SESSION_TOOL_PARAMETERS));
check("生成物 54 参键数", Object.keys(BRIDGE_SESSION_TOOL_PARAMETERS as Record<string, unknown>).length === 54);
for (const problem of verifyProtocolVectors(SESSION_PROTOCOL_VECTORS, "bridge", readGeneratedBridgeCall)) {
  problems.push(`generated bridge: ${problem}`);
}
// 会话查找顺序不变量：所有桥 op（含 deferred/ignore，不只 reject；open/list 也登记前缀）的 fieldPrefix
// 必须等于引擎规范 op 名，显式 errorField 落该前缀；无 fieldPrefix 仅允许无字段规则且非 reject（list/close）。
// generator --check 同断言；lane 独立复算，保证未来改名不会让桥 handle 的 startsWith 判定静默跳过会话查找。
for (const op of SESSION_PROTOCOL.bridgeOps) {
  const spec = SESSION_PROTOCOL.bridgeRequests[op];
  const canonical = SESSION_PROTOCOL.bridgeOpEngineType[op] ?? op;
  const ok = spec !== undefined && (spec.fieldPrefix === undefined
    ? spec.rules.length === 0 && spec.unknown !== "reject"
    : spec.fieldPrefix === canonical
      && spec.rules.every((rule) => rule.errorField === undefined || rule.errorField.startsWith(`${canonical}.`)));
  check(`bridge 会话查找前缀不变量 ${op}`, ok, `canonical=${canonical} fieldPrefix=${String(spec?.fieldPrefix)} rules=${spec?.rules.length}`);
}

const interpreterInline = readInterpreterInlined(REPO);
check("解释器两源零依赖/白名单 import/内联产物无 import", interpreterInline.problems.length === 0,
  interpreterInline.problems.join("; "));
// 内联守卫负向自证：外部 import / 非白名单相对 import / 生成物残留 import 都必须判红；干净源判绿。
check("解释器内联自检负向与正向",
  zeroDepSourceProblems('import fs from "node:fs";\nconst x = 1;\n', "bad-external").length > 0
  && zeroDepSourceProblems('import { x } from "./other.ts";\nconst x = 1;\n', "bad-relative", ["./session-protocol-interpreter-model.ts"]).length > 0
  && zeroDepSourceProblems("const x = 1;\n", "ok").length === 0
  && inlinedInterpreterProblems('import { x } from "./session-protocol-interpreter-model.ts";\n').length > 0
  && inlinedInterpreterProblems("const x = 1;\n").length === 0);
// 规模 headroom：拆分后的 support 协议/投影/契约文件保持 ≤750 行（不靠删注释/压行规避；maintain 另守 800 硬线）。
const headroomFiles = [
  "session-protocol.ts", "session-protocol-start-rules.ts", "session-protocol-act.ts",
  "session-protocol-drive.ts", "session-protocol-open.ts", "session-protocol-interpreter-model.ts",
  "session-protocol-interpreter.ts", "session-protocol-vectors.ts", "session-protocol-vectors-engine.ts",
  "session-protocol-vectors-bridge.ts", "session-protocol-vectors-cli.ts", "session-protocol-vectors-ops.ts",
  "session-protocol-vectors-errors.ts", "session-protocol-vectors-unknown.ts",
  "session-projection.ts", "session-projection-after.ts", "session-contract.ts",
];
for (const file of headroomFiles) {
  const lines = fs.readFileSync(path.join(REPO, "src", "support", file), "utf8").split("\n").length - 1;
  check(`support 文件 headroom ≤750 行 ${file}`, lines <= 750, `${lines} 行`);
}
const interpreterSource = interpreterInline.source;
const expectedDigest = createHash("sha256")
  .update(interpreterSource)
  .update("\n")
  .update(JSON.stringify(SESSION_PROTOCOL))
  .update("\n")
  .update(JSON.stringify(SESSION_PROTOCOL_VECTORS))
  .digest("hex");
check("生成物 digest 与源一致", BRIDGE_SESSION_PROTOCOL_DIGEST === expectedDigest,
  `${BRIDGE_SESSION_PROTOCOL_DIGEST} ≠ ${expectedDigest}`);

/* ------------------------------------------------------------ SessionRuntime 无浏览器坏请求 */
{
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-protocol-lane-"));
  const responses: Array<Record<string, unknown>> = [];
  const rt = new SessionRuntime(
    { outDir, quiet: true, env: process.env },
    { respond: (obj) => { responses.push(obj); }, log: () => {} },
    "lane-session",
  );
  const badCases: Array<{ input: Record<string, unknown>; expect: Record<string, unknown> }> = [
    {
      input: { id: 1, type: "frobnicate" },
      expect: {
        id: 1, type: "frobnicate", ok: false, code: "config_error",
        reason: "unknown request type \"frobnicate\"",
        field: "type",
        allowed: [
          "open", "goto", "observe", "explore", "act", "read", "extract", "waitFor", "signal", "snapshot", "mark",
          "tab", "drive", "driveCommand", "driveStatus", "driveClose", "close",
        ],
      },
    },
    {
      input: { id: 2, type: "open" },
      expect: { id: 2, type: "open", ok: false, code: "config_error", reason: "open needs a non-empty url string", field: "open.url" },
    },
    {
      input: { id: 3, type: "goto" },
      expect: { id: 3, type: "goto", ok: false, code: "config_error", reason: "goto needs a non-empty url string", field: "goto.url" },
    },
    {
      input: { id: 4, type: "observe", max: 0 },
      expect: {
        id: 4, type: "observe", ok: false, code: "config_error",
        reason: "ctx.observe: opts.max must be an integer 1..200 (got 0)",
        field: "observe.max",
      },
    },
    {
      input: { id: 5, type: "observe", max: 999, selector: "", includeHidden: 1 },
      expect: {
        id: 5, type: "observe", ok: false, code: "config_error",
        reason: "ctx.observe: opts.max must be an integer 1..200 (got 999)；ctx.observe: opts.selector must be a non-empty CSS string (got \"\")；ctx.observe: opts.includeHidden must be a boolean (got 1)",
        field: "observe.max",
      },
    },
    {
      input: { id: 6, type: "read" },
      expect: { id: 6, type: "read", ok: false, code: "config_error", reason: "read.what must be one of text | value | count | attr (got undefined)", field: "read.what" },
    },
    {
      input: { id: 7, type: "read", what: "attr", selector: "#a" },
      expect: { id: 7, type: "read", ok: false, code: "config_error", reason: "read.what='attr' needs a non-empty attr string", field: "read.attr" },
    },
    {
      input: { id: 8, type: "extract", rows: ".r", fields: { a: "." }, offset: "0" },
      expect: { id: 8, type: "extract", ok: false, code: "config_error", reason: "extract.offset must be an integer in [0, 10000] (got \"0\")", field: "extract.offset" },
    },
    {
      input: { id: 9, type: "tab", action: "bogus" },
      expect: {
        id: 9, type: "tab", ok: false, code: "config_error",
        reason: "tab.action must be one of list | switch (got \"bogus\")",
        field: "tab.action",
        allowed: ["list", "switch"],
      },
    },
    {
      input: { id: 10, type: "tab", action: "switch", match: {} },
      expect: {
        id: 10, type: "tab", ok: false, code: "config_error",
        reason: "ctx.switchTab: match needs at least one of index | urlContains | titleContains (refusing to pick a tab implicitly)",
        field: "tab.match",
      },
    },
    {
      input: { id: 11, type: "explore", goal: "g", max: 1 },
      expect: {
        id: 11, type: "explore", ok: false, code: "config_error",
        reason: "explore takes only an optional goal (got \"max\")",
        field: "explore.max",
        allowed: ["type", "id", "goal"],
      },
    },
    {
      input: { id: 12, type: "mark", note: " " },
      expect: { id: 12, type: "mark", ok: false, code: "config_error", reason: "mark needs a non-empty note string", field: "mark.note" },
    },
    {
      input: { id: 13, type: "act" },
      expect: { id: 13, type: "act", ok: false, code: "config_error", reason: "act.op must be one of click | check | fill | select | hover | scroll | set_range (got undefined)", field: "act.op" },
    },
    {
      input: { id: 14, type: "drive", goal: "x", max_steps: 0 },
      expect: { id: 14, type: "drive", ok: false, session_id: "lane-session", code: "config_error", reason: "drive.max_steps must be an integer in [1, 200] (got 0)", field: "drive.max_steps" },
    },
    {
      input: { id: 15, type: "driveCommand" },
      expect: { id: 15, type: "driveCommand", ok: false, session_id: "lane-session", code: "config_error", reason: "driveCommand.cmd must be one of resume | continue | redirect | finish | abort | answer (got undefined)", field: "driveCommand.cmd" },
    },
  ];
  for (const item of badCases) {
    responses.length = 0;
    const ended = await rt.handleLine(JSON.stringify(item.input));
    check(`runtime ${String(item.input["type"])}`, ended === false && responses.length === 1
      && JSON.stringify(responses[0]) === JSON.stringify(item.expect),
    `got ${show(responses)}`);
    checkNoLegacyKeys(`runtime ${String(item.input["type"])}`, responses[0]);
  }
  // 委托校验器的统一错误对象：delegated 深校验的 field/details.problems 与引擎向量同字节，
  // 旧顶层 problems 不再出现。
  const byVectorId = new Map(SESSION_PROTOCOL_VECTORS.map((vector) => [vector.id, vector]));
  const delegatedCases: Array<{ vectorId: string; input: Record<string, unknown> }> = [
    { vectorId: "engine.signal.invalid", input: { id: 30, type: "signal", signal: { nope: 1 } } },
    { vectorId: "engine.extract.fields-unknown-attr", input: { id: 31, type: "extract", rows: ".r", fields: { a: "@bogus" } } },
    { vectorId: "engine.waitFor.invalid-signal", input: { id: 32, type: "waitFor", signal: { nope: 1 } } },
    {
      vectorId: "engine.act.post-extract-fields-bad",
      input: { id: 33, type: "act", op: "click", target: "#a", post: { extract: { rows: ".r", fields: { a: "@bogus" } } } },
    },
  ];
  for (const item of delegatedCases) {
    const vector = byVectorId.get(item.vectorId);
    const vectorError = (vector?.expect as { ok?: boolean; error?: Record<string, unknown> } | undefined)?.error;
    if (vectorError === undefined) {
      check(`delegated ${item.vectorId}`, false, "missing engine vector");
      continue;
    }
    responses.length = 0;
    const ended = await rt.handleLine(JSON.stringify(item.input));
    const response = responses[0];
    const expected = { id: item.input["id"], type: item.input["type"], ok: false, ...vectorError };
    check(`delegated ${item.vectorId}`, ended === false && sameJson(response, expected)
      && !("problems" in (response ?? {})),
    `got ${show(responses)}`);
    check(`delegated-details ${item.vectorId}`,
      sameJson(response?.["details"], (vectorError as { details?: unknown }).details),
      `got ${show(response?.["details"])}`);
    checkNoLegacyKeys(`delegated ${item.vectorId}`, response);
  }
  fs.rmSync(outDir, { recursive: true, force: true });
}


/* ------------------------------------------------------------ 引擎 act 1a 副作用时序 */
{
  const cases: Array<{
    input: Record<string, unknown>;
    expect: Record<string, unknown>;
    pages: number;
    observes: number;
    actions: number;
  }> = [
    {
      input: { id: 1, type: "act", op: "click" },
      expect: { id: 1, type: "act", ok: false, code: "config_error", reason: "act op 'click' needs a non-empty target (hint string)", field: "act.target" },
      pages: 1, observes: 0, actions: 1,
    },
    {
      input: { id: 1, type: "act", op: "scroll", rows: ".r", target: "x", by: 1 },
      expect: { id: 1, type: "act", ok: false, code: "config_error", reason: "scroll takes either target (hint) or rows (CSS selector), not both", field: "act.rows" },
      pages: 1, observes: 1, actions: 1,
    },
    {
      input: { id: 1, type: "act", op: "scroll", to: "bogus", target: "#a" },
      expect: { id: 1, type: "act", ok: false, code: "config_error", reason: "scroll.to must be one of bottom | top | page (got \"bogus\")", field: "act.to", allowed: ["bottom", "top", "page"] },
      pages: 1, observes: 1, actions: 1,
    },
    {
      input: { id: 1, type: "act", op: "scroll", rows: "" },
      expect: { id: 1, type: "act", ok: false, code: "config_error", reason: "scroll.rows must be a non-empty CSS selector string when present", field: "act.rows" },
      pages: 1, observes: 0, actions: 1,
    },
    {
      input: { id: 1, type: "act", op: "scroll", selector: "", target: "#a", by: 1 },
      expect: { id: 1, type: "act", ok: false, code: "config_error", reason: "act scroll.selector must be a non-empty CSS selector string when present (got \"\")", field: "act.selector", executed: false, op: "scroll" },
      pages: 1, observes: 1, actions: 1,
    },
    {
      input: { id: 1, type: "act", op: "scroll", selector: ".a", rows: ".b", by: 1 },
      expect: {
        id: 1, type: "act", ok: false, code: "config_error",
        reason: "act scroll takes one container, not two spellings of it: rows=\".b\" vs selector=\".a\" — rows and selector are the same container path (nearest scrollable ancestor of the matched elements), so give only one",
        field: "act.selector", executed: false, op: "scroll", target: ".a",
      },
      pages: 1, observes: 0, actions: 1,
    },
    {
      input: { id: 1, type: "act", op: "scroll", selector: ".a", by: "abc" },
      expect: {
        id: 1, type: "act", ok: false, code: "config_error",
        reason: "act scroll.by must be a finite integer number of pixels (got \"abc\")",
        field: "act.selector", executed: false, op: "scroll", target: ".a",
      },
      pages: 1, observes: 0, actions: 1,
    },
    {
      input: { id: 1, type: "act", op: "click", target: "#a", post: 1 },
      expect: { id: 1, type: "act", ok: false, code: "config_error", reason: "act.post must be a boolean or an object {read?, extract?} (got 1)", field: "act.post" },
      pages: 0, observes: 0, actions: 0,
    },
    {
      input: { id: 1, type: "act", op: "click", post: 1 },
      expect: { id: 1, type: "act", ok: false, code: "config_error", reason: "act.post must be a boolean or an object {read?, extract?} (got 1)", field: "act.post" },
      pages: 0, observes: 0, actions: 0,
    },
    {
      input: { id: 1, type: "act", op: "bogus" },
      expect: { id: 1, type: "act", ok: false, code: "config_error", reason: "act.op must be one of click | check | fill | select | hover | scroll | set_range (got \"bogus\")", field: "act.op", allowed: ["click", "check", "fill", "select", "hover", "scroll", "set_range"] },
      pages: 0, observes: 0, actions: 0,
    },
    {
      input: { id: 1, type: "act", op: "click", target: "#a", onAmbiguous: "bogus" },
      expect: { id: 1, type: "act", ok: false, code: "config_error", reason: "act.onAmbiguous must be one of fail | act (got \"bogus\")", field: "act.onAmbiguous", allowed: ["fail", "act"] },
      pages: 0, observes: 0, actions: 0,
    },
    {
      input: { id: 1, type: "act", op: "click", target: "#a", rehydrateRescan: false },
      expect: { id: 1, type: "act", ok: false, code: "config_error", reason: "act.rehydrateRescan must be true when present (got false)", field: "act.rehydrateRescan" },
      pages: 0, observes: 0, actions: 0,
    },
    {
      input: { id: 1, type: "act", op: "click", target: "#a", post: {} },
      expect: { id: 1, type: "act", ok: false, code: "config_error", reason: "act.post object needs at least one of read | extract", field: "act.post" },
      pages: 0, observes: 0, actions: 0,
    },
    {
      input: { id: 1, type: "act", op: "click", target: "#a", post: { foo: 1 } },
      expect: { id: 1, type: "act", ok: false, code: "config_error", reason: "act.post has unknown key \"foo\" (allowed: read | extract)", field: "act.post", allowed: ["read", "extract"] },
      pages: 0, observes: 0, actions: 0,
    },
  ];
  for (const item of cases) {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-protocol-act-timing-"));
    const responses: Array<Record<string, unknown>> = [];
    const rt = new SessionRuntime(
      { outDir, quiet: true, env: process.env, record: path.join(outDir, "actions.jsonl") },
      { respond: (obj) => { responses.push(obj); }, log: () => {} },
      "act-side-effect-lane",
    );
    let pages = 0;
    let observes = 0;
    const page = { isClosed: () => false, evaluate: async () => undefined };
    const internals = rt as unknown as {
      holder: { session: unknown };
      page: () => Promise<unknown>;
      ctx: () => unknown;
      actionCount: number;
    };
    internals.holder.session = { page, close: async () => undefined };
    internals.page = async () => { pages += 1; return page; };
    internals.ctx = () => ({
      observe: async () => { observes += 1; return { elements: [] }; },
    });
    const ended = await rt.handleLine(JSON.stringify(item.input));
    const sameError = ended === false && responses.length === 1
      && JSON.stringify(responses[0]) === JSON.stringify(item.expect);
    await rt.handleLine(JSON.stringify({ id: 99, type: "close" }));
    const actions = responses[1]?.["actions"];
    check(`act timing ${item.input["op"] as string}/${String(item.input["target"] ?? item.input["selector"] ?? item.input["rows"] ?? "")}`,
      sameError && pages === item.pages && observes === item.observes && actions === item.actions,
      `error=${show(responses[0])} pages=${pages}/${item.pages} observes=${observes}/${item.observes} actions=${String(actions)}/${item.actions}`);
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}


/* ------------------------------------------------------------ 引擎 act 字段：规格 ⇔ handler 双向等价 + fail-closed */
{
  // 1a 副作用回退字段（target/to/by/rows/selector）的双向结论断言：
  //   · 直接调 handler 旧校验（绕过规格 guard）的接受/拒绝结论必须与规格 readEngineCall 一致；
  //   · 通过 handleLine 走真实路径时，规格拒绝的请求绝不执行动作（actOnce/scrollDocument 0 次），
  //     且保留旧副作用时序（page() 已发生 1 次）；规格接受的请求不被协议错误拦截。
  // 组合由代表性取值自动枚举（非抽样手写点）。
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-act-equiv-"));
  const makeProbeRuntime = () => {
    const responses: Array<Record<string, unknown>> = [];
    const rt = new SessionRuntime(
      { outDir: probeDir, quiet: true, idleTimeoutMs: 0, env: process.env, record: null },
      { respond: (obj) => { responses.push(obj); }, log: () => {} },
      "act-equiv-lane",
    );
    const calls = { act: 0, scroll: 0, page: 0 };
    const page = {
      isClosed: () => false,
      url: () => "http://fixture.local/page",
      title: async () => "T",
      evaluate: async () => undefined,
    };
    const mw = {
      _lastFrameFailures: [],
      actOnce: async () => { calls.act += 1; return { ok: true, ref: "e1", how: "clicked", changed: true }; },
      scrollDocument: async () => {
        calls.scroll += 1;
        return { ok: true, moved: true, delta: 10, scrollTop: 10, scrollHeight: 100, clientHeight: 50 };
      },
      setRange: async () => { calls.act += 1; return { ok: true, applied: true, accurate: true }; },
    };
    const internals = rt as unknown as {
      holder: { session: unknown };
      page: () => Promise<unknown>;
      ctx: () => unknown;
      mwHolder: { current: unknown };
      envProbe: unknown;
      doAct: (req: Record<string, unknown>) => Promise<Record<string, unknown>>;
    };
    internals.holder.session = { page, close: async () => undefined };
    internals.page = async () => { calls.page += 1; return page; };
    internals.ctx = () => ({
      observe: async () => ({
        elements: [], counts: { elements: 0, admitted: 0, omitted: 0 }, truncated: false,
        url: "http://fixture.local/page", title: "T",
      }),
    });
    internals.mwHolder.current = mw;
    internals.envProbe = { probed: true, block: {} };
    return { rt, calls, responses, internals };
  };
  const clickCombos: Array<Record<string, unknown>> = [];
  for (const target of [undefined, "", " ", null, 123, {}, "#a"]) {
    for (const selector of [undefined, "#c", null]) {
      clickCombos.push({
        op: "click",
        ...(target === undefined ? {} : { target }),
        ...(selector === undefined ? {} : { selector }),
      });
    }
  }
  const scrollCombos: Array<Record<string, unknown>> = [];
  for (const target of [undefined, "#a", 123]) {
    for (const to of [undefined, "bottom", "bogus", null]) {
      for (const by of [undefined, 100, "abc", 1.5]) {
        for (const rows of [undefined, ".r", ""]) {
          for (const selector of [undefined, "#c", "", null]) {
            scrollCombos.push({
              op: "scroll",
              ...(target === undefined ? {} : { target }),
              ...(to === undefined ? {} : { to }),
              ...(by === undefined ? {} : { by }),
              ...(rows === undefined ? {} : { rows }),
              ...(selector === undefined ? {} : { selector }),
            });
          }
        }
      }
    }
  }
  let equivalenceFailures = 0;
  let failOpenFailures = 0;
  let timingFailures = 0;
  for (const fields of [...clickCombos, ...scrollCombos]) {
    const spec = readEngineCall({ type: "act", ...fields });
    // 1) 直接调 handler 旧校验（无规格 guard）：接受/拒绝结论应逐组合与规格一致。
    const direct = makeProbeRuntime();
    const handlerResp = await direct.internals.doAct(fields);
    const handlerAccepted = handlerResp["ok"] === true
      || (handlerResp["code"] === "target_not_found"
        && handlerResp["scroll_target_source"] !== undefined && handlerResp["executed"] === false);
    if (spec.ok !== handlerAccepted) {
      equivalenceFailures += 1;
      if (equivalenceFailures <= 5) {
        problems.push(`act 字段规格⇔handler 不一致 ${JSON.stringify(fields)}: spec=${show(spec)} handler=${show(handlerResp)}`);
      }
    }
    // 2) 真实 handleLine 路径：规格拒绝绝不执行动作；规格接受不被协议错误拦截。
    const guarded = makeProbeRuntime();
    await guarded.rt.handleLine(JSON.stringify({ id: 1, type: "act", ...fields }));
    const resp = guarded.responses[0] ?? {};
    if (!spec.ok) {
      if (resp["ok"] !== false || guarded.calls.act !== 0 || guarded.calls.scroll !== 0
        || resp["field"] !== spec.error.field || resp["code"] !== spec.error.code) {
        failOpenFailures += 1;
        if (failOpenFailures <= 5) {
          problems.push(`act 规格拒绝却执行/错形 ${JSON.stringify(fields)}: resp=${show(resp)} calls=${JSON.stringify(guarded.calls)} spec=${show(spec)}`);
        }
      }
      // 1a 旧副作用时序：进入 handler 旧路径前 page() 已发生一次。
      if (guarded.calls.page !== 1) {
        timingFailures += 1;
        if (timingFailures <= 5) {
          problems.push(`act 规格拒绝副作用时序丢了 ${JSON.stringify(fields)}: page=${guarded.calls.page}`);
        }
      }
    } else if (!(resp["ok"] === true || resp["field"] === undefined)) {
      failOpenFailures += 1;
      if (failOpenFailures <= 5) {
        problems.push(`act 规格接受却被协议错误拦截 ${JSON.stringify(fields)}: resp=${show(resp)}`);
      }
    }
  }
  check("act 字段双向等价枚举（规格结论 ⇔ handler 结论）", equivalenceFailures === 0,
    `${clickCombos.length + scrollCombos.length} 组合中 ${equivalenceFailures} 个不一致`);
  check("act 字段 fail-closed（规格拒绝不执行动作）", failOpenFailures === 0, `${failOpenFailures} 个失败`);
  check("act 字段旧副作用时序（规格拒绝仍保留 page() 一次）", timingFailures === 0, `${timingFailures} 个失败`);
  fs.rmSync(probeDir, { recursive: true, force: true });
}

/* ------------------------------------------------------------ handler 生成的错误也走统一对象 */
{
  const cases: Array<{
    input: Record<string, unknown>;
    expect: Record<string, unknown>;
    forbidden: readonly string[];
    actions: number;
  }> = [
    {
      input: { id: 1, type: "act", op: "fill", target: "#a" },
      expect: {
        id: 1, type: "act", ok: false, code: "needs_value", reason: "act op 'fill' needs a value",
        field: "act.value", details: { needs_value: { op: "fill", target: "#a", executed: false } },
      },
      forbidden: ["op", "target", "executed", "needs_value"],
      actions: 1,
    },
    {
      input: { id: 2, type: "act", op: "select", target: "#a" },
      expect: {
        id: 2, type: "act", ok: false, code: "needs_value", reason: "act op 'select' needs a value",
        field: "act.value", details: { needs_value: { op: "select", target: "#a", executed: false } },
      },
      forbidden: ["op", "target", "executed", "needs_value"],
      actions: 1,
    },
    {
      input: { id: 3, type: "act", op: "set_range", target: "#a" },
      expect: {
        id: 3, type: "act", ok: false, code: "config_error",
        reason: "act op 'set_range' needs a value: { value: <number> } or { percent: <0..100> }",
        field: "act.value",
        details: { allowed_value_shapes: ["{ value: <finite number> }", "{ percent: <number 0..100> }"] },
        op: "set_range", target: "#a", executed: false,
      },
      forbidden: ["allowed_value_shapes"],
      actions: 1,
    },
    {
      input: { id: 4, type: "act", op: "set_range", target: "#a", value: { percent: 150 } },
      expect: {
        id: 4, type: "act", ok: false, code: "config_error",
        reason: "act set_range value.percent must be a number in [0, 100] (got 150)",
        field: "act.value",
        details: { allowed_value_shapes: ["{ value: <finite number> }", "{ percent: <number 0..100> }"] },
        op: "set_range", target: "#a", executed: false,
      },
      forbidden: ["allowed_value_shapes"],
      actions: 1,
    },
  ];
  for (const item of cases) {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-protocol-act-error-"));
    const responses: Array<Record<string, unknown>> = [];
    const rt = new SessionRuntime(
      { outDir, quiet: true, env: process.env, record: path.join(outDir, "actions.jsonl") },
      { respond: (obj) => { responses.push(obj); }, log: () => {} },
      "act-error-lane",
    );
    const page = { isClosed: () => false, evaluate: async () => undefined };
    const internals = rt as unknown as {
      holder: { session: unknown };
      page: () => Promise<unknown>;
      ctx: () => unknown;
    };
    internals.holder.session = { page, close: async () => undefined };
    internals.page = async () => page;
    internals.ctx = () => ({ observe: async () => ({ elements: [] }) });
    const ended = await rt.handleLine(JSON.stringify(item.input));
    const response = responses[0];
    check(`handler-error ${String(item.input["op"])}/${String(item.input["id"])}`,
      ended === false && JSON.stringify(response) === JSON.stringify(item.expect),
      `got ${show(responses)}`);
    check(`handler-error-keys ${String(item.input["id"])}`,
      response !== undefined && item.forbidden.every((key) => !(key in response)),
      `got ${show(response)}`);
    checkNoLegacyKeys(`handler-error ${String(item.input["id"])}`, response);
    await rt.handleLine(JSON.stringify({ id: 99, type: "close" }));
    check(`handler-error-actions ${String(item.input["id"])}`, responses[1]?.["actions"] === item.actions,
      `got ${show(responses[1]?.["actions"])}`);
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------ 批 08：未知键 1c 灰度（逐 op 显式策略） */
{
  const engineProbes: Record<string, Record<string, unknown>> = {
    open: { type: "open", url: "http://example.com", goal: "open" },
    goto: { type: "goto", url: "http://example.com" },
    observe: { type: "observe" },
    explore: { type: "explore", goal: "g" },
    act: { type: "act", op: "click", target: "#a" },
    read: { type: "read", what: "text", selector: "#a" },
    extract: { type: "extract", rows: ".r", fields: { a: "." } },
    waitFor: { type: "waitFor", signal: { css_exists: "#done" } },
    signal: { type: "signal", signal: { css_exists: "#done" } },
    snapshot: { type: "snapshot" },
    mark: { type: "mark", note: "x" },
    tab: { type: "tab" },
    drive: { type: "drive", goal: "x" },
    driveCommand: { type: "driveCommand", cmd: "resume" },
    driveStatus: { type: "driveStatus" },
    driveClose: { type: "driveClose" },
    close: { type: "close" },
  };
  const bridgeProbes: Record<string, Record<string, unknown>> = {
    open: { op: "open", url: "http://example.com", goal: "open" },
    goto: { op: "goto", session_id: "s1", url: "http://example.com" },
    observe: { op: "observe", session_id: "s1" },
    explore: { op: "explore", session_id: "s1", goal: "g" },
    act: { op: "act", session_id: "s1", act_op: "click", target: "#a" },
    read: { op: "read", session_id: "s1", what: "text", selector: "#a" },
    extract: { op: "extract", session_id: "s1", rows: ".r", fields: { a: "." } },
    signal: { op: "signal", session_id: "s1", signal: { css_exists: "#done" } },
    wait_for: { op: "wait_for", session_id: "s1", signal: { css_exists: "#done" } },
    snapshot: { op: "snapshot", session_id: "s1" },
    tab: { op: "tab", session_id: "s1" },
    drive: { op: "drive", session_id: "s1", goal: "x" },
    drive_command: { op: "drive_command", session_id: "s1", cmd: "resume" },
    drive_status: { op: "drive_status", session_id: "s1" },
    drive_close: { op: "drive_close", session_id: "s1" },
    close: { op: "close", session_id: "s1" },
    list: { op: "list" },
  };
  const expectEngineReject = ["drive", "driveClose", "driveCommand", "driveStatus", "explore"];
  const expectBridgeReject = ["drive", "drive_close", "drive_command", "drive_status", "explore"];
  const engineRejectOps = Object.entries(SESSION_PROTOCOL.engineRequests)
    .filter(([, spec]) => spec.unknown === "reject").map(([op]) => op).sort();
  const bridgeRejectOps = Object.entries(SESSION_PROTOCOL.bridgeRequests)
    .filter(([, spec]) => spec.unknown === "reject").map(([op]) => op).sort();
  check("批08 首轮 reject 名单（engine）", sameJson(engineRejectOps, expectEngineReject), JSON.stringify(engineRejectOps));
  check("批08 首轮 reject 名单（bridge）", sameJson(bridgeRejectOps, expectBridgeReject), JSON.stringify(bridgeRejectOps));
  const engineIgnoreOps = Object.entries(SESSION_PROTOCOL.engineRequests)
    .filter(([, spec]) => spec.unknown === "ignore").map(([op]) => op).sort();
  const bridgeIgnoreOps = Object.entries(SESSION_PROTOCOL.bridgeRequests)
    .filter(([, spec]) => spec.unknown === "ignore").map(([op]) => op).sort();
  check("批08 ignore 名单仅 open", sameJson(engineIgnoreOps, ["open"]) && sameJson(bridgeIgnoreOps, ["open"]),
    `engine=${JSON.stringify(engineIgnoreOps)} bridge=${JSON.stringify(bridgeIgnoreOps)}`);
  // 逐 op：首轮 reject 的未知键报 config_error；其余 op（deferred/open 的 ignore）保持 1b 忽略行为。
  const UNKNOWN = "__unknown_key__";
  const engineReasons = new Map<string, string>();
  for (const [op, base] of Object.entries(engineProbes)) {
    const spec = SESSION_PROTOCOL.engineRequests[op];
    const got = readEngineCall({ ...base, [UNKNOWN]: 1 });
    if (spec?.unknown === "reject") {
      const err = got.ok ? undefined : got.error;
      const allowed = err?.allowed ?? [];
      const wantField = `${spec.fieldPrefix ?? op}.${UNKNOWN}`;
      check(`批08 engine reject ${op}`,
        err !== undefined && err.code === "config_error" && err.field === wantField
        && typeof err.reason === "string" && err.reason.includes(UNKNOWN)
        && allowed.includes("type") && allowed.includes("id") && !allowed.includes("op") && !allowed.includes("session_id"),
        `got=${show(got)}`);
      if (typeof err?.reason === "string") engineReasons.set(op, err.reason);
    } else {
      check(`批08 engine 暂缓忽略 ${op}`, got.ok === true, `got=${show(got)}`);
    }
  }
  for (const [op, base] of Object.entries(bridgeProbes)) {
    const spec = SESSION_PROTOCOL.bridgeRequests[op];
    const got = readBridgeCall({ ...base, [UNKNOWN]: 1 });
    if (spec?.unknown === "reject") {
      const err = got.ok ? undefined : got.error;
      const allowed = err?.allowed ?? [];
      const wantField = `${spec.fieldPrefix ?? op}.${UNKNOWN}`;
      check(`批08 bridge reject ${op}`,
        err !== undefined && err.code === "config_error" && err.field === wantField
        && typeof err.reason === "string" && err.reason.includes(UNKNOWN)
        && allowed.includes("op") && allowed.includes("session_id") && !allowed.includes("type") && !allowed.includes("id"),
        `got=${show(got)}`);
    } else {
      check(`批08 bridge 暂缓/忽略 ${op}`, got.ok === true, `got=${show(got)}`);
    }
  }
  // 共享字段 reason 两面同字节；allowed 只列该面可用名（engine type/id，bridge op/session_id）。
  for (const [engineOp, bridgeOp] of [["explore", "explore"], ["drive", "drive"], ["driveCommand", "drive_command"], ["driveStatus", "drive_status"], ["driveClose", "drive_close"]] as const) {
    const engineErr = readEngineCall({ ...engineProbes[engineOp]!, [UNKNOWN]: 1 });
    const bridgeErr = readBridgeCall({ ...bridgeProbes[bridgeOp]!, [UNKNOWN]: 1 });
    const e = engineErr.ok ? undefined : engineErr.error;
    const b = bridgeErr.ok ? undefined : bridgeErr.error;
    check(`批08 两面同错 ${engineOp}`,
      e !== undefined && b !== undefined && e.reason === b.reason && e.field === b.field
      && sameJson(e.allowed, SESSION_PROTOCOL.engineRequests[engineOp]?.unknownKeys?.allowed)
      && sameJson(b.allowed, SESSION_PROTOCOL.bridgeRequests[bridgeOp]?.unknownKeys?.allowed)
      && e.reason === engineReasons.get(engineOp),
      `engine=${show(engineErr)} bridge=${show(bridgeErr)}`);
  }
  // open{goal} 全量驱动字段 + 未知额外字段：登记 ignore，两面都放行（不误杀合法透传）。
  const openFull = {
    goal: "open", max_steps: 3, final_signal: { css_exists: "#done" }, intent: { a: 1 }, policy: {},
    row_facts: { a: 1 }, conf_floor: 0.5, expect_url: "/d", expect_arrival: "/d", driver: "agent", slots: { k: "v" },
    future_drive_field: true,
  };
  const openEngine = readEngineCall({ type: "open", url: "http://example.com", ...openFull });
  const openBridge = readBridgeCall({ op: "open", url: "http://example.com", ...openFull });
  check("批08 open{goal} ignore 合法透传", openEngine.ok && openBridge.ok, `engine=${show(openEngine)} bridge=${show(openBridge)}`);
  // act.post 顶层与嵌套 read/extract 未知键：引擎既有闭集拒绝；桥面读层仍委托引擎（deferred），运行时由引擎拒。
  const postCases: ReadonlyArray<readonly [string, Record<string, unknown>, string, readonly string[]]> = [
    ["post top", { post: { foo: 1 } }, "act.post", ["read", "extract"]],
    ["post read", { post: { read: { selector: "#a", foo: 1 } } }, "act.post.read", ["selector", "what", "attr"]],
    ["post extract", { post: { extract: { rows: ".r", fields: { a: "." }, foo: 1 } } }, "act.post.extract", ["rows", "fields", "maxItems", "offset", "waitSettled"]],
  ];
  for (const [label, extra, field, allowed] of postCases) {
    const base = { type: "act", op: "click", target: "#a" };
    const e = readEngineCall({ ...base, ...extra });
    const eErr = e.ok ? undefined : e.error;
    check(`批08 act.post 闭集 ${label}`,
      eErr !== undefined && eErr.code === "config_error" && eErr.field === field
      && sameJson(eErr.allowed, allowed) && typeof eErr.reason === "string" && eErr.reason.includes("unknown key"),
      `got=${show(e)}`);
    const b = readBridgeCall({ op: "act", session_id: "s1", act_op: "click", target: "#a", ...extra });
    check(`批08 act.post 桥读层委托 ${label}`, b.ok === true, `got=${show(b)}`);
  }
  const actTopEngine = readEngineCall({ type: "act", op: "click", target: "#a", foo: 1 });
  const actTopBridge = readBridgeCall({ op: "act", session_id: "s1", act_op: "click", target: "#a", foo: 1 });
  check("批08 act 顶层未知键暂缓", actTopEngine.ok && actTopBridge.ok, `engine=${show(actTopEngine)} bridge=${show(actTopBridge)}`);
  // 组合错误优先级：已知字段规则/全局规则先于未知键拒绝（不被 1c 改变）。
  const eGoalFirst = readEngineCall({ type: "drive", goal: "", foo: 1 });
  const bGoalFirst = readBridgeCall({ op: "drive", session_id: "s1", goal: "", foo: 1 });
  check("批08 已知字段先于未知键（goal）",
    !eGoalFirst.ok && !bGoalFirst.ok && eGoalFirst.error.field === "drive.goal" && bGoalFirst.error.field === "drive.goal",
    `engine=${show(eGoalFirst)} bridge=${show(bGoalFirst)}`);
  const bTimeoutFirst = readBridgeCall({ op: "drive", session_id: "s1", goal: "x", timeout_ms: 5, foo: 1 });
  const bTimeoutErr = bTimeoutFirst.ok ? undefined : bTimeoutFirst.error;
  check("批08 桥全局规则先于未知键（timeout_ms）",
    bTimeoutErr !== undefined && bTimeoutErr.field === "timeout_ms"
    && typeof bTimeoutErr.reason === "string" && bTimeoutErr.reason.includes("wait_for"),
    `got=${show(bTimeoutFirst)}`);
  // 渲染：未知键错误带 field + allowed（allowed 面事实）。
  const driveErr = readBridgeCall({ op: "drive", session_id: "s1", goal: "x", foo: 1 });
  const driveErrObj = driveErr.ok ? undefined : driveErr.error;
  const rendered = driveErrObj === undefined ? "" : renderSessionResult({ ok: false, op: "drive", session_id: "s-1", ...driveErrObj });
  check("批08 未知键错误渲染 field/allowed",
    rendered.includes("\nfield: drive.foo") && rendered.includes("\nallowed: op | session_id |"), rendered);
}

/* ------------------------------------------------------------ 批 07：act/tab/drive_command/open 两面同错指针 */
{
  const pairs: ReadonlyArray<{ id: string; engine: Record<string, unknown>; bridge: Record<string, unknown> }> = [
    { id: "tab switch no match", engine: { type: "tab", action: "switch" }, bridge: { op: "tab", session_id: "s1", tab_action: "switch" } },
    { id: "tab switch empty match", engine: { type: "tab", action: "switch", match: {} }, bridge: { op: "tab", session_id: "s1", tab_action: "switch", match: {} } },
    { id: "tab match invalid", engine: { type: "tab", action: "switch", match: "x" }, bridge: { op: "tab", session_id: "s1", tab_action: "switch", match: "x" } },
    { id: "tab match unknown key", engine: { type: "tab", action: "switch", match: { foo: 1 } }, bridge: { op: "tab", session_id: "s1", tab_action: "switch", match: { foo: 1 } } },
    { id: "tab match index invalid", engine: { type: "tab", action: "switch", match: { index: -1 } }, bridge: { op: "tab", session_id: "s1", tab_action: "switch", match: { index: -1 } } },
    { id: "driveCommand answer scope", engine: { type: "driveCommand", cmd: "resume", answer: "approve" }, bridge: { op: "drive_command", session_id: "s1", cmd: "resume", answer: "approve" } },
    { id: "driveCommand note too long", engine: { type: "driveCommand", cmd: "finish", note: "x".repeat(301) }, bridge: { op: "drive_command", session_id: "s1", cmd: "finish", note: "x".repeat(301) } },
    { id: "driveCommand consult too long", engine: { type: "driveCommand", cmd: "answer", consult_id: "x".repeat(201), answer: "approve" }, bridge: { op: "drive_command", session_id: "s1", cmd: "answer", consult_id: "x".repeat(201), answer: "approve" } },
    { id: "driveCommand reason too long", engine: { type: "driveCommand", cmd: "answer", consult_id: "c", answer: "approve", reason: "x".repeat(301) }, bridge: { op: "drive_command", session_id: "s1", cmd: "answer", consult_id: "c", answer: "approve", reason: "x".repeat(301) } },
    { id: "driveCommand answer missing consult", engine: { type: "driveCommand", cmd: "answer", answer: "approve" }, bridge: { op: "drive_command", session_id: "s1", cmd: "answer", answer: "approve" } },
    { id: "driveCommand value invalid", engine: { type: "driveCommand", cmd: "resume", value: 1 }, bridge: { op: "drive_command", session_id: "s1", cmd: "resume", value: 1 } },
    { id: "open drive fields without goal", engine: { type: "open", url: "http://example.com", driver: "bogus" }, bridge: { op: "open", url: "http://example.com", driver: "bogus" } },
    { id: "open empty goal", engine: { type: "open", url: "http://example.com", goal: "" }, bridge: { op: "open", url: "http://example.com", goal: "" } },
  ];
  for (const pair of pairs) {
    const engine = readEngineCall(pair.engine);
    const bridge = readBridgeCall(pair.bridge);
    const engineErr = engine.ok ? undefined : engine.error;
    const bridgeErr = bridge.ok ? undefined : bridge.error;
    check(`批07 两面同错 ${pair.id}`,
      engineErr !== undefined && bridgeErr !== undefined
      && JSON.stringify(engineErr) === JSON.stringify(bridgeErr)
      && engineErr.code === "config_error"
      && !("problems" in engineErr) && !("allowed_ops" in engineErr) && !("needs_value" in engineErr),
      `engine=${show(engine)} bridge=${show(bridge)}`);
  }
  // 桥 open idle_timeout_ms 统一 0..24h；旧「0 或 >=1000 / 无上限」退役。
  const idleOk = (ms: number) => {
    const r = readBridgeCall({ op: "open", url: "http://example.com", idle_timeout_ms: ms });
    return r.ok && r.value.kind === "open" ? r.value.start?.idleTimeoutMs : undefined;
  };
  check("open idle_timeout_ms 0..24h 合法",
    idleOk(0) === 0 && idleOk(500) === 500 && idleOk(86400000) === 86400000,
    `0=${String(idleOk(0))} 500=${String(idleOk(500))} max=${String(idleOk(86400000))}`);
  for (const [ms, got] of [[86400001, "86400001"], [-1, "-1"], [1.5, "1.5"]] as const) {
    const r = readBridgeCall({ op: "open", url: "http://example.com", idle_timeout_ms: ms });
    const err = r.ok ? undefined : r.error;
    check(`open idle_timeout_ms 非法 ${got}`,
      err !== undefined && err.code === "config_error" && err.field === "open.idle_timeout_ms"
      && err.reason === `idle_timeout_ms must be an integer in [0, 86400000] (got ${got})`,
      `got=${show(r)}`);
  }
  // 桥面既有本地拒绝（timeout_ms wait_for-only / idle_timeout_ms open-only / act.selector scroll-only / drive 无 timeout_ms）保留。
  for (const [id, input, field] of [
    ["idle open-only", { op: "goto", session_id: "s1", url: "http://example.com", idle_timeout_ms: 500 }, "idle_timeout_ms"],
    ["timeout wait_for-only", { op: "drive", session_id: "s1", goal: "x", timeout_ms: 5 }, "timeout_ms"],
    ["timeout observe", { op: "observe", session_id: "s1", timeout_ms: 5 }, "timeout_ms"],
    ["selector scroll-only", { op: "act", session_id: "s1", act_op: "click", target: "#a", selector: "#c" }, "act.selector"],
  ] as const) {
    const r = readBridgeCall(input);
    const err = r.ok ? undefined : r.error;
    check(`桥本地拒绝保留 ${id}`, err !== undefined && err.code === "config_error" && err.field === field, `got=${show(r)}`);
  }
}

/* ------------------------------------------------------------ 引擎 act 缺值记账显式决定（现状保持）+ 桥本地早拒对账 */
{
  // 引擎运行时账（保持 1a 现状）：fill/select 缺值仍在缺值返回前已 actionCount += 1，并在
  // --record 开启时为 record hints 做一次只读 observe，但动作未执行不写 recordAction 行。
  // 桥面（M1 起）对缺值走本地早拒，不发引擎请求；共享错误字段必须与这里实测的引擎运行时逐字节一致。
  const allowedShapes = ["{ value: <finite number> }", "{ percent: <number 0..100> }"];
  for (const item of [
    { input: { id: 1, type: "act", op: "fill", target: "#a" }, code: "needs_value", reason: "act op 'fill' needs a value", details: { needs_value: { op: "fill", target: "#a", executed: false } } },
    { input: { id: 2, type: "act", op: "select", target: "#a" }, code: "needs_value", reason: "act op 'select' needs a value", details: { needs_value: { op: "select", target: "#a", executed: false } } },
    { input: { id: 3, type: "act", op: "set_range", target: "#a" }, code: "config_error", reason: "act op 'set_range' needs a value: { value: <number> } or { percent: <0..100> }", details: { allowed_value_shapes: allowedShapes } },
  ] as Array<{ input: Record<string, unknown>; code: string; reason: string; details: Record<string, unknown> }>) {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-protocol-act-accounting-"));
    const recordPath = path.join(outDir, "actions.jsonl");
    const responses: Array<Record<string, unknown>> = [];
    const rt = new SessionRuntime(
      { outDir, quiet: true, env: process.env, record: recordPath },
      { respond: (obj) => { responses.push(obj); }, log: () => {} },
      "act-accounting-lane",
    );
    let pages = 0;
    let observes = 0;
    const page = { isClosed: () => false, evaluate: async () => undefined };
    const internals = rt as unknown as {
      holder: { session: unknown };
      page: () => Promise<unknown>;
      ctx: () => unknown;
    };
    internals.holder.session = { page, close: async () => undefined };
    internals.page = async () => { pages += 1; return page; };
    internals.ctx = () => ({
      observe: async () => { observes += 1; return { elements: [] }; },
    });
    await rt.handleLine(JSON.stringify(item.input));
    const response = responses[0];
    await rt.handleLine(JSON.stringify({ id: 99, type: "close" }));
    const actions = responses[1]?.["actions"];
    const recordExists = fs.existsSync(recordPath);
    check(`act 缺值记账 ${item.input.op}`,
      response?.["ok"] === false && response?.["code"] === item.code && response?.["reason"] === item.reason
      && response?.["field"] === "act.value" && sameJson(response?.["details"], item.details)
      && pages === 1 && observes === 1 && actions === 1 && !recordExists,
      `response=${show(response)} pages=${pages} observes=${observes} actions=${String(actions)} recordExists=${recordExists}`);
    // 桥面本地早拒：同一坏请求的共享错误字段（code/reason/field/details/allowed）与引擎运行时一致。
    const bridgeRead = readBridgeCall({ op: "act", session_id: "s1", act_op: item.input["op"], target: "#a" });
    const engineErrorFields: Record<string, unknown> = {};
    for (const key of ["code", "reason", "field", "details", "allowed"]) {
      if (response?.[key] !== undefined) engineErrorFields[key] = response[key];
    }
    check(`act 缺值桥本地拒与引擎运行时字段一致 ${String(item.input["op"])}`,
      !bridgeRead.ok && sameJson(bridgeRead.error, engineErrorFields),
      `engine=${show(engineErrorFields)} bridge=${show(bridgeRead)}`);
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------ runActPost：只执行规格已校验的 post（不重解析/不静默丢块） */
{
  const calls: string[] = [];
  const exec = {
    read: async (req: Record<string, unknown>) => {
      calls.push(`read:${String(req["selector"])}:${String(req["what"])}`);
      return { ok: true, what: req["what"], selector: req["selector"], value: "v", matched_count: 1 };
    },
    extract: async (req: Record<string, unknown>) => {
      calls.push(`extract:${String(req["rows"])}:${String(req["maxItems"])}`);
      return { ok: true, rows: [{ a: "b" }], count: 1, capped: false, max_items: req["maxItems"], blank_rows: 0 };
    },
  };
  const good = await runActPost({
    read: { selector: "#a", what: "text" },
    extract: { rows: ".r", fields: { a: "." }, maxItems: 2 },
  }, exec);
  check("runActPost 规格已校验对象直接执行 read+extract",
    calls.length === 2 && calls[0] === "read:#a:text" && calls[1] === "extract:.r:2"
    && (good["read"] as Record<string, unknown> | undefined)?.["value"] === "v"
    && Array.isArray((good["extract"] as Record<string, unknown> | undefined)?.["rows"]),
    `calls=${JSON.stringify(calls)} result=${show(good)}`);
  for (const [label, bad] of [
    ["空对象（绕过规格）", {}],
    ["read 非对象（绕过规格）", { read: "x" }],
    ["extract 非对象（绕过规格）", { extract: 1 }],
  ] as const) {
    let threw = false;
    try {
      await runActPost(bad as Record<string, unknown>, exec);
    } catch {
      threw = true;
    }
    check(`runActPost 非法输入显式报错不静默丢块：${label}`, threw, "expected throw");
  }
}

/* ------------------------------------------------------------ 两面共享字段 reason 字节相等 + 渲染 */
{
  // 共享字段成对向量：code/reason/field 必须逐字节相等；allowed 同列该面可用名（同值）。
  const sharedPairs: ReadonlyArray<readonly [string, string]> = [
    ["engine.open.missing-url", "bridge.open.missing-url"],
    ["engine.goto.missing-url", "bridge.goto.missing-url"],
    ["engine.signal.missing", "bridge.signal.invalid"],
    ["engine.waitFor.missing-signal", "bridge.wait_for.invalid-signal"],
    ["engine.signal.non-object", "bridge.signal.non-object"],
    ["engine.waitFor.non-object", "bridge.wait_for.non-object"],
    ["engine.read.missing-what", "bridge.read.missing-what"],
    ["engine.read.invalid-what", "bridge.read.invalid-what"],
    ["engine.read.attr-missing", "bridge.read.attr-missing"],
    ["engine.extract.rows-invalid", "bridge.extract.rows-invalid"],
    ["engine.extract.fields-missing", "bridge.extract.fields-missing"],
    ["engine.extract.offset-negative", "bridge.extract.offset-invalid"],
    ["engine.extract.wait-settled-bad-string", "bridge.extract.wait-settled-bad-string"],
    ["engine.tab.action-invalid", "bridge.tab.action-invalid"],
    ["engine.tab.match-invalid", "bridge.tab.match-invalid"],
    ["engine.tab.match-unknown-key", "bridge.tab.match-unknown-key"],
    ["engine.tab.match-index-invalid", "bridge.tab.match-index-invalid"],
    ["engine.act.op-invalid", "bridge.act.op-invalid"],
    ["engine.act.target-missing", "bridge.act.target-missing"],
    ["engine.act.on-ambiguous-invalid", "bridge.act.on-ambiguous-invalid"],
    ["engine.act.rehydrate-false", "bridge.act.rehydrate-false"],
    ["engine.act.post-invalid", "bridge.act.post-invalid"],
    ["engine.drive.goal-empty", "bridge.drive.goal-empty"],
    ["engine.drive.max-steps-invalid", "bridge.drive.max-steps-invalid"],
    ["engine.drive.driver-invalid", "bridge.drive.driver-invalid"],
    ["engine.drive.conf-floor-invalid", "bridge.drive.conf-floor-invalid"],
    ["engine.drive.expect-url-invalid", "bridge.drive.expect-url-invalid"],
    ["engine.drive.expect-arrival-empty", "bridge.drive.expect-arrival-empty"],
    ["engine.drive.final-signal-type-invalid", "bridge.drive.final-signal-type-invalid"],
    ["engine.drive.intent-type-invalid", "bridge.drive.intent-type-invalid"],
    ["engine.drive.policy-type-invalid", "bridge.drive.policy-type-invalid"],
    ["engine.drive.row-facts-type-invalid", "bridge.drive.row-facts-type-invalid"],
    ["engine.drive.slots-invalid", "bridge.drive.slots-invalid"],
    ["engine.driveCommand.cmd-invalid", "bridge.drive_command.cmd-invalid"],
    ["engine.driveCommand.signal-type-invalid", "bridge.drive_command.signal-invalid"],
    ["engine.driveCommand.hint-invalid", "bridge.drive_command.hint-invalid"],
    ["engine.driveCommand.target-invalid", "bridge.drive_command.target-invalid"],
    ["engine.driveCommand.goal-invalid", "bridge.drive_command.goal-invalid"],
    ["engine.driveCommand.url-invalid", "bridge.drive_command.url-invalid"],
    ["engine.driveCommand.note-invalid", "bridge.drive_command.note-invalid"],
    ["engine.driveCommand.extend-invalid", "bridge.drive_command.extend-invalid"],
    ["engine.driveCommand.answer-invalid", "bridge.drive_command.answer-invalid-under-answer"],
    ["engine.driveCommand.consult-empty", "bridge.drive_command.consult-empty"],
    ["engine.driveCommand.reason-invalid", "bridge.drive_command.reason-invalid"],
  ];
  const vectorById = new Map(SESSION_PROTOCOL_VECTORS.map((vector) => [vector.id, vector]));
  type ErrorShape = { code?: string; reason?: string; field?: string; allowed?: unknown; details?: unknown };
  const errorOf = (id: string): ErrorShape => {
    const vector = vectorById.get(id);
    const error = (vector?.expect as { ok?: boolean; error?: ErrorShape } | undefined)?.error;
    return error ?? {};
  };
  for (const [engineId, bridgeId] of sharedPairs) {
    const engineError = errorOf(engineId);
    const bridgeError = errorOf(bridgeId);
    check(`shared-pair ${engineId} ↔ ${bridgeId}`,
      engineError.code !== undefined
      && engineError.code === bridgeError.code
      && engineError.reason === bridgeError.reason
      && engineError.field === bridgeError.field
      && JSON.stringify(engineError.allowed ?? null) === JSON.stringify(bridgeError.allowed ?? null),
      `engine=${show(engineError)} bridge=${show(bridgeError)}`);
    check(`shared-pair-reason-bytes ${engineId}`,
      typeof engineError.reason === "string"
      && Buffer.from(engineError.reason, "utf8").equals(Buffer.from(bridgeError.reason ?? "", "utf8")),
      "reason bytes differ");
  }
  // 所有错误对象的键闭集：{code, reason, field?, details?, allowed?} 之外的旧顶层键不再出现。
  const allowedErrorKeys = new Set(["code", "reason", "field", "details", "allowed"]);
  for (const vector of SESSION_PROTOCOL_VECTORS) {
    const error = (vector.expect as { ok?: boolean; error?: Record<string, unknown> } | undefined)?.error;
    if (error === undefined) continue;
    const extra = Object.keys(error).filter((key) => !allowedErrorKeys.has(key));
    check(`error-keys ${vector.id}`, extra.length === 0, `unexpected ${extra.join(",")}`);
    const allowed = error["allowed"];
    check(`error-shape ${vector.id}`,
      typeof error["code"] === "string"
      && typeof error["reason"] === "string"
      && typeof error["field"] === "string" && error["field"] !== ""
      && (allowed === undefined
        || (Array.isArray(allowed) && JSON.stringify(allowed).length <= 200)),
      `code/reason/field/allowed shape invalid: ${show(error)}`);
  }

  // 模型可见渲染：field / allowed / details.problems（保留逐字段行）/ details.needs_value（一行）。
  const opError = {
    ok: false, op: "act", session_id: "s-1", code: "config_error",
    reason: "act.op must be one of click | check | fill | select | hover | scroll | set_range (got \"bogus\")",
    field: "act.op",
    allowed: ["click", "check", "fill", "select", "hover", "scroll", "set_range"],
  };
  const opText = renderSessionResult(opError);
  check("render field", opText.includes("\nfield: act.op"), opText);
  check("render allowed", opText.includes("\nallowed: click | check | fill | select | hover | scroll | set_range"), opText);
  const allowedLine = opText.split("\n").find((line) => line.startsWith("allowed: ")) ?? "";
  check("render allowed <=200", allowedLine.length - "allowed: ".length <= 200, allowedLine);
  const problemsError = {
    ok: false, op: "extract", session_id: "s-1", code: "config_error",
    reason: "`@` 取属性是闭集", field: "extract.fields",
    details: {
      problems: [
        "signal: unknown signal op 'nope'",
        { field: "a", kind: "unknown_attr", raw: "@bogus", attr: "bogus" },
      ],
    },
  };
  const problemsText = renderSessionResult(problemsError);
  check("render details.problems", problemsText.includes("\nproblems:\n  - signal: unknown signal op 'nope'\n  - a: unknown_attr @bogus"), problemsText);
  check("render problems reason", problemsText.includes("`@` 取属性是闭集"), problemsText);
  const needsError = {
    ok: false, op: "act", session_id: "s-1", code: "needs_value",
    reason: "act op 'fill' needs a value", field: "act.value",
    details: { needs_value: { op: "fill", target: "#a", executed: false } },
  };
  const needsText = renderSessionResult(needsError);
  check("render details.needs_value", needsText.includes('\nneeds_value: op=fill target="#a" executed=false'), needsText);
  check("render field+needs same block", needsText.includes("field: act.value"), needsText);
  const plainText = renderSessionResult({ ok: false, op: "act", session_id: "s-1", code: "target_not_found", reason: "no match" });
  check("render no error extras", !plainText.includes("field:") && !plainText.includes("allowed:") && !plainText.includes("problems:") && !plainText.includes("needs_value:"), plainText);

  // allowed 上限与 details 有界的实现断言（超长输入经统一边界裁剪）。
  const hugeAllowed = Array.from({ length: 40 }, (_, i) => `option-${i}`);
  const clamped = shapeProtocolError({ code: "config_error", reason: "x", field: "f", allowed: hugeAllowed });
  check("allowed bound shape",
    clamped.allowed !== undefined
    && JSON.stringify(clamped.allowed).length <= 200
    && clamped.allowed.join(" | ").length <= 200,
    show(clamped.allowed));
  check("allowed truncation explicit flag",
    clamped.details?.["allowed_truncated"] === true
    && shapeProtocolError(clamped).details?.["allowed_truncated"] === true,
    show(clamped));
  const shortShape = shapeProtocolError({ code: "config_error", reason: "x", field: "f", allowed: ["a", "b"] });
  check("allowed short list no truncation flag",
    shortShape.details === undefined && !("allowed_truncated" in shortShape), show(shortShape));
  const hugeText = renderSessionResult({ ok: false, op: "x", session_id: "s-1", ...clamped });
  const hugeLine = hugeText.split("\n").find((line) => line.startsWith("allowed: ")) ?? "";
  check("render allowed bound", hugeLine.length - "allowed: ".length <= 200, hugeLine);
  check("render allowed_truncated visible", hugeText.includes("\nallowed_truncated: true"), hugeText);
  const rawHugeText = renderSessionResult({ ok: false, op: "x", code: "config_error", reason: "why", field: "f", allowed: hugeAllowed });
  const rawHugeLine = rawHugeText.split("\n").find((line) => line.startsWith("allowed: ")) ?? "";
  check("render raw allowed bound", rawHugeLine.length - "allowed: ".length <= 200, rawHugeLine);
  const boundedProblems = boundProtocolDetails({ problems: Array.from({ length: 20 }, (_, i) => `p${i}`) });
  const boundedProblemRows = boundProtocolDetails({
    problems: [{ field: "f".repeat(120), kind: "unknown_attr", raw: "@".concat("r".repeat(120)), attr: "bogus" }],
  });
  check("details.problems count bound",
    Array.isArray(boundedProblems?.["problems"]) && (boundedProblems["problems"] as unknown[]).length === 10,
    show(boundedProblems));
  const boundedRow = Array.isArray(boundedProblemRows?.["problems"]) ? boundedProblemRows["problems"] as Array<Record<string, unknown>> : [];
  check("details.problems field bound",
    typeof boundedRow[0]?.["field"] === "string" && (boundedRow[0]["field"] as string).length === 80
    && typeof boundedRow[0]?.["raw"] === "string" && (boundedRow[0]["raw"] as string).length === 80,
    show(boundedRow));
  const boundedHint = boundProtocolDetails({ hint: "h".repeat(500) });
  check("details scalar text bound", typeof boundedHint?.["hint"] === "string" && (boundedHint["hint"] as string).length === 300,
    show(boundedHint));
  check("details bound idempotent", sameJson(boundProtocolDetails(boundedProblemRows), boundedProblemRows)
    && sameJson(boundProtocolDetails(boundedHint), boundedHint),
  `second pass changed: ${show(boundProtocolDetails(boundedProblemRows))}`);
  check("allowed keep short list", JSON.stringify(boundProtocolAllowed(["a", "b"])) === JSON.stringify(["a", "b"]),
    show(boundProtocolAllowed(["a", "b"])));
  const shaped = shapeProtocolError({
    code: "config_error", reason: "r", field: "f", allowed: ["a"], details: { got: 1 },
  });
  check("error key order", JSON.stringify(Object.keys(shaped)) === JSON.stringify(["code", "reason", "field", "details", "allowed"]),
    JSON.stringify(Object.keys(shaped)));
}

/* ------------------------------------------------------------ 批 05：wait_for 540s × 看门狗不变量 / extract 500 × 分页渲染 */
{
  // 不变量：wait_for 上界严格低于引擎静默看门狗（余量 ≥60s），两面都读共享 waitMaxMs。
  check("wait_for 540s × 看门狗 600s 不变量",
    SESSION_TIMEOUTS.waitMaxMs === 540_000
    && SESSION_WAIT_FOR_LIMITS.engineTimeoutMsMax === SESSION_TIMEOUTS.waitMaxMs
    && SESSION_WAIT_FOR_LIMITS.bridgeTimeoutMsMax === SESSION_TIMEOUTS.waitMaxMs
    && SESSION_WATCHDOG.engineSilentMs === 600_000
    && SESSION_TIMEOUTS.waitMaxMs < SESSION_WATCHDOG.engineSilentMs
    && SESSION_WATCHDOG.engineSilentMs - SESSION_TIMEOUTS.waitMaxMs >= 60_000,
    JSON.stringify({
      waitMaxMs: SESSION_TIMEOUTS.waitMaxMs,
      engineWaitMax: SESSION_WAIT_FOR_LIMITS.engineTimeoutMsMax,
      bridgeWaitMax: SESSION_WAIT_FOR_LIMITS.bridgeTimeoutMsMax,
      engineSilentMs: SESSION_WATCHDOG.engineSilentMs,
    }));
  // 两面协议钳制：超上界请求都落到 540_000。
  const engineClamp = readEngineCall({ type: "waitFor", signal: { css_exists: "#done" }, timeoutMs: 999_999 });
  const bridgeClamp = readBridgeCall({ op: "wait_for", session_id: "s1", signal: { css_exists: "#done" }, timeout_ms: 999_999 });
  const engineClampValue = engineClamp.ok
    ? (engineClamp.value as { fields?: Record<string, unknown> }).fields?.["timeoutMs"]
    : undefined;
  const bridgeClampValue = bridgeClamp.ok
    ? (bridgeClamp.value as { fields?: Record<string, unknown> }).fields?.["timeoutMs"]
    : undefined;
  check("wait_for 两面钳到 540000",
    engineClampValue === 540_000 && bridgeClampValue === 540_000,
    `engine=${JSON.stringify(engineClamp)} bridge=${JSON.stringify(bridgeClamp)}`);
  // handler 面同样不再写死 600s：doWaitFor 把超界请求钳到共享 waitMaxMs 后交给 ctx.waitFor。
  const seenWait: Array<{ timeoutMs?: number; pollMs?: number }> = [];
  const spyCtx = {
    waitFor: async (_sig: unknown, opts: { timeoutMs?: number; pollMs?: number }): Promise<boolean> => {
      seenWait.push(opts);
      return true;
    },
  };
  const waitResp = await doWaitFor(spyCtx as never, () => {}, { signal: { css_exists: "#x" }, timeoutMs: 999_999 });
  check("doWaitFor 钳到共享 waitMaxMs",
    seenWait[0]?.timeoutMs === 540_000 && seenWait[0]?.pollMs === 200
    && waitResp["timeout_ms"] === 540_000 && waitResp["held"] === true,
    `seen=${JSON.stringify(seenWait)} resp=${JSON.stringify(waitResp)}`);

  // extract 两面统一：缺省 500、上界 500、offset 上界 10000。
  check("extract 两面 500 界",
    SESSION_EXTRACT_LIMITS.engineDefaultMax === 500 && SESSION_EXTRACT_LIMITS.engineMax === 500
    && SESSION_EXTRACT_LIMITS.bridgeDefaultMax === 500 && SESSION_EXTRACT_LIMITS.bridgeMax === 500
    && SESSION_EXTRACT_LIMITS.offsetMax === 10_000,
    JSON.stringify(SESSION_EXTRACT_LIMITS));
  const engineExtract = readEngineCall({ type: "extract", rows: ".r", fields: { a: "." } });
  const bridgeExtract = readBridgeCall({ op: "extract", session_id: "s1", rows: ".r", fields: { a: "." } });
  const bridgeExtractMax = readBridgeCall({ op: "extract", session_id: "s1", rows: ".r", fields: { a: "." }, max_items: 9999 });
  const engineDefault = engineExtract.ok ? (engineExtract.value as { fields?: Record<string, unknown> }).fields?.["maxItems"] : undefined;
  const bridgeDefault = bridgeExtract.ok ? (bridgeExtract.value as { fields?: Record<string, unknown> }).fields?.["maxItems"] : undefined;
  const bridgeClamped = bridgeExtractMax.ok ? (bridgeExtractMax.value as { fields?: Record<string, unknown> }).fields?.["maxItems"] : undefined;
  check("extract 两面缺省/钳制 500",
    engineDefault === 500 && bridgeDefault === 500 && bridgeClamped === 500,
    `engineDefault=${String(engineDefault)} bridgeDefault=${String(bridgeDefault)} bridgeMax=${String(bridgeClamped)}`);

  // 模型可见文本：仍只显示 EXTRACT_DISPLAY=20 行；more/下一页 offset 按已显示行数算。
  const mkRows = (n: number): Array<{ i: number }> => Array.from({ length: n }, (_, i) => ({ i }));
  const renderExtract = (value: Record<string, unknown>): string =>
    renderSessionResult({ ok: true, op: "extract", session_id: "s-1", ...value });
  const rowLines = (text: string): string[] => text.split("\n").filter((line) => line.startsWith('  {"i":'));
  // 45 行未触上限（引擎不给 total）：仍应给出 more=25 与下一页 offset=20，不能把 45 当下一页 offset。
  const extract45 = renderExtract({ rows: mkRows(45), count: 45, capped: false });
  check("extract 文本 20 行（45 行）", rowLines(extract45).length === 20, extract45);
  check("extract 45 行分页按已显示行数",
    extract45.includes("… +25 more")
    && extract45.includes("total=45 · offset=20 for the next page")
    && !extract45.includes("offset=45 for the next page"),
    extract45);
  // 500 行整页（capped、total=500、has_more=false）：文本 20 行、more=480、下一页 offset=20。
  const extract500 = renderExtract({ rows: mkRows(500), count: 500, capped: true, max_items: 500, offset: 0, total: 500, has_more: false });
  check("extract 文本 20 行（500 行）", rowLines(extract500).length === 20, extract500);
  check("extract 500 行分页按已显示行数",
    extract500.includes("… +480 more")
    && extract500.includes("total=500 · offset=20 for the next page")
    && !extract500.includes("offset=500 for the next page"),
    extract500);
  // offset>0：shown=20、more=500-20-20=460、下一页 offset=40。
  const extractOffset = renderExtract({ rows: mkRows(480), count: 480, capped: true, max_items: 500, offset: 20, total: 500, has_more: false });
  check("extract offset 页分页",
    rowLines(extractOffset).length === 20
    && extractOffset.includes("… +460 more")
    && extractOffset.includes("total=500 · offset=40 for the next page"),
    extractOffset);
  // ≤20 行无溢出：不出现分页行（旧文本输出不变）。
  const extract20 = renderExtract({ rows: mkRows(20), count: 20, capped: false });
  check("extract ≤20 行无分页行",
    rowLines(extract20).length === 20
    && !extract20.includes("more")
    && !extract20.includes("for the next page"),
    extract20);
}

/* ------------------------------------------------------------ 批 06：observe.max 两面 1..200 + faceDefaults；snapshot 缺省截图 */
{
  // faceDefaults 显式登记：当前唯一例外 observe.max（桥 60 / 引擎 120）；硬上限 200；inspect 缺省 60 不变。
  const faceDefaults = SESSION_PROTOCOL.faceDefaults ?? [];
  const observeFaceDefault = faceDefaults.find((entry) => entry.op === "observe" && entry.field === "max");
  check("faceDefaults observe.max 登记",
    faceDefaults.length === 1 && observeFaceDefault !== undefined
    && observeFaceDefault.engine === 120 && observeFaceDefault.bridge === 60
    && SESSION_OBSERVE_LIMITS.engineDefaultMax === 120 && SESSION_OBSERVE_LIMITS.bridgeDefaultMax === 60
    && SESSION_OBSERVE_LIMITS.hardMax === 200
    && SESSION_ELEMENT_VIEW_LIMITS.elementDefaultMax.value === 60 && ELEMENT_DEFAULT_MAX === 60,
    JSON.stringify({ faceDefaults, limits: SESSION_OBSERVE_LIMITS, inspect: SESSION_ELEMENT_VIEW_LIMITS.elementDefaultMax, max: ELEMENT_DEFAULT_MAX }));
  // 缺省：引擎 120 / 桥 60（桥默认值仍为 60，不因统一非法值校验而变化）。
  const engineObserve = readEngineCall({ type: "observe" });
  const bridgeObserve = readBridgeCall({ op: "observe", session_id: "s1" });
  const engineObserveMax = engineObserve.ok
    ? (engineObserve.value as { fields?: Record<string, unknown> }).fields?.["max"] : undefined;
  const bridgeObserveMax = bridgeObserve.ok
    ? (bridgeObserve.value as { fields?: Record<string, unknown> }).fields?.["max"] : undefined;
  check("observe 两面缺省 120/60",
    engineObserveMax === 120 && bridgeObserveMax === 60,
    `engine=${String(engineObserveMax)} bridge=${String(bridgeObserveMax)}`);
  // 非法/越界 max 两面逐字节同错（1..200，非整数/字符串/越界都拒绝；桥不再静默钳制/回退 60）。
  const badMaxCases: ReadonlyArray<readonly [unknown, string]> = [[0, "0"], [999, "999"], [1.5, "1.5"], ["60", "\"60\""]];
  for (const [max, got] of badMaxCases) {
    const engineBad = readEngineCall({ type: "observe", max });
    const bridgeBad = readBridgeCall({ op: "observe", session_id: "s1", max });
    const engineErr = engineBad.ok ? undefined : engineBad.error;
    const bridgeErr = bridgeBad.ok ? undefined : bridgeBad.error;
    const wantReason = `ctx.observe: opts.max must be an integer 1..200 (got ${got})`;
    check(`observe.max 非法 ${got} 两面同字节`,
      engineErr !== undefined && bridgeErr !== undefined
      && engineErr.code === "config_error" && bridgeErr.code === "config_error"
      && engineErr.reason === wantReason && bridgeErr.reason === wantReason
      && engineErr.field === "observe.max" && bridgeErr.field === "observe.max"
      && JSON.stringify(engineErr) === JSON.stringify(bridgeErr)
      && !("allowed" in engineErr) && !("details" in engineErr)
      && !("allowed" in bridgeErr) && !("details" in bridgeErr),
      `engine=${JSON.stringify(engineErr)} bridge=${JSON.stringify(bridgeErr)}`);
  }
  // 桥面 observe.max 错误渲染出 field；合法上界 200 两面接受。
  const bridgeBadMax = readBridgeCall({ op: "observe", session_id: "s1", max: 999 });
  const bridgeBadErr = bridgeBadMax.ok ? undefined : bridgeBadMax.error;
  check("observe.max 错误渲染 field",
    bridgeBadErr !== undefined
    && renderSessionResult({ ok: false, op: "observe", session_id: "s-1", ...bridgeBadErr }).includes("\nfield: observe.max"),
    JSON.stringify(bridgeBadErr));
  const engineMax200 = readEngineCall({ type: "observe", max: 200 });
  const bridgeMax200 = readBridgeCall({ op: "observe", session_id: "s1", max: 200 });
  check("observe.max 上界 200 两面接受",
    engineMax200.ok && bridgeMax200.ok
    && (engineMax200.value as { fields?: Record<string, unknown> }).fields?.["max"] === 200
    && (bridgeMax200.value as { fields?: Record<string, unknown> }).fields?.["max"] === 200,
    `engine=${JSON.stringify(engineMax200)} bridge=${JSON.stringify(bridgeMax200)}`);

  // snapshot.screenshot 两面缺省截图（!== false）；显式 false 仍可关闭；非 false 值两面一致按截图处理。
  const engineSnap = readEngineCall({ type: "snapshot" });
  const bridgeSnap = readBridgeCall({ op: "snapshot", session_id: "s1" });
  const engineSnapValue = engineSnap.ok ? engineSnap.value as { fields?: Record<string, unknown> } : undefined;
  const bridgeSnapValue = bridgeSnap.ok ? bridgeSnap.value as { fields?: Record<string, unknown>; wire?: Record<string, unknown> } : undefined;
  check("snapshot 两面缺省 screenshot=true",
    SESSION_SNAPSHOT_LIMITS.engineScreenshotDefault === true && SESSION_SNAPSHOT_LIMITS.bridgeScreenshotDefault === true
    && engineSnapValue?.fields?.["screenshot"] === true
    && bridgeSnapValue?.fields?.["screenshot"] === true
    && bridgeSnapValue?.wire?.["screenshot"] === true,
    `engine=${JSON.stringify(engineSnap)} bridge=${JSON.stringify(bridgeSnap)}`);
  const engineSnapOff = readEngineCall({ type: "snapshot", screenshot: false });
  const bridgeSnapOff = readBridgeCall({ op: "snapshot", session_id: "s1", screenshot: false });
  check("snapshot screenshot:false 两面可关",
    engineSnapOff.ok && bridgeSnapOff.ok
    && (engineSnapOff.value as { fields?: Record<string, unknown> }).fields?.["screenshot"] === false
    && (bridgeSnapOff.value as { fields?: Record<string, unknown> }).fields?.["screenshot"] === false
    && (bridgeSnapOff.value as { wire?: Record<string, unknown> }).wire?.["screenshot"] === false,
    `engine=${JSON.stringify(engineSnapOff)} bridge=${JSON.stringify(bridgeSnapOff)}`);
  const engineSnapOdd = readEngineCall({ type: "snapshot", screenshot: "x" });
  const bridgeSnapOdd = readBridgeCall({ op: "snapshot", session_id: "s1", screenshot: "x" });
  check("snapshot 非 false 值两面按截图处理",
    engineSnapOdd.ok && bridgeSnapOdd.ok
    && (engineSnapOdd.value as { fields?: Record<string, unknown> }).fields?.["screenshot"] === true
    && (bridgeSnapOdd.value as { fields?: Record<string, unknown> }).fields?.["screenshot"] === true,
    `engine=${JSON.stringify(engineSnapOdd)} bridge=${JSON.stringify(bridgeSnapOdd)}`);
  // 回执带 screenshot_file 时模型可见行出现路径；无 screenshot_file 则无该行。
  const snapWithShot = renderSessionResult({
    ok: true, op: "snapshot", session_id: "s-1", url: "http://x.test", title: "X",
    snapshot_file: "snapshot-1.json", pool_file: "pool-1.json", screenshot_file: "/tmp/snapshot-1.png",
    counts: { pool: 1 },
  });
  const snapNoShot = renderSessionResult({
    ok: true, op: "snapshot", session_id: "s-1", url: "http://x.test", title: "X",
    snapshot_file: "snapshot-1.json", pool_file: "pool-1.json", counts: { pool: 1 },
  });
  check("snapshot screenshot_file 渲染", snapWithShot.includes("\nscreenshot: /tmp/snapshot-1.png") && !snapNoShot.includes("screenshot:"),
    `withShot=${JSON.stringify(snapWithShot)}`);
}

/* ------------------------------------------------------------ 已知 type 的协议错误先走死页守卫 */
{
  const deadReason = "Target page, context or browser has been closed — the session page has been closed (no tab left to read)";
  const makeDeadRuntime = (): { rt: SessionRuntime; responses: Array<Record<string, unknown>> } => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-protocol-dead-"));
    const responses: Array<Record<string, unknown>> = [];
    const rt = new SessionRuntime(
      { outDir, quiet: true, env: process.env },
      { respond: (obj) => { responses.push(obj); }, log: () => {} },
    );
    (rt as unknown as { holder: { session: unknown } }).holder.session = { page: { isClosed: () => true } };
    return { rt, responses };
  };
  for (const input of [
    { id: 10, type: "observe", max: 0 },
    { id: 11, type: "open" },
    { id: 12, type: "goto" },
    { id: 13, type: "read" },
    { id: 14, type: "extract" },
    { id: 15, type: "signal", signal: {} },
    { id: 16, type: "waitFor" },
    { id: 17, type: "explore", goal: "" },
    { id: 18, type: "snapshot" },
    { id: 19, type: "mark" },
    { id: 20, type: "tab", action: "bogus" },
    { id: 22, type: "act", op: "click" },
    { id: 23, type: "drive", max_steps: 0 },
    { id: 24, type: "driveCommand" },
    { id: 25, type: "driveStatus" },
    { id: 26, type: "driveClose" },
    { id: 27, type: "drive", foo: 1 },
    { id: 28, type: "driveCommand", cmd: "resume", foo: 1 },
  ]) {
    const { rt, responses } = makeDeadRuntime();
    const ended = await rt.handleLine(JSON.stringify(input));
    const expected = [
      { id: input.id, type: input.type, ok: false, code: "browser_dead", reason: deadReason },
      { type: "session_end", unsolicited: true, ok: false, code: "browser_dead", reason: deadReason },
    ];
    check(`dead-page ${input.type}`, ended === true && JSON.stringify(responses) === JSON.stringify(expected),
      `got ${show(responses)}`);
    fs.rmSync(rt.outDir, { recursive: true, force: true });
  }
  const { rt, responses } = makeDeadRuntime();
  const ended = await rt.handleLine(JSON.stringify({ id: 21, type: "frobnicate" }));
  check("dead-page unknown-type", ended === false && responses.length === 1
    && responses[0]?.["code"] === "config_error" && !responses.some((r) => r["type"] === "session_end"),
  `got ${show(responses)}`);
  fs.rmSync(rt.outDir, { recursive: true, force: true });
}

/* ------------------------------------------------------------ CLI 非法启动选项 */
{
  const env = { ...process.env, AMBERFLOW_HEADFUL: "0" };
  const cases: Array<{ args: string[]; needle: string; env?: Record<string, string>; forbid?: string }> = [
    { args: ["--idle-timeout-ms", "abc"], needle: "--idle-timeout-ms 需要 0..86400000 的整数" },
    { args: ["--target-resolution", "bogus"], needle: "--target-resolution 需要 off 或 declared" },
    { args: ["--window", "bogus"], needle: "--window 只接受 maximized 或 fullscreen" },
    { args: ["--window", "maximized"], needle: "--window 只在有头模式生效" },
    {
      args: ["--idle-timeout-ms", "abc", "--max-request-bytes", "x", "--on-ambiguous", "bogus"],
      needle: "--idle-timeout-ms 需要",
      forbid: "--max-request-bytes 需要",
    },
    {
      args: ["--max-request-bytes", "x", "--on-ambiguous", "bogus"],
      needle: "--max-request-bytes 需要",
      forbid: "--on-ambiguous 需要",
    },
    {
      args: ["--on-ambiguous", "bogus", "--target-resolution", "bogus", "--window", "bogus"],
      needle: "--on-ambiguous 需要",
      forbid: "--target-resolution 需要",
    },
    {
      args: ["--target-resolution", "bogus", "--window", "bogus"],
      needle: "--target-resolution 需要",
      forbid: "--window 只接受",
    },
    {
      args: ["--window", "bogus"],
      env: { AMBERFLOW_TIERED_HINT: "bogus" },
      needle: "AMBERFLOW_TIERED_HINT",
      forbid: "--window 只接受",
    },
  ];
  for (const item of cases) {
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "src/cli/main.ts", "session", ...item.args],
      { cwd: REPO, encoding: "utf8", timeout: 15_000, env: { ...env, ...(item.env ?? {}) } },
    );
    check(`cli ${item.args.join(" ")}`, result.status === 2 && result.stderr.includes(item.needle)
      && (item.forbid === undefined || !result.stderr.includes(item.forbid)),
      `status=${String(result.status)} stderr=${String(result.stderr).slice(0, 300)}`);
  }
}

/* ------------------------------------------------------------ 响应投影规格化（handoff / after，批 2） */
{
  // 生成物内嵌的规格/三层 cap 表必须与源一致；digest 由源重算（桥侧逐字嵌入）。
  const handoffSource = fs.readFileSync(path.join(REPO, "src", "support", "session-projection.ts"), "utf8");
  const afterSource = fs.readFileSync(path.join(REPO, "src", "support", "session-projection-after.ts"), "utf8");
  const sourceSpec = {
    handoff: (await import("../src/support/session-projection.ts")).SESSION_HANDOFF_PROJECTION_SPEC,
    after: (await import("../src/support/session-projection-after.ts")).SESSION_AFTER_PROJECTION_SPEC,
  };
  const expectedDigest = createHash("sha256")
    .update(handoffSource).update("\n").update(afterSource).update("\n").update(JSON.stringify(sourceSpec)).digest("hex");
  check("投影生成物 digest", BRIDGE_SESSION_PROJECTION_DIGEST === expectedDigest,
    `got ${BRIDGE_SESSION_PROJECTION_DIGEST} expect ${expectedDigest}`);
  check("投影生成物 spec = 源 spec", sameJson(BRIDGE_SESSION_PROJECTION_SPEC, sourceSpec), show(BRIDGE_SESSION_PROJECTION_SPEC));
  check("投影生成物 handoff cap 表 = 源", sameJson((BRIDGE_SESSION_PROJECTION_SPEC as { handoff: { rows: unknown } }).handoff.rows, SESSION_HANDOFF_CAP_TABLE));
  check("投影生成物 after cap = SESSION_EVIDENCE_CAP_TABLE.after",
    sameJson((BRIDGE_SESSION_PROJECTION_SPEC as { after: { caps: unknown } }).after.caps, SESSION_EVIDENCE_CAP_TABLE.after));

  const long = "x".repeat(1200);
  const handoff = {
    stop_code: "low_confidence", step_id: 2, low_confidence_kind: "model-unsure",
    nav_error: long, off_envelope: long, model_abstain: { pool_size: 3, asks: 2 },
    top_k: [{ ref: "r".repeat(60), label: long, score: 0.123456 }],
    observation: { pool_size: 3, forbidden: 1, empty_labels: 0 }, expect_url: long,
    needs_value: { target: long, key: long, ref: long }, resume_hint: { hint: long, missed: true },
    frames_excluded: Array.from({ length: 12 }, (_, i) => ({ origin: long, index: i })),
    why_stuck: { summary: long, evidence: { off_envelope: long } },
    what_would_unblock: [long, long, long, long], evidence_refs: { screenshot: long, dom: long, pool_snapshot: long, observe: long },
    weak_picks: Array.from({ length: 8 }, (_, i) => ({ step: i + 1, target: long, conf: 0.1, picked_by: "model" })),
    policy_refused: { key: long, requested: long, effective: "denied" },
    precondition_named: { name: long, evidence: long }, stop_reason: long, route_kind: long,
    blocked_before_action: true, wall: { host: long, path: long }, from_url: long,
    resume_actions: [{ args: { hint: long, skip: true } }],
    unblock_actions: Array.from({ length: 5 }, () => ({ cmd: long, args: { value: long } })),
    ledger: [{ desc: "d", tries: 2, last_outcome: "changed" }], forbidden: Array.from({ length: 50 }, (_, i) => `e${String(i)}`),
    pool_window: { cap: 64, pool_size: 60, at_cap: true }, goal_digest: long, url: long,
    final_signal: long, signal_source: long, abstain_reason: long,
  };
  // 源与生成物同输入逐字节相等（含键序）；两面差异是本批保留的既有行为。
  for (const face of ["engine", "bridge"] as const) {
    const fromSource = sourceProjectHandoff(handoff, face);
    const fromGenerated = generatedProjectHandoff(handoff, face);
    check(`投影 handoff 生成物=源(${face})`, JSON.stringify(fromSource) === JSON.stringify(fromGenerated));
  }
  const engineHandoff = generatedProjectHandoff(handoff, "engine")!;
  const bridgeHandoff = generatedProjectHandoff(handoff, "bridge")!;
  check("投影 handoff 面差异：引擎保留 why_stuck/evidence，桥面只留 summary",
    typeof engineHandoff["why_stuck"] === "object" && typeof bridgeHandoff["summary"] === "string" && bridgeHandoff["why_stuck"] === undefined);
  check("投影 handoff 三层 cap：goal_digest 200/300",
    String(engineHandoff["goal_digest"]).length === 200 && String(bridgeHandoff["goal_digest"]).length === 300);
  check("投影 handoff 三层 cap：summary 桥 300；evidence 引擎退化为截断清单",
    String(bridgeHandoff["summary"]).length === 300
    && (engineHandoff["why_stuck"] as Record<string, unknown>)["evidence"]?.toString !== undefined
    && ((engineHandoff["why_stuck"] as Record<string, unknown>)["evidence"] as Record<string, unknown>)["truncated"] === true);
  check("投影 handoff 桥面不写手写数字：weak_picks ≤6 / target ≤120 / picked_by ≤20 / unblock ≤3 / top_k ≤5",
    (bridgeHandoff["weak_picks"] as unknown[]).length === 6
    && (bridgeHandoff["weak_picks"] as Array<Record<string, unknown>>).every((p) => String(p["target"]).length <= 120 && String(p["picked_by"]).length <= 20)
    && (bridgeHandoff["unblock_actions"] as unknown[]).length === 3
    && (bridgeHandoff["unblock_actions"] as Array<Record<string, unknown>>).every((a) => String(a["cmd"]).length <= 20)
    && (bridgeHandoff["top_k"] as unknown[]).length === 1
    && (bridgeHandoff["top_k"] as Array<Record<string, unknown>>).every((p) => String(p["ref"]).length <= 24 && String(p["label"]).length <= 40));
  check("投影 handoff 桥面 wall/from_url 恰 cap 字符；引擎 routeFacts 保留 n+1 既有语义",
    ((bridgeHandoff["wall"] as Record<string, unknown>)["host"] as string).length === 120
    && ((bridgeHandoff["wall"] as Record<string, unknown>)["path"] as string).length === 200
    && String(bridgeHandoff["from_url"]).length === 400
    && ((engineHandoff["wall"] as Record<string, unknown>)["host"] as string).length === 121
    && String(engineHandoff["from_url"]).length === 401);
  check("投影 handoff 引擎 precondition_named.name 原样、桥面 ≤20",
    String((engineHandoff["precondition_named"] as Record<string, unknown>)["name"]).length === long.length
    && String((bridgeHandoff["precondition_named"] as Record<string, unknown>)["name"]).length === 20);
  check("投影 handoff evidence_refs：引擎每项 ≤400，桥面原样透传",
    Object.values(engineHandoff["evidence_refs"] as Record<string, unknown>).every((v) => String(v).length === 400)
    && Object.values(bridgeHandoff["evidence_refs"] as Record<string, unknown>).every((v) => String(v).length === long.length));

  const rawAfter = {
    url: "http://fixture.local/page", counts: { elements: 3, admitted: 2, omitted: 1 }, truncated: false, title: long,
    settled: { settled: true, waited_ms: 123, mutations: 2 }, region_text: long,
    admitted: Array.from({ length: 8 }, (_, i) => ({ label: "L".repeat(80), hint: "H".repeat(300) + String(i) })),
    elements: Array.from({ length: 8 }, (_, i) => ({ admitted: true, label: "L".repeat(80), hint_candidates: ["H".repeat(300) + String(i)] })),
    read: { ok: true, what: "text", selector: "#state", value: "y".repeat(2500), matched_count: 1 },
    extract: { ok: true, rows: Array.from({ length: 25 }, (_, i) => ({ title: `t${String(i)}`, note: "N".repeat(2500) })),
      count: 25, capped: true, max_items: 25, blank_rows: 0, settled: true, scroll_settled: true, offset: 0, total: 50, has_more: true },
  };
  // 引擎面 raw 的 read/extract 来自 runActPost（已由子 projector 处理），这里照真实流水线构造。
  const engineProbeRead = sourceProjectPostRead(rawAfter.read, "engine", { what: "text", selector: "#state" })!;
  const engineProbeExtract = sourceProjectPostExtractEngine(rawAfter.extract, 25);
  const rawEngineAfter = { ...rawAfter, read: engineProbeRead, extract: engineProbeExtract };
  for (const face of ["engine", "bridge"] as const) {
    for (const post of [true, false]) {
      const input = face === "engine" ? rawEngineAfter : rawAfter;
      const fromSource = sourceProjectAfter(input, face, { post });
      const fromGenerated = generatedProjectAfter(input, face, { post });
      check(`投影 after 生成物=源(${face},post:${String(post)})`, JSON.stringify(fromSource) === JSON.stringify(fromGenerated));
    }
  }
  const engineAfter = generatedProjectAfter(rawEngineAfter, "engine", { post: true })!;
  const bridgeAfter = generatedProjectAfter(rawAfter, "bridge", { post: true })!;
  check("投影 after 引擎 read/extract 直通前提（runActPost 已投影，不重算）",
    JSON.stringify(engineAfter["read"]) === JSON.stringify(engineProbeRead)
    && JSON.stringify(engineAfter["extract"]) === JSON.stringify(engineProbeExtract)
    && (engineAfter["read"] as Record<string, unknown>)["value_truncated"] === true
    && (engineAfter["extract"] as Record<string, unknown>)["rows_truncated"] === true,
    show({ read: engineAfter["read"], extract: engineAfter["extract"] }));
  check("投影 after 键序 = caps.fields", JSON.stringify(Object.keys(bridgeAfter)) === JSON.stringify(SESSION_EVIDENCE_CAP_TABLE.after.fields)
    && JSON.stringify(Object.keys(engineAfter)) === JSON.stringify(SESSION_EVIDENCE_CAP_TABLE.after.fields));
  check("投影 after 桥/引擎 cap：title 200 / region 450 / admitted 5 / read 2000 / extract ≤20 行且整块 ≤12000",
    String(bridgeAfter["title"]).length === 200 && String(bridgeAfter["region_text"]).length === 450
    && (bridgeAfter["admitted"] as unknown[]).length === 5
    && ((bridgeAfter["read"] as Record<string, unknown>)["value"] as string).length === 2000
    && (bridgeAfter["read"] as Record<string, unknown>)["value_truncated"] === true
    && (bridgeAfter["extract"] as Record<string, unknown>)["rows_truncated"] === true
    && JSON.stringify((bridgeAfter["extract"] as Record<string, unknown>)["rows"]).length <= 12000
    && JSON.stringify((engineAfter["extract"] as Record<string, unknown>)["rows"]).length <= 12000
    && ((engineAfter["read"] as Record<string, unknown>)["value"] as string).length === 2000
    && (engineAfter["read"] as Record<string, unknown>)["value_truncated"] === true);
  const baseInput = { url: "http://fixture.local/page", counts: { elements: 3 }, truncated: false, title: long };
  for (const face of ["engine", "bridge"] as const) {
    const base = generatedProjectAfter(baseInput, face, { post: false })!;
    check(`投影 after post:false 旧四键且 title 不裁(${face})`,
      JSON.stringify(Object.keys(base)) === JSON.stringify(["url", "counts", "truncated", "title"]) && base["title"] === long);
  }
  // 桥面输入含 read/extract 时 post:false 仍保留子块（cap 不依赖 post 开关）。
  const baseWithSub = generatedProjectAfter(rawAfter, "bridge", { post: false })!;
  check("投影 after post:false 保留既有 read/extract 子块",
    JSON.stringify(Object.keys(baseWithSub)) === JSON.stringify(["url", "counts", "truncated", "title", "read", "extract"]));
  // 有效引擎 after 输出再经桥面投影应逐字节稳定（三层 cap 后一层不破坏前一层合法输出）。
  check("投影 after 合法引擎输出过桥字节稳定",
    JSON.stringify(generatedProjectAfter(engineAfter, "bridge", { post: true })) === JSON.stringify(engineAfter));
  // 直接喂畸形 extract 时两面既有差异保留（桥跳过非对象行不标记；引擎标记 rows_truncated）——显式断言防静默改动。
  const malformedExtract = { ok: true, rows: [null, { a: "b" }], count: 2, capped: false, max_items: 20, blank_rows: 0 };
  const engineExtract = sourceProjectPostExtractEngine(malformedExtract, 20);
  const bridgeExtract = sourceProjectPostExtractBridge(malformedExtract)!;
  check("投影 after 畸形输入差异显式保留（engine rows_truncated / bridge 跳过非对象行）",
    engineExtract["rows_truncated"] === true && (engineExtract["rows"] as unknown[]).length === 1
    && bridgeExtract["rows_truncated"] === undefined && (bridgeExtract["rows"] as unknown[]).length === 1
    && (bridgeExtract["count"] as number) === 2);
}

if (problems.length > 0) {
  console.error(`verify-session-protocol: ${problems.length} 个问题`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(`verify-session-protocol: OK（${SESSION_PROTOCOL_VECTORS.length} 条共享向量 / 生成物对账 / 54 参 schema / 统一错误对象+两面字节+渲染 / wait_for 540s×看门狗 / extract 500×20 行分页 / observe.max×faceDefaults / snapshot 缺省截图 / act 缺值 needs_value×记账 / tab 本地拒 / drive_command 界与 answer 作用域 / open{goal}×idle 0..24h / 未知键 1c 逐 op 灰度（reject/ignore/deferred，allowed 面事实） / 无浏览器坏请求 / act 1a 副作用时序+fail-closed 等价枚举 / act 缺值桥本地拒 / CLI 启动选项 / 投影规格化 handoff+after 源↔生成物行为）`);
