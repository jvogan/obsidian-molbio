import { SANGER_VERIFICATION_EVIDENCE_VERSION } from "../plasmid/sanger-msa";
import { noteReferencePath } from "../note-references";
import { copyStandaloneExport } from "../standalone-export-privacy";
/**
 * sanger-trace-view.ts — Obsidian FileView for .ab1 Sanger trace files.
 *
 * Registered for the ".ab1" and ".abi" extensions. Reads the binary file,
 * parses it via parseAb1(), computes the chromatogram layout, and renders it
 * using the canvas + SVG renderer. Includes a header bar with sample name,
 * read length, mean Q-score, and an "Align to reference..." button.
 */

import { FileView, FuzzySuggestModal, Menu, setIcon, TFile, WorkspaceLeaf } from "obsidian";
import type { App, ViewStateResult } from "obsidian";
import { MAX_AB1_BYTES, parseAb1, parseAb1Async, trimByQuality } from "../plasmid/ab1";
import type { TrimRange } from "../plasmid/ab1";
import type { AnchorConfig } from "../plasmid/msa-builder-parse";
import { computeChromatogramLayout } from "../plasmid/chromatogram-layout";
import { addPlannedEdgeLabels, planBaseLabels, renderChromatogram, setBaseLabelPlan, updateChromatogram } from "../plasmid/chromatogram-render";
import {
  isAlignmentAbort,
  type SmithWatermanWorkerLike,
} from "../plasmid/alignment-worker-client";
import { getMolBioPlugin } from "../plugin-id";
import { parseTraceReferenceIdentity, type RememberedSangerReference, type SangerReferenceChoiceStamps, type TraceReferenceIdentity } from "../sanger-reference-memory";
import {
  analyzeProteinConsequences, indeterminateProteinConsequences,
  canonicalAlignmentFromPairwise,
  type ProteinConsequenceReport,
} from "../plasmid/protein-consequence";
import { extractFirstPlasmidBlock, getVaultDuplicatePlasmidIdPaths, invalidatePlasmidCache, loadFreshVaultPlasmidByPath, loadVaultPlasmids } from "../vault-utils";
import { parsePlasmidBlock } from "../plasmid/parse";
import type { VaultPlasmid } from "../vault-utils";
import { renderAlignment } from "../plasmid/alignment-render";
import { alignSangerTraceSlice } from "./sanger-msa/sanger-msa-aligner";
import { hasSupportedPlacement, sangerPlacementLabel } from "../plasmid/sanger-alignment-policy";
import { circularReferencePosition } from "../plasmid/sanger-circular-alignment";
import { reverseComplement } from "../plasmid/bio";
import { MAX_PAIRWISE_PLASMID_LENGTH, PAIRWISE_LENGTH_LIMIT_MESSAGE, pairwiseComparedPositions } from "../plasmid/align";
import { notify } from "../util/notify";
import { captureAndRestoreFocus } from "./modal-utils";
import {
  summarizeVerification, sangerEvidenceBases, computeDirectVerificationEvidenceHash, defaultSangerReviewedFeature, sangerReviewedSpanLabel,
  sangerCoveragePercent,
  sangerVerificationScopeSummary,
  sangerReviewedReferenceRange,
  verificationIdentityPercent,
  verificationLabel,
  type MolBioVerificationRecord,
} from "../plasmid/identity";
import { readMolBioFrontmatterFromSource, readMolBioFrontmatterRecord, writeVerificationRecord } from "../vault-metadata";
import { captureSangerSourceRevision, type SangerSourceRevision } from "../plasmid/sanger-source-revision";
import { assertSangerSourceRevisions, assertSangerSourceRevisionStats, SangerVerificationSourcesChangedError } from "./sanger-msa/sanger-source-revisions";
import { SafeProcessConflictError } from "../util/frontmatter-safe";
import { logActivity } from "./activity-log";
import { directReviewReferenceFingerprint } from "./notebook-direct-review";
import { renderCodeblockError } from "../plasmid/render";
import { SANGER_TRACE_REFERENCE_STATE_KEY, VIEW_TYPE_SANGER } from "./sanger-trace-open";
import {
  isSangerShortcutBlocked,
  mountSangerMsaViewer,
  SANGER_MSA_SELECT_POSITION_EVENT,
  type SangerMsaSelectPositionDetail,
} from "./sanger-msa";
import { buildTraceReviewDocument } from "./sanger-msa/trace-review-document";
import { clearObsidianTooltips } from "./tooltip-utils";
import {
  clampTraceSamplesPerPixel,
  defaultTraceSamplesPerPixel,
  overviewSeekTravel,
  overviewTailStart,
  overviewThumb,
  restoreTraceSamplesPerPixel,
  stepTraceSamplesPerPixel,
  TRACE_DEFAULT_BASE_PITCH_PX,
  TRACE_FALLBACK_SAMPLES_PER_PIXEL,
  TRACE_VIEW_BASE_PITCH_PX,
  TRACE_VIEW_MIN_SAMPLES_PER_PIXEL,
  traceAlignmentDifferences,
  trimmedReadQualityDescription,
  traceScrollLeftForPeak,
  traceScrollWidth,
  traceTickEvery,
  traceZoomLabel,
} from "../plasmid/sanger-trace-review";

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

export { VIEW_TYPE_SANGER } from "./sanger-trace-open";

/** The no-reference line and its invisible reserve say the same words, so the row keeps its height when the real line arrives. */
const NO_REFERENCE_LINE = "No reference linked. Align to a plasmid note to check each base.";
const CANVAS_WIDTH = 3000;       // bounded painted viewport; scroll width follows trace length
/** Quality-trim cutoffs the shading and Copy FASTQ offer; alignment and verification always use Q20. */
const TRIM_CUTOFFS = [15, 20, 25, 30] as const;
/** Peak-height steps (a multiplier of the plot's own scale); 1x is the default. */
const Y_GAINS = [0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8] as const;
const TRACE_HEIGHT = 320;
/** The quality strip under the peaks, below a divider: QUALITY_NAME_LANE px over the Q40 line (its name
 *  sits there, clear of the Q40 label under it), then bars QUALITY_BAR_SCALE px per Q up to Q40, then 4 px of foot. */
const QUALITY_NAME_LANE = 30;
const QUALITY_BAR_SCALE = 1.25;
const QUALITY_HEIGHT = QUALITY_NAME_LANE + 40 * QUALITY_BAR_SCALE + 4;
/** The quality strip's scale at its left (from the plot's edge): Q40 and Q20 end 6 px short of it, over the
 *  guide lines' start (2 px short of it). A bar is never hidden under it: the labels carry a halo, so the
 *  first calls of a read keep their bars. */
const QUALITY_SCALE_WIDTH = 28;
/** The ruler over the peaks: base letters (baseline 16), positions (baseline 30), then its axis line;
 *  the traces are drawn under it, so no peak reaches a letter or a number. */
const TRACE_TOP = 36;
/** Room between the traces' baseline and the quality strip's divider. */
const TRACE_FOOT = 8;
/** The read's numbers under the plot, each said once (the header names the read and its length, the
 *  panel under them its reference): fixed cells from the first paint, "—" until known. */
const SUMMARY_ROWS = [["meanq", "Mean quality, all bases"], ["q20", "Q20 span"]] as const;
type SummaryKey = typeof SUMMARY_ROWS[number][0];
/** Room between the plot's edges and the trace, so the outer letters on screen are whole. */
const TRACE_EDGE_PX = 8;
/** The overview's thumb is never narrower than this (its CSS `min-width` is the same). */
const OVERVIEW_THUMB_MIN_PX = 8;
/** Lowest trace height; the plot fills the pane's height above the read's numbers (styles.css). */
const TRACE_MIN_HEIGHT = 160;
const MAX_ALIGN_LEN = MAX_PAIRWISE_PLASMID_LENGTH;

const REFERENCE_IDENTITY_STATE_KEY = "alignReferenceIdentity";
const CLEAR_REFERENCE = Symbol();

interface TraceVerificationReview {
  parsed: ReturnType<typeof parseAb1>;
  loadToken: number;
  alignGeneration: number;
  range: { start: number; end: number };
  traceSource: SangerSourceRevision;
  referenceSource: SangerSourceRevision;
  referenceId?: string;
  referenceBlock: string;
  readLength: number;
  referenceLength: number;
  searchedReadLength: number;
  searchedReferenceLength: number;
  /** True when the read matched the reference as its reverse complement. */
  readReversed: boolean;
  /** Trimmed read bases the local alignment left out. */
  unalignedReadBases: number;
  /** True when those bases continue across a circular reference's origin. */
  crossesOrigin: boolean;
  /** The verification the reference note already records, if any. */
  savedVerification: MolBioVerificationRecord | null;
}

/** Short or ambiguous sequences can leave too few called bases to use this check. */
function hasSharedReadWord(read: string, reference: string, circular: boolean): boolean | undefined {
  const words = new Set<string>();
  for (const [run] of read.matchAll(/[ACGT]{12,}/g)) {
    const reverse = reverseComplement(run);
    for (let i = 0; i + 12 <= run.length; i++) {
      words.add(run.slice(i, i + 12));
      words.add(reverse.slice(i, i + 12));
    }
  }
  if (!words.size || reference.length < 12) return;
  const target = circular ? reference + reference.slice(0, 11) : reference;
  let comparable = false;
  for (const [run] of target.matchAll(/[ACGT]{12,}/g)) {
    comparable = true;
    for (let i = 0; i + 12 <= run.length; i++) {
      if (words.has(run.slice(i, i + 12))) return true;
    }
  }
  return comparable ? false : undefined;
}

// ────────────────────────────────────────────────────────────────────────────
// Plasmid picker modal (FuzzySuggestModal)
// ────────────────────────────────────────────────────────────────────────────

type ReferencePickerItem = VaultPlasmid | typeof CLEAR_REFERENCE;

class PlasmidPickerModal extends FuzzySuggestModal<ReferencePickerItem> {
  private readonly plasmids: VaultPlasmid[];
  private readonly onSelect: (p: ReferencePickerItem) => void;

  constructor(
    app: import("obsidian").App,
    plasmids: VaultPlasmid[],
    onSelect: (p: ReferencePickerItem) => void,
    private readonly linkedPath?: string,
    private readonly canClear = false,
  ) {
    super(app);
    this.containerEl?.classList?.add("molbio-dialog-layer");
    captureAndRestoreFocus(this);
    this.plasmids = plasmids;
    this.onSelect = onSelect;
    this.setPlaceholder("Select a reference plasmid…");
  }

  getItems(): ReferencePickerItem[] {
    return this.canClear ? [...this.plasmids, CLEAR_REFERENCE] : this.plasmids;
  }

  getItemText(item: ReferencePickerItem): string {
    if (item === CLEAR_REFERENCE) return "Clear reference";
    return `${item.path === this.linkedPath ? "Linked reference · " : ""}${item.name} · ${item.path}`;
  }

