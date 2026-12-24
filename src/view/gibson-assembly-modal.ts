import { viewAction } from "./view-action";
import { copyStandaloneExport, StandaloneExportCancelled } from "../standalone-export-privacy";
import { assertOpenEditorsCurrent } from "./workbench-sequence-edit-guard";
import { MULTIPART_TRANSFORM_REFUSAL } from "../plasmid/multipart-guard";
import { SchemeVisual, schemeSwitch, type SchemeLink, type SchemePresentation } from "./scheme-visual";
import { mountSchemeSequence, type MountedSchemeSequence } from "./scheme-sequence";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "../util/local-date.ts";
/**
 * gibson-assembly-modal.ts — Gibson assembly modal.
 *
 * A 2-step wizard:
 *   Step 1 — Configure fragments (fragment list, overlap params)
 *   Step 2 — Preview junctions + name the construct → Create
 *
 * Golden Gate (Type IIS) cloning has its own dedicated modal
 * (golden-gate-modal.ts); this modal is Gibson-only.
 *
 * The vault scan and step-flow pattern follows LigationModal.
 */

import { App, setIcon, TFile } from "obsidian";
import { computeVaultRevision, isVaultRevision } from "../vault-revision";
import { MolBioModal } from "./molbio-modal";
import { resolveActivePlasmidFile, resolveActiveWorkbenchSelectionContext } from "./active-plasmid-file";
import {
  assembleFragments,
  orientAssemblyFragment,
  type AssemblyFragment,
  type AssemblyOptions,
  type AssemblyResult,
} from "../plasmid/gibson";
import { complement } from "../plasmid/bio";
import { getMolBioPlugin } from "../plugin-id";
import { goldenGateSelectionChoiceOptions } from "./golden-gate-selection-choice";
import { tmNearestNeighbor } from "../plasmid/primer";
import { simulatePcr } from "../plasmid/pcr";
import { designGibsonOverlapPrimers, gibsonPcrPairWarnings } from "../plasmid/primer-tails";
import { findUserPrimerLibraryFile, isUserPrimerLibraryCandidate, userPrimerLibraryPath } from "../primer-library-file";
import { PrimerLibraryModal } from "./primer-library-modal";
import { plasmidAliasFrontmatter } from "./plasmid-note-aliases";
import { ensurePlasmidFeatureIds, repairDuplicateFeatureIds } from "../plasmid/identity";
import type { Feature, Plasmid } from "../plasmid/types";
import { formatBpRange } from "../plasmid/format-range";
import { parsePlasmidBlock } from "../plasmid/parse";
import { clipFeaturesToDigestFragment } from "../plasmid/fragment-features";
import { logActivity } from "./activity-log";
import { captureResultSourceRevision } from "../result-source-revision";
import {
  extractFirstPlasmidBlock,
  annotateFreshPlasmidAgainstCache,
  loadVaultPlasmids,
  type VaultPlasmid,
} from "../vault-utils";
import { syncPlasmidMetadata } from "./dataview-sync";
import { compactDisplayName, ensureGeneratedOutputFolder, generatedOutputFolder, generatedOutputName, outputIdentityName, type GeneratedOutputName } from "../vault-names";
import { MAX_BRIDGE_ASSEMBLY_FRAGMENTS, normalizeBridgeAssemblyInput } from "../bridge-analysis-limits";
import { confirmDialog, setModalTitleHeading, withBusyButton } from "./modal-utils";
import { setButtonDisabledReason, setupWizardStepStrip, type WizardStepStripController } from "./ui-utils";
import { attachFuzzySourcePicker, FuzzySourceModal, type FuzzySourcePicker } from "./fuzzy-source-picker";
import { anchorModalTop, holdStepHeight, releaseStepHeight } from "./modal-layout-stability";
import {
  addPrimersToDoc, buildGibsonPrimerLibraryBatch, parsePrimerLibrary,
  partitionPrimerBatchBySequence, serializePrimerLibrary, type LibraryPrimer,
} from "../plasmid/primer-library";
import {
  abbreviateGibsonOverlap,
  buildGibsonConstructPreview,
  dedupePlasmidsByPath,
  defaultGibsonConstructName,
  designGibsonAssemblyPrimerPlan,
  formatAssemblyPrimerExport,
  gibsonBackboneIndex,
  gibsonBackboneOrigin,
  gibsonJunctionTable,
  hasMeaningfulGibsonFragmentContent,
  resolveGibsonRange,
  type GibsonOverlapPrimerPlan,
  type GibsonConstructPreview,
  type GibsonRecoveredPrimerPair,
} from "./gibson-utils";
import { formatError, notify } from "../util/notify";
import { PrimerDesignModal } from "./primer-design-modal";
import { DigestModal } from "./digest-modal";
import { ImportAb1Modal } from "./import-ab1-modal";
import {
  cancelAndClearDraft,
  createFormDraft,
  debouncedSave,
  formatDraftAge,
  type DebouncedDraftWriter,
  type FormDraftLoadResult,
  type FormDraftStorage,
} from "../util/form-draft";
import {
  assertVaultPlasmidSourcesCurrent,
  captureCloningInputGuard,
  captureVaultPlasmidSource,
  VaultPlasmidSourceChangedError,
  vaultPlasmidFromSourceSnapshot,
  type VaultPlasmidSourceSnapshot,
} from "./cloning-workflow-safety";
import {
  buildCloningProductNote,
  buildNativeCloningRun,
  createOrReuseNativeCloningOutput,
  openCloningProduct,
  prepareNativeCloningSavePlan,
  type NativeCloningRun,
  type NativeCloningSourceInput,
} from "./native-cloning-save";
import { SequenceRecoveryModal } from "./sequence-recovery-modal";
import { clearObsidianTooltips } from "./tooltip-utils";
import {
  getGibsonFragmentSourceState,
  gibsonVaultSourceOptionLabel,
  isGibsonVaultSourceReady,
  type GibsonSourceScanState,
} from "./gibson-source-readiness";

/** Drafts are latest-wins (see `createFormDraft`): the draft notice says so. */
const DRAFT_REPLACED_NOTE = "New work replaces this draft.";

// Form labels carry no trailing colon.

/**
 * Designed primers join the user's primer library: the note the Primer
 * library opens. Without one they start `Primers.md` in the project folder,
 * which the Primer library then opens. Never a bundled sample note.
 */
export function gibsonPrimerLibraryPath(app: App, sourcePath?: string): string {
  return userPrimerLibraryPath(app, sourcePath);
}

export interface GibsonPrimerDestination {
  path: string;
  sourcePath?: string;
  revision: string | null;
  file: TFile | null;
  libraryPaths: string[];
  /** Primers already saved there, so new names avoid theirs. */
  primers: Array<Pick<LibraryPrimer, "name" | "sequence">>;
}

function userPrimerLibraryPaths(app: App): string[] {
  const paths = (app.vault.getMarkdownFiles?.() ?? [])
    .filter(file => isUserPrimerLibraryCandidate(app, file))
    .map((file) => file.path);
  const discovered = findUserPrimerLibraryFile(app);
  if (discovered) paths.push(discovered.path);
  return [...new Set(paths)].sort();
}

/** Start this read when the destination is displayed, before enabling Create. */
export async function captureGibsonPrimerDestination(app: App, sourcePath?: string): Promise<GibsonPrimerDestination> {
  const path = gibsonPrimerLibraryPath(app, sourcePath);
  const target = app.vault.getAbstractFileByPath(path);
  if (target && !(target instanceof TFile)) throw new Error(`${path} is not a primer note. Refresh the preview.`);
  const plan: GibsonPrimerDestination = {
    path, sourcePath, file: target, revision: null, libraryPaths: userPrimerLibraryPaths(app), primers: [],
  };
  if (plan.file) {
    const { size, mtime } = plan.file.stat;
    const source = await app.vault.read(plan.file);
    plan.revision = computeVaultRevision(source);
    plan.primers = parsePrimerLibrary(source).primers.map(({ name, sequence }) => ({ name, sequence }));
    if (plan.file.stat.size !== size || plan.file.stat.mtime !== mtime) throw new Error(`${path} changed. Refresh the preview.`);
  }
  await assertGibsonPrimerDestinationCurrent(app, plan);
  return plan;
}

async function assertGibsonPrimerDestinationCurrent(app: App, plan: GibsonPrimerDestination): Promise<void> {
  const changed = () => new Error(`The primer library destination changed (${plan.path}). Refresh the preview before creating the construct.`);
  const checkIdentity = () => {
    if (gibsonPrimerLibraryPath(app, plan.sourcePath) !== plan.path
      || JSON.stringify(userPrimerLibraryPaths(app)) !== JSON.stringify(plan.libraryPaths)
      || (app.vault.getAbstractFileByPath(plan.path) ?? null) !== plan.file
      || (plan.file && plan.file.path !== plan.path)) throw changed();
  };
  checkIdentity();
  if (plan.file) {
    const source = await app.vault.read(plan.file);
    checkIdentity();
    if (computeVaultRevision(source) !== plan.revision) throw new Error(`${plan.path} changed. Refresh the preview.`);
  }
}

/** Notice after Create construct: how many primers were added and where. */
export function gibsonPrimerSaveMessage(summary: { newCount: number; alreadyCount: number }, path: string): string {
  const { newCount, alreadyCount } = summary;
  if (newCount === 0) {
    return alreadyCount === 1
      ? `The Gibson primer was already in ${path}.`
      : `All ${alreadyCount} Gibson primers were already in ${path}.`;
  }
  const saved = `Saved ${newCount} Gibson primer${newCount === 1 ? "" : "s"} to ${path}.`;
  if (alreadyCount === 0) return saved;
  return `${saved} ${alreadyCount} ${alreadyCount === 1 ? "was" : "were"} already there.`;
}

export async function appendGibsonPrimers(
  app: App, primers: readonly LibraryPrimer[], path: string, expectedFile?: TFile | null, expectedRevision?: string | null,
): Promise<{ newCount: number; alreadyCount: number }> {
  return PrimerLibraryModal.appendPrimersDedupedBySequence(app, primers, path, expectedFile, expectedRevision);
}

// ────────────────────────────────────────────────────────────────────────────
// Gibson draft persistence (TransientFormDraft)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Snapshot of the Gibson / Golden Gate wizard form persisted to
 * localStorage on every input change. Restored from the "Restore
 * previous Gibson setup" banner when the user re-opens the modal.
 * Cleared on a successful Create construct action.
 *
 * `step` records which wizard step the user was on (0 = fragments,
 * 1 = preview). Restore always lands the user on step 1 —
 * step 2 derives from step 1, so a single click on
 * "Preview" reconstitutes the preview pane deterministically.
 */
type GibsonSourceReference = Pick<VaultPlasmidSourceSnapshot, "path" | "revision">;

interface GibsonEditedDerivedSource {
  sourceSnapshot?: GibsonSourceReference;
  knownPrivate?: boolean;
  detached?: boolean;
}

interface GibsonFragmentDraft {
  amplify?: boolean;
  isPcrProduct?: boolean;
  isDigestFragment?: boolean;
  assemblyRole?: "backbone" | "insert";
  reverseComplement?: boolean;
  /** JSON-safe upstream context; re-read and revision-check before preview. */
  features?: Feature[];
  sourcePath?: string;
  sourceSnapshot?: GibsonSourceReference;
  sourceRegion?: GibsonFragmentPreviewRegion;
  sourceOrientation?: GibsonFragmentOrientation;
  /** Retained upstream privacy provenance if derived custom bases are edited. */
  editedDerivedSource?: GibsonEditedDerivedSource;
  source: string;
  customSeq: string;
  customName: string;
  rangeStart: number;
  rangeEnd: number;
}
interface GibsonFormState {
  version: 1;
  step: 0 | 1;
  mode: "gibson" | "goldengate";
  minOverlap: number;
  maxOverlap: number;
  overhangLength: number;
  targetOverlap?: number;
  targetTm?: number;
  autoPrimers?: boolean;
  fragments: GibsonFragmentDraft[];
}

/** Single per-vault draft slot. The modal isn't anchored to a single
 *  plasmid (fragments can come from any combination of plasmids +
 *  custom sequences) so a global slot is the cleanest mapping. */
const GIBSON_DRAFT_KEY = "molbio.draft.gibson.default";

/**
 * A form that holds only what a fresh dialog fills in itself (two empty rows, at
 * most the opening vault note picked for the first, the default overlaps) is a starting
 * point, not a draft: nothing the scientist entered is lost without it.
 */
function isFreshGibsonForm(state: GibsonFormState, openingSource: string): boolean {
  const [first, second, ...more] = state.fragments;
  const bare = (fragment: GibsonFragmentDraft | undefined, sourceOk: (source: string) => boolean): boolean => {
    if (!fragment || !sourceOk(fragment.source)) return false;
    const defaults = { source: fragment.source, customSeq: "", customName: "", rangeStart: 0, rangeEnd: 0 };
    const keys = Object.keys({ ...defaults, ...fragment }).sort();
    return JSON.stringify(fragment, keys) === JSON.stringify(defaults, keys);
  };
  return state.targetOverlap === undefined && state.targetTm === undefined && state.autoPrimers === undefined
    && state.minOverlap === 15 && state.maxOverlap === 50 && more.length === 0
    && bare(first, (source) => source === "" || source === openingSource) && bare(second, (source) => source === "");
}

/** Compare form content independently of property order and the non-restored preview step. */
function gibsonDraftKey(state: GibsonFormState): string {
  return JSON.stringify({ ...state, step: 0 }, (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value);
}
let gibsonFormInstanceId = 0;
let gibsonFragmentSourceId = 0;

/** Names shared by more than one vault source; their options carry the path. */
function repeatedSourceNames(sources: readonly VaultPlasmid[]): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const vp of sources) (seen.has(vp.name) ? repeated : seen).add(vp.name);
  return repeated;
}

function createGibsonFragmentSourceId(): string {
  gibsonFragmentSourceId += 1;
  return `gibson-fragment-${gibsonFragmentSourceId}`;
}

// ────────────────────────────────────────────────────────────────────────────
// Preloaded fragment interface (for PCR / digest handoff)
// ────────────────────────────────────────────────────────────────────────────

export interface PreloadedGibsonFragment {
  name: string;
  sequence: string;
  sourceFile?: TFile;
  /**
   * Original parent captured by an upstream workflow. When the bases are a
   * PCR/digest derivative, this is provenance only: never re-read sourceFile
   * and pretend its current full sequence produced the derived fragment.
   */
  sourceSnapshot?: VaultPlasmidSourceSnapshot;
  /** Preview semantics supplied by an upstream derived-fragment workflow. */
  sourceRegion?: GibsonFragmentPreviewRegion;
  sourceOrientation?: GibsonFragmentOrientation;
  /** Explicit upstream PCR provenance; independent of the scientist's label. */
  isPcrProduct?: boolean;
  /** Explicit upstream digest provenance, used for the loaded-fragment label. */
  isDigestFragment?: boolean;
  /** A scientist's explicit assembly role, independent of template topology. */
  assemblyRole?: "backbone" | "insert";
  reverseComplement?: boolean;
  /**
   * Optional fragment-relative annotations supplied by upstream workflows such
   * as Digest. Drafts retain these annotations and their extraction evidence;
   * their captured source revision is checked again before preview.
   */
  features?: Feature[];
}

interface GibsonAssemblyModalOptions {
  preloadedFragments?: PreloadedGibsonFragment[];
  /** Resume the exact fragment order and overlap settings after adding bases. */
  resumeDraft?: GibsonFormState;
}

// ────────────────────────────────────────────────────────────────────────────
// Per-fragment state managed by the UI
// ────────────────────────────────────────────────────────────────────────────

interface FragmentEntry {
  /** Stable within one modal instance; survives row reorder without using names. */
  id: string;
  /** "vault:<path>" or "custom" */
  source: string;
  customSeq: string;
  customName: string;
  /** Optional sub-range start (1-based). 0 = none. */
  rangeStart: number;
  /** Optional sub-range end (1-based). 0 = none. */
  rangeEnd: number;
  /** Fragment-relative annotations, including captured extraction evidence. */
  preloadedFeatures?: Feature[];
  /** Live parent handle; drafts persist its path rather than the TFile. */
  preloadedSourceFile?: TFile;
  /** Preserved parent path even when the file was renamed or deleted before restore. */
  preloadedSourcePath?: string;
  /** Immutable source for derived bases or a range chosen from a feature. */
  preloadedSourceSnapshot?: VaultPlasmidSourceSnapshot;
  /** A saved reference becomes a full snapshot only after revision validation. */
  restoredSource?: GibsonSourceReference;
  /** Upstream source coordinates retained for a derived preloaded fragment. */
  preloadedSourceRegion?: GibsonFragmentPreviewRegion;
  /** Upstream source orientation retained for a derived preloaded fragment. */
  preloadedSourceOrientation?: GibsonFragmentOrientation;
  amplify?: boolean;
  preloadedIsPcrProduct?: boolean;
  preloadedIsDigestFragment?: boolean;
  /** Retained upstream privacy provenance if derived custom bases are edited. */
  editedDerivedSource?: GibsonEditedDerivedSource;
  assemblyRole?: "backbone" | "insert";
  reverseComplement?: boolean;
}

// Drafts already use zero for a blank endpoint. Keep a typed zero or an
// unparseable number invalid across a save and restore without changing the draft format.
const INVALID_GIBSON_RANGE_INPUT = Number.MIN_SAFE_INTEGER;

function readGibsonRangeInput(input: HTMLInputElement): number {
  if (input.value === "" && !input.validity.badInput) return 0;
  const value = input.valueAsNumber;
  return Number.isFinite(value) && value !== 0 ? value : INVALID_GIBSON_RANGE_INPUT;
}

function restoreGibsonRangeInput(value: number): string {
  return value === INVALID_GIBSON_RANGE_INPUT ? "0" : value ? String(value) : "";
}

function resolveGibsonFragmentRange(entry: FragmentEntry, plasmid: Plasmid) {
  if (!Number.isSafeInteger(entry.rangeStart) || entry.rangeStart < 0) {
    return { ok: false, error: "Enter a positive whole number for the start." } as const;
  }
  if (!Number.isSafeInteger(entry.rangeEnd) || entry.rangeEnd < 0) {
    return { ok: false, error: "Enter a positive whole number for the end." } as const;
  }
  return resolveGibsonRange(entry.rangeStart, entry.rangeEnd, plasmid.length, plasmid.topology);
}

export interface GibsonFragmentSourceBinding {
  role: string;
  fragmentId: string;
  isPcrProduct?: boolean;
  isDigestFragment?: boolean;
  assemblyRole?: "backbone" | "insert";
  reverseComplement?: boolean;
  snapshot?: VaultPlasmidSourceSnapshot;
  /** The exact span selected at preview time, expressed in source coordinates. */
  selectedRegion: GibsonFragmentPreviewRegion;
  /** The fragment direction used to produce the preview sequence. */
  orientation: GibsonFragmentOrientation;
  /** Preserved index diagnostic; path selection is the explicit disambiguator. */
  identityConflict?: VaultPlasmid["identityConflict"];
  /** A preloaded sequence had a source file but no reviewed revision. */
  detached?: true;
  detachedReason?: "custom-sequence-has-no-vault-parent" | "upstream-source-revision-unavailable";
  /** Retained upstream snapshot checked for privacy and staleness after derived custom edits. */
  privacySnapshot?: VaultPlasmidSourceSnapshot;
  /** True when edited derived custom bases came from a private source. */
  privacyTainted?: true;
}

export type GibsonFragmentPreviewRegion =
  | { kind: "full-note" }
  | { kind: "range"; start: number; end: number }
  | { kind: "derived" }
  | { kind: "custom" };

export type GibsonFragmentOrientation = "forward" | "reverse-complement" | "derived" | "custom";

function gibsonRegionFrontmatterFields(region: GibsonFragmentPreviewRegion): Record<string, string | number> {
  return {
    selectedRegionKind: region.kind,
    ...(region.kind === "range" ? {
      selectedRegionStart: region.start,
      selectedRegionEnd: region.end,
    } : {}),
  };
}

function gibsonIdentityConflictFrontmatterFields(
  identityConflict: VaultPlasmid["identityConflict"],
): Record<string, string> {
  if (!identityConflict) return {};
  return {
    identityConflictCode: identityConflict.code,
    identityConflictId: identityConflict.id,
    // A newline-safe scalar keeps every conflicting exact path recoverable
    // through the current flat-frontmatter writer.
    identityConflictPaths: identityConflict.paths.join("\n"),
  };
}

function nativeGibsonRegion(
  region: GibsonFragmentPreviewRegion,
): Record<string, string | number> {
  return {
    kind: region.kind,
    ...(region.kind === "range" ? { start: region.start, end: region.end } : {}),
  };
}

function nativeGibsonSourceBinding(
  binding: GibsonFragmentSourceBinding,
): Record<string, unknown> {
  return {
    role: binding.role,
    fragmentId: binding.fragmentId,
    selectedRegion: nativeGibsonRegion(binding.selectedRegion),
    orientation: binding.orientation,
    ...(binding.reverseComplement ? { reverseComplement: true } : {}),
    ...(binding.snapshot && !binding.detached ? {
      path: binding.snapshot.path,
      ...(binding.snapshot.id ? { id: binding.snapshot.id } : {}),
      revision: binding.snapshot.revision,
    } : {}),
    ...(binding.identityConflict ? {
      identityConflict: {
        code: binding.identityConflict.code,
        id: binding.identityConflict.id,
        paths: [...binding.identityConflict.paths],
      },
    } : {}),
    ...(binding.detached ? {
      detached: true,
      reason: binding.detachedReason ?? "upstream-source-revision-unavailable",
    } : {}),
  };
}

function nativeGibsonFragment(
  fragment: AssemblyFragment,
): Record<string, unknown> {
  return {
    name: fragment.name,
    sequence: fragment.sequence,
    ...(fragment.reverseComplement ? { reverseComplement: true } : {}),
    ...(fragment.features ? {
      features: fragment.features.map((feature) => ({ ...feature })),
    } : {}),
  };
}

function gibsonPcrProductRecords(
  fragments: readonly AssemblyFragment[],
  bindings: readonly GibsonFragmentSourceBinding[],
  pairs: readonly GibsonRecoveredPrimerPair[],
): Record<string, unknown>[] {
  return pairs.map((pair) => {
    const fragment = fragments[pair.fragmentIndex];
    const binding = bindings[pair.fragmentIndex];
    if (!fragment || !binding || binding.fragmentId !== pair.fragmentId) {
      throw new Error(`Could not match PCR product ${pair.productName} to its template.`);
    }
    return {
      fragmentId: pair.fragmentId,
      fragmentIndex: pair.fragmentIndex,
      productName: pair.productName,
      productLength: pair.productLength,
      template: nativeGibsonSourceBinding(binding),
      primers: {
        forward: pair.forwardPrimer,
        reverse: pair.reversePrimer,
      },
    };
  });
}

/**
 * Freeze the exact Gibson preview inputs and output behind one durable native
 * run. The fingerprint covers the captured source bindings, fragment bases
 * and annotations, settings, product, junctions, and warnings; it records
 * one reviewed input set rather than claiming biology-equivalence (feature
 * IDs can legitimately differ between otherwise similar constructs).
 * Fragment bases are retained even when a source binding is detached; the
 * detached binding never becomes a fabricated live source snapshot.
 */
export function buildGibsonNativeCloningRun(
  fragments: readonly AssemblyFragment[],
  options: AssemblyOptions,
  assembly: AssemblyResult,
  bindings: readonly GibsonFragmentSourceBinding[],
  computedAt?: string,
  recoveredPrimerPairs: readonly GibsonRecoveredPrimerPair[] = [],
): NativeCloningRun {
  if (!assembly.ok || !assembly.plasmid) {
    throw new Error("A Gibson native run requires a successful assembled product.");
  }
  if (bindings.length !== fragments.length) {
    throw new Error("A Gibson native run requires one source binding per fragment.");
  }

  const warnings = [...assembly.junctions.flatMap((junction) => junction.warnings ?? []),
    ...(assembly.annotationWarnings ?? []),
    ...(assembly.competingJoins ?? []).map((join) => join.message),
    ...(assembly.expressionWarnings ?? []).map((warning) => warning.message)];
  const sourceInputs: NativeCloningSourceInput[] = bindings.map((binding) => ({
    role: binding.role,
    fragmentId: binding.fragmentId,
    selectedRegion: nativeGibsonRegion(binding.selectedRegion),
    orientation: binding.orientation,
    ...(binding.reverseComplement ? { reverseComplement: true } : {}),
    ...(binding.snapshot && !binding.detached
      ? { snapshot: binding.snapshot }
      : {
          detached: true as const,
          detachedReason: binding.detachedReason ?? "upstream-source-revision-unavailable",
        }),
  }));
  const sourceBindingRecords = bindings.map(nativeGibsonSourceBinding);
  const pcrProducts = gibsonPcrProductRecords(fragments, bindings, recoveredPrimerPairs);
  // Reconstruction has already joined pieces justified by source evidence.
  // Independent saved annotations may still share IDs: keep every row and
  // repair only the collisions, deterministically, before freezing the run.
  const product = ensurePlasmidFeatureIds(repairDuplicateFeatureIds({
    ...assembly.plasmid,
    features: assembly.plasmid.features.map((feature) => ({ ...feature })),
  }), { rejectDuplicates: true });
  const operation = options.mode === "goldengate" ? "goldengate" : "gibson";
  const operationLabel = operation === "goldengate" ? "Golden Gate" : "Gibson";

  return buildNativeCloningRun({
    operation,
    ...(computedAt ? { computedAt } : {}),
    sources: sourceInputs,
    parameters: {
      settings: {
        mode: options.mode ?? "gibson",
        ...(options.minOverlap !== undefined ? { minOverlap: options.minOverlap } : {}),
        ...(options.maxOverlap !== undefined ? { maxOverlap: options.maxOverlap } : {}),
        ...(options.overhangLength !== undefined ? { overhangLength: options.overhangLength } : {}),
        ...(options.origin ? { origin: { ...options.origin } } : {}),
      },
      fragments: fragments.map(nativeGibsonFragment),
      sourceBindings: sourceBindingRecords,
      ...(pcrProducts.length > 0 ? { pcrProducts } : {}),
    },
    result: {
      product: {
        ...(product.id ? { id: product.id } : {}),
        name: product.name,
        length: product.length,
        topology: product.topology,
        features: product.features.map((feature) => ({ ...feature })),
        ...(product.sequence !== undefined ? { sequence: product.sequence } : {}),
      },
      junctions: assembly.junctions.map((junction) => ({
        upstreamIdx: junction.upstreamIdx,
        downstreamIdx: junction.downstreamIdx,
        overlapSequence: junction.overlapSequence,
        overlapLength: junction.overlapLength,
        position: junction.position,
        ...(junction.tm !== undefined ? { tm: junction.tm } : {}),
        ...(junction.overhang ? { overhang: { ...junction.overhang } } : {}),
        ...(junction.gcPercent !== undefined ? { gcPercent: junction.gcPercent } : {}),
        ...(junction.warnings ? { warnings: [...junction.warnings] } : {}),
      })),
      order: [...assembly.order],
      warnings: [...warnings],
    },
    report: {
      operationName: `${operation}-assembly`,
      status: warnings.length > 0 ? "warning" : "succeeded",
      summary: `${operationLabel} assembly of ${fragments.length} captured fragment${fragments.length === 1 ? "" : "s"} into ${product.length.toLocaleString()} bp.`,
      source: `Native ${operationLabel} simulation`,
      by: "user",
      ...(computedAt ? { createdAt: computedAt } : {}),
      inputs: bindings.map((binding) => ({
        label: `${binding.role} source`,
        value: binding.snapshot && !binding.detached
          ? `${binding.snapshot.path} @ ${binding.snapshot.revision}`
          : `detached (${binding.detachedReason ?? "upstream-source-revision-unavailable"})`,
      })),
      outputs: [
        { label: "Fragments", value: fragments.length },
        { label: "Length", value: product.length, unit: "bp" },
        { label: "Junctions", value: assembly.junctions.length },
        { label: "Feature carryover", value: product.features.length },
      ],
      warnings: [...warnings],
      subject: {
        name: product.name,
        type: "plasmid",
      },
      ...(operation === "gibson" ? { sections: [{ title: "Junctions", body: gibsonJunctionTable(fragments, assembly) }] } : {}),
      review: {
        outputLength: product.length,
        provenance: `native-${operation}`,
        nextActions: ["Review captured fragment evidence and junction warnings before downstream use."],
      },
    },
  });
}

