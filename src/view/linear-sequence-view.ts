/**
 * linear-sequence-view.ts — code block processor for the `sequence` block.
 *
 * This is the entry point that main.ts will call when it encounters:
 *
 *   ```sequence
 *   plasmid: pUC19
 *   range: 396..454
 *   ...
 *   ```
 *
 * Responsibilities:
 *   1. Parse the YAML body.
 *   2. Resolve the referenced plasmid note in the vault.
 *   3. Find the ```plasmid block inside that note and parse it.
 *   4. Build a LinearLayoutOptions from the YAML fields.
 *   5. Compute the layout and render into the code block's container.
 *
 * Export: `renderSequenceBlock` (named).
 */

import { viewAction } from "./view-action";
import { featureDisplayKey, resolveDisplayedFeatureIndex } from "../plasmid/feature-display-identity";
import { colorVarForFeature } from "../plasmid/colors";
import { App, MarkdownPostProcessorContext, MarkdownRenderChild, Menu, parseYaml, setIcon, TFile, type Events } from "obsidian";
import { MOLBIO_PALETTE_CHANGE_EVENT } from "../molbio-theme";
import { embedOf } from "./plasmid-embed-figure";
import { openCreatedPlasmidNote } from "./molbio-note-navigation";
import { vaultLocalStorageKey } from "../util/vault-namespace";
import { cleanPastedDna } from "../plasmid/pasted-dna";
import { findCompatibleDnaHits, type CompatibleDnaHit } from "../plasmid/iupac-match";
import { parsePlasmidBlock } from "../plasmid/parse";
import { translationModeOptions } from "../plasmid/translation-labels";
import { computeLinearLayout, resolveLinearRange, type LinearLayout, type LinearLayoutOptions, type LayoutBookmark } from "../plasmid/linear-layout";
import { scanPrimerBindings, type PrimerBindingSite } from "../plasmid/primer-binding-scan";
import { isWholeRecordSourceFeature } from "../plasmid/display-features";
import { precomputeLinearLayoutOptions } from "../plasmid/layout-precompute";
import {
  absoluteSelectionToRangeOffsets,
  computePopoverClipState,
  rangeOffsetToAbsolutePosition,
  renderLinearSequence,
  shouldUseCanvasRendererForLength,
  type SearchRange,
  type RenderLinearOptions,
  type LinearActionPanelState,
  type ChipPartialRefreshCallbacks,
  clampWrap,
} from "../plasmid/linear-render";
import { buildLegendEntries } from "../plasmid/linear-legend";
import {
  featureSequence,
  plainTranslationRules,
  reverseComplement,
  translate,
  translatedResidueCount,
  translateFeatureForAction,
  translationStopSummary,
  translationStopShort,
} from "../plasmid/bio";
import { prefersReducedMotion, rafDebounce } from "./ui-utils";
import { formatFeatureSourceLabel, type Feature, type Plasmid } from "../plasmid/types";
import { parsePrimerLibrary, type PrimerLibraryDoc } from "../plasmid/primer-library";
import { findPrimerLibraryFile } from "../primer-library-file";
import { BioResultModal } from "./bio-result-modal";
import { ProteinNoteOptionsModal } from "./protein-note-modal";
import { logActivity, processNoteTextWithActivity } from "./activity-log";
import { UnsavedEditorEditsError } from "./workbench-sequence-edit-guard";
import {
  extractPlasmidBlockBody,
  replacePlasmidBlockBody,
  serializePlasmidBody,
} from "../plasmid/feature-yaml";
import { duplicateFeatureLineForMutation, removeFeatureLineForMutation, replaceFeatureLineForMutation } from "../plasmid/feature-mutation";
import { renderCodeblockError } from "../plasmid/render";
import { djb2Hash, makePrimerCacheKey, makePrimerLibraryParseCacheKey } from "../plasmid/primer-cache-utils";
import {
  FeatureUndoStack,
  type UndoEntry,
  describeTypedSequence,
  UndoSourceDriftError,
  assertUndoEntryCurrent,
  inverseUndoEntry,
  queueUndoReplay,
  queueUndoableEdit,
  restoreUndoSequenceAnchors,
} from "../undo-stack";
import { createMolBioId } from "../plasmid/identity";
import type { SequenceEditRequest } from "../plasmid/sequence-edit";
import {
  sequenceEditAnchorsFingerprint,
  updateOutputLengthLineInSource,
} from "../plasmid/sequence-edit-source";
import { buildProteinNote, buildReverseComplementRangeNote } from "../plasmid/derived-notes";
import { plasmidAliasFrontmatter } from "./plasmid-note-aliases";
import {
  dispatchSelectionHandoff,
  MOLBIO_SELECTION_HANDOFF_EVENT,
  matchFeatureByIdentity,
  type SelectionHandoff,
} from "./workbench-actions";
import { ensureGeneratedOutputFolder, generatedOutputFolder, generatedOutputName, outputIdentityName } from "../vault-names";
import { getMolBioPlugin } from "../plugin-id";
import { safeProcessFrontMatter, SafeProcessConflictError } from "../util/frontmatter-safe";
import { parseSourceFrontmatter } from "../util/source-frontmatter";
import { notify } from "../util/notify";
import { coerceStringField } from "./yaml-coerce";
import { computeVaultRevision, type VaultRevision } from "../vault-revision";
import { commitSequenceEditWithRevision, plasmidBlockSequenceChanged, replayCaret } from "./sequence-edit-commit";
import { followPinsThroughEdits, replayEntryPins } from "./translation-pin-sync";
import { loadVaultPlasmids } from "../vault-utils";
import { featureSearchText } from "../plasmid/feature-search-text";
import { ALL_ENZYMES, restrictionRecognitionSpan } from "../plasmid/restrict";
import { getCachedRestrictionSites } from "../plasmid/restriction-site-cache";
import { installLinearControlsStackBoundary } from "./workbench-linear-controls-boundary";

/** Module-level undo/redo stack for edits made from the linear sequence view. */
export const linearUndoStack = new FeatureUndoStack();
const PLASMID_VIEW_TYPE = "molbio-plasmid-view";
const ANNOTATION_PANEL_MIN_WIDTH = 180;
const ANNOTATION_PANEL_MAX_WIDTH = 480;
const ANNOTATION_PANEL_DEFAULT_WIDTH = 280;
let sequenceJumpDatalistIdSeq = 0;
let sequenceControlLabelIdSeq = 0;

export interface AnnotationPanelHandle {
  el: HTMLElement;
  update: (features: Feature[], onClose?: () => void) => void;
  setVisible: (visible: boolean) => void;
  destroy: () => void;
}

function nextSequenceControlLabelId(name: string): string {
  return `molbio-seq-control-${name}-${++sequenceControlLabelIdSeq}`;
}

function createHiddenSequenceControlLabel(parent: HTMLElement, name: string, text: string): HTMLSpanElement {
  const label = document.createElement("span");
  label.id = nextSequenceControlLabelId(name);
  label.className = "molbio-sr-only";
  label.textContent = text;
  parent.appendChild(label);
  return label;
}

function setPassiveSequenceControlDescription(el: HTMLElement, text: string): void {
  el.setAttribute("aria-description", text);
  el.dataset.fullText = text;
}

function clampAnnotationPanelWidth(width: number): number {
  const rounded = Math.round(width);
  if (!Number.isFinite(rounded)) return ANNOTATION_PANEL_DEFAULT_WIDTH;
  return Math.min(ANNOTATION_PANEL_MAX_WIDTH, Math.max(ANNOTATION_PANEL_MIN_WIDTH, rounded));
}

export function annotationPanelWidthFromSettings(app: App): number {
  const plugin = getMolBioPlugin((app as any).plugins?.plugins) as
    | { settings?: { annotationPanelWidth?: number } }
    | undefined;
  const savedWidth = plugin?.settings?.annotationPanelWidth;
  return clampAnnotationPanelWidth(
    typeof savedWidth === "number" ? savedWidth : ANNOTATION_PANEL_DEFAULT_WIDTH,
  );
}

// ── Primer scan LRU cache (max 3 entries) ────────────────────────────────────
type PrimerScanCacheEntry = { key: string; bindings: PrimerBindingSite[] };
const primerScanCache: PrimerScanCacheEntry[] = [];
const PRIMER_SCAN_CACHE_MAX = 3;

type PrimerLibraryParseCacheEntry = { key: string; doc: PrimerLibraryDoc };
const primerLibraryParseCache: PrimerLibraryParseCacheEntry[] = [];
const PRIMER_LIBRARY_PARSE_CACHE_MAX = 3;

function getCachedPrimerScan(key: string): PrimerBindingSite[] | null {
  const idx = primerScanCache.findIndex(e => e.key === key);
  if (idx < 0) return null;
  // Move-to-front for LRU
  const [hit] = primerScanCache.splice(idx, 1);
  primerScanCache.unshift(hit);
  return hit.bindings;
}

function setCachedPrimerScan(key: string, bindings: PrimerBindingSite[]): void {
  const existing = primerScanCache.findIndex(e => e.key === key);
  if (existing >= 0) primerScanCache.splice(existing, 1);
  primerScanCache.unshift({ key, bindings });
  while (primerScanCache.length > PRIMER_SCAN_CACHE_MAX) primerScanCache.pop();
}

function getCachedPrimerLibraryParse(key: string): PrimerLibraryDoc | null {
  const idx = primerLibraryParseCache.findIndex(e => e.key === key);
  if (idx < 0) return null;
  const [hit] = primerLibraryParseCache.splice(idx, 1);
  primerLibraryParseCache.unshift(hit);
  return hit.doc;
}

function setCachedPrimerLibraryParse(key: string, doc: PrimerLibraryDoc): void {
  const existing = primerLibraryParseCache.findIndex(e => e.key === key);
  if (existing >= 0) primerLibraryParseCache.splice(existing, 1);
  primerLibraryParseCache.unshift({ key, doc });
  while (primerLibraryParseCache.length > PRIMER_LIBRARY_PARSE_CACHE_MAX) primerLibraryParseCache.pop();
}

// ────────────────────────────────────────────────────────────────────────────
// Visibility-based wrapper-mount dedup
// ────────────────────────────────────────────────────────────────────────────
//
// Why this exists:
//   Obsidian's `MarkdownPostProcessor` re-invokes our `sequence` block
//   renderer multiple times per codeblock during live-preview ↔ reading-mode
//   transitions, scroll-driven re-rendering, vault reflow, and other events.
//   Without dedup the document accumulates several `.molbio-seq-wrapper`
//   instances per codeblock — chip-handler closures stay bound to the wrapper
//   that was current at attach time, so handlers from stale wrappers fire
//   into detached DOM while the live wrapper (the one the user sees) is
//   driven by the most recent handlers. Result: chips toggle correctly on
//   the wrong DOM.
//
// Why a synchronous per-host detach is not enough:
//   Detaching the previously marked wrapper from `el` at the start of each
//   mount assumes the latest mount in the same `el` is the live one. That
//   assumption is false in at least one Obsidian path (likely a
//   measurement/cache invocation that runs after the visible mount, or
//   invocations on different `el`s where one ends up offscreen). The marker is
//   fine for OWNERSHIP; it's wrong for LIVENESS.
//
// Strategy:
//   1. Mark every mount with `data-molbio-mounted="true"` (ownership).
//   2. Tag every mount with `data-molbio-section-key="<path>::<line-range>"`
//      derived from `ctx.sourcePath` + `ctx.getSectionInfo(el)`. This groups
//      wrappers that represent THE SAME codeblock across multiple invocations.
//      Reading and Live Preview retain separate presentation roots in a leaf;
//      neither is a stale duplicate of the other when hidden by a mode switch.
//   3. After mounting, schedule `runVisibilityDedup()` via
//      `requestAnimationFrame` — at the next frame, layout is settled and
//      we can ask the DOM which wrapper is actually visible.
//   4. `runVisibilityDedup()` groups all owned wrappers by section key.
//      For groups with size > 1, KEEP the wrapper that passes
//      `el.checkVisibility()` (fallback: `getBoundingClientRect().width > 0`)
//      and detach the rest (along with their paired controls-stack). If
//      multiple are visible (unexpected — possible during a fast transition),
//      keep the LAST in document order. If NONE are visible (layout not
//      settled, all in detached subtrees), noop — a subsequent mount will
//      re-trigger dedup with fresh layout state.
//
// Goal: no duplicates in the LIVE container. Stale wrappers in stale
// containers are tolerable because they are 0×0 and the user can't interact
// with them; what matters is that the LIVE container has exactly one wrapper,
// and that's the one chip handlers attached most-recently to.

/** Marker attribute applied to the controls-stack + flex wrapper that
 *  `_renderSequenceBlock` mounts. Used for OWNERSHIP lookup only — not for
 *  liveness decisions. */
const SEQ_MOUNTED_ATTR = "data-molbio-mounted";

/** Grouping attribute that ties multiple mounts of the same codeblock
 *  together (across multiple host `el`s if Obsidian renders the same
 *  section in multiple containers). Value:
 *  `"<sourcePath>::lines:<start>-<end>"` when section info is available,
 *  `"<sourcePath>::ord:<index>"` (monotonic per-file fallback) otherwise. */
const SEQ_SECTION_KEY_ATTR = "data-molbio-section-key";

/** Property stored on the wrapper holding a back-reference to its paired
 *  controls-stack — so dedup can detach the pair atomically. */
const SEQ_PAIRED_CONTROLS_PROP = "__molbioControlsStack";

/** Idempotent disposer stored on each mounted wrapper. */
const SEQ_MOUNT_DISPOSE_PROP = "__molbioDisposeMount";

/**
 * Small lifecycle primitive for a sequence-codeblock mount.
 *
 * Cleanup callbacks added after disposal run immediately. That matters during
 * async setup: visibility dedup or MarkdownRenderChild unload can dispose a
 * mount while its worker layout is still pending, and any listener created by
 * the continuation must not escape.
 */
export interface SequenceMountLifecycle {
  readonly disposed: boolean;
  add: (cleanup: () => void) => void;
  dispose: () => void;
}

export function createSequenceMountLifecycle(): SequenceMountLifecycle {
  let disposed = false;
  const cleanups = new Set<() => void>();
  return {
    get disposed() {
      return disposed;
    },
    add(cleanup) {
      if (disposed) {
        cleanup();
        return;
      }
      cleanups.add(cleanup);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const cleanup of Array.from(cleanups).reverse()) {
        try {
          cleanup();
        } catch {
          // Cleanup must remain best-effort and idempotent.
        }
      }
      cleanups.clear();
    },
  };
}

/** Per-file monotonic counter for fallback section keys when
 *  `ctx.getSectionInfo(el)` returns null. */
const sectionFallbackCounter = new Map<string, number>();

/**
 * Compute a stable section key for grouping wrappers across multiple mount
 * invocations of THE SAME codeblock.
 *
 * Preferred form uses `ctx.getSectionInfo(el).lineStart-lineEnd`, which is
 * stable across re-invocations of the same codeblock (the source-line range
 * doesn't change between Obsidian's live-preview and reading-mode passes).
 * Falls back to a monotonic counter per source path when section info is
 * unavailable — less stable across reloads but still groups the call's own
 * mount with itself if Obsidian re-invokes on the same `el`.
 */
export function computeSeqSectionKey(
  ctx: { sourcePath: string; getSectionInfo?: (el: HTMLElement) => { lineStart: number; lineEnd: number } | null },
  el: HTMLElement,
): string {
  const sourcePath = ctx.sourcePath || "";
  try {
    const info = ctx.getSectionInfo?.(el) ?? null;
    if (info && typeof info.lineStart === "number" && typeof info.lineEnd === "number") {
      return `${sourcePath}::lines:${info.lineStart}-${info.lineEnd}`;
    }
  } catch { /* fall through to ordinal */ }
  // Fallback: monotonic per-file counter. This produces a UNIQUE key per
  // mount call, so it WON'T group different invocations of the same
  // codeblock — but it also won't group different codeblocks together by
  // accident (which would be worse). The visibility-dedup below tolerates
  // groups of size 1 (noop).
  const next = (sectionFallbackCounter.get(sourcePath) ?? 0) + 1;
  sectionFallbackCounter.set(sourcePath, next);
  return `${sourcePath}::ord:${next}`;
}

/**
 * Is an element actually visible in the layout tree?
 *
 * Prefers `Element.checkVisibility()` (Chrome 105+ / Electron 25+ — covers
 * Obsidian 1.4+). Falls back to a bounding-rect check for older runtimes
 * and for jsdom (which doesn't implement `checkVisibility`).
 *
 * Exported so tests can stub the surrounding helpers without re-implementing
 * the visibility heuristic.
 */
