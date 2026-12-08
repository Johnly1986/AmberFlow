/**
 * verify-import-graph —— **非门禁**静态 lane：按 MAINLINE 的目录→层映射断言 import 方向。
 *
 * 唯一出处：`docs/MAINLINE.md` §1「依赖分层 L0–L6(+L1.5)」的目录级映射（§1.1 与之同表）与
 * §1.2「已登记反向边（只减不增）」。本脚本把两张表**编码在这里**（文档是语义来源，脚本是
 * 门禁实现；改层/改白名单必须先改 MAINLINE）。
 *
 * 三组断言（全部静态、零网络、零浏览器）：
 *   1. **不得向上 import**（低层 import 高层）：`fromLayer < toLayer` 即违规；§1.2 登记的反向
 *      方向（engine→model 与 model→engine）是白名单。同目录同层不算跨层。
 *   2. `src/data` 内部**值环为 0**：只看含运行期绑定的 import/export（`import type` / 全
 *      `type` 具名 / `export type` 不算；type-only 依赖不产生运行期环）。
 *   3. `src/model/**` 不得 import `src/flow/**`（flow 是 L2，向下 import 合法，但这条边是本次
 *      整改要收缩的反向边：模型面只经 L0 `support/token-stability.ts` 共享判定）。
 *
 * 用法：node --experimental-strip-types tools/verify-import-graph.ts
 * 退出码：0 全过 / 1 有违规（打印文件→目标与环路径）。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import type * as TSTypes from "typescript";

const require = createRequire(import.meta.url);
const ts = require("typescript") as typeof TSTypes;

const REPO = path.resolve(import.meta.dirname, "..");

/**
 * 目录 → 层（`docs/MAINLINE.md` §1.1 目录→层映射；按最长前缀匹配，顺序即优先级）。
 * `src/index.ts` 是 src 根的唯一 barrel（INLINE 入口面），按 L6 入口处理。
 */
const LAYER_BY_DIR: ReadonlyArray<readonly [string, number]> = [
  ["src/support/", 0],       // L0 support
  ["src/prompts/", 1],       // L1 共享语言/叶子
  ["src/intervention/", 1.5],// L1.5 intervention
  ["src/browser/", 2],       // L2 机制（browser-env）
  ["src/data/", 2],          // L2 机制（数据腿）
  ["src/flow/", 2],          // L2 机制（归纳；§1 L2 行已登记）
  ["src/engine/", 2],        // L2 机制（executor/planner 等 L4 实现片段按文件列在 §1 L4 行，
                             //   与机制同目录；目录级门禁不把同目录拆分当跨层边）
  ["src/model/", 3],         // L3 决策
  ["src/app/", 5],           // L5 应用
  ["src/cli/", 6],           // L6 入口
  ["src/online/", 6],        // L6 入口
];
const BARREL_LAYER: Readonly<Record<string, number>> = { "src/index.ts": 6 };

/**
 * §1.2「已登记反向边（只减不增）」的方向白名单（源目录 → 目标目录）。
 * 现有反向边：engine → model、model → engine。新增反向边必须先登记 MAINLINE，再加到这里。
 */
const REGISTERED_REVERSE_EDGES: ReadonlyArray<readonly [string, string]> = [
  ["src/engine/", "src/model/"],
  ["src/model/", "src/engine/"],
];

interface Edge {
  /** 源文件（仓库相对，正斜杠）。 */
  from: string;
  /** 目标文件（仓库相对）。 */
  to: string;
  /** 依赖形态：静态 import / 再导出（`export … from`）/ 动态 import。 */
  kind: "import" | "export" | "dynamic";
  /** 是否含运行期绑定（`import type`/纯 type 具名/`export type` = false）。 */
  value: boolean;
}

const slashes = (p: string): string => p.split(path.sep).join("/");

function layerOf(rel: string): number | null {
  const barrel = BARREL_LAYER[rel];
  if (barrel !== undefined) return barrel;
  for (const [prefix, layer] of LAYER_BY_DIR) {
    if (rel.startsWith(prefix)) return layer;
  }
  return null;
}

function walkTs(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.name.endsWith(".ts")) out.push(abs);
    }
  };
  walk(dir);
  return out.sort();
}

/** 相对模块说明符 → 仓库相对目标文件；解析不了（目录/包/不存在）= null。 */
function resolveTarget(fromAbs: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;   // 包 import 不在本 lane 的分层面
  const base = path.resolve(path.dirname(fromAbs), spec);
  const candidates = [base, `${base}.ts`, path.join(base, "index.ts")];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return slashes(path.relative(REPO, candidate));
  }
  return null;
}

