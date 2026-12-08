/**
 * structure-modal.ts — Protein structure viewer modal.
 *
 * Opens when the user right-clicks a CDS/gene feature and selects
 * "View protein structure", or runs the `lookup-protein-structure` command.
 *
 * Flow:
 *   1. Open → show an outbound-network disclosure and wait for consent.
 *   2. If feature.uniprot is set: fetch that accession directly.
 *      Otherwise: search by gene name, default organism E. coli K-12 (83333).
 *   3. If multiple hits: show disambiguation list.
 *   4. After accession selected: fetch AlphaFold + PDB entries in parallel.
 *   5. Load bundled 3Dmol.js from the installed plugin assets.
 *   6. Render 3D viewer with source toggle chips.
 *   7. Footer: [Open in ChimeraX] [Copy PDB URL] [Close]
 */

import { App, FuzzySuggestModal, TFile, normalizePath } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { vaultLocalStorageKey } from "../util/vault-namespace";
import { localDateTimeStamp } from "../util/local-date";
import type { Feature, Plasmid } from "../plasmid/types";
import type {
  UniProtEntry,
  AlphaFoldPrediction,
  EsmFoldPrediction,
  PdbEntry,
} from "../protein/types";
import {
  searchUniProt,
  uniProtGeneQueries,
  fetchUniProtEntry,
  fetchUniProtSequence,
} from "../protein/uniprot";
import { fetchAlphaFoldPrediction } from "../protein/alphafold";
import {
  fetchEsmFoldPrediction,
  ESMFOLD_MAX_SEQUENCE_LENGTH,
} from "../protein/esmfold";
import { searchPdbByUniProt, fetchPdbText } from "../protein/pdb";
import { canonicalizeStructureDownloadUrl, probeChimeraX, openInChimeraX } from "../protein/chimerax";
import { obsidianProteinHttp } from "../protein/obsidian-transport";
import {
  load3Dmol,
  createProteinViewer,
  disposeProteinViewer,
  ThreeDmolLoadError,
} from "./viewer-3dmol";
import {
  loadMolstar,
  createMolstarViewer,
  MolstarLoadError,
  type MolstarViewerInstance,
} from "./viewer-molstar";
import { createActionButton } from "./ui-utils";
import { captureAndRestoreFocus } from "./modal-utils";
import { safeProcessFrontMatter, SafeProcessConflictError } from "../util/frontmatter-safe";
import { notify } from "../util/notify";
import { resolveActivePlasmidFile } from "./active-plasmid-file";

// Default E. coli K-12 taxonomy ID for gene-name searches.
const ECOLI_TAX_ID = 83333;

// The shipped viewer is 3Dmol, initialized on demand from the bundled runtime.
// A stored engine preference resolves to 3Dmol; Mol* is not selectable.
type ViewerEngine = "3dmol" | "molstar";
const VIEWER_ENGINE_KEY = "molbio-structure-viewer-engine";
const DEFAULT_VIEWER_ENGINE: ViewerEngine = "3dmol";

function readViewerEnginePref(app: App): ViewerEngine {
  try {
    const ls = window.localStorage;
    const raw = ls?.getItem(vaultLocalStorageKey(app, VIEWER_ENGINE_KEY));
    if (raw === "3dmol") return raw;
  } catch {
    // localStorage may throw in sandboxed contexts — fall through to default.
  }
  return DEFAULT_VIEWER_ENGINE;
}

function writeViewerEnginePref(app: App, engine: ViewerEngine): void {
  try {
    window.localStorage?.setItem(vaultLocalStorageKey(app, VIEWER_ENGINE_KEY), engine);
  } catch {
    // Best-effort persistence.
  }
}

/**
 * FuzzySuggest picker over the user's `.mvsj` files. Used to load
 * a previously-saved Mol* view state.
 */
class MvsjPickerModal extends FuzzySuggestModal<TFile> {
  constructor(
    app: App,
    private readonly files: TFile[],
    private readonly onPick: (file: TFile) => void,
  ) {
    super(app);
    this.containerEl?.classList?.add("molbio-dialog-layer");
    captureAndRestoreFocus(this);
    this.setPlaceholder("Pick a saved view state (.mvsj)…");
  }

  getItems(): TFile[] {
    return this.files;
  }

  getItemText(item: TFile): string {
    return item.path;
  }

  onChooseItem(item: TFile): void {
    this.onPick(item);
  }
}

export interface StructureModalOptions {
  app: App;
  feature: Feature;
  plasmid: Plasmid;
  /** Source note that launched the structure view. Used for saved Mol* view state. */
  sourceFile?: TFile | null;
  /** ChimeraX REST port. Default: 8000. */
  chimeraXPort?: number;
}

// ── Type for a loaded structure source ──────────────────────────────────────

interface AlphaFoldSource {
  kind: "alphafold";
  prediction: AlphaFoldPrediction;
}

interface PdbSource {
  kind: "pdb";
  entry: PdbEntry;
}

interface EsmFoldSource {
  kind: "esmfold";
  prediction: EsmFoldPrediction;
}

type StructureSource = AlphaFoldSource | PdbSource | EsmFoldSource;

/**
 * AlphaFold is full-length; ESMFold is fast but lower-confidence. When both
 * sources are returned we still default to AlphaFold for sequences longer
 * than this threshold so the user sees the canonical model first.
 */
const ALPHAFOLD_PREFERRED_OVER_ESMFOLD = 400;

// ────────────────────────────────────────────────────────────────────────────

export class StructureModal extends MolBioModal {
  private readonly feature: Feature;
  private readonly plasmid: Plasmid;
  private readonly sourceFile: TFile | null;
  private readonly chimeraXPort: number;