export function isMolBioElementVisible(el: HTMLElement): boolean {
  if (!el || !el.isConnected) return false;
  // Element.checkVisibility() is the most accurate signal — returns false
  // for display:none, visibility:hidden, content-visibility:hidden, and any
  // such ancestor up the tree.
  const checkVisibility = (el as unknown as {
    checkVisibility?: (opts?: { contentVisibilityAuto?: boolean; opacityProperty?: boolean; visibilityProperty?: boolean }) => boolean;
  }).checkVisibility;
  if (typeof checkVisibility === "function") {
    try {
      return checkVisibility.call(el, {
        contentVisibilityAuto: true,
        opacityProperty: false, // opacity:0 is still "live" for our purposes
        visibilityProperty: true,
      });
    } catch { /* fall through */ }
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

/** Zero geometry (or checkVisibility=false) can mean layout is not ready yet.
 * Row teardown requires explicit hidden CSS, unlike choosing a dedup winner. */
function isSequenceHostExplicitlyHidden(el: HTMLElement): boolean {
  const view = el.ownerDocument.defaultView;
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    const style = view?.getComputedStyle(node);
    if (style?.display === "none" || style?.contentVisibility === "hidden") return true;
    // Visibility is inherited but descendants can override it; inspect the
    // host's computed value rather than rejecting a hidden ancestor's value.
    if (node === el && (style?.visibility === "hidden" || style?.visibility === "collapse")) return true;
  }
  return false;
}

/**
 * Detach a wrapper AND its paired controls-stack from the DOM atomically.
 * Safe to call on already-detached nodes (noop).
 */
function detachWrapperAndPair(wrapper: HTMLElement): void {
  const dispose = (wrapper as unknown as { [SEQ_MOUNT_DISPOSE_PROP]?: () => void })[SEQ_MOUNT_DISPOSE_PROP];
  dispose?.();
  const paired = (wrapper as unknown as { [SEQ_PAIRED_CONTROLS_PROP]?: HTMLElement })[SEQ_PAIRED_CONTROLS_PROP];
  if (paired instanceof HTMLElement && paired.parentElement) {
    paired.parentElement.removeChild(paired);
  }
  if (wrapper.parentElement) {
    wrapper.parentElement.removeChild(wrapper);
  }
}

/**
 * Group owned wrappers by presentation root and section key, resolving
 * duplicates inside each mode by keeping the visible one.
 *
 * Designed to be safe to run any number of times — idempotent (already-deduped
 * groups noop) and concurrency-safe (no shared mutable state). The function
 * is exported so tests can drive it directly without waiting on rAF.
 *
 * Resolution within a group:
 *   - 1 wrapper        → noop
 *   - 1 visible        → detach the rest
 *   - >1 visible       → keep the LAST in document order (most-recent mount),
 *                        detach the rest
 *   - 0 visible        → noop (layout not settled; defer to a future call)
 */
export function runVisibilityDedup(scope: Document | HTMLElement = document): void {
  const allOwned = Array.from(
    scope.querySelectorAll<HTMLElement>(
      `.molbio-seq-wrapper[${SEQ_MOUNTED_ATTR}="true"]`,
    ),
  );
  if (allOwned.length < 2) return;

  // A hidden Reading/Live Preview counterpart can become live without another
  // processor call. Keep it, and dedup only within its own presentation root.
  // Wrappers without a section key (legacy / hand-crafted) are skipped.
  const surfaces = new Map<Element | Document, Map<string, HTMLElement[]>>();
  for (const w of allOwned) {
    const key = w.getAttribute(SEQ_SECTION_KEY_ATTR);
    if (!key) continue;
    const leaf = w.closest(".workspace-leaf");
    const surface = leaf
      ? w.closest(".markdown-reading-view, .markdown-preview-view, .markdown-source-view") ?? leaf
      : scope;
    let groups = surfaces.get(surface);
    if (!groups) {
      groups = new Map();
      surfaces.set(surface, groups);
    }
    const bucket = groups.get(key);
    if (bucket) bucket.push(w);
    else groups.set(key, [w]);
  }

  for (const group of Array.from(surfaces.values()).flatMap((groups) => Array.from(groups.values()))) {
    if (group.length < 2) continue;
    const visible = group.filter(isMolBioElementVisible);
    let keep: HTMLElement | null = null;
    if (visible.length === 1) {
      keep = visible[0];
    } else if (visible.length > 1) {
      // Multiple visible — keep the last in document order (most recent
      // mount). Sort by document position.
      visible.sort((a, b) => {
        const pos = a.compareDocumentPosition(b);
        if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
        if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
        return 0;
      });
      keep = visible[visible.length - 1];
    } else {
      // None visible yet — defer. Don't pick a random survivor.
      continue;
    }
    for (const w of group) {
      if (w !== keep) detachWrapperAndPair(w);
    }
  }
}

/**
 * Schedule a visibility-based dedup pass on the next animation frame.
 *
 * We defer to rAF because at the moment `_renderSequenceBlock` mounts the
 * wrapper, `el` may not yet have computed layout (size = 0 for both live
 * and stale wrappers). By the next frame, layout is settled and
 * `checkVisibility()` / `getBoundingClientRect()` return accurate values.
 *
 * Falls back to `setTimeout(0)` when `requestAnimationFrame` is unavailable
 * (e.g. headless test environments without a `pretendToBeVisual` jsdom).
 */
function scheduleVisibilityDedup(): void {
  const win = typeof window !== "undefined" ? window : (globalThis as unknown as Window);
  const raf = (win as unknown as { requestAnimationFrame?: (cb: FrameRequestCallback) => number }).requestAnimationFrame;
  if (typeof raf === "function") {
    raf.call(win, () => { runVisibilityDedup(); });
  } else {
    setTimeout(() => { runVisibilityDedup(); }, 0);
  }
}

/**
 * Detach any wrapper + controls-stack from `host` that carries our ownership
 * marker. Provided as a low-level utility for callers that need per-host
 * cleanup (e.g. eager teardown when a `MarkdownRenderChild` unloads).
 *
 * NOT used by `_renderSequenceBlock` itself — dedup runs document-wide
 * in `runVisibilityDedup` and chooses survivors by visibility, not by
 * insertion order. Kept exported because primitive ownership cleanup is
 * still useful for other cleanup paths, and its single-purpose contract
 * guards against "smart" rewrites that reintroduce a latest-mount-wins
 * assumption.
 */
export function detachStaleSeqMounts(host: HTMLElement): void {
  if (!host) return;
  const wrappers = host.querySelectorAll<HTMLElement>(
    `.molbio-seq-wrapper[${SEQ_MOUNTED_ATTR}="true"]`,
  );
  for (const wrapper of Array.from(wrappers)) {
    detachWrapperAndPair(wrapper);
  }
  // Clean up any legacy/unpaired controls left by older plugin versions.
  const controls = host.querySelectorAll<HTMLElement>(
    `.molbio-seq-controls-stack[${SEQ_MOUNTED_ATTR}="true"]`,
  );
  for (const node of Array.from(controls)) {
    node.parentElement?.removeChild(node);
  }
}

export function observeSequenceTabClass(leaf: HTMLElement, onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(leaf, { attributes: true, attributeFilter: ["class"] });
  return () => observer.disconnect();
}

// ────────────────────────────────────────────────────────────────────────────
// Chip state persistence (saved to localStorage, survives restarts)
// ────────────────────────────────────────────────────────────────────────────

export interface SeqViewState {
  complement?: boolean;
  translation?: string | number | null;
  translationActive?: boolean;
  gc?: boolean;
  restriction?: boolean;
  showOrfs?: boolean;
  minimap?: boolean;
  featureLayout?: "track" | "inline";
  wrap?: number;
}

const SEQ_VIEW_STATE_KEY = "molbio-seq-view-state";
const SEQ_VIEW_STATE_PATH_PREFIX = "path:";

/** Stable local-state key for a resolved plasmid note. */
export function sequenceViewStatePathKey(sourcePath: string): string {
  return `${SEQ_VIEW_STATE_PATH_PREFIX}${sourcePath.normalize("NFC")}`;
}

export function loadSequenceViewState(
  app: App,
  sourcePath: string,
  legacyPlasmidName: string,
): SeqViewState {
  try {
    const key = vaultLocalStorageKey(app, SEQ_VIEW_STATE_KEY);
    const parsed = JSON.parse(localStorage.getItem(key) || "{}");
    const all: Record<string, SeqViewState> =
      parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    const pathKey = sequenceViewStatePathKey(sourcePath);
    if (Object.prototype.hasOwnProperty.call(all, pathKey)) {
      return all[pathKey] || {};
    }

    // One-time compatibility migration from the former display-name key.
    // Removing the legacy entry matters when two notes share `name:`: without
    // removal, both notes would continue inheriting and overwriting one
    // another's view preferences.
    if (Object.prototype.hasOwnProperty.call(all, legacyPlasmidName)) {
      const migrated = all[legacyPlasmidName] || {};
      all[pathKey] = migrated;
      delete all[legacyPlasmidName];
      localStorage.setItem(key, JSON.stringify(all));
      return migrated;
    }
    return {};
  } catch { return {}; }
}

export function saveSequenceViewState(app: App, sourcePath: string, state: SeqViewState): void {
  try {
    const key = vaultLocalStorageKey(app, SEQ_VIEW_STATE_KEY);
    const parsed = JSON.parse(localStorage.getItem(key) || "{}");
    const all: Record<string, SeqViewState> =
      parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    all[sequenceViewStatePathKey(sourcePath)] = state;
    localStorage.setItem(key, JSON.stringify(all));
  } catch { /* non-fatal */ }
}

function normalizeTranslationOption(value: unknown): LinearLayoutOptions["translation"] | undefined {
  if (value == null) return undefined;
  const s = String(value).trim();
  if (
    s === ""
    || s === "none"
    || s === "undefined"
    || s === "null"
    || s === "off"
    || s === "false"
  ) {
    return undefined;
  }
  if (s === "3forward" || s === "6frame") return s;
  const n = typeof value === "number" ? value : parseInt(s, 10);
  if (n === 1 || n === 2 || n === 3 || n === -1 || n === -2 || n === -3) {
    return n;
  }
  return undefined;
}

function isTranslationActive(value: unknown): boolean {
  return normalizeTranslationOption(value) != null;
}

type SelectionTranslationDirection = "forward" | "reverse";

export function openSelectionTranslationModal(
  app: App,
  plasmidFile: TFile | null,
  plasmid: Plasmid,
  sequence: string,
  absStart: number,
  absEnd: number,
  direction: SelectionTranslationDirection,
  feature?: Feature,
): void {
  if (feature) {
    const result = translateFeatureForAction(plasmid, feature);
    if (!result.ok) { notify.warn(result.message); return; }
    new BioResultModal({
      app,
      sourcePaths: plasmidFile ? [plasmidFile.path] : [],
      title: result.mode === "cds" ? "CDS translation" : "Translation",
      // Short line, like the live sheet; the rules sentence is in the Details fold.
      subtitle: [feature.name, `${feature.start}..${feature.end}`,
        `${translatedResidueCount(result.protein)} aa`, translationStopShort(result.protein)].join(" · "),
      subtitleDetail: [feature.name, feature.strand === -1 ? "reverse strand" : "forward strand",
        `${result.sequence.length} bp`, `${translatedResidueCount(result.protein)} aa`,
        result.rules, translationStopSummary(result.protein, result.mode)].join(" · "),
      content: result.protein,
      extraActions: plasmidFile ? [{
        label: "Create protein note", cta: true,
        onClick: () => { void createProteinNoteFromLinearFeature(app, plasmidFile, plasmid, feature, result.sequence, result.protein, result.rules); },
      }] : [],
    }).open();
    return;
  }
  const translatedInput = direction === "reverse"
    ? reverseComplement(sequence)
    : sequence;
  // A selection is not an annotated CDS: plain frame +1 (or -1) translation
  // with the standard code, and the subtitle says so. Translate the CDS
  // feature itself to apply /codon_start, /transl_table and initiator Met.
  const protein = translate(translatedInput, { frame: 0 });
  const stops = (protein.match(/\*/g) || []).length;
  const stopSummary = stopSummaryForProtein(protein);
  const rules = plainTranslationRules(direction === "reverse" ? "-1" : "+1");
  const stopText = stops === 0 ? "no stop"
    : stops === 1 && protein.endsWith("*") ? "terminal stop"
    : `${stops} stops`;
  const subtitleParts = [
    `${plasmid.name}_${absStart}-${absEnd}`,
    `${sequence.length} bp`,
    `${protein.length} aa`,
    direction === "reverse" ? `${rules} (reverse complement)` : rules,
    stopText,
  ];
  // Short line, like the live sheet; the rules sentence is the tooltip.
  const shortParts = [`${absStart}..${absEnd}`, ...(direction === "reverse" ? ["reverse strand"] : []), `${protein.length} aa`, stopText];

  new BioResultModal({
    app,
    sourcePaths: plasmidFile ? [plasmidFile.path] : [],
    title: "Translation",
    subtitle: shortParts.join(" · "),
    subtitleDetail: subtitleParts.join(" · "),
    content: protein,
    extraActions: [
      {
        label: "Create protein note",
        cta: true,
        onClick: () => {
          const noteName = `${plasmid.name} ${absStart}-${absEnd} ${direction === "reverse" ? "reverse translation" : "translation"}`;
          new ProteinNoteOptionsModal({
            app,
            defaultName: noteName,
            sourceSummary: `${plasmid.name} ${absStart}..${absEnd} (${direction === "reverse" ? "reverse complement" : "forward"})`,
            proteinLength: protein.length,
            stopSummary,
            onCreate: async ({ proteinName, annotation }) => {
              const normalizedProteinName = /\bprotein\b/i.test(proteinName)
                ? proteinName
                : `${proteinName} protein`;
              const outputName = plasmidFile?.basename?.startsWith("__fixture_ui_")
                ? `${plasmidFile.basename} protein ${normalizedProteinName}`
                : normalizedProteinName;
              const preservePrefix = plasmidFile?.basename?.startsWith("__fixture_ui_") ?? false;
              const naming = generatedOutputName(app, outputName, {
                fallback: "protein-note",
                folder: generatedOutputFolder(app, plasmidFile?.path),
                preserveGeneratedPrefix: preservePrefix,
                preserveLeadingUnderscores: preservePrefix,
                fileStemMax: preservePrefix ? 96 : undefined,
              });
              const note = buildProteinNote({
                proteinName: outputIdentityName(naming),
                proteinSequence: protein,
                dnaSequence: translatedInput,
                sourcePlasmidName: plasmid.name,
                sourceNoteName: plasmidFile?.basename,
                sourcePlasmidId: sourceNoteMolBioId(app, plasmidFile),
                sourceRange: {
                  start: absStart,
                  end: absEnd,
                  strand: direction === "reverse" ? -1 : 1,
                },
                directionLabel: direction === "reverse"
                  ? `selected reverse-complement translation: ${rules}`
                  : `selected forward translation: ${rules}`,
                annotation,
              });
              await ensureGeneratedOutputFolder(app, naming.filePath.slice(0, Math.max(0, naming.filePath.lastIndexOf("/"))));
              const created = await app.vault.create(naming.filePath, note);
              if (plasmidFile) {
                await logActivity(app, plasmidFile, "translate", `Created protein note ${naming.displayName}`, "user", {
                  operationId: "translate",
                  outputNotePath: naming.filePath,
                  displayName: naming.displayName,
                  fullOutputName: naming.provenanceName,
                  outputFileStem: naming.fileStem,
                  resultStatus: "succeeded",
                });
              }
              notify.createdNote(naming.displayName, naming.filePath);
              await app.workspace.getLeaf(false).openFile(created);
            },
          }).open();
        },
      },
    ],
  }).open();
}

/** The source note's `molbio_id`, so a derived note's parent resolves by ID. */
function sourceNoteMolBioId(app: App, file: TFile | null): string | undefined {
  const frontmatter = file ? app.metadataCache.getFileCache(file)?.frontmatter : undefined;
  const id = frontmatter?.molbio_id ?? frontmatter?.["molbio-id"];
  return typeof id === "string" && id.trim() ? id.trim() : undefined;
}

export async function createProteinNoteFromLinearFeature(
  app: App,
  plasmidFile: TFile,
  plasmid: Plasmid,
  feature: Feature,
  dnaSequence: string,
  proteinSequence: string,
  rules: string,
): Promise<void> {
  const proteinName = `${feature.name} protein`;
  new ProteinNoteOptionsModal({
    app,
    defaultName: proteinName,
    sourceSummary: `${feature.name} · ${plasmid.name} ${feature.start}..${feature.end}`,
    proteinLength: translatedResidueCount(proteinSequence),
    stopSummary: stopSummaryForProtein(proteinSequence),
    onCreate: async ({ proteinName: chosenName, annotation }) => {
      const normalizedProteinName = /\bprotein\b/i.test(chosenName)
        ? chosenName
        : `${chosenName} protein`;
      const outputName = plasmidFile.basename.startsWith("__fixture_ui_")
        ? `${plasmidFile.basename} protein ${normalizedProteinName}`
        : normalizedProteinName;
      const preservePrefix = plasmidFile.basename.startsWith("__fixture_ui_");
      const naming = generatedOutputName(app, outputName, {
        fallback: "protein-note",
        folder: generatedOutputFolder(app, plasmidFile.path),
        preserveGeneratedPrefix: preservePrefix,
        preserveLeadingUnderscores: preservePrefix,
        fileStemMax: preservePrefix ? 96 : undefined,
      });
      const note = buildProteinNote({
        proteinName: outputIdentityName(naming),
        proteinSequence,
        dnaSequence,
        sourcePlasmidName: plasmid.name,
        sourceNoteName: plasmidFile.basename,
        sourcePlasmidId: sourceNoteMolBioId(app, plasmidFile),
        sourceFeature: feature,
        sourceRange: {
          start: feature.start,
          end: feature.end,
          strand: feature.strand,
        },
        directionLabel: `feature translation: ${rules}`,
        annotation,
      });
      await ensureGeneratedOutputFolder(app, naming.filePath.slice(0, Math.max(0, naming.filePath.lastIndexOf("/"))));
      const created = await app.vault.create(naming.filePath, note);
      await logActivity(app, plasmidFile, "translate", `Created protein note ${naming.displayName} from ${feature.name}`, "user", {
        operationId: "translate",
        outputNotePath: naming.filePath,
        displayName: naming.displayName,
        fullOutputName: naming.provenanceName,
        outputFileStem: naming.fileStem,
        resultStatus: "succeeded",
      });
      notify.createdNote(naming.displayName, naming.filePath);
      await app.workspace.getLeaf(false).openFile(created);
    },
  }).open();
}

function stopSummaryForProtein(protein: string): string {
  const stops = (protein.match(/\*/g) || []).length;
  if (stops === 0) return "no stop codons";
  const firstStop = protein.indexOf("*") + 1;
  if (stops === 1 && protein.endsWith("*")) return `terminal stop at aa ${firstStop}`;
  return `${stops} stop codons; first at aa ${firstStop}`;
}

// ────────────────────────────────────────────────────────────────────────────
// YAML body type (what the user writes in the sequence block)
// ────────────────────────────────────────────────────────────────────────────

interface SequenceBlockYaml {
  plasmid?: unknown;
  /**
   * Exact vault path/link for the plasmid note. New producers should include
   * this field; `plasmid` remains the human-readable, backward-compatible
   * fallback for older blocks.
   */
  source?: unknown;
  range?: unknown;
  wrap?: unknown;
  features?: unknown;
  restriction?: unknown;
  translation?: unknown;
  gc?: unknown;
  gcWindow?: unknown;
  complement?: unknown;
  minimap?: unknown;
}

// ────────────────────────────────────────────────────────────────────────────
// Public entry point
// ────────────────────────────────────────────────────────────────────────────

// ────────────────────────────────────────────────────────────────────────────
// MAP ↔ SEQ feature-sync helpers
//
// Exported as pure functions (callers pass `plasmid.features`,
// `plasmidFile.path`, and the leaf list explicitly) so the map↔sequence
// sync logic stays decoupled from `_renderSequenceBlock` and directly testable.
// ────────────────────────────────────────────────────────────────────────────

/** Container-level event the sequence renderer listens for on its container. */
export type FeatureSequenceEventKind = "molbio-select-feature" | "molbio-reveal-feature";

/**
 * Resolve a document-bus `molbio-selection-handoff` into the container-level
 * event (and detail) to dispatch, or `null` when the handoff targets another
 * file, has an unknown kind, or cannot resolve against `features`.
 *
 * A "jump" or "sequence" source reveals (auto-scrolls); other sources select
 * passively. Restriction and primer handoffs dispatch their own events.
 */
export function resolveHandoff(
  detail: SelectionHandoff,
  features: Feature[],
  plasmidFilePath: string,
):
  | { event: FeatureSequenceEventKind; detail: { feature: Feature; source: SelectionHandoff["source"] } }
  | { event: "molbio-select-restriction-site"; detail: { enzyme: string; restrictId?: string } }
  | { event: "molbio-select-primer-binding"; detail: { primerName: string } }
  | { event: "molbio-clear-selection"; detail: Record<string, never> }
  | null {
  if (detail.filePath !== plasmidFilePath) return null;
  // A "clear" handoff (map-background click) re-dispatches as the container
  // `molbio-clear-selection` event the renderer listens for. No feature lookup,
  // no echo (the renderer's clearSelection does not dispatch a handoff back).
  if (detail.kind === "clear") {
    return { event: "molbio-clear-selection", detail: {} };
  }
  if (detail.kind === "feature") {
    const matched = matchFeatureByIdentity(features, detail.feature);
    if (!matched) return null;
    const event: FeatureSequenceEventKind =
      detail.source === "jump" || detail.source === "sequence"
        ? "molbio-reveal-feature"
        : "molbio-select-feature";
    return { event, detail: { feature: matched, source: detail.source } };
  }
  if (detail.kind === "restriction" && detail.enzyme) {
    return { event: "molbio-select-restriction-site", detail: { enzyme: detail.enzyme, restrictId: detail.restrictId } };
  }
  if (detail.kind === "primer" && detail.primerName) {
    return { event: "molbio-select-primer-binding", detail: { primerName: detail.primerName } };
  }
  // `kind: "range"` is a SEQ→MAP-only transient band handoff. It is
  // consumed directly by PlasmidView.highlightRangeFromExternal and must NOT be
  // re-dispatched into the sequence container (doing so would echo a band back
  // into the very pane that originated the drag). Falls through to a clean
  // no-op here so the sequence-view handoff listener simply ignores it.
  return null;
}

/** Minimal shape of a workspace leaf hosting a `PlasmidView` (only the surface
 *  `syncPanelSelection` touches). */
export interface PlasmidViewLeafLike {
  view: {
    getCurrentFilePath?: () => string | null;
    selectFeatureFromExternal?: (
      feature: Pick<Feature, "id" | "name" | "start" | "end" | "strand" | "type">,
      opts?: { zoom?: boolean },
    ) => void;
  };
}

/**
 * SEQ→MAP sync: invoke `selectFeatureFromExternal` on every plasmid leaf
 * whose current file matches `plasmidFilePath`. Callers supply the leaf list
 * so this helper remains pure.
 */
export function selectFeatureOnMatchingLeaves(
  leaves: PlasmidViewLeafLike[],
  plasmidFilePath: string,
  target: Pick<Feature, "id" | "name" | "start" | "end" | "strand" | "type"> | null | undefined,
  opts: { zoom?: boolean } = {},
): void {
  if (!target) return;
  for (const leaf of leaves) {
    const view = leaf.view;
    if (view.getCurrentFilePath?.() !== plasmidFilePath) continue;
    view.selectFeatureFromExternal?.(target, opts);
  }
}

/**
 * Handler for the `sequence` code block processor.
 *
 * Called by main.ts:
 *   this.registerMarkdownCodeBlockProcessor('sequence', (source, el, ctx) =>
 *     renderSequenceBlock(source, el, ctx, this.app)
 *   );
 */
export async function renderSequenceBlock(
  source: string,
  el: HTMLElement,
  ctx: MarkdownPostProcessorContext,
  app: App,
): Promise<void> {
  // In a whole-note embed of its own plasmid note, that note's figure stands
  // in for the sequence view. A section embed (![[pUC19#Sequence]]) or a
  // note that holds only a sequence block shows the block. The block may be
  // detached while it renders, so ask once it is mounted.
  const resolved: { path?: string } = {};
  try {
    await _renderSequenceBlock(source, el, ctx, app, resolved);
    const embed = embedOf(el, ctx);
    if (embed && resolved.path === ctx.sourcePath && !embed.getAttribute("src")?.includes("#")) {
      detachStaleSeqMounts(el);
      el.empty();
      el.classList.add("molbio-seq-host--embedded");
    }
  } catch (err) {
    // If setup failed after mounting, release metadata/workspace/document
    // listeners before replacing the partial UI with an error message.
    detachStaleSeqMounts(el);
    renderCodeblockError(el, "sequence", `Unexpected error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Inner implementation
// ────────────────────────────────────────────────────────────────────────────

async function _renderSequenceBlock(
  source: string,
  el: HTMLElement,
  ctx: MarkdownPostProcessorContext,
  app: App,
  resolved: { path?: string } = {},
): Promise<void> {
  el.classList.add("molbio-seq-host");
  // Use the plugin-owned per-file history whenever this renderer is mounted
  // inside the live plugin.  The exported fallback remains useful to tests
  // and embedders, but two independent stacks for the same vault file make
  // undo availability depend on which surface happens to have focus.
  const sequenceUndoStack = (
    getMolBioPlugin<{ featureUndoStack?: FeatureUndoStack }>((app as any).plugins?.plugins)
      ?.featureUndoStack
    ?? linearUndoStack
  );

  // ── 1. Parse the YAML body ───────────────────────────────────────────────
  let yaml: SequenceBlockYaml;
  try {
    const parsed = parseYaml(source);
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
      renderCodeblockError(el, "sequence", "sequence block body must be a YAML mapping (key: value pairs).");
      return;
    }
    yaml = parsed as SequenceBlockYaml;
  } catch (e) {
    renderCodeblockError(el, "sequence", `YAML parse error: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }

  // ── 2. Validate required `plasmid` field ─────────────────────────────────
  const plasmidCoerced = coerceStringField(yaml.plasmid, "plasmid", "sequence");
  if (!plasmidCoerced.ok) { renderCodeblockError(el, "sequence", plasmidCoerced.error); return; }
  if (plasmidCoerced.value === "") {
    renderCodeblockError(el, "sequence", 'sequence block requires a non-empty "plasmid: <name>" field.');
    return;
  }
  const plasmidName = plasmidCoerced.value;
  const sourceCoerced = yaml.source == null
    ? null
    : coerceStringField(yaml.source, "source", "sequence");
  if (sourceCoerced && !sourceCoerced.ok) {
    renderCodeblockError(el, "sequence", sourceCoerced.error);
    return;
  }
  if (sourceCoerced?.value === "") {
    renderCodeblockError(el, "sequence", 'sequence block "source" must be a non-empty vault path or link.');
    return;
  }

  // ── 3. Resolve the plasmid note in the vault ─────────────────────────────
  // New blocks resolve `source` as an exact identity. Older name-only blocks
  // remain supported, but ambiguous basenames / biological names now fail
  // explicitly instead of silently selecting the first file returned by the
  // vault.
  const resolution = await resolveSequencePlasmidFile(
    app,
    ctx.sourcePath,
    plasmidName,
    sourceCoerced?.value ?? null,
  );
  const plasmidFile = resolution.file;

  if (!plasmidFile) {
    if (resolution.ambiguousPaths.length > 0) {
      renderCodeblockError(
        el,
        "sequence",
        `Plasmid reference "${plasmidName}" is ambiguous. Add source: with the exact vault path.\n`
          + resolution.ambiguousPaths.join("\n"),
      );
      return;
    }
    if (sourceCoerced?.value) {
      renderCodeblockError(
        el,
        "sequence",
        `Could not find plasmid note at source "${sourceCoerced.value}".`,
      );
      return;
    }
    renderCodeblockError(el, "sequence", `Could not find plasmid note "${plasmidName}" in the vault.`);
    return;
  }
  const plasmidFilePath = resolved.path = plasmidFile.path;

  // ── 4. Read the note and extract the ```plasmid block ────────────────────
  const noteContent = await app.vault.read(plasmidFile);
  // Sequence coordinates are tied to these exact note bytes.  Keep a strong
  // revision for the standalone editor so a concurrent user/agent edit cannot
  // be overwritten by a stale sequence request.
  let plasmidRevision: VaultRevision = computeVaultRevision(noteContent);
  const plasmidBlockSource = extractPlasmidBlock(noteContent);
  if (plasmidBlockSource == null) {
    renderCodeblockError(
      el,
      "sequence",
      `Note "${plasmidFile.basename}" does not contain a \`\`\`plasmid block.`,
    );
    return;
  }

  // ── 5. Parse the plasmid block ───────────────────────────────────────────
  const parseResult = parsePlasmidBlock(plasmidBlockSource);
  if (!parseResult.ok) {
    const msgs = parseResult.errors.map((e) => e.message).join("\n");
    renderCodeblockError(el, "sequence", `Error parsing plasmid "${plasmidName}":\n${msgs}`);
    return;
  }
  let plasmid = parseResult.plasmid;

  // ── 6. Build LinearLayoutOptions from YAML ───────────────────────────────
  const options = buildLayoutOptions(yaml);

  // ── 6A. Load primer library ──────────────────────────────────────────────
  // Gracefully skip if Primers.md doesn't exist or is empty.
  let primerBindings: PrimerBindingSite[] = [];
  let primerDocForScan: PrimerLibraryDoc | null = null;
  let primerLibraryContentHash = "";
  let primerLibraryPath = "";
  let primerLibraryFile: TFile | null = null;
  try {
    const primersFile = findPrimerLibraryFile(app);
    if (primersFile && plasmid.sequence) {
      const primersContent = await app.vault.cachedRead(primersFile);
      const libMtime = "stat" in primersFile
        ? (primersFile as { stat: { mtime: number } }).stat.mtime
        : 0;
      primerLibraryPath = primersFile.path;
      primerLibraryFile = primersFile;
      primerLibraryContentHash = djb2Hash(primersContent);
      const parseCacheKey = makePrimerLibraryParseCacheKey(
        primerLibraryContentHash,
        libMtime,
        primersFile.path,
      );
      let primerDoc = getCachedPrimerLibraryParse(parseCacheKey);
      if (primerDoc === null) {
        primerDoc = parsePrimerLibrary(primersContent);
        setCachedPrimerLibraryParse(parseCacheKey, primerDoc);
      }
      primerDocForScan = primerDoc;
      primerBindings = scanPrimerBindingsFor(plasmid);
    }
  } catch {
    // Vault read errors are non-fatal.
    primerBindings = [];
  }

  function scanPrimerBindingsFor(current: Plasmid): PrimerBindingSite[] {
    if (!current.sequence || !primerDocForScan || primerDocForScan.primers.length === 0) return [];
    // Scan exactly the sequence that resolveLinearRange paints. In particular,
    // a descending range on a linear molecule falls back to the full sequence
    // instead of being misread as an origin wrap.
    const seq = resolveLinearRange(current, options).rangeSeq;
    const libraryRevision = `${primerLibraryPath}:${primerLibraryContentHash}`;
    const cacheKey = makePrimerCacheKey(djb2Hash(seq), libraryRevision, plasmidFile!.path);
    let cached = getCachedPrimerScan(cacheKey);
    if (cached === null) {
      cached = scanPrimerBindings(seq, primerDocForScan.primers);
      setCachedPrimerScan(cacheKey, cached);
    }
    return cached;
  }

  // ── 6B. Load bookmarks from plasmid note frontmatter ─────────────────────
  let bookmarks: LayoutBookmark[] = [];
  const loadBookmarks = (source?: string): LayoutBookmark[] => {
    const raw = source === undefined
      ? app.metadataCache.getFileCache(plasmidFile)?.frontmatter?.bookmarks
      : parseSourceFrontmatter(source).frontmatter?.bookmarks;
    if (!Array.isArray(raw)) return [];
    const result: LayoutBookmark[] = [];
    for (const item of raw) {
      if (item && typeof item === "object" && typeof item.pos === "number" && typeof item.name === "string") {
        const pos = Math.max(1, Math.min(plasmid.length, item.pos));
        result.push({ pos, name: item.name });
      }
    }
    return result;
  };
  bookmarks = loadBookmarks();

  // ── 6C. Mini-map state ────────────────────────────────────────────────────
  // Whether the mini-map is visible (controlled by chip toggle, default: off).
  const initialMiniMap = yaml.minimap === true || yaml.minimap === "true";
  let miniMapEnabled = initialMiniMap;

  // ── 7. Mutable live options (frame selector and track chips) ─────────────
  // Merge saved chip states from localStorage (persists across sessions).
  // YAML values take priority; saved state fills in anything not specified.
  const savedState = loadSequenceViewState(app, plasmidFilePath, plasmid.name);

  let liveOpts: LinearLayoutOptions = {
    ...options,
    primerBindings,
    bookmarks,
  };
  // Apply saved state for fields not explicitly set in YAML.
  if (yaml.complement == null && savedState.complement != null) liveOpts.complement = savedState.complement;
  if (yaml.translation == null && savedState.translationActive === true) {
    const savedTranslation = normalizeTranslationOption(savedState.translation);
    if (savedTranslation != null) liveOpts.translation = savedTranslation;
  }
  // Keep the GC rail opt-in per open unless the note explicitly requests it,
  // rather than restoring it from localStorage without context.
  if (yaml.restriction == null && savedState.restriction != null) liveOpts.restriction = savedState.restriction ? "MCS" : undefined;
  if (savedState.showOrfs != null) liveOpts.showOrfs = savedState.showOrfs;
  if (savedState.wrap != null && yaml.wrap == null) liveOpts.wrap = savedState.wrap;
  if (savedState.minimap != null && yaml.minimap == null) miniMapEnabled = savedState.minimap;

  // ── 7B. Mutable render options (display-only, not part of layout) ─────────
  // These control how the already-computed layout is *rendered* (e.g. inline
  // overlay vs. traditional track layout).  They are modified by the chips row.
  const liveRenderOpts: { featureLayout: "track" | "inline" } = {
    featureLayout: savedState.featureLayout ?? "track",
  };

  /** Persist current chip state to localStorage for this plasmid. */
  function persistChipState(): void {
    saveSequenceViewState(app, plasmidFilePath, {
      complement: liveOpts.complement ?? false,
      translation: normalizeTranslationOption(liveOpts.translation) ?? null,
      translationActive: isTranslationActive(liveOpts.translation),
      restriction: !!liveOpts.restriction,
      showOrfs: liveOpts.showOrfs ?? false,
      minimap: miniMapEnabled,
      featureLayout: liveRenderOpts.featureLayout,
      wrap: liveOpts.wrap,
    });
  }

  // Ref for cross-widget coordination (frame selector <-> chips).
  const frameChipsRef: FrameChipsRef = { setTranslationChipActive: null };

  // ── Stable control stack + sequence wrapper ────────────────────────────────
  // Mark both mounts with ownership + section-key attributes
  // and pair them via a JS property so document-wide visibility dedup can
  // run after layout settles (see SEQ_SECTION_KEY_ATTR + runVisibilityDedup
  // above). The actual dedup is scheduled at the end of this mount block.
  const sectionKey = computeSeqSectionKey(ctx, el);
  const mountLifecycle = createSequenceMountLifecycle();

  const controlsStack = document.createElement("div");
  controlsStack.className = "molbio-seq-controls-stack";
  controlsStack.setAttribute(SEQ_MOUNTED_ATTR, "true");
  controlsStack.setAttribute(SEQ_SECTION_KEY_ATTR, sectionKey);
  el.appendChild(controlsStack);

  // Reuse the Workbench linear pane's relayout boundary here too.
  // `el` (classList "molbio-seq-host") is a plain block, so the stack (a
  // block-level flex container) qualifies as a flex-item-free
  // `contain: layout size` boundary the same way the Workbench's stack host
  // does; see workbench-linear-controls-boundary.ts for why that shape is
  // required. (`.molbio-seq-root` is a different, later-mounted element
  // inside seqContainer — not this stack's parent.)
  mountLifecycle.add(installLinearControlsStackBoundary(controlsStack));

  const actionBarHost = document.createElement("div");
  actionBarHost.className = "molbio-seq-action-host";

  // ── Flex wrapper: holds seqContainer + annotation panel side-by-side ───────
  const seqWrapper = document.createElement("div");
  seqWrapper.className = "molbio-seq-wrapper";
  seqWrapper.setAttribute(SEQ_MOUNTED_ATTR, "true");
  seqWrapper.setAttribute(SEQ_SECTION_KEY_ATTR, sectionKey);
  // Paired back-reference so dedup detaches both atomically.
  (seqWrapper as unknown as { [SEQ_PAIRED_CONTROLS_PROP]?: HTMLElement })[SEQ_PAIRED_CONTROLS_PROP] = controlsStack;
  (seqWrapper as unknown as { [SEQ_MOUNT_DISPOSE_PROP]?: () => void })[SEQ_MOUNT_DISPOSE_PROP] =
    () => mountLifecycle.dispose();
  el.appendChild(seqWrapper);

  // Obsidian's render child is the authoritative unload signal. The mutation
  // observer below remains a compatibility fallback for render paths that do
  // not dispatch child unload promptly.
  const renderChild = new MarkdownRenderChild(el);
  renderChild.onunload = () => mountLifecycle.dispose();
  ctx.addChild(renderChild);

  // ── Sequence container (the seq-root lives here, we replace it on re-render)
  const seqContainer = document.createElement("div");
  seqContainer.className = "molbio-seq-container";
  seqWrapper.appendChild(seqContainer);

  const featurelessCallout = document.createElement("div");
  featurelessCallout.className = "molbio-seq-annotation-empty-callout";
  featurelessCallout.setAttribute("role", "group");
  const featurelessCalloutLabel = createHiddenSequenceControlLabel(featurelessCallout, "annotation-next-actions", "Annotation next actions");
  featurelessCallout.setAttribute("aria-labelledby", featurelessCalloutLabel.id);
  const featurelessCopy = document.createElement("div");
  featurelessCopy.className = "molbio-seq-annotation-empty-copy";
  const featurelessTitle = document.createElement("strong");
  featurelessTitle.className = "molbio-seq-annotation-empty-title";
  featurelessTitle.textContent = "No annotations yet";
  const featurelessDescription = document.createElement("span");
  featurelessDescription.className = "molbio-seq-annotation-empty-desc";
  featurelessDescription.textContent = "Auto-annotate this sequence or add the first feature manually.";
  featurelessCopy.appendChild(featurelessTitle);
  featurelessCopy.appendChild(featurelessDescription);
  const featurelessActions = document.createElement("div");
  featurelessActions.className = "molbio-seq-annotation-empty-actions";
  const featurelessAutoBtn = document.createElement("button");
  featurelessAutoBtn.type = "button";
  featurelessAutoBtn.className = "molbio-seq-annotations-toolbar-btn";
  featurelessAutoBtn.textContent = "Auto-annotate";
  featurelessAutoBtn.addEventListener("click", () => {
    seqContainer.dispatchEvent(new CustomEvent("molbio-annotation-auto-annotate", { bubbles: true }));
  });
  const featurelessAddBtn = document.createElement("button");
  featurelessAddBtn.type = "button";
  featurelessAddBtn.className = "molbio-seq-annotations-toolbar-btn molbio-seq-annotations-toolbar-btn--primary";
  featurelessAddBtn.textContent = "Add Feature";
  featurelessAddBtn.addEventListener("click", () => {
    seqContainer.dispatchEvent(new CustomEvent("molbio-annotation-create-new", { bubbles: true }));
  });
  featurelessActions.appendChild(featurelessAutoBtn);
  featurelessActions.appendChild(featurelessAddBtn);
  featurelessCallout.appendChild(featurelessCopy);
  featurelessCallout.appendChild(featurelessActions);

  function syncFeaturelessCallout(): void {
    const displayedPlasmid = currentLayout?.plasmid ?? plasmid;
    featurelessCallout.style.display = displayedPlasmid.sequence && displayFeatures(displayedPlasmid).length === 0 ? "" : "none";
  }

  // ── Data-active-tracks for CSS-only chip toggles ───────────────
  // Tracks that are currently "on" — drives a data attribute on seqContainer.
  // CSS selectors like:
  //   .molbio-seq-container:not([data-active-tracks~="complement"]) .molbio-seq-complement-line
  // show/hide the relevant DOM elements without touching any row DOM.
  const activeTracks = new Set<string>([
    // Seed from liveOpts (already merged with savedState above).
    ...(liveOpts.complement ? ["complement"] : []),
    ...(liveOpts.gc ? ["gc"] : []),
    ...(miniMapEnabled ? ["minimap"] : []),
    ...(liveOpts.showOrfs ? ["orfs"] : []),
    // Translation is always pre-built in DOM; CSS controls
    // visibility. Seed "translation" when translation is initially active.
    ...(isTranslationActive(liveOpts.translation) ? ["translation"] : []),
    // Seed "restriction" so the restriction-tick CSS rule
    // matches from first render when YAML/state had restriction set.
    ...(
      liveOpts.restriction
        && (Array.isArray(liveOpts.restriction)
          ? liveOpts.restriction.length > 0
          : true)
        ? ["restriction"]
        : []
    ),
  ]);

  function applyActiveTracksAttr(): void {
    const value = [...activeTracks].sort().join(" ");
    seqContainer.dataset.activeTracks = value;
    // Mirror onto the controls stack so CSS can hide the Frame
    // selector while translation is off — it is inert in the calm default and
    // duplicates the Translation track chip. It reappears the instant the
    // Translation chip turns the track on.
    controlsStack.dataset.activeTracks = value;
  }
  // Seed the attribute immediately so CSS rules apply from first render.
  applyActiveTracksAttr();

  /**
   * Toggle a named CSS-driven track on/off.
   * Updates `activeTracks`, writes the data-attribute, and persists state.
   * Does NOT call rerender() — the CSS rules handle show/hide instantly.
   */
  const actionPanelState: LinearActionPanelState = {
    translationIntent: null,
    translationFrame: 1,
    translationFrameChosen: false,
    editIntent: null,
    editSelectionKey: "",
    editDraft: "",
    pinnedTranslations: [],
  };
  let pinnedSequenceFingerprint = "";

  function getSequenceTranslationTrackValue(): string {
    const frameSelect = controlsStack.querySelector<HTMLSelectElement>(".molbio-seq-frame-selector-select");
    if (frameSelect) return frameSelect.value || "none";
    if (!activeTracks.has("translation") || liveOpts.translation == null) return "none";
    return liveOpts.cdsTranslation ? "cds" : String(liveOpts.translation);
  }

  function setSequenceTranslationTrackValue(mode: string): void {
    const frameSelect = controlsStack.querySelector<HTMLSelectElement>(".molbio-seq-frame-selector-select");
    if (!frameSelect || frameSelect.value === mode) return;
    frameSelect.value = mode;
    frameSelect.dispatchEvent(new Event("change"));
  }

  function updateTrackVisibility(track: string, active: boolean): void {
    if (active) {
      activeTracks.add(track);
    } else {
      activeTracks.delete(track);
    }
    applyActiveTracksAttr();
    if (track === "translation") {
      const sheetSelect = actionBarHost.querySelector<HTMLSelectElement>(".molbio-seq-translation-track-select");
      const value = getSequenceTranslationTrackValue();
      if (sheetSelect && sheetSelect.value !== value) sheetSelect.value = value;
    }
  }

  // ── Annotation panel handle (created once, updated on rerender) ──────────
  let annotationPanel: AnnotationPanelHandle | null = null;
  let annotationPanelVisible = false;

  // Legend element — rebuilt on each rerender (features may change).
  let legendEl: HTMLElement | null = null;

  // Jump bar datalist updater — returned by attachJumpInput, called on each rerender.
  let jumpDatalistUpdater: ((features: Feature[], layout: import("../plasmid/linear-layout").LinearLayout) => void) | null = null;

  // Search bar handle — created once on initial render, then updated on rerender.
  let searchBarHandle: { setRangeSeq: (seq: string, circular?: boolean) => void } | null = null;

  const requestRerender = viewAction("Refresh sequence view", () => rerender());

  // Capture both sides of the mutation inside one vault.process callback, then
  // push only after the atomic write succeeds.
  // Defined at _renderSequenceBlock scope (not inside rerender) so mutation
  // callbacks on pre-materialized rows always close over the same stable instance.
  async function captureSnapshotThen(
    description: string,
    mutate: (source: string) => string,
  ): Promise<void> {
    if (!plasmidFile) return;
    await queueUndoableEdit(plasmidFile, async () => {
      let snapshot: string | null = null;
      let expectedSnapshot: string | null = null;
      await app.vault.process(plasmidFile, (source) => {
        snapshot = extractPlasmidBlockBody(source);
        const nextSource = mutate(source);
        expectedSnapshot = extractPlasmidBlockBody(nextSource);
        return nextSource;
      });
      if (snapshot === null || expectedSnapshot === null || snapshot === expectedSnapshot) return;
      sequenceUndoStack.push(plasmidFile.path, {
        description,
        snapshot,
        expectedSnapshot,
        timestamp: new Date().toISOString(),
      });
      try {
        await logActivity(app, plasmidFile, "edit-feature", description, "user");
      } catch (error) {
        console.error("[molbio] Feature edit committed but activity logging failed:", error);
        notify.warn("Feature changed, but its activity entry could not be recorded.");
      }
      // Refresh the in-memory plasmid from vault so the view stays in sync
      // with the YAML on disk (prevents yamlIndex mismatch on next CRUD op).
      await refreshPlasmid();
      requestRerender();
    });
  }

  // Persisted row height measurements from the last render.
  let persistedRowHeightCache: number[] | undefined;
  const keyboardEdit = { queue: Promise.resolve(), cursor: null, generation: 0, replaying: false };
  let pendingSequenceKeys = 0;
  let sequenceEditsInFlight = 0;
  let sequenceTypingRun: { token: object; lastKeyAt: number } | null = null;
  let applyingTypingRun: object | undefined;
  const endSequenceTypingRun = (): void => { sequenceTypingRun = null; };

  // A write replaces the focused root. Capture at document level so keys
  // arriving while focus temporarily belongs to body still reach the next
  // root, whose renderer computes the request from the committed caret.
  const captureSequenceKey = (event: KeyboardEvent): void => {
    if (keyboardEdit.replaying || mountLifecycle.disposed || leafIsHidden || !plasmidFile) return;
    const isBase = /^[ACGTNRYSWKMBDHV]$/i.test(event.key)
      && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (!isBase && event.key !== "Shift") endSequenceTypingRun();
    if (pendingSequenceKeys && event.target === document.body && document.activeElement === document.body
      && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      event.preventDefault();
      event.stopPropagation();
      queueSequenceHistory(plasmidFile, event.shiftKey);
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
    if (!isBase && event.key !== "Backspace" && event.key !== "Delete") return;
    const root = seqContainer.querySelector<HTMLElement>(".molbio-seq-root");
    const ownsFocus = event.target === root && document.activeElement === root;
    const betweenRoots = pendingSequenceKeys
      && event.target === document.body && document.activeElement === document.body;
    if ((!ownsFocus && !betweenRoots) || (!persistedSelection && !pendingSequenceKeys)) return;
    event.preventDefault();
    event.stopPropagation();
    if (isBase) {
      const now = Date.now();
      if (!sequenceTypingRun || now - sequenceTypingRun.lastKeyAt > 750) {
        sequenceTypingRun = { token: {}, lastKeyAt: now };
      }
      sequenceTypingRun.lastKeyAt = now;
    }
    const key = event.key;
    const generation = keyboardEdit.generation;
    const typingRun = isBase ? sequenceTypingRun?.token : undefined;
    pendingSequenceKeys++;
    // Reserve at keydown, before a later history shortcut can claim the file.
    void queueUndoableEdit(plasmidFile, async () => {
      try {
        if (refreshDrain) await refreshDrain;
        const currentRoot = seqContainer.querySelector<HTMLElement>(".molbio-seq-root");
        if (generation !== keyboardEdit.generation || !currentRoot?.isConnected || mountLifecycle.disposed || leafIsHidden) return;
        applyingTypingRun = typingRun;
        if (document.activeElement === document.body) currentRoot.focus({ preventScroll: true });
        const previousEdit = keyboardEdit.queue;
        keyboardEdit.replaying = true;
        try {
          currentRoot.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        } finally {
          keyboardEdit.replaying = false;
        }
        if (keyboardEdit.queue !== previousEdit) await keyboardEdit.queue;
      } finally {
        applyingTypingRun = undefined;
        pendingSequenceKeys--;
        if (pendingHiddenRefresh && !mountLifecycle.disposed) queueVaultRefresh();
      }
    });
  };

  async function withDeferredSequenceRefresh(ordered: boolean, apply: (revision: VaultRevision) => Promise<void>): Promise<void> {
    const expectedRevision = plasmidRevision;
    sequenceEditsInFlight++;
    try {
      if (ordered || !plasmidFile) await apply(expectedRevision);
      else await queueUndoableEdit(plasmidFile, () => apply(expectedRevision));
    } finally {
      sequenceEditsInFlight--;
      if (pendingHiddenRefresh && !mountLifecycle.disposed) queueVaultRefresh();
    }
  }

  document.addEventListener("keydown", captureSequenceKey, true);
  document.addEventListener("pointerdown", endSequenceTypingRun, true);
  mountLifecycle.add(() => {
    document.removeEventListener("keydown", captureSequenceKey, true);
    document.removeEventListener("pointerdown", endSequenceTypingRun, true);
    endSequenceTypingRun();
  });

  // Persisted selection state so it survives rerender (chip toggles, CRUD, undo).
  let persistedSelection: Parameters<NonNullable<RenderLinearOptions["onSelectionChange"]>>[0] = null;
  let pendingSelectionAbs: { kind?: "cursor" | "range"; start: number; end: number; anchor: number } | null = null;
  /** Monotonic source-refresh generation for async post-selection guards. */
  let sequenceRefreshGeneration = 0;
  let pendingSelectionGeneration: number | null = null;
  let pendingSelectionRevision: VaultRevision | null = null;

  function captureMaterializedSelection(): void {
    // `onSelectionChange` (below, passed to renderLinearSequence) mirrors the
    // renderer's own selState into persistedSelection synchronously on every
    // real selection change — drag, click, keyboard, and clear — including the
    // origin-wrap `wrapTail` segment that a plain {start,end,anchor}
    // object re-derived here cannot carry. Selection *painting* is rAF-coalesced
    // (linear-render.ts), so a same-tick DOM scan can race ahead of the classes
    // it is about to apply; persistedSelection has no such race. Prefer it
    // whenever it is already set, and keep the DOM scan only as the fallback for
    // the case where nothing has been recorded yet.
    if (persistedSelection) return;
    const selectedEls = Array.from(
      seqContainer.querySelectorAll<HTMLElement>(
        ".molbio-seq-base-char.molbio-seq-selected:not(.molbio-seq-complement-char)",
      ),
    );
    const offsets: number[] = [];
    for (const el of selectedEls) {
      const offset = Number(el.dataset.rangeOffset);
      if (Number.isFinite(offset)) offsets.push(offset);
    }
    if (offsets.length === 0) return;
    // Linear scan instead of Math.min(...offsets)/Math.max(...offsets): a fully
    // materialized selection over a large plasmid can produce far more offsets
    // than V8 allows as spread call arguments, which throws a RangeError.
    let start = offsets[0];
    let end = offsets[0];
    for (let i = 1; i < offsets.length; i++) {
      const offset = offsets[i];
      if (offset < start) start = offset;
      if (offset > end) end = offset;
    }
    // No persisted selection exists in this fallback branch, so anchor at start.
    persistedSelection = { start, end, anchor: start, kind: selectedEls.some(el => el.classList.contains("molbio-seq-caret")) ? "cursor" : "range" };
  }

  // Cleanup function returned by the last renderLinearSequence call.
  // Called before each rerender to disconnect the IntersectionObserver.
  let cleanupRender: (() => void) | undefined;

  // Partial chip-track refresh callbacks, deposited by renderLinearSequence
  // after each full render. Chip toggles use these to patch materialized rows
  // in place instead of calling rerender() (which tears down the entire DOM).
  let chipCallbacks: ChipPartialRefreshCallbacks | null = null;
  const repaintInk = (): void => {
    if (!mountLifecycle.disposed && !leafIsHidden && seqContainer.isConnected) {
      chipCallbacks?.refreshGcCanvasRows();
    }
  };
  const themeRef = app.workspace.on("css-change", repaintInk);
  // A palette change in Settings changes only the ink.
  const paletteRef = (app.workspace as Events).on(MOLBIO_PALETTE_CHANGE_EVENT, repaintInk);
  mountLifecycle.add(() => {
    app.workspace.offref(themeRef);
    app.workspace.offref(paletteRef);
  });

  // Initial render needs the layout for both control setup and the sequence body.
  // Compute it once and let the first rerender() consume it.
  let pendingInitialLayout: LinearLayout | null = null;
  let currentLayout: LinearLayout | null = null;
  // First sync runs here: syncFeaturelessCallout reads currentLayout, so an
  // earlier call throws "Cannot access before initialization" and the whole
  // sequence block renders as an error.
  syncFeaturelessCallout();

  // Monotonic token to discard stale async rerenders.
  let rerenderToken = 0;

  // Hidden leaves retain their state but do not materialize sequence DOM.
  let leafIsHidden = false;
  let pendingHiddenRefresh = false;
  let hiddenScrollTop: number | null = null;
  let hiddenScrollRoot: HTMLElement | null = null;
  let initialRenderReady = false;

  mountLifecycle.add(() => {
    ++rerenderToken;
    cleanupRender?.();
    cleanupRender = undefined;
    chipCallbacks = null;
  });

  function showSourceFeature(): boolean {
    return (getMolBioPlugin((app as any).plugins?.plugins) as { settings?: { showSourceFeature?: boolean } } | undefined)
      ?.settings?.showSourceFeature === true;
  }

  function displayFeatures(current: Plasmid): Feature[] {
    return current.features.filter((feature) =>
      showSourceFeature() || !isWholeRecordSourceFeature(feature, current.length, current.topology));
  }

  /**
   * Route layout computation through the worker when useWorkerLayout
   * is enabled, falling back to the synchronous path on any error.
   */
  async function getLayout(
    plasmidArg: import("../plasmid/types").Plasmid,
    optsArg: import("../plasmid/linear-layout").LinearLayoutOptions,
  ): Promise<LinearLayout> {
    const registry = (app as unknown as { plugins?: { plugins?: Record<string, unknown> } })
      .plugins?.plugins;
    const plugin = getMolBioPlugin(registry) as
      | { settings?: { useWorkerLayout?: boolean; showSourceFeature?: boolean }; layoutClient?: import("../plasmid/layout-worker-client").LayoutWorkerClient }
      | undefined;
    optsArg = { ...optsArg, showSourceFeature: plugin?.settings?.showSourceFeature === true };
    const useWorker = plugin?.settings?.useWorkerLayout === true;
    const client = plugin?.layoutClient;
    if (useWorker && client) {
      try {
        return await client.compute(plasmidArg, optsArg);
      } catch (err) {
        console.warn("[molbio] worker layout failed, falling back to sync:", err);
        return computeLinearLayout(plasmidArg, await precomputeLinearLayoutOptions(plasmidArg, optsArg));
      }
    }
    return computeLinearLayout(plasmidArg, await precomputeLinearLayoutOptions(plasmidArg, optsArg));
  }

  // ── Re-render function ────────────────────────────────────────────────────
  /** Re-read the plasmid from vault (async) to pick up CRUD changes. */
  async function refreshPlasmid(opts: { preservePendingSelection?: boolean } = {}): Promise<number | null> {
    const generation = ++sequenceRefreshGeneration;
    if (!opts.preservePendingSelection) {
      pendingSelectionAbs = null;
      pendingSelectionGeneration = null;
      pendingSelectionRevision = null;
    }
    if (!plasmidFile || mountLifecycle.disposed) return generation;
    try {
      // Use the authoritative bytes here as well as in the initial load. The
      // revision is the CAS token for the next edit, so a metadata/cache view
      // must not leave the editor believing it still owns an older note.
      const content = await app.vault.read(plasmidFile);
      if (mountLifecycle.disposed || generation !== sequenceRefreshGeneration) return generation;
      plasmidRevision = computeVaultRevision(content);
      const blockSrc = extractPlasmidBlock(content);
      if (blockSrc) {
        const fresh = parsePlasmidBlock(blockSrc);
        if (fresh.ok) {
          plasmid = fresh.plasmid;
          bookmarks = loadBookmarks(content);
          liveOpts.bookmarks = bookmarks;
          primerBindings = scanPrimerBindingsFor(plasmid);
          liveOpts.primerBindings = primerBindings;
        }
      }
      if (opts.preservePendingSelection) pendingSelectionGeneration = generation;
    } catch { /* non-fatal — use stale plasmid */ }
    return generation;
  }

  function syncPanelSelection(
    target: Pick<Feature, "id" | "name" | "start" | "end" | "strand" | "type"> | null | undefined,
    opts: { zoom?: boolean } = {},
  ): void {
    if (!plasmidFile || !target) return;
    // Sync the selected feature to matching plasmid panel leaves.
    selectFeatureOnMatchingLeaves(
      app.workspace.getLeavesOfType(PLASMID_VIEW_TYPE) as unknown as PlasmidViewLeafLike[],
      plasmidFile.path,
      target,
      opts,
    );
  }

  function dispatchFeatureSequenceEvent(
    feature: Feature,
    kind: FeatureSequenceEventKind,
    source: SelectionHandoff["source"],
  ): void {
    seqContainer.dispatchEvent(
      new CustomEvent(kind, {
        detail: { feature, source },
        bubbles: false,
      }),
    );
  }

  function focusSequenceEditorRoot(): void {
    const root = seqContainer.querySelector<HTMLElement>(".molbio-seq-root");
    if (pendingSequenceKeys && document.activeElement !== document.body && document.activeElement !== root) return;
    root?.focus({ preventScroll: true });
  }

  async function rerender(
    preserveScrollTop = false,
    savedScrollTopOverride?: number,
  ): Promise<void> {
    if (mountLifecycle.disposed || leafIsHidden || !seqWrapper.isConnected) return;
    const previousFocusRoot = seqContainer.querySelector<HTMLElement>(".molbio-seq-root");
    const restoreSequenceFocus = document.activeElement === previousFocusRoot;
    // Claim this render slot — any in-flight render with a lower token is stale.
    const myToken = ++rerenderToken;
    const myRefreshGeneration = sequenceRefreshGeneration;

    // ── Save scroll position BEFORE the async boundary ─────────────────────
    // Scroll anchor must be captured synchronously before we await the layout,
    // because the DOM may change while we wait.
    scrollRootCache.delete(seqContainer);
    // A revealed block is empty; overflow detection could choose the outer note.
    const scrollEl = hiddenScrollRoot?.isConnected ? hiddenScrollRoot : findScrollRoot(seqContainer);
    if (scrollEl === hiddenScrollRoot) scrollRootCache.set(seqContainer, scrollEl);
    preserveScrollTop ||= hiddenScrollTop !== null;
    savedScrollTopOverride ??= hiddenScrollTop ?? undefined;
    const savedScrollTop = savedScrollTopOverride ?? scrollEl.scrollTop;
    // Find the first row container whose top edge is at or below the scroll
    // container's top edge. We use this row as an anchor so that after rebuild
    // (when row heights may change due to added/removed tracks) we can restore
    // the same row to the top of the viewport instead of blindly restoring the
    // raw pixel offset, which would land at the wrong position.
    const anchorRowEl = preserveScrollTop ? null : captureVisibleRowAnchor(seqContainer, scrollEl);

    // Refresh bookmarks from frontmatter on each render (they may have changed).
    bookmarks = loadBookmarks();
    liveOpts.bookmarks = bookmarks;

    // May be async (worker path) or sync (flag-off path).
    // The initial layout is precomputed for the search controls; consume it
    // here so cold-open does not run layout twice.
    const initialLayout = pendingInitialLayout;
    pendingInitialLayout = null;
    const newLayout = initialLayout ?? (await getLayout(plasmid, liveOpts));

    // Stale-render guard: if a newer rerender() has started, discard this result.
    if (
      myToken !== rerenderToken
      || myRefreshGeneration !== sequenceRefreshGeneration
      || mountLifecycle.disposed
      || leafIsHidden
      || !seqWrapper.isConnected
    ) return;
    const isWrappingRange =
      newLayout.plasmid.topology === "circular" && newLayout.rangeStart > newLayout.rangeEnd;

    // Clamp persisted selection to new layout bounds (range may have changed).
    const totalBases = newLayout.rows.reduce((n, r) => n + r.bases.length, 0);
    const selectionFits = (selection: { kind?: "cursor" | "range"; start: number; end: number }): boolean => {
      const afterEnd = selection.kind === "cursor" && selection.start === selection.end
        && newLayout.rangeEnd === newLayout.plasmid.length;
      const limit = totalBases + (afterEnd ? 1 : 0);
      return selection.start >= 0 && selection.start < limit && selection.end >= 0 && selection.end < limit;
    };
    let validSelection = persistedSelection && selectionFits(persistedSelection)
      ? persistedSelection : undefined;
    if (persistedSelection && !validSelection) {
      // Do not retain an out-of-bounds selection after an undo, delete, or
      // external rewrite. Keeping it in memory would resurrect a stale range
      // if a later edit grows the sequence back over the old endpoint.
      persistedSelection = null;
    }
    if (
      pendingSelectionAbs
      && pendingSelectionGeneration === sequenceRefreshGeneration
      && pendingSelectionRevision === plasmidRevision
    ) {
      const mapped = absoluteSelectionToRangeOffsets(
        pendingSelectionAbs,
        newLayout.rangeStart,
        newLayout.plasmid.length,
        isWrappingRange,
      );
      if (
        mapped
        && selectionFits({ ...mapped, kind: pendingSelectionAbs.kind })
      ) {
        persistedSelection = { ...mapped, kind: pendingSelectionAbs.kind ?? "range" };
        validSelection = persistedSelection;
      } else {
        persistedSelection = null;
        validSelection = undefined;
      }
      pendingSelectionAbs = null;
      pendingSelectionGeneration = null;
      pendingSelectionRevision = null;
    } else if (pendingSelectionAbs) {
      // A newer source refresh won the race. Never apply coordinates computed
      // against an older sequence revision to the newly rendered DOM.
      pendingSelectionAbs = null;
      pendingSelectionGeneration = null;
      pendingSelectionRevision = null;
    }

    // Read canvas renderer flag — analogous to useWorkerLayout above.
    // The shared crossover uses the same threshold as the Workbench pane.
    let useCanvasRenderer = false;
    try {
      const registry = (app as unknown as { plugins?: { plugins?: Record<string, unknown> } })
        .plugins?.plugins;
      const canvasPlugin = getMolBioPlugin(registry) as
        | { settings?: { useCanvasRenderer?: boolean } }
        | undefined;
      const flag = canvasPlugin?.settings?.useCanvasRenderer === true;
      useCanvasRenderer = shouldUseCanvasRendererForLength(plasmid.length, flag);
    } catch { /* non-fatal — keep false */ }

    const nextPinnedFingerprint = `${newLayout.plasmid.sequence ?? ""}:${newLayout.plasmid.topology}:${newLayout.rangeStart}:${newLayout.rangeEnd}`;
    if (pinnedSequenceFingerprint && pinnedSequenceFingerprint !== nextPinnedFingerprint) {
      actionPanelState.pinnedTranslations = [];
    }
    pinnedSequenceFingerprint = nextPinnedFingerprint;

    const renderOpts: RenderLinearOptions = {
      recordPath: plasmidFile?.path ?? null,
      actionBarHost,
      actionPanelState,
      sequenceTranslationTrack: {
        getValue: getSequenceTranslationTrackValue,
        setValue: setSequenceTranslationTrackValue,
        supportsCds: Boolean(controlsStack.querySelector('.molbio-seq-frame-selector-select option[value="cds"]')),
      },
      onBookmark: (pos) => {
        // Auto-name: "Bookmark N" where N is next index.
        const existing = loadBookmarks();
        const name = `Bookmark ${existing.length + 1}`;
        // Snapshot mtime at the moment the user clicked
        // Bookmark. Both protects against rapid double-clicks racing each
        // other and against external rewrites mid-flight.
        const expectedMtime = plasmidFile!.stat.mtime;
        safeProcessFrontMatter(
          app,
          plasmidFile!,
          (fm) => {
            const prior = (fm.bookmarks as Array<{ pos: number; name: string }> | undefined) ?? [];
            fm.bookmarks = [...prior, { pos, name }];
          },
          { expectedMtime },
        ).catch((err) => {
          if (err instanceof SafeProcessConflictError) {
            notify.warn("Plasmid note changed externally — please retry the bookmark.");
          }
          /* otherwise non-fatal */
        });
      },
      onBlastSearch: (sequence, absStart, absEnd) => {
        void import("./blast-results-modal")
          .then(({ BlastResultsModal }) => {
            new BlastResultsModal({
              app,
              sequence,
              queryName: `${plasmid.name}_${absStart}-${absEnd}`,
            }).open();
          })
          .catch((error) => notify.error("Open BLAST search", error));
      },
      // Always build the mini-map element so CSS data-active-tracks
      // can show/hide it instantly without a rerender. The element is always
      // created; visibility is controlled by the "minimap" track attribute.
      miniMapScrollContainer: findScrollRoot(seqContainer),
      onCreateFeatureFromSelection: (absStart, absEnd) => {
        if (!plasmidFile || !plasmid) return;
        const targetFile = plasmidFile;
        const targetPlasmid = plasmid;
        void import("./create-feature-modal")
          .then(({ CreateFeatureFromSelectionModal }) => {
            new CreateFeatureFromSelectionModal({
              app,
              file: targetFile,
              plasmid: targetPlasmid,
              defaultStart: absStart,
              defaultEnd: absEnd,
              onSaved: () => {
                // metadataCache "changed" event fires after vault.process writes,
                // which triggers the rerender listener below — no manual call needed.
              },
              undoStack: sequenceUndoStack,
            }).open();
          })
          .catch((error) => notify.error("Create feature", error));
      },
      onCreatePrimerFromSelection: (sequence, absStart, absEnd) => {
        const defaultName = plasmid ? `${plasmid.name}_${absStart}-${absEnd}` : "";
        void import("./create-primer-modal")
          .then(({ CreatePrimerFromSelectionModal }) => {
            new CreatePrimerFromSelectionModal({
              app,
              sequence,
              defaultName,
            }).open();
          })
          .catch((error) => notify.error("Create primer", error));
      },
      onCreateReverseComplementSelection: async (_sequence, absStart, absEnd) => {
        if (!plasmidFile || !plasmid) return;
        try {
          const desiredName = `${plasmid.name} ${absStart}-${absEnd} RC`;
          const naming = generatedOutputName(app, desiredName, { fallback: "reverse-complement", folder: generatedOutputFolder(app, plasmidFile.path) });
          const result = buildReverseComplementRangeNote(plasmid, absStart, absEnd, {
            sourceNoteName: plasmidFile.basename,
            name: outputIdentityName(naming),
            extraFrontmatter: plasmidAliasFrontmatter(app, naming.filePath, outputIdentityName(naming)),
          });
          await ensureGeneratedOutputFolder(app, naming.filePath.slice(0, Math.max(0, naming.filePath.lastIndexOf("/"))));
          const created = await app.vault.create(naming.filePath, result.note);
          await logActivity(app, plasmidFile, "reverse-complement", `Created reverse-complement note ${naming.displayName}`, "user", {
            operationId: "reverse-complement",
            outputNotePath: naming.filePath,
            displayName: naming.displayName,
            fullOutputName: naming.provenanceName,
            outputFileStem: naming.fileStem,
            resultStatus: "succeeded",
          });
          notify.createdNote(naming.displayName, naming.filePath);
          await openCreatedPlasmidNote(app, created);
        } catch (err) {
          notify.error("Create reverse-complement note", err);
        }
      },
      onTranslateSelection: (sequence, absStart, absEnd) => {
        openSelectionTranslationModal(
          app,
          plasmidFile,
          plasmid,
          sequence,
          absStart,
          absEnd,
          "forward",
        );
      },
      onReverseTranslateSelection: (sequence, absStart, absEnd) => {
        openSelectionTranslationModal(
          app,
          plasmidFile,
          plasmid,
          sequence,
          absStart,
          absEnd,
          "reverse",
        );
      },

      // ── Feature mutation callbacks ────────────────────────────

      onEditFeature: (feature: Feature, yamlIndex: number) => {
        if (!plasmidFile || !plasmid) return;
        const targetFile = plasmidFile;
        const targetPlasmid = plasmid;
        void import("./create-feature-modal")
          .then(({ CreateFeatureFromSelectionModal }) => {
            new CreateFeatureFromSelectionModal({
              app,
              file: targetFile,
              plasmid: targetPlasmid,
              defaultStart: feature.start,
              defaultEnd: feature.end,
              defaultStrand: feature.strand,
              existingFeature: { yamlIndex, feature },
              onSaved: (saved) => {
                void (async () => {
                  await refreshPlasmid();
                  await rerender();
                  if (mountLifecycle.disposed || leafIsHidden) return;
                  const row = (annotationPanel?.el as any)?._setActiveRow?.(saved);
                  if (annotationPanelVisible) row?.focus({ preventScroll: true });
                  else focusSequenceEditorRoot();
                })();
              },
              undoStack: sequenceUndoStack,
            }).open();
          })
          .catch((error) => notify.error("Edit feature", error));
      },

      onNudgeFeatureLinear: async (feature: Feature, yamlIndex: number, which: "start" | "end", delta: number) => {
        if (!plasmidFile) return;
        let newStart = feature.start;
        let newEnd = feature.end;
        if (which === "start") newStart = feature.start + delta;
        else newEnd = feature.end + delta;
        const pLen = plasmid.length;
        const isCirc = plasmid.topology === "circular";
        if (isCirc) {
          newStart = ((newStart - 1) % pLen + pLen) % pLen + 1;
          newEnd = ((newEnd - 1) % pLen + pLen) % pLen + 1;
        } else {
          if (newStart < 1 || newStart > pLen || newEnd < 1 || newEnd > pLen) {
            notify.warn("Nudge out of bounds (linear plasmid).");
            return;
          }
        }
        try {
          await captureSnapshotThen("Nudge " + feature.name, (src) =>
            replaceFeatureLineForMutation(src, {
              filePath: plasmidFile.path,
              fallbackYamlIndex: yamlIndex,
              expectedFeature: feature,
              fields: { [which]: which === "start" ? newStart : newEnd },
            }),
          );
        } catch (err) {
          notify.error("Nudge", err);
        }
      },

      onReverseFeatureStrand: async (feature: Feature, yamlIndex: number) => {
        if (!plasmidFile) return;
        const newStrand: 1 | -1 | 0 = feature.strand === 1 ? -1 : feature.strand === -1 ? 1 : 0;
        try {
          await captureSnapshotThen("Reverse strand " + feature.name, (src) =>
            replaceFeatureLineForMutation(src, {
              filePath: plasmidFile.path,
              fallbackYamlIndex: yamlIndex,
              expectedFeature: feature,
              fields: { strand: newStrand },
            }),
          );
        } catch (err) {
          notify.error("Reverse strand", err);
        }
      },

      onTranslateFeature: (feature: Feature) => {
        if (!plasmidFile || !plasmid) return;
        // A CDS uses /codon_start, /transl_table and initiator Met; any other
        // feature gets a plain frame +1 translation. The protein note stores
        // the protein shown here.
        const result = translateFeatureForAction(plasmid, feature);
        if (!result.ok) {
          if (result.reason === "no-sequence") notify.sequenceRequired("Translate");
          else notify.warn(result.message);
          return;
        }
        const { protein, sequence: seq, mode, rules } = result;
        const subtitleDetail = [
          feature.name,
          `${seq.length} bp`,
          `${translatedResidueCount(protein)} aa`,
          rules,
          translationStopSummary(protein, mode),
        ].join(" · ");
        new BioResultModal({
          app,
          sourcePaths: plasmidFile ? [plasmidFile.path] : [],
          title: mode === "cds" ? "CDS translation" : "Translation",
          subtitle: [feature.name, `${feature.start}..${feature.end}`, `${translatedResidueCount(protein)} aa`, translationStopShort(protein)].join(" · "),
          subtitleDetail,
          content: protein,
          extraActions: [
            {
              label: "Create protein note",
              cta: true,
              onClick: () => {
                void createProteinNoteFromLinearFeature(app, plasmidFile, plasmid, feature, seq, protein, rules);
              },
            },
          ],
        }).open();
      },

      onCreatePrimerFromFeature: (feature: Feature) => {
        if (!plasmid) return;
        const seq = featureSequence(plasmid, feature);
        if (!seq) {
          notify.sequenceRequired("Create primer");
          return;
        }
        void import("./create-primer-modal")
          .then(({ CreatePrimerFromSelectionModal }) => {
            new CreatePrimerFromSelectionModal({
              app,
              sequence: seq,
              defaultName: `${feature.name}_primer`,
              defaultStrand: feature.strand === -1 ? "reverse" : "forward",
            }).open();
          })
          .catch((error) => notify.error("Create primer", error));
      },

      onDuplicateFeature: async (feature: Feature, yamlIndex: number) => {
        if (!plasmidFile) return;
        const newId = createMolBioId("mbf");
        try {
          await captureSnapshotThen("Duplicate " + feature.name, (src) =>
            duplicateFeatureLineForMutation(src, {
              fallbackYamlIndex: yamlIndex,
              expectedFeature: feature,
              expectedFeatureId: feature.id,
              newId,
            }).source,
          );
        } catch (err) {
          notify.error("Duplicate", err);
        }
      },

      onChangeFeatureColor: async (feature: Feature, yamlIndex: number, newColor: string) => {
        if (!plasmidFile) return;
        try {
          await captureSnapshotThen("Change color " + feature.name, (src) =>
            replaceFeatureLineForMutation(src, {
              filePath: plasmidFile.path,
              fallbackYamlIndex: yamlIndex,
              expectedFeature: feature,
              fields: { color: newColor },
            }),
          );
        } catch (err) {
          notify.error("Color change", err);
        }
      },

      onDeleteFeature: async (feature: Feature, yamlIndex: number) => {
        if (!plasmidFile) return;
        try {
          await captureSnapshotThen("Delete feature " + feature.name, (src) =>
            removeFeatureLineForMutation(src, {
              filePath: plasmidFile.path,
              fallbackYamlIndex: yamlIndex,
              expectedFeature: feature,
            }),
          );
        } catch (err) {
          notify.error("Delete", err);
        }
      },

      onResizeFeature: async (feature: Feature, yamlIndex: number, which: "start" | "end", newAbsPos: number) => {
        if (!plasmidFile) return;
        const pLen = plasmid.length;
        const isCirc = plasmid.topology === "circular";
        let pos = newAbsPos;
        if (isCirc) {
          pos = ((pos - 1) % pLen + pLen) % pLen + 1;
        } else {
          pos = Math.max(1, Math.min(pLen, pos));
        }
        const newStart = which === "start" ? pos : feature.start;
        const newEnd = which === "end" ? pos : feature.end;
        if (!isCirc && newStart > newEnd) {
          notify.warn("Cannot resize: start would exceed end.");
          return;
        }
        try {
          await captureSnapshotThen("Resize " + feature.name, (src) =>
            replaceFeatureLineForMutation(src, {
              filePath: plasmidFile.path,
              fallbackYamlIndex: yamlIndex,
              expectedFeature: feature,
              fields: { [which]: which === "start" ? newStart : newEnd },
            }),
          );
        } catch (err) {
          notify.error("Resize", err);
        }
      },

      onNotice: (msg: string) => notify.ok(msg),

      featureLayout: liveRenderOpts.featureLayout,

      prevRowHeightCache: persistedRowHeightCache,
      keyboardEdit,
      onRowHeightCacheUpdate: (cache: number[]) => { persistedRowHeightCache = cache; },

      initialSelection: validSelection ?? undefined,
      onSelectionChange: (sel, meta) => {
        persistedSelection = sel;
        // A settled base-RANGE drag → highlight band on the
        // circular map. Keep the high-frequency drag preview inside the
        // sequence renderer; cross-view handoff runs once after pointer-up.
        // Gate strictly to GENUINE user-drag selections:
        //   • a feature-driven echo (MAP→SEQ handoff → applyFeatureSelection)
        //     arrives with meta.featureDriven === true → never paint a band
        //     (would fight the feature .is-selected highlight + ping-pong).
        //   • a cleared selection (sel == null) → never dispatch (the map's
        //     own auto-dismiss + feature-select clear handle teardown; firing a
        //     range handoff with no range would be meaningless).
        //   • a single-base caret (start === end) → no band.
        if (!plasmidFile || sel == null || meta?.featureDriven || meta?.transient) return;
        // A tail crosses the origin only when the whole molecule is shown.
        const tail = newLayout.totalBases === newLayout.plasmid.length ? sel.wrapTail : null;
        if (sel.end <= sel.start && !tail) return;
        // Offsets are 0-based into the displayed range; convert to ABSOLUTE
        // 1-based plasmid positions (origin-wrap aware) using the same
        // converter getSelectionSnapshot uses for its absStart/absEnd. On a
        // circular plasmid whose displayed range wraps the origin, the two
        // endpoints can land such that absStart > absEnd — that is the legit
        // "wrapping selection" signal the map consumer interprets.
        const absStart = rangeOffsetToAbsolutePosition(
          sel.start,
          newLayout.rangeStart,
          newLayout.plasmid.length,
          isWrappingRange,
        );
        const absEnd = rangeOffsetToAbsolutePosition(
          tail?.hi ?? sel.end,
          newLayout.rangeStart,
          newLayout.plasmid.length,
          isWrappingRange,
        );
        dispatchSelectionHandoff({
          kind: "range",
          source: "sequence",
          filePath: plasmidFile.path,
          range: { start: absStart, end: absEnd },
        });
      },
      // Escape in the sequence pane is a genuine user deselect gesture —
      // propagate a "clear" handoff so the synced map drops its feature
      // highlight + transient band too. Fired only from the user Escape path
      // (linear-render.ts keydown), never from a programmatic clearSelection, so
      // a clear received from the map cannot echo back. File-scoped.
      onUserClearSelection: () => {
        if (!plasmidFile) return;
        dispatchSelectionHandoff({
          kind: "clear",
          source: "sequence",
          filePath: plasmidFile.path,
        });
      },
      onFocusSearch: () => {
        const searchInput = controlsStack.querySelector<HTMLInputElement>(".molbio-seq-search-input");
        if (searchInput) { searchInput.focus(); searchInput.select(); }
      },
      onFocusJump: () => {
        const jumpInput = controlsStack.querySelector<HTMLInputElement>(".molbio-seq-jump-input");
        if (jumpInput) jumpInput.focus();
      },
      queueKeyboardEdit: (apply) => keyboardEdit.replaying || !plasmidFile ? apply() : queueUndoableEdit(plasmidFile, apply),
      onApplySequenceEdit: async (request: SequenceEditRequest, _selectionGeneration, ordered = false) => withDeferredSequenceRefresh(ordered, async (expectedRevision) => {
        if (!plasmidFile) return;
        const typingRun = request.cursorEdit ? applyingTypingRun : undefined;
        const replaced = request.intent === "replace" && request.absStart === request.absEnd
          ? plasmid.sequence?.[request.absStart - 1] : undefined;
        if (!typingRun) endSequenceTypingRun();
        const sequenceScrollTop = findScrollRoot(seqContainer).scrollTop;
        const describeEdit = (req: SequenceEditRequest): string => {
          const span = `${req.absStart}..${req.absEnd}`;
          const insertSpan = req.absStart === req.absEnd ? `${req.absStart}` : span;
          switch (req.intent) {
            case "reverse-complement-range":
              return `Reverse-complement sequence ${span}`;
            case "replace":
              return `Replace sequence ${span}`;
            case "insert-before":
              return `Insert sequence before ${insertSpan}`;
            case "insert-after":
              return `Insert sequence after ${insertSpan}`;
            case "delete":
              return `Delete sequence ${span}`;
          }
        };

        const committed = await commitSequenceEditWithRevision(
          app,
          plasmidFile,
          expectedRevision,
          request,
        );
        if (!committed) {
          if (request.cursorEdit && request.cursorAfter) {
            const mapped = absoluteSelectionToRangeOffsets({
              start: request.cursorAfter, end: request.cursorAfter, anchor: request.cursorAfter,
            }, newLayout.rangeStart, plasmid.length, isWrappingRange);
            if (mapped) seqContainer.dispatchEvent(new CustomEvent("molbio-select-range", {
              detail: { ...mapped, kind: "cursor", reveal: false },
            }));
          }
          return;
        }
        plasmidRevision = committed.revisionAfter;
        const result = committed.preview;
        notify.edits(result.notices, plasmidFile.path, result.nextPlasmid);
        if (result.multipartChanges?.notices.length) notify.ok(result.multipartChanges.notices.join(" "));
        const postSelection = request.cursorEdit && (request.cursorAfter || request.absStart <= request.absEnd)
          ? (() => {
            const cursor = request.cursorAfter ?? (request.intent === "insert-before"
              ? request.absStart + 1
              : request.intent === "insert-after"
                ? request.absEnd + 1
                : request.absStart);
            const position = Math.max(1, Math.min(result.nextPlasmid.length + 1, cursor));
            return { absStart: position, absEnd: position, anchor: position };
          })()
          // This view's pending selection cannot hold an origin-crossing range.
          : result.postSelection && result.postSelection.absStart <= result.postSelection.absEnd ? result.postSelection : null;
        const typedSequence = typingRun
          ? { bases: request.replacement ?? "", start: request.intent === "insert-after" ? request.absEnd + 1 : request.absStart, replaced }
          : undefined;
        const pinDelta = followPinsThroughEdits(app, plasmidFile.path, [result], plasmid.features, Boolean(typingRun));
        sequenceUndoStack.push(plasmidFile.path, {
          description: typedSequence ? describeTypedSequence(typedSequence) : describeEdit(request),
          ...(pinDelta ? { pinDelta } : {}),
          typedSequence,
          carets: [request.intent === "insert-before" ? request.absStart : request.absEnd + 1,
            (postSelection?.absEnd ?? (request.intent === "reverse-complement-range" ? request.absEnd : request.absStart)) + ((request.replacement || request.intent === "reverse-complement-range") && !request.cursorEdit ? 1 : 0)],  // A redone reverse complement ends after its range, as its undo does, also for a range across the origin
          snapshot: committed.beforeBlock,
          expectedSnapshot: committed.afterBlock,
          sequenceSourceSnapshot: committed.beforeSource,
          expectedSequenceAnchors: sequenceEditAnchorsFingerprint(committed.afterSource),
          timestamp: new Date().toISOString(),
        }, typingRun);

        // The sequence and activity record were committed together. Re-attest
        // against the exact final note bytes before binding the selection.
        let postActivitySource: string;
        try {
          postActivitySource = await app.vault.read(plasmidFile);
          if (extractPlasmidBlockBody(postActivitySource) !== committed.afterBlock) return;
        } catch {
          return;
        }
        plasmidRevision = computeVaultRevision(postActivitySource);

        // Install the engine's post-selection before the rerender starts. This
        // keeps the inserted/replaced bases selected after the source refresh.
        pendingSelectionAbs = postSelection
          ? {
            kind: request.cursorEdit || !result.request.replacement ? "cursor" : "range",
            start: postSelection.absStart,
            end: postSelection.absEnd,
            anchor: postSelection.anchor,
          }
          : null;
        pendingSelectionRevision = postSelection ? plasmidRevision : null;
        persistedSelection = null;
        const refreshedGeneration = await refreshPlasmid({ preservePendingSelection: true });
        if (
          refreshedGeneration === null
          || refreshedGeneration !== sequenceRefreshGeneration
          || (postSelection && pendingSelectionGeneration !== sequenceRefreshGeneration)
          || (postSelection && pendingSelectionRevision !== plasmidRevision)
        ) return;
        if (postSelection) {
          dispatchSelectionHandoff({
            kind: "range",
            source: "sequence",
            filePath: plasmidFile.path,
            range: {
              start: postSelection.absStart,
              end: postSelection.absEnd,
              label: "Edited sequence",
            },
          });
        }
        await rerender(true, sequenceScrollTop);
        focusSequenceEditorRoot();
      }),

      // Capture partial refresh callbacks so chip toggles can avoid
      // a full DOM teardown. Invalidated on each full rerender (new callbacks
      // are deposited by the fresh renderLinearSequence call below).
      onChipPartialRefreshReady: (cbs) => {
        chipCallbacks = cbs;
      },

      // Canvas hybrid renderer — pass through the flag.
      useCanvasRenderer,
    };

    // Keep the previous render live while layout computes, then tear down its
    // observers right before replacing the DOM.
    cleanupRender?.();
    cleanupRender = undefined;

    // Clear stale callbacks before renderLinearSequence deposits fresh ones.
    chipCallbacks = null;

    currentLayout = newLayout;
    cleanupRender = renderLinearSequence(seqContainer, newLayout, renderOpts);
    syncFeaturelessCallout();

    // Feature names render directly inside the feature bars; remove any
    // leftover legend element on rerender.
    if (legendEl) {
      legendEl.remove();
      legendEl = null;
    }

    // ── Annotation panel ──────────────────────────────────────────
    // Panel is created once in setup; here we only update its feature rows.
    if (annotationPanel) {
      annotationPanel.update(displayFeatures(newLayout.plasmid), () => {
        annotationPanelVisible = false;
        // Deactivate the Annotations chip to stay in sync.
        el.querySelectorAll<HTMLElement>(".molbio-seq-track-chip").forEach((chip) => {
          if (chip.textContent === "Annotations") {
            chip.classList.remove("is-active");
            chip.setAttribute("aria-pressed", "false");
          }
        });
      });
    }

    // ── Update jump datalist with current layout's enzymes + features ────────
    if (jumpDatalistUpdater) {
      jumpDatalistUpdater(newLayout.plasmid.features, newLayout);
    }

    const newRangeSeq = newLayout.rows.map((r) => r.bases).join("");
    if (searchBarHandle) {
      // Search bar already exists — update its sequence data without recreating DOM.
      // (The bar DOM was re-attached above; this re-runs the current query so
      // highlights are applied to the freshly rendered spans.)
      searchBarHandle.setRangeSeq(newRangeSeq, newLayout.plasmid.topology === "circular" && newRangeSeq.length === newLayout.plasmid.length);
    } else {
      // First render — create the search bar once.
      searchBarHandle = attachSearchBar(controlsStack, seqContainer, newRangeSeq, undefined, { getLayout: () => currentLayout, circular: newLayout.plasmid.topology === "circular" && newRangeSeq.length === newLayout.plasmid.length });
    }

    // Wire bookmark remove events bubbling up from rendered flags.
    seqContainer.querySelectorAll<HTMLElement>(".molbio-seq-bookmark-remove").forEach((btn) => {
      // Already wired in renderRow; the custom event bubbles to seqContainer.
      void btn;
    });

    // ── Restore scroll position after DOM rebuild ───────────────────────────
    const restoreScrollPosition = (): void => {
      if (preserveScrollTop) {
        scrollEl.scrollTop = savedScrollTop;
        hiddenScrollTop = null;
        hiddenScrollRoot = null;
      } else if (anchorRowEl !== null) {
        // Find the same row in the newly-built DOM and scroll so it appears at
        // the same vertical offset relative to the scroll container's top edge.
        // This keeps the view anchored to the same row even when track heights
        // changed (e.g. a chip was toggled).
        const newRowEl = seqContainer.querySelector<HTMLElement>(
          `.molbio-seq-row-container[data-row-idx="${anchorRowEl.rowIdx}"]`,
        );
        if (newRowEl) {
          // offsetTop is relative to offsetParent; walk up to get the offset
          // relative to scrollEl so we can set scrollTop correctly.
          let offsetInScrollEl = 0;
          let cur: HTMLElement | null = newRowEl;
          while (cur && cur !== scrollEl) {
            offsetInScrollEl += cur.offsetTop;
            cur = cur.offsetParent as HTMLElement | null;
          }
          scrollEl.scrollTop = offsetInScrollEl - anchorRowEl.offsetFromScrollTop;
        }
      }
    };
    restoreScrollPosition();
    const seqRoot = seqContainer.querySelector<HTMLElement>(".molbio-seq-root");
    if (seqRoot) {
      for (let pass = 0; pass < 4; pass++) {
        const detail = { now: true, changed: false };
        seqRoot.dispatchEvent(new CustomEvent("molbio:materialize-visible-rows", { detail }));
        if (!detail.changed) break;
        restoreScrollPosition();
      }
    }
    if (restoreSequenceFocus && (document.activeElement === document.body || document.activeElement === previousFocusRoot)) {
      focusSequenceEditorRoot();
    }
  }

  // Listen for bookmark-remove events from rendered flags.
  seqContainer.addEventListener("molbio-bookmark-remove", ((e: Event) => {
    const detail = (e as CustomEvent<{ pos: number; name: string }>).detail;
    // Snapshot mtime at the click moment so rapid
    // remove-clicks can't clobber each other, and external rewrites
    // surface as a retry prompt instead of being silently overwritten.
    const expectedMtime = plasmidFile.stat.mtime;
    safeProcessFrontMatter(
      app,
      plasmidFile,
      (fm) => {
        if (Array.isArray(fm.bookmarks)) {
          fm.bookmarks = (fm.bookmarks as Array<{ pos: number; name: string }>)
            .filter((bm) => !(bm.pos === detail.pos && bm.name === detail.name));
        }
      },
      { expectedMtime },
    ).catch((err) => {
      if (err instanceof SafeProcessConflictError) {
        notify.warn("Plasmid note changed externally — please retry the bookmark remove.");
      }
      /* otherwise non-fatal */
    });
  }));

  // Sync annotation panel active row when a feature is selected or revealed.
  const onFeatureEvent = ((e: Event) => {
    const detail = (e as CustomEvent).detail;
    const feat = detail?.feature || detail;
    const name = typeof feat === "string" ? feat : feat?.name;
    if (name && annotationPanel && (annotationPanel.el as any)._setActiveRow) {
      (annotationPanel.el as any)._setActiveRow(typeof feat === "object" && feat ? feat : name, detail?.yamlIndex);
    }
    if (typeof feat === "object" && feat) {
      syncPanelSelection(feat);
    }
  }) as EventListener;
  seqContainer.addEventListener("molbio-select-feature", onFeatureEvent);
  seqContainer.addEventListener("molbio-reveal-feature", onFeatureEvent);

  seqContainer.addEventListener("molbio-select-restriction-site", ((e: Event) => {
    const detail = (e as CustomEvent<{ enzyme?: string; restrictId?: string }>).detail;
    if (!detail?.enzyme || !plasmidFile || !plasmid.sequence) return;
    (annotationPanel?.el as unknown as {
      _setActiveRow?: (feature: Feature | string | null) => void;
    })._setActiveRow?.(null);
    const targetFile = plasmidFile;
    const targetPlasmid = plasmid;
    const preselectedEnzyme = detail.enzyme;
    const preselectedRestrictId = detail.restrictId;
    void import("./digest-modal")
      .then(({ DigestModal }) => {
        new DigestModal({
          app,
          file: targetFile,
          plasmid: targetPlasmid,
          preselectedEnzyme,
          preselectedRestrictId,
        }).open();
      })
      .catch((error) => notify.error("Open restriction digest", error));
  }));

  seqContainer.addEventListener("molbio-select-primer-binding", ((e: Event) => {
    const detail = (e as CustomEvent<{ primerName?: string }>).detail;
    if (!detail?.primerName) return;
    const initialQuery = detail.primerName;
    void import("./primer-library-modal")
      .then(({ PrimerLibraryModal }) => {
        new PrimerLibraryModal(app, { initialQuery }).open();
      })
      .catch((error) => notify.error("Open primer library", error));
  }));

  seqContainer.addEventListener("molbio-annotation-create-new", (() => {
    if (!plasmidFile || !plasmid) return;
    const layout = currentLayout;
    const absolute = (offset: number): number => rangeOffsetToAbsolutePosition(
      offset, layout!.rangeStart, layout!.plasmid.length,
      layout!.plasmid.topology === "circular" && layout!.rangeStart > layout!.rangeEnd,
    );
    const tail = layout?.totalBases === layout?.plasmid.length ? persistedSelection?.wrapTail : null;
    const range = persistedSelection && layout
      ? {
          start: absolute(Math.min(persistedSelection.start, persistedSelection.end)),
          end: absolute(tail?.hi ?? Math.max(persistedSelection.start, persistedSelection.end)),
        }
      : { start: 1, end: plasmid.length };
    const targetFile = plasmidFile;
    const targetPlasmid = plasmid;
    void import("./create-feature-modal")
      .then(({ CreateFeatureFromSelectionModal }) => {
        new CreateFeatureFromSelectionModal({
          app,
          file: targetFile,
          plasmid: targetPlasmid,
          defaultStart: range.start,
          defaultEnd: range.end,
          onSaved: () => {},
          undoStack: sequenceUndoStack,
        }).open();
      })
      .catch((error) => notify.error("Create feature", error));
  }));

  seqContainer.addEventListener("molbio-annotation-auto-annotate", (() => {
    if (!plasmidFile) return;
    if (!plasmid.sequence) {
      notify.sequenceRequired("Auto-annotate");
      return;
    }
    const targetFile = plasmidFile;
    const targetPlasmid = plasmid;
    void import("./auto-annotate-modal")
      .then(({ AutoAnnotateModal }) => {
        new AutoAnnotateModal({ app, file: targetFile, plasmid: targetPlasmid }).open();
      })
      .catch((error) => notify.error("Open auto-annotate", error));
  }));

  const handoffListener = ((e: Event) => {
    const detail = (e as CustomEvent<SelectionHandoff>).detail;
    if (!plasmidFile) return;
    // Resolve the handoff into a container event; feature handoffs dispatch
    // through dispatchFeatureSequenceEvent, while restriction and primer
    // handoffs dispatch their own container events.
    const dispatch = resolveHandoff(detail, plasmid.features, plasmidFile.path);
    if (!dispatch) return;
    if (dispatch.event === "molbio-select-feature" || dispatch.event === "molbio-reveal-feature") {
      dispatchFeatureSequenceEvent(dispatch.detail.feature, dispatch.event, dispatch.detail.source);
    } else {
      seqContainer.dispatchEvent(
        new CustomEvent(dispatch.event, {
          detail: dispatch.detail,
          bubbles: false,
        }),
      );
    }
  }) as EventListener;
  document.addEventListener(MOLBIO_SELECTION_HANDOFF_EVENT, handoffListener);

  async function refreshReplay(entry: UndoEntry, scrollTop: number) {
    await refreshPlasmid();
    // A view closed while the replay waited touches nothing, in this view or in another view of the file.
    if (mountLifecycle.disposed || !seqWrapper.isConnected) return;
    const caret = replayCaret(entry);
    if (caret) {
      // The caret from before the undo must not survive a refresh that wins the race, and the other views of this
      // file must drop the selection they took from the edit (a base typed there would replace one the person never picked).
      persistedSelection = null;
      if (plasmidFile) dispatchSelectionHandoff({ kind: "clear", source: "sequence", filePath: plasmidFile.path });
      pendingSelectionAbs = { start: caret, end: caret, anchor: caret, kind: "cursor" };
      pendingSelectionGeneration = sequenceRefreshGeneration;
      pendingSelectionRevision = plasmidRevision;
    }
    await rerender(true, scrollTop);
    focusSequenceEditorRoot();
  }

  // ── Undo/redo keyboard shortcuts (Ctrl/Cmd+Z / Ctrl/Cmd+Shift+Z) ────────
  seqContainer.setAttribute("tabindex", "0");
  seqContainer.addEventListener("keydown", (e: KeyboardEvent) => {
    if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "z") return;
    const file = plasmidFile;
    if (!file) return;
    e.preventDefault();
    queueSequenceHistory(file, e.shiftKey);
  });

  function queueSequenceHistory(file: TFile, redo: boolean): void {
    const scrollTop = findScrollRoot(seqContainer).scrollTop;
    const generation = keyboardEdit.generation;
    void queueUndoReplay(file, async () => {
      // A failed buffered key cannot turn its Undo into an Undo of an older edit.
      if (generation === keyboardEdit.generation) await replaySequenceEdit(file, scrollTop, redo);
    });
  }

  async function replaySequenceEdit(file: TFile, sequenceScrollTop: number, redo: boolean): Promise<void> {
    if (!redo) {
      // ── Undo ───────────────────────────────────────────────────────────
      const entry = sequenceUndoStack.popUndo(file.path);
      if (!entry) return;
      let currentSnapshot = "";
      let sourceBeforeUndo = "";
      let sourceAfterUndo = "";
      const target = parsePlasmidBlock(entry.snapshot);
      try {
        await processNoteTextWithActivity(app, file, (src) => {
          sourceBeforeUndo = src;
          try {
            currentSnapshot = extractPlasmidBlockBody(src);
          } catch {
            throw new UndoSourceDriftError();
          }
          assertUndoEntryCurrent(entry, currentSnapshot);
          let nextSource = replacePlasmidBlockBody(src, entry.snapshot);
          if (target.ok && plasmidBlockSequenceChanged(currentSnapshot, entry.snapshot)) nextSource = updateOutputLengthLineInSource(nextSource, target.plasmid.sequence?.length ?? target.plasmid.length);
          nextSource = restoreUndoSequenceAnchors(entry, src, nextSource);
          sourceAfterUndo = nextSource;
          return { source: nextSource, value: currentSnapshot };
        }, { action: "edit", detail: `Undo: ${entry.description}`, by: "user" }, { undoEntry: entry, onUndoWarning: (message) => { notify.warn(message); } });
      } catch (error) {
        if (error instanceof UndoSourceDriftError) {
          sequenceUndoStack.clear(file.path);
          notify.warn("Undo/redo history cleared because the plasmid changed after the recorded edit. The current file was left unchanged.");
        } else {
          sequenceUndoStack.pushUndoOnly(file.path, entry);
          if (error instanceof UnsavedEditorEditsError) notify.warn(error.message);
          else notify.error("Undo", error);
        }
        return;
      }
      sequenceUndoStack.pushRedo(file.path, inverseUndoEntry(entry, currentSnapshot, sourceBeforeUndo, sourceAfterUndo, replayEntryPins(app, file.path, entry, currentSnapshot)));
      if (target.ok) notify.edits([], file.path, target.plasmid, true);
      if (plasmidFile === file) await refreshReplay(entry, sequenceScrollTop);
      notify.ok(`Undid: ${entry.description}`);
    } else {
      // ── Redo ───────────────────────────────────────────────────────────
      const entry = sequenceUndoStack.popRedo(file.path);
      if (!entry) return;
      let currentSnapshot = "";
      let sourceBeforeRedo = "";
      let sourceAfterRedo = "";
      try {
        await processNoteTextWithActivity(app, file, (src) => {
          sourceBeforeRedo = src;
          try {
            currentSnapshot = extractPlasmidBlockBody(src);
          } catch {
            throw new UndoSourceDriftError();
          }
          assertUndoEntryCurrent(entry, currentSnapshot);
          let nextSource = replacePlasmidBlockBody(src, entry.snapshot);
          const target = parsePlasmidBlock(entry.snapshot);
          if (target.ok && plasmidBlockSequenceChanged(currentSnapshot, entry.snapshot)) nextSource = updateOutputLengthLineInSource(nextSource, target.plasmid.sequence?.length ?? target.plasmid.length);
          nextSource = restoreUndoSequenceAnchors(entry, src, nextSource);
          sourceAfterRedo = nextSource;
          return { source: nextSource, value: currentSnapshot };
        }, { action: "edit", detail: `Redo: ${entry.description}`, by: "user" }, { undoEntry: entry, onUndoWarning: (message) => { notify.warn(message); } });
      } catch (error) {
        if (error instanceof UndoSourceDriftError) {
          sequenceUndoStack.clear(file.path);
          notify.warn("Undo/redo history cleared because the plasmid changed after the recorded edit. The current file was left unchanged.");
        } else {
          sequenceUndoStack.pushRedo(file.path, entry);
          if (error instanceof UnsavedEditorEditsError) notify.warn(error.message);
          else notify.error("Redo", error);
        }
        return;
      }
      sequenceUndoStack.pushUndoOnly(file.path, inverseUndoEntry(entry, currentSnapshot, sourceBeforeRedo, sourceAfterRedo, replayEntryPins(app, file.path, entry, currentSnapshot)));
      { const redone = parsePlasmidBlock(entry.snapshot); if (redone.ok) notify.edits([], file.path, redone.plasmid, true); } // As undo
      if (plasmidFile === file) await refreshReplay(entry, sequenceScrollTop);
      notify.ok(`Redid: ${entry.description}`);
    }
  }

  // Coalesce metadata bursts and serialize reads so an older cachedRead cannot
  // win a race against a newer file state. Hidden mounts remember that they
  // are stale and refresh only when they become visible again.
  let refreshDrain: Promise<void> | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let primerRefreshGeneration = 0;
  mountLifecycle.add(() => { if (refreshTimer !== null) clearTimeout(refreshTimer); });
  mountLifecycle.add(() => { primerRefreshGeneration++; });

  async function refreshPrimerOverlay(): Promise<void> {
    const generation = ++primerRefreshGeneration;
    const currentFile = findPrimerLibraryFile(app);
    let nextDoc: PrimerLibraryDoc | null = null;
    let nextPath = "";
    let nextMtime = 0;
    let nextContentHash = "";
    if (currentFile) {
      try {
        const content = await app.vault.cachedRead(currentFile);
        nextPath = currentFile.path;
        nextMtime = "stat" in currentFile
          ? (currentFile as { stat: { mtime: number } }).stat.mtime
          : 0;
        nextContentHash = djb2Hash(content);
        const parseKey = makePrimerLibraryParseCacheKey(nextContentHash, nextMtime, nextPath);
        nextDoc = getCachedPrimerLibraryParse(parseKey) ?? parsePrimerLibrary(content);
        setCachedPrimerLibraryParse(parseKey, nextDoc);
      } catch {
        nextDoc = null;
      }
    }
    if (mountLifecycle.disposed || generation !== primerRefreshGeneration) return;
    primerLibraryFile = currentFile;
    primerLibraryPath = nextPath;
    primerLibraryContentHash = nextContentHash;
    primerDocForScan = nextDoc;
    primerBindings = scanPrimerBindingsFor(plasmid);
    liveOpts.primerBindings = primerBindings;
    if (leafIsHidden) {
      pendingHiddenRefresh = true;
      return;
    }
    await rerender();
  }
  function queueVaultRefresh(): void {
    pendingHiddenRefresh = true;
    // The edit callback re-reads the authoritative note and installs its caret.
    // Metadata often follows that render; it is a notification, not new DNA.
    if (mountLifecycle.disposed || leafIsHidden || refreshDrain || pendingSequenceKeys || sequenceEditsInFlight > 0) return;
    if (refreshTimer !== null) clearTimeout(refreshTimer);
    const drain = (): void => {
      refreshTimer = null;
      if (mountLifecycle.disposed || leafIsHidden || pendingSequenceKeys || sequenceEditsInFlight > 0) return;
      refreshDrain = (async () => {
        // Hidden tabs release their rows. An unchanged source still needs a
        // renderer when the tab becomes visible again.
        let changed = !cleanupRender;
        while (pendingHiddenRefresh && !mountLifecycle.disposed && !leafIsHidden) {
          pendingHiddenRefresh = false;
          if (!plasmidFile) break;
          const source = await app.vault.read(plasmidFile);
          if (computeVaultRevision(source) === plasmidRevision) continue;
          await refreshPlasmid();
          changed = true;
        }
        if (changed && !mountLifecycle.disposed && !leafIsHidden) await rerender();
      })().catch(error => console.warn("[molbio] Sequence refresh failed:", error)).finally(() => {
        refreshDrain = null;
        if (pendingHiddenRefresh && !mountLifecycle.disposed && !leafIsHidden) queueVaultRefresh();
      });
    };
    // Revealing a retained host must restore its rows before the next frame.
    if (!cleanupRender) drain();
    else refreshTimer = setTimeout(drain, 48);
  }

  // Re-render when the plasmid note's metadata (frontmatter) changes.
  // Also refresh the in-memory plasmid from vault to pick up CRUD edits.
  const primerLibraryNeedsRefresh = (file: TFile): boolean => {
    const currentLibrary = findPrimerLibraryFile(app);
    return file === primerLibraryFile || file === currentLibrary || file.path === primerLibraryPath;
  };
  const refreshPrimerLibraryFor = (file: TFile): void => {
    if (!primerLibraryNeedsRefresh(file)) return;
    void refreshPrimerOverlay().catch(error => console.warn("[molbio] Primer overlay refresh failed:", error));
  };
  const metaCacheRef = app.metadataCache.on("changed", (file) => {
    if (file === plasmidFile) queueVaultRefresh();
    refreshPrimerLibraryFor(file);
  });
  const metaCacheDeletedRef = app.metadataCache.on("deleted", (file) => refreshPrimerLibraryFor(file));
  mountLifecycle.add(() => app.metadataCache.offref(metaCacheRef));
  mountLifecycle.add(() => app.metadataCache.offref(metaCacheDeletedRef));
  // Hidden tabs release row DOM but retain editing state. Mode switches can
  // hide/show a presentation root without any workspace event or leaf-class
  // change, so a ResizeObserver also drives this same idempotent transition.
  // Observe the host (not the rows we remove): its width becomes non-zero even
  // when its sequence body is empty. IntersectionObserver can miss display:none.
  const myLeafEl = el.closest<HTMLElement>(".workspace-leaf");
  let lastVisibleScroll: { root: HTMLElement; top: number } | null = null;
  // ResizeObserver runs after display:none has already made scrollTop read 0.
  // Capture scrolls from the block or its ancestor scrollport while visible;
  // ignore late events caused by hiding or removing the row DOM.
  const scrollEventRoot = myLeafEl ?? el.ownerDocument;
  const rememberVisibleScroll = (event: Event): void => {
    if (leafIsHidden) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || (target !== seqContainer && !target.contains(seqContainer))) return;
    const root = findScrollRoot(seqContainer);
    if (target !== root) return;
    const top = root.scrollTop;
    // A display:none transition clamps scrollTop to 0 before ResizeObserver runs;
    // only check explicit hidden styles at scrollTop 0 to avoid per-scroll style walks.
    if (top === 0 && isSequenceHostExplicitlyHidden(el)) return;
    lastVisibleScroll = { root, top };
  };
  scrollEventRoot.addEventListener("scroll", rememberVisibleScroll, { capture: true, passive: true });
  mountLifecycle.add(() => scrollEventRoot.removeEventListener("scroll", rememberVisibleScroll, true));
  const syncTabVisibility = (): void => {
    if (mountLifecycle.disposed || !el.isConnected) return;
    // mod-active describes focus: another split can be active while these
    // rows remain visible. Only explicit hidden CSS releases the renderer.
    const nowHidden = isSequenceHostExplicitlyHidden(el);
    if (nowHidden && !leafIsHidden) {
      captureMaterializedSelection();
      const scrollRoot = findScrollRoot(seqContainer);
      const visibleScroll = isSequenceHostExplicitlyHidden(el) ? lastVisibleScroll : null;
      hiddenScrollRoot = visibleScroll?.root ?? scrollRoot;
      hiddenScrollTop = visibleScroll?.top ?? scrollRoot.scrollTop;
      leafIsHidden = true;
      ++rerenderToken;
      cleanupRender?.();
      cleanupRender = undefined;
      chipCallbacks = null;
      seqContainer.empty();
    } else if (!nowHidden && leafIsHidden) {
      leafIsHidden = false;
      if (!initialRenderReady) return;
      // Mounts made while this mode was hidden could not yet be deduplicated.
      runVisibilityDedup();
      if (pendingHiddenRefresh) queueVaultRefresh();
      else requestRerender();
    }
  };
  const leafChangeRef = app.workspace.on("active-leaf-change", () => syncTabVisibility());
  mountLifecycle.add(() => app.workspace.offref(leafChangeRef));
  const layoutChangeRef = app.workspace.on("layout-change", () => syncTabVisibility());
  mountLifecycle.add(() => app.workspace.offref(layoutChangeRef));
  // Leaf classes can also change actual display rules between workspace
  // events. Recheck visibility without treating focus as a hiding signal.
  if (myLeafEl) mountLifecycle.add(observeSequenceTabClass(myLeafEl, syncTabVisibility));

  // Clean up listener when the block is removed from the DOM.
  // Observe the nearest meaningful container (not document.body with subtree)
  // to avoid firing on every global DOM mutation in Obsidian.
  const observeTarget = el.closest(".cm-content, .markdown-rendered, .markdown-preview-section") ?? el.parentElement ?? document.body;
  const observer = new MutationObserver(() => {
    if (!observeTarget.contains(el)) {
      mountLifecycle.dispose();
    }
  });
  observer.observe(observeTarget, { childList: true, subtree: true });
  mountLifecycle.add(() => observer.disconnect());
  mountLifecycle.add(() => document.removeEventListener(MOLBIO_SELECTION_HANDOFF_EVENT, handoffListener));

  // ── 8. Inject controls above the sequence ───────────────────────────────
  // Use getLayout() so that even initial load can go via the worker.
  pendingInitialLayout = await getLayout(plasmid, liveOpts);
  if (mountLifecycle.disposed || !seqWrapper.isConnected) return;
  const initialControlSeq = pendingInitialLayout
    .rows
    .map((row) => row.bases)
    .join("");
  searchBarHandle = attachSearchBar(controlsStack, seqContainer, initialControlSeq, undefined, { getLayout: () => currentLayout ?? pendingInitialLayout, circular: pendingInitialLayout.plasmid.topology === "circular" && initialControlSeq.length === pendingInitialLayout.plasmid.length });
  jumpDatalistUpdater = attachJumpInput(controlsStack, seqContainer, liveOpts, plasmid);
  // Pass updateTrackVisibility so the Frame dropdown
  // keeps `data-active-tracks~="translation"` in sync — otherwise selecting
  // a frame other than "None" leaves the pre-built `.molbio-seq-translation`
  // DOM hidden by CSS even though `liveOpts.translation` is set.
  attachFrameSelector(controlsStack, liveOpts, options, requestRerender, frameChipsRef, updateTrackVisibility, persistChipState);
  attachTrackChips(controlsStack, liveOpts, liveOpts, requestRerender, frameChipsRef, miniMapEnabled, (active) => {
    miniMapEnabled = active;
  }, (active) => {
    annotationPanelVisible = active;
    annotationPanel?.setVisible(active);
  }, liveRenderOpts, persistChipState,
  // CSS-only track visibility handler (complement, gc, minimap).
  updateTrackVisibility,
  // Snapshot visible selection immediately before zoom-triggered rerenders.
  captureMaterializedSelection,
  // Partial chip-track refresh — chip handlers call these instead
  // of rerender() when only DOM elements (not layout data) need to change.
  // The factory returns Promise<LinearLayout> via getLayout().
  () => chipCallbacks,
  () => getLayout(plasmid, liveOpts),
  () => currentLayout);

  controlsStack.appendChild(featurelessCallout);
  controlsStack.appendChild(actionBarHost);

  // ── 9. Create annotation panel once ───────────────────────────
  // The panel element is created here and appended to seqWrapper permanently.
  // rerender() will call annotationPanel.update() to refresh rows only.
  annotationPanel = buildAnnotationPanel(displayFeatures(plasmid), seqContainer, annotationPanelVisible, app, () => {
    annotationPanelVisible = false;
    el.querySelectorAll<HTMLElement>(".molbio-seq-track-chip").forEach((chip) => {
      if (chip.textContent === "Annotations") {
        chip.classList.remove("is-active");
        chip.setAttribute("aria-pressed", "false");
        chip.setAttribute("aria-expanded", "false");
      }
    });
  }, () => currentLayout?.plasmid.features ?? plasmid.features);
  mountLifecycle.add(() => annotationPanel?.destroy());
  mountLifecycle.add(() => scrollRootCache.delete(seqContainer));
  seqWrapper.appendChild(annotationPanel.el);
  el.querySelectorAll<HTMLElement>('[data-sequence-track="annotations"]').forEach((chip) => {
    chip.setAttribute("aria-controls", annotationPanel.el.id);
    chip.setAttribute("aria-expanded", String(annotationPanelVisible));
  });

  // ── 10. Initial render ────────────────────────────────────────────────────
  syncTabVisibility();
  initialRenderReady = true;
  requestRerender();
  if (typeof ResizeObserver !== "undefined") {
    // Applied a frame later: emptying or refilling the rows inside the callback resizes the observed
    // block, which would end the delivery with undelivered notifications.
    let visibilityRaf = 0;
    const visibilityWindow = el.ownerDocument.defaultView ?? window;
    const visibilityObserver = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!leafIsHidden && rect && rect.width > 0 && rect.height > 0) return;
      if (visibilityRaf !== 0) return;
      visibilityRaf = visibilityWindow.requestAnimationFrame(() => {
        visibilityRaf = 0;
        syncTabVisibility();
      });
    });
    visibilityObserver.observe(el);
    mountLifecycle.add(() => {
      visibilityObserver.disconnect();
      if (visibilityRaf !== 0) visibilityWindow.cancelAnimationFrame(visibilityRaf);
      visibilityRaf = 0;
    });
  }

  // Resolve duplicate mounts only after this mount owns all of its cleanup
  // resources. Scheduling before the async initial layout allowed a losing
  // wrapper to be detached and then finish setup into stale DOM.
  scheduleVisibilityDedup();
}