  onChooseItem(item: ReferencePickerItem): void {
    this.onSelect(item);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Shared alignment worker (mirrors resolveSangerAlignmentWorker in the MSA
// view: the plugin hosts its AlignmentWorkerClient on `alignmentClient`;
// absent → the worker-fallback helper runs the same yielding Smith-Waterman).
// ────────────────────────────────────────────────────────────────────────────

function resolveSangerTraceAlignmentWorker(app: App): SmithWatermanWorkerLike | undefined {
  const plugin = getMolBioPlugin<{
    alignmentClient?: SmithWatermanWorkerLike;
  }>(
    (app as App & {
      plugins?: { plugins?: Record<string, { alignmentClient?: SmithWatermanWorkerLike }> };
    }).plugins?.plugins,
  );
  return plugin?.alignmentClient;
}

/**
 * The trim cutoff from Settings (`defaultSangerTrimQ`). Settings offers Q10 to Q35, and the view
 * starts at exactly that Q, with a chip of its own when it is none of the usual four; a value
 * outside that range is snapped to the nearest chip. Q20 when unset.
 */
function defaultTrimCutoff(app: App): number {
  const settings = getMolBioPlugin<{ settings?: Record<string, unknown> }>(
    (app as App & { plugins?: { plugins?: Record<string, { settings?: Record<string, unknown> }> } }).plugins?.plugins,
  )?.settings;
  const q = settings?.defaultSangerTrimQ;
  if (typeof q !== "number" || !Number.isFinite(q)) return 20;
  const rounded = Math.round(q);
  if (rounded >= 10 && rounded <= 35) return rounded;
  return TRIM_CUTOFFS.reduce((best, c) => (Math.abs(c - q) < Math.abs(best - q) ? c : best), 20 as number);
}

const CONSEQUENCE_STATUS_LABELS: Record<string, string> = {
  evaluated: "checked",
  indeterminate: "could not be settled",
  "not-evaluated": "not checked",
};
const CONSEQUENCE_KIND_LABELS: Record<string, string> = {
  unchanged: "protein unchanged",
  synonymous: "silent change",
  missense: "amino acid change",
  nonsense: "premature stop",
  "start-loss": "start codon lost",
  "stop-loss": "stop codon lost",
  "in-frame-indel": "in-frame insertion or deletion",
  frameshift: "frameshift",
  indeterminate: "could not be settled",
  mixed: "several kinds of change",
};

/** "not-evaluated" as "not checked": the words a protein consequence report uses, for the person reading it. */
export function proteinConsequenceStatusLabel(status: string): string {
  return CONSEQUENCE_STATUS_LABELS[status] ?? status.replace(/-/g, " ");
}

/** A consequence kind or overall result in plain words ("missense" as "amino acid change"). */
export function proteinConsequenceOverallLabel(kind: string): string {
  return CONSEQUENCE_KIND_LABELS[kind] ?? kind.replace(/-/g, " ");
}

/** The usual cutoffs, plus the configured one when it is another value, in order. */
export function trimCutoffChoices(current: number): number[] {
  return [...new Set<number>([...TRIM_CUTOFFS, current])].sort((a, b) => a - b);
}

// ────────────────────────────────────────────────────────────────────────────
// SangerTraceView
// ────────────────────────────────────────────────────────────────────────────

/**
 * One line on what the reference already records, so a reopened review
 * shows that it was saved, and from which trace.
 */
export function savedVerificationText(
  saved: MolBioVerificationRecord | null | undefined,
  tracePath: string,
  observed?: Pick<TraceVerificationReview, "traceSource" | "referenceSource" | "referenceBlock" | "referenceId">,
): string | null {
  if (!saved) return null;
  const scope = saved.reviewedScope;
  const span = scope && scope.referenceStart > 0
    ? ` · reference ${sangerReviewedReferenceRange(scope)}`
    : "";
  const reviewedSpanLabel = saved.reviewedSpanLabel
    ?? (saved.reviewedSpan ? sangerReviewedSpanLabel(saved.reviewedSpan) : null);
  const over = reviewedSpanLabel && (saved.status === "verified" || saved.status === "warning")
    ? ` over ${reviewedSpanLabel}`
    : "";
  const date = saved.verifiedAt ? ` · ${saved.verifiedAt.slice(0, 10)}` : "";
  const source = saved.traceFile === tracePath ? "this trace" : saved.traceSample ?? saved.traceFile ?? "another review";
  if (observed && (saved.status === "verified" || saved.status === "warning")) {
    const reviewed = saved.reviewedSources ?? [];
    const current = saved.evidenceHash === computeDirectVerificationEvidenceHash(saved) && !saved.needsReview && saved.evidenceVersion === SANGER_VERIFICATION_EVIDENCE_VERSION
      && saved.traceFile === tracePath && (!saved.referenceId || saved.referenceId === observed.referenceId)
      && reviewed.length === 2 && reviewed.some(item => item.kind === "binary" && item.path === tracePath && item.revision === observed.traceSource.revision)
      && reviewed.some(item => item.kind === "text" && item.path === observed.referenceSource.path)
      && saved.referenceFingerprint != null && saved.referenceFingerprint === directReviewReferenceFingerprint(observed.referenceBlock, saved.reviewedFeature);
    if (!current) return `Reviewed earlier · saved ${saved.needsReview ? "verified" : saved.status}${over} for ${source}${span}${date}. Saving replaces it.`;
  }
  return `Saved for ${source}: ${verificationLabel(saved)}${saved.needsReview ? "" : over}${span}${date}. Saving replaces it.`;
}

/**
 * The notice after a save names why a review is only a warning: its
 * differences, a reference it does not fully cover, or a truncated search.
 */
export function verificationSavedNotice(name: string, record: MolBioVerificationRecord): string {
  const causes: string[] = [];
  if (record.status === "warning") {
    const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
    if (record.mismatches) causes.push(plural(record.mismatches, "substitution"));
    if (record.insertions) causes.push(plural(record.insertions, "inserted base"));
    if (record.deletions) causes.push(plural(record.deletions, "deleted base"));
    const coverage = record.reviewedScope?.referenceCoverage;
    if (typeof coverage === "number" && coverage < 1) {
      causes.push(`partial coverage (${Math.floor(coverage * 100)}%)`);
    }
    if (record.reviewedScope?.searchTruncated) causes.push("search truncated");
  }
  return `Updated verification for ${name}: ${[record.status, ...causes].join(", ")}.`;
}

export class SangerTraceView extends FileView {
  private headerEl!: HTMLElement;
  private chromHostEl!: HTMLElement;
  private alignmentEl!: HTMLElement;
  private errorEl!: HTMLElement;

  private currentFile: TFile | null = null;
  private loadToken = 0;
  private samplesPerPixel = TRACE_FALLBACK_SAMPLES_PER_PIXEL;
  /** Zoom that puts this trace's base calls a readable distance apart. */
  private defaultSamplesPerPixel = TRACE_FALLBACK_SAMPLES_PER_PIXEL;
  /**
   * The user's zoom relative to the default (2 = twice as close), or null
   * before they change it. It carries over to the next trace opened in this
   * tab, a Reload trace, and a restored workspace.
   */
  private userZoom: number | null = null;
  /** The pitch (px between base calls) that `userZoom` is a ratio to: 12 for a zoom saved before the viewer opened wider. */
  private userZoomPitchPx = TRACE_VIEW_BASE_PITCH_PX;
  private viewStart = 0;

  // Zoom/trim/FASTQ state
  private trimEnabled = false;
  private trimRange: TrimRange | null = null;
  /** The quality-trim cutoff the user chose; null follows Settings. Kept when another trace opens in this tab. */
  private trimQ: number | null = null;
  /** Peak-height multiplier, kept when another trace opens in this tab. */
  private yGain = 1;
  private gainGroupEl: HTMLElement | null = null;
  private gainResetBtn: HTMLButtonElement | null = null;
  private trimQGroupEl: HTMLElement | null = null;
  private trimNoteEl: HTMLElement | null = null;
  private summaryValues = new Map<SummaryKey, HTMLElement>();
  private trimBtnRef: HTMLButtonElement | null = null;
  private zoomResetBtn: HTMLButtonElement | null = null;
  private activeDifferencePeak: number | null = null;

  // Stored for re-render on scroll/zoom
  private lastCanvas: HTMLCanvasElement | null = null;
  private lastSvg: SVGSVGElement | null = null;
  private lastParsed: ReturnType<typeof parseAb1> | null = null;
  private loadedTraceRevision: SangerSourceRevision | null = null;
  private parseAbort: AbortController | null = null;
  private scrollAbort: AbortController | null = null;

  // The worker or yielding fallback stops when the view closes/unloads or a
  // newer alignment supersedes this generation.
  private alignGeneration = 0;
  private alignAbort: AbortController | null = null;

  /** A fresh explicit path wins; a restored identity may relocate it. */
  private requestedReferencePath: string | null = null;
  private requestedReferenceIdentity: TraceReferenceIdentity | null = null;
  private referenceFromMemory = false;
  /** Reference of the alignment on screen; saved in the view state. */
  private alignedReferencePath: string | null = null;
  private alignedReferenceIdentity: TraceReferenceIdentity | null = null;
  private pickedReferencePath: string | null = null;
  private readonly rejectedPickerPaths = new Set<string>();
  private referenceRetry: {
    parsed: ReturnType<typeof parseAb1>; loadToken: number; generation: number; paths: Set<string>;
  } | null = null;
  /**
   * Whether the read-coordinate chromatogram shows. Null follows the review:
   * hidden while the read is drawn under its template, shown otherwise.
   */
  private readTraceVisible: boolean | null = null;
  /** True while the review draws the read under its template (or is about to). */
  private templateViewActive = false;
  private readTraceBtn: HTMLButtonElement | null = null;
  private zoomGroupEl: HTMLElement | null = null;
  /** The whole read's quality in one thin strip under the plot, with the window in view marked. */
  private overviewEl: HTMLElement | null = null;
  /** Reads-under-template viewer lifetime; disposed before each redraw. */
  private templateViewAbort: AbortController | null = null;
  private templateViewCleanups: (() => void)[] = [];

  // rAF throttle for Ctrl+wheel zoom — coalesces rapid wheel events into at
  // most one re-render per frame.
  private wheelZoomFrame: number | null = null;
  private pendingWheelZoomTarget: number | null = null;

  // rAF throttle for native scroll — coalesces high-frequency scroll events
  // (trackpad / smooth-scroll wheels can fire 60-120/s) into at most one
  // chromatogram re-render per frame.
  private scrollRafId: number | null = null;
  private traceHeight = TRACE_HEIGHT;
  private chromResizeObserver: ResizeObserver | null = null;
  /** A frame after each measured redraw the plot's height is measured again (see checkTraceHeight). */
  private traceHeightFrame: number | null = null;

  private get plotHeight(): number { return this.traceHeight - QUALITY_HEIGHT; }
  private labelPlan: { spp: number; parsed: object; plan: Map<number, number> } | null = null;

  /** Which calls show a letter, and where: set by the zoom and the call's index, never by scrolling. */
  private baseLabelPlan(): Map<number, number> | null {
    const parsed = this.lastParsed;
    if (!parsed) return null;
    if (this.labelPlan?.spp !== this.samplesPerPixel || this.labelPlan.parsed !== parsed) {
      const spp = this.samplesPerPixel;
      this.labelPlan = { spp, parsed, plan: planBaseLabels(parsed.baseCalls.map((call) => call.peakPosition / spp)) };
    }
    return this.labelPlan.plan;
  }

  constructor(leaf: WorkspaceLeaf) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_SANGER;
  }

  getDisplayText(): string {
    return this.currentFile?.name ?? "Sanger trace";
  }

  getIcon(): string {
    return "activity";
  }

  override getState(): Record<string, unknown> {
    const state: Record<string, unknown> = super.getState();
    if (this.userZoom !== null) {
      state.traceZoom = this.userZoom;
      state.traceZoomPitch = this.userZoomPitchPx ?? TRACE_VIEW_BASE_PITCH_PX;
    }
    if (this.referenceFromMemory) return state;
    const reference = this.alignedReferencePath ?? this.requestedReferencePath;
    if (reference) state[SANGER_TRACE_REFERENCE_STATE_KEY] = reference;
    const identity = this.alignedReferencePath ? this.alignedReferenceIdentity : this.requestedReferenceIdentity;
    if (reference && identity) state[REFERENCE_IDENTITY_STATE_KEY] = identity;
    return state;
  }

  override async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const saved = state as { traceZoom?: unknown; traceZoomPitch?: unknown } | null;
    const zoom = saved?.traceZoom;
    if (typeof zoom === "number" && Number.isFinite(zoom) && zoom > 0) {
      this.userZoom = zoom;
      // No pitch beside it: the zoom was saved when the default was 12 px between calls.
      const pitch = saved?.traceZoomPitch;
      this.userZoomPitchPx = typeof pitch === "number" && Number.isFinite(pitch) && pitch > 0 ? pitch : TRACE_DEFAULT_BASE_PITCH_PX;
    }
    const reference = (state as Record<string, unknown> | null)?.[SANGER_TRACE_REFERENCE_STATE_KEY];
    this.requestedReferencePath = typeof reference === "string" && reference.length > 0 ? reference : null;
    this.requestedReferenceIdentity = parseTraceReferenceIdentity(
      (state as Record<string, unknown> | null)?.[REFERENCE_IDENTITY_STATE_KEY],
    );
    if (this.referenceFromMemory) {
      this.alignedReferencePath = this.alignedReferenceIdentity = null;
    }
    this.referenceFromMemory = false;
    await super.setState(state, result);
  }

  private zoomedSamplesPerPixel(baseCalls: ReadonlyArray<{ peakPosition: number }>): number {
    if (this.userZoom === null) return clampTraceSamplesPerPixel(this.defaultSamplesPerPixel, TRACE_VIEW_MIN_SAMPLES_PER_PIXEL);
    const pitch = this.userZoomPitchPx ?? TRACE_VIEW_BASE_PITCH_PX;
    // A zoom saved under today's pitch is a ratio to this trace's default, as it always was: another trace that
    // clamps it does not change what is saved.
    if (pitch >= TRACE_VIEW_BASE_PITCH_PX) {
      return clampTraceSamplesPerPixel(this.defaultSamplesPerPixel / this.userZoom, TRACE_VIEW_MIN_SAMPLES_PER_PIXEL);
    }
    // An older save is a ratio to the default of its own pitch: the read opens at the zoom it was left at, and
    // the ratio is kept against today's default from here on.
    const spp = clampTraceSamplesPerPixel(
      restoreTraceSamplesPerPixel(baseCalls, this.userZoom, pitch),
      TRACE_VIEW_MIN_SAMPLES_PER_PIXEL,
    );
    const ratio = this.defaultSamplesPerPixel / spp;
    this.userZoom = Math.abs(ratio - 1) < 1e-6 ? null : ratio;
    this.userZoomPitchPx = TRACE_VIEW_BASE_PITCH_PX;
    return spp;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  override onload(): void {
    super.onload();
    this.buildShell();
    if (this.app.metadataCache.on) {
      this.registerEvent(this.app.metadataCache.on("changed", (file) => this.retryLinkedReference(file)));
      this.registerEvent(this.app.metadataCache.on("resolve", (file) => this.retryLinkedReference(file)));
    }
  }

  async onLoadFile(file: TFile): Promise<void> {
    this.abortPendingAlignment();
    this.parseAbort?.abort();
    const parseAbort = new AbortController();
    this.parseAbort = parseAbort;
    const loadToken = ++this.loadToken;
    this.currentFile = file;
    this.viewStart = 0;
    this.lastCanvas = null;
    this.lastSvg = null;
    this.lastParsed = null;
    this.loadedTraceRevision = null;
    this.trimEnabled = false;
    this.trimRange = null;
    this.trimBtnRef = null;
    this.gainGroupEl = this.gainResetBtn = this.trimQGroupEl = this.trimNoteEl = null;
    this.activeDifferencePeak = null;
    this.alignedReferencePath = null;
    this.alignedReferenceIdentity = null;

    this.clearAll();

    // Read binary — surface a loading placeholder before the I/O so the panel
    // is never blank while a large .ab1 is being slurped off disk.
    this.showLoading(`Reading ${file.name}…`);

    // Reject over-large files before allocating a heap buffer.
    // Realistic Sanger .ab1 files are < 5 MB; 32 MiB is a generous cap that
    // still prevents OOM on accidentally-loaded multi-GB corrupted files.
    if (file.stat.size > MAX_AB1_BYTES) {
      const sizeMB = (file.stat.size / (1024 * 1024)).toFixed(1);
      this.showError(
        `File is too large (${sizeMB} MB) — Sanger traces are typically < 5 MB. Refusing to load.`,
      );
      return;
    }

    let buffer: ArrayBuffer;
    const sourcePath = file.path;
    const sourceStat = { mtime: file.stat.mtime, size: file.stat.size };
    try {
      buffer = await this.app.vault.readBinary(file);
    } catch (err) {
      if (!this.isCurrentLoad(file, loadToken)) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.showError(`Failed to read "${file.name}": ${msg}`);
      return;
    }
    if (!this.isCurrentLoad(file, loadToken)) return;
    if (file.path !== sourcePath || file.stat.mtime !== sourceStat.mtime || file.stat.size !== sourceStat.size) {
      this.showError("The trace changed while loading. Reopen it to read the current file.");
      return;
    }

    // Parse ABIF — update the placeholder so SR users hear the state change
    // and sighted users see the parsing phase distinct from the read phase.
    this.showLoading("Parsing chromatogram…");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (!this.isCurrentLoad(file, loadToken)) return;
    let parsed: ReturnType<typeof parseAb1>;
    try {
      parsed = await parseAb1Async(buffer, parseAbort.signal);
    } catch (error) {
      if (parseAbort.signal.aborted) return;
      this.showError(error instanceof Error ? error.message : String(error));
      return;
    }
    if (!this.isCurrentLoad(file, loadToken)) return;
    this.loadedTraceRevision = captureSangerSourceRevision(sourcePath, buffer, sourceStat, parsed);
    this.lastParsed = parsed;

    if (!parsed.ok) {
      // Preserve per-error newlines so multi-error reports stay readable rather
      // than being joined into one line that hides the actionable hint.
      // `.molbio-codeblock-error` already has `white-space: pre-wrap`, so
      // blank-line separated errors render as distinct paragraphs.
      this.showError(`Parse error: ${parsed.errors.join("\n\n")}`);
      return;
    }

    this.defaultSamplesPerPixel = defaultTraceSamplesPerPixel(
      parsed.baseCalls, TRACE_VIEW_BASE_PITCH_PX, TRACE_VIEW_MIN_SAMPLES_PER_PIXEL);
    this.samplesPerPixel = this.zoomedSamplesPerPixel(parsed.baseCalls);

    // A trace with a reference opens on its review, so the read-coordinate
    // chromatogram starts folded instead of showing and then disappearing.
    const referencePath = parsed.baseCalls.length > 0 ? this.resolveReferencePath() : undefined;
    this.setTemplateViewActive(Boolean(referencePath));

    // Render header
    this.renderHeader(parsed);

    // Render chromatogram
    this.renderChrom(parsed);

    // Surface parser warnings in the UI — deduplicate, then render a
    // visible amber strip ABOVE the chromatogram so the user sees issues
    // that would otherwise only appear in the dev console. This must happen
    // after renderChrom(), because renderChrom() owns and clears the host.
    if (parsed.untrusted || parsed.warnings.length > 0) {
      console.warn("[SangerTraceView] parser warnings:", parsed.warnings);
      this.renderWarningStrip(parsed.untrusted ? ["Damaged trace. Calls cannot be used as verification evidence.", ...parsed.warnings] : parsed.warnings);
    }

    if (parsed.baseCalls.length > 0) void this.alignToReference(parsed, loadToken, referencePath);
  }

  async onUnloadFile(file: TFile): Promise<void> {
    this.parseAbort?.abort();
    this.loadToken += 1;
    this.abortPendingAlignment();
    this.clearAll();
    this.currentFile = null;
    this.lastParsed = null;
    this.loadedTraceRevision = null;
  }

  override async onClose(): Promise<void> {
    this.chromResizeObserver?.disconnect();
    this.chromResizeObserver = null;
    if (this.traceHeightFrame) cancelAnimationFrame(this.traceHeightFrame);
    this.traceHeightFrame = null;
    this.disposeTemplateView();
    this.abortPendingAlignment();
    this.parseAbort?.abort();
    // A tooltip shown over this leaf ("Read trace: ...") goes with it.
    clearObsidianTooltips();
    await super.onClose();
  }

  /** Abort a pending worker alignment and invalidate its generation token. */
  private abortPendingAlignment(): void {
    this.referenceRetry = null;
    this.alignGeneration += 1;
    this.alignAbort?.abort();
    this.alignAbort = null;
  }

  /** The read's numbers under the plot: fixed cells of label over value, so a value that arrives
   *  changes text only. Every value is one the view already computes. */
  private renderSummaryCard(root: HTMLElement): void {
    this.summaryValues = new Map();
    const card = root.createEl("dl", { cls: "molbio-sanger-summary", attr: { "aria-label": "Read summary" } });
    for (const [key, label] of SUMMARY_ROWS) {
      const row = card.createDiv({ cls: "molbio-sanger-summary-row" });
      row.createEl("dt", { text: label });
      this.summaryValues.set(key, row.createEl("dd", { text: "—" }));
    }
  }

  private setSummary(key: SummaryKey, text: string, low = false): void {
    const el = this.summaryValues.get(key);
    if (!el) return;
    el.setText(text || "—");
    el.classList.toggle("is-low", low);
  }

  private isCurrentLoad(file: TFile, loadToken: number): boolean {
    return this.loadToken === loadToken && this.currentFile === file;
  }

  // ── Shell construction ─────────────────────────────────────────────────────

  private buildShell(): void {
    const root = this.contentEl;
    root.empty();
    root.addClass("molbio-sanger-view");
    // A click on the pane's background focuses the view, so the difference
    // shortcuts work wherever the user last clicked in it.
    if (!root.hasAttribute("tabindex")) root.setAttribute("tabindex", "-1");
    root.addEventListener("keydown", (event) => this.forwardDifferenceShortcut(event));

    this.errorEl = root.createDiv({ cls: "molbio-sanger-error", attr: { role: "alert" } });
    this.errorEl.hide();

    this.headerEl = root.createDiv({ cls: "molbio-sanger-header" });
    this.headerEl.hide();

    this.chromHostEl = root.createDiv({ cls: "molbio-chrom-host" });
    this.chromResizeObserver?.disconnect();
    this.chromResizeObserver = new ResizeObserver(() => {
      if (!this.lastParsed || !this.lastCanvas) return;
      const height = Math.max(TRACE_MIN_HEIGHT, Math.floor(this.chromHostEl.clientHeight) - 2);
      // A width change moves the trace window's right edge: redraw for it too.
      this.traceHeight = height;
      this.updateVisibleChromatogram();
    });
    this.chromResizeObserver.observe(this.chromHostEl);
    this.buildOverview(root);

    this.renderSummaryCard(root);
    this.alignmentEl = root.createDiv({ cls: "molbio-sanger-alignment" });

    // When the view is opened without an attached
    // file (e.g. user opens the empty Sanger leaf type from the
    // command palette before importing anything), render an inviting
    // placeholder instead of a stark void. onLoadFile() calls
    // clearAll() which empties chromHostEl, so this placeholder is
    // displaced automatically once a real .ab1 lands.
    if (this.currentFile == null) {
      this.renderNoFilePlaceholder();
    }
  }

  /**
   * Pre-load placeholder rendered inside chromHostEl
   * when no .ab1 file is yet attached. Mirrors the visual rhythm of
   * showLoading/showError but uses the import-ab1 command as a primary
   * affordance so the user has a clear next step.
   */
  private renderNoFilePlaceholder(): void {
    this.chromHostEl.empty();
    const wrap = this.chromHostEl.createDiv({
      cls: "molbio-sanger-empty-state",
      attr: { role: "status", "aria-live": "polite" },
    });
    const iconHost = wrap.createDiv({
      cls: "molbio-sanger-empty-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(iconHost, "activity");
    wrap.createEl("h3", {
      cls: "molbio-sanger-empty-title",
      text: "No AB1 file selected.",
    });
    wrap.createEl("p", {
      cls: "molbio-sanger-empty-desc",
      text: "Pick a Sanger sequencing trace (.ab1 / .abi binary file) to view its chromatogram.",
    });
    const action = wrap.createEl("button", {
      cls: "molbio-sanger-empty-action",
      text: "Import a Sanger trace",
      attr: { type: "button" },
    });
    const triggerImport = (): void => {
      const anyApp = this.app as unknown as {
        commands?: { executeCommandById?: (id: string) => boolean };
      };
      const ok = anyApp.commands?.executeCommandById?.("molbio:import-ab1") ?? false;
      if (!ok) {
        notify.warn("Import command unavailable — please open the command palette.");
      }
    };
    action.addEventListener("click", (e) => {
      e.preventDefault();
      triggerImport();
    });
  }

  private clearAll(): void {
    // Abort any pending scroll handler from previous file load.
    this.scrollAbort?.abort();
    this.scrollAbort = null;
    // Cancel any pending scroll rAF — the host element it would touch is
    // about to be emptied.
    if (this.scrollRafId !== null) {
      cancelAnimationFrame(this.scrollRafId);
      this.scrollRafId = null;
    }
    if (this.traceHeightFrame) cancelAnimationFrame(this.traceHeightFrame);
    this.traceHeightFrame = null;
    this.errorEl.hide();
    this.errorEl.empty();
    // The header's band stays while a read loads (CSS reserves its height), so the trace under it
    // does not move down when the read's name and tools arrive.
    this.headerEl.style.removeProperty("display");
    this.headerEl.empty();
    this.chromHostEl.empty();
    this.dropWarningStrip();
    this.clearOverview();
    this.disposeTemplateView();
    this.alignmentEl.empty();
    this.pickedReferencePath = null;
    for (const [key] of SUMMARY_ROWS) this.setSummary(key, "");
    this.zoomResetBtn = null;
    this.readTraceBtn = null;
    this.zoomGroupEl = null;
    this.gainGroupEl = this.gainResetBtn = this.trimQGroupEl = this.trimNoteEl = null;
    this.setTemplateViewActive(false);
  }

  private showError(msg: string): void {
    // Clear the loading placeholder so it never co-exists with the error.
    this.chromHostEl.empty();
    this.headerEl.hide();
    this.dropWarningStrip();
    if (this.overviewEl) this.overviewEl.hidden = true;
    this.dropReferenceReserve();
    // Delegate to the shared error renderer so the FileView error chrome
    // matches the ```sanger block renderer (renderCodeblockError).
    this.errorEl.style.removeProperty("display");
    renderCodeblockError(this.errorEl, "sanger trace", msg);
  }

  /**
   * Loading placeholder, the same pattern as the .dna file view's
   * showLoading() — surfaces a non-blank panel while .ab1 binaries are being
   * read off disk and parsed. Lives inside chromHostEl so clearAll() and
   * renderChrom() (which both call chromHostEl.empty()) automatically clear it
   * before the chromatogram paints.
   */
  private showLoading(msg: string): void {
    this.chromHostEl.empty();
    this.chromHostEl.createDiv({
      cls: "molbio-import-placeholder molbio-sanger-trace-loading",
      text: msg,
      attr: { role: "status", "aria-live": "polite" },
    });
    if (this.alignmentEl && !this.alignmentEl.hasChildNodes()) this.renderReferenceReserve();
  }

  /** The reference line's room, held from the first frame by an invisible copy of the no-reference line
   *  (its sentence and its button), so the trace above keeps its height when the real line arrives. */
  private renderReferenceReserve(): void {
    const line = this.alignmentEl.createEl("p", {
      cls: "molbio-sanger-reference-reserve",
      attr: { "aria-hidden": "true" },
    });
    line.createSpan({ text: NO_REFERENCE_LINE });
    line.createEl("button", { cls: "molbio-sanger-align-btn", text: "Align to reference…", attr: { type: "button", tabindex: "-1", disabled: "" } });
  }

  /** Drop the reserve when no reference line will replace it (an error, or a read with no calls). */
  private dropReferenceReserve(): void {
    if (this.alignmentEl?.querySelector(":scope > .molbio-sanger-reference-reserve")) this.alignmentEl.empty();
  }

  /**
   * Render a warning strip above the chromatogram when the parser emits
   * warnings (e.g. truncated data, missing channels, OOM-capped numElems).
   * Deduplicates the message list so repeated channel-missing warnings
   * collapse into one line.
   */
  private renderWarningStrip(rawWarnings: string[]): void {
    const seen = new Set<string>();
    const unique = rawWarnings.filter((w) => {
      if (seen.has(w)) return false;
      seen.add(w);
      return true;
    });
    if (unique.length === 0) return;

    // Above the plot, outside it: the plot keeps its full height for the strip at its foot, and a zoom
    // (which redraws the plot's contents) keeps the warning.
    this.dropWarningStrip();
    const strip = this.chromHostEl.ownerDocument.createElement("div");
    strip.className = "molbio-sanger-warning";
    strip.setAttribute("role", "alert");
    strip.setAttribute("aria-live", "polite");
    this.chromHostEl.before(strip);

    const glyph = strip.createSpan({ cls: "molbio-sanger-warning-glyph", text: "⚠" });
    glyph.setAttribute("aria-hidden", "true");

    const list = strip.createEl("ul", { cls: "molbio-sanger-warning-list" });
    for (const msg of unique) {
      list.createEl("li", { text: msg });
    }
  }

  private dropWarningStrip(): void {
    this.chromHostEl?.parentElement?.querySelector(":scope > .molbio-sanger-warning")?.remove();
  }

  // ── Header bar ────────────────────────────────────────────────────────────

  private renderHeader(parsed: ReturnType<typeof parseAb1>): void {
    this.headerEl.style.removeProperty("display");
    this.headerEl.empty();
    if (parsed.baseCalls.length === 0) this.dropReferenceReserve();

    const info = this.headerEl.createDiv({ cls: "molbio-sanger-header-info" });

    // Sample name
    const sampleName = parsed.sampleName || (this.currentFile?.basename ?? "Unknown sample");
    info.createSpan({
      cls: "molbio-sanger-header-sample",
      text: sampleName,
      attr: { "aria-label": `Sample: ${sampleName}` },
    });

    // Read length
    info.createSpan({
      cls: "molbio-sanger-header-stat",
      text: ` · ${parsed.baseCalls.length} bp`,
    });

    // Mean Q-score over all calls: the read's numbers under the plot say it.
    const meanQ = this.computeMeanQ(parsed);
    const lowMeanQ = meanQ < 20;
    this.setSummary("meanq", `${meanQ.toFixed(1)}${lowMeanQ ? ", low" : ""}`, lowMeanQ);

    // ── Read-coordinate trace toggle ────────────────────────────────────────
    // Shown while the read is drawn under its template; the zoom buttons
    // belong to this chromatogram and fold away with it.
    const readTraceBtn = this.headerEl.createEl("button", {
      text: "Read trace",
      cls: "molbio-sanger-read-trace-btn",
      attr: { type: "button", "aria-pressed": "false", "aria-label": "Read trace: chromatogram in read coordinates" },
    });
    this.readTraceBtn = readTraceBtn;
    readTraceBtn.addEventListener("click", () => {
      this.readTraceVisible = !this.isReadTraceVisible();
      this.applyReadTraceVisibility();
    });

    // ── Zoom controls ────────────────────────────────────────────────────────
    const zoomGroup = this.headerEl.createDiv({ cls: "molbio-sanger-zoom-group", attr: { role: "group" } });
    this.zoomGroupEl = zoomGroup;
    const zoomName = zoomGroup.createSpan({ cls: "molbio-sanger-zoom-name", text: "Zoom" });
    zoomName.id = `molbio-sanger-zoom-${Math.random().toString(36).slice(2, 10)}`;
    zoomGroup.setAttribute("aria-labelledby", zoomName.id);

    // Minus left, plus right, as on the map's zoom bar; the zoom between them, a readout that resets it.
    const zoomOutBtn = this.createZoomStepButton(zoomGroup, "−", "zoom-out", "Zoom out: more bases, narrower peaks");
    zoomOutBtn.addEventListener("click", () => {
      this.stepZoom(-1);
    });

    const zoomResetBtn = zoomGroup.createEl("button", {
      cls: "molbio-sanger-zoom-btn molbio-sanger-zoom-value",
      attr: { type: "button" },
    });
    this.zoomResetBtn = zoomResetBtn;
    this.updateZoomResetLabel();
    zoomResetBtn.dataset.passiveHint = "Reset zoom";
    zoomResetBtn.addEventListener("click", () => {
      this.setSamplesPerPixel(this.defaultSamplesPerPixel);
      this.chromHostEl.scrollLeft = 0;
      this.updateVisibleChromatogram();
    });

    const zoomInBtn = this.createZoomStepButton(zoomGroup, "+", "zoom-in", "Zoom in: fewer bases, wider peaks");
    zoomInBtn.addEventListener("click", () => {
      this.stepZoom(1);
    });

    // ── Peak height ──────────────────────────────────────────────────────────
    // Scales the peaks in the plot (clipped at its top); the readout resets it. Named like the zoom group beside it.
    const gainGroup = this.headerEl.createDiv({ cls: "molbio-sanger-zoom-group molbio-sanger-gain-group", attr: { role: "group" } });
    this.gainGroupEl = gainGroup;
    const gainName = gainGroup.createSpan({ cls: "molbio-sanger-zoom-name", text: "Peak height" });
    gainName.id = `molbio-sanger-gain-${Math.random().toString(36).slice(2, 10)}`;
    gainGroup.setAttribute("aria-labelledby", gainName.id);
    this.createZoomStepButton(gainGroup, "−", "minus", "Lower peaks").addEventListener("click", () => this.stepYGain(-1));
    this.gainResetBtn = gainGroup.createEl("button", {
      cls: "molbio-sanger-zoom-btn molbio-sanger-zoom-value",
      attr: { type: "button" },
    });
    this.gainResetBtn.dataset.passiveHint = "Reset peak height";
    this.gainResetBtn.addEventListener("click", () => this.setYGain(1));
    this.createZoomStepButton(gainGroup, "+", "plus", "Raise peaks").addEventListener("click", () => this.stepYGain(1));
    this.updateYGainLabel();

    // ── Quality trim toggle ──────────────────────────────────────────────────
    // A switch with one name at every width; its knob and aria-pressed say on or off, so a click
    // changes no text and moves nothing. The window it keeps is the read's "Q20 span" under the plot.
    const trimBtn = this.headerEl.createEl("button", {
      cls: "molbio-sanger-trim-btn",
      attr: { type: "button", "aria-pressed": "false" },
    });
    trimBtn.createSpan({ cls: "molbio-sanger-switch", attr: { "aria-hidden": "true" } });
    trimBtn.createSpan({ cls: "molbio-sanger-trim-name", text: "Quality trim" });
    this.trimBtnRef = trimBtn;
    const q20 = trimByQuality(parsed.baseCalls.map((bc) => bc.quality), 20, 10);
    const hasQ20 = q20.end > q20.start;
    this.setSummary("q20", hasQ20 ? `bases ${q20.start + 1}–${q20.end} (${q20.end - q20.start} bp)` : "none");
    trimBtn.addEventListener("click", () => this.setTrim(!this.trimEnabled));

    // The cutoff the switch shades at (and Copy FASTQ keeps); a chip also turns the shading on.
    const cutoffs = this.headerEl.createDiv({
      cls: "molbio-sanger-zoom-group molbio-sanger-trim-q-group",
      attr: { role: "group", "aria-label": "Quality trim cutoff" },
    });
    this.trimQGroupEl = cutoffs;
    for (const q of trimCutoffChoices(this.trimCutoff)) {
      const chip = cutoffs.createEl("button", {
        cls: "molbio-sanger-zoom-btn molbio-sanger-trim-q-chip",
        text: `Q${q}`,
        attr: { type: "button", "aria-pressed": "false", "data-q": String(q) },
      });
      chip.dataset.passiveHint = `Trim below Q${q}`;
      chip.addEventListener("click", () => {
        this.trimQ = q;
        this.setTrim(true);
      });
    }
    // Alignment and verification stay at Q20 whatever the chips say; say so beside the chips.
    this.trimNoteEl = this.headerEl.createSpan({
      cls: "molbio-sanger-trim-note molbio-modal-hint",
      text: "Alignment uses Q20",
      attr: { role: "note" },
    });
    this.syncTrimLabel();

    // ── FASTQ export ─────────────────────────────────────────────────────────
    const fastqBtn = this.headerEl.createEl("button", {
      text: "Copy FASTQ",
      cls: "molbio-sanger-fastq-btn",
      attr: { type: "button" },
    });
    fastqBtn.addEventListener("click", () => {
      if (!this.lastParsed) return;
      const range = this.trimEnabled && this.trimRange
        ? this.trimRange
        : { start: 0, end: this.lastParsed.baseCalls.length };
      const bases = this.lastParsed.baseCalls.slice(range.start, range.end).map((bc) => bc.base).join("");
      if (bases.length === 0) {
        notify.warn(this.trimEnabled && this.trimRange
          ? `No read region reaches Q${this.trimCutoff}. Turn quality trim off to copy the whole read.`
          : "This read has no base calls to copy.");
        return;
      }
      const quals = this.lastParsed.baseCalls.slice(range.start, range.end).map((bc) => bc.quality);
      const name = this.lastParsed.sampleName || this.currentFile?.basename || "sanger_read";
      const fastq = this.buildFastq(name, bases, quals);
      void copyStandaloneExport(this.app, fastq, this.currentFile ? [this.currentFile.path] : [], false, ";", this.loadedTraceRevision ? [this.loadedTraceRevision] : [])
        .then(() => notify.ok(`Copied FASTQ (${bases.length} bp) to clipboard`))
        .catch(error => notify.error("Export FASTQ", error));
    });

    // Compare this trace with others in the MSA builder; a narrow pane folds it into the menu with FASTQ.
    const compareBtn = this.headerEl.createEl("button", {
      text: "Compare traces…",
      cls: "molbio-sanger-compare-btn",
      attr: { type: "button", "aria-label": "Compare traces… (MSA)" },
    });
    compareBtn.addEventListener("click", () => { void this.openMsaCompare(false); });
    // The traces beside this one: a button of its own, not only a menu entry that a wide pane hides.
    if (this.siblingTraces().length > 0) {
      const folderBtn = this.headerEl.createEl("button", {
        text: "Compare with folder…",
        cls: "molbio-sanger-compare-btn molbio-sanger-compare-folder-btn",
        attr: { type: "button", "aria-label": "Compare with folder… (other traces in this folder, MSA)" },
      });
      folderBtn.addEventListener("click", () => { void this.openMsaCompare(true); });
    }

    // ── A narrow pane folds FASTQ into a menu (CSS shows it); trim stays in view ──
    const moreBtn = this.headerEl.createEl("button", {
      cls: "molbio-sanger-zoom-btn molbio-sanger-more-btn",
      attr: { type: "button", "aria-label": "More trace actions", "aria-haspopup": "menu" },
    });
    // The app's own "more" icon: a monospace "⋯" read as a minus beside the zoom's buttons.
    setIcon(moreBtn, "more-horizontal");
    moreBtn.dataset.passiveHint = "More trace actions";
    moreBtn.addEventListener("click", () => {
      const menu = new Menu();
      menu.addItem((item) => item.setTitle("Copy FASTQ").onClick(() => fastqBtn.click()));
      menu.addItem((item) => item.setTitle("Compare with other traces (MSA)…").onClick(() => compareBtn.click()));
      if (this.siblingTraces().length > 0) {
        menu.addItem((item) => item.setTitle("Compare with traces in this folder…").onClick(() => { void this.openMsaCompare(true); }));
      }
      for (const q of trimCutoffChoices(this.trimCutoff)) {
        menu.addItem((item) => item.setTitle(`Trim below Q${q}`).setChecked(this.trimCutoff === q).onClick(() => {
          this.trimQ = q;
          this.setTrim(true);
        }));
      }
      const rect = moreBtn.getBoundingClientRect();
      menu.showAtPosition({ x: rect.left, y: rect.bottom }, moreBtn.ownerDocument);
    });

    // ── Align button ─────────────────────────────────────────────────────────
    const alignBtn = this.headerEl.createEl("button", {
      cls: "molbio-sanger-align-btn",
      text: "Align to reference…",
      attr: { type: "button" },
    });
    alignBtn.addEventListener("click", () => {
      void this.openAlignModal(parsed);
    });
    this.applyReadTraceVisibility();
  }

  // ── Reads under the template ──────────────────────────────────────────────

  private isReadTraceVisible(): boolean {
    return this.readTraceVisible ?? !this.templateViewActive;
  }

  private setTemplateViewActive(active: boolean): void {
    this.templateViewActive = active;
    this.contentEl.classList.toggle("has-template-view", active);
    this.applyReadTraceVisibility();
  }

  /**
   * n, Shift+N and p walk the differences from anywhere in the view, not only
   * from inside the read-under-template viewer, which handles them itself.
   */
  private forwardDifferenceShortcut(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key !== "n" && event.key !== "N" && event.key !== "p") return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target?.closest(".molbio-smsa-root") || isSangerShortcutBlocked(target ?? this.contentEl)) return;
    const root = this.alignmentEl?.querySelector<HTMLElement>(".molbio-sanger-template-view .molbio-smsa-root");
    if (!root) return;
    event.preventDefault();
    root.dispatchEvent(new KeyboardEvent("keydown", { key: event.key, shiftKey: event.shiftKey, bubbles: true }));
  }

  private applyReadTraceVisibility(): void {
    const visible = this.isReadTraceVisible();
    this.contentEl.classList.toggle("is-read-trace-hidden", !visible);
    if (this.zoomGroupEl) this.zoomGroupEl.hidden = !visible;
    // Peak height and quality trim mark the read-coordinate chromatogram; they fold with it.
    if (this.gainGroupEl) this.gainGroupEl.hidden = !visible;
    if (this.trimBtnRef) this.trimBtnRef.hidden = !visible;
    if (this.trimQGroupEl) this.trimQGroupEl.hidden = !visible;
    if (this.trimNoteEl) this.trimNoteEl.hidden = !visible || this.trimCutoff === 20;
    const button = this.readTraceBtn;
    if (button) {
      button.hidden = !this.templateViewActive;
      // A toggle keeps one name; aria-pressed carries its state.
      button.setAttribute("aria-pressed", String(visible));
      button.classList.toggle("is-active", visible);
    }
    if (visible && this.lastParsed && this.lastCanvas) {
      this.traceHeight = Math.max(TRACE_MIN_HEIGHT, Math.floor(this.chromHostEl.clientHeight) - 2 || TRACE_HEIGHT);
      this.updateVisibleChromatogram();
      this.checkTraceHeight();
    }
  }

  /**
   * The plot's height is read from the host while the view is being redrawn, when a panel under it can be
   * empty for a moment (the reference line is rebuilt in place) and the host is taller than it will be. If
   * the host is back to its size by the next frame the ResizeObserver does not fire, and the quality strip
   * at the plot's foot would stay cut off. So the height is measured once more before the next paint.
   */
  private checkTraceHeight(): void {
    if (this.traceHeightFrame || typeof requestAnimationFrame !== "function") return;
    this.traceHeightFrame = requestAnimationFrame(() => {
      this.traceHeightFrame = null;
      const host = this.chromHostEl;
      if (!this.lastParsed || !this.lastCanvas || !host?.isConnected || host.clientHeight <= 0) return;
      const height = Math.max(TRACE_MIN_HEIGHT, Math.floor(host.clientHeight) - 2);
      if (height === this.traceHeight) return;
      this.traceHeight = height;
      this.updateVisibleChromatogram();
    });
  }

  /** The reference this trace should open aligned to, if any. */
  private resolveReferencePath(): string | undefined {
    if (this.requestedReferencePath) return this.requestedReferencePath;
    try {
      const linked = this.findLinkedReference();
      return linked ? linked.path : this.rememberedReference()?.referencePath;
    } catch {
      return undefined;
    }
  }

  private get referenceMemory() {
    return getMolBioPlugin((this.app as App & {
      plugins?: { plugins?: Record<string, {
        getRememberedSangerReference?(tracePath: string, markUsed?: boolean): RememberedSangerReference | undefined;
        setRememberedSangerReference?(tracePath: string, choice?: RememberedSangerReference): void;
        sangerReferenceChoiceStamps?: SangerReferenceChoiceStamps;
      }> };
    })?.plugins?.plugins);
  }

  private rememberedReference(markUsed = false): RememberedSangerReference | undefined {
    const tracePath = this.currentFile?.path;
    return tracePath ? this.referenceMemory?.getRememberedSangerReference?.(tracePath, markUsed) : undefined;
  }

  /**
   * Align on open: honor a fresh explicit choice, or relocate and validate
   * a saved identity. A user alignment started meanwhile wins.
   */
  private async alignToReference(
    parsed: ReturnType<typeof parseAb1>,
    loadToken: number,
    referencePath: string | undefined,
  ): Promise<void> {
    const generation = this.alignGeneration;
    const idle = (): boolean => this.loadToken === loadToken && this.lastParsed === parsed
      && this.alignGeneration === generation;
    if (!idle()) return;
    // An explicit path remains authoritative when restored with a revision.
    // ID-bound choices can still relocate through the unique-ID lookup below.
    const explicit = Boolean(this.requestedReferencePath);
    const linked = explicit ? undefined : this.findLinkedReference();
    const remembered = !explicit && !linked ? this.rememberedReference() : undefined;
    this.referenceFromMemory = Boolean(remembered);
    const expectedIdentity = explicit ? this.requestedReferenceIdentity : linked?.identity ?? remembered?.identity;
    referencePath = explicit ? referencePath : linked?.path ?? remembered?.referencePath;
    const deferForMetadata = (): boolean => {
      const paths = new Set((this.app.vault.getMarkdownFiles?.() ?? [])
        .filter((file) => !this.app.metadataCache.getFileCache(file)).map((file) => file.path));
      this.referenceRetry = paths.size ? { parsed, loadToken, generation, paths } : null;
      if (paths.size) this.renderReferenceStatus("pending");
      return paths.size > 0;
    };
    if (remembered) this.rememberedReference(true);
    if (expectedIdentity && "id" in expectedIdentity) {
      try {
        // Use the existing complete identity index: a copied ID must refuse
        // even when one of the notes still occupies the old path. The chosen
        // source is freshly read and checked again by alignAndReview below.
        // Like a restored tab, an ID-bound remembered choice aligns afresh to the note's current sequence.
        const paths = await getVaultDuplicatePlasmidIdPaths(this.app, expectedIdentity.id);
        if (!idle()) return;
        if (paths.length > 1) {
          this.renderReferenceStatus("changed", referencePath);
          return;
        }
        if (paths.length === 1) {
          referencePath = paths[0];
          const tracePath = this.currentFile?.path;
          if (tracePath && remembered && referencePath !== remembered.referencePath && this.rememberedReference() === remembered) {
            this.referenceMemory?.setRememberedSangerReference?.(tracePath, { ...remembered, referencePath });
          }
        } else if (deferForMetadata()) return;
      } catch {
        if (!idle()) return;
        if (!deferForMetadata()) this.renderReferenceStatus("unreadable", referencePath);
        return;
      }
    }
    if (!referencePath) {
      if (!deferForMetadata()) this.renderReferenceStatus("none");
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(referencePath);
    if (!(file instanceof TFile)) {
      if (!deferForMetadata()) this.renderReferenceStatus("missing", referencePath);
      return;
    }
    const frontmatterName = this.app.metadataCache.getFileCache(file)?.frontmatter?.name;
    const name = typeof frontmatterName === "string" && frontmatterName.trim() ? frontmatterName.trim() : file.basename;
    // runAlignment reads the note itself; this entry only names it until then.
    await this.runAlignment(parsed, {
      path: file.path,
      name,
      plasmid: { name, sequence: "", length: 0, topology: "linear", features: [] },
    } as unknown as VaultPlasmid, expectedIdentity);
  }

  private retryLinkedReference(file: TFile): void {
    const retry = this.referenceRetry;
    if (!retry || !retry.paths.has(file.path)) return;
    if (retry.loadToken !== this.loadToken || retry.parsed !== this.lastParsed
      || retry.generation !== this.alignGeneration) {
      this.referenceRetry = null;
      return;
    }
    if (!this.app.metadataCache.getFileCache(file)) return;
    retry.paths.delete(file.path);
    // A reference's own metadata can finish after its companion. Retry ID
    // lookup for either event rather than waiting only for a trace-note link.
    this.referenceRetry = null;
    void this.alignToReference(retry.parsed, retry.loadToken, this.resolveReferencePath());
  }

  private renderReferenceStatus(kind: "none" | "cleared" | "pending" | "changed" | "missing" | "unreadable", path?: string, reference?: string): void {
    this.disposeTemplateView();
    // The load-time reserve sets the status slot's height.
    const keepHeight = this.statusRowHeight();
    this.alignmentEl.empty();
    this.setTemplateViewActive(false);
    const line = this.alignmentEl.createEl("p", {
      cls: "molbio-sanger-reference-status",
      attr: { role: "status" },
    });
    this.sizeStatusSlot(line, keepHeight);
    const rememberedStatus = this.referenceFromMemory && {
      changed: "The reference changed since you chose it. Choose the reference again.",
      pending: "Checking the reference…",
      none: undefined,
      cleared: undefined,
      missing: "The reference you chose is no longer in this vault.",
      unreadable: "The reference you chose has no readable sequence.",
    }[kind];
    line.createSpan({
      text: rememberedStatus || (kind === "changed"
        ? "The linked reference changed after this review was saved. Choose the reference again."
        : kind === "pending"
          ? "Checking the linked reference…"
          : kind === "cleared"
            ? "Reference cleared."
            : kind === "none"
              ? NO_REFERENCE_LINE
              : kind === "missing"
                ? `The linked reference ${path} is not in this vault.`
                : `The linked reference ${path} has no readable sequence.`),
    });
    if (reference) line.createSpan({ text: reference });
    this.addReferencePicker(line);
  }

  /** Height of the status row or load-time reserve. A whole-read preview is not a row: the next row starts from its own words. */
  private statusRowHeight(): number {
    const row = this.alignmentEl?.querySelector<HTMLElement>(
      ":scope > .molbio-sanger-reference-status, :scope > .molbio-sanger-align-pending, :scope > .molbio-sanger-read-status:not(.molbio-sanger-inspection), :scope > .molbio-sanger-reference-reserve:only-child");
    return row?.getBoundingClientRect().height ?? 0;
  }

  /** A waiting row keeps the height of the row it replaces. A result (`grow`) keeps at least that height and takes
   *  the room its words and buttons need: the trace above gives up height, and the result never scrolls in a slot. */
  private sizeStatusSlot(row: HTMLElement, height: number, grow = false): void {
    if (height <= 0) return;
    if (grow) {
      row.style.minHeight = `${height}px`;
      return;
    }
    row.style.height = `${height}px`;
    row.classList.add("molbio-sanger-slot-fixed");
  }

  private renderAlignmentStatus(message: string, reference: string, keepHeight: number, messageClass?: string): HTMLElement {
    this.alignmentEl.empty();
    this.setTemplateViewActive(false);
    const line = this.createAlignmentStatus(message, reference, keepHeight, messageClass);
    this.alignmentEl.appendChild(line);
    return line;
  }

  private createAlignmentStatus(message: string, reference: string, height: number, messageClass?: string): HTMLElement {
    const line = this.alignmentEl.ownerDocument.createElement("p");
    line.className = "molbio-sanger-reference-status molbio-sanger-read-status";
    line.setAttribute("role", "status");
    line.createSpan({ text: message, cls: messageClass });
    line.createSpan({ text: reference });
    this.addReferencePicker(line);
    this.sizeStatusSlot(line, height, true);
    return line;
  }

  /**
   * The action sits beside the sentence in every state, also while a
   * reference is checked or aligned (a newer choice supersedes a slow
   * alignment), so the row keeps one height. CSS hides the header's copy
   * meanwhile, so it shows once.
   */
  private addReferencePicker(line: HTMLElement): HTMLButtonElement | undefined {
    const parsed = this.lastParsed;
    if (!parsed) return;
    const button = line.createEl("button", { cls: "molbio-sanger-align-btn", text: "Align to reference…", attr: { type: "button" } });
    button.addEventListener("click", () => { void this.openAlignModal(parsed); });
    return button;
  }

  private disposeTemplateView(): void {
    this.templateViewAbort?.abort();
    this.templateViewAbort = null;
    for (const cleanup of this.templateViewCleanups.splice(0)) {
      try {
        cleanup();
      } catch (error) {
        console.warn("[SangerTraceView] template view cleanup failed", error);
      }
    }
  }

  /**
   * Draw the read under the annotated, translated template in template
   * coordinates with the shared Sanger viewer, from the review's alignment.
   */
  private async renderTemplateView(
    host: HTMLElement,
    args: {
      parsed: ReturnType<typeof parseAb1>;
      review: TraceVerificationReview;
      refPlasmid: VaultPlasmid;
      result: import("../plasmid/align").AlignmentResult;
    },
  ): Promise<void> {
    this.disposeTemplateView();
    const abort = new AbortController();
    this.templateViewAbort = abort;
    const cleanups: (() => void)[] = [];
    this.templateViewCleanups = cleanups;
    const readName = args.parsed.sampleName || this.currentFile?.basename || "Read";
    try {
      const doc = buildTraceReviewDocument({
        parsed: args.parsed,
        range: args.review.range,
        readName,
        tracePath: args.review.traceSource.path,
        traceSource: args.review.traceSource,
        referenceName: args.refPlasmid.name,
        referencePath: args.refPlasmid.path,
        referenceSource: args.review.referenceSource,
        reference: args.refPlasmid.plasmid,
        alignment: args.result,
        readReversed: args.review.readReversed,
      });
      await mountSangerMsaViewer("", host, this.app, {
        signal: abort.signal,
        cleanups,
        sessionKey: `trace:${args.review.traceSource.path}`,
        prebuiltDocument: { ok: true, doc, errors: [], aligned: true },
        surface: "trace-review",
      });
    } catch (error) {
      if (abort.signal.aborted) return;
      console.warn("[SangerTraceView] template view unavailable", error);
      host.empty();
      host.createEl("p", {
        cls: "molbio-sanger-template-view-error",
        text: "The read could not be drawn under the template. The review below is unaffected.",
      });
    }
  }

  /** Select a reference position in the template view and bring it into view. */
  private showTemplatePosition(detail: SangerMsaSelectPositionDetail): boolean {
    const root = this.alignmentEl.querySelector<HTMLElement>(".molbio-sanger-template-view .molbio-smsa-root");
    if (!root) return false;
    root.dispatchEvent(new CustomEvent(SANGER_MSA_SELECT_POSITION_EVENT, { detail }));
    root.scrollIntoView?.({ block: "nearest" });
    return true;
  }

  // ── setSamplesPerPixel ────────────────────────────────────────────────────

  private setSamplesPerPixel(spp: number): void {
    // Capture the current viewStart sample index BEFORE changing the ratio.
    // `viewStart` stays constant through the zoom — it's an index into the
    // sample array, not a pixel coordinate — so we only need to recompute
    // scrollLeft so the browser's scrollbar tracks the new pixel-to-sample
    // mapping. Without this, renderChrom calls `chromHostEl.empty()` which
    // wipes scrollLeft to 0 and the user's view jumps to the start of the
    // trace on every zoom click.
    const preserveSample = this.chromHostEl.scrollLeft * this.samplesPerPixel;
    this.samplesPerPixel = clampTraceSamplesPerPixel(spp, TRACE_VIEW_MIN_SAMPLES_PER_PIXEL);
    // Every caller is a user zoom (buttons, Ctrl/Cmd+wheel, reset). Keep it.
    const zoom = this.defaultSamplesPerPixel / this.samplesPerPixel;
    this.userZoom = Math.abs(zoom - 1) < 1e-6 ? null : zoom;
    this.userZoomPitchPx = TRACE_VIEW_BASE_PITCH_PX;
    this.app.workspace.requestSaveLayout?.();
    this.updateZoomResetLabel();
    if (this.lastParsed) {
      this.renderChrom(this.lastParsed);
      this.chromHostEl.scrollLeft = preserveSample / this.samplesPerPixel;
      this.updateVisibleChromatogram();
    }
  }

  private zoomStepTarget(direction: 1 | -1): number {
    return stepTraceSamplesPerPixel(this.defaultSamplesPerPixel, this.samplesPerPixel, direction);
  }

  /** A zoom button step. A step that changes nothing (at a limit) does not run: it would rewrite the saved zoom. */
  private stepZoom(direction: 1 | -1): void {
    const target = this.zoomStepTarget(direction);
    if (target !== this.samplesPerPixel) this.setSamplesPerPixel(target);
  }

  /**
   * A zoom step button: the glyph beside the group's name, a magnifier where the name is folded away
   * (CSS shows one or the other). Its text is the glyph, so it reads "−" or "+" either way.
   */
  private createZoomStepButton(group: HTMLElement, glyph: string, icon: string, label: string): HTMLButtonElement {
    const button = group.createEl("button", {
      cls: "molbio-sanger-zoom-btn",
      attr: { type: "button", "aria-label": label },
    });
    button.createSpan({ cls: "molbio-sanger-zoom-glyph", text: glyph });
    const mark = button.createSpan({ cls: "molbio-sanger-zoom-icon", attr: { "aria-hidden": "true" } });
    setIcon(mark, icon);
    button.dataset.passiveHint = label;
    return button;
  }

  private updateZoomResetLabel(): void {
    if (!this.zoomResetBtn) return;
    const label = traceZoomLabel(this.defaultSamplesPerPixel, this.samplesPerPixel);
    this.zoomResetBtn.setText(label);
    this.zoomResetBtn.setAttribute("aria-label", `${label}: Reset zoom`);
  }

  // ── Peak height, trim cutoff, compare ─────────────────────────────────────

  private stepYGain(direction: 1 | -1): void {
    const at = Y_GAINS.findIndex((gain) => gain === this.yGain);
    this.setYGain(Y_GAINS[Math.max(0, Math.min(Y_GAINS.length - 1, at + direction))]);
  }

  private setYGain(gain: number): void {
    if (gain === this.yGain) return;
    this.yGain = gain;
    this.updateYGainLabel();
    this.updateVisibleChromatogram();
  }

  private updateYGainLabel(): void {
    this.gainResetBtn?.setText(`${this.yGain}x`);
    this.gainResetBtn?.setAttribute("aria-label", `${this.yGain}x: Reset peak height`);
  }

  private get trimCutoff(): number {
    return this.trimQ ?? defaultTrimCutoff(this.app);
  }

  /** Shade (or stop shading) the read's ends at the chosen cutoff; the same range limits Copy FASTQ. */
  private setTrim(on: boolean): void {
    this.trimEnabled = on;
    this.trimRange = on && this.lastParsed
      ? trimByQuality(this.lastParsed.baseCalls.map((bc) => bc.quality), this.trimCutoff, 10)
      : null;
    this.trimBtnRef?.classList.toggle("is-active", on);
    this.trimBtnRef?.setAttribute("aria-pressed", String(on));
    this.syncTrimLabel();
    this.updateTrimOverlay();
  }

  private syncTrimLabel(): void {
    const q = this.trimCutoff;
    this.trimBtnRef?.setAttribute("aria-label", `Quality trim: shade the read's ends outside its Q${q} span`);
    this.trimQGroupEl?.querySelectorAll<HTMLButtonElement>("button").forEach((chip) => {
      const on = chip.dataset.q === String(q);
      chip.classList.toggle("is-active", on);
      chip.setAttribute("aria-pressed", String(on));
    });
    // The chips shade and trim FASTQ; alignment is judged at Q20. Only a different cutoff needs the reminder.
    if (this.trimNoteEl) this.trimNoteEl.hidden = q === 20 || this.trimQGroupEl?.hidden === true;
  }

  /** The other .ab1 / .abi traces beside this one, in file-name order (01, 02, … 10). */
  private siblingTraces(): TFile[] {
    const file = this.currentFile;
    return (file?.parent?.children ?? [])
      .filter((child): child is TFile => child instanceof TFile && child !== file && /^(ab1|abi)$/i.test(child.extension))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }

  /** Open the MSA builder with this trace (and, on request, its folder's traces) against the trace's linked reference. */
  private async openMsaCompare(withFolder: boolean): Promise<void> {
    const file = this.currentFile;
    if (!file) return;
    const paths = [file.path, ...(withFolder ? this.siblingTraces().map((sibling) => sibling.path) : [])];
    try {
      const [{ openMsaBuilderModal }, index] = await Promise.all([
        import("./msa-builder-modal"),
        import("../plasmid/vault-sequence-index"),
      ]);
      let anchor: AnchorConfig | undefined;
      const refPath = this.resolveReferencePath();
      const ref = refPath ? this.app.vault.getAbstractFileByPath(refPath) : null;
      if (ref instanceof TFile && ref.extension === "md") {
        const entry = index.parseNoteForSequences(await this.app.vault.cachedRead(ref), ref.path)
          .find((item) => item.source === "plasmid-codeblock" && item.sequence.trim());
        if (entry) {
          anchor = {
            type: "external",
            externalSeq: entry.sequence,
            externalName: entry.name,
            externalNotePath: ref.path,
            templateReference: index.templateReferenceFromIndexedSequence(entry),
          };
        }
      }
      openMsaBuilderModal(this.app, [], anchor, undefined, { initialVaultPaths: paths });
    } catch (error) {
      notify.error("Open Sanger MSA builder", error);
    }
  }

  // ── updateTrimOverlay ─────────────────────────────────────────────────────

  private updateTrimOverlay(): void {
    if (!this.lastSvg || !this.lastParsed) return;

    // Remove existing trim overlay rects
    const existing = this.lastSvg.querySelectorAll(".molbio-chrom-trim-overlay");
    existing.forEach((el) => el.remove());
    const letters = this.lastSvg.querySelectorAll<SVGTextElement>(".molbio-chrom-base-letter");
    letters.forEach((el) => el.removeAttribute("data-trimmed"));

    if (!this.trimEnabled || !this.trimRange) return;

    const baseCalls = this.lastParsed.baseCalls;

    // Helper: convert a peak position (sample index) to canvas x
    const sampleToX = (sampleIdx: number): number =>
      (sampleIdx - this.viewStart) / this.samplesPerPixel;

    // The shading covers the traces and the bars of the trimmed ends: it starts
    // under the ruler (letters, positions and axis stay clear; a trimmed call's
    // letter is muted by data-trimmed instead), split from the kept calls midway
    // between the two calls' peaks, and is drawn under the quality strip's
    // divider, guide lines and scale so its scale keeps its contrast.
    const { start, end } = this.trimRange;
    const mid = (i: number) => sampleToX((baseCalls[i - 1].peakPosition + baseCalls[i].peakPosition) / 2);
    // No kept window (start at the read's end, or end at 0: no ten calls reach the cutoff) trims every call.
    const n = baseCalls.length;
    const keptFrom = start <= 0 ? Number.NEGATIVE_INFINITY : start < n ? mid(start) : Number.POSITIVE_INFINITY;
    const keptTo = end >= n ? Number.POSITIVE_INFINITY : end > 0 ? mid(end) : Number.NEGATIVE_INFINITY;
    // A letter is judged by its call's index: its x is the peak plus the label plan's offset (a crowded letter is
    // shifted right, maybe past the midpoint), so the call is found from that x; an unmatched x falls back to it.
    const callAt = new Map<string, number>();
    for (const [i, offset] of this.baseLabelPlan() ?? []) {
      const call = baseCalls[i];
      if (call) callAt.set((sampleToX(call.peakPosition) + offset).toFixed(1), i);
    }
    letters.forEach((el) => {
      const raw = el.getAttribute("x") ?? "";
      const i = callAt.get(raw);
      const x = Number(raw);
      if (i !== undefined ? i < start || i >= end : x < keptFrom || x > keptTo) el.setAttribute("data-trimmed", "");
    });

    const svgNS = "http://www.w3.org/2000/svg";
    // The overlay ends where the trace window ends (TRACE_EDGE_PX inside the plot).
    const svgWidth = Math.min(parseFloat(this.lastSvg.getAttribute("width") ?? String(CANVAS_WIDTH)), this.traceWindowWidth());
    const svgHeight = parseFloat(this.lastSvg.getAttribute("height") ?? String(this.traceHeight));
    // Over the bars, under the strip's guide lines and scale (see updateQualityTrack).
    const anchor = this.lastSvg.querySelector(":scope > .molbio-sanger-quality-track > .molbio-sanger-quality-threshold");
    const shade = (x: number, width: number): void => {
      const rect = document.createElementNS(svgNS, "rect");
      rect.setAttribute("class", "molbio-chrom-trim-overlay");
      rect.setAttribute("x", String(x));
      rect.setAttribute("y", String(TRACE_TOP));
      rect.setAttribute("width", String(width));
      rect.setAttribute("height", String(Math.max(0, svgHeight - TRACE_TOP)));
      if (anchor?.parentNode) anchor.parentNode.insertBefore(rect, anchor);
      else this.lastSvg!.appendChild(rect);
    };

    // The shading meets the kept calls where the letters split (midway between the two peaks), so the last
    // trimmed peak is shaded whole; with no kept call the whole trace is shaded, as every letter is muted.
    // A trace with no calls keeps nothing: shade it whole.
    if (n === 0) {
      if (svgWidth > 0) shade(0, svgWidth);
      return;
    }
    // 5' trim: bases 0 .. start-1
    if (start > 0) {
      const x2 = Math.min(svgWidth, Math.max(0, keptFrom));
      if (x2 > 0) shade(0, x2);
    }
    // 3' trim: bases end .. n-1
    if (end < n) {
      const x1 = Math.max(0, Math.min(svgWidth, keptTo));
      if (x1 < svgWidth) shade(x1, svgWidth - x1);
    }
  }

  // ── buildFastq ────────────────────────────────────────────────────────────

  private buildFastq(name: string, bases: string, qualities: number[]): string {
    // Phred+33 encoding
    let qStr = "";
    for (const q of qualities) {
      qStr += String.fromCharCode(Math.max(33, Math.min(126, q + 33)));
    }
    return `@${name}\n${bases}\n+\n${qStr}\n`;
  }

  private computeMeanQ(parsed: ReturnType<typeof parseAb1>): number {
    if (parsed.baseCalls.length === 0) return 0;
    const sum = parsed.baseCalls.reduce((acc, bc) => acc + bc.quality, 0);
    return sum / parsed.baseCalls.length;
  }

  // ── Chromatogram render ───────────────────────────────────────────────────

  private renderChrom(parsed: ReturnType<typeof parseAb1>): void {
    this.scrollAbort?.abort();
    if (this.scrollRafId !== null) cancelAnimationFrame(this.scrollRafId);
    this.scrollRafId = null;
    this.chromHostEl.empty();
    this.traceHeight = Math.max(TRACE_MIN_HEIGHT, Math.floor(this.chromHostEl.clientHeight) - 2 || TRACE_HEIGHT);

    if (parsed.traceLength === 0 && parsed.channels.size === 0) {
      this.chromHostEl.createDiv({
        cls: "molbio-sanger-no-trace",
        text: "No trace data found in this file.",
      });
      return;
    }

    this.viewStart = 0;
    const layout = this.traceLayout(parsed);
    const plan = this.baseLabelPlan();
    if (plan) addPlannedEdgeLabels(layout, parsed.baseCalls, plan, this.viewStart, this.samplesPerPixel, CANVAS_WIDTH);

    const { container, canvas, baseOverlay } = renderChromatogram(this.chromHostEl, {
      layout,
      canvasWidth: CANVAS_WIDTH,
      traceHeight: this.plotHeight,
      baseLabelPlan: plan,
    });

    this.lastCanvas = canvas;
    this.lastSvg = baseOverlay;

    // The spacer defines the full biological scroll range. The painted tile
    // tracks scrollLeft so browser scrolling and viewStart never add together.
    const spacer = document.createElement("div");
    spacer.className = "molbio-sanger-scroll-spacer";
    // TRACE_EDGE_PX of room at each end of the read (the tile sits that far in).
    spacer.style.width = `${Math.max(traceScrollWidth(parsed.traceLength, this.samplesPerPixel, 0) + 2 * TRACE_EDGE_PX, this.chromHostEl.clientWidth)}px`;
    spacer.style.height = `${this.traceHeight}px`;
    container.replaceWith(spacer);
    spacer.appendChild(container);
    container.style.height = `${this.traceHeight}px`;
    baseOverlay.setAttribute("height", String(this.traceHeight));

    // Apply trim overlay if enabled
    this.updateQualityTrack();
    this.updateTrimOverlay();
    this.updateDifferenceMarker();
    this.fitTraceToWindow();
    this.renderOverview(parsed);
    this.checkTraceHeight();

    // Native scroll listener (with AbortController to prevent leaks across file loads).
    // rAF-batched: trackpad / smooth-scroll wheels can fire 60-120/s; without
    // coalescing, each event would do a full layout recompute + canvas+SVG
    // redraw + trim-overlay rebuild. We capture only the latest scrollLeft per
    // frame.
    this.scrollAbort = new AbortController();
    this.chromHostEl.addEventListener("scroll", () => {
      if (!this.lastParsed || !this.lastCanvas || !this.lastSvg) return;
      if (this.scrollRafId !== null) return;
      this.scrollRafId = requestAnimationFrame(() => {
        this.scrollRafId = null;
        if (!this.lastParsed || !this.lastCanvas || !this.lastSvg) return;
        this.updateVisibleChromatogram();
      });
    }, { signal: this.scrollAbort.signal });

    // Ctrl+wheel zoom — rate-limited to ONE zoom step per animation frame.
    // Using `this.samplesPerPixel` as the base (not `pendingWheelZoomTarget`)
    // means rapid bursts on a 120Hz trackpad don't compound into exponential
    // zooms (8 events × factor 0.5 = 256× in one frame).
    this.chromHostEl.addEventListener("wheel", (ev) => {
      if (!ev.ctrlKey && !ev.metaKey) return;  // only with Ctrl/Cmd
      ev.preventDefault();
      // One step a frame, on the same whole powers of two as the buttons (zoom out when deltaY > 0).
      this.pendingWheelZoomTarget = this.zoomStepTarget(ev.deltaY > 0 ? -1 : 1);
      if (this.wheelZoomFrame === null) {
        this.wheelZoomFrame = requestAnimationFrame(() => {
          this.wheelZoomFrame = null;
          if (this.pendingWheelZoomTarget !== null) {
            const target = this.pendingWheelZoomTarget;
            this.pendingWheelZoomTarget = null;
            if (target !== this.samplesPerPixel) this.setSamplesPerPixel(target);
          }
        });
      }
    }, { signal: this.scrollAbort.signal, passive: false });
  }

  /** The window's layout with the traces drawn under the ruler: a peak's top is TRACE_TOP px down at
   *  the least (plus the layout's own 10% headroom), so it never reaches a base letter or a position;
   *  the baseline is TRACE_FOOT px over the quality strip's divider. */
  private traceLayout(parsed: ReturnType<typeof parseAb1>): ReturnType<typeof computeChromatogramLayout> {
    const layout = computeChromatogramLayout(parsed, {
      canvasWidth: CANVAS_WIDTH,
      traceHeight: Math.max(1, this.plotHeight - TRACE_TOP - TRACE_FOOT),
      samplesPerPixel: this.samplesPerPixel,
      viewStart: this.viewStart,
      viewSamples: Math.ceil(CANVAS_WIDTH * this.samplesPerPixel),
      // The default zoom puts calls TRACE_VIEW_BASE_PITCH_PX apart; the ruler follows the zoom from there.
      tickEvery: traceTickEvery(TRACE_VIEW_BASE_PITCH_PX * this.defaultSamplesPerPixel / this.samplesPerPixel),
      yGain: this.yGain,
    });
    for (const trace of layout.traces) for (const point of trace.points) point.y += TRACE_TOP;
    return layout;
  }

  private updateVisibleChromatogram(): void {
    if (!this.lastParsed || !this.lastCanvas || !this.lastSvg) return;
    const scrollLeft = this.chromHostEl.scrollLeft;
    this.viewStart = Math.max(0, Math.floor(scrollLeft * this.samplesPerPixel));
    const container = this.lastCanvas.parentElement;
    if (container) container.style.transform = `translateX(${scrollLeft}px)`;
    const layout = this.traceLayout(this.lastParsed);
    const plan = this.baseLabelPlan();
    if (plan) addPlannedEdgeLabels(layout, this.lastParsed.baseCalls, plan, this.viewStart, this.samplesPerPixel, CANVAS_WIDTH);
    setBaseLabelPlan(this.lastSvg, plan);
    updateChromatogram(this.lastCanvas, this.lastSvg, layout, CANVAS_WIDTH, this.plotHeight);
    if (container) {
      container.style.height = `${this.traceHeight}px`;
      if (container.parentElement) container.parentElement.style.height = `${this.traceHeight}px`;
    }
    this.lastSvg.setAttribute("height", String(this.traceHeight));
    this.updateQualityTrack();
    this.updateTrimOverlay();
    this.updateDifferenceMarker();
    this.fitTraceToWindow();
    this.updateOverviewWindow();
  }

  // ── Overview: one position cue for the whole read ─────────────────────────

  /** The strip under the plot. It is in the layout from the first frame (empty while a read loads), so
   *  the plot keeps its height when the read arrives; it stands in for the plot's horizontal scrollbar. */
  private buildOverview(root: HTMLElement): void {
    const strip = root.createDiv({
      cls: "molbio-sanger-overview",
      attr: { role: "scrollbar", "aria-orientation": "horizontal", "aria-label": "Position in the read", tabindex: "-1" },
    });
    this.overviewEl = strip;
    if (this.chromHostEl) {
      this.chromHostEl.id ||= `molbio-sanger-plot-${Math.random().toString(36).slice(2, 10)}`;
      strip.setAttribute("aria-controls", this.chromHostEl.id);
    }
    // A press inside the thumb grabs it and moves nothing, however layout rounded its edges; a drag then moves the
    // plot by the pointer's travel from where it was grabbed. A press elsewhere puts the thumb's centre under the
    // pointer (through the painted thumb's travel: the thumb sits inside the track's borders, its percentages are of
    // the inner, fractional width, and it is drawn at least OVERVIEW_THUMB_MIN_PX wide, so its travel is shorter than
    // the track), and the drag goes on from there.
    // The grab belongs to the one pointer that made it (a second finger neither takes it over nor moves the plot) and
    // ends when that pointer loses its capture.
    let grab: { id: number; x: number; scroll: number } | null = null;
    const press = (event: PointerEvent): void => {
      const shown = this.overviewWindow();
      const inner = this.overviewInner();
      if (!shown || inner.width <= 0) return;
      const host = this.chromHostEl;
      const thumb = strip.querySelector<HTMLElement>(".molbio-sanger-overview-window")?.getBoundingClientRect();
      // The thumb stands 2 px in from the track's top and bottom: a press in that gap is a press beside the thumb.
      const onThumb = !!thumb && thumb.width > 0 && event.clientX >= thumb.left && event.clientX <= thumb.right
        && event.clientY >= thumb.top && event.clientY <= thumb.bottom;
      if (!onThumb) {
        const travel = overviewSeekTravel((event.clientX - inner.left) / inner.width, shown.width, OVERVIEW_THUMB_MIN_PX / inner.width);
        host.scrollLeft = travel * this.overviewReach();
      }
      grab = { id: event.pointerId, x: event.clientX, scroll: host.scrollLeft };
    };
    const drag = (event: PointerEvent): void => {
      const shown = this.overviewWindow();
      const inner = this.overviewInner();
      if (!grab || grab.id !== event.pointerId || !shown || inner.width <= 0) return;
      const room = inner.width * (1 - Math.min(1, Math.max(shown.width, OVERVIEW_THUMB_MIN_PX / inner.width)));
      if (room <= 0) return;
      const reach = this.overviewReach();
      this.chromHostEl.scrollLeft = Math.min(reach, Math.max(0, grab.scroll + (event.clientX - grab.x) / room * reach));
    };
    strip.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || !this.lastParsed || (grab && grab.id !== event.pointerId)) return;
      event.preventDefault();
      strip.setPointerCapture?.(event.pointerId);
      press(event);
    });
    strip.addEventListener("pointermove", (event) => {
      if (strip.hasPointerCapture?.(event.pointerId)) drag(event);
    });
    strip.addEventListener("lostpointercapture", (event) => {
      if (grab?.id === event.pointerId) grab = null;
    });
    strip.addEventListener("keydown", (event) => {
      const host = this.chromHostEl;
      const page = this.traceWindowWidth();
      const step = { ArrowLeft: -page / 2, ArrowRight: page / 2, PageUp: -page, PageDown: page } as Record<string, number>;
      if (event.key in step) host.scrollLeft += step[event.key];
      else if (event.key === "Home") host.scrollLeft = 0;
      else if (event.key === "End") host.scrollLeft = host.scrollWidth;
      else return;
      event.preventDefault();
    });
  }

