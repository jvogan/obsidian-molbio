/**
 * inventory-columns-modal.ts — Dialog for configuring visible Inventory table
 * columns per material kind (default fields, custom note properties, and
 * additional built-in stock fields).
 */

import { App, setIcon } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import {
  DEFAULT_TOGGLEABLE_COLUMNS,
  INVENTORY_COLUMN_SCOPES,
  MAX_PINNED_INVENTORY_COLUMNS,
  OPTIONAL_BUILTIN_COLUMNS,
  isColumnConfigCustomized,
  prettifyPropertyKey,
  resolveInventoryColumns,
  resolveInventoryNameColumn,
  sanitizeInventoryColumnsByKind,
  type DiscoveredInventoryProperty,
  type InventoryColumnId,
  type InventoryColumnScopeKey,
  type InventoryColumnsByKind,
  type InventoryDefaultToggleableColumnKey,
  type InventoryKindColumnConfig,
  type InventoryOptionalBuiltInColumnKey,
  type ResolvedInventoryColumn,
} from "./inventory-columns";
import type {
  InventoryFilterFieldId,
  InventoryPropertyCoverage,
  InventorySchemaAndCoverageResult,
} from "../inventory-property-store";

export interface InventoryScopeColumnDiscovery {
  customProperties: DiscoveredInventoryProperty[];
  optionalBuiltInCounts: Record<InventoryOptionalBuiltInColumnKey, number>;
  scopeItemCount: number;
  /** Single-pass schema and population coverage summary for this scope. */
  schema?: InventorySchemaAndCoverageResult;
}

export interface InventoryColumnsModalOptions {
  initialScope: InventoryColumnScopeKey;
  columnsByKind: InventoryColumnsByKind;
  getScopeDiscovery: (scope: InventoryColumnScopeKey) => InventoryScopeColumnDiscovery;
  onChange: (nextColumnsByKind: InventoryColumnsByKind, activeScope: InventoryColumnScopeKey) => void;
  /** Filter the table to records missing a value for `fieldId` in `scope`. */
  onFilterMissing?: (scope: InventoryColumnScopeKey, fieldId: InventoryFilterFieldId) => void;
  /** Open the inline Save View prompt for the active table configuration. */
  onSaveCurrentView?: (activeScope: InventoryColumnScopeKey) => void;
}

const SCOPE_LABELS: Record<InventoryColumnScopeKey, string> = {
  all: "All kinds",
  tube: "Tube",
  strain: "Strain",
  oligo: "Oligo",
  "plasmid-stock": "Plasmid stock",
  "cell-line": "Cell line",
  antibody: "Antibody",
  chemical: "Chemical",
  enzyme: "Enzyme",
  kit: "Kit",
  other: "Other",
};

const LABEL_DEBOUNCE_MS = 150;

export class InventoryColumnsModal extends MolBioModal {
  private readonly modalOpts: InventoryColumnsModalOptions;
  private activeScope: InventoryColumnScopeKey;
  private draft: InventoryColumnsByKind;
  private filterQuery = "";
  private additionalDetailsOpenedByUser: boolean | null = null;
  private labelDebounceTimer: number | null = null;
  private dirtyLabelPending = false;

  private scopeSelectEl: HTMLSelectElement | null = null;
  private countBadgeEl: HTMLSpanElement | null = null;
  private listWrapEl: HTMLDivElement | null = null;
  private resetBtnEl: HTMLButtonElement | null = null;