/** 一条 import/export 声明是否带运行期绑定（type-only 不算值依赖）。 */
function isValueDependency(node: TSTypes.Node): boolean {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (clause === undefined) return true;            // 副作用 import
    if (clause.isTypeOnly) return false;
    if (clause.name !== undefined) return true;       // default import
    if (clause.namedBindings === undefined) return true;
    if (ts.isNamespaceImport(clause.namedBindings)) return true;
    return clause.namedBindings.elements.some((e) => !e.isTypeOnly);
  }
  if (ts.isExportDeclaration(node)) {
    if (node.isTypeOnly) return false;
    const clause = node.exportClause;
    if (clause === undefined) return true;            // export * from
    if (ts.isNamespaceExport(clause)) return true;
    return clause.elements.some((e) => !e.isTypeOnly);
  }
  return true;                                        // import x = require("...")
}

/** 收集一个文件声明的全部相对依赖（静态 import/export + 动态 import()）。 */
function edgesOf(fromAbs: string, rel: string): Edge[] {
  const text = fs.readFileSync(fromAbs, "utf8");
  const sf = ts.createSourceFile(fromAbs, text, ts.ScriptTarget.Latest, true);
  const out: Edge[] = [];
  const push = (spec: string, value: boolean, kind: Edge["kind"]): void => {
    const to = resolveTarget(fromAbs, spec);
    if (to !== null) out.push({ from: rel, to, kind, value });
  };
  const visit = (node: TSTypes.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      push(node.moduleSpecifier.text, isValueDependency(node), "import");
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined
      && ts.isStringLiteral(node.moduleSpecifier)) {
      push(node.moduleSpecifier.text, isValueDependency(node), "export");
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
      && ts.isStringLiteral(node.moduleReference.expression)) {
      push(node.moduleReference.expression.text, true, "import");
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]!)) {
      push(node.arguments[0]!.text, true, "dynamic");  // 动态 import() = 运行期依赖（懒边，不进 SCC）
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** `src/data` 内的值依赖环（DFS；返回可读环路径，按起点排序确定性输出）。 */
function valueCycles(all: readonly Edge[]): string[][] {
  const edges = all.filter((e) => e.value && e.from.startsWith("src/data/") && e.to.startsWith("src/data/"));
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    const list = adj.get(e.from) ?? [];
    if (!list.includes(e.to)) list.push(e.to);
    adj.set(e.from, list);
  }
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const dfs = (node: string): void => {
    color.set(node, 1);
    stack.push(node);
    for (const next of (adj.get(node) ?? []).slice().sort()) {
      const state = color.get(next) ?? 0;
      if (state === 0) dfs(next);
      else if (state === 1) {
        const at = stack.indexOf(next);
        if (at >= 0) cycles.push([...stack.slice(at), next]);
      }
    }
    stack.pop();
    color.set(node, 2);
  };
  for (const node of [...adj.keys()].sort()) if ((color.get(node) ?? 0) === 0) dfs(node);
  return cycles;
}

/**
 * 允许保留的值 SCC（**仅静态 import 图**；唯一出处 = 本批评审记录，登记进 MAINLINE 前先改文档）。
 *
 * 唯一执行循环按阶段拆分（`executor.ts` ↔ `executor-actions/phases-a/phases-c/resolve-b`），
 * 拆它会动冻结的 `run()` seam（类名 + run() 签名逐字节冻结），故接受为唯一允许组。
 * 新增 SCC 必须先评估/评审再登记；缩到更小的组时从清单里删掉旧组。
 */
const ALLOWED_VALUE_SCCS: ReadonlyArray<readonly string[]> = [
  [
    "src/engine/executor.ts",
    "src/engine/executor-actions.ts",
    "src/engine/executor-phases-a.ts",
    "src/engine/executor-phases-c.ts",
    "src/engine/executor-resolve-b.ts",
  ],
];

/**
 * 全图**值依赖 SCC**（Tarjan）：只取静态 `import` 声明里带运行期绑定的边。
 *
 * 为什么不算 `export … from` / 动态 import：再导出是**模块表面别名**（本批 B1/B2 拆的就是
 * 这种中转；把它算进环会让「保留既有导出面」与「SCC 归零」自相矛盾），动态 import 是懒边、
 * 不进模块初始化期。两者仍参与上面的分层规则。
 */