  private clearOverview(): void {
    const strip = this.overviewEl;
    if (!strip) return;
    strip.empty();
    strip.hidden = false;
    strip.tabIndex = -1;
    strip.removeAttribute("aria-valuenow");
    strip.removeAttribute("aria-valuetext");
  }

  /** The read's quality, one line per called base at its peak, over the read's length; then the window. */
  private renderOverview(parsed: ReturnType<typeof parseAb1>): void {
    const strip = this.overviewEl;
    if (!strip) return;
    this.clearOverview();
    const length = parsed.traceLength;
    const calls = parsed.baseCalls;
    // A trace with samples but no calls still gets the window's mark and the keys (no profile lines).
    if (length <= 0) return;
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("class", "molbio-sanger-overview-profile");
    svg.setAttribute("viewBox", `0 0 ${length} 40`);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("aria-hidden", "true");
    const paths = { ok: "", low: "" };
    for (const call of calls) {
      const q = Math.min(40, Math.max(0, call.quality));
      paths[call.quality >= 20 ? "ok" : "low"] += `M${call.peakPosition} 40V${40 - Math.max(2, q)}`;
    }
    for (const [kind, d] of Object.entries(paths)) {
      if (!d) continue;
      const path = document.createElementNS(ns, "path");
      path.setAttribute("class", kind === "low" ? "molbio-sanger-overview-bars is-low" : "molbio-sanger-overview-bars");
      path.setAttribute("d", d);
      path.setAttribute("stroke-width", String(Math.max(1, length / Math.max(1, calls.length) * 0.7)));
      svg.appendChild(path);
    }
    strip.appendChild(svg);
    // Past the last call there are no base calls: that stretch is a flat band that says so, so the strip's empty end
    // reads as "no calls here" and not as data that failed to draw or a trimmed region.
    const tailStart = overviewTailStart(calls.map((call) => call.peakPosition), length);
    const tailLeft = tailStart === null ? null : `${(tailStart * 100).toFixed(2)}%`;
    if (tailLeft !== null) {
      const tail = strip.createDiv({ cls: "molbio-sanger-overview-tail" });
      tail.setAttribute("aria-hidden", "true");
      tail.style.left = tailLeft;
    }
    strip.createDiv({ cls: "molbio-sanger-overview-window" });
    if (tailLeft !== null) {
      // The words come after the window's mark, so a pan into the band never draws the mark through them; the fill stays beneath.
      const words = strip.createDiv({ cls: "molbio-sanger-overview-tail-words" });
      words.setAttribute("aria-hidden", "true");
      words.style.left = tailLeft;
      words.createSpan({ cls: "molbio-sanger-overview-tail-label", text: "No base calls" });
    }
    strip.tabIndex = 0;
    strip.setAttribute("aria-valuemin", "0");
    strip.setAttribute("aria-valuemax", "100");
    this.updateOverviewWindow();
  }

