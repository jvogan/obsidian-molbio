/**
 * auto-annotate-modal.ts — Scan a plasmid sequence against the built-in
 * feature library and let the user choose which matches to apply.
 *
 * When `useAutoAnnotateWorker` is true in plugin settings the scan runs in a
 * Web Worker (AutoAnnotateWorkerClient) to keep the main thread responsive.
 * Falls back transparently to the chunked main-thread scanner on any failure.
 */

import { App, TFile } from "obsidian";
import { notify } from "../util/notify";
import { scanForFeaturesIncludingVariantsAsync, BUILT_IN_FEATURES, type FoundFeature, type LibraryFeature } from "../plasmid/feature-library";
import { parsePlasmidBlock } from "../plasmid/parse";
import type { Plasmid } from "../plasmid/types";
import {
  autoAnnotatePlasmidChangedSinceScan,
  filterAutoAnnotateHitsAgainstLiveFeatures,
  formatAutoAnnotateHitName,
  planAutoAnnotateSelections,
  autoAnnotateFeatureFromHit,
  visibleAutoAnnotateNotes,
} from "../plasmid/auto-annotate-apply";
import { logActivity } from "./activity-log";
import { FeatureLibraryModal } from "./feature-library-modal";
import type { AutoAnnotateWorkerClient } from "../auto-annotate-worker-client";
import type { FeatureUndoStack } from "../undo-stack";
import { extractPlasmidBlockBody, insertFeatureLine, serializeFeatureLine } from "../plasmid/feature-yaml";
import { createMolBioId } from "../plasmid/identity";
import { refreshGeneratedFeatureCount } from "./dataview-sync";
import { getMolBioPlugin } from "../plugin-id";
import { createActionButton } from "./ui-utils";
import { afterFirstPaint } from "./modal-utils";
import { renderModalFooter } from "./modal-footer-actions";
import { MolBioModal } from "./molbio-modal";
import { FeatureModal } from "./add-feature-modal";

interface AutoAnnotateArgs {
  app: App;
  file: TFile;
  plasmid: Plasmid;
}

function libraryFeatureKey(feature: LibraryFeature): string {
  return [
    feature.name.trim().toLowerCase(),
    feature.type.trim().toLowerCase(),
    feature.sequence.trim().toUpperCase(),
  ].join("\0");
}

function autoAnnotateHitWrapsOrigin(
  hit: Pick<FoundFeature, "start" | "end">,
  plasmid: Pick<Plasmid, "topology" | "length">,
): boolean {
  return plasmid.topology === "circular" && hit.start > hit.end;
}

function formatAutoAnnotateHitPosition(
  hit: Pick<FoundFeature, "start" | "end">,
  plasmid: Pick<Plasmid, "topology" | "length">,
): string {
  const base = `${hit.start}..${hit.end}`;
  return autoAnnotateHitWrapsOrigin(hit, plasmid) ? `${base} (wraps origin)` : base;
}

function formatAutoAnnotateHitLength(
  hit: Pick<FoundFeature, "start" | "end">,
  plasmid: Pick<Plasmid, "topology" | "length">,
): string {
  if (autoAnnotateHitWrapsOrigin(hit, plasmid)) {
    return `${Math.max(0, plasmid.length - hit.start + 1 + hit.end)} bp`;
  }
  return `${Math.max(0, hit.end - hit.start + 1)} bp`;
}

const INITIAL_ROW_BATCH = 60;
const CHUNK_ROW_BATCH = 60;

export class AutoAnnotateModal extends MolBioModal {
  private readonly args: AutoAnnotateArgs;
  private found: FoundFeature[] = [];
  private userMovedFocus = false;
  private checked = new Set<number>(); // indices into found[]
  /** AbortController for the in-flight worker scan. */
  private abortController: AbortController | null = null;
  private rowMountFrame: number | null = null;
  private rowMountGeneration = 0;

  constructor(args: AutoAnnotateArgs) {
    super(args.app, { title: "Auto-annotate" });
    this.args = args;
  }

