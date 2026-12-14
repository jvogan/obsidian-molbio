import { featureDisplayKey } from "../plasmid/feature-display-identity";
import { setIcon } from "obsidian";
import { colorVarForFeature, featureClassForType } from "../plasmid/colors";
import { isWholeRecordSourceFeature } from "../plasmid/display-features";
import { resolveFeatureShape } from "../plasmid/feature-shapes";
import { formatFeatureTypeLabel } from "../plasmid/feature-types";
import { formatBpRange } from "../plasmid/format-range";
import { formatFeatureSourceLabel, type Feature, type Plasmid, type Topology } from "../plasmid/types";
import { addTooltipOnOverflow, appendMiddleTruncatedName } from "./ui-utils";

/**
 * `formatFeatureSourceLabel` returns this for a feature with no recorded
 * provenance. It is the "empty" state of the Source column, both for the muted
 * em-dash chip and for the whole-column collapse.
 */
const UNTRACKED_SOURCE_LABEL = "Untracked";

export type WorkbenchFeatureSortKey = "name" | "type" | "range" | "strand" | "source";
export type WorkbenchFeatureSortDirection = "asc" | "desc";

export interface WorkbenchFeatureInventoryRow {
  feature: Feature;
  featureId: string;
  yamlIndex: number;
  name: string;
  /** Presentation-only label; `type` remains the raw schema/filter value. */
  typeLabel: string;
  type: string;
  rangeLabel: string;
  strandLabel: string;
  color: string;
  explicitColor: boolean;
  colorSourceLabel: string;
  sourceLabel: string;
  sourceSortValue: string;
  lengthBp: number;
  searchText: string;
}

export interface WorkbenchFeatureInventoryFilter {
  query: string;
  typeFilter: string;
  sortKey: WorkbenchFeatureSortKey;
  sortDirection: WorkbenchFeatureSortDirection;
}

/**
 * How the circular map draws a primer_bind feature that a library primer stands for: "primer" in the primers'
 * colour, "preview" in the accent colour of a Primer Design candidate.
 */
export type FeatureSwatchStandIn = "primer" | "preview";

/**
 * The features whose own arc the circular map does not draw because a drawn library primer stands for them, by
 * their index in the plasmid, read from the layout the map drew. layout.ts keeps one glyph for one binding site (a
 * primer_bind feature that a primer matches, same strand and each end within 2 bp, leaves the map to the primer): a
 * feature the layout has no arc for that a drawn primer matches. A primer that found no free lane is not drawn, so it
 * stands for nothing, and a feature whose arc the layout kept keeps its own colour.
 */
export function circularPrimerStandIns(
  layout: { plasmid: Pick<Plasmid, "features">; features: ReadonlyArray<{ yamlIndex: number }>; primers?: ReadonlyArray<{ start: number; end: number; strand: number; preview?: boolean }> },
): Map<number, FeatureSwatchStandIn> {
  const standIns = new Map<number, FeatureSwatchStandIn>();
  const primers = layout.primers ?? [];
  if (primers.length === 0) return standIns;
  const drawn = new Set(layout.features.map((feature) => feature.yamlIndex));
  layout.plasmid.features.forEach((feature, index) => {
    if (feature.type !== "primer_bind" || drawn.has(index)) return;
    const matching = primers.filter((primer) => primer.strand === feature.strand
      && Math.abs(primer.start - feature.start) <= 2 && Math.abs(primer.end - feature.end) <= 2);
    if (matching.length === 0) return;
    standIns.set(index, matching.some((primer) => !primer.preview) ? "primer" : "preview");
  });
  return standIns;
}

/**
 * What a feature's swatch keys to: the map's class (Monotone's gray key) and the Linear map's glyph, with the
 * strand its arrow points along (linear-map-render.ts draws an arrow or a promoter as a polygon on a strand, a rectangle
 * without one).
 */
export function keySwatchToFeature(swatch: HTMLElement, feature: Feature): void {
  swatch.dataset.featureClass = featureClassForType(feature.type);
  swatch.dataset.featureShape = resolveFeatureShape(feature);
  swatch.dataset.featureStrand = feature.strand === -1 ? "-1" : feature.strand === 0 ? "0" : "1";
}

/** A feature swatch's paint: the feature's own colour, or the paint of the primer the circular map draws for it. */
export function paintFeatureSwatch(
  swatch: HTMLElement,
  color: string,
  standIn: FeatureSwatchStandIn | null | undefined,
  linearMap = false,
): void {
  swatch.classList.toggle("is-drawn-as-primer", !!standIn);
  // Monotone's keys are the circular map's glyphs; with the Linear map chosen they take its glyphs (styles.css).
  swatch.classList.toggle("is-on-linear-map", linearMap);
  swatch.style.background = standIn === "primer" ? "var(--molbio-color-primer_bind)"
    : standIn === "preview" ? "var(--interactive-accent)"
      : color;
  // The table says in words what a swatch is: when the map's primer replaces the feature's own colour, so do those words.
  const source = swatch.closest<HTMLElement>(".molbio-molecular-workbench-feature-inventory-color-source");
  if (source && swatch.dataset.ownFullText !== undefined) {
    const drawn = standIn === "primer" ? "Drawn as a library primer on the map"
      : standIn === "preview" ? "Drawn as a Primer Design candidate on the map" : null;
    // Monotone draws every feature in the gray of its type, a custom colour too (the high-contrast overlay keeps it).
    const custom = swatch.dataset.customColor;
    const gray = custom && monotoneKeysShown(swatch.ownerDocument.body) ? `Custom color: ${custom} (gray in Monotone, by feature type)` : null;
    swatch.dataset.fullText = drawn ?? gray ?? swatch.dataset.ownFullText;
    source.dataset.fullText = drawn ?? gray ?? source.dataset.ownFullText ?? "";
    source.setAttribute("aria-description", drawn ?? gray ?? source.dataset.ownDescription ?? "");
  }
}

