import { captureStandaloneExportPrivacy, prepareStandaloneExport, StandaloneExportPrivacy, StandaloneExportCancelled, writeWithPrivateOwnership } from "../standalone-export-privacy";
import { App, TFile } from "obsidian";
import { attachNewickDrop, NEWICK_FILE_EXTENSIONS } from "./newick-file-input";
import { notify } from "../util/notify";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDateTimeStamp } from "../util/local-date.ts";
import { comparePhyloTrees, type PhyloCompareResult } from "../plasmid/phylo-compare";
import { formatNewick, parseNewick, renderCladogram, type TreeNode } from "../plasmid/phylo-render";
import { MOLBIO_REPORT_SOURCES, buildOperationReportNote } from "../plasmid/operation-report";
import { formatNewickArtifact, inferNewickMime, type MsaTreeArtifactEntry } from "../plasmid/msa-tree";
import { configuredReportFolder, ensureGeneratedOutputFolder, findUnusedVaultPath, generatedOutputName } from "../vault-names";
import { renderModalFooter } from "./modal-footer-actions";
import { revealWorkbenchFile } from "./molecular-workbench-navigation";
import { MolBioModal } from "./molbio-modal";

export type TreeCompareMode = "rooted" | "unrooted" | "midpoint";

const VAULT_NEWICK_PATH = /\.(?:nwk|newick|tree|tre|treefile|contree)$/i;

export interface MsaTreeReport {
  path: string;
  title: string;
  newick: string;
  source: string;
  sourceArtifact?: MsaTreeArtifactEntry;
  /** Unsaved MSA handoffs retain their real source paths and privacy. */
  sourceNotePaths?: readonly string[];
  isPrivate?: boolean;
}

/**
 * Options for opening the MSA Tree Compare modal.
 *
 * `preloadedTreeA` is the handoff target: the upstream MSA
 * modal hands its just-computed (or imported) tree across so the user
 * doesn't have to re-pick the same tree from the saved-reports list. The
 * preloaded tree is prepended to the loaded reports list and preselected
 * as the left tree; the right tree falls back to the first saved report
 * (so the user can change it via the picker).
 */
export interface MsaTreeCompareModalOptions {
  preloadedTreeA?: MsaTreeReport;
}

interface TreeCompareSnapshot {
  left: MsaTreeReport;
  right: MsaTreeReport;
  comparison: PhyloCompareResult;
  mode: TreeCompareMode;
  /** Midpoint mode compares rerooted trees; these are the Newick strings actually compared. */
  comparedNewick?: { left: string; right: string };
}

/** Wording for each comparison mode, shared by the summary, the report table and the saved note. */
export interface TreeCompareLabels {
  distance: string;
  shared: string;
  leftOnly: string;
  rightOnly: string;
  /** "clades" or "splits", for list headings and prose. */
  noun: "clades" | "splits";
  hint: string;
}

export function treeCompareLabels(mode: TreeCompareMode): TreeCompareLabels {
  if (mode === "unrooted") {
    return {
      distance: "Unrooted splits distance (RF)",
      shared: "Shared splits",
      leftOnly: "Left-only splits",
      rightOnly: "Right-only splits",
      noun: "splits",
      hint: "Unrooted splits ignore root placement.",
    };
  }
  if (mode === "midpoint") {
    return {
      distance: "Midpoint-rerooted topology distance",
      shared: "Shared clades (midpoint)",
      leftOnly: "Left-only clades",
      rightOnly: "Right-only clades",
      noun: "clades",
      hint: "Both trees were rerooted at their longest leaf-to-leaf midpoint before comparing clades.",
    };
  }
  return {
    distance: "Rooted topology distance",
    shared: "Shared clades",
    leftOnly: "Left-only clades",
    rightOnly: "Right-only clades",
    noun: "clades",
    hint: "Root placement affects topology distance. Switch to Unrooted splits (RF) or Midpoint rerooted to ignore arbitrary rooting.",
  };
}

export interface TreeCompareExportPayload {
  createdAt: string;
  /** Which comparison produced the metrics, so a saved distance is never read as another mode's. */
  mode: TreeCompareMode;
  /** Midpoint mode only: the rerooted Newick strings that were compared. */
  comparedNewick?: { left: string; right: string };
  left: TreeCompareExportSource;
  right: TreeCompareExportSource;
  metrics: {
    commonLeaves: number;
    topologyDistance: number;
    normalizedTopologyDistance: number;
    sharedClades: number;
    leftOnlyClades: number;
    rightOnlyClades: number;
  };
  warnings: string[];
  commonLeaves: string[];
  leftOnlyLeaves: string[];
  rightOnlyLeaves: string[];
  leftDuplicateLeaves: string[];
  rightDuplicateLeaves: string[];
  sharedSplits: string[];
  leftUniqueSplits: string[];
  rightUniqueSplits: string[];
  branchLengthDeltas: PhyloCompareResult["branchLengthDeltas"];
}

export interface TreeCompareExportSource {
  title: string;
  path: string;
  source: string;
  sha256?: string;
  artifact?: MsaTreeArtifactEntry;
}

export class MsaTreeCompareModal extends MolBioModal {
  private reports: MsaTreeReport[] = [];
  private saving = false;
  private compareMode: TreeCompareMode = "rooted";
  private readonly fileReads = new Map<HTMLSelectElement, { chosen: number; applied: number; pending: Set<number> }>();
  private leftSelect: HTMLSelectElement | null = null;
  private rightSelect: HTMLSelectElement | null = null;
  private preloadedNotice: HTMLElement | null = null;
  private modeSelect: HTMLSelectElement | null = null;
  private saveBtn: HTMLButtonElement | null = null;
  private openReportBtn: HTMLButtonElement | null = null;
  private lastSavedReportPath: string | null = null;
  private resultEl: HTMLElement | null = null;
  /** Small live region: screen readers hear one summary, not every redrawn SVG and table cell. */
  private statusEl: HTMLElement | null = null;
  private lastComparison: TreeCompareSnapshot | null = null;

