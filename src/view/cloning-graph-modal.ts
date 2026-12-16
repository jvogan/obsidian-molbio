/**
 * cloning-graph-modal.ts - Cloning Scheme Graph view.
 *
 * Architecture-diagram style renderer for cloning workflows
 * (Gibson / Ligation / PCR / Golden Gate). Reads the same
 * `BuildStrategyCanvasInput` shape that the Strategy Canvas engine
 * consumes, but instead of emitting an Obsidian JSON Canvas file, it
 * renders an interactive in-modal graph:
 *
 *   - One column per workflow role: SAMPLES → INSERTS → PRIMERS →
 *     STEPS → ASSEMBLY → QC → FINAL (+ REPORTS if any).
 *   - Flat node cards with a title and a wrapping descriptor.
 *   - Numbered connectors routed around intervening cards.
 *   - Active spine (SAMPLES → STEPS → ASSEMBLY → QC + FINAL)
 *     highlighted with `var(--text-accent)`; off-spine inputs
 *     (primers branching into PCR) rendered muted by default.
 *   - Click a node to inspect it or follow its neighbors.
 *
 * The layout math is a pure helper (`computeCloningGraphLayout`) so
 * tests can exercise it without an Obsidian runtime. The Modal class
 * binds it to DOM + SVG.
 *
 * Lazy-loaded: this module is `await import()`'d from
 * `main.ts` so the cold-start bundle stays trim.
 *
 * Companion to `strategy-canvas-modal.ts` - same inputs, different
 * surface. The Strategy Canvas modal writes a `.canvas` file to disk
 * (static, Obsidian renders it); this modal renders the same data
 * INTERACTIVELY inside its own modal frame (no file I/O, view-only).
 */

import { reportViewFailure } from "./view-action";
import { App, FuzzySuggestModal, renderResults, type FuzzyMatch, TFile } from "obsidian";
import { cloningGraphScreen } from "./cloning-graph-screen";
import { captureAndRestoreFocus } from "./modal-utils";
import { setSvgAccessibleLabel } from "../util/svg-accessible-label";
import { MolBioModal } from "./molbio-modal";
import { renderModalFooter } from "./modal-footer-actions";
import { peekRestorablePersistedState, splitListInput } from "./strategy-canvas-preview";
import { readAllRelation } from "../molbio-relation-keys";
import { readCloningNoteMetadata } from "../cloning-note-metadata";
import { vaultLocalStorageKey } from "../util/vault-namespace";
import { isDefaultScopePath } from "../vault-scope";
import {
  type AssemblyMethod,
  type BuildStrategyCanvasInput,
  type PrimerSpec,
} from "../notebook-canvas-strategy";
import type { Plasmid } from "../plasmid/types";
import { extractPlasmidBlockBody, hasPlasmidBlock } from "../plasmid/feature-yaml";
import { recordModalOpen, type ModalSource } from "../usage-counts";
import { notify } from "../util/notify";

// Form labels carry no trailing colon.

// ── Layout constants ────────────────────────────────────────────────────────

/** Card width in px. */
const CARD_W = 220;
/** Card height in px. */
const CARD_H = 72;
/** Gap between columns in px. */
const COL_GAP = 48;
/** Gap between rows within a column in px. */
const ROW_GAP = 24;
/** Outer padding around the layout in px. */
const PAD = 40;

const COL_STRIDE = CARD_W + COL_GAP; // 300
const ROW_STRIDE = CARD_H + ROW_GAP; // 96

// ── Pure types ──────────────────────────────────────────────────────────────

/**
 * The eight workflow columns. Each role lands in exactly one column;
 * the column index drives the x-coordinate (see `colX`).
 */
export type CloningGraphRole =
  | "samples"
  | "inserts"
  | "primers"
  | "steps"
  | "assembly"
  | "qc"
  | "final"
  | "reports";

const ROLE_COLUMN: Record<CloningGraphRole, number> = {
  samples: 0,
  inserts: 1,
  primers: 2,
  steps: 3,
  assembly: 4,
  qc: 5,
  final: 6,
  reports: 7,
};

const ROLE_LABEL: Record<CloningGraphRole, string> = {
  samples: "SAMPLES",
  inserts: "INSERTS",
  primers: "PRIMERS",
  steps: "STEPS",
  assembly: "ASSEMBLY",
  qc: "QC",
  final: "FINAL",
  reports: "REPORTS",
};

export interface CloningGraphNode {
  /** Stable id (e.g. "backbone", "primer-0", "digest"). */
  id: string;
  /** Column index 0..7 (see `ROLE_COLUMN`). */
  column: number;
  /** Row index within the column (0..N-1). */
  row: number;
  /** Render x-coordinate in the SVG viewport. */
  x: number;
  /** Render y-coordinate in the SVG viewport. */
  y: number;
  /** Card width (mirrors `CARD_W`). */
  width: number;
  /** Card height (mirrors `CARD_H`). */
  height: number;
  /** Bold heading text. */
  title: string;
  /** 1-line descriptor below the heading. */
  subtitle: string;
  /** Role token - drives the column class. */
  role: CloningGraphRole;
  /** True when the node is part of the SAMPLES → ASSEMBLY → QC + FINAL spine. */
  isOnActiveSpine: boolean;
  /** Vault path if this node maps to a markdown note (clickable). */
  plasmidPath?: string;
  /** True when the step has no user-supplied detail yet (its subtitle says so). */
  isUnconfigured?: boolean;
}

export interface CloningGraphEdge {
  id: string;
  fromId: string;
  toId: string;
  /** Optional short label (e.g. "amplify", "linearized"). */
  label?: string;
  /** Sequence number rendered as the yellow circle marker (1..N). */
  sequenceNumber: number;
  /** True when both endpoints sit on the active spine. */
  isOnActiveSpine: boolean;
}

export interface CloningGraphLayout {
  nodes: CloningGraphNode[];
  edges: CloningGraphEdge[];
  /** Overall SVG viewport width. */
  width: number;
  /** Overall SVG viewport height. */
  height: number;
  /** Assembly method label (e.g. "Gibson", "Golden Gate"). */
  method: AssemblyMethod;
}

// ── Pure helpers ────────────────────────────────────────────────────────────

/** Column x-coordinate (left edge of the card). */
export function colX(col: number): number {
  return PAD + col * COL_STRIDE;
}

/** Row y-coordinate (top edge of the card). */
export function rowY(row: number): number {
  return PAD + row * ROW_STRIDE;
}

/**
 * Render-stage layout: lays out one node per column-role, plus a row
 * of primer cards (col 2) when the input includes primers. Returns a
 * pure data shape - no DOM or SVG. The modal's `onOpen` walks this
 * structure to build the SVG.
 *
 * Active spine: the bright horizontal chain from SAMPLES → (the step
 * the backbone routes through) → ASSEMBLY → QC → FINAL. Insert,
 * primers, the off-path step (e.g. PCR when it sits on the insert's
 * feeder line), and reports are scaffold and render muted, giving a
 * "bright spine over muted scaffold" hierarchy. The spine is
 * derived from the routing decisions (hasDigest / willPcr) and
 * stamped only on the chain nodes; everything else stays muted.
 */