/** The keys are Monotone's gray ones (styles.css draws them only without the high-contrast overlay). */
export function monotoneKeysShown(body: HTMLElement | null | undefined): boolean {
  return !!body && body.classList.contains("molbio-theme-mono") && !body.classList.contains("molbio-high-contrast");
}

export interface MolecularWorkbenchFeatureInventoryRenderOptions {
  /** The primer_bind features the circular map draws as a library primer, by feature id (see `circularPrimerStandIns`). */
  primerStandIns?: ReadonlyMap<string, FeatureSwatchStandIn>;
  /** The Linear map is the one shown (its swatches take none of the circular map's keys). */
  onLinearMap?: boolean;
  rows: WorkbenchFeatureInventoryRow[];
  totalRows: number;
  typeOptions: string[];
  selectedFeatureId: string | null;
  hiddenFeatureIds: ReadonlySet<string>;
  query: string;
  typeFilter: string;
  sortKey: WorkbenchFeatureSortKey;
  sortDirection: WorkbenchFeatureSortDirection;
  onQueryChange: (query: string) => void;
  onTypeFilterChange: (typeFilter: string) => void;
  onSortChange: (sortKey: WorkbenchFeatureSortKey) => void;
  onSelectFeature: (featureId: string) => void;
  onInspectFeature?: (featureId: string) => void;
  onEditFeature?: (featureId: string) => void;
  renderSelectionActions?: (parent: HTMLElement) => void;
  onCreateFeature?: () => void;
  onAutoAnnotate?: () => void;
  onToggleVisibility: (featureId: string) => void;
  onHoverFeatureKey?: (featureKey: string | null) => void;
}

let featureInventoryDomIdCounter = 0;

export const workbenchFeatureId = featureDisplayKey;

export function buildWorkbenchFeatureInventoryRows(
  features: readonly Feature[],
  plasmidLength: number,
  topology: Topology = "linear",
  showSourceFeature = false,
): WorkbenchFeatureInventoryRow[] {
  return features.flatMap((feature, yamlIndex) => {
    if (!showSourceFeature && isWholeRecordSourceFeature(feature, plasmidLength, topology)) return [];
    const name = feature.name || "Unnamed feature";
    const type = feature.type || "misc_feature";
    const typeLabel = formatFeatureTypeLabel(type);
    const strandLabel = formatInventoryStrand(feature.strand);
    const lengthBp = featureInventoryLength(feature, plasmidLength);
    // The inventory renders a coordinate SPAN; keep display and search
    // coordinates in the same GenBank notation.
    const rangeLabel = formatBpRange(feature.start, feature.end);
    const rangeSearchAlias = `${feature.start}..${feature.end}`;
    const color = feature.color ?? `var(${colorVarForFeature(yamlIndex)})`;
    const explicitColor = Boolean(feature.color);
    // "auto" reads as "colour auto-derived from the feature type"
    // under the "Colour" header (a "type" label would look like a duplicate
    // of the adjacent Type column).
    const colorSourceLabel = explicitColor ? "custom" : "auto";
    const sourceLabel = formatFeatureSourceLabel(feature.source);
    const sourceSortValue = sourceLabel.toLowerCase();
    const featureId = workbenchFeatureId(feature, yamlIndex, features);
    return [{
      feature,
      featureId,
      yamlIndex,
      name,
      typeLabel,
      type,
      rangeLabel,
      strandLabel,
      color,
      explicitColor,
      colorSourceLabel,
      sourceLabel,
      sourceSortValue,
      lengthBp,
      searchText: [
        name,
        typeLabel,
        type,
        rangeLabel,
        rangeSearchAlias,
        strandLabel,
        colorSourceLabel,
        sourceLabel,
        color,
        feature.start,
        feature.end,
        yamlIndex,
      ].join(" ").toLowerCase(),
    }];
  });
}

export function buildWorkbenchFeatureTypeOptions(rows: readonly WorkbenchFeatureInventoryRow[]): string[] {
  return [...new Set(rows.map((row) => row.type))].sort((a, b) => a.localeCompare(b));
}

export function filterSortWorkbenchFeatureRows(
  rows: readonly WorkbenchFeatureInventoryRow[],
  filter: WorkbenchFeatureInventoryFilter,
): WorkbenchFeatureInventoryRow[] {
  const query = filter.query.trim().toLowerCase();
  const typeFilter = filter.typeFilter === "all" ? "" : filter.typeFilter;
  const filtered = rows.filter((row) => {
    const queryOk = query === "" || row.searchText.includes(query);
    const typeOk = typeFilter === "" || row.type === typeFilter;
    return queryOk && typeOk;
  });
  return filtered.sort((a, b) => compareFeatureRows(a, b, filter.sortKey, filter.sortDirection));
}

/** The features each selection bar's table leaves out because of its filter (the bar's own table: see `renderRows`). */
const filterHiddenFeatureIds = new WeakMap<HTMLElement, ReadonlySet<string>>();