  private readonly preloadedTreeA: MsaTreeReport | null;

  constructor(private readonly appRef: App, options: MsaTreeCompareModalOptions = {}) {
    super(appRef, { title: "Compare MSA trees" });
    this.preloadedTreeA = options.preloadedTreeA ?? null;
  }

  async onOpen(): Promise<void> {
    super.onOpen();
    const session = this.captureModalSession();
    this.lastSavedReportPath = null;
    this.contentEl.empty();
    this.contentEl.addClass("molbio-msa-tree-compare-modal");
    this.contentEl.createEl("p", {
      cls: "molbio-modal-hint",
      text: "Choose saved MSA reports or open two Newick files.",
    });

    const savedReports = await this.loadReports();
    if (!this.isModalSessionCurrent(session)) return;
    // Bidirectional handoff: when an upstream MSA modal preloads a
    // tree, prepend it to the picker so the user can compare against any
    // saved tree without first saving the current alignment.
    this.reports = this.preloadedTreeA
      ? [this.preloadedTreeA, ...savedReports.filter((r) => r.path !== this.preloadedTreeA!.path || r.newick !== this.preloadedTreeA!.newick)]
      : savedReports;
    // Its sentence is written by renderComparison, which knows whether a right tree is chosen.
    if (this.preloadedTreeA) this.preloadedNotice = this.contentEl.createDiv({ cls: "molbio-export-warning molbio-export-warning--info" });

    const picker = this.contentEl.createDiv({ cls: "molbio-msa-tree-compare-picker" });
    // When preloaded, the synthetic tree sits at index 0 — keep it as
    // the left selection and default the right to the first saved tree
    // (index 1, which corresponds to savedReports[0]).
    this.leftSelect = this.createReportSelect(picker, "Left tree", 0);
    this.rightSelect = this.createReportSelect(picker, "Right tree", 1);

    const modeField = picker.createEl("label", { cls: "molbio-msa-tree-compare-field molbio-msa-tree-compare-mode" });
    modeField.createSpan({ text: "Comparison" });
    this.modeSelect = modeField.createEl("select", {
      attr: { "aria-label": "Tree comparison mode" },
    });
    this.modeSelect.createEl("option", { value: "rooted", text: "Rooted clades" });
    this.modeSelect.createEl("option", { value: "unrooted", text: "Unrooted splits (RF)" });
    this.modeSelect.createEl("option", { value: "midpoint", text: "Midpoint rerooted" });
    this.modeSelect.value = this.compareMode;
    this.modeSelect.addEventListener("change", () => {
      this.compareMode = (this.modeSelect?.value as TreeCompareMode) || "rooted";
      this.renderComparison();
    });

    this.statusEl = this.contentEl.createDiv({
      cls: "molbio-sr-only molbio-msa-tree-compare-status",
      attr: { role: "status", "aria-live": "polite" },
    });
    this.resultEl = this.contentEl.createDiv({ cls: "molbio-msa-tree-compare-results" });

    const footer = renderModalFooter(this.contentEl, this, {});
    this.openReportBtn = footer.closeBtn.parentElement!.createEl("button", {
      text: "Open report",
      cls: "molbio-msa-tree-open-report-btn",
      attr: { type: "button" },
    });
    this.openReportBtn.hidden = true;
    this.openReportBtn.addEventListener("click", () => {
      if (!this.lastSavedReportPath) return;
      const file = this.appRef.vault.getAbstractFileByPath(this.lastSavedReportPath);
      if (file instanceof TFile) {
        void revealWorkbenchFile(this.appRef, file).then(() => this.close());
      } else {
        notify.warn(`Report note not found: ${this.lastSavedReportPath}`);
      }
    });
    this.saveBtn = footer.closeBtn.parentElement!.createEl("button", {
      text: "Save report",
      cls: "mod-cta molbio-msa-tree-save-btn",
      attr: { type: "button" },
    });
    this.saveBtn.addEventListener("click", () => {
      if (this.saving || this.saveBtn?.disabled) return;
      this.saving = true;
      this.syncCompareState();
      void this.saveComparisonReport().catch(error => {
        if (!(error instanceof StandaloneExportCancelled)) notify.error("Save tree comparison", error);
      }).finally(() => { this.saving = false; this.syncCompareState(); });
    });

    this.syncCompareState();
    this.renderComparison();
  }

  onClose(): void {
    super.onClose();
    this.fileReads.clear();
    this.lastComparison = null;
    this.lastSavedReportPath = null;
    this.contentEl.empty();
  }

