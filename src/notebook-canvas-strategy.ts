/**
 * notebook-canvas-strategy.ts.
 *
 * Pure-function engine that turns a cloning plan (backbone + insert +
 * primers + digest/PCR/assembly + QC) into an Obsidian JSON Canvas
 * (`.canvas`) payload.
 *
 * Constraints:
 *  - PURE: no Obsidian imports (uses the `Plasmid` type alias from
 *    `./plasmid/types` and the enzyme table in `./plasmid/restrict`, which
 *    is itself pure). No DOM, no `fs`, no network.
 *  - DETERMINISTIC: identical input → byte-identical output. Sequential
 *    node ids; layout is grid-snapped (~280×120 boxes, 60px gutter) so
 *    rectangles never overlap.
 *  - WARNINGS over errors: when a backbone is missing primers, or no
 *    enzymes are given for a Ligation assembly, we still emit a usable
 *    canvas with a warning entry that the operation layer surfaces to
 *    the caller — the agent then has an actionable hint without losing
 *    the partial plan.
 *
 * JSON Canvas spec (Obsidian's canvas-spec.md):
 *   - Node: `{ id, type ("file"|"text"|"link"), x, y, width, height,
 *             text?, file?, url?, color?, label? }`. Coordinates are in
 *             abstract canvas units; Obsidian renders at 1:1 by default.
 *   - Edge: `{ id, fromNode, fromSide, toNode, toSide, label? }`.
 *           Sides: "top" | "right" | "bottom" | "left".
 *   - Top level: `{ nodes: Node[], edges: Edge[] }`.
 *
 * Layout (left-to-right cloning flow):
 *
 *   col0 (x=0)     col1 (x=340)    col2 (x=680)   col3 (x=1020)
 *   ┌──────────┐                                   ┌──────────┐
 *   │ Backbone │ ──────────────╮                   │   QC     │ (row 0)
 *   └──────────┘               │                   └──────────┘
 *   ┌──────────┐               │                   ┌──────────┐
 *   │  Insert  │ ──────────────┼──→ ┌──────────┐ ──┤  Final   │ (row 1)
 *   └──────────┘               │    │ Assembly │   │ plasmid  │
 *   ┌──────────┐ ┌──────────┐  │    └──────────┘   └──────────┘
 *   │ Primer 1 │ │  Digest  │──╯                                (row 2)
 *   └──────────┘ └──────────┘
 *   ┌──────────┐ ┌──────────┐
 *   │ Primer 2 │ │   PCR    │──╯                                (row 3)
 *   └──────────┘ └──────────┘
 *
 * Cards are 280×120; horizontal gutter 60px; vertical gutter 60px. The
 * caller is responsible for writing the resulting JSON string to a
 * `.canvas` file in the vault.
 */

import { findEnzyme } from "./plasmid/restrict";
import type { Plasmid } from "./plasmid/types";

// ── Public types ────────────────────────────────────────────────────────────

export type CanvasSide = "top" | "right" | "bottom" | "left";

// JSON Canvas 1.0 spec: `label` is valid only on group nodes and on
// edges — never on file/text/link nodes. The field is dropped from the
// node interfaces so call sites can't reintroduce it accidentally. (Obsidian's renderer silently
// ignores the extra field today, but spec-compliant readers reject it.)

export interface CanvasFileNode {
  id: string;
  type: "file";
  file: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
}

export interface CanvasTextNode {
  id: string;
  type: "text";
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
}

export interface CanvasLinkNode {
  id: string;
  type: "link";
  url: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
}

export type CanvasNode = CanvasFileNode | CanvasTextNode | CanvasLinkNode;

export interface CanvasEdge {
  id: string;
  fromNode: string;
  fromSide: CanvasSide;
  toNode: string;
  toSide: CanvasSide;
  label?: string;
}

export interface CanvasData {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
}

export function strategyCanvasPrivacyText(canvas: string, paths: readonly string[]): string {
  const data = JSON.parse(canvas) as CanvasData;
  return [canvas, ...paths, ...data.nodes.flatMap(node =>
    node.type === "text" ? [node.text] : node.type === "file" ? [node.file] : [])].join("\n");
}

/**
 * Caller-supplied primer record. `path` is the vault path of the primer
 * note (used to emit a file-card link); `name` is the display label that
 * appears in fallback text-card content when no path is given.
 */
export interface PrimerSpec {
  /** Vault-relative file path (e.g. "Primers/fwd.md"). Optional. */
  path?: string;
  /** Display name shown when no path is available. Defaults to "(primer N)". */
  name?: string;
}

/**
 * Cloning chemistries representable on the strategy canvas. "Golden
 * Gate" has its own chemistry: Type IIS one-pot cloning has a fundamentally different
 * narrative (digest + ligate cycled in one tube, 3-4 bp custom
 * overhangs, no exonuclease step) and deserves its own assembly card
 * and QC card on the canvas.
 */
export type AssemblyMethod = "Gibson" | "Ligation" | "PCR" | "Golden Gate";

/**
 * Workbench-facing workflow buckets for strategy-canvas outputs. These are
 * intentionally broader than AssemblyMethod: the legacy cloning-canvas builder
 * can emit a digest-only canvas, while the modern strategy canvas uses
 * assembly chemistry names. Keeping the normalization here lets Workbench,
 * HTTP/MCP summaries, and tests speak the same small vocabulary without
 * adding an Obsidian dependency.
 */
export type StrategyCanvasWorkbenchWorkflow =
  | "digest"
  | "pcr"
  | "gibson"
  | "golden-gate"
  | "ligation"
  | "overview"
  | "strategy";

/**
 * A vault-resolved operation-report record. Each becomes a
 * file-card in the Reports column (rightmost, col = lastColumn + 1). The
 * caller is responsible for finding reports whose frontmatter links back
 * to the target plasmid; the engine just renders what it's given.
 */
