import {
  StandaloneExportCancelled,
  copyStandaloneExport,
  prepareStandaloneExport,
  writeWithPrivateOwnership,
  type StandaloneExportPrivacy,
} from "../standalone-export-privacy";
/**
 * msa-alignment-view.ts - a saved `molbio-msa` alignment in a full-width tab.
 *
 * The tab is file-backed: its state names the report note and the block's
 * identity (a hash of its aligned FASTA) and occurrence, never a line number,
 * so edits above the block cannot make the tab show another alignment. Runs stay in the MSA
 * dialog; this view only reads saved reports.
 */

import {
  ItemView,
  TFile,
  parseYaml,
  setIcon,
  type App,
  type Plugin,
  type TAbstractFile,
  type ViewStateResult,
  type WorkspaceLeaf,
} from "obsidian";
import {
  computeMsaPairwiseIdentityMatrix,
  formatAlignedFasta,
  formatClustalAln,
  formatMsaIdentityMatrixCsv,
  formatNexus,
  formatPhylip,
  formatStockholm,
  msaDisplayNames,
  msaNameEvidence,
  msaSerializedArtifacts,
  type MsaConsensusThreshold,
} from "../plasmid/msa";
import { reverseComplement } from "../plasmid/bio";
import { computeLogoColumns, renderLogo } from "../plasmid/logo-render";
import { parseNewick, renderCladogram } from "../plasmid/phylo-render";
import { msaSourceRevisionWarnings } from "../plasmid/msa-source-revisions";
import { getMolBioPlugin } from "../plugin-id";
import { countLabel } from "../util/i18n";
import { notify } from "../util/notify";
import { buildMsaPdf } from "../util/pdf-export";
import {
  msaSelectionCopy,
  parseMsaBlockReviewModel,
  renameTreeLeavesForDisplay,
  renderMsaCoordinateGrid,
  resolveMsaFontMetrics,
  resolveMsaRowVaultPaths,
  type MsaBlockReviewModel,
  type MsaCoordinateGrid,
  type MsaDisplayRange,
} from "./molecular-workbench-msa";
import { extractWorkbenchMsaBlockSlices } from "./molecular-workbench-msa-block-parser";
import type { MsaInitialEntry } from "./msa-modal";
import { revealWorkbenchFile } from "./molecular-workbench-navigation";
import {
  MSA_CONSENSUS_COMPARISON_NOTE,
  createMsaActionMenu,
  createMsaOverview,
  msaAgreement,
  msaBaseIdentityFraction,
  msaComparisonConsensus,
  msaConsensusComparisonRow,
  msaConservationIdentity,
  msaReferenceRows,
  msaRowBaseIdentity,
  renderMsaIdentityMatrixPanel,
  setMsaAlignmentTabHost,
  type MsaColorMode,
} from "./msa-result-overview";
import { buildMsaAlignmentSvg, renderMsaPdfVisuals } from "./msa-report-visuals";
import { buildMsaFrameChipStrip, type MsaTranslationFrame } from "./msa-translation-overlay";
import { saveMsaExportFile } from "./msa-export-file";
import { findUnusedVaultPath } from "../vault-names";

export const VIEW_TYPE_MSA_ALIGNMENT = "molbio-msa-alignment-view";
let nextAlignmentPanel = 0;

export interface MsaAlignmentViewState {
  /** Vault path of the report note. */
  report: string;
  /** FASTA identity, or a fingerprint of the exact block while its YAML is unreadable. */
  block: string;
  /** Ordinal among all saved MSA blocks; tracks in-place edits and older layouts. */
  index: number;
  /** Zero-based occurrence among blocks with this FASTA identity; absent in older layouts. */
  occurrence?: number;
  /** A removed block may share its previous occurrence with a surviving sibling. */
  missing?: string;
  /** First visible column, 1-based. */
  column: number;
}

interface SavedMsaBlock {
  body: string;
  identity: string;
  index: number;
}

/** Register the view and publish its opener to the dialog, saved blocks and the Workbench. */
export function registerMsaAlignmentView(plugin: Plugin): void {
  plugin.registerView(VIEW_TYPE_MSA_ALIGNMENT, (leaf: WorkspaceLeaf) => new MsaAlignmentView(leaf));
  const app = plugin.app;
  setMsaAlignmentTabHost({
    app,
    open: (file, blockBody) => openMsaAlignmentTab(app, file, blockBody),
    openPath: (path, blockBody) => {
      const file = app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) {
        notify.warn(`Report note not found: ${path}`);
        return;
      }
      void openMsaAlignmentTab(app, file, blockBody).catch((err) => notify.error("Open alignment tab", err));
    },
  });
  plugin.register(() => setMsaAlignmentTabHost(null));
}

/** A saved alignment's identity: its aligned FASTA, whitespace-normalised and hashed. */
export function msaBlockIdentity(body: string): string | null {
  let parsed: unknown;
  try {
    parsed = parseYaml(body);
  } catch {
    return null;
  }
  const fasta = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as { alignedFasta?: unknown }).alignedFasta
    : null;
  if (typeof fasta !== "string" || !fasta.trim()) return null;
  return blockFingerprint(fasta.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join("\n"));
}

function blockFingerprint(normalized: string): string {
  // Two 32-bit FNV-1a passes with different offsets: 64 bits plus the length.
  let a = 0x811c9dc5;
  let b = 0x050c5d1f;
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ code, 0x01000193) >>> 0;
  }
  return `${normalized.length.toString(36)}-${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`;
}

function savedMsaBlocks(source: string): SavedMsaBlock[] {
  return extractWorkbenchMsaBlockSlices(source)
    .filter((block) => block.kind === "molbio-msa")
    .map(({ body }, index) => ({ body, identity: msaBlockIdentity(body) ?? `invalid-${blockFingerprint(body)}`, index }));
}

function findSavedBlock(blocks: SavedMsaBlock[], identity: string, index: number, occurrence: number | null): SavedMsaBlock | null {
  // Older layouts saved an empty identity on parse errors. Never substitute a
  // valid sibling for that block. A fresh path-only request has no occurrence.
  if (!identity) {
    const block = blocks[index];
    if (occurrence !== null && !block?.identity.startsWith("invalid-")) return null;
    return block ?? null;
  }
  const matches = blocks.filter((block) => block.identity === identity);
  return (occurrence === null ? matches.find((block) => block.index === index) : matches[occurrence]) ?? null;
}

/**
 * Focus the tab that already shows this alignment, or open a new one. With no
 * block body, the tab shows the note's first saved alignment.
 */
