import { copyStandaloneExport, captureStandaloneExportPrivacy, prepareStandaloneExport, StandaloneExportPrivacy, StandaloneExportCancelled, writeWithPrivateOwnership } from "../standalone-export-privacy";
import { mutateSourceFrontmatter } from "../util/source-frontmatter";
import { formatAmbiguousPositions, msaCompareResidues } from "../plasmid/msa-conservation";
/**
 * comparison-modal.ts — Side-by-side plasmid comparison modal.
 *
 * Shows stats, feature diff, and (optionally) a sequence alignment summary
 * for two plasmids chosen from the vault.
 */

import { App, TFile, normalizePath, setIcon } from "obsidian";
import { loadVaultPlasmids, loadVaultPlasmidsFromCandidates, type VaultPlasmid } from "../vault-utils";
import { getVaultNoteIndex } from "../vault-note-index";
import { gcContent } from "../plasmid/bio";
import { needlemanWunschYielding, pairwiseComparedPositions, type AlignmentResult } from "../plasmid/align";
import { alignmentSourcePositionB, consolidatePairwiseResult } from "../plasmid/circular-pairwise-alignment";
import type { Feature } from "../plasmid/types";
import { comparePlasmidFeatures } from "../plasmid/feature-diff";
import { plasmidDisplayFeatures, plasmidFeatureCount } from "../plasmid/display-features";
import { getMolBioPlugin } from "../plugin-id";
import { CreatePlasmidModal } from "./create-plasmid-modal";
import { createActionButton, setButtonDisabledReason } from "./ui-utils";
import { MolBioModal } from "./molbio-modal";
import { notify } from "../util/notify";
import { findUnusedVaultPath } from "../vault-names";
import { resolveActivePlasmidFile } from "./active-plasmid-file";
import { localDateTime } from "../util/local-date";
import { executeWorkbenchCommand } from "./workbench-actions";

function noteName(vp: VaultPlasmid): string {
  return vp.path?.split("/").pop()?.replace(/\.md$/i, "") || vp.name;
}

function noteFolder(vp: VaultPlasmid): string {
  return vp.path?.includes("/") ? vp.path.slice(0, vp.path.lastIndexOf("/")) : "/";
}

function sameNoteName(a: VaultPlasmid, b: VaultPlasmid): boolean {
  return noteName(a) === noteName(b);
}

/** Linear-time answer even when full alignment exceeds its browser limit. */
export function compareSequenceSummary(a: string, b: string): string {
  if (a === b) return "Identical sequences";
  if (a.length === b.length) {
    let differences = 0;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) differences++;
    return `${differences.toLocaleString()} differing position${differences === 1 ? "" : "s"}`;
  }
  return `Different lengths: ${a.length.toLocaleString()} bp vs ${b.length.toLocaleString()} bp`;
}

function lengthsDifferGreatly(a: string, b: string): boolean {
  const longer = Math.max(a.length, b.length);
  const shorter = Math.min(a.length, b.length);
  return longer >= 1000 && longer >= shorter * 2;
}

function exportNoteLabel(vp: VaultPlasmid, other: VaultPlasmid): string {
  const name = noteName(vp);
  return sameNoteName(vp, other) ? `${name} (${noteFolder(vp)})` : name;
}

// ────────────────────────────────────────────────────────────────────────────
// Snapshot + markdown export
// ────────────────────────────────────────────────────────────────────────────

/**
 * Serializable snapshot of a completed comparison, suitable for the
 * markdown exporter. Captured once `runComparison` finishes so that
 * "Copy to clipboard" / "Save as note" can run synchronously without
 * re-running the (potentially expensive) alignment.
 */
export interface ComparisonSnapshot {
  a: VaultPlasmid;
  b: VaultPlasmid;
  /** Fractional GC content for plasmid A (0-1), or undefined when no sequence. */
  gcA?: number;
  /** Fractional GC content for plasmid B (0-1), or undefined when no sequence. */
  gcB?: number;
  shared: Feature[];
  onlyA: Feature[];
  onlyB: Feature[];
  /** Needleman-Wunsch result when an alignment ran. */
  alignment?: AlignmentResult | null;
  /** Human-readable explanation when alignment was skipped (too long, no sequence, failed). */
  alignmentNote?: string | null;
}

const FEATURE_RENDER_BATCH_SIZE = 24;

interface ComparisonAlignmentPlugin {
  alignmentClient?: {
    nwInWorker?: (left: string, right: string, options?: undefined, signal?: AbortSignal) => Promise<AlignmentResult>;
  };
}

function yieldToPaint(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => window.setTimeout(resolve, 0));
    } else {
      window.setTimeout(resolve, 0);
    }
  });
}

/**
 * Render a comparison snapshot to markdown suitable for saving as a vault
 * note or copying to the clipboard. Exported (and tested) standalone so the
 * pure formatting logic can run in Node without spinning up an Obsidian app.
 */
export function buildComparisonMarkdown(snap: ComparisonSnapshot): string {
  const { a, b, gcA, gcB, shared, onlyA, onlyB, alignment, alignmentNote } = snap;
  const labelA = exportNoteLabel(a, b);
  const labelB = exportNoteLabel(b, a);
  const lines: string[] = [];

  // S-10 (Wave-S): emit YAML frontmatter so saved comparison notes are
  // graph-visible derivatives of their two parents. Mirrors the canonical
  // `molbio-parent-notes:` shape used by genbank.ts / trace-note.ts /
  // derived-notes.ts — quoted path strings, one per list item. The parent
  // list already names both sources, so no `molbio-derived-from` is written:
  // readers resolve that key to a note, and "comparison" is not one.
  const createdAt = new Date();
  const createdIso = createdAt.toISOString();
  lines.push("---");
  lines.push("molbio-parent-notes:");
  lines.push(`  - ${JSON.stringify(a.path)}`);
  lines.push(`  - ${JSON.stringify(b.path)}`);
  lines.push(`molbio-comparison-of: ${JSON.stringify(`${labelA} vs ${labelB}`)}`);
  lines.push(`molbio-created: ${createdIso}`);
  lines.push("---");
  lines.push("");

  lines.push(`# Comparison: ${labelA} vs ${labelB}`);
  lines.push("");
  lines.push(`*Generated ${localDateTime(createdAt)}*`);
  lines.push("");
  if (a.plasmid.sequence && b.plasmid.sequence) {
    lines.push(`**${compareSequenceSummary(a.plasmid.sequence, b.plasmid.sequence)}**`);
    lines.push("");
  }

  // ── Stats ────────────────────────────────────────────────────────────────
  lines.push("## Stats");
  lines.push("");
  lines.push(`| Property | ${escapeCell(labelA)} | ${escapeCell(labelB)} |`);
  lines.push("| --- | --- | --- |");
  lines.push(
    `| Length (bp) | ${a.plasmid.length.toLocaleString()} | ${b.plasmid.length.toLocaleString()} |`,
  );
  lines.push(`| Topology | ${a.plasmid.topology} | ${b.plasmid.topology} |`);
  lines.push(`| Feature count | ${plasmidFeatureCount(a.plasmid).toLocaleString()} | ${plasmidFeatureCount(b.plasmid).toLocaleString()} |`);
  const gcAStr = gcA != null ? `${(gcA * 100).toFixed(1)}%` : "—";
  const gcBStr = gcB != null ? `${(gcB * 100).toFixed(1)}%` : "—";
  lines.push(`| GC% | ${gcAStr} | ${gcBStr} |`);
  lines.push("");

  // ── Feature diff ─────────────────────────────────────────────────────────
  lines.push("## Feature diff");
  lines.push("");

  lines.push(`**Shared (${shared.length.toLocaleString()})**`);
  lines.push("");
  if (shared.length === 0) {
    lines.push("_(none)_");
  } else {
    lines.push("| Feature | Type | Coordinates | Strand |");
    lines.push("| --- | --- | --- | --- |");
    lines.push(...featureTable(shared));
  }
  lines.push("");

  lines.push(`**Only in ${labelA} (${onlyA.length.toLocaleString()})**`);
  lines.push("");
  if (onlyA.length === 0) {
    lines.push("_(none)_");
  } else {
    lines.push("| Feature | Type | Coordinates | Strand |");
    lines.push("| --- | --- | --- | --- |");
    lines.push(...featureTable(onlyA));
  }
  lines.push("");

  lines.push(`**Only in ${labelB} (${onlyB.length.toLocaleString()})**`);
  lines.push("");
  if (onlyB.length === 0) {
    lines.push("_(none)_");
  } else {
    lines.push("| Feature | Type | Coordinates | Strand |");
    lines.push("| --- | --- | --- | --- |");
    lines.push(...featureTable(onlyB));
  }
  lines.push("");

  // ── Sequence alignment ───────────────────────────────────────────────────
  lines.push("## Sequence alignment");
  lines.push("");
  if (alignment) {
    const { matches, mismatches, gaps } = countMismatchesAndGaps(alignment);
    const identity = pairwiseComparedPositions(alignment) > 0 ? `${formatAlignmentIdentity(alignment.identity)}%` : "—";
    lines.push(`- **Identity:** ${identity}${formatAmbiguousPositions(alignment.ambiguousPositions)}`);
    lines.push(`- **Differences:** ${describeAlignmentDifferences(alignment, { a: labelA, b: labelB })}`);
    lines.push(`- **Alignment length:** ${alignment.alignmentLength.toLocaleString()}`);
    lines.push(`- **Matches:** ${matches.toLocaleString()}`);
    lines.push(`- **Mismatches:** ${mismatches.toLocaleString()}`);
    lines.push(`- **Gaps:** ${gaps.toLocaleString()}`);
    lines.push(`- **Score:** ${alignment.score.toLocaleString()}`);
  } else if (alignmentNote) {
    lines.push(`*${alignmentNote}*`);
  } else {
    lines.push("_(alignment not available)_");
  }
  lines.push("");

  // ── Sources ──────────────────────────────────────────────────────────────
  lines.push("## Sources");
  lines.push("");
  lines.push(`- [[${a.path}|${labelA}]]`);
  lines.push(`- [[${b.path}|${labelB}]]`);
  lines.push("");

  return lines.join("\n");
}

