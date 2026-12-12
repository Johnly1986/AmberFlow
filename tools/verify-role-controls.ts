/**
 * verify:role-controls —— 「题面行 → ref → 动作 → 页面变化」的显式 ARIA 角色端到端 lane
 * （非门禁：需要 chromium；不进 `npm run check`）。
 *
 * 为什么需要它：保留判据（原生 tag ∪ 显式 role）是纯函数，由 `verify:element-views` 的合成池
 * 钉住；但"题面里有这一行"不等于"引擎真能把它变成动作"——`div[role=button]` 要经过池行 →
 * provider 选键 → 执行器动作 → 页面事实四段。本 lane 用确定性 stub provider（按题面行文本选键，
 * 零网络零模型）把这四段接起来跑真实 `BrowserMiddleware.run`，失败只可能是链路断点。
 *
 * 断言：done / executed_actions[0].op=click / changed=true / body.dataset.roleClicked=1 /
 * listbox 容器与同文本普通 div 不在题面（池里确有这两行 = 前提成立）/ option 行在题面。
 *
 * 用法：node --experimental-strip-types tools/verify-role-controls.ts
 * 退出码：0 全过 / 1 断言失败 / 2 环境错误（chromium 缺失或夹具缺失）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { browserSession } from "../src/engine/executor.ts";
import { buildMiddleware } from "../src/app/middleware-factory.ts";
import { installDecisionProvider } from "../src/model/decision-provider.ts";
import { criteriaView } from "../src/engine/extraction.ts";
import type { ChoiceOutcome, DecisionProvider } from "../src/support/decision-provider-contract.ts";
import type { ElemPool } from "../src/engine/elem-model.ts";
import type { RunReport } from "../src/engine/executor-types.ts";

const REPO = path.resolve(import.meta.dirname, "..");
const FIXTURES = path.join(REPO, "fixtures", "engine");
const URL_PATH = "/role-controls.html";
const ROLE_CLICKED = "(() => document.body.dataset.roleClicked ?? null)()";
const STEP_GOAL = "继续推进";

interface FixtureServer { origin: string; close(): Promise<void> }

/** 只服务 `fixtures/engine/` 下 .html 的本地服务（监听随机端口，仅 127.0.0.1）。 */
async function startFixtureServer(root: string): Promise<FixtureServer> {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    const abs = path.resolve(root, `.${rel}`);
    const inside = abs === root || abs.startsWith(`${root}${path.sep}`);
    if (!inside || !fs.existsSync(abs) || !fs.statSync(abs).isFile() || !abs.endsWith(".html")) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(fs.readFileSync(abs));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("夹具服务没有拿到端口");
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}

/** 题面/池快照：provider 选键的输入与 lane 断言的事实（快照在 pick 入口拍平）。 */
interface Seen { criteria: Record<string, string>; elems: ElemPool }

/**
 * 确定性 stub provider：与 `verify-decision-context` 同款纪律（零网络、零模型、可回放），
 * 唯一差别是它按**题面行文本**选键——正是模型在真实请求里看到的那些行。
 */
function makeRoleStub(): { provider: DecisionProvider; seen(): Seen | null } {
  let snapshot: Seen | null = null;
  const provider: DecisionProvider = {
    name: "role-controls-stub",
    version: "1",
    capabilities: { choice: true, risk: false, done: false, shortlist: true, score_kind: "calibrated_prob" },
    async pick(req): Promise<ChoiceOutcome> {
      const elems = req.elems as unknown as ElemPool;
      const criteria = criteriaView(elems, req.forbidden, null, req.notes);
      snapshot = { criteria, elems };
      const hits = Object.keys(criteria).filter((r) => (criteria[r] ?? "").includes("下一步"));
      const ref = hits.length === 1 ? hits[0]! : null;
      return {
        ref,
        score: ref === null ? 0 : 0.9,
        scoreKind: "calibrated_prob",
        signals: { pTop1: ref === null ? null : 0.9, pTop2: null, margin: null },
        options: Object.keys(criteria).length,
        passthrough: true,
        probs: ref === null ? {} : { [ref]: 0.9 },
      };
    },
  };
  return { provider, seen: () => snapshot };
}

function refOfRole(elems: ElemPool, role: string): string | undefined {
  return Object.keys(elems).find((r) => String(elems[r]?.role ?? "").toLowerCase() === role);
}