  private createReportSelect(parent: HTMLElement, label: string, selectedIndex: number): HTMLSelectElement {
    const field = parent.createEl("label", { cls: "molbio-msa-tree-compare-field" });
    field.createSpan({ text: label });
    const select = field.createEl("select", {
      attr: {
        "aria-label": label,
      },
    });
    select.createEl("option", { text: "Choose a tree", attr: { value: "" } });
    for (const [index, report] of this.reports.entries()) this.addOption(select, report, index);
    select.value = selectedIndex < this.reports.length ? String(selectedIndex) : "";
    const reads = { chosen: 0, applied: 0, pending: new Set<number>() };
    this.fileReads.set(select, reads);
    select.addEventListener("change", () => {
      reads.applied = ++reads.chosen;
      reads.pending.clear();
      this.renderComparison();
    });
    const side = selectedIndex === 0 ? "left" : "right";
    const open = parent.createEl("button", { text: "Open file", attr: { type: "button", "aria-label": `Open ${side} tree file` } });
    const session = this.captureModalSession();
    const read = (file: File) => {
      if (this.isModalSessionCurrent(session)) void this.openTreeFile(select, file, session);
    };
    open.addEventListener("click", () => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = NEWICK_FILE_EXTENSIONS;
      input.addEventListener("change", () => { if (input.files?.[0]) read(input.files[0]); });
      input.click();
    });
    attachNewickDrop(open, read);
    attachNewickDrop(field, read);
    return select;
  }

  private addOption(select: HTMLSelectElement, report: MsaTreeReport, index: number): void {
    const ordinal = this.reports.slice(0, index).filter(prior => prior.source === "file-import" && prior.title === report.title).length + 1;
    const sourceLabel = formatTreeSourceLabel(report.source);
    const hasDuplicateTitle = this.reports.some((other, idx) => idx !== index && other.title === report.title);
    const text = report.source === "file-import"
      ? `${report.title}${ordinal > 1 ? ` (${ordinal})` : ""} (${sourceLabel})`
      : hasDuplicateTitle
        ? `${report.title} · ${report.path} (${sourceLabel})`
        : `${report.title} (${sourceLabel})`;
    select.createEl("option", { text, attr: { value: String(index) } });
  }

  private async openTreeFile(select: HTMLSelectElement, file: File, session: number): Promise<void> {
    if (file.size > 1_000_000) { notify.warn(`${file.name} exceeds the 1 MB tree file limit.`); return; }
    const reads = this.fileReads.get(select);
    if (!reads) return;
    const choice = ++reads.chosen;
    reads.pending.add(choice);
    this.syncCompareState();
    const current = () => this.isModalSessionCurrent(session) && choice > reads.applied;
    try {
      const text = await file.text();
      if (!current()) return;
      parseNewick(text);
      const sha256 = await sha256Text(text);
      if (!current()) return;
      const report: MsaTreeReport = { title: file.name, path: file.name, newick: text.trim(), source: "file-import",
        sourceNotePaths: [], sourceArtifact: { path: file.name, kind: "newick", mime: inferNewickMime(file.name), filename: file.name,
          source: "file-import", role: "imported-tree-source", ...(sha256 ? { sha256 } : {}) } };
      const index = this.reports.push(report) - 1;
      for (const picker of [this.leftSelect, this.rightSelect]) if (picker) this.addOption(picker, report, index);
      reads.applied = choice;
      for (const earlier of reads.pending) if (earlier < choice) reads.pending.delete(earlier);
      select.value = String(index);
    } catch (error) {
      if (current()) notify.error(`Open ${file.name}`, error);
    } finally {
      if (reads.pending.delete(choice) && this.isModalSessionCurrent(session)) this.renderComparison();
    }
  }

  private syncCompareState(): boolean {
    if (!this.leftSelect || !this.rightSelect) return false;
    const left = this.leftSelect.value ? this.reports[Number(this.leftSelect.value)] : undefined;
    const right = this.rightSelect.value ? this.reports[Number(this.rightSelect.value)] : undefined;
    const same = !!left && !!right && (left === right ||
      (left.source !== "file-import" && right.source !== "file-import" && left.path === right.path && left.newick === right.newick));
    const blocked = !left || !right || same || [...this.fileReads.values()].some(reads => reads.pending.size > 0);
    if (this.saveBtn) {
      this.saveBtn.disabled = blocked || !this.lastComparison || this.saving;
      this.saveBtn.setAttribute("aria-disabled", String(this.saveBtn.disabled));
    }
    return same;
  }

  private renderComparison(): void {
    if (!this.resultEl || !this.leftSelect || !this.rightSelect) return;
    this.resultEl.empty();
    this.statusEl?.setText("");
    this.lastComparison = null;
    if (this.openReportBtn) this.openReportBtn.hidden = true;
    this.lastSavedReportPath = null;
    const left = this.leftSelect.value ? this.reports[Number(this.leftSelect.value)] : undefined;
    const right = this.rightSelect.value ? this.reports[Number(this.rightSelect.value)] : undefined;
    this.preloadedNotice?.setText(`Left tree loaded from MSA: ${this.preloadedTreeA?.title}.${right ? "" : " Choose the right tree."}`);
    const same = this.syncCompareState();
    if (!left && !right) {
      const empty = this.resultEl.createDiv({ cls: "molbio-modal-empty-state molbio-msa-tree-empty" });
      empty.createEl("p", {
        cls: "molbio-modal-empty-state-desc",
        text: this.reports.length === 0
          ? "This vault has no saved MSA trees. Run an MSA and save a report, or open two Newick files."
          : "Choose two trees or drop Newick files to compare their topology and branch lengths.",
      });
      return;
    }
    if (same) {
      this.resultEl.createDiv({ cls: "molbio-export-warning molbio-export-warning--info", text: "Choose two different tree artifacts." });
      this.statusEl?.setText("Choose two different tree artifacts.");
      return;
    }

    const mode: TreeCompareMode = this.compareMode ?? "rooted";
    let comparison: PhyloCompareResult;
    let comparedNewick: { left: string; right: string } | undefined;
    try {
      const options = { preserveOmittedBranchLengths: true };
      const rawLeftTree = left && parseNewick(left.newick, options);
      const rawRightTree = right && parseNewick(right.newick, options);
      const leftTree = rawLeftTree && mode === "midpoint" ? midpointRerootTree(rawLeftTree) : rawLeftTree;
      const rightTree = rawRightTree && mode === "midpoint" ? midpointRerootTree(rawRightTree) : rawRightTree;
      const trees = this.resultEl.createDiv({ cls: "molbio-msa-tree-compare-visuals" });
      for (const [label, report, tree] of [["Left tree", left, leftTree], ["Right tree", right, rightTree]] as const) {
        if (!report || !tree) continue;
        const panel = trees.createDiv({ cls: "molbio-msa-tree-compare-visual" });
        const title = `${label}: ${report.title}`;
        panel.createEl("h4", { text: title });
        panel.appendChild(renderCladogram(tree, { width: 560, leafHeight: 30, title }));
      }
      if (!left || !right || !leftTree || !rightTree) {
        this.resultEl.createEl("p", {
          cls: "molbio-modal-hint",
          text: "Choose a second tree to compare topologies.",
        });
        return;
      }
      comparison = mode === "unrooted"
        ? computeUnrootedRfComparison(leftTree, rightTree)
        : comparePhyloTrees(leftTree, rightTree);
      if (mode === "midpoint") {
        try {
          comparedNewick = { left: formatNewick(leftTree, { fullPrecision: true }), right: formatNewick(rightTree, { fullPrecision: true }) };
        } catch {
          // A tree the serializer refuses still compares; the note then keeps the loaded strings only.
        }
      }
    } catch (err) {
      const message = `Could not compare trees: ${err instanceof Error ? err.message : String(err)}`;
      this.resultEl.createDiv({ cls: "molbio-seq-error", text: message });
      this.statusEl?.setText(message);
      return;
    }
    this.lastComparison = { left, right, comparison, mode, ...(comparedNewick ? { comparedNewick } : {}) };
    this.syncCompareState();

    const labels = treeCompareLabels(mode);
    const stats = this.resultEl.createEl("dl", { cls: "molbio-notebook-detail-list" });
    addStat(stats, "Common leaves", comparison.commonLeaves.length);
    addStat(stats, labels.distance, comparison.topologyDistance);
    addStat(stats, "Normalized distance", comparison.normalizedTopologyDistance.toFixed(3));
    addStat(stats, labels.shared, comparison.sharedSplits.length);
    addStat(stats, labels.leftOnly, comparison.leftUniqueSplits.length);
    addStat(stats, labels.rightOnly, comparison.rightUniqueSplits.length);
    this.resultEl.createEl("p", { cls: "molbio-modal-hint", text: labels.hint });
    this.statusEl?.setText(
      `Compared ${left.title} and ${right.title}. ${labels.distance} ${comparison.topologyDistance}; ${comparison.sharedSplits.length} ${labels.shared.toLowerCase()}.`,
    );

    for (const warning of comparison.warnings) {
      this.resultEl.createDiv({ cls: "molbio-export-warning molbio-export-warning--warning", text: warning });
    }
    this.renderList("Common leaves", comparison.commonLeaves);
    this.renderList(labels.leftOnly, comparison.leftUniqueSplits.map(readableSplit));
    this.renderList(labels.rightOnly, comparison.rightUniqueSplits.map(readableSplit));

    if (comparison.branchLengthDeltas.length > 0) {
      const total = comparison.branchLengthDeltas.length;
      const deltasWrap = this.resultEl.createDiv({ cls: "molbio-msa-tree-deltas" });
      const deltasHeader = deltasWrap.createDiv({ cls: "molbio-msa-tree-deltas-header" });
      deltasHeader.createEl("h4", { text: "Branch length deltas" });
      let showAll = false;
      const countLabelEl = deltasHeader.createSpan({
        cls: "molbio-notebook-muted",
        text: total > 20 ? `Showing top 20 of ${total}` : `${total} shared`,
      });
      let toggleBtn: HTMLButtonElement | null = null;
      if (total > 20) {
        toggleBtn = deltasHeader.createEl("button", {
          cls: "molbio-msa-tree-deltas-toggle",
          text: "Show all",
          attr: { type: "button" },
        });
      }
      const table = deltasWrap.createEl("table", { cls: "molbio-notebook-table" });
      const head = table.createEl("thead").createEl("tr");
      for (const heading of [mode === "unrooted" ? "Shared split" : "Shared clade", "Left length", "Right length", "Delta"]) {
        head.createEl("th", { text: heading });
      }
      const body = table.createEl("tbody");
      const paintRows = (): void => {
        body.empty();
        const slice = showAll ? comparison.branchLengthDeltas : comparison.branchLengthDeltas.slice(0, 20);
        for (const delta of slice) {
          const tr = body.createEl("tr");
          tr.createEl("td", { text: delta.clade.join(", ") });
          tr.createEl("td", { text: formatTreeLength(delta.leftLength) });
          tr.createEl("td", { text: formatTreeLength(delta.rightLength) });
          tr.createEl("td", { text: formatTreeLength(delta.delta) });
        }
        if (total > 20) {
          countLabelEl.setText(showAll ? `Showing all ${total}` : `Showing top 20 of ${total}`);
          if (toggleBtn) toggleBtn.setText(showAll ? "Show top 20" : "Show all");
        }
      };
      toggleBtn?.addEventListener("click", () => {
        showAll = !showAll;
        paintRows();
      });
      paintRows();
    }
  }

  private async saveComparisonReport(): Promise<void> {
    if (!this.lastComparison) this.renderComparison();
    const snapshot = this.lastComparison;
    if (!snapshot) {
      notify.warn("Compare two different tree artifacts before saving a report.");
      return;
    }
    const sources = [...new Set([snapshot.left, snapshot.right].flatMap(tree =>
      tree.sourceNotePaths ?? (tree.path.startsWith("current-msa#") ? [] : [tree.path])))];
    const captured = await captureStandaloneExportPrivacy(this.appRef, sources, snapshot.left.isPrivate || snapshot.right.isPrivate);
    const overlaps = captured.matches(JSON.stringify(snapshot));
    const privacy = await prepareStandaloneExport(this.appRef, sources, captured.isPrivate,
      !captured.isPrivate && overlaps
        ? new StandaloneExportPrivacy(captured.references, true, captured.assertCurrent, captured.recordWritten) : captured);
    const now = new Date();
    const createdAt = now.toISOString();
    const folder = configuredReportFolder(this.appRef);
    try {
      await ensureGeneratedOutputFolder(this.appRef, folder);
    } catch {
      // Folder may have been created concurrently.
    }

    const leftSha = await sha256Text(snapshot.left.newick);
    const rightSha = await sha256Text(snapshot.right.newick);
    const payload = buildTreeCompareExportPayload(snapshot.left, snapshot.right, snapshot.comparison, {
      createdAt,
      leftSha256: leftSha,
      rightSha256: rightSha,
      mode: snapshot.mode,
      ...(snapshot.comparedNewick ? { comparedNewick: snapshot.comparedNewick } : {}),
    });
    const labels = treeCompareLabels(snapshot.mode);
    const exportJson = JSON.stringify(payload, null, 2);
    const naming = generatedOutputName(this.appRef, `Tree compare ${snapshot.left.title} vs ${snapshot.right.title} ${localDateTimeStamp(now)}`, {
      folder,
      fallback: "tree-compare-report",
    });
    const jsonPath = findUnusedVaultPath(this.appRef, naming.filePath.replace(/\.md$/i, ".tree-compare.json"));
    const jsonSha = await sha256Text(exportJson);
    const artifacts = [
      normalizeTreeReportArtifact(snapshot.left, "left-tree", leftSha),
      normalizeTreeReportArtifact(snapshot.right, "right-tree", rightSha),
      {
        label: "Tree comparison JSON",
        path: jsonPath,
        kind: "json",
        mime: "application/json",
        source: "tree-compare",
        role: "comparison-json",
        ...(jsonSha ? { sha256: jsonSha } : {}),
      },
    ];
    const artifactLinks = new Map<string, string>();
    if (snapshot.left.source === "file-import") artifactLinks.set("left-tree", "#Left tree");
    if (snapshot.right.source === "file-import") artifactLinks.set("right-tree", "#Right tree");
    const summary = `Compared ${snapshot.left.title} and ${snapshot.right.title}: ${labels.distance.toLowerCase()} ${snapshot.comparison.topologyDistance}.`;
    const note = buildOperationReportNote({
      operationName: "msa-tree-compare",
      status: snapshot.comparison.warnings.length > 0 ? "warning" : "succeeded",
      title: `MSA tree comparison - ${now.toLocaleString()}`,
      summary,
      ...(privacy.isPrivate ? { isPrivate: true, sourceNotePaths: sources } : {}),
      source: MOLBIO_REPORT_SOURCES.msaTreeCompare,
      by: "user",
      createdAt,
      outputs: [
        { label: "Common leaves", value: snapshot.comparison.commonLeaves.length },
        { label: labels.distance, value: snapshot.comparison.topologyDistance },
        { label: "Normalized distance", value: Number(snapshot.comparison.normalizedTopologyDistance.toFixed(3)) },
        { label: labels.shared, value: snapshot.comparison.sharedSplits.length },
      ],
      artifacts: artifacts.map((artifact) => ({
        label: artifact.label,
        kind: artifact.kind,
        path: artifactLinks.get(artifact.role ?? "") ?? artifact.path,
        mime: artifact.mime,
        sha256: artifact.sha256,
        source: artifact.source,
        role: artifact.role,
        description: artifactDescription(artifact),
      })),
      warnings: snapshot.comparison.warnings,
      review: {
        provenance: "MolBio MSA tree compare",
        changedFiles: [jsonPath, naming.filePath],
        nextActions: ["Inspect duplicate or unmatched labels before using the topology distance as evidence."],
      },
      sections: [
        { title: "Comparison summary", body: renderComparisonMarkdown(snapshot.comparison, snapshot.mode) },
        { title: "Comparison JSON", body: `\`\`\`json\n${exportJson}\n\`\`\`` },
        { title: "Left tree", body: `\`\`\`newick\n${formatNewickArtifact(snapshot.left.newick, { trailingSemicolon: true })}\n\`\`\`` },
        { title: "Right tree", body: `\`\`\`newick\n${formatNewickArtifact(snapshot.right.newick, { trailingSemicolon: true })}\n\`\`\`` },
        ...(snapshot.comparedNewick ? [
          { title: "Left tree (midpoint-rerooted)", body: `\`\`\`newick\n${formatNewickArtifact(snapshot.comparedNewick.left, { trailingSemicolon: true })}\n\`\`\`` },
          { title: "Right tree (midpoint-rerooted)", body: `\`\`\`newick\n${formatNewickArtifact(snapshot.comparedNewick.right, { trailingSemicolon: true })}\n\`\`\`` },
        ] : []),
      ],
      frontmatter: {
        "molbio-tree-compare-left": snapshot.left.path,
        "molbio-tree-compare-right": snapshot.right.path,
        "molbio-tree-compare-mode": snapshot.mode,
        "molbio-tree-compare-distance": snapshot.comparison.topologyDistance,
        "molbio-tree-compare-normalized": Number(snapshot.comparison.normalizedTopologyDistance.toFixed(3)),
        "molbio-artifacts": artifacts.map(publicArtifactEntry),
        "molbio-artifact-count": artifacts.length,
      },
    });
    await writeWithPrivateOwnership(this.appRef, { privacy, file: { path: naming.filePath, content: note } },
      { path: jsonPath, content: exportJson });
    this.lastSavedReportPath = naming.filePath;
    if (this.openReportBtn) this.openReportBtn.hidden = false;
    notify.ok(`Saved tree comparison report: ${naming.filePath}`);
  }

  private renderList(title: string, items: readonly string[]): void {
    if (!this.resultEl) return;
    const section = this.resultEl.createDiv({ cls: "molbio-msa-tree-compare-list" });
    section.createEl("h4", { text: title });
    if (items.length === 0) {
      section.createEl("p", { cls: "molbio-notebook-muted", text: "None" });
      return;
    }
    const list = section.createEl("ul");
    for (const item of items.slice(0, 40)) list.createEl("li", { text: item });
    if (items.length > 40) list.createEl("li", { text: `${items.length - 40} more…` });
  }

  private async loadReports(): Promise<MsaTreeReport[]> {
    const reports: MsaTreeReport[] = [];
    for (const file of this.appRef.vault.getMarkdownFiles()) {
      try {
        const source = await this.appRef.vault.cachedRead(file);
        reports.push(...extractMsaTreeReports(source, file.path));
      } catch {
        // One unreadable note must not prevent comparison of every other tree.
      }
    }
    for (const file of this.appRef.vault.getFiles()) {
      if (!VAULT_NEWICK_PATH.test(file.path) || file.stat?.size > 1_000_000) continue;
      try {
        const source = await this.appRef.vault.cachedRead(file);
        const report = extractStandaloneNewickTreeReport(source, file.path);
        if (report && isUsableNewick(report.newick)) reports.push(report);
      } catch {
        // Skip unreadable artifacts; malformed content is handled on compare.
      }
    }
    const seen = new Set<string>();
    return reports.filter((report) => {
      const key = JSON.stringify([report.path, report.newick.trim()]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((a, b) => a.title.localeCompare(b.title) || a.path.localeCompare(b.path));
  }
}

export function extractMsaTreeReports(markdown: string, path: string): MsaTreeReport[] {
  const reports: MsaTreeReport[] = [];
  const re = /````?molbio-msa\s*\r?\n([\s\S]*?)\r?\n````?/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    const body = match[1] ?? "";
    const newick = yamlString(body, "newick");
    if (!newick.trim()) continue;
    reports.push({
      path,
      title: yamlString(body, "title") || path.split("/").pop()?.replace(/\.md$/i, "") || path,
      newick,
      source: yamlNestedString(body, "treeMetadata", "source") || "unknown",
      sourceArtifact: yamlNestedArtifact(body, "treeMetadata", "sourceArtifact"),
    });
  }
  const newickFenceRe = /````?newick\s*\r?\n([\s\S]*?)\r?\n````?/gi;
  let fenceMatch: RegExpExecArray | null;
  let fenceIndex = 0;
  while ((fenceMatch = newickFenceRe.exec(markdown)) !== null) {
    const newick = (fenceMatch[1] ?? "").trim();
    if (!newick) continue;
    fenceIndex += 1;
    if (!isUsableNewick(newick)) continue;
    reports.push({
      path: `${path}#newick-${fenceIndex}`,
      sourceNotePaths: [path],
      title: `${path.split("/").pop()?.replace(/\.md$/i, "") || path} Newick ${fenceIndex}`,
      newick,
      source: "fenced-newick",
      sourceArtifact: {
        path: `${path}#newick-${fenceIndex}`,
        kind: "newick",
        mime: inferNewickMime(path),
        source: "fenced-newick",
        role: "tree",
      },
    });
  }
  return reports;
}

export function extractStandaloneNewickTreeReport(content: string, path: string): MsaTreeReport | null {
  if (!VAULT_NEWICK_PATH.test(path)) return null;
  const newick = content.trim();
  if (!newick) return null;
  if (!isUsableNewick(newick)) return null;
  return {
    path,
    title: path.split("/").pop() || path,
    newick,
    source: "standalone-newick",
    sourceArtifact: {
      path,
      kind: "newick",
      mime: inferNewickMime(path),
      source: "standalone-newick",
      role: "tree",
    },
  };
}

export function buildTreeCompareExportPayload(
  left: MsaTreeReport,
  right: MsaTreeReport,
  comparison: PhyloCompareResult,
  opts: { createdAt: string; leftSha256?: string; rightSha256?: string; mode?: TreeCompareMode; comparedNewick?: { left: string; right: string } },
): TreeCompareExportPayload {
  return {
    createdAt: opts.createdAt,
    mode: opts.mode ?? "rooted",
    ...(opts.comparedNewick ? { comparedNewick: { ...opts.comparedNewick } } : {}),
    left: {
      title: left.title,
      path: left.path,
      source: left.source,
      ...(opts.leftSha256 ? { sha256: opts.leftSha256 } : {}),
      ...(left.sourceArtifact ? { artifact: left.sourceArtifact } : {}),
    },
    right: {
      title: right.title,
      path: right.path,
      source: right.source,
      ...(opts.rightSha256 ? { sha256: opts.rightSha256 } : {}),
      ...(right.sourceArtifact ? { artifact: right.sourceArtifact } : {}),
    },
    metrics: {
      commonLeaves: comparison.commonLeaves.length,
      topologyDistance: comparison.topologyDistance,
      normalizedTopologyDistance: comparison.normalizedTopologyDistance,
      sharedClades: comparison.sharedSplits.length,
      leftOnlyClades: comparison.leftUniqueSplits.length,
      rightOnlyClades: comparison.rightUniqueSplits.length,
    },
    warnings: [...comparison.warnings],
    commonLeaves: [...comparison.commonLeaves],
    leftOnlyLeaves: [...comparison.leftOnlyLeaves],
    rightOnlyLeaves: [...comparison.rightOnlyLeaves],
    leftDuplicateLeaves: [...comparison.leftDuplicateLeaves],
    rightDuplicateLeaves: [...comparison.rightDuplicateLeaves],
    sharedSplits: [...comparison.sharedSplits],
    leftUniqueSplits: [...comparison.leftUniqueSplits],
    rightUniqueSplits: [...comparison.rightUniqueSplits],
    branchLengthDeltas: comparison.branchLengthDeltas.map((delta) => ({
      clade: [...delta.clade],
      leftLength: delta.leftLength,
      rightLength: delta.rightLength,
      delta: delta.delta,
    })),
  };
}

function isUsableNewick(newick: string): boolean {
  try {
    parseNewick(newick);
    return true;
  } catch {
    return false;
  }
}

function addStat(parent: HTMLElement, label: string, value: string | number): void {
  parent.createEl("dt", { text: label });
  parent.createEl("dd", { text: String(value) });
}

function readableSplit(key: string): string {
  return key.split("\u001f").join(", ");
}

interface TreeCompareArtifact extends MsaTreeArtifactEntry {
  label: string;
}

function normalizeTreeReportArtifact(
  report: MsaTreeReport,
  role: "left-tree" | "right-tree",
  sha256: string | undefined,
): TreeCompareArtifact {
  const source = report.sourceArtifact;
  return {
    label: role === "left-tree" ? "Left tree artifact" : "Right tree artifact",
    path: source?.path ?? report.path,
    kind: source?.kind ?? "newick",
    mime: source?.mime ?? inferNewickMime(report.path),
    source: source?.source ?? report.source,
    role,
    ...(source?.filename ? { filename: source.filename } : {}),
    ...(source?.sha256 ?? sha256 ? { sha256: source?.sha256 ?? sha256 } : {}),
  };
}

function publicArtifactEntry(artifact: TreeCompareArtifact): Record<string, string> {
  return {
    path: artifact.path,
    kind: artifact.kind,
    mime: artifact.mime,
    ...(artifact.sha256 ? { sha256: artifact.sha256 } : {}),
    ...(artifact.source ? { source: artifact.source } : {}),
    ...(artifact.role ? { role: artifact.role } : {}),
    ...(artifact.filename ? { filename: artifact.filename } : {}),
  };
}

function artifactDescription(artifact: TreeCompareArtifact): string {
  return [
    artifact.mime,
    artifact.role ? `role ${artifact.role}` : "",
    artifact.sha256 ? `sha256 ${artifact.sha256}` : "",
  ].filter(Boolean).join("; ");
}

function formatTreeLength(value: number | null): string {
  return value === null ? "not reported" : String(value);
}

export function renderComparisonMarkdown(comparison: PhyloCompareResult, mode: TreeCompareMode = "rooted"): string {
  const labels = treeCompareLabels(mode);
  const lines = [
    `- Common leaves: ${comparison.commonLeaves.length}`,
    `- ${labels.distance}: ${comparison.topologyDistance}`,
    `- Normalized distance: ${comparison.normalizedTopologyDistance.toFixed(3)}`,
    `- ${labels.shared}: ${comparison.sharedSplits.length}`,
    `- ${labels.leftOnly}: ${comparison.leftUniqueSplits.length}`,
    `- ${labels.rightOnly}: ${comparison.rightUniqueSplits.length}`,
  ];
  if (comparison.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const warning of comparison.warnings) lines.push(`- ${warning}`);
  }
  if (comparison.leftUniqueSplits.length > 0) {
    lines.push("", `${labels.leftOnly}:`);
    for (const split of comparison.leftUniqueSplits.slice(0, 20)) lines.push(`- ${readableSplit(split)}`);
  }
  if (comparison.rightUniqueSplits.length > 0) {
    lines.push("", `${labels.rightOnly}:`);
    for (const split of comparison.rightUniqueSplits.slice(0, 20)) lines.push(`- ${readableSplit(split)}`);
  }
  return lines.join("\n");
}