export interface ReportSpec {
  /** Vault-relative file path of the operation-report note. */
  path: string;
  /** Optional display label. Falls back to the file basename. */
  name?: string;
}

export interface BuildStrategyCanvasInput {
  /** Plasmid being targeted. `path` may be supplied for file-card nodes. */
  plasmid: Plasmid & { path?: string };
  /** Display name of the insert. Defaults to "Insert". */
  insertName?: string;
  /** Primer records driving PCR or sequencing. Each becomes a card. */
  primers?: readonly PrimerSpec[];
  /** Restriction enzymes used for the digest step. */
  digestEnzymes?: readonly string[];
  /** Assembly chemistry. Drives the assembly-card label and edge labels. */
  assemblyMethod?: AssemblyMethod;
  /**
   * Operation-report notes linked to this plasmid. Each
   * resolves to a file-card in the Reports column (col 4, right of
   * Final). Empty / undefined → no Reports column emitted. Cap of 5 is
   * enforced by the engine to keep the canvas readable.
   */
  reports?: readonly ReportSpec[];
}

export interface BuildStrategyCanvasResult {
  /** Serialized JSON Canvas string (no trailing newline). */
  canvas: string;
  /** Non-fatal advisories (missing primers, unusual enzyme counts, …). */
  warnings: string[];
}

// ── Layout constants ────────────────────────────────────────────────────────
// Card dimensions and gutters are tuned so the four-column flow fits on
// a single screen at default Obsidian canvas zoom (1:1). The 60px gutter
// gives enough breathing room that edge labels never overlap a card.

const CARD_W = 280;
const CARD_H = 160;
const COL_GAP = 140;
const ROW_GAP = 80;
// Reports column visual separation. The Reports column (col 4)
// is REFERENTIAL — it carries operation-report notes linked to the
// target plasmid — not part of the cloning execution flow (cols 0-3:
// inputs → digest → assembly → final). Using a wider 120px gap signals
// the column-break to readers: the four left columns are "what happens
// during cloning"; the Reports column is "what was written about it".
// Doubled (vs. the 60px intra-flow gap) tested to clear edge labels and
// keep the column visibly out-of-band on canvases zoomed to 1:1.
const REPORTS_COL_GAP = 180;

/**
 * Column x-offset for column `i` (0-indexed). Cols 0-3 use COL_GAP (60px).
 * Col 4 (Reports) is offset by REPORTS_COL_GAP (120px) from col 3 to
 * visually separate the referential Reports column from the
 * execution-flow columns.
 */
function colX(i: number): number {
  if (i <= 3) return i * (CARD_W + COL_GAP);
  // Col 4+ = (Final col3 left-edge + CARD_W) [right edge of Final]
  //         + REPORTS_COL_GAP, then each additional column (if any)
  //         continues with the normal COL_GAP.
  const finalColRightEdge = 3 * (CARD_W + COL_GAP) + CARD_W;
  return finalColRightEdge + REPORTS_COL_GAP + (i - 4) * (CARD_W + COL_GAP);
}

/** Row y-offset for row `i` (0-indexed). */
function rowY(i: number): number {
  return i * (CARD_H + ROW_GAP);
}

// ── Colors ──────────────────────────────────────────────────────────────────
// Obsidian's JSON Canvas spec accepts a `color` field with either a
// preset id ("1".."6") or a hex string. We use presets so the canvas
// renders consistently regardless of theme. (1=red, 2=orange, 3=yellow,
// 4=green, 5=cyan, 6=purple per the JSON Canvas spec.)

const COLOR_BACKBONE = "5";  // cyan — anchor
const COLOR_INSERT = "4";    // green — payload
const COLOR_PRIMER = "3";    // yellow — supporting reagent
const COLOR_STEP = "2";      // orange — protocol step (digest, PCR)
const COLOR_ASSEMBLY = "6";  // purple — central transformation
const COLOR_QC = "1";        // red — verification gate
const COLOR_FINAL = "4";     // green — output construct
// Neutral grey (hex string is part of the JSON Canvas
// 1.0 spec alongside the "1".."6" presets). Was "3" (yellow), which
// collided with COLOR_PRIMER and made Reports cards indistinguishable
// from primer cards on the rendered canvas.
const COLOR_REPORT = "#a0a0a0"; // neutral grey — distinct from primer yellow

/**
 * Maximum operation-report cards rendered in the Reports
 * column. Hard-capped to keep the rightmost column readable; the
 * remainder is dropped silently (the caller's report-resolution layer
 * is expected to pick the most-recent N).
 */
const REPORTS_MAX = 5;

// ── Public engine ───────────────────────────────────────────────────────────

/**
 * Build a strategy canvas from a plasmid + operation plan. Returns
 * `{ canvas: string, warnings: string[] }` where `canvas` is the JSON
 * Canvas payload ready to be written to a `.canvas` file.
 *
 * Layout:
 *   col 0: backbone, insert, primer 1, primer 2, … (top to bottom)
 *   col 1: digest (if enzymes given), PCR (if primers given)
 *   col 2: assembly (center, single card)
 *   col 3: QC (top) + final plasmid (below)
 *
 * Edges follow the cloning narrative:
 *   backbone → digest → assembly  (when enzymes)
 *   backbone → assembly           (no enzymes)
 *   insert   → digest/PCR → assembly
 *   primer N → PCR → assembly
 *   assembly → QC
 *   assembly → final plasmid
 */