/**
 * Render a list of features as markdown table rows. Each row covers
 * Name / Type / Coordinates / Strand columns. Pipe characters in any cell
 * are escaped so they don't break the table.
 */
export function featureTable(features: Feature[]): string[] {
  return features.map((f) => {
    const coords = `${f.start.toLocaleString()}–${f.end.toLocaleString()}`;
    const strandStr = f.strand === 1 ? "+" : f.strand === -1 ? "−" : ".";
    return `| ${escapeCell(f.name)} | ${escapeCell(f.type)} | ${coords} | ${strandStr} |`;
  });
}

/**
 * Walk the two aligned strings to count matches, mismatches, and gaps.
 * `alignment.gaps` is already authoritative for the gap count, but
 * mismatches are not stored directly on the result. Ambiguity counts as neither
 * a match nor a mismatch; physical gaps remain reported separately.
 * Computing all three here keeps the markdown numbers self-consistent
 * even if the underlying AlignmentResult shape grows new fields.
 */
export function countMismatchesAndGaps(alignment: AlignmentResult): {
  matches: number;
  mismatches: number;
  gaps: number;
} {
  const { alignedA, alignedB } = alignment;
  let matches = 0;
  let mismatches = 0;
  let gaps = 0;
  const len = Math.min(alignedA.length, alignedB.length);
  for (let i = 0; i < len; i++) {
    const ca = alignedA[i];
    const cb = alignedB[i];
    if (ca === "-" || cb === "-") {
      gaps++;
    } else {
      const comparison = msaCompareResidues(ca, cb, alignment.alphabet ?? "dna");
      if (comparison === true) matches++;
      if (comparison === false) mismatches++;
    }
  }
  return { matches, mismatches, gaps };
}

export function formatAlignmentIdentity(identity: number): string {
  const percent = identity * 100;
  return percent < 100 && percent >= 99.95 ? percent.toFixed(2) : percent.toFixed(1);
}

export interface AlignmentDifferenceSummary {
  /** The headline. Its numbers read the same in every locale. */
  text: string;
  /** True when the text names one indel or one replaced region; callers test this, not the text. */
  singleIndel: boolean;
}

/** Whole numbers with comma groups, the same on every machine (a saved note must not change with the locale). */
const groupDigits = (value: number): string => String(value).replace(/\B(?=(\d{3})+$)/g, ",");

/**
 * The pairwise headline. The rows are not ranked parent and child, so it never
 * says "insertion" or "deletion": it says which sequence has the bases, by
 * name, with each side's span in its own coordinates (B's wrap at a circular
 * length). `names` are the row names the dialog shows; "A" and "B" stand in
 * when one is missing, and for both when they are equal (one note on both
 * sides), since a shared name tells the reader nothing.
 */
export function summarizeAlignmentDifferences(
  alignment: AlignmentResult,
  names: { a?: string; b?: string } = {},
): AlignmentDifferenceSummary {
  if (alignment.alignmentLength === 0) return { text: "No aligned columns.", singleIndel: false };
  const sameName = !!names.a?.trim() && names.a.trim() === names.b?.trim();
  const nameA = (!sameName && names.a?.trim()) || "A";
  const nameB = (!sameName && names.b?.trim()) || "B";
  let coordinate = alignment.startA && alignment.startA > 0 ? alignment.startA - 1 : 0;
  let coordinateB = alignment.startB && alignment.startB > 0 ? alignment.startB - 1 : 0;
  let count = 0;
  const examples: string[] = [];
  let substitutions = 0;
  // First and last coordinate of A's bases opposite a gap in B, and of B's opposite a gap in A.
  let onlyA: [number, number] | null = null;
  let onlyB: [number, number] | null = null;
  for (let i = 0; i < alignment.alignedA.length; i++) {
    const a = alignment.alignedA[i];
    const b = alignment.alignedB[i];
    if (a !== "-") coordinate++;
    if (b !== "-") coordinateB++;
    if (a === b) continue;
    count++;
    if (a !== "-" && b !== "-") substitutions++;
    else if (b === "-") onlyA = [onlyA?.[0] ?? coordinate, coordinate];
    else {
      const sourceB = alignmentSourcePositionB(alignment, coordinateB);
      onlyB = [onlyB?.[0] ?? sourceB, sourceB];
    }
    if (examples.length < 3) examples.push(`${a}→${b} at ${(coordinate || 1).toLocaleString()}`);
  }
  if (count > 0 && substitutions === 0) {
    const gapsInA = alignment.alignedA.match(/-+/g) ?? [];
    const gapsInB = alignment.alignedB.match(/-+/g) ?? [];
    const unit = alignment.alphabet === "protein" ? "aa" : "bp";
    const span = (first: number, last: number): string =>
      first === last ? groupDigits(first) : `${groupDigits(first)}..${groupDigits(last)}`;
    const only = gapsInA.length ? onlyB : onlyA;
    if (gapsInA.length + gapsInB.length === 1 && only) {
      // One indel: the sequence that has the bases, and where.
      return { text: `${groupDigits(count)} ${unit} only in ${gapsInA.length ? nameB : nameA}, at ${span(...only)}`, singleIndel: true };
    }
    // A replaced region: one gap run in each row, side by side.
    const gapA = alignment.alignedA.indexOf("-"), gapB = alignment.alignedB.indexOf("-");
    if (gapsInA.length === 1 && gapsInB.length === 1 && onlyA && onlyB
      && (gapA + gapsInA[0].length === gapB || gapB + gapsInB[0].length === gapA)) {
      return {
        text: `${nameA} ${span(...onlyA)} (${groupDigits(gapsInB[0].length)} ${unit}) where ${nameB} has ${span(...onlyB)} (${groupDigits(gapsInA[0].length)} ${unit})`,
        singleIndel: true,
      };
    }
  }
  return {
    text: count === 0
      ? "No differences"
      : `${count.toLocaleString()} difference${count === 1 ? "" : "s"}: ${examples.join(", ")}${count > 3 ? ", …" : ""}`,
    singleIndel: false,
  };
}

