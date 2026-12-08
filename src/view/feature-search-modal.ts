/**
 * feature-search-modal.ts — Search for features across all vault plasmids.
 *
 * Search by feature name, type, or plasmid. Expand a name to see vault hits,
 * then open the workbench with that feature selected.
 */

import { App, TFile } from "obsidian";
import { notify } from "../util/notify";
import { plural } from "../util/i18n";
import { MolBioModal } from "./molbio-modal";
import { loadVaultPlasmids, type VaultPlasmid } from "../vault-utils";
import type { Feature } from "../plasmid/types";
import { featureSearchText } from "../plasmid/feature-search-text";
import { createActionButton, rafDebounce, showLoadingOverlay } from "./ui-utils";
import { CreatePlasmidModal } from "./create-plasmid-modal";
import { openMolecularWorkbenchFile, resolveWorkbenchLeaf } from "./molecular-workbench-navigation";
import { groupVaultFeatureHits } from "../notebook-features";

// ────────────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────────────

interface SearchResult {
  feature: Feature;
  plasmidName: string;
  plasmidPath: string;
  featureIndex: number;
  /**
   * Pre-lowercased haystack used by the text filter. Built once when the
   * result is indexed so `renderResults` does one `includes()` per row
   * instead of rebuilding a string per keystroke. Mirrors the original
   * `${name} ${type} ${plasmidName}`.toLowerCase() composition exactly so
   * filtered results are unchanged.
   */
  searchKey: string;
}

/**
 * Stats line for the feature-search header. Pluralizes every count so a single
 * hit never reads "1 features across 1 plasmids" / "1 matches". Pass the active
 * match count when a filter is applied, or null for the unfiltered total.
 */
function featureSearchStatsText(results: readonly SearchResult[], matched: number | null): string {
  const total = results.length;
  const features = (n: number) => `${n.toLocaleString()} ${plural(n, { one: "feature", other: "features" })}`;
  if (matched == null) {
    const plasmids = new Set(results.map((r) => r.plasmidPath)).size;
    return `${features(total)} across ${plasmids.toLocaleString()} ${plural(plasmids, { one: "plasmid", other: "plasmids" })}`;
  }
  return `${matched.toLocaleString()} ${plural(matched, { one: "match", other: "matches" })} (of ${features(total)})`;
}

// ────────────────────────────────────────────────────────────────────────────
// Module-scope index cache
// ────────────────────────────────────────────────────────────────────────────

/**
 * Cached output of the per-plasmid feature scan. Lives at module scope so
 * reopening the modal in the same session does not re-walk every vault file.
 * The cache is keyed by an aggregate fingerprint of plasmid path + mtime; if
 * any backing file is modified, added, or removed the fingerprint changes
 * and the cache is invalidated. This keeps the modal cheap to reopen while
 * staying correct under edits.
 */
interface FeatureIndexCacheEntry {
  fingerprint: string;
  vaultPlasmidCount: number;
  results: SearchResult[];
}
// The module is shared by all plugin instances in a renderer. Scope the
// feature index to the actual App object so two same-named vaults with the
// same paths/mtimes cannot reuse one another's parsed features.
const cachedFeatureIndexes = new WeakMap<object, FeatureIndexCacheEntry>();

/**
 * Build an order-independent fingerprint of the plasmid set. We sort by path
 * so the order in which `loadVaultPlasmids` returned entries does not affect
 * the key, then fold in the file mtime via the underlying TFile lookup so a
 * sequence-only edit (which rewrites the plasmid block) still invalidates.
 */