export function buildStrategyCanvas(
  input: BuildStrategyCanvasInput,
): BuildStrategyCanvasResult {
  if (!input || typeof input !== "object") {
    throw new Error("buildStrategyCanvas: input is required");
  }
  if (!input.plasmid || typeof input.plasmid.name !== "string") {
    throw new Error("buildStrategyCanvas: input.plasmid is required");
  }

  const warnings: string[] = [];
  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];

  const primers = Array.isArray(input.primers) ? input.primers : [];
  const requestedEnzymes = Array.isArray(input.digestEnzymes)
    ? input.digestEnzymes.filter((e): e is string => typeof e === "string" && e.trim().length > 0)
    : [];
  const assembly = pickAssemblyMethod(input.assemblyMethod);
  const enzymes = requestedEnzymes;
  const insertName = (input.insertName ?? "").trim() || "Insert";
  const sourceIsInsert = input.plasmid.topology === "linear"
    && input.plasmid.features.some((feature) => feature.type.toUpperCase() === "CDS")
    && !input.plasmid.features.some((feature) => /origin/i.test(feature.type) || /\bori\b|origin/i.test(feature.name));
  if (sourceIsInsert) warnings.push("The selected linear CDS is an insert. Choose a vector before assembling a final plasmid.");

  // Validation-style advisories. Never throw — agents prefer a partial
  // canvas with hints over an outright failure.
  if (primers.length === 0 && assembly === "PCR") {
    warnings.push("PCR assembly selected but no primers were provided; PCR card will be a placeholder.");
  }
  if (enzymes.length === 0 && assembly === "Ligation") {
    warnings.push("Ligation assembly selected but no digest enzymes were provided; digest card omitted.");
  }
  if (requestedEnzymes.length > 8) {
    warnings.push(`Digest has ${requestedEnzymes.length} enzymes — that's an unusually large cocktail; consider splitting.`);
  }
  // Detect duplicate enzyme entries. The form's enzyme
  // field accepts a free-text list (newline OR comma separated via
  // `splitListInput`), so a user pasting "BsaI, BsaI" or hitting
  // autocomplete twice can silently end up with the same enzyme listed
  // twice. The engine itself does not de-dupe (it renders the digest as
  // one card regardless), so the duplicate is functionally inert — but
  // the user almost certainly meant two different enzymes, so we surface
  // it as a warning rather than rejecting the input. We only emit one
  // warning per duplicate name even if the user listed the same enzyme
  // three or four times, to keep the warnings list readable.
  if (requestedEnzymes.length > 1) {
    const enzymeSeen = new Set<string>();
    const enzymeDupesEmitted = new Set<string>();
    for (const enzyme of requestedEnzymes) {
      // Case-insensitive comparison: "BsaI" and "bsaI" are the same enzyme.
      const key = enzyme.toLowerCase();
      if (enzymeSeen.has(key)) {
        if (!enzymeDupesEmitted.has(key)) {
          warnings.push(`Enzyme '${enzyme}' appears twice in the list — did you mean two different enzymes?`);
          enzymeDupesEmitted.add(key);
        }
      } else {
        enzymeSeen.add(key);
      }
    }
  }
  if (primers.length > 12) {
    warnings.push(`Strategy lists ${primers.length} primers — only the first 12 will be rendered.`);
  }

  // ── Column 0 — backbone + insert + primers (one card per row) ─────────
  const backboneId = sourceIsInsert
    ? pushTextCard(nodes, "backbone", "**Vector needed**\n\nChoose a backbone plasmid.", colX(0), rowY(0), COLOR_BACKBONE)
    : pushPlasmidCard(nodes, "backbone", input.plasmid, 0, 0, COLOR_BACKBONE);
  const insertId = sourceIsInsert
    ? pushPlasmidCard(nodes, "insert", input.plasmid, 0, 1, COLOR_INSERT)
    : pushTextCard(nodes, "insert", buildInsertText(insertName, input.plasmid), colX(0), rowY(1), COLOR_INSERT);

  const primerIds: string[] = [];
  const primerSlice = primers.slice(0, 12);
  primerSlice.forEach((primer, index) => {
    const id = `primer-${index}`;
    const row = 2 + index;
    const label = `Primer ${index + 1}`;
    if (typeof primer.path === "string" && primer.path.trim().length > 0) {
      nodes.push(makeFileNode(id, primer.path.trim(), colX(0), rowY(row), CARD_W, CARD_H, COLOR_PRIMER));
    } else {
      const display = (primer.name ?? "").trim() || `(primer ${index + 1})`;
      nodes.push(makeTextNode(id, `**${label}**\n\n${display}`, colX(0), rowY(row), CARD_W, CARD_H, COLOR_PRIMER));
    }
    primerIds.push(id);
  });

  // ── Column 1 — digest + PCR step cards ────────────────────────────────
  let digestId: string | null = null;
  let pcrId: string | null = null;

  if (enzymes.length > 0) {
    digestId = "digest";
    // A mixed digest with several condition lines is taller than a standard card.
    // It grows upward from its usual bottom edge: the cell above it in this
    // column is empty, so no other card moves or changes size.
    const digest = buildDigestText(enzymes, assembly === "Gibson" && primers.length > 0);
    nodes.push(makeTextNode(
      digestId,
      digest.text,
      colX(1),
      rowY(2) - digest.extraHeight,
      CARD_W,
      CARD_H + digest.extraHeight,
      COLOR_STEP,
    ));
  }

  if (primerIds.length > 0) {
    pcrId = "pcr";
    nodes.push(makeTextNode(
      pcrId,
      buildPcrText(primerIds.length, insertName),
      colX(1),
      rowY(3),
      CARD_W,
      CARD_H,
      COLOR_STEP,
    ));
  }

  // ── Column 2 — assembly (single card, vertically centered) ────────────
  const assemblyId = "assembly";
  // Center the assembly card between the two ~middle rows so edges from
  // both digest (row 2) and PCR (row 3) reach it on a near-horizontal
  // trajectory.
  // round to int — JSON Canvas spec requires integer
  // coordinates. (rowY(2)+rowY(3))/2 produces 450 for the default geom
  // which is fine, but if CARD_H/ROW_GAP become odd the midpoint
  // becomes a fractional value and Obsidian may reject the canvas.
  const assemblyY = Math.round((rowY(2) + rowY(3)) / 2);
  nodes.push(makeTextNode(
    assemblyId,
    buildAssemblyText(assembly, enzymes, primerIds.length),
    colX(2),
    assemblyY,
    CARD_W,
    CARD_H,
    COLOR_ASSEMBLY,
  ));

  // ── Column 3 — QC + final plasmid ─────────────────────────────────────
  // place QC at row 2 (alongside assembly) and Final at
  // row 3 (next row down) so both edges flow rightward + slightly down,
  // matching the rest of the diagram's left-to-right + top-to-bottom
  // reading order. Placing QC at row 0 would put it above the
  // backbone, which is visually awkward and breaks the narrative.
  const qcId = "qc";
  // Like the digest card, a QC card whose list wraps is taller than a standard
  // card and grows upward from its usual bottom edge: the cell above it in
  // this column is empty and the Final plasmid card below it does not move.
  const qcText = buildQcText(assembly);
  const qcExtraHeight = cardHeightFor(qcText) - CARD_H;
  nodes.push(makeTextNode(
    qcId,
    qcText,
    colX(3),
    rowY(2) - qcExtraHeight,
    CARD_W,
    CARD_H + qcExtraHeight,
    COLOR_QC,
  ));

  const finalId = "final";
  // If the source plasmid has a path we still emit a TEXT card here
  // because the "final construct" is a new artifact distinct from the
  // backbone source; the user fills in the path after creating the
  // recombinant note.
  nodes.push(makeTextNode(
    finalId,
    sourceIsInsert
      ? `**Final plasmid**\n\nVector + ${input.plasmid.name}\n\n_Choose a vector before assembly._`
      : `**Final plasmid**\n\n${input.plasmid.name} + ${insertName}\n\n_Create the recombinant note after assembly._`,
    colX(3),
    rowY(3),
    CARD_W,
    CARD_H,
    COLOR_FINAL,
  ));

  // ── Column 4 — operation reports ──────────────────────────────────────
  // Reports card chain. The caller resolves operation-report
  // notes linked to this plasmid (via `target` / `linked-plasmid` /
  // `plasmid` frontmatter) and passes them as `input.reports`. We render
  // one file-card per report in a new column to the right of Final. The
  // engine caps at REPORTS_MAX entries to keep the rightmost column
  // readable; when the input is empty/undefined, no card is emitted (no
  // placeholder — an empty reports column simply doesn't exist).
  //
  // When the caller passes more than REPORTS_MAX
  // reports, append a 6th text-card noting the overflow count. The
  // warnings[] message remains as the structured signal for the
  // operation-report layer; the on-canvas card is the *visual* cue
  // for users opening the .canvas standalone.
  const reportIds: string[] = [];
  if (Array.isArray(input.reports) && input.reports.length > 0) {
    const reportSlice = input.reports.slice(0, REPORTS_MAX);
    if (input.reports.length > REPORTS_MAX) {
      warnings.push(`Strategy lists ${input.reports.length} reports — only the first ${REPORTS_MAX} will be rendered.`);
    }
    reportSlice.forEach((report, index) => {
      const id = `report-${index}`;
      const row = index; // start at row 0, stack downwards
      if (typeof report.path === "string" && report.path.trim().length > 0) {
        nodes.push(makeFileNode(id, report.path.trim(), colX(4), rowY(row), CARD_W, CARD_H, COLOR_REPORT));
      } else {
        const label = report.name?.trim() || `Report ${index + 1}`;
        nodes.push(makeTextNode(id, `**Report**\n\n${label}`, colX(4), rowY(row), CARD_W, CARD_H, COLOR_REPORT));
      }
      reportIds.push(id);
    });
    if (input.reports.length > REPORTS_MAX) {
      const overflowId = "reports-overflow";
      const overflowCount = input.reports.length - REPORTS_MAX;
      nodes.push(
        makeTextNode(
          overflowId,
          `**+${overflowCount} more report${overflowCount === 1 ? "" : "s"}**\n\nSee strategy warnings for the full list.`,
          colX(4),
          rowY(REPORTS_MAX),
          CARD_W,
          CARD_H,
          COLOR_REPORT,
        ),
      );
    }
  }

  // ── Edges (cloning narrative) ─────────────────────────────────────────
  let edgeSeq = 0;
  const addEdge = (fromNode: string, toNode: string, label?: string, fromSide: CanvasSide = "right", toSide: CanvasSide = "left") => {
    edges.push({
      id: `edge-${edgeSeq++}`,
      fromNode,
      fromSide,
      toNode,
      toSide,
      ...(label ? { label } : {}),
    });
  };

  // Backbone → digest (or assembly when no digest)
  if (digestId) {
    addEdge(backboneId, digestId);
    addEdge(digestId, assemblyId);
  } else {
    addEdge(backboneId, assemblyId);
  }

  // Insert → digest/PCR → assembly. If both digest and PCR exist, the
  // insert goes through PCR (typical Gibson/SLIC narrative); if only
  // digest exists, the insert is digested out of a donor (subcloning).
  if (pcrId) {
    addEdge(insertId, pcrId);
    addEdge(pcrId, assemblyId);
  } else if (digestId) {
    addEdge(insertId, digestId);
  } else {
    addEdge(insertId, assemblyId);
  }

  // Each primer → PCR (when PCR exists). When PCR is absent (e.g.
  // ligation-only with no primers), primers attach directly to assembly
  // so the agent still sees them in the dependency graph.
  for (const pid of primerIds) {
    if (pcrId) {
      addEdge(pid, pcrId);
    } else {
      addEdge(pid, assemblyId);
    }
  }

  // Assembly → QC + final plasmid (QC goes via "top" side to dodge the
  // straight assembly→final line).
  addEdge(assemblyId, qcId, undefined, "right", "left");
  addEdge(assemblyId, finalId, undefined, "right", "left");

  // Wire Final → first report and then chain each report to the next, so
  // report cards in the rightmost column are not orphaned and the cloning
  // narrative continues into the archival layer. The label "report" lights up Obsidian Canvas's
  // hover preview so the relationship semantics are visible without
  // opening the linked notes.
  for (let i = 0; i < reportIds.length; i++) {
    const src = i === 0 ? finalId : reportIds[i - 1];
    const dst = reportIds[i];
    addEdge(src, dst, undefined, "right", "left");
  }

  // Sanity-check: ensure no two cards share the same (x, y) rectangle
  // (the layout is deterministic so a duplicate would be a programming
  // bug, not a user-input problem; we still want a noisy assertion).
  if (hasOverlappingNodes(nodes)) {
    warnings.push("Internal: layout produced overlapping cards (please report).");
  }

  const data: CanvasData = { nodes, edges };
  return {
    canvas: JSON.stringify(data, null, 2),
    warnings,
  };
}