async function main(): Promise<number> {
  const server = await startFixtureServer(FIXTURES);
  let session: Awaited<ReturnType<typeof browserSession>> | null = null;
  try {
    const stub = makeRoleStub();
    installDecisionProvider(stub.provider);
    try {
      session = await browserSession(true);
    } catch (err) {
      console.error(`verify-role-controls: 启动无头 chromium 失败：${err instanceof Error ? err.message : String(err)}`);
      console.error("  补齐环境：npm ci && npx playwright install chromium");
      return 2;
    }
    const page = session.page;
    const mw = buildMiddleware({
      face: "online",
      confirmPolicy: { kind: "allow-all" },
      options: { hosts: ["127.0.0.1"], maxSteps: 3, gotoTimeout: 15_000 },
    });
    const report: RunReport = await mw.run(STEP_GOAL, `${server.origin}${URL_PATH}`, {
      page,
      verbose: false,
      goalSignalFn: async (p) => String(await p.evaluate(ROLE_CLICKED)) === "1",
    });

    // ① 完成只认页面事实：点击真的写了 body.dataset.roleClicked。
    assert.equal(report.done, true, `run 必须以信号 done 收口（stop=${report.stop_code ?? "none"}: ${report.stop_reason}）`);
    const actions = report.executed_actions ?? [];
    assert.ok(actions.length >= 1, `至少执行一个动作（实际 ${JSON.stringify(actions)}）`);
    assert.equal(actions[0]!.op, "click", "决策步动作归一为 click");
    assert.equal(actions[0]!.changed, true, "点击必须产生页面事实变化");
    assert.equal(String(await page.evaluate(ROLE_CLICKED)), "1", "页面 dataset.roleClicked 必须为 1");

    // ② 题面事实：role 行进题面、复合容器与同文本普通 div 被裁、option 行在题面。
    const seen = stub.seen();
    assert.notEqual(seen, null, "stub provider 必须被问过一次（题面行必须来自模型面）");
    const { criteria, elems } = seen!;
    const roleRowRef = Object.keys(elems).find((r) => String(elems[r]?.data_test ?? "") === "role-go");
    assert.notEqual(roleRowRef, undefined, "池里必须有 data-test=role-go 的显式 role 行");
    assert.equal(String(elems[roleRowRef!]?.label ?? ""), "下一步", "role 行的题面文本是 下一步");
    const plainRef = Object.keys(elems).find((r) => String(elems[r]?.label ?? "") === "下一步"
      && String(elems[r]?.role ?? "") === "" && String(elems[r]?.data_test ?? "") === "");
    assert.notEqual(plainRef, undefined, "池里必须有同文本普通 div（对照组前提成立）");
    assert.equal((criteria[roleRowRef!] ?? "").includes("下一步"), true, `role=button 行必须在题面（${JSON.stringify(criteria)}）`);
    assert.equal(criteria[plainRef!], undefined, "同文本普通 div 不可投票，必须被裁出题面");
    const listboxRef = refOfRole(elems, "listbox");
    assert.notEqual(listboxRef, undefined, "池里必须有 listbox 容器行（负向前提成立）");
    assert.equal(criteria[listboxRef!], undefined, "listbox 容器不进题面（交互单元是内部 option 行）");
    const optionRefs = Object.keys(elems).filter((r) => String(elems[r]?.role ?? "").toLowerCase() === "option");
    assert.equal(optionRefs.length > 0, true, "池里必须有 option 行（负向前提成立）");
    for (const r of optionRefs) assert.notEqual(criteria[r], undefined, `option 行 ${r} 必须在题面`);

    // ③ 链路闭合：被点的 ref 就是题面里选中的那一行，且那行是 div[role=button]（不是原生 button）。
    assert.equal(actions[0]!.ref, roleRowRef, "被执行的就是题面里选中的 role 行");
    assert.equal(String(elems[roleRowRef!]?.tag ?? ""), "div", "被点的行是 div（tag 面不可投票）");
    assert.equal(String(elems[roleRowRef!]?.role ?? "").toLowerCase(), "button", "该行靠显式 role=button 进题面");

    console.log("verify-role-controls: OK — 题面含 div[role=button]（listbox 容器与同文本普通 div 被裁）→ "
      + `provider 按题面行选键 → executed_actions[0]=click(ref=${roleRowRef}, changed=true) → dataset.roleClicked=1`);
    return 0;
  } finally {
    installDecisionProvider(null);
    if (session !== null) await session.close();
    await server.close();
  }
}

process.exitCode = await main();
