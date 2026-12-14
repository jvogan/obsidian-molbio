/**
 * taxonomy-modal.ts — NCBI taxonomy lineage tree viewer.
 *
 * Wires the taxonomy engine (`src/taxonomy.ts` + `src/taxonomy-tree.ts`)
 * into a self-contained Obsidian Modal. Renders a horizontal cladogram (root
 * left, leaves right) of the lineage that connects every user-supplied taxon.
 *
 * Inputs:
 *   - Header textarea: organism names or tax IDs (comma- or newline-separated).
 *   - "Compact tree" toggle: collapse linear single-child chains. Default ON.
 *   - "Build tree" CTA: kicks off the resolve → fetch → build pipeline.
 *
 * Auto-population sources tried in order:
 *   1. Active note frontmatter `organisms:` or `tax_ids:`.
 *   2. Active note embedded `molbio-msa` block sequence labels (offered as
 *      a "Use MSA labels" link in the helper row, NOT auto-applied).
 *   3. Demo set (Homo sapiens + Mus musculus + Drosophila + Yeast + E. coli).
 *
 * Display rules:
 *   - SVG only — no canvas. Layout is computed by `layoutTaxonomyTree` (pure).
 *   - Light vertical guides at canonical rank columns (kingdom → species).
 *   - User-input taxa drawn bold + accent color.
 *   - Hover surfaces a small card (taxId, scientific + common name, rank,
 *     inputTaxaCount).
 *   - Clicking a node opens the NCBI Taxonomy Browser in a new browser tab.
 *
 * Network:
 *   - Calls NCBI E-utilities through Obsidian's `requestUrl` (CORS-safe). The
 *     transport adapter is defined inline below to mirror the
 *     `src/protein/obsidian-transport.ts` pattern but for the text-only
 *     `TaxonomyHttpTransport.getText` interface.
 *
 * Cancellation:
 *   - All in-flight network work is gated on an AbortController which is
 *     fired when the modal closes or the user starts a new build.
 */

import { App, requestUrl, setIcon, TFile } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { notify } from "../util/notify";
import {
  fetchTaxonomyLineages,
  resolveTaxonId,
  type TaxonomyHttpTransport,
} from "../taxonomy";
import {
  buildTaxonomyTree,
  compactTaxonomyTree,
  type TaxonomyTree,
  type TaxonomyTreeNode,
} from "../taxonomy-tree";
import {
  createActionButton,
  setInlineStatus,
  showLoadingOverlay,
} from "./ui-utils";
import type { PersistedModalPlugin } from "./persisted-modal-plugin";

// ────────────────────────────────────────────────────────────────────────────
// Public API
// ────────────────────────────────────────────────────────────────────────────

export interface OpenTaxonomyModalOptions {
  /**
   * Pre-fill the header textarea with these names or tax IDs (skips the
   * frontmatter / MSA / demo auto-population step).
   */
  seedTaxa?: string[];
}

// ────────────────────────────────────────────────────────────────────────────
// Plugin contract for viewer-state persistence
// ────────────────────────────────────────────────────────────────────────────

/** Snapshot persisted across sessions. SVG-only viewer (no node positions);
 *  just the textarea contents and the compact-tree toggle. */
export interface PersistedTaxonomyViewerState {
  inputTaxa: string[];
  compact: boolean;
  treeCacheKey?: string;
  version: 1;
  savedAt: number;
}

export interface TaxonomyModalPlugin
  extends PersistedModalPlugin<"taxonomyViewerState", PersistedTaxonomyViewerState> {}

export function openTaxonomyModal(
  app: App,
  opts: OpenTaxonomyModalOptions = {},
  plugin: TaxonomyModalPlugin | null = null,
): void {
  new TaxonomyModal(app, opts, plugin).open();
}

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

const NCBI_TAXONOMY_BROWSER = "https://www.ncbi.nlm.nih.gov/Taxonomy/Browser/wwwtax.cgi?id=";
const SVG_NS = "http://www.w3.org/2000/svg";

const DEMO_TAXA: string[] = [
  "Homo sapiens",
  "Mus musculus",
  "Drosophila melanogaster",
  "Saccharomyces cerevisiae",
  "Escherichia coli",
];

/**
 * Canonical taxonomic ranks rendered as faint vertical guides. Order matters:
 * the layout algorithm walks left → right, so anything not on this list is
 * placed by depth without a guide line.
 */
const GUIDE_RANKS: string[] = [
  "kingdom",
  "phylum",
  "class",
  "order",
  "family",
  "genus",
  "species",
];

// Layout constants (pure-function inputs).
const LAYOUT_LEAF_HEIGHT = 26;
const LAYOUT_LEFT_PAD = 16;
const LAYOUT_RIGHT_PAD = 220;
const LAYOUT_X_STEP = 110;
const LAYOUT_TOP_PAD = LAYOUT_LEAF_HEIGHT;

// ────────────────────────────────────────────────────────────────────────────
// Inline transport adapter (mirrors src/protein/obsidian-transport.ts shape).
// ────────────────────────────────────────────────────────────────────────────

function abortError(): Error {
  const err = new Error("Request aborted");
  err.name = "AbortError";
  return err;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError();
}

function abortPromise(
  signal: AbortSignal | undefined,
): { promise: Promise<never>; cleanup: () => void } | null {
  if (!signal) return null;
  let cleanup = () => {};
  const promise = new Promise<never>((_, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    cleanup = () => signal.removeEventListener("abort", onAbort);
  });
  return { promise, cleanup };
}

/**
 * Decode a Uint8Array body as UTF-8. Falls back to an empty string if the
 * buffer is missing entirely, since NCBI is reliable enough that an empty body
 * with HTTP 200 means "no results" rather than "parse error".
 */
function decodeArrayBuffer(buf: ArrayBuffer | null | undefined): string {
  if (!buf) return "";
  try {
    return new TextDecoder("utf-8").decode(buf);
  } catch {
    return "";
  }
}

/**
 * Build a TaxonomyHttpTransport backed by Obsidian's `requestUrl`. Defensive
 * about the response shape: `requestUrl` returns `.text` synchronously when
 * the body is text/plain, but XML responses occasionally arrive as the
 * binary `arrayBuffer` only. We try `.text` first and fall back to decoding
 * the buffer.
 */
export function obsidianTaxonomyTransport(): TaxonomyHttpTransport {
  return {
    async getText(url: string, signal?: AbortSignal): Promise<string> {
      throwIfAborted(signal);
      const abort = abortPromise(signal);
      const request = requestUrl({ url, method: "GET", throw: false });
      const res = abort
        ? await Promise.race([request, abort.promise]).finally(abort.cleanup)
        : await request;
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`NCBI returned HTTP ${res.status}`);
      }
      const direct = (res as { text?: string }).text;
      if (typeof direct === "string" && direct.length > 0) return direct;
      return decodeArrayBuffer((res as { arrayBuffer?: ArrayBuffer }).arrayBuffer);
    },
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Layout (pure)
// ────────────────────────────────────────────────────────────────────────────

