/** 会话协议共享向量 · CLI 启动选项（open/amber session 旗标）族。 */
import type { ProtocolVector } from "./session-protocol-interpreter-model.ts";
export const SESSION_PROTOCOL_VECTORS_CLI: readonly ProtocolVector[] = [
  /* ---------------------------------------------------------------- CLI 启动选项 */
  {
    id: "cli.start.defaults",
    face: "cli",
    input: { headful: false },
    expect: { ok: true, value: { headful: false, headed: false } },
  },
  {
    id: "cli.start.valid",
    face: "cli",
    input: { headful: true, idleTimeoutMs: "5000", hosts: ["example.com"], targetResolution: "off", window: "fullscreen" },
    expect: {
      ok: true,
      value: {
        headful: true,
        headed: true,
        window: "fullscreen",
        hosts: ["example.com"],
        targetResolution: "off",
        idleTimeoutMs: 5000,
      },
    },
  },
  {
    id: "cli.idle-invalid",
    face: "cli",
    input: { headful: false, idleTimeoutMs: "abc" },
    expect: {
      ok: false,
      error: {
        code: "config_error",
        reason: "--idle-timeout-ms 需要 0..86400000 的整数（拿到 \"abc\"）",
        field: "open.idle_timeout_ms",
        details: { next: ["amber session --help"] },
      },
    },
  },
  {
    id: "cli.idle-valid-zero",
    face: "cli",
    input: { headful: false, idleTimeoutMs: "0" },
    expect: { ok: true, value: { headful: false, headed: false, idleTimeoutMs: 0 } },
  },
  {
    id: "cli.target-invalid",
    face: "cli",
    input: { headful: false, targetResolution: "bogus" },
    expect: {
      ok: false,
      error: {
        code: "config_error",
        reason: "--target-resolution 需要 off 或 declared（拿到 \"bogus\"）",
        field: "open.target_resolution",
        allowed: ["off", "declared"],
        details: {
          hint: "缺省 declared：class-only 控件（无 id/data-test/aria-label）要靠它在池落空后按 DOM 结构解析才可寻址；off = 关掉这层兜底（池内解析逐字节不变）。",
          next: ["amber session --help"],
        },
      },
    },
  },
  {
    id: "cli.window-invalid",
    face: "cli",
    input: { headful: true, window: "bogus" },
    expect: {
      ok: false,
      error: {
        code: "config_error",
        reason: "--window 只接受 maximized 或 fullscreen（拿到 \"bogus\"）",
        field: "open.window",
        allowed: ["maximized", "fullscreen"],
        details: { next: ["amber session --url <页面> --headful --window maximized"] },
      },
    },
  },
  {
    id: "cli.window-headless",
    face: "cli",
    input: { headful: false, window: "maximized" },
    expect: {
      ok: false,
      error: {
        code: "config_error",
        reason: "--window 只在有头模式生效：与 --headful 一起用（或配置层 AMBERFLOW_HEADFUL=1）",
        field: "open.window",
        details: { next: ["amber session --url <页面> --headful --window maximized"] },
      },
    },
  },

];
