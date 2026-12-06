/**
 * verify-kill-tree —— **非门禁** POSIX-only lane：引擎**进程组**杀树三条路径。
 *
 * 为什么单列：浏览器是引擎的孙进程。正常 close 靠 SIGTERM/SIGKILL 能带走；但引擎**崩溃**
 * 后 `terminate` 的 dead 分支若只 return，孙进程会留在原进程组里成为孤儿（组长没了组还在）。
 * 本 lane 用假引擎（node 脚本再 spawn 一个 `node -e setInterval`）钉住：
 *   A 正常杀：killTree 必须把同组孙进程一起带走；
 *   B 崩溃路径：直接 SIGKILL 引擎（孙进程还在）→ manager.dispose 的 terminate(dead) 仍要杀组；
 *   C 幂等：组已不存在时再调 killTree 不抛、无 unhandled rejection。
 *
 * win32：taskkill /T 是另一条实现，A/B 不适用——直接 pass 并打印 skip。
 * 用法：node --experimental-strip-types tools/verify-kill-tree.ts
 * 退出码：0 全过 / 1 任一断言红 / 2 环境错误（进程/文件系统受限）。
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { killTree, SessionManager, handleSessionTool } from "../integrations/dsh-bridge/src/session.ts";
import type { BridgeOptions } from "../integrations/dsh-bridge/src/bridge.ts";
import type { SessionToolArgs } from "../integrations/dsh-bridge/src/session.ts";

const WAIT_MS = 3_000;
const POLL_MS = 50;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** pid 是否还存在（ESRCH = 已消失；EPERM = 存在但无权限，按存在算）。 */
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** 等 pid 消失（有界）；返回最终是否已消失。 */
async function waitGone(pid: number, timeoutMs = WAIT_MS): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await sleep(POLL_MS);
  }
  return !alive(pid);
}

/** 清理兜底：按组杀再按单进程杀（只用于测试自身的 finally）。 */
function hardKill(pid: number | undefined): void {
  if (pid === undefined) return;
  try { process.kill(-pid, "SIGKILL"); } catch { /* 组已散 */ }
  try { process.kill(pid, "SIGKILL"); } catch { /* 已退出 */ }
}

/** 读子进程 stdout 的第一行（超时抛错，不静默）。 */
function firstLine(child: ChildProcess, timeoutMs = WAIT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`engine did not print its first line within ${String(timeoutMs)}ms`)), timeoutMs);
    const onData = (chunk: Buffer): void => {
      buf += chunk.toString("utf8");
      const idx = buf.indexOf("\n");
      if (idx < 0) return;
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      resolve(buf.slice(0, idx));
    };
    child.stdout?.on("data", onData);
    child.once("error", (e) => { clearTimeout(timer); reject(e); });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`engine exited before its first line (code ${String(code)})`));
    });
  });
}

/** 等文件出现且可解析为 JSON（写入是分步的，读到半截就重试）。 */
async function waitJson(file: string, timeoutMs = WAIT_MS): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      if (typeof parsed === "object" && parsed !== null) return parsed as Record<string, unknown>;
    } catch { /* 还没写完/还没出现 */ }
    await sleep(POLL_MS);
  }
  throw new Error(`file ${file} did not appear with valid JSON within ${String(timeoutMs)}ms`);
}

/** 假引擎 A：spawn 一个孙进程并把孙 pid 打到 stdout（孙进程与引擎同组）。 */
const ENGINE_A = [
  "const { spawn } = require('node:child_process')",
  "const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' })",
  "process.stdout.write(JSON.stringify({ grandchild: g.pid }) + '\\n')",
  "setInterval(() => {}, 1000)",
].join("\n");

/** 假引擎 B：像 CLI 一样回一条无 id 的 auto-open，再把 próprios pid 写文件（走 SessionManager 真实链路）。 */
const ENGINE_B = [
  "const { spawn } = require('node:child_process')",
  "const fs = require('node:fs')",
  "const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' })",
  "fs.writeFileSync(process.env.AF_KILLTREE_PIDS, JSON.stringify({ engine: process.pid, grandchild: g.pid }))",
  "process.stdout.write(JSON.stringify({ id: null, type: 'open', ok: true, url: 'http://fixture.local/', hosts: ['fixture.local'] }) + '\\n')",
  "setInterval(() => {}, 1000)",
].join("\n");