async function sha256Text(text: string): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return undefined;
  try {
    const bytes = new TextEncoder().encode(text);
    const digest = await subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return undefined;
  }
}

function yamlString(source: string, key: string): string {
  const match = source.match(new RegExp(`^${escapeRegex(key)}:\\s*(.*)$`, "m"));
  if (!match) return "";
  const raw = match[1].trim();
  try {
    return JSON.parse(raw);
  } catch {
    return raw.replace(/^['"]|['"]$/g, "");
  }
}

function yamlNestedString(source: string, parent: string, key: string): string {
  return yamlString(yamlBlock(source, parent), key);
}

function yamlNestedArtifact(source: string, parent: string, key: string): MsaTreeArtifactEntry | undefined {
  const artifactBlock = yamlBlock(yamlBlock(source, parent), key);
  const path = yamlString(artifactBlock, "path");
  if (!path) return undefined;
  return {
    path,
    kind: yamlString(artifactBlock, "kind") || "newick",
    mime: yamlString(artifactBlock, "mime") || inferNewickMime(path),
    ...(yamlString(artifactBlock, "sha256") ? { sha256: yamlString(artifactBlock, "sha256") } : {}),
    ...(yamlString(artifactBlock, "source") ? { source: yamlString(artifactBlock, "source") } : {}),
    ...(yamlString(artifactBlock, "role") ? { role: yamlString(artifactBlock, "role") } : {}),
    ...(yamlString(artifactBlock, "filename") ? { filename: yamlString(artifactBlock, "filename") } : {}),
  };
}

function yamlBlock(source: string, key: string): string {
  const lines = source.split(/\r?\n/);
  const keyRe = new RegExp(`^(\\s*)${escapeRegex(key)}:\\s*$`);
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(keyRe);
    if (!match) continue;
    const baseIndent = match[1].length;
    const childLines: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (line.trim() === "") {
        childLines.push("");
        continue;
      }
      const indent = line.match(/^\s*/)?.[0].length ?? 0;
      if (indent <= baseIndent) break;
      childLines.push(line.slice(Math.min(line.length, baseIndent + 2)));
    }
    return childLines.join("\n");
  }
  return "";
}