  /**
   * The track's inside as CSS paints it. The profile fills the strip's padding box, which is also the thumb's frame,
   * so its DOMRect has the fractional width the thumb's percentages are of (clientWidth is rounded); with no profile
   * to measure, the strip's own box inside its borders.
   */
  private overviewInner(): { left: number; width: number } {
    const strip = this.overviewEl;
    if (!strip) return { left: 0, width: 0 };
    const frame = strip.querySelector(".molbio-sanger-overview-profile")?.getBoundingClientRect();
    if (frame && frame.width > 0) return { left: frame.left, width: frame.width };
    const box = strip.getBoundingClientRect();
    const edge = strip.clientLeft || 0;
    return { left: box.left + edge, width: Math.max(0, box.width - 2 * edge) };
  }

  /** How far the plot can scroll: the browser's own range, or what the spacer under the trace gives it before layout. */
  private overviewReach(): number {
    const host = this.chromHostEl;
    const native = host.scrollWidth - host.clientWidth;
    if (native > 0) return native;
    const length = this.lastParsed?.traceLength ?? 0;
    return Math.max(0, traceScrollWidth(length, this.samplesPerPixel, 0) + 2 * TRACE_EDGE_PX - host.clientWidth);
  }

  /**
   * The window in view: its width as a share of the read, and the plot's scroll travel (0 at its start, 1 at its
   * end) from the unrounded scrollLeft, so the thumb and a press on it share one scale and a press on the thumb's
   * centre asks for the scroll position the plot already has.
   */
  private overviewWindow(): { travel: number; width: number } | null {
    const length = this.lastParsed?.traceLength ?? 0;
    if (length <= 0) return null;
    const width = Math.min(1, this.traceWindowWidth() * this.samplesPerPixel / length);
    const reach = this.overviewReach();
    return { travel: reach > 0 ? Math.min(1, Math.max(0, this.chromHostEl.scrollLeft / reach)) : 0, width };
  }

