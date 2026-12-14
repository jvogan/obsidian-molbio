/**
 * operon-modal.ts — operon / gene-neighborhood viewer.
 *
 * Wraps the pure NCBI client + parser from `src/operon-context.ts` in a
 * self-contained Obsidian Modal. Renders a horizontal "context strip" of
 * genes / CDS / RNA features around a user-supplied chromosomal position.
 *
 * Layout (top → bottom):
 *   1. Header form — accession input, center-position input, window slider,
 *      Fetch CTA. Auto-populated from the active note's frontmatter when
 *      `accession` and `position` are present.
 *   2. Banner — soft warnings (out-of-window features, malformed lines).
 *   3. Body — SVG strip with arrow-shaped genes, name labels above each
 *      arrow, a coordinate ruler at the bottom (every 1 kb), and a vertical
 *      line marking the requested center position.
 *   4. Hover tooltip — name, locus tag, product, length, strand.
 *
 * Click behaviour:
 *   - Click a gene → open the corresponding NCBI gene page in a new tab.
 *
 * Network:
 *   - All E-utilities calls go through Obsidian's `requestUrl` (CORS-safe).
 *     The transport adapter is defined inline below to mirror the
 *     `src/protein/obsidian-transport.ts` pattern but for the text-only
 *     `OperonHttpTransport.getText` interface.
 *
 * Cancellation:
 *   - Each fetch sets up a fresh AbortController; closing the modal aborts
 *     any in-flight request so we never paint stale results.
 *
 * Calm-UI choices:
 *   - Fixed modal width; SVG height adjusts only after the fetch resolves.
 *   - The SVG re-renders without flashing the empty state (loading spinner
 *     overlays the previous strip).
 *   - Hover tooltips fade in/out over 120 ms; no layout jumps.
 */

import { App, requestUrl, setIcon, TFile } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { notify } from "../util/notify";
import {
  buildEfetchFeatureTableUrl,
  fetchOperonContext,
  type OperonContext,
  type OperonGene,
  type OperonHttpTransport,
} from "../operon-context";
import { loadRegulatoryFeatures } from "../plasmid/regulatory";
import {
  createActionButton,
  setInlineStatus,
  showLoadingOverlay,
} from "./ui-utils";
import type { PersistedModalPlugin } from "./persisted-modal-plugin";
import { recordModalOpen, type ModalSource } from "../usage-counts";

// ────────────────────────────────────────────────────────────────────────────
// Public API
// ────────────────────────────────────────────────────────────────────────────

export interface OpenOperonModalOptions {
  /** Pre-fill the accession input (skips frontmatter auto-populate). */
  accession?: string;
  /** Pre-fill the center position (bp). */
  position?: number;
  /** Pre-fill the window size (bp). */
  windowSize?: number;
  /** Where the open call originated from. */
  source?: ModalSource;
}

// ────────────────────────────────────────────────────────────────────────────
// Plugin contract for viewer-state persistence
// ────────────────────────────────────────────────────────────────────────────

/** Snapshot persisted across sessions. SVG strip — no positions; just the
 *  last-fetched accession + center position + window so re-opening on the
 *  same note re-targets the same neighborhood. */
export interface PersistedOperonViewerState {
  accession: string;
  position: number;
  windowSize: number;
  contextCacheKey?: string;
  version: 1;
  savedAt: number;
}

export interface OperonModalPlugin
  extends PersistedModalPlugin<"operonViewerState", PersistedOperonViewerState> {}

export function openOperonModal(
  app: App,
  opts: OpenOperonModalOptions = {},
  plugin: OperonModalPlugin | null = null,
): void {
  // Multi-vault isolation: thread `app` through so the persisted
  // count is namespaced to the active vault's appId rather than the bare
  // origin-shared key.
  recordModalOpen("open-operon-context", opts.source ?? "palette", app);
  new OperonModal(app, opts, plugin).open();
}

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

const SVG_NS = "http://www.w3.org/2000/svg";

/** Default window size (bp) when no caller seed nor frontmatter provides one. */
const DEFAULT_WINDOW = 5_000;
const MIN_WINDOW = 500;
const MAX_WINDOW = 100_000;

/** SVG strip dimensions (user units). */
const STRIP_LEFT_PAD = 24;
const STRIP_RIGHT_PAD = 24;
const STRIP_LANE_TOP = 70;
const STRIP_LANE_HEIGHT = 36;
const STRIP_RULER_OFFSET = 26; // distance from lane bottom to ruler baseline
const STRIP_LABEL_GAP = 14;
const STRIP_HEIGHT = 200; // total SVG height
const STRIP_WIDTH = 920;
const ARROW_HEAD_PX = 10;

/** Build the NCBI gene-page URL for a gene. */
function ncbiGeneUrl(accession: string, gene: OperonGene): string {
  const parts: string[] = [];
  if (gene.locusTag) parts.push(gene.locusTag);
  if (gene.name && gene.name !== gene.locusTag) parts.push(gene.name);
  // Fallback: the requested accession + coordinate so the user lands somewhere
  // useful even if neither name nor locus_tag is present.
  if (parts.length === 0 && accession) parts.push(accession);
  const term = parts.map((p) => encodeURIComponent(p)).join("+OR+");
  const accSuffix = accession ? `+AND+${encodeURIComponent(accession)}` : "";
  return `https://www.ncbi.nlm.nih.gov/gene/?term=${term}${accSuffix}`;
}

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

function decodeArrayBuffer(buf: ArrayBuffer | null | undefined): string {
  if (!buf) return "";
  try {
    return new TextDecoder("utf-8").decode(buf);
  } catch {
    return "";
  }
}

/**
 * Build an OperonHttpTransport backed by Obsidian's `requestUrl`. NCBI
 * feature-table responses arrive as `text/plain`, but we still defensively
 * fall back to decoding `arrayBuffer` if `.text` is absent.
 */
