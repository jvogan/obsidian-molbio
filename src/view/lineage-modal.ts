/**
 * lineage-modal.ts — Cloning lineage tree view.
 *
 * Scans vault for structured molbio-parent-notes metadata plus
 * "Derived from [[...]]" wikilinks in plasmid notes and renders a tree
 * showing parent → child derivation chains.
 * Each node is clickable to open the note.
 *
 * Features:
 *   - Multi-parent: every "Derived from [[...]]" link (not just the first) is parsed.
 *   - Orphan toggle: show plasmids with no derivation links at all.
 *   - Cycle detection: DFS with per-branch visited set, cycles rendered with "(cycle)" label.
 */

import { App, TFile } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { notify } from "../util/notify";
import { loadVaultPlasmids } from "../vault-utils";
import { ensureGeneratedOutputFolder, findUnusedVaultPath } from "../vault-names";
import { generatedFolder } from "../molbio-folders";
import { buildLineageCanvas } from "../plasmid/lineage-canvas";
import { CreatePlasmidModal } from "./create-plasmid-modal";
import { PlasmidLibraryModal } from "./library-modal";
import { createActionButton, showLoadingOverlay, type LoadingController } from "./ui-utils";
import { openGraphNote } from "./graph-open-helpers";
import { PARENT_KEYS } from "../molbio-relation-keys";
import { getVaultNoteIndex } from "../vault-note-index";
import {
  buildLegacyLineageGraph,
  normalizeLegacyLineageReference,
  type LegacyLineageNode,
  type LegacyLineageSource,
} from "./lineage-identity";

// ────────────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────────────

type LineageNode = LegacyLineageNode;

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

/**
 * Single-instance guard. The cloning lineage modal scans the vault and builds
 * the full derivation tree on open; rapid double-invocation via command
 * palette or UI buttons can stack two modals.
 */
let activeLineageModal: LineageModal | null = null;

export class LineageModal extends MolBioModal {
  private showOrphans = false;
  /** Full graph, built once on open. */
  private graph: Map<string, LineageNode> = new Map();
  /** Container element for the rendered tree (re-rendered on toggle). */
  private treeContainer!: HTMLElement;
  /** Stats element (re-rendered on toggle). */
  private statsEl!: HTMLElement;
  /** Names shared by more than one real vault path, computed once per load. */
  private duplicateDisplayNames = new Set<string>();
  private isOpen = false;
  /** Distinguish one open/close lifecycle from a later reopen of this instance. */
  private loadGeneration = 0;
  constructor(app: App) {
    super(app, { title: "Cloning lineage" });
  }

  open(): void {
    // Check attachment at invocation time: a failed open or host detach may
    // leave a controller whose onClose never ran.
    if (activeLineageModal?.modalEl?.isConnected) {
      activeLineageModal.modalEl.focus();
      return;
    }
    activeLineageModal?.close();
    activeLineageModal = this;
    try {
      super.open();
    } catch (error) {
      this.close();
      throw error;
    }
    if (this.modalEl && !this.modalEl.isConnected) this.close();
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    this.isOpen = true;
    const loadGeneration = ++this.loadGeneration;
    contentEl.empty();
    contentEl.addClass("molbio-lineage-modal");

    // Canonical 150ms-debounced loading overlay replaces the bespoke
    // `.molbio-library-loading` div so the spinner is consistent across every
    // vault-scan modal.
    const loader = showLoadingOverlay(contentEl, {
      text: "Scanning vault for derivation links…",
    });

    void this.loadLineage(loader, loadGeneration);
  }