  constructor(app: App, opts: InventoryColumnsModalOptions) {
    super(app, { title: "Table columns", size: "md" });
    this.modalOpts = opts;
    this.activeScope = opts.initialScope;
    this.draft = sanitizeInventoryColumnsByKind(opts.columnsByKind);
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-inventory-cols-modal");

    const root = contentEl.createDiv({ cls: "molbio-inventory-cols-root" });

    // Top bar: scope selector + visible column count badge.
    const topBar = root.createDiv({ cls: "molbio-inventory-cols-topbar" });
    const scopeGroup = topBar.createDiv({ cls: "molbio-inventory-cols-scope-group" });
    const scopeLabelId = "molbio-inventory-cols-scope-select";
    const scopeLabel = scopeGroup.createEl("label", {
      cls: "molbio-inventory-cols-scope-label",
      text: "View scope",
      attr: { for: scopeLabelId },
    });
    void scopeLabel;

    const scopeSelect = scopeGroup.createEl("select", {
      cls: "molbio-inventory-cols-scope-select",
      attr: { id: scopeLabelId, "aria-label": "Column scope by inventory kind" },
    });
    for (const scopeKey of INVENTORY_COLUMN_SCOPES) {
      scopeSelect.createEl("option", {
        value: scopeKey,
        text: this.scopeOptionLabel(scopeKey),
      });
    }
    scopeSelect.value = this.activeScope;
    scopeSelect.addEventListener("change", () => {
      this.flushPendingLabelChange();
      this.activeScope = scopeSelect.value as InventoryColumnScopeKey;
      this.additionalDetailsOpenedByUser = null;
      this.renderSections();
      this.syncHeaderAndFooter();
    });
    this.scopeSelectEl = scopeSelect;

    this.countBadgeEl = topBar.createSpan({
      cls: "molbio-inventory-cols-count-badge",
      attr: { role: "status", "aria-live": "polite" },
    });

    // Search / filter input.
    const searchWrap = root.createDiv({ cls: "molbio-inventory-cols-search-wrap" });
    const searchInput = searchWrap.createEl("input", {
      type: "search",
      cls: "molbio-inventory-cols-search",
      attr: {
        placeholder: "Filter columns and note properties…",
        "aria-label": "Filter columns and note properties",
      },
    });
    searchInput.value = this.filterQuery;
    searchInput.addEventListener("input", () => {
      this.filterQuery = searchInput.value;
      this.renderSections();
    });

    // Scrollable 3-section body.
    this.listWrapEl = root.createDiv({ cls: "molbio-inventory-cols-list" });

    // Footer: Reset to defaults (left) + optional Save current view + Done (right).
    const footer = root.createDiv({ cls: "molbio-inventory-cols-footer" });
    const footerLeft = footer.createDiv({ cls: "molbio-inventory-cols-footer-left" });
    const resetBtn = footerLeft.createEl("button", {
      cls: "molbio-inventory-cols-reset-btn",
      text: "Reset to defaults",
      attr: {
        type: "button",
        "aria-label": "Reset to defaults for this table",
      },
    });
    resetBtn.addEventListener("click", () => this.resetCurrentScope());
    this.resetBtnEl = resetBtn;

    const footerRight = footer.createDiv({ cls: "molbio-inventory-cols-footer-right" });
    if (this.modalOpts.onSaveCurrentView) {
      const saveViewBtn = footerRight.createEl("button", {
        cls: "molbio-inventory-cols-save-view-btn",
        text: "Save current view…",
        attr: {
          type: "button",
          "aria-label": "Save current view… Include filters, sort, and column layout",
        },
      });
      saveViewBtn.addEventListener("click", () => {
        this.flushPendingLabelChange();
        const scope = this.activeScope;
        const cb = this.modalOpts.onSaveCurrentView;
        this.close();
        cb?.(scope);
      });
    }

    const doneBtn = footerRight.createEl("button", {
      cls: "mod-cta molbio-inventory-cols-done-btn",
      text: "Done",
      attr: { type: "button" },
    });
    doneBtn.addEventListener("click", () => this.close());

    this.renderSections();
    this.syncHeaderAndFooter();
  }

  onClose(): void {
    this.flushPendingLabelChange();
    this.scopeSelectEl = null;
    this.countBadgeEl = null;
    this.listWrapEl = null;
    this.resetBtnEl = null;
    this.contentEl.empty();
    super.onClose();
  }

  // ────────────────────────────────────────────────────────────────────────
  // State mutations
  // ────────────────────────────────────────────────────────────────────────

  private currentConfig(): InventoryKindColumnConfig | undefined {
    return this.draft[this.activeScope];
  }

  private scopeOptionLabel(scopeKey: InventoryColumnScopeKey): string {
    const base = SCOPE_LABELS[scopeKey] ?? scopeKey;
    return isColumnConfigCustomized(this.draft[scopeKey]) ? `${base} (customized)` : base;
  }

  private applyScopeConfig(nextConfig: InventoryKindColumnConfig | undefined): void {
    const nextDraft: InventoryColumnsByKind = { ...this.draft };
    if (nextConfig) {
      nextDraft[this.activeScope] = nextConfig;
    } else {
      delete nextDraft[this.activeScope];
    }
    this.draft = sanitizeInventoryColumnsByKind(nextDraft);
  }

  private emitChange(): void {
    this.dirtyLabelPending = false;
    this.modalOpts.onChange(sanitizeInventoryColumnsByKind(this.draft), this.activeScope);
  }

  private scheduleLabelChange(): void {
    this.dirtyLabelPending = true;
    if (this.labelDebounceTimer !== null) {
      window.clearTimeout(this.labelDebounceTimer);
    }
    this.labelDebounceTimer = window.setTimeout(() => {
      this.labelDebounceTimer = null;
      this.emitChange();
    }, LABEL_DEBOUNCE_MS);
  }

  private flushPendingLabelChange(): void {
    if (this.labelDebounceTimer !== null) {
      window.clearTimeout(this.labelDebounceTimer);
      this.labelDebounceTimer = null;
    }
    if (this.dirtyLabelPending) {
      this.emitChange();
    }
  }

  private resetCurrentScope(): void {
    if (this.labelDebounceTimer !== null) {
      window.clearTimeout(this.labelDebounceTimer);
      this.labelDebounceTimer = null;
    }
    this.dirtyLabelPending = false;
    this.applyScopeConfig(undefined);
    this.emitChange();
    if (typeof this.announce === "function") {
      this.announce("Columns reset to defaults");
    }
    this.renderSections();
    this.syncHeaderAndFooter();
  }

