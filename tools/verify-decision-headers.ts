/**
 * `verify:decision-headers` —— 额外请求头（`AMBERFLOW_DECISION_HEADERS`）确实上路。
 *
 * 为什么需要这条 lane：有些网关要求**路由头**而不只是 Bearer（如 OpenCode Go 的
 * `x-opencode-session`）——只发 Authorization 时请求停在鉴权前一步，错误串读起来却像
 * "模型没权限"，排查方向完全跑偏。这里用本地桩服务把"服务端到底收到什么头"钉成事实。
 *
 * 覆盖：① 配置的头真的发出去；② Authorization 与路由头**两回事**、互不覆盖；
 * ③ 空配置/坏 JSON 不发头且不崩（降级为"服务端拒绝"，而不是计划崩掉）；
 * ④ 同名头以配置为准（显式意图优先）。
 */
import http from "node:http";
import assert from "node:assert/strict";
import { serviceHeaders } from "../src/model/decision-service.ts";
import { systemOneClient, type SystemOneProfile } from "../src/model/system-one-client.ts";

interface Received {
  headers: Record<string, string>;
  body: string;
}

/** 桩服务下一份答复的 choice（每个用例自己摆位；缺省 = 弃权）。 */
let replyChoice = "<none>";

const failures: string[] = [];
function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => console.log(`  ok   ${name}`))
    .catch((e) => {
      failures.push(name);
      console.error(`  FAIL ${name}: ${(e as Error).message}`);
    });
}