/**
 * The selection bar's two lines. A feature the filter hides is still the selection (the map, the sequence
 * view and the editor keep it), so the second line says so instead of leaving the bar under rows that do not list it.
 * The note is no longer than the type line it stands in for, so a narrow bar cuts it no sooner.
 * The molecular workbench view calls this too when the map or the sequence view moves the selection.
 */
export function setFeatureSelectionBarCopy(
  bar: HTMLElement,
  selected: Pick<WorkbenchFeatureInventoryRow, "featureId" | "name" | "typeLabel"> | null,
): void {
  const hiddenByFilter = selected !== null && filterHiddenFeatureIds.get(bar)?.has(selected.featureId) === true;
  const text = bar.querySelector<HTMLElement>(".molbio-molecular-workbench-feature-inventory-selection-text");
  const type = bar.querySelector<HTMLElement>('[data-feature-selection-type="true"]');
  // The bar is a polite live region and the filter redraws it on every keystroke: write a line only when it changes.
  const write = (el: HTMLElement | null, value: string): void => { if (el && el.textContent !== value) el.textContent = value; };
  write(text, selected ? `${selected.name} selected` : "No feature selected");
  write(type, selected ? (hiddenByFilter ? "Hidden by the filter" : `Type: ${selected.typeLabel}`) : "");
}