  onOpen(): void {
    super.onOpen();
    this.userMovedFocus = false;
    for (const event of ["pointerdown", "keydown"]) {
      this.contentEl.addEventListener(event, () => { this.userMovedFocus = true; }, { once: true });
    }
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-auto-annotate-modal");
    // Reserve final UI height so the modal doesn't grow visibly
    // when the scanning row (~141 px) is replaced by the full results
    // list (~479 px).
    contentEl.addClass("molbio-auto-annotate-reserve");

    const { plasmid, file } = this.args;

    // Resolve plugin to access custom features and worker client.
    const plugin = getMolBioPlugin<{
      settings?: { customFeatures?: LibraryFeature[]; useAutoAnnotateWorker?: boolean };
      autoAnnotateClient?: AutoAnnotateWorkerClient;
      featureUndoStack?: FeatureUndoStack;
    }>((this.app as any).plugins?.plugins);
    const customFeatures: LibraryFeature[] = plugin?.settings?.customFeatures ?? [];
    const merged = [...BUILT_IN_FEATURES, ...customFeatures];
    const customKeys = new Set(customFeatures.map(libraryFeatureKey));

    // Header context row. Keep the native modal title short and put the active
    // plasmid context in a bounded row so long names do not dominate or resize
    // the dialog chrome.
    const headerEl = contentEl.createDiv({ cls: "molbio-auto-annotate-header" });
    const contextEl = headerEl.createDiv({ cls: "molbio-auto-annotate-context" });
    contextEl.createDiv({ cls: "molbio-auto-annotate-context-kicker", text: "Active plasmid" });
    contextEl.createDiv({
      cls: "molbio-auto-annotate-context-name",
      text: plasmid.name,
      attr: { "data-full-text": plasmid.name, title: plasmid.name },
    });
    contextEl.createDiv({
      cls: "molbio-auto-annotate-context-meta",
      text: `${plasmid.length.toLocaleString()} bp · ${merged.length} signatures (${BUILT_IN_FEATURES.length} built-in, ${customFeatures.length} custom)`,
    });
    if (plugin) {
      const manageBtn = headerEl.createEl("button", {
        text: "Manage library…",
        cls: "molbio-text-btn molbio-auto-annotate-manage-btn",
        attr: { type: "button" },
      });
      manageBtn.addEventListener("click", () => {
        this.closeNow();
        // Open the library viewer in "both" mode so users
        // can inspect the built-in signatures auto-annotate is scanning
        // against, alongside their own custom library.
        new FeatureLibraryModal(this.app, plugin, { mode: "both" }).open();
      });
    }

    // Scan status row: label + Cancel scan button.
    const scanningRow = contentEl.createDiv({ cls: "molbio-auto-annotate-scanning-row" });
    const scanningEl = scanningRow.createEl("p", {
      text: `Scanning ${plasmid.length} bp against ${merged.length} ${merged.length === 1 ? "feature" : "features"} (${BUILT_IN_FEATURES.length} built-in, ${customFeatures.length} custom)…`,
      cls: "molbio-auto-annotate-desc",
    });
    const cancelScanBtn = scanningRow.createEl("button", {
      text: "Cancel scan",
      cls: "molbio-text-btn",
      attr: { type: "button" },
    });

    // Determine whether to use the worker.
    const workerClient = plugin?.autoAnnotateClient;
    const useWorker: boolean =
      plugin?.settings?.useAutoAnnotateWorker === true &&
      !!workerClient;

    const seq = plasmid.sequence ?? "";
    const topo: "circular" | "linear" =
      plasmid.topology === "circular" ? "circular" : "linear";

    // Fresh AbortController for this scan; aborted by Cancel button or onClose.
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    cancelScanBtn.addEventListener("click", () => {
      this.abortController?.abort();
      scanningRow.remove();
      contentEl.createEl("p", {
        text: "Scan cancelled.",
        cls: "molbio-auto-annotate-desc",
      });
    });

    const runScan = (): Promise<FoundFeature[]> => {
      if (useWorker && workerClient) {
        return workerClient.scan(
          seq,
          topo,
          customFeatures,
          signal,
        );
      }
      return scanForFeaturesIncludingVariantsAsync(seq, topo, merged, { signal });
    };

    // Show the scanning row before a fallback scan starts on the main thread.
    void afterFirstPaint().then(() => {
      if (signal.aborted) return [];
      return runScan();
    }).then((hits) => {
      if (signal.aborted) return; // user cancelled; don't render
      this.found = hits;
      scanningRow.remove();
      this.renderResults(contentEl, file, plasmid, merged, customKeys);
    }).catch((err) => {
      // AbortError is expected on user cancel — leave the "Scan cancelled." note in place.
      if (signal.aborted || (err && (err as { name?: string }).name === "AbortError")) {
        return;
      }
      console.warn("[molbio] auto-annotate worker scan failed, retrying on main thread:", err);
      void scanForFeaturesIncludingVariantsAsync(seq, topo, merged, { signal }).then((hits) => {
        if (signal.aborted) return;
        this.found = hits;
        scanningRow.remove();
        this.renderResults(contentEl, file, plasmid, merged, customKeys);
      }).catch((fallbackErr) => {
        if (signal.aborted || (fallbackErr && (fallbackErr as { name?: string }).name === "AbortError")) return;
        scanningRow.remove();
        notify.error("Auto-annotate", fallbackErr);
      });
    });
  }

