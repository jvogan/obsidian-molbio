import { viewAction } from "./view-action";
import { MULTIPART_OMISSION } from "../plasmid/multipart-guard";
/**
 * pcr-modal.ts — Virtual PCR simulation modal.
 *
 * Opens when the user runs `MolBio: Simulate PCR`. The modal lets the user:
 *   1. Select a template plasmid from the vault
 *   2. Enter a forward and reverse primer (5'→3')
 *   3. Optionally allow mismatches (0–3) inside the 3' annealing region;
 *      5' tails (restriction sites, overlaps) are carried into the product
 *   4. Run the simulation and browse products
 *
 * Each product row shows: size, Tm (fwd/rev), GC%, template coordinates.
 * Clicking a row expands a detail panel with the full sequence, features,
 * and action buttons (Copy sequence, Create note).
 */

import { App, TFile, setIcon } from "obsidian";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "../util/local-date.ts";
import { MolBioModal } from "./molbio-modal";
import { resolveActivePlasmidFile, resolveActiveWorkbenchSelectionContext } from "./active-plasmid-file";
import { findPcrPrimerBindings, pcrProductSites, simulatePcr, type PcrInput, type PcrPrimerBinding, type PcrPrimerSite, type PcrProduct, type PcrProductSites, type PcrSpan } from "../plasmid/pcr";
import { plasmidAliasFrontmatter } from "./plasmid-note-aliases";
import { logActivity } from "./activity-log";
import { captureResultSourceRevision, computeTemplateBasesRevision } from "../result-source-revision";
import { loadVaultPlasmids, type VaultPlasmid } from "../vault-utils";
import { LigationModal } from "./ligation-modal";
import { GibsonAssemblyModal } from "./gibson-assembly-modal";
import { featureSequence, gcContent } from "../plasmid/bio";
import {
  PRIMER_TM_METHOD,
  tmNearestNeighbor,
  selfDimerDeltaG,
  hairpinDeltaG,
  MAX_LIVE_PRIMER_STRUCTURE_LENGTH,
  primerPairRowWarnings,
  type PrimerPair,
} from "../plasmid/primer";
import { designPcrEndpointPrimers, restrictionSiteTail, suggestedPcrPrimerName, suggestedPcrProductName, primerTargetForRange } from "../plasmid/primer-tails";
import { findActivePrimerLibraryFile, rememberPrimerLibrary } from "../primer-library-file";
import { parsePrimerLibrary, type LibraryPrimer } from "../plasmid/primer-library";
import { COMMON_ENZYMES } from "../plasmid/restrict";
import type { Plasmid, Feature } from "../plasmid/types";
import { CreatePlasmidModal } from "./create-plasmid-modal";
import { SaveToLibraryDialog, type PrimerSaveSource } from "./primer-library-modal";
import { clearObsidianTooltips, createActionButton } from "./ui-utils";
import { setButtonDisabledReason } from "./ui-utils";
import { attachFuzzySourcePicker, type FuzzySourcePicker } from "./fuzzy-source-picker";
import { anchorModalTop } from "./modal-layout-stability";
import { syncPlasmidMetadata } from "./dataview-sync";
import { generatedOutputName, generatedOutputFolder, outputIdentityName } from "../vault-names";
import { MAX_BRIDGE_PCR_MISMATCHES, normalizeBridgePcrInput } from "../bridge-analysis-limits";
import { afterFirstPaint, withBusyButton } from "./modal-utils";
import { goldenGatePcrInsert, openGoldenGateInsert } from "./ligation-preload";
import { getMolBioPlugin } from "../plugin-id";
import { POLYMERASE_PRESETS, polymerasePreset, pcrCyclingEstimate, PRIMER_DG_WARNING, type PolymerasePreset } from "../plasmid/primer";
import { renderModalFooter } from "./modal-footer-actions";
import { formatError, notify } from "../util/notify";
import {
  cancelAndClearDraft,
  createDraftSessionId,
  createFormDraft,
  debouncedSave,
  formatDraftAge,
  type DebouncedDraftWriter,
  type FormDraftLoadResult,
  type FormDraftStorage,
} from "../util/form-draft";
import {
  captureCloningInputGuard,
  captureVaultPlasmidSource,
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
  type NativeCloningSaveResult,
} from "./native-cloning-save";
import {
  isPcrSourceEligible,
  pcrSourceOptionLabel,
  pickPcrSourceIndex,
  pickPcrSuggestedSourceIndex,
  pcrSourceIndexFromSelectValue,
} from "./pcr-source-readiness";

/** Drafts are latest-wins (see `createFormDraft`): the draft notice says so. */
const DRAFT_REPLACED_NOTE = "New work replaces this draft.";

const primerLibraryTm = (sequence: string) => /^[ACGT]+$/.test(sequence) ? parseFloat(tmNearestNeighbor(sequence).toFixed(1)) : undefined;
const primerLibraryGc = (sequence: string) => /^[ACGT]+$/.test(sequence) ? parseFloat(gcContent(sequence).toFixed(1)) : undefined;

export function buildPcrNativeCloningRun(
  product: PcrProduct,
  productIndex: number,
  sourceSnapshot: VaultPlasmidSourceSnapshot,
  input: PcrInput,
  sourceName: string,
  primers: Partial<Record<"forward" | "reverse", { name: string; path: string }>> = {},
): NativeCloningRun {
  const primerLabel = (primer?: { name: string; path: string }) =>
    primer ? ` — ${primer.name} ([[${primer.path}]])` : "";
  const primerSites = pcrProductSites(product, input.forwardPrimer.length, input.reversePrimer.length, input.template.length);
  return buildNativeCloningRun({
    operation: "pcr",
    sources: [{ role: "template", snapshot: sourceSnapshot }],
    parameters: {
      forwardPrimer: input.forwardPrimer,
      reversePrimer: input.reversePrimer,
      maxMismatches: input.maxMismatches ?? 0,
      productIndex: productIndex + 1,
      templateTopology: input.template.topology,
    },
    result: {
      sequence: product.sequence,
      length: product.length,
      templateStart: product.templateStart,
      templateEnd: product.templateEnd,
      forwardTm: product.forwardTm,
      reverseTm: product.reverseTm,
      gcPercent: product.gcPercent,
      ...(primerSites ? { primerSites } : {}),
      features: product.features.map((feature) => ({ ...feature })),
    },
    report: {
      operationName: "pcr",
      ...(input.template.multipart?.features.length ? { warnings: [MULTIPART_OMISSION] } : {}),
      status: "succeeded",
      summary: `PCR product ${productIndex + 1}: ${product.length.toLocaleString()} bp from ${sourceName}.`,
      source: "Native PCR simulation",
      by: "user",
      subject: {
        name: sourceName,
        type: "plasmid",
        ...(sourceSnapshot.id ? { id: sourceSnapshot.id } : {}),
        path: sourceSnapshot.path,
      },
      inputs: [
        { label: "Template path", value: sourceSnapshot.path },
        { label: "Template revision", value: sourceSnapshot.revision },
        { label: "Forward primer" + primerLabel(primers.forward), value: input.forwardPrimer },
        { label: "Reverse primer" + primerLabel(primers.reverse), value: input.reversePrimer },
        { label: "Allowed mismatches", value: input.maxMismatches ?? 0 },
      ],
      outputs: [
        { label: "PCR product", value: productIndex + 1 },
        { label: "Length", value: product.length, unit: "bp" },
        { label: "Template span", value: `${product.templateStart}..${product.templateEnd}` },
        { label: "Feature carryover", value: product.features.length },
      ],
      review: {
        outputLength: product.length,
        provenance: "native-pcr",
        nextActions: ["Review primer binding and product sequence before downstream cloning."],
      },
    },
  });
}

// ────────────────────────────────────────────────────────────────────────────
// Where the primers sit: one record, shown in the result and written to the note
// ────────────────────────────────────────────────────────────────────────────

/** The sites the reviewed run recorded; null for a run that carries none. */
function pcrSitesOf(run: Pick<NativeCloningRun, "result"> | undefined): PcrProductSites | null {
  return (run?.result?.primerSites as PcrProductSites | undefined) ?? null;
}

const siteSpan = (span: PcrSpan): string => `${span.start}..${span.end}`;
const siteStrand = (site: PcrPrimerSite): string => (site.strand > 0 ? "+" : "\u2212");
const siteTailLength = (span: PcrSpan): number => span.end - span.start + 1;

/** The product sequence in 60-base lines, with each 5' tail tinted apart from the bases that bind. */
function renderProductSequence(pre: HTMLElement, sequence: string, sites: PcrProductSites | null): void {
  const tails = [sites?.forward.tail, sites?.reverse.tail].filter((tail): tail is PcrSpan => !!tail);
  if (tails.length === 0) {
    pre.setText((sequence.match(/.{1,60}/g) ?? []).join("\n"));
    return;
  }
  let run = "";
  let runIsTail = false;
  const flush = (): void => {
    if (run) {
      if (runIsTail) pre.createSpan({ cls: "molbio-pcr-seq-tail", text: run });
      else pre.appendChild(pre.ownerDocument.createTextNode(run));
    }
    run = "";
  };
  for (let i = 0; i < sequence.length; i++) {
    const inTail = tails.some((tail) => i >= tail.start - 1 && i < tail.end);
    if (inTail !== runIsTail) {
      flush();
      runIsTail = inTail;
    }
    run += (i > 0 && i % 60 === 0 ? "\n" : "") + sequence[i];
  }
  flush();
}

/** One row per primer: where it binds the template, and where its tail sits in the product. */
function renderPrimerSites(parent: HTMLElement, sites: PcrProductSites): void {
  const table = parent.createEl("table", { cls: "molbio-pcr-feature-table molbio-pcr-site-table" });
  table.createEl("caption", { cls: "molbio-sr-only", text: "Where each primer binds" });
  const head = table.createEl("thead").createEl("tr");
  // each head says in the app's hover label what the column holds (no native title).
  const columnHelp: Record<string, string> = {
    "Primer": "Primer: which of the two primers this row describes.",
    "Binds template": "Binds template: the template positions this primer anneals to.",
    "Strand": "Strand: + when the primer reads along the template's top strand, \u2212 when it reads along the bottom strand.",
    "5' tail in product": "5' tail in product: bases at the primer's 5' end that do not bind the template but are copied into the product.",
  };
  for (const column of ["Primer", "Binds template", "Strand", "5' tail in product"]) {
    head.createEl("th", { text: column, attr: { "aria-label": columnHelp[column] } });
  }
  const body = table.createEl("tbody");
  for (const [label, site] of [["Forward", sites.forward], ["Reverse", sites.reverse]] as const) {
    const row = body.createEl("tr");
    row.createEl("td", { text: label });
    row.createEl("td", { text: siteSpan(site.binds) });
    row.createEl("td", { text: siteStrand(site) });
    const tail = row.createEl("td");
    if (site.tail) {
      tail.createSpan({ cls: "molbio-pcr-seq-tail", text: siteSpan(site.tail) });
      tail.appendChild(tail.ownerDocument.createTextNode(` ${siteTailLength(site.tail)} nt`));
    } else {
      tail.setText("none");
    }
  }
}

/** The note's account of the same sites, for the paragraph under "Derived from". */
function pcrPrimerSiteNote(sites: PcrProductSites): string {
  const line = (label: string, site: PcrPrimerSite): string => `- ${label} primer binds the template at ${siteSpan(site.binds)} (${siteStrand(site)} strand); `
    + (site.tail ? `its 5' tail is product ${siteSpan(site.tail)} (${siteTailLength(site.tail)} nt).` : "it has no 5' tail.");
  return ["Primer binding:", line("Forward", sites.forward), line("Reverse", sites.reverse)].join("\n");
}

// ────────────────────────────────────────────────────────────────────────────
// PCR draft persistence (TransientFormDraft)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Snapshot of the PCR form persisted to localStorage on every input
 * change. Restored from the "Restore previous PCR setup?" banner when
 * the user reopens the modal for the same template plasmid. Create note
 * retains saved primer identities; other completed drafts are cleared.
 *
 * `templatePath` is captured with the draft; the per-plasmid key (see
 * {@link draftKeyForPlasmid}) makes the slot single-tenant.
 */
interface PcrFormState {
  version: 1;
  templatePath: string;
  fwdPrimerValue: string;
  revPrimerValue: string;
  maxMismatchesValue: number;
  savedPrimers?: Partial<Record<"forward" | "reverse", LibraryPrimer & { path: string }>>;
}

/** Build the per-plasmid draft key. Vault-namespacing is applied by
 *  {@link createFormDraft}, so this only needs to identify the slot
 *  within a single vault. */
function pcrDraftKeyForPlasmid(plasmidPath: string): string {
  return `molbio.draft.pcr.${plasmidPath || "__no_template__"}`;
}

// ────────────────────────────────────────────────────────────────────────────
// PcrModal options (preload interface — used by SDM → PCR handoff and any
// caller that wants to seed the primer inputs without reaching into
// private fields)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Optional pair of primer sequences to seed the forward / reverse inputs
 * when the modal opens. The async vault load won't clobber these — the modal
 * applies them after `availablePlasmids` resolves so the prefill survives
 * the race window. `name` is an optional label only (currently unused, so
 * callers may pass any descriptive string or omit it).
 */
export interface PreloadedPrimerPair {
  fwd: string;
  rev: string;
  name?: string;
  targetName?: string;
}

export interface PcrModalOptions {
  /** Pre-seed the forward + reverse primer inputs. */
  preloadedPrimerPair?: PreloadedPrimerPair;
  polymerase?: PolymerasePreset;
  /**
   * Suggest a template plasmid to pre-select once the vault load completes.
   * The dropdown accepts this only when its exact vault-relative path is
   * present in `availablePlasmids`; a basename match could select a different
   * same-named note and silently run PCR against the wrong source.
   */
  suggestedTemplate?: TFile;
  /**
   * Open the inline primer designer once the template loads. Its target
   * defaults to the Workbench feature or range selection, so PCR started from
   * a selection is one click from a primer pair for exactly that region.
   */
  openDesignPicker?: boolean;
}

// ────────────────────────────────────────────────────────────────────────────
// PcrModal
// ────────────────────────────────────────────────────────────────────────────

/**
 * Render a per-primer status row showing length, GC%, Tm, and any concerning
 * self-dimer / hairpin thermodynamics. Drives the live feedback under each
 * primer input so users see Tm before running the full simulation.
 */