export function computeCloningGraphLayout(
  input: BuildStrategyCanvasInput,
): CloningGraphLayout {
  const method = pickAssemblyMethod(input.assemblyMethod);
  const primers = Array.isArray(input.primers) ? input.primers : [];
  const enzymes = Array.isArray(input.digestEnzymes)
    ? input.digestEnzymes.filter((e): e is string => typeof e === "string" && e.trim().length > 0)
    : [];
  const insertName = (input.insertName ?? "").trim() || "Insert";

  // Precompute spine membership BEFORE we
  // emit nodes. The spine is the chain of WORKFLOW STEPS that the
  // backbone passes through:
  //   backbone → (digest if hasDigest else nothing) → assembly → qc → final
  // One-pot Type IIS Golden Gate performs restriction + ligation in a single
  // reaction, so it does not emit a separate pre-assembly Digest step.
  const isOnePotGoldenGate = method === "Golden Gate"
    && enzymes.some((e) => isTypeIIsEnzymeName(e));
  const hasDigest = enzymes.length > 0 && !isOnePotGoldenGate;
  const willPcr = primers.length > 0;

  const nodes: CloningGraphNode[] = [];

  // SAMPLES (backbone, col 0) - spine.
  const backboneTitle = input.plasmid.name;
  const backboneSubtitle = `${input.plasmid.length || "?"} bp · ${input.plasmid.topology ?? "circular"}`;
  nodes.push(
    makeNode("backbone", "samples", 0, {
      title: backboneTitle,
      subtitle: backboneSubtitle,
      plasmidPath: input.plasmid.path,
      isOnActiveSpine: true,
    }),
  );

  // INSERTS (col 1) - scaffold/feeder.
  const insertSubtitle = `for ${input.plasmid.name}`;
  nodes.push(
    makeNode("insert", "inserts", 0, {
      title: insertName,
      subtitle: insertSubtitle,
      isOnActiveSpine: false,
    }),
  );

  // PRIMERS (col 2) - scaffold feeders, never on the bright spine.
  // Renders one card per primer, stacked top-to-bottom.
  const primerIds: string[] = [];
  primers.slice(0, 12).forEach((primer, index) => {
    const id = `primer-${index}`;
    const title = `Primer ${index + 1}`;
    const subtitle =
      (primer.path && primer.path.trim().length > 0)
        ? primer.path.trim()
        : ((primer.name ?? "").trim() || `(primer ${index + 1})`);
    nodes.push(
      makeNode(id, "primers", index, {
        title,
        subtitle,
        plasmidPath: primer.path,
        isOnActiveSpine: false,
      }),
    );
    primerIds.push(id);
  });

  // STEPS (col 3) - digest sits on the backbone's spine; PCR sits on
  // the insert's feeder line (scaffold).
  if (hasDigest) {
    const enzList = enzymes.slice(0, 4).join(", ");
    const more = enzymes.length > 4 ? `, +${enzymes.length - 4}` : "";
    nodes.push(
      makeNode("digest", "steps", 0, {
        title: "Digest",
        subtitle: `${enzList}${more}`,
        isOnActiveSpine: true,
      }),
    );
  }
  if (willPcr) {
    nodes.push(
      makeNode("pcr", "steps", hasDigest ? 1 : 0, {
        title: "PCR",
        subtitle: `Amplify ${insertName} · ${primers.length} primer${primers.length === 1 ? "" : "s"}`,
        isOnActiveSpine: false,
      }),
    );
  }

  // ASSEMBLY (col 4) - spine. Only facts the user supplied are shown; a
  // step with none says so instead of inventing reaction conditions.
  nodes.push(
    makeNode("assembly", "assembly", 0, {
      title: assemblyTitle(method),
      subtitle: assemblySubtitle(method, enzymes, primers.length),
      isOnActiveSpine: true,
    }),
  );

  // QC (col 5) - spine. The graph holds no verification plan.
  nodes.push(
    makeNode("qc", "qc", 0, {
      title: "Quality control",
      subtitle: UNCONFIGURED,
      isOnActiveSpine: true,
    }),
  );

  // FINAL (col 6) - spine.
  const finalSubtitle = insertName.toLowerCase() === input.plasmid.name.trim().toLowerCase()
    ? input.plasmid.name
    : `${input.plasmid.name} + ${insertName}`;
  nodes.push(
    makeNode("final", "final", 0, {
      title: "Final plasmid",
      subtitle: finalSubtitle,
      isOnActiveSpine: true,
    }),
  );

  // REPORTS (col 7) - purely referential, never on active spine.
  const reports = Array.isArray(input.reports) ? input.reports.slice(0, 5) : [];
  reports.forEach((report, index) => {
    const id = `report-${index}`;
    const title = `Report ${index + 1}`;
    const subtitle =
      (report.path && report.path.trim().length > 0)
        ? report.path.trim()
        : ((report.name ?? "").trim() || `Report ${index + 1}`);
    nodes.push(
      makeNode(id, "reports", index, {
        title,
        subtitle,
        plasmidPath: report.path,
        isOnActiveSpine: false,
      }),
    );
  });

  // ── Edges ──────────────────────────────────────────────────────────────
  // Emit in causal stage order (inputs into STEPS first, then STEPS into
  // ASSEMBLY, then ASSEMBLY outputs, then REPORTS) so numbered steps match
  // actual bench execution order.
  const edges: CloningGraphEdge[] = [];
  let seq = 1;
  const push = (fromId: string, toId: string, label?: string, onSpine = true): void => {
    edges.push({
      id: `edge-${edges.length}`,
      fromId,
      toId,
      label,
      sequenceNumber: seq++,
      isOnActiveSpine: onSpine,
    });
  };

  const digestPcrAmplicon = method === "Ligation" && willPcr && hasDigest;

  // Stage 1: Inputs feeding preparation steps (Digest / PCR).
  if (hasDigest) {
    push("backbone", "digest", "digest");
  }
  if (willPcr) {
    push("insert", "pcr", "amplify", false);
    for (const pid of primerIds) {
      push(pid, "pcr", "primer", false);
    }
  } else if (hasDigest) {
    push("insert", "digest", "co-digest", false);
  }
  if (digestPcrAmplicon) {
    push("pcr", "digest", "digest amplicon", false);
  }

  // Stage 2: Prepared fragments or direct inputs feeding ASSEMBLY.
  if (hasDigest) {
    push("digest", "assembly", "linearized");
  } else {
    push("backbone", "assembly", isOnePotGoldenGate ? "one-pot" : "vector");
  }
  if (willPcr && !digestPcrAmplicon) {
    push("pcr", "assembly", "amplicon", false);
  } else if (!willPcr && !hasDigest) {
    push("insert", "assembly", isOnePotGoldenGate ? "part" : "insert", false);
  }
  if (!willPcr) {
    for (const pid of primerIds) {
      push(pid, "assembly", "primer", false);
    }
  }

  // Stage 3: Spine endpoints - assembly → qc, assembly → final.
  push("assembly", "qc", "verify");
  push("assembly", "final", "yields");

  // Reports chain (off-spine, after FINAL).
  let prev: string = "final";
  for (let i = 0; i < reports.length; i++) {
    const id = `report-${i}`;
    push(prev, id, "report", false);
    prev = id;
  }

  // Compute viewport.
  const lastCol = reports.length > 0 ? 7 : 6;
  const maxRows = Math.max(
    1,
    nodes.reduce((acc, n) => Math.max(acc, n.row + 1), 1),
  );
  const width = colX(lastCol) + CARD_W + PAD;
  const height = rowY(maxRows - 1) + CARD_H + PAD;

  return { nodes, edges, width, height, method };
}

interface NodeOpts {
  title: string;
  subtitle: string;
  plasmidPath?: string;
  isOnActiveSpine: boolean;
}

function makeNode(id: string, role: CloningGraphRole, row: number, opts: NodeOpts): CloningGraphNode {
  const column = ROLE_COLUMN[role];
  return {
    id,
    column,
    row,
    x: colX(column),
    y: rowY(row),
    width: CARD_W,
    height: CARD_H,
    title: opts.title,
    subtitle: opts.subtitle,
    role,
    isOnActiveSpine: opts.isOnActiveSpine,
    plasmidPath: opts.plasmidPath,
    ...(opts.subtitle === UNCONFIGURED ? { isUnconfigured: true } : {}),
  };
}

function pickAssemblyMethod(raw: string | undefined): AssemblyMethod {
  if (raw === "Gibson" || raw === "Ligation" || raw === "PCR" || raw === "Golden Gate") return raw;
  const lower = String(raw ?? "").trim().toLowerCase();
  if (lower === "gibson") return "Gibson";
  if (lower === "pcr") return "PCR";
  if (lower === "ligation" || lower === "ligate") return "Ligation";
  if (lower === "golden gate" || lower === "goldengate" || lower === "golden-gate") return "Golden Gate";
  return "Gibson";
}

function assemblyTitle(method: AssemblyMethod): string {
  if (method === "Gibson") return "Gibson assembly";
  if (method === "Golden Gate") return "Golden Gate assembly";
  if (method === "PCR") return "PCR assembly";
  return "Ligation";
}

/** Subtitle of a step the graph has no detail for (kept in step with the Strategy Canvas wording). */
const UNCONFIGURED = "Unconfigured — edit in Strategy Canvas";

function assemblySubtitle(method: AssemblyMethod, enzymes: readonly string[], primerCount: number): string {
  if (method === "Gibson" && primerCount > 0) {
    const enzSuffix = enzymes.length > 0 ? ` · ${enzymes.slice(0, 2).join(", ")}` : "";
    return `Overlap assembly · ${primerCount} primer${primerCount === 1 ? "" : "s"}${enzSuffix}`;
  }
  if (method === "Golden Gate") {
    const enz = enzymes.find((e) => isTypeIIsEnzymeName(e));
    return enz ? `${enz} · one-pot Type IIS` : UNCONFIGURED;
  }
  if (method === "PCR" && primerCount > 0) return `Overlap-extension · ${primerCount} primer${primerCount === 1 ? "" : "s"}`;
  if (method === "Ligation" && enzymes.length > 0) return `T4 ligase · ${enzymes.slice(0, 2).join(", ")} ends`;
  return UNCONFIGURED;
}

const TYPE_IIS = new Set([
  "bsai", "bsmbi", "esp3i", "sapi", "bbsi", "aari", "paqci",
  "bsmai", "btgzi", "bfuai", "eari", "mlyi", "foki", "bspqi", "btsi", "hgai",
]);

function isTypeIIsEnzymeName(raw: string): boolean {
  const normalized = raw.toLowerCase().trim();
  if (!normalized) return false;
  if (TYPE_IIS.has(normalized)) return true;
  const base = normalized.replace(/-(?:hfv?\d*|v\d+|fd)$/i, "");
  return TYPE_IIS.has(base);
}

/**
 * Build a bezier-curve path from `(sx,sy)` to `(tx,ty)` using a
 * horizontal control-point bias so the curve enters/exits the cards
 * horizontally. Exported for tests.
 */
export function buildBezierPath(sx: number, sy: number, tx: number, ty: number): string {
  const dx = Math.max(40, Math.min(120, Math.abs(tx - sx) * 0.45));
  return `M ${sx} ${sy} C ${sx + dx} ${sy} ${tx - dx} ${ty} ${tx} ${ty}`;
}