/** Mutable ref object shared between the frame selector and track chips. */
export interface FrameChipsRef {
  setTranslationChipActive: ((active: boolean) => void) | null;
  setSixFrameChipActive?: ((active: boolean) => void) | null;
}

// ────────────────────────────────────────────────────────────────────────────
// IUPAC degenerate code expansion
// ────────────────────────────────────────────────────────────────────────────

/**
 * Expand IUPAC degenerate nucleotide codes in a regex pattern string.
 * Only expands standalone letter occurrences that are NOT already inside
 * a character class bracket (e.g. [AG] is left untouched).
 *
 * Codes expanded (case-insensitive):
 *   R -> [AG]   Y -> [CT]   S -> [GC]   W -> [AT]   K -> [GT]   M -> [AC]
 *   B -> [CGT]  D -> [AGT]  H -> [ACT]  V -> [ACG]  N -> [ACGT]
 */
function expandIUPAC(pattern: string): string {
  const IUPAC: Record<string, string> = {
    R: "[AG]", Y: "[CT]", S: "[GC]", W: "[AT]", K: "[GT]", M: "[AC]",
    B: "[CGT]", D: "[AGT]", H: "[ACT]", V: "[ACG]", N: "[ACGT]",
  };
  // Walk the pattern character by character, skipping content inside [...] brackets.
  let result = "";
  let inBracket = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\" && i + 1 < pattern.length) {
      result += ch + pattern[++i];
    } else if (ch === "[" && !inBracket) {
      inBracket = true;
      result += ch;
    } else if (ch === "]" && inBracket) {
      inBracket = false;
      result += ch;
    } else if (!inBracket && IUPAC[ch.toUpperCase()]) {
      result += IUPAC[ch.toUpperCase()];
    } else {
      result += ch;
    }
  }
  return result;
}