export async function openMsaAlignmentTab(app: App, file: TFile, blockBody?: string): Promise<WorkspaceLeaf> {
  const workspace = app.workspace;
  const blocks = savedMsaBlocks(await app.vault.cachedRead(file));
  const identity = blockBody ? msaBlockIdentity(blockBody) : null;
  const normalizeBody = (body: string): string => body.replace(/\r\n/g, "\n").trim();
  const block = (blockBody ? blocks.find((candidate) => normalizeBody(candidate.body) === normalizeBody(blockBody)) : null)
    ?? blocks.find((candidate) => candidate.identity === identity)
    ?? (!blockBody ? blocks[0] : null);
  if (!block || block.identity.startsWith("invalid-")) throw new Error(`${file.basename} has no saved alignment. Save the report again.`);
  const occurrence = blocks.filter((candidate) => candidate.identity === block.identity && candidate.index < block.index).length;
  let existing: WorkspaceLeaf | undefined;
  for (const candidate of workspace.getLeavesOfType(VIEW_TYPE_MSA_ALIGNMENT)) {
    const state = candidate.getViewState().state as Partial<MsaAlignmentViewState> | undefined;
    if (!state || state.report !== file.path || state.block !== block.identity) continue;
    const stateOccurrence = state.occurrence ?? blocks.filter((entry) => entry.identity === state.block && entry.index < (state.index ?? 0)).length;
    if (stateOccurrence !== occurrence || (state.missing && state.missing !== blockFingerprint(block.body))) continue;
    if (candidate.view instanceof MsaAlignmentView && !(await candidate.view.recoverReport(block.body))) continue;
    existing = candidate;
    break;
  }
  const leaf = existing ?? workspace.getLeaf("tab");
  if (!existing) {
    const state: MsaAlignmentViewState = { report: file.path, block: block.identity, index: block.index, occurrence, column: 1 };
    await leaf.setViewState({ type: VIEW_TYPE_MSA_ALIGNMENT, active: true, state: { ...state } });
  }
  await workspace.revealLeaf(leaf);
  workspace.setActiveLeaf(leaf, { focus: true });
  return leaf;
}

export { savedConsensusThreshold } from "../plasmid/msa";

/** True when the saved alignment's tree was imported by the user rather than derived from the rows. */
export function savedTreeIsImported(saved: Pick<MsaBlockReviewModel, "treeSource" | "result">): boolean {
  return saved.treeSource === "imported" || saved.result.treeMetadata?.source === "imported";
}

interface SavedSourceRevision { path?: unknown; range?: { start?: unknown; end?: unknown } }

/**
 * The rows "Edit / Re-align…" starts from. Several regions of one plasmid share a vault path,
 * so each row finds its own revision, by the range in its name or its saved source, and
 * otherwise by its turn among the rows of that path, never by the first revision for the path.
 */
export function buildMsaReopenEntries(
  saved: Pick<MsaBlockReviewModel, "result" | "rowSources">,
  names: readonly string[],
  rowVaultPaths: readonly (string | null)[],
  sourceRevisions: unknown,
): MsaInitialEntry[] {
  const revList = (Array.isArray(sourceRevisions) ? sourceRevisions : []).filter((entry): entry is SavedSourceRevision => !!entry && typeof entry === "object");
  const rangeOf = (revision: SavedSourceRevision | undefined): { start: number; end: number } | undefined =>
    typeof revision?.range?.start === "number" && typeof revision.range.end === "number"
      ? { start: revision.range.start, end: revision.range.end } : undefined;
  const turnByPath = new Map<string, number>();
  return saved.result.aligned.map((row, index) => {
    let seq = row.sequence.replace(/[-.\s]/g, "");
    const src = saved.rowSources?.[index];
    if (src?.rotation && seq.length > 0) {
      const rot = ((src.rotation % seq.length) + seq.length) % seq.length;
      if (rot > 0) seq = seq.slice(seq.length - rot) + seq.slice(0, seq.length - rot);
    }
    if (src?.reverse && saved.result.alphabet !== "protein") {
      seq = reverseComplement(seq);
    }
    const vaultPath = rowVaultPaths[index] ?? undefined;
    let region: string | undefined;
    if (vaultPath) {
      const turn = turnByPath.get(vaultPath) ?? 0;
      turnByPath.set(vaultPath, turn + 1);
      const forPath = revList.filter((revision) => revision.path === vaultPath);
      const suffix = (names[index] ?? row.name).match(/\((\d+)(?:\.\.|[:-])(\d+)\)\s*$/);
      const range = (suffix ? rangeOf(forPath.find((revision) => rangeOf(revision)?.start === Number(suffix[1]) && rangeOf(revision)?.end === Number(suffix[2]))) : undefined)
        ?? src?.range
        ?? rangeOf(forPath[turn] ?? forPath[0]);
      if (range) region = `${range.start}..${range.end}`;
    }
    return {
      name: names[index] ?? row.name,
      sequence: seq,
      vaultPath,
      region,
      circular: src?.circular,
      // The strand the saved run used, so re-aligning keeps a row's reverse-complement choice.
      ...(src && saved.result.alphabet !== "protein" ? { orientation: src.reverse ? "reverse-complement" as const : "forward" as const } : {}),
    };
  });
}

export class MsaAlignmentView extends ItemView {
  private reportPath = "";
  private identity = "";
  private blockIndex = 0;
  private blockOccurrence: number | null = null;
  /** Last successfully displayed body, retained through missing/error states. */
  private blockBody: string | null = null;
  /** Last matched body, including a block that currently fails to parse. */
  private matchedBlockBody: string | null = null;
  private holdsBlock = false;
  private missing?: string;
  /** Identities of every saved block at the last read, in note order. */
  private knownIdentities: string[] = [];
  private grid: MsaCoordinateGrid | null = null;
  private pendingColumn: number | null = 1;
  private reportTitleEl: HTMLElement | null = null;
  private loadGeneration = 0;
  private savedColumn = 1;
  private sourceRevisions: unknown;
  /** The threshold the saved alignment's consensus was built with. */
  private consensusThreshold: MsaConsensusThreshold = "plurality";
  private sourceCheckGeneration = 0;
  private fontObserver: MutationObserver | null = null;