/**
 * Compute the midpoint of a horizontal bezier curve. Pure approximation
 * (t=0.5 on the cubic Bezier with the same control bias as
 * `buildBezierPath`). Used to position the numbered edge marker.
 */
export function bezierMidpoint(
  sx: number,
  sy: number,
  tx: number,
  ty: number,
): { x: number; y: number } {
  const dx = Math.max(40, Math.min(120, Math.abs(tx - sx) * 0.45));
  // Cubic Bezier at t=0.5: P = 0.125*(P0 + 3*P1 + 3*P2 + P3)
  const x = 0.125 * (sx + 3 * (sx + dx) + 3 * (tx - dx) + tx);
  const y = 0.125 * (sy + 3 * sy + 3 * ty + ty);
  return { x, y };
}

/** Theme tokens snapshot - exported so tests can assert the keys. */
export const CLONING_GRAPH_LAYOUT_CONSTANTS = Object.freeze({
  CARD_W,
  CARD_H,
  COL_GAP,
  ROW_GAP,
  PAD,
  COL_STRIDE,
  ROW_STRIDE,
});

/** Smallest label size, in px, the hub may draw the graph at. */
const HUB_MIN_LABEL_PX = 11;

/**
 * Fit zoom for the graph inside the Visualize hub: fit the box at up to 1x,
 * but never so small that the smallest label (`minLabelPx` at 1x) falls
 * under 11 px. A graph wider than the box at that size scrolls instead.
 */
export function hubCloningGraphFitZoom(
  box: { width: number; height: number },
  layout: { width: number; height: number },
  minLabelPx: number,
): number {
  const floor = HUB_MIN_LABEL_PX / minLabelPx;
  const fit = Math.min(box.width / layout.width, box.height / layout.height) * 0.95;
  return Math.max(floor, Math.min(1, fit));
}

/** Role label lookup - exported for tests + UI. */
export const CLONING_GRAPH_ROLE_LABEL: Readonly<Record<CloningGraphRole, string>> = ROLE_LABEL;

// ── Plasmid picker (re-uses Strategy Canvas convention) ─────────────────────

interface PlasmidPickerItem {
  file: TFile;
  basename: string;
  path: string;
}

const LOADING_SENTINEL_PATH = "__molbio_loading_sentinel__";
const LOADING_SENTINEL: PlasmidPickerItem = {
  file: null as unknown as TFile,
  basename: "Loading plasmid index…",
  path: LOADING_SENTINEL_PATH,
};

const RECENT_PLASMID_CACHE_BYPASS_MS = 120_000;

function shouldReadFileForPlasmid(app: App, file: TFile): boolean {
  if (!app) return false;
  const mtime = typeof file?.stat?.mtime === "number" ? file.stat.mtime : 0;
  if (mtime > 0 && Date.now() - mtime < RECENT_PLASMID_CACHE_BYPASS_MS) return true;
  const cache = app.metadataCache.getFileCache(file);
  if (!cache?.sections) return true;
  for (const sec of cache.sections) {
    if (sec.type === "code") return true;
  }
  return false;
}

export class CloningGraphPlasmidPickerModal extends FuzzySuggestModal<PlasmidPickerItem> {
  private items: PlasmidPickerItem[] = [];
  private loading = true;
  // Inline status region for warmup state, instead of a
  // per-click Notice toast that would stack when users repeatedly
  // hit ENTER on the loading sentinel.
  private inlineStatusEl: HTMLDivElement | null = null;

  constructor(app: App, private onPick: (item: PlasmidPickerItem) => void) {
    super(app);
    this.containerEl?.classList?.add("molbio-dialog-layer");
    captureAndRestoreFocus(this);
    this.setPlaceholder("Pick plasmid…");
    this.setInstructions([
      { command: "↑↓", purpose: "navigate" },
      { command: "↵", purpose: "select" },
      { command: "esc", purpose: "cancel" },
    ]);
  }

  onOpen(): void | Promise<void> {
    const opening = super.onOpen();
    // Inline status band — mounted above the input so the warmup state
    // is visible without firing a transient toast on every ENTER hit.
    // Uses the existing `molbio-inline-status` convention.
    const inputEl = (this as unknown as { inputEl: HTMLInputElement }).inputEl;
    if (inputEl?.parentElement) {
      this.inlineStatusEl = document.createElement("div");
      this.inlineStatusEl.addClass("molbio-inline-status");
      this.inlineStatusEl.setAttribute("role", "status");
      this.inlineStatusEl.setAttribute("aria-live", "polite");
      this.inlineStatusEl.setText("Loading plasmid index…");
      inputEl.parentElement.insertBefore(this.inlineStatusEl, inputEl);
    }
    this.collectItems().catch(error => reportViewFailure("Load plasmid index", error));
    return opening;
  }

  private async collectItems(): Promise<void> {
    const out: PlasmidPickerItem[] = [];
    const fallback: TFile[] = [];
    for (const file of this.app.vault.getMarkdownFiles()) {
      // Generated `__test_` / `__fixture_` notes and export copies are not sources.
      if (!isDefaultScopePath(file.path)) continue;
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      const kind = fm?.["molbio-kind"];
      if (typeof kind === "string" && kind.trim().toLowerCase() === "plasmid") {
        out.push({ file, basename: file.basename, path: file.path });
        continue;
      }
      if (typeof kind !== "string" || kind.trim().length === 0) {
        if (shouldReadFileForPlasmid(this.app, file)) {
          fallback.push(file);
        }
      }
    }
    for (const file of fallback) {
      try {
        const content = await this.app.vault.cachedRead(file);
        if (hasPlasmidBlock(content)) {
          out.push({ file, basename: file.basename, path: file.path });
        }
      } catch {
        // skip unreadable files
      }
    }
    out.sort((a, b) => a.basename.localeCompare(b.basename));
    this.items = out;
    this.loading = false;
    // Clear the inline warmup status once the index is ready.
    if (this.inlineStatusEl) {
      this.inlineStatusEl.remove();
      this.inlineStatusEl = null;
    }
    (this as unknown as { inputEl: HTMLInputElement }).inputEl?.dispatchEvent(new Event("input"));
  }

  getItems(): PlasmidPickerItem[] {
    if (this.loading) return [LOADING_SENTINEL];
    return this.items;
  }

  getItemText(item: PlasmidPickerItem): string {
    if (item.path === LOADING_SENTINEL_PATH) return item.basename;
    return `${item.basename} — ${item.path}`;
  }

  renderSuggestion(match: FuzzyMatch<PlasmidPickerItem>, el: HTMLElement): void {
    el.addClass("mod-complex");
    const content = el.createDiv({ cls: "suggestion-content" });
    renderResults(content.createDiv({ cls: "suggestion-title" }), match.item.basename, match.match);
    if (match.item.path !== LOADING_SENTINEL_PATH) {
      renderResults(content.createDiv({ cls: "suggestion-note" }), match.item.path, match.match,
        -(match.item.basename.length + 3));
    }
  }

  onChooseItem(item: PlasmidPickerItem): void {
    if (item.path === LOADING_SENTINEL_PATH) return;
    this.onPick(item);
  }

  selectSuggestion(
    value: FuzzyMatch<PlasmidPickerItem>,
    evt: MouseEvent | KeyboardEvent,
  ): void {
    if (value.item.path === LOADING_SENTINEL_PATH) {
      (evt as { preventDefault?: () => void }).preventDefault?.();
      // Reflect the still-loading state in the inline status band rather
      // than stacking transient toasts.
      if (this.inlineStatusEl) {
        this.inlineStatusEl.setText("Loading plasmid index — try again in a moment.");
      }
      return;
    }
    super.selectSuggestion(value, evt);
  }
}

// ── Modal ───────────────────────────────────────────────────────────────────

export interface CloningGraphModalOptions {
  /** Vault path of the picked plasmid (drives the page header). */
  targetPath: string;
  /** Display basename. */
  targetBasename: string;
  /** Assembly method override (defaults to Gibson). */
  assemblyMethod?: AssemblyMethod;
  /** Optional primer specs - passed straight through to the engine input. */
  primers?: readonly PrimerSpec[];
  /** Optional digest enzymes. */
  digestEnzymes?: readonly string[];
  /** Optional insert name (defaults to "Insert"). */
  insertName?: string;
}

let methodIdSeq = 0;

export class CloningGraphModal extends MolBioModal {
  private readonly cloneOpts: CloningGraphModalOptions;
  private layout: CloningGraphLayout | null = null;
  private sourceLayout: CloningGraphLayout | null = null;
  private routes: ReturnType<typeof cloningGraphScreen>["routes"] = new Map();
  private rootEl!: HTMLDivElement;
  private graphEl: HTMLDivElement | null = null;
  private svgEl: SVGSVGElement | null = null;
  private detailEl: HTMLDivElement | null = null;
  private nodeEls: Map<string, HTMLButtonElement> = new Map();
  private selectedNodeId: string | null = null;
  private currentZoom = 1;
  private inOverview = false;
  private methodSelectEl: HTMLSelectElement | null = null;
  private pendingFitFrame: number | null = null;
  private pendingFitTimers: number[] = [];
  private userInteractedWithViewport = false;
  private programmaticScrollPending = false;
  private detachViewportListeners: (() => void) | null = null;
  private provenanceHydrated = false;
  private userChangedMethod = false;

