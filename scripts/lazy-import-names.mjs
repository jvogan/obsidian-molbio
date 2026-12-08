/**
 * Production-only narrowing of deferred imports.
 *
 * esbuild keeps every export of a module that `import("./x")` loads, because
 * the call returns the whole namespace. When a call site provably reads only
 * some names, this plugin points it at a generated module that re-exports
 * just those names, so esbuild drops the exports nothing reads. The module
 * still loads at the same moment and evaluates in the same order: the
 * generated module imports it statically and is itself loaded by the same
 * deferred call.
 *
 * A site is narrowed only when the result is
 * - destructured with plain names (`const { A, B: b } = await import("./x")`),
 *   also through `this.lazyOpen(import("./x"), …)` and `.then(({ A }) => …)`;
 * - bound to a name whose every other use in the enclosing function is a
 *   property read with a plain name (`m.A`, `m?.A`), `!m`, `if (m)` or a
 *   comparison with null or undefined;
 * - read once as `(await import("./x")).A`.
 * Anything else (passing the namespace on, `Promise.all`, a rest element,
 * computed access, a non-relative specifier) keeps the whole namespace. A
 * name the module does not export fails the build.
 */
import ts from "typescript";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const NAMESPACE = "molbio-lazy";
const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
]);

function isNullish(node) {
  return node.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(node) && node.text === "undefined");
}

// Property names read from `binding` inside `scope`, or null when any use is
// something other than a plain property read or a presence check.
function propertyReads(binding, scope) {
  const names = new Set();
  let narrow = true;
  const visit = (node) => {
    if (!narrow) return;
    if (ts.isIdentifier(node) && node.text === binding.text && node !== binding) {
      const parent = node.parent;
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node && ts.isIdentifier(parent.name)) names.add(parent.name.text);
      else if ((ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) && parent.name === node) { /* another object's key */ }
      else if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) { /* presence check */ }
      else if (ts.isIfStatement(parent) && parent.expression === node) { /* presence check */ }
      else if (ts.isBinaryExpression(parent) && COMPARISONS.has(parent.operatorToken.kind)
        && (isNullish(parent.left) || isNullish(parent.right))) { /* presence check */ }
      else narrow = false;
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return narrow ? names : null;
}

function bindingNames(pattern) {
  const names = new Set();
  for (const element of pattern.elements) {
    if (element.dotDotDotToken) return null;
    const key = element.propertyName ?? element.name;
    if (!ts.isIdentifier(key)) return null;
    names.add(key.text);
  }
  return names;
}

// The scope of a declared binding: the nearest block for let and const (a
// switch's case clauses share one), the nearest function for var.
function bindingScope(declaration) {
  const blockScoped = (declaration.parent.flags & ts.NodeFlags.BlockScoped) !== 0;
  let scope = declaration.parent;
  while (scope && !ts.isFunctionLike(scope) && !ts.isSourceFile(scope)
    && !(blockScoped && (ts.isBlock(scope) || ts.isCaseBlock(scope)))) scope = scope.parent;
  return scope;
}

/** Deferred-import sites whose read names are provable, with their specifier spans. */
export function findLazyImportNames(source, fileName = "source.ts") {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true);
  const sites = [];
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text.startsWith(".")) {
      let value = node;
      let parent = value.parent;
      let names = null;
      if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)
        && parent.expression.name.text === "lazyOpen" && parent.arguments[0] === value) {
        value = parent;
        parent = value.parent;
      }
      if (ts.isPropertyAccessExpression(parent) && parent.expression === value && parent.name.text === "then"
        && ts.isCallExpression(parent.parent) && parent.parent.expression === parent) {
        const callback = parent.parent.arguments[0];
        if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) && callback.parameters.length >= 1) {
          const parameter = callback.parameters[0].name;
          if (ts.isObjectBindingPattern(parameter)) names = bindingNames(parameter);
          else if (ts.isIdentifier(parameter)) names = propertyReads(parameter, callback.body);
        }
      } else {
        if (ts.isAwaitExpression(parent)) {
          value = parent;
          parent = value.parent;
        }
        if (ts.isParenthesizedExpression(parent) && ts.isPropertyAccessExpression(parent.parent)
          && parent.parent.expression === parent && ts.isIdentifier(parent.parent.name)) {
          names = new Set([parent.parent.name.text]);
        } else if (ts.isVariableDeclaration(parent) && parent.initializer === value) {
          if (ts.isObjectBindingPattern(parent.name)) names = bindingNames(parent.name);
          else if (ts.isIdentifier(parent.name)) names = propertyReads(parent.name, bindingScope(parent));
        }
      }
      if (names?.size) {
        const specifier = node.arguments[0];
        sites.push({ start: specifier.getStart(file), end: specifier.getEnd(), specifier: specifier.text, names: [...names].sort() });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return sites;
}

/** Point each provable site at a generated module that re-exports its names. */
export function rewriteLazyImports(source, fileName) {
  const sites = findLazyImportNames(source, fileName);
  let code = source;
  for (const site of [...sites].sort((left, right) => right.start - left.start)) {
    const target = resolve(dirname(fileName), site.specifier);
    code = code.slice(0, site.start) + JSON.stringify(`${NAMESPACE}:${target}|${site.names.join(",")}`) + code.slice(site.end);
  }
  return { code, sites };
}

/**
 * esbuild plugin for main.ts and src/. `transform(code, path)` runs after the
 * rewrite on src/ files the plugin returns, so the static CSS minifier still
 * applies to them.
 */
export function lazyImportNamesPlugin({ transform } = {}) {
  return {
    name: "molbio-lazy-import-names",
    setup(build) {
      build.onLoad({ filter: /\.ts$/, namespace: "file" }, async (args) => {
        const normalized = args.path.replace(/\\/g, "/");
        const inSrc = normalized.includes("/src/");
        if (!inSrc && !normalized.endsWith("/main.ts")) return undefined;
        const source = readFileSync(args.path, "utf8");
        if (!source.includes("import(")) return undefined;
        const { code, sites } = rewriteLazyImports(source, args.path);
        if (!sites.length) return undefined;
        return { contents: inSrc && transform ? (await transform(code, args.path)).code : code, loader: "ts", watchFiles: [args.path] };
      });
      build.onResolve({ filter: new RegExp(`^${NAMESPACE}:`) }, (args) => ({ path: args.path.slice(NAMESPACE.length + 1), namespace: NAMESPACE }));
      build.onLoad({ filter: /.*/, namespace: NAMESPACE }, (args) => {
        const split = args.path.lastIndexOf("|");
        const target = args.path.slice(0, split);
        return {
          contents: `export { ${args.path.slice(split + 1).split(",").join(", ")} } from ${JSON.stringify(target)};`,
          loader: "js",
          resolveDir: dirname(target),
        };
      });
    },
  };
}
