#!/usr/bin/env node
/**
 * lint-a11y-labels.mjs
 *
 * A pragmatic static analyzer that scans `src/view/` for the most common
 * accessibility-label gaps:
 *
 *   1. <button> elements created with no aria-label, no title, AND no
 *      visible text content (the SR has nothing to announce).
 *   2. <input type="range"> sliders without aria-valuetext (SR users
 *      hear bare numbers like "60" instead of "60 °C" or "8 kb").
 *   3. `setAttribute("role", "<gridcell|button|status|…>")` calls that
 *      do not also set aria-label or aria-labelledby (named roles need
 *      an accessible name).
 *
 * The script intentionally errs on the side of false positives — it cannot
 * resolve cross-function `setAttribute` calls — so each finding is printed
 * with a file:line and a one-line snippet so a person can spot-check it.
 *
 * Run:   node scripts/lint-a11y-labels.mjs
 *
 * Exit code:
 *   0 = clean
 *   1 = at least one finding (or an internal error)
 *
 * The script reads files synchronously from `src/view/` (default). Pass
 * `--root <dir>` to scan a different tree. Pass `--json` to emit a JSON
 * report on stdout (used by tests).
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, "..");

// ── CLI ────────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
let scanRoot = resolve(repoRoot, "src/view");
let emitJson = false;
let allowlistPath = resolve(repoRoot, "scripts/lint-a11y-allowlist.json");

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--root" && argv[i + 1]) {
    scanRoot = resolve(repoRoot, argv[++i]);
  } else if (a === "--json") {
    emitJson = true;
  } else if (a === "--allowlist" && argv[i + 1]) {
    allowlistPath = resolve(repoRoot, argv[++i]);
  } else if (a === "--help" || a === "-h") {
    console.log("Usage: lint-a11y-labels.mjs [--root <dir>] [--json] [--allowlist <path>]");
    process.exit(0);
  }
}

// ── Allowlist (intentional exceptions) ──────────────────────────────────────

/**
 * Some buttons are intentionally icon-only with aria-hidden text, OR are
 * driven by `setIcon()` which writes an SVG child after construction, OR
 * the SR name is composed dynamically. The allowlist is a JSON map from
 * `relativePath` → list of substrings; any finding whose code snippet
 * contains an allowlisted substring is suppressed.
 *
 * Keeping this as a flat list of substrings (vs. line numbers) means the
 * allowlist survives unrelated edits that shift line numbers.
 */
let allowlist = {};
try {
  const raw = readFileSync(allowlistPath, "utf8");
  allowlist = JSON.parse(raw);
} catch {
  // No allowlist file — that's fine, treat as empty.
  allowlist = {};
}

function isAllowlisted(relPath, snippet) {
  const entry = allowlist[relPath];
  if (!Array.isArray(entry)) return false;
  return entry.some((needle) => snippet.includes(needle));
}

// ── Walker ──────────────────────────────────────────────────────────────────

/** @returns {string[]} */
function listTsFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".")) continue;
    const full = join(dir, name);
    const s = statSync(full);
    if (s.isDirectory()) {
      out.push(...listTsFiles(full));
    } else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

// ── Per-file scan ───────────────────────────────────────────────────────────

/**
 * Heuristic patterns. Each pattern returns an array of `{ line, snippet }`
 * findings for the given file.
 */
// Shared key matchers. The codebase uses three syntactic forms for HTML
// attributes:
//   1. object-form attr: { "aria-label": "…" }           ← quoted key + colon
//   2. object-form attr: { ariaLabel: "…" }              ← unquoted (rare)
//   3. setAttribute("aria-label", "…")                   ← runtime call
// The matchers below accept all three. We do NOT try to validate the value
// expression — any RHS counts because we trust the developer wouldn't write
// `aria-label: undefined` deliberately.
//
// Note about quoting: an object key like `"aria-label":` has a closing `"`
// immediately after the identifier. The pattern `["']?\s*[:=]` allows that
// optional closing quote between the key and the punctuator.
const KEY_BEFORE_VALUE = String.raw`["']?\s*[:=]`;

function ariaLabelOrLabelledByRegex() {
  return new RegExp(
    `aria-label${KEY_BEFORE_VALUE}` +
      `|aria-labelledby${KEY_BEFORE_VALUE}` +
      `|setAttribute\\(\\s*["'](?:aria-label|aria-labelledby)["']`,
  );
}