  // Hub-embed mode (see ConstructDepsModal for the same pattern).
  private readonly hubEmbed: boolean;
  private hubHost: HTMLElement | null = null;
  private hubMounted = false;

  constructor(
    app: App,
    opts: CloningGraphModalOptions,
    options: { hubEmbed?: boolean; hubContainer?: HTMLElement } = {},
  ) {
    super(app, { title: `Cloning graph - ${opts.targetBasename}` });
    this.cloneOpts = opts;
    this.hubEmbed = options.hubEmbed === true;
    this.hubHost = options.hubContainer ?? null;
  }

  onOpen(): void {
    if (this.hubEmbed) {
      // Hub-driven mount; the hub calls `mountIntoHub`.
      // Skip super.onOpen() — the workspace-inert + live region setup
      // belongs to standalone modal mode only; the hub host owns its own.
      return;
    }
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-cloning-graph-modal");
    this.mountCloningGraphTree(contentEl);
    renderModalFooter(contentEl, this, { actions: [] });
  }

  /** Mount the cloning graph UI into a hub-supplied container. */
  mountIntoHub(host: HTMLElement): void {
    if (this.hubMounted) return;
    this.hubHost = host;
    host.empty();
    host.addClass("molbio-cloning-graph-modal");
    host.addClass("molbio-visualize-hub-tab-strategy");
    this.mountCloningGraphTree(host);
    this.hubMounted = true;
  }

  private mountCloningGraphTree(container: HTMLElement): void {
    this.rootEl = container.createDiv({ cls: "molbio-cloning-graph-root" });

    this.renderToolbar();
    const body = this.rootEl.createDiv({ cls: "molbio-cloning-graph-body" });
    this.graphEl = body.createDiv({ cls: "molbio-cloning-graph-canvas" });
    this.attachViewportInteractionListeners(this.graphEl);
    this.detailEl = body.createDiv({ cls: "molbio-cloning-graph-detail" });
    this.renderDetailEmpty();
    void this.buildLayoutAndRender();

    // Mod+Enter behaves as in Golden Gate /
    // Index Health. Behavior priorities: (1) when a node with a
    // plasmidPath is selected, open that note; (2) otherwise trigger
    // Fit to screen so the diagram returns to a fully-visible state.
    // The registration is kept for symmetry across both modes;
    // in hub-embed mode Obsidian never pushes this scope, so the
    // handler is dormant but harmless.
    this.scope.register(["Mod"], "Enter", (ev) => {
      ev.preventDefault();
      if (this.selectedNodeId && this.layout) {
        const node = this.layout.nodes.find((n) => n.id === this.selectedNodeId);
        if (node?.plasmidPath) {
          void this.openNodeNote(node.plasmidPath);
          return;
        }
      }
      this.cancelPendingFit();
      this.fitToScreen();
    });
  }

  private attachViewportInteractionListeners(graphEl: HTMLElement): void {
    this.detachViewportListeners?.();
    const markInteracted = (): void => {
      this.programmaticScrollPending = false;
      this.userInteractedWithViewport = true;
      this.cancelPendingFit();
    };
    const wheel = (event: WheelEvent) => {
      markInteracted();
      if (!event.ctrlKey || !event.deltaY) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = graphEl.getBoundingClientRect();
      const x = event.clientX - rect.left, y = event.clientY - rect.top;
      const scale = this.currentZoom;
      const left = (graphEl.scrollLeft + x) / scale, top = (graphEl.scrollTop + y) / scale;
      const delta = event.deltaMode === 0 ? event.deltaY : Math.sign(event.deltaY) * 100;
      if (scale <= 0.4 && delta > 0) return;
      this.setZoom(scale * Math.exp(-Math.max(-100, Math.min(100, delta)) / 500));
      graphEl.scrollLeft = left * this.currentZoom - x;
      graphEl.scrollTop = top * this.currentZoom - y;
    };
    const win = graphEl.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
    let pan: { id: number; x: number; y: number } | undefined;
    const endPan = (event?: PointerEvent) => {
      if (event && pan && event.pointerId !== pan.id) return;
      if (pan) {
        try {
          if (graphEl.hasPointerCapture?.(pan.id)) graphEl.releasePointerCapture?.(pan.id);
        } catch { /* detached or synthetic pointer */ }
      }
      pan = undefined;
      graphEl.classList.remove("is-panning");
      win?.removeEventListener("pointerup", endPan);
      win?.removeEventListener("pointercancel", endPan);
    };
    const down = (event: PointerEvent) => {
      markInteracted();
      if (!event.isPrimary || event.button !== 0 || event.pointerType === "touch"
          || (event.target as Element).closest("button")) return;
      try { graphEl.setPointerCapture?.(event.pointerId); } catch { /* synthetic or detached pointer */ }
      pan = { id: event.pointerId, x: graphEl.scrollLeft + event.clientX, y: graphEl.scrollTop + event.clientY };
      graphEl.classList.add("is-panning");
      win?.addEventListener("pointerup", endPan);
      win?.addEventListener("pointercancel", endPan);
    };
    const move = (event: PointerEvent) => {
      if (!pan || event.pointerId !== pan.id) return;
      graphEl.scrollLeft = pan.x - event.clientX;
      graphEl.scrollTop = pan.y - event.clientY;
    };
    const onScroll = (): void => {
      if (this.programmaticScrollPending) {
        this.programmaticScrollPending = false;
        return;
      }
      markInteracted();
    };
    // Keep a visible selection in view when the inspector moves below the
    // canvas. A user who panned away should stay where they were.
    const Observer = graphEl.ownerDocument?.defaultView?.ResizeObserver;
    let previousWidth = graphEl.clientWidth;
    const resize = Observer && new Observer(() => {
      const width = graphEl.clientWidth;
      const selected = this.layout?.nodes.find(node => node.id === this.selectedNodeId);
      if (width && previousWidth && previousWidth !== width && selected) {
        const center = (selected.x + selected.width / 2) * this.currentZoom;
        const visible = center - graphEl.scrollLeft;
        const wasCentered = Math.abs(visible - previousWidth / 2) < 2;
        const clipped = visible + selected.width * this.currentZoom / 2 > width;
        if (wasCentered || (visible >= 0 && visible <= previousWidth && clipped)) {
          graphEl.scrollLeft = this.selectionLeft(selected, width);
        }
      }
      if (width) previousWidth = width;
    });
    resize?.observe(graphEl);
    graphEl.addEventListener("wheel", wheel, { passive: false });
    graphEl.addEventListener("pointerdown", down);
    graphEl.addEventListener("pointermove", move);
    graphEl.addEventListener("pointerup", endPan);
    graphEl.addEventListener("pointercancel", endPan);
    graphEl.addEventListener("lostpointercapture", endPan);
    graphEl.addEventListener("scroll", onScroll, { passive: true });
    this.detachViewportListeners = () => {
      endPan();
      resize?.disconnect();
      graphEl.removeEventListener("wheel", wheel);
      graphEl.removeEventListener("pointerdown", down);
      graphEl.removeEventListener("pointermove", move);
      graphEl.removeEventListener("pointerup", endPan);
      graphEl.removeEventListener("pointercancel", endPan);
      graphEl.removeEventListener("lostpointercapture", endPan);
      graphEl.removeEventListener("scroll", onScroll);
    };
  }

