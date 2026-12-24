import { viewAction } from "../view-action";
import { writeWithPrivateOwnership, prepareStandaloneExport, prepareStandaloneReportSave, StandaloneExportCancelled, type StandaloneExportPrivacy } from "../../standalone-export-privacy";
/**
 * sanger-msa/index.ts — Entry point for the molbio-sanger-msa codeblock.
 *
 * Registered in main.ts as:
 *   this.registerMarkdownCodeBlockProcessor("molbio-sanger-msa", ...)
 *
 * Renders:
 *   Template ruler + feature lane + single read base row w/ mismatches
 *   N read tracks with per-read name panel + collapse arrows
 *   Chromatogram trace overlay + Phred quality + N highlighting
 *
 * Interactions:
 *   Drag-to-reposition handles per read track
 *   Show/hide trace toggle, hide read (X), global trace toggle
 *   Coverage map click-to-scroll, mismatch navigator (◀/▶)
 */

import { computeSangerReferenceFingerprint, computeSangerReviewedReferenceFingerprint } from "../../plasmid/sanger-msa";
import { App, MarkdownPostProcessorContext, MarkdownRenderChild, TFile, setIcon } from "obsidian";
import { renderCodeblockError } from "../../plasmid/render";
import {
  removeReverseVerificationLink,
  msaReviewState,
  msaReviewVerdict,
  MSA_REVIEW_NO_VERDICT_LABEL,
  readMsaVerificationSnapshot, msaReviewForBlock, readFlatMsaSnapshot,
  type SangerReviewEvidenceHashes,
} from "../../vault-metadata";
import { notify } from "../../util/notify";
import { renderAlignmentPrint } from "../alignment-print";
import { captureSangerHostRevision } from "./sanger-host-revision";
import { loadSangerMsaReloadSource } from "./sanger-reload-source";
import {
  captureSangerMsaFocusReturn,
  restoreSangerMsaFocusReturn,
  type SangerMsaFocusReturn,
  type SangerMsaFocusReturnTarget,
} from "./sanger-msa-focus-return";
import { captureSangerMsaReloadFocus, type SangerMsaReloadFocus } from "./sanger-msa-reload-focus";
import { handleMarkVerifiedClick } from "./sanger-verification-action";
import { buildSangerPdf, type SangerPdfInput } from "../../util/pdf-export";
import { parseSourceFrontmatter } from "../../util/source-frontmatter";
import { computeVaultRevision } from "../../vault-revision";
import { independentSangerReads, measuredRead, sangerObservationReads } from "../../plasmid/sanger-consensus";
import { sangerPlacementLabel, sangerAlignmentFailureReason, sangerAlignmentFailureSummary } from "../../plasmid/sanger-alignment-policy";
import { localDateTime } from "../../util/local-date";
import { configuredReportFolder, ensureGeneratedOutputFolder, findUnusedVaultPath } from "../../vault-names";
import { getMolBioPlugin } from "../../plugin-id";
import { computeChromatogramLayout, computeAlignedChromatogramLayout } from "../../plasmid/chromatogram-layout";
import type { TraceAnchor, ChromatogramLayoutOptions } from "../../plasmid/chromatogram-layout";
import { renderChromatogram } from "../../plasmid/chromatogram-render";
import { trimmedReadQualityDescription } from "../../plasmid/sanger-trace-review";
import { findIupacMatches } from "../../plasmid/iupac-match";
import { reverseComplement } from "../../plasmid/bio";
import { classifyVerificationColumn } from "../../plasmid/identity";
import { msaReferenceRows } from "../msa-result-overview";
import { isAlignmentAbort, type SmithWatermanWorkerLike } from "../../plasmid/alignment-worker-client";
import {
  buildSangerMSADocument,
  translateTemplate,
  consensusTranslationBases,
  classifyMismatch,
  flipReadStrand,
  applyReadTrimAsync,
  resetReadTrimAsync,
  resetReadTrim,
  autoTrimOffsets,
  computeSangerDocumentConsensus,
  sangerConsensusSequence,
  resolveCustomTranslationLane,
  resolveTemplateFeatureTranslation,
  sangerReferenceFingerprints,
  loadSangerReviewEvidenceHashes,
  sangerReviewBlocks,
  type BuildResult,
} from "./sanger-msa-document";
import { AddTranslationLaneModal, type AddTranslationLaneSource } from "./add-translation-lane-modal";
import { mapDocReadsToPreload } from "./reanchor-preload";
import type { AnchorConfig } from "../../plasmid/msa-builder-parse";
import type { MsaBuilderLaunch } from "../msa-builder-modal";
import type { TranslatedCodon, ResolvedCustomLane } from "./sanger-msa-document";
import {
  extractCopyRowsFromSelection,
  flattenCopyRows,
  buildTranslationFasta,
  buildSangerFullCoordinateAlignedFasta,
  buildSangerFullCoordinateClustal,
  buildSangerVisibleReadsRawFasta,
  planSangerFullCoordinateTextExports,
} from "./sanger-msa-copy";
import { alignAllReadsAsync, applyManualOffsetView } from "./sanger-msa-aligner";
import { buildMismatchDensityBins, renderAssemblyView, type AssemblyViewport } from "./sanger-msa-assembly-view";
import { logActivity, readActivityAsync } from "../activity-log";
import {
  applySangerMsaTrackVisibility,
  isPrimerTemplateFeature,
  partitionSangerTemplateFeatures,
} from "./sanger-msa-track-controls";
import {
  BASE_CELL_PX,
  NAME_PANEL_WIDTH,
  RULER_HEIGHT,
  FEATURE_STRIP_HEIGHT,
  FEATURE_STRIP_GAP,
  AA_STRIP_HEIGHT,
  TRACE_HEIGHT,
  QUAL_BAR_HEIGHT,
  COVERAGE_HEIGHT,
  READ_BAR_HIT_PX,
  readBarHitClip,
  contentWidth,
  templatePosToX,
  readOffsetPx,
  readWidthPx,
  qualityClass,
  buildAlignedCells,
  createAlignedCellSource,
  createUnalignedCellSource,
  normalizeMismatchPositions,
  orientedReadIndexToRawIndex,
  alignedDisplaySpanColumns,
  displayBaseForQuality,
  computeMeanQuality,
  computeLowQualityFraction,
  formatIdentityPct,
  alignmentIdentityColorVariant,
  alignmentCoverageColorVariant,
  formatReadCoveragePct,
  hasSufficientReadCoverage,
  mismatchColorVariant,
  readDensityProfile,
  effectiveReadDensityForTraceVisibility,
  shouldUseCanvasReadLanes,
  computeVirtualBaseWindow,
  type VirtualBaseWindow,
  assignFeatureStrips,
  featureLaneHeight,
  buildTemplateFeatureSegments,
  readNamePanelWidth,
  initialReadTemplatePosition,
} from "./sanger-msa-layout";
import type { AlignedCell, AlignedCellSource } from "./sanger-msa-layout";
import type { ReadDensityMode } from "./sanger-msa-layout";
import {
  assessSangerVerification,
  isSangerVerificationEvidenceFresh,
  defaultSangerReviewSpan,
  sangerProteinImpacts,
  sangerReadNonEvidenceLabel,
  sangerVerdictHeadline,
  type SangerVerificationGate,
} from "./sanger-verification";
import {
  buildBoundedIndexedValueBins,
  buildBoundedPositionBins,
  createBoundedPositionBinAccumulator,
  markerBudgetPerLane,
  SANGER_CANVAS_EVENT_MARKER_BUDGET,
  SANGER_COVERAGE_MARKER_TOTAL_BUDGET,
  SANGER_SELECTED_PREVIEW_MARKER_BUDGET,
  SANGER_TRACE_MARKER_TOTAL_BUDGET,
  SANGER_TRACE_POSITION_LABEL_BUDGET,
} from "./sanger-msa-dom-budget";
import {
  formatSangerMsaCoordinateTextRefusal,
  formatSangerMsaSvgRefusal,
  formatSangerMsaSvgTruncation,
  planSangerMsaPng,
  planSangerMsaSvg,
  runSangerMsaCoordinateTextExport,
  SANGER_MSA_SNAPSHOT_CELL_PX,
  SANGER_MSA_SNAPSHOT_NAME_WIDTH_PX,
  SANGER_MSA_SNAPSHOT_RIGHT_PAD_PX,
  SANGER_MSA_PNG_MAX_WIDTH_PX,
  type SangerMsaSvgPlan,
} from "./sanger-msa-export-budget";
export {
  assessSangerVerification,
  isSangerVerificationEvidenceFresh,
  MIN_SANGER_VERIFICATION_INFORMATIVE_BASES,
  MIN_SANGER_VERIFICATION_MEAN_QUALITY,
  MIN_SANGER_VERIFICATION_TEMPLATE_COVERAGE,
  type SangerVerificationGate,
} from "./sanger-verification";
import {
  alignmentConfidence,
  sangerScientificHash,
  isAcceptedAlignment,
  isOriginSpanningAlignment,
  sangerAlignedReferenceLength,
  sangerReferencePosition,
  sangerReferenceSegments,
  type SangerAlignmentConfidence,
  type SangerMSADocument,
  type SangerMSAOptions,
  type SangerRead,
  type SangerTemplate,
  type TranslationFrame,
  type SortBy,
  type CustomTranslationLane,
} from "../../plasmid/sanger-msa";

const DEFAULT_SANGER_MSA_READ_DENSITY: ReadDensityMode = "trace";
const TRACE_POS_STRIP_HEIGHT_PX = 14;
let sangerFeatureOverflowPopoverId = 0;
let sangerMsaRegionLabelId = 0;
let sangerMsaSettingsPanelId = 0;
let sangerMsaCommentPanelId = 0;
let sangerMsaFindPanelId = 0;
let sangerMsaExportMenuId = 0;
let sangerMsaReadDetailsId = 0;
let sangerMsaReadContentId = 0;
let sangerMsaTrimPanelId = 0;
let sangerMsaRealignDialogId = 0;

interface CachedAlignedCellSource {
  alignedTemplate: string;
  alignedRead: string;
  templateStart: number;
  templateEnd: number;
  circularReferenceLength?: number;
  readStart: number;
  readReversed: boolean;
  mismatchPositions: readonly number[];
  quality: readonly number[];
  source: AlignedCellSource;
}

/**
 * Reuse the compact checkpoint index across mismatch indexing, lane creation,
 * and trace rendering. Geometry-changing realign/trim operations invalidate
 * the entry by value; quality-only edits remain live through the array ref.
 */
const alignedCellSourceCache = new WeakMap<SangerRead, CachedAlignedCellSource>();

function alignedCellSourceForRead(read: SangerRead): AlignedCellSource {
  const alignment = read.alignment;
  const cached = alignedCellSourceCache.get(read);
  if (
    cached
    && cached.alignedTemplate === alignment.alignedTemplate
    && cached.alignedRead === alignment.alignedRead
    && cached.templateStart === alignment.templateStart
    && cached.templateEnd === alignment.templateEnd
    && cached.circularReferenceLength === alignment.circularReferenceLength
    && cached.readStart === alignment.readStart
    && cached.readReversed === alignment.readReversed
    && cached.mismatchPositions === alignment.mismatchPositions
    && cached.quality === read.quality
  ) {
    return cached.source;
  }
  const normalizedMismatchPositions = normalizeMismatchPositions(alignment.mismatchPositions);
  if (normalizedMismatchPositions !== alignment.mismatchPositions) {
    // Keep the in-memory document canonical so every later cache lookup and
    // binary-search consumer observes the same stable ordering. This check is
    // deliberately after the O(1) cache hit: a presentation-only rebuild must
    // not walk a multi-million-position mismatch array just to prove again
    // that the unchanged producer output is sorted.
    alignment.mismatchPositions = normalizedMismatchPositions;
  }
  const source = createAlignedCellSource(alignment, read.quality);
  alignedCellSourceCache.set(read, {
    alignedTemplate: alignment.alignedTemplate,
    alignedRead: alignment.alignedRead,
    templateStart: alignment.templateStart,
    templateEnd: alignment.templateEnd,
    circularReferenceLength: alignment.circularReferenceLength,
    readStart: alignment.readStart,
    readReversed: alignment.readReversed,
    mismatchPositions: alignment.mismatchPositions,
    quality: read.quality,
    source,
  });
  return source;
}

/**
 * Compatibility-named lazy source for unaligned canvas rows. Every yielded
 * cell deliberately has `templatePos: -1`; raw read indexes must never be
 * mistaken for template coordinates by source-codon highlighting.
 */
function buildUnalignedCanvasCells(
  sequence: string,
  quality: readonly number[],
): AlignedCellSource {
  // createUnalignedCellSource guarantees templatePos: -1 for every callback.
  return createUnalignedCellSource(sequence, quality);
}

type AlignedCellCollection = readonly AlignedCell[] | AlignedCellSource;

function visitAlignedCells(
  cells: AlignedCellCollection,
  visitor: (cell: Readonly<AlignedCell>) => void,
): void {
  if (Array.isArray(cells)) {
    for (const cell of cells) visitor(cell);
    return;
  }
  (cells as AlignedCellSource).visit(visitor);
}

function addPassiveSangerMsaRegionLabel(root: HTMLElement, label: string): void {
  const labelEl = root.createSpan({
    cls: "molbio-sr-only molbio-smsa-root-label",
    text: label,
  });
  labelEl.id = `molbio-smsa-root-label-${++sangerMsaRegionLabelId}`;
  root.dataset.sangerMsaLabel = label;
  root.removeAttribute("aria-label");
  root.setAttribute("aria-labelledby", labelEl.id);
}

function setPassiveSangerHint(el: HTMLElement, label: string | undefined): void {
  if (!label) return;
  el.dataset.passiveHint = label;
  el.removeAttribute("title");
}

/** Optional hooks installed as the viewer's panels mount. */
type ViewerBody = AssemblyViewport & {
  __jumpToMismatch?: (index: number, options?: { scroll?: boolean }) => void;
  __refreshMismatchDensity?: () => void;
  __rebuildConsensusRow?: () => void;
  __rebuildReadTracks?: () => void;
  __rebuildTranslation?: () => void;
  __rebuildCustomTranslations?: () => void;
  __persistCustomTranslations?: () => Promise<void>;
  __setAssemblyVisible?: (visible: boolean) => void;
};

/** One delayed readout for the viewer and its open toolbar panels. */
function bindSangerHoverHint(root: HTMLElement, cleanups: (() => void)[]): void {
  const hint = root.ownerDocument.createElement("div");
  hint.className = "molbio-smsa-hover-hint";
  hint.setAttribute("aria-hidden", "true");
  hint.hidden = true;
  root.appendChild(hint);
  let timer: number | undefined;
  let active: HTMLElement | null = null;
  const clear = (): void => {
    if (timer !== undefined) doc.defaultView?.clearTimeout(timer);
    timer = undefined;
    active = null;
    hint.hidden = true;
  };
  const ownsTarget = (target: HTMLElement): boolean => {
    if (target.ownerDocument !== root.ownerDocument) return false;
    if (root.contains(target)) return true;
    const panel = target.closest("[role=dialog][id], [role=menu][id]");
    return !!panel && !!root.querySelector(`[aria-controls="${cssEscape(panel.id)}"]`);
  };
  const show = (event: Event): void => {
    const target = (event.target as Element)?.closest?.<HTMLElement>("[data-passive-hint], button, .molbio-smsa-cell");
    if (!target || active === target || !ownsTarget(target)) return;
    if (event.type === "focusin" && !target.matches(":focus-visible")) return;
    clear();
    const label = target.dataset.passiveHint ?? target.getAttribute("aria-label") ??
      (target.dataset.pos ? `Position ${target.dataset.pos} · ${target.textContent}` : "");
    if (!label) return;
    active = target;
    timer = doc.defaultView?.setTimeout(() => {
      timer = undefined;
      if (!target.isConnected || !ownsTarget(target) || target.closest("[hidden]")) {
        clear();
        return;
      }
      hint.textContent = label;
      hint.hidden = false;
      const rect = target.getBoundingClientRect();
      const rootRect = root.getBoundingClientRect();
      hint.style.left = `${Math.max(0, Math.min(rect.left - rootRect.left, root.clientWidth - hint.offsetWidth))}px`;
      const below = rect.bottom - rootRect.top + 6;
      hint.style.top = `${below + hint.offsetHeight <= root.clientHeight ? below : Math.max(0, rect.top - rootRect.top - hint.offsetHeight - 6)}px`;
    }, 550);
  };
  const leave = (event: Event): void => {
    const next = (event as MouseEvent).relatedTarget;
    if (!next || !("nodeType" in next) || !active?.contains(next as Node)) clear();
  };
  let doc = root.ownerDocument;
  function bind(): void {
    doc = root.ownerDocument;
    for (const type of ["pointerover", "focusin"]) doc.addEventListener(type, show);
    for (const type of ["pointerout", "focusout"]) doc.addEventListener(type, leave);
    doc.addEventListener("scroll", clear, true);
  }
  function unbind(): void {
    clear();
    for (const type of ["pointerover", "focusin"]) doc.removeEventListener(type, show);
    for (const type of ["pointerout", "focusout"]) doc.removeEventListener(type, leave);
    doc.removeEventListener("scroll", clear, true);
  }
  bind();
  const stop = root.onWindowMigrated?.(() => { unbind(); bind(); });
  cleanups.push(() => { unbind(); hint.remove(); });
  if (stop) cleanups.push(stop);
}

function currentNamePanelWidth(scope: HTMLElement | null | undefined): number {
  const source = scope?.classList.contains("molbio-smsa-body")
    ? scope
    : scope?.closest<HTMLElement>(".molbio-smsa-body");
  if (!source) return NAME_PANEL_WIDTH;
  const measured = source.querySelector(".molbio-smsa-name-panel")?.getBoundingClientRect().width;
  if (measured) return measured;
  const raw = getComputedStyle(source).getPropertyValue("--molbio-smsa-panel-w").trim();
  const width = Number.parseFloat(raw);
  return Number.isFinite(width) && width > 0 ? width : NAME_PANEL_WIDTH;
}

/**
 * Track min-width: the template content, the 6 px rail and the name panel.
 * It follows the panel's CSS width, which narrows in narrow panes, so a
 * resize keeps the sticky panel's containing block exactly as wide as needed.
 */
function trackMinWidth(contentWidthPx: number): string {
  return `calc(${contentWidthPx + 6}px + var(--molbio-smsa-panel-w, ${NAME_PANEL_WIDTH}px))`;
}

/**
 * Scroll that centres template x `targetX` in the visible track, the part of
 * the body right of the sticky name panel. Centring on the whole body would put
 * a difference under the panel in a pane of about 520 px.
 */
function centeredScrollLeft(body: HTMLElement, targetX: number): number {
  const trackWidth = Math.max(1, body.clientWidth - currentNamePanelWidth(body));
  return Math.max(0, targetX - trackWidth / 2);
}

function viewportLeftForBody(body: HTMLElement | null | undefined, offsetX = 0): number {
  if (!body) return 0;
  return Math.max(0, body.scrollLeft - currentNamePanelWidth(body) - offsetX);
}

function isCompactReadDensity(mode: ReadDensityMode): boolean {
  return mode !== DEFAULT_SANGER_MSA_READ_DENSITY;
}

function frameButtonLabel(value: TranslationFrame): string {
  if (value === "all") return "Show all 6 reading frames";
  if (value === "off") return "Hide translation strip";
  return value > 0
    ? `Show +${value} reading frame`
    : `Show −${Math.abs(value)} reading frame`;
}

function resolveSangerAlignmentWorker(app: App): SmithWatermanWorkerLike | undefined {
  const plugin = getMolBioPlugin<{
    alignmentClient?: SmithWatermanWorkerLike;
  }>(
    (app as App & {
      plugins?: { plugins?: Record<string, { alignmentClient?: SmithWatermanWorkerLike }> };
    }).plugins?.plugins,
  );
  return plugin?.alignmentClient;
}

interface MsaBuilderPluginHandle {
  launchMsaBuilder?: (launch: MsaBuilderLaunch, reference?: TFile | null, items?: unknown[], anchor?: AnchorConfig, options?: Partial<SangerMSAOptions>) => Promise<boolean>;
}

type MsaBuilderOpener = (app: App, items: unknown[] | undefined, anchor: AnchorConfig | undefined, options: Partial<SangerMSAOptions>, launch: MsaBuilderLaunch) => void;

/**
 * Open the Sanger builder from any surface, including a fresh session. The builder registers
 * its opener only after it loads, so the plugin, which loads it on first use, goes first.
 * An already-loaded builder is called directly when the caller hands it reads or an anchor.
 * The last resort is the palette command.
 */
export async function openSangerMsaBuilder(
  app: App,
  request: { launch?: MsaBuilderLaunch; reference?: TFile | null; items?: unknown[]; anchor?: AnchorConfig; options?: Partial<SangerMSAOptions> } = {},
): Promise<boolean> {
  const launch = request.launch ?? {};
  const loaded = (globalThis as { __molbioOpenMsaBuilder?: MsaBuilderOpener }).__molbioOpenMsaBuilder;
  const withContext = request.items !== undefined || request.anchor !== undefined;
  if (typeof loaded === "function" && withContext) {
    loaded(app, request.items, request.anchor, request.options ?? {}, launch);
    return true;
  }
  const plugin = getMolBioPlugin<MsaBuilderPluginHandle>(
    (app as unknown as { plugins?: { plugins?: Record<string, MsaBuilderPluginHandle> } }).plugins?.plugins,
  );
  if (plugin?.launchMsaBuilder) return plugin.launchMsaBuilder(launch, request.reference ?? null, request.items, request.anchor, request.options);
  if (typeof loaded === "function") {
    loaded(app, request.items, request.anchor, request.options ?? {}, launch);
    return true;
  }
  const commands = (app as unknown as { commands?: { executeCommandById?: (id: string) => boolean } }).commands;
  if (commands?.executeCommandById?.("molbio:open-msa-builder") === true) return true;
  notify.warn("Could not open the Sanger MSA builder. Check that MolBio is enabled.");
  return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// Selection chip helper (globalThis accessor, no static import)
// ─────────────────────────────────────────────────────────────────────────────

interface _SelModeRef {
  active: boolean;
  toggleItem(item: unknown): "added" | "removed" | "blocked";
  hasItem(id: string): boolean;
  syncChips(): void;
}

function _getSelMode(): _SelModeRef | undefined {
  return (globalThis as Record<string, unknown>).__molbioMSASelMode as _SelModeRef | undefined;
}

function _injectSangerSelectionChip(
  parent: HTMLElement,
  item: { id: string; name: string; sequence: string; quality: number[]; type: string; sourceLabel: string; lengthBp: number },
): void {
  const ctrl = _getSelMode();
  const isSelected = ctrl?.hasItem(item.id) ?? false;

  const chip = document.createElement("button");
  chip.className = ["molbio-selection-chip", isSelected ? "is-selected" : ""].filter(Boolean).join(" ");
  chip.dataset.selectionId = item.id;
  chip.setAttribute("type", "button");
  chip.setAttribute("aria-pressed", String(isSelected));
  chip.setAttribute("aria-label", isSelected ? "Remove from Sanger read tray" : "Add to Sanger read tray");
  setPassiveSangerHint(chip, isSelected ? "Remove from Sanger read tray" : "Add to Sanger read tray");
  const icon = document.createElement("span");
  icon.className = "molbio-selection-chip-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = "+";
  chip.appendChild(icon);
  parent.appendChild(chip);

  chip.addEventListener("click", (e: MouseEvent) => {
    e.stopPropagation();
    const c = _getSelMode();
    if (!c?.active) return;
    const result = c.toggleItem(item);
    if (result === "blocked") return;
    const nowSelected = result === "added";
    chip.classList.toggle("is-selected", nowSelected);
    chip.setAttribute("aria-pressed", String(nowSelected));
    chip.setAttribute("aria-label", nowSelected ? "Remove from Sanger read tray" : "Add to Sanger read tray");
    setPassiveSangerHint(chip, nowSelected ? "Remove from Sanger read tray" : "Add to Sanger read tray");
    chip.classList.remove("is-flash");
    void chip.offsetWidth;
    chip.classList.add("is-flash");
    chip.ownerDocument.defaultView?.setTimeout(() => chip.classList.remove("is-flash"), 300);
  });

  // Sync chip state in case mode was active when rendered
  if (ctrl) ctrl.syncChips();
}

// ─────────────────────────────────────────────────────────────────────────────
// Public entry (called from main.ts)
// ─────────────────────────────────────────────────────────────────────────────

export interface SangerMsaMountOptions {
  signal: AbortSignal;
  cleanups: (() => void)[];
  sourcePath?: string;
  sessionKey?: string;
  getSectionInfo?: () => { lineStart: number; lineEnd: number } | null;
  prebuiltDocument?: SangerMsaPrebuiltDocument;
  /** Where the viewer is hosted; see {@link SangerMsaSurface}. */
  surface?: SangerMsaSurface;
}

/**
 * `block` is a saved molbio-sanger-msa codeblock. `trace-review` is one read
 * under its reference inside the AB1 trace view: the alignment there belongs
 * to the trace view's review, so controls that realign, move, trim, flip,
 * hide or save the read through a codeblock are not shown.
 */
export type SangerMsaSurface = "block" | "trace-review";

/** Ask a mounted viewer to select a template base, and its difference if any. */
export const SANGER_MSA_SELECT_POSITION_EVENT = "molbio-smsa-select-position";

export interface SangerMsaSelectPositionDetail {
  /** 1-based template position. */
  pos: number;
  readId?: string;
  /** Zero-based pairwise-alignment column, to pick one base of an indel run. */
  alignmentCol?: number;
}

export type SangerMsaPrebuiltDocument = BuildResult & {
  /** True when the supplied document has already passed through alignAllReads. */
  aligned?: boolean;
};

export async function mountSangerMsaViewer(
  source: string,
  el: HTMLElement,
  app: App,
  opts: SangerMsaMountOptions,
): Promise<void> {
  await _renderSangerMsaBlock(
    source,
    el,
    app,
    opts.signal,
    opts.cleanups,
    opts.sourcePath,
    opts.sessionKey,
    opts.getSectionInfo,
    opts.prebuiltDocument,
    opts.surface,
  );
}

export async function renderSangerMsaBlock(
  source:  string,
  el:      HTMLElement,
  ctx:     MarkdownPostProcessorContext,
  app:     App,
  child:   MarkdownRenderChild,
): Promise<void> {
  const abort = new AbortController();
  child.register(() => abort.abort());

  // Track all cleanup handles for canvas teardown, etc.
  const cleanups: (() => void)[] = [];
  child.register(() => { for (const fn of cleanups) fn(); });

  // Capture `ctx.getSectionInfo` as a closure so the close-button
  // handler on custom translation lanes can locate the codeblock's line
  // range at the moment the user clicks ×. We snapshot ctx (not just
  // sourcePath) here because the section info must be re-fetched per
  // click — the user may have edited the surrounding markdown since the
  // codeblock first rendered, shifting the line numbers.
  const getSectionInfo = (): { lineStart: number; lineEnd: number } | null => {
    try {
      return ctx.getSectionInfo?.(el) ?? null;
    } catch {
      return null;
    }
  };

  try {
    // Pass ctx.sourcePath (the MD note containing this codeblock)
    // through to the renderer so the Mark-Verified button can write
    // `built_against` on the MSA note + `verifications:` on the anchor
    // plasmid. Without this the button has no way to know which file in the
    // vault it should patch.
    await mountSangerMsaViewer(source, el, app, {
      signal: abort.signal,
      cleanups,
      sourcePath: ctx.sourcePath,
      sessionKey: ctx.sourcePath,
      getSectionInfo,
    });
  } catch (err) {
    renderCodeblockError(
      el,
      "molbio-sanger-msa",
      `Unexpected error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Inner orchestrator
// ─────────────────────────────────────────────────────────────────────────────

async function _renderSangerMsaBlock(
  source:        string,
  el:            HTMLElement,
  app:           App,
  parentSignal:  AbortSignal,
  parentCleanups: (() => void)[],
  msaSourcePath?: string,
  sessionKey?:    string,
  getSectionInfo?: () => { lineStart: number; lineEnd: number } | null,
  prebuiltDocument?: SangerMsaPrebuiltDocument,
  surface: SangerMsaSurface = "block",
): Promise<{ root: HTMLElement; signal: AbortSignal } | undefined> {
  const renderAbort = new AbortController();
  const signal = renderAbort.signal;
  const cleanups: (() => void)[] = [];
  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    renderAbort.abort();
    parentSignal.removeEventListener("abort", dispose);
    for (const cleanup of cleanups.splice(0)) cleanup();
  };
  parentCleanups.push(dispose);
  parentSignal.addEventListener("abort", dispose, { once: true });
  if (parentSignal.aborted) dispose();
  el.empty();
  if (signal.aborted) return;

  // ── 1. Build document (vault lookups + ab1 parsing) ───────────────────────
  let hostBlocks: ReturnType<typeof sangerReviewBlocks> = [];
  const hostRevision = surface === "trace-review" ? undefined
    : await captureSangerHostRevision(app, msaSourcePath, source, blocks => { hostBlocks = blocks; });
  if (signal.aborted) return;
  const buildResult = prebuiltDocument ?? await buildSangerMSADocument(source, app, signal);

  if (signal.aborted) return;

  if (!buildResult.ok) {
    renderCodeblockError(el, "molbio-sanger-msa", buildResult.errors.join("\n"));
    return;
  }

  // ── 2. Run alignment pipeline ─────────────────────────────────────────────
  let doc = buildResult.doc;
  if (!prebuiltDocument) doc.sourceRevision = hostRevision;
  if (hostBlocks.length > 1) {
    doc.multipleBlocks = true;
    const normalize = (s: string) => s.replace(/\r\n?/g, "\n").trim();
    const matches = hostBlocks.filter(block => normalize(block.body) === normalize(source));
    const section = getSectionInfo?.();
    const selected = matches.length === 1 ? matches[0] : matches.find(block => block.lineStart === section?.lineStart);
    doc.blockId = selected?.blockId;
    if (!doc.blockId) doc.sourceRevision = undefined;
  } else if (hostBlocks[0]?.blockId && !doc.blockId) doc.blockId = hostBlocks[0].blockId;
  if (!prebuiltDocument?.aligned) {
    const alignmentStatus = doc.reads.length > 0
      ? el.createDiv({ cls: "molbio-modal-loading-panel" })
      : null;
    const alignmentProgress = alignmentStatus?.createDiv({
      cls: "molbio-batch-loading",
      text: `Aligning Sanger reads 0/${doc.reads.length}`,
    });
    try {
      doc = await alignAllReadsAsync(doc, {
        worker: resolveSangerAlignmentWorker(app),
        signal,
        onProgress: ({ completed, total, readName }) => {
          if (alignmentProgress) {
            alignmentProgress.textContent = `Aligning Sanger reads ${completed}/${total}: ${readName}`;
          }
        },
      });
    } catch (err) {
      if (signal.aborted || isAlignmentAbort(err)) return;
      if (err instanceof RangeError) {
        el.createEl("p", { cls: "molbio-seq-error", attr: { role: "alert" }, text: `Alignment unavailable: ${err.message}` });
        return;
      }
      doc.warnings.push(
        `Alignment failed: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      alignmentStatus?.remove();
    }
  }

  if (signal.aborted) return;

  // ── 3. Render full MSA view ───────────────────────────────────────────────
  const reloadSources = msaSourcePath ? async (focusReturn?: SangerMsaReloadFocus): Promise<void> => {
    const stopFocus = () => focusReturn?.dispose();
    parentSignal.addEventListener("abort", stopFocus, { once: true });
    parentCleanups.push(stopFocus);
    try {
      const currentSource = await loadSangerMsaReloadSource(app, msaSourcePath, source, getSectionInfo?.());
      if (signal.aborted || !el.isConnected) return;
      dispose();
      const cleanupIndex = parentCleanups.indexOf(dispose);
      if (cleanupIndex >= 0) parentCleanups.splice(cleanupIndex, 1);
      const replacement = await _renderSangerMsaBlock(
        currentSource, el, app, parentSignal, parentCleanups,
        msaSourcePath, sessionKey, getSectionInfo,
      );
      if (!parentSignal.aborted && replacement && !replacement.signal.aborted
        && replacement.root.isConnected && el.contains(replacement.root)) {
        focusReturn?.restore(replacement.root);
      }
    } finally {
      parentSignal.removeEventListener("abort", stopFocus);
      const cleanupIndex = parentCleanups.indexOf(stopFocus);
      if (cleanupIndex >= 0) parentCleanups.splice(cleanupIndex, 1);
    }
  } : undefined;
  renderMSA(el, doc, cleanups, app, msaSourcePath, sessionKey, getSectionInfo, source, signal, reloadSources, surface);
  // A reference whose bases changed rebuilds the open view, so it gives the
  // verdict reopening it would. A save's own link write keeps the bases.
  const referencePath = doc.template.sourcePath;
  if (reloadSources && referencePath && /\.md$/i.test(referencePath)) {
    const reviewed = computeSangerReviewedReferenceFingerprint(doc.template);
    // Test hosts without vault events skip this; Obsidian always has them.
    const ref = app.vault.on?.("modify", (file) => {
      if (file.path !== referencePath || !(file instanceof TFile) || signal.aborted) return;
      void app.vault.cachedRead(file).then((text) => {
        if (!signal.aborted && el.isConnected && !sangerReferenceFingerprints(text, referencePath, doc).has(reviewed)) return reloadSources();
      }).catch((error) => notify.error("Could not reload the alignment.", error));
    });
    if (ref) cleanups.push(() => app.vault.offref(ref));
  }
  const mountedRoot = el.querySelector<HTMLElement>(".molbio-smsa-root");
  if (mountedRoot && !signal.aborted) {
    cleanups.push(renderAlignmentPrint(mountedRoot, () => buildSangerFullCoordinateClustal(doc)));
    restoreSangerMsaFocusReturn(mountedRoot, msaSourcePath, doc.sourceRevision, source, getSectionInfo?.());
    return { root: mountedRoot, signal };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Mutable view state
// ─────────────────────────────────────────────────────────────────────────────

interface MSAViewState {
  trimQ: number;
  overlayFeatures: Map<string, SangerTemplate["features"]>;
  restoreHiddenBtn?: HTMLButtonElement;
  cellPx: number;
  yGain: number;
  /** Sorted typed review variants across visible reads, including indels. */
  allMismatches: EnrichedMismatch[];
  /** Exact streamed count; may exceed the bounded retained review list. */
  allMismatchTotal: number;
  /** Current index in allMismatches (-1 = none selected). */
  mismatchIdx: number;
  /** Template base selected by a difference or a base click (1-based), or null. */
  selectedTemplatePos: number | null;
  /** Whether all traces are globally shown. */
  globalTracesOn: boolean;
  /** Manual offset changes not yet confirmed on disk. */
  unsavedCount: number;
  /** Queue an atomic codeblock update after a manual-offset mutation. */
  persistManualOffsets: ((immediate?: boolean, focusTarget?: SangerMsaFocusReturnTarget, offerUndo?: boolean) => void) | null;
  duplicateRead?: (read: SangerRead) => Promise<void>;
  /** Re-evaluate persisted verification freshness after evidence mutations. */
  refreshVerificationControl: (() => void) | null;
  reloadSources?: (trigger?: HTMLElement) => Promise<void>;
  /** Active translation reading frame. "off" hides the strip. */
  translationFrame: TranslationFrame;
  /** Last AA residue source-codon selection; reapplied after row rebuilds. */
  selectedSourceCodon: SangerSourceCodonSelection | null;
  /** Current read sort order. */
  sortBy: SortBy;
  // ── Find Differences panel ────────────────────────────────────────
  findPanelOpen: boolean;
  filterReads: Set<string>;
  filterType: EnrichedMismatchFilterType;
  filterMinQuality: number;
  /** Re-stream the active filters after read/alignment mutations. */
  refreshFindPanel: (() => void) | null;
  // ── Read-details popover ─────────────────────────────────────────
  openFindPanelForRead?: (readId: string) => void;
  // ── Consensus row ────────────────────────────────────────────────
  showConsensusRow: boolean;
  // ── Assembly view expand/collapse ────────────────────────────────
  assemblyExpanded: boolean;
  /** Whether the bottom assembly minimap is visible. */
  showAssembly: boolean;
  /** Whether template feature annotations are visible. */
  showFeatures: boolean;
  /** Whether nucleotide rows are visible across template, consensus, and reads. */
  showDnaRows: boolean;
  /** Whether coordinate labels/rulers are visible. */
  showSequenceAxis: boolean;
  /** Whether shared vertical alignment guides are visible. */
  showAlignmentAxis: boolean;
  /** Whether real primer-binding annotations are visible in their own lane. */
  showPrimers: boolean;
  // ── Compact-row mode (shorter rows + hidden traces) ──────────────
  isCompact: boolean;
  /** Read density mode for trace-heavy, compact, and dense review. */
  readDensity: ReadDensityMode;
  /** True only while trace-off state temporarily supplies compact density. */
  traceOffAutoCompacted: boolean;
  /** Active read selected across name panel, sequence row, previews, and minimaps. */
  selectedReadId: string | null;
  /** Stable in-memory workbench/codeblock session key; never persisted to markdown. */
  sessionKey: string | null;
  /** Root and body refs used by delegated selection updates. */
  rootEl: HTMLElement | null;
  bodyEl: HTMLElement | null;
  /** Compact selected-read status/preview strip. */
  selectedStatusEl: HTMLElement | null;
  /** True when read base lanes are canvas-painted instead of one span per base. */
  useCanvasReadLanes: boolean;
  /** Canvas lane handles updated by the body scroll/resize listener. */
  virtualReadLanes: Set<VirtualReadLaneHandle>;
  /** Horizontal DOM window handles for long reference/annotation lanes. */
  virtualReferenceLanes?: Set<VirtualReadLaneHandle>;
  /** Cached read layout counts and index maps for O(1) per-read lookups. */
  readLayoutIndices?: SangerReadLayoutIndices | null;
  /** Cached theme/font palette and row height for canvas read painting. */
  canvasPaletteEpoch?: number;
  cachedCanvasPalette?: { epoch: number; palette: CanvasReadPalette } | null;
  cachedCanvasRowHeight?: { key: string; height: number } | null;
  // ── Add-translation-lane click-to-pick mode ─────────────
  // When true, the cursor shows crosshair and click-drag on any source row
  // begins a region selection that opens the AddTranslationLaneModal.
  addLaneMode: boolean;
  /** Where the viewer is hosted; a trace review omits codeblock-only controls. */
  surface: SangerMsaSurface;
}

const TRACE_REVIEW_OMITTED_HEADER_CONTROLS = [
  ".molbio-smsa-realign-btn",
  ".molbio-smsa-reanchor-btn",
  ".molbio-smsa-verification-control-host",
  ".molbio-smsa-add-lane-button",
  ".molbio-smsa-sort-dropdown",
  ".molbio-smsa-comment-wrapper",
  ".molbio-smsa-layout-save-status",
] as const;

interface VirtualReadLaneHandle {
  update(): void;
  dispose?(): void;
  coversViewport?(scrollLeft: number, clientWidth: number): boolean;
}

const SANGER_LONG_TEMPLATE_WINDOW_THRESHOLD = 2_000;
const MAX_SELECTION_UNION_COLS = 8_000;
const VIRTUAL_LANE_DISPOSE_KEY = "__molbioVirtualLaneDispose" as const;

type VirtualLaneHostElement = HTMLElement & {
  [VIRTUAL_LANE_DISPOSE_KEY]?: () => void;
};

function virtualLaneOverscanPx(cellPx: number, viewportWidth: number): number {
  return Math.max(cellPx * 48, Math.round(viewportWidth * 0.75));
}

function disposeVirtualReferenceLanesIn(root: ParentNode | null | undefined): void {
  if (!root) return;
  if (VIRTUAL_LANE_DISPOSE_KEY in root) {
    (root as VirtualLaneHostElement)[VIRTUAL_LANE_DISPOSE_KEY]?.();
  }
  root.querySelectorAll<VirtualLaneHostElement>("[data-molbio-virtual-lane='true']").forEach((el) => {
    el[VIRTUAL_LANE_DISPOSE_KEY]?.();
  });
}

function disposeAllVirtualReferenceLanes(state: Pick<MSAViewState, "virtualReferenceLanes">): void {
  if (!state.virtualReferenceLanes) return;
  for (const lane of [...state.virtualReferenceLanes]) {
    if (lane.dispose) lane.dispose();
    else state.virtualReferenceLanes.delete(lane);
  }
  state.virtualReferenceLanes.clear();
}

type RowSelectionEndpoint =
  | { inRow: true; pos: number; offset: number }
  | { inRow: false; node: Node; offset: number };

interface WindowedRowSelectionSnapshot {
  selection: Selection;
  minCol0: number;
  maxCol0: number;
  anchor: RowSelectionEndpoint;
  focus: RowSelectionEndpoint;
}

function resolveRowSelectionEndpoint(
  row: HTMLElement,
  node: Node | null,
  offset: number,
): RowSelectionEndpoint | null {
  if (!node) return null;
  if (!row.contains(node)) return { inRow: false, node, offset };
  if (node === row) {
    const children = row.children;
    if (children.length === 0) return null;
    if (offset >= children.length) {
      const last = children[children.length - 1] as HTMLElement | undefined;
      const pos = Number(last?.dataset.pos ?? "");
      if (!Number.isFinite(pos) || pos < 1) return null;
      return { inRow: true, pos, offset: last?.textContent?.length ?? 1 };
    }
    const target = children[Math.max(0, offset)] as HTMLElement | undefined;
    const pos = Number(target?.dataset.pos ?? "");
    if (!Number.isFinite(pos) || pos < 1) return null;
    return { inRow: true, pos, offset: 0 };
  }
  // A moved pane can retain nodes constructed in its former window.
  const isElement = node.nodeType === 1;
  const el = isElement ? node as Element : node.parentElement;
  const cell = el?.closest<HTMLElement>(".molbio-smsa-cell[data-pos]");
  if (!cell || !row.contains(cell)) return null;
  const pos = Number(cell.dataset.pos ?? "");
  if (!Number.isFinite(pos) || pos < 1) return null;
  const textLen = cell.textContent?.length ?? 1;
  const charOffset = isElement
    ? (offset > 0 ? textLen : 0)
    : Math.max(0, Math.min(offset, textLen));
  return { inRow: true, pos, offset: charOffset };
}

function captureWindowedRowSelection(
  row: HTMLElement,
  templateLen: number,
): WindowedRowSelectionSnapshot | null {
  const selection = row.ownerDocument?.defaultView?.getSelection?.() ?? null;
  if (!selection || selection.isCollapsed || selection.rangeCount < 1) return null;
  const anchorNode = selection.anchorNode;
  const focusNode = selection.focusNode;
  if (!anchorNode || !focusNode) return null;
  if (!row.contains(anchorNode) && !row.contains(focusNode)) return null;

  const anchor = resolveRowSelectionEndpoint(row, anchorNode, selection.anchorOffset);
  const focus = resolveRowSelectionEndpoint(row, focusNode, selection.focusOffset);
  if (!anchor || !focus) return null;

  let minPos = Number.POSITIVE_INFINITY;
  let maxPos = 0;
  const includePos = (ep: RowSelectionEndpoint | null): void => {
    if (!ep || !ep.inRow) return;
    if (ep.pos < minPos) minPos = ep.pos;
    if (ep.pos > maxPos) maxPos = ep.pos;
  };
  includePos(anchor);
  includePos(focus);
  try {
    const range = selection.getRangeAt(0);
    includePos(resolveRowSelectionEndpoint(row, range.startContainer, range.startOffset));
    includePos(resolveRowSelectionEndpoint(row, range.endContainer, range.endOffset));
  } catch {
    // Selection range may be unavailable in partial DOM shims.
  }
  if (!Number.isFinite(minPos) || maxPos < 1) return null;
  return {
    selection,
    minCol0: Math.max(0, minPos - 1),
    maxCol0: Math.min(templateLen, maxPos),
    anchor,
    focus,
  };
}

function restoreWindowedRowSelection(
  row: HTMLElement,
  snapshot: WindowedRowSelectionSnapshot,
): void {
  const resolveNode = (ep: RowSelectionEndpoint): { node: Node; offset: number } | null => {
    if (!ep.inRow) return ep.node.isConnected ? { node: ep.node, offset: ep.offset } : null;
    const cell = row.querySelector<HTMLElement>(`.molbio-smsa-cell[data-pos="${ep.pos}"]`);
    const textNode = cell?.firstChild;
    if (!textNode) return null;
    const maxOffset = textNode.textContent?.length ?? 0;
    return { node: textNode, offset: Math.max(0, Math.min(ep.offset, maxOffset)) };
  };
  const anchorTarget = resolveNode(snapshot.anchor);
  const focusTarget = resolveNode(snapshot.focus);
  if (!anchorTarget || !focusTarget) return;

  const sel = snapshot.selection;
  if (typeof sel.setBaseAndExtent === "function") {
    try {
      sel.setBaseAndExtent(anchorTarget.node, anchorTarget.offset, focusTarget.node, focusTarget.offset);
      return;
    } catch {
      // Fall through to Range-based restoration when setBaseAndExtent is unsupported.
    }
  }
  try {
    const doc = row.ownerDocument;
    const range = doc.createRange();
    let start = anchorTarget;
    let end = focusTarget;
    if (snapshot.anchor.inRow && snapshot.focus.inRow) {
      const reversed =
        snapshot.anchor.pos > snapshot.focus.pos
        || (snapshot.anchor.pos === snapshot.focus.pos && snapshot.anchor.offset > snapshot.focus.offset);
      if (reversed) {
        start = focusTarget;
        end = anchorTarget;
      }
    } else if (
      typeof anchorTarget.node.compareDocumentPosition === "function"
      && (anchorTarget.node.compareDocumentPosition(focusTarget.node) & Node.DOCUMENT_POSITION_PRECEDING) !== 0
    ) {
      start = focusTarget;
      end = anchorTarget;
    }
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {
    // Ignore selection restoration failures when the host document is detached.
  }
}

interface CodonLaneFocusSnapshot {
  hadFocus: boolean;
  codonStart: string;
  codonEnd: string;
  frame: string;
  laneId: string;
  rovingRow: string;
  footprintStart: string;
}

function captureCodonLaneFocus(lane: HTMLElement): CodonLaneFocusSnapshot | null {
  const activeEl = lane.ownerDocument?.activeElement;
  const focusedCodon =
    activeEl instanceof HTMLElement && lane.contains(activeEl)
      ? activeEl.closest<HTMLElement>(".molbio-smsa-aa-codon[data-codon-start][data-codon-end]")
      : null;
  const target = focusedCodon
    ?? lane.querySelector<HTMLElement>('.molbio-smsa-aa-codon[tabindex="0"][data-codon-start][data-codon-end]');
  if (!target) return null;
  return {
    hadFocus: focusedCodon !== null,
    codonStart: target.dataset.codonStart ?? "",
    codonEnd: target.dataset.codonEnd ?? "",
    frame: target.dataset.frame ?? "",
    laneId: target.dataset.translationLaneId ?? "",
    rovingRow: target.dataset.rovingRow ?? "0",
    footprintStart: target.dataset.footprintStart ?? "",
  };
}

function restoreCodonLaneFocus(
  lane: HTMLElement,
  snapshot: CodonLaneFocusSnapshot | null,
): void {
  if (!snapshot) {
    initializeSangerAaCodonRovingLane(lane);
    return;
  }
  const codons = sangerAaCodonsInVisualOrder(lane);
  let match = codons.find((cell) =>
    cell.dataset.codonStart === snapshot.codonStart
    && cell.dataset.codonEnd === snapshot.codonEnd
    && cell.dataset.frame === snapshot.frame
    && (cell.dataset.translationLaneId ?? "") === snapshot.laneId
    && (snapshot.footprintStart === "" || (cell.dataset.footprintStart ?? "") === snapshot.footprintStart),
  ) ?? null;
  if (!match && snapshot.hadFocus && codons.length > 0) {
    const targetStart = Number(snapshot.codonStart);
    const sameRow = codons.filter((cell) => (cell.dataset.rovingRow ?? "0") === snapshot.rovingRow);
    const pool = sameRow.length > 0 ? sameRow : codons;
    match = pool.reduce((best, candidate) => {
      const bestDist = Math.abs(Number(best.dataset.codonStart ?? "0") - targetStart);
      const candDist = Math.abs(Number(candidate.dataset.codonStart ?? "0") - targetStart);
      return candDist < bestDist ? candidate : best;
    });
  }
  const active = initializeSangerAaCodonRovingLane(lane, match);
  if (snapshot.hadFocus && active) {
    active.focus({ preventScroll: true });
  }
}

interface CanvasReadPalette {
  textColor: string;
  mutedColor: string;
  accentColor: string;
  mismatchBg: string;
  mismatchColor: string;
  nBg: string;
  lowQualityColor: string;
  sourceCodonBg: string;
  sourceCodonBorder: string;
  fontFamily: string;
}

interface SangerReadLayoutIndices {
  doc: SangerMSADocument;
  readDensity: ReadDensityMode;
  globalTracesOn: boolean;
  traceLaneCount: number;
  traceLaneIndexById: Map<string, number>;
  visibleReadCount: number;
  visibleReadIndexById: Map<string, number>;
}

function flushVirtualLanes(state: MSAViewState): void {
  if (state.virtualReferenceLanes) {
    for (const lane of [...state.virtualReferenceLanes]) lane.update();
  }
  for (const lane of [...state.virtualReadLanes]) lane.update();
}

function registerVirtualReferenceLane(
  state: Pick<MSAViewState, "virtualReferenceLanes" | "bodyEl" | "cellPx">,
  hostEl: HTMLElement,
  laneWidth: number,
  onWindowChange: (win: VirtualBaseWindow) => void,
): () => void {
  const handles = (state.virtualReferenceLanes ??= new Set<VirtualReadLaneHandle>());
  const virtualHost = hostEl as VirtualLaneHostElement;
  virtualHost[VIRTUAL_LANE_DISPOSE_KEY]?.();

  let disposed = false;
  let wasConnected = hostEl.isConnected;
  let lastWindow: VirtualBaseWindow | null = null;

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    handles.delete(handle);
    if (virtualHost[VIRTUAL_LANE_DISPOSE_KEY] === dispose) {
      delete virtualHost[VIRTUAL_LANE_DISPOSE_KEY];
    }
    delete hostEl.dataset.molbioVirtualLane;
  };

  const handle: VirtualReadLaneHandle = {
    update: () => {
      if (disposed) {
        handles.delete(handle);
        return;
      }
      if (hostEl.isConnected) {
        wasConnected = true;
      } else if (wasConnected) {
        dispose();
        return;
      }
      const body = state.bodyEl ?? null;
      const viewportLeft = viewportLeftForBody(body, 0);
      const viewportWidth = body?.clientWidth ?? 0;
      const overscanPx = virtualLaneOverscanPx(state.cellPx, viewportWidth);
      const win = computeVirtualBaseWindow(viewportLeft, viewportWidth, laneWidth, overscanPx, state.cellPx);
      lastWindow = win;
      onWindowChange(win);
    },
    dispose,
    coversViewport: (scrollLeft: number, clientWidth: number): boolean => {
      if (disposed || !hostEl.isConnected) return true;
      if (!lastWindow) return false;
      const body = state.bodyEl ?? null;
      const visLeft = Math.max(0, scrollLeft - currentNamePanelWidth(body));
      const visRight = Math.min(laneWidth, scrollLeft + clientWidth);
      if (visRight <= visLeft) return true;
      return lastWindow.leftPx <= visLeft && lastWindow.leftPx + lastWindow.widthPx >= visRight;
    },
  };

  hostEl.dataset.molbioVirtualLane = "true";
  virtualHost[VIRTUAL_LANE_DISPOSE_KEY] = dispose;
  handles.add(handle);
  handle.update();

  // Guard against pre-scroll rebuilds that replace a lane before it is ever
  // observed as connected during a scroll update.
  if (!wasConnected) {
    queueMicrotask(() => {
      if (disposed) return;
      if (hostEl.isConnected) {
        wasConnected = true;
      } else if (!state.bodyEl || state.bodyEl.isConnected) {
        dispose();
      }
    });
  }

  return dispose;
}

interface SangerMsaSessionState {
  selectedReadId: string | null;
  mismatch: { readId: string; pos: number };
  sortBy: SortBy;
  qualityThreshold: number;
  globalTracesOn: boolean;
  translationFrame: TranslationFrame;
  showConsensusRow: boolean;
  showAssembly: boolean;
  assemblyExpanded: boolean;
  showFeatures: boolean;
  showDnaRows: boolean;
  showSequenceAxis: boolean;
  showAlignmentAxis: boolean;
  showPrimers: boolean;
  readDensity: ReadDensityMode;
  /** Horizontal zoom (pixels per base), so the view returns at the size it was left. */
  cellPx: number;
  /** Reads the scientist expanded or collapsed, so the choice survives a remount after a write. */
  collapsed: Record<string, boolean>;
}

/** Horizontal zoom steps, in pixels per base. */
const SANGER_MSA_ZOOM_STEPS = [8, 14, 20, 28] as const;

const SANGER_MSA_SESSION_STATE = new Map<string, Partial<SangerMsaSessionState>>();

function normalizeMsaSessionKey(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function loadSangerMsaSessionState(key: string | null): Partial<SangerMsaSessionState> {
  return key ? { ...(SANGER_MSA_SESSION_STATE.get(key) ?? {}) } : {};
}

function persistSangerMsaSessionPatch(
  state: MSAViewState,
  patch: Partial<SangerMsaSessionState>,
): void {
  if (!state.sessionKey) return;
  const prev = SANGER_MSA_SESSION_STATE.get(state.sessionKey) ?? {};
  SANGER_MSA_SESSION_STATE.set(state.sessionKey, { ...prev, ...patch });
}

type ManualOffsetSaveState = "pending" | "saving" | "saved" | "error";

function updateManualOffsetSaveStatus(
  root: HTMLElement,
  status: ManualOffsetSaveState,
  text: string,
): void {
  const el = root.querySelector<HTMLElement>(".molbio-smsa-layout-save-status");
  if (!el) return;
  el.hidden = false;
  el.dataset.saveState = status;
  el.textContent = text;
  el.classList.toggle("molbio-smsa-header-ok-chip", status === "saved");
  el.classList.toggle("molbio-smsa-header-mm-chip", status !== "saved");
  if (status === "error") {
    el.setAttribute("role", "button");
    el.setAttribute("tabindex", "0");
    el.setAttribute(
      "aria-label",
      `${text}. Activate to retry.`,
    );
  } else {
    el.setAttribute("role", "status");
    el.removeAttribute("tabindex");
    el.setAttribute("aria-label", text);
  }
}

function chooseSelectedReadId(doc: SangerMSADocument, preferred: string | null | undefined): string | null {
  const visible = doc.reads.filter((read) => !read.viewState.hidden);
  if (preferred && visible.some((read) => read.id === preferred)) return preferred;
  return visible[0]?.id ?? null;
}

function findVisibleReadById(doc: SangerMSADocument, readId: string | null): SangerRead | null {
  if (!readId) return null;
  return doc.reads.find((read) => read.id === readId && !read.viewState.hidden) ?? null;
}

function visibleReadCount(doc: SangerMSADocument): number {
  return doc.reads.reduce((count, read) => count + (read.viewState.hidden ? 0 : 1), 0);
}

const CONSENSUS_ONLY_REVIEW = "Consensus only · no independent reference";

function ambiguousReadLabels(doc: SangerMSADocument): string[] {
  return doc.reads.filter(r => !r.viewState.hidden && r.alignment.placement?.status === "ambiguous")
    .map(r => `${r.name}: ${sangerPlacementLabel(r.alignment.placement, r.alignment.circularReferenceLength)} (excluded)`);
}

function hydrateReviewDecisions(doc: SangerMSADocument): boolean {
  const fresh = isSangerVerificationEvidenceFresh(doc.reviewSnapshot, doc);
  doc.differenceDecisions = fresh ? doc.reviewSnapshot?.differenceDecisions ?? [] : [];
  return fresh;
}

function referenceFreeReview(doc: SangerMSADocument): string {
  return doc.template.templateSource === "synthesized" && !doc.options.consensusOnly
    ? "Reference-free synthesized consensus · no independent reference" : CONSENSUS_ONLY_REVIEW;
}

/** Resolve saved claims and source bytes afresh before producing a report. */
export async function prepareSangerReviewForExport(source: SangerMSADocument, app = sangerExportApps.get(source)): Promise<SangerMSADocument> {
  const snapshot = source.reviewSnapshot;
  const stale = (): SangerMSADocument => ({
    ...source, reviewSnapshot: undefined, differenceDecisions: [],
    reviewExportWarning: "Saved evidence is stale or unavailable. Review again.",
  });
  if (!app) return source;
  if (!snapshot) return source.multipleBlocks || source.sourceRevision?.revision
    ? { ...source, differenceDecisions: [], reviewExportWarning: "This alignment has no saved review." } : source;
  const path = source.sourceRevision?.path ?? snapshot.reviewedSources?.[0]?.path;
  const reference = source.template.sourcePath;
  if (!path || !reference || !snapshot.evidenceHash || !isSangerVerificationEvidenceFresh(snapshot, source)) return stale();
  try {
    const host = app.vault.getAbstractFileByPath(path);
    if (!(host instanceof TFile)) return stale();
    const text = await app.vault.read(host);
    const fields = parseSourceFrontmatter(text).frontmatter;
    const blocks = sangerReviewBlocks(text);
    const block = blocks.filter(candidate => !source.blockId || source.blockId === candidate.blockId);
    if (!fields || block.length !== 1 || (source.blockRevision
      && source.blockRevision !== computeVaultRevision(block[0].body.replace(/\r\n?/g, "\n").trim()))) return stale();
    const record = msaReviewForBlock(fields, source.blockId, blocks.length > 1);
    const saved = record && readFlatMsaSnapshot(record);
    if (!saved || saved.evidenceHash !== snapshot.evidenceHash || !isSangerVerificationEvidenceFresh(saved, source)) return stale();
    const live = new Map([[path, fields]]);
    const hashes = await loadSangerReviewEvidenceHashes(app, [path], undefined, live);
    const fingerprints = () => new Set([computeSangerReviewedReferenceFingerprint(source.template)]);
    const state = msaReviewState(app, path, reference, live, fingerprints, hashes, source.blockId);
    if (!hashes.sourceEvidenceHashes?.has(snapshot.evidenceHash) || state !== saved.status
      || app.vault.getAbstractFileByPath(path) !== host || await app.vault.read(host) !== text) return stale();
    return { ...source, reviewSnapshot: saved, differenceDecisions: saved.differenceDecisions ?? [] };
  } catch { return stale(); }
}

/** Derive a fresh export without mutating the interactive document. */
function reviewForExport(source: SangerMSADocument) {
  const doc = { ...source };
  const unchecked = !!source.reviewSnapshot && !!source.reviewSnapshot.reviewedSources?.length && sangerExportApps.has(source);
  const fresh = !unchecked && hydrateReviewDecisions(doc);
  if (!fresh) doc.differenceDecisions = [];
  const stale = !!doc.reviewExportWarning || (!!doc.reviewSnapshot?.status || !!doc.multipleBlocks) && !fresh;
  const gate = doc.options.consensusOnly || doc.template.templateSource === "synthesized" ? null : assessSangerVerification(doc, {
    reviewedSpan: fresh ? doc.reviewSnapshot?.reviewedSpan ?? null : stale ? null : defaultSangerReviewSpan(doc),
    reviewedFeature: fresh ? doc.reviewSnapshot?.reviewedFeature ?? null : undefined,
  });
  if (gate && stale) {
    gate.warningReasons.push(doc.reviewExportWarning ?? "No current saved review for this alignment.");
    gate.status = "unverified";
    gate.verdictLabel = "Review required";
  } else if (gate?.status === "verified" && fresh && doc.reviewSnapshot?.status !== "verified") {
    gate.status = doc.reviewSnapshot?.status ?? "unverified";
    gate.verdictLabel = gate.status === "warning" ? "Warning" : "Review required";
  }
  return { doc, gate };
}

function isEvidenceRead(read: SangerRead): boolean {
  return !read.viewState.hidden && isAcceptedAlignment(read.alignment) && !sangerReadNonEvidenceLabel(read);
}

/**
 * With no template, the view does not grade a read compared with a consensus
 * built from itself. That is decided by the reads that built the consensus,
 * not by the reads accepted later: the alignment holds this read alone and the
 * consensus is this read's sequence. A second read that helped build it keeps
 * the grade, even once it is weak or hidden.
 */
const SELF_CONSENSUS_LABEL = "No independent reference";
const SELF_CONSENSUS_HINT = "The consensus is built from this read alone, so nothing checks it";
export function isSelfConsensusRead(
  doc: Pick<SangerMSADocument, "options" | "reads"> & { template: Pick<SangerMSADocument["template"], "sequence"> },
  read: SangerRead,
): boolean {
  return doc.options.consensusOnly && doc.reads.length === 1 && doc.reads[0] === read
    && !read.viewState.hidden && isAcceptedAlignment(read.alignment)
    && doc.template.sequence === read.sequence.toUpperCase().replace(/\s/g, "");
}

function alignedReadCount(doc: SangerMSADocument): number {
  return independentSangerReads(sangerObservationReads(doc)).filter(isEvidenceRead).length;
}

function confidenceCounts(doc: SangerMSADocument): Record<SangerAlignmentConfidence, number> {
  const counts: Record<SangerAlignmentConfidence, number> = {
    accepted: 0,
    weak: 0,
    unaligned: 0,
  };
  for (const read of doc.reads) {
    if (read.viewState.hidden) continue;
    counts[alignmentConfidence(read.alignment)]++;
  }
  return counts;
}

function measuredTraceCount(doc: SangerMSADocument): number {
  return doc.reads.reduce((count, read) => (
    read.viewState.hidden || !read.trace || read.trace.synthesized || read.trace.untrusted ? count : count + 1
  ), 0);
}

/** The Q20+ count: evidence reads only, so it never sits beside "no read gives Q20 evidence". */
function evidenceQualityValue(doc: SangerMSADocument): string {
  const passing = independentSangerReads(sangerObservationReads(doc)).filter((read) => {
    const meanQ = isEvidenceRead(read) ? computeMeanQuality(read.quality) : null;
    return meanQ !== null && meanQ >= doc.options.qualityThreshold;
  }).length;
  return `${passing} of ${alignedReadCount(doc)}`;
}

// The counts line reads as plain words ("1 does not align");
// a count that leads its words puts its value first.
const VALUE_FIRST_METRICS = new Set(["aligned", "weak", "unaligned", "hidden"]);

function addHeaderMetric(parent: HTMLElement, key: string, label: string, value: string): void {
  const item = parent.createSpan({
    cls: "molbio-smsa-header-metric",
    attr: { "data-summary-metric": key },
  });
  const valueFirst = VALUE_FIRST_METRICS.has(key);
  setPassiveSangerHint(item, valueFirst ? `${value} ${label}` : `${label} ${value}`);
  if (valueFirst) item.createSpan({ cls: "molbio-smsa-header-metric-value", text: value });
  item.createSpan({ cls: "molbio-smsa-header-metric-label", text: label });
  if (!valueFirst) item.createSpan({ cls: "molbio-smsa-header-metric-value", text: value });
  // The counts line leaves out a count that is zero ("Weak 0").
  item.style.display = value === "0" ? "none" : "";
}

function updateHeaderMetric(
  root: HTMLElement,
  key: string,
  label: string,
  value: string,
): void {
  const item = root.querySelector<HTMLElement>(`[data-summary-metric="${key}"]`);
  if (!item) return;
  const labelEl = item.querySelector<HTMLElement>(".molbio-smsa-header-metric-label");
  const valueEl = item.querySelector<HTMLElement>(".molbio-smsa-header-metric-value");
  if (labelEl) labelEl.textContent = label;
  if (valueEl) valueEl.textContent = value;
  setPassiveSangerHint(item, VALUE_FIRST_METRICS.has(key) ? `${value} ${label}` : `${label} ${value}`);
  item.style.display = value === "0" ? "none" : "";
}

/** Keep summary chrome truthful after any in-place read mutation. */
function refreshHeaderSummary(root: HTMLElement, doc: SangerMSADocument, state: MSAViewState): void {
  const visibleReads = visibleReadCount(doc);
  const alignedReads = alignedReadCount(doc);
  const traceReads = measuredTraceCount(doc);
  const hiddenReads = Math.max(0, doc.reads.length - visibleReads);

  const subtitle = root.querySelector<HTMLElement>("[data-summary-role='subtitle']");
  if (subtitle) {
    subtitle.textContent = `${visibleReads} visible of ${doc.reads.length} read${doc.reads.length !== 1 ? "s" : ""} · ${doc.template.sequence.length.toLocaleString()} bp`;
  }
  const ambiguous = ambiguousReadLabels(doc);
  updateHeaderMetric(root, "placement", "ambiguous placement", String(ambiguous.length));
  const placementMetric = root.querySelector<HTMLElement>("[data-summary-metric='placement']");
  if (placementMetric && ambiguous.length) setPassiveSangerHint(placementMetric, ambiguous.join(" · "));
  updateHeaderMetric(root, "aligned", doc.options.consensusOnly ? "measured" : "used as evidence", `${alignedReads} of ${visibleReads} reads`);
  const counts = confidenceCounts(doc);
  updateHeaderMetric(root, "weak", "weak", String(counts.weak));
  updateHeaderMetric(root, "unaligned", "does not align", String(counts.unaligned));
  updateHeaderMetric(root, "hidden", "hidden", String(hiddenReads));
  updateHeaderMetric(root, "trace", "traces", `${traceReads} of ${visibleReads}`);
  updateHeaderMetric(
    root,
    "quality",
    `Q${doc.options.qualityThreshold}+`,
    evidenceQualityValue(doc),
  );

  // With a save control, its render shows the gate it saves (with any saved decisions).
  if (doc.options.consensusOnly || doc.template.templateSource === "synthesized") {
    const verdict = root.querySelector<HTMLElement>("[data-summary-role='verdict']");
    if (verdict) verdict.textContent = referenceFreeReview(doc);
  } else if (!state.refreshVerificationControl || state.surface === "trace-review") {
    renderHeaderVerdict(root, assessSangerVerification(doc, {
      reviewedSpan: state.surface === "trace-review" ? null : defaultSangerReviewSpan(doc),
    }));
  }

  const mismatchChip = root.querySelector<HTMLElement>("[data-summary-role='mismatches']");
  if (mismatchChip) {
    mismatchChip.className = headerDifferenceChipClass(doc, state.allMismatchTotal);
    mismatchChip.textContent = formatDocumentReviewVariantSummary(
      doc, state.allMismatches,
      state.allMismatchTotal,
    );
    setPassiveSangerHint(mismatchChip, "Differences across aligned reads and alignment columns");
  }
  root.dataset.reviewVariantsShown = String(state.allMismatches.length);
  root.dataset.reviewVariantsTotal = String(state.allMismatchTotal);

  const restoreHidden = state.restoreHiddenBtn ?? root.querySelector<HTMLButtonElement>("[data-action='restore-hidden-reads']");
  if (restoreHidden) {
    restoreHidden.disabled = hiddenReads === 0;
    restoreHidden.setAttribute("aria-label", hiddenReads > 0
      ? `Restore ${hiddenReads} hidden read${hiddenReads === 1 ? "" : "s"}`
      : "No hidden reads to restore");
    const stateEl = restoreHidden.querySelector<HTMLElement>(".molbio-smsa-settings-state");
    if (stateEl) stateEl.textContent = hiddenReads > 0 ? `${hiddenReads} hidden` : "None";
  }

  updateMismatchNavDisplay(root, state);
}

function requestSangerPosition(root: Element | null | undefined, pos: number): void {
  const win = root?.ownerDocument.defaultView;
  if (root && win) root.dispatchEvent(new win.CustomEvent(SANGER_MSA_SELECT_POSITION_EVENT, { detail: { pos } }));
}

function renderHeaderVerdict(scope: ParentNode | null | undefined, gate: SangerVerificationGate): void {
  const el = scope?.querySelector<HTMLElement>("[data-summary-role='verdict']");
  if (!el) return;
  const { text, tone } = sangerVerdictHeadline(gate);
  el.className = `molbio-smsa-header-verdict is-${tone}`;
  el.textContent = text;
  const gaps = scope?.querySelector<HTMLElement>(".molbio-smsa-uncovered");
  if (!gaps) return;
  gaps.replaceChildren();
  let next = 1;
  const overflow: number[] = [];
  let shown = 0;
  const jump = (start: number, end: number): void => {
    if (start > end) return;
    if (shown === 4) { overflow.push(start); return; }
    shown++;
    if (!gaps.childNodes.length) gaps.append("Uncovered: ");
    const chip = gaps.createEl("button", { text: start === end ? String(start) : `${start}–${end}`, attr: { type: "button" } });
    chip.onclick = () => requestSangerPosition(gaps.closest(".molbio-smsa-root"), start);
  };
  for (const span of gate.coveredReferenceSpans) {
    jump(next, span.start - 1);
    next = span.end + 1;
  }
  jump(next, gate.templateLength);
  if (overflow.length) {
    const more = gaps.createEl("button", { text: `Next gap (+${overflow.length})`, attr: { type: "button" } });
    let index = 0;
    more.onclick = () => {
      requestSangerPosition(gaps.closest(".molbio-smsa-root"), overflow[index]);
      index = (index + 1) % overflow.length;
    };
  }
}

/** No evidence reads is not a pass: the chip is neutral, never "No differences". */
function headerDifferenceChipClass(doc: SangerMSADocument, total: number): string {
  return total > 0 ? "molbio-smsa-header-mm-chip"
    : `molbio-smsa-header-ok-chip${alignedReadCount(doc) === 0 ? " is-none" : ""}`;
}

function syncCanvasReadLaneMode(root: HTMLElement, doc: SangerMSADocument, state: MSAViewState): void {
  let visibleLaneCells = 0;
  for (const read of doc.reads) {
    if (read.viewState.hidden) continue;
    const laneLength = read.alignment.templateStart > 0
      ? read.alignment.alignedTemplate.length
      : read.sequence.length;
    visibleLaneCells = Math.min(Number.MAX_SAFE_INTEGER, visibleLaneCells + Math.max(0, laneLength));
  }
  state.useCanvasReadLanes = shouldUseCanvasReadLanes(
    visibleReadCount(doc),
    doc.template.sequence.length,
    state.readDensity,
    visibleLaneCells,
  );
  root.dataset.readRenderer = state.useCanvasReadLanes ? "canvas" : "dom";
}

function syncGlobalTraceVisibility(doc: SangerMSADocument, visible: boolean): void {
  for (const read of doc.reads) {
    if (read.trace !== null || doc.options.showTraces) {
      read.viewState.showTrace = visible;
    }
  }
}

/** A read that does not align starts collapsed; a toggle sets an explicit state that wins. */
function readCollapsed(read: SangerRead): boolean {
  return read.viewState.collapsed ?? alignmentConfidence(read.alignment) === "unaligned";
}

/** True only when this expanded, aligned read will actually paint a trace lane. */
export function shouldRenderReadTraceLane(
  read: SangerRead,
  doc: SangerMSADocument,
  density: ReadDensityMode,
): boolean {
  return !readCollapsed(read)
    && read.alignment.templateStart > 0
    && !readDensityProfile(density).hidesTraceCanvas
    && (read.viewState.showTrace || (doc.options.showTraces && read.trace === null));
}

function selectSangerRead(
  readId: string,
  doc: SangerMSADocument,
  state: MSAViewState,
  opts: { scrollRow?: boolean } = {},
): void {
  const read = findVisibleReadById(doc, readId);
  if (!read) return;
  state.selectedReadId = read.id;
  persistSangerMsaSessionPatch(state, { selectedReadId: read.id });
  updateSelectedReadStatus(doc, state);
  if (state.rootEl) updateSelectedReadAffordances(state.rootEl, state);
  if (opts.scrollRow && state.rootEl) {
    state.rootEl
      .querySelector<HTMLElement>(`.molbio-smsa-read-track[data-read-id="${cssEscape(read.id)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }
}

function currentMismatch(state: MSAViewState): EnrichedMismatch | null {
  return state.mismatchIdx >= 0 ? state.allMismatches[state.mismatchIdx] ?? null : null;
}

function boundedMarkerElements(
  root: ParentNode,
  selector: string,
  position: number,
  rangePrefix: "pos" | "alignment-col" = "pos",
): HTMLElement[] {
  const startKey = rangePrefix === "pos" ? "rangeStart" : "rangeAlignmentColStart";
  const endKey = rangePrefix === "pos" ? "rangeEnd" : "rangeAlignmentColEnd";
  return Array.from(root.querySelectorAll<HTMLElement>(selector)).filter((element) => {
    const start = Number(element.dataset[startKey]);
    const end = Number(element.dataset[endKey]);
    return Number.isFinite(start) && Number.isFinite(end) && position >= start && position <= end;
  });
}

function currentMismatchElements(root: HTMLElement, state: MSAViewState): HTMLElement[] {
  const mm = currentMismatch(state);
  if (!mm) return [];
  const readSelector = `.molbio-smsa-read-track[data-read-id="${cssEscape(mm.readId)}"]`;
  const readTrack = root.querySelector<HTMLElement>(readSelector);
  const elements: HTMLElement[] = [];
  if (readTrack) {
    elements.push(...Array.from(
      readTrack.querySelectorAll<HTMLElement>(primaryReviewVariantCellSelector(mm)),
    ));
    const eventClass = mm.type === "insertion"
      ? ".is-insert"
      : mm.type === "deletion"
      ? ".is-gap"
      : ".is-mismatch";
    elements.push(...boundedMarkerElements(
      readTrack,
      `.molbio-smsa-canvas-mm${eventClass}`,
      mm.alignmentCol,
      "alignment-col",
    ));
    if (isSubstitutionVariant(mm)) {
      elements.push(...Array.from(
        readTrack.querySelectorAll<HTMLElement>(
          `.molbio-smsa-trace-mm[data-pos="${mm.pos}"]`,
        ),
      ));
      elements.push(...boundedMarkerElements(readTrack, ".molbio-smsa-trace-mm", mm.alignmentCol, "alignment-col"));
    }
  }
  // Coverage and selected-read ticks mark substitutions only. Do not light a
  // substitution tick at the same boundary while an insertion/deletion is the
  // active typed review variant.
  if (isSubstitutionVariant(mm)) {
    elements.push(
      ...Array.from(
        root.querySelectorAll<HTMLElement>(
          `.molbio-smsa-cov-mm-tick[data-read-id="${cssEscape(mm.readId)}"][data-pos="${mm.pos}"]`,
        ),
      ),
    );
    elements.push(...boundedMarkerElements(
      root,
      `.molbio-smsa-cov-mm-tick[data-read-id="${cssEscape(mm.readId)}"]`,
      mm.pos,
    ));
    elements.push(
      ...Array.from(
        root.querySelectorAll<HTMLElement>(
          `.molbio-smsa-selected-mismatch-tick[data-read-id="${cssEscape(mm.readId)}"][data-pos="${mm.pos}"]`,
        ),
      ),
    );
    elements.push(...boundedMarkerElements(
      root,
      `.molbio-smsa-selected-mismatch-tick[data-read-id="${cssEscape(mm.readId)}"]`,
      mm.pos,
    ));
  }
  return [...new Set(elements)];
}

/** Mark the selected template base so a difference reads against its column. */
function syncSelectedTemplateBase(root: HTMLElement, state: MSAViewState): void {
  for (const el of Array.from(root.querySelectorAll<HTMLElement>(".is-selected-template-base"))) {
    el.classList.remove("is-selected-template-base");
    el.removeAttribute("aria-current");
  }
  const pos = state.selectedTemplatePos;
  if (pos === null) {
    delete root.dataset.selectedTemplatePos;
    return;
  }
  root.dataset.selectedTemplatePos = String(pos);
  const cell = root.querySelector<HTMLElement>(
    `.molbio-smsa-template-track .molbio-smsa-base-row.is-template .molbio-smsa-cell[data-pos="${pos}"]`,
  ) ?? root.querySelector<HTMLElement>(
    `.molbio-smsa-consensus-track .molbio-smsa-base-row.is-consensus .molbio-smsa-cell[data-pos="${pos}"]`,
  );
  if (!cell) return;
  cell.classList.add("is-selected-template-base");
  cell.setAttribute("aria-current", "true");
}

function syncCurrentMismatchAffordances(root: HTMLElement, state: MSAViewState): void {
  syncSelectedTemplateBase(root, state);
  for (const el of Array.from(root.querySelectorAll<HTMLElement>(".is-current-mismatch"))) {
    el.classList.remove("is-current-mismatch");
  }

  const mm = currentMismatch(state);
  if (!mm) {
    for (const row of Array.from(root.querySelectorAll<HTMLElement>(".molbio-smsa-find-row[aria-selected]"))) {
      row.removeAttribute("aria-selected");
    }
    return;
  }

  for (const el of currentMismatchElements(root, state)) {
    el.classList.add("is-current-mismatch");
  }

  for (const row of Array.from(root.querySelectorAll<HTMLElement>(".molbio-smsa-find-row"))) {
    const selected = row.dataset.variantKey === primaryReviewVariantKey(mm);
    row.classList.toggle("is-active", selected);
    if (selected) {
      row.setAttribute("aria-selected", "true");
    } else {
      row.removeAttribute("aria-selected");
    }
  }
}

export interface SangerSourceCodonSelection {
  start: number;
  end: number;
  frame: number;
  laneId: string;
  codon: string;
  aa: string;
  sourceColumns: number[];
  highlightedBaseCount: number;
}

interface SangerSourceCodonApplyResult {
  highlightedBaseCount: number;
  selectedAaCount: number;
}

function sangerAaCodonLaneId(el: HTMLElement): string {
  return el.dataset.translationLaneId
    ?? el.closest<HTMLElement>(".molbio-smsa-custom-translation-track")?.dataset.customLaneId
    ?? "template";
}

function sangerAaCodonsInVisualOrder(lane: HTMLElement): HTMLElement[] {
  return Array.from(
    lane.querySelectorAll<HTMLElement>(
      ".molbio-smsa-aa-codon[data-codon-start][data-codon-end]",
    ),
  ).sort((a, b) => {
    const rowA = Number(a.dataset.rovingRow ?? "0");
    const rowB = Number(b.dataset.rovingRow ?? "0");
    const startA = Number(a.dataset.footprintStart ?? a.dataset.codonStart ?? "0");
    const startB = Number(b.dataset.footprintStart ?? b.dataset.codonStart ?? "0");
    return rowA - rowB || startA - startB;
  });
}

/** Ensure a translation lane contributes exactly one stop to the Tab order. */
export function initializeSangerAaCodonRovingLane(
  lane: HTMLElement,
  preferred: HTMLElement | null = null,
): HTMLElement | null {
  const codons = sangerAaCodonsInVisualOrder(lane);
  if (codons.length === 0) return null;
  const active = preferred && codons.includes(preferred)
    ? preferred
    : codons.find((codon) => codon.tabIndex === 0)
      ?? codons.find((codon) => codon.getAttribute("aria-current") === "true")
      ?? codons[0];
  for (const codon of codons) codon.tabIndex = codon === active ? 0 : -1;
  lane.dataset.rovingTabstop = "codon";
  return active;
}

function setSangerAaCodonRovingTarget(target: HTMLElement): boolean {
  const lane = target.closest<HTMLElement>(".molbio-smsa-translation-lane");
  if (!lane) return false;
  return initializeSangerAaCodonRovingLane(lane, target) === target;
}

/**
 * Move the single active codon tab stop within its visual lane. Arrow keys
 * move spatially left/right; Home/End jump to the lane edges. Selection is
 * intentionally unchanged until Enter/Space activates the focused residue.
 */
export function handleSangerAaCodonRovingKeydown(
  event: KeyboardEvent,
): HTMLElement | null {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return null;
  const targetNode = event.target;
  const target = targetNode && typeof (targetNode as Element).closest === "function"
    ? (targetNode as Element).closest<HTMLElement>(
      ".molbio-smsa-aa-codon[data-codon-start][data-codon-end]",
    )
    : null;
  const lane = target?.closest<HTMLElement>(".molbio-smsa-translation-lane") ?? null;
  if (!target || !lane) return null;

  const codons = sangerAaCodonsInVisualOrder(lane);
  const currentIndex = codons.indexOf(target);
  if (currentIndex < 0 || codons.length === 0) return null;
  const nextIndex = event.key === "Home"
    ? 0
    : event.key === "End"
      ? codons.length - 1
      : event.key === "ArrowLeft"
        ? Math.max(0, currentIndex - 1)
        : Math.min(codons.length - 1, currentIndex + 1);
  const next = codons[nextIndex];
  initializeSangerAaCodonRovingLane(lane, next);
  next.focus({ preventScroll: true });
  next.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  event.preventDefault();
  event.stopPropagation();
  return next;
}

function sangerCodonSourceColumns(codon: TranslatedCodon): number[] {
  if (Array.isArray(codon.sourceColumns) && codon.sourceColumns.length > 0) {
    return codon.sourceColumns
      .map((col) => Number(col))
      .filter((col) => Number.isInteger(col) && col > 0)
      .sort((a, b) => a - b);
  }
  const out: number[] = [];
  for (let col = codon.start; col <= codon.end; col++) out.push(col);
  return out;
}

function sangerSourceColumnsLabel(sourceColumns: readonly number[], start: number, end: number): string {
  if (
    sourceColumns.length === 3
    && sourceColumns[0] === start
    && sourceColumns[1] === start + 1
    && sourceColumns[2] === end
  ) {
    return `${start} through ${end}`;
  }
  return sourceColumns.join(", ");
}

function parseSangerSourceColumns(target: HTMLElement, start: number, end: number): number[] {
  const parsed = (target.dataset.sourceColumns ?? "")
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((col) => Number.isInteger(col) && col > 0)
    .sort((a, b) => a - b);
  if (parsed.length > 0) return parsed;

  const out: number[] = [];
  for (let col = start; col <= end; col++) out.push(col);
  return out;
}

export function clearSangerSourceCodonSelection(root: HTMLElement): void {
  root
    .querySelectorAll<HTMLElement>(".molbio-smsa-source-codon, .molbio-smsa-aa-codon.is-source-codon")
    .forEach((el) => {
      el.classList.remove("molbio-smsa-source-codon");
      el.classList.remove("is-source-codon");
      el.removeAttribute("aria-current");
    });
}

function clearSangerTooltipChrome(doc: Document): void {
  doc.querySelectorAll<HTMLElement>("[role='tooltip'], .tooltip").forEach((el) => el.remove());
}

function applySangerSourceCodonSelection(
  root: HTMLElement,
  selection: SangerSourceCodonSelection,
): SangerSourceCodonApplyResult {
  clearSangerSourceCodonSelection(root);
  const sourceColumnSet = new Set(selection.sourceColumns);

  let selectedAaCount = 0;
  root
    .querySelectorAll<HTMLElement>(".molbio-smsa-aa-codon[data-codon-start][data-codon-end][data-frame]")
    .forEach((el) => {
      const matches = el.dataset.codonStart === String(selection.start)
        && el.dataset.codonEnd === String(selection.end)
        && el.dataset.frame === String(selection.frame)
        && sangerAaCodonLaneId(el) === selection.laneId;
      if (!matches) return;
      el.classList.add("is-source-codon");
      el.setAttribute("aria-current", "true");
      selectedAaCount += 1;
    });

  if (selectedAaCount < 1) {
    return { highlightedBaseCount: 0, selectedAaCount };
  }

  const highlightedPositions = new Set<number>();
  root
    .querySelectorAll<HTMLElement>(
      [
        ".molbio-smsa-template-track .molbio-smsa-cell[data-pos]",
        ".molbio-smsa-consensus-track .molbio-smsa-cell[data-pos]",
        ".molbio-smsa-read-track .molbio-smsa-cell[data-pos]",
      ].join(", "),
    )
    .forEach((el) => {
      const pos = Number(el.dataset.pos ?? "");
      const selected = Number.isFinite(pos) && sourceColumnSet.has(pos);
      if (!selected) return;
      el.classList.add("molbio-smsa-source-codon");
      el.setAttribute("aria-current", "true");
      highlightedPositions.add(pos);
    });

  return {
    highlightedBaseCount: highlightedPositions.size,
    selectedAaCount,
  };
}

function syncSangerSourceCodonSelection(root: HTMLElement, state: MSAViewState): void {
  if (!state.selectedSourceCodon) {
    clearSangerSourceCodonSelection(root);
  } else {
    const result = applySangerSourceCodonSelection(root, state.selectedSourceCodon);
    if (result.selectedAaCount < 1) {
      const hasWindowedSource =
        root.querySelector(
          '.molbio-smsa-base-row.is-template[data-windowed="true"], .molbio-smsa-base-row.is-consensus[data-windowed="true"]',
        ) !== null;
      const laneId = state.selectedSourceCodon.laneId;
      const matchingLaneExists = hasWindowedSource && (
        laneId === "template"
          ? root.querySelector(
              ".molbio-smsa-template-track .molbio-smsa-translation-lane:not(.is-cds), .molbio-smsa-consensus-track .molbio-smsa-translation-lane:not(.is-cds)",
            ) !== null
          : laneId.startsWith("cds:")
            ? root.querySelector(".molbio-smsa-cds-lane .molbio-smsa-translation-lane.is-cds, .molbio-smsa-cds-translation-lane") !== null
            : root.querySelector(`.molbio-smsa-custom-translation-track[data-custom-lane-id="${cssEscape(laneId)}"]`) !== null
      );
      if (!matchingLaneExists) {
        state.selectedSourceCodon = null;
        clearSangerSourceCodonSelection(root);
      }
    } else {
      state.selectedSourceCodon = { ...state.selectedSourceCodon, highlightedBaseCount: result.highlightedBaseCount };
    }
  }
  flushVirtualLanes(state);
}

export function selectSangerSourceCodonForAaCell(
  root: HTMLElement,
  target: HTMLElement,
): SangerSourceCodonSelection | null {
  if (!target.classList.contains("molbio-smsa-aa-codon")) return null;
  const start = Number(target.dataset.codonStart ?? "");
  const end = Number(target.dataset.codonEnd ?? "");
  const frame = Number(target.dataset.frame ?? "");
  const validFrame = ([1, 2, 3, -1, -2, -3] as const).includes(frame as 1 | 2 | 3 | -1 | -2 | -3);
  if (!Number.isFinite(start) || !Number.isFinite(end) || !validFrame || end < start) return null;
  const sourceColumns = parseSangerSourceColumns(target, start, end);
  if (sourceColumns.length < 1) return null;

  const selection = {
    start,
    end,
    frame,
    laneId: sangerAaCodonLaneId(target),
    codon: target.dataset.codon ?? "",
    aa: target.dataset.aa ?? "",
    sourceColumns,
    highlightedBaseCount: 0,
  };
  const result = applySangerSourceCodonSelection(root, selection);
  if (result.selectedAaCount < 1) return null;
  selection.highlightedBaseCount = result.highlightedBaseCount;
  return selection;
}

export function handleSangerSourceCodonActivation(
  root: HTMLElement,
  event: MouseEvent | KeyboardEvent,
): SangerSourceCodonSelection | null {
  const key = (event as KeyboardEvent).key;
  if (typeof key === "string" && key.length > 0 && key !== "Enter" && key !== " ") {
    return null;
  }

  const targetNode = event.target;
  const target = targetNode && typeof (targetNode as Element).closest === "function"
    ? (targetNode as Element).closest<HTMLElement>(".molbio-smsa-aa-codon[data-codon-start][data-codon-end]")
    : null;
  if (!target) return null;

  clearSangerTooltipChrome(target.ownerDocument);
  const selected = selectSangerSourceCodonForAaCell(root, target);
  if (!selected) return null;
  if (setSangerAaCodonRovingTarget(target) && typeof key !== "string") {
    // preventDefault below suppresses the browser's pointer-focus behavior;
    // explicitly retain the clicked residue as this lane's future Tab stop.
    target.focus({ preventScroll: true });
  }
  event.preventDefault();
  event.stopPropagation();
  return selected;
}

function updateSelectedReadAffordances(root: HTMLElement, state: MSAViewState): void {
  const selectedReadId = state.selectedReadId;
  if (selectedReadId) {
    root.dataset.selectedReadId = selectedReadId;
  } else {
    delete root.dataset.selectedReadId;
  }

  const selector = [
    ".molbio-smsa-read-track[data-read-id]",
    ".molbio-smsa-cov-read[data-read-id]",
    ".molbio-smsa-assembly-read-bar[data-read-id]",
  ].join(",");
  for (const el of Array.from(root.querySelectorAll<HTMLElement>(selector))) {
    const selected = Boolean(selectedReadId && el.dataset.readId === selectedReadId);
    el.classList.toggle("is-selected-read", selected);
    if (el.classList.contains("molbio-smsa-read-track")) {
      el.classList.toggle("is-selected", selected);
      el.setAttribute("aria-selected", String(selected));
    } else if (selected) {
      el.setAttribute("aria-current", "true");
    } else {
      el.removeAttribute("aria-current");
    }
  }
}

function updateSelectedReadStatus(doc: SangerMSADocument, state: MSAViewState): void {
  const host = state.selectedStatusEl;
  if (!host) return;
  const read = findVisibleReadById(doc, state.selectedReadId);
  host.empty();
  host.classList.toggle("is-empty", !read);
  if (!read) {
    host.createSpan({
      cls: "molbio-smsa-selected-read-empty",
      text: "No read selected.",
    });
    return;
  }

  const title = host.createDiv({ cls: "molbio-smsa-selected-read-title" });
  title.createSpan({ cls: "molbio-smsa-selected-read-kicker", text: "Selected read" });
  title.createSpan({
    cls: "molbio-smsa-selected-read-name",
    text: read.name,
  }).dataset.fullText = read.name;

  const metrics = host.createDiv({ cls: "molbio-smsa-selected-read-metrics" });
  // Status, identity, coverage, differences and mean Q live once, in each
  // read's own panel beside its evidence. This bar adds what the
  // panel does not: the range, N calls, the base or difference in focus and
  // the signal.
  addSelectedMetric(metrics, "Range", formatReadRange(read, doc.template));
  const nCalls = readAlignedNCallCount(read);
  if (nCalls > 0) addSelectedMetric(metrics, "N calls", `${nCalls}, not counted`, "is-muted");
  const activeDifference = currentMismatch(state);
  if (activeDifference && activeDifference.readId === read.id && activeDifference.pos === state.selectedTemplatePos) {
    const [label, value] = describeSelectedDifference(activeDifference);
    addSelectedMetric(metrics, doc.options.consensusOnly && label === "Template base" ? "Alignment column" : label, value, "is-warning");
  } else if (state.selectedTemplatePos !== null) {
    const base = doc.template.sequence[state.selectedTemplatePos - 1]?.toUpperCase() ?? "";
    addSelectedMetric(metrics, doc.options.consensusOnly ? "Alignment column" : "Template base", `${state.selectedTemplatePos.toLocaleString()} · ${base}`);
  }
  addSelectedMetric(metrics, "Signal", formatTraceStatus(read), read.trace ? (read.viewState.showTrace ? "is-ok" : undefined) : "is-muted");

  const preview = host.createDiv({ cls: "molbio-smsa-selected-read-preview" });
  const qualityCard = preview.createDiv({ cls: "molbio-smsa-selected-preview-card" });
  const qualityHeader = qualityCard.createDiv({ cls: "molbio-smsa-selected-preview-label-row" });
  qualityHeader.createSpan({ cls: "molbio-smsa-selected-preview-label", text: "Quality" });
  qualityHeader.createSpan({ cls: "molbio-smsa-selected-preview-note", text: `Q${doc.options.qualityThreshold}+` });
  renderSelectedQualityPreview(qualityCard, read, doc.options.qualityThreshold);

  const mismatchCard = preview.createDiv({ cls: "molbio-smsa-selected-preview-card" });
  const mismatchHeader = mismatchCard.createDiv({ cls: "molbio-smsa-selected-preview-label-row" });
  mismatchHeader.createSpan({ cls: "molbio-smsa-selected-preview-label", text: "Differences" });
  renderSelectedMismatchPreview(mismatchCard, read, state);
}

type VerificationColumnKind = ReturnType<typeof classifyVerificationColumn>;
type ReadVerificationCounts = Record<VerificationColumnKind, number>;
const readVerificationCountCache = new WeakMap<SangerRead, {
  alignedRead: string;
  alignedTemplate: string;
  counts: ReadVerificationCounts;
}>();

/** Use the saved record's classification, retaining raw alignment geometry. */
function readVerificationCounts(read: SangerRead): ReadVerificationCounts {
  const a = read.alignment;
  const cached = readVerificationCountCache.get(read);
  if (cached?.alignedRead === a.alignedRead && cached.alignedTemplate === a.alignedTemplate) return cached.counts;
  const counts: ReadVerificationCounts = { match: 0, substitution: 0, ambiguous: 0, insertion: 0, deletion: 0 };
  for (let i = 0; i < a.alignedTemplate.length; i++) {
    counts[classifyVerificationColumn(a.alignedRead[i] ?? "-", a.alignedTemplate[i])]++;
  }
  readVerificationCountCache.set(read, { alignedRead: a.alignedRead, alignedTemplate: a.alignedTemplate, counts });
  return counts;
}

const readDisplayIdentityCache = new WeakMap<SangerRead, {
  alignedRead: string; alignedTemplate: string; identity: number;
}>();

/** Display comparison, scoped to this read's aligned template/consensus span. */
function readDisplayIdentity(read: SangerRead): number {
  const { alignedRead, alignedTemplate } = read.alignment;
  const cached = readDisplayIdentityCache.get(read);
  if (cached?.alignedRead === alignedRead && cached.alignedTemplate === alignedTemplate) return cached.identity;
  const identity = msaReferenceRows([
    { name: "Reference", sequence: alignedTemplate },
    { name: read.name, sequence: alignedRead },
  ], "dna")[1].identity;
  readDisplayIdentityCache.set(read, { alignedRead, alignedTemplate, identity });
  return identity;
}

/** Local differences for read details and sorting; ambiguous calls stay separate. */
function readDifferenceCount(read: SangerRead): number {
  const counts = readVerificationCounts(read);
  return counts.substitution + counts.insertion + counts.deletion;
}

/** Template positions of confirmed differences, with insertions at the next base. */
function readDifferencePositions(read: SangerRead): number[] {
  const a = read.alignment;
  if (a.templateStart <= 0 || alignmentConfidence(a) === "unaligned") return [];
  const positions = new Set<number>();
  let pos = a.templateStart;
  for (let i = 0; i < a.alignedTemplate.length; i++) {
    const t = a.alignedTemplate[i];
    const kind = classifyVerificationColumn(a.alignedRead[i] ?? "-", t);
    if (kind === "substitution" || kind === "insertion" || kind === "deletion") {
      positions.add(sangerReferencePosition(a, pos));
    }
    if (t !== "-") pos++;
  }
  return [...positions].sort((left, right) => left - right);
}

/** Ambiguous calls include non-ACGT reads opposite template gaps. */
function readAlignedNCallCount(read: SangerRead): number {
  return read.alignment.templateStart <= 0 ? 0 : readVerificationCounts(read).ambiguous;
}

function verificationKindForCell(read: SangerRead, cell: AlignedCell): VerificationColumnKind {
  return classifyVerificationColumn(cell.readBase, read.alignment.alignedTemplate[cell.alignmentCol] ?? "-");
}

function insertionAfter(nextBase: number, circularLength?: number): number {
  return nextBase === 1 && circularLength ? circularLength : nextBase - 1;
}

function insertionLabel(after: number, bases: string): string {
  return `after ${after.toLocaleString()} (+${bases})`;
}

function differenceLabel(mm: EnrichedMismatch): string {
  return mm.type === "insertion" ? insertionLabel(mm.insertionAfter ?? mm.pos - 1, mm.rBase)
    : mm.type === "deletion" ? `${mm.pos} (−${mm.tBase})` : `${mm.pos} ${mm.tBase}→${mm.rBase}`;
}

/** Status chip for the current difference, named for its kind. */
function describeSelectedDifference(mm: EnrichedMismatch): [string, string] {
  // An insertion sits between template bases; its pos is the base after it.
  if (mm.type === "insertion") return ["Insertion", differenceLabel(mm)];
  if (mm.type === "deletion") return ["Deletion", `${mm.pos.toLocaleString()} · ${mm.tBase}`];
  return ["Template base", `${mm.pos.toLocaleString()} · ${mm.tBase}→${mm.rBase}`];
}

function addSelectedMetric(parent: HTMLElement, label: string, value: string, tone?: string): void {
  const chip = parent.createSpan({
    cls: `molbio-smsa-selected-read-chip${tone ? ` ${tone}` : ""}`,
  });
  setPassiveSangerHint(chip, `${label}: ${value}`);
  chip.createSpan({ cls: "molbio-smsa-selected-read-chip-label", text: label });
  chip.createSpan({ cls: "molbio-smsa-selected-read-chip-value", text: value });
}

function qualityPreviewClass(q: number, threshold: number): string {
  if (q < 0) return "is-missing";
  if (q < 10) return "is-q-verylow is-below-threshold";
  if (q < threshold) return "is-q-low is-below-threshold";
  if (q < 30) return "is-q-med";
  return "is-q-high";
}

function renderSelectedQualityPreview(parent: HTMLElement, read: SangerRead, threshold: number): void {
  const wrap = parent.createDiv({
    cls: "molbio-smsa-selected-quality-preview",
    attr: {
      role: "img",
      "aria-hidden": "true",
    },
  });
  setPassiveSangerHint(wrap, `Quality preview for ${read.name}`);
  if (read.quality.length === 0 || !read.quality.some((q) => q >= 0)) {
    wrap.createSpan({ cls: "molbio-smsa-selected-preview-empty", text: "No quality" });
    return;
  }

  const sampleCount = Math.min(56, Math.max(12, read.quality.length));
  for (let i = 0; i < sampleCount; i++) {
    const idx = Math.min(read.quality.length - 1, Math.floor((i / sampleCount) * read.quality.length));
    const q = read.quality[idx] ?? -1;
    const bar = wrap.createSpan({
      cls: `molbio-smsa-selected-quality-bar ${qualityPreviewClass(q, threshold)}`,
    });
    setPassiveSangerHint(bar, q >= 0 ? `Q${q}` : "No quality");
    const pct = q < 0 ? 8 : Math.max(8, Math.min(100, (q / 40) * 100));
    bar.style.height = `${pct}%`;
  }
}

function qualityBarClass(q: number, threshold: number): string {
  if (q < 0) return "is-q-missing";
  const classes = [q >= 30 ? "is-q-high" : qualityClass(q) || "is-q-high"];
  if (q < threshold) classes.push("is-below-threshold");
  return classes.join(" ");
}

function renderSelectedMismatchPreview(parent: HTMLElement, read: SangerRead, state: MSAViewState): void {
  const a = read.alignment;
  const active = currentMismatch(state);
  const wrap = parent.createDiv({
    cls: "molbio-smsa-selected-mismatch-preview",
    attr: {
      role: "img",
      "aria-hidden": "true",
    },
  });
  setPassiveSangerHint(wrap, `Difference preview for ${read.name}`);
  if (a.templateStart <= 0 || a.templateEnd <= 0) {
    wrap.createSpan({ cls: "molbio-smsa-selected-preview-empty", text: "Unaligned" });
    return;
  }
  const spanBp = Math.max(1, alignedDisplaySpanColumns(a));
  const rail = wrap.createDiv({ cls: "molbio-smsa-selected-mismatch-rail" });
  const bins = buildBoundedPositionBins(
    readDifferencePositions(read),
    isOriginSpanningAlignment(a) ? 1 : a.templateStart,
    isOriginSpanningAlignment(a) ? a.circularReferenceLength! : a.templateEnd,
    SANGER_SELECTED_PREVIEW_MARKER_BUDGET,
  );
  for (const bin of bins) {
    const isCurrent = active?.readId === read.id
      && active.pos >= bin.start
      && active.pos <= bin.end;
    const tick = rail.createSpan({
      cls: `molbio-smsa-selected-mismatch-tick${isCurrent ? " is-current-mismatch" : ""}`,
      attr: {
        "data-read-id": read.id,
        ...(bin.exact ? { "data-pos": String(bin.representative) } : {}),
        "data-range-start": String(bin.start),
        "data-range-end": String(bin.end),
        "data-count": String(bin.count),
      },
    });
    tick.style.left = `${((bin.start - (isOriginSpanningAlignment(a) ? 1 : a.templateStart)) / spanBp) * 100}%`;
    tick.style.width = `${Math.max(
      0.35,
      ((bin.end - bin.start + 1) / spanBp) * 100,
    )}%`;
    setPassiveSangerHint(
      tick,
      bin.exact
        ? `Difference at ${bin.representative}`
        : `${bin.count.toLocaleString()} differences from ${Math.round(bin.start).toLocaleString()}-${Math.round(bin.end).toLocaleString()}`,
    );
  }
}

function formatReadRange(read: SangerRead, template: SangerTemplate): string {
  return sangerReferenceSegments(read.alignment, template)
    .map(({ start, end }) => `${start}–${end}`).join(" and ") || "unaligned";
}

function formatTraceStatus(read: SangerRead): string {
  if (read.alignment.templateStart <= 0) return "Trace unavailable";
  if (!read.trace) return "Seq";
  if (!read.trace.ok) return "Trace warn";
  if (read.trace.synthesized) return read.viewState.showTrace ? "Simulated trace" : "Simulated trace off";
  return read.viewState.showTrace ? "Trace" : "Trace off";
}

function isInteractiveSelectionTarget(target: HTMLElement | null): boolean {
  return Boolean(target?.closest("button,input,select,textarea,a,[role='button'],.molbio-smsa-drag-handle"));
}

function cssEscape(value: string): string {
  const css = (globalThis as { CSS?: { escape?: (input: string) => string } }).CSS;
  return css?.escape ? css.escape(value) : value.replace(/["\\]/g, "\\$&");
}

function focusableElementsWithin(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(
    "button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), "
      + "a[href], [tabindex]:not([tabindex='-1'])",
  )).filter((el) => !el.closest("[hidden]") && el.getAttribute("aria-hidden") !== "true");
}

/** Keep keyboard focus inside a body-mounted dialog while it is open. */
function trapDialogTabKey(event: KeyboardEvent, panel: HTMLElement): boolean {
  if (event.key !== "Tab") return false;
  const focusable = focusableElementsWithin(panel);
  if (focusable.length === 0) {
    event.preventDefault();
    panel.tabIndex = -1;
    panel.focus({ preventScroll: true });
    return true;
  }

  const current = panel.ownerDocument.activeElement as HTMLElement | null;
  const currentIndex = current ? focusable.indexOf(current) : -1;
  const shouldWrapBackward = event.shiftKey && currentIndex <= 0;
  const shouldWrapForward = !event.shiftKey && (currentIndex < 0 || currentIndex === focusable.length - 1);
  if (!shouldWrapBackward && !shouldWrapForward) return false;

  event.preventDefault();
  const target = shouldWrapBackward ? focusable[focusable.length - 1] : focusable[0];
  target.focus({ preventScroll: true });
  return true;
}

function focusReadControlAfterRebuild(
  state: MSAViewState,
  readId: string | null,
  controlSelector?: string,
): void {
  const restore = (): void => {
    const root = state.rootEl;
    if (!root?.isConnected) return;
    const resolvedReadId = readId ?? state.selectedReadId;
    const track = resolvedReadId
      ? root.querySelector<HTMLElement>(`.molbio-smsa-read-track[data-read-id="${cssEscape(resolvedReadId)}"]`)
      : null;
    const control = track && controlSelector
      ? track.querySelector<HTMLElement>(controlSelector)
      : null;
    (control ?? track ?? root.querySelector<HTMLElement>(".molbio-smsa-settings-btn"))
      ?.focus({ preventScroll: true });
  };
  const owner = state.rootEl?.ownerDocument.defaultView;
  if (owner?.requestAnimationFrame) owner.requestAnimationFrame(restore);
  else owner?.setTimeout(restore, 0);
}

function positionFixedPopover(anchor: HTMLElement, panel: HTMLElement, preferredWidth: number): void {
  const margin = 8;
  const ownerDocument = anchor.ownerDocument;
  const ownerWindow = ownerDocument.defaultView ?? window;
  const viewportW = ownerDocument.documentElement.clientWidth || ownerWindow.innerWidth;
  const viewportH = ownerDocument.documentElement.clientHeight || ownerWindow.innerHeight;
  const width = Math.min(preferredWidth, Math.max(1, viewportW - margin * 2));
  const rect = anchor.getBoundingClientRect();
  let anchorRight = rect.right;
  let anchorTop = rect.top;
  let anchorBottom = rect.bottom;
  if (rect.width === 0 && rect.height === 0) {
    // Electron can briefly report an empty rect while a workspace leaf is
    // being revealed. Preserve a usable anchored position in that frame.
    let el: HTMLElement | null = anchor;
    let x = 0;
    let y = 0;
    while (el) {
      x += el.offsetLeft;
      y += el.offsetTop;
      el = el.offsetParent as HTMLElement | null;
    }
    anchorRight = x + (anchor.offsetWidth || 80);
    anchorTop = y;
    anchorBottom = y + (anchor.offsetHeight || 28);
  }
  const maxLeft = Math.max(margin, viewportW - width - margin);
  const left = Math.min(Math.max(margin, anchorRight - width), maxLeft);
  panel.style.width = `${width}px`;
  const panelH = Math.min(panel.offsetHeight || 320, Math.max(0, viewportH - margin * 2));
  const belowTop = anchorBottom + 6;
  const aboveTop = anchorTop - panelH - 6;
  const maxTop = Math.max(margin, viewportH - panelH - margin);
  const top = Math.min(maxTop, Math.max(margin, belowTop <= maxTop ? belowTop : aboveTop));

  panel.classList.toggle("molbio-smsa-fixed-popover", true);
  panel.style.maxWidth = `calc(100vw - ${margin * 2}px)`;
  panel.style.left = `${Math.round(left)}px`;
  panel.style.top = `${Math.round(top)}px`;
}

function bindFixedPopoverPosition(
  anchor: HTMLElement,
  panel: HTMLElement,
  isOpen: () => boolean,
  preferredWidth: number,
  cleanups: (() => void)[],
): () => void {
  const ownerWindow = panel.ownerDocument.defaultView ?? window;
  const update = (event?: Event): void => {
    if (event?.target === panel) return;
    if (isOpen()) positionFixedPopover(anchor, panel, preferredWidth);
  };
  ownerWindow.addEventListener("resize", update);
  ownerWindow.addEventListener("scroll", update, true);
  cleanups.push(() => {
    ownerWindow.removeEventListener("resize", update);
    ownerWindow.removeEventListener("scroll", update, true);
  });
  return update;
}

/**
 * Body-mounted MSA popovers need to see Escape before Obsidian's document
 * capture handler consumes it. Keep the window listener lifecycle alongside
 * the surface cleanup so no global handler survives a closed Workbench.
 */
function bindWindowEscapeDismissal(
  panel: HTMLElement,
  isOpen: () => boolean,
  dismiss: () => void,
  cleanups: (() => void)[],
): void {
  const ownerWindow = panel.ownerDocument.defaultView ?? window;
  const onEscape = (event: KeyboardEvent): void => {
    if (event.key !== "Escape" || !isOpen()) return;
    event.preventDefault();
    event.stopPropagation();
    dismiss();
  };
  ownerWindow.addEventListener("keydown", onEscape, true);
  cleanups.push(() => ownerWindow.removeEventListener("keydown", onEscape, true));
}

function mountSangerPopover(
  anchor: HTMLElement,
  panel: HTMLElement,
  width: number,
  dismiss: (restoreFocus: boolean) => void,
  cleanups: (() => void)[],
): { open(): void; close(): void } {
  const listeners: (() => void)[] = [];
  const close = (): void => { for (const unbind of listeners.splice(0)) unbind(); };
  anchor.ownerDocument.body.appendChild(panel);
  const unwatchMigration = anchor.onWindowMigrated?.(() => dismiss(false));
  cleanups.push(() => {
    unwatchMigration?.();
    close();
    panel.hidden = true;
    panel.remove();
  });
  return {
    open() {
      close();
      const ownerDocument = anchor.ownerDocument;
      if (panel.ownerDocument !== ownerDocument) ownerDocument.body.appendChild(panel);
      const isOpen = (): boolean => !panel.hidden;
      bindFixedPopoverPosition(anchor, panel, isOpen, width, listeners)();
      bindWindowEscapeDismissal(panel, isOpen, () => dismiss(true), listeners);
      const outside = (event: MouseEvent): void => {
        const path = event.composedPath();
        if (!path.includes(anchor) && !path.includes(panel)) dismiss(false);
      };
      ownerDocument.addEventListener("mousedown", outside);
      listeners.push(() => ownerDocument.removeEventListener("mousedown", outside));
    },
    close,
  };
}

function addHeaderButtonLabel(button: HTMLButtonElement, label: { glyph: string; text: string }): HTMLSpanElement {
  button.createSpan({
    cls: "molbio-smsa-header-btn-icon",
    text: label.glyph,
    attr: { "aria-hidden": "true" },
  });
  return button.createSpan({ cls: "molbio-smsa-header-btn-label", text: label.text });
}

function renderSangerCommentControl(
  parent: HTMLElement,
  app: App | undefined,
  msaSourcePath: string | undefined,
  cleanups: (() => void)[],
): void {
  const source = app && msaSourcePath ? app.vault.getAbstractFileByPath(msaSourcePath) : null;
  const sourceFile = source instanceof TFile ? source : null;
  const wrapper = parent.createDiv({ cls: "molbio-smsa-comment-wrapper" });
  const button = wrapper.createEl("button", {
    cls: "molbio-smsa-header-btn molbio-smsa-comment-btn",
    attr: {
      type: "button",
      "aria-haspopup": "dialog",
      "aria-expanded": "false",
      "aria-label": sourceFile ? "Add a review comment" : "Save the MSA in a note to add comments",
    },
  });
  setPassiveSangerHint(
    button,
    sourceFile
      ? "Add a local review comment to this MSA note"
      : "Comments require a saved MSA note",
  );
  addHeaderButtonLabel(button, { glyph: "+", text: "Comment" });
  if (!sourceFile || !app) {
    button.disabled = true;
    return;
  }

  const panelId = `molbio-smsa-comment-panel-${++sangerMsaCommentPanelId}`;
  const titleId = `${panelId}-title`;
  const inputId = `${panelId}-input`;
  const panel = button.ownerDocument.body.createDiv({
    cls: "molbio-smsa-comment-panel",
    attr: {
      id: panelId,
      role: "dialog",
      "aria-labelledby": titleId,
      hidden: "",
    },
  });
  button.setAttribute("aria-controls", panelId);

  const header = panel.createDiv({ cls: "molbio-smsa-comment-header" });
  header.createSpan({
    cls: "molbio-smsa-comment-title",
    text: "Add review comment",
    attr: { id: titleId },
  });
  header.createSpan({ cls: "molbio-smsa-comment-scope", text: "Review notes" });
  panel.createEl("label", {
    cls: "molbio-smsa-comment-label",
    text: "Comment",
    attr: { for: inputId },
  });
  const input = panel.createEl("textarea", {
    cls: "molbio-smsa-comment-input",
    attr: {
      id: inputId,
      name: "sanger-msa-comment",
      rows: "4",
      maxlength: "1200",
      placeholder: "Add a local review note…",
      autocomplete: "off",
    },
  });
  const status = panel.createDiv({
    cls: "molbio-smsa-comment-status",
    text: "Stored with this note's provenance.",
    attr: { role: "status", "aria-live": "polite" },
  });
  const actions = panel.createDiv({ cls: "molbio-smsa-comment-actions" });
  const cancel = actions.createEl("button", {
    cls: "molbio-smsa-comment-cancel",
    text: "Cancel",
    attr: { type: "button" },
  });
  const save = actions.createEl("button", {
    cls: "molbio-smsa-comment-save mod-cta",
    text: "Save comment",
    attr: { type: "button" },
  });
  save.disabled = true;

  const isOpen = (): boolean => !panel.hasAttribute("hidden");

  const syncSave = (): void => {
    save.disabled = input.value.trim().length === 0 || save.dataset.saving === "true";
  };
  const close = (restoreFocus = true): void => {
    popover.close();
    panel.setAttribute("hidden", "");
    button.classList.remove("is-active");
    button.setAttribute("aria-expanded", "false");
    if (restoreFocus) button.focus({ preventScroll: true });
  };
  const open = (): void => {
    panel.removeAttribute("hidden");
    button.classList.add("is-active");
    button.setAttribute("aria-expanded", "true");
    popover.open();
    panel.ownerDocument.defaultView?.requestAnimationFrame(() => {
      if (isOpen()) input.focus({ preventScroll: true });
    });
  };
  const popover = mountSangerPopover(button, panel, 340, close, cleanups);
  const submit = async (): Promise<void> => {
    const detail = input.value.trim();
    if (!detail || save.dataset.saving === "true") return;
    save.dataset.saving = "true";
    save.textContent = "Saving…";
    status.textContent = "Saving comment…";
    syncSave();
    try {
      const priorMatches = (await readActivityAsync(app, sourceFile)).filter(
        (entry) => entry.action === "comment" && entry.detail === detail,
      ).length;
      await logActivity(app, sourceFile, "comment", detail, "user", {
        actorClient: "sanger-msa",
        resultStatus: "note",
      });
      const savedMatches = (await readActivityAsync(app, sourceFile)).filter(
        (entry) => entry.action === "comment" && entry.detail === detail,
      ).length;
      if (savedMatches <= priorMatches) {
        throw new Error("The provenance log did not confirm the new comment.");
      }
      input.value = "";
      status.textContent = "Comment saved to provenance.";
      notify.ok("Comment saved to MSA provenance.");
      close();
    } catch (error) {
      status.textContent = "Could not save. Check the note and try again.";
      notify.error("Could not save MSA comment", error instanceof Error ? error : new Error(String(error)));
    } finally {
      delete save.dataset.saving;
      save.textContent = "Save comment";
      syncSave();
    }
  };

  button.addEventListener("click", () => isOpen() ? close() : open());
  input.addEventListener("input", syncSave);
  input.addEventListener("keydown", (event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void submit();
    }
  });
  cancel.addEventListener("click", () => close());
  save.addEventListener("click", () => void submit());

  panel.addEventListener("keydown", (event) => trapDialogTabKey(event, panel));
}

// ── Find panel data types ─────────────────────────────────────────

export interface EnrichedMismatch {
  pos: number;
  readId: string;
  readName: string;
  tBase: string;
  rBase: string;
  quality: number;
  type: "transition" | "transversion" | "insertion" | "deletion";
  insertionAfter?: number;
  /** Zero-based pairwise-alignment column; disambiguates indel runs at one boundary. */
  alignmentCol: number;
}

/** Maximum retained objects for any review/navigation/filter result. */
export const SANGER_PRIMARY_REVIEW_VARIANT_LIMIT = 2_000;

export interface EnrichedMismatchIndex {
  /** Bounded, per-read-stratified events sorted for stable review navigation. */
  items: EnrichedMismatch[];
  /** Exact event count across every visible read that matches the active filter. */
  totalCount: number;
  truncated: boolean;
}

export type EnrichedMismatchFilterType =
  | "substitution"
  | "all"
  | "transition"
  | "transversion"
  | "insertion"
  | "deletion";

export interface EnrichedMismatchFilter {
  readIds?: ReadonlySet<string>;
  type?: EnrichedMismatchFilterType;
  minQuality?: number;
}

interface CachedReadMismatchScan {
  source: AlignedCellSource;
  templateSequence: string;
  readId: string;
  readName: string;
  hidden: boolean;
  entries: Map<string, EnrichedMismatchIndex>;
  bucketLimit: number;
  buckets: Map<string, { type: EnrichedMismatch["type"]; quality: number; totalCount: number; items: EnrichedMismatch[] }>;
}

export interface EnrichedMismatchCacheDiagnostics {
  scanCount: number;
  cacheHitCount: number;
  visitedAlignmentCells: number;
}

let readMismatchScanCache = new WeakMap<SangerRead, CachedReadMismatchScan>();
let readMismatchVisibility = new WeakMap<SangerRead, boolean>();
let enrichedMismatchCacheDiagnostics: EnrichedMismatchCacheDiagnostics = {
  scanCount: 0,
  cacheHitCount: 0,
  visitedAlignmentCells: 0,
};

/** Diagnostic helper reporting whether presentation rebuilds reused cached mismatch scans. */
export function getEnrichedMismatchCacheDiagnostics(): EnrichedMismatchCacheDiagnostics {
  return { ...enrichedMismatchCacheDiagnostics };
}

/** Reset mismatch scan caches and counters for isolated test runs. */
export function resetEnrichedMismatchCaches(): void {
  readMismatchScanCache = new WeakMap<SangerRead, CachedReadMismatchScan>();
  readMismatchVisibility = new WeakMap<SangerRead, boolean>();
  enrichedMismatchCacheDiagnostics = {
    scanCount: 0,
    cacheHitCount: 0,
    visitedAlignmentCells: 0,
  };
}

/** Explicitly invalidate after an uncommon in-place quality/alignment edit. */
export function invalidateEnrichedMismatchCache(read: SangerRead): void {
  readMismatchScanCache.delete(read);
  alignedCellSourceCache.delete(read);
}

function matchesDifferenceType(type: EnrichedMismatch["type"], filter: string): boolean {
  return filter === "all" || type === filter || (filter === "substitution" && (type === "transition" || type === "transversion"));
}

export function isSubstitutionVariant(mm: EnrichedMismatch): boolean {
  return mm.type === "transition" || mm.type === "transversion";
}

export function formatPrimaryReviewVariantRetention(
  shownCount: number,
  totalCount: number,
): string {
  const shown = Math.max(0, Math.floor(Number.isFinite(shownCount) ? shownCount : 0));
  const total = Math.max(shown, Math.floor(Number.isFinite(totalCount) ? totalCount : shown));
  return `showing a bounded sample of ${shown.toLocaleString()} from ${total.toLocaleString()} total differences`;
}

/** Distinguish weak evidence from differences in accepted reads. */
export function formatDocumentReviewVariantSummary(
  doc: SangerMSADocument, variants: readonly EnrichedMismatch[], totalCount: number,
): string {
  if (totalCount === 0 && alignedReadCount(doc) === 0) return "No evidence reads";
  // The count skips reads that do not align; say so rather than claim "No differences" over their red.
  if (totalCount === 0 && variants.length === 0 && alignedReadCount(doc) < visibleReadCount(doc)) return "No differences in evidence reads";
  if (totalCount > 0 && doc.reads.every(read => read.viewState.hidden
    || alignmentConfidence(read.alignment) === "unaligned"
    || readDifferenceCount(read) === 0 || alignmentConfidence(read.alignment) === "weak")) {
    const label = totalCount > variants.length
      ? formatPrimaryReviewVariantSummary(variants, totalCount)
      : `${totalCount.toLocaleString()} difference${totalCount === 1 ? "" : "s"}`;
    return `${label} in weak reads`;
  }
  return formatPrimaryReviewVariantSummary(variants, totalCount);
}

/** Compact, type-truthful label for the primary review summary chip. */
export function formatPrimaryReviewVariantSummary(
  variants: readonly EnrichedMismatch[],
  totalCount: number = variants.length,
): string {
  const exactTotal = Math.max(variants.length, Math.floor(Number.isFinite(totalCount) ? totalCount : variants.length));
  if (exactTotal === 0) return "No differences";
  if (exactTotal > variants.length) {
    const retention = formatPrimaryReviewVariantRetention(variants.length, exactTotal);
    return retention[0].toUpperCase() + retention.slice(1);
  }
  const substitutions = variants.filter(isSubstitutionVariant).length;
  const insertions = variants.filter((variant) => variant.type === "insertion").length;
  const deletions = variants.filter((variant) => variant.type === "deletion").length;

  if (substitutions === variants.length) {
    return `${substitutions} mismatch${substitutions === 1 ? "" : "es"}`;
  }
  if (insertions === variants.length) {
    return `${insertions} insertion${insertions === 1 ? "" : "s"}`;
  }
  if (deletions === variants.length) {
    return `${deletions} deletion${deletions === 1 ? "" : "s"}`;
  }
  return `${variants.length} difference${variants.length === 1 ? "" : "s"}`;
}

/**
 * Stable identity for a primary review item. Alignment column distinguishes
 * two inserted calls at the same template boundary without making mutable
 * quality values part of selection identity.
 */
export function primaryReviewVariantKey(mm: EnrichedMismatch): string {
  return JSON.stringify([
    mm.readId,
    mm.type,
    mm.pos,
    mm.alignmentCol,
    mm.tBase,
    mm.rBase,
  ]);
}

function primaryReviewVariantBiologicalKey(mm: EnrichedMismatch): string {
  return JSON.stringify([mm.readId, mm.type, mm.pos, mm.tBase, mm.rBase]);
}

/** Selector for the exact rendered base/gap/insertion owned by a review item. */
export function primaryReviewVariantCellSelector(mm: EnrichedMismatch): string {
  const alignmentCol = `[data-alignment-col="${mm.alignmentCol}"]`;
  if (mm.type === "insertion") return `.is-insert${alignmentCol}`;
  if (mm.type === "deletion") return `.is-gap${alignmentCol}`;
  return `.is-mismatch${alignmentCol}`;
}

/**
 * Preserve the active biological review item when read tracks rebuild. Exact
 * identity wins; the biological fallback survives a harmless realignment
 * column shift; otherwise navigation stays at the nearest valid list index.
 */
export function reconcilePrimaryReviewVariantIndex(
  previousList: readonly EnrichedMismatch[],
  previousIndex: number,
  nextList: readonly EnrichedMismatch[],
): number {
  if (nextList.length === 0) return -1;
  const previous = previousList[previousIndex];
  if (!previous) return Math.max(0, Math.min(previousIndex, nextList.length - 1));

  // Single Map<key, firstIndex> per list per call, so each variant is stringified
  // once per scan (n up to 2000). The `has` guard keeps first-match-wins
  // tie-breaking.
  const exactIndexByKey = new Map<string, number>();
  for (let i = 0; i < nextList.length; i++) {
    const key = primaryReviewVariantKey(nextList[i]);
    if (!exactIndexByKey.has(key)) exactIndexByKey.set(key, i);
  }
  const exactKey = primaryReviewVariantKey(previous);
  const exactIndex = exactIndexByKey.get(exactKey);
  if (exactIndex !== undefined) return exactIndex;

  const biologicalIndexByKey = new Map<string, number>();
  for (let i = 0; i < nextList.length; i++) {
    const key = primaryReviewVariantBiologicalKey(nextList[i]);
    if (!biologicalIndexByKey.has(key)) biologicalIndexByKey.set(key, i);
  }
  const biologicalKey = primaryReviewVariantBiologicalKey(previous);
  const biologicalIndex = biologicalIndexByKey.get(biologicalKey);
  if (biologicalIndex !== undefined) return biologicalIndex;

  return Math.max(0, Math.min(previousIndex, nextList.length - 1));
}

function compareEnrichedMismatches(a: EnrichedMismatch, b: EnrichedMismatch): number {
  return a.pos - b.pos
    || a.readId.localeCompare(b.readId)
    || a.alignmentCol - b.alignmentCol
    || a.type.localeCompare(b.type);
}

/**
 * Promote an exact streamed Find result into the canonical bounded navigator.
 * The selected event remains the source for preview, pulse, previous/next, and
 * rebuild reconciliation even when it was outside the original 2,000 sample.
 */
export function canonicalizePrimaryReviewVariant(
  current: readonly EnrichedMismatch[],
  selected: EnrichedMismatch,
  limit: number = SANGER_PRIMARY_REVIEW_VARIANT_LIMIT,
): { items: EnrichedMismatch[]; index: number } {
  const selectedKey = primaryReviewVariantKey(selected);
  const existingIndex = current.findIndex(
    (variant) => primaryReviewVariantKey(variant) === selectedKey,
  );
  if (existingIndex >= 0) return { items: current as EnrichedMismatch[], index: existingIndex };

  const retainedLimit = Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 1));
  const items = current.slice(0, retainedLimit);
  if (items.length >= retainedLimit) items.pop();
  items.push(selected);
  items.sort(compareEnrichedMismatches);
  return {
    items,
    index: items.findIndex((variant) => primaryReviewVariantKey(variant) === selectedKey),
  };
}

function refreshExactReviewVariant(
  doc: SangerMSADocument,
  previous: EnrichedMismatch,
): EnrichedMismatch | null {
  const read = doc.reads.find((candidate) => (
    candidate.id === previous.readId && !candidate.viewState.hidden
  ));
  if (!read || !isAcceptedAlignment(read.alignment)) return null;
  const cell = alignedCellSourceForRead(read).cellAtAlignmentCol(previous.alignmentCol);
  if (!cell) return null;
  const kind = verificationKindForCell(read, cell);
  if (kind === "ambiguous" || kind === "match") return null;

  let current: EnrichedMismatch | null = null;
  if (cell.isInsert) {
    current = {
      pos: Math.max(
        1,
        Math.min(
          doc.template.sequence.length,
          (isOriginSpanningAlignment(read.alignment) ? 1 : read.alignment.templateStart) + (cell.insertionBoundaryCol ?? 0),
        ),
      ),
      readId: read.id,
      readName: read.name,
      tBase: "-",
      rBase: cell.readBase,
      quality: cell.quality,
      type: "insertion",
      insertionAfter: insertionAfter((isOriginSpanningAlignment(read.alignment) ? 1 : read.alignment.templateStart) + (cell.insertionBoundaryCol ?? 0), read.alignment.circularReferenceLength),
      alignmentCol: cell.alignmentCol,
    };
  } else if (cell.isGap) {
    current = {
      pos: cell.templatePos,
      readId: read.id,
      readName: read.name,
      tBase: doc.template.sequence[cell.templatePos - 1] ?? "?",
      rBase: "-",
      quality: -1,
      type: "deletion",
      alignmentCol: cell.alignmentCol,
    };
  } else if (cell.isMismatch) {
    const tBase = doc.template.sequence[cell.templatePos - 1] ?? "?";
    current = {
      pos: cell.templatePos,
      readId: read.id,
      readName: read.name,
      tBase,
      rBase: cell.readBase,
      quality: cell.quality,
      type: classifyMismatch(tBase, cell.readBase),
      alignmentCol: cell.alignmentCol,
    };
  }
  return current && primaryReviewVariantKey(current) === primaryReviewVariantKey(previous)
    ? current
    : null;
}

function observeMismatchCacheVisibility(reads: readonly SangerRead[]): void {
  for (const read of reads) {
    const previous = readMismatchVisibility.get(read);
    if (previous !== undefined && previous !== read.viewState.hidden) {
      readMismatchScanCache.delete(read);
    }
    readMismatchVisibility.set(read, read.viewState.hidden);
  }
}

function scanReadMismatches(
  doc: SangerMSADocument,
  read: SangerRead,
  filterType: EnrichedMismatchFilterType,
  filterMinQuality: number,
  retainedLimit: number,
): EnrichedMismatchIndex {
  const source = alignedCellSourceForRead(read);
  let cached = readMismatchScanCache.get(read);
  if (
    !cached
    || cached.source !== source
    || cached.templateSequence !== doc.template.sequence
    || cached.readId !== read.id
    || cached.readName !== read.name
    || cached.hidden !== read.viewState.hidden
  ) {
    cached = {
      source,
      templateSequence: doc.template.sequence,
      readId: read.id,
      readName: read.name,
      hidden: read.viewState.hidden,
      entries: new Map<string, EnrichedMismatchIndex>(),
      bucketLimit: 0,
      buckets: new Map(),
    };
    readMismatchScanCache.set(read, cached);
  }

  const cacheKey = `${filterType}:${filterMinQuality}:${retainedLimit}`;
  const cacheHit = cached.entries.get(cacheKey);
  if (cacheHit) {
    // Refresh insertion order so the four-entry cap acts as a tiny LRU.
    cached.entries.delete(cacheKey);
    cached.entries.set(cacheKey, cacheHit);
    enrichedMismatchCacheDiagnostics.cacheHitCount++;
    return cacheHit;
  }
  const cachePrefix = `${filterType}:${filterMinQuality}:`;
  const supersetHit = [...cached.entries.entries()].find(([key, value]) => (
    key.startsWith(cachePrefix) && (value.items.length >= retainedLimit || !value.truncated)
  ));
  if (supersetHit) {
    const [supersetKey, superset] = supersetHit;
    cached.entries.delete(supersetKey);
    cached.entries.set(supersetKey, superset);
    enrichedMismatchCacheDiagnostics.cacheHitCount++;
    const retainedItems = superset.items.slice(0, retainedLimit);
    return {
      items: retainedItems,
      totalCount: superset.totalCount,
      truncated: superset.totalCount > retainedItems.length,
    };
  }

  if (cached.bucketLimit < retainedLimit || cached.bucketLimit === 0) {
    cached.bucketLimit = Math.max(SANGER_PRIMARY_REVIEW_VARIANT_LIMIT, retainedLimit);
    cached.buckets.clear();
    cached.entries.clear();
    enrichedMismatchCacheDiagnostics.scanCount++;
    enrichedMismatchCacheDiagnostics.visitedAlignmentCells += source.length;
    source.visit((cell) => {
    if (!cell.isInsert && !cell.isGap && !cell.isMismatch) return;
    const kind = verificationKindForCell(read, cell);
    if (kind === "ambiguous" || kind === "match") return;
    let type: EnrichedMismatch["type"] | null;
    let pos: number;
    let tBase: string;
    let rBase: string;
    let quality: number;
    if (cell.isInsert) {
      type = "insertion";
      pos = Math.max(
        1,
        Math.min(
          doc.template.sequence.length,
          (isOriginSpanningAlignment(read.alignment) ? 1 : read.alignment.templateStart) + (cell.insertionBoundaryCol ?? 0),
        ),
      );
      tBase = "-";
      rBase = cell.readBase;
      quality = cell.quality;
    } else if (cell.isMismatch) {
      pos = cell.templatePos;
      tBase = doc.template.sequence[cell.templatePos - 1] ?? "?";
      rBase = cell.readBase;
      quality = cell.quality;
      type = classifyMismatch(tBase, rBase);
    } else if (cell.isGap) {
      type = "deletion";
      pos = cell.templatePos;
      tBase = doc.template.sequence[cell.templatePos - 1] ?? "?";
      rBase = "-";
      quality = -1;
    } else {
      return;
    }
    const key = `${type}:${quality}`;
    let bucket = cached.buckets.get(key);
    if (!bucket) {
      bucket = { type, quality, totalCount: 0, items: [] };
      cached.buckets.set(key, bucket);
    }
    bucket.totalCount++;
    if (bucket.items.length >= cached.bucketLimit) return;
    bucket.items.push({
      pos,
      readId: read.id,
      readName: read.name,
      tBase,
      rBase,
      quality,
      type,
      ...(type === "insertion" ? { insertionAfter: insertionAfter((isOriginSpanningAlignment(read.alignment) ? 1 : read.alignment.templateStart) + (cell.insertionBoundaryCol ?? 0), read.alignment.circularReferenceLength) } : {}),
      alignmentCol: cell.alignmentCol,
    });
    });
  }

  let totalCount = 0;
  const candidates: EnrichedMismatch[] = [];
  for (const bucket of cached.buckets.values()) {
    if (!matchesDifferenceType(bucket.type, filterType)) continue;
    if (bucket.quality >= 0 && bucket.quality < filterMinQuality) continue;
    totalCount += bucket.totalCount;
    candidates.push(...bucket.items);
  }
  candidates.sort((a, b) => a.alignmentCol - b.alignmentCol);
  const items = candidates.slice(0, retainedLimit);

  const result = { items, totalCount, truncated: totalCount > items.length };
  if (filterType === "all" && filterMinQuality === 0) {
    // Keep only the widest primary summary for this read. Visibility/read-count
    // changes alter per-read quotas; retaining every old quota would slowly
    // turn repeated hide/show operations into an unbounded cache.
    for (const key of cached.entries.keys()) {
      if (key.startsWith("all:0:")) cached.entries.delete(key);
    }
  }
  cached.entries.set(cacheKey, result);
  while (cached.entries.size > 4) {
    const oldestEvictableKey = [...cached.entries.keys()].find(
      (key) => !key.startsWith("all:0:"),
    );
    if (oldestEvictableKey === undefined) break;
    cached.entries.delete(oldestEvictableKey);
  }
  return result;
}

export function buildEnrichedMismatchIndex(
  doc: SangerMSADocument,
  limit: number = SANGER_PRIMARY_REVIEW_VARIANT_LIMIT,
  filter: EnrichedMismatchFilter = {},
): EnrichedMismatchIndex {
  const retainedLimit = Math.max(0, Math.floor(Number.isFinite(limit) ? limit : 0));
  const filterType = filter.type ?? "all";
  const filterMinQuality = Math.max(
    0,
    Math.floor(Number.isFinite(filter.minQuality) ? filter.minQuality ?? 0 : 0),
  );
  observeMismatchCacheVisibility(doc.reads);
  const eligibleReads = independentSangerReads(sangerObservationReads(doc)).filter((read) => (
    (filter.readIds === undefined || filter.readIds.has(read.id))
  ));
  const stratified: EnrichedMismatch[] = [];
  let totalCount = 0;
  const summaries: EnrichedMismatchIndex[] = [];
  const quotas: number[] = [];

  for (let readIndex = 0; readIndex < eligibleReads.length; readIndex++) {
    const read = eligibleReads[readIndex];
    // Difference of cumulative floors distributes the complete retained
    // allowance across reads, including deterministic 0/1 allocation when
    // there are more reads than retained slots.
    const perReadQuota = eligibleReads.length === 0
      ? 0
      : Math.floor(((readIndex + 1) * retainedLimit) / eligibleReads.length)
        - Math.floor((readIndex * retainedLimit) / eligibleReads.length);
    const summary = scanReadMismatches(
      doc,
      read,
      filterType,
      filterMinQuality,
      perReadQuota,
    );
    summaries.push(summary);
    quotas.push(perReadQuota);
    totalCount += summary.totalCount;
    stratified.push(...summary.items.slice(0, perReadQuota));
  }

  // Fill unused per-read quotas from deterministic document order without
  // another source scan. Each cached per-read summary retains at most the
  // global cap, so cache memory is bounded independently of alignment cells.
  const result = [...stratified];
  for (let readIndex = 0; readIndex < summaries.length && result.length < retainedLimit; readIndex++) {
    let summary = summaries[readIndex];
    const start = Math.min(quotas[readIndex] ?? 0, summary.items.length);
    const available = retainedLimit - result.length;
    const desiredRetained = Math.min(summary.totalCount, start + available);
    if (summary.items.length < desiredRetained) {
      summary = scanReadMismatches(
        doc,
        eligibleReads[readIndex],
        filterType,
        filterMinQuality,
        desiredRetained,
      );
    }
    result.push(...summary.items.slice(start, start + available));
  }
  result.sort(compareEnrichedMismatches);
  return {
    items: result,
    totalCount,
    truncated: totalCount > result.length,
  };
}

/**
 * Stream the active Find filters against source alignments so a read/type/Q
 * filter remains truthful even when the primary navigator retains only a
 * 2,000-item display sample.
 */
export function buildFilteredEnrichedMismatchIndex(
  doc: SangerMSADocument,
  filterReads: ReadonlySet<string>,
  filterType: EnrichedMismatchFilterType,
  filterMinQuality: number,
  limit: number = SANGER_PRIMARY_REVIEW_VARIANT_LIMIT,
): EnrichedMismatchIndex {
  return buildEnrichedMismatchIndex(doc, limit, {
    readIds: filterReads,
    type: filterType,
    minQuality: filterMinQuality,
  });
}

/** Bounded compatibility view used by pure callers that only need the items. */
export function buildEnrichedMismatchList(
  doc: SangerMSADocument,
  limit: number = SANGER_PRIMARY_REVIEW_VARIANT_LIMIT,
): EnrichedMismatch[] {
  return buildEnrichedMismatchIndex(doc, limit).items;
}

/** Canonical source for the primary summary and previous/next navigator. */
export function buildPrimaryReviewVariantList(doc: SangerMSADocument): EnrichedMismatch[] {
  return buildEnrichedMismatchList(doc);
}

export function filterEnrichedMismatches(
  list:             EnrichedMismatch[],
  filterReads:      Set<string>,
  filterType:       string,
  filterMinQuality: number,
): EnrichedMismatch[] {
  return list.filter(mm => {
    if (!filterReads.has(mm.readId)) return false;
    if (!matchesDifferenceType(mm.type, filterType)) return false;
    // quality = -1 means no data; skip quality gate in that case
    if (mm.quality >= 0 && mm.quality < filterMinQuality) return false;
    return true;
  });
}

export function applySortOrder(reads: SangerRead[], sortBy: SortBy): void {
  reads.sort((a, b) => {
    switch (sortBy) {
      case "name":
        // Numeric-aware: a name ending in 2 sorts before one ending in 10; reads are named by plate position.
        return a.name.localeCompare(b.name, undefined, { numeric: true });
      case "length-desc":
        return b.sequence.length - a.sequence.length;
      case "length-asc":
        return a.sequence.length - b.sequence.length;
      // Sorted by the differences count each read shows (substitutions,
      // inserted and deleted bases); the saved option names are unchanged.
      case "mismatches-asc":
        return readDifferenceCount(a) - readDifferenceCount(b);
      case "mismatches-desc":
        return readDifferenceCount(b) - readDifferenceCount(a);
      case "identity-desc":
        return b.alignment.pairwiseIdentity - a.alignment.pairwiseIdentity;
      case "position":
      default:
        return a.alignment.templateStart - b.alignment.templateStart;
    }
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Top-level MSA renderer
// ─────────────────────────────────────────────────────────────────────────────

function renderMSA(
  el:             HTMLElement,
  doc:            SangerMSADocument,
  cleanups:       (() => void)[],
  app?:           App,
  msaSourcePath?: string,
  sessionKey?:    string,
  getSectionInfo?: () => { lineStart: number; lineEnd: number } | null,
  expectedBlockBody?: string,
  renderSignal?:  AbortSignal,
  reloadSources?: (focusReturn?: SangerMsaReloadFocus) => Promise<void>,
  surface: SangerMsaSurface = "block",
): void {
  const reviewFile = app && msaSourcePath ? app.vault.getAbstractFileByPath(msaSourcePath) : null;
  if (app && reviewFile instanceof TFile) {
    doc.reviewSnapshot = readMsaVerificationSnapshot(app, reviewFile, doc.blockId, doc.multipleBlocks) ?? undefined;
    hydrateReviewDecisions(doc);
  }
  const root = el.createDiv({
    cls:  `molbio-smsa-root${surface === "trace-review" ? " is-trace-review" : ""}`,
    attr: {
      role:     "region",
      tabindex: "0",
    },
  });
  addPassiveSangerMsaRegionLabel(
    root,
    doc.options.consensusOnly
      ? `Read alignment — ${doc.reads.length} reads; alignment columns`
      : surface === "trace-review"
      ? `${doc.reads[0]?.name ?? "Read"} aligned to ${doc.template.name}`
      : `Sanger multiple-sequence alignment against ${doc.template.name} - ${doc.reads.length} read${doc.reads.length !== 1 ? "s" : ""}`,
  );
  bindSangerHoverHint(root, cleanups);
  root.addEventListener("pointerdown", (event: PointerEvent) => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (isInteractiveSelectionTarget(target)) return;
    root.focus({ preventScroll: true });
  });

  // ── Scoped copy handler ─────────────────────────────────────────
  // Without this, drag-selecting AA pills / base cells produces malformed
  // text like `E\n▶\nF\n▶\n…` because flex-child cells get a newline between
  // them and `▶` strand-arrow glyphs leak into the clipboard. We intercept
  // the `copy` event on the MSA root only (not on the surrounding Obsidian
  // editor), walk the selection, and write a clean flat string instead.
  const onMsaCopy = (e: ClipboardEvent) => {
    const sel = window.getSelection();
    if (!sel) return;
    const rows = extractCopyRowsFromSelection(sel, root);
    if (!rows) return; // not an MSA selection — let the browser handle it
    const flat = flattenCopyRows(rows);
    if (!flat) return; // every touched row was gaps-only — fall back
    e.clipboardData?.setData("text/plain", flat);
    e.preventDefault();
  };
  root.addEventListener("copy", onMsaCopy);
  cleanups.push(() => root.removeEventListener("copy", onMsaCopy));

  const onAaCodonActivate = (event: MouseEvent | KeyboardEvent) => {
    const selected = handleSangerSourceCodonActivation(root, event);
    if (!selected) return;
    state.selectedSourceCodon = selected;
    syncSangerSourceCodonSelection(root, state);
  };
  const onAaCodonKeydown = (event: KeyboardEvent) => {
    if (handleSangerAaCodonRovingKeydown(event)) return;
    onAaCodonActivate(event);
  };
  root.addEventListener("click", onAaCodonActivate);
  root.addEventListener("keydown", onAaCodonKeydown);
  cleanups.push(() => {
    root.removeEventListener("click", onAaCodonActivate);
    root.removeEventListener("keydown", onAaCodonKeydown);
  });

  if (doc.missingReadNames?.length) {
    root.createDiv({ cls: "molbio-smsa-warnings molbio-smsa-missing-reads", text: `Read missing: ${doc.missingReadNames.join(", ")}` });
  }

  if (doc.warnings.length > 0) {
    renderWarnings(root, doc.warnings);
  }

  const resolvedSessionKey = normalizeMsaSessionKey(sessionKey ?? msaSourcePath);
  const sessionState = loadSangerMsaSessionState(resolvedSessionKey);
  const restoredCellPx = (SANGER_MSA_ZOOM_STEPS as readonly number[]).includes(sessionState.cellPx ?? 0) ? sessionState.cellPx! : BASE_CELL_PX;
  let cw = contentWidth(doc.template.sequence.length, restoredCellPx);
  if (restoredCellPx !== BASE_CELL_PX) root.style.setProperty("--molbio-smsa-cell-w", `${restoredCellPx}px`);
  for (const read of doc.reads) {
    const collapsed = sessionState.collapsed?.[read.id];
    if (collapsed !== undefined) read.viewState.collapsed = collapsed;
  }
  if (typeof sessionState.qualityThreshold === "number") {
    doc.options.qualityThreshold = Math.max(0, Math.min(40, Math.round(sessionState.qualityThreshold)));
  }
  const initialGlobalTracesOn = sessionState.globalTracesOn ?? doc.options.showTraces;
  const requestedInitialReadDensity = readDensityProfile(
    sessionState.readDensity ?? DEFAULT_SANGER_MSA_READ_DENSITY,
  ).mode;
  const initialReadDensity = effectiveReadDensityForTraceVisibility(
    requestedInitialReadDensity,
    initialGlobalTracesOn,
  );
  const traceOffAutoCompacted = initialReadDensity !== requestedInitialReadDensity;
  const initialMismatchIndex = buildEnrichedMismatchIndex(doc);
  const initialMismatches = initialMismatchIndex.items;

  // ── View state ────────────────────────────────────────────────────────────
  type SettingsReader = { settings?: Record<string, unknown> };
  const registry = (app as App & { plugins?: { plugins?: Record<string, SettingsReader> } })?.plugins?.plugins;
  const plugin = getMolBioPlugin(registry);
  const trimDefault = Number(plugin?.settings?.defaultSangerTrimQ ?? 20);
  const state: MSAViewState = {
    trimQ: Number.isFinite(trimDefault) ? Math.max(0, Math.min(40, Math.round(trimDefault))) : 20,
    overlayFeatures: new Map(),
    cellPx: restoredCellPx,
    yGain: 1,
    allMismatches:    initialMismatches,
    allMismatchTotal: initialMismatchIndex.totalCount,
    mismatchIdx:      sessionState.mismatch
      ? initialMismatches.findIndex((item) => item.readId === sessionState.mismatch?.readId && item.pos === sessionState.mismatch?.pos)
      : -1,
    selectedTemplatePos: null,
    globalTracesOn:   initialGlobalTracesOn,
    unsavedCount:     0,
    persistManualOffsets: null,
    refreshVerificationControl: null,
    reloadSources: undefined,
    translationFrame: sessionState.translationFrame ?? doc.options.translationFrame ?? "off",
    selectedSourceCodon: null,
    sortBy:           sessionState.sortBy ?? doc.options.sortBy ?? "position",
    findPanelOpen:    false,
    filterReads:      new Set(doc.reads.map(r => r.id)),
    filterType:       "all",
    filterMinQuality: 0,
    refreshFindPanel: null,
    showConsensusRow: sessionState.showConsensusRow ?? (doc.options.showConsensus !== false),
    assemblyExpanded: sessionState.assemblyExpanded ?? true,
    showAssembly:     sessionState.showAssembly ?? (doc.options.showAssembly !== false),
    showFeatures:     sessionState.showFeatures ?? (doc.options.showFeatures !== false),
    showDnaRows:      sessionState.showDnaRows ?? true,
    showSequenceAxis: sessionState.showSequenceAxis ?? true,
    showAlignmentAxis: sessionState.showAlignmentAxis ?? false,
    showPrimers:      sessionState.showPrimers ?? true,
    isCompact:        isCompactReadDensity(initialReadDensity),
    readDensity:      initialReadDensity,
    traceOffAutoCompacted,
    selectedReadId:   chooseSelectedReadId(doc, sessionState.selectedReadId ?? initialMismatches[0]?.readId),
    sessionKey:       resolvedSessionKey,
    rootEl:           root,
    bodyEl:           null,
    selectedStatusEl: null,
    useCanvasReadLanes: false,
    virtualReadLanes: new Set<VirtualReadLaneHandle>(),
    virtualReferenceLanes: new Set<VirtualReadLaneHandle>(),
    readLayoutIndices: null,
    canvasPaletteEpoch: 0,
    cachedCanvasPalette: null,
    cachedCanvasRowHeight: null,
    addLaneMode:      false,
    surface,
  };
  // A restored current difference also restores its selected template base.
  if (state.mismatchIdx >= 0) state.selectedTemplatePos = state.allMismatches[state.mismatchIdx]?.pos ?? null;
  root.dataset.readDensity = state.readDensity;
  root.dataset.tracesVisible = String(state.globalTracesOn);
  root.dataset.reviewVariantsShown = String(state.allMismatches.length);
  root.dataset.reviewVariantsTotal = String(state.allMismatchTotal);
  applySangerMsaTrackVisibility(root, state);
  syncCanvasReadLaneMode(root, doc, state);

  if (sessionState.globalTracesOn !== undefined) {
    syncGlobalTraceVisibility(doc, state.globalTracesOn);
  }

  // Apply initial sort order
  applySortOrder(doc.reads, state.sortBy);

  // Create header placeholder first (DOM order: header before body)
  // The slot is the sticky containing block in Workbench. Keeping the class
  // here (rather than only on the nested toolbar) lets the complete control
  // row remain available after mismatch navigation scrolls a read into view.
  const headerSlot = root.createDiv({ cls: "molbio-smsa-header-slot" });
  const selectedStatus = root.createDiv({
    cls: "molbio-smsa-selected-read-status",
    attr: {
      role: "status",
      "aria-live": "polite",
    },
  });
  state.selectedStatusEl = selectedStatus;

  // ── Body: the single horizontally-scrollable track container ─────────────
  // Declared before header is populated so header's scroll functions can
  // reference it via closure.
  const body: ViewerBody = root.createDiv({ cls: "molbio-smsa-body" });
  state.bodyEl = body;
  // The name panel's preferred width fits the read names. CSS narrows it in
  // narrow panes (see --molbio-smsa-panel-w) so the track keeps its bases.
  const nameWidth = readNamePanelWidth(doc.reads.map((read) => read.name));
  root.style.setProperty("--molbio-smsa-panel-fit", `${nameWidth}px`);
  // Feature lanes own delayed document-level outside-click listeners. Dispose
  // whichever lanes are still mounted when the whole viewer is torn down;
  // rebuilt lanes dispose themselves immediately in rebuildTemplateFeatureLanes.
  cleanups.push(() => {
    body.querySelectorAll<HTMLElement>(".molbio-smsa-feature-lane").forEach((lane) => {
      (lane as HTMLElement & { __molbioFeatureLaneCleanup?: () => void }).__molbioFeatureLaneCleanup?.();
    });
  });

  // Manual read positioning is biological review state, not a disposable
  // viewport preference. Queue codeblock writes through vault.process so
  // drag/keyboard changes survive a rerender without overwriting concurrent
  // editor or agent changes. Bursty keyboard nudges coalesce into one write.
  let offsetPersistTimer: ReturnType<typeof setTimeout> | null = null;
  let offsetPersistRevision = 0;
  let offsetSavedRevision = 0;
  let offsetPersistInFlight = false;
  let offsetPersistTask: Promise<void> | null = null;
  let offsetPersistFailed = false;
  let offsetPersistClosing = false;
  let offsetFailureNotified = false;
  let layoutFocusReturn: SangerMsaFocusReturn | null = null;
  let layoutUndoPending = false;

  const flushManualOffsets = async (): Promise<void> => {
    if (offsetPersistTask) {
      await offsetPersistTask;
      return;
    }
    if (offsetPersistRevision <= offsetSavedRevision) return;
    if (!app || !msaSourcePath || !getSectionInfo || expectedBlockBody === undefined) {
      updateManualOffsetSaveStatus(root, "error", "Layout not saved in this preview");
      return;
    }
    const sectionInfo = getSectionInfo();
    if (!sectionInfo) {
      updateManualOffsetSaveStatus(root, "error", "Layout save failed · Retry");
      if (!offsetFailureNotified) {
        offsetFailureNotified = true;
        notify.error(
          "Saving read positions",
          new Error("the source Sanger MSA codeblock could not be located"),
        );
      }
      return;
    }

    const targetRevision = offsetPersistRevision;
    const offerLayoutUndo = layoutUndoPending;
    layoutUndoPending = false;
    const focusReturnForWrite = layoutFocusReturn;
    const entries = doc.reads.map((read) => ({
      id: read.id,
      legacyId: read.legacyLayoutId,
      manualOffset: read.manualOffset,
      strand: read.manualStrand ?? null,
      trim: read.viewState.trim ? { ...read.viewState.trim } : null,
    }));
    offsetPersistInFlight = true;
    let finishPersist!: () => void;
    offsetPersistTask = new Promise<void>((resolve) => { finishPersist = resolve; });
    offsetPersistFailed = false;
    updateManualOffsetSaveStatus(root, "saving", "Saving read layout…");
    try {
      const { persistManualOffsetsToSource } = await import("./persist-manual-offsets");
      const receipt = await persistManualOffsetsToSource(
        app,
        msaSourcePath,
        sectionInfo,
        entries,
        expectedBlockBody,
        focusReturnForWrite ? (prepared) => focusReturnForWrite.prepare(prepared) : undefined,
        doc.template,
      );
      focusReturnForWrite?.commit(receipt);
      expectedBlockBody = receipt.blockBody;
      offsetSavedRevision = targetRevision;
      offsetFailureNotified = false;
      state.unsavedCount = Math.max(0, offsetPersistRevision - offsetSavedRevision);
      state.refreshVerificationControl?.();
      if (offsetPersistRevision === offsetSavedRevision) {
        updateManualOffsetSaveStatus(root, "saved", "Read layout saved");
        if (offerLayoutUndo && receipt.undo) {
          const fragment = document.createDocumentFragment();
          fragment.append("Read layout saved. ");
          const undo = fragment.appendChild(document.createElement("button"));
          undo.type = "button"; undo.textContent = "Undo";
          const notice = notify.actionable(fragment, 10_000);
          undo.addEventListener("click", () => {
            if (offsetPersistRevision !== targetRevision) {
              notify.warn("The read layout changed again. Undo the newer edit first.");
              return;
            }
            undo.disabled = true;
            void receipt.undo!().then(async () => {
              notice.hide?.();
              await state.reloadSources?.();
            }).catch(error => { undo.disabled = false; notify.error("Undo read layout", error); });
          });
        }
      }
    } catch (err) {
      layoutUndoPending ||= offerLayoutUndo;
      focusReturnForWrite?.cancel();
      offsetPersistFailed = true;
      updateManualOffsetSaveStatus(root, "error", "Layout save failed · Retry");
      if (!offsetFailureNotified) {
        offsetFailureNotified = true;
        notify.error(
          "Read positions changed in this view but could not be saved to the Sanger MSA codeblock.",
          err,
        );
      }
    } finally {
      offsetPersistInFlight = false;
      offsetPersistTask = null;
      finishPersist();
      if (
        !offsetPersistFailed &&
        offsetPersistRevision > offsetSavedRevision
      ) {
        if (offsetPersistClosing) {
          void flushManualOffsets();
        } else {
          if (offsetPersistTimer !== null) clearTimeout(offsetPersistTimer);
          offsetPersistTimer = setTimeout(() => {
            offsetPersistTimer = null;
            void flushManualOffsets();
          }, 0);
        }
      }
    }
  };

  if (reloadSources) {
    state.reloadSources = async (trigger?: HTMLElement): Promise<void> => {
      const focusReturn = captureSangerMsaReloadFocus(trigger);
      try {
        if (offsetPersistTimer !== null) {
          clearTimeout(offsetPersistTimer);
          offsetPersistTimer = null;
        }
        while (offsetPersistRevision > offsetSavedRevision) {
          const previousSavedRevision = offsetSavedRevision;
          await flushManualOffsets();
          if (offsetPersistFailed || (offsetSavedRevision === previousSavedRevision && !offsetPersistInFlight)) {
            throw new Error("Save the current read layout before reloading. Use Retry beside the layout status.");
          }
        }
        await reloadSources(focusReturn);
      } finally {
        focusReturn?.dispose();
      }
    };
  }

  state.persistManualOffsets = (immediate = false, focusTarget, offerUndo = false): void => {
    layoutUndoPending ||= offerUndo;
    layoutFocusReturn = captureSangerMsaFocusReturn(root, msaSourcePath, focusTarget);
    offsetPersistRevision++;
    state.unsavedCount = Math.max(1, offsetPersistRevision - offsetSavedRevision);
    offsetPersistFailed = false;
    updateManualOffsetSaveStatus(
      root,
      "pending",
      state.unsavedCount === 1
        ? "Read layout change pending"
        : `${state.unsavedCount} read layout changes pending`,
    );
    if (offsetPersistTimer !== null) {
      clearTimeout(offsetPersistTimer);
      offsetPersistTimer = null;
    }
    if (immediate) {
      void flushManualOffsets();
    } else {
      offsetPersistTimer = setTimeout(() => {
        offsetPersistTimer = null;
        void flushManualOffsets();
      }, 220);
    }
  };
  if (app && msaSourcePath && getSectionInfo && expectedBlockBody !== undefined) {
    state.duplicateRead = async (read) => {
      if (offsetPersistTask) await offsetPersistTask;
      if (renderSignal?.aborted) throw new Error("The alignment refreshed; retry Duplicate read in the current view.");
      const sectionInfo = getSectionInfo();
      if (!sectionInfo) throw new Error("Reload the alignment before duplicating a read.");
      // Save all current placements first; the duplicate inherits this read's state.
      const { duplicateSangerReadToSource } = await import("./persist-manual-offsets");
      if (renderSignal?.aborted) throw new Error("The alignment refreshed; retry Duplicate read in the current view.");
      await flushManualOffsets();
      if (offsetPersistFailed || expectedBlockBody === undefined) throw new Error("Save the read layout before duplicating a read.");
      await duplicateSangerReadToSource(app, msaSourcePath, sectionInfo, expectedBlockBody, read);
      notify.ok("Read duplicated.");
      await reloadSources?.();
    };
  }
  cleanups.push(() => {
    offsetPersistClosing = true;
    if (offsetPersistTimer !== null) {
      clearTimeout(offsetPersistTimer);
      offsetPersistTimer = null;
      void flushManualOffsets();
    }
  });

  let virtualLaneRaf = 0;
  const cancelVirtualLaneRaf = () => {
    if (virtualLaneRaf !== 0 && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(virtualLaneRaf);
    }
    virtualLaneRaf = 0;
  };
  const updateVirtualReadLanes = () => {
    virtualLaneRaf = 0;
    flushVirtualLanes(state);
  };
  const scheduleVirtualLaneUpdate = () => {
    if (virtualLaneRaf !== 0) return;
    if (typeof requestAnimationFrame === "function") {
      virtualLaneRaf = requestAnimationFrame(updateVirtualReadLanes);
    } else {
      updateVirtualReadLanes();
    }
  };
  const hasUncoveredVirtualLane = (scrollLeft: number, clientWidth: number): boolean => {
    if (state.virtualReferenceLanes) {
      for (const lane of state.virtualReferenceLanes) {
        if (lane.coversViewport && !lane.coversViewport(scrollLeft, clientWidth)) return true;
      }
    }
    for (const lane of state.virtualReadLanes) {
      if (lane.coversViewport && !lane.coversViewport(scrollLeft, clientWidth)) return true;
    }
    return false;
  };
  const onBodyScroll = () => {
    if (hasUncoveredVirtualLane(body.scrollLeft, body.clientWidth)) {
      cancelVirtualLaneRaf();
      flushVirtualLanes(state);
      return;
    }
    scheduleVirtualLaneUpdate();
  };
  body.addEventListener("scroll", onBodyScroll, { passive: true });
  cleanups.push(() => {
    body.removeEventListener("scroll", onBodyScroll);
    cancelVirtualLaneRaf();
  });
  if (typeof ResizeObserver !== "undefined") {
    const laneResizeObserver = new ResizeObserver(() => {
      state.cachedCanvasRowHeight = null;
      scheduleVirtualLaneUpdate();
    });
    laneResizeObserver.observe(body);
    cleanups.push(() => laneResizeObserver.disconnect());
  }
  const invalidateThemePalette = () => {
    state.canvasPaletteEpoch = (state.canvasPaletteEpoch ?? 0) + 1;
    state.cachedCanvasPalette = null;
    state.cachedCanvasRowHeight = null;
    scheduleVirtualLaneUpdate();
  };
  const ownerDoc = root.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  if (typeof MutationObserver !== "undefined" && ownerDoc) {
    const themeObserver = new MutationObserver(invalidateThemePalette);
    if (ownerDoc.body) themeObserver.observe(ownerDoc.body, { attributes: true, attributeFilter: ["class", "style"] });
    if (ownerDoc.documentElement) themeObserver.observe(ownerDoc.documentElement, { attributes: true, attributeFilter: ["class", "style"] });
    cleanups.push(() => themeObserver.disconnect());
  }
  const workspace = (app as {
    workspace?: {
      on?: (name: "css-change", callback: () => void) => unknown;
      offref?: (ref: unknown) => void;
    };
  } | undefined)?.workspace;
  if (workspace && typeof workspace.on === "function") {
    const cssChangeRef = workspace.on("css-change", invalidateThemePalette);
    if (cssChangeRef !== undefined && typeof workspace.offref === "function") {
      cleanups.push(() => workspace.offref!(cssChangeRef));
    }
  }

  const onReadSelectCapture = (event: MouseEvent) => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    const readEl = target?.closest<HTMLElement>(
      ".molbio-smsa-read-track[data-read-id], .molbio-smsa-cov-read[data-read-id], .molbio-smsa-assembly-read-bar[data-read-id]",
    );
    const readId = readEl?.dataset.readId;
    if (!readId) return;
    if (readEl.classList.contains("molbio-smsa-read-track") && isInteractiveSelectionTarget(target)) return;
    selectSangerRead(readId, doc, state, { scrollRow: false });
    const baseCell = target?.closest<HTMLElement>(".molbio-smsa-cell[data-pos]");
    if (baseCell) {
      root.querySelector(".molbio-smsa-cell.is-selected-base")?.classList.remove("is-selected-base");
      baseCell.classList.add("is-selected-base");
    }
  };
  root.addEventListener("click", onReadSelectCapture, true);
  cleanups.push(() => root.removeEventListener("click", onReadSelectCapture, true));

  // Clicking a difference (a base, a trace mark or a coverage tick) makes it
  // the current difference and selects its template base; clicking any other
  // base selects that template base. Hosts select a position with
  // SANGER_MSA_SELECT_POSITION_EVENT, which also scrolls it into view.
  const selectTemplatePosition = (
    detail: SangerMsaSelectPositionDetail,
    opts: { scroll: boolean },
  ): void => {
    const pos = Math.trunc(detail.pos);
    if (!Number.isFinite(pos) || pos < 1 || pos > doc.template.sequence.length) return;
    const index = detail.readId
      ? state.allMismatches.findIndex((mm) => mm.readId === detail.readId && (
        detail.alignmentCol !== undefined ? mm.alignmentCol === detail.alignmentCol : mm.pos === pos
      ))
      : -1;
    const jump = body.__jumpToMismatch;
    if (index >= 0 && jump) {
      jump(index, { scroll: opts.scroll });
      return;
    }
    state.selectedTemplatePos = pos;
    if (detail.readId) selectSangerRead(detail.readId, doc, state, { scrollRow: false });
    else updateSelectedReadStatus(doc, state);
    if (opts.scroll) {
      body.scrollLeft = centeredScrollLeft(body, templatePosToX(pos, state.cellPx));
      flushVirtualLanes(state);
    }
    syncSelectedTemplateBase(root, state);
  };
  const onDifferenceClick = (event: MouseEvent): void => {
    if (event.button !== 0 || state.addLaneMode) return;
    const target = event.target instanceof Element ? event.target : null;
    const marker = target?.closest<HTMLElement>([
      ".molbio-smsa-body .molbio-smsa-cell[data-pos]",
      ".molbio-smsa-read-track .molbio-smsa-cell[data-alignment-col]",
      ".molbio-smsa-trace-mm[data-pos]",
      ".molbio-smsa-canvas-mm[data-alignment-col]",
      ".molbio-smsa-cov-mm-tick[data-pos]",
      ".molbio-smsa-selected-mismatch-tick[data-pos]",
    ].join(","));
    if (!marker || !root.contains(marker)) return;
    const readId = marker.closest<HTMLElement>("[data-read-id]")?.dataset.readId;
    const alignmentCol = marker.dataset.alignmentCol !== undefined
      ? Number(marker.dataset.alignmentCol)
      : undefined;
    const pos = Number(marker.dataset.pos ?? marker.dataset.insertionBoundary ?? "");
    if (!Number.isFinite(pos) && alignmentCol === undefined) return;
    const resolvedPos = Number.isFinite(pos)
      ? pos
      : state.allMismatches.find((mm) => mm.readId === readId && mm.alignmentCol === alignmentCol)?.pos;
    if (resolvedPos === undefined) return;
    selectTemplatePosition({ pos: resolvedPos, readId, alignmentCol }, { scroll: false });
  };
  root.addEventListener("click", onDifferenceClick);
  const onSelectPositionRequest = (event: Event): void => {
    const detail = (event as CustomEvent<SangerMsaSelectPositionDetail>).detail;
    if (detail && typeof detail.pos === "number") selectTemplatePosition(detail, { scroll: true });
  };
  root.addEventListener(SANGER_MSA_SELECT_POSITION_EVENT, onSelectPositionRequest);
  cleanups.push(() => {
    root.removeEventListener("click", onDifferenceClick);
    root.removeEventListener(SANGER_MSA_SELECT_POSITION_EVENT, onSelectPositionRequest);
  });

  // Rebuilt read tracks may own canvases, popovers, resize/scroll listeners,
  // and fixed-position panels. Scope those resources to the track that
  // created them instead of accumulating them until the entire note unloads.
  const readTrackCleanups = new Map<HTMLElement, (() => void)[]>();
  const disposeReadTrack = (trackEl: HTMLElement): void => {
    const trackCleanups = readTrackCleanups.get(trackEl) ?? [];
    readTrackCleanups.delete(trackEl);
    for (const cleanup of trackCleanups.splice(0)) {
      try {
        cleanup();
      } catch {
        // A read rebuild should remain best-effort even if a detached popover
        // already disposed one of its resources.
      }
    }
    trackEl.remove();
  };
  const buildManagedReadTrack = (read: SangerRead): HTMLElement => {
    const trackCleanups: (() => void)[] = [];
    const track = buildReadTrack(
      read,
      doc,
      cw,
      trackCleanups,
      state,
      rebuildReadTracks,
    );
    readTrackCleanups.set(track, trackCleanups);
    return track;
  };
  cleanups.push(() => {
    for (const trackEl of [...readTrackCleanups.keys()]) disposeReadTrack(trackEl);
    disposeAllVirtualReferenceLanes(state);
    state.readLayoutIndices = null;
    state.cachedCanvasPalette = null;
    state.cachedCanvasRowHeight = null;
  });

  // Declare rebuild before it's needed in header
  function rebuildReadTracks(): void {
    hydrateReviewDecisions(doc);
    const savedScrollLeft = body.scrollLeft;
    syncCanvasReadLaneMode(root, doc, state);
    state.virtualReadLanes.clear();
    state.readLayoutIndices = null;
    state.selectedReadId = chooseSelectedReadId(doc, state.selectedReadId);
    persistSangerMsaSessionPatch(state, { selectedReadId: state.selectedReadId });

    // Remove all existing read tracks
    const existing = Array.from(
      body.querySelectorAll<HTMLElement>(".molbio-smsa-read-track")
    );
    for (const trackEl of existing) disposeReadTrack(trackEl);

    // Rebuild the canonical typed review list while retaining the same active
    // biological variant whenever it still exists. Index-only clamping can
    // silently jump to another read when a preceding read is hidden/trimmed.
    const previousMismatches = state.allMismatches;
    const previousMismatchIdx = state.mismatchIdx;
    const previousSelectedMismatch = previousMismatches[previousMismatchIdx] ?? null;
    const nextMismatchIndex = buildEnrichedMismatchIndex(doc);
    state.allMismatches = nextMismatchIndex.items;
    state.allMismatchTotal = nextMismatchIndex.totalCount;
    const refreshedSelectedMismatch = previousSelectedMismatch
      ? refreshExactReviewVariant(doc, previousSelectedMismatch)
      : null;
    if (refreshedSelectedMismatch) {
      const canonical = canonicalizePrimaryReviewVariant(
        state.allMismatches,
        refreshedSelectedMismatch,
      );
      state.allMismatches = canonical.items;
      state.mismatchIdx = canonical.index;
    } else if (previousMismatchIdx < 0) {
      // There is no current difference until the user picks one.
      state.mismatchIdx = -1;
    } else {
      state.mismatchIdx = reconcilePrimaryReviewVariantIndex(
        previousMismatches,
        previousMismatchIdx,
        state.allMismatches,
      );
    }
    updateMismatchNavDisplay(root, state);

    body.__refreshMismatchDensity?.();
    body.__rebuildConsensusRow?.();
    if (doc.options.consensusOnly) body.__rebuildTranslation?.();
    body.__rebuildCustomTranslations?.();

    // Re-insert read tracks
    const covTrack = body.querySelector<HTMLElement>(".molbio-smsa-coverage-track");
    for (const read of doc.reads) {
      if (read.viewState.hidden) continue;
      const newTrack = buildManagedReadTrack(read);
      if (covTrack) {
        body.insertBefore(newTrack, covTrack);
      } else {
        body.appendChild(newTrack);
      }
    }

    // Rebuild coverage map
    const oldCov = body.querySelector<HTMLElement>(".molbio-smsa-coverage-track");
    if (oldCov) oldCov.remove();
    renderCoverageMap(body, doc, cw, state, body);

    // The sticky assembly minimap caches read spans/mismatch marks, so rebuild
    // it alongside the tracks after trim/flip/hide/realign mutations.
    if (state.showAssembly) {
      disposeAssembly();
      setAssemblyVisible(true);
    }

    body.scrollLeft = savedScrollLeft;
    refreshHeaderSummary(root, doc, state);
    state.refreshVerificationControl?.();
    updateSelectedReadStatus(doc, state);
    updateSelectedReadAffordances(root, state);
    syncCurrentMismatchAffordances(root, state);
    syncSangerSourceCodonSelection(root, state);
    if (state.findPanelOpen) state.refreshFindPanel?.();
  }

  // Expose rebuild on body element for header button access
  body.__rebuildReadTracks = rebuildReadTracks;

  let assemblyHandle: { destroy: () => void } | null = null;
  let assemblyCleanups: (() => void)[] = [];
  function disposeAssembly(): void {
    assemblyHandle?.destroy();
    assemblyHandle = null;
    for (const cleanup of assemblyCleanups.splice(0)) {
      try {
        cleanup();
      } catch {
        // Detached minimap resources are safe to ignore during a rebuild.
      }
    }
  }
  function setAssemblyVisible(visible: boolean): void {
    state.showAssembly = visible;
    doc.options.showAssembly = visible;
    persistSangerMsaSessionPatch(state, { showAssembly: visible });
    if (!visible) {
      disposeAssembly();
      return;
    }
    if (assemblyHandle) return;
    assemblyCleanups = [];
    assemblyHandle = renderAssemblyView(root, doc, body, assemblyCleanups, state.assemblyExpanded, (expanded) => {
      state.assemblyExpanded = expanded;
      persistSangerMsaSessionPatch(state, { assemblyExpanded: expanded });
      updateSelectedReadAffordances(root, state);
    }, {
      cellPx: state.cellPx,
      readBarHitHeight: 24,
      differencePositions: readDifferencePositions,
      differenceCount: readDifferenceCount,
    });
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => updateSelectedReadAffordances(root, state));
    }
  }
  cleanups.push(disposeAssembly);
  body.__setAssemblyVisible = setAssemblyVisible;

  // ── Header with interaction controls (populates the headerSlot div) ────────
  const setZoom = (size: number): void => {
    const half = Math.max(1, body.clientWidth - currentNamePanelWidth(body)) / 2;
    const center = (body.scrollLeft + half) / state.cellPx;
    state.cellPx = size;
    state.cachedCanvasRowHeight = null;
    root.style.setProperty("--molbio-smsa-cell-w", `${size}px`);
    cw = contentWidth(doc.template.sequence.length, size);
    for (const lane of Array.from(body.querySelectorAll<HTMLElement>(".molbio-smsa-feature-lane"))) {
      (lane as HTMLElement & { __molbioFeatureLaneCleanup?: () => void }).__molbioFeatureLaneCleanup?.();
    }
    disposeAllVirtualReferenceLanes(state);
    body.querySelectorAll(".molbio-smsa-template-track, .molbio-smsa-custom-translation-track, .molbio-smsa-consensus-track, .molbio-smsa-coverage-track").forEach(track => track.remove());
    renderReferenceTracks();
    rebuildReadTracks();
    body.scrollLeft = Math.max(0, center * size - half);
    flushVirtualLanes(state);
  };
  renderHeaderBar(headerSlot, doc, state, body, setZoom, cleanups, app, msaSourcePath, renderSignal, expectedBlockBody);
  if (surface === "trace-review") {
    // The trace view's review owns this alignment and its save: no realign,
    // re-anchor, codeblock review, comment, translation-lane or sort controls.
    for (const selector of TRACE_REVIEW_OMITTED_HEADER_CONTROLS) {
      headerSlot.querySelectorAll(selector).forEach((el) => el.remove());
    }
  }
  refreshHeaderSummary(root, doc, state);
  updateSelectedReadStatus(doc, state);

  // ── Read tracks ────────────────────────────────────────────────────────────
  // The derived consensus supplies alignment columns, never a template track.
  const isConsensusOnly = doc.options.consensusOnly;

  function renderReferenceTracks(): void {
    if (!isConsensusOnly) {
      renderTemplateTrack(body, doc, cw, state, cleanups);
      renderCustomTranslationLanes(body, doc, cw, state.cellPx, state);
    }
    if (state.showConsensusRow) renderConsensusRow(body, doc, cw, state);
    else body.__rebuildConsensusRow = undefined;
    if (isConsensusOnly) renderCustomTranslationLanes(body, doc, cw, state.cellPx, state);
  }
  renderReferenceTracks();

  // Expose rebuild for close-button handlers — rebuilds only the custom-lane
  // tracks and re-anchors them right after the template track.
  body.__rebuildCustomTranslations = () => {
    const existing = Array.from(
      body.querySelectorAll<HTMLElement>(".molbio-smsa-custom-translation-track"),
    );
    for (const el of existing) {
      disposeVirtualReferenceLanesIn(el);
      el.remove();
    }
    const sourceTrack = body.querySelector(isConsensusOnly ? ".molbio-smsa-consensus-track" : ".molbio-smsa-template-track");
    const anchor = sourceTrack ? sourceTrack.nextSibling : body.querySelector(".molbio-smsa-read-track, .molbio-smsa-coverage-track");
    for (const lane of doc.options.customTranslations) {
      const resolved = resolveCustomTranslationLane(doc, lane);
      const trackEl  = buildCustomTranslationTrack(resolved, doc, cw, body, state.cellPx, state);
      body.insertBefore(trackEl, anchor);
    }
    syncSangerSourceCodonSelection(root, state);
  };

  // Stash a persist callback on body so each lane's × close button
  // can write the post-removal `customTranslations:` list back to the source
  // codeblock. The callback resolves to a no-op when the renderer wasn't
  // given an app + sourcePath + getSectionInfo triplet — that happens for
  // ad-hoc preview surfaces and the build-modal scratch render where there's
  // no codeblock-in-file to patch.
  body.__persistCustomTranslations = async (): Promise<void> => {
    if (!app || !msaSourcePath || !getSectionInfo || expectedBlockBody === undefined) return;
    const sectionInfo = getSectionInfo();
    if (!sectionInfo) return;
    const { persistCustomTranslationsToSource } = await import("./persist-custom-translations");
    expectedBlockBody = await persistCustomTranslationsToSource(
      app,
      msaSourcePath,
      sectionInfo,
      doc.options.customTranslations,
      expectedBlockBody,
      doc.template,
    );
  };

  for (const read of doc.reads) {
    if (read.viewState.hidden) continue;
    const trackEl = buildManagedReadTrack(read);
    body.appendChild(trackEl);
  }

  // ── Wire body-level drag-to-pick for add-lane mode ──────
  wireAddLaneDragSelection(body, doc, state, cleanups, app);

  renderCoverageMap(body, doc, cw, state, body);

  // ── Assembly view (sticky bottom minimap + scrub bar) ─────────────────────
  setAssemblyVisible(state.showAssembly);
  updateSelectedReadAffordances(root, state);
  syncCurrentMismatchAffordances(root, state);

  // ── Auto-anchor the initial viewport to the aligned read
  //    span so the reads are visible on load. Without this the viewport sits at
  //    template column 1 while reads align downstream (e.g. cols 600+), showing
  //    blank read lanes until the user manually scrolls. No-op when reads already
  //    start at/near the left edge. Runs once after first paint (rAF) so
  //    body.clientWidth is laid out and the virtual read lanes repaint on scroll.
  {
    const firstCol = initialReadTemplatePosition(doc.reads.map((read) => ({
      id: read.id,
      hidden: read.viewState.hidden,
      templateStart: read.alignment.templateStart,
    })), state.selectedReadId);
    if (firstCol > 1) {
      const applyInitialAnchor = (): void => {
        const railWidth = currentNamePanelWidth(body);
        const margin = Math.max(railWidth + 40, body.clientWidth * 0.2);
        body.scrollLeft = Math.max(0, templatePosToX(firstCol, state.cellPx) + railWidth - margin);
        flushVirtualLanes(state);
      };
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(applyInitialAnchor);
      } else {
        applyInitialAnchor();
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Mismatch navigator update helper
// ─────────────────────────────────────────────────────────────────────────────

/**
 * True when a key press belongs to text entry or to a modal rather than to
 * the viewer's single-key shortcuts (n, Shift+N, p, t, c, s, /): focus is in
 * a text input, textarea, select or contenteditable element, or a modal is
 * open over the view.
 */
export function isSangerShortcutBlocked(target: Element | null | undefined): boolean {
  const el = target instanceof HTMLElement ? target : null;
  if (el && (
    el.tagName === "INPUT"
    || el.tagName === "TEXTAREA"
    || el.tagName === "SELECT"
    || el.isContentEditable
  )) return true;
  if (el?.closest(".modal-container, .modal, [aria-modal='true']")) return true;
  const doc = el?.ownerDocument ?? (typeof document === "undefined" ? null : document);
  return Boolean(doc?.querySelector(".modal-container"));
}

function updateMismatchNavDisplay(container: HTMLElement, state: MSAViewState): void {
  const nav = container.querySelector<HTMLElement>(".molbio-smsa-mm-nav");
  if (!nav) return;

  const shown = state.allMismatches.length;
  const total = state.allMismatchTotal;
  const idx   = state.mismatchIdx;

  const countEl = nav.querySelector<HTMLElement>(".molbio-smsa-mm-nav-count");
  if (countEl) {
    countEl.textContent = total === 0
      ? "0 / 0"
      : total > shown
      ? `${idx < 0 ? "–" : idx + 1} / ${shown.toLocaleString()} shown (${total.toLocaleString()} total)`
      : `${idx < 0 ? "–" : idx + 1} / ${shown}`;
  }

  const prevBtn = nav.querySelector<HTMLButtonElement>(".molbio-smsa-mm-prev");
  const nextBtn = nav.querySelector<HTMLButtonElement>(".molbio-smsa-mm-next");
  if (prevBtn) prevBtn.disabled = shown === 0;
  if (nextBtn) nextBtn.disabled = shown === 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// Warnings strip
// ─────────────────────────────────────────────────────────────────────────────

function renderWarnings(parent: HTMLElement, warnings: string[]): void {
  const bar = parent.createDiv({ cls: "molbio-smsa-warnings" });
  bar.createSpan({
    cls:  "molbio-smsa-warn-chip",
    text: `⚠ ${warnings.length} warning${warnings.length > 1 ? "s" : ""}`,
  });
  const list = bar.createEl("details", { cls: "molbio-smsa-warn-details" });
  list.createEl("summary", { text: "Show details" });
  const ul = list.createEl("ul");
  for (const w of warnings) {
    ul.createEl("li", { text: w });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Header bar (mismatch nav + global trace toggle)
// ─────────────────────────────────────────────────────────────────────────────

function bindShortHeaderOverflowCue(
  slot: HTMLElement,
  bar: HTMLElement,
  cleanups: (() => void)[],
): void {
  const cue = slot.createEl("button", {
    cls: "molbio-smsa-header-overflow-cue",
    text: "›",
    attr: {
      type: "button",
      hidden: "",
      "aria-label": "Show more review controls",
    },
  });
  setPassiveSangerHint(cue, "Show more review controls");

  let atEnd = false;
  let frame: { owner: Window; id: number } | undefined;
  const cancelSync = (): void => {
    if (frame) frame.owner.cancelAnimationFrame(frame.id);
    frame = undefined;
  };
  const sync = (): void => {
    frame = undefined;
    // Decide whether the controls need scrolling against the slot's full
    // width, not the already-reduced toolbar width. Otherwise the cue gutter
    // can make itself permanently necessary after a resize.
    const hasOverflow = bar.scrollWidth > slot.clientWidth + 8;
    slot.classList.toggle("is-overflowing", hasOverflow);
    const maxScroll = Math.max(0, bar.scrollWidth - bar.clientWidth);
    cue.toggleAttribute("hidden", !hasOverflow);
    if (!hasOverflow) {
      atEnd = false;
      return;
    }
    atEnd = bar.scrollLeft >= maxScroll - 8;
    cue.setText(atEnd ? "‹" : "›");
    const label = atEnd ? "Back to review controls" : "Show more review controls";
    cue.setAttribute("aria-label", label);
    setPassiveSangerHint(cue, label);
  };
  const scheduleSync = (): void => {
    if (frame) return;
    const owner = bar.ownerDocument.defaultView;
    if (owner?.requestAnimationFrame) frame = { owner, id: owner.requestAnimationFrame(sync) };
    else sync();
  };

  cue.addEventListener("pointerdown", (event) => {
    // Live Preview treats pointerdown inside an embed as an instruction to
    // reveal source. Keep this toolbar control inside the rendered surface.
    event.stopPropagation();
  });
  cue.addEventListener("mousedown", (event) => event.stopPropagation());
  cue.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const maxScroll = Math.max(0, bar.scrollWidth - bar.clientWidth);
    const target = atEnd
      ? 0
      : Math.min(maxScroll, bar.scrollLeft + Math.max(220, bar.clientWidth * 0.72));
    const reducedMotion = bar.ownerDocument.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    bar.scrollTo({ left: target, behavior: reducedMotion ? "auto" : "smooth" });
    scheduleSync();
  });
  bar.addEventListener("scroll", scheduleSync, { passive: true });

  const resizeObserver = typeof ResizeObserver !== "undefined"
    ? new ResizeObserver(scheduleSync)
    : null;
  resizeObserver?.observe(bar);
  const stopMigration = bar.onWindowMigrated?.(() => {
    cancelSync();
    scheduleSync();
  });
  scheduleSync();

  cleanups.push(() => {
    bar.removeEventListener("scroll", scheduleSync);
    resizeObserver?.disconnect();
    stopMigration?.();
    cancelSync();
    slot.classList.remove("is-overflowing");
    cue.remove();
  });
}

function renderHeaderBar(
  slot:            HTMLElement & { __msaHeaderBar?: HTMLElement },
  doc:             SangerMSADocument,
  state:           MSAViewState,
  body:            ViewerBody,
  setZoom:         (size: number) => void,
  cleanups:        (() => void)[],
  app?:            App,
  msaSourcePath?:  string,
  renderSignal?:   AbortSignal,
  expectedBlockBody?: string,
): void {
  const bar = slot.createDiv({ cls: "molbio-smsa-header" });
  // Store ref on slot so updateMismatchNavDisplay can find it
  slot.__msaHeaderBar = bar;

  const visibleReads = visibleReadCount(doc);
  const alignedReads = alignedReadCount(doc);
  const counts = confidenceCounts(doc);
  const traceReads = measuredTraceCount(doc);

  const titleWrap = bar.createDiv({ cls: "molbio-smsa-header-title" });
  const referenceFile = app && doc.template.sourcePath && app.vault.getAbstractFileByPath(doc.template.sourcePath);
  if (app && referenceFile instanceof TFile && !doc.options.consensusOnly) {
    const link = titleWrap.createEl("button", { cls: "molbio-smsa-header-name", text: doc.template.name,
      attr: { type: "button", "aria-label": `Open ${doc.template.name} evidence in Workbench` } });
    link.addEventListener("click", () => {
      void import("../molecular-workbench-navigation").then(({ openMolecularWorkbenchFile }) =>
        openMolecularWorkbenchFile(app, referenceFile, "metadata")).catch(error => notify.error("Open reference", error));
    });
  } else titleWrap.createSpan({ cls: "molbio-smsa-header-name", text: doc.template.name });
  titleWrap.createDiv({
    cls: "molbio-smsa-header-verdict",
    attr: { "data-summary-role": "verdict", role: "status", "aria-live": "polite" },
  });
  // The differences statement follows the verdict on its line
  // (created below, in the verdict's colour when the verdict limits the
  // pass), and the read counts share one line.
  const metricsWrap = titleWrap.createDiv({
    cls: "molbio-smsa-header-metrics",
    attr: { role: "group" },
  });
  addPassiveSangerMsaRegionLabel(metricsWrap, "Sanger review summary");
  metricsWrap.createSpan({
    cls:  "molbio-smsa-header-subtitle",
    text: `${visibleReads} visible of ${doc.reads.length} read${doc.reads.length !== 1 ? "s" : ""} · ${doc.template.sequence.length.toLocaleString()} bp`,
    attr: { "data-summary-role": "subtitle" },
  });
  addHeaderMetric(metricsWrap, "aligned", "used as evidence", `${alignedReads} of ${visibleReads} reads`);
  addHeaderMetric(metricsWrap, "placement", "ambiguous placement", "0");
  addHeaderMetric(metricsWrap, "weak", "weak", String(counts.weak));
  addHeaderMetric(metricsWrap, "unaligned", "does not align", String(counts.unaligned));
  addHeaderMetric(metricsWrap, "hidden", "hidden", String(doc.reads.length - visibleReads));
  addHeaderMetric(metricsWrap, "trace", "traces", `${traceReads} of ${visibleReads}`);
  addHeaderMetric(metricsWrap, "quality", `Q${doc.options.qualityThreshold}+`, evidenceQualityValue(doc));

  // Spacer
  bar.createDiv({ cls: "molbio-smsa-header-spacer" });
  const reviewGroup = bar.createDiv({ cls: "molbio-smsa-toolbar-group is-review" });
  const toolGroup = bar.createDiv({ cls: "molbio-smsa-toolbar-group is-tools" });
  const actionGroup = bar.createDiv({ cls: "molbio-smsa-toolbar-group is-actions" });
  const zoom = toolGroup.createDiv({ cls: "molbio-smsa-zoom", attr: { role: "group", "aria-label": "Horizontal zoom" } });
  const steps = SANGER_MSA_ZOOM_STEPS;
  const minus = zoom.createEl("button", { text: "−", attr: { type: "button", "aria-label": "Zoom out" } });
  const value = zoom.createEl("output", { text: `${state.cellPx} px` });
  const plus = zoom.createEl("button", { text: "+", attr: { type: "button", "aria-label": "Zoom in" } });
  // At a limit the button is off from the start, not only after the first press.
  const syncZoomButtons = (): void => {
    value.textContent = `${state.cellPx} px`;
    minus.disabled = state.cellPx <= steps[0];
    plus.disabled = state.cellPx >= steps[steps.length - 1];
  };
  const step = (delta: number): void => {
    const next = steps[(steps as readonly number[]).indexOf(state.cellPx) + delta];
    if (!next) return;
    setZoom(next);
    persistSangerMsaSessionPatch(state, { cellPx: next });
    syncZoomButtons();
  };
  syncZoomButtons();
  minus.onclick = () => step(-1);
  plus.onclick = () => step(1);
  // Ctrl or Cmd with the wheel zooms, as in a browser; one step per notch, not per event.
  let wheelAt = 0;
  const onZoomWheel = (event: WheelEvent): void => {
    if (!(event.ctrlKey || event.metaKey) || event.deltaY === 0) return;
    event.preventDefault();
    const now = Date.now();
    if (now - wheelAt < 120) return;
    wheelAt = now;
    step(event.deltaY < 0 ? 1 : -1);
  };
  body.addEventListener("wheel", onZoomWheel, { passive: false });
  cleanups.push(() => body.removeEventListener("wheel", onZoomWheel));
  const layoutSaveStatus = actionGroup.createSpan({
    cls: "molbio-smsa-layout-save-status molbio-smsa-header-mm-chip",
    attr: {
      role: "status",
      "aria-live": "polite",
      "aria-label": "Manual read layout save status",
    },
  });
  layoutSaveStatus.hidden = true;
  const retryManualOffsetSave = () => {
    if (layoutSaveStatus.dataset.saveState !== "error") return;
    state.persistManualOffsets?.(true);
  };
  layoutSaveStatus.addEventListener("click", retryManualOffsetSave);
  layoutSaveStatus.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    retryManualOffsetSave();
  });

  const goForm = toolGroup.createEl("form", { cls: "molbio-smsa-goto" });
  const goInput = goForm.createEl("input", { attr: { type: "number", step: "1", min: "1", max: String(doc.template.sequence.length),
    required: "", placeholder: "Go to bp", "aria-label": "Go to bp" } });
  goForm.createEl("button", { text: "Go", attr: { type: "submit" } });
  goForm.onsubmit = event => {
    event.preventDefault();
    if (goInput.checkValidity()) requestSangerPosition(state.rootEl, goInput.valueAsNumber);
  };
  // Annotated template features, so a position need not be looked up first.
  const jumpFeatures = doc.template.features.filter((feature) => feature.name && feature.start >= 1 && feature.start <= doc.template.sequence.length);
  if (jumpFeatures.length > 0) {
    const jump = goForm.createEl("select", { cls: "molbio-smsa-jump-feature", attr: { "aria-label": "Jump to feature" } });
    jump.createEl("option", { text: "Jump to feature…", attr: { value: "" } });
    jumpFeatures.forEach((feature, index) => {
      jump.createEl("option", { text: `${feature.name} (${feature.start.toLocaleString()}–${feature.end.toLocaleString()})`, attr: { value: String(index) } });
    });
    jump.addEventListener("change", () => {
      const feature = jumpFeatures[Number(jump.value)];
      jump.value = "";
      if (feature) requestSangerPosition(state.rootEl, feature.start);
    });
  }
  if (!doc.options.consensusOnly) titleWrap.createSpan({ cls: "molbio-smsa-uncovered" });

  // ── Mismatch summary chip ─────────────────────────────────────────────────
  const shownMismatches = state.allMismatches.length;
  const totalMismatches = state.allMismatchTotal;
  titleWrap.insertBefore(titleWrap.createSpan({
    cls:  headerDifferenceChipClass(doc, totalMismatches),
    text: formatDocumentReviewVariantSummary(doc, state.allMismatches, totalMismatches),
    attr: {
      "data-summary-role": "mismatches",
      role: "status",
      "aria-live": "polite",
      "aria-atomic": "true",
      "data-passive-hint": "Differences across aligned reads and alignment columns",
    },
  }), metricsWrap);

  // ── Mismatch navigator ────────────────────────────────────────────
  const nav = reviewGroup.createDiv({ cls: "molbio-smsa-mm-nav" });

  const prevBtn = nav.createEl("button", {
    cls:  "molbio-smsa-mm-btn molbio-smsa-mm-prev",
    attr: { type: "button", "aria-label": "Previous sequence difference", "aria-keyshortcuts": "P Shift+N" },
  });
  setPassiveSangerHint(prevBtn, "Previous sequence difference (also: p key)");
  prevBtn.createSpan({ cls: "molbio-smsa-mm-arrow", text: "◀" });

  const countEl = nav.createSpan({
    cls:  "molbio-smsa-mm-nav-count",
    text: "0 / 0",
    attr: { role: "status", "aria-live": "polite", "aria-atomic": "true" },
  });
  void countEl;

  const nextBtn = nav.createEl("button", {
    cls:  "molbio-smsa-mm-btn molbio-smsa-mm-next",
    attr: { type: "button", "aria-label": "Next sequence difference", "aria-keyshortcuts": "N" },
  });
  setPassiveSangerHint(nextBtn, "Next sequence difference (also: n key)");
  nextBtn.createSpan({ cls: "molbio-smsa-mm-arrow", text: "▶" });

  prevBtn.disabled = shownMismatches === 0;
  nextBtn.disabled = shownMismatches === 0;

  function jumpToMismatch(idx: number, opts: { scroll?: boolean } = {}): void {
    const mm = state.allMismatches[idx];
    if (!mm) return;
    state.mismatchIdx = idx;
    state.selectedTemplatePos = mm.pos;
    persistSangerMsaSessionPatch(state, { mismatch: { readId: mm.readId, pos: mm.pos } });
    // Use slot's parent (.molbio-smsa-root) for querySelector lookup
    const rootEl = slot.closest(".molbio-smsa-root") as HTMLElement ?? slot;

    const read = findVisibleReadById(doc, mm.readId);
    let rebuiltForTrace = false;
    if (
      read?.trace &&
      state.readDensity === DEFAULT_SANGER_MSA_READ_DENSITY &&
      !read.viewState.showTrace
    ) {
      read.viewState.showTrace = true;
      const rebuildFn = body.__rebuildReadTracks;
      if (rebuildFn) {
        rebuildFn();
        rebuiltForTrace = true;
      }
    }

    selectSangerRead(mm.readId, doc, state, { scrollRow: true });
    updateMismatchNavDisplay(rootEl, state);

    // Scroll body so the mismatch position is roughly centered. A click on a
    // difference that is already on screen leaves the view where it is.
    if (opts.scroll !== false) {
      const targetX = templatePosToX(mm.pos, state.cellPx);
      body.scrollLeft = centeredScrollLeft(body, targetX);
      flushVirtualLanes(state);
    }

    const syncAndPulse = () => {
      syncCurrentMismatchAffordances(rootEl, state);
      for (const el of currentMismatchElements(rootEl, state)) {
        el.classList.remove("is-mismatch-pulse");
        // Force reflow
        void el.offsetWidth;
        el.classList.add("is-mismatch-pulse");
        const onEnd = () => el.classList.remove("is-mismatch-pulse");
        el.addEventListener("animationend", onEnd, { once: true });
      }
      const assemblyHighlighter = body.__assemblyHighlightMismatch;
      assemblyHighlighter?.(mm.pos);
    };

    if (rebuiltForTrace && typeof requestAnimationFrame === "function") {
      requestAnimationFrame(syncAndPulse);
    } else {
      syncAndPulse();
    }
  }

  body.__jumpToMismatch = jumpToMismatch;

  prevBtn.addEventListener("click", () => {
    if (state.mismatchIdx > 0) jumpToMismatch(state.mismatchIdx - 1);
    else if (state.allMismatches.length > 0) jumpToMismatch(state.allMismatches.length - 1);
  });

  nextBtn.addEventListener("click", () => {
    if (state.mismatchIdx < state.allMismatches.length - 1) {
      jumpToMismatch(state.mismatchIdx + 1);
    } else if (state.allMismatches.length > 0) {
      jumpToMismatch(0); // wrap around
    }
  });

  // The view opens with no current difference ("– / N") unless one was
  // restored, so the first Next goes to difference 1.
  updateMismatchNavDisplay(reviewGroup, state);

  // Collaborative review, backed by MolBio's existing local
  // provenance comments. This stays disabled for unsaved preview surfaces.
  renderSangerCommentControl(reviewGroup, app, msaSourcePath, cleanups);

  // ── Centralized track settings menu ────────────────────────────
  const settingsTitleId = `molbio-smsa-settings-title-${++sangerMsaSettingsPanelId}`;
  const settingsPanelId = `molbio-smsa-settings-panel-${sangerMsaSettingsPanelId}`;
  const settingsWrapper = toolGroup.createDiv({ cls: "molbio-smsa-settings-wrapper" });
  const settingsBtn = settingsWrapper.createEl("button", {
    cls: "molbio-smsa-header-btn molbio-smsa-settings-btn",
    attr: {
      type: "button",
      "aria-haspopup": "dialog",
      "aria-expanded": "false",
      "aria-controls": settingsPanelId,
      "aria-label": "Track settings",
    },
  });
  setPassiveSangerHint(settingsBtn, "Track settings");
  const settingsIcon = settingsBtn.createSpan({
    cls: "molbio-smsa-header-btn-icon",
    attr: { "aria-hidden": "true" },
  });
  setIcon(settingsIcon, "sliders-horizontal");
  settingsBtn.createSpan({ cls: "molbio-smsa-header-btn-label", text: "Tracks" });

  const settingsPanel = settingsWrapper.createDiv({
    cls: "molbio-smsa-settings-panel",
    attr: {
      id: settingsPanelId,
      role: "dialog",
      "aria-labelledby": settingsTitleId,
      hidden: "",
    },
  });
  const settingsHeader = settingsPanel.createDiv({ cls: "molbio-smsa-settings-header" });
  const settingsTitle = settingsHeader.createSpan({ cls: "molbio-smsa-settings-title", text: "Tracks" });
  settingsTitle.id = settingsTitleId;

  function addSettingsState(row: HTMLElement, value: string): HTMLElement {
    return row.createSpan({ cls: "molbio-smsa-settings-state", text: value });
  }

  function setSettingsState(row: HTMLElement, active: boolean, activeText = "On", inactiveText = "Off"): void {
    row.toggleClass("is-active", active);
    const stateEl = row.querySelector<HTMLElement>(".molbio-smsa-settings-state");
    if (stateEl) stateEl.textContent = active ? activeText : inactiveText;
  }

  function closeSettingsPanel(restoreFocus = false): void {
    settingsPopover.close();
    settingsPanel.setAttribute("hidden", "");
    settingsBtn.classList.remove("is-active");
    settingsBtn.setAttribute("aria-expanded", "false");
    if (restoreFocus) settingsBtn.focus({ preventScroll: true });
  }

  function toggleSettingsPanel(): void {
    const isOpen = !settingsPanel.hasAttribute("hidden");
    if (isOpen) {
      closeSettingsPanel();
    } else {
      settingsPanel.removeAttribute("hidden");
      settingsPopover.open();
      settingsBtn.classList.add("is-active");
      settingsBtn.setAttribute("aria-expanded", "true");
      settingsPanel.ownerDocument.defaultView?.requestAnimationFrame(() => {
        if (!settingsPanel.hidden) focusableElementsWithin(settingsPanel)[0]?.focus({ preventScroll: true });
      });
    }
  }

  settingsBtn.addEventListener("click", toggleSettingsPanel);

  const settingsPopover = mountSangerPopover(settingsBtn, settingsPanel, 222, closeSettingsPanel, cleanups);
  settingsPanel.addEventListener("keydown", (event) => trapDialogTabKey(event, settingsPanel));

  if (state.reloadSources) {
    const reloadBtn = settingsPanel.createEl("button", {
      cls: "molbio-smsa-header-btn molbio-smsa-settings-row molbio-smsa-reload-sources",
      attr: { type: "button", "aria-label": "Reload sources and saved read layout" },
    });
    reloadBtn.createSpan({
      cls: "molbio-smsa-header-btn-label",
      text: "Reload sources",
    });
    reloadBtn.addEventListener("click", () => {
      if (reloadBtn.disabled) return;
      const loading = state.reloadSources!(reloadBtn);
      reloadBtn.disabled = true;
      reloadBtn.setAttribute("aria-busy", "true");
      void loading.then(() => closeSettingsPanel()).catch((error) => {
        notify.error("Reload alignment", error);
      }).finally(() => {
        reloadBtn.disabled = false;
        reloadBtn.removeAttribute("aria-busy");
      });
    });
  }

  // Hiding a read is a review-state action, not deletion. Keep the inverse
  // action in the same Tracks menu so users never have to reload the note to
  // recover an accidentally hidden trace.
  const restoreHiddenBtn = settingsPanel.createEl("button", {
    cls: "molbio-smsa-header-btn molbio-smsa-settings-row",
    attr: {
      type: "button",
      "data-action": "restore-hidden-reads",
      "aria-label": "No hidden reads to restore",
    },
  });
  state.restoreHiddenBtn = restoreHiddenBtn;
  addHeaderButtonLabel(restoreHiddenBtn, { glyph: "↩", text: "Hidden reads" });
  addSettingsState(restoreHiddenBtn, "None");
  restoreHiddenBtn.addEventListener("click", () => {
    let restored = 0;
    for (const read of doc.reads) {
      if (!read.viewState.hidden) continue;
      read.viewState.hidden = false;
      invalidateEnrichedMismatchCache(read);
      restored++;
    }
    if (restored === 0) return;
    const rebuildFn = body.__rebuildReadTracks;
    rebuildFn?.();
  });

  // ── Global trace toggle ───────────────────────────────────────────
  const traceToggleBtn = settingsPanel.createEl("button", {
    cls:  `molbio-smsa-header-btn molbio-smsa-settings-row${state.globalTracesOn ? " is-active" : ""}`,
    attr: {
      type: "button",
      "aria-label": state.globalTracesOn ? "Hide all traces" : "Show all traces",
      "aria-pressed": String(state.globalTracesOn),
    },
  });
  setPassiveSangerHint(traceToggleBtn, "Toggle all chromatogram traces");
  addHeaderButtonLabel(traceToggleBtn, { glyph: "〰", text: "Traces" });
  addSettingsState(traceToggleBtn, state.globalTracesOn ? "On" : "Off");

  traceToggleBtn.addEventListener("click", () => {
    state.globalTracesOn = !state.globalTracesOn;
    syncGlobalTraceVisibility(doc, state.globalTracesOn);
    persistSangerMsaSessionPatch(state, { globalTracesOn: state.globalTracesOn });
    const rootEl = slot.closest<HTMLElement>(".molbio-smsa-root");
    if (rootEl) rootEl.dataset.tracesVisible = String(state.globalTracesOn);
    setSettingsState(traceToggleBtn, state.globalTracesOn);
    traceToggleBtn.setAttribute(
      "aria-label",
      state.globalTracesOn ? "Hide all traces" : "Show all traces"
    );
    traceToggleBtn.setAttribute("aria-pressed", String(state.globalTracesOn));

    // Trace-off should never retain the ~200 px metadata-driven trace row.
    // Temporarily apply the existing compact density hook, preserving an
    // explicitly chosen compact/dense preference and restoring Trace only
    // when this toggle was the thing that compacted it.
    if (!state.globalTracesOn && state.readDensity === "trace") {
      state.traceOffAutoCompacted = true;
      applyReadDensity("compact", false, true);
    } else if (state.globalTracesOn && state.traceOffAutoCompacted) {
      state.traceOffAutoCompacted = false;
      applyReadDensity("trace", false, true);
    }

    // Rebuild body to reflect trace visibility changes
    const rebuildFn = body.__rebuildReadTracks;
    if (rebuildFn) rebuildFn();
  });

  // Keep the capitalization/quality display next to Trace so users can tune the lowercase,
  // backdrop, and quality-bar threshold without editing YAML.
  const peakLabel = settingsPanel.createEl("label", { text: "Peak height" });
  const gain = peakLabel.createEl("select", { attr: { "aria-label": "Peak height" } });
  for (const scale of [0.5, 1, 2, 4, 8]) gain.createEl("option", { text: `${scale}×`, attr: { value: String(scale) } });
  gain.value = String(state.yGain);
  gain.onchange = () => {
    state.yGain = Number(gain.value);
    body.__rebuildReadTracks?.();
  };
  const qualityControl = settingsPanel.createEl("label", {
    cls: "molbio-smsa-settings-quality-control",
  });
  const qualityLabel = qualityControl.createSpan({ cls: "molbio-smsa-settings-quality-label" });
  qualityLabel.createSpan({ cls: "molbio-smsa-header-btn-icon", text: "Q", attr: { "aria-hidden": "true" } });
  qualityLabel.createSpan({ text: "Low-Q base dimming (Q)" });
  const qualityInput = qualityControl.createEl("input", {
    cls: "molbio-smsa-settings-quality-input",
    attr: {
      type: "range",
      name: "sanger-msa-quality-threshold",
      min: "0",
      max: "40",
      step: "1",
      value: String(doc.options.qualityThreshold),
      "aria-label": "Quality threshold for lowercase bases and quality overlays",
      "aria-valuetext": `Q${doc.options.qualityThreshold}`,
    },
  });
  const qualityValue = qualityControl.createEl("output", {
    cls: "molbio-smsa-settings-quality-value",
    text: `Q${doc.options.qualityThreshold}`,
  });
  qualityInput.id = `${settingsTitleId}-quality-threshold`;
  qualityValue.htmlFor = qualityInput.id;
  qualityInput.addEventListener("input", () => {
    const next = Math.max(0, Math.min(40, Math.round(Number(qualityInput.value) || 0)));
    qualityValue.textContent = `Q${next}`;
    qualityInput.setAttribute("aria-valuetext", `Q${next}`);
  });
  qualityInput.addEventListener("change", () => {
    doc.options.qualityThreshold = Math.max(0, Math.min(40, Math.round(Number(qualityInput.value) || 0)));
    persistSangerMsaSessionPatch(state, { qualityThreshold: doc.options.qualityThreshold });
    const rebuildFn = body.__rebuildReadTracks;
    rebuildFn?.();
  });

  if (state.surface !== "trace-review") {
    const trimLabel = settingsPanel.createEl("label", { text: "Auto-trim cutoff (Q)" });
    const cutoff = trimLabel.createEl("input", { attr: { type: "number", min: "0", max: "40", step: "1", required: "", value: String(state.trimQ) } });
    const bulk = settingsPanel.createEl("button", { cls: "molbio-smsa-settings-row", attr: { type: "button" } });
    const syncCutoff = (): void => {
      bulk.disabled = !cutoff.checkValidity();
      if (!bulk.disabled) state.trimQ = Number(cutoff.value);
      bulk.textContent = `Auto-trim all reads (Q≥${state.trimQ})`;
    };
    syncCutoff();
    cutoff.oninput = syncCutoff;
    bulk.onclick = async () => {
      const q = state.trimQ;
      cutoff.disabled = bulk.disabled = true;
      const updates: Array<{ read: SangerRead; prior: SangerRead["alignment"]; next: SangerRead }> = [];
      let skipped = 0;
      const original = doc.reads.map(read => ({ read, prior: read.alignment }));
      try {
        for (const { read, prior } of original) {
          if (renderSignal?.aborted) return;
          const raw = read.trimSource ?? read;
          if (!raw.quality.some(score => score >= q)) { skipped++; continue; }
          const offsets = autoTrimOffsets(raw.quality, q);
          if (offsets.offset5p + offsets.offset3p >= raw.sequence.length) { skipped++; continue; }
          if (offsets.offset5p === (read.viewState.trim?.offset5p ?? 0) && offsets.offset3p === (read.viewState.trim?.offset3p ?? 0)) continue;
          const next = offsets.offset5p || offsets.offset3p
            ? await applyReadTrimAsync(read, { ...offsets, phredMin: q }, doc.template, { signal: renderSignal, autoOrient: doc.options?.autoOrient })
            : await resetReadTrimAsync(read, doc.template, { signal: renderSignal, autoOrient: doc.options?.autoOrient });
          updates.push({ read, prior, next });
        }
        if (renderSignal?.aborted || !bulk.isConnected) return;
        if (original.some(({ read, prior }) => read.alignment !== prior)) {
          notify.warn("A read changed during trimming. Try again."); return;
        }
        for (const { read, next } of updates) {
          Object.assign(read, next, { viewState: { ...read.viewState, trim: next.viewState.trim } });
          invalidateEnrichedMismatchCache(read);
        }
        if (updates.length) {
          state.persistManualOffsets?.(true, undefined, true);
          body.__rebuildReadTracks?.();
        }
        notify.ok(`Trimmed ${updates.length} ${updates.length === 1 ? "read" : "reads"}.${skipped ? ` ${skipped} skipped without usable quality scores.` : ""}`);
      } catch (error) { if (!renderSignal?.aborted) notify.error("Trim reads", error); }
      finally { cutoff.disabled = bulk.disabled = false; }
    };
  }
  if (!doc.options.consensusOnly) {
    const addOverlay = (label: string, load: () => Promise<SangerTemplate["features"]>): void => {
      const btn = settingsPanel.createEl("button", { cls: "molbio-smsa-settings-row", text: label, attr: { type: "button", "aria-pressed": "false" } });
      const status = addSettingsState(btn, "Off");
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          if (state.overlayFeatures.has(label)) state.overlayFeatures.delete(label);
          else {
            const features = await load();
            if (renderSignal?.aborted || !btn.isConnected) return;
            state.overlayFeatures.set(label, features);
          }
          const features = state.overlayFeatures.get(label);
          status.textContent = features ? String(features.length) : "Off";
          btn.setAttribute("aria-pressed", String(!!features));
          rebuildTemplateFeatureLanes(body, doc.template, state, cleanups);
        } catch (error) { notify.error(label, error); }
        finally { btn.disabled = false; }
      };
    };
    addOverlay("Restriction sites", async () => {
      const { findRestrictionSites, COMMON_ENZYMES, restrictionRecognitionSpan } = await import("../../plasmid/restrict");
      return findRestrictionSites(doc.template.sequence, COMMON_ENZYMES, doc.template.topology).map(site => {
        const span = restrictionRecognitionSpan(site, doc.template.sequence.length);
        return { name: site.enzyme.name, start: span.recognitionStart, end: span.recognitionEnd, strand: site.strand, kind: "restriction" };
      });
    });
    if (app) addOverlay("Library primers", async () => {
      const { findActivePrimerLibraryFile, findPrimerLibraryFile } = await import("../../primer-library-file");
      const { parsePrimerLibrary } = await import("../../plasmid/primer-library");
      const { scanRecordPrimerSites } = await import("../../plasmid/primer-binding-scan");
      const files = new Set([findActivePrimerLibraryFile(app), findPrimerLibraryFile(app)]);
      const libraries = await Promise.all([...files].map(async file => file ? parsePrimerLibrary(await app.vault.cachedRead(file)).primers : []));
      return scanRecordPrimerSites(doc.template.sequence, doc.template.topology, libraries.flat()).map(site => ({
        name: site.primerName, start: site.start, end: site.end, strand: site.strand, kind: "primer_bind",
      }));
    });
  }

  const templateFeatureLayers = partitionSangerTemplateFeatures(doc.template.features);
  const annotationsAvailable = templateFeatureLayers.annotations.length > 0;
  const primersAvailable = templateFeatureLayers.primers.length > 0;
  const syncVisibilityRoot = (): void => {
    const root = slot.closest<HTMLElement>(".molbio-smsa-root");
    if (root) applySangerMsaTrackVisibility(root, state);
  };

  function setFeatureLaneVisible(visible: boolean): void {
    state.showFeatures = visible;
    doc.options.showFeatures = visible;
    persistSangerMsaSessionPatch(state, { showFeatures: visible });
    syncVisibilityRoot();
    rebuildTemplateFeatureLanes(body, doc.template, state, cleanups);
  }

  const featuresToggleBtn = settingsPanel.createEl("button", {
    cls: `molbio-smsa-header-btn molbio-smsa-settings-row${state.showFeatures && annotationsAvailable ? " is-active" : ""}`,
    attr: {
      type: "button",
      "aria-label": state.showFeatures ? "Hide annotation feature track" : "Show annotation feature track",
      "aria-pressed": String(state.showFeatures && annotationsAvailable),
    },
  });
  setPassiveSangerHint(
    featuresToggleBtn,
    annotationsAvailable
      ? "Toggle template annotation feature track"
      : "No template feature annotations available",
  );
  addHeaderButtonLabel(featuresToggleBtn, { glyph: "▰", text: "Annotations" });
  addSettingsState(featuresToggleBtn, templateFeatureLayers.annotations.length === 0 ? "None" : state.showFeatures ? "On" : "Off");
  if (!annotationsAvailable) {
    featuresToggleBtn.setAttribute("disabled", "true");
  }
  featuresToggleBtn.addEventListener("click", () => {
    if (!annotationsAvailable) return;
    setFeatureLaneVisible(!state.showFeatures);
    setSettingsState(featuresToggleBtn, state.showFeatures);
    featuresToggleBtn.setAttribute(
      "aria-label",
      state.showFeatures ? "Hide annotation feature track" : "Show annotation feature track",
    );
    featuresToggleBtn.setAttribute("aria-pressed", String(state.showFeatures));
  });

  const primersToggleBtn = settingsPanel.createEl("button", {
    cls: `molbio-smsa-header-btn molbio-smsa-settings-row${state.showPrimers && primersAvailable ? " is-active" : ""}`,
    attr: {
      type: "button",
      "aria-label": state.showPrimers ? "Hide primer binding annotations" : "Show primer binding annotations",
      "aria-pressed": String(state.showPrimers && primersAvailable),
    },
  });
  setPassiveSangerHint(
    primersToggleBtn,
    primersAvailable
      ? `Toggle ${templateFeatureLayers.primers.length} primer binding annotation${templateFeatureLayers.primers.length === 1 ? "" : "s"}`
      : "No primer binding annotations available on this template",
  );
  addHeaderButtonLabel(primersToggleBtn, { glyph: "⇥", text: "Primers" });
  addSettingsState(
    primersToggleBtn,
    templateFeatureLayers.primers.length === 0 ? "None" : state.showPrimers ? "On" : "Off",
  );
  if (!primersAvailable) primersToggleBtn.disabled = true;
  primersToggleBtn.addEventListener("click", () => {
    if (!primersAvailable) return;
    state.showPrimers = !state.showPrimers;
    persistSangerMsaSessionPatch(state, { showPrimers: state.showPrimers });
    syncVisibilityRoot();
    rebuildTemplateFeatureLanes(body, doc.template, state, cleanups);
    setSettingsState(primersToggleBtn, state.showPrimers);
    primersToggleBtn.setAttribute(
      "aria-label",
      state.showPrimers ? "Hide primer binding annotations" : "Show primer binding annotations",
    );
    primersToggleBtn.setAttribute("aria-pressed", String(state.showPrimers));
  });

  const dnaToggleBtn = settingsPanel.createEl("button", {
    cls: `molbio-smsa-header-btn molbio-smsa-settings-row${state.showDnaRows ? " is-active" : ""}`,
    attr: {
      type: "button",
      "aria-label": state.showDnaRows ? "Hide DNA rows" : "Show DNA rows",
      "aria-pressed": String(state.showDnaRows),
    },
  });
  setPassiveSangerHint(dnaToggleBtn, "Toggle nucleotide letters for template, consensus, and reads");
  addHeaderButtonLabel(dnaToggleBtn, { glyph: "AT", text: "DNA" });
  addSettingsState(dnaToggleBtn, state.showDnaRows ? "On" : "Off");
  dnaToggleBtn.addEventListener("click", () => {
    state.showDnaRows = !state.showDnaRows;
    persistSangerMsaSessionPatch(state, { showDnaRows: state.showDnaRows });
    syncVisibilityRoot();
    setSettingsState(dnaToggleBtn, state.showDnaRows);
    dnaToggleBtn.setAttribute("aria-label", state.showDnaRows ? "Hide DNA rows" : "Show DNA rows");
    dnaToggleBtn.setAttribute("aria-pressed", String(state.showDnaRows));
  });

  const sequenceAxisToggleBtn = settingsPanel.createEl("button", {
    cls: `molbio-smsa-header-btn molbio-smsa-settings-row${state.showSequenceAxis ? " is-active" : ""}`,
    attr: {
      type: "button",
      "aria-label": state.showSequenceAxis ? "Hide sequence coordinate axis" : "Show sequence coordinate axis",
      "aria-pressed": String(state.showSequenceAxis),
    },
  });
  setPassiveSangerHint(sequenceAxisToggleBtn, "Toggle template and trace coordinate labels");
  addHeaderButtonLabel(sequenceAxisToggleBtn, { glyph: "↔", text: "Sequence axis" });
  addSettingsState(sequenceAxisToggleBtn, state.showSequenceAxis ? "On" : "Off");
  sequenceAxisToggleBtn.addEventListener("click", () => {
    state.showSequenceAxis = !state.showSequenceAxis;
    persistSangerMsaSessionPatch(state, { showSequenceAxis: state.showSequenceAxis });
    syncVisibilityRoot();
    setSettingsState(sequenceAxisToggleBtn, state.showSequenceAxis);
    sequenceAxisToggleBtn.setAttribute(
      "aria-label",
      state.showSequenceAxis ? "Hide sequence coordinate axis" : "Show sequence coordinate axis",
    );
    sequenceAxisToggleBtn.setAttribute("aria-pressed", String(state.showSequenceAxis));
  });

  const alignmentAxisToggleBtn = settingsPanel.createEl("button", {
    cls: `molbio-smsa-header-btn molbio-smsa-settings-row${state.showAlignmentAxis ? " is-active" : ""}`,
    attr: {
      type: "button",
      "aria-label": state.showAlignmentAxis ? "Hide vertical alignment axis guides" : "Show vertical alignment axis guides",
      "aria-pressed": String(state.showAlignmentAxis),
    },
  });
  setPassiveSangerHint(alignmentAxisToggleBtn, "Toggle shared 10 bp vertical alignment guides across sequence lanes");
  addHeaderButtonLabel(alignmentAxisToggleBtn, { glyph: "╎", text: "Alignment axis" });
  addSettingsState(alignmentAxisToggleBtn, state.showAlignmentAxis ? "On" : "Off");
  alignmentAxisToggleBtn.addEventListener("click", () => {
    state.showAlignmentAxis = !state.showAlignmentAxis;
    persistSangerMsaSessionPatch(state, { showAlignmentAxis: state.showAlignmentAxis });
    syncVisibilityRoot();
    setSettingsState(alignmentAxisToggleBtn, state.showAlignmentAxis);
    alignmentAxisToggleBtn.setAttribute(
      "aria-label",
      state.showAlignmentAxis ? "Hide vertical alignment axis guides" : "Show vertical alignment axis guides",
    );
    alignmentAxisToggleBtn.setAttribute("aria-pressed", String(state.showAlignmentAxis));
  });

  // ── Realign button (resets manualOffset, reruns aligner) ──────────────────
  const realignBtn = actionGroup.createEl("button", {
    cls:  "molbio-smsa-header-btn molbio-smsa-realign-btn",
    attr: {
      type: "button",
      // Keep the explanation available through aria and passive metadata
      // without native hover popups on the dense review toolbar.
      "aria-label": "Realign all reads — clears any manual drag offsets",
    },
  });
  setPassiveSangerHint(realignBtn, "Realign all reads — clears any manual drag offsets");
  const realignLabel = addHeaderButtonLabel(realignBtn, { glyph: "⟲", text: "Realign" });

  realignBtn.addEventListener("click", () => {
    const hasTrimmedReads = doc.reads.some(r => r.viewState.trim !== null);

    function doRealign(resetTrims: boolean): void {
      // Keep the displayed/exported document intact until all async work ends.
      const priorAlignments = doc.reads.map((read) => read.alignment);
      const pendingDoc = { ...doc, reads: doc.reads.map((read) => ({
        ...(resetTrims && read.viewState.trim !== null
          ? resetReadTrim(read, { ...doc.template, sequence: "" }, doc.options?.autoOrient) : read),
        manualOffset: null,
      })) };
      realignBtn.disabled = true;
      realignBtn.setAttribute("aria-busy", "true");
      realignLabel.setText("Realigning…");

      setTimeout(() => {
        void (async () => {
          try {
            const aligned = await alignAllReadsAsync(pendingDoc, {
              worker: app ? resolveSangerAlignmentWorker(app) : undefined,
              signal: renderSignal,
            });
            if (renderSignal?.aborted) return;
            if (doc.reads.length !== priorAlignments.length || doc.reads.some((read, i) => read.alignment !== priorAlignments[i])) return;
            doc.reads.forEach((read, i) => {
              const updated = aligned.reads[i];
              Object.assign(read, updated, { viewState: { ...read.viewState, trim: updated.viewState.trim } });
              invalidateEnrichedMismatchCache(read);
            });
            state.persistManualOffsets?.(true);

            const rebuildFn = body.__rebuildReadTracks;
            if (rebuildFn) rebuildFn();

            const rootEl = slot.closest(".molbio-smsa-root") as HTMLElement ?? slot;
            updateMismatchNavDisplay(rootEl, state);
          } catch (err) {
            if (renderSignal?.aborted || isAlignmentAbort(err)) return;
            notify.error("Failed to realign Sanger reads.", err);
          } finally {
            if (!renderSignal?.aborted) {
              realignBtn.disabled = false;
              realignBtn.removeAttribute("aria-busy");
              realignLabel.setText("Realign");
              realignBtn.focus({ preventScroll: true });
            }
          }
        })();
      }, 0);
    }

    const hasManualOffsets = doc.reads.some(read => read.manualOffset != null);
    if (hasManualOffsets || hasTrimmedReads) {
      // Show a compact confirm dialog: offer to keep or reset per-read trims
      showRealignConfirmDialog(realignBtn, doRealign, hasTrimmedReads, cleanups);
    } else {
      doRealign(false);
    }
  });

  // ── Translation visibility + frame selector ─────────────────────────
  const translationToggleBtn = settingsPanel.createEl("button", {
    cls: `molbio-smsa-header-btn molbio-smsa-settings-row${state.translationFrame !== "off" ? " is-active" : ""}`,
    attr: {
      type:           "button",
      "aria-label": state.translationFrame === "off" ? "Show translation strip" : "Hide translation strip",
      "aria-pressed": String(state.translationFrame !== "off"),
    },
  });
  addHeaderButtonLabel(translationToggleBtn, { glyph: "AA", text: "Translation" });
  addSettingsState(
    translationToggleBtn,
    state.translationFrame === "off" ? "Off" : (typeof state.translationFrame === "number" && state.translationFrame > 0 ? "+" : "") + String(state.translationFrame),
  );

  // ── Frame selector chips (translation frame) ─────────────────────────────
  let lastFrame: Exclude<TranslationFrame, "off"> = state.translationFrame === "off" ? 1 : state.translationFrame;
  const frameSelector = settingsPanel.createDiv({
    cls:  "molbio-smsa-frame-selector",
    attr: { role: "group", "aria-label": "Translation reading frame" },
  });

  const frameOptions: Array<{ label: string; value: TranslationFrame }> = [
    { label: "+1", value: 1  },
    { label: "+2", value: 2  },
    { label: "+3", value: 3  },
    { label: "−1", value: -1 },
    { label: "−2", value: -2 },
    { label: "−3", value: -3 },
    { label: "all", value: "all" },
    { label: "off", value: "off" },
  ];

  const syncTranslationControls = (): void => {
    frameSelector.querySelectorAll<HTMLButtonElement>(".molbio-smsa-frame-chip").forEach((chip) => {
      const isActive = chip.dataset.frame === String(state.translationFrame);
      chip.classList.toggle("is-active", isActive);
      chip.setAttribute("aria-pressed", String(isActive));
    });
    translationToggleBtn.toggleClass("is-active", state.translationFrame !== "off");
    translationToggleBtn.setAttribute("aria-pressed", String(state.translationFrame !== "off"));
    translationToggleBtn.setAttribute(
      "aria-label",
      state.translationFrame === "off" ? "Show translation strip" : "Hide translation strip",
    );
    setSettingsState(
      translationToggleBtn,
      state.translationFrame !== "off",
      state.translationFrame === "all" ? "All" : (typeof state.translationFrame === "number" && state.translationFrame > 0 ? "+" : "") + String(state.translationFrame),
      "Off",
    );
  };

  for (const opt of frameOptions) {
    const chip = frameSelector.createEl("button", {
      cls:  `molbio-smsa-frame-chip${state.translationFrame === opt.value ? " is-active" : ""}`,
      text: opt.label,
      attr: {
        type: "button",
        "data-frame": String(opt.value),
        "aria-label": frameButtonLabel(opt.value),
        "aria-pressed": String(state.translationFrame === opt.value),
      },
    });

    chip.addEventListener("click", () => {
      if (opt.value !== "off") lastFrame = opt.value;
      state.translationFrame = opt.value;
      state.selectedSourceCodon = null;
      persistSangerMsaSessionPatch(state, { translationFrame: state.translationFrame });
      syncTranslationControls();
      // Rebuild translation strip
      const rebuildTransFn = body.__rebuildTranslation;
      if (rebuildTransFn) rebuildTransFn();
    });
  }

  translationToggleBtn.addEventListener("click", () => {
    state.translationFrame = state.translationFrame === "off" ? lastFrame : "off";
    state.selectedSourceCodon = null;
    persistSangerMsaSessionPatch(state, { translationFrame: state.translationFrame });
    syncTranslationControls();
    const rebuildTransFn = body.__rebuildTranslation;
    if (rebuildTransFn) rebuildTransFn();
  });

  // ── "+ Translation lane" button ────────────────────────
  // Mouse activation without a selection enters click-to-pick mode; keyboard
  // activation opens the editable range modal directly. In pick mode a hint
  // banner appears, the cursor changes to crosshair,
  // and the next click-drag on any source row (template, consensus,
  // or read) opens the AddTranslationLaneModal pre-filled with the dragged
  // range. Click without drag is a no-op (min 10px drag distance required).
  const addLaneBtn = actionGroup.createEl("button", {
    cls:  "molbio-smsa-header-btn molbio-smsa-add-lane-button",
    attr: {
      type:           "button",
      "aria-label":   "Add custom translation lane",
      "aria-pressed": "false",
    },
  });
  setPassiveSangerHint(addLaneBtn, "Use the selection, enter a range, or click and drag to pick");
  addHeaderButtonLabel(addLaneBtn, { glyph: "+", text: "Translation lane" });

  const viewerRoot = body.closest<HTMLElement>(".molbio-smsa-root");
  type LaneRange = { target: AddLaneDragTarget; startBp: number; endBp: number };
  let keyboardRange: LaneRange | null = null;
  let rangeAnchor: number | null = null;
  let caretOutsideCells = false;
  const selectedLaneRange = (): LaneRange | null => {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    if (!body.contains(range.commonAncestorContainer)) return null;
    const startEl = range.startContainer.nodeType === Node.ELEMENT_NODE
      ? range.startContainer as HTMLElement : range.startContainer.parentElement;
    const endEl = range.endContainer.nodeType === Node.ELEMENT_NODE
      ? range.endContainer as HTMLElement : range.endContainer.parentElement;
    const target = resolveAddLaneDragTarget(startEl, doc.reads);
    if (!target || !target.trackEl.contains(endEl)) return null;
    const cells = Array.from(target.seqAreaEl.querySelectorAll<HTMLElement>(".molbio-smsa-cell[data-pos]"))
      .filter(cell => range.intersectsNode(cell)
        && !(range.startContainer === cell.firstChild && range.startOffset === cell.textContent?.length)
        && !(range.endContainer === cell.firstChild && range.endOffset === 0));
    const positions = cells.map(cell => Number(cell.dataset.pos)).filter(pos => pos > 0);
    if (!positions.length) return null;
    return { target, startBp: positions.reduce((lo, pos) => Math.min(lo, pos)), endBp: positions.reduce((hi, pos) => Math.max(hi, pos)) };
  };
  // The viewer itself is a tab stop. Give it a caret and Shift+arrow range
  // without consuming arrows on buttons, sliders, inputs or AA codon cells.
  const onLaneRangeKey = (event: KeyboardEvent): void => {
    const el = event.target instanceof HTMLElement ? event.target : null;
    if (!el || (el !== viewerRoot && !el.matches(".molbio-smsa-read-track, .molbio-smsa-base-row"))) return;
    if (event.ctrlKey || event.metaKey || event.altKey || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const selection = window.getSelection();
    const focusNode = selection?.focusNode;
    const caretEl = focusNode instanceof HTMLElement ? focusNode : focusNode?.parentElement;
    const target = resolveAddLaneDragTarget(el === viewerRoot ? caretEl ?? null : el, doc.reads)
      ?? resolveAddLaneDragTarget(body.querySelector(".molbio-smsa-template-track, .molbio-smsa-consensus-track"), doc.reads);
    if (!target) return;
    event.preventDefault();
    const caretCell = caretEl?.closest<HTMLElement>(".molbio-smsa-cell[data-insertion-boundary], .molbio-smsa-cell[data-pos]");
    const caret = Number(caretCell?.dataset.insertionBoundary ?? caretCell?.dataset.pos);
    const current = rangeAnchor === null && caret > 0 && !caretOutsideCells ? caret : state.selectedTemplatePos ?? 1;
    const next = event.key === "Home" ? 1 : event.key === "End" ? doc.template.sequence.length
      : Math.max(1, Math.min(doc.template.sequence.length, current + (event.key === "ArrowLeft" ? -1 : 1)));
    if (event.shiftKey) rangeAnchor ??= current;
    else rangeAnchor = null;
    keyboardRange = rangeAnchor === null ? null
      : { target, startBp: Math.min(rangeAnchor, next), endBp: Math.max(rangeAnchor, next) };
    state.selectedTemplatePos = next;
    // Scroll the target base into view when outside the visible track and flush
    // windowed lanes synchronously so the target cell exists for selection/focus.
    const nextX = templatePosToX(next, state.cellPx);
    const hasMeasuredViewport = body.clientWidth > 0;
    const trackWidth = hasMeasuredViewport
      ? Math.max(1, body.clientWidth - currentNamePanelWidth(body))
      : 0;
    const outsideViewport = hasMeasuredViewport
      ? (nextX < body.scrollLeft || nextX + state.cellPx > body.scrollLeft + trackWidth)
      : target.seqAreaEl.querySelector(`.molbio-smsa-cell[data-pos="${next}"]`) === null;
    if (outsideViewport) {
      body.scrollLeft = centeredScrollLeft(body, nextX);
      flushVirtualLanes(state);
    } else if (
      (state.virtualReferenceLanes?.size ?? 0) > 0
      && target.seqAreaEl.querySelector(`.molbio-smsa-cell[data-pos="${next}"]`) === null
    ) {
      flushVirtualLanes(state);
    }
    if (viewerRoot) syncSelectedTemplateBase(viewerRoot, state);
    const first = target.seqAreaEl.querySelector(`.molbio-smsa-cell[data-pos="${keyboardRange?.startBp ?? next}"]`);
    const last = target.seqAreaEl.querySelector(`.molbio-smsa-cell[data-pos="${keyboardRange?.endBp ?? next}"]`);
    caretOutsideCells = !(next === keyboardRange?.startBp ? first : last);
    if (selection && first?.firstChild && last?.firstChild) {
      const range = document.createRange();
      range.setStart(first.firstChild, 0);
      range.setEnd(last.firstChild, event.shiftKey ? last.firstChild.textContent?.length ?? 0 : 0);
      selection.removeAllRanges();
      selection.addRange(range);
    }
  };
  const clearKeyboardRange = (): void => { keyboardRange = null; rangeAnchor = null; caretOutsideCells = false; };
  const rememberLaneRange = (): void => {
    const selected = selectedLaneRange();
    // A logical Shift+arrow range may extend beyond the cells of a partial
    // read. Its collapsed DOM caret cannot represent that range; retain the
    // read target and coordinates until a pointer or non-shift key clears it.
    if (caretOutsideCells || (rangeAnchor !== null && keyboardRange)) return;
    if (selected) keyboardRange = selected;
    else if (body.contains(window.getSelection()?.anchorNode ?? null)) clearKeyboardRange();
  };
  const onLaneTab = (event: KeyboardEvent): void => {
    if (event.key === "Tab") rememberLaneRange();
  };
  viewerRoot?.addEventListener("keydown", onLaneRangeKey);
  viewerRoot?.addEventListener("keydown", onLaneTab);
  document.addEventListener("selectionchange", rememberLaneRange);
  addLaneBtn.addEventListener("pointerdown", rememberLaneRange);
  body.addEventListener("pointerdown", clearKeyboardRange);
  cleanups.push(() => {
    viewerRoot?.removeEventListener("keydown", onLaneRangeKey);
    viewerRoot?.removeEventListener("keydown", onLaneTab);
    document.removeEventListener("selectionchange", rememberLaneRange);
    body.removeEventListener("pointerdown", clearKeyboardRange);
  });
  addLaneBtn.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    addLaneBtn.click();
  });
  /** Open the lane dialog for a selection, or, with none, for the whole template from its first base. */
  const openLaneDialog = (selected: { target: AddLaneDragTarget; startBp: number; endBp: number } | null | undefined): void => {
    const target = selected?.target ?? resolveAddLaneDragTarget(
      body.querySelector(".molbio-smsa-template-track, .molbio-smsa-consensus-track"), doc.reads,
    );
    if (!app || !target) return;
    exitAddLaneMode(body, state);
    openAddTranslationLaneModal({
      app, doc, target,
      startBp: selected?.startBp ?? 1,
      endBp: selected?.endBp ?? doc.template.sequence.length,
      onDismiss: () => exitAddLaneMode(body, state),
      onAdded: () => {
        body.__rebuildCustomTranslations?.();
        const persist = body.__persistCustomTranslations;
        if (persist) void persist().catch(err => notify.error("Could not save the custom translation lane. It will disappear when you reopen the alignment.", err));
      },
    });
  };
  addLaneBtn.addEventListener("click", (event: MouseEvent) => {
    const selected = (rangeAnchor !== null ? keyboardRange : null) ?? selectedLaneRange() ?? keyboardRange;
    if (selected || event.detail === 0) {
      openLaneDialog(selected);
      return;
    }
    state.addLaneMode = !state.addLaneMode;
    addLaneBtn.toggleClass("is-active", state.addLaneMode);
    addLaneBtn.setAttribute("aria-pressed", String(state.addLaneMode));
    // Mirror the mode onto the body so CSS can set crosshair cursor on
    // sequence rows only (not on the header/scrollbars/chrome).
    body.classList.toggle("is-add-lane-mode", state.addLaneMode);
    // Show / hide the hint banner that floats below the header
    const root = slot.closest<HTMLElement>(".molbio-smsa-root");
    if (root) {
      let banner = root.querySelector<HTMLElement>(".molbio-smsa-add-lane-hint");
      if (state.addLaneMode) {
        if (!banner) {
          banner = root.createDiv({ cls: "molbio-smsa-add-lane-hint" });
          banner.setAttribute("role", "status");
          banner.setAttribute("aria-live", "polite");
          banner.createSpan({ text: "Click and drag on a sequence to add a translation lane. Press Esc to cancel. " });
          // The same dialog for someone who would rather type the range than drag it.
          banner.createEl("button", { text: "Enter coordinates…", cls: "molbio-smsa-add-lane-coords", attr: { type: "button" } })
            .addEventListener("click", () => openLaneDialog(null));
          // Insert just after the header (before the body), so it sits
          // outside the horizontally-scrollable region.
          slot.insertAdjacentElement("afterend", banner);
        }
      } else if (banner) {
        banner.remove();
      }
    }
  });

  // Esc cancels add-lane mode globally (in addition to its built-in modal
  // dismiss). Without this the user is stuck in crosshair mode after a
  // misclick until they hit the button again.
  const onAddLaneEsc = (e: KeyboardEvent) => {
    if (!state.addLaneMode) return;
    if (e.key !== "Escape") return;
    // Only swallow Esc when no modal is open (Obsidian's modal stack handles
    // its own Esc). Check via document — modals attach .modal-container.
    if (document.querySelector(".modal-container")) return;
    e.preventDefault();
    e.stopPropagation();
    state.addLaneMode = false;
    addLaneBtn.classList.remove("is-active");
    addLaneBtn.setAttribute("aria-pressed", "false");
    body.classList.remove("is-add-lane-mode");
    const root = slot.closest<HTMLElement>(".molbio-smsa-root");
    const banner = root?.querySelector<HTMLElement>(".molbio-smsa-add-lane-hint");
    if (banner) banner.remove();
  };
  window.addEventListener("keydown", onAddLaneEsc, true);
  cleanups.push(() => window.removeEventListener("keydown", onAddLaneEsc, true));

  // ── Consensus row toggle ──────────────────────────────────
  const consensusToggleBtn = settingsPanel.createEl("button", {
    cls:  `molbio-smsa-header-btn molbio-smsa-settings-row${state.showConsensusRow ? " is-active" : ""}`,
    attr: {
      type: "button",
      "aria-label": state.showConsensusRow ? "Hide consensus row" : "Show consensus row",
      "aria-pressed": String(state.showConsensusRow),
    },
  });
  setPassiveSangerHint(consensusToggleBtn, "Toggle consensus row (key: c)");
  addHeaderButtonLabel(consensusToggleBtn, { glyph: "≡", text: "Consensus" });
  addSettingsState(consensusToggleBtn, state.showConsensusRow ? "On" : "Off");

  consensusToggleBtn.addEventListener("click", () => {
    state.showConsensusRow = !state.showConsensusRow;
    persistSangerMsaSessionPatch(state, { showConsensusRow: state.showConsensusRow });
    setSettingsState(consensusToggleBtn, state.showConsensusRow);
    consensusToggleBtn.setAttribute("aria-label", state.showConsensusRow ? "Hide consensus row" : "Show consensus row");
    consensusToggleBtn.setAttribute("aria-pressed", String(state.showConsensusRow));
    const consTrack = body.querySelector<HTMLElement>(".molbio-smsa-consensus-track");
    if (consTrack) {
      consTrack.style.display = state.showConsensusRow ? "" : "none";
      if (state.showConsensusRow) flushVirtualLanes(state);
    } else if (state.showConsensusRow) {
      const before = body.querySelector(doc.options.consensusOnly
        ? ".molbio-smsa-custom-translation-track, .molbio-smsa-read-track, .molbio-smsa-coverage-track"
        : ".molbio-smsa-read-track, .molbio-smsa-coverage-track");
      renderConsensusRow(body, doc, contentWidth(doc.template.sequence.length, state.cellPx), state);
      const mounted = body.querySelector(".molbio-smsa-consensus-track");
      if (mounted) body.insertBefore(mounted, before);
    }
  });

  // ── Read density modes ─────────────────────────────────────────
  const densityWrap = settingsPanel.createDiv({ cls: "molbio-smsa-density-control" });
  densityWrap.createSpan({ cls: "molbio-smsa-settings-group-label", text: "Density" });
  const densityButtons = new Map<ReadDensityMode, HTMLButtonElement>();

  function applyReadDensity(
    requestedMode: ReadDensityMode,
    persist = true,
    automaticTraceCompaction = false,
  ): void {
    const mode = effectiveReadDensityForTraceVisibility(
      requestedMode,
      state.globalTracesOn,
    );
    if (!automaticTraceCompaction) {
      state.traceOffAutoCompacted = mode !== requestedMode;
    }
    state.readDensity = mode;
    state.isCompact = isCompactReadDensity(mode);
    state.cachedCanvasRowHeight = null;
    if (persist) persistSangerMsaSessionPatch(state, { readDensity: requestedMode });
    const profile = readDensityProfile(mode);
    const rootEl = slot.closest<HTMLElement>(".molbio-smsa-root");
    if (rootEl) {
      rootEl.dataset.readDensity = mode;
      rootEl.style.setProperty("--molbio-smsa-base-row-h", `${profile.rowHeightPx}px`);
      rootEl.classList.toggle("is-compact", state.isCompact);
      syncCanvasReadLaneMode(rootEl, doc, state);
    }
    for (const [densityMode, button] of densityButtons) {
      const isActive = densityMode === mode;
      button.classList.toggle("is-active", isActive);
      button.setAttribute("aria-pressed", String(isActive));
    }
    if (persist) {
      const rebuildFn = body.__rebuildReadTracks;
      if (rebuildFn) rebuildFn();
    }
  }

  const traceDensityBtn = densityWrap.createEl("button", {
    cls: "molbio-smsa-density-btn",
    text: "Trace",
    attr: {
      type: "button",
      "aria-pressed": String(state.readDensity === "trace"),
    },
  });
  setPassiveSangerHint(traceDensityBtn, "Trace density keeps chromatogram canvases visible");
  densityButtons.set("trace", traceDensityBtn);
  traceDensityBtn.addEventListener("click", () => {
    if (!state.globalTracesOn) traceToggleBtn.click();
    applyReadDensity("trace");
  });

  // Compact-row toggle lives inside the density segment.
  const compactToggleBtn = densityWrap.createEl("button", {
    cls:  `molbio-smsa-density-btn molbio-smsa-compact-toggle-btn${state.readDensity === "compact" ? " is-active" : ""}`,
    attr: {
      type: "button",
      "aria-pressed": String(state.readDensity === "compact"),
    },
  });
  setPassiveSangerHint(compactToggleBtn, "Compact density shrinks read rows and hides traces to fit more reads on screen");
  compactToggleBtn.createSpan({ cls: "molbio-smsa-header-btn-label", text: "Compact" });
  densityButtons.set("compact", compactToggleBtn);

  compactToggleBtn.addEventListener("click", () => applyReadDensity("compact"));

  const denseDensityBtn = densityWrap.createEl("button", {
    cls: "molbio-smsa-density-btn",
    text: "Dense",
    attr: {
      type: "button",
      "aria-pressed": String(state.readDensity === "dense"),
    },
  });
  setPassiveSangerHint(denseDensityBtn, "Dense density keeps read names and metrics visible while maximizing row count");
  densityButtons.set("dense", denseDensityBtn);
  denseDensityBtn.addEventListener("click", () => applyReadDensity("dense"));
  applyReadDensity(state.readDensity, false, state.traceOffAutoCompacted);

  const assemblyToggleBtn = settingsPanel.createEl("button", {
    cls: `molbio-smsa-header-btn molbio-smsa-settings-row${state.showAssembly ? " is-active" : ""}`,
    attr: {
      type: "button",
      "aria-label": state.showAssembly ? "Hide assembly minimap" : "Show assembly minimap",
      "aria-pressed": String(state.showAssembly),
    },
  });
  setPassiveSangerHint(assemblyToggleBtn, "Toggle bottom assembly minimap");
  addHeaderButtonLabel(assemblyToggleBtn, { glyph: "▭", text: "Assembly" });
  addSettingsState(assemblyToggleBtn, state.showAssembly ? "On" : "Off");
  assemblyToggleBtn.addEventListener("click", () => {
    const setter = body.__setAssemblyVisible;
    if (setter) setter(!state.showAssembly);
    setSettingsState(assemblyToggleBtn, state.showAssembly);
    assemblyToggleBtn.setAttribute(
      "aria-label",
      state.showAssembly ? "Hide assembly minimap" : "Show assembly minimap",
    );
    assemblyToggleBtn.setAttribute("aria-pressed", String(state.showAssembly));
  });

  // ── Export menu ──
  const exportWrapper = toolGroup.createDiv({ cls: "molbio-smsa-export-wrapper" });
  renderExportMenu(exportWrapper, doc, body, state, cleanups, app);

  // ── Find Differences panel ─────────────────────────────────
  const findWrapper = reviewGroup.createDiv({ cls: "molbio-smsa-find-wrapper" });
  const findControls = renderFindPanel(findWrapper, doc, state, body, jumpToMismatch, cleanups);
  state.openFindPanelForRead = findControls.openForRead;
  state.refreshFindPanel = findControls.refresh;
  cleanups.push(() => {
    if (state.refreshFindPanel === findControls.refresh) state.refreshFindPanel = null;
  });

  // ── Sort dropdown ─────────────────────────────────────────
  const sortWrap = toolGroup.createDiv({ cls: "molbio-smsa-sort-dropdown" });
  sortWrap.createSpan({
    cls:  "molbio-smsa-sort-label",
    text: "Sort:",
    attr: { "aria-hidden": "true" },
  });

  const SORT_OPTIONS: Array<{ value: SortBy; label: string }> = [
    { value: "position",       label: "Position"         },
    { value: "name",           label: "Name"             },
    { value: "length-desc",    label: "Length (long→short)" },
    { value: "length-asc",     label: "Length (short→long)" },
    { value: "mismatches-asc", label: "Differences (fewest first)" },
    { value: "mismatches-desc",label: "Differences (most first)" },
    { value: "identity-desc",  label: "Identity (best first)" },
  ];

  const sortSelect = sortWrap.createEl("select", {
    cls:  "molbio-smsa-sort-select",
    attr: { "aria-label": "Sort reads by" },
  });
  setPassiveSangerHint(sortSelect, "Sort reads by (key: s)");

  for (const opt of SORT_OPTIONS) {
    const optEl = sortSelect.createEl("option", {
      text: opt.label,
      attr: { value: opt.value },
    });
    if (opt.value === state.sortBy) optEl.selected = true;
  }

  sortSelect.addEventListener("change", () => {
    state.sortBy = sortSelect.value as SortBy;
    persistSangerMsaSessionPatch(state, { sortBy: state.sortBy });
    applySortOrder(doc.reads, state.sortBy);
    const rebuildFn = body.__rebuildReadTracks;
    if (rebuildFn) rebuildFn();
  });

  // ── Re-anchor button ──────────────────────────────────────────────
  if (app && state.surface !== "trace-review") {
    const reanchorBtn = actionGroup.createEl("button", {
      cls:  "molbio-smsa-header-btn molbio-smsa-reanchor-btn",
      attr: {
        type: "button",
        // Preserve the explanation without native hover popups.
        "aria-label": "Change reference or reads",
      },
    });
    setPassiveSangerHint(reanchorBtn, "Change reference or reads");
    const reanchorIcon = reanchorBtn.createSpan({
      cls:  "molbio-smsa-header-btn-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(reanchorIcon, "anchor");
    reanchorBtn.createSpan({ cls: "molbio-smsa-header-btn-label", text: "Reference & reads…" });

    const openBuilder = (initialStep: 1 | 2): void => {
      const preloadedReads = mapDocReadsToPreload(doc.reads);
      // Inline and read-derived templates also need an old DNA snapshot: an
      // absent initial anchor tells the builder to preserve every offset.
      const initialAnchor: AnchorConfig = {
        type: "external",
        externalSeq: doc.template.sequence,
        externalName: doc.template.name,
        externalNotePath: doc.template.sourcePath,
        templateReference: doc.template.sourceReference,
        referenceFingerprint: computeSangerReferenceFingerprint(doc.template),
      };
      void openSangerMsaBuilder(app, { launch: { initialStep, targetNotePath: msaSourcePath, expectedBlockBody }, items: preloadedReads, anchor: initialAnchor, options: doc.options });
    };
    reanchorBtn.addEventListener("click", () => openBuilder(2));
    const addRead = actionGroup.createEl("button", { cls: "molbio-smsa-header-btn molbio-smsa-add-read",
      text: "+ Add read…", attr: { type: "button" } });
    addRead.addEventListener("click", () => openBuilder(1));

    // ── Mark verified button ──────────────────────────────────────
    // Writes the forward link (built_against: <plasmidPath>) on the MSA note and
    // appends the MSA path to the plasmid's verifications: list. Both writes are
    // best-effort and sequenced; see writeReverseVerificationLink.
    const verifyHost = actionGroup.createSpan({
      cls: "molbio-smsa-verification-control-host",
    });
    // The initial document was resolved from the saved block. Keep saved
    // evidence apart from live hide/layout edits until their write settles.
    let savedEvidence: SangerReviewEvidenceHashes = new Map([
      [msaSourcePath ?? "", new Set([sangerScientificHash(doc, doc.reviewSnapshot)])],
    ]);
    let fingerprints: ReadonlySet<string> = new Set([computeSangerReviewedReferenceFingerprint(doc.template)]);
    let generation = 0;
    const paintVerificationControl = (): void => {
      if (verifyHost.querySelector("[aria-busy='true']")) return;
      const focused = verifyHost.contains(verifyHost.ownerDocument.activeElement);
      verifyHost.empty();
      renderMarkVerifiedButton(verifyHost, doc, app, msaSourcePath, state.reloadSources, savedEvidence, () => fingerprints, refreshVerificationControl, () => restoreHiddenBtn.click());
      if (focused) verifyHost.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
    };
    const refreshVerificationControl = (): void => {
      paintVerificationControl();
      const current = ++generation;
      if (!msaSourcePath) return;
      void (async () => {
        const hashes = await loadSangerReviewEvidenceHashes(app, [msaSourcePath]);
        const reference = doc.template.sourcePath ? app.vault.getAbstractFileByPath(doc.template.sourcePath) : null;
        const nextFingerprints = reference instanceof TFile && reference.extension === "md"
          ? sangerReferenceFingerprints(await (app.vault.cachedRead?.(reference) ?? app.vault.read(reference)), reference.path) : fingerprints;
        if (current !== generation || renderSignal?.aborted || !verifyHost.isConnected) return;
        // No snapshot/hash yet: the initial saved document remains the baseline.
        if (hashes.has(msaSourcePath)) savedEvidence = hashes;
        fingerprints = nextFingerprints;
        paintVerificationControl();
      })().catch((error) => notify.error("Could not refresh the saved review.", error));
    };
    state.refreshVerificationControl = refreshVerificationControl;
    const sourcePaths = new Set([msaSourcePath, doc.template.sourcePath, ...doc.reads.map(read => read.sourcePath), ...doc.missingReadPaths ?? []]);
    const sourceChanged = (file: { path: string }, oldPath?: string): void => {
      // The reference listener below rebuilds changed Markdown DNA. Its
      // frontmatter-only writes leave both saved evidence and this view intact.
      if (file.path === doc.template.sourcePath && file.path !== msaSourcePath && /\.md$/i.test(file.path)
        && !oldPath && app.vault.getAbstractFileByPath(file.path) === file) return;
      if (sourcePaths.has(file.path) || oldPath && sourcePaths.has(oldPath)) {
        if (doc.missingReadPaths?.includes(file.path) && state.reloadSources
          && app.vault.getAbstractFileByPath(file.path) instanceof TFile) {
          void state.reloadSources().catch(error => notify.error("Could not reload the alignment.", error));
        } else refreshVerificationControl();
      }
    };
    const vaultRefs = [app.vault.on?.("create", sourceChanged), app.vault.on?.("modify", sourceChanged), app.vault.on?.("delete", sourceChanged), app.vault.on?.("rename", sourceChanged)];
    const metadataRef = app.metadataCache.on?.("changed", file => sourceChanged(file));
    cleanups.push(() => {
      ++generation;
      for (const ref of vaultRefs) if (ref) app.vault.offref?.(ref);
      if (metadataRef) app.metadataCache.offref?.(metadataRef);
      if (state.refreshVerificationControl === refreshVerificationControl) {
        state.refreshVerificationControl = null;
      }
    });
    refreshVerificationControl();
  }

  bindShortHeaderOverflowCue(slot, bar, cleanups);

  // ── Keyboard shortcuts (t/c/s/p/n) ─────────────────────────────────
  const SORT_ORDER_CYCLE: SortBy[] = [
    "position", "name", "length-desc", "length-asc",
    "mismatches-asc", "mismatches-desc", "identity-desc",
  ];

  for (const [control, key] of [[traceToggleBtn, "t"], [consensusToggleBtn, "c"],
    [findWrapper.querySelector("button"), "/"], [nextBtn, "n"], [prevBtn, "p"]] as const) {
    control?.createEl("kbd", { text: key, attr: { "aria-hidden": "true" } });
  }
  const keyHandler = (e: KeyboardEvent) => {
    const shortcutRoot = slot.closest<HTMLElement>(".molbio-smsa-root");
    const target = e.target instanceof HTMLElement ? e.target : null;
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const shortcutTarget = target ?? focused;
    if (
      !shortcutRoot
      || (
        !(target instanceof Node && shortcutRoot.contains(target))
        && !(focused instanceof Node && shortcutRoot.contains(focused))
      )
    ) return;
    if (isSangerShortcutBlocked(shortcutTarget)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    switch (e.key) {
      case "/":
        e.preventDefault();
        findControls.toggle();
        break;

      case "Escape":
        if (state.findPanelOpen) { e.preventDefault(); findControls.close(); }
        break;

      case "t":
        e.preventDefault();
        traceToggleBtn.click();
        break;

      case "c":
        e.preventDefault();
        consensusToggleBtn.click();
        break;

      case "s": {
        e.preventDefault();
        const ci = SORT_ORDER_CYCLE.indexOf(state.sortBy);
        const nextSort = SORT_ORDER_CYCLE[(ci + 1) % SORT_ORDER_CYCLE.length];
        state.sortBy = nextSort;
        persistSangerMsaSessionPatch(state, { sortBy: state.sortBy });
        sortSelect.value = nextSort;
        applySortOrder(doc.reads, state.sortBy);
        const rebuildFn = body.__rebuildReadTracks;
        if (rebuildFn) rebuildFn();
        break;
      }

      case "n":
      case "N":
        e.preventDefault();
        if (e.shiftKey || e.key === "N") {
          if (state.mismatchIdx > 0) jumpToMismatch(state.mismatchIdx - 1);
          else if (state.allMismatches.length > 0) jumpToMismatch(state.allMismatches.length - 1);
        } else {
          if (state.mismatchIdx < state.allMismatches.length - 1) jumpToMismatch(state.mismatchIdx + 1);
          else if (state.allMismatches.length > 0) jumpToMismatch(0);
        }
        break;

      case "p":
        e.preventDefault();
        if (state.mismatchIdx > 0) jumpToMismatch(state.mismatchIdx - 1);
        else if (state.allMismatches.length > 0) jumpToMismatch(state.allMismatches.length - 1);
        break;
    }
  };
  document.addEventListener("keydown", keyHandler);
  cleanups.push(() => document.removeEventListener("keydown", keyHandler));
}

// ─────────────────────────────────────────────────────────────────────────────
// Save the reviewed alignment scope and its source links.
// ─────────────────────────────────────────────────────────────────────────────

function renderMarkVerifiedButton(
  bar:           HTMLElement,
  doc:           SangerMSADocument,
  app:           App,
  msaSourcePath: string | undefined,
  reloadSources?: (trigger?: HTMLElement) => Promise<void>,
  savedEvidence?: SangerReviewEvidenceHashes,
  referenceFingerprints?: () => ReadonlySet<string>,
  refreshControl?: () => void,
  showHidden?: () => void,
): void {
  if (doc.options.consensusOnly || doc.template.templateSource === "synthesized") return;
  let verificationGate = assessSangerVerification(doc, { decisions: [], reviewedSpan: defaultSangerReviewSpan(doc) });
  const plasmidPath = doc.template.sourcePath?.trim();
  // ctx.sourcePath is "" for Obsidian's own preview shim in some
  // edge cases (e.g. embedded codeblocks rendered outside an MD file). We
  // still render the button but make it inert with an explanatory tooltip
  // so the affordance discoverability stays intact across surfaces.

  const msaFile = msaSourcePath
    ? app.vault.getAbstractFileByPath(msaSourcePath)
    : null;
  const msaTFile = msaFile instanceof TFile ? msaFile : null;

  const plasmidFile = plasmidPath
    ? app.vault.getAbstractFileByPath(plasmidPath)
    : null;
  const plasmidTFile = plasmidFile instanceof TFile ? plasmidFile : null;

  // Relations, Notebook and this control assess the same saved evidence.
  // Live changes are shown separately until their source write settles.
  let isVerified = false;
  let savedWarning = false;
  let isStaleVerification = false;
  // Saved before verdicts existed: listed apart from Verified until reviewed again.
  let noVerdict = false;
  let unsaved = false;
  let unchecked = false;
  if (msaTFile && plasmidPath) {
    const snapshot = readMsaVerificationSnapshot(app, msaTFile, doc.blockId, doc.multipleBlocks);
    doc.reviewSnapshot = snapshot ?? undefined;
    const fresh = hydrateReviewDecisions(doc);
    const sibling = !snapshot && !!doc.multipleBlocks;
    if (fresh && snapshot?.status) {
      verificationGate = assessSangerVerification(doc, {
        decisions: snapshot.differenceDecisions,
        reviewedSpan: snapshot.reviewedSpan ?? null, reviewedFeature: snapshot.reviewedFeature ?? null,
      });
    }
    const savedState = sibling ? null : msaReviewState(app, msaTFile.path, plasmidPath, undefined, referenceFingerprints, savedEvidence, doc.blockId);
    const savedVerdict = sibling ? null : msaReviewVerdict(app, msaTFile.path, plasmidPath, referenceFingerprints, savedEvidence, doc.blockId);
    isStaleVerification = savedVerdict === "Verdict out of date";
    unsaved = !sibling && !isStaleVerification && !!savedEvidence?.has(msaTFile.path)
      && !savedEvidence.get(msaTFile.path)!.has(sangerScientificHash(doc, doc.reviewSnapshot));
    savedWarning = fresh && savedState === "warning" && !unsaved && verificationGate.status === "warning" && verificationGate.allowed;
    isVerified = fresh && savedState === "verified" && !unsaved && verificationGate.status === "verified";
    unchecked = savedState === "unchecked" && !unsaved;
    noVerdict = savedVerdict === MSA_REVIEW_NO_VERDICT_LABEL;
  }

  const missingReadNames = [...doc.missingReadNames ?? [], ...doc.reads.filter(read => read.sourcePath
    && !(app.vault.getAbstractFileByPath(read.sourcePath) instanceof TFile)).map(read => read.name)];
  if (missingReadNames.length) { isStaleVerification = true; isVerified = false; }
  renderHeaderVerdict(bar.closest(".molbio-smsa-header"), verificationGate);
  const hidden = doc.reads.filter(read => read.viewState.hidden).length;
  const unreviewedBlock = doc.multipleBlocks && !doc.reviewSnapshot?.status;
  if (isStaleVerification || unsaved || unchecked || noVerdict || unreviewedBlock) {
    const header = bar.closest(".molbio-smsa-header")?.querySelector<HTMLElement>("[data-summary-role='verdict']");
    if (header) {
      header.className = "molbio-smsa-header-verdict is-warning";
      header.textContent = isStaleVerification ? `Verdict out of date${missingReadNames.length ? ` · Read missing: ${missingReadNames.join(", ")}` : ""}` : unsaved ? (hidden ? "Reads hidden" : "Unsaved changes")
        : unchecked ? "Verified earlier" : unreviewedBlock ? "Review required" : MSA_REVIEW_NO_VERDICT_LABEL;
    }
  }
  const btn = bar.createEl("button", {
    cls: [
      "molbio-smsa-header-btn",
      "molbio-smsa-verify-btn",
      isVerified ? "is-verified" : "",
      isStaleVerification ? "is-stale" : "",
    ].filter(Boolean).join(" "),
    attr: {
      type: "button",
      "aria-label": unsaved ? "Unsaved changes. Reload the saved sources before reviewing."
        : isVerified
        ? `Reviewed ${plasmidTFile?.basename ?? "reference"}: ${verificationGate.scopeSummary}`
        : noVerdict
          ? "This review has no verdict recorded. Review it again to record one."
        : isStaleVerification
          ? "The alignment changed. Review the current sources again."
        : `Save the alignment review: ${verificationGate.scopeSummary}`,
    },
  });
  setPassiveSangerHint(
    btn,
    isVerified
      ? `Reviewed ${plasmidTFile?.basename ?? "reference"}: ${verificationGate.scopeSummary}`
      : isStaleVerification
        ? "The sources or alignment changed. Review the current alignment before saving."
      : plasmidPath
        ? `Save review of ${plasmidTFile?.basename ?? plasmidPath}: ${verificationGate.scopeSummary}`
        : "Choose Reference & reads to select a vault reference, then save its alignment review.",
  );
  btn.createSpan({
    cls: "molbio-smsa-header-btn-icon",
    text: isVerified ? "✓" : savedWarning ? "!" : "",
    attr: { "aria-hidden": "true" },
  });
  btn.createSpan({
    cls: "molbio-smsa-header-btn-label",
    text: unsaved
      ? (hidden ? "Reads hidden" : "Unsaved changes")
      : unchecked
        ? "Verified earlier"
      : isVerified
      ? "Review again"
      : noVerdict
        ? "Record verdict"
      : isStaleVerification
        ? "Sources changed: review"
        : savedWarning
          ? verificationGate.verdictLabel
        : verificationGate.allowed
          ? "Save review"
          : "Review evidence",
  });

  if (isVerified) {
    btn.addClass("is-active");
    const hint = `Saved verdict: ${verificationGate.verdictLabel}. Review again to change decisions or the span.`;
    btn.setAttribute("aria-label", hint);
    setPassiveSangerHint(btn, hint);
  }
  if (savedWarning) {
    // A saved warning stays open: the scientist can still accept a planned change.
    btn.addClass("is-active");
    btn.setAttribute("aria-label", `Saved verdict: ${verificationGate.verdictLabel}. Review again to accept or reject differences.`);
  }
  if (!plasmidPath || !plasmidTFile || !msaTFile) {
    const reason = !plasmidPath || !plasmidTFile
      ? "Choose a vault reference in Reference & reads to save."
      : "Save this alignment in a vault note to save a review.";
    btn.disabled = true;
    btn.addClass("is-disabled");
    btn.querySelector(".molbio-smsa-header-btn-label")!.textContent = isStaleVerification ? "Sources changed: review" : "Save review";
    btn.setAttribute("aria-label", `Save review unavailable. ${reason}`);
    setPassiveSangerHint(btn, reason);
    bar.createSpan({ cls: "molbio-smsa-review-disabled-reason", text: reason });
    return;
  }
  if (unsaved) {
    const reason = hidden ? `${hidden} read${hidden === 1 ? "" : "s"} hidden` : "Reload the saved sources before reviewing.";
    const message = bar.createSpan({ cls: "molbio-smsa-review-disabled-reason", text: reason });
    if (hidden) {
      message.append(" · ");
      const show = message.createEl("button", { text: "Show all", attr: { type: "button" } });
      show.addEventListener("click", () => showHidden?.());
    }
    btn.disabled = true;
    btn.setAttribute("aria-label", hidden ? `${reason}. Show all to review the saved alignment.` : reason);
    setPassiveSangerHint(btn, btn.getAttribute("aria-label")!);
    return;
  }
  if (!verificationGate.allowed && !isStaleVerification) {
    bar.createSpan({ cls: "molbio-smsa-review-disabled-reason", text: `Not enough measured Q20 calls. ${verificationGate.summary}` });
    btn.setAttribute("disabled", "true");
    btn.addClass("is-disabled");
    btn.setAttribute(
      "aria-label",
      `Not enough measured Q20 calls; ${verificationGate.summary}. Check the traces.`,
    );
    setPassiveSangerHint(
      btn,
      `Not enough measured Q20 calls; ${verificationGate.summary}. Check the traces.`,
    );
    return;
  }

  let needsReload = isStaleVerification && !!msaTFile && !!savedEvidence?.has(msaTFile.path)
    && !savedEvidence.get(msaTFile.path)!.has(sangerScientificHash(doc, doc.reviewSnapshot));
  btn.addEventListener("click", () => {
    if (needsReload && reloadSources) {
      if (btn.disabled) return;
      const loading = reloadSources(btn);
      btn.disabled = true;
      btn.setAttribute("aria-busy", "true");
      void loading.catch((error) => {
        notify.error("Could not reload the alignment.", error);
      }).finally(() => {
        btn.disabled = false;
        btn.removeAttribute("aria-busy");
      });
      return;
    }
    void handleMarkVerifiedClick({
      app,
      msaTFile,
      msaSourcePath,
      plasmidTFile,
      plasmidPath,
      btn,
      doc,
      setHint: setPassiveSangerHint,
      // Our save changes note revisions. Rebuild from those sources before
      // the next review instead of reusing the pre-save source hashes.
      onSaved: reloadSources ? () => {
        btn.disabled = true;
        void reloadSources(btn).catch((error) => notify.error("Could not reload the alignment.", error))
          .finally(() => { btn.disabled = false; });
      } : undefined,
      onSourcesChanged: reloadSources ? () => {
        needsReload = true;
        btn.querySelector(".molbio-smsa-header-btn-label")!.textContent = "Reload sources";
        btn.setAttribute("aria-label", "Reload source files and rebuild this alignment");
        setPassiveSangerHint(btn, "Reload the saved reference, reads, and alignment before reviewing again.");
      } : undefined,
    }).finally(() => refreshControl?.());
  });
}


// ─────────────────────────────────────────────────────────────────────────────
// Find Differences panel
// ─────────────────────────────────────────────────────────────────────────────

interface FindPanelControls {
  open:        () => void;
  close:       () => void;
  toggle:      () => void;
  openForRead: (readId: string) => void;
  refresh:     () => void;
}

function renderFindPanel(
  wrapper:       HTMLElement,
  doc:           SangerMSADocument,
  state:         MSAViewState,
  body:          HTMLElement,
  jumpToMismatch: (idx: number) => void,
  cleanups:      (() => void)[],
): FindPanelControls {
  // ── Toggle button ──────────────────────────────────────────────────────────
  const panelId = `molbio-smsa-find-panel-${++sangerMsaFindPanelId}`;
  const btn = wrapper.createEl("button", {
    cls:  "molbio-smsa-header-btn molbio-smsa-find-btn",
    attr: {
      type:           "button",
      "aria-haspopup": "dialog",
      "aria-expanded": "false",
      "aria-controls": panelId,
      "aria-label":    "Find differences (press / to open)",
    },
  });
  setPassiveSangerHint(btn, "Find differences (press / to open)");
  btn.createSpan({
    cls:  "molbio-smsa-header-btn-icon molbio-smsa-find-btn-icon",
    text: "⌕",
    attr: { "aria-hidden": "true" },
  });
  btn.createSpan({ cls: "molbio-smsa-header-btn-label", text: "Find" });

  // ── Dropdown panel ─────────────────────────────────────────────────────────
  const panel = wrapper.createDiv({
    cls:  "molbio-smsa-find-panel",
    attr: {
      id:           panelId,
      role:         "dialog",
      "aria-label": "Find differences",
      hidden:       "",
    },
  });
  const popover = mountSangerPopover(btn, panel, 360, close, cleanups);

  // ── Filter section ─────────────────────────────────────────────────────────
  const tabs = panel.createDiv({ attr: { role: "tablist", "aria-label": "Search mode" } });
  const differencesTab = tabs.createEl("button", { text: "Differences", attr: { type: "button", role: "tab", id: panelId + "-differences" } });
  const motifTab = tabs.createEl("button", { text: "Sequence / Motif", attr: { type: "button", role: "tab", id: panelId + "-motif" } });
  const differencesPane = panel.createDiv({ attr: { role: "tabpanel", "aria-labelledby": differencesTab.id } });
  const motifPane = panel.createDiv({ attr: { role: "tabpanel", "aria-labelledby": motifTab.id } });
  const motifLabel = motifPane.createEl("label", { text: "DNA motif (IUPAC)", attr: { for: panelId + "-pattern" } });
  const motifInput = motifPane.createEl("input", { attr: { type: "search", id: motifLabel.htmlFor } });
  const motifGo = motifPane.createEl("button", { text: "Find next", attr: { type: "button" } });
  const result = motifPane.createEl("output", { attr: { "aria-live": "polite" } });
  let pattern = "";
  let hits: ReturnType<typeof findIupacMatches> = [];
  let hit = -1;
  function selectTab(motif: boolean): void {
    motifPane.hidden = !motif;
    differencesPane.hidden = motif;
    differencesTab.tabIndex = motif ? -1 : 0;
    motifTab.tabIndex = motif ? 0 : -1;
    differencesTab.setAttribute("aria-selected", String(!motif));
    motifTab.setAttribute("aria-selected", String(motif));
  }
  differencesTab.onclick = () => selectTab(false);
  motifTab.onclick = () => selectTab(true);
  tabs.onkeydown = e => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const motif = e.key === "End" || (e.key !== "Home" && motifPane.hidden);
    selectTab(motif);
    (motif ? motifTab : differencesTab).focus();
  };
  selectTab(false);
  motifGo.onclick = () => {
    const query = motifInput.value.trim().toUpperCase();
    if (!query) { result.textContent = "Enter a DNA motif."; return; }
    if (query !== pattern) {
      try {
        hits = findIupacMatches(doc.template.sequence, query, { bothStrands: true, circular: doc.template.topology === "circular" });
      } catch { result.textContent = "Use DNA IUPAC letters."; return; }
      pattern = query;
      hit = -1;
    }
    if (!hits.length) { result.textContent = "No matches on either strand."; return; }
    hit = (hit + 1) % hits.length;
    const match = hits[hit];
    result.textContent = `${hit + 1} / ${hits.length} · ${match.start}–${match.end} (${match.strand === 1 ? "+" : "−"})`;
    requestSangerPosition(state.rootEl, match.start);
  };
  motifInput.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); motifGo.click(); } };
  const filterSection = differencesPane.createDiv({ cls: "molbio-smsa-find-filter" });

  // Read checkboxes row
  const readsRow = filterSection.createDiv({ cls: "molbio-smsa-find-filter-row" });
  readsRow.createSpan({
    cls:  "molbio-smsa-find-filter-label",
    text: "Reads:",
  });
  const readsGroup = readsRow.createDiv({ cls: "molbio-smsa-find-reads-group" });

  for (const pick of ["All", "None"]) {
    const choose = readsRow.createEl("button", { text: pick, attr: { type: "button" } });
    choose.onclick = () => {
      state.filterReads = new Set(pick === "All" ? doc.reads.map(read => read.id) : []);
      syncReadFilters();
      refreshList();
    };
  }
  function syncReadFilters(): void {
    readsGroup.replaceChildren();
    for (const read of doc.reads) {
      if (read.viewState.hidden) continue;
      const label = readsGroup.ownerDocument.createElement("label");
      label.className = "molbio-smsa-find-read-check";
      const cb = label.appendChild(readsGroup.ownerDocument.createElement("input"));
      cb.type = "checkbox";
      cb.dataset.readId = read.id;
      cb.setAttribute("aria-label", `Filter by read: ${read.name}`);
      cb.checked = state.filterReads.has(read.id);
      const name = label.appendChild(readsGroup.ownerDocument.createElement("span"));
      name.className = "molbio-smsa-find-read-name";
      name.textContent = read.name;
      readsGroup.appendChild(label);

      cb.addEventListener("change", () => {
        if (cb.checked) {
          state.filterReads.add(read.id);
        } else {
          state.filterReads.delete(read.id);
        }
        refreshList();
      });
    }

  }

  // Type select + quality slider row
  const ctrlRow = filterSection.createDiv({ cls: "molbio-smsa-find-filter-row" });

  ctrlRow.createSpan({ cls: "molbio-smsa-find-filter-label", text: "Type:" });
  const typeSelect = ctrlRow.createEl("select", {
    cls:  "molbio-smsa-find-type-select",
    attr: { "aria-label": "Mismatch type filter" },
  });
  const typeOptions: Array<{ value: string; label: string }> = [
    { value: "all",          label: "All" },
    { value: "substitution", label: "Substitutions (SNPs)" },
    { value: "transition",   label: "Transition" },
    { value: "transversion", label: "Transversion" },
    { value: "insertion",    label: "Insertion" },
    { value: "deletion",     label: "Deletion" },
  ];
  for (const opt of typeOptions) {
    typeSelect.createEl("option", { value: opt.value, text: opt.label });
  }
  typeSelect.value = state.filterType;
  typeSelect.addEventListener("change", () => {
    state.filterType = typeSelect.value as typeof state.filterType;
    refreshList();
  });

  ctrlRow.createSpan({ cls: "molbio-smsa-find-filter-label molbio-smsa-find-qlabel", text: "Min Q:" });
  const qualSlider = ctrlRow.createEl("input", {
    cls:  "molbio-smsa-find-qual-slider",
    attr: {
      type:  "range",
      min:   "0",
      max:   "40",
      value: String(state.filterMinQuality),
      "aria-label": "Minimum Phred quality threshold",
      // SR users hear "Q ≥ 20" rather than bare "20".
      "aria-valuetext": `Q ≥ ${state.filterMinQuality}`,
    },
  });
  setPassiveSangerHint(qualSlider, "Minimum Phred quality (0-40) - filters mismatches below this score");
  const qualDisplay = ctrlRow.createSpan({
    cls:  "molbio-smsa-find-qual-display",
    text: String(state.filterMinQuality),
  });
  let qualityRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  const refreshQualityFilter = (): void => {
    if (qualityRefreshTimer !== null) clearTimeout(qualityRefreshTimer);
    qualityRefreshTimer = null;
    refreshList();
  };
  qualSlider.addEventListener("input", () => {
    state.filterMinQuality = Number(qualSlider.value);
    qualDisplay.textContent = String(state.filterMinQuality);
    // Keep aria-valuetext in sync.
    qualSlider.setAttribute("aria-valuetext", `Q ≥ ${state.filterMinQuality}`);
    // Streaming the accepted 5 Mbp envelope on every pointermove would make
    // the range control itself jank. Coalesce active dragging, then run an
    // exact filtered pass; `change` below flushes immediately on release.
    if (qualityRefreshTimer !== null) clearTimeout(qualityRefreshTimer);
    qualityRefreshTimer = setTimeout(refreshQualityFilter, 120);
  });
  qualSlider.addEventListener("change", refreshQualityFilter);
  cleanups.push(() => {
    if (qualityRefreshTimer !== null) clearTimeout(qualityRefreshTimer);
  });

  // ── Mismatch list (scrollable) ─────────────────────────────────────────────
  const listEl = differencesPane.createDiv({
    cls:  "molbio-smsa-find-list",
    attr: { role: "listbox", "aria-label": "Matching mismatches" },
  });

  // ── Footer (summary + export) ──────────────────────────────────────────────
  const footer = differencesPane.createDiv({ cls: "molbio-smsa-find-footer" });
  const countEl = footer.createSpan({
    cls:  "molbio-smsa-find-count",
    text: "— mismatches",
  });
  const exportBtn = footer.createEl("button", {
    cls:  "molbio-smsa-find-export-btn",
    text: state.allMismatchTotal > state.allMismatches.length ? "Copy shown TSV" : "Copy TSV",
    attr: { type: "button" },
  });
  setPassiveSangerHint(exportBtn, "Copy filtered mismatches as tab-separated values");

  // ── List rendering ─────────────────────────────────────────────────────────
  let filteredIndex: EnrichedMismatchIndex = {
    items: [],
    totalCount: 0,
    truncated: false,
  };
  let activeRowEl: HTMLElement | null = null;
  // The list is virtualized: fixed-height rows, a mounted window of at most
  // `windowSize` rows, and spacers for the rest. The window moves only when
  // the viewport nears its edge, so most scroll frames touch no DOM.
  const rowHeight = 28;
  const windowSize = 80;
  const windowEdgeRows = 5;
  let focusedIndex = 0;
  let renderedStart = 0;
  let renderedEnd = 0;
  let scrollFrame = 0;
  let hoveredCells: HTMLElement[] = [];
  let primaryIndexSource: readonly EnrichedMismatch[] | null = null;
  let primaryIndexByKey = new Map<string, number>();
  cleanups.push(() => { if (scrollFrame) cancelAnimationFrame(scrollFrame); });

  const clearFindHover = (): void => {
    for (const cell of hoveredCells) cell.classList.remove("is-find-hover");
    hoveredCells = [];
  };

  const impactsByAlignment = new WeakMap<SangerRead["alignment"], Map<number, string[]>>();
  function renderWindow(): void {
    const filtered = filteredIndex.items;
    const hadRowFocus = listEl.contains(panel.ownerDocument.activeElement);
    const firstVisible = Math.floor(listEl.scrollTop / rowHeight);
    const start = Math.max(0, Math.min(
      Math.max(0, filtered.length - windowSize),
      firstVisible - Math.floor(windowSize / 3),
    ));
    const end = Math.min(filtered.length, start + windowSize);
    renderedStart = start;
    renderedEnd = end;
    if (primaryIndexSource !== state.allMismatches) {
      primaryIndexSource = state.allMismatches;
      primaryIndexByKey = new Map(
        state.allMismatches.map((variant, index) => [primaryReviewVariantKey(variant), index]),
      );
    }
    // A row removed under the pointer never receives mouseleave.
    clearFindHover();
    const mount = document.createElement("div");
    mount.setAttribute("role", "presentation");
    activeRowEl = null;
    if (filtered.length === 0) {
      mount.createDiv({ cls: "molbio-smsa-find-empty", text: "No differences match the filters." });
      listEl.replaceChildren(mount);
      return;
    }
    const top = mount.createDiv();
    top.style.height = `${start * rowHeight}px`;
    for (let filteredPosition = start; filteredPosition < end; filteredPosition++) {
      const mm = filtered[filteredPosition];
      const qStr = mm.quality >= 0 ? String(mm.quality) : "–";
      const row = mount.createDiv({
        cls: "molbio-smsa-find-row",
        attr: {
          role: "option",
          tabindex: filteredPosition === focusedIndex ? "0" : "-1",
          "aria-selected": "false",
          "aria-posinset": String(filteredPosition + 1),
          "aria-setsize": String(filtered.length),
          "data-filter-index": String(filteredPosition),
          "data-pos": String(mm.pos),
          "data-read-id": mm.readId,
          "data-variant-key": primaryReviewVariantKey(mm),
        },
      });
      row.style.height = `${rowHeight}px`;
      setPassiveSangerHint(row, `${differenceLabel(mm)} · Q${qStr} · ${mm.readName}`);
      const read = doc.reads.find(read => read.id === mm.readId);
      const alignment = read?.alignment;
      if (read && alignment && isAcceptedAlignment(alignment) && !sangerReadNonEvidenceLabel(read, doc.template)) {
        let impacts = impactsByAlignment.get(alignment);
        if (!impacts) {
          impacts = sangerProteinImpacts(doc.template, measuredRead(read).alignment);
          impactsByAlignment.set(alignment, impacts);
        }
        for (const text of impacts.get(mm.alignmentCol) ?? []) row.createSpan({ cls: "molbio-smsa-protein-impact", text });
      }
      row.createSpan({ cls: "molbio-smsa-find-row-pos", text: mm.type === "insertion" ? differenceLabel(mm) : `pos ${mm.pos}` });
      row.createSpan({ cls: "molbio-smsa-find-row-sep", text: " · " });
      row.createSpan({ cls: "molbio-smsa-find-row-type", text: `${mm.tBase}→${mm.rBase}` });
      row.createSpan({ cls: "molbio-smsa-find-row-sep", text: " · " });
      row.createSpan({ cls: "molbio-smsa-find-row-q", text: `Q${qStr}` });
      row.createSpan({ cls: "molbio-smsa-find-row-sep", text: " · " });
      row.createSpan({ cls: "molbio-smsa-find-row-read", text: mm.readName });

      const variantKey = primaryReviewVariantKey(mm);
      const idxInAll = primaryIndexByKey.get(variantKey) ?? -1;
      if (idxInAll !== -1 && idxInAll === state.mismatchIdx) {
        row.classList.add("is-active");
        row.setAttribute("aria-selected", "true");
        activeRowEl = row;
      }

      const findRenderedCells = (): HTMLElement[] => {
        const readTrack = body.querySelector<HTMLElement>(
          `.molbio-smsa-read-track[data-read-id="${cssEscape(mm.readId)}"]`,
        );
        if (!readTrack) return [];
        const exact = Array.from(readTrack.querySelectorAll<HTMLElement>(primaryReviewVariantCellSelector(mm)));
        const eventClass = mm.type === "insertion" ? ".is-insert" : mm.type === "deletion" ? ".is-gap" : ".is-mismatch";
        return [...new Set([
          ...exact,
          ...boundedMarkerElements(readTrack, `.molbio-smsa-canvas-mm${eventClass}`, mm.alignmentCol, "alignment-col"),
        ])];
      };
      row.addEventListener("mouseenter", () => {
        clearFindHover();
        hoveredCells = findRenderedCells();
        for (const cell of hoveredCells) cell.classList.add("is-find-hover");
      });
      row.addEventListener("mouseleave", clearFindHover);
      const handleRowActivate = () => {
        const currentIndex = state.allMismatches.findIndex(
          (variant) => primaryReviewVariantKey(variant) === variantKey,
        );
        if (currentIndex !== -1) {
          jumpToMismatch(currentIndex);
        } else {
          const canonical = canonicalizePrimaryReviewVariant(state.allMismatches, mm);
          state.allMismatches = canonical.items;
          state.mismatchIdx = canonical.index;
          jumpToMismatch(canonical.index);
        }
        if (activeRowEl) {
          activeRowEl.classList.remove("is-active");
          activeRowEl.setAttribute("aria-selected", "false");
          activeRowEl.tabIndex = -1;
        }
        row.classList.add("is-active");
        row.setAttribute("aria-selected", "true");
        row.tabIndex = 0;
        activeRowEl = row;
        focusedIndex = filteredPosition;
      };
      row.addEventListener("click", handleRowActivate);
      row.addEventListener("keydown", (ev: KeyboardEvent) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          handleRowActivate();
        }
      });
    }
    const bottom = mount.createDiv();
    bottom.style.height = `${(filtered.length - end) * rowHeight}px`;
    listEl.replaceChildren(mount);
    if (!listEl.querySelector<HTMLElement>(".molbio-smsa-find-row[tabindex='0']")) {
      const firstRow = listEl.querySelector<HTMLElement>(".molbio-smsa-find-row");
      if (firstRow) firstRow.tabIndex = 0;
    }
    if (hadRowFocus) {
      // When the focused row scrolled out of the window, focus follows the
      // first visible row instead of dropping out of the dialog.
      const focusRow = listEl.querySelector<HTMLElement>(`.molbio-smsa-find-row[data-filter-index="${focusedIndex}"]`)
        ?? listEl.querySelector<HTMLElement>(`.molbio-smsa-find-row[data-filter-index="${Math.min(end - 1, Math.max(start, firstVisible))}"]`);
      if (focusRow) {
        focusedIndex = Number(focusRow.dataset.filterIndex);
        for (const row of Array.from(listEl.querySelectorAll<HTMLElement>(".molbio-smsa-find-row"))) {
          row.tabIndex = row === focusRow ? 0 : -1;
        }
        focusRow.focus({ preventScroll: true });
      }
    }
  }

  listEl.addEventListener("scroll", () => {
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      const total = filteredIndex.items.length;
      const firstVisible = Math.floor(listEl.scrollTop / rowHeight);
      const lastVisible = Math.ceil((listEl.scrollTop + listEl.clientHeight) / rowHeight);
      const nearStart = renderedStart > 0 && firstVisible < renderedStart + windowEdgeRows;
      const nearEnd = renderedEnd < total && lastVisible > renderedEnd - windowEdgeRows;
      if (nearStart || nearEnd) renderWindow();
    });
  });

  function refreshList(): void {
    const includesEveryVisibleRead = doc.reads.every((read) => (
      read.viewState.hidden || state.filterReads.has(read.id)
    ));
    const primaryIsComplete = state.allMismatchTotal === state.allMismatches.length;
    if (includesEveryVisibleRead && state.filterType === "all" && state.filterMinQuality <= 0) {
      // The unfiltered primary index already carries an exact total and a fair
      // bounded sample; opening Find should not immediately rescan 5 Mbp.
      filteredIndex = {
        items: state.allMismatches,
        totalCount: state.allMismatchTotal,
        truncated: state.allMismatchTotal > state.allMismatches.length,
      };
    } else if (primaryIsComplete) {
      const filtered = filterEnrichedMismatches(
        state.allMismatches,
        state.filterReads,
        state.filterType,
        state.filterMinQuality,
      );
      filteredIndex = { items: filtered, totalCount: filtered.length, truncated: false };
    } else {
      // Re-stream the active predicate from compact alignment sources. The
      // capped navigator cannot truthfully answer a later-read/type/Q filter.
      filteredIndex = buildFilteredEnrichedMismatchIndex(
        doc,
        state.filterReads,
        state.filterType,
        state.filterMinQuality,
      );
    }
    const filtered = filteredIndex.items;
    // The selected difference keeps the roving tab stop when it matches.
    const current = currentMismatch(state);
    const currentKey = current ? primaryReviewVariantKey(current) : null;
    focusedIndex = currentKey === null
      ? 0
      : Math.max(0, filtered.findIndex((variant) => primaryReviewVariantKey(variant) === currentKey));
    listEl.scrollTop = 0;
    renderWindow();

    const matchingTotal = filteredIndex.totalCount;
    const matchingSummary = `${matchingTotal.toLocaleString()} difference${matchingTotal !== 1 ? "s" : ""} matching filters`;
    countEl.textContent = filteredIndex.truncated
      ? `${matchingSummary}; ${filtered.length.toLocaleString()} shown (bounded sample)`
      : matchingSummary;
    exportBtn.textContent = filteredIndex.truncated
      ? "Copy shown TSV"
      : "Copy TSV";
    setPassiveSangerHint(
      exportBtn,
      filteredIndex.truncated
        ? `Copy the ${filtered.length.toLocaleString()}-row bounded sample from ${matchingTotal.toLocaleString()} matching differences as tab-separated values`
        : "Copy all filtered differences as tab-separated values",
    );
  }

  // Export to clipboard as TSV
  exportBtn.addEventListener("click", () => {
    // Flush any pending slider debounce so copied data always reflects the
    // controls currently visible to the operator.
    if (qualityRefreshTimer !== null) refreshQualityFilter();
    const filtered = filteredIndex.items;
    const lines: string[] = [];
    if (filteredIndex.truncated) {
      lines.push(`# bounded filtered review sample: ${filtered.length.toLocaleString()} shown of ${filteredIndex.totalCount.toLocaleString()} matching differences`);
    }
    lines.push(
      "pos\ttBase\trBase\tquality\ttype\tread",
      ...filtered.map(mm =>
        `${mm.type === "insertion" ? differenceLabel(mm) : mm.pos}\t${mm.tBase}\t${mm.rBase}\t${mm.quality >= 0 ? mm.quality : ""}\t${mm.type}\t${mm.readName}`
      ),
    );
    copySangerExport(doc, lines.join("\n")).then(() => {
      exportBtn.textContent = "Copied!";
      setTimeout(() => {
        exportBtn.textContent = filteredIndex.truncated
          ? "Copy shown TSV"
          : "Copy TSV";
      }, 1500);
    }).catch(() => {
      exportBtn.textContent = "Copy failed";
      setTimeout(() => {
        exportBtn.textContent = filteredIndex.truncated
          ? "Copy shown TSV"
          : "Copy TSV";
      }, 2000);
    });
  });

  // ── Open / close ───────────────────────────────────────────────────────────
  function open(): void {
    syncReadFilters();
    state.findPanelOpen = true;
    panel.removeAttribute("hidden");
    btn.classList.add("is-active");
    btn.setAttribute("aria-expanded", "true");
    refreshList();
    popover.open();
    // Prefer the first result, then fall back to the first filter when no
    // mismatch matches. Either path keeps focus inside the body-mounted dialog.
    panel.ownerDocument.defaultView?.requestAnimationFrame(() => {
      if (panel.hidden) return;
      const firstRow = listEl.querySelector<HTMLElement>(".molbio-smsa-find-row");
      (motifPane.hidden ? firstRow ?? focusableElementsWithin(panel)[0] : motifInput)?.focus({ preventScroll: true });
    });
  }

  function close(restoreFocus = true): void {
    popover.close();
    state.findPanelOpen = false;
    panel.setAttribute("hidden", "");
    btn.classList.remove("is-active");
    btn.setAttribute("aria-expanded", "false");
    if (restoreFocus) btn.focus({ preventScroll: true });
  }

  function toggle(): void {
    if (state.findPanelOpen) close(); else open();
  }

  btn.addEventListener("click", toggle);

  panel.addEventListener("keydown", (event: KeyboardEvent) => {
    if (!state.findPanelOpen) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    const currentRow = (event.target as HTMLElement | null)?.closest<HTMLElement>(".molbio-smsa-find-row");
    if (currentRow && filteredIndex.items.length > 0) {
      const currentIndex = Number(currentRow.dataset.filterIndex);
      let nextIndex: number | null = null;
      if (event.key === "ArrowDown") nextIndex = Math.min(filteredIndex.items.length - 1, currentIndex + 1);
      else if (event.key === "ArrowUp") nextIndex = Math.max(0, currentIndex - 1);
      else if (event.key === "Home") nextIndex = 0;
      else if (event.key === "End") nextIndex = filteredIndex.items.length - 1;
      if (nextIndex !== null) {
        event.preventDefault();
        focusedIndex = nextIndex;
        if (nextIndex * rowHeight < listEl.scrollTop) listEl.scrollTop = nextIndex * rowHeight;
        else if ((nextIndex + 1) * rowHeight > listEl.scrollTop + listEl.clientHeight) {
          listEl.scrollTop = (nextIndex + 1) * rowHeight - listEl.clientHeight;
        }
        renderWindow();
        listEl.querySelector<HTMLElement>(`.molbio-smsa-find-row[data-filter-index="${nextIndex}"]`)
          ?.focus({ preventScroll: true });
        return;
      }
    }
    trapDialogTabKey(event, panel);
  });

  // Open panel pre-filtered to a single read (called from read-details popover)
  function openForRead(readId: string): void {
    selectTab(false);
    state.filterReads = new Set([readId]);
    panel.querySelectorAll<HTMLInputElement>("input[data-read-id]").forEach(cb => {
      cb.checked = cb.dataset.readId === readId;
    });
    open();
  }

  return { open, close, toggle, openForRead, refresh: () => { syncReadFilters(); refreshList(); } };
}

// ─────────────────────────────────────────────────────────────────────────────
// Read-details popover helpers
// ─────────────────────────────────────────────────────────────────────────────

/** GC fraction of a DNA sequence, ignoring N bases. Returns NaN if sequence is empty. */
export function computeGCContent(seq: string): number {
  const upper = seq.toUpperCase();
  let gc = 0, total = 0;
  for (const ch of upper) {
    if (ch === "G" || ch === "C") { gc++; total++; }
    else if (ch === "A" || ch === "T") { total++; }
    // N bases excluded from denominator
  }
  return total === 0 ? NaN : gc / total;
}

/** Draw a per-base Phred quality bar chart onto `canvas`. */
function renderQualityHistogram(canvas: HTMLCanvasElement, quality: number[]): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  const hasData = quality.some(q => q >= 0);
  if (!hasData || quality.length === 0) {
    ctx.fillStyle = "rgba(128,128,128,0.2)";
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = "rgba(128,128,128,0.5)";
    ctx.font      = "11px sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("no quality data", w / 2, h / 2 + 3);
    return;
  }

  const MAX_Q   = 40;
  const barW    = Math.max(1, w / quality.length);

  for (let i = 0; i < quality.length; i++) {
    const q = quality[i];
    if (q < 0) continue;
    const ratio   = Math.min(q, MAX_Q) / MAX_Q;
    const barH    = Math.max(1, Math.round(ratio * h));
    const x       = Math.round(i * barW);
    // Colour: green (q≥30) → yellow (q≥20) → red (q<20)
    if (q >= 30) {
      ctx.fillStyle = "#27ae60";
    } else if (q >= 20) {
      ctx.fillStyle = "#e6a817";
    } else {
      ctx.fillStyle = "#c0392b";
    }
    ctx.fillRect(x, h - barH, Math.max(1, barW - 0.5), barH);
  }
}

/**
 * Create and show a lightweight read-details popover anchored to `anchor`.
 * Returns a `close()` callback.
 */
function renderReadDetailsPopover(
  anchor:  HTMLElement,
  read:    SangerRead,
  doc:     SangerMSADocument,
  state:   MSAViewState,
  rebuild: () => void,
  cleanups: (() => void)[],
): void {
  // ── Remove any existing open popover ────────────────────────────────────────
  document.querySelectorAll<HTMLElement>(".molbio-smsa-read-details-popover").forEach((el) => {
    const closeExisting = (el as HTMLElement & { __molbioClose?: (restoreFocus?: boolean) => void }).__molbioClose;
    if (closeExisting) closeExisting(false);
    else el.remove();
  });

  // ── Build popover ────────────────────────────────────────────────────────────
  const pop = document.createElement("div");
  const popId = `molbio-smsa-read-details-${++sangerMsaReadDetailsId}`;
  pop.id = popId;
  pop.className = "molbio-smsa-read-details-popover";
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", `Read details: ${read.name}`);
  pop.setAttribute("aria-modal", "false");

  // ── Helpers ──────────────────────────────────────────────────────────────────
  function addSection(label: string): HTMLElement {
    const sec = pop.createDiv({ cls: "molbio-smsa-popover-section-header" });
    sec.textContent = label;
    return sec;
  }

  function addFieldRow(label: string, value: string, valueClass?: string): void {
    const row = pop.createDiv({ cls: "molbio-smsa-popover-field-row" });
    row.createSpan({ cls: "molbio-smsa-popover-field-label", text: label });
    row.createSpan({
      cls:  `molbio-smsa-popover-field-value${valueClass ? ` ${valueClass}` : ""}`,
      text: value,
    });
  }

  // ── Header ───────────────────────────────────────────────────────────────────
  const header = pop.createDiv({ cls: "molbio-smsa-popover-header" });
  const titleEl = header.createSpan({
    cls:  "molbio-smsa-popover-title",
    text: read.name,
  });
  titleEl.dataset.fullText = read.name;

  const closeBtn = header.createEl("button", {
    cls:  "molbio-smsa-popover-close-btn",
    text: "✕",
    attr: { type: "button", "aria-label": "Close read details" },
  });
  setPassiveSangerHint(closeBtn, "Close");
  closeBtn.addEventListener("click", () => close(true));

  // ── Source ───────────────────────────────────────────────────────────────────
  addSection("Source");
  const srcPath = read.sourcePath ?? "(inline)";
  const srcExt  = srcPath.toLowerCase().endsWith(".ab1") || srcPath.toLowerCase().endsWith(".abi")
    ? ".ab1"
    : srcPath.toLowerCase().endsWith(".fasta") || srcPath.toLowerCase().endsWith(".fa")
      ? ".fasta"
      : srcPath === "(inline)"
        ? "inline"
        : "file";
  addFieldRow("Path:",   srcPath === "(inline)" ? "(inline sequence)" : srcPath.split(/[/\\]/).pop() ?? srcPath);
  addFieldRow("Format:", srcExt);

  // ── Sequence stats ───────────────────────────────────────────────────────────
  addSection("Sequence");
  addFieldRow("Length:", `${read.sequence.length.toLocaleString()} bp`);

  if (read.trace !== null) {
    const traceLen = read.trace.baseCalls?.length ?? 0;
    addFieldRow("Base calls:", traceLen > 0 ? traceLen.toLocaleString() : "—");
  }

  const meanQ = computeMeanQuality(read.quality);
  addFieldRow("Mean Phred:", meanQ !== null ? String(Math.round(meanQ)) : "—");

  const gc = computeGCContent(read.sequence);
  addFieldRow("GC content:", isNaN(gc) ? "—" : `${(gc * 100).toFixed(1)}%`);

  // ── Alignment stats ──────────────────────────────────────────────────────────
  const a = read.alignment;
  addSection("Alignment");

  if (a.templateStart > 0) {
    const confidence = alignmentConfidence(a);
    const nonEvidence = sangerReadNonEvidenceLabel(read, doc.template);
    if (a.placement) addFieldRow("Placement:", sangerPlacementLabel(a.placement, a.circularReferenceLength),
      a.placement.status === "ambiguous" ? "is-yellow" : undefined);
    const selfConsensus = !nonEvidence && isSelfConsensusRead(doc, read);
    addFieldRow(
      "Status:",
      nonEvidence || (selfConsensus ? SELF_CONSENSUS_LABEL : confidence === "accepted" ? "Accepted" : confidence === "weak" ? "Weak" : "Does not align"),
      nonEvidence || selfConsensus ? undefined : confidence === "accepted" ? "is-green" : confidence === "weak" ? "is-yellow" : "is-red",
    );
    addFieldRow(doc.options.consensusOnly ? "Alignment columns:" : "Template range:", formatReadRange(read, doc.template));
    const readLen = a.alignedRead.replace(/-/g, "").length;
    addFieldRow("Aligned read bases:", `${readLen} of ${read.trimSource?.sequence.length ?? read.sequence.length} bp`);
    addFieldRow("Strand:", read.strand === -1 ? "− (rev-comp)" : "+ (forward)");

    const displayIdentity = readDisplayIdentity(read);
    const idVariant = alignmentIdentityColorVariant({ ...a, pairwiseIdentity: displayIdentity });
    addFieldRow(doc.options.consensusOnly ? "Identity against consensus:" : "Pairwise identity:", formatIdentityPct(displayIdentity));
    pop.lastElementChild!.querySelector<HTMLElement>(".molbio-smsa-popover-field-value")
      ?.classList.add(`is-${idVariant}`);
    addFieldRow(
      "Normalized score:",
      Number.isFinite(a.normalizedScore) ? `${((a.normalizedScore ?? 0) * 100).toFixed(1)}%` : "—",
    );
    addFieldRow(
      "Raw call coverage:",
      `${a.alignedReadBases}/${a.coverageReadLength ?? read.sequence.length} bp (${formatReadCoveragePct(a)})`,
      hasSufficientReadCoverage(a) ? "is-green" : "is-red",
    );
    if (!hasSufficientReadCoverage(a)) {
      addFieldRow(
        "Confirmation:",
        "Insufficient aligned coverage",
        "is-red",
      );
    }

    const mmCount = readDifferenceCount(read);
    const mmRow = pop.createDiv({ cls: "molbio-smsa-popover-field-row" });
    mmRow.createSpan({ cls: "molbio-smsa-popover-field-label", text: "Differences:" });
    const mmValueEl = mmRow.createSpan({ cls: "molbio-smsa-popover-field-value" });
    if (mmCount > 0 && state.openFindPanelForRead) {
      const mmLink = mmValueEl.createEl("button", {
        cls:  "molbio-smsa-popover-mm-link",
        text: String(mmCount),
        attr: {
          type: "button",
          "aria-label": `Open Find panel for ${mmCount} difference${mmCount === 1 ? "" : "s"} in ${read.name}`,
        },
      });
      setPassiveSangerHint(mmLink, "Open Find panel filtered to this read");
      mmLink.addEventListener("click", () => {
        close(false);
        state.openFindPanelForRead!(read.id);
      });
    } else {
      mmValueEl.textContent = String(mmCount);
    }
  } else {
    addFieldRow("Aligned:", "unaligned");
  }

  // ── Quality histogram ─────────────────────────────────────────────────────────
  addSection("Quality histogram");
  const histWrap = pop.createDiv({ cls: "molbio-smsa-quality-histogram-wrap" });
  const canvas = histWrap.createEl("canvas", {
    cls:  "molbio-smsa-quality-histogram",
    attr: { "aria-label": "Per-base Phred quality bar chart", role: "img" },
  });
  canvas.width  = 280;
  canvas.height = 60;
  renderQualityHistogram(canvas, read.quality);

  // ── Actions footer ───────────────────────────────────────────────────────────
  const footer = pop.createDiv({ cls: "molbio-smsa-popover-footer" });

  const flipBtn = footer.createEl("button", {
    cls:  "molbio-smsa-popover-action-btn",
    text: `Flip strand (${read.strand === 1 ? "→ rev-comp" : "→ forward"})`,
    attr: { type: "button" },
  });
  setPassiveSangerHint(flipBtn, "Reverse-complement this read and re-align");
  flipBtn.addEventListener("click", () => {
    close(false);
    const flipped = flipReadStrand(read, doc.template);
    // Mutate the read in-place so the existing read reference (tracked in doc) updates
    Object.assign(read, flipped);
    invalidateEnrichedMismatchCache(read);
    state.persistManualOffsets?.(true);
    rebuild();
    focusReadControlAfterRebuild(state, read.id, ".molbio-smsa-info-btn");
  });

  if (state.duplicateRead) {
    const duplicateBtn = document.createElement("button");
    duplicateBtn.type = "button";
    duplicateBtn.className = "molbio-smsa-popover-action-btn molbio-smsa-duplicate-btn";
    duplicateBtn.setAttribute("aria-label", `Duplicate read ${read.name}`);
    setPassiveSangerHint(duplicateBtn, "Duplicate read");
    duplicateBtn.textContent = "Duplicate read";
    footer.appendChild(duplicateBtn);
    duplicateBtn.addEventListener("click", viewAction("Duplicate read", async () => {
      if (duplicateBtn.disabled) return;
      duplicateBtn.disabled = true;
      try { await state.duplicateRead?.(read); }
      catch (error) { notify.error("Duplicating read", error); }
      finally { duplicateBtn.disabled = false; }
    }));
  }

  const copyBtn = footer.createEl("button", {
    cls:  "molbio-smsa-popover-action-btn is-secondary",
    text: "Copy sequence",
    attr: { type: "button" },
  });
  setPassiveSangerHint(copyBtn, "Copy trimmed read sequence to clipboard as FASTA");
  copyBtn.addEventListener("click", () => {
    const fasta = `>${read.name}\n${read.sequence}`;
    copySangerExport(doc, fasta).then(() => {
      copyBtn.textContent = "Copied!";
      setTimeout(() => { copyBtn.textContent = "Copy sequence"; }, 1500);
    }).catch(() => {
      copyBtn.textContent = "Copy failed";
      setTimeout(() => { copyBtn.textContent = "Copy sequence"; }, 2000);
    });
  });

  // ── Position and show ────────────────────────────────────────────────────────
  document.body.appendChild(pop);
  positionFixedPopover(anchor, pop, 320);
  const updatePopoverPosition = (): void => {
    if (pop.isConnected) positionFixedPopover(anchor, pop, 320);
  };
  window.addEventListener("resize", updatePopoverPosition);
  window.addEventListener("scroll", updatePopoverPosition, true);

  // ── Close logic ──────────────────────────────────────────────────────────────
  function close(restoreFocus = true): void {
    pop.remove();
    document.removeEventListener("mousedown", onOutside);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("resize", updatePopoverPosition);
    window.removeEventListener("scroll", updatePopoverPosition, true);
    anchor.setAttribute("aria-expanded", "false");
    anchor.removeAttribute("aria-controls");
    if (restoreFocus && anchor.isConnected) anchor.focus({ preventScroll: true });
  }

  function onOutside(e: MouseEvent): void {
    if (!pop.contains(e.target as Node) && e.target !== anchor) {
      close(true);
    }
  }

  function onKey(e: KeyboardEvent): void {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close(true);
      return;
    }
    trapDialogTabKey(e, pop);
  }

  document.addEventListener("mousedown", onOutside);
  document.addEventListener("keydown", onKey, { capture: true });
  cleanups.push(() => close(false));
  (pop as HTMLElement & { __molbioClose?: (restoreFocus?: boolean) => void }).__molbioClose = close;

  anchor.setAttribute("aria-expanded", "true");
  anchor.setAttribute("aria-controls", popId);
  closeBtn.focus();
}

// ─────────────────────────────────────────────────────────────────────────────
// Template track
// ─────────────────────────────────────────────────────────────────────────────

function renderTemplateTrack(
  parent: HTMLElement,
  doc:    SangerMSADocument,
  cw:     number,
  state:  MSAViewState,
  cleanups?: (() => void)[],
): void {
  const track = parent.createDiv({ cls: "molbio-smsa-track molbio-smsa-template-track" });
  // min-width ensures the track (containing block for sticky panel) spans the full
  // content width even though it's a block-displayed flex container.
  track.style.minWidth = trackMinWidth(cw);

  // Non-interactive spacer: keeps read/template rails aligned without implying a drag/status control.
  track.createDiv({
    cls:  "molbio-smsa-drag-handle is-template-spacer",
    attr: { "aria-hidden": "true" },
  });

  // Left sticky panel
  const panel = track.createDiv({ cls: "molbio-smsa-name-panel is-template" });
  panel.createSpan({ cls: "molbio-smsa-template-label", text: "Template" });
  const templateNameEl = panel.createEl("small", {
    cls:  "molbio-smsa-template-name",
    text: doc.template.name,
  });
  templateNameEl.dataset.fullText = doc.template.name;
  setPassiveSangerHint(templateNameEl, doc.template.name);

  // Right seq area (inner container at content width).
  // flex inline overrides the CSS `flex:1; min-width:0` shorthand so the track
  // expands to full content width — required for position:sticky on the name
  // panel to have a wide enough containing block for left-stick to work.
  const seqWrap = track.createDiv({ cls: "molbio-smsa-seq-wrap" });
  seqWrap.style.flex = `0 0 ${cw}px`;
  const seqArea = seqWrap.createDiv({ cls: "molbio-smsa-seq-area" });
  seqArea.style.width = `${cw}px`;

  (parent as ViewerBody).__refreshMismatchDensity = renderTemplateOverviewStrip(seqArea, doc, state.cellPx);

  // Position ruler (major every 10, minor every 5)
  renderRuler(seqArea, doc.template.sequence.length, state.cellPx, state);

  // AA translation strip: rendered between ruler and features
  if (state.translationFrame !== "off") {
    seqArea.appendChild(buildTranslationLane(doc.template.sequence, state.translationFrame, state.cellPx, "Template", undefined, doc.template.sequence.length, state));
  }

  // Expose a rebuild fn so header frame-selector chips can swap the strip
  (parent as ViewerBody).__rebuildTranslation = () => {
    // Only the frame strip is a direct child; CDS rows live in a feature lane.
    const old = seqArea.querySelector<HTMLElement>(":scope > .molbio-smsa-translation-lane");
    if (old) {
      disposeVirtualReferenceLanesIn(old);
      old.remove();
    }
    if (state.translationFrame === "off") {
      state.selectedSourceCodon = null;
    }
    if (state.translationFrame !== "off") {
      // Find the feature lane (or template base row) to insert before
      const featureLane = seqArea.querySelector(".molbio-smsa-feature-lane");
      const baseRow = seqArea.querySelector(".molbio-smsa-base-row.is-template");
      const insertBefore = featureLane ?? baseRow ?? null;
      const strip = buildTranslationLane(doc.template.sequence, state.translationFrame, state.cellPx, "Template", undefined, doc.template.sequence.length, state);
      if (insertBefore) {
        seqArea.insertBefore(strip, insertBefore);
      } else {
        seqArea.appendChild(strip);
      }
    }
    syncSangerSourceCodonSelection(parent, state);
  };

  // Feature lane
  renderTemplateFeatureLanes(seqArea, doc.template, state, cleanups);

  // Template base row
  renderTemplateBaseRow(seqArea, doc.template.sequence, state);
}

function renderTemplateOverviewStrip(parent: HTMLElement, doc: SangerMSADocument, cellPx = BASE_CELL_PX): (() => void) | undefined {
  const template = doc.template;
  const templateLen = template.sequence.length;
  const overview = parent.createDiv({
    cls: "molbio-smsa-template-overview molbio-smsa-template-overview-strip",
    attr: {
      "aria-hidden": "true",
    },
  });
  setPassiveSangerHint(overview, "Template overview: features and mismatch density");
  overview.style.width = `${templateLen * cellPx}px`;
  if (templateLen === 0) return;

  const featureLayer = overview.createDiv({ cls: "molbio-smsa-template-overview-feature-layer" });
  for (const feature of template.features) {
    for (const featureSeg of buildTemplateFeatureSegments(feature, templateLen, cellPx)) {
      const segmentEl = featureLayer.createDiv({
        cls: "molbio-smsa-template-overview-feature",
        attr: {
          "data-name": feature.name,
          "data-start": String(featureSeg.start),
          "data-end": String(featureSeg.end),
        },
      });
      segmentEl.dataset.featureLayer = isPrimerTemplateFeature(feature) ? "primers" : "annotations";
      setPassiveSangerHint(segmentEl, `${feature.name} · ${featureSeg.start}-${featureSeg.end} · ${feature.kind}`);
      segmentEl.style.left = `${featureSeg.leftPx}px`;
      segmentEl.style.width = `${Math.max(2, featureSeg.widthPx)}px`;
    }
  }

  const mismatchLayer = overview.createDiv({ cls: "molbio-smsa-template-overview-mismatch-layer" });
  const refresh = () => {
    mismatchLayer.replaceChildren();
    const mismatchPositions = (function* (): Generator<number> {
      for (const read of independentSangerReads(sangerObservationReads(doc))) yield* (read.alignment?.mismatchPositions ?? []);
    })();
    const densityBins = buildMismatchDensityBins(mismatchPositions, templateLen, 240);
    for (const bin of densityBins) {
      const seg = mismatchLayer.createDiv({
        cls: `molbio-smsa-template-overview-mismatch is-${bin.level}`,
        attr: {
          "data-count": String(bin.count),
        },
      });
      seg.style.left = `${bin.startFrac * templateLen * cellPx}px`;
      seg.style.width = `${Math.max(2, (bin.endFrac - bin.startFrac) * templateLen * cellPx)}px`;
    }
  };
  refresh();
  return refresh;
}

function renderRuler(
  parent: HTMLElement,
  templateLen: number,
  cellPx = BASE_CELL_PX,
  state?: Pick<MSAViewState, "virtualReferenceLanes" | "bodyEl" | "cellPx">,
): void {
  const ruler = parent.createDiv({ cls: "molbio-smsa-ruler" });
  ruler.style.height = `${RULER_HEIGHT}px`;
  const laneWidth = templateLen * cellPx;
  ruler.style.width  = `${laneWidth}px`;

  const appendTicks = (startPos: number, endPos: number): void => {
    const doc = ruler.ownerDocument;
    const frag = doc.createDocumentFragment();
    const firstTick = Math.max(5, Math.ceil(startPos / 5) * 5);
    for (let pos = firstTick; pos <= endPos; pos += 5) {
      const isMajor = pos % 10 === 0;
      const x = templatePosToX(pos, cellPx);
      const tick = doc.createElement("div");
      tick.className = `molbio-smsa-tick${isMajor ? " is-major" : ""}`;
      tick.style.left = `${x}px`;
      if (isMajor) {
        const label = doc.createElement("span");
        label.className = "molbio-smsa-tick-label";
        label.textContent = String(pos);
        tick.appendChild(label);
      }
      frag.appendChild(tick);
    }
    ruler.replaceChildren(frag);
  };

  if (templateLen > SANGER_LONG_TEMPLATE_WINDOW_THRESHOLD && state) {
    let lastWindowKey = "";
    registerVirtualReferenceLane(state, ruler, laneWidth, (win) => {
      const startPos = Math.max(1, win.startCol + 1);
      const endPos = Math.min(templateLen, win.endCol);
      const key = `${startPos}:${endPos}`;
      if (key === lastWindowKey) return;
      lastWindowKey = key;
      appendTicks(startPos, endPos);
    });
    return;
  }

  appendTicks(1, templateLen);
}

// ─────────────────────────────────────────────────────────────────────────────
// AA translation strip
// ─────────────────────────────────────────────────────────────────────────────

type AAGroup = "hydrophobic" | "polar" | "charged-pos" | "charged-neg" | "special" | "stop";

function aaGroup(aa: string): AAGroup {
  if (aa === "*") return "stop";
  if ("AVLIMFWP".includes(aa))  return "hydrophobic";
  if ("STNQYC".includes(aa))    return "polar";
  if ("KRH".includes(aa))       return "charged-pos";
  if ("DE".includes(aa))        return "charged-neg";
  return "special"; // G + X (ambiguous)
}

function buildTranslationLane(
  seq: string,
  frame: Exclude<TranslationFrame, "off">,
  cellPx = BASE_CELL_PX,
  sourceName = "Template",
  baseColumns?: number[],
  referenceLength = seq.length,
  state?: Pick<MSAViewState, "virtualReferenceLanes" | "bodyEl" | "cellPx" | "selectedSourceCodon">,
): HTMLElement {
  const lane = document.createElement("div");
  lane.className = "molbio-smsa-translation-lane";
  lane.setAttribute("role", "group");
  addPassiveSangerMsaRegionLabel(
    lane,
    frame === "all" ? `${sourceName} translation, all frames` : `${sourceName} translation, frame ${Number(frame) > 0 ? "+" : ""}${frame}`,
  );
  lane.style.height   = `${AA_STRIP_HEIGHT}px`;
  const laneWidth = referenceLength * cellPx;
  lane.style.width    = `${laneWidth}px`;

  const frames: Array<Exclude<TranslationFrame, "all" | "off">> =
    frame === "all"
      ? [1, 2, 3, -1, -2, -3]
      : [frame];

  // For "all" mode, stack 6 strips (each 16px); otherwise single strip
  const ALL_STRIP_H = 16;
  const stripH = frame === "all" ? ALL_STRIP_H : AA_STRIP_HEIGHT;
  if (frame === "all") {
    lane.style.height = `${ALL_STRIP_H * 6}px`;
  }

  const computedFrames = frames.map((f, fi) => {
    const codons = translateTemplate(seq, f).map((codon) => {
      if (!baseColumns) return codon;
      const sourceColumns = codon.sourceColumns!.map((pos) => baseColumns[pos - 1]);
      return { ...codon, sourceColumns, start: Math.min(...sourceColumns), end: Math.max(...sourceColumns) };
    });
    return { f, fi, codons, yOffset: frame === "all" ? fi * stripH : 0, isReverse: f < 0 };
  });

  const renderCodonRange = (minStartCol1: number, maxEndCol1: number): void => {
    const focusSnapshot = captureCodonLaneFocus(lane);
    const frag = lane.ownerDocument.createDocumentFragment();
    const sel = state?.selectedSourceCodon;
    for (const { f, fi, codons, yOffset, isReverse } of computedFrames) {
      for (const codon of codons) {
        if (codon.end < minStartCol1 || codon.start > maxEndCol1) continue;
        const sourceColumns = sangerCodonSourceColumns(codon);
        const x = templatePosToX(codon.start, cellPx);
        const w = (codon.end - codon.start + 1) * cellPx;

        const cell = document.createElement("div");
        const isSelected = Boolean(
          sel && sel.laneId === "template" && sel.start === codon.start && sel.end === codon.end && sel.frame === f,
        );
        cell.className = `molbio-smsa-aa-codon molbio-smsa-aa-${aaGroup(codon.aa)}${isReverse ? " is-reverse" : ""}${isSelected ? " is-source-codon" : ""}`;
        cell.style.left   = `${x}px`;
        cell.style.top    = `${yOffset}px`;
        cell.style.width  = `${w}px`;
        cell.style.height = `${Math.max(stripH - 1, 4)}px`;
        cell.dataset.codonStart = String(codon.start);
        cell.dataset.codonEnd = String(codon.end);
        cell.dataset.frame = String(f);
        cell.dataset.codon = codon.codon;
        cell.dataset.aa = codon.aa;
        cell.dataset.sourceColumns = sourceColumns.join(",");
        cell.dataset.translationLaneId = "template";
        cell.dataset.sourceKind = "template";
        cell.dataset.rovingRow = String(fi);
        cell.setAttribute("role", "button");
        cell.tabIndex = -1;
        if (isSelected) cell.setAttribute("aria-current", "true");

        if (codon.isStop) {
          const stopLabel = document.createElement("span");
          stopLabel.className = "molbio-smsa-aa-stop-label";
          stopLabel.textContent = "STOP";
          cell.appendChild(stopLabel);
        } else {
          const letterEl = document.createElement("span");
          letterEl.className = "molbio-smsa-aa-letter";
          letterEl.textContent = codon.aa;
          cell.appendChild(letterEl);
        }

        const aaFull = AA_THREE_LETTER[codon.aa] ?? codon.aa;
        const sourceLabel = sangerSourceColumnsLabel(sourceColumns, codon.start, codon.end);
        setPassiveSangerAaCodonLabel(
          cell,
          `Highlight source codon ${codon.codon} to ${codon.aa} (${aaFull}) at template ${sourceLabel}, frame ${f > 0 ? "+" : ""}${f}`,
        );

        frag.appendChild(cell);
      }
    }
    lane.replaceChildren(frag);
    restoreCodonLaneFocus(lane, focusSnapshot);
  };

  if (referenceLength > SANGER_LONG_TEMPLATE_WINDOW_THRESHOLD && state) {
    let lastWindowKey = "";
    registerVirtualReferenceLane(state, lane, laneWidth, (win) => {
      const startPos = Math.max(1, win.startCol + 1);
      const endPos = Math.min(referenceLength, win.endCol);
      const key = `${startPos}:${endPos}`;
      if (key === lastWindowKey) return;
      lastWindowKey = key;
      renderCodonRange(startPos, endPos);
    });
    return lane;
  }

  renderCodonRange(1, referenceLength);

  return lane;
}

// ─────────────────────────────────────────────────────────────────────────────
// Custom translation lanes
//
// Each custom lane is its own track row (mirroring the template-track shell)
// with a sticky left name panel + a seq area containing codon cells positioned
// at template coordinates. The × close button removes the lane from
// doc.options.customTranslations and triggers a re-render of just the lanes.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Render all custom translation lanes into the body, anchored after the
 * template track. Iterates `doc.options.customTranslations` (default `[]`).
 */
function renderCustomTranslationLanes(
  parent: HTMLElement,
  doc:    SangerMSADocument,
  cw:     number,
  cellPx = BASE_CELL_PX,
  state?: Pick<MSAViewState, "virtualReferenceLanes" | "bodyEl" | "cellPx" | "selectedSourceCodon">,
): void {
  const lanes = doc.options.customTranslations;
  if (!lanes || lanes.length === 0) return;

  for (const lane of lanes) {
    const resolved = resolveCustomTranslationLane(doc, lane);
    const trackEl  = buildCustomTranslationTrack(resolved, doc, cw, parent, cellPx, state);
    parent.appendChild(trackEl);
  }
}

/**
 * Build a single custom-translation-lane track element. Mirrors the template
 * track shell: drag-handle spacer + sticky name panel + seq area containing
 * codon cells. Adds a × close button that mutates doc.options.customTranslations
 * and rebuilds the custom lanes in place.
 */
function buildCustomTranslationTrack(
  resolved: ResolvedCustomLane,
  doc:      SangerMSADocument,
  cw:       number,
  body:     HTMLElement,
  cellPx = BASE_CELL_PX,
  state?: Pick<MSAViewState, "virtualReferenceLanes" | "bodyEl" | "cellPx" | "selectedSourceCodon">,
): HTMLElement {
  const track = document.createElement("div");
  track.className = "molbio-smsa-track molbio-smsa-custom-translation-track";
  track.dataset.customLaneId = resolved.lane.id;
  track.style.minWidth = trackMinWidth(cw);

  // Non-interactive spacer: translation lanes follow the template and are not draggable.
  const handle = document.createElement("div");
  handle.className = "molbio-smsa-drag-handle is-template-spacer";
  handle.setAttribute("aria-hidden", "true");
  track.appendChild(handle);

  // ── Left sticky name panel ────────────────────────────────────────────────
  const panel = document.createElement("div");
  panel.className = "molbio-smsa-name-panel is-custom-translation";
  track.appendChild(panel);

  const labelText = document.createElement("span");
  labelText.className = "molbio-smsa-template-label molbio-smsa-custom-translation-label";
  labelText.id = `molbio-smsa-custom-translation-label-${++sangerMsaRegionLabelId}`;
  // A user-supplied label is the lane's identity, not hidden metadata. Show it
  // in the sticky rail and retain the generic fallback for unlabeled lanes.
  labelText.textContent = resolved.lane.label?.trim() || "Translation";
  setPassiveSangerHint(labelText, resolved.displayLabel);
  panel.appendChild(labelText);

  const sourceLine = document.createElement("small");
  sourceLine.className = "molbio-smsa-template-name molbio-smsa-custom-translation-source";
  sourceLine.textContent = resolved.sourceTag;
  sourceLine.dataset.fullText = resolved.displayLabel;
  panel.appendChild(sourceLine);

  const rangeLine = document.createElement("small");
  rangeLine.className = "molbio-smsa-custom-translation-range";
  const frame = resolved.lane.frame ?? 1;
  rangeLine.textContent = `${resolved.effectiveStartBp}–${resolved.effectiveEndBp} · frame ${Number(frame) > 0 ? "+" : ""}${frame}`;
  panel.appendChild(rangeLine);

  // Close (×) button
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "molbio-smsa-custom-translation-close";
  closeBtn.setAttribute("aria-label", `Remove custom translation lane "${resolved.displayLabel}"`);
  setPassiveSangerHint(closeBtn, "Remove this translation lane");
  closeBtn.textContent = "×";
  closeBtn.addEventListener("click", (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // Mutate doc.options.customTranslations
    // in memory, rebuild lanes optimistically, THEN persist back to the
    // codeblock YAML so the lane stays removed across re-renders. Persist
    // runs async — we don't block the optimistic UI on disk I/O, but we
    // do notify on failure so the user knows the lane will be back on
    // next open.
    const arr = doc.options.customTranslations;
    const idx = arr.findIndex(l => l.id === resolved.lane.id);
    if (idx < 0) return;
    arr.splice(idx, 1);
    const rebuildFn = (body as ViewerBody).__rebuildCustomTranslations;
    if (rebuildFn) rebuildFn();
    const persistFn = (body as ViewerBody).__persistCustomTranslations;
    if (!persistFn) return;
    void persistFn().catch((err) => {
      notify.error(
        "Could not save the lane removal. It will reappear when you reopen the alignment.",
        err,
      );
    });
  });
  panel.appendChild(closeBtn);

  // ── Right seq area ────────────────────────────────────────────────────────
  const seqWrap = document.createElement("div");
  seqWrap.className = "molbio-smsa-seq-wrap";
  seqWrap.style.flex = `0 0 ${cw}px`;
  track.appendChild(seqWrap);

  const seqArea = document.createElement("div");
  seqArea.className = "molbio-smsa-seq-area";
  seqArea.style.width = `${cw}px`;
  seqWrap.appendChild(seqArea);

  const templateLen = doc.template.sequence.length;
  const laneWidth = templateLen * cellPx;
  const lane = document.createElement("div");
  lane.className = "molbio-smsa-translation-lane molbio-smsa-custom-translation-lane";
  lane.setAttribute("role", "group");
  lane.setAttribute("aria-labelledby", labelText.id);
  lane.style.height   = `${AA_STRIP_HEIGHT}px`;
  lane.style.width    = `${laneWidth}px`;
  seqArea.appendChild(lane);

  if (resolved.error || resolved.codons.length === 0) {
    const empty = document.createElement("span");
    empty.className = "molbio-smsa-custom-translation-empty";
    empty.textContent =
      resolved.error === "missing-read"   ? "(read not found)" :
      resolved.error === "out-of-range"   ? "(out of template range)" :
      resolved.error === "consensus-no-reads" ? "(no reads — consensus unavailable)" :
      "(no codons in region)";
    empty.style.left = `${templatePosToX(resolved.effectiveStartBp, cellPx)}px`;
    lane.appendChild(empty);
    return track;
  }

  const codonFootprints = resolved.codons.map((codon, index) => {
    const sourceColumns = sangerCodonSourceColumns(codon);
    // Non-adjacent source columns (including an origin crossing) must not
    // paint unrelated bases between their minimum and maximum coordinates.
    const footprints: number[][] = [];
    for (const column of [...new Set(sourceColumns)]) {
      const previous = footprints[footprints.length - 1];
      if (previous && column === previous[previous.length - 1] + 1) previous.push(column);
      else footprints.push([column]);
    }
    return { index, codon, sourceColumns, footprints };
  });

  const renderCustomRange = (minStartCol1: number, maxEndCol1: number): void => {
    const focusSnapshot = captureCodonLaneFocus(lane);
    const frag = lane.ownerDocument.createDocumentFragment();
    const sel = state?.selectedSourceCodon;
    for (const { index, codon, sourceColumns, footprints } of codonFootprints) {
      for (const footprint of footprints) {
        const footStart = footprint[0];
        const footEnd = footprint[footprint.length - 1];
        if (footEnd < minStartCol1 || footStart > maxEndCol1) continue;
        const x = templatePosToX(footStart, cellPx);
        const w = footprint.length * cellPx;

        const cell = document.createElement("div");
        const isSelected = Boolean(
          sel
          && sel.laneId === resolved.lane.id
          && sel.start === codon.start
          && sel.end === codon.end
          && sel.frame === (resolved.lane.frame ?? 1),
        );
        cell.className = `molbio-smsa-aa-codon molbio-smsa-aa-${aaGroup(codon.aa)}${(resolved.lane.frame ?? 1) < 0 ? " is-reverse" : ""}${isSelected ? " is-source-codon" : ""}`;
        cell.style.left   = `${x}px`;
        cell.style.width  = `${w}px`;
        cell.style.height = `${Math.max(AA_STRIP_HEIGHT - 1, 4)}px`;
        cell.dataset.footprintStart = String(footStart);
        cell.dataset.codonIndex = String(index);
        cell.dataset.codonStart = String(codon.start);
        cell.dataset.codonEnd = String(codon.end);
        cell.dataset.frame = String(resolved.lane.frame ?? 1);
        cell.dataset.codon = codon.codon;
        cell.dataset.aa = codon.aa;
        cell.dataset.sourceColumns = sourceColumns.join(",");
        cell.dataset.translationLaneId = resolved.lane.id;
        cell.dataset.customLaneId = resolved.lane.id;
        cell.dataset.sourceKind = "custom";
        cell.dataset.rovingRow = "0";
        cell.setAttribute("role", "button");
        cell.tabIndex = -1;
        if (isSelected) cell.setAttribute("aria-current", "true");

        if (codon.isStop) {
          const stopLabel = document.createElement("span");
          stopLabel.className = "molbio-smsa-aa-stop-label";
          stopLabel.textContent = "STOP";
          cell.appendChild(stopLabel);
        } else {
          const letterEl = document.createElement("span");
          letterEl.className = "molbio-smsa-aa-letter";
          letterEl.textContent = codon.aa;
          cell.appendChild(letterEl);
        }

        const aaFull = AA_THREE_LETTER[codon.aa] ?? codon.aa;
        const sourceLabel = sangerSourceColumnsLabel(sourceColumns, codon.start, codon.end);
        setPassiveSangerAaCodonLabel(
          cell,
          `Highlight source codon ${codon.codon} to ${codon.aa} (${aaFull}) at template ${sourceLabel}, ${resolved.sourceTag}, frame ${frame > 0 ? "+" : ""}${frame}`,
        );

        frag.appendChild(cell);
      }
    }
    lane.replaceChildren(frag);
    restoreCodonLaneFocus(lane, focusSnapshot);
  };

  if (templateLen > SANGER_LONG_TEMPLATE_WINDOW_THRESHOLD && state) {
    let lastWindowKey = "";
    registerVirtualReferenceLane(state, lane, laneWidth, (win) => {
      const startPos = Math.max(1, win.startCol + 1);
      const endPos = Math.min(templateLen, win.endCol);
      const key = `${startPos}:${endPos}`;
      if (key === lastWindowKey) return;
      lastWindowKey = key;
      renderCustomRange(startPos, endPos);
    });
    return track;
  }

  renderCustomRange(1, templateLen);

  return track;
}

// ─────────────────────────────────────────────────────────────────────────────
// Add-lane drag-pick wiring
//
// When state.addLaneMode is on, a click-and-drag on any source row's
// seq-area enters region-selection mode. On mouseup with a min 10px drag
// distance, the AddTranslationLaneModal opens prefilled with the dragged
// range. A drag < 10px is treated as a misclick and dismissed silently
// (so single clicks don't open a modal). The overlay visualizes the
// selected range as a semitransparent rectangle that follows the cursor.
// ─────────────────────────────────────────────────────────────────────────────

/** Min drag distance (px) before a click is treated as a region selection. */
export const ADD_LANE_MIN_DRAG_PX = 10;

/** Identify which source row (if any) a DOM event landed in. */
export interface AddLaneDragTarget {
  sourceKind: "template" | "consensus" | "read";
  /** Index into `doc.reads` when sourceKind === "read"; undefined otherwise. */
  sourceIndex?: number;
  sourceReadId?: string;
  /** The track element whose seq-area is the drag container. */
  trackEl: HTMLElement;
  /** The seq-area element where the overlay rect should live. */
  seqAreaEl: HTMLElement;
}

/**
 * Walk up from the event target to find the nearest source-row track and
 * return its kind. Returns null if the click landed outside any track
 * (e.g. on the name panel, scrollbar, header).
 *
 * Pure-DOM helper — exported for tests to call with a synthetic JSDOM tree.
 */
export function resolveAddLaneDragTarget(
  el: HTMLElement | null,
  reads: ReadonlyArray<{ id: string }>,
): AddLaneDragTarget | null {
  if (!el) return null;
  // Don't pick on the name panel — that's the sticky label/close-button column
  if (el.closest(".molbio-smsa-name-panel")) return null;
  // Don't pick on the drag handle (read reposition)
  if (el.closest(".molbio-smsa-drag-handle")) return null;

  // Look for the nearest source-track parent
  const trackEl = el.closest<HTMLElement>(
    ".molbio-smsa-template-track, .molbio-smsa-consensus-track, .molbio-smsa-read-track",
  );
  if (!trackEl) return null;
  const seqAreaEl = trackEl.querySelector<HTMLElement>(".molbio-smsa-seq-area");
  if (!seqAreaEl) return null;

  if (trackEl.classList.contains("molbio-smsa-template-track")) {
    return { sourceKind: "template", trackEl, seqAreaEl };
  }
  if (trackEl.classList.contains("molbio-smsa-consensus-track")) {
    return { sourceKind: "consensus", trackEl, seqAreaEl };
  }
  if (trackEl.classList.contains("molbio-smsa-read-track")) {
    const id = trackEl.dataset.readId;
    if (!id) return null;
    const idx = reads.findIndex(r => r.id === id);
    if (idx < 0) return null;
    return { sourceKind: "read", sourceIndex: idx, sourceReadId: id, trackEl, seqAreaEl };
  }
  return null;
}

/**
 * Convert a pageX coordinate to a 1-based template bp position relative to
 * the seq-area's content. Clamps to [1, maxBp]. Pure helper for tests.
 *
 * `seqAreaLeft` is `seqAreaEl.getBoundingClientRect().left` at drag time;
 * we accept it as a parameter so jsdom tests (which don't have real layout)
 * can pass deterministic values.
 */
export function pageXToTemplateBp(
  pageX: number,
  seqAreaLeft: number,
  maxBp: number,
  cellPx = BASE_CELL_PX,
): number {
  const offsetX = Math.max(0, pageX - seqAreaLeft);
  const bp = Math.floor(offsetX / cellPx) + 1;
  return Math.max(1, Math.min(maxBp, bp));
}

/**
 * Build the human-readable display name shown in the modal's Source field.
 * Pure helper for tests.
 */
export function buildSourceDisplayName(
  target: AddLaneDragTarget,
  doc: SangerMSADocument,
): string {
  if (target.sourceKind === "template") {
    return doc.options.consensusOnly ? "Consensus" : `Template (${doc.template.name})`;
  }
  if (target.sourceKind === "consensus") {
    return "Consensus";
  }
  // read
  const idx = target.sourceReadId == null ? target.sourceIndex ?? 0 : doc.reads.findIndex(read => read.id === target.sourceReadId);
  const read = doc.reads[idx];
  if (!read) return `Read ${idx + 1}`;
  return `Read ${idx + 1}: ${read.name}`;
}

/**
 * Wire body-level pointerdown / pointermove / pointerup listeners that
 * implement the add-lane drag-pick. The listeners no-op unless
 * state.addLaneMode is true, so they're safe to leave attached for the
 * lifetime of the viewer. Cleanups remove them on viewer teardown.
 */
function wireAddLaneDragSelection(
  body:     HTMLElement,
  doc:      SangerMSADocument,
  state:    MSAViewState,
  cleanups: (() => void)[],
  app?:     App,
): void {
  let dragStartX        = -1;
  let dragStartTarget:  AddLaneDragTarget | null = null;
  let dragStartBp       = -1;
  let dragOverlay:      HTMLElement | null = null;
  let isDragging        = false;
  let activePointerId:  number | null = null;

  function clearOverlay(): void {
    const pointerId = activePointerId;
    activePointerId = null;
    if (pointerId !== null) {
      try {
        if (body.hasPointerCapture?.(pointerId)) body.releasePointerCapture(pointerId);
      } catch {
        // Pointer capture may already be gone after a platform cancellation.
      }
    }
    if (dragOverlay && dragOverlay.parentNode) dragOverlay.remove();
    dragOverlay = null;
    isDragging = false;
    dragStartX = -1;
    dragStartTarget = null;
    dragStartBp = -1;
  }

  function onPointerDown(e: PointerEvent): void {
    if (!state.addLaneMode) return;
    if (e.button !== 0) return; // left-click only
    if (isDragging || activePointerId !== null) return;
    const target = resolveAddLaneDragTarget(e.target as HTMLElement | null, doc.reads);
    if (!target) return;
    e.preventDefault();
    e.stopPropagation();
    dragStartX = e.clientX;
    dragStartTarget = target;
    const seqLeft = target.seqAreaEl.getBoundingClientRect().left;
    dragStartBp = pageXToTemplateBp(e.clientX, seqLeft, doc.template.sequence.length, state.cellPx);
    isDragging = true;
    activePointerId = e.pointerId;
    body.setPointerCapture?.(e.pointerId);
  }

  function onPointerMove(e: PointerEvent): void {
    if (!isDragging || !dragStartTarget || e.pointerId !== activePointerId) return;
    const dx = Math.abs(e.clientX - dragStartX);
    if (dx < ADD_LANE_MIN_DRAG_PX && !dragOverlay) {
      // Below threshold — don't draw the overlay yet
      return;
    }
    if (!dragOverlay) {
      dragOverlay = document.createElement("div");
      dragOverlay.className = "molbio-smsa-add-lane-drag-overlay";
      dragOverlay.setAttribute("aria-hidden", "true");
      // Position inside the seq-area so it scrolls with content
      dragStartTarget.seqAreaEl.appendChild(dragOverlay);
    }
    // Update overlay position in seq-area-local coordinates (px)
    const seqLeft = dragStartTarget.seqAreaEl.getBoundingClientRect().left;
    const startBp = dragStartBp;
    const endBp   = pageXToTemplateBp(e.clientX, seqLeft, doc.template.sequence.length, state.cellPx);
    const lo = Math.min(startBp, endBp);
    const hi = Math.max(startBp, endBp);
    const x = (lo - 1) * state.cellPx;
    const w = (hi - lo + 1) * state.cellPx;
    dragOverlay.style.left   = `${x}px`;
    dragOverlay.style.width  = `${w}px`;
  }

  function onPointerUp(e: PointerEvent): void {
    if (e.pointerId !== activePointerId) return;
    if (!state.addLaneMode) { clearOverlay(); return; }
    if (!isDragging || !dragStartTarget) {
      clearOverlay();
      return;
    }
    const target = dragStartTarget;
    const dx = Math.abs(e.clientX - dragStartX);
    if (dx < ADD_LANE_MIN_DRAG_PX) {
      // Click without drag — no-op, but exit add-lane mode so the next
      // click on the button can re-enter cleanly.
      clearOverlay();
      exitAddLaneMode(body, state);
      return;
    }
    // Compute final start/end bp
    const seqLeft = target.seqAreaEl.getBoundingClientRect().left;
    const endBp   = pageXToTemplateBp(e.clientX, seqLeft, doc.template.sequence.length, state.cellPx);
    const lo = Math.min(dragStartBp, endBp);
    const hi = Math.max(dragStartBp, endBp);
    clearOverlay();

    // Open the modal — require an `app` for it to actually open. (Some
    // headless render paths — preview canvases, SVG snapshot — pass no
    // app; in that case we silently drop the request.)
    if (!app) return;
    openAddTranslationLaneModal({
      app,
      doc,
      target,
      startBp: lo,
      endBp:   hi,
      onDismiss: () => exitAddLaneMode(body, state),
      onAdded: () => {
        const rebuildFn = (body as ViewerBody).__rebuildCustomTranslations;
        if (rebuildFn) rebuildFn();
        const persistFn = (body as ViewerBody).__persistCustomTranslations;
        if (persistFn) {
          void persistFn().catch((err) => {
            notify.error(
              "Custom translation lane added in this view, but failed to save to the codeblock — it'll be lost on next open.",
              err,
            );
          });
        }
      },
    });
  }

  function onPointerCancel(e: PointerEvent): void {
    if (e.pointerId !== activePointerId) return;
    clearOverlay();
  }

  function onLostPointerCapture(e: PointerEvent): void {
    if (e.pointerId !== activePointerId) return;
    clearOverlay();
  }

  function onEscape(e: KeyboardEvent): void {
    if (e.key === "Escape") clearOverlay();
  }

  // Capture-phase pointerdown so we beat the read-track drag handler
  body.addEventListener("pointerdown", onPointerDown, { capture: true });
  body.addEventListener("pointermove", onPointerMove);
  body.addEventListener("pointerup",   onPointerUp);
  body.addEventListener("pointercancel", onPointerCancel);
  body.addEventListener("lostpointercapture", onLostPointerCapture);
  window.addEventListener("keydown", onEscape, true);
  cleanups.push(() => {
    body.removeEventListener("pointerdown", onPointerDown, { capture: true });
    body.removeEventListener("pointermove", onPointerMove);
    body.removeEventListener("pointerup",   onPointerUp);
    body.removeEventListener("pointercancel", onPointerCancel);
    body.removeEventListener("lostpointercapture", onLostPointerCapture);
    window.removeEventListener("keydown", onEscape, true);
    clearOverlay();
  });
}

/** Reset add-lane mode state + DOM after a successful add or Esc cancel. */
function exitAddLaneMode(body: HTMLElement, state: MSAViewState): void {
  state.addLaneMode = false;
  body.classList.remove("is-add-lane-mode");
  // Find the header button + hint banner and reset them
  const root = body.closest<HTMLElement>(".molbio-smsa-root");
  if (root) {
    const btn = root.querySelector<HTMLElement>(".molbio-smsa-add-lane-button");
    if (btn) {
      btn.classList.remove("is-active");
      btn.setAttribute("aria-pressed", "false");
    }
    const banner = root.querySelector<HTMLElement>(".molbio-smsa-add-lane-hint");
    if (banner) banner.remove();
  }
}

/**
 * Open the AddTranslationLaneModal pre-filled from a drag-pick. Exported as
 * a separate function (not inlined into the pointer handler) so other entry
 * points can reuse it.
 */
function openAddTranslationLaneModal(opts: {
  app:     App;
  doc:     SangerMSADocument;
  target:  AddLaneDragTarget;
  startBp: number;
  endBp:   number;
  onDismiss?: () => void;
  onAdded: (lane: CustomTranslationLane) => void;
}): void {
  const displayName = buildSourceDisplayName(opts.target, opts.doc);
  const source: AddTranslationLaneSource = {
    sourceKind:  opts.target.sourceKind,
    sourceIndex: opts.target.sourceIndex,
    sourceReadId: opts.target.sourceReadId,
    displayName,
  };
  const existingIds = new Set(opts.doc.options.customTranslations.map(l => l.id));

  const modal = new AddTranslationLaneModal({
    app:              opts.app,
    source,
    sources: [
      ...(!opts.doc.options.consensusOnly ? [{ sourceKind: "template" as const, displayName: `Template (${opts.doc.template.name})` }] : []),
      { sourceKind: "consensus", displayName: "Consensus" },
      ...opts.doc.reads.map((read, sourceIndex) => ({ sourceKind: "read" as const, sourceIndex, sourceReadId: read.id, displayName: `Read ${sourceIndex + 1}: ${read.name}` })),
    ],
    defaultStartBp:   opts.startBp,
    defaultEndBp:     opts.endBp,
    maxBp:            opts.doc.template.sequence.length,
    defaultFrame:     1,
    existingLaneIds:  existingIds,
    onDismiss:        opts.onDismiss,
    onAdd: (lane) => {
      opts.doc.options.customTranslations.push(lane);
      opts.onAdded(lane);
    },
  });
  modal.open();
}

const AA_THREE_LETTER: Record<string, string> = {
  A: "Ala", R: "Arg", N: "Asn", D: "Asp", C: "Cys",
  E: "Glu", Q: "Gln", G: "Gly", H: "His", I: "Ile",
  L: "Leu", K: "Lys", M: "Met", F: "Phe", P: "Pro",
  S: "Ser", T: "Thr", W: "Trp", Y: "Tyr", V: "Val",
  X: "Xaa", "*": "Stop",
};

function setPassiveSangerAaCodonLabel(cell: HTMLElement, label: string): void {
  cell.dataset.sourceCodonLabel = label;
  cell.removeAttribute("aria-label");
  cell.removeAttribute("title");
  cell.setAttribute("aria-description", label);
}

type SangerTemplateFeatureLaneState = Pick<MSAViewState, "showFeatures" | "showPrimers" | "cellPx" | "overlayFeatures">
  & Partial<Pick<MSAViewState, "virtualReferenceLanes" | "bodyEl" | "selectedSourceCodon">>;

function renderTemplateFeatureLanes(
  parent: HTMLElement,
  template: SangerTemplate,
  state: SangerTemplateFeatureLaneState,
  cleanups?: (() => void)[],
): void {
  for (const [label, features] of state.overlayFeatures ?? []) {
    if (features.length) renderFeatureLane(parent, template, features, label, state.cellPx, cleanups);
  }
  const { annotations, primers } = partitionSangerTemplateFeatures(template.features);
  if (state.showFeatures && annotations.length > 0) {
    renderCdsTranslationLane(parent, template, annotations, state.cellPx, state);
    renderFeatureLane(parent, template, annotations, "annotations", state.cellPx, cleanups);
  }
  if (state.showPrimers && primers.length > 0) {
    renderFeatureLane(parent, template, primers, "primers", state.cellPx, cleanups);
  }
}

/** Bounds the codon cells all CDS translation rows may draw together. */
export const SANGER_CDS_TRANSLATION_CODON_BUDGET = 3_000;
const CDS_INDEX_ROW_HEIGHT = 14;
// Each codon is a 24 px pointer target with a 2 px gap below it.
const CDS_CODON_ROW_HEIGHT = 26;

/**
 * Translate each annotated CDS above the feature bars, on its own strand and
 * numbered from its first codon. Overlapping CDS stack in their own rows.
 */
function renderCdsTranslationLane(
  parent: HTMLElement,
  template: SangerTemplate,
  annotations: SangerTemplate["features"],
  cellPx = BASE_CELL_PX,
  state?: SangerTemplateFeatureLaneState,
): HTMLElement | null {
  const cds = annotations.filter((feature) => feature.kind.trim().toLowerCase() === "cds");
  const templateLen = template.sequence.length;
  if (cds.length === 0 || templateLen === 0) return null;
  const { stripMap, stripCount, overflowFeatures } = assignFeatureStrips(cds);
  const rowHeight = CDS_INDEX_ROW_HEIGHT + CDS_CODON_ROW_HEIGHT;
  const lane = parent.createDiv({
    cls: "molbio-smsa-feature-lane molbio-smsa-cds-lane",
    attr: { "data-feature-layer": "translations", role: "group" },
  });
  addPassiveSangerMsaRegionLabel(lane, "CDS translations");
  lane.style.height = `${Math.max(1, stripCount) * rowHeight + FEATURE_STRIP_GAP}px`;
  const laneWidthPx = templateLen * cellPx;
  const laneWidth = `${laneWidthPx}px`;
  const rows = new Map<number, {
    index: HTMLElement;
    codons: HTMLElement;
    unavailableLabels: Array<{ leftPx: number; widthPx: number; text: string; start: number; end: number }>;
    codonItems: Array<{
      codon: ReturnType<typeof resolveTemplateFeatureTranslation>["codons"][number];
      sourceColumns: number[];
      featureName: string;
      isReverse: boolean;
      laneId: string;
      strip: number;
    }>;
  }>();
  const rowFor = (strip: number) => {
    const existing = rows.get(strip);
    if (existing) return existing;
    const top = strip * rowHeight;
    const index = lane.createDiv({
      cls: "molbio-smsa-cds-index-row",
      attr: { "aria-hidden": "true" },
    });
    index.style.top = `${top}px`;
    index.style.width = laneWidth;
    const codons = lane.createDiv({
      cls: "molbio-smsa-translation-lane is-cds",
      attr: { role: "group" },
    });
    codons.style.top = `${top + CDS_INDEX_ROW_HEIGHT}px`;
    codons.style.width = laneWidth;
    const created = { index, codons, unavailableLabels: [], codonItems: [] };
    rows.set(strip, created);
    return created;
  };

  let budget = SANGER_CDS_TRANSLATION_CODON_BUDGET;
  for (const feature of cds) {
    if (overflowFeatures.includes(feature) || budget <= 0) continue;
    const translation = resolveTemplateFeatureTranslation(template.sequence, feature, template.topology);
    if (translation.unavailableReason) {
      const strip = stripMap.get(feature) ?? 0;
      const row = rowFor(strip);
      const endPos = feature.start <= feature.end ? feature.end : templateLen;
      row.unavailableLabels.push({
        leftPx: templatePosToX(feature.start, cellPx),
        widthPx: (endPos - feature.start + 1) * cellPx,
        text: `No translation (${translation.unavailableReason})`,
        start: feature.start,
        end: endPos,
      });
      addPassiveSangerMsaRegionLabel(row.codons, `${feature.name}: No translation (${translation.unavailableReason}).`);
      continue;
    }
    const codons = translation.codons.slice(0, budget);
    budget -= codons.length;
    if (codons.length === 0) continue;
    const strip = stripMap.get(feature) ?? 0;
    const row = rowFor(strip);
    addPassiveSangerMsaRegionLabel(row.codons, `${feature.name} translation`);
    const isReverse = feature.strand === -1;
    const laneId = `cds:${feature.name}:${feature.start}-${feature.end}`;
    for (const codon of codons) {
      row.codonItems.push({
        codon,
        sourceColumns: sangerCodonSourceColumns(codon),
        featureName: feature.name,
        isReverse,
        laneId,
        strip,
      });
    }
  }
  if (rows.size === 0) {
    lane.remove();
    return null;
  }

  const renderCdsWindow = (minStartCol1: number, maxEndCol1: number): void => {
    const doc = lane.ownerDocument;
    const sel = state?.selectedSourceCodon;
    for (const row of rows.values()) {
      const focusSnapshot = captureCodonLaneFocus(row.codons);
      const indexFrag = doc.createDocumentFragment();
      const codonFrag = doc.createDocumentFragment();
      for (const unavail of row.unavailableLabels) {
        if (unavail.end < minStartCol1 || unavail.start > maxEndCol1) continue;
        const label = doc.createElement("span");
        label.className = "molbio-smsa-cds-residue-index is-unavailable";
        label.textContent = unavail.text;
        label.style.left = `${unavail.leftPx}px`;
        label.style.width = `${unavail.widthPx}px`;
        indexFrag.appendChild(label);
      }
      for (const item of row.codonItems) {
        const { codon, sourceColumns, featureName, isReverse, laneId, strip } = item;
        if (codon.end < minStartCol1 || codon.start > maxEndCol1) continue;
        const frameNum = isReverse ? -1 : 1;
        const isSelected = Boolean(
          sel && sel.laneId === laneId && sel.start === codon.start && sel.end === codon.end && sel.frame === frameNum,
        );
        const cell = doc.createElement("div");
        cell.className = `molbio-smsa-aa-codon molbio-smsa-aa-${aaGroup(codon.aa)}${isReverse ? " is-reverse" : ""}${isSelected ? " is-source-codon" : ""}`;
        cell.style.left = `${templatePosToX(codon.start, cellPx)}px`;
        cell.style.width = `${(codon.end - codon.start + 1) * cellPx}px`;
        cell.style.height = `${CDS_CODON_ROW_HEIGHT - 2}px`;
        cell.dataset.codonStart = String(codon.start);
        cell.dataset.codonEnd = String(codon.end);
        cell.dataset.frame = String(frameNum);
        cell.dataset.codon = codon.codon;
        cell.dataset.aa = codon.aa;
        cell.dataset.residue = String(codon.residue);
        cell.dataset.sourceColumns = sourceColumns.join(",");
        cell.dataset.translationLaneId = laneId;
        cell.dataset.sourceKind = "template";
        cell.dataset.rovingRow = String(strip);
        cell.setAttribute("role", "button");
        cell.tabIndex = -1;
        if (isSelected) cell.setAttribute("aria-current", "true");
        if (codon.isStop) {
          const stopEl = doc.createElement("span");
          stopEl.className = "molbio-smsa-aa-stop-label";
          stopEl.textContent = "STOP";
          cell.appendChild(stopEl);
        } else {
          const aaEl = doc.createElement("span");
          aaEl.className = "molbio-smsa-aa-letter";
          aaEl.textContent = codon.aa;
          cell.appendChild(aaEl);
        }
        const aaFull = AA_THREE_LETTER[codon.aa] ?? codon.aa;
        setPassiveSangerAaCodonLabel(
          cell,
          `Highlight source codon ${codon.codon} to ${codon.aa} (${aaFull}) ${codon.residue} of ${featureName} at template ${sangerSourceColumnsLabel(sourceColumns, codon.start, codon.end)}`,
        );
        codonFrag.appendChild(cell);
        if (codon.residue === 1 || codon.residue % 2 === 0) {
          const label = doc.createElement("span");
          label.className = "molbio-smsa-cds-residue-index";
          label.textContent = String(codon.residue);
          label.style.left = `${templatePosToX(codon.start, cellPx)}px`;
          label.style.width = `${(codon.end - codon.start + 1) * cellPx}px`;
          indexFrag.appendChild(label);
        }
      }
      row.index.replaceChildren(indexFrag);
      row.codons.replaceChildren(codonFrag);
      restoreCodonLaneFocus(row.codons, focusSnapshot);
    }
  };

  if (templateLen > SANGER_LONG_TEMPLATE_WINDOW_THRESHOLD && state?.virtualReferenceLanes) {
    let lastWindowKey = "";
    const disposeVirtualLane = registerVirtualReferenceLane(
      { virtualReferenceLanes: state.virtualReferenceLanes, bodyEl: state.bodyEl ?? null, cellPx: state.cellPx },
      lane,
      laneWidthPx,
      (win) => {
        const startPos = Math.max(1, win.startCol + 1);
        const endPos = Math.min(templateLen, win.endCol);
        const key = `${startPos}:${endPos}`;
        if (key === lastWindowKey) return;
        lastWindowKey = key;
        renderCdsWindow(startPos, endPos);
      },
    );
    const prevCleanup = (lane as HTMLElement & { __molbioFeatureLaneCleanup?: () => void }).__molbioFeatureLaneCleanup;
    (lane as HTMLElement & { __molbioFeatureLaneCleanup?: () => void }).__molbioFeatureLaneCleanup = () => {
      disposeVirtualLane();
      prevCleanup?.();
    };
    return lane;
  }

  renderCdsWindow(1, templateLen);
  return lane;
}

function rebuildTemplateFeatureLanes(
  body: HTMLElement,
  template: SangerTemplate,
  state: SangerTemplateFeatureLaneState,
  cleanups?: (() => void)[],
): void {
  const seqArea = body.querySelector<HTMLElement>(".molbio-smsa-template-track .molbio-smsa-seq-area");
  if (!seqArea) return;
  seqArea.querySelectorAll<HTMLElement>(".molbio-smsa-feature-lane").forEach((lane) => {
    (lane as HTMLElement & { __molbioFeatureLaneCleanup?: () => void }).__molbioFeatureLaneCleanup?.();
    disposeVirtualReferenceLanesIn(lane);
    lane.remove();
  });
  const baseRow = seqArea.querySelector<HTMLElement>(".molbio-smsa-base-row.is-template");
  renderTemplateFeatureLanes(seqArea, template, state, cleanups);
  if (!baseRow) return;
  for (const lane of Array.from(seqArea.querySelectorAll<HTMLElement>(".molbio-smsa-feature-lane"))) {
    seqArea.insertBefore(lane, baseRow);
  }
}

function renderFeatureLane(
  parent: HTMLElement,
  template: SangerTemplate,
  features: SangerTemplate["features"],
  layer: string,
  cellPx = BASE_CELL_PX,
  cleanups?: (() => void)[],
): HTMLElement {
  const { stripMap, stripCount, overflowFeatures } = assignFeatureStrips(features);
  const laneH = featureLaneHeight(stripCount);

  const lane = parent.createDiv({
    cls: `molbio-smsa-feature-lane${layer === "primers" ? " is-primer-lane" : ""}`,
    attr: {
      "data-feature-layer": layer,
      role: "group",
    },
  });
  addPassiveSangerMsaRegionLabel(
    lane,
    layer === "primers" ? "Primer binding annotations" : layer === "annotations" ? "Template annotations" : layer,
  );
  lane.style.height   = `${laneH}px`;
  const activePopoverCleanups = new Set<() => void>();
  const disposeLanePopovers = (): void => {
    for (const cleanup of [...activePopoverCleanups]) cleanup();
  };
  (lane as HTMLElement & { __molbioFeatureLaneCleanup?: () => void }).__molbioFeatureLaneCleanup = disposeLanePopovers;
  cleanups?.push(() => (lane as HTMLElement & { __molbioFeatureLaneCleanup?: () => void }).__molbioFeatureLaneCleanup?.());

  // Collect overflow chips: key = strip-top pixel, value = list of overflow features at that y
  const overflowByStrip = new Map<number, typeof overflowFeatures>();

  for (const feat of features) {
    const strip = stripMap.get(feat) ?? 0;
    const y = FEATURE_STRIP_GAP + strip * (FEATURE_STRIP_HEIGHT + FEATURE_STRIP_GAP);

    const isOverflow = overflowFeatures.includes(feat);

    for (const segment of buildTemplateFeatureSegments(feat, template.sequence.length, cellPx)) {
      const bar = lane.createDiv({ cls: "molbio-smsa-feature-bar" });
      bar.style.left   = `${segment.leftPx}px`;
      bar.style.top    = `${y}px`;
      bar.style.width  = `${segment.widthPx}px`;
      bar.style.height = `${FEATURE_STRIP_HEIGHT}px`;
      bar.dataset.kind = feat.kind;
      bar.dataset.name = feat.name;
      bar.dataset.start = String(segment.start);
      bar.dataset.end = String(segment.end);
      if (isOverflow) bar.dataset.overflow = "true";
      setPassiveSangerHint(bar, `${feat.name} (${feat.kind}) ${segment.start}-${segment.end} ${feat.strand === -1 ? "minus" : feat.strand === 1 ? "plus" : "unstranded"}`);

      const arrow = feat.strand === -1 ? "◀" : "▶";
      if (feat.strand !== 0) bar.createSpan({ cls: "molbio-smsa-feature-arrow", text: arrow });

      // Inline label: always render, visibility controlled by width classes
      const label = bar.createSpan({ cls: "molbio-smsa-feature-label", text: feat.name });
      if (segment.widthPx < 30) {
        label.classList.add("is-hidden");
      } else if (segment.widthPx < 80) {
        label.classList.add("is-narrow");
      }
    }

    if (isOverflow) {
      const existing = overflowByStrip.get(y) ?? [];
      existing.push(feat);
      overflowByStrip.set(y, existing);
    }
  }

  // Render +N overflow chips at the right edge of overflow strips
  for (const [y, feats] of overflowByStrip) {
    const popoverId = `molbio-smsa-feature-popover-${++sangerFeatureOverflowPopoverId}`;
    const hiddenFeatureLabel = `Show ${feats.length} hidden feature${feats.length === 1 ? "" : "s"}: ${feats.map(f => f.name).join(", ")}`;
    const chip = lane.createEl("button", {
      cls: "molbio-smsa-feature-overflow",
      text: `+${feats.length}`,
      attr: {
        type: "button",
        "aria-controls": popoverId,
        "aria-expanded": "false",
        "aria-label": hiddenFeatureLabel,
      },
    });
    setPassiveSangerHint(chip, `Hidden: ${feats.map(f => f.name).join(", ")}`);
    const gutter = parent.closest(".molbio-smsa-template-track")?.querySelector<HTMLElement>(".molbio-smsa-name-panel");
    if (gutter) {
      gutter.appendChild(chip);
      chip.classList.add("is-in-gutter");
      const dispose = (lane as HTMLElement & { __molbioFeatureLaneCleanup?: () => void }).__molbioFeatureLaneCleanup;
      (lane as HTMLElement & { __molbioFeatureLaneCleanup?: () => void }).__molbioFeatureLaneCleanup = () => { chip.remove(); dispose?.(); };
    } else chip.style.top = `${y}px`;
    chip.style.height = `${FEATURE_STRIP_HEIGHT}px`;

    // Popover on click
    chip.addEventListener("click", (e) => {
      e.stopPropagation();
      const host = gutter ?? lane;
      const existing = host.querySelector<HTMLElement>(".molbio-smsa-feature-popover");
      const togglingClosed = existing?.id === popoverId;
      disposeLanePopovers();
      if (togglingClosed) return;

      const popover = host.createDiv({
        cls: "molbio-smsa-feature-popover",
        attr: {
          id: popoverId,
          role: "list",
          "aria-label": "Hidden features",
        },
      });
      popover.style.top  = `${y + FEATURE_STRIP_HEIGHT + 4}px`;
      chip.setAttribute("aria-expanded", "true");

      const title = popover.createDiv({ cls: "molbio-smsa-feature-popover-title", text: "Hidden features" });
      title.setAttribute("aria-hidden", "true");

      for (const f of feats) {
        const row = popover.createDiv({
          cls: "molbio-smsa-feature-popover-row",
          attr: { role: "listitem" },
        });
        const swatch = row.createSpan({ cls: "molbio-smsa-feature-popover-swatch" });
        swatch.dataset.kind = f.kind;
        row.createSpan({ text: `${f.name} (${f.start}–${f.end})` });
      }

      // Dismiss on outside click
      let listenerAttached = false;
      let attachTimer = 0;
      let dismiss: (ev: MouseEvent) => void;
      const cleanupPopover = (): void => {
        if (attachTimer !== 0) window.clearTimeout(attachTimer);
        attachTimer = 0;
        if (listenerAttached) document.removeEventListener("click", dismiss);
        listenerAttached = false;
        chip.setAttribute("aria-expanded", "false");
        popover.remove();
        activePopoverCleanups.delete(cleanupPopover);
      };
      dismiss = (ev: MouseEvent) => {
        const target = ev.target as Node;
        if (!popover.contains(target) && target !== chip) {
          cleanupPopover();
        }
      };
      // Delay so this click doesn't immediately dismiss
      activePopoverCleanups.add(cleanupPopover);
      attachTimer = window.setTimeout(() => {
        attachTimer = 0;
        if (!lane.isConnected || !popover.isConnected) {
          cleanupPopover();
          return;
        }
        document.addEventListener("click", dismiss);
        listenerAttached = true;
      }, 0);
    });
  }
  return lane;
}

function renderTemplateBaseRow(
  parent: HTMLElement,
  sequence: string,
  state?: Pick<MSAViewState, "virtualReferenceLanes" | "bodyEl" | "cellPx" | "selectedTemplatePos" | "selectedSourceCodon">,
): void {
  const row = parent.createDiv({ cls: "molbio-smsa-base-row is-template" });
  const templateLen = sequence.length;

  const renderBaseRange = (startCol0: number, endCol0: number): void => {
    const doc = row.ownerDocument;
    const frag = doc.createDocumentFragment();
    const selectedPos = state?.selectedTemplatePos ?? null;
    const sourceCols = state?.selectedSourceCodon?.sourceColumns
      ? new Set(state.selectedSourceCodon.sourceColumns)
      : null;
    for (let i = startCol0; i < endCol0; i++) {
      const base = sequence[i].toUpperCase();
      const pos = i + 1;
      const isSelectedBase = selectedPos === pos;
      const isSourceCodon = sourceCols?.has(pos) ?? false;
      const cell = doc.createElement("span");
      cell.className = `molbio-smsa-cell is-base-${base.toLowerCase()}${isSelectedBase ? " is-selected-template-base" : ""}${isSourceCodon ? " molbio-smsa-source-codon" : ""}`;
      cell.textContent = base;
      cell.dataset.pos = String(pos);
      if (isSelectedBase || isSourceCodon) cell.setAttribute("aria-current", "true");
      setPassiveSangerHint(cell, `${pos} ${base}`);
      frag.appendChild(cell);
    }
    row.replaceChildren(frag);
  };

  if (templateLen > SANGER_LONG_TEMPLATE_WINDOW_THRESHOLD && state) {
    row.dataset.windowed = "true";
    const cellPx = state.cellPx;
    const laneWidth = templateLen * cellPx;
    let lastWindowKey = "";
    registerVirtualReferenceLane(state, row, laneWidth, (win) => {
      const sel = captureWindowedRowSelection(row, templateLen);
      let startCol0 = Math.max(0, win.startCol);
      let endCol0 = Math.min(templateLen, win.endCol);
      if (sel) {
        const unionStart = Math.min(startCol0, sel.minCol0);
        const unionEnd = Math.max(endCol0, sel.maxCol0);
        if (unionEnd - unionStart <= MAX_SELECTION_UNION_COLS) {
          startCol0 = unionStart;
          endCol0 = unionEnd;
        }
      }
      const leftPx = startCol0 * cellPx;
      const key = `${startCol0}:${endCol0}:${leftPx}`;
      if (key === lastWindowKey) return;
      lastWindowKey = key;
      row.style.paddingLeft = `${leftPx}px`;
      renderBaseRange(startCol0, endCol0);
      if (sel) restoreWindowedRowSelection(row, sel);
    });
    return;
  }

  renderBaseRange(0, templateLen);
}

// ─────────────────────────────────────────────────────────────────────────────
// Consensus row
//
// A prominent inline row. The yellow disagreement highlight is translucent
// to avoid competing with mismatch red.
// ─────────────────────────────────────────────────────────────────────────────

function renderConsensusRow(
  parent: HTMLElement,
  doc:    SangerMSADocument,
  cw:     number,
  state:  MSAViewState,
): void {
  const templateLen = doc.template.sequence.length;
  const consensus = computeSangerDocumentConsensus(doc);
  const { bases, coverage, disagreements, unresolvedIndels } = consensus;
  const inserted = new Map(consensus.insertions.map(run => [run.after, run.bases]));
  const isConsensusOnly = doc.options.consensusOnly;

  const disagreeSet = new Set(disagreements);
  const unresolvedIndelSet = new Set(unresolvedIndels);

  const track = parent.createDiv({
    cls: "molbio-smsa-track molbio-smsa-consensus-track",
    attr: { role: "group" },
  });
  (parent as ViewerBody).__rebuildConsensusRow = () => {
    if (track.parentElement !== parent) return;
    const anchor = track.nextSibling;
    disposeVirtualReferenceLanesIn(track);
    track.remove();
    renderConsensusRow(parent, doc, cw, state);
    parent.insertBefore(parent.lastElementChild!, anchor);
  };
  addPassiveSangerMsaRegionLabel(track, "Consensus sequence row");
  track.style.minWidth = trackMinWidth(cw);
  if (!state.showConsensusRow) track.hide();

  // Non-interactive spacer: keeps row alignment without implying consensus can be dragged.
  track.createDiv({
    cls:  "molbio-smsa-drag-handle is-template-spacer",
    attr: { "aria-hidden": "true" },
  });

  // Left label panel
  const panel = track.createDiv({ cls: "molbio-smsa-name-panel is-consensus" });
  panel.createSpan({ cls: "molbio-smsa-consensus-label", text: "Consensus" });
  const subtitle = panel.createEl("small", {
    cls:  "molbio-smsa-consensus-subtitle",
    text: unresolvedIndels.length > 0 ? `${unresolvedIndels.length} unresolved indel${unresolvedIndels.length === 1 ? "" : "s"}` : isConsensusOnly ? "Alignment columns" : `vs ${doc.template.name}`,
  });
  const modeLabel = doc.options.consensusMode === "phred-weighted"
    ? "Phred-weighted vote"
    : "Majority vote";
  subtitle.dataset.fullText = isConsensusOnly
    ? `${modeLabel} across all reads`
    : `${modeLabel}; disagreements highlighted vs ${doc.template.name}`;

  // Right sequence area
  const seqWrap = track.createDiv({ cls: "molbio-smsa-seq-wrap" });
  seqWrap.style.flex = `0 0 ${cw}px`;
  const seqArea = seqWrap.createDiv({ cls: "molbio-smsa-seq-area" });
  seqArea.style.width = `${cw}px`;

  if (isConsensusOnly) {
    renderRuler(seqArea, templateLen, state.cellPx, state);
    seqArea.querySelector(".molbio-smsa-ruler")?.setAttribute("aria-label", "Alignment columns");
    // Keep translation controls attached to the visible source row.
    const rebuildTranslation = (): void => {
      const old = seqArea.querySelector<HTMLElement>(":scope > .molbio-smsa-translation-lane");
      if (old) {
        disposeVirtualReferenceLanesIn(old);
        old.remove();
      }
      if (state.translationFrame === "off") {
        state.selectedSourceCodon = null;
      } else {
        const projected = consensusTranslationBases(consensus);
        const strip = buildTranslationLane(projected.bases, state.translationFrame, state.cellPx, "Consensus", projected.sourceColumns, templateLen, state);
        const baseRow = seqArea.querySelector(".molbio-smsa-base-row");
        seqArea.insertBefore(strip, baseRow);
      }
      syncSangerSourceCodonSelection(parent, state);
    };
    (parent as ViewerBody).__rebuildTranslation = rebuildTranslation;
    rebuildTranslation();
  }

  const row = seqArea.createDiv({ cls: "molbio-smsa-base-row is-consensus" });

  const renderConsensusRange = (startCol0: number, endCol0: number): void => {
    const ownerDoc = row.ownerDocument;
    const frag = ownerDoc.createDocumentFragment();
    const selectedPos = isConsensusOnly ? state.selectedTemplatePos : null;
    const sourceCols = state.selectedSourceCodon?.sourceColumns
      ? new Set(state.selectedSourceCodon.sourceColumns)
      : null;

    for (let i = startCol0; i < endCol0; i++) {
      const base = bases[i] ?? "−";
      const pos  = i + 1;
      const cov  = coverage[i] ?? 0;
      const isDisagree = disagreeSet.has(pos);
      const isGap = base === "−" || base === "-";

      // Reduced opacity for low-coverage (< 3 reads supporting). An N with no
      // informative call is a covered position, so it stays readable.
      const isUncalled = base === "N" && cov === 0;
      const opacity = (cov >= 3 || isGap || isUncalled) ? 1 : Math.max(0.3, cov / 3);

      const baseNorm = isGap ? "gap" : base.toLowerCase();
      const clsList = [`molbio-smsa-cell`, `is-consensus-base`];
      if (!isGap) clsList.push(`is-base-${baseNorm}`);
      if (isDisagree) clsList.push("is-consensus-disagree");
      const isSelectedBase = selectedPos === pos;
      const isSourceCodon = sourceCols?.has(pos) ?? false;
      if (isSelectedBase) clsList.push("is-selected-template-base");
      if (isSourceCodon) clsList.push("molbio-smsa-source-codon");

      const cell = ownerDoc.createElement("span");
      cell.className = clsList.join(" ");
      cell.textContent = base;
      cell.setAttribute("data-pos", String(pos));
      if (isSelectedBase || isSourceCodon) cell.setAttribute("aria-current", "true");
      const coverageNote = unresolvedIndelSet.has(pos)
        ? "unresolved base-or-deletion support; review the reads"
        : base === "N" && cov === 0
        ? "no base call in the covering reads"
        : `${cov} read${cov !== 1 ? "s" : ""}${isDisagree ? ", disagrees with template" : ""}`;
      const insertion = inserted.get(pos);
      if (insertion) cell.dataset.insertion = insertion;
      setPassiveSangerHint(cell, `pos ${pos}: ${base} (${coverageNote})${insertion ? " · insertion +" + insertion : ""}`);

      if (opacity < 1) cell.style.opacity = String(opacity);
      frag.appendChild(cell);
    }
    row.replaceChildren(frag);
  };

  if (templateLen > SANGER_LONG_TEMPLATE_WINDOW_THRESHOLD) {
    row.dataset.windowed = "true";
    const cellPx = state.cellPx || BASE_CELL_PX;
    const laneWidth = templateLen * cellPx;
    let lastWindowKey = "";
    registerVirtualReferenceLane(state, row, laneWidth, (win) => {
      if (track.style.display === "none") return;
      const sel = captureWindowedRowSelection(row, templateLen);
      let startCol0 = Math.max(0, win.startCol);
      let endCol0 = Math.min(templateLen, win.endCol);
      if (sel) {
        const unionStart = Math.min(startCol0, sel.minCol0);
        const unionEnd = Math.max(endCol0, sel.maxCol0);
        if (unionEnd - unionStart <= MAX_SELECTION_UNION_COLS) {
          startCol0 = unionStart;
          endCol0 = unionEnd;
        }
      }
      const leftPx = startCol0 * cellPx;
      const key = `${startCol0}:${endCol0}:${leftPx}`;
      if (key === lastWindowKey) return;
      lastWindowKey = key;
      row.style.paddingLeft = `${leftPx}px`;
      renderConsensusRange(startCol0, endCol0);
      if (sel) restoreWindowedRowSelection(row, sel);
    });
    return;
  }

  renderConsensusRange(0, templateLen);
}

// ─────────────────────────────────────────────────────────────────────────────
// Export menu
//
// Formats: FASTA and Clustal, plus consensus/reads variants,
// PNG snapshot (canvas-based), and a Markdown alignment report.
// ─────────────────────────────────────────────────────────────────────────────

const sangerExportApps = new WeakMap<SangerMSADocument, App>();
const checkedSangerExports = new WeakMap<SangerMSADocument, StandaloneExportPrivacy>();

async function prepareSangerExport(doc: SangerMSADocument, app?: App) {
  const checked = checkedSangerExports.get(doc);
  if (checked) return { doc, privacy: checked };
  app ??= sangerExportApps.get(doc);
  if (!app) throw new Error("Open the alignment from a vault note before exporting so its privacy can be checked.");
  const sourcePath = doc.sourceRevision?.path ?? doc.template.sourcePath;
  const loadedSources = [doc.template.sourceRevision, ...doc.reads.filter(read => read.trace).map(read => read.sourceRevision)]
    .filter((source): source is NonNullable<typeof source> => source?.kind === "binary");
  const privacy = await prepareStandaloneExport(app, [...new Set([...(sourcePath ? [sourcePath] : []),
    ...(doc.template.sourcePath ? [doc.template.sourcePath] : []),
    ...doc.reads.flatMap(read => read.trace && read.sourcePath ? [read.sourcePath] : [])])], false, undefined, undefined, loadedSources);
  const reads = privacy.records(doc.reads, read => `${read.name}\n${read.sourcePath ?? ""}\n${(read as SangerRead & { file?: string }).file ?? ""}\n${read.sequence}\n${read.alignment.alignedRead.replace(/-/g, "")}`);
  const features = privacy.records(doc.template.features ?? [], feature => JSON.stringify(feature));
  const sequence = privacy.matches(`${doc.template.sourcePath ?? ""}\n${doc.template.sequence}`) ? "" : doc.template.sequence;
  if (!sequence && doc.template.sequence) privacy.label(`${doc.template.sourcePath ?? ""}\n${doc.template.sequence}`);
  const template = { ...doc.template, name: privacy.label(doc.template.name), sequence, features };
  const projected = { ...doc, template, reads, missingReadNames: doc.missingReadNames?.map(name => privacy.label(name)), warnings: [...(doc.warnings ?? []).map(warning => privacy.label(warning)), ...privacy.notices] };
  checkedSangerExports.set(projected, privacy);
  return { doc: projected, privacy };
}

async function copySangerExport(doc: SangerMSADocument, content: string): Promise<void> {
  const prepared = await prepareSangerExport(doc);
  const omitted = doc.reads.filter(read => !prepared.doc.reads.includes(read));
  if (omitted.some(read => content.includes(read.name) || content.includes(read.sequence))) content = "";
  await prepared.privacy.assertCurrent();
  await navigator.clipboard.writeText(prepared.privacy.text(content, ";"));
}

function renderExportMenu(
  wrapper:  HTMLElement,
  doc:      SangerMSADocument,
  body:     HTMLElement,
  state:    MSAViewState,
  cleanups: (() => void)[],
  /**
   * Needed for the "Export PDF" item to call
   * `app.vault.createBinary`. Optional so the export menu still renders
   * when invoked from contexts without an app handle (e.g. tests).
   */
  app?:     App,
): void {
  app ??= sangerExportApps.get(doc);
  if (app) sangerExportApps.set(doc, app);
  const originalDoc = doc;
  const isConsensusOnly = doc.options.consensusOnly;
  const hasTemplate = !isConsensusOnly && doc.template.sourcePath !== "";
  const menuId = `molbio-smsa-export-menu-${++sangerMsaExportMenuId}`;

  // ── Trigger button ────────────────────────────────────────────────────────
  const btn = wrapper.createEl("button", {
    cls:  "molbio-smsa-header-btn molbio-smsa-export-btn",
    attr: {
      type: "button",
      "aria-haspopup": "menu",
      "aria-expanded": "false",
      "aria-controls": menuId,
      "aria-label": "Export",
    },
  });
  setPassiveSangerHint(btn, "Export (FASTA, PNG, SVG, report)");
  const exportIcon = btn.createSpan({
    cls: "molbio-smsa-header-btn-icon",
    attr: { "aria-hidden": "true" },
  });
  setIcon(exportIcon, "download");
  btn.createSpan({ cls: "molbio-smsa-header-btn-label", text: "Export" });

  // ── Dropdown panel ─────────────────────────────────────────────────────────
  // Append to body so position:fixed escapes overflow:clip on .molbio-smsa-root
  // and all ancestor overflow:hidden containers in Obsidian's workspace.
  const ownerDocument = btn.ownerDocument;
  const menu = ownerDocument.createElement("div");
  menu.id = menuId;
  menu.className = "molbio-smsa-export-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Export options");
  menu.setAttribute("hidden", "");
  ownerDocument.body.appendChild(menu);
  const menuListeners: (() => void)[] = [];
  cleanups.push(() => {
    closeMenu({ restoreFocus: false });
    menu.remove();
  });

  const menuItems: HTMLButtonElement[] = [];

  function createMenuItem(label: string, disabled?: boolean, tooltip?: string): HTMLButtonElement {
    const item = btn.ownerDocument.createElement("button");
    item.type = "button";
    item.className = `molbio-smsa-export-item${disabled ? " is-disabled" : ""}`;
    item.textContent = label;
    item.setAttribute("role", "menuitem");
    setPassiveSangerHint(item, tooltip ?? label);
    item.setAttribute("tabindex", "-1");
    if (disabled) {
      item.setAttribute("aria-disabled", "true");
      item.disabled = true;
    }
    menu.appendChild(item);
    menuItems.push(item);
    return item;
  }

  function flash(el: HTMLButtonElement, msg: string, orig: string): void {
    if (msg.startsWith("Copied")) notify.copied(orig.replace(/^Copy /, "").replace(/ as FASTA$/, ""));
    else if (msg === "Failed") notify.warn("Could not copy to clipboard.");
    el.textContent = msg;
    setTimeout(() => { el.textContent = orig; }, 1500);
  }

  function populateMenu(doc: SangerMSADocument): void {
    function onExport(item: HTMLButtonElement, action: (doc: SangerMSADocument, privacy: StandaloneExportPrivacy) => void | Promise<void>): void {
      item.addEventListener("click", () => {
        void prepareSangerExport(originalDoc, app).then(async prepared => {
          await prepared.privacy.assertCurrent(); await action(prepared.doc, prepared.privacy);
        }).catch(error => { if (!(error instanceof StandaloneExportCancelled)) notify.error("Export alignment", error); });
      });
    }
    // ── 1. Copy template as FASTA ─────────────────────────────────────────────
    const templateFastaItem = createMenuItem(
      "Copy template as FASTA",
      !hasTemplate,
      !hasTemplate ? "No template supplied (consensus-only mode)" : `Copy ${doc.template.name} sequence as FASTA`,
    );
    if (hasTemplate) {
      onExport(templateFastaItem, (doc, privacy) => {
        const fasta = buildFastaRecord(doc.template.name, doc.template.sequence);
        navigator.clipboard.writeText(privacy.text(fasta, ";")).then(
          () => flash(templateFastaItem, "Copied!", "Copy template as FASTA"),
          () => flash(templateFastaItem, "Failed", "Copy template as FASTA"),
        );
        closeMenu();
      });
    }

    // ── 2. Copy consensus as FASTA (always enabled) ───────────────────────────
    const consensusFastaItem = createMenuItem("Copy consensus as FASTA");
    onExport(consensusFastaItem, (doc, privacy) => {
      // Molecules retain insertions, omit deletions and mark uncovered positions with N.
      const consensusSeq = sangerConsensusSequence(computeSangerDocumentConsensus(doc));
      const fasta = buildFastaRecord("Consensus", consensusSeq);
      navigator.clipboard.writeText(privacy.text(fasta, ";")).then(
        () => flash(consensusFastaItem, "Copied!", "Copy consensus as FASTA"),
        () => flash(consensusFastaItem, "Failed", "Copy consensus as FASTA"),
      );
      closeMenu();
    });

    // ── 3. Copy full-coordinate aligned FASTA ─────────────────────────────────
    // Analyze coordinates only here. The pure plan runs before either builder
    // can allocate rows × full-template-width strings.
    const alignmentExportSummary = planSangerFullCoordinateTextExports(doc);
    const weakPlacementSuffix = alignmentExportSummary.weakPlacedReadCount > 0
      ? `; ${alignmentExportSummary.weakPlacedReadCount} weak candidate${alignmentExportSummary.weakPlacedReadCount === 1 ? "" : "s"} labeled`
      : "";
    const fullCoordinateFastaLabel = alignmentExportSummary.fasta.allowed
      ? alignmentExportSummary.omittedUnalignedReadCount > 0
        ? `Copy full-coordinate aligned FASTA (${alignmentExportSummary.omittedUnalignedReadCount} unaligned omitted${weakPlacementSuffix})`
        : `Copy full-coordinate aligned FASTA (${alignmentExportSummary.placedReadCount} placed ${alignmentExportSummary.placedReadCount === 1 ? "read" : "reads"}${weakPlacementSuffix})`
      : "Full-coordinate aligned FASTA unavailable (size limit)";
    const allReadsFastaItem = createMenuItem(
      fullCoordinateFastaLabel,
      !alignmentExportSummary.fasta.allowed,
      !alignmentExportSummary.fasta.allowed
        ? formatSangerMsaCoordinateTextRefusal(alignmentExportSummary.fasta)
        : alignmentExportSummary.omittedUnalignedReadCount > 0
        ? `Copy the template and ${alignmentExportSummary.placedReadCount} structurally placed visible ${alignmentExportSummary.placedReadCount === 1 ? "read" : "reads"} on one equal-width coordinate grid; ${alignmentExportSummary.omittedUnalignedReadCount} unaligned read${alignmentExportSummary.omittedUnalignedReadCount === 1 ? " is" : "s are"} omitted and remain${alignmentExportSummary.omittedUnalignedReadCount === 1 ? "s" : ""} available from “Copy visible reads as raw FASTA”. Weak candidates are retained only with explicit confidence, identity, and coverage labels.`
        : "Copy the template and every structurally placed visible read on one equal-width coordinate grid, including shared insertion columns. Weak candidates are explicitly labeled and are not presented as accepted evidence.",
    );
    onExport(allReadsFastaItem, (doc, privacy) => {
      const gated = runSangerMsaCoordinateTextExport(
        planSangerFullCoordinateTextExports(doc).fasta,
        () => buildSangerFullCoordinateAlignedFasta(doc),
      );
      if (!gated.ok) {
        notify.warn(gated.reason);
        closeMenu();
        return;
      }
      navigator.clipboard.writeText(privacy.text(gated.value, ";")).then(
        () => flash(
          allReadsFastaItem,
          alignmentExportSummary.omittedUnalignedReadCount > 0
            ? `Copied; ${alignmentExportSummary.omittedUnalignedReadCount} unaligned omitted`
            : "Copied!",
          fullCoordinateFastaLabel,
        ),
        () => flash(allReadsFastaItem, "Failed", fullCoordinateFastaLabel),
      );
      closeMenu();
    });

    // ── 4. Copy every visible read without claiming an alignment ──────────────
    const visibleReadTotal = doc.reads.filter((read) => !read.viewState.hidden).length;
    const rawReadsLabel = `Copy visible reads as raw FASTA (${visibleReadTotal} ${visibleReadTotal === 1 ? "read" : "reads"})`;
    const rawReadsItem = createMenuItem(
      rawReadsLabel,
      visibleReadTotal === 0,
      "Copy every visible called-base sequence, including unaligned reads; template coordinates and insertion columns are not preserved",
    );
    if (visibleReadTotal > 0) {
      onExport(rawReadsItem, (doc, privacy) => {
        if (!visibleReadCount(doc)) return;
        const fasta = buildSangerVisibleReadsRawFasta(doc);
        navigator.clipboard.writeText(privacy.text(fasta, ";")).then(
          () => flash(rawReadsItem, "Copied!", rawReadsLabel),
          () => flash(rawReadsItem, "Failed", rawReadsLabel),
        );
        closeMenu();
      });
    }

    // ── 5. Copy Clustal from the same canonical coordinate grid ───────────────
    const clustalLabel = alignmentExportSummary.clustal.allowed
      ? alignmentExportSummary.omittedUnalignedReadCount > 0
        ? `Copy full-coordinate Clustal (${alignmentExportSummary.omittedUnalignedReadCount} unaligned omitted${weakPlacementSuffix})`
        : `Copy full-coordinate Clustal${weakPlacementSuffix ? ` (${weakPlacementSuffix.slice(2)})` : ""}`
      : "Full-coordinate Clustal unavailable (size limit)";
    const clustalItem = createMenuItem(
      clustalLabel,
      !alignmentExportSummary.clustal.allowed,
      alignmentExportSummary.clustal.allowed
        ? "Copy the same equal-width coordinate grid in Clustal format; read identifiers carry |accepted or |weak confidence suffixes"
        : formatSangerMsaCoordinateTextRefusal(alignmentExportSummary.clustal),
    );
    onExport(clustalItem, (doc, privacy) => {
      const gated = runSangerMsaCoordinateTextExport(
        planSangerFullCoordinateTextExports(doc).clustal,
        () => buildSangerFullCoordinateClustal(doc),
      );
      if (!gated.ok) {
        notify.warn(gated.reason);
        closeMenu();
        return;
      }
      navigator.clipboard.writeText(privacy.text(gated.value, ";")).then(
        () => flash(clustalItem, "Copied!", clustalLabel),
        () => flash(clustalItem, "Failed", clustalLabel),
      );
      closeMenu();
    });

    // ── 4a. Copy translation (current frame) ───────────────────────────
    // Copies the translation in one click, without selecting text by hand, for
    // pasting into BLAST or primer-design tools.
    const frameOff = state.translationFrame === "off";
    const currentFrameLabel = (() => {
      if (frameOff) return "Copy translation (frame off — enable a frame first)";
      if (state.translationFrame === "all") return "Copy translation (all 6 frames)";
      const f = state.translationFrame as number;
      return `Copy translation (frame ${f > 0 ? "+" : ""}${f})`;
    })();
    const currentFrameItem = createMenuItem(
      currentFrameLabel,
      frameOff,
      frameOff
        ? "Choose a frame in Tracks → Translation first."
        : "FASTA of the active reading frame's protein translation of the template",
    );
    if (!frameOff) {
      onExport(currentFrameItem, (doc, privacy) => {
        if (state.translationFrame === "off") return;
        const frames: Array<1 | 2 | 3 | -1 | -2 | -3> =
          state.translationFrame === "all"
            ? [1, 2, 3, -1, -2, -3]
            : [state.translationFrame];
        const fasta = buildTranslationFasta(
          doc.options.consensusOnly ? "Consensus" : doc.template.name,
          doc.options.consensusOnly ? consensusTranslationBases(computeSangerDocumentConsensus(doc)).bases : doc.template.sequence,
          frames,
          translateTemplate,
        );
        const orig = currentFrameItem.textContent ?? currentFrameLabel;
        navigator.clipboard.writeText(privacy.text(fasta, ";")).then(
          () => flash(currentFrameItem, "Copied!", orig),
          () => flash(currentFrameItem, "Failed", orig),
        );
        closeMenu();
      });
    }

    // ── 4b. Copy translation (all 6 frames) ───────────────────────
    const allFramesItem = createMenuItem(
      "Copy translation (all 6 frames)",
      false,
      "FASTA of all six reading frames (+1/+2/+3/−1/−2/−3) of the template",
    );
    onExport(allFramesItem, (doc, privacy) => {
      const fasta = buildTranslationFasta(
        doc.options.consensusOnly ? "Consensus" : doc.template.name,
        doc.options.consensusOnly ? consensusTranslationBases(computeSangerDocumentConsensus(doc)).bases : doc.template.sequence,
        [1, 2, 3, -1, -2, -3],
        translateTemplate,
      );
      navigator.clipboard.writeText(privacy.text(fasta, ";")).then(
        () => flash(allFramesItem, "Copied!", "Copy translation (all 6 frames)"),
        () => flash(allFramesItem, "Failed", "Copy translation (all 6 frames)"),
      );
      closeMenu();
    });

    menu.createDiv({ cls: "molbio-smsa-export-separator", attr: { role: "separator" } });

    // ── 5. Download PNG snapshot ──────────────────────────────────────────────
    const pngItem = createMenuItem("Download PNG snapshot");
    onExport(pngItem, (doc, privacy) => {
      closeMenu();
      return downloadMsaPng(doc, state);
    });

    // ── 5b. Download bounded SVG snapshot ────────────────────────────────────
    // SVG avoids canvas allocation, but still receives explicit cell, serialized
    // output, and viewBox-pixel budgets before any per-base strings are built.
    const svgItem = createMenuItem(
      "Download SVG snapshot",
      false,
      "Vector snapshot — full length for ordinary alignments; oversized inputs are visibly truncated within safe cell/output budgets.",
    );
    onExport(svgItem, (doc, privacy) => {
      closeMenu();
      return downloadMsaSvg(doc, state);
    });

    // ── 5c. Export PDF ─────────────────────────────────────────────
    // Wires `buildSangerPdf` into the Sanger Export menu.
    // Output is written to the report folder, next to the
    // existing markdown reports and the MSA-modal PDF (see saveMsaReportPdf in
    // msa-modal.ts). The item is disabled when there is no app handle, as on
    // preview surfaces that do not pass app into the export menu.
    const pdfDisabled = app == null;
    const pdfItem = createMenuItem(
      "Export PDF",
      pdfDisabled,
      pdfDisabled
        ? "PDF export requires a vault — open this MSA from a note first."
        : "Native PDF: alignment grid + per-read summary + consensus into your report folder",
    );
    if (!pdfDisabled && app) {
      onExport(pdfItem, (doc, privacy) => {
        closeMenu();
        return exportSangerMsaPdf(app, doc, state);
      });
    }

    const copyReport = createMenuItem("Copy Markdown Report");
    onExport(copyReport, async (doc, privacy) => {
      const checked = await prepareSangerReviewForExport(doc, app);
      const report = privacy.text(buildAlignmentReport(checked, state, privacy.isPrivate), ">");
      await privacy.assertCurrent();
      await navigator.clipboard.writeText(report);
      flash(copyReport, "Copied!", "Copy Markdown Report");
      closeMenu();
    });

    // ── 6. Download alignment report (Markdown) ───────────────────────────────
    const reportItem = createMenuItem("Download alignment report (Markdown)");
    onExport(reportItem, async (doc, privacy) => {
      if (app) {
        privacy = await prepareStandaloneReportSave(app, privacy, buildAlignmentReport(await prepareSangerReviewForExport(originalDoc, app), state, privacy.isPrivate));
        if (privacy.isPrivate) doc = originalDoc;
      }
      const report = privacy.text(buildAlignmentReport(await prepareSangerReviewForExport(doc, app), state, privacy.isPrivate), ">");
      await privacy.assertCurrent();
      downloadTextFile(`${doc.template.name}-alignment-report.md`, report, "text/markdown");
      closeMenu();
    });

  }

  // ── Open / close ───────────────────────────────────────────────────────────
  // Use fixed positioning so the menu escapes overflow:clip on .molbio-smsa-root
  function enabledMenuItems(): HTMLButtonElement[] {
    return menuItems.filter((item) => !item.disabled && item.getAttribute("aria-disabled") !== "true");
  }

  function focusMenuItem(index: number): void {
    const items = enabledMenuItems();
    if (items.length === 0) return;
    const next = ((index % items.length) + items.length) % items.length;
    items[next].focus();
  }

  const isMenuOpen = (): boolean => !menu.hasAttribute("hidden");

  function openMenu(firstIndex = 0): void {
    menu.replaceChildren();
    menuItems.length = 0;
    populateMenu(originalDoc);
    const activeDocument = btn.ownerDocument;
    if (menu.ownerDocument !== activeDocument) activeDocument.body.appendChild(menu);
    menu.removeAttribute("hidden");
    bindFixedPopoverPosition(btn, menu, isMenuOpen, 280, menuListeners)();
    bindWindowEscapeDismissal(menu, isMenuOpen, closeMenu, menuListeners);
    activeDocument.addEventListener("mousedown", onOutsideClick);
    menuListeners.push(() => activeDocument.removeEventListener("mousedown", onOutsideClick));
    btn.classList.add("is-active");
    btn.setAttribute("aria-expanded", "true");
    focusMenuItem(firstIndex);
  }

  function closeMenu(options: { restoreFocus?: boolean } = {}): void {
    menu.setAttribute("hidden", "");
    for (const unbind of menuListeners.splice(0)) unbind();
    btn.classList.remove("is-active");
    btn.setAttribute("aria-expanded", "false");
    if (options.restoreFocus ?? true) btn.focus({ preventScroll: true });
  }
  const stopMigrationListener = btn.onWindowMigrated?.(() => closeMenu({ restoreFocus: false }));
  if (stopMigrationListener) cleanups.push(stopMigrationListener);

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (menu.hasAttribute("hidden")) openMenu(); else closeMenu();
  });
  btn.addEventListener("keydown", (e) => {
    if (!["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) return;
    e.preventDefault();
    const index = e.key === "ArrowUp" ? -1 : 0;
    if (isMenuOpen()) focusMenuItem(index);
    else openMenu(index);
  });
  menu.addEventListener("keydown", (e) => {
    const items = enabledMenuItems();
    const currentIndex = items.indexOf(menu.ownerDocument.activeElement as HTMLButtonElement);
    switch (e.key) {
      case "Escape":
        e.preventDefault();
        closeMenu({ restoreFocus: true });
        break;
      case "ArrowDown":
        e.preventDefault();
        focusMenuItem(currentIndex + 1);
        break;
      case "ArrowUp":
        e.preventDefault();
        focusMenuItem(currentIndex - 1);
        break;
      case "Home":
        e.preventDefault();
        focusMenuItem(0);
        break;
      case "End":
        e.preventDefault();
        focusMenuItem(items.length - 1);
        break;
      case "Tab":
        closeMenu();
        break;
    }
  });

  const onOutsideClick = (e: MouseEvent) => {
    if (isMenuOpen() && !wrapper.contains(e.target as Node) && !menu.contains(e.target as Node)) {
      closeMenu({ restoreFocus: false });
    }
  };
}

// FASTA helpers

function buildFastaRecord(name: string, seq: string): string {
  // 60-char line wrapping per FASTA spec
  const lines: string[] = [`>${name}`];
  for (let i = 0; i < seq.length; i += 60) {
    lines.push(seq.slice(i, i + 60));
  }
  return lines.join("\n");
}

/**
 * Build the Sanger alignment report.
 *
 * The download path (`downloadTextFile`) emits a single .md file with no
 * sidecar folder, so unlike `MsaModal.saveMsaReport` we can't drop an
 * `alignment.svg` next to it. We embed the snapshot SVG **inline** in the
 * markdown via a raw `<svg>` element — Obsidian, GitHub, and most CommonMark
 * viewers render inline SVG, so the operator sees the alignment image when
 * opening the file regardless of viewer.
 *
 * Long alignments are capped by `buildMsaSnapshotSvg`; the embedded safety
 * banner discloses a bounded prefix. Full-coordinate text exports have their
 * own allocation preflight; raw visible-read FASTA remains the unaligned
 * recovery path. PDF intentionally contains summary and consensus context.
 */
export function buildAlignmentReport(source: SangerMSADocument, state: MSAViewState, isPrivate = false): string {
  const { doc, gate } = reviewForExport(source);
  const now = localDateTime();
  const counts = confidenceCounts(doc);
  const lines: string[] = [
    "---",
    "molbio-kind: alignment",
    ...(isPrivate ? ["private: true"] : []),
    "---",
    "",
    `# Alignment Report: ${doc.template.name}`,
    `Generated: ${now}`,
    "",
    `## Summary`,
    doc.options.consensusOnly
      ? `- Alignment: ${doc.template.sequence.length.toLocaleString()} columns; no template`
      : `- Template: ${doc.template.name} (${doc.template.sequence.length.toLocaleString()} bp)`,
    `- Reads: ${visibleReadCount(doc)} visible of ${doc.reads.length}`,
    `- Accepted: ${gate?.accepted ?? counts.accepted}; Weak: ${counts.weak}; Does not align: ${counts.unaligned}; Hidden: ${doc.reads.length - visibleReadCount(doc)}`,
    ...(gate ? [
      `- Review: ${gate.status}; ${gate.verdictLabel}`,
      `- Scope: ${gate.scopeSummary}`,
      ...gate.warningReasons.map(reason => `- ${reason}`),
      "- Alignment evidence alone does not verify the whole reference; use the saved review and its reference intervals.",
    ] : [`- Review: ${referenceFreeReview(doc)}`, ...ambiguousReadLabels(doc).map(label => `- ${label}`)]),
    "",
    `## Reads`,
    "",
    doc.options.consensusOnly
      ? "| Read | Alignment columns | Length | Consensus identity | Differences | Placement |"
      : "| Read | Reference range | Length | Identity | Differences | Placement |",
    "|------|-----------------|--------|----------|------------|-----------|",
  ];
  for (const read of doc.reads) {
    if (read.viewState.hidden) continue;
    const a = read.alignment;
    const idPct = a.templateStart > 0 ? formatIdentityPct(a.pairwiseIdentity) : "—";
    const placement = sangerPlacementLabel(a.placement, a.circularReferenceLength) || alignmentConfidence(a);
    const exclusion = gate?.participation.get(read) === "duplicate" ? "Duplicate trace" : sangerReadNonEvidenceLabel(read, doc.template);
    lines.push(
      `| ${read.name} | ${formatReadRange(read, doc.template)} | ${read.sequence.length} | ${idPct} | ${readDifferenceCount(read)} | ${placement}${exclusion ? " · " + exclusion : ""} |`
    );
  }

  const differences = buildEnrichedMismatchIndex(doc);
  if (differences.totalCount) {
    lines.push("", "## Differences", "");
    for (const mm of differences.items) lines.push(`- ${mm.readName} · ${mm.type} · ${differenceLabel(mm)}`);
    if (differences.truncated) lines.push(`Showing ${differences.items.length} of ${differences.totalCount} differences.`);
  }

  // Inline alignment grid SVG. Guarded so we don't dump a half-
  // megabyte vector blob into the report for 200 kbp templates — falls back
  // to a precise refusal reason and the complete aligned-FASTA recovery path.
  const visibleReads = visibleReadCount(doc);
  if (doc.template.sequence.length > 0 && visibleReads > 0) {
    const templateLen = doc.template.sequence.length;
    // Soft cap: alignments wider than ~50k columns produce SVGs that bloat
    // the report markdown to multi-MB.
    const MAX_INLINE_COLS = 50_000;
    if (templateLen <= MAX_INLINE_COLS) {
      try {
        const svg = buildMsaSnapshotSvg(doc, state);
        lines.push("", "## Alignment grid", "", svg);
      } catch (error) {
        const reason = error instanceof Error ? error.message : "unknown SVG rendering error";
        lines.push(
          "",
          "## Alignment grid",
          "",
          `_Could not render alignment grid: ${reason}. Try **Copy full-coordinate aligned FASTA** for the aligned reads if they fit the size limit. **Copy visible reads as raw FASTA** remains available for every visible read without gaps. PDF includes a difference overview and consensus summary._`,
        );
      }
    } else {
      lines.push(
        "",
        "## Alignment grid",
        "",
        `_Alignment is ${templateLen.toLocaleString()} columns wide — above the 50,000-column inline-report limit. Try **Copy full-coordinate aligned FASTA** for the aligned reads if they fit the size limit. **Copy visible reads as raw FASTA** remains available for every visible read without gaps. SVG shows a snapshot. PDF includes a difference overview and consensus summary._`,
      );
    }
  }

  // Consensus
  const bases = sangerConsensusSequence(computeSangerDocumentConsensus(doc));
  const consensusModeLabel = doc.options.consensusMode === "phred-weighted"
    ? "Phred-weighted vote"
    : "Majority vote";
  lines.push("", `## Consensus Sequence (${consensusModeLabel})`, "", `\`\`\``, bases, `\`\`\``);

  return lines.join("\n");
}

function downloadTextFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement("a");
  a.href     = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// ─────────────────────────────────────────────────────────────────────────────
// Sanger PDF export menu wiring
// ─────────────────────────────────────────────────────────────────────────────
//
// Wires `buildSangerPdf` (from src/util/pdf-export.ts) into the Sanger Export
// menu. Matches the location convention used by `MsaModal.saveMsaReportPdf`:
// output lands in the report folder so the PDF sits next to the markdown
// report of the same MSA.
//
// Why downloadTextFile is not reused for the PDF:
//   - `downloadTextFile` emits via a Blob anchor, which triggers a browser
//     download dialog and bypasses the vault entirely.
//   - PDFs are binary artifacts that should be indexable and linkable in the
//     vault (same rationale as the MSA-modal PDF). The standard in-tree
//     pattern is `app.vault.createBinary` so the vault event pipeline fires.
//
// Export-level helper rather than buried in renderExportMenu so it can be
// unit-tested without instantiating the entire export menu DOM.

function renderDifferenceOverview(doc: SangerMSADocument, reads: SangerRead[]): SangerPdfInput["gridPng"] {
  if (typeof document === "undefined" || !reads.length || !doc.template.sequence.length) return;
  const canvas = document.createElement("canvas");
  canvas.width = 800;
  const shown = reads.slice(0, 24);
  canvas.height = shown.length * 20 + 24;
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) return;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.font = "12px sans-serif";
  const x = (bp: number) => 162 + (bp - 1) * 620 / doc.template.sequence.length;
  ctx.fillStyle = "#333";
  ctx.fillText("1 bp", 162, 13);
  ctx.fillText(`${doc.template.sequence.length} bp`, 728, 13);
  shown.forEach((read, i) => {
    const y = 22 + i * 20;
    ctx.fillStyle = "#333";
    ctx.fillText(read.name, 4, y + 9, 150);
    ctx.fillStyle = "#7897ae";
    for (const span of sangerReferenceSegments(read.alignment, doc.template)) ctx.fillRect(x(span.start), y + 3, x(span.end + 1) - x(span.start), 5);
    ctx.fillStyle = "#a03132";
    for (const bp of readDifferencePositions(read)) ctx.fillRect(x(bp), y, 2, 11);
  });
  const encoded = canvas.toDataURL("image/png")?.split(",")[1];
  if (!encoded) return;
  return { data: Uint8Array.from(atob(encoded), c => c.charCodeAt(0)), width: canvas.width, height: canvas.height,
    caption: `Read placements and differences (red marks) · ${shown.length} of ${reads.length} visible reads` };
}

export function buildSangerPdfInputFromDoc(source: SangerMSADocument): SangerPdfInput {
  const { doc, gate } = reviewForExport(source);
  const templateLen = doc.template.sequence.length;
  const visibleReads = doc.reads.filter((r) => !r.viewState.hidden);
  const reads = visibleReads.map((r) => {
    const a = r.alignment;
    // Coverage = (template positions spanned by the aligned read) / template
    // length. Falls back to 0 when the template is empty (consensus-only).
    const spanned = sangerAlignedReferenceLength(a, templateLen);
    const coverage = templateLen === 0 ? 0 : spanned / templateLen;
    return {
      name:     r.name,
      identity: a.pairwiseIdentity ?? 0,
      coverage,
      length:   r.sequence.length,
      status: a.placement?.status === "ambiguous" ? "ambiguous" as const : alignmentConfidence(a),
      placement: sangerPlacementLabel(a.placement, a.circularReferenceLength),
      exclusion: sangerReadNonEvidenceLabel(r, doc.template) || (gate?.participation.get(r) === "duplicate" ? "Duplicate trace" : undefined),
      rawLength: a.coverageReadLength ?? r.sequence.length,
      alignedLength: a.alignedReadBases,
      rawCoverage: a.readCoverage,
    };
  });
  const consensus = sangerConsensusSequence(computeSangerDocumentConsensus(doc));
  const gridPng = renderDifferenceOverview(doc, visibleReads);
  return {
    ...(gridPng ? { gridPng } : {}),
    title:    `${doc.template.name} — Sanger MSA`,
    template: { name: doc.template.name, sequence: doc.template.sequence },
    consensusOnly: doc.options.consensusOnly || doc.template.templateSource === "synthesized",
    hiddenReads: doc.reads.length - visibleReads.length,
    reviewSummary: [gate ? `${gate.status}; ${gate.verdictLabel}. ${gate.scopeSummary.replace(/–/g, "-")}` : referenceFreeReview(doc),
      ...(doc.reviewExportWarning ? [doc.reviewExportWarning] : []), ...ambiguousReadLabels(doc), ...(doc.missingReadNames?.length ? ["Read missing: " + doc.missingReadNames.join(", ")] : [])].join(" · "),
    reads,
    consensus,
  };
}

/**
 * Entry point invoked from the "Export PDF" menu item. Builds
 * the PDF via `buildSangerPdf`, allocates a unique path in the report
 * folder, and writes the bytes via `app.vault.createBinary`.
 * Surfaces success/failure through `notify`.
 */
export async function exportSangerMsaPdf(
  app: App,
  doc: SangerMSADocument,
  _state: MSAViewState,
): Promise<void> {
  const prepared = await prepareSangerExport(doc, app);
  doc = prepared.doc;
  const folder = configuredReportFolder(app);
  // Best-effort folder ensure, matching the saveMsaReportPdf pattern in
  // msa-modal.ts (concurrent creates are tolerated).
  try {
    await ensureGeneratedOutputFolder(app, folder);
  } catch {
    /* may have been created concurrently — try the write below */
  }

  // Stable, sortable filename stem. Mirrors the stamp shape used by the
  // MSA Builder (`MSA-YYYY-MM-DD-HHMM`) so the two artifact families read
  // consistently in the vault file browser.
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}`;
  const safeStem = (doc.template.name || "sanger-msa")
    .replace(/[\s/\\:*?"<>|]+/g, "_")
    .replace(/^_+|_+$/g, "")
    || "sanger-msa";
  const desiredPath = `${folder}/${safeStem}-sanger-msa-${stamp}.pdf`;
  const pdfPath = findUnusedVaultPath(app, desiredPath);

  try {
    const input = buildSangerPdfInputFromDoc(await prepareSangerReviewForExport(doc, app));
    input.title += prepared.privacy.notices.size ? ". " + [...prepared.privacy.notices].join(" ") : "";
    const pdfBytes = buildSangerPdf(input);
    // vault.createBinary takes ArrayBuffer; slice to the exact length so
    // we don't carry any unused Uint8Array capacity into the vault file.
    const ab = pdfBytes.buffer.slice(
      pdfBytes.byteOffset,
      pdfBytes.byteOffset + pdfBytes.byteLength,
    ) as ArrayBuffer;
    await prepared.privacy.assertCurrent();
    // Keep ownership if the payload write fails or the export is interrupted.
    await writeWithPrivateOwnership(app, { privacy: prepared.privacy,
      sourcePaths: doc.sourceRevision?.path ? [doc.sourceRevision.path] : doc.template.sourcePath ? [doc.template.sourcePath] : [] },
      { path: pdfPath, content: ab });
    notify.ok(`Saved Sanger PDF: ${pdfPath}`);
  } catch (err) {
    notify.error("Failed to export Sanger PDF.", err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// MSA snapshot export (PNG + SVG)
// ─────────────────────────────────────────────────────────────────────────────
//
// PNG path allocates an HTMLCanvasElement at `NAME_W + templateLen * CELL`
// pixels wide. Chromium silently caps canvas dimensions at 16384 px and at
// ≥ 200 kbp templates the renderer crashes outright. We clamp the canvas
// width to MSA_SNAPSHOT_MAX_CANVAS_WIDTH (well below the 16384 hard cap),
// surface a Notice when truncation occurs, and expose a separately budgeted
// vector SVG snapshot. Full-coordinate aligned FASTA has a separate text/grid
// budget; raw visible-read FASTA remains available without alignment claims.
// PDF uses a bounded difference overview.

/** Cell width per base in the snapshot grid (must match downloadMsaPng). */
const MSA_SNAPSHOT_CELL_PX = SANGER_MSA_SNAPSHOT_CELL_PX;
/** Left name-panel width in the snapshot. */
const MSA_SNAPSHOT_NAME_W = SANGER_MSA_SNAPSHOT_NAME_WIDTH_PX;
/** Right-edge padding (in CELL units) in the snapshot. */
const MSA_SNAPSHOT_RIGHT_PAD_CELLS = 3;
/**
 * Maximum allowed canvas width (px) before clamping the snapshot.
 * Chromium hard-caps canvases at 16384 px; we sit safely below that so a
 * stray drawBase pass on the right edge can't trip the hard cap.
 */
export const MSA_SNAPSHOT_MAX_CANVAS_WIDTH = SANGER_MSA_PNG_MAX_WIDTH_PX;

function sangerMsaSvgPlanForDocument(
  doc: SangerMSADocument,
  state: Pick<MSAViewState, "showConsensusRow">,
): SangerMsaSvgPlan {
  return planSangerMsaSvg(
    doc.template.sequence.length,
    doc.reads
      .filter((read) => !read.viewState.hidden)
      .map((read) => read.alignment.alignedRead.length),
    !doc.options.consensusOnly && state.showConsensusRow,
  );
}

export interface MsaSnapshotSize {
  /** Final canvas width in px (clamped to MSA_SNAPSHOT_MAX_CANVAS_WIDTH). */
  canvasW: number;
  /** Whether the canvas width was clamped below the requested width. */
  clamped: boolean;
  /**
   * Template bp covered by the (possibly clamped) canvas, computed from the
   * grid geometry: floor((canvasW - NAME_W - rightPad) / CELL).
   * When `clamped` is false this equals templateLen.
   */
  truncatedBp: number;
  /** Original (unclamped) canvas width — for diagnostics / Notice copy. */
  requestedCanvasW: number;
}

/**
 * Compute the snapshot canvas width and detect truncation.
 *
 * Pure / DOM-free so unit tests can exercise the clamp boundary without
 * stubbing the HTMLCanvasElement API.
 */
export function computeMsaSnapshotSize(
  templateLen: number,
  maxWidth: number = MSA_SNAPSHOT_MAX_CANVAS_WIDTH,
): MsaSnapshotSize {
  const cell = MSA_SNAPSHOT_CELL_PX;
  const nameW = MSA_SNAPSHOT_NAME_W;
  const rightPad = cell * MSA_SNAPSHOT_RIGHT_PAD_CELLS;
  const safeLen = Math.max(0, templateLen | 0);
  const requestedCanvasW = nameW + safeLen * cell + rightPad;
  const canvasW = Math.min(requestedCanvasW, maxWidth);
  const clamped = requestedCanvasW > maxWidth;
  // Bp that actually fit in the clamped canvas (template columns drawn).
  const usableWidth = Math.max(0, canvasW - nameW - rightPad);
  const truncatedBp = clamped ? Math.floor(usableWidth / cell) : safeLen;
  return { canvasW, clamped, truncatedBp, requestedCanvasW };
}

// Exported so tests can drive the real canvas-allocation path end-to-end with
// a DOM shim, without stubbing the function under test.
export async function downloadMsaPng(doc: SangerMSADocument, state: MSAViewState, app?: App): Promise<void> {
  let privacy: StandaloneExportPrivacy;
  try { const prepared = await prepareSangerExport(doc, app); doc = prepared.doc; privacy = prepared.privacy; await privacy.assertCurrent(); }
  catch (error) { notify.error("Export alignment", error); return; }
  // Canvas-based MSA snapshot: ruler + template + consensus + visible reads
  const CELL = MSA_SNAPSHOT_CELL_PX;
  const ROW_H = 22;
  const RULER_H = 20;
  const NAME_W = MSA_SNAPSHOT_NAME_W;
  const templateLen = doc.template.sequence.length;
  const visibleReads = doc.reads.filter(r => !r.viewState.hidden);

  // Rows: ruler, template, consensus (if showing), reads
  const rowCount = 1 + (doc.options.consensusOnly ? 0 : 1) + (state.showConsensusRow ? 1 : 0) + visibleReads.length;

  // Clamp canvas width below Chromium's 16384 px hard cap.
  // For 60 kbp templates the unclamped width is ~840 003 px → silent truncation;
  // at ~200 kbp the renderer crashes. We clamp + emit a Notice that points the
  // user at bounded SVG or the separately preflighted aligned FASTA option.
  const plan = planSangerMsaPng(templateLen, rowCount);
  if (!plan.allowed) {
    notify.warn(plan.reason ?? "PNG snapshot refused safely. Hide reads or export a smaller alignment.");
    return;
  }
  const canvasW = plan.canvasWidth;
  const canvasH = plan.canvasHeight;
  // Effective template columns drawable inside the bounded canvas.
  const drawableCols = plan.drawableColumns;

  if (plan.truncated) {
    notify.warn(
      `Snapshot truncated to first ${drawableCols.toLocaleString()} bp to stay within ${plan.pixelCount.toLocaleString()} pixels / ${(plan.estimatedRawBytes / 1024 / 1024).toFixed(1)} MiB raw — try “Copy full-coordinate aligned FASTA” for the placed-read grid (independently size-limited), or “Copy visible reads as raw FASTA” for every visible read without claiming alignment; SVG export is bounded and PDF includes the difference overview and consensus summary.`,
    );
  }

  const canvas = document.createElement("canvas");
  canvas.width  = canvasW;
  canvas.height = canvasH + privacy.notices.size * 18;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  // Background
  ctx.fillStyle = "#1e1e2e";
  ctx.fillRect(0, 0, canvasW, canvasH);

  const BASE_COLORS: Record<string, string> = {
    A: "#27ae60", C: "#2980b9", G: "#f39c12", T: "#c0392b", N: "#666", "−": "#444",
  };

  function drawBase(b: string, col: number, rowY: number): void {
    // Defence-in-depth: don't paint outside the clamped canvas right edge.
    if (col >= drawableCols) return;
    const x = NAME_W + col * CELL;
    ctx!.fillStyle = BASE_COLORS[b.toUpperCase()] ?? "#888";
    ctx!.fillRect(x + 1, rowY + 2, CELL - 2, ROW_H - 4);
    ctx!.fillStyle = "#fff";
    ctx!.font = "bold 11px monospace";
    ctx!.textAlign = "center";
    ctx!.fillText(b, x + CELL / 2, rowY + ROW_H / 2 + 3);
  }

  // Position ruler — also bounded by drawableCols so tick marks don't overshoot.
  ctx.fillStyle = "#555";
  ctx.font = "11px monospace";
  ctx.textAlign = "left";
  const rulerMax = Math.min(templateLen, drawableCols);
  for (let p = 10; p <= rulerMax; p += 10) {
    const x = NAME_W + (p - 1) * CELL;
    ctx.fillStyle = "#888";
    ctx.fillText(String(p), x, RULER_H - 3);
    ctx.fillStyle = "#555";
    ctx.fillRect(x, 0, 1, RULER_H - 8);
  }

  let rowY = RULER_H;

  if (!doc.options.consensusOnly) {
    // Template row
    ctx.fillStyle = "#aaa";
    ctx.font = "11px sans-serif";
    ctx.textAlign = "left";
    ctx.fillText("Template", 4, rowY + ROW_H / 2 + 3);
    const templateDrawLen = Math.min(doc.template.sequence.length, drawableCols);
    for (let i = 0; i < templateDrawLen; i++) {
      drawBase(doc.template.sequence[i], i, rowY);
    }
    rowY += ROW_H;
  }

  // Consensus row
  if (state.showConsensusRow) {
    const { bases, insertions } = computeSangerDocumentConsensus(doc);
    ctx.textAlign = "left";
    ctx.fillStyle = "#aaa";
    ctx.font = "11px sans-serif";
    ctx.fillText(insertions.length ? "Consensus (+ insert)" : "Consensus", 4, rowY + ROW_H / 2 + 3, NAME_W - 8);
    const consensusDrawLen = Math.min(bases.length, drawableCols);
    for (let i = 0; i < consensusDrawLen; i++) {
      drawBase(bases[i], i, rowY);
    }
    ctx.fillStyle = "#e38b00";
    ctx.textAlign = "center";
    ctx.font = "bold 10px monospace";
    for (const { after } of insertions) if (after <= drawableCols) {
      ctx.fillText("+", NAME_W + after * CELL - 1, rowY + 8);
    }
    rowY += ROW_H;
  }

  // Read rows
  for (const read of visibleReads) {
    ctx.fillStyle = "#888";
    ctx.textAlign = "left";
    ctx.font = "11px sans-serif";
    ctx.fillText(read.name.slice(0, 18), 4, rowY + ROW_H / 2 + 3, NAME_W - 8);
    const start = read.alignment.templateStart > 0 ? read.alignment.templateStart - 1 : 0;
    const wraps = doc.template.topology === "circular"
      && read.alignment.circularReferenceLength === templateLen;
    let col = start;
    for (let i = 0; i < read.alignment.alignedRead.length; i++) {
      const t = read.alignment.alignedTemplate[i]?.toUpperCase();
      const r = read.alignment.alignedRead[i]?.toUpperCase();
      if (t && t !== "-") {
        const displayCol = wraps ? col % templateLen : col;
        if (r && r !== "-" && displayCol < drawableCols) drawBase(r, displayCol, rowY);
        col++;
        if (!wraps && col >= drawableCols) break;
      }
    }
    rowY += ROW_H;
  }

  let privacyLine = 0;
  ctx.fillStyle = "#cccccc"; ctx.font = "11px sans-serif"; ctx.textAlign = "left";
  for (const note of privacy.notices) ctx.fillText(note, 6, canvasH + 14 + privacyLine++ * 18, canvasW - 12);
  canvas.toBlob(viewAction("Export alignment", async blob => {
    if (!blob) return;
    try { await privacy.assertCurrent(); }
    catch (error) { notify.error("Export alignment", error); return; }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${doc.template.name}-msa-snapshot.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }), "image/png");
}

/**
 * Bounded SVG export fallback for long alignments.
 *
 * Vector format avoids canvas allocation but does not make output construction
 * free. A pure preflight caps emitted cells, estimated bytes, and viewBox
 * pixels; oversized inputs get a clearly labelled prefix snapshot. Schema mirrors the PNG layout:
 * background rect + position ruler + template row + (optional) consensus
 * row + visible-read rows. Each row gets one `<text>` for the row name so
 * SVG-scrapers can correlate row geometry with the underlying read.
 */
export function buildMsaSnapshotSvg(
  doc: SangerMSADocument,
  state: MSAViewState,
): string {
  const CELL = MSA_SNAPSHOT_CELL_PX;
  const ROW_H = 22;
  const RULER_H = 20;
  const NAME_W = MSA_SNAPSHOT_NAME_W;
  const BASE_COLORS: Record<string, string> = {
    A: "#27ae60", C: "#2980b9", G: "#f39c12", T: "#c0392b", N: "#666", "−": "#444",
  };

  const templateLen = doc.template.sequence.length;
  const visibleReads = doc.reads.filter(r => !r.viewState.hidden);
  const plan = sangerMsaSvgPlanForDocument(doc, state);
  if (!plan.allowed) throw new Error(formatSangerMsaSvgRefusal(plan));
  const drawableCols = plan.drawableColumns;
  const width = plan.width;
  const height = plan.height;

  // Build cell-color cache so we don't have to re-stringify per base.
  function colorFor(b: string): string {
    return BASE_COLORS[b.toUpperCase()] ?? "#888";
  }

  // SVG-safe XML escape for read names + base glyphs.
  function xml(s: string): string {
    return s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  function drawBaseSvg(b: string, col: number, rowY: number): string {
    const x = NAME_W + col * CELL;
    const fill = colorFor(b);
    const cx = x + CELL / 2;
    const cy = rowY + ROW_H / 2 + 3;
    return (
      `<rect x="${x + 1}" y="${rowY + 2}" width="${CELL - 2}" height="${ROW_H - 4}" fill="${fill}"/>` +
      `<text x="${cx}" y="${cy}" fill="#fff" font-family="monospace" font-size="9" font-weight="bold" text-anchor="middle">${xml(b)}</text>`
    );
  }

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
  );
  // Background
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="#1e1e2e"/>`);

  // Position ruler ticks + labels
  for (let p = 10; p <= drawableCols; p += 10) {
    const x = NAME_W + (p - 1) * CELL;
    parts.push(`<rect x="${x}" y="0" width="1" height="${RULER_H - 8}" fill="#555"/>`);
    parts.push(
      `<text x="${x}" y="${RULER_H - 3}" fill="#888" font-family="monospace" font-size="8">${p}</text>`,
    );
  }

  let rowY = RULER_H;

  if (!doc.options.consensusOnly) {
    // Template row
    parts.push(
      `<text x="4" y="${rowY + ROW_H / 2 + 3}" fill="#aaa" font-family="sans-serif" font-size="9">Template</text>`,
    );
    for (let i = 0; i < drawableCols; i++) {
      parts.push(drawBaseSvg(doc.template.sequence[i], i, rowY));
    }
    rowY += ROW_H;
  }

  // Consensus row
  if (state.showConsensusRow) {
    const { bases, insertions } = computeSangerDocumentConsensus(doc);
    parts.push(
      `<text x="4" y="${rowY + ROW_H / 2 + 3}" fill="#aaa" font-family="sans-serif" font-size="9">${insertions.length ? "Consensus (+ insert)" : "Consensus"}</text>`,
    );
    for (let i = 0; i < Math.min(bases.length, drawableCols); i++) {
      parts.push(drawBaseSvg(bases[i], i, rowY));
    }
    for (const { after, bases: inserted } of insertions) if (after <= drawableCols) {
      parts.push('<text x="' + (NAME_W + after * CELL - 1) + '" y="' + (rowY + 8)
        + '" fill="#e38b00" text-anchor="middle" font-size="10"><title>Insertion after ' + after + ' of '
        + inserted.length + ' bp</title>+</text>');
    }
    rowY += ROW_H;
  }

  // Read rows — one <text> per read for the name, then per-base rect+text.
  for (const read of visibleReads) {
    parts.push(
      `<text x="4" y="${rowY + ROW_H / 2 + 3}" fill="#888" font-family="sans-serif" font-size="9">${xml(read.name.slice(0, 18))}</text>`,
    );
    const start = read.alignment.templateStart > 0 ? read.alignment.templateStart - 1 : 0;
    const wraps = doc.template.topology === "circular"
      && read.alignment.circularReferenceLength === templateLen;
    let col = start;
    for (let i = 0; i < read.alignment.alignedRead.length; i++) {
      const t = read.alignment.alignedTemplate[i]?.toUpperCase();
      const r = read.alignment.alignedRead[i]?.toUpperCase();
      if (t && t !== "-") {
        const displayCol = wraps ? col % templateLen : col;
        if (r && r !== "-" && displayCol < drawableCols) parts.push(drawBaseSvg(r, displayCol, rowY));
        col++;
        if (!wraps && col >= drawableCols) break;
      }
    }
    rowY += ROW_H;
  }

  if (plan.truncated) {
    const bannerY = height - 22;
    parts.push(
      `<rect x="0" y="${bannerY}" width="${width}" height="22" fill="#4b2630" data-export-truncated="true"/>`,
    );
    parts.push(
      `<text x="8" y="${bannerY + 15}" fill="#fff" font-family="sans-serif" font-size="10">${xml(`Safety limit: first ${drawableCols.toLocaleString()} of ${templateLen.toLocaleString()} columns. Full-coordinate aligned FASTA has an independent size limit; raw visible-read FASTA remains available without claiming alignment. PDF includes the difference overview and consensus summary.`)}</text>`,
    );
  }

  parts.push(`</svg>`);
  return parts.join("");
}

export async function downloadMsaSvg(doc: SangerMSADocument, state: MSAViewState, app?: App): Promise<void> {
  let privacy: StandaloneExportPrivacy;
  try { const prepared = await prepareSangerExport(doc, app); doc = prepared.doc; privacy = prepared.privacy; }
  catch (error) { notify.error("Export alignment", error); return; }
  const plan = sangerMsaSvgPlanForDocument(doc, state);
  if (!plan.allowed) {
    notify.warn(formatSangerMsaSvgRefusal(plan));
    return;
  }
  if (plan.truncated) notify.warn(formatSangerMsaSvgTruncation(plan));
  try {
    await privacy.assertCurrent();
    const svg = buildMsaSnapshotSvg(doc, state);
    const element = new window.DOMParser().parseFromString(svg, "text/html").querySelector("svg")!;
    privacy.svg(element);
    downloadTextFile(`${doc.template.name}-msa-snapshot.svg`, element.outerHTML, "image/svg+xml");
  } catch (error) {
    notify.warn(error instanceof Error ? error.message : "SVG snapshot refused safely.");
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Read track (drag handle + show/hide controls)
// ─────────────────────────────────────────────────────────────────────────────

function buildReadTrack(
  read:            SangerRead,
  doc:             SangerMSADocument,
  cw:              number,
  cleanups:        (() => void)[],
  state:           MSAViewState,
  rebuild:         () => void,
): HTMLElement {
  const isCollapsed = readCollapsed(read);
  const cls = ["molbio-smsa-track", "molbio-smsa-read-track"];
  const confidence = alignmentConfidence(read.alignment);
  cls.push(`is-confidence-${confidence}`);
  if (isCollapsed) cls.push("is-collapsed");
  if (read.viewState.trim !== null) cls.push("is-trimmed");
  if (state.selectedReadId === read.id) cls.push("is-selected", "is-selected-read");

  const track = document.createElement("div");
  track.className = cls.join(" ");
  track.dataset.readId = read.id;
  track.dataset.readCoverage = String(read.alignment.readCoverage);
  track.dataset.coverageSufficient = String(hasSufficientReadCoverage(read.alignment));
  track.dataset.traceVisible = String(shouldRenderReadTraceLane(read, doc, state.readDensity));
  track.setAttribute("role", "row");
  track.setAttribute("aria-selected", String(state.selectedReadId === read.id));
  track.setAttribute("tabindex", "0");
  setPassiveSangerHint(
    track,
    `${read.name} · ${formatReadCoveragePct(read.alignment)} read coverage${hasSufficientReadCoverage(read.alignment) ? "" : " · insufficient for confirmation"} · click to select`,
  );
  // min-width so the track (containing block for the sticky name panel) is
  // wide enough for position:sticky left-stick to work when body is scrolled.
  track.style.minWidth = trackMinWidth(cw);
  track.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    if (isInteractiveSelectionTarget(event.target instanceof HTMLElement ? event.target : null)) return;
    event.preventDefault();
    selectSangerRead(read.id, doc, state, { scrollRow: false });
  });

  // ── Drag handle ──────────────────────────────────────────────────
  // In a trace review the review's alignment places the read, so the column
  // stays a spacer that keeps template columns aligned.
  if (state.surface === "trace-review") {
    const spacer = document.createElement("div");
    spacer.className = "molbio-smsa-drag-handle is-template-spacer";
    spacer.setAttribute("aria-hidden", "true");
    track.appendChild(spacer);
  } else {
    appendReadDragHandle(track, read, doc, cleanups, state, rebuild);
  }

  // ── Left name panel ───────────────────────────────────────────────────────
  const readContentId = `molbio-smsa-read-content-${++sangerMsaReadContentId}`;
  renderReadNamePanel(
    track,
    read,
    doc,
    isCollapsed,
    state,
    rebuild,
    cw,
    cleanups,
    readContentId,
  );

  // A collapsed read that does not align says so in the empty lane beside its name.
  if (isCollapsed && confidence === "unaligned") {
    const verdict = document.createElement("span");
    verdict.className = "molbio-smsa-meta-value is-red molbio-smsa-collapsed-verdict";
    verdict.textContent = "Does not align";
    track.appendChild(verdict);
  }

  // ── Right seq area ────────────────────────────────────────────────────────
  const seqWrap = document.createElement("div");
  seqWrap.id = readContentId;
  seqWrap.className = "molbio-smsa-seq-wrap";
  seqWrap.setAttribute("role", "region");
  // Obsidian paints aria-label as a hover tooltip. Reference the visible read
  // name instead so dwelling over bases never covers the trace with chrome.
  seqWrap.setAttribute("aria-labelledby", `${readContentId}-label`);
  track.appendChild(seqWrap);
  if (!isCollapsed) {
    // flex inline overrides the CSS `flex:1; min-width:0` shorthand so the track
    // expands to full content width — required for position:sticky on the name
    // panel to have a wide enough containing block for left-stick to work.
    seqWrap.style.flex = `0 0 ${cw}px`;
    const seqArea = document.createElement("div");
    seqArea.className = "molbio-smsa-seq-area";
    seqArea.style.width = `${cw}px`;
    seqWrap.appendChild(seqArea);
    renderReadContent(seqArea, read, doc, cleanups, state);
  } else {
    seqWrap.setAttribute("hidden", "");
  }

  return track;
}

// ─────────────────────────────────────────────────────────────────────────────
// Drag handle wiring
// ─────────────────────────────────────────────────────────────────────────────

function appendReadDragHandle(
  track:    HTMLElement,
  read:     SangerRead,
  doc:      SangerMSADocument,
  cleanups: (() => void)[],
  state:    MSAViewState,
  rebuild:  () => void,
): void {
  const handle = track.ownerDocument.createElement("div");
  handle.className = "molbio-smsa-drag-handle";
  handle.setAttribute("aria-label", "Drag to reposition read");
  setPassiveSangerHint(handle, "Drag to reposition");
  handle.setAttribute("role", "slider");
  handle.setAttribute("tabindex", "0");
  handle.setAttribute("aria-valuemin", "1");
  handle.setAttribute("aria-valuemax", String(doc.template.sequence.length));
  handle.setAttribute("aria-valuenow", String(read.alignment.templateStart || 1));
  handle.setAttribute("aria-valuetext", `${read.alignment.templateStart || 1} bp`);
  track.appendChild(handle);

  // Drag affordance dots (subtle visual baseline)
  const dots = handle.ownerDocument.createElement("span");
  dots.className = "molbio-smsa-drag-dots";
  dots.setAttribute("aria-hidden", "true");
  dots.textContent = "↔";
  handle.appendChild(dots);

  // ── Ghost position indicator (appended to body for position:fixed support) ─
  const ghost = handle.ownerDocument.createElement("div");
  ghost.className = "molbio-smsa-drag-ghost";
  cleanups.push(wireDragHandle(handle, ghost, track, read, doc, state, rebuild));
}


function wireDragHandle(
  handle:  HTMLElement,
  ghost:   HTMLElement,
  track:   HTMLElement,
  read:    SangerRead,
  doc:     SangerMSADocument,
  state:   MSAViewState,
  rebuild: () => void,
): () => void {
  let disposed = false;
  let dragDocument: Document | null = null;
  let stopMigration: (() => void) | undefined;
  let pointerId     = -1;
  let startClientX  = 0;
  let startOffset   = 0; // template position at drag start (1-based)
  let currentDxBp   = 0;

  function cancelDrag(): void {
    if (!dragDocument) return;
    dragDocument.defaultView?.removeEventListener("blur", cancelDrag);
    dragDocument.defaultView?.removeEventListener("pagehide", cancelDrag);
    dragDocument = null;
    stopMigration?.();
    stopMigration = undefined;
    try {
      if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
    } catch {
      // The browser can release capture as a track is removed.
    }
    track.classList.remove("is-dragging");
    // Reset transform on seq-wrap
    const seqWrap = track.querySelector<HTMLElement>(".molbio-smsa-seq-wrap");
    if (seqWrap) seqWrap.style.removeProperty("transform");
    ghost.remove();
  }

  function commitDrag(dxBp: number): void {
    const canCommit = handle.isConnected && dragDocument === handle.ownerDocument;
    // Rebuilding removes this handle synchronously. End the gesture first.
    cancelDrag();
    if (canCommit && dxBp !== 0) commitStart(startOffset + dxBp);
  }

  function boundedStart(nextStart: number): number {
    const length = doc.template.sequence.length;
    if (doc.template.topology === "circular" && length) return ((nextStart - 1) % length + length) % length + 1;
    const templateSpan = Math.max(
      1,
      read.alignment.alignedTemplate.replace(/-/g, "").length,
    );
    const maxStart = Math.max(
      1,
      doc.template.sequence.length - templateSpan + 1,
    );
    return Math.min(maxStart, Math.max(1, nextStart));
  }

  function commitStart(nextStart: number): void {
    const newStart = boundedStart(nextStart);
    const delta    = newStart - (read.alignment.templateStart || newStart);
    read.manualOffset = newStart;
    read.alignment = applyManualOffsetView(
      read.alignment,
      delta,
      doc.template.sequence,
      read.sequence.length,
    );
    invalidateEnrichedMismatchCache(read);
    read.manualOffset = read.alignment.templateStart;
    handle.setAttribute("aria-valuenow", String(read.alignment.templateStart));
    handle.setAttribute("aria-valuetext", `${read.alignment.templateStart} bp`);
    rebuild();
    // Tracks are replaced synchronously. Keep the next key or drag on this
    // read's slider even when another row has the same display name.
    const nextHandle = state.rootEl?.querySelector<HTMLElement>(
      `.molbio-smsa-read-track[data-read-id="${cssEscape(read.id)}"] .molbio-smsa-drag-handle`,
    );
    if (nextHandle?.isConnected) nextHandle.focus({ preventScroll: true });
    // Start the save debounce once the rebuilt slider can receive input.
    state.persistManualOffsets?.(false, undefined, true);
  }

  handle.addEventListener("pointerdown", (e: PointerEvent) => {
    if (disposed || dragDocument || !handle.isConnected || e.button !== 0) return;
    e.preventDefault();
    handle.focus({ preventScroll: true });
    if (disposed || !handle.isConnected) return;
    pointerId    = e.pointerId;
    startClientX = e.clientX;
    startOffset  = read.alignment.templateStart > 0
      ? read.alignment.templateStart
      : 1;
    currentDxBp  = 0;

    try { handle.setPointerCapture(pointerId); } catch { return; }
    dragDocument = handle.ownerDocument;
    dragDocument.defaultView?.addEventListener("blur", cancelDrag);
    dragDocument.defaultView?.addEventListener("pagehide", cancelDrag);
    stopMigration = handle.onWindowMigrated?.(cancelDrag);
    track.classList.add("is-dragging");
    dragDocument.body.appendChild(ghost);
    ghost.classList.add("is-visible");
    ghost.style.left = `${e.clientX + 12}px`;
    ghost.style.top  = `${e.clientY - 20}px`;
    ghost.textContent = `pos ${startOffset}`;
  });

  handle.addEventListener("pointermove", (e: PointerEvent) => {
    if (!dragDocument || e.pointerId !== pointerId) return;
    const dx   = e.clientX - startClientX;
    currentDxBp = Math.round(dx / state.cellPx);
    const proposed = boundedStart(startOffset + currentDxBp);

    // Snap to integer positions (already at integer; update ghost label)
    const dxPx = currentDxBp * state.cellPx;
    const seqWrap = track.querySelector<HTMLElement>(".molbio-smsa-seq-wrap");
    if (seqWrap) seqWrap.style.transform = `translateX(${dxPx}px)`;
    ghost.textContent = `→ pos ${proposed}`;

    // Position ghost near the pointer (fixed = viewport-relative)
    ghost.style.left = `${e.clientX + 12}px`;
    ghost.style.top  = `${e.clientY - 20}px`;
  });

  handle.addEventListener("pointerup", (e: PointerEvent) => {
    if (!dragDocument || e.pointerId !== pointerId) return;
    const dx   = e.clientX - startClientX;
    commitDrag(Math.round(dx / state.cellPx));
  });

  const onCaptureEnd = (e: PointerEvent) => {
    if (e.pointerId === pointerId) cancelDrag();
  };
  handle.addEventListener("pointercancel", onCaptureEnd);
  handle.addEventListener("lostpointercapture", onCaptureEnd);
  handle.addEventListener("blur", cancelDrag);

  handle.addEventListener("keydown", (e: KeyboardEvent) => {
    if (disposed || !handle.isConnected) return;
    if (dragDocument && (e.key === "Escape" || e.key === "Enter")) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") cancelDrag();
      else commitDrag(currentDxBp);
      return;
    }
    const currentStart = read.alignment.templateStart > 0
      ? read.alignment.templateStart
      : 1;
    let nextStart: number | null = null;
    switch (e.key) {
      case "ArrowLeft":
      case "ArrowDown":
        nextStart = currentStart - 1;
        break;
      case "ArrowRight":
      case "ArrowUp":
        nextStart = currentStart + 1;
        break;
      case "PageDown":
        nextStart = currentStart - 10;
        break;
      case "PageUp":
        nextStart = currentStart + 10;
        break;
      case "Home":
        nextStart = 1;
        break;
      case "End":
        nextStart = Math.max(1, doc.template.sequence.length);
        break;
    }
    if (nextStart === null) return;
    e.preventDefault();
    e.stopPropagation();
    cancelDrag();
    commitStart(nextStart);
  });
  return () => {
    disposed = true;
    cancelDrag();
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Read name panel (eye + X buttons)
// ─────────────────────────────────────────────────────────────────────────────

function renderReadNamePanel(
  parent:          HTMLElement,
  read:            SangerRead,
  doc:             SangerMSADocument,
  isCollapsed:     boolean,
  state:           MSAViewState,
  rebuild:         () => void,
  cw:              number,
  cleanups:        (() => void)[],
  readContentId:   string,
): void {
  const panel = document.createElement("div");
  panel.className = "molbio-smsa-name-panel is-read";
  parent.appendChild(panel);

  // ── Top row: collapse btn + name + hide (X) ───────────────────────────────
  const topRow = document.createElement("div");
  topRow.className = "molbio-smsa-panel-top-row";
  panel.appendChild(topRow);

  // Collapse button
  const collapseBtn = document.createElement("button");
  collapseBtn.type = "button";
  collapseBtn.className = `molbio-smsa-collapse-btn${isCollapsed ? " is-collapsed" : ""}`;
  collapseBtn.setAttribute("aria-label", isCollapsed ? "Expand read" : "Collapse read");
  collapseBtn.setAttribute("aria-expanded", String(!isCollapsed));
  collapseBtn.setAttribute("aria-controls", readContentId);
  const collapseIcon = document.createElement("span");
  collapseIcon.className = "molbio-smsa-collapse-icon";
  collapseIcon.textContent = isCollapsed ? "▶" : "▼";
  collapseBtn.appendChild(collapseIcon);
  topRow.appendChild(collapseBtn);

  collapseBtn.addEventListener("click", () => {
    read.viewState.collapsed = !isCollapsed;
    persistSangerMsaSessionPatch(state, {
      collapsed: { ...loadSangerMsaSessionState(state.sessionKey).collapsed, [read.id]: !isCollapsed },
    });
    rebuild();
    focusReadControlAfterRebuild(state, read.id, ".molbio-smsa-collapse-btn");
  });

  // The full read name remains in text content when visually truncated.
  if (alignmentConfidence(read.alignment) !== "unaligned") {
    const directionBadge = document.createElement("span");
    directionBadge.className = `molbio-smsa-read-direction-badge ${read.strand === -1 ? "is-rev" : "is-fwd"}`;
    directionBadge.textContent = read.strand === -1 ? "REV" : "FWD";
    setPassiveSangerHint(directionBadge, read.strand === -1 ? "Reverse-strand read" : "Forward-strand read");
    directionBadge.setAttribute("aria-label", read.strand === -1 ? "Reverse strand" : "Forward strand");
    topRow.appendChild(directionBadge);
  }

  const nameEl = document.createElement("div");
  nameEl.className = "molbio-smsa-read-name";
  nameEl.id = `${readContentId}-label`;
  const nameText = document.createElement("span");
  nameText.className = "molbio-smsa-read-name-text";
  nameText.textContent = read.name;
  nameEl.appendChild(nameText);
  const nonEvidence = sangerReadNonEvidenceLabel(read, doc.template);
  const referenceOnly = nonEvidence === "Reference, not evidence";
  const selfConsensus = !nonEvidence && isSelfConsensusRead(doc, read);
  const identity = document.createElement("span");
  identity.className = "molbio-smsa-read-identity";
  // A read that does not align shows a dash, not a percent
  // beside "Does not align". The identity value itself is unchanged.
  const unaligned = alignmentConfidence(read.alignment) === "unaligned";
  const identityText = !unaligned && read.alignment.templateStart > 0 ? formatIdentityPct(readDisplayIdentity(read)) : "—";
  identity.textContent = identityText;
  identity.setAttribute("aria-label", unaligned ? "No identity: the read does not align"
    : `Identity against ${doc.options.consensusOnly ? "consensus" : "template"}: ${identityText === "—" ? "unaligned" : identityText}`);
  if (!referenceOnly) nameEl.appendChild(identity);
  nameEl.dataset.fullText = read.name;
  if (read.alignment.placement?.status === "ambiguous") {
    const label = sangerPlacementLabel(read.alignment.placement, read.alignment.circularReferenceLength);
    const badge = nameEl.createSpan({ cls: "molbio-sanger-placement-badge", text: "Ambiguous" });
    badge.setAttribute("aria-label", label);
    setPassiveSangerHint(badge, label);
    setPassiveSangerHint(nameEl, `${read.name} · ${label}`);
  } else setPassiveSangerHint(nameEl, read.name);
  topRow.appendChild(nameEl);

  // A narrow pane truncates the name: cut to one line, or clamped to two
  // lines in a narrow block (then it overflows downward). Hover shows it in
  // full and a keyboard-focused read shows it in full over the track.
  topRow.dataset.fullName = read.name;
  parent.addEventListener("focus", () => {
    topRow.classList.toggle("is-name-truncated",
      nameText.scrollWidth > nameText.clientWidth + 1 || nameText.scrollHeight > nameText.clientHeight + 1);
  });

  // Hide (X) button — removes read from view. A trace review has
  // one read and the review's alignment; it does not hide, flip or trim it.
  const editable = state.surface !== "trace-review";
  if (editable) {
    const hideBtn = document.createElement("button");
    hideBtn.type = "button";
    hideBtn.className = "molbio-smsa-hide-btn";
    hideBtn.setAttribute("aria-label", `Hide read ${read.name}`);
    setPassiveSangerHint(hideBtn, "Hide this read");
    hideBtn.textContent = "✕";
    topRow.appendChild(hideBtn);

    hideBtn.addEventListener("click", () => {
      read.viewState.hidden = true;
      invalidateEnrichedMismatchCache(read);
      rebuild();
      focusReadControlAfterRebuild(state, null);
    });
  }

  // ── Selection chip (hidden by CSS when mode is off) ───────────
  // Accesses the controller via globalThis to avoid a static import that would
  // pull notify.ts → obsidian:Notice into test bundles (test stubs are minimal).
  {
    const srcBaseName = read.sourcePath
      ? (read.sourcePath.split("/").pop()?.replace(/\.[^.]+$/, "") ?? read.name)
      : read.name;
    const chipItem = {
      id:          `sanger-read:${read.id}`,
      name:        read.name,
      sequence:    read.sequence,
      quality:     read.quality,
      type:        (read.sourcePath ? "AB1" : "SEQ") as string,
      sourceLabel: `from ${srcBaseName}`,
      lengthBp:    read.sequence.length,
    };
    _injectSangerSelectionChip(topRow, chipItem);
  }

  if (!isCollapsed) {
    // ── Stacked metadata column ──────────
    const metaCol = document.createElement("div");
    metaCol.className = "molbio-smsa-meta-col";
    panel.appendChild(metaCol);

    // Beside its trace the card sets its facts in two lines:
    // "457 of 815 bp · 0 differences · Q31", then "Accepted · raw coverage
    // 56.1% · strand +". Labels stay for screen readers and units are visual
    // only; identity shows once, on the name line. A packed card is unchanged.
    const inline = shouldRenderReadTraceLane(read, doc, state.readDensity);
    const lines = inline ? [0, 1].map(() => metaCol.appendChild(document.createElement("div"))) : [];
    for (const line of lines) line.className = "molbio-smsa-meta-line";
    const placeMetaRow = (row: HTMLElement, key: string): void => {
      (key === "identity" ? metaCol : lines[["status", "coverage", "strand"].includes(key) ? 1 : 0] ?? metaCol).appendChild(row);
    };
    const addMetaUnit = (row: HTMLElement, text: string, before: Element | null = null): void => {
      if (!inline) return;
      const unit = row.insertBefore(document.createElement("span"), before);
      unit.className = "molbio-smsa-meta-unit";
      unit.setAttribute("aria-hidden", "true");
      unit.textContent = text;
    };

    function addMetaRow(key: string, label: string, value: string, valueVariant?: string, valueTitle?: string): HTMLElement {
      const row = document.createElement("div");
      row.className = "molbio-smsa-meta-row";
      row.dataset.meta = key;

      const lbl = document.createElement("span");
      lbl.className = `molbio-smsa-meta-label${inline ? " molbio-sr-only" : ""}`;
      lbl.textContent = label;
      row.appendChild(lbl);

      const val = document.createElement("span");
      val.className = `molbio-smsa-meta-value${valueVariant ? ` ${valueVariant}` : ""}`;
      val.textContent = value;
      // Values take priority over labels in the packed panel. Both retain
      // the full pair if a long value or a narrow column still clips text.
      const hint = `${label} ${value}${valueTitle ? ` — ${valueTitle}` : ""}`;
      setPassiveSangerHint(row, hint);
      setPassiveSangerHint(val, hint);
      row.appendChild(val);

      placeMetaRow(row, key);
      return row;
    }

    if (state.surface === "trace-review" && read.trace) {
      // Name the retained window without promising Q20 for each call.
      const start = (read.traceLeftTrim ?? 0) + 1;
      addMetaRow(
        "trimmed",
        "Trimmed window:",
        `bases ${start}–${start + read.sequence.length - 1}`,
        undefined,
        trimmedReadQualityDescription(read.quality),
      );
    } else {
      const rawLength = read.alignment.coverageReadLength ?? read.trace?.baseCalls.length
        ?? read.trimSource?.sequence.length ?? read.sequence.length;
      const row = addMetaRow("aligned", "Aligned:", `${read.alignment.alignedReadBases.toLocaleString()} of ${rawLength.toLocaleString()} bp`);
      if (referenceOnly) row.hide();
    }

    if (read.alignment.templateStart > 0) {
      const confidence = alignmentConfidence(read.alignment);
      const statusRow = addMetaRow(
        "status",
        "Status:",
        referenceOnly ? "Reference only" : nonEvidence || (selfConsensus ? SELF_CONSENSUS_LABEL : confidence === "accepted" ? "Accepted" : confidence === "weak" ? "Weak" : "Does not align"),
        nonEvidence || selfConsensus ? undefined : confidence === "accepted" ? "is-green" : confidence === "weak" ? "is-yellow" : "is-red",
        nonEvidence || (selfConsensus ? SELF_CONSENSUS_HINT : confidence === "accepted"
          ? "Measured Q20 calls count as evidence"
          : "Excluded from consensus and verification"),
      );
      if (confidence !== "accepted") {
        const reason = document.createElement("div");
        reason.className = "molbio-smsa-read-alignment-reason";
        const verdict = confidence === "weak" ? "Weak" : "Does not align";
        reason.textContent = read.alignment.placement?.status === "ambiguous"
          ? sangerPlacementLabel(read.alignment.placement, read.alignment.circularReferenceLength)
          : `${verdict}: ${sangerAlignmentFailureSummary(read.alignment, read.sequence.length)}`;
        // The basis and the aligned, retained and raw counts stay in the tooltip.
        setPassiveSangerHint(reason, `${verdict}: ${sangerAlignmentFailureReason(read.alignment, read.sequence.length)}`);
        // A read that is not evidence leads with why. The reason names the
        // verdict, so the status row would say it twice: it stays for its tooltip only.
        metaCol.prepend(reason);
        if (!nonEvidence) statusRow.hide();
      }
      if (!referenceOnly) {
        const mm  = readDifferenceCount(read);
        const mmVariant = selfConsensus ? undefined : `is-${mismatchColorVariant(mm)}`;
        const nCalls = readAlignedNCallCount(read);
        const counts = readVerificationCounts(read);
        // The summary skips a read that does not align, so its row shows no count.
        if (confidence !== "unaligned") addMetaUnit(addMetaRow(
          "differences",
          "Differences:",
          String(mm),
          mmVariant,
          `${counts.substitution} substituted, ${counts.insertion} inserted and ${counts.deletion} deleted bases${nCalls > 0 ? `; ${nCalls} N call${nCalls === 1 ? " is" : "s are"} not counted` : ""}`,
        ), mm === 1 ? "difference" : "differences");

        const displayIdentity = readDisplayIdentity(read);
        const identityVariant = nonEvidence ? undefined : `is-${alignmentIdentityColorVariant({ ...read.alignment, pairwiseIdentity: displayIdentity })}`;
        const identityRow = addMetaRow(
          "identity",
          "Identity:",
          formatIdentityPct(displayIdentity),
          identityVariant,
          doc.options.consensusOnly
            ? "Identity vs read-derived consensus"
            : hasSufficientReadCoverage(read.alignment)
              ? undefined
              : "High local identity is not confirmation because too little of the read aligned",
        );
        identityRow.classList.add("is-secondary");
        identityRow.setAttribute("aria-label", `Identity against ${doc.options.consensusOnly ? "consensus" : "template"}: ${formatIdentityPct(displayIdentity)}`);
        if (inline) {
          // The name line's identity carries this row's colour and hint.
          identityRow.classList.add("molbio-sr-only");
          if (identityVariant) identity.style.color = `color-mix(in srgb, var(--text-normal) 60%, var(--color-${identityVariant.slice(3)}))`;
          setPassiveSangerHint(identity, identityRow.dataset.passiveHint);
        }
        const coverageRow = addMetaRow(
          "coverage",
          "Raw coverage:",
          formatReadCoveragePct(read.alignment),
          nonEvidence ? undefined : `is-${alignmentCoverageColorVariant(read.alignment)}`,
          `${read.alignment.alignedReadBases}/${read.alignment.coverageReadLength ?? read.sequence.length} raw calls aligned${read.alignment.coverageUsesRetained ? "; retained coverage supported by accepted untrimmed evidence" : read.alignment.coverageEligibleBases! < (read.alignment.coverageReadLength ?? read.sequence.length) ? "; confirmation excludes reference-end overhangs" : ""}${confidence === "accepted" && hasSufficientReadCoverage(read.alignment) ? "" : `; ${confidence} alignment, excluded from confirmation`}`,
        );
        coverageRow.classList.add("is-secondary");
        addMetaUnit(coverageRow, "raw coverage", coverageRow.lastElementChild);
      }
    } else {
      addMetaRow("aligned", "Aligned:", "unaligned", "is-red");
    }

    // ── Strand row with inline flip button ─────────────────────────────────
    const strandRow = document.createElement("div");
    strandRow.className = "molbio-smsa-meta-row";
    strandRow.dataset.meta = "strand";

    const strandLbl = document.createElement("span");
    strandLbl.className = `molbio-smsa-meta-label${inline ? " molbio-sr-only" : ""}`;
    strandLbl.textContent = "Strand:";
    strandRow.appendChild(strandLbl);

    const strandVal = document.createElement("span");
    strandVal.className = "molbio-smsa-meta-value";
    strandVal.textContent = read.strand === -1 ? "−" : "+";
    const strandHint = `Strand: ${strandVal.textContent} (${read.strand === -1 ? "reverse" : "forward"})`;
    setPassiveSangerHint(strandRow, strandHint);
    setPassiveSangerHint(strandVal, strandHint);
    strandRow.appendChild(strandVal);
    addMetaUnit(strandRow, "strand", strandVal);

    if (editable) {
      const flipChip = document.createElement("button");
      flipChip.type = "button";
      flipChip.className = "molbio-smsa-strand-flip-btn";
      flipChip.textContent = "⇄";
      flipChip.setAttribute("aria-label", "Flip strand (reverse-complement)");
      setPassiveSangerHint(flipChip, "Reverse-complement this read and re-align");
      flipChip.addEventListener("click", () => {
        const flipped = flipReadStrand(read, doc.template);
        Object.assign(read, flipped);
        invalidateEnrichedMismatchCache(read);
        state.persistManualOffsets?.(true);
        rebuild();
        focusReadControlAfterRebuild(state, read.id, ".molbio-smsa-strand-flip-btn");
      });
      strandRow.appendChild(flipChip);
    }

    placeMetaRow(strandRow, "strand");

    // Mean Q as a metadata row
    const meanQ = computeMeanQuality(read.quality);
    if (meanQ !== null && !referenceOnly) {
      const qThresh = doc.options.qualityThreshold;
      const lqFrac = computeLowQualityFraction(read.quality, qThresh);
      const qVariant = lqFrac > 0.5 ? "is-red" : lqFrac > 0.2 ? "is-yellow" : undefined;
      // Explain the colour thresholds so operators know when red means "trust nothing"
      const qTitle = `Mean Phred quality. Red when >50% of bases fall below Q${qThresh} (trace likely unreliable); yellow when >20%.`;
      const meanQRow = addMetaRow("mean-q", "Mean Q:", String(Math.round(meanQ)), qVariant ? qVariant : undefined, qTitle);
      meanQRow.classList.add("is-secondary");
      addMetaUnit(meanQRow, "Q", meanQRow.lastElementChild);
      if (inline) meanQRow.classList.add("is-flush");
    }

    // ── Trace toggle + ⓘ info button (same row) ───────────────────────────
    const traceRow = document.createElement("div");
    traceRow.className = "molbio-smsa-panel-trace-row";
    panel.appendChild(traceRow);

    // Distinguish a MEASURED .ab1 trace from a SYNTHESIZED one so the control
    // reads honestly ("synth" vs "trace"); both are toggleable + renderable.
    const hasTrace = read.trace !== null && !read.trace.synthesized;
    const hasSynthTrace = read.trace?.synthesized === true;
    const traceAvailable = read.alignment.templateStart > 0;
    const showingTrace = traceAvailable && (hasTrace || hasSynthTrace) && read.viewState.showTrace;

    const traceBtn = document.createElement("button");
    traceBtn.type = "button";
    traceBtn.className = `molbio-smsa-trace-toggle${showingTrace ? " is-on" : ""}${hasSynthTrace ? " is-synth" : ""}${traceAvailable ? "" : " is-unavailable"}`;
    traceBtn.setAttribute(
      "aria-label",
      traceAvailable
        ? (showingTrace ? "Hide trace" : "Show trace")
        : "Trace unavailable until this read is aligned",
    );
    setPassiveSangerHint(
      traceBtn,
      !traceAvailable
        ? "Trace unavailable — align this read to place chromatogram samples on template coordinates"
        : hasSynthTrace
        ? "Synthesized chromatogram (idealized peaks from base calls — not measured .ab1 data)"
        : hasTrace
          ? "Toggle chromatogram trace"
          : "No trace data available",
    );
    traceBtn.setAttribute("aria-pressed", String(showingTrace));

    const eyeIcon = document.createElement("span");
    eyeIcon.className = "molbio-smsa-eye-icon";
    eyeIcon.setAttribute("aria-hidden", "true");
    eyeIcon.textContent = showingTrace ? "👁" : "○";
    traceBtn.appendChild(eyeIcon);

    const traceLbl = document.createElement("span");
    traceLbl.className = "molbio-smsa-trace-toggle-label";
    traceLbl.textContent = !traceAvailable
      ? "Trace unavailable"
      : hasSynthTrace
      ? (showingTrace ? "Simulated trace" : "Simulated trace off")
      : hasTrace
        ? (showingTrace ? "Trace" : "Trace off")
        : "No trace";
    traceBtn.appendChild(traceLbl);

    if (!traceAvailable || (!hasTrace && !hasSynthTrace)) {
      traceBtn.disabled = true;
      traceBtn.classList.add(traceAvailable ? "is-no-trace" : "is-unavailable");
    }

    traceBtn.addEventListener("click", () => {
      read.viewState.showTrace = !read.viewState.showTrace;
      rebuild();
      focusReadControlAfterRebuild(state, read.id, ".molbio-smsa-trace-toggle");
    });

    traceRow.appendChild(traceBtn);

    // ⓘ button — opens read-details popover
    const infoBtn = document.createElement("button");
    infoBtn.type = "button";
    infoBtn.className = "molbio-smsa-info-btn";
    infoBtn.setAttribute("aria-label", `Read details for ${read.name}`);
    setPassiveSangerHint(infoBtn, "Read details");
    infoBtn.setAttribute("aria-expanded", "false");
    infoBtn.textContent = "ⓘ";
    infoBtn.addEventListener("click", () => {
      renderReadDetailsPopover(infoBtn, read, doc, state, rebuild, cleanups);
    });
    traceRow.appendChild(infoBtn);

    // ✂ Trim button — per-read trim panel toggle
    if (!editable) return;
    const hasTrim = read.viewState.trim !== null;
    const trimPanelId = `molbio-smsa-trim-panel-${++sangerMsaTrimPanelId}`;
    const trimBtn = document.createElement("button");
    trimBtn.type = "button";
    trimBtn.className = `molbio-smsa-trim-toggle-btn${hasTrim ? " is-active" : ""}`;
    trimBtn.setAttribute("aria-label", hasTrim ? "Trim applied — click to edit" : "Trim read");
    trimBtn.setAttribute("aria-expanded", "false");
    trimBtn.setAttribute("aria-controls", trimPanelId);
    setPassiveSangerHint(trimBtn, hasTrim ? "Trim applied — click to edit trim" : "Trim this read (5'/3' Phred)");
    trimBtn.textContent = hasTrim ? `✂ ${read.sequence.length}/${read.trimSource?.sequence.length ?? read.sequence.length}` : "✂";
    traceRow.appendChild(trimBtn);

    // The popover stays associated with its read when the name panel is narrow.
    let trimPanelEl: HTMLElement | null = null;
    let cancelTrim = (): void => {};
    const popoverCleanups: (() => void)[] = [];
    const disposeTrim = (): void => {
      cancelTrim();
      for (const cleanup of popoverCleanups.splice(0)) cleanup();
      trimPanelEl?.remove();
      trimPanelEl = null;
    };
    cleanups.push(disposeTrim);

    const closeTrimPanel = (): void => {
      disposeTrim();
      trimBtn.setAttribute("aria-expanded", "false");
      trimBtn.focus({ preventScroll: true });
    };

    trimBtn.addEventListener("click", () => {
      if (trimPanelEl) {
        closeTrimPanel();
      } else {
        trimPanelEl = document.createElement("div");
        trimPanelEl.id = trimPanelId;
        trimPanelEl.className = "molbio-smsa-trim-popover";
        if (typeof trimPanelEl.showPopover === "function") trimPanelEl.setAttribute("popover", "manual");
        trimPanelEl.setAttribute("role", "dialog");
        trimPanelEl.setAttribute("aria-label", `Trim controls for ${read.name}`);
        trimPanelEl.addEventListener("keydown", (event: KeyboardEvent) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          closeTrimPanel();
        });
        cancelTrim = renderTrimPanel(trimPanelEl, read, doc, rebuild, state);
        (trimBtn.closest(".molbio-smsa-read-track") ?? panel).appendChild(trimPanelEl);
        trimPanelEl.showPopover?.();
        bindFixedPopoverPosition(trimBtn, trimPanelEl, () => !!trimPanelEl, 260, popoverCleanups)();
        const outside = (e: MouseEvent): void => {
          if (!trimPanelEl?.contains(e.target as Node) && !trimBtn.contains(e.target as Node)) {
            disposeTrim();
            trimBtn.setAttribute("aria-expanded", "false");
          }
        };
        trimBtn.ownerDocument.addEventListener("mousedown", outside);
        popoverCleanups.push(() => trimBtn.ownerDocument.removeEventListener("mousedown", outside));
        trimPanelEl.querySelector("input")?.focus();
        trimBtn.setAttribute("aria-expanded", "true");
      }
    });
    trimBtn.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !trimPanelEl) return;
      event.preventDefault();
      event.stopPropagation();
      closeTrimPanel();
    });
  }
}

function renderReadContent(
  seqArea:  HTMLElement,
  read:     SangerRead,
  doc:      SangerMSADocument,
  cleanups: (() => void)[],
  state:    MSAViewState,
): void {
  if (state.useCanvasReadLanes) {
    renderCanvasReadContent(seqArea, read, doc, cleanups, state);
    return;
  }

  const a = read.alignment;

  if (a.templateStart <= 0) {
    // Unaligned: show the raw sequence with no offset
    const row = seqArea.createDiv({ cls: "molbio-smsa-base-row is-read is-unaligned" });
    const threshold = doc.options.qualityThreshold;
    for (let i = 0; i < read.sequence.length; i++) {
      const base = read.sequence[i].toUpperCase();
      const q    = read.quality[i] ?? -1;
      const displayBase = displayBaseForQuality(base, q, threshold);
      const cls: string[] = ["molbio-smsa-cell"];
      if (base === "N") cls.push("is-n-base");
      if (q >= 0 && q < threshold) cls.push("is-low-quality");
      const span = row.createSpan({ cls: cls.join(" "), text: displayBase });
      if (base === "N") {
        setPassiveSangerHint(span, `Position ${i + 1} · N base (ambiguous)`);
      } else if (q >= 0 && q < threshold) {
        setPassiveSangerHint(span, `Position ${i + 1} · ${base} · q=${q} (below threshold ${threshold})`);
      }
    }
    seqArea.createDiv({
      cls:  "molbio-smsa-unaligned-note",
      text: doc.options.consensusOnly ? "Could not align to consensus" : "Could not align to template",
    });
    return;
  }

  const offsetX = readOffsetPx(a, state.cellPx);

  // ── Base row ──────────────────────────────────────────────────────────────
  const row = seqArea.createDiv({ cls: "molbio-smsa-base-row is-read uses-template-coordinates" });
  row.style.marginLeft  = `${offsetX}px`;
  const rowWidthPx = Math.max(1, alignedDisplaySpanColumns(a)) * state.cellPx;
  row.style.width       = `${rowWidthPx}px`;

  const threshold = doc.options.qualityThreshold;
  const cells = buildAlignedCells(a, read.quality);
  for (let cellIndex = 0; cellIndex < cells.length;) {
    const cell = cells[cellIndex];

    if (cell.isInsert) {
      // Insertions share a compact fractional band so template, trace, and
      // quality coordinates remain aligned. Rendering one glyph per inserted
      // base would make multi-base runs narrower than their text (sometimes 2 px
      // including two borders). Coalesce the run into a readable +N marker;
      // retain the exact sequence and alignment-column range for review,
      // hover, keyboard navigation, and assistive technology.
      let runEnd = cellIndex + 1;
      while (
        runEnd < cells.length
        && cells[runEnd].isInsert
        && cells[runEnd].insertionBoundaryCol === cell.insertionBoundaryCol
      ) {
        runEnd++;
      }
      const runCells = cells.slice(cellIndex, runEnd);
      const insertedSequence = runCells.map((runCell) => runCell.readBase).join("");
      const markerText = runCells.length === 1 ? insertedSequence : `+${runCells.length}`;
      const bandLeftPx = runCells[0].displayLeftCol * state.cellPx;
      const lastCell = runCells[runCells.length - 1];
      const bandRightPx = (lastCell.displayLeftCol + lastCell.displayWidthCol) * state.cellPx;
      const markerWidthPx = Math.max(
        16,
        markerText.length * 5 + 6,
        bandRightPx - bandLeftPx,
      );
      const markerLeftPx = Math.max(
        0,
        Math.min(rowWidthPx - markerWidthPx, (bandLeftPx + bandRightPx - markerWidthPx) / 2),
      );
      const boundary = (isOriginSpanningAlignment(a) ? 1 : a.templateStart) + (cell.insertionBoundaryCol ?? 0);
      const qualities = runCells.map((runCell) => runCell.quality).filter((q) => q >= 0);
      const qualitySuffix = qualities.length > 0
        ? ` · Q${Math.min(...qualities)}–${Math.max(...qualities)}`
        : "";
      const span = row.createSpan({
        cls: "molbio-smsa-cell is-insert is-insert-run molbio-smsa-canvas-mm",
        text: markerText,
        attr: {
          "aria-label": `Insertion ${insertionLabel(insertionAfter(boundary, a.circularReferenceLength), insertedSequence)}`,
          "data-alignment-col": String(cell.alignmentCol),
          "data-range-alignment-col-start": String(cell.alignmentCol),
          "data-range-alignment-col-end": String(lastCell.alignmentCol),
          "data-insertion-boundary": String(boundary),
          "data-insertion-sequence": insertedSequence,
          "data-count": String(runCells.length),
        },
      });
      span.style.left = `${markerLeftPx}px`;
      span.style.width = `${markerWidthPx}px`;
      setPassiveSangerHint(
        span,
        `Insertion ${insertionLabel(insertionAfter(boundary, a.circularReferenceLength), insertedSequence)}${qualitySuffix}`,
      );
      cellIndex = runEnd;
      continue;
    }

    const base = cell.readBase;
    const cls: string[] = ["molbio-smsa-cell"];

    if (cell.isGap) {
      cls.push("is-gap");
    } else if (base === "N") {
      cls.push("is-n-base");
    }

    if (cell.isMismatch) cls.push("is-mismatch");

    const qc = qualityClass(cell.quality);
    if (qc) cls.push(qc);

    if (cell.quality >= 0 && cell.quality < threshold) cls.push("is-low-quality");

    const span = row.createSpan({
      cls: cls.join(" "),
      text: displayBaseForQuality(base, cell.quality, threshold),
    });
    span.style.left = `${cell.displayLeftCol * state.cellPx}px`;
    span.style.width = `${Math.max(2, cell.displayWidthCol * state.cellPx)}px`;
    span.dataset.alignmentCol = String(cell.alignmentCol);
    span.dataset.displayCol = String(cell.displayLeftCol);
    if (cell.templatePos > 0) {
      span.dataset.pos = String(cell.templatePos);
      let passiveHint: string;
      if (cell.isMismatch) {
        // Explicit mismatch tooltip showing template vs read base
        const tmplBase = doc.template.sequence[cell.templatePos - 1]?.toUpperCase() ?? "?";
        const qSuffix  = cell.quality >= 0 ? ` · Q${cell.quality}` : "";
        passiveHint = `Mismatch @ template ${cell.templatePos}: template=${tmplBase} -> read=${base}${qSuffix}`;
      } else if (base === "N") {
        passiveHint = `Position ${cell.templatePos} · N base (ambiguous)`;
      } else if (cell.quality >= 0 && cell.quality < threshold) {
        passiveHint = `pos ${cell.templatePos} · ${base} · q=${cell.quality} (below threshold ${threshold})`;
      } else {
        passiveHint = `pos ${cell.templatePos} · ${base}${cell.quality >= 0 ? ` · Q${cell.quality}` : ""}`;
      }
      setPassiveSangerHint(span, passiveHint);
    }
    cellIndex++;
  }

  // ── Trace overlay ────────────────────────────────────────────────
  // Show trace area if showTrace is on, OR if the global showTraces option
  // is enabled but this read has no trace (to render the "no trace" indicator).
  if (shouldRenderReadTraceLane(read, doc, state.readDensity)) {
    const budgets = traceDomBudgets(doc, state, read);
    renderTraceOverlay(
      seqArea,
      read,
      doc.template,
      offsetX,
      cleanups,
      threshold,
      budgets.markers,
      budgets.positionLabels,
      cells,
      state.cellPx, state.yGain,
    );
  }
}

function renderCanvasReadContent(
  seqArea:  HTMLElement,
  read:     SangerRead,
  doc:      SangerMSADocument,
  cleanups: (() => void)[],
  state:    MSAViewState,
): void {
  const a = read.alignment;
  const threshold = doc.options.qualityThreshold;
  const isUnaligned = a.templateStart <= 0;
  const offsetX = isUnaligned ? 0 : readOffsetPx(a, state.cellPx);
  const cells: AlignedCellSource = isUnaligned
    ? buildUnalignedCanvasCells(read.sequence, read.quality)
    : alignedCellSourceForRead(read);
  const laneWidth = Math.max(
    state.cellPx,
    (isUnaligned ? cells.length : alignedDisplaySpanColumns(a)) * state.cellPx,
  );

  const row = seqArea.createDiv({
    cls: `molbio-smsa-base-row is-read is-canvas-lane${isUnaligned ? " is-unaligned" : ""}`,
    attr: { role: "group" },
  });
  addPassiveSangerMsaRegionLabel(row, `${read.name} base lane rendered as canvas`);
  setPassiveSangerHint(
    row,
    isUnaligned
      ? `${read.name} is unaligned; canvas lane shows raw bases`
      : `${read.name} canvas lane · ${formatReadRange(read, doc.template)}`,
  );
  row.style.marginLeft = `${offsetX}px`;
  row.style.width = `${laneWidth}px`;
  row.dataset.renderer = "canvas";

  const canvas = row.createEl("canvas", {
    cls: "molbio-smsa-read-canvas",
    attr: { "aria-hidden": "true" },
  });

  renderCanvasMismatchMarkers(row, cells, doc, read, state.cellPx, state);
  registerCanvasReadLane(row, canvas, cells, state, offsetX, laneWidth, threshold);

  if (isUnaligned) {
    seqArea.createDiv({
      cls:  "molbio-smsa-unaligned-note",
      text: doc.options.consensusOnly ? "Could not align to consensus" : "Could not align to template",
    });
    return;
  }

  if (shouldRenderReadTraceLane(read, doc, state.readDensity)) {
    const budgets = traceDomBudgets(doc, state, read);
    renderTraceOverlay(
      seqArea,
      read,
      doc.template,
      offsetX,
      cleanups,
      threshold,
      budgets.markers,
      budgets.positionLabels,
      cells,
      state.cellPx, state.yGain,
    );
  }
}

function getSangerReadLayoutIndices(
  doc: SangerMSADocument,
  state: MSAViewState,
): SangerReadLayoutIndices {
  const existing = state.readLayoutIndices;
  if (
    existing
    && existing.doc === doc
    && existing.readDensity === state.readDensity
    && existing.globalTracesOn === state.globalTracesOn
  ) {
    return existing;
  }
  const traceLaneIndexById = new Map<string, number>();
  const visibleReadIndexById = new Map<string, number>();
  let traceLaneCount = 0;
  let visibleReadCount = 0;
  for (const candidate of doc.reads) {
    if (candidate.viewState.hidden) continue;
    visibleReadIndexById.set(candidate.id, visibleReadCount++);
    if (shouldRenderReadTraceLane(candidate, doc, state.readDensity)) {
      traceLaneIndexById.set(candidate.id, traceLaneCount++);
    }
  }
  const computed: SangerReadLayoutIndices = {
    doc,
    readDensity: state.readDensity,
    globalTracesOn: state.globalTracesOn,
    traceLaneCount: Math.max(1, traceLaneCount),
    traceLaneIndexById,
    visibleReadCount: Math.max(1, visibleReadCount),
    visibleReadIndexById,
  };
  state.readLayoutIndices = computed;
  return computed;
}

function traceDomBudgets(
  doc: SangerMSADocument,
  state: MSAViewState,
  read: SangerRead,
): { markers: number; positionLabels: number } {
  const indices = getSangerReadLayoutIndices(doc, state);
  const traceLaneCount = indices.traceLaneCount;
  const traceLaneIndex = indices.traceLaneIndexById.get(read.id) ?? 0;
  return {
    // Four independently bounded layers: backdrop, mismatch/low-quality,
    // quality bars, and other trace chrome. Allocate one quarter of the global
    // budget per layer so remainder distribution cannot multiply by four.
    markers: markerBudgetPerLane(
      Math.floor(SANGER_TRACE_MARKER_TOTAL_BUDGET / 4),
      traceLaneCount,
      2_000,
      traceLaneIndex,
    ),
    // The template track's ruler already gives these coordinates once at the top,
    // so traces omit them. A consensus-only view (no template track) keeps them.
    positionLabels: !doc.options.consensusOnly ? 0 : markerBudgetPerLane(
      SANGER_TRACE_POSITION_LABEL_BUDGET,
      traceLaneCount,
      SANGER_TRACE_POSITION_LABEL_BUDGET,
      traceLaneIndex,
    ),
  };
}

function renderCanvasMismatchMarkers(
  row: HTMLElement,
  cells: AlignedCellSource,
  doc: SangerMSADocument,
  read: SangerRead,
  cellPx = BASE_CELL_PX,
  state?: MSAViewState,
): void {
  let visibleReadCount = 1;
  let visibleReadIndex = 0;
  if (state) {
    const indices = getSangerReadLayoutIndices(doc, state);
    visibleReadCount = indices.visibleReadCount;
    visibleReadIndex = indices.visibleReadIndexById.get(read.id) ?? 0;
  } else {
    const visibleReads = doc.reads.filter((candidate) => !candidate.viewState.hidden);
    visibleReadCount = Math.max(1, visibleReads.length);
    visibleReadIndex = Math.max(0, visibleReads.findIndex((candidate) => candidate.id === read.id));
  }
  const laneBudget = markerBudgetPerLane(
    SANGER_CANVAS_EVENT_MARKER_BUDGET,
    visibleReadCount,
    SANGER_CANVAS_EVENT_MARKER_BUDGET,
    visibleReadIndex,
  );
  const maxAlignmentCol = Math.max(0, cells.length - 1);
  const groups = new Map([
    ["insertion", createBoundedPositionBinAccumulator(0, maxAlignmentCol, laneBudget)],
    ["deletion", createBoundedPositionBinAccumulator(0, maxAlignmentCol, laneBudget)],
    ["mismatch", createBoundedPositionBinAccumulator(0, maxAlignmentCol, laneBudget)],
  ] as const);
  cells.visit((cell) => {
    if (cell.isInsert) groups.get("insertion")!.add(cell.alignmentCol);
    else if (cell.isGap) groups.get("deletion")!.add(cell.alignmentCol);
    else if (cell.isMismatch) groups.get("mismatch")!.add(cell.alignmentCol);
  });
  const populatedGroups = [...groups.entries()].filter(([, accumulator]) => accumulator.itemCount > 0);
  for (let typeIndex = 0; typeIndex < populatedGroups.length; typeIndex++) {
    const [type, accumulator] = populatedGroups[typeIndex];
    const budgetPerType = markerBudgetPerLane(
      laneBudget,
      populatedGroups.length,
      laneBudget,
      typeIndex,
    );
    if (budgetPerType === 0) continue;
    const bins = accumulator.itemCount > budgetPerType
      ? (() => {
          const rebinned = createBoundedPositionBinAccumulator(0, maxAlignmentCol, budgetPerType);
          cells.visit((cell) => {
            if (type === "insertion" ? cell.isInsert : type === "deletion" ? cell.isGap : cell.isMismatch) {
              rebinned.add(cell.alignmentCol);
            }
          });
          return rebinned.finish();
        })()
      : accumulator.finish();
    for (const bin of bins) {
      const first = cells.cellAtAlignmentCol(bin.start)
        ?? cells.cellAtAlignmentCol(bin.representative);
      const last = cells.cellAtAlignmentCol(bin.end) ?? first;
      if (!first || !last) continue;
      const boundaryPos = (isOriginSpanningAlignment(read.alignment) ? 1 : read.alignment.templateStart) + (first.insertionBoundaryCol ?? 0);
      const templatePos = first.isInsert ? boundaryPos : first.templatePos;
      const tmplBase = first.isInsert
        ? "-"
        : doc.template.sequence[Math.max(0, first.templatePos - 1)]?.toUpperCase() ?? "?";
      const readBase = first.isGap ? "-" : first.readBase;
      const typeClass = type === "insertion" ? "is-insert" : type === "deletion" ? "is-gap" : "is-mismatch";
      const marker = row.createSpan({
        cls: `molbio-smsa-canvas-mm ${typeClass}`,
        attr: {
          ...(bin.exact ? { "data-alignment-col": String(first.alignmentCol) } : {}),
          "data-range-alignment-col-start": String(bin.start),
          "data-range-alignment-col-end": String(bin.end),
          "data-count": String(bin.count),
          ...(bin.exact
            ? first.isInsert
              ? { "data-insertion-boundary": String(boundaryPos) }
              : { "data-pos": String(first.templatePos) }
            : {}),
        },
      });
      setPassiveSangerHint(
        marker,
        bin.exact && first.isInsert ? insertionLabel(insertionAfter(boundaryPos, read.alignment.circularReferenceLength), readBase) : bin.exact
          ? `${type === "deletion" ? "Deletion" : "Mismatch"} at template ${templatePos} · ${tmplBase}→${readBase}`
          : `${bin.count.toLocaleString()} ${type} calls across alignment columns ${Math.round(bin.start).toLocaleString()}-${Math.round(bin.end).toLocaleString()}`,
      );
      const leftCol = first.displayLeftCol;
      const rightCol = last.displayLeftCol + last.displayWidthCol;
      marker.style.left = `${leftCol * cellPx}px`;
      marker.style.width = `${Math.max(2, (rightCol - leftCol) * cellPx)}px`;
    }
  }
}

function readCanvasReadPaletteFromElement(row: HTMLElement): CanvasReadPalette {
  const view = row.ownerDocument?.defaultView;
  const style = view?.getComputedStyle?.(row) ?? (typeof getComputedStyle === "function" ? getComputedStyle(row) : null);
  return {
    textColor: cssValue(style, "--text-normal", style?.color || "#222"),
    mutedColor: cssValue(style, "--text-faint", "#888"),
    accentColor: cssValue(style, "--interactive-accent", "#4a90e2"),
    mismatchBg: cssValue(style, "--molbio-smsa-mismatch-bg", "rgba(217, 83, 79, 0.20)"),
    mismatchColor: cssValue(style, "--color-red", "#d9534f"),
    nBg: cssValue(style, "--molbio-smsa-n-base-bg", "#6b7280"),
    lowQualityColor: cssValue(style, "--color-yellow", "#c98a00"),
    sourceCodonBg: cssValue(style, "--molbio-smsa-source-codon-bg", "rgba(74, 144, 226, 0.16)"),
    sourceCodonBorder: cssValue(style, "--molbio-smsa-source-codon-border", "rgba(74, 144, 226, 0.58)"),
    fontFamily: style?.fontFamily || "monospace",
  };
}

function resolveCanvasReadPalette(row: HTMLElement, state: MSAViewState): CanvasReadPalette {
  const epoch = state.canvasPaletteEpoch ?? 0;
  if (state.cachedCanvasPalette && state.cachedCanvasPalette.epoch === epoch) {
    return state.cachedCanvasPalette.palette;
  }
  const palette = readCanvasReadPaletteFromElement(row);
  if (row.isConnected) {
    state.cachedCanvasPalette = { epoch, palette };
  }
  return palette;
}

function resolveCanvasReadRowHeight(row: HTMLElement, state: MSAViewState): number {
  const key = `${state.readDensity}:${state.isCompact}:${state.cellPx}`;
  if (state.cachedCanvasRowHeight && state.cachedCanvasRowHeight.key === key) {
    return state.cachedCanvasRowHeight.height;
  }
  const measured = row.getBoundingClientRect().height;
  const resolved = Math.max(1, measured || readDensityProfile(state.readDensity).rowHeightPx);
  if (row.isConnected && measured > 0) {
    state.cachedCanvasRowHeight = { key, height: resolved };
  }
  return resolved;
}

function canvasReadLaneDpr(canvas: HTMLCanvasElement): number {
  const raw = canvas.ownerDocument?.defaultView?.devicePixelRatio
    ?? (typeof window !== "undefined" ? window.devicePixelRatio : 1)
    ?? 1;
  return Math.max(1, Math.min(2, raw || 1));
}

function registerCanvasReadLane(
  row: HTMLElement,
  canvas: HTMLCanvasElement,
  cells: AlignedCellSource,
  state: MSAViewState,
  offsetX: number,
  laneWidth: number,
  qualityThreshold: number,
): void {
  let lastKey = "";
  let lastWindow: VirtualBaseWindow | null = null;
  const handle: VirtualReadLaneHandle = {
    update: () => {
      const body = state.bodyEl;
      const viewportLeft = viewportLeftForBody(body, offsetX);
      const viewportWidth = body?.clientWidth ?? 0;
      const overscanPx = virtualLaneOverscanPx(state.cellPx, viewportWidth);
      const win = computeVirtualBaseWindow(viewportLeft, viewportWidth, laneWidth, overscanPx, state.cellPx);
      lastWindow = win;
      const rowHeight = resolveCanvasReadRowHeight(row, state);
      const sourceKey = state.selectedSourceCodon
        ? `${state.selectedSourceCodon.start}:${state.selectedSourceCodon.end}:${state.selectedSourceCodon.frame}:${state.selectedSourceCodon.sourceColumns.join(",")}`
        : "none";
      const epoch = state.canvasPaletteEpoch ?? 0;
      const dpr = canvasReadLaneDpr(canvas);
      const key = `${win.startCol}:${win.endCol}:${win.leftPx}:${win.widthPx}:${rowHeight}:${sourceKey}:${epoch}:${dpr}`;
      if (key === lastKey) return;
      lastKey = key;
      const palette = resolveCanvasReadPalette(row, state);
      paintCanvasReadWindow(row, canvas, cells, win, rowHeight, qualityThreshold, state.selectedSourceCodon, state.cellPx, palette, dpr);
    },
    coversViewport: (scrollLeft: number, clientWidth: number): boolean => {
      if (!row.isConnected) return true;
      if (!lastWindow) return false;
      const body = state.bodyEl;
      const visLeft = Math.max(0, scrollLeft - currentNamePanelWidth(body) - offsetX);
      const visRight = Math.min(laneWidth, scrollLeft + clientWidth - offsetX);
      if (visRight <= visLeft) return true;
      return lastWindow.leftPx <= visLeft && lastWindow.leftPx + lastWindow.widthPx >= visRight;
    },
  };

  state.virtualReadLanes.add(handle);
  handle.update();
}

function cssValue(style: CSSStyleDeclaration | null, name: string, fallback: string): string {
  const value = style?.getPropertyValue(name).trim();
  return value && value !== "initial" ? value : fallback;
}

function paintCanvasReadWindow(
  row: HTMLElement,
  canvas: HTMLCanvasElement,
  cells: AlignedCellSource,
  win: { startCol: number; endCol: number; leftPx: number; widthPx: number },
  rowHeight: number,
  qualityThreshold: number,
  selectedSourceCodon: SangerSourceCodonSelection | null,
  cellPx = BASE_CELL_PX,
  precomputedPalette?: CanvasReadPalette,
  precomputedDpr?: number,
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx || win.widthPx <= 0 || win.endCol <= win.startCol) return;

  const dpr = precomputedDpr ?? canvasReadLaneDpr(canvas);
  const canvasWidth = Math.max(1, Math.ceil(win.widthPx * dpr));
  const canvasHeight = Math.max(1, Math.ceil(rowHeight * dpr));
  if (canvas.width !== canvasWidth) canvas.width = canvasWidth;
  if (canvas.height !== canvasHeight) canvas.height = canvasHeight;
  canvas.style.left = `${win.leftPx}px`;
  canvas.style.width = `${win.widthPx}px`;
  canvas.style.height = `${rowHeight}px`;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, win.widthPx, rowHeight);

  const {
    textColor,
    mutedColor,
    accentColor,
    mismatchBg,
    mismatchColor,
    nBg,
    lowQualityColor,
    sourceCodonBg,
    sourceCodonBorder,
    fontFamily,
  } = precomputedPalette ?? readCanvasReadPaletteFromElement(row);
  const centerY = rowHeight / 2;
  const selectedSourceColumnSet = selectedSourceCodon
    ? new Set(selectedSourceCodon.sourceColumns)
    : null;

  ctx.font = `600 11px ${fontFamily}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  cells.visitDisplayWindow(win.startCol, win.endCol, (cell) => {
    const x = cell.displayLeftCol * cellPx - win.leftPx;
    const cellWidth = Math.max(2, cell.displayWidthCol * cellPx);
    const base = cell.readBase;
    const displayBase = displayBaseForQuality(base, cell.quality, qualityThreshold);

    if (cell.isMismatch) {
      ctx.fillStyle = mismatchBg;
      ctx.fillRect(x, 0, cellWidth, rowHeight);
    } else if (base === "N") {
      ctx.fillStyle = nBg;
      ctx.fillRect(x + 1, 1, Math.max(1, cellWidth - 2), Math.max(1, rowHeight - 2));
    } else if (qualityClass(cell.quality)) {
      ctx.fillStyle = qualityClass(cell.quality) === "is-q-med"
        ? "rgba(0, 0, 0, 0.04)"
        : qualityClass(cell.quality) === "is-q-low"
        ? "rgba(0, 0, 0, 0.08)"
        : "rgba(0, 0, 0, 0.12)";
      ctx.fillRect(x, 0, cellWidth, rowHeight);
    }

    const isSourceCodon = Boolean(
      selectedSourceColumnSet
        && cell.templatePos > 0
        && selectedSourceColumnSet.has(cell.templatePos),
    );
    if (isSourceCodon) {
      ctx.fillStyle = sourceCodonBg;
      ctx.fillRect(x + 0.5, 1, Math.max(1, cellWidth - 1), Math.max(1, rowHeight - 2));
      ctx.fillStyle = sourceCodonBorder;
      ctx.fillRect(x + 1, Math.max(0, rowHeight - 3), Math.max(1, cellWidth - 2), 2);
    }

    if (cell.quality >= 0 && cell.quality < qualityThreshold) {
      ctx.fillStyle = lowQualityColor;
      ctx.fillRect(x + 1, Math.max(0, rowHeight - 3), Math.max(1, cellWidth - 2), 2);
    }

    ctx.fillStyle = cell.isMismatch
      ? mismatchColor
      : cell.isGap
      ? mutedColor
      : cell.isInsert
      ? accentColor
      : base === "N"
      ? "#fff"
      : textColor;
    // Bases are 11 px, as in the DOM lanes. An inserted base too narrow for an
    // 11 px glyph keeps its marker and hint without a squeezed letter.
    if (cell.isInsert && cellWidth < 7) return;
    ctx.font = cell.isMismatch || cell.isInsert
      ? `700 11px ${fontFamily}`
      : `500 11px ${fontFamily}`;
    ctx.fillText(displayBase, x + cellWidth / 2, cell.isInsert ? Math.max(6, centerY - 4) : centerY);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Trace overlay
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Build anchor points that map raw trace sample indices to alignment-column
 * pixel centers. Each anchor corresponds to one non-gap read base in the
 * alignment. The array is in column order (not necessarily sorted by sample).
 *
 * For forward-strand reads, samples increase with column index.
 * For reverse-strand reads, samples decrease with column index
 * (the sequencer read the template in the opposite direction).
 */
function buildTraceAnchors(
  read: SangerRead,
  cells: AlignedCellCollection = alignedCellSourceForRead(read),
  cellPx = BASE_CELL_PX,
): TraceAnchor[] {
  const trace = read.trace!;
  const a     = read.alignment;
  const anchors: TraceAnchor[] = [];

  if (a.alignedRead.replace(/-/g, "").length === 0) return anchors;

  const seqLen = read.sequence.length;

  visitAlignedCells(cells, (cell) => {
    if (cell.readIndex < 0) return; // deletion in read, no trace sample
    const rawIdx = orientedReadIndexToRawIndex(
      a,
      cell.readIndex,
      seqLen,
      read.traceLeftTrim,
    );
    if (rawIdx < 0 || rawIdx >= trace.baseCalls.length) return;

    anchors.push({
      sample:         trace.baseCalls[rawIdx].peakPosition,
      colPixelCenter: cell.displayCenterCol * cellPx,
      rawBaseIdx:     rawIdx,
    });
  });

  return anchors;
}

/**
 * Build a map from quality-trimmed read base index → alignment column index.
 * Used to position LQ stripes and quality bars in alignment-column space.
 */
interface ReadIndexColumnLookup {
  get(index: number): number | undefined;
}

function buildReadIdxToCol(
  read: SangerRead,
  cells: AlignedCellCollection = alignedCellSourceForRead(read),
): ReadIndexColumnLookup {
  const a = read.alignment;
  // Read indexes are dense. A Float32Array keeps a 5 Mbp accepted batch lane at
  // ~20 MB instead of the much larger per-entry overhead of a JavaScript Map.
  const columns = new Float32Array(Math.max(0, read.sequence.length));
  columns.fill(-1);
  const seqLen = read.sequence.length;

  visitAlignedCells(cells, (cell) => {
    if (cell.readIndex < 0) return;
    const rawIdx = orientedReadIndexToRawIndex(
      a,
      cell.readIndex,
      seqLen,
      read.traceLeftTrim,
    );
    const trimmedIdx = rawIdx - read.traceLeftTrim;
    if (trimmedIdx >= 0 && trimmedIdx < columns.length) {
      columns[trimmedIdx] = Math.max(0, cell.displayLeftCol);
    }
  });

  return {
    get(index: number): number | undefined {
      if (!Number.isInteger(index) || index < 0 || index >= columns.length) return undefined;
      const column = columns[index];
      return column >= 0 ? column : undefined;
    },
  };
}

function renderTraceQualityBackdrop(
  area: HTMLElement,
  read: SangerRead,
  readIdxToCol: ReadIndexColumnLookup,
  canvasWidth: number,
  qualityThreshold: number,
  markerBudget: number,
  cellPx = BASE_CELL_PX,
): void {
  const qualityBins = buildBoundedIndexedValueBins(
    read.quality.length,
    (index) => {
      const q = read.quality[index];
      if (q < 0) return null;
      const col = readIdxToCol.get(index);
      return col === undefined ? null : { position: col, value: q };
    },
    0,
    Math.max(0, Math.round(canvasWidth / cellPx) - 1),
    markerBudget,
  ).sort((left, right) => left.start - right.start);

  type BackdropTier = "high" | "med" | "low" | "verylow";
  const tierForScore = (q: number): BackdropTier => {
    if (q < 10) return "verylow";
    if (q < qualityThreshold) return "low";
    if (q < 30) return "med";
    return "high";
  };
  const bands: Array<{ startCol: number; endCol: number; tier: BackdropTier }> = [];
  for (const bin of qualityBins) {
    const tier = tierForScore(bin.minValue);
    const startCol = Math.floor(bin.start);
    const endCol = Math.ceil(bin.end);
    const previous = bands[bands.length - 1];
    if (previous && previous.tier === tier && startCol <= previous.endCol + 1) {
      previous.endCol = Math.max(previous.endCol, endCol);
    } else {
      bands.push({ startCol, endCol, tier });
    }
  }
  if (bands.length === 0) return;

  const layer = area.createDiv({ cls: "molbio-smsa-trace-q-backdrop" });
  layer.style.width = `${canvasWidth}px`;
  layer.style.height = `${TRACE_HEIGHT}px`;

  for (const band of bands) {
    const el = layer.createDiv({ cls: `molbio-smsa-trace-q-band is-q-${band.tier}` });
    el.style.left = `${band.startCol * cellPx}px`;
    el.style.width = `${Math.max(cellPx, (band.endCol - band.startCol + 1) * cellPx)}px`;
  }
}

function renderTraceOverlay(
  seqArea:           HTMLElement,
  read:              SangerRead,
  template:          SangerTemplate,
  offsetX:           number,
  cleanups:          (() => void)[],
  qualityThreshold:  number,
  markerBudget:      number,
  positionLabelBudget: number,
  prebuiltAlignedCells?: AlignedCellCollection,
  cellPx = BASE_CELL_PX,
  yGain = 1,
): void {
  const a = read.alignment;
  const segments = sangerReferenceSegments(a, template);
  if (segments.length === 0) return;
  const displayStart = segments.length === 2 ? 1 : segments[0].start;
  const displayEnd = segments.length === 2 ? template.sequence.length : segments[0].end;
  const alignedCells = prebuiltAlignedCells ?? alignedCellSourceForRead(read);
  // Canvas width is the number of alignment columns × cell width, so the trace
  // sits exactly under the base row (which is also alignedRead.length cells wide).
  const alignedColCount = alignedDisplaySpanColumns(a);

  const area = seqArea.createDiv({ cls: "molbio-smsa-trace-area" });
  area.style.marginLeft = `${offsetX}px`;
  // A trace draws its own coordinate strip only when the view has no ruler
  // (traceDomBudgets gives it no labels otherwise).
  const showPosStrip = positionLabelBudget > 0;
  area.style.height = `${showPosStrip ? TRACE_HEIGHT + QUAL_BAR_HEIGHT + TRACE_POS_STRIP_HEIGHT_PX : TRACE_HEIGHT + QUAL_BAR_HEIGHT}px`;

  // A read that does not align keeps its lane and says why it is empty.
  if (alignmentConfidence(a) === "unaligned") {
    // Unclipped, so the note holds beside the name panel as the body scrolls.
    area.style.removeProperty("margin-left");
    area.classList.add("is-unaligned");
    area.createDiv({
      cls:  "molbio-smsa-no-trace-indicator is-unplaced",
      text: "No trace to place: the read does not align to the reference.",
    });
    return;
  }

  if (!read.trace || !read.trace.ok || read.trace.traceLength === 0 || read.trace.channels.size === 0) {
    area.createDiv({
      cls:  "molbio-smsa-no-trace-indicator",
      text: "No chromatogram data.",
    });
    return;
  }

  if (alignedColCount === 0) return;

  const canvasWidth = Math.max(1, alignedColCount * cellPx);
  // Build trimmed-read-index → alignment-column map for all quality overlays.
  const readIdxToCol = buildReadIdxToCol(read, alignedCells);

  renderTraceQualityBackdrop(
    area,
    read,
    readIdxToCol,
    canvasWidth,
    qualityThreshold,
    markerBudget,
    cellPx,
  );

  // ── Mismatch column overlays ────────────────────────────────
  // A translucent red vertical band spans
  // full trace height, visible UNDER the canvas. The canvas clearRect() leaves
  // transparent pixels so the red bg shows through where there are no peaks.
  // z-index 0 here; .molbio-smsa-chrom-host is z-index 1 → canvas paints on top.
  const markers = createBoundedPositionBinAccumulator(0, Math.max(0, a.alignedRead.length - 1), markerBudget);
  visitAlignedCells(alignedCells, cell => {
    const kind = verificationKindForCell(read, cell);
    if (kind !== "match" && kind !== "ambiguous") markers.add(cell.alignmentCol);
  });
  const legacyCells = Array.isArray(alignedCells) ? (alignedCells as readonly AlignedCell[]) : null;
  const source = legacyCells ? null : (alignedCells as AlignedCellSource);
  const legacyCellAtCol = (col: number): AlignedCell | undefined => (
    legacyCells
      ? (legacyCells[col]?.alignmentCol === col
          ? legacyCells[col]
          : legacyCells.find((candidate) => candidate.alignmentCol === col))
      : undefined
  );
  for (const bin of markers.finish()) {
    const cell = source ? source.cellAtAlignmentCol(bin.representative) : legacyCellAtCol(bin.representative);
    const first = source ? source.cellAtAlignmentCol(bin.start) : legacyCellAtCol(bin.start);
    const last = source ? source.cellAtAlignmentCol(bin.end) : legacyCellAtCol(bin.end);
    if (!cell || !first || !last) continue;
    const next = displayStart + (cell.insertionBoundaryCol ?? 0);
    const pos = cell.isInsert ? Math.min(template.sequence.length, next) : cell.templatePos;
    const marker = area.createDiv({ cls: "molbio-smsa-trace-mm", attr: {
      ...(bin.exact ? { "data-pos": String(pos), "data-alignment-col": String(cell.alignmentCol) } : {}),
      "data-range-alignment-col-start": String(bin.start), "data-range-alignment-col-end": String(bin.end),
      "data-count": String(bin.count),
    } });
    // A bin crossing the circular origin cannot be painted as a single interval.
    const width = last.displayLeftCol >= first.displayLeftCol ? last.displayLeftCol + last.displayWidthCol - first.displayLeftCol : first.displayWidthCol;
    marker.style.left = `${first.displayLeftCol * cellPx}px`;
    marker.style.width = `${Math.max(2, width * cellPx)}px`;
    marker.style.height = `${TRACE_HEIGHT}px`;
    setPassiveSangerHint(marker, !bin.exact ? `${bin.count} differences in this interval` : cell.isInsert
      ? insertionLabel(insertionAfter(next, a.circularReferenceLength), cell.readBase)
      : `${cell.isGap ? "Deletion" : "Mismatch"} at ${pos} · ${a.alignedTemplate[cell.alignmentCol]}→${cell.readBase}`);
  }

  // Build anchor points: sample-index → alignment-column pixel center
  const anchors = buildTraceAnchors(read, alignedCells, cellPx);

  const traceOptions: ChromatogramLayoutOptions & { yGain?: number } = {
    canvasWidth, traceHeight: TRACE_HEIGHT, yGain,
    samplesPerPixel: Math.max(0.01, read.trace.traceLength / canvasWidth),
    viewStart: 0, viewSamples: read.trace.traceLength,
  };
  const layout = anchors.length > 0
    ? computeAlignedChromatogramLayout(read.trace, anchors, canvasWidth, TRACE_HEIGHT, read.alignment.circularReferenceLength, yGain)
    : computeChromatogramLayout(read.trace, traceOptions);

  const host = area.createDiv({ cls: "molbio-smsa-chrom-host" });
  host.style.width  = `${canvasWidth}px`;
  host.style.height = `${TRACE_HEIGHT}px`;
  // Honesty for synthesized traces is carried by the always-visible gutter
  // toggle ("synth on/off", italic + dashed + tooltip) and formatTraceStatus
  // ("synth visible"), so no on-canvas badge is needed (it would scroll off the
  // wide trace area anyway).

  const result = renderChromatogram(host, {
    layout,
    canvasWidth,
    traceHeight: TRACE_HEIGHT,
    // Dense review lanes benefit from a slightly stronger
    // stroke than the standalone trace viewer, especially in dark themes.
    traceLineWidth: 1.65,
  });

  cleanups.push(() => {
    for (const tile of result.canvases) {
      tile.width = 0;
      tile.height = 0;
    }
  });

  // ── Low-quality crosshatch overlay ────────────────────────────────────────
  if (qualityThreshold > 0 && read.quality.some(q => q >= 0 && q < qualityThreshold)) {
    const lqLayer = area.createDiv({ cls: "molbio-smsa-lq-overlay" });
    lqLayer.style.width  = `${canvasWidth}px`;
    lqLayer.style.height = `${TRACE_HEIGHT}px`;
    const lowQualityBins = buildBoundedIndexedValueBins(
      read.quality.length,
      (i) => {
        const q = read.quality[i];
        if (q < 0 || q >= qualityThreshold) return null;
        const colIdx = readIdxToCol.get(i);
        return colIdx === undefined ? null : { position: colIdx, value: q };
      },
      0,
      Math.max(0, alignedColCount - 1),
      markerBudget,
    );
    for (const bin of lowQualityBins) {
      const stripe = lqLayer.createDiv({ cls: "molbio-smsa-lq-stripe" });
      stripe.style.left  = `${bin.start * cellPx}px`;
      stripe.style.width = `${Math.max(cellPx, (bin.end - bin.start + 1) * cellPx)}px`;
      stripe.dataset.count = String(bin.count);
      setPassiveSangerHint(
        stripe,
        bin.exact
          ? `Low-quality base below Q${qualityThreshold}`
          : `${bin.count.toLocaleString()} low-quality bases in this range (below Q${qualityThreshold})`,
      );
    }
  }

  // ── Quality bar strip below the trace ─────────────────────────────────────
  const qualBar = area.createDiv({ cls: "molbio-smsa-qual-bar-row" });
  qualBar.style.width    = `${canvasWidth}px`;
  qualBar.style.height   = `${QUAL_BAR_HEIGHT}px`;

  const qualityBins = buildBoundedIndexedValueBins(
    read.quality.length,
    (i) => {
      const q = read.quality[i];
      if (q < 0) return null;
      const colIdx = readIdxToCol.get(i);
      return colIdx === undefined ? null : { position: colIdx, value: q };
    },
    0,
    Math.max(0, alignedColCount - 1),
    markerBudget,
  );
  for (const bin of qualityBins) {
    const displayQ = Math.max(0, Math.round(bin.meanValue));
    const pct = Math.min(1, displayQ / 40);
    // Classification uses the minimum score in an aggregate so a narrow
    // low-quality pocket is never painted as trustworthy.
    const bar = qualBar.createDiv({
      cls: `molbio-smsa-qual-bar ${qualityBarClass(bin.minValue, qualityThreshold)}`,
      attr: {
        "data-count": String(bin.count),
        "data-range-start": String(bin.start),
        "data-range-end": String(bin.end),
      },
    });
    bar.style.left   = `${bin.start * cellPx}px`;
    bar.style.width  = `${Math.max(1, (bin.end - bin.start + 1) * cellPx - 1)}px`;
    bar.style.height = `${Math.round(pct * QUAL_BAR_HEIGHT)}px`;
    setPassiveSangerHint(
      bar,
      bin.exact
        ? `Q${displayQ}`
        : `${bin.count.toLocaleString()} bases · mean Q${displayQ} · range Q${Math.round(bin.minValue)}-Q${Math.round(bin.maxValue)}`,
    );
  }

  // ── Position label strip — template coordinates every 10 bp ───────────────
  if (!showPosStrip) return;
  const posStrip = area.createDiv({ cls: "molbio-smsa-trace-pos-strip" });
  posStrip.style.width = `${canvasWidth}px`;
  const templateSpan = Math.max(1, displayEnd - displayStart + 1);
  const labelBudget = positionLabelBudget;
  const tickEvery = Math.max(10, Math.ceil(templateSpan / labelBudget / 10) * 10);
  const firstTick = Math.ceil(displayStart / tickEvery) * tickEvery;
  let renderedLabels = 0;
  for (let pos = firstTick; pos <= displayEnd; pos += tickEvery) {
    if (renderedLabels >= labelBudget) break;
    const colIdx = pos - displayStart;
    const xPx = colIdx * cellPx;
    if (xPx < 0 || xPx > canvasWidth) continue;
    const tick = posStrip.createSpan({
      cls:  "molbio-smsa-trace-pos-label",
      text: String(pos),
    });
    tick.style.left = `${xPx}px`;
    renderedLabels++;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Coverage map (click-to-scroll)
// ─────────────────────────────────────────────────────────────────────────────

function renderCoverageMap(
  parent: HTMLElement,
  doc:    SangerMSADocument,
  cw:     number,
  state:  MSAViewState,
  body:   HTMLElement,
): void {
  const track = parent.createDiv({
    cls:  "molbio-smsa-track molbio-smsa-coverage-track",
    attr: { role: "region" },
  });
  // Count the reads that align: the same test as a row's "Does not align" state.
  const aligned = doc.reads.filter((read) => alignmentConfidence(read.alignment) !== "unaligned").length;
  addPassiveSangerMsaRegionLabel(
    track,
    `Coverage map — ${aligned === doc.reads.length ? "" : `${aligned} of `}${doc.reads.length} read${doc.reads.length !== 1 ? "s" : ""} aligned to ${doc.template.sequence.length} ${doc.options.consensusOnly ? "alignment columns" : "bp template"}. Click or use arrow keys on the coverage map to scroll.`,
  );
  track.style.minWidth = trackMinWidth(cw);

  // Non-interactive spacer: keeps coverage aligned with draggable read rows.
  track.createDiv({
    cls:  "molbio-smsa-drag-handle is-template-spacer",
    attr: { "aria-hidden": "true" },
  });

  // Left panel label
  const panel = track.createDiv({ cls: "molbio-smsa-name-panel is-coverage" });
  panel.createSpan({ cls: "molbio-smsa-coverage-label", text: "Coverage" });

  // Right seq area — flex inline for containing-block width (same as read tracks)
  const seqWrap = track.createDiv({ cls: "molbio-smsa-seq-wrap" });
  seqWrap.style.flex = `0 0 ${cw}px`;
  const seqArea = seqWrap.createDiv({ cls: "molbio-smsa-seq-area" });
  seqArea.style.width = `${cw}px`;

  const covBody = seqArea.createDiv({
    cls: "molbio-smsa-coverage-body",
    attr: { role: "slider", tabindex: "0" },
  });
  covBody.style.width    = `${doc.template.sequence.length * state.cellPx}px`;
  covBody.style.height   = `${COVERAGE_HEIGHT}px`;

  const templateLength = doc.template.sequence.length;
  const setCoveragePositionValue = (position: number): void => {
    covBody.setAttribute("aria-valuenow", String(position));
    covBody.setAttribute("aria-valuetext", `Position ${position}`);
  };
  const currentCoveragePosition = (): number => {
    const centeredX = Math.max(0, body.scrollLeft + Math.max(1, body.clientWidth - currentNamePanelWidth(body)) / 2);
    return Math.max(1, Math.min(templateLength, Math.round(centeredX / state.cellPx) + 1));
  };
  const scrollToCoveragePosition = (position: number): void => {
    const bounded = Math.max(1, Math.min(templateLength, Math.round(position)));
    body.scrollLeft = centeredScrollLeft(body, templatePosToX(bounded, state.cellPx));
    flushVirtualLanes(state);
    setCoveragePositionValue(bounded);
  };

  // Click/key-to-scroll: selecting any position in the coverage map scrolls the body
  addPassiveSangerMsaRegionLabel(covBody, "Coverage map position jump");
  covBody.setAttribute("aria-valuemin", "1");
  covBody.setAttribute("aria-valuemax", String(templateLength));
  setCoveragePositionValue(currentCoveragePosition());
  const excluded = ambiguousReadLabels(doc);
  setPassiveSangerHint(covBody, ["Click or use arrow keys to scroll to a position", ...excluded].join(" · "));
  if (excluded.length) setPassiveSangerHint(panel, excluded.join(" · "));
  covBody.addEventListener("click", (e: MouseEvent) => {
    const rect    = covBody.getBoundingClientRect();
    const clickX  = e.clientX - rect.left;
    const pos     = Math.round(clickX / state.cellPx) + 1;
    scrollToCoveragePosition(pos);
  });
  covBody.addEventListener("keydown", (event: KeyboardEvent) => {
    let next: number | null = null;
    const current = currentCoveragePosition();
    const fineStep = event.shiftKey ? 100 : 10;
    switch (event.key) {
      case "ArrowLeft":
        next = current - fineStep;
        break;
      case "ArrowRight":
        next = current + fineStep;
        break;
      case "PageUp":
        next = current - 100;
        break;
      case "PageDown":
        next = current + 100;
        break;
      case "Home":
        next = 1;
        break;
      case "End":
        next = templateLength;
        break;
    }
    if (next === null) return;
    event.preventDefault();
    scrollToCoveragePosition(next);
  });

  // Full template bar (background)
  covBody.createDiv({ cls: "molbio-smsa-cov-template" });

  // Per-read bars
  const accepted = new Set(independentSangerReads(sangerObservationReads(doc)));
  const acceptedReadCount = Math.max(1, accepted.size);
  const pitch = Math.min(10, (COVERAGE_HEIGHT - 8) / acceptedReadCount);
  const barH = Math.min(8, pitch, Math.max(1, Math.floor(pitch) - 1));
  let acceptedReadIndex = 0;
  for (let i = 0; i < doc.reads.length; i++) {
    const read = doc.reads[i];
    const a    = read.alignment;
    const activeMismatch = currentMismatch(state);

    if (!accepted.has(read)) continue;
    const mismatchMarkerBudget = markerBudgetPerLane(
      SANGER_COVERAGE_MARKER_TOTAL_BUDGET,
      acceptedReadCount,
      400,
      acceptedReadIndex,
    );
    acceptedReadIndex++;

    const spans = sangerReferenceSegments(a, doc.template);
    const coverageLabel = spans.map((span) => `${span.start}–${span.end}`).join(" and ");
    const bars = spans.map((span) => {
      const bar = covBody.createDiv({
        cls: `molbio-smsa-cov-read${state.selectedReadId === read.id ? " is-selected-read" : ""}`,
        attr: {
          role: "button",
          tabindex: "0",
          "aria-label": `Select ${read.name}; coverage ${coverageLabel}`,
        },
      });
      bar.style.left   = `${(span.start - 1) * state.cellPx}px`;
      bar.style.width  = `${Math.max(state.cellPx, (span.end - span.start + 1) * state.cellPx)}px`;
      bar.style.top    = `${4 + (acceptedReadIndex - 1) * pitch}px`;
      bar.style.height = `${barH}px`;
      // Every bar has a 24 px hit area. Stacked bars' areas overlap, so each
      // is clipped at the midpoint to its neighbours: a click reaches the
      // read nearest the pointer, and a lone bar keeps the whole 24 px.
      bar.style.setProperty("--molbio-smsa-cov-hit-pad", `${(READ_BAR_HIT_PX - barH) / 2}px`);
      if (acceptedReadCount > 1) {
        const stackIndex = acceptedReadIndex - 1;
        bar.style.setProperty("--molbio-smsa-cov-hit-clip", readBarHitClip(
          stackIndex > 0 ? pitch : null,
          stackIndex < acceptedReadCount - 1 ? pitch : null,
        ));
      }
      bar.createSpan({ cls: "molbio-smsa-bar-hit", attr: { "aria-hidden": "true" } });
      bar.style.opacity = read.viewState.hidden ? "0.3" : "1";
      setPassiveSangerHint(bar, `${read.name} · ${coverageLabel} · ${(a.pairwiseIdentity * 100).toFixed(1)}%`);
      bar.dataset.readId = read.id;
      if (state.selectedReadId === read.id) {
        bar.setAttribute("aria-current", "true");
      }
      return bar;
    });

    // Mismatch ticks on the coverage bar. Dense reads collapse into exact
    // coordinate bins; the full list remains available to mismatch navigation.
    // Inserted and deleted bases are marked with the substitutions.
    const mismatchBins = buildBoundedPositionBins(
      readDifferencePositions(read),
      isOriginSpanningAlignment(a) ? 1 : a.templateStart,
      isOriginSpanningAlignment(a) ? a.circularReferenceLength! : a.templateEnd,
      mismatchMarkerBudget,
    );
    for (const bin of mismatchBins) {
      const isCurrent = activeMismatch?.readId === read.id
        && activeMismatch.pos >= bin.start
        && activeMismatch.pos <= bin.end;
      const tick = covBody.createDiv({
        cls: `molbio-smsa-cov-mm-tick${isCurrent ? " is-current-mismatch" : ""}`,
        attr: {
          "data-read-id": read.id,
          ...(bin.exact ? { "data-pos": String(bin.representative) } : {}),
          "data-range-start": String(bin.start),
          "data-range-end": String(bin.end),
          "data-count": String(bin.count),
        },
      });
      tick.style.left = `${(bin.start - 1) * state.cellPx}px`;
      tick.style.width = `${Math.max(
        1,
        (bin.end - bin.start + 1) * state.cellPx,
      )}px`;
      tick.style.top  = `${4 + (acceptedReadIndex - 1) * pitch}px`;
      tick.style.height = `${barH}px`;
      setPassiveSangerHint(
        tick,
        bin.exact
          ? `Difference at pos ${bin.representative}`
          : `${bin.count.toLocaleString()} differences from ${Math.round(bin.start).toLocaleString()}-${Math.round(bin.end).toLocaleString()}`,
      );
    }

    const activateCoverageBar = (): void => {
      selectSangerRead(read.id, doc, state, { scrollRow: false });
      scrollToCoveragePosition(a.templateStart);
    };

    // Both segments select the same read and retain keyboard activation.
    for (const bar of bars) {
      bar.addEventListener("click", (e: MouseEvent) => {
        e.stopPropagation(); // don't double-fire the covBody handler
        activateCoverageBar();
      });
      bar.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        activateCoverageBar();
      });
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Realign confirm dialog (preserves per-read trims by default)
// ─────────────────────────────────────────────────────────────────────────────

function showRealignConfirmDialog(
  anchor:   HTMLElement,
  callback: (resetTrims: boolean) => void,
  hasTrimmedReads: boolean,
  cleanups?: (() => void)[],
): void {
  // Remove any existing popup
  const existing = document.querySelector<HTMLElement>(".molbio-smsa-realign-dialog");
  if (existing) {
    const closeExisting = (existing as HTMLElement & { __molbioClose?: (restoreFocus?: boolean) => void }).__molbioClose;
    if (closeExisting) closeExisting(false);
    else existing.remove();
  }

  const popup = document.createElement("div");
  const popupId = `molbio-smsa-realign-dialog-${++sangerMsaRealignDialogId}`;
  popup.id = popupId;
  popup.className = "molbio-smsa-realign-dialog";
  popup.setAttribute("role", "dialog");
  popup.setAttribute("aria-label", "Realign options");

  const msg = document.createElement("p");
  msg.className = "molbio-smsa-realign-dialog-msg";
  msg.textContent = "Realigning resets manual read positions.";
  popup.appendChild(msg);

  const keepBtn = document.createElement("button");
  keepBtn.type = "button";
  keepBtn.className = "molbio-smsa-realign-dialog-btn is-primary";
  keepBtn.textContent = hasTrimmedReads ? "Realign (keep trims)" : "Realign";
  popup.appendChild(keepBtn);

  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "molbio-smsa-realign-dialog-btn";
  resetBtn.textContent = "Realign all (reset trims)";
  if (hasTrimmedReads) popup.appendChild(resetBtn);
  popup.createEl("button", { text: "Cancel", attr: { type: "button" } }).onclick = () => dismiss(true);

  document.body.appendChild(popup);
  positionFixedPopover(anchor, popup, 260);
  anchor.setAttribute("aria-haspopup", "dialog");
  anchor.setAttribute("aria-controls", popupId);
  anchor.setAttribute("aria-expanded", "true");
  const updatePosition = (): void => {
    if (popup.isConnected) positionFixedPopover(anchor, popup, 260);
  };
  window.addEventListener("resize", updatePosition);
  window.addEventListener("scroll", updatePosition, true);

  let dismissed = false;
  let outsideTimer = 0;

  function dismiss(restoreFocus = false): void {
    if (dismissed) return;
    dismissed = true;
    if (outsideTimer !== 0) {
      clearTimeout(outsideTimer);
      outsideTimer = 0;
    }
    popup.remove();
    document.removeEventListener("mousedown", onOutside);
    document.removeEventListener("keydown", onKey);
    window.removeEventListener("resize", updatePosition);
    window.removeEventListener("scroll", updatePosition, true);
    anchor.setAttribute("aria-expanded", "false");
    anchor.removeAttribute("aria-controls");
    if (restoreFocus && anchor.isConnected) anchor.focus({ preventScroll: true });
  }

  function onOutside(e: MouseEvent): void {
    if (!popup.contains(e.target as Node)) dismiss(true);
  }
  function onKey(e: KeyboardEvent): void {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      dismiss(true);
      return;
    }
    trapDialogTabKey(e, popup);
  }

  keepBtn.addEventListener("click", () => { dismiss(false); callback(false); });
  resetBtn.addEventListener("click", () => { dismiss(false); callback(true); });
  (popup as HTMLElement & { __molbioClose?: (restoreFocus?: boolean) => void }).__molbioClose = dismiss;
  cleanups?.push(() => dismiss(false));

  document.addEventListener("keydown", onKey);
  outsideTimer = window.setTimeout(() => {
    outsideTimer = 0;
    if (!dismissed && popup.isConnected) document.addEventListener("mousedown", onOutside);
  }, 0);

  keepBtn.focus();
}

// ─────────────────────────────────────────────────────────────────────────────
// Trim panel (inline 5'/3' Phred trim controls per read)
// ─────────────────────────────────────────────────────────────────────────────

function renderTrimPanel(
  parent:          HTMLElement,
  read:            SangerRead,
  doc:             SangerMSADocument,
  rebuild:         () => void,
  state:           MSAViewState,
): () => void {
  const panel = document.createElement("div");
  panel.className = "molbio-smsa-trim-panel";
  parent.appendChild(panel);

  const seqLen = read.trimSource?.sequence.length ?? read.sequence.length;
  const sourceQuality = read.trimSource?.quality ?? read.quality;

  // ── 5' offset ──────────────────────────────────────────────────────────────
  const row5 = document.createElement("div");
  row5.className = "molbio-smsa-trim-row";
  panel.appendChild(row5);

  const lbl5 = document.createElement("label");
  lbl5.className = "molbio-smsa-trim-label";
  lbl5.textContent = "5′ trim (bp)";
  row5.appendChild(lbl5);

  const inp5 = document.createElement("input");
  inp5.type      = "number";
  inp5.className = "molbio-smsa-trim-input";
  inp5.min       = "0";
  inp5.max       = String(seqLen);
  inp5.value     = String(read.viewState.trim?.offset5p ?? 0);
  inp5.setAttribute("aria-label", "5′ trim offset (bases)");
  inp5.id = lbl5.htmlFor = parent.id + "-5p";
  row5.appendChild(inp5);

  // ── 3' offset ──────────────────────────────────────────────────────────────
  const row3 = document.createElement("div");
  row3.className = "molbio-smsa-trim-row";
  panel.appendChild(row3);

  const lbl3 = document.createElement("label");
  lbl3.className = "molbio-smsa-trim-label";
  lbl3.textContent = "3′ trim (bp)";
  row3.appendChild(lbl3);

  const inp3 = document.createElement("input");
  inp3.type      = "number";
  inp3.className = "molbio-smsa-trim-input";
  inp3.min       = "0";
  inp3.max       = String(seqLen);
  inp3.value     = String(read.viewState.trim?.offset3p ?? 0);
  inp3.setAttribute("aria-label", "3′ trim offset (bases)");
  inp3.id = lbl3.htmlFor = parent.id + "-3p";
  row3.appendChild(inp3);

  // ── Phred min slider ───────────────────────────────────────────────────────
  const rowQ = document.createElement("div");
  rowQ.className = "molbio-smsa-trim-row";
  panel.appendChild(rowQ);

  const lblQ = document.createElement("label");
  lblQ.className = "molbio-smsa-trim-label";
  lblQ.textContent = "Q≥";
  rowQ.appendChild(lblQ);

  const sliderQ = document.createElement("input");
  sliderQ.type      = "range";
  sliderQ.className = "molbio-smsa-trim-qual-slider";
  sliderQ.min       = "0";
  sliderQ.max       = "40";
  sliderQ.value     = String(read.viewState.trim?.phredMin ?? state.trimQ ?? 20);
  sliderQ.setAttribute("aria-label", "Phred quality minimum for auto-trim");
  // Aria-valuetext so SR users hear "Q ≥ 20" instead of bare "20".
  sliderQ.setAttribute("aria-valuetext", `Q ≥ ${sliderQ.value}`);
  setPassiveSangerHint(sliderQ, "Phred quality minimum used by Auto-trim");
  sliderQ.id = lblQ.htmlFor = parent.id + "-quality";
  rowQ.appendChild(sliderQ);

  const dispQ = document.createElement("span");
  dispQ.className   = "molbio-smsa-trim-qual-display";
  dispQ.textContent = sliderQ.value;
  rowQ.appendChild(dispQ);

  sliderQ.addEventListener("input", () => {
    dispQ.textContent = sliderQ.value;
    sliderQ.setAttribute("aria-valuetext", `Q ≥ ${sliderQ.value}`);
  });

  // ── Action buttons row ─────────────────────────────────────────────────────
  const btnRow = document.createElement("div");
  btnRow.className = "molbio-smsa-trim-btn-row";
  panel.appendChild(btnRow);

  const applyBtn = document.createElement("button");
  applyBtn.type = "button";
  applyBtn.className = "molbio-smsa-trim-action-btn is-primary";
  applyBtn.textContent = "Apply";
  applyBtn.setAttribute("aria-label", "Apply trim offsets");
  btnRow.appendChild(applyBtn);

  const autoBtn = document.createElement("button");
  autoBtn.type = "button";
  autoBtn.className = "molbio-smsa-trim-action-btn";
  autoBtn.textContent = "Auto";
  autoBtn.setAttribute("aria-label", "Auto-trim using Phred threshold");
  btnRow.appendChild(autoBtn);

  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "molbio-smsa-trim-action-btn";
  resetBtn.textContent = "Reset";
  resetBtn.setAttribute("aria-label", "Reset to full read");
  resetBtn.disabled = read.viewState.trim === null;
  btnRow.appendChild(resetBtn);

  const preview = panel.appendChild(document.createElement("output"));
  preview.setAttribute("aria-live", "polite");
  let trimAbort: AbortController | null = null;
  const updatePreview = (): void => {
    const left = inp5.valueAsNumber, right = inp3.valueAsNumber;
    const valid = Number.isInteger(left) && Number.isInteger(right) && Math.min(left, right) >= 0 && left + right < seqLen;
    applyBtn.disabled = !valid && !trimAbort;
    preview.textContent = valid ? `Keep ${seqLen - left - right} of ${seqLen} bp` : "Enter whole offsets that leave at least one base.";
  };
  updatePreview();
  inp5.oninput = inp3.oninput = updatePreview;
  panel.addEventListener("keydown", event => {
    if (event.key === "Enter" && (event.target as Element)?.matches("input")) {
      event.preventDefault();
      applyBtn.click();
    }
  });
  const commitTrim = (offset5p: number, offset3p: number, phredMin: number): void => {
    if (trimAbort) { trimAbort.abort(); return; }
    const controller = new AbortController();
    trimAbort = controller;
    const priorAlignment = read.alignment;
    applyBtn.textContent = "Cancel";
    applyBtn.setAttribute("aria-label", "Cancel trim realignment");
    autoBtn.disabled = resetBtn.disabled = true;
    void (async () => {
      try {
        const trimmed = offset5p === 0 && offset3p === 0
          ? await resetReadTrimAsync(read, doc.template, { signal: controller.signal, autoOrient: doc.options?.autoOrient })
          : await applyReadTrimAsync(read, { offset5p, offset3p, phredMin }, doc.template, { signal: controller.signal, autoOrient: doc.options?.autoOrient });
        if (controller.signal.aborted || !panel.isConnected || read.alignment !== priorAlignment) return;
        Object.assign(read, trimmed);
        invalidateEnrichedMismatchCache(read);
        const row = panel.closest(".molbio-smsa-read-track");
        const restoreFocus = panel.contains(panel.ownerDocument.activeElement);
        if (restoreFocus) {
          parent.hidePopover?.();
          row?.querySelector<HTMLButtonElement>(".molbio-smsa-trim-toggle-btn")?.focus({ preventScroll: true });
        }
        state.persistManualOffsets?.(true, {
          activeSelector: ".molbio-smsa-trim-toggle-btn",
          returnSelector: ".molbio-smsa-trim-toggle-btn",
        }, true);
        rebuild();
        if (restoreFocus) focusReadControlAfterRebuild(state, read.id, ".molbio-smsa-trim-toggle-btn");
      } catch (err) {
        if (!controller.signal.aborted && !isAlignmentAbort(err)) notify.error("Could not trim the read.", err);
      } finally {
        if (trimAbort === controller) trimAbort = null;
        if (panel.isConnected) {
          applyBtn.textContent = "Apply";
          applyBtn.setAttribute("aria-label", "Apply trim offsets");
          autoBtn.disabled = false;
          resetBtn.disabled = read.viewState.trim === null;
        }
      }
    })();
  };

  // ── Apply ──────────────────────────────────────────────────────────────────
  applyBtn.addEventListener("click", () => {
    if (trimAbort) { trimAbort.abort(); return; }
    updatePreview();
    if (applyBtn.disabled) return;
    const off5 = inp5.valueAsNumber, off3 = inp3.valueAsNumber;
    const minQ = Number(sliderQ.value);
    commitTrim(off5, off3, minQ);
  });

  // ── Auto ───────────────────────────────────────────────────────────────────
  autoBtn.addEventListener("click", () => {
    const minQ = Math.max(0, Math.min(40, parseInt(sliderQ.value, 10) || 0));
    const offsets = autoTrimOffsets(sourceQuality, minQ);
    inp5.value = String(offsets.offset5p);
    inp3.value = String(offsets.offset3p);
    updatePreview();
  });

  // ── Reset ──────────────────────────────────────────────────────────────────
  resetBtn.addEventListener("click", () => {
    commitTrim(0, 0, 0);
  });
  return () => { trimAbort?.abort(); };
}