export interface TaxonomyLayoutNode {
  taxId: number;
  /** Tree node (with children + metadata). */
  node: TaxonomyTreeNode;
  /** X coordinate in SVG user space. */
  x: number;
  /** Y coordinate in SVG user space (vertical centerline of the node). */
  y: number;
  /**
   * Depth in the cladogram (root = 0). Used to populate `aria-level` on the
   * rendered node groups.
   */
  depth: number;
}

export interface TaxonomyLayoutEdge {
  from: TaxonomyLayoutNode;
  to: TaxonomyLayoutNode;
  /**
   * SVG path ("orthogonal" elbow): vertical riser at the parent X, then a
   * horizontal run to the child X. Encoded as an `M ... L ... L ...` string
   * suitable for a single <path> element.
   */
  path: string;
}

export interface TaxonomyLayoutOptions {
  leafHeight?: number;
  leftPad?: number;
  topPad?: number;
  rightPad?: number;
  /** Pixels per depth step. */
  xStep?: number;
}

export interface TaxonomyLayout {
  nodes: TaxonomyLayoutNode[];
  edges: TaxonomyLayoutEdge[];
  /** Total SVG width (user units). */
  width: number;
  /** Total SVG height (user units). */
  height: number;
  /** Maximum depth (root = 0). */
  maxDepth: number;
}

/**
 * Cladogram layout for an NCBI taxonomy tree.
 *
 * - X position: depth × xStep + leftPad. Root sits at the left.
 * - Y position: leaves get sequential indices (leafIndex × leafHeight + topPad +
 *               leafHeight/2). Internal nodes use the average Y of their
 *               children, producing the classic centered cladogram look.
 *
 * Pure: no DOM or network calls; safe to unit-test in Node.
 */
export function layoutTaxonomyTree(
  tree: TaxonomyTree,
  opts: TaxonomyLayoutOptions = {},
): TaxonomyLayout {
  const leafHeight = opts.leafHeight ?? LAYOUT_LEAF_HEIGHT;
  const leftPad = opts.leftPad ?? LAYOUT_LEFT_PAD;
  const topPad = opts.topPad ?? LAYOUT_TOP_PAD;
  const rightPad = opts.rightPad ?? LAYOUT_RIGHT_PAD;
  const xStep = opts.xStep ?? LAYOUT_X_STEP;

  const nodes: TaxonomyLayoutNode[] = [];
  const edges: TaxonomyLayoutEdge[] = [];
  let leafIndex = 0;
  let maxDepth = 0;

  function recur(
    node: TaxonomyTreeNode,
    depth: number,
    parentLayout: TaxonomyLayoutNode | null,
  ): TaxonomyLayoutNode {
    if (depth > maxDepth) maxDepth = depth;
    const x = leftPad + depth * xStep;

    let y: number;
    if (node.children.length === 0) {
      y = topPad + leafIndex * leafHeight + leafHeight / 2;
      leafIndex += 1;
    } else {
      // First place the children, then average their Y.
      const childLayouts: TaxonomyLayoutNode[] = [];
      const placeholder: TaxonomyLayoutNode = { taxId: node.taxId, node, x, y: 0, depth };
      // We need parent layout reference for the edge construction. Push the
      // placeholder now so children can reference it; we'll patch y after.
      nodes.push(placeholder);
      for (const child of node.children) {
        const cl = recur(child, depth + 1, placeholder);
        childLayouts.push(cl);
      }
      const sumY = childLayouts.reduce((acc, cl) => acc + cl.y, 0);
      y = childLayouts.length > 0 ? sumY / childLayouts.length : topPad;
      placeholder.y = y;
      if (parentLayout !== null) {
        edges.push({
          from: parentLayout,
          to: placeholder,
          path: orthogonalElbow(parentLayout.x, parentLayout.y, placeholder.x, placeholder.y),
        });
      }
      return placeholder;
    }

    const layoutNode: TaxonomyLayoutNode = { taxId: node.taxId, node, x, y, depth };
    nodes.push(layoutNode);
    if (parentLayout !== null) {
      edges.push({
        from: parentLayout,
        to: layoutNode,
        path: orthogonalElbow(parentLayout.x, parentLayout.y, layoutNode.x, layoutNode.y),
      });
    }
    return layoutNode;
  }

  recur(tree.root, 0, null);

  const totalLeaves = leafIndex;
  const height = Math.max(
    topPad * 2 + leafHeight,
    topPad * 2 + totalLeaves * leafHeight,
  );
  const width = leftPad + maxDepth * xStep + rightPad;

  return { nodes, edges, width, height, maxDepth };
}

/**
 * Build an orthogonal elbow path from the parent (px, py) to the child
 * (cx, cy): horizontal stub from parent X out to a midpoint, then vertical
 * to the child Y, then horizontal to the child X. Uses the simple cladogram
 * convention (vertical riser at parent X), so the resulting tree reads cleanly
 * even when descendants stack tightly.
 */
function orthogonalElbow(px: number, py: number, cx: number, cy: number): string {
  // Move to parent point, drop vertically to child Y, then horizontal to child.
  return `M ${px.toFixed(2)} ${py.toFixed(2)} L ${px.toFixed(2)} ${cy.toFixed(2)} L ${cx.toFixed(2)} ${cy.toFixed(2)}`;
}

// ────────────────────────────────────────────────────────────────────────────
// Token parsing
// ────────────────────────────────────────────────────────────────────────────

export interface ParsedTaxonInputs {
  /** Numeric tokens already known to be tax IDs. */
  taxIds: number[];
  /** Free-text tokens that need name → tax ID resolution. */
  names: string[];
}

/**
 * Split user input into numeric tax IDs and free-text names. Accepts comma,
 * semicolon, and newline separators. Strips bracketed comments / wikilink
 * decorations so things like "[[Homo sapiens|Human]]" gracefully degrade to
 * the raw scientific name.
 */
export function parseTaxonInputs(raw: string): ParsedTaxonInputs {
  if (typeof raw !== "string" || raw.length === 0) {
    return { taxIds: [], names: [] };
  }
  const seenIds = new Set<number>();
  const seenNames = new Set<string>();
  const taxIds: number[] = [];
  const names: string[] = [];
  for (const piece of raw.split(/[,;\n]+/)) {
    const cleaned = piece
      .replace(/^\[\[/, "")
      .replace(/\]\]$/, "")
      .split("|")[0]
      .trim();
    if (!cleaned) continue;
    if (/^\d+$/.test(cleaned)) {
      const n = parseInt(cleaned, 10);
      if (Number.isFinite(n) && n > 0 && !seenIds.has(n)) {
        seenIds.add(n);
        taxIds.push(n);
      }
      continue;
    }
    const key = cleaned.toLowerCase();
    if (seenNames.has(key)) continue;
    seenNames.add(key);
    names.push(cleaned);
  }
  return { taxIds, names };
}