  private async openNodeNote(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      notify.warn(`Note not found: ${path}`);
      return;
    }
    try {
      await this.app.workspace.getLeaf("tab").openFile(file);
      if (!this.hubEmbed) this.close();
    } catch (error) {
      notify.error(`Open note ${path}`, error);
    }
  }

  onClose(): void {
    if (this.hubEmbed) return;
    const { contentEl } = this;
    contentEl.empty();
    this.detachViewportListeners?.();
    this.detachViewportListeners = null;
    this.nodeEls.clear();
    this.svgEl = null;
    this.graphEl = null;
    this.detailEl = null;
    this.layout = null;
    this.sourceLayout = null;
    this.routes.clear();
    this.cancelPendingFit();
    this.userInteractedWithViewport = false;
    this.programmaticScrollPending = false;
    super.onClose();
  }

  /**
   * Build an Excalidraw-ready snapshot of the current
   * cloning graph layout. Each CloningGraphNode becomes an Excalidraw
   * node with its rendered (x,y) coordinates; each edge carries its
   * sequence number as the label so the exported scene preserves the
   * step ordering. Returns null when the layout hasn't been computed
   * yet (e.g. the modal just mounted and buildLayoutAndRender hasn't
   * resolved).
   */
  getHubExcalidrawScene(): {
    title: string;
    nodes: ReadonlyArray<{ id: string; label: string; kind?: string; x?: number; y?: number }>;
    edges: ReadonlyArray<{ source: string; target: string; label?: string; weight?: number }>;
    sourceNotePath?: string;
    sourceNotePaths?: readonly string[];
  } | null {
    const layout = this.sourceLayout ?? this.layout;
    if (!layout || layout.nodes.length === 0) return null;
    const nodes = layout.nodes.map((n) => ({
      id: n.id,
      label: n.subtitle ? `${n.title} - ${n.subtitle}` : n.title,
      kind: n.role,
      x: n.x,
      y: n.y,
    }));
    const edges = layout.edges.map((e) => ({
      source: e.fromId,
      target: e.toId,
      label: e.label
        ? `${e.sequenceNumber}. ${e.label}`
        : `${e.sequenceNumber}`,
    }));
    const title = `Cloning strategy - ${this.cloneOpts.targetBasename}`;
    return {
      title,
      nodes,
      edges,
      sourceNotePath: this.cloneOpts.targetPath || undefined,
      sourceNotePaths: layout.nodes.flatMap(node => node.plasmidPath ? [node.plasmidPath] : []).filter(path => /\.md$/i.test(path) && this.app.vault.getAbstractFileByPath(path)),
    };
  }

  /** Mirrors `onClose` teardown for hub-driven tab swaps. Idempotent. */
  destroyEmbed(): void {
    if (!this.hubMounted) return;
    this.detachViewportListeners?.();
    this.detachViewportListeners = null;
    this.nodeEls.clear();
    this.svgEl = null;
    this.graphEl = null;
    this.detailEl = null;
    this.layout = null;
    this.sourceLayout = null;
    this.routes.clear();
    this.cancelPendingFit();
    this.userInteractedWithViewport = false;
    this.programmaticScrollPending = false;
    if (this.hubHost) {
      this.hubHost.removeClass("molbio-cloning-graph-modal");
      this.hubHost.removeClass("molbio-visualize-hub-tab-strategy");
      this.hubHost.empty();
    }
    this.hubHost = null;
    this.hubMounted = false;
  }

  private renderToolbar(): void {
    const toolbar = this.rootEl.createDiv({ cls: "molbio-cloning-graph-toolbar" });
    // The hub already shows the breadcrumb, so the standalone
    // title is suppressed when embedded to avoid a redundant header.
    if (!this.hubEmbed) {
      toolbar.createDiv({
        cls: "molbio-cloning-graph-title",
        text: this.cloneOpts.targetBasename,
      });
    }
    const methodWrap = toolbar.createDiv({ cls: "molbio-cloning-graph-method-wrap" });
    const methodId = `molbio-cloning-graph-method-${++methodIdSeq}`;
    methodWrap.createEl("label", {
      cls: "molbio-cloning-graph-method-label",
      text: "Method",
      attr: { for: methodId },
    });
    this.methodSelectEl = methodWrap.createEl("select", {
      cls: "molbio-cloning-graph-method-select",
      attr: { id: methodId },
    });
    for (const m of ["Gibson", "Ligation", "PCR", "Golden Gate"] as const) {
      this.methodSelectEl.createEl("option", { text: m, value: m });
    }
    this.methodSelectEl.value = this.cloneOpts.assemblyMethod ?? "Gibson";
    this.methodSelectEl.addEventListener("change", () => {
      this.userChangedMethod = true;
      void this.buildLayoutAndRender();
    });

    const actions = toolbar.createDiv({ cls: "molbio-cloning-graph-actions" });
    const zoomOut = actions.createEl("button", {
      cls: "clickable-icon molbio-cloning-graph-btn",
      attr: { type: "button", "aria-label": "Zoom out" },
      text: "−",
    });
    const zoomReset = actions.createEl("button", {
      cls: "molbio-cloning-graph-btn molbio-cloning-graph-percent",
      attr: { type: "button", "aria-label": "Reset zoom to 100%" },
      text: "100%",
    });
    const zoomIn = actions.createEl("button", {
      cls: "clickable-icon molbio-cloning-graph-btn",
      attr: { type: "button", "aria-label": "Zoom in" },
      text: "+",
    });
    const fit = actions.createEl("button", {
      cls: "molbio-cloning-graph-btn",
      attr: { type: "button", "aria-label": "Fit all diagram items" },
      text: "Fit all",
    });
    fit.addEventListener("click", () => {
      if (!this.graphEl || !this.layout) return;
      this.userInteractedWithViewport = true;
      this.cancelPendingFit();
      // Only the explicit overview action may shrink below the ordinary
      // zoom floor. A click on a card returns it to reading size.
      const scale = Math.min(this.graphEl.clientWidth / this.layout.width,
        this.graphEl.clientHeight / this.layout.height);
      this.setZoom(Math.min(1, scale * 0.98), true);
      this.graphEl.scrollTo({ left: 0, top: 0, behavior: "auto" });
    });
    zoomOut.addEventListener("click", () => {
      this.userInteractedWithViewport = true;
      this.cancelPendingFit();
      this.setZoom(this.currentZoom / 1.2);
      this.revealSelection();
    });
    zoomIn.addEventListener("click", () => {
      this.userInteractedWithViewport = true;
      this.cancelPendingFit();
      this.setZoom(this.currentZoom * 1.2);
      this.revealSelection();
    });
    zoomReset.addEventListener("click", () => {
      this.userInteractedWithViewport = true;
      this.cancelPendingFit();
      this.setZoom(1);
      this.revealSelection();
    });
  }

  /** Shift the camera slightly when centering would slice through a marker.
   * Keep the entire selected card in the viewport whenever it fits. */
  private selectionLeft(node: CloningGraphNode, width: number): number {
    const scale = this.currentZoom;
    const desired = Math.max(0, (node.x + node.width / 2) * scale - width / 2);
    if (width <= node.width * scale || !this.svgEl) return desired;
    const spans = Array.from(this.svgEl.querySelectorAll<SVGTextElement>(".molbio-cloning-graph-edge-label"))
      .filter(label => typeof label.getBBox === "function")
      .map(label => {
        const box = label.getBBox();
        const center = (box.x + box.width / 2) * scale;
        const half = (Math.max(12, box.width / 2) + 4) * scale;
        return { left: center - half, right: center + half };
      });
    const allowed = (left: number) => left >= 0 && left <= node.x * scale
      && left + width >= (node.x + node.width) * scale
      && spans.every(span => (left <= span.left || left >= span.right)
        && (left + width <= span.left || left + width >= span.right));
    if (allowed(desired)) return desired;
    return spans.flatMap(s => [s.left, s.right, s.left - width, s.right - width])
      .filter(allowed).sort((a, b) => Math.abs(a - desired) - Math.abs(b - desired))[0] ?? desired;
  }

  private revealSelection() {
    const node = this.layout?.nodes.find(n => n.id === this.selectedNodeId);
    if (!node || !this.graphEl) return;
    this.graphEl.scrollLeft = this.selectionLeft(node, this.graphEl.clientWidth);
    const y = node.y * this.currentZoom, height = node.height * this.currentZoom;
    if (y < this.graphEl.scrollTop || y + height > this.graphEl.scrollTop + this.graphEl.clientHeight) {
      this.graphEl.scrollTop = y + (height - this.graphEl.clientHeight) / 2;
    }
  }

  private setZoom(z: number, overview = false): void {
    this.inOverview = overview;
    this.currentZoom = Math.max(overview ? 0.05 : 0.4, Math.min(2.5, z));
    const controls = this.rootEl?.querySelector(".molbio-cloning-graph-actions");
    if (controls) {
      const [less, percent, more] = Array.from(controls.querySelectorAll("button"));
      less.disabled = this.currentZoom <= 0.4;
      more.disabled = this.currentZoom >= 2.5;
      percent.textContent = Math.round(this.currentZoom * 100) + "%";
    }
    if (this.graphEl) {
      this.graphEl.style.setProperty("--molbio-cg-zoom", String(this.currentZoom));
    }
    // The inner element is sized to the layout's logical width/height.
    // CSS `transform: scale(...)` does NOT shrink the layout box, so the
    // scroll container would still see the un-scaled extent and pad the
    // viewport with whitespace after a Fit. Mirror the scaled size into
    // the inner's intrinsic width/height so the scroll container's
    // `scrollWidth` tracks the rendered geometry.
    const inner = this.graphEl?.querySelector(".molbio-cloning-graph-inner") as HTMLElement | null;
    if (inner && this.layout) {
      const w = this.layout.width * this.currentZoom;
      const h = this.layout.height * this.currentZoom;
      inner.style.width = `${w}px`;
      inner.style.height = `${h}px`;
      inner.style.minWidth = `${w}px`;
      inner.style.minHeight = `${h}px`;
    }
  }

  private fitToScreen(): void {
    if (!this.graphEl || !this.layout) {
      this.setZoom(1);
      return;
    }
    const w = this.graphEl.clientWidth || 800;
    const h = this.graphEl.clientHeight || 600;
    // Both hosts keep labels at 11 px or more; a larger graph scrolls. The
    // stand-alone window may still zoom a small graph in to 1.5.
    const zoom = hubCloningGraphFitZoom({ width: w, height: h }, this.layout, this.smallestLabelPx());
    this.setZoom(this.hubEmbed ? zoom
      : Math.max(zoom, Math.min(1.5, Math.min(w / this.layout.width, h / this.layout.height) * 0.95)));
    // Fit keeps text readable on large schemes, so center the selected
    // node when the complete diagram cannot fit in the scrollport.
    const selected = this.layout.nodes.find(node => node.id === this.selectedNodeId);
    const left = selected ? this.selectionLeft(selected, w) : 0;
    const top = selected ? Math.max(0, (selected.y + selected.height / 2) * this.currentZoom - h / 2) : 0;
    this.programmaticScrollPending = true;
    this.graphEl.scrollTo({ left, top, behavior: "auto" });
  }

  private hasUsableViewportSize(): boolean {
    return Boolean(this.graphEl && this.graphEl.clientWidth > 0 && this.graphEl.clientHeight > 0);
  }

  /** Smallest computed label size at 1x; 12 px, the token floor, when unmeasured. */
  private smallestLabelPx(): number {
    let min = Infinity;
    const labels = this.graphEl?.querySelectorAll(
      ".molbio-cloning-graph-column-label, .molbio-cloning-graph-node-title, .molbio-cloning-graph-node-subtitle, text",
    ) ?? [];
    for (const label of Array.from(labels)) {
      const px = parseFloat(getComputedStyle(label).fontSize);
      if (px > 0 && px < min) min = px;
    }
    return Number.isFinite(min) ? min : 12;
  }

  private fitToScreenAfterRender(): void {
    this.cancelPendingFit();
    this.userInteractedWithViewport = false;
    const attemptAutoFit = (retryDelaysMs: readonly number[]): void => {
      if (this.userInteractedWithViewport || !this.graphEl || !this.layout) {
        this.cancelPendingFit();
        return;
      }
      if (this.hasUsableViewportSize()) {
        this.fitToScreen();
        this.cancelPendingFit();
        return;
      }
      if (retryDelaysMs.length === 0 || typeof window === "undefined") {
        this.fitToScreen();
        this.cancelPendingFit();
        return;
      }
      const [nextDelay, ...rest] = retryDelaysMs;
      const timer = window.setTimeout(() => {
        this.pendingFitTimers = this.pendingFitTimers.filter((id) => id !== timer);
        attemptAutoFit(rest);
      }, nextDelay);
      this.pendingFitTimers.push(timer);
    };
    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      attemptAutoFit([]);
      return;
    }
    this.pendingFitFrame = window.requestAnimationFrame(() => {
      if (this.userInteractedWithViewport) {
        this.pendingFitFrame = null;
        return;
      }
      this.pendingFitFrame = window.requestAnimationFrame(() => {
        this.pendingFitFrame = null;
        attemptAutoFit([80, 140]);
      });
    });
  }

  private cancelPendingFit(): void {
    if (typeof window !== "undefined") {
      if (this.pendingFitFrame !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(this.pendingFitFrame);
      }
      for (const timer of this.pendingFitTimers) {
        window.clearTimeout(timer);
      }
    }
    this.pendingFitFrame = null;
    this.pendingFitTimers = [];
  }

  private async buildLayoutAndRender(): Promise<void> {
    const plasmid = await this.loadPlasmidStub();
    const method = (this.methodSelectEl?.value as AssemblyMethod | undefined)
      ?? this.cloneOpts.assemblyMethod
      ?? "Gibson";
    const input: BuildStrategyCanvasInput = {
      plasmid,
      insertName: this.cloneOpts.insertName ?? "Insert",
      primers: this.cloneOpts.primers ?? [],
      digestEnzymes: this.cloneOpts.digestEnzymes ?? [],
      assemblyMethod: method,
    };
    this.sourceLayout = computeCloningGraphLayout(input);
    const screen = cloningGraphScreen(this.sourceLayout);
    this.layout = screen.layout;
    this.routes = screen.routes;
    this.renderGraph();
    this.fitToScreenAfterRender();
  }

  /**
   * Load minimum metadata from the picked plasmid note (length,
   * topology) so the SAMPLES card shows real values. Also hydrates
   * hidden cloning provenance on initial load when the caller did not
   * supply method, enzymes, or part labels.
   */
  private async loadPlasmidStub(): Promise<Plasmid & { path?: string }> {
    const base: Plasmid & { path?: string } = {
      name: this.cloneOpts.targetBasename,
      length: 0,
      topology: "circular",
      features: [],
      path: this.cloneOpts.targetPath,
    };
    try {
      const file = this.app.vault.getAbstractFileByPath(this.cloneOpts.targetPath);
      if (!(file instanceof TFile)) return base;
      const content = await this.app.vault.cachedRead(file);
      let block: string | null = null;
      try { block = extractPlasmidBlockBody(content); } catch { /* use stub */ }
      if (block) {
        const lengthM = block.match(/^\s*length\s*:\s*(\d+)\s*$/m);
        if (lengthM) base.length = parseInt(lengthM[1], 10) || 0;
        const topoM = block.match(/^\s*topology\s*:\s*(circular|linear)\s*$/m);
        if (topoM) base.topology = topoM[1] as "circular" | "linear";
      }
      if (!this.provenanceHydrated) {
        this.provenanceHydrated = true;
        const cachedFm = this.app.metadataCache?.getFileCache?.(file)?.frontmatter;
        const meta = readCloningNoteMetadata(content, cachedFm ?? {});
        if (!this.cloneOpts.assemblyMethod && !this.userChangedMethod) {
          const inferred = methodFromText(
            meta["assembly-method"] ?? meta["method"] ?? meta["assembly-system"] ?? meta["molbio-operation"],
          );
          if (inferred) {
            this.cloneOpts.assemblyMethod = inferred;
            if (this.methodSelectEl) this.methodSelectEl.value = inferred;
          }
        }
        if (!this.cloneOpts.digestEnzymes?.length) {
          const inferredEnzymes = listFromText(
            meta["enzymes"] ?? meta["digest"] ?? meta["molbio-digest-enzymes"] ?? meta["assembly-enzyme"],
          );
          if (inferredEnzymes.length > 0) this.cloneOpts.digestEnzymes = inferredEnzymes;
        }
        if (!this.cloneOpts.insertName && Array.isArray(meta["assembly-parts"]) && meta["assembly-parts"].length > 0) {
          const names = (meta["assembly-parts"] as unknown[])
            .map((p) => (p && typeof p === "object" && typeof (p as Record<string, unknown>).name === "string"
              ? ((p as Record<string, unknown>).name as string).trim()
              : ""))
            .filter(Boolean);
          if (names.length > 0) {
            this.cloneOpts.insertName = names.length > 1 ? names.slice(1).join(" + ") : names[0];
          }
        }
      }
    } catch {
      // Stub remains usable.
    }
    return base;
  }

  private renderGraph(): void {
    if (!this.graphEl || !this.layout) return;
    this.graphEl.empty();
    this.nodeEls.clear();
    const svgNs = "http://www.w3.org/2000/svg";

    // SR-only summary of the workflow,
    // emitted BEFORE the inner zoom container so screen readers reach
    // it first. The SVG is aria-hidden, which would hide all numbered
    // flow markers + edge labels + arrowheads from SR users (they would
    // get isolated node titles with no workflow ordering). This summary
    // enumerates columns + counts + the active edge order so the workflow
    // is discoverable without the SVG.
    this.appendSrSummary(this.graphEl, this.layout);

    // The outer box occupies the scaled extent. Only the stage is transformed.
    const frame = this.graphEl.createDiv({ cls: "molbio-cloning-graph-inner" });
    const inner = frame.createDiv({ cls: "molbio-cloning-graph-stage" });
    inner.style.width = `${this.layout.width}px`;
    inner.style.height = `${this.layout.height}px`;

    // Column header strip.
    const headerStrip = inner.createDiv({ cls: "molbio-cloning-graph-columns" });
    const cols = this.collectColumnHeaders(this.layout);
    for (const col of cols) {
      const hdr = headerStrip.createDiv({
        cls: `molbio-cloning-graph-column molbio-cloning-graph-column--${col.role}`,
      });
      const first = this.layout.nodes.find(node => node.column === col.column)!;
      hdr.style.left = `${first.x}px`;
      hdr.style.width = `${first.width}px`;
      hdr.createSpan({
        cls: "molbio-cloning-graph-column-label",
        text: ROLE_LABEL[col.role],
      });
    }

    // SVG layer for edges + numbered markers.
    const svg = document.createElementNS(svgNs, "svg");
    svg.setAttribute("viewBox", `0 0 ${this.layout.width} ${this.layout.height}`);
    svg.setAttribute("width", String(this.layout.width));
    svg.setAttribute("height", String(this.layout.height));
    svg.setAttribute("class", "molbio-cloning-graph-svg");
    // Replace `aria-hidden="true"` (which
    // hid every numbered marker + edge label from SR users) with
    // `role="img"` + a 1-line aria-label. The detailed workflow
    // ordering is exposed via the `appendSrSummary` list above, so
    // this label can stay short. Inner geometry remains decorative.
    svg.setAttribute("role", "img");
    // Named through a referenced <desc>: an SVG aria-label crashes
    // Obsidian's hover tooltip ("isShown is not a function").
    setSvgAccessibleLabel(
      svg,
      `Cloning workflow diagram - ${this.layout.method} assembly, ${this.layout.nodes.length} nodes, ${this.layout.edges.length} steps. See workflow summary above for ordering.`,
      svg,
    );
    inner.appendChild(svg);
    this.svgEl = svg;

    // Arrowhead defs (one for active, one for muted).
    const defs = document.createElementNS(svgNs, "defs");
    defs.appendChild(this.makeArrowMarker("molbio-cg-arrow-active", "arrow-active"));
    defs.appendChild(this.makeArrowMarker("molbio-cg-arrow-muted", "arrow-muted"));
    svg.appendChild(defs);

    // Draw every connector below the labels, including at branch points.
    const annotations = document.createElementNS(svgNs, "g");
    for (const e of this.layout.edges) {
      const from = this.layout.nodes.find((n) => n.id === e.fromId);
      const to = this.layout.nodes.find((n) => n.id === e.toId);
      if (!from || !to) continue;
      const sx = from.x + from.width;
      const sy = from.y + from.height / 2;
      const tx = to.x;
      const ty = to.y + to.height / 2;
      const path = document.createElementNS(svgNs, "path");
      const route = this.routes.get(e.id);
      path.setAttribute("d", route?.path ?? buildBezierPath(sx, sy, tx, ty));
      path.setAttribute(
        "class",
        `molbio-cloning-graph-edge${e.isOnActiveSpine ? " is-active" : " is-muted"}`,
      );
      path.setAttribute("marker-end", `url(#${e.isOnActiveSpine ? "molbio-cg-arrow-active" : "molbio-cg-arrow-muted"})`);
      path.setAttribute("data-edge-id", e.id);
      svg.appendChild(path);

      // Numbered circle marker at midpoint.
      const mid = route ?? bezierMidpoint(sx, sy, tx, ty);
      const g = document.createElementNS(svgNs, "g");
      g.setAttribute(
        "class",
        `molbio-cloning-graph-edge-marker${e.isOnActiveSpine ? " is-active" : " is-muted"}`,
      );
      const circle = document.createElementNS(svgNs, "circle");
      circle.setAttribute("cx", String(mid.x));
      circle.setAttribute("cy", String(mid.y));
      circle.setAttribute("r", "11");
      g.appendChild(circle);
      const text = document.createElementNS(svgNs, "text");
      text.setAttribute("x", String(mid.x));
      text.setAttribute("y", String(mid.y + 4));
      text.setAttribute("text-anchor", "middle");
      text.setAttribute("class", "molbio-cloning-graph-edge-marker-text");
      text.textContent = String(e.sequenceNumber);
      g.appendChild(text);
      annotations.appendChild(g);

      // Optional edge label (small text under the marker).
      if (e.label) {
        const label = document.createElementNS(svgNs, "text");
        label.setAttribute("x", String(mid.x));
        label.setAttribute("y", String(mid.y + 26));
        label.setAttribute("text-anchor", "middle");
        label.setAttribute(
          "class",
          `molbio-cloning-graph-edge-label${e.isOnActiveSpine ? " is-active" : " is-muted"}`,
        );
        label.textContent = e.label;
        annotations.appendChild(label);
      }
    }
    svg.appendChild(annotations);

    // Draw nodes (HTML/CSS over the SVG).
    for (const n of this.layout.nodes) {
      const nodeEl = inner.createEl("button", {
        cls: `molbio-cloning-graph-node molbio-cloning-graph-node--${n.role}${n.isOnActiveSpine ? " is-active" : " is-muted"}${n.isUnconfigured ? " is-unconfigured" : ""}`,
        attr: {
          type: "button",
          "aria-pressed": "false",
          "aria-label": `${n.title} - ${n.subtitle}`,
          "data-node-id": n.id,
        },
      });
      nodeEl.style.left = `${n.x}px`;
      nodeEl.style.top = `${n.y}px`;
      nodeEl.style.width = `${n.width}px`;
      nodeEl.style.height = `${n.height}px`;
      nodeEl.createSpan({
        cls: "molbio-cloning-graph-node-title",
        text: n.title,
      });
      nodeEl.createSpan({
        cls: "molbio-cloning-graph-node-subtitle",
        text: n.subtitle,
      });
      // A button already activates on Enter and Space.
      nodeEl.addEventListener("click", () => {
        this.selectNode(n.id);
        if (this.inOverview) {
          this.setZoom(1);
          this.revealSelection();
        }
      });
      this.nodeEls.set(n.id, nodeEl);
    }

    this.setZoom(this.currentZoom);
    const preferredSelection = this.selectedNodeId && this.nodeEls.has(this.selectedNodeId)
      ? this.selectedNodeId
      : (this.nodeEls.has("assembly") ? "assembly" : (this.layout.nodes[0]?.id ?? null));
    if (preferredSelection) this.selectNode(preferredSelection);
  }

  /**
   * Build an SR-only summary of the cloning
   * workflow so blind users get programmatic access to:
   *   - column structure + per-column node counts + scaffold vs spine,
   *   - the ordered list of numbered edges ("Step 1: backbone → digest
   *     (digest)") that the SVG visually communicates.
   *
   * This compensates for the SVG which we expose with a 1-line
   * `aria-label`. The summary is appended above the inner zoom
   * container; the `.molbio-sr-only` class (defined in styles.css)
   * visually hides it without removing it from the accessibility tree.
   *
   * It is wrapped in an `aria-live="polite"
   * aria-atomic="true"` region so SR users hear the new state when the
   * method selector changes (Gibson → Golden Gate) or zoom rebuilds the
   * layout. Without aria-live, the visually-hidden region is read on
   * initial open but stays silent on subsequent re-renders.
   */
  private appendSrSummary(parent: HTMLElement, layout: CloningGraphLayout): void {
    const summary = parent.createDiv({
      cls: "molbio-sr-only molbio-cloning-graph-sr-summary",
      attr: {
        role: "region",
        "aria-label": "Cloning workflow summary",
        "aria-live": "polite",
        "aria-atomic": "true",
      },
    });
    // Group nodes by column for the structural intro.
    const byCol = new Map<number, { role: CloningGraphRole; nodes: CloningGraphNode[] }>();
    for (const n of layout.nodes) {
      const slot = byCol.get(n.column) ?? { role: n.role, nodes: [] };
      slot.nodes.push(n);
      byCol.set(n.column, slot);
    }
    const ordered = [...byCol.entries()].sort((a, b) => a[0] - b[0]);
    const colDescriptions = ordered.map(([_, slot]) => {
      const activeCount = slot.nodes.filter((n) => n.isOnActiveSpine).length;
      const totalCount = slot.nodes.length;
      const noun = totalCount === 1 ? "node" : "nodes";
      const spineNote = activeCount > 0 && activeCount < totalCount
        ? ` (${activeCount} on active spine)`
        : activeCount === totalCount && totalCount > 0
        ? " (active spine)"
        : " (scaffold)";
      return `${ROLE_LABEL[slot.role]} - ${totalCount} ${noun}${spineNote}`;
    });
    summary.createEl("p", {
      text: `Cloning workflow for ${layout.method} assembly. ${ordered.length} columns: ${colDescriptions.join("; ")}.`,
    });
    if (layout.edges.length > 0) {
      summary.createEl("p", {
        text: `Ordered ${layout.edges.length}-step flow:`,
      });
      const list = summary.createEl("ol");
      for (const e of layout.edges) {
        const from = layout.nodes.find((n) => n.id === e.fromId);
        const to = layout.nodes.find((n) => n.id === e.toId);
        const fromTitle = from?.title ?? e.fromId;
        const toTitle = to?.title ?? e.toId;
        const spineNote = e.isOnActiveSpine ? "" : " (scaffold)";
        const labelNote = e.label ? ` - ${e.label}` : "";
        list.createEl("li", {
          text: `${fromTitle} to ${toTitle}${labelNote}${spineNote}`,
        });
      }
    }
  }

  /**
   * One header per occupied column. Returns the role + column for each
   * column that has at least one node.
   */
  private collectColumnHeaders(layout: CloningGraphLayout): Array<{ role: CloningGraphRole; column: number }> {
    const seen = new Map<number, CloningGraphRole>();
    for (const n of layout.nodes) {
      if (!seen.has(n.column)) seen.set(n.column, n.role);
    }
    return [...seen.entries()]
      .map(([column, role]) => ({ column, role }))
      .sort((a, b) => a.column - b.column);
  }

  private makeArrowMarker(id: string, className: string): SVGMarkerElement {
    const svgNs = "http://www.w3.org/2000/svg";
    const marker = document.createElementNS(svgNs, "marker");
    marker.setAttribute("id", id);
    marker.setAttribute("viewBox", "0 0 12 12");
    marker.setAttribute("refX", "10");
    marker.setAttribute("refY", "6");
    marker.setAttribute("markerWidth", "8");
    marker.setAttribute("markerHeight", "8");
    marker.setAttribute("orient", "auto-start-reverse");
    // Arrowhead defs are pure decoration; their
    // semantic meaning ("step N follows step N-1") is conveyed by the
    // numbered flow markers and the SR-summary list above. Mark
    // aria-hidden so AT doesn't surface the geometry as a peer of the
    // workflow nodes.
    marker.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(svgNs, "path");
    path.setAttribute("d", "M 0 0 L 12 6 L 0 12 z");
    path.setAttribute("class", `molbio-cloning-graph-arrowhead molbio-cloning-graph-arrowhead--${className}`);
    path.setAttribute("aria-hidden", "true");
    marker.appendChild(path);
    return marker;
  }

  private selectNode(id: string): void {
    this.selectedNodeId = id;
    for (const [nid, el] of this.nodeEls.entries()) {
      el.classList.toggle("is-selected", nid === id);
      el.setAttribute("aria-pressed", String(nid === id));
    }
    if (!this.layout || !this.detailEl) return;
    const node = this.layout.nodes.find((n) => n.id === id);
    if (!node) {
      this.renderDetailEmpty();
      return;
    }
    this.renderDetail(node);
    this.detailEl.scrollTop = 0;
  }

  private renderDetailEmpty(): void {
    if (!this.detailEl) return;
    this.detailEl.empty();
    this.detailEl.createDiv({
      cls: "molbio-cloning-graph-detail-empty",
      text: "Click a node to inspect its role in the cloning workflow.",
    });
  }

  private renderDetail(node: CloningGraphNode): void {
    if (!this.detailEl) return;
    this.detailEl.empty();
    const header = this.detailEl.createDiv({ cls: "molbio-cloning-graph-detail-header" });
    header.createDiv({
      cls: `molbio-cloning-graph-detail-role molbio-cloning-graph-detail-role--${node.role}`,
      text: ROLE_LABEL[node.role],
    });
    header.createEl("h3", {
      cls: "molbio-cloning-graph-detail-title",
      text: node.title,
    });
    this.detailEl.createDiv({
      cls: "molbio-cloning-graph-detail-subtitle",
      text: node.subtitle,
    });

    const jump = (li: HTMLElement, id: string, text: string) => {
      const link = li.createEl("button", { cls: "molbio-cloning-graph-neighbor", text, attr: { type: "button" } });
      link.addEventListener("click", () => {
        this.selectNode(id);
        if (this.inOverview) this.setZoom(1);
        this.revealSelection();
        this.nodeEls.get(id)?.focus({ preventScroll: true });
      });
    };

    // Wire incoming + outgoing edges.
    const layout = this.layout;
    if (!layout) return;
    const incoming = layout.edges.filter((e) => e.toId === node.id);
    const outgoing = layout.edges.filter((e) => e.fromId === node.id);
    if (incoming.length > 0) {
      this.detailEl.createEl("h4", {
        cls: "molbio-cloning-graph-detail-section",
        text: "Inputs",
      });
      const list = this.detailEl.createEl("ul", { cls: "molbio-cloning-graph-detail-list" });
      for (const e of incoming) {
        const li = list.createEl("li");
        li.createSpan({
          cls: "molbio-cloning-graph-detail-edge-num",
          text: String(e.sequenceNumber),
        });
        const fromNode = layout.nodes.find((n) => n.id === e.fromId);
        jump(li, e.fromId, `${fromNode?.title ?? e.fromId}${e.label ? ` (${e.label})` : ""}`);
      }
    }
    if (outgoing.length > 0) {
      this.detailEl.createEl("h4", {
        cls: "molbio-cloning-graph-detail-section",
        text: "Outputs",
      });
      const list = this.detailEl.createEl("ul", { cls: "molbio-cloning-graph-detail-list" });
      for (const e of outgoing) {
        const li = list.createEl("li");
        li.createSpan({
          cls: "molbio-cloning-graph-detail-edge-num",
          text: String(e.sequenceNumber),
        });
        const toNode = layout.nodes.find((n) => n.id === e.toId);
        jump(li, e.toId, `${toNode?.title ?? e.toId}${e.label ? ` (${e.label})` : ""}`);
      }
    }

    // Optional "open note" link when the node maps to a vault path.
    if (node.plasmidPath) {
      const linkRow = this.detailEl.createDiv({ cls: "molbio-cloning-graph-detail-actions" });
      const openBtn = linkRow.createEl("button", {
        cls: "molbio-cloning-graph-detail-btn",
        text: "Open note",
        attr: { type: "button" },
      });
      openBtn.addEventListener("click", () => void this.openNodeNote(node.plasmidPath!));
    }
  }
}