// ────────────────────────────────────────────────────────────────────────────
// Search bar
// ────────────────────────────────────────────────────────────────────────────

/** A single unmarked line can be a feature name ("2 kb"). Only recognize
 * bare numbered bases when successive rows establish their coordinates. */
function pastedSearchRecord(raw: string): { sequence: string } | { error: string } | null {
  const lines = raw.trim().split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
  const fasta = lines[0]?.startsWith(">");
  const header = lines.length > 1 && /^(?:ORIGIN|SQ)(?:\s|$)/i.test(lines[0]);
  const body = (fasta || header ? lines.slice(1) : lines).filter(line => !(fasta && line.startsWith(";")));
  const rows = body.at(-1) === "//" ? body.slice(0, -1) : body;
  const numbered = rows.map(line => line.match(/^(\d+)[ \t]+([ACGTNRYSWKMBDHVU.-]+(?:[ \t]+[ACGTNRYSWKMBDHVU.-]+)*)$/i));
  if (!fasta && !header && (rows.length < 2 || !numbered.every(Boolean))) return null;
  if (body.some(line => /^(?:>|(?:LOCUS|ORIGIN|SQ)(?:\s|$))/i.test(line))) return { error: "Paste one sequence at a time." };
  let next: number | undefined;
  for (const row of numbered) {
    if (!row) { next = undefined; continue; }
    const position = Number(row[1]);
    if (next !== undefined && position !== next) return { error: "Paste consecutive sequence rows." };
    next = position + row[2].replace(/\s/g, "").length;
  }
  const cleaned = cleanPastedDna(body.join("\n"));
  if (cleaned.extraRecord) return { error: "Paste one sequence at a time." };
  if (cleaned.strayDigits || !/^[ACGTNRYSWKMBDHVacgtnryswkmbdhv]+$/.test(cleaned.sequence)) {
    return { error: "Paste a record with DNA bases." };
  }
  return { sequence: cleaned.sequence };
}

