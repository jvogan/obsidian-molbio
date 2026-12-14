/**
 * phylo-render.ts — Newick parser + SVG cladogram renderer.
 *
 * Zero Obsidian imports. Pure functions testable in Node.
 *
 * Supports the subset of Newick produced by our UPGMA guide tree, plus
 * quoted labels and comments commonly emitted by external tools:
 *   "(A:0.1,B:0.2):0.3;"
 *   "((A:0.1,B:0.15):0.05,C:0.3);"
 *   "A;"  (single leaf)
 *   "('sample 1':0.1,'kid''s sample':0.2);"
 *
 * Does NOT support: extended Newick annotations.
 */

import { setSvgAccessibleLabel } from "../util/svg-accessible-label";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

/** A node in a parsed Newick tree. */
export interface TreeNode {
  name: string;         // leaf name, or "" for internal nodes
  branchLength: number; // distance to parent (0 if unspecified)
  branchLengthOmitted?: true;
  children: TreeNode[]; // empty for leaves
}

export interface CladogramOptions {
  width: number;
  leafHeight?: number;
  leftPad?: number;
  rightPad?: number;
  showBranchLengths?: boolean;
  showInternalLabels?: boolean;
  title?: string;
}

// ────────────────────────────────────────────────────────────────────────────
// Newick formatting/parsing — recursive descent with cursor
// ────────────────────────────────────────────────────────────────────────────

export interface FormatNewickOptions {
  /** Number of decimal places for branch lengths. Default: 4. */
  precision?: number;
  /** Include a trailing semicolon. Default: true. */
  trailingSemicolon?: boolean;
  /** Preserve finite branch numbers rather than rounding for display. */
  fullPrecision?: boolean;
}

export interface NewickParseResult {
  ok: boolean;
  tree: TreeNode | null;
  errors: string[];
}

/**
 * Format a Newick label, single-quoting names that contain reserved
 * characters. Single quotes inside labels are escaped by doubling them.
 */
export function formatNewickLabel(label: string): string {
  if (typeof label !== "string") throw new TypeError("Newick label must be a string.");
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(label)) {
    throw new Error("Newick labels must not contain control characters.");
  }
  if (label.length > 0 && !/[\s()[\]':;,]/.test(label)) {
    return label;
  }
  return `'${label.replace(/'/g, "''")}'`;
}

function formatBranchLength(length: number, precision: number, fullPrecision = false): string {
  if (!Number.isFinite(length)) {
    throw new Error(`Newick branch length must be finite; got ${length}.`);
  }
  if (length < 0) {
    throw new Error(`Newick branch length must be non-negative; got ${length}.`);
  }
  const safeLength = Object.is(length, -0) ? 0 : length;
  const fixed = safeLength.toFixed(precision);
  return fullPrecision && Number(fixed) !== safeLength ? String(safeLength) : fixed;
}

/**
 * Serialize a tree to Newick with safe label quoting.
 */
export function formatNewick(root: TreeNode, opts: FormatNewickOptions = {}): string {
  const precision = opts.precision ?? 4;
  if (!Number.isInteger(precision) || precision < 0 || precision > 12) {
    throw new Error(`Newick precision must be an integer between 0 and 12; got ${precision}.`);
  }

  function formatNode(node: TreeNode): string {
    const branch = node.branchLengthOmitted ? "" : `:${formatBranchLength(node.branchLength, precision, opts.fullPrecision)}`;
    if (node.children.length === 0) {
      return `${formatNewickLabel(node.name)}${branch}`;
    }
    const children = node.children.map(formatNode).join(",");
    const label = node.name ? formatNewickLabel(node.name) : "";
    return `(${children})${label}${branch}`;
  }

  const tree = formatNode(root);
  return opts.trailingSemicolon === false ? tree : `${tree};`;
}

/**
 * Parse a basic Newick-format string into a tree.
 */