  private updateOverviewWindow(): void {
    const marker = this.overviewEl?.querySelector<HTMLElement>(".molbio-sanger-overview-window");
    const share = this.overviewWindow();
    if (!marker || !share || !this.lastParsed) return;
    // A window narrower than the thumb's least width is drawn that wide, and its travel is shortened by the
    // difference, so its right edge meets the track's end exactly when the plot's scroll does.
    const track = this.overviewInner().width;
    const least = track > 0 ? OVERVIEW_THUMB_MIN_PX / track : 0;
    const { left, width } = overviewThumb(share.travel, share.width, least);
    marker.style.left = `${left * 100}%`;
    marker.style.width = `${width * 100}%`;
    const calls = this.lastParsed.baseCalls;
    const from = this.viewStart;
    const to = from + this.traceWindowWidth() * this.samplesPerPixel;
    const shown = calls.filter((call) => call.peakPosition >= from && call.peakPosition <= to);
    const strip = this.overviewEl!;
    strip.setAttribute("aria-valuenow", String(Math.round(share.travel * 100) || 0));
    // The trace runs on past the last called base: there the window holds no calls.
    strip.setAttribute("aria-valuetext", shown.length > 0
      ? `Bases ${calls.indexOf(shown[0]) + 1}–${calls.indexOf(shown[shown.length - 1]) + 1} of ${calls.length}`
      : calls.length === 0 ? "The trace has no base calls" : `Past base ${calls.length} of ${calls.length}: no called bases in view`);
  }