/**
 * Build and prepend a search bar into the container. The search bar sits above
 * the .molbio-seq-root element that renderLinearSequence just inserted.
 *
 * Returns a handle with:
 *   - `setRangeSeq`  — update the underlying sequence data after a re-render
 *   - `reattach`     — re-insert the bar DOM element (needed because
 *                      renderLinearSequence clears the container on each rerender)
 *
 * @param container  - The outermost element passed to renderSequenceBlock.
 * @param initialRangeSeq - The initial full displayed sequence (top-strand,
 *                     upper-case), concatenated from all rows.
 * @param onHighlightsChanged - Optional callback invoked whenever the highlight
 *                     state changes; receives match-range payloads so the caller
 *                     can replay them to the new root.
 */
export function attachSearchBar(
  host: HTMLElement,
  seqContainer: HTMLElement,
  initialRangeSeq: string,
  onHighlightsChanged?: (payload: { matchRanges: SearchRange[]; activeRange: SearchRange | null }) => void,
  /** `onStatusChange` runs after a search or a step has written the status text. */
  options: { circular?: boolean; getLayout?: () => LinearLayout | null; onStatusChange?: () => void } = {},
): { setRangeSeq: (seq: string, circular?: boolean) => void } {
  let circular = options.circular ?? false;
  /** Mutable ref updated by callers after each re-render. */
  const seqRef = { rangeSeq: initialRangeSeq };
  let cachedRangeSeqSource = "";
  let cachedRangeSeqUpper = "";
  function getUpperRangeSeq(): string {
    if (seqRef.rangeSeq !== cachedRangeSeqSource) {
      cachedRangeSeqSource = seqRef.rangeSeq;
      cachedRangeSeqUpper = seqRef.rangeSeq.toUpperCase();
    }
    return cachedRangeSeqUpper;
  }
  // ── Build search bar DOM ─────────────────────────────────────────────────
  const bar = document.createElement("div");
  bar.className = "molbio-seq-search-bar";

  const input = document.createElement("input");
  input.type = "text";
  // Short enough for the field's 60 px floor; its label names what it searches.
  input.placeholder = "Find";
  input.className = "molbio-seq-search-input";
  input.setAttribute("spellcheck", "false");
  input.setAttribute("autocomplete", "off");
  input.setAttribute("autocorrect", "off");
  input.setAttribute("autocapitalize", "off");
  const searchInputLabel = createHiddenSequenceControlLabel(bar, "search-input", "Search sequence, features or enzymes");
  input.setAttribute("aria-labelledby", searchInputLabel.id);

  // ── Regex toggle button ───────────────────────────────────────────────────
  const regexBtn = document.createElement("button");
  regexBtn.type = "button";
  regexBtn.textContent = ".*";
  regexBtn.className = "molbio-seq-regex-btn";
  const regexLabel = createHiddenSequenceControlLabel(regexBtn, "regex-toggle", "Turn regex sequence search on");
  regexBtn.setAttribute("aria-labelledby", regexLabel.id);
  setPassiveSequenceControlDescription(regexBtn, "Regex searches the top strand only; IUPAC codes are expanded");
  regexBtn.setAttribute("aria-pressed", "false");

  const countSpan = document.createElement("span");
  countSpan.className = "molbio-seq-search-count";
  countSpan.id = nextSequenceControlLabelId("search-status");
  countSpan.setAttribute("role", "status");
  countSpan.setAttribute("aria-live", "polite");
  input.setAttribute("aria-describedby", countSpan.id);

  const prevBtn = document.createElement("button");
  prevBtn.type = "button";
  prevBtn.textContent = "\u25C4"; // ◄
  prevBtn.className = "molbio-seq-search-nav-btn molbio-seq-search-nav-prev";
  const prevLabel = createHiddenSequenceControlLabel(prevBtn, "search-prev", "Previous match");
  prevBtn.setAttribute("aria-labelledby", prevLabel.id);
  setPassiveSequenceControlDescription(prevBtn, "Previous match; Shift Enter");

  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.textContent = "\u25BA"; // ►
  nextBtn.className = "molbio-seq-search-nav-btn molbio-seq-search-nav-next";
  const nextLabel = createHiddenSequenceControlLabel(nextBtn, "search-next", "Next match");
  nextBtn.setAttribute("aria-labelledby", nextLabel.id);
  setPassiveSequenceControlDescription(nextBtn, "Next match; Enter");

  // ── Navigation arrows (grouped) ───────────────────────────────────────────
  const navGroup = document.createElement("div");
  navGroup.className = "molbio-seq-search-nav";
  navGroup.setAttribute("role", "group");
  const navLabel = createHiddenSequenceControlLabel(navGroup, "search-nav", "Search match navigation");
  navGroup.setAttribute("aria-labelledby", navLabel.id);
  navGroup.appendChild(prevBtn);
  navGroup.appendChild(nextBtn);

  bar.appendChild(input);
  bar.appendChild(regexBtn);
  bar.appendChild(navGroup);
  bar.appendChild(countSpan);

  host.appendChild(bar);

  // ── State ────────────────────────────────────────────────────────────────
  type Match = SearchRange & { name?: string; kind?: "feature" | "site"; strand?: CompatibleDnaHit["strand"] };
  let matches: Match[] = [];
  let highlightRanges: SearchRange[] = [];
  let activeIdx = -1;
  // Typing previews a feature; the first Enter confirms it before stepping.
  let featurePending = false;
  /** Whether regex mode is active (not persistent across reloads). */
  let regexMode = false;
  function updateHighlightSets(allRanges: readonly SearchRange[], nextActiveIdx: number): void {
    const activeRange = nextActiveIdx >= 0 && nextActiveIdx < allRanges.length
      ? allRanges[nextActiveIdx]
      : null;
    if (onHighlightsChanged) {
      const nextMatchRanges = allRanges.length === 0
        ? []
        : allRanges.filter((_, idx) => idx !== nextActiveIdx);
      onHighlightsChanged({ matchRanges: nextMatchRanges, activeRange });
    }
    const detail: {
      allRanges: readonly SearchRange[];
      activeIndex: number;
      activeRange: SearchRange | null;
      matchRanges: SearchRange[];
    } = {
      allRanges,
      activeIndex: nextActiveIdx,
      activeRange,
      matchRanges: [],
    };
    if (allRanges.length > 0) {
      let cachedMatchRanges: SearchRange[] | null = null;
      Object.defineProperty(detail, "matchRanges", {
        enumerable: true,
        configurable: true,
        get() {
          if (!cachedMatchRanges) {
            cachedMatchRanges = allRanges.filter((_, idx) => idx !== nextActiveIdx);
          }
          return cachedMatchRanges;
        },
      });
    }
    seqContainer.querySelector(".molbio-seq-root")?.dispatchEvent(
      new CustomEvent("molbio-search-highlights-changed", {
        detail,
        bubbles: false,
      }),
    );
  }

  // ── Helper: select the active match and show it ──────────────────────────
  // Select the active match so Copy, Translate, and + Feature act on it
  // rather than a stale prior selection.
  function followActive(): void {
    if (activeIdx < 0 || activeIdx >= matches.length) return;
    const match = matches[activeIdx];
    if (seqContainer.querySelector(".molbio-seq-root")) {
      seqContainer.dispatchEvent(
        new CustomEvent("molbio-select-range", {
          detail: match.end < match.start
            ? { start: match.start, end: seqRef.rangeSeq.length - 1, wrapTail: { lo: 0, hi: match.end }, reveal: false }
            : { start: match.start, end: match.end, reveal: false },
          bubbles: false,
        }),
      );
    }
    scrollToActive();
  }

  // ── Helper: scroll active match into view ────────────────────────────────
  function scrollToActive(): void {
    if (activeIdx < 0 || activeIdx >= matches.length) return;
    const firstOff = matches[activeIdx].start;
    // Prefer dispatching molbio-scroll-to-offset when the renderer is active,
    // as revealOffset uses row geometry caches to avoid forced synchronous layout.
    // In both standalone view and Workbench, renderLinearSequence mounts .molbio-seq-root
    // and listens to molbio-scroll-to-offset.
    const hasRenderer = Boolean(seqContainer.querySelector(".molbio-seq-root"));
    if (hasRenderer) {
      seqContainer.dispatchEvent(
        new CustomEvent<number>("molbio-scroll-to-offset", {
          detail: firstOff,
          bubbles: false,
        }),
      );
      return;
    }
    const span = seqContainer.querySelector<HTMLElement>(
      `.molbio-seq-base-char:not(.molbio-seq-complement-char)[data-range-offset="${firstOff}"]`,
    );
    if (span) {
      const scrollEl = findScrollRoot(seqContainer);
      const scrollRect = scrollEl.getBoundingClientRect();
      const targetRect = span.getBoundingClientRect();
      scrollEl.scrollTop += (targetRect.top + targetRect.height / 2) - (scrollRect.top + scrollRect.height / 2);
    } else {
      seqContainer.dispatchEvent(
        new CustomEvent<number>("molbio-scroll-to-offset", {
          detail: firstOff,
          bubbles: false,
        }),
      );
    }
  }

  // ── Helper: update count label and button states ──────────────────────────
  function updateCountLabel(): void {
    if (matches.length === 0) {
      countSpan.textContent = regexMode ? "No matches (top strand only)." : "No matches.";
    } else {
      countSpan.textContent = `${activeIdx + 1} of ${matches.length}${regexMode ? " (top strand only)" : ""}`;
    }
    const active = matches[activeIdx];
    if (active?.strand) countSpan.textContent += active.strand === "both" ? " · both strands" : ` · ${active.strand} strand`;
    if (active?.name) countSpan.textContent = `${activeIdx + 1} of ${matches.length} · ${active.name} ${active.kind ?? "feature"}`;
    const hasMatches = matches.length > 0;
    setSearchNavEnabled(hasMatches);
  }

  function setSearchNavEnabled(hasMatches: boolean): void {
    prevBtn.disabled = !hasMatches;
    nextBtn.disabled = !hasMatches;
    setPassiveSequenceControlDescription(
      prevBtn,
      hasMatches ? `Previous match (${activeIdx + 1} of ${matches.length}); Shift Enter` : "Previous match (no matches)",
    );
    setPassiveSequenceControlDescription(
      nextBtn,
      hasMatches ? `Next match (${activeIdx + 1} of ${matches.length}); Enter` : "Next match (no matches)",
    );
  }

  // ── Core search logic — regex mode ───────────────────────────────────────
  function runSearchRegex(query: string, follow: boolean, keepMatch: Match | null): void {
    matches = [];
    activeIdx = -1;

    if (query.length === 0) {
      updateHighlightSets([], -1);
      countSpan.textContent = "";
      setSearchNavEnabled(false);
      return;
    }

    // Expand IUPAC codes before compiling.
    const expanded = expandIUPAC(query);

    let re: RegExp;
    try {
      re = new RegExp(expanded, "gi");
    } catch {
      // Invalid regex — show error state on the input and bail.
      updateHighlightSets([], -1);
      input.classList.add("molbio-seq-search-error");
      input.setAttribute("aria-invalid", "true");
      countSpan.textContent = "Invalid regex";
      setSearchNavEnabled(false);
      return;
    }

    // Remove error state (regex compiled successfully).
    input.classList.remove("molbio-seq-search-error");

    const seq = getUpperRangeSeq();

    // Collect all regex matches via exec loop.
    let m: RegExpExecArray | null;
    while ((m = re.exec(seq)) !== null) {
      const start = m.index;
      const len = m[0].length;
      if (len === 0) {
        // Zero-length match — advance to avoid infinite loop.
        re.lastIndex++;
        continue;
      }
      matches.push({ start, end: start + len - 1 });
    }

    settleActiveMatch(follow, keepMatch);
  }

  // ── Core search logic — literal mode ─────────────────────────────────────
  function runSearchLiteral(query: string, follow: boolean, keepMatch: Match | null): void {
    matches = [];
    activeIdx = -1;

    const compact = query.replace(/\s/g, "");
    const dna = /^[ACGTNRYSWKMBDHVacgtnryswkmbdhv]*$/.test(compact);
    const clean = dna ? compact.toUpperCase() : compact;
    if (follow) featurePending = !dna;
    const layout = options.getLayout?.();
    const term = query.trim().toLowerCase();
    const features: Match[] = [];
    const exactSites: Match[] = [];
    const namedSites: Match[] = [];
    if (term && layout) {
      for (const feature of layout.plasmid.features) {
        const exact = feature.name.toLowerCase() === term;
        if (!(dna ? exact : featureSearchText(feature).toLowerCase().includes(term))) continue;
        const span = absoluteSelectionToRangeOffsets(
          { start: feature.start, end: feature.end, anchor: feature.start },
          layout.rangeStart, layout.plasmid.length, layout.rangeStart > layout.rangeEnd,
        );
        if (span && span.start < seqRef.rangeSeq.length && span.end < seqRef.rangeSeq.length) {
          const match = { start: span.start, end: span.end, name: feature.name, kind: "feature" as const };
          if (exact) features.unshift(match); else features.push(match);
        }
      }
      // A cutter's name finds its recognition sites, whatever set the map
      // shows. A whole catalog name means that enzyme alone ("XhoI" is not
      // XhoII); otherwise, from three letters, the names it begins ("Eco"
      // finds EcoRI and EcoRV), in sequence order.
      const sequence = layout.plasmid.sequence;
      const whole = ALL_ENZYMES.find((enzyme) => enzyme.name.toLowerCase() === term);
      const enzymes = whole ? [whole]
        : !dna && term.length >= 3 ? ALL_ENZYMES.filter((enzyme) => enzyme.name.toLowerCase().startsWith(term)) : [];
      const topology = layout.plasmid.topology === "linear" ? "linear" : "circular";
      if (sequence) for (const enzyme of enzymes) {
        const exact = enzyme === whole;
        for (const site of getCachedRestrictionSites(sequence, [enzyme], topology)) {
          const { recognitionStart, recognitionEnd } = restrictionRecognitionSpan(site, layout.plasmid.length);
          const span = absoluteSelectionToRangeOffsets(
            { start: recognitionStart, end: recognitionEnd, anchor: recognitionStart },
            layout.rangeStart, layout.plasmid.length, layout.rangeStart > layout.rangeEnd,
          );
          if (span && span.start < seqRef.rangeSeq.length && span.end < seqRef.rangeSeq.length) {
            (exact ? exactSites : namedSites).push({ start: span.start, end: span.end, name: enzyme.name, kind: "site" });
          }
        }
      }
      namedSites.sort((a, b) => a.start - b.start);
    }

    if (dna && clean.length < 3 && features.length === 0 && exactSites.length === 0) {
      updateHighlightSets([], -1);
      countSpan.textContent = clean.length > 0 ? "Min 3 chars" : "";
      setSearchNavEnabled(false);
      return;
    }

    // Rank feature and enzyme name matches before IUPAC sequence hits so
    // queries like "KanR" surface the gene ahead of degenerate base matches.
    matches = [...exactSites, ...features,
      ...(dna && clean.length >= 3 ? findCompatibleDnaHits(getUpperRangeSeq(), clean, circular) : []), ...namedSites];

    settleActiveMatch(follow, keepMatch);
  }

  let lastSearchedQuery: string | null = null;
  let lastSearchedRegexMode: boolean | null = null;

  /**
   * Pick the active match. A search the reader runs selects the first match
   * and shows it. A rerun after the rows rebuild (an edit, undo, a reflow)
   * keeps the active match and the reader's place instead of scrolling back
   * to the first match.
   */
  function settleActiveMatch(follow: boolean, keepMatch: Match | null): void {
    highlightRanges = matches.map(({ start, end }) => ({ start, end }));
    if (matches.length > 0) {
      const kept = follow || keepMatch === null ? -1 : matches.findIndex((match) => match.start >= keepMatch.start);
      activeIdx = Math.max(0, kept, follow ? -1 : matches.findIndex((match) => match.start === keepMatch?.start && match.end === keepMatch.end));
    }
    if (follow && matches.length === 0 && lastSearchedQuery) {
      // "No matches." must not sit beside the last match, still selected.
      seqContainer.dispatchEvent(new CustomEvent("molbio-clear-selection", { bubbles: false }));
    } else if (follow) followActive();
    applyHighlights();
    updateCountLabel();
  }

  // ── Dispatch to the correct search implementation ─────────────────────────
  function runSearch(query: string, follow = true): void {
    highlightRanges = [];
    const keepMatch = activeIdx >= 0 ? matches[activeIdx] ?? null : null;
    if (follow) featurePending = false;
    lastSearchedQuery = query;
    lastSearchedRegexMode = regexMode;
    // Clear regex error state on each new search.
    input.classList.remove("molbio-seq-search-error");
    input.removeAttribute("aria-invalid");
    if (regexMode) {
      runSearchRegex(query, follow, keepMatch);
    } else {
      runSearchLiteral(query, follow, keepMatch);
    }
    options.onStatusChange?.();
  }

  const debouncedSearch = rafDebounce((query: string, follow: boolean) => {
    if (query !== lastSearchedQuery || regexMode !== lastSearchedRegexMode) {
      runSearch(query, follow);
    }
  });

  // ── Navigate to prev / next match ────────────────────────────────────────
  function navigateTo(idx: number): void {
    if (matches.length === 0) return;
    featurePending = false;
    activeIdx = ((idx % matches.length) + matches.length) % matches.length;
    followActive();
    applyHighlights();
    updateCountLabel();
    options.onStatusChange?.();
  }

  function applyHighlights(): void {
    updateHighlightSets(highlightRanges, activeIdx);
  }

  // ── Wire events ───────────────────────────────────────────────────────────
  input.addEventListener("input", (e: Event) => {
    // A Workbench refresh puts the query back with `detail.restoring`; that
    // rerun must not move the selection or the pane.
    const restoring = (e as CustomEvent<{ restoring?: boolean } | null>).detail?.restoring === true;
    debouncedSearch(input.value, !restoring);
  });

  input.addEventListener("paste", event => {
    if (regexMode) return;
    const raw = event.clipboardData?.getData("text/plain")?.trim();
    if (!raw) return;
    const record = pastedSearchRecord(raw);
    if (!record) return;
    event.preventDefault();
    if ("error" in record) { notify.warn(record.error); return; }
    input.setRangeText(record.sequence, input.selectionStart ?? 0, input.selectionEnd ?? input.value.length, "end");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  function step(backward: boolean, confirmFeature = false): void {
    if (lastSearchedQuery !== input.value || lastSearchedRegexMode !== regexMode) {
      runSearch(input.value);
      featurePending = false;
      if (backward) navigateTo(matches.length - 1);
      return;
    }
    navigateTo(confirmFeature && featurePending && !backward ? 0 : activeIdx + (backward ? -1 : 1));
  }

  input.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      step(e.shiftKey, true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      input.value = "";
      debouncedSearch("", true);
      runSearch("");
      seqContainer.querySelector<HTMLElement>(".molbio-seq-root")?.focus({ preventScroll: true });
    }
  });

  nextBtn.addEventListener("click", () => step(false));
  prevBtn.addEventListener("click", () => step(true));

  // ── Regex toggle ─────────────────────────────────────────────────────────
  regexBtn.addEventListener("click", () => {
    regexMode = !regexMode;
    regexBtn.classList.toggle("molbio-seq-regex-btn--active", regexMode);
    regexBtn.setAttribute("aria-pressed", String(regexMode));
    if (regexMode) {
      input.placeholder = "Regex";
      searchInputLabel.textContent = "Search sequence with regex pattern";
      regexLabel.textContent = "Turn regex sequence search off";
    } else {
      input.placeholder = "Find";
      searchInputLabel.textContent = "Search sequence, features or enzymes";
      regexLabel.textContent = "Turn regex sequence search on";
    }
    // Re-run search with updated mode.
    debouncedSearch(input.value, true);
    runSearch(input.value);
  });

  // Initialize button states.
  setSearchNavEnabled(false);

  return {
    setRangeSeq(seq: string, nextCircular = circular): void {
      circular = nextCircular;
      seqRef.rangeSeq = seq;
      // Re-run the current query against the new sequence data, in place.
      debouncedSearch(input.value, false);
      runSearch(input.value, false);
    },
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Frame selector dropdown
// ────────────────────────────────────────────────────────────────────────────

type TranslationOption = LinearLayoutOptions["translation"] | "none";

/**
 * Build and prepend a frame-selector <select> dropdown into the container.
 * The dropdown lets the user switch translation reading frame without editing YAML.
 * Changes update `liveOpts.translation` and call `rerender()`.
 *
 * @param frameChipsRef  Ref object for coordinating with the Translation chip.
 */
export function attachFrameSelector(
  host: HTMLElement,
  liveOpts: LinearLayoutOptions,
  initialOpts: LinearLayoutOptions,
  rerender: () => void,
  frameChipsRef: FrameChipsRef,
  /** Keep `data-active-tracks~="translation"` in sync with the dropdown. */
  onTrackVisibilityChange?: (track: string, active: boolean) => void,
  onPersist?: () => void,
): void {
  const wrapper = document.createElement("div");
  wrapper.className = "molbio-seq-frame-selector";

  const label = document.createElement("label");
  label.textContent = "Frame:";
  label.className = "molbio-seq-frame-selector-label";
  wrapper.appendChild(label);

  const select = document.createElement("select");
  select.className = "molbio-seq-frame-selector-select";
  const selectId = nextSequenceControlLabelId("translation-frame-select");
  select.id = selectId;
  label.htmlFor = selectId;

  const supportsCds = liveOpts.cdsTranslation === true || initialOpts.cdsTranslation === true;
  const frameOptions = translationModeOptions(supportsCds).map(([value, label]) => ({ value, label }));

  // Determine current value from merged live options. The YAML-only
  // initialOpts can be stale when saved state supplied the active frame.
  const currentTranslation: TranslationOption | "cds" =
    liveOpts.cdsTranslation && liveOpts.translation != null ? "cds" :
    normalizeTranslationOption(liveOpts.translation)
    ?? normalizeTranslationOption(initialOpts.translation)
    ?? "none";

  for (const opt of frameOptions) {
    const el = document.createElement("option");
    el.value = String(opt.value);
    el.textContent = opt.label;
    if (String(opt.value) === String(currentTranslation)) el.selected = true;
    select.appendChild(el);
  }

  select.addEventListener("change", () => {
    const v = select.value;
    let needsContentRefresh = true;
    if (v === "none" || v === "undefined") {
      liveOpts.translation = undefined;
      // Sync: inform the Translation chip it's off.
      frameChipsRef.setTranslationChipActive?.(false);
      frameChipsRef.setSixFrameChipActive?.(false);
      // Also remove "translation" from the
      // data-active-tracks CSS attribute so the AA strip actually hides.
      onTrackVisibilityChange?.("translation", false);
      // Translation rows are pre-built and CSS-gated, so hiding them is an
      // immediate attribute update without rebuilding sequence rows.
      needsContentRefresh = false;
    } else if (v === "cds" && supportsCds) {
      liveOpts.cdsTranslation = true;
      liveOpts.translation = 1;
      frameChipsRef.setTranslationChipActive?.(true);
      frameChipsRef.setSixFrameChipActive?.(false);
      onTrackVisibilityChange?.("translation", true);
    } else if (v === "3forward" || v === "6frame") {
      liveOpts.cdsTranslation = false;
      liveOpts.translation = v;
      frameChipsRef.setTranslationChipActive?.(true);
      frameChipsRef.setSixFrameChipActive?.(v === "6frame");
      // Ensure data-active-tracks~="translation" so
      // the pre-built `.molbio-seq-translation` DOM becomes visible.
      onTrackVisibilityChange?.("translation", true);
    } else {
      const n = parseInt(v, 10);
      if (n === 1 || n === 2 || n === 3 || n === -1 || n === -2 || n === -3) {
        liveOpts.cdsTranslation = false;
        liveOpts.translation = n;
        frameChipsRef.setTranslationChipActive?.(true);
        frameChipsRef.setSixFrameChipActive?.(false);
        // Same as above for explicit single frames.
        onTrackVisibilityChange?.("translation", true);
      }
    }
    onPersist?.();
    if (needsContentRefresh) rerender();
  });

  wrapper.appendChild(select);
  host.appendChild(wrapper);
}

// ────────────────────────────────────────────────────────────────────────────
// In-view track toggle chips
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build and prepend a row of toggle chip buttons for Complement, GC,
 * Translation, Restriction, and Mini-map tracks.
 */
export function attachTrackChips(
  host: HTMLElement,
  liveOpts: LinearLayoutOptions,
  initialOpts: LinearLayoutOptions,
  rerender: () => void,
  frameChipsRef: FrameChipsRef,
  miniMapInitiallyActive = false,
  onMiniMapToggle?: (active: boolean) => void,
  onAnnotationToggle?: (active: boolean) => void,
  liveRenderOpts?: { featureLayout: "track" | "inline" },
  onPersist?: () => void,
  /** CSS-only track visibility toggle (no rerender needed). */
  onTrackVisibilityChange?: (track: string, active: boolean) => void,
  /** Capture visible selection before controls trigger a full sequence rerender. */
  onBeforeFullRerender?: () => void,
  /**
   * Getter for the current partial-refresh callback set.
   * Returns null when no callbacks are available (e.g. before first render).
   */
  getChipCallbacks?: () => import("../plasmid/linear-render").ChipPartialRefreshCallbacks | null,
  /**
   * Produce a fresh LinearLayout with updated liveOpts.
   * Called inside chip handlers as a cheap alternative to full rerender.
   * Returns a Promise so the worker path can be used.
   */
  getLayout?: () => Promise<import("../plasmid/linear-layout").LinearLayout>,
  /** Return the already-rendered layout when a display-only swap can reuse it. */
  getCurrentLayout?: () => import("../plasmid/linear-layout").LinearLayout | null,
  /**
   * Host-supplied extension point for the View popover.
   * The callback receives a dedicated first row inside the popover, so surfaces
   * such as the Workbench can add their own control (bases per line) without
   * reaching into the renderer's DOM.
   */
  extra?: { extraViewControls?: (host: HTMLElement) => void; hostControlsWrap?: boolean },
): void {
  const chipsRow = document.createElement("div");
  chipsRow.className = "molbio-seq-track-chips";

  // Debounced rerender shared by chip toggles that still require a full rebuild.
  // Some chips use CSS toggles; others use partial DOM patching.
  const debouncedChipRerender = rafDebounce(rerender);

  const refreshGenerations = { restriction: 0, orfs: 0 };
  function refreshTrack(
    track: keyof typeof refreshGenerations,
    isTrackCurrent: () => boolean,
    apply: (callbacks: ChipPartialRefreshCallbacks, layout: LinearLayout) => boolean,
    fallback: () => void,
  ): void {
    const generation = ++refreshGenerations[track];
    const callbacks = getChipCallbacks?.();
    if (!callbacks || !getLayout) {
      fallback();
      return;
    }
    const isCurrent = () => host.isConnected && generation === refreshGenerations[track]
      && callbacks === getChipCallbacks?.() && isTrackCurrent();
    void getLayout().then((layout) => {
      if (isCurrent() && apply(callbacks, layout) === false) fallback();
    }).catch(() => {
      if (isCurrent()) fallback();
    });
  }

  function makeChip(label: string, initiallyActive: boolean, onToggle: (active: boolean) => void, title?: string): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "molbio-seq-track-chip";
    btn.textContent = label;
    if (title) {
      btn.setAttribute("aria-description", title);
      btn.dataset.fullText = title;
    }
    if (initiallyActive) btn.classList.add("is-active");
    btn.setAttribute("aria-pressed", String(initiallyActive));
    btn.addEventListener("click", () => {
      const isNowActive = !btn.classList.contains("is-active");
      btn.classList.toggle("is-active", isNowActive);
      btn.setAttribute("aria-pressed", String(isNowActive));
      onToggle(isNowActive);
      onPersist?.();
    });
    return btn;
  }

  // ── Complement chip (CSS data-attribute toggle, no rerender) ────
  chipsRow.appendChild(makeChip("Complement", !!(initialOpts.complement), (active) => {
    liveOpts.complement = active;
    if (onTrackVisibilityChange) {
      onTrackVisibilityChange("complement", active);
      // Canvas rows paint both strands into pixels, so they need the same
      // explicit redraw path as GC after this CSS-only track toggle.
      getChipCallbacks?.()?.refreshGcCanvasRows();
    } else {
      debouncedChipRerender();
    }
  }, "Toggle complementary strand display"));

  // ── GC chip (CSS data-attribute toggle, no rerender) ────────────
  // After the CSS attribute is written, trigger canvas row repaints
  // so the GC rail appears/disappears immediately on the canvas.
  chipsRow.appendChild(makeChip("GC", !!(initialOpts.gc), (active) => {
    liveOpts.gc = active;
    if (onTrackVisibilityChange) {
      onTrackVisibilityChange("gc", active);
      // Trigger canvas row repaints — the painter reads data-active-tracks to
      // decide whether to draw the GC rail. DOM rows are unaffected (CSS only).
      getChipCallbacks?.()?.refreshGcCanvasRows();
    } else {
      debouncedChipRerender();
    }
  }, "Toggle GC rail"));

  // Translation chip — synced with the frame selector.
  // CSS-only visibility via data-active-tracks~="translation".
  // Translation DOM is always pre-built; chip toggle is a single attribute write.
  // Frame changes (via the frame selector) still trigger a full rerender because
  // the amino acid content changes, not just visibility.
  let rememberedTranslationFrame = normalizeTranslationOption(initialOpts.translation);
  const translationInitiallyActive = rememberedTranslationFrame != null;
  // Create a forward reference for the aria-label update function.
  let updateTranslationChipLabel: (active: boolean) => void;

  const translationChip = makeChip("Translation", translationInitiallyActive, (active) => {
    updateTranslationChipLabel(active);
    if (!active) {
      rememberedTranslationFrame = normalizeTranslationOption(liveOpts.translation) ?? rememberedTranslationFrame;
      liveOpts.translation = undefined;
      const select = host.querySelector<HTMLSelectElement>(".molbio-seq-frame-selector-select");
      if (select) select.value = "none";
      frameChipsRef.setSixFrameChipActive?.(false);
      onTrackVisibilityChange?.("translation", false);
      const current = getCurrentLayout?.();
      if (current) getChipCallbacks?.()?.refreshTranslation(current);
    } else {
      // Re-enable: restore from the frame selector <select> value, or default to +1.
      let targetFrame: typeof liveOpts.translation =
        normalizeTranslationOption(liveOpts.translation) ?? rememberedTranslationFrame;
      const select = host.querySelector<HTMLSelectElement>(".molbio-seq-frame-selector-select");
      if (targetFrame == null) {
        if (select && select.value && select.value !== "none" && select.value !== "undefined") {
          targetFrame = normalizeTranslationOption(select.value) ?? 1;
        } else {
          targetFrame = 1;
        }
        liveOpts.translation = targetFrame;
      } else {
        liveOpts.translation = targetFrame;
      }
      rememberedTranslationFrame = targetFrame;
      // Keep the Frame dropdown in sync with
      // the chip — otherwise turning on the chip with no prior frame leaves
      // the dropdown showing "None" while the +1 AA strip is rendered, which
      // is contradictory UX.  Don't fire `change` to avoid re-entry; the
      // dropdown is a passive mirror of `liveOpts.translation` here.
      if (select && targetFrame != null) {
        select.value = liveOpts.cdsTranslation ? "cds" : String(targetFrame);
      }
      onTrackVisibilityChange?.("translation", true);
      const current = getCurrentLayout?.();
      if (current) getChipCallbacks?.()?.refreshTranslation(current);
    }
  });
  // Expose setter so the frame selector can sync the chip state.
  updateTranslationChipLabel = (active: boolean) => {
    translationChip.setAttribute("aria-description", `Toggle amino acid translation track (${active ? "on" : "off"}).`);
    translationChip.dataset.fullText = `Toggle amino acid translation track (${active ? "on" : "off"}).`;
  };
  frameChipsRef.setTranslationChipActive = (active: boolean) => {
    translationChip.classList.toggle("is-active", active);
    translationChip.setAttribute("aria-pressed", String(active));
    updateTranslationChipLabel(active);
  };
  translationChip.dataset.fullText = "Toggle amino acid translation track";
  updateTranslationChipLabel(translationInitiallyActive);
  chipsRow.appendChild(translationChip);

  // Restriction chip.
  // Capture the initial restriction value before any chip mutations, since
  // liveOpts === initialOpts (same object) and toggling OFF sets it to [].
  const savedRestriction = (() => {
    const r = initialOpts.restriction;
    if (!r) return "MCS";
    if (Array.isArray(r) && r.length === 0) return "MCS";
    return r;
  })();
  const restrictionInitiallyActive = (() => {
    const r = initialOpts.restriction;
    if (!r) return false;
    if (Array.isArray(r)) return r.length > 0;
    return true;
  })();
  // Partial DOM update — restriction scan is LRU-cached in
  // computeLinearLayout so re-scanning is negligible; only DOM is updated.
  const restrictionChipDescription = "Restriction sites — show enzyme cut markers on the sequence. To run a digest simulation with a fragment table + gel, use Cmd/Ctrl+P → \"Restriction digest\".";
  const restrictionChip = makeChip("Restriction", restrictionInitiallyActive, (active) => {
    if (!active) {
      liveOpts.restriction = [];
    } else {
      liveOpts.restriction = savedRestriction;
    }
    // Keep data-active-tracks~="restriction" in sync so styles.css shows
    // and hides pre-built restriction labels without relying solely on the
    // partial refresh pass.
    onTrackVisibilityChange?.("restriction", active);
    const restriction = liveOpts.restriction;
    refreshTrack("restriction", () => liveOpts.restriction === restriction,
      (callbacks, layout) => callbacks.refreshRestriction(layout), debouncedChipRerender);
  }, restrictionChipDescription);
  chipsRow.appendChild(restrictionChip);

  // ── Mini-map chip (CSS data-attribute toggle, no rerender) ────────
  chipsRow.appendChild(makeChip("Mini-map", miniMapInitiallyActive, (active) => {
    if (onMiniMapToggle) onMiniMapToggle(active);
    if (onTrackVisibilityChange) {
      onTrackVisibilityChange("minimap", active);
    } else {
      rerender();
    }
  }, "Toggle sequence mini-map"));

  // ORFs chip — toggle standalone ORF overlay without translation.
  // Partial DOM update.
  const orfsChipDescription = "Open reading frames — show stretches of DNA that could code for a protein (between a start codon and the next stop).";
  const orfsChip = makeChip("ORFs", !!(initialOpts.showOrfs), (active) => {
    liveOpts.showOrfs = active;
    onTrackVisibilityChange?.("orfs", active);
    refreshTrack("orfs", () => liveOpts.showOrfs === active,
      (callbacks, layout) => callbacks.refreshOrfs(layout), rerender);
  }, orfsChipDescription);
  chipsRow.appendChild(orfsChip);

  // 6-frame chip — one-click shortcut to the 6-reading-frame translation +
  // ORF stacked view. Same state the Frame dropdown's "6-frame" option sets.
  // Keeps the frame selector <select> and Translation chip in sync.
  const sixFrameInitiallyActive = normalizeTranslationOption(initialOpts.translation) === "6frame";
  const sixFrameChipDescription = "6-frame translation — translate the DNA in all 6 reading frames (3 forward, 3 reverse complement).";
  const sixFrameChip = makeChip("6-frame", sixFrameInitiallyActive, (active) => {
    const select = host.querySelector<HTMLSelectElement>(".molbio-seq-frame-selector-select");
    if (active) {
      liveOpts.cdsTranslation = false;
      liveOpts.translation = "6frame";
      if (select) select.value = "6frame";
      frameChipsRef.setTranslationChipActive?.(true);
      // The 6-frame chip is a shortcut to "6frame"
      // translation, so its CSS gate must match the Translation chip's path —
      // otherwise the pre-built `.molbio-seq-translation` DOM remains
      // display:none even though `liveOpts.translation = "6frame"` is set.
      onTrackVisibilityChange?.("translation", true);
    } else {
      liveOpts.translation = undefined;
      if (select) select.value = "none";
      frameChipsRef.setTranslationChipActive?.(false);
      onTrackVisibilityChange?.("translation", false);
    }
    // Turning off is CSS-only and should feel instant. Turning on needs fresh
    // six-frame amino-acid content, so only that direction rebuilds.
    if (active) {
      onBeforeFullRerender?.();
      debouncedChipRerender();
    }
  }, sixFrameChipDescription);
  chipsRow.appendChild(sixFrameChip);
  // Expose setter so frame selector sync updates this chip when the user
  // changes the dropdown to/from "6-frame".
  frameChipsRef.setSixFrameChipActive = (active: boolean) => {
    sixFrameChip.classList.toggle("is-active", active);
    sixFrameChip.setAttribute("aria-pressed", String(active));
  };

  // Inline chip — toggle between inline overlay (default) and
  // traditional separate feature track layout.
  // Partial DOM swap (no layout recompute needed).
  if (liveRenderOpts) {
    const inlineChip = makeChip("Inline", liveRenderOpts.featureLayout === "inline", (active) => {
      liveRenderOpts.featureLayout = active ? "inline" : "track";
      const cbs = getChipCallbacks?.();
      const layoutMode = liveRenderOpts.featureLayout; // capture for closure
      const currentLayout = getCurrentLayout?.() ?? null;
      if (cbs && currentLayout) {
        cbs.refreshInlineLayout(layoutMode, currentLayout);
      } else if (cbs && getLayout) {
        void getLayout().then((newLayout) => cbs.refreshInlineLayout(layoutMode, newLayout)).catch(() => rerender());
      } else {
        rerender();
      }
    });
    const inlineChipDescription = "Inline annotations — overlay feature labels directly on top of the sequence rows (vs. floating beside).";
    inlineChip.setAttribute("aria-description", inlineChipDescription);
    inlineChip.dataset.fullText = inlineChipDescription;
    chipsRow.appendChild(inlineChip);
  }

  // Annotations chip — toggle the sidebar annotation panel.
  // Does NOT call rerender(); it only shows/hides the already-built panel.
  const annotChip = document.createElement("button");
  annotChip.type = "button";
  annotChip.className = "molbio-seq-track-chip";
  annotChip.textContent = "Annotations";
  annotChip.dataset.sequenceTrack = "annotations";
  annotChip.setAttribute("aria-pressed", "false");
  annotChip.setAttribute("aria-expanded", "false");
  const annotChipDescription = "Annotations track — show feature names in a separate annotation panel.";
  annotChip.setAttribute("aria-description", annotChipDescription);
  annotChip.dataset.fullText = annotChipDescription;
  annotChip.addEventListener("click", () => {
    const isNowActive = !annotChip.classList.contains("is-active");
    annotChip.classList.toggle("is-active", isNowActive);
    annotChip.setAttribute("aria-pressed", String(isNowActive));
    annotChip.setAttribute("aria-expanded", String(isNowActive));
    if (onAnnotationToggle) onAnnotationToggle(isNowActive);
  });
  chipsRow.appendChild(annotChip);

  // Workbench owns row width (including Auto-fit) through its dropdown.
  // Only standalone sequence views install the stepper and its shortcuts.
  if (!extra?.hostControlsWrap) {
    // ── Zoom controls ────────────────────────────────────────────────
    // Separated from chips by a thin rule; step liveOpts.wrap by ±10 in [10, 200].
    const zoomGroup = document.createElement("div");
    zoomGroup.className = "molbio-seq-zoom-group";
    const presetGroup = document.createElement("div");
    presetGroup.className = "molbio-seq-zoom-presets";
    const presetButtons = [30, 60, 90, 120].map((value) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "molbio-seq-zoom-preset";
      btn.textContent = String(value);
      const label = createHiddenSequenceControlLabel(btn, `zoom-${value}`, `Set ${value} bases per row`);
      btn.setAttribute("aria-labelledby", label.id);
      btn.addEventListener("click", () => {
        if (getCurrentWrap() === value) return;
        onBeforeFullRerender?.();
        liveOpts.wrap = value;
        updateZoomUI();
        debouncedRerender();
      });
      presetGroup.appendChild(btn);
      return { value, btn };
    });

    const decBtn = document.createElement("button");
    decBtn.type = "button";
    decBtn.className = "molbio-seq-zoom-btn";
    decBtn.textContent = "\u2212"; // minus sign
    decBtn.setAttribute("tabindex", "0");
    const decLabel = createHiddenSequenceControlLabel(decBtn, "zoom-decrease", "Decrease bases per row");
    decBtn.setAttribute("aria-labelledby", decLabel.id);

    const wrapLabel = document.createElement("span");
    wrapLabel.className = "molbio-seq-zoom-label";

    const incBtn = document.createElement("button");
    incBtn.type = "button";
    incBtn.className = "molbio-seq-zoom-btn";
    incBtn.textContent = "+";
    incBtn.setAttribute("tabindex", "0");
    const incLabel = createHiddenSequenceControlLabel(incBtn, "zoom-increase", "Increase bases per row");
    incBtn.setAttribute("aria-labelledby", incLabel.id);

    function getCurrentWrap(): number {
      return liveOpts.wrap ?? 60;
    }

    function updateZoomUI(): void {
      const w = getCurrentWrap();
      wrapLabel.textContent = `${w} bp/row`;
      decBtn.disabled = w <= 10;
      setPassiveSequenceControlDescription(decBtn, `Current row width: ${w} bases`);
      incBtn.disabled = w >= 200;
      setPassiveSequenceControlDescription(incBtn, `Current row width: ${w} bases`);
      for (const preset of presetButtons) {
        const active = preset.value === w;
        preset.btn.classList.toggle("is-active", active);
        preset.btn.setAttribute("aria-pressed", String(active));
        setPassiveSequenceControlDescription(
          preset.btn,
          active ? `${preset.value} bases per row is selected` : `Set ${preset.value} bases per row`,
        );
      }
    }

    // rAF-debounced rerender so hold-to-repeat never queues multiple paints.
    const debouncedRerender = rafDebounce(rerender);

    function stepZoom(delta: number): void {
      const next = clampWrap(getCurrentWrap(), delta);
      if (next === getCurrentWrap()) return;
      onBeforeFullRerender?.();
      liveOpts.wrap = next;
      updateZoomUI();
      debouncedRerender();
    }

    // Hold-to-repeat: fire immediately then every 120 ms while held.
    function attachHoldRepeat(btn: HTMLButtonElement, delta: number): void {
      let intervalId = 0;
      let suppressNextClick = false;
      let activePointerId: number | null = null;
      const start = () => {
        suppressNextClick = true;
        stepZoom(delta);
        // Reduced-motion: skip the 120 ms auto-repeat — the leading stepZoom already
        // produced one discrete step; user can re-click for additional steps.
        if (prefersReducedMotion()) return;
        intervalId = window.setInterval(() => stepZoom(delta), 120);
      };
      const stop = () => {
        window.clearInterval(intervalId);
        intervalId = 0;
        activePointerId = null;
      };
      btn.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        activePointerId = e.pointerId;
        btn.setPointerCapture?.(e.pointerId);
        start();
      });
      btn.addEventListener("pointerup", (e) => {
        if (activePointerId != null && e.pointerId !== activePointerId) return;
        stop();
      });
      btn.addEventListener("pointercancel", stop);
      btn.addEventListener("lostpointercapture", stop);
      btn.addEventListener("click", (e) => {
        if (suppressNextClick) {
          suppressNextClick = false;
          e.preventDefault();
          return;
        }
        stepZoom(delta);
      });
      // Keyboard: Enter or Space triggers one step; ArrowLeft/ArrowRight while focused.
      btn.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          stepZoom(delta);
        }
      });
    }

    attachHoldRepeat(decBtn, -10);
    attachHoldRepeat(incBtn, +10);

    // ArrowLeft / ArrowRight on either button adjusts by 10.
    function handleArrow(e: KeyboardEvent): void {
      if (e.key === "ArrowLeft") { e.preventDefault(); stepZoom(-10); }
      else if (e.key === "ArrowRight") { e.preventDefault(); stepZoom(+10); }
    }
    decBtn.addEventListener("keydown", handleArrow);
    incBtn.addEventListener("keydown", handleArrow);

    zoomGroup.appendChild(decBtn);
    zoomGroup.appendChild(wrapLabel);
    zoomGroup.appendChild(incBtn);
    zoomGroup.appendChild(presetGroup);
    chipsRow.appendChild(zoomGroup);

    // Initialize display.
    updateZoomUI();

    // +/- keys → zoom when the sequence view area is focused.
    host.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // Search, jump, and other editable controls live inside the same controls
      // stack as this shortcut listener.  Let those controls keep literal + / -
      // keystrokes instead of changing row density while the user is typing.
      if (e.target instanceof Element) {
        if (e.target.closest("input, textarea, select")) return;
        const editable = e.target.closest("[contenteditable]");
        if (editable && editable.getAttribute("contenteditable") !== "false") return;
      }
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        stepZoom(10);
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        stepZoom(-10);
      }
    });
  }

  // Tuck the view toggles behind a single "View" button so the sequence
  // breathes by default instead of a wall of controls. The chips stay
  // in the DOM — live-state queries + chip callbacks elsewhere still resolve —
  // they're just collapsed until the user opens the menu.
  const viewBar = document.createElement("div");
  viewBar.className = "molbio-seq-viewbar";
  const viewToggle = document.createElement("button");
  viewToggle.type = "button";
  viewToggle.className = "molbio-seq-viewbar-btn";
  chipsRow.id = nextSequenceControlLabelId("view-options");
  viewToggle.setAttribute("aria-controls", chipsRow.id);
  viewToggle.setAttribute("aria-expanded", "false");
  viewToggle.textContent = "View";
  setPassiveSequenceControlDescription(viewToggle, "Toggle sequence view options");
  const viewCaret = document.createElement("span");
  viewCaret.className = "molbio-seq-viewbar-caret";
  viewCaret.textContent = "▾";
  viewToggle.appendChild(viewCaret);
  viewBar.appendChild(viewToggle);
  host.appendChild(viewBar);

  let viewWindow: (Window & typeof globalThis) | null = null;
  let viewDisconnectObserver: MutationObserver | null = null;
  let viewResizeObserver: ResizeObserver | null = null;
  const positionViewOptions = (event?: Event): void => {
    if (!viewWindow || event?.target === chipsRow) return;
    const { rect: clip } = computePopoverClipState(chipsRow);
    const hostRect = host.getBoundingClientRect();
    const buttonRect = viewToggle.getBoundingClientRect();
    if (buttonRect.height && (buttonRect.bottom <= clip.top || buttonRect.top >= clip.bottom
      || buttonRect.right <= clip.left || buttonRect.left >= clip.right)) {
      setViewOptionsExpanded(false);
      return;
    }

    const leftEdge = Math.max(hostRect.left, clip.left);
    const rightEdge = Math.min(hostRect.right, clip.right);
    const maxPanelWidth = Math.max(1, Math.min(480, rightEdge - leftEdge));
    chipsRow.style.maxWidth = `${maxPanelWidth}px`;
    const renderedWidth = Math.min(maxPanelWidth, chipsRow.offsetWidth || maxPanelWidth);
    const left = Math.max(leftEdge, Math.min(buttonRect.left, rightEdge - renderedWidth));
    chipsRow.style.left = `${left - hostRect.left}px`;

    const below = Math.max(0, clip.bottom - buttonRect.bottom - 4);
    const above = Math.max(0, buttonRect.top - clip.top - 4);
    const naturalHeight = chipsRow.scrollHeight + chipsRow.offsetHeight - chipsRow.clientHeight;
    const height = Math.min(naturalHeight, 420, viewWindow.innerHeight * 0.6);
    const opensAbove = below < height && above > below;
    const available = opensAbove ? above : below;
    const top = opensAbove ? buttonRect.top - 4 - Math.min(height, available) : buttonRect.bottom + 4;
    chipsRow.style.maxHeight = `min(420px, 60vh, ${available}px)`;
    chipsRow.style.top = `${top - hostRect.top}px`;
  };
  const setViewOptionsExpanded = (expanded: boolean, restoreFocus = false): void => {
    chipsRow.classList.toggle("is-collapsed", !expanded);
    viewToggle.classList.toggle("is-active", expanded);
    viewToggle.setAttribute("aria-expanded", String(expanded));
    // Obsidian can intercept Escape at document capture. Listen on the
    // owning window while the disclosure is open.
    viewWindow?.removeEventListener("keydown", collapseViewOptionsOnEscape, true);
    viewWindow?.removeEventListener("pointerdown", collapseViewOptionsOnOutside, true);
    viewWindow?.removeEventListener("resize", positionViewOptions);
    viewWindow?.removeEventListener("scroll", positionViewOptions, true);
    viewWindow?.visualViewport?.removeEventListener("resize", positionViewOptions);
    viewWindow?.visualViewport?.removeEventListener("scroll", positionViewOptions);
    viewWindow = null;
    viewDisconnectObserver?.disconnect();
    viewDisconnectObserver = null;
    viewResizeObserver?.disconnect();
    viewResizeObserver = null;
    if (expanded) {
      const ownerDocument = host.ownerDocument;
      viewWindow = ownerDocument.defaultView ?? window;
      viewWindow.addEventListener("keydown", collapseViewOptionsOnEscape, true);
      viewWindow.addEventListener("pointerdown", collapseViewOptionsOnOutside, true);
      viewWindow.addEventListener("resize", positionViewOptions);
      viewWindow.addEventListener("scroll", positionViewOptions, { capture: true, passive: true });
      viewWindow.visualViewport?.addEventListener("resize", positionViewOptions);
      viewWindow.visualViewport?.addEventListener("scroll", positionViewOptions);
      if (viewWindow.ResizeObserver) {
        viewResizeObserver = new viewWindow.ResizeObserver(() => positionViewOptions());
        viewResizeObserver.observe(host);
      }
      // Observe direct childList changes along the toggle's ancestor spine instead of
      // the whole document subtree so detachment or migration closes the menu cheaply.
      viewDisconnectObserver = new viewWindow.MutationObserver(() => {
        if (!viewToggle.isConnected || host.ownerDocument !== ownerDocument) setViewOptionsExpanded(false);
      });
      for (let ancestor: Node | null = viewToggle.parentNode; ancestor; ancestor = ancestor.parentNode) {
        if (ancestor.nodeType === Node.ELEMENT_NODE) {
          viewDisconnectObserver.observe(ancestor, { childList: true });
        }
        if (ancestor === ownerDocument.body) break;
      }
      positionViewOptions();
    }
    if (restoreFocus) viewToggle.focus({ preventScroll: true });
  };
  const collapseViewOptionsOnOutside = (event: PointerEvent): void => {
    const path = event.composedPath();
    if (!path.includes(chipsRow) && !path.includes(viewToggle)) setViewOptionsExpanded(false);
  };
  const collapseViewOptionsOnEscape = (event: KeyboardEvent): void => {
    if (event.key !== "Escape" || viewToggle.getAttribute("aria-expanded") !== "true") return;
    if (!viewToggle.isConnected || viewToggle.closest("[hidden]") !== null) {
      setViewOptionsExpanded(false, false);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setViewOptionsExpanded(false, true);
  };
  setViewOptionsExpanded(false);
  viewToggle.addEventListener("click", () => {
    setViewOptionsExpanded(viewToggle.getAttribute("aria-expanded") !== "true");
  });
  if (extra?.extraViewControls) {
    const extraHost = document.createElement("div");
    extraHost.className = "molbio-seq-viewmenu-extra";
    chipsRow.insertBefore(extraHost, chipsRow.firstChild);
    extra.extraViewControls(extraHost);
  }
  groupViewMenu(chipsRow, host);
  host.appendChild(chipsRow);


}