export function renderMolecularWorkbenchFeatureInventory(
  parent: HTMLElement,
  options: MolecularWorkbenchFeatureInventoryRenderOptions,
): void {
  let query = options.query;
  let typeFilter = options.typeFilter;
  let sortKey = options.sortKey;
  let sortDirection = options.sortDirection;
  let selectedFeatureId = options.selectedFeatureId;
  const sortButtons: HTMLButtonElement[] = [];
  const renderId = nextFeatureInventoryDomId("surface");

  const toolbar = parent.createDiv({ cls: "molbio-molecular-workbench-feature-inventory-toolbar" });

  const searchWrap = toolbar.createDiv({ cls: "molbio-molecular-workbench-feature-inventory-search" });
  setIcon(searchWrap.createSpan({ cls: "molbio-molecular-workbench-feature-inventory-search-icon" }), "search");
  const searchLabel = searchWrap.createSpan({
    cls: "molbio-sr-only",
    text: "Filter features by name, type, source, or range",
  });
  searchLabel.id = `${renderId}-search-label`;
  const search = document.createElement("input");
  search.type = "search";
  search.value = query;
  search.placeholder = "Filter features";
  search.setAttribute("aria-labelledby", searchLabel.id);
  search.addEventListener("input", () => {
    query = search.value;
    options.onQueryChange(query);
    renderRows();
  });
  searchWrap.appendChild(search);

  const typeSelect = document.createElement("select");
  typeSelect.className = "molbio-molecular-workbench-feature-inventory-type-filter";
  const typeLabel = toolbar.createSpan({
    cls: "molbio-sr-only",
    text: "Filter features by type",
  });
  typeLabel.id = `${renderId}-type-label`;
  typeSelect.setAttribute("aria-labelledby", typeLabel.id);
  appendOption(typeSelect, "all", "All types", typeFilter === "all");
  for (const type of options.typeOptions) {
    appendOption(typeSelect, type, formatFeatureTypeLabel(type), typeFilter === type);
  }
  typeSelect.addEventListener("change", () => {
    typeFilter = typeSelect.value || "all";
    options.onTypeFilterChange(typeFilter);
    renderRows();
  });
  toolbar.appendChild(typeSelect);

  const count = toolbar.createSpan({
    cls: "molbio-molecular-workbench-feature-inventory-count",
    text: "",
  });
  const toolbarActions = options.onCreateFeature || options.onAutoAnnotate
    ? toolbar.createDiv({ cls: "molbio-molecular-workbench-feature-inventory-toolbar-actions" })
    : null;
  if (options.onCreateFeature) {
    const add = toolbarActions!.createEl("button", {
      cls: "molbio-molecular-workbench-button",
      text: "Add feature",
      attr: { type: "button" },
    });
    add.addEventListener("click", options.onCreateFeature);
  }
  if (options.onAutoAnnotate) {
    const annotate = toolbarActions!.createEl("button", {
      cls: "molbio-molecular-workbench-button",
      text: "Auto-annotate",
      attr: { type: "button" },
    });
    annotate.addEventListener("click", options.onAutoAnnotate);
  }

  const selectionBar = options.onInspectFeature || options.onEditFeature
    ? parent.createDiv({
        cls: "molbio-molecular-workbench-feature-inventory-selection",
        attr: { "data-feature-selection-bar": "true" },
      })
    : null;
  const selectionSummary = selectionBar?.createDiv({
    cls: "molbio-molecular-workbench-feature-inventory-selection-summary",
    attr: { "aria-live": "polite" },
  }) ?? null;
  if (selectionSummary) {
    setIcon(selectionSummary.createSpan({
      cls: "molbio-molecular-workbench-feature-inventory-selection-icon",
      attr: { "aria-hidden": "true" },
    }), "check-circle-2");
  }
  const selectionCopy = selectionSummary?.createDiv({
    cls: "molbio-molecular-workbench-feature-inventory-selection-copy",
  }) ?? null;
  const selectionText = selectionCopy?.createSpan({
    cls: "molbio-molecular-workbench-feature-inventory-selection-text",
  }) ?? null;
  // The narrow right-rail Type column intentionally ellipsizes. Surface the
  // complete presentation label in the existing selection handoff instead of
  // introducing native-title/hover-tooltip churn. The value is allowed to wrap
  // for unusually long custom schema names, while the common path stays two
  // compact lines.
  const selectionType = selectionCopy?.createSpan({
    cls: "molbio-molecular-workbench-feature-inventory-selection-type",
    attr: { "data-feature-selection-type": "true" },
  }) ?? null;
  const selectionActions = selectionBar?.createDiv({
    cls: "molbio-molecular-workbench-feature-inventory-selection-actions",
  }) ?? null;
  const edit = options.onEditFeature
    ? selectionActions?.createEl("button", {
        cls: "molbio-molecular-workbench-button molbio-molecular-workbench-feature-inventory-edit",
        text: "Edit",
        attr: {
          type: "button",
          "aria-label": "Edit selected feature in properties",
        },
      }) ?? null
    : null;
  edit?.addEventListener("click", () => {
    const featureId = edit.dataset.featureId;
    if (featureId) options.onEditFeature?.(featureId);
  });
  const inspect = options.onInspectFeature
    ? selectionActions?.createEl("button", {
        cls: "molbio-molecular-workbench-button molbio-molecular-workbench-feature-inventory-inspect",
        text: "Open properties",
        attr: {
          type: "button",
          "aria-label": "Open properties: Open selected feature properties",
        },
      }) ?? null
    : null;
  inspect?.addEventListener("click", () => {
    const featureId = inspect.dataset.featureId;
    if (featureId) options.onInspectFeature?.(featureId);
  });

  if (selectionActions) options.renderSelectionActions?.(selectionActions);

  const tableWrap = parent.createDiv({ cls: "molbio-molecular-workbench-feature-inventory-wrap" });
  const table = tableWrap.createEl("table", { cls: "molbio-molecular-workbench-feature-inventory-table" });
  // A typical plasmid tracks no feature provenance at all, so the Source
  // column would be a full column of em-dashes, pure noise that also squeezes
  // the columns that do carry data. Collapse the column when NO row has a
  // source; the moment one feature is tracked the column returns.
  // Keyed off the unfiltered row set so the column does not appear/disappear
  // while the user types in the filter box.
  const hasTrackedSource = options.rows.some((row) => row.sourceLabel !== UNTRACKED_SOURCE_LABEL);
  table.dataset.sourceColumn = hasTrackedSource ? "populated" : "empty";
  const thead = table.createEl("thead");
  const headerRow = thead.createEl("tr");
  // The 34px column truncated the word "Visible" to "Vi…"; use the
  // same eye glyph the rows toggle, with an accessible label, so nothing clips.
  const visibilityHead = headerRow.createEl("th", { cls: "molbio-molecular-workbench-feature-inventory-visibility-head" });
  setIcon(visibilityHead, "eye");
  const visibilityHeadLabel = visibilityHead.createSpan({ cls: "molbio-sr-only", text: "Visibility" });
  visibilityHeadLabel.id = `${renderId}-visibility-head-label`;
  visibilityHead.setAttribute("aria-labelledby", visibilityHeadLabel.id);
  visibilityHead.dataset.fullText = "Show or hide feature";
  const colorHead = headerRow.createEl("th", {
    cls: "molbio-molecular-workbench-feature-inventory-color-head",
    attr: { scope: "col" },
  });
  setIcon(colorHead, "palette");
  const colorHeadLabel = colorHead.createSpan({ cls: "molbio-sr-only", text: "Color" });
  colorHeadLabel.id = `${renderId}-color-head-label`;
  colorHead.setAttribute("aria-labelledby", colorHeadLabel.id);
  colorHead.dataset.fullText = "Feature color";
  sortButtons.push(renderSortHeader(headerRow, "name", "Name", handleSort, "molbio-molecular-workbench-feature-inventory-name-head"));
  sortButtons.push(renderSortHeader(headerRow, "type", "Type", handleSort, "molbio-molecular-workbench-feature-inventory-type-head"));
  sortButtons.push(renderSortHeader(headerRow, "source", "Source", handleSort, "molbio-molecular-workbench-feature-inventory-source-head"));
  sortButtons.push(renderSortHeader(headerRow, "range", "Range", handleSort, "molbio-molecular-workbench-feature-inventory-range-head"));
  sortButtons.push(renderSortHeader(headerRow, "strand", "Strand", handleSort, "molbio-molecular-workbench-feature-inventory-strand-head"));

  const tbody = table.createEl("tbody");

  const empty = parent.createDiv({
    cls: "molbio-molecular-workbench-feature-inventory-empty",
  });
  // The bar follows the table; it keeps its height while empty.
  if (selectionBar) parent.appendChild(selectionBar);

  function handleSort(nextSortKey: WorkbenchFeatureSortKey): void {
    if (sortKey === nextSortKey) {
      sortDirection = sortDirection === "asc" ? "desc" : "asc";
    } else {
      sortKey = nextSortKey;
      sortDirection = "asc";
    }
    options.onSortChange(nextSortKey);
    applySortHeaderState();
    renderRows();
  }

  function applySortHeaderState(): void {
    for (const button of sortButtons) {
      const active = button.dataset.sortKey === sortKey;
      button.dataset.sortActive = String(active);
      button.dataset.sortDirection = active ? sortDirection : "none";
      const th = button.closest("th");
      th?.setAttribute("aria-sort", active ? (sortDirection === "asc" ? "ascending" : "descending") : "none");
    }
  }

  function renderRows(): void {
    // The view moves the bar's feature when the map or the sequence view selects; this table's own copy would be old.
    const liveSelectedId = selectionBar?.dataset.featureId;
    if (liveSelectedId !== undefined) selectedFeatureId = liveSelectedId || null;
    const restoreVisibilityFocus = activeVisibilityFeatureId(tbody);
    const rows = filterSortWorkbenchFeatureRows(options.rows, {
      query,
      typeFilter,
      sortKey,
      sortDirection,
    });
    tbody.empty();
    for (const row of rows) {
      renderFeatureInventoryRow(tbody, row, {
        ...options,
        selectedFeatureId,
        onSelectFeature: (featureId) => {
          selectedFeatureId = featureId;
          options.onSelectFeature(featureId);
          syncFeatureSelectionRows(tbody, selectedFeatureId);
          updateSelectionBar();
        },
        onToggleVisibility: (featureId) => {
          options.onToggleVisibility(featureId);
          renderRows();
        },
      });
    }
    // "N of M" says something only while a search or a type filter narrows the list; otherwise it is hidden and holds no room.
    const narrowing = query.trim() !== "" || typeFilter !== "all";
    count.hidden = !narrowing;
    count.setText(narrowing ? `${rows.length} of ${options.totalRows}` : "");
    if (selectionBar) {
      const listed = new Set(rows.map((row) => row.featureId));
      filterHiddenFeatureIds.set(selectionBar, new Set(options.rows.filter((row) => !listed.has(row.featureId)).map((row) => row.featureId)));
    }
    empty.hidden = rows.length > 0;
    if (rows.length === 0) {
      empty.empty();
      const noFeatures = options.totalRows === 0;
      empty.createEl("strong", { text: noFeatures ? "No features yet" : "No matching features" });
      empty.createSpan({
        text: noFeatures
          ? options.onAutoAnnotate
            ? "Add an annotation manually or scan the sequence for known biological parts."
            : "Add an annotation manually. Store sequence bases to enable auto-annotation."
          : "Change the text or type filter to see other annotations.",
      });
      const actions = empty.createDiv({ cls: "molbio-molecular-workbench-feature-inventory-empty-actions" });
      if (noFeatures && options.onCreateFeature) {
        const add = actions.createEl("button", {
          cls: "molbio-molecular-workbench-button molbio-molecular-workbench-button--primary",
          attr: { type: "button" },
        });
        setIcon(add.createSpan(), "plus-square");
        add.createSpan({ text: "Add feature" });
        add.addEventListener("click", options.onCreateFeature);
      }
      if (noFeatures && options.onAutoAnnotate) {
        const annotate = actions.createEl("button", {
          cls: "molbio-molecular-workbench-button",
          attr: { type: "button" },
        });
        setIcon(annotate.createSpan(), "scan-search");
        annotate.createSpan({ text: "Auto-annotate" });
        annotate.addEventListener("click", options.onAutoAnnotate);
      }
      if (!noFeatures) {
        const reset = actions.createEl("button", {
          cls: "molbio-molecular-workbench-button",
          text: "Clear filters",
          attr: { type: "button" },
        });
        reset.addEventListener("click", () => {
          query = "";
          typeFilter = "all";
          search.value = "";
          typeSelect.value = "all";
          options.onQueryChange(query);
          options.onTypeFilterChange(typeFilter);
          renderRows();
        });
      }
      if (actions.childElementCount === 0) actions.remove();
    }
    if (restoreVisibilityFocus) {
      findVisibilityButton(tbody, restoreVisibilityFocus)?.focus({ preventScroll: true });
    }
    // The filter may have hidden or brought back the selected row, so the bar says which.
    const selectedRow = selectedFeatureId ? options.rows.find((row) => row.featureId === selectedFeatureId) : undefined;
    if (selectionBar && selectedRow) setFeatureSelectionBarCopy(selectionBar, selectedRow);
  }

  function updateSelectionBar(): void {
    if (!selectionBar || !selectionText || !selectionType) return;
    const selected = options.rows.find((row) => row.featureId === selectedFeatureId) ?? null;
    selectionBar.classList.toggle("is-empty", selected === null);
    selectionBar.setAttribute("aria-hidden", String(selected === null));
    selectionBar.dataset.featureId = selected?.featureId ?? "";
    setFeatureSelectionBarCopy(selectionBar, selected);
    if (inspect) {
      inspect.dataset.featureId = selected?.featureId ?? "";
      inspect.disabled = selected === null;
    }
    if (edit) {
      edit.dataset.featureId = selected?.featureId ?? "";
      edit.disabled = selected === null;
    }
  }

  applySortHeaderState();
  renderRows();
  updateSelectionBar();
}

