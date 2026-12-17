/**
 * 会话协议的 **act** 规格（L0 数据；结构与解释器在 session-protocol-interpreter.ts）。
 *
 * 按 op 族与 drive 族分模块承载（act / drive 独立，降低单文件规模）；面绑定：桥只做协议层
 * 类型检查，深校验（extract.fields）由引擎 adapter 的委托校验器执行。
 */
import {
  SESSION_ACT_OPS,
  SESSION_AMBIGUITY_MODES,
  SESSION_READ_WHATS,
  SESSION_SCROLL_TARGETS,
} from "./session-contract.ts";
import type { ProtocolOpSpec, ProtocolRule } from "./session-protocol-interpreter-model.ts";

/** act / drive 族共享字段的 reason 模板（引擎规范字段路径；两面同用一份常量，保证 byte 相同）。 */
const ACT_OP_REASON = "act.op must be one of {allowed} (got {got})";
const ACT_TARGET_REASON = "act op '{actOp}' needs a non-empty target (hint string)";
const ACT_ON_AMBIGUOUS_REASON = "act.onAmbiguous must be one of {allowed} (got {got})";
const ACT_REHYDRATE_REASON = "act.rehydrateRescan must be true when present (got {got})";
const ACT_POST_TYPE_REASON = "act.post must be a boolean or an object {read?, extract?} (got {got})";

const whenOpScroll = { field: "op", equals: "scroll" } as const;
const whenOpNotScroll = { field: "op", equals: "scroll", negate: true } as const;


const actPostReadRules: readonly ProtocolRule[] = [
  {
    field: "selector",
    kind: "string",
    required: true,
    nonEmpty: true,
    reason: "act.post.read needs a non-empty selector string",
  },
  {
    field: "what",
    kind: "enum",
    values: SESSION_READ_WHATS,
    reason: "act.post.read.what must be one of {allowed} (got {got})",
  },
  {
    field: "attr",
    kind: "string",
    required: true,
    nonEmpty: true,
    when: { field: "what", equals: "attr" },
    reason: "act.post.read.what='attr' needs a non-empty attr string",
  },
  {
    field: "attr",
    kind: "string",
    nonEmpty: true,
    when: { field: "what", equals: "attr", negate: true },
    reason: "act.post.read.attr must be a non-empty string when present (got {got})",
  },
];

const actPostExtractRules: readonly ProtocolRule[] = [
  {
    field: "rows",
    kind: "string",
    required: true,
    nonEmpty: true,
    reason: "act.post.extract needs a non-empty rows CSS selector string",
  },
  {
    field: "fields",
    kind: "object",
    required: true,
    minKeys: 1,
    reason: "act.post.extract needs a non-empty fields object {name: css | \".\" | \"@attr\" | \"@self\"}",
  },
  { field: "fields", kind: "delegate", delegate: "extract.fields", validateOnly: true },
  {
    field: "maxItems",
    kind: "integer",
    min: 1,
    max: 500,
    reason: "act.post.extract.maxItems must be an integer in [1, 500] (got {got})",
  },
  {
    field: "offset",
    kind: "integer",
    min: 0,
    max: 10_000,
    reason: "act.post.extract.offset must be an integer in [0, 10000] (got {got})",
  },
  {
    field: "waitSettled",
    kind: "boolean",
    reason: "act.post.extract.waitSettled must be a boolean (got {got})",
  },
];

const actPostRule: ProtocolRule = {
  field: "post",
  kind: "booleanOrObject",
  reason: ACT_POST_TYPE_REASON,
  closedKeys: ["read", "extract"],
  unknownKeyFirst: true,
  unknownKeysReason: "act.post has unknown key {unknownKeys} (allowed: read | extract)",
  nestedFields: [
    {
      field: "read",
      kind: "object",
      reason: "act.post.read must be an object {selector, what?, attr?} (got {got})",
      closedKeys: ["selector", "what", "attr"],
      unknownKeyFirst: true,
      unknownKeysReason: "act.post.read has unknown key {unknownKeys} (allowed: selector | what | attr)",
      nestedFields: actPostReadRules,
    },
    {
      field: "extract",
      kind: "object",
      reason: "act.post.extract must be an object {rows, fields, maxItems?, offset?, waitSettled?} (got {got})",
      closedKeys: ["rows", "fields", "maxItems", "offset", "waitSettled"],
      unknownKeyFirst: true,
      unknownKeysReason: "act.post.extract has unknown key {unknownKeys} (allowed: rows | fields | maxItems | offset | waitSettled)",
      nestedFields: actPostExtractRules,
    },
  ],
  atLeastOne: { fields: ["read", "extract"], reason: "act.post object needs at least one of read | extract" },
};

