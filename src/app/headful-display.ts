/**
 * 应用层的有头显示兜底：请求 headful 但环境没有 `DISPLAY` 时，起一块 **Xvfb 虚拟屏**，
 * 让浏览器像有头一样跑（站点看到的仍是 headful 能力，只是画面没有物理输出）。
 *
 * 为什么在应用层：浏览器启动器（`browser-env`）保持"只认环境给它的显示"这一条语义不变；
 * 缺屏的补齐是**消费者的运行策略**（session / app run），由它们决定要不要为本次运行起屏。
 * 现有行为逐字节不变的三条：headless 不调用本模块；`DISPLAY` 已存在时直接返回 null；
 * 环境里找不到 `Xvfb` 时返回 null（浏览器仍按今天的结构化启动错误失败）。
 *
 * 并发语义：同一进程内多会话**共用一座屏**（模块级引用计数），最后一个持有者关闭时才真正
 * 回收——否则先关的会话会把后来者的显示一起带走。Xvfb 生命周期 = 本次会话/运行的持有期。
 * 安全边界：未加 `-auth`（也无 `-ac`），多租户宿主的其它本地用户可连 `:N`；单租户容器可接受。
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** 屏幕兜底的句柄：`close()` 幂等；进程退出时也兜底回收，避免孤儿 Xvfb。 */
export interface HeadfulDisplayHandle {
  kind: "xvfb";
  /** `:N` 形态，写进 `process.env.DISPLAY` 供浏览器继承。 */
  display: string;
  /** 本屏的 Xvfb 进程号（同一进程内复用时不重复起进程）。 */
  pid: number;
  close(): Promise<void>;
}

/** 起屏超时：Xvfb 正常在百毫秒内就绪；超时按"这次尝试失败"，换号重试。 */
const DISPLAY_READY_TIMEOUT_MS = 5_000;
const DISPLAY_RANGE_START = 90;
const DISPLAY_RANGE_END = 110;
const START_ATTEMPTS = 3;

/** 一次 DISPLAY 写入：记下「哪个 env 对象」与写入前的值（undefined = 原本没有该键）。 */
interface DisplayWrite {
  env: NodeJS.ProcessEnv;
  previous: string | undefined;
}

interface StartedDisplay {
  display: string;
  child: ChildProcess;
  /** 本座屏写过的 env 对象（含进程环境与调用方自定义 env），最后持有者按记录逐个还原。 */
  writes: DisplayWrite[];
  stop(): Promise<void>;
}

/** 同一进程内共用的那块屏：`refs` 归零才真回收。 */
let shared: { started: StartedDisplay; refs: number } | null = null;
/** 最近一次"尝试过但失败"的原因；null = 没尝试（headless / 已有 DISPLAY / 没有 Xvfb）。 */
let lastProblem: string | null = null;

/** 供调用方在 `startHeadfulDisplay` 返回 null 后解释"为什么没补上屏"。 */
export function lastXvfbProblem(): string | null {
  return lastProblem;
}

/** `Xvfb` 可执行文件：`AMBERFLOW_XVFB_BIN` 显式覆盖，否则扫 PATH（缺省不动任何环境）。 */
function xvfbBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = (env.AMBERFLOW_XVFB_BIN ?? "").trim();
  if (explicit !== "") return fs.existsSync(explicit) ? explicit : null;
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (dir.trim() === "") continue;
    const candidate = path.join(dir, process.platform === "win32" ? "Xvfb.exe" : "Xvfb");
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** 读 `/tmp/.X<n>-lock` 里登记的服务器 PID；读不到 = null。 */
function lockPid(n: number): number | null {
  try {
    const pid = Number.parseInt(fs.readFileSync(`/tmp/.X${String(n)}-lock`, "utf-8").trim(), 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * 显示号占用判定：以 lock 里的 PID 是否存活为准（socket 残壳可能是上次 SIGKILL 留下的）。
 * 确认是残壳就顺手清掉，避免编号随着异常退出被永久占满；EPERM 视作存活（别的用户在用）。
 */
function displayInUse(n: number): boolean {
  const lock = `/tmp/.X${String(n)}-lock`;
  if (fs.existsSync(lock)) {
    const pid = lockPid(n);
    if (pid !== null) {
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch (e) {
        alive = (e as NodeJS.ErrnoException).code === "EPERM";
      }
      if (alive) return true;
    }
    try { fs.rmSync(lock, { force: true }); } catch { /* 清不掉就跳过这个编号 */ }
    try { fs.rmSync(`/tmp/.X11-unix/X${String(n)}`, { force: true }); } catch { /* 同上 */ }
    return false;
  }
  return fs.existsSync(`/tmp/.X11-unix/X${String(n)}`);
}

function pickDisplay(): number | null {
  for (let n = DISPLAY_RANGE_START; n <= DISPLAY_RANGE_END; n += 1) {
    if (!displayInUse(n)) return n;
  }
  return null;
}

function killQuietly(child: ChildProcess): void {
  try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
}

/* 进程退出兜底：**一个**监听回收所有活着的 Xvfb，避免每个句柄各挂一个 listener。 */
const live = new Set<ChildProcess>();
let exitHookInstalled = false;
function ensureExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => { for (const child of live) killQuietly(child); });
}

async function waitFor(pred: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return pred();
}

/**
 * 写 DISPLAY 并记录被写的 env 对象（同一对象只记首写前的值）：浏览器只继承进程环境，
 * 但调用方的自定义 env 也必须指向同一块屏；还原必须按「真正写过谁」逐个做，不能只凭
 * process.env 一条猜（F5：自定义 env 也要还原，undefined 必须 delete 不能写成 "undefined"）。
 */
function applyDisplay(display: string, env: NodeJS.ProcessEnv, writes: DisplayWrite[]): void {
  for (const target of env === process.env ? [process.env] : [process.env, env]) {
    if (!writes.some((w) => w.env === target)) writes.push({ env: target, previous: target.DISPLAY });
    target.DISPLAY = display;
  }
}

/** 按记录还原（只还原仍是我们写的那块屏的对象，避免抹掉别人后来设置的 DISPLAY）。 */
function restoreDisplay(writes: DisplayWrite[], display: string): void {
  for (const w of writes) {
    if ((w.env.DISPLAY ?? "") !== display) continue;
    if (w.previous === undefined) delete w.env.DISPLAY; else w.env.DISPLAY = w.previous;
  }
}

async function stopChild(child: ChildProcess): Promise<void> {
  live.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill("SIGTERM"); } catch { /* 已退出 */ }
  await new Promise<void>((resolve) => {
    if (child.exitCode !== null) { resolve(); return; }
    const done = (): void => resolve();
    child.once("exit", done);
    setTimeout(done, 800);
  });
  if (child.exitCode === null && child.signalCode === null) killQuietly(child);
}