function valueSccs(all: readonly Edge[]): string[][] {
  const adj = new Map<string, string[]>();
  const nodes = new Set<string>();
  for (const e of all) {
    if (!(e.kind === "import" && e.value)) continue;
    nodes.add(e.from); nodes.add(e.to);
    const list = adj.get(e.from) ?? [];
    if (!list.includes(e.to)) list.push(e.to);
    adj.set(e.from, list);
  }
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const out: string[][] = [];
  let next = 0;
  const strong = (v: string): void => {
    index.set(v, next); low.set(v, next); next += 1;
    stack.push(v); onStack.add(v);
    for (const w of (adj.get(v) ?? []).slice().sort()) {
      if (!index.has(w)) { strong(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)); }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
    }
    if (low.get(v) === index.get(v)) {
      const comp: string[] = [];
      let w: string;
      do { w = stack.pop()!; onStack.delete(w); comp.push(w); } while (w !== v);
      if (comp.length > 1) out.push(comp.sort());
    }
  };
  for (const v of [...nodes].sort()) if (!index.has(v)) strong(v);
  return out.sort((a, b) => a.join("\u0000").localeCompare(b.join("\u0000")));
}

/** 两个 SCC 是否同一成员集合（与顺序无关）。 */
function sameScc(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && [...a].sort().every((f, i) => f === [...b].sort()[i]);
}

function main(): number {
  const files = walkTs(path.join(REPO, "src")).map((abs) => ({ abs, rel: slashes(path.relative(REPO, abs)) }));
  const all: Edge[] = [];
  const unmapped: string[] = [];
  for (const { abs, rel } of files) {
    if (layerOf(rel) === null) { unmapped.push(rel); continue; }
    all.push(...edgesOf(abs, rel));
  }

  const problems: string[] = [];
  if (unmapped.length > 0) {
    problems.push(`层映射未覆盖 ${unmapped.length} 个 src 文件（先更新 MAINLINE §1.1 与脚本映射）：${unmapped.slice(0, 5).join("、")}`);
  }

  // 1) 向上 import：低层 → 高层；§1.2 登记的方向白名单放行。
  for (const e of all) {
    const from = layerOf(e.from);
    const to = layerOf(e.to);
    if (from === null || to === null || from >= to) continue;
    const registered = REGISTERED_REVERSE_EDGES.some(([f, t]) => e.from.startsWith(f) && e.to.startsWith(t));
    if (!registered) {
      problems.push(`[upward] ${e.from}（L${String(from)}）→ ${e.to}（L${String(to)}）不是 §1.2 已登记的反向边`);
    }
  }

  // 2) src/data 值环。
  for (const cycle of valueCycles(all)) {
    problems.push(`[cycle] src/data 值环：${cycle.join(" → ")}`);
  }

  // 3) model 不得 import flow（任何形态，含 type-only：这是要收缩的反向边）。
  for (const e of all) {
    if (e.from.startsWith("src/model/") && e.to.startsWith("src/flow/")) {
      problems.push(`[model→flow] ${e.from} → ${e.to}（模型面只经 L0 support 共享判定）`);
    }
  }

  // 4) pilot 不得 import resolveRescue（会话串行 + 同步挂起会死锁；pilot 的通道 = driver 挂起/应答）。
  for (const f of files) {
    if (!/^src\/app\/pilot-[^/]+\.ts$/.test(f.rel)) continue;
    if (/\bresolveRescue\b/.test(fs.readFileSync(f.abs, "utf-8"))) {
      problems.push(`[pilot-blocking] ${f.rel} 引用了 resolveRescue（pilot 只挂起/应答，不得同步阻塞）`);
    }
  }

  // 5) 全图值 SCC ⊆ 允许清单（唯一执行循环的阶段拆分组）。
  const sccs = valueSccs(all);
  for (const scc of sccs) {
    if (ALLOWED_VALUE_SCCS.some((allowed) => sameScc(scc, allowed))) continue;
    problems.push(`[scc] ${String(scc.length)} 节点值环不在允许清单：${scc.join(" → ")}`);
  }

  if (problems.length > 0) {
    console.error(`verify-import-graph: FAIL — ${String(problems.length)} 处违规`);
    for (const p of problems) console.error(`  - ${p}`);
    return 1;
  }
  const valueEdges = all.filter((e) => e.value).length;
  const reportSccs = valueSccs(all);
  const members = reportSccs.length === 0
    ? "无"
    : reportSccs.map((scc) => `{${scc.map((f) => f.replace(/^src\//, "")).join(", ")}}`).join("；");
  console.log(
    `verify-import-graph: OK — ${String(files.length)} 个 src 文件 / ${String(all.length)} 条相对依赖（其中值依赖 ${String(valueEdges)} 条）：`
    + ` 0 向上 import（§1.2 反向边白名单 engine↔model）、0 个 src/data 值环、0 条 model→flow、0 条 pilot→resolveRescue；`
    + ` 全图值 SCC ${String(reportSccs.length)} 个（允许清单 engine 5 节点组）=${members}`,
  );
  return 0;
}

try {
  process.exit(main());
} catch (e) {
  console.error(`verify-import-graph: FAIL — ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