  /** Populate the modal with scan results once the scan promise resolves. */
  private renderResults(
    contentEl: HTMLElement,
    file: TFile,
    plasmid: Plasmid,
    merged: LibraryFeature[],
    customKeys: Set<string>,
  ): void {
    this.cancelPendingRowMount();
    const context = { topology: plasmid.topology, length: plasmid.length };
    const selections = planAutoAnnotateSelections(this.found, plasmid.features, context);
    const novel = selections.filter((selection) => selection.kind !== "existing");

    if (novel.length === 0 && this.found.length === 0) {
      contentEl.createEl("p", {
        text: "No matches found in the feature library.",
        cls: "molbio-auto-annotate-empty",
      });
      this.renderEmptyResultActions(contentEl);
      return;
    }

    // Summary line.
    const summary = contentEl.createEl("p", { cls: "molbio-auto-annotate-summary" });
    const totalMatches = this.found.length;
    const novelCount = novel.length;
    const existingCount = totalMatches - novelCount;
    const suggestedCount = selections.filter((selection) => selection.kind === "select").length;
    const reviewCount = novelCount - suggestedCount;
    summary.textContent = novelCount === 0
      ? `Found ${totalMatches} match${totalMatches === 1 ? "" : "es"}, all already annotated.`
      : `Found ${totalMatches} match${totalMatches === 1 ? "" : "es"} (${suggestedCount} suggested, ${reviewCount} to review, ${existingCount} already annotated).`;

    const controls = contentEl.createDiv({ cls: "molbio-auto-annotate-controls" });
    if (novelCount > 0) {
      const helper = controls.createEl("p", { cls: "molbio-auto-annotate-helper" });
      helper.appendText("Best full matches are pre-selected. Review alternatives before adding.");
    }
    const sourceKey = controls.createEl("p", { cls: "molbio-auto-annotate-source-key" });
    sourceKey.createEl("strong", { text: "Source" });
    sourceKey.appendText(" · Built-in / Custom");
    const actionRow = controls.createDiv({ cls: "molbio-auto-annotate-actions" });
    const selectAll = actionRow.createEl("button", { text: "Select all", attr: { type: "button" } });
    const selectNone = actionRow.createEl("button", { text: "Select none", attr: { type: "button" } });

    // Results table.
    const tableWrap = contentEl.createDiv({ cls: "molbio-auto-annotate-table-wrap" });
    const table = tableWrap.createEl("table", { cls: "molbio-auto-annotate-table" });
    const thead = table.createEl("thead");
    const headerRow = thead.createEl("tr");
    headerRow.createEl("th", { text: "Add", cls: "molbio-auto-annotate-col-add" });
    headerRow.createEl("th", { text: "Feature", cls: "molbio-auto-annotate-col-feature" });
    headerRow.createEl("th", { text: "Type", cls: "molbio-auto-annotate-col-type" });
    headerRow.createEl("th", { text: "Position", cls: "molbio-auto-annotate-col-position" });
    headerRow.createEl("th", { text: "Strand", cls: "molbio-auto-annotate-col-strand" });
    headerRow.createEl("th", { text: "Length", cls: "molbio-auto-annotate-col-length" });
    headerRow.createEl("th", { text: "Source", cls: "molbio-auto-annotate-col-source" });

    const tbody = table.createEl("tbody");
    const checkboxes: Array<HTMLInputElement | undefined> = new Array(this.found.length);

    // Pre-populate selections across all hits so counts, Select all/none, and
    // Apply remain exact even while trailing table chunks mount asynchronously.
    this.checked.clear();
    for (let i = 0; i < selections.length; i++) {
      if (selections[i].kind === "select") this.checked.add(i);
    }

    const mountRow = (i: number): void => {
      const f = this.found[i];
      const selection = selections[i];
      const isCustom = customKeys.has(libraryFeatureKey(f.library));
      const candidate = autoAnnotateFeatureFromHit(f, plasmid, isCustom ? "custom" : "built-in");
      const displayName = formatAutoAnnotateHitName({ ...f, library: { ...f.library, name: candidate.name } });
      const existing = selection.kind === "existing" ? selection.feature : undefined;
      const existingIndex = selection.kind === "existing" ? selection.featureIndex : -1;
      const isExisting = selection.kind === "existing";
      const positionLabel = formatAutoAnnotateHitPosition(f, plasmid);
      const tr = tbody.createEl("tr");
      if (isExisting) tr.addClass("molbio-auto-annotate-existing");

      const checkboxLabel = isExisting
        ? `${displayName} at ${positionLabel} is already annotated`
        : `Add ${displayName} at ${positionLabel}`;
      const cbTd = tr.createEl("td", { cls: "molbio-auto-annotate-col-add" });
      const cbLabel = cbTd.createEl("label", { cls: "molbio-auto-annotate-check" });
      const cb = cbLabel.createEl("input", { type: "checkbox" });
      cbLabel.createSpan({
        cls: "molbio-sr-only",
        text: checkboxLabel,
      });
      cb.disabled = isExisting;
      cb.checked = !isExisting && this.checked.has(i);
      cb.addEventListener("change", () => {
        if (cb.checked) this.checked.add(i);
        else this.checked.delete(i);
        updateApplyBtn();
      });
      checkboxes[i] = cb;

      const featureTd = tr.createEl("td", {
        text: displayName,
        cls: "molbio-auto-annotate-col-feature",
        attr: { title: displayName, "aria-description": displayName, "data-full-text": displayName },
      });
      if (existing) {
        const match = featureTd.createDiv({
          cls: "molbio-auto-annotate-match",
        });
        match.createSpan({ text: "Already annotated", cls: "molbio-auto-annotate-existing-tag" });
        match.createSpan({ text: `Matches ${existing.name}` });
        const rename = match.createEl("button", { text: "Rename existing", attr: { type: "button" } });
        rename.addEventListener("click", () => {
          this.closeNow();
          new FeatureModal({
            app: this.app, file, plasmidLength: plasmid.length, topology: plasmid.topology,
            editing: { yamlIndex: existingIndex, feature: existing },
          }).open();
        });
      } else if (selection.kind === "alternative") {
        featureTd.createDiv({ cls: "molbio-auto-annotate-match", text: `Alternative to ${selection.name}` });
      } else if (selection.kind === "duplicate") {
        featureTd.createDiv({ cls: "molbio-auto-annotate-match", text: selection.message });
      } else if (selection.kind === "partial") {
        featureTd.createDiv({ cls: "molbio-auto-annotate-match", text: "Short signature · review before adding" });
      }
      const warning = visibleAutoAnnotateNotes(candidate.notes);
      if (warning) featureTd.createDiv({ cls: "molbio-auto-annotate-match", text: warning });
      const typeLabel = candidate.type.replace(/_/g, " ");
      tr.createEl("td", { text: typeLabel, cls: "molbio-auto-annotate-col-type" });
      tr.createEl("td", { text: positionLabel, cls: "molbio-auto-annotate-col-position", attr: { title: positionLabel } });
      tr.createEl("td", { text: f.strand === 1 ? "+" : "−", cls: "molbio-auto-annotate-col-strand" });
      tr.createEl("td", { text: formatAutoAnnotateHitLength(f, plasmid), cls: "molbio-auto-annotate-col-length" });
      const sourceTd = tr.createEl("td", { cls: "molbio-auto-annotate-col-source" });
      sourceTd.createEl("span", {
        text: isCustom ? "Custom" : "Built-in",
        cls: isCustom
          ? "molbio-source-badge molbio-source-badge--custom"
          : "molbio-source-badge molbio-source-badge--builtin",
        attr: {
          "aria-description": isCustom
            ? `Custom library source: ${f.library.name}`
            : `Built-in library source: ${f.library.name}`,
          "data-source-name": f.library.name,
        },
      });
    };

    const scheduleFrame = typeof requestAnimationFrame === "function" ? requestAnimationFrame : null;
    const syncLimit = scheduleFrame ? Math.min(this.found.length, INITIAL_ROW_BATCH) : this.found.length;
    for (let i = 0; i < syncLimit; i++) mountRow(i);
    if (syncLimit < this.found.length && scheduleFrame) {
      const mountGeneration = this.rowMountGeneration;
      let nextIndex = syncLimit;
      const mountNextChunk = (): void => {
        this.rowMountFrame = null;
        if (mountGeneration !== this.rowMountGeneration || this.abortController?.signal.aborted) return;
        const end = Math.min(this.found.length, nextIndex + CHUNK_ROW_BATCH);
        for (let i = nextIndex; i < end; i++) mountRow(i);
        nextIndex = end;
        if (nextIndex < this.found.length) {
          this.rowMountFrame = scheduleFrame(mountNextChunk);
        }
      };
      this.rowMountFrame = scheduleFrame(mountNextChunk);
    }

    selectAll.addEventListener("click", () => {
      for (let i = 0; i < this.found.length; i++) {
        if (selections[i].kind !== "existing") {
          this.checked.add(i);
          const cb = checkboxes[i];
          if (cb && !cb.disabled) cb.checked = true;
        }
      }
      updateApplyBtn();
    });

    selectNone.addEventListener("click", () => {
      for (let i = 0; i < checkboxes.length; i++) {
        const cb = checkboxes[i];
        if (cb && !cb.disabled) cb.checked = false;
      }
      this.checked.clear();
      updateApplyBtn();
    });

    // Error region for apply failures. Hidden until needed; we
    // surface the error here and offer a Retry button so the user does not lose
    // their checkbox selection on transient vault errors.
    const errorRegion = contentEl.createDiv({ cls: "molbio-auto-annotate-error-region" });
    errorRegion.hide();

    // The shared footer docks outside the modal's scrolling content.
    const action = {
      label: "Apply features",
      primary: true,
      busyLabel: "Applying…",
      onClick: async (): Promise<void> => { await runApply(); },
    };
    const footer = renderModalFooter(contentEl, this, { actions: [action], closeLabel: "Close" });
    const applyBtn = footer.actionsEl.querySelector<HTMLButtonElement>(".molbio-modal-footer-action")!;

    const runApply = async (): Promise<void> => {
      try {
        await this.applyFeatures(customKeys);
        this.close();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // Surface the error inline; preserve `this.checked` (selection) untouched
        // so Retry re-runs against the same set the user picked.
        errorRegion.empty();
        errorRegion.show();
        errorRegion.addClass("molbio-error");
        errorRegion.createDiv({
          text: "Couldn't apply features",
          cls: "molbio-error-title",
        });
        errorRegion.createDiv({ text: message });
        const retryRow = errorRegion.createDiv({ cls: "molbio-auto-annotate-error-actions" });
        const retryBtn = retryRow.createEl("button", {
          text: "Retry apply",
          cls: "mod-cta",
          attr: { type: "button" },
        });
        retryBtn.addEventListener("click", () => {
          errorRegion.hide();
          errorRegion.removeClass("molbio-error");
          void runApply();
        });
      }
    };

    applyBtn.disabled = this.checked.size === 0;
    if (!applyBtn.disabled && !this.userMovedFocus) applyBtn.focus({ preventScroll: true });

    const updateApplyBtn = () => {
      applyBtn.textContent = `Apply ${this.checked.size} feature${this.checked.size === 1 ? "" : "s"}`;
      applyBtn.disabled = this.checked.size === 0;
    };
  }