/**
 * The View menu as a grouped checklist. Each chip
 * keeps its button, class and bare label (callers find chips by text); the
 * headings are plain elements and the check mark is CSS. Translation and its
 * frame share a row, so the frame picker lives here, not in the toolbar.
 */
function groupViewMenu(menu: HTMLElement, host: HTMLElement): void {
  const doc = menu.ownerDocument;
  const chip = (label: string): HTMLElement | null =>
    Array.from(menu.querySelectorAll<HTMLElement>(".molbio-seq-track-chip")).find((c) => c.textContent === label) ?? null;
  const translation = chip("Translation");
  let translationRow: HTMLElement | null = null;
  if (translation) {
    translationRow = doc.createElement("div");
    translationRow.className = "molbio-seq-viewmenu-row";
    translationRow.appendChild(translation);
    const frame = host.querySelector<HTMLElement>(".molbio-seq-frame-selector");
    if (frame) translationRow.appendChild(frame);
  }
  const extra = menu.querySelector<HTMLElement>(".molbio-seq-viewmenu-extra");
  const primers = extra?.querySelector<HTMLElement>(".molbio-map-primer-toggle") ?? null;
  const zoom = menu.querySelector<HTMLElement>(".molbio-seq-zoom-group");
  const section = (title: string, items: Array<HTMLElement | null>): void => {
    const present = items.filter((item): item is HTMLElement => item !== null);
    if (present.length === 0) return;
    const heading = doc.createElement("div");
    heading.className = "molbio-seq-viewmenu-heading";
    heading.textContent = title;
    menu.append(heading, ...present);
  };
  section("Strands", [chip("Complement"), translationRow, chip("6-frame"), chip("ORFs")]);
  section("Features", [chip("Restriction"), primers, chip("Inline"), chip("Annotations")]);
  section("Overlays", [chip("GC"), chip("Mini-map")]);
  if (zoom) menu.appendChild(zoom);
}

// ────────────────────────────────────────────────────────────────────────────
// Feature legend strip
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build the feature legend strip element.
 *
 * Returns null when there are no features (caller should skip insertion).
 * The returned element dispatches `molbio-select-feature` on `seqContainer`
 * when a legend entry is clicked.
 */
function buildFeatureLegend(
  features: Feature[],
  seqContainer: HTMLElement,
): HTMLElement | null {
  if (!features || features.length === 0) return null;

  const entries = buildLegendEntries(features);
  if (entries.length === 0) return null;

  const strip = document.createElement("div");
  strip.className = "molbio-seq-legend";
  const legendLabelId = `molbio-seq-legend-label-${Math.random().toString(36).slice(2)}`;
  strip.setAttribute("aria-labelledby", legendLabelId);
  const legendLabel = document.createElement("span");
  legendLabel.id = legendLabelId;
  legendLabel.className = "molbio-sr-only";
  legendLabel.textContent = "Feature legend";
  strip.appendChild(legendLabel);

  for (const entry of entries) {
    const item = document.createElement("div");
    item.className = "molbio-seq-legend-entry";
    item.setAttribute("role", "button");
    item.setAttribute("tabindex", "0");
    item.setAttribute("aria-description", `Jump to feature at position ${entry.start}..${entry.end}`);
    item.dataset.fullText = `${entry.name} (${entry.start}..${entry.end})`;

    // Color swatch.
    const swatch = document.createElement("span");
    swatch.className = "molbio-seq-legend-swatch";
    swatch.style.background = entry.color;
    item.appendChild(swatch);

    // Name label.
    const nameSpan = document.createElement("span");
    nameSpan.className = "molbio-seq-legend-name";
    nameSpan.textContent = entry.displayName;
    item.appendChild(nameSpan);

    // Strand indicator.
    if (entry.strandIndicator) {
      const strandSpan = document.createElement("span");
      strandSpan.className = "molbio-seq-legend-strand";
      strandSpan.textContent = entry.strandIndicator;
      item.appendChild(strandSpan);
    }

    // Click / keyboard: select the feature without forcing a jump.
    const dispatchSelect = (): void => {
      seqContainer.dispatchEvent(
        new CustomEvent("molbio-select-feature", {
          detail: { feature: entry.feature, source: "sequence" },
          bubbles: false,
        }),
      );
    };
    item.addEventListener("click", dispatchSelect);
    item.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        dispatchSelect();
      }
    });

    strip.appendChild(item);
  }

  return strip;
}

// ────────────────────────────────────────────────────────────────────────────
// Annotation sidebar panel (hoisted, partial-update)
// ────────────────────────────────────────────────────────────────────────────

/**
 * The colour of an annotation row's swatch: the colour of the feature's own bar. That is its
 * explicit colour, else the per-feature hue the sequence rows and the maps pick from the
 * feature's position in the source list.
 */
function annotationSwatchColor(explicit: string | undefined, yamlIndex: number | undefined): string {
  if (explicit) return explicit;
  return yamlIndex === undefined ? "" : `var(${colorVarForFeature(yamlIndex)}, var(--color-base-40))`;
}

/**
 * Build the collapsible annotation sidebar panel once.
 *
 * Append `el` once, call `update()` for feature changes, and call `destroy()`
 * during mount teardown. Updates preserve the resize handle, sort state, and
 * scroll position.
 *
 * @param initialFeatures - Feature array for the first render (may be empty).
 * @param seqContainer    - Sequence container; receives molbio-select-feature.
 * @param visible         - Initial visibility (controlled by the Annotations chip).
 * @param app             - Obsidian App instance.
 * @param onClose         - Optional callback when the collapse button is clicked.
 */