// A click can reach this through both the Workbench and the table callback.
// Only skip a complete, earlier paint: a fresh row still needs the marker
// dataset on its first sync, even if the initial selection already matches.
// Every row selection write must go through here, or this cache goes stale.
const paintedRowSelection = new WeakMap<HTMLElement, boolean>();

export function syncFeatureSelectionRows(
  parent: ParentNode,
  selectedFeatureId: string | null,
  changedIds?: readonly (string | null)[],
): void {
  parent
    .querySelectorAll<HTMLElement>(".molbio-molecular-workbench-feature-inventory-row[data-feature-id]")
    .forEach((row) => {
      if (changedIds && !changedIds.includes(row.dataset.featureId ?? null)) return;
      const selected = selectedFeatureId !== null && row.dataset.featureId === selectedFeatureId;
      if (paintedRowSelection.get(row) === selected) return;
      paintedRowSelection.set(row, selected);
      row.classList.toggle("is-selected", selected);
      row.setAttribute("aria-selected", String(selected));
      row.dataset.featureSelected = selected ? "true" : "false";
      if (selected) {
        row.setAttribute("aria-current", "true");
      } else {
        row.removeAttribute("aria-current");
      }
      const baseLabel = row.dataset.featureAriaLabel ?? "Select feature";
      row.setAttribute("aria-description", selected ? `${baseLabel}, selected` : baseLabel);
      const selectButton = row.querySelector<HTMLButtonElement>(".molbio-molecular-workbench-feature-inventory-select");
      selectButton?.setAttribute("aria-description", selected ? `${baseLabel}, selected` : baseLabel);
      const marker = row.querySelector<HTMLElement>(".molbio-molecular-workbench-feature-inventory-selected-marker");
      marker?.classList.toggle("is-active", selected);
      if (marker) marker.dataset.selected = selected ? "true" : "false";
    });
}