  constructor(leaf: WorkspaceLeaf) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_MSA_ALIGNMENT;
  }

  getDisplayText(): string {
    return this.reportBasename() ?? "Alignment";
  }

  getIcon(): string {
    return "align-start-horizontal";
  }

  getState(): Record<string, unknown> {
    const state: MsaAlignmentViewState = {
      report: this.reportPath,
      block: this.identity,
      index: this.blockIndex,
      ...(this.blockOccurrence === null ? {} : { occurrence: this.blockOccurrence }),
      ...(this.missing ? { missing: this.missing } : {}),
      column: this.currentColumn(),
    };
    return { ...state };
  }

  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const next = (state ?? {}) as Partial<MsaAlignmentViewState>;
    const report = typeof next.report === "string" ? next.report : "";
    const index = Number.isInteger(next.index) && (next.index as number) >= 0 ? next.index as number : 0;
    // A state update that changes only index explicitly chooses another block.
    const choosingIndex = report === this.reportPath && next.block === this.identity
      && index !== this.blockIndex && next.occurrence === this.blockOccurrence;
    const occurrence = !choosingIndex && Number.isInteger(next.occurrence) && (next.occurrence as number) >= 0 ? next.occurrence as number : null;
    const sameBlock = report === this.reportPath && next.block === this.identity
      && index === this.blockIndex && (occurrence === null || occurrence === this.blockOccurrence);
    this.reportPath = report;
    this.identity = typeof next.block === "string" ? next.block : "";
    this.blockIndex = index;
    this.pendingColumn = Number.isFinite(next.column) && (next.column as number) >= 1 ? Math.floor(next.column as number) : 1;
    if (!sameBlock) {
      this.loadGeneration++;
      this.blockOccurrence = occurrence;
      this.blockBody = null;
      this.matchedBlockBody = null;
      this.missing = !choosingIndex && typeof next.missing === "string" ? next.missing : undefined;
      this.holdsBlock = false;
      this.knownIdentities = [];
    }
    const generation = this.loadGeneration;
    await super.setState(state, result);
    if (generation !== this.loadGeneration) return;
    if (sameBlock && this.grid && this.blockBody !== null) {
      this.applyPendingColumn();
      return;
    }
    await this.loadReport(sameBlock);
  }

  /** A deleted block's sibling may now have the same FASTA occurrence. */
  async recoverReport(body: string): Promise<boolean> {
    if (this.grid) return true;
    const generation = this.loadGeneration;
    const report = this.reportPath;
    const occurrence = this.blockOccurrence;
    await this.loadReport(true);
    // A competing vault refresh may already have restored this very tab.
    if (generation + 1 !== this.loadGeneration) {
      return !!this.grid && report === this.reportPath && occurrence === this.blockOccurrence && this.matchedBlockBody === body;
    }
    return this.matchedBlockBody === body || this.matchedBlockBody === null;
  }

  // Vault events go in onload: a leaf restored or opened in a background
  // window can receive setState before Obsidian calls onOpen.
  onload(): void {
    this.contentEl.addClass("molbio-msa-tab");
    this.contentEl.tabIndex = 0;
    const navigateDifference = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey
        || (event.key !== "[" && event.key !== "]")) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable]:not([contenteditable='false']), .cm-editor")) return;
      if (!this.grid) return;
      this.grid.jumpToDifference(event.key === "]" ? 1 : -1);
      event.preventDefault();
      event.stopPropagation();
    };
    this.contentEl.addEventListener("keydown", navigateDifference);
    this.register(() => this.contentEl.removeEventListener("keydown", navigateDifference));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.onRename(file, oldPath)));
    this.registerEvent(this.app.vault.on("create", (file) => {
      if (!this.grid && file.path === this.reportPath) void this.loadReport(true);
    }));
    this.registerEvent(this.app.vault.on("delete", (file) => {
      if (file.path !== this.reportPath) { void this.refreshSourceWarnings(); return; }
      this.loadGeneration++;
      this.markMissing();
      this.renderMessage(`Report note not found: ${this.reportPath}`, false);
    }));
    this.registerEvent(this.app.vault.on("modify", (file) => {
      if (file.path === this.reportPath) void this.loadReport(true);
      else if (Array.isArray(this.sourceRevisions) && this.sourceRevisions.some((source) => source?.path === file.path)) void this.refreshSourceWarnings();
    }));
    const watchFont = () => {
      this.fontObserver?.disconnect();
      const doc = this.contentEl.ownerDocument;
      const Observer = doc.defaultView?.MutationObserver;
      if (!Observer) return;
      const update = () => this.grid?.setMetrics(resolveMsaFontMetrics(this.app));
      this.fontObserver = new Observer(update);
      const options = { attributes: true, attributeFilter: ["style"] };
      this.fontObserver.observe(doc.documentElement, options);
      // Display settings are published on the main window even after a tear-off.
      if (doc !== document) this.fontObserver.observe(document.documentElement, options);
      update();
    };
    watchFont();
    const offMigration = this.contentEl.onWindowMigrated?.(watchFont);
    this.register(() => {
      offMigration?.();
      this.fontObserver?.disconnect();
      this.fontObserver = null;
    });
  }

  async onOpen(): Promise<void> {
    // setState may already have rendered the alignment.
    if (this.contentEl.childElementCount > 0) return;
    this.contentEl.createDiv({ cls: "molbio-msa-tab-message", text: "Loading alignment…" });
  }

  async onClose(): Promise<void> {
    this.loadGeneration++;
    this.fontObserver?.disconnect();
    this.fontObserver = null;
    this.grid?.destroy();
    this.grid = null;
  }

  onResize(): void {
    if (!this.applyPendingColumn()) this.grid?.layout();
  }

  private reportBasename(): string | null {
    if (!this.reportPath) return null;
    const name = this.reportPath.slice(this.reportPath.lastIndexOf("/") + 1);
    return name.replace(/\.md$/i, "");
  }

  /** The last column the grid reported, not a live read, so teardown cannot reset it. */
  private currentColumn(): number {
    return this.pendingColumn ?? this.savedColumn;
  }

  /** Scroll to a restored column once the grid has a width. */
  private applyPendingColumn(): boolean {
    const grid = this.grid;
    if (!grid || this.blockBody === null || this.pendingColumn === null || grid.viewport.clientWidth === 0) return false;
    const column = this.pendingColumn;
    this.pendingColumn = null;
    grid.scrollToColumn(column - 1);
    return true;
  }

  private onRename(file: TAbstractFile, oldPath: string): void {
    if (!this.grid && file.path === this.reportPath && oldPath !== this.reportPath) {
      void this.loadReport(true);
      return;
    }
    if (oldPath !== this.reportPath) { void this.refreshSourceWarnings(); return; }
    this.reportPath = file.path;
    this.reportTitleEl?.setText(this.reportBasename() ?? "Alignment");
    (this.leaf as unknown as { updateHeader?: () => void }).updateHeader?.();
    this.app.workspace.requestSaveLayout();
  }

  private markMissing(): void {
    this.holdsBlock = false;
    if (!this.missing && this.matchedBlockBody !== null) {
      this.missing = blockFingerprint(this.matchedBlockBody);
      this.app.workspace.requestSaveLayout();
    }
  }

  private async loadReport(fromModify: boolean): Promise<void> {
    const generation = ++this.loadGeneration;
    const file = this.app.vault.getAbstractFileByPath(this.reportPath);
    if (!(file instanceof TFile)) {
      this.markMissing();
      this.renderMessage(`Report note not found: ${this.reportPath || "no report named"}`, false);
      return;
    }
    let source: string;
    try {
      source = fromModify ? await this.app.vault.read(file) : await this.app.vault.cachedRead(file);
    } catch (err) {
      if (generation === this.loadGeneration) {
        this.renderMessage(`Could not read ${file.path}: ${err instanceof Error ? err.message : String(err)}`, true);
      }
      return;
    }
    if (generation !== this.loadGeneration) return;

    const blocks = savedMsaBlocks(source);
    let block: SavedMsaBlock | null = null;
    const canFollowEdit = fromModify && this.holdsBlock && this.knownIdentities.length === blocks.length;
    if (canFollowEdit) {
      // The shown block was edited in place when it is the only one that changed.
      const changed = blocks.filter((candidate, idx) => candidate.identity !== this.knownIdentities[idx]);
      if (changed.length === 1 && changed[0].index === this.blockIndex) block = changed[0];
    }
    // An unchanged body can move when another block is inserted or removed.
    if (!block && fromModify && this.matchedBlockBody !== null) {
      const unchanged = blocks.filter((candidate) => candidate.body === this.matchedBlockBody);
      block = unchanged.find((candidate) => candidate.index === this.blockIndex)
        ?? (unchanged.length === 1 ? unchanged[0] : null);
    }
    // Title/settings edits keep the FASTA identity and position when the count is stable.
    if (!block && canFollowEdit && blocks[this.blockIndex]?.identity === this.identity) {
      block = blocks[this.blockIndex];
    }
    // A vault event can win the race with the initial read. Once a body has
    // matched, its disappearance must not select a sibling by occurrence.
    if (this.matchedBlockBody === null) {
      block = findSavedBlock(blocks, this.identity, this.blockIndex, this.blockOccurrence);
      if (this.missing && (!block || blockFingerprint(block.body) !== this.missing)) {
        const exact = blocks.filter(candidate => blockFingerprint(candidate.body) === this.missing);
        block = exact.length === 1 ? exact[0] : null;
      }
    }
    this.knownIdentities = blocks.map((candidate) => candidate.identity);
    if (!block) {
      this.markMissing();
      this.renderMessage(`The alignment this tab showed is no longer in ${file.basename}.`, true);
      return;
    }
    this.matchedBlockBody = block.body;
    const occurrence = blocks.filter((candidate) => candidate.identity === block.identity && candidate.index < block.index).length;
    this.holdsBlock = true;
    const stateChanged = this.missing || block.identity !== this.identity || block.index !== this.blockIndex || occurrence !== this.blockOccurrence;
    this.missing = undefined;
    this.identity = block.identity;
    this.blockIndex = block.index;
    this.blockOccurrence = occurrence;
    if (stateChanged) this.app.workspace.requestSaveLayout();
    if (block.body === this.blockBody && this.grid) return;

    const parsed = parseMsaBlockReviewModel(block.body);
    if (!parsed.ok) {
      this.renderMessage(`This alignment cannot be shown: ${parsed.error}`, true);
      return;
    }
    if (this.grid && this.pendingColumn === null) this.pendingColumn = this.grid.firstVisibleColumn() + 1;
    this.blockBody = block.body;
    const { result, inputAdjustments, displayNames, sourceRevisions, consensusThreshold } = parsed.model;
    this.sourceRevisions = sourceRevisions;
    this.consensusThreshold = consensusThreshold ?? "plurality";
    this.render(file, parsed.model, msaDisplayNames(result.aligned, inputAdjustments, displayNames),
      name => msaNameEvidence(name, inputAdjustments, displayNames));
    await this.refreshSourceWarnings();
  }

  private async refreshSourceWarnings(): Promise<void> {
    const host = this.contentEl.querySelector<HTMLElement>(".molbio-msa-source-warnings");
    if (!host) return;
    const generation = ++this.sourceCheckGeneration;
    const load = this.loadGeneration;
    const warnings = await msaSourceRevisionWarnings(this.app.vault, this.sourceRevisions);
    if (generation !== this.sourceCheckGeneration || load !== this.loadGeneration || !this.contentEl.contains(host)) return;
    host.empty();
    for (const warning of warnings) host.createDiv({ cls: "molbio-export-warning molbio-export-warning--warning", text: warning });
  }

  private render(file: TFile, saved: MsaBlockReviewModel, names: readonly string[], nameEvidence?: (name: string) => string): void {
    this.grid?.destroy();
    this.grid = null;
    const el = this.contentEl;
    el.empty();
    el.addClass("molbio-msa-tab");
    // Rows show the dialog's names; exports keep the saved IDs.
    const displayNames = new Map(saved.result.aligned.map((row, index) => [row.name, names[index]]));
    const aligned = saved.result.aligned.map((row, index) => {
      const source = saved.rowSources?.[index];
      return { ...row, name: names[index],
        ...(source?.circular ? { circular: true } : {}),
        ...(source?.reverse ? { orientation: "reverse-complement" as const } : {}),
        ...(source?.rotation ? { rotation: source.rotation } : {}) };
    });
    const model = { ...saved, result: { ...saved.result,
      ...(saved.result.directComparisons ? { directComparisons: saved.result.directComparisons.map(row => ({ ...row,
        name: displayNames.get(row.name) ?? row.name, reference: displayNames.get(row.reference) ?? row.reference })) } : {}), aligned } };
    const { result } = model;
    const length = result.consensus.length;

    el.createDiv({ cls: "molbio-msa-source-warnings", attr: { role: "status" } });
    const toolbar = el.createDiv({ cls: "molbio-msa-tab-toolbar" });
    const header = toolbar.createDiv({ cls: "molbio-msa-tab-header" });
    const heading = header.createDiv({ cls: "molbio-msa-tab-heading" });
    this.reportTitleEl = heading.createDiv({
      cls: "molbio-msa-tab-title",
      text: file.basename,
      attr: { title: model.title },
    });
    heading.createSpan({
      cls: "molbio-msa-tab-summary",
      // The dialog's and the PDF's agreement (MSA2): rows that cover different
      // spans get no "identical columns" figure, which reads 0% for an insert
      // against its parent with no substitution.
      text: `${countLabel(result.aligned.length, "sequence", "sequences")} · ${countLabel(length, "column", "columns")} · ${msaAgreement(result).text}`
        + (msaComparisonConsensus(result) === undefined ? "" : ` · ${MSA_CONSENSUS_COMPARISON_NOTE}`),
    });

    const actions = toolbar.createDiv({ cls: "molbio-msa-tab-actions" });
    const button = (text: string, icon: string, hint: string, onClick: () => void, parent = actions): HTMLButtonElement => {
      const btn = parent.createEl("button", { cls: "molbio-msa-tab-button", attr: { type: "button", "aria-label": hint } });
      setIcon(btn.createSpan({ cls: "molbio-msa-tab-button-icon" }), icon);
      if (text) btn.createSpan({ text });
      btn.dataset.passiveHint = hint;
      btn.addEventListener("click", onClick);
      return btn;
    };
    button("Open report note", "file-text", "Open report note", () => this.openReportNote(file.path), header);
    const differences = actions.createDiv({ cls: "molbio-msa-tab-differences" });
    differences.createSpan({ text: "Differences" });
    button("", "chevron-left", "Previous difference ([)", () => this.grid?.jumpToDifference(-1), differences);
    button("", "chevron-right", "Next difference (])", () => this.grid?.jumpToDifference(1), differences);

    // Keep optional controls inline so they cannot cover the rows being inspected.
    let closeExpanded: (() => void) | undefined;
    const disclosure = (label: string, icon: string, prepare?: () => void) => {
      const panel = toolbar.createDiv({ cls: "molbio-msa-tab-tools", attr: { role: "group", "aria-label": label } });
      panel.id = `molbio-msa-tools-${++nextAlignmentPanel}`;
      panel.hidden = true;
      const close = () => {
        panel.hidden = true;
        toggle.setAttribute("aria-expanded", "false");
        closeExpanded = undefined;
      };
      const open = () => {
        if (!panel.hidden) return;
        closeExpanded?.();
        closeExpanded = close;
        panel.hidden = false;
        toggle.setAttribute("aria-expanded", "true");
        panel.querySelector<HTMLElement>("input, select")?.focus({ preventScroll: true });
      };
      const toggle = button(label, icon, label, () => {
        if (!panel.hidden) return close();
        prepare?.();
        open();
      });
      toggle.setAttribute("aria-controls", panel.id);
      toggle.setAttribute("aria-expanded", "false");
      panel.addEventListener("keydown", event => {
        if (event.key !== "Escape" || event.isComposing || panel.hidden) return;
        event.preventDefault();
        event.stopPropagation();
        close();
        toggle.focus({ preventScroll: true });
      });
      return { panel, open, close };
    };
    const findTools = disclosure("Find", "search");
    const { panel: position } = disclosure("Go to", "locate");
    const readPosition = (input: HTMLInputElement): number | null => {
      // Check the digits before conversion so a tiny fraction cannot round to an integer.
      if (!/^\d+$/.test(input.value)) return null;
      const value = Number(input.value);
      return Number.isSafeInteger(value) && value > 0 ? value : null;
    };
    const columnGroup = position.createDiv({ cls: "molbio-msa-tab-position" });
    const goTo = columnGroup.createEl("label", { cls: "molbio-msa-tab-goto" });
    goTo.createSpan({ text: "Go to column" });
    const goToInput = goTo.createEl("input", {
      cls: "molbio-msa-tab-goto-input",
      attr: { type: "number", min: "1", max: String(length), inputmode: "numeric", placeholder: "1" },
    });
    const runGoToColumn = (): void => {
      const column = readPosition(goToInput);
      if (column === null || column > length) {
        notify.warn(`Enter a column from 1 to ${length.toLocaleString()}.`);
        return;
      }
      this.grid?.goToColumn(column - 1);
      this.grid?.viewport.focus({ preventScroll: true });
    };
    goToInput.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      runGoToColumn();
    });
    const goColBtn = columnGroup.createEl("button", {
      cls: "molbio-msa-tab-button molbio-msa-tab-goto-btn",
      text: "Go",
      attr: { type: "button", "aria-label": "Go to column" },
    });
    goColBtn.addEventListener("click", runGoToColumn);

    // Scientists type base numbers: go to a row's base, numbered as its source.
    const word = result.alphabet === "protein" ? "residue" : "base";
    const baseGroup = position.createDiv({ cls: "molbio-msa-tab-position" });
    const goToBase = baseGroup.createEl("label", { cls: "molbio-msa-tab-goto" });
    goToBase.createSpan({ text: `Go to ${word}` });
    const baseInput = goToBase.createEl("input", {
      cls: "molbio-msa-tab-goto-input",
      attr: { type: "number", min: "1", inputmode: "numeric", placeholder: "1" },
    });
    const baseRow = baseGroup.createEl("select", { cls: "molbio-msa-tab-goto-row", attr: { "aria-label": `Sequence for Go to ${word}` } });
    result.aligned.forEach((row, index) => baseRow.createEl("option", { text: row.name, attr: { value: String(index) } }));
    const runGoToBase = (): void => {
      const index = baseRow.selectedIndex;
      const name = result.aligned[index]?.name ?? "";
      const base = readPosition(baseInput);
      if (base === null || !this.grid?.goToBase(index, base)) {
        notify.warn(`Enter a ${word} number that ${name} has in this alignment.`);
        return;
      }
      this.grid.viewport.focus({ preventScroll: true });
    };
    baseInput.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      runGoToBase();
    });
    const goBaseBtn = baseGroup.createEl("button", {
      cls: "molbio-msa-tab-button molbio-msa-tab-goto-btn",
      text: "Go",
      attr: { type: "button", "aria-label": `Go to ${word}` },
    });
    goBaseBtn.addEventListener("click", runGoToBase);

    const rowVaultPaths = resolveMsaRowVaultPaths(this.app, aligned, this.sourceRevisions);
    const hasReference = msaComparisonConsensus(result) === undefined && result.aligned.length > 0;

    // Display controls: Color mode, Match dots, Reference coordinate ruler.
    const { panel: viewOpts } = disclosure("Display", "sliders-horizontal");
    viewOpts.classList.add("molbio-msa-view-options");
    const colorLabel = viewOpts.createEl("label", { cls: "molbio-msa-color-mode-label" });
    colorLabel.createSpan({ text: "Color" });
    const colorSelect = colorLabel.createEl("select", {
      cls: "molbio-msa-color-mode-select",
      attr: { "aria-label": "Alignment color scheme" },
    });
    colorSelect.createEl("option", { value: "mismatches", text: "Mismatches" });
    colorSelect.createEl("option", {
      value: "residues",
      text: result.alphabet === "protein" ? "ClustalX" : "Nucleotide",
    });
    colorSelect.createEl("option", { value: "conservation", text: "Conservation" });
    colorSelect.addEventListener("change", () => this.grid?.setColorMode(colorSelect.value as MsaColorMode));

    const dotsLabel = viewOpts.createEl("label", { cls: "molbio-msa-dots-toggle" });
    const dotsCheckbox = dotsLabel.createEl("input", { attr: { type: "checkbox" } });
    dotsLabel.createSpan({ text: "Matches as dots" });
    dotsCheckbox.addEventListener("change", () => this.grid?.setShowMatchDots(dotsCheckbox.checked));

    if (hasReference) {
      const refRulerLabel = viewOpts.createEl("label", { cls: "molbio-msa-dots-toggle" });
      const refRulerCheckbox = refRulerLabel.createEl("input", { attr: { type: "checkbox" } });
      refRulerLabel.createSpan({ text: "Reference ruler" });
      refRulerCheckbox.addEventListener("change", () => this.grid?.setShowReferenceRuler(refRulerCheckbox.checked));
    }

    let onShowTranslation: ((row: number, range: MsaDisplayRange) => void) | undefined;
    let onSelectionChange: ((row: number | null, range: MsaDisplayRange | null) => void) | undefined;
    if (result.alphabet !== "protein") {
      const { panel, open, close } = disclosure("Translation", "languages", () => {
        if (frame !== "off") return;
        const active = this.grid?.rowSelection();
        if (!active) { resetRange(); return; }
        row.value = String(active.row);
        range = active.range;
        update();
      });
      panel.classList.add("molbio-msa-tab-translation-controls");
      let frame: MsaTranslationFrame = "off";
      let range: MsaDisplayRange | undefined;
      const label = panel.createEl("label", { cls: "molbio-msa-color-mode-label" });
      label.createSpan({ text: "Row" });
      const row = label.createEl("select", {
        cls: "molbio-msa-color-mode-select",
        attr: { "aria-label": "Sequence to translate" },
      });
      row.createEl("option", { attr: { value: "-1" }, text: "Consensus" });
      result.aligned.forEach((item, idx) => row.createEl("option", { attr: { value: String(idx) }, text: item.name }));
      const strip = buildMsaFrameChipStrip(el.ownerDocument, frame, next => {
        frame = next;
        update();
      });
      strip.querySelector(".molbio-msa-translation-frame-label")?.setText("Frame");
      panel.appendChild(strip);
      const scope = panel.createDiv({ cls: "molbio-msa-tab-scope" });
      const caption = scope.createSpan();
      caption.dataset.passiveHint = "The frame stays relative to the whole row. Only complete codons within the selection are shown.";
      const whole = scope.createEl("button", { text: "Show full row", attr: { type: "button" } });
      const update = () => {
        this.grid?.setTranslation(frame, Number(row.value), range);
        whole.hidden = !range;
        caption.textContent = range
          ? `Columns ${range.start + 1}–${range.end + 1}`
          : "Whole row";
      };
      const resetRange = () => { range = undefined; update(); };
      row.addEventListener("change", update);
      // A fresh gesture owns the range, even when the controls are collapsed.
      // Keep a whole-row display until a row is explicitly selected again.
      onSelectionChange = (index, selection) => {
        if (!selection || index === null) {
          if (!range) return;
          range = undefined;
          if (frame !== "off") strip.querySelector<HTMLButtonElement>('[data-frame="off"]')?.click();
          else update();
          return;
        }
        if (frame === "off" && panel.hidden) return;
        row.value = String(index);
        range = selection;
        update();
      };
      whole.addEventListener("click", () => {
        resetRange();
        row.focus({ preventScroll: true });
      });
      onShowTranslation = (index, selection) => {
        if (frame !== "off" && Number(row.value) === index && range?.start === selection.start && range.end === selection.end) {
          strip.querySelector<HTMLButtonElement>('[data-frame="off"]')?.click();
          if (!panel.hidden) close();
          this.grid?.viewport.focus({ preventScroll: true });
          return;
        }
        range = selection;
        row.value = String(index);
        open();
        if (frame === "off") strip.querySelector<HTMLButtonElement>('[data-frame="1"]')?.click();
        else update();
        panel.scrollIntoView?.({ block: "nearest" });
      };
      update();
    }

    // Reopen the saved alignment in MsaModal pre-populated for editing / re-aligning.
    button("Edit / Re-align…", "pencil", "Edit inputs or re-align in the MSA dialog", () => {
      void this.reopenForEdit(saved, names, rowVaultPaths);
    });

    // The saved IDs may hide the original display name; screen both before exporting.
    const rows = (privacy: StandaloneExportPrivacy) =>
      msaSerializedArtifacts({ aligned: saved.result.aligned, guideTree: "" }, privacy, names, nameEvidence).rows;
    const exportPath = (extension: string): string =>
      findUnusedVaultPath(this.app, file.path.replace(/\.md$/i, "") + `.${extension}`);
    const runCopy = (label: string, content: (privacy: StandaloneExportPrivacy) => string): void => {
      copyStandaloneExport(this.app, content, [file.path])
        .then(() => notify.copied(label))
        .catch(error => { if (!(error instanceof StandaloneExportCancelled)) notify.error("Copy alignment", error); });
    };

    // Copy and save use the same formatter, evaluated after privacy review.
    type Format = (privacy: StandaloneExportPrivacy) => string;
    const fasta: Format = privacy => formatAlignedFasta(rows(privacy));
    const aln: Format = privacy => formatClustalAln(rows(privacy), result.conservation, result.alphabet);
    const stockholm: Format = privacy => formatStockholm(rows(privacy), result.conservation, result.alphabet);
    const phylip: Format = privacy => formatPhylip(rows(privacy));
    const nexus: Format = privacy => formatNexus(rows(privacy), result.alphabet, result.guideTree);
    const copyItem = (label: string, format: Format, description = label) => ({
      label: `Copy ${label}`,
      onClick: () => runCopy(description, format),
    });
    const copyItems = [
      copyItem("aligned FASTA", fasta),
      copyItem("consensus", privacy => {
        const consensusSeq = privacy.matches(result.consensus.replace(/-/g, "")) ? "" : result.consensus;
        return `>${privacy.label(model.title)} consensus\n${consensusSeq}\n`;
      }),
      copyItem(".aln", aln),
      copyItem("Stockholm (.sto)", stockholm, "Stockholm"),
      copyItem("PHYLIP (.phy)", phylip, "PHYLIP"),
      copyItem("Nexus (.nex)", nexus, "Nexus"),
      ...(result.guideTree?.trim() ? [copyItem("Newick", privacy =>
        msaSerializedArtifacts({ aligned: saved.result.aligned, guideTree: result.guideTree }, privacy, names, nameEvidence).newick, "Newick tree")] : []),
    ];
    const menus = actions.createDiv({ cls: "molbio-msa-tab-menus" });
    const menuOptions = { summaryCls: "molbio-msa-tab-button molbio-msa-action-menu-trigger" };
    createMsaActionMenu(menus, "Copy ▾", copyItems, menuOptions);

    const exportItem = (label: string, extension: string, format: Format, description = label) => ({
      label: `Export ${label}`,
      onClick: (button: HTMLButtonElement) => {
        void saveMsaExportFile(this.app, description, exportPath(extension), format, [file.path], false, { button, report: file });
      },
    });
    const exportItems = [
      exportItem("aligned FASTA", "aligned.fasta", fasta),
      exportItem(".aln", "aln", aln, "ClustalW .aln"),
      exportItem("Stockholm (.sto)", "sto", stockholm, "Stockholm .sto"),
      exportItem("PHYLIP (.phy)", "phy", phylip, "PHYLIP .phy"),
      exportItem("Nexus (.nex)", "nex", nexus, "Nexus .nex"),
      exportItem("SVG", "svg", privacy => buildMsaAlignmentSvg(rows(privacy), { alphabet: result.alphabet }) ?? "", "alignment SVG"),
      {
        label: "Export PDF",
        onClick: (btn: HTMLButtonElement) => {
          void this.exportPdf(file, saved, model, names, nameEvidence, btn);
        },
      },
    ];
    createMsaActionMenu(menus, "Export ▾", exportItems, menuOptions);

    const overview = createMsaOverview(
      el.ownerDocument,
      result.aligned,
      (column) => this.grid?.scrollToColumn(column),
      result.alphabet,
      { windowColumns: 100, perRow: true, consensus: msaComparisonConsensus(result) },
    );

    const metrics = resolveMsaFontMetrics(this.app);
    let lastColumn = -1;
    this.grid = renderMsaCoordinateGrid(el, model, {
      app: this.app,
      copyExport: msaSelectionCopy(this.app, file, saved, names),
      cellPx: metrics.cellPx,
      fontSizePx: metrics.fontSizePx,
      windowed: true,
      rowVaultPaths,
      findTools,
      onShowTranslation,
      onSelectionChange,
      onViewport: (first, visible) => {
        if (this.applyPendingColumn()) return;
        overview.dispatchEvent(new CustomEvent("msa-column-visible", { detail: first }));
        overview.dispatchEvent(new CustomEvent("msa-window-columns", { detail: visible }));
        if (first === lastColumn || this.pendingColumn !== null) return;
        lastColumn = first;
        this.savedColumn = first + 1;
        this.app.workspace.requestSaveLayout();
      },
    });
    // Keep selection actions next to the rows they affect.
    const overviewEl = el.ownerDocument.createElement("div");
    overviewEl.className = "molbio-msa-tab-overview";
    overviewEl.appendChild(overview);
    this.grid.root.appendChild(overviewEl);
    this.applyPendingColumn();

    // Secondary inspection panels follow the overview.
    const panels = el.createDiv({ cls: "molbio-msa-tab-panels" });

    if (result.guideTree?.trim()) {
      const treeDetails = panels.createEl("details", { cls: "molbio-msa-collapsible-panel" });
      treeDetails.createEl("summary", { text: "Guide tree" });
      const treeBody = treeDetails.createDiv({ cls: "molbio-msa-collapsible-body" });
      const treeBar = treeBody.createDiv({ cls: "molbio-msa-tree-actions" });
      const copyNewickBtn = treeBar.createEl("button", {
        cls: "molbio-msa-tab-button",
        text: "Copy Newick",
        attr: { type: "button" },
      });
      copyNewickBtn.addEventListener("click", () => {
        runCopy("Newick tree", privacy => msaSerializedArtifacts({ aligned: saved.result.aligned, guideTree: result.guideTree }, privacy, names, nameEvidence).newick);
      });
      const compareBtn = treeBar.createEl("button", {
        cls: "molbio-msa-tab-button",
        text: "Compare trees",
        attr: { type: "button" },
      });
      compareBtn.addEventListener("click", () => {
        void import("./msa-tree-compare-modal").then(({ MsaTreeCompareModal }) => {
          new MsaTreeCompareModal(this.app, {
            preloadedTreeA: {
              path: file.path,
              title: model.title || file.basename,
              newick: result.guideTree,
              source: saved.treeSource || "guide",
              sourceNotePaths: [file.path],
            },
          }).open();
        }).catch((err) => notify.error("Compare trees", err));
      });
      const treeCanvas = treeBody.createDiv({ cls: "molbio-msa-tree-canvas" });
      let treeRendered = false;
      treeDetails.addEventListener("toggle", () => {
        if (!treeDetails.open || treeRendered) return;
        treeRendered = true;
        try {
          const parsedTree = renameTreeLeavesForDisplay(parseNewick(result.guideTree), displayNames);
          treeCanvas.appendChild(renderCladogram(parsedTree, { width: 640, leafHeight: 30, title: `${model.title} guide tree` }));
        } catch (err) {
          treeCanvas.createDiv({
            cls: "molbio-seq-error",
            text: `Could not render guide tree: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      });
    }

    const logoDetails = panels.createEl("details", { cls: "molbio-msa-collapsible-panel" });
    logoDetails.createEl("summary", { text: "Sequence logo" });
    const logoBody = logoDetails.createDiv({ cls: "molbio-msa-collapsible-body" });
    let logoRendered = false;
    logoDetails.addEventListener("toggle", () => {
      if (!logoDetails.open || logoRendered) return;
      logoRendered = true;
      const logo = computeLogoColumns(result.aligned.map((row) => row.sequence), {
        alphabet: result.alphabet === "protein" ? "protein" : "auto",
      });
      logoBody.appendChild(renderLogo(logo, { columnWidth: 14, height: 110 }));
    });

    if (result.aligned.length >= 2) {
      const identityMatrix = computeMsaPairwiseIdentityMatrix(result.aligned, result.alphabet);
      const matrixCsv = (privacy: StandaloneExportPrivacy): string => {
        const m = computeMsaPairwiseIdentityMatrix(rows(privacy), result.alphabet);
        return formatMsaIdentityMatrixCsv(m.names, m.identities);
      };
      renderMsaIdentityMatrixPanel(panels, identityMatrix, {
        onCopyCsv: () => {
          copyStandaloneExport(this.app, matrixCsv, [file.path])
            .then(() => notify.copied("identity matrix CSV"))
            .catch((error) => { if (!(error instanceof StandaloneExportCancelled)) notify.error("Copy identity matrix", error); });
        },
        onExportCsv: (btn) => {
          void saveMsaExportFile(
            this.app,
            "identity matrix CSV",
            exportPath("identity.csv"),
            matrixCsv,
            [file.path],
            false,
            { button: btn, report: file },
          );
        },
      });
    }
  }

  private async reopenForEdit(
    saved: MsaBlockReviewModel,
    names: readonly string[],
    rowVaultPaths: readonly (string | null)[],
  ): Promise<void> {
    try {
      const { MsaModal } = await import("./msa-modal");
      const plugin = getMolBioPlugin<{ alignmentClient?: unknown; settings?: { alignmentChunkSize?: number } }>(
        (this.app as App & { plugins?: { plugins?: Record<string, { alignmentClient?: unknown; settings?: { alignmentChunkSize?: number } }> } }).plugins?.plugins,
      );
      const initialEntries = buildMsaReopenEntries(saved, names, rowVaultPaths, this.sourceRevisions);
      new MsaModal({
        app: this.app,
        alignmentClient: plugin?.alignmentClient as never,
        chunkSize: plugin?.settings?.alignmentChunkSize,
        initialEntries,
        initialAlphabet: saved.result.alphabet,
        initialNoReference: msaComparisonConsensus(saved.result) !== undefined,
        // Only a tree the user imported is input. A tree derived from the saved rows would
        // pin the re-alignment to the tree of the alignment it is meant to replace.
        initialGuideTree: savedTreeIsImported(saved) ? saved.result.guideTree || undefined : undefined,
        initialConsensusThreshold: this.consensusThreshold,
      }).open();
    } catch (err) {
      notify.error("Edit / Re-align", err);
    }
  }

  private async exportPdf(
    file: TFile,
    saved: MsaBlockReviewModel,
    model: MsaBlockReviewModel,
    names: readonly string[],
    nameEvidence: ((name: string) => string) | undefined,
    btn: HTMLButtonElement,
  ): Promise<void> {
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      const { result } = model;
      const privacy = await prepareStandaloneExport(this.app, [file.path], false);
      const comparisonConsensus = msaComparisonConsensus(result);
      const rowStats = msaReferenceRows(result.aligned, result.alphabet, comparisonConsensus);
      const comparator = comparisonConsensus === undefined ? result.aligned[0] : msaConsensusComparisonRow(result.aligned, comparisonConsensus);
      const agreement = msaAgreement(result, rowStats);
      const serialized = msaSerializedArtifacts(
        { aligned: saved.result.aligned, guideTree: result.guideTree },
        privacy,
        names,
        nameEvidence,
      );
      const keptRows = serialized.rows;
      const consensus = privacy.matches(result.consensus.replace(/-/g, "")) ? "" : result.consensus;
      const visuals = await renderMsaPdfVisuals({
        aligned: keptRows,
        guideTree: serialized.newick || "",
        alphabet: result.alphabet,
      });
      const pdfBytes = buildMsaPdf({
        title: privacy.label(model.title),
        backendLabel: privacy.label(saved.backend || "Saved alignment"),
        alphabet: result.alphabet,
        sequenceCount: keptRows.length,
        alignmentLength: result.consensus.length,
        identity: result.identity,
        ambiguousPositions: result.ambiguousPositions ?? 0,
        hasConservationEvidence: msaConservationIdentity(result) !== null,
        agreement: agreement.conserved ? undefined : privacy.label(agreement.text),
        displayNames: keptRows.map((row) => row.name),
        aligned: keptRows,
        consensus,
        rowIdentity: {
          comparedWith: comparisonConsensus === undefined ? privacy.label(result.aligned[0]?.name ?? "the reference") : "consensus",
          rows: keptRows.map((row, idx) => {
            const id = msaRowBaseIdentity(row.sequence, comparator?.sequence ?? "", result.alphabet);
            return {
              identity: id.compared ? msaBaseIdentityFraction(id) : null,
              ambiguousPositions: rowStats[idx]?.ambiguousPositions ?? 0,
            };
          }),
        },
        guideTree: serialized.newick || undefined,
        gridPng: visuals.gridPng,
        treePng: visuals.treePng,
        logoPng: visuals.logoPng,
      });
      const pdfPath = findUnusedVaultPath(this.app, file.path.replace(/\.md$/i, "") + ".pdf");
      const ab = pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength) as ArrayBuffer;
      await privacy.assertCurrent();
      await writeWithPrivateOwnership(this.app, { privacy, sourcePaths: [file.path] }, { path: pdfPath, content: ab });
      notify.ok(`Exported PDF to ${pdfPath}`);
    } catch (error) {
      if (!(error instanceof StandaloneExportCancelled)) notify.error("Export PDF", error);
    } finally {
      btn.disabled = false;
    }
  }

  private renderMessage(text: string, offerReport: boolean): void {
    this.pendingColumn = this.currentColumn();
    this.grid?.destroy();
    this.grid = null;
    this.reportTitleEl = null;
    const el = this.contentEl;
    el.empty();
    el.addClass("molbio-msa-tab");
    const box = el.createDiv({ cls: "molbio-msa-tab-message", attr: { role: "status" } });
    box.createEl("p", { text });
    const actions = box.createDiv({ cls: "molbio-msa-tab-actions" });
    if (offerReport) {
      actions.createEl("button", { cls: "molbio-msa-tab-button", text: "Open report note", attr: { type: "button" } })
        .addEventListener("click", () => this.openReportNote());
    }
    actions.createEl("button", { cls: "molbio-msa-tab-button", text: "Close", attr: { type: "button" } })
      .addEventListener("click", () => this.leaf.detach());
  }

  private openReportNote(path = this.reportPath): void {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      notify.warn(`Report note not found: ${path}`);
      return;
    }
    void revealWorkbenchFile(this.app, file).catch((err) => notify.error("Open report note", err));
  }
}
