/**
 * Production-only compaction for literal CSS embedded in TypeScript views.
 *
 * This recognizes a small AST-defined surface: `const` bindings
 * named css/styles, and direct `style.textContent = <literal>` sinks. Tagged
 * templates, interpolated templates, runtime concatenation, and every other
 * text assignment remain byte-for-byte source input.
 */
import esbuild from "esbuild";
import ts from "typescript";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// These are the documented literal-style bindings used by MolBio's scoped
// modal injectors. Do not broaden this heuristic to arbitrary `*Css` data.
const STATIC_CSS_BINDINGS = new Set(["css", "styles", "scopedCss", "scopedStyles"]);
const CSS_TARGET = "chrome114";

/** Return AST locations for the literal CSS forms this build transform owns. */
export function findStaticCssLiterals(source, fileName = "source.ts") {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true);
  const candidates = [];
  const seen = new Set();

  const add = (node, kind) => {
    if (!node) return;
    if (!ts.isNoSubstitutionTemplateLiteral(node) && !ts.isStringLiteral(node)) return;
    const start = node.getStart(file);
    const end = node.getEnd();
    const key = `${start}:${end}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ start, end, css: node.text, kind });
  };

  const visit = (node) => {
    if (ts.isVariableStatement(node) && (node.declarationList.flags & ts.NodeFlags.Const) !== 0) {
      for (const declaration of node.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && STATIC_CSS_BINDINGS.has(declaration.name.text)) {
          add(declaration.initializer, "const");
        }
      }
    }
    if (
      ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && isExplicitCssTextContentSink(node.left)
    ) {
      add(node.right, "style-text-content");
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return candidates.sort((left, right) => left.start - right.start);
}

/** Minify only the literals returned by {@link findStaticCssLiterals}. */
export async function minifyStaticCssSource(source, fileName = "source.ts") {
  const candidates = findStaticCssLiterals(source, fileName);
  const replacements = await Promise.all(candidates.map(async (candidate) => {
    const result = await esbuild.transform(candidate.css, {
      loader: "css",
      minify: true,
      target: CSS_TARGET,
      legalComments: "inline",
    });
    if (result.warnings.length > 0) {
      const diagnostics = result.warnings.map((warning) => warning.text).join("; ");
      throw new Error(`Refusing to minify CSS literal with esbuild warnings in ${fileName}: ${diagnostics}`);
    }
    // JSON string literals preserve the cooked NoSubstitutionTemplateLiteral
    // value without risking a backtick or `${` becoming executable syntax.
    return { ...candidate, replacement: JSON.stringify(result.code.trim()) };
  }));
  let code = source;
  for (const replacement of [...replacements].sort((left, right) => right.start - left.start)) {
    code = `${code.slice(0, replacement.start)}${replacement.replacement}${code.slice(replacement.end)}`;
  }
  return {
    code,
    changed: code !== source,
    candidates: replacements.map(({ start, end, kind, css, replacement }) => ({
      start,
      end,
      kind,
      sourceBytes: Buffer.byteLength(css),
      outputBytes: Buffer.byteLength(replacement),
    })),
  };
}

export function staticCssMinifierPlugin() {
  return {
    name: "molbio-static-css-minifier",
    setup(build) {
      build.onLoad({ filter: /\.tsx?$/, namespace: "file" }, async (args) => {
        const normalized = args.path.replace(/\\/g, "/");
        if (!normalized.includes("/src/")) return undefined;
        const source = readFileSync(args.path, "utf8");
        const transformed = await minifyStaticCssSource(source, args.path);
        if (!transformed.changed) return undefined;
        return {
          contents: transformed.code,
          loader: args.path.endsWith(".tsx") ? "tsx" : "ts",
          watchFiles: [args.path],
        };
      });
    },
  };
}

function isExplicitCssTextContentSink(node) {
  if (!ts.isPropertyAccessExpression(node) || node.name.text !== "textContent") return false;
  // `style.textContent =` is an explicit stylesheet sink. `this.styleEl` and
  // `element.style` are equally explicit; arbitrary `textContent` is not.
  if (ts.isIdentifier(node.expression)) return /(?:style|styleEl)$/i.test(node.expression.text);
  return ts.isPropertyAccessExpression(node.expression)
    && /(?:style|styleEl)$/i.test(node.expression.name.text);
}

function collectTypeScriptFiles(input, files) {
  const resolved = resolve(input);
  const entries = readdirSync(resolved, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(resolved, entry.name);
    if (entry.isDirectory()) collectTypeScriptFiles(path, files);
    else if (entry.isFile() && /\.tsx?$/.test(entry.name)) files.push(path);
  }
}

async function main(argv) {
  if (argv[0] !== "--report") return;
  const files = [];
  for (const input of argv.slice(1)) collectTypeScriptFiles(input, files);
  const rows = [];
  for (const file of files.sort()) {
    const source = readFileSync(file, "utf8");
    const result = await minifyStaticCssSource(source, file);
    if (!result.changed) continue;
    rows.push({
      file,
      literals: result.candidates.length,
      sourceBytes: Buffer.byteLength(source),
      outputBytes: Buffer.byteLength(result.code),
      savedBytes: Buffer.byteLength(source) - Buffer.byteLength(result.code),
    });
  }
  const total = rows.reduce((sum, row) => sum + row.savedBytes, 0);
  process.stdout.write(`${JSON.stringify({ files: rows, totalSavedBytes: total }, null, 2)}\n`);
}

if (import.meta.url === new URL(process.argv[1], "file:").href) {
  await main(process.argv.slice(2));
}