function renderFeatureInventoryRow(
  tbody: HTMLTableSectionElement,
  row: WorkbenchFeatureInventoryRow,
  options: MolecularWorkbenchFeatureInventoryRenderOptions,
): void {
  const selected = row.featureId === options.selectedFeatureId;
  const hidden = options.hiddenFeatureIds.has(row.featureId);
  const baseAriaLabel = `Select feature ${row.name}, ${row.typeLabel}, ${row.sourceLabel}, ${row.rangeLabel}, ${row.strandLabel}`;
  const rowTitle = `${row.name} [${row.typeLabel}] ${row.rangeLabel} (${row.strandLabel})`;
  const featureKey = String(row.yamlIndex);
  const select = (): void => {
    options.onSelectFeature(row.featureId);
    nameWrap.focus({ preventScroll: true });
  };
  const tr = tbody.createEl("tr", {
    cls: "molbio-molecular-workbench-feature-inventory-row",
    attr: {
      "aria-selected": String(selected),
      "data-full-text": rowTitle,
    },
  });
  tr.dataset.featureId = row.featureId;
  tr.dataset.featureKey = featureKey;
  tr.dataset.yamlIndex = String(row.yamlIndex);
  tr.dataset.featureType = row.type;
  tr.dataset.featureVisible = hidden ? "false" : "true";
  tr.dataset.featureSelected = selected ? "true" : "false";
  tr.dataset.featureAriaLabel = baseAriaLabel;
  tr.setAttribute("aria-description", selected ? `${baseAriaLabel}, selected` : baseAriaLabel);
  if (selected) tr.setAttribute("aria-current", "true");
  tr.toggleClass("is-selected", selected);
  tr.addEventListener("click", (event) => {
    if (isInteractiveFeatureInventoryTarget(event.target)) return;
    select();
  });
  tr.addEventListener("dblclick", (event) => {
    if (isInteractiveFeatureInventoryTarget(event.target)) return;
    select();
    options.onEditFeature?.(row.featureId);
  });
  tr.addEventListener("mouseover", (event) => {
    if (event.relatedTarget instanceof Node && tr.contains(event.relatedTarget)) return;
    options.onHoverFeatureKey?.(featureKey);
  });
  tr.addEventListener("mouseout", (event) => {
    if (event.relatedTarget instanceof Node && tr.contains(event.relatedTarget)) return;
    options.onHoverFeatureKey?.(null);
  });
  tr.addEventListener("focusin", () => options.onHoverFeatureKey?.(featureKey));
  tr.addEventListener("focusout", (event) => {
    if (event.relatedTarget instanceof Node && tr.contains(event.relatedTarget)) return;
    options.onHoverFeatureKey?.(null);
  });

  const visibilityCell = tr.createEl("td", { cls: "molbio-molecular-workbench-feature-inventory-visibility-cell" });
  const visibility = visibilityCell.createEl("button", {
    cls: "molbio-molecular-workbench-feature-inventory-visibility",
    attr: {
      type: "button",
      "aria-pressed": String(!hidden),
      "data-full-text": hidden ? `Show ${row.name}` : `Hide ${row.name}`,
    },
  });
  visibility.dataset.featureId = row.featureId;
  setIcon(visibility, hidden ? "eye-off" : "eye");
  const visibilityLabel = visibility.createSpan({
    cls: "molbio-sr-only",
    text: hidden ? `Show ${row.name}` : `Hide ${row.name}`,
  });
  visibilityLabel.id = nextFeatureInventoryDomId("visibility");
  visibility.setAttribute("aria-labelledby", visibilityLabel.id);
  visibility.addEventListener("click", (event) => {
    event.stopPropagation();
    options.onToggleVisibility(row.featureId);
  });

  const colorCell = tr.createEl("td", { cls: "molbio-molecular-workbench-feature-inventory-color-cell" });
  const colorSource = colorCell.createSpan({ cls: "molbio-molecular-workbench-feature-inventory-color-source" });
  const swatch = colorSource.createSpan({ cls: "molbio-molecular-workbench-feature-inventory-swatch" });
  // What the swatch keys to on the map (Monotone's class, a drawn primer's colour); the view repaints it when the map redraws.
  swatch.dataset.featureSwatchId = row.featureId;
  swatch.dataset.featureSwatchColor = row.color;
  keySwatchToFeature(swatch, row.feature);
  const colorTitle = row.explicitColor ? row.color : `type color: ${row.typeLabel}`;
  const sourceText = row.explicitColor ? `Custom color: ${row.color}` : `Type color: ${row.typeLabel}`;
  const sourceDescription = row.explicitColor ? `Custom color ${row.color}` : `Type color ${row.typeLabel}`;
  swatch.dataset.fullText = colorTitle;
  colorSource.dataset.fullText = sourceText;
  colorSource.setAttribute("aria-description", sourceDescription);
  // What the words said before a primer's paint replaced the colour, to restore them when the map draws the feature itself.
  swatch.dataset.ownFullText = colorTitle;
  colorSource.dataset.ownFullText = sourceText;
  colorSource.dataset.ownDescription = sourceDescription;
  if (row.explicitColor) swatch.dataset.customColor = row.color;
  paintFeatureSwatch(swatch, row.color, options.primerStandIns?.get(row.featureId), options.onLinearMap === true);

  const nameCell = tr.createEl("td", { cls: "molbio-molecular-workbench-feature-inventory-name-cell" });
  nameCell.dataset.fullText = row.name;
  const nameWrap = nameCell.createEl("button", {
    cls: "molbio-molecular-workbench-feature-inventory-name-wrap molbio-molecular-workbench-feature-inventory-select",
    attr: {
      type: "button",
      "aria-description": selected ? `${baseAriaLabel}, selected` : baseAriaLabel,
      "data-full-text": rowTitle,
    },
  });
  const selectedMarker = nameWrap.createSpan({
    cls: "molbio-molecular-workbench-feature-inventory-selected-marker",
    attr: {
      "aria-hidden": "true",
    },
  });
  setIcon(selectedMarker, "check");
  selectedMarker.toggleClass("is-active", selected);
  const nameLabel = nameWrap.createSpan({ cls: "molbio-molecular-workbench-feature-inventory-name" });
  appendMiddleTruncatedName(nameLabel, row.name);
  nameWrap.addEventListener("click", (event) => {
    event.stopPropagation();
    select();
  });
  nameWrap.addEventListener("dblclick", (event) => {
    event.stopPropagation();
    select();
    options.onEditFeature?.(row.featureId);
  });

  const typeCell = tr.createEl("td", { cls: "molbio-molecular-workbench-feature-inventory-type-cell" });
  typeCell.dataset.fullText = row.typeLabel;
  addTooltipOnOverflow(typeCell.createSpan({ cls: "molbio-molecular-workbench-feature-inventory-type", text: row.typeLabel }), row.typeLabel);

  const sourceCell = tr.createEl("td", { cls: "molbio-molecular-workbench-feature-inventory-source-cell" });
  sourceCell.setAttribute("aria-description", `Source: ${row.sourceLabel}`);
  // An untracked feature carries no provenance, so render the default state
  // as a muted em-dash rather than the same word down every row (uniform/empty
  // states stay quiet); tracked sources keep their label. row.sourceLabel
  // (data/sort/filter) and the aria-description are unchanged, so screen
  // readers still announce the real "Untracked" state.
  const isUntrackedSource = row.sourceLabel === UNTRACKED_SOURCE_LABEL;
  const sourceChip = sourceCell.createSpan({
    cls: "molbio-molecular-workbench-feature-inventory-source-chip",
    text: isUntrackedSource ? "—" : row.sourceLabel,
  });
  // Use the platform classList API here instead of Obsidian's HTMLElement
  // extension so the inventory remains portable in DOM-based verification and
  // embedded webviews that do not install Obsidian's prototype helpers.
  if (isUntrackedSource) sourceChip.classList.add("is-untracked");
  if (!isUntrackedSource) addTooltipOnOverflow(sourceChip, row.sourceLabel);

  const rangeCell = tr.createEl("td", { cls: "molbio-molecular-workbench-feature-inventory-range-cell" });
  rangeCell.dataset.fullText = `${row.rangeLabel} (${row.lengthBp.toLocaleString()} bp)`;
  rangeCell.setAttribute("aria-description", `${row.rangeLabel}, ${row.lengthBp.toLocaleString()} bp`);
  addTooltipOnOverflow(rangeCell.createSpan({ cls: "molbio-molecular-workbench-feature-inventory-range", text: row.rangeLabel }), row.rangeLabel);

  const strandCell = tr.createEl("td", { cls: "molbio-molecular-workbench-feature-inventory-strand-cell" });
  strandCell.dataset.fullText = row.strandLabel;
  strandCell.setAttribute("aria-description", row.strandLabel);
  strandCell.createSpan({ cls: "molbio-molecular-workbench-feature-inventory-strand", text: row.strandLabel });

}

function isInteractiveFeatureInventoryTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest("button, input, select, textarea, a"));
}

function activeVisibilityFeatureId(root: HTMLElement): string | null {
  const active = root.ownerDocument.activeElement;
  if (!(active instanceof HTMLElement)) return null;
  const button = active.closest<HTMLButtonElement>(".molbio-molecular-workbench-feature-inventory-visibility");
  if (!button || !root.contains(button)) return null;
  return button.dataset.featureId ?? null;
}

function findVisibilityButton(root: HTMLElement, featureId: string): HTMLButtonElement | null {
  return Array.from(root.querySelectorAll<HTMLButtonElement>(".molbio-molecular-workbench-feature-inventory-visibility"))
    .find((button) => button.dataset.featureId === featureId) ?? null;
}

function renderSortHeader(
  headerRow: HTMLTableRowElement,
  key: WorkbenchFeatureSortKey,
  label: string,
  onSort: (sortKey: WorkbenchFeatureSortKey) => void,
  extraClass = "",
): HTMLButtonElement {
  const th = headerRow.createEl("th", {
    cls: [
      "molbio-molecular-workbench-feature-inventory-sort-head",
      extraClass,
    ].filter(Boolean).join(" "),
    attr: {
      scope: "col",
      "aria-sort": "none",
    },
  });
  th.dataset.sortKey = key;
  const button = th.createEl("button", {
    cls: "molbio-molecular-workbench-feature-inventory-sort",
    text: label,
    attr: {
      type: "button",
      "data-full-text": `Sort by ${label}`,
    },
  });
  button.dataset.sortKey = key;
  button.dataset.sortActive = "false";
  button.dataset.sortDirection = "none";
  button.addEventListener("click", () => onSort(key));
  return button;
}