  /** AbortController used to cancel in-flight network requests on close. */
  private abortController = new AbortController();

  // ── State ─────────────────────────────────────────────────────────────────

  /** The UniProt entry selected for display. */
  private selectedEntry: UniProtEntry | null = null;
  /** AlphaFold prediction for the selected entry (null if not available). */
  private alphafoldPrediction: AlphaFoldPrediction | null = null;
  /** ESMFold prediction for the selected entry (null if not available). */
  private esmfoldPrediction: EsmFoldPrediction | null = null;
  /** PDB entries for the selected entry (empty if none). */
  private pdbEntries: PdbEntry[] = [];
  /** Currently active source index (0 = AlphaFold, 1..n = PDB entries). */
  private activeSourceIndex = 0;
  /** PDB text for the current source (undefined = not yet fetched). */
  private currentPdbText: string | undefined;
  /** Currently displayed 3Dmol viewer instance. */
  private currentViewer: any = null;
  /** Currently displayed Mol* viewer instance (mutually exclusive w/ 3Dmol). */
  private currentMolstarViewer: MolstarViewerInstance | null = null;
  /** Active viewer engine — re-read from prefs at modal open. */
  private viewerEngine: ViewerEngine = DEFAULT_VIEWER_ENGINE;
  /** Prevent duplicate network lookups from repeated clicks. */
  private lookupStarted = false;

  // ── DOM refs ──────────────────────────────────────────────────────────────

  private bodyEl!: HTMLElement;

  constructor(opts: StructureModalOptions) {
    super(opts.app, { title: `Protein structure — ${opts.feature.name}` });
    this.feature = opts.feature;
    this.plasmid = opts.plasmid;
    this.sourceFile = opts.sourceFile ?? resolveActivePlasmidFile(this.app);
    this.chimeraXPort = opts.chimeraXPort ?? 8000;
    // The vault-scoped preference lookup needs this.app, so read it after
    // super(opts.app) has set it on the modal instance.
    this.viewerEngine = readViewerEnginePref(this.app);
  }

  onOpen(): void {
    super.onOpen();
    // A controller may be reopened after onClose aborted the prior request.
    // Re-arm the transport and reset state that the freshly rendered consent
    // screen represents.
    if (this.abortController.signal.aborted) {
      this.abortController = new AbortController();
    }
    this.lookupStarted = false;
    this.selectedEntry = null;
    this.pdbEntries = [];
    this.activeSourceIndex = 0;
    this.currentPdbText = undefined;
    this.viewerEngine = readViewerEnginePref(this.app);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-structure-modal");

    this.bodyEl = contentEl.createDiv({ cls: "molbio-structure-body" });
    this.renderConsent();
  }

  onClose(): void {
    super.onClose();
    this.abortController.abort();
    this.disposeCurrent3DmolViewer();
    if (this.currentMolstarViewer) {
      this.currentMolstarViewer.dispose();
      this.currentMolstarViewer = null;
    }
    this.contentEl.empty();
  }