  /** Width of the trace on screen: the plot less TRACE_EDGE_PX at each edge (the tile's width before layout). */
  private traceWindowWidth(): number {
    const width = this.chromHostEl?.clientWidth ?? 0;
    return width > 2 * TRACE_EDGE_PX ? width - 2 * TRACE_EDGE_PX : CANVAS_WIDTH;
  }

  /**
   * The trace is drawn inside the window TRACE_EDGE_PX in from both edges of
   * the plot; a letter or tick label that would reach past the window is not
   * shown, so every letter on screen is whole with 8 px of room to the edge.
   */
  private fitTraceToWindow(): void {
    if (!this.lastSvg || !this.lastCanvas) return;
    const right = this.traceWindowWidth();
    this.lastCanvas.style.clipPath = `inset(0 ${Math.max(0, CANVAS_WIDTH - right)}px 0 0)`;
    // A centred label keeps its half-width (4 px a character, 12 px monospace) inside the window.
    const outside = (x: number, half = 0): boolean => !(x >= half && x <= right - half);
    for (const el of Array.from(this.lastSvg.querySelectorAll(".molbio-chrom-base-letter, .molbio-chrom-tick-label"))) {
      el.toggleAttribute("data-outside", outside(Number(el.getAttribute("x")), 4 * (el.textContent?.length || 1)));
    }
    for (const el of Array.from(this.lastSvg.querySelectorAll(".molbio-chrom-tick"))) {
      el.toggleAttribute("data-outside", outside(Number(el.getAttribute("x1"))));
    }
  }