function formatTreeSourceLabel(source: string): string {
  switch (source) {
    case "guide":
      return "Guide tree";
    case "derived":
    case "imported":
    case "unknown":
      return "Saved tree";
    case "standalone-newick":
    case "fenced-newick":
    case "file-import":
      return "Newick file";
    default:
      return source;
  }
}

/**
 * Unrooted Robinson–Foulds split comparison over the common leaf set.
 * Canonicalizes each non-trivial bipartition `{A, Common \ A}` so root
 * placement has zero effect on the resulting topology distance.
 */
export function computeUnrootedRfComparison(leftTree: TreeNode, rightTree: TreeNode): PhyloCompareResult {
  const base = comparePhyloTrees(leftTree, rightTree);
  const common = new Set(base.commonLeaves);
  const allCommonSorted = [...common].sort();
  if (allCommonSorted.length < 4) {
    return {
      ...base,
      sharedSplits: [],
      leftUniqueSplits: [],
      rightUniqueSplits: [],
      topologyDistance: 0,
      normalizedTopologyDistance: 0,
    };
  }
  const collectUnrootedSplits = (root: TreeNode): Set<string> => {
    const splits = new Set<string>();
    const visit = (node: TreeNode): string[] => {
      if (node.children.length === 0) {
        const name = (node.name ?? "").trim();
        return common.has(name) ? [name] : [];
      }
      const leaves: string[] = [];
      for (const child of node.children) leaves.push(...visit(child));
      const unique = [...new Set(leaves)].sort();
      if (unique.length >= 2 && unique.length <= allCommonSorted.length - 2) {
        const inSide = new Set(unique);
        const complement = allCommonSorted.filter((l) => !inSide.has(l));
        const canonical = unique.length < complement.length
          ? unique
          : complement.length < unique.length
            ? complement
            : unique.join("\u001f") <= complement.join("\u001f")
              ? unique
              : complement;
        splits.add(canonical.join("\u001f"));
      }
      return unique;
    };
    visit(root);
    return splits;
  };
  const leftSplits = collectUnrootedSplits(leftTree);
  const rightSplits = collectUnrootedSplits(rightTree);
  const sharedSplits = [...leftSplits].filter((s) => rightSplits.has(s)).sort();
  const leftUniqueSplits = [...leftSplits].filter((s) => !rightSplits.has(s)).sort();
  const rightUniqueSplits = [...rightSplits].filter((s) => !leftSplits.has(s)).sort();
  const topologyDistance = leftUniqueSplits.length + rightUniqueSplits.length;
  const totalSplits = leftSplits.size + rightSplits.size;
  return {
    ...base,
    sharedSplits,
    leftUniqueSplits,
    rightUniqueSplits,
    topologyDistance,
    normalizedTopologyDistance: totalSplits === 0 ? 0 : topologyDistance / totalSplits,
  };
}