// ── Card factories ──────────────────────────────────────────────────────────

/**
 * Push a card for the backbone plasmid. Uses a file-card when
 * `plasmid.path` is supplied (so Obsidian renders the note preview) and
 * a text-card otherwise (carries the plasmid name + length).
 */
function pushPlasmidCard(
  nodes: CanvasNode[],
  id: string,
  plasmid: Plasmid & { path?: string },
  col: number,
  row: number,
  color: string,
): string {
  const heading = id === "insert" ? "Insert" : "Backbone";
  const name = plasmid.path
    ? `[[${plasmid.path.replace(/\.md$/i, "")}|${plasmid.name}]]`
    : plasmid.name;
  nodes.push(makeTextNode(id, `**${heading}**\n\n${name}\n\n${plasmid.length || "?"} bp · ${plasmid.topology}`, colX(col), rowY(row), CARD_W, CARD_H, color));
  return id;
}

/** Push a generic text card. */
function pushTextCard(
  nodes: CanvasNode[],
  id: string,
  text: string,
  x: number,
  y: number,
  color: string,
): string {
  nodes.push(makeTextNode(id, text, x, y, CARD_W, CARD_H, color));
  return id;
}

function makeFileNode(
  id: string,
  file: string,
  x: number,
  y: number,
  width: number,
  height: number,
  color: string,
): CanvasFileNode {
  return { id, type: "file", file, x, y, width, height, color };
}

