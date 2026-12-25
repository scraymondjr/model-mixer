// The module dependency graph of server/, shared/ and src/ must stay a DAG. Every relative import counts,
// including `import type`, re-exports and dynamic import(): a type-only cycle is still a design cycle.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";

const ROOT = resolve(import.meta.dirname, "..");
const DIRS = ["server", "shared", "src"];
const EXTS = [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"];

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : walk(full);
    return EXTS.some((x) => e.name.endsWith(x)) && !e.name.endsWith(".d.ts") ? [full] : [];
  });
}

/** Relative module specifiers of a source file (static imports, re-exports, import(), import types, require). */
export function relativeSpecifiers(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, /x$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: string[] = [];
  const add = (n: ts.Node | undefined) => {
    if (n && ts.isStringLiteralLike(n) && n.text.startsWith(".")) out.push(n.text);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier);
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require")))
      add(node.arguments[0]);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** Resolve "./x.js" style specifiers to the real source file (x.ts, x.tsx, x/index.ts, ...). */
function resolveSpecifier(from: string, spec: string): string | null {
  const base = resolve(dirname(from), spec);
  const stem = base.replace(/\.(m?js|jsx)$/, "");
  const candidates = [base, ...EXTS.map((x) => stem + x), ...EXTS.map((x) => join(base, "index" + x))];
  return candidates.find((c) => existsSync(c) && statSync(c).isFile()) ?? null;
}

/** First cycle found (as a list of nodes, first === last), or null when the graph is a DAG. */
export function findCycle(graph: Map<string, string[]>): string[] | null {
  const state = new Map<string, 1 | 2>(); // 1 = on the current path, 2 = finished
  const path: string[] = [];
  const visit = (n: string): string[] | null => {
    state.set(n, 1);
    path.push(n);
    for (const m of graph.get(n) ?? []) {
      if (state.get(m) === 1) return [...path.slice(path.indexOf(m)), m];
      if (!state.has(m)) {
        const c = visit(m);
        if (c) return c;
      }
    }
    path.pop();
    state.set(n, 2);
    return null;
  };
  for (const n of graph.keys()) {
    if (!state.has(n)) {
      const c = visit(n);
      if (c) return c;
    }
  }
  return null;
}

function buildGraph(): { graph: Map<string, string[]>; unresolved: string[] } {
  const graph = new Map<string, string[]>();
  const unresolved: string[] = [];
  for (const file of DIRS.flatMap((d) => walk(join(ROOT, d)))) {
    const deps: string[] = [];
    for (const spec of relativeSpecifiers(file, readFileSync(file, "utf8"))) {
      if (/\.(css|json|svg|png)$/.test(spec)) continue;
      const target = resolveSpecifier(file, spec);
      if (target) deps.push(relative(ROOT, target));
      else unresolved.push(`${relative(ROOT, file)} -> ${spec}`);
    }
    graph.set(relative(ROOT, file), [...new Set(deps)]);
  }
  return { graph, unresolved };
}

test("cycle detector: finds direct, indirect and self cycles; accepts a DAG", () => {
  const g = (o: Record<string, string[]>) => new Map(Object.entries(o));
  assert.equal(findCycle(g({ a: ["b", "c"], b: ["c"], c: [] })), null);
  assert.deepEqual(findCycle(g({ a: ["b"], b: ["a"] })), ["a", "b", "a"]);
  assert.deepEqual(findCycle(g({ a: ["b"], b: ["c"], c: ["d"], d: ["b"] })), ["b", "c", "d", "b"]);
  assert.deepEqual(findCycle(g({ a: ["a"] })), ["a", "a"]);
  // Type-only imports, re-exports and dynamic imports are all edges.
  assert.deepEqual(
    relativeSpecifiers("x.ts", 'import type { A } from "./a.js";\nexport * from "./b.js";\nconst c = await import("./c.js");\ntype D = import("./d.js").D;\nimport fs from "node:fs";\nimport "./e.js";'),
    ["./a.js", "./b.js", "./c.js", "./d.js", "./e.js"],
  );
});

test("the relative import graph of server/, shared/ and src/ is acyclic (type-only imports included)", () => {
  const { graph, unresolved } = buildGraph();
  assert.ok(graph.size > 20, `expected to scan the whole codebase, saw ${graph.size} files`);
  assert.deepEqual(unresolved, [], "every relative import resolves to a source file");
  const cycle = findCycle(graph);
  assert.equal(cycle, null, `import cycle: ${cycle?.join(" -> ")}`);
});
