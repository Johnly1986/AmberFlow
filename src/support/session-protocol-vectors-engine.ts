/**
 * 会话协议共享向量 · 引擎面基础 op 族（observe/open/goto/close 等 1a 基线）。
 * 由 `session-protocol-vectors.ts` 汇总导出 `SESSION_PROTOCOL_VECTORS`；本文件只承载向量数据。
 */
import { SESSION_ENGINE_REQUEST_TYPES } from "./session-contract.ts";
import type { ProtocolVector } from "./session-protocol-interpreter-model.ts";
const engineTypes = [...SESSION_ENGINE_REQUEST_TYPES];
export const SESSION_PROTOCOL_VECTORS_ENGINE: readonly ProtocolVector[] = [
  /* ---------------------------------------------------------------- 引擎面 */
  {
    id: "engine.observe.defaults",
    face: "engine",
    input: { type: "observe" },
    expect: {
      ok: true,
      value: {
        kind: "request",
        op: "observe",
        fields: { max: 120, includeHidden: false, includeFrames: true, includeStructure: false },
      },
    },
  },
  {
    id: "engine.observe.valid",
    face: "engine",
    input: { type: "observe", max: 60, selector: "#main", includeHidden: true, includeFrames: false, includeStructure: true },
    expect: {
      ok: true,
      value: {
        kind: "request",
        op: "observe",
        fields: { max: 60, selector: "#main", includeHidden: true, includeFrames: false, includeStructure: true },
      },
    },
  },
  {
    id: "engine.observe.selector-null",
    face: "engine",
    input: { type: "observe", selector: null },
    expect: {
      ok: true,
      value: {
        kind: "request",
        op: "observe",
        fields: { max: 120, includeHidden: false, includeFrames: true, includeStructure: false },
      },
    },
  },
  {
    id: "engine.observe.invalid-multi",
    face: "engine",
    input: { type: "observe", max: 999, selector: "", includeHidden: 1 },
    expect: {
      ok: false,
      error: {
        code: "config_error",
        reason: "ctx.observe: opts.max must be an integer 1..200 (got 999)；ctx.observe: opts.selector must be a non-empty CSS string (got \"\")；ctx.observe: opts.includeHidden must be a boolean (got 1)",
        field: "observe.max",
      },
    },
  },
  {
    id: "engine.open.valid",
    face: "engine",
    input: { type: "open", url: " https://example.com ", timeoutMs: "5000" },
    expect: {
      ok: true,
      value: { kind: "request", op: "open", fields: { url: " https://example.com ", timeoutMs: 5000 } },
    },
  },
  {
    id: "engine.open.timeout-clamp",
    face: "engine",
    input: { type: "open", url: "http://example.com", timeoutMs: 999_999 },
    expect: {
      ok: true,
      value: { kind: "request", op: "open", fields: { url: "http://example.com", timeoutMs: 120_000 } },
    },
  },
  {
    id: "engine.open.timeout-ignored",
    face: "engine",
    input: { type: "open", url: "http://example.com", timeoutMs: "not-a-number" },
    expect: {
      ok: true,
      value: { kind: "request", op: "open", fields: { url: "http://example.com" } },
    },
  },
  {
    id: "engine.goto.missing-url",
    face: "engine",
    input: { type: "goto" },
    expect: {
      ok: false,
      error: { code: "config_error", reason: "goto needs a non-empty url string", field: "goto.url" },
    },
  },
  {
    id: "engine.unknown-type",
    face: "engine",
    input: { type: "frobnicate" },
    expect: {
      ok: false,
      error: {
        code: "config_error",
        reason: "unknown request type \"frobnicate\"",
        field: "type",
        allowed: engineTypes,
      },
    },
  },
  {
    id: "engine.close",
    face: "engine",
    input: { type: "close" },
    expect: { ok: true, value: { kind: "request", op: "close", fields: {} } },
  },
];
