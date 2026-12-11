/**
 * `runSetup` 的浏览器启动与首导航（从 `executor-phases-c.ts` 提出）。
 *
 * 这两步是 run 面唯一**会抛异常**的装配动作（启动失败、goto 超时/网络错误），而 run() 的
 * `browser` 变量在 setup 返回前还拿不到句柄——失败若直接抛出：自启的 Chromium 不会被
 * finally 关掉（泄漏），调用方拿到的也是裸栈而不是结构化停因。这里把它们收成一个明确的
 * 二选一结果：成功交出 `{pg, browser}`，失败就地关掉自己启动的浏览器并交出 early 报告。
 */
import * as browserEnv from "../browser/browser-env.ts";
import { classifyNavError, navErrorStopReason, navErrorText, type NavFailure } from "./nav-error.ts";
import { describeActionError } from "./executor-pure.ts";
import { type SettlePage, installSettle } from "./settle.ts";
import { installNativeSnapshot } from "./page-transport.ts";
import type { AnyPage, BrowserHandle, PwLike, RunReport } from "./executor-types.ts";
import type { BrowserMiddleware } from "./executor.ts";

/** run 自启的浏览器在 setup 内失败时还没交到 run() 的 finally：这里就地关（关闭失败不掩埋原因）。 */
export async function closeOwnedBrowser(browser: BrowserHandle | null, ownsBrowser: boolean): Promise<void> {
  if (!ownsBrowser || browser === null) return;
  try { await browser.close(); } catch { /* 关闭失败不掩埋真正的启动/导航错误 */ }
}

/** 预检失败（启动/导航）的早期报告：run 面停因闭集不新增码，导航分类写进 reason。 */
export function setupFailureReport(instruction: string, why: string, auditor: string): RunReport {
  return {
    goal: instruction, done: false,
    stop_reason: why, stop_code: "config_error",
    steps: [],
    audit: { verdict: "REJECT", reasons: [why], auditor },
  };
}

/** 启动自管的浏览器并开一页；失败 = 关闭已启动的浏览器 + early 报告（不抛）。 */
export async function launchOwnedBrowser(instruction: string, pwIn: PwLike | null): Promise<{
  pg: AnyPage | null; browser: BrowserHandle | null; report: RunReport | null;
}> {
  let browser: BrowserHandle | null = null;
  try {
    let pw = pwIn;
    if (pw === null) {
      const mod = await import("playwright");
      pw = { chromium: mod.chromium as unknown as PwLike["chromium"] };
    }
    browser = (await browserEnv.launch(pw, true)) as unknown as BrowserHandle;
    const pg = (await browser.newPage()) as AnyPage;
    // 文档起始装原生内建快照（先于任何 goto）：页面引导脚本换掉 `Map` 之类的内建后，
    // 页内 JSON 传输通道仍能拿到原生实现。装不上不阻断启动——求值面会如实报事实。
    await installNativeSnapshot(pg);
    return { pg, browser, report: null };
  } catch (e) {
    if (browser !== null) { try { await browser.close(); } catch { /* 关闭失败不掩埋启动错误 */ } }
    return {
      pg: null, browser: null,
      report: setupFailureReport(instruction, `browser launch failed: ${describeActionError(e)}`, "preflight"),
    };
  }
}

/**
 * 首导航（goto + 可选 settle）。失败 = 结构化 early 报告（原文 + 与 pilot 面同一份处置建议，
 * 唯一出处 `nav-error.ts` 的 `navErrorStopReason`），绝不让裸栈穿过 run()。
 */
export async function setupNavigate(
  mw: BrowserMiddleware, instruction: string,
  pg: AnyPage, startUrl: string, settleMs: number | undefined,
): Promise<RunReport | null> {
  try {
    await pg.goto(startUrl, { waitUntil: "domcontentloaded", timeout: mw.gotoTimeout });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const failure: NavFailure = { code: classifyNavError(msg), reason: navErrorText(msg), url: startUrl };
    return setupFailureReport(instruction,
      `navigation to ${startUrl} failed: ${navErrorStopReason(failure)}`, "navigation");
  }
  mw._state.navEpoch += 1;
  // S2：导航会丢掉 window 上下文——observer 在 goto 后重装（幂等；只作传感器）。
  if (mw.settlePolicy !== null) await installSettle(pg as unknown as SettlePage);
  if (typeof settleMs === "number" && settleMs > 0) {
    await new Promise((r) => setTimeout(r, settleMs));
  }
  return null;
}