  private toggleDefaultColumn(key: InventoryDefaultToggleableColumnKey, checked: boolean): void {
    this.flushPendingLabelChange();
    const prev = this.currentConfig() ?? {};
    const prevResolved = resolveInventoryColumns(prev);
    const hidden = new Set<InventoryDefaultToggleableColumnKey>(prev.hiddenBuiltIns ?? []);
    if (checked) hidden.delete(key);
    else hidden.add(key);

    let columnOrder = prev.columnOrder ? [...prev.columnOrder] : undefined;
    if (columnOrder) {
      if (checked) {
        if (!columnOrder.includes(key)) {
          // Insert after the last visible default column when custom order exists.
          const lastDefaultIdx = prevResolved.reduce(
            (acc, col, idx) => (col.kind === "default-builtin" ? idx : acc),
            -1,
          );
          columnOrder.splice(lastDefaultIdx + 1, 0, key);
        }
      } else {
        columnOrder = columnOrder.filter((id) => id !== key);
      }
    }

    this.applyScopeConfig({
      ...prev,
      hiddenBuiltIns: Array.from(hidden),
      ...(columnOrder ? { columnOrder } : {}),
    });
    this.emitChange();
    this.renderSections({ focusSelector: `input[data-col-check="${cssAttrEscape(key)}"]` });
    this.syncHeaderAndFooter();
  }

  private toggleOptionalColumn(key: InventoryOptionalBuiltInColumnKey, checked: boolean): void {
    this.flushPendingLabelChange();
    const prev = this.currentConfig() ?? {};
    const visible = new Set<InventoryOptionalBuiltInColumnKey>(prev.visibleOptionalBuiltIns ?? []);
    if (checked) visible.add(key);
    else visible.delete(key);

    let columnOrder = prev.columnOrder ? [...prev.columnOrder] : undefined;
    if (columnOrder) {
      if (checked) {
        if (!columnOrder.includes(key)) columnOrder.push(key);
      } else {
        columnOrder = columnOrder.filter((id) => id !== key);
      }
    }

    this.applyScopeConfig({
      ...prev,
      visibleOptionalBuiltIns: Array.from(visible),
      ...(columnOrder ? { columnOrder } : {}),
    });
    this.emitChange();
    this.renderSections({ focusSelector: `input[data-col-check="${cssAttrEscape(key)}"]` });
    this.syncHeaderAndFooter();
  }

  private toggleCustomColumn(rawKey: string, checked: boolean): void {
    this.flushPendingLabelChange();
    const prev = this.currentConfig() ?? {};
    const colId = `prop:${rawKey}`;
    const visible = [...(prev.visibleCustomKeys ?? [])];
    const nextVisible = checked
      ? (visible.includes(rawKey) ? visible : [...visible, rawKey])
      : visible.filter((entry) => entry !== rawKey);

    let columnOrder = prev.columnOrder ? [...prev.columnOrder] : undefined;
    if (columnOrder) {
      if (checked) {
        if (!columnOrder.includes(colId)) columnOrder.push(colId);
      } else {
        columnOrder = columnOrder.filter((id) => id !== colId);
      }
    }

    this.applyScopeConfig({
      ...prev,
      visibleCustomKeys: nextVisible,
      ...(columnOrder ? { columnOrder } : {}),
    });
    this.emitChange();
    this.renderSections({ focusSelector: `input[data-col-check="${cssAttrEscape(colId)}"]` });
    this.syncHeaderAndFooter();
  }

  private moveColumn(colId: string, delta: -1 | 1): void {
    this.flushPendingLabelChange();
    const prev = this.currentConfig() ?? {};
    const resolved = resolveInventoryColumns(prev);
    const index = resolved.findIndex((col) => col.id === colId);
    const targetIndex = index + delta;
    if (index < 0 || targetIndex < 0 || targetIndex >= resolved.length) return;

    const order = resolved.map((col) => col.id);
    const moved = order[index];
    order[index] = order[targetIndex];
    order[targetIndex] = moved;

    this.applyScopeConfig({
      ...prev,
      columnOrder: order,
    });
    this.emitChange();
    const preferredDir = delta < 0 ? "up" : "down";
    const fallbackDir = delta < 0 ? "down" : "up";
    this.renderSections({
      focusSelector: `button[data-col-move="${cssAttrEscape(`${colId}:${preferredDir}`)}"]`,
      fallbackFocusSelector: `button[data-col-move="${cssAttrEscape(`${colId}:${fallbackDir}`)}"]`,
    });
    this.syncHeaderAndFooter();
  }