export function parseNewick(s: string, options: { preserveOmittedBranchLengths?: boolean } = {}): TreeNode {
  const input = s.trim();
  if (!input) {
    throw new Error("Newick parse error at pos 0: empty input");
  }
  if (/^#nexus\b/i.test(input)) {
    throw new Error("Newick parse error: Nexus files are not supported; export a Newick tree.");
  }

  let pos = 0;

  function peek(): string {
    return input[pos] ?? "";
  }

  function fail(message: string): never {
    throw new Error(`Newick parse error at pos ${pos}: ${message}`);
  }

  function skipIgnored(): void {
    while (pos < input.length) {
      const ch = input[pos];
      if (/\s/.test(ch)) {
        pos++;
        continue;
      }
      if (ch === "[") {
        if (/^\[\s*&/.test(input.slice(pos))) {
          fail("extended Newick annotations are not supported");
        }
        pos++;
        while (pos < input.length && input[pos] !== "]") pos++;
        if (pos >= input.length) {
          fail("unterminated comment");
        }
        pos++;
        continue;
      }
      break;
    }
  }

  function consume(expected: string): string {
    skipIgnored();
    const ch = input[pos] ?? "";
    if (ch !== expected) {
      fail(`expected '${expected}', got '${ch || "end of input"}'`);
    }
    pos++;
    return ch;
  }

  function readName(required: boolean): string {
    skipIgnored();
    if (peek() === "'") {
      pos++;
      let out = "";
      while (pos < input.length) {
        const ch = input[pos];
        pos++;
        if (ch === "'") {
          if (input[pos] === "'") {
            out += "'";
            pos++;
            continue;
          }
          if (required && out.length === 0) fail("missing leaf label");
          if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(out)) {
            fail("leaf label contains a control character");
          }
          return out;
        }
        out += ch;
      }
      fail("unterminated quoted label");
    }

    const start = pos;
    while (pos < input.length) {
      const ch = input[pos];
      if (
        ch === ":" ||
        ch === "," ||
        ch === ")" ||
        ch === "(" ||
        ch === ";" ||
        ch === "[" ||
        /\s/.test(ch)
      ) {
        break;
      }
      pos++;
    }
    const name = input.slice(start, pos);
    if (required && name.length === 0) {
      fail("missing leaf label");
    }
    return name;
  }

  function readBranchLength(): number | undefined {
    skipIgnored();
    if (peek() !== ":") return undefined;
    consume(":");
    skipIgnored();
    const rest = input.slice(pos);
    const match = rest.match(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/);
    if (!match) {
      fail("expected branch length after ':'");
    }
    pos += match[0].length;
    const val = Number(match[0]);
    if (!Number.isFinite(val)) {
      fail(`invalid branch length '${match[0]}'`);
    }
    if (val < 0) {
      fail(`negative branch length '${match[0]}'`);
    }
    return Object.is(val, -0) ? 0 : val;
  }

  function readNode(name: string, children: TreeNode[]): TreeNode {
    const length = readBranchLength();
    const node: TreeNode = { name, branchLength: length ?? 0, children };
    if (length === undefined && options.preserveOmittedBranchLengths) node.branchLengthOmitted = true;
    return node;
  }

  function parseNode(): TreeNode {
    skipIgnored();
    if (!peek()) {
      fail("unexpected end of input");
    }
    if (peek() === "(") {
      // Internal node: consume '(', parse children, consume ')'
      consume("(");
      const children: TreeNode[] = [];
      skipIgnored();
      if (peek() === ")") {
        fail("internal node must contain at least one child");
      }
      children.push(parseNode());
      skipIgnored();
      while (peek() === ",") {
        consume(",");
        children.push(parseNode());
        skipIgnored();
      }
      consume(")");
      // Optional label after ')'
      return readNode(readName(false), children);
    } else {
      // Leaf node
      return readNode(readName(true), []);
    }
  }

  const tree = parseNode();
  skipIgnored();
  if (peek() === ";") {
    pos++;
    skipIgnored();
  }
  if (pos < input.length) {
    fail(`unexpected token '${input[pos]}' after tree`);
  }
  return tree;
}

/**
 * Parse Newick without throwing; useful for artifact validation and UI fallback.
 */