const engineActScrollRules: readonly ProtocolRule[] = [
  {
    field: "to",
    kind: "enum",
    values: SESSION_SCROLL_TARGETS,
    when: whenOpScroll,
    reason: "scroll.to must be one of {allowed} (got {got})",
  },
  {
    field: "by",
    kind: "clampInt",
    coerceNumberString: true,
    min: -1_000_000,
    max: 1_000_000,
    when: whenOpScroll,
  },
  {
    field: "rows",
    kind: "string",
    nonEmpty: true,
    when: whenOpScroll,
    reason: "scroll.rows must be a non-empty CSS selector string when present",
  },
  {
    field: "rows",
    kind: "rejectWhen",
    when: whenOpScroll,
    condition: { all: [{ field: "rows", present: true }, { raw: "target", nonEmpty: true }] },
    reason: "scroll takes either target (hint) or rows (CSS selector), not both",
  },
  {
    field: "rows",
    kind: "rejectWhen",
    when: whenOpScroll,
    condition: {
      all: [
        { field: "rows", present: true },
        { field: "to", present: false },
        { field: "by", present: false },
      ],
    },
    reason: "scroll.rows needs to (bottom|top|page) or by (pixels)",
  },
  {
    field: "selector",
    kind: "string",
    nonEmpty: true,
    nullAsAbsent: true,
    validateOnly: true,
    when: whenOpScroll,
    reason: "act scroll.selector must be a non-empty CSS selector string when present (got {got})",
  },
  {
    field: "selector",
    kind: "rejectWhen",
    when: whenOpScroll,
    condition: {
      all: [
        { raw: "selector", nonNull: true },
        { raw: "rows", present: true },
        { rawA: "rows", rawB: "selector", trimmedNotEqual: true },
      ],
    },
    reason: "act scroll takes one container, not two spellings of it: rows={rows} vs selector={selector} — rows and selector are the same container path (nearest scrollable ancestor of the matched elements), so give only one",
    reasonFields: {
      rows: { key: "rows", from: "raw", json: true },
      selector: { key: "selector", from: "raw", json: true, trim: true },
    },
  },
  {
    field: "selector",
    kind: "rejectWhen",
    when: whenOpScroll,
    condition: { all: [{ raw: "selector", nonNull: true }, { raw: "target", nonEmpty: true }] },
    reason: "act scroll takes either target (hint) or selector/rows (CSS container), not both (got target={target}, selector={selector}) — a hint names an element, selector names the container to scroll",
    reasonFields: {
      target: { key: "target", from: "raw", json: true },
      selector: { key: "selector", from: "raw", json: true, trim: true },
    },
  },
  {
    field: "selector",
    kind: "rejectWhen",
    when: whenOpScroll,
    condition: {
      all: [
        { raw: "selector", nonNull: true },
        { raw: "by", present: true },
        { field: "by", present: false },
      ],
    },
    reason: "act scroll.by must be a finite integer number of pixels (got {by})",
    reasonFields: { by: { key: "by", from: "raw", json: true } },
  },
  {
    field: "selector",
    kind: "rejectWhen",
    when: whenOpScroll,
    condition: {
      all: [
        { raw: "selector", nonNull: true },
        { field: "to", present: false },
        { field: "by", present: false },
      ],
    },
    reason: "act scroll with selector needs to (bottom|top|page) or by (pixels): selector names the scroll container, it is not a scroll-into-view target — e.g. `act scroll selector=\"div[role=main]\" by=-400` (rows is the same field; omit selector to scroll the document)",
  },
];