/** Recover the immutable preview product for save attempts; never reassemble. */
function capturedGibsonProduct(run: NativeCloningRun): Plasmid {
  const rawResult = run.result;
  const rawProduct = rawResult.product;
  if (!rawProduct || typeof rawProduct !== "object" || Array.isArray(rawProduct)) {
    throw new Error("The Gibson native run has no captured product evidence.");
  }
  const product = rawProduct as Record<string, unknown>;
  const name = typeof product.name === "string" ? product.name : "";
  const length = product.length;
  const topology = product.topology;
  const features = product.features;
  if (
    !name
    || typeof length !== "number"
    || !Number.isSafeInteger(length)
    || (topology !== "circular" && topology !== "linear")
    || !Array.isArray(features)
  ) {
    throw new Error("The Gibson native run has invalid captured product evidence.");
  }
  return {
    id: run.outputPlasmidId,
    name,
    length,
    topology,
    features: features.map((feature) => {
      if (!feature || typeof feature !== "object" || Array.isArray(feature)) {
        throw new Error("The Gibson native run has an invalid captured feature.");
      }
      return { ...(feature as Feature) };
    }),
    ...(typeof product.sequence === "string" ? { sequence: product.sequence } : {}),
  };
}

const GIBSON_WHOLE_PLASMID_CAVEAT = "Whole plasmids open at base 1. Set a range or digest for another insertion site.";

const GIBSON_ASSEMBLY_ASSUMPTIONS =
  "Fragments join in order and the last joins back to the first. Reverse complement applies only when selected. "
  + "Use inclusive, 1-based top-strand ranges. Blank start or end uses the first or last base. "
  + "Circular ranges can wrap. Feature… fills the range and selects Reverse complement for the minus strand.";

export interface GibsonConstructSavePlan {
  readonly validationSnapshots: readonly VaultPlasmidSourceSnapshot[];
  readonly privacyValidationSnapshots: readonly VaultPlasmidSourceSnapshot[];
  readonly parentPaths: readonly string[];
  readonly parentIds: readonly string[];
  build(naming: GeneratedOutputName): { product: Plasmid; body: string };
}

/** Add coordinator-owned run markers without changing existing Gibson note metadata. */
function mergeNativeFrontmatter(
  source: string,
  additions: Readonly<Record<string, unknown>>,
): string {
  const opening = source.match(/^---\r?\n/);
  if (!opening) throw new Error("A Gibson output note requires YAML frontmatter.");
  const lines = Object.entries(additions).map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
  return `${source.slice(0, opening[0].length)}${lines.join("\n")}\n${source.slice(opening[0].length)}`;
}

/**
 * Prepare immutable Gibson save provenance once from the preview's stable
 * fragment roles. `build` produces a fresh output product for each collision
 * attempt, leaving both the assembly result and source snapshots untouched.
 */
export function prepareGibsonConstructSavePlan(
  product: Plasmid,
  assemblyMode: string,
  fragmentCount: number,
  bindings: readonly GibsonFragmentSourceBinding[],
  timestamp: string,
  recoveredPrimerPairs: readonly GibsonRecoveredPrimerPair[] = [],
  primerLibraryPath = "Primers.md",
  savedPrimers: readonly Pick<LibraryPrimer, "name" | "sequence">[] = [],
  assemblySummary?: {
    parts?: readonly Record<string, unknown>[];
    junctions?: readonly Record<string, unknown>[];
  },
): GibsonConstructSavePlan {
  const sourceBindings = bindings.map((binding) => ({
    ...binding,
    selectedRegion: { ...binding.selectedRegion },
    ...(binding.identityConflict ? {
      identityConflict: {
        ...binding.identityConflict,
        paths: [...binding.identityConflict.paths],
      },
    } : {}),
  }));
  const snapshotBindings = sourceBindings.filter(
    (binding): binding is GibsonFragmentSourceBinding & { snapshot: VaultPlasmidSourceSnapshot } =>
      binding.snapshot != null,
  );
  // A preloaded derived fragment can legitimately carry an older reviewed
  // source snapshot while a second row points at the same note's current
  // revision. Checking only by path would let the current row mask the stale
  // derived parent, so validation retains every distinct path/revision pair.
  const validationSnapshots = [
    ...new Map(snapshotBindings.map((binding) => [
      `${binding.snapshot.path}\u0000${binding.snapshot.revision}`,
      binding.snapshot,
    ])).values(),
  ];
  const privacyValidationSnapshots = [
    ...new Map(sourceBindings.flatMap((binding) => binding.privacySnapshot ? [binding.privacySnapshot] : []).map((snapshot) => [
      `${snapshot.path}\u0000${snapshot.revision}`,
      snapshot,
    ])).values(),
  ];
  const detachedInputs = sourceBindings
    .filter((binding) => binding.detached)
    .map(({ role, fragmentId, selectedRegion, orientation, detachedReason }) => ({
      role,
      fragmentId,
      ...gibsonRegionFrontmatterFields(selectedRegion),
      orientation,
      reason: detachedReason ?? "upstream-source-revision-unavailable",
    }));
  const inputFragments = sourceBindings.map((binding) => ({
    role: binding.role,
    fragmentId: binding.fragmentId,
    ...gibsonRegionFrontmatterFields(binding.selectedRegion),
    orientation: binding.orientation,
    ...(binding.reverseComplement ? { reverseComplement: true } : {}),
    ...(binding.snapshot ? {
      path: binding.snapshot.path,
      ...(binding.snapshot.id ? { id: binding.snapshot.id } : {}),
      revision: binding.snapshot.revision,
      sourceLength: binding.snapshot.plasmid.length,
    } : {}),
    ...gibsonIdentityConflictFrontmatterFields(binding.identityConflict),
    ...(binding.detached ? { detached: true, reason: binding.detachedReason } : {}),
  }));
  const pcrProductLineage = recoveredPrimerPairs.map((pair) => {
    const binding = sourceBindings[pair.fragmentIndex];
    if (!binding || binding.fragmentId !== pair.fragmentId) {
      throw new Error(`Could not match PCR product ${pair.productName} to its captured template.`);
    }
    return {
      fragmentId: pair.fragmentId,
      fragmentIndex: pair.fragmentIndex,
      productName: pair.productName,
      productLength: pair.productLength,
      template: nativeGibsonSourceBinding(binding),
      primers: {
        forward: pair.forwardPrimer,
        reverse: pair.reversePrimer,
      },
    };
  });
  const productBase: Plasmid = {
    ...product,
    features: product.features.map((feature) => ({ ...feature })),
  };

  return {
    validationSnapshots,
    privacyValidationSnapshots,
    get parentPaths() { return [...new Set(snapshotBindings.map(({ snapshot }) => snapshot.path))]; },
    get parentIds() { return [...new Set(snapshotBindings.map(({ snapshot }) => snapshot.id ?? snapshot.path))]; },
    build(naming) {
      const parentPaths = [...new Set(snapshotBindings.map(({ snapshot }) => snapshot.path))];
      const parentIds = [...new Set(snapshotBindings.map(({ snapshot }) => snapshot.id ?? snapshot.path))];
      const primerRecords = buildGibsonPrimerLibraryBatch(recoveredPrimerPairs, sourceBindings, timestamp, recoveredPrimerPairs[0]?.overlapLength, savedPrimers);
      const savedProduct: Plasmid = {
        ...productBase,
        name: outputIdentityName(naming),
        features: productBase.features.map((feature) => ({ ...feature })),
      };
      let body = buildCloningProductNote(savedProduct, {
        mode: "created",
        source: `${assemblyMode}-assembly`,
        timestamp,
        ...(parentPaths[0] ? { sourceNoteName: parentPaths[0] } : {}),
        ...(parentPaths.length > 0 ? { parentNoteNames: parentPaths } : {}),
        sourcePrivate: snapshotBindings.some(({ snapshot }) => snapshot.isPrivate)
          || sourceBindings.some((binding) => binding.privacySnapshot?.isPrivate === true || binding.privacyTainted === true || (binding.detached && (
            binding.detachedReason !== "custom-sequence-has-no-vault-parent"
            || binding.isPcrProduct
            || binding.isDigestFragment
          ))),
        extraFrontmatter: {
          "molbio-parent-ids": parentIds,
          "molbio-source-revisions": snapshotBindings.map(({ role, fragmentId, snapshot }) => ({
            role,
            fragmentId,
            path: snapshot.path,
            ...(snapshot.id ? { id: snapshot.id } : {}),
            revision: snapshot.revision,
          })),
          "molbio-input-fragments": inputFragments.map((fragment) => {
            const snapshot = sourceBindings.find((binding) => binding.fragmentId === fragment.fragmentId)?.snapshot;
            return snapshot ? { ...fragment, path: snapshot.path, id: snapshot.id, revision: snapshot.revision } : fragment;
          }),
          ...(pcrProductLineage.length > 0 ? { "molbio-pcr-products": pcrProductLineage.map((pair) => ({
            ...pair, template: nativeGibsonSourceBinding(sourceBindings[pair.fragmentIndex]),
          })) } : {}),
          ...(primerRecords.length > 0 && primerLibraryPath ? { "molbio-primers-used": [primerLibraryPath] } : {}),
          ...(detachedInputs.length > 0 ? { "molbio-detached-inputs": detachedInputs } : {}),
          ...(assemblySummary?.parts?.length ? { "assembly-parts": assemblySummary.parts.map((part) => ({ ...part })) } : {}),
          ...(assemblySummary?.junctions?.length ? { "assembly-junctions": assemblySummary.junctions.map((j) => ({ ...j })) } : {}),
        },
        aboutNotes: [
          `Gibson assembly of ${fragmentCount} fragment${fragmentCount === 1 ? "" : "s"}.`,
        ],
      });
      if (parentPaths.length > 1) {
        body += `\n## Parent notes\n\nAssembled from ${parentPaths.length} parent notes:\n\n${parentPaths.map((path) => `- [[${path}]]`).join("\n")}\n`;
      }
      if (primerRecords.length > 0) {
        const primerLines = ["## Primers", "", ...(primerLibraryPath ? [`Saved in [[${primerLibraryPath.replace(/\.md$/, "")}]].`, ""] : [])];
        for (let pairIndex = 0; pairIndex < recoveredPrimerPairs.length; pairIndex++) {
          const pair = recoveredPrimerPairs[pairIndex];
          const forward = primerRecords[pairIndex * 2];
          const reverse = primerRecords[pairIndex * 2 + 1];
          if (!forward || !reverse) continue;
          primerLines.push(
            `### ${pair.templateName}`,
            "",
            `- Forward — ${forward.name}: \`${forward.sequence}\``,
            `- Reverse — ${reverse.name}: \`${reverse.sequence}\``,
            "",
          );
        }
        body += `\n${primerLines.join("\n").trimEnd()}\n`;
      }
      return { product: savedProduct, body };
    },
  };
}

// ────────────────────────────────────────────────────────────────────────────
// GibsonAssemblyModal
// ────────────────────────────────────────────────────────────────────────────

export class GibsonAssemblyModal extends MolBioModal {
  private availablePlasmids: VaultPlasmid[] = [];
  /** A construct name the scientist typed; it survives preview re-renders. */
  private saveDesignedPrimers = true;
  private typedConstructName: string | null = null;
  private canPrefillActivePlasmid = false;
  private readonly preloadedFragments?: PreloadedGibsonFragment[];
  private createBtn: HTMLButtonElement | null = null;
  private previewBtn: HTMLButtonElement | null = null;
  private modEnterRegistered = false;
  private stepEls: HTMLButtonElement[] = [];
  private stepStripCtrl: WizardStepStripController | null = null;
  private stepFooterRows: Array<HTMLElement | null> = [null, null];
  private stepPanels: HTMLElement[] = [];
  private activeStep = 0;
  // Set once the wizard has rendered, so a rebuild is not taken for the
  // user's first step change.
  private wizardReady = false;
  private isOpen = false;
  private stepCleanupCallbacks: Array<() => void> = [];
  /** Guards the deferred source scan across close/reopen of one controller. */
  private vaultScanGeneration = 0;
  private previewGeneration = 0;
  private vaultStatusEl: HTMLElement | null = null;
  private vaultSourceScanState: GibsonSourceScanState = "loading";
  private refreshStep1SourceStates: (() => void) | null = null;
  private recoverAfterOrientationFix = false;
  /** Each fragment's source <select> is the hidden value store behind a fuzzy picker. */
  private fragmentSourcePickers = new WeakMap<HTMLSelectElement, FuzzySourcePicker>();
  private hydratedSourceSelect: HTMLSelectElement | null = null;
  private sourceCatalogVersion = 0;
  private hydratedCatalogVersion = -1;
  private cachedRepeatedNames: Set<string> | null = null;
  private cachedPlasmidByPath: Map<string, VaultPlasmid> | null = null;
  /** Exact role/fragment source records that produced the currently visible preview. */
  private previewSourceBindings: GibsonFragmentSourceBinding[] = [];
  private previewMissingClipboardSource = false;
  /** PCR pairs used to create the current preview, saved only after confirmation. */
  private previewPcrProducts: GibsonRecoveredPrimerPair[] | null = null;
  private lastPreviewSummary: {
    parts: Record<string, unknown>[];
    junctions: Record<string, unknown>[];
  } | null = null;
  private step2GraphicalCleanup: (() => void) | null = null;
  private refreshStep1Graphical: (() => void) | null = null;
  /**
   * Where each designed PCR product's own bases (the fragment before PCR) start in
   * the product, after the bases of its neighbour that its forward primer adds.
   */
  private designSettings?: { targetTm: number; targetOverlap: number };
  private autoDesign = false;
  private amplifyFragments?: boolean[];
  private previewOwnBases: ({ at: number; length: number } | undefined)[] | null = null;
  /** Durable run/save plans for this preview, keyed by its stable run ID. */
  private nativeSavePlans = new Map<string, ReturnType<typeof prepareNativeCloningSavePlan>>();

  // ── TransientFormDraft state ────────────────────────────────────────────
  // Single global slot per vault — fragments can come from any plasmid or
  // custom paste, so per-plasmid keying doesn't fit. Snapshot is taken on
  // every input change and cleared on a successful Create construct.
  private readonly draftStorage: FormDraftStorage<GibsonFormState>;
  private readonly draftWriter: DebouncedDraftWriter<GibsonFormState>;
  // Current snapshot — mutated by listeners in buildStep1 and read by the
  // debounced writer. Initialized to a fresh-form baseline; restoreFromDraft
  // overwrites in place if the user clicks Restore.
  private draftSnapshot: GibsonFormState = {
    version: 1,
    step: 0,
    mode: "gibson",
    minOverlap: 15,
    maxOverlap: 50,
    overhangLength: 4,
    fragments: [],
  };
  private restoreBannerEl: HTMLElement | null = null;
  /** Only the source supplied by the opening context is an untouched first row. */
  private openingFragmentSource = "";
  /** True only when this dialog’s latest write to the draft slot succeeded. */
  private draftWritten = false;
  /** The fragments the banner offers, so the banner goes once the form holds the same ones. */
  private restoreBannerFragments = "";
  // Set by the restore-banner Restore button before re-running buildWizard.
  // buildStep1 consumes this in preference to `preloadedFragments` so the
  // user's persisted typing wins over any handoff-seeded fragments.
  private pendingRestore: GibsonFormState | null = null;

  // ── Active-plasmid context plumbing ───────────────────────
  // Captured synchronously at construction via resolveActivePlasmidFile(app).
  // The path drives Fragment 1's default source dropdown (so the user opening
  // the modal from a plasmid note doesn't have to re-pick that note in step 1);
  // the canonical plasmid name comes back via the async loadVaultPlasmids
  // resolve in onOpen() and is what we splice into the modal title.
  // Title and default selection only.
  private readonly openingSelection: { start: number; end: number; strand: 1 | -1 } | null;
  private readonly activePlasmidPath: string | null;
  private activePlasmid: VaultPlasmid | null = null;

  constructor(app: App, options?: GibsonAssemblyModalOptions) {
    super(app, { title: "Gibson assembly", size: "lg" });
    this.preloadedFragments = options?.preloadedFragments;
    this.pendingRestore = options?.resumeDraft
      ? {
          ...options.resumeDraft,
          fragments: options.resumeDraft.fragments.map((fragment) => ({ ...fragment })),
        }
      : null;
    // TransientFormDraft — bind the per-vault slot up-front so writes
    // from buildStep1 listeners hit it without needing to thread the
    // storage through every closure.
    this.draftStorage = createFormDraft<GibsonFormState>(this.app, {
      key: GIBSON_DRAFT_KEY,
      expectedVersion: 1,
      protectSession: true,
    });
    this.draftWriter = debouncedSave({
      ...this.draftStorage,
      save: (state, expected) => {
        const written = this.draftStorage.save(state, expected);
        this.draftWritten = written;
        return written;
      },
    }, 400);

    // Capture the active plasmid file path now (sync) so we
    // can seed Fragment 1's source dropdown in buildStep1 even though
    // `availablePlasmids` hasn't loaded yet. The buildStep1 source-
    // dropdown code already paints a
    // "Loading vault source: …" placeholder option for vault paths it can't
    // resolve, then refreshVaultFragmentOptions() upgrades it to the canonical
    // label once the vault scan returns.
    // Resolve via the shared helper so the focused plasmid prefills
    // even when this modal is opened from the fileless Molecular Workbench leaf
    // (where getActiveFile() is null).
    const activeFile = resolveActivePlasmidFile(app);
    this.activePlasmidPath = activeFile ? activeFile.path : null;
    const selection = resolveActiveWorkbenchSelectionContext(app);
    this.openingSelection = selection && selection.filePath === this.activePlasmidPath && selection.range.kind !== "cursor"
      ? { start: selection.range.startBp, end: selection.range.endBp, strand: selection.range.strand === "-" ? -1 : 1 } : null;
  }

  /**
   * Splice the active plasmid name into the modal title
   * once the vault scan has resolved its canonical name. Falls back to
   * the default Gibson title when there's no active plasmid
   * context (e.g. when the user opens the modal from the command palette
   * without a plasmid focused).
   */
  private updateTitleForActivePlasmid(plasmidName: string): void {
    const displayName = compactDisplayName(plasmidName, "plasmid", 34);
    setModalTitleHeading(this.titleEl, `Gibson assembly — ${displayName}`);
    this.titleEl.setAttribute("data-full-text", `Gibson assembly — ${plasmidName}`);
  }

  /** Push the current draft snapshot through the debounced writer. */
  private scheduleDraftSave(): void {
    this.previewGeneration++;
    // A starting point is not a draft. Drop what this dialog saved before it, and leave a draft from an earlier session alone.
    if (isFreshGibsonForm(this.draftSnapshot, this.openingFragmentSource)) {
      if (this.draftWritten) this.clearDraftState();
      else this.draftWriter.cancel();
      return;
    }
    this.draftWriter(this.draftSnapshot);
  }

  private clearDraftState(expected?: FormDraftLoadResult<GibsonFormState>): void {
    cancelAndClearDraft(this.draftStorage, this.draftWriter, expected);
    this.draftWritten = false;
  }

  private cloneDraftForResume(): GibsonFormState {
    return {
      ...this.draftSnapshot,
      step: 0,
      fragments: this.draftSnapshot.fragments.map((fragment) => ({
        ...fragment,
        ...(fragment.editedDerivedSource ? {
          editedDerivedSource: {
            ...fragment.editedDerivedSource,
            ...(fragment.editedDerivedSource.sourceSnapshot
              ? { sourceSnapshot: { ...fragment.editedDerivedSource.sourceSnapshot } }
              : {}),
          },
        } : {}),
      })),
    };
  }

  /** Add bases to one selected vault source, then resume this exact setup. */
  private openSequenceRecoveryForSource(path: string): void {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      notify.warn("That source note is no longer available. Choose another fragment source.");
      this.refreshStep1SourceStates?.();
      return;
    }

