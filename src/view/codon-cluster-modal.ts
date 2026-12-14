/**
 * codon-cluster-modal.ts — viewer for codon-usage clustering.
 *
 * Opened by the "Analyze / Show codon usage clustering…" command. The user
 * supplies a set of CDS sequences from one of three sources:
 *   1. Paste a FASTA blob.
 *   2. Pull all CDS / gene features from the active note's plasmid block.
 *   3. Pick plasmids from the vault and use their first CDS (or the whole
 *      sequence if no annotated CDS is present).
 *
 * Pressing "Cluster" runs the pure engine in `codon-usage-clustering.ts` and
 * renders an SVG dendrogram (root left, leaves right). Hovering a leaf shows
 * its top-5 codon biases; clicking a leaf opens its source vault note when
 * the leaf id corresponds to a known plasmid path.
 *
 * Each leaf is colour-tagged with its inferred host: E. coli (blue), yeast
 * (orange), mammalian / human (green), or "ambiguous" (gray). The host call
 * is a heuristic — see `inferHostFromVector` and `CANONICAL_HOST_PATTERNS`.
 *
 * Pure Obsidian DOM API. No frameworks, no innerHTML.
 */

import { App, setIcon } from "obsidian";
import { renderModalFooter } from "./modal-footer-actions";
import {
  clusterByCodonUsage,
  collectDendrogramLeaves,
  CODON_ORDER,
  findCodonOutliers,
  type CodonClusteringResult,
  type DendrogramNode,
} from "../plasmid/codon-usage-clustering";
import { parseFasta } from "../plasmid/fasta";
import { featureSequence } from "../plasmid/bio";
import {
  loadVaultPlasmids,
  extractFirstPlasmidBlock,
  type VaultPlasmid,
} from "../vault-utils";
import { parsePlasmidBlock } from "../plasmid/parse";
import { showLoadingOverlay } from "./ui-utils";
import { setSvgAccessibleLabel } from "../util/svg-accessible-label";
import type { PersistedModalPlugin } from "./persisted-modal-plugin";
import { MolBioModal } from "./molbio-modal";
import { notify } from "../util/notify";
import { openGraphNote } from "./graph-open-helpers";

// ────────────────────────────────────────────────────────────────────────────
// Public bootstrap
// ────────────────────────────────────────────────────────────────────────────