function computePlasmidFingerprint(
  app: App,
  plasmids: ReadonlyArray<VaultPlasmid>,
): string {
  const parts: string[] = [];
  // Stable order keeps the fingerprint independent of scan order. Length is
  // folded in up front so add/remove deltas produce a different prefix.
  const sortedPaths = plasmids.map((p) => p.path).sort();
  parts.push(`n=${plasmids.length}`);
  for (const path of sortedPaths) {
    const file = app.vault.getAbstractFileByPath(path);
    const mtime = file instanceof TFile ? file.stat.mtime : 0;
    parts.push(`${path}@${mtime}`);
  }
  return parts.join("|");
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

/**
 * What a feature search matches: name and type first, then the gene, product
 * and note text and the antibiotic a marker stands for, so "kanamycin" finds KanR.
 */
export function featureSearchKey(feature: Feature, plasmidNameLower: string): string {
  return `${featureSearchText(feature).toLowerCase()} ${plasmidNameLower}`;
}

export class FeatureSearchModal extends MolBioModal {
  private allResults: SearchResult[] = [];
  /** Number of plasmid notes found during vault scan (before feature indexing). */
  private vaultPlasmidCount = 0;
  /**
   * Currently-selected type filter, or null for "all types". Composes with
   * the search query (AND), so the user can search for a name AND filter by
   * type simultaneously.
   */
  private selectedType: string | null = null;
  /** Plasmid names carried by more than one note; their rows also show the note path. */
  private sharedNames = new Set<string>();
  private resultsEl!: HTMLElement;
  private statsEl!: HTMLElement;

  private focusTimer: ReturnType<typeof setTimeout> | null = null;
  private resultsListEl!: HTMLElement;

  constructor(app: App) {
    super(app, { title: "Find feature across vault", size: "md" });
  }

  async onOpen(): Promise<void> {
    super.onOpen();
    const session = this.captureModalSession();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-feature-search-modal");

    // Canonical 150ms-debounced loading overlay, consistent across every
    // vault-scan modal.
    const loader = showLoadingOverlay(contentEl, {
      text: "Indexing features…",
    });

    const plasmids = await loadVaultPlasmids(this.app);
    if (!this.isModalSessionCurrent(session)) return;
    this.vaultPlasmidCount = plasmids.length;
    loader.hide();

    // Reuse the module-scope cache when the vault
    // hasn't changed since the last open. The fingerprint folds in every
    // plasmid path + mtime so any edit invalidates. Eliminates the
    // O(plasmids × features) rebuild on rapid reopens.
    const fingerprint = computePlasmidFingerprint(this.app, plasmids);
    const cachedFeatureIndex = cachedFeatureIndexes.get(this.app as unknown as object);
    if (cachedFeatureIndex && cachedFeatureIndex.fingerprint === fingerprint) {
      this.allResults = cachedFeatureIndex.results;
      this.vaultPlasmidCount = cachedFeatureIndex.vaultPlasmidCount;
    } else {
      // Build feature index. Pre-compute each result's lowercase haystack
      // so renderResults can do a single `includes()`
      // per match per keystroke instead of rebuilding strings.
      const built: SearchResult[] = [];
      for (const vp of plasmids) {
        const plasmidNameLower = vp.name.toLowerCase();
        for (let i = 0; i < vp.plasmid.features.length; i++) {
          const feature = vp.plasmid.features[i];
          built.push({
            feature,
            plasmidName: vp.name,
            plasmidPath: vp.path,
            featureIndex: i,
            searchKey: featureSearchKey(feature, plasmidNameLower),
          });
        }
      }
      const nextFeatureIndex: FeatureIndexCacheEntry = {
        fingerprint,
        vaultPlasmidCount: plasmids.length,
        results: built,
      };
      cachedFeatureIndexes.set(this.app as unknown as object, nextFeatureIndex);
      this.allResults = built;
    }

    this.buildUI();
  }

  onClose(): void {
    if (this.focusTimer !== null) {
      clearTimeout(this.focusTimer);
      this.focusTimer = null;
    }
    this.contentEl.empty();
    this.allResults = [];
    super.onClose();
  }

  private buildUI(): void {
    const { contentEl } = this;

    const pathsByName = new Map<string, Set<string>>();
    for (const r of this.allResults) pathsByName.set(r.plasmidName, (pathsByName.get(r.plasmidName) ?? new Set()).add(r.plasmidPath));
    this.sharedNames = new Set([...pathsByName].filter(([, paths]) => paths.size > 1).map(([name]) => name));

    this.statsEl = contentEl.createDiv({ cls: "molbio-library-stats" });
    this.statsEl.setText(featureSearchStatsText(this.allResults, null));

    const searchRow = contentEl.createDiv({ cls: "molbio-library-search-row" });
    const searchInput = searchRow.createEl("input", {
      type: "text",
      placeholder: "Search by feature name, type, or plasmid…",
      cls: "molbio-library-search",
    });
    searchInput.setAttribute("aria-label", "Search features across vault");
    const onSearchInput = rafDebounce(() => this.renderResults(searchInput.value.toLowerCase()));
    searchInput.addEventListener("input", onSearchInput);

    // Type filter buttons
    const filterRow = contentEl.createDiv({ cls: "molbio-feature-filter-row" });

    // "All" / Clear filter button — always first in the row, starts active.
    const clearBtn = filterRow.createEl("button", {
      text: "All",
      cls: "molbio-feature-filter-btn is-active",
    });
    clearBtn.setAttribute("aria-pressed", "true");
    const updateTypeButtons = (activeBtn: HTMLButtonElement) => {
      filterRow.querySelectorAll<HTMLButtonElement>(".molbio-feature-filter-btn").forEach((b) => {
        const active = b === activeBtn;
        b.toggleClass("is-active", active);
        b.setAttribute("aria-pressed", String(active));
      });
    };
    clearBtn.addEventListener("click", () => {
      updateTypeButtons(clearBtn);
      this.selectedType = null;
      this.renderResults(searchInput.value.toLowerCase());
    });

    const types = new Set(this.allResults.map((r) => r.feature.type));
    const sortedTypes = [...types].sort();
    for (const t of sortedTypes.slice(0, 10)) {
      const btn = filterRow.createEl("button", {
        text: t,
        cls: "molbio-feature-filter-btn",
      });
      btn.setAttribute("aria-pressed", "false");
      btn.addEventListener("click", () => {
        // Type chip and search query COMPOSE (AND): we do not clobber
        // the search input, we just toggle the type filter. This lets the
        // user search "GFP" then filter to CDS to find all CDS-type GFPs.
        updateTypeButtons(btn);
        this.selectedType = t;
        this.renderResults(searchInput.value.toLowerCase());
      });
    }

    this.resultsEl = contentEl.createDiv({ cls: "molbio-feature-results" });
    this.resultsListEl = this.resultsEl.createDiv({ cls: "molbio-feature-result-list" });
    this.renderResults("");

    // Focus search
    const session = this.captureModalSession();
    this.focusTimer = setTimeout(() => {
      this.focusTimer = null;
      if (this.isModalSessionCurrent(session) && searchInput.isConnected) searchInput.focus();
    }, 50);
  }

  private renderResults(query: string): void {
    this.resultsListEl.empty();
    this.resultsEl.scrollTop = 0;

    let filtered = this.allResults;
    // Compose type filter (exact match on feature.type) with text query.
    if (this.selectedType) {
      filtered = filtered.filter((r) => r.feature.type === this.selectedType);
    }
    if (query) {
      // Use the pre-built lowercase searchKey instead
      // of rebuilding `${name} ${type} ${plasmidName}`.toLowerCase() per row
      // per keystroke. searchKey is exactly that string
      // computed once at index time.
      filtered = filtered.filter((r) => r.searchKey.includes(query));
    }

    const hasFilter = !!(query || this.selectedType);
    this.statsEl.setText(featureSearchStatsText(this.allResults, hasFilter ? filtered.length : null));
    // Announce filter result counts so screen-reader users hear what
    // sighted users see in `statsEl` after each keystroke / chip toggle.
    if (hasFilter) {
      this.announce(`${filtered.length} matches.`);
    }

    const groups = groupVaultFeatureHits(filtered, query);

    if (groups.length === 0) {
      if (!hasFilter && this.vaultPlasmidCount === 0) {
        // Vault is empty — show teaching block instead of "no matches"
        const emptyEl = this.resultsListEl.createDiv({ cls: "molbio-modal-empty-state" });
        emptyEl.createEl("h4", {
          text: "No plasmids in your vault.",
          cls: "molbio-modal-empty-state-title",
        });
        emptyEl.createEl("p", {
          text: "Feature search scans all plasmid notes in your vault. Create a plasmid first by importing a GenBank or FASTA file, or by pasting a sequence directly.",
          cls: "molbio-modal-empty-state-desc",
        });
        const actionsEl = emptyEl.createDiv({ cls: "molbio-modal-empty-state-actions" });
        createActionButton(actionsEl, {
          text: "Create new plasmid…",
          cta: true,
          onClick: () => {
            this.closeNow();
            new CreatePlasmidModal(this.app).open();
          },
        });
      } else {
        this.resultsListEl.createEl("p", {
          text: "No features match your search. Try a shorter query or clear the type filter.",
          cls: "molbio-modal-empty-state-text",
        });
      }
      return;
    }

    for (const group of groups) {
      const details = this.resultsListEl.createEl("details", { cls: "molbio-feature-result-group" });
      const summary = details.createEl("summary", { cls: "molbio-feature-result-group-summary" });
      summary.createSpan({ text: group.name, cls: "molbio-feature-result-name" });
      summary.createSpan({ text: `${group.plasmidCount.toLocaleString()} ${plural(group.plasmidCount, { one: "plasmid", other: "plasmids" })}`, cls: "molbio-feature-result-meta" });
      details.addEventListener("toggle", () => {
        if (!details.open || details.querySelector(".molbio-feature-result-row")) return;
        for (const hit of group.hits) this.appendResultRow(details, hit);
      });
    }
  }

  /** Append one hit when its feature group expands. */
  private appendResultRow(container: HTMLElement, r: SearchResult): HTMLButtonElement {
    const plasmid = this.sharedNames.has(r.plasmidName) ? `${r.plasmidName} (${r.plasmidPath})` : r.plasmidName;
    const row = container.createEl("button", {
      cls: "molbio-feature-result-row",
      attr: {
        type: "button",
        "aria-label": `Open ${plasmid} and select feature ${r.feature.name}`,
      },
    });
    row.title = `Open ${plasmid} and show this feature`;
    row.addEventListener("click", () => void this.openFeature(r));

    const nameEl = row.createSpan({ cls: "molbio-feature-result-name" });
    nameEl.createEl("strong", { text: r.feature.name });
    nameEl.createSpan({
      text: ` (${r.feature.type})`,
      cls: "molbio-feature-result-type",
    });

    const metaEl = row.createSpan({ cls: "molbio-feature-result-meta" });
    const strandStr = r.feature.strand === 1 ? "+" : r.feature.strand === -1 ? "-" : ".";
    metaEl.setText(
      `${r.feature.start}..${r.feature.end} (${strandStr}) | ${plasmid}`,
    );

    return row;
  }

  private async openFeature(r: SearchResult): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(r.plasmidPath);
    if (!(file instanceof TFile)) {
      notify.warn(`File not found: ${r.plasmidPath}`);
      return;
    }
    await openMolecularWorkbenchFile(this.app, file, "sequence");
    // Select in the tab that shows this plasmid, not whichever tab is first.
    const leaf = resolveWorkbenchLeaf(this.app, file.path);
    const view = leaf?.view as { selectFeatureFromExternal?: (filePath: string, featureIndex: number) => boolean } | undefined;
    view?.selectFeatureFromExternal?.(r.plasmidPath, r.featureIndex);
    this.close();
  }
}