/** A：正常路径——killTree 带走整组（引擎 + 孙进程）。 */
async function scenarioNormalKill(dir: string): Promise<void> {
  const script = path.join(dir, "engine-a.cjs");
  fs.writeFileSync(script, ENGINE_A);
  const child = spawn(process.execPath, [script], {
    detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let grandchild: number | undefined;
  try {
    assert.ok(child.pid !== undefined, "A: engine pid exists");
    const line = await firstLine(child);
    grandchild = Number((JSON.parse(line) as { grandchild?: unknown }).grandchild);
    assert.ok(Number.isInteger(grandchild) && grandchild > 0, `A: grandchild pid parsed from ${JSON.stringify(line)}`);
    assert.equal(alive(grandchild!), true, "A: grandchild is alive before killTree");
    await killTree(child);
    assert.equal(await waitGone(grandchild!), true, "A: killTree reaps the grandchild in the same process group");
    assert.equal(await waitGone(child.pid!), true, "A: the engine itself is gone");
  } finally {
    try { child.stdout?.destroy(); } catch { /* already gone */ }
    hardKill(child.pid);
    hardKill(grandchild);
  }
}

/** B：崩溃路径——直接 SIGKILL 引擎（孙进程还在），dispose 的 terminate(dead) 仍要杀组。 */
async function scenarioCrashCleanup(dir: string): Promise<void> {
  const script = path.join(dir, "engine-b.cjs");
  const pidsFile = path.join(dir, "pids.json");
  fs.writeFileSync(script, ENGINE_B);
  const manager = new SessionManager({
    bridge: {
      repoPath: dir, nodeBin: process.execPath, timeoutMs: 60_000, allowDangerous: false,
      toolPrefix: "amberflow", envMode: "inherit", forwardEnv: [],
      decisionModel: { endpoint: "", apiKey: "", model: "" },
      headful: false, appsEnv: {},
    } as unknown as BridgeOptions,
    evidenceRoot: path.join(dir, "evidence-b"),
    idleMs: 60_000,
    env: { AF_KILLTREE_PIDS: pidsFile },
    spawnArgv: () => [process.execPath, script],
  });
  let engine: number | undefined;
  let grandchild: number | undefined;
  try {
    const open = await handleSessionTool({ op: "open", url: "http://fixture.local/" } as SessionToolArgs, manager);
    assert.equal(open["ok"], true, `B: session open must succeed: ${JSON.stringify(open)}`);
    const pids = await waitJson(pidsFile);
    engine = Number(pids["engine"]);
    grandchild = Number(pids["grandchild"]);
    assert.ok(Number.isInteger(engine) && engine > 0, "B: engine pid recorded");
    assert.ok(Number.isInteger(grandchild) && grandchild > 0, "B: grandchild pid recorded");
    assert.equal(alive(grandchild!), true, "B: grandchild is alive before the engine crashes");

    // 模拟引擎崩溃：只杀引擎，孙进程留在原进程组（组长没了，组还在）。
    process.kill(engine!, "SIGKILL");
    assert.equal(await waitGone(engine!), true, "B: engine is dead after SIGKILL");
    const exitedFromManager = Date.now() + WAIT_MS;
    while (manager.liveChildCount() > 0 && Date.now() < exitedFromManager) await sleep(POLL_MS);
    assert.equal(manager.liveChildCount(), 0, "B: the manager saw the engine exit");
    assert.equal(alive(grandchild!), true, "B: the grandchild outlives its crashed parent (setup for the bug)");

    // 崩溃后的收尾路径：terminate(dead) 必须 best-effort 杀组，否则孙进程成孤儿。
    await manager.dispose();
    assert.equal(await waitGone(grandchild!), true, "B: dispose/terminate(dead) reaps the orphaned grandchild");
    assert.equal(manager.liveChildCount(), 0, "B: no engine child left registered");
  } finally {
    try { await manager.dispose(); } catch { /* 已 dispose */ }
    hardKill(engine);
    hardKill(grandchild);
  }
}

/** C：幂等——组已不存在时再调 killTree 不抛、无 unhandled rejection。 */
async function scenarioIdempotent(dir: string, rejections: unknown[]): Promise<void> {
  const script = path.join(dir, "engine-c.cjs");
  fs.writeFileSync(script, ENGINE_A);
  const child = spawn(process.execPath, [script], {
    detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  try {
    await firstLine(child);
    await killTree(child);
    await killTree(child);   // 组已散：ESRCH 走 child.kill 回退，不抛
    await killTree(child);
  } finally {
    try { child.stdout?.destroy(); } catch { /* already gone */ }
    hardKill(child.pid);
  }
  await sleep(POLL_MS * 2);   // 让可能出现的 unhandled rejection 先被事件循环看到
  assert.deepEqual(rejections, [], "C: repeated killTree must not produce unhandled rejections");
}

async function main(): Promise<number> {
  if (process.platform === "win32") {
    console.log("verify-kill-tree: SKIP — win32 uses taskkill /T; scenarios A/B are POSIX-only");
    return 0;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-kill-tree-"));
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown): void => { rejections.push(reason); };
  process.on("unhandledRejection", onRejection);
  try {
    await scenarioNormalKill(dir);
    await scenarioCrashCleanup(dir);
    await scenarioIdempotent(dir, rejections);
  } finally {
    process.off("unhandledRejection", onRejection);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log("verify-kill-tree: OK — POSIX 进程组杀树三场景全过（正常 killTree 带走孙进程 / 引擎崩溃后 terminate(dead) 杀组 / 组已散时幂等不抛）");
  return 0;
}

try {
  process.exit(await main());
} catch (e) {
  const message = e instanceof Error ? e.message : String(e);
  console.error(`verify-kill-tree: FAIL — ${message}`);
  const environment = /EPERM|EACCES/i.test(message);
  process.exit(environment ? 2 : 1);
}