export interface OpenCodonClusterOptions {
  /** Optional pre-supplied sequences. When provided, the source picker is
   *  hidden and the modal launches straight into clustering. */
  sequences?: { id: string; name: string; cds: string }[];
  /** Initial pseudocount value (default 0.001). */
  pseudocount?: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Plugin contract for viewer-state persistence
// ────────────────────────────────────────────────────────────────────────────

/** Snapshot persisted across sessions. SVG dendrogram — no positions; just
 *  the source picker + pseudocount + selection. The `source` slug uses the
 *  modal's internal naming (`fasta` / `active-note` / `plasmids`); the prose
 *  spec calls these `fasta` / `active-cds` / `pick-plasmids` but those are
 *  presentational labels, not internal identifiers. */
export interface PersistedCodonClusterViewerState {
  source: "fasta" | "active-note" | "plasmids";
  pseudocount: number;
  selectedPlasmids?: string[];
  /** Truncated to the first 8KB to keep the settings payload small. */
  pastedFasta?: string;
  dendrogramCacheKey?: string;
  version: 1;
  savedAt: number;
}

export interface CodonClusterModalPlugin
  extends PersistedModalPlugin<"codonClusterViewerState", PersistedCodonClusterViewerState> {}

/** Cap on persisted FASTA size — see similarity-graph-modal for rationale. */
const CODON_PASTED_FASTA_MAX_BYTES = 8 * 1024;

/**
 * Open the codon-usage clustering modal. Accepted by `main.ts` as the
 * command callback.
 */
export function openCodonClusterModal(
  app: App,
  opts: OpenCodonClusterOptions = {},
  plugin: CodonClusterModalPlugin | null = null,
): void {
  new CodonClusterModal(app, opts, plugin).open();
}

// ────────────────────────────────────────────────────────────────────────────
// Canonical host codon patterns
// ────────────────────────────────────────────────────────────────────────────

/**
 * Per-host canonical absolute codon-frequency vectors (Kazusa, normalized to
 * proportions across all 64 codons rather than within each amino acid).
 *
 * The viewer compares each CDS's 64-d vector to these by cosine similarity
 * and tags the leaf with whichever host wins by at least a small margin. The
 * data is hard-coded so the viewer stays decoupled from `codon-optimize.ts`.
 *
 * Source: Kazusa codon-usage tables (CUTG release 13.0, 2007). Values are
 * illustrative — they're a hint, not a definitive call.
 *   E. coli K12     — https://www.kazusa.or.jp/codon/cgi-bin/showcodon.cgi?species=83333
 *   S. cerevisiae   — https://www.kazusa.or.jp/codon/cgi-bin/showcodon.cgi?species=4932
 *   H. sapiens      — https://www.kazusa.or.jp/codon/cgi-bin/showcodon.cgi?species=9606
 */
export const CANONICAL_HOST_PATTERNS: ReadonlyArray<{
  host: HostName;
  label: string;
  vector: readonly number[]; // length 64, sums to ~1
}> = (() => {
  // Helper: build a 64-d vector from a sparse codon → relative-count map.
  const buildVec = (counts: Record<string, number>): number[] => {
    const v = new Array(64).fill(0);
    let total = 0;
    for (const [c, n] of Object.entries(counts)) {
      const idx = CODON_ORDER.indexOf(c.toUpperCase());
      if (idx >= 0) {
        v[idx] = n;
        total += n;
      }
    }
    if (total > 0) for (let i = 0; i < 64; i++) v[i] /= total;
    return v;
  };

  // Counts derived from each organism's *total* codon usage (per-1000 frequency,
  // approximated to nearest integer). Stop codons omitted.
  const ECOLI_USAGE = {
    TTT: 22, TTC: 16, TTA: 13, TTG: 13, CTT: 11, CTC: 11, CTA: 4, CTG: 52,
    ATT: 30, ATC: 25, ATA: 5, ATG: 27,
    GTT: 18, GTC: 15, GTA: 11, GTG: 26,
    TCT: 8, TCC: 9, TCA: 7, TCG: 9, AGT: 8, AGC: 16,
    CCT: 7, CCC: 5, CCA: 8, CCG: 23,
    ACT: 9, ACC: 23, ACA: 7, ACG: 14,
    GCT: 15, GCC: 26, GCA: 21, GCG: 35,
    TAT: 16, TAC: 12,
    CAT: 13, CAC: 10,
    CAA: 15, CAG: 29,
    AAT: 18, AAC: 22,
    AAA: 35, AAG: 12,
    GAT: 32, GAC: 19,
    GAA: 39, GAG: 18,
    TGT: 5, TGC: 6,
    TGG: 14,
    CGT: 21, CGC: 22, CGA: 4, CGG: 5, AGA: 2, AGG: 1,
    GGT: 25, GGC: 29, GGA: 8, GGG: 11,
  };
  const YEAST_USAGE = {
    TTT: 26, TTC: 18, TTA: 26, TTG: 27, CTT: 12, CTC: 5, CTA: 13, CTG: 10,
    ATT: 30, ATC: 17, ATA: 18, ATG: 21,
    GTT: 22, GTC: 11, GTA: 12, GTG: 11,
    TCT: 23, TCC: 14, TCA: 19, TCG: 8, AGT: 14, AGC: 10,
    CCT: 14, CCC: 7, CCA: 18, CCG: 5,
    ACT: 20, ACC: 12, ACA: 18, ACG: 8,
    GCT: 21, GCC: 12, GCA: 16, GCG: 6,
    TAT: 19, TAC: 15,
    CAT: 14, CAC: 8,
    CAA: 27, CAG: 12,
    AAT: 36, AAC: 24,
    AAA: 42, AAG: 31,
    GAT: 38, GAC: 20,
    GAA: 47, GAG: 19,
    TGT: 8, TGC: 5,
    TGG: 11,
    CGT: 6, CGC: 3, CGA: 3, CGG: 1, AGA: 21, AGG: 9,
    GGT: 24, GGC: 9, GGA: 11, GGG: 6,
  };
  const HUMAN_USAGE = {
    TTT: 17, TTC: 21, TTA: 7, TTG: 13, CTT: 13, CTC: 20, CTA: 7, CTG: 40,
    ATT: 16, ATC: 21, ATA: 7, ATG: 22,
    GTT: 11, GTC: 14, GTA: 7, GTG: 28,
    TCT: 15, TCC: 22, TCA: 12, TCG: 4, AGT: 12, AGC: 19,
    CCT: 17, CCC: 20, CCA: 17, CCG: 7,
    ACT: 13, ACC: 19, ACA: 15, ACG: 6,
    GCT: 18, GCC: 28, GCA: 16, GCG: 7,
    TAT: 12, TAC: 16,
    CAT: 11, CAC: 15,
    CAA: 12, CAG: 35,
    AAT: 17, AAC: 19,
    AAA: 24, AAG: 32,
    GAT: 22, GAC: 26,
    GAA: 29, GAG: 40,
    TGT: 10, TGC: 12,
    TGG: 13,
    CGT: 5, CGC: 11, CGA: 6, CGG: 12, AGA: 12, AGG: 12,
    GGT: 11, GGC: 23, GGA: 17, GGG: 16,
  };

  return [
    { host: "ecoli", label: "E. coli K-12", vector: buildVec(ECOLI_USAGE) },
    { host: "yeast", label: "S. cerevisiae", vector: buildVec(YEAST_USAGE) },
    { host: "mammalian", label: "Mammalian (human)", vector: buildVec(HUMAN_USAGE) },
  ] as const;
})();

export type HostName = "ecoli" | "yeast" | "mammalian" | "ambiguous";

/**
 * Hex fallbacks per host. The live paint code consults a body-scoped CSS var
 * first (see HOST_VAR + resolveHostColor below) so mono mode and any future
 * theme remap automatically; the hex only fires when the var is undefined.
 */
const HOST_COLORS: Record<HostName, string> = {
  ecoli: "#3b82f6",     // blue
  yeast: "#f59e0b",     // orange
  mammalian: "#10b981", // green
  ambiguous: "#9ca3af", // gray
};

/**
 * Per-host body-scoped CSS variable. Each maps to a mono-aware role token so
 * `body.molbio-theme-mono` (defined in styles.css) automatically
 * desaturates the dendrogram dots and legend swatches without a runtime
 * branch. Mirrors the pattern used by `provenance-timeline-modal.ts`.
 */
const HOST_VAR: Record<HostName, string> = {
  ecoli: "--molbio-color-construct",
  yeast: "--molbio-color-analysis",
  mammalian: "--molbio-color-evidence",
  ambiguous: "--molbio-color-material",
};

/** Resolve the live host color, preferring the CSS variable when present so
 *  mono mode automatically desaturates. Falls back to the chromatic hex when
 *  the var is undefined (e.g., test-suite environments without document.body). */
/** Monotone's role greys sit close together, so the hosts take steps of its
 *  grey ramp instead: each 3:1 or more on the panel, then as far apart as the
 *  ramp allows (closest pair 1.57:1 light, 1.54:1 dark). */
const MONO_HOST_VAR: Record<"light" | "dark", Record<HostName, string>> = {
  light: { ecoli: "--molbio-mono-5", yeast: "--molbio-mono-6", mammalian: "--molbio-mono-9", ambiguous: "--molbio-mono-7" },
  dark: { ecoli: "--molbio-mono-6", yeast: "--molbio-mono-7", mammalian: "--molbio-mono-9", ambiguous: "--molbio-mono-8" },
};

function resolveHostColor(host: HostName): string {
  try {
    if (typeof document !== "undefined" && document.body) {
      const body = document.body.classList;
      const varName = body.contains("molbio-theme-mono")
        ? MONO_HOST_VAR[body.contains("theme-dark") ? "dark" : "light"][host]
        : HOST_VAR[host];
      const resolved = getComputedStyle(document.body).getPropertyValue(varName).trim();
      if (resolved) return resolved;
    }
  } catch {
    // Fall through to hex.
  }
  return HOST_COLORS[host];
}

const HOST_LABELS: Record<HostName, string> = {
  ecoli: "E. coli",
  yeast: "Yeast",
  mammalian: "Mammalian",
  ambiguous: "Ambiguous",
};

/**
 * Cosine similarity between two equal-length non-negative vectors. No
 * pseudocount — the canonical patterns are dense enough that zero-variance
 * isn't a concern. Caller-provided sequences with all-zero vectors are
 * handled in the inference function.
 */
function cosineSim(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na <= 0 || nb <= 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/**
 * Infer the most likely host given a sequence's 64-d codon-frequency vector.
 * Returns "ambiguous" when no single host pattern wins by at least 0.02
 * cosine-similarity over the runner-up.
 */
export function inferHostFromVector(vector: readonly number[]): {
  host: HostName;
  similarity: number;
} {
  if (vector.length === 0 || vector.every((v) => v === 0)) {
    return { host: "ambiguous", similarity: 0 };
  }
  const scores = CANONICAL_HOST_PATTERNS.map((p) => ({
    host: p.host as HostName,
    sim: cosineSim(vector, p.vector),
  })).sort((a, b) => b.sim - a.sim);
  const top = scores[0];
  const runnerUp = scores[1];
  if (!top || top.sim <= 0) return { host: "ambiguous", similarity: 0 };
  if (runnerUp && top.sim - runnerUp.sim < 0.02) {
    return { host: "ambiguous", similarity: top.sim };
  }
  return { host: top.host, similarity: top.sim };
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

interface SequenceSource {
  id: string;
  name: string;
  cds: string;
  /** Optional vault path so the leaf can open the source note on click. */
  notePath?: string;
}

type SourceKind = "fasta" | "active-note" | "plasmids";

export class CodonClusterModal extends MolBioModal {
  private vaultPlasmids: VaultPlasmid[] = [];
  private vaultScanError: string | null = null;
  private readonly plugin: CodonClusterModalPlugin | null;

  // Form state.
  private sourceKind: SourceKind = "fasta";
  private fastaText = "";
  private selectedPlasmidPaths = new Set<string>();
  private pseudocount: number;

  // DOM handles set during build.
  private bodyEl!: HTMLElement;
  private sourceContainer!: HTMLElement;
  private clusterBtn!: HTMLButtonElement;
  private resetBtn: HTMLButtonElement | null = null;
  private resultsEl!: HTMLElement;
  private statsEl!: HTMLElement;

  private prefilledSequences: SequenceSource[] | null = null;

  constructor(
    app: App,
    opts: OpenCodonClusterOptions,
    plugin: CodonClusterModalPlugin | null = null,
  ) {
    super(app, { title: "Codon usage clustering" });
    this.plugin = plugin;
    this.pseudocount = opts.pseudocount ?? 0.001;
    if (opts.sequences && opts.sequences.length > 0) {
      this.prefilledSequences = opts.sequences.map((s) => ({
        id: s.id,
        name: s.name,
        cds: s.cds,
      }));
    }
    // Restore saved state before the form builds — overrides defaults but
    // never wins over caller-supplied prefilled sequences.
    this.restoreFromSettings(opts);
  }

  /** Hydrate sourceKind, pseudocount, FASTA text, and plasmid selection from
   *  settings. Caller opts win when both are present (a programmatic open
   *  with explicit sequences should not be overridden by the snapshot). */
  private restoreFromSettings(opts: OpenCodonClusterOptions): void {
    const saved = this.plugin?.settings?.codonClusterViewerState;
    if (!saved || saved.version !== 1) return;
    if (
      saved.source === "fasta" ||
      saved.source === "active-note" ||
      saved.source === "plasmids"
    ) {
      this.sourceKind = saved.source;
    }
    if (
      typeof saved.pseudocount === "number" &&
      Number.isFinite(saved.pseudocount) &&
      opts.pseudocount === undefined
    ) {
      this.pseudocount = saved.pseudocount;
    }
    if (typeof saved.pastedFasta === "string") {
      this.fastaText = saved.pastedFasta;
    }
    if (Array.isArray(saved.selectedPlasmids)) {
      this.selectedPlasmidPaths = new Set(
        saved.selectedPlasmids.filter((p): p is string => typeof p === "string"),
      );
    }
  }

  onOpen(): void {
    super.onOpen();
    // Viz-with-canvas preset. Codon-cluster's PCA/dendrogram is a
    // compact viz — a 800×600 cap fits the controls + plot without wasted
    // whitespace at 1440p.
    this.setVizCanvasSize({ maxW: 800, maxH: 600 });
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-codon-cluster-modal");

    contentEl.createEl("p", {
      cls: "molbio-modal-hint molbio-modal-workflow-cue",
      text: "Group a set of CDSs by their codon usage patterns — useful for finding host-adapted homologs.",
    });

    // Render the full form immediately so the layout is stable on open.
    // The vault scan runs in the background and re-renders only the
    // plasmid-picker pane when it completes; the debounced spinner skips
    // the flash entirely for sub-150ms cached scans.
    this.bodyEl = contentEl.createDiv({ cls: "molbio-codon-cluster-body" });
    this.buildHeader();
    this.statsEl = this.bodyEl.createDiv({ cls: "molbio-codon-cluster-stats" });
    this.resultsEl = this.bodyEl.createDiv({ cls: "molbio-codon-cluster-results molbio-codon-cluster-results-reserve" });
    // Reserve vertical space so the empty-state → dendrogram SVG transition
    // doesn't cause a visible frame jump (layout shift). ~320px holds
    // the dendrogram plus its legend.
    this.renderEmptyState();
    renderModalFooter(contentEl, this, { closeLabel: "Close" });

    // Initial focus: paste textarea (default source) lets the user start typing
    // immediately. When the user has switched to a different source kind on a
    // prior open we focus the source dropdown instead.
    setTimeout(() => {
      if (this.sourceKind === "fasta") {
        const ta = this.sourceContainer?.querySelector<HTMLTextAreaElement>(
          ".molbio-codon-cluster-fasta",
        );
        if (ta) {
          ta.focus();
          return;
        }
      }
      const select = contentEl.querySelector<HTMLSelectElement>(
        "#molbio-codon-cluster-source",
      );
      select?.focus();
    }, 0);

    // Only run the vault scan when the user actually needs
    // the plasmid list. Default source is "Paste FASTA", which doesn't read
    // any plasmids, so an unconditional scan would flash the loading overlay
    // on every open. The scan fires only when
    // the user is on (or switches to) the "Pick vault plasmids" source. When
    // the modal opens with prefilled sequences we still need to run
    // clustering, so handle that branch without touching the vault.
    if (this.prefilledSequences) {
      this.runClustering(this.prefilledSequences);
    }
    if (this.sourceKind === "plasmids") {
      void this.ensureVaultPlasmidsLoaded();
    }

    // Mod+Enter triggers Cluster from anywhere, so keyboard
    // users editing FASTA in the textarea need not tab to the button.
    this.scope.register(["Mod"], "Enter", () => {
      this.clusterBtn?.click();
    });
  }

  /** Lazy vault scan: kicked off on demand by the source dropdown when the
   *  user picks "Pick vault plasmids", or on open when that source was
   *  pre-selected via options. Idempotent — repeated calls return the same
   *  cached list once loaded. The loading overlay debounces below 150ms so
   *  cached scans flash invisibly. */
  private vaultLoadPromise: Promise<void> | null = null;
  private async ensureVaultPlasmidsLoaded(): Promise<void> {
    if (this.vaultLoadPromise) return this.vaultLoadPromise;
    const loading = showLoadingOverlay(this.bodyEl, {
      text: "Scanning vault for plasmid notes…",
    });
    this.vaultLoadPromise = loadVaultPlasmids(this.app).then((plasmids) => {
      this.vaultPlasmids = plasmids;
      this.vaultScanError = null;
      loading.update(
        plasmids.length === 0
          ? "No plasmid notes found"
          : `Loaded ${plasmids.length} plasmid note${plasmids.length === 1 ? "" : "s"}`,
      );
      loading.hide();
      // Re-render only the source pane so the picker reflects the loaded
      // vault list — the rest of the form stays put with no layout shift.
      this.renderSourcePane();
    }, (err) => {
      // Surface vault-scan failure instead of leaving the loading
      // overlay forever on transient I/O errors. Reset the cached promise
      // so a retry (user picks the source again) can re-attempt the scan.
      loading.hide();
      this.vaultLoadPromise = null;
      this.vaultScanError = "Could not scan plasmid notes. Retry or paste FASTA instead.";
      console.warn("[molbio] codon-cluster: vault scan failed:", err);
      if (this.sourceContainer) this.renderSourcePane();
    });
    return this.vaultLoadPromise;
  }

  onClose(): void {
    // Persist the curated form state before tearing the DOM down. Best-effort.
    void this.persistToSettings();
    this.contentEl.empty();
    super.onClose();
  }

  // ──────────────────────────────────────────────────────────────────────
  // Persistence
  // ──────────────────────────────────────────────────────────────────────

  /** Capture the active source kind, pseudocount, FASTA text, and selection
   *  set. Best-effort; failures log silently. */
  private async persistToSettings(): Promise<void> {
    const plugin = this.plugin;
    if (!plugin || typeof plugin.saveSettings !== "function") return;
    try {
      const selectedPlasmids = this.sourceKind === "plasmids"
        ? [...this.selectedPlasmidPaths]
        : undefined;
      const pastedFasta = this.sourceKind === "fasta" && this.fastaText.length > 0
        ? truncateFastaForCodonStorage(this.fastaText)
        : undefined;
      plugin.settings.codonClusterViewerState = {
        source: this.sourceKind,
        pseudocount: this.pseudocount,
        selectedPlasmids,
        pastedFasta,
        dendrogramCacheKey: computeCodonClusterCacheKey({
          source: this.sourceKind,
          pseudocount: this.pseudocount,
          selectedPlasmids,
          pastedFasta,
        }),
        version: 1,
        savedAt: Date.now(),
      };
      await plugin.saveSettings();
    } catch (err) {
      console.warn("[molbio] failed to persist codon-cluster viewer state:", err);
    }
  }

  /** Discard the saved snapshot and reset the form to defaults. */
  private resetState(): void {
    this.sourceKind = "fasta";
    this.fastaText = "";
    this.selectedPlasmidPaths.clear();
    this.pseudocount = 0.001;
    if (this.plugin?.settings && this.plugin.settings.codonClusterViewerState !== undefined) {
      this.plugin.settings.codonClusterViewerState = undefined;
      void (async () => {
        try {
          await this.plugin?.saveSettings();
        } catch (err) {
          console.warn("[molbio] failed to clear codon-cluster viewer state:", err);
        }
      })();
    }
    // Re-render the form so the picker reflects the reset state.
    if (this.sourceContainer) this.renderSourcePane();
    if (this.resultsEl) this.renderEmptyState();
    if (this.statsEl) this.statsEl.empty();
    notify.ok("Codon-cluster viewer reset.");
  }

  // ── Header ───────────────────────────────────────────────────────────────

  private buildHeader(): void {
    const header = this.bodyEl.createDiv({ cls: "molbio-codon-cluster-header" });

    // Source dropdown.
    const sourceRow = header.createDiv({ cls: "molbio-codon-cluster-row" });
    sourceRow.createEl("label", {
      text: "Source",
      cls: "molbio-codon-cluster-label",
      attr: { for: "molbio-codon-cluster-source" },
    });
    const sourceSelect = sourceRow.createEl("select", {
      cls: "molbio-codon-cluster-select",
      attr: { id: "molbio-codon-cluster-source", "aria-label": "Sequence source" },
    }) as HTMLSelectElement;
    sourceSelect.createEl("option", {
      value: "fasta",
      text: "Paste FASTA — one or more CDS records",
    });
    sourceSelect.createEl("option", {
      value: "active-note",
      text: "Active note's CDS features",
    });
    sourceSelect.createEl("option", {
      value: "plasmids",
      text: "Pick vault plasmids (first CDS each)",
    });
    sourceSelect.value = this.sourceKind;
    sourceSelect.addEventListener("change", () => {
      this.sourceKind = sourceSelect.value as SourceKind;
      this.renderSourcePane();
      // Lazy: only kick off the vault scan when the user actually needs the
      // plasmid list. Idempotent so switching back-and-forth is cheap.
      if (this.sourceKind === "plasmids") {
        void this.ensureVaultPlasmidsLoaded();
      }
    });

    this.sourceContainer = header.createDiv({ cls: "molbio-codon-cluster-source-pane" });
    this.renderSourcePane();

    // Pseudocount slider.
    const pseudoRow = header.createDiv({ cls: "molbio-codon-cluster-row" });
    const pseudoLabel = pseudoRow.createEl("label", {
      text: "Pseudocount",
      cls: "molbio-codon-cluster-label",
      attr: {
        for: "molbio-codon-cluster-pseudo",
        "aria-description": "Smooths near-zero codons in short CDS. Default 0.001 works for most sequences.",
        "data-full-text": "Smooths near-zero codons in short CDS. Default 0.001 works for most sequences.",
      },
    });
    const pseudoHelp = pseudoLabel.createSpan({
      cls: "molbio-codon-cluster-help-icon",
      text: " ⓘ",
      attr: { "aria-hidden": "true" },
    });
    void pseudoHelp;
    const pseudoSlider = pseudoRow.createEl("input", {
      cls: "molbio-codon-cluster-slider",
      attr: {
        id: "molbio-codon-cluster-pseudo",
        type: "range",
        min: "0",
        max: "0.05",
        step: "0.001",
        value: String(this.pseudocount),
        // A11y name + value text for the pseudocount slider.
        "aria-label": "Codon pseudocount (smooths near-zero codons)",
        "aria-description": "Smooths near-zero codons. Default 0.001.",
        "data-full-text": "Smooths near-zero codons. Default 0.001.",
        "aria-valuetext": this.pseudocount.toFixed(3),
      },
    }) as HTMLInputElement;
    const pseudoValue = pseudoRow.createSpan({
      cls: "molbio-codon-cluster-slider-value",
      text: this.pseudocount.toFixed(3),
    });
    pseudoSlider.addEventListener("input", () => {
      this.pseudocount = Number.parseFloat(pseudoSlider.value);
      const text = this.pseudocount.toFixed(3);
      pseudoValue.setText(text);
      pseudoSlider.setAttribute("aria-valuetext", text);
    });

    // Cluster CTA.
    const ctaRow = header.createDiv({ cls: "molbio-codon-cluster-cta-row" });
    this.clusterBtn = ctaRow.createEl("button", {
      text: "Cluster",
      cls: "mod-cta molbio-codon-cluster-cta",
    });
    this.clusterBtn.addEventListener("click", () => {
      void this.gatherAndCluster();
    });

    // Reset chip. Only rendered when persistence is wired so test
    // rigs see the original UI shape.
    if (this.plugin) {
      const resetBtn = ctaRow.createEl("button", {
        cls: "molbio-codon-cluster-reset",
        attr: {
          type: "button",
          "aria-label": "Reset codon-cluster viewer",
          "aria-description": "Discard saved source, pseudocount, and selection.",
          "data-full-text": "Discard saved source, pseudocount, and selection.",
        },
      });
      const icon = resetBtn.createSpan({ cls: "molbio-codon-cluster-reset-icon" });
      setIcon(icon, "rotate-ccw");
      resetBtn.createSpan({ text: "Reset" });
      resetBtn.addEventListener("click", () => this.resetState());
      this.resetBtn = resetBtn;
    }
  }

  private renderSourcePane(): void {
    this.sourceContainer.empty();
    if (this.sourceKind === "fasta") {
      this.sourceContainer.createEl("p", {
        text: "Paste one or more CDS records in FASTA format.",
        cls: "molbio-codon-cluster-hint",
      });
      const ta = this.sourceContainer.createEl("textarea", {
        cls: "molbio-codon-cluster-fasta",
        attr: {
          rows: "6",
          placeholder: ">gene1\nATGAAA…\n>gene2\nATGGGG…",
          spellcheck: "false",
          autocorrect: "off",
          autocapitalize: "off",
          "aria-label": "FASTA input",
        },
      }) as HTMLTextAreaElement;
      ta.value = this.fastaText;
      ta.addEventListener("input", () => { this.fastaText = ta.value; });
    } else if (this.sourceKind === "active-note") {
      const file = this.app.workspace.getActiveFile();
      this.sourceContainer.createEl("p", {
        text: file
          ? `Will read CDS / gene features from "${file.basename}".`
          : "No active note. Open a plasmid note first.",
        cls: "molbio-codon-cluster-hint",
      });
    } else {
      if (this.vaultScanError) {
        this.sourceContainer.createEl("p", {
          text: this.vaultScanError,
          cls: "molbio-codon-cluster-hint",
        });
        const retryBtn = this.sourceContainer.createEl("button", {
          text: "Retry scan",
          cls: "molbio-codon-cluster-secondary",
          attr: { type: "button" },
        });
        retryBtn.addEventListener("click", () => {
          this.vaultScanError = null;
          void this.ensureVaultPlasmidsLoaded();
        });
        return;
      }
      this.sourceContainer.createEl("p", {
        text: this.vaultPlasmids.length
          ? `Pick plasmids (${this.selectedPlasmidPaths.size} selected). The first CDS feature is used; if none, the full sequence is used.`
          : "No plasmid notes found in the vault.",
        cls: "molbio-codon-cluster-hint",
      });
      const list = this.sourceContainer.createDiv({
        cls: "molbio-codon-cluster-plasmid-list",
        attr: { role: "listbox" },
      });
      for (const p of this.vaultPlasmids) {
        const row = list.createEl("label", { cls: "molbio-codon-cluster-plasmid-row" });
        const cb = row.createEl("input", {
          attr: { type: "checkbox" },
        }) as HTMLInputElement;
        cb.checked = this.selectedPlasmidPaths.has(p.path);
        cb.addEventListener("change", () => {
          if (cb.checked) this.selectedPlasmidPaths.add(p.path);
          else this.selectedPlasmidPaths.delete(p.path);
        });
        row.createSpan({ text: p.name, cls: "molbio-codon-cluster-plasmid-name" });
        row.createSpan({
          text: ` ${p.path}`,
          cls: "molbio-codon-cluster-plasmid-path",
        });
      }
    }
  }

  // ── Source gathering ────────────────────────────────────────────────────

  private async gatherAndCluster(): Promise<void> {
    let sources: SequenceSource[] = [];
    try {
      if (this.sourceKind === "fasta") {
        sources = this.gatherFromFasta();
      } else if (this.sourceKind === "active-note") {
        sources = await this.gatherFromActiveNote();
      } else {
        sources = await this.gatherFromVaultPlasmids();
      }
    } catch (err) {
      notify.error("Gather sequences", err);
      return;
    }
    if (sources.length === 0) {
      notify.warn("No usable CDS sequences found in the selected source.");
      return;
    }
    this.runClustering(sources);
  }

  private gatherFromFasta(): SequenceSource[] {
    if (!this.fastaText.trim()) return [];
    const parsed = parseFasta(this.fastaText);
    if (!parsed.ok) {
      throw new Error(parsed.errors.join("; "));
    }
    return parsed.records.map((r) => ({
      id: r.name || "(unnamed)",
      name: r.name || "(unnamed)",
      cds: r.sequence,
    }));
  }

  private async gatherFromActiveNote(): Promise<SequenceSource[]> {
    const file = this.app.workspace.getActiveFile();
    if (!file) throw new Error("No active note.");
    const text = await this.app.vault.cachedRead(file);
    const block = extractFirstPlasmidBlock(text);
    if (!block) throw new Error("Active note has no plasmid block.");
    const parsed = parsePlasmidBlock(block);
    if (!parsed.ok) {
      throw new Error(`Plasmid block parse error: ${parsed.errors[0]?.message ?? "unknown"}`);
    }
    const plasmid = parsed.plasmid;
    const out: SequenceSource[] = [];
    for (const f of plasmid.features) {
      const kind = String(f.type ?? "").toLowerCase();
      if (kind !== "cds" && kind !== "gene") continue;
      const seq = featureSequence(plasmid, f);
      if (!seq) continue;
      const featureName = f.name || String(f.type);
      out.push({
        id: `${file.path}#${featureName}-${f.start}`,
        name: f.name || `${f.type} ${f.start}-${f.end}`,
        cds: seq,
        notePath: file.path,
      });
    }
    return out;
  }

  private async gatherFromVaultPlasmids(): Promise<SequenceSource[]> {
    const out: SequenceSource[] = [];
    for (const p of this.vaultPlasmids) {
      if (!this.selectedPlasmidPaths.has(p.path)) continue;
      // Prefer first CDS / gene feature; fall back to whole sequence.
      const cdsLikeFeature = p.plasmid.features.find((f) => {
        const k = String(f.type ?? "").toLowerCase();
        return k === "cds" || k === "gene";
      });
      const seq = cdsLikeFeature
        ? featureSequence(p.plasmid, cdsLikeFeature)
        : p.plasmid.sequence;
      if (!seq) continue;
      out.push({
        id: p.path,
        name: cdsLikeFeature
          ? `${p.name} · ${cdsLikeFeature.name || cdsLikeFeature.type}`
          : p.name,
        cds: seq,
        notePath: p.path,
      });
    }
    return out;
  }

  // ── Clustering + render ─────────────────────────────────────────────────

  private runClustering(sources: readonly SequenceSource[]): void {
    let result: CodonClusteringResult;
    try {
      result = clusterByCodonUsage({
        sequences: sources.map((s) => ({ id: s.id, name: s.name, cds: s.cds })),
        pseudocount: this.pseudocount,
      });
    } catch (err) {
      notify.error("Clustering", err);
      return;
    }
    const noteByLabel = new Map<string, string>();
    for (const s of sources) {
      if (s.notePath) noteByLabel.set(s.id, s.notePath);
    }
    this.renderResults(result, sources, noteByLabel);
    // Persist on successful cluster so the next session lands on the same form.
    void this.persistToSettings();
  }

  private renderResults(
    result: CodonClusteringResult,
    sources: readonly SequenceSource[],
    noteByLabel: Map<string, string>,
  ): void {
    this.resultsEl.empty();

    if (result.leafLabels.length === 0) {
      this.renderEmptyState();
      this.statsEl.empty();
      return;
    }

    // Stats line.
    this.statsEl.empty();
    const outlierThreshold = 1.5;
    const outliers = findCodonOutliers(result, outlierThreshold);
    this.statsEl.createSpan({
      text: `${result.leafLabels.length} CDS`,
      cls: "molbio-codon-cluster-stats-summary",
    });
    const outlierSpan = this.statsEl.createSpan({
      text: ` · ${outliers.length} outlier${outliers.length === 1 ? "" : "s"}`,
      cls: "molbio-codon-cluster-stats-outliers",
    });
    const outlierDescription =
      `An outlier is a leaf whose codon-frequency vector is more than ${outlierThreshold}σ ` +
      "from the mean of all leaves. Outliers are drawn with a thicker, error-coloured ring on the dendrogram.";
    outlierSpan.setAttribute("aria-description", outlierDescription);
    outlierSpan.setAttribute("data-full-text", outlierDescription);
    if (result.warnings.length > 0) {
      const warnList = this.statsEl.createDiv({ cls: "molbio-codon-cluster-warnings" });
      warnList.createSpan({ text: `${result.warnings.length} warning${result.warnings.length === 1 ? "" : "s"}: `, cls: "molbio-codon-cluster-warn-prefix" });
      warnList.createSpan({ text: result.warnings[0], cls: "molbio-codon-cluster-warn-text" });
      if (result.warnings.length > 1) {
        warnList.createSpan({
          text: ` (+${result.warnings.length - 1} more)`,
          cls: "molbio-codon-cluster-warn-text-extra",
        });
      }
    }

    // Host legend (with tooltips explaining each call).
    const legend = this.resultsEl.createDiv({
      cls: "molbio-codon-cluster-legend",
      attr: { role: "list", "aria-label": "Host inference legend" },
    });
    const HOST_TOOLTIPS: Record<HostName, string> = {
      ecoli: "Cosine-similarity match to canonical E. coli K-12 codon usage (Kazusa).",
      yeast: "Cosine-similarity match to canonical S. cerevisiae codon usage (Kazusa).",
      mammalian: "Cosine-similarity match to canonical human codon usage (Kazusa).",
      ambiguous:
        "No single host pattern wins by ≥0.02 cosine similarity over the runner-up — the codon profile is too generic to call.",
    };
    for (const host of ["ecoli", "yeast", "mammalian", "ambiguous"] as const) {
      const item = legend.createDiv({
        cls: "molbio-codon-cluster-legend-item",
        attr: {
          role: "listitem",
          "aria-description": HOST_TOOLTIPS[host],
          "data-full-text": HOST_TOOLTIPS[host],
        },
      });
      const dot = item.createSpan({ cls: "molbio-codon-cluster-legend-dot" });
      // Prefer the body-scoped CSS var so mono mode picks up the grayscale
      // ramp; the hex is the last-ditch fallback for headless test runners.
      dot.style.background = resolveHostColor(host);
      item.createSpan({ text: HOST_LABELS[host] });
    }
    if (outliers.length > 0) {
      const outlierItem = legend.createDiv({
        cls: "molbio-codon-cluster-legend-item molbio-codon-cluster-legend-outlier",
        attr: {
          role: "listitem",
          "aria-description": `Leaves whose codon-usage vector lies >${outlierThreshold}σ from the leaf-mean. Drawn with a thick error-coloured ring.`,
          "data-full-text": `Leaves whose codon-usage vector lies >${outlierThreshold}σ from the leaf-mean. Drawn with a thick error-coloured ring.`,
        },
      });
      const ring = outlierItem.createSpan({ cls: "molbio-codon-cluster-legend-ring" });
      void ring;
      outlierItem.createSpan({ text: `outlier (>${outlierThreshold}σ)` });
    }

    // Dendrogram SVG.
    const svgWrap = this.resultsEl.createDiv({ cls: "molbio-codon-cluster-svg-wrap" });
    const sourceMap = new Map<string, SequenceSource>();
    for (const s of sources) sourceMap.set(s.id, s);
    this.renderDendrogram(svgWrap, result, sourceMap, noteByLabel, new Set(outliers));
  }

  private renderEmptyState(): void {
    this.resultsEl.empty();
    const wrap = this.resultsEl.createDiv({
      cls: "molbio-modal-empty-state molbio-codon-cluster-empty",
    });
    const iconHost = wrap.createDiv({ cls: "molbio-library-empty-icon" });
    setIcon(iconHost, "git-branch");
    wrap.createEl("h3", {
      cls: "molbio-modal-empty-state-title",
      text: "No clustering yet",
    });
    wrap.createEl("p", {
      cls: "molbio-modal-empty-state-desc",
      text: "Pick a source above and click Cluster to build a codon-usage dendrogram.",
    });
  }

  private renderDendrogram(
    container: HTMLElement,
    result: CodonClusteringResult,
    sources: Map<string, SequenceSource>,
    noteByLabel: Map<string, string>,
    outlierSet: Set<string>,
  ): void {
    const SVG_NS = "http://www.w3.org/2000/svg";
    const leaves = collectDendrogramLeaves(result.root);
    const leafCount = leaves.length;
    // Squeeze leaf height when the tree is dense so labels don't overlap.
    // 14px is enough for legible single-line labels at small font size.
    const leafHeight = leafCount > 30 ? 16 : leafCount > 18 ? 20 : 24;
    const leftPad = 16;
    // Cap displayed label width to a fixed budget when many leaves are present.
    // Full names remain in passive metadata instead of SVG title tooltips.
    const labelCharBudget = leafCount > 24 ? 22 : leafCount > 12 ? 32 : 48;
    const visibleLongest = leaves.reduce(
      (m, l) => Math.max(m, Math.min(l.name.length, labelCharBudget)),
      0,
    );
    const rightPad = Math.max(140, Math.min(320, visibleLongest * 7 + 32));
    const width = Math.max(420, 480 + Math.min(leafCount * 4, 240));
    const height = leafCount * leafHeight + leafHeight;

    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "molbio-codon-cluster-svg");
    svg.setAttribute("width", String(width));
    svg.setAttribute("height", String(height));
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.setAttribute("role", "img");
    // SVG nodes are named through referenced <desc> elements: an SVG
    // aria-label crashes Obsidian's hover tooltip ("isShown is not a function").
    setSvgAccessibleLabel(svg, `Codon-usage dendrogram with ${leafCount} sequences`, svg);
    svg.setAttribute("aria-description", `Codon-usage dendrogram with ${leafCount} sequences`);
    svg.setAttribute("data-full-text", `Codon-usage dendrogram with ${leafCount} sequences`);

    // Compute per-node x = scaled(height). Root has the largest height.
    const rootHeight = result.root.height || 1;
    const drawWidth = Math.max(120, width - leftPad - rightPad);
    const xForHeight = (h: number): number => leftPad + drawWidth * (1 - h / rootHeight);

    interface Layout {
      node: DendrogramNode;
      x: number;
      y: number;
      children: Layout[];
    }
    let leafIdx = 0;
    const buildLayout = (n: DendrogramNode): Layout => {
      if (n.children.length === 0) {
        const y = leafHeight / 2 + leafIdx * leafHeight;
        leafIdx++;
        return { node: n, x: xForHeight(0), y, children: [] };
      }
      const childLayouts = n.children.map(buildLayout);
      const ys = childLayouts.map((c) => c.y);
      return {
        node: n,
        x: xForHeight(n.height),
        y: ys.reduce((a, b) => a + b, 0) / ys.length,
        children: childLayouts,
      };
    };
    const layout = buildLayout(result.root);

    // Draw edges (vertical + horizontal lines).
    const drawEdges = (ln: Layout): void => {
      if (ln.children.length === 0) return;
      const ys = ln.children.map((c) => c.y);
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      const v = document.createElementNS(SVG_NS, "line");
      v.setAttribute("x1", String(ln.x));
      v.setAttribute("y1", String(minY));
      v.setAttribute("x2", String(ln.x));
      v.setAttribute("y2", String(maxY));
      v.setAttribute("class", "molbio-codon-cluster-edge");
      svg.appendChild(v);
      for (const child of ln.children) {
        const h = document.createElementNS(SVG_NS, "line");
        h.setAttribute("x1", String(ln.x));
        h.setAttribute("y1", String(child.y));
        h.setAttribute("x2", String(child.x));
        h.setAttribute("y2", String(child.y));
        h.setAttribute("class", "molbio-codon-cluster-edge");
        svg.appendChild(h);
        drawEdges(child);
      }
    };
    drawEdges(layout);

    // Draw leaf glyphs and labels.
    const drawLeaves = (ln: Layout): void => {
      if (ln.children.length === 0) {
        const id = ln.node.id;
        const vector = result.codonFrequencies[id] ?? [];
        const { host } = inferHostFromVector(vector);
        const isOutlier = outlierSet.has(id);

        const dot = document.createElementNS(SVG_NS, "circle");
        dot.setAttribute("cx", String(ln.x + 4));
        dot.setAttribute("cy", String(ln.y));
        dot.setAttribute("r", isOutlier ? "5" : "4");
        // Mono-aware fill via CSS var; falls back to the chromatic hex.
        dot.setAttribute("fill", resolveHostColor(host));
        dot.setAttribute("class", "molbio-codon-cluster-leaf-dot" + (isOutlier ? " is-outlier" : ""));
        dot.setAttribute("data-host", host);
        const leafDetail = this.buildLeafTooltip(id, vector, host, isOutlier);
        dot.setAttribute("aria-description", leafDetail);
        dot.setAttribute("data-full-text", leafDetail);
        if (isOutlier) {
          // The stroke colour is a CSS rule: an SVG attribute does not resolve `var()`.
          dot.setAttribute("stroke-width", "2");
        }
        svg.appendChild(dot);

        const text = document.createElementNS(SVG_NS, "text");
        text.setAttribute("x", String(ln.x + 12));
        text.setAttribute("y", String(ln.y + 4));
        text.setAttribute("class", "molbio-codon-cluster-leaf-label");
        const fullName = ln.node.name || id;
        text.textContent =
          fullName.length > labelCharBudget
            ? `${fullName.slice(0, Math.max(1, labelCharBudget - 1))}…`
            : fullName;
        svg.appendChild(text);

        text.setAttribute("aria-description", fullName);
        text.setAttribute("data-full-text", fullName);

        // Click on the leaf label or dot opens the source note when known.
        // Safety invariant: openNote() routes through openGraphNote, whose
        // missing-target branch is create-on-click — attach the handler ONLY when
        // notePath is known. Never wire it to an unknown label or it would create an
        // empty note at the vault root.
        const notePath = noteByLabel.get(id);
        if (notePath) {
          dot.classList.add("is-linked");
          text.classList.add("is-linked");
          dot.setAttribute("role", "button");
          dot.setAttribute("tabindex", "0");
          setSvgAccessibleLabel(dot, `Open ${fullName}`, svg);
          text.setAttribute("role", "button");
          text.setAttribute("tabindex", "0");
          setSvgAccessibleLabel(text, `Open ${fullName}`, svg);
          const handler = (): void => { void this.openNote(notePath); };
          const onKeydown = (ev: KeyboardEvent): void => {
            if (ev.key === "Enter" || ev.key === " ") {
              ev.preventDefault();
              handler();
            }
          };
          dot.addEventListener("click", handler);
          dot.addEventListener("keydown", onKeydown);
          text.addEventListener("click", handler);
          text.addEventListener("keydown", onKeydown);
        }
      }
      for (const c of ln.children) drawLeaves(c);
    };
    drawLeaves(layout);

    container.appendChild(svg);
  }

  private buildLeafTooltip(
    id: string,
    vector: readonly number[],
    host: HostName,
    isOutlier: boolean,
  ): string {
    if (vector.length === 0) return id;
    // Format as an aligned mini-table so the percentages line up vertically
    // in the native browser tooltip (which respects \n and runs of spaces).
    const ranked = vector
      .map((v, idx) => ({ codon: CODON_ORDER[idx], v }))
      .filter((x) => x.v > 0)
      .sort((a, b) => b.v - a.v)
      .slice(0, 5);
    const codonRows =
      ranked.length === 0
        ? "  (none)"
        : ranked
            .map((x) => {
              const pct = `${(x.v * 100).toFixed(1)}%`.padStart(6, " ");
              return `  ${x.codon}  ${pct}`;
            })
            .join("\n");
    const hostStr = HOST_LABELS[host];
    const outlierLine = isOutlier ? "\n⚠ Codon-usage outlier (>1.5σ from mean)" : "";
    return `${id}\nHost: ${hostStr}${outlierLine}\n\nTop 5 codons:\n${codonRows}`;
  }

  private async openNote(path: string): Promise<void> {
    // Unified open path (see graph-open-helpers). Real files open
    // directly; missing targets surface Obsidian's create-on-click prompt.
    try {
      if (await openGraphNote(this.app, path)) this.close();
    } catch (err) {
      notify.error(`Open ${path}`, err);
    }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Persistence helpers
// ────────────────────────────────────────────────────────────────────────────

/** Cap the persisted FASTA blob at the configured byte budget. */
function truncateFastaForCodonStorage(text: string): string {
  if (!text) return "";
  if (text.length <= CODON_PASTED_FASTA_MAX_BYTES) return text;
  return text.slice(0, CODON_PASTED_FASTA_MAX_BYTES);
}

/** Cheap hash over (source, pseudocount, selection) → cache key. */
function computeCodonClusterCacheKey(input: {
  source: SourceKind;
  pseudocount: number;
  selectedPlasmids?: readonly string[];
  pastedFasta?: string;
}): string {
  const sorted = input.selectedPlasmids ? [...input.selectedPlasmids].sort() : [];
  const fastaHash = input.pastedFasta
    ? cheapHash(input.pastedFasta).toString(36)
    : "";
  const seed = `${input.source}|${input.pseudocount.toFixed(4)}|${sorted.join(",")}|${fastaHash}`;
  return cheapHash(seed).toString(36);
}

function cheapHash(seed: string): number {
  let hash = 5381;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 33) ^ seed.charCodeAt(i);
  }
  return hash >>> 0;
}
