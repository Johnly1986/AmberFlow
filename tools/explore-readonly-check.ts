/**
 * explore-readonly-check —— `explore` 只读面的**门禁网关**（毫秒级，进 `npm run check`）。
 *
 * 为什么必须是网关而不是"类型面保证"：`AnyPage` 自带 `[k: string]: any` 与显式的
 * `goto`/`evaluate`/`locator`（`src/engine/executor-types.ts`），所以在 `ExploreDeps.page()` 上
 * 写 `.click()` / `.goto("/x")` / `.evaluate(...)` 在 TypeScript 里照样编译通过——类型面**不是**
 * 能力边界。把 `page()` 收窄成 facade 也只能在 helper 边界用 cast 抹平（自欺），因此实际边界是：
 *
 *   ① 调用链审计：`session-explore.ts` 不 import 动作原语/act 机具/决策 provider 的**值**
 *      （`AnyPage` 等纯类型 import 不产生运行期能力）；
 *   ② 动作原语标识符：代码里不出现 `actOnce`/`.click(`/`.goto(`/`.evaluate(`/滚动原语……
 *   ③ 类型抹平转义：不出现 `as any` / `as unknown (as …)`（想借索引签名动作用就必须先在这里现形）。
 *
 * 注释先剥离再扫（解释"为什么没有动作能力"的注释不该把自己扫红）。扫描按 TypeScript 的
 * scanner 去注释、按 AST 读 import——不手写正则去猜字符串里的 `//`。
 *
 * **负向自测随每次运行执行**：往临时副本分别注入 `.click(`、`as any`、动作模块的值 import，
 * 三条都必须被判红；守卫本身空转比没有守卫更坏。
 *
 * 用法：node --experimental-strip-types tools/explore-readonly-check.ts
 * 退出码：0 = 只读面成立；1 = 命中（含负向自测失败/目标文件缺失，fail-closed）。
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const REPO = path.resolve(import.meta.dirname, "..");
/** 扫描面：explore 的实现模块（若未来拆出同层 helper，把它加到这张表——漏登记 = 网关空转）。 */
const TARGETS = ["src/app/session-explore.ts"] as const;