export function obsidianOperonTransport(): OperonHttpTransport {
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
// Frontmatter auto-populate
// ────────────────────────────────────────────────────────────────────────────

interface AutoSeed {
  accession?: string;
  position?: number;
}

/**
 * Read the active note's frontmatter and look for `accession` (or
 * `molbio-accession`) plus `position` keys. Lenient about types: numbers
 * and numeric strings are both accepted for `position`.
 */
function readFrontmatterSeed(app: App): AutoSeed | null {
  const file = app.workspace.getActiveFile();
  if (!file || !(file instanceof TFile)) return null;
  const cache = app.metadataCache.getFileCache(file);
  const fm = (cache?.frontmatter ?? null) as Record<string, unknown> | null;
  if (!fm) return null;

  const seed: AutoSeed = {};
  const accCandidates: unknown[] = [
    fm["accession"],
    fm["molbio-accession"],
    fm["nuccore"],
  ];
  for (const c of accCandidates) {
    if (typeof c === "string" && c.trim().length > 0) {
      seed.accession = c.trim();
      break;
    }
  }

  const posCandidates: unknown[] = [
    fm["position"],
    fm["molbio-position"],
    fm["bp"],
  ];
  for (const c of posCandidates) {
    if (typeof c === "number" && Number.isFinite(c) && c > 0) {
      seed.position = Math.trunc(c);
      break;
    }
    if (typeof c === "string" && c.trim().length > 0) {
      const n = parseFloat(c.trim());
      if (Number.isFinite(n) && n > 0) {
        seed.position = Math.trunc(n);
        break;
      }
    }
  }

  if (seed.accession === undefined && seed.position === undefined) {
    return null;
  }
  return seed;
}

// ────────────────────────────────────────────────────────────────────────────
// Pure layout helpers
// ────────────────────────────────────────────────────────────────────────────

/** Map a genomic coordinate to an x pixel on the strip. */
function bpToX(bp: number, lo: number, hi: number, plotWidth: number): number {
  if (hi <= lo) return STRIP_LEFT_PAD;
  const frac = (bp - lo) / (hi - lo);
  return STRIP_LEFT_PAD + frac * plotWidth;
}

/**
 * Build an SVG path describing a directional gene arrow. The polygon shape:
 *   forward strand (strand = +1) — flat left edge, pointed right edge.
 *   reverse strand (strand = -1) — flat right edge, pointed left edge.
 *
 * The arrow spans [x0, x1] horizontally and is centred on the lane.
 */
function buildArrowPath(
  x0: number,
  x1: number,
  laneTop: number,
  laneBottom: number,
  strand: 1 | -1,
): string {
  const w = Math.max(2, x1 - x0);
  const head = Math.min(ARROW_HEAD_PX, w);
  const yMid = (laneTop + laneBottom) / 2;

  if (strand === 1) {
    const noseX = x1;
    const shoulderX = Math.max(x0, x1 - head);
    return [
      `M ${x0.toFixed(2)} ${laneTop.toFixed(2)}`,
      `L ${shoulderX.toFixed(2)} ${laneTop.toFixed(2)}`,
      `L ${noseX.toFixed(2)} ${yMid.toFixed(2)}`,
      `L ${shoulderX.toFixed(2)} ${laneBottom.toFixed(2)}`,
      `L ${x0.toFixed(2)} ${laneBottom.toFixed(2)}`,
      `Z`,
    ].join(" ");
  } else {
    const noseX = x0;
    const shoulderX = Math.min(x1, x0 + head);
    return [
      `M ${x1.toFixed(2)} ${laneTop.toFixed(2)}`,
      `L ${shoulderX.toFixed(2)} ${laneTop.toFixed(2)}`,
      `L ${noseX.toFixed(2)} ${yMid.toFixed(2)}`,
      `L ${shoulderX.toFixed(2)} ${laneBottom.toFixed(2)}`,
      `L ${x1.toFixed(2)} ${laneBottom.toFixed(2)}`,
      `Z`,
    ].join(" ");
  }
}

/**
 * Build an SVG path for a textbook-style promoter glyph: a bent arrow with a
 * short vertical stem and a horizontal arrow head. Strand-correct: the head
 * points right on the forward strand, left on the reverse strand. The glyph
 * is anchored at the +1 transcription-start coordinate (`xAnchor`), so its
 * stem sits at the feature start (forward) or feature end (reverse).
 *
 *   forward (+):       reverse (−):
 *      ┌──►              ◄──┐
 *      │                    │
 *
 * Returned as a single open path so the renderer can stroke it without fill;
 * width tracks the feature's horizontal span when available (small hairpin
 * fallback when the feature is essentially zero-width).
 */
function buildPromoterPath(
  x0: number,
  x1: number,
  laneTop: number,
  laneBottom: number,
  strand: 1 | -1,
): string {
  const span = Math.max(2, x1 - x0);
  // SBOL Visual 3.0: bent arrow with horizontal:vertical legs ≈ 1:1.
  // Constrain reach (horizontal leg) to roughly the vertical leg length so
  // the glyph reads as the canonical bent arrow, not a hockey stick.
  const verticalLen = Math.max(8, laneBottom - laneTop - 4);
  const reach = Math.min(span, verticalLen * 1.1, 28);
  // SBOL: chevron extends ~22-26% of horizontal leg above and below the
  // line. Raise the floor so the arrowhead stays legible at default
  // operon-window zooms — at small `reach` the 0.3× fraction collapses
  // to 3-4 px and the chevron reads as a hyphen, not an arrow.
  const chevronHalf = Math.max(5, reach * 0.28);
  const chevronArm = Math.max(6, reach * 0.34);
  const yTop = laneTop + 2;
  const yBottom = laneBottom - 2;
  const xAnchor = strand === 1 ? x0 : x1;
  const xTip = strand === 1 ? xAnchor + reach : xAnchor - reach;
  const xPreTip = strand === 1 ? xTip - chevronArm : xTip + chevronArm;
  return [
    `M ${xAnchor.toFixed(2)} ${yBottom.toFixed(2)}`,
    `L ${xAnchor.toFixed(2)} ${yTop.toFixed(2)}`,
    `L ${xTip.toFixed(2)} ${yTop.toFixed(2)}`,
    `M ${xPreTip.toFixed(2)} ${(yTop - chevronHalf).toFixed(2)}`,
    `L ${xTip.toFixed(2)} ${yTop.toFixed(2)}`,
    `L ${xPreTip.toFixed(2)} ${(yTop + chevronHalf).toFixed(2)}`,
  ].join(" ");
}

/**
 * Build an SVG path for a transcriptional-terminator glyph: a single-bar "T"
 * with the stem rising from the backbone and a horizontal cap at the top.
 * SBOL Visual 3.0 uses a single bar (not the older double-bar convention).
 * The cap width tracks the stem height (~1.25× stemHeight) so the glyph
 * reads as a stop sign rather than a plus-sign at small sizes.
 */
function buildTerminatorPath(
  x0: number,
  x1: number,
  laneTop: number,
  laneBottom: number,
  strand: 1 | -1 = 1,
): string {
  const stemHeight = Math.max(8, laneBottom - laneTop - 3);
  const cap = stemHeight * 1.25;
  const xMid = (x0 + x1) / 2;
  // SBOL: terminator sits on the backbone. In our dual-lane viewer, the
  // backbone runs along the lane edge closest to the strip center —
  // laneBottom for forward strand, laneTop for reverse.
  const yStem = strand === 1 ? laneBottom - 1 : laneTop + 1;
  const yCap = strand === 1 ? yStem - stemHeight : yStem + stemHeight;
  const xCapL = xMid - cap / 2;
  const xCapR = xMid + cap / 2;
  return [
    `M ${xMid.toFixed(2)} ${yStem.toFixed(2)}`,
    `L ${xMid.toFixed(2)} ${yCap.toFixed(2)}`,
    `M ${xCapL.toFixed(2)} ${yCap.toFixed(2)}`,
    `L ${xCapR.toFixed(2)} ${yCap.toFixed(2)}`,
  ].join(" ");
}

/**
 * Build an SVG path for an operator / regulatory-binding glyph: an SBOL-style
 * open cup (three sides of a rectangle) sitting on the backbone. SBOL Visual
 * 3.0 reserves the diamond/lozenge for
 * miscellaneous features, while a 3-sided "notch in the backbone" reads
 * unambiguously as a protein-binding / operator site to a synbio audience.
 */
function buildRegulatoryPath(
  x0: number,
  x1: number,
  laneTop: number,
  laneBottom: number,
  strand: 1 | -1 = 1,
): string {
  const span = Math.max(8, x1 - x0);
  const width = Math.min(span, 18);
  const height = Math.max(8, laneBottom - laneTop - 4);
  const xMid = (x0 + x1) / 2;
  const xL = xMid - width / 2;
  const xR = xMid + width / 2;
  // Cup sits on the lane edge nearest the backbone; open side faces the
  // backbone so the glyph reads as "binding-site notch in the backbone".
  const yBack = strand === 1 ? laneBottom - 1 : laneTop + 1;
  const yFar = strand === 1 ? yBack - height : yBack + height;
  return [
    `M ${xL.toFixed(2)} ${yBack.toFixed(2)}`,
    `L ${xL.toFixed(2)} ${yFar.toFixed(2)}`,
    `L ${xR.toFixed(2)} ${yFar.toFixed(2)}`,
    `L ${xR.toFixed(2)} ${yBack.toFixed(2)}`,
  ].join(" ");
}

/**
 * Build an SVG path for a ribosome-binding-site glyph: a half-ellipse dome
 * sitting on the backbone. SBOL Visual 3.0 canonical shape is wider than
 * tall (~1.3:1). Rendered as a single SVG arc so the renderer can stroke it
 * without fill.
 */
function buildRbsPath(
  x0: number,
  x1: number,
  laneTop: number,
  laneBottom: number,
  strand: 1 | -1 = 1,
): string {
  const span = Math.max(6, x1 - x0);
  const height = Math.max(6, laneBottom - laneTop - 4);
  const width = Math.min(span, height * 1.3);
  const xMid = (x0 + x1) / 2;
  const xL = xMid - width / 2;
  const xR = xMid + width / 2;
  // Dome bulges away from the backbone, mirroring the strand orientation.
  const yBack = strand === 1 ? laneBottom - 1 : laneTop + 1;
  // sweep-flag: 1 for clockwise (dome up on fwd), 0 for counter-clockwise.
  const sweep = strand === 1 ? 1 : 0;
  return [
    `M ${xL.toFixed(2)} ${yBack.toFixed(2)}`,
    `A ${(width / 2).toFixed(2)} ${height.toFixed(2)} 0 0 ${sweep} ${xR.toFixed(2)} ${yBack.toFixed(2)}`,
  ].join(" ");
}

/** Pick a sensible tick interval for a coordinate ruler given the span. */
function pickRulerStep(spanBp: number): number {
  if (spanBp <= 2_000) return 200;
  if (spanBp <= 5_000) return 500;
  if (spanBp <= 12_000) return 1_000;
  if (spanBp <= 25_000) return 2_500;
  if (spanBp <= 60_000) return 5_000;
  return 10_000;
}

/** Format a basepair coordinate for the ruler labels (8500 → "8.5 kb"). */
function formatRulerLabel(bp: number): string {
  if (bp >= 1_000_000) {
    return `${(bp / 1_000_000).toFixed(1).replace(/\.0$/, "")} Mb`;
  }
  if (bp >= 1_000) {
    return `${(bp / 1_000).toFixed(1).replace(/\.0$/, "")} kb`;
  }
  return `${bp}`;
}

/**
 * Parse a position input that may use scientific shorthand. Accepts
 *   - plain integers ("1234567")
 *   - underscore-separated digits ("1_234_567")
 *   - "1.2 Mb" / "1.2M" / "1.2 mb" / "1200 kb" / "1.2k"
 *
 * Returns NaN for unparseable input.
 */
function parsePositionInput(raw: string): number {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return Number.NaN;
  // Strip underscores and commas (common thousands separators).
  const normalised = trimmed.replace(/[_,]/g, "");
  const match = normalised.match(/^([0-9]*\.?[0-9]+)\s*([a-zA-Z]*)$/);
  if (!match) return Number.NaN;
  const value = parseFloat(match[1]);
  if (!Number.isFinite(value)) return Number.NaN;
  const unit = match[2].toLowerCase();
  let multiplier = 1;
  if (unit === "" || unit === "b" || unit === "bp") multiplier = 1;
  else if (unit === "k" || unit === "kb") multiplier = 1_000;
  else if (unit === "m" || unit === "mb") multiplier = 1_000_000;
  else if (unit === "g" || unit === "gb") multiplier = 1_000_000_000;
  else return Number.NaN;
  return Math.round(value * multiplier);
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

export class OperonModal extends MolBioModal {
  private readonly seedAccession: string | undefined;
  private readonly seedPosition: number | undefined;
  private readonly seedWindow: number | undefined;
  private readonly plugin: OperonModalPlugin | null;
  /** Snapshot loaded during construction. Used by `applySeed()` when neither
   *  caller opts nor frontmatter provide a seed. */
  private restoredSnapshot: PersistedOperonViewerState | null = null;

  // Network cancellation.
  private abortController = new AbortController();
  private busy = false;

  // DOM refs (populated in onOpen).
  private accessionInputEl: HTMLInputElement | null = null;
  private positionInputEl: HTMLInputElement | null = null;
  private windowInputEl: HTMLInputElement | null = null;
  private windowReadoutEl: HTMLElement | null = null;
  private fetchBtn: HTMLButtonElement | null = null;
  private resetBtn: HTMLButtonElement | null = null;
  private statusEl: HTMLElement | null = null;
  private bannerEl: HTMLElement | null = null;
  private hintRowEl: HTMLElement | null = null;
  private stripWrapEl: HTMLElement | null = null;
  private hoverCardEl: HTMLDivElement | null = null;
  private hoverMoveRafId: number | null = null;
  private pendingHoverPoint: { clientX: number; clientY: number } | null = null;

  private currentContext: OperonContext | null = null;

  // Hub-embed mode (see ConstructDepsModal).
  private readonly hubEmbed: boolean;
  private hubHost: HTMLElement | null = null;
  private hubMounted = false;

  constructor(
    app: App,
    opts: OpenOperonModalOptions,
    plugin: OperonModalPlugin | null = null,
    options: { hubEmbed?: boolean; hubContainer?: HTMLElement } = {},
  ) {
    super(app, { title: "Operon / gene neighborhood" });
    this.plugin = plugin;
    this.seedAccession = opts.accession?.trim() || undefined;
    this.seedPosition = opts.position && opts.position > 0 ? Math.trunc(opts.position) : undefined;
    this.seedWindow = opts.windowSize && opts.windowSize > 0 ? Math.trunc(opts.windowSize) : undefined;
    this.restoredSnapshot = this.loadSavedSnapshot();
    // Capture hub-embed options.
    this.hubEmbed = options.hubEmbed === true;
    this.hubHost = options.hubContainer ?? null;
  }

  private loadSavedSnapshot(): PersistedOperonViewerState | null {
    const saved = this.plugin?.settings?.operonViewerState;
    if (!saved || saved.version !== 1) return null;
    if (typeof saved.accession !== "string" || saved.accession.length === 0) return null;
    if (typeof saved.position !== "number" || !Number.isFinite(saved.position) || saved.position <= 0) {
      return null;
    }
    if (typeof saved.windowSize !== "number" || !Number.isFinite(saved.windowSize) || saved.windowSize <= 0) {
      return null;
    }
    return saved;
  }

  onOpen(): void {
    if (this.hubEmbed) {
      // Hub-driven mount; the hub calls `mountIntoHub`.
      return;
    }
    super.onOpen();
    // viz-with-canvas preset. The operon context viewer needs
    // room for the gene arrows + neighbor table; default modal cropped both.
    this.setVizCanvasSize();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-operon-modal");
    this.mountOperonTree(contentEl);
  }

  // Mount the operon viewer into a hub-supplied container.
  mountIntoHub(host: HTMLElement): void {
    if (this.hubMounted) return;
    this.hubHost = host;
    host.empty();
    host.addClass("molbio-operon-modal");
    host.addClass("molbio-visualize-hub-tab-operon");
    this.mountOperonTree(host);
    this.hubMounted = true;
  }

  // Shared mount routine; called from `onOpen` (standalone)
  // and `mountIntoHub` (embedded). Wires up styles, DOM, seed, focus, hotkey.
  private mountOperonTree(container: HTMLElement): void {
    this.renderHeader(container);
    this.renderBody(container);
    this.applySeed();

    // Land focus on the accession input so users can start typing without
    // grabbing the mouse.
    if (!this.hubEmbed) {
      setTimeout(() => {
        if (this.accessionInputEl?.isConnected) this.accessionInputEl.focus();
      }, 0);
    }

    // Mod+Enter triggers Fetch from anywhere, so keyboard
    // users editing accession/position need not tab to the button.
    this.scope.register(["Mod"], "Enter", () => {
      this.fetchBtn?.click();
    });
  }

  onClose(): void {
    if (this.hubEmbed) {
      // Hub-driven lifecycle. Teardown is via `destroyEmbed`.
      return;
    }
    super.onClose();
    void this.persistToSettings();
    this.abortController.abort();
    this.cancelHoverMove();
    this.contentEl.empty();
    this.accessionInputEl = null;
    this.positionInputEl = null;
    this.windowInputEl = null;
    this.windowReadoutEl = null;
    this.fetchBtn = null;
    this.resetBtn = null;
    this.statusEl = null;
    this.bannerEl = null;
    this.hintRowEl = null;
    this.stripWrapEl = null;
    this.hoverCardEl = null;
    this.currentContext = null;
  }

  /**
   * Build an Excalidraw-ready snapshot of the current
   * gene neighborhood. Each OperonGene becomes a node placed along a
   * horizontal track scaled to the visible window, with forward-strand
   * genes on a top lane (y=0) and reverse-strand on a bottom lane
   * (y=YSTEP). Edges connect strand-consecutive genes so the scene
   * reads as a real operon strip. Returns null when no NCBI fetch has
   * completed yet.
   */
  getHubExcalidrawScene(): {
    title: string;
    nodes: ReadonlyArray<{ id: string; label: string; kind?: string; x?: number; y?: number }>;
    edges: ReadonlyArray<{ source: string; target: string; label?: string; weight?: number }>;
    sourceNotePath?: string;
  } | null {
    const ctx = this.currentContext;
    if (!ctx || ctx.genes.length === 0) return null;
    const span = Math.max(1, ctx.seqStop - ctx.seqStart);
    const XSPAN = 1600;
    const YTOP = 0;
    const YBOTTOM = 200;
    const nodes = ctx.genes.map((g, idx) => {
      const cx = Math.round(((((g.start + g.end) / 2) - ctx.seqStart) / span) * XSPAN);
      const id = g.locusTag || g.name || `gene-${idx}`;
      const label = g.name
        ? `${g.name}${g.locusTag ? ` (${g.locusTag})` : ""}`
        : (g.locusTag || g.product || g.featureType || "feature");
      return {
        id,
        label,
        kind: g.featureType,
        x: cx,
        y: g.strand === -1 ? YBOTTOM : YTOP,
      };
    });
    // Edges connect strand-consecutive features in coordinate order so the
    // exported scene reads as an operon strip rather than scattered nodes.
    const edges: { source: string; target: string; label?: string }[] = [];
    const ordered = [...ctx.genes]
      .map((g, idx) => ({ g, id: g.locusTag || g.name || `gene-${idx}` }))
      .sort((a, b) => a.g.start - b.g.start);
    for (let i = 1; i < ordered.length; i++) {
      const prev = ordered[i - 1];
      const cur = ordered[i];
      if (prev.g.strand !== cur.g.strand) continue;
      edges.push({ source: prev.id, target: cur.id });
    }
    const title = `Operon neighborhood - ${ctx.accession} ${ctx.seqStart}-${ctx.seqStop}`;
    return { title, nodes, edges };
  }

  // Mirrors `onClose` teardown for hub-driven tab swaps.
  // Idempotent. Aborts in-flight fetch FIRST so a still-resolving request
  // cannot paint into a torn-down container.
  destroyEmbed(): void {
    if (!this.hubMounted) return;
    this.abortController.abort();
    this.cancelHoverMove();
    void this.persistToSettings();
    this.accessionInputEl = null;
    this.positionInputEl = null;
    this.windowInputEl = null;
    this.windowReadoutEl = null;
    this.fetchBtn = null;
    this.resetBtn = null;
    this.statusEl = null;
    this.bannerEl = null;
    this.hintRowEl = null;
    this.stripWrapEl = null;
    this.hoverCardEl = null;
    this.currentContext = null;
    if (this.hubHost) {
      this.hubHost.removeClass("molbio-operon-modal");
      this.hubHost.removeClass("molbio-visualize-hub-tab-operon");
      this.hubHost.empty();
    }
    this.hubHost = null;
    this.hubMounted = false;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Persistence
  // ──────────────────────────────────────────────────────────────────────

  private async persistToSettings(): Promise<void> {
    const plugin = this.plugin;
    if (!plugin || typeof plugin.saveSettings !== "function") return;
    try {
      const accession = this.accessionInputEl?.value.trim() ?? "";
      if (!accession) return;
      const position = parsePositionInput(this.positionInputEl?.value ?? "");
      if (!Number.isFinite(position) || position <= 0) return;
      const windowSize = Math.trunc(parseFloat(this.windowInputEl?.value ?? ""));
      const safeWindow = Math.max(
        MIN_WINDOW,
        Math.min(MAX_WINDOW, Number.isFinite(windowSize) ? windowSize : DEFAULT_WINDOW),
      );
      plugin.settings.operonViewerState = {
        accession,
        position,
        windowSize: safeWindow,
        contextCacheKey: computeOperonCacheKey(accession, position, safeWindow),
        version: 1,
        savedAt: Date.now(),
      };
      await plugin.saveSettings();
    } catch (err) {
      console.warn("[molbio] failed to persist operon viewer state:", err);
    }
  }

  private resetState(): void {
    this.restoredSnapshot = null;
    if (this.accessionInputEl) this.accessionInputEl.value = "";
    if (this.positionInputEl) this.positionInputEl.value = "";
    if (this.windowInputEl) this.windowInputEl.value = String(DEFAULT_WINDOW);
    this.refreshWindowReadout();
    if (this.plugin?.settings && this.plugin.settings.operonViewerState !== undefined) {
      this.plugin.settings.operonViewerState = undefined;
      void (async () => {
        try {
          await this.plugin?.saveSettings();
        } catch (err) {
          console.warn("[molbio] failed to clear operon viewer state:", err);
        }
      })();
    }
    this.currentContext = null;
    this.renderEmptyState();
    this.refreshHintRow("default");
    notify.ok("Operon viewer reset.");
  }

  // ──────────────────────────────────────────────────────────────────────
  // DOM construction
  // ──────────────────────────────────────────────────────────────────────

  private renderHeader(parent: HTMLElement): void {
    const header = parent.createDiv({ cls: "molbio-operon-header" });

    const intro = header.createEl("p", { cls: "molbio-operon-intro" });
    intro.setText(
      "Show the gene neighborhood at a chromosomal position — enter an NCBI " +
        "accession (e.g. NC_000913.3), a coordinate, and a window.",
    );

    const form = header.createDiv({ cls: "molbio-operon-form" });

    // Accession field
    const accField = form.createDiv({ cls: "molbio-operon-field" });
    accField.createEl("label", {
      text: "Accession",
      cls: "molbio-operon-field-label",
      attr: { for: "molbio-operon-accession" },
    });
    this.accessionInputEl = accField.createEl("input", {
      cls: "molbio-operon-input",
      attr: {
        id: "molbio-operon-accession",
        type: "text",
        spellcheck: "false",
        autocomplete: "off",
        autocorrect: "off",
        autocapitalize: "off",
        placeholder: "NC_000913.3",
      },
    }) as HTMLInputElement;

    // Center position field
    const posField = form.createDiv({ cls: "molbio-operon-field" });
    posField.createEl("label", {
      text: "Center position (bp)",
      cls: "molbio-operon-field-label",
      attr: { for: "molbio-operon-position" },
    });
    // Use a text input so users can type unit suffixes ("1.2 Mb", "4.6M",
    // "12.5 kb"). Validation lives in parsePositionInput; numeric-only values
    // (e.g. 4_000_000 / 4000000) still work.
    this.positionInputEl = posField.createEl("input", {
      cls: "molbio-operon-input",
      attr: {
        id: "molbio-operon-position",
        type: "text",
        spellcheck: "false",
        autocomplete: "off",
        autocorrect: "off",
        autocapitalize: "off",
        inputmode: "numeric",
        placeholder: "1234567 or 1.2 Mb",
        "aria-description": "Genomic coordinate. Accepts plain bp, k/kb, or M/Mb shorthand.",
        "data-full-text": "Genomic coordinate. Accepts plain bp, k/kb, or M/Mb shorthand.",
      },
    }) as HTMLInputElement;

    // Window slider
    const winField = form.createDiv({ cls: "molbio-operon-field molbio-operon-field-wide" });
    const winLabelRow = winField.createDiv({ cls: "molbio-operon-window-row" });
    winLabelRow.createEl("label", {
      text: "Window",
      cls: "molbio-operon-field-label",
      attr: { for: "molbio-operon-window" },
    });
    this.windowReadoutEl = winLabelRow.createSpan({
      cls: "molbio-operon-window-readout",
      text: `${formatRulerLabel(this.seedWindow ?? DEFAULT_WINDOW)}`,
    });
    this.windowInputEl = winField.createEl("input", {
      cls: "molbio-operon-window-slider",
      attr: {
        id: "molbio-operon-window",
        type: "range",
        min: String(MIN_WINDOW),
        max: String(MAX_WINDOW),
        step: "500",
        value: String(this.seedWindow ?? DEFAULT_WINDOW),
        // a11y for the operon window-size slider. aria-label gives
        // the slider a name even when the visible <label> is detached;
        // aria-valuetext is kept in sync by refreshWindowReadout below so SR
        // announces "8 kb" rather than "8000".
        "aria-label": "Operon window size (base pairs)",
        "aria-description": "Operon window size — how many bp around the seed gene to fetch",
        "data-full-text": "Operon window size — how many bp around the seed gene to fetch",
        "aria-valuetext": formatRulerLabel(this.seedWindow ?? DEFAULT_WINDOW),
      },
    }) as HTMLInputElement;
    this.windowInputEl.addEventListener("input", () => this.refreshWindowReadout());

    // Fetch CTA
    const ctaWrap = form.createDiv({ cls: "molbio-operon-cta-wrap" });
    this.fetchBtn = createActionButton(ctaWrap, {
      text: "Fetch",
      cta: true,
      cls: "molbio-operon-fetch-btn",
      onClick: () => void this.handleFetch(),
    });

    // Reset chip. Hidden when persistence isn't wired.
    if (this.plugin) {
      const resetBtn = ctaWrap.createEl("button", {
        cls: "molbio-operon-reset-btn",
        attr: {
          type: "button",
          "aria-label": "Reset operon viewer",
          "aria-description": "Discard saved accession / position / window.",
          "data-full-text": "Discard saved accession / position / window.",
        },
      });
      const icon = resetBtn.createSpan({ cls: "molbio-operon-reset-icon" });
      setIcon(icon, "rotate-ccw");
      resetBtn.createSpan({ text: "Reset" });
      resetBtn.addEventListener("click", () => this.resetState());
      this.resetBtn = resetBtn;
    }

    const hintRow = header.createDiv({ cls: "molbio-operon-hint-row" });
    this.hintRowEl = hintRow;

    const statusEl = header.createDiv({ cls: "molbio-operon-status" });
    statusEl.setAttribute("role", "status");
    statusEl.setAttribute("aria-live", "polite");
    this.statusEl = statusEl;
  }

  private renderBody(parent: HTMLElement): void {
    const banner = parent.createDiv({ cls: "molbio-operon-banner" });
    banner.hide();
    this.bannerEl = banner;

    const wrap = parent.createDiv({ cls: "molbio-operon-strip-wrap" });
    this.stripWrapEl = wrap;
    this.renderEmptyState();
    // ensureHoverCard appends the hover card after each wipe.
    this.ensureHoverCard();
  }

  /**
   * Idempotently (re-)create the hover card inside the strip wrap. Called
   * after every `stripWrapEl.empty()` so the card survives a fresh fetch.
   * The card lives inside the (position: relative) strip wrap so its
   * absolute coordinates are local (a `position: fixed` card would
   * mis-translate viewport mouse coords whenever the modal isn't at
   * (0, 0)). Cf. notebook-graph-modal.ts hover-layer pattern.
   */
  private ensureHoverCard(): void {
    if (!this.stripWrapEl) return;
    const hoverCard = this.stripWrapEl.createDiv({
      cls: "molbio-operon-hover-card",
      attr: { role: "tooltip", "aria-hidden": "true" },
    });
    this.hoverCardEl = hoverCard;
  }

  private renderEmptyState(): void {
    if (!this.stripWrapEl) return;
    this.stripWrapEl.empty();
    const empty = this.stripWrapEl.createDiv({ cls: "molbio-modal-empty-state molbio-operon-empty" });
    // Canonical icon-well — matches notebook-graph-modal / taxonomy empty state
    // so the operon modal reads as part of the same family.
    const icon = empty.createDiv({ cls: "molbio-library-empty-icon" });
    setIcon(icon, "dna");
    empty.createEl("p", {
      text: "Enter an accession and a coordinate above.",
      cls: "molbio-modal-empty-state-title",
    });
    empty.createEl("p", {
      text:
        "Fetch will retrieve the feature table from NCBI E-utilities and " +
        "render the surrounding genes as arrows. An internet connection is required.",
      cls: "molbio-modal-empty-state-desc",
    });
    // Concrete example users can paste verbatim — fastest path to a successful
    // first fetch. Click fills the form (no autosubmit so the user can preview).
    const example = empty.createDiv({ cls: "molbio-operon-empty-example" });
    example.createSpan({
      text: "Try: ",
      cls: "molbio-operon-empty-example-prefix",
    });
    const exampleBtn = example.createEl("button", {
      cls: "molbio-operon-empty-example-btn",
      attr: {
        type: "button",
        "aria-description": "Pre-fill the form with a known-good E. coli example",
        "data-full-text": "Pre-fill the form with a known-good E. coli example",
      },
    });
    exampleBtn.createSpan({
      text: "NC_000913.3",
      cls: "molbio-operon-empty-example-acc",
    });
    exampleBtn.createSpan({
      text: " at ",
      cls: "molbio-operon-empty-example-sep",
    });
    exampleBtn.createSpan({
      text: "4.0 Mb",
      cls: "molbio-operon-empty-example-pos",
    });
    exampleBtn.addEventListener("click", () => {
      if (this.accessionInputEl) this.accessionInputEl.value = "NC_000913.3";
      if (this.positionInputEl) this.positionInputEl.value = "4000000";
      // Don't autosubmit — let users review and click Fetch. Calmer flow.
      this.accessionInputEl?.focus();
    });
    this.ensureHoverCard();
  }

  private refreshWindowReadout(): void {
    if (!this.windowInputEl || !this.windowReadoutEl) return;
    const v = Number(this.windowInputEl.value);
    const text = formatRulerLabel(Number.isFinite(v) ? v : DEFAULT_WINDOW);
    this.windowReadoutEl.setText(text);
    // keep aria-valuetext in sync with the visible readout so SR
    // users announce the human-friendly "8 kb" form instead of "8000".
    this.windowInputEl.setAttribute("aria-valuetext", text);
  }

  // ──────────────────────────────────────────────────────────────────────
  // Auto-populate
  // ──────────────────────────────────────────────────────────────────────

  private applySeed(): void {
    let accession = this.seedAccession;
    let position = this.seedPosition;
    let windowSize = this.seedWindow;
    let source: "caller" | "frontmatter" | "restored" | "default" = "default";

    if (accession || position) {
      source = "caller";
    } else {
      const fm = readFrontmatterSeed(this.app);
      if (fm) {
        if (fm.accession) accession = fm.accession;
        if (fm.position) position = fm.position;
        source = "frontmatter";
      } else if (this.restoredSnapshot) {
        // Last-session fallback: re-target the same neighborhood so
        // reopen lands the user where they left off.
        accession = this.restoredSnapshot.accession;
        position = this.restoredSnapshot.position;
        windowSize = this.restoredSnapshot.windowSize;
        source = "restored";
      }
    }

    if (this.accessionInputEl && accession) {
      this.accessionInputEl.value = accession;
    }
    if (this.positionInputEl && position) {
      this.positionInputEl.value = String(position);
    }
    if (this.windowInputEl && windowSize) {
      this.windowInputEl.value = String(windowSize);
      this.refreshWindowReadout();
    }

    this.refreshHintRow(source);
  }

  private refreshHintRow(source: "caller" | "frontmatter" | "restored" | "default"): void {
    const row = this.hintRowEl;
    if (!row) return;
    row.empty();
    if (source === "frontmatter") {
      row.createSpan({
        cls: "molbio-operon-hint-source",
        text: "Pre-filled from active note frontmatter (accession / position).",
      });
    } else if (source === "caller") {
      row.createSpan({
        cls: "molbio-operon-hint-source",
        text: "Pre-filled from the calling command.",
      });
    } else if (source === "restored") {
      row.createSpan({
        cls: "molbio-operon-hint-source",
        text: "Restored last-session accession + position. Fetch to refresh.",
      });
    } else {
      row.createSpan({
        cls: "molbio-operon-hint-source",
        text:
          "No accession / position in this note's frontmatter. Try " +
          "NC_000913.3 (E. coli K-12) at position 4_000_000 to start.",
      });
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Fetch pipeline
  // ──────────────────────────────────────────────────────────────────────

  private async handleFetch(): Promise<void> {
    if (this.busy) return;
    if (!this.accessionInputEl || !this.positionInputEl || !this.windowInputEl || !this.statusEl) return;

    const accession = this.accessionInputEl.value.trim();
    if (!accession) {
      setInlineStatus(this.statusEl, "Enter an NCBI accession to fetch.", { error: true });
      this.accessionInputEl.focus();
      return;
    }
    const position = parsePositionInput(this.positionInputEl.value);
    if (!Number.isFinite(position) || position <= 0) {
      setInlineStatus(
        this.statusEl,
        'Enter a positive coordinate — plain bp ("1234567"), or shorthand ("1.2 Mb").',
        { error: true },
      );
      this.positionInputEl.focus();
      return;
    }
    // Reflect the canonical bp form so users see what we'll fetch.
    if (this.positionInputEl.value.trim() !== String(position)) {
      this.positionInputEl.value = String(position);
    }
    const windowSize = Math.trunc(parseFloat(this.windowInputEl.value));
    const safeWindow = Math.max(
      MIN_WINDOW,
      Math.min(MAX_WINDOW, Number.isFinite(windowSize) ? windowSize : DEFAULT_WINDOW),
    );

    const half = Math.max(1, Math.floor(safeWindow / 2));
    const seqStart = Math.max(1, position - half);
    const seqStop = position + half;

    // Cancel any prior in-flight fetch before starting a new one.
    this.abortController.abort();
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    this.busy = true;
    if (this.fetchBtn) this.fetchBtn.disabled = true;
    if (this.bannerEl) this.bannerEl.hide();
    if (this.stripWrapEl) this.stripWrapEl.empty();

    const loading = showLoadingOverlay(this.stripWrapEl ?? this.hubHost ?? this.contentEl, {
      text: `Fetching ${accession} (${formatRulerLabel(safeWindow)} window)…`,
    });
    setInlineStatus(this.statusEl, `Requesting ${accession} ${seqStart}..${seqStop}…`);

    const transport = obsidianOperonTransport();
    try {
      const ctx = await fetchOperonContext(
        { accession, seqStart, seqStop },
        transport,
        signal,
      );
      // Brief stage update before paint — gives a visible signal that the
      // network round-trip succeeded and we are now drawing the strip.
      loading.update("Rendering gene neighborhood…");

      // Merge in curated regulatory features (promoter/terminator/operator/RBS)
      // for accessions covered by the bundled starter set. NCBI's RefSeq
      // feature-table omits these types for prokaryotes; the curated set lets
      // the SBOL Visual 3.0 glyphs fire on real coordinates. Filtered to the
      // requested window inside loadRegulatoryFeatures.
      try {
        const regulatory = await loadRegulatoryFeatures(
          this.app,
          accession,
          ctx.seqStart,
          ctx.seqStop,
        );
        if (regulatory.length > 0) {
          ctx.genes = [...ctx.genes, ...regulatory].sort((a, b) => {
            if (a.start !== b.start) return a.start - b.start;
            return a.end - b.end;
          });
        }
      } catch (regErr) {
        // Non-fatal: log + continue with NCBI features only. The user still
        // sees gene arrows even if the regulatory bundle is missing.
        console.warn(
          "[molbio] regulatory: starter dataset unavailable —",
          regErr instanceof Error ? regErr.message : String(regErr),
        );
      }

      loading.hide();
      if (signal.aborted) return;
      this.currentContext = ctx;
      this.renderStrip(ctx, position);
      this.renderBanner(ctx.warnings);

      const featureNoun = ctx.genes.length === 1 ? "feature" : "features";
      setInlineStatus(
        this.statusEl,
        `Loaded ${ctx.genes.length} ${featureNoun} from ${accession} (${formatRulerLabel(safeWindow)} window).`,
      );
      // Persist on successful fetch so the next session re-targets the same
      // neighborhood — calmer than re-typing the accession every time.
      void this.persistToSettings();
    } catch (err) {
      loading.hide();
      if (signal.aborted) return;
      const message = err instanceof Error ? err.message : String(err);
      this.renderEmptyState();
      setInlineStatus(this.statusEl, `Fetch failed: ${message}`, { error: true });
      // Inline status above already conveys the error; suppress the toast so
      // the same message doesn't double-render with z-stack overlap.
    } finally {
      this.busy = false;
      if (this.fetchBtn) this.fetchBtn.disabled = false;
    }
  }

  private renderBanner(warnings: string[]): void {
    const banner = this.bannerEl;
    if (!banner) return;
    banner.empty();
    if (!warnings || warnings.length === 0) {
      banner.hide();
      return;
    }
    banner.style.removeProperty("display");
    banner.setAttribute("role", "status");
    const list = banner.createEl("ul", { cls: "molbio-operon-banner-list" });
    for (const w of warnings.slice(0, 6)) {
      list.createEl("li", { text: w });
    }
    if (warnings.length > 6) {
      list.createEl("li", { text: `…and ${warnings.length - 6} more.` });
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // SVG render
  // ──────────────────────────────────────────────────────────────────────

  private renderStrip(ctx: OperonContext, centerBp: number): void {
    if (!this.stripWrapEl) return;
    this.stripWrapEl.empty();

    const lo = ctx.seqStart;
    const hi = ctx.seqStop;
    const width = STRIP_WIDTH;
    const plotWidth = width - STRIP_LEFT_PAD - STRIP_RIGHT_PAD;
    const height = STRIP_HEIGHT;

    if (ctx.genes.length === 0) {
      const empty = this.stripWrapEl.createDiv({ cls: "molbio-modal-empty-state molbio-operon-empty" });
      const icon = empty.createDiv({ cls: "molbio-library-empty-icon" });
      setIcon(icon, "dna");
      empty.createEl("p", {
        text: "No annotated features in this window.",
        cls: "molbio-modal-empty-state-title",
      });
      empty.createEl("p", {
        text:
          `NCBI returned no genes between ${lo.toLocaleString()} ` +
          `and ${hi.toLocaleString()} bp on ${ctx.accession}.`,
        cls: "molbio-modal-empty-state-desc",
      });
      // One-click broaden — saves the user a manual edit + Enter cycle. The new
      // window is the smaller of (5× current,
      // MAX_WINDOW). If we're already at MAX_WINDOW, the button is omitted.
      const currentWindow = (hi - lo + 1);
      if (currentWindow < MAX_WINDOW) {
        const widened = Math.min(MAX_WINDOW, currentWindow * 5);
        const actions = empty.createDiv({ cls: "molbio-modal-empty-state-actions" });
        const widenBtn = actions.createEl("button", {
          text: `Widen window to ${formatRulerLabel(widened)}`,
          cls: "mod-cta",
        });
        widenBtn.addEventListener("click", () => {
          if (this.windowInputEl) this.windowInputEl.value = String(widened);
          this.refreshWindowReadout();
          this.fetchBtn?.click();
        });
      }
      this.ensureHoverCard();
      return;
    }

    const svg = svgEl("svg", {
      class: "molbio-operon-svg",
      viewBox: `0 0 ${width} ${height}`,
      preserveAspectRatio: "xMidYMid meet",
      xmlns: SVG_NS,
      role: "img",
      "aria-label": `Gene neighborhood of ${ctx.accession} from ${lo} to ${hi} bp`,
      "aria-description": `Gene neighborhood of ${ctx.accession}: ${lo}..${hi}`,
      "data-full-text": `Gene neighborhood of ${ctx.accession}: ${lo}..${hi}`,
    }) as SVGSVGElement;

    // ── Lane backplate ──────────────────────────────────────────────────
    const fwdLaneTop = STRIP_LANE_TOP;
    const fwdLaneBottom = fwdLaneTop + STRIP_LANE_HEIGHT;
    const revLaneTop = fwdLaneBottom + 4;
    const revLaneBottom = revLaneTop + STRIP_LANE_HEIGHT;

    const backplate = svgEl("g", { class: "molbio-operon-backplate" });
    const fwdRect = svgEl("rect", {
      x: STRIP_LEFT_PAD.toFixed(2),
      y: fwdLaneTop.toFixed(2),
      width: plotWidth.toFixed(2),
      height: STRIP_LANE_HEIGHT.toFixed(2),
      class: "molbio-operon-lane-rect molbio-operon-lane-rect-fwd",
    });
    backplate.appendChild(fwdRect);
    const revRect = svgEl("rect", {
      x: STRIP_LEFT_PAD.toFixed(2),
      y: revLaneTop.toFixed(2),
      width: plotWidth.toFixed(2),
      height: STRIP_LANE_HEIGHT.toFixed(2),
      class: "molbio-operon-lane-rect molbio-operon-lane-rect-rev",
    });
    backplate.appendChild(revRect);

    // Strand labels at the left margin of each lane so users don't have to
    // infer strand from arrow direction.
    const fwdLabel = svgEl("text", {
      x: (STRIP_LEFT_PAD - 6).toFixed(2),
      y: (fwdLaneTop + STRIP_LANE_HEIGHT / 2 + 3).toFixed(2),
      class: "molbio-operon-strand-label",
      "text-anchor": "end",
    });
    fwdLabel.textContent = "+";
    backplate.appendChild(fwdLabel);
    const revLabel = svgEl("text", {
      x: (STRIP_LEFT_PAD - 6).toFixed(2),
      y: (revLaneTop + STRIP_LANE_HEIGHT / 2 + 3).toFixed(2),
      class: "molbio-operon-strand-label",
      "text-anchor": "end",
    });
    revLabel.textContent = "−";
    backplate.appendChild(revLabel);

    svg.appendChild(backplate);

    // ── Center marker ──────────────────────────────────────────────────
    if (centerBp >= lo && centerBp <= hi) {
      const cx = bpToX(centerBp, lo, hi, plotWidth);
      const center = svgEl("g", { class: "molbio-operon-center" });
      const line = svgEl("line", {
        x1: cx.toFixed(2),
        x2: cx.toFixed(2),
        y1: (fwdLaneTop - 14).toFixed(2),
        y2: (revLaneBottom + 4).toFixed(2),
        class: "molbio-operon-center-line",
      });
      center.appendChild(line);
      // Small flag head: a triangle pennant pointing left into the position
      // line. Reads as "you asked about THIS coordinate" without dominating
      // the strip.
      const flagY = fwdLaneTop - 14;
      const flag = svgEl("path", {
        d: [
          `M ${cx.toFixed(2)} ${(flagY).toFixed(2)}`,
          `L ${(cx + 8).toFixed(2)} ${(flagY - 4).toFixed(2)}`,
          `L ${(cx + 8).toFixed(2)} ${(flagY + 4).toFixed(2)}`,
          `Z`,
        ].join(" "),
        class: "molbio-operon-center-flag",
      });
      center.appendChild(flag);
      const label = svgEl("text", {
        x: cx.toFixed(2),
        y: (fwdLaneTop - 20).toFixed(2),
        class: "molbio-operon-center-label",
        "text-anchor": "middle",
      });
      label.textContent = formatRulerLabel(centerBp);
      center.appendChild(label);
      // Keep the exact coordinate available to assistive and inspection
      // tooling without invoking native SVG hover chrome.
      const centerDescription = `Requested center: ${centerBp.toLocaleString()} bp`;
      center.setAttribute("aria-description", centerDescription);
      center.setAttribute("data-full-text", centerDescription);
      svg.appendChild(center);
    }

    // ── Genes ──────────────────────────────────────────────────────────
    // Track the right edge of the most recent label per (strand, row).
    // Dense regulatory clusters (lac TSS has 4-5 features within ~30 bp)
    // need more than two rows or labels superimpose. We allow up to four
    // rows and skip labels that still don't fit — the glyph itself stays
    // visible and the hover card surfaces the name on demand.
    const MAX_LABEL_ROWS = 4;
    const fwdLastEdgeRow: number[] = new Array(MAX_LABEL_ROWS).fill(-Infinity);
    const revLastEdgeRow: number[] = new Array(MAX_LABEL_ROWS).fill(-Infinity);
    const LABEL_PX_PER_CHAR = 6.5; // approx px per char for sizing labels
    const LABEL_MIN_GAP = 4;

    const geneLayer = svgEl("g", { class: "molbio-operon-genes" });
    for (const gene of ctx.genes) {
      const x0 = bpToX(Math.max(gene.start, lo), lo, hi, plotWidth);
      const x1 = bpToX(Math.min(gene.end, hi), lo, hi, plotWidth);
      const onForward = gene.strand === 1;
      const laneTop = onForward ? fwdLaneTop : revLaneTop;
      const laneBottom = onForward ? fwdLaneBottom : revLaneBottom;
      const ftLower = (gene.featureType ?? "").toLowerCase();
      const isCds = ftLower === "cds";
      const isPromoter = ftLower === "promoter";
      const isTerminator = ftLower === "terminator";
      // SBOL Visual 3.0 distinguishes operator/protein-binding (open cup)
      // from generic misc_feature (lozenge fallback in this dispatch).
      const isRegulatory =
        ftLower === "regulatory" ||
        ftLower === "protein_bind" ||
        ftLower === "misc_feature";
      const isRbs = ftLower === "rbs" || ftLower === "ribosome_binding_site";
      // All SBOL stroke-only glyphs (promoter/terminator/regulatory/RBS) are
      // rendered as open paths — flag for CSS `fill: none`.
      const isOpenGlyph = isPromoter || isTerminator || isRegulatory || isRbs;

      const glyphClass = isPromoter
        ? "molbio-operon-glyph-promoter"
        : isTerminator
          ? "molbio-operon-glyph-terminator"
          : isRegulatory
            ? "molbio-operon-glyph-regulatory"
            : isRbs
              ? "molbio-operon-glyph-rbs"
              : "";

      const group = svgEl("g", {
        class:
          `molbio-operon-gene` +
          ` molbio-operon-gene-${onForward ? "fwd" : "rev"}` +
          (isCds ? " is-cds" : " is-noncds") +
          (isOpenGlyph ? " is-open-glyph" : "") +
          (glyphClass ? ` ${glyphClass}` : "") +
          (gene.featureType ? ` molbio-operon-gene-${ftLower}` : ""),
        tabindex: "0",
        role: "button",
        "aria-label": this.geneAriaLabel(gene),
      });
      // Dispatch on featureType per SBOL Visual 3.0: bent-arrow for
      // promoter, single-bar T for terminator, open cup for regulatory /
      // protein_bind / misc_feature, half-ellipse dome for RBS, classic
      // arrow for CDS / gene / RNA / everything else.
      const pathD = isPromoter
        ? buildPromoterPath(x0, x1, laneTop, laneBottom, gene.strand)
        : isTerminator
          ? buildTerminatorPath(x0, x1, laneTop, laneBottom, gene.strand)
          : isRegulatory
            ? buildRegulatoryPath(x0, x1, laneTop, laneBottom, gene.strand)
            : isRbs
              ? buildRbsPath(x0, x1, laneTop, laneBottom, gene.strand)
              : buildArrowPath(x0, x1, laneTop, laneBottom, gene.strand);
      const arrow = svgEl("path", {
        d: pathD,
        class: "molbio-operon-gene-shape",
      });
      group.appendChild(arrow);

      // Name label above (forward) or below (reverse) the lane. When labels
      // would overlap, drop non-CDS to a second row so CDS naming stays
      // crisp even in dense neighborhoods.
      const labelText = gene.name ?? gene.locusTag ?? gene.featureType ?? "";
      if (labelText) {
        const labelX = (x0 + x1) / 2;
        const approxHalfWidth = (labelText.length * LABEL_PX_PER_CHAR) / 2;
        const labelLeftEdge = labelX - approxHalfWidth;
        const labelRightEdge = labelX + approxHalfWidth + LABEL_MIN_GAP;
        const lastEdges = onForward ? fwdLastEdgeRow : revLastEdgeRow;
        // CDS labels prefer row 0 (closest to the lane) so the most
        // semantically important features stay visually anchored. Non-CDS
        // labels start at row 1 so they don't crowd the CDS row, then
        // walk up the stack looking for the first empty slot. If nothing
        // fits, the label is dropped — the glyph + hover card still
        // surface the name on demand.
        let row = -1;
        const startRow = isCds ? 0 : 1;
        for (let r = startRow; r < MAX_LABEL_ROWS; r++) {
          if (labelLeftEdge >= lastEdges[r]) {
            row = r;
            break;
          }
        }
        // Non-CDS fallback: if rows 1..3 are full but row 0 is free,
        // accept row 0 rather than dropping a feature entirely.
        if (row < 0 && !isCds && labelLeftEdge >= lastEdges[0]) row = 0;

        if (row >= 0) {
          lastEdges[row] = labelRightEdge;
          // 13 px between stacked rows: labels are ~14 px tall (default
          // operon-label font-size), so 11 px stride from the original
          // code leaves rows touching by 3 px. 13 px gives a 1 px gap
          // that reads cleanly without ballooning the strip height.
          const rowOffset = row * 13;
          const labelY = onForward
            ? laneTop - 5 - rowOffset
            : laneBottom + STRIP_LABEL_GAP + rowOffset;
          const label = svgEl("text", {
            x: labelX.toFixed(2),
            y: labelY.toFixed(2),
            class:
              "molbio-operon-gene-label" +
              (isCds ? " is-cds" : " is-noncds") +
              (row > 0 ? " is-stacked" : ""),
            "text-anchor": "middle",
          });
          label.textContent = labelText;
          group.appendChild(label);
        }
        // else: label was crowded out; glyph remains, hover card carries
        // the name, and the dropped label warning is implicit (no UX
        // surprise — users learn to hover dense clusters).
      }

      group.addEventListener("pointerenter", (ev) => this.showHoverCard(gene, ev));
      group.addEventListener("pointermove", (ev) => this.scheduleHoverPosition(ev));
      group.addEventListener("pointerleave", () => this.hideHoverCard());
      group.addEventListener("focus", () => this.showHoverCard(gene, null));
      group.addEventListener("blur", () => this.hideHoverCard());
      group.addEventListener("click", () => this.openInBrowser(gene));
      group.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          this.openInBrowser(gene);
        }
      });

      geneLayer.appendChild(group);
    }
    svg.appendChild(geneLayer);

    // ── Ruler ──────────────────────────────────────────────────────────
    const ruler = svgEl("g", { class: "molbio-operon-ruler" });
    const rulerY = revLaneBottom + STRIP_RULER_OFFSET;
    const rulerLine = svgEl("line", {
      x1: STRIP_LEFT_PAD.toFixed(2),
      x2: (STRIP_LEFT_PAD + plotWidth).toFixed(2),
      y1: rulerY.toFixed(2),
      y2: rulerY.toFixed(2),
      class: "molbio-operon-ruler-line",
    });
    ruler.appendChild(rulerLine);
    const span = hi - lo;
    const step = pickRulerStep(span);
    // Major step roughly 5× the minor step so the eye picks out chunks at
    // a glance, regardless of whether step is 200 / 500 / 1k / 5k. We keep
    // labels on every minor tick when the span is short, but switch to
    // labelling only majors when the strip would otherwise be cluttered.
    const majorStep = step * 5;
    const labelOnlyMajors = span / step > 16;
    const firstTick = Math.ceil(lo / step) * step;
    for (let bp = firstTick; bp <= hi; bp += step) {
      if (bp < lo) continue;
      const x = bpToX(bp, lo, hi, plotWidth);
      const isMajor = bp % majorStep === 0;
      const tick = svgEl("line", {
        x1: x.toFixed(2),
        x2: x.toFixed(2),
        y1: rulerY.toFixed(2),
        y2: (rulerY + (isMajor ? 7 : 4)).toFixed(2),
        class:
          "molbio-operon-ruler-tick" +
          (isMajor ? " is-major" : ""),
      });
      ruler.appendChild(tick);
      // Suppress minor labels when the strip is dense; majors always render.
      if (!isMajor && labelOnlyMajors) continue;
      const tickLabel = svgEl("text", {
        x: x.toFixed(2),
        y: (rulerY + (isMajor ? 18 : 14)).toFixed(2),
        class:
          "molbio-operon-ruler-label" +
          (isMajor ? " is-major" : ""),
        "text-anchor": "middle",
      });
      tickLabel.textContent = formatRulerLabel(bp);
      ruler.appendChild(tickLabel);
    }
    svg.appendChild(ruler);

    this.stripWrapEl.appendChild(svg);
    this.ensureHoverCard();
  }

  private geneAriaLabel(gene: OperonGene): string {
    const name = gene.name ?? gene.locusTag ?? gene.featureType ?? "feature";
    const strand = gene.strand === 1 ? "forward strand" : "reverse strand";
    return `${name} ${gene.start} to ${gene.end} on ${strand}`;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Hover card
  // ──────────────────────────────────────────────────────────────────────

  private showHoverCard(gene: OperonGene, ev: MouseEvent | null): void {
    const card = this.hoverCardEl;
    if (!card) return;
    card.empty();
    const title = gene.name ?? gene.locusTag ?? gene.featureType ?? "feature";
    card.createEl("strong", {
      text: title,
      cls: "molbio-operon-hover-title",
    });
    const meta = card.createDiv({ cls: "molbio-operon-hover-meta" });
    if (gene.locusTag && gene.locusTag !== title) {
      meta.createSpan({ text: gene.locusTag, cls: "molbio-operon-hover-locus" });
      meta.createSpan({ text: " • ", cls: "molbio-operon-hover-sep" });
    }
    if (gene.featureType) {
      meta.createSpan({ text: gene.featureType, cls: "molbio-operon-hover-type" });
      meta.createSpan({ text: " • ", cls: "molbio-operon-hover-sep" });
    }
    meta.createSpan({
      text: gene.strand === 1 ? "forward (+)" : "reverse (−)",
      cls: "molbio-operon-hover-strand",
    });
    const length = gene.end - gene.start + 1;
    card.createDiv({
      text: `${gene.start.toLocaleString()}..${gene.end.toLocaleString()} (${length.toLocaleString()} bp)`,
      cls: "molbio-operon-hover-coords",
    });
    if (gene.product) {
      card.createDiv({
        text: gene.product,
        cls: "molbio-operon-hover-product",
      });
    }
    card.createDiv({
      text: "Click to open NCBI Gene →",
      cls: "molbio-operon-hover-cta",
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
    const wrap = this.stripWrapEl;
    if (!card || !wrap) return;
    // Coordinates are relative to the strip-wrap (position: relative): the
    // hover card uses position: absolute and is parented to wrap.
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

  // ──────────────────────────────────────────────────────────────────────
  // Browser open
  // ──────────────────────────────────────────────────────────────────────

  private openInBrowser(gene: OperonGene): void {
    const accession = this.currentContext?.accession ?? "";
    const url = ncbiGeneUrl(accession, gene);
    try {
      window.open(url, "_blank", "noopener,noreferrer");
    } catch {
      notify.warn(`Could not open browser. URL: ${url}.`);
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

// ────────────────────────────────────────────────────────────────────────────
// Pure exports for tests and other callers
// ────────────────────────────────────────────────────────────────────────────

export const _internals = {
  buildArrowPath,
  buildPromoterPath,
  buildTerminatorPath,
  buildRegulatoryPath,
  buildRbsPath,
  bpToX,
  pickRulerStep,
  formatRulerLabel,
  parsePositionInput,
  ncbiGeneUrl,
  buildEfetchFeatureTableUrl, // re-export so callers don't need a second import
};

/** Cheap stable hash over (accession, position, windowSize) → cache key. */
function computeOperonCacheKey(
  accession: string,
  position: number,
  windowSize: number,
): string {
  const seed = `${accession}|${position}|${windowSize}`;
  let hash = 5381;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 33) ^ seed.charCodeAt(i);
  }
  return (hash >>> 0).toString(36);
}
