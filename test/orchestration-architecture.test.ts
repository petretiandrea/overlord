import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import ts from "typescript";

const root = resolve(import.meta.dirname, "../packages/core/src");

async function files(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  return (
    await Promise.all(
      entries.map((entry) =>
        entry.isDirectory()
          ? files(join(directory, entry.name))
          : Promise.resolve(entry.name.endsWith(".ts") ? [join(directory, entry.name)] : []),
      ),
    )
  ).flat();
}

function imports(source: string): string[] {
  const file = ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest, true);
  const result: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      result.push(node.moduleSpecifier.text);
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    )
      result.push(node.argument.literal.text);
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      assert.ok(
        node.arguments[0] && ts.isStringLiteral(node.arguments[0]),
        "Computed module loads forbidden in core",
      );
      result.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return result;
}

test("v2 domain/application dependency graph has no provider, persistence, transport or legacy barrel edges", async () => {
  for (const layer of ["domain", "application"]) {
    for (const file of await files(join(root, layer))) {
      const dependencies = imports(await readFile(file, "utf8"));
      for (const dependency of dependencies) {
        assert.ok(
          dependency.startsWith("."),
          `${relative(root, file)} imports external ${dependency}`,
        );
        const target = relative(root, resolve(dirname(file), dependency)).replaceAll("\\", "/");
        assert.ok(
          target.startsWith("domain/") ||
            (layer === "application" && target.startsWith("application/")),
          `${relative(root, file)} -> ${target} violates dependency direction`,
        );
      }
    }
  }
});

test("import guard recognizes re-exports, dynamic imports and type-only imports", () => {
  assert.deepEqual(
    imports('export * from "./adapter.js"; type T = import("sdk").T; import("runtime");'),
    ["./adapter.js", "sdk", "runtime"],
  );
});
