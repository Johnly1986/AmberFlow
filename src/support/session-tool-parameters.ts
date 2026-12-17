/**
 * amberflow_session 工具参数元数据（54 参，键集冻结）：唯一出处。
 *
 * 生成物 BRIDGE_SESSION_TOOL_PARAMETERS 由此逐字段投影；enum 与范围描述引用 session-contract.ts
 * 常量，不重复抄值。工具 schema 快照见 integrations/dsh-bridge/test/session-tool-parameters.snapshot.json。
 */
import {
  SESSION_ACT_OPS,
  SESSION_AMBIGUITY_MODES,
  SESSION_BRIDGE_OPS,
  SESSION_DRIVE_COMMANDS,
  SESSION_DRIVE_DRIVERS,
  SESSION_DRIVE_LIMITS,
  SESSION_IDLE,
  SESSION_READ_WHATS,
  SESSION_SCROLL_TARGETS,
  SESSION_TAB_ACTIONS,
  SESSION_TARGET_RESOLUTIONS,
  SESSION_WINDOW_MODES,
} from "./session-contract.ts";

export const SESSION_TOOL_PARAMETERS = {
  "op": {
    "type": "string",
    "required": true,
    "enum": SESSION_BRIDGE_OPS,
    "description": "open — Purpose: open the page\n  Usage: goal = engine drives; no goal = you step\n  Example: {\"op\":\"open\",\"url\":\"https://example.com/\",\"goal\":\"open menu\"}\n  {\"op\":\"open\",\"url\":\"https://example.com/\"}\ndrive — Purpose: engine reaches a state\n  Usage: one-line goal; final_signal optional (held = verified)\n  Example: {\"op\":\"drive\",\"session_id\":\"s-1\",\"goal\":\"open filter\"}\nexplore — Purpose: measure an unknown page; 0 actions, 0 model calls\n  Usage: goal optional (adds a suggested entry)\n  Example: {\"op\":\"explore\",\"session_id\":\"s-1\",\"goal\":\"find filter\"}\ndrive_command — Purpose: steer a stopped drive\n  Usage: cmd=resume|continue|redirect|finish|abort|answer\nread/extract — data anytime\nobserve/act/snapshot/tab/goto/signal/wait_for/close/list — fallback only: after handoff or decision source down.",
  },
  "session_id": {
    "type": "string",
    "description": "Session id returned by `open`; required for every op except `open` and `list`.",
  },
  "url": {
    "type": "string",
    "description": "open/goto: entry page (http(s) only; relative paths are rejected); redirect/finish may carry it too.",
  },
  "hosts": {
    "type": "array",
    "items": {
      "type": "string",
    },
    "description": "open: navigation envelope — every host the goal may touch (redirects, cross-site landings); default = the url host.",
  },
  "headful": {
    "type": "boolean",
    "description": "open: headed window — for sites that hide content from headless (login walls, limited views); auto-Xvfb without DISPLAY. Fixed at spawn: cannot be switched on a live session; close and reopen with headful:true to switch.",
  },
  "window": {
    "type": "string",
    "enum": SESSION_WINDOW_MODES,
    "description": "open: headed window size — maximized keeps browser chrome, fullscreen covers it; needs a visible window.",
  },
  "record": {
    "type": "boolean",
    "description": "open: record the action trajectory JSONL; close returns its path for `amber session export`; false disables.",
  },
  "act_op": {
    "type": "string",
    "enum": SESSION_ACT_OPS,
    "description": "act: action; set_range for sliders (out-of-range refused)",
  },
  "target": {
    "type": "string",
    "description": "act: target hint — 6-shape closed set (`#id` | `tag[attr=value]` | `tag[attr~substr]` | `tag~token` | role word | bare word), not CSS; drive_command resume: slot key for a string value (default = the needs_value key).",
  },
  "on_ambiguous": {
    "type": "string",
    "enum": SESSION_AMBIGUITY_MODES,
    "description": "act: fail (default, zero action) | act (first candidate)",
  },
  "rehydrate_rescan": {
    "type": "boolean",
    "description": "act: one 2s rescan when the first resolve misses",
  },
  "post": {
    "oneOf": [
      {
        "type": "boolean",
      },
      {
        "type": "object",
        "additionalProperties": true,
        "properties": {
          "read": {
            "type": "object",
            "additionalProperties": true,
            "properties": {
              "selector": {
                "type": "string",
                "required": true,
              },
              "what": {
                "type": "string",
                "enum": SESSION_READ_WHATS,
              },
              "attr": {
                "type": "string",
              },
            },
          },
          "extract": {
            "type": "object",
            "additionalProperties": true,
            "properties": {
              "rows": {
                "type": "string",
                "required": true,
              },
              "fields": {
                "type": "object",
                "additionalProperties": true,
              },
              "maxItems": {
                "type": "integer",
              },
              "offset": {
                "type": "integer",
              },
              "waitSettled": {
                "type": "boolean",
              },
            },
          },
        },
      },
    ],
    "description": "act: true = region text + candidate rows in after; or {read:{selector,what?,attr?}, extract:{rows,fields,maxItems?,offset?,waitSettled?}} to return post-act read/extract data in the same receipt (bounded: read value <=2000 chars, extract <=20 rows / <=12000 chars). A failed post read/extract stays visible under after.read.ok:false / after.extract.ok:false and never flips the action ok.",
  },
  "value": {
    "oneOf": [
      {
        "type": "string",
      },
      {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "value": {
            "type": "number",
            "required": true,
          },
        },
      },
      {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "percent": {
            "type": "number",
            "required": true,
          },
        },
      },
    ],
    "description": "act fill/select + drive_command resume value; set_range {value}|{percent}; never invented",
  },
  "to": {
    "type": "string",
    "enum": SESSION_SCROLL_TARGETS,
    "description": "act scroll: bottom|top|page; omit to/by = into view",
  },
  "by": {
    "type": "integer",
    "description": "act scroll: pixel delta (beats to); finite, non-zero",
  },
  "selector": {
    "type": "string",
    "description": "CSS for scroll / read / observe / extract (not a hint)",
  },
  "what": {
    "type": "string",
    "enum": SESSION_READ_WHATS,
    "description": "read: text | value | count | attr",
  },
  "attr": {
    "type": "string",
    "description": "read what=attr: attribute name.",
  },
  "rows": {
    "type": "string",
    "description": "extract: row CSS selector.",
  },
  "fields": {
    "type": "object",
    "additionalProperties": true,
    "description": "extract: {name: css | row text | @attr}; @ closed set",
  },
  "max_items": {
    "type": "integer",
    "description": "extract: rows per page; count is this page, not total",
  },
  "offset": {
    "type": "integer",
    "description": "extract: next page offset (0-based); advance by count",
  },
  "save": {
    "type": "boolean",
    "description": "extract: page through + save (cap 2000 rows / 4MB)",
  },
  "wait_settled": {
    "type": "boolean",
    "description": "extract: wait for stable row + blank counts (default on)",
  },
  "signal": {
    "type": "object",
    "additionalProperties": true,
    "description": "signal/`wait_for`: verifiable-signal object, same operator set as run done/when signals. Operators: `url_contains`, `css_exists`, `css_exists_text`, `css_visible_exists`, `css_text_contains`, `css_text_equals`, `css_value_equals`, `css_count_equals`, `css_count_min`, `all_of`, `any_of`, `not`, `manual`.",
  },
  "timeout_ms": {
    "type": "integer",
    "description": "wait_for only: poll window (ms); other ops = config_error",
  },
  "max": {
    "type": "integer",
    "description": "observe: max rows (ElementView cap).",
  },
  "include_hidden": {
    "type": "boolean",
    "description": "observe: include invisible elements.",
  },
  "include_structure": {
    "type": "boolean",
    "description": "observe: add structure_path evidence (never a hint)",
  },
  "format": {
    "type": "string",
    "enum": [
      "rows",
      "tree",
    ],
    "description": "observe: rows (default) | tree",
  },
  "screenshot": {
    "type": "boolean",
    "description": "snapshot: screenshot; act: failure only; image attached inline when available (no read_image needed), else path only",
  },
  "tab_action": {
    "type": "string",
    "enum": SESSION_TAB_ACTIONS,
    "description": "tab: list (no switch) | switch (the one match)",
  },
  "match": {
    "type": "object",
    "additionalProperties": true,
    "description": "tab switch: {index|urlContains|titleContains}, AND, 1 hit",
  },
  "goal": {
    "type": "string",
    "description": "open: with it, open + drive at once. drive: one-line goal (omit = reuse the segment, else handoff_open / drive_terminal). explore: optional (adds a suggested entry). drive_command resume: refine the question in place — a sharper goal on the same open handoff (decision history kept; unlike redirect, nothing is reset).",
  },
  "final_signal": {
    "type": "object",
    "additionalProperties": true,
    "description": "drive: optional completion signal (run done language); it must hold only after the action — already true at start = 0 steps, no click.",
  },
  "intent": {
    "type": "object",
    "additionalProperties": true,
    "description": "drive: declared intent constraints; the engine reports enforced/violated/undecidable, never relaxes.",
  },
  "row_facts": {
    "type": "object",
    "additionalProperties": true,
    "description": "drive: L1 candidate facts {row?, fields:[{key, pick}]}, pick in time|currency|number|keyword|regex; omit = none.",
  },
  "policy": {
    "type": "object",
    "additionalProperties": true,
    "description": "drive: caller policy, tighten only; completion.attest opens the endpoint consult; no self-granted waiver.",
  },
  "max_steps": {
    "type": "integer",
    "description": `drive: step budget ${SESSION_DRIVE_LIMITS.maxStepsMin}..${SESSION_DRIVE_LIMITS.maxStepsMax} (default 32); a budget stop is not terminal — continue with drive_command{cmd:"continue"}, not a new session.`,
  },
  "conf_floor": {
    "type": "number",
    "description": `drive: confidence floor [${SESSION_DRIVE_LIMITS.confFloorMin},${SESSION_DRIVE_LIMITS.confFloorMax}] (default: engine/provider floor).`,
  },
  "expect_url": {
    "type": "string",
    "description": "drive: expected URL substring; stops with off_task_page when the current URL lacks it (no model call).",
  },
  "expect_arrival": {
    "type": "string",
    "description": "drive: declarative arrival (host+path only, e.g. \"/maps\"); a hit stops with low_confidence + abstain_reason:\"arrival-suspected\" (no model call) — arrival is not completion: declare final_signal to finish.",
  },
  "driver": {
    "type": "string",
    "enum": SESSION_DRIVE_DRIVERS,
    "description": "drive: model (default, one vote per step) | agent (waits for resume{hint} per step, 0 model calls).",
  },
  "slots": {
    "type": "object",
    "additionalProperties": true,
    "description": "drive: slot values {name: \"value\"}; from the caller only, never invented.",
  },
  "cmd": {
    "type": "string",
    "enum": SESSION_DRIVE_COMMANDS,
    "description": "drive_command: resume | continue (add budget, same segment) | redirect (new goal/url) | finish (signal check) | abort | answer (approve|reject a consult).",
  },
  "extend_steps": {
    "type": "integer",
    "description": "drive_command continue: steps to add 1..200 (default 32, ceiling 400); rejected, not clamped.",
  },
  "hint": {
    "type": "string",
    "description": "drive_command resume: a sharper target (unique hit = deterministic, no model call).",
  },
  "consult_id": {
    "type": "string",
    "description": "drive_command answer: id from the consult block.",
  },
  "answer": {
    "type": "string",
    "enum": [
      "approve",
      "reject",
    ],
    "description": "drive_command answer: approve | reject (only with cmd=answer).",
  },
  "reason": {
    "type": "string",
    "description": "drive_command answer: optional reason.",
  },
  "skip": {
    "type": "boolean",
    "description": "drive_command resume: skip the last picked target, continue without a replacement.",
  },
  "note": {
    "type": "string",
    "description": "drive_command: short note recorded with the instruction (e.g. why finishing).",
  },
  "idle_timeout_ms": {
    "type": "integer",
    "description": `open only: idle TTL in ms; omit = deployment default, 0 = unlimited, integer 0..${SESSION_IDLE.engineCliMaxMs} (24h); invalid or other ops = config_error.`,
  },
  "target_resolution": {
    "type": "string",
    "enum": SESSION_TARGET_RESOLUTIONS,
    "description": "open: declared (default — a pool miss still resolves the same hint shapes in the DOM, which makes class-only controls addressable) | off",
  },
} as const;

export const SESSION_TOOL_PARAMETER_KEYS = Object.keys(SESSION_TOOL_PARAMETERS) as readonly string[];
