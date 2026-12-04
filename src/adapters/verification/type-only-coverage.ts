import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

// Load the compiler before node:test starts timing individual assertions.
const ts = createRequire(import.meta.url)('typescript') as typeof import('typescript');

interface CoverageSourceDependencies {
  readSource(_file: string): string | undefined;
  emitsRuntimeCode(_source: string, _file: string): boolean;
}

function emitsRuntimeCode(source: string, file: string): boolean {
  const emitted = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext, removeComments: true },
    fileName: file,
  }).outputText.trim();
  return emitted !== '' && emitted !== 'export {};';
}

/** Everything that depends on the compiler's erasure rules uses the emit fallback. */
function definitelyEmitsStatement(statement: import('typescript').Statement): boolean {
  if (ts.isImportDeclaration(statement)) { return statement.importClause === undefined; }
  if (ts.isFunctionDeclaration(statement) && !statement.body) { return false; }
  if (!(ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isVariableStatement(statement))) { return false; }
  return statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DeclareKeyword) !== true;
}

const defaultDependencies: CoverageSourceDependencies = {
  readSource: file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined,
  emitsRuntimeCode,
};

function isErasedTypeSyntax(node: import('typescript').Node): boolean {
  return ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)
    || (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly === true)
    || (ts.isExportDeclaration(node) && node.isTypeOnly);
}

/** Normalize include-all coverage using the same source and AST for both decisions. */
export function normalizeTypeScriptCoverage(
  lcov: string,
  rootDir: string,
  { readSource, emitsRuntimeCode }: Partial<CoverageSourceDependencies> = defaultDependencies,
): string {
  const root = path.resolve(rootDir);
  const read = readSource ?? defaultDependencies.readSource;
  const emits = emitsRuntimeCode ?? defaultDependencies.emitsRuntimeCode;
  const records: string[] = [];
  for (const record of lcov.split('end_of_record')) {
    const source = /^SF:(.+)$/m.exec(record)?.[1];
    if (!source?.endsWith('.ts')) { records.push(record); continue; }
    const file = path.resolve(root, source);
    if (!file.startsWith(`${root}${path.sep}`)) { records.push(record); continue; }
    const contents = read(file);
    if (contents === undefined) { records.push(record); continue; }
    const ast = ts.createSourceFile(file, contents, ts.ScriptTarget.Latest);
    const definitelyEmits = !ast.isDeclarationFile && ast.statements.some(definitelyEmitsStatement);
    if (definitelyEmits || emits(contents, file)) { records.push(normalizeRecord(record, ast)); }
  }
  return records.join('end_of_record');
}

function normalizeRecord(record: string, ast: import('typescript').SourceFile): string {
  const tokenLines = new Uint8Array(ast.getLineStarts().length + 1);
  function visit(node: import('typescript').Node): void {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) { return; }
    // Mixed modules retain runtime coverage, but type annotations and explicit
    // type imports/exports cannot execute. Keep value imports and enums.
    if (isErasedTypeSyntax(node)) { return; }
    // Local export lists have no executable expression. Re-exports can load
    // another module, so retain those along with imports and runtime code.
    if (ts.isExportDeclaration(node) && !node.moduleSpecifier) { return; }
    const children = node.getChildren(ast);
    if (children.length) {
      for (const child of children) { visit(child); }
      return;
    }
    if (node.kind === ts.SyntaxKind.EndOfFileToken || node.kind === ts.SyntaxKind.SyntaxList) { return; }
    const start = node.getStart(ast);
    const first = ast.getLineAndCharacterOfPosition(start).line + 1;
    const last = ast.getLineAndCharacterOfPosition(Math.max(start, node.end - 1)).line + 1;
    tokenLines.fill(1, first, last + 1);
  }
  visit(ast);
  let found = 0;
  let hit = 0;
  const lines = record.split('\n').filter(line => {
    if (/^(LF|LH):/.test(line)) { return false; }
    const entry = /^DA:(\d+),(\d+)/.exec(line);
    if (!entry) { return true; }
    if (!tokenLines[Number(entry[1])]) { return false; }
    found += 1;
    if (Number(entry[2]) > 0) { hit += 1; }
    return true;
  });
  return lines.join('\n').trimEnd() + `\nLF:${found}\nLH:${hit}\n`;
}
