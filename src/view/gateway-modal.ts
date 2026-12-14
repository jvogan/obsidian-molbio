// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "../util/local-date.ts";
import { buildCloningProductNote, cloningProductNamingOptions, openCloningProduct } from "./native-cloning-save";
/**
 * gateway-modal.ts — Gateway BP/LR cloning reaction modal.
 *
 * Two-tab UI:
 *   BP tab — attB insert (attB1+attB2) + donor vector, such as pDONR221 (attP1+attP2) → entry clone
 *   LR tab — entry clone (attL1+attL2) + destination vector (attR1+attR2) → expression clone
 *
 * For each tab:
 *   1. Dropdown selectors populated from vault plasmid notes.
 *   2. "Detect sites" — scans both inputs and shows found att sites.
 *   3. "Simulate" — runs the reaction, shows result summary.
 *   4. "Save product" — writes a new markdown note with a plasmid block.
 *
 * Pattern follows gibson-assembly-modal.ts (vault scan + loadVaultPlasmids).
 */

import { App, TFile } from "obsidian";
import { renderModalFooter } from "./modal-footer-actions";
import { readCdsFrameQualifiers } from "../plasmid/genbank-qualifier-notes";
import { featureSpanLength } from "../plasmid/feature-stack";
import { MolBioModal } from "./molbio-modal";
import { resolveActivePlasmidFile } from "./active-plasmid-file";
import {
  findAttSites,
  bpReaction,
  lrReaction,
  type AttSiteHit,
  type GatewayResult,
} from "../plasmid/gateway";
import { plasmidAliasFrontmatter } from "./plasmid-note-aliases";
import { GATEWAY_SHOWN_ROLE, gatewayShownText } from "./gateway-shown-wording";
import type { Plasmid } from "../plasmid/types";
import { logActivity } from "./activity-log";
import { captureResultSourceRevision } from "../result-source-revision";
import {
  annotateFreshPlasmidAgainstCache,
  loadVaultPlasmids,
  loadFreshVaultPlasmidByPath,
  type VaultPlasmid,
} from "../vault-utils";
import { syncPlasmidMetadata } from "./dataview-sync";
import { compactDisplayName, generatedOutputName, outputIdentityName, type GeneratedOutputName } from "../vault-names";
import {
  createLabeledFieldRow,
  setButtonDisabledReason,
  setupAccessibleTablist,
  type AccessibleTablistController,
} from "./ui-utils";
import { withBusyButton } from "./modal-utils";
import { notify } from "../util/notify";
import {
  assertVaultPlasmidSourcesCurrent,
  captureVaultPlasmidSource,
  createGeneratedOutputFile,
  vaultPlasmidFromSourceSnapshot,
  type VaultPlasmidSourceSnapshot,
} from "./cloning-workflow-safety";
import { attachFuzzySourcePicker, type FuzzySourcePicker } from "./fuzzy-source-picker";

// Form labels carry no trailing colon.

// ────────────────────────────────────────────────────────────────────────────
// Public interface
// ────────────────────────────────────────────────────────────────────────────

export interface GatewayModalOptions {
  app: App;
  // plugin is accepted but unused — kept for signature consistency with other modal constructors
  plugin?: unknown;
  initialInput?: { reaction: "bp" | "lr"; path: string };
}

type GatewayTab = "bp" | "lr";
type GatewaySiteFamily = "attB" | "attP" | "attL" | "attR";
export type GatewaySourceRole = "donor" | "destination" | "entry" | "expression";

export interface GatewayPreviewSource {
  role: GatewaySourceRole;
  snapshot: VaultPlasmidSourceSnapshot;
  /** Kept with the path-selected input; never resolve an ambiguous id alone. */
  identityConflict?: VaultPlasmid["identityConflict"];
}

/** Immutable save payload derived from the snapshots that produced a preview. */
export interface GatewayProductSavePlan {
  readonly product: Plasmid;
  readonly body: string;
  readonly parentPaths: readonly string[];
  readonly parentIds: readonly string[];
}

function gatewayIdentityConflictFrontmatterFields(
  identityConflict: VaultPlasmid["identityConflict"],
): Record<string, string> {
  if (!identityConflict) return {};
  return {
    identityConflictCode: identityConflict.code,
    identityConflictId: identityConflict.id,
    identityConflictPaths: identityConflict.paths.join("\n"),
  };
}

/**
 * Serialize a Gateway product without changing either the simulator product or
 * a captured source. The caller must still validate `sources` immediately
 * before each output-create attempt.
 */
export function buildGatewayProductSavePlan(
  product: Plasmid,
  reactionType: "bp" | "lr",
  sources: readonly GatewayPreviewSource[],
  naming: GeneratedOutputName,
  timestamp: string,
  warnings: readonly string[] = [],
  extraFrontmatter: Record<string, unknown> = {},
): GatewayProductSavePlan {
  const parentPaths = [...new Set(sources.map(({ snapshot }) => snapshot.path))];
  const parentIds = [...new Set(sources
    .map(({ snapshot }) => snapshot.id)
    .filter((id): id is string => Boolean(id)))];
  const savedProduct: Plasmid = {
    ...product,
    name: outputIdentityName(naming),
    features: product.features.map((feature) => ({ ...feature })),
  };
  const shownWarnings = warnings.map(text => gatewayShownText(text, reactionType));
  let body = buildCloningProductNote(savedProduct, {
    mode: "created",
    source: `gateway-${reactionType}`,
    timestamp,
    ...(parentPaths[0] ? { sourceNoteName: parentPaths[0] } : {}),
    ...(parentPaths.length > 0 ? { parentNoteNames: parentPaths } : {}),
    sourcePrivate: sources.some(({ snapshot }) => snapshot.isPrivate),
    sequenceWarnings: shownWarnings,
    extraFrontmatter: {
      ...extraFrontmatter,
      ...(warnings.length > 0 ? { "molbio-operation-warnings": shownWarnings } : {}),
      "molbio-parent-ids": parentIds,
      "molbio-source-revisions": sources.map(({ role, snapshot }) => ({
        role,
        path: snapshot.path,
        ...(snapshot.id ? { id: snapshot.id } : {}),
        revision: snapshot.revision,
      })),
      "molbio-input-sources": sources.map(({ role, snapshot, identityConflict }) => ({
        role,
        path: snapshot.path,
        ...(snapshot.id ? { id: snapshot.id } : {}),
        revision: snapshot.revision,
        ...gatewayIdentityConflictFrontmatterFields(identityConflict),
      })),
    },
    aboutNotes: [
      `Gateway ${reactionType.toUpperCase()} construct from ${naming.provenanceName}. Review att-site diagnostics and construct details before downstream use.`,
    ],
  });
  if (parentPaths.length > 1) {
    body += `\n## Parent notes\n\n${parentPaths.map((path) => `- [[${path}]]`).join("\n")}\n`;
  }
  return { product: savedProduct, body, parentPaths, parentIds };
}