function makeTextNode(
  id: string,
  text: string,
  x: number,
  y: number,
  width: number,
  height: number,
  color: string,
): CanvasTextNode {
  return { id, type: "text", text, x, y, width, height, color };
}

// ── Text helpers ────────────────────────────────────────────────────────────
// All text fragments are intentionally short — Obsidian renders the
// `.canvas` text node as inline markdown, and overflow gets clipped at
// the 280×120 card boundary. Keep each card to ~5 short lines.

function buildInsertText(insertName: string, plasmid: Plasmid): string {
  const lines = [
    "**Insert**",
    "",
    insertName,
  ];
  if (plasmid.length && plasmid.length > 0) {
    lines.push(`for ${plasmid.name}`);
  }
  return lines.join("\n");
}

// Heat inactivation by enzyme (lower-case name), from NEB's "Heat Inactivation"
// usage guideline (https://www.neb.com/en/tools-and-resources/usage-guidelines/heat-inactivation)
// and the BsaI product page (https://www.neb.com/en/products/r0535-bsai).
// `null` is NEB's "not heat-inactivatable". An enzyme missing from this table
// (AarI has no NEB entry) gets no temperature on the card.
const NEB_65_20 = "65 °C, 20 min";
const NEB_80_20 = "80 °C, 20 min";
export const HEAT_INACTIVATION: ReadonlyMap<string, string | null> = new Map([
  ["bamhi", null],
  ["ecorv", NEB_80_20],
  ["bspei", NEB_80_20],
  ["avaii", NEB_80_20],
  ["bsai", NEB_65_20],
  ["bsai-hf", NEB_65_20],
  ["bsai-hfv2", NEB_80_20],
  ["bsmbi-v2", NEB_80_20],
  ["bbsi", NEB_65_20],
  ["esp3i", NEB_65_20],
  ["sapi", NEB_65_20],
  ["paqci", NEB_65_20],
]);

// Enzymes that do not incubate at the usual 37 °C, by lower-case name, with
// the temperature (°C) from NEB's product pages. Any other enzyme keeps the
// card's long-standing "37 °C, 1 h"; nothing else is listed here, so no
// temperature is printed that NEB does not give.
export const NEB_INCUBATION_C: ReadonlyMap<string, number> = new Map([
  ["bsmbi", 55],
  ["bsmbi-v2", 55],
]);

const NOT_HEAT_INACTIVATED = "not heat-inactivated";
const CHECK_DATASHEET = "check the enzyme's datasheet for heat inactivation";

/** Group enzymes (all of them, each once) by the condition phrase `phraseOf` gives their lower-case name. */
function groupByCondition(enzymes: readonly string[], phraseOf: (key: string) => string): Array<[string, string[]]> {
  const groups = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const raw of enzymes) {
    const name = raw.trim();
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const phrase = phraseOf(key);
    const names = groups.get(phrase);
    if (names) names.push(name);
    else groups.set(phrase, [name]);
  }
  return [...groups];
}

const capitalize = (phrase: string): string => phrase.charAt(0).toUpperCase() + phrase.slice(1);
// A no-break space between a number and its unit keeps "80" and "°C" on one row.
const joinUnits = (line: string): string => line.replace(/(\d) (°C|h\b|min\b)/g, "$1\u00a0$2");
const perGroupLines = (entries: Array<[string, string[]]>): string[] =>
  entries.map(([phrase, names]) => `${names.join(", ")}: ${phrase}`);

