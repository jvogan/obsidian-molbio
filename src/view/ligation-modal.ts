// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "../util/local-date.ts";
import { buildCloningProductNote, cloningProductNamingOptions, openCloningProduct } from "./native-cloning-save";
/**
 * ligation-modal.ts — In-silico restriction cloning modal.
 *
 * A 3-step wizard:
 *   Step 1 — Select backbone plasmid + enzymes → digest → pick fragment
 *   Step 2 — Select insert plasmid + enzymes → digest → pick fragment
 *   Step 3 — Preview junctions + name → Create construct
 *
 * The modal does not require a pre-parsed plasmid — it lets the user select
 * plasmids from the vault via a dropdown, exactly like BatchOpsModal.
 */

import { App, TFile } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { anchorModalTop, holdStepHeight, releaseStepHeight } from "./modal-layout-stability";
import { type DnaMethylationContext, ALL_ENZYMES, COMMON_ENZYMES, findEnzyme, findRestrictionSites, pcrProductEndSiteEnzymes, type Enzyme } from "../plasmid/restrict";
import { getMolBioPlugin } from "../plugin-id";
import { inspectSavedEnzymeSets } from "../plasmid/saved-enzyme-sets";
import { mergeRestrictionEnzymes, restrictionEnzymeNameResolver, sanitizeCustomRestrictionEnzymes } from "../plasmid/custom-restriction-enzymes";
import { HOST_METHYLATION_PRESETS, digestFragmentFeatureSummary, digestWarningText, hostMethylationPreset, simulateDigest, type DigestEndDetail, type DigestFragment } from "../plasmid/digest";
import { ligate } from "../plasmid/ligate";
import { complement, reverseComplement } from "../plasmid/bio";
import { dnaEndsCompatible } from "../plasmid/dna-end";
import { plasmidAliasFrontmatter } from "./plasmid-note-aliases";
import type { Feature, Plasmid } from "../plasmid/types";
import { logActivity } from "./activity-log";
import { computeVaultRevision, type VaultRevision } from "../vault-revision";
import { captureResultSourceRevision } from "../result-source-revision";
import { loadVaultPlasmids, type VaultPlasmid } from "../vault-utils";
import { syncPlasmidMetadata } from "./dataview-sync";
import { generatedOutputName, outputIdentityName } from "../vault-names";
import { createActionButton, setButtonDisabledReason, setupRovingListboxNavigation, setupWizardStepStrip, type WizardStepStripController } from "./ui-utils";
import { withBusyButton } from "./modal-utils";
import { formatError, notify } from "../util/notify";
import { resolveActivePlasmidFile } from "./active-plasmid-file";
import {
  cancelAndClearDraft,
  createFormDraft,
  debouncedSave,
  formatDraftAge,
  type DebouncedDraftWriter,
  type FormDraftStorage,
} from "../util/form-draft";
import {
  assertVaultPlasmidSourcesCurrent,
  matchesCloningSourceBinding,
  captureCloningInputGuard,
  captureVaultPlasmidSource,
  createGeneratedOutputFile,
  vaultPlasmidFromSourceSnapshot,
  VaultPlasmidSourceChangedError,
  type VaultPlasmidSourceSnapshot,
} from "./cloning-workflow-safety";
import {
  isLigationSourceEligible,
  ligationDigestReadiness,
  ligationSourceOptionLabel,
  seedPcrProductLigationDraft,
  settleGuardedLigationSourceScan,
} from "./ligation-source-readiness";
import { attachFuzzySourcePicker } from "./fuzzy-source-picker";
import { preloadedFragmentToLigationInput } from "./ligation-preload";
import { readCloningNoteMetadata } from "../cloning-note-metadata";
import { readSavedDigestFragment } from "../plasmid/digest-handoff";
import { SchemeVisual, type SchemeLink, type SchemePresentation, type SchemeViewMode } from "./scheme-visual";
import { mountSchemeSequence, type MountedSchemeSequence } from "./scheme-sequence";

// Form labels carry no trailing colon.

// ────────────────────────────────────────────────────────────────────────────
// Ligation draft persistence (TransientFormDraft)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Snapshot of the Ligation wizard form persisted to localStorage on
 * every meaningful input change. Restored from the "Restore previous
 * Ligation setup?" banner when the user re-opens the modal. Cleared on
 * a successful Create construct action.
 *
 * The persisted shape captures the multi-click decisions (plasmid path,
 * enzyme set) per step plus the typed construct name from Step 3. The
 * fragment row selection isn't persisted. Restore rebuilds the table when
 * the source still resolves so the user can pick a fragment again.
 */
interface LigationFormDraftState {
  version: 1;
  step: 0 | 1 | 2;
  backbonePlasmidPath: string;
  backboneEnzymes: string[];
  insertPlasmidPath: string;
  insertEnzymes: string[];
  constructName: string;
}

/** Single per-vault draft slot. Ligation can span any backbone/insert
 *  combination so a global slot is the cleanest mapping. */
const LIGATION_DRAFT_KEY = "molbio.draft.ligation.default";
let ligationPickerControlId = 0;
/** Drafts are latest-wins (see `createFormDraft`): the draft notice says so. */
const DRAFT_REPLACED_NOTE = "New work replaces this draft.";

// ────────────────────────────────────────────────────────────────────────────
// Preloaded fragment interfaces (for PCR / digest handoff)
//
// `PreloadedFragment` is the shared shape for both backbone and insert preloads;
// the `PreloadedInsert` alias keeps existing public types stable for callers
// that imported it earlier.
// ────────────────────────────────────────────────────────────────────────────

export interface PreloadedFragment {
  name: string;
  sequence: string;
  topology?: "linear" | "circular";
  /** Optional: the source file for provenance in the activity log. */
  sourceFile?: TFile | null;
  /**
   * Exact source note used to derive these already-materialized bases.
   * Upstream workflows must carry their original preview snapshot here;
   * Ligation never re-labels a preloaded sequence with a newer revision.
   */
  sourceSnapshot?: VaultPlasmidSourceSnapshot;
  /** Enzymes used by an upstream digest, bound to sourceSnapshot. */
  digestEnzymes?: readonly string[];
  methylationContext?: DnaMethylationContext;
  hostMethylation?: { dam?: boolean; dcm?: boolean };
  isPcrProduct?: boolean;
  /** Digest handoffs retain their cut ends. A PCR handoff chooses its digest in the insert step. */
  endEnzymes?: { fivePrime: string | null; threePrime: string | null };
  /**
   * Preserve actual digest-end chemistry when the handoff comes from the
   * digest table. This lets ligation distinguish same-enzyme Type IIS cuts
   * with different generated overhangs, and compatible different enzymes
   * that create the same sticky end.
   */
  endDetails?: { fivePrime: DigestEndDetail | null; threePrime: DigestEndDetail | null };
  /**
   * Preserve parent features so the ligated plasmid inherits
   * annotations. Coordinates are interpreted in the PARENT plasmid's frame
   * — see `parentStart`/`parentEnd`/`parentPlasmidLength` below. The ligate
   * engine filters and remaps them into the construct via `remapFeatures`.
   */
  features?: Feature[];
  /**
   * The original parent plasmid length. When provided alongside
   * `parentStart`/`parentEnd`, the synthetic plasmid passed to `ligate()`
   * carries the parent's length so the engine's origin-wrap remap path
   * keeps working when the fragment straddles the origin
   * (`parentStart > parentEnd`).
   */
  parentPlasmidLength?: number;
  /** Row number of this fragment in its digest table (1-based). */
  fragmentNumber?: number;
  /** Position of this fragment within the parent (1-based inclusive start). */
  parentStart?: number;
  /** Position of this fragment within the parent (1-based inclusive end). */
  parentEnd?: number;
  /**
   * Topology of the parent. A circular parent lets fragments and features
   * that cross the origin (`parentStart > parentEnd`) pass ligation checks.
   */
  parentTopology?: "linear" | "circular";
}

/** Back-compat alias — kept as an exported type because external callers
 *  (digest-modal, pcr-modal) import this name. New callers
 *  should prefer `PreloadedFragment`. */
export type PreloadedInsert = PreloadedFragment;

export interface LigationModalOptions {
  /**
   * A revision-checked digest the Workbench remembers. Step 1 offers it in one
   * line ("Use your HindIII + SalI digest of pBR322"); the wizard opens on the
   * plasmid in hand, not on a digest the person only closed.
   */
  workbenchDigest?: PreloadedFragment[];
  /** Preload an insert fragment (Step 2 is skipped, wizard jumps to Step 3
   *  after the user picks a backbone). */
  preloadedInsert?: PreloadedFragment;
  /**
   * Preload a backbone fragment. When set the wizard skips Step 1 and
   * the user picks an insert (or, if `preloadedInsert` is also set, the
   * wizard jumps directly to Step 3).
   */
  preloadedBackbone?: PreloadedFragment;
  /**
   * The digest's other fragments. They are offered as the choices for the
   * role the preloaded fragment leaves open, so no second digest is needed.
   */
  digestFragments?: PreloadedFragment[];
  /** Explicit launching note path so unfocused panels do not resolve another active note. */
  activePlasmidPath?: string;
}

type LigationSourceRole = "backbone" | "insert";

interface LigationDigestBinding {
  readonly path: string;
  readonly revision: VaultPlasmidSourceSnapshot["revision"];
  readonly enzymes: readonly string[];
  /** Also checks the picker generation, so changing away and back stays stale. */
  readonly isCurrent: () => boolean;
}

const STALE_LIGATION_DIGEST = "The digest inputs changed; run the digest again and select a fragment.";

function ligationDigestInputsCurrent(...sources: LigationSourceBinding[]): boolean {
  return sources.every(({ snapshot, digest }) => !digest || (
    snapshot != null
    && matchesCloningSourceBinding(snapshot, digest.path, digest.revision)
    && digest.isCurrent()
  ));
}

interface LigationSourceBinding {
  readonly role: LigationSourceRole;
  readonly snapshot: VaultPlasmidSourceSnapshot | null;
  readonly digest?: LigationDigestBinding;
  readonly detachedName?: string;
  readonly suggestedSourcePath?: string;
}

function preloadedSourceBinding(
  role: LigationSourceRole,
  fragment: PreloadedFragment,
): LigationSourceBinding {
  if (fragment.sourceSnapshot) return {
    role, snapshot: fragment.sourceSnapshot,
    ...(fragment.digestEnzymes ? { digest: {
      path: fragment.sourceSnapshot.path,
      revision: fragment.sourceSnapshot.revision,
      enzymes: [...fragment.digestEnzymes],
      isCurrent: () => true,
    } } : {}),
  };
  return {
    role,
    snapshot: null,
    detachedName: fragment.name,
    ...(fragment.sourceFile?.path ? { suggestedSourcePath: fragment.sourceFile.path } : {}),
  };
}

function capturedSourceBinding(
  role: LigationSourceRole,
  snapshot: VaultPlasmidSourceSnapshot,
  digest: LigationDigestBinding,
): LigationSourceBinding {
  return { role, snapshot, digest };
}

/** The record a ligation input came from: its note path and name, not a fragment's. */
function ligationRecord(
  source: LigationSourceBinding,
  plasmid: Plasmid,
  plasmids: readonly VaultPlasmid[],
): { path?: string; revision?: VaultRevision; name: string; sequence?: string; length: number; topology: Plasmid["topology"] } {
  const path = source.snapshot?.path ?? source.suggestedSourcePath;
  const record = source.snapshot?.plasmid ?? plasmids.find((vp) => vp.path === path)?.plasmid;
  // Digest preloads stand in for the parent's coordinate frame without
  // copying its sequence. Their captured digest revision identifies that frame;
  // a PCR preload instead carries its own sequence and remains a separate input.
  const parentDigest = !plasmid.sequence && source.snapshot && source.digest
    && matchesCloningSourceBinding(source.snapshot, source.digest.path, source.digest.revision);
  const sameFrame = record && (record.sequence === plasmid.sequence || parentDigest)
    && record.length === plasmid.length && record.topology === plasmid.topology;
  const name = sameFrame ? record.name : plasmid.name;
  return { ...(path ? { path } : {}), revision: source.snapshot?.revision, name,
    sequence: sameFrame ? record.sequence : plasmid.sequence, length: plasmid.length, topology: plasmid.topology };
}

/**
 * Default ligation product name. Fragments of one record (one sequence frame)
 * read "<record> <5′ enzyme>–<3′ enzyme>" from the insert's ends, such as
 * "pET28a-LIC HindIII–XhoI"; fragments of two records read
 * "<insert> in <backbone>".
 */
export function defaultLigationConstructName(
  backbone: { path?: string; revision?: VaultRevision; name: string; sequence?: string; length: number; topology: Plasmid["topology"] },
  insert: { path?: string; revision?: VaultRevision; name: string; sequence?: string; length: number; topology: Plasmid["topology"] },
  insertEnds: { fivePrime: string | null; threePrime: string | null },
): string {
  if (!backbone.path || backbone.path !== insert.path || backbone.revision !== insert.revision || backbone.sequence !== insert.sequence
    || backbone.length !== insert.length || backbone.topology !== insert.topology) return `${insert.name} in ${backbone.name}`;
  const enzymes = [...new Set([insertEnds.fivePrime, insertEnds.threePrime].filter((name): name is string => !!name))];
  return enzymes.length > 0 ? `${backbone.name} ${enzymes.join("–")}` : `${backbone.name} ligation`;
}

/**
 * The bases where two different enzymes' compatible ends meet, when that joined
 * site is cut by neither enzyme (SalI's end on XhoI's reads CTCGAC). `position`
 * is the last base before the junction in the circular construct. Null when
 * either enzyme's site is rebuilt there, or when the geometry is not a plain
 * palindromic cutter (Type IIS joins are meant to lose their sites).
 */
export function lostJunctionSite(
  sequence: string,
  position: number,
  enzyme3Name: string | null,
  enzyme5Name: string | null,
): string | null {
  const e3 = enzyme3Name ? findEnzyme(enzyme3Name) : null;
  const e5 = enzyme5Name ? findEnzyme(enzyme5Name) : null;
  if (!e3 || !e5 || e3.name === e5.name || isLigationHybridUnsupported(e3) || isLigationHybridUnsupported(e5)) return null;
  const margin = 12;
  const length = sequence.length;
  if (length < 2 * margin + 2) return null;
  // The bases of each enzyme's site on its own side of the cut: e3's before the junction, e5's after it.
  const before = topCutOffset(e3);
  const after = topCutOffset(e5);
  if (before === null || after === null) return null;
  const upper = sequence.toUpperCase();
  let around = "";
  for (let i = position - margin; i < position + margin; i++) around += upper[((i % length) + length) % length];
  // Index `margin` of `around` is the first base after the junction.
  const rebuilt = findRestrictionSites(around, [e3, e5], "linear").some((site) => {
    const start = site.position - 1;
    return start < margin && start + site.enzyme.recognition.length > margin;
  });
  if (rebuilt) return null;
  return around.slice(margin - before, margin + e5.recognition.length - after);
}

function ligationEndText(detail: DigestEndDetail | null | undefined, enzyme?: string | null): string {
  if (!detail) return enzyme ?? "Unknown end";
  const isTypeIIs = detail.typeIIs === true || findEnzyme(detail.enzyme)?.typeIIs != null;
  const overhang = detail.topStrandOverhang ?? (isTypeIIs ? undefined : detail.overhangSequence);
  const end = detail.overhangKind === "blunt"
    ? "Blunt"
    : `${detail.overhangKind === "5prime" ? "5′" : "3′"} ${overhang ?? `${detail.overhangLength} nt`}`;
  return `${detail.enzyme} · ${end}`;
}

/** Compact overhang polarity and sticky bases for enzyme picker chips. */
function enzymeChipOverhangHint(enzyme: Enzyme): string {
  if (enzyme.overhang === 0) return "blunt";
  const k = Math.abs(enzyme.overhang);
  const dir = enzyme.overhang > 0 ? "5′" : "3′";
  if (enzyme.typeIIs) return `${dir} ${k} nt`;
  const L = enzyme.recognition.length;
  let bases = "";
  if (enzyme.cutGeometry) {
    const lo = Math.min(enzyme.cutGeometry.topCutOffset, enzyme.cutGeometry.bottomCutOffset);
    const hi = Math.max(enzyme.cutGeometry.topCutOffset, enzyme.cutGeometry.bottomCutOffset);
    if (lo >= 0 && hi <= L) bases = enzyme.recognition.slice(lo, hi);
  } else if ((L - k) % 2 === 0) {
    const lo = (L - k) / 2;
    bases = enzyme.recognition.slice(lo, lo + k);
  }
  return /^[ACGT]+$/.test(bases) ? `${dir} ${bases}` : `${dir} ${k} nt`;
}

function ligationEndBadgeClass(detail: DigestEndDetail | null | undefined): string {
  const base = "molbio-ligation-end-badge";
  if (!detail) return base;
  if (detail.overhangKind === "5prime") return `${base} is-5prime`;
  if (detail.overhangKind === "3prime") return `${base} is-3prime`;
  return base;
}

function digestDetailToDnaEnds(
  side: "left" | "right",
  detail: DigestEndDetail,
  mirrored = false,
): Array<Parameters<typeof dnaEndsCompatible>[0]> {
  const list = detail.coincidentDetails?.length ? detail.coincidentDetails : [detail];
  return list.map((item) => {
    const isBlunt = item.overhangLength === 0 || item.overhangKind === "blunt";
    const isTypeIIs = item.typeIIs === true || findEnzyme(item.enzyme)?.typeIIs != null;
    const raw = isBlunt
      ? undefined
      : (item.topStrandOverhang ?? (isTypeIIs ? undefined : item.overhangSequence));
    const oriented = raw && mirrored ? reverseComplement(raw) : raw;
    const resolved = oriented && /^[ACGT]+$/i.test(oriented) ? oriented.toUpperCase() : undefined;
    return {
      kind: isBlunt
        ? "blunt"
        : item.overhangKind === "5prime"
          ? "sticky-5"
          : "sticky-3",
      side,
      overhangLength: item.overhangLength,
      overhangSequence: resolved,
      ...(oriented && !resolved ? { overhangPattern: oriented.toUpperCase() } : {}),
      enzymeName: item.enzyme,
      enzymeFamily: isTypeIIs ? "Type IIS" : "Type II",
    };
  });
}

