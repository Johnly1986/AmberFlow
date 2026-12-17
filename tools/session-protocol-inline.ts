/**
 * 会话协议解释器的**同层零依赖源内联**辅助（生成器 / 漂移守卫 / 离线 lane 共用）。
 *
 * 解释器核心 `session-protocol-interpreter.ts` 允许 import 一个白名单相对源
 * `./session-protocol-interpreter-model.ts`（类型 + 错误边界模型）；生成物把两源按
 * model → core 顺序内联成单文件，逐字嵌入桥生成物。本模块负责：
 *   1. 内联（剥离白名单相对 import，保留声明）；
 *   2. 零外部依赖/语法诊断：两源分别过 TS 语法诊断，只允许白名单相对 import，
 *      禁 import()/require()/process；内联产物不得残留任何 import；
 *   3. 给生成器/漂移/`verify:session-protocol` 提供同一份内联源与 digest 输入。
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

export const INTERPRETER_MODEL_REL = "src/support/session-protocol-interpreter-model.ts";
export const INTERPRETER_MAIN_REL = "src/support/session-protocol-interpreter.ts";
/** 唯一允许从解释器核心 import 的相对源（相对核心文件）；扩围须同步改这里与文档。 */
export const INTERPRETER_SOURCE_WHITELIST = ["./session-protocol-interpreter-model.ts"] as const;
/** 解释器零依赖源的固定内联顺序（被依赖源在前；新增白名单源时按依赖拓扑登记）。 */
export const INTERPRETER_SOURCE_ORDER = [INTERPRETER_MODEL_REL, INTERPRETER_MAIN_REL] as const;

const syntaxProblems = (source: string, label: string): string[] => {
  const transcoded = ts.transpileModule(source, {
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
  const out: string[] = [];
  for (const diagnostic of transcoded.diagnostics ?? []) {
    if (diagnostic.category === ts.DiagnosticCategory.Error) {
      out.push(`${label}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`);
    }
  }
  return out;
};

const stripWhitelistedImports = (
  source: string,
  label: string,
  allowedImports: readonly string[],
): { source: string; problems: string[] } => {
  const problems: string[] = [];
  const sourceFile = ts.createSourceFile(label, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const ranges: Array<[number, number]> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const spec = node.moduleSpecifier;
      if (ts.isStringLiteral(spec) && allowedImports.includes(spec.text)) {
        ranges.push([node.getFullStart(), node.getEnd()]);
      } else {
        const text = ts.isStringLiteral(spec) ? spec.text : spec.getText(sourceFile);
        problems.push(`${label}: 解释器零依赖源只允许白名单相对 import（${allowedImports.join(", ")}），发现 ${JSON.stringify(text)}`);
      }
    } else if (ts.isImportEqualsDeclaration(node)) {
      problems.push(`${label}: 解释器零依赖源不得使用 import = 语法`);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      const text = ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : node.moduleSpecifier.getText(sourceFile);
      problems.push(`${label}: 解释器零依赖源不得 re-export 外部模块（${JSON.stringify(text)}）；请用本地 export`);
    } else if (ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      problems.push(`${label}: 零依赖模块不得使用 import()/require()`);
    } else if (ts.isIdentifier(node) && (node.text === "process" || node.text === "require")) {
      problems.push(`${label}: 零依赖模块不得读取进程/环境`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  let stripped = source;
  for (const [start, end] of [...ranges].sort((a, b) => b[0] - a[0])) {
    stripped = stripped.slice(0, start) + stripped.slice(end);
  }
  return { source: stripped, problems };
};

/**
 * 单源零依赖诊断（语法 + 禁外部 import/require/process + 禁 re-export 外部模块）。
 * 默认 `allowedImports=[]`（生成物/投影源/模型源）；核心源传入白名单。
 */
export function zeroDepSourceProblems(
  source: string,
  label: string,
  allowedImports: readonly string[] = [],
): string[] {
  return [
    ...syntaxProblems(source, label),
    ...stripWhitelistedImports(source, label, allowedImports).problems,
  ];
}

/**
 * 读取并按 model → core 顺序内联解释器两源；返回内联源与全部自检问题。
 * `problems` 为空 = 两源零依赖/语法/白名单 import 均通过，且内联产物无 import。
 */
export function readInterpreterInlined(repoRoot: string): { source: string; problems: string[] } {
  const problems: string[] = [];
  const read = (rel: string): string | undefined => {
    const file = path.join(repoRoot, rel);
    if (!fs.existsSync(file)) {
      problems.push(`${rel}: 缺失（解释器拆分源未找到）`);
      return undefined;
    }
    return fs.readFileSync(file, "utf8");
  };
  const perSource = INTERPRETER_SOURCE_ORDER.map((rel) => {
    const text = read(rel);
    if (text === undefined) return { rel, stripped: "", problems: [] as string[] };
    const allowed = rel === INTERPRETER_MAIN_REL ? INTERPRETER_SOURCE_WHITELIST : [];
    const stripped = stripWhitelistedImports(text, rel, allowed);
    return { rel, stripped: stripped.source, problems: [...syntaxProblems(text, rel), ...stripped.problems] };
  });
  for (const entry of perSource) problems.push(...entry.problems);
  const source = perSource.map((entry) => entry.stripped.replace(/^\n+/, "").trimEnd()).join("\n\n");
  // 内联产物不得残留任何 import / re-export / process / require（白名单已在上面剥离）。
  problems.push(...inlinedInterpreterProblems(source));
  return { source, problems };
}

/** 内联产物专项零点检查（生成器/桥生成物；不含源白名单 import 允许）。 */
export function inlinedInterpreterProblems(source: string): string[] {
  return [
    ...syntaxProblems(source, "inlined-interpreter"),
    ...stripWhitelistedImports(source, "inlined-interpreter", []).problems,
  ];
}