  private async loadLineage(loader: LoadingController, loadGeneration: number): Promise<void> {
    const { contentEl } = this;
    let plasmids: Awaited<ReturnType<typeof loadVaultPlasmids>>;
    try {
      plasmids = await loadVaultPlasmids(this.app);
    } catch (error) {
      if (!this.isOpen || loadGeneration !== this.loadGeneration) return;
      loader.hide();
      contentEl.empty();
      const failure = contentEl.createDiv({
        cls: "molbio-modal-empty-state",
        attr: { role: "alert" },
      });
      failure.createEl("h3", {
        cls: "molbio-modal-empty-state-title",
        text: "Could not scan plasmid notes",
      });
      failure.createEl("p", {
        cls: "molbio-modal-empty-state-desc",
        text: error instanceof Error ? error.message : String(error),
      });
      createActionButton(failure.createDiv({ cls: "molbio-modal-empty-state-actions" }), {
        text: "Try again",
        cta: true,
        onClick: () => {
          if (loadGeneration !== this.loadGeneration) return;
          contentEl.empty();
          const nextLoader = showLoadingOverlay(contentEl, {
            text: "Scanning vault for derivation links…",
          });
          void this.loadLineage(nextLoader, ++this.loadGeneration);
        },
      });
      return;
    }
    if (!this.isOpen || loadGeneration !== this.loadGeneration) return;
    const noteIndex = getVaultNoteIndex(this.app);
    if (noteIndex) {
      await noteIndex.ensureReady();
      await noteIndex.settle();
    }
    const identityLookup = noteIndex
      ? (reference: string) => noteIndex.identityPathCandidates(reference)
      : undefined;
    this.graph.clear();
    this.duplicateDisplayNames.clear();

    // Regex: matches every "Derived from [[Name]]" or "Derived from [[Name|Display]]".
    const derivedRegex = /Derived from \[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;

    // Parse structured parent metadata first, then prose links from
    // each note body for legacy notes and normal Obsidian graph readability.
    const sources: LegacyLineageSource[] = [];
    for (const vp of plasmids) {
      const source: LegacyLineageSource = { path: vp.path, name: vp.name, parents: [] };
      try {
        const file = this.app.vault.getAbstractFileByPath(vp.path);
        if (!(file instanceof TFile)) {
          source.incompleteReason = "the note could not be found in the vault";
          sources.push(source);
          continue;
        }
        const content = await this.app.vault.cachedRead(file);
        if (!this.isOpen || loadGeneration !== this.loadGeneration) return;
        const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
        const parentNames = new Set<string>(PARENT_KEYS.flatMap((key) =>
          readParentNotesFromMetadata(frontmatter?.[key]),
        ));
        for (const m of content.matchAll(derivedRegex)) {
          const parentReference = normalizeLegacyLineageReference(m[1]);
          if (parentReference) parentNames.add(parentReference);
        }
        source.parents = [...parentNames];
      } catch (error) {
        source.incompleteReason = error instanceof Error ? error.message : String(error);
      }
      sources.push(source);
    }

    const lineage = buildLegacyLineageGraph(sources, identityLookup);
    this.graph = new Map(lineage.nodes.map((node) => [node.key, node]));
    this.duplicateDisplayNames = duplicateDisplayNames(this.graph.values());

    loader.hide();
    if (!this.isOpen || loadGeneration !== this.loadGeneration) return;

    const hasPlasmids = plasmids.length > 0;

    contentEl.createEl("p", {
      cls: "molbio-modal-hint molbio-modal-workflow-cue molbio-sr-only",
      text: "Parent-linked plasmids → derived notes.",
    });

    // ── "How to track lineage" expandable section ──────────────────────────
    const howEl = contentEl.createDiv({ cls: "molbio-lineage-how-section" });
    const howHeader = howEl.createEl("button", {
      text: "How it works",
      cls: "molbio-lineage-how-header",
      attr: { type: "button", "aria-expanded": String(!hasPlasmids) },
    });
    const howBody = howEl.createDiv({ cls: "molbio-lineage-how-body" });
    howBody.id = "molbio-lineage-how-body";
    howHeader.setAttribute("aria-controls", howBody.id);
    // Render inline code formatting with a real
    // <code> element instead of literal backtick characters. createEl's
    // `text:` option does not interpret markdown, so a string with
    // backticks would reach the DOM literally.
    {
      const onboardingP = howBody.createEl("p");
      onboardingP.appendText(
        "MolBio builds the lineage tree by scanning your plasmid notes for ",
      );
      onboardingP.createEl("code", { text: "Derived from [[parent]]" });
      onboardingP.appendText(
        " lines. Add one to any note to record its parent plasmid.",
      );
    }
    const example = howBody.createEl("pre", { cls: "molbio-lineage-how-example" });
    example.setText("Derived from [[pUC19]]");
    // Collapsed by default unless vault is empty
    howBody.style.display = hasPlasmids ? "none" : "";
    howHeader.addEventListener("click", () => {
      const expanded = howBody.style.display === "none";
      howBody.style.display = expanded ? "" : "none";
      howHeader.setAttribute("aria-expanded", String(expanded));
    });

    if (lineage.warnings.length > 0) {
      const warningsEl = contentEl.createDiv({
        cls: "molbio-lineage-warnings",
        attr: { role: "status" },
      });
      warningsEl.createEl("strong", { text: "Lineage scan needs attention" });
      const list = warningsEl.createEl("ul");
      for (const warning of lineage.warnings) {
        list.createEl("li", { text: warning });
      }
    }

    if (!hasPlasmids) {
      // Show empty-state teaching block with create button
      const emptyEl = contentEl.createDiv({ cls: "molbio-modal-empty-state" });
      emptyEl.createEl("h4", {
        text: "No plasmids in your vault.",
        cls: "molbio-modal-empty-state-title",
      });
      emptyEl.createEl("p", {
        text: "Create at least one plasmid to start tracking lineage. Once you have plasmids, add \"Derived from [[parent]]\" lines to notes to build the tree.",
        cls: "molbio-modal-empty-state-desc",
      });
      const actionsEl = emptyEl.createDiv({ cls: "molbio-modal-empty-state-actions" });
      createActionButton(actionsEl, {
        text: "Create new plasmid…",
        cta: true,
        onClick: () => {
          this.close();
          new CreatePlasmidModal(this.app).open();
        },
      });
    }

    // ── Header with orphan toggle ──────────────────────────────────────────
    this.statsEl = contentEl.createDiv({ cls: "molbio-lineage-stats" });
    const header = contentEl.createDiv({ cls: "molbio-lineage-header" });

    const openLibraryBtn = header.createEl("button", {
      text: "Open library",
      cls: "molbio-lineage-library-btn",
    });
    openLibraryBtn.title = "Open the plasmid library to inspect, search, or open source notes.";
    openLibraryBtn.addEventListener("click", () => {
      this.close();
      new PlasmidLibraryModal(this.app).open();
    });

    const canvasBtn = header.createEl("button", {
      text: "Canvas",
      cls: "molbio-lineage-canvas-btn",
    });
    canvasBtn.title = "Create an Obsidian Canvas with linked plasmid notes and derivation edges.";
    canvasBtn.addEventListener("click", () => {
      void this.createLineageCanvas();
    });

    const orphansBtn = header.createEl("button", {
      text: "Orphans",
      cls: "molbio-lineage-orphans-btn",
    });
    orphansBtn.title = "Show plasmids that are not linked to any derivation chain.";
    orphansBtn.setAttribute("aria-pressed", String(this.showOrphans));
    orphansBtn.addEventListener("click", () => {
      this.showOrphans = !this.showOrphans;
      orphansBtn.toggleClass("is-active", this.showOrphans);
      orphansBtn.setAttribute("aria-pressed", String(this.showOrphans));
      this.render();
    });

    this.treeContainer = contentEl.createDiv({ cls: "molbio-lineage-tree-container" });
    this.render();
  }

  onClose(): void {
    // Release the singleton so a subsequent open() constructs successfully.
    if (activeLineageModal === this) {
      activeLineageModal = null;
    }
    this.isOpen = false;
    this.loadGeneration += 1;
    this.contentEl.empty();
    super.onClose();
  }

  // ── Render (called on open and on orphan-toggle) ─────────────────────────

  private render(): void {
    this.treeContainer.empty();

    // Count plasmids with at least one derivation link.
    const anyLinks = [...this.graph.values()].some(
      (n) => n.parents.length > 0 || n.children.length > 0,
    );

    if (!anyLinks) {
      this.statsEl.setText("");
      this.treeContainer.createEl("p", {
        text:
          'No derivation links found. Add "Derived from [[source]]" to a plasmid note ' +
          "to see the lineage tree.",
        cls: "molbio-lineage-empty",
      });
      return;
    }

    // Determine roots: nodes with no parents.
    // When showOrphans is false, exclude nodes that also have no children.
    const roots: LineageNode[] = [];
    for (const node of this.graph.values()) {
      if (node.parents.length === 0) {
        if (this.showOrphans || node.children.length > 0) {
          roots.push(node);
        }
      }
    }
    roots.sort((a, b) => this.displayNodeName(a).localeCompare(this.displayNodeName(b)) || a.key.localeCompare(b.key));

    // Stats
    const inLineage = [...this.graph.values()].filter(
      (n) => n.parents.length > 0 || n.children.length > 0,
    ).length;
    const orphanCount = [...this.graph.values()].filter(
      (n) => n.parents.length === 0 && n.children.length === 0,
    ).length;
    const maxDepth = this.computeMaxDepth(roots);
    this.statsEl.empty();
    for (const label of [
      `${inLineage} linked plasmids`,
      `${roots.length} root${roots.length === 1 ? "" : "s"}`,
      `${maxDepth} generation${maxDepth === 1 ? "" : "s"}`,
      ...(orphanCount > 0 ? [`${orphanCount} orphans`] : []),
    ]) this.statsEl.createSpan({ cls: "molbio-lineage-stat", text: label });

    if (roots.length === 0) {
      this.treeContainer.createEl("p", {
        text: "All plasmids have parents — possible cycle or all orphaned.",
        cls: "molbio-lineage-empty",
      });
      return;
    }

    const treeEl = this.treeContainer.createDiv({ cls: "molbio-lineage-tree" });
    for (const root of roots) {
      this.renderNode(treeEl, root, 0, new Set<string>());
    }
  }

  // ── Tree node rendering (DFS with cycle detection) ─────────────────────

  private renderNode(
    parent: HTMLElement,
    node: LineageNode,
    depth: number,
    visited: Set<string>,
  ): void {
    // Cycle detection: if we've already visited this node in the current branch.
    if (visited.has(node.key)) {
      const cycleEl = parent.createDiv({ cls: "molbio-lineage-node molbio-lineage-cycle-row" });
      cycleEl.style.paddingLeft = `${depth * 20}px`;
      if (depth > 0) {
        cycleEl.createSpan({ cls: "molbio-lineage-connector" });
      }
      cycleEl.createSpan({
        text: this.displayNodeName(node) + " (cycle)",
        cls: "molbio-lineage-cycle",
      });
      return;
    }

    const row = parent.createDiv({ cls: "molbio-lineage-node" });
    row.style.paddingLeft = `${depth * 20}px`;

    // Tree connector
    if (depth > 0) {
      row.createSpan({ cls: "molbio-lineage-connector" });
    }

    // Safety invariant: openNote() routes through openGraphNote, whose
    // missing-target branch is create-on-click. The click handler is attached ONLY
    // inside this `node.path` guard — phantom/external ancestors (path:"") render as a
    // non-clickable span below. Do NOT attach a click handler to a path:"" node or it
    // would silently create an empty note at the vault root.
    if (node.path) {
      const nameEl = row.createEl("button", {
        text: this.displayNodeName(node),
        cls: "molbio-lineage-name molbio-lineage-clickable molbio-lineage-name-btn",
      });
      nameEl.title = `Click to open ${node.path}`;
      nameEl.addEventListener("click", () => void this.openNote(node.path));
    } else {
      const nameEl = row.createSpan({
        text: this.displayNodeName(node),
        cls: "molbio-lineage-name molbio-lineage-missing",
      });
      nameEl.title = node.unresolvedReason === "ambiguous"
        ? `${node.name} is ambiguous; choose an exact folder-qualified path`
        : `${node.name} (not found in vault)`;
    }

    const children = node.children
      .map((childKey) => this.graph.get(childKey))
      .filter((child): child is LineageNode => Boolean(child))
      .sort((a, b) => this.displayNodeName(a).localeCompare(this.displayNodeName(b)) || a.key.localeCompare(b.key));
    if (children.length > 0) {
      row.createSpan({
        text: ` (${children.length} derived)`,
        cls: "molbio-lineage-child-count",
      });
    }

    // Recursively render children using a NEW visited set per branch so
    // siblings don't falsely flag each other as cycles.
    const branchVisited = new Set(visited);
    branchVisited.add(node.key);
    for (const child of children) {
      this.renderNode(parent, child, depth + 1, new Set(branchVisited));
    }
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private computeMaxDepth(roots: LineageNode[]): number {
    let max = 0;
    const dfs = (node: LineageNode, depth: number, visited: Set<string>) => {
      if (visited.has(node.key)) return;
      if (depth > max) max = depth;
      const v2 = new Set(visited);
      v2.add(node.key);
      for (const childKey of node.children) {
        const child = this.graph.get(childKey);
        if (child) dfs(child, depth + 1, v2);
      }
    };
    for (const root of roots) dfs(root, 1, new Set());
    return max;
  }

  private displayNodeName(node: LineageNode): string {
    if (node.missing && node.unresolvedReason === "ambiguous") {
      return `${node.name} (ambiguous — choose exact path)`;
    }
    return this.duplicateDisplayNames.has(node.name) ? `${node.name} — ${node.path}` : node.name;
  }

  private async openNote(path: string): Promise<void> {
    // Unified open path — a real file opens directly; a missing
    // target routes through openLinkText so Obsidian's create-on-click prompt
    // applies (consistent with the other graph viewers).
    try {
      if (await openGraphNote(this.app, path)) this.close();
    } catch (err) {
      notify.error(`Open ${path}`, err);
    }
  }

  private async createLineageCanvas(): Promise<void> {
    // The shared Canvas builder keys its internal graph by the
    // supplied `name`. Feed it stable encoded node tokens so duplicate
    // basenames remain separate while the Canvas file nodes retain the real
    // vault paths. Parent tokens are exact identity references; unresolved
    // nodes remain warnings in the exported Canvas.
    const canvasTokenByKey = new Map(
      [...this.graph.keys()].map((key) => [key, lineageCanvasToken(key)]),
    );
    const notes = [...this.graph.values()]
      .filter((node) => node.path.length > 0)
      .map((node) => ({
        path: node.path,
        name: canvasTokenByKey.get(node.key) ?? lineageCanvasToken(node.key),
        parents: node.parents.map(
          (parentKey) => canvasTokenByKey.get(parentKey) ?? lineageCanvasToken(parentKey),
        ),
      }));
    if (notes.length === 0) {
      notify.warn("No plasmid notes available for lineage Canvas export.");
      return;
    }

    try {
      const result = buildLineageCanvas({ notes, includeOrphans: this.showOrphans });
      const folder = generatedFolder(this.app, "Exports");
      await ensureGeneratedOutputFolder(this.app, folder);
      const path = findUnusedVaultPath(this.app, `${folder}/Lineage.canvas`);
      const file = await this.app.vault.create(path, JSON.stringify(result.canvas, null, 2));
      const warningCount = result.summary.warnings.length;
      const warningSuffix = warningCount
        ? ` (${warningCount} warning${warningCount === 1 ? "" : "s"})`
        : "";
      notify.ok(`Created lineage Canvas: ${path}${warningSuffix}`);
      await this.app.workspace.getLeaf(false).openFile(file);
      this.close();
    } catch (err) {
      notify.error("Could not create lineage Canvas", err);
    }
  }
}

function readParentNotesFromMetadata(value: unknown): string[] {
  const rawValues = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  return rawValues
    .map((raw) => normalizeLegacyLineageReference(String(raw)))
    .filter((reference): reference is string => reference.length > 0);
}

/** Encode a graph key without `/` so lineage-canvas treats it as one alias. */
function lineageCanvasToken(key: string): string {
  return `lineage-${encodeURIComponent(key)}`;
}

function duplicateDisplayNames(nodes: Iterable<LineageNode>): Set<string> {
  const counts = new Map<string, number>();
  for (const node of nodes) {
    if (!node.path) continue;
    counts.set(node.name, (counts.get(node.name) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name));
}