export function digestDetailsMatch(
  leftSide: "left" | "right",
  left: DigestEndDetail,
  rightSide: "left" | "right",
  right: DigestEndDetail,
  mirrorRight = false,
): boolean {
  const leftEnds = digestDetailToDnaEnds(leftSide, left, false);
  const rightEnds = digestDetailToDnaEnds(rightSide, right, mirrorRight);
  return leftEnds.some((l) => rightEnds.some((r) => dnaEndsCompatible(l, r)));
}

function fragmentsLigationCompatible(backbone: DigestFragment, insert: DigestFragment): boolean {
  const b5 = backbone.endDetails.fivePrime;
  const b3 = backbone.endDetails.threePrime;
  const i5 = insert.endDetails.fivePrime;
  const i3 = insert.endDetails.threePrime;
  if (!b5 || !b3 || !i5 || !i3) return true;
  const forwardOk = digestDetailsMatch("right", b3, "left", i5) && digestDetailsMatch("right", i3, "left", b5);
  const reverseOk = digestDetailsMatch("right", b3, "left", i3, true) && digestDetailsMatch("left", b5, "right", i5, true);
  return forwardOk || reverseOk;
}

function isLigationHybridUnsupported(enzyme: Enzyme): boolean {
  return !!enzyme.typeIIs || !!enzyme.digestUnavailableReason;
}

/** Bases of the recognition site left of the top-strand cut, for a plain cutter; null when it is not one. */
function topCutOffset(enzyme: Enzyme): number | null {
  const n = enzyme.recognition.length;
  const offset = enzyme.cutGeometry?.topCutOffset ?? (enzyme.palindromic ? (n - enzyme.overhang) / 2 : NaN);
  return Number.isInteger(offset) && offset >= 1 && offset < n ? offset : null;
}

// ────────────────────────────────────────────────────────────────────────────
// LigationModal
// ────────────────────────────────────────────────────────────────────────────

/** Handle a fragment picker step returns so the next step can be pre-filled. */
interface FragmentPickerController {
  /** Select these enzymes unless the user already chose their own. */
  seedEnzymes: (names: string[]) => void;
  /** Show the chosen backbone's sticky ends as a live reference in Step 2. */
  setTargetBackbone?: (fragment: DigestFragment, plasmidName: string) => void;
}

export class LigationModal extends MolBioModal {
  private availablePlasmids: VaultPlasmid[] = [];
  private preloadedInsert?: PreloadedFragment;
  private preloadedBackbone?: PreloadedFragment;
  private digestFragments: PreloadedFragment[];
  private workbenchDigest?: PreloadedFragment[];
  /** The remembered digest on offer in step 1; it becomes `workbenchDigest` when the person takes it. */
  private readonly offeredDigest?: PreloadedFragment[];
  private digestOfferGeneration = 0;
  private activeStep = 0;
  // The plasmid focused when the modal opened, captured
  // synchronously at construction (mirrors Gibson). Used to default the
  // backbone picker so opening Ligation from a plasmid pre-fills it.
  private readonly activePlasmidPath: string | null;
  private activeIsPcrProduct = false;
  private insertOrientation: "auto" | "forward" | "reverse" = "auto";
  private inputGeneration = 0;
  private createBtn: HTMLButtonElement | null = null;
  private previewVisual: SchemeVisual | null = null;
  private previewSequence: MountedSchemeSequence | null = null;
  private previewViewMode: SchemeViewMode = "Stairs";
  private previewZoom = 100;
  private previewSelection?: { type: "item" | "link" | "position"; index: number };
  private stepEls: HTMLButtonElement[] = [];
  private stepFooterRows: Array<HTMLElement | null> = [null, null, null];
  private stepPanels: HTMLElement[] = [];
  private stepStripCtrl: WizardStepStripController | null = null;
  // Set once the wizard has rendered, so its build-time step choice is not
  // taken for the user's first step change.
  private wizardReady = false;
  private cleanupCallbacks: Array<() => void> = [];
  private createShortcutsRegistered = false;
  private isOpen = false;
  private handoffInFlight = false;
  private vaultScanRevision = 0;

  // ── TransientFormDraft state ────────────────────────────────────────────
  // Single global slot per vault. The snapshot is mutated in place by the
  // step builders' listeners and flushed through the debounced writer.
  // Cleared on a successful createConstruct.
  private readonly draftStorage: FormDraftStorage<LigationFormDraftState>;
  private readonly draftWriter: DebouncedDraftWriter<LigationFormDraftState>;
  private draftSnapshot: LigationFormDraftState = {
    version: 1,
    step: 0,
    backbonePlasmidPath: "",
    backboneEnzymes: [],
    insertPlasmidPath: "",
    insertEnzymes: [],
    constructName: "",
  };
  private restoreBannerEl: HTMLElement | null = null;
  /** True while Restore rebuilds the wizard: a restored step digests its enzymes again, as the first run did. */
  private digestRestoredSteps = false;
  /** True when Step 2's current enzyme list was seeded from the backbone rather than chosen by the user. */
  private insertEnzymesSeededFromBackbone = false;

  constructor(app: App, options?: LigationModalOptions) {
    super(app, { title: "Ligate digest fragments", size: "lg" });
    this.preloadedInsert = options?.preloadedInsert;
    this.preloadedBackbone = options?.preloadedBackbone;
    this.digestFragments = options?.digestFragments ?? [];
    if (options?.workbenchDigest?.length) this.offeredDigest = options.workbenchDigest;
    this.activePlasmidPath = options?.activePlasmidPath ?? resolveActivePlasmidFile(app)?.path ?? null;
    // TransientFormDraft — bind the per-vault slot up-front so writes
    // from step builders' listeners hit it without threading the storage
    // through every closure.
    this.draftStorage = createFormDraft<LigationFormDraftState>(this.app, {
      key: LIGATION_DRAFT_KEY,
      expectedVersion: 1,
    });
    this.draftWriter = debouncedSave(this.draftStorage, 400);
  }

  /** Push the current draft snapshot through the debounced writer. */
  private scheduleDraftSave(): void {
    this.draftWriter(this.draftSnapshot);
  }

  private clearDraftState(): void {
    cancelAndClearDraft(this.draftStorage, this.draftWriter);
  }

  /**
   * Each step's own nav row gets its own Close button, so it lives inside the
   * docked grey footer band (`.molbio-modal-docked-footer`, built per step by
   * dockFooterToFrame() — see molbio-modal.ts) rather than in a separate row
   * (`.molbio-ligation-footer`) in normal document flow above it.
   * Rendered first (then
   * moved to the front via prepend) so `justify-content: flex-end` on
   * `.molbio-ligation-nav-row` plus this button's own `margin-right: auto`
   * (`.molbio-modal-footer-close` in styles.css) anchor it to the band's
   * left edge, matching the shared renderModalFooter component's
   * Close-anchors-left convention (digest/Gibson modals).
   */
  private prependCloseButton(navRow: HTMLElement): void {
    const closeBtn = navRow.createEl("button", {
      text: "Close",
      cls: "molbio-modal-footer-close",
      attr: { type: "button" },
    });
    navRow.prepend(closeBtn);
    closeBtn.addEventListener("click", () => this.close());
  }

  onOpen(): void {
    super.onOpen();
    this.isOpen = true;
    const { contentEl } = this;
    contentEl.addClass("molbio-ligation-modal");
    contentEl.removeClass("molbio-ligation-success");
    contentEl.style.removeProperty("--molbio-ligation-success-min-height");
    this.modalEl.removeClass("molbio-ligation-success-shell");
    this.modalEl.style.removeProperty("--molbio-ligation-success-min-height");
    this.modalEl.style.removeProperty("--molbio-ligation-success-shell-min-height");

    this.loadVaultSources();
  }

  private loadVaultSources(): void {
    const revision = ++this.vaultScanRevision;
    const { contentEl } = this;
    this.wizardReady = false;
    releaseStepHeight(this);
    contentEl.empty();
    this.availablePlasmids = [];
    this.stepFooterRows = [null, null, null];
    const loadingEl = contentEl.createDiv({
      cls: "molbio-batch-loading",
      text: "Scanning vault for plasmid notes…",
      attr: { role: "status", "aria-live": "polite" },
    });

    void settleGuardedLigationSourceScan({
      load: () => loadVaultPlasmids(this.app),
      isCurrent: () => this.isOpen && revision === this.vaultScanRevision,
      onSuccess: (plasmids) => {
        this.availablePlasmids = plasmids;
        this.seedActivePcrProduct();
        loadingEl.remove();
        this.buildWizard(contentEl);
        // Pin the top edge so later steps and the fragment table grow
        // the dialog downward instead of re-centring it under the pointer.
        anchorModalTop(this, { reset: true });
        this.wizardReady = true;
        const visibleStep = contentEl.querySelector<HTMLElement>(
          ".molbio-ligation-step:not(.is-hidden)",
        );
        this.focusWorkflowTransition(visibleStep, [
          ".molbio-strategy-restore-banner-btn-primary",
          ".molbio-ligation-select",
          ".molbio-ligation-name-input",
          "button:not(:disabled)",
          ".molbio-ligation-step-title",
        ]);
      },
      onError: (error) => {
        this.renderVaultScanError(error);
      },
    });
  }

  private seedActivePcrProduct(): void {
    if (!this.activePlasmidPath || this.preloadedInsert || this.preloadedBackbone) return;
    const source = this.availablePlasmids.find((item) => item.path === this.activePlasmidPath);
    const file = this.app.vault.getAbstractFileByPath(this.activePlasmidPath);
    if (!source?.plasmid.sequence || !(file instanceof TFile)) return;
    const operation = this.app.metadataCache.getFileCache(file)?.frontmatter?.["molbio-operation"];
    if (typeof operation !== "string" || !operation.startsWith("virtual-pcr")) return;
    this.activeIsPcrProduct = true;
    const endEnzymes = pcrProductEndSiteEnzymes(source.plasmid.sequence);
    seedPcrProductLigationDraft(this.draftSnapshot, source.path, endEnzymes);
  }

  private renderVaultScanError(error: unknown): void {
    const { contentEl } = this;
    contentEl.empty();
    const detail = formatError(error).trim().replace(/[.!?]+$/, "");
    const errorEl = contentEl.createDiv({
      cls: "molbio-modal-empty-state molbio-ligation-source-error",
      attr: { role: "alert" },
    });
    errorEl.createEl("h3", {
      cls: "molbio-modal-empty-state-title",
      text: "Could not scan plasmid notes.",
    });
    errorEl.createEl("p", {
      cls: "molbio-modal-empty-state-desc",
      text: `${detail || "The vault scan failed"}. Check the vault and try again.`,
    });
    const actionsEl = errorEl.createDiv({ cls: "molbio-modal-empty-state-actions" });
    const retryBtn = actionsEl.createEl("button", {
      text: "Try again",
      cls: "mod-cta",
      attr: { type: "button" },
    });
    retryBtn.addEventListener("click", () => this.loadVaultSources());
    actionsEl.createEl("button", {
      text: "Close",
      attr: { type: "button" },
    }).addEventListener("click", () => this.close());
    this.focusWorkflowTransition(errorEl, ["button.mod-cta", "button", "h3"]);
  }

  /** The dialog fades for 150 ms before it tears down: a pending offer must not redraw it meanwhile. */
  close(): void {
    this.supersedeDigestOffer();
    super.close();
  }

  private destroyPreviewVisual(): void {
    this.previewSequence?.destroy();
    this.previewSequence = null;
    this.previewVisual?.destroy();
    this.previewVisual = null;
  }

