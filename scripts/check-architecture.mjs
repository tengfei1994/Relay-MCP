// Check static module edges. Lazy imports and type-only declarations do not
// participate in initialization. TypeScript checks unresolved imports separately.
import ts from "typescript";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const label = file => relative(root, file).split(sep).join("/");
const errors = new Set();
const graph = new Map();
const options = { moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.ReactJSX };

for (const dir of ["src", "frontend/src"]) {
  for (const file of ts.sys.readDirectory(resolve(root, dir), [".ts", ".tsx"])) {
    if (file.endsWith(".d.ts")) continue;
    const source = ts.createSourceFile(file, ts.sys.readFile(file), ts.ScriptTarget.Latest);
    const from = label(file);
    if (/^src\/server\/routes\/knowledge(?:\.ts|\/)/.test(from)) {
      function checkKnowledgeAccess(node) {
        if (ts.isPropertyAccessExpression(node) && ts.isPropertyAccessExpression(node.expression)
          && node.expression.name.text === "db" && ["prepare", "transaction", "exec"].includes(node.name.text)) {
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
          errors.add(`Move Knowledge database operations to src/knowledge: ${from}:${line}`);
        }
        ts.forEachChild(node, checkKnowledgeAccess);
      }
      checkKnowledgeAccess(source);
    }
    const edges = new Set();
    graph.set(from, edges);
    for (const node of source.statements) {
      if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
      if (node.isTypeOnly || node.importClause?.isTypeOnly) continue;
      const names = node.importClause?.namedBindings ?? node.exportClause;
      if (!node.importClause?.name && names?.elements?.length && names.elements.every(n => n.isTypeOnly)) continue;
      const specifier = node.moduleSpecifier?.text;
      if (!specifier?.startsWith(".")) continue;
      const target = ts.resolveModuleName(specifier, file, options, ts.sys).resolvedModule;
      if (!target || target.resolvedFileName.endsWith(".d.ts")) continue;
      const to = label(target.resolvedFileName);
      edges.add(to);
      if (from.startsWith("src/shared/") && to.startsWith("src/knowledge/")) {
        errors.add("Shared code imports Knowledge: " + from + " -> " + to);
      }
      if (to === "frontend/src/App.tsx" && from !== "frontend/src/main.tsx") {
        errors.add("Import shared state from context, not App: " + from);
      }
      if (/^src\/(knowledge|shared)\//.test(from) && /^src\/(server|mcp)\//.test(to)) {
        errors.add("Domain imports transport: " + from + " -> " + to);
      }
    }
  }
}

const visited = new Set();
const stack = [];
function visit(file) {
  const start = stack.indexOf(file);
  if (start !== -1) {
    errors.add("Static cycle: " + [...stack.slice(start), file].join(" -> "));
    return;
  }
  if (visited.has(file)) return;
  visited.add(file);
  stack.push(file);
  for (const next of graph.get(file) ?? []) visit(next);
  stack.pop();
}
for (const file of graph.keys()) visit(file);
console.log("Architecture check: %d TypeScript modules, %d violations", graph.size, errors.size);
for (const error of errors) console.error(error);
if (errors.size) process.exitCode = 1;