export function describeAlignmentDifferences(alignment: AlignmentResult, names?: { a?: string; b?: string }): string {
  return summarizeAlignmentDifferences(alignment, names).text;
}

/** Escape `|` characters so a cell value doesn't break the markdown table. */
export function escapeCell(text: string): string {
  return String(text).replace(/\|/g, "\\|");
}

// findUnusedVaultPath now lives in ../vault-names (Z-5 consolidation).

/**
 * Map a percent identity (0-100) to a qualitative similarity band so the
 * raw number in the alignment summary table is immediately interpretable
 * for users who don't carry sequence-similarity heuristics in their head.
 *
 * Thresholds:
 *   - >= 95 → "nearly identical"
 *   - >= 70 → "moderately similar"
 *   -  < 70 → "distantly related"
 */
function identityBand(pct: number): string {
  if (pct >= 95) return "nearly identical";
  if (pct >= 70) return "moderately similar";
  return "distantly related";
}

function slugForPath(name: string): string {
  // Lowercase, swap non-alphanumerics for hyphens, collapse runs, trim.
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "plasmid";
}

function timestampStamp(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

export class ComparisonModal extends MolBioModal {
  private vaultPlasmids: VaultPlasmid[] = [];
  private selectedA: VaultPlasmid | null = null;
  private selectedB: VaultPlasmid | null = null;
  private resultsEl!: HTMLElement;
  private verdictEl: HTMLElement | null = null;
  /**
   * Optional pre-fill paths, used by the "Compare plasmid with active note"
   * command so the active plasmid is already selected as A when the modal
   * opens. Resolved against `vaultPlasmids` after the index loads.
   */
  private prefillAPath: string | null = null;
  private prefillBPath: string | null = null;
  /** Supersedes yielded alignment work when inputs change or the modal closes. */
  private comparisonRunGeneration = 0;
  private runAbort: AbortController | null = null;
  private stopProgressTimer: (() => void) | null = null;
  private hasRunComparison = false;
  private readonly openingActiveFile: TFile | null;

  constructor(app: App, prefill?: { plasmidAPath?: string; plasmidBPath?: string }) {
    super(app, { title: prefill?.plasmidAPath && !prefill.plasmidBPath ? "Compare with active plasmid" : "Compare two plasmids", size: "lg" });
    if (prefill?.plasmidAPath) this.prefillAPath = prefill.plasmidAPath;
    if (prefill?.plasmidBPath) this.prefillBPath = prefill.plasmidBPath;
    this.openingActiveFile = resolveActivePlasmidFile(app);
    this.scope?.register([], "Escape", (ev) => {
      const openList = Array.from(this.contentEl.querySelectorAll<HTMLElement>(".molbio-compare-suggestions"))
        .find((list) => list.style.display !== "none");
      if (!openList) return;
      ev.preventDefault();
      ev.stopPropagation();
      openList.hide();
      const input = openList.closest(".molbio-compare-autocomplete-wrap")?.querySelector<HTMLInputElement>(".molbio-compare-input");
      input?.setAttribute("aria-expanded", "false");
      input?.focus();
      return false;
    });
  }

  async onOpen(): Promise<void> {
    super.onOpen();
    const session = this.captureModalSession();
    const { contentEl } = this;
    contentEl.empty();
    // The class reserves the result height through loading and selection edits.
    contentEl.addClass("molbio-compare-modal");

    // Loading spinner
    const loadingEl = contentEl.createDiv({ cls: "molbio-library-loading" });
    loadingEl.createSpan({ text: "Scanning vault for plasmids…" });

    // Let the loading state paint before index settling or cold source reads.
    await yieldToPaint();
    if (!this.isModalSessionCurrent(session)) return;

    // Modal open owns only the first visible frame. Candidate reads can take
    // hundreds of milliseconds in a full vault, so finish them after open has
    // returned and replace the loading shell when the candidates are ready.
    void this.loadCandidatesAfterOpen(session, loadingEl);
  }

  private async loadCandidatesAfterOpen(session: number, loadingEl: HTMLElement): Promise<void> {
    try {
      const noteIndex = getVaultNoteIndex(this.app);
      let vaultPlasmids: VaultPlasmid[];
      if (noteIndex) {
        await noteIndex.settle();
        if (!this.isModalSessionCurrent(session)) return;
        const candidates = noteIndex.query({
          includeUiFixtures: Boolean((globalThis as any).__molbioIncludeUiFixtures),
        }).filter((entry) => entry.hasPlasmidBlock).map((entry) => ({
          file: entry.file,
          mtime: entry.mtime,
          size: entry.size,
        }));
        vaultPlasmids = await loadVaultPlasmidsFromCandidates(this.app, candidates);
      } else {
        vaultPlasmids = await loadVaultPlasmids(this.app);
      }
      if (!this.isModalSessionCurrent(session)) return;
      this.vaultPlasmids = vaultPlasmids;
      loadingEl.remove();

      this.buildUI();
    } catch (err) {
      if (!this.isModalSessionCurrent(session)) return;
      loadingEl.setText("Could not load plasmids. Close and reopen Compare to try again.");
      console.warn("MolBio: comparison candidates could not be loaded", err);
    }
  }

  /**
   * Look up the active note in the vault plasmid index. Returns null if no
   * active file or the active file isn't a recognized plasmid note. Used by
   * the "Use active note" buttons in the selector row.
   */
  private resolveActivePlasmid(): VaultPlasmid | null {
    const active = this.openingActiveFile ?? resolveActivePlasmidFile(this.app);
    if (!active) return null;
    return this.vaultPlasmids.find((vp) => vp.path === active.path) ?? null;
  }

  onClose(): void {
    this.cancelActiveRun();
    this.comparisonRunGeneration += 1;
    this.hasRunComparison = false;
    this.contentEl.empty();
    this.selectedA = null;
    this.selectedB = null;
    this.verdictEl = null;
    super.onClose();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // UI construction
  // ──────────────────────────────────────────────────────────────────────────

  private buildUI(): void {
    const { contentEl } = this;
    const prefilledA = this.vaultPlasmids.find((vp) => vp.path === this.prefillAPath);
    const compareWithActive = !!prefilledA && !this.prefillBPath;
    const generalCue = "Pick two plasmids to see sequence and feature differences.";

    const workflowCue = contentEl.createEl("p", {
      cls: "molbio-modal-hint molbio-modal-workflow-cue",
      text: generalCue,
    });

    // ── Selector row ─────────────────────────────────────────────────────────
    const selectorsRow = contentEl.createDiv({ cls: "molbio-compare-selectors" });
    let refreshCompareState = () => {};

    const pickerA = this.buildAutocomplete(
      selectorsRow,
      "Plasmid A…",
      (vp) => {
        this.selectedA = vp;
        this.clearRenderedResultsAfterSelectionChange();
        refreshCompareState();
      },
      () => this.selectedA,
      () => {
        this.selectedA = null;
        this.clearRenderedResultsAfterSelectionChange();
        refreshCompareState();
      },
    );

    selectorsRow.createSpan({ cls: "molbio-compare-vs-label", text: "vs." });

    const pickerB = this.buildAutocomplete(
      selectorsRow,
      "Plasmid B…",
      (vp) => {
        this.selectedB = vp;
        this.clearRenderedResultsAfterSelectionChange();
        refreshCompareState();
      },
      () => this.selectedB,
      () => {
        this.selectedB = null;
        this.clearRenderedResultsAfterSelectionChange();
        refreshCompareState();
      },
    );

    const compareBtn = createActionButton(selectorsRow, {
      text: "Compare",
      cta: true,
      onClick: () => {
        // Dismiss any open suggestion lists
        pickerA.suggestionsEl.hide();
        pickerB.suggestionsEl.hide();
        void this.runComparison();
      },
    });
    const compareReason = selectorsRow.createSpan({ cls: "molbio-disabled-reason molbio-compare-disabled-reason" });
    const verdictEl = contentEl.createDiv({ cls: "molbio-compare-verdict" });
    verdictEl.setAttribute("role", "status");
    verdictEl.setAttribute("aria-live", "polite");
    this.verdictEl = verdictEl;
    refreshCompareState = () => {
      if (this.prefillAPath && !this.prefillBPath) {
        this.titleEl?.setText(this.selectedA ? `Compare ${noteName(this.selectedA)} with…` : this.opts.title);
      }
      const activeCue = compareWithActive && this.selectedA
        ? `Pick the plasmid to compare with ${noteName(this.selectedA)}.`
        : "";
      if (compareWithActive) {
        workflowCue.setText(activeCue || generalCue);
      }
      const ready =
        this.selectedA !== null &&
        this.selectedB !== null &&
        pickerA.input.value.trim() === noteName(this.selectedA) &&
        pickerB.input.value.trim() === noteName(this.selectedB);
      const reason = !this.selectedA || !this.selectedB
        ? activeCue || "Select two plasmids to compare."
        : this.selectedA.path === this.selectedB.path
          ? "Choose two different plasmids."
          : "Choose a suggestion for each plasmid.";
      const cueCoversReason = !!activeCue && !this.selectedB;
      const disabled = !ready || this.selectedA?.path === this.selectedB?.path;
      setButtonDisabledReason(compareBtn, disabled, reason, cueCoversReason ? workflowCue : compareReason);
      compareReason.setText(disabled && !cueCoversReason ? reason : "");
    };
    refreshCompareState();
    for (const picker of [pickerA, pickerB]) {
      picker.input.addEventListener("keydown", (ev) => {
        if (ev.key !== "Enter" || compareBtn.disabled) return;
        if (pickerA.suggestionsEl.style.display !== "none" || pickerB.suggestionsEl.style.display !== "none") return;
        ev.preventDefault();
        void this.runComparison();
      });
    }

    // ── "Use active note" helper row ─────────────────────────────────────────
    // Lets the user jump from an open plasmid into the comparison flow with
    // a single click instead of typing the plasmid's name. WORKFLOW-COHERENCE
    // #6 fix: previously the modal expected the user to remember both names.
    if (!compareWithActive) this.buildActiveNoteShortcuts(contentEl, pickerA.selectVp, pickerB.selectVp);

    const active = this.selectedA ?? prefilledA ?? this.resolveActivePlasmid();
    const activeFile = active && this.app.vault.getAbstractFileByPath(active.path);
    const parents = activeFile instanceof TFile
      ? this.app.metadataCache.getFileCache(activeFile)?.frontmatter?.["molbio-parent-notes"]
      : null;
    const parentLinks = Array.isArray(parents) ? parents : typeof parents === "string" ? [parents] : [];
    const parentTargets = parentLinks.flatMap((link) => {
      if (typeof link !== "string") return [];
      const target = link.replace(/^\[\[|\]\]$/g, "").split("|")[0];
      const resolved = this.app.metadataCache.getFirstLinkpathDest(target, active?.path ?? "");
      const candidate = this.vaultPlasmids.find((vp) => vp.path === resolved?.path || vp.path === target || vp.path === `${target}.md`);
      return candidate && candidate.path !== active?.path ? [candidate] : [];
    });
    if (parentTargets.length > 0) {
      const parentRow = contentEl.createDiv({ cls: "molbio-compare-parent-row" });
      parentRow.createSpan({ text: "Compare with parent:" });
      for (const parent of new Map(parentTargets.map((vp) => [vp.path, vp])).values()) {
        createActionButton(parentRow, { text: noteName(parent), onClick: () => {
          if (!this.selectedA && active) pickerA.selectVp(active);
          pickerB.selectVp(parent);
          void this.runComparison();
        } });
      }
    }

    // Apply prefill, if any, now that the pickers are wired up.
    if (prefilledA) pickerA.selectVp(prefilledA);
    if (this.prefillBPath) {
      const vp = this.vaultPlasmids.find((p) => p.path === this.prefillBPath);
      if (vp) pickerB.selectVp(vp);
    }

    // ── Results area ─────────────────────────────────────────────────────────
    this.resultsEl = contentEl.createDiv({ cls: "molbio-compare-results" });

    if (this.vaultPlasmids.length < 2) {
      compareBtn.setAttribute("disabled", "true");
      const emptyEl = this.resultsEl.createDiv({ cls: "molbio-modal-empty-state" });
      const iconEl = emptyEl.createDiv({ cls: "molbio-library-empty-icon", attr: { "aria-hidden": "true" } });
      setIcon(iconEl, "git-compare");
      emptyEl.createEl("h4", {
        text: "Not enough plasmids.",
        cls: "molbio-modal-empty-state-title",
      });
      emptyEl.createEl("p", {
        text: "Comparison requires at least two plasmids. Create plasmids first by importing GenBank/FASTA files or pasting a sequence directly.",
        cls: "molbio-modal-empty-state-desc",
      });
      const actionsEl = emptyEl.createDiv({ cls: "molbio-modal-empty-state-actions" });
      createActionButton(actionsEl, {
        text: "Create new plasmid…",
        cta: true,
        onClick: () => {
          this.closeNow();
          new CreatePlasmidModal(this.app).open();
        },
      });
    } else if (!compareWithActive) {
      const emptyEl = this.resultsEl.createDiv({ cls: "molbio-modal-empty-state molbio-compare-empty-state" });
      const iconEl = emptyEl.createDiv({ cls: "molbio-library-empty-icon", attr: { "aria-hidden": "true" } });
      setIcon(iconEl, "git-compare");
      emptyEl.createEl("h4", {
        text: "Choose two plasmids.",
        cls: "molbio-modal-empty-state-title",
      });
      emptyEl.createEl("p", {
        text: "Pick Plasmid A and Plasmid B, or use the active-note shortcut, then compare sequence stats, feature differences, and alignment evidence.",
        cls: "molbio-modal-empty-state-desc",
      });
    }
    this.focusInitialControl(compareWithActive ? pickerB.input : pickerA.input);
    if (this.selectedA && this.selectedB) void this.runComparison();
  }

  private buildActiveNoteShortcuts(parent: HTMLElement, selectA: (vp: VaultPlasmid) => void, selectB: (vp: VaultPlasmid) => void): void {
    const activeRow = parent.createDiv({ cls: "molbio-compare-active-row" });
    activeRow.createSpan({
      cls: "molbio-compare-active-label",
      text: "Use active note as:",
    });
    const useActiveA = createActionButton(activeRow, {
      text: "Plasmid A",
      cls: "molbio-compare-use-active",
      onClick: () => this.useActiveNote("A", selectA),
    });
    useActiveA.setAttribute("aria-label", "Plasmid A: use the active note");
    const useActiveB = createActionButton(activeRow, {
      text: "Plasmid B",
      cls: "molbio-compare-use-active",
      onClick: () => this.useActiveNote("B", selectB),
    });
    useActiveB.setAttribute("aria-label", "Plasmid B: use the active note");
    const activeReasonEl = activeRow.createSpan({
      cls: "molbio-disabled-reason molbio-compare-active-reason",
      text: "Open a plasmid note to enable this shortcut.",
    });

    // Disable both "Use active" buttons if there's no recognizable plasmid
    // active so the affordance reflects the actual state on open.
    const active = this.resolveActivePlasmid();
    if (active) {
      const title = `Use "${noteName(active)}" as this plasmid`;
      useActiveA.title = title;
      useActiveB.title = title;
      activeReasonEl.hide();
    } else {
      const reason = "Open a plasmid note to enable this shortcut.";
      setButtonDisabledReason(useActiveA, true, reason, activeReasonEl);
      setButtonDisabledReason(useActiveB, true, reason, activeReasonEl);
    }
  }

  private clearRenderedResultsAfterSelectionChange(): void {
    this.cancelActiveRun();
    // Invalidate an alignment that yielded before starting its synchronous
    // kernel. Clearing the visible result alone is insufficient: without this
    // fence that older run can resume and append export controls for the
    // previous pair after the user has selected a new plasmid.
    this.comparisonRunGeneration += 1;
    if (this.verdictEl) this.verdictEl.textContent = "";
    if (!this.resultsEl?.isConnected || this.resultsEl.childElementCount === 0 || !this.hasRunComparison) return;
    this.resultsEl.empty();
    const emptyEl = this.resultsEl.createDiv({ cls: "molbio-modal-empty-state molbio-compare-empty-state" });
    const iconEl = emptyEl.createDiv({ cls: "molbio-library-empty-icon", attr: { "aria-hidden": "true" } });
    setIcon(iconEl, "git-compare");
    emptyEl.createEl("h4", {
      text: "Selection changed",
      cls: "molbio-modal-empty-state-title",
    });
    emptyEl.createEl("p", {
      text: "Run Compare again to refresh the results and export actions for the selected plasmids.",
      cls: "molbio-modal-empty-state-desc",
    });
  }

  /**
   * Build an autocomplete input + dropdown for picking a plasmid.
   * Returns the input element and suggestions container so the caller can
   * dismiss the dropdown before running the comparison.
   *
   * Listbox keyboard model (H6 fix — full ARIA listbox arrow-key navigation):
   *   - Input ArrowDown: open listbox + move focus to first suggestion.
   *   - Suggestion ArrowDown / ArrowUp: move focus through items (roving tabindex).
   *   - Suggestion Home / End: jump to first / last item.
   *   - Suggestion Enter / Space: pick the focused item.
   *   - Suggestion Escape: close listbox + return focus to input.
   */
  private buildAutocomplete(
    parent: HTMLElement,
    placeholder: string,
    onSelect: (vp: VaultPlasmid) => void,
    getSelected: () => VaultPlasmid | null,
    onFreeTyping: () => void,
  ): { input: HTMLInputElement; suggestionsEl: HTMLElement; selectVp: (vp: VaultPlasmid) => void } {
    const wrap = parent.createDiv({ cls: "molbio-compare-autocomplete-wrap" });
    const input = wrap.createEl("input", {
      type: "text",
      placeholder,
      cls: "molbio-compare-input",
      attr: {
        autocomplete: "off",
        spellcheck: "false",
      },
    });
    const listId = `molbio-compare-suggestions-${placeholder.startsWith("Plasmid A") ? "a" : "b"}`;
    input.setAttribute("aria-label", placeholder.startsWith("Plasmid A") ? "First plasmid to compare" : "Second plasmid to compare");
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-controls", listId);
    input.setAttribute("aria-expanded", "false");
    const suggestionsEl = wrap.createDiv({ cls: "molbio-compare-suggestions" });
    suggestionsEl.id = listId;
    suggestionsEl.setAttribute("role", "listbox");
    suggestionsEl.hide();
    const folderEl = wrap.createDiv({ cls: "molbio-compare-picker-folder" });
    folderEl.hide();

    const showSelectedFolder = (vp: VaultPlasmid) => {
      const duplicate = this.vaultPlasmids.some((other) => other.path !== vp.path && sameNoteName(other, vp));
      folderEl.textContent = duplicate ? noteFolder(vp) : "";
      folderEl.style.display = duplicate ? "" : "none";
    };

    const closeListbox = () => {
      suggestionsEl.hide();
      input.setAttribute("aria-expanded", "false");
    };

    const showSuggestions = () => {
      const query = input.value.toLowerCase();
      const matches = query
        ? this.vaultPlasmids.filter((vp) => `${noteName(vp)} ${vp.path}`.toLowerCase().includes(query))
        : this.vaultPlasmids.slice(0, 8);
      this.renderSuggestions(
        suggestionsEl,
        matches.slice(0, 8),
        (vp) => {
          input.value = noteName(vp);
          closeListbox();
          showSelectedFolder(vp);
          onSelect(vp);
          input.focus();
        },
        input,
        closeListbox,
      );
      input.setAttribute("aria-expanded", String(matches.length > 0));
    };

    input.addEventListener("input", () => {
      const selected = getSelected();
      if (selected && input.value.trim() !== noteName(selected)) {
        folderEl.hide();
        onFreeTyping();
      }
      if (input.value.trim()) showSuggestions();
      else closeListbox();
    });
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "ArrowDown") {
        if (suggestionsEl.style.display === "none") showSuggestions();
        const first = suggestionsEl.querySelector<HTMLElement>(".molbio-compare-suggestion-item");
        if (first) {
          ev.preventDefault();
          first.focus();
        }
      } else if (ev.key === "Escape") {
        if (suggestionsEl.style.display !== "none") {
          ev.preventDefault();
          ev.stopPropagation();
          closeListbox();
        }
      } else if (ev.key === "Enter") {
        if (getSelected() && input.value.trim() === noteName(getSelected()!)) return;
        const query = input.value.trim().toLocaleLowerCase();
        const match = this.vaultPlasmids.find((vp) => noteName(vp).toLocaleLowerCase() === query || vp.path.toLocaleLowerCase() === query)
          ?? this.vaultPlasmids.find((vp) => `${noteName(vp)} ${vp.path}`.toLocaleLowerCase().includes(query));
        if (match) { ev.preventDefault(); ev.stopImmediatePropagation(); selectVp(match); }
      }
    });

    // Hide suggestions when focus leaves the wrapper
    input.addEventListener("blur", () => {
      // Small delay so click/focus on suggestion fires first. If focus has
      // moved into the listbox, leave it open.
      setTimeout(() => {
        if (suggestionsEl.contains(document.activeElement)) return;
        closeListbox();
      }, 150);
    });

    // Programmatic selection helper used by the "Use active note" buttons
    // and the constructor's prefill path. Mirrors what happens when the
    // user clicks an autocomplete suggestion.
    const selectVp = (vp: VaultPlasmid): void => {
      input.value = noteName(vp);
      closeListbox();
      showSelectedFolder(vp);
      onSelect(vp);
    };

    return { input, suggestionsEl, selectVp };
  }

  /**
   * Wire the "Use active note as Plasmid A/B" buttons. Picks up the active
   * file in the workspace; if it's a known vault plasmid, populates the
   * matching picker. Otherwise shows a Notice so the user understands why
   * nothing happened — a silent no-op would be a worse dead-end than the
   * one this feature is fixing.
   */
  private useActiveNote(
    slot: "A" | "B",
    setPicker: (vp: VaultPlasmid) => void,
  ): void {
    const active = this.openingActiveFile ?? resolveActivePlasmidFile(this.app);
    if (!active) {
      notify.warn("No active note. Open a plasmid note first.");
      return;
    }
    const vp = this.vaultPlasmids.find((p) => p.path === active.path);
    if (!vp) {
      notify.warn(`Active note isn't a plasmid: ${active.basename}`);
      return;
    }
    setPicker(vp);
    notify.ok(`Plasmid ${slot}: ${noteName(vp)}`);
  }

  private renderSuggestions(
    container: HTMLElement,
    plasmids: VaultPlasmid[],
    onPick: (vp: VaultPlasmid) => void,
    input: HTMLInputElement,
    closeListbox: () => void,
  ): void {
    container.empty();
    if (plasmids.length === 0) {
      container.hide();
      return;
    }
    container.show();
    const items: HTMLElement[] = [];
    for (const vp of plasmids) {
      const item = container.createDiv({ cls: "molbio-compare-suggestion-item" });
      item.setAttribute("role", "option");
      item.setAttribute("tabindex", "-1");
      item.createSpan({ text: noteName(vp) });
      item.createSpan({ cls: "molbio-compare-suggestion-path", text: vp.path });
      items.push(item);
      const pick = (e?: Event) => {
        e?.preventDefault(); // Prevent blur on the input
        onPick(vp);
      };
      item.addEventListener("pointerdown", pick);
      item.addEventListener("keydown", (e) => {
        // Full roving-tabindex listbox navigation (H6 fix).
        const idx = items.indexOf(item);
        switch (e.key) {
          case "Enter":
          case " ":
            e.preventDefault();
            pick(e);
            break;
          case "ArrowDown": {
            e.preventDefault();
            const next = items[Math.min(idx + 1, items.length - 1)];
            next?.focus();
            break;
          }
          case "ArrowUp": {
            e.preventDefault();
            if (idx === 0) {
              input.focus();
            } else {
              items[idx - 1]?.focus();
            }
            break;
          }
          case "Home": {
            e.preventDefault();
            items[0]?.focus();
            break;
          }
          case "End": {
            e.preventDefault();
            items[items.length - 1]?.focus();
            break;
          }
          case "Escape": {
            e.preventDefault();
            e.stopPropagation();
            closeListbox();
            input.focus();
            break;
          }
        }
      });
    }
  }
  // ──────────────────────────────────────────────────────────────────────────
  // Comparison logic
  // ──────────────────────────────────────────────────────────────────────────

  private async runComparison(): Promise<void> {
    this.cancelActiveRun();
    const session = this.captureModalSession();
    const runGeneration = ++this.comparisonRunGeneration;
    const a = this.selectedA;
    const b = this.selectedB;

    if (!a || !b) {
      notify.warn("Please select both Plasmid A and Plasmid B.");
      return;
    }
    if (a.path === b.path) {
      notify.warn("Please select two different plasmids.");
      return;
    }
    const runAbort = new AbortController();
    this.runAbort = runAbort;

    this.hasRunComparison = true;
    if (this.verdictEl) {
      const seqA = a.plasmid.sequence;
      const seqB = b.plasmid.sequence;
      this.verdictEl.textContent = seqA && seqB ? compareSequenceSummary(seqA, seqB) : "Sequence unavailable";
    }

    this.resultsEl.empty();
    const progressEl = this.resultsEl.createDiv({
      cls: "molbio-compare-progress molbio-modal-hint",
      attr: { role: "status", "aria-live": "polite", "aria-atomic": "true" },
    });
    progressEl.setText("Preparing comparison…");
    await yieldToPaint();
    if (runGeneration !== this.comparisonRunGeneration || !this.isModalSessionCurrent(session)) return;

    const gcA = a.plasmid.sequence ? gcContent(a.plasmid.sequence) / 100 : null;
    const gcB = b.plasmid.sequence ? gcContent(b.plasmid.sequence) / 100 : null;

    // ── Stats table ───────────────────────────────────────────────────────────
    progressEl.setText("Comparing plasmid statistics…");
    this.renderStats(a, b, gcA, gcB);
    await yieldToPaint();
    if (runGeneration !== this.comparisonRunGeneration || !this.isModalSessionCurrent(session)) return;

    // ── Feature diff ──────────────────────────────────────────────────────────
    progressEl.setText("Comparing features…");
    const { shared, onlyA, onlyB } = await this.renderFeatureDiff(
      a,
      b,
      progressEl,
      () => runGeneration === this.comparisonRunGeneration && this.isModalSessionCurrent(session),
    );
    if (runGeneration !== this.comparisonRunGeneration || !this.isModalSessionCurrent(session)) return;

    // ── Sequence alignment summary ────────────────────────────────────────────
    const { alignment, alignmentNote } = await this.renderAlignmentSummary(
      a,
      b,
      runGeneration,
      session,
      progressEl,
      runAbort.signal,
    );
    if (
      runGeneration !== this.comparisonRunGeneration
      || !this.isModalSessionCurrent(session)
    ) return;

    // ── Export row ────────────────────────────────────────────────────────────
    const snap: ComparisonSnapshot = {
      a,
      b,
      gcA: gcA ?? undefined,
      gcB: gcB ?? undefined,
      shared,
      onlyA,
      onlyB,
      alignment,
      alignmentNote,
    };
    this.renderExportRow(snap);
    if (alignment && alignmentNote) progressEl.setText("Comparison complete; alignment recovered after background failure.");
    else if (alignment) progressEl.setText("");
    if (this.runAbort === runAbort) this.runAbort = null;
  }

  private cancelActiveRun(): void {
    this.runAbort?.abort();
    this.runAbort = null;
    this.stopProgressTimer?.();
    this.stopProgressTimer = null;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Stats section
  // ──────────────────────────────────────────────────────────────────────────

  private renderStats(
    a: VaultPlasmid,
    b: VaultPlasmid,
    gcA: number | null,
    gcB: number | null,
  ): void {
    const section = this.resultsEl.createDiv();
    section.createEl("h3", { text: "Stats comparison" });

    const table = section.createEl("table", { cls: "molbio-compare-stats" });
    const thead = table.createEl("thead");
    const headerRow = thead.createEl("tr");
    headerRow.createEl("th", { text: "Property" });

    // Clickable name headers. H7: use real <button> elements styled
    // as links — the previous <a> had no href, which screen readers announce
    // as a destination-less "link" and which falls outside the tab order.
    const thA = headerRow.createEl("th");
    const nameA = thA.createEl("button", {
      text: noteName(a),
      cls: "molbio-compare-name-link",
      attr: { type: "button", title: `Open ${exportNoteLabel(a, b)}`, "aria-label": `Open ${exportNoteLabel(a, b)}` },
    });
    if (sameNoteName(a, b)) thA.createDiv({ cls: "molbio-compare-header-folder", text: noteFolder(a) });
    nameA.addEventListener("click", () => void this.openPlasmid(a));

    const thB = headerRow.createEl("th");
    const nameB = thB.createEl("button", {
      text: noteName(b),
      cls: "molbio-compare-name-link",
      attr: { type: "button", title: `Open ${exportNoteLabel(b, a)}`, "aria-label": `Open ${exportNoteLabel(b, a)}` },
    });
    if (sameNoteName(a, b)) thB.createDiv({ cls: "molbio-compare-header-folder", text: noteFolder(b) });
    nameB.addEventListener("click", () => void this.openPlasmid(b));

    const tbody = table.createEl("tbody");

    const rows: Array<{ label: string; valA: string; valB: string }> = [
      {
        label: "Length (bp)",
        valA: a.plasmid.length.toLocaleString(),
        valB: b.plasmid.length.toLocaleString(),
      },
      {
        label: "Topology",
        valA: a.plasmid.topology,
        valB: b.plasmid.topology,
      },
      {
        label: "Feature count",
        valA: plasmidFeatureCount(a.plasmid).toLocaleString(),
        valB: plasmidFeatureCount(b.plasmid).toLocaleString(),
      },
      {
        label: "GC%",
        valA: gcA != null ? `${(gcA * 100).toFixed(1)}%` : "—",
        valB: gcB != null ? `${(gcB * 100).toFixed(1)}%` : "—",
      },
    ];

    for (const row of rows) {
      const tr = tbody.createEl("tr");
      tr.createEl("td", { text: row.label, cls: "molbio-compare-stats-label" });
      const tdA = tr.createEl("td", { text: row.valA, cls: "molbio-compare-stats-val" });
      const tdB = tr.createEl("td", { text: row.valB, cls: "molbio-compare-stats-val" });

      // Highlight differences
      if (row.valA !== row.valB) {
        tdA.addClass("molbio-compare-diff-val");
        tdB.addClass("molbio-compare-diff-val");
      }
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Feature diff section
  // ──────────────────────────────────────────────────────────────────────────

  private async renderFeatureDiff(
    a: VaultPlasmid,
    b: VaultPlasmid,
    progressEl: HTMLElement,
    isCurrent: () => boolean,
  ): Promise<{ shared: Feature[]; onlyA: Feature[]; onlyB: Feature[] }> {
    const section = this.resultsEl.createDiv();
    section.createEl("h3", { text: "Feature diff" });

    // A whole-record GenBank `source` is record metadata, not a feature to diff.
    const { shared, onlyA, onlyB } = comparePlasmidFeatures(plasmidDisplayFeatures(a.plasmid), plasmidDisplayFeatures(b.plasmid));

    const diffTable = section.createEl("table", { cls: "molbio-compare-diff" });
    const dthead = diffTable.createEl("thead");
    const dhr = dthead.createEl("tr");
    for (const h of ["Feature", "Type", "Coordinates", "Strand"]) {
      dhr.createEl("th", { text: h });
    }
    const dtbody = diffTable.createEl("tbody");

    // Helper to add a section divider row
    const addSectionRow = (label: string, rowCls: string): HTMLElement => {
      const tr = dtbody.createEl("tr", { cls: `molbio-compare-section-row ${rowCls}` });
      const td = tr.createEl("td", { text: label });
      td.setAttribute("colspan", "4");
      return td;
    };

    // Helper to add feature rows
    const addFeatureRows = async (features: typeof a.plasmid.features, cls: string): Promise<void> => {
      if (features.length === 0) {
        const tr = dtbody.createEl("tr", { cls });
        const td = tr.createEl("td", { text: "(none)", cls: "molbio-compare-none" });
        td.setAttribute("colspan", "4");
        return;
      }
      for (let offset = 0; offset < features.length; offset += FEATURE_RENDER_BATCH_SIZE) {
        const fragment = document.createDocumentFragment();
        for (const f of features.slice(offset, offset + FEATURE_RENDER_BATCH_SIZE)) {
          const tr = document.createElement("tr");
          tr.className = cls;
          tr.createEl("td", { text: f.name });
          tr.createEl("td", { text: f.type });
          const coords = `${f.start.toLocaleString()}–${f.end.toLocaleString()}`;
          tr.createEl("td", { text: coords, cls: "molbio-compare-mono" });
          tr.createEl("td", { text: f.strand === 1 ? "+" : f.strand === -1 ? "−" : "." });
          fragment.appendChild(tr);
        }
        dtbody.appendChild(fragment);
        const completed = Math.min(offset + FEATURE_RENDER_BATCH_SIZE, features.length);
        progressEl.setText(`Compared ${completed.toLocaleString()} of ${features.length.toLocaleString()} features…`);
        if (offset + FEATURE_RENDER_BATCH_SIZE < features.length) {
          await yieldToPaint();
          if (!isCurrent()) return;
        }
      }
    };

    const onlyAHeader = addSectionRow(`Only in ${noteName(a)} (${onlyA.length.toLocaleString()})`, "molbio-compare-only-a");
    if (sameNoteName(a, b)) onlyAHeader.createDiv({ cls: "molbio-compare-header-folder", text: noteFolder(a) });
    await addFeatureRows(onlyA, "molbio-compare-only-a");
    if (!isCurrent()) return { shared, onlyA, onlyB };

    const onlyBHeader = addSectionRow(`Only in ${noteName(b)} (${onlyB.length.toLocaleString()})`, "molbio-compare-only-b");
    if (sameNoteName(a, b)) onlyBHeader.createDiv({ cls: "molbio-compare-header-folder", text: noteFolder(b) });
    await addFeatureRows(onlyB, "molbio-compare-only-b");
    if (!isCurrent()) return { shared, onlyA, onlyB };

    addSectionRow(`Shared (${shared.length.toLocaleString()})`, "molbio-compare-shared");
    await addFeatureRows(shared, "molbio-compare-shared");

    return { shared, onlyA, onlyB };
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Sequence alignment summary
  // ──────────────────────────────────────────────────────────────────────────

  private async renderAlignmentSummary(
    a: VaultPlasmid,
    b: VaultPlasmid,
    runGeneration: number,
    session: number,
    progressEl: HTMLElement,
    signal: AbortSignal,
  ): Promise<{ alignment: AlignmentResult | null; alignmentNote: string | null }> {
    const seqA = a.plasmid.sequence;
    const seqB = b.plasmid.sequence;

    if (!seqA || !seqB) {
      const note = "Sequence alignment not available — one or both plasmids lack a sequence field.";
      progressEl.setText("Sequence comparison complete; no alignment is available.");
      const section = this.resultsEl.createDiv();
      section.createEl("h3", { text: "Sequence alignment" });
      section.createEl("p", { text: note, cls: "molbio-modal-hint" });
      return { alignment: null, alignmentNote: note };
    }

    const section = this.resultsEl.createDiv();
    section.createEl("h3", { text: "Sequence alignment summary" });

    if (seqA === seqB) {
      progressEl.setText("");
      return { alignment: null, alignmentNote: "Identical sequences." };
    }

    if (lengthsDifferGreatly(seqA, seqB)) {
      const note = "No meaningful global alignment for sequences with very different lengths.";
      section.createEl("p", { text: note, cls: "molbio-modal-hint" });
      progressEl.setText("");
      return { alignment: null, alignmentNote: note };
    }

    // Guard: NW is O(n*m), skip for very long sequences
    if (seqA.length + seqB.length > 10000) {
      const note = `Full alignment skipped (${seqA.length.toLocaleString()} bp + ${seqB.length.toLocaleString()} bp exceeds 10,000 bp).`;
      section.createEl("p", {
        text: note,
        cls: "molbio-compare-align-warning",
      });
      const alignButton = createActionButton(section, {
        text: "Analyze: Pairwise alignment…",
        onClick: () => executeWorkbenchCommand(this.app, "align-sequences", "Could not open pairwise alignment."),
      });
      alignButton.setAttribute("aria-label", "Analyze: Pairwise alignment…");
      progressEl.setText("Sequence comparison complete; alignment was skipped for length.");
      return { alignment: null, alignmentNote: `${compareSequenceSummary(seqA, seqB)}. ${note}` };
    }

    // Run Needleman-Wunsch in the shared Worker for multi-kb sequences. The
    // progress text remains visible while the main thread handles other input.
    //
    // H8: set aria-live / role on the container BEFORE writing the
    // text. Screen readers attach the live-region after the first mutation;
    // when the attribute is set after the text, the first announcement is
    // silently dropped. We also keep AT users engaged with a periodic
    // "Still running…" update every 1s so multi-second NW runs don't leave
    // them guessing whether the modal hung.
    const loadingEl = section.createEl("p", { cls: "molbio-modal-hint molbio-spinner" });
    loadingEl.setAttribute("aria-live", "polite");
    loadingEl.setAttribute("aria-atomic", "true");
    loadingEl.setAttribute("role", "status");
    loadingEl.setText("Running alignment in the background…");
    progressEl.setText("Running sequence alignment in the background…");

    const stillRunningStart = Date.now();
    const stillRunningTimer = window.setInterval(() => {
      if (!loadingEl.isConnected) return;
      const secs = Math.round((Date.now() - stillRunningStart) / 1000);
      loadingEl.setText(`Still running… (${secs}s)`);
      progressEl.setText(`Sequence alignment is still running… (${secs}s)`);
    }, 1000);
    const stopStillRunning = () => {
      window.clearInterval(stillRunningTimer);
      if (this.stopProgressTimer === stopStillRunning) this.stopProgressTimer = null;
    };
    this.stopProgressTimer = stopStillRunning;

    // Yield to the event loop so the progress text is presented before dispatch.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (
      runGeneration !== this.comparisonRunGeneration
      || !this.isModalSessionCurrent(session)
    ) {
      stopStillRunning();
      loadingEl.remove();
      return { alignment: null, alignmentNote: null };
    }

    const pluginRegistry = (this.app as unknown as {
      plugins?: { plugins?: Record<string, ComparisonAlignmentPlugin> };
    }).plugins?.plugins;
    const plugin = getMolBioPlugin(pluginRegistry);
    let result: AlignmentResult;
    let alignmentNote: string | null = null;
    try {
      if (!plugin?.alignmentClient?.nwInWorker) throw new Error("Background alignment is unavailable");
      result = consolidatePairwiseResult(await plugin.alignmentClient.nwInWorker(seqA, seqB, undefined, signal), "global");
    } catch (err) {
      if (signal.aborted) {
        stopStillRunning();
        return { alignment: null, alignmentNote: null };
      }
      loadingEl.setText("Background alignment failed; calculating in short steps…");
      try {
        result = consolidatePairwiseResult(await needlemanWunschYielding(seqA, seqB, undefined, signal), "global");
        const reason = (err instanceof Error ? err.message : String(err)).replace(/[.!?]+$/, "");
        alignmentNote = `Background alignment failed: ${reason}. Alignment was recovered locally.`;
      } catch (fallbackError) {
        stopStillRunning();
        if (signal.aborted) return { alignment: null, alignmentNote: null };
        loadingEl.remove();
        const note = `Alignment failed: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`;
        section.createEl("p", { text: note, cls: "molbio-compare-align-warning" });
        progressEl.setText("Comparison complete; sequence alignment failed.");
        return { alignment: null, alignmentNote: note };
      }
    }

    stopStillRunning();
    if (signal.aborted || runGeneration !== this.comparisonRunGeneration || !this.isModalSessionCurrent(session)) {
      return { alignment: null, alignmentNote: null };
    }
    loadingEl.remove();
    progressEl.setText("Sequence alignment complete.");

    const infoTable = section.createEl("table", { cls: "molbio-compare-stats" });
    const itbody = infoTable.createEl("tbody");

    const identity = pairwiseComparedPositions(result) > 0
      ? `${formatAlignmentIdentity(result.identity)}% (${identityBand(result.identity * 100)})`
      : "—";
    const alignRows: Array<{ label: string; val: string; tooltip?: string }> = [
      {
        label: "Identity",
        val: identity + formatAmbiguousPositions(result.ambiguousPositions),
      },
      { label: "Differences", val: describeAlignmentDifferences(result, { a: exportNoteLabel(a, b), b: exportNoteLabel(b, a) }) },
      { label: "Alignment length", val: result.alignmentLength.toLocaleString() },
      { label: "Gaps", val: result.gaps.toLocaleString() },
      {
        label: "Score",
        val: result.score.toLocaleString(),
        tooltip:
          "Needleman-Wunsch alignment score. Higher = more similar. Compare against random-pair baseline (≈ length × 0.3).",
      },
    ];

    for (const row of alignRows) {
      const tr = itbody.createEl("tr");
      const labelTd = tr.createEl("td", { text: row.label, cls: "molbio-compare-stats-label" });
      if (row.tooltip) labelTd.setAttribute("title", row.tooltip);
      tr.createEl("td", { text: row.val, cls: "molbio-compare-stats-val" });
    }

    return { alignment: result, alignmentNote };
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Export row — Copy markdown / Save as note
  // ──────────────────────────────────────────────────────────────────────────

  private renderExportRow(snap: ComparisonSnapshot): void {
    const row = this.resultsEl.createDiv({ cls: "molbio-compare-export-row" });
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", "Comparison export actions");

    const copyBtn = row.createEl("button", {
      cls: "molbio-action-btn",
      attr: {
        type: "button",
        "aria-label": "Copy comparison as markdown to clipboard",
      },
    });
    const copyIcon = copyBtn.createSpan({ cls: "molbio-compare-export-icon" });
    copyIcon.setAttribute("aria-hidden", "true");
    setIcon(copyIcon, "clipboard-copy");
    copyBtn.createSpan({ text: "Copy to clipboard" });
    copyBtn.addEventListener("click", () => {
      void this.copyToClipboard(snap);
    });

    const saveBtn = row.createEl("button", {
      cls: "molbio-action-btn mod-cta",
      attr: {
        type: "button",
        "aria-label": "Save comparison as a vault note",
      },
    });
    const saveIcon = saveBtn.createSpan({ cls: "molbio-compare-export-icon" });
    saveIcon.setAttribute("aria-hidden", "true");
    setIcon(saveIcon, "file-plus");
    saveBtn.createSpan({ text: "Save as note" });
    saveBtn.addEventListener("click", () => {
      void this.saveAsNote(snap);
    });
  }

  private async copyToClipboard(snap: ComparisonSnapshot): Promise<void> {
    const md = buildComparisonMarkdown(snap);
    try {
      await copyStandaloneExport(this.app, md, [snap.a.path, snap.b.path]);
      notify.ok("Comparison markdown copied to clipboard.");
    } catch (err) {
      notify.error("Copy", err);
    }
  }

  private async saveAsNote(snap: ComparisonSnapshot): Promise<void> {
    const md = buildComparisonMarkdown(snap);
    try {
      const sources = [snap.a.path, snap.b.path];
      const captured = await captureStandaloneExportPrivacy(this.app, sources);
      const privacy = await prepareStandaloneExport(this.app, sources, captured.isPrivate,
        !captured.isPrivate && captured.matches(md)
          ? new StandaloneExportPrivacy(captured.references, true, captured.assertCurrent, captured.recordWritten) : captured);
      const content = privacy.isPrivate ? mutateSourceFrontmatter(md, frontmatter => { frontmatter.private = true; }) : privacy.text(md, ">");
      const folder = "Comparisons";
      // Ensure the Comparisons/ folder exists before writing into it.
      try {
        const existing = this.app.vault.getAbstractFileByPath(folder);
        if (!existing) {
          await this.app.vault.createFolder(folder);
        }
      } catch (err) {
        // Folder may have been created concurrently — only surface other errors.
        const message = err instanceof Error ? err.message : String(err);
        if (!/already exists/i.test(message)) {
          notify.error("Create Comparisons folder", err);
          return;
        }
      }

      const slugA = slugForPath(noteName(snap.a));
      const slugB = slugForPath(noteName(snap.b));
      const basePath = normalizePath(
        `${folder}/comparison-${slugA}-vs-${slugB}-${timestampStamp()}.md`,
      );

      const finalPath = findUnusedVaultPath(this.app, basePath);
      const owner = { path: finalPath, content };
      const file = await writeWithPrivateOwnership(this.app, { privacy, file: owner }, owner);
      if (file instanceof TFile) {
        // S-18 (Wave-S): log a `comparison` activity entry so the saved
        // note shows up in the activity-log + provenance timelines, with
        // both parent plasmids recorded as `parentNoteIds`. Mirrors the
        // pattern used by ligation-modal.ts / gibson-assembly-modal.ts.
        try {
          const { logActivity } = await import("./activity-log");
          await logActivity(
            this.app,
            file,
            "comparison",
            `${exportNoteLabel(snap.a, snap.b)} vs ${exportNoteLabel(snap.b, snap.a)}`,
            "user",
            {
              parentNoteIds: [snap.a.path, snap.b.path],
              outputNotePath: file.path,
              resultStatus: "succeeded",
            },
          );
        } catch (logErr) {
          // Activity logging must never block a primary action.
          console.warn("[molbio] comparison logActivity failed:", logErr);
        }

        const leaf = this.app.workspace.getLeaf(false);
        await leaf.openFile(file);
        // Wave-J #10: close the comparison modal after opening the saved
        // note so it doesn't sit on top of the user's newly-opened
        // markdown view. Mirrors the existing `openPlasmid` exit flow
        // below.
        this.close();
      }
      notify.ok(`Saved comparison to ${finalPath}`);
      this.announce(`Saved comparison to ${finalPath}`);
    } catch (err) {
      if (!(err instanceof StandaloneExportCancelled)) notify.error("Save", err);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Navigation helper
  // ──────────────────────────────────────────────────────────────────────────

  private async openPlasmid(vp: VaultPlasmid): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(vp.path);
    if (!(file instanceof TFile)) {
      notify.warn(`File not found: ${vp.path}`);
      return;
    }
    const leaf = this.app.workspace.getLeaf(false);
    await leaf.openFile(file);
    this.close();
  }
}