export function buildAnnotationPanel(
  initialFeatures: Feature[],
  seqContainer: HTMLElement,
  visible: boolean,
  app: App,
  onClose?: () => void,
  getSourceFeatures?: () => readonly Feature[],
): AnnotationPanelHandle {
  // Resolve the plugin to read/write annotationPanelWidth from settings.
  const plugin = getMolBioPlugin((app as any).plugins?.plugins) as
    | { settings?: { annotationPanelWidth?: number }; saveSettings?: () => Promise<void> }
    | undefined;
  const savedWidth = annotationPanelWidthFromSettings(app);

  const panel = document.createElement("div");
  panel.className = "molbio-seq-annotations-panel";
  const panelControlIdPrefix = `molbio-annotation-panel-${Math.random().toString(36).slice(2)}`;
  panel.id = panelControlIdPrefix;
  panel.setAttribute("role", "complementary");
  let panelControlIdSeq = 0;
  let currentPanelWidth = savedWidth;
  const nextPanelControlId = (name: string): string => `${panelControlIdPrefix}-${name}-${++panelControlIdSeq}`;
  const setVisible = (active: boolean): void => {
    panel.toggleAttribute("inert", !active);
    panel.setAttribute("aria-hidden", String(!active));
    panel.dataset.panelVisible = String(active);
    if (active) {
      panel.classList.remove("is-collapsed");
      panel.style.removeProperty("display");
      // Pin min-width alongside width so flex/grid parents can't
      // squeeze the panel via the overflow-y:auto → min-content=0 path.
      panel.style.width = `${currentPanelWidth}px`;
      panel.style.minWidth = `${currentPanelWidth}px`;
    } else {
      panel.classList.add("is-collapsed");
      panel.style.removeProperty("width");
      panel.style.removeProperty("min-width");
    }
  };
  setVisible(visible);

  // Inner scroll wrapper keeps vertical scrolling off the outer panel so the
  // left-edge resizer stays full-height and its hit area is not clipped.
  const scrollContainer = document.createElement("div");
  scrollContainer.className = "molbio-seq-annotations-scroll";

  // ── Header ──────────────────────────────────────────────────────────────────
  const header = document.createElement("div");
  header.className = "molbio-seq-annotations-header";

  const titleSpan = document.createElement("span");
  titleSpan.id = nextPanelControlId("title");
  titleSpan.textContent = "Annotations";
  panel.setAttribute("aria-labelledby", titleSpan.id);
  header.appendChild(titleSpan);

  // Mutable onClose ref so update() can swap it without rebuilding DOM.
  let currentOnClose: (() => void) | undefined = onClose;

  const collapseBtn = document.createElement("button");
  collapseBtn.type = "button";
  collapseBtn.className = "molbio-seq-annotations-collapse";
  collapseBtn.textContent = "\u00D7"; // ×
  {
    const collapseLabelId = nextPanelControlId("collapse");
    collapseBtn.setAttribute("aria-labelledby", collapseLabelId);
    const sr = document.createElement("span");
    sr.id = collapseLabelId;
    sr.className = "molbio-sr-only";
    sr.textContent = "Close annotation panel";
    collapseBtn.appendChild(sr);
  }
  collapseBtn.addEventListener("click", () => {
    setVisible(false);
    currentOnClose?.();
  });
  header.appendChild(collapseBtn);
  scrollContainer.appendChild(header);

  // ── Resize handle ────────────────────────────────────────────────────────────
  // A 4-px draggable strip on the left edge of the panel (the boundary between
  // the sequence area and the annotation panel).
  const resizer = document.createElement("div");
  resizer.className = "molbio-annotation-resizer";
  resizer.tabIndex = 0;
  resizer.setAttribute("role", "separator");
  resizer.setAttribute("aria-orientation", "vertical");
  {
    const resizerLabelId = nextPanelControlId("resize");
    resizer.setAttribute("aria-labelledby", resizerLabelId);
    const sr = document.createElement("span");
    sr.id = resizerLabelId;
    sr.className = "molbio-sr-only";
    sr.textContent = "Resize annotation panel";
    resizer.appendChild(sr);
  }
  resizer.setAttribute("aria-valuemin", String(ANNOTATION_PANEL_MIN_WIDTH));
  resizer.setAttribute("aria-valuemax", String(ANNOTATION_PANEL_MAX_WIDTH));
  panel.appendChild(resizer);
  panel.appendChild(scrollContainer);
  let destroyResize = (): void => {};

  {
    const RESIZE_KEY_STEP = 20;
    const MIN_SEQUENCE_PANE_WIDTH = 240;
    let dragStartX = 0;
    let dragStartWidth = 0;
    let resizeActive = false;
    let activePointerId: number | null = null;
    let dragListenerDoc: Document | null = null;
    let resizeDisposed = false;

    const ownerDoc = (): Document => panel.ownerDocument ?? document;

    const scheduleAnimationFrame = (cb: FrameRequestCallback): number => {
      const view = panel.ownerDocument?.defaultView;
      if (typeof window !== "undefined" && view && view !== window && typeof view.requestAnimationFrame === "function") {
        return view.requestAnimationFrame(cb);
      }
      if (typeof requestAnimationFrame === "function") {
        return requestAnimationFrame(cb);
      }
      return view && typeof view.requestAnimationFrame === "function"
        ? view.requestAnimationFrame(cb)
        : 0;
    };

    const cancelScheduledAnimationFrame = (id: number): void => {
      const view = panel.ownerDocument?.defaultView;
      if (typeof window !== "undefined" && view && view !== window && typeof view.cancelAnimationFrame === "function") {
        view.cancelAnimationFrame(id);
        return;
      }
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(id);
        return;
      }
      if (view && typeof view.cancelAnimationFrame === "function") {
        view.cancelAnimationFrame(id);
      }
    };

    let dragEffectiveMaxWidth: number | null = null;
    let dragResizeWindow: Window | null = null;

    const measureEffectiveMaxWidth = (): number => {
      const wrapperWidth = panel.parentElement?.clientWidth ?? 0;
      if (wrapperWidth > 0) {
        return Math.min(
          ANNOTATION_PANEL_MAX_WIDTH,
          Math.max(ANNOTATION_PANEL_MIN_WIDTH, wrapperWidth - MIN_SEQUENCE_PANE_WIDTH),
        );
      }
      return ANNOTATION_PANEL_MAX_WIDTH;
    };

    const resolveEffectiveMaxWidth = (): number => {
      if (resizeActive && dragEffectiveMaxWidth !== null) {
        return dragEffectiveMaxWidth;
      }
      return measureEffectiveMaxWidth();
    };

    const onDragWindowResize = (): void => {
      if (resizeActive) dragEffectiveMaxWidth = measureEffectiveMaxWidth();
    };

    const syncResizerValue = (effectiveMaxWidth = resolveEffectiveMaxWidth()): void => {
      resizer.setAttribute("aria-valuemax", String(effectiveMaxWidth));
      resizer.setAttribute("aria-valuenow", String(Math.round(currentPanelWidth)));
      resizer.setAttribute("aria-valuetext", `${Math.round(currentPanelWidth)} pixels`);
    };

    const setPanelWidth = (width: number): number => {
      const effectiveMaxWidth = resolveEffectiveMaxWidth();
      const newWidth = Math.min(effectiveMaxWidth, clampAnnotationPanelWidth(width));
      currentPanelWidth = newWidth;
      panel.style.width = `${newWidth}px`;
      panel.style.minWidth = `${newWidth}px`;  // Pin min-width to user-dragged width
      syncResizerValue(effectiveMaxWidth);
      return newWidth;
    };

    const persistPanelWidth = async (): Promise<void> => {
      if (plugin?.settings) {
        plugin.settings.annotationPanelWidth = currentPanelWidth;
        await plugin.saveSettings?.();
      }
    };

    syncResizerValue();

    let pendingPointerX: number | null = null;
    let pointerMoveRaf = 0;

    const cancelPointerMove = (): void => {
      pendingPointerX = null;
      if (pointerMoveRaf !== 0) {
        cancelScheduledAnimationFrame(pointerMoveRaf);
        pointerMoveRaf = 0;
      }
    };

    const flushPointerMove = (): void => {
      if (resizeDisposed) {
        cancelPointerMove();
        return;
      }
      if (pointerMoveRaf !== 0) {
        cancelScheduledAnimationFrame(pointerMoveRaf);
        pointerMoveRaf = 0;
      }
      if (pendingPointerX === null) return;
      const clientX = pendingPointerX;
      pendingPointerX = null;
      updateDrag(clientX);
    };

    const schedulePointerMove = (clientX: number): void => {
      if (resizeDisposed || !resizeActive) return;
      pendingPointerX = clientX;
      if (pointerMoveRaf === 0) {
        pointerMoveRaf = scheduleAnimationFrame(() => {
          pointerMoveRaf = 0;
          if (!resizeActive || resizeDisposed) {
            pendingPointerX = null;
            return;
          }
          flushPointerMove();
        });
      }
    };

    const updateDrag = (clientX: number): void => {
      if (!resizeActive || resizeDisposed) return;
      // Panel is on the right; dragging left increases width, right decreases.
      const delta = dragStartX - clientX;
      setPanelWidth(dragStartWidth + delta);
    };

    const onPointerMove = (e: PointerEvent): void => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      e.preventDefault();
      schedulePointerMove(e.clientX);
    };

    const onMouseMove = (e: MouseEvent): void => {
      if (activePointerId !== null) return;
      e.preventDefault();
      schedulePointerMove(e.clientX);
    };

    const removeDragListeners = (): void => {
      const targetDoc = dragListenerDoc ?? ownerDoc();
      dragListenerDoc = null;
      targetDoc.removeEventListener("pointermove", onPointerMove);
      targetDoc.removeEventListener("pointerup", onPointerUp as EventListener);
      targetDoc.removeEventListener("pointercancel", onPointerCancel as EventListener);
      targetDoc.removeEventListener("mousemove", onMouseMove);
      targetDoc.removeEventListener("mouseup", onMouseUp);
      dragResizeWindow?.removeEventListener("resize", onDragWindowResize);
      dragResizeWindow = null;
    };

    const releasePointerCapture = (pointerId: number | null): void => {
      if (pointerId === null || !resizer.releasePointerCapture) return;
      if (!resizer.hasPointerCapture || resizer.hasPointerCapture(pointerId)) {
        resizer.releasePointerCapture(pointerId);
      }
    };

    const finishDrag = (): void => {
      if (resizeDisposed || !resizeActive) return;
      flushPointerMove();
      // Commit the tracked drag width before re-enabling the CSS width
      // transition so transition easing never skews the persisted size.
      setPanelWidth(currentPanelWidth);
      resizeActive = false;
      dragEffectiveMaxWidth = null;
      const pointerToRelease = activePointerId;
      activePointerId = null;
      releasePointerCapture(pointerToRelease);
      resizer.classList.remove("is-dragging");
      panel.classList.remove("is-resizing");
      removeDragListeners();

      void persistPanelWidth();
    };

    const onPointerUp = (e: PointerEvent): void => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      finishDrag();
    };

    const onPointerCancel = (e: PointerEvent): void => {
      if (activePointerId === null || e.pointerId !== activePointerId) return;
      finishDrag();
    };

    const onLostPointerCapture = (e: Event): void => {
      if (activePointerId === null) return;
      const pointerId = (e as Partial<PointerEvent>).pointerId;
      if (typeof pointerId === "number" && pointerId !== activePointerId) return;
      finishDrag();
    };

    const onMouseUp = (): void => {
      if (activePointerId !== null) return;
      finishDrag();
    };

    const startDrag = (clientX: number, pointerId: number | null): boolean => {
      if (resizeDisposed || resizeActive) return false;
      dragEffectiveMaxWidth = measureEffectiveMaxWidth();
      resizeActive = true;
      dragStartX = clientX;
      dragStartWidth = currentPanelWidth;
      activePointerId = pointerId;
      const win = ownerDoc().defaultView ?? (typeof window !== "undefined" ? window : null);
      if (win) {
        dragResizeWindow = win;
        win.addEventListener("resize", onDragWindowResize);
      }
      resizer.classList.add("is-dragging");
      panel.classList.add("is-resizing");
      return true;
    };

    const onPointerDown = (e: PointerEvent): void => {
      if (e.button !== 0 || e.isPrimary === false) return;
      if (!startDrag(e.clientX, e.pointerId)) return;
      e.preventDefault();
      resizer.setPointerCapture?.(e.pointerId);
      const targetDoc = ownerDoc();
      dragListenerDoc = targetDoc;
      targetDoc.addEventListener("pointermove", onPointerMove);
      targetDoc.addEventListener("pointerup", onPointerUp as EventListener);
      targetDoc.addEventListener("pointercancel", onPointerCancel as EventListener);
    };
    resizer.addEventListener("pointerdown", onPointerDown as EventListener);
    resizer.addEventListener("lostpointercapture", onLostPointerCapture);

    const onMouseDown = (e: MouseEvent): void => {
      if (e.button !== 0 || !startDrag(e.clientX, null)) return;
      e.preventDefault();
      const targetDoc = ownerDoc();
      dragListenerDoc = targetDoc;
      targetDoc.addEventListener("mousemove", onMouseMove);
      targetDoc.addEventListener("mouseup", onMouseUp);
    };
    resizer.addEventListener("mousedown", onMouseDown);

    const onDoubleClick = (e: MouseEvent): void => {
      if (resizeDisposed) return;
      e.preventDefault();
      if (resizeActive) {
        cancelPointerMove();
        resizeActive = false;
        dragEffectiveMaxWidth = null;
        const pointerToRelease = activePointerId;
        activePointerId = null;
        releasePointerCapture(pointerToRelease);
        resizer.classList.remove("is-dragging");
        panel.classList.remove("is-resizing");
        removeDragListeners();
      }
      setPanelWidth(ANNOTATION_PANEL_DEFAULT_WIDTH);
      void persistPanelWidth();
    };
    resizer.addEventListener("dblclick", onDoubleClick);

    const onResizerKeydown = (e: KeyboardEvent): void => {
      if (resizeDisposed) return;
      let nextWidth: number | null = null;
      if (e.key === "ArrowLeft") nextWidth = currentPanelWidth + RESIZE_KEY_STEP;
      else if (e.key === "ArrowRight") nextWidth = currentPanelWidth - RESIZE_KEY_STEP;
      else if (e.key === "Home") nextWidth = ANNOTATION_PANEL_MIN_WIDTH;
      else if (e.key === "End") nextWidth = resolveEffectiveMaxWidth();
      if (nextWidth === null) return;
      e.preventDefault();
      setPanelWidth(nextWidth);
      void persistPanelWidth();
    };
    resizer.addEventListener("keydown", onResizerKeydown);

    const destroy = (): void => {
      if (resizeDisposed) return;
      resizeDisposed = true;
      cancelPointerMove();
      resizeActive = false;
      dragEffectiveMaxWidth = null;
      const pointerToRelease = activePointerId;
      activePointerId = null;
      releasePointerCapture(pointerToRelease);
      resizer.classList.remove("is-dragging");
      panel.classList.remove("is-resizing");
      removeDragListeners();
      resizer.removeEventListener("pointerdown", onPointerDown as EventListener);
      resizer.removeEventListener("lostpointercapture", onLostPointerCapture);
      resizer.removeEventListener("mousedown", onMouseDown);
      resizer.removeEventListener("dblclick", onDoubleClick);
      resizer.removeEventListener("keydown", onResizerKeydown);
    };
    destroyResize = destroy;
  }

  // ── Empty state placeholder (shown when features.length === 0) ──────────────
  const emptyEl = scrollContainer.createDiv({ cls: "molbio-modal-empty-state" });
  const emptyIcon = emptyEl.createDiv({ cls: "molbio-library-empty-icon" });
  setIcon(emptyIcon, "tag");
  emptyEl.createEl("p", { text: "No annotations.", cls: "molbio-modal-empty-state-title" });
  emptyEl.createEl("p", { text: "Auto-annotate this sequence or add the first feature manually.", cls: "molbio-modal-empty-state-desc" });

  // ── Annotations toolbar ─────────────────────────────────────────
  // Visibility filter + Create + Auto-annotate actions.  Sticks above the
  // table; the filter dropdown holds canonical feature type labels and a
  // "(all)" option.  The buttons dispatch events that the host view can
  // route to existing commands.
  const toolbar = document.createElement("div");
  toolbar.className = "molbio-seq-annotations-toolbar";

  const filterSelect = document.createElement("select");
  filterSelect.className = "molbio-seq-annotations-filter";
  {
    const filterLabelId = nextPanelControlId("filter");
    const sr = document.createElement("span");
    sr.id = filterLabelId;
    sr.className = "molbio-sr-only";
    sr.textContent = "Visibility filter — show only matching feature types";
    toolbar.appendChild(sr);
    filterSelect.setAttribute("aria-labelledby", filterLabelId);
  }
  // The options are rebuilt on every update() so the type list reflects the
  // CURRENT plasmid (not a hardcoded canonical list).  Start with "(all)".
  {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "Visibility filter — All";
    filterSelect.appendChild(opt);
  }
  toolbar.appendChild(filterSelect);

  const sortSelect = document.createElement("select");
  sortSelect.className = "molbio-seq-annotations-filter molbio-seq-annotations-sort-select";
  {
    const sortSelectLabelId = nextPanelControlId("sort-select");
    const sr = document.createElement("span");
    sr.id = sortSelectLabelId;
    sr.className = "molbio-sr-only";
    sr.textContent = "Annotation sort";
    toolbar.appendChild(sr);
    sortSelect.setAttribute("aria-labelledby", sortSelectLabelId);
  }
  for (const [value, label] of [
    ["position", "Sort - Position"],
    ["name", "Sort - Name"],
    ["type", "Sort - Type"],
    ["source", "Sort - Source"],
  ] as const) {
    const opt = document.createElement("option");
    opt.value = value;
    opt.textContent = label;
    sortSelect.appendChild(opt);
  }
  toolbar.appendChild(sortSelect);

  const createBtn = document.createElement("button");
  createBtn.type = "button";
  createBtn.className = "molbio-seq-annotations-toolbar-btn molbio-seq-annotations-toolbar-btn--primary";
  createBtn.textContent = "Add feature";
  createBtn.setAttribute("aria-description", "Add a feature at the current selection");
  createBtn.addEventListener("click", () => {
    seqContainer.dispatchEvent(new CustomEvent("molbio-annotation-create-new", { bubbles: true }));
  });
  toolbar.appendChild(createBtn);

  const autoAnnotateBtn = document.createElement("button");
  autoAnnotateBtn.type = "button";
  autoAnnotateBtn.className = "molbio-seq-annotations-toolbar-btn";
  autoAnnotateBtn.textContent = "Auto-annotate";
  autoAnnotateBtn.setAttribute("aria-description", "Run auto-annotation against the feature library");
  autoAnnotateBtn.addEventListener("click", () => {
    seqContainer.dispatchEvent(new CustomEvent("molbio-annotation-auto-annotate", { bubbles: true }));
  });
  toolbar.appendChild(autoAnnotateBtn);

  scrollContainer.appendChild(toolbar);

  // Set of feature types currently filtered out (any type not in this set is
  // visible).  Persisted only in memory — gets reset on a new plasmid view.
  let activeTypeFilter = "";
  // Set of stable feature keys whose row is marked hidden via the eye toggle.
  const hiddenFeatureKeys = new Set<string>();

  filterSelect.addEventListener("change", () => {
    activeTypeFilter = filterSelect.value;
    renderRows();
  });

  // ── Table (always in DOM; hidden when features is empty) ─────────────────────
  const table = document.createElement("table");
  table.className = "molbio-seq-annotations-table";

  const thead = document.createElement("thead");
  const headerRow = document.createElement("tr");

  const columns: Array<{ key: keyof Feature | "strand"; label: string }> = [
    { key: "name",   label: "Name"  },
    { key: "type",   label: "Type"  },
    { key: "start",  label: "Start" },
    { key: "end",    label: "End"   },
    { key: "strand", label: "\u00B1" }, // ±
  ];

  let sortKey: keyof Feature | "strand" = "start";
  let sortAsc = true;
  const headerCells: HTMLTableCellElement[] = [];
  sortSelect.addEventListener("change", () => {
    sortKey = sortSelect.value === "name"
      ? "name"
      : sortSelect.value === "type"
        ? "type"
        : sortSelect.value === "source"
          ? "source"
          : "start";
    sortAsc = true;
    applySortHeaderState();
    renderRows();
  });

  const tbody = document.createElement("tbody");

  // currentFeatures is the mutable working set; update() swaps it then calls renderRows().
  let currentFeatures: Feature[] = [];
  let rowByFeatureObject = new WeakMap<Feature, HTMLTableRowElement>();
  const rowByFeatureKey = new Map<string, HTMLTableRowElement>();
  const rowsByName = new Map<string, HTMLTableRowElement[]>();
  let sourceFeatures: readonly Feature[] = [];
  let sourceIndices = new Map<Feature, number>();
  let activeRowEl: HTMLTableRowElement | null = null;
  let scrollIntoViewRafId: number | null = null;

  function featureKeyFor(f: Feature): string {
    const index = sourceIndices.get(f) ?? resolveDisplayedFeatureIndex(sourceFeatures, f) ?? -1;
    if (f.id && featureDisplayKey(f, index, sourceFeatures) === f.id) return `id:${f.id}`;
    return `local:${index}:${f.name}:${f.type ?? ""}:${f.start}:${f.end}:${f.strand}:${f.color ?? ""}`;
  }

  function renderRows(): void {
    const focusedFeatureKey = tbody.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).closest<HTMLElement>("tr")?.dataset.featureKey : undefined;
    sourceFeatures = getSourceFeatures?.() ?? currentFeatures;
    sourceIndices = new Map(sourceFeatures.map((feature, index) => [feature, index]));
    if (scrollIntoViewRafId !== null) {
      cancelAnimationFrame(scrollIntoViewRafId);
      scrollIntoViewRafId = null;
    }
    activeRowEl = null;
    rowByFeatureObject = new WeakMap<Feature, HTMLTableRowElement>();
    rowByFeatureKey.clear();
    rowsByName.clear();
    while (tbody.firstChild) tbody.removeChild(tbody.firstChild);

    const sorted = [...currentFeatures];
    sorted.sort((a, b) => {
      if (sortKey === "source") {
        const sa = formatFeatureSourceLabel(a.source);
        const sb = formatFeatureSourceLabel(b.source);
        const result = sa.localeCompare(sb)
          || (a.start - b.start)
          || (a.end - b.end)
          || a.name.localeCompare(b.name);
        return sortAsc ? result : -result;
      }
      const va: unknown = a[sortKey as keyof Feature];
      const vb: unknown = b[sortKey as keyof Feature];
      if (typeof va === "number" && typeof vb === "number") {
        return sortAsc ? va - vb : vb - va;
      }
      return sortAsc
        ? String(va ?? "").localeCompare(String(vb ?? ""))
        : String(vb ?? "").localeCompare(String(va ?? ""));
    });

    const allUntracked = currentFeatures.every(f => formatFeatureSourceLabel(f.source) === "Untracked");
    for (const f of sorted) {
      // Visibility filter — skip rows whose type doesn't
      // match the active filter (empty filter = show all).
      if (activeTypeFilter && (f.type || "misc") !== activeTypeFilter) continue;

      const featureKey = featureKeyFor(f);
      const yamlIndex = sourceIndices.get(f) ?? resolveDisplayedFeatureIndex(sourceFeatures, f) ?? undefined;
      const sourceLabel = formatFeatureSourceLabel(f.source);
      const typeLabel = f.type || "misc";
      const tr = document.createElement("tr");
      tr.className = "molbio-seq-annotations-row";
      tr.dataset.featureKey = featureKey;
      if (f.id) tr.dataset.featureId = f.id;
      tr.setAttribute("tabindex", "0");
      tr.setAttribute("role", "button");
      tr.setAttribute("aria-selected", "false");
      tr.setAttribute("aria-description", `Select annotation ${f.name}, ${typeLabel}, ${sourceLabel}, ${f.start} to ${f.end}`);
      tr.dataset.fullText = `${f.name} (${typeLabel}, ${sourceLabel}, ${f.start}..${f.end})`;
      // Hidden state attribute so CSS can dim the row.
      if (hiddenFeatureKeys.has(featureKey)) tr.dataset.featureHidden = "true";

      // Color swatch cell.
      const swatchTd = document.createElement("td");
      swatchTd.className = "molbio-seq-annotations-swatch-cell";
      const swatch = document.createElement("span");
      swatch.className = "molbio-seq-annotations-swatch";
      if (f.color || yamlIndex !== undefined) swatch.style.background = annotationSwatchColor(f.color, yamlIndex);
      swatchTd.appendChild(swatch);
      tr.appendChild(swatchTd);

      // Name + coord-range chip "start..end".
      const nameTd = document.createElement("td");
      nameTd.className = "molbio-seq-annotations-td-name";
      nameTd.dataset.fullText = f.name;
      const nameSpan = document.createElement("span");
      nameSpan.className = "molbio-seq-annotations-name-text";
      nameSpan.textContent = f.name;
      nameTd.appendChild(nameSpan);
      const rangeChip = document.createElement("span");
      rangeChip.className = "molbio-seq-annotations-range-chip";
      // A "wraparound" feature is one whose start is numerically
      // greater than its end (e.g., 332..36) — the feature spans the origin
      // of a circular plasmid.  Mark it with data-wrap so the CSS can
      // prepend a subtle ↻ glyph (decorative; the textual range stays the
      // source of truth; the passive description avoids Obsidian hover chrome.
      const isWraparound = f.start > f.end;
      if (isWraparound) rangeChip.dataset.wrap = "true";
      rangeChip.textContent = `${f.start}..${f.end}`;
      rangeChip.setAttribute(
        "aria-description",
        isWraparound
          ? `Coordinates ${f.start} to ${f.end} (wraps around origin)`
          : `Coordinates ${f.start} to ${f.end}`,
      );
      nameTd.appendChild(rangeChip);
      const sourceChip = document.createElement("span");
      sourceChip.className = `molbio-seq-annotations-source-chip molbio-seq-annotations-source-chip--${(f.source ?? "untracked").replace(/[^a-z0-9_-]/gi, "-")}`;
      sourceChip.textContent = sourceLabel;
      sourceChip.dataset.source = f.source ?? "untracked";
      sourceChip.setAttribute("aria-description", `Source: ${sourceLabel}`);
      if (!allUntracked) nameTd.appendChild(sourceChip);
      tr.appendChild(nameTd);

      // Type.
      const typeTd = document.createElement("td");
      typeTd.textContent = typeLabel;
      tr.appendChild(typeTd);

      // Start.
      const startTd = document.createElement("td");
      startTd.textContent = String(f.start);
      tr.appendChild(startTd);

      // End.
      const endTd = document.createElement("td");
      endTd.textContent = String(f.end);
      tr.appendChild(endTd);

      // Strand.
      const strandTd = document.createElement("td");
      strandTd.textContent = f.strand === 1 ? "+" : f.strand === -1 ? "\u2212" : "\u00B7";
      tr.appendChild(strandTd);

      // Visibility toggle (eye icon).  Last column.
      const visibilityTd = document.createElement("td");
      visibilityTd.className = "molbio-seq-annotations-visibility-cell";
      const visibilityBtn = document.createElement("button");
      visibilityBtn.type = "button";
      visibilityBtn.className = "molbio-seq-annotations-visibility-btn";
      const isHidden = hiddenFeatureKeys.has(featureKey);
      const visibilityLabelId = `molbio-annotation-visibility-${Math.random().toString(36).slice(2)}`;
      const setVisibilityButtonContent = (isHidden: boolean): void => {
        const verb = isHidden ? `Show ${f.name}` : `Hide ${f.name}`;
        visibilityBtn.removeAttribute("aria-label");
        visibilityBtn.setAttribute("aria-labelledby", visibilityLabelId);
        setIcon(visibilityBtn, isHidden ? "eye-off" : "eye");
        const sr = document.createElement("span");
        sr.id = visibilityLabelId;
        sr.className = "molbio-sr-only";
        sr.textContent = verb;
        visibilityBtn.appendChild(sr);
      };
      visibilityBtn.setAttribute("aria-pressed", isHidden ? "false" : "true");
      setVisibilityButtonContent(isHidden);
      visibilityBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const wasHidden = hiddenFeatureKeys.has(featureKey);
        const nowHidden = !wasHidden;
        if (wasHidden) hiddenFeatureKeys.delete(featureKey);
        else hiddenFeatureKeys.add(featureKey);
        const hiddenNames = currentFeatures
          .filter((candidate) => hiddenFeatureKeys.has(featureKeyFor(candidate)))
          .map((candidate) => candidate.name);
        // Dispatch event so the parent view can rerender with the new hidden set.
        seqContainer.dispatchEvent(
          new CustomEvent("molbio-annotation-toggle-visibility", {
            detail: {
              name: f.name,
              feature: f,
              featureId: f.id ?? null,
              featureKey,
              yamlIndex,
              hidden: nowHidden,
              allHidden: hiddenNames,
              allHiddenKeys: Array.from(hiddenFeatureKeys),
            },
            bubbles: true,
          }),
        );
        // In-place row mutation — flipping a visibility chip should NOT
        // empty + rebuild the whole tbody (a renderRows() pass scales O(n) on
        // every click and triggers a giant reflow). The eyeball is a pure
        // visual flip on this row; sort order and the feature set haven't
        // changed. Filtering by activeTypeFilter and sort-key changes still
        // call renderRows() through update().
        visibilityBtn.setAttribute("aria-pressed", nowHidden ? "false" : "true");
        setVisibilityButtonContent(nowHidden);
        if (nowHidden) tr.dataset.featureHidden = "true";
        else delete tr.dataset.featureHidden;
      });
      visibilityTd.appendChild(visibilityBtn);
      tr.appendChild(visibilityTd);

      // Click / keyboard: select the feature without forcing a jump.
      const dispatchSelect = (): void => {
        seqContainer.dispatchEvent(
          new CustomEvent("molbio-select-feature", {
            detail: { feature: f, yamlIndex, source: "sequence" },
            bubbles: false,
          }),
        );
      };
      tr.addEventListener("click", dispatchSelect);
      tr.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          dispatchSelect();
        }
      });

      tbody.appendChild(tr);
      if (focusedFeatureKey === featureKey) tr.focus({ preventScroll: true });
      rowByFeatureObject.set(f, tr);
      rowByFeatureKey.set(featureKey, tr);
      const namedRows = rowsByName.get(f.name) ?? [];
      namedRows.push(tr);
      rowsByName.set(f.name, namedRows);
    }
  }

  function applySortHeaderState(): void {
    for (const headerCell of headerCells) {
      const active = headerCell.dataset.sortKey === String(sortKey);
      headerCell.classList.toggle("molbio-seq-annotations-sort-asc", active && sortAsc);
      headerCell.classList.toggle("molbio-seq-annotations-sort-desc", active && !sortAsc);
      headerCell.setAttribute("aria-sort", active ? (sortAsc ? "ascending" : "descending") : "none");
    }
  }

  function applySort(key: keyof Feature | "strand"): void {
    if (sortKey === key) {
      sortAsc = !sortAsc;
    } else {
      sortKey = key;
      sortAsc = true;
    }
    applySortHeaderState();
    renderRows();
  }

  // Leading swatch-column header placeholder (no sort, no label) so thead and
  // tbody share the same column count under `table-layout: fixed` and column
  // widths align with their body cells.
  {
    const th = document.createElement("th");
    th.scope = "col";
    th.className = "molbio-seq-annotations-swatch-cell";
    th.setAttribute("aria-hidden", "true");
    headerRow.appendChild(th);
  }

  // Build column headers with sort support.
  for (const col of columns) {
    const th = document.createElement("th");
    th.scope = "col";
    th.dataset.sortKey = String(col.key);
    th.setAttribute("aria-sort", "none");
    const sortBtn = document.createElement("button");
    sortBtn.type = "button";
    sortBtn.className = "molbio-seq-annotations-sort-btn";
    sortBtn.textContent = col.label;
    const sortLabelId = nextPanelControlId(`sort-${String(col.key)}`);
    sortBtn.setAttribute("aria-labelledby", sortLabelId);
    sortBtn.setAttribute("aria-description", `Sort annotations by ${col.label}`);
    const sortSr = document.createElement("span");
    sortSr.id = sortLabelId;
    sortSr.className = "molbio-sr-only";
    sortSr.textContent = `Sort annotations by ${col.label}`;
    sortBtn.appendChild(sortSr);
    sortBtn.addEventListener("click", () => {
      applySort(col.key);
    });
    th.appendChild(sortBtn);
    headerCells.push(th);
    headerRow.appendChild(th);
  }
  // Trailing column header for the eye-icon visibility
  // toggle.  It carries no sort behavior — just a visual anchor for the
  // column width.  We use a span inside an `<th>` so the empty cell still
  // contributes to thead semantics.
  {
    const th = document.createElement("th");
    th.scope = "col";
    th.className = "molbio-seq-annotations-visibility-cell";
    const sr = document.createElement("span");
    sr.className = "molbio-sr-only";
    sr.textContent = "Visibility";
    th.appendChild(sr);
    headerRow.appendChild(th);
  }
  thead.appendChild(headerRow);
  table.appendChild(thead);
  table.appendChild(tbody);
  scrollContainer.appendChild(table);

  // Mark the start column header (index 2: name=0, type=1, start=2) as the
  // initial sort column.
  applySortHeaderState();

  // Expose active-row highlighting for external selection events.
  (panel as any)._setActiveRow = (feature: Feature | string | null, yamlIndex?: number): HTMLTableRowElement | null => {
    const index = feature && typeof feature !== "string"
      ? resolveDisplayedFeatureIndex(sourceFeatures, feature, yamlIndex)
      : null;
    const targetRow = typeof feature === "string"
      ? (rowsByName.get(feature)?.length === 1 ? rowsByName.get(feature)![0] : null)
      : index !== null
        ? rowByFeatureObject.get(sourceFeatures[index]) ?? rowByFeatureKey.get(featureKeyFor(sourceFeatures[index])) ?? null
        : null;

    if (targetRow && targetRow === activeRowEl && activeRowEl.isConnected) {
      return targetRow;
    }

    if (scrollIntoViewRafId !== null) {
      cancelAnimationFrame(scrollIntoViewRafId);
      scrollIntoViewRafId = null;
    }

    if (activeRowEl && activeRowEl.isConnected) {
      activeRowEl.classList.remove("is-active");
      activeRowEl.setAttribute("aria-selected", "false");
    } else {
      panel.querySelectorAll(".molbio-seq-annotations-row.is-active")
        .forEach((rowEl) => {
          rowEl.classList.remove("is-active");
          rowEl.setAttribute("aria-selected", "false");
        });
    }

    activeRowEl = targetRow;
    if (targetRow) {
      targetRow.classList.add("is-active");
      targetRow.setAttribute("aria-selected", "true");
      if (typeof targetRow.scrollIntoView === "function") {
        scrollIntoViewRafId = requestAnimationFrame(() => {
          scrollIntoViewRafId = null;
          if (targetRow.isConnected) {
            targetRow.scrollIntoView({ block: "nearest" });
          }
        });
      }
    }
    return targetRow;
  };

  // ── Fingerprint helper ───────────────────────────────────────────────────────
  function computeFingerprint(feats: Feature[]): string {
    if (!feats || feats.length === 0) return "";
    return feats.map(f =>
      `${f.id ?? ""}:${f.name}:${f.type ?? ""}:${f.source ?? ""}:${f.notes ?? ""}:${f.color ?? ""}:${f.strand}:${f.start}:${f.end}`
    ).join("|");
  }

  // Track the last rendered fingerprint to skip redundant renderRows() calls.
  let lastFingerprint = "";

  // Rebuild the visibility filter options from the current
  // feature list.  Called on every update() when the fingerprint changes.
  function refreshFilterOptions(feats: Feature[]): void {
    const types = new Set<string>();
    for (const f of feats) types.add(f.type || "misc");
    const sortedTypes = Array.from(types).sort();
    // Preserve current selection if still valid; otherwise fall back to "all".
    const preserved = filterSelect.value;
    while (filterSelect.firstChild) filterSelect.removeChild(filterSelect.firstChild);
    const allOpt = document.createElement("option");
    allOpt.value = "";
    allOpt.textContent = "Visibility filter — All";
    filterSelect.appendChild(allOpt);
    for (const t of sortedTypes) {
      const o = document.createElement("option");
      o.value = t;
      o.textContent = t;
      filterSelect.appendChild(o);
    }
    filterSelect.value = sortedTypes.includes(preserved) ? preserved : "";
    activeTypeFilter = filterSelect.value;
  }

  // ── update() — called by rerender() on every render cycle ───────────────────
  function update(newFeatures: Feature[], newOnClose?: () => void): void {
    // Always update the onClose ref so the collapse button uses the latest callback.
    currentOnClose = newOnClose;

    const fingerprint = computeFingerprint(newFeatures ?? []);
    if (fingerprint === lastFingerprint) {
      // Features unchanged — sort state, scroll position, and row selection are
      // all preserved naturally since nothing in the DOM was touched.
      return;
    }
    lastFingerprint = fingerprint;
    currentFeatures = newFeatures ?? [];

    // Rebuild the type filter options for the current feature set.
    refreshFilterOptions(currentFeatures);

    // Toggle empty/table visibility.
    const isEmpty = currentFeatures.length === 0;
    emptyEl.style.display = isEmpty ? "" : "none";
    table.style.display = isEmpty ? "none" : "";
    toolbar.style.removeProperty("display");

    if (!isEmpty) {
      renderRows();
    }
  }

  // ── Initial render ───────────────────────────────────────────────────────────
  // Drive through update() so fingerprint is set and empty/table state is correct.
  update(initialFeatures, onClose);

  const destroy = (): void => {
    if (scrollIntoViewRafId !== null) {
      cancelAnimationFrame(scrollIntoViewRafId);
      scrollIntoViewRafId = null;
    }
    destroyResize();
  };

  return { el: panel, update, setVisible, destroy };
}