// ────────────────────────────────────────────────────────────────────────────
// GatewayModal
// ────────────────────────────────────────────────────────────────────────────

export class GatewayModal extends MolBioModal {
  private availablePlasmids: VaultPlasmid[] = [];
  private activeTab: GatewayTab = "bp";
  private loadToken = 0;
  /** Invalidates an in-flight reaction when the visible workflow context changes. */
  private previewLifecycleGeneration = 0;

  // Tab panel containers (set during build)
  private tabPanels: Map<GatewayTab, HTMLElement> = new Map();
  private actionFooters: Map<GatewayTab, HTMLElement> = new Map();
  /** Searchable pickers in front of each source select. */
  private sourcePickers = new WeakMap<HTMLSelectElement, FuzzySourcePicker>();
  private tabController: AccessibleTablistController<GatewayTab> | null = null;

  private initialInput?: GatewayModalOptions["initialInput"];
  private readonly siteFamilies = new WeakMap<Plasmid, GatewaySiteFamily[]>();
  private readonly openingActiveFile: TFile | null;

  constructor(opts: GatewayModalOptions) {
    super(opts.app, { title: "Gateway BP/LR cloning" });
    this.initialInput = opts.initialInput;
    this.openingActiveFile = resolveActivePlasmidFile(opts.app);
  }

  onOpen(): void {
    super.onOpen();
    this.scope?.register(["Mod"], "Enter", (evt) => {
      evt.preventDefault();
      const footer = this.actionFooters.get(this.activeTab);
      const cta = footer?.querySelector<HTMLButtonElement>("button.mod-cta:not(:disabled)");
      cta?.click();
      return false;
    });
    this.renderBody();
  }

  private renderBody(): void {
    const token = ++this.loadToken;
    this.previewLifecycleGeneration += 1;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-gateway-modal");
    this.tabPanels.clear();
    this.actionFooters.clear();
    this.tabController = null;
    this.modalEl
      .querySelectorAll(":scope > .molbio-modal-docked-footer")
      .forEach((footer) => footer.remove());

    const loadingEl = contentEl.createDiv({
      cls: "molbio-batch-loading",
      text: "Scanning vault for plasmid notes…",
    });

    void loadVaultPlasmids(this.app).then(async (plasmids) => {
      if (token !== this.loadToken || !contentEl.isConnected) return;
      const path = this.initialInput?.path;
      if (path && !plasmids.some(p => p.path === path)) {
        const fresh = await loadFreshVaultPlasmidByPath(this.app, path);
        if (fresh) plasmids = [...plasmids, fresh];
      }
      if (token !== this.loadToken || !contentEl.isConnected) return;
      this.availablePlasmids = plasmids;
      this.activeTab = this.initialInput?.reaction ?? this.initialTabForActivePlasmid();
      loadingEl.remove();
      this.buildTabs(contentEl);
      this.initialInput = undefined;
      const activePanel = this.tabPanels.get(this.activeTab);
      this.focusInitialControl(
        activePanel?.querySelector<HTMLElement>(".molbio-fuzzy-source-picker")
          ?? activePanel?.querySelector<HTMLSelectElement>("select"),
      );
    }).catch((err) => {
      if (token !== this.loadToken || !contentEl.isConnected) return;
      // Surface vault-scan failure instead of leaving the
      // "Scanning…" message indefinitely on transient I/O errors.
      loadingEl.remove();
      const errEl = contentEl.createDiv({ cls: "molbio-modal-empty-state" });
      errEl.createEl("h4", { text: "Could not load plasmids" });
      errEl.createEl("p", {
        text: `Vault scan failed: ${err instanceof Error ? err.message : String(err)}`,
      });
      errEl.setAttribute("role", "alert");
      const footer = contentEl.createDiv();
      renderModalFooter(footer, this, { actions: [{ label: "Retry", primary: true, onClick: () => this.renderBody() }] });
      this.dockFooterToFrame(footer);
    });
  }