function hasSvgAccessibleLabelFor(window, target) {
  if (!target) return false;
  // This helper writes a referenced SVG name. Match its actual first argument
  // so naming a neighboring glyph cannot hide an unnamed control. Comments
  // and the clearSvgAccessibleLabel teardown helper are not naming evidence.
  const code = window.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
  const callRe = /^\s*setSvgAccessibleLabel\s*\(\s*([\w$]+(?:\s*\.\s*[\w$]+)*)\s*,/gm;
  return [...code.matchAll(callRe)].some((match) =>
    match[1].replace(/\s/g, "") === target.replace(/\s/g, "")
  );
}

function titleAttrRegex() {
  return new RegExp(
    `\\btitle${KEY_BEFORE_VALUE}` +
      `|setAttribute\\(\\s*["']title["']` +
      `|\\.title\\s*=`,
  );
}

function ariaValueTextRegex() {
  return new RegExp(
    `aria-valuetext${KEY_BEFORE_VALUE}` +
      `|setAttribute\\(\\s*["']aria-valuetext["']`,
  );
}

function textOnButtonRegex() {
  // Captures the most common ways a label arrives on a button:
  //   text: "Foo" / text: someVar         (object-form, value form unrestricted)
  //   .textContent = …
  //   setText("Foo")  / appendText("Foo")
  //   innerText = …
  //   .createSpan({ text: … })            ← nested label span
  //   .createEl("strong"/"span"/"div", { text: … })
  //   setIcon(...)                         ← icon-only buttons (aria-label
  //                                         is usually set separately)
  return new RegExp(
    `\\btext\\s*["']?\\s*:` +
      `|\\.textContent\\s*=` +
      `|setText\\s*\\(` +
      `|appendText\\s*\\(` +
      `|innerText\\s*=` +
      // any createSpan / createDiv / createEl with a text: key inside
      `|createSpan\\(\\s*\\{[^}]*\\btext\\b` +
      `|createDiv\\(\\s*\\{[^}]*\\btext\\b` +
      `|createEl\\([^)]*\\btext\\s*["']?\\s*:` +
      `|setIcon\\(`,
  );
}

const patterns = [
  {
    id: "button-no-name",
    label: "<button> without aria-label / title / visible text",
    detect(text, relPath) {
      const findings = [];
      const lines = text.split("\n");
      // Match createElement("button") and createEl("button", ...) call sites
      // (incl. the `createEl<HTMLButtonElement>("button"` generic form).
      const buttonRe = /createElement\(\s*["']button["']|createEl(?:<[^>]+>)?\(\s*["']button["']/;
      const ariaLabelRe = ariaLabelOrLabelledByRegex();
      const textRe = textOnButtonRegex();
      const titleRe = titleAttrRegex();
      const ariaHiddenRe = /aria-hidden["']?\s*[:=]\s*["`]?true/;
      for (let i = 0; i < lines.length; i++) {
        const lineStripped = lines[i].trim();
        // Skip comment-only lines (asterisk-led JSDoc / `//` lines that just
        // happen to mention `createEl("button"`).
        if (/^\s*(?:\*|\/\/)/.test(lines[i])) continue;
        if (!buttonRe.test(lines[i])) continue;
        // Read a wide window so we can see chained `.setAttribute("aria-label", …)`
        // / `btn.textContent = …` / object-form attr: { aria-label: … } /
        // child elements that carry the visible label. 60 lines covers the
        // welcome-modal pattern of "create button, then build a textWrap
        // sibling with the title".
        const window = lines.slice(i, Math.min(lines.length, i + 60)).join("\n");
        if (ariaLabelRe.test(window)) continue;
        if (textRe.test(window)) continue;
        // A button with title is OK for sighted users; SR fallback uses
        // accessible-name calc that consults title last.
        if (titleRe.test(window)) continue;
        if (ariaHiddenRe.test(window)) continue;
        if (isAllowlisted(relPath, lineStripped)) continue;
        findings.push({ line: i + 1, snippet: lineStripped });
      }
      return findings;
    },
  },
  {
    id: "range-no-valuetext",
    label: "<input type=\"range\"> without aria-valuetext",
    detect(text, relPath) {
      const findings = [];
      const lines = text.split("\n");
      const rangeRe = /type\s*[:=]\s*["']range["']/;
      const valueRe = ariaValueTextRegex();
      for (let i = 0; i < lines.length; i++) {
        if (!rangeRe.test(lines[i])) continue;
        // Range inputs are constructed in three idioms here:
        //   1. createEl("input", { attr: { type: "range", ..., "aria-valuetext": … } })
        //   2. attr: { type: "range" } followed by .setAttribute("aria-valuetext", …)
        //   3. sliderQ.type = "range"; …; sliderQ.setAttribute("aria-valuetext", …)
        // Scan a wide window (40 lines) so all three idioms are covered.
        const window = lines.slice(Math.max(0, i - 6), Math.min(lines.length, i + 40)).join("\n");
        if (valueRe.test(window)) continue;
        const snippet = lines[i].trim();
        if (isAllowlisted(relPath, snippet)) continue;
        findings.push({ line: i + 1, snippet });
      }
      return findings;
    },
  },
  {
    id: "role-no-name",
    label: "setAttribute(\"role\", …) without aria-label / aria-labelledby",
    detect(text, relPath) {
      const findings = [];
      const lines = text.split("\n");
      const roleRe = /setAttribute\(\s*["']role["']\s*,\s*["'](button|gridcell|status|alert|tab|tabpanel|tooltip|combobox|listbox|tree|treeitem|slider|spinbutton|switch)["']\s*\)/;
      const ariaLabelRe = ariaLabelOrLabelledByRegex();
      const ariaLabelByCreateRe = /createEl[^)]*aria-label/;
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(roleRe);
        if (!m) continue;
        // Some roles imply a live region whose content IS the announcement,
        // OR are decorative — skip those.
        if (m[1] === "status" || m[1] === "alert" || m[1] === "tooltip") continue;
        // Look both backwards (e.g. element was created with aria-label set
        // in the attr: { … } object literal) and forwards (later
        // setAttribute call) — wide enough to span multi-line ternary
        // aria-label expressions seen in inventory + provenance modals.
        const window = lines.slice(Math.max(0, i - 16), Math.min(lines.length, i + 24)).join("\n");
        if (ariaLabelRe.test(window)) continue;
        if (ariaLabelByCreateRe.test(window)) continue;
        const target = lines[i].slice(0, m.index).match(/([\w$]+(?:\s*\.\s*[\w$]+)*)\.\s*$/)?.[1];
        if (hasSvgAccessibleLabelFor(window, target)) continue;
        // The named role might also derive its accessible name from visible
        // text content (e.g. role="button" on <summary> with a label inside).
        // Treat textContent / setText calls as sufficient.
        if (textOnButtonRegex().test(window)) continue;
        const snippet = lines[i].trim();
        if (isAllowlisted(relPath, snippet)) continue;
        findings.push({ line: i + 1, snippet, role: m[1] });
      }
      return findings;
    },
  },
];

// ── Main ────────────────────────────────────────────────────────────────────

function main() {
  const files = listTsFiles(scanRoot);
  /** @type {{file: string, perPattern: Record<string, {line:number,snippet:string,role?:string}[]>}[]} */
  const report = [];
  let totalFindings = 0;

  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const relPath = relative(repoRoot, file);
    const perPattern = {};
    let count = 0;
    for (const pattern of patterns) {
      const findings = pattern.detect(text, relPath);
      if (findings.length > 0) {
        perPattern[pattern.id] = findings;
        count += findings.length;
      }
    }
    report.push({ file: relPath, perPattern, count });
    totalFindings += count;
  }

  if (emitJson) {
    process.stdout.write(JSON.stringify({ totalFindings, report }, null, 2) + "\n");
    process.exit(totalFindings === 0 ? 0 : 1);
  }

  // Pretty pass/fail per file with a final summary.
  let passFiles = 0;
  let failFiles = 0;
  for (const entry of report) {
    if (entry.count === 0) {
      passFiles++;
      console.log(`PASS  ${entry.file}`);
      continue;
    }
    failFiles++;
    console.log(`FAIL  ${entry.file}  (${entry.count} finding${entry.count === 1 ? "" : "s"})`);
    for (const pattern of patterns) {
      const findings = entry.perPattern[pattern.id];
      if (!findings || findings.length === 0) continue;
      console.log(`        ${pattern.label}`);
      for (const f of findings) {
        const head = f.role ? `[role=${f.role}] ` : "";
        console.log(`          ${entry.file}:${f.line}: ${head}${f.snippet}`);
      }
    }
  }
  console.log("");
  console.log(
    `a11y-lint: scanned ${files.length} file(s) under ${relative(repoRoot, scanRoot)}; ${passFiles} pass, ${failFiles} fail, ${totalFindings} total finding(s).`,
  );
  if (totalFindings === 0) {
    console.log("a11y-lint: clean");
    process.exit(0);
  }
  process.exit(1);
}

try {
  main();
} catch (err) {
  console.error("a11y-lint: internal error:", err);
  process.exit(1);
}
