import { formatAmbiguousPositions } from "../plasmid/msa-conservation";
import { App, Menu, TFile, setIcon, type MarkdownPostProcessorContext } from "obsidian";
import { countLabel } from "../util/i18n";
import { findReverseVerificationLinks } from "../connections-vault-facts";
import {
  formatMsaAlphabetLabel,
  msaDisplayNames,
  type MsaAlphabet,
} from "../plasmid/msa";
import { msaSourceRevisionWarnings } from "../plasmid/msa-source-revisions";
import { renderCodeblockError } from "../plasmid/render";
import { computeLogoColumns, renderLogo } from "../plasmid/logo-render";
import { parseNewick, renderCladogram, type TreeNode } from "../plasmid/phylo-render";
import {
  isAlignmentAbort,
  type SmithWatermanWorkerLike,
} from "../plasmid/alignment-worker-client";
import type { SangerMSADocument, SangerRead } from "../plasmid/sanger-msa";
import { captureSangerSourceRevision, type SangerSourceRevision } from "../plasmid/sanger-source-revision";
import { readVerificationsList, readMsaVerificationSnapshot } from "../vault-metadata";
import { getMolBioPlugin } from "../plugin-id";
import { copyStandaloneExport } from "../standalone-export-privacy";
import { parseMsaBlockReviewModel, type MsaBlockReviewModel } from "./msa-block-review-model";
import { renderSangerBlock } from "./sanger-block-view";
import { mountSangerMsaViewer, openSangerMsaBuilder, type SangerMsaPrebuiltDocument } from "./sanger-msa";
import { alignAllReadsAsync } from "./sanger-msa/sanger-msa-aligner";
import { buildAlignedCells, displayBaseForQuality, formatIdentityPct, qualityClass } from "./sanger-msa/sanger-msa-layout";
import { buildSangerMSADocument, computeSangerDocumentConsensus } from "./sanger-msa/sanger-msa-document";
import { openMolecularWorkbenchFile, resolveWorkbenchLeaf, revealWorkbenchFile } from "./molecular-workbench-navigation";
import {
  extractWorkbenchMsaBlockSlices,
  type WorkbenchMsaBlockKind,
} from "./molecular-workbench-msa-block-parser";
import {
  estimateMsaDomCells,
  workbenchMsaOverviewWithinBudget,
} from "./msa-render-budget";
import {
  createMsaOverview,
  formatMsaPercent,
  formatMsaReferenceDifferences,
  formatMsaRowIdentity,
  formatMsaUncomparedOverhang,
  msaAgreement,
  msaAlignmentTabHost,
  msaComparedSpan,
  msaComparisonConsensus,
  msaConsensusComparisonRow,
  msaConservationIdentity,
  msaReferenceRows,
  msaResidueColorClass,
  msaResidueSpan,
  msaResiduesThrough,
  msaRowBaseIdentity,
  msaSourceResidueNumber,
  type MsaColorMode,
} from "./msa-result-overview";
import { msaCompareResidues } from "../plasmid/msa-conservation";
import { notify } from "../util/notify";
import { bindMsaFindShortcut, createMsaFind, paintMsaFindHit } from "./msa-find";
import {
  AA_THREE_LETTER,
  aaGroup,
  createMsaTranslationCodonCache,
  prepareMsaTranslationCodonCache,
  resolveActiveFrames,
  type MsaConcreteTranslationFrame,
  type MsaTranslationCodonCache,
  type MsaTranslationFrame,
} from "./msa-translation-overlay";

export { parseMsaBlockReviewModel, type MsaBlockReviewModel } from "./msa-block-review-model";

type WorkbenchMsaOrigin = "active-note" | "linked-note";

interface WorkbenchMsaBlock {
  kind: WorkbenchMsaBlockKind;
  body: string;
  file: TFile;
  sourcePath: string;
  sourceRevision: SangerSourceRevision;
  origin: WorkbenchMsaOrigin;
  lineStart: number;
  lineEnd: number;
}

type WorkbenchMsaReviewRowKind = "template" | "consensus" | "read" | "alignment";

interface WorkbenchMsaSelection {
  kind: WorkbenchMsaReviewRowKind;
  label: string;
  startBp: number;
  endBp: number;
  readId?: string;
  detail?: string;
  coordinateUnit?: "bp" | "columns";
}

interface WorkbenchMsaSelectableRow {
  rowEl: HTMLElement;
  lineEl: HTMLElement;
  overlayEl: HTMLElement;
  buttonEl?: HTMLButtonElement;
  defaultSelection: WorkbenchMsaSelection;
}

export interface WorkbenchMsaSummary {
  title: string;
  source: string;
  alphabet: string;
  sequenceCount: number;
  columnCount: number;
  conservedPercent: number | null;
  ambiguousPositions?: number;
  alignmentMethod: string;
  tree: string;
}

export interface MolecularWorkbenchMsaOptions {
  app: App;
  file: TFile | null;
  source: string;
}

const WORKBENCH_MSA_CELL_PX = 12;
const WORKBENCH_MSA_MAX_INLINE_BASES = 12000;
const MSA_DEFAULT_FONT_SIZE_PX = 13;

export interface MsaFontMetrics {
  fontSizePx: number;
  cellPx: number;
}

/**
 * Derive MSA coordinate grid font and cell width from the Obsidian
 * `MSA / alignment font size` setting (default 13 px -> 10 px cell width).
 */
export function resolveMsaFontMetrics(app?: App): MsaFontMetrics {
  let raw: number | null = null;
  if (app) {
    const plugin = getMolBioPlugin<{ settings?: { msaFontSize?: unknown } }>(
      (app as App & { plugins?: { plugins?: Record<string, { settings?: { msaFontSize?: unknown } }> } }).plugins?.plugins,
    );
    if (typeof plugin?.settings?.msaFontSize === "number" && Number.isFinite(plugin.settings.msaFontSize)) {
      raw = plugin.settings.msaFontSize;
    }
  }
  if (raw === null && typeof document !== "undefined") {
    const cssVal = document.documentElement?.style?.getPropertyValue("--molbio-msa-font-size")?.trim();
    const parsed = cssVal ? Number.parseFloat(cssVal) : Number.NaN;
    if (Number.isFinite(parsed)) raw = parsed;
  }
  const fontSizePx = Math.max(10, Math.min(20, Math.round(raw ?? MSA_DEFAULT_FONT_SIZE_PX)));
  const cellPx = Math.max(8, Math.round(fontSizePx * 0.78));
  return { fontSizePx, cellPx };
}

/**
 * Map aligned rows back to their originating vault note paths from saved
 * `sourceRevisions` metadata so users can jump from any alignment column
 * straight to that plasmid base in Molecular Workbench.
 */
export function resolveMsaRowVaultPaths(
  app: App | undefined,
  aligned: readonly { name: string }[],
  sourceRevisions: unknown,
): (string | null)[] {
  const out: (string | null)[] = aligned.map(() => null);
  if (!Array.isArray(sourceRevisions) || sourceRevisions.length === 0) return out;
  const entries = sourceRevisions
    .map((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const rec = entry as { path?: unknown; binary?: unknown };
      if (typeof rec.path !== "string" || !rec.path.trim() || rec.binary === true) return null;
      const path = rec.path.trim();
      if (!/\.md$/i.test(path)) return null;
      const exists = !app || app.vault.getAbstractFileByPath(path) instanceof TFile;
      if (!exists) return null;
      const stem = (path.split("/").pop() ?? path).replace(/\.md$/i, "").toLowerCase();
      return { path, stem };
    })
    .filter((entry): entry is { path: string; stem: string } => entry !== null);
  if (entries.length === 0) return out;

  const byStem = new Map<string, string>();
  for (const entry of entries) {
    if (!byStem.has(entry.stem)) byStem.set(entry.stem, entry.path);
  }
  for (let i = 0; i < aligned.length; i++) {
    // A region row carries its range after the note name: "pUC19 (120..480)".
    const rowName = aligned[i].name.trim().replace(/\s*\(\d+(?:\.\.|[:-])\d+\)$/, "").trim().toLowerCase();
    const matched = byStem.get(rowName);
    if (matched) {
      out[i] = matched;
    } else if (sourceRevisions.length === aligned.length) {
      const candidate = sourceRevisions[i] as { path?: unknown; binary?: unknown } | null | undefined;
      if (candidate && typeof candidate.path === "string" && candidate.binary !== true && /\.md$/i.test(candidate.path)) {
        const exists = !app || app.vault.getAbstractFileByPath(candidate.path) instanceof TFile;
        if (exists) out[i] = candidate.path;
      }
    }
  }
  return out;
}

/** Open `filePath` in Molecular Workbench Sequence view and highlight `bp`. */
export async function revealMsaBaseInWorkbench(app: App, filePath: string, bp: number): Promise<boolean> {
  const file = app.vault.getAbstractFileByPath(filePath);
  if (!(file instanceof TFile)) {
    notify.warn(`Source note not found: ${filePath}`);
    return false;
  }
  await openMolecularWorkbenchFile(app, file, "sequence");
  const reveal = (): boolean => {
    const leaf = resolveWorkbenchLeaf(app, file.path);
    const view = leaf?.view as { revealSequenceRange?: (path: string, start: number, end: number) => boolean } | undefined;
    return view?.revealSequenceRange?.(file.path, bp, bp) === true;
  };
  if (!reveal() && typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => { reveal(); });
  }
  return true;
}

/** Return a display-renamed clone of a parsed tree without mutating export IDs. */
export function renameTreeLeavesForDisplay(
  node: TreeNode,
  displayNames: ReadonlyMap<string, string>,
): TreeNode {
  const mappedName = node.name ? (displayNames.get(node.name) ?? node.name) : node.name;
  return {
    ...node,
    name: mappedName,
    children: node.children.map((child) => renameTreeLeavesForDisplay(child, displayNames)),
  };
}

function summarizeInputAdjustments(adjustments: unknown): string {
  if (!Array.isArray(adjustments) || adjustments.length === 0) return "";
  const notes: string[] = [];
  for (const item of adjustments) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { name?: unknown; orientation?: unknown; rotation?: unknown };
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "";
    if (!name) continue;
    const parts: string[] = [];
    if (rec.orientation === "reverse-complement") parts.push("reverse-complemented");
    if (typeof rec.rotation === "number" && Number.isFinite(rec.rotation) && rec.rotation > 0) {
      parts.push(`rotated +${Math.round(rec.rotation).toLocaleString()} bp`);
    }
    if (parts.length > 0) notes.push(`${name}: ${parts.join(", ")}`);
  }
  return notes.length > 0 ? `Input adjustments: ${notes.join(" · ")}` : "";
}

function resolveWorkbenchAlignmentWorker(app: App): SmithWatermanWorkerLike | undefined {
  const plugin = getMolBioPlugin<{
    alignmentClient?: SmithWatermanWorkerLike;
  }>(
    (app as App & {
      plugins?: { plugins?: Record<string, { alignmentClient?: SmithWatermanWorkerLike }> };
    }).plugins?.plugins,
  );
  return plugin?.alignmentClient;
}

