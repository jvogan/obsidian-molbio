import { viewAction } from "./view-action";
import { App, Menu, TFile, setIcon, type MarkdownPostProcessorContext } from "obsidian";
import { countLabel } from "../util/i18n";
import { findReverseVerificationLinks } from "../connections-vault-facts";
import {
  formatMsaAlphabetLabel,
  msaDisplayNames,
  msaNameEvidence,
  msaSerializedArtifacts,
  type MsaAlphabet,
} from "../plasmid/msa";
import { createMsaZoom, type MsaZoomEdge } from "./msa-zoom";
import { msaFrameControls } from "./msa-frame-controls";
import { createMsaAnnotationTracks, type MsaAnnotationControls } from "./msa-annotation-tracks";
import { restoreSampleMsaSources } from "./msa-sample-sources";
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
import { readVerificationsList } from "../vault-metadata";
import { getMolBioPlugin } from "../plugin-id";
import { copyStandaloneExport, StandaloneExportCancelled } from "../standalone-export-privacy";
import { parseMsaBlockReviewModel, type MsaBlockReviewModel } from "./msa-block-review-model";
import { renderSangerBlock } from "./sanger-block-view";
import { mountSangerMsaViewer, openSangerMsaBuilder, type SangerMsaPrebuiltDocument } from "./sanger-msa";
import { alignAllReadsAsync } from "./sanger-msa/sanger-msa-aligner";
import { buildAlignedCells, displayBaseForQuality, formatIdentityPct, qualityClass } from "./sanger-msa/sanger-msa-layout";
import { buildSangerMSADocument, computeSangerDocumentConsensus, type TranslatedCodon } from "./sanger-msa/sanger-msa-document";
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
  msaReadConflicts,
  msaReferenceRows,
  msaResidueColorClass,
  msaResidueSpan,
  msaResiduesThrough,
  msaRowBaseIdentity,
  msaSourceResidueNumber,
  type MsaColorMode,
} from "./msa-result-overview";
import { msaCompareResidues, msaIsDefiniteResidue } from "../plasmid/msa-conservation";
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
  msaIndex: number;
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
  inputNames?: readonly string[],
): (string | null)[] {
  const out: (string | null)[] = aligned.map(() => null);
  if (!Array.isArray(sourceRevisions) || sourceRevisions.length === 0) return out;
  const entries = sourceRevisions
    .map((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const rec = entry as { path?: unknown; binary?: unknown; rowName?: unknown };
      if (typeof rec.path !== "string" || !rec.path.trim() || rec.binary === true) return null;
      const path = rec.path.trim();
      if (!/\.md$/i.test(path)) return null;
      const exists = !app || app.vault.getAbstractFileByPath(path) instanceof TFile;
      if (!exists) return null;
      const stem = (path.split("/").pop() ?? path).replace(/\.md$/i, "").toLowerCase();
      return { path, stem, rowName: typeof rec.rowName === "string" ? rec.rowName : undefined };
    })
    .filter((entry) => entry !== null);
  if (entries.length === 0) return out;

  // A named source is never a positional fallback for a pasted row, even if
  // the user chose a different reference or the names share a basename.
  if (entries.some(entry => entry.rowName !== undefined)) {
    return aligned.map((row, index) => {
      const matches = entries.filter(entry => entry.rowName === (inputNames?.[index] ?? row.name));
      return matches.length === 1 ? matches[0].path : null;
    });
  }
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
    const rec = item as {
      name?: unknown;
      orientation?: unknown;
      rotation?: unknown;
      orientationUndecided?: unknown;
      placementAmbiguous?: unknown;
      rotationAmbiguous?: unknown;
    };
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "";
    if (!name) continue;
    const parts: string[] = [];
    if (rec.orientation === "reverse-complement") parts.push("reverse-complemented");
    if (rec.orientationUndecided === true) parts.push("automatic orientation undecided");
    if (rec.placementAmbiguous === true) parts.push("multiple equivalent fragment placements");
    if (rec.rotationAmbiguous === true) parts.push("multiple equivalent circular origins");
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

export function msaSelectionCopy(app: App, file: TFile, saved: MsaBlockReviewModel, names: readonly string[]) {
  return (content: string, index: number | null) => copyStandaloneExport(app, privacy => {
    // Short fragments may have lost all identifying text. Screen the original
    // row first, or every contributing row for the consensus.
    if (privacy.references.length) {
      const one = index !== null && index >= 0;
      const aligned = one ? [saved.result.aligned[index]] : saved.result.aligned;
      const screened = msaSerializedArtifacts({ aligned, guideTree: "" }, privacy, one ? [names[index]] : names,
        name => msaNameEvidence(name, saved.inputAdjustments, saved.displayNames));
      if (screened.rows.length !== aligned.length) {
        notify.warn("This selection contains a private row and was not copied.");
        throw new StandaloneExportCancelled();
      }
    }
    return content;
  }, [file.path]);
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
  await restoreSampleMsaSources(app, block.file, saved);
  if (signal.aborted) return;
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
  const rowVaultPaths = resolveMsaRowVaultPaths(app, aligned, saved.sourceRevisions, saved.inputNames);
  const overview = createMsaOverview(
    surface.ownerDocument,
    result.aligned,
    (column) => grid.scrollToColumn(column),
    result.alphabet,
    { windowColumns: 100, perRow: true, consensus: msaComparisonConsensus(result) },
  );

  let grid: MsaCoordinateGrid;
  const translation = result.alphabet === "protein" ? {} : msaFrameControls(
    surface, result, () => grid, prepare => {
      const toggle = controls.createEl("button", {
        cls: "molbio-msa-tab-button", text: "Translation", attr: { type: "button", "aria-expanded": "false" },
      });
      const panel = surface.createDiv({ cls: "molbio-msa-tab-tools" });
      const close = () => { panel.hidden = true; toggle.setAttribute("aria-expanded", "false"); };
      const open = () => { panel.hidden = false; toggle.setAttribute("aria-expanded", "true"); };
      close();
      toggle.addEventListener("click", () => {
        if (!panel.hidden) return close();
        prepare();
        open();
      });
      panel.addEventListener("keydown", event => {
        if (event.key === "Escape") {
          event.stopPropagation();
          close();
          toggle.focus({ preventScroll: true });
        }
      });
      return { panel, open, close };
    }, controls, block.file.path, block.msaIndex,
  );
  grid = renderMsaCoordinateGrid(surface, model, {
    ...translation,
    app,
    copyExport: msaSelectionCopy(app, block.file, saved, names),
    cellPx: metrics.cellPx,
    fontSizePx: metrics.fontSizePx,
    windowed: true,
    rowVaultPaths,
    zoomHost: controls,
    overview,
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
  copyExport?: (content: string, row: number | null) => Promise<void>;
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
  annotationControls?: MsaAnnotationControls;
  /** Offer a shortcut to the saved tab's existing display controls. */
  onShowTranslation?: (rowIndex: number, range: MsaDisplayRange) => void;
  /** Completed gestures only. Layout and display changes do not move the selection. */
  onSelectionChange?: (rowIndex: number | null, range: MsaDisplayRange | null) => void;
  findTools?: { panel: HTMLElement; open(): void };
  zoomHost?: HTMLElement;
  overview?: HTMLElement;
  /** First visible column (0-based) and the visible column count, after each scroll or resize. */
  onViewport?: (firstColumn: number, visibleColumns: number) => void;
}

/** Inclusive, zero-based display columns. The underlying row is unchanged. */
export interface MsaDisplayRange { start: number; end: number }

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
  setTranslation(frame: MsaTranslationFrame, rowIndex?: number, range?: MsaDisplayRange): void;
  rowSelection(): { row: number; range: MsaDisplayRange } | null;
  setMetrics(metrics: MsaFontMetrics): void;
  mountedCellCount(): number;
  /** Remount after the viewport changes size. */
  layout(): void;
  destroy(): void;
}

interface MsaGridRow {
  label: string;
  sublabel: string;
  compactDetail?: string;
  sequence: string;
  rowClass: string;
  lowIdentityRegions?: [number, number][];
}

/** Page size for keys while the viewport has no layout yet, such as in a background tab. */
const MSA_GRID_FALLBACK_VISIBLE_COLUMNS = 100;
let nextGridId = 0;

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
  let translationRange: MsaDisplayRange | undefined;
  const rowVaultPaths = options.rowVaultPaths ?? [];
  let doc = host.ownerDocument;
  let viewWindow = doc.defaultView;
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
    const identity = formatMsaRowIdentity(msaRowBaseIdentity(aligned[index].sequence, reference, alphabet));
    rows.push({
      label: rowName(index),
      // Identity base against base, as the dialog shows it; gaps are in the differences.
      sublabel: `${rowStats.lowIdentityRegions?.length ? "Low identity spans · " : ""}${rowStats.length.toLocaleString()} ${unit} · ${formatMsaReferenceDifferences(rowStats, unit)} · ${identity} · ${formatMsaPercent(rowStats.coverage)} coverage`,
      compactDetail: rowStats.lowIdentityRegions?.length ? "Low identity spans"
        : rowStats.coverage < 1 ? `${formatMsaPercent(rowStats.coverage)} coverage`
        : `${rowStats.length.toLocaleString()} ${unit} · ${identity} identity`,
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
  const conflicts = msaReadConflicts(aligned, alphabet, reference);
  const conflictPrefix = new Int32Array(length + 1);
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
    isDifference[col] = substitution | gap | conflicts[col];
    conflictPrefix[col + 1] = conflictPrefix[col] + conflicts[col];
    substitutionPrefix[col + 1] = substitutionPrefix[col] + substitution;
    gapPrefix[col + 1] = gapPrefix[col] + gap;
  }
  /** Substitutions and gaps in columns start..end (0-based, inclusive), by column. */
  const differenceText = (start: number, end: number): string => {
    const substitutions = substitutionPrefix[end + 1] - substitutionPrefix[start];
    const gaps = gapPrefix[end + 1] - gapPrefix[start];
    const disputed = conflictPrefix[end + 1] - conflictPrefix[start];
    // With one row against the reference, a column is one residue.
    return compared.length === 1
      ? formatMsaReferenceDifferences({ substitutions, gaps }, unit)
      : `${countLabel(substitutions, "column", "columns")} with substitutions, ${countLabel(gaps, "column", "columns")} with gaps`
        + (disputed ? " · Rows disagree at " + countLabel(disputed, "ambiguous position", "ambiguous positions") : "");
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
  const colRulerRailEl = rail.createDiv({ cls: "molbio-msa-tab-rail-row is-ruler", text: "Column ruler" });
  const refRulerRailEl = hasReferenceRow
    ? rail.createDiv({
        cls: "molbio-msa-tab-rail-row is-ruler is-ref-ruler",
        text: `${aligned[0].name} ${alphabet === "protein" ? "aa" : "bp"}`,
      })
    : null;
  if (refRulerRailEl) refRulerRailEl.hidden = !showReferenceRuler;
  // Obsidian shows aria-label as a floating tooltip. Label grid content by
  // reference so the pointer can rest on a cell without obscuring the rows.
  const gridId = `molbio-alignment-${++nextGridId}`;
  body.createSpan({ text: "Alignment", attr: { id: gridId, hidden: "" } });
  const viewport = body.createDiv({
    cls: "molbio-msa-tab-viewport",
    attr: {
      tabindex: "0",
      role: "region",
      "aria-labelledby": gridId,
      "aria-description": "Drag in a row or across the ruler for all rows. Up and Down choose rows, Shift extends the selection, ] and [ jump between differences, Escape clears.",
    },
  });
  const spacer = viewport.createDiv({ cls: "molbio-msa-tab-spacer" });
  spacer.style.width = `${length * cellPx}px`;
  const rulerLine = spacer.createDiv({ cls: "molbio-msa-tab-line is-ruler", attr: { "aria-hidden": "true" } });
  rulerLine.dataset.passiveHint = "Drag across the ruler to select columns in all rows";
  const refRulerLine = hasReferenceRow
    ? spacer.createDiv({ cls: "molbio-msa-tab-line is-ruler is-ref-ruler", attr: { "aria-hidden": "true" } })
    : null;
  if (refRulerLine) refRulerLine.hidden = !showReferenceRuler;
  const railRows: HTMLElement[] = [];
  const lines = rows.map((row, rowIndex) => {
    // Keep the full name and statistics available even when the rail is compact.
    const label = rail.createDiv({ cls: `molbio-msa-tab-rail-row ${row.rowClass}` });
    label.setAttribute("role", "group");
    label.id = `${gridId}-row-${rowIndex}`;
    label.setAttribute("aria-label", `${row.label} · ${row.sublabel}`);
    if (row.compactDetail) label.dataset.compact = row.compactDetail;
    const name = label.createSpan({ cls: "molbio-msa-tab-rail-name", text: row.label });
    if (model.rowSources?.[rowAligned[rowIndex]]?.reverse) {
      name.classList.add("is-rc");
      const shortName = aligned[rowAligned[rowIndex]].name;
      name.textContent = shortName;
      name.createSpan({ text: row.label.slice(shortName.length) }).hidden = true;
    }
    label.createSpan({ cls: "molbio-msa-tab-rail-sublabel", text: row.sublabel });
    railRows.push(label);
    const line = spacer.createDiv({
      cls: `molbio-msa-tab-line ${row.rowClass}`,
      attr: { role: "row", "aria-labelledby": label.id },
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

  // Screen order and stable indices let a drag survive horizontal virtualization.
  const laneLetters: TranslatedCodon[][] = [];
  const laneRows: number[] = [];
  let annotations: ReturnType<typeof createMsaAnnotationTracks> | undefined;
  const centerOf = (entry: TranslatedCodon) => entry.sourceColumns?.[1] ?? Math.floor((entry.start + entry.end) / 2);
  const nearestLetter = (letters: TranslatedCodon[], column: number): number => {
    let lo = 0;
    let hi = letters.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (column * 2 > centerOf(letters[mid]) + centerOf(letters[mid + 1])) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  // Inspect letters without changing the underlying range used by Copy.
  let linked: { lane: number; anchor: number; head: number } | null = null;
  const paintLink = (): void => {
    for (const cell of Array.from(spacer.querySelectorAll(".is-linked-base"))) cell.classList.remove("is-linked-base");
    for (const button of Array.from(spacer.querySelectorAll('[aria-pressed="true"]'))) button.setAttribute("aria-pressed", "false");
    for (const row of translationRailEls) row.classList.remove("is-linked");
    root.classList.toggle("has-linked-letters", !!linked);
    status.hidden = !!linked;
    letterStatus.hidden = copyLetters.hidden = !linked;
    copyButton.textContent = linked && selection ? `Copy FASTA (${selection.start + 1}–${selection.end + 1})` : "Copy as FASTA";
    if (!linked) return;
    const { lane, anchor, head } = linked;
    const letters = laneLetters[lane];
    const start = Math.min(anchor, head);
    const end = Math.max(anchor, head);
    translationRailEls[lane].classList.add("is-linked");
    const row = rowAligned.indexOf(laneRows[lane]);
    const source = lines[row]?.firstElementChild?.children;
    const count = end - start + 1;
    const frameName = translationRailEls[lane].firstElementChild!.textContent;
    letterStatus.textContent = `${rows[row].label} · ${frameName} · ${countLabel(count, "symbol", "symbols")} · Linked columns ${letters[start].start}–${letters[end].end}`;
    copyLetters.textContent = `Copy text (${count})`;
    // Include the neighbours of the window for groups split across a long gap.
    const last = Math.min(end, nearestLetter(letters, mountedEnd) + 1);
    for (let i = Math.max(start, nearestLetter(letters, mountedStart + 1) - 1); i <= last; i++) {
      const entry = letters[i];
      for (const col of entry.sourceColumns ?? [entry.start, centerOf(entry), entry.end]) {
        source?.[col - 1 - mountedStart]?.classList.add("is-linked-base");
      }
    }
    for (const button of Array.from(translationLineEls[lane].querySelectorAll<HTMLElement>("[data-letter]"))) {
      const index = Number(button.dataset.letter);
      if (index >= start && index <= end) button.setAttribute("aria-pressed", "true");
    }
  };
  const clearLink = (): void => {
    if (!linked) return;
    linked = null;
    paintLink();
  };
  const inspectLetter = (lane: number, head: number, extend: boolean, toggle = false): void => {
    const anchor = extend && linked?.lane === lane ? linked.anchor : head;
    linked = toggle && !extend && linked?.lane === lane && linked.head === head && linked.anchor === head
      ? null : { lane, anchor, head };
    paintLink();
  };

  const rebuildTranslationLanes = (): void => {
    clearLink();
    for (const el of translationRailEls) el.remove();
    for (const el of translationLineEls) el.remove();
    translationRailEls = [];
    translationLineEls = [];
    laneLetters.length = laneRows.length = 0;
    const frames = alphabet === "protein" ? [] : resolveActiveFrames(translationFrame);
    const sourceSeq = aligned[translationRowIndex]?.sequence ?? result.consensus;
    const range = translationRange;
    translationCache = frames.length ? prepareMsaTranslationCodonCache(
      translationCache?.alignedConsensus === sourceSeq ? translationCache : createMsaTranslationCodonCache(sourceSeq),
      translationFrame,
    ) : null;
    const preview = frames.map(frame => {
      const groups = translationCache?.codonsByFrame.get(frame) ?? [];
      const displayed = range ? groups.filter(c => c.start > range.start && c.end <= range.end + 1) : groups;
      return { row: translationRowIndex, frame, codons: frame < 0 ? displayed.slice().reverse() : displayed };
    });
    annotations?.setPreview({ row: translationRowIndex, start: (range?.start ?? 0) + 1, end: (range?.end ?? length - 1) + 1 },
      preview.filter(item => item.codons.length).map(item => item.frame));
    const lanes = [
      ...preview.map(item => ({ ...item, pinned: null })),
      ...(annotations?.pinnedLanes() ?? []).map(item => ({ ...item, pinned: item })),
    ];
    activeTranslationFrames = lanes.map(lane => lane.frame);
    const previousRail = [...railRows], previousLine: HTMLElement[] = [...lines];
    for (const lane of lanes) {
      const { row, frame: f, codons, pinned } = lane;
      const sourceGridRow = rowAligned.indexOf(row);
      const anchorRail = railRows[sourceGridRow];
      const sourceLabel = aligned[row]?.name ?? "Consensus";
      const frameLabel = f > 0 ? "+" + f : String(f);
      const railRow = doc.createElement("div");
      railRow.className = "molbio-msa-tab-rail-row is-ruler is-translation";
      railRow.dataset.frame = String(f);
      const nameSpan = doc.createElement(pinned ? "button" : "span");
      nameSpan.className = "molbio-msa-tab-rail-name";
      nameSpan.textContent = (pinned ? "Pinned " : "Frame ") + frameLabel;
      const subSpan = doc.createElement("span");
      subSpan.className = "molbio-msa-tab-rail-sublabel";
      subSpan.textContent = pinned?.description ?? (range ? "Columns " + (range.start + 1) + "–" + (range.end + 1) : sourceLabel);
      laneLetters.push(codons);
      laneRows.push(row);
      if (!pinned && range && !codons.length) {
        subSpan.textContent = "No complete codon in range";
      } else if (pinned || range) subSpan.classList.add("is-range");
      railRow.id = gridId + "-lane-" + laneRows.length;
      const description = sourceLabel + " · " + nameSpan.textContent + " · " + subSpan.textContent;
      railRow.setAttribute("aria-label", description);
      railRow.append(nameSpan, subSpan);
      if (pinned) {
        railRow.classList.add("is-pinned");
        nameSpan.setAttribute("type", "button");
        nameSpan.setAttribute("aria-label", "Go to " + description);
        nameSpan.addEventListener("click", () => {
          const column = centerOf(codons[0]) - 1;
          reveal(column);
          viewport.focus({ preventScroll: true });
        });
        const remove = railRow.createEl("button", {
          cls: "molbio-msa-unpin", text: "×", attr: { type: "button", "aria-label": "Unpin " + description },
        });
        remove.addEventListener("click", viewAction("Remove pin", async () => {
          remove.disabled = true;
          try {
            await pinned.remove();
            viewport.focus({ preventScroll: true });
          } catch (error) {
            remove.disabled = false;
            notify.error("Unpin translation", error);
          }
        }));
      }
      previousRail[sourceGridRow].after(railRow);
      previousRail[sourceGridRow] = railRow;
      translationRailEls.push(railRow);

      const lineRow = doc.createElement("div");
      lineRow.className = `molbio-msa-tab-line is-ruler is-translation ${f < 0 ? "is-reverse" : "is-forward"}`;
      lineRow.dataset.frame = String(f);
      lineRow.setAttribute("role", "group");
      lineRow.setAttribute("aria-labelledby", `${railRow.id} ${anchorRail.id}`);
      lineRow.addEventListener("focusin", event => {
        const target = event.target as HTMLElement;
        const previous = lineRow.querySelector<HTMLElement>('[tabindex="0"]');
        if (previous && previous !== target) previous.tabIndex = -1;
        target.tabIndex = 0;
      });
      if (pinned) lineRow.classList.add("is-pinned");
      previousLine[sourceGridRow].after(lineRow);
      previousLine[sourceGridRow] = lineRow;
      translationLineEls.push(lineRow);
    }
  };

  const statusRow = root.createDiv({ cls: "molbio-msa-tab-status-row" });
  const hint = statusRow.createSpan({
    cls: "molbio-msa-tab-hint",
    text: "Drag in a row, or on the ruler for all rows.",
  });
  const status = statusRow.createSpan({
    cls: "molbio-msa-tab-status",
    attr: { role: "status", "aria-live": "polite" },
  });
  const letterStatus = statusRow.createSpan({ cls: "molbio-msa-tab-status", attr: { role: "status" } });
  letterStatus.hidden = true;
  const back = statusRow.createEl("button", {
    cls: "molbio-msa-tab-button molbio-msa-back-to-selection", text: "Back to selection", attr: { type: "button" },
  });
  back.addEventListener("click", () => {
    if (!selection) return;
    const center = (selection.start + selection.end) / 2;
    scrollToColumn((selection.end - selection.start >= visibleColumns() ? cursor : center) - visibleColumns() / 2);
    viewport.focus({ preventScroll: true });
  });
  const allRows = statusRow.createEl("button", {
    cls: "molbio-msa-tab-button molbio-msa-tab-all-rows",
    text: "All rows",
    attr: { type: "button", "aria-pressed": "false" },
  });
  let lastSingleRow = 0;
  allRows.addEventListener("click", () => {
    if (!selection) return;
    hover = null;
    selectRow(selectedRow === null ? lastSingleRow : null);
    commitSelection();
  });
  const showTranslation = options.onShowTranslation && alphabet !== "protein"
    ? statusRow.createEl("button", {
        cls: "molbio-msa-tab-button molbio-msa-tab-show-translation",
        text: "Show translation",
        attr: { type: "button" },
      })
    : null;
  showTranslation?.addEventListener("click", () => {
    if (selection && selectedRow !== null) options.onShowTranslation?.(rowAligned[selectedRow], { ...selection });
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
    text: "Copy as FASTA",
    attr: { type: "button" },
  });
  const copyLetters = statusRow.createEl("button", {
    cls: "molbio-msa-tab-button is-copy-letters",
    text: "Copy text",
    attr: { type: "button", "aria-description": "Copy the highlighted text from left to right." },
  });
  copyLetters.hidden = true;
  copyLetters.addEventListener("click", () => {
    if (!linked) return;
    const { lane, anchor, head } = linked;
    const displayed = laneLetters[lane].slice(Math.min(anchor, head), Math.max(anchor, head) + 1);
    copyText(displayed.map(item => item.isStop ? "*" : item.aa).join(""), countLabel(displayed.length, "symbol", "symbols"), laneRows[lane]);
  });

  const resolveRevealTarget = (col: number, preferredAlignedRow?: number): { path: string; name: string; bp: number } | null => {
    if (!options.app || col < 0 || col >= length) return null;
    const candidates: number[] = [];
    if (preferredAlignedRow !== undefined && preferredAlignedRow >= 0 && preferredAlignedRow < aligned.length) {
      candidates.push(preferredAlignedRow);
    }
    if (preferredAlignedRow === undefined) for (let i = 0; i < aligned.length; i++) candidates.push(i);
    for (const idx of candidates) {
      const path = annotations?.binding(idx)?.path ?? rowVaultPaths[idx];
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
  let selection: MsaDisplayRange | null = null;
  // The display index includes the consensus. A null row means the whole column.
  let selectedRow: number | null = null;
  const selectRow = (index: number | null): void => {
    clearLink();
    if (selectedRow === index) return;
    if (selectedRow !== null) railRows[selectedRow].classList.remove("is-selected");
    selectedRow = index;
    if (index !== null) {
      lastSingleRow = index;
      railRows[index].classList.add("is-selected");
    }
    (index === null ? spacer : lines[index]).appendChild(selectionEl);
  };
  /** The aligned row and column under the pointer, for its base number. */
  let hover: { row: number; column: number } | null = null;
  let dragPointer: number | null = null;
  let dragFrame = 0;
  let undoDrag: (() => void) | null = null;
  let letterDrag: { lane: number; toggle: boolean } | null = null;
  const stopDrag = (): void => {
    if (dragFrame) viewWindow?.cancelAnimationFrame(dragFrame);
    dragFrame = 0;
    const id = dragPointer;
    undoDrag = null;
    dragPointer = null;
    letterDrag = null;
    root.classList.remove("is-selecting-range");
    if (id !== null && spacer.hasPointerCapture?.(id)) spacer.releasePointerCapture(id);
  };
  const cancelDrag = (): void => {
    const restore = undoDrag;
    stopDrag();
    restore?.();
  };

  const clampColumn = (column: number): number => Math.max(0, Math.min(length - 1, Math.round(column)));
  const visibleColumns = (): number => viewport.clientWidth > 0
    ? Math.max(1, Math.floor(viewport.clientWidth / cellPx))
    : MSA_GRID_FALLBACK_VISIBLE_COLUMNS;
  const firstVisibleColumn = (): number => {
    const width = viewport.clientWidth;
    if (width <= 0) return lastFirst;
    // At the right stop, the first cell may be a sliver. Count the last
    // complete window so the overview can reach the final column.
    if (viewport.scrollLeft + width >= length * cellPx) return Math.max(0, length - visibleColumns());
    return Math.max(0, Math.floor(viewport.scrollLeft / cellPx));
  };

  const cellClass = (rowIndex: number, ch: string, col: number): string => {
    const gap = ch === "-" || ch === ".";
    const isRefOrComparator = rowAligned[rowIndex] < 0
      ? consensus !== undefined
      : rows[rowIndex].rowClass === "is-reference";
    if (gap) return "molbio-msa-tab-cell is-gap";
    let cls = "molbio-msa-tab-cell";
    if (!isRefOrComparator) {
      if (conflicts[col] && rowAligned[rowIndex] >= 0 && msaIsDefiniteResidue(ch, alphabet)) {
        cls += " molbio-msa-read-conflict";
      } else if (rows[rowIndex].lowIdentityRegions?.some(([start, end]) => col >= start && col < end)) {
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
      if (rowIndex === selectedRow) lines[rowIndex].appendChild(selectionEl);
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

    if (activeTranslationFrames.length > 0) {
      activeTranslationFrames.forEach((f, idx) => {
        const lineEl = translationLineEls[idx];
        if (!lineEl) return;
        const codons = laneLetters[idx];
        const win = doc.createElement("div");
        win.className = "molbio-msa-tab-window";
        win.style.left = `${start * cellPx}px`;
        const frameLabel = f > 0 ? `+${f}` : String(f);
        for (let i = nearestLetter(codons, start + 1); i < codons.length; i++) {
          const codon = codons[i];
          // The middle source column stays aligned even when a gap splits the group.
          const col0 = centerOf(codon) - 1;
          if (col0 >= end) break;
          if (col0 < start) continue;
          const groupCls = `molbio-msa-translation-${aaGroup(codon.aa)}`;
          const aaFull = AA_THREE_LETTER[codon.aa] ?? codon.aa;
          const columns = codon.sourceColumns ?? [codon.start, col0 + 1, codon.end];
          const letter = doc.createElement("button");
          letter.type = "button";
          letter.className = `molbio-msa-tab-translation-cell ${groupCls}`;
          letter.style.left = `${(col0 - start) * cellPx}px`;
          letter.textContent = codon.isStop ? "*" : codon.aa;
          if (codon.end - codon.start === 2) letter.classList.add("is-contiguous");
          letter.dataset.center = String(col0 + 1);
          letter.dataset.letter = String(i);
          letter.setAttribute("aria-description", `${codon.codon} · ${aaFull}. Frame ${frameLabel}, highlight columns ${columns.join(", ")}`);
          letter.setAttribute("aria-pressed", "false");
          letter.tabIndex = -1;
          letter.addEventListener("click", event => {
            // Pointer gestures are handled by the stable capture surface below.
            if (!event.detail) inspectLetter(idx, i, event.shiftKey, true);
          });
          win.appendChild(letter);
        }
        const focused = lineEl.contains(doc.activeElement) ? (doc.activeElement as HTMLElement).dataset.center : undefined;
        lineEl.replaceChildren(win);
        if (focused) (win.querySelector<HTMLElement>(`[data-center="${focused}"]`) ?? viewport).focus({ preventScroll: true });
      });
      if (linked) paintLink();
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
      || mountedEnd - mountedStart > visible * 3
      || (first - half < mountedStart && mountedStart > 0)
      || (first + visible + half > mountedEnd && mountedEnd < length);
    if (!stale) return;
    // Leave room to shrink the pane without replacing cells on every pixel.
    const margin = Math.ceil(visible * 0.8);
    mount(Math.max(0, first - margin), Math.min(length, first + visible + margin));
  };

  let lastWidth = 0;
  let resizeShift: { origin: number; applied: number; x: number } | undefined;
  const sync = (force = false): void => {
    const width = viewport.clientWidth;
    if (width === 0) {
      hidden = true;
      return;
    }
    if (hidden) {
      hidden = false;
      force = true;
      if (Math.floor(viewport.scrollLeft / cellPx) !== lastFirst) viewport.scrollLeft = lastFirst * cellPx;
    }
    // Keep a visible selection in view as a divider moves. Manual scrolling
    // away from the selection must still be possible.
    if (resizeShift?.applied !== viewport.scrollLeft || dragPointer !== null || (!linked && !selection)) resizeShift = undefined;
    if (width !== lastWidth && dragPointer === null && (linked || selection)) {
      const x = (linked ? centerOf(laneLetters[linked.lane][linked.head]) : cursor + 1) * cellPx;
      if (resizeShift?.x !== x) resizeShift = undefined;
      const offset = x - viewport.scrollLeft;
      if (resizeShift || (offset > width && offset <= lastWidth)) {
        const origin = resizeShift?.origin ?? viewport.scrollLeft;
        viewport.scrollLeft = Math.max(origin, x - Math.max(1, visibleColumns() - 2) * cellPx);
        resizeShift = viewport.scrollLeft === origin ? undefined : { origin, applied: viewport.scrollLeft, x };
      }
    }
    lastWidth = width;
    ensureMounted(force);
    // Overscan keeps ticks mounted across small scrolls. Hide a whole label
    // whenever either edge crosses the scrollport, including fractional cells.
    const left = viewport.scrollLeft;
    const right = left + viewport.clientWidth;
    // One tab stop per visible frame, never in an offscreen overscan column.
    for (const line of translationLineEls) {
      const current = line.querySelector<HTMLElement>('[tabindex="0"]');
      const visible = (button: HTMLElement) => {
        const x = (Number(button.dataset.center) - 0.5) * cellPx;
        return x >= left && x < right;
      };
      if (current && visible(current)) continue;
      if (current && current === doc.activeElement) viewport.focus({ preventScroll: true });
      const first = Array.from(line.querySelectorAll<HTMLButtonElement>("[data-center]")).find(visible);
      if (current) current.tabIndex = -1;
      if (first) first.tabIndex = 0;
    }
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
    updateReturn();
    const visible = visibleColumns();
    if (options.overview) {
      const ViewEvent = options.overview.ownerDocument.defaultView?.CustomEvent ?? CustomEvent;
      options.overview.dispatchEvent(new ViewEvent("msa-column-visible", { detail: lastFirst }));
      options.overview.dispatchEvent(new ViewEvent("msa-window-columns", { detail: visible }));
    }
    options.onViewport?.(lastFirst, visible);
  };

  const updateReturn = () => {
    const first = firstVisibleColumn();
    back.hidden = !selection || (selection.end >= first && selection.start < first + visibleColumns());
  };
  const selectionMark = options.overview?.querySelector(".molbio-msa-overview-selection");
  const paint = (): void => {
    updateReturn();
    if (selectionMark) {
      selectionMark.setAttribute("x", String(selection?.start ?? 0));
      selectionMark.setAttribute("width", String(selection ? selection.end - selection.start + 1 : 0));
    }
    cursorEl.style.left = `${cursor * cellPx}px`;
    cursorEl.hidden = !!selection;
    hint.hidden = !!selection;
    allRows.hidden = !selection;
    allRows.setAttribute("aria-pressed", String(!!selection && selectedRow === null));
    if (showTranslation) {
      showTranslation.hidden = !selection || selectedRow === null;
      const shown = selection && selectedRow !== null && translationFrame !== "off"
        && rowAligned[selectedRow] === translationRowIndex && selection.start === translationRange?.start && selection.end === translationRange.end;
      showTranslation.textContent = shown ? "Hide translation" : translationFrame !== "off" ? "Limit to selection" : "Show translation";
      showTranslation.classList.toggle("is-showing", !!shown);
    }
    if (selection) {
      selectionEl.hidden = false;
      selectionEl.style.left = `${selection.start * cellPx}px`;
      selectionEl.style.width = `${(selection.end - selection.start + 1) * cellPx}px`;
      const count = selection.end - selection.start + 1;
      const range = count === 1
        ? `Column ${(selection.start + 1).toLocaleString()}`
        : `Columns ${(selection.start + 1).toLocaleString()}–${(selection.end + 1).toLocaleString()} · ${countLabel(count, "column", "columns")}`;
      if (selectedRow !== null) {
        const idx = rowAligned[selectedRow];
        const label = idx < 0 ? rows[selectedRow].label : residueText(idx, selection.start, selection.end);
        status.textContent = `${label} · ${range}`;
      } else {
        status.textContent = [range, ...(consensus === undefined ? [residueText(0, selection.start, selection.end)] : []), differenceText(selection.start, selection.end)].join(" · ");
      }
    } else {
      selectionEl.hidden = true;
      status.textContent = length > 0 ? `Against ${consensus === undefined ? aligned[0]?.name ?? "the reference" : "the consensus"}: ${differenceText(0, length - 1)}${uncoveredText}` : "No columns";
    }
    // The pointer's column, with the reference's base and the hovered row's, until it leaves.
    if (hover && dragPointer === null && selectedRow === null) {
      const position = selection && selection.start !== hover.column
        ? `Column ${(selection.start + 1).toLocaleString()} selected · Pointer at ${(hover.column + 1).toLocaleString()}`
        : `Column ${(hover.column + 1).toLocaleString()}`;
      status.textContent = [position, ...(consensus === undefined ? [residueText(0, hover.column, hover.column)] : []),
        ...(hover.row > 0 || consensus !== undefined ? [residueText(hover.row, hover.column, hover.column)] : [])].join(" · ");
    }
    activeRevealTarget = resolveRevealTarget(selection ? selection.start : cursor, selectedRow === null ? undefined : rowAligned[selectedRow]);
    if (activeRevealTarget) revealButton.setAttribute("aria-description", activeRevealTarget.path);
    else revealButton.removeAttribute("aria-description");
    if (activeRevealTarget) {
      revealButton.hidden = false;
      revealButton.textContent = `Reveal in Workbench (${activeRevealTarget.name} bp ${activeRevealTarget.bp.toLocaleString()})`;
    } else {
      revealButton.hidden = true;
    }
    annotations?.setSelection(selection && selectedRow !== null && !linked ? {
      row: rowAligned[selectedRow], start: selection.start + 1, end: selection.end + 1,
    } : null);
    copyButton.disabled = selection === null;
    copyButton.hidden = selection === null;
  };
  const commitSelection = (): void => {
    options.onSelectionChange?.(selectedRow === null ? null : rowAligned[selectedRow], selection && { ...selection });
    paint();
  };

  const scrollToColumn = (column: number): void => {
    lastFirst = clampColumn(column);
    viewport.scrollLeft = lastFirst * cellPx;
    sync();
  };
  const revealRow = (index: number): void => {
    const line = lines[rowAligned.indexOf(index)];
    const scrollHost = host.closest<HTMLElement>(".view-content") ?? host;
    if (!line || scrollHost.clientHeight <= 0) return;
    const bounds = scrollHost.getBoundingClientRect();
    const row = line.getBoundingClientRect();
    if (row.top < bounds.top) scrollHost.scrollTop += row.top - bounds.top;
    else if (row.bottom > bounds.bottom) scrollHost.scrollTop += row.bottom - bounds.bottom;
  };
  msaFind = createMsaFind(root, aligned, alphabet, hit => {
    if (hit) {
      scrollToColumn(hit.start);
      revealRow(hit.row);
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
  const tools = options.findTools;
  if (tools) {
    tools.panel.appendChild(msaFind.root);
    const focus = msaFind.focus.bind(msaFind);
    msaFind.focus = () => { tools.open(); focus(); };
  } else root.insertBefore(msaFind.root, body);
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
    clearLink();
    hover = null;
    cursor = clampColumn(column);
    if (extend) {
      selection = { start: Math.min(anchor, cursor), end: Math.max(anchor, cursor) };
    } else {
      anchor = cursor;
      selection = { start: cursor, end: cursor };
    }
    reveal(cursor);
    commitSelection();
  };

  const jumpToDifference = (direction: 1 | -1): boolean => {
    if (!selection) cursor = anchor = firstVisibleColumn();
    // Before any selection the cursor has not visited column 1, so a run there is next.
    const target = direction > 0
      ? runStarts.find((col) => col > cursor || (selection === null && col === cursor))
      : [...runStarts].reverse().find((col) => col < cursor);
    if (target === undefined) {
      paint();
      const message = direction > 0 ? "No later difference" : "No earlier difference";
      if (linked) {
        paintLink();
        letterStatus.append(` · ${message}`);
      } else status.textContent = selectedRow === null ? message : `${status.textContent} · ${message}`;
      return false;
    }
    selectRow(null);
    moveCursor(target, false);
    return true;
  };

  viewport.addEventListener("keydown", (event: KeyboardEvent) => {
    if (linked && (event.metaKey || event.ctrlKey) && event.key === "c" && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      copyLetters.click();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey || length === 0) return;
    viewport.classList.remove("is-pointer");
    const target = event.target as HTMLElement;
    if (target.dataset.center && !["Escape", "[", "]"].includes(event.key)) {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const lane = translationLineEls.indexOf(target.closest<HTMLElement>(".is-translation")!);
      const index = Number(target.dataset.letter);
      const next = index + (event.key === "ArrowLeft" ? -1 : 1);
      const entry = laneLetters[lane]?.[next];
      if (entry) {
        if (event.shiftKey && linked?.lane !== lane) inspectLetter(lane, index, false);
        reveal(centerOf(entry) - 1);
        translationLineEls[lane].querySelector<HTMLElement>(`[data-letter="${next}"]`)?.focus({ preventScroll: true });
        inspectLetter(lane, next, event.shiftKey);
      }
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const page = visibleColumns();
    if (!selection && /^(Arrow|Page|End|Home)/.test(event.key) &&
        (cursor < firstVisibleColumn() || cursor >= firstVisibleColumn() + page)) {
      cursor = anchor = firstVisibleColumn();
    }
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp": {
        const step = event.key === "ArrowDown" ? 1 : -1;
        const next = selectedRow === null ? (step === 1 ? 0 : rows.length - 1) : selectedRow + step;
        selectRow(next < 0 || next >= rows.length ? null : next);
        hover = null;
        if (!selection) moveCursor(firstVisibleColumn(), false);
        else {
          reveal(cursor);
          commitSelection();
        }
        if (selectedRow !== null) revealRow(rowAligned[selectedRow]);
        break;
      }
      case "ArrowLeft": moveCursor(cursor - 1, event.shiftKey); break;
      case "ArrowRight": moveCursor(cursor + 1, event.shiftKey); break;
      case "PageUp": moveCursor(cursor - page, event.shiftKey); break;
      case "PageDown": moveCursor(cursor + page, event.shiftKey); break;
      case "Home": moveCursor(0, event.shiftKey); break;
      case "End": moveCursor(length - 1, event.shiftKey); break;
      case "]":
      case "[":
        if (jumpToDifference(event.key === "]" ? 1 : -1)) viewport.focus({ preventScroll: true });
        break;
      case "Escape":
        if (dragPointer !== null) {
          cancelDrag();
          if (linked) translationLineEls[linked.lane].querySelector<HTMLElement>(`[data-letter="${linked.head}"]`)?.focus();
          break;
        }
        if (linked || target.dataset.center) {
          clearLink();
          viewport.focus({ preventScroll: true });
          break;
        }
        if (!selection) return;
        selection = null;
        anchor = cursor;
        selectRow(null);
        hover = null;
        commitSelection();
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  });

  const columnFromPointer = (event: PointerEvent): number =>
    clampColumn(Math.floor((event.clientX - spacer.getBoundingClientRect().left) / cellPx));
  // Keep the selected end visible when dragging beyond the scrollport.
  let pointerX = 0;
  const extendDrag = (scroll = true): void => {
    dragFrame = 0;
    const rect = viewport.getBoundingClientRect();
    const x = rect.width ? Math.max(rect.left, Math.min(pointerX, rect.right - 1)) : pointerX;
    if (scroll && x !== pointerX) {
      const before = viewport.scrollLeft;
      viewport.scrollLeft += Math.max(-2 * cellPx, Math.min(2 * cellPx, (pointerX - x) / 4));
      if (before !== viewport.scrollLeft && viewWindow?.requestAnimationFrame) {
        dragFrame = viewWindow.requestAnimationFrame(() => extendDrag());
      }
    }
    const next = clampColumn(Math.floor((x - spacer.getBoundingClientRect().left) / cellPx));
    if (letterDrag) {
      const { lane } = letterDrag;
      const head = nearestLetter(laneLetters[lane], next + 1);
      if (linked?.head !== head) {
        letterDrag.toggle = false;
        inspectLetter(lane, head, true);
      }
      return;
    }
    if (next === cursor) return;
    cursor = next;
    selection = { start: Math.min(anchor, cursor), end: Math.max(anchor, cursor) };
    paint();
  };
  spacer.addEventListener("pointerdown", (event: PointerEvent) => {
    if (event.button !== 0 || length === 0 || dragPointer !== null) return;
    const target = event.target as HTMLElement;
    const line = target.closest<HTMLElement>(".molbio-msa-tab-line");
    const index = line ? lines.indexOf(line as HTMLDivElement) : -1;
    const lane = line ? translationLineEls.indexOf(line) : -1;
    if (line?.classList.contains("is-feature") || (lane >= 0 && target.dataset.letter === undefined)) return;
    viewport.classList.add("is-pointer");
    event.preventDefault();
    viewport.focus({ preventScroll: true });
    dragPointer = event.pointerId;
    const before = { selection, selectedRow, cursor, anchor, linked, lastSingleRow };
    undoDrag = () => {
      selectRow(before.selectedRow);
      ({ selection, cursor, anchor, linked, lastSingleRow } = before);
      paintLink();
      paint();
    };
    pointerX = event.clientX;
    spacer.setPointerCapture?.(event.pointerId);
    hover = null;
    if (lane >= 0) {
      const head = Number(target.dataset.letter);
      const toggle = !event.shiftKey && linked?.lane === lane && linked.anchor === head && linked.head === head;
      letterDrag = { lane, toggle };
      inspectLetter(lane, head, event.shiftKey);
      return;
    }
    // Keep the rows in place until release. Moving the lanes under the
    // pointer during a cross-row drag would move its target out from under it.
    if (translationLineEls.length) root.classList.add("is-selecting-range");
    const scope = index < 0 ? null : index;
    const extend = !!selection && event.shiftKey && scope === selectedRow;
    selectRow(scope);
    cursor = columnFromPointer(event);
    if (!extend) anchor = cursor;
    selection = { start: Math.min(anchor, cursor), end: Math.max(anchor, cursor) };
    paint();
  });
  spacer.addEventListener("pointermove", (event: PointerEvent) => {
    if (dragPointer !== null) {
      if (event.pointerId !== dragPointer) return;
      pointerX = event.clientX;
      if (!dragFrame) extendDrag();
      return;
    }
    if (selectedRow !== null || (selection && selection.start !== selection.end)) return;
    // Hovering a sequence row shows its base number beside the reference's.
    const line = (event.target as Element | null)?.closest?.(".molbio-msa-tab-line");
    const rowIndex = line ? lines.indexOf(line as HTMLDivElement) : -1;
    const alignedIndex = rowIndex < 0 ? -1 : rowAligned[rowIndex];
    const nextHover = alignedIndex < 0 || length === 0 ? null : { row: alignedIndex, column: columnFromPointer(event) };
    if (nextHover?.row !== hover?.row || nextHover?.column !== hover?.column) {
      hover = nextHover;
      paint();
    }
  });
  const endDrag = (event: PointerEvent): void => {
    if (dragPointer !== event.pointerId) return;
    if (event.type !== "pointerup") return cancelDrag();
    // A release can arrive before the next autoscroll frame.
    if (dragFrame) viewWindow?.cancelAnimationFrame(dragFrame);
    pointerX = event.clientX;
    extendDrag(false);
    const drag = letterDrag;
    stopDrag();
    if (!drag) commitSelection();
    else if (linked) {
      reveal(centerOf(laneLetters[drag.lane][linked.head]) - 1);
      const button = translationLineEls[drag.lane].querySelector<HTMLElement>(`[data-letter="${linked.head}"]`);
      if (drag.toggle) clearLink();
      button?.focus({ preventScroll: true });
    }
  };
  spacer.addEventListener("pointerup", endDrag);
  spacer.addEventListener("pointerleave", () => {
    if (!hover) return;
    hover = null;
    paint();
  });
  spacer.addEventListener("pointercancel", endDrag);
  spacer.addEventListener("lostpointercapture", endDrag);
  viewport.addEventListener("blur", event => {
    cancelDrag();
    if (!viewport.contains(event.relatedTarget as Node | null)) viewport.classList.remove("is-pointer");
  });
  spacer.addEventListener("contextmenu", (event: MouseEvent) => {
    if (!options.app || typeof Menu !== "function" || length === 0) return;
    const center = (event.target as HTMLElement).dataset.center;
    const col = center ? Number(center) - 1 : clampColumn(Math.floor((event.clientX - spacer.getBoundingClientRect().left) / cellPx));
    const line = (event.target as Element | null)?.closest?.(".molbio-msa-tab-line");
    if (line?.classList.contains("is-feature")) return;
    const rowIndex = line?.classList.contains("is-translation") ? rowAligned.indexOf(laneRows[translationLineEls.indexOf(line as HTMLElement)])
      : line ? lines.indexOf(line as HTMLDivElement) : -1;
    const alignedIndex = rowIndex < 0 ? undefined : rowAligned[rowIndex];
    const target = resolveRevealTarget(col, alignedIndex);
    const overSelection = selection && col >= selection.start && col <= selection.end
      && (selectedRow === null || selectedRow === rowIndex);
    const overLetters = linked && (event.target as HTMLElement).getAttribute("aria-pressed") === "true";
    if (!target && !overSelection && !overLetters) return;
    event.preventDefault();
    const menu = new Menu();
    if (overLetters) menu.addItem(item => item.setTitle(copyLetters.textContent).setIcon("copy").onClick(() => copyLetters.click()));
    if (overSelection) {
      const add = annotations?.add;
      if (add && !add.hidden && !add.disabled) menu.addItem(item => item.setTitle("Add feature").setIcon("tag").onClick(() => add.click()));
      if (showTranslation && !showTranslation.hidden) {
        menu.addItem(item => item.setTitle(showTranslation.textContent).setIcon("languages").onClick(() => showTranslation.click()));
      }
      menu.addItem(item => item.setTitle(copyButton.textContent).setIcon("copy").onClick(() => copyButton.click()));
    }
    if (target) menu.addItem((item) => {
      item
        .setTitle(`Reveal in Workbench (${target.name} bp ${target.bp.toLocaleString()})`)
        .setIcon("external-link")
        .onClick(() => {
          if (options.app) void revealMsaBaseInWorkbench(options.app, target.path, target.bp);
        });
    });
    menu.showAtMouseEvent(event);
  });

  const copyText = (text: string, description: string, row: number | null): void => {
    const copying = options.copyExport ? options.copyExport(text, row)
      : Promise.reject(new Error("Open the alignment from a vault note before copying."));
    copying.then(() => notify.copied(description)).catch(error => {
      if (!(error instanceof StandaloneExportCancelled)) notify.warn("Could not copy to clipboard.");
    });
  };
  copyButton.addEventListener("click", () => {
    if (!selection) return;
    const { start, end } = selection;
    const selected = selectedRow === null ? aligned : [{ name: rows[selectedRow].label, sequence: rows[selectedRow].sequence }];
    const fasta = selected
      .map((row) => `>${row.name} columns ${start + 1}-${end + 1}\n${row.sequence.slice(start, end + 1)}`)
      .join("\n");
    copyText(fasta, `${countLabel(end - start + 1, "column", "columns")} from ${countLabel(selected.length, "sequence", "sequences")}`,
      selectedRow === null ? null : rowAligned[selectedRow]);
  });

  let frame = 0;
  const onScroll = (): void => {
    if (hover) { hover = null; paint(); }
    if (frame) return;
    if (!viewWindow?.requestAnimationFrame) return sync();
    frame = viewWindow.requestAnimationFrame(() => {
      frame = 0;
      sync();
    });
  };
  viewport.addEventListener("scroll", onScroll, { passive: true });
  let resizeObserver: ResizeObserver | undefined;
  const observe = () => {
    resizeObserver?.disconnect();
    if (viewWindow?.ResizeObserver) {
      resizeObserver = new viewWindow.ResizeObserver(() => sync());
      resizeObserver.observe(viewport);
    }
  };
  observe();
  const offMigration = root.onWindowMigrated?.(() => {
    cancelDrag();
    if (frame) viewWindow?.cancelAnimationFrame(frame);
    frame = 0;
    doc = root.ownerDocument;
    viewWindow = doc.defaultView;
    observe();
    hidden = true;
    sync();
  });

  const refreshAnnotations = () => {
    if (dragPointer !== null) cancelDrag();
    annotations?.rebuildFeatures(rowAligned, railRows, lines);
    rebuildTranslationLanes();
    sync(true);
    paint();
  };
  if (alphabet !== "protein" && options.app && options.annotationControls) {
    annotations = createMsaAnnotationTracks(
      options.app, options.annotationControls,
      aligned.map((row, i) => ({ ...row, name: model.inputNames?.[i] ?? row.name })),
      result.consensus, model.sourceRevisions, statusRow,
      refreshAnnotations, ({ row, start, end }) => {
        selectRow(rowAligned.indexOf(row));
        hover = null;
        anchor = start - 1;
        cursor = end - 1;
        selection = { start: anchor, end: cursor };
        commitSelection();
        viewport.focus({ preventScroll: true });
      },
    );
    statusRow.insertBefore(annotations.add, showTranslation ?? revealButton);
  }
  refreshAnnotations();

  let base = { cellPx, fontSizePx: fontSizePx ?? MSA_DEFAULT_FONT_SIZE_PX };
  // Remember the unsnapped anchor across consecutive steps. Recalculating
  // it from rounded scroll offsets would accumulate a column of drift.
  let zoomAnchor: { left: number; width: number; selected: number; column: number; px: number } | undefined;
  const zoomTo = (scale: number, pointerX?: number, edge?: MsaZoomEdge) => {
    const next = Math.round(base.cellPx * scale);
    const size = Math.round(base.fontSizePx * scale);
    if (next === cellPx && size === fontSizePx) return;
    const width = viewport.clientWidth;
    // Preserve the pinch point, a visible selection, or the window midpoint.
    // A selection left behind by scrolling must not pull the viewport back.
    const left = width ? viewport.scrollLeft : lastFirst * cellPx;
    const selected = linked ? centerOf(laneLetters[linked.lane][linked.head]) - 0.5
      : selection ? (selection.start + selection.end + 1) / 2 : -1;
    const offset = selected * cellPx - left;
    const previous = pointerX === undefined && zoomAnchor?.left === left && zoomAnchor.width === width
      && zoomAnchor.selected === selected ? zoomAnchor : undefined;
    const anchorPx = previous?.px ?? (pointerX !== undefined ? Math.max(0, Math.min(width, pointerX - viewport.getBoundingClientRect().left))
      : offset >= 0 && offset <= width ? offset : left === 0 ? 0 : left + width >= length * cellPx ? width : width / 2);
    const column = previous?.column ?? (left + anchorPx) / cellPx;
    cellPx = next;
    fontSizePx = size;
    applyMetricsCss();
    spacer.style.width = String(length * cellPx) + "px";
    cursorEl.style.width = String(cellPx) + "px";
    const target = edge
      ? (edge.fixed - (edge.edge === "left" ? visibleColumns() : 0)) * cellPx
      : column * cellPx - anchorPx;
    // The final page can start partway through a cell. Preserve its exact
    // end so repeated zoom changes never lose the last residue.
    const snapped = pointerX === undefined && column !== length ? Math.round(target / cellPx) * cellPx : target;
    viewport.scrollLeft = Math.max(0, Math.min(length * cellPx - width, snapped));
    zoomAnchor = !edge && pointerX === undefined ? { left: viewport.scrollLeft, width, selected, column, px: anchorPx } : undefined;
    resizeShift = undefined;
    sync(true);
    paint();
  };
  const rebase = options.zoomHost && createMsaZoom(options.zoomHost, viewport, base.fontSizePx, zoomTo, options.overview);

  return {
    root,
    viewport,
    firstVisibleColumn,
    visibleColumns,
    scrollToColumn,
    goToColumn: (column: number) => { selectRow(null); moveCursor(column, false); },
    goToBase: (rowIndex: number, base: number) => {
      // Source numbers, as the status shows them: the inverse of msaSourceResidueNumber.
      const sequence = aligned[rowIndex]?.sequence ?? "";
      let residue = 0;
      for (let col = 0; col < sequence.length; col++) {
        if (sequence[col] === "-" || sequence[col] === ".") continue;
        if (msaSourceResidueNumber(++residue, stats[rowIndex].length, model.rowSources?.[rowIndex]) !== base) continue;
        selectRow(null);
        moveCursor(col, false);
        revealRow(rowIndex);
        return true;
      }
      return false;
    },
    jumpToDifference,
    rowSelection: () => selectedRow !== null && selection ? { row: rowAligned[selectedRow], range: { ...selection } } : null,
    setColorMode: (mode: MsaColorMode) => {
      if (colorMode === mode) return;
      colorMode = mode;
      root.dataset.msaColorMode = colorMode;
      sync(true);
    },
    setShowMatchDots: (show: boolean) => {
      if (showMatchDots === show) return;
      showMatchDots = show;
      sync(true);
    },
    setShowReferenceRuler: (show: boolean) => {
      if (!refRulerRailEl || !refRulerLine || showReferenceRuler === show) return;
      showReferenceRuler = show;
      refRulerRailEl.hidden = !show;
      refRulerLine.hidden = !show;
      sync(true);
    },
    setTranslation: (frame: MsaTranslationFrame, rowIndex?: number, range?: MsaDisplayRange) => {
      const nextRow = rowIndex ?? translationRowIndex;
      if (range && selectedRow !== null && nextRow !== rowAligned[selectedRow] && rowAligned.includes(nextRow)) {
        selectRow(rowAligned.indexOf(nextRow));
      }
      if (translationFrame === frame && translationRowIndex === nextRow &&
          translationRange?.start === range?.start && translationRange?.end === range?.end) return;
      stopDrag();
      translationFrame = frame;
      translationRowIndex = nextRow;
      translationRange = range;
      rebuildTranslationLanes();
      sync(true);
      paint();
    },
    setMetrics: (metrics: MsaFontMetrics) => {
      if (metrics.cellPx === base.cellPx && metrics.fontSizePx === base.fontSizePx) return;
      base = metrics;
      zoomTo(rebase?.(base.fontSizePx) ?? 1);
    },
    mountedCellCount: () => rows.length * (mountedEnd - mountedStart),
    layout: () => sync(),
    destroy: () => {
      stopDrag();
      offMigration?.();
      annotations?.dispose();
      unbindFind();
      resizeObserver?.disconnect();
      if (frame) viewWindow?.cancelAnimationFrame(frame);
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
  let msaIndex = 0;
  return blocks.map((block) => ({
    ...block,
    msaIndex: block.kind === "molbio-msa" ? msaIndex++ : -1,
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
