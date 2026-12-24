// React needs the same hooks in the same order on every render. A hook below an
// early return changes the count when that return is taken, and React then
// unmounts the whole page: an expired session showed an empty sign-in page.

import { expect, test } from "bun:test";
import { Glob } from "bun";
import { join } from "node:path";
import ts from "typescript";

const SRC = join(import.meta.dir, "../admin/src");
const HOOK = /^use[A-Z]/;

type Fn = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;
const isFn = (n: ts.Node): n is Fn => ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n);

function nameOf(fn: Fn): string {
  if (fn.name) return fn.name.text;
  let p: ts.Node = fn.parent;
  while (ts.isCallExpression(p)) p = p.parent; // memo(...), forwardRef(...)
  return ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) ? p.name.text : "";
}

/** Hook calls that some render of a component or hook can skip, as "line name". */
function skippableHooks(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  const check = (fn: Fn) => {
    if (!fn.body || !ts.isBlock(fn.body)) return;
    let returned = false;
    for (const st of fn.body.statements) {
      let returns = false;
      const walk = (n: ts.Node, branch: boolean) => {
        if (isFn(n)) return;
        if (ts.isReturnStatement(n)) returns = true;
        if (ts.isCallExpression(n)) {
          const callee = ts.isPropertyAccessExpression(n.expression) ? n.expression.name : n.expression;
          if (ts.isIdentifier(callee) && HOOK.test(callee.text) && (returned || branch)) {
            out.push(`${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${callee.text}`);
          }
        }
        ts.forEachChild(n, (c) => walk(c, branch || (ts.isIfStatement(n) && c !== n.expression) || ts.isIterationStatement(n, false)));
      };
      walk(st, false);
      returned ||= returns;
    }
  };
  const visit = (n: ts.Node) => {
    if (isFn(n) && /^([A-Z]|use[A-Z])/.test(nameOf(n))) check(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

test("the check finds a hook below an early return and inside a branch", () => {
  expect(skippableHooks("a.tsx", "function A(){ const x = useOne();\n if (x) return null;\n const y = useTwo(); return y; }")).toEqual(["3 useTwo"]);
  expect(skippableHooks("a.tsx", "const B = memo(() => {\n if (x) { useOne(); }\n return null; })")).toEqual(["2 useOne"]);
  expect(skippableHooks("a.tsx", "function C(){ const y = useOne(() => { return 1; }); useTwo(); return y; }")).toEqual([]);
});

test("no admin page can skip a hook", async () => {
  const bad: string[] = [];
  for await (const f of new Glob("**/*.{ts,tsx}").scan(SRC)) {
    for (const hit of skippableHooks(f, await Bun.file(join(SRC, f)).text())) bad.push(`${f}:${hit}`);
  }
  expect(bad.sort()).toEqual([]);
});
