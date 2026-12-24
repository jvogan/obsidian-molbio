/**
 * msa-block-view.ts - durable markdown renderer for saved MSA artifacts.
 *
 * The `molbio-msa` block is intentionally file-backed: reports can carry an
 * aligned FASTA plus optional Newick tree and re-render the alignment, logo,
 * and tree without depending on modal state.
 */

import { MarkdownRenderChild, parseYaml, type App, type MarkdownPostProcessorContext } from "obsidian";
import {
  buildMsaResultFromAligned,
  formatMsaAlphabetLabel,
  parseAlignedFasta,
  savedConsensusThreshold,
  msaDisplayNames,
  msaSerializedArtifacts,
  msaNameEvidence,
  msaExportRows,
  formatClustalAln,
  type MsaResult,
} from "../plasmid/msa";
import { computeLogoColumns, renderLogo } from "../plasmid/logo-render";
import { renderCladogram, tryParseNewick, type TreeNode } from "../plasmid/phylo-render";
import { validateTreeAgainstAlignment } from "../plasmid/msa-tree";
import { renderCodeblockError } from "../plasmid/render";
import {
  msaAgreement,
  msaAlignmentTabHost,
  msaResidueColorClass,
  msaSavedDirectComparisons,
  type MsaColorMode,
} from "./msa-result-overview";
import { msaCompareResidues } from "../plasmid/msa-conservation";
import { getMolBioPlugin } from "../plugin-id";
import {
  computeMsaColumnPage,
  MSA_SAVED_REPORT_DOM_CELL_BUDGET,
} from "./msa-render-budget";

import { msaSourceRevisionWarnings } from "../plasmid/msa-source-revisions";
import { copyStandaloneExport, StandaloneExportCancelled } from "../standalone-export-privacy";
import { notify } from "../util/notify";
import { renderAlignmentPrint } from "./alignment-print";
import { bindMsaFindShortcut, createMsaFind, paintMsaFindHit } from "./msa-find";
import { parseSavedTreeMetadata } from "./msa-block-review-model";

interface MsaBlockYaml {
  consensusThreshold?: unknown;
  directComparisons?: unknown;
  comparedWith?: unknown;
  sourceRevisions?: unknown;
  inputAdjustments?: unknown;
  displayNames?: unknown;
  title?: unknown;
  backend?: unknown;
  alphabet?: unknown;
  newick?: unknown;
  alignedFasta?: unknown;
  treeMetadata?: {
    kind?: unknown;
    method?: unknown;
    source?: unknown;
    distanceMetric?: unknown;
    warnings?: unknown;
  };
}