    const resumeDraft = this.cloneDraftForResume();
    // Persist immediately rather than waiting for the debouncer. Cancelling
    // sequence recovery still leaves the in-progress assembly recoverable.
    this.draftWritten = this.draftStorage.save(resumeDraft);
    let resumed = false;
    const resumeOnce = (): void => {
      if (resumed) return;
      resumed = true;
      new GibsonAssemblyModal(this.app, { resumeDraft }).open();
    };
    const recoveryModal = new SequenceRecoveryModal({
      app: this.app,
      file,
      onApplied: resumeOnce,
      onDismissed: resumeOnce,
    });
    this.closeNow();
    recoveryModal.open();
  }

  onOpen(): void {
    super.onOpen();
    this.isOpen = true;
    this.previewPcrProducts = null;
    this.lastPreviewSummary = null;
    const vaultScanGeneration = ++this.vaultScanGeneration;
    this.vaultSourceScanState = "loading";
    const { contentEl } = this;
    this.wizardReady = false;
    releaseStepHeight(this);
    contentEl.empty();
    contentEl.addClass("molbio-gibson-modal");

    this.vaultStatusEl = contentEl.createDiv({
      cls: "molbio-inline-status molbio-gibson-vault-status",
      text: "Loading sources…",
      attr: { "aria-live": "polite" },
    });
    this.buildWizard(contentEl);
    // Pin the top edge so Preview, overlap primers, and added fragments
    // change the dialog's height downward instead of re-centring it.
    anchorModalTop(this, { reset: true });
    this.wizardReady = true;
    // The centered modal can cover the control beneath a stationary pointer.
    // Clear a tooltip that Obsidian may have recreated while the new DOM mounted.
    clearObsidianTooltips();
    this.focusInitialControl(
      contentEl.querySelector<HTMLElement>(
        "button[data-molbio-fragment-source='picker']",
      ),
    );

    window.setTimeout(() => {
      void loadVaultPlasmids(this.app)
        .then((plasmids) => {
          if (!this.isOpen || vaultScanGeneration !== this.vaultScanGeneration) return;
          // Dedupe by path before storing so every
          // consumer of `availablePlasmids` (the two source-dropdown render
          // sites in refreshVaultFragmentOptions + renderFragmentEntry and
          // the later path-find lookup) sees a deduplicated list
          // automatically. Path is the primary key for VaultPlasmid (see
          // vault-utils.ts), so this prevents a duplicate dropdown option when
          // a vault scan returns the same note twice in one cycle.
          this.availablePlasmids = dedupePlasmidsByPath(plasmids);
          this.vaultSourceScanState = "ready";

          // Match the captured active-plasmid path against the
          // resolved vault scan. Only after we have the canonical VaultPlasmid
          // (with its parsed name) do we splice the modal title — earlier we'd
          // have to fall back to the file basename, which can drift from the
          // plasmid's actual `name` (e.g. "pET28a-MyGene" file but plasmid
          // name "MyGene insert into pET28a").
          if (this.activePlasmidPath && !this.activePlasmid) {
            const match = plasmids.find((p) => p.path === this.activePlasmidPath);
            if (match) {
              this.activePlasmid = match;
              this.openingFragmentSource = `vault:${match.path}`;
              this.updateTitleForActivePlasmid(match.name);
            }
          }

          this.refreshVaultFragmentOptions();
          if (this.activePlasmid && this.canPrefillActivePlasmid) {
            const first = this.contentEl.querySelector<HTMLSelectElement>("select[data-molbio-fragment-source='true']");
            if (first && first.value === "" && this.draftSnapshot?.fragments[0]?.source === "") {
              first.value = `vault:${this.activePlasmid.path}`;
              this.openingFragmentSource = first.value;
              this.canPrefillActivePlasmid = false;
              first.dispatchEvent(new Event("change", { bubbles: true }));
              this.fragmentSourcePickers.get(first)?.refresh();
            }
          }
          if (this.vaultStatusEl) {
            this.vaultStatusEl.setText(this.availablePlasmids.length === 0 ? "No vault sources" : "");
          }
          if (this.activeStep === 0 && !this.preloadedFragments?.length) this.maybeOfferDraftRestore(contentEl);
        })
        .catch((err) => {
          if (!this.isOpen || vaultScanGeneration !== this.vaultScanGeneration) return;
          this.vaultSourceScanState = "failed";
          this.vaultStatusEl?.setText(`Source scan failed: ${formatError(err)}`);
          this.refreshStep1SourceStates?.();
          if (!this.preloadedFragments?.length) this.maybeOfferDraftRestore(contentEl);
        });
    }, 0);
  }

  private runStepCleanup(): void {
    for (const cleanup of this.stepCleanupCallbacks ?? []) cleanup();
    if (this.stepCleanupCallbacks) this.stepCleanupCallbacks.length = 0;
  }

  onClose(): void {
    this.previewGeneration++;
    this.runStepCleanup();
    this.draftWriter.flush();
    super.onClose();
    this.isOpen = false;
    this.wizardReady = false;
    releaseStepHeight(this);
    this.vaultScanGeneration += 1;
    this.previewBtn = null;
    this.createBtn = null;
    this.nativeSavePlans.clear();
    this.previewPcrProducts = null;
    this.lastPreviewSummary = null;
    this.step2GraphicalCleanup?.();
    this.step2GraphicalCleanup = null;
    this.refreshStep1SourceStates = null;
    this.hydratedSourceSelect = null;
    this.cachedRepeatedNames = null;
    this.cachedPlasmidByPath = null;
    this.contentEl.empty();
  }

  private getRepeatedSourceNames(): Set<string> {
    if (!this.cachedRepeatedNames) {
      this.cachedRepeatedNames = repeatedSourceNames(this.availablePlasmids);
    }
    return this.cachedRepeatedNames;
  }

  private getPlasmidByPath(): Map<string, VaultPlasmid> {
    if (!this.cachedPlasmidByPath) {
      const map = new Map<string, VaultPlasmid>();
      for (const vp of this.availablePlasmids) {
        if (!map.has(vp.path)) map.set(vp.path, vp);
      }
      this.cachedPlasmidByPath = map;
    }
    return this.cachedPlasmidByPath;
  }

  private createVaultSourceOptionEl(doc: Document, vp: VaultPlasmid, repeatedName: boolean): HTMLOptionElement {
    const option = doc.createElement("option");
    option.value = `vault:${vp.path}`;
    option.textContent = gibsonVaultSourceOptionLabel(vp, repeatedName);
    option.dataset.fullText = vp.name;
    option.dataset.sourcePath = vp.path;
    option.dataset.sequenceReady = isGibsonVaultSourceReady(vp) ? "true" : "false";
    if (!isGibsonVaultSourceReady(vp)) {
      option.setAttribute("aria-label", `${vp.name}, sequence required before assembly`);
    }
    return option;
  }

  private populateSourceSelectOptions(
    select: HTMLSelectElement,
    selectedValue: string,
    includeAllVaultOptions: boolean,
    missingFallbackLabel?: string,
  ): void {
    const doc = select.ownerDocument;
    const repeatedNames = this.getRepeatedSourceNames();
    const plasmidByPath = this.getPlasmidByPath();
    for (const option of Array.from(select.options)) {
      if (option.value.startsWith("vault:")) option.remove();
    }
    const fragment = doc.createDocumentFragment();
    if (includeAllVaultOptions) {
      for (const vp of this.availablePlasmids) {
        fragment.appendChild(this.createVaultSourceOptionEl(doc, vp, repeatedNames.has(vp.name)));
      }
    } else if (selectedValue.startsWith("vault:")) {
      const vp = plasmidByPath.get(selectedValue.slice("vault:".length));
      if (vp) {
        fragment.appendChild(this.createVaultSourceOptionEl(doc, vp, repeatedNames.has(vp.name)));
      }
    }
    if (selectedValue.startsWith("vault:") && !plasmidByPath.has(selectedValue.slice("vault:".length))) {
      const placeholder = doc.createElement("option");
      placeholder.value = selectedValue;
      placeholder.textContent = missingFallbackLabel ?? (this.vaultSourceScanState === "loading" ? "Loading source" : "Missing source");
      const prefix = this.vaultSourceScanState === "loading" ? "Loading vault source: " : "Missing vault source: ";
      placeholder.dataset.fullText = `${prefix}${selectedValue.slice("vault:".length)}`;
      placeholder.dataset.sourcePath = selectedValue.slice("vault:".length);
      fragment.appendChild(placeholder);
    }
    select.appendChild(fragment);
    select.value = selectedValue;
  }

  private ensureVaultOptionForValue(select: HTMLSelectElement, value: string): void {
    if (!value.startsWith("vault:")) return;
    for (let i = 0; i < select.options.length; i += 1) {
      if (select.options[i]?.value === value) return;
    }
    const vp = this.getPlasmidByPath().get(value.slice("vault:".length));
    if (!vp) return;
    select.appendChild(this.createVaultSourceOptionEl(select.ownerDocument, vp, this.getRepeatedSourceNames().has(vp.name)));
  }

  private attachLazyVaultSourceSelectValue(select: HTMLSelectElement): void {
    const proto = Object.getPrototypeOf(select);
    const protoDesc = (typeof HTMLSelectElement !== "undefined"
      ? Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")
      : undefined) ?? Object.getOwnPropertyDescriptor(proto, "value");
    if (!protoDesc?.get || !protoDesc?.set) return;
    Object.defineProperty(select, "value", {
      configurable: true,
      enumerable: true,
      get: () => protoDesc.get!.call(select),
      set: (next: string) => {
        if (typeof next === "string" && next.startsWith("vault:")) {
          this.ensureVaultOptionForValue(select, next);
        }
        protoDesc.set!.call(select, next);
      },
    });
  }

  private collapseHydratedSourceSelect(select: HTMLSelectElement): void {
    const current = select.value;
    const currentLabel = select.selectedOptions[0]?.textContent ?? undefined;
    this.populateSourceSelectOptions(select, current, false, currentLabel);
    if (this.hydratedSourceSelect === select) this.hydratedSourceSelect = null;
  }

  private hydrateSourceSelect(select: HTMLSelectElement): void {
    if (this.hydratedSourceSelect === select && this.hydratedCatalogVersion === this.sourceCatalogVersion) {
      return;
    }
    if (this.hydratedSourceSelect && this.hydratedSourceSelect !== select && this.hydratedSourceSelect.isConnected) {
      this.collapseHydratedSourceSelect(this.hydratedSourceSelect);
    }
    const current = select.value;
    const currentLabel = select.selectedOptions[0]?.textContent ?? undefined;
    this.populateSourceSelectOptions(select, current, true, currentLabel);
    this.hydratedSourceSelect = select;
    this.hydratedCatalogVersion = this.sourceCatalogVersion;
  }

  private refreshVaultFragmentOptions(): void {
    this.sourceCatalogVersion += 1;
    this.cachedRepeatedNames = null;
    this.cachedPlasmidByPath = null;
    const selects = this.contentEl.querySelectorAll<HTMLSelectElement>("select[data-molbio-fragment-source='true']");
    selects.forEach((select) => {
      const previous = select.value;
      const previousLabel = select.selectedOptions[0]?.textContent ?? "";
      const isHydrated = this.hydratedSourceSelect === select && select.isConnected;
      this.populateSourceSelectOptions(
        select,
        previous,
        isHydrated,
        previousLabel || "Missing source",
      );
      if (isHydrated) this.hydratedCatalogVersion = this.sourceCatalogVersion;
      this.fragmentSourcePickers.get(select)?.refresh();
    });
    this.refreshStep1SourceStates?.();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Wizard entry point
  // ──────────────────────────────────────────────────────────────────────────

  /** Reset scroll position only on intentional wizard step changes. */
  private resetWizardScroll(): void {
    const frame = this.modalEl as HTMLElement | undefined;
    const scrollOwners = new Set<HTMLElement>();
    if (this.contentEl) scrollOwners.add(this.contentEl);
    if (frame) {
      scrollOwners.add(frame);
      const modalContent = frame.querySelector<HTMLElement>(":scope > .modal-content");
      if (modalContent) scrollOwners.add(modalContent);
    }
    const reset = (): void => {
      for (const owner of scrollOwners) owner.scrollTop = 0;
    };
    reset();
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(reset);
    }
  }

  private updateStepIndicator(activeIndex: number): void {
    const stepChanged = activeIndex !== this.activeStep;
    if (stepChanged && activeIndex === 0) this.previewGeneration++;
    this.activeStep = activeIndex;
    this.stepStripCtrl?.update(activeIndex);
    const footer = this.stepFooterRows[activeIndex];
    if (footer) this.dockFooterToFrame(footer);
    if (stepChanged) this.resetWizardScroll();
    if (stepChanged && this.wizardReady) holdStepHeight(this, this.stepPanels, this.stepFooterRows);
  }

  private buildWizard(parent: HTMLElement): void {
    this.stepFooterRows = [null, null];
    this.activeStep = 0;
    this.previewBtn = null;
    this.createBtn = null;
    this.refreshStep1SourceStates = null;
    // Step indicator bar.
    const stepsBar = parent.createDiv({ cls: "molbio-wizard-steps" });
    const stepLabels = ["1. Fragments", "2. Preview and create"];
    this.stepEls = stepLabels.map((label, i) =>
      stepsBar.createEl("button", {
        cls: "molbio-wizard-step",
        text: label,
        attr: { type: "button" },
      }),
    );

    // ── TransientFormDraft: offer restore if a draft exists ───────────────
    // Only show the banner when there is no explicit preloaded handoff —
    // a caller dispatching the modal with fresh PCR fragments shouldn't
    // be greeted by a generic recovery prompt about a previous session.
    const offerDraftRestore = (!this.preloadedFragments || this.preloadedFragments.length === 0) && !this.pendingRestore;

    const step1El = parent.createDiv({ cls: "molbio-gibson-step" });
    const step2El = parent.createDiv({ cls: "molbio-gibson-step is-hidden" });
    this.stepPanels = [step1El, step2El];

    // Wire up accessible step strip. onNavigate is blocked for future steps.
    this.stepStripCtrl = setupWizardStepStrip(stepsBar, this.stepEls, {
      ariaLabel: "Gibson assembly wizard steps",
      initialActiveIndex: 0,
      onNavigate: (targetIdx) => {
        const stepChanged = this.stepEls[targetIdx]?.getAttribute("aria-selected") !== "true";
        step1El.toggleClass("is-hidden", targetIdx !== 0);
        step2El.toggleClass("is-hidden", targetIdx !== 1);
        this.updateStepIndicator(targetIdx);
        if (targetIdx === 0) this.refreshStep1Graphical?.();
        if (stepChanged) {
          this.focusWorkflowTransition(
            targetIdx === 0 ? step1El : step2El,
            targetIdx === 0
              ? ["button[data-molbio-fragment-source='picker']", "input:not(:disabled)", "button:not(:disabled)", "h3, h4"]
              : [".molbio-ligation-step-title", "#molbio-gibson-construct-name", "button:not(:disabled)"],
          );
        }
      },
    });

    // Register once for the modal lifetime. Restore rebuilds this wizard in
    // place, so registering unconditionally here would make one shortcut fire
    // multiple clicks. The live button refs are replaced by each rebuild.
    if (!this.modEnterRegistered) {
      this.modEnterRegistered = true;
      this.scope.register(["Mod"], "Enter", () => {
        if (this.createBtn && this.createBtn.isConnected && this.createBtn.offsetParent !== null && !this.createBtn.disabled) {
          this.createBtn.click();
          return;
        }
        if (this.previewBtn && this.previewBtn.isConnected && this.previewBtn.offsetParent !== null && !this.previewBtn.disabled) {
          this.previewBtn.click();
        }
      });
    }

    this.buildStep1(step1El, (fragments, options) => {
      this.createBtn = null;
      this.previewPcrProducts = null;
      this.lastPreviewSummary = null;
      this.step2GraphicalCleanup?.();
      this.step2GraphicalCleanup = null;
      // Retire the prior preview footer before activating this step. Otherwise
      // docking restores it into the newly rebuilt body and resurrects Create.
      this.stepFooterRows[1]?.remove();
      this.stepFooterRows[1] = null;
      step1El.addClass("is-hidden");
      step2El.removeClass("is-hidden");
      this.updateStepIndicator(1);
      // Track wizard step in the draft. Persist immediately (not
      // through the debouncer) so step transitions show up reliably.
      this.draftSnapshot.step = 1;
      this.draftWritten = this.draftStorage.save(this.draftSnapshot);
      // Preview is now the live session; the earlier offer belongs on Step 1.
      this.dismissRestoreBanner();
      this.buildStep2(step2El, fragments, options, () => {
        this.createBtn = null;
        this.previewPcrProducts = null;
        this.lastPreviewSummary = null;
        this.step2GraphicalCleanup?.();
        this.step2GraphicalCleanup = null;
        step2El.addClass("is-hidden");
        step1El.removeClass("is-hidden");
        this.updateStepIndicator(0);
        this.refreshStep1Graphical?.();
        this.draftSnapshot.step = 0;
        this.draftWritten = this.draftStorage.save(this.draftSnapshot);
        this.focusWorkflowTransition(step1El, [
          "button[data-molbio-fragment-source='picker']",
          "input:not(:disabled)",
          "button:not(:disabled)",
          "h3, h4",
        ]);
      });
      this.focusWorkflowTransition(step2El, [
        ".molbio-ligation-step-title",
        "#molbio-gibson-construct-name",
        "button:not(:disabled)",
      ]);
    });
    // Compare against the actual form, after the opening note has been resolved.
    if (offerDraftRestore && this.vaultSourceScanState !== "loading") this.maybeOfferDraftRestore(parent);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // TransientFormDraft restore-banner
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Inspect the bound draft slot and render a restore banner if the
   * persisted state carries meaningful content. Called once from
   * buildWizard during first paint.
   */
  private maybeOfferDraftRestore(parent: HTMLElement): void {
    const meta = this.draftStorage.loadWithMeta();
    if (!meta) return;
    const draft = meta.state;
    if (meta.openingDefault) {
      this.dismissRestoreBanner();
      return;
    }
    if (isFreshGibsonForm(draft, this.openingFragmentSource)) {
      this.draftStorage.rememberOpeningDefault(meta);
      this.dismissRestoreBanner();
      return;
    }
    // An identical form needs no offer, but its recovery copy must survive:
    // the source scan may finish after the scientist's own typing autosaved.
    if (gibsonDraftKey(draft) === gibsonDraftKey(this.draftSnapshot)) {
      this.dismissRestoreBanner();
      return;
    }
    const hasContent = draft.fragments.some(
      (f) => f.source.length > 0 || f.customSeq.trim().length > 0 || f.customName.trim().length > 0,
    ) || draft.minOverlap !== 15 || draft.maxOverlap !== 50;
    if (!hasContent) return;
    this.renderRestoreBanner(parent, draft, meta.ageMs, meta);
  }

  /**
   * In-modal restore banner. Mirrors the Strategy Canvas + PCR banner
   * pattern: a small inline region rendered above the wizard form with
   * Restore + Clear buttons. Chosen over a Notice toast because the
   * affordance must persist long enough for the user to decide and Esc
   * must be non-destructive.
   */
  private renderRestoreBanner(
    parent: HTMLElement,
    suggestion: GibsonFormState,
    ageMs: number,
    meta: FormDraftLoadResult<GibsonFormState>,
  ): void {
    this.dismissRestoreBanner();

    const banner = parent.createDiv({
      cls: "molbio-strategy-restore-banner",
      attr: {
        role: "region",
        "aria-label": "Restore previous Gibson setup",
      },
    });
    this.restoreBannerEl = banner;
    parent.insertBefore(banner, this.stepPanels?.[0] ?? null);
    this.restoreBannerFragments = JSON.stringify(suggestion.fragments);

    const messageRow = banner.createDiv({
      cls: "molbio-strategy-restore-banner-message",
    });
    messageRow.createSpan({
      cls: "molbio-strategy-restore-banner-title",
      // Show draft age so a freshly-saved draft reads
      // differently from one about to expire. formatDraftAge ms→string.
      text: `Draft saved ${formatDraftAge(ageMs)}.`,
    });
    const nFrag = suggestion.fragments.filter(
      (f) => f.source.length > 0 || f.customSeq.trim().length > 0,
    ).length;
    const summary = [
      `${nFrag} fragment${nFrag === 1 ? "" : "s"}`,
    ].filter(Boolean).join(", ");
    messageRow.createSpan({
      cls: "molbio-strategy-restore-banner-summary",
      text: `${summary}. ${DRAFT_REPLACED_NOTE}`,
    });

    const actions = banner.createDiv({
      cls: "molbio-strategy-restore-banner-actions",
      attr: {
        role: "group",
        "aria-label": "Restore previous Gibson setup actions",
      },
    });

    const restoreBtn = actions.createEl("button", {
      text: "Restore",
      cls: "molbio-strategy-restore-banner-btn molbio-strategy-restore-banner-btn-primary",
      attr: { type: "button" },
    });
    restoreBtn.addEventListener("click", () => {
      // Stash the suggestion as the next step1 seed, cancel pending writes,
      // and re-paint. The cleanest restore path is a full rebuild —
      // mutating the live entries[] in place would require re-running
      // visibility toggles on each fragment row.
      this.pendingRestore = suggestion;
      this.draftWriter.cancel();
      this.dismissRestoreBanner();
      this.runStepCleanup();
      this.contentEl.empty();
      this.buildWizard(this.contentEl);
      // The rebuilt snapshot now contains the restored entries. Persist it
      // immediately; a failed write leaves the previous recovery copy intact.
      this.draftWritten = this.draftStorage.save(this.draftSnapshot, meta);
      const restoredStep = this.contentEl.querySelector<HTMLElement>(
        ".molbio-gibson-step:not(.is-hidden)",
      );
      this.focusWorkflowTransition(restoredStep, [
        "button[data-molbio-fragment-source='picker']",
        "input:not(:disabled)",
        "button:not(:disabled)",
        "h3, h4",
      ]);
    });

    const discardBtn = actions.createEl("button", {
      text: "Discard draft",
      cls: "molbio-strategy-restore-banner-btn",
      attr: { type: "button" },
    });
    discardBtn.addEventListener("click", () => {
      this.clearDraftState(meta);
      this.dismissRestoreBanner();
      // The Discard button held focus and is gone: the first field takes it, as after Restore.
      this.focusWorkflowTransition(this.contentEl.querySelector<HTMLElement>(".molbio-gibson-step:not(.is-hidden)"), [
        "button[data-molbio-fragment-source='picker']",
        "input:not(:disabled)",
        "button:not(:disabled)",
        "h3, h4",
      ]);
    });
  }

  /** Remove the restore banner if present. */
  private dismissRestoreBanner(): void {
    this.restoreBannerEl?.remove();
    this.restoreBannerEl = null;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Step 1 — Configure fragments
  // ──────────────────────────────────────────────────────────────────────────

  private buildStep1(
    parent: HTMLElement,
    onNext: (fragments: AssemblyFragment[], options: AssemblyOptions) => void,
  ): void {
    this.previewGeneration = (this.previewGeneration ?? 0) + 1;
    // ── Overlap parameters ───────────────────────────────────────────────────
    parent.createEl("h3", {
      text: "Step 1: Arrange fragments",
      cls: "molbio-ligation-step-title",
    });
    // What this step assumes, stated once. Nothing is chosen for the user
    // beyond what Feature… copies from the feature they pick.
    const formControlPrefix = `molbio-gibson-${++gibsonFormInstanceId}`;
    const rangeHintId = `${formControlPrefix}-range-hint`;
    parent.createEl("p", {
      cls: "molbio-batch-hint molbio-gibson-assumption-hint",
      text: GIBSON_ASSEMBLY_ASSUMPTIONS,
      attr: { id: rangeHintId },
    });

    const overlapDetails = parent.createEl("details", {
      cls: "molbio-gibson-overlap-settings",
    });
    const overlapSummaryEl = overlapDetails.createEl("summary", {
      cls: "molbio-gibson-overlap-summary",
      text: "Primer & assembly settings",
    });
    const gibsonParamRow = overlapDetails.createDiv({ cls: "molbio-ligation-row molbio-gibson-overlap-row" });
    gibsonParamRow.createSpan({ text: "Overlap", cls: "molbio-ligation-label molbio-gibson-overlap-heading" });
    const minOverlapId = `${formControlPrefix}-min-overlap`;
    gibsonParamRow.createEl("label", {
      text: "Min",
      cls: "molbio-ligation-label molbio-gibson-compact-label",
      attr: { for: minOverlapId },
    });
    const minOverlapInput = gibsonParamRow.createEl("input", {
      type: "number",
      cls: "molbio-ligation-name-input",
      attr: {
        id: minOverlapId,
        name: "gibson-min-overlap",
        inputmode: "numeric",
        autocomplete: "off",
        "aria-label": "Minimum Gibson overlap length",
      },
    });
    minOverlapInput.value = "15";
    minOverlapInput.min = "1";
    minOverlapInput.max = "200";

    const maxOverlapId = `${formControlPrefix}-max-overlap`;
    gibsonParamRow.createEl("label", {
      text: "Max",
      cls: "molbio-ligation-label molbio-gibson-compact-label",
      attr: { for: maxOverlapId },
    });
    const maxOverlapInput = gibsonParamRow.createEl("input", {
      type: "number",
      cls: "molbio-ligation-name-input",
      attr: {
        id: maxOverlapId,
        name: "gibson-max-overlap",
        inputmode: "numeric",
        autocomplete: "off",
        "aria-label": "Maximum Gibson overlap length",
      },
    });
    maxOverlapInput.value = "50";
    maxOverlapInput.min = "1";
    maxOverlapInput.max = "200";

    // Apply restore-banner numeric suggestions here.
    const restored = this.pendingRestore;
    this.canPrefillActivePlasmid = !restored && !this.preloadedFragments;
    if (restored) {
      minOverlapInput.value = String(restored.minOverlap);
      maxOverlapInput.value = String(restored.maxOverlap);
    }
    const settings = getMolBioPlugin<{ settings?: Record<string, unknown> }>((this.app as any).plugins?.plugins)?.settings;
    const configuredOverlap = Number(settings?.defaultGibsonOverlapBp ?? 25);
    const defaultOverlap = Number.isInteger(configuredOverlap) && configuredOverlap >= 2 && configuredOverlap <= 200 ? configuredOverlap : 25;
    const numericSetting = (label: string, suffix: string, value: number, min: number, max: number) => {
      const row = overlapDetails.createDiv({ cls: "molbio-ligation-row molbio-gibson-overlap-row molbio-gibson-overlap-param" });
      const id = `${formControlPrefix}-${suffix}`;
      row.createEl("label", { text: label, cls: "molbio-ligation-label", attr: { for: id } });
      return row.createEl("input", { cls: "molbio-ligation-name-input",
        attr: { id, type: "number", value: String(value), min: String(min), max: String(max) } });
    };
    const targetOverlap = numericSetting("Target overlap (bp)", "target-overlap", restored?.targetOverlap ?? defaultOverlap, 2, 200);
    const targetTm = numericSetting("Target annealing Tm (°C)", "target-tm", restored?.targetTm ?? 60, 1, 100);
    const syncOverlapSummary = () => {
      const ov = Number.isFinite(targetOverlap.valueAsNumber) ? targetOverlap.valueAsNumber : defaultOverlap;
      const tm = Number.isFinite(targetTm.valueAsNumber) ? targetTm.valueAsNumber : 60;
      overlapSummaryEl.setText(`Primer & assembly settings (${ov} bp overlap · ${tm} °C)`);
    };
    syncOverlapSummary();
    const autoLabel = overlapDetails.createEl("label");
    const auto = autoLabel.createEl("input", { attr: { type: "checkbox" } });
    auto.checked = restored?.autoPrimers ?? true;
    autoLabel.append(" Design overlap primers automatically when ends don't overlap");
    const updateSettings = () => {
      syncOverlapSummary();
      this.draftSnapshot.targetOverlap = targetOverlap.valueAsNumber === defaultOverlap ? undefined : targetOverlap.valueAsNumber;
      this.draftSnapshot.targetTm = targetTm.valueAsNumber === 60 ? undefined : targetTm.valueAsNumber;
      this.draftSnapshot.autoPrimers = auto.checked ? undefined : false;
      this.previewGeneration++;
      this.scheduleDraftSave();
      refreshPreviewBtnState();
    };
    targetOverlap.addEventListener("input", updateSettings);
    targetTm.addEventListener("input", updateSettings);
    auto.addEventListener("change", updateSettings);

    minOverlapInput.addEventListener("input", () => {
      this.draftSnapshot.minOverlap = parseInt(minOverlapInput.value, 10) || 0;
      this.previewGeneration++;
      this.scheduleDraftSave();
      refreshPreviewBtnState();
    });
    maxOverlapInput.addEventListener("input", () => {
      this.draftSnapshot.maxOverlap = parseInt(maxOverlapInput.value, 10) || 0;
      this.previewGeneration++;
      this.scheduleDraftSave();
      refreshPreviewBtnState();
    });

    // ── Fragment list & synced Graphical scheme ──────────────────────────────
    const orderHeader = parent.createDiv({ cls: "molbio-scheme-top" });
    orderHeader.createEl("h4", { text: "Assembly order", cls: "molbio-ligation-section-label" });
    const graphicalHost = parent.createDiv({ cls: "molbio-scheme-mount" });
    graphicalHost.hidden = true;
    const graphicalPrimersHost = graphicalHost.createDiv({ cls: "molbio-scheme-live-primers" });
    graphicalPrimersHost.hidden = true;
    let step1Visual: SchemeVisual | undefined;
    let step1Sequence: MountedSchemeSequence | undefined;
    let step1SequenceOpen = false;
    let step1GraphicalActive = false;
    let refreshGraphicalScheme = (): void => {};
    schemeSwitch(orderHeader, "List", (graphical) => {
      step1GraphicalActive = graphical;
      graphicalHost.hidden = !graphical;
      if (graphical) refreshGraphicalScheme();
    });
    (this.stepCleanupCallbacks ??= []).push(() => {
      this.refreshStep1Graphical = null;
      step1Sequence?.destroy();
      step1Sequence = undefined;
      step1Visual?.destroy();
      step1Visual = undefined;
    });

    const fragmentListEl = parent.createDiv({ cls: "molbio-gibson-fragment-list" });

    // Seed initial entries — restored draft beats preloaded fragments
    // beats active-plasmid context beats blank slate. The
    // draft path is wired up here (rather than pre-buildStep1) so the
    // restored entries flow through the same renderFragmentEntry pipeline
    // and pick up listeners that wire the running draft snapshot.
    //
    // The active-plasmid seed only applies when there's NO restored
    // draft AND no preloaded fragments — restored / preload represent
    // explicit user intent that must not be silently overridden by the
    // workspace's "currently focused note" heuristic.
    const blankSlate: FragmentEntry[] = (() => {
      const fragment1Source = this.activePlasmidPath && this.availablePlasmids.some((plasmid) => plasmid.path === this.activePlasmidPath)
        ? `vault:${this.activePlasmidPath}` : "";
      this.openingFragmentSource = fragment1Source;
      return [
        { id: createGibsonFragmentSourceId(), source: fragment1Source, customSeq: "", customName: "", rangeStart: 0, rangeEnd: 0 },
        { id: createGibsonFragmentSourceId(), source: "", customSeq: "", customName: "", rangeStart: 0, rangeEnd: 0 },
      ];
    })();
    const serializeDraftEntry = (entry: FragmentEntry): GibsonFragmentDraft => ({
      source: entry.source,
      customSeq: entry.customSeq,
      customName: entry.customName,
      rangeStart: entry.rangeStart,
      rangeEnd: entry.rangeEnd,
      amplify: entry.amplify,
      isPcrProduct: entry.preloadedIsPcrProduct,
      isDigestFragment: entry.preloadedIsDigestFragment,
      assemblyRole: entry.assemblyRole,
      reverseComplement: entry.reverseComplement,
      features: entry.preloadedFeatures,
      sourcePath: entry.preloadedSourceSnapshot?.path ?? entry.restoredSource?.path ?? entry.preloadedSourceFile?.path ?? entry.preloadedSourcePath,
      sourceSnapshot: entry.preloadedSourceSnapshot
        ? { path: entry.preloadedSourceSnapshot.path, revision: entry.preloadedSourceSnapshot.revision }
        : entry.restoredSource,
      sourceRegion: entry.preloadedSourceRegion,
      sourceOrientation: entry.preloadedSourceOrientation,
      ...(entry.editedDerivedSource ? {
        editedDerivedSource: {
          ...(entry.editedDerivedSource.sourceSnapshot
            ? { sourceSnapshot: { ...entry.editedDerivedSource.sourceSnapshot } }
            : {}),
          ...(entry.editedDerivedSource.knownPrivate ? { knownPrivate: true } : {}),
          ...(entry.editedDerivedSource.detached ? { detached: true } : {}),
        },
      } : {}),
    });

    const entries: FragmentEntry[] = restored && restored.fragments.length > 0
      ? restored.fragments.map((f) => {
          const resolvedSourceFile = f.sourcePath ? this.app.vault.getAbstractFileByPath(f.sourcePath) : null;
          return {
            id: createGibsonFragmentSourceId(),
            source: f.source,
            customSeq: f.customSeq,
            customName: f.customName,
            rangeStart: f.rangeStart,
            rangeEnd: f.rangeEnd,
            amplify: f.amplify,
            preloadedIsPcrProduct: f.isPcrProduct,
            preloadedIsDigestFragment: f.isDigestFragment,
            assemblyRole: f.assemblyRole,
            reverseComplement: f.reverseComplement,
            preloadedFeatures: f.features,
            preloadedSourceFile: resolvedSourceFile instanceof TFile ? resolvedSourceFile : undefined,
            preloadedSourcePath: f.sourcePath || undefined,
            restoredSource: f.sourceSnapshot,
            // Older vault drafts also recorded manual preview ranges with an orientation.
            preloadedSourceRegion: f.source === "custom" || !f.sourceOrientation ? f.sourceRegion : undefined,
            preloadedSourceOrientation: f.sourceOrientation,
            editedDerivedSource: f.editedDerivedSource && typeof f.editedDerivedSource === "object"
              ? {
                  ...(f.editedDerivedSource.sourceSnapshot
                    && typeof f.editedDerivedSource.sourceSnapshot.path === "string"
                    && f.editedDerivedSource.sourceSnapshot.path.length > 0
                    && isVaultRevision(f.editedDerivedSource.sourceSnapshot.revision)
                    ? {
                        sourceSnapshot: {
                          path: f.editedDerivedSource.sourceSnapshot.path,
                          revision: f.editedDerivedSource.sourceSnapshot.revision,
                        },
                      }
                    : { detached: true }),
                  ...(f.editedDerivedSource.knownPrivate ? { knownPrivate: true } : {}),
                  ...(f.editedDerivedSource.detached ? { detached: true } : {}),
                }
              : undefined,
          };
        })
      : this.preloadedFragments && this.preloadedFragments.length > 0
        ? this.preloadedFragments.map((pf) => ({
            id: createGibsonFragmentSourceId(),
            source: "custom",
            customSeq: pf.sequence.replace(/\s+/g, "").toUpperCase(),
            customName: pf.name,
            rangeStart: 0,
            rangeEnd: 0,
            preloadedFeatures: pf.features?.map((feature) => ({ ...feature })),
            preloadedSourceFile: pf.sourceFile,
            preloadedSourcePath: pf.sourceFile?.path,
            preloadedSourceSnapshot: pf.sourceSnapshot,
            preloadedSourceRegion: pf.sourceRegion,
            preloadedSourceOrientation: pf.sourceOrientation,
            preloadedIsPcrProduct: pf.isPcrProduct,
            preloadedIsDigestFragment: pf.isDigestFragment,
            assemblyRole: pf.assemblyRole,
            reverseComplement: pf.reverseComplement,
          }))
        : blankSlate;

    if (restored && entries.some((entry) => entry.source === "custom"
      && (entry.preloadedIsPcrProduct || entry.preloadedIsDigestFragment) && !entry.restoredSource)) {
      parent.createDiv({
        cls: "molbio-gibson-overlap-warning",
        text: "Some restored fragments have no saved source revision. Reload them from PCR or Digest to recover parent links and annotations.",
      });
    }

    // The running draft snapshot mirrors the live form values so the
    // debounced writer can persist on every keystroke without
    // reconstructing the state object. Initialise from the current
    // entries (which already reflect restore / preload / blank).
    this.draftSnapshot = {
      version: 1,
      step: 0,
      mode: "gibson",
      minOverlap: parseInt(minOverlapInput.value, 10) || 15,
      maxOverlap: parseInt(maxOverlapInput.value, 10) || 50,
      overhangLength: 4,
      targetOverlap: restored?.targetOverlap, targetTm: restored?.targetTm, autoPrimers: restored?.autoPrimers,
      fragments: entries.map(serializeDraftEntry),
    };
    // Clear pendingRestore so a subsequent wizard rebuild (e.g. user
    // hitting Back from step 2) doesn't re-apply the restore payload.
    this.pendingRestore = null;

    // When the modal opens with exactly one preloaded fragment (most often
    // a PCR product), the user is dropped into a single-entry list and
    // there's nothing telling them they still need to add the partner
    // fragment (e.g. a vector backbone) for the assembly to make sense.
    if (this.preloadedFragments && this.preloadedFragments.length === 1) {
      const preloaded = this.preloadedFragments[0];
      const cleanSeq = preloaded.sequence.replace(/\s+/g, "");
      const summary = parent.createDiv({ cls: "molbio-gibson-preload-summary" });
      summary.createDiv({
        cls: "molbio-gibson-preload-kicker",
        text: preloaded.isPcrProduct ? "PCR product loaded"
          : preloaded.isDigestFragment ? "Digest fragment loaded" : "Fragment loaded",
      });
      summary.createDiv({
        cls: "molbio-gibson-preload-name",
        text: compactDisplayName(preloaded.name, "fragment", 44),
        attr: { "data-full-text": preloaded.name },
      });
      const meta = summary.createDiv({ cls: "molbio-gibson-preload-meta" });
      meta.createSpan({ text: `${cleanSeq.length.toLocaleString()} bp` });
      if (preloaded.sourceFile?.basename) {
        meta.createSpan({ text: `source ${preloaded.sourceFile.basename}` });
      }
      if (preloaded.features?.length) {
        meta.createSpan({ text: `${preloaded.features.length.toLocaleString()} annotations` });
      }
      summary.createDiv({
        cls: "molbio-gibson-preload-helper",
        text: "Add one more fragment to preview the assembly.",
      });
      fragmentListEl.before(summary);
    }

    const entryEls: HTMLElement[] = [];
    const sourceStateRefreshers = new Set<() => void>();
    const rangeStateRefreshers = new Set<() => void>();
    const staleSources = new Map<string, string>();
    const sourceStateFor = (entry: FragmentEntry) => getGibsonFragmentSourceState(
      entry.source, entry.customSeq, this.availablePlasmids, this.vaultSourceScanState,
      entry.preloadedSourceFile?.path ?? entry.preloadedSourcePath ?? entry.preloadedSourceSnapshot?.path ?? entry.restoredSource?.path,
    );

    // Sync the live `entries[]` into the draft snapshot and schedule a
    // debounced write. Called from every change/input/click listener on
    // a fragment row so the persisted slot stays current.
    // Pre-disable "Preview" (mirrors PCR's Run gate + Golden Gate's
    // Preview gate) until every fragment has a usable source, instead of
    // letting the click fail via a per-fragment toast. previewBtn/Hint are
    // assigned when the nav row renders; the refresh runs through persistEntries
    // (the single chokepoint for every fragment mutation) plus once after the
    // initial render. The button's click handler still runs the deeper range /
    // overlap validation, so this gate only covers the coarse precondition.
    let previewHint: HTMLElement | null = null;
    const refreshPreviewBtnState = (): void => {
      if (!this.previewBtn) return;
      let reason = "";
      const minOverlap = minOverlapInput.valueAsNumber;
      const maxOverlap = maxOverlapInput.valueAsNumber;
      if (!Number.isSafeInteger(minOverlap) || minOverlap < 1 || minOverlap > 200) {
        reason = "Set the minimum overlap to a whole number from 1 to 200 bp.";
      } else if (!Number.isSafeInteger(maxOverlap) || maxOverlap > 200 || maxOverlap < minOverlap) {
        reason = "Set the maximum overlap between the minimum and 200 bp.";
      }
      if (![targetOverlap, targetTm].every((input) => input.value && input.checkValidity())) {
        reason = "Set a target overlap from 2 to 200 bp and an annealing Tm from 1 to 100 °C.";
      }
      if (entries.length > MAX_BRIDGE_ASSEMBLY_FRAGMENTS) reason = `Use at most ${MAX_BRIDGE_ASSEMBLY_FRAGMENTS} fragments.`;
      if (entries.length < 2 && !reason) {
        reason = "Add another fragment to preview the assembly.";
      }
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const sourceState = sourceStateFor(e);
        if (!reason && staleSources.has(e.id)) reason = staleSources.get(e.id)!;
        if (sourceState.ready) {
          if (e.source.startsWith("vault:")) {
            const vp = this.availablePlasmids.find((candidate) => candidate.path === e.source.slice("vault:".length));
            if (vp) {
              const plasmid = e.preloadedSourceSnapshot?.plasmid ?? vp.plasmid;
              const range = resolveGibsonFragmentRange(e, plasmid);
              if (!range.ok && !reason) reason = `Fix the range for F${i + 1}: ${range.error}`;
            }
          }
        } else if (!reason) {
          switch (sourceState.kind) {
            case "missing":
              reason = `Select a source for F${i + 1}.`;
              break;
            case "custom-empty":
              reason = `Enter a sequence for custom fragment F${i + 1}.`;
              break;
            case "loading":
              reason = `Checking the source sequence for F${i + 1}.`;
              break;
            case "vault-no-sequence":
              reason = `Add sequence to “${sourceState.sourceName}” for F${i + 1}.`;
              break;
            default:
              reason = `${sourceState.message} (F${i + 1})`;
          }
        }
      }
      const blocked = reason !== "";
      if (previewHint) {
        // One line beside Preview even in a 520 px pane, so the footer keeps
        // its height when Preview opens the next step.
        previewHint.setText(
          blocked ? reason : `${entries.length} fragments ready.`,
        );
      }
      setButtonDisabledReason(this.previewBtn, blocked, reason || "Preview the assembly.", previewHint);
      if (step1GraphicalActive) refreshGraphicalScheme();
    };

    const persistEntries = () => {
      this.previewGeneration++;
      this.draftSnapshot.fragments = entries.map(serializeDraftEntry);
      // The form now holds the draft's fragments: there is nothing left to restore.
      if (this.restoreBannerEl && JSON.stringify(this.draftSnapshot.fragments) === this.restoreBannerFragments) this.dismissRestoreBanner();
      this.scheduleDraftSave();
      rangeStateRefreshers.forEach((refresh) => refresh());
      refreshPreviewBtnState();
    };
    this.refreshStep1SourceStates = () => {
      sourceStateRefreshers.forEach((refresh) => refresh());
      rangeStateRefreshers.forEach((refresh) => refresh());
      refreshPreviewBtnState();
    };

    let fragmentControlSerial = 0;
    let moveFragmentEntry: (entryEl: HTMLElement, delta: -1 | 1) => void = () => {};
    const renderFragmentEntry = (idx: number): HTMLElement => {
      // IDs must stay unique after remove-then-add cycles. Visible fragment
      // numbers and form names are reindexed separately below.
      const fragmentControlPrefix = `${formControlPrefix}-fragment-control-${++fragmentControlSerial}`;
      const entryEl = fragmentListEl.createDiv({
        cls: "molbio-gibson-fragment-entry",
        attr: { role: "group", "aria-label": `Fragment ${idx + 1}` },
      });
      const header = entryEl.createDiv({ cls: "molbio-gibson-fragment-header" });
      header.createEl("strong", { text: `F${idx + 1}` });
      const controls = header.createDiv({ cls: "molbio-gibson-fragment-controls" });

      const moveUpBtn = controls.createEl("button", {
        cls: "molbio-gibson-move-btn molbio-gibson-move-up-btn",
        attr: {
          type: "button",
          "aria-label": `Move fragment ${idx + 1} up`,
        },
      });
      setIcon(moveUpBtn.createSpan({
        cls: "molbio-gibson-move-icon",
        attr: { "aria-hidden": "true" },
      }), "arrow-up");
      moveUpBtn.addEventListener("click", () => moveFragmentEntry(entryEl, -1));

      const moveDownBtn = controls.createEl("button", {
        cls: "molbio-gibson-move-btn molbio-gibson-move-down-btn",
        attr: {
          type: "button",
          "aria-label": `Move fragment ${idx + 1} down`,
        },
      });
      setIcon(moveDownBtn.createSpan({
        cls: "molbio-gibson-move-icon",
        attr: { "aria-hidden": "true" },
      }), "arrow-down");
      moveDownBtn.addEventListener("click", () => moveFragmentEntry(entryEl, 1));

      const roleRow = entryEl.createDiv({ cls: "molbio-ligation-row molbio-gibson-role-row" });
      const roleId = `${fragmentControlPrefix}-assembly-role`;
      roleRow.createEl("label", { text: "Assembly role", cls: "molbio-ligation-label", attr: { for: roleId } });
      const roleSelect = roleRow.createEl("select", {
        cls: "molbio-ligation-select",
        attr: { id: roleId, "aria-label": `Fragment ${idx + 1} assembly role` },
      });
      roleSelect.createEl("option", { value: "", text: "Automatic" });
      roleSelect.createEl("option", { value: "backbone", text: "Backbone" });
      roleSelect.createEl("option", { value: "insert", text: "Insert" });
      roleSelect.value = entries[idx].assemblyRole ?? "";
      roleSelect.addEventListener("change", () => {
        const i = currentIdx();
        if (i >= 0) entries[i].assemblyRole = roleSelect.value === "backbone" || roleSelect.value === "insert" ? roleSelect.value : undefined;
        persistEntries();
      });

      const prepRow = entryEl.createDiv({ cls: "molbio-ligation-row molbio-gibson-prep-row" });
      const prepId = `${fragmentControlPrefix}-prep`;
      prepRow.createEl("label", { text: "Preparation", cls: "molbio-ligation-label", attr: { for: prepId } });
      const prep = prepRow.createEl("select", { cls: "molbio-ligation-select", attr: { id: prepId } });
      prep.createEl("option", { value: "pcr", text: "Amplify by PCR" });
      prep.createEl("option", { value: "asis", text: "Use as-is (digested / synthesized)" });
      prep.value = (entries[idx].amplify ?? !entries[idx].preloadedIsDigestFragment) ? "pcr" : "asis";
      prep.addEventListener("change", () => {
        entries[currentIdx()].amplify = prep.value === "pcr";
        persistEntries();
      });
      const directionId = `${fragmentControlPrefix}-reverse-complement`;
      const directionRow = header.createDiv({ cls: "molbio-gibson-fragment-orientation" });
      header.insertBefore(directionRow, controls);
      const direction = directionRow.createEl("input", {
        attr: { type: "checkbox", id: directionId, "aria-label": `Fragment ${idx + 1} reverse complement`, "data-gibson-reverse-complement": "true" },
      });
      direction.checked = entries[idx].reverseComplement === true;
      directionRow.createEl("label", { text: "Reverse complement", attr: { for: directionId } });
      direction.addEventListener("change", () => {
        const i = currentIdx();
        if (i >= 0) entries[i].reverseComplement = direction.checked;
        persistEntries();
      });

      // Source dropdown.
      const srcRow = entryEl.createDiv({ cls: "molbio-ligation-row" });
      const sourceId = `${fragmentControlPrefix}-source`;
      srcRow.createEl("label", {
        text: "Source",
        cls: "molbio-ligation-label",
        attr: { for: sourceId },
      });
      const srcSelect = srcRow.createEl("select", {
        cls: "molbio-ligation-select",
        attr: {
          id: sourceId,
          name: `gibson-fragment-${idx + 1}-source`,
          "aria-label": `Fragment ${idx + 1} source`,
        },
      });
      srcSelect.dataset.molbioFragmentSource = "true";
      srcSelect.createEl("option", { value: "", text: "Choose source" });
      const customOption = srcSelect.createEl("option", { value: "custom", text: "Custom sequence" });
      customOption.dataset.sourcePinned = "true";
      customOption.dataset.sourceNote = "Paste DNA bases";
      this.attachLazyVaultSourceSelectValue(srcSelect);
      this.populateSourceSelectOptions(srcSelect, entries[idx].source, false);

      srcRow.after(roleRow, prepRow);
      const sourceReadinessId = `${fragmentControlPrefix}-source-readiness`;
      srcSelect.setAttribute("aria-describedby", sourceReadinessId);
      // Search the vault's plasmid notes instead of scrolling a native dropdown.
      // Only the focused or opened row hydrates all vault options.
      const sourcePicker = attachFuzzySourcePicker(this.app, srcSelect, {
        label: `Fragment ${idx + 1} source`,
        inline: true,
        scope: this.scope,
        emptyText: "Choose source",
        beforeOpen: () => this.hydrateSourceSelect(srcSelect),
      });
      sourcePicker.button.addEventListener("focus", () => this.hydrateSourceSelect(srcSelect));
      sourcePicker.button.dataset.molbioFragmentSource = "picker";
      this.fragmentSourcePickers.set(srcSelect, sourcePicker);
      const sourceReadinessEl = entryEl.createDiv({
        cls: "molbio-gibson-source-readiness is-hidden",
        attr: {
          id: sourceReadinessId,
          "aria-live": "polite",
        },
      });
      sourceReadinessEl.hidden = true;
      const sourceReadinessMessage = sourceReadinessEl.createSpan({
        cls: "molbio-gibson-source-readiness-message",
      });
      const addSequenceBtn = sourceReadinessEl.createEl("button", {
        cls: "molbio-gibson-add-sequence-btn is-hidden",
        text: "Add sequence",
        attr: { type: "button" },
      });
      const reloadSource = sourceReadinessEl.createEl("button", {
        cls: "molbio-gibson-add-sequence-btn is-hidden",
        text: "Reload source",
        attr: { type: "button" },
      });

      // Range inputs (vault plasmid only).
      const rangeRow = entryEl.createDiv({ cls: "molbio-ligation-row molbio-gibson-range-row is-hidden" });
      const rangeStartId = `${fragmentControlPrefix}-range-start`;
      rangeRow.createEl("label", {
        text: "Range",
        cls: "molbio-ligation-label",
        attr: { for: rangeStartId },
      });
      const rangeStartInput = rangeRow.createEl("input", {
        type: "number",
        cls: "molbio-ligation-name-input",
        attr: {
          id: rangeStartId,
          name: `gibson-fragment-${idx + 1}-range-start`,
          inputmode: "numeric",
          autocomplete: "off",
          "aria-label": `Fragment ${idx + 1} Range start`,
        },
      });
      rangeStartInput.placeholder = "1";
      rangeStartInput.min = "1";

      // An en dash reads as "Range [start] – [end]" instead of a
      // second visible "End" label sitting between the two number fields.
      // The end field keeps a real <label for> for assistive tech — just
      // screen-reader-only (position: absolute lifts it out of the grid,
      // so it doesn't consume the 3rd grid column the dash now owns).
      rangeRow.createSpan({
        text: "–",
        cls: "molbio-gibson-range-sep",
        attr: { "aria-hidden": "true" },
      });
      const rangeEndId = `${fragmentControlPrefix}-range-end`;
      rangeRow.createEl("label", {
        text: "End",
        cls: "molbio-sr-only",
        attr: { for: rangeEndId },
      });
      const rangeEndInput = rangeRow.createEl("input", {
        type: "number",
        cls: "molbio-ligation-name-input",
        attr: {
          id: rangeEndId,
          name: `gibson-fragment-${idx + 1}-range-end`,
          inputmode: "numeric",
          autocomplete: "off",
          "aria-label": `Fragment ${idx + 1} Range end`,
        },
      });
      rangeEndInput.placeholder = "Full";
      rangeEndInput.min = "1";

      const rangeInfoId = `${fragmentControlPrefix}-range-info`;
      const rangeStatus = rangeRow.createDiv({ cls: "molbio-gibson-range-status" });
      const featureButton = rangeStatus.createEl("button", {
        text: "Feature…",
        attr: {
          id: `${fragmentControlPrefix}-range-feature`,
          type: "button",
          "aria-haspopup": "dialog",
        },
      });
      const rangeReadout = rangeStatus.createSpan({ attr: { id: rangeInfoId } });
      const rangeLengthEl = rangeReadout.createSpan({ cls: "molbio-gibson-range-length" });
      const rangeErrorEl = rangeReadout.createSpan({
        cls: "molbio-gibson-range-error",
        attr: { role: "alert", "aria-live": "assertive" },
      });
      rangeErrorEl.hidden = true;
      rangeStartInput.setAttribute("aria-describedby", `${rangeInfoId} ${rangeHintId}`);
      rangeEndInput.setAttribute("aria-describedby", `${rangeInfoId} ${rangeHintId}`);

      // Custom sequence area (custom only).
      const customArea = entryEl.createDiv({ cls: "is-hidden" });
      const customNameRow = customArea.createDiv({ cls: "molbio-ligation-row" });
      const customNameId = `${fragmentControlPrefix}-custom-name`;
      customNameRow.createEl("label", {
        text: "Name",
        cls: "molbio-ligation-label",
        attr: { for: customNameId },
      });
      const customNameInput = customNameRow.createEl("input", {
        type: "text",
        cls: "molbio-ligation-name-input",
        attr: {
          id: customNameId,
          name: `gibson-fragment-${idx + 1}-custom-name`,
          autocomplete: "off",
          "aria-label": `Fragment ${idx + 1} custom name`,
        },
      });
      customNameInput.placeholder = `Fragment ${idx + 1}`;
      customNameInput.value = entries[idx].customName;

      const customSeqRow = customArea.createDiv({ cls: "molbio-ligation-row" });
      const customSequenceId = `${fragmentControlPrefix}-custom-sequence`;
      customSeqRow.createEl("label", {
        text: "Sequence",
        cls: "molbio-ligation-label",
        attr: { for: customSequenceId },
      });
      const customSeqInput = customSeqRow.createEl("textarea", {
        cls: "molbio-gibson-seq-input",
        attr: {
          id: customSequenceId,
          name: `gibson-fragment-${idx + 1}-custom-sequence`,
          spellcheck: "false",
          autocorrect: "off",
          autocapitalize: "off",
          "aria-label": `Fragment ${idx + 1} custom sequence`,
        },
      });
      customSeqInput.placeholder = "Paste DNA (ACGT)…";
      customSeqInput.value = entries[idx].customSeq;
      customSeqInput.rows = 3;

      // Show/hide range vs custom areas.
      const updateVisibility = () => {
        const val = srcSelect.value;
        const ci = entryEls.indexOf(entryEl); if (ci >= 0) entries[ci].source = val;
        // A blank source shows its range controls dimmed and inert, as the row
        // of a chosen source, so selecting a vault plasmid cannot grow the
        // dialog and the card is never an empty band. Custom input uses its own area.
        rangeRow.toggleClass("is-pending-source", !val);
        rangeRow.inert = !val;
        if (val === "custom") {
          customArea.removeClass("is-hidden");
          rangeRow.addClass("is-hidden");
        } else if (val.startsWith("vault:")) {
          customArea.addClass("is-hidden");
          rangeRow.removeClass("is-hidden");
        } else {
          customArea.addClass("is-hidden");
          rangeRow.removeClass("is-hidden");
        }
      };

      // Use dynamic index lookup (not closed-over idx) so Remove doesn't break bindings.
      const currentIdx = () => entryEls.indexOf(entryEl);

      const rangeSource = (): VaultPlasmid | undefined =>
        this.availablePlasmids.find((candidate) => `vault:${candidate.path}` === srcSelect.value);
      let featurePickerGeneration = 0;
      featureButton.addEventListener("click", viewAction("Choose feature", async () => {
        const source = rangeSource();
        if (!source) return;
        const generation = ++featurePickerGeneration;
        const stillChoosing = () => entryEl.isConnected && currentIdx() >= 0
          && srcSelect.value === `vault:${source.path}` && generation === featurePickerGeneration;
        let snapshot: VaultPlasmidSourceSnapshot;
        try {
          snapshot = await captureVaultPlasmidSource(this.app, source);
        } catch (error) {
          if (stillChoosing()) notify.error("Load source features", error);
          return;
        }
        if (!stillChoosing()) return;
        const { plasmid } = snapshot;
        if (!plasmid.sequence || plasmid.multipart || !plasmid.features.length) {
          notify.warn("This source has no features available to use as fragment ranges.");
          return;
        }
        const choices = plasmid.features.flatMap((feature, index) => {
          const option = { value: String(index), label: feature.name,
            note: `${formatBpRange(feature.start, feature.end)} · ${feature.strand === -1 ? "− strand" : feature.strand === 1 ? "+ strand" : "No strand"}` };
          const outside = goldenGateSelectionChoiceOptions({ ...feature, strand: feature.strand === -1 ? -1 : 1 }, plasmid.length, plasmid.topology)?.[1];
          return outside ? [option, { value: `exclude:${index}`, label: `${feature.name} · Exclude this feature (use backbone)`, note: outside.detail }] : [option];
        });
        new FuzzySourceModal(this.app, choices, ({ value }) => {
          const i = currentIdx();
          if (!stillChoosing()) return;
          const exclude = value.startsWith("exclude:");
          const feature = plasmid.features[Number(value.replace("exclude:", ""))];
          const range = exclude ? goldenGateSelectionChoiceOptions({ ...feature, strand: 1 }, plasmid.length, plasmid.topology)![1] : feature;
          if (exclude) entries[i].assemblyRole = roleSelect.value = "backbone";
          entries[i].rangeStart = range.start;
          entries[i].rangeEnd = range.end;
          entries[i].reverseComplement = direction.checked = range.strand === -1;
          entries[i].preloadedSourceSnapshot = snapshot;
          entries[i].preloadedSourceRegion = { kind: "range", start: range.start, end: range.end };
          entries[i].preloadedSourceOrientation = undefined;
          entries[i].restoredSource = undefined;
          staleSources.delete(entries[i].id);
          rangeStartInput.value = String(range.start);
          rangeEndInput.value = String(range.end);
          persistEntries();
          refreshSourceReadiness();
          featureButton.focus({ preventScroll: true });
        }, "Search features…").open();
      }));

      const opening = idx === 0 && !restored && !this.preloadedFragments ? this.openingSelection : null;
      const selectionRow = opening ? entryEl.createDiv({ cls: "molbio-modal-segmented molbio-golden-gate-choice molbio-gibson-selection-choice" }) : null;
      const selectionButtons = selectionRow && opening ? ["Selection as fragment", "Backbone outside selection"].map((label, index) => {
        const button = selectionRow.createEl("button", { text: label, cls: "molbio-modal-segmented-btn molbio-golden-gate-choice-btn", attr: { type: "button" } });
        button.addEventListener("click", () => {
          const vp = rangeSource();
          if (!vp || vp.path !== this.activePlasmidPath) return;
          const range = index ? goldenGateSelectionChoiceOptions(opening, vp.plasmid.length, vp.plasmid.topology)?.[1] : opening;
          if (!range) return;
          const entry = entries[currentIdx()];
          entry.rangeStart = range.start;
          entry.rangeEnd = range.end;
          entry.reverseComplement = direction.checked = range.strand === -1;
          entry.assemblyRole = roleSelect.value = index ? "backbone" : "insert";
          entry.preloadedSourceRegion = undefined;
          rangeStartInput.value = String(range.start);
          rangeEndInput.value = String(range.end);
          persistEntries();
          refreshRangeStatus();
        });
        return button;
      }) : [];
      const refreshRangeStatus = (): void => {
        const i = currentIdx();
        const entry = i >= 0 ? entries[i] : null;
        const vp = rangeSource();
        const plasmid = vp && (entry?.preloadedSourceSnapshot?.plasmid ?? vp.plasmid);
        if (selectionRow) selectionRow.hidden = !vp || vp.path !== this.activePlasmidPath;
        if (opening && plasmid) {
          const choiceOpts = goldenGateSelectionChoiceOptions(opening, plasmid.length, plasmid.topology);
          if (selectionButtons[1]) selectionButtons[1].hidden = !choiceOpts;
          if (choiceOpts) {
            if (selectionButtons[0]) selectionButtons[0].dataset.detail = choiceOpts[0].detail;
            if (selectionButtons[1]) selectionButtons[1].dataset.detail = choiceOpts[1].detail;
            const activeIndex = entry && entry.rangeStart === choiceOpts[0].start && entry.rangeEnd === choiceOpts[0].end
              ? 0
              : entry && entry.rangeStart === choiceOpts[1].start && entry.rangeEnd === choiceOpts[1].end
                ? 1
                : -1;
            selectionButtons.forEach((btn, bIdx) => {
              const on = bIdx === activeIndex;
              btn.toggleClass("is-active", on);
              btn.setAttribute("aria-pressed", String(on));
            });
          } else {
            const selLen = Math.max(0, opening.end - opening.start + 1);
            if (selectionButtons[0]) selectionButtons[0].dataset.detail = `${opening.start.toLocaleString()}–${opening.end.toLocaleString()}, ${selLen.toLocaleString()} bp`;
            const on = !!entry && entry.rangeStart === opening.start && entry.rangeEnd === opening.end;
            selectionButtons[0]?.toggleClass("is-active", on);
            selectionButtons[0]?.setAttribute("aria-pressed", String(on));
          }
        }
        featureButton.disabled = !entry || !plasmid?.sequence || !!plasmid.multipart || !plasmid.features.length;
        if (!entry || !plasmid) {
          rangeLengthEl.setText("");
          rangeErrorEl.setText("");
          rangeErrorEl.hidden = true;
          rangeStartInput.setAttribute("aria-invalid", "false");
          rangeEndInput.setAttribute("aria-invalid", "false");
          return;
        }
        const range = resolveGibsonFragmentRange(entry, plasmid);
        if (range.ok) {
          rangeLengthEl.setText(`${range.range.length.toLocaleString()} bp`);
          rangeErrorEl.setText("");
          rangeErrorEl.hidden = true;
          rangeStartInput.setAttribute("aria-invalid", "false");
          rangeEndInput.setAttribute("aria-invalid", "false");
        } else {
          rangeLengthEl.setText("");
          rangeErrorEl.setText(range.error);
          rangeErrorEl.hidden = false;
          rangeStartInput.setAttribute("aria-invalid", "true");
          rangeEndInput.setAttribute("aria-invalid", "true");
        }
      };
      rangeStateRefreshers.add(refreshRangeStatus);

      const refreshSourceReadiness = (): void => {
        const i = currentIdx();
        if (i < 0 || !entryEl.isConnected) return;
        const state = sourceStateFor(entries[i]);
        const stale = staleSources.get(entries[i].id);
        const shouldShow = !!stale || state.kind === "loading"
          || state.kind === "scan-failed"
          || state.kind === "vault-missing"
          || state.kind === "vault-no-sequence" || state.kind === "vault-blocked";
        sourceReadinessEl.hidden = !shouldShow;
        sourceReadinessEl.toggleClass("is-hidden", !shouldShow);
        sourceReadinessEl.toggleClass("is-warning", state.kind === "vault-no-sequence");
        sourceReadinessEl.toggleClass("is-error", !!stale || state.kind === "vault-blocked" || state.kind === "scan-failed" || state.kind === "vault-missing");
        sourceReadinessEl.toggleClass("is-loading", state.kind === "loading");
        sourceReadinessMessage.setText(stale ?? state.message);
        reloadSource.toggleClass("is-hidden", !stale);
        refreshRangeStatus();
        const canRecover = state.kind === "vault-no-sequence";
        addSequenceBtn.toggleClass("is-hidden", !canRecover);
        if (canRecover) {
          addSequenceBtn.dataset.sourcePath = state.recoveryPath;
          addSequenceBtn.setAttribute(
            "aria-label",
            `Add sequence to ${state.sourceName} and resume Gibson assembly`,
          );
        } else {
          delete addSequenceBtn.dataset.sourcePath;
          addSequenceBtn.removeAttribute("aria-label");
        }
      };
      sourceStateRefreshers.add(refreshSourceReadiness);

      reloadSource.addEventListener("click", viewAction("Reload source", async () => {
        const entry = entries[currentIdx()];
        const source = rangeSource();
        if (!entry || !source) return;
        const generation = ++this.previewGeneration;
        try {
          const snapshot = await captureVaultPlasmidSource(this.app, source.path);
          if (generation !== this.previewGeneration || !entryEl.isConnected) return;
          entry.preloadedSourceSnapshot = snapshot;
          entry.restoredSource = undefined;
          staleSources.delete(entry.id);
          this.availablePlasmids = this.availablePlasmids.map((candidate) =>
            candidate.path === snapshot.path ? vaultPlasmidFromSourceSnapshot(candidate, snapshot) : candidate);
          this.refreshVaultFragmentOptions();
          persistEntries();
          sourcePicker.button.focus({ preventScroll: true });
        } catch {
          if (generation === this.previewGeneration) notify.warn("Could not reload the source. Choose its current note in Source.");
        } finally {
          if (generation === this.previewGeneration && entryEl.isConnected) this.refreshStep1Graphical?.();
        }
      }));

      addSequenceBtn.addEventListener("click", () => {
        const path = addSequenceBtn.dataset.sourcePath;
        if (!path) return;
        persistEntries();
        this.openSequenceRecoveryForSource(path);
      });

      srcSelect.addEventListener("change", () => {
        featurePickerGeneration++;
        const i = currentIdx(); if (i >= 0) {
          if (i === 0) this.canPrefillActivePlasmid = false;
          if (srcSelect.value !== entries[i].source) {
            const hadDerivedCustomParent = entries[i].source === "custom" && Boolean(
              entries[i].preloadedSourceFile
              || entries[i].preloadedSourcePath
              || entries[i].preloadedSourceSnapshot
              || entries[i].restoredSource
              || entries[i].preloadedIsPcrProduct
              || entries[i].preloadedIsDigestFragment
              || entries[i].editedDerivedSource,
            );
            if (entries[i].source.startsWith("vault:") && entries[i].preloadedSourceRegion?.kind === "range") {
              entries[i].rangeStart = entries[i].rangeEnd = 0;
              rangeStartInput.value = rangeEndInput.value = "";
              entries[i].reverseComplement = direction.checked = false;
            }
            if (hadDerivedCustomParent) {
              entries[i].customSeq = "";
              customSeqInput.value = "";
              entries[i].customName = "";
              customNameInput.value = "";
            }
            staleSources.delete(entries[i].id);
            entries[i].preloadedFeatures = undefined;
            entries[i].preloadedSourceFile = undefined;
            entries[i].preloadedSourcePath = undefined;
            entries[i].preloadedSourceSnapshot = undefined;
            entries[i].restoredSource = undefined;
            entries[i].preloadedSourceRegion = undefined;
            entries[i].preloadedSourceOrientation = undefined;
            entries[i].preloadedIsPcrProduct = undefined;
            entries[i].editedDerivedSource = undefined;
            if (entries[i].amplify === undefined) prep.value = "pcr";
            entries[i].preloadedIsDigestFragment = undefined;
          }
        }
        updateVisibility();
        refreshSourceReadiness();
        persistEntries();
      });

      // Sync input values back to the entry object.
      customNameInput.addEventListener("input", () => {
        const i = currentIdx(); if (i >= 0) entries[i].customName = customNameInput.value;
        persistEntries();
      });
      const debouncedRefreshSourceReadiness = (() => {
        let rafId: number | null = null;
        let timerId: ReturnType<typeof setTimeout> | null = null;
        const cancel = (): void => {
          if (rafId !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
          if (timerId !== null) clearTimeout(timerId);
          rafId = null;
          timerId = null;
        };
        const run = (): void => {
          cancel();
          if (!customSeqInput.isConnected) return;
          refreshSourceReadiness();
        };
        (this.stepCleanupCallbacks ??= []).push(cancel);
        return (): void => {
          if (rafId !== null || timerId !== null) return;
          if (typeof requestAnimationFrame === "function") rafId = requestAnimationFrame(run);
          timerId = setTimeout(run, 120);
        };
      })();
      customSeqInput.addEventListener("input", () => {
        const i = currentIdx(); if (i >= 0) {
          const prevNormalized = entries[i].customSeq.replace(/\s+/g, "").toUpperCase();
          const nextNormalized = customSeqInput.value.replace(/\s+/g, "").toUpperCase();
          entries[i].customSeq = customSeqInput.value;
          if (nextNormalized !== prevNormalized) {
            const reviewed = entries[i].preloadedSourceSnapshot ?? entries[i].restoredSource;
            const hadDetachedParent = Boolean(
              entries[i].preloadedSourceFile
              || entries[i].preloadedSourcePath
              || entries[i].preloadedIsPcrProduct
              || entries[i].preloadedIsDigestFragment,
            );
            if (reviewed || hadDetachedParent) {
              const prev = entries[i].editedDerivedSource;
              entries[i].editedDerivedSource = {
                ...(prev?.sourceSnapshot
                  ? { sourceSnapshot: prev.sourceSnapshot }
                  : reviewed
                    ? { sourceSnapshot: { path: reviewed.path, revision: reviewed.revision } }
                    : {}),
                ...(prev?.knownPrivate || entries[i].preloadedSourceSnapshot?.isPrivate ? { knownPrivate: true } : {}),
                ...(prev?.detached || (!reviewed && hadDetachedParent) ? { detached: true } : {}),
              };
            }
            entries[i].preloadedFeatures = undefined;
            entries[i].preloadedSourceFile = undefined;
            entries[i].preloadedSourcePath = undefined;
            entries[i].preloadedSourceSnapshot = undefined;
            entries[i].restoredSource = undefined;
            entries[i].preloadedSourceRegion = undefined;
            entries[i].preloadedSourceOrientation = undefined;
            entries[i].preloadedIsPcrProduct = undefined;
            entries[i].preloadedIsDigestFragment = undefined;
          }
        }
        debouncedRefreshSourceReadiness();
        persistEntries();
      });
      rangeStartInput.addEventListener("input", () => {
        const i = currentIdx(); if (i >= 0) {
          entries[i].rangeStart = readGibsonRangeInput(rangeStartInput);
          if (entries[i].source.startsWith("vault:")) entries[i].preloadedSourceRegion = undefined;
        }
        persistEntries();
      });
      rangeEndInput.addEventListener("input", () => {
        const i = currentIdx(); if (i >= 0) {
          entries[i].rangeEnd = readGibsonRangeInput(rangeEndInput);
          if (entries[i].source.startsWith("vault:")) entries[i].preloadedSourceRegion = undefined;
        }
        persistEntries();
      });

      // Apply restored range values to the inputs once the elements
      // exist. Source / customName / customSeq are handled by their
      // own `entries[idx].X` initialisation; range numerics need an
      // explicit element write since the inputs don't read from the
      // entries object directly.
      const initEntry = entries[idx];
      rangeStartInput.value = restoreGibsonRangeInput(initEntry.rangeStart);
      rangeEndInput.value = restoreGibsonRangeInput(initEntry.rangeEnd);

      // Remove button (only if > 2 entries).
      const removeBtn = controls.createEl("button", {
        cls: "molbio-gibson-remove-btn",
        attr: { type: "button", "aria-label": `Remove fragment ${idx + 1}` },
      });
      setIcon(removeBtn.createSpan({
        cls: "molbio-gibson-remove-icon",
        attr: { "aria-hidden": "true" },
      }), "trash-2");
      removeBtn.addEventListener("click", viewAction("Remove fragment", async () => {
        let i = entryEls.indexOf(entryEl);
        if (i === -1 || entries.length <= 2) return;

        const entry = entries[i];
        if (hasMeaningfulGibsonFragmentContent(entry)) {
          const vaultName = entry.source.startsWith("vault:")
            ? this.availablePlasmids.find((vp) => `vault:${vp.path}` === entry.source)?.name
            : undefined;
          const displayName = entry.customName.trim() || vaultName || `fragment ${i + 1}`;
          const accepted = await confirmDialog(this.app, {
            title: `Remove fragment ${i + 1}?`,
            message: `Remove “${displayName}” from this assembly? Its source, sequence, range, and ordering edits will be discarded.`,
            confirmText: "Remove fragment",
            cancelText: "Keep fragment",
            destructive: true,
          });
          if (!entryEl.isConnected) return;
          if (!accepted) {
            removeBtn.focus({ preventScroll: true });
            return;
          }
        }

        // The confirmation is asynchronous, so resolve the chosen row again
        // before mutating. This keeps the action attached to the fragment the
        // user selected even if another refresh happened while the prompt was
        // open.
        i = entryEls.indexOf(entryEl);
        if (i === -1 || entries.length <= 2) return;
        const nextFocusRow = entryEls[i + 1] ?? entryEls[i - 1] ?? null;
        entries.splice(i, 1);
        entryEls.splice(i, 1);
        sourceStateRefreshers.delete(refreshSourceReadiness);
        rangeStateRefreshers.delete(refreshRangeStatus);
        entryEl.remove();
        renumberFragmentEntries();
        updateFragmentControlState();
        persistEntries();
        this.announce(`Fragment removed. ${entries.length} fragments remain.`);
        window.requestAnimationFrame(() => {
          nextFocusRow
            ?.querySelector<HTMLElement>("button[data-molbio-fragment-source='picker']")
            ?.focus({ preventScroll: true });
        });
      }));

      // Initial visibility.
      updateVisibility();
      refreshSourceReadiness();

      return entryEl;
    };

    const renumberFragmentEntries = (): void => {
      entryEls.forEach((el, idx) => {
        const displayNumber = idx + 1;
        const strong = el.querySelector("strong");
        if (strong) strong.textContent = `F${displayNumber}`;
        el.setAttribute("aria-label", `Fragment ${displayNumber}`);

        const updateControl = (suffix: string, nameSuffix: string, label: string): void => {
          const control = el.querySelector<HTMLElement>(`[id$="${suffix}"]`);
          if (!control) return;
          control.setAttribute("name", `gibson-fragment-${displayNumber}-${nameSuffix}`);
          control.setAttribute("aria-label", `Fragment ${displayNumber} ${label}`);
        };
        updateControl("-source", "source", "source");
        updateControl("-prep", "prep", "preparation");
        updateControl("-assembly-role", "assembly-role", "assembly role");
        updateControl("-reverse-complement", "reverse-complement", "reverse complement");
        const sourceSelect = el.querySelector<HTMLSelectElement>("select[data-molbio-fragment-source='true']");
        if (sourceSelect) this.fragmentSourcePickers.get(sourceSelect)?.setLabel(`Fragment ${displayNumber} source`);
        updateControl("-range-start", "range-start", "Range start");
        updateControl("-range-end", "range-end", "Range end");
        updateControl("-range-feature", "range-feature", "Feature…");
        updateControl("-custom-name", "custom-name", "custom name");
        updateControl("-custom-sequence", "custom-sequence", "custom sequence");

        el.querySelector<HTMLElement>(".molbio-gibson-remove-btn")
          ?.setAttribute("aria-label", `Remove fragment ${displayNumber}`);
        const moveUp = el.querySelector<HTMLElement>(".molbio-gibson-move-up-btn");
        moveUp?.setAttribute("aria-label", `Move fragment ${displayNumber} up`);
        const moveDown = el.querySelector<HTMLElement>(".molbio-gibson-move-down-btn");
        moveDown?.setAttribute("aria-label", `Move fragment ${displayNumber} down`);
      });
    };

    const updateFragmentControlState = () => {
      const atLimit = entries.length >= MAX_BRIDGE_ASSEMBLY_FRAGMENTS;
      addLimitHint.setText(atLimit ? `At most ${MAX_BRIDGE_ASSEMBLY_FRAGMENTS} fragments.` : "");
      setButtonDisabledReason(addFragmentBtn, atLimit, addLimitHint.textContent ?? "", addLimitHint);
      entryEls.forEach((el, idx) => {
        const btn = el.querySelector<HTMLElement>(".molbio-gibson-remove-btn");
        if (btn) {
          if (entries.length <= 2) {
            btn.addClass("is-hidden");
          } else {
            btn.removeClass("is-hidden");
          }
        }
        const moveUp = el.querySelector<HTMLButtonElement>(".molbio-gibson-move-up-btn");
        const moveDown = el.querySelector<HTMLButtonElement>(".molbio-gibson-move-down-btn");
        if (moveUp) moveUp.disabled = idx === 0;
        if (moveDown) moveDown.disabled = idx === entryEls.length - 1;
      });
    };

    const moveFragmentEntryTo = (from: number, to: number, focusArrow = false): void => {
      if (from === to || from < 0 || to < 0 || from >= entries.length || to >= entries.length) return;
      const [entry] = entries.splice(from, 1);
      entries.splice(to, 0, entry);
      const [entryNode] = entryEls.splice(from, 1);
      entryEls.splice(to, 0, entryNode);
      if (to === 0) {
        fragmentListEl.prepend(entryNode);
      } else {
        entryEls[to - 1].after(entryNode);
      }
      renumberFragmentEntries();
      updateFragmentControlState();
      persistEntries();
      this.announce(`Fragment moved to position ${to + 1} of ${entries.length}.`);
      if (focusArrow) {
        const undoControl = entryNode.querySelector<HTMLButtonElement>(
          to < from ? ".molbio-gibson-move-down-btn" : ".molbio-gibson-move-up-btn",
        );
        window.requestAnimationFrame(() => {
          if (undoControl?.isConnected && !undoControl.disabled) {
            undoControl.focus({ preventScroll: true });
          }
        });
      }
    };

    moveFragmentEntry = (entryEl: HTMLElement, delta: -1 | 1): void => {
      const from = entryEls.indexOf(entryEl);
      moveFragmentEntryTo(from, from + delta, true);
    };

    const resolveLightFragment = (entry: FragmentEntry, index: number): {
      name: string;
      role: string;
      sequence: string;
      length?: number;
      rangeText?: string;
      strand: 1 | -1;
      amplify: boolean;
    } => {
      const role = entry.assemblyRole ?? (index === 0 ? "backbone" : "insert");
      const strand: 1 | -1 = entry.reverseComplement ? -1 : 1;
      const amplify = entry.amplify ?? !entry.preloadedIsDigestFragment;
      if (entry.source === "custom") {
        const cleaned = entry.customSeq.replace(/\s+/g, "").toUpperCase();
        const valid = cleaned.length > 0 && /^[ACGTNRYSWKMBDHV]+$/.test(cleaned);
        return {
          name: entry.customName.trim() || `Fragment ${index + 1}`,
          role,
          sequence: valid ? cleaned : "",
          length: valid ? cleaned.length : undefined,
          strand,
          amplify,
        };
      }
      if (entry.source.startsWith("vault:")) {
        const path = entry.source.slice("vault:".length);
        const vp = this.availablePlasmids.find((candidate) => candidate.path === path);
        const plasmid = entry.preloadedSourceSnapshot?.plasmid ?? vp?.plasmid;
        const baseName = plasmid?.name ?? path.split("/").pop()?.replace(/\.md$/i, "") ?? `Fragment ${index + 1}`;
        if (!plasmid?.sequence || plasmid.multipart) {
          return { name: baseName, role, sequence: "", length: plasmid?.length || undefined, strand, amplify };
        }
        const resolved = resolveGibsonFragmentRange(entry, plasmid);
        if (!resolved.ok) {
          return { name: baseName, role, sequence: "", length: plasmid.length || undefined, strand, amplify };
        }
        const { start, end, length } = resolved.range;
        const rawSeq = plasmid.sequence.toUpperCase();
        const sliced = start <= end
          ? rawSeq.slice(start - 1, end)
          : rawSeq.slice(start - 1) + rawSeq.slice(0, end);
        const isPartial = !(start === 1 && end === plasmid.length);
        return {
          name: baseName,
          role,
          sequence: sliced,
          length,
          rangeText: isPartial ? `${start.toLocaleString()}–${end.toLocaleString()}` : undefined,
          strand,
          amplify,
        };
      }
      return { name: `Fragment ${index + 1}`, role, sequence: "", strand, amplify };
    };

    const readLiveOverlap = (): number =>
      Number.isFinite(targetOverlap.valueAsNumber)
        ? Math.max(2, Math.min(200, targetOverlap.valueAsNumber))
        : defaultOverlap;
    const readLiveTm = (): number =>
      Number.isFinite(targetTm.valueAsNumber)
        ? Math.max(1, Math.min(100, targetTm.valueAsNumber))
        : 60;

    const step1Editor = {
      onReorder: (fromIdx: number, toIdx: number) => moveFragmentEntryTo(fromIdx, toIdx, false),
      onFlipItem: (idx: number) => {
        const rowEl = entryEls[idx];
        const checkbox = rowEl?.querySelector<HTMLInputElement>("input[data-gibson-reverse-complement]");
        if (checkbox) {
          checkbox.checked = !checkbox.checked;
          checkbox.dispatchEvent(new Event("change"));
        } else if (entries[idx]) {
          entries[idx].reverseComplement = !entries[idx].reverseComplement;
          persistEntries();
        }
      },
      onEditItem: (idx: number) => {
        const rowEl = entryEls[idx];
        rowEl?.scrollIntoView?.({ block: "nearest" });
        rowEl?.querySelector<HTMLElement>("button[data-molbio-fragment-source='picker'], input")?.focus();
      },
      renderItemControls: (host: HTMLElement, idx: number) => {
        const entry = entries[idx];
        const rowEl = entryEls[idx];
        if (!entry || !rowEl) return;
        if (entry.source.startsWith("vault:")) {
          const startRow = host.createDiv({ cls: "molbio-scheme-editor-row" });
          const startId = `molbio-gib-scheme-start-${idx}`;
          startRow.createEl("label", { text: "Start bp", attr: { for: startId } });
          const startInp = startRow.createEl("input", {
            cls: "molbio-scheme-num-input",
            attr: { id: startId, type: "number", min: "1", placeholder: "1", "data-focus": "gib-start" },
          });
          startInp.value = entry.rangeStart > 0 ? String(entry.rangeStart) : "";
          const endRow = host.createDiv({ cls: "molbio-scheme-editor-row" });
          const endId = `molbio-gib-scheme-end-${idx}`;
          endRow.createEl("label", { text: "End bp", attr: { for: endId } });
          const endInp = endRow.createEl("input", {
            cls: "molbio-scheme-num-input",
            attr: { id: endId, type: "number", min: "1", placeholder: "Full", "data-focus": "gib-end" },
          });
          endInp.value = entry.rangeEnd > 0 ? String(entry.rangeEnd) : "";
          startInp.addEventListener("change", () => {
            const rowStart = rowEl.querySelector<HTMLInputElement>(`input[name$="-range-start"]`);
            if (rowStart) {
              rowStart.value = startInp.value;
              rowStart.dispatchEvent(new Event("input"));
            }
          });
          endInp.addEventListener("change", () => {
            const rowEnd = rowEl.querySelector<HTMLInputElement>(`input[name$="-range-end"]`);
            if (rowEnd) {
              rowEnd.value = endInp.value;
              rowEnd.dispatchEvent(new Event("input"));
            }
          });

          const actions = host.createDiv({ cls: "molbio-scheme-editor-actions" });
          const rowFeatureBtn = rowEl.querySelector<HTMLButtonElement>("button[id$='-range-feature']");
          if (rowFeatureBtn && !rowFeatureBtn.disabled) {
            const pickFeature = actions.createEl("button", {
              cls: "molbio-scheme-editor-btn is-fix",
              text: "Pick feature / region…",
              attr: { type: "button", "data-focus": "gib-pick-feature" },
            });
            pickFeature.addEventListener("click", () => rowFeatureBtn.click());
          }
        }
      },
      renderLinkControls: (host: HTMLElement) => {
        const ovRow = host.createDiv({ cls: "molbio-scheme-editor-row" });
        const ovId = "molbio-gib-scheme-overlap";
        ovRow.createEl("label", { text: "Overlap (bp)", attr: { for: ovId } });
        const ovInp = ovRow.createEl("input", {
          cls: "molbio-scheme-num-input",
          attr: { id: ovId, type: "number", min: "2", max: "200", "data-focus": "gib-overlap" },
        });
        ovInp.value = String(readLiveOverlap());
        ovInp.addEventListener("change", () => {
          if (targetOverlap.value === ovInp.value) return;
          targetOverlap.value = ovInp.value;
          targetOverlap.dispatchEvent(new Event("input"));
        });

        const tmRow = host.createDiv({ cls: "molbio-scheme-editor-row" });
        const tmId = "molbio-gib-scheme-tm";
        tmRow.createEl("label", { text: "Target Tm (°C)", attr: { for: tmId } });
        const tmInp = tmRow.createEl("input", {
          cls: "molbio-scheme-num-input",
          attr: { id: tmId, type: "number", min: "1", max: "100", "data-focus": "gib-tm" },
        });
        tmInp.value = String(readLiveTm());
        tmInp.addEventListener("change", () => {
          if (targetTm.value === tmInp.value) return;
          targetTm.value = tmInp.value;
          targetTm.dispatchEvent(new Event("input"));
        });

        if (!auto.checked) {
          const actions = host.createDiv({ cls: "molbio-scheme-editor-actions" });
          const enableAuto = actions.createEl("button", {
            cls: "molbio-scheme-editor-btn is-fix",
            text: "Enable auto-overlap primers",
            attr: { type: "button", "data-focus": "gib-enable-auto" },
          });
          enableAuto.addEventListener("click", () => {
            auto.checked = true;
            auto.dispatchEvent(new Event("change"));
          });
        }
      },
    };

    refreshGraphicalScheme = (): void => {
      if (!step1GraphicalActive) return;
      const light = entries.map((entry, i) => resolveLightFragment(entry, i));
      const allSequenced = light.length >= 2 && light.every((frag) => frag.sequence.length > 0);
      const minOv = parseInt(minOverlapInput.value, 10) || 15;
      const maxOv = parseInt(maxOverlapInput.value, 10) || 50;
      const tOv = readLiveOverlap();
      const tTm = readLiveTm();

      let liveResult: AssemblyResult | null = null;
      let livePlans: GibsonOverlapPrimerPlan[] = [];
      let liveSequence = "";
      let livePartSpans: Array<{ name: string; start: number; end: number }> = [];
      let links: SchemeLink[] = [];

      if (allSequenced) {
        const asmFrags: AssemblyFragment[] = light.map((f) => ({
          name: f.name,
          sequence: f.sequence,
          reverseComplement: f.strand === -1,
        }));
        const direct = assembleFragments(asmFrags, { mode: "gibson", minOverlap: minOv, maxOverlap: maxOv });
        if (direct.ok && direct.plasmid?.sequence) {
          liveResult = direct;
          liveSequence = direct.plasmid.sequence;
          const preview = buildGibsonConstructPreview(asmFrags, direct, light.map((f) => f.name), maxOv);
          livePartSpans = preview.fragments
            .filter((cell): cell is typeof cell & { start: number; end: number } => cell.start !== undefined && cell.end !== undefined)
            .map((cell) => ({ name: cell.name, start: cell.start, end: cell.end }));
          links = direct.junctions.map((j, i) => {
            const next = (i + 1) % light.length;
            const tmStr = typeof j.tm === "number" && Number.isFinite(j.tm) ? `${j.tm.toFixed(1)} °C` : "";
            return {
              from: i,
              to: next,
              status: "reported",
              label: tmStr ? `${j.overlapLength} bp · ${tmStr}` : `${j.overlapLength} bp`,
              reason: `Direct overlap: ${j.overlapLength} bp${tmStr ? ` · Tm ${tmStr}` : ""}${j.overlapSequence ? ` (${j.overlapSequence.slice(0, 32)}${j.overlapSequence.length > 32 ? "…" : ""})` : ""}`,
              kind: "overlap",
            };
          });
        } else {
          const amplifyFlags = light.map((f) => f.amplify);
          const existingOverlaps = direct.junctions.map((j) => j.overlapSequence);
          if (auto.checked && !direct.junctions.some((j) => j.detectedOverlapLength)) {
            livePlans = designGibsonAssemblyPrimerPlan(asmFrags, designGibsonOverlapPrimers, {
              minOverlap: minOv,
              maxOverlap: maxOv,
              targetOverlap: tOv,
              targetTm: tTm,
              amplify: amplifyFlags,
              existingOverlaps,
            });
          }
          if (livePlans.length === asmFrags.length) {
            const pcrFrags: AssemblyFragment[] = livePlans.map((plan, i) =>
              amplifyFlags[i]
                ? { name: plan.downstreamName, sequence: plan.expectedPcrProduct }
                : orientAssemblyFragment(asmFrags[i]),
            );
            const liveOwnBases = pcrFrags.map((prodFrag, i) => {
              const own = orientAssemblyFragment(asmFrags[i]).sequence.toUpperCase();
              const prod = prodFrag.sequence.toUpperCase();
              const at = prod.indexOf(own);
              return at >= 0 && prod.indexOf(own, at + 1) < 0 ? { at, length: own.length } : undefined;
            });
            const liveOrigin = liveOwnBases[0]?.at
              ? { fragment: 0, base: liveOwnBases[0].at + 1 }
              : undefined;
            const recovered = assembleFragments(pcrFrags, {
              mode: "gibson",
              minOverlap: minOv,
              maxOverlap: Math.max(maxOv, tOv),
              ...(liveOrigin ? { origin: liveOrigin } : {}),
            });
            if (recovered.ok && recovered.plasmid?.sequence) {
              liveResult = recovered;
              liveSequence = recovered.plasmid.sequence;
              const preview = buildGibsonConstructPreview(pcrFrags, recovered, light.map((f) => f.name), Math.max(maxOv, tOv));
              const total = preview.totalLength;
              preview.fragments.forEach((cell, i) => {
                const own = liveOwnBases[i];
                if (!own || cell.start === undefined || total <= 0) return;
                cell.start = (cell.start - 1 + own.at) % total + 1;
                cell.end = (cell.start + own.length - 2) % total + 1;
              });
              livePartSpans = preview.fragments
                .filter((cell): cell is typeof cell & { start: number; end: number } => cell.start !== undefined && cell.end !== undefined)
                .map((cell) => ({ name: cell.name, start: cell.start, end: cell.end }));
              links = recovered.junctions.map((j, i) => {
                const next = (i + 1) % light.length;
                const tmStr = typeof j.tm === "number" && Number.isFinite(j.tm) ? `${j.tm.toFixed(1)} °C` : "";
                return {
                  from: i,
                  to: next,
                  status: "reported",
                  label: tmStr ? `Primer ${j.overlapLength} bp · ${tmStr}` : `Primer ${j.overlapLength} bp`,
                  reason: `Overlap added by Gibson primers: ${j.overlapLength} bp${tmStr ? ` · Tm ${tmStr}` : ""}${j.overlapSequence ? ` (${j.overlapSequence.slice(0, 32)}${j.overlapSequence.length > 32 ? "…" : ""})` : ""}`,
                  kind: "overlap",
                };
              });
            } else {
              livePlans = [];
            }
          }
          if (!links.length) {
            links = light.map((_, i) => {
              const next = (i + 1) % light.length;
              const j = direct.junctions[i];
              const ok = Boolean(j && j.overlapLength > 0);
              const oversized = j?.detectedOverlapLength;
              return {
                from: i,
                to: next,
                status: ok ? "reported" : "warning",
                label: ok
                  ? `${j.overlapLength} bp`
                  : oversized
                    ? `Oversized (${oversized} bp)`
                    : "No overlap",
                reason: ok
                  ? `${j.overlapLength} bp overlap${typeof j.tm === "number" && Number.isFinite(j.tm) ? ` · Tm ${j.tm.toFixed(1)} °C` : ""}`
                  : oversized
                    ? `Detected ${oversized} bp overlap exceeds Max overlap (${maxOv} bp).`
                    : auto.checked
                      ? "Could not auto-design overlap primers for this junction. Check fragment length or amplification setting."
                      : "Ends do not overlap. Enable auto-overlap primers below to generate a Gibson primer set.",
                kind: "overlap",
              };
            });
          }
        }
      } else if (light.length >= 2) {
        links = light.map((_, i) => ({
          from: i,
          to: (i + 1) % light.length,
          status: "unknown",
          label: "Pending source",
          reason: "Choose sources and valid ranges for adjacent fragments to compute overlaps and primers.",
          kind: "overlap",
        }));
      }

      const presentation: SchemePresentation = {
        source: "Current list",
        topology: "circular",
        summary: liveResult?.plasmid
          ? `${liveResult.plasmid.length.toLocaleString()} bp circular${livePlans.length ? ` · ${livePlans.filter((_, i) => light[i]?.amplify).length * 2} primers` : ""}`
          : allSequenced ? "Needs overlap primers" : "Select fragment sources",
        items: light.map((f, i) => ({
          id: entries[i].id,
          name: f.name,
          kind: f.role,
          length: f.length,
          range: f.rangeText,
          strand: f.strand,
          ...(livePartSpans[i] ? { start: livePartSpans[i].start, end: livePartSpans[i].end } : {}),
        })),
        links,
      };

      if (!step1Visual) {
        step1Visual = new SchemeVisual(graphicalHost, presentation, step1Editor);
        graphicalHost.appendChild(graphicalPrimersHost);
      } else {
        step1Visual.update(presentation);
      }

      // Live synced Gibson primer set output right beneath the graphical scheme.
      graphicalPrimersHost.empty();
      const activePrimerPlans = livePlans
        .map((plan, idx) => ({ plan, idx }))
        .filter(({ idx }) => light[idx]?.amplify);
      if (activePrimerPlans.length > 0) {
        const copyLiveText = this.clipboardWriter(entries);
        graphicalPrimersHost.hidden = false;
        const head = graphicalPrimersHost.createDiv({ cls: "molbio-scheme-live-primers-head" });
        head.createSpan({
          cls: "molbio-scheme-live-primers-title",
          text: `Live Gibson primer set (${activePrimerPlans.length * 2} primers · ${tOv} bp overlap · ${tTm} °C target Tm)`,
        });
        const exportRow = head.createDiv({ cls: "molbio-scheme-editor-actions" });
        const exportPrimers = activePrimerPlans.flatMap(({ plan, idx }) => [
          {
            name: `F${idx + 1}_${plan.downstreamName.replace(/[^a-zA-Z0-9_-]+/g, "_")}_Fwd`,
            sequence: plan.forwardPrimer,
            tm: plan.forwardAnnealingTm,
          },
          {
            name: `F${idx + 1}_${plan.downstreamName.replace(/[^a-zA-Z0-9_-]+/g, "_")}_Rev`,
            sequence: plan.reversePrimer,
            tm: plan.reverseAnnealingTm,
          },
        ]);
        for (const [label, fmtKind] of [["Copy FASTA", "fasta"], ["Copy IDT CSV", "idt"]] as const) {
          const btn = exportRow.createEl("button", { cls: "molbio-scheme-editor-btn", text: label, attr: { type: "button" } });
          btn.addEventListener("click", () => {
            const text = fmtKind === "fasta"
              ? exportPrimers.map((p) => `>${p.name}\n${p.sequence}`).join("\n")
              : "Name,Sequence,Scale,Purification\n" + exportPrimers.map((p) => `${p.name},${p.sequence},25nm,STD`).join("\n");
            void copyLiveText(text, `Gibson primers (${fmtKind.toUpperCase()})`);
          });
        }
        const grid = graphicalPrimersHost.createDiv({ cls: "molbio-scheme-live-primer-list" });
        for (const { plan, idx } of activePrimerPlans) {
          const card = grid.createDiv({ cls: "molbio-scheme-live-primer-card" });
          card.createEl("h5", { text: `F${idx + 1} · ${plan.downstreamName}` });
          const pairs: Array<[string, string, number, number | undefined]> = [
            ["Fwd", plan.forwardPrimer, plan.forwardTailLength, plan.forwardAnnealingTm],
            ["Rev", plan.reversePrimer, plan.reverseTailLength, plan.reverseAnnealingTm],
          ];
          for (const [dir, seq, tailLen, tm] of pairs) {
            const row = card.createDiv({ cls: "molbio-scheme-live-primer-row" });
            const meta = row.createDiv({ cls: "molbio-scheme-live-primer-meta" });
            const safeTail = Math.max(0, Math.min(seq.length, tailLen));
            meta.createSpan({
              text: `${dir} · ${safeTail} nt tail + ${seq.length - safeTail} nt anneal${typeof tm === "number" && Number.isFinite(tm) ? ` · Tm ${tm.toFixed(1)} °C` : ""}`,
            });
            const copyBtn = meta.createEl("button", { cls: "molbio-scheme-editor-btn", text: "Copy", attr: { type: "button" } });
            copyBtn.addEventListener("click", () => void copyLiveText(seq, `F${idx + 1} ${dir} primer`));
            const seqEl = row.createEl("code", { cls: "molbio-scheme-live-primer-seq" });
            if (safeTail > 0 && safeTail < seq.length) {
              seqEl.createSpan({ cls: "is-tail", text: seq.slice(0, safeTail) });
              seqEl.createSpan({ text: seq.slice(safeTail) });
            } else {
              seqEl.setText(seq);
            }
          }
        }
      } else {
        graphicalPrimersHost.hidden = true;
      }

      // Live synced assembled sequence preview beneath the diagram.
      if (step1Sequence?.root.isConnected) step1SequenceOpen = step1Sequence.root.open;
      step1Sequence?.destroy();
      step1Sequence = undefined;
      if (liveSequence.length > 0 && step1Visual) {
        step1Sequence = mountSchemeSequence(
          step1Visual,
          "Gibson live construct",
          liveSequence,
          livePartSpans,
          livePartSpans.length === light.length,
          {
            preserveOrder: true,
            initiallyOpen: step1SequenceOpen,
            note: "Live assembled construct sequence · updates automatically when you drag parts, flip strands, change regions, or adjust overlap/Tm.",
          },
        );
        step1Sequence?.root.addEventListener("toggle", () => {
          if (step1Sequence) step1SequenceOpen = step1Sequence.root.open;
        });
      }
    };
    this.refreshStep1Graphical = () => {
      if (step1GraphicalActive) refreshGraphicalScheme();
    };

    // Render initial entries (may be pre-seeded from preloadedFragments).
    for (let i = 0; i < entries.length; i++) {
      entryEls.push(renderFragmentEntry(i));
    }
    renumberFragmentEntries();
    // Initial renderFragmentEntry runs before its row is added to entryEls,
    // so refresh both readiness and ranges once all indexes are stable.
    sourceStateRefreshers.forEach((refresh) => refresh());

    // Add fragment button. Keep this visibly actionable without competing
    // with the docked Preview assembly primary action.
    const addBtnRow = parent.createDiv({ cls: "molbio-digest-quick-buttons" });
    const addFragmentBtn = addBtnRow.createEl("button", {
      cls: "molbio-workflow-secondary-add",
      attr: { type: "button" },
    });
    setIcon(addFragmentBtn.createSpan({
      cls: "molbio-workflow-secondary-add-icon",
      attr: { "aria-hidden": "true" },
    }), "plus");
    addFragmentBtn.createSpan({ cls: "molbio-workflow-secondary-add-label", text: "Add fragment" });
    const addLimitHint = addBtnRow.createSpan({ cls: "molbio-batch-hint" });
    updateFragmentControlState();
    addFragmentBtn.addEventListener("click", () => {
      if (entries.length >= MAX_BRIDGE_ASSEMBLY_FRAGMENTS) return;
      entries.push({ id: createGibsonFragmentSourceId(), source: "", customSeq: "", customName: "", rangeStart: 0, rangeEnd: 0 });
      const newIdx = entries.length - 1;
      entryEls.push(renderFragmentEntry(newIdx));
      renumberFragmentEntries();
      updateFragmentControlState();
      persistEntries();
      this.focusWorkflowTransition(entryEls[newIdx], ["button[data-molbio-fragment-source='picker']"]);
    });


    // Next button.
    const navRow = parent.createDiv({ cls: "molbio-ligation-nav-row" });
    previewHint = navRow.createDiv({
      cls: "molbio-batch-hint molbio-gibson-preview-hint",
      attr: { "aria-live": "polite" },
    });
    const preview = navRow.createEl("button", {
      text: "Preview assembly",
      cls: "molbio-batch-run-btn mod-cta",
      attr: { type: "button", "aria-label": "Preview assembly" },
    });
    this.previewBtn = preview;
    refreshPreviewBtnState();
    const reportStaleSource = (entry: FragmentEntry, path: string) => {
      const needsReload = entry.source.startsWith("vault:") && entry.preloadedSourceRegion?.kind !== "range";
      const nextStep = entry.source === "custom"
        ? "Reload the fragment from its source before previewing."
        : needsReload ? "Reload the source to review this fragment again."
          : "Select the source and choose its feature again before previewing.";
      const message = `Fragment ${entries.indexOf(entry) + 1}: Source “${path}” changed, moved, or was removed. ${nextStep}`;
      if (needsReload) {
        staleSources.set(entry.id, message);
        sourceStateRefreshers.forEach((refresh) => refresh());
      }
      previewHint?.setText(message);
      notify.warn(message);
    };
    preview.addEventListener("click", () => {
      const generation = this.previewGeneration = (this.previewGeneration ?? 0) + 1;
      void withBusyButton(preview, "Previewing…", async () => {
        let enteredStep2 = false;
        try {
        // Resolve fragments from entries.
        const resolvedFragments: AssemblyFragment[] = [];
        const sourceBindings: GibsonFragmentSourceBinding[] = [];
        const snapshotsByPath = new Map<string, VaultPlasmidSourceSnapshot>();
        const freshByPath = new Map<string, VaultPlasmid>();
        const resolvedSnapshots: Array<[FragmentEntry, VaultPlasmidSourceSnapshot, boolean]> = [];

        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          const num = i + 1;

        if (entry.source === "" || entry.source == null) {
          notify.warn(`Fragment ${num}: Please select a source.`);
          return;
        }

          // Feature picks, drafts and upstream handoffs retain the exact reviewed source.
          // Re-capture only to validate it and refresh file stats, never to bind
          // old fragment bases to a changed source note.
          let activeSnapshot = entry.preloadedSourceSnapshot;
          const reviewed = entry.preloadedSourceSnapshot ?? entry.restoredSource;
          if (reviewed) {
            const reviewedPath = reviewed.path;
            try {
              if (entry.source !== "custom" && entry.source !== `vault:${reviewedPath}`) {
                reportStaleSource(entry, reviewedPath);
                return;
              }
              let current = snapshotsByPath.get(reviewedPath);
              if (!current) {
                current = await captureVaultPlasmidSource(this.app, reviewedPath);
                if (generation !== this.previewGeneration) return;
                snapshotsByPath.set(reviewedPath, current);
              }
              if (current.revision !== reviewed.revision) {
                throw new VaultPlasmidSourceChangedError(reviewed.path, reviewed.revision, current.revision);
              }
              activeSnapshot = current;
              resolvedSnapshots.push([entry, current, true]);
            } catch {
              if (generation === this.previewGeneration) reportStaleSource(entry, reviewedPath);
              return;
            }
          }

          if (entry.source === "custom") {
          if (activeSnapshot?.plasmid.multipart) { notify.warn(MULTIPART_TRANSFORM_REFUSAL); return; }
          const seq = entry.customSeq.replace(/\s+/g, "").toUpperCase();
          if (!seq) {
            notify.warn(`Fragment ${num}: Custom sequence is empty.`);
            return;
          }
          const resolvedName = entry.customName.trim() || `Fragment ${num}`;
          resolvedFragments.push({
            name: resolvedName,
            sequence: seq,
            reverseComplement: entry.reverseComplement,
            ...(entry.preloadedFeatures?.length
              ? { features: entry.preloadedFeatures.map((feature) => ({ ...feature })) }
              : {}),
          });
          if (activeSnapshot) {
            sourceBindings.push({
              role: `fragment-${i + 1}`,
              fragmentId: entry.id,
              snapshot: activeSnapshot,
              isPcrProduct: entry.preloadedIsPcrProduct,
              isDigestFragment: entry.preloadedIsDigestFragment,
              assemblyRole: entry.assemblyRole,
              reverseComplement: entry.reverseComplement,
              selectedRegion: entry.preloadedSourceRegion ?? { kind: "derived" },
              orientation: entry.reverseComplement ? "reverse-complement" : entry.preloadedSourceOrientation ?? "derived",
            });
          } else {
            // A digest/legacy handoff can carry a fragment range without the
            // reviewed full-note revision. Do not re-label those derived bases
            // by rereading the parent note. A hand-typed custom sequence is
            // likewise explicit: it has no vault parent to validate.
            const editedDerived = entry.editedDerivedSource;
            let editedPrivacySnapshot: VaultPlasmidSourceSnapshot | undefined;
            let editedPrivacyTainted = false;
            let editedPrivacyUnavailable = Boolean(editedDerived?.detached);
            if (!editedPrivacyUnavailable && editedDerived) {
              editedPrivacyTainted = editedDerived.knownPrivate === true;
              const ref = editedDerived.sourceSnapshot;
              if (ref && ref.path && isVaultRevision(ref.revision)) {
                try {
                  let current = snapshotsByPath.get(ref.path);
                  if (!current) {
                    current = await captureVaultPlasmidSource(this.app, ref.path);
                    if (generation !== this.previewGeneration) return;
                    snapshotsByPath.set(ref.path, current);
                  }
                  if (current.revision !== ref.revision) {
                    editedPrivacyUnavailable = true;
                  } else {
                    editedPrivacySnapshot = current;
                    editedPrivacyTainted ||= current.isPrivate === true;
                  }
                } catch {
                  if (generation !== this.previewGeneration) return;
                  editedPrivacyUnavailable = true;
                }
              } else {
                editedPrivacyUnavailable = true;
              }
            }
            const hasPreloadedParent = Boolean(
              entry.preloadedSourceFile
              || entry.preloadedSourcePath
              || entry.preloadedIsPcrProduct
              || entry.preloadedIsDigestFragment
              || editedPrivacyUnavailable,
            );
            sourceBindings.push({
              role: `fragment-${i + 1}`,
              fragmentId: entry.id,
              isPcrProduct: entry.preloadedIsPcrProduct,
              isDigestFragment: entry.preloadedIsDigestFragment,
              assemblyRole: entry.assemblyRole,
              reverseComplement: entry.reverseComplement,
              selectedRegion: hasPreloadedParent ? { kind: "derived" } : { kind: "custom" },
              orientation: entry.reverseComplement ? "reverse-complement" : hasPreloadedParent ? "derived" : "custom",
              detached: true,
              detachedReason: hasPreloadedParent
                ? "upstream-source-revision-unavailable"
                : "custom-sequence-has-no-vault-parent",
              ...(editedPrivacySnapshot ? { privacySnapshot: editedPrivacySnapshot } : {}),
              ...(editedPrivacyTainted ? { privacyTainted: true } : {}),
            });
          }
        } else {
          // vault:<path>
          const path = entry.source.slice("vault:".length);
          let vp = this.availablePlasmids.find((p) => p.path === path);
          if (!vp) {
            notify.warn(`Fragment ${num}: Could not find plasmid.`);
            return;
          }
          // Keep an indexed duplicate-id diagnostic only if its id survives
          // the authoritative read. The cache annotation below also catches
          // a fresh id that now conflicts with another indexed path.
          const indexedIdentityConflict = vp.identityConflict;
          let sourceSnapshot = snapshotsByPath.get(vp.path);
          try {
            if (!sourceSnapshot) {
              sourceSnapshot = await captureVaultPlasmidSource(this.app, vp);
              if (generation !== this.previewGeneration) return;
              snapshotsByPath.set(vp.path, sourceSnapshot);
            }
            if (!freshByPath.has(vp.path)) {
              freshByPath.set(vp.path, annotateFreshPlasmidAgainstCache(
                this.app, vaultPlasmidFromSourceSnapshot(vp, sourceSnapshot),
              ));
            }
            vp = freshByPath.get(vp.path)!;
          } catch (err) {
            notify.error(`Load fragment ${num}`, err);
            return;
          }
          const identityConflict = vp.identityConflict
            ?? (indexedIdentityConflict?.id === sourceSnapshot.id ? indexedIdentityConflict : undefined);
          const plasmid = sourceSnapshot.plasmid;
          if (!plasmid.sequence) {
            notify.warn(`Fragment ${num}: "${vp.name}" has no sequence. Assembly requires a sequence.`);
            return;
          }

          if (plasmid.multipart) { notify.warn(MULTIPART_TRANSFORM_REFUSAL); return; }
          let seq = plasmid.sequence;
          // Match the original annotations transferred by Digest, including
          // legacy notes whose feature IDs are generated only at capture.
          const original = parsePlasmidBlock(extractFirstPlasmidBlock(sourceSnapshot.source) ?? "");
          if (!original.ok) { notify.warn(`Fragment ${num}: Could not read source annotations.`); return; }
          const sourceFeatures = original.plasmid.features;
          let features: Feature[] | undefined;
          let selectedRegion: GibsonFragmentPreviewRegion = { kind: "full-note" };

          // Apply sub-range if specified.
          const selectedRange = resolveGibsonFragmentRange(entry, plasmid);
          if (!selectedRange.ok) {
            this.availablePlasmids = this.availablePlasmids.map((candidate) =>
              candidate.path === path ? vp : candidate);
            this.refreshVaultFragmentOptions();
            const rangeInput = entryEls[i]?.querySelector<HTMLInputElement>("[name$='-range-start']");
            rangeInput?.focus({ preventScroll: true });
            return;
          }
          if (entry.rangeStart > 0 || entry.rangeEnd > 0) {
            const { start: s, end: e, length } = selectedRange.range;
            seq = s <= e ? seq.slice(s - 1, e) : seq.slice(s - 1) + seq.slice(0, e);
            selectedRegion = { kind: "range", start: s, end: e };
            if (sourceFeatures.length > 0) {
              features = clipFeaturesToDigestFragment(
                sourceFeatures,
                {
                  start: s,
                  end: e,
                  length,
                  topology: "linear",
                  sequence: seq,
                  endEnzymes: { fivePrime: null, threePrime: null },
                  endDetails: { fivePrime: null, threePrime: null },
                },
                plasmid.length,
                `${sourceSnapshot.path}:${sourceSnapshot.revision}`,
              ).map((feature) => ({ ...feature }));
            }
          } else {
            features = sourceFeatures.length > 0
              ? sourceFeatures.map((feature) => ({ ...feature }))
              : undefined;
          }

          resolvedFragments.push({
            name: vp.name,
            sequence: seq,
            reverseComplement: entry.reverseComplement,
            ...(features ? { features } : {}),
          });
          resolvedSnapshots.push([entry, sourceSnapshot, false]);
          sourceBindings.push({
            role: `fragment-${i + 1}`,
            fragmentId: entry.id,
            assemblyRole: entry.assemblyRole,
            reverseComplement: entry.reverseComplement,
            isPcrProduct: entry.preloadedIsPcrProduct,
            isDigestFragment: entry.preloadedIsDigestFragment,
            snapshot: sourceSnapshot,
            selectedRegion,
            orientation: entry.reverseComplement ? "reverse-complement" : "forward",
            ...(identityConflict ? { identityConflict } : {}),
          });
        }
      }

        try {
          const vaultSources = new Set(sourceBindings.flatMap(({ snapshot }, i) =>
            snapshot && entries[i]?.source.startsWith("vault:") ? [snapshot] : []));
          const selectedFiles = [...vaultSources].map((snapshot) =>
            [snapshot, this.app.vault.getAbstractFileByPath(snapshot.path)] as const);
          await assertVaultPlasmidSourcesCurrent(this.app, [...snapshotsByPath.values()].filter((snapshot) => !vaultSources.has(snapshot)));
          if (generation !== this.previewGeneration) return;
          await assertVaultPlasmidSourcesCurrent(this.app, [...vaultSources], true);
          for (const [snapshot, file] of selectedFiles) {
            if (!file || this.app.vault.getAbstractFileByPath(snapshot.path) !== file) {
              throw new VaultPlasmidSourceChangedError(snapshot.path, snapshot.revision);
            }
          }
        } catch (err) {
          if (generation !== this.previewGeneration) return;
          const stale = err instanceof VaultPlasmidSourceChangedError ? entries.find((entry) =>
            entry.preloadedSourceSnapshot?.path === err.path
            || (err.expectedRevision && entry.preloadedSourceSnapshot?.revision === err.expectedRevision)) : undefined;
          if (stale?.preloadedSourceSnapshot) reportStaleSource(stale, stale.preloadedSourceSnapshot.path);
          else notify.error("Validate assembly sources", err);
          return;
        }
        if (generation !== this.previewGeneration) return;
        this.availablePlasmids = this.availablePlasmids.map((candidate) =>
          freshByPath.get(candidate.path) ?? candidate,
        );
        this.refreshVaultFragmentOptions();

        const min = parseInt(minOverlapInput.value, 10);
        const max = parseInt(maxOverlapInput.value, 10);
        if (!minOverlapInput.checkValidity() || !maxOverlapInput.checkValidity() || isNaN(min) || isNaN(max) || min > max || min < 1) {
          notify.warn("Min overlap must be at most max overlap and both must be positive. Try: Min 15, Max 50.");
          return;
        }

        const opts: AssemblyOptions = {
          mode: "gibson",
          minOverlap: parseInt(minOverlapInput.value) || 15,
          maxOverlap: parseInt(maxOverlapInput.value) || 50,
        };

        try {
          const guarded = normalizeBridgeAssemblyInput(resolvedFragments, opts as Record<string, unknown>);
          for (const [entry, snapshot, clearRestored] of resolvedSnapshots) {
            entry.preloadedSourceSnapshot = snapshot;
            if (clearRestored) entry.restoredSource = undefined;
          }
          this.nativeSavePlans.clear();
          this.previewSourceBindings = sourceBindings;
          this.previewMissingClipboardSource = entries.some(entry =>
            entry.source === "custom"
            && (entry.preloadedSourceFile !== undefined || Boolean(entry.preloadedSourcePath))
            && !entry.preloadedSourceSnapshot);
          persistEntries();
          this.designSettings = { targetTm: targetTm.valueAsNumber, targetOverlap: targetOverlap.valueAsNumber };
          this.autoDesign = auto.checked;
          this.amplifyFragments = entries.map((entry) => entry.amplify ?? !entry.preloadedIsDigestFragment);
          enteredStep2 = true;
          onNext(guarded.fragments, guarded.options);
        } catch (err) {
          notify.error("Validate fragments", err);
        }
        } finally {
          if (!enteredStep2 && generation === this.previewGeneration && parent.isConnected) {
            this.refreshStep1Graphical?.();
          }
        }
      });
    });
    this.stepFooterRows[0] = navRow;
    this.dockFooterToFrame(navRow);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Step 2 — Preview & Create
  // ──────────────────────────────────────────────────────────────────────────

  /** Bind copy actions to the displayed inputs, including parents of restored and preloaded data. */
  private clipboardWriter(entries?: readonly FragmentEntry[]) {
    const assertInputsCurrent = captureCloningInputGuard(() => this.previewGeneration);
    const expected = new Map<string, GibsonSourceReference["revision"]>();
    let knownPrivate = false;
    let unavailable = entries ? !entries.length : !this.previewSourceBindings.length || this.previewMissingClipboardSource;
    const include = (path: string, revision: unknown, isPrivate?: boolean) => {
      if (!path || !isVaultRevision(revision) || (expected.has(path) && expected.get(path) !== revision)) {
        unavailable = true;
        return;
      }
      expected.set(path, revision);
      knownPrivate ||= isPrivate === true;
    };
    if (entries) {
      for (const entry of entries) {
        const reviewed = entry.preloadedSourceSnapshot ?? entry.restoredSource;
        if (reviewed) include(reviewed.path, reviewed.revision, entry.preloadedSourceSnapshot?.isPrivate);
        if (entry.source.startsWith("vault:")) {
          const path = entry.source.slice("vault:".length);
          if (reviewed && path !== reviewed.path) unavailable = true;
          if (!entry.preloadedSourceSnapshot) {
            const selected = this.getPlasmidByPath().get(path);
            include(path, selected?.sourceRevision, selected?.isPrivate);
          }
        } else if (entry.source !== "custom" || (!reviewed &&
          (entry.preloadedSourceFile !== undefined || Boolean(entry.preloadedSourcePath) || entry.preloadedIsPcrProduct || entry.preloadedIsDigestFragment))) {
          unavailable = true;
        } else if (entry.editedDerivedSource) {
          const edited = entry.editedDerivedSource;
          if (edited.detached || !edited.sourceSnapshot) unavailable = true;
          else include(edited.sourceSnapshot.path, edited.sourceSnapshot.revision, edited.knownPrivate);
        }
      }
    } else {
      for (const binding of this.previewSourceBindings) {
        const source = binding.snapshot;
        if (source) include(source.path, source.revision, source.isPrivate);
        else if (binding.detachedReason !== "custom-sequence-has-no-vault-parent" || binding.isPcrProduct || binding.isDigestFragment) {
          unavailable = true;
        } else if (binding.privacySnapshot) {
          include(binding.privacySnapshot.path, binding.privacySnapshot.revision, binding.privacySnapshot.isPrivate || binding.privacyTainted);
        } else if (binding.privacyTainted) {
          unavailable = true;
        }
      }
    }
    return async (text: string, label: string): Promise<void> => {
      if (!navigator.clipboard?.writeText) {
        notify.copyFailed("no-api");
        return;
      }
      try {
        assertInputsCurrent();
        if (unavailable) throw new Error("Copy unavailable");
        const snapshots: VaultPlasmidSourceSnapshot[] = [];
        for (const [path, revision] of expected) {
          const source = await captureVaultPlasmidSource(this.app, path);
          if (source.revision !== revision) throw new VaultPlasmidSourceChangedError(path, revision, source.revision);
          snapshots.push(source);
        }
        const checkEditors = () => {
          for (const source of snapshots) {
            const file = this.app.vault.getAbstractFileByPath(source.path);
            if (!(file instanceof TFile)) throw new VaultPlasmidSourceChangedError(source.path, source.revision);
            assertOpenEditorsCurrent(this.app, file, source.source);
          }
          assertInputsCurrent();
        };
        checkEditors();
        await copyStandaloneExport(this.app, text, [...expected.keys()], knownPrivate || snapshots.some(s => s.isPrivate),
          undefined, undefined, async () => {
            await assertVaultPlasmidSourcesCurrent(this.app, snapshots, true);
            checkEditors();
          });
        notify.copied(label);
      } catch (error) {
        if (!(error instanceof StandaloneExportCancelled)) notify.warn("Nothing copied. Check the source notes and refresh.");
      }
    };
  }

  /** Show designed oligos and let the user preview their simulated products. */
  private renderOverlapPrimerRecovery(
    host: HTMLElement,
    fragments: readonly AssemblyFragment[],
    options: AssemblyOptions,
    previewParent: HTMLElement,
    onBack: () => void,
    plans: GibsonOverlapPrimerPlan[] = designGibsonAssemblyPrimerPlan(fragments, designGibsonOverlapPrimers, { ...options, ...this.designSettings, amplify: this.amplifyFragments }),
  ): void {
    if (plans.length === 0) return;
    const designBtn = host.createEl("button", {
      text: "Design overlap primers",
      cls: "mod-cta molbio-gibson-overlap-design-btn",
      attr: { type: "button", "aria-expanded": "false", "aria-controls": "molbio-gibson-overlap-design" },
    });
    const design = host.createDiv({ cls: "molbio-gibson-overlap-design", attr: { id: "molbio-gibson-overlap-design" } });
    design.hidden = !this.autoDesign;
    designBtn.setAttribute("aria-expanded", String(!design.hidden));
    const opensWholePlasmid = plans.some((_, index) => {
      const binding = this.previewSourceBindings[index];
      return binding?.selectedRegion.kind === "full-note" && binding.snapshot?.plasmid.topology === "circular";
    });
    if (opensWholePlasmid) {
      design.createEl("p", { cls: "molbio-gibson-overlap-design-intro", text: GIBSON_WHOLE_PLASMID_CAVEAT });
    }
    // A junction warning belongs to both fragments it joins, so list each
    // warning once with the fragments it applies to.
    const warningFragments = new Map<string, number[]>();
    plans.forEach((plan, idx) => {
      if (this.amplifyFragments?.[idx] === false) return;
      for (const warning of [...plan.warnings, ...gibsonPcrPairWarnings(plan.forwardAnnealingTm, plan.reverseAnnealingTm)]) {
        warningFragments.set(warning, [...(warningFragments.get(warning) ?? []), idx + 1]);
      }
    });
    for (const [warning, numbers] of warningFragments) {
      design.createDiv({
        cls: "molbio-gibson-overlap-warning",
        text: `${numbers.length === 1 ? "Fragment" : "Fragments"} ${numbers.join(", ")}: ${warning}`,
      });
    }
    const copyText = this.clipboardWriter();
    plans.forEach((plan, idx) => {
      const card = design.createDiv({ cls: "molbio-gibson-overlap-primer-pair" });
      card.createEl("h5", { text: `Fragment ${idx + 1} · ${plan.downstreamName}` });
      if (this.amplifyFragments?.[idx] === false) {
        card.createSpan({ text: "Used as-is", cls: "molbio-modal-hint" });
        return;
      }
      const primers = [
        { label: "Forward", seq: plan.forwardPrimer, tm: plan.forwardAnnealingTm, partner: plan.upstreamName },
        { label: "Reverse", seq: plan.reversePrimer, tm: plan.reverseAnnealingTm, partner: plan.nextName },
      ];
      for (const primer of primers) {
        const row = card.createDiv({ cls: "molbio-gibson-overlap-primer" });
        row.createSpan({ cls: "molbio-gibson-overlap-primer-label", text: `${primer.label} (5′→3′)` });
        row.createEl("code", { cls: "molbio-gibson-overlap-primer-seq", text: primer.seq });
        const facts = [`${primer.seq.length} nt`];
        if (typeof primer.tm === "number" && Number.isFinite(primer.tm)) facts.push(`annealing Tm ${primer.tm.toFixed(1)}\u00a0°C`);
        facts.push(`overlap with ${primer.partner}`);
        row.createSpan({ cls: "molbio-gibson-overlap-primer-facts", text: facts.join(" · ") });
        const copy = row.createEl("button", {
          text: "Copy",
          attr: { type: "button", "aria-label": `Copy ${primer.label.toLowerCase()} primer for ${plan.downstreamName}` },
        });
        copy.addEventListener("click", () => void copyText(primer.seq, `${primer.label} primer for ${plan.downstreamName}`));
      }
      card.createDiv({
        cls: "molbio-gibson-overlap-primer-facts",
        text: `Incoming junction overlap: ${plan.overlap.length} bp · Tm ${tmNearestNeighbor(plan.overlap).toFixed(1)}\u00a0°C`,
      });
      const product = card.createEl("details", { cls: "molbio-gibson-overlap-product" });
      product.createEl("summary", {
        text: `PCR product ${plan.expectedPcrProduct.length.toLocaleString()} bp`,
      });
      product.createEl("pre", { cls: "molbio-gibson-overlap-product-seq", text: plan.expectedPcrProduct });
      const copyProduct = product.createEl("button", {
        text: "Copy product sequence",
        attr: { type: "button" },
      });
      copyProduct.addEventListener("click", () => void copyText(plan.expectedPcrProduct, `PCR product for ${plan.downstreamName}`));
    });
    const recoverBtn = design.createEl("button", {
      text: "Preview construct…",
      cls: "mod-cta molbio-gibson-pcr-construct-btn",
      attr: { type: "button" },
    });
    const recoveryStatus = design.createDiv({
      cls: "molbio-gibson-pcr-recovery-status",
      attr: { role: "status", "aria-live": "polite" },
    });
    recoverBtn.addEventListener("click", () => {
      recoverBtn.disabled = true;
      recoveryStatus.setText("Simulating designed PCR products…");
      try {
        const recoveredFragments: AssemblyFragment[] = [];
        const recoveredPairs: GibsonRecoveredPrimerPair[] = [];
        const ownBases: ({ at: number; length: number } | undefined)[] = [];
        for (let index = 0; index < plans.length; index++) {
          const plan = plans[index];
          const template = fragments[index] ? orientAssemblyFragment(fragments[index]) : undefined;
          const binding = this.previewSourceBindings[index];
          if (!template || !binding) {
            throw new Error(`Could not match Fragment ${index + 1} to its captured template.`);
          }
          if (this.amplifyFragments?.[index] === false) {
            recoveredFragments.push(template);
            ownBases.push(undefined);
            continue;
          }
          const pcr = simulatePcr({
            template: {
              name: template.name,
              length: template.sequence.length,
              sequence: template.sequence,
              topology: "linear",
              features: template.features?.map((feature) => ({ ...feature })) ?? [],
            },
            forwardPrimer: plan.forwardPrimer,
            reversePrimer: plan.reversePrimer,
          });
          if (!pcr.ok) throw new Error(`${template.name}: ${pcr.error ?? "PCR simulation failed."}`);
          const matches = pcr.products.filter((product) => product.sequence === plan.expectedPcrProduct);
          if (matches.length !== 1 || pcr.products.length !== 1) {
            throw new Error(`Primer pair for ${template.name} did not produce one specific expected product.`);
          }
          const product = matches[0];
          const own = template.sequence.toUpperCase();
          const productBases = product.sequence.toUpperCase();
          const at = productBases.indexOf(own);
          ownBases.push(at >= 0 && productBases.indexOf(own, at + 1) < 0 ? { at, length: own.length } : undefined);
          recoveredFragments.push({
            name: plan.downstreamName,
            sequence: product.sequence,
            ...(product.features.length > 0 ? { features: product.features.map((feature) => ({ ...feature })) } : {}),
          });
          recoveredPairs.push({
            fragmentIndex: index,
            fragmentId: binding.fragmentId,
            templateName: template.name,
            templateLength: template.sequence.length,
            productName: `${plan.downstreamName} PCR product`,
            overlapLength: plan.overlapLength,
            forwardTailLength: plan.forwardTailLength,
            reverseTailLength: plan.reverseTailLength,
            ...(plan.forwardAnnealingTm !== undefined ? { forwardAnnealingTm: plan.forwardAnnealingTm } : {}),
            ...(plan.reverseAnnealingTm !== undefined ? { reverseAnnealingTm: plan.reverseAnnealingTm } : {}),
            warnings: [...plan.warnings, ...gibsonPcrPairWarnings(plan.forwardAnnealingTm, plan.reverseAnnealingTm)],
            productLength: product.length,
            forwardPrimer: plan.forwardPrimer,
            reversePrimer: plan.reversePrimer,
          });
        }
        this.previewPcrProducts = recoveredPairs;
        this.previewOwnBases = ownBases;
        this.nativeSavePlans.clear();
        this.buildStep2(previewParent, recoveredFragments, options, onBack);
        this.resetWizardScroll();
        this.focusWorkflowTransition(previewParent, [".molbio-ligation-step-title"]);
      } catch (err) {
        recoveryStatus.setText(`PCR simulation failed: ${formatError(err)}`);
        recoverBtn.disabled = false;
      }
    });
    if (this.recoverAfterOrientationFix || this.autoDesign) {
      this.recoverAfterOrientationFix = false;
      // Finish the current preview render before replacing it with PCR output.
      queueMicrotask(() => {
        if (recoverBtn.isConnected && !previewParent.closest(".is-hidden, [hidden]")) recoverBtn.click();
      });
    }
    designBtn.addEventListener("click", () => {
      design.hidden = !design.hidden;
      designBtn.setAttribute("aria-expanded", String(!design.hidden));
      // Designing oligos is distinct from checking their simulated products.
      // Keep these junctions pending until Preview construct checks overlaps.
      host.querySelectorAll<HTMLElement>(".molbio-ligation-status-badge--pending").forEach((badge) => {
        badge.setText("Primers designed");
      });
      // With the oligos shown, the next step is Preview construct, so the footer says that.
      this.stepFooterRows[1]?.querySelector<HTMLElement>(".molbio-footer-reason")?.setText(
        design.hidden ? "Design overlap primers to create." : "Preview the construct to create.",
      );
      if (!design.hidden) design.scrollIntoView({ block: "nearest" });
    });
  }

  /**
   * The product before Create. Fragments in order with length
   * and source, each join with its overlap, then the bases across each join.
   * Reuses the Golden Gate preview classes so both modals read alike.
   */
  private renderPrimerExports(parent: HTMLElement, pairs: readonly GibsonRecoveredPrimerPair[]): void {
    const copyText = this.clipboardWriter();
    const primers = buildGibsonPrimerLibraryBatch(pairs, this.previewSourceBindings, undefined, pairs[0]?.overlapLength);
    const review = parent.createEl("details", { cls: "molbio-gibson-overlap-design" });
    review.open = primers.length > 0;
    review.createEl("summary", { text: `PCR primers (${primers.length})` });
    if (pairs.length > 0) {
      const ovBp = pairs[0]?.overlapLength;
      review.createDiv({
        cls: "molbio-modal-hint molbio-gibson-primer-legend",
        text: ovBp
          ? `Highlighted 5′ tail adds homology split across opposing primers to form each ${ovBp} bp overlap; plain bases anneal to the template.`
          : "Highlighted 5′ tail adds overlap homology; plain bases anneal to the template.",
      });
    }
    for (const pair of pairs) {
      const group = review.createDiv({ cls: "molbio-gibson-overlap-primer-pair" });
      group.createEl("h5", { text: `F${pair.fragmentIndex + 1} · ${pair.templateName}` });
      for (const warning of new Set(pair.warnings)) group.createDiv({ cls: "molbio-gibson-overlap-warning", text: warning });
      const rows: Array<[string, string, number | undefined, number | undefined]> = [
        ["Forward", pair.forwardPrimer, pair.forwardTailLength, pair.forwardAnnealingTm],
        ["Reverse", pair.reversePrimer, pair.reverseTailLength, pair.reverseAnnealingTm],
      ];
      for (const [name, seq, tailLen, tm] of rows) {
        const line = group.createDiv({ cls: "molbio-gibson-overlap-primer" });
        const safeTail = typeof tailLen === "number" ? Math.max(0, Math.min(seq.length, tailLen)) : 0;
        const annealLen = seq.length - safeTail;
        const partsMeta = safeTail > 0 ? ` · ${safeTail} nt tail + ${annealLen} nt anneal` : ` · ${seq.length} nt`;
        const tmText = typeof tm === "number" && Number.isFinite(tm) ? ` · Tm ${tm.toFixed(1)} °C` : "";
        line.createSpan({ cls: "molbio-gibson-overlap-primer-label", text: `${name}${partsMeta}${tmText}` });
        const copyBtn = line.createEl("button", { text: "Copy", attr: { type: "button", "aria-label": `Copy F${pair.fragmentIndex + 1} ${name} primer` } });
        copyBtn.addEventListener("click", () => void copyText(seq, `${name} primer`));
        const code = line.createEl("code", { cls: "molbio-gibson-overlap-primer-seq" });
        if (safeTail > 0 && safeTail < seq.length) {
          // The label above already reads "N nt tail + M nt anneal"; the colour marks where the tail ends.
          code.createSpan({ cls: "is-tail", text: seq.slice(0, safeTail) });
          code.createSpan({ cls: "is-anneal", text: seq.slice(safeTail) });
        } else {
          code.setText(seq);
        }
      }
    }
    const row = parent.createDiv({ cls: "molbio-import-summary-actions" });
    for (const [label, format] of [["Copy all primers (FASTA)", "fasta"], ["Copy IDT CSV", "idt"]] as const) {
      const button = row.createEl("button", { text: label, attr: { type: "button" } });
      button.addEventListener("click", () => {
        void copyText(formatAssemblyPrimerExport(primers, format), "Assembly primers");
      });
    }
  }

  private renderConstructPreview(parent: HTMLElement, preview: GibsonConstructPreview): void {
    const summary = preview.ok
      ? `Product ${preview.totalLength.toLocaleString()} bp, circular · ${preview.fragments.length} fragments · ${preview.junctions.length} junctions`
      : "Assembly needs changes";
    const ref = (i: number) => `F${i + 1}`;
    const name = (i: number) => preview.fragments[i]?.name ?? ref(i);
    parent.createEl("h4", { text: "Construct preview", cls: "molbio-ligation-section-label" });
    const shell = parent.createDiv({ cls: "molbio-golden-gate-physical-preview molbio-gibson-construct-preview" });
    shell.createDiv({ cls: "molbio-golden-gate-preview-kicker", text: summary, attr: { role: "status" } });
    const track = shell.createDiv({ cls: "molbio-golden-gate-linear-track", attr: { role: "img", "aria-label": summary } });
    const paint = (el: HTMLElement, ok: boolean) => {
      el.addClass(ok ? "molbio-gibson-junction-ok" : "molbio-gibson-junction-fail");
    };
    preview.fragments.forEach((fragment, i) => {
      const segment = track.createDiv({ cls: "molbio-golden-gate-linear-part", text: ref(i) });
      segment.style.flexGrow = String(Math.max(1, fragment.length));
      segment.style.backgroundColor = `color-mix(in srgb, var(--interactive-accent) ${i % 2 ? 14 : 26}%, var(--background-primary))`;
      const junction = preview.junctions[i];
      if (!junction) return;
      const ok = junction.state === "ok";
      const pill = track.createDiv({
        cls: `molbio-golden-gate-linear-junction is-${junction.state}`,
        text: ok ? `${junction.overlapLength} bp` : "✕",
      });
      paint(pill, ok);
    });
    const list = shell.createDiv({ cls: "molbio-golden-gate-preview-part-list" });
    preview.fragments.forEach((fragment, i) => {
      const row = list.createDiv({ cls: "molbio-golden-gate-preview-part-row" });
      row.createSpan({ cls: "molbio-golden-gate-fragment-ref", text: ref(i) });
      // "pUC19, whole note" reads as "pUC19 · whole note" beside its own name.
      const prefix = `${fragment.name}, `;
      const source = fragment.source.startsWith(prefix) ? fragment.source.slice(prefix.length) : fragment.source;
      row.createSpan({ cls: "molbio-golden-gate-preview-part-name", text: source ? `${fragment.name} · ${source}` : fragment.name });
      row.createSpan({
        cls: "molbio-golden-gate-preview-part-coords",
        // Product coordinates first, as the Golden Gate preview lists them.
        // A designed PCR product is longer than its span: its length says what it counts.
        text: `${fragment.start === undefined ? "" : `${fragment.start.toLocaleString()}..${fragment.end?.toLocaleString()} · `}${fragment.length.toLocaleString()} bp${this.previewPcrProducts?.some(product => product.fragmentIndex === i) ? " PCR product" : ""}`,
      });
      // Says what the coordinates count. The stylesheet shows it before them.
      if (fragment.start !== undefined) row.createSpan({ cls: "molbio-gibson-preview-part-place", text: "in product" });
    });
    const joins = shell.createDiv({ cls: "molbio-golden-gate-junction-context-list" });
    for (const junction of preview.junctions) {
      const ok = junction.state === "ok" && junction.overlap.length > 0;
      // Failed-junction reasons already appear in Assembly junctions above.
      if (!ok) continue;
      const row = joins.createDiv({ cls: "molbio-golden-gate-junction-context" });
      row.createSpan({
        cls: "molbio-golden-gate-junction-context-label",
        text: `${name(junction.upstreamIdx)} → ${name(junction.downstreamIdx)}`,
      });
      const sequence = row.createSpan({ cls: "molbio-golden-gate-junction-context-sequence" });
      sequence.createSpan({ cls: "is-flank", text: junction.left });
      paint(sequence.createSpan({ cls: "is-fusion", text: abbreviateGibsonOverlap(junction.overlap) }), true);
      sequence.createSpan({ cls: "is-flank", text: junction.right });
      const facts = [
        `${junction.overlapLength} bp`,
        ...(typeof junction.tm === "number" ? [`Tm ${junction.tm.toFixed(1)}\u00a0°C`] : []),
        ...(junction.cds ? [`${junction.cds.name}: frame ${junction.cds.frameKept ? "kept" : "not kept"}`] : []),
      ];
      row.createSpan({ cls: "molbio-golden-gate-junction-context-coords", text: facts.join(" · ") });
    }
  }

  private buildStep2(
    parent: HTMLElement,
    fragments: AssemblyFragment[],
    options: AssemblyOptions,
    onBack: () => void,
  ): void {
    // The previous preview footer may be docked outside parent. Retire it
    // before rebuilding after Back or PCR recovery, so only one Back remains.
    this.step2GraphicalCleanup?.();
    this.step2GraphicalCleanup = null;
    this.stepFooterRows[1]?.remove();
    this.stepFooterRows[1] = null;
    parent.empty();
    this.createBtn = null;
    this.previewGeneration = (this.previewGeneration ?? 0) + 1;
    const assertInputsCurrent = captureCloningInputGuard(() => this.previewGeneration);
    const previewSources = [...this.previewSourceBindings];
    // Step 2 always holds Create; when it cannot act, it is disabled and the footer says why.
    const blockedCreate = (navRow: HTMLElement, reason: string): void => {
      const hint = navRow.createDiv({ cls: "molbio-footer-reason", text: reason, attr: { id: "molbio-gibson-create-reason" } });
      navRow.prepend(hint);
      navRow.createEl("button", {
        text: "Create construct",
        cls: "molbio-ligation-create-btn mod-cta",
        attr: { type: "button", disabled: "", "aria-describedby": hint.id },
      });
    };
    parent.createEl("h3", {
      text: "Step 2: Preview & Create",
      cls: "molbio-ligation-step-title",
    });

    let guardedFragments = fragments;
    let guardedOptions = options;
    try {
      const guarded = normalizeBridgeAssemblyInput(fragments, options as Record<string, unknown>);
      guardedFragments = guarded.fragments;
      guardedOptions = guarded.options;
    } catch (err) {
      const errEl = parent.createDiv({ cls: "molbio-ligation-error" });
      errEl.createSpan({ text: err instanceof Error ? err.message : String(err) });
      const navRow = parent.createDiv({ cls: "molbio-ligation-nav-row" });
      const backBtn = navRow.createEl("button", { text: "Back", attr: { type: "button" } });
      backBtn.addEventListener("click", onBack);
      blockedCreate(navRow, "Fix the error above to create.");
      this.stepFooterRows[1] = navRow;
      this.dockFooterToFrame(navRow);
      return;
    }

    const provenance = previewSources.map((binding) => ({
      sourceTopology: binding.snapshot?.plasmid.topology,
      isPcrProduct: binding.isPcrProduct === true,
      assemblyRole: binding.assemblyRole,
      wholeSource: binding.selectedRegion.kind === "full-note",
      sourcePrivate: binding.snapshot?.isPrivate === true
        || binding.privacySnapshot?.isPrivate === true
        || binding.privacyTainted === true
        || Boolean(binding.detached && (
          binding.detachedReason !== "custom-sequence-has-no-vault-parent"
          || binding.isPcrProduct
          || binding.isDigestFragment
        )),
      sourceSequence: binding.snapshot?.plasmid.sequence,
      region: binding.selectedRegion,
      orientation: binding.orientation,
    }));
    // Keep the backbone's numbering: its base 1 becomes product base 1. With
    // no backbone chosen or found, the product starts at Fragment 1's first own
    // base, not at the bases that its designed primer adds before it. A chosen
    // backbone that the helper cannot number (a reverse-complemented one, or two
    // fragments both marked Backbone) keeps the numbering it had: this fallback
    // never applies once any fragment has the Backbone role.
    const ownBases = this.previewPcrProducts?.length ? this.previewOwnBases ?? [] : [];
    const origin = gibsonBackboneOrigin(guardedFragments, provenance)
      ?? (gibsonBackboneIndex(guardedFragments, provenance) < 0
        && !provenance.some((source) => source.assemblyRole === "backbone")
        && ownBases[0]?.at
        ? { fragment: 0, base: ownBases[0].at + 1 } : undefined);
    const assemblyOptions = origin ? { ...guardedOptions, origin } : guardedOptions;

    // Run the assembly.
    const result = assembleFragments(guardedFragments, assemblyOptions);
    if (result.ok) this.recoverAfterOrientationFix = false;
    let nativeRun: NativeCloningRun | null = null;
    if (result.ok && result.plasmid) {
      try {
        // Capture the run once for this visible preview. Re-clicking Create
        // must reuse this intent and witness rather than silently generating
        // a second operation after the same preview has been reviewed.
        nativeRun = buildGibsonNativeCloningRun(
          guardedFragments,
          assemblyOptions,
          result,
          previewSources,
          undefined,
          this.previewPcrProducts ?? [],
        );
      } catch (err) {
        const runError = parent.createDiv({ cls: "molbio-ligation-error" });
        runError.createSpan({ text: "✖ Could not persist preview evidence: " });
        runError.createSpan({ text: err instanceof Error ? err.message : String(err) });
      }
    }

    const recoveryPlans = !this.previewPcrProducts && !result.ok && result.junctions.some((junction) => junction.overlapLength === 0 && !junction.detectedOverlapLength)
      ? designGibsonAssemblyPrimerPlan(guardedFragments, designGibsonOverlapPrimers, {
          ...guardedOptions, ...this.designSettings, amplify: this.amplifyFragments,
          existingOverlaps: result.junctions.map(junction => junction.overlapSequence),
        })
      : [];
    const canRecoverWithPrimers = !result.junctions.some((junction) => junction.detectedOverlapLength)
      && (this.amplifyFragments?.some(Boolean) ?? true)
      && recoveryPlans.length === guardedFragments.length && recoveryPlans.length > 0;
    const constructPreview = buildGibsonConstructPreview(
      guardedFragments,
      result,
      previewSources.map((binding, i) => {
        const name = binding.snapshot?.plasmid.name ?? "";
        const region = binding.selectedRegion;
        let source: string;
        if (binding.isPcrProduct || this.previewPcrProducts?.some((pair) => pair.fragmentIndex === i)) {
          source = `${name || "source"}, PCR product`;
        } else if (region.kind === "range") {
          source = `${name || "source"} ${region.start.toLocaleString()}..${region.end.toLocaleString()}`;
        } else if (region.kind === "custom") {
          source = "pasted";
        } else {
          source = `${name ? `${name}, ` : ""}${region.kind === "full-note" ? "whole note" : "derived"}`;
        }
        if (binding.orientation === "reverse-complement") return `${source} · Reverse complement`;
        if (binding.orientation === "forward") return `${source} · Forward`;
        return source;
      }),
      guardedOptions.maxOverlap ?? 50,
    );
    // A designed PCR product leads with bases of its neighbour. Its span in the
    // product is where its own bases sit, so the preview reads like the
    // saved construct.
    constructPreview.fragments.forEach((cell, i) => {
      const own = ownBases[i];
      if (!own || cell.start === undefined) return;
      const total = constructPreview.totalLength;
      if (own.at > 0) cell.start = (cell.start - 1 + own.at) % total + 1;
      cell.end = (cell.start + own.length - 2) % total + 1;
    });
    // Record part coordinates and junction overlaps/Tm for Construct save & saved Graphical view.
    this.lastPreviewSummary = result.ok ? {
      parts: guardedFragments.map((fragment, index) => {
        const binding = previewSources[index];
        const cell = constructPreview.fragments[index];
        const ownLen = ownBases[index]?.length;
        const strand: 1 | -1 = binding?.orientation === "reverse-complement" ? -1 : 1;
        return {
          id: binding?.fragmentId ?? `F${index + 1}`,
          name: fragment.name,
          role: binding?.assemblyRole ?? (index === 0 ? "backbone" : "insert"),
          length: ownLen ?? cell?.length ?? fragment.sequence.length,
          strand,
          ...(cell?.start !== undefined && cell?.end !== undefined ? { productStart: cell.start, productEnd: cell.end } : {}),
          ...(binding?.snapshot?.path ? { sourcePath: binding.snapshot.path } : {}),
        };
      }),
      junctions: result.junctions.map((j, index) => ({
        from: index,
        to: (index + 1) % guardedFragments.length,
        overlap: j.overlapSequence,
        overlapLength: j.overlapLength,
        ...(typeof j.tm === "number" && Number.isFinite(j.tm) ? { tm: Number(j.tm.toFixed(1)) } : {}),
        ok: j.overlapLength > 0,
        kind: "overlap",
      })),
    } : null;
    // The product leads when it can form; a blocker leads when it cannot.
    if (result.ok) {
      this.renderConstructPreview(parent, constructPreview);
      if (result.plasmid?.sequence) {
        const schemeDetails = parent.createEl("details", { cls: "molbio-scheme-mount" });
        schemeDetails.createEl("summary", { text: "Graphical scheme & assembled sequence" });
        let step2Visual: SchemeVisual | undefined;
        let step2Seq: MountedSchemeSequence | undefined;
        schemeDetails.addEventListener("toggle", () => {
          if (!schemeDetails.open || step2Visual) return;
          const step2Pres: SchemePresentation = {
            source: "Recorded parts",
            topology: "circular",
            summary: `${result.plasmid!.length.toLocaleString()} bp circular`,
            items: guardedFragments.map((fragment, index) => {
              const binding = previewSources[index];
              const cell = constructPreview.fragments[index];
              return {
                id: binding?.fragmentId ?? `F${index + 1}`,
                name: fragment.name,
                kind: binding?.assemblyRole ?? (index === 0 ? "backbone" : "insert"),
                length: ownBases[index]?.length ?? cell?.length ?? fragment.sequence.length,
                strand: binding?.orientation === "reverse-complement" ? -1 : 1,
                ...(cell?.start !== undefined && cell?.end !== undefined
                  ? { start: cell.start, end: cell.end, range: `${cell.start.toLocaleString()}–${cell.end.toLocaleString()}` }
                  : {}),
              };
            }),
            links: result.junctions.map((j, index) => ({
              from: index,
              to: (index + 1) % guardedFragments.length,
              status: j.overlapLength > 0 ? "reported" : "warning",
              label: j.overlapLength > 0
                ? `${j.overlapLength} bp${typeof j.tm === "number" && Number.isFinite(j.tm) ? ` · ${j.tm.toFixed(1)} °C` : ""}`
                : "No overlap",
              reason: j.overlapLength > 0
                ? `${j.overlapLength} bp overlap${typeof j.tm === "number" && Number.isFinite(j.tm) ? ` · Tm ${j.tm.toFixed(1)} °C` : ""} (${j.overlapSequence.slice(0, 32)}${j.overlapSequence.length > 32 ? "…" : ""})`
                : "No compatible overlap found.",
              kind: "overlap",
            })),
          };
          step2Visual = new SchemeVisual(schemeDetails, step2Pres);
          const spans = constructPreview.fragments
            .filter((cell): cell is typeof cell & { start: number; end: number } => cell.start !== undefined && cell.end !== undefined)
            .map((cell) => ({ name: cell.name, start: cell.start, end: cell.end }));
          step2Seq = mountSchemeSequence(step2Visual, result.plasmid!.name || "Gibson construct", result.plasmid!.sequence!, spans, spans.length === guardedFragments.length, {
            preserveOrder: true,
            initiallyOpen: true,
          });
          this.step2GraphicalCleanup = () => {
            step2Seq?.destroy();
            step2Visual?.destroy();
          };
        });
      }
    }
    if (result.ok && this.previewPcrProducts?.length) {
      parent.createDiv({
        cls: "molbio-gibson-pcr-preview-summary",
        text: `${this.previewPcrProducts.length} PCR product${this.previewPcrProducts.length === 1 ? "" : "s"} simulated.`,
        attr: { role: "status" },
      });
    }

    // The junction list checks only the listed order, so a second possible
    // product leads it. This warns; a deliberate build still creates. Five
    // lines show; the rest open from "and N more", and the saved run keeps all.
    if (result.ok && result.competingJoins?.length) {
      const joins = result.competingJoins;
      parent.createEl("h4", { text: "More than one product can form", cls: "molbio-ligation-section-label" });
      for (const join of joins.slice(0, 5)) parent.createDiv({ cls: "molbio-gibson-overlap-warning", text: join.message });
      if (joins.length > 5) {
        const more = parent.createEl("details", { cls: "molbio-gibson-overlap-more" });
        more.createEl("summary", { text: `and ${joins.length - 5} more` });
        for (const join of joins.slice(5)) more.createDiv({ cls: "molbio-gibson-overlap-warning", text: join.message });
      }
      parent.createDiv({ cls: "molbio-modal-hint", text: "Give each junction its own overlap sequence to make one product." });
    }

    // ── Junction summary ──────────────────────────────────────────────────────
    parent.createEl("h4", { text: "Assembly junctions (overlap check only)", cls: "molbio-ligation-section-label" });
    const junctionWrap = parent.createDiv({ cls: "molbio-ligation-junctions" });

    for (let i = 0; i < result.junctions.length; i++) {
      const j = result.junctions[i];
      const isCircularization = i === result.junctions.length - 1;
      const row = junctionWrap.createDiv({ cls: "molbio-ligation-junction-row molbio-gibson-junction-row" });

      const hasOverlap = j.overlapLength > 0;
      const awaitingPrimers = !hasOverlap && !j.detectedOverlapLength && canRecoverWithPrimers;
      const badgeText = hasOverlap ? "OK" : awaitingPrimers ? "Needs overlap primers" : "FAIL";
      const badgeCls = hasOverlap
        ? "molbio-ligation-status-badge molbio-ligation-status-badge--ok"
        : awaitingPrimers
          ? "molbio-ligation-status-badge molbio-ligation-status-badge--pending"
          : "molbio-ligation-status-badge molbio-ligation-status-badge--fail";

      // Text badges convey the status without relying on color.
      if (awaitingPrimers) row.addClass("molbio-gibson-junction-row--pending");
      row.createSpan({ text: badgeText, cls: badgeCls });
      const upName = guardedFragments[j.upstreamIdx]?.name ?? `Fragment ${j.upstreamIdx + 1}`;
      const downName = guardedFragments[j.downstreamIdx]?.name ?? `Fragment ${j.downstreamIdx + 1}`;
      const jLabel = isCircularization ? " (circularization)" : "";
      // Label and detail share one text column, so a long line wraps under
      // its own text instead of under the status icon and badge.
      const text = row.createDiv({ cls: "molbio-gibson-junction-text" });
      text.createSpan({
        text: `Junction ${i + 1}${jLabel}: `,
        cls: "molbio-ligation-junction-label",
      });
      if (hasOverlap) {
        // A measured value keeps its label and number on one line when the row wraps; a warning wraps as text.
        const quality: Array<{ text: string; measured: boolean }> = [
          typeof j.tm === "number" ? { text: `Tm ${j.tm.toFixed(1)}\u00a0°C`, measured: true } : null,
          typeof j.gcPercent === "number" ? { text: `GC ${j.gcPercent.toFixed(0)}%`, measured: true } : null,
          ...(j.warnings ?? []).map((warning) => ({ text: warning, measured: false })),
        ].filter((v): v is { text: string; measured: boolean } => !!v);
        text.append(`${upName} → ${downName} — ${j.overhang ? `overhang ${j.overhang.sequence} (${j.overlapLength} nt; ${j.overhang.unique ? "unique" : "reused"}${j.overhang.palindromic ? "; palindromic" : ""})` : `overlap ${j.overlapLength} bp`}`);
        for (const item of quality) {
          text.append(" · ");
          if (item.measured) text.createSpan({ cls: "molbio-gibson-junction-fact", text: item.text });
          else text.append(item.text);
        }
        // Schematic of the overlap so users can SEE the junction's strand
        // geometry (junctions would otherwise be text-only).
        const overlap = j.overlapSequence ?? "";
        if (overlap) {
          const schematic = junctionWrap.createDiv({
            cls: "molbio-ligation-junction-schematic",
            attr: {
              tabindex: "0",
              role: "region",
              "aria-label": `Overlap schematic for ${upName} to ${downName}`,
            },
          });
          // The lower strand reads 3′ to 5′, with one tick per base pair.
          schematic.style.setProperty("--n", String(overlap.length));
          schematic.createDiv({ text: upName, cls: "molbio-gibson-sch-name" });
          const strand = (bases: string, start: string, end: string) => {
            const row = schematic.createDiv({ cls: "molbio-gibson-sch-seq" });
            row.createSpan({ cls: "molbio-gibson-strand-end", text: start });
            row.createSpan({ text: bases });
            row.createSpan({ cls: "molbio-gibson-strand-end", text: end });
          };
          strand(overlap, "5′", "3′");
          schematic.createDiv({ cls: "molbio-gibson-sch-ticks", attr: { "aria-hidden": "true" } });
          strand(complement(overlap), "3′", "5′");
          schematic.createDiv({ text: downName, cls: "molbio-gibson-sch-name" });
        }
      } else {
        text.append(j.detectedOverlapLength
          ? `${upName} → ${downName} — overlap found: ${j.detectedOverlapLength} bp exceeds maximum ${guardedOptions.maxOverlap ?? 50} bp`
          : awaitingPrimers
            ? `${upName} → ${downName}`
            : `${upName} → ${downName} — no overlap found`);
      }
    }

    // Summary error AFTER the junction list so per-junction successes
    // aren't visually drowned by a fatal-summary line printed first.
    if (!result.ok) {
      if (canRecoverWithPrimers) {
        // Each junction's badge says it needs overlap primers; the button below designs them.
        this.renderOverlapPrimerRecovery(junctionWrap, guardedFragments, guardedOptions, parent, onBack, recoveryPlans);
      } else {
        const errEl = junctionWrap.createDiv({ cls: "molbio-ligation-error" });
        errEl.createSpan({ text: "Assembly failed.", cls: "molbio-ligation-icon--fail" });
        // Junction-specific reasons are above. Keep a non-junction refusal
        // (for example an annotation that cannot be remapped) visible too.
        if (result.junctions.every((junction) => junction.overlapLength > 0)) {
          errEl.createSpan({ text: ` ${result.error ?? "Unknown error"}` });
        }
        const hint = result.junctions.some((junction) => junction.detectedOverlapLength)
          ? "Raise Max overlap in Overlap settings."
          : "Check that adjacent fragments share overlapping ends within the Min/Max overlap range.";
        errEl.createDiv({ cls: "molbio-ligation-error-hint", text: hint });
      }
      this.renderConstructPreview(parent, constructPreview);
    }

    // ── Construct summary ─────────────────────────────────────────────────────────────
    for (const warning of result.annotationWarnings ?? []) {
      parent.createDiv({ cls: "molbio-gibson-overlap-warning", text: warning });
    }
    if (result.ok && result.plasmid) {
      parent.createEl("h4", { text: "New construct", cls: "molbio-ligation-section-label" });
      const infoWrap = parent.createDiv({ cls: "molbio-ligation-info" });
      infoWrap.createEl("p", {
        text: `Length: ${result.plasmid.length.toLocaleString()} bp (circular)`,
      });
      infoWrap.createEl("p", {
        text: `Features: ${result.plasmid.features.length} (remapped from source fragments)`,
      });
      infoWrap.createEl("p", {
        text: `Fragments assembled: ${guardedFragments.length}`,
      });
    }

    if (result.ok && result.expressionWarnings?.length) {
      parent.createEl("h4", { text: "Expression warnings", cls: "molbio-ligation-section-label" });
      for (const warning of result.expressionWarnings) {
        const row = parent.createDiv({ cls: "molbio-gibson-overlap-warning" });
        row.createEl("p", { text: warning.message });
        if (warning.kind === "antisense") {
          const fix = row.createEl("button", {
            text: `Reverse complement fragment ${warning.fragmentIndex + 1}`,
            attr: { type: "button" },
          });
          fix.addEventListener("click", () => {
            this.recoverAfterOrientationFix = true;
            onBack();
            const control = this.contentEl.querySelectorAll<HTMLInputElement>("input[data-gibson-reverse-complement]")[warning.fragmentIndex];
            control?.click();
            this.previewBtn?.click();
          });
        }
      }
    }

    // ── Name input ────────────────────────────────────────────────────────────
    const nameRow = parent.createDiv({ cls: "molbio-ligation-row molbio-gibson-output-name-row" });
    const constructNameId = "molbio-gibson-construct-name";
    nameRow.createEl("label", {
      text: "Name",
      cls: "molbio-ligation-label",
      attr: { for: constructNameId },
    });
    const defaultName = defaultGibsonConstructName(guardedFragments, provenance);
    const nameInput = nameRow.createEl("input", {
      cls: "molbio-ligation-name-input",
      attr: {
        id: constructNameId,
        name: "gibson-construct-name",
        "aria-label": "Construct name",
        type: "text",
        autocomplete: "off",
        placeholder: defaultName,
      },
    });
    nameInput.value = this.typedConstructName ?? defaultName;
    nameInput.disabled = !result.ok;
    const primerSourcePath = previewSources.find((binding) => binding.snapshot)?.snapshot?.path;
    const pathHint = parent.createDiv({ cls: "molbio-modal-hint" });
    const showPath = () => pathHint.setText(`Saves to: ${generatedOutputName(this.app, nameInput.value.trim() || defaultName, {
      fallback: "gibson-assembly", displayMax: 34, fileStemMax: 48, folder: generatedOutputFolder(this.app, primerSourcePath),
    }).filePath}`);
    if (result.ok) showPath();
    nameInput.addEventListener("input", () => {
      showPath();
      this.typedConstructName = nameInput.value.trim() ? nameInput.value : null;
    });

    const primerDestination = this.previewPcrProducts?.length
      ? captureGibsonPrimerDestination(this.app, primerSourcePath) : null;
    // Keep a failed asynchronous preview read handled even before Create.
    void primerDestination?.catch(() => {});
    if (this.previewPcrProducts?.length) {
      this.renderPrimerExports(parent, this.previewPcrProducts);
      const label = parent.createEl("label", { cls: "molbio-gibson-save-primers-toggle" });
      const save = label.createEl("input", { attr: { type: "checkbox" } });
      save.checked = this.saveDesignedPrimers !== false;
      label.append(` Save primers to ${gibsonPrimerLibraryPath(this.app, primerSourcePath)}`);
      save.addEventListener("change", () => {
        this.saveDesignedPrimers = save.checked;
        this.createBtn?.setText(save.checked ? "Create construct and save primers" : "Create construct");
      });
    }

    // ── Navigation + create ────────────────────────────────────────────────────
    const navRow = parent.createDiv({ cls: "molbio-ligation-nav-row" });
    navRow.createEl("button", { text: "Back", attr: { type: "button" } }).addEventListener("click", onBack);

    if (result.ok && nativeRun) {
      const createBtn = navRow.createEl("button", {
        text: this.previewPcrProducts?.length && this.saveDesignedPrimers !== false ? "Create construct and save primers" : "Create construct",
        cls: "molbio-ligation-create-btn mod-cta",
        attr: { type: "button" },
      });
      createBtn.addEventListener("click", () => {
        void withBusyButton(createBtn, "Creating construct…", () =>
          this.createConstruct(
            guardedFragments,
            guardedOptions,
            nameInput.value.trim() || nameInput.placeholder,
            previewSources,
            nativeRun,
            this.saveDesignedPrimers !== false ? primerDestination : null,
            assertInputsCurrent,
          ),
        );
      });
      this.createBtn = createBtn;
    } else {
      blockedCreate(navRow, result.ok ? "The preview could not be recorded; go back and preview again."
        : canRecoverWithPrimers ? "Design overlap primers to create."
          : result.junctions.some((junction) => junction.detectedOverlapLength) ? "Raise Max overlap to create."
            : result.junctions.every((junction) => junction.overlapLength > 0) ? "Fix the error above to create."
              : "Fragment ends must overlap to create.");
    }
    this.stepFooterRows[1] = navRow;
    this.dockFooterToFrame(navRow);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Create the construct note
  // ──────────────────────────────────────────────────────────────────────────

  private async createConstruct(
    fragments: AssemblyFragment[],
    options: AssemblyOptions,
    outputName: string,
    previewSources: readonly GibsonFragmentSourceBinding[],
    nativeRun: NativeCloningRun,
    primerDestination: Promise<GibsonPrimerDestination> | null = null,
    assertInputsCurrent = captureCloningInputGuard(() => this.previewGeneration),
  ): Promise<void> {
    let guardedFragments = fragments;
    let guardedOptions = options;
    try {
      const guarded = normalizeBridgeAssemblyInput(fragments, options as Record<string, unknown>);
      guardedFragments = guarded.fragments;
      guardedOptions = guarded.options;
    } catch (err) {
      notify.error("Build assembly", err);
      if (this.createBtn) this.createBtn.disabled = false;
      return;
    }

    let capturedProduct: Plasmid;
    try {
      capturedProduct = capturedGibsonProduct(nativeRun);
    } catch (err) {
      notify.error("Build assembly", err);
      if (this.createBtn) this.createBtn.disabled = false;
      return;
    }

    const assemblyMode = guardedOptions.mode ?? "gibson";
    const recoveredPrimerPairs = [...(this.previewPcrProducts ?? [])];
    let destination: GibsonPrimerDestination | null = null;
    try {
      if (recoveredPrimerPairs.length > 0 && this.saveDesignedPrimers !== false) {
        if (!primerDestination) throw new Error("The primer destination was not captured. Refresh the preview before creating the construct.");
        destination = await primerDestination;
        await assertGibsonPrimerDestinationCurrent(this.app, destination);
      }
    } catch (err) {
      notify.error("Build assembly", err);
      return;
    }
    const primerLibraryPath = destination?.path ?? "";
    // `previewSourceBindings` is keyed by internal fragment id rather than a
    // display name. Same-named notes and renamed fragments cannot reassign a
    // biological parent between preview and create.
    const gibsonSavePlan = prepareGibsonConstructSavePlan(
      capturedProduct,
      assemblyMode,
      guardedFragments.length,
      previewSources,
      localDate(),
      recoveredPrimerPairs,
      primerLibraryPath,
      destination?.primers,
      this.lastPreviewSummary ?? undefined,
    );
    try {
      let savedProduct: Plasmid | null = null;
      const plans = this.nativeSavePlans ?? (this.nativeSavePlans = new Map());
      let savePlan = plans.get(nativeRun.runId);
      if (!savePlan) {
        savePlan = prepareNativeCloningSavePlan(
          nativeRun,
          outputName,
          {
            fallback: `${guardedOptions.mode ?? "gibson"}-assembly`,
            displayMax: 34,
            fileStemMax: 48,
            folder: generatedOutputFolder(this.app, gibsonSavePlan.validationSnapshots[0]?.path),
          },
          gibsonSavePlan.validationSnapshots,
          ({ naming, frontmatter, recordSection }) => {
            const planOutput = gibsonSavePlan.build(naming);
            savedProduct = planOutput.product;
            return mergeNativeFrontmatter(
              planOutput.body,
              plasmidAliasFrontmatter(this.app, naming.filePath, planOutput.product.name, frontmatter),
            ) + `\n${recordSection}`;
          },
        );
        plans.set(nativeRun.runId, savePlan);
      }
      if (gibsonSavePlan.privacyValidationSnapshots.length > 0) {
        await assertVaultPlasmidSourcesCurrent(this.app, gibsonSavePlan.privacyValidationSnapshots);
      }
      if (destination) await assertGibsonPrimerDestinationCurrent(this.app, destination);
      const { file: createdFile, naming, reused } = await createOrReuseNativeCloningOutput(this.app, savePlan, assertInputsCurrent);
      const completedProduct = savedProduct ?? {
        ...capturedProduct,
        id: nativeRun.outputPlasmidId,
        name: outputIdentityName(naming),
      };
      if (destination && recoveredPrimerPairs.length > 0) {
        try {
          const primerBatch = buildGibsonPrimerLibraryBatch(recoveredPrimerPairs, previewSources, undefined, recoveredPrimerPairs[0]?.overlapLength, destination?.primers);
          const summary = await appendGibsonPrimers(this.app, primerBatch, primerLibraryPath, destination?.file, destination?.revision);
          // Retries of this same successful run may accept its own primer write.
          if (destination) Object.assign(destination, await captureGibsonPrimerDestination(this.app, destination.sourcePath));
          notify.ok(gibsonPrimerSaveMessage(summary, primerLibraryPath));
        } catch (err) {
          notify.warn(
            `Created "${naming.displayName}", but its Gibson primers were not saved to ${primerLibraryPath}. Refresh the preview after checking the library, then retry Create construct. ${formatError(err)}`,
          );
          return;
        }
      }
      const parentSuffix = gibsonSavePlan.parentPaths.length > 0
        ? ` · Assembled from ${gibsonSavePlan.parentPaths.length} parent note${gibsonSavePlan.parentPaths.length === 1 ? "" : "s"}`
        : "";
      notify.ok(`${reused ? "Reused" : "Created"} "${naming.displayName}" (${completedProduct.length.toLocaleString()} bp) → ${naming.filePath}${parentSuffix}`);

      let createdTFile: TFile | null = null;
      if (createdFile instanceof TFile) {
        createdTFile = createdFile;
        if (!reused) {
          try {
            const activityPersisted = await logActivity(this.app, createdFile, "assembly",
              `${assemblyMode} ${guardedFragments.length} fragments → ${naming.displayName} (${completedProduct.length.toLocaleString()} bp)`,
              "user",
              {
                operationId: assemblyMode,
                ...(gibsonSavePlan.parentIds.length > 0 ? { parentNoteIds: [...gibsonSavePlan.parentIds] } : {}),
                parentPaths: [...gibsonSavePlan.parentPaths],
                sourceRevisions: gibsonSavePlan.validationSnapshots.map((snapshot) => captureResultSourceRevision(snapshot.path, snapshot.plasmid)),
                outputNotePath: naming.filePath,
                resultStatus: "succeeded",
                displayName: naming.displayName,
                fullOutputName: naming.provenanceName,
                outputFileStem: naming.fileStem,
              });
            if (!activityPersisted) {
              console.warn("MolBio: Gibson activity log did not persist", { path: naming.filePath, runId: nativeRun.runId });
              notify.warn(`Created "${naming.displayName}", but its activity log did not persist.`);
            }
          } catch (err) {
            console.warn("MolBio: failed to log Gibson activity", err);
            notify.warn(`Created "${naming.displayName}", but its activity log could not be saved.`);
          }
          try {
            await syncPlasmidMetadata(this.app, createdFile, completedProduct);
          } catch (err) {
            console.warn("MolBio: failed to sync assembly metadata", err);
            notify.warn(`Created "${naming.displayName}", but its computed metadata could not be refreshed.`);
          }
          try {
            await savePlan.markPostSaveState(this.app, createdFile);
          } catch (err) {
            console.warn("MolBio: could not mark Gibson native output post-save state", err);
            notify.warn(`Created "${naming.displayName}", but it changed during post-save enrichment. Review it before retrying.`);
          }
        }
        await openCloningProduct(this.app, createdFile);
      }

      // Successful create — the typed assembly setup achieved its
      // goal, so the recovery draft is no longer worth keeping. Clear
      // here (not on this.close()) because Esc-close still has to
      // preserve the draft.
      this.clearDraftState();

      // Render the verify-construct handoff footer instead of
      // closing immediately. Gives the user a one-click on-ramp to the
      // 3 most common next steps (verify primers, diagnostic digest, or
      // import a Sanger trace to confirm the build).
      if (createdTFile) {
        this.renderVerifySuccessFooter(createdTFile, completedProduct, naming.displayName);
      } else {
        this.close();
      }
    } catch (err) {
      notify.error("Create note", err);
    }
  }

  /**
   * Replace the modal body with a "Construct created"
   * success panel. Offers 3 verify-this-construct handoffs (primer design,
   * diagnostic digest, Sanger import) plus a plain Done button.
   *
   * Mounted only on the success path so layout doesn't jump for users
   * who never reach it. Reuses the shared `molbio-pcr-handoff-btn`
   * class so styling matches other cross-workflow handoffs.
   */
  private renderVerifySuccessFooter(
    createdFile: TFile,
    createdPlasmid: Plasmid,
    displayName: string,
  ): void {
    const { contentEl } = this;
    // Docked wizard actions live outside contentEl. Retire them on success
    // so a later click cannot create another construct from the old preview.
    for (const footer of this.stepFooterRows) footer?.remove();
    this.stepFooterRows = [null, null];
    // The success panel is its own screen: it sizes to its content instead of
    // keeping the height the steps held or the user dragged.
    releaseStepHeight(this, { userHeight: true });
    contentEl.empty();
    contentEl.addClass("molbio-gibson-success");
    // The sources may have changed since the dialog opened on one plasmid.
    if (this.titleEl) {
      setModalTitleHeading(this.titleEl, "Gibson assembly");
      this.titleEl.setAttribute("data-full-text", "Gibson assembly");
    }

    const panel = contentEl.createDiv({ cls: "molbio-cloning-verify-footer" });
    panel.createEl("h3", { text: "Construct created" });
    panel.createEl("p", { text: displayName, cls: "molbio-modal-hint" });

    const actionsRow = panel.createDiv({ cls: "molbio-import-summary-actions" });

    const primerBtn = actionsRow.createEl("button", {
      cls: "molbio-pcr-handoff-btn",
      text: "Design verification primers",
      attr: { type: "button", "aria-label": "Design verification primers: Open primer-design modal preloaded with the new construct" },
    });
    primerBtn.addEventListener("click", () => {
      this.closeNow();
      new PrimerDesignModal({ app: this.app, plasmid: createdPlasmid, file: createdFile }).open();
    });

    const digestBtn = actionsRow.createEl("button", {
      cls: "molbio-pcr-handoff-btn",
      text: "Simulate diagnostic digest",
      attr: { type: "button", "aria-label": "Simulate diagnostic digest: Open restriction-digest modal preloaded with the new construct" },
    });
    digestBtn.addEventListener("click", () => {
      this.closeNow();
      new DigestModal({ app: this.app, plasmid: createdPlasmid, file: createdFile }).open();
    });

    const sangerBtn = actionsRow.createEl("button", {
      cls: "molbio-pcr-handoff-btn",
      text: "Import Sanger trace",
      attr: { type: "button", "aria-label": "Import Sanger trace: Open the Sanger trace import modal" },
    });
    sangerBtn.addEventListener("click", () => {
      this.closeNow();
      // Pass the just-created construct so the trace note is
      // tagged for comparison against this plasmid.
      new ImportAb1Modal({ app: this.app, sourcePlasmid: createdFile }).open();
    });

    const closeRow = panel.createDiv({ cls: "molbio-gibson-nav-row" });
    const doneBtn = closeRow.createEl("button", {
      text: "Done",
      attr: { type: "button" },
    });
    doneBtn.addEventListener("click", () => this.close());
    setTimeout(() => doneBtn.focus(), 0);
  }
}