// ────────────────────────────────────────────────────────────────────────────
// Jump-to-position input
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build and inject the jump-to-position bar.
 *
 * Returns an updater function that should be called after each rerender to
 * refresh the datalist with current features + enzymes from the new layout.
 */
export function attachJumpInput(
  host: HTMLElement,
  seqContainer: HTMLElement,
  liveOpts: LinearLayoutOptions,
  plasmid: Plasmid,
): (features: Feature[], layout: import("../plasmid/linear-layout").LinearLayout) => void {
  const wrapper = document.createElement("div");
  wrapper.className = "molbio-seq-jump-bar";

  // ── Mode toggle button ────────────────────────────────────────────────────
  // "position" mode = numeric input; "annotation" mode = text + datalist.
  let mode: "position" | "annotation" = "position";

  const modeBtn = document.createElement("button");
  modeBtn.type = "button";
  modeBtn.className = "molbio-seq-jump-mode-btn";
  modeBtn.setAttribute("aria-pressed", "false");
  // Show both icon and mode label ("Position" / "Feature") so the toggle
  // stays self-explanatory; applyMode() keeps both in sync.
  const modeIcon = document.createElement("span");
  modeIcon.className = "molbio-seq-jump-mode-icon";
  setIcon(modeIcon, "hash");
  modeBtn.appendChild(modeIcon);
  const modeText = document.createElement("span");
  modeText.className = "molbio-seq-jump-mode-text";
  modeText.textContent = "Position";
  modeBtn.appendChild(modeText);
  const modeLabel = createHiddenSequenceControlLabel(wrapper, "jump-mode", "Switch to annotation search");
  modeBtn.setAttribute("aria-labelledby", modeLabel.id);
  wrapper.appendChild(modeBtn);

  // ── Input ─────────────────────────────────────────────────────────────────
  const input = document.createElement("input");
  input.type = "text";
  input.inputMode = "numeric";
  // Keep the placeholder short because the adjacent mode button already states
  // "Position" / "Feature" and longer text clips in narrow panes.
  input.placeholder = "Go to…";
  input.className = "molbio-seq-jump-input";
  input.setAttribute("autocomplete", "off");
  const inputLabel = createHiddenSequenceControlLabel(wrapper, "jump-input", "Go to base-pair position");
  input.setAttribute("aria-labelledby", inputLabel.id);
  wrapper.appendChild(input);

  // ── Datalist (annotation mode) ────────────────────────────────────────────
  const datalist = document.createElement("datalist");
  const datalistId = `molbio-seq-annotation-dl-${++sequenceJumpDatalistIdSeq}`;
  datalist.id = datalistId;
  wrapper.appendChild(datalist);

  // Why the last entry was refused, hung under the field so the toolbar keeps its size.
  const reason = document.createElement("span");
  reason.className = "molbio-seq-jump-reason";
  reason.id = `${datalistId}-reason`;
  reason.hidden = true;
  wrapper.appendChild(reason);
  const refuse = (message: string): void => {
    notify.warn(message);
    input.setAttribute("aria-invalid", "true");
    input.setAttribute("aria-describedby", reason.id);
    reason.textContent = message;
    reason.hidden = false;
  };
  const accept = (): void => {
    if (reason.hidden) return;
    input.removeAttribute("aria-invalid");
    input.removeAttribute("aria-describedby");
    reason.textContent = "";
    reason.hidden = true;
  };
  input.addEventListener("input", accept);
  input.addEventListener("blur", accept);

  host.appendChild(wrapper);

  // ── Toggle mode ───────────────────────────────────────────────────────────
  function applyMode(): void {
    if (mode === "position") {
      modeBtn.setAttribute("aria-pressed", "false");
      modeLabel.textContent = "Switch to annotation search";
      setIcon(modeIcon, "hash");
      modeText.textContent = "Position";
      input.type = "text";
      input.inputMode = "numeric";
      input.placeholder = "Go to…";
      inputLabel.textContent = "Go to base-pair position";
      input.removeAttribute("list");
      input.removeAttribute("role");
      input.removeAttribute("aria-autocomplete");
    } else {
      modeBtn.setAttribute("aria-pressed", "true");
      modeLabel.textContent = "Switch to position jump";
      setIcon(modeIcon, "bookmark");
      modeText.textContent = "Feature";
      input.type = "text";
      input.inputMode = "text";
      input.placeholder = "Go to";
      inputLabel.textContent = "Jump to feature or enzyme";
      input.setAttribute("list", datalistId);
      input.removeAttribute("role");
      input.removeAttribute("aria-autocomplete");
    }
    input.value = "";
    refreshSuggestions();
    input.focus();
  }

  modeBtn.addEventListener("click", () => {
    accept();
    mode = mode === "position" ? "annotation" : "position";
    applyMode();
  });

  // ── Keyboard handler ──────────────────────────────────────────────────────
  input.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Escape") accept();
    // Escape clears input in annotation mode.
    if (e.key === "Escape" && mode === "annotation") {
      input.value = "";
      refreshSuggestions();
      return;
    }

    if (e.key !== "Enter") return;
    e.preventDefault();
    accept();

    if (mode === "position") {
      // ── Position mode: existing numeric jump ──────────────────────────────
      const value = input.value.trim();
      if (!value) return;
      const activePlasmid = currentLayout?.plasmid ?? plasmid;
      // The bases in view: all of them, or a `range:` window (which wraps the
      // origin when it starts after it ends). Anything else cannot be shown.
      const first = currentLayout?.rangeStart ?? liveOpts.rangeStart ?? 1;
      const last = currentLayout?.rangeEnd ?? (liveOpts.rangeEnd || activePlasmid.length);
      const wraps = first > last;
      const offsetOf = (position: number): number =>
        position >= first && position <= (wraps ? activePlasmid.length : last) ? position - first
          : wraps && position >= 1 && position <= last ? position + activePlasmid.length - first : -1;
      const outside = (): void => { refuse(`"${value}" is outside ${first.toLocaleString("en-US")}..${last.toLocaleString("en-US")}.`); };
      // A range such as 233..284 or 233-284 selects those bases; on a circle,
      // a start after the end crosses the origin.
      const range = /^(\d+)\s*(?:\.\.|-)\s*(\d+)$/.exec(value);
      if (range) {
        let [start, end] = [offsetOf(Number(range[1])), offsetOf(Number(range[2]))];
        const circular = activePlasmid.topology === "circular";
        if (start < 0 || end < 0 || (circular && start > end && (first !== 1 || last !== activePlasmid.length))) {
          outside();
          return;
        }
        if (start > end && !circular) [start, end] = [end, start];
        seqContainer.dispatchEvent(new CustomEvent("molbio-select-range", {
          detail: start > end
            ? { start, end: activePlasmid.length - 1, wrapTail: { lo: 0, hi: end } }
            : { start, end },
          bubbles: false,
        }));
        seqContainer.querySelector<HTMLElement>(".molbio-seq-root")?.focus({ preventScroll: true });
        input.value = "";
        return;
      }
      if (!/^[+-]?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
        refuse(`"${value}" is not a position. Enter a base number or a range such as 233..284.`);
        return;
      }
      let pos = Number(value);

      // Support negative positions (wraps to end) on circular plasmids.
      if (pos <= 0 && activePlasmid.topology === "circular") {
        pos = activePlasmid.length + pos + 1;
      }

      // Convert to 0-based range offset within the displayed range.
      const rangeOffset = offsetOf(pos);
      if (rangeOffset < 0) {
        outside();
        return;
      }

      // Dispatch to renderLinearSequence's closure.
      seqContainer.dispatchEvent(
        new CustomEvent<number>("molbio-jump-to-offset", {
          detail: rangeOffset,
          bubbles: false,
        }),
      );

      input.value = "";
    } else {
      // ── Annotation mode: feature or enzyme search ─────────────────────────
      const target = input.value.trim();
      if (!target) return;

      const matches = annotationMatches(target);
      if (matches.length > 0) {
        matches[0].jump();
      } else {
        notify.warn(`No feature or enzyme matching "${target}".`);
      }
    }
  });

  // ── Datalist updater ──────────────────────────────────────────────────────
  let currentLayout: import("../plasmid/linear-layout").LinearLayout | null = null;
  let currentFeatures = plasmid.features;

  interface CachedAnnotationSuggestion {
    name: string;
    lowerName: string;
    words: string[];
    label: string;
    jump: () => void;
  }
  let cachedFeaturesRef: Feature[] | null = null;
  let cachedLayoutRef: import("../plasmid/linear-layout").LinearLayout | null = null;
  let cachedSuggestions: CachedAnnotationSuggestion[] = [];
  let lastRenderedSuggestions: Array<{ name: string; label: string }> = [];

  function getCachedSuggestions(): CachedAnnotationSuggestion[] {
    if (cachedFeaturesRef === currentFeatures && cachedLayoutRef === currentLayout) {
      return cachedSuggestions;
    }
    cachedFeaturesRef = currentFeatures;
    cachedLayoutRef = currentLayout;
    const entries: CachedAnnotationSuggestion[] = [];
    for (const feature of currentFeatures) {
      const lowerName = feature.name.toLowerCase();
      entries.push({
        name: feature.name,
        lowerName,
        words: lowerName.split(/[^\p{L}\p{N}]+/u),
        label: `${feature.name} · ${feature.start}..${feature.end}`,
        jump: () => {
          seqContainer.dispatchEvent(new CustomEvent("molbio-reveal-feature", {
            detail: { feature, source: "jump" }, bubbles: false,
          }));
          input.value = "";
        },
      });
    }
    if (currentLayout) {
      const seenEnzymes = new Set<string>();
      const firstOffsetByLower = new Map<string, number>();
      const orderedEnzymes: string[] = [];
      for (const row of currentLayout.rows) {
        for (const site of row.restrictionSites ?? []) {
          const lower = site.enzyme.toLowerCase();
          if (!firstOffsetByLower.has(lower)) {
            firstOffsetByLower.set(lower, site.position - currentLayout.rangeStart);
          }
          if (!seenEnzymes.has(site.enzyme)) {
            seenEnzymes.add(site.enzyme);
            orderedEnzymes.push(site.enzyme);
          }
        }
      }
      for (const name of orderedEnzymes) {
        const lowerName = name.toLowerCase();
        const firstOffset = firstOffsetByLower.get(lowerName);
        entries.push({
          name,
          lowerName,
          words: lowerName.split(/[^\p{L}\p{N}]+/u),
          label: name,
          jump: () => {
            if (typeof firstOffset === "number") {
              seqContainer.dispatchEvent(new CustomEvent<number>("molbio-jump-to-offset", {
                detail: firstOffset, bubbles: false,
              }));
            }
            input.value = "";
          },
        });
      }
    }
    cachedSuggestions = entries;
    return entries;
  }

  function annotationMatches(target: string): CachedAnnotationSuggestion[] {
    const query = target.toLowerCase();
    const suggestions = getCachedSuggestions();
    if (!query) return suggestions;
    const matches = suggestions.filter(
      (entry) => entry.lowerName.startsWith(query) || entry.words.some((word) => word.startsWith(query)),
    );
    return matches.sort((a, b) => Number(b.lowerName === query) - Number(a.lowerName === query));
  }

  let suggestionsDirty = true;

  function refreshSuggestions(): void {
    if (mode !== "annotation") {
      suggestionsDirty = true;
      if (lastRenderedSuggestions.length > 0 || datalist.childElementCount > 0) {
        lastRenderedSuggestions = [];
        datalist.replaceChildren();
      }
      return;
    }
    suggestionsDirty = false;
    const matches = annotationMatches(input.value.trim());
    if (
      matches.length === lastRenderedSuggestions.length
      && datalist.childElementCount === matches.length
      && matches.every((match, idx) =>
        match.name === lastRenderedSuggestions[idx].name
        && match.label === lastRenderedSuggestions[idx].label)
    ) {
      return;
    }
    lastRenderedSuggestions = matches.map((match) => ({ name: match.name, label: match.label }));
    const fragment = document.createDocumentFragment();
    for (const match of matches) {
      const option = document.createElement("option");
      option.value = match.name;
      option.label = match.label;
      fragment.appendChild(option);
    }
    datalist.replaceChildren(fragment);
  }
  input.addEventListener("input", () => {
    if (mode === "annotation") refreshSuggestions();
  });
  input.addEventListener("focus", () => {
    if (mode === "annotation" && suggestionsDirty) refreshSuggestions();
  });

  function updateDatalist(
    features: Feature[],
    layout: import("../plasmid/linear-layout").LinearLayout,
  ): void {
    currentLayout = layout;
    currentFeatures = features;
    if (mode === "annotation") refreshSuggestions();
    else suggestionsDirty = true;
  }

  return updateDatalist;
}

// ────────────────────────────────────────────────────────────────────────────
// Helper: walk up the DOM to find the true scrolling ancestor
// ────────────────────────────────────────────────────────────────────────────

/** Cache mapping mounted elements to their nearest vertical scroll container. */
export const scrollRootCache = new WeakMap<HTMLElement, HTMLElement>();

/**
 * Walk up from `el` to find the nearest ancestor whose computed `overflow-y`
 * is "auto" or "scroll". Falls back to `document.documentElement`.
 * Used so the mini-map reads scroll position from the actual scrolling root
 * (e.g. `.workspace-leaf-content`) rather than a non-scrolling container.
 */
export function findScrollRoot(el: HTMLElement): HTMLElement {
  const cached = scrollRootCache.get(el);
  if (cached && cached.isConnected && el.isConnected) {
    return cached;
  }
  let cur: HTMLElement | null = el;
  let firstOverflowEl: HTMLElement | null = null;
  while (cur && cur !== document.body) {
    const style = window.getComputedStyle(cur);
    const overflow = style?.overflowY;
    if (overflow === "auto" || overflow === "scroll") {
      // Prefer an element that is actually scrollable (content taller than viewport).
      if (cur.scrollHeight > cur.clientHeight) {
        scrollRootCache.set(el, cur);
        return cur;
      }
      // Remember the first overflow-capable element as fallback.
      if (!firstOverflowEl) firstOverflowEl = cur;
    }
    cur = cur.parentElement;
  }
  // Only the definitive hit above is cached: the fallback is taken while the
  // content has not filled its scroller yet, and would pin the wrong root.
  return firstOverflowEl ?? (document.documentElement);
}

function captureVisibleRowAnchor(
  seqContainer: HTMLElement,
  scrollEl: HTMLElement,
): { el: HTMLElement; rowIdx: number; offsetFromScrollTop: number } | null {
  const rect = scrollEl.getBoundingClientRect();
  const x = Math.max(0, Math.min(window.innerWidth - 1, rect.left + Math.min(24, Math.max(1, rect.width / 2))));
  const yStart = Math.max(0, Math.min(window.innerHeight - 1, rect.top + 1));
  const yEnd = Math.max(yStart, Math.min(window.innerHeight - 1, rect.bottom - 1));
  for (let y = yStart; y <= yEnd; y += 24) {
    const hit = document.elementFromPoint(x, y);
    const row = hit?.closest?.(".molbio-seq-row-container") as HTMLElement | null;
    if (!row || !seqContainer.contains(row)) continue;
    const rowIdx = Number(row.dataset.rowIdx);
    if (!Number.isFinite(rowIdx)) continue;
    const rowTop = row.getBoundingClientRect().top;
    return { el: row, rowIdx, offsetFromScrollTop: rowTop - rect.top };
  }
  return null;
}

// ────────────────────────────────────────────────────────────────────────────
// Helper: extract ```plasmid block body from note content
// ────────────────────────────────────────────────────────────────────────────

/**
 * Find the first ```plasmid ... ``` block in a markdown string and return
 * its body (the text between the fences, not including the fence lines).
 * Returns null if none found.
 */
function extractPlasmidBlock(content: string): string | null {
  try {
    return extractPlasmidBlockBody(content);
  } catch {
    return null;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Helper: parse layout options from YAML
// ────────────────────────────────────────────────────────────────────────────

function buildLayoutOptions(yaml: SequenceBlockYaml): LinearLayoutOptions {
  const opts: LinearLayoutOptions = {};

  // range: "396..454" or "396-454"
  if (yaml.range != null) {
    const rangeStr = String(yaml.range).trim();
    const m = rangeStr.match(/^(\d+)\s*(?:\.\.|[-–—])\s*(\d+)$/);
    if (m) {
      opts.rangeStart = parseInt(m[1], 10);
      opts.rangeEnd = parseInt(m[2], 10);
    }
  }

  // wrap: number
  if (yaml.wrap != null) {
    const w = parseInt(String(yaml.wrap), 10);
    if (Number.isInteger(w) && w > 0) opts.wrap = w;
  }

  // features: boolean (default true)
  if (yaml.features != null) {
    opts.showFeatures = yaml.features === true || yaml.features === "true";
  }

  // restriction: string | string[]
  if (yaml.restriction != null) {
    const r = yaml.restriction;
    if (r === "MCS" || r === "mcs") {
      opts.restriction = "MCS";
    } else if (r === "all" || r === "ALL") {
      opts.restriction = "all";
    } else if (typeof r === "string") {
      // Single enzyme name.
      opts.restriction = [r.trim()];
    } else if (Array.isArray(r)) {
      opts.restriction = r.map((x: unknown) => String(x).trim()).filter((x: string) => x.length > 0);
    }
  }

  // translation: +1/+2/+3/-1/-2/-3 (string or number), "3forward", or "6frame"
  if (yaml.translation != null) {
    const t = yaml.translation;
    const s = String(t).trim();
    if (s === "3forward" || s === "6frame") {
      opts.translation = s;
    } else {
      const n = typeof t === "number" ? t : parseInt(s, 10);
      if (n === 1 || n === 2 || n === 3 || n === -1 || n === -2 || n === -3) {
        opts.translation = n;
      }
    }
  }

  // gc: boolean (default false)
  if (yaml.gc != null) {
    opts.gc = yaml.gc === true || yaml.gc === "true";
  }

  // gcWindow: number (default 10, clamped to [3, 50])
  if (yaml.gcWindow != null) {
    const w = parseInt(String(yaml.gcWindow), 10);
    if (Number.isInteger(w) && w >= 3 && w <= 50) opts.gcWindow = w;
  }

  // complement: boolean (default false)
  if (yaml.complement != null) {
    opts.complement = yaml.complement === true || yaml.complement === "true";
  }

  return opts;
}

// ────────────────────────────────────────────────────────────────────────────
// Helper: resolve a sequence block to one unambiguous plasmid note
// ────────────────────────────────────────────────────────────────────────────

export interface SequencePlasmidFileResolution {
  file: TFile | null;
  ambiguousPaths: string[];
}

/**
 * Resolve a sequence-block reference without ever choosing the first of
 * multiple same-name notes.
 *
 * `sourceReference` is authoritative when present. It may be a vault path,
 * a path without `.md`, or an Obsidian wikilink. `plasmidName` exists for
 * backward compatibility with name-only blocks.
 */
export async function resolveSequencePlasmidFile(
  app: App,
  contextSourcePath: string,
  plasmidName: string,
  sourceReference: string | null,
): Promise<SequencePlasmidFileResolution> {
  if (sourceReference) {
    const sourceLinkpath = sequenceSourceLinkpath(sourceReference);
    // Generated blocks use `source: "."` to identify the note that contains
    // the block. This is exact even when the biological name is duplicated or
    // the note filename was sanitized independently from that name.
    if (sourceLinkpath === "." || sourceLinkpath === "./") {
      const self = app.vault.getAbstractFileByPath(contextSourcePath);
      return {
        file: self instanceof TFile ? self : null,
        ambiguousPaths: [],
      };
    }

    const directCandidates = sequenceSourceCandidatePaths(
      sourceLinkpath,
      contextSourcePath,
    );
    const directMatches: TFile[] = [];
    for (const path of directCandidates) {
      const direct = app.vault.getAbstractFileByPath(path);
      if (
        direct instanceof TFile
        && !directMatches.some((candidate) => candidate.path === direct.path)
      ) {
        directMatches.push(direct);
      }
    }
    if (directMatches.length === 1) {
      return { file: directMatches[0], ambiguousPaths: [] };
    }
    if (directMatches.length > 1) {
      return {
        file: null,
        ambiguousPaths: directMatches.map((file) => file.path).sort(),
      };
    }

    // `source` is an identity field, so a failed exact lookup must not fall
    // through to Obsidian's first-link heuristic. That API is allowed to pick
    // one of several same-basename notes and can therefore render a completely
    // different construct. Report competing candidates, but never choose one.
    const sourceBasename = sourceLinkpath
      .split("/")
      .pop()
      ?.replace(/\.md$/i, "")
      .toLowerCase() ?? "";
    const basenameMatches = sourceBasename
      ? app.vault.getMarkdownFiles().filter(
        (file) => file.basename.toLowerCase() === sourceBasename,
      )
      : [];
    return {
      file: null,
      ambiguousPaths: basenameMatches.length > 1
        ? basenameMatches.map((file) => file.path).sort()
        : [],
    };
  }

  const files = app.vault.getMarkdownFiles();
  const basenameMatches = files.filter(
    (file) => file.basename.toLowerCase() === plasmidName.toLowerCase(),
  );
  if (basenameMatches.length === 1) {
    return { file: basenameMatches[0], ambiguousPaths: [] };
  }
  if (basenameMatches.length > 1) {
    return {
      file: null,
      ambiguousPaths: basenameMatches.map((file) => file.path).sort(),
    };
  }

  // Preserve alias / relative-link compatibility once basename ambiguity has
  // been ruled out.
  const linked = app.metadataCache.getFirstLinkpathDest(plasmidName, contextSourcePath);
  if (linked instanceof TFile) return { file: linked, ambiguousPaths: [] };

  const nameMatches = await findPlasmidFilesByName(app, plasmidName);
  if (nameMatches.length === 1) {
    return { file: nameMatches[0], ambiguousPaths: [] };
  }
  return {
    file: null,
    ambiguousPaths: nameMatches.map((file) => file.path).sort(),
  };
}

/** Convert `[[Folder/note.md|label]]` into the vault linkpath. */
export function sequenceSourceLinkpath(reference: string): string {
  const trimmed = reference.trim();
  const unwrapped = trimmed.startsWith("[[") && trimmed.endsWith("]]")
    ? trimmed.slice(2, -2)
    : trimmed;
  return unwrapped.split("|", 1)[0].split("#", 1)[0].replace(/^\/+/, "").trim();
}

function sequenceSourceCandidatePaths(
  sourceLinkpath: string,
  contextSourcePath: string,
): string[] {
  const withExtension = sourceLinkpath.toLowerCase().endsWith(".md")
    ? sourceLinkpath
    : `${sourceLinkpath}.md`;
  const candidates = new Set<string>([
    normalizeSequenceVaultPath(sourceLinkpath),
    normalizeSequenceVaultPath(withExtension),
  ]);
  const contextSlash = contextSourcePath.lastIndexOf("/");
  const contextDir = contextSlash >= 0 ? contextSourcePath.slice(0, contextSlash) : "";
  if (contextDir || sourceLinkpath.startsWith(".")) {
    candidates.add(normalizeSequenceVaultPath(`${contextDir}/${sourceLinkpath}`));
    candidates.add(normalizeSequenceVaultPath(`${contextDir}/${withExtension}`));
  }
  candidates.delete("");
  return [...candidates];
}

function normalizeSequenceVaultPath(path: string): string {
  const parts: string[] = [];
  for (const rawPart of path.replace(/\\/g, "/").split("/")) {
    const part = rawPart.trim();
    if (!part || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join("/");
}

/**
 * Find all markdown files in the vault whose ```plasmid block has a `name:`
 * field matching `targetName` (case-insensitive).
 *
 * Uses the parse-cache backed `loadVaultPlasmids` to avoid reading and parsing
 * every markdown note in the vault on each sequence block resolution.
 *
 * Returns every matching TFile so the caller can reject ambiguity instead of
 * silently selecting whichever file happened to be scanned first.
 */
async function findPlasmidFilesByName(app: App, targetName: string): Promise<TFile[]> {
  const nameLower = targetName.toLowerCase();
  const plasmids = await loadVaultPlasmids(app);
  const matches: TFile[] = [];

  for (const vp of plasmids) {
    // Match the block's explicit `name:` field only (not VaultPlasmid.name's
    // file-basename fallback).
    const blockName = vp.plasmid?.name;
    if (blockName && blockName.toLowerCase() === nameLower) {
      const file = app.vault.getAbstractFileByPath(vp.path);
      if (file instanceof TFile) {
        matches.push(file);
      }
    }
  }

  return matches;
}

/**
 * Extract the `name:` field value from a ```plasmid block body.
 * Returns null if not found.
 *
 * This function is intentionally kept simple (no full YAML parse) so it can
 * be tested in isolation without the Obsidian runtime.
 */
export function extractNameFromPlasmidBlock(blockSource: string): string | null {
  for (const line of blockSource.split("\n")) {
    const m = line.match(/^name\s*:\s*(.+)$/);
    if (!m) continue;
    const raw = m[1].trim();
    const doubleQuoted = raw.match(/^("(?:[^"\\]|\\.)*")(?:\s+#.*)?$/);
    if (doubleQuoted) {
      try {
        const parsed = JSON.parse(doubleQuoted[1]);
        if (typeof parsed === "string") return parsed;
      } catch {
        return null;
      }
    }
    const singleQuoted = raw.match(/^'((?:[^']|'')*)'(?:\s+#.*)?$/);
    if (singleQuoted) return singleQuoted[1].replace(/''/g, "'");
    return raw.replace(/\s+#.*$/, "").trim();
  }
  return null;
}