// ────────────────────────────────────────────────────────────────────────────
// Auto-population helpers (Obsidian-side)
// ────────────────────────────────────────────────────────────────────────────

interface AutoPopulateSeed {
  /** Where the suggestion came from (for the helper row label). */
  source: "frontmatter" | "demo";
  /** Names / tax IDs to populate the textarea with. */
  values: string[];
}

interface MsaLabelHint {
  /** Sequence labels parsed from a `molbio-msa` codeblock in the active note. */
  labels: string[];
  /** Path of the active note. */
  notePath: string;
}

/**
 * Push a single frontmatter value onto `out`, coercing numbers / strings /
 * arrays into the canonical token form used by the taxonomy textarea. Dedupes
 * via `seen` (case-insensitive for strings, integer-string for numbers).
 *
 * Shared between the active-note (`readFrontmatterTaxa`) and vault-wide
 * (`readVaultTaxa`) collectors so both treat YAML quirks identically.
 */
function pushFrontmatterTaxonValue(
  raw: unknown,
  out: string[],
  seen: Set<string>,
): void {
  if (raw == null) return;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const key = String(Math.trunc(raw));
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
    return;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
    return;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) pushFrontmatterTaxonValue(item, out, seen);
  }
}

/**
 * Read taxa from a single frontmatter map into `out` (deduped via `seen`).
 * Returns true if any value was added — used by the vault crawler to count
 * "notes that contributed".
 */
function collectFrontmatterTaxa(
  fm: Record<string, unknown> | null,
  out: string[],
  seen: Set<string>,
): boolean {
  if (!fm) return false;
  const before = out.length;
  pushFrontmatterTaxonValue(fm.organisms, out, seen);
  pushFrontmatterTaxonValue(fm.tax_ids, out, seen);
  pushFrontmatterTaxonValue(fm["molbio-organisms"], out, seen);
  return out.length > before;
}

/**
 * Resolve the active markdown file's frontmatter taxa list. Looks at
 * `organisms` and `tax_ids` first; tolerates either string or string[] values,
 * and also accepts numeric tax IDs.
 */
function readFrontmatterTaxa(app: App): string[] | null {
  const file = app.workspace.getActiveFile();
  if (!file || !(file instanceof TFile)) return null;
  const cache = app.metadataCache.getFileCache(file);
  const fm = (cache?.frontmatter ?? null) as Record<string, unknown> | null;
  if (!fm) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  collectFrontmatterTaxa(fm, out, seen);
  return out.length > 0 ? out : null;
}

/**
 * Result of a vault-wide organism crawl. Backs the "Scan whole vault" button
 * — the modal needs both the deduped taxa list and the contributing-note
 * count to report progress.
 */
export interface VaultTaxaScanResult {
  /** Deduped taxa, sorted alphabetically (case-insensitive). */
  taxa: string[];
  /** Number of markdown files that contributed at least one taxon. */
  fileCount: number;
}

/**
 * Walk every markdown file in the vault and collect the taxa referenced in
 * frontmatter (`organisms`, `tax_ids`, `molbio-organisms`). Backs the
 * "every organism referenced across your vault" scan.
 *
 * Reuses `pushFrontmatterTaxonValue` so the per-value coercion matches the
 * active-note path (numbers / strings / arrays all flatten to canonical
 * string tokens, deduped case-insensitively).
 */
function readVaultTaxa(app: App): VaultTaxaScanResult {
  const out: string[] = [];
  const seen = new Set<string>();
  let fileCount = 0;
  for (const file of app.vault.getMarkdownFiles()) {
    const cache = app.metadataCache.getFileCache(file);
    const fm = (cache?.frontmatter ?? null) as Record<string, unknown> | null;
    if (collectFrontmatterTaxa(fm, out, seen)) fileCount += 1;
  }
  out.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  return { taxa: out, fileCount };
}

/**
 * Read the active note body (best-effort) and extract sequence labels from any
 * embedded `molbio-msa` codeblock. The block is YAML with an `alignedFasta`
 * field whose contents are FASTA-style — we just scan for `>` headers so we
 * never have to parse YAML on this path.
 *
 * Returns null if no active note, no MSA block, or no usable labels.
 */
async function readMsaLabelsFromActiveNote(app: App): Promise<MsaLabelHint | null> {
  const file = app.workspace.getActiveFile();
  if (!file || !(file instanceof TFile)) return null;
  if (file.extension.toLowerCase() !== "md") return null;
  let content: string;
  try {
    content = await app.vault.cachedRead(file);
  } catch {
    return null;
  }
  // Match every fenced `molbio-msa` block. Intentionally lenient about the
  // closing fence so partial / draft notes still work.
  const blockMatches = content.matchAll(/```molbio-msa([\s\S]*?)```/g);
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const m of blockMatches) {
    const body = m[1] ?? "";
    for (const line of body.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith(">")) continue;
      const label = trimmed.slice(1).trim();
      if (!label) continue;
      // Strip simple suffixes like "/1-200" that some pipelines append.
      const cleaned = label.split(/\s+/)[0].replace(/\/.*$/, "").trim();
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      labels.push(cleaned);
    }
  }
  if (labels.length === 0) return null;
  return { labels, notePath: file.path };
}

/**
 * Decide what to seed the textarea with based on the active note. Frontmatter
 * wins; if absent, the demo set is used. The MSA-label hint is returned
 * separately because it is offered as an opt-in link rather than an
 * auto-applied default.
 */