/**
 * The inactivation line(s) of a digest card. Enzymes (all of them, not just
 * the ones the card lists) are grouped by condition: one group gives a
 * single line, a mixed digest gives one `names: condition` line per group.
 */
export function buildInactivationLines(enzymes: readonly string[]): string[] {
  const entries = groupByCondition(enzymes, (key) => {
    const condition = HEAT_INACTIVATION.get(key);
    return condition === undefined ? CHECK_DATASHEET
      : condition === null ? NOT_HEAT_INACTIVATED
        : `heat-inactivate ${condition}`;
  });
  if (entries.length > 1) return perGroupLines(entries).map(joinUnits);
  const [phrase = CHECK_DATASHEET, names = []] = entries[0] ?? [];
  if (phrase === NOT_HEAT_INACTIVATED) return [`${names.join(", ")} ${names.length === 1 ? "is" : "are"} ${phrase}`];
  return [joinUnits(capitalize(phrase))];
}

/** The incubation line(s) of a digest card, grouped the same way; 37 °C unless NEB gives another. */
export function buildIncubationLines(enzymes: readonly string[]): string[] {
  const entries = groupByCondition(enzymes, (key) => `${NEB_INCUBATION_C.get(key) ?? 37} °C, 1 h`);
  if (entries.length > 1) return perGroupLines(entries).map(joinUnits);
  return [joinUnits(entries[0]?.[0] ?? "37 °C, 1 h")];
}

// ── Card fit ────────────────────────────────────────────────────────────────
// A card is sized from the rows its text wraps to, not from its line count.
// The figures come from a live check of the built plugin and
// Obsidian's canvas CSS: text is 16 px at line height 1.5; the preview pads
// 16 px at each side, keeps up to 16 px of space above and below, leaves 16 px
// between paragraphs and lists, and adds 0.075em (about 2.4 px) around each
// list item; a list item's text starts 30 px further in; a scrollbar takes
// 15 px. A 280 px card has 231 px of text beside a scrollbar (the width that
// decides how many rows a card that is too short wraps to). The measured rows
// ran 7.8 px a character, so a row holds 29 characters and a list row 25. The
// 2 px of slack covers rounding.
const CARD_SCROLLBAR_PX = 15;
const CARD_LIST_INDENT_PX = 30;
const CARD_CHAR_PX = 7.8;
const CARD_TEXT_PX = CARD_W - 2 - 2 * 16 - CARD_SCROLLBAR_PX;
export const CARD_FIT = {
  border: 2,
  slack: 2,
  padY: 16,
  rowH: 24,
  blockGap: 16,
  itemGap: 3,
  rowChars: Math.floor(CARD_TEXT_PX / CARD_CHAR_PX),
  listRowChars: Math.floor((CARD_TEXT_PX - CARD_LIST_INDENT_PX) / CARD_CHAR_PX),
};

/** Rows `line` wraps to at `perRow` characters: it breaks after a space or a hyphen, never inside a no-break space. */
function wrappedRows(line: string, perRow: number): number {
  let rows = 1;
  let used = 0;
  line.split(" ").forEach((word, w) => {
    (word.match(/[^-]+-?|-/g) ?? [""]).forEach((piece, p) => {
      const gap = used > 0 && w > 0 && p === 0 ? 1 : 0;
      if (used > 0 && used + gap + piece.length > perRow) {
        rows += 1;
        used = piece.length;
      } else {
        used += gap + piece.length;
      }
      if (used > perRow) {
        rows += Math.floor((used - 1) / perRow);
        used = ((used - 1) % perRow) + 1;
      }
    });
  });
  return rows;
}

/**
 * The height (px) a 280 px wide card needs to show `text` with no clipping and
 * no scrollbar. Paragraphs are separated by a blank line; `- ` and `1) ` lines
 * are list items.
 */
export function fitCardHeight(text: string): number {
  let rows = 0;
  let items = 0;
  for (const line of text.split("\n")) {
    if (line === "") continue;
    const marker = /^(?:- |\d+[.)] )/.exec(line);
    if (marker) items += 1;
    rows += wrappedRows(marker ? line.slice(marker[0].length) : line, marker ? CARD_FIT.listRowChars : CARD_FIT.rowChars);
  }
  const blocks = text.split("\n\n").length;
  return CARD_FIT.border + CARD_FIT.slack + 2 * CARD_FIT.padY + (blocks - 1) * CARD_FIT.blockGap + items * CARD_FIT.itemGap + rows * CARD_FIT.rowH;
}

/** `fitCardHeight`, never below the card's standard height `base`. */
export function cardHeightFor(text: string, base: number = CARD_H): number {
  return Math.max(base, fitCardHeight(text));
}

function buildDigestText(
  enzymes: readonly string[],
  linearizesVector = false,
): { text: string; extraHeight: number } {
  const list = enzymes.slice(0, 4).join(", ");
  const more = enzymes.length > 4 ? `, +${enzymes.length - 4} more` : "";
  // For Gibson with a PCR insert, the digest only opens the vector; the
  // insert gets its overlaps from the primers.
  const incubation = linearizesVector ? ["37 °C, 1 h"] : buildIncubationLines(enzymes);
  const inactivation = linearizesVector ? ["Gel-purify the backbone"] : buildInactivationLines(enzymes);
  const text = [
    linearizesVector ? "**Linearize vector**" : "**Digest**",
    "",
    `Enzymes: ${list}${more}`,
    ...incubation,
    ...inactivation,
  ].join("\n");
  return { text, extraHeight: cardHeightFor(text) - CARD_H };
}

function buildPcrText(primerCount: number, insertName: string): string {
  return [
    "**PCR**",
    "",
    `Amplify ${insertName}`,
    `${primerCount} primer${primerCount === 1 ? "" : "s"}`,
    "Verify amplicon on gel",
  ].join("\n");
}

