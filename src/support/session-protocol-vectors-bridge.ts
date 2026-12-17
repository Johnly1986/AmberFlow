/**
 * 会话协议共享向量 · 桥面基础 op 族（observe/open/goto/close/list 等 1a 基线）。
 * 由 `session-protocol-vectors.ts` 汇总导出 `SESSION_PROTOCOL_VECTORS`；本文件只承载向量数据。
 */
import { SESSION_BRIDGE_OPS } from "./session-contract.ts";
import type { ProtocolVector } from "./session-protocol-interpreter-model.ts";
const bridgeOps = [...SESSION_BRIDGE_OPS];
export const SESSION_PROTOCOL_VECTORS_BRIDGE: readonly ProtocolVector[] = [
  /* ---------------------------------------------------------------- 桥面 */
  {
    id: "bridge.observe.defaults",
    face: "bridge",
    input: { op: "observe", session_id: "s1" },
    expect: {
      ok: true,
      value: {
        kind: "forward",
        op: "observe",
        fields: { format: "rows", max: 60 },
        wire: { type: "observe", max: 60 },
      },
    },
  },
  {
    id: "bridge.observe.valid",
    face: "bridge",
    input: { op: "observe", session_id: "s1", max: 200, selector: "#a", include_hidden: true, include_structure: false, format: "tree" },
    expect: {
      ok: true,
      value: {
        kind: "forward",
        op: "observe",
        fields: { format: "tree", max: 200, selector: "#a", includeHidden: true, includeStructure: false },
        wire: { type: "observe", max: 200, selector: "#a", includeHidden: true, includeStructure: false },
      },
    },
  },
  {
    id: "bridge.observe.format-null",
    face: "bridge",
    input: { op: "observe", session_id: "s1", format: null },
    expect: {
      ok: true,
      value: { kind: "forward", op: "observe", fields: { format: "rows", max: 60 }, wire: { type: "observe", max: 60 } },
    },
  },
  {
    id: "bridge.observe.format-invalid",
    face: "bridge",
    input: { op: "observe", session_id: "s1", format: "x" },
    expect: {
      ok: false,
      error: {
        code: "config_error",
        reason: "observe format must be one of rows | tree (got \"x\")",
        field: "observe.format",
        allowed: ["rows", "tree"],
      },
    },
  },
  {
    id: "bridge.open.defaults",
    face: "bridge",
    input: { op: "open", url: "http://example.com/p" },
    expect: {
      ok: true,
      value: {
        kind: "open",
        op: "open",
        fields: {},
        request: { type: "open", url: "http://example.com/p" },
        start: { headful: false, headed: false },
        record: true,
      },
    },
  },
  {
    id: "bridge.open.start",
    face: "bridge",
    input: {
      op: "open",
      url: " http://example.com/p ",
      headful: true,
      window: "maximized",
      hosts: [" example.com ", "example.org"],
      idle_timeout_ms: 0,
      target_resolution: "declared",
      record: false,
    },
    expect: {
      ok: true,
      value: {
        kind: "open",
        op: "open",
        fields: {},
        request: { type: "open", url: "http://example.com/p" },
        start: {
          headful: true,
          headed: true,
          window: "maximized",
          hosts: ["example.com", "example.org"],
          targetResolution: "declared",
          idleTimeoutMs: 0,
        },
        record: false,
      },
    },
  },
  {
    id: "bridge.open.missing-url",
    face: "bridge",
    input: { op: "open" },
    expect: { ok: false, error: { code: "config_error", reason: "open needs a non-empty url string", field: "open.url" } },
  },
  {
    id: "bridge.open.relative-url",
    face: "bridge",
    input: { op: "open", url: "/relative" },
    expect: {
      ok: false,
      error: {
        code: "config_error",
        reason: "open needs an http(s) url (relative checkout paths are not allowed through the bridge)",
        field: "open.url",
      },
    },
  },
  {
    id: "bridge.open.invalid-url",
    face: "bridge",
    input: { op: "open", url: "http://[bad" },
    expect: {
      ok: false,
      error: {
        code: "config_error",
        reason: "open url \"http://[bad\" is not a valid URL",
        field: "open.url",
      },
    },
  },
  {
    id: "bridge.open.goal-invalid",
    face: "bridge",
    input: { op: "open", url: "http://example.com", goal: "" },
    expect: {
      ok: false,
      error: {
        code: "config_error",
        reason: "open.goal must be a non-empty string when present",
        field: "open.goal",
      },
    },
  },
  {
    id: "bridge.open.idle-valid-mid",
    face: "bridge",
    input: {
      "op": "open",
      "url": "http://example.com",
      "idle_timeout_ms": 500
    },
    expect: {
      "ok": true,
      "value": {
        "kind": "open",
        "op": "open",
        "fields": {},
        "request": {
          "type": "open",
          "url": "http://example.com"
        },
        "start": {
          "headful": false,
          "headed": false,
          "idleTimeoutMs": 500
        },
        "record": true
      }
    },
  },
  {
    id: "bridge.open.hosts-invalid",
    face: "bridge",
    input: { op: "open", url: "http://example.com", hosts: ["ok", ""] },
    expect: {
      ok: false,
      error: { code: "config_error", reason: "hosts must be a list of non-empty host strings", field: "open.hosts" },
    },
  },
  {
    id: "bridge.open.window-invalid",
    face: "bridge",
    input: { op: "open", url: "http://example.com", window: "bogus" },
    expect: {
      ok: false,
      error: {
        code: "config_error",
        reason: "window must be one of maximized | fullscreen (got \"bogus\")",
        field: "open.window",
        allowed: ["maximized", "fullscreen"],
      },
    },
  },
  {
    id: "bridge.open.window-headless",
    face: "bridge",
    input: { op: "open", url: "http://example.com", window: "maximized" },
    expect: {
      ok: false,
      error: {
        code: "config_error",
        reason: "window only applies to a headed session: pass headful:true (or enable Config.headful on this deployment)",
        field: "open.window",
        details: { hint: "without a visible window window would be a silent no-op, so it is rejected instead." },
      },
    },
  },
  {
    id: "bridge.open.window-headless-deployment",
    face: "bridge",
    input: { op: "open", url: "http://example.com", window: "maximized" },
    context: { deploymentHeadful: true },
    expect: {
      ok: true,
      value: {
        kind: "open",
        op: "open",
        fields: {},
        request: { type: "open", url: "http://example.com" },
        start: { headful: false, headed: true, window: "maximized" },
        record: true,
      },
    },
  },
  {
    id: "bridge.open.target-invalid",
    face: "bridge",
    input: { op: "open", url: "http://example.com", target_resolution: "bogus" },
    expect: {
      ok: false,
      error: {
        code: "config_error",
        reason: "target_resolution must be one of off | declared (got \"bogus\")",
        field: "open.target_resolution",
        allowed: ["off", "declared"],
      },
    },
  },
  {
    id: "bridge.open.idle-not-open-only",
    face: "bridge",
    input: { op: "goto", url: "http://example.com", idle_timeout_ms: 500 },
    expect: {
      ok: false,
      error: {
        code: "config_error",
        reason: "idle_timeout_ms is open-only; op \"goto\" does not accept it",
        field: "idle_timeout_ms",
      },
    },
  },
  {
    id: "bridge.goto.valid",
    face: "bridge",
    input: { op: "goto", session_id: "s1", url: " http://example.com " },
    expect: {
      ok: true,
      value: {
        kind: "forward",
        op: "goto",
        fields: { url: "http://example.com" },
        wire: { type: "goto", url: "http://example.com" },
      },
    },
  },
  {
    id: "bridge.goto.missing-url",
    face: "bridge",
    input: { op: "goto", session_id: "s1" },
    expect: {
      ok: false,
      error: { code: "config_error", reason: "goto needs a non-empty url string", field: "goto.url" },
    },
  },
  {
    id: "bridge.open.timeout-rejected",
    face: "bridge",
    input: { op: "open", url: "http://example.com", timeout_ms: 10 },
    expect: {
      ok: false,
      error: {
        code: "config_error",
        reason: "timeout_ms is only accepted by wait_for (poll window); op \"open\" waits for a result or a real engine failure",
        field: "timeout_ms",
        details: { removed_param: "timeout_ms" },
      },
    },
  },
  {
    id: "bridge.missing-session-id",
    face: "bridge",
    input: { op: "goto", url: "http://example.com" },
    expect: {
      ok: false,
      error: {
        code: "config_error",
        reason: "op 'goto' needs session_id (open returns one)",
        field: "session_id",
      },
    },
  },
  {
    id: "bridge.timeout-only-wait-for",
    face: "bridge",
    input: { op: "observe", session_id: "s1", timeout_ms: 10 },
    expect: {
      ok: false,
      error: {
        code: "config_error",
        reason: "timeout_ms is only accepted by wait_for (poll window); op \"observe\" waits for a result or a real engine failure",
        field: "timeout_ms",
        details: { removed_param: "timeout_ms" },
      },
    },
  },
  {
    id: "bridge.unknown-op",
    face: "bridge",
    input: { op: "frobnicate" },
    expect: {
      ok: false,
      error: {
        code: "config_error",
        reason: `op must be one of ${bridgeOps.join(" | ")} (got "frobnicate")`,
        field: "op",
        allowed: bridgeOps,
      },
    },
  },
  {
    id: "bridge.close",
    face: "bridge",
    input: { op: "close", session_id: "s1" },
    expect: { ok: true, value: { kind: "forward", op: "close", fields: {}, wire: { type: "close" } } },
  },
  {
    id: "bridge.list",
    face: "bridge",
    input: { op: "list" },
    expect: { ok: true, value: { kind: "list", op: "list", fields: {} } },
  },
];
