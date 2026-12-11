/**
 * explore-readonly-check —— `explore` 只读面的**门禁网关**（毫秒级，进 `npm run check`）。
 *
 * **覆盖面（写死，别读成全局保证）**：只扫 `TARGETS` 列出的文件（当前只有
 * `src/app/session-explore.ts`）。同层 helper、接线（`session-runtime.ts`）不在本网关覆盖面，
 * 它们属于**人工调用链审计**项；今后若把 explore 的实现拆出 helper，必须先把新文件登记进
 * `TARGETS`（漏登记 = 网关空转，本工具对"目标文件缺失"fail-closed，但对"文件没登记"无能为力）。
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
 * **注释按 AST 的注释区间剥离**（`getLeadingCommentRanges`/`getTrailingCommentRanges` 覆盖每个
 * token 的 trivia 间隙，含空块内部、模板 `${}` 内部与文件末尾）：解释"为什么没有动作能力"的
 * 注释不会把自己扫红；模板字符串、正则字面量、字符串里的 `//` 也不会被误当注释。
 *
 * **import 按路径形态归一再比对**：说明符先按**被扫描文件所在目录**解析成仓库相对路径，再套
 * `FORBIDDEN_MODULES`；`./session-driver.ts`、`../app/session-driver.ts`、`app/session-driver.ts`
 * 三种写法都命中（`node:`/外部包跳过）。
 *
 * **负向自测随每次运行执行**：注入 `.click(`、`as any`、`../`/`./`/裸 `app/` 三种形态的动作模块
 * 值 import，五条都必须被判红；反方向再钉一条——**文件末尾注入纯注释（含动作字样）必须保持绿**
 * （防注释剥离失效导致 `npm run check` 无辜变红）。守卫本身空转或误红，都比没有守卫更坏。
 *
 * 用法：node --experimental-strip-types tools/explore-readonly-check.ts
 * 退出码：0 = 只读面成立；1 = 命中（含负向自测失败/目标文件缺失，fail-closed）。
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const REPO = path.resolve(import.meta.dirname, "..");

/** 扫描面（仓库相对路径）。扩面只改这里；文件不存在 = fail-closed。 */
const TARGETS = ["src/app/session-explore.ts"] as const;