function renderPrimerStatus(value: string, statusEl: HTMLElement, template: Plasmid | null, direction: "forward" | "reverse", maxMismatches: number): void {
  statusEl.empty();
  const seq = value.trim().toUpperCase();
  if (!seq) return;

  const len = seq.length;
  const onlyACGT = /^[ACGT]+$/.test(seq);
  // With a 5' tail, only the annealing region has to sit in the usual
  // 16–32 nt window; the site with the longest annealing region is the one
  // that primes.
  const binding = /^[ACGTRYSWKMBDHVN]+$/.test(seq) && template
    ? findPcrPrimerBindings(template, seq, direction, maxMismatches)
      .reduce<PcrPrimerBinding | undefined>((best, hit) => (!best || hit.annealing.length > best.annealing.length ? hit : best), undefined)
    : undefined;
  const annealingLen = binding?.annealing.length ?? len;
  const lenChip = statusEl.createSpan({ cls: "molbio-pcr-primer-stat", text: `${len} nt` });
  if (annealingLen < 16 || annealingLen > 32) {
    lenChip.addClass("is-warn");
    // Say why it is amber: the annealing region is outside 16 to 32 nt. With a
    // tail the total length is not what is short, so name the part that anneals.
    lenChip.textContent = `${len} nt, ${binding?.tail ? "annealing part " : ""}${annealingLen < 16 ? "short" : "long"}`;
  }

  if (binding?.tail) statusEl.createSpan({ cls: "molbio-pcr-primer-stat", text: `5' tail ${binding.tail.length} nt` });
  const annealing = binding?.annealing ?? seq;
  if (!/^[ACGT]+$/.test(annealing)) {
    statusEl.createSpan({
      cls: "molbio-pcr-primer-stat is-warn",
      text: "Annealing region has ambiguous bases — Tm not computed",
    });
  } else try {
    const tm = tmNearestNeighbor(binding?.annealing ?? seq);
    const tmChip = statusEl.createSpan({
      cls: "molbio-pcr-primer-stat",
      text: `${binding?.tail ? "Annealing Tm" : "Tm"} ${tm.toFixed(1)} °C`,
    });
    if (tm < 50 || tm > 72) {
      tmChip.addClass("is-warn");
      tmChip.textContent += tm < 50 ? ", low" : ", high";
    }
  } catch {
    /* < 2 nt; lenChip already flagged */
  }

  if (binding?.tail && /^[ACGT]+$/.test(annealing)) {
    statusEl.createSpan({ cls: "molbio-pcr-primer-stat", text: `Annealing GC ${gcContent(annealing).toFixed(1)}%` });
  }
  if (!onlyACGT) {
    statusEl.createSpan({ cls: "molbio-pcr-primer-stat", text: "Full primer GC and structure not computed for ambiguous bases" });
    return;
  }

  const gc = gcContent(seq);
  const gcChip = statusEl.createSpan({
    cls: "molbio-pcr-primer-stat",
    // Without a tail the whole primer is the annealing region: plain "GC".
    text: `${binding?.tail ? "Full GC" : "GC"} ${gc.toFixed(1)}%`,
  });
  if (gc < 40 || gc > 65) {
    gcChip.addClass("is-warn");
    gcChip.textContent += gc < 40 ? ", low" : ", high";
  }

  if (len > MAX_LIVE_PRIMER_STRUCTURE_LENGTH) {
    statusEl.createSpan({
      cls: "molbio-pcr-primer-stat",
      text: `Structure checks run for primers up to ${MAX_LIVE_PRIMER_STRUCTURE_LENGTH} nt`,
    });
    return;
  }

  // Only surface thermodynamic warnings when they cross concerning thresholds
  // — a quiet primer status row keeps the modal calm. Self-dimer ΔG below
  // -9 kcal/mol and hairpin ΔG below -3 kcal/mol are the conventional alarms.
  const dimerDG = selfDimerDeltaG(seq);
  if (dimerDG <= PRIMER_DG_WARNING.selfDimer) {
    statusEl.createSpan({
      cls: "molbio-pcr-primer-stat is-warn",
      text: `dimer ΔG ${dimerDG.toFixed(1)}`,
      attr: { "aria-description": "Strong self-dimer may reduce yield", "data-full-text": "Strong self-dimer (ΔG <= -9 kcal/mol) may reduce yield" },
    });
  }
  const hairpinDG = hairpinDeltaG(seq);
  if (hairpinDG <= PRIMER_DG_WARNING.hairpin) {
    statusEl.createSpan({
      cls: "molbio-pcr-primer-stat is-warn",
      text: `hairpin ΔG ${hairpinDG.toFixed(1)}`,
      attr: { "aria-description": "Stable hairpin may reduce yield", "data-full-text": "Stable hairpin (ΔG <= -3 kcal/mol) may reduce yield" },
    });
  }
}

export class PcrModal extends MolBioModal {
  private availablePlasmids: VaultPlasmid[] = [];
  private primerStatusTimers = new Map<"forward" | "reverse", ReturnType<typeof setTimeout>>();

  private cancelPrimerStatusUpdates(): void {
    for (const timer of this.primerStatusTimers.values()) clearTimeout(timer);
    this.primerStatusTimers.clear();
  }

  private schedulePrimerStatus(direction: "forward" | "reverse"): void {
    this.savedPrimerSync?.[direction]?.();
    clearTimeout(this.primerStatusTimers.get(direction));
    const status = direction === "forward" ? this.fwdStatusEl : this.revStatusEl;
    // Keep the previous status in place until the debounced one renders, so
    // the row height does not jump on each keystroke.
    this.primerStatusTimers.set(direction, setTimeout(() => {
      this.primerStatusTimers.delete(direction);
      const input = direction === "forward" ? this.fwdInput : this.revInput;
      if (input && status) renderPrimerStatus(input.value, status, this.currentTemplate, direction, this.maxMismatchesValue);
    }, 200));
  }


  /** Index of the currently selected template in availablePlasmids. */
  private selectedPlasmidIdx = 0;

  // Persisted state across re-runs.
  private fwdPrimerValue = "";
  private revPrimerValue = "";
  private primerAnnealingTms: { forward: number; reverse: number } | null = null;
  private maxMismatchesValue = 0;

  // References to input elements for primer prefill / swap.
  private fwdInput: HTMLInputElement | null = null;
  private revInput: HTMLInputElement | null = null;
  private fwdStatusEl: HTMLElement | null = null;
  private revStatusEl: HTMLElement | null = null;
  // The template <select> is the hidden value store behind a fuzzy picker.
  private templateSelect: HTMLSelectElement | null = null;
  private templatePicker: FuzzySourcePicker | null = null;

  // Primer_bind prefill section element (recreated when template changes).
  private primerPrefillEl: HTMLElement | null = null;

  // Container element for the prefill section (stays stable; only its content changes).
  private primerPrefillContainer: HTMLElement | null = null;
  private libraryPrefillEl: HTMLElement | null = null;
  private savedPrimers: Partial<Record<"forward" | "reverse", LibraryPrimer & { path: string }>> = {};
  private designTargetName = "";
  private savedPrimerSync: Partial<Record<"forward" | "reverse", () => void>> = {};
  private libraryPickerPending?: Promise<void>;
  private libraryPickerGeneration = 0;
  private pcrGeneration = 0;
  private designGeneration = 0;

  // Container for the inline design-pair picker (empty until user clicks
  // "Design primers"; cleared on close-toggle so the modal stays compact).
  private designPickerContainer: HTMLElement | null = null;
  private designPickerButton: HTMLButtonElement | null = null;
  private designPickerOpen = false;
  private resultsEl: HTMLElement | null = null;
  private runBtn: HTMLButtonElement | null = null;
  private syncRunButtonState: (() => void) | null = null;
  private syncPrefillChip: (() => void) | null = null;
  /** Save plans live for one rendered preview so a duplicate Create shares its run witness and accepted post-save bytes. */
  private nativeSavePlans = new Map<string, ReturnType<typeof prepareNativeCloningSavePlan>>();

  // Preloaded options from the constructor. Applied after `availablePlasmids`
  // resolves (vault load is async; the modal opens before plasmids are loaded
  // so the seed must be deferred until buildUI). Stored so we can also seed
  // values synchronously into the persisted fwd/revPrimerValue fields before
  // the load finishes, in case a caller probes them.
  private showAllPrimers = false;
  private polymerase: PolymerasePreset;
  private readonly preloadedPrimerPair?: PreloadedPrimerPair;
  private readonly suggestedTemplate?: TFile;
  private readonly openDesignPickerOnLoad: boolean;
  private readonly openingPlasmidFile: TFile | null;
  private readonly openingSelectionContext: ReturnType<typeof resolveActiveWorkbenchSelectionContext>;

  // ── TransientFormDraft state ────────────────────────────────────────────
  // Per-plasmid draft slot so a user can Esc out of "Run PCR" with 28 bp of
  // primer typed and not lose it. Rebound when the user changes templates
  // (each plasmid carries its own draft so primers stay associated with the
  // plasmid they were typed for).
  private draftStorage: FormDraftStorage<PcrFormState> | null = null;
  private draftWriter: DebouncedDraftWriter<PcrFormState> | null = null;
  private readonly draftSessionId = createDraftSessionId();
  private restoreBannerEl: HTMLElement | null = null;

  constructor(app: App, options?: PcrModalOptions) {
    super(app, { title: "PCR", size: "lg" });
    const settings = getMolBioPlugin<{ settings?: Record<string, unknown> }>((app as any).plugins?.plugins)?.settings;
    this.polymerase = polymerasePreset(options?.polymerase ?? settings?.defaultPolymerasePreset);
    this.preloadedPrimerPair = options?.preloadedPrimerPair;
    this.suggestedTemplate = options?.suggestedTemplate;
    this.openDesignPickerOnLoad = options?.openDesignPicker === true;
    this.openingPlasmidFile = options?.suggestedTemplate ?? resolveActivePlasmidFile(app);
    this.openingSelectionContext = resolveActiveWorkbenchSelectionContext(app);

    // Seed the persisted primer fields synchronously so the inputs render
    // with the preloaded values on first paint. The post-load apply refreshes
    // the status chips and controls without saving over an existing recovery draft.
    if (this.preloadedPrimerPair) {
      this.applyPrimerPairState(this.preloadedPrimerPair, false);
    }
  }

  /**
   * Public fallback for callers who construct the modal without options and
   * want to seed the primer pair later. Values land in the persisted fields
   * immediately; if the inputs have already rendered, they are also updated
   * in-place and their "input" event re-fired to refresh the status chips.
   */
  setPrimerPair(pair: PreloadedPrimerPair): void {
    this.applyPrimerPairState(pair, true);
  }

  /** Apply a primer pair either through live input events or silently without draft saves. */
  private applyPrimerPairState(pair: PreloadedPrimerPair, triggerDraftSave: boolean): void {
    this.fwdPrimerValue = pair.fwd;
    this.revPrimerValue = pair.rev;
    this.designTargetName = pair.targetName ?? "";
    if (triggerDraftSave) {
      if (this.fwdInput) {
        this.fwdInput.value = pair.fwd;
        this.fwdInput.dispatchEvent(new Event("input"));
      }
      if (this.revInput) {
        this.revInput.value = pair.rev;
        this.revInput.dispatchEvent(new Event("input"));
      }
      this.designTargetName = pair.targetName ?? "";
      return;
    }
    if (this.fwdInput) this.fwdInput.value = pair.fwd;
    if (this.revInput) this.revInput.value = pair.rev;
    this.savedPrimerSync?.forward?.();
    this.savedPrimerSync?.reverse?.();
    this.refreshPrimerStatus();
    this.syncRunButtonState?.();
    this.syncPrefillChip?.();
    this.clearRenderedResultsAfterInputChange();
  }

  /** Re-render both primer chip rows against the current template and mismatch budget. */
  private refreshPrimerStatus(): void {
    this.cancelPrimerStatusUpdates();
    if (this.fwdInput && this.fwdStatusEl) {
      renderPrimerStatus(this.fwdInput.value, this.fwdStatusEl, this.currentTemplate, "forward", this.maxMismatchesValue);
    }
    if (this.revInput && this.revStatusEl) {
      renderPrimerStatus(this.revInput.value, this.revStatusEl, this.currentTemplate, "reverse", this.maxMismatchesValue);
    }
  }

  /** The currently selected template plasmid, or null if none. */
  private get currentTemplate(): Plasmid | null {
    const vp = this.availablePlasmids[this.selectedPlasmidIdx];
    return vp?.plasmid ?? null;
  }

  private resolveVaultFile(vp: VaultPlasmid | null | undefined): TFile | undefined {
    if (!vp?.path) return undefined;
    const file = this.app.vault.getAbstractFileByPath(vp.path);
    return file instanceof TFile ? file : undefined;
  }

  private setPcrResultsPending(resultsEl: HTMLElement, pending: boolean): void {
    if (pending) {
      const prevHeight = resultsEl.offsetHeight;
      if (prevHeight > 0) resultsEl.style.minHeight = `${prevHeight}px`;
      resultsEl.setAttribute("aria-busy", "true");
      resultsEl.inert = true;
      resultsEl.classList.add("is-pending");
      for (const control of Array.from(resultsEl.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>("button, input, select"))) {
        control.disabled = true;
      }
      if (!resultsEl.querySelector(".molbio-pcr-pending-status")) {
        const status = resultsEl.ownerDocument.createElement("p");
        status.className = "molbio-pcr-hint molbio-pcr-pending-status";
        status.setAttribute("role", "status");
        status.textContent = "Running PCR\u2026";
        resultsEl.insertBefore(status, resultsEl.firstChild);
      }
      return;
    }
    resultsEl.removeAttribute("aria-busy");
    resultsEl.inert = false;
    resultsEl.classList.remove("is-pending");
    resultsEl.style.removeProperty("min-height");
  }

  private clearRenderedResultsAfterInputChange(): void {
    this.pcrGeneration = (this.pcrGeneration ?? 0) + 1;
    this.designGeneration = (this.designGeneration ?? 0) + 1;
    this.designPickerContainer?.querySelector(".molbio-pcr-design-results")?.replaceChildren();
    const resultsEl = this.resultsEl;
    if (!resultsEl) return;
    const hadOnlyPending = resultsEl.childElementCount === 1
      && Boolean(resultsEl.firstElementChild?.classList.contains("molbio-pcr-pending-status"));
    this.setPcrResultsPending(resultsEl, false);
    if (hadOnlyPending) {
      resultsEl.empty();
      return;
    }
    // A pristine form has no results to invalidate. Keep it quiet until an
    // actual run, and preserve a previous "inputs changed" notice.
    if (!resultsEl.childElementCount || resultsEl.hasClass("molbio-results-well")) return;
    resultsEl.empty();
    this.runBtn?.addClass("mod-cta");
    // Restore the pre-run well look for the "inputs changed" cue until the next run renders.
    resultsEl.addClass("molbio-results-well");
    resultsEl.createEl("p", {
      cls: "molbio-pcr-hint molbio-results-well-cue",
      text: "PCR inputs changed. Run PCR again to refresh products.",
    });
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-pcr-modal");
    // Reserve final UI height so the modal doesn't grow visibly
    // when the loading panel (~127 px) is replaced by the full PCR form
    // (~406 px).
    contentEl.addClass("molbio-pcr-modal-reserve");

    const loadingWrap = contentEl.createDiv({ cls: "molbio-modal-loading-panel" });
    loadingWrap.createDiv({
      cls: "molbio-batch-loading",
      text: "Scanning vault for plasmid notes\u2026",
    });
    const loadingActions = loadingWrap.createDiv({ cls: "molbio-modal-loading-actions" });
    const loadingRunBtn = loadingActions.createEl("button", {
      text: "Run PCR",
      cls: "molbio-pcr-run-btn mod-cta",
      attr: { type: "button" },
    });
    const loadingReason = loadingActions.createDiv({
      cls: "molbio-inline-status",
      text: "Loading template plasmids before PCR can run.",
    });
    setButtonDisabledReason(loadingRunBtn, true, "Loading template plasmids before PCR can run.", loadingReason);

    const session = this.captureModalSession();
    void loadVaultPlasmids(this.app)
      .then((plasmids) => {
        if (!this.isModalSessionCurrent(session)) return;
        this.availablePlasmids = plasmids;
        loadingWrap.remove();
        this.buildUI(contentEl);
        // Apply post-load preload AFTER buildUI has wired up the inputs, so the
        // race between async loadVaultPlasmids and a caller injecting prefill
        // can't leave the inputs blank. autoPrefillPrimerInputs() (called from
        // buildUI) only fills inputs whose .value is empty — the synchronous
        // seed in the constructor ensures the inputs already carry the preload
        // when that helper runs, so the primer_bind feature autofill won't
        // overwrite caller-provided primers.
        this.applyPostLoadPreload();
        // Pin the top edge so results, primer design, and a discarded
        // draft banner change the dialog's height downward only.
        anchorModalTop(this, { reset: true });
        if (this.openDesignPickerOnLoad && !this.designPickerOpen && this.currentTemplate?.sequence) {
          this.toggleDesignPicker();
        }
        this.focusInitialControl(
          contentEl.querySelector<HTMLElement>(
            ".molbio-pcr-select, .molbio-modal-empty-state-actions button",
          ),
        );
      })
      .catch((err) => {
        if (!this.isModalSessionCurrent(session)) return;
        const message = `Could not load template plasmids: ${formatError(err)}`;
        loadingReason.setText(message);
        setButtonDisabledReason(loadingRunBtn, true, message, loadingReason);
        notify.error("Load PCR templates", err);
      });
  }

