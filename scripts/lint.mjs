import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const root = path.resolve("src");
const violations = [];

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function checkFile(filePath, sourceText) {
  const sf = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const rel = path.relative(process.cwd(), filePath);
  const report = (node, reason) => {
    const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    violations.push(`${rel}:${line + 1}:${character + 1}  no-use-effect: ${reason}`);
  };

  // The whole effect-hook family is forbidden: the layout / insertion variants are the same escape hatch.
  const FORBIDDEN = new Set(["useEffect", "useLayoutEffect", "useInsertionEffect"]);

  function visit(node) {
    if (ts.isImportSpecifier(node)) {
      const imported = (node.propertyName ?? node.name).text;
      if (FORBIDDEN.has(imported)) report(node, `importing ${imported} is forbidden`);
    } else if (ts.isPropertyAccessExpression(node) && FORBIDDEN.has(node.name.text)) {
      report(node, `accessing .${node.name.text} is forbidden`);
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteral(node.argumentExpression) &&
      FORBIDDEN.has(node.argumentExpression.text)
    ) {
      report(node, `indexing ['${node.argumentExpression.text}'] is forbidden`);
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && FORBIDDEN.has(node.expression.text)) {
      report(node, `calling ${node.expression.text}() is forbidden`);
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
}

for (const file of walkFiles(root)) {
  checkFile(file, fs.readFileSync(file, "utf8"));
}

if (violations.length > 0) {
  console.error("Lint failed:\n" + violations.join("\n"));
  process.exit(1);
}
console.log("Lint passed (no useEffect / useLayoutEffect / useInsertionEffect in src/).");