  private togglePinColumn(colId: InventoryColumnId): void {
    this.flushPendingLabelChange();
    const prev = this.currentConfig() ?? {};
    const existing = [...(prev.pinnedColumns ?? [])];
    const index = existing.indexOf(colId);
    if (index >= 0) {
      existing.splice(index, 1);
    } else {
      if (existing.length >= MAX_PINNED_INVENTORY_COLUMNS) return;
      if (colId === "name") existing.unshift("name");
      else existing.push(colId);
    }

    this.applyScopeConfig({
      ...prev,
      pinnedColumns: existing,
    });
    this.emitChange();
    this.renderSections({
      focusSelector: `button[data-col-pin="${cssAttrEscape(colId)}"]`,
    });
    this.syncHeaderAndFooter();
  }

  private resetColumnWidth(colId: InventoryColumnId): void {
    this.flushPendingLabelChange();
    const prev = this.currentConfig() ?? {};
    const nextWidths: Record<string, number> = { ...(prev.columnWidths ?? {}) };
    delete nextWidths[colId];
    this.applyScopeConfig({
      ...prev,
      columnWidths: nextWidths,
    });
    this.emitChange();
    this.renderSections({
      focusSelector: `button[data-col-pin="${cssAttrEscape(colId)}"]`,
      fallbackFocusSelector: `input[data-col-check="${cssAttrEscape(colId)}"]`,
    });
    this.syncHeaderAndFooter();
  }

  private filterMissingField(fieldId: InventoryFilterFieldId): void {
    this.flushPendingLabelChange();
    const scope = this.activeScope;
    const cb = this.modalOpts.onFilterMissing;
    this.close();
    cb?.(scope, fieldId);
  }

  private updateCustomLabel(colId: string, defaultLabel: string, value: string, immediate: boolean): void {
    const prev = this.currentConfig() ?? {};
    const nextLabels: Record<string, string> = { ...(prev.customLabels ?? {}) };
    const trimmed = value.trim().slice(0, 60).trim();
    if (!trimmed || trimmed === defaultLabel) {
      delete nextLabels[colId];
    } else {
      nextLabels[colId] = trimmed;
    }

    this.applyScopeConfig({
      ...prev,
      customLabels: nextLabels,
    });
    this.syncHeaderAndFooter();
    if (immediate) {
      if (this.labelDebounceTimer !== null) {
        window.clearTimeout(this.labelDebounceTimer);
        this.labelDebounceTimer = null;
      }
      this.emitChange();
    } else {
      this.scheduleLabelChange();
    }
  }

  // ────────────────────────────────────────────────────────────────────────
  // Rendering
  // ────────────────────────────────────────────────────────────────────────

  private syncHeaderAndFooter(): void {
    const resolved = resolveInventoryColumns(this.currentConfig());
    if (this.countBadgeEl) {
      const visibleCount = resolved.length + 1; // fixed Name + configurable columns
      this.countBadgeEl.setText(`${visibleCount} ${visibleCount === 1 ? "column" : "columns"}`);
    }
    if (this.scopeSelectEl) {
      for (const option of Array.from(this.scopeSelectEl.options)) {
        const key = option.value as InventoryColumnScopeKey;
        option.textContent = this.scopeOptionLabel(key);
      }
    }
    if (this.resetBtnEl) {
      this.resetBtnEl.disabled = !isColumnConfigCustomized(this.currentConfig());
    }
  }