export async function renderMsaBlock(
  source: string,
  el: HTMLElement,
  ctx: MarkdownPostProcessorContext,
  opts: { openInTab?: boolean; app?: App; registerCleanup?: (cleanup: () => void) => void } = {},
): Promise<void> {
  try {
    await renderMsaBlockInner(source, el, ctx, opts.app ?? msaAlignmentTabHost()?.app, opts.openInTab !== false, opts.registerCleanup);
  } catch (err) {
    renderCodeblockError(el, "molbio-msa", `Unexpected error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function renderMsaBlockInner(source: string, el: HTMLElement, ctx: MarkdownPostProcessorContext, app?: App, openInTab = true, registerCleanup?: (cleanup: () => void) => void): Promise<void> {
  const sourcePath = ctx?.sourcePath ?? "";
  let yaml: MsaBlockYaml;
  try {
    const parsed = parseYaml(source);
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
      renderCodeblockError(el, "molbio-msa", "molbio-msa block body must be a YAML mapping.");
      return;
    }
    yaml = parsed as MsaBlockYaml;
  } catch (err) {
    renderCodeblockError(el, "molbio-msa", `YAML parse error: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  const alignedFasta = typeof yaml.alignedFasta === "string" ? yaml.alignedFasta.trim() : "";
  if (!alignedFasta) {
    renderCodeblockError(el, "molbio-msa", 'molbio-msa block requires an "alignedFasta: |" field.');
    return;
  }

  const parsedFasta = parseAlignedFasta(alignedFasta);
  if (!parsedFasta.ok) {
    renderCodeblockError(el, "molbio-msa", parsedFasta.errors.join("; ") || "Could not parse aligned FASTA.");
    return;
  }

  const newick = stringValue(yaml.newick);
  let result: MsaResult;
  try {
    result = buildMsaResultFromAligned(parsedFasta.aligned, {
      consensusThreshold: savedConsensusThreshold(yaml.consensusThreshold),
      guideTree: newick,
      treeMetadata: parseSavedTreeMetadata(
        yaml.treeMetadata,
        newick,
        parsedFasta.aligned.map((row) => row.name),
      ),
      alphabet: alphabetValue(yaml.alphabet),
    });
    result.directComparisons = msaSavedDirectComparisons(yaml.directComparisons, result.aligned);
  } catch (err) {
    renderCodeblockError(el, "molbio-msa", err instanceof Error ? err.message : String(err));
    return;
  }

  const root = el.createDiv({ cls: "molbio-msa-block-view" });
  const title = stringValue(yaml.title) || "Multiple sequence alignment";
  const header = root.createDiv({ cls: "molbio-msa-block-header" });
  header.createEl("h4", { text: title, cls: "molbio-msa-block-title" });
  if (openInTab) renderOpenInTabButton(header, sourcePath, source);
  if (yaml.sourceRevisions !== undefined && !(Array.isArray(yaml.sourceRevisions) && yaml.sourceRevisions.length === 0)) {
    const warnings = app
      ? await msaSourceRevisionWarnings(app.vault, yaml.sourceRevisions)
      : ["Source revisions could not be checked; reopen this report in MolBio."];
    for (const warning of warnings) root.createDiv({ cls: "molbio-export-warning molbio-export-warning--warning", text: warning });
  }
  const meta = root.createDiv({ cls: "molbio-msa-stats molbio-msa-block-meta" });
  const treeKind = stringValue(yaml.treeMetadata?.kind) || result.treeMetadata?.source || (result.guideTree ? "guide" : "none");
  const backend = stringValue(yaml.backend);
  const alphabetLabel = formatMsaAlphabetLabel(result.aligned, result.alphabet);
  const displayNames = msaDisplayNames(result.aligned, yaml.inputAdjustments, yaml.displayNames);
  const adjustments = Array.isArray(yaml.inputAdjustments) ? yaml.inputAdjustments : [];
  const headlineRows = result.aligned.map((row, index) => {
    const adjustment = adjustments.find(value => value?.name === displayNames[index]);
    return { ...row, name: displayNames[index],
      circular: adjustment?.circular === true,
      orientation: adjustment?.orientation === "reverse-complement" ? "reverse-complement" : "forward",
      rotation: Number.isInteger(adjustment?.rotation) ? adjustment.rotation : 0 };
  });
  const agreement = msaAgreement({ ...result, aligned: headlineRows,
    ...(yaml.comparedWith === "consensus" ? { comparedWith: "consensus" as const } : {}) });
  meta.createSpan({
    cls: "molbio-msa-stats-text",
    text: `${result.aligned.length} ${alphabetLabel} sequences aligned across ${result.consensus.length.toLocaleString()} columns; ${agreement.text}.`,
  });
  meta.createSpan({ text: ` | tree ${treeKind}${backend ? ` | ${backend}` : ""}` });

  const adjustedLines = adjustments
    .filter((adj): adj is {
      name: string;
      orientation?: string;
      rotation?: number;
      orientationUndecided?: boolean;
      placementAmbiguous?: boolean;
      rotationAmbiguous?: boolean;
    } => Boolean(adj && typeof adj.name === "string" && (
      adj.orientation === "reverse-complement"
      || (Number.isInteger(adj.rotation) && (adj.rotation as number) > 0)
      || adj.orientationUndecided === true
      || adj.placementAmbiguous === true
      || adj.rotationAmbiguous === true
    )))
    .map((adj) => `${adj.name}: ${adj.orientation === "reverse-complement" ? "reverse complement" : "as supplied"}`
      + (adj.orientationUndecided ? "; automatic orientation undecided" : "")
      + (adj.placementAmbiguous ? "; multiple equivalent fragment placements" : "")
      + (adj.rotationAmbiguous ? "; multiple equivalent circular origins" : "")
      + (adj.rotation ? `; rotated ${adj.rotation.toLocaleString("en-US")} bp` : ""));
  if (adjustedLines.length > 0) {
    root.createDiv({
      cls: "molbio-msa-input-adjustment",
      text: adjustedLines.join(" · "),
    });
  }

  if (result.aligned.length > 0) {
    const logoSection = root.createDiv({ cls: "molbio-msa-logo-section" });
    const logoDetails = logoSection.createEl("details", { cls: "molbio-msa-logo-details" });
    const logoHeader = logoDetails.createEl("summary", { cls: "molbio-msa-section-header" });
    logoHeader.createEl("h4", { text: "Sequence logo" });
    const logoHost = logoDetails.createDiv({ cls: "molbio-msa-logo-host" });
    let rendered = false;
    logoDetails.addEventListener("toggle", () => {
      if (!logoDetails.open || rendered) return;
      rendered = true;
      logoHost.appendChild(renderLogo(computeLogoColumns(
        result.aligned.map((row) => row.sequence),
        { alphabet: result.alphabet === "protein" ? "protein" : "auto" },
      ), {
        columnWidth: 14,
        height: 60,
      }));
    });
  }

  for (const row of yaml.comparedWith === "consensus" ? [] : result.directComparisons ?? []) root.createDiv({
    cls: "molbio-msa-direct-notice", text: `${row.name}: ${row.notice}`,
  });
  const displayResult: MsaResult = {
    ...result,
    aligned: result.aligned.map((row, index) => ({ ...row, name: displayNames[index] })),
  };
  const printCleanup = renderAlignmentGrid(root, displayResult, app, {
    comparedWith: yaml.comparedWith === "consensus" ? "consensus" : "reference",
    exportRows: result.aligned,
  });
  if (registerCleanup) registerCleanup(printCleanup);
  else if (ctx?.addChild) {
    const child = new MarkdownRenderChild(el);
    child.register(printCleanup);
    ctx.addChild(child);
  }

  if (result.guideTree.trim()) {
    const treeSection = root.createDiv({ cls: "molbio-msa-tree-section" });
    const treeHeader = treeSection.createDiv({ cls: "molbio-msa-section-header" });
    treeHeader.createEl("h4", { text: "Linked tree" });
    const copyBtn = treeHeader.createEl("button", {
      text: "Copy Newick",
      cls: "molbio-msa-copy-btn",
      attr: { type: "button" },
    });
    copyBtn.addEventListener("click", () => {
      if (!app) { notify.warn("Reopen this report in MolBio to check export privacy."); return; }
      void copyStandaloneExport(app, privacy => {
        const projected = msaSerializedArtifacts(result, privacy,
          msaDisplayNames(result.aligned, yaml.inputAdjustments, yaml.displayNames),
          name => msaNameEvidence(name, yaml.inputAdjustments, yaml.displayNames));
        return projected.newick;
      }, sourcePath ? [sourcePath] : [], false, "[")
        .then(() => notify.copied("Newick"))
        .catch(error => { if (!(error instanceof StandaloneExportCancelled)) notify.error("Copy Newick", error); });
    });
    const treeHost = treeSection.createDiv({ cls: "molbio-msa-tree-host" });
    const parsedTree = tryParseNewick(result.guideTree);
    if (parsedTree.ok && parsedTree.tree) {
      const validation = validateTreeAgainstAlignment(parsedTree.tree, result.aligned.map((row) => row.name));
      // dedupe warnings — `buildImportedTreeMetadata` already runs
      // `validateTreeAgainstAlignment` and persists its warnings into
      // `treeMetadata.warnings`. Re-running the validator here for live render
      // would otherwise emit each warning twice. Preserve first-seen order
      // (metadata warnings before live validation warnings).
      const seenWarnings = new Set<string>();
      const uniqueWarnings: string[] = [];
      for (const warning of [...(result.treeMetadata?.warnings ?? []), ...validation.warnings]) {
        if (seenWarnings.has(warning)) continue;
        seenWarnings.add(warning);
        uniqueWarnings.push(warning);
      }
      for (const warning of uniqueWarnings) {
        treeHost.createDiv({
          cls: "molbio-export-warning molbio-export-warning--warning",
          text: warning,
        });
      }
      const displayNameMap = new Map(result.aligned.map((row, index) => [row.name, displayNames[index]]));
      treeHost.appendChild(renderCladogram(renameTreeLeavesForDisplay(parsedTree.tree, displayNameMap), {
        width: 720,
        leafHeight: 30,
        showBranchLengths: true,
        showInternalLabels: true,
      }));
    } else {
      treeHost.createEl("pre", { text: result.guideTree, cls: "molbio-msa-tree-text" });
    }
  }
}

function renameTreeLeavesForDisplay(node: TreeNode, nameMap: ReadonlyMap<string, string>): TreeNode {
  if (node.children.length === 0) {
    return { ...node, name: nameMap.get(node.name) ?? node.name, children: [] };
  }
  return { ...node, children: node.children.map((child) => renameTreeLeavesForDisplay(child, nameMap)) };
}

function resolveBlockChunkSize(app?: App): number {
  const registry = (app as unknown as { plugins?: { plugins?: Record<string, { settings?: { alignmentChunkSize?: number } }> } } | undefined)?.plugins?.plugins;
  const plugin = getMolBioPlugin<{ settings?: { alignmentChunkSize?: number } }>(registry);
  const raw = plugin?.settings?.alignmentChunkSize;
  return typeof raw === "number" && Number.isFinite(raw)
    ? Math.max(40, Math.min(120, Math.trunc(raw)))
    : 80;
}

export function renderAlignmentGrid(
  root: HTMLElement,
  result: MsaResult,
  app?: App,
  opts?: { comparedWith?: "reference" | "consensus"; exportRows?: { name: string; sequence: string }[] },
): () => void {
  const alignLen = result.consensus.length;
  const settingColumns = resolveBlockChunkSize(app);
  let chunkSize = settingColumns;
  let chunkFitted = false;
  const renderedRowCount = result.aligned.length + 2; // consensus + conservation context
  const consensusMode = opts?.comparedWith === "consensus";
  const comparatorSeq = consensusMode ? result.consensus : (result.aligned[0]?.sequence ?? result.consensus);
  let colorMode: MsaColorMode = "mismatches";
  let showMatchDots = false;
  let requestedStart = 0;
  const currentPage = () => computeMsaColumnPage(
    renderedRowCount, alignLen, requestedStart, MSA_SAVED_REPORT_DOM_CELL_BUDGET, chunkSize,
  );

  const viewBar = root.createDiv({ cls: "molbio-msa-view-options" });
  const colorLabel = viewBar.createEl("label", { cls: "molbio-msa-color-mode-label" });
  colorLabel.createSpan({ text: "Color " });
  const colorSelect = colorLabel.createEl("select", {
    cls: "molbio-msa-color-mode-select",
    attr: { "aria-label": "Alignment color mode" },
  });
  for (const [val, text] of [
    ["mismatches", "Mismatches"],
    ["residues", result.alphabet === "protein" ? "ClustalX" : "Nucleotide"],
    ["conservation", "Conservation"],
  ] as const) {
    colorSelect.createEl("option", { text, attr: { value: val } });
  }
  const dotsLabel = viewBar.createEl("label", { cls: "molbio-msa-dots-toggle" });
  const dotsInput = dotsLabel.createEl("input", {
    attr: { type: "checkbox", "aria-label": "Show matching residues as dots" },
  });
  dotsLabel.createSpan({ text: " Show matches as dots (.)" });

  const controls = root.createDiv({ cls: "molbio-msa-progressive-controls" });
  const previous = controls.createEl("button", {
    cls: "molbio-msa-copy-btn",
    text: "Previous columns",
    attr: { type: "button", "aria-label": "Previous columns: Show previous alignment columns" },
  });
  const progress = controls.createSpan({
    cls: "molbio-msa-progressive-status",
    attr: { role: "status", "aria-live": "polite" },
  });
  const next = controls.createEl("button", {
    cls: "molbio-msa-copy-btn",
    text: "Next columns",
    attr: { type: "button", "aria-label": "Next columns: Show next alignment columns" },
  });
  const names = root.createEl("details", { cls: "molbio-msa-full-names" });
  names.createEl("summary", { text: "Full sequence names" });
  names.createEl("pre", { text: result.aligned.map((row) => row.name).join("\n") });
  const gridEl = root.createDiv({ cls: "molbio-msa-grid" });
  gridEl.dataset.msaColorMode = colorMode;
  let pendingFindNavigation = false;
  const find = createMsaFind(root, result.aligned, result.alphabet, hit => {
    if (!hit) {
      if (pendingFindNavigation) {
        pendingFindNavigation = false;
        requestedStart = Math.max(0, Number(gridEl.dataset.columnStart ?? "1") - 1);
        renderPage();
      }
      paintMsaFindHit(gridEl, null);
      return;
    }
    const page = currentPage();
    if (hit.start < page.start || hit.start >= page.end) {
      pendingFindNavigation = true;
      requestedStart = hit.start;
      renderPage();
    } else {
      paintMsaFindHit(gridEl, hit)?.scrollIntoView?.({ block: "nearest", inline: "center" });
    }
  }, !consensusMode && result.aligned[0] ? { referenceRow: { name: result.aligned[0].name, sequence: result.aligned[0].sequence } } : undefined);
  controls.before(find.root);
  const unbindFind = bindMsaFindShortcut(root, find, app);
  const printCleanup = renderAlignmentPrint(gridEl, () =>
    formatClustalAln(msaExportRows(opts?.exportRows ?? result.aligned), result.conservation, result.alphabet));
  let renderGeneration = 0;
  let disposed = false;
  let wasMounted = root.isConnected;
  let progressiveNote: HTMLElement | null = null;
  // The partial-result note goes right after the grid's print copy, before
  // anything the caller adds below the grid (a saved block adds its tree).
  const noteAnchor = gridEl.nextElementSibling ?? gridEl;
  let fitObserver: ResizeObserver | null = null;

  // Fit whole tens of columns on first layout. Only probe again when the
  // setting may fit, since the name column can widen with the note.
  let settingWidth = 0; // the grid width the setting needs, while blocks are narrower
  const fitChunkToWidth = (): boolean => {
    if (disposed || !gridEl.isConnected || (chunkFitted && !settingWidth)) return false;
    const available = gridEl.clientWidth;
    if (!(available > 0) || available < settingWidth) return false;
    const restoring = chunkFitted;
    chunkFitted = true;
    const probe = root.ownerDocument.createElement("div");
    probe.className = "molbio-msa-block";
    const probeRow = probe.createDiv({ cls: "molbio-msa-seq-row" });
    probeRow.createSpan({ cls: "molbio-msa-seq-label", text: result.aligned[0]?.name ?? "" });
    const probeChars = probeRow.createSpan({ cls: "molbio-msa-seq-chars" });
    for (let i = 0; i < 10; i++) probeChars.createSpan({ cls: "molbio-msa-char", text: "M" });
    gridEl.appendChild(probe);
    const rowLeft = probeRow.getBoundingClientRect().left;
    const charsBox = probeChars.getBoundingClientRect();
    probe.remove();
    const cell = charsBox.width / 10;
    if (!(cell > 0)) return false;
    const fixedWidth = charsBox.left - rowLeft + 4;
    const needed = fixedWidth + Math.ceil(settingColumns / 10) * 10 * cell;
    settingWidth = available < needed ? needed : 0;
    if (restoring && settingWidth) return false;
    const fitted = settingWidth
      ? Math.max(10, Math.floor((available - fixedWidth) / cell / 10) * 10)
      : settingColumns;
    if (fitted === chunkSize) return false;

    // Anchor a visible Find match across page boundary changes. If the user
    // paged away, their requested page takes precedence over the old match.
    const hit = find.current();
    if (hit) {
      const page = currentPage();
      if (hit.start >= page.start && hit.start < page.end) requestedStart = hit.start;
    }
    chunkSize = fitted;
    return true;
  };

  // A block first drawn with no width (a background tab, or before it is attached)
  // fits itself the first time its grid gets a width. A narrowed block then waits
  // for the width its setting needs. Either way it stops watching once at the setting.
  const watchWidth = (): void => {
    if (disposed || fitObserver || (chunkFitted && !settingWidth)) return;
    const Observer = gridEl.ownerDocument.defaultView?.ResizeObserver;
    if (!Observer) return;
    fitObserver = new Observer(() => {
      const redraw = fitChunkToWidth();
      if (chunkFitted && !settingWidth) {
        fitObserver?.disconnect();
        fitObserver = null;
      }
      if (redraw) renderPage();
    });
    fitObserver.observe(gridEl);
  };

  // Count the page for the current block width and show it: pager, status and,
  // while only part of the alignment is shown, the note that says so.
  const showPage = (): { page: ReturnType<typeof computeMsaColumnPage>; label: string } => {
    const page = currentPage();
    requestedStart = page.start;
    controls.hidden = page.pageCount <= 1;
    if (page.pageCount > 1 && !progressiveNote) {
      progressiveNote = root.createDiv({
        cls: "molbio-msa-progressive-note",
        text: "Showing part of the alignment. Copy, export and print include all columns.",
      });
      noteAnchor.after(progressiveNote);
    }
    if (progressiveNote) progressiveNote.hidden = page.pageCount <= 1;
    previous.disabled = page.pageIndex === 0;
    next.disabled = page.pageIndex >= page.pageCount - 1;
    const label = alignLen === 0
      ? "No alignment columns"
      : `Columns ${(page.start + 1).toLocaleString()}-${page.end.toLocaleString()} of ${alignLen.toLocaleString()} · page ${page.pageIndex + 1}/${page.pageCount}`;
    progress.textContent = label;
    return { page, label };
  };

  const renderPage = (): void => {
    const generation = ++renderGeneration;
    gridEl.dataset.msaColorMode = colorMode;
    let { page, label: pageLabel } = showPage();

    // Keep the previous complete page selectable while the next page builds.
    // A generation token drops unfinished work after rapid Previous/Next clicks.
    const doc = root.ownerDocument;
    const fragment = doc.createDocumentFragment();
    let chunk = page.start;
    let rowIndex = 0;
    let blockEl: HTMLElement | null = null;
    let loadingShown = false;
    let firstFrame = true;
    const renderFrame = (): void => {
      if (generation !== renderGeneration) return;
      if (root.isConnected) wasMounted = true;
      else if (wasMounted) return;
      if (firstFrame) {
        firstFrame = false;
        // Narrower blocks change the page; recount it and build it in this same frame.
        if (!chunkFitted && fitChunkToWidth()) {
          ({ page, label: pageLabel } = showPage());
          chunk = page.start;
        }
        watchWidth();
      }
      let cells = 0;
      while (chunk < page.end && cells < 1200) {
        const chunkEnd = Math.min(chunk + chunkSize, page.end);
        if (!blockEl) {
          blockEl = doc.createElement("div");
          blockEl.className = "molbio-msa-block";
          blockEl.createDiv({
            text: `pos ${chunk + 1}-${chunkEnd}`,
            cls: "molbio-msa-pos-label",
          });
          fragment.appendChild(blockEl);
        }
        const seq = result.aligned[rowIndex];
        const isReference = Boolean(seq) && rowIndex === 0 && !consensusMode;
        const rowEl = blockEl.createDiv({
          cls: seq
            ? `molbio-msa-seq-row${isReference ? " is-reference" : ""}`
            : "molbio-msa-seq-row molbio-msa-consensus-row",
        });
        if (seq) rowEl.dataset.msaFindRow = String(rowIndex);
        const labelEl = rowEl.createSpan({
          cls: seq ? "molbio-msa-seq-label" : "molbio-msa-seq-label molbio-msa-consensus-label",
        });
        if (seq) {
          if (isReference) labelEl.createSpan({ text: "Ref", cls: "molbio-msa-reference-tag" });
          labelEl.append(seq.name);
          labelEl.title = seq.name;
        } else {
          labelEl.textContent = "Consensus";
        }
        const seqEl = rowEl.createSpan({ cls: "molbio-msa-seq-chars" });
        for (let col = chunk; col < chunkEnd; col++) {
          const ch = seq ? (seq.sequence[col] ?? "-") : (result.consensus[col] ?? "-");
          const isGap = ch === "-" || ch === ".";
          const cmp = seq && !isReference
            ? msaCompareResidues(ch, comparatorSeq[col] ?? "-", result.alphabet)
            : null;
          const showDot = showMatchDots && Boolean(seq) && !isReference && !isGap && cmp === true;
          const consCls = conservationClass(result.conservation[col] ?? 0, ch);
          let extraCls = "";
          if (colorMode === "mismatches") {
            extraCls = isGap
              ? "molbio-msa-base-gap"
              : cmp === false
                ? "molbio-msa-mismatch"
                : cmp === true || isReference
                  ? "molbio-msa-match"
                  : "";
          } else if (colorMode === "residues") {
            extraCls = msaResidueColorClass(ch, result.alphabet);
          }
          const span = seqEl.createSpan({
            text: showDot ? "." : ch,
            cls: `molbio-msa-char ${colorMode === "residues" ? "" : consCls}${extraCls ? ` ${extraCls}` : ""}${showDot ? " is-match-dot" : ""}`.replace(/\s+/g, " ").trim(),
            attr: { "data-msa-column": String(col + 1) },
          });
          if (showDot) span.dataset.msaResidue = ch;
        }
        cells += chunkEnd - chunk;
        rowIndex++;
        if (rowIndex > result.aligned.length) {
          rowIndex = 0;
          chunk = chunkEnd;
          blockEl = null;
        }
      }
      if (chunk < page.end) {
        // Only a page that spans frames says so; a one-frame page never
        // flashes the loading suffix.
        if (!loadingShown) {
          loadingShown = true;
          gridEl.setAttribute("aria-busy", "true");
          progress.textContent = `${pageLabel} · loading`;
        }
        requestAnimationFrame(renderFrame);
        return;
      }
      gridEl.replaceChildren(fragment);
      pendingFindNavigation = false;
      paintMsaFindHit(gridEl, find.current())?.scrollIntoView?.({ block: "nearest", inline: "center" });
      gridEl.removeAttribute("aria-busy");
      gridEl.dataset.columnStart = String(page.start + 1);
      gridEl.dataset.columnEnd = String(page.end);
      gridEl.dataset.estimatedDomCells = String(page.estimatedCells);
      progress.textContent = pageLabel;
    };
    requestAnimationFrame(renderFrame);
  };

  colorSelect.addEventListener("change", () => {
    colorMode = colorSelect.value as MsaColorMode;
    renderPage();
  });
  dotsInput.addEventListener("change", () => {
    showMatchDots = dotsInput.checked;
    renderPage();
  });

  previous.addEventListener("click", () => {
    const current = currentPage();
    requestedStart = Math.max(0, current.start - current.columnsPerPage);
    renderPage();
  });
  next.addEventListener("click", () => {
    const current = currentPage();
    requestedStart = Math.min(
      Math.max(0, alignLen - 1),
      current.start + current.columnsPerPage,
    );
    renderPage();
  });
  renderPage();
  return () => {
    // A frame still waiting to draw must find the block gone and start no watcher.
    disposed = true;
    renderGeneration++;
    unbindFind();
    printCleanup();
    fitObserver?.disconnect();
    fitObserver = null;
  };
}

function conservationClass(score: number, ch: string): string {
  if (ch === "-") return "molbio-msa-gap";
  if (score >= 0.9) return "molbio-msa-high";
  if (score >= 0.6) return "molbio-msa-med";
  return "molbio-msa-low";
}

/** A saved report in Reading or Live Preview opens in the full-width alignment tab. */
function renderOpenInTabButton(parent: HTMLElement, sourcePath: string, source: string): void {
  if (!sourcePath || !msaAlignmentTabHost()) return;
  const button = parent.createEl("button", {
    cls: "molbio-msa-copy-btn molbio-msa-block-open-tab",
    text: "Open in tab",
    attr: { type: "button", "aria-label": "Open in tab: this alignment at full width" },
  });
  button.dataset.passiveHint = "Open this alignment in a full-width tab";
  button.addEventListener("click", () => msaAlignmentTabHost()?.openPath(sourcePath, source));
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function alphabetValue(value: unknown): "dna" | "protein" | undefined {
  const normalized = stringValue(value).toLowerCase();
  return normalized === "dna" || normalized === "protein" ? normalized : undefined;
}