async function decideAutoSeed(
  app: App,
): Promise<{ seed: AutoPopulateSeed; msaHint: MsaLabelHint | null }> {
  const fmTaxa = readFrontmatterTaxa(app);
  const msaHint = await readMsaLabelsFromActiveNote(app);
  if (fmTaxa && fmTaxa.length > 0) {
    return { seed: { source: "frontmatter", values: fmTaxa }, msaHint };
  }
  return {
    seed: { source: "demo", values: DEMO_TAXA.slice() },
    msaHint,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

export class TaxonomyModal extends MolBioModal {
  private readonly seedTaxa: string[] | null;
  private readonly plugin: TaxonomyModalPlugin | null;
  /** Restored snapshot from settings, applied during onOpen so the textarea +
   *  toggle land in their last-curated state before the user touches anything. */
  private restoredSnapshot: PersistedTaxonomyViewerState | null = null;

  // Network cancellation.
  private abortController = new AbortController();

  // DOM refs (populated in onOpen).
  private inputEl: HTMLTextAreaElement | null = null;
  private compactToggleEl: HTMLInputElement | null = null;
  private buildBtn: HTMLButtonElement | null = null;
  private resetBtn: HTMLButtonElement | null = null;
  private statusEl: HTMLElement | null = null;
  private hintRowEl: HTMLElement | null = null;
  private bannerEl: HTMLElement | null = null;
  private treeWrapEl: HTMLElement | null = null;
  private hoverCardEl: HTMLDivElement | null = null;
  private hoverMoveRafId: number | null = null;
  private pendingHoverPoint: { clientX: number; clientY: number } | null = null;

  // State.
  private busy = false;
  private msaHint: MsaLabelHint | null = null;

  constructor(
    app: App,
    opts: OpenTaxonomyModalOptions,
    plugin: TaxonomyModalPlugin | null = null,
  ) {
    super(app, { title: "NCBI taxonomy tree" });
    this.plugin = plugin;
    const seed = opts.seedTaxa
      ?.map((s) => (typeof s === "string" ? s.trim() : ""))
      .filter((s) => s.length > 0);
    this.seedTaxa = seed && seed.length > 0 ? seed : null;
    this.restoredSnapshot = this.loadSavedSnapshot();
  }

  /** Read the saved viewer state from settings. Validates basic shape; bad
   *  data is silently dropped. */
  private loadSavedSnapshot(): PersistedTaxonomyViewerState | null {
    const saved = this.plugin?.settings?.taxonomyViewerState;
    if (!saved || saved.version !== 1) return null;
    if (!Array.isArray(saved.inputTaxa)) return null;
    return saved;
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-taxonomy-modal");

    this.renderHeader();
    this.renderBody();

    if (this.seedTaxa) {
      // Caller-supplied seed bypasses frontmatter / demo.
      if (this.inputEl) {
        this.inputEl.value = this.seedTaxa.join(", ");
      }
      this.refreshHintRow(null, "seed");
    } else if (this.restoredSnapshot && this.restoredSnapshot.inputTaxa.length > 0) {
      // Restored from last session — surface the saved taxa list and
      // compact-toggle state. We deliberately don't auto-build; the user can
      // hit Build to refresh, or edit the textarea calmly first.
      if (this.inputEl) {
        this.inputEl.value = this.restoredSnapshot.inputTaxa.join(", ");
      }
      if (this.compactToggleEl) {
        this.compactToggleEl.checked = this.restoredSnapshot.compact;
      }
      this.refreshHintRow(null, "restored");
    } else {
      void this.applyAutoSeed();
    }

    // Land focus on the textarea so users can start typing or hit ⌘A
    // to replace the auto-seeded values without grabbing the mouse.
    setTimeout(() => {
      this.inputEl?.focus();
    }, 0);

    // Mod+Enter triggers Build from anywhere — keyboard users editing the
    // textarea do not need to tab over to the button.
    this.scope.register(["Mod"], "Enter", () => {
      this.buildBtn?.click();
    });
  }

  onClose(): void {
    super.onClose();
    // Persist before tearing the DOM down — the textarea + toggle are read
    // off the live elements, so this must run *before* the empty/null sweep.
    void this.persistToSettings();
    // Cancel any in-flight network calls before tearing the DOM down.
    this.abortController.abort();
    this.cancelHoverMove();
    this.contentEl.empty();
    this.inputEl = null;
    this.compactToggleEl = null;
    this.buildBtn = null;
    this.resetBtn = null;
    this.statusEl = null;
    this.hintRowEl = null;
    this.bannerEl = null;
    this.treeWrapEl = null;
    this.hoverCardEl = null;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Persistence
  // ──────────────────────────────────────────────────────────────────────

  /** Capture the current textarea + toggle state and write through to
   *  settings. Best-effort; failures are logged but never thrown. */
  private async persistToSettings(): Promise<void> {
    const plugin = this.plugin;
    if (!plugin || typeof plugin.saveSettings !== "function") return;
    try {
      const raw = this.inputEl?.value ?? "";
      const parsed = parseTaxonInputs(raw);
      const inputTaxa: string[] = [
        ...parsed.taxIds.map((n) => String(n)),
        ...parsed.names,
      ];
      // Don't overwrite a useful snapshot with empty input — the user may have
      // just opened the modal to peek at the persisted view.
      if (inputTaxa.length === 0) return;
      const compact = this.compactToggleEl?.checked === true;
      const treeCacheKey = computeTaxonomyCacheKey(inputTaxa, compact);
      plugin.settings.taxonomyViewerState = {
        inputTaxa,
        compact,
        treeCacheKey,
        version: 1,
        savedAt: Date.now(),
      };
      await plugin.saveSettings();
    } catch (err) {
      console.warn("[molbio] failed to persist taxonomy viewer state:", err);
    }
  }

  /** Discard the saved snapshot and re-run auto-seed. */
  private resetState(): void {
    this.restoredSnapshot = null;
    if (this.inputEl) this.inputEl.value = "";
    if (this.compactToggleEl) this.compactToggleEl.checked = true;
    if (this.plugin?.settings && this.plugin.settings.taxonomyViewerState !== undefined) {
      this.plugin.settings.taxonomyViewerState = undefined;
      void (async () => {
        try {
          await this.plugin?.saveSettings();
        } catch (err) {
          console.warn("[molbio] failed to clear taxonomy viewer state:", err);
        }
      })();
    }
    // Re-run auto-seed so the modal is immediately useful again.
    void this.applyAutoSeed();
    if (this.treeWrapEl) {
      this.treeWrapEl.empty();
      this.renderEmptyState();
    }
    notify.ok("Taxonomy viewer reset.");
  }

  // ──────────────────────────────────────────────────────────────────────
  // DOM construction
  // ──────────────────────────────────────────────────────────────────────

  private renderHeader(): void {
    const header = this.contentEl.createDiv({ cls: "molbio-taxonomy-header" });

    const intro = header.createEl("p", { cls: "molbio-taxonomy-intro" });
    intro.setText(
      "Enter organism names or NCBI tax IDs (comma- or newline-separated). " +
        "Build will resolve names through NCBI E-utilities and assemble a single lineage tree.",
    );

    const inputWrap = header.createDiv({ cls: "molbio-taxonomy-input-wrap" });
    const labelId = "molbio-taxonomy-textarea";
    const labelRow = inputWrap.createDiv({
      cls: "molbio-taxonomy-input-label-row",
    });
    labelRow.createEl("label", {
      text: "Organisms or tax IDs",
      cls: "molbio-taxonomy-input-label",
      attr: { for: labelId },
    });
    // "Scan whole vault" — lets the taxonomy modal crawl "every organism
    // referenced across your vault." Sits next to the input label so it reads
    // as an action on the textarea.
    const scanBtn = labelRow.createEl("button", {
      cls: "molbio-taxonomy-scan-btn",
      attr: {
        type: "button",
        title: "Crawl all notes for organisms/tax_ids in frontmatter.",
        "aria-label": "Scan whole vault for organisms",
      },
    });
    const scanIcon = scanBtn.createSpan({ cls: "molbio-taxonomy-scan-icon" });
    setIcon(scanIcon, "search");
    scanBtn.createSpan({ text: "Scan whole vault" });
    scanBtn.addEventListener("click", () => this.handleScanVault());
    const textarea = inputWrap.createEl("textarea", {
      cls: "molbio-taxonomy-input",
      attr: {
        id: labelId,
        rows: "3",
        spellcheck: "false",
        autocorrect: "off",
        placeholder:
          "e.g. Homo sapiens, 10090, Drosophila melanogaster",
      },
    });
    this.inputEl = textarea;

    const hintRow = header.createDiv({ cls: "molbio-taxonomy-hint-row" });
    this.hintRowEl = hintRow;

    const controls = header.createDiv({ cls: "molbio-taxonomy-controls" });

    const toggleLabel = controls.createEl("label", {
      cls: "molbio-taxonomy-toggle",
      attr: {
        // Native browser tooltip explains the behaviour without taking
        // extra vertical space — full sentence so screen readers also get it.
        title:
          "Compact tree: collapse single-child chains so only branching " +
          "ranks remain. Useful for quick comparison across far-apart taxa.",
      },
    });
    const toggle = toggleLabel.createEl("input", {
      type: "checkbox",
      attr: {
        "aria-label":
          "Compact tree — collapse single-child chains, preserve only branching points",
      },
    });
    toggle.checked = true;
    const toggleTextWrap = toggleLabel.createSpan({
      cls: "molbio-taxonomy-toggle-label",
    });
    toggleTextWrap.createSpan({ text: "Compact tree" });
    toggleTextWrap.createSpan({
      text: "(collapse single-child chains)",
      cls: "molbio-taxonomy-toggle-sublabel",
    });
    this.compactToggleEl = toggle;

    const buildBtn = createActionButton(controls, {
      text: "Build tree",
      cta: true,
      cls: "molbio-taxonomy-build-btn",
      onClick: () => void this.handleBuild(),
    });
    this.buildBtn = buildBtn;

    // Reset chip. Clears the saved snapshot and restores the auto-seed flow on
    // next open. Only rendered when the plugin reference is present (not in
    // test rigs).
    if (this.plugin) {
      const resetBtn = controls.createEl("button", {
        cls: "molbio-taxonomy-reset-btn",
        attr: {
          type: "button",
          title: "Discard saved taxa and toggle, return to auto-seed.",
          "aria-label": "Reset taxonomy viewer",
        },
      });
      const icon = resetBtn.createSpan({ cls: "molbio-taxonomy-reset-icon" });
      setIcon(icon, "rotate-ccw");
      resetBtn.createSpan({ text: "Reset" });
      resetBtn.addEventListener("click", () => this.resetState());
      this.resetBtn = resetBtn;
    }

    const statusEl = header.createDiv({ cls: "molbio-taxonomy-status" });
    statusEl.setAttribute("role", "status");
    statusEl.setAttribute("aria-live", "polite");
    this.statusEl = statusEl;
  }

  private renderBody(): void {
    const banner = this.contentEl.createDiv({ cls: "molbio-taxonomy-banner" });
    banner.hide();
    this.bannerEl = banner;

    const wrap = this.contentEl.createDiv({ cls: "molbio-taxonomy-tree-wrap" });
    this.treeWrapEl = wrap;
    this.renderEmptyState();
    // ensureHoverCard appends the hover card after each wipe.
    this.ensureHoverCard();
  }

  /**
   * Idempotently (re-)create the hover card inside the tree wrap. Called
   * after every `treeWrapEl.empty()` so the card survives a fresh build.
   * The card lives inside the (position: relative) tree wrap so its
   * absolute coordinates are local to the wrap, independent of where the
   * modal sits in the viewport. Same hover-layer pattern as
   * notebook-graph-modal.ts.
   */
  private ensureHoverCard(): void {
    if (!this.treeWrapEl) return;
    const hoverCard = this.treeWrapEl.createDiv({
      cls: "molbio-taxonomy-hover-card",
      attr: { role: "tooltip", "aria-hidden": "true" },
    });
    this.hoverCardEl = hoverCard;
  }

  private renderEmptyState(): void {
    if (!this.treeWrapEl) return;
    this.treeWrapEl.empty();
    const empty = this.treeWrapEl.createDiv({ cls: "molbio-modal-empty-state" });
    const icon = empty.createDiv({ cls: "molbio-library-empty-icon" });
    setIcon(icon, "git-branch");
    empty.createEl("p", {
      text: "No taxonomy tree yet.",
      cls: "molbio-modal-empty-state-title",
    });
    empty.createEl("p", {
      text:
        "Enter organism names or tax IDs above and click Build tree. Connecting to " +
        "NCBI requires an internet connection.",
      cls: "molbio-modal-empty-state-desc",
    });
    this.ensureHoverCard();
  }

  // ──────────────────────────────────────────────────────────────────────
  // Auto-populate
  // ──────────────────────────────────────────────────────────────────────

  /**
   * "Scan whole vault" handler. Walks every markdown file's frontmatter via
   * `readVaultTaxa`, replaces the textarea with the deduped list, and reports
   * progress through both an inline status line and a transient Notice.
   */
  private handleScanVault(): void {
    const { taxa, fileCount } = readVaultTaxa(this.app);
    if (this.inputEl) {
      this.inputEl.value = taxa.join(", ");
    }
    if (this.statusEl) {
      if (taxa.length === 0) {
        setInlineStatus(
          this.statusEl,
          "No organisms or tax IDs found in any note's frontmatter.",
        );
      } else {
        setInlineStatus(
          this.statusEl,
          `Loaded ${taxa.length} taxon${taxa.length === 1 ? "" : "a"} from ${fileCount} note${fileCount === 1 ? "" : "s"}.`,
        );
      }
    }
    notify.ok(`Found ${taxa.length} ${taxa.length === 1 ? "taxon" : "taxa"} across ${fileCount} ${fileCount === 1 ? "note" : "notes"}.`);
  }

  private async applyAutoSeed(): Promise<void> {
    try {
      const { seed, msaHint } = await decideAutoSeed(this.app);
      this.msaHint = msaHint;
      if (this.inputEl) {
        this.inputEl.value = seed.values.join(", ");
      }
      this.refreshHintRow(msaHint, seed.source);
    } catch {
      // If auto-seed fails for any reason, fall back to the demo set.
      if (this.inputEl) {
        this.inputEl.value = DEMO_TAXA.join(", ");
      }
      this.refreshHintRow(null, "demo");
    }
  }

  /**
   * Rebuild the helper row that explains where the current seed came from and
   * surfaces the optional "Use MSA labels" link.
   */
  private refreshHintRow(
    msaHint: MsaLabelHint | null,
    source: "frontmatter" | "demo" | "seed" | "restored",
  ): void {
    const row = this.hintRowEl;
    if (!row) return;
    row.empty();

    const sourceLabel = row.createSpan({ cls: "molbio-taxonomy-hint-source" });
    if (source === "frontmatter") {
      sourceLabel.setText("Pre-filled from active note frontmatter (organisms / tax_ids).");
    } else if (source === "seed") {
      sourceLabel.setText("Pre-filled from the calling command.");
    } else if (source === "restored") {
      sourceLabel.setText("Restored last-session taxa — Build to refresh.");
    } else {
      sourceLabel.setText("Showing the demo set — replace with your own organisms.");
    }

    if (msaHint && msaHint.labels.length > 0) {
      const link = row.createEl("button", {
        cls: "molbio-taxonomy-hint-link",
        attr: {
          type: "button",
          title:
            `Replace the textarea with the ${msaHint.labels.length} sequence ` +
            `label${msaHint.labels.length === 1 ? "" : "s"} from this note's MSA block`,
        },
      });
      const linkIcon = link.createSpan({ cls: "molbio-taxonomy-hint-link-icon" });
      setIcon(linkIcon, "list");
      link.createSpan({
        text: `Use MSA labels (${msaHint.labels.length})`,
        cls: "molbio-taxonomy-hint-link-text",
      });
      link.addEventListener("click", (ev) => {
        ev.preventDefault();
        if (this.inputEl) this.inputEl.value = msaHint.labels.join(", ");
        this.refreshHintRow(msaHint, source);
        // Visual cue that the swap took effect.
        if (this.statusEl) {
          setInlineStatus(this.statusEl, `Loaded ${msaHint.labels.length} sequence label${msaHint.labels.length === 1 ? "" : "s"} from this note's MSA block.`);
        }
      });
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Build pipeline
  // ──────────────────────────────────────────────────────────────────────

  private async handleBuild(): Promise<void> {
    if (this.busy) return;
    if (!this.inputEl || !this.statusEl) return;

    // Cancel any prior in-flight build before starting a new one. Re-arm the
    // controller so the upcoming requests get a fresh signal.
    this.abortController.abort();
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    const raw = this.inputEl.value;
    const parsed = parseTaxonInputs(raw);
    if (parsed.taxIds.length === 0 && parsed.names.length === 0) {
      setInlineStatus(this.statusEl, "Enter at least one organism name or tax ID.", { error: true });
      return;
    }

    this.busy = true;
    if (this.buildBtn) this.buildBtn.disabled = true;
    if (this.bannerEl) this.bannerEl.hide();
    if (this.treeWrapEl) this.treeWrapEl.empty();

    const loading = showLoadingOverlay(this.treeWrapEl ?? this.contentEl, {
      text: "Resolving taxa…",
    });
    setInlineStatus(this.statusEl, "");

    const transport = obsidianTaxonomyTransport();
    const warnings: string[] = [];
    const unresolved: string[] = [];

    try {
      // ── Resolve names in parallel ────────────────────────────────────────
      const resolvedFromNames: number[] = [];
      if (parsed.names.length > 0) {
        const resolveText = `Resolving ${parsed.names.length} name${parsed.names.length === 1 ? "" : "s"}…`;
        loading.update(resolveText);
        setInlineStatus(this.statusEl, resolveText);
        const settled = await Promise.all(
          parsed.names.map(async (name) => {
            try {
              const id = await resolveTaxonId(name, transport, signal);
              return { name, id, error: null as Error | null };
            } catch (err) {
              return { name, id: null, error: err instanceof Error ? err : new Error(String(err)) };
            }
          }),
        );
        if (signal.aborted) return;
        for (const entry of settled) {
          if (entry.id != null) {
            resolvedFromNames.push(entry.id);
          } else if (entry.error) {
            warnings.push(`Could not resolve "${entry.name}": ${entry.error.message}`);
            unresolved.push(entry.name);
          } else {
            warnings.push(`No NCBI taxonomy match for "${entry.name}".`);
            unresolved.push(entry.name);
          }
        }
      }

      // Combine numeric input with resolved names; preserve order while deduping.
      const merged: number[] = [];
      const seen = new Set<number>();
      for (const id of [...parsed.taxIds, ...resolvedFromNames]) {
        if (!Number.isFinite(id) || id <= 0 || seen.has(id)) continue;
        seen.add(id);
        merged.push(id);
      }

      if (merged.length === 0) {
        loading.hide();
        this.renderEmptyState();
        setInlineStatus(this.statusEl, "No taxa resolved — nothing to build.", { error: true });
        this.renderBanner(warnings, unresolved);
        return;
      }

      // ── Fetch lineages ───────────────────────────────────────────────────
      const fetchText = `Fetching ${merged.length} lineage${merged.length === 1 ? "" : "s"}…`;
      loading.update(fetchText);
      setInlineStatus(this.statusEl, fetchText);
      const records = await fetchTaxonomyLineages(merged, transport, signal);
      if (signal.aborted) return;

      const returnedIds = new Set(records.map((r) => r.taxId));
      for (const id of merged) {
        if (!returnedIds.has(id)) {
          warnings.push(`NCBI returned no record for tax ID ${id}.`);
        }
      }

      // ── Build + (optionally) compact ─────────────────────────────────────
      loading.update("Building tree…");
      setInlineStatus(this.statusEl, "Building tree…");
      let tree = buildTaxonomyTree(records);
      if (this.compactToggleEl?.checked) {
        tree = compactTaxonomyTree(tree);
      }
      // Engine-side warnings get folded into the banner alongside our own.
      for (const w of tree.warnings) warnings.push(w);

      loading.hide();
      if (signal.aborted) return;
      this.renderTree(tree);
      this.renderBanner(warnings, unresolved);
      setInlineStatus(
        this.statusEl,
        `Built tree for ${tree.inputTaxa.length} input tax${tree.inputTaxa.length === 1 ? "on" : "a"}.`,
      );
      // Persist on successful build so the next session's open lands on the
      // same taxa list with the same compact-toggle state.
      void this.persistToSettings();
    } catch (err) {
      loading.hide();
      if (signal.aborted) {
        // Aborted while in flight — silently leave the previous state.
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.renderEmptyState();
      setInlineStatus(this.statusEl, `Build failed: ${message}`, { error: true });
      notify.error("Taxonomy build", err);
    } finally {
      this.busy = false;
      if (this.buildBtn) this.buildBtn.disabled = false;
    }
  }

  private renderBanner(warnings: string[], unresolved: string[]): void {
    const banner = this.bannerEl;
    if (!banner) return;
    banner.empty();
    if (warnings.length === 0 && unresolved.length === 0) {
      banner.hide();
      return;
    }
    banner.style.removeProperty("display");
    banner.setAttribute("role", "status");
    if (warnings.length > 0) {
      const list = banner.createEl("ul", { cls: "molbio-taxonomy-banner-list" });
      for (const w of warnings.slice(0, 8)) {
        list.createEl("li", { text: w });
      }
      if (warnings.length > 8) {
        list.createEl("li", { text: `…and ${warnings.length - 8} more.` });
      }
    }
    if (unresolved.length > 0) {
      const skipNote = banner.createDiv({ cls: "molbio-taxonomy-banner-skipped" });
      skipNote.setText(`Unresolved: ${unresolved.join(", ")}`);
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // SVG render
  // ──────────────────────────────────────────────────────────────────────

  private renderTree(tree: TaxonomyTree): void {
    if (!this.treeWrapEl) return;
    this.treeWrapEl.empty();

    const layout = layoutTaxonomyTree(tree);
    if (layout.nodes.length === 0) {
      this.renderEmptyState();
      return;
    }

    const inputSet = new Set(tree.inputTaxa);

    const svg = svgEl("svg", {
      class: "molbio-taxonomy-svg",
      viewBox: `0 0 ${layout.width} ${layout.height}`,
      preserveAspectRatio: "xMinYMin meet",
      xmlns: SVG_NS,
      role: "img",
      "aria-label": `Taxonomy tree with ${tree.inputTaxa.length} input taxa`,
    }) as SVGSVGElement;
    const titleEl = document.createElementNS(SVG_NS, "title");
    titleEl.textContent = `Taxonomy tree with ${tree.inputTaxa.length} input taxa`;
    svg.appendChild(titleEl);

    // ── Rank guide lines ───────────────────────────────────────────────────
    // Pick distinct X positions where any node has a "major" rank. We use the
    // observed X values rather than the nominal rank list because the actual
    // depth of (e.g.) "phylum" varies between bacteria and metazoans.
    const guideXs = new Map<string, number>();
    for (const ln of layout.nodes) {
      const rank = (ln.node.rank || "").toLowerCase();
      if (!GUIDE_RANKS.includes(rank)) continue;
      // Keep the leftmost X for each rank so guides don't pile up.
      const existing = guideXs.get(rank);
      if (existing == null || ln.x < existing) guideXs.set(rank, ln.x);
    }
    const guideLayer = svgEl("g", { class: "molbio-taxonomy-guides" });
    // A subtle banner behind the rank labels gives them visual grouping and
    // separates them from the tree below.
    if (guideXs.size > 0) {
      const headerBg = svgEl("rect", {
        x: "0",
        y: "0",
        width: layout.width.toFixed(2),
        height: "20",
        class: "molbio-taxonomy-guide-header-bg",
      });
      guideLayer.appendChild(headerBg);
    }
    for (const [rank, x] of guideXs) {
      const line = svgEl("line", {
        x1: x.toFixed(2),
        x2: x.toFixed(2),
        y1: "20",
        y2: layout.height.toFixed(2),
        class: "molbio-taxonomy-guide-line",
      });
      guideLayer.appendChild(line);
      const label = svgEl("text", {
        x: x.toFixed(2),
        y: "13",
        class: "molbio-taxonomy-guide-label",
        "text-anchor": "middle",
      });
      // Capitalize so "Kingdom" / "Phylum" / "Species" read as proper headers.
      label.textContent = rank.charAt(0).toUpperCase() + rank.slice(1);
      // Native tooltip with full description for each rank.
      const labelTitle = document.createElementNS(SVG_NS, "title");
      labelTitle.textContent = `Rank guide: ${rank}`;
      label.appendChild(labelTitle);
      guideLayer.appendChild(label);
    }
    svg.appendChild(guideLayer);

    // ── Edges ──────────────────────────────────────────────────────────────
    const edgeLayer = svgEl("g", { class: "molbio-taxonomy-edges" });
    for (const edge of layout.edges) {
      const path = svgEl("path", {
        d: edge.path,
        class: "molbio-taxonomy-edge",
      });
      edgeLayer.appendChild(path);
    }
    svg.appendChild(edgeLayer);

    // ── Nodes + labels ─────────────────────────────────────────────────────
    // The node layer is `role="tree"` and each group is `role="treeitem"` so
    // screen readers announce the cladogram as a navigable tree. `aria-level`
    // is depth+1 (root = 1 per ARIA spec); `aria-expanded` is set on internal
    // nodes only. Leaves omit `aria-expanded` per the ARIA Authoring
    // Practices (an unexpandable tree item has no expanded state).
    const nodeLayer = svgEl("g", {
      class: "molbio-taxonomy-nodes",
      role: "tree",
      "aria-label": "Taxonomy lineage tree",
    });
    for (const ln of layout.nodes) {
      const isInput = inputSet.has(ln.taxId) || ln.node.isInputTaxon;
      const isLeaf = ln.node.children.length === 0;
      const groupAttrs: Record<string, string> = {
        class: `molbio-taxonomy-node${isInput ? " is-input" : ""}${isLeaf ? " is-leaf" : ""}`,
        "data-tax-id": String(ln.taxId),
        tabindex: "0",
        role: "treeitem",
        "aria-level": String(ln.depth + 1),
        "aria-label": `${ln.node.name || `Tax ID ${ln.taxId}`} — ${ln.node.rank}`,
      };
      if (!isLeaf) groupAttrs["aria-expanded"] = "true";
      const group = svgEl("g", groupAttrs);

      const dot = svgEl("circle", {
        cx: ln.x.toFixed(2),
        cy: ln.y.toFixed(2),
        r: isInput ? "5.5" : "3.5",
        class: "molbio-taxonomy-node-dot",
      });
      group.appendChild(dot);

      // User-input marker: small asterisk hugging the node, distinct from the
      // bold-accent treatment because that styling can be lost in monotone
      // themes. The asterisk reads as "you asked for this taxon".
      if (isInput) {
        const marker = svgEl("text", {
          x: (ln.x + 1).toFixed(2),
          y: (ln.y - 5).toFixed(2),
          class: "molbio-taxonomy-input-marker",
          "text-anchor": "middle",
        });
        marker.textContent = "*";
        const markerTitle = document.createElementNS(SVG_NS, "title");
        markerTitle.textContent = "User-supplied taxon";
        marker.appendChild(markerTitle);
        group.appendChild(marker);
      }

      const labelText = ln.node.name || `Tax ${ln.taxId}`;
      const label = svgEl("text", {
        x: (ln.x + 9).toFixed(2),
        y: (ln.y + 4).toFixed(2),
        class: "molbio-taxonomy-node-label",
        "text-anchor": "start",
      });
      label.textContent = truncate(labelText, 36);
      group.appendChild(label);

      // Interaction wiring.
      group.addEventListener("pointerenter", (ev) => this.showHoverCard(ln, ev));
      group.addEventListener("pointermove", (ev) => this.scheduleHoverPosition(ev));
      group.addEventListener("pointerleave", () => this.hideHoverCard());
      group.addEventListener("focus", () => this.showHoverCard(ln, null));
      group.addEventListener("blur", () => this.hideHoverCard());
      group.addEventListener("click", () => this.openInBrowser(ln.taxId));
      group.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          this.openInBrowser(ln.taxId);
        }
      });

      nodeLayer.appendChild(group);
    }
    svg.appendChild(nodeLayer);

    this.treeWrapEl.appendChild(svg);
    this.ensureHoverCard();
  }

  // ──────────────────────────────────────────────────────────────────────
  // Hover card
  // ──────────────────────────────────────────────────────────────────────

  private showHoverCard(ln: TaxonomyLayoutNode, ev: MouseEvent | null): void {
    const card = this.hoverCardEl;
    if (!card) return;
    card.empty();
    card.createEl("strong", {
      text: ln.node.name || `Tax ID ${ln.taxId}`,
      cls: "molbio-taxonomy-hover-title",
    });
    const meta = card.createDiv({ cls: "molbio-taxonomy-hover-meta" });
    meta.createSpan({ text: `Tax ID ${ln.taxId}`, cls: "molbio-taxonomy-hover-id" });
    meta.createSpan({ text: " • ", cls: "molbio-taxonomy-hover-sep" });
    meta.createSpan({ text: ln.node.rank || "no rank", cls: "molbio-taxonomy-hover-rank" });
    const common = ln.node as TaxonomyTreeNode & {
      commonName?: string;
      genbankCommonName?: string;
    };
    const commonName = common.commonName ?? common.genbankCommonName ?? "";
    // Always render a common-name slot so the card height stays stable
    // regardless of whether the data has a value — calmer hover transitions.
    const commonRow = card.createDiv({
      cls:
        "molbio-taxonomy-hover-common" +
        (commonName ? "" : " molbio-taxonomy-hover-common-missing"),
    });
    if (commonName) {
      commonRow.setText(`"${commonName}"`);
    } else {
      commonRow.setText("no common name");
    }
    if (ln.node.isInputTaxon) {
      card.createDiv({
        text: "User-supplied taxon",
        cls: "molbio-taxonomy-hover-flag",
      });
    }
    if (ln.node.inputTaxaCount > 0) {
      card.createDiv({
        text: `${ln.node.inputTaxaCount} input taxon${ln.node.inputTaxaCount === 1 ? "" : "a"} below`,
        cls: "molbio-taxonomy-hover-badge",
      });
    }
    card.createDiv({
      text: "Click to open NCBI Taxonomy →",
      cls: "molbio-taxonomy-hover-cta",
    });
    card.addClass("is-visible");
    card.setAttribute("aria-hidden", "false");
    if (ev) this.updateHoverPosition(ev);
  }

  private updateHoverPosition(ev: MouseEvent): void {
    this.updateHoverPositionAt(ev.clientX, ev.clientY);
  }

  private scheduleHoverPosition(ev: MouseEvent): void {
    this.pendingHoverPoint = { clientX: ev.clientX, clientY: ev.clientY };
    if (this.hoverMoveRafId !== null) return;
    this.hoverMoveRafId = requestAnimationFrame(() => {
      this.hoverMoveRafId = null;
      const point = this.pendingHoverPoint;
      this.pendingHoverPoint = null;
      if (point) this.updateHoverPositionAt(point.clientX, point.clientY);
    });
  }

  private updateHoverPositionAt(clientX: number, clientY: number): void {
    const card = this.hoverCardEl;
    const wrap = this.treeWrapEl;
    if (!card || !wrap) return;
    // Coordinates are relative to the tree-wrap (position: relative) since
    // the hover card uses position: absolute and is parented to wrap.
    const wrapRect = wrap.getBoundingClientRect();
    const padding = 12;
    let x = clientX - wrapRect.left + padding;
    let y = clientY - wrapRect.top + padding;
    card.style.transform = `translate(${x}px, ${y}px)`;
    const cardRect = card.getBoundingClientRect();
    if (cardRect.right > wrapRect.right - 4) {
      x = clientX - wrapRect.left - cardRect.width - padding;
    }
    if (cardRect.bottom > wrapRect.bottom - 4) {
      y = clientY - wrapRect.top - cardRect.height - padding;
    }
    card.style.transform = `translate(${x}px, ${y}px)`;
  }

  private hideHoverCard(): void {
    this.cancelHoverMove();
    const card = this.hoverCardEl;
    if (!card) return;
    card.removeClass("is-visible");
    card.setAttribute("aria-hidden", "true");
  }

  private cancelHoverMove(): void {
    if (this.hoverMoveRafId !== null) {
      cancelAnimationFrame(this.hoverMoveRafId);
      this.hoverMoveRafId = null;
    }
    this.pendingHoverPoint = null;
  }

  private openInBrowser(taxId: number): void {
    if (!Number.isFinite(taxId) || taxId <= 0) return;
    const url = `${NCBI_TAXONOMY_BROWSER}${taxId}`;
    try {
      window.open(url, "_blank", "noopener,noreferrer");
    } catch {
      notify.warn(`Could not open browser. URL: ${url}`);
    }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Internal helpers
// ────────────────────────────────────────────────────────────────────────────

function svgEl(tag: string, attrs: Record<string, string | number>): SVGElement {
  const el = document.createElementNS(SVG_NS, tag) as SVGElement;
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function truncate(value: string, max: number): string {
  if (typeof value !== "string") return "";
  if (value.length <= max) return value;
  return value.slice(0, Math.max(1, max - 1)) + "…";
}

/** Cheap hash over (sorted taxa, compact flag) → stable cache key. */
function computeTaxonomyCacheKey(
  inputTaxa: readonly string[],
  compact: boolean,
): string {
  const sorted = [...inputTaxa].map((s) => s.toLowerCase().trim()).sort();
  const seed = `${compact ? "c" : "f"}|${sorted.join(",")}`;
  let hash = 5381;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 33) ^ seed.charCodeAt(i);
  }
  return (hash >>> 0).toString(36);
}