  private renderSections(focusOpts?: { focusSelector?: string; fallbackFocusSelector?: string }): void {
    const wrap = this.listWrapEl;
    if (!wrap) return;
    wrap.empty();

    const config = this.currentConfig();
    const resolved = resolveInventoryColumns(config);
    const resolvedName = resolveInventoryNameColumn(config);
    const resolvedIndex = new Map<string, number>();
    const resolvedById = new Map<string, ResolvedInventoryColumn>();
    resolved.forEach((col, index) => {
      resolvedIndex.set(col.id, index);
      resolvedById.set(col.id, col);
    });
    const pinnedSet = new Set<string>(config?.pinnedColumns ?? []);
    const pinnedCount = pinnedSet.size;
    const customWidths = config?.columnWidths ?? {};

    const discovery = this.modalOpts.getScopeDiscovery(this.activeScope);
    const scopeTotal = discovery.schema?.totalRows ?? discovery.scopeItemCount;
    const resolveCoverage = (
      fieldId: InventoryFilterFieldId,
      fallbackCount?: number,
    ): InventoryPropertyCoverage | null => {
      const fromSchema = discovery.schema?.byFieldId.get(fieldId)?.coverage;
      if (fromSchema) return fromSchema;
      if (scopeTotal <= 0 && fallbackCount === undefined) return null;
      return buildFallbackCoverage(fallbackCount ?? 0, scopeTotal);
    };

    const query = this.filterQuery.trim().toLowerCase();
    const searching = query.length > 0;

    const matchesSearch = (...parts: Array<string | undefined>): boolean => {
      if (!searching) return true;
      return parts.some((part) => typeof part === "string" && part.toLowerCase().includes(query));
    };

    let totalRenderedRows = 0;

    // ── Section 1: Default columns ──────────────────────────────────────
    const hiddenSet = new Set<string>(config?.hiddenBuiltIns ?? []);
    const customLabels = config?.customLabels ?? {};
    const orderedDefaults = [
      ...DEFAULT_TOGGLEABLE_COLUMNS
        .filter((spec) => !hiddenSet.has(spec.key))
        .sort((a, b) => (resolvedIndex.get(a.key) ?? 999) - (resolvedIndex.get(b.key) ?? 999)),
      ...DEFAULT_TOGGLEABLE_COLUMNS.filter((spec) => hiddenSet.has(spec.key)),
    ];
    const matchingDefaults = orderedDefaults.filter((spec) =>
      matchesSearch(spec.defaultLabel, spec.key, customLabels[spec.key]),
    );
    const showPinnedName = !searching || matchesSearch("Name", "Always shown", customLabels.name);

    if (showPinnedName || matchingDefaults.length > 0) {
      const section = wrap.createDiv({ cls: "molbio-inventory-cols-section" });
      section.createEl("h4", {
        cls: "molbio-inventory-cols-section-title",
        text: "Default columns",
      });
      const list = section.createDiv({ cls: "molbio-inventory-cols-rows" });

      if (showPinnedName) {
        totalRenderedRows += 1;
        const nameRow = list.createDiv({
          cls: "molbio-inventory-cols-row molbio-inventory-cols-row--locked",
          attr: { "data-col-row": "name" },
        });
        const nameMain = nameRow.createDiv({ cls: "molbio-inventory-cols-main" });
        const checkWrap = nameMain.createEl("label", { cls: "molbio-inventory-cols-check-label" });
        const nameCheck = checkWrap.createEl("input", {
          type: "checkbox",
          attr: { "aria-label": "Name column (always shown)" },
        });
        nameCheck.checked = true;
        nameCheck.disabled = true;
        const nameText = checkWrap.createSpan({ cls: "molbio-inventory-cols-name-wrap" });
        nameText.createSpan({ cls: "molbio-inventory-cols-name", text: resolvedName.label });
        nameText.createSpan({ cls: "molbio-inventory-cols-locked-tag", text: "Always shown" });

        const nameCoverage = resolveCoverage("name", scopeTotal);
        if (nameCoverage && nameCoverage.total > 0) {
          this.renderCoverageBlock(nameMain, "name", resolvedName.label, nameCoverage);
        }

        const nameControls = nameRow.createDiv({ cls: "molbio-inventory-cols-controls" });
        this.renderPinAndWidthControls(nameControls, {
          colId: "name",
          ariaTargetName: "Name",
          checked: true,
          pinned: pinnedSet.has("name"),
          pinnedCount,
          customWidthPx: customWidths.name,
        });
      }

      for (const spec of matchingDefaults) {
        totalRenderedRows += 1;
        const checked = !hiddenSet.has(spec.key);
        const orderPos = resolvedIndex.get(spec.key);
        const coverage = resolveCoverage(spec.key);
        this.renderConfigurableRow(list, {
          colId: spec.key,
          primaryLabel: spec.defaultLabel,
          defaultLabel: spec.defaultLabel,
          customLabelValue: customLabels[spec.key] ?? "",
          ariaTargetName: spec.defaultLabel,
          coverage,
          checked,
          pinned: pinnedSet.has(spec.key),
          pinnedCount,
          customWidthPx: customWidths[spec.key],
          orderPos,
          totalVisible: resolved.length,
          onToggle: (next) => this.toggleDefaultColumn(spec.key, next),
        });
      }
    }

    // ── Section 2: Custom note properties ───────────────────────────────
    const visibleCustomSet = new Set<string>(config?.visibleCustomKeys ?? []);
    const discoveredByKey = new Map<string, DiscoveredInventoryProperty>(
      discovery.customProperties.map((prop) => [prop.key, prop]),
    );
    const combinedCustom: DiscoveredInventoryProperty[] = [...discovery.customProperties];
    for (const enabledKey of config?.visibleCustomKeys ?? []) {
      if (!discoveredByKey.has(enabledKey)) {
        combinedCustom.push({
          key: enabledKey,
          defaultLabel: prettifyPropertyKey(enabledKey),
          count: 0,
          samplePreview: "",
        });
      }
    }

    const orderedCustom = [
      ...combinedCustom
        .filter((prop) => visibleCustomSet.has(prop.key))
        .sort((a, b) => (resolvedIndex.get(`prop:${a.key}`) ?? 999) - (resolvedIndex.get(`prop:${b.key}`) ?? 999)),
      ...combinedCustom.filter((prop) => !visibleCustomSet.has(prop.key)),
    ];
    const matchingCustom = orderedCustom.filter((prop) => {
      const colId = `prop:${prop.key}`;
      return matchesSearch(prop.key, prop.defaultLabel, customLabels[colId], prop.samplePreview);
    });

    if (!searching || matchingCustom.length > 0) {
      const section = wrap.createDiv({ cls: "molbio-inventory-cols-section" });
      section.createEl("h4", {
        cls: "molbio-inventory-cols-section-title",
        text: "Custom note properties",
      });
      if (matchingCustom.length === 0) {
        section.createEl("p", {
          cls: "molbio-inventory-cols-empty",
          text: "No custom frontmatter properties found in this view. Add any property to your inventory notes to display it as a column.",
        });
      } else {
        const list = section.createDiv({ cls: "molbio-inventory-cols-rows" });
        for (const prop of matchingCustom) {
          totalRenderedRows += 1;
          const colId = `prop:${prop.key}` as const;
          const checked = visibleCustomSet.has(prop.key);
          const orderPos = resolvedIndex.get(colId);
          const coverage = resolveCoverage(colId, prop.count);
          this.renderConfigurableRow(list, {
            colId,
            primaryLabel: prop.key,
            primaryMonospace: true,
            defaultLabel: prop.defaultLabel,
            customLabelValue: customLabels[colId] ?? "",
            ariaTargetName: prop.key,
            count: prop.count,
            coverage,
            samplePreview: prop.samplePreview,
            checked,
            pinned: pinnedSet.has(colId),
            pinnedCount,
            customWidthPx: customWidths[colId],
            orderPos,
            totalVisible: resolved.length,
            onToggle: (next) => this.toggleCustomColumn(prop.key, next),
          });
        }
      }
    }

    // ── Section 3: Additional stock fields (<details>) ──────────────────
    const visibleOptionalSet = new Set<string>(config?.visibleOptionalBuiltIns ?? []);
    const orderedOptional = [
      ...OPTIONAL_BUILTIN_COLUMNS
        .filter((spec) => visibleOptionalSet.has(spec.key))
        .sort((a, b) => (resolvedIndex.get(a.key) ?? 999) - (resolvedIndex.get(b.key) ?? 999)),
      ...OPTIONAL_BUILTIN_COLUMNS.filter((spec) => !visibleOptionalSet.has(spec.key)),
    ];
    const matchingOptional = orderedOptional.filter((spec) =>
      matchesSearch(spec.defaultLabel, spec.key, customLabels[spec.key]),
    );

    if (!searching || matchingOptional.length > 0) {
      const details = wrap.createEl("details", {
        cls: "molbio-inventory-cols-section molbio-inventory-cols-details",
      });
      const shouldOpen =
        searching
        || visibleOptionalSet.size > 0
        || this.additionalDetailsOpenedByUser === true;
      details.open = shouldOpen;
      details.addEventListener("toggle", () => {
        if (!this.filterQuery.trim()) {
          this.additionalDetailsOpenedByUser = details.open;
        }
      });

      const summary = details.createEl("summary", {
        cls: "molbio-inventory-cols-details-summary",
      });
      const chevron = summary.createSpan({
        cls: "molbio-inventory-cols-chevron",
        attr: { "aria-hidden": "true" },
      });
      setIcon(chevron, "chevron-right");
      summary.createSpan({
        cls: "molbio-inventory-cols-section-title",
        text: "Additional stock fields",
      });
      const activeOptionalCount = visibleOptionalSet.size;
      if (activeOptionalCount > 0) {
        summary.createSpan({
          cls: "molbio-inventory-cols-count-pill",
          text: `${activeOptionalCount} shown`,
        });
      }

      const list = details.createDiv({ cls: "molbio-inventory-cols-rows" });
      for (const spec of matchingOptional) {
        totalRenderedRows += 1;
        const checked = visibleOptionalSet.has(spec.key);
        const orderPos = resolvedIndex.get(spec.key);
        const populatedCount = discovery.optionalBuiltInCounts[spec.key] ?? 0;
        const coverage = resolveCoverage(spec.key, populatedCount);
        this.renderConfigurableRow(list, {
          colId: spec.key,
          primaryLabel: spec.defaultLabel,
          defaultLabel: spec.defaultLabel,
          customLabelValue: customLabels[spec.key] ?? "",
          ariaTargetName: spec.defaultLabel,
          count: populatedCount,
          coverage,
          checked,
          pinned: pinnedSet.has(spec.key),
          pinnedCount,
          customWidthPx: customWidths[spec.key],
          orderPos,
          totalVisible: resolved.length,
          onToggle: (next) => this.toggleOptionalColumn(spec.key, next),
        });
      }
    }

    if (searching && totalRenderedRows === 0) {
      wrap.createEl("p", {
        cls: "molbio-inventory-cols-empty",
        text: "No matching columns or note properties.",
      });
    }

    // Restore keyboard focus after structural re-renders (toggle / reorder / pin).
    if (focusOpts?.focusSelector) {
      const target = wrap.querySelector<HTMLElement>(focusOpts.focusSelector);
      if (target && !(target as HTMLButtonElement).disabled) {
        target.focus({ preventScroll: true });
      } else if (focusOpts.fallbackFocusSelector) {
        const fallback = wrap.querySelector<HTMLElement>(focusOpts.fallbackFocusSelector);
        if (fallback && !(fallback as HTMLButtonElement).disabled) {
          fallback.focus({ preventScroll: true });
        }
      }
    }
  }