export const engineActSpec: ProtocolOpSpec = {
  kind: "request", fieldPrefix: "act", unknown: "deferred",
  rules: [
    actPostRule,
    {
      field: "op",
      kind: "enum",
      values: SESSION_ACT_OPS,
      required: true,
      reason: ACT_OP_REASON,
    },
    {
      field: "onAmbiguous",
      kind: "enum",
      values: SESSION_AMBIGUITY_MODES,
      reason: ACT_ON_AMBIGUOUS_REASON,
    },
    {
      field: "rehydrateRescan",
      kind: "trueOnly",
      reason: ACT_REHYDRATE_REASON,
    },
    ...engineActScrollRules,
    {
      field: "target",
      kind: "string",
      required: true,
      nonEmpty: true,
      when: whenOpNotScroll,
      reason: ACT_TARGET_REASON,
      reasonFields: { actOp: { key: "op", from: "fields" } },
    },
  ],
};

const bridgeActTargetGuard: ProtocolRule = {
  field: "target",
  kind: "string",
  required: true,
  nonEmpty: true,
  validateOnly: true,
  when: whenOpNotScroll,
  reason: ACT_TARGET_REASON,
  reasonFields: { actOp: { key: "op", from: "fields" } },
};

const bridgeActSelectorGuard: ProtocolRule = {
  field: "selector",
  kind: "rejectIfPresent",
  details: { allowed_act_ops_with_selector: ["scroll"] },
  when: whenOpNotScroll,
  reason: "act op '{actOp}' does not take selector: selector is the CSS query surface, not a target hint — "
    + "use target (\"#id\" / \"tag[attr~substr]\" / role word / bare token) for {actOp}; "
    + "selector is only meaningful with act_op:\"scroll\" (the container to scroll)",
  reasonFields: { actOp: { key: "op", from: "fields" } },
};

export const bridgeActSpec: ProtocolOpSpec = {
  kind: "forward", fieldPrefix: "act", unknown: "deferred",
  wireOrder: ["op", "target", "onAmbiguous", "value", "to", "by", "selector", "screenshot", "rehydrateRescan", "post"],
  rules: [
    {
      field: "op",
      raw: "act_op",
      kind: "enum",
      values: SESSION_ACT_OPS,
      required: true,
      reason: ACT_OP_REASON,
      wire: true,
    },
    bridgeActTargetGuard,
    // 本地早拒：fill/select 缺 value → needs_value（含 details.needs_value op/target/executed）；
    // set_range 缺 value → config_error + details.allowed_value_shapes。顺序保留旧桥
    // act_op → target → value → selector；两类都与引擎运行时错误字段逐字节一致，桥不发请求。
    {
      field: "value",
      kind: "requiredValue",
      when: { field: "op", in: ["fill", "select"] },
      requiredCode: "needs_value",
      validateOnly: true,
      reason: "act op '{actOp}' needs a value",
      reasonFields: { actOp: { key: "op", from: "fields" } },
    },
    {
      field: "value",
      kind: "requiredValue",
      when: { field: "op", equals: "set_range" },
      validateOnly: true,
      reason: "act op 'set_range' needs a value: { value: <number> } or { percent: <0..100> }",
      details: { allowed_value_shapes: ["{ value: <finite number> }", "{ percent: <number 0..100> }"] },
    },
    bridgeActSelectorGuard,
    {
      field: "onAmbiguous",
      raw: "on_ambiguous",
      kind: "enum",
      values: SESSION_AMBIGUITY_MODES,
      reason: ACT_ON_AMBIGUOUS_REASON,
      wire: "when-present",
    },
    {
      field: "rehydrateRescan",
      raw: "rehydrate_rescan",
      kind: "trueOnly",
      reason: ACT_REHYDRATE_REASON,
      wire: "when-present",
    },
    {
      field: "post",
      kind: "booleanOrObject",
      reason: ACT_POST_TYPE_REASON,
      wire: "when-present",
    },
    // 输出/稀疏 wire 规则（校验已在上面按旧顺序完成）。
    { field: "target", kind: "pass", nullAsAbsent: true, default: "", wire: true },
    { field: "value", kind: "pass", wire: "when-present" },
    { field: "to", kind: "pass", wire: "when-present" },
    { field: "by", kind: "pass", wire: "when-present" },
    { field: "selector", kind: "pass", wire: "when-present" },
    { field: "screenshot", kind: "booleanLoose", default: false, wire: "when-true" },
  ],
};