/**
 * Reroot a phylogenetic tree at the midpoint of its longest leaf-to-leaf path.
 * Uses reported branch lengths when present (falling back to unit edge length).
 */
export function midpointRerootTree(tree: TreeNode): TreeNode {
  interface GNode {
    id: number;
    name: string;
    isLeaf: boolean;
    edges: { to: number; len: number; hasLen: boolean }[];
  }
  const nodes: GNode[] = [];
  const addNode = (name: string, isLeaf: boolean): number => {
    const id = nodes.length;
    nodes.push({ id, name, isLeaf, edges: [] });
    return id;
  };
  const buildGraph = (node: TreeNode, parentId: number | null): number => {
    const isLeaf = node.children.length === 0;
    const id = addNode(node.name ?? "", isLeaf);
    if (parentId !== null) {
      const hasLen = typeof node.branchLength === "number" && Number.isFinite(node.branchLength) && node.branchLength >= 0;
      const len = hasLen ? node.branchLength : 1;
      nodes[id].edges.push({ to: parentId, len, hasLen });
      nodes[parentId].edges.push({ to: id, len, hasLen });
    }
    for (const child of node.children) buildGraph(child, id);
    return id;
  };
  buildGraph(tree, null);

  const leaves = nodes.filter((n) => n.isLeaf);
  if (leaves.length < 2) return tree;

  // Dissolve degree-2 root vertex so the undirected tree has no artificial root bend.
  if (nodes[0].edges.length === 2 && !nodes[0].isLeaf) {
    const [eA, eB] = nodes[0].edges;
    const mergedLen = eA.len + eB.len;
    const mergedHas = eA.hasLen || eB.hasLen;
    nodes[eA.to].edges = nodes[eA.to].edges.filter((e) => e.to !== 0);
    nodes[eB.to].edges = nodes[eB.to].edges.filter((e) => e.to !== 0);
    nodes[eA.to].edges.push({ to: eB.to, len: mergedLen, hasLen: mergedHas });
    nodes[eB.to].edges.push({ to: eA.to, len: mergedLen, hasLen: mergedHas });
    nodes[0].edges = [];
  }

  const farthestFrom = (start: number): { target: number; dist: number[]; parent: number[]; parentEdgeLen: number[] } => {
    const dist = new Array<number>(nodes.length).fill(-1);
    const parent = new Array<number>(nodes.length).fill(-1);
    const parentEdgeLen = new Array<number>(nodes.length).fill(0);
    dist[start] = 0;
    const stack = [start];
    let best = start;
    while (stack.length > 0) {
      const u = stack.pop()!;
      if (nodes[u].isLeaf && dist[u] > dist[best]) best = u;
      for (const edge of nodes[u].edges) {
        if (dist[edge.to] >= 0) continue;
        dist[edge.to] = dist[u] + edge.len;
        parent[edge.to] = u;
        parentEdgeLen[edge.to] = edge.len;
        stack.push(edge.to);
      }
    }
    return { target: best, dist, parent, parentEdgeLen };
  };

  const pass1 = farthestFrom(leaves[0].id);
  const pass2 = farthestFrom(pass1.target);
  const diameter = pass2.dist[pass2.target];
  if (diameter <= 0) return tree;
  const half = diameter / 2;

  // Walk from the second sweep's target back to the first sweep's target until crossing `half`.
  let curr = pass2.target;
  while (curr !== -1 && pass2.parent[curr] !== -1) {
    const prev = pass2.parent[curr];
    if (pass2.dist[prev] <= half) {
      const edgeLen = pass2.parentEdgeLen[curr];
      const toCurr = Math.max(0, pass2.dist[curr] - half);
      const toPrev = Math.max(0, edgeLen - toCurr);
      const edgeObj = nodes[curr].edges.find((e) => e.to === prev);
      const hasLen = edgeObj?.hasLen ?? true;
      const rebuild = (id: number, blocked: number, branchLen: number, keepLen: boolean): TreeNode => {
        const children: TreeNode[] = [];
        for (const edge of nodes[id].edges) {
          if (edge.to === blocked) continue;
          children.push(rebuild(edge.to, id, edge.len, edge.hasLen));
        }
        return {
          name: nodes[id].name,
          children,
          branchLength: keepLen ? Number(branchLen.toFixed(6)) : 0,
        };
      };
      return {
        name: "",
        branchLength: 0,
        children: [
          rebuild(prev, curr, toPrev, hasLen),
          rebuild(curr, prev, toCurr, hasLen),
        ],
      };
    }
    curr = prev;
  }
  return tree;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