function buildAssemblyText(method: AssemblyMethod, enzymes: readonly string[], primerCount: number): string {
  if (method === "Gibson") {
    return [
      "**Gibson assembly**",
      "",
      "1× Gibson assembly master mix",
      "50 °C, 60 min",
      `Insert + vector (${primerCount > 0 ? "PCR" : "fragments"})`,
    ].join("\n");
  }
  if (method === "PCR") {
    return [
      "**PCR assembly**",
      "",
      "Overlap-extension or SOEing",
      `${primerCount} primer${primerCount === 1 ? "" : "s"}`,
      "Gel-purify final amplicon",
    ].join("\n");
  }
  if (method === "Golden Gate") {
    // Type IIS one-pot card. Picks the first Type IIS
    // enzyme from the digest list if present; otherwise defaults to
    // BsaI (the most common workhorse). The cycle parameters are the
    // canonical NEB / Engler / Marillonnet protocol — 30 cycles of
    // 37 °C 5 min (digest) + 16 °C 5 min (ligate), then a single
    // 55 °C heat-kill / final-cut step.
    const enz = pickGoldenGateEnzyme(enzymes);
    // The overhang length is the enzyme's own (SapI leaves 3 bases, the
    // BsaI family 4), read from the restrict.ts metadata. NEB's -HF and v2
    // forms cut where their parent does, so they read the parent's entry.
    const key = enz.toLowerCase().trim();
    const overhang = findEnzyme(TYPE_IIS_PARENT.get(key) ?? key)?.typeIIs?.overhangLength;
    return [
      "**Golden Gate assembly**",
      "",
      `Type IIS enzyme: ${enz}`,
      "30× (37 °C 5 min / 16 °C 5 min)",
      `${overhang === undefined ? "Sticky" : `${overhang}-bp`} overhangs · one-pot`,
    ].join("\n");
  }
  // Ligation default
  return [
    "**Ligation**",
    "",
    "T4 DNA ligase",
    "16 °C overnight (or RT, 10 min)",
    enzymes.length > 0
      ? `Sticky/blunt ends: ${enzymes.slice(0, 2).join(", ")}`
      : "Confirm compatible ends",
  ].join("\n");
}

const TYPE_IIS_NAMES: ReadonlySet<string> = new Set(["bsai", "bsmbi", "esp3i", "sapi", "bbsi", "aari", "paqci"]);
// NEB's high-fidelity and v2 forms of a Type IIS enzyme, keyed to the parent
// that restrict.ts knows (same site, same offsets).
const TYPE_IIS_PARENT: ReadonlyMap<string, string> = new Map([
  ["bsai-hf", "bsai"],
  ["bsai-hfv2", "bsai"],
  ["bsmbi-v2", "bsmbi"],
]);

/**
 * Pick a Type IIS enzyme name from the caller's digest enzyme list.
 * Prefers a known Type IIS enzyme; falls back to "BsaI" when none of
 * the supplied enzymes is a Golden Gate workhorse. Pure function.
 *
 * the name list is kept local; the overhang length of the
 * picked enzyme comes from `findEnzyme` in restrict.ts.
 */
function pickGoldenGateEnzyme(enzymes: readonly string[]): string {
  for (const e of enzymes) {
    if (typeof e !== "string") continue;
    const key = e.toLowerCase().trim();
    if (TYPE_IIS_NAMES.has(key) || TYPE_IIS_PARENT.has(key)) {
      return e;
    }
  }
  return "BsaI";
}

function buildQcText(method: AssemblyMethod): string {
  if (method === "Gibson" || method === "PCR") {
    return [
      "**QC**",
      "",
      "1) Transform DH5α",
      "2) Colony PCR (3–6 colonies)",
      "3) Sanger sequence positive",
    ].join("\n");
  }
  if (method === "Golden Gate") {
    // Golden Gate QC: blue/white screen on chromogenic
    // marker (most Golden Gate destination vectors carry an lacZ
    // cassette that is lost on correct assembly) + diagnostic digest
    // to confirm fragment order, plus optional Sanger.
    return [
      "**QC**",
      "",
      "1) Transform; blue/white screen",
      "2) Mini-prep + diagnostic Type IIS",
      "3) Sanger across junctions",
    ].join("\n");
  }
  return [
    "**QC**",
    "",
    "1) Transform DH5α",
    "2) Mini-prep + diagnostic digest",
    "3) Sanger across junction",
  ].join("\n");
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function pickAssemblyMethod(raw: AssemblyMethod | string | undefined): AssemblyMethod {
  if (raw === "Gibson" || raw === "Ligation" || raw === "PCR" || raw === "Golden Gate") return raw;
  // String fallback for HTTP/MCP callers that pass arbitrary casings.
  const lower = String(raw ?? "").trim().toLowerCase();
  if (lower === "gibson") return "Gibson";
  if (lower === "pcr") return "PCR";
  if (lower === "ligation" || lower === "ligate") return "Ligation";
  // Accept several common casings for Golden Gate. Includes
  // a few hyphenated / camelCase variants because MCP/HTTP callers
  // historically use "goldengate" (no space), the matching gibson.ts
  // engine uses "goldengate" too, and the modal exposes "Golden Gate".
  if (lower === "golden gate" || lower === "goldengate" || lower === "golden-gate") {
    return "Golden Gate";
  }
  return "Gibson";
}

export function normalizeStrategyCanvasWorkbenchWorkflow(
  raw: AssemblyMethod | string | undefined,
): StrategyCanvasWorkbenchWorkflow {
  const lower = String(raw ?? "").trim().toLowerCase();
  if (!lower) return "strategy";
  if (lower === "digest" || lower === "restriction digest" || lower === "restriction-digest") return "digest";
  if (lower === "pcr" || lower === "pcr assembly" || lower === "pcr-product") return "pcr";
  if (lower === "gibson" || lower === "gibson assembly") return "gibson";
  if (
    lower === "golden gate"
    || lower === "goldengate"
    || lower === "golden-gate"
    || lower === "golden gate assembly"
    || lower === "goldengate assembly"
    || lower === "golden-gate assembly"
  ) {
    return "golden-gate";
  }
  if (
    lower === "ligation"
    || lower === "ligate"
    || lower === "subclone"
    || lower === "subcloning"
    || lower === "subclone insert"
    || lower === "ligation assembly"
  ) {
    return "ligation";
  }
  if (lower === "overview" || lower === "plasmid overview") return "overview";

  const method = pickAssemblyMethod(raw);
  if (method === "PCR") return "pcr";
  if (method === "Gibson") return "gibson";
  if (method === "Golden Gate") return "golden-gate";
  if (method === "Ligation") return "ligation";
  return "strategy";
}

export function strategyCanvasWorkbenchWorkflowLabel(
  workflow: StrategyCanvasWorkbenchWorkflow,
): string {
  switch (workflow) {
    case "digest":
      return "Digest";
    case "pcr":
      return "PCR";
    case "gibson":
      return "Gibson";
    case "golden-gate":
      return "Golden Gate";
    case "ligation":
      return "Ligation";
    case "overview":
      return "Overview";
    case "strategy":
      return "Strategy";
  }
}

/**
 * Return true if any two nodes occupy the same bounding rectangle.
 * Cheap O(n²) check — node counts are tiny (<= ~20).
 */
function hasOverlappingNodes(nodes: readonly CanvasNode[]): boolean {
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i];
      const b = nodes[j];
      // Two rectangles overlap iff they overlap on both axes. Strict
      // inequality so cards that share an edge (e.g. neighbouring
      // columns at exactly x = colX(1)) are not flagged.
      const xOverlap = a.x < b.x + b.width && b.x < a.x + a.width;
      const yOverlap = a.y < b.y + b.height && b.y < a.y + a.height;
      if (xOverlap && yOverlap) return true;
    }
  }
  return false;
}