  private disposeCurrent3DmolViewer(): void {
    const viewer = this.currentViewer;
    // Clear the field before invoking third-party cleanup so close/switch
    // races cannot dispose the same instance twice even if cleanup throws.
    this.currentViewer = null;
    if (!viewer) return;
    try {
      disposeProteinViewer(viewer);
    } catch {
      // Cleanup is best-effort during a source switch or modal close.
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Lookup pipeline
  // ──────────────────────────────────────────────────────────────────────────

  private renderConsent(): void {
    this.bodyEl.empty();

    const wrap = this.bodyEl.createDiv({ cls: "molbio-structure-consent" });
    wrap.createEl("p", {
      text: "Search UniProt, AlphaFold DB, RCSB PDB, and ESMFold after you confirm.",
    });
    wrap.createEl("p", {
      text: this.feature.uniprot
        ? `UniProt receives accession ${this.feature.uniprot}. AlphaFold DB and RCSB PDB receive the resolved UniProt accession; UniProt also receives it to fetch the amino-acid sequence. If the sequence is valid and at most 768 residues, ESMFold receives the full amino-acid sequence for prediction.`
        : `UniProt receives feature name ${this.feature.name} (and may receive the E. coli taxon filter). AlphaFold DB and RCSB PDB receive the selected UniProt accession; UniProt also receives it to fetch the amino-acid sequence. If the sequence is valid and at most 768 residues, ESMFold receives the full amino-acid sequence for prediction.`,
    });

    const footer = this.bodyEl.createDiv({ cls: "molbio-structure-footer" });
    footer.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.close());
    const proceedBtn = createActionButton(footer, {
      text: "Search",
      cta: true,
      onClick: () => {
        if (this.lookupStarted) return;
        this.lookupStarted = true;
        proceedBtn.disabled = true;
        this.showLoading(`Searching UniProt for ${this.feature.name}…`);
        void this.startLookup();
      },
    });
  }

  private async startLookup(): Promise<void> {
    const signal = this.abortController.signal;

    try {
      // Step 1: resolve UniProt entry (explicit accession or search).
      if (this.feature.uniprot) {
        this.showLoading(
          `Fetching UniProt entry ${this.feature.uniprot}…`,
        );
        const entry = await fetchUniProtEntry(this.feature.uniprot, signal, obsidianProteinHttp);
        if (signal.aborted) return;
        if (!entry) {
          this.showError(
            `UniProt accession "${this.feature.uniprot}" not found.`,
            this.feature.uniprot,
          );
          return;
        }
        await this.loadStructures(entry, signal);
      } else {
        // Preserve both exact-name searches before trying undecorated names.
        let hits: UniProtEntry[] = [];
        for (const gene of uniProtGeneQueries(this.feature.name)) {
          hits = await searchUniProt(gene, ECOLI_TAX_ID, signal, obsidianProteinHttp);
          if (signal.aborted) return;
          if (hits.length > 0) break;

          // Try without taxId constraint.
          this.showLoading(
            `No results for ${this.feature.name} in E. coli — searching all organisms…`,
          );
          hits = await searchUniProt(gene, undefined, signal, obsidianProteinHttp);
          if (signal.aborted) return;
          if (hits.length > 0) break;
        }

        if (hits.length === 0) {
          this.showError(
            `No UniProt entries found for gene "${this.feature.name}".`,
            undefined,
            this.feature.name,
          );
          return;
        } else if (hits.length === 1) {
          await this.loadStructures(hits[0], signal);
        } else {
          this.showDisambiguate(hits, signal);
        }
      }
    } catch (err) {
      if (signal.aborted) return;
      const msg =
        err instanceof Error ? err.message : String(err);
      const isOffline =
        msg.toLowerCase().includes("failed to fetch") ||
        msg.toLowerCase().includes("network") ||
        msg.toLowerCase().includes("econnrefused");
      this.showError(
        isOffline
          ? "Could not reach UniProt. Check your internet connection or try again later."
          : `UniProt lookup failed: ${msg}`,
        this.feature.uniprot,
        this.feature.name,
      );
    }
  }

  private async loadStructures(
    entry: UniProtEntry,
    signal: AbortSignal,
  ): Promise<void> {
    this.selectedEntry = entry;
    this.showLoading(`Fetching structures for ${entry.geneName || entry.accession}…`);

    try {
      // Fetch AlphaFold + PDB + (conditionally) ESMFold in parallel. Use
      // allSettled so one failure doesn't block the other sources from being
      // displayed.
      //
      // ESMFold is only attempted when we have a sequence at or under the
      // endpoint's documented 768 aa cap. The sequence fetch itself is also
      // best-effort; if it fails we silently drop ESMFold and proceed with
      // AlphaFold + RCSB.
      const [afResult, pdbResult, esmResult] = await Promise.allSettled([
        fetchAlphaFoldPrediction(entry.accession, signal, obsidianProteinHttp),
        searchPdbByUniProt(entry.accession, signal, obsidianProteinHttp),
        this.fetchEsmFoldForEntry(entry.accession, signal),
      ]);

      if (signal.aborted) return;

      const af = afResult.status === "fulfilled" ? afResult.value : null;
      const pdbEntries = pdbResult.status === "fulfilled" ? pdbResult.value : [];
      const esm = esmResult.status === "fulfilled" ? esmResult.value : null;

      this.alphafoldPrediction = af;
      this.pdbEntries = pdbEntries;
      this.esmfoldPrediction = esm;

      // Build the source list. AlphaFold is the canonical predicted model,
      // ESMFold sits between it and the experimental RCSB entries.
      const sources: StructureSource[] = [];
      if (af) sources.push({ kind: "alphafold", prediction: af });
      if (esm) sources.push({ kind: "esmfold", prediction: esm });
      for (const pdb of pdbEntries) sources.push({ kind: "pdb", entry: pdb });

      if (sources.length === 0) {
        this.showError(
          `No 3D structures found for ${entry.accession} (${entry.geneName || entry.organism}).`,
          entry.accession,
          entry.geneName,
        );
        return;
      }

      // Default to AlphaFold when present; otherwise the first available
      // source (ESMFold or RCSB, in that order).
      this.activeSourceIndex = 0;
      // If AlphaFold is absent but the sequence is short enough that ESMFold is
      // preferred anyway, index 0 is already ESMFold. For longer sequences
      // AlphaFold is preferred when present.
      if (
        af &&
        esm &&
        esm.length > ALPHAFOLD_PREFERRED_OVER_ESMFOLD
      ) {
        // AlphaFold full-length wins for longer sequences — already index 0.
        this.activeSourceIndex = 0;
      }
      await this.renderStructureView(sources, signal);
    } catch (err) {
      if (signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      const isOffline =
        msg.toLowerCase().includes("failed to fetch") ||
        msg.toLowerCase().includes("network");
      this.showError(
        isOffline
          ? "Could not reach AlphaFold DB, RCSB PDB, or ESMFold. Check your internet connection or try again later."
          : `Structure fetch failed: ${msg}`,
        entry.accession,
        entry.geneName,
      );
    }
  }

  /**
   * Best-effort ESMFold lookup for the resolved UniProt accession.
   *
   * Pulls the residue sequence from UniProt's FASTA endpoint, bails out if
   * the sequence is missing or longer than ESMFold's 768 aa cap, and folds
   * everything else via Meta's REST endpoint. Returns `null` on any failure
   * so that AlphaFold + RCSB still render.
   */
  private async fetchEsmFoldForEntry(
    accession: string,
    signal: AbortSignal,
  ): Promise<EsmFoldPrediction | null> {
    try {
      const sequence = await fetchUniProtSequence(
        accession,
        signal,
        obsidianProteinHttp,
      );
      if (signal.aborted || !sequence) return null;
      if (sequence.length > ESMFOLD_MAX_SEQUENCE_LENGTH) return null;
      return await fetchEsmFoldPrediction(
        sequence,
        signal,
        obsidianProteinHttp,
      );
    } catch {
      return null;
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Rendering
  // ──────────────────────────────────────────────────────────────────────────

  private async renderStructureView(
    sources: StructureSource[],
    signal: AbortSignal,
  ): Promise<void> {
    const entry = this.selectedEntry!;
    this.bodyEl.empty();
    let viewerHost: HTMLElement | null = null;
    let mvsjRow: HTMLElement | null = null;
    let sourceDescEl: HTMLElement | null = null;
    let sourceStatusEl: HTMLElement | null = null;

    // ── Entry summary ────────────────────────────────────────────────────────
    const summary = this.bodyEl.createDiv({ cls: "molbio-structure-stats" });
    summary.createSpan({
      text: `${entry.accession} · ${entry.geneName || "—"} · ${entry.organism}`,
    });

    // The bundled 3Dmol viewer is the only selectable viewer.
    const syncEngineControls = (): void => {
      if (viewerHost) viewerHost.dataset.viewerEngine = "3dmol";
    };

    // ── Source toggle chips ───────────────────────────────────────────────────
    const sourceRow = this.bodyEl.createDiv({
      cls: "molbio-structure-control-row",
    });
    sourceRow.createSpan({ text: "Source", cls: "molbio-structure-control-label" });
    const toggleRow = sourceRow.createDiv({
      cls: "molbio-structure-source-toggle molbio-structure-segmented",
    });
    toggleRow.setAttribute("role", "group");
    toggleRow.setAttribute("aria-label", "Structure source");
    const chips: HTMLElement[] = [];
    // Per-chip `title` is invisible to most SR setups and even visually
    // requires a hover. Build per-index description strings and mirror the
    // active one to a visible label below the chip row so both sighted and SR
    // users get the same explanation of which source is currently loaded
    // (e.g. "AlphaFold-EBI predicted structure …").
    const descriptions: string[] = [];
    const sourceDetails: string[] = [];
    const syncSourceControls = (): void => {
      chips.forEach((c, ci) => {
        const nowActive = ci === this.activeSourceIndex;
        c.toggleClass("is-active", nowActive);
        c.setAttribute("aria-pressed", nowActive ? "true" : "false");
      });
      sourceDescEl?.setText(sourceDetails[this.activeSourceIndex] ?? "");
    };

    for (let i = 0; i < sources.length; i++) {
      const src = sources[i];
      let label: string;
      let meta: string;
      let description: string;
      if (src.kind === "alphafold") {
        const score = src.prediction.meanPlddt;
        label = "AlphaFold";
        meta = `pLDDT ${score.toFixed(0)}`;
        description = "AlphaFold-EBI predicted structure, full-length model";
      } else if (src.kind === "esmfold") {
        label = "ESMFold";
        meta = `${src.prediction.length} aa`;
        description = "ESMFold predicted structure, fast lower-confidence model";
      } else {
        const res = src.entry.resolution;
        label = `PDB ${src.entry.entryId}`;
        meta = res != null ? `${res.toFixed(1)} Å` : "experimental";
        description = "RCSB Protein Data Bank experimental structure";
      }
      descriptions.push(description);
      sourceDetails.push(`${label} · ${meta} · ${description}`);

      const isActive = i === this.activeSourceIndex;
      const chip = toggleRow.createEl("button", {
        cls: `molbio-structure-source-chip${isActive ? " is-active" : ""}`,
      });
      chip.setAttribute("type", "button");
      chip.setAttribute("role", "button");
      // aria-pressed makes the active source programmatic for SRs.
      chip.setAttribute("aria-pressed", isActive ? "true" : "false");
      chip.setAttribute("aria-label", `${label}, ${meta} — ${description}`);
      chip.setAttribute("aria-description", description);
      chip.setAttribute("data-full-text", sourceDetails[i]);
      chip.createSpan({ cls: "molbio-structure-source-name", text: label });
      chip.createSpan({ cls: "molbio-structure-source-meta", text: meta });
      const idx = i; // capture for closure
      chip.addEventListener("click", () => {
        if (toggleRow.hasClass("is-loading")) return; // prevent stacking
        if (idx === this.activeSourceIndex) return;
        const previousIndex = this.activeSourceIndex;
        const previousEngine = this.viewerEngine;
        sourceStatusEl?.setText("");
        toggleRow.addClass("is-loading");
        void this.switchSource(sources[idx], signal, viewerHost!).then(() => {
          this.activeSourceIndex = idx;
          syncSourceControls();
          syncEngineControls();
          toggleRow.removeClass("is-loading");
          // Toggle pLDDT legend visibility. Both AlphaFold and ESMFold
          // encode a per-residue confidence in the PDB B-factor column.
          const legend = viewerHost!.querySelector(".molbio-plddt-legend");
          const isConfidenceSource =
            sources[idx].kind === "alphafold" ||
            sources[idx].kind === "esmfold";
          if (isConfidenceSource && !legend) {
            this.addPlddtLegend(viewerHost!);
          } else if (!isConfidenceSource && legend) {
            legend.remove();
          }
        }).catch((err) => {
          if (signal.aborted) return;
          this.activeSourceIndex = previousIndex;
          this.viewerEngine = previousEngine;
          writeViewerEnginePref(this.app, previousEngine);
          syncSourceControls();
          syncEngineControls();
          this.clearViewerLoading(viewerHost!);
          sourceStatusEl?.setText(
            `Could not load ${sourceDetails[idx] ?? "source"}; still showing ${sourceDetails[previousIndex] ?? "previous source"}. ${this.renderErrorMessage(err)}.`,
          );
          void this.switchSource(sources[previousIndex], signal, viewerHost!)
            .catch((restoreErr) => {
              if (signal.aborted) return;
              this.clearViewerLoading(viewerHost!);
              viewerHost!.createDiv({
                cls: "molbio-structure-error",
                text: this.renderErrorMessage(restoreErr),
              });
            })
            .finally(() => toggleRow.removeClass("is-loading"));
        });
      });
      chips.push(chip);
    }

    // Visible source description below the chip group. `title` attributes are
    // unreliable for screen-reader announcements and require hover for sighted
    // users, so we mirror the active chip's tooltip text into an always-visible
    // hint that updates on chip switch.
    sourceDescEl = this.bodyEl.createDiv({
      cls: "molbio-structure-source-desc molbio-modal-hint",
      text: sourceDetails[this.activeSourceIndex] ?? "",
    });
    // `aria-live=polite` so SRs announce the new description when the user
    // changes the source, without interrupting in-flight speech.
    sourceDescEl.setAttribute("aria-live", "polite");
    sourceDescEl.setAttribute("aria-atomic", "true");
    sourceStatusEl = this.bodyEl.createDiv({
      cls: "molbio-structure-source-status molbio-modal-hint",
    });
    sourceStatusEl.setAttribute("aria-live", "polite");
    sourceStatusEl.setAttribute("aria-atomic", "true");

    // ── MVSJ save/load row (Mol* only) ────────────────────────────────────────
    // Hidden when the engine is 3Dmol because 3Dmol has no equivalent state
    // serialization. Visible only when Mol* is active.
    mvsjRow = this.bodyEl.createDiv({
      cls: `molbio-structure-mvsj-row${
        this.viewerEngine !== "molstar" ? " is-hidden" : ""
      }`,
    });
    const saveMvsjBtn = mvsjRow.createEl("button", {
      text: "Save view state (.mvsj)",
    });
    saveMvsjBtn.setAttribute("type", "button");
    saveMvsjBtn.setAttribute("aria-description", "Save the current Mol* view to a .mvsj file in this note's folder.");
    saveMvsjBtn.setAttribute("data-full-text", "Save the current Mol* view to a .mvsj file in this note's folder.");
    saveMvsjBtn.addEventListener("click", () => void this.handleSaveMvsj());
    const loadMvsjBtn = mvsjRow.createEl("button", {
      text: "Load .mvsj…",
    });
    loadMvsjBtn.setAttribute("type", "button");
    loadMvsjBtn.setAttribute("aria-description", "Pick a previously saved .mvsj from the vault and apply it to the viewer.");
    loadMvsjBtn.setAttribute("data-full-text", "Pick a previously saved .mvsj from the vault and apply it to the viewer.");
    loadMvsjBtn.addEventListener("click", () => this.handleLoadMvsj());

    // ── Viewer host ───────────────────────────────────────────────────────────
    viewerHost = this.bodyEl.createDiv({
      cls: "molbio-structure-viewer-host",
    });
    viewerHost.setAttribute("role", "img");
    viewerHost.setAttribute("aria-label", "Protein structure viewer");

    // Loading overlay inside the viewer host.
    viewerHost.createDiv({
      cls: "molbio-structure-loading",
      text: "Loading 3D viewer…",
    });

    // ── Footer ────────────────────────────────────────────────────────────────
    const footer = this.bodyEl.createDiv({ cls: "molbio-structure-footer" });

    const chimeraXBtn = footer.createEl("button", {
      text: "Open in ChimeraX",
    });
    chimeraXBtn.addEventListener("click", () =>
      void this.handleOpenInChimeraX(sources[this.activeSourceIndex], chimeraXBtn as HTMLButtonElement),
    );

    const copyUrlBtn = footer.createEl("button", {
      text: "Copy PDB URL",
    });
    copyUrlBtn.addEventListener("click", () =>
      this.handleCopyUrl(sources[this.activeSourceIndex]),
    );

    const closeBtn = footer.createEl("button", { text: "Close" });
    closeBtn.addEventListener("click", () => this.close());

    // ── Load 3Dmol & render initial source ────────────────────────────────────
    // Mark toggle row as loading so chip clicks are blocked during initial load.
    toggleRow.addClass("is-loading");
    try {
      await this.switchSource(sources[this.activeSourceIndex], signal, viewerHost);
      toggleRow.removeClass("is-loading");
      this.clearViewerLoading(viewerHost);
      // Add pLDDT legend if the active source uses confidence colouring
      // (AlphaFold and ESMFold both pack pLDDT into the B-factor column).
      const activeKind = sources[this.activeSourceIndex]?.kind;
      if (activeKind === "alphafold" || activeKind === "esmfold") {
        this.addPlddtLegend(viewerHost);
      }
    } catch (err) {
      toggleRow.removeClass("is-loading");
      if (signal.aborted) return;
      viewerHost.removeClass("is-loading");
      this.clearViewerLoading(viewerHost);
      const msg = this.renderErrorMessage(err);
      viewerHost.createDiv({ cls: "molbio-structure-error", text: msg });
      // Still show footer so user can copy URL.
    }
  }

  private clearViewerLoading(viewerHost: HTMLElement): void {
    viewerHost.querySelectorAll(".molbio-structure-loading").forEach((el) =>
      el.remove(),
    );
    viewerHost.removeClass("is-loading");
  }

  private renderErrorMessage(err: unknown): string {
    return err instanceof ThreeDmolLoadError
      ? `3Dmol.js unavailable: ${err.message}`
      : err instanceof MolstarLoadError
      ? `Mol* unavailable: ${err.message}`
      : `Render error: ${err instanceof Error ? err.message : String(err)}`;
  }

  private async switchSource(
    source: StructureSource,
    signal: AbortSignal,
    viewerHost: HTMLElement,
  ): Promise<void> {
    // Clear previous 3Dmol viewer if any.
    viewerHost.addClass("is-loading");
    viewerHost.dataset.viewerEngine = this.viewerEngine;
    viewerHost.dataset.structureSource = source.kind;
    this.disposeCurrent3DmolViewer();
    // Clear previous Mol* viewer if any.
    if (this.currentMolstarViewer) {
      this.currentMolstarViewer.dispose();
      this.currentMolstarViewer = null;
    }
    // Wipe DOM so the engine swap starts from an empty host.
    while (viewerHost.firstChild) viewerHost.removeChild(viewerHost.firstChild);

    viewerHost.createDiv({
      cls: "molbio-structure-loading",
      text:
        this.viewerEngine === "molstar"
          ? "Loading Mol* viewer…"
          : "Loading 3D viewer…",
    });

    // Fetch PDB text. AlphaFold and RCSB are downloaded from their CDNs;
    // ESMFold predictions arrive inline with the prediction itself.
    let pdbText: string;
    if (source.kind === "alphafold") {
      const pdbUrl = canonicalizeStructureDownloadUrl(source.prediction.pdbUrl);
      const resp = await obsidianProteinHttp(pdbUrl, { signal });
      if (signal.aborted) return;
      if (!resp.ok) {
        throw new Error(`AlphaFold PDB fetch failed: ${resp.status} ${resp.statusText}`);
      }
      pdbText = await resp.text();
    } else if (source.kind === "esmfold") {
      pdbText = source.prediction.pdb;
    } else {
      pdbText = await fetchPdbText(source.entry.entryId, signal, obsidianProteinHttp);
    }
    if (signal.aborted) return;

    // Store for Copy URL / Copy text actions.
    this.currentPdbText = pdbText;
    const colorByConfidence =
      source.kind === "alphafold" || source.kind === "esmfold";
    const backgroundColor = document.body.classList.contains("theme-dark")
      ? "#1a1a2e"
      : "white";

    if (this.viewerEngine === "molstar") {
      // Mol* path: if the Mol* runtime cannot be loaded, fall back to bundled 3Dmol.
      let runtime;
      try {
        runtime = await loadMolstar(this.app);
      } catch (err) {
        // Fall back to 3Dmol with a clear notice — better than a dead modal.
        if (err instanceof MolstarLoadError) {
          notify.warn(
            `Mol* could not load (${err.message}). Falling back to 3Dmol.`,
          );
          this.viewerEngine = "3dmol";
          writeViewerEnginePref(this.app, "3dmol");
          // Re-call with the same source under 3Dmol.
          return this.switchSource(source, signal, viewerHost);
        }
        throw err;
      }
      if (signal.aborted) return;

      // Clear loading overlay before creating the WebGL canvas.
      while (viewerHost.firstChild) viewerHost.removeChild(viewerHost.firstChild);

      this.currentMolstarViewer = await createMolstarViewer(
        viewerHost,
        runtime,
        pdbText,
        { colorByPlddt: colorByConfidence, backgroundColor },
      );
      viewerHost.removeClass("is-loading");
      return;
    }

    // 3Dmol engine path (default).
    const $3Dmol = await load3Dmol(this.app);
    if (signal.aborted) return;

    // Remove loading overlay.
    viewerHost.querySelectorAll(".molbio-structure-loading").forEach((el) =>
      el.remove(),
    );

    // Create viewer. AlphaFold and ESMFold both stash a confidence score in
    // the B-factor column, so the pLDDT colouring path applies to both.
    this.currentViewer = createProteinViewer(viewerHost, $3Dmol, pdbText, {
      colorByPlddt: colorByConfidence,
      backgroundColor,
    });
    viewerHost.removeClass("is-loading");
  }

  // ──────────────────────────────────────────────────────────────────────────
  // MVSJ save / load (Mol* only)
  // ──────────────────────────────────────────────────────────────────────────

  private async handleSaveMvsj(): Promise<void> {
    if (this.viewerEngine !== "molstar" || !this.currentMolstarViewer) {
      notify.warn("Switch to the Mol* viewer first to save a view state.");
      return;
    }
    let json: string;
    try {
      json = this.currentMolstarViewer.exportSnapshot();
    } catch (err) {
      notify.error("Capture view state", err);
      return;
    }

    // Save under the source note's parent folder; fall back to vault root.
    const sourceFile = this.sourceFile;
    // Snapshot mtime at the moment the user clicked Save view.
    // The .mvsj write below opens a non-trivial window for a foreign edit
    // to reach the source note before we append the backlink.
    const expectedMtime = sourceFile?.stat.mtime;
    const folder = sourceFile?.parent?.path ?? "";
    const accession = this.selectedEntry?.accession ?? "structure";
    const stamp = localDateTimeStamp(new Date()).replace("T", "_");
    const baseName = `${this.plasmid.name || "structure"}-${accession}-${stamp}.mvsj`;
    const safeBase = baseName.replace(/[\\/:*?"<>|]/g, "_");
    const path = normalizePath(folder ? `${folder}/${safeBase}` : safeBase);

    let created: TFile;
    try {
      created = await this.app.vault.create(path, json);
    } catch (err) {
      notify.error(`Write ${path}`, err);
      return;
    }

    // Append the saved path to a `mvsj_views` frontmatter array on the active
    // plasmid note so the saved view is discoverable from the note. We only
    // attempt the backlink for markdown notes; the `.mvsj` write succeeded
    // above and is the source of truth, so a frontmatter failure is
    // non-fatal — we surface it as a soft notice and the file is still on
    // disk for the user to recover from.
    if (sourceFile && sourceFile.extension.toLowerCase() === "md") {
      try {
        await safeProcessFrontMatter(
          this.app,
          sourceFile,
          (fm) => {
            const existing = (fm as Record<string, unknown>)["mvsj_views"];
            const list: string[] = [];
            if (Array.isArray(existing)) {
              for (const entry of existing) {
                if (typeof entry === "string" && entry.trim().length > 0) {
                  list.push(entry.trim());
                }
              }
            } else if (typeof existing === "string" && existing.trim().length > 0) {
              // Tolerate a single-string legacy form by lifting it into the array.
              list.push(existing.trim());
            }
            if (!list.includes(created.path)) list.push(created.path);
            (fm as Record<string, unknown>)["mvsj_views"] = list;
          },
          { expectedMtime },
        );
        notify.ok(`Saved view linked from ${sourceFile.basename}.`);
      } catch (err) {
        if (err instanceof SafeProcessConflictError) {
          notify.warn(
            `${sourceFile.basename} changed externally — view saved at ${created.path}, but the note backlink was not added. Please retry.`,
          );
        } else {
          // Frontmatter projection failed — the .mvsj file is still saved.
          console.warn(
            `[MolBio] Could not append mvsj_views to ${sourceFile.path}:`,
            err,
          );
          notify.warn(
            `Saved view state → ${created.path} (could not update note frontmatter).`,
          );
        }
      }
    } else {
      // No active markdown note — surface the save path but no backlink.
      notify.ok(`Saved view state → ${created.path}.`);
    }
  }

  private handleLoadMvsj(): void {
    if (this.viewerEngine !== "molstar" || !this.currentMolstarViewer) {
      notify.warn("Switch to the Mol* viewer first to load a view state.");
      return;
    }
    const candidates = this.app.vault
      .getFiles()
      .filter((f) => f.extension.toLowerCase() === "mvsj");
    if (candidates.length === 0) {
      notify.warn(
        "No .mvsj files found in the vault. Save one first with the Save button.",
      );
      return;
    }
    const picker = new MvsjPickerModal(this.app, candidates, (file) => {
      void this.applyMvsjFile(file);
    });
    picker.open();
  }

  private async applyMvsjFile(file: TFile): Promise<void> {
    if (!this.currentMolstarViewer) return;
    try {
      const text = await this.app.vault.read(file);
      await this.currentMolstarViewer.loadSnapshot(text);
      notify.ok(`Loaded view state from ${file.path}.`);
    } catch (err) {
      notify.error(`Load ${file.path}`, err);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Disambiguation list
  // ──────────────────────────────────────────────────────────────────────────

  private showDisambiguate(
    hits: UniProtEntry[],
    signal: AbortSignal,
  ): void {
    this.bodyEl.empty();
    const wrap = this.bodyEl.createDiv({ cls: "molbio-structure-disambiguate" });
    wrap.createEl("p", {
      text: `Multiple UniProt entries found for "${this.feature.name}". Select one:`,
    });

    for (const hit of hits) {
      const item = wrap.createEl("button", {
        cls: "molbio-structure-disambiguate-item",
      });
      item.setAttribute("type", "button");
      item.setAttribute("role", "button");
      item.setAttribute("tabindex", "0");
      item.setAttribute(
        "aria-label",
        `Select UniProt ${hit.accession}, ${hit.geneName || "no gene name"}, ${hit.organism}`,
      );
      item.createEl("strong", {
        text: `${hit.accession} — ${hit.geneName || "(no gene name)"}`,
      });
      item.createEl("br");
      item.createEl("span", {
        text: `${hit.organism} · ${hit.description || "no description"}`,
        cls: "molbio-structure-stats",
      });
      if (hit.pdbIds.length > 0) {
        item.createEl("span", {
          text: ` · PDB: ${hit.pdbIds.slice(0, 4).join(", ")}${hit.pdbIds.length > 4 ? "…" : ""}`,
          cls: "molbio-structure-stats",
        });
      }

      let selecting = false;
      const selectHit = (): void => {
        if (selecting) return;
        selecting = true;
        void this.loadStructures(hit, signal);
      };

      item.addEventListener("click", selectHit);
      item.addEventListener("keydown", (ev) => {
        if (ev.key !== "Enter" && ev.key !== " ") return;
        ev.preventDefault();
        ev.stopPropagation();
        selectHit();
      });
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Loading / error states
  // ──────────────────────────────────────────────────────────────────────────

  private showLoading(msg: string): void {
    this.bodyEl.empty();
    // Layout-shift guard: the viewer canvas is ~480px tall, so reserve
    // viewer-height space; the modal then does not jump as it transitions
    // consent → loading → viewer.
    const host = this.bodyEl.createDiv({ cls: "molbio-structure-viewer-host molbio-structure-viewer-reserve" });
    host.createDiv({ cls: "molbio-structure-loading", text: msg });
    // In-flight Cancel: the UniProt/AlphaFold/PDB/ESMFold lookups can take
    // 10-30 seconds on a slow connection. Without a visible Cancel the user
    // is stuck waiting for the whole allSettled() race to settle before they
    // can dismiss the modal. Same pattern as msa-modal.ts.
    const footer = this.bodyEl.createDiv({ cls: "molbio-structure-footer" });
    const cancelBtn = footer.createEl("button", {
      text: "Cancel",
      attr: { type: "button", "aria-label": "Cancel structure lookup" },
    });
    cancelBtn.addEventListener("click", () => {
      // Abort the in-flight network requests. startLookup()'s catch
      // swallows the aborted error path; the .aborted guard at the top of
      // showError() prevents a double-render. Then bounce back to consent
      // so the user can try a different identifier (or close manually).
      this.abortController.abort();
      this.abortController = new AbortController();
      this.lookupStarted = false;
      this.renderConsent();
    });
  }

  private showError(
    msg: string,
    accession?: string,
    geneName?: string,
  ): void {
    this.bodyEl.empty();
    const errDiv = this.bodyEl.createDiv({ cls: "molbio-structure-error" });
    errDiv.createEl("p", { text: msg });

    // Offline fallback: provide URLs the user can open manually.
    if (accession) {
      const afUrl = `https://alphafold.ebi.ac.uk/entry/${accession}`;
      const upUrl = `https://www.uniprot.org/uniprotkb/${accession}`;
      errDiv.createEl("p", { text: "Direct links:" });
      const afLink = errDiv.createEl("a", {
        text: `AlphaFold: ${afUrl}`,
        href: afUrl,
      });
      afLink.setAttr("target", "_blank");
      afLink.setAttr("rel", "noopener noreferrer");
      errDiv.createEl("br");
      const upLink = errDiv.createEl("a", {
        text: `UniProt: ${upUrl}`,
        href: upUrl,
      });
      upLink.setAttr("target", "_blank");
      upLink.setAttr("rel", "noopener noreferrer");
    } else if (geneName) {
      const searchUrl = `https://www.uniprot.org/uniprotkb?query=gene_exact:${encodeURIComponent(geneName)}`;
      errDiv.createEl("p", { text: "Search manually:" });
      const link = errDiv.createEl("a", {
        text: searchUrl,
        href: searchUrl,
      });
      link.setAttr("target", "_blank");
      link.setAttr("rel", "noopener noreferrer");
    }

    const footer = this.bodyEl.createDiv({ cls: "molbio-structure-footer" });
    if (accession) {
      const copyBtn = footer.createEl("button", {
        text: "Copy AlphaFold URL",
      });
      copyBtn.addEventListener("click", () => {
        const url = `https://alphafold.ebi.ac.uk/entry/${accession}`;
        this.copyText(url, "Copied AlphaFold URL");
      });
    }
    const closeBtn = footer.createEl("button", { text: "Close" });
    closeBtn.addEventListener("click", () => this.close());
  }

  // ──────────────────────────────────────────────────────────────────────────
  // ChimeraX
  // ──────────────────────────────────────────────────────────────────────────

  private async handleOpenInChimeraX(
    source: StructureSource,
    btn?: HTMLButtonElement,
  ): Promise<void> {
    // ESMFold predictions are returned inline by the API: there is no
    // stable per-sequence URL ChimeraX can fetch. Surface that as a Notice
    // rather than silently doing nothing.
    if (source.kind === "esmfold") {
      notify.warn(
        "ESMFold predictions are computed on demand and have no public URL. " +
          "Switch to the AlphaFold or PDB source to open in ChimeraX.",
      );
      return;
    }

    const origText = btn?.textContent ?? "";
    if (btn) { btn.disabled = true; btn.textContent = "Checking ChimeraX\u2026"; }
    const status = await probeChimeraX(this.chimeraXPort, obsidianProteinHttp);
    if (btn) { btn.disabled = false; btn.textContent = origText; }
    if (!status.available) {
      notify.warn(
        `ChimeraX not detected on port ${this.chimeraXPort}. ` +
          "Open ChimeraX, enable the REST server (Tools > Utilities > REST Server), " +
          "then try again.",
      );
      return;
    }

    let cifUrl: string;
    let isAlphaFold: boolean;

    if (source.kind === "alphafold") {
      cifUrl = canonicalizeStructureDownloadUrl(source.prediction.cifUrl);
      isAlphaFold = true;
    } else {
      cifUrl = `https://files.rcsb.org/download/${source.entry.entryId}.cif`;
      isAlphaFold = false;
    }

    try {
      await openInChimeraX(cifUrl, isAlphaFold, this.chimeraXPort, obsidianProteinHttp);
      notify.ok(`Opened in ChimeraX: ${cifUrl}.`);
    } catch (err) {
      notify.error("Open in ChimeraX", err);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Copy URL
  // ──────────────────────────────────────────────────────────────────────────

  private addPlddtLegend(viewerHost: HTMLElement): void {
    // Remove any existing legend first.
    viewerHost.querySelector(".molbio-plddt-legend")?.remove();
    const legend = viewerHost.createDiv({ cls: "molbio-plddt-legend" });
    legend.setAttribute("role", "group");
    legend.setAttribute("aria-label", "pLDDT confidence legend");
    // Each swatch carries its color name + confidence range as role=img with
    // an aria-label, so screen-reader users can associate the visual color
    // band with its range and AT can speak "Confidence color: red, value:
    // <50 Low".
    const items: Array<{ color: string; label: string; colorName: string }> = [
      { color: "#ff3333", label: "<50 Low", colorName: "red" },
      { color: "#ffffff", label: "50–70", colorName: "white" },
      { color: "#6666ff", label: ">90 High", colorName: "blue" },
    ];
    for (const { color, label, colorName } of items) {
      const item = legend.createDiv({ cls: "molbio-plddt-legend-item" });
      const swatch = item.createDiv({ cls: "molbio-plddt-swatch" });
      swatch.style.background = color;
      swatch.setAttribute("role", "img");
      swatch.setAttribute(
        "aria-label",
        `Confidence color: ${colorName}, value: ${label}`,
      );
      item.createSpan({ text: label });
    }
  }

  private handleCopyUrl(source: StructureSource): void {
    if (source.kind === "esmfold") {
      // ESMFold has no per-sequence URL; copy the raw PDB text instead so
      // the user can paste it into ChimeraX / PyMOL.
      this.copyText(source.prediction.pdb, "Copied ESMFold PDB text");
      return;
    }
    let url: string;
    if (source.kind === "alphafold") {
      url = canonicalizeStructureDownloadUrl(source.prediction.pdbUrl);
    } else {
      url = `https://files.rcsb.org/download/${source.entry.entryId}.pdb`;
    }
    this.copyText(url, "Copied PDB URL");
  }

  private copyText(text: string, notice: string): void {
    if (navigator.clipboard?.writeText) {
      navigator.clipboard
        .writeText(text)
        .then(() => notify.ok(notice))
        .catch(() => notify.copyFailed("manual"));
    } else {
      notify.copyFailed("no-api");
    }
  }
}