  /**
   * Apply caller-provided preload state after `availablePlasmids` resolves.
   *
   * 1. If the caller passed `suggestedTemplate`, look it up by exact vault
   *    path and update the template <select> so the dropdown reflects the
   *    chosen template (or shows an unavailable placeholder if absent).
   * 2. If the caller passed `preloadedPrimerPair` and the inputs are already
   *    materialized, refresh them silently so Tm / GC / length chips, the Run
   *    PCR gate, the prefill chip, and target name update without triggering
   *    draft-saving input handlers.
   */
  private applyPostLoadPreload(): void {
    if (this.suggestedTemplate) {
      const targetPath = this.suggestedTemplate.path;
      // Match only the exact vault path. A basename fallback can silently
      // select a different same-named note after a rename or filtered load.
      const idx = pickPcrSuggestedSourceIndex(this.availablePlasmids, targetPath);
      const select = this.templateSelect;
      if (idx !== -1 && idx !== this.selectedPlasmidIdx) {
        this.selectedPlasmidIdx = idx;
        // buildUI has already run and populated the <select>; nudge it so
        // the visible state matches the chosen index.
        if (select) {
          select.value = String(idx);
          select.dispatchEvent(new Event("change"));
        }
      } else if (idx === -1) {
        // The suggested note may have been renamed, filtered out, or lost its
        // sequence while the vault scan was in flight. Keep the selection
        // empty and explain the exact path so a same-named note cannot be
        // substituted silently. The change event also refreshes the Run PCR
        // gate when primers were preloaded.
        this.selectedPlasmidIdx = -1;
        if (select) {
          let missing = select.querySelector<HTMLOptionElement>(
            'option[value=""]',
          );
          if (!missing) {
            missing = select.createEl("option", { value: "" });
            select.prepend(missing);
          }
          missing.text = `— Suggested template unavailable: ${targetPath} —`;
          missing.dataset.sourcePlaceholder = `Suggested template unavailable: ${targetPath}`;
          missing.disabled = false;
          select.value = "";
          select.dispatchEvent(new Event("change"));
        }
      }
    }

    if (this.preloadedPrimerPair) {
      // Refresh primer chips and controls directly without dispatching input
      // events that would schedule a draft write over an existing recovery draft.
      this.applyPrimerPairState(this.preloadedPrimerPair, false);
    }
  }