/** 给调用方的句柄：只减引用；最后一个持有者关闭时回收整座屏。 */
function handleFor(started: StartedDisplay): HeadfulDisplayHandle {
  let closed = false;
  return {
    kind: "xvfb",
    display: started.display,
    pid: started.child.pid ?? process.pid,
    close: async (): Promise<void> => {
      if (closed) return;
      closed = true;
      if (shared === null || shared.started !== started) return;
      shared.refs -= 1;
      if (shared.refs > 0) return;
      shared = null;
      restoreDisplay(started.writes, started.display);
      await started.stop();
    },
  };
}

/**
 * 按需起一块 Xvfb 屏。返回 null = 不需要或起不来——
 * 不需要（headless / 已有外部 DISPLAY / 没有 Xvfb）不改变任何既有行为；
 * "尝试过但失败"的原因经 `lastXvfbProblem()` 交给调用方记日志（结构化错误文案不动）。
 */
export async function startHeadfulDisplay(
  headful: boolean,
  env: NodeJS.ProcessEnv = process.env,
): Promise<HeadfulDisplayHandle | null> {
  // 入口清空：headless / 已有 DISPLAY / 无 Xvfb / 复用共享屏四条早退都不得残留上一次的失败原因。
  lastProblem = null;
  if (!headful) return null;
  if (shared !== null) {
    shared.refs += 1;
    applyDisplay(shared.started.display, env, shared.started.writes);
    return handleFor(shared.started);
  }
  if ((env.DISPLAY ?? "").trim() !== "") return null;
  const binary = xvfbBinary(env);
  if (binary === null) return null;
  ensureExitHook();
  for (let attempt = 0; attempt < START_ATTEMPTS; attempt += 1) {
    const n = pickDisplay();
    if (n === null) { lastProblem = `no free display number in ${String(DISPLAY_RANGE_START)}..${String(DISPLAY_RANGE_END)}`; break; }
    const display = `:${String(n)}`;
    let child: ChildProcess;
    try {
      child = spawn(binary, [display, "-screen", "0", "1440x900x24", "-nolisten", "tcp"], {
        stdio: "ignore", env,
      });
    } catch (e) {
      lastProblem = `spawn failed: ${e instanceof Error ? e.message : String(e)}`;
      break;
    }
    child.on("error", () => { /* 就绪探测会超时，按失败换号 */ });
    live.add(child);
    const writes: DisplayWrite[] = [];
    applyDisplay(display, env, writes);
    // 就绪判据必须是"**我们自己的** lock 就绪"，不能是"该号有人占"——否则会把别人的屏当自己的。
    const ready = await waitFor(() => lockPid(n) === child.pid, DISPLAY_READY_TIMEOUT_MS);
    if (ready) {
      const started: StartedDisplay = { display, child, writes, stop: () => stopChild(child) };
      shared = { started, refs: 1 };
      return handleFor(started);
    }
    lastProblem = `display ${display} did not become ready (lock pid mismatch or timeout)`;
    restoreDisplay(writes, display);
    await stopChild(child);
  }
  return null;
}