export function renderMolecularWorkbenchMsa(
  parent: HTMLElement,
  opts: MolecularWorkbenchMsaOptions,
): () => void {
  parent.empty();

  const abort = new AbortController();
  const cleanups: (() => void)[] = [];
  let surfaceAbort: AbortController | null = null;
  let surfaceGeneration = 0;
  let disposed = false;

  const shell = parent.createDiv({ cls: "molbio-molecular-workbench-msa-shell" });
  const chrome = shell.createDiv({ cls: "molbio-molecular-workbench-msa-chrome" });
  const title = chrome.createDiv({ cls: "molbio-molecular-workbench-msa-title" });
  const titleIcon = title.createSpan({ cls: "molbio-molecular-workbench-msa-title-icon" });
  setIcon(titleIcon, "align-start-horizontal");
  const titleCopy = title.createDiv({ cls: "molbio-molecular-workbench-msa-title-copy" });
  const headingEl = titleCopy.createEl("h3", { text: "Sanger & MSA" });
  const sourceLine = titleCopy.createSpan({ text: opts.file?.basename ?? "No source note" });
  const actions = chrome.createDiv({ cls: "molbio-molecular-workbench-msa-actions" });
  const host = shell.createDiv({ cls: "molbio-molecular-workbench-msa-host" });
  host.createDiv({ cls: "molbio-molecular-workbench-linear-loading", text: "Loading alignment…" });

  void (async () => {
    const blocks = await resolveWorkbenchMsaBlocks(opts.app, opts.file, opts.source, abort.signal);
    if (disposed || abort.signal.aborted || !host.isConnected) return;
    host.empty();
    actions.empty();

    if (blocks.length === 0) {
      renderMsaEmpty(
        host,
        "No alignment or Sanger verification found in this note or linked notes.",
        opts.app,
        opts.file,
      );
      return;
    }

    const renderBlock = async (block: WorkbenchMsaBlock): Promise<void> => {
      surfaceGeneration++;
      const generation = surfaceGeneration;
      surfaceAbort?.abort();
      const activeAbort = new AbortController();
      surfaceAbort = activeAbort;
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup();
        } catch {
          // Switching sources should remain usable even if a detached viewer
          // already disposed one of its resources.
        }
      }
      host.empty();
      host.classList.remove("has-coordinate-overview");
      actions.querySelectorAll(".molbio-molecular-workbench-msa-open").forEach((button) => button.remove());
      headingEl.setText(block.kind === "molbio-msa" ? "Multiple sequence alignment" : "Sanger verification");
      sourceLine.setText(
        block.origin === "linked-note"
          ? `Linked from ${block.file.basename}`
          : block.file.basename,
      );
      renderOpenSourceButton(actions, opts.app, block.file);
      if (block.kind === "molbio-msa") renderOpenInTabButton(actions, block);

      try {
        if (block.kind === "molbio-sanger-msa") {
          await renderWorkbenchSangerMsaSurface(host, block, opts.app, activeAbort.signal, cleanups);
        } else if (block.kind === "molbio-msa") {
          await renderWorkbenchSingleMsaSurface(host, block, opts.app, activeAbort.signal, cleanups);
        } else {
          const report = createSourceReportHost(host, "Sanger trace report");
          await renderSangerBlock(
            block.body,
            report.body,
            {
              sourcePath: block.sourcePath,
              getSectionInfo: () => ({ lineStart: block.lineStart, lineEnd: block.lineEnd }),
            } as unknown as MarkdownPostProcessorContext,
            opts.app,
          );
        }
      } catch (err) {
        if (activeAbort.signal.aborted || generation !== surfaceGeneration) return;
        renderCodeblockError(
          host,
          block.kind,
          `Unexpected error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };

    if (blocks.length > 1) {
      const picker = actions.createEl("select", {
        cls: "molbio-molecular-workbench-msa-source-picker",
        attr: {
          "aria-label": "Choose alignment or Sanger verification source",
        },
      });
      const fileCounts = new Map<string, number>();
      for (const b of blocks) fileCounts.set(b.sourcePath, (fileCounts.get(b.sourcePath) ?? 0) + 1);
      const fileOrdinals = new Map<string, number>();
      blocks.forEach((block, idx) => {
        const ordinal = (fileOrdinals.get(block.sourcePath) ?? 0) + 1;
        fileOrdinals.set(block.sourcePath, ordinal);
        const showOrdinal = (fileCounts.get(block.sourcePath) ?? 0) > 1;
        picker.createEl("option", {
          value: String(idx),
          text: workbenchMsaBlockLabel(block, showOrdinal ? ordinal : undefined),
        });
      });
      picker.addEventListener("change", () => {
        const next = blocks[Number(picker.value)];
        if (next) void renderBlock(next);
      });
    }

    await renderBlock(blocks[0]);
  })();

  return () => {
    if (disposed) return;
    disposed = true;
    abort.abort();
    surfaceAbort?.abort();
    for (const cleanup of cleanups.splice(0)) {
      try {
        cleanup();
      } catch {
        // Keep teardown best-effort; a detached workbench tab should not block close.
      }
    }
  };
}

async function renderWorkbenchSangerMsaSurface(
  parent: HTMLElement,
  block: WorkbenchMsaBlock,
  app: App,
  signal: AbortSignal,
  cleanups: (() => void)[],
): Promise<void> {
  // Put the mature, interactive viewer first. The lightweight coordinate
  // overview remains available below as a lazy disclosure instead of
  // duplicating hundreds of base cells above the actual working surface.
  const report = createSourceReportHost(parent, "Interactive Sanger/MSA report", true);
  const buildResult = await buildSangerMSADocument(block.body, app, signal);
  let prebuiltDocument: SangerMsaPrebuiltDocument | undefined;
  let overviewDoc: SangerMSADocument | null = null;
  let overviewError = "";

  if (signal.aborted) return;

  if (buildResult.ok) {
    let doc = buildResult.doc;
    doc.sourceRevision = block.sourceRevision;
    doc.differenceDecisions = readMsaVerificationSnapshot(app, block.file)?.differenceDecisions ?? [];
    try {
      doc = await alignAllReadsAsync(doc, {
        worker: resolveWorkbenchAlignmentWorker(app),
        signal,
      });
    } catch (err) {
      if (signal.aborted || isAlignmentAbort(err)) return;
      doc.warnings.push(`Alignment failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    prebuiltDocument = { ...buildResult, doc, aligned: true };
    overviewDoc = doc;
  } else {
    prebuiltDocument = buildResult;
    overviewError = buildResult.errors.join("; ") || "Could not resolve the Sanger/MSA document.";
  }

  await mountSangerMsaViewer(block.body, report.body, app, {
    signal,
    cleanups,
    sourcePath: block.sourcePath,
    sessionKey: `workbench:${block.sourcePath}:${block.lineStart}-${block.lineEnd}`,
    getSectionInfo: () => ({
      lineStart: block.lineStart,
      lineEnd: block.lineEnd,
    }),
    prebuiltDocument,
  });
  if (signal.aborted) return;

  createDeferredCoordinateOverview(
    parent,
    overviewDoc
      ? `${overviewDoc.template.name} · ${countLabel(overviewDoc.reads.length, "read", "reads")}`
      : "Coordinate overview unavailable",
    (reviewHost) => {
      if (overviewDoc) {
        renderWorkbenchSangerReviewShell(reviewHost, overviewDoc, block);
      } else {
        renderMsaReviewUnavailable(reviewHost, "Coordinate overview unavailable", overviewError);
      }
    },
  );
}

/**
 * Unified virtualized MSA surface for `molbio-msa` blocks inside the
 * Workbench MSA tab — one cohesive virtualized coordinate grid, mini-map,
 * display options, and lazy logo / tree disclosures.
 */
async function renderWorkbenchSingleMsaSurface(
  parent: HTMLElement,
  block: WorkbenchMsaBlock,
  app: App,
  signal: AbortSignal,
  cleanups: (() => void)[],
): Promise<void> {
  const parsed = parseMsaBlockReviewModel(block.body);
  if (!parsed.ok) {
    renderCodeblockError(parent, "molbio-msa", parsed.error);
    return;
  }
  const saved = parsed.model;
  const names = msaDisplayNames(saved.result.aligned, saved.inputAdjustments, saved.displayNames);
  const displayNames = new Map(saved.result.aligned.map((row, index) => [row.name, names[index]]));
  const aligned = saved.result.aligned.map((row, index) => {
    const source = saved.rowSources?.[index];
    return {
      ...row,
      name: names[index],
      ...(source?.circular ? { circular: true } : {}),
      ...(source?.reverse ? { orientation: "reverse-complement" as const } : {}),
      ...(source?.rotation ? { rotation: source.rotation } : {}),
    };
  });
  const model: MsaBlockReviewModel = {
    ...saved,
    result: {
      ...saved.result,
      ...(saved.result.directComparisons
        ? {
            directComparisons: saved.result.directComparisons.map((row) => ({
              ...row,
              name: displayNames.get(row.name) ?? row.name,
              reference: displayNames.get(row.reference) ?? row.reference,
            })),
          }
        : {}),
      aligned,
    },
  };
  const { result } = model;

  const surface = parent.createDiv({
    cls: "molbio-molecular-workbench-msa-review molbio-molecular-workbench-msa-unified",
    attr: { role: "region", "aria-label": `${model.title}` },
  });

  const warningsEl = surface.createDiv({ cls: "molbio-msa-source-warnings", attr: { role: "status" } });
  void msaSourceRevisionWarnings(app.vault, saved.sourceRevisions).then((warnings) => {
    if (signal.aborted || !warningsEl.isConnected) return;
    warningsEl.empty();
    for (const warning of warnings) {
      warningsEl.createDiv({ cls: "molbio-export-warning molbio-export-warning--warning", text: warning });
    }
  });

  const header = surface.createDiv({ cls: "molbio-molecular-workbench-msa-unified-header" });
  const titleBlock = header.createDiv({ cls: "molbio-molecular-workbench-msa-unified-heading" });
  titleBlock.createEl("h4", { text: model.title });
  const agreement = msaAgreement(result);
  titleBlock.createSpan({
    cls: "molbio-msa-tab-summary",
    text: `${countLabel(result.aligned.length, "sequence", "sequences")} · ${countLabel(result.consensus.length, "column", "columns")} · ${formatMsaAlphabetLabel(result.aligned, result.alphabet)} · ${agreement.text}`,
  });

  const controls = header.createDiv({ cls: "molbio-msa-view-options" });
  const prevBtn = controls.createEl("button", {
    cls: "molbio-msa-tab-button",
    text: "Prev diff",
    attr: { type: "button", "aria-label": "Prev diff — jump to previous difference" },
  });
  const nextBtn = controls.createEl("button", {
    cls: "molbio-msa-tab-button",
    text: "Next diff",
    attr: { type: "button", "aria-label": "Next difference" },
  });
  const colorLabel = controls.createEl("label", { cls: "molbio-msa-color-mode-label" });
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

  const dotsLabel = controls.createEl("label", { cls: "molbio-msa-dots-toggle" });
  const dotsCheckbox = dotsLabel.createEl("input", { attr: { type: "checkbox" } });
  dotsLabel.createSpan({ text: "Show matches as dots (.)" });

  const hasReference = msaComparisonConsensus(result) === undefined && result.aligned.length > 0;
  let refRulerCheckbox: HTMLInputElement | null = null;
  if (hasReference) {
    const refLabel = controls.createEl("label", { cls: "molbio-msa-dots-toggle" });
    refRulerCheckbox = refLabel.createEl("input", { attr: { type: "checkbox" } });
    refLabel.createSpan({ text: "Reference ruler" });
  }

  const metrics = resolveMsaFontMetrics(app);
  const rowVaultPaths = resolveMsaRowVaultPaths(app, aligned, saved.sourceRevisions);
  const overview = createMsaOverview(
    surface.ownerDocument,
    result.aligned,
    (column) => grid.scrollToColumn(column),
    result.alphabet,
    { windowColumns: 100, perRow: true, consensus: msaComparisonConsensus(result) },
  );

  const grid = renderMsaCoordinateGrid(surface, model, {
    app,
    copyExport: (content) => copyStandaloneExport(app, content, [block.file.path]),
    cellPx: metrics.cellPx,
    fontSizePx: metrics.fontSizePx,
    windowed: true,
    rowVaultPaths,
    onViewport: (first, visible) => {
      overview.dispatchEvent(new CustomEvent("msa-column-visible", { detail: first }));
      overview.dispatchEvent(new CustomEvent("msa-window-columns", { detail: visible }));
    },
  });
  cleanups.push(() => grid.destroy());

  const overviewEl = surface.ownerDocument.createElement("div");
  overviewEl.className = "molbio-msa-tab-overview";
  overviewEl.appendChild(overview);
  grid.root.insertBefore(overviewEl, grid.root.querySelector(".molbio-msa-tab-body")?.nextSibling ?? null);

  prevBtn.addEventListener("click", () => grid.jumpToDifference(-1));
  nextBtn.addEventListener("click", () => grid.jumpToDifference(1));
  colorSelect.addEventListener("change", () => grid.setColorMode(colorSelect.value as MsaColorMode));
  dotsCheckbox.addEventListener("change", () => grid.setShowMatchDots(dotsCheckbox.checked));
  refRulerCheckbox?.addEventListener("change", () => grid.setShowReferenceRuler(Boolean(refRulerCheckbox?.checked)));

  const adjustmentsText = summarizeInputAdjustments(saved.inputAdjustments);
  if (adjustmentsText) {
    surface.createDiv({ cls: "molbio-msa-adjustments-note", text: adjustmentsText });
  }

  const logoDetails = surface.createEl("details", { cls: "molbio-msa-collapsible-panel" });
  logoDetails.createEl("summary", { text: "Sequence logo" });
  let logoRendered = false;
  logoDetails.addEventListener("toggle", () => {
    if (!logoDetails.open || logoRendered) return;
    logoRendered = true;
    const hostEl = logoDetails.createDiv({ cls: "molbio-msa-collapsible-body" });
    const logo = computeLogoColumns(result.aligned.map((row) => row.sequence), {
      alphabet: result.alphabet === "protein" ? "protein" : "auto",
    });
    hostEl.appendChild(renderLogo(logo, { columnWidth: 14, height: 110 }));
  });

  if (result.guideTree?.trim()) {
    const treeDetails = surface.createEl("details", { cls: "molbio-msa-collapsible-panel" });
    treeDetails.createEl("summary", { text: "Guide tree" });
    let treeRendered = false;
    treeDetails.addEventListener("toggle", () => {
      if (!treeDetails.open || treeRendered) return;
      treeRendered = true;
      const hostEl = treeDetails.createDiv({ cls: "molbio-msa-collapsible-body" });
      try {
        const parsedTree = renameTreeLeavesForDisplay(parseNewick(result.guideTree), displayNames);
        hostEl.appendChild(renderCladogram(parsedTree, { width: 620, leafHeight: 30, title: `${model.title} guide tree` }));
      } catch (err) {
        hostEl.createDiv({
          cls: "molbio-seq-error",
          text: `Could not render guide tree: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    });
  }
}

function renderWorkbenchSangerReviewShell(
  parent: HTMLElement,
  doc: SangerMSADocument,
  block: WorkbenchMsaBlock,
): void {
  const templateLength = doc.template.sequence.length;
  const visibleReadCount = doc.reads.reduce(
    (count, read) => count + (read.viewState.hidden ? 0 : 1),
    0,
  );
  const coordinateRowCount = visibleReadCount + 2; // template + consensus
  const estimatedCells = estimateMsaDomCells(coordinateRowCount, templateLength);
  if (
    templateLength > WORKBENCH_MSA_MAX_INLINE_BASES
    || !workbenchMsaOverviewWithinBudget(coordinateRowCount, templateLength)
  ) {
    renderMsaReviewUnavailable(
      parent,
      "Coordinate review deferred",
      `${doc.template.name} would render ${estimatedCells.toLocaleString()} coordinate cells. `
        + "Use the virtualized interactive report above for exact bases, mismatch navigation, traces, and quality.",
    );
    return;
  }

  const review = createReviewShell(parent, {
    title: "Coordinate review",
    subtitle: `${doc.template.name} · ${countLabel(doc.reads.length, "read", "reads")} · ${templateLength.toLocaleString()} bp`,
    block,
  });
  renderContextChip(review.summary, "Template", doc.template.name);
  renderContextChip(review.summary, "Topology", doc.template.topology);
  renderContextChip(review.summary, "Reads", String(doc.reads.length));
  renderContextChip(review.summary, "Consensus", doc.options.consensusMode);

  const rows: WorkbenchMsaSelectableRow[] = [];
  const rowMap = new Map<string, WorkbenchMsaSelectableRow>();
  const status = review.status;
  const rulerLabel = createRailLabel(review.rail, "Coordinates", "Shared template ruler");
  rulerLabel.addClass("is-ruler");
  renderRuler(review.viewport, templateLength);

  const templateSelection: WorkbenchMsaSelection = {
    kind: "template",
    label: `Template: ${doc.template.name}`,
    startBp: 1,
    endBp: templateLength,
    detail: doc.template.sourcePath || "inline template",
  };
  rows.push(renderSequenceReviewRow({
    rail: review.rail,
    viewport: review.viewport,
    label: "Template",
    sublabel: doc.template.name,
    sequence: doc.template.sequence,
    templateLength,
    rowClass: "is-template",
    selection: templateSelection,
  }));

  const consensus = computeSangerDocumentConsensus(doc);
  rows.push(renderSequenceReviewRow({
    rail: review.rail,
    viewport: review.viewport,
    label: "Consensus",
    sublabel: `${doc.options.consensusMode === "phred-weighted" ? "Phred-weighted" : "Majority"} vote from ${countLabel(doc.reads.length, "read", "reads")}`,
    sequence: consensus.bases,
    templateLength,
    rowClass: "is-consensus",
    selection: {
      kind: "consensus",
      label: "Consensus",
      startBp: 1,
      endBp: templateLength,
      detail: `${consensus.disagreements.length} disagreement${consensus.disagreements.length === 1 ? "" : "s"}`,
    },
    coverage: consensus.coverage,
  }));

  for (const read of doc.reads) {
    if (read.viewState.hidden) continue;
    const row = renderSangerReadReviewRow(review.rail, review.viewport, read, templateLength, doc.options.qualityThreshold);
    rows.push(row);
    rowMap.set(read.id, row);
  }

  wireWorkbenchMsaSelection(rows, status, rowMap);
}

interface ReviewShellParts {
  root: HTMLElement;
  summary: HTMLElement;
  rail: HTMLElement;
  viewport: HTMLElement;
  status: HTMLElement;
}

function createReviewShell(
  parent: HTMLElement,
  opts: { title: string; subtitle: string; block: WorkbenchMsaBlock },
): ReviewShellParts {
  const root = parent.createDiv({
    cls: "molbio-molecular-workbench-msa-review",
    attr: {
      role: "region",
      "aria-label": `${opts.title} for ${opts.block.file.basename}`,
    },
  });

  const header = root.createDiv({ cls: "molbio-molecular-workbench-msa-review-header" });
  const heading = header.createDiv({ cls: "molbio-molecular-workbench-msa-review-heading" });
  heading.createEl("h4", { text: opts.title });
  heading.createSpan({ text: opts.subtitle });
  const source = header.createDiv({ cls: "molbio-molecular-workbench-msa-review-source" });
  source.createSpan({ text: opts.block.kind === "molbio-msa" ? "Multiple sequence alignment" : "Sanger verification" });
  source.createSpan({ text: opts.block.file.basename });

  const summary = root.createDiv({ cls: "molbio-molecular-workbench-msa-context-strip" });
  const body = root.createDiv({ cls: "molbio-molecular-workbench-msa-coordinate-shell" });
  const rail = body.createDiv({ cls: "molbio-molecular-workbench-msa-context-rail" });
  const viewport = body.createDiv({ cls: "molbio-molecular-workbench-msa-coordinate-viewport" });
  const status = root.createDiv({
    cls: "molbio-molecular-workbench-msa-status-strip",
    attr: { role: "status", "aria-live": "polite" },
  });

  return { root, summary, rail, viewport, status };
}

function renderContextChip(parent: HTMLElement, label: string, value: string): void {
  const chip = parent.createDiv({ cls: "molbio-molecular-workbench-msa-context-chip molbio-label-value-pair" });
  chip.createSpan({ cls: "molbio-molecular-workbench-msa-context-chip-label", text: label });
  chip.createSpan({ cls: "molbio-molecular-workbench-msa-context-chip-value", text: value });
}

function createRailLabel(parent: HTMLElement, label: string, sublabel: string): HTMLElement {
  const item = parent.createDiv({ cls: "molbio-molecular-workbench-msa-rail-row" });
  item.createSpan({ cls: "molbio-molecular-workbench-msa-rail-label", text: label });
  item.createSpan({ cls: "molbio-molecular-workbench-msa-rail-sublabel", text: sublabel });
  return item;
}

interface SequenceReviewRowOptions {
  rail: HTMLElement;
  viewport: HTMLElement;
  label: string;
  sublabel: string;
  sequence: string;
  templateLength: number;
  rowClass: string;
  selection: WorkbenchMsaSelection;
  coverage?: number[];
  conservation?: number[];
  alphabet?: MsaAlphabet;
}

function renderSequenceReviewRow(opts: SequenceReviewRowOptions): WorkbenchMsaSelectableRow {
  const button = createRailButton(opts.rail, opts.label, opts.sublabel, opts.selection);
  const rowEl = opts.viewport.createDiv({
    cls: `molbio-molecular-workbench-msa-coordinate-row ${opts.rowClass}`,
    attr: { role: "row", "aria-label": opts.selection.label },
  });
  const lineEl = createCoordinateLine(rowEl, opts.templateLength);
  const overlayEl = createSelectionOverlay(lineEl);

  for (let idx = 0; idx < opts.templateLength; idx++) {
    const ch = opts.sequence[idx] ?? "-";
    const cell = createBaseCell(lineEl, ch, idx + 1, `pos ${idx + 1}: ${ch}`, "", opts.alphabet);
    if (opts.coverage) {
      const cov = opts.coverage[idx] ?? 0;
      cell.dataset.coverage = String(cov);
      if (cov === 0) cell.addClass("is-zero-coverage");
    }
    if (opts.conservation) {
      const score = opts.conservation[idx] ?? 0;
      cell.dataset.conservation = score.toFixed(2);
      if (score >= 0.9) cell.addClass("is-conserved-high");
      else if (score >= 0.6) cell.addClass("is-conserved-med");
      else cell.addClass("is-conserved-low");
    }
  }

  return { rowEl, lineEl, overlayEl, buttonEl: button, defaultSelection: opts.selection };
}

function renderSangerReadReviewRow(
  rail: HTMLElement,
  viewport: HTMLElement,
  read: SangerRead,
  templateLength: number,
  qualityThreshold: number,
): WorkbenchMsaSelectableRow {
  const start = clampBp(read.alignment.templateStart || 1, templateLength);
  const end = clampBp(read.alignment.templateEnd || start, templateLength);
  const detail = `${formatIdentityPct(read.alignment.pairwiseIdentity)} identity · ${read.alignment.mismatchPositions.length} mismatch${read.alignment.mismatchPositions.length === 1 ? "" : "es"}`;
  const selection: WorkbenchMsaSelection = {
    kind: "read",
    label: read.name,
    readId: read.id,
    startBp: Math.min(start, end),
    endBp: Math.max(start, end),
    detail,
  };
  const button = createRailButton(rail, read.name, detail, selection);
  button.dataset.readId = read.id;

  const rowEl = viewport.createDiv({
    cls: "molbio-molecular-workbench-msa-coordinate-row is-read",
    attr: { role: "row", "aria-label": `Read ${read.name}` },
  });
  rowEl.dataset.readId = read.id;
  const lineEl = createCoordinateLine(rowEl, templateLength);
  const overlayEl = createSelectionOverlay(lineEl);

  const cells = buildAlignedCells(read.alignment, read.quality);
  for (const cell of cells) {
    const base = cell.isGap ? "-" : cell.readBase;
    const displayBase = displayBaseForQuality(base, cell.quality, qualityThreshold);
    if (cell.isInsert) {
      const boundaryBp = Math.max(
        1,
        Math.min(templateLength, read.alignment.templateStart + (cell.insertionBoundaryCol ?? 0)),
      );
      const globalDisplayCol = read.alignment.templateStart - 1 + cell.displayLeftCol;
      const insert = lineEl.createSpan({
        cls: "molbio-molecular-workbench-msa-base-cell is-insertion",
        text: displayBase,
        attr: {
          "data-insertion-boundary": String(boundaryBp),
          "aria-label": `Insertion ${base} before template position ${boundaryBp}${cell.quality >= 0 ? `, Q${cell.quality}` : ""}`,
        },
      });
      insert.style.left = `${globalDisplayCol * WORKBENCH_MSA_CELL_PX}px`;
      insert.style.width = `${Math.max(2, cell.displayWidthCol * WORKBENCH_MSA_CELL_PX)}px`;
      insert.dataset.passiveHint = `Insertion ${base} before template position ${boundaryBp}${cell.quality >= 0 ? ` · Q${cell.quality}` : ""}`;
      continue;
    }
    if (cell.templatePos < 1 || cell.templatePos > templateLength) continue;
    const classes = [
      cell.isMismatch ? "is-mismatch" : "",
      cell.isGap ? "is-gap" : "",
      qualityClass(cell.quality),
      cell.quality >= 0 && cell.quality < qualityThreshold ? "is-low-quality" : "",
    ].filter(Boolean).join(" ");
    createBaseCell(
      lineEl,
      displayBase,
      cell.templatePos,
      `pos ${cell.templatePos}: ${base}${cell.quality >= 0 ? ` · Q${cell.quality}` : ""}`,
      classes,
    );
  }

  return { rowEl, lineEl, overlayEl, buttonEl: button, defaultSelection: selection };
}

function createRailButton(
  parent: HTMLElement,
  label: string,
  sublabel: string,
  selection: WorkbenchMsaSelection,
): HTMLButtonElement {
  const button = parent.createEl("button", {
    cls: "molbio-molecular-workbench-msa-rail-row molbio-molecular-workbench-msa-rail-button",
    attr: {
      type: "button",
      "aria-pressed": "false",
      "aria-label": `${selection.label} · ${selection.startBp}-${selection.endBp}`,
    },
  });
  button.dataset.passiveHint = `${selection.label} · ${selection.startBp}-${selection.endBp}`;
  button.createSpan({ cls: "molbio-molecular-workbench-msa-rail-label", text: label });
  button.createSpan({ cls: "molbio-molecular-workbench-msa-rail-sublabel", text: sublabel });
  return button;
}

function createCoordinateLine(rowEl: HTMLElement, length: number): HTMLElement {
  const lineEl = rowEl.createDiv({ cls: "molbio-molecular-workbench-msa-coordinate-line" });
  lineEl.style.width = `${length * WORKBENCH_MSA_CELL_PX}px`;
  lineEl.dataset.length = String(Math.max(1, length));
  return lineEl;
}

function createSelectionOverlay(lineEl: HTMLElement): HTMLElement {
  return lineEl.createDiv({ cls: "molbio-molecular-workbench-msa-selection-overlay" });
}

function createBaseCell(
  parent: HTMLElement,
  base: string,
  pos: number,
  passiveHint: string,
  extraClass = "",
  alphabet: MsaAlphabet = "dna",
): HTMLElement {
  const normalized = normalizeBaseClass(base, alphabet);
  const cell = parent.createSpan({
    cls: `molbio-molecular-workbench-msa-base-cell ${normalized}${extraClass ? ` ${extraClass}` : ""}`,
    text: base,
    attr: {
      "data-pos": String(pos),
    },
  });
  cell.dataset.passiveHint = passiveHint;
  cell.style.left = `${(pos - 1) * WORKBENCH_MSA_CELL_PX}px`;
  return cell;
}

function renderRuler(parent: HTMLElement, length: number): void {
  const row = parent.createDiv({
    cls: "molbio-molecular-workbench-msa-coordinate-row is-ruler",
    attr: { "aria-hidden": "true" },
  });
  const line = createCoordinateLine(row, length);
  const tickEvery = rulerTickInterval(length);
  const positions = new Set<number>([1, length]);
  for (let pos = tickEvery; pos <= length; pos += tickEvery) positions.add(pos);
  for (const pos of [...positions].sort((a, b) => a - b)) {
    const tick = line.createDiv({
      cls: `molbio-molecular-workbench-msa-ruler-tick${pos === 1 || pos === length ? " is-edge" : ""}`,
    });
    tick.style.left = `${(pos - 1) * WORKBENCH_MSA_CELL_PX}px`;
    tick.createSpan({ text: pos.toLocaleString() });
  }
}

function wireWorkbenchMsaSelection(
  rows: WorkbenchMsaSelectableRow[],
  status: HTMLElement,
  rowMap: Map<string, WorkbenchMsaSelectableRow>,
): void {
  let activeSelection: WorkbenchMsaSelection | null = null;

  function update(selection: WorkbenchMsaSelection): void {
    const startBp = Math.min(selection.startBp, selection.endBp);
    const endBp = Math.max(selection.startBp, selection.endBp);
    activeSelection = { ...selection, startBp, endBp };
    const width = Math.max(1, endBp - startBp + 1) * WORKBENCH_MSA_CELL_PX;
    const left = (startBp - 1) * WORKBENCH_MSA_CELL_PX;
    for (const row of rows) {
      const selected = row.defaultSelection.readId
        ? row.defaultSelection.readId === activeSelection.readId
        : row.defaultSelection.kind === activeSelection.kind && row.defaultSelection.label === activeSelection.label;
      row.rowEl.classList.toggle("is-selected", selected);
      row.buttonEl?.classList.toggle("is-selected", selected);
      row.buttonEl?.setAttribute("aria-pressed", String(selected));
      row.overlayEl.style.left = `${left}px`;
      row.overlayEl.style.width = `${width}px`;
      row.overlayEl.classList.toggle("is-active", selected);
    }
    renderSelectionStatus(status, activeSelection);
  }

  for (const row of rows) {
    row.buttonEl?.addEventListener("click", () => update(row.defaultSelection));
    wireCoordinateRangeSelection(row.lineEl, row.defaultSelection, update);
  }

  const firstRead = [...rowMap.values()][0];
  update(firstRead?.defaultSelection ?? rows[0]?.defaultSelection ?? {
    kind: "template",
    label: "No row selected",
    startBp: 1,
    endBp: 1,
  });
}

function wireCoordinateRangeSelection(
  lineEl: HTMLElement,
  baseSelection: WorkbenchMsaSelection,
  update: (selection: WorkbenchMsaSelection) => void,
): void {
  let pointerId: number | null = null;
  let startBp = baseSelection.startBp;
  let keyboardAnchor = startBp;
  const maxBp = Math.max(1, Number(lineEl.dataset.length) || baseSelection.endBp || 1);

  lineEl.tabIndex = 0;
  lineEl.setAttribute("role", "slider");
  lineEl.setAttribute("aria-label", `Select a coordinate range in ${baseSelection.label}`);
  lineEl.setAttribute("aria-valuemin", "1");
  lineEl.setAttribute("aria-valuemax", String(maxBp));

  function commit(nextStart: number, nextEnd: number): void {
    const boundedStart = clampBp(nextStart, maxBp);
    const boundedEnd = clampBp(nextEnd, maxBp);
    const min = Math.min(boundedStart, boundedEnd);
    const max = Math.max(boundedStart, boundedEnd);
    lineEl.setAttribute("aria-valuenow", String(boundedEnd));
    lineEl.setAttribute("aria-valuetext", `${min} to ${max}`);
    update({ ...baseSelection, startBp: boundedStart, endBp: boundedEnd });
  }

  commit(baseSelection.startBp, baseSelection.endBp);

  function bpFromEvent(event: PointerEvent): number {
    const rect = lineEl.getBoundingClientRect();
    const raw = Math.floor((event.clientX - rect.left) / WORKBENCH_MSA_CELL_PX) + 1;
    const max = Math.max(1, Math.round(lineEl.offsetWidth / WORKBENCH_MSA_CELL_PX));
    return clampBp(raw, max);
  }

  lineEl.addEventListener("pointerdown", (event: PointerEvent) => {
    if (event.button !== 0) return;
    pointerId = event.pointerId;
    startBp = bpFromEvent(event);
    keyboardAnchor = startBp;
    lineEl.focus({ preventScroll: true });
    lineEl.setPointerCapture(pointerId);
    commit(startBp, startBp);
  });

  lineEl.addEventListener("pointermove", (event: PointerEvent) => {
    if (pointerId !== event.pointerId) return;
    commit(startBp, bpFromEvent(event));
  });

  lineEl.addEventListener("pointerup", (event: PointerEvent) => {
    if (pointerId !== event.pointerId) return;
    commit(startBp, bpFromEvent(event));
    lineEl.releasePointerCapture(pointerId);
    pointerId = null;
  });

  lineEl.addEventListener("pointercancel", (event: PointerEvent) => {
    if (pointerId !== event.pointerId) return;
    lineEl.releasePointerCapture(pointerId);
    pointerId = null;
  });

  lineEl.addEventListener("keydown", (event: KeyboardEvent) => {
    const current = clampBp(Number(lineEl.getAttribute("aria-valuenow")) || baseSelection.startBp, maxBp);
    const coarseStep = event.shiftKey && (event.key === "PageUp" || event.key === "PageDown") ? 50 : 10;
    let next: number | null = null;
    switch (event.key) {
      case "ArrowLeft":
        next = current - 1;
        break;
      case "ArrowRight":
        next = current + 1;
        break;
      case "PageUp":
        next = current - coarseStep;
        break;
      case "PageDown":
        next = current + coarseStep;
        break;
      case "Home":
        next = 1;
        break;
      case "End":
        next = maxBp;
        break;
    }
    if (next === null) return;
    event.preventDefault();
    next = clampBp(next, maxBp);
    if (event.shiftKey) {
      commit(keyboardAnchor, next);
    } else {
      keyboardAnchor = next;
      commit(next, next);
    }
  });
}

function renderSelectionStatus(parent: HTMLElement, selection: WorkbenchMsaSelection): void {
  parent.empty();
  const len = Math.max(1, selection.endBp - selection.startBp + 1);
  parent.createSpan({
    cls: "molbio-molecular-workbench-msa-status-chip is-primary",
    text: `Selected ${selection.kind === "read" ? "read" : "row"}: ${selection.label}`,
  });
  parent.createSpan({
    cls: "molbio-molecular-workbench-msa-status-chip",
    text: `Range ${selection.startBp.toLocaleString()}-${selection.endBp.toLocaleString()} (${len.toLocaleString()} ${selection.coordinateUnit ?? "bp"})`,
  });
  if (selection.detail) {
    parent.createSpan({
      cls: "molbio-molecular-workbench-msa-status-chip",
      text: selection.detail,
    });
  }
}

export interface MsaCoordinateGridOptions {
  app?: App;
  /** Vault-aware export action supplied by the alignment tab. */
  copyExport?: (content: string) => Promise<void>;
  /** CSS px per alignment column. */
  cellPx: number;
  /** Optional font size in px synced with Obsidian's MSA font size setting. */
  fontSizePx?: number;
  /** Mount one screen of columns either side of the visible range instead of every column. */
  windowed: boolean;
  /** Initial residue coloring scheme. */
  colorMode?: MsaColorMode;
  /** When true, residues matching the reference/consensus render as ".". */
  showMatchDots?: boolean;
  /** When true (and a reference exists), show a secondary reference coordinate ruler. */
  showReferenceRuler?: boolean;
  /** Optional vault note paths aligned 1:1 with `model.result.aligned` for Workbench jump-back. */
  rowVaultPaths?: readonly (string | null)[];
  /** Initial reading frame for virtualized translation lanes (DNA/RNA only). */
  translationFrame?: MsaTranslationFrame;
  /** Row index to translate (-1 = consensus, >=0 = aligned row). */
  translationRowIndex?: number;
  /** First visible column (0-based) and the visible column count, after each scroll or resize. */
  onViewport?: (firstColumn: number, visibleColumns: number) => void;
}

export interface MsaCoordinateGrid {
  root: HTMLElement;
  viewport: HTMLElement;
  firstVisibleColumn(): number;
  visibleColumns(): number;
  /** Scroll so `column` (0-based) is the first visible column. */
  scrollToColumn(column: number): void;
  /** Move the cursor to `column` (0-based), select it and scroll it into view. */
  goToColumn(column: number): void;
  /** Go to the column holding source base `base` of row `rowIndex`; false when the row lacks it. */
  goToBase(rowIndex: number, base: number): boolean;
  /** Move to the next (1) or previous (-1) run of differences; false when there is none. */
  jumpToDifference(direction: 1 | -1): boolean;
  setColorMode(mode: MsaColorMode): void;
  setShowMatchDots(show: boolean): void;
  setShowReferenceRuler(show: boolean): void;
  setTranslation(frame: MsaTranslationFrame, rowIndex?: number): void;
  setMetrics(metrics: MsaFontMetrics): void;
  mountedCellCount(): number;
  /** Remount after the viewport changes size. */
  layout(): void;
  destroy(): void;
}

interface MsaGridRow {
  label: string;
  sublabel: string;
  sequence: string;
  rowClass: string;
  lowIdentityRegions?: [number, number][];
}

/** Page size for keys while the viewport has no layout yet, such as in a background tab. */
const MSA_GRID_FALLBACK_VISIBLE_COLUMNS = 100;

/**
 * A coordinate grid for a saved alignment: ruler, reference, consensus, then
 * the other rows, coloured against the reference. Saved with no reference,
 * the consensus leads and every row is coloured against it. In windowed mode
 * only the visible columns plus one screen either side are in the DOM, so
 * length does not bound what it can show. A reverse-complemented row says so.
 */
export function renderMsaCoordinateGrid(
  host: HTMLElement,
  model: MsaBlockReviewModel,
  options: MsaCoordinateGridOptions,
): MsaCoordinateGrid {
  const { result } = model;
  let cellPx = options.cellPx;
  let fontSizePx = options.fontSizePx;
  let colorMode: MsaColorMode = options.colorMode ?? "mismatches";
  let showMatchDots = Boolean(options.showMatchDots);
  let showReferenceRuler = Boolean(options.showReferenceRuler);
  let translationFrame: MsaTranslationFrame = options.translationFrame ?? "off";
  let translationRowIndex = options.translationRowIndex ?? -1;
  const rowVaultPaths = options.rowVaultPaths ?? [];
  const doc = host.ownerDocument;
  const length = result.consensus.length;
  const alphabet = result.alphabet;
  // A saved block keeps circular inputs in its input adjustments, not its rows.
  const aligned = result.aligned.map((row, index) => model.rowSources?.[index]?.circular ? { ...row, circular: true } : row);
  // With no reference, the consensus is what every row is compared with.
  const consensus = msaComparisonConsensus(result);
  const comparator = consensus === undefined ? aligned[0] : msaConsensusComparisonRow(aligned, consensus);
  /** Indices of the aligned rows compared with the comparator. */
  const compared = aligned.map((_, index) => index).filter((index) => consensus !== undefined || index > 0);
  const reference = comparator?.sequence ?? "";
  const unit = alphabet === "protein" ? "aa" : "nt";
  const stats = msaReferenceRows(aligned, alphabet, consensus);
  const rowName = (index: number): string => aligned[index].name + (model.rowSources?.[index]?.reverse ? " (reverse complement)" : "");

  // Reference source coordinate at each column (0 where reference has a gap).
  const hasReferenceRow = consensus === undefined && aligned.length > 0;
  const refBpByCol = hasReferenceRow ? new Int32Array(length) : null;
  if (refBpByCol) {
    let refRes = 0;
    for (let col = 0; col < length; col++) {
      const ch = reference[col] ?? "-";
      if (ch === "-" || ch === ".") continue;
      refBpByCol[col] = msaSourceResidueNumber(++refRes, stats[0].length, model.rowSources?.[0]);
    }
  }

  const rows: MsaGridRow[] = [];
  /** The aligned row each grid row shows; -1 for the consensus. */
  const rowAligned: number[] = [];
  if (aligned[0] && consensus === undefined) {
    rows.push({
      label: rowName(0),
      sublabel: `${stats[0].length.toLocaleString()} ${unit} · reference`,
      sequence: aligned[0].sequence,
      rowClass: "is-reference",
    });
    rowAligned.push(0);
  }
  rows.push({
    label: "Consensus",
    // The dialog's headline agreement, not a conserved fraction that counts an insert's gap columns as mismatches.
    sublabel: msaAgreement({ ...result, aligned }, stats).text,
    sequence: result.consensus,
    rowClass: "is-consensus",
  });
  rowAligned.push(-1);
  for (const index of compared) {
    const rowStats = stats[index];
    rows.push({
      label: rowName(index),
      // Identity base against base, as the dialog shows it; gaps are in the differences.
      sublabel: `${rowStats.lowIdentityRegions?.length ? "Low identity spans · " : ""}${rowStats.length.toLocaleString()} ${unit} · ${formatMsaReferenceDifferences(rowStats, unit)} · ${formatMsaRowIdentity(msaRowBaseIdentity(aligned[index].sequence, reference, alphabet))} · ${formatMsaPercent(rowStats.coverage)} coverage`,
      sequence: aligned[index].sequence,
      rowClass: "is-alignment",
      lowIdentityRegions: rowStats.lowIdentityRegions,
    });
    rowAligned.push(index);
  }

  // A column differs when any row disagrees with the reference there; a gap
  // against a residue counts inside the row's compared span, and outside it
  // the column is uncovered. Runs make `]` skip a whole indel at once. The
  // status counts substitution columns and gap columns apart.
  const isDifference = new Uint8Array(length);
  const substitutionPrefix = new Int32Array(length + 1);
  const gapPrefix = new Int32Array(length + 1);
  const overlaps = aligned.map((row) => comparator ? msaComparedSpan(row, comparator, alphabet) : [0, -1]);
  for (let col = 0; col < length; col++) {
    const ref = reference[col] ?? "-";
    const refGap = ref === "-" || ref === ".";
    let substitution = 0;
    let gap = 0;
    for (const row of compared) {
      const ch = aligned[row].sequence[col] ?? "-";
      const rowGap = ch === "-" || ch === ".";
      if (rowGap !== refGap) gap |= Number(col >= overlaps[row][0] && col <= overlaps[row][1]);
      else if (!rowGap && msaCompareResidues(ch, ref, alphabet) === false) substitution = 1;
    }
    isDifference[col] = substitution | gap;
    substitutionPrefix[col + 1] = substitutionPrefix[col] + substitution;
    gapPrefix[col + 1] = gapPrefix[col] + gap;
  }
  /** Substitutions and gaps in columns start..end (0-based, inclusive), by column. */
  const differenceText = (start: number, end: number): string => {
    const substitutions = substitutionPrefix[end + 1] - substitutionPrefix[start];
    const gaps = gapPrefix[end + 1] - gapPrefix[start];
    // With one row against the reference, a column is one residue.
    return compared.length === 1
      ? formatMsaReferenceDifferences({ substitutions, gaps }, unit)
      : `${countLabel(substitutions, "column", "columns")} with substitutions, ${countLabel(gaps, "column", "columns")} with gaps`;
  };
  // Hover, drag and Reveal ask for source coordinates on every move. Keep a
  // count before each visited 256-column block, local to this alignment.
  const blockSize = 256;
  const prefixes = aligned.map(() => [0]);
  const through = (row: number, column: number): number => {
    if (column < 0) return 0;
    const sequence = aligned[row].sequence;
    const prefix = prefixes[row];
    const block = Math.floor(column / blockSize);
    while (prefix.length <= block) {
      const i = prefix.length - 1;
      prefix.push(prefix[i] + msaResiduesThrough(sequence.slice(i * blockSize, (i + 1) * blockSize), blockSize - 1));
    }
    return prefix[block] + msaResiduesThrough(sequence.slice(block * blockSize, column + 1), column % blockSize);
  };
  /**
   * "pUC19 base 216", "pUC19 bases 216–300" or "gap in pUC19" for one row over
   * columns start..end. Numbers are source coordinates: a region, a reverse
   * complement (numbers then descend) and a rotated origin map back.
   */
  const residueText = (rowIndex: number, start: number, end: number): string => {
    const row = aligned[rowIndex];
    const word = alphabet === "protein" ? "residue" : "base";
    const source = (residue: number): string =>
      msaSourceResidueNumber(residue, stats[rowIndex].length, model.rowSources?.[rowIndex]).toLocaleString();
    const first = through(rowIndex, start - 1) + 1;
    const last = through(rowIndex, end);
    if (last < first) return `gap in ${row.name}`;
    return first === last
      ? `${row.name} ${word} ${source(first)}`
      : `${row.name} ${word}s ${source(first)}–${source(last)}`;
  };
  // With one row against the reference, the summary names the reference
  // stretches the row does not reach, so a partial row never reads as identical.
  const uncomparedText = stats.map(row => formatMsaUncomparedOverhang(row, unit)).filter(Boolean).join(" ");
  const uncoveredText = (uncomparedText ? `; ${uncomparedText}` : "") + ((): string => {
    if (consensus !== undefined || aligned.length !== 2 || stats[1].coverage >= 1) return "";
    const [first, last] = msaResidueSpan(aligned[1].sequence);
    if (first < 0) return "";
    const word = alphabet === "protein" ? "residue" : "base";
    const source = (residue: number): string =>
      msaSourceResidueNumber(residue, stats[0].length, model.rowSources?.[0]).toLocaleString();
    const before = first > 0 ? msaResiduesThrough(reference, first - 1) : 0;
    const stretches = [[1, before], [msaResiduesThrough(reference, last) + 1, stats[0].length]].filter(([a, b]) => a <= b);
    const single = stretches.length === 1 && stretches[0][0] === stretches[0][1];
    return `; ${aligned[1].name} does not cover ${aligned[0].name} ${word}${single ? "" : "s"} `
      + stretches.map(([a, b]) => a === b ? source(a) : `${source(a)}–${source(b)}`).join(" and ");
  })();
  const runStarts: number[] = [];
  for (let col = 0; col < length; col++) {
    if (isDifference[col] && (col === 0 || !isDifference[col - 1])) runStarts.push(col);
  }

  if (consensus === undefined) for (const row of result.directComparisons ?? []) host.createDiv({
    cls: "molbio-msa-direct-notice", text: `${row.name}: ${row.notice}`,
  });
  const root = host.createDiv({ cls: "molbio-msa-tab-grid" });
  root.dataset.msaColorMode = colorMode;
  const applyMetricsCss = (): void => {
    root.style.setProperty("--molbio-msa-tab-cell", `${cellPx}px`);
    if (fontSizePx !== undefined) {
      root.style.setProperty("--molbio-msa-tab-font-size", `${fontSizePx}px`);
    }
  };
  applyMetricsCss();
  const body = root.createDiv({ cls: "molbio-msa-tab-body" });
  const rail = body.createDiv({ cls: "molbio-msa-tab-rail" });
  const colRulerRailEl = rail.createDiv({ cls: "molbio-msa-tab-rail-row is-ruler", text: "Column" });
  const refRulerRailEl = hasReferenceRow
    ? rail.createDiv({
        cls: "molbio-msa-tab-rail-row is-ruler is-ref-ruler",
        text: `${aligned[0].name} ${alphabet === "protein" ? "aa" : "bp"}`,
      })
    : null;
  if (refRulerRailEl) refRulerRailEl.hidden = !showReferenceRuler;
  const viewport = body.createDiv({
    cls: "molbio-msa-tab-viewport",
    attr: {
      tabindex: "0",
      role: "region",
      "aria-label": "Alignment columns. Arrow keys move, Shift extends the selection, ] and [ jump between differences, Escape clears.",
    },
  });
  const spacer = viewport.createDiv({ cls: "molbio-msa-tab-spacer" });
  spacer.style.width = `${length * cellPx}px`;
  const rulerLine = spacer.createDiv({ cls: "molbio-msa-tab-line is-ruler", attr: { "aria-hidden": "true" } });
  const refRulerLine = hasReferenceRow
    ? spacer.createDiv({ cls: "molbio-msa-tab-line is-ruler is-ref-ruler", attr: { "aria-hidden": "true" } })
    : null;
  if (refRulerLine) refRulerLine.hidden = !showReferenceRuler;
  const railRows: HTMLElement[] = [];
  const lines = rows.map((row, rowIndex) => {
    // A narrow rail ellipsizes; the passive hint keeps the full name and statistics.
    const label = rail.createDiv({ cls: `molbio-msa-tab-rail-row ${row.rowClass}` });
    label.dataset.passiveHint = `${row.label} · ${row.sublabel}`;
    label.createSpan({ cls: "molbio-msa-tab-rail-name", text: row.label });
    label.createSpan({ cls: "molbio-msa-tab-rail-sublabel", text: row.sublabel });
    railRows.push(label);
    const line = spacer.createDiv({
      cls: `molbio-msa-tab-line ${row.rowClass}`,
      attr: { role: "row", "aria-label": `${row.label}: ${row.sublabel}` },
    });
    if (rowAligned[rowIndex] >= 0) line.dataset.msaFindRow = String(rowAligned[rowIndex]);
    return line;
  });
  const selectionEl = spacer.createDiv({ cls: "molbio-msa-tab-selection" });
  selectionEl.hidden = true;
  const cursorEl = spacer.createDiv({ cls: "molbio-msa-tab-cursor" });
  cursorEl.style.width = `${cellPx}px`;

  // Dynamic virtualized translation rows (0 extra elements when frame === "off").
  let translationCache: MsaTranslationCodonCache | null = null;
  let translationRailEls: HTMLElement[] = [];
  let translationLineEls: HTMLElement[] = [];
  let activeTranslationFrames: readonly MsaConcreteTranslationFrame[] = [];
  const consensusGridRowIndex = rowAligned.indexOf(-1);

  const rebuildTranslationLanes = (): void => {
    for (const el of translationRailEls) el.remove();
    for (const el of translationLineEls) el.remove();
    translationRailEls = [];
    translationLineEls = [];
    activeTranslationFrames = alphabet === "protein" ? [] : resolveActiveFrames(translationFrame);
    if (activeTranslationFrames.length === 0) {
      translationCache = null;
      return;
    }
    const sourceSeq = translationRowIndex >= 0 && aligned[translationRowIndex]
      ? aligned[translationRowIndex].sequence
      : result.consensus;
    const sourceLabel = translationRowIndex >= 0 && aligned[translationRowIndex]
      ? aligned[translationRowIndex].name
      : "Consensus";
    translationCache = prepareMsaTranslationCodonCache(
      createMsaTranslationCodonCache(sourceSeq),
      translationFrame,
    );
    const anchorRail = railRows[consensusGridRowIndex] ?? colRulerRailEl;
    const anchorLine = lines[consensusGridRowIndex] ?? rulerLine;
    let prevRail: HTMLElement = anchorRail;
    let prevLine: HTMLElement = anchorLine;
    for (const f of activeTranslationFrames) {
      const frameLabel = f > 0 ? `+${f}` : String(f);
      const railRow = doc.createElement("div");
      railRow.className = "molbio-msa-tab-rail-row is-ruler is-translation";
      railRow.dataset.frame = String(f);
      const nameSpan = doc.createElement("span");
      nameSpan.className = "molbio-msa-tab-rail-name";
      nameSpan.textContent = `Frame ${frameLabel}`;
      const subSpan = doc.createElement("span");
      subSpan.className = "molbio-msa-tab-rail-sublabel";
      subSpan.textContent = sourceLabel;
      railRow.append(nameSpan, subSpan);
      prevRail.after(railRow);
      prevRail = railRow;
      translationRailEls.push(railRow);

      const lineRow = doc.createElement("div");
      lineRow.className = `molbio-msa-tab-line is-ruler is-translation ${f < 0 ? "is-reverse" : "is-forward"}`;
      lineRow.dataset.frame = String(f);
      lineRow.setAttribute("aria-label", `Reading frame ${frameLabel} (${sourceLabel})`);
      prevLine.after(lineRow);
      prevLine = lineRow;
      translationLineEls.push(lineRow);
    }
  };
  rebuildTranslationLanes();

  const statusRow = root.createDiv({ cls: "molbio-msa-tab-status-row" });
  const status = statusRow.createSpan({
    cls: "molbio-msa-tab-status",
    attr: { role: "status", "aria-live": "polite" },
  });
  const revealButton = statusRow.createEl("button", {
    cls: "molbio-msa-tab-button molbio-msa-tab-reveal-btn",
    text: "Reveal in Workbench",
    attr: { type: "button" },
  });
  revealButton.hidden = true;
  let activeRevealTarget: { path: string; name: string; bp: number } | null = null;
  revealButton.addEventListener("click", () => {
    if (!options.app || !activeRevealTarget) return;
    void revealMsaBaseInWorkbench(options.app, activeRevealTarget.path, activeRevealTarget.bp);
  });
  const copyButton = statusRow.createEl("button", {
    cls: "molbio-msa-tab-button",
    text: "Copy selection",
    attr: { type: "button" },
  });

  const resolveRevealTarget = (col: number, preferredAlignedRow?: number): { path: string; name: string; bp: number } | null => {
    if (!options.app || col < 0 || col >= length) return null;
    const candidates: number[] = [];
    if (preferredAlignedRow !== undefined && preferredAlignedRow >= 0 && preferredAlignedRow < aligned.length) {
      candidates.push(preferredAlignedRow);
    }
    for (let i = 0; i < aligned.length; i++) {
      if (!candidates.includes(i)) candidates.push(i);
    }
    for (const idx of candidates) {
      const path = rowVaultPaths[idx];
      if (!path) continue;
      const ch = aligned[idx].sequence[col];
      if (ch === undefined || ch === "-" || ch === ".") continue;
      const at = through(idx, col);
      const bp = msaSourceResidueNumber(at, stats[idx].length, model.rowSources?.[idx]);
      return { path, name: aligned[idx].name, bp };
    }
    return null;
  };

  let mountedStart = 0;
  let mountedEnd = 0;
  let msaFind: ReturnType<typeof createMsaFind> | null = null;
  // A hidden tab has no width and reads scrollLeft as 0; keep its place.
  let hidden = false;
  let lastFirst = 0;
  let cursor = 0;
  let anchor = 0;
  let selection: { start: number; end: number } | null = null;
  /** The aligned row and column under the pointer, for its base number. */
  let hover: { row: number; column: number } | null = null;
  let dragPointer: number | null = null;

  const clampColumn = (column: number): number => Math.max(0, Math.min(length - 1, Math.round(column)));
  const visibleColumns = (): number => viewport.clientWidth > 0
    ? Math.max(1, Math.floor(viewport.clientWidth / cellPx))
    : MSA_GRID_FALLBACK_VISIBLE_COLUMNS;
  const firstVisibleColumn = (): number => viewport.clientWidth > 0
    ? Math.max(0, Math.min(length - 1, Math.floor(viewport.scrollLeft / cellPx)))
    : lastFirst;

  const cellClass = (rowIndex: number, ch: string, col: number): string => {
    const gap = ch === "-" || ch === ".";
    const isRefOrComparator = rowAligned[rowIndex] < 0
      ? consensus !== undefined
      : rows[rowIndex].rowClass === "is-reference";
    if (gap) return "molbio-msa-tab-cell is-gap";
    let cls = "molbio-msa-tab-cell";
    if (!isRefOrComparator) {
      if (rows[rowIndex].lowIdentityRegions?.some(([start, end]) => col >= start && col < end)) {
        cls += " molbio-msa-low-identity";
      } else if (msaCompareResidues(ch, reference[col] ?? "-", alphabet) === false) {
        cls += " is-mismatch";
      }
    }
    if (colorMode === "residues") {
      const resCls = msaResidueColorClass(ch, alphabet);
      if (resCls) cls += ` ${resCls}`;
    } else if (colorMode === "conservation") {
      const score = result.conservation[col] ?? 0;
      cls += score >= 0.9 ? " is-conserved-high" : score >= 0.6 ? " is-conserved-med" : " is-conserved-low";
    }
    return cls;
  };

  const mount = (start: number, end: number): void => {
    mountedStart = start;
    mountedEnd = end;
    const inlineFontSize = fontSizePx !== undefined && fontSizePx !== MSA_DEFAULT_FONT_SIZE_PX
      ? `${fontSizePx}px`
      : "";
    rows.forEach((row, rowIndex) => {
      const windowEl = doc.createElement("div");
      windowEl.className = "molbio-msa-tab-window";
      windowEl.style.left = `${start * cellPx}px`;
      const isComparedRow = rowAligned[rowIndex] >= 0 && row.rowClass !== "is-reference";
      for (let col = start; col < end; col++) {
        const ch = row.sequence[col] ?? "-";
        const gap = ch === "-" || ch === ".";
        const cell = doc.createElement("span");
        let cls = cellClass(rowIndex, ch, col);
        const asDot = showMatchDots && isComparedRow && !gap
          && msaCompareResidues(ch, reference[col] ?? "-", alphabet) === true;
        if (asDot) {
          cls += " is-match-dot";
          cell.setAttribute("data-msa-residue", ch);
          cell.textContent = ".";
        } else {
          cell.textContent = ch;
        }
        cell.className = cls;
        cell.setAttribute("data-msa-column", String(col + 1));
        if (inlineFontSize) cell.style.fontSize = inlineFontSize;
        windowEl.appendChild(cell);
      }
      lines[rowIndex].replaceChildren(windowEl);
    });
    const ruler = doc.createElement("div");
    ruler.className = "molbio-msa-tab-window";
    ruler.style.left = `${start * cellPx}px`;
    for (let col = start; col < end; col++) {
      if (col !== 0 && (col + 1) % 10 !== 0) continue;
      const tick = doc.createElement("span");
      tick.className = "molbio-msa-tab-tick";
      tick.style.left = `${(col - start) * cellPx}px`;
      tick.textContent = (col + 1).toLocaleString();
      ruler.appendChild(tick);
    }
    rulerLine.replaceChildren(ruler);

    if (refRulerLine && refBpByCol && showReferenceRuler) {
      const refRuler = doc.createElement("div");
      refRuler.className = "molbio-msa-tab-window";
      refRuler.style.left = `${start * cellPx}px`;
      for (let col = start; col < end; col++) {
        const bp = refBpByCol[col];
        if (!bp || (bp !== 1 && bp % 10 !== 0)) continue;
        const tick = doc.createElement("span");
        tick.className = "molbio-msa-tab-ref-tick";
        tick.style.left = `${(col - start) * cellPx}px`;
        tick.textContent = bp.toLocaleString();
        refRuler.appendChild(tick);
      }
      refRulerLine.replaceChildren(refRuler);
    } else if (refRulerLine) {
      refRulerLine.replaceChildren();
    }

    if (translationCache && activeTranslationFrames.length > 0) {
      const windowStart1 = start + 1;
      const windowEnd1 = end;
      activeTranslationFrames.forEach((f, idx) => {
        const lineEl = translationLineEls[idx];
        if (!lineEl) return;
        const codons = translationCache!.codonsByFrame.get(f) ?? [];
        const win = doc.createElement("div");
        win.className = "molbio-msa-tab-window";
        win.style.left = `${start * cellPx}px`;
        const isReverse = f < 0;
        const frameLabel = f > 0 ? `+${f}` : String(f);
        for (const codon of codons) {
          if (codon.end < windowStart1 || codon.start > windowEnd1) continue;
          const cols = Array.isArray(codon.sourceColumns) && codon.sourceColumns.length > 0
            ? codon.sourceColumns
            : [codon.start, Math.floor((codon.start + codon.end) / 2), codon.end];
          const groupCls = `molbio-msa-translation-${aaGroup(codon.aa)}`;
          const aaFull = AA_THREE_LETTER[codon.aa] ?? codon.aa;
          for (let cIdx = 0; cIdx < cols.length; cIdx++) {
            const col0 = cols[cIdx] - 1;
            if (col0 < start || col0 >= end) continue;
            const span = doc.createElement("span");
            span.className = `molbio-msa-tab-translation-cell ${groupCls}${codon.isStop ? " molbio-msa-translation-stop" : ""}`;
            span.style.left = `${(col0 - start) * cellPx}px`;
            if (inlineFontSize) span.style.fontSize = inlineFontSize;
            const role = cIdx === 0 ? "start" : cIdx === cols.length - 1 ? "end" : "middle";
            if (codon.isStop) span.textContent = "*";
            else if (role === "start") span.textContent = isReverse ? "◀" : codon.aa;
            else if (role === "middle") span.textContent = codon.aa;
            else span.textContent = isReverse ? codon.aa : "▶";
            span.dataset.passiveHint = `${codon.codon} → ${codon.aa} (${aaFull}), frame ${frameLabel}`;
            win.appendChild(span);
          }
        }
        lineEl.replaceChildren(win);
      });
    }
    paintMsaFindHit(root, msaFind?.current() ?? null);
  };

  const ensureMounted = (force = false): void => {
    if (length === 0) return;
    if (!options.windowed) {
      if (force || mountedEnd === 0) mount(0, length);
      return;
    }
    const visible = visibleColumns();
    const first = firstVisibleColumn();
    const half = Math.floor(visible / 2);
    const stale = force
      || mountedEnd === mountedStart
      || (first - half < mountedStart && mountedStart > 0)
      || (first + visible + half > mountedEnd && mountedEnd < length);
    if (!stale) return;
    mount(Math.max(0, first - visible), Math.min(length, first + 2 * visible));
  };

  const sync = (force = false): void => {
    if (viewport.clientWidth === 0) {
      hidden = true;
      return;
    }
    if (hidden) {
      hidden = false;
      force = true;
      if (Math.floor(viewport.scrollLeft / cellPx) !== lastFirst) viewport.scrollLeft = lastFirst * cellPx;
    }
    ensureMounted(force);
    // Overscan keeps ticks mounted across small scrolls. Hide a whole label
    // whenever either edge crosses the scrollport, including fractional cells.
    const left = viewport.scrollLeft;
    const right = left + viewport.clientWidth;
    for (const tick of Array.from(rulerLine.querySelectorAll<HTMLElement>(".molbio-msa-tab-tick"))) {
      const x = mountedStart * cellPx + Number.parseFloat(tick.style.left);
      tick.style.visibility = x < left || x + tick.offsetWidth > right ? "hidden" : "";
    }
    if (refRulerLine && showReferenceRuler) {
      for (const tick of Array.from(refRulerLine.querySelectorAll<HTMLElement>(".molbio-msa-tab-ref-tick"))) {
        const x = mountedStart * cellPx + Number.parseFloat(tick.style.left);
        tick.style.visibility = x < left || x + tick.offsetWidth > right ? "hidden" : "";
      }
    }
    lastFirst = firstVisibleColumn();
    options.onViewport?.(lastFirst, visibleColumns());
  };

  const paint = (): void => {
    cursorEl.style.left = `${cursor * cellPx}px`;
    if (selection) {
      selectionEl.hidden = false;
      selectionEl.style.left = `${selection.start * cellPx}px`;
      selectionEl.style.width = `${(selection.end - selection.start + 1) * cellPx}px`;
      const count = selection.end - selection.start + 1;
      const range = count === 1
        ? `Column ${(selection.start + 1).toLocaleString()}`
        : `Columns ${(selection.start + 1).toLocaleString()}–${(selection.end + 1).toLocaleString()} · ${countLabel(count, "column", "columns")}`;
      status.textContent = [range, ...(consensus === undefined ? [residueText(0, selection.start, selection.end)] : []), differenceText(selection.start, selection.end)].join(" · ");
    } else {
      selectionEl.hidden = true;
      status.textContent = length > 0 ? `Against ${consensus === undefined ? aligned[0]?.name ?? "the reference" : "the consensus"}: ${differenceText(0, length - 1)}${uncoveredText}` : "No columns";
    }
    // The pointer's column, with the reference's base and the hovered row's, until it leaves.
    if (hover && dragPointer === null) {
      status.textContent = [`Column ${(hover.column + 1).toLocaleString()}`, ...(consensus === undefined ? [residueText(0, hover.column, hover.column)] : []),
        ...(hover.row > 0 || consensus !== undefined ? [residueText(hover.row, hover.column, hover.column)] : [])].join(" · ");
    }
    activeRevealTarget = resolveRevealTarget(selection ? selection.start : cursor);
    if (activeRevealTarget) {
      revealButton.hidden = false;
      revealButton.textContent = `Reveal in Workbench (${activeRevealTarget.name} bp ${activeRevealTarget.bp.toLocaleString()})`;
    } else {
      revealButton.hidden = true;
    }
    copyButton.disabled = selection === null;
  };

  const scrollToColumn = (column: number): void => {
    lastFirst = clampColumn(column);
    viewport.scrollLeft = lastFirst * cellPx;
    sync();
  };
  msaFind = createMsaFind(root, aligned, alphabet, hit => {
    if (hit) {
      scrollToColumn(hit.start);
      const line = lines[rowAligned.indexOf(hit.row)];
      const scrollHost = host.closest<HTMLElement>(".view-content") ?? host;
      if (line && scrollHost.clientHeight > 0) {
        const bounds = scrollHost.getBoundingClientRect();
        const row = line.getBoundingClientRect();
        if (row.top < bounds.top) scrollHost.scrollTop += row.top - bounds.top;
        else if (row.bottom > bounds.bottom) scrollHost.scrollTop += row.bottom - bounds.bottom;
      }
    }
    paintMsaFindHit(root, hit);
  }, hasReferenceRow ? {
    referenceRow: {
      name: aligned[0].name,
      sequence: reference,
      length: stats[0]?.length ?? 0,
      source: model.rowSources?.[0],
    },
  } : undefined);
  root.insertBefore(msaFind.root, body);
  const unbindFind = bindMsaFindShortcut(host, msaFind, options.app);

  // Keep `column` on screen. A neighbouring step scrolls by one column; a jump
  // leaves a third of a screen of context before the target.
  const reveal = (column: number): void => {
    const first = firstVisibleColumn();
    const visible = visibleColumns();
    if (column >= first && column < first + visible) return;
    if (column === first - 1) scrollToColumn(column);
    else if (column === first + visible) scrollToColumn(column - visible + 1);
    else scrollToColumn(column - Math.floor(visible / 3));
  };

  const moveCursor = (column: number, extend: boolean): void => {
    hover = null;
    cursor = clampColumn(column);
    if (extend) {
      selection = { start: Math.min(anchor, cursor), end: Math.max(anchor, cursor) };
    } else {
      anchor = cursor;
      selection = { start: cursor, end: cursor };
    }
    reveal(cursor);
    paint();
  };

  const jumpToDifference = (direction: 1 | -1): boolean => {
    // Before any selection the cursor has not visited column 1, so a run there is next.
    const target = direction > 0
      ? runStarts.find((col) => col > cursor || (selection === null && col === cursor))
      : [...runStarts].reverse().find((col) => col < cursor);
    if (target === undefined) {
      status.textContent = direction > 0 ? "No later difference" : "No earlier difference";
      return false;
    }
    moveCursor(target, false);
    return true;
  };

  viewport.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey || length === 0) return;
    const page = visibleColumns();
    switch (event.key) {
      case "ArrowLeft": moveCursor(cursor - 1, event.shiftKey); break;
      case "ArrowRight": moveCursor(cursor + 1, event.shiftKey); break;
      case "PageUp": moveCursor(cursor - page, event.shiftKey); break;
      case "PageDown": moveCursor(cursor + page, event.shiftKey); break;
      case "Home": moveCursor(0, event.shiftKey); break;
      case "End": moveCursor(length - 1, event.shiftKey); break;
      case "]": jumpToDifference(1); break;
      case "[": jumpToDifference(-1); break;
      case "Escape":
        if (!selection) return;
        selection = null;
        paint();
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  });

  const columnFromPointer = (event: PointerEvent): number =>
    clampColumn(Math.floor((event.clientX - spacer.getBoundingClientRect().left) / cellPx));
  spacer.addEventListener("pointerdown", (event: PointerEvent) => {
    if (event.button !== 0 || length === 0) return;
    dragPointer = event.pointerId;
    anchor = cursor = columnFromPointer(event);
    selection = { start: cursor, end: cursor };
    viewport.focus({ preventScroll: true });
    spacer.setPointerCapture?.(event.pointerId);
    paint();
  });
  spacer.addEventListener("pointermove", (event: PointerEvent) => {
    // Hovering a sequence row shows its base number beside the reference's.
    const line = (event.target as Element | null)?.closest?.(".molbio-msa-tab-line");
    const rowIndex = line ? lines.indexOf(line as HTMLDivElement) : -1;
    const alignedIndex = rowIndex < 0 ? -1 : rowAligned[rowIndex];
    const nextHover = alignedIndex < 0 || length === 0 ? null : { row: alignedIndex, column: columnFromPointer(event) };
    if (nextHover?.row !== hover?.row || nextHover?.column !== hover?.column) {
      hover = nextHover;
      if (dragPointer !== event.pointerId) paint();
    }
    if (dragPointer !== event.pointerId) return;
    cursor = columnFromPointer(event);
    selection = { start: Math.min(anchor, cursor), end: Math.max(anchor, cursor) };
    paint();
  });
  const endDrag = (event: PointerEvent): void => {
    if (dragPointer !== event.pointerId) return;
    if (spacer.hasPointerCapture?.(event.pointerId)) spacer.releasePointerCapture(event.pointerId);
    dragPointer = null;
  };
  spacer.addEventListener("pointerup", endDrag);
  spacer.addEventListener("pointerleave", () => {
    if (!hover) return;
    hover = null;
    paint();
  });
  spacer.addEventListener("pointercancel", endDrag);
  spacer.addEventListener("contextmenu", (event: MouseEvent) => {
    if (!options.app || typeof Menu !== "function" || length === 0) return;
    const col = clampColumn(Math.floor((event.clientX - spacer.getBoundingClientRect().left) / cellPx));
    const line = (event.target as Element | null)?.closest?.(".molbio-msa-tab-line");
    const rowIndex = line ? lines.indexOf(line as HTMLDivElement) : -1;
    const alignedIndex = rowIndex < 0 ? undefined : rowAligned[rowIndex];
    const target = resolveRevealTarget(col, alignedIndex);
    if (!target) return;
    event.preventDefault();
    const menu = new Menu();
    menu.addItem((item) => {
      item
        .setTitle(`Reveal in Workbench (${target.name} bp ${target.bp.toLocaleString()})`)
        .setIcon("external-link")
        .onClick(() => {
          if (options.app) void revealMsaBaseInWorkbench(options.app, target.path, target.bp);
        });
    });
    menu.showAtMouseEvent(event);
  });

  copyButton.addEventListener("click", () => {
    if (!selection) return;
    const { start, end } = selection;
    const fasta = aligned
      .map((row) => `>${row.name} columns ${start + 1}-${end + 1}\n${row.sequence.slice(start, end + 1)}`)
      .join("\n");
    const copying = options.copyExport ? options.copyExport(fasta)
      : Promise.reject(new Error("Open the alignment from a vault note before copying."));
    copying.then(() => {
      notify.copied(`${countLabel(end - start + 1, "column", "columns")} from ${countLabel(aligned.length, "sequence", "sequences")}`);
    }).catch(() => {
      notify.warn("Could not copy to clipboard.");
    });
  });

  let frame = 0;
  const onScroll = (): void => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      sync();
    });
  };
  viewport.addEventListener("scroll", onScroll, { passive: true });
  const ResizeObserverCtor = (doc.defaultView as (Window & typeof globalThis) | null)?.ResizeObserver;
  const resizeObserver = ResizeObserverCtor ? new ResizeObserverCtor(() => sync(true)) : null;
  resizeObserver?.observe(viewport);

  sync(true);
  paint();

  return {
    root,
    viewport,
    firstVisibleColumn,
    visibleColumns,
    scrollToColumn,
    goToColumn: (column: number) => moveCursor(column, false),
    goToBase: (rowIndex: number, base: number) => {
      // Source numbers, as the status shows them: the inverse of msaSourceResidueNumber.
      const sequence = aligned[rowIndex]?.sequence ?? "";
      let residue = 0;
      for (let col = 0; col < sequence.length; col++) {
        if (sequence[col] === "-" || sequence[col] === ".") continue;
        if (msaSourceResidueNumber(++residue, stats[rowIndex].length, model.rowSources?.[rowIndex]) !== base) continue;
        moveCursor(col, false);
        return true;
      }
      return false;
    },
    jumpToDifference,
    setColorMode: (mode: MsaColorMode) => {
      if (colorMode === mode) return;
      colorMode = mode;
      root.dataset.msaColorMode = colorMode;
      ensureMounted(true);
    },
    setShowMatchDots: (show: boolean) => {
      if (showMatchDots === show) return;
      showMatchDots = show;
      ensureMounted(true);
    },
    setShowReferenceRuler: (show: boolean) => {
      if (!refRulerRailEl || !refRulerLine || showReferenceRuler === show) return;
      showReferenceRuler = show;
      refRulerRailEl.hidden = !show;
      refRulerLine.hidden = !show;
      sync(true);
    },
    setTranslation: (frame: MsaTranslationFrame, rowIndex?: number) => {
      const nextRow = rowIndex ?? translationRowIndex;
      if (translationFrame === frame && translationRowIndex === nextRow) return;
      translationFrame = frame;
      translationRowIndex = nextRow;
      rebuildTranslationLanes();
      ensureMounted(true);
    },
    setMetrics: (metrics: MsaFontMetrics) => {
      if (metrics.cellPx === cellPx && metrics.fontSizePx === fontSizePx) return;
      const first = firstVisibleColumn();
      cellPx = metrics.cellPx;
      fontSizePx = metrics.fontSizePx;
      applyMetricsCss();
      spacer.style.width = `${length * cellPx}px`;
      cursorEl.style.width = `${cellPx}px`;
      viewport.scrollLeft = first * cellPx;
      lastFirst = first;
      sync(true);
      paint();
    },
    mountedCellCount: () => rows.length * (mountedEnd - mountedStart),
    layout: () => sync(true),
    destroy: () => {
      unbindFind();
      resizeObserver?.disconnect();
      if (frame) cancelAnimationFrame(frame);
      viewport.removeEventListener("scroll", onScroll);
    },
  };
}

/**
 * Resolve the first saved `molbio-msa` block into the compact entity summary
 * consumed by the Workbench header and Properties rail.
 */
export function summarizeSavedWorkbenchMsa(
  source: string,
  sourcePath = "active note",
): WorkbenchMsaSummary | null {
  const block = extractWorkbenchMsaBlockSlices(source)
    .find((candidate) => candidate.kind === "molbio-msa");
  if (!block) return null;
  const parsed = parseMsaBlockReviewModel(block.body);
  if (!parsed.ok) return null;
  const { result, title, backend, treeMethod, treeSource } = parsed.model;
  const conservation = msaConservationIdentity(result);
  return {
    title,
    source: sourcePath,
    alphabet: formatMsaAlphabetLabel(result.aligned, result.alphabet),
    sequenceCount: result.aligned.length,
    columnCount: result.consensus.length,
    conservedPercent: conservation === null ? null : conservation * 100,
    ...(result.ambiguousPositions ? { ambiguousPositions: result.ambiguousPositions } : {}),
    alignmentMethod: backend || "not recorded",
    tree: result.guideTree
      ? `${treeSource || "linked"} · ${treeMethod || "not recorded"}`
      : "none",
  };
}

function createSourceReportHost(
  parent: HTMLElement,
  label: string,
  primary = false,
): { root: HTMLElement; body: HTMLElement } {
  const root = parent.createDiv({
    cls: `molbio-molecular-workbench-msa-source-report${primary ? " is-primary" : ""}`,
  });
  const header = root.createDiv({ cls: "molbio-molecular-workbench-msa-source-report-header" });
  header.createSpan({ text: label });
  const body = root.createDiv({ cls: "molbio-molecular-workbench-msa-source-report-body" });
  return { root, body };
}

function createDeferredCoordinateOverview(
  parent: HTMLElement,
  subtitle: string,
  render: (host: HTMLElement) => void,
): HTMLDetailsElement {
  // The Workbench host uses this marker to reserve a persistent row for the
  // optional overview. Without it, the summary can land just below the
  // viewer's scrollport and look like a missing feature.
  parent.classList.add("has-coordinate-overview");
  const details = parent.createEl("details", {
    cls: "molbio-molecular-workbench-msa-overview-disclosure",
  });
  const summary = details.createEl("summary", {
    cls: "molbio-molecular-workbench-msa-overview-summary",
  });
  const icon = summary.createSpan({ cls: "molbio-molecular-workbench-msa-overview-icon" });
  setIcon(icon, "table-properties");
  const copy = summary.createSpan({ cls: "molbio-molecular-workbench-msa-overview-copy" });
  copy.createSpan({ cls: "molbio-molecular-workbench-msa-overview-title", text: "Coordinate overview" });
  copy.createSpan({ cls: "molbio-molecular-workbench-msa-overview-subtitle", text: subtitle });
  summary.createSpan({
    cls: "molbio-molecular-workbench-msa-overview-state",
    text: "Optional",
  });

  let rendered = false;
  details.addEventListener("toggle", () => {
    if (!details.open || rendered) return;
    rendered = true;
    const host = details.createDiv({ cls: "molbio-molecular-workbench-msa-review-host" });
    render(host);
  });
  return details;
}

function renderMsaReviewUnavailable(parent: HTMLElement, title: string, message: string): void {
  const empty = parent.createDiv({ cls: "molbio-molecular-workbench-msa-review-unavailable" });
  empty.createSpan({ cls: "molbio-molecular-workbench-msa-review-unavailable-title", text: title });
  empty.createSpan({ text: message });
}

function normalizeBaseClass(base: string, alphabet: MsaAlphabet = "dna"): string {
  const upper = base.toUpperCase();
  if (alphabet === "protein") {
    if (upper === "-" || upper === "−") return "is-base-gap";
    if (upper === "X" || upper === "B" || upper === "J" || upper === "Z" || upper === "?") {
      return "is-base-n";
    }
    return "is-residue";
  }
  if (upper === "A") return "is-base-a";
  if (upper === "C") return "is-base-c";
  if (upper === "G") return "is-base-g";
  if (upper === "T" || upper === "U") return "is-base-t";
  if (upper === "-" || upper === "−") return "is-base-gap";
  return "is-base-n";
}

function rulerTickInterval(length: number): number {
  if (length <= 160) return 10;
  if (length <= 800) return 50;
  if (length <= 2500) return 100;
  if (length <= 8000) return 500;
  return 1000;
}

function clampBp(value: number, max: number): number {
  return Math.max(1, Math.min(max, Math.round(value)));
}

export function noteSupportsWorkbenchMsa(app: App, file: TFile | null, source: string): boolean {
  if (file && extractWorkbenchMsaBlockSlices(source).length > 0) return true;
  if (!file) return false;
  if (readVerificationsList(app, file).msaPaths.length > 0) return true;
  return findReverseVerificationLinks(app, file.path).length > 0;
}

async function resolveWorkbenchMsaBlocks(
  app: App,
  file: TFile | null,
  source: string,
  signal: AbortSignal,
): Promise<WorkbenchMsaBlock[]> {
  const localBlocks = extractWorkbenchMsaBlocks(source, file, "active-note");
  if (!file) return preferredBlockFirst(localBlocks, pickPreferredBlock(localBlocks));

  const linkedPaths = uniqueStrings([
    ...readVerificationsList(app, file).msaPaths,
    ...findReverseVerificationLinks(app, file.path),
  ]);
  const linkedBlocks: WorkbenchMsaBlock[] = [];

  for (const path of linkedPaths) {
    if (signal.aborted) return [];
    const linked = app.vault.getAbstractFileByPath(path);
    if (!(linked instanceof TFile) || linked.extension.toLowerCase() !== "md") continue;
    let linkedSource = "";
    try {
      linkedSource = await app.vault.cachedRead(linked);
    } catch {
      continue;
    }
    linkedBlocks.push(...extractWorkbenchMsaBlocks(linkedSource, linked, "linked-note"));
  }

  const all = [...localBlocks, ...linkedBlocks];
  const preferred = pickPreferredBlock(localBlocks) ?? pickPreferredBlock(linkedBlocks);
  return preferredBlockFirst(all, preferred);
}

function extractWorkbenchMsaBlocks(
  source: string,
  file: TFile | null,
  origin: WorkbenchMsaOrigin,
): WorkbenchMsaBlock[] {
  if (!file) return [];
  const blocks = extractWorkbenchMsaBlockSlices(source);
  if (blocks.length === 0) return [];
  const sourceRevision = captureSangerSourceRevision(file.path, source, file.stat);
  return blocks.map((block) => ({
    ...block,
    file,
    sourcePath: file.path,
    sourceRevision,
    origin,
  }));
}

function pickPreferredBlock(blocks: WorkbenchMsaBlock[]): WorkbenchMsaBlock | null {
  return (
    blocks.find((block) => block.kind === "molbio-sanger-msa")
    ?? blocks.find((block) => block.kind === "molbio-msa")
    ?? blocks.find((block) => block.kind === "sanger")
    ?? null
  );
}

function preferredBlockFirst(
  blocks: WorkbenchMsaBlock[],
  preferred: WorkbenchMsaBlock | null,
): WorkbenchMsaBlock[] {
  if (!preferred) return blocks;
  return [preferred, ...blocks.filter((block) => block !== preferred)];
}

function workbenchMsaBlockLabel(block: WorkbenchMsaBlock, ordinal?: number): string {
  const kind = block.kind === "molbio-sanger-msa"
    ? "Sanger verification"
    : block.kind === "molbio-msa"
      ? "Multiple sequence alignment"
      : "Sanger trace";
  const origin = block.origin === "linked-note" ? "linked · " : "";
  const suffix = ordinal !== undefined ? ` (#${ordinal})` : "";
  return `${kind} · ${origin}${block.file.basename}${suffix}`;
}

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function renderOpenSourceButton(parent: HTMLElement, app: App, file: TFile): void {
  const button = parent.createEl("button", {
    cls: "molbio-molecular-workbench-button molbio-molecular-workbench-msa-open",
    attr: {
      type: "button",
      "aria-label": "Open source: Sanger/MSA source note",
    },
  });
  button.dataset.passiveHint = "Open source note";
  setIcon(button.createSpan({ cls: "molbio-molecular-workbench-button-icon" }), "file-text");
  button.createSpan({ text: "Open source" });
  button.addEventListener("click", () => {
    void revealWorkbenchFile(app, file);
  });
}

function renderOpenInTabButton(parent: HTMLElement, block: WorkbenchMsaBlock): void {
  const button = parent.createEl("button", {
    cls: "molbio-molecular-workbench-button molbio-molecular-workbench-msa-open",
    attr: {
      type: "button",
      "aria-label": "Open in tab: this alignment at full width",
    },
  });
  button.dataset.passiveHint = "Open this alignment in a full-width tab";
  setIcon(button.createSpan({ cls: "molbio-molecular-workbench-button-icon" }), "align-start-horizontal");
  button.createSpan({ text: "Open in tab" });
  button.addEventListener("click", () => {
    const host = msaAlignmentTabHost();
    if (!host) {
      notify.warn("The alignment tab is not available. Reload MolBio, then try again.");
      return;
    }
    host.openPath(block.file.path, block.body);
  });
}

export function renderMsaEmpty(parent: HTMLElement, message: string, app?: App, file?: TFile | null): void {
  const empty = parent.createDiv({ cls: "molbio-molecular-workbench-msa-empty" });
  const icon = empty.createSpan({ cls: "molbio-molecular-workbench-msa-empty-icon" });
  setIcon(icon, "align-start-horizontal");
  empty.createSpan({ text: message });
  if (!app) return;
  const actionsEl = empty.createDiv({ cls: "molbio-molecular-workbench-msa-empty-actions" });
  const alignBtn = actionsEl.createEl("button", {
    cls: "mod-cta molbio-molecular-workbench-button",
    text: "Align sequences…",
    attr: { type: "button" },
  });
  alignBtn.addEventListener("click", () => {
    void import("./msa-modal").then(({ MsaModal }) => {
      const plugin = getMolBioPlugin<{ alignmentClient?: unknown; settings?: { alignmentChunkSize?: number } }>(
        (app as App & { plugins?: { plugins?: Record<string, { alignmentClient?: unknown; settings?: { alignmentChunkSize?: number } }> } }).plugins?.plugins,
      );
      new MsaModal({
        app,
        sourcePaths: file ? [file.path] : undefined,
        alignmentClient: plugin?.alignmentClient as never,
        chunkSize: plugin?.settings?.alignmentChunkSize,
      }).open();
    }).catch((err) => notify.error("Open MSA", err));
  });
  const sangerBtn = actionsEl.createEl("button", {
    cls: "molbio-molecular-workbench-button",
    text: "Build Sanger MSA…",
    attr: { type: "button" },
  });
  sangerBtn.addEventListener("click", () => {
    // No Sanger alignment exists on this note yet, so it is the reference to align reads
    // against. A target note path would make Step 2 default to "Update", which cannot build.
    void openSangerMsaBuilder(app, { reference: file ?? null });
  });
}