  private updateQualityTrack(): void {
    if (!this.lastSvg || !this.lastParsed) return;
    this.lastSvg.querySelector(".molbio-sanger-quality-track")?.remove();
    const ns = "http://www.w3.org/2000/svg";
    const make = (tag: string, cls: string, attrs: Record<string, string | number>, text?: string): SVGElement => {
      const el = document.createElementNS(ns, tag);
      el.setAttribute("class", cls);
      for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, String(value));
      if (text !== undefined) el.textContent = text;
      return el;
    };
    const group = make("g", "molbio-sanger-quality-track", {});
    const right = this.traceWindowWidth();
    const plot = this.plotHeight;
    // The ruler's axis: base letters and positions above it, the traces below.
    group.appendChild(make("line", "molbio-sanger-ruler-axis", { x1: 0, x2: right, y1: TRACE_TOP - 0.5, y2: TRACE_TOP - 0.5 }));
    // The divider between the peaks and the quality strip.
    group.appendChild(make("line", "molbio-sanger-quality-axis", { x1: -TRACE_EDGE_PX, x2: right + TRACE_EDGE_PX, y1: plot + 0.5, y2: plot + 0.5 }));
    // A bar is QUALITY_BAR_SCALE px a Q up to Q40; guide lines at Q40 (the bars' top) and Q20.
    const q40 = plot + QUALITY_NAME_LANE;
    const barBase = q40 + 40 * QUALITY_BAR_SCALE;
    const q20 = barBase - 20 * QUALITY_BAR_SCALE;
    // Bars are 0.6 of the space between called bases (3 to 8 px), so each stands apart from the next.
    const calls = this.lastParsed.baseCalls;
    const steps: number[] = [];
    for (let i = 1; i < Math.min(calls.length, 200); i++) steps.push(calls[i].peakPosition - calls[i - 1].peakPosition);
    steps.sort((a, b) => a - b);
    const spacing = steps.length > 0 ? steps[steps.length >> 1] / this.samplesPerPixel : 12;
    const barWidth = Math.max(3, Math.min(8, Math.round(spacing * 0.6)));
    for (const call of calls) {
      const x = (call.peakPosition - this.viewStart) / this.samplesPerPixel;
      if (x < 0 || x > right) continue;
      const height = Math.min(40, Math.max(0, call.quality)) * QUALITY_BAR_SCALE;
      const bar = make("rect", call.quality >= 20 ? "molbio-sanger-quality-bar" : "molbio-sanger-quality-bar is-low",
        { x: x - barWidth / 2, y: barBase - height, width: barWidth, height });
      group.appendChild(bar);
    }
    // Over the bars (and over trim shading, which goes in before them): the guide lines.
    for (const y of [q40, q20]) {
      group.appendChild(make("line", "molbio-sanger-quality-threshold",
        { x1: QUALITY_SCALE_WIDTH - 2, x2: right, y1: y + 0.5, y2: y + 0.5 }));
    }
    // The name in its lane above Q40, then the scale over the guide lines' start (their halo keeps them
    // readable over a bar).
    group.appendChild(make("text", "molbio-sanger-quality-label", { x: 0, y: plot + 14 }, "Quality"));
    for (const [q, y] of [[40, q40], [20, q20]] as const) {
      group.appendChild(make("text", "molbio-sanger-quality-label molbio-sanger-quality-scale",
        { x: QUALITY_SCALE_WIDTH - 6, y, "text-anchor": "end", "dominant-baseline": "central" }, `Q${q}`));
    }
    this.lastSvg.appendChild(group);
  }

  private updateDifferenceMarker(): void {
    if (!this.lastSvg) return;
    this.lastSvg.querySelector(".molbio-sanger-difference-marker")?.remove();
    if (this.activeDifferencePeak === null) return;
    const x = (this.activeDifferencePeak - this.viewStart) / this.samplesPerPixel;
    if (x < 0 || x > CANVAS_WIDTH) return;
    const marker = document.createElementNS("http://www.w3.org/2000/svg", "line");
    marker.setAttribute("class", "molbio-sanger-difference-marker");
    marker.setAttribute("x1", String(x));
    marker.setAttribute("x2", String(x));
    marker.setAttribute("y1", "12");
    marker.setAttribute("y2", String(this.traceHeight - 8));
    this.lastSvg.appendChild(marker);
  }

  private alignmentRange(parsed: ReturnType<typeof parseAb1>): TrimRange {
    // Alignment and verification are always judged at Q20; the trim chips only shade and copy.
    if (this.trimEnabled && this.trimRange && this.trimCutoff === 20) return this.trimRange;
    return trimByQuality(parsed.baseCalls.map((call) => call.quality), 20, 10);
  }

  // ── Alignment modal and result ────────────────────────────────────────────

  private async openAlignModal(parsed: ReturnType<typeof parseAb1>): Promise<void> {
    const loadToken = this.loadToken;
    let plasmids: VaultPlasmid[];
    try {
      plasmids = await loadVaultPlasmids(this.app);
      if (this.rejectedPickerPaths.size) {
        // A cache eviction alone can still leave the vault's cachedRead stale.
        const refreshed = await Promise.all(plasmids.map((entry) => this.rejectedPickerPaths.has(entry.path)
          ? loadFreshVaultPlasmidByPath(this.app, entry.path, entry) : Promise.resolve(entry)));
        plasmids = refreshed.filter((entry): entry is VaultPlasmid => entry !== null);
      }
    } catch {
      notify.warn("Failed to scan vault for plasmids.");
      return;
    }
    if (loadToken !== this.loadToken || parsed !== this.lastParsed) return;

    const linkedPath = this.findLinkedReferencePath(plasmids);
    const canClear = Boolean(this.alignedReferencePath || this.pickedReferencePath
      || this.requestedReferencePath || this.rememberedReference() || linkedPath);
    if (plasmids.length === 0 && !canClear) {
      notify.warn("No plasmid notes found in the vault.");
      return;
    }

    plasmids = [...plasmids].sort((left, right) =>
      Number(right.path === linkedPath) - Number(left.path === linkedPath)
      || left.name.localeCompare(right.name) || left.path.localeCompare(right.path));
    new PlasmidPickerModal(this.app, plasmids, (selected) => {
      if (loadToken !== this.loadToken || parsed !== this.lastParsed) return;
      this.referenceFromMemory = false;
      const tracePath = this.currentFile?.path;
      const memory = this.referenceMemory;
      const choiceStamp = tracePath ? memory?.sangerReferenceChoiceStamps?.begin(tracePath) : undefined;
      if (tracePath) memory?.setRememberedSangerReference?.(tracePath);
      if (selected === CLEAR_REFERENCE) {
        this.abortPendingAlignment();
        this.requestedReferencePath = this.requestedReferenceIdentity = null;
        this.alignedReferencePath = this.alignedReferenceIdentity = null;
        this.pickedReferencePath = null;
        this.renderReferenceStatus("cleared");
        const pickerButton = this.alignmentEl.querySelector<HTMLButtonElement>(".molbio-sanger-align-btn");
        queueMicrotask(() => pickerButton?.focus({ preventScroll: true }));
        this.app.workspace?.requestSaveLayout?.();
        return;
      }
      this.pickedReferencePath = selected.path;
      const expected = selected.sourceRevision ? { revision: selected.sourceRevision } : undefined;
      void this.runAlignment(parsed, selected, expected, choiceStamp);
    }, linkedPath, canClear).open();
  }

  private findLinkedReferencePath(plasmids: VaultPlasmid[] = []): string | undefined {
    return this.findLinkedReference(plasmids)?.path;
  }

  private findLinkedReference(plasmids: VaultPlasmid[] = []): { path?: string; identity?: TraceReferenceIdentity } | undefined {
    const tracePath = this.currentFile?.path;
    if (!tracePath) return undefined;
    let canUseMemory = true;
    for (const file of this.app.vault.getMarkdownFiles?.() ?? []) {
      const cache = this.app.metadataCache.getFileCache(file);
      if (!cache) canUseMemory = false;
      const frontmatter: Record<string, unknown> | undefined = cache?.frontmatter;
      const trace = frontmatter?.["molbio-verification-trace"];
      if (!frontmatter || typeof trace !== "string" || noteReferencePath(trace, this.app, file.path) !== tracePath) continue;
      canUseMemory = false;
      const verification = readMolBioFrontmatterRecord(frontmatter).verification;
      const refSource = verification?.reviewedSources?.find((source) => source.kind === "text" && source.path !== file.path);
      const identity: TraceReferenceIdentity | undefined = verification?.referenceId
        ? { id: verification.referenceId } : refSource ? { revision: refSource.revision } : undefined;
      const explicit = frontmatter.sanger_compared_to;
      if (typeof explicit === "string") return { path: noteReferencePath(explicit, this.app, file.path), identity };
      const parents = frontmatter["molbio-parent-notes"];
      if (Array.isArray(parents) && typeof parents[0] === "string") return { path: noteReferencePath(parents[0], this.app, file.path), identity };
      const referenceName = frontmatter["molbio-verification-reference"];
      if (typeof referenceName === "string") {
        const path = this.app.vault.getAbstractFileByPath(referenceName) instanceof TFile
          ? referenceName : plasmids.find((plasmid) => plasmid.name === referenceName)?.path;
        if (path) return { path, identity };
      }
    }
    // An unindexed note or an unresolved saved review blocks the memory fallback.
    return canUseMemory ? undefined : {};
  }

  private async runAlignment(
    parsed: ReturnType<typeof parseAb1>,
    refPlasmid: VaultPlasmid,
    expectedIdentity?: TraceReferenceIdentity | null,
    choiceStamp?: number,
    retryButton?: HTMLButtonElement,
  ): Promise<void> {
    const generation = this.alignGeneration;
    await this.alignAndReview(parsed, refPlasmid, expectedIdentity, choiceStamp, retryButton);
    // Nothing drawn and no newer alignment owns the pane: show the read trace.
    if (this.alignGeneration - generation <= 1 && parsed === this.lastParsed && !this.alignedReferencePath) {
      this.setTemplateViewActive(false);
    }
  }

  private async alignAndReview(
    parsed: ReturnType<typeof parseAb1>,
    refPlasmid: VaultPlasmid,
    expectedIdentity?: TraceReferenceIdentity | null,
    choiceStamp?: number,
    retryButton?: HTMLButtonElement,
  ): Promise<void> {
    const traceSource = this.loadedTraceRevision;
    if (parsed !== this.lastParsed || !this.currentFile || !traceSource) return;
    const wholeRead = Boolean(retryButton);
    let ownsFocus = retryButton != null && retryButton.ownerDocument.activeElement === retryButton;
    this.alignedReferencePath = null;
    this.alignedReferenceIdentity = null;
    this.referenceRetry = null;
    const loadToken = this.loadToken;
    const range = wholeRead ? { start: 0, end: parsed.baseCalls.length } : { ...this.alignmentRange(parsed) };
    const rawRead = parsed.baseCalls.map((call) => call.base).join("");
    const traceSeq = rawRead.slice(range.start, range.end);
    // Off-thread via the shared alignment worker (yielding fallback when the
    // worker is unavailable — same pure function, identical result). A newer
    // Align click supersedes the pending generation; view close/unload
    // aborts it (see abortPendingAlignment).
    const alignGen = ++this.alignGeneration;
    this.activeDifferencePeak = null;
    this.updateDifferenceMarker();
    this.alignAbort?.abort();
    const alignCtrl = new AbortController();
    this.alignAbort = alignCtrl;
    this.disposeTemplateView();
    const keepHeight = this.statusRowHeight();
    // Keep the result layout when a run replaces a result or supersedes a run that already uses it.
    const replacesResult = this.alignmentEl.querySelector(
      ":scope > :is(.molbio-sanger-read-status, .molbio-sanger-align-pending.is-after-result)") !== null;
    this.alignmentEl.empty();
    const pendingEl = this.alignmentEl.createEl("p", {
      cls: replacesResult ? "molbio-sanger-align-pending is-after-result" : "molbio-sanger-align-pending",
      attr: { role: "status" },
    });
    const pickedLength = refPlasmid.plasmid.length;
    const pickedLengthText = pickedLength > 0 ? `${pickedLength.toLocaleString()} bp` : "";
    const pendingMessage = pendingEl.createSpan({
      text: `Aligning trace vs ${refPlasmid.name}${pickedLengthText ? ` · ${pickedLengthText}` : ""}…`,
    });
    const pendingPicker = this.addReferencePicker(pendingEl);
    this.sizeStatusSlot(pendingEl, keepHeight);
    if (ownsFocus && pendingPicker) {
      pendingPicker.addEventListener("blur", () => { ownsFocus = false; }, { once: true });
      pendingPicker.focus({ preventScroll: true });
    }
    const isCurrent = (): boolean =>
      alignGen === this.alignGeneration && loadToken === this.loadToken && !alignCtrl.signal.aborted;
    let referenceLabel = `Reference · ${refPlasmid.name} · ${pickedLengthText || "Length unavailable"}`;
    const showSourceError = (err: unknown): void => {
      if (!isCurrent()) { pendingEl.remove(); return; }
      const changed = err instanceof SangerVerificationSourcesChangedError;
      const traceChanged = changed && err.path === traceSource.path;
      if (traceChanged) {
        const traceExists = this.app.vault.getAbstractFileByPath(traceSource.path) instanceof TFile;
        const status = this.renderAlignmentStatus(traceExists ? "The trace changed. Reload it and align again."
          : "The trace is no longer in this vault.", referenceLabel, keepHeight);
        this.offerTraceReload(traceSource, status);
      } else if (this.referenceFromMemory) {
        const missing = changed && !this.app.vault.getAbstractFileByPath(refPlasmid.path);
        this.renderReferenceStatus(missing ? "missing" : changed ? "changed" : "unreadable", refPlasmid.path, referenceLabel);
      } else {
        if (changed && refPlasmid.sourceRevision) {
          invalidatePlasmidCache(refPlasmid.path, this.app);
          this.rejectedPickerPaths.add(refPlasmid.path);
        }
        this.renderAlignmentStatus(changed ? "The reference changed. Choose the reference again."
          : "Could not read the reference. Choose it again.", referenceLabel, keepHeight);
      }
      if (!changed) notify.error("Alignment sources", err);
    };

    let referenceSource: SangerSourceRevision;
    let referenceBlock = "";
    let savedVerification: MolBioVerificationRecord | null = null;
    try {
      const referenceFile = this.app.vault.getAbstractFileByPath(refPlasmid.path);
      if (!(referenceFile instanceof TFile)) throw new SangerVerificationSourcesChangedError(refPlasmid.path);
      const sourcePath = referenceFile.path;
      const sourceStat = { mtime: referenceFile.stat.mtime, size: referenceFile.stat.size };
      const source = await this.app.vault.read(referenceFile);
      if (referenceFile.path !== sourcePath || referenceFile.stat.mtime !== sourceStat.mtime
        || referenceFile.stat.size !== sourceStat.size) throw new SangerVerificationSourcesChangedError(sourcePath);
      referenceSource = captureSangerSourceRevision(sourcePath, source, sourceStat);
      if (expectedIdentity && "revision" in expectedIdentity && referenceSource.revision !== expectedIdentity.revision) {
        if (refPlasmid.sourceRevision || wholeRead) throw new SangerVerificationSourcesChangedError(sourcePath);
        if (isCurrent()) this.renderReferenceStatus("changed", sourcePath, referenceLabel);
        return;
      }
      const block = extractFirstPlasmidBlock(source);
      const parsedReference = block == null ? null : parsePlasmidBlock(block);
      if (!parsedReference?.ok) {
        if (isCurrent()) this.renderReferenceStatus("unreadable", sourcePath, referenceLabel);
        return;
      }
      const plasmid = parsedReference.plasmid;
      referenceBlock = block!;
      const referenceMeta = readMolBioFrontmatterFromSource(source);
      savedVerification = referenceMeta.verification;
      refPlasmid = {
        ...refPlasmid, plasmid, name: plasmid.name || referenceFile.basename,
        id: referenceMeta.molbioId ?? plasmid.id,
      };
      const length = (plasmid.sequence?.length ?? plasmid.length).toLocaleString();
      referenceLabel = `Reference · ${refPlasmid.name} · ${length} bp`;
      if (expectedIdentity && "id" in expectedIdentity && refPlasmid.id !== expectedIdentity.id) {
        if (isCurrent()) this.renderReferenceStatus("changed", sourcePath, referenceLabel);
        return;
      }
    } catch (err) {
      showSourceError(err);
      return;
    }
    const review: TraceVerificationReview = {
      parsed, loadToken, alignGeneration: alignGen, range, traceSource, referenceSource,
      referenceBlock, referenceId: refPlasmid.id,
      readLength: traceSeq.length,
      referenceLength: refPlasmid.plasmid.sequence?.length ?? 0,
      searchedReadLength: traceSeq.length,
      searchedReferenceLength: refPlasmid.plasmid.sequence?.length ?? 0,
      readReversed: false,
      unalignedReadBases: 0,
      crossesOrigin: false,
      savedVerification,
    };
    if (!isCurrent() || !this.isCurrentVerificationReview(review, wholeRead)) { pendingEl.remove(); return; }
    const refSeq = refPlasmid.plasmid.sequence ?? "";
    const length = refSeq.length.toLocaleString();
    if (refSeq) pendingMessage.setText(`Aligning trace vs ${refPlasmid.name} · ${length} bp…`);
    const overLimit = (traceSeq || rawRead).length > MAX_ALIGN_LEN || refSeq.length > MAX_ALIGN_LEN;
    const missingWord = !wholeRead && refSeq.length <= MAX_ALIGN_LEN && rawRead.length <= MAX_ALIGN_LEN
      && hasSharedReadWord(rawRead, refSeq, refPlasmid.plasmid.topology === "circular") === false
      ? `No exact 12-base match found for ${refPlasmid.name}.` : "";
    let refusal: HTMLElement | undefined;
    if (refSeq && !traceSeq && !overLimit) {
      const quality = rawRead
        ? "No read region reaches Q20, so the read was not aligned. Try a higher-quality read."
        : "The trace has no base calls, so the read was not aligned.";
      refusal = this.createAlignmentStatus(missingWord ? `${missingWord} ${quality}` : quality,
        missingWord ? `Reference length · ${length} bp` : referenceLabel, keepHeight);
      if (rawRead) {
        const button = refusal.createEl("button", { text: "Align anyway", attr: { type: "button" } });
        button.addEventListener("click", () => {
          if (!isCurrent() || !this.alignmentEl.contains(button)) return;
          void this.runAlignment(parsed, refPlasmid, { revision: referenceSource.revision }, choiceStamp, button);
        });
      }
    }
    try {
      await assertSangerSourceRevisions(this.app, [traceSource, referenceSource]);
    } catch (err) {
      showSourceError(err);
      return;
    }
    if (!isCurrent() || !this.isCurrentVerificationReview(review, wholeRead)) { pendingEl.remove(); return; }
    if (!refSeq) {
      this.renderReferenceStatus("unreadable", refPlasmid.path, referenceLabel);
      return;
    }
    if (refusal) {
      this.setTemplateViewActive(false);
      pendingEl.replaceWith(refusal);
      return;
    }
    if (overLimit) {
      this.renderAlignmentStatus(PAIRWISE_LENGTH_LIMIT_MESSAGE, referenceLabel, keepHeight, "molbio-sanger-align-warn");
      return;
    }
    let result: import("../plasmid/align").AlignmentResult;
    try {
      const searched = await alignSangerTraceSlice(parsed, range.start, range.end, refSeq, refPlasmid.plasmid.topology, {
        worker: resolveSangerTraceAlignmentWorker(this.app), signal: alignCtrl.signal,
      });
      result = searched.alignment;
      review.readReversed = searched.readReversed;
      const alignedReadSpan = result.startA && result.endA ? result.endA - result.startA + 1 : 0;
      review.unalignedReadBases = Math.max(0, traceSeq.length - alignedReadSpan);
      review.crossesOrigin = refPlasmid.plasmid.topology === "circular" && (result.endB ?? 0) > refSeq.length;
    } catch (err) {
      // A superseded/closed generation owns nothing — just drop its
      // placeholder (a no-op when a newer run already cleared the panel).
      if (isAlignmentAbort(err) || !isCurrent()) { pendingEl.remove(); return; }
      this.renderAlignmentStatus("Could not align the read. Try choosing the reference again.", referenceLabel, keepHeight);
      notify.error("Alignment", err);
      return;
    }
    if (!isCurrent() || !this.isCurrentVerificationReview(review, wholeRead)) {
      pendingEl.remove();
      return;
    }
    let finalSourceFailure: { error: unknown } | undefined;
    try {
      await assertSangerSourceRevisions(this.app, [traceSource, referenceSource]);
    } catch (err) {
      finalSourceFailure = { error: err };
    }
    if (!isCurrent() || !this.isCurrentVerificationReview(review, wholeRead)) { pendingEl.remove(); return; }
    const failedSource = finalSourceFailure?.error;
    if (this.referenceFromMemory && (!finalSourceFailure || (failedSource instanceof SangerVerificationSourcesChangedError
      && failedSource.path === referenceSource.path)) && this.findLinkedReference()) {
      await this.alignToReference(parsed, loadToken, this.resolveReferencePath());
      return;
    }
    if (finalSourceFailure) {
      showSourceError(failedSource);
      return;
    }
    if (wholeRead) {
      // A whole-read retry is for inspection. Only the standard Q20 path opens a verification review.
      const focusResult = ownsFocus && pendingPicker?.ownerDocument.activeElement === pendingPicker;
      if (pairwiseComparedPositions(result) <= 0) {
        const outcome = result.alignmentLength === 0 ? "No alignment was found." : "No informative alignment was found.";
        const status = this.renderAlignmentStatus(`The whole read was searched. ${outcome}`, referenceLabel, keepHeight);
        if (focusResult) status.querySelector<HTMLButtonElement>(".molbio-sanger-align-btn")?.focus({ preventScroll: true });
        return;
      }
      const note = "This alignment used the whole read, including low-quality bases.";
      const status = this.createAlignmentStatus(review.readReversed ? `${note} The read was aligned as its reverse complement.` : note,
        referenceLabel, 0);
      pendingEl.remove();
      this.setTemplateViewActive(false);
      const preview = this.alignmentEl.createDiv({ cls: "molbio-sanger-read-status molbio-sanger-inspection" });
      this.sizeStatusSlot(preview, keepHeight, true);
      preview.appendChild(status);
      const summary = this.renderPairwiseResult(parsed, refPlasmid, result, preview);
      if (focusResult) summary.focus();
      return;
    }

    // smithWaterman receives trace/read as A and the top-strand reference as
    // B. Keep that side mapping explicit: the protein engine must project
    // against the complete plasmid, not the truncated alignment slice.
    let proteinConsequences: ProteinConsequenceReport | null = null;
    try {
      const reference = { ...refPlasmid.plasmid, sequence: refSeq };
      proteinConsequences = parsed.untrusted || !hasSupportedPlacement(result)
        ? indeterminateProteinConsequences(parsed.untrusted ? "Untrusted trace. Protein consequences cannot be determined."
          : sangerPlacementLabel(result.placement, refPlasmid.plasmid.topology === "circular" ? refSeq.length : undefined) || "Unsupported placement")
        : analyzeProteinConsequences({
        reference,
        alignment: canonicalAlignmentFromPairwise({
          ...result,
          alignedA: sangerEvidenceBases(result.alignedA, parsed.baseCalls.slice(range.start, range.end).map(c => c.quality),
            result.startA ?? 1, !parsed.synthesized && !parsed.untrusted, review.readReversed),
        }, {
          referenceSide: "B",
          referenceStart: result.startB,
        }),
        maxCds: 64,
        maxCalls: 256,
        maxEvents: 256,
        maxAlignmentColumns: 2 * MAX_ALIGN_LEN,
      });
    } catch (err) {
      // The raw alignment remains useful even if a malformed producer
      // coordinate prevents consequence projection. Never turn that failure
      // into a protein claim.
      console.warn("[SangerTraceView] protein consequence analysis unavailable", err);
    }

    this.alignmentEl.empty();
    const header = this.alignmentEl.createEl("h3", { text: `Alignment with ${refPlasmid.name} · ${length} bp` });
    header.addClass("molbio-sanger-align-header");
    if (missingWord) this.alignmentEl.createEl("p", { text: missingWord, cls: "molbio-sanger-reference-status" });
    // The read under its template comes first, the review card and its save
    // actions next, and the plain pairwise text stays one click away. The
    // viewer mounts in this same task, so nothing below it moves.
    const templateHost = this.alignmentEl.createDiv({ cls: "molbio-sanger-template-view" });
    this.renderVerificationSummary(parsed, refPlasmid, result, proteinConsequences, review);
    this.alignedReferencePath = refPlasmid.path;
    this.alignedReferenceIdentity = refPlasmid.id ? { id: refPlasmid.id } : { revision: referenceSource.revision };
    const memory = this.referenceMemory;
    if (choiceStamp !== undefined && memory?.sangerReferenceChoiceStamps?.isCurrent(traceSource.path, choiceStamp)
      && result.score > 0
      && this.app.vault.getAbstractFileByPath(traceSource.path) === this.currentFile) {
      memory.setRememberedSangerReference?.(traceSource.path, {
        referencePath: refPlasmid.path, identity: this.alignedReferenceIdentity,
      });
    }
    this.setTemplateViewActive(true);
    this.app.workspace?.requestSaveLayout?.();
    this.renderPairwiseResult(parsed, refPlasmid, result);
    await this.renderTemplateView(templateHost, { parsed, review, refPlasmid, result });
  }

  private renderPairwiseResult(
    parsed: ReturnType<typeof parseAb1>,
    refPlasmid: VaultPlasmid,
    result: import("../plasmid/align").AlignmentResult,
    preview?: HTMLElement,
  ): HTMLElement {
    const pairwise = (preview ?? this.alignmentEl).createEl("details", { cls: "molbio-sanger-pairwise" });
    pairwise.open = Boolean(preview);
    const summary = pairwise.createEl("summary", { cls: "molbio-sanger-pairwise-summary", text: "Pairwise alignment text" });
    // renderAlignment intentionally clears its target before drawing. Keep it
    // inside a dedicated child so the verification card and actions above are
    // not erased immediately after they are rendered.
    pairwise.createEl("p", {
      cls: "molbio-sanger-alignment-key",
      text: `A = trace read (${parsed.sampleName || this.currentFile?.basename || "read"}); B = reference (${refPlasmid.name}).`,
    });
    const alignmentBodyEl = pairwise.createDiv({ cls: "molbio-sanger-alignment-body" });
    const circularLength = refPlasmid.plasmid.topology === "circular" ? refPlasmid.plasmid.sequence?.length : undefined;
    renderAlignment(alignmentBodyEl, circularLength && result.endB ? {
      ...result, circularBLength: circularLength, endB: circularReferencePosition(result.endB, circularLength),
    } : result, { crossesOriginB: Boolean(circularLength && result.endB && result.endB > circularLength) });
    if (preview) summary.tabIndex = 0;
    return summary;
  }

  private renderVerificationSummary(
    parsed: ReturnType<typeof parseAb1>,
    refPlasmid: VaultPlasmid,
    result: import("../plasmid/align").AlignmentResult,
    proteinConsequences: ProteinConsequenceReport | null,
    review: TraceVerificationReview,
  ): void {
    const reviewedFeature = defaultSangerReviewedFeature(refPlasmid.plasmid.features ?? [], review.referenceLength, refPlasmid.plasmid.topology);
    const reviewedSpan = reviewedFeature && { start: reviewedFeature.start, end: reviewedFeature.end };
    const summary = summarizeVerification(result, {
      reviewedFeature,
      placement: result.placement,
      rawReadLength: parsed.baseCalls.length,
      trimmedReadLength: review.readLength,
      reviewedSpan,
      reviewedSpanLabel: reviewedFeature ? sangerReviewedSpanLabel(reviewedFeature, [reviewedFeature]) : undefined,
      quality: parsed.baseCalls.slice(review.range.start, review.range.end).map((call) => call.quality),
      measuredTrace: !parsed.synthesized && !parsed.untrusted,
      readReversed: review.readReversed,
      traceFile: review.traceSource.path,
      traceSample: parsed.sampleName || this.currentFile?.basename,
      referenceName: refPlasmid.name,
      referenceId: refPlasmid.id,
      proteinConsequence: proteinConsequences,
      readLength: review.readLength,
      referenceLength: review.referenceLength,
      referenceTopology: refPlasmid.plasmid.topology,
      readOffset: review.range.start,
      searchedReadLength: review.searchedReadLength,
      searchedReferenceLength: review.searchedReferenceLength,
      reviewedSources: [review.traceSource, review.referenceSource],
    });
    if (review.readReversed && summary.reviewedScope) {
      // Keep the saved read span in the read's own (raw) orientation.
      const scope = summary.reviewedScope;
      summary.reviewedScope = {
        ...scope,
        readStart: scope.readEnd > 0 ? scope.readLength - scope.readEnd + 1 : 0,
        readEnd: scope.readStart > 0 ? scope.readLength - scope.readStart + 1 : 0,
      };
      summary.summary = `${summary.summary ?? ""} | Read aligned as its reverse complement`;
    }

    const card = this.alignmentEl.createDiv({ cls: "molbio-sanger-verify-card" });
    const header = card.createDiv({ cls: "molbio-sanger-verify-header" });
    header.createEl("strong", { text: "Alignment review" });
    const identity = verificationIdentityPercent(summary);
    header.createSpan({
      text: ` · ${identity === null ? "Identity unavailable" : `${identity.toFixed(1)}% identity`} · ${summary.alignedLength ?? 0} bp aligned`,
    });

    if (parsed.untrusted || result.placement?.status === "ambiguous" || result.placement?.status === "unknown") {
      card.createEl("p", { cls: "molbio-sanger-placement-warning", attr: { role: "alert" },
        text: parsed.untrusted ? "Damaged trace. Verification unavailable."
          : sangerPlacementLabel(result.placement, review.crossesOrigin || refPlasmid.plasmid.topology === "circular" ? review.referenceLength : undefined) + ". Excluded from verification." });
    }
    if (summary.reviewedSpanLabel) card.createEl("p", { text: `Reviewed span: ${summary.reviewedSpanLabel}` });
    const scope = summary.reviewedScope;
    if (scope?.readStart) card.createEl("p", { cls: "molbio-sanger-raw-range",
      text: `Aligned raw read bases ${scope.readOffset + scope.readStart}–${scope.readOffset + scope.readEnd}` });
    const differences = traceAlignmentDifferences(result, parsed, review.range, {
      readReversed: review.readReversed,
      circularReferenceLength: refPlasmid.plasmid.topology === "circular" ? review.referenceLength : undefined,
    });
    const verdict = card.createEl("p", { cls: "molbio-sanger-verdict" });
    const unaligned = review.unalignedReadBases;
    // An N call (or a non-ACGT base) is not evidence of a change. Previous and
    // Next step through the differences only, so N calls are counted and listed apart.
    const nCalls = differences.filter((difference) => difference.kind === "ambiguous");
    const changes = differences.filter((difference) => difference.kind !== "ambiguous");
    const ambiguousCalls = summary.ambiguousCalls ?? 0;
    const changed = changes.length;
    if (result.alignmentLength === 0) verdict.setText("No aligned columns.");
    else if (identity === null) verdict.setText("No informative aligned calls.");
    else if (changed > 0) verdict.setText(`${changed} difference${changed === 1 ? "" : "s"}. Review the peaks before saving.`);
    else verdict.setText("No differences in aligned calls. " + (unaligned > 0
      ? `${unaligned} bases did not align.` : summary.status === "verified"
        ? reviewedSpan ? "Q20 calls cover the reviewed span." : "Q20 calls cover the reference." : "Reference verification is incomplete."));
    if (ambiguousCalls > 0) {
      card.createEl("p", {
        cls: "molbio-sanger-ambiguous-calls",
        text: `${ambiguousCalls} N call${ambiguousCalls === 1 ? "" : "s"} in the trimmed read, listed apart: Previous and Next skip N calls. Check ${ambiguousCalls === 1 ? "its peak" : "their peaks"} before saving.`,
      });
    }
    if (unaligned > 0) {
      card.createEl("p", {
        cls: `molbio-sanger-unaligned${review.crossesOrigin ? " is-origin" : ""}`,
        attr: { role: review.crossesOrigin ? "alert" : "note" },
        text: `${unaligned} bases in the trimmed read did not align to the reference and are not reviewed.`,
      });
    }
    card.createEl("p", {
      cls: "molbio-sanger-quality-scope",
      text: `Trimmed window: bases ${review.range.start + 1}–${review.range.end} of ${parsed.baseCalls.length}. ${trimmedReadQualityDescription(parsed.baseCalls.slice(review.range.start, review.range.end).map((call) => call.quality))}${review.readReversed ? " Reverse read: aligned as its reverse complement." : ""}`,
    });
    const savedText = savedVerificationText(review.savedVerification, review.traceSource.path, review);
    const savedReviewLine = card.createEl("p", { cls: "molbio-sanger-saved-review", text: savedText ?? "" });
    savedReviewLine.hidden = !savedText;
    const renderDifferenceList = (items: typeof differences, cls: string, label?: string): void => {
      if (items.length === 0) return;
      if (label) card.createEl("p", { cls: "molbio-sanger-differences-label", text: label });
      const list = card.createEl("ol", { cls });
      for (const difference of items) {
        const change = difference.kind === "substitution" || difference.kind === "ambiguous"
          ? `${difference.referenceBase}→${difference.readBase}`
          : difference.kind === "insertion" ? `+${difference.readBase}` : `−${difference.referenceBase}`;
        const item = list.createEl("li");
        const button = item.createEl("button", {
          text: `Reference ${difference.referencePosition}: ${change} · read ${difference.readPosition} · Q${difference.quality}`,
          attr: { type: "button", "aria-label": `Show ${difference.kind} at reference base ${difference.referencePosition} in trace` },
        });
        button.addEventListener("click", () => {
          this.activeDifferencePeak = difference.peakPosition;
          const shown = this.showTemplatePosition({
            pos: difference.referencePosition,
            readId: review.traceSource.path,
            alignmentCol: difference.alignmentColumn,
          });
          if (!this.isReadTraceVisible()) return;
          this.chromHostEl.scrollLeft = traceScrollLeftForPeak(
            difference.peakPosition, this.samplesPerPixel, this.chromHostEl.clientWidth,
          );
          this.updateVisibleChromatogram();
          if (!shown) this.chromHostEl.scrollIntoView({ block: "center", behavior: "smooth" });
        });
      }
    };
    // The differences list is in the order Previous and Next walk it.
    renderDifferenceList(changes, "molbio-sanger-differences");
    renderDifferenceList(nCalls, "molbio-sanger-differences is-n-calls", "N calls");

    // A clean read's verdict already says "No differences"; a row of zeros
    // would only repeat it. N calls keep their own line above.
    const counted = [summary.mismatches, summary.insertions, summary.deletions, summary.netLengthChange]
      .some((count) => (count ?? 0) !== 0);
    if (changed > 0 || counted) {
      const stats = card.createDiv({ cls: "molbio-sanger-verify-stats" });
      stats.createSpan({ text: `substitutions ${summary.mismatches ?? 0}` });
      if (ambiguousCalls > 0) stats.createSpan({ text: `N calls ${ambiguousCalls}` });
      stats.createSpan({ text: `inserted bases ${summary.insertions ?? 0}` });
      stats.createSpan({ text: `deleted bases ${summary.deletions ?? 0}` });
      stats.createSpan({
        text: `net length ${summary.netLengthChange && summary.netLengthChange > 0 ? "+" : ""}${summary.netLengthChange ?? 0} bp`,
      });
    }
    if (summary.reviewedScope) {
      card.createEl("p", {
        cls: "molbio-sanger-verify-summary",
        text: sangerVerificationScopeSummary(summary.reviewedScope, sangerCoveragePercent),
      });
    }

    if (proteinConsequences) {
      this.renderProteinConsequenceSummary(card, proteinConsequences);
    }

    const btnRow = card.createDiv({ cls: "molbio-sanger-verify-actions" });
    let saving = false;
    const save = async (record: MolBioVerificationRecord): Promise<void> => {
      if (saving) return;
      saving = true;
      const buttons = Array.from(btnRow.querySelectorAll("button"));
      const disabled = buttons.map((button) => button.disabled);
      buttons.forEach((button) => { button.disabled = true; });
      const saved = await this.persistVerification(refPlasmid, record.reviewedSources
        ? { ...record, reviewedSources: [review.traceSource, review.referenceSource] } : record, review);
      saving = false;
      buttons.forEach((button, index) => { button.disabled = disabled[index]; });
      if (saved) {
        acceptBtn.setText(record.status === "unverified" ? (summary.status === "warning" ? "Save reviewed span" : "Mark verified") : "Saved");
        // Keep the saved-review line true without moving the buttons.
        const line = card.querySelector<HTMLElement>(".molbio-sanger-saved-review");
        const text = savedVerificationText(record, review.traceSource.path);
        if (line) { line.setText(record.status === "unverified" ? "Verification cleared." : text ?? ""); line.hidden = false; }
      }
    };
    const acceptBtn = btnRow.createEl("button", {
      text: summary.status === "warning" ? "Save reviewed span" : "Mark verified",
      cls: summary.status === "warning" ? "" : "mod-cta",
    });
    acceptBtn.disabled = !!parsed.untrusted || summary.status === "unverified" || summary.reviewedScope?.confidence !== "accepted";
    if (acceptBtn.disabled) {
      acceptBtn.setAttribute("aria-description", "Verification requires an accepted alignment. You can save this result as a warning.");
    }
    acceptBtn.addEventListener("click", () => {
      if (!acceptBtn.disabled) void save(summary);
    });

    if (summary.status !== "warning") {
      const warningBtn = btnRow.createEl("button", { text: "Save warning" });
      warningBtn.addEventListener("click", () => { void save({ ...summary, status: "warning" }); });
    }

    const resetBtn = btnRow.createEl("button", { text: "Clear verification" });
    resetBtn.addEventListener("click", () => {
      void save({
        status: "unverified",
        traceFile: review.traceSource.path,
        traceSample: parsed.sampleName || this.currentFile?.basename,
        referenceName: refPlasmid.name,
        referenceId: refPlasmid.id,
        summary: "Verification cleared.",
      });
    });
  }

  /** Render CDS evidence in plain words, without implying certainty. Every row is one press away. */
  private renderProteinConsequenceSummary(
    card: HTMLElement,
    report: ProteinConsequenceReport,
  ): void {
    const section = card.createDiv({ cls: "molbio-sanger-protein-consequences" });
    if (report.totals.overlappingCds === 0 && report.warnings.length === 0) {
      section.createSpan({ text: "No annotated coding sequences overlap this alignment." });
      return;
    }
    section.createEl("strong", {
      cls: "molbio-sanger-protein-consequence-title",
      text: `Protein consequences: ${proteinConsequenceStatusLabel(report.status)}`,
    });
    section.createSpan({
      cls: "molbio-sanger-protein-consequence-count",
      text: ` · ${report.totals.overlappingCds} overlapping CDS`,
    });

    const rows = section.createDiv({ cls: "molbio-sanger-protein-consequence-rows" });
    const INITIAL_ROWS = 8;
    let more: HTMLButtonElement | null = null;
    const paintRows = (expanded: boolean): void => {
      rows.empty();
      const visibleRows = expanded ? report.cds : report.cds.slice(0, INITIAL_ROWS);
      for (const result of visibleRows) {
        const row = rows.createDiv({ cls: "molbio-sanger-protein-consequence-row" });
        const overall = result.status === "evaluated" ? proteinConsequenceOverallLabel(result.overall) : proteinConsequenceStatusLabel(result.status);
        row.createEl("strong", { text: `${result.featureName}: ${overall}` });
        row.createSpan({
          text: ` · strand ${result.strand === 1 ? "+" : "-"} · frame ${result.frameLabel}`,
        });

        const evidence = [
          ...result.calls.map((call) => {
            const codon = call.referenceCodon && call.observedCodon
              ? ` (${call.referenceCodon}→${call.observedCodon})`
              : "";
            return `${proteinConsequenceOverallLabel(call.kind)} at codon ${call.aaIndex}${codon}`;
          }),
          ...result.events.map((event) => `${proteinConsequenceOverallLabel(event.kind)}: ${event.type} of ${event.length} bp`),
        ].slice(0, 8);
        if (evidence.length > 0) {
          row.createSpan({ text: ` · ${evidence.join(", ")}` });
        }
        const reason = result.warnings[0];
        if (reason) {
          row.createEl("small", { text: ` — ${reason}` });
        }
      }
      if (more) {
        more.setText(expanded ? `Show the first ${INITIAL_ROWS} only` : `Show all ${report.cds.length} coding sequences`);
        more.setAttribute("aria-expanded", String(expanded));
      }
    };
    if (report.cds.length > INITIAL_ROWS) {
      let expanded = false;
      more = section.createEl("button", {
        cls: "molbio-sanger-protein-consequence-more",
        attr: { type: "button", "aria-expanded": "false" },
      });
      more.addEventListener("click", () => { expanded = !expanded; paintRows(expanded); });
    }
    paintRows(false);
    if (report.warnings.length > 0) {
      section.createEl("small", {
        cls: "molbio-sanger-protein-consequence-warning",
        text: `Review: ${report.warnings.slice(0, 2).join("; ")}`,
      });
    }
  }

  private async persistVerification(
    refPlasmid: VaultPlasmid,
    record: MolBioVerificationRecord,
    review: TraceVerificationReview,
  ): Promise<boolean> {
    const file = this.app.vault.getAbstractFileByPath(refPlasmid.path);
    if (!(file instanceof TFile)) {
      notify.warn(`Unable to resolve ${refPlasmid.path} for verification write.`);
      return false;
    }
    try {
      const assertCurrent = (): void => {
        if (!this.isCurrentVerificationReview(review)) {
          throw new SangerVerificationSourcesChangedError("The displayed alignment");
        }
        if (this.app.vault.getAbstractFileByPath(refPlasmid.path) !== file) {
          throw new SangerVerificationSourcesChangedError(refPlasmid.path);
        }
        assertSangerSourceRevisionStats(this.app, [review.traceSource, review.referenceSource]);
      };
      assertCurrent();
      await assertSangerSourceRevisions(this.app, [review.traceSource, review.referenceSource]);
      assertCurrent();
      // The review records which bases and topology it was made against: saving it rewrites this note, so only that can later say whether they changed.
      const referenceFingerprint = record.status === "unverified" || !record.verifiedAt
        ? undefined : directReviewReferenceFingerprint(review.referenceBlock, record.reviewedFeature);
      await writeVerificationRecord(
        this.app,
        file,
        referenceFingerprint ? { ...record, referenceFingerprint } : record,
        {
          expectedMtime: review.referenceSource.mtime,
          expectedRevision: review.referenceSource.revision,
          assertCurrent,
        },
      );
      // The writer may just have assigned this note its first stable ID.
      // Bind state before layout persistence so our own metadata write does
      // not invalidate the pre-save source-revision identity on reopen.
      const savedStat = { ...file.stat };
      const savedSource = await this.app.vault.read(file);
      if (file.stat.mtime !== savedStat.mtime || file.stat.size !== savedStat.size
        || extractFirstPlasmidBlock(savedSource) !== review.referenceBlock) {
        throw new SangerVerificationSourcesChangedError(file.path);
      }
      review.referenceSource = captureSangerSourceRevision(file.path, savedSource, savedStat);
      const savedId = readMolBioFrontmatterFromSource(savedSource).molbioId;
      if (savedId && this.isCurrentVerificationReview(review)) {
        this.referenceFromMemory = false;
        this.alignedReferencePath = file.path;
        this.alignedReferenceIdentity = { id: savedId };
        this.requestedReferencePath = file.path;
        this.requestedReferenceIdentity = { id: savedId };
        this.app.workspace?.requestSaveLayout?.();
      }
    } catch (err) {
      if (err instanceof SafeProcessConflictError || err instanceof SangerVerificationSourcesChangedError) {
        notify.warn(err instanceof SangerVerificationSourcesChangedError
          ? err.message
          : `${refPlasmid.name} changed. Reload the source files and align again before saving verification.`);
        this.offerTraceReload(review.traceSource);
      } else notify.error("Save verification", err);
      return false;
    }
    await logActivity(
      this.app,
      file,
      "verify",
      `${record.status} from ${record.traceSample ?? record.traceFile ?? "Sanger trace"}${record.summary ? ` · ${record.summary}` : ""}`,
      "user",
    );
    notify.ok(verificationSavedNotice(refPlasmid.name, record));
    return true;
  }

  /** Reload actual AB1 bytes after a stale review; Align alone uses loaded calls. */
  private offerTraceReload(traceSource: SangerSourceRevision, status?: HTMLElement): void {
    if (this.currentFile?.path !== traceSource.path
      || !(this.app.vault.getAbstractFileByPath(traceSource.path) instanceof TFile)) return;
    const actions = status ?? this.alignmentEl.querySelector<HTMLElement>(".molbio-sanger-verify-actions")
      ?? this.alignmentEl.createDiv({ cls: "molbio-sanger-verify-actions" });
    if (actions.querySelector(".molbio-sanger-reload-trace")) return;
    const button = actions.createEl("button", { text: "Reload trace", cls: "molbio-sanger-reload-trace" });
    button.addEventListener("click", () => {
      const file = this.app.vault.getAbstractFileByPath(traceSource.path);
      if (file instanceof TFile && this.currentFile?.path === traceSource.path) {
        button.disabled = true;
        void this.onLoadFile(file);
      }
    });
  }

  private isCurrentVerificationReview(review: TraceVerificationReview, wholeRead = false): boolean {
    const range = this.alignmentRange(review.parsed);
    return this.loadToken === review.loadToken && this.alignGeneration === review.alignGeneration
      && this.lastParsed === review.parsed && this.currentFile?.path === review.traceSource.path
      && (wholeRead ? range.start === range.end
        : range.start === review.range.start && range.end === review.range.end);
  }
}