/** `[[Note#heading|alias]]` or a plain path, reduced to the note path to resolve. */
function linkPath(raw: string): string {
  return raw.replace(/^\[\[|\]\]$/g, "").split("|")[0].split("#")[0].trim();
}

/** A primer entry; it carries a vault path only when the note exists, so no dead "Open note". */
function primerFromLink(app: App, raw: string, from: string): PrimerSpec | null {
  const name = linkPath(raw);
  if (!name) return null;
  const dest = app.metadataCache?.getFirstLinkpathDest?.(name, from) ?? app.vault.getAbstractFileByPath(name);
  if (dest instanceof TFile) {
    const fm = app.metadataCache?.getFileCache?.(dest)?.frontmatter;
    const kind = String(fm?.["molbio-kind"] ?? fm?.type ?? "").trim().toLowerCase();
    if (kind === "primer-library") return null;
    return { name, path: dest.path };
  }
  return { name };
}

function methodFromText(raw: unknown): AssemblyMethod | null {
  const lower = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!lower) return null;
  if (lower === "gibson" || lower === "gibson-assembly" || lower === "gibson assembly") return "Gibson";
  if (lower === "ligation" || lower === "ligate" || lower === "restriction-ligation") return "Ligation";
  if (lower === "pcr" || lower === "simulate-pcr" || lower.startsWith("virtual-pcr")) return "PCR";
  return lower === "golden gate" || lower === "goldengate" || lower === "golden-gate" ? "Golden Gate" : null;
}