  onClose(): void {
    this.pcrGeneration++;
    this.designGeneration = (this.designGeneration ?? 0) + 1;
    this.cancelPrimerStatusUpdates();
    this.draftWriter?.flush();
    this.libraryPickerGeneration++;
    super.onClose();
    // Clear the reserved min-height so the contentEl is reset for next open.
    this.contentEl.removeClass("molbio-pcr-modal-reserve");
    this.contentEl.empty();
    this.designPickerOpen = false;
    this.designPickerButton = null;
    this.designPickerContainer = null;
    this.resultsEl = null;
    this.runBtn = null;
    this.syncRunButtonState = null;
    this.syncPrefillChip = null;
    this.nativeSavePlans.clear();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // TransientFormDraft helpers
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * (Re)bind the per-plasmid draft slot and its debounced writer.
   * Called from buildUI() on first paint and again whenever the user
   * changes the template dropdown so each plasmid gets its own slot.
   * Safe to call repeatedly — the new storage simply replaces the old.
   */
  private bindDraftStorage(plasmidPath: string): void {
    this.draftWriter?.flush();
    this.draftStorage = createFormDraft<PcrFormState>(this.app, {
      key: pcrDraftKeyForPlasmid(plasmidPath),
      expectedVersion: 1,
      protectSession: true,
      sessionId: this.draftSessionId,
    });
    this.draftWriter = debouncedSave(this.draftStorage, 400);
  }

  /** Snapshot the current form values into a PcrFormState payload. */
  private getCurrentDraftState(): PcrFormState {
    const vp = this.availablePlasmids[this.selectedPlasmidIdx];
    return {
      version: 1,
      templatePath: vp?.path ?? "",
      fwdPrimerValue: this.fwdPrimerValue,
      revPrimerValue: this.revPrimerValue,
      maxMismatchesValue: this.maxMismatchesValue,
      ...(Object.keys(this.savedPrimers ?? {}).length ? { savedPrimers: { ...this.savedPrimers } } : {}),
    };
  }

  /**
   * Schedule a debounced save of the current form snapshot. No-op when
   * the storage isn't bound yet (early constructor seeding, vault
   * loading). The debounce coalesces typing bursts into a single write.
   */
  private scheduleDraftSave(): void {
    if (!this.draftWriter) return;
    this.draftWriter(this.getCurrentDraftState());
  }

  private clearDraftState(keepSaved = false, expected?: FormDraftLoadResult<PcrFormState>): void {
    if (!this.draftStorage || !this.draftWriter) return;
    const cleared = cancelAndClearDraft(this.draftStorage, this.draftWriter, expected);
    if (cleared && keepSaved && Object.keys(this.savedPrimers ?? {}).length) this.draftStorage.save(this.getCurrentDraftState());
  }

  /**
   * Render the "Restore previous PCR setup?" banner above the form when
   * a draft is found for the currently selected plasmid. Mirrors the
   * Strategy Canvas restore-banner pattern (in-modal banner + Restore /
   * Discard buttons) — chosen over a Notice toast because:
   *   - the banner stays visible while the user decides,
   *   - dismissal is non-destructive (Esc still keeps the draft),
   *   - the user sees a recovery affordance the moment the modal opens
   *     instead of having to chase a 3-second toast.
   */
  private renderRestoreBanner(
    contentEl: HTMLElement,
    formSection: HTMLElement,
    suggestion: PcrFormState,
    ageMs: number,
    meta: FormDraftLoadResult<PcrFormState>,
  ): void {
    this.dismissRestoreBanner();

    const banner = contentEl.createDiv({
      cls: "molbio-strategy-restore-banner",
      attr: {
        role: "region",
        "aria-label": "Restore previous PCR setup",
      },
    });
    // Place the banner immediately above the form section so it reads
    // as a prompt about the form below it.
    contentEl.insertBefore(banner, formSection);
    this.restoreBannerEl = banner;

    const messageRow = banner.createDiv({
      cls: "molbio-strategy-restore-banner-message",
    });
    messageRow.createSpan({
      cls: "molbio-strategy-restore-banner-title",
      // Surface draft age so a 30-second-old draft
      // reads differently from a 6-day-old one. formatDraftAge ms→string.
      text: `Restore previous PCR setup (saved ${formatDraftAge(ageMs)})? `,
    });
    const fwdLen = suggestion.fwdPrimerValue.trim().length;
    const revLen = suggestion.revPrimerValue.trim().length;
    const summary = [
      fwdLen > 0 ? `${suggestion.savedPrimers?.forward?.name ?? "fwd"} ${fwdLen} bp` : null,
      revLen > 0 ? `${suggestion.savedPrimers?.reverse?.name ?? "rev"} ${revLen} bp` : null,
      `max mismatches ${suggestion.maxMismatchesValue}`,
    ].filter(Boolean).join(", ");
    messageRow.createSpan({
      cls: "molbio-strategy-restore-banner-summary",
      text: `${summary}. ${DRAFT_REPLACED_NOTE}`,
    });

    const actions = banner.createDiv({
      cls: "molbio-strategy-restore-banner-actions",
      attr: {
        role: "group",
        "aria-label": "Restore previous PCR setup actions",
      },
    });

    const restoreBtn = actions.createEl("button", {
      text: "Restore",
      cls: "molbio-strategy-restore-banner-btn molbio-strategy-restore-banner-btn-primary",
      attr: { type: "button" },
    });
    restoreBtn.addEventListener("click", () => {
      // Apply the persisted values to the inputs, then clear the slot
      // (the user explicitly recovered it). Re-fire the input events so
      // the Tm / GC / length status chips refresh and the Run-PCR
      // disabled gate re-evaluates.
      this.maxMismatchesValue = suggestion.maxMismatchesValue;
      this.setPrimerPair({ fwd: suggestion.fwdPrimerValue, rev: suggestion.revPrimerValue });
      const savedPath = suggestion.savedPrimers?.forward?.path ?? suggestion.savedPrimers?.reverse?.path;
      if (savedPath) rememberPrimerLibrary(this.app, savedPath);
      this.savedPrimers = { ...suggestion.savedPrimers };
      const mismatchSelect = this.contentEl.querySelector<HTMLInputElement>(
        "#molbio-pcr-max-mismatches",
      );
      if (mismatchSelect) {
        mismatchSelect.value = String(suggestion.maxMismatchesValue);
        mismatchSelect.dispatchEvent(new Event("change"));
      } else this.libraryPickerPending = this.renderSavedPrimerPickers();
      this.draftWriter?.cancel();
      // The input/change events above were intentionally cancelled by the
      // writer. Replace the stored state only if the re-save succeeds, so a
      // storage failure still leaves Restore → immediate Close recoverable.
      this.draftStorage?.save(this.getCurrentDraftState(), meta);
      this.dismissRestoreBanner();
      this.focusAfterDraftChoice();
    });

    const discardBtn = actions.createEl("button", {
      text: "Discard",
      cls: "molbio-strategy-restore-banner-btn",
      attr: { type: "button" },
    });
    discardBtn.addEventListener("click", () => {
      this.clearDraftState(false, meta);
      this.dismissRestoreBanner();
      this.focusAfterDraftChoice();
    });
  }

  /** Restore and Discard remove the button that held focus: the first field takes it, as it does on open. */
  private focusAfterDraftChoice(): void {
    this.focusWorkflowTransition(this.contentEl, [".molbio-pcr-select, .molbio-modal-empty-state-actions button"]);
  }

  /** Remove the restore banner if present. */
  private dismissRestoreBanner(): void {
    this.restoreBannerEl?.remove();
    this.restoreBannerEl = null;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Main UI
  // ──────────────────────────────────────────────────────────────────────────

  private buildUI(parent: HTMLElement): void {
    this.cancelPrimerStatusUpdates();
    // Check specifically for plasmids that have a sequence (PCR requires one).
    const plasmsWithSeq = this.availablePlasmids.filter(isPcrSourceEligible);

    if (plasmsWithSeq.length === 0) {
      const emptyEl = parent.createDiv({ cls: "molbio-modal-empty-state" });
      emptyEl.createEl("h4", {
        text: this.availablePlasmids.length === 0
          ? "No plasmids in your vault."
          : "No plasmids with a sequence.",
        cls: "molbio-modal-empty-state-title",
      });
      emptyEl.createEl("p", {
        text: this.availablePlasmids.length === 0
          ? "PCR simulation requires a plasmid with a sequence. Create a plasmid first by importing a GenBank or FASTA file, or by pasting a sequence directly."
          : "Choose a plasmid and add its DNA sequence to simulate PCR.",
        cls: "molbio-modal-empty-state-desc",
      });
      // Always offer a way forward (create one with a sequence) when there are
      // plasmids but none has a sequence, as the zero-plasmids branch does.
      const actionsEl = emptyEl.createDiv({ cls: "molbio-modal-empty-state-actions" });
      if (this.availablePlasmids.length) {
        const picker = actionsEl.createEl("select", { attr: { "aria-label": "Plasmid to receive sequence" } });
        for (const source of this.availablePlasmids) picker.createEl("option", { value: source.path, text: source.path });
        const preferred = this.suggestedTemplate?.path
          ?? this.openingPlasmidFile?.path
          ?? resolveActivePlasmidFile(this.app)?.path;
        if (this.availablePlasmids.some(p => p.path === preferred)) picker.value = preferred!;
        createActionButton(actionsEl, { text: "Add sequence…", cta: true, onClick: viewAction("Open sequence recovery", async () => {
          const file = this.app.vault.getAbstractFileByPath(picker.value);
          if (!(file instanceof TFile)) { notify.warn("The selected plasmid is unavailable."); return; }
          const { SequenceRecoveryModal } = await import("./sequence-recovery-modal");
          if (!picker.isConnected) return;
          this.closeNow();
          new SequenceRecoveryModal({ app: this.app, file, onApplied: () => {
            new PcrModal(this.app, { suggestedTemplate: file, polymerase: this.polymerase,
              preloadedPrimerPair: this.preloadedPrimerPair }).open();
          } }).open();
        }) });
      }
      createActionButton(actionsEl, {
        text: "Create new plasmid…",
        cta: !this.availablePlasmids.length,
        onClick: () => {
          this.closeNow();
          new CreatePlasmidModal(this.app).open();
        },
      });
      // Shared footer component instead of a
      // hand-rolled default-styled <button>, matching the Close treatment
      // (grey chip, anchored left) other workflow modals use.
      const footer = parent.createDiv({ cls: "molbio-pcr-footer" });
      renderModalFooter(footer, this, { actions: [], closeLabel: "Close" });
      return;
    }

    // ── Template selector ──────────────────────────────────────────────────
    const formSection = parent.createDiv({ cls: "molbio-pcr-form" });

    const templateRow = formSection.createDiv({ cls: "molbio-pcr-form-row" });
    templateRow.createEl("label", {
      text: "Template plasmid",
      cls: "molbio-pcr-label",
      attr: { for: "molbio-pcr-template" },
    });
    const templateSelect = templateRow.createEl("select", {
      cls: "molbio-pcr-select",
      attr: {
        id: "molbio-pcr-template",
        name: "pcr-template",
        autocomplete: "off",
        "aria-label": "Template plasmid",
      },
    });

    // Default to the active file path first, then display name, else first
    // non-test plasmid. Path matching matters when a note title differs from
    // the plasmid block name; users still expect "Run PCR" from the active
    // note to use that note as the template.
    // Resolve via the shared helper so the focused plasmid is the
    // default template even when opened from the fileless workbench leaf.
    const activeFile = this.openingPlasmidFile ?? resolveActivePlasmidFile(this.app);
    const activePath = activeFile?.path ?? null;
    const activeName = activeFile?.basename ?? null;
    const bestDefaultIdx = (() => {
      if (activePath !== null) {
        const byPath = this.availablePlasmids.findIndex(
          (vp) => isPcrSourceEligible(vp) && vp.path === activePath,
        );
        if (byPath !== -1) return byPath;
      }
      if (activeName !== null) {
        const byName = this.availablePlasmids.findIndex(
          (vp) => isPcrSourceEligible(vp) && vp.name === activeName,
        );
        if (byName !== -1) return byName;
      }
      return pickPcrSourceIndex(this.availablePlasmids, null, null);
    })();
    this.selectedPlasmidIdx = bestDefaultIdx;

    for (let i = 0; i < this.availablePlasmids.length; i++) {
      const vp = this.availablePlasmids[i];
      const eligible = isPcrSourceEligible(vp);
      const opt = templateSelect.createEl("option", {
        text: pcrSourceOptionLabel(
          vp,
          this.availablePlasmids.filter((candidate) => candidate.name === vp.name).length > 1,
        ),
      });
      opt.value = String(i);
      opt.dataset.sourcePath = vp.path;
      opt.disabled = !eligible;
      if (i === this.selectedPlasmidIdx) opt.selected = true;
    }
    // Search the vault's plasmid notes instead of scrolling a native
    // dropdown of every note. The select stays the value store.
    this.templateSelect = templateSelect;
    this.templatePicker = attachFuzzySourcePicker(this.app, templateSelect, {
      label: "Template plasmid",
      placeholder: "Search template plasmids…",
      emptyText: "Choose a template plasmid…",
    });
    templateSelect.addEventListener("change", () => {
      // Settle the old template while its identity is still current. Any
      // programmatic input events below must write through the new template's
      // writer, never through the slot we are leaving.
      this.draftWriter?.flush();
      this.designTargetName = "";
      this.selectedPlasmidIdx = pcrSourceIndexFromSelectValue(
        templateSelect.value,
        this.availablePlasmids,
      );
      this.clearRenderedResultsAfterInputChange();
      const vp = this.availablePlasmids[this.selectedPlasmidIdx];
      this.bindDraftStorage(vp?.path ?? "");
      this.dismissRestoreBanner();
      const restorePending = this.maybeOfferDraftRestore(parent, formSection);
      this.renderPrimerBindPrefill();
      // When the user changes templates, also try to fill
      // the primer inputs from the new template's primer_bind features.
      // The helper preserves any value the user has already typed. When the
      // destination has a recoverable draft, leave both its storage slot and
      // the live defaults untouched until Restore / Discard resolves it.
      if (!restorePending) this.autoPrefillPrimerInputs();
      // Tail and annealing chips depend on the template. Refresh them without
      // a synthetic input event, which would save over a pending draft.
      this.refreshPrimerStatus();
      // If the design-pair picker is open with candidates from the previous
      // template, collapse it. Otherwise a user could click a stale candidate
      // card and silently apply primers designed for the wrong template.
      if (this.designPickerOpen) {
        this.toggleDesignPicker();
      }
    });

    // ── Forward primer ────────────────────────────────────────────────────
    const fwdRow = formSection.createDiv({ cls: "molbio-pcr-form-row" });
    fwdRow.createEl("label", {
      text: "Forward primer (5\u2019\u21923\u2019)",
      cls: "molbio-pcr-label",
      attr: { for: "molbio-pcr-forward-primer" },
    });
    const fwdInput = fwdRow.createEl("input", {
      type: "text",
      cls: "molbio-pcr-input",
      placeholder: "e.g. ATGCAGTCGATC\u2026",
      attr: {
        id: "molbio-pcr-forward-primer",
        name: "pcr-forward-primer",
        autocomplete: "off",
        spellcheck: "false",
        autocapitalize: "characters",
        "aria-label": "Forward primer (5\u2019\u21923\u2019)",
      },
    });
    this.fwdInput = fwdInput;
    fwdInput.value = this.fwdPrimerValue;
    const fwdStatus = fwdRow.createDiv({
      cls: "molbio-pcr-primer-status",
      attr: { "aria-live": "polite" },
    });
    this.fwdStatusEl = fwdStatus;
    fwdInput.addEventListener("input", () => {
      this.designTargetName = "";
      this.fwdPrimerValue = fwdInput.value;
      this.schedulePrimerStatus("forward");
      this.scheduleDraftSave();
      this.clearRenderedResultsAfterInputChange();
    });
    renderPrimerStatus(fwdInput.value, fwdStatus, this.currentTemplate, "forward", this.maxMismatchesValue);

    // ── Reverse primer ────────────────────────────────────────────────────
    const revRow = formSection.createDiv({ cls: "molbio-pcr-form-row" });
    revRow.createEl("label", {
      text: "Reverse primer (5\u2019\u21923\u2019)",
      cls: "molbio-pcr-label",
      attr: { for: "molbio-pcr-reverse-primer" },
    });
    const revInput = revRow.createEl("input", {
      type: "text",
      cls: "molbio-pcr-input",
      placeholder: "e.g. CGTAGCTATCGA\u2026",
      attr: {
        id: "molbio-pcr-reverse-primer",
        name: "pcr-reverse-primer",
        autocomplete: "off",
        spellcheck: "false",
        autocapitalize: "characters",
        "aria-label": "Reverse primer (5\u2019\u21923\u2019)",
      },
    });
    this.revInput = revInput;
    revInput.value = this.revPrimerValue;
    const revStatus = revRow.createDiv({
      cls: "molbio-pcr-primer-status",
      attr: { "aria-live": "polite" },
    });
    this.revStatusEl = revStatus;
    revInput.addEventListener("input", () => {
      this.designTargetName = "";
      this.revPrimerValue = revInput.value;
      this.schedulePrimerStatus("reverse");
      this.scheduleDraftSave();
      this.clearRenderedResultsAfterInputChange();
    });
    renderPrimerStatus(revInput.value, revStatus, this.currentTemplate, "reverse", this.maxMismatchesValue);

    const tmNote = formSection.createEl("details", { cls: "molbio-primer-tm-method" });
    tmNote.createEl("summary", { text: "Tm method" });
    tmNote.createEl("p", { text: PRIMER_TM_METHOD });

    // ── Swap fwd/rev button ───────────────────────────────────────────────
    // The ways to set the primers sit under one heading, on its own line: the row
    // that designs a pair, then the annotated and the saved primers below it.
    const sourceHeading = formSection.createDiv({ cls: "molbio-pcr-source-label", text: "Primer source", attr: { role: "heading", "aria-level": "3" } });
    const swapRow = formSection.createDiv({ cls: "molbio-pcr-form-row molbio-pcr-swap-row" });
    const designBtn = swapRow.createEl("button", {
      cls: "molbio-pcr-swap-btn molbio-pcr-design-btn",
      attr: {
        type: "button",
        "aria-label": "Design primers",
        "aria-description": "Generate primer candidates against the template",
        "aria-expanded": "false",
        "aria-controls": "molbio-pcr-design-picker",
      },
    });
    this.designPickerButton = designBtn;
    setIcon(designBtn.createSpan({ cls: "molbio-pcr-swap-btn-icon", attr: { "aria-hidden": "true" } }), "sparkles");
    designBtn.createSpan({ cls: "molbio-pcr-swap-btn-label", text: "Design primers" });
    designBtn.addEventListener("click", () => {
      this.toggleDesignPicker();
    });
    const swapBtn = swapRow.createEl("button", {
      cls: "molbio-pcr-swap-btn",
      attr: {
        type: "button",
        "aria-label": "Swap fwd / rev",
        "aria-description": "Swap forward and reverse primer sequences",
      },
    });
    setIcon(swapBtn.createSpan({ cls: "molbio-pcr-swap-btn-icon", attr: { "aria-hidden": "true" } }), "arrow-left-right");
    swapBtn.createSpan({ cls: "molbio-pcr-swap-btn-label", text: "Swap fwd / rev" });
    swapBtn.addEventListener("click", () => {
      const tmp = this.fwdPrimerValue;
      this.fwdPrimerValue = this.revPrimerValue;
      this.revPrimerValue = tmp;
      if (this.fwdInput) {
        this.fwdInput.value = this.fwdPrimerValue;
        this.fwdInput.dispatchEvent(new Event("input"));
      }
      if (this.revInput) {
        this.revInput.value = this.revPrimerValue;
        this.revInput.dispatchEvent(new Event("input"));
      }
      notify.ok("Primers swapped.");
    });

    // ── Primer_bind prefill ───────────────────────────────────────────────
    this.primerPrefillContainer = formSection.createDiv({ cls: "molbio-pcr-prefill-container" });
    const sourceGroup = formSection.createDiv();
    formSection.insertBefore(sourceGroup, fwdRow);
    sourceGroup.append(sourceHeading, swapRow, this.primerPrefillContainer);
    if (this.preloadedPrimerPair) {
      const prefill = sourceGroup.createSpan({ cls: "molbio-pcr-prefill-chip", text: `Prefilled from ${this.preloadedPrimerPair.name || this.preloadedPrimerPair.targetName || "primer pair"}` });
      const sync = () => { prefill.hidden = fwdInput.value !== this.preloadedPrimerPair!.fwd || revInput.value !== this.preloadedPrimerPair!.rev; };
      this.syncPrefillChip = sync;
      fwdInput.addEventListener("input", sync);
      revInput.addEventListener("input", sync);
      sync();
    }
    this.renderPrimerBindPrefill();

    // Auto-prefill the forward and reverse primer inputs from
    // the active plasmid's primer_bind features. The pill row above still
    // lets the user pick alternates; this only chooses defaults so the
    // common case (open PCR on a plasmid with annotated primers, hit Run)
    // takes zero extra clicks. The selection skips inputs that the caller
    // (or a previous open) already pre-populated.
    this.autoPrefillPrimerInputs();

    // ── Options row ───────────────────────────────────────────────────────
    const optsRow = formSection.createDiv({ cls: "molbio-pcr-form-row molbio-pcr-opts-row" });
    optsRow.createEl("label", {
      text: "Max mismatches",
      cls: "molbio-pcr-label",
      attr: { for: "molbio-pcr-max-mismatches" },
    });
    const mismatchSelect = optsRow.createEl("input", {
      cls: "molbio-pcr-input molbio-pcr-mismatches",
      attr: {
        id: "molbio-pcr-max-mismatches",
        type: "number", min: "0", max: String(MAX_BRIDGE_PCR_MISMATCHES), step: "1",
        name: "pcr-max-mismatches",
        autocomplete: "off",
        "aria-label": "Max mismatches",
      },
    });
    mismatchSelect.value = String(this.maxMismatchesValue);
    const updateMismatchBudget = () => {
      const value = Number(mismatchSelect.value);
      this.maxMismatchesValue = Number.isSafeInteger(value) && value >= 0 ? Math.min(value, MAX_BRIDGE_PCR_MISMATCHES) : 0;
      mismatchSelect.value = String(this.maxMismatchesValue);
      this.libraryPickerPending = this.renderSavedPrimerPickers();
      this.refreshPrimerStatus();
      this.scheduleDraftSave();
      this.clearRenderedResultsAfterInputChange();
    };
    mismatchSelect.addEventListener("input", updateMismatchBudget);
    mismatchSelect.addEventListener("change", updateMismatchBudget);

    // ── Run button ────────────────────────────────────────────────────────
    const polymeraseLabel = optsRow.createEl("label", { text: "Polymerase " });
    const polymerase = polymeraseLabel.createEl("select");
    for (const [value, text] of Object.entries(POLYMERASE_PRESETS)) polymerase.createEl("option", { value, text });
    polymerase.value = this.polymerase;
    polymerase.addEventListener("change", () => {
      this.polymerase = polymerasePreset(polymerase.value);
      this.contentEl.querySelectorAll<HTMLElement>("[data-pcr-cycling]").forEach(el => {
        const [f, r, fl, rl, bp] = JSON.parse(el.dataset.pcrCycling!) as number[];
        el.setText(pcrCyclingEstimate(this.polymerase, f ?? NaN, r ?? NaN, fl, rl, bp));
      });
    });
    const runRow = formSection.createDiv({ cls: "molbio-pcr-run-row" });
    const runBtn = runRow.createEl("button", {
      text: "Run PCR",
      cls: "molbio-pcr-run-btn mod-cta",
      attr: { type: "button" },
    });
    this.runBtn = runBtn;
    const runHint = runRow.createDiv({
      cls: "molbio-pcr-run-hint",
      text: "Enter forward and reverse primer sequences to enable Run PCR.",
    });
    runHint.setAttribute("aria-live", "polite");

    // Disable run until both primer fields have content.
    const updateRunState = () => {
      const missingForward = !fwdInput.value.trim();
      const missingReverse = !revInput.value.trim();
      const templateSelected = isPcrSourceEligible(
        this.availablePlasmids[this.selectedPlasmidIdx],
      );
      const disabled = missingForward || missingReverse || !templateSelected;
      const reason = !templateSelected
        ? "Select a template plasmid to enable Run PCR."
        : missingForward && missingReverse
        ? "Enter forward and reverse primer sequences to enable Run PCR."
        : missingForward
          ? "Enter a forward primer sequence to enable Run PCR."
          : "Enter a reverse primer sequence to enable Run PCR.";
      runHint.setText(disabled ? reason : "");
      setButtonDisabledReason(runBtn, disabled, reason, runHint);
    };
    this.syncRunButtonState = updateRunState;
    fwdInput.addEventListener("input", updateRunState);
    revInput.addEventListener("input", updateRunState);
    templateSelect.addEventListener("change", updateRunState);
    updateRunState();

    // Pressing Enter in either primer input triggers Run PCR when
    // the button is enabled, matching the submit-on-Enter convention for
    // single-action forms. Guard against double-fire when the button is
    // disabled (e.g. primer field is empty).
    const handlePrimerEnter = (ev: KeyboardEvent) => {
      if (ev.key === "Enter" && !runBtn.disabled) {
        ev.preventDefault();
        runBtn.click();
      }
    };
    fwdInput.addEventListener("keydown", handlePrimerEnter);
    revInput.addEventListener("keydown", handlePrimerEnter);

    // The Design panel is created AFTER the Run PCR row so that
    // clicking "Design primers" expands the panel below the run button rather
    // than above it. Without this ordering, the panel's insertion above the
    // run row would push it down 69+ px mid-trajectory and cause click misses.
    this.designPickerContainer = formSection.createDiv({
      cls: "molbio-pcr-design-picker-container",
      attr: { id: "molbio-pcr-design-picker" },
    });

    // ── Results area ──────────────────────────────────────────────────────
    const resultsEl = parent.createDiv({ cls: "molbio-pcr-results" });
    this.resultsEl = resultsEl;
    resultsEl.setAttribute("aria-live", "polite");

    runBtn.addEventListener("click", () => {
      void withBusyButton(runBtn, "Running PCR…", () => this.runPcr(resultsEl));
    });

    this.scope.register(["Mod"], "Enter", () => {
      runBtn.click();
    });

    // ── Footer ────────────────────────────────────────────────────────────
    // Shared footer component instead of a
    // hand-rolled default-styled <button>, matching the Close treatment
    // (grey chip, anchored left) other workflow modals use.
    const footer = parent.createDiv({ cls: "molbio-pcr-footer" });
    const { closeBtn } = renderModalFooter(footer, this, { actions: [], closeLabel: "Close" });
    closeBtn.after(runHint, runBtn);
    runRow.remove();
    this.dockFooterToFrame(footer);

    // ── TransientFormDraft: bind storage and offer restore ────────────────
    // Bind to the initially selected plasmid, then check for a stranded
    // draft. We defer this to the end of buildUI so the input refs are
    // populated when Restore re-fires the "input" event chain.
    const initialVp = this.availablePlasmids[this.selectedPlasmidIdx];
    this.bindDraftStorage(initialVp?.path ?? "");
    this.maybeOfferDraftRestore(parent, formSection);
  }

  /**
   * Inspect the bound draft slot and, if it carries values that differ
   * from what's already in the form (i.e. genuine recovery content vs.
   * the empty state), render the restore banner. Called from buildUI
   * after first paint and from the template-change listener.
   */
  private maybeOfferDraftRestore(parent: HTMLElement, formSection: HTMLElement): boolean {
    const meta = this.draftStorage?.loadWithMeta();
    if (!meta) return false;
    const draft = meta.state;
    // Suppress the banner if the persisted state is equivalent to the
    // freshly-built form (e.g. user typed nothing, closed, re-opened).
    // We only nag when there's something worth recovering.
    const sameFwd = draft.fwdPrimerValue === this.fwdPrimerValue;
    const sameRev = draft.revPrimerValue === this.revPrimerValue;
    const sameMismatch = draft.maxMismatchesValue === this.maxMismatchesValue;
    // Saved names are already in force when each one is the input's own sequence from the library
    // the picker will read: Restore would change nothing, so it is not offered.
    const saved = draft.savedPrimers ?? {};
    const library = Object.keys(saved).length ? findActivePrimerLibraryFile(this.app)?.path : undefined;
    const namesInForce = (["forward", "reverse"] as const).every((direction) => !saved[direction]
      || (saved[direction].path === library
        && saved[direction].sequence === (direction === "forward" ? this.fwdPrimerValue : this.revPrimerValue).replace(/\s+/g, "").toUpperCase()));
    const nothingToRestore = sameFwd && sameRev && sameMismatch && namesInForce;
    const draftIsBlank = !draft.fwdPrimerValue.trim() && !draft.revPrimerValue.trim();
    if (nothingToRestore || draftIsBlank) {
      // Nothing to offer. Keep the recovery copy even when the form already
      // holds its values; loading the form is not a decision to delete it.
      // The picker keeps the remembered names.
      if (nothingToRestore) Object.assign(this.savedPrimers ??= {}, saved);
      return false;
    }
    this.renderRestoreBanner(parent, formSection, draft, meta.ageMs, meta);
    return true;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Primer_bind prefill
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Pick the most-likely forward and reverse primer_bind
   * features for auto-prefill of the primer inputs.
   *
   * Heuristic:
   *   1. Split primer_bind features by strand (forward: strand !== -1).
   *   2. Forward primer: smallest start position (typically upstream).
   *   3. Reverse primer: largest end position on the reverse strand.
   *      If no reverse-strand feature exists, fall back to the forward-
   *      strand feature with the largest end (so a one-strand annotation
   *      file still gets a sensible reverse pick).
   *   4. If only one primer_bind feature exists overall, return it as
   *      the forward pick only (no reverse). The caller then leaves the
   *      reverse input blank for the user to fill.
   *
   * The pill-row prefill UI below is unchanged and remains the fallback
   * for users who want a different pair.
   */
  private selectAutoPrefillPrimers(tmpl: Plasmid): {
    forward: typeof tmpl.features[number] | null;
    reverse: typeof tmpl.features[number] | null;
  } {
    const primerBindFeatures = tmpl.features.filter(
      (f) => f.type === "primer_bind",
    );
    if (primerBindFeatures.length === 0) {
      return { forward: null, reverse: null };
    }
    if (primerBindFeatures.length === 1) {
      const only = primerBindFeatures[0];
      // Single primer: classify by strand. Strand -1 -> reverse-only;
      // anything else -> forward-only.
      return only.strand === -1
        ? { forward: null, reverse: only }
        : { forward: only, reverse: null };
    }

    const forwardCandidates = primerBindFeatures.filter((f) => f.strand !== -1);
    const reverseCandidates = primerBindFeatures.filter((f) => f.strand === -1);

    // Forward pick: smallest start. Defaults to first forward-strand entry
    // or the smallest-start feature overall when no strand split is present.
    const forwardPool = forwardCandidates.length > 0
      ? forwardCandidates
      : primerBindFeatures;
    const forward = forwardPool.reduce(
      (best, f) => (best === null || f.start < best.start ? f : best),
      null as typeof tmpl.features[number] | null,
    );

    // Reverse pick: prefer the reverse-strand feature with the largest end;
    // if no reverse-strand annotation exists, take the forward-strand feature
    // with the largest end that isn't the same one already chosen as forward.
    let reverse: typeof tmpl.features[number] | null = null;
    if (reverseCandidates.length > 0) {
      reverse = reverseCandidates.reduce(
        (best, f) => (best === null || f.end > best.end ? f : best),
        null as typeof tmpl.features[number] | null,
      );
    } else {
      const remaining = primerBindFeatures.filter((f) => f !== forward);
      if (remaining.length > 0) {
        reverse = remaining.reduce(
          (best, f) => (best === null || f.end > best.end ? f : best),
          null as typeof tmpl.features[number] | null,
        );
      }
    }

    return { forward, reverse };
  }

  /**
   * Auto-fill the forward/reverse primer text inputs with
   * sequences extracted from the most-likely primer_bind features on the
   * active plasmid. Only fills inputs that are currently blank so a user
   * who has already typed (or a caller who pre-populated) is never
   * overwritten. The pill row above remains as the manual alternate.
   */
  private autoPrefillPrimerInputs(): void {
    const tmpl = this.currentTemplate;
    if (!tmpl) return;

    const { forward, reverse } = this.selectAutoPrefillPrimers(tmpl);

    if (forward && this.fwdInput && this.fwdInput.value.trim().length === 0) {
      const seq = featureSequence(tmpl, forward);
      if (seq) {
        this.fwdPrimerValue = seq;
        this.fwdInput.value = seq;
        this.fwdInput.dispatchEvent(new Event("input"));
      }
    }

    if (reverse && this.revInput && this.revInput.value.trim().length === 0) {
      const seq = featureSequence(tmpl, reverse);
      if (seq) {
        this.revPrimerValue = seq;
        this.revInput.value = seq;
        this.revInput.dispatchEvent(new Event("input"));
      }
    }
  }

  /**
   * Render (or re-render) the primer_bind prefill row inside
   * `primerPrefillContainer`. Called on initial build and whenever the
   * template dropdown changes.
   *
   * For each `primer_bind` feature on the selected template plasmid, a pill
   * button is rendered. Clicking it extracts the feature's sequence (respecting
   * strand) and prefills either the forward or reverse primer input depending
   * on the feature's strand:
   *   strand +1 → forward primer
   *   strand -1 → reverse primer
   */
  private renderPrimerBindPrefill(): void {
    if (!this.primerPrefillContainer) return;
    this.libraryPickerPending = this.renderSavedPrimerPickers();

    // Remove the old prefill element if present.
    this.primerPrefillEl?.remove();
    this.primerPrefillEl = null;

    const tmpl = this.currentTemplate;
    if (!tmpl) return;

    const primerBindFeatures = tmpl.features.filter(
      (f) => f.type === "primer_bind",
    );

    if (primerBindFeatures.length === 0) return;

    const row = this.primerPrefillContainer.createDiv({
      cls: "molbio-pcr-prefill-row",
    });
    this.primerPrefillEl = row;

    row.createSpan({
      text: `Annotated primer features (${primerBindFeatures.length}):`,
      cls: "molbio-pcr-prefill-label",
    });

    for (const f of primerBindFeatures) {
      const strandLabel = f.strand === -1 ? "\u2212" : "+";
      const primerSide = f.strand === -1 ? "reverse" : "forward";
      const btn = row.createEl("button", {
        text: `Use ${f.name} as ${primerSide}`,
        cls: "molbio-pcr-prefill-btn",
        attr: {
          type: "button",
          "aria-label": `Use ${f.name} as ${primerSide} primer`,
          "aria-description": `${f.start}\u2026${f.end} strand ${strandLabel} \u2014 set ${primerSide} primer from this annotation`,
          "data-full-text": `${f.start}\u2026${f.end} strand ${strandLabel} \u2014 set ${primerSide} primer from this annotation`,
        },
      });
      btn.addEventListener("click", () => {
        const seq = featureSequence(tmpl, f);
        if (!seq) {
          notify.warn(`"${f.name}" has no extractable sequence (template has no sequence data).`);
          return;
        }
        if (f.strand === -1) {
          this.revPrimerValue = seq;
          if (this.revInput) {
            this.revInput.value = seq;
            this.revInput.dispatchEvent(new Event("input"));
          }
          notify.ok(`Reverse primer set from \u201c${f.name}\u201d.`);
        } else {
          this.fwdPrimerValue = seq;
          if (this.fwdInput) {
            this.fwdInput.value = seq;
            this.fwdInput.dispatchEvent(new Event("input"));
          }
          notify.ok(`Forward primer set from \u201c${f.name}\u201d.`);
        }
      });
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  /** Saved oligos are offered only on the strand on which their 3′ region binds. */
  private async renderSavedPrimerPickers(): Promise<void> {
    const generation = this.libraryPickerGeneration = (this.libraryPickerGeneration ?? 0) + 1;
    this.libraryPrefillEl?.remove();
    this.libraryPrefillEl = null;
    const previousPrimers = this.savedPrimers ??= {};
    this.savedPrimerSync = {};
    const container = this.primerPrefillContainer;
    const template = this.currentTemplate;
    if (!container || !template?.sequence) { this.savedPrimers = {}; return; }
    try {
      const file = findActivePrimerLibraryFile(this.app);
      if (!file) { this.savedPrimers = {}; return; }
      const { primers } = parsePrimerLibrary(await this.app.vault.read(file));
      if (generation !== this.libraryPickerGeneration || template !== this.currentTemplate) return;
      const row = container.createDiv({ cls: "molbio-pcr-prefill-row molbio-pcr-prefill-row--saved" });
      this.libraryPrefillEl = row;
      for (const direction of ["forward", "reverse"] as const) {
        const previous = previousPrimers?.[direction];
        const isPrevious = (primer: LibraryPrimer) => primer.name === previous?.name && primer.sequence === previous.sequence;
        const matching = primers.filter(primer => this.showAllPrimers || isPrevious(primer)
          || findPcrPrimerBindings(template, primer.sequence, direction, this.maxMismatchesValue).length > 0);
        const label = row.createEl("label", { cls: "molbio-pcr-prefill-label", text: direction === "forward" ? "Saved forward primer" : "Saved reverse primer" });
        const select = label.createEl("select", {
          cls: "molbio-pcr-select",
          attr: { "aria-label": `Saved ${direction} primer` },
        });
        select.createEl("option", { text: matching.length ? "Choose a saved primer…" : "No saved primers bind", attr: { value: "" } });
        matching.forEach((primer, index) => select.createEl("option", { text: primer.name, attr: { value: String(index) } }));
        const index = matching.findIndex(isPrevious);
        select.value = index < 0 ? "" : String(index);
        const sync = () => {
          const input = direction === "forward" ? this.fwdInput : this.revInput;
          const sequence = input?.value.replace(/\s+/g, "").toUpperCase();
          const selected = select.value ? matching[Number(select.value)] : undefined;
          const primer = selected?.sequence === sequence ? selected : matching.find(primer => primer.sequence === sequence);
          select.value = primer ? String(matching.indexOf(primer)) : "";
          if (primer) this.savedPrimers[direction] = { ...primer, path: file.path };
          else delete this.savedPrimers[direction];
        };
        this.savedPrimerSync[direction] = sync;
        sync();
        select.disabled = matching.length === 0;
        select.addEventListener("change", () => {
          if (!select.value) return;
          const primer = matching[Number(select.value)];
          rememberPrimerLibrary(this.app, file.path);
          const input = direction === "forward" ? this.fwdInput : this.revInput;
          if (!primer || !input) return;
          input.value = primer.sequence;
          sync();
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
      }
      // Last in the row, so the keyboard reaches it in the order it is drawn.
      const allLabel = row.createEl("label");
      const all = allLabel.createEl("input", { type: "checkbox" });
      all.checked = this.showAllPrimers;
      allLabel.append("Show all library primers");
      all.addEventListener("change", () => { this.showAllPrimers = all.checked; void this.renderSavedPrimerPickers(); });
    } catch {
      if (generation === this.libraryPickerGeneration) this.savedPrimers = {};
      /* Manual entry remains available. */
    }
  }

  // Inline "Design primers" picker — wires designPrimerPairs() so users with no
  // primers in mind don't have to leave the modal, run the global Design
  // Primers command, then come back. The picker is an inline disclosure
  // panel (not a nested modal) so the existing template/prefill/swap UI
  // stays visible and the user keeps their flow.
  // ──────────────────────────────────────────────────────────────────────────

  private toggleDesignPicker(): void {
    this.designGeneration = (this.designGeneration ?? 0) + 1;
    if (!this.designPickerContainer) return;
    if (this.designPickerOpen) {
      this.designPickerContainer.empty();
      this.designPickerOpen = false;
      this.designPickerButton?.setAttribute("aria-expanded", "false");
      this.designPickerButton?.focus();
      return;
    }
    this.designPickerOpen = true;
    this.designPickerButton?.setAttribute("aria-expanded", "true");
    this.renderDesignPicker();
  }

  /** Build the inline picker: target chooser (feature dropdown or manual
   *  start/end), Design button, and a result region for the top pairs. */
  private renderDesignPicker(): void {
    const container = this.designPickerContainer;
    if (!container) return;
    container.empty();

    const tmpl = this.currentTemplate;
    if (!tmpl || !tmpl.sequence) {
      container.createDiv({
        cls: "molbio-pcr-design-error",
        text: "Selected template has no sequence — designing primers requires raw DNA.",
      });
      return;
    }
    const tLen = tmpl.sequence.length;

    const panel = container.createDiv({
      cls: "molbio-pcr-design-panel",
      attr: { role: "region", "aria-labelledby": "molbio-pcr-design-title" },
    });
    panel.createDiv({
      cls: "molbio-pcr-design-title",
      text: "Design primer pair",
      attr: { id: "molbio-pcr-design-title" },
    });

    // ── Target chooser ────────────────────────────────────────────────────
    const targetRow = panel.createDiv({ cls: "molbio-pcr-design-row" });
    targetRow.createEl("label", {
      text: "Amplify",
      cls: "molbio-pcr-label",
      attr: { for: "molbio-pcr-design-target" },
    });
    const targetSelect = targetRow.createEl("select", {
      cls: "molbio-pcr-select",
      attr: {
        id: "molbio-pcr-design-target",
        name: "pcr-design-target",
        autocomplete: "off",
        "aria-label": "Amplification target",
      },
    });

    const fullOpt = targetSelect.createEl("option", { text: `Entire template (1..${tLen})` });
    fullOpt.value = "__full__";
    fullOpt.selected = true;
    // Default to what the user selected in the workbench: the whole feature,
    // else a selected range, else the entire template.
    const selection = this.openingSelectionContext ?? resolveActiveWorkbenchSelectionContext(this.app);
    const selectionOnTemplate = selection?.filePath === this.availablePlasmids[this.selectedPlasmidIdx]?.path
      ? selection : null;
    const selectedFeature = selectionOnTemplate?.feature ?? null;
    let selectedTargetFound = false;

    // Feature options.
    const features: Feature[] = tmpl.features ?? [];
    for (let i = 0; i < features.length; i++) {
      const f = features[i];
      const opt = targetSelect.createEl("option", {
        text: `${f.name} (${f.type}, ${f.start}..${f.end})`,
      });
      opt.value = `feat:${i}`;
      // A gene and its CDS often share a name and span; match the type and id
      // too, so the target names the feature that is selected.
      if (
        !selectedTargetFound && selectedFeature
        && f.start === selectedFeature.startBp && f.end === selectedFeature.endBp && f.name === selectedFeature.name
        && (!selectedFeature.type || f.type === selectedFeature.type)
        && (!selectedFeature.id || !f.id || f.id === selectedFeature.id)
      ) {
        fullOpt.selected = false;
        opt.selected = true;
        selectedTargetFound = true;
      }
    }

    // Manual coords option.
    const manualOpt = targetSelect.createEl("option", { text: "Manual coordinates…" });
    manualOpt.value = "__manual__";

    // ── Manual coord inputs (hidden unless "Manual coordinates" is picked) ─
    const manualRow = panel.createDiv({ cls: "molbio-pcr-design-row molbio-pcr-design-manual-row" });
    manualRow.hide();
    manualRow.createEl("label", {
      text: "Start (1..)",
      cls: "molbio-pcr-label",
      attr: { for: "molbio-pcr-design-start" },
    });
    const startInput = manualRow.createEl("input", {
      type: "number",
      cls: "molbio-pcr-input molbio-pcr-input--small",
      attr: {
        id: "molbio-pcr-design-start",
        name: "pcr-design-start",
        min: "1",
        max: String(tLen),
        "aria-label": "Manual target start",
      },
    });
    startInput.value = "1";
    manualRow.createEl("label", {
      text: "End",
      cls: "molbio-pcr-label",
      attr: { for: "molbio-pcr-design-end" },
    });
    const endInput = manualRow.createEl("input", {
      type: "number",
      cls: "molbio-pcr-input molbio-pcr-input--small",
      attr: {
        id: "molbio-pcr-design-end",
        name: "pcr-design-end",
        min: "1",
        max: String(tLen),
        "aria-label": "Manual target end",
      },
    });
    endInput.value = String(tLen);
    const selectedRange = selectionOnTemplate?.range;
    if (!selectedTargetFound && selectedRange && (selectedRange.startBp < selectedRange.endBp || tmpl.topology === "circular")
      && selectedRange.startBp >= 1 && selectedRange.startBp <= tLen && selectedRange.endBp >= 1 && selectedRange.endBp <= tLen && selectedRange.lengthBp >= 40) {
      fullOpt.selected = false;
      manualOpt.selected = true;
      startInput.value = String(selectedRange.startBp);
      endInput.value = String(selectedRange.endBp);
      manualRow.style.removeProperty("display");
    }

    targetSelect.addEventListener("change", () => {
      manualRow.style.display = targetSelect.value === "__manual__" ? "" : "none";
    });

    // ── 5' tails: a restriction site behind a 4–6 nt clamp, plus any free
    // sequence (a Gibson overlap, a tag). Written 5'→3' ahead of the primer.
    const tails = (["Forward", "Reverse"] as const).map((direction) => {
      const row = panel.createDiv({ cls: "molbio-pcr-design-row molbio-pcr-design-tail-row" });
      row.createSpan({ cls: "molbio-pcr-label", text: `${direction} 5' tail` });
      const site = row.createEl("select", {
        cls: "molbio-pcr-select molbio-pcr-tail-site",
        attr: { "aria-label": `${direction} tail restriction site` },
      });
      site.createEl("option", { text: "No site", value: "" });
      for (const enzyme of COMMON_ENZYMES.filter((e) => /^[ACGT]+$/.test(e.recognition))) {
        site.createEl("option", { text: `${enzyme.name} (${enzyme.recognition})`, value: enzyme.recognition });
      }
      const clamp = row.createEl("input", {
        type: "text",
        cls: "molbio-pcr-input molbio-pcr-tail-clamp",
        value: "ATAT",
        attr: { "aria-label": `${direction} clamp (4–6 nt)`, placeholder: "Clamp", spellcheck: "false", autocapitalize: "characters" },
      });
      const extra = row.createEl("input", {
        type: "text",
        cls: "molbio-pcr-input molbio-pcr-tail-extra",
        attr: { "aria-label": `${direction} extra tail sequence`, placeholder: "Extra 5' bases (optional)", spellcheck: "false", autocapitalize: "characters" },
      });
      return { site, clamp, extra };
    });
    panel.createDiv({
      cls: "molbio-pcr-design-status",
      text: "Each tail is written as clamp, site, then extra bases, ahead of the primer. The clamp is used only with a site.",
    });

    // ── Action row ────────────────────────────────────────────────────────
    const actionRow = panel.createDiv({ cls: "molbio-pcr-design-row molbio-pcr-design-action-row" });
    const designGoBtn = actionRow.createEl("button", {
      text: "Generate candidates",
      cls: "molbio-pcr-swap-btn mod-cta",
      attr: { type: "button" },
    });
    const closeBtn = actionRow.createEl("button", {
      text: "Cancel design",
      cls: "molbio-pcr-swap-btn",
      attr: { type: "button" },
    });
    closeBtn.addEventListener("click", () => this.toggleDesignPicker());

    // ── Results region ────────────────────────────────────────────────────
    const resultEl = panel.createDiv({
      cls: "molbio-pcr-design-results",
      attr: { "aria-live": "polite" },
    });

    const invalidateDesign = () => {
      this.clearRenderedResultsAfterInputChange();
      resultEl.empty();
    };
    for (const control of [targetSelect, startInput, endInput, ...tails.flatMap(({ site, clamp, extra }) => [site, clamp, extra])]) {
      control.addEventListener("input", invalidateDesign);
      control.addEventListener("change", invalidateDesign);
    }

    designGoBtn.addEventListener("click", () => {
      const range = this.resolveDesignTarget(
        tmpl,
        targetSelect.value,
        features,
        startInput.value,
        endInput.value,
      );
      if (!range) {
        resultEl.empty();
        resultEl.createDiv({
          cls: "molbio-pcr-design-error",
          text: `Choose a target range within the template${tmpl.topology === "circular" ? "." : " with start ≤ end."}`,
        });
        return;
      }
      try {
        const tailSequences = tails.map(({ site, clamp, extra }) => {
          const free = extra.value.toUpperCase().replace(/\s+/g, "");
          if (free && !/^[ACGT]+$/.test(free)) throw new Error("Tail sequence must contain only A, C, G and T.");
          return site.value ? restrictionSiteTail(site.value, clamp.value, free) : free;
        });
        const feature = targetSelect.value.startsWith("feat:") ? features[Number(targetSelect.value.slice(5))] : undefined;
        this.designTargetName = feature?.name ?? primerTargetForRange(tmpl, range.start, range.end);
        this.runDesignAndRender(tmpl.sequence!, range.start, range.end, resultEl, tailSequences, tmpl.topology);
      } catch (error) {
        resultEl.empty();
        resultEl.createDiv({ cls: "molbio-pcr-design-error", text: formatError(error) });
      }
    });
  }

  /** Resolve the user's target choice into 1-based [start, end] on the
   *  template. Returns null on invalid input. */
  private resolveDesignTarget(
    tmpl: Plasmid,
    selectValue: string,
    features: Feature[],
    startStr: string,
    endStr: string,
  ): { start: number; end: number } | null {
    const tLen = tmpl.sequence?.length ?? 0;
    if (tLen === 0) return null;

    if (selectValue === "__full__") {
      return { start: 1, end: tLen };
    }
    if (selectValue === "__manual__") {
      const s = parseInt(startStr, 10);
      const e = parseInt(endStr, 10);
      if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
      if (s < 1 || e < 1 || s > tLen || e > tLen || (s > e && tmpl.topology !== "circular")) return null;
      return { start: s, end: e };
    }
    if (selectValue.startsWith("feat:")) {
      const idx = parseInt(selectValue.slice(5), 10);
      const f = features[idx];
      if (!f) return null;
      return { start: f.start, end: f.end };
    }
    return null;
  }

  /** Design primers at the exact target boundaries and render candidates as clickable
   *  cards. Clicking a card populates the forward/reverse primer inputs and
   *  re-fires their "input" event so the primer-status chip row recomputes. */
  private runDesignAndRender(
    template: string,
    targetStart: number,
    targetEnd: number,
    resultEl: HTMLElement,
    tails: string[] = ["", ""],
    topology?: Plasmid["topology"],
  ): void {
    this.designGeneration = (this.designGeneration ?? 0) + 1;
    const assertDesignCurrent = captureCloningInputGuard(() => this.designGeneration);
    const isCurrent = () => {
      try { assertDesignCurrent(); return true; } catch { return false; }
    };
    resultEl.empty();
    resultEl.createDiv({
      cls: "molbio-pcr-design-status",
      text: `Designing primers for ${targetStart}..${targetEnd} (${(targetEnd - targetStart + template.length) % template.length + 1} bp)…`,
    });

    // Endpoint primer design is synchronous but can take a moment on long
    // amplicons. setTimeout(0) alone doesn't guarantee a paint between the
    // status write and the sync compute; chain rAF → setTimeout so the
    // browser commits a frame containing "Searching…" before we block.
    const runDesign = () => {
      if (!isCurrent()) return;
      let pairs: PrimerPair[] = [];
      try {
        const pair = designPcrEndpointPrimers(template, targetStart, targetEnd, { topology });
        pair.forward.seq = tails[0] + pair.forward.seq;
        pair.reverse.seq = tails[1] + pair.reverse.seq;
        pair.productSize += tails[0].length + tails[1].length;
        pairs = [pair];
      } catch (err) {
        resultEl.empty();
        resultEl.createDiv({
          cls: "molbio-pcr-design-error",
          text: `Primer design failed: ${formatError(err)}`,
        });
        return;
      }

      resultEl.empty();
      if (pairs.length === 0) {
        resultEl.createDiv({
          cls: "molbio-pcr-design-empty",
          text: "No primer pairs matched the default design constraints. Choose a shorter feature or manual region.",
        });
        return;
      }

      resultEl.createDiv({
        cls: "molbio-pcr-design-status",
        text: pairs.length === 1
          ? "Primers start exactly at the target ends. Click the pair to use it."
          : `${pairs.length} candidate pairs. Click one to use it.`,
      });

      const list = resultEl.createDiv({ cls: "molbio-pcr-design-list" });
      for (const pair of pairs) {
        const card = list.createDiv({ cls: "molbio-pcr-design-card" });
        const summary = card.createDiv({ cls: "molbio-pcr-design-summary" });
        summary.createSpan({
          cls: "molbio-pcr-design-score",
          text: `score ${pair.overallScore.toFixed(0)}`,
        });
        summary.createSpan({
          cls: "molbio-pcr-design-size",
          text: `${pair.productSize} bp`,
        });
        summary.createSpan({
          cls: "molbio-pcr-design-tm",
          text: `Tm ${pair.forward.quality.tm.toFixed(1)}/${pair.reverse.quality.tm.toFixed(1)} °C`,
        });
        summary.createSpan({
          cls: "molbio-pcr-design-gc",
          text: `GC ${(pair.forward.quality.gc * 100).toFixed(1)}/${(pair.reverse.quality.gc * 100).toFixed(1)}%`,
        });
        summary.createSpan({
          cls: "molbio-pcr-design-specificity",
          text: `template specificity ${pair.specificityScore.toFixed(0)}%`,
        });

        const warnings = primerPairRowWarnings(pair);
        if (warnings.length > 0) {
          const list = card.createEl("ul", { cls: "molbio-primer-warnings" });
          for (const warning of warnings) list.createEl("li", { text: warning });
        }

        const seqs = card.createDiv({ cls: "molbio-pcr-design-seqs" });
        seqs.createDiv({
          cls: "molbio-pcr-design-seq",
          text: `F: ${pair.forward.seq}`,
        });
        seqs.createDiv({
          cls: "molbio-pcr-design-seq",
          text: `R: ${pair.reverse.seq}`,
        });

        card.setAttribute("tabindex", "0");
        card.setAttribute("role", "button");
        card.setAttribute(
          "aria-label",
          `Use primer pair, ${pair.productSize} base pair product, score ${pair.overallScore.toFixed(0)}, ` +
            `template specificity ${pair.specificityScore.toFixed(0)} percent`,
        );
        const applyPair = () => { if (isCurrent()) this.applyDesignedPair(pair); };
        card.addEventListener("click", applyPair);
        card.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            applyPair();
          }
        });
      }
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => setTimeout(runDesign, 0));
    } else {
      setTimeout(runDesign, 0);
    }
  }

  /** Populate the forward+reverse primer inputs from a chosen designed pair
   *  and re-fire the "input" event on each so the existing primer-status
   *  chip row (length/Tm/GC/dimer/hairpin) re-renders. */
  private applyDesignedPair(pair: PrimerPair): void {
    this.setPrimerPair({ fwd: pair.forward.seq, rev: pair.reverse.seq, targetName: this.designTargetName });
    notify.ok(`Primer pair applied (${pair.productSize} bp, Tm ~${pair.forward.quality.tm.toFixed(0)} °C).`);
    // Collapse the picker so the user can review the populated primers and
    // hit Run PCR without scrolling past the candidate list.
    if (this.designPickerOpen) {
      this.toggleDesignPicker();
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // PCR execution
  // ──────────────────────────────────────────────────────────────────────────

  private async runPcr(resultsEl: HTMLElement): Promise<void> {
    const generation = this.pcrGeneration = (this.pcrGeneration ?? 0) + 1;
    clearObsidianTooltips();
    // The previous result actions are being replaced by this preview. Their
    // run IDs must not be reused for a new intentional PCR operation.
    this.nativeSavePlans.clear();
    // Keep the existing result area steady while inputs and template source
    // load asynchronously, then swap in this run's output atomically.
    this.setPcrResultsPending(resultsEl, true);

    const beginCommit = (): void => {
      this.setPcrResultsPending(resultsEl, false);
      resultsEl.empty();
      // Every branch below renders real output or an error, so drop the pre-run well look here.
      resultsEl.removeClass("molbio-results-well");
      this.contentEl.querySelector<HTMLElement>(".molbio-pcr-run-hint")?.setText("");
      this.runBtn?.addClass("mod-cta");
    };

    await this.libraryPickerPending;
    if (generation !== this.pcrGeneration) return;

    let vp = this.availablePlasmids[this.selectedPlasmidIdx];
    if (!vp) {
      beginCommit();
      resultsEl.createEl("p", { text: "No template selected.", cls: "molbio-pcr-error" });
      return;
    }
    let sourceSnapshot: VaultPlasmidSourceSnapshot;
    try {
      sourceSnapshot = await captureVaultPlasmidSource(this.app, vp);
      if (generation !== this.pcrGeneration) return;
      vp = vaultPlasmidFromSourceSnapshot(vp, sourceSnapshot);
      this.availablePlasmids = this.availablePlasmids.map((candidate) =>
        candidate.path === vp.path ? vp : candidate,
      );
    } catch (err) {
      if (generation !== this.pcrGeneration) return;
      beginCommit();
      resultsEl.createEl("p", {
        text: err instanceof Error ? err.message : String(err),
        cls: "molbio-pcr-error",
      });
      return;
    }

    beginCommit();

    if (!isPcrSourceEligible(vp)) {
      const staleIndex = this.selectedPlasmidIdx;
      const select = this.templateSelect;
      const option = select?.querySelector<HTMLOptionElement>(
        `option[value="${staleIndex}"]`,
      );
      if (option) {
        option.setText(
          pcrSourceOptionLabel(
            vp,
            this.availablePlasmids.filter((candidate) => candidate.name === vp.name).length > 1,
          ),
        );
        option.disabled = true;
      }

      const replacement = pickPcrSourceIndex(this.availablePlasmids, null, null);
      if (select && replacement !== -1 && replacement !== staleIndex) {
        this.selectedPlasmidIdx = replacement;
        select.value = String(replacement);
        select.dispatchEvent(new Event("change"));
      } else {
        // The stale option is now disabled without a change event.
        this.templatePicker?.refresh();
      }
      resultsEl.empty();
      resultsEl.createEl("p", {
        text: replacement !== -1 && replacement !== staleIndex
          ? `“${vp.name}” no longer has a sequence. Select or review the replacement template, then run PCR again.`
          : `“${vp.name}” no longer has a sequence. Add a sequence before running PCR.`,
        cls: "molbio-pcr-error",
        attr: { role: "alert" },
      });
      return;
    }

    const fwd = this.fwdPrimerValue.trim().replace(/\s+/g, "");
    const rev = this.revPrimerValue.trim().replace(/\s+/g, "");

    if (!fwd) {
      resultsEl.createEl("p", { text: "Enter a forward primer sequence.", cls: "molbio-pcr-error" });
      return;
    }
    if (!rev) {
      resultsEl.createEl("p", { text: "Enter a reverse primer sequence.", cls: "molbio-pcr-error" });
      return;
    }

    let guardedInput: ReturnType<typeof normalizeBridgePcrInput>;
    try {
      guardedInput = normalizeBridgePcrInput(vp.plasmid, fwd, rev, this.maxMismatchesValue);
    } catch (err) {
      resultsEl.createEl("p", {
        text: err instanceof Error ? err.message : String(err),
        cls: "molbio-pcr-error",
      });
      return;
    }

    const input: PcrInput = {
      forwardPrimer: guardedInput.forwardPrimer,
      reversePrimer: guardedInput.reversePrimer,
      template: { ...vp.plasmid, sequence: guardedInput.templateSequence },
      maxMismatches: guardedInput.maxMismatches,
    };

    // Once the primers are valid, make room for the result. If a shortcut
    // ran PCR from inside the designer, keep focus on a surviving control.
    if (this.designPickerOpen) {
      this.designGeneration = (this.designGeneration ?? 0) + 1;
      if (this.designPickerContainer?.contains(this.designPickerContainer.ownerDocument.activeElement)) {
        this.designPickerButton?.focus();
      }
      this.designPickerContainer?.empty();
      this.designPickerOpen = false;
      this.designPickerButton?.setAttribute("aria-expanded", "false");
    }

    const result = simulatePcr(input);
    for (const warning of result.warnings ?? []) resultsEl.createEl("p", { cls: "molbio-pcr-hint", text: warning });

    if (!result.ok || result.products.length === 0) {
      const msg = result.error ?? "No PCR products found.";
      const box = resultsEl.createDiv({ cls: "molbio-pcr-no-products" });
      box.createEl("p", { text: msg, cls: "molbio-pcr-error" });
      if (result.lowTmAnnealing) {
        // The primer binds, too weakly: offer the designer, not the strand checklist.
        box.createEl("button", { text: "Design primers", attr: { type: "button" } }).addEventListener("click", () => {
          if (!this.designPickerOpen) this.toggleDesignPicker();
          const first = this.designPickerContainer?.querySelector("select");
          first?.focus();
          first?.scrollIntoView({ block: "nearest" });
        });
        return;
      }

      // Diagnostic hints.
      const hint = box.createEl("p", { cls: "molbio-pcr-hint" });
      hint.setText(
        "Diagnostic: check that the forward primer matches the top strand and the " +
        "reverse primer matches the bottom strand (or increase max mismatches).",
      );
      // Failed run: keep the draft so the user can refine and retry
      // without re-typing. Mirrors Strategy Canvas: draft survives until
      // the user explicitly discards it or saves a product.
      return;
    }

    // Simulation is a preview; keep its inputs recoverable until a product is saved.
    this.scheduleDraftSave();
    this.dismissRestoreBanner();

    // ── Product summary ───────────────────────────────────────────────────
    // The primer cards above already show each primer's length and Tm.
    const summary = resultsEl.createEl("p", { cls: "molbio-pcr-summary" });
    const n = result.products.length;
    // Primer Tm is the same across all products (same primers), so use first product.
    const p0 = result.products[0];
    this.primerAnnealingTms = { forward: p0.forwardTm, reverse: p0.reverseTm };
    summary.setText(`${n} product${n === 1 ? "" : "s"} found`);
    // With products on screen, saving one is the next step: Create note is filled, Run is not.
    this.runBtn?.removeClass("mod-cta");

    // The per-product actions live in each row's expandable detail; a single
    // product opens at once, so only a longer list needs the hint.
    if (n > 1) {
      resultsEl.createEl("p", {
        cls: "molbio-pcr-hint molbio-pcr-handoff-hint",
        text: "Select a row for actions, binding sites, and off-target review.",
      });
    }

    // ── Product table ─────────────────────────────────────────────────────
    const tableScroll = resultsEl.createDiv({
      cls: "molbio-pcr-table-scroll",
      attr: { role: "region", "aria-labelledby": "molbio-pcr-products-title", tabindex: "0" },
    });
    tableScroll.createSpan({ cls: "molbio-sr-only", text: "PCR products", attr: { id: "molbio-pcr-products-title" } });
    const table = tableScroll.createEl("table", { cls: "molbio-pcr-table" });
    const thead = table.createEl("thead");
    const hrow = thead.createEl("tr");
    for (const col of ["#", "Size (bp)", "Annealing Tm fwd (\u00b0C)", "Annealing Tm rev (\u00b0C)", "GC%", "Template position", "Features"]) {
      hrow.createEl("th", {
        text: col,
        ...(col.startsWith("Annealing Tm") ? { attr: { title: PRIMER_TM_METHOD } } : {}),
      });
    }
    const tbody = table.createEl("tbody");

    const assertInputsCurrent = captureCloningInputGuard(() => this.pcrGeneration);
    result.products.forEach((product, idx) => {
      // One intentional run is created at preview time for each product.
      // The Create button keeps this unique ID across duplicate clicks and
      // collision retries; a new preview deliberately receives a new run.
      const nativeRun = buildPcrNativeCloningRun(product, idx, sourceSnapshot, input, vp.name, this.savedPrimers);
      // Main row
      const tr = tbody.createEl("tr", { cls: "molbio-pcr-product-row" });
      const detailId = `molbio-pcr-product-detail-${idx + 1}`;
      tr.setAttribute("tabindex", "0");
      tr.setAttribute("role", "button");
      tr.setAttribute("aria-expanded", "false");
      tr.setAttribute("aria-controls", detailId);
      tr.setAttribute("aria-label", `PCR product ${idx + 1}, ${product.length.toLocaleString()} bp. Press Enter to review details.`);
      tr.createEl("td", { text: String(idx + 1) });
      tr.createEl("td", { text: product.length.toLocaleString() });
      tr.createEl("td", {
        text: isNaN(product.forwardTm) ? "\u2014" : product.forwardTm.toFixed(1),
        ...(Number.isFinite(product.forwardTm) ? { attr: { title: PRIMER_TM_METHOD } } : {}),
      });
      tr.createEl("td", {
        text: isNaN(product.reverseTm) ? "\u2014" : product.reverseTm.toFixed(1),
        ...(Number.isFinite(product.reverseTm) ? { attr: { title: PRIMER_TM_METHOD } } : {}),
      });
      tr.createEl("td", { text: product.gcPercent.toFixed(1) });
      const position = tr.createEl("td", { text: `${product.templateStart.toLocaleString()}..${product.templateEnd.toLocaleString()}` });
      if (vp.plasmid.topology === "circular" && product.templateEnd < product.templateStart) {
        position.createSpan({ cls: "molbio-pcr-wrap-badge", text: " (wraps origin)" });
      }
      tr.createEl("td", { text: String(product.features.length) });

      // Keep details outside the summary table's horizontal scroller.
      const detailTr = resultsEl.createDiv({ cls: "molbio-pcr-detail-row is-hidden" });
      detailTr.id = detailId;
      const detailTd = detailTr.createDiv({ cls: "molbio-pcr-detail-cell" });

      // Toggle on click
      let expanded = false;
      const toggleDetail = (reveal = true) => {
        clearObsidianTooltips();
        expanded = !expanded;
        detailTr.toggleClass("is-hidden", !expanded);
        tr.toggleClass("is-expanded", expanded);
        tr.setAttribute("aria-expanded", String(expanded));
        if (expanded && detailTd.childElementCount === 0) {
          this.buildProductDetail(
            detailTd,
            product,
            idx,
            vp,
            this.resolveVaultFile(vp),
            sourceSnapshot,
            nativeRun,
            assertInputsCurrent,
          );
        }
        if (expanded && reveal) {
          requestAnimationFrame(() => detailTr.scrollIntoView({ block: "nearest" }));
        }
      };
      tr.addEventListener("click", () => toggleDetail());
      tr.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          toggleDetail();
        }
      });
      // One product: its actions show at once, without moving focus or the scroll.
      if (n === 1) toggleDetail(false);
    });

    const pairFooter = resultsEl.createDiv({ cls: "molbio-pcr-pair-save-footer" });
    this.createLibrarySaveButton(pairFooter, "pair");
    void this.updateLibrarySaveButtons();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Product detail panel
  // ──────────────────────────────────────────────────────────────────────────

  private buildProductDetail(
    container: HTMLElement,
    product: PcrProduct,
    idx: number,
    sourceVp: VaultPlasmid,
    sourceFile: TFile | undefined,
    sourceSnapshot: VaultPlasmidSourceSnapshot,
    nativeRun: NativeCloningRun,
    assertInputsCurrent = captureCloningInputGuard(() => this.pcrGeneration),
  ): void {
    // Sequence section.
    const seqSection = container.createDiv({ cls: "molbio-pcr-detail-section" });
    seqSection.createEl("h4", { text: "Sequence" });
    const seqPre = seqSection.createEl("pre", { cls: "molbio-pcr-sequence" });
    // Format in 60-char lines; a primer's 5' tail is tinted apart from its binding part.
    const sites = pcrSitesOf(nativeRun);
    renderProductSequence(seqPre, product.sequence, sites);
    if (sites) renderPrimerSites(seqSection, sites);

    // Features section.
    if (product.features.length > 0) {
      const featSection = container.createDiv({ cls: "molbio-pcr-detail-section" });
      featSection.createEl("h4", { text: "Features within product" });
      const ftable = featSection.createEl("table", { cls: "molbio-pcr-feature-table" });
      const fhead = ftable.createEl("thead").createEl("tr");
      for (const col of ["Name", "Type", "Start", "End", "Strand"]) {
        fhead.createEl("th", { text: col });
      }
      const fbody = ftable.createEl("tbody");
      for (const feat of product.features) {
        const ftr = fbody.createEl("tr");
        ftr.createEl("td", { text: feat.name });
        ftr.createEl("td", { text: feat.type });
        ftr.createEl("td", { text: String(feat.start) });
        ftr.createEl("td", { text: String(feat.end) });
        ftr.createEl("td", { text: feat.strand === 1 ? "+" : feat.strand === -1 ? "\u2212" : "." });
      }
    } else {
      const featSection = container.createDiv({ cls: "molbio-pcr-detail-section" });
      featSection.createEl("p", { text: "No template features fall within this product.", cls: "molbio-pcr-hint" });
    }

    const nameRow = container.createDiv({ cls: "molbio-pcr-detail-section" });
    nameRow.createEl("label", { text: "Product name", attr: { for: `molbio-pcr-product-name-${idx}` } });
    const productNameInput = nameRow.createEl("input", {
      cls: "molbio-pcr-input molbio-pcr-product-name",
      attr: { id: `molbio-pcr-product-name-${idx}`, type: "text" },
    });
    productNameInput.value = suggestedPcrProductName(sourceVp.name, this.fwdPrimerValue, this.revPrimerValue, idx);

    const productName = () => productNameInput.value.trim() || suggestedPcrProductName(sourceVp.name, this.fwdPrimerValue, this.revPrimerValue, idx);
    const destination = nameRow.createDiv({ cls: "molbio-modal-hint" });
    const updatePath = () => destination.setText(`Saves to: ${generatedOutputName(this.app, productName(), {
      fallback: "pcr-product", displayMax: 34, fileStemMax: 48, folder: generatedOutputFolder(this.app, sourceSnapshot.path),
    }).filePath}`);
    updatePath();
    productNameInput.addEventListener("input", updatePath);
    const cycling = [product.forwardTm, product.reverseTm, this.fwdPrimerValue.trim().length - (product.forwardTail?.length ?? 0),
      this.revPrimerValue.trim().length - (product.reverseTail?.length ?? 0), product.length] as const;
    nameRow.createDiv({ cls: "molbio-modal-hint", text: pcrCyclingEstimate(this.polymerase, ...cycling),
      attr: { "data-pcr-cycling": JSON.stringify(cycling) } });

    // Action buttons.
    const actionsSection = container.createDiv({ cls: "molbio-pcr-detail-actions" });

    const copyBtn = actionsSection.createEl("button", {
      text: "Copy sequence",
      cls: "molbio-pcr-action-btn",
      attr: { type: "button" },
    });
    copyBtn.addEventListener("click", () => {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard
          .writeText(product.sequence)
          .then(() => notify.copied("product sequence"))
          .catch(() => notify.copyFailed("manual"));
      } else {
        notify.copyFailed("no-api");
      }
    });

    const noteBtn = actionsSection.createEl("button", {
      text: "Create note",
      cls: "molbio-pcr-action-btn mod-cta",
      attr: { type: "button" },
    });
    noteBtn.addEventListener("click", () => {
      // Route through withBusyButton so aria-busy + label swap +
      // finally cleanup is consistent with every other Create button.
      const requestedName = productNameInput.value;
      void withBusyButton(noteBtn, "Creating…", async () => {
        await afterFirstPaint();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        await this.createProductNote(product, idx, sourceVp, sourceSnapshot, nativeRun, requestedName, assertInputsCurrent);
      });
    });

    const ligateBtn = actionsSection.createEl("button", {
      text: "Ligate",
      cls: "molbio-pcr-handoff-btn",
      attr: {
        type: "button",
        "aria-label": `Ligate PCR product ${idx + 1} as an insert in a new ligation`,
        "aria-description": "Use this PCR product as insert in a new Ligation",
      },
    });
    ligateBtn.addEventListener("click", () => {
      this.closeNow();
      new LigationModal(this.app, {
        preloadedInsert: {
          name: productName(),
          isPcrProduct: true,
          sequence: product.sequence,
          topology: "linear",
          sourceFile,
          sourceSnapshot,
          ...(product.features.length > 0
            ? { features: product.features.map((feature) => ({ ...feature })) }
            : {}),
        },
      }).open();
    });

    const gibsonBtn = actionsSection.createEl("button", {
      text: "Gibson",
      cls: "molbio-pcr-handoff-btn",
      attr: {
        type: "button",
        "aria-label": `Gibson assemble PCR product ${idx + 1} in a new Gibson assembly`,
        "aria-description": "Use this PCR product in a new Gibson Assembly",
      },
    });
    gibsonBtn.addEventListener("click", () => {
      this.closeNow();
      new GibsonAssemblyModal(this.app, {
        preloadedFragments: [
          {
            name: productName(),
            isPcrProduct: true,
            sequence: product.sequence,
            sourceFile,
            // Gibson's owner consumes this immutable upstream snapshot. Keep
            // it on the handoff object now so derived PCR bases are never
            // assigned a newly captured revision from the template later.
            sourceSnapshot,
            ...(product.features.length > 0
              ? { features: product.features.map((feature) => ({ ...feature })) }
              : {}),
            ...(product.templateStart <= product.templateEnd
              ? {
                  sourceRegion: {
                    kind: "range" as const,
                    start: product.templateStart,
                    end: product.templateEnd,
                  },
                  sourceOrientation: "forward" as const,
                }
              : {
                  // A circular PCR product crosses the origin, which the
                  // single range preview field cannot represent faithfully.
                  sourceRegion: { kind: "derived" as const },
                  sourceOrientation: "derived" as const,
                }),
          },
        ],
      }).open();
    });

    actionsSection.createDiv({ cls: "molbio-modal-hint", text: "Golden Gate and Gateway BP save this PCR product before opening." });
    for (const workflow of ["Golden Gate", "Gateway BP"] as const) {
      const button = actionsSection.createEl("button", { text: workflow, cls: "molbio-pcr-handoff-btn",
        attr: { type: "button", "aria-label": `Save PCR product and open ${workflow}` } });
      button.addEventListener("click", () => void withBusyButton(button, "Saving product…", async () => {
        const file = await this.createProductNote(product, idx, sourceVp, sourceSnapshot, nativeRun, productName(), assertInputsCurrent, true);
        if (!file) return;
        if (workflow === "Golden Gate") openGoldenGateInsert(this.app, await import("./golden-gate-modal"), file.path, goldenGatePcrInsert(product.sequence));
        else {
          const { GatewayModal } = await import("./gateway-modal");
          new GatewayModal({ app: this.app, initialInput: { reaction: "bp", path: file.path } }).open();
        }
      }));
    }
    this.createLibrarySaveButton(actionsSection, "forward");
    this.createLibrarySaveButton(actionsSection, "reverse");
    void this.updateLibrarySaveButtons();
  }

  private createLibrarySaveButton(parent: HTMLElement, direction: "forward" | "reverse" | "pair"): void {
    const label = direction === "pair" ? "Save primer pair to library" : direction === "forward" ? "Save fwd to library" : "Save rev to library";
    const button = parent.createEl("button", {
      text: label,
      cls: "molbio-pcr-handoff-btn",
      attr: { type: "button", "data-save": direction, "data-label": label },
    });
    button.addEventListener("click", () => { void this.updateLibrarySaveButtons(button); });
  }

  private async updateLibrarySaveButtons(clicked?: HTMLButtonElement): Promise<void> {
    const buttons = this.resultsEl?.querySelectorAll<HTMLButtonElement>("[data-save]");
    if (!buttons) return;
    buttons.forEach(button => { button.disabled = true; });
    let primers: LibraryPrimer[] = [];
    try {
      const path = this.savedPrimers.forward?.path ?? this.savedPrimers.reverse?.path;
      if (clicked && path) rememberPrimerLibrary(this.app, path);
      const file = findActivePrimerLibraryFile(this.app);
      if (file) primers = parsePrimerLibrary(await this.app.vault.read(file)).primers;
    } catch { /* Keep manual saves available when the library cannot be read. */ }
    const saved = [this.fwdPrimerValue, this.revPrimerValue].map((sequence, index) => {
      const normalized = sequence.replace(/\s+/g, "").toUpperCase();
      const chosen = this.savedPrimers[index ? "reverse" : "forward"];
      return (primers.find(primer => primer.name === chosen?.name && primer.sequence === normalized)
        ?? primers.find(primer => primer.sequence === normalized))?.name;
    });
    // With both saved, "Pair saved as …" says it once. Obsidian's button rule overrides [hidden].
    const pairSaved = saved.every(Boolean) && !!this.resultsEl?.querySelector("[data-save=pair]");
    buttons.forEach(button => {
      const direction = button.dataset.save;
      const names = direction === "pair" ? saved : [saved[direction === "forward" ? 0 : 1]];
      button.disabled = names.every(Boolean);
      button.setText(button.disabled ? `${direction === "pair" ? "Pair saved" : "Saved"} as ${names.join(" / ")}` : button.dataset.label!);
      button.setAttribute("aria-label", button.textContent);
      button.style.display = pairSaved && direction !== "pair" ? "none" : "";
    });
    if (clicked && !clicked.disabled && clicked.isConnected) {
      // Create note follows Copy sequence. Wait past MolBioModal's 150 ms
      // close animation, which otherwise restores focus to a disabled opener.
      const target = clicked.parentElement?.children[1] as HTMLElement | undefined
        ?? this.resultsEl?.querySelector<HTMLElement>(".molbio-pcr-product-row");
      const onSaved = () => {
        this.libraryPickerPending = this.renderSavedPrimerPickers();
        void this.libraryPickerPending.then(() => this.scheduleDraftSave());
        void this.updateLibrarySaveButtons();
        setTimeout(() => {
          if (clicked.ownerDocument.activeElement === clicked.ownerDocument.body) target?.focus();
        }, 200);
      };
      const direction = clicked.dataset.save as "forward" | "reverse" | "pair";
      if (direction === "pair") this.openSavePrimerPairDialog(onSaved, saved);
      else this.openSavePrimerDialog(direction, onSaved);
    }
  }

  private openSavePrimerDialog(direction: "forward" | "reverse", onSaved?: () => void): void {
    const sequence = (direction === "forward" ? this.fwdPrimerValue : this.revPrimerValue).replace(/\s+/g, "").toUpperCase();
    if (!sequence || !/^[ACGTRYSWKMBDHVN]+$/.test(sequence)) {
      notify.warn("Enter a valid DNA IUPAC primer before saving to the library.");
      return;
    }
    try {
      const template = this.currentTemplate;
      const bindings = template ? findPcrPrimerBindings(template, sequence, direction, this.maxMismatchesValue) : [];
      const fallbackTm = this.primerAnnealingTms?.[direction];
      const binding = (fallbackTm !== undefined
        ? bindings.find((entry) => Math.abs(entry.tm - fallbackTm) < 1e-6)
        : undefined) ?? bindings[0];
      const session = this.captureModalSession();
      new SaveToLibraryDialog(this.app, sequence, primerLibraryTm(sequence), primerLibraryGc(sequence), direction, onSaved, {
        suggestedName: suggestedPcrPrimerName(this.primerTargetName(), sequence, direction === "forward" ? "F" : "R"),
        receiptHost: () => this.isModalSessionCurrent(session) ? this.contentEl : null,
        onOpenLibrary: () => { if (this.isModalSessionCurrent(session)) this.closeNow(); },
        annealingTm: binding ? binding.tm : fallbackTm,
        tail: binding?.tail,
        templatePath: this.availablePlasmids[this.selectedPlasmidIdx]?.path,
      }).open();
    } catch {
      notify.warn("Primer is too short to compute Tm.");
    }
  }

  /** Save both primers through the same pair dialog used by primer design. */
  private openSavePrimerPairDialog(onSaved?: () => void, saved: (string | undefined)[] = []): void {
    if (saved[0] && saved[1]) return;
    const fwd = this.fwdPrimerValue.toUpperCase().replace(/\s+/g, "");
    const rev = this.revPrimerValue.toUpperCase().replace(/\s+/g, "");
    if (!fwd || !/^[ACGTRYSWKMBDHVN]+$/.test(fwd) || !rev || !/^[ACGTRYSWKMBDHVN]+$/.test(rev)) {
      notify.warn("Enter valid forward and reverse DNA IUPAC primers before saving the pair.");
      return;
    }
    const template = this.availablePlasmids[this.selectedPlasmidIdx];
    const sourceFor = (sequence: string, direction: "forward" | "reverse") => {
      if (!template) return null;
      const bindings = findPcrPrimerBindings(template.plasmid, sequence, direction, this.maxMismatchesValue);
      const [binding] = bindings;
      if (!binding) return null;
      const sameArm = bindings.every(hit => hit.annealing === binding.annealing);
      return {
        sequence,
        tm: primerLibraryTm(sequence),
        gc: primerLibraryGc(sequence),
        suggestedName: suggestedPcrPrimerName(this.primerTargetName(), sequence, direction === "forward" ? "F" : "R"),
        tail: sameArm ? binding.tail : undefined,
        annealingTm: sameArm && Number.isFinite(binding.tm) ? binding.tm : undefined,
        source: bindings.length !== 1 ? undefined : {
          templateName: template.name,
          templatePath: template.path,
          bindingStart: binding.start + 1,
          bindingEnd: ((binding.start + binding.annealing.length - 1) % template.plasmid.length) + 1,
          strand: direction === "forward" ? 1 : -1,
        } satisfies PrimerSaveSource,
      };
    };
    const forwardSource = sourceFor(fwd, "forward");
    const reverseSource = sourceFor(rev, "reverse");
    if (!forwardSource || !reverseSource) {
      notify.warn("The primer pair no longer matches the selected template. Run PCR again before saving.");
      return;
    }
    try {
      const first = saved[0] ? reverseSource : forwardSource;
      const session = this.captureModalSession();
      new SaveToLibraryDialog(this.app, first.sequence, first.tm, first.gc, saved[0] ? "reverse" : "forward", onSaved, {
        ...first,
        templatePath: template.path,
        templateRevision: computeTemplateBasesRevision(template.plasmid),
        reusedPrimer: saved[0] ?? saved[1],
        companion: saved.some(Boolean) ? undefined : reverseSource,
        receiptHost: () => this.isModalSessionCurrent(session) ? this.contentEl : null,
        onOpenLibrary: () => { if (this.isModalSessionCurrent(session)) this.closeNow(); },
      }).open();
    } catch {
      notify.warn("Primers are too short to compute Tm.");
    }
  }

  private primerTargetName(): string {
    const template = this.currentTemplate;
    return this.designTargetName || template?.name || "Primer";
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Create plasmid note from product
  // ──────────────────────────────────────────────────────────────────────────

  private async createProductNote(
    product: PcrProduct,
    idx: number,
    sourceVp: VaultPlasmid,
    sourceSnapshot: VaultPlasmidSourceSnapshot,
    nativeRun: NativeCloningRun,
    requestedName = "",
    assertInputsCurrent = captureCloningInputGuard(() => this.pcrGeneration),
    forHandoff = false,
  ): Promise<TFile | void> {
    const baseName = requestedName.trim() || suggestedPcrProductName(sourceVp.name, this.fwdPrimerValue ?? "", this.revPrimerValue ?? "", idx);
    let productPlasmid: Plasmid | null = null;
    const primerSites = pcrSitesOf(nativeRun);

    try {
      assertInputsCurrent();
      // Object.create-based handler tests do not run field initializers; the
      // fallback also keeps this resilient to an interrupted modal teardown.
      const plans = this.nativeSavePlans ?? (this.nativeSavePlans = new Map());
      let savePlan = plans.get(nativeRun.runId);
      if (!savePlan) {
        savePlan = prepareNativeCloningSavePlan(
          nativeRun,
          baseName,
          {
            fallback: "pcr-product",
            displayMax: 34,
            fileStemMax: 48,
            folder: generatedOutputFolder(this.app, sourceSnapshot.path),
          },
          [sourceSnapshot],
          ({ naming, frontmatter, recordSection }) => {
            // Build a Plasmid object for the product (linear topology).
            productPlasmid = {
              id: nativeRun.outputPlasmidId,
              name: outputIdentityName(naming),
              length: product.length,
              topology: "linear" as const,
              features: product.features.map((feature) => ({ ...feature })),
              sequence: product.sequence,
            };

            return `${buildCloningProductNote(productPlasmid, {
              mode: "created",
              source: `virtual PCR from ${sourceVp.name}`,
              timestamp: localDate(nativeRun.computedAt),
              sourceNoteName: sourceSnapshot.path,
              parentNoteNames: [sourceSnapshot.path],
              extraFrontmatter: plasmidAliasFrontmatter(this.app, naming.filePath, productPlasmid.name, {
                "molbio-parent-ids": sourceSnapshot.id ? [sourceSnapshot.id] : [],
                "molbio-source-revisions": [{
                  role: "template",
                  path: sourceSnapshot.path,
                  ...(sourceSnapshot.id ? { id: sourceSnapshot.id } : {}),
                  revision: sourceSnapshot.revision,
                }],
                ...(sourceSnapshot.isPrivate ? { private: true } : {}),
                ...frontmatter,
              }),
              aboutNotes: [
                ...(/[^ACGT]/i.test(nativeRun.parameters.forwardPrimer as string) || /[^ACGT]/i.test(nativeRun.parameters.reversePrimer as string)
                  ? ["Ambiguous annealing positions show the template base in this product."] : []),
                `PCR product derived from ${sourceVp.name}. Use the next actions to ligate, assemble, or export the product.`,
                ...(primerSites ? [pcrPrimerSiteNote(primerSites)] : []),
              ],
            })}\n${recordSection}`;
          },
        );
        plans.set(nativeRun.runId, savePlan);
      }
      const { file: createdFile, naming, reused } = await createOrReuseNativeCloningOutput(this.app, savePlan, assertInputsCurrent);
      const privateNotice = sourceSnapshot.isPrivate ? " This product is private because its template is private." : "";
      notify.ok(`${reused ? "Reused" : "Created"} "${outputIdentityName(naming)}" (${product.length.toLocaleString()} bp) → ${naming.filePath}.${privateNotice}`);
      this.clearDraftState(true);
      if (forHandoff) this.closeNow(); else this.close();
      if (createdFile instanceof TFile) {
        // The first atomic note already contains its complete plasmid, parent
        // lineage, native operation record, and report. Close this modal and
        // reveal that durable note before optional activity/metadata writes.
        try {
          if (!forHandoff) await openCloningProduct(this.app, createdFile);
        } catch (err) {
          console.warn("MolBio: failed to open PCR output", err);
        }
        if (!reused) {
          const enrichment = this.enrichCreatedPcrNote(
            createdFile,
            naming,
            product.length,
            productPlasmid,
            sourceSnapshot,
            nativeRun,
            savePlan,
          );
          if (forHandoff) await enrichment;
        }
        return createdFile;
      }
    } catch (err) {
      notify.error("Create note", err);
    }
  }

  private async enrichCreatedPcrNote(
    createdFile: TFile,
    naming: NativeCloningSaveResult["naming"],
    productLength: number,
    productPlasmid: Plasmid | null,
    sourceSnapshot: VaultPlasmidSourceSnapshot,
    nativeRun: Pick<NativeCloningRun, "runId">,
    savePlan: ReturnType<typeof prepareNativeCloningSavePlan>,
  ): Promise<void> {
    try {
      const activityPersisted = await logActivity(this.app, createdFile, "pcr-product",
        `${naming.displayName} — ${productLength.toLocaleString()} bp PCR product`,
        "user",
        {
          operationId: "pcr",
          parentNoteIds: [sourceSnapshot.id ?? sourceSnapshot.path],
          parentPaths: [sourceSnapshot.path],
          sourceRevision: captureResultSourceRevision(sourceSnapshot.path, sourceSnapshot.plasmid),
          outputNotePath: naming.filePath,
          resultStatus: "succeeded",
          resultDetail: `Template ${sourceSnapshot.path} at reviewed source revision ${sourceSnapshot.revision}.`,
          displayName: naming.displayName,
          fullOutputName: naming.provenanceName,
          outputFileStem: naming.fileStem,
        });
      if (!activityPersisted) {
        console.warn("MolBio: PCR activity log did not persist", { path: naming.filePath, runId: nativeRun.runId });
        notify.warn(`Created "${naming.displayName}", but its activity log did not persist.`);
      }
    } catch (err) {
      console.warn("MolBio: failed to log PCR activity", err);
      notify.warn(`Created "${naming.displayName}", but its activity log could not be saved.`);
    }
    try {
      if (productPlasmid) await syncPlasmidMetadata(this.app, createdFile, productPlasmid);
    } catch (err) {
      console.warn("MolBio: failed to sync PCR metadata", err);
      notify.warn(`Created "${naming.displayName}", but its computed metadata could not be refreshed.`);
    }
    try {
      await savePlan.markPostSaveState(this.app, createdFile);
    } catch (err) {
      // The initial durable output remains valid if a competing writer changes
      // it while optional enrichment runs. A later retry then requires review.
      console.warn("MolBio: could not mark PCR native output post-save state", err);
      notify.warn(`Created "${naming.displayName}", but it changed during post-save enrichment. Review it before retrying.`);
    }
  }
}