// ── Exports for tests ───────────────────────────────────────────────────────

/** Exposed for tests so they can sanity-check layout coordinates. */
export const STRATEGY_CANVAS_LAYOUT = {
  CARD_W,
  CARD_H,
  COL_GAP,
  REPORTS_COL_GAP,
  ROW_GAP,
  colX,
  rowY,
  REPORTS_MAX,
} as const;

// ── Primer-fallback helpers ─────────────────────────────────────
//
// Pure helpers exposed for the operation layer + test harness. The
// canvas engine itself never reads frontmatter — the caller assembles a
// `PrimerSpec[]` list using these helpers. Keeping the parse + resolve
// step here (rather than in `operations.ts`) means tests can exercise
// the fallback without bundling the entire operations module.

/**
 * Pull a string list out of a plasmid frontmatter object, looking under
 * `primers` first (the canonical key) and falling back to `oligos` as a
 * synonym. Returns the raw entries (still wrapped in [[wikilinks]] /
 * pipe aliases / `.md` suffixes); callers should pass each through
 * `resolvePrimerPath` to land a concrete vault path.
 */
export function readPrimerListFromFrontmatter(
  fm: Record<string, unknown> | null | undefined,
): string[] {
  if (!fm || typeof fm !== "object") return [];
  const raw = (fm as Record<string, unknown>).primers ?? (fm as Record<string, unknown>).oligos;
  const out: string[] = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) if (typeof entry === "string") out.push(entry.trim());
  } else if (typeof raw === "string") {
    out.push(raw.trim());
  }
  return out.filter((s) => s.length > 0);
}

/**
 * Clean a wikilink-or-basename style frontmatter entry into a vault path
 * string. Strips `[[...]]` brackets, splits alias pipes (`Foo|alias` →
 * `Foo`), and returns the result as-is — callers must still resolve it
 * against the vault. Returns `null` when the cleaned string is empty.
 */
export function cleanPrimerLink(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim();
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Resolution policy: when the explicit `primerPaths` list is supplied
 * (even as an empty array) it wins. Otherwise, fall back to the
 * plasmid's frontmatter `primers` (or `oligos`) array. The operation
 * layer in `operations.ts` calls this before kicking off the
 * vault-resolution loop. Pulled into the engine module so tests can
 * exercise the override behavior without bundling the full operation
 * surface.
 *
 * distinguish "explicit empty array" (`[]` — caller
 * intentionally says no primers) from "absent" (`undefined` — caller
 * doesn't care, fall back to frontmatter). An empty array must not trigger
 * the frontmatter fallback, which would re-introduce primers the caller
 * meant to omit.
 */
export function resolvePrimerInputs(
  explicit: readonly string[] | undefined,
  fm: Record<string, unknown> | null | undefined,
): string[] {
  if (Array.isArray(explicit)) {
    return explicit.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
  }
  return readPrimerListFromFrontmatter(fm);
}

/**
 * Predicate that decides whether a frontmatter blob
 * represents an operation-report note (the canvas-strategy engine then
 * lifts these into the rightmost Reports column).
 *
 * Accepts `molbio-kind: operation-report`, `molbio-kind: molbio-operation-
 * report`, and notes written with the bare `kind:` field or the
 * `type:` field, including notes created before the `molbio-` prefix
 * convention.
 *
 * Lives in the engine module so each accepted shape can be verified
 * without bundling the full operation surface.
 */
export function isOperationReportFrontmatter(
  fm: Record<string, unknown> | null | undefined,
): boolean {
  if (!fm) return false;
  const kindRaw = (fm as Record<string, unknown>)["molbio-kind"]
    ?? (fm as Record<string, unknown>).kind
    ?? (fm as Record<string, unknown>).type;
  const kind = typeof kindRaw === "string" ? kindRaw.trim().toLowerCase() : "";
  return kind === "operation-report" || kind === "molbio-operation-report";
}