/** 动作原语标识符（引擎动作/导航/滚动/页面求值；命中任一即红）。 */
const FORBIDDEN_CALL =
  /\bactOnce\b|\bscrollDocument\b|\bscrollIntoView\b|\bscrollContainer\b|\binsertText\b|\.click\s*\(|\.fill\s*\(|\.type\s*\(|\.press\s*\(|\.hover\s*\(|\.check\s*\(|\.select\s*\(|\.goto\s*\(|\.evaluate\s*\(|\.setRange\s*\(|\.dragTo\s*\(|\.uploadFile\s*\(/;

/** 类型抹平转义（`as any` / `as unknown` / `as unknown as X`）。 */
const FORBIDDEN_CAST = /\bas\s+(?:any|unknown)\b/;

/**
 * 动作/决策面的模块（值 import 即红；`import type` 放行——类型不产生运行期能力）。
 * 只登记本模块**不该拿**的东西；只读 helper（extraction/rules/pilot-route/pilot-evidence/
 * pilot-tree/pilot-ledger…）不在此列。
 */
const FORBIDDEN_MODULES = [
  /(?:^|\/)engine\/executor(?:-actions|-types|-middleware-types)?\.ts$/,
  /(?:^|\/)browser\/browser-env\.ts$/,
  /(?:^|\/)app\/ctx(?:-[a-z]+)?\.ts$/,
  /(?:^|\/)model\/[^/]+\.ts$/,
  /(?:^|\/)app\/(?:pilot-vote|pilot-ask-adapter|pilot-runtime|session-driver|session-driver-projection)\.ts$/,
] as const;

/** 去注释（保留换行，行号与原文件一致）。字符串里的 `//` 由 TypeScript scanner 保证不被误删。 */
function stripComments(text: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, /* skipTrivia */ false, ts.LanguageVariant.Standard, text);
  const pieces: string[] = [];
  let last = 0;
  for (;;) {
    const kind = scanner.scan();
    if (kind === ts.SyntaxKind.EndOfFileToken) break;
    if (kind !== ts.SyntaxKind.SingleLineCommentTrivia && kind !== ts.SyntaxKind.MultiLineCommentTrivia) continue;
    const start = scanner.getTokenPos();
    const end = scanner.getTokenEnd();
    pieces.push(text.slice(last, start));
    // 把注释正文抹掉但保留其换行数：行号映射不变，命中行号可直接照抄。
    pieces.push(text.slice(start, end).replace(/[^\n]/g, ""));
    last = end;
  }
  pieces.push(text.slice(last));
  return pieces.join("");
}

/** 一行的命中清单（行号 + 去注释后的文本）。 */
function matchingLines(code: string, pattern: RegExp): Array<{ line: number; text: string }> {
  return code.split("\n")
    .map((text, index) => ({ line: index + 1, text: text.trim() }))
    .filter((row) => row.text !== "" && pattern.test(row.text));
}

/** 值 import 命中（类型 import 放行）：按 AST 判 importClause / 逐 binding 的 `type` 修饰符。 */
function valueImportsOf(file: string, source: string): Array<{ line: number; module: string }> {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, /* setParentNodes */ false);
  const found: Array<{ line: number; module: string }> = [];
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    const specifier = stmt.moduleSpecifier;
    if (!ts.isStringLiteral(specifier)) continue;
    const module = specifier.text;
    if (!FORBIDDEN_MODULES.some((re) => re.test(module))) continue;
    const clause = stmt.importClause;
    if (clause === undefined || clause.isTypeOnly) continue;
    const bindings = clause.namedBindings;
    const hasValue = bindings !== undefined
      && (ts.isNamespaceImport(bindings) || bindings.elements.some((element) => !element.isTypeOnly));
    if (!hasValue) continue;
    found.push({ line: sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1, module });
  }
  return found;
}

/** 一次扫描：返回问题清单（空 = 绿）。 */
function problemsOf(file: string, source: string): string[] {
  const problems: string[] = [];
  const code = stripComments(source);
  for (const row of matchingLines(code, FORBIDDEN_CALL)) {
    problems.push(`${file}:${String(row.line)} 出现动作原语：${row.text}`);
  }
  for (const row of matchingLines(code, FORBIDDEN_CAST)) {
    problems.push(`${file}:${String(row.line)} 出现类型抹平转义（as any / as unknown）：${row.text}`);
  }
  for (const row of valueImportsOf(file, source)) {
    problems.push(`${file}:${String(row.line)} 值 import 动作/决策面模块：${row.module}（只允许 import type）`);
  }
  return problems;
}

/**
 * 负向自测：三条注入都必须被判红。返回问题清单（空 = 自测通过）。
 * 注入的是**代码**（不是注释），所以它同时证明"去注释后扫描"没有把真实代码一起丢掉。
 */
function negativeSelfTest(file: string, source: string): string[] {
  const failures: string[] = [];
  const injections: ReadonlyArray<{ name: string; code: string }> = [
    { name: ".click(", code: "const injected = (page: { click: () => void }) => page.click();" },
    { name: "as any", code: "const injected = (value: unknown) => (value as any).click;" },
    { name: "动作模块 import", code: 'import { injected } from "../engine/executor-actions.ts";' },
  ];
  for (const injection of injections) {
    if (problemsOf(file, `${source}\n${injection.code}\n`).length === 0) {
      failures.push(`负向自测失败：注入 ${injection.name} 没有被判红（网关空转）`);
    }
  }
  return failures;
}

function main(): number {
  const started = Date.now();
  const problems: string[] = [];
  let scanned = 0;
  for (const rel of TARGETS) {
    const file = path.join(REPO, rel);
    if (!fs.existsSync(file)) {
      problems.push(`${rel}: 扫描目标不存在（网关 fail-closed，不许静默空转）`);
      continue;
    }
    const source = fs.readFileSync(file, "utf8");
    problems.push(...problemsOf(rel, source));
    problems.push(...negativeSelfTest(rel, source));
    scanned += 1;
  }
  const elapsed = Date.now() - started;
  if (problems.length > 0) {
    for (const problem of problems) console.error(`explore-readonly: ${problem}`);
    console.error(`explore-readonly: FAIL — ${String(problems.length)} 条（${String(elapsed)}ms）`);
    return 1;
  }
  const files = TARGETS.join(" / ");
  console.log(
    `explore-readonly: OK — 扫描 ${String(scanned)} 个文件（${files}）；`
    + "动作原语 0 / 类型抹平转义 0 / 动作-决策面值 import 0；"
    + `负向自测 3/3（注入 .click( / as any / 动作模块 import 均判红，${String(elapsed)}ms）`,
  );
  return 0;
}

process.exit(main());