  private renderCoverageBlock(
    parent: HTMLElement,
    fieldId: InventoryFilterFieldId,
    displayLabel: string,
    coverage: InventoryPropertyCoverage,
  ): void {
    const covRow = parent.createDiv({ cls: "molbio-inventory-cols-coverage" });
    // Marks a column every item fills; its full bar is drawn like any other.
    covRow.toggleClass("is-complete", coverage.total > 0 && coverage.missing === 0);
    const bar = covRow.createDiv({
      cls: "molbio-inventory-cols-coverage-bar",
      attr: { "aria-hidden": "true" },
    });
    const fill = bar.createDiv({ cls: "molbio-inventory-cols-coverage-fill" });
    fill.style.setProperty("--molbio-cov-pct", coverage.percentDisplay);

    const percentText = coverage.percentLabel ?? `${Math.floor(coverage.ratio * 100)}%`;
    covRow.createSpan({
      cls: "molbio-inventory-cols-coverage-text",
      text: `${coverage.populated.toLocaleString()} / ${coverage.total.toLocaleString()} · ${percentText}`,
    });

    if (coverage.missing > 0 && this.modalOpts.onFilterMissing) {
      const missingBtn = covRow.createEl("button", {
        cls: "molbio-inventory-cols-missing-btn",
        text: `${coverage.missing.toLocaleString()} missing`,
        attr: {
          type: "button",
          "data-col-missing": fieldId,
          "aria-label": `Filter ${coverage.missing.toLocaleString()} ${coverage.missing === 1 ? "item" : "items"} missing ${displayLabel}`,
        },
      });
      missingBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.filterMissingField(fieldId);
      });
    }
  }

  private renderPinAndWidthControls(
    parent: HTMLElement,
    opts: {
      colId: InventoryColumnId;
      ariaTargetName: string;
      checked: boolean;
      pinned: boolean;
      pinnedCount: number;
      customWidthPx?: number;
    },
  ): void {
    const pinDisabled = !opts.checked || (!opts.pinned && opts.pinnedCount >= MAX_PINNED_INVENTORY_COLUMNS);
    const pinBtn = parent.createEl("button", {
      cls: [
        "clickable-icon",
        "molbio-inventory-cols-pin-btn",
        opts.pinned ? "is-pinned" : "",
      ].filter(Boolean).join(" "),
      attr: {
        type: "button",
        "data-col-pin": opts.colId,
        "aria-pressed": String(opts.pinned),
        "aria-label": opts.pinned
          ? `Unpin ${opts.ariaTargetName} column`
          : !opts.checked
            ? `Show ${opts.ariaTargetName} column to pin left`
            : opts.pinnedCount >= MAX_PINNED_INVENTORY_COLUMNS
              ? `Maximum ${MAX_PINNED_INVENTORY_COLUMNS} pinned columns reached`
              : `Pin ${opts.ariaTargetName} column left`,
      },
    });
    setIcon(pinBtn, "pin");
    pinBtn.disabled = pinDisabled;
    pinBtn.addEventListener("click", () => this.togglePinColumn(opts.colId));

    if (typeof opts.customWidthPx === "number" && Number.isFinite(opts.customWidthPx)) {
      const resetWidthBtn = parent.createEl("button", {
        cls: "molbio-inventory-cols-width-reset-btn",
        text: `${Math.round(opts.customWidthPx)}px ×`,
        attr: {
          type: "button",
          "data-col-width-reset": opts.colId,
          "aria-label": `Reset ${opts.ariaTargetName} column width from ${Math.round(opts.customWidthPx)}px to default`,
        },
      });
      resetWidthBtn.disabled = !opts.checked;
      resetWidthBtn.addEventListener("click", () => this.resetColumnWidth(opts.colId));
    }
  }

  private renderConfigurableRow(
    parent: HTMLElement,
    opts: {
      colId: InventoryColumnId;
      primaryLabel: string;
      primaryMonospace?: boolean;
      defaultLabel: string;
      customLabelValue: string;
      ariaTargetName: string;
      count?: number;
      coverage?: InventoryPropertyCoverage | null;
      samplePreview?: string;
      checked: boolean;
      pinned: boolean;
      pinnedCount: number;
      customWidthPx?: number;
      orderPos: number | undefined;
      totalVisible: number;
      onToggle: (checked: boolean) => void;
    },
  ): void {
    const row = parent.createDiv({
      cls: [
        "molbio-inventory-cols-row",
        opts.checked ? "is-checked" : "is-unchecked",
      ].join(" "),
      attr: { "data-col-row": opts.colId },
    });

    const main = row.createDiv({ cls: "molbio-inventory-cols-main" });
    const left = main.createEl("label", { cls: "molbio-inventory-cols-check-label" });
    const checkbox = left.createEl("input", {
      type: "checkbox",
      attr: {
        "data-col-check": opts.colId,
        "aria-label": `Show ${opts.ariaTargetName} column`,
      },
    });
    checkbox.checked = opts.checked;
    checkbox.addEventListener("change", () => opts.onToggle(checkbox.checked));

    const meta = left.createSpan({ cls: "molbio-inventory-cols-meta" });
    const titleLine = meta.createSpan({ cls: "molbio-inventory-cols-title-line" });
    titleLine.createSpan({
      cls: opts.primaryMonospace
        ? "molbio-inventory-cols-name molbio-inventory-cols-key"
        : "molbio-inventory-cols-name",
      text: opts.primaryLabel,
    });
    const showCoverage = Boolean(opts.coverage && opts.coverage.total > 0);
    if (typeof opts.count === "number" && !showCoverage) {
      titleLine.createSpan({
        cls: "molbio-inventory-cols-count-pill",
        text: String(opts.count),
        attr: { "aria-label": `${opts.count} populated ${opts.count === 1 ? "item" : "items"}` },
      });
    }
    if (opts.samplePreview) {
      meta.createSpan({
        cls: "molbio-inventory-cols-sample",
        text: opts.samplePreview,
      });
    }

    if (showCoverage && opts.coverage) {
      this.renderCoverageBlock(main, opts.colId, opts.defaultLabel, opts.coverage);
    }

    const controls = row.createDiv({ cls: "molbio-inventory-cols-controls" });
    const labelInput = controls.createEl("input", {
      type: "text",
      cls: "molbio-inventory-cols-label-input",
      attr: {
        placeholder: opts.defaultLabel,
        maxlength: "60",
        "data-col-label-input": opts.colId,
        "aria-label": `Custom header for ${opts.ariaTargetName}`,
      },
    });
    labelInput.value = opts.customLabelValue;
    labelInput.disabled = !opts.checked;
    labelInput.addEventListener("input", () => {
      this.updateCustomLabel(opts.colId, opts.defaultLabel, labelInput.value, false);
    });
    labelInput.addEventListener("change", () => {
      this.updateCustomLabel(opts.colId, opts.defaultLabel, labelInput.value, true);
    });

    this.renderPinAndWidthControls(controls, {
      colId: opts.colId,
      ariaTargetName: opts.ariaTargetName,
      checked: opts.checked,
      pinned: opts.pinned,
      pinnedCount: opts.pinnedCount,
      customWidthPx: opts.customWidthPx,
    });

    const moveGroup = controls.createDiv({ cls: "molbio-inventory-cols-move-group" });
    const canMoveUp = opts.checked && opts.orderPos !== undefined && opts.orderPos > 0;
    const canMoveDown =
      opts.checked
      && opts.orderPos !== undefined
      && opts.orderPos < opts.totalVisible - 1;

    const upBtn = moveGroup.createEl("button", {
      cls: "clickable-icon molbio-inventory-cols-move-btn",
      attr: {
        type: "button",
        "data-col-move": `${opts.colId}:up`,
        "aria-label": `Move ${opts.ariaTargetName} column up`,
      },
    });
    setIcon(upBtn, "arrow-up");
    upBtn.disabled = !canMoveUp;
    upBtn.addEventListener("click", () => this.moveColumn(opts.colId, -1));

    const downBtn = moveGroup.createEl("button", {
      cls: "clickable-icon molbio-inventory-cols-move-btn",
      attr: {
        type: "button",
        "data-col-move": `${opts.colId}:down`,
        "aria-label": `Move ${opts.ariaTargetName} column down`,
      },
    });
    setIcon(downBtn, "arrow-down");
    downBtn.disabled = !canMoveDown;
    downBtn.addEventListener("click", () => this.moveColumn(opts.colId, 1));
  }
}

function buildFallbackCoverage(populated: number, total: number): InventoryPropertyCoverage {
  const safeTotal = Math.max(0, total);
  const safePop = Math.min(safeTotal, Math.max(0, populated));
  const missing = safeTotal - safePop;
  const ratio = safeTotal === 0 ? 0 : safePop / safeTotal;
  let percentDisplay: string;
  let percentLabel: string;
  if (safeTotal === 0 || safePop === 0) {
    percentDisplay = "0%";
    percentLabel = "0%";
  } else if (missing === 0) {
    percentDisplay = "100%";
    percentLabel = "100%";
  } else {
    const floored = Math.min(99, Math.floor((safePop * 100) / safeTotal));
    if (floored === 0) {
      const subPercent = Math.min(0.99, Math.max(0.01, Math.floor(ratio * 10_000) / 100));
      percentDisplay = `${subPercent}%`;
      percentLabel = "<1%";
    } else {
      percentDisplay = `${floored}%`;
      percentLabel = `${floored}%`;
    }
  }
  return { populated: safePop, missing, total: safeTotal, ratio, percentDisplay, percentLabel };
}

function cssAttrEscape(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