function listFromText(raw: unknown): string[] {
  const parts = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  return parts.filter((e): e is string => typeof e === "string").map((e) => e.trim()).filter(Boolean);
}

/**
 * What the first render starts from: the last Strategy Canvas attempt for
 * this plasmid, else its own note (primers used, enzymes, method), else the
 * enzymes of the newest digest report that names it. Best effort: anything
 * unreadable stays empty and the graph still draws.
 */
export function readCloningGraphSeed(
  app: App,
  path: string,
  basename: string,
): CloningGraphModalOptions {
  const seed: CloningGraphModalOptions = { targetPath: path, targetBasename: basename };
  const primers: PrimerSpec[] = [];
  let enzymes: string[] = [];
  try {
    const ls = window.localStorage;
    const saved = ls
      ? peekRestorablePersistedState({
        getItem: (k) => ls.getItem(vaultLocalStorageKey(app, k)),
        setItem: () => undefined,
        removeItem: () => undefined,
      }, path)
      : null;
    if (saved) {
      seed.assemblyMethod = saved.assemblyMethod;
      if (saved.insertName.trim()) seed.insertName = saved.insertName.trim();
      for (const raw of splitListInput(saved.primersRaw)) {
        const primer = primerFromLink(app, raw, path);
        if (primer) primers.push(primer);
      }
      enzymes = splitListInput(saved.enzymesRaw);
    }
  } catch {
    // No browser storage: fall through to the note itself.
  }
  try {
    const file = app.vault.getAbstractFileByPath(path);
    const fm: Record<string, unknown> = file instanceof TFile
      ? app.metadataCache.getFileCache(file)?.frontmatter ?? {}
      : {};
    if (primers.length === 0) {
      for (const raw of [...readAllRelation(fm, "primer"), ...listFromText(fm["oligos"])]) {
        const primer = primerFromLink(app, raw, path);
        if (primer) primers.push(primer);
      }
    }
    if (enzymes.length === 0) {
      enzymes = listFromText(fm["enzymes"] ?? fm["digest"] ?? fm["molbio-digest-enzymes"] ?? fm["assembly-enzyme"]);
    }
    seed.assemblyMethod ??= methodFromText(
      fm["assembly-method"] ?? fm["method"] ?? fm["assembly-system"] ?? fm["molbio-operation"],
    ) ?? undefined;
    if (enzymes.length === 0) enzymes = newestDigestReportEnzymes(app, path);
  } catch {
    // Best-effort seeding only.
  }
  seed.primers = primers;
  seed.digestEnzymes = enzymes;
  return seed;
}