function appendOption(select: HTMLSelectElement, value: string, label: string, selected: boolean): void {
  const option = document.createElement("option");
  option.value = value;
  option.textContent = label;
  option.selected = selected;
  select.appendChild(option);
}

function compareFeatureRows(
  a: WorkbenchFeatureInventoryRow,
  b: WorkbenchFeatureInventoryRow,
  key: WorkbenchFeatureSortKey,
  direction: WorkbenchFeatureSortDirection,
): number {
  const sign = direction === "asc" ? 1 : -1;
  let result = 0;
  if (key === "range") {
    result = a.feature.start - b.feature.start
      || a.feature.end - b.feature.end
      || a.yamlIndex - b.yamlIndex;
  } else if (key === "strand") {
    result = strandSortValue(a.feature.strand) - strandSortValue(b.feature.strand)
      || a.feature.start - b.feature.start
      || a.yamlIndex - b.yamlIndex;
  } else if (key === "source") {
    result = a.sourceSortValue.localeCompare(b.sourceSortValue)
      || a.sourceLabel.localeCompare(b.sourceLabel)
      || a.feature.start - b.feature.start
      || a.yamlIndex - b.yamlIndex;
  } else if (key === "type") {
    result = a.typeLabel.localeCompare(b.typeLabel)
      || a.type.localeCompare(b.type)
      || a.feature.start - b.feature.start
      || a.yamlIndex - b.yamlIndex;
  } else {
    result = a.name.localeCompare(b.name)
      || a.feature.start - b.feature.start
      || a.yamlIndex - b.yamlIndex;
  }
  return sign * result;
}

function featureInventoryLength(feature: Feature, plasmidLength: number): number {
  if (feature.end >= feature.start) return feature.end - feature.start + 1;
  if (plasmidLength > 0) return plasmidLength - feature.start + 1 + feature.end;
  return Math.abs(feature.end - feature.start) + 1;
}

function formatInventoryStrand(strand: Feature["strand"]): string {
  if (strand === 1) return "+";
  if (strand === -1) return "-";
  return "both";
}

function strandSortValue(strand: Feature["strand"]): number {
  if (strand === 1) return 0;
  if (strand === -1) return 1;
  return 2;
}


function nextFeatureInventoryDomId(prefix: string): string {
  featureInventoryDomIdCounter += 1;
  return `molbio-feature-inventory-${prefix}-${featureInventoryDomIdCounter}`;
}

/** Grouped records stay outside Feature inventory rows and have no mutation index. */
export function renderMultipartFeatureInventory(parent: HTMLElement, plasmid: Plasmid, inspect: (id: string) => void): void {
  const collection = plasmid.multipart;
  if (!collection?.features.length) return;
  const section = parent.createDiv({ cls: "molbio-molecular-workbench-multipart-inventory" });
  section.createEl("h4", { text: `${collection.features.length} multipart annotation${collection.features.length === 1 ? "" : "s"} · Read-only` });
  if (collection.explanation) section.createEl("p", { text: collection.explanation });
  const table = section.createEl("table");
  for (const record of collection.features.slice(0, 100)) {
    const row = table.createEl("tr", { attr: { "data-multipart-id": record.id, "data-read-only": "true" } });
    const button = row.createEl("td").createEl("button", { text: record.name, attr: { type: "button", "aria-label": `Inspect multipart annotation ${record.name}` } });
    button.addEventListener("click", () => inspect(record.id));
    row.createEl("td", { text: formatFeatureTypeLabel(record.key) });
    row.createEl("td", { text: `${record.parts.length} parts · ${record.parts.reduce((n, [a,b]) => n + b - a + 1, 0)} bp · ${record.partStrands?.some(s => s !== record.partStrands![0]) ? "Mixed" : record.strand * (record.partStrands?.[0] ?? 1) === -1 ? "−" : "+"}` });
    row.createEl("td", { text: record.parts.slice(0, 10).map(([a,b]) => `${a}..${b}`).join(", ") + (record.parts.length > 10 ? ` · ${record.parts.length - 10} more parts` : "") });
  }
  if (collection.features.length > 100) section.createEl("p", { text: `${collection.features.length - 100} more multipart annotation${collection.features.length === 101 ? "" : "s"}` });
}