  onClose(): void {
    this.destroyPreviewVisual();
    this.previewSelection = undefined;
    this.inputGeneration = (this.inputGeneration ?? 0) + 1;
    for (const cleanup of this.cleanupCallbacks ?? []) cleanup();
    if (this.cleanupCallbacks) this.cleanupCallbacks.length = 0;
    this.draftWriter.flush();
    this.isOpen = false;
    this.handoffInFlight = false;
    this.vaultScanRevision += 1;
    this.availablePlasmids = [];
    this.wizardReady = false;
    super.onClose();
    releaseStepHeight(this);
    this.modalEl.removeClass("molbio-ligation-success-shell");
    this.modalEl.style.removeProperty("--molbio-ligation-success-min-height");
    this.modalEl.style.removeProperty("--molbio-ligation-success-shell-min-height");
    this.contentEl.empty();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // TransientFormDraft restore-banner
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Inspect the bound draft slot and render a restore banner if the
   * persisted state carries meaningful content (any plasmid path, any
   * enzyme, or a typed construct name). Empty drafts are silently
   * cleared so a "open and Esc out" pass doesn't nag on next open.
   */
  private maybeOfferDraftRestore(parent: HTMLElement): void {
    const meta = this.draftStorage.loadWithMeta();
    if (!meta) return;
    const { state: draft, ageMs } = meta;
    const hasContent =
      draft.backbonePlasmidPath.length > 0
      || draft.backboneEnzymes.length > 0
      || draft.insertPlasmidPath.length > 0
      || draft.insertEnzymes.length > 0
      || draft.constructName.trim().length > 0;
    if (!hasContent) {
      this.clearDraftState();
      return;
    }
    this.renderRestoreBanner(parent, draft, ageMs);
  }

  /**
   * In-modal restore banner. Mirrors the Strategy Canvas + PCR + Gibson
   * banner pattern: a small inline region rendered above the wizard
   * form with Restore + Discard buttons.
   */
  private renderRestoreBanner(parent: HTMLElement, suggestion: LigationFormDraftState, ageMs: number): void {
    this.dismissRestoreBanner();

    const banner = parent.createDiv({
      cls: "molbio-strategy-restore-banner",
      attr: {
        role: "region",
        "aria-label": "Restore previous Ligation setup",
      },
    });
    this.restoreBannerEl = banner;

    const messageRow = banner.createDiv({
      cls: "molbio-strategy-restore-banner-message",
    });
    messageRow.createSpan({
      cls: "molbio-strategy-restore-banner-title",
      // Surface draft age so a 30-second-old draft
      // reads differently from a 6-day-old one. formatDraftAge ms→string.
      text: `Restore previous Ligation setup (saved ${formatDraftAge(ageMs)})? `,
    });
    const summaryParts: string[] = [];
    if (suggestion.backboneEnzymes.length > 0) {
      summaryParts.push(`backbone: ${suggestion.backboneEnzymes.length} enzyme${suggestion.backboneEnzymes.length === 1 ? "" : "s"}`);
    }
    if (suggestion.insertEnzymes.length > 0) {
      summaryParts.push(`insert: ${suggestion.insertEnzymes.length} enzyme${suggestion.insertEnzymes.length === 1 ? "" : "s"}`);
    }
    if (suggestion.constructName.trim().length > 0) {
      summaryParts.push(`name: ${suggestion.constructName.trim()}`);
    }
    messageRow.createSpan({
      cls: "molbio-strategy-restore-banner-summary",
      text: `${summaryParts.join(", ") || "previous setup"}. ${DRAFT_REPLACED_NOTE}`,
    });

    const actions = banner.createDiv({
      cls: "molbio-strategy-restore-banner-actions",
      attr: {
        role: "group",
        "aria-label": "Restore previous Ligation setup actions",
      },
    });

    const restoreBtn = actions.createEl("button", {
      text: "Restore",
      cls: "molbio-strategy-restore-banner-btn molbio-strategy-restore-banner-btn-primary",
      attr: { type: "button" },
    });
    restoreBtn.addEventListener("click", () => {
      // Apply the suggestion to the live snapshot and re-paint. The
      // step builders read from `this.draftSnapshot` when wiring their
      // dropdown / enzyme / name inputs, so a full rebuild deterministically
      // applies the persisted state.
      this.draftSnapshot = { ...suggestion };
      this.clearDraftState();
      this.dismissRestoreBanner();
      this.contentEl.empty();
      this.digestRestoredSteps = true;
      try { this.buildWizard(this.contentEl); } finally { this.digestRestoredSteps = false; }
      // Restore is still unfinished work. Keep the applied snapshot durable
      // even if the user closes before changing another control.
      this.draftStorage.save(this.draftSnapshot);
      const restoredStep = this.contentEl.querySelector<HTMLElement>(
        ".molbio-ligation-step:not(.is-hidden)",
      );
      this.focusWorkflowTransition(restoredStep, [
        ".molbio-ligation-select",
        ".molbio-ligation-name-input",
        "button:not(:disabled)",
        ".molbio-ligation-step-title",
      ]);
    });

    const discardBtn = actions.createEl("button", {
      text: "Discard",
      cls: "molbio-strategy-restore-banner-btn",
      attr: { type: "button" },
    });
    discardBtn.addEventListener("click", () => {
      this.clearDraftState();
      this.dismissRestoreBanner();
      // The Discard button held focus and is gone: the first field takes it, as after Restore.
      this.focusWorkflowTransition(this.contentEl.querySelector<HTMLElement>(".molbio-ligation-step:not(.is-hidden)"), [
        ".molbio-ligation-select",
        ".molbio-ligation-name-input",
        "button:not(:disabled)",
        ".molbio-ligation-step-title",
      ]);
    });
  }

  /** Remove the restore banner if present. */
  private dismissRestoreBanner(): void {
    this.restoreBannerEl?.remove();
    this.restoreBannerEl = null;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Wizard
  // ──────────────────────────────────────────────────────────────────────────

  /** A later choice outranks a "Use your digest" offer that is still checking the note: it drops itself. */
  private supersedeDigestOffer(): void {
    this.digestOfferGeneration = (this.digestOfferGeneration ?? 0) + 1;
  }

  private updateStepIndicator(activeIndex: number): void {
    // A step's status line describes that step only.
    this.announce("");
    const stepChanged = activeIndex !== this.activeStep;
    if (stepChanged) {
      this.inputGeneration = (this.inputGeneration ?? 0) + 1;
      this.supersedeDigestOffer();
    }
    this.activeStep = activeIndex;
    this.stepStripCtrl?.update(activeIndex);
    const footer = this.stepFooterRows[activeIndex];
    if (footer) this.dockFooterToFrame(footer);
    // One height from here on: the footer stays put as the steps change.
    if (stepChanged && this.wizardReady) holdStepHeight(this, this.stepPanels, this.stepFooterRows);
  }

  /** Reset only when the user intentionally enters another wizard step. */
  private resetWorkflowScroll(): void {
    const frame = this.modalEl as HTMLElement | undefined;
    const scrollOwners = new Set<HTMLElement>();
    scrollOwners.add(this.contentEl);
    if (frame) {
      scrollOwners.add(frame);
      const modalContent = frame.querySelector<HTMLElement>(":scope > .modal-content");
      if (modalContent) scrollOwners.add(modalContent);
    }
    const reset = (): void => {
      for (const owner of scrollOwners) owner.scrollTop = 0;
    };
    reset();
    window.requestAnimationFrame(reset);
  }

  /** Start from the offered digest: its largest fragment is the backbone, the others are the insert's choices. */
  private takeOfferedDigest(): void {
    if (!this.offeredDigest) return;
    const [backbone, ...others] = [...this.offeredDigest].sort((a, b) => b.sequence.length - a.sequence.length);
    this.workbenchDigest = this.offeredDigest;
    this.preloadedBackbone = backbone;
    this.digestFragments = others;
    if (this.insertEnzymesSeededFromBackbone) {
      this.draftSnapshot.insertEnzymes = [];
      this.insertEnzymesSeededFromBackbone = false;
    }
  }

  /** One quiet line under step 1's title that opens the remembered digest, so a stale one is never the default. */
  private renderDigestOffer(step: HTMLElement, parent: HTMLElement): void {
    const digest = this.offeredDigest;
    const first = digest?.[0];
    if (!digest || !first) return;
    const enzymes = first.digestEnzymes?.join(" + ");
    const parentName = first.sourceSnapshot?.plasmid.name ?? first.sourceFile?.basename;
    const offer = step.createDiv({ cls: "molbio-ligation-digest-offer molbio-batch-hint" });
    offer.createEl("button", {
      cls: "molbio-text-btn",
      text: `Use your ${enzymes ? `${enzymes} ` : ""}digest${parentName ? ` of ${parentName}` : ""}`,
      attr: { type: "button" },
    }).addEventListener("click", () => {
      if (this.activeStep !== 0) return;
      const generation = this.digestOfferGeneration;
      void (async () => {
        // The offer may have sat open while the note changed: its fragments must still match the note.
        const isCurrent = await this.offeredDigestIsCurrent(first);
        if (!offer.isConnected || generation !== this.digestOfferGeneration) return;
        if (!isCurrent) {
          offer.empty();
          offer.setText("The note has changed since that digest. Run the digest again to use its fragments.");
          return;
        }
        this.takeOfferedDigest();
        this.rebuildWizard(parent);
        this.resetWorkflowScroll();
        this.focusWorkflowTransition(this.stepPanels[1], [".molbio-ligation-digest-choice", "button:not(:disabled)"]);
      })();
    });
    step.querySelector(":scope > .molbio-ligation-step-title")?.after(offer);
  }

  /** True while the note the offered digest came from is still the one it was read from. */
  private async offeredDigestIsCurrent(digest: PreloadedFragment): Promise<boolean> {
    const source = digest.sourceSnapshot;
    if (!source) return true;
    try {
      const file = this.app.vault.getAbstractFileByPath(source.path);
      return file instanceof TFile && computeVaultRevision(await this.app.vault.read(file)) === source.revision;
    } catch {
      return false;
    }
  }

  /**
   * Draw the wizard again after the person changed its starting point. A step that holds a plasmid and enzymes
   * digests them again, so a table they had on screen is back without another Digest press.
   */
  private rebuildWizard(parent: HTMLElement): void {
    for (const footer of this.stepFooterRows) footer?.remove();
    parent.empty();
    this.digestRestoredSteps = true;
    try { this.buildWizard(parent); } finally { this.digestRestoredSteps = false; }
  }

  private buildWizard(parent: HTMLElement): void {
    this.stepFooterRows = [null, null, null];
    this.activeStep = 0;
    this.insertEnzymesSeededFromBackbone = false;
    // Step indicator bar.
    const stepsBar = parent.createDiv({ cls: "molbio-wizard-steps" });
    parent.createEl("p", { cls: "molbio-batch-hint molbio-sr-only", text: "Join one backbone and one insert to make a circular construct." });
    const stepLabels = ["Backbone", "Insert", "Construct"];
    this.stepEls = stepLabels.map((label, i) =>
      stepsBar.createEl("button", {
        cls: "molbio-wizard-step",
        text: `${i + 1}. ${label}`,
        attr: { type: "button" },
      }),
    );

    // ── TransientFormDraft: offer restore if a draft exists ───────────────
    // Skip the banner when the user arrived via a preload handoff (digest →
    // ligation) so they aren't prompted with a generic recovery prompt
    // unrelated to the fresh fragments they just dispatched.
    if (!this.preloadedInsert && !this.preloadedBackbone) {
      this.maybeOfferDraftRestore(parent);
    }

    // Shared state across steps.
    let selectedBackbone: DigestFragment | null = null;
    let backbonePlasmid: Plasmid | null = null;
    let selectedInsert: DigestFragment | null = null;
    let insertPlasmid: Plasmid | null = null;
    // Track the source TFile (or null) for each parent so the
    // ligation note's frontmatter + body can wiki-link BOTH parents — not
    // just `sourceNoteName: backbonePlasmid.name`, which would drop the insert
    // from `molbio-parent-notes:` YAML and break Dataview/Bases queries.
    let backboneSourceBinding: LigationSourceBinding | null = null;
    let insertSourceBinding: LigationSourceBinding | null = null;
    // The insert step's controller, so the backbone choice can pre-fill it.
    let insertPicker: FragmentPickerController | null = null;

    // Step containers (only one visible at a time).
    const step1El = parent.createDiv({ cls: "molbio-ligation-step" });
    const step2El = parent.createDiv({ cls: "molbio-ligation-step is-hidden" });
    const step3El = parent.createDiv({ cls: "molbio-ligation-step is-hidden" });
    this.stepPanels = [step1El, step2El, step3El];

    const invalidateSelection = (role: LigationSourceRole): void => {
      this.inputGeneration = (this.inputGeneration ?? 0) + 1;
      this.supersedeDigestOffer();
      if (role === "backbone") {
        selectedBackbone = null;
        backbonePlasmid = null;
        backboneSourceBinding = null;
      } else {
        selectedInsert = null;
        insertPlasmid = null;
        insertSourceBinding = null;
      }
      this.stepFooterRows[2]?.remove();
      this.stepFooterRows[2] = null;
      this.createBtn = null;
      this.stepStripCtrl?.update(this.activeStep, Math.max(this.activeStep, selectedBackbone ? 1 : 0));
      step3El.empty();
    };

    // Wire up the accessible step strip. onNavigate is only triggered for
    // completed (i < activeIndex) or current (i === activeIndex) steps, so
    // forward-jumping to an incomplete step is blocked structurally.
    this.stepStripCtrl = setupWizardStepStrip(stepsBar, this.stepEls, {
      ariaLabel: "Ligation wizard steps",
      initialActiveIndex: 0,
      onNavigate: (targetIdx) => {
        const stepChanged = this.stepEls[targetIdx]?.getAttribute("aria-selected") !== "true";
        step1El.toggleClass("is-hidden", targetIdx !== 0);
        step2El.toggleClass("is-hidden", targetIdx !== 1);
        step3El.toggleClass("is-hidden", targetIdx !== 2);
        this.updateStepIndicator(targetIdx);
        if (stepChanged) {
          const targetStep = [step1El, step2El, step3El][targetIdx];
          this.resetWorkflowScroll();
          this.focusWorkflowTransition(
            targetStep,
            targetIdx === 2
              ? [".molbio-ligation-step-title", ".molbio-ligation-name-input", "button:not(:disabled)"]
              : [".molbio-ligation-select", "button:not(:disabled)", ".molbio-ligation-step-title"],
          );
        }
      },
    });

    // ── Helper: convert a PreloadedFragment to a DigestFragment + Plasmid ────
    //
    // When the caller (digest-modal) supplies
    // the optional `endEnzymes`, `features`, and parent-coord fields, we
    // forward them into the synthetic Plasmid so the ligate engine can:
    //   • classify junctions as compatible/blunt correctly
    //   • remap and inherit parent features into the construct
    //   • handle origin-wrap fragments via the engine's two-part remap
    //
    // An undigested preload spans its own linear sequence. A PCR product
    // with terminal sites can instead select a cut fragment in the insert step.
    const preloadedToFragmentAndPlasmid = preloadedFragmentToLigationInput;

    // ── Step 3 helper (reused by every preload branch) ───────────────────────
    // Pulled out so the backbone-preload and "both preloaded" branches don't
    // duplicate the same buildPreviewStep wiring. The "back" callback is
    // branch-specific (the preceding step depends on which preload is set).
    const showStep3 = (backBranch: () => void): void => {
      if (
        !selectedBackbone
        || !backbonePlasmid
        || !selectedInsert
        || !insertPlasmid
        || !backboneSourceBinding
        || !insertSourceBinding
      ) {
        return;
      }
      if (!ligationDigestInputsCurrent(backboneSourceBinding, insertSourceBinding)) {
        notify.warn(STALE_LIGATION_DIGEST);
        return;
      }
      // A docked footer lives outside the step body. Retire the old preview's
      // actions before docking/rebuilding, or docking can restore them later.
      this.stepFooterRows[2]?.remove();
      this.stepFooterRows[2] = null;
      step1El.addClass("is-hidden");
      step2El.addClass("is-hidden");
      step3El.removeClass("is-hidden");
      this.updateStepIndicator(2);
      this.buildPreviewStep(
        step3El,
        selectedBackbone,
        backbonePlasmid,
        selectedInsert,
        insertPlasmid,
        backBranch,
        backboneSourceBinding,
        insertSourceBinding,
      );
      this.resetWorkflowScroll();
      this.focusWorkflowTransition(step3El, [
        ".molbio-ligation-step-title",
        ".molbio-ligation-name-input",
        "button:not(:disabled)",
      ]);
    };

    const navigate = (step: number): void => {
      this.stepPanels.forEach((panel, i) => panel.toggleClass("is-hidden", i !== step));
      this.updateStepIndicator(step);
      this.resetWorkflowScroll();
      this.focusWorkflowTransition(this.stepPanels[step], [".molbio-ligation-digest-choice", ".molbio-ligation-select", "button:not(:disabled)"]);
    };
    const advance = (role: LigationSourceRole): void => {
      this.insertOrientation = "auto";
      if (selectedBackbone && selectedInsert) showStep3(() => navigate(1));
      else navigate(role === "backbone" ? 1 : 0);
    };
    const selectLoaded = (role: LigationSourceRole, fragment: PreloadedFragment): void => {
      const [frag, plasmid] = preloadedToFragmentAndPlasmid(fragment);
      if (role === "backbone") {
        selectedBackbone = frag;
        backbonePlasmid = plasmid;
        backboneSourceBinding = preloadedSourceBinding(role, fragment);
        insertPicker?.setTargetBackbone?.(frag, plasmid.name);
        if (!selectedInsert && fragment.endEnzymes) {
          const ends = [fragment.endEnzymes.fivePrime, fragment.endEnzymes.threePrime].filter((name): name is string => !!name);
          if (ends.length > 0) insertPicker?.seedEnzymes(ends);
        }
      } else {
        selectedInsert = frag;
        insertPlasmid = plasmid;
        insertSourceBinding = preloadedSourceBinding(role, fragment);
      }
    };
    const buildPicker = (role: LigationSourceRole): void => {
      const isInsert = role === "insert";
      const panel = isInsert ? step2El : step1El;
      const picker = this.buildFragmentPickerStep(panel,
        isInsert ? "Step 2: Select insert fragment" : "Step 1: Select backbone fragment",
        (frag, plasmid, _file, snapshot, enzymes, digest) => {
          if (isInsert) {
            selectedInsert = frag;
            insertPlasmid = plasmid;
            insertSourceBinding = capturedSourceBinding(role, snapshot, digest);
          } else {
            selectedBackbone = frag;
            backbonePlasmid = plasmid;
            backboneSourceBinding = capturedSourceBinding(role, snapshot, digest);
            insertPicker?.setTargetBackbone?.(frag, plasmid.name);
            if (selectedInsert && !fragmentsLigationCompatible(frag, selectedInsert)) {
              selectedInsert = null;
              insertPlasmid = null;
              insertSourceBinding = null;
            }
            if (!selectedInsert) {
              insertPicker?.seedEnzymes(enzymes);
            }
          }
          advance(role);
        }, isInsert ? () => navigate(0) : undefined, role, () => invalidateSelection(role),
        fragment => { selectLoaded(role, fragment); advance(role); });
      if (isInsert) {
        insertPicker = picker;
        if (selectedBackbone && backbonePlasmid) {
          picker.setTargetBackbone?.(selectedBackbone, backbonePlasmid.name);
        }
        const ends = this.preloadedBackbone?.endEnzymes;
        if (ends) picker.seedEnzymes([ends.fivePrime, ends.threePrime].filter((name): name is string => !!name));
      }
    };
    const buildRole = (role: LigationSourceRole, preload?: PreloadedFragment): void => {
      const idx = role === "backbone" ? 0 : 1;
      const panel = this.stepPanels[idx];
      if (!preload) {
        buildPicker(role);
        return;
      }
      const isPcr = role === "insert" && preload.isPcrProduct;
      const ends = isPcr ? pcrProductEndSiteEnzymes(preload.sequence) : [];
      if (!ends.length) selectLoaded(role, preload);
      const change = (): void => {
        if (idx === 0) {
          this.preloadedBackbone = undefined;
          this.workbenchDigest = undefined;
          this.digestFragments = [];
          if (this.insertEnzymesSeededFromBackbone) {
            this.draftSnapshot.insertEnzymes = [];
            this.insertEnzymesSeededFromBackbone = false;
          }
          invalidateSelection("backbone");
          if (!this.preloadedInsert) invalidateSelection("insert");
        } else {
          this.preloadedInsert = undefined;
          this.digestFragments = [];
          invalidateSelection("insert");
        }
        this.stepFooterRows[idx]?.remove();
        this.stepFooterRows[idx] = null;
        panel.empty();
        this.digestRestoredSteps = true;
        try { buildPicker(role); } finally { this.digestRestoredSteps = false; }
        if (idx === 0) {
          if (!this.preloadedBackbone && !this.preloadedInsert) {
            this.renderDigestOffer(panel, parent);
          }
          if (!this.preloadedInsert) {
            this.stepFooterRows[1]?.remove();
            this.stepFooterRows[1] = null;
            this.stepPanels[1].empty();
            buildRole("insert", undefined);
          }
        } else if (!this.preloadedBackbone) {
          if (!selectedBackbone) {
            this.stepFooterRows[0]?.remove();
            this.stepFooterRows[0] = null;
            this.stepPanels[0].empty();
            buildRole("backbone", undefined);
            if (!this.preloadedInsert) {
              this.renderDigestOffer(this.stepPanels[0], parent);
            }
          } else {
            const step1 = this.stepPanels[0];
            step1.querySelectorAll(".molbio-ligation-preload-summary").forEach((el) => el.remove());
            const choicesTable = step1.querySelector(".molbio-ligation-digest-choices");
            if (choicesTable?.previousElementSibling?.classList.contains("molbio-ligation-section-label")) {
              choicesTable.previousElementSibling.remove();
            }
            choicesTable?.remove();
            if (backbonePlasmid) {
              insertPicker?.setTargetBackbone?.(selectedBackbone, backbonePlasmid.name);
            }
            if (backboneSourceBinding?.digest?.enzymes.length) {
              insertPicker?.seedEnzymes([...backboneSourceBinding.digest.enzymes]);
            }
          }
        }
        navigate(idx);
      };
      const next = this.buildPreloadedFragmentStep(panel, preload,
        idx === 0 ? "Step 1: Backbone fragment" : "Step 2: Insert fragment",
        isPcr ? "PCR product" : "Using fragment", idx, change, () => advance(role));
      if (isPcr && !ends.length) panel.createEl("p", { cls: "molbio-batch-hint", text: "No terminal restriction sites detected. Continue with the undigested (blunt) product or change the fragment." });
      if (ends.length) {
        const [, product] = preloadedToFragmentAndPlasmid(preload);
        const selected = new Set(ends);
        const options = panel.createEl("fieldset");
        options.createEl("legend", { text: "PCR product ends" });
        const choices = panel.createDiv();
        const render = (): void => {
          invalidateSelection(role);
          choices.empty();
          if (!selected.size) {
            selectLoaded(role, preload);
            next.disabled = false;
            return;
          }
          const digest = simulateDigest(product, {
            enzymes: ALL_ENZYMES.filter(e => selected.has(e.name)),
            ...hostMethylationPreset("dam-unmethylated"),
          });
          next.disabled = true;
          if (!digest.cutCount) {
            choices.createEl("p", { text: "These enzymes did not cut the product. Choose another enzyme or keep it undigested." });
            return;
          }
          choices.createEl("p", { text: "Select the insert fragment." });
          for (const frag of digest.fragments) {
            const option = choices.createEl("button", {
              text: `${frag.length.toLocaleString()} bp · ${frag.start}–${frag.end} · ${ligationEndText(frag.endDetails.fivePrime)} / ${ligationEndText(frag.endDetails.threePrime)}`,
              attr: { type: "button", "aria-pressed": "false" },
            });
            option.addEventListener("click", () => {
              invalidateSelection(role);
              selectedInsert = frag;
              insertPlasmid = product;
              insertSourceBinding = preloadedSourceBinding(role, preload);
              choices.querySelectorAll("button").forEach(b => b.setAttribute("aria-pressed", String(b === option)));
              next.disabled = false;
            });
          }
        };
        const boxes = ends.map(name => {
          const label = options.createEl("label");
          const box = label.createEl("input", { type: "checkbox" });
          box.checked = true;
          label.appendText(name);
          box.addEventListener("change", () => {
            if (box.checked) selected.add(name); else selected.delete(name);
            blunt.checked = !selected.size;
            render();
          });
          return box;
        });
        const label = options.createEl("label");
        const blunt = label.createEl("input", { type: "checkbox" });
        label.appendText("Keep undigested (blunt)");
        blunt.addEventListener("change", () => {
          selected.clear();
          boxes.forEach((box, i) => { box.checked = !blunt.checked; if (box.checked) selected.add(ends[i]); });
          render();
        });
        render();
      }
    };

    buildRole("backbone", this.preloadedBackbone);
    buildRole("insert", this.preloadedInsert);
    if (!this.preloadedBackbone && !this.preloadedInsert) this.renderDigestOffer(step1El, parent);
    if (selectedBackbone && selectedInsert) showStep3(() => navigate(1));
    else if (selectedBackbone || this.preloadedInsert?.isPcrProduct) navigate(1);

    // Each step's nav row carries its own Close button (see
    // prependCloseButton()), so no separate always-visible Close row is
    // rendered here above the docked footer band.

    // Create only from the construct step: a hidden step 3 keeps its button.
    if (!this.createShortcutsRegistered) {
      this.createShortcutsRegistered = true;
      const createFromStep3 = (): boolean => {
        const createBtn = this.createBtn;
        if (this.activeStep !== 2 || !createBtn || !createBtn.isConnected || createBtn.disabled) return false;
        createBtn.click();
        return true;
      };
      this.scope.register(["Mod"], "Enter", () => createFromStep3() ? false : undefined);
    }
    // Hold from the first wizard paint, including a step-2 digest handoff.
    // The empty fragment area already reserves the first table's height.
    holdStepHeight(this, this.stepPanels, this.stepFooterRows);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Read-only preloaded-fragment display (used when skipping step 1 or step 2)
  //
  // Handles both backbone and insert preloads. The `title` and `verbPrefix`
  // arguments let callers customize the heading and the "{verbPrefix}: {name}"
  // message — the legacy insert-only path uses "Using PCR product" for the
  // verb; the digest → ligation backbone and both-preloaded paths use the
  // more general "Using fragment".
  // ──────────────────────────────────────────────────────────────────────────

  private buildPreloadedFragmentStep(
    parent: HTMLElement,
    pf: PreloadedFragment,
    title: string,
    verbPrefix: string,
    index: number, change: () => void, advance: () => void,
  ): HTMLButtonElement {
    parent.createEl("h3", { text: title, cls: "molbio-ligation-step-title" });
    this.renderPreloadedFragmentSummary(parent, pf, verbPrefix);
    const footer = parent.createDiv({ cls: "molbio-ligation-nav-row" });
    this.stepFooterRows[index] = footer;
    this.prependCloseButton(footer);
    footer.createEl("button", { text: "Change fragment", attr: { type: "button" } }).addEventListener("click", change);
    const next = footer.createEl("button", { text: "Continue →", cls: "mod-cta", attr: { type: "button" } });
    next.addEventListener("click", advance);
    return next;
  }

  private renderPreloadedFragmentSummary(
    parent: HTMLElement,
    pf: PreloadedFragment,
    label: string,
    helperText?: string,
  ): void {
    const cleanSeq = pf.sequence.replace(/\s+/g, "");
    const summary = parent.createDiv({ cls: "molbio-ligation-preload-summary" });
    summary.createDiv({ cls: "molbio-ligation-preload-kicker", text: label });
    summary.createDiv({
      cls: "molbio-ligation-preload-name",
      text: pf.name,
      attr: { "data-full-text": pf.name },
    });
    const meta = summary.createDiv({ cls: "molbio-ligation-preload-meta" });
    meta.createSpan({ text: `${cleanSeq.length.toLocaleString()} bp` });
    if (pf.sourceFile?.basename) {
      meta.createSpan({ text: `source ${pf.sourceFile.basename}` });
    }
    const fivePrime = pf.endDetails?.fivePrime?.enzyme ?? pf.endEnzymes?.fivePrime;
    const threePrime = pf.endDetails?.threePrime?.enzyme ?? pf.endEnzymes?.threePrime;
    if (fivePrime || threePrime) {
      meta.createSpan({
        text: `ends ${fivePrime ?? "natural"} / ${threePrime ?? "natural"}`,
      });
    }
    if (helperText) summary.createDiv({ cls: "molbio-ligation-preload-helper", text: helperText });
  }

  /** The loaded digest's other fragments: one click picks the open role. */
  private renderDigestChoices(
    parent: HTMLElement,
    fragments: PreloadedFragment[],
    onPick: (fragment: PreloadedFragment) => void,
  ): void {
    parent.createEl("h4", { text: "This digest", cls: "molbio-ligation-section-label" });
    const table = parent.createEl("table", {
      cls: "molbio-ligation-frag-table molbio-ligation-digest-choices",
      attr: { "aria-label": "Fragments from this digest" },
    });
    const hrow = table.createEl("thead").createEl("tr");
    for (const h of ["#", "Length (bp)", "Position", "5' end", "3' end", "Features"]) hrow.createEl("th", { text: h });
    const tbody = table.createEl("tbody");
    fragments.forEach((fragment, idx) => {
      const number = fragment.fragmentNumber ?? idx + 1;
      const length = fragment.sequence.replace(/\s+/g, "").length;
      const tr = tbody.createEl("tr", {
        cls: "molbio-ligation-frag-row molbio-ligation-digest-choice",
        attr: {
          tabindex: "0",
          role: "button",
          "aria-label": `Use fragment ${number}, ${length.toLocaleString()} bp, and continue`,
        },
      });
      tr.createEl("td", { text: String(number) });
      tr.createEl("td", { text: length.toLocaleString() });
      tr.createEl("td", {
        text: fragment.parentStart !== undefined && fragment.parentEnd !== undefined
          ? `${fragment.parentStart}..${fragment.parentEnd}`
          : "\u2014",
      });
      tr.createEl("td").createSpan({ cls: "molbio-ligation-end-badge", text: ligationEndText(fragment.endDetails?.fivePrime, fragment.endEnzymes?.fivePrime) });
      tr.createEl("td").createSpan({ cls: "molbio-ligation-end-badge", text: ligationEndText(fragment.endDetails?.threePrime, fragment.endEnzymes?.threePrime) });
      const [frag, source] = preloadedFragmentToLigationInput(fragment);
      tr.createEl("td", { text: digestFragmentFeatureSummary(source, frag) });
      tr.addEventListener("click", () => onPick(fragment));
      tr.addEventListener("keydown", (ev) => {
        if (ev.key !== "Enter" && ev.key !== " ") return;
        ev.preventDefault();
        ev.stopPropagation();
        onPick(fragment);
      });
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Fragment picker step (shared by backbone + insert)
  // ──────────────────────────────────────────────────────────────────────────

  private buildFragmentPickerStep(
    parent: HTMLElement,
    title: string,
    onSelect: (
      frag: DigestFragment,
      plasmid: Plasmid,
      sourceFile: TFile | null,
      sourceSnapshot: VaultPlasmidSourceSnapshot,
      enzymes: string[],
      digest: LigationDigestBinding,
    ) => void,
    onBack?: () => void,
    draftRole: "backbone" | "insert" | null = null,
    onInvalidate?: () => void,
    digestChoices?: (fragment: PreloadedFragment) => void,
  ): FragmentPickerController {
    parent.createEl("h3", { text: title, cls: "molbio-ligation-step-title" });
    const eligibleSourceCount = this.availablePlasmids.filter(
      isLigationSourceEligible,
    ).length;
    const preloadedContext = draftRole === "backbone"
      ? this.preloadedInsert
      : draftRole === "insert"
        ? this.preloadedBackbone
        : undefined;
    if (preloadedContext) {
      this.renderPreloadedFragmentSummary(
        parent,
        preloadedContext,
        draftRole === "backbone" ? "Loaded insert" : "Loaded backbone",
        draftRole === "backbone"
          ? "Choose a backbone fragment to ligate with this loaded insert."
          : undefined,
      );
    }
    const chosenBackboneSummaryEl = draftRole === "insert" && !preloadedContext
      ? parent.createDiv({ cls: "molbio-ligation-target-backbone" })
      : null;
    if (chosenBackboneSummaryEl) chosenBackboneSummaryEl.hidden = true;
    if (digestChoices && this.digestFragments?.length > 0) {
      this.renderDigestChoices(parent, this.digestFragments, digestChoices);
    }

    if (this.availablePlasmids.length === 0) {
      const emptyEl = parent.createDiv({ cls: "molbio-modal-empty-state" });
      emptyEl.createEl("p", {
        cls: "molbio-modal-empty-state-desc",
        text: "No plasmid notes found in vault. Create a plasmid note first.",
      });
      const actionsEl = emptyEl.createDiv({ cls: "molbio-modal-empty-state-actions" });
      createActionButton(actionsEl, {
        text: "Create a plasmid first",
        cta: true,
        onClick: () => {
          if (this.handoffInFlight) return;
          this.handoffInFlight = true;
          void import("./create-plasmid-modal")
            .then(({ CreatePlasmidModal }) => {
              if (!this.contentEl.isConnected) return;
              this.closeNow();
              new CreatePlasmidModal(this.app).open();
            })
            .catch((error) => notify.error("Open plasmid creator", error))
            .finally(() => {
              this.handoffInFlight = false;
            });
        },
      });
      if (onBack) {
        actionsEl.createEl("button", { text: "Back", attr: { type: "button" } }).addEventListener("click", onBack);
      }
      return { seedEnzymes: () => {} };
    }

    // Plasmid selector
    const plasmidRow = parent.createDiv({ cls: "molbio-ligation-row" });
    const pickerControlId = ++ligationPickerControlId;
    const plasmidSelectId = `molbio-ligation-plasmid-${pickerControlId}`;
    plasmidRow.createEl("label", {
      text: draftRole === "insert" ? "Insert source" : "Backbone source",
      cls: "molbio-ligation-label",
      attr: { for: plasmidSelectId },
    });
    const plasmidSelect = plasmidRow.createEl("select", {
      cls: "molbio-ligation-select",
      attr: {
        id: plasmidSelectId,
        name: `ligation-${draftRole ?? "fragment"}-plasmid`,
        "aria-label": `${draftRole === "insert" ? "Insert" : "Backbone"} plasmid`,
      },
    });
    plasmidSelect.createEl("option", {
      text: eligibleSourceCount === 0
        ? "— No plasmids with sequence —"
        : "— Select plasmid —",
      value: "",
    });
    for (const vp of this.availablePlasmids) {
      const eligible = isLigationSourceEligible(vp);
      const option = plasmidSelect.createEl("option", {
        text: ligationSourceOptionLabel(
          vp,
          this.availablePlasmids.filter((candidate) => candidate.name === vp.name).length > 1,
        ),
        value: vp.path,
      });
      option.disabled = !eligible;
      if (!eligible) {
        option.setAttribute(
          "aria-label",
          `${ligationSourceOptionLabel(
            vp,
            this.availablePlasmids.filter((candidate) => candidate.name === vp.name).length > 1,
          )}, unavailable because it has no sequence`,
        );
      }
    }
    // Sequence-less plasmids show disabled in the list; only an empty choice needs a note.
    if (this.availablePlasmids.length > 0 && eligibleSourceCount === 0) {
      const eligibilityHintId = `${plasmidSelectId}-eligibility`;
      plasmidSelect.setAttribute("aria-describedby", eligibilityHintId);
      plasmidRow.createDiv({
        cls: "molbio-batch-hint molbio-ligation-source-hint",
        text: "No plasmids with sequence are available. Add a sequence before running a digest.",
        attr: { id: eligibilityHintId, role: "note" },
      });
    }

    // TransientFormDraft — preselect the persisted plasmid when restoring
    // a draft, and persist subsequent dropdown changes. Restore only sticks
    // when the persisted path still resolves to a vault plasmid.
    // The plasmid a draft (or this wizard's earlier build) named, when it still resolves: only that one is digested again.
    let restoredSource = "";
    if (draftRole) {
      const persistedPath = draftRole === "backbone"
        ? this.draftSnapshot.backbonePlasmidPath
        : this.draftSnapshot.insertPlasmidPath;
      if (
        persistedPath
        && this.availablePlasmids.some(
          (vp) => vp.path === persistedPath && isLigationSourceEligible(vp),
        )
      ) {
        plasmidSelect.value = persistedPath;
        restoredSource = persistedPath;
      }
      // When nothing was restored, default the BACKBONE
      // picker to the active plasmid so opening Ligation from a focused plasmid
      // pre-fills it (mirrors Gibson seeding Fragment 1 and starts an assembly
      // from this sequence). Backbone only — defaulting the
      // insert to the active plasmid too would imply self-ligation. A restored
      // draft still wins (set just above). A programmatic `.value=` does NOT
      // fire the 'change' listener below, so write the draft snapshot path
      // alongside it to keep a later draft coherent (enzymes + backbone path).
      //
      // Skip the seed entirely on a preload handoff (digest/PCR/GG → Ligation):
      // those pass an explicit preloadedInsert/preloadedBackbone, and the
      // active note is usually the insert's OWN parent — auto-seeding the
      // backbone to it would imply the self-ligation this seed avoids. Mirrors
      // Gibson, which seeds only when there's no restored draft AND no preload.
      if (
        draftRole === "backbone"
        && !this.preloadedInsert
        && !this.preloadedBackbone
        && !this.activeIsPcrProduct
        && plasmidSelect.value === ""
        && this.activePlasmidPath
        && this.availablePlasmids.some(
          (vp) => vp.path === this.activePlasmidPath && isLigationSourceEligible(vp),
        )
      ) {
        plasmidSelect.value = this.activePlasmidPath;
        // Keep the unresolved source's enzyme choices out of the fallback draft.
        if (persistedPath) this.draftSnapshot.backboneEnzymes = [];
        this.draftSnapshot.backbonePlasmidPath = this.activePlasmidPath;
      }
      plasmidSelect.addEventListener("change", () => {
        if (draftRole === "backbone") {
          this.draftSnapshot.backbonePlasmidPath = plasmidSelect.value;
        } else {
          this.draftSnapshot.insertPlasmidPath = plasmidSelect.value;
        }
        this.scheduleDraftSave();
      });
    }

    // Search the vault's plasmid notes instead of scrolling a 70+ entry
    // native dropdown. The select stays the value store for the code below.
    const sourcePicker = attachFuzzySourcePicker(this.app, plasmidSelect, {
      label: `${draftRole === "insert" ? "Insert" : "Backbone"} source`,
      inline: true,
      scope: this.scope,
      emptyText: eligibleSourceCount === 0 ? "No plasmids with sequence" : "Choose a plasmid note…",
      // Opening the list is the person's newest action: a pending offer must not close it and take their search.
      beforeOpen: () => this.supersedeDigestOffer(),
    });

    // Enzyme chip picker
    parent.createEl("h4", { text: "Select enzymes for digest", cls: "molbio-ligation-section-label" });
    const filterRow = parent.createDiv({
      cls: "molbio-ligation-enzyme-filter",
      attr: { role: "group", "aria-label": "Filter restriction enzymes" },
    });
    filterRow.createSpan({ text: "Show", cls: "molbio-ligation-enzyme-filter-label" });
    let enzymeFilter: "cutters" | "all" = "cutters";
    let applyEnzymeFilter: () => void = () => {};
    const cuttersBtn = filterRow.createEl("button", {
      text: "Cutters",
      cls: "is-active",
      attr: { type: "button", "aria-pressed": "true" },
    });
    const allEnzymesBtn = filterRow.createEl("button", {
      text: "All enzymes",
      attr: { type: "button", "aria-pressed": "false" },
    });
    const filterStatus = filterRow.createSpan({
      cls: "molbio-ligation-enzyme-filter-status",
      attr: { role: "status", "aria-live": "polite" },
    });
    cuttersBtn.addEventListener("click", () => {
      enzymeFilter = "cutters";
      applyEnzymeFilter();
    });
    allEnzymesBtn.addEventListener("click", () => {
      enzymeFilter = "all";
      applyEnzymeFilter();
    });

    const settings = getMolBioPlugin<{ settings?: { customRestrictionEnzymes?: unknown[]; savedEnzymeSets?: unknown[]; defaultHostMethylation?: string } }>((this.app as any)?.plugins?.plugins)?.settings;
    const custom = sanitizeCustomRestrictionEnzymes(settings?.customRestrictionEnzymes);
    const catalog = mergeRestrictionEnzymes(ALL_ENZYMES, custom);
    const resolveEnzyme = restrictionEnzymeNameResolver(custom);
    const search = filterRow.createEl("input", { type: "search", placeholder: "Name or motif", attr: { "aria-label": "Search restriction enzymes" } });
    let filterRafId: number | null = null;
    let filterTimerId: ReturnType<typeof setTimeout> | null = null;
    const cancelDebouncedFilter = (): void => {
      if (filterRafId !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(filterRafId);
      if (filterTimerId !== null) clearTimeout(filterTimerId);
      filterRafId = null;
      filterTimerId = null;
    };
    const debouncedFilter = (): void => {
      if (filterRafId !== null || filterTimerId !== null) return;
      const run = (): void => {
        cancelDebouncedFilter();
        if (!chipGrid.isConnected) return;
        applyEnzymeFilter();
      };
      if (typeof requestAnimationFrame === "function") filterRafId = requestAnimationFrame(run);
      filterTimerId = setTimeout(run, 120);
    };
    search.addEventListener("input", () => debouncedFilter());
    const hostLabel = filterRow.createEl("label", { text: "Host methylation ", cls: "molbio-ligation-label" });
    const host = hostLabel.createEl("select");
    for (const [value, text] of Object.entries(HOST_METHYLATION_PRESETS)) host.createEl("option", { value, text });
    const inherited = preloadedContext;
    const inheritedPreset = inherited?.hostMethylation?.dcm
      ? inherited.hostMethylation.dam ? "dam-dcm-methylated" : "dcm-methylated"
      : inherited?.methylationContext;
    host.value = inheritedPreset ?? String(settings?.defaultHostMethylation ?? "unknown");
    if (!host.value) host.value = "unknown";

    const chipGrid = parent.createDiv({ cls: "molbio-digest-enzyme-grid" });
    chipGrid.setAttribute("role", "listbox");
    chipGrid.setAttribute("aria-label", "Restriction enzymes");
    chipGrid.setAttribute("aria-multiselectable", "true");
    const selectedEnzymes = new Set<string>();
    const chipEls = new Map<string, HTMLElement>();
    // Parallel map of each chip's site-count badge, updated by recountSites().
    const countEls = new Map<string, HTMLElement>();
    let siteCounts = new Map<string, number>();
    let hasCountedSequence = false;
    const chipMeta = catalog.map((enz) => {
      const overhangHint = enzymeChipOverhangHint(enz);
      const label = `${enz.name} ${enz.recognition} ${overhangHint}`;
      return { enz, overhangHint, label, labelLower: label.toLowerCase() };
    });
    let chipBatchObserver: IntersectionObserver | null = null;
    let chipBatchRaf: number | null = null;
    let chipBatchTimer: ReturnType<typeof setTimeout> | null = null;
    let batchSentinel: HTMLElement | null = null;
    const ENZYME_CHIP_BATCH_SIZE = 72;
    const commonEnzymeNames = new Set(COMMON_ENZYMES.map((enzyme) => enzyme.name));

    // Seed `selectedEnzymes` from the persisted draft so chip visuals
    // reflect the restore state on first paint.
    const persistedEnzymes = draftRole === "backbone"
      ? this.draftSnapshot.backboneEnzymes
      : draftRole === "insert"
      ? this.draftSnapshot.insertEnzymes
      : [];
    for (const name of persistedEnzymes) {
      selectedEnzymes.add(name);
    }
    // Enzymes carried over from the backbone step apply only until the user
    // picks their own (or a restored draft already did).
    let enzymesChosenByUser = persistedEnzymes.length > 0;
    // Digest runs as soon as a source and a cutting enzyme are chosen, so the
    // fragments are on screen without a separate click. The Digest button
    // stays for re-reading a note that changed.
    let autoDigestTimer: ReturnType<typeof setTimeout> | null = null;
    // Set once the fragment table exists below.
    let dropStaleDigestFragments = (): void => {};
    const scheduleAutoDigest = (): void => {
      if (autoDigestTimer) clearTimeout(autoDigestTimer);
      autoDigestTimer = setTimeout(() => {
        autoDigestTimer = null;
        const btn = gateBtn;
        if (!btn || !btn.isConnected || btn.disabled) {
          dropStaleDigestFragments();
          return;
        }
        if (btn.getAttribute("data-molbio-busy") === "true") {
          scheduleAutoDigest();
          return;
        }
        // This press follows a choice the person already made: it must not cancel an offer pressed after that choice.
        const offerGeneration = this.digestOfferGeneration;
        btn.click();
        this.digestOfferGeneration = offerGeneration;
      }, 150);
    };
    const clearPendingChipBatches = (): void => {
      chipBatchObserver?.disconnect();
      chipBatchObserver = null;
      if (chipBatchRaf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(chipBatchRaf);
        chipBatchRaf = null;
      }
      if (chipBatchTimer !== null) {
        clearTimeout(chipBatchTimer);
        chipBatchTimer = null;
      }
    };
    (this.cleanupCallbacks ??= []).push(() => {
      cancelDebouncedFilter();
      if (autoDigestTimer) {
        clearTimeout(autoDigestTimer);
        autoDigestTimer = null;
      }
      clearPendingChipBatches();
    });

    // Pre-disable "Digest" (mirrors PCR's Run gate + Golden Gate's Preview
    // gate) until a plasmid and at least one enzyme are chosen, instead of
    // letting the click fail via a toast. gateBtn/Hint are assigned when the
    // button renders; the refresh runs through persistEnzymes (enzyme toggles +
    // Clear all) and a plasmid-select change listener, plus once after render.
    let gateBtn: HTMLButtonElement | null = null;
    let gateHint: HTMLElement | null = null;
    const refreshDigestBtnState = (): void => {
      if (!gateBtn) return;
      const selectedSource = this.availablePlasmids.find(
        (source) => source.path === plasmidSelect.value,
      );
      const currentEligibleSourceCount = this.availablePlasmids.filter(
        isLigationSourceEligible,
      ).length;
      const readiness = ligationDigestReadiness(
        selectedSource,
        selectedEnzymes.size,
        currentEligibleSourceCount,
        Array.from(selectedEnzymes).reduce(
          (total, name) => total + (siteCounts.get(name) ?? 0),
          0,
        ),
      );
      if (gateHint) gateHint.setText(readiness.reason);
      setButtonDisabledReason(
        gateBtn,
        !readiness.enabled,
        readiness.reason,
        gateHint,
      );
    };
    plasmidSelect.addEventListener("change", refreshDigestBtnState);
    // Helper: persist the current enzyme set into the role-specific draft
    // slot. Called from chip toggles and the Clear all button.
    const persistEnzymes = (): void => {
      if (!draftRole) return;
      const arr = Array.from(selectedEnzymes);
      if (draftRole === "backbone") {
        this.draftSnapshot.backboneEnzymes = arr;
      } else {
        this.draftSnapshot.insertEnzymes = arr;
      }
      this.scheduleDraftSave();
      refreshDigestBtnState();
    };

    const createEnzymeChip = (meta: (typeof chipMeta)[number]): HTMLElement => {
      const { enz, overhangHint, label } = meta;
      const chip = this.contentEl.ownerDocument.createElement("div");
      chip.className = "molbio-digest-enzyme-chip";
      chip.setAttribute("role", "option");
      const initiallySelected = selectedEnzymes.has(enz.name);
      chip.setAttribute("aria-selected", initiallySelected ? "true" : "false");
      if (initiallySelected) chip.classList.add("is-selected");
      chip.setAttribute("tabindex", "0");
      // The chip shows the name, site and overhang, and its aria-label names them: no hover title.
      chip.setAttribute("aria-label", label);
      const nameSpan = chip.ownerDocument.createElement("span");
      nameSpan.className = "molbio-digest-chip-name";
      nameSpan.textContent = enz.name;
      const recoSpan = chip.ownerDocument.createElement("span");
      recoSpan.className = "molbio-digest-chip-reco";
      recoSpan.textContent = `${enz.recognition} · ${overhangHint}`;
      const countSpan = chip.ownerDocument.createElement("span");
      countSpan.className = "molbio-digest-chip-count";
      if (hasCountedSequence) {
        const n = siteCounts.get(enz.name) ?? 0;
        countSpan.textContent = n === 0 ? "0 sites" : n === 1 ? "1 site" : `${n} sites`;
        chip.classList.toggle("is-unique", n === 1);
        chip.classList.toggle("is-nocut", n === 0);
      }
      chip.append(nameSpan, recoSpan, countSpan);
      countEls.set(enz.name, countSpan);
      const toggleChip = () => {
        enzymesChosenByUser = true;
        if (draftRole === "insert") this.insertEnzymesSeededFromBackbone = false;
        if (selectedEnzymes.has(enz.name)) {
          selectedEnzymes.delete(enz.name);
          chip.classList.remove("is-selected");
          chip.setAttribute("aria-selected", "false");
        } else {
          selectedEnzymes.add(enz.name);
          chip.classList.add("is-selected");
          chip.setAttribute("aria-selected", "true");
        }
        persistEnzymes();
        applyEnzymeFilter();
        clearStaleDigestFragments();
        scheduleAutoDigest();
      };
      chip.addEventListener("click", toggleChip);
      chip.addEventListener("keydown", (ev) => {
        if (ev.key !== "Enter" && ev.key !== " ") return;
        ev.preventDefault();
        ev.stopPropagation();
        toggleChip();
      });
      chipEls.set(enz.name, chip);
      return chip;
    };

    const ensureChipsFor = (predicate: (meta: (typeof chipMeta)[number]) => boolean, limit = Infinity): number => {
      if (chipEls.size >= chipMeta.length) return 0;
      const frag = this.contentEl.ownerDocument.createDocumentFragment();
      let added = 0;
      for (const meta of chipMeta) {
        if (chipEls.has(meta.enz.name)) continue;
        if (!predicate(meta)) continue;
        frag.appendChild(createEnzymeChip(meta));
        added += 1;
        if (added >= limit) break;
      }
      if (added > 0) {
        if (batchSentinel && batchSentinel.parentElement === chipGrid) {
          chipGrid.insertBefore(frag, batchSentinel);
        } else {
          chipGrid.appendChild(frag);
        }
      }
      return added;
    };

    const scheduleRemainingAllChips = (): void => {
      clearPendingChipBatches();
      if (enzymeFilter !== "all" || chipEls.size >= chipMeta.length) {
        batchSentinel?.remove();
        batchSentinel = null;
        return;
      }
      if (!batchSentinel) {
        batchSentinel = chipGrid.createDiv({
          cls: "molbio-digest-chip-batch-sentinel",
          attr: { "aria-hidden": "true" },
        });
      } else if (batchSentinel.parentElement !== chipGrid) {
        chipGrid.appendChild(batchSentinel);
      }
      const appendNextBatch = (): void => {
        if (!chipGrid.isConnected || enzymeFilter !== "all" || chipEls.size >= chipMeta.length) {
          clearPendingChipBatches();
          batchSentinel?.remove();
          batchSentinel = null;
          return;
        }
        ensureChipsFor(() => true, ENZYME_CHIP_BATCH_SIZE);
        applyEnzymeFilterStylesOnly();
        if (chipEls.size >= chipMeta.length) {
          clearPendingChipBatches();
          batchSentinel?.remove();
          batchSentinel = null;
          return;
        }
        if (chipBatchObserver && batchSentinel && batchSentinel.isConnected) {
          const gridRect = chipGrid.getBoundingClientRect();
          const sentinelRect = batchSentinel.getBoundingClientRect();
          const stillNearBottom = gridRect.height > 0 && sentinelRect.top <= gridRect.bottom + 200;
          if (stillNearBottom) {
            if (typeof requestAnimationFrame === "function") {
              if (chipBatchRaf !== null && typeof cancelAnimationFrame === "function") {
                cancelAnimationFrame(chipBatchRaf);
              }
              chipBatchRaf = requestAnimationFrame(() => {
                chipBatchRaf = null;
                appendNextBatch();
              });
            } else {
              chipBatchTimer = setTimeout(appendNextBatch, 0);
            }
          } else {
            chipBatchObserver.unobserve(batchSentinel);
            chipBatchObserver.observe(batchSentinel);
          }
        }
      };
      if (typeof IntersectionObserver !== "undefined") {
        chipBatchObserver = new IntersectionObserver((entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            appendNextBatch();
          }
        }, { root: chipGrid, rootMargin: "200px" });
        chipBatchObserver.observe(batchSentinel);
      } else {
        const pump = (): void => {
          appendNextBatch();
          if (enzymeFilter === "all" && chipEls.size < chipMeta.length && chipGrid.isConnected) {
            chipBatchTimer = setTimeout(pump, 0);
          }
        };
        chipBatchTimer = setTimeout(pump, 0);
      }
    };

    const applyEnzymeFilterStylesOnly = (): void => {
      const hasSource = Boolean(plasmidSelect.value);
      const query = search.value.trim().toLowerCase();
      let cutterCount = 0;
      for (const count of siteCounts.values()) {
        if (count > 0) cutterCount += 1;
      }
      for (const [name, chip] of chipEls) {
        const cuts = siteCounts.get(name) ?? 0;
        const filtered = !chip.getAttribute("aria-label")?.toLowerCase().includes(query) || enzymeFilter === "cutters"
          && hasSource
          && cuts === 0
          && !selectedEnzymes.has(name);
        chip.classList.toggle("is-filtered", filtered);
        if (filtered) chip.setAttribute("aria-disabled", "true");
        else chip.removeAttribute("aria-disabled");
      }
      cuttersBtn.toggleClass("is-active", enzymeFilter === "cutters");
      cuttersBtn.setAttribute("aria-pressed", enzymeFilter === "cutters" ? "true" : "false");
      allEnzymesBtn.toggleClass("is-active", enzymeFilter === "all");
      allEnzymesBtn.setAttribute("aria-pressed", enzymeFilter === "all" ? "true" : "false");
      filterStatus.setText(
        hasSource
          ? `${cutterCount.toLocaleString()} cutter${cutterCount === 1 ? "" : "s"} · ${selectedEnzymes.size.toLocaleString()} selected`
          : `${selectedEnzymes.size.toLocaleString()} selected`,
      );
      setupRovingListboxNavigation(chipGrid);
    };

    applyEnzymeFilter = (): void => {
      const query = search.value.trim().toLowerCase();
      if (query) {
        ensureChipsFor((meta) => meta.labelLower.includes(query));
      } else if (enzymeFilter === "all") {
        ensureChipsFor(() => true, ENZYME_CHIP_BATCH_SIZE);
      }
      applyEnzymeFilterStylesOnly();
      if (!query && enzymeFilter === "all") {
        scheduleRemainingAllChips();
      } else {
        clearPendingChipBatches();
        batchSentinel?.remove();
        batchSentinel = null;
      }
    };

    ensureChipsFor((meta) => commonEnzymeNames.has(meta.enz.name) || selectedEnzymes.has(meta.enz.name));
    setupRovingListboxNavigation(chipGrid);

    // Restriction-site count badges. The grid is built before a plasmid is
    // picked, so counts stay blank until a plasmid is selected; then we scan
    // its sequence once and tally per enzyme. Mirrors the digest modal's chip
    // badges so the two identical-looking grids aren't deceptively different.
    // Every chip stays clickable so a restored 0-site choice can be removed
    // in place, but the Digest gate below requires at least one actual cut.
    const recountSites = (): void => {
      const vp = this.availablePlasmids.find((p) => p.path === plasmidSelect.value);
      const seq = vp?.plasmid.sequence;
      const counts = new Map<string, number>();
      if (seq) {
        for (const site of findRestrictionSites(seq, catalog, vp.plasmid.topology, hostMethylationPreset(host.value))) {
          if (site.methylationWarnings?.some(warning => warning.status === "blocked")) continue;
          counts.set(site.enzyme.name, (counts.get(site.enzyme.name) ?? 0) + 1);
        }
      }
      siteCounts = counts;
      hasCountedSequence = Boolean(seq);
      ensureChipsFor((meta) => (counts.get(meta.enz.name) ?? 0) > 0 || selectedEnzymes.has(meta.enz.name));
      for (const [name, countEl] of countEls) {
        const chip = chipEls.get(name);
        if (!seq) {
          countEl.setText("");
          chip?.removeClass("is-unique");
          chip?.removeClass("is-nocut");
          continue;
        }
        const n = counts.get(name) ?? 0;
        countEl.setText(n === 0 ? "0 sites" : n === 1 ? "1 site" : `${n} sites`);
        chip?.toggleClass("is-unique", n === 1);
        chip?.toggleClass("is-nocut", n === 0);
      }
      applyEnzymeFilter();
      refreshDigestBtnState();
    };
    plasmidSelect.addEventListener("change", recountSites);
    recountSites();

    host.addEventListener("change", () => { clearStaleDigestFragments(); recountSites(); scheduleAutoDigest(); });
    const sets = inspectSavedEnzymeSets(settings?.savedEnzymeSets, resolveEnzyme).sets;
    if (sets.length) {
      const selector = filterRow.createEl("select", { attr: { "aria-label": "Apply saved enzyme set" } });
      selector.createEl("option", { value: "", text: "Saved enzyme sets" });
      sets.forEach(set => selector.createEl("option", { value: set.name, text: set.name }));
      selector.addEventListener("change", () => {
        const set = sets.find(item => item.name === selector.value);
        if (!set) return;
        enzymesChosenByUser = true;
        if (draftRole === "insert") this.insertEnzymesSeededFromBackbone = false;
        selectedEnzymes.clear();
        for (const name of set.enzymes) selectedEnzymes.add(name);
        ensureChipsFor((meta) => selectedEnzymes.has(meta.enz.name));
        for (const [name, chip] of chipEls) {
          chip.toggleClass("is-selected", selectedEnzymes.has(name));
          chip.setAttribute("aria-selected", String(selectedEnzymes.has(name)));
        }
        persistEnzymes();
        applyEnzymeFilter();
        clearStaleDigestFragments();
        scheduleAutoDigest();
        selector.value = "";
      });
    }
    // Quick-select buttons row
    const quickRow = parent.createDiv({ cls: "molbio-digest-quick-buttons" });
    quickRow.createEl("button", { text: "Clear all", attr: { type: "button" } }).addEventListener("click", () => {
      enzymesChosenByUser = true;
      if (draftRole === "insert") this.insertEnzymesSeededFromBackbone = false;
      selectedEnzymes.clear();
      for (const c of chipEls.values()) {
        c.removeClass("is-selected");
        c.setAttribute("aria-selected", "false");
      }
      persistEnzymes();
      applyEnzymeFilter();
      clearStaleDigestFragments();
    });

    // Digest + fragment table area. Keep the step's primary action in the
    // reserved modal footer so it remains visible at the supported short-
    // window floor; fragment results continue to scroll in the body.
    const navRow = parent.createDiv({ cls: "molbio-ligation-nav-row" });
    this.prependCloseButton(navRow);
    gateHint = navRow.createDiv({
      cls: "molbio-batch-hint molbio-ligation-digest-hint",
      attr: { "aria-live": "polite" },
    });
    if (onBack) {
      navRow.createEl("button", { text: "Back", attr: { type: "button" } }).addEventListener("click", onBack);
    }
    const digestBtn = navRow.createEl("button", {
      text: "Digest",
      cls: "molbio-batch-run-btn mod-cta",
      attr: { type: "button" },
    });
    gateBtn = digestBtn;
    refreshDigestBtnState();
    const footerIndex = draftRole === "insert" ? 1 : 0;
    this.stepFooterRows[footerIndex] = navRow;
    if (!parent.hasClass("is-hidden")) this.dockFooterToFrame(navRow);
    const fragmentsEl = parent.createDiv({ cls: "molbio-ligation-fragments" });
    const savedFragmentEl = parent.createDiv({ cls: "molbio-ligation-saved-fragment" });
    fragmentsEl.before(savedFragmentEl);
    savedFragmentEl.hidden = true;
    const savedReason = savedFragmentEl.createDiv({ cls: "molbio-batch-hint", attr: { role: "status" } });
    const savedButton = savedFragmentEl.createEl("button", {
      text: "Use saved fragment", cls: "molbio-ligation-use-saved-fragment", attr: { type: "button" },
    });
    let savedReadGeneration = 0;
    const refreshSavedFragment = async (): Promise<void> => {
      const generation = ++savedReadGeneration;
      const path = plasmidSelect.value;
      savedFragmentEl.hidden = true;
      savedButton.disabled = true;
      if (!path) return;
      try {
        const snapshot = await captureVaultPlasmidSource(this.app, path);
        if (generation !== savedReadGeneration || path !== plasmidSelect.value || !parent.isConnected) return;
        const value = readCloningNoteMetadata(snapshot.source, undefined)["molbio-digest-fragment"];
        if (value === undefined) return;
        savedFragmentEl.hidden = false;
        const { fragment } = readSavedDigestFragment(value, snapshot.plasmid);
        savedReason.setText(`Saved fragment · ${fragment.length.toLocaleString()} bp · ${fragment.endEnzymes.fivePrime ?? "blunt"} / ${fragment.endEnzymes.threePrime ?? "blunt"}`);
        savedButton.disabled = false;
      } catch (error) {
        if (generation === savedReadGeneration && !savedFragmentEl.hidden) savedReason.setText(formatError(error));
      }
    };
    plasmidSelect.addEventListener("change", () => { void refreshSavedFragment(); });
    // The wizard is still detached while its pickers are built.
    queueMicrotask(() => { if (parent.isConnected) void refreshSavedFragment(); });
    // A two-fragment digest is the common first result. Reserve its table
    // before any enzymes are selected; longer results scroll in this area.
    fragmentsEl.addClass("molbio-ligation-fragments-reserve");
    fragmentsEl.setAttribute("aria-label", "Ligation fragments");
    fragmentsEl.setAttribute("aria-live", "polite");
    let digestGeneration = 0;
    let currentDigestSnapshot: VaultPlasmidSourceSnapshot | null = null;
    // A stale table stays in place, dimmed and inert, until the next digest
    // replaces it, so the dialog does not collapse and regrow on each change.
    // Its rows already refuse clicks once their digest inputs change.
    const markDigestFragmentsStale = (stale: boolean): void => {
      fragmentsEl.toggleClass("is-stale", stale);
      fragmentsEl.inert = stale;
      if (stale) fragmentsEl.setAttribute("aria-busy", "true");
      else fragmentsEl.removeAttribute("aria-busy");
    };
    dropStaleDigestFragments = (): void => {
      if (!fragmentsEl.hasClass("is-stale")) return;
      fragmentsEl.empty();
      markDigestFragmentsStale(false);
    };
    const clearStaleDigestFragments = (): void => {
      digestGeneration += 1;
      currentDigestSnapshot = null;
      if (fragmentsEl.childElementCount > 0) markDigestFragmentsStale(true);
      onInvalidate?.();
    };
    savedButton.addEventListener("click", () => {
      void withBusyButton(savedButton, "Loading fragment…", async () => {
        clearStaleDigestFragments();
        const generation = digestGeneration;
        const path = plasmidSelect.value;
        const isCurrent = (): boolean => generation === digestGeneration
          && path === plasmidSelect.value && parent.isConnected;
        try {
          const snapshot = await captureVaultPlasmidSource(this.app, path);
          if (!isCurrent()) return;
          const { record, fragment, sourcePlasmid } = readSavedDigestFragment(
            readCloningNoteMetadata(snapshot.source, undefined)["molbio-digest-fragment"], snapshot.plasmid,
          );
          const file = this.app.vault.getAbstractFileByPath(path);
          onSelect(fragment, sourcePlasmid, file instanceof TFile ? file : null, snapshot,
            record.enzymes, { path, revision: snapshot.revision, enzymes: record.enzymes, isCurrent });
        } catch (error) {
          if (!isCurrent()) return;
          savedReason.setText(formatError(error));
          notify.error("Load saved fragment", error);
        }
      });
    });
    plasmidSelect.addEventListener("change", () => {
      clearStaleDigestFragments();
      scheduleAutoDigest();
    });

    digestBtn.addEventListener("click", () => {
      void withBusyButton(digestBtn, "Digesting…", async () => {
      // An accepted press runs immediately and replaces the queued automatic digest.
      if (autoDigestTimer) { clearTimeout(autoDigestTimer); autoDigestTimer = null; }
      clearStaleDigestFragments();
      const generation = digestGeneration;
      const enzymeNames = Array.from(selectedEnzymes).sort();
      const pathVal = plasmidSelect.value;
      if (!pathVal) {
        notify.warn("Select a plasmid first.");
        return;
      }
      if (selectedEnzymes.size === 0) {
        notify.warn("Select at least one enzyme.");
        return;
      }

      let vp = this.availablePlasmids.find((p) => p.path === pathVal);
      if (!vp) {
        notify.warn("Could not find plasmid.");
        return;
      }
      if (!isLigationSourceEligible(vp)) {
        notify.sequenceRequired("Digest simulation");
        refreshDigestBtnState();
        return;
      }
      const requestIsCurrent = (): boolean => generation === digestGeneration
        && pathVal === plasmidSelect.value
        && enzymeNames.length === selectedEnzymes.size
        && enzymeNames.every((name) => selectedEnzymes.has(name))
        && parent.isConnected;
      let sourceSnapshot: VaultPlasmidSourceSnapshot;
      try {
        sourceSnapshot = await captureVaultPlasmidSource(this.app, vp);
        if (!requestIsCurrent()) return;
        currentDigestSnapshot = sourceSnapshot;
        vp = vaultPlasmidFromSourceSnapshot(vp, sourceSnapshot);
        this.availablePlasmids = this.availablePlasmids.map((candidate) =>
          candidate.path === vp!.path ? vp! : candidate,
        );
        recountSites();
      } catch (err) {
        if (!requestIsCurrent()) return;
        notify.error("Load plasmid", err);
        return;
      }
      if (!vp.plasmid.sequence) {
        const option = Array.from(plasmidSelect.options).find(
          (candidate) => candidate.value === vp.path,
        );
        if (option) {
          option.disabled = true;
          const duplicateName = this.availablePlasmids.filter(
            (candidate) => candidate.name === vp.name,
          ).length > 1;
          option.setText(ligationSourceOptionLabel(vp, duplicateName));
          option.setAttribute(
            "aria-label",
            `${ligationSourceOptionLabel(vp, duplicateName)}, unavailable because it has no sequence`,
          );
        }
        sourcePicker.refresh();
        refreshDigestBtnState();
        notify.sequenceRequired("Digest simulation");
        return;
      }

      const enzymes: Enzyme[] = [];
      for (const name of enzymeNames) {
        const e = resolveEnzyme(name);
        if (e) enzymes.push(e);
      }

      let result;
      try {
        result = simulateDigest(vp.plasmid, { enzymes, ...hostMethylationPreset(host.value) });
      } catch (err) {
        notify.error("Digest", err);
        return;
      }

      const digest: LigationDigestBinding = {
        path: sourceSnapshot.path,
        revision: sourceSnapshot.revision,
        enzymes: enzymeNames,
        isCurrent: () => requestIsCurrent()
          && currentDigestSnapshot?.revision === sourceSnapshot.revision,
      };
      if (!digest.isCurrent()) return;
      fragmentsEl.empty();
      markDigestFragmentsStale(false);

      if (result.warnings.length > 0) {
        fragmentsEl.createEl("p", {
          cls: "molbio-batch-hint",
          text: result.warnings.map(digestWarningText).join(" "),
          attr: { role: "alert" },
        });
      }

      if (result.cutCount === 0) {
        const noCutReason = result.warnings[0] ?? (
          selectedEnzymes.size === 1
            ? "The selected enzyme does not cut this plasmid."
            : "The selected enzymes do not cut this plasmid."
        );
        if (gateHint) gateHint.setText(noCutReason);
        setButtonDisabledReason(digestBtn, true, noCutReason, gateHint);
        fragmentsEl.createEl("p", {
          cls: "molbio-batch-hint",
          text: result.warnings.length > 0
            ? "No cleavage products were simulated until the required substrate context is known."
            : "No cut sites found — the selected enzymes do not cut this plasmid.",
        });
        return;
      }

      // Fragment table
      fragmentsEl.createEl("p", {
        cls: "molbio-batch-hint",
        text: draftRole === "insert"
          ? "Select a fragment row to continue to the construct preview."
          : "Select a fragment row to continue to the insert digest.",
      });

      const table = fragmentsEl.createEl("table", {
        cls: "molbio-ligation-frag-table",
        attr: { "aria-label": `${draftRole === "insert" ? "Insert" : "Backbone"} digest fragments` },
      });
      const thead = table.createEl("thead");
      const hrow = thead.createEl("tr");
      for (const h of ["#", "Length (bp)", "Position", "5' end", "3' end", "Features"]) {
        hrow.createEl("th", { text: h });
      }

      const tbody = table.createEl("tbody");
      result.fragments.forEach((frag, idx) => {
        const tr = tbody.createEl("tr", {
          cls: "molbio-ligation-frag-row",
          attr: {
            tabindex: "0",
            role: "button",
            "aria-pressed": "false",
            "aria-label": `Select fragment ${idx + 1}, ${frag.length.toLocaleString()} bp, positions ${frag.start} through ${frag.end}, and continue`,
          },
        });
        tr.createEl("td", { text: String(idx + 1) });
        tr.createEl("td", { text: frag.length.toLocaleString() });
        tr.createEl("td", { text: `${frag.start}..${frag.end}` });
        tr.createEl("td").createSpan({ cls: ligationEndBadgeClass(frag.endDetails.fivePrime), text: ligationEndText(frag.endDetails.fivePrime, frag.endEnzymes.fivePrime) });
        tr.createEl("td").createSpan({ cls: ligationEndBadgeClass(frag.endDetails.threePrime), text: ligationEndText(frag.endDetails.threePrime, frag.endEnzymes.threePrime) });
        tr.createEl("td", { text: digestFragmentFeatureSummary(vp.plasmid, frag) });

        const selectFragment = () => {
          if (!digest.isCurrent()) return;
          // Deselect all rows, select this one.
          tbody.querySelectorAll("tr").forEach((r) => {
            r.removeClass("is-selected");
            r.setAttribute("aria-pressed", "false");
          });
          tr.addClass("is-selected");
          tr.setAttribute("aria-pressed", "true");
          // Resolve the picked plasmid's TFile so the resulting
          // ligation note can wiki-link BOTH parents in frontmatter (not
          // just the backbone). Fall back to null when the file isn't
          // resolvable (e.g. test/in-memory plasmids).
          const sourceAbstract = this.app.vault.getAbstractFileByPath(vp.path);
          const sourceFile = sourceAbstract instanceof TFile ? sourceAbstract : null;
          // The next step opens and takes focus, which names it.
          onSelect(frag, vp.plasmid, sourceFile, sourceSnapshot, [...digest.enzymes], digest);
        };
        tr.addEventListener("click", selectFragment);
        tr.addEventListener("keydown", (ev) => {
          if (ev.key !== "Enter" && ev.key !== " ") return;
          ev.preventDefault();
          ev.stopPropagation();
          selectFragment();
        });
      });
      });
    });

    // A restored draft has reached the state the first run did: its fragments are on screen without a Digest press.
    if (this.digestRestoredSteps && persistedEnzymes.length > 0 && restoredSource && plasmidSelect.value === restoredSource) scheduleAutoDigest();

    return {
      seedEnzymes: (names: string[]): void => {
        if (enzymesChosenByUser || names.length === 0) return;
        ensureChipsFor((meta) => names.includes(meta.enz.name));
        selectedEnzymes.clear();
        for (const [name, chip] of chipEls) {
          const on = names.includes(name);
          if (on) selectedEnzymes.add(name);
          chip.toggleClass("is-selected", on);
          chip.setAttribute("aria-selected", on ? "true" : "false");
        }
        if (draftRole === "insert") this.insertEnzymesSeededFromBackbone = true;
        persistEnzymes();
        applyEnzymeFilter();
        clearStaleDigestFragments();
        scheduleAutoDigest();
      },
      setTargetBackbone: chosenBackboneSummaryEl
        ? (fragment: DigestFragment, plasmidName: string): void => {
          chosenBackboneSummaryEl.empty();
          chosenBackboneSummaryEl.hidden = false;
          const card = chosenBackboneSummaryEl.createDiv({ cls: "molbio-ligation-preloaded-summary" });
          const header = card.createDiv({ cls: "molbio-ligation-preloaded-header" });
          header.createSpan({ cls: "molbio-ligation-preloaded-kicker", text: "Selected backbone" });
          header.createSpan({ cls: "molbio-ligation-preloaded-name", text: `${plasmidName} · ${fragment.length.toLocaleString()} bp` });
          const ends = card.createDiv({ cls: "molbio-ligation-preloaded-ends" });
          ends.createSpan({ text: "Insert ends needed (forward): 5′ " });
          ends.createSpan({ cls: ligationEndBadgeClass(fragment.endDetails.threePrime), text: ligationEndText(fragment.endDetails.threePrime, fragment.endEnzymes.threePrime) });
          ends.createSpan({ text: " · 3′ " });
          ends.createSpan({ cls: ligationEndBadgeClass(fragment.endDetails.fivePrime), text: ligationEndText(fragment.endDetails.fivePrime, fragment.endEnzymes.fivePrime) });
        }
        : undefined,
    };
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Step 3: Preview + Create
  // ──────────────────────────────────────────────────────────────────────────

  private buildPreviewStep(
    parent: HTMLElement,
    backbone: DigestFragment,
    backbonePlasmid: Plasmid,
    insert: DigestFragment,
    insertPlasmid: Plasmid,
    onBack: () => void,
    backboneSource: LigationSourceBinding,
    insertSource: LigationSourceBinding,
  ): void {
    this.destroyPreviewVisual();
    parent.empty();
    this.createBtn = null;
    if (!ligationDigestInputsCurrent(backboneSource, insertSource)) {
      notify.warn(STALE_LIGATION_DIGEST);
      return;
    }
    const assertInputsCurrent = captureCloningInputGuard(() => this.inputGeneration);
    parent.createEl("h3", { text: "Step 3: Preview & Create", cls: "molbio-ligation-step-title" });

    // Run a dry-run ligation to get junction info before the user picks a name.
    const dryRun = ligate({
      backbone,
      insert,
      backbonePlasmid,
      insertPlasmid,
      backboneSourcePath: backboneSource.snapshot?.path,
      insertSourcePath: insertSource.snapshot?.path,
      outputName: "_preview",
      insertOrientation: this.insertOrientation ?? "auto",
    });

    // Junction compatibility display.
    parent.createEl("h4", { text: "Junctions", cls: "molbio-ligation-section-label" });
    const junctionWrap = parent.createDiv({ cls: "molbio-ligation-junctions" });
    const orientationRow = junctionWrap.createDiv({ cls: "molbio-ligation-orientation-toggle" });
    const orientation = dryRun.insertOrientation ?? (this.insertOrientation === "reverse" ? "reverse" : "forward");
    const applyInsertOrientation = (value: "forward" | "reverse", focusTarget?: string) => {
      this.previewSelection = this.previewVisual?.currentSelection;
      this.inputGeneration++;
      this.insertOrientation = value;
      this.stepFooterRows[2]?.remove();
      this.buildPreviewStep(parent, backbone, backbonePlasmid, insert, insertPlasmid, onBack, backboneSource, insertSource);
      if (focusTarget === "checkbox") {
        parent.querySelector<HTMLInputElement>(".molbio-ligation-orientation-toggle input")?.focus();
      } else if (focusTarget) {
        parent.querySelector<HTMLElement>(`[data-focus="${focusTarget}"]`)?.focus({ preventScroll: true });
      }
    };
    orientationRow.setAttribute("role", "group");
    orientationRow.setAttribute("aria-label", "Insert orientation");
    const reverseLabel = orientationRow.createEl("label");
    const flip = reverseLabel.createEl("input", { type: "checkbox" });
    flip.checked = orientation === "reverse";
    reverseLabel.appendText("Reverse complement insert (invert)");
    orientationRow.createSpan({
      cls: "molbio-modal-hint",
      text: orientation === "reverse" ? "Orientation: Reverse complement (3′→5′)" : "Orientation: Forward (5′→3′)",
    });
    flip.addEventListener("change", () => {
      applyInsertOrientation(flip.checked ? "reverse" : "forward", "checkbox");
    });
    if (dryRun.ok) junctionWrap.createDiv({ cls: "molbio-ligation-orientation-note", text: "Both junctions compatible.", attr: { role: "status" } });

    if (!dryRun.ok) {
      const errEl = junctionWrap.createDiv({ cls: "molbio-ligation-error molbio-ligation-compatibility-panel" });
      const header = errEl.createDiv({ cls: "molbio-ligation-compatibility-header" });
      header.createSpan({
        cls: "molbio-ligation-compatibility-kicker",
        text: "Compatibility check",
      });
      header.createSpan({
        cls: "molbio-ligation-compatibility-state",
        text: "Not compatible",
      });
      errEl.createEl("p", {
        cls: "molbio-ligation-compatibility-summary",
        text: "These fragment ends cannot ligate. Choose another fragment or different digest enzymes.",
      });
      const problems = dryRun.problems ?? [];
      const list = errEl.createEl("ul", { cls: "molbio-ligation-error-list" });
      const hints = new Set<string>();
      // Keep the junction explanations, with each suggested fix once.
      for (const p of problems.slice(0, 3)) {
        const item = list.createEl("li", { cls: `molbio-ligation-error-item molbio-ligation-error-item--${p.kind}` });
        item.createDiv({ cls: "molbio-ligation-error-message", text: p.message });
        if (p.hint && !/blunt/i.test(p.hint)) hints.add(p.hint);
      }
      if (!hints.size) hints.add("Change a fragment or select a different restriction enzyme.");
      errEl.createDiv({ cls: "molbio-ligation-error-hint", text: `Suggested fix: ${[...hints].join(" ")}` });
      // Match Golden Gate's "+N more" suffix — silent truncation hides problems
      // when both junctions plus self-ligation produce >3 entries.
      if (problems.length > 3) {
        list.createEl("li", {
          cls: "molbio-ligation-error-item molbio-ligation-error-item--more",
          text: `… and ${problems.length - 3} more problem${problems.length - 3 === 1 ? "" : "s"}.`,
        });
      }
      // Fall back to the engine's raw error string when the validator produced
      // no structured diagnostics.
      if (problems.length === 0) {
        errEl.createDiv({ text: dryRun.error ?? "Unknown ligation error" });
        errEl.createDiv({
          cls: "molbio-ligation-error-hint",
          text: "Suggested fix: digest both fragments with the same enzyme pair (matching sticky ends) or use blunt-end-compatible enzymes.",
        });
      }
    } else {
      for (let i = 0; i < dryRun.junctions.length; i++) {
        const j = dryRun.junctions[i];
        const row = junctionWrap.createDiv({ cls: "molbio-ligation-junction-row" });
        const head = row.createDiv({ cls: "molbio-ligation-junction-head" });
        const icon =
          j.type === "compatible"
            ? "\u2714"
            : j.type === "blunt"
            ? "\u25a1"
            : "\u2716";
        const cls =
          j.type === "compatible"
            ? "molbio-ligation-icon--ok"
            : j.type === "blunt"
            ? "molbio-ligation-icon--blunt"
            : "molbio-ligation-icon--fail";
        head.createSpan({ text: icon, cls });
        head.createSpan({
          text: `Junction ${i + 1}:`,
          cls: "molbio-ligation-junction-label",
        });
        head.createSpan({
          text: `${i === 0 ? "backbone 3′" : "insert 3′"} (${j.enzyme3 ?? "blunt"}) + ${i === 0 ? "insert 5′" : "backbone 5′"} (${j.enzyme5 ?? "blunt"}) — ${j.type}`,
        });
        const seq = dryRun.plasmid?.sequence;
        if (seq) {
          const n = Math.min(12, seq.length);
          const doubled = seq + seq + seq;
          const at = seq.length + j.position % seq.length;
          // Resolve sticky-end polarity and overhang length so staggered cohesive ends
          // render with offset top/bottom nick positions and a highlighted overhang span.
          const endDetail = i === 0 ? backbone.endDetails.threePrime : backbone.endDetails.fivePrime;
          const ovLen = endDetail && endDetail.overhangKind !== "blunt" ? endDetail.overhangLength : 0;
          const ovKind = endDetail?.overhangKind ?? "blunt";
          const strands = row.createDiv({ cls: "molbio-ligation-junction-strands" });
          if (ovLen > 0 && ovLen < n) {
            const topEl = strands.createEl("code");
            const botEl = strands.createEl("code", { cls: "molbio-ligation-junction-bottom" });
            if (ovKind === "5prime") {
              // Top nick precedes the cohesive overhang; bottom nick follows it.
              const leftTop = doubled.slice(at - n, at);
              const ovTop = doubled.slice(at, at + ovLen);
              const rightTop = doubled.slice(at + ovLen, at + ovLen + n);
              topEl.appendText(`5′ ${leftTop}`);
              topEl.createSpan({ cls: "molbio-ligation-nick", text: "↓" });
              topEl.createSpan({ cls: "molbio-ligation-overhang-span is-5prime", text: ovTop });
              topEl.createSpan({ cls: "molbio-ligation-nick is-spacer", text: "↑", attr: { "aria-hidden": "true" } });
              topEl.appendText(`${rightTop} 3′`);
              botEl.appendText(`3′ ${complement(leftTop)}`);
              botEl.createSpan({ cls: "molbio-ligation-nick is-spacer", text: "↓", attr: { "aria-hidden": "true" } });
              botEl.createSpan({ cls: "molbio-ligation-overhang-span is-5prime", text: complement(ovTop) });
              botEl.createSpan({ cls: "molbio-ligation-nick", text: "↑" });
              botEl.appendText(`${complement(rightTop)} 5′`);
            } else {
              // 3' sticky overhang: bottom nick precedes the overhang; top nick follows it.
              const leftTop = doubled.slice(at - ovLen - n, at - ovLen);
              const ovTop = doubled.slice(at - ovLen, at);
              const rightTop = doubled.slice(at, at + n);
              topEl.appendText(`5′ ${leftTop}`);
              topEl.createSpan({ cls: "molbio-ligation-nick is-spacer", text: "↑", attr: { "aria-hidden": "true" } });
              topEl.createSpan({ cls: "molbio-ligation-overhang-span is-3prime", text: ovTop });
              topEl.createSpan({ cls: "molbio-ligation-nick", text: "↓" });
              topEl.appendText(`${rightTop} 3′`);
              botEl.appendText(`3′ ${complement(leftTop)}`);
              botEl.createSpan({ cls: "molbio-ligation-nick", text: "↑" });
              botEl.createSpan({ cls: "molbio-ligation-overhang-span is-3prime", text: complement(ovTop) });
              botEl.createSpan({ cls: "molbio-ligation-nick is-spacer", text: "↓", attr: { "aria-hidden": "true" } });
              botEl.appendText(`${complement(rightTop)} 5′`);
            }
          } else {
            const leftTop = doubled.slice(at - n, at);
            const rightTop = doubled.slice(at, at + n);
            strands.createEl("code", { text: `5′ ${leftTop} | ${rightTop} 3′` });
            strands.createEl("code", { cls: "molbio-ligation-junction-bottom", text: `3′ ${complement(leftTop)} | ${complement(rightTop)} 5′` });
          }
        }
        // The join is valid, but a hybrid of two enzymes' ends can no longer be cut back out.
        const joined = j.type === "compatible" && dryRun.plasmid?.sequence
          ? lostJunctionSite(dryRun.plasmid.sequence, j.position, j.enzyme3, j.enzyme5)
          : null;
        if (joined) {
          junctionWrap.createDiv({
            cls: "molbio-ligation-junction-note molbio-batch-hint",
            text: `Neither ${j.enzyme3} nor ${j.enzyme5} cuts the joined site (${joined}).`,
          });
        }
      }
      // Surface non-fatal warnings (e.g. self-ligation risk on directional
      // success path) so the user notices before they hit Create.
      const warnings = (dryRun.problems ?? []).slice(0, 2);
      if (warnings.length > 0) {
        for (const w of warnings) {
          const hintEl = junctionWrap.createEl("p", { cls: "molbio-batch-hint" });
          hintEl.createSpan({ text: w.message });
          if (w.hint) hintEl.createSpan({ text: ` Try: ${w.hint}` });
        }
      } else if (
        dryRun.junctions[0]?.type === "blunt" &&
        dryRun.junctions[1]?.type === "blunt"
      ) {
        junctionWrap.createEl("p", {
          cls: "molbio-batch-hint",
          text: "Both junctions are blunt. Ligation will succeed but is not directional.",
        });
      }
    }

    // Construct preview.
    if (dryRun.ok && dryRun.plasmid) {
      parent.createEl("h4", { text: "New construct", cls: "molbio-ligation-section-label" });
      const infoWrap = parent.createDiv({ cls: "molbio-ligation-info" });
      infoWrap.createEl("p", {
        text: `Length: ${dryRun.plasmid.length.toLocaleString()} bp (circular)`,
      });
      infoWrap.createEl("p", {
        text: `Features: ${dryRun.plasmid.features.length}`,
      });
    }

    // Live synced graphical scheme & assembled sequence preview.
    const backboneEffectiveLen = dryRun.ok
      ? (dryRun.junctions[0]?.position || backbone.sequence?.length || backbone.length)
      : backbone.length;
    const insertEffectiveLen = dryRun.ok && dryRun.plasmid
      ? Math.max(0, dryRun.plasmid.length - backboneEffectiveLen)
      : insert.length;
    const backboneFive = backbone.endEnzymes.fivePrime ?? "blunt";
    const backboneThree = backbone.endEnzymes.threePrime ?? "blunt";
    const insertFive = dryRun.junctions[0]?.enzyme5
      ?? (orientation === "reverse" ? insert.endEnzymes.threePrime : insert.endEnzymes.fivePrime)
      ?? "blunt";
    const insertThree = dryRun.junctions[1]?.enzyme3
      ?? (orientation === "reverse" ? insert.endEnzymes.fivePrime : insert.endEnzymes.threePrime)
      ?? "blunt";
    const bothBlunt = dryRun.junctions[0]?.type === "blunt" && dryRun.junctions[1]?.type === "blunt";
    const schemeLinks: SchemeLink[] = dryRun.junctions.map((j, idx) => {
      const e3 = j.enzyme3 ?? "blunt";
      const e5 = j.enzyme5 ?? "blunt";
      const lost = dryRun.ok && j.type === "compatible" && dryRun.plasmid?.sequence
        ? lostJunctionSite(dryRun.plasmid.sequence, j.position, j.enzyme3, j.enzyme5)
        : null;
      const problem = (dryRun.problems ?? []).find((p) => p.junction === idx + 1);
      if (j.type === "incompatible") {
        return {
          from: idx === 0 ? 0 : 1,
          to: idx === 0 ? 1 : 0,
          status: "warning",
          kind: "restriction",
          upstreamEnd: e3,
          downstreamEnd: e5,
          label: `${e3} ≠ ${e5}`,
          reason: problem?.message ?? "These restriction ends are incompatible.",
        };
      }
      if (lost) {
        return {
          from: idx === 0 ? 0 : 1,
          to: idx === 0 ? 1 : 0,
          status: "warning",
          kind: "restriction",
          upstreamEnd: e3,
          downstreamEnd: e5,
          label: `${e3} / ${e5} (hybrid)`,
          reason: `Neither ${j.enzyme3} nor ${j.enzyme5} cuts the joined site (${lost}).`,
        };
      }
      if (j.type === "blunt") {
        return {
          from: idx === 0 ? 0 : 1,
          to: idx === 0 ? 1 : 0,
          status: bothBlunt ? "warning" : "reported",
          kind: "restriction",
          upstreamEnd: e3,
          downstreamEnd: e5,
          label: "Blunt",
          ...(bothBlunt ? { reason: "Both junctions are blunt — ligation is non-directional." } : {}),
        };
      }
      return {
        from: idx === 0 ? 0 : 1,
        to: idx === 0 ? 1 : 0,
        status: "reported",
        kind: "restriction",
        upstreamEnd: e3,
        downstreamEnd: e5,
        label: e3 === e5 ? e3 : `${e3} / ${e5}`,
        ...(problem?.message ? { reason: problem.message } : {}),
      };
    });
    const schemePresentation: SchemePresentation = {
      source: "Current list",
      topology: "circular",
      summary: dryRun.ok && dryRun.plasmid
        ? `${dryRun.plasmid.length.toLocaleString()} bp · circular`
        : (dryRun.error || "Incompatible ends — try flipping insert or changing enzymes"),
      items: [
        {
          id: "backbone",
          name: backbonePlasmid.name || "Backbone",
          kind: "backbone",
          length: backboneEffectiveLen,
          strand: 1,
          ...(dryRun.ok && backboneEffectiveLen > 0
            ? { start: 1, end: backboneEffectiveLen, range: `1–${backboneEffectiveLen.toLocaleString()}` }
            : {}),
          ends: { fivePrime: backboneFive, threePrime: backboneThree },
        },
        {
          id: "insert",
          name: insertPlasmid.name || "Insert",
          kind: "insert",
          length: insertEffectiveLen,
          strand: orientation === "reverse" ? -1 : 1,
          ...(dryRun.ok && insertEffectiveLen > 0
            ? {
                start: backboneEffectiveLen + 1,
                end: backboneEffectiveLen + insertEffectiveLen,
                range: `${(backboneEffectiveLen + 1).toLocaleString()}–${(backboneEffectiveLen + insertEffectiveLen).toLocaleString()}`,
              }
            : {}),
          ends: { fivePrime: insertFive, threePrime: insertThree },
        },
      ],
      links: schemeLinks,
    };
    const schemeDetails = parent.createEl("details", { cls: "molbio-scheme-mount molbio-ligation-graphical-details" });
    schemeDetails.open = true;
    schemeDetails.createEl("summary", {
      text: dryRun.ok && dryRun.plasmid?.sequence ? "Graphical scheme & sequence" : "Graphical scheme",
    });
    const schemeHost = schemeDetails.createDiv({ cls: "molbio-ligation-graphical-host" });
    const visual = new SchemeVisual(schemeHost, schemePresentation, {
      canFlipItem: (index) => index === 1,
      onFlipItem: (index) => {
        if (index === 1) applyInsertOrientation(orientation === "reverse" ? "forward" : "reverse", "flip-strand");
      },
      renderToolbarActions: (bar) => {
        const flipBtn = bar.createEl("button", {
          text: orientation === "reverse" ? "Insert: Reverse (Flip)" : "Flip insert",
          cls: "molbio-scheme-editor-btn",
          attr: { type: "button", "data-focus": "flip-insert", "aria-description": "Reverse complement the insert fragment and recompute junctions" },
        });
        flipBtn.addEventListener("click", () => {
          applyInsertOrientation(orientation === "reverse" ? "forward" : "reverse", "flip-insert");
        });
      },
      renderLinkControls: (slot) => {
        const actions = slot.createDiv({ cls: "molbio-scheme-editor-actions" });
        const flipBtn = actions.createEl("button", {
          text: "Flip insert orientation",
          cls: "molbio-scheme-editor-btn",
          attr: { type: "button", "data-focus": "flip-insert-link" },
        });
        flipBtn.addEventListener("click", () => {
          applyInsertOrientation(orientation === "reverse" ? "forward" : "reverse", "flip-insert-link");
        });
      },
    });
    visual.onViewChange = (mode) => { this.previewViewMode = mode; };
    visual.onZoom = (zoom) => { this.previewZoom = zoom; };
    if (this.previewViewMode && this.previewViewMode !== "Stairs") visual.setView(this.previewViewMode);
    if (this.previewZoom && this.previewZoom !== 100) visual.setZoom(this.previewZoom);
    if (this.previewSelection) visual.restoreSelection(this.previewSelection);
    this.previewVisual = visual;
    if (dryRun.ok && dryRun.plasmid?.sequence) {
      const partFeatures: Feature[] = [];
      if (backboneEffectiveLen > 0) {
        partFeatures.push({
          name: backbonePlasmid.name || "Backbone",
          start: 1,
          end: backboneEffectiveLen,
          strand: 1,
          type: "backbone",
        });
      }
      if (insertEffectiveLen > 0) {
        partFeatures.push({
          name: insertPlasmid.name || "Insert",
          start: backboneEffectiveLen + 1,
          end: backboneEffectiveLen + insertEffectiveLen,
          strand: orientation === "reverse" ? -1 : 1,
          type: "insert",
        });
      }
      this.previewSequence = mountSchemeSequence(
        visual,
        `${backbonePlasmid.name || "Backbone"} + ${insertPlasmid.name || "Insert"}`,
        dryRun.plasmid.sequence,
        partFeatures,
        partFeatures.length === 2,
        {
          preserveOrder: true,
          note: "Click Backbone or Insert above to jump directly to its coordinates in the ligated sequence.",
        },
      ) ?? null;
    }

    // Name input.
    const nameRow = parent.createDiv({ cls: "molbio-ligation-row" });
    const constructNameId = "molbio-ligation-construct-name";
    nameRow.createEl("label", {
      text: "Name",
      cls: "molbio-ligation-label molbio-gibson-compact-label",
      attr: { for: constructNameId },
    });
    const defaultName = defaultLigationConstructName(
      ligationRecord(backboneSource, backbonePlasmid, this.availablePlasmids),
      ligationRecord(insertSource, insertPlasmid, this.availablePlasmids),
      insert.endEnzymes,
    );
    const nameInput = nameRow.createEl("input", {
      cls: "molbio-ligation-name-input",
      attr: {
        id: constructNameId,
        name: "ligation-construct-name",
        type: "text",
        autocomplete: "off",
        placeholder: defaultName,
      },
    });
    // Seed the input from the persisted draft if the user previously typed
    // something; otherwise fall back to the auto-generated default name.
    const persistedName = this.draftSnapshot.constructName.trim();
    nameInput.value = persistedName.length > 0
      ? this.draftSnapshot.constructName
      : defaultName;
    const destination = parent.createDiv({ cls: "molbio-modal-hint" });
    const updatePath = () => destination.setText(`Saves to: ${generatedOutputName(this.app, nameInput.value.trim() || defaultName,
      cloningProductNamingOptions(backboneSource.snapshot?.path ?? insertSource.snapshot?.path, { fallback: "ligation-product", displayMax: 34, fileStemMax: 48 }, this.app)).filePath}`);
    updatePath();
    nameInput.addEventListener("input", updatePath);
    // Track step 3 in the draft and persist typed name changes.
    this.draftSnapshot.step = 2;
    this.draftStorage.save(this.draftSnapshot);
    nameInput.addEventListener("input", () => {
      this.draftSnapshot.constructName = nameInput.value;
      this.scheduleDraftSave();
    });

    // Navigation + create buttons.
    const navRow = parent.createDiv({ cls: "molbio-ligation-nav-row" });
    this.prependCloseButton(navRow);
    navRow.createEl("button", { text: "Back", attr: { type: "button" } }).addEventListener("click", onBack);

    if (dryRun.ok) {
      const createBtn = createActionButton(navRow, {
        text: "Create construct",
        cta: true,
        cls: "molbio-ligation-create-btn",
        onClick: () => {
          void withBusyButton(createBtn, "Creating construct…", () =>
            this.createConstruct(
              backbone,
              backbonePlasmid,
              insert,
              insertPlasmid,
              nameInput.value.trim() || nameInput.placeholder,
              backboneSource,
              insertSource,
              assertInputsCurrent,
            ),
          );
        },
      });
      this.createBtn = createBtn;
    }
    this.stepFooterRows[2] = navRow;
    this.dockFooterToFrame(navRow);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Create the construct note
  // ──────────────────────────────────────────────────────────────────────────

  private async createConstruct(
    backbone: DigestFragment,
    backbonePlasmid: Plasmid,
    insert: DigestFragment,
    insertPlasmid: Plasmid,
    outputName: string,
    backboneSource: LigationSourceBinding,
    insertSource: LigationSourceBinding,
    assertInputsCurrent = captureCloningInputGuard(() => this.inputGeneration),
  ): Promise<void> {
    if (!ligationDigestInputsCurrent(backboneSource, insertSource)) {
      notify.warn(STALE_LIGATION_DIGEST);
      return;
    }
    const result = ligate({
      backbone,
      insert,
      backbonePlasmid,
      insertPlasmid,
      backboneSourcePath: backboneSource.snapshot?.path,
      insertSourcePath: insertSource.snapshot?.path,
      outputName,
      insertOrientation: this.insertOrientation ?? "auto",
    });

    if (!result.ok || !result.plasmid) {
      const detail: string[] = [];
      const problems = (result.problems ?? []).slice(0, 3);
      if (problems.length > 0) {
        for (const p of problems) {
          detail.push(`• ${p.message}`);
          if (p.hint) detail.push(`  Try: ${p.hint}`);
        }
      } else {
        detail.push(result.error ?? "unknown error");
      }
      notify.errorAction("Ligation", new Error(detail.join(" | ")));
      return;
    }

    const sourceBindings = [backboneSource, insertSource] as const;
    const sourceSnapshots = sourceBindings.flatMap((binding) =>
      binding.snapshot ? [binding.snapshot] : [],
    );
    let parentPaths = [...new Set(sourceSnapshots.map((snapshot) => snapshot.path))];
    let parentIds = [...new Set(
      sourceSnapshots
        .map((snapshot) => snapshot.id)
        .filter((id): id is string => Boolean(id)),
    )];
    const currentSourceRevisions = () => sourceBindings.flatMap((binding) =>
      binding.snapshot
        ? [{
            role: binding.role,
            path: binding.snapshot.path,
            ...(binding.snapshot.id ? { id: binding.snapshot.id } : {}),
            revision: binding.snapshot.revision,
          }]
        : [],
    );
    const detachedInputs = sourceBindings.flatMap((binding) =>
      binding.snapshot
        ? []
        : [{
            role: binding.role,
            name: binding.detachedName ?? `${binding.role} fragment`,
            ...(binding.suggestedSourcePath ? { suggestedSourcePath: binding.suggestedSourcePath } : {}),
            reason: "Preloaded bases have no saved source-note snapshot to verify against.",
          }],
    );

    try {
      const { file: createdFile, naming } = await createGeneratedOutputFile(
        this.app,
        outputName,
        cloningProductNamingOptions(parentPaths[0], {
          fallback: "ligation-product",
          displayMax: 34,
          fileStemMax: 48,
        }, this.app),
        (candidateNaming) => {
          parentPaths = [...new Set(sourceSnapshots.map((snapshot) => snapshot.path))];
          parentIds = [...new Set(sourceSnapshots.flatMap((snapshot) => snapshot.id ? [snapshot.id] : []))];
          const sourceRevisions = currentSourceRevisions();
          result.plasmid!.name = outputIdentityName(candidateNaming);
          const usedOrientation = result.insertOrientation ?? (this.insertOrientation === "reverse" ? "reverse" : "forward");
          const backboneLen = result.junctions[0]?.position || backbone.sequence?.length || backbone.length;
          const productLen = result.plasmid!.length;
          const insertLen = Math.max(0, productLen - backboneLen);
          const insertFive = result.junctions[0]?.enzyme5
            ?? (usedOrientation === "reverse" ? insert.endEnzymes.threePrime : insert.endEnzymes.fivePrime)
            ?? "blunt";
          const insertThree = result.junctions[1]?.enzyme3
            ?? (usedOrientation === "reverse" ? insert.endEnzymes.fivePrime : insert.endEnzymes.threePrime)
            ?? "blunt";
          const assemblyParts = [
            {
              id: "backbone",
              name: backbonePlasmid.name || "Backbone",
              role: "backbone",
              length: backboneLen,
              strand: 1 as const,
              fivePrime: backbone.endEnzymes.fivePrime ?? "blunt",
              threePrime: backbone.endEnzymes.threePrime ?? "blunt",
              ...(backboneLen > 0 ? { productStart: 1, productEnd: backboneLen } : {}),
              ...(backboneSource.snapshot?.path ? { sourcePath: backboneSource.snapshot.path } : {}),
            },
            {
              id: "insert",
              name: insertPlasmid.name || "Insert",
              role: "insert",
              length: insertLen,
              strand: (usedOrientation === "reverse" ? -1 : 1),
              fivePrime: insertFive,
              threePrime: insertThree,
              ...(insertLen > 0 ? { productStart: backboneLen + 1, productEnd: productLen } : {}),
              ...(insertSource.snapshot?.path ? { sourcePath: insertSource.snapshot.path } : {}),
            },
          ];
          const bothBlunt = result.junctions[0]?.type === "blunt" && result.junctions[1]?.type === "blunt";
          const assemblyJunctions = result.junctions.map((j, idx) => {
            const lost = j.type === "compatible" && result.plasmid?.sequence
              ? lostJunctionSite(result.plasmid.sequence, j.position, j.enzyme3, j.enzyme5)
              : null;
            return {
              from: idx === 0 ? 0 : 1,
              to: idx === 0 ? 1 : 0,
              kind: "restriction" as const,
              enzyme3: j.enzyme3 ?? "blunt",
              enzyme5: j.enzyme5 ?? "blunt",
              type: j.type,
              ok: j.type !== "incompatible" && !lost && !bothBlunt,
              ...(lost ? { lostSite: lost } : {}),
              ...(bothBlunt && j.type === "blunt" ? { reason: "Both junctions are blunt — ligation is non-directional." } : {}),
            };
          });
          let noteBody = buildCloningProductNote(result.plasmid!, {
            mode: "created",
            source: `ligation (${backbonePlasmid.name} + ${insertPlasmid.name})`,
            timestamp: localDate(),
            ...(parentPaths[0] ? { sourceNoteName: parentPaths[0] } : {}),
            ...(parentPaths.length > 0 ? { parentNoteNames: parentPaths } : {}),
            sourcePrivate: sourceSnapshots.some((snapshot) => snapshot.isPrivate),
            extraFrontmatter: plasmidAliasFrontmatter(this.app, candidateNaming.filePath, result.plasmid!.name, {
              "molbio-parent-ids": parentIds,
              "molbio-source-revisions": sourceRevisions,
              "assembly-parts": assemblyParts,
              "assembly-junctions": assemblyJunctions,
              ...(detachedInputs.length > 0 ? { "molbio-detached-inputs": detachedInputs } : {}),
            }),
            aboutNotes: [
              `Construct created from ${backbonePlasmid.name} and ${insertPlasmid.name}. Review junctions before ordering or downstream use.`,
            ],
          });

          // Append a `## Parent notes` body section listing every parent
          // file with a wiki-link, so users can navigate back to both backbone
          // and insert even though the YAML key only holds the first one. This
          // mirrors the Gibson assembly modal's parent-notes section.
          if (parentPaths.length > 1) {
            const parentList = parentPaths
              .map((path) => `- [[${path}]]`)
              .join("\n");
            noteBody += `\n## Parent notes\n\nAssembled from ${parentPaths.length} parent notes:\n\n${parentList}\n`;
          }
          return noteBody;
        },
        {
          assertInputsCurrent,
          sourceSnapshots,
          sourcePrivate: () => sourceSnapshots.some((snapshot) => snapshot.isPrivate),
          validateBeforeAttempt: async () => {
            try {
              await assertVaultPlasmidSourcesCurrent(this.app, sourceSnapshots);
            } catch (error) {
              if (error instanceof VaultPlasmidSourceChangedError
                && sourceBindings.some((binding) => binding.digest && binding.snapshot?.path === error.path)) {
                throw new Error(STALE_LIGATION_DIGEST);
              }
              throw error;
            }
            if (!ligationDigestInputsCurrent(backboneSource, insertSource)) {
              throw new Error(STALE_LIGATION_DIGEST);
            }
          },
        },
      );
      const parentSuffix = parentPaths.length > 0
        ? ` · Assembled from ${parentPaths.length} parent note${parentPaths.length === 1 ? "" : "s"}`
        : "";
      const successMessage = `Created "${naming.displayName}" (${result.plasmid.length.toLocaleString()} bp) → ${naming.filePath}${parentSuffix}`;

      // Successful create — clear the recovery draft (Esc-close still
      // preserves it) and close the dialog while revealing the new note.
      this.clearDraftState();
      this.dismissRestoreBanner();
      this.close();

      if (createdFile instanceof TFile) {
        const parentNoteIds = [...new Set(
          sourceSnapshots.map((snapshot) => snapshot.id ?? snapshot.path),
        )];
        const activitySources = sourceSnapshots.map((snapshot) =>
          captureResultSourceRevision(snapshot.path, snapshot.plasmid));
        const sourceSummary = sourceBindings.map((binding) =>
          `${binding.role === "backbone" ? "Backbone" : "Insert"}: ${binding.snapshot?.path ?? binding.detachedName ?? "preloaded fragment"}.`,
        ).join(" ");
        await logActivity(this.app, createdFile, "ligation",
          `${backbonePlasmid.name} + ${insertPlasmid.name} → ${naming.displayName} (${result.plasmid.length.toLocaleString()} bp)`,
          "user",
          {
            operationId: "ligation",
            parentNoteIds,
            parentPaths,
            sourceRevision: activitySources[0],
            sourceRevisions: activitySources,
            outputNotePath: naming.filePath,
            resultStatus: "succeeded",
            resultDetail: sourceSummary,
            displayName: naming.displayName,
            fullOutputName: naming.provenanceName,
            outputFileStem: naming.fileStem,
          });
        try {
          await syncPlasmidMetadata(this.app, createdFile, result.plasmid);
        } catch (err) {
          console.warn("MolBio: failed to sync ligation metadata", err);
        }
        await openCloningProduct(this.app, createdFile);
        this.notifyConstructCreated(createdFile, result.plasmid, successMessage);
      } else {
        notify.ok(successMessage);
      }
    } catch (err) {
      notify.error("Create note", err);
    }
  }

  /** Build the three post-create verification modal launchers for a new construct. Each loads its dialog on first use. */
  private verifyConstructActions(
    createdFile: TFile,
    createdPlasmid: Plasmid,
  ): ReadonlyArray<{ label: string; ariaLabel: string; errorTitle: string; load: () => Promise<() => void> }> {
    return [
      {
        label: "Design verification primers",
        ariaLabel: "Design verification primers: Open primer-design modal preloaded with the new construct",
        errorTitle: "Open primer design",
        load: async () => {
          const { PrimerDesignModal } = await import("./primer-design-modal");
          return () => new PrimerDesignModal({ app: this.app, plasmid: createdPlasmid, file: createdFile }).open();
        },
      },
      {
        label: "Simulate diagnostic digest",
        ariaLabel: "Simulate diagnostic digest: Open restriction-digest modal preloaded with the new construct",
        errorTitle: "Open restriction digest",
        load: async () => {
          const { DigestModal } = await import("./digest-modal");
          return () => new DigestModal({ app: this.app, plasmid: createdPlasmid, file: createdFile }).open();
        },
      },
      {
        label: "Import Sanger trace",
        ariaLabel: "Import Sanger trace: Open the Sanger trace import modal",
        errorTitle: "Open Sanger trace import",
        load: async () => {
          // Pass the just-created construct so the trace note is
          // tagged for comparison against this plasmid.
          const { ImportAb1Modal } = await import("./import-ab1-modal");
          return () => new ImportAb1Modal({ app: this.app, sourcePlasmid: createdFile }).open();
        },
      },
    ];
  }

  /**
   * Show an actionable creation notice over the newly opened Workbench tab so
   * the user can launch verification primers, a diagnostic digest, or Sanger
   * trace import without staying inside the ligation dialog.
   */
  private notifyConstructCreated(createdFile: TFile, createdPlasmid: Plasmid, message: string): void {
    if (typeof document === "undefined" || typeof notify.actionable !== "function") {
      notify.ok(message);
      return;
    }
    const fragment = document.createDocumentFragment();
    const line = document.createElement("div");
    line.className = "molbio-notice-line";
    line.textContent = message;
    fragment.append(line);

    let notice: ReturnType<typeof notify.actionable> | undefined;
    for (const action of this.verifyConstructActions(createdFile, createdPlasmid)) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "molbio-notice-action-btn molbio-notice-choice-btn";
      button.textContent = action.label;
      button.setAttribute("aria-label", action.ariaLabel);
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        try { notice?.hide?.(); } catch { /* Test stubs may return a non-Notice value. */ }
        void action.load().then((open) => open()).catch((error) => notify.error(action.errorTitle, error));
      });
      fragment.append(button);
    }

    notice = notify.actionable(fragment, 12000);
  }

  /**
   * Replace the modal body with a "Construct created"
   * success panel. Offers 3 verify-this-construct handoffs (primer design,
   * diagnostic digest, Sanger import) plus a plain Done button.
   *
   * Mounted only on the success path, so the layout doesn't jump for
   * users who never reach it. Uses the shared `molbio-pcr-handoff-btn`
   * class so styling matches existing cross-workflow handoffs.
   */
  private renderVerifySuccessFooter(
    createdFile: TFile,
    createdPlasmid: Plasmid,
    displayName: string,
  ): void {
    const { contentEl } = this;
    // The frame docks these actions outside contentEl; a completed preview
    // must not leave an enabled Create action below the success panel.
    for (const footer of this.stepFooterRows) footer?.remove();
    this.stepFooterRows = [null, null, null];
    this.createBtn = null;
    // The success panel is its own screen: it sizes to its content instead of
    // keeping the height the steps held or the user dragged.
    releaseStepHeight(this, { userHeight: true });
    contentEl.empty();
    contentEl.addClass("molbio-ligation-success");
    this.modalEl.addClass("molbio-ligation-success-shell");

    const panel = contentEl.createDiv({ cls: "molbio-cloning-verify-footer" });
    panel.createEl("h3", { text: "Construct created" });

    const actionsRow = panel.createDiv({ cls: "molbio-import-summary-actions" });

    for (const action of this.verifyConstructActions(createdFile, createdPlasmid)) {
      const button = actionsRow.createEl("button", {
        cls: "molbio-pcr-handoff-btn",
        text: action.label,
        attr: { type: "button", "aria-label": action.ariaLabel },
      });
      button.addEventListener("click", () => {
        if (this.handoffInFlight) return;
        this.handoffInFlight = true;
        void action.load()
          .then((open) => {
            if (!this.contentEl.isConnected) return;
            this.closeNow();
            open();
          })
          .catch((error) => notify.error(action.errorTitle, error))
          .finally(() => {
            this.handoffInFlight = false;
          });
      });
    }

    const closeRow = panel.createDiv({ cls: "molbio-ligation-nav-row" });
    const doneBtn = closeRow.createEl("button", {
      text: "Done",
      attr: { type: "button" },
    });
    doneBtn.addEventListener("click", () => this.close());
    // Focus the Done button so Enter dismisses; Tab cycles through handoffs.
    setTimeout(() => doneBtn.focus(), 0);
  }
}