/** Enzymes of the newest successful digest report whose source is `path`. */
function newestDigestReportEnzymes(app: App, path: string): string[] {
  let best: { mtime: number; enzymes: string[] } | null = null;
  for (const file of app.vault.getMarkdownFiles()) {
    const fm = app.metadataCache.getFileCache(file)?.frontmatter;
    const enzymes = listFromText(fm?.["molbio-digest-enzymes"]);
    if (enzymes.length === 0 || fm?.["molbio-operation-status"] === "failed") continue;
    const sources = [...readAllRelation(fm, "source"), ...readAllRelation(fm, "op-input"), ...readAllRelation(fm, "parent")];
    const names = sources.map(linkPath);
    if (!names.some((name) => name === path || app.metadataCache.getFirstLinkpathDest(name, file.path)?.path === path)) continue;
    const mtime = file.stat?.mtime ?? 0;
    if (!best || mtime > best.mtime) best = { mtime, enzymes };
  }
  return best?.enzymes ?? [];
}

/**
 * Entry point - fuzzy-pick a plasmid, then open the cloning graph
 * modal. Mirrors the two-step flow of Strategy Canvas so the muscle
 * memory transfers.
 */
export function openCloningGraphModal(
  app: App,
  options: { source?: ModalSource } = {},
): void {
  // Multi-vault isolation: namespace the counts by appId so
  // analytics persisted at `app://obsidian.md` origin stay per-vault.
  recordModalOpen("create-cloning-canvas", options.source ?? "palette", app);
  new CloningGraphPlasmidPickerModal(app, (item) => {
    new CloningGraphModal(app, readCloningGraphSeed(app, item.path, item.basename)).open();
  }).open();
}