/** 动作原语标识符（引擎动作/导航/滚动/页面求值；命中任一即红）。 */
const FORBIDDEN_CALL =
  /\bactOnce\b|\bscrollDocument\b|\bscrollIntoView\b|\bscrollContainer\b|\binsertText\b|\.click\s*\(|\.fill\s*\(|\.type\s*\(|\.press\s*\(|\.hover\s*\(|\.check\s*\(|\.select\s*\(|\.goto\s*\(|\.evaluate\s*\(|\.setRange\s*\(|\.dragTo\s*\(|\.uploadFile\s*\(/;

/** 类型抹平转义（`as any` / `as unknown` / `as unknown as X`）。 */
const FORBIDDEN_CAST = /\bas\s+(?:any|unknown)\b/;

/**
 * 动作/决策面的模块（**仓库相对路径**；说明符先归一，见 {@link specifierForms}）。
 * 只登记本模块**不该拿**的东西；只读 helper（extraction/rules/pilot-route/pilot-evidence/
 * pilot-tree/pilot-ledger…）不在此列。
 */
const FORBIDDEN_MODULES = [
  /^src\/engine\/executor(?:-actions|-types|-middleware-types)?\.ts$/,
  /^src\/browser\/browser-env\.ts$/,
  /^src\/app\/ctx(?:-[a-z]+)?\.ts$/,
  /^src\/model\/[^/]+\.ts$/,
  /^src\/app\/(?:pilot-vote|pilot-ask-adapter|pilot-runtime|session-driver|session-driver-projection)\.ts$/,
] as const;

/** 一次扫描的目标：仓库相对路径 + 绝对路径（说明符要按文件所在目录解析）。 */
interface ScanTarget {
  rel: string;
  abs: string;
}

/**
 * 文件里所有注释的字符区间（AST 口径，覆盖每个 token 的 trivia 间隙）。
 *
 * 为什么不用裸 `createScanner`：模板字符串的 `${}` 结束后必须 `reScanTemplateToken` 才能继续
 * 按模板态扫描，漏了会把其后文本当代码、注释剥离失效（表现为**误红**——文件末尾的普通注释被
 * 当成动作）。这里改用解析器已经算好的注释区间，模板/正则/字符串全部天然正确；空块内部与文件
 * 末尾的注释也能覆盖（遍历用 `getChildren()`，包含标点 token）。
 */
function commentRangesOf(target: ScanTarget, text: string): Array<[number, number]> {
  const source = ts.createSourceFile(target.rel, text, ts.ScriptTarget.Latest, /* setParentNodes */ true);
  const ranges: Array<[number, number]> = [];
  const add = (list: readonly ts.CommentRange[] | undefined): void => {
    for (const range of list ?? []) ranges.push([range.pos, range.end]);
  };
  const visit = (node: ts.Node): void => {
    add(ts.getLeadingCommentRanges(text, node.getFullStart()));
    if (node.kind !== ts.SyntaxKind.EndOfFileToken) add(ts.getTrailingCommentRanges(text, node.getEnd()));
    for (const child of node.getChildren(source)) visit(child);
  };
  visit(source);
  // 同一注释可能既是上一个 token 的 trailing、又是下一个 token 的 leading：去重后按位置排序。
  const unique = new Map<string, [number, number]>();
  for (const [start, end] of ranges) unique.set(`${String(start)}:${String(end)}`, [start, end]);
  return [...unique.values()].sort((a, b) => a[0] - b[0]);
}

/** 注释替换成等长空白（保留换行 ⇒ 行号与原文件一致）。 */
function stripComments(target: ScanTarget, text: string): string {
  const chars = text.split("");
  for (const [start, end] of commentRangesOf(target, text)) {
    for (let i = start; i < end; i += 1) if (chars[i] !== "\n") chars[i] = " ";
  }
  return chars.join("");
}

/** 一行的命中清单（行号 + 去注释后的文本）。 */
function matchingLines(code: string, pattern: RegExp): Array<{ line: number; text: string }> {
  return code.split("\n")
    .map((text, index) => ({ line: index + 1, text: text.trim() }))
    .filter((row) => row.text !== "" && pattern.test(row.text));
}

/**
 * import 说明符 → 参与比对的所有仓库相对形态。
 *
 * - `./x.ts` / `../a/x.ts`：按**被扫描文件所在目录**解析（正常相对 import 的写法）；
 * - 裸路径形态（如 `app/session-driver.ts`）：先按仓库根解析，再补一个 `src/` 归一形态
 *   （源码树在 `src/` 下，裸写 `app/...` 指的就是 `src/app/...`）；
 * - `node:`/`data:`/外部包：返回空（跳过）。
 */
function specifierForms(target: ScanTarget, specifier: string): string[] {
  if (specifier.startsWith("node:") || specifier.startsWith("data:")) return [];
  const isRelative = specifier.startsWith("./") || specifier.startsWith("../")
    || specifier === "." || specifier === "..";
  let rel: string;
  if (isRelative) {
    const abs = path.resolve(path.dirname(target.abs), specifier);
    rel = path.relative(REPO, abs).split(path.sep).join("/");
  } else if (/\.(?:[cm]?[tj]s)$/.test(specifier)) {
    rel = specifier.split(path.sep).join("/");
  } else {
    return [];
  }
  if (rel.startsWith("../") || rel === "") return [];
  const forms = [rel];
  if (!rel.startsWith("src/")) forms.push(`src/${rel}`);
  return forms;
}

/** 值 import 命中（类型 import 放行）：按 AST 判 importClause / 逐 binding 的 `type` 修饰符。 */
function valueImportsOf(target: ScanTarget, source: string): Array<{ line: number; specifier: string; form: string }> {
  const file = ts.createSourceFile(target.rel, source, ts.ScriptTarget.Latest, /* setParentNodes */ false);
  const found: Array<{ line: number; specifier: string; form: string }> = [];
  for (const stmt of file.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    const specifierNode = stmt.moduleSpecifier;
    if (!ts.isStringLiteral(specifierNode)) continue;
    const specifier = specifierNode.text;
    const form = specifierForms(target, specifier)
      .find((candidate) => FORBIDDEN_MODULES.some((re) => re.test(candidate)));
    if (form === undefined) continue;
    const clause = stmt.importClause;
    if (clause === undefined || clause.isTypeOnly) continue;
    const bindings = clause.namedBindings;
    const hasValue = bindings !== undefined
      && (ts.isNamespaceImport(bindings) || bindings.elements.some((element) => !element.isTypeOnly));
    if (!hasValue) continue;
    found.push({
      line: file.getLineAndCharacterOfPosition(stmt.getStart(file)).line + 1,
      specifier,
      form,
    });
  }
  return found;
}

/** 一次扫描：返回问题清单（空 = 绿）。 */
function problemsOf(target: ScanTarget, source: string): string[] {
  const problems: string[] = [];
  const code = stripComments(target, source);
  for (const row of matchingLines(code, FORBIDDEN_CALL)) {
    problems.push(`${target.rel}:${String(row.line)} 出现动作原语：${row.text}`);
  }
  for (const row of matchingLines(code, FORBIDDEN_CAST)) {
    problems.push(`${target.rel}:${String(row.line)} 出现类型抹平转义（as any / as unknown）：${row.text}`);
  }
  for (const row of valueImportsOf(target, source)) {
    problems.push(`${target.rel}:${String(row.line)} 值 import 动作/决策面模块：${row.specifier}（→ ${row.form}；只允许 import type）`);
  }
  return problems;
}

/**
 * 负向自测：五条注入都必须判红 + 一条反方向误报自证（末尾纯注释必须保持绿）。
 * 注入的都是**末尾追加**，所以同时覆盖"文件末尾真代码必须红"与"文件末尾纯注释不许红"。
 */
function negativeSelfTest(target: ScanTarget, source: string): string[] {
  const failures: string[] = [];
  const mustFlag: ReadonlyArray<{ name: string; code: string }> = [
    { name: "末尾 .click( 真代码", code: "const injected = (page: { click: () => void }) => page.click();" },
    { name: "as any 转义", code: "const injected = (value: unknown) => (value as any).click;" },
    { name: "../ 形态动作模块 import", code: 'import { injected } from "../engine/executor-actions.ts";' },
    { name: "./ 形态动作模块 import", code: 'import { injected } from "./session-driver.ts";' },
    { name: "裸 app/ 形态动作模块 import", code: 'import { injected } from "app/session-driver.ts";' },
  ];
  for (const injection of mustFlag) {
    if (problemsOf(target, `${source}\n${injection.code}\n`).length === 0) {
      failures.push(`负向自测失败：注入 ${injection.name} 没有被判红（网关空转）`);
    }
  }
  // 反方向：末尾纯注释（含动作字样）**不许额外增加**问题——注释剥离失效会让任何正常改动
  // 无辜变红。按"增量"判，不按"绝对非空"判：主扫描本来就红时，不能把既有问题栽给这句注释。
  const baseline = problemsOf(target, source).length;
  const commentTail = "\n// 注释里提到 .click( / page.evaluate( / actOnce，不是动作\n";
  const withComment = problemsOf(target, `${source}${commentTail}`);
  if (withComment.length !== baseline) {
    failures.push(`负向自测失败：末尾纯注释改变了扫描结果（注释剥离失效）：${withComment[baseline] ?? "条数不一致"}`);
  }
  return failures;
}

function main(): number {
  const started = Date.now();
  const problems: string[] = [];
  let scanned = 0;
  for (const rel of TARGETS) {
    const target: ScanTarget = { rel, abs: path.join(REPO, rel) };
    if (!fs.existsSync(target.abs)) {
      problems.push(`${rel}: 扫描目标不存在（网关 fail-closed，不许静默空转）`);
      continue;
    }
    const source = fs.readFileSync(target.abs, "utf8");
    problems.push(...problemsOf(target, source));
    problems.push(...negativeSelfTest(target, source));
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
    `explore-readonly: OK — 扫描 ${String(scanned)} 个文件（${files}；覆盖面 = TARGETS，helper 不在内）；`
    + "动作原语 0 / 类型抹平转义 0 / 动作-决策面值 import 0；"
    + "负向自测 5/5（`.click(` / `as any` / ../ / ./ / 裸 app/ 动作模块 import 均判红）"
    + `+ 误报自证 1/1（末尾纯注释保持绿，${String(elapsed)}ms）`,
  );
  return 0;
}

process.exit(main());