  onClose(): void {
    this.loadToken += 1;
    this.previewLifecycleGeneration += 1;
    this.contentEl.empty();
    this.modalEl
      .querySelectorAll(":scope > .molbio-modal-docked-footer")
      .forEach((footer) => footer.remove());
    this.tabPanels.clear();
    this.actionFooters.clear();
    this.tabController = null;
    super.onClose();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Tab navigation
  // ──────────────────────────────────────────────────────────────────────────

  private buildTabs(parent: HTMLElement): void {
    // Tab bar
    // molbio-modal-segmented is the shared
    // segmented-control track class; molbio-sdm-tabs stays
    // for the existing focus-visible selector list.
    const tabBar = parent.createDiv({ cls: "molbio-sdm-tabs molbio-modal-segmented" });
    const panelContainer = parent.createDiv({ cls: "molbio-gateway-panels" });

    const tabDefs: Array<{ id: GatewayTab; label: string; title: string }> = [
      // Sentence case ("BP reaction"/"LR reaction"); tests match
      // /BP Reaction/i and /LR Reaction/i case-insensitively.
      { id: "bp", label: "BP reaction", title: "Build an entry clone from an attB insert and a donor vector." },
      { id: "lr", label: "LR reaction", title: "Build an expression clone from an entry clone (attL) and a destination vector (attR)." },
    ];
    const tabs: Array<{ id: GatewayTab; button: HTMLButtonElement; panel: HTMLElement }> = [];

    for (const { id, label, title } of tabDefs) {
      const isActive = id === this.activeTab;
      const btn = tabBar.createEl("button", {
        text: label,
        cls: "molbio-sdm-tab-btn molbio-modal-segmented-btn" + (isActive ? " is-active" : ""),
        attr: {
          type: "button",
          "aria-label": `${label}: ${title}`,
          "aria-description": title,
          "data-full-text": title,
        },
      }) as HTMLButtonElement;

      const panel = panelContainer.createDiv({
        cls: "molbio-gateway-panel" + (isActive ? "" : " is-hidden"),
      });
      this.tabPanels.set(id, panel);
      tabs.push({ id, button: btn, panel });
    }
    this.tabController = setupAccessibleTablist(tabBar, tabs, {
      activeId: this.activeTab,
      ariaLabel: "Gateway reaction type",
      hiddenClass: "is-hidden",
      onSelect: (id) => this.switchTab(id),
    });

    // Build panel contents
    this.buildBpPanel(this.tabPanels.get("bp")!);
    this.buildLrPanel(this.tabPanels.get("lr")!);
    this.syncActionFooter();
  }

  private switchTab(tab: GatewayTab): void {
    if (tab !== this.activeTab) this.previewLifecycleGeneration += 1;
    this.activeTab = tab;
    this.tabController?.setActive(tab);
    this.syncActionFooter();
  }

  /**
   * Keep the currently relevant reaction action in the modal frame rather
   * than at the bottom of the scrolling workflow body. Moving the original
   * row (instead of cloning its button) preserves listeners, busy state, and
   * focus semantics while BP/LR tabs are switched repeatedly.
   */
  private syncActionFooter(): void {
    const footer = this.actionFooters.get(this.activeTab);
    if (!footer) return;
    footer.setAttribute(
      "aria-label",
      this.activeTab === "bp" ? "BP reaction actions" : "LR reaction actions",
    );
    this.dockFooterToFrame(footer);
  }

  private createReactionFooter(
    panel: HTMLElement,
    reaction: GatewayTab,
    simulateLabel: string,
  ): { button: HTMLButtonElement; hint: HTMLElement; saveButton: HTMLButtonElement } {
    const footer = panel.createDiv({
      cls: "molbio-sdm-footer molbio-gateway-action-footer",
      attr: { role: "group", "data-gateway-reaction": reaction },
    });
    // Close is created FIRST (and carries the
    // shared `.molbio-modal-footer-close` ghost look) so it anchors the
    // LEFT edge via its own `margin-right: auto`, matching the
    // Close-anchors-left convention every other docked workflow footer
    // follows (see modal-footer-actions.ts). The readiness hint sits
    // beside it and grows to fill the middle, leaving the primary action
    // pinned to the right.
    const closeBtn = footer.createEl("button", {
      text: "Close",
      cls: "molbio-modal-footer-close",
      attr: { type: "button" },
    });
    closeBtn.addEventListener("click", () => this.close());
    const hint = footer.createDiv({
      cls: "molbio-gateway-action-hint",
      attr: { "aria-live": "polite" },
    });
    const simulateBtn = footer.createEl("button", {
      text: simulateLabel,
      cls: "molbio-sdm-btn mod-cta",
      attr: { type: "button" },
    });
    // The primary action after a run lives in the pinned footer, so it is
    // always in view. It is here from the start (disabled until a preview
    // exists) so that nothing in the footer moves when a run finishes.
    const saveBtn = footer.createEl("button", {
      text: "Save as new note",
      cls: "molbio-sdm-btn molbio-gateway-save-btn",
      attr: { type: "button" },
    });
    this.actionFooters.set(reaction, footer);
    return { button: simulateBtn, hint, saveButton: saveBtn };
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Plasmid selector helper
  // ──────────────────────────────────────────────────────────────────────────

  private buildPlasmidSelector(parent: HTMLElement, label: string, name: string): HTMLSelectElement {
    const { control: sel } = createLabeledFieldRow(parent, {
      label,
      rowCls: "molbio-ligation-row",
      labelCls: "molbio-ligation-label",
      control: (row, inputId) => row.createEl("select", {
        cls: "molbio-ligation-select",
        attr: { id: inputId, name, "aria-label": label.replace(/:\s*$/, "") },
      }) as HTMLSelectElement,
    });
    sel.createEl("option", { value: "", text: "— Select plasmid —" });
    for (const vp of this.availablePlasmids) {
      const opt = sel.createEl("option", {
        value: vp.path,
        text: this.formatPlasmidOptionLabel(vp),
      });
      opt.disabled = !vp.plasmid.sequence;
      opt.dataset.fullText = this.describePlasmidOption(vp);
      if (!vp.plasmid.sequence) {
        opt.setAttribute("aria-label", `${vp.name}, unavailable because it has no sequence`);
      }
    }
    this.sourcePickers.set(sel, attachFuzzySourcePicker(this.app, sel, { label: label.replace(/:\s*$/, "") }));
    return sel;
  }

  private formatPlasmidOptionLabel(vp: VaultPlasmid): string {
    const name = compactDisplayName(vp.name, "plasmid", 38);
    const families = this.familiesOf(vp.plasmid);
    return `${name}${families.length ? " · " + families.join("/") : ""} · ${vp.plasmid.length.toLocaleString()} bp${vp.plasmid.sequence ? "" : " · no sequence"}`;
  }

  private familiesOf(plasmid: Plasmid): GatewaySiteFamily[] {
    const cached = this.siteFamilies?.get(plasmid);
    if (cached) return cached;
    const families = (["attB", "attP", "attL", "attR"] as const).filter(f => findAttSites(plasmid, f).length > 0);
    this.siteFamilies?.set(plasmid, families);
    return families;
  }

  private addSwap(parent: HTMLElement, first: HTMLSelectElement, second: HTMLSelectElement, a: GatewaySiteFamily, b: GatewaySiteFamily): () => void {
    const button = parent.createEl("button", { text: "Swap inputs", attr: { type: "button" } });
    button.addEventListener("click", () => {
      const oldFirst = first.value;
      first.value = second.value;
      second.value = oldFirst;
      this.sourcePickers.get(first)?.refresh();
      this.sourcePickers.get(second)?.refresh();
      first.dispatchEvent(new first.ownerDocument.defaultView!.Event("change", { bubbles: true }));
    });
    return () => {
      const left = this.getPlasmidByPath(first.value), right = this.getPlasmidByPath(second.value);
      const reversed = left && right && !this.familiesOf(left).includes(a) && this.familiesOf(left).includes(b) && this.familiesOf(right).includes(a);
      button.setText(reversed ? "Swap inputs (roles reversed)" : "Swap inputs");
      button.disabled = !first.value || !second.value;
    };
  }

  private previewName(parent: HTMLElement, product: Plasmid, path: string, reaction: GatewayTab): HTMLInputElement {
    const label = parent.createEl("label", { text: "Construct name ", cls: "molbio-gateway-construct-name" });
    const input = label.createEl("input", { type: "text" });
    input.value = product.name;
    const cds = product.features.filter(f => f.type.toLowerCase() === "cds");
    const completeFrames = cds.filter(feature => {
      try {
        const start = Number(readCdsFrameQualifiers(feature.notes).get("codon_start") ?? 1);
        return [1, 2, 3].includes(start) && (featureSpanLength(feature, product.length) - start + 1) % 3 === 0;
      } catch { return false; }
    }).length;
    const markers = product.features.filter(f => /ccdb|resistance|ampR|kanR|bla\b|cmR|cat\b|specR/i.test(f.name));
    parent.createEl("p", { text: `Annotated markers: ${markers.map(f => f.name).join(", ") || "none"} · CDS frame: ${completeFrames}/${cds.length} end on a codon boundary` });
    const dest = parent.createDiv({ cls: "molbio-modal-hint" });
    const update = () => dest.setText(`Saves to: ${generatedOutputName(this.app, input.value.trim() || product.name,
      cloningProductNamingOptions(path, { fallback: `gateway-${reaction}-product`, displayMax: 34, fileStemMax: 48 }, this.app)).filePath}`);
    update();
    input.addEventListener("input", update);
    return input;
  }

  private describePlasmidOption(vp: VaultPlasmid): string {
    return `${vp.name}; ${vp.plasmid.length.toLocaleString()} bp; ${vp.plasmid.topology}; ${vp.plasmid.sequence ? "sequence ready" : "no sequence"}`;
  }

  private activeVaultPlasmid(): VaultPlasmid | null {
    // Resolve via the shared helper so the focused plasmid is detected
    // even when opened from the fileless workbench leaf.
    const activeFile = this.openingActiveFile ?? resolveActivePlasmidFile(this.app);
    if (!activeFile) return null;
    return this.availablePlasmids.find((vp) => vp.path === activeFile.path)
      ?? this.availablePlasmids.find((vp) => vp.name === activeFile.basename)
      ?? null;
  }

  private initialTabForActivePlasmid(): GatewayTab {
    const active = this.activeVaultPlasmid();
    if (!active) return this.activeTab;
    const hasAttL = findAttSites(active.plasmid, "attL").length > 0;
    const hasAttR = findAttSites(active.plasmid, "attR").length > 0;
    const hasAttB = findAttSites(active.plasmid, "attB").length > 0;
    const hasAttP = findAttSites(active.plasmid, "attP").length > 0;

    if (hasAttL || (hasAttR && !hasAttB && !hasAttP)) return "lr";
    if (hasAttB || hasAttP) return "bp";
    return this.activeTab;
  }

  private firstPlasmidWithSites(siteFamily: GatewaySiteFamily, excludePath: string | null = null): VaultPlasmid | null {
    return this.availablePlasmids.find((vp) =>
      vp.path !== excludePath && findAttSites(vp.plasmid, siteFamily).length > 0
    ) ?? null;
  }

  private applySelectorDefault(sel: HTMLSelectElement, vp: VaultPlasmid | null): void {
    if (!vp) return;
    sel.value = vp.path;
    this.sourcePickers.get(sel)?.refresh();
  }

  private getPlasmidByPath(path: string): Plasmid | null {
    return this.availablePlasmids.find((vp) => vp.path === path)?.plasmid ?? null;
  }

  private bpInputIssue(donorPath: string, destinationPath: string): string {
    const donor = this.getPlasmidByPath(donorPath);
    const destination = this.getPlasmidByPath(destinationPath);
    if (!donor || !destination) return "One of the selected BP inputs is no longer available.";
    const preflight = bpReaction(donor, destination);
    return preflight.ok ? "" : `Cannot simulate BP: ${withTerminalPeriod(gatewayShownText(preflight.error, "bp"))}`;
  }

  private lrInputIssue(entryPath: string, expressionPath: string): string {
    const entry = this.getPlasmidByPath(entryPath);
    const expression = this.getPlasmidByPath(expressionPath);
    if (!entry || !expression) return "One of the selected LR inputs is no longer available.";
    const preflight = lrReaction(entry, expression);
    return preflight.ok ? "" : `Cannot simulate LR: ${withTerminalPeriod(gatewayShownText(preflight.error, "lr"))}`;
  }

  /**
   * Capture the exact inputs that will produce one preview. A picker only
   * supplies the path; source identity and biology come from the stable read.
   */
  private async captureGatewayPreviewSources(
    requested: readonly { role: GatewaySourceRole; path: string }[],
  ): Promise<GatewayPreviewSource[]> {
    const snapshotsByPath = new Map<string, VaultPlasmidSourceSnapshot>();
    const freshByPath = new Map<string, VaultPlasmid>();
    const sources: GatewayPreviewSource[] = [];
    for (const input of requested) {
      const picker = this.availablePlasmids.find((candidate) => candidate.path === input.path);
      if (!picker) throw new Error(`Could not find the selected ${GATEWAY_SHOWN_ROLE[input.role]} "${input.path}".`);
      // Keep the indexed warning only if it applies to the exact identity
      // parsed below. A stable read can legitimately find a changed id.
      const indexedIdentityConflict = picker.identityConflict;
      let snapshot = snapshotsByPath.get(input.path);
      if (!snapshot) {
        snapshot = await captureVaultPlasmidSource(this.app, picker);
        snapshotsByPath.set(input.path, snapshot);
        freshByPath.set(
          input.path,
          annotateFreshPlasmidAgainstCache(
            this.app,
            vaultPlasmidFromSourceSnapshot(picker, snapshot),
          ),
        );
      }
      const fresh = freshByPath.get(input.path)!;
      const identityConflict = fresh.identityConflict
        ?? (indexedIdentityConflict?.id === snapshot.id ? indexedIdentityConflict : undefined);
      sources.push({ role: input.role, snapshot, ...(identityConflict ? {
        identityConflict,
      } : {}) });
    }
    await assertVaultPlasmidSourcesCurrent(this.app, [...snapshotsByPath.values()]);
    this.availablePlasmids = this.availablePlasmids.map((candidate) =>
      freshByPath.get(candidate.path) ?? candidate,
    );
    return sources;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Shared: att site detection display
  // ──────────────────────────────────────────────────────────────────────────

  private renderAttHits(
    container: HTMLElement,
    label: string,
    hits: AttSiteHit[],
  ): void {
    // One line per plasmid beside the Detect button, so a result does not
    // add height to the dialog.
    const section = container.createDiv({ cls: "molbio-gateway-sites" });
    section.createEl("strong", { text: label });
    if (hits.length === 0) {
      section.addClass("is-missing");
      section.createEl("span", {
        cls: "molbio-gateway-sites-missing",
        text: " none found — select a sequence carrying matching att sites or add flanks by PCR",
      });
      return;
    }
    section.createEl("span", {
      text: " " + hits
        .map((h) => `${h.name} ${h.position}–${h.position + h.length - 1} (${h.strand === 1 ? "+" : "-"})`)
        .join(", "),
    });
    // The ranges mark the conserved att core, which is all four site types
    // share; the arms either side are vector-specific and run 100–232 bp, so
    // these numbers are narrower than the att feature on a vector map.
    if (!container.querySelector(".molbio-gateway-core-hint")) container.createEl("p", {
      cls: "molbio-batch-hint molbio-gateway-core-hint",
      text: `Ranges cover the conserved ${hits[0].length} bp att core; each vector's arms extend past it.`,
    });
  }

  private createGatewayResultWell(parent: HTMLElement, emptyText: string): HTMLElement {
    // Join the shared results-well family;
    // the success handlers below removeClass("molbio-results-well") once a
    // real BP/LR summary + Save button replace this one-line cue.
    const resultEl = parent.createDiv({
      cls: "molbio-gateway-result molbio-gateway-results molbio-results-well",
      attr: { role: "status", "aria-live": "polite", "data-state": "empty" },
    });
    this.renderGatewayResultMessage(resultEl, emptyText, "empty");
    return resultEl;
  }

  private renderGatewayResultMessage(
    resultEl: HTMLElement,
    text: string,
    state: "empty" | "stale" | "error",
  ): void {
    resultEl.empty();
    resultEl.dataset.state = state;
    // Re-apply the shared well look for the
    // empty/stale/error cue text; the success branches drop it again.
    resultEl.addClass("molbio-results-well");
    resultEl.createEl("p", {
      cls: state === "error" ? "molbio-sdm-error-inline" : "molbio-batch-hint molbio-results-well-cue",
      text,
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Shared: save product
  // ──────────────────────────────────────────────────────────────────────────

  private async saveProduct(
    product: Plasmid,
    reactionType: "bp" | "lr",
    previewSources: readonly GatewayPreviewSource[],
    previewWarnings: readonly string[],
    isCurrentPreview: () => boolean = () => true,
  ): Promise<void> {
    const parentPaths = [...new Set(previewSources.map(({ snapshot }) => snapshot.path))];
    try {
      let productForNote: Plasmid | null = null;
      const { file: createdFile, naming } = await createGeneratedOutputFile(
        this.app,
        product.name,
        cloningProductNamingOptions(parentPaths[0], {
          fallback: `gateway-${reactionType}-product`,
          displayMax: 34,
          fileStemMax: 48,
        }, this.app),
        (candidateNaming) => {
          const plan = buildGatewayProductSavePlan(
            product,
            reactionType,
            previewSources,
            candidateNaming,
            localDate(),
            previewWarnings,
            plasmidAliasFrontmatter(this.app, candidateNaming.filePath, outputIdentityName(candidateNaming)),
          );
          productForNote = plan.product;
          return plan.body;
        },
        {
          assertInputsCurrent: () => {
            if (!isCurrentPreview()) throw new Error("Gateway inputs changed. Simulate again before saving.");
          },
          sourceSnapshots: previewSources.map(({ snapshot }) => snapshot),
          sourcePrivate: () => previewSources.some(({ snapshot }) => snapshot.isPrivate),
          validateBeforeAttempt: async () => {
            await assertVaultPlasmidSourcesCurrent(
              this.app,
              previewSources.map(({ snapshot }) => snapshot),
            );
          },
        },
      );
      notify.ok(`Created "${naming.displayName}" (${product.length.toLocaleString()} bp) → ${naming.filePath}`);
      if (createdFile instanceof TFile) {
        await logActivity(
          this.app,
          createdFile,
          "assembly",
          `Gateway ${reactionType.toUpperCase()} → ${naming.displayName} (${product.length.toLocaleString()} bp)`,
          "user",
          {
            operationId: `gateway-${reactionType}`,
            ...(parentPaths.length > 0 ? {
              parentNoteIds: [...new Set(previewSources.map(({ snapshot }) => snapshot.id ?? snapshot.path))],
            } : {}),
            outputNotePath: naming.filePath,
            resultStatus: "succeeded",
            displayName: naming.displayName,
            fullOutputName: naming.provenanceName,
            outputFileStem: naming.fileStem,
            sourceRevisions: previewSources.map(({ snapshot }) => captureResultSourceRevision(snapshot.path, snapshot.plasmid)),
          },
        );
        try {
          await syncPlasmidMetadata(this.app, createdFile, productForNote ?? product);
        } catch (err) {
          console.warn("MolBio: failed to sync Gateway metadata", err);
        }
        if (reactionType === "bp" && this.contentEl?.isConnected && isCurrentPreview()) {
          const parent = this.contentEl;
          this.previewLifecycleGeneration++;
          this.actionFooters.forEach(footer => footer.remove());
          parent.empty();
          parent.createEl("h3", { text: `Entry clone saved · ${naming.displayName}` });
          const footer = parent.createDiv();
          renderModalFooter(footer, this, { actions: [
            { label: "Open entry clone", onClick: async () => { await openCloningProduct(this.app, createdFile); this.closeNow(); } },
            { label: "Continue to LR with this entry clone", primary: true, onClick: () => {
              this.initialInput = { reaction: "lr", path: createdFile.path };
              this.renderBody();
            } },
          ] });
          this.dockFooterToFrame(footer);
          return;
        }
        await openCloningProduct(this.app, createdFile);
      }
      this.close();
    } catch (err) {
      notify.error("Create note", err);
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // BP Panel
  // ──────────────────────────────────────────────────────────────────────────

  private buildBpPanel(panel: HTMLElement): void {
    panel.createEl("h3", {
      text: "Step 1: Choose BP inputs",
      cls: "molbio-ligation-step-title molbio-gateway-step-title",
    });
    panel.createEl("p", {
      cls: "molbio-modal-hint molbio-gateway-step-hint",
      text: "BP reaction: attB insert (attB1…attB2 around the gene of interest) + donor vector, such as pDONR221 (attP1…attP2) → entry clone.",
    });

    const donorSel = this.buildPlasmidSelector(panel, "attB insert (attB1/attB2)", "gateway-bp-donor");
    const destSel = this.buildPlasmidSelector(panel, "Donor vector (attP1/attP2)", "gateway-bp-destination");
    const active = this.activeVaultPlasmid();
    const activeIsDestination = active && findAttSites(active.plasmid, "attP").length > 0;
    const donorDefault = active && !activeIsDestination
      ? active
      : this.firstPlasmidWithSites("attB", active?.path ?? null);
    const destDefault = activeIsDestination
      ? active
      : this.firstPlasmidWithSites("attP", donorDefault?.path ?? null);
    this.applySelectorDefault(donorSel, this.initialInput?.reaction === "bp"
      ? this.availablePlasmids.find(p => p.path === this.initialInput?.path) ?? null : donorDefault);
    this.applySelectorDefault(destSel, destDefault);

    // Detect sites button
    panel.createEl("h3", {
      text: "Step 2: Detect att sites automatically",
      cls: "molbio-ligation-step-title molbio-gateway-step-title",
    });
    const detectRow = panel.createDiv({ cls: "molbio-ligation-row molbio-gateway-detect-row" });
    const detectBtn = detectRow.createEl("button", {
      text: "Re-scan att sites",
      cls: "molbio-sdm-btn",
      attr: {
        type: "button",
        "aria-description": "Scan the selected BP inputs for expected Gateway att sites.",
        "data-full-text": "Scan the selected BP inputs for expected Gateway att sites.",
      },
    });

    const siteDetectEl = detectRow.createDiv({
      cls: "molbio-gateway-detect",
      attr: { role: "status", "aria-live": "polite" },
    });

    const updateSites = () => {
      siteDetectEl.empty();
      const donor = donorSel.value ? this.getPlasmidByPath(donorSel.value) : null;
      const dest = destSel.value ? this.getPlasmidByPath(destSel.value) : null;
      if (donor) {
        this.renderAttHits(siteDetectEl, "Insert attB sites:", findAttSites(donor, "attB"));
      }
      if (dest) {
        this.renderAttHits(siteDetectEl, "Donor vector attP sites:", findAttSites(dest, "attP"));
      }
    };
    detectBtn.addEventListener("click", updateSites);

    // Simulate button
    panel.createEl("h3", {
      text: "Step 3: Simulate and save",
      cls: "molbio-ligation-step-title molbio-gateway-step-title",
    });
    const { button: simBtn, hint: simHint, saveButton: saveBtn } = this.createReactionFooter(
      panel,
      "bp",
      "Simulate BP reaction",
    );

    const resultEl = this.createGatewayResultWell(
      panel,
      "Simulate the BP reaction to preview the entry clone before saving.",
    );
    let saveAction: (() => void) | null = null;
    const setSaveAction = (action: (() => void) | null): void => {
      saveAction = action;
      setButtonDisabledReason(saveBtn, !action, "Simulate the BP reaction to preview the entry clone first.");
      if (action) saveBtn.addClass("mod-cta"); else saveBtn.removeClass("mod-cta");
      if (!action) saveBtn.removeAttribute("data-full-text");
    };
    saveBtn.addEventListener("click", () => saveAction?.());
    const showMessage = (text: string, state: "empty" | "stale" | "error"): void => {
      setSaveAction(null);
      this.renderGatewayResultMessage(resultEl, text, state);
    };
    setSaveAction(null);
    let bpPreviewGeneration = 0;
    let bpSimulationInFlight = false;
    const updateSwap = this.addSwap(detectRow, donorSel, destSel, "attB", "attP");
    const updateBpReadiness = () => {
      updateSwap();
      updateSites();
      const reason = !donorSel.value
        ? "Select the attB insert to simulate BP."
        : !destSel.value
          ? "Select a donor vector to simulate BP."
          : this.bpInputIssue(donorSel.value, destSel.value);
      setActionHint(simHint, reason || "Ready to simulate BP reaction.");
      setButtonDisabledReason(simBtn, Boolean(reason), reason, simHint);
    };
    const clearStaleBpOutput = () => {
      bpPreviewGeneration += 1;
      simBtn.setText("Simulate BP reaction");
      simBtn.addClass("mod-cta");
      siteDetectEl.empty();
      showMessage(
        "Input selection changed. Simulate the BP reaction again to refresh the entry clone.",
        "stale",
      );
      updateBpReadiness();
    };
    donorSel.addEventListener("change", clearStaleBpOutput);
    destSel.addEventListener("change", clearStaleBpOutput);
    updateBpReadiness();

    simBtn.addEventListener("click", () => {
      const donorPath = donorSel.value;
      const destinationPath = destSel.value;
      if (!donorPath) { showMessage("Select the attB insert.", "error"); return; }
      if (!destinationPath) { showMessage("Select a donor vector.", "error"); return; }
      if (bpSimulationInFlight) return;
      bpSimulationInFlight = true;
      const previewGeneration = bpPreviewGeneration;
      const modalLoadToken = this.loadToken;
      const lifecycleGeneration = this.previewLifecycleGeneration;
      const isCurrentPreview = (): boolean =>
        previewGeneration === bpPreviewGeneration
        && donorPath === donorSel.value
        && destinationPath === destSel.value
        && modalLoadToken === this.loadToken
        && lifecycleGeneration === this.previewLifecycleGeneration
        && this.activeTab === "bp"
        && resultEl.isConnected;
      void (async () => {
        try {
          setSaveAction(null);
          resultEl.empty();
          resultEl.dataset.state = "pending";
          let previewSources: GatewayPreviewSource[];
          try {
            previewSources = await this.captureGatewayPreviewSources([
              { role: "donor", path: donorPath },
              { role: "destination", path: destinationPath },
            ]);
          } catch (err) {
            if (!isCurrentPreview()) return;
            showMessage(
              `Could not refresh selected inputs: ${err instanceof Error ? err.message : String(err)}`,
              "error",
            );
            setActionHint(simHint, "Refresh the selected source notes, then simulate again.");
            return;
          }
          if (!isCurrentPreview()) return;
          const donor = previewSources.find((source) => source.role === "donor")!.snapshot.plasmid;
          const dest = previewSources.find((source) => source.role === "destination")!.snapshot.plasmid;
          const res: GatewayResult = bpReaction(donor, dest);

          if (!res.ok) {
            showMessage(`Error: ${gatewayShownText(res.error, "bp")}`, "error");
            setActionHint(simHint, "Fix the input issue, then simulate the BP reaction again.");
            return;
          }

          resultEl.dataset.state = "success";
          resultEl.removeClass("molbio-results-well");
          const summary = resultEl.createDiv({ cls: "molbio-gateway-summary" });
          summary.createEl("h3", { text: `Entry clone: ${res.product.name}` });
          const productName = this.previewName(summary, res.product, previewSources[0].snapshot.path, "bp");
          summary.createEl("p", { text: `Length: ${res.product.length.toLocaleString()} bp  |  Topology: ${res.product.topology}  |  Features: ${res.product.features.length}` });
          for (const w of res.warnings) {
            summary.createEl("p", { cls: "molbio-gateway-warning", text: `Note: ${gatewayShownText(w, "bp")}` });
          }
          simBtn.setText("Simulate again");
          simBtn.removeClass("mod-cta");
          setActionHint(simHint, "Preview ready. Review the entry clone, then save it.");

          setSaveAction(() => {
            void withBusyButton(saveBtn, "Saving…", () => this.saveProduct({ ...res.product, name: productName.value.trim() || res.product.name }, "bp", previewSources, res.warnings, isCurrentPreview));
          });
          saveBtn.setAttribute("aria-description", `Save "${res.product.name}" as new note`);
          saveBtn.setAttribute("data-full-text", `Save "${res.product.name}" as new note`);
        } finally {
          bpSimulationInFlight = false;
        }
      })();
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // LR Panel
  // ──────────────────────────────────────────────────────────────────────────

  private buildLrPanel(panel: HTMLElement): void {
    panel.createEl("h3", {
      text: "Step 1: Choose LR inputs",
      cls: "molbio-ligation-step-title molbio-gateway-step-title",
    });
    panel.createEl("p", {
      cls: "molbio-modal-hint molbio-gateway-step-hint",
      text: "LR reaction: entry clone (attL1…attL2) + destination vector (attR1…attR2) → expression clone.",
    });

    const entrySel = this.buildPlasmidSelector(panel, "Entry clone (attL1/attL2)", "gateway-lr-entry");
    const expSel = this.buildPlasmidSelector(panel, "Destination vector (attR1/attR2)", "gateway-lr-expression");
    const active = this.activeVaultPlasmid();
    const activeIsExpression = active && findAttSites(active.plasmid, "attR").length > 0;
    const entryDefault = active && !activeIsExpression
      ? active
      : this.firstPlasmidWithSites("attL", active?.path ?? null);
    const expDefault = activeIsExpression
      ? active
      : this.firstPlasmidWithSites("attR", entryDefault?.path ?? null);
    this.applySelectorDefault(entrySel, this.initialInput?.reaction === "lr"
      ? this.availablePlasmids.find(p => p.path === this.initialInput?.path) ?? null : entryDefault);
    this.applySelectorDefault(expSel, expDefault);

    // Detect sites button
    panel.createEl("h3", {
      text: "Step 2: Detect att sites automatically",
      cls: "molbio-ligation-step-title molbio-gateway-step-title",
    });
    const detectRow = panel.createDiv({ cls: "molbio-ligation-row molbio-gateway-detect-row" });
    const detectBtn = detectRow.createEl("button", {
      text: "Re-scan att sites",
      cls: "molbio-sdm-btn",
      attr: {
        type: "button",
        "aria-description": "Scan the selected LR inputs for expected Gateway att sites.",
        "data-full-text": "Scan the selected LR inputs for expected Gateway att sites.",
      },
    });

    const siteDetectEl = detectRow.createDiv({
      cls: "molbio-gateway-detect",
      attr: { role: "status", "aria-live": "polite" },
    });

    const updateSites = () => {
      siteDetectEl.empty();
      const entry = entrySel.value ? this.getPlasmidByPath(entrySel.value) : null;
      const exp = expSel.value ? this.getPlasmidByPath(expSel.value) : null;
      if (entry) {
        this.renderAttHits(siteDetectEl, "Entry clone attL sites:", findAttSites(entry, "attL"));
      }
      if (exp) {
        this.renderAttHits(siteDetectEl, "Destination vector attR sites:", findAttSites(exp, "attR"));
      }
    };
    detectBtn.addEventListener("click", updateSites);

    // Simulate button
    panel.createEl("h3", {
      text: "Step 3: Simulate and save",
      cls: "molbio-ligation-step-title molbio-gateway-step-title",
    });
    const { button: simBtn, hint: simHint, saveButton: saveBtn } = this.createReactionFooter(
      panel,
      "lr",
      "Simulate LR reaction",
    );

    const resultEl = this.createGatewayResultWell(
      panel,
      "Simulate the LR reaction to preview the expression clone before saving.",
    );
    let saveAction: (() => void) | null = null;
    const setSaveAction = (action: (() => void) | null): void => {
      saveAction = action;
      setButtonDisabledReason(saveBtn, !action, "Simulate the LR reaction to preview the expression clone first.");
      if (action) saveBtn.addClass("mod-cta"); else saveBtn.removeClass("mod-cta");
      if (!action) saveBtn.removeAttribute("data-full-text");
    };
    saveBtn.addEventListener("click", () => saveAction?.());
    const showMessage = (text: string, state: "empty" | "stale" | "error"): void => {
      setSaveAction(null);
      this.renderGatewayResultMessage(resultEl, text, state);
    };
    setSaveAction(null);
    let lrPreviewGeneration = 0;
    let lrSimulationInFlight = false;
    const updateSwap = this.addSwap(detectRow, entrySel, expSel, "attL", "attR");
    const updateLrReadiness = () => {
      updateSwap();
      updateSites();
      const reason = !entrySel.value
        ? "Select an entry clone to simulate LR."
        : !expSel.value
          ? "Select a destination vector to simulate LR."
          : this.lrInputIssue(entrySel.value, expSel.value);
      setActionHint(simHint, reason || "Ready to simulate LR reaction.");
      setButtonDisabledReason(simBtn, Boolean(reason), reason, simHint);
    };
    const clearStaleLrOutput = () => {
      lrPreviewGeneration += 1;
      simBtn.setText("Simulate LR reaction");
      simBtn.addClass("mod-cta");
      siteDetectEl.empty();
      showMessage(
        "Input selection changed. Simulate the LR reaction again to refresh the expression clone.",
        "stale",
      );
      updateLrReadiness();
    };
    entrySel.addEventListener("change", clearStaleLrOutput);
    expSel.addEventListener("change", clearStaleLrOutput);
    updateLrReadiness();

    simBtn.addEventListener("click", () => {
      const entryPath = entrySel.value;
      const expressionPath = expSel.value;
      if (!entryPath) { showMessage("Select an entry clone.", "error"); return; }
      if (!expressionPath) { showMessage("Select a destination vector.", "error"); return; }
      if (lrSimulationInFlight) return;
      lrSimulationInFlight = true;
      const previewGeneration = lrPreviewGeneration;
      const modalLoadToken = this.loadToken;
      const lifecycleGeneration = this.previewLifecycleGeneration;
      const isCurrentPreview = (): boolean =>
        previewGeneration === lrPreviewGeneration
        && entryPath === entrySel.value
        && expressionPath === expSel.value
        && modalLoadToken === this.loadToken
        && lifecycleGeneration === this.previewLifecycleGeneration
        && this.activeTab === "lr"
        && resultEl.isConnected;
      void (async () => {
        try {
          setSaveAction(null);
          resultEl.empty();
          resultEl.dataset.state = "pending";
          let previewSources: GatewayPreviewSource[];
          try {
            previewSources = await this.captureGatewayPreviewSources([
              { role: "entry", path: entryPath },
              { role: "expression", path: expressionPath },
            ]);
          } catch (err) {
            if (!isCurrentPreview()) return;
            showMessage(
              `Could not refresh selected inputs: ${err instanceof Error ? err.message : String(err)}`,
              "error",
            );
            setActionHint(simHint, "Refresh the selected source notes, then simulate again.");
            return;
          }
          if (!isCurrentPreview()) return;
          const entry = previewSources.find((source) => source.role === "entry")!.snapshot.plasmid;
          const exp = previewSources.find((source) => source.role === "expression")!.snapshot.plasmid;
          const res: GatewayResult = lrReaction(entry, exp);

          if (!res.ok) {
            showMessage(`Error: ${gatewayShownText(res.error, "lr")}`, "error");
            setActionHint(simHint, "Fix the input issue, then simulate the LR reaction again.");
            return;
          }

          resultEl.dataset.state = "success";
          resultEl.removeClass("molbio-results-well");
          const summary = resultEl.createDiv({ cls: "molbio-gateway-summary" });
          summary.createEl("h3", { text: `Expression clone: ${res.product.name}` });
          const productName = this.previewName(summary, res.product, previewSources[0].snapshot.path, "lr");
          summary.createEl("p", { text: `Length: ${res.product.length.toLocaleString()} bp  |  Topology: ${res.product.topology}  |  Features: ${res.product.features.length}` });
          for (const w of res.warnings) {
            summary.createEl("p", { cls: "molbio-gateway-warning", text: `Note: ${gatewayShownText(w, "lr")}` });
          }
          simBtn.setText("Simulate again");
          simBtn.removeClass("mod-cta");
          setActionHint(simHint, "Preview ready. Review the expression clone, then save it.");

          setSaveAction(() => {
            void withBusyButton(saveBtn, "Saving…", () => this.saveProduct({ ...res.product, name: productName.value.trim() || res.product.name }, "lr", previewSources, res.warnings, isCurrentPreview));
          });
          saveBtn.setAttribute("aria-description", `Save "${res.product.name}" as new note`);
          saveBtn.setAttribute("data-full-text", `Save "${res.product.name}" as new note`);
        } finally {
          lrSimulationInFlight = false;
        }
      })();
    });
  }
}

/**
 * The footer hint keeps a fixed two-line height, so a long refusal is cut there; the app's own hover label (an
 * `aria-label`) carries the whole sentence for a hint too long for two lines. The full refusal is also in the result well.
 */
const ACTION_HINT_LONG = 60;
function setActionHint(hint: HTMLElement, text: string): void {
  hint.setText(text);
  if (text.length > ACTION_HINT_LONG) hint.setAttribute("aria-label", text);
  else hint.removeAttribute("aria-label");
}

function withTerminalPeriod(message: string): string {
  const trimmed = message.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}