export function tryParseNewick(s: string): NewickParseResult {
  try {
    return { ok: true, tree: parseNewick(s), errors: [] };
  } catch (err) {
    return {
      ok: false,
      tree: null,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }
}

// ────────────────────────────────────────────────────────────────────────────
// SVG helpers
// ────────────────────────────────────────────────────────────────────────────

const SVG_NS = "http://www.w3.org/2000/svg";

function svgEl(tag: string, attrs: Record<string, string | number>): SVGElement {
  const el = document.createElementNS(SVG_NS, tag) as SVGElement;
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

// ────────────────────────────────────────────────────────────────────────────
// Cladogram renderer
// ────────────────────────────────────────────────────────────────────────────

interface LayoutNode {
  node: TreeNode;
  x: number;
  y: number;
  children: LayoutNode[];
}

/**
 * Render a horizontal cladogram (leaves on the right, root on the left)
 * into an SVG element.
 */
export function renderCladogram(root: TreeNode, opts: CladogramOptions): SVGSVGElement {
  const leafHeight = opts.leafHeight ?? 24;
  const leftPad = opts.leftPad ?? 12;

  // ── Step 1: Collect leaves in DFS order ────────────────────────────────
  const leaves: TreeNode[] = [];
  function collectLeaves(node: TreeNode): void {
    if (node.children.length === 0) {
      leaves.push(node);
    } else {
      for (const c of node.children) collectLeaves(c);
    }
  }
  collectLeaves(root);

  const leafCount = leaves.length;
  const longestLabel = leaves.reduce((max, leaf) => Math.max(max, leaf.name.length), 0);
  const rightPad = opts.rightPad ?? Math.max(120, Math.min(360, longestLabel * 7 + 24));
  const svgHeight = leafCount * leafHeight + leafHeight; // padding top/bottom

  // ── Step 2: Assign X via cumulative branch lengths ─────────────────────
  // First pass: check if any branch lengths are non-zero
  let hasBranchLengths = false;
  function checkBranchLengths(node: TreeNode): void {
    if (node.branchLength > 0) hasBranchLengths = true;
    for (const c of node.children) checkBranchLengths(c);
  }
  checkBranchLengths(root);

  // Build layout nodes with X positions
  let leafIndex = 0;
  const leafYMap = new Map<TreeNode, number>();

  function buildLayout(node: TreeNode, parentX: number, depth: number): LayoutNode {
    const nodeX = hasBranchLengths
      ? parentX + node.branchLength
      : depth;

    const layoutChildren: LayoutNode[] = node.children.map((c) =>
      buildLayout(c, nodeX, depth + 1)
    );

    let y: number;
    if (node.children.length === 0) {
      // Leaf: assign sequential Y
      y = leafHeight / 2 + leafIndex * leafHeight;
      leafIndex++;
      leafYMap.set(node, y);
    } else {
      // Internal: mean Y of children
      const ys = layoutChildren.map((lc) => lc.y);
      y = ys.reduce((a, b) => a + b, 0) / ys.length;
    }

    return { node, x: nodeX, y, children: layoutChildren };
  }

  const layout = buildLayout(root, 0, 0);

  // ── Step 3: Find maxX and scale to available width ─────────────────────
  let maxX = 0;
  function findMaxX(ln: LayoutNode): void {
    if (ln.x > maxX) maxX = ln.x;
    for (const c of ln.children) findMaxX(c);
  }
  findMaxX(layout);

  // Clamp drawWidth to >= 0 so a narrow opts.width (e.g. small modal) does
  // not produce a negative xScale that mirrors the tree off the left edge.
  const drawWidth = Math.max(0, opts.width - leftPad - rightPad);
  const xScale = maxX > 0 ? drawWidth / maxX : drawWidth;

  function scaledX(x: number): number {
    return leftPad + x * xScale;
  }

  // ── Step 4: Build SVG ──────────────────────────────────────────────────
  const svg = svgEl("svg", {
    width: opts.width,
    height: svgHeight,
    viewBox: `0 0 ${opts.width} ${svgHeight}`,
    preserveAspectRatio: "xMinYMin meet",
    xmlns: SVG_NS,
  }) as unknown as SVGSVGElement;
  svg.setAttribute("class", "molbio-phylo-svg");
  // Accessibility: screen readers need a role and label for non-decorative
  // SVGs. A <title> child is also read by many assistive tools.
  svg.setAttribute("role", "img");
  const ariaLabel = opts.title ?? `Phylogenetic tree with ${leafCount} sequence${leafCount === 1 ? "" : "s"}`;
  // An SVG aria-label crashes Obsidian's hover tooltip; name it through a
  // referenced <desc> instead.
  setSvgAccessibleLabel(svg, ariaLabel, svg);
  const titleEl = document.createElementNS(SVG_NS, "title");
  titleEl.textContent = ariaLabel;
  svg.appendChild(titleEl);

  function drawNode(ln: LayoutNode): void {
    const nx = scaledX(ln.x);
    const ny = ln.y;

    if (ln.children.length > 0) {
      // Vertical line spanning children
      const childYs = ln.children.map((c) => c.y);
      const minY = Math.min(...childYs);
      const maxY = Math.max(...childYs);

      const vline = svgEl("line", {
        x1: nx, y1: minY,
        x2: nx, y2: maxY,
        class: "molbio-phylo-line",
      });
      svg.appendChild(vline);

      // Horizontal line to each child
      for (const child of ln.children) {
        const cx = scaledX(child.x);
        const cy = child.y;
        const hline = svgEl("line", {
          x1: nx, y1: cy,
          x2: cx, y2: cy,
          class: "molbio-phylo-line",
        });
        svg.appendChild(hline);
        const branchValue = branchLabel(child.node.branchLength);
        if (opts.showBranchLengths && child.node.branchLength > 0 && cx - nx > branchValue.length * 7 + 12) {
          const branchText = svgEl("text", {
            x: (nx + cx) / 2,
            y: cy - 4,
            class: "molbio-phylo-branch-label",
            "text-anchor": "middle",
          });
          branchText.textContent = branchValue;
          svg.appendChild(branchText);
        }
        drawNode(child);
      }
      if (opts.showInternalLabels && ln.node.name) {
        const label = svgEl("text", {
          x: nx + 4,
          y: ny - 5,
          class: "molbio-phylo-internal-label",
          "text-anchor": "start",
        });
        label.textContent = ln.node.name;
        svg.appendChild(label);
      }
    } else {
      // Leaf label
      const text = svgEl("text", {
        x: nx + 4,
        y: ny + 4,
        class: "molbio-phylo-leaf-label",
        "text-anchor": "start",
        "dominant-baseline": "middle",
      });
      text.textContent = ln.node.name;
      // Native SVG <title> on the leaf so hovering shows the full
      // label even when the visible text was truncated/clipped by CSS.
      // Include branch length when available so the operator can read the
      // distance without opening a separate side panel.
      const titleEl = svgEl("title", {});
      const bl = ln.node.branchLength;
      titleEl.textContent = Number.isFinite(bl) && bl > 0
        ? `${ln.node.name} · branch ${branchLabel(bl)}`
        : ln.node.name;
      text.appendChild(titleEl);
      svg.appendChild(text);
    }
  }

  // Draw a short horizontal stub from x=0 to root's scaled x (for root)
  if (layout.children.length > 0) {
    const stub = svgEl("line", {
      x1: leftPad,
      y1: layout.y,
      x2: scaledX(layout.x),
      y2: layout.y,
      class: "molbio-phylo-line",
    });
    svg.appendChild(stub);
  }

  drawNode(layout);

  // CSS and user fonts can be wider than the character estimate above.
  // Measure after the caller mounts the SVG so the scroll box includes each
  // complete label, rather than clipping text that overflows the viewBox.
  document.defaultView?.requestAnimationFrame?.(() => {
    if (!svg.isConnected) return;
    let width = opts.width;
    for (const label of Array.from(svg.querySelectorAll<SVGTextElement>(".molbio-phylo-leaf-label"))) {
      if (typeof label.getBBox !== "function") continue;
      const box = label.getBBox();
      width = Math.max(width, Math.ceil(box.x + box.width + 8));
    }
    if (width <= opts.width) return;
    svg.setAttribute("width", String(width));
    svg.setAttribute("viewBox", `0 0 ${width} ${svgHeight}`);
    svg.style.minWidth = `${width}px`;
  });

  return svg;
}

function branchLabel(value: number): string {
  if (value >= 1) return value.toFixed(2);
  if (value >= 0.01) return value.toFixed(3);
  return value.toExponential(1);
}