  private renderEmptyResultActions(parent: HTMLElement): void {
    const actions = parent.createDiv({
      cls: "molbio-auto-annotate-actions",
      attr: { role: "group", "aria-label": "Auto-annotate recovery actions" },
    });
    const plugin = getMolBioPlugin<{
      settings?: { customFeatures?: LibraryFeature[] };
      saveSettings?: () => Promise<void>;
    }>((this.app as any).plugins?.plugins);
    if (plugin) {
      const libraryBtn = actions.createEl("button", {
        text: "Open feature library",
        attr: { type: "button" },
      });
      libraryBtn.addEventListener("click", () => {
        this.closeNow();
        // Surface both the built-in scanner library AND
        // the user's custom library so the post-scan "Open Feature Library"
        // affordance answers "what was scanned?" not just "what did I add?"
        new FeatureLibraryModal(this.app, plugin, { mode: "both" }).open();
      });
    }
    const closeBtn = actions.createEl("button", { text: "Close", attr: { type: "button" } });
    closeBtn.addEventListener("click", () => this.close());
  }

  private async applyFeatures(customKeys: Set<string>): Promise<void> {
    const { file, plasmid } = this.args;
    const checkedHits = [...this.checked].map((i) => this.found[i]);
    if (checkedHits.length === 0) return;

    // Resolve the shared FeatureUndoStack so a successful apply can be
    // reversed via Cmd-Z. Without this snapshot the plasmid panel's Cmd-Z
    // either no-ops or undoes a stale prior edit, forcing users to delete
    // each newly-added feature manually.
    const plugin = getMolBioPlugin<{
      featureUndoStack?: FeatureUndoStack;
    }>((this.app as any).plugins?.plugins);
    const undoStack = plugin?.featureUndoStack;

    // Capture the pre-apply plasmid block body from INSIDE vault.process so it
    // reflects the live source after any concurrent user/agent edits. The same
    // transaction reparses live features before inserting, so auto-annotate can
    // skip duplicates introduced while the modal was open.
    let preApplySnapshot: string | null = null;
    let postApplySnapshot: string | null = null;
    let skippedOverlap = 0;
    let skippedMessages: string[] = [];
    let missingBlock = false;
    let wrote = false;
    let processError: Error | null = null;
    let stalePlasmidError: Error | null = null;
    const insertedHits: FoundFeature[] = [];

    try {
      // Insert into the plasmid block via the shared LENIENT helper.
      // insertFeatureLine (locatePlasmidBlock — lenient `[^\n]*\n`, fence-preserving,
      // THROWS on no block) appends each feature line. A strict fence write would
      // silently return the source UNCHANGED on CRLF / trailing-space / fence-param
      // notes while the modal still pushed an undo entry, logged activity, and showed
      // "Added N features", so `wrote` gates the success path: a genuine no-op cannot
      // fabricate success.
      await this.app.vault.process(file, (src) => {
        let liveBody: string;
        try {
          liveBody = extractPlasmidBlockBody(src);
        } catch {
          missingBlock = true;
          return src;
        }

        const parsed = parsePlasmidBlock(liveBody);
        if (!parsed.ok) {
          stalePlasmidError = new Error("Plasmid changed since scan; run Auto-annotate again.");
          return src;
        }
        const livePlasmid = parsed.plasmid;
        if (autoAnnotatePlasmidChangedSinceScan(plasmid, livePlasmid)) {
          stalePlasmidError = new Error("Plasmid changed since scan; run Auto-annotate again.");
          return src;
        }

        preApplySnapshot = liveBody;
        let next = src;
        const filterResult = filterAutoAnnotateHitsAgainstLiveFeatures(checkedHits, livePlasmid.features, {
          topology: livePlasmid.topology,
          length: livePlasmid.length,
        });

        try {
          for (const hit of filterResult.toAdd) {
            const source = customKeys.has(libraryFeatureKey(hit.library)) ? "custom" : "built-in";
            const line = serializeFeatureLine({
              ...autoAnnotateFeatureFromHit(hit, livePlasmid, source),
              id: createMolBioId("mbf"),
              source,
            });
            next = insertFeatureLine(next, line);
          }
        } catch (error) {
          processError = error instanceof Error ? error : new Error(String(error));
          return src;
        }

        skippedOverlap = filterResult.skippedOverlap;
        skippedMessages = filterResult.skippedMessages;
        insertedHits.splice(0, insertedHits.length, ...filterResult.toAdd);
        wrote = next !== src;
        if (wrote) postApplySnapshot = extractPlasmidBlockBody(next);
        return refreshGeneratedFeatureCount(next);
      });

      if (stalePlasmidError) throw stalePlasmidError;
      if (processError) throw processError;
      if (!wrote) {
        if (skippedOverlap > 0) {
          notify.warn(skippedMessages.join(" "));
          return;
        }
        if (missingBlock) {
          notify.warn(`Couldn't add features to ${plasmid.name} — no plasmid block found in this note.`);
          return;
        }
        notify.warn(`Couldn't add features to ${plasmid.name} — no plasmid block found in this note.`);
        return;
      }

      // Apply succeeded — record the snapshot so Cmd-Z restores the
      // pre-apply state in one shot. We push AFTER vault.process so a
      // failed write doesn't leave a misleading undo entry.
      if (undoStack && preApplySnapshot !== null && postApplySnapshot !== null) {
        undoStack.push(file.path, {
          description: `Auto-annotate (${insertedHits.length} feature${insertedHits.length === 1 ? "" : "s"})`,
          snapshot: preApplySnapshot,
          expectedSnapshot: postApplySnapshot,
          timestamp: new Date().toISOString(),
        });
      }

      logActivity(this.app, file, "auto-annotate",
        `Added ${insertedHits.length} ${insertedHits.length === 1 ? "feature" : "features"}: ${insertedHits.map((f) => f.library.name).join(", ")}`,
      );

      // Surface the IoU-skipped count alongside the added count
      // so the user understands why their checkbox total may not match the
      // applied total. We only mention skipped when it's non-zero to avoid
      // cluttering the common case.
      const addedMsg = `Added ${insertedHits.length} feature${insertedHits.length === 1 ? "" : "s"} to ${plasmid.name}.`;
      const skippedMsg = skippedOverlap > 0
        ? ` ${skippedMessages.join(" ")}`
        : "";
      notify.ok(addedMsg + skippedMsg);
    } catch (err) {
      // Re-throw so the caller (tryApply wrapper) can show inline error +
      // Retry. We skip the toast here to avoid a redundant signal — the
      // inline error region carries the message and the retry CTA.
      throw err;
    }
  }

  private cancelPendingRowMount(): void {
    this.rowMountGeneration += 1;
    if (this.rowMountFrame !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rowMountFrame);
    }
    this.rowMountFrame = null;
  }

  onClose(): void {
    // Abort any in-flight scan and batched row rendering so callbacks don't fire against a torn-down modal.
    this.cancelPendingRowMount();
    this.abortController?.abort();
    this.abortController = null;
    // Clear the reserved min-height so the contentEl is reset for next open.
    this.contentEl.removeClass("molbio-auto-annotate-reserve");
    this.contentEl.empty();
    super.onClose();
  }
}