/** 桩服务：记下每请求的头与体，回一份最小的合法 System One 答复。 */
async function startStub(): Promise<{ origin: string; seen: Received[]; close(): Promise<void> }> {
  const seen: Received[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += String(c); });
    req.on("end", () => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers[k.toLowerCase()] = v;
      }
      seen.push({ headers, body });
      res.setHeader("content-type", "application/json");
      // 服务端按"模型选了弃权"回答：客户端必须把它映射成 abstained（而不是一个 ref）。
      res.end(JSON.stringify({
        answers: { act: { type: "choice", choice: replyChoice, confidence: 0.9, probabilities: { [replyChoice]: 0.9 } } },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}/v1/systemone`,
    seen,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e === undefined ? resolve() : reject(e)))),
  };
}

/** 一个最小 profile：只替换端点/认证/额外头，其余走既有默认。 */
function profileOf(origin: string, headers: () => Record<string, string>, auth: () => string): SystemOneProfile {
  return {
    name: "lane-stub",
    version: "1",
    label: "lane-stub",
    capabilities: { choice: true, risk: false, done: false, shortlist: false, score_kind: "calibrated_prob" },
    resolveEndpoint: () => origin,
    endpointHint: "lane",
    resolveAuth: auth,
    resolveHeaders: headers,
    extraBody: () => ({}),
    minOptions: 1,
    choiceInstructions: (goal) => `pick one for: ${goal}`,
    riskInstructions: (goal, action) => `risk of ${action} for ${goal}`,
    doneInstructions: (goal) => `is ${goal} done`,
    unreachableHint: "lane stub",
  };
}

async function main(): Promise<number> {
  const stub = await startStub();
  try {
    // ① 配置的头真的发出去；② 与 Authorization 并存、互不覆盖。
    await check("配置的路由头与 Authorization 同时上路", async () => {
      const client = systemOneClient(profileOf(
        stub.origin,
        () => serviceHeaders({ AMBERFLOW_DECISION_HEADERS: '{"x-opencode-session":"sess-42"}' } as NodeJS.ProcessEnv),
        () => "key-abc",
      ));
      await client.pick({
        goal: "g", page: null as never, elems: { "@e1": { tag: "button", label: "Go" } as never },
        forbidden: new Set(), notes: null, narrow: null, k: 8,
      } as never).catch(() => undefined);
      const got = stub.seen.at(-1);
      assert.ok(got !== undefined, "请求已发出");
      assert.equal(got.headers["x-opencode-session"], "sess-42", "路由头到达服务端");
      assert.equal(got.headers["authorization"], "Bearer key-abc", "身份头仍在（两者是两回事）");
    });

    // ③ 空配置不发头；坏 JSON 不发头且不崩。
    await check("空配置不发额外头", async () => {
      const before = stub.seen.length;
      const client = systemOneClient(profileOf(stub.origin, () => serviceHeaders({} as NodeJS.ProcessEnv), () => ""));
      await client.pick({
        goal: "g", page: null as never, elems: { "@e1": { tag: "button", label: "Go" } as never },
        forbidden: new Set(), notes: null, narrow: null, k: 8,
      } as never).catch(() => undefined);
      assert.equal(stub.seen.length, before + 1, "请求照发");
      const got = stub.seen.at(-1)!;
      assert.equal(got.headers["x-opencode-session"], undefined, "没有配置就不该有该头");
    });

    // ④ 弃权槽位：criteria 带一条保留行，答复 `<none>` 映射成 abstained（不是池内 ref）。
    await check("弃权槽位：criteria 带保留行，<none> 映射为 abstained", async () => {
      replyChoice = "<none>";
      const client = systemOneClient(profileOf(stub.origin, () => ({}), () => ""));
      const out = await client.pick({
        goal: "g", page: null as never,
        elems: { "@e1": { tag: "button", label: "Go" } as never },
        forbidden: new Set(), notes: null, narrow: null, k: 8,
      } as never);
      const body = JSON.parse(stub.seen.at(-1)!.body) as { questions?: { act?: { criteria?: Record<string, string> } } };
      assert.equal(body.questions?.act?.criteria?.["<none>"], "以上都不能推进目标（弃权）",
        "the criteria carries a reserved abstain row");
      assert.equal(out.ref, null, "abstaining never returns a pool ref");
      assert.equal((out as { abstained?: boolean }).abstained, true, "the answer maps to an explicit abstention");
    });

    // ⑤ 注记按位置键落地：悬空 ref 的注记不上 wire；能落地的注记与页面级事实都保留。
    await check("注记过滤：悬空 ref 不上 wire，能落地的注记与 site_facts 保留", async () => {
      const client = systemOneClient(profileOf(stub.origin, () => ({}), () => ""));
      await client.pick({
        goal: "g", page: null as never,
        elems: { "@e1": { tag: "button", label: "Go" } as never },
        forbidden: new Set(),
        notes: { "@e1": "已试 1 次 · no_change", "@e9": "已试 2 次 · changed", site_facts: "page fact" },
        narrow: null, k: 8,
      } as never).catch(() => undefined);
      const got = JSON.parse(stub.seen.at(-1)!.body) as { state?: { notes?: Record<string, string> } };
      const notes = got.state?.notes ?? {};
      assert.equal(notes["@e1"], "已试 1 次 · no_change", "a note that lands on a live ref is kept");
      assert.equal(notes["@e9"], undefined, "a note pointing at a missing ref is dropped (it would mislead the model)");
      assert.equal(notes["site_facts"], "page fact", "page-level facts are not positional keys");
    });

    // ⑤ 闭集 = 题面（criteria 键），不是池规模：可行动裁剪会从题面删行，模型从未见过那些 ref。
    //    典型的 `span`/`div` 文本行留在池里、不进 criteria——接受它就等于让引擎去执行一个
    //    模型没见过的元素（`ref` 在池里查得到，执行器照点）。
    await check("闭集：池内有但题面没有的 ref 判 null；题面内 ref 照收；options = 题面行数", async () => {
      const client = systemOneClient(profileOf(stub.origin, () => ({}), () => ""));
      const elems = {
        e0: { tag: "span", label: "一行正文" },     // 非可行动：keepActionableOnly 把它从题面删掉
        e1: { tag: "button", label: "确认" },
        e2: { tag: "button", label: "取消" },
      };
      const askPick = async (choice: string): Promise<{ ref: string | null | undefined; body: {
        questions?: { act?: { criteria?: Record<string, string> } };
        state?: { decision?: { options?: number } };
      } }> => {
        replyChoice = choice;
        const out = await client.pick({
          goal: "g", page: null as never, elems: elems as never,
          forbidden: new Set(), notes: null, narrow: null, k: 8,
        } as never);
        return { ref: out.ref, body: JSON.parse(stub.seen.at(-1)!.body) };
      };
      const hidden = await askPick("e0");
      const criteria = hidden.body.questions?.act?.criteria ?? {};
      assert.equal(criteria.e0, undefined, "题面不含被裁剪的池内 ref（前提成立）");
      assert.equal(criteria.e1 !== undefined && criteria.e2 !== undefined, true, "题面含可行动行");
      assert.equal(hidden.ref, null, "池内有但题面没有的 ref 判 null（模型没见过的元素不执行）");
      assert.equal(hidden.body.state?.decision?.options, 2, "decision.options = 题面行数（2），不是池规模（3）");
      const legal = await askPick("e1");
      assert.equal(legal.ref, "e1", "题面内的 ref 照收（正常路径不变）");
      const outside = await askPick("not-a-ref");
      assert.equal(outside.ref, null, "池外名字判 null");
    });

    // ⑦ 含 role 行的夹具：题面过滤按「原生 tag ∪ 显式 role」保留，`decision.options` 只认题面
    //    键数——期望值由 criteria 逐键派生（不写死常量），role 行进题面、文本行与复合容器照裁。
    await check("role 行夹具：options = 题面键数（由 criteria 派生）", async () => {
      const client = systemOneClient(profileOf(stub.origin, () => ({}), () => ""));
      const elems = {
        r0: { tag: "span", label: "一行正文" },                 // 文本行：有 role/原生行时被裁
        r1: { tag: "div", label: "下一步", role: "button" },     // 显式 role：可投票
        r2: { tag: "button", label: "确认" },
        r3: { tag: "div", label: "更多", role: "menuitem" },
        r4: { tag: "div", label: "菜单", role: "listbox" },      // 复合容器：不收
      };
      replyChoice = "r1";
      const out = await client.pick({
        goal: "g", page: null as never, elems: elems as never,
        forbidden: new Set(), notes: null, narrow: null, k: 8,
      } as never);
      const body = JSON.parse(stub.seen.at(-1)!.body) as {
        questions?: { act?: { criteria?: Record<string, string> } };
        state?: { decision?: { options?: number } };
      };
      const criteria = body.questions?.act?.criteria ?? {};
      const shown = Object.keys(criteria).filter((r) => r !== "<none>");
      assert.equal(criteria.r0, undefined, "文本行被裁（模型从未见过的行不进题面）");
      assert.equal(criteria.r4, undefined, "listbox 容器不进题面（复合容器）");
      assert.equal(criteria.r1 !== undefined && criteria.r3 !== undefined, true, "显式 role 行进题面");
      assert.equal(out.ref, "r1", "题面内 role 行照收");
      assert.equal(body.state?.decision?.options, shown.length, "options = 题面键数（不是池规模）");
      assert.notEqual(shown.length, Object.keys(elems).length, "题面行数 != 池规模（前提成立）");
    });

    // ⑥ 闭集窄问（askChoice）同一条纪律：题面外的名字不采纳。
    await check("闭集窄问：askChoice 只收 criteria 里的名字", async () => {
      const client = systemOneClient(profileOf(stub.origin, () => ({}), () => ""));
      const askChoice = client.askChoice;
      assert.ok(askChoice !== undefined, "SystemOne 客户端实现 askChoice");
      replyChoice = "outside";
      const bad = await askChoice({ goal: "g", instructions: "i", criteria: { c1: "一", c2: "二" } });
      assert.equal(bad?.ref, null, "criteria 外的名字判 null");
      replyChoice = "c2";
      const ok = await askChoice({ goal: "g", instructions: "i", criteria: { c1: "一", c2: "二" } });
      assert.equal(ok?.ref, "c2", "criteria 内的名字照收");
    });

    await check("坏 JSON 降级为不带头（不崩）", () => {
      assert.deepEqual(serviceHeaders({ AMBERFLOW_DECISION_HEADERS: "{not json" } as NodeJS.ProcessEnv), {},
        "坏 JSON → 空头表");
      assert.deepEqual(serviceHeaders({ AMBERFLOW_DECISION_HEADERS: "[1,2]" } as NodeJS.ProcessEnv), {},
        "数组不是头对象");
      assert.deepEqual(serviceHeaders({ AMBERFLOW_DECISION_HEADERS: '{"a":1,"b":"x"}' } as NodeJS.ProcessEnv), { b: "x" },
        "非字符串值被丢弃，字符串值保留");
    });

    // ④ 配置里的同名头覆盖缺省（显式意图优先）。
    await check("同名头以配置为准", async () => {
      const client = systemOneClient(profileOf(
        stub.origin,
        () => serviceHeaders({ AMBERFLOW_DECISION_HEADERS: '{"content-type":"application/json; charset=utf-8"}' } as NodeJS.ProcessEnv),
        () => "",
      ));
      await client.pick({
        goal: "g", page: null as never, elems: { "@e1": { tag: "button", label: "Go" } as never },
        forbidden: new Set(), notes: null, narrow: null, k: 8,
      } as never).catch(() => undefined);
      const got = stub.seen.at(-1)!;
      assert.match(got.headers["content-type"] ?? "", /charset=utf-8/, "配置值覆盖缺省 content-type");
    });
  } finally {
    await stub.close();
  }
  if (failures.length > 0) {
    console.error(`verify-decision-headers: ${failures.length} 项未过`);
    return 1;
  }
  console.log("verify-decision-headers: OK — 额外请求头按配置上路、与 Authorization 分离、坏配置降级不崩；"
    + "答复闭集只认题面键（池内题面外判 null、options = 题面行数、role 行同口径、askChoice 同纪律）");
  return 0;
}

process.exit(await main());
