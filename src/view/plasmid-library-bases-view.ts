/**
 * plasmid-library-bases-view.ts — custom Bases view for plasmid notes.
 *
 * Registered with Obsidian's public Bases API (1.10.0+). Renders a dense
 * entity list where each row has a compact plasmid preview,
 * name, length, topology, feature count, and last-updated date.
 *
 * Activation: a `.base` file with `view: { type: "molbio-plasmid-library" }`
 * selects this view from the Bases toolbar. `src/notebook-bases.ts` generates
 * the starter configurations through the Create starter Bases command.
 *
 * Cost discipline: the view only re-parses plasmid blocks when the file's
 * mtime changes. A cached parse stays valid until vault.cachedRead returns
 * fresh content (Obsidian invalidates `mtime` on any modify). The view also
 * listens for `vault.on('modify')` to invalidate by path, which handles
 * same-millisecond rewrites that mtime equality would otherwise miss.
 *
 * The `BasesView` base class is not statically
 * imported or extended at module load time. On Obsidian < 1.10.0 the
 * `BasesView` symbol is undefined, which would make the
 * `class PlasmidLibraryBasesView extends BasesView` declaration throw on
 * module evaluation — before `tryRegisterPlasmidLibraryBasesView` ever
 * got a chance to no-op. We read `BasesView` off the `obsidian`
 * module at registration time and build the class inside the factory.
 * The runtime guard (`if (!BasesViewCtor) return false`) preserves
 * `manifest.json::minAppVersion: "1.4.0"` backward compatibility.
 *
 * Behavior:
 *   - Frontmatter fallback: renders a synthetic thumbnail from
 *     `molbio-length / molbio-topology / molbio-feature-types` when the
 *     note has no ```plasmid``` block.
 *   - All-errors banner: shows an inline help banner above the
 *     list when every visible entry is errored.
 *   - groupBy support: branches on `BasesViewConfig.getGroupBy` /
 *     `data.groupedData` so the Bases toolbar groupBy is honored.
 *   - Aggregated SR live region: one off-screen `role="status"`
 *     region for the whole view; per-chip role=status is dropped.
 *   - Card aria-label includes error context.
 *   - Error chip copy clarifies "Open to fix" intent.
 *   - `vault.on('modify')` cache invalidation.
 *   - Placeholder uses `setIcon` instead of raw char.
 *   - `onunload` bumps `renderToken` to defeat in-flight paints.
 */

import type { App, Plugin, TFile } from "obsidian";
import * as obsidianModule from "obsidian";
import { setIcon } from "obsidian";
import type { Plasmid, Topology } from "../plasmid/types";
import { plasmidFeatureCount } from "../plasmid/display-features";
import { parsePlasmidBlock } from "../plasmid/parse";
import { gcContent } from "../plasmid/bio";
import { renderPlasmidThumbnail } from "../plasmid/thumbnail";
import { formatError } from "../util/notify";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";
import { openMolecularWorkbenchFile } from "./molecular-workbench-navigation";
import { readCloningNoteMetadata } from "../cloning-note-metadata";

export const PLASMID_LIBRARY_BASES_VIEW_TYPE = "molbio-plasmid-library";
export const PLASMID_LIBRARY_EMPTY_FILTER = "No plasmid notes match this filter.";

interface CachedParse {
  mtime: number;
  size: number;
  plasmid: Plasmid | null;
  gc?: number | null;
  /** True when the plasmid was synthesized from frontmatter instead of a
   * real ```plasmid``` block — UI uses this to dim the meta row slightly
   * so users know the thumbnail is an approximation. */
  fromFrontmatter?: boolean;
  error?: string;
}

interface CardModel {
  file: TFile;
  plasmid: Plasmid | null;
  gc?: number | null;
  fromFrontmatter?: boolean;
  error?: string;
}

/** Parsed rows leave out the whole-record GenBank source; frontmatter rows carry stub features. */
function basesRowFeatureCount(model: CardModel): number {
  if (!model.plasmid) return 0;
  return model.fromFrontmatter ? model.plasmid.features.length : plasmidFeatureCount(model.plasmid);
}

/**
 * A row leads with the note's file name, which tells two copies apart
 * (`pUC19` and `pUC19 1`), as the Library table does. The name inside the
 * note follows when it differs.
 */
export function basesRowNames(model: Pick<CardModel, "file" | "plasmid">): { displayName: string; constructName: string | null } {
  const displayName = model.file.basename;
  const constructName = model.plasmid?.name?.trim() ?? "";
  return { displayName, constructName: constructName && constructName.toLowerCase() !== displayName.toLowerCase() ? constructName : null };
}

export function duplicatePlasmidNames(models: readonly CardModel[]): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const model of models) {
    const name = basesRowNames(model).displayName.toLowerCase();
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  return duplicates;
}

/**
 * Build the `PlasmidLibraryBasesView` class against a runtime-provided
 * `BasesViewCtor`. We defer the `class … extends BasesViewCtor` evaluation
 * to call time so the module's top-level cost is constant across Obsidian
 * versions — pre-1.10.0 builds never hit this code path because
 * `tryRegisterPlasmidLibraryBasesView` returns early before the call.
 *
 * The shape of the returned class matches the one Obsidian's Bases API
 * expects (lifecycle hooks + `type` field). The `any` on the controller
 * mirrors the protected base-class constructor signature.
 */
function buildPlasmidLibraryBasesViewClass(BasesViewCtor: any): any {
  return class PlasmidLibraryBasesView extends BasesViewCtor {
    type = PLASMID_LIBRARY_BASES_VIEW_TYPE;

    private root: HTMLElement;
    private srRegionEl: HTMLDivElement | null = null;
    private cache = new Map<string, CachedParse>();
    private renderToken = 0;
    private vaultModifyEventRef: unknown = null;
    private lastSrAnnouncement = "";

    constructor(controller: any, containerEl: HTMLElement) {
      super(controller);
      this.root = containerEl.createDiv({ cls: "molbio-plasmid-library-bases" });

      // Hidden SR live region — one per view, holds the aggregated status
      // message (row count, error count, group summary). Per-chip
      // role=status is omitted to avoid 10x simultaneous announcements.
      this.srRegionEl = this.root.createDiv({ cls: "molbio-seq-sr-region" });
      this.srRegionEl.setAttribute("role", "status");
      this.srRegionEl.setAttribute("aria-live", "polite");
    }

    onload(): void {
      super.onload?.();
      // Cache invalidation hook — invalidates by path on any file modify.
      // mtime equality alone misses same-millisecond writes (rare but real
      // when an MCP / HTTP-bridge programmatic edit lands).
      try {
        this.vaultModifyEventRef = this.app.vault.on("modify", (file: any) => {
          if (file && typeof file.path === "string") {
            this.cache.delete(file.path);
          }
        });
        this.registerEvent?.(this.vaultModifyEventRef as any);
      } catch {
        /* vault hook unavailable — no-op */
      }
    }

    onDataUpdated(): void {
      this.renderToken += 1;
      const myToken = this.renderToken;
      void this.renderAsync(myToken);
    }

    onunload(): void {
      // Defeat any in-flight renderAsync from painting into a torn-down DOM.
      this.renderToken += 1;
      this.cache.clear();
      if (this.vaultModifyEventRef) {
        try {
          this.app.vault.offref(this.vaultModifyEventRef as any);
        } catch {
          /* offref unavailable */
        }
        this.vaultModifyEventRef = null;
      }
      this.root.empty();
      super.onunload?.();
    }

    private async renderAsync(token: number): Promise<void> {
      const entries = this.data.data;

      if (entries.length === 0) {
        this.renderEmptyState();
        this.announce(PLASMID_LIBRARY_EMPTY_FILTER);
        return;
      }

      const models: CardModel[] = [];
      for (const entry of entries) {
        if (token !== this.renderToken) return;
        const file = entry.file;
        if (!file) continue;
        const parsed = await this.parseFor(file);
        models.push({
          file,
          plasmid: parsed.plasmid,
          gc: parsed.gc,
          fromFrontmatter: parsed.fromFrontmatter,
          error: parsed.error,
        });
      }

      if (token !== this.renderToken) return;

      // groupBy support — if the BasesViewConfig groups by some property,
      // render one labeled section per BasesEntryGroup. Otherwise fall
      // back to the flat list path.
      const grouped = this.maybeGetGroupedData();
      if (grouped && grouped.length > 1) {
        this.renderGrouped(grouped, models);
      } else {
        this.renderCards(models, null);
      }
      this.announceRenderSummary(models);
    }

    private maybeGetGroupedData(): { key?: any; entries: any[] }[] | null {
      try {
        const groups = (this.data as any).groupedData as { key?: any; entries: any[] }[] | undefined;
        if (!Array.isArray(groups)) return null;
        // Confirm the user actually configured a groupBy (otherwise Obsidian
        // returns one group with no key, which we'd render flat anyway).
        if (groups.length <= 1) return null;
        return groups;
      } catch {
        return null;
      }
    }

    private async parseFor(file: TFile): Promise<CachedParse> {
      const cached = this.cache.get(file.path);
      if (cached && cached.mtime === file.stat.mtime && cached.size === file.stat.size) return cached;

      let content: string;
      try {
        content = await this.app.vault.cachedRead(file);
      } catch (err) {
        const entry: CachedParse = {
          mtime: file.stat.mtime,
          size: file.stat.size,
          plasmid: null,
          error: `Could not read: ${formatError(err)}`,
        };
        this.cache.set(file.path, entry);
        return entry;
      }

      const block = extractPlasmidBlock(content);
      if (block) {
        const result = parsePlasmidBlock(block);
        if (result.ok) {
          const entry: CachedParse = {
            mtime: file.stat.mtime,
            size: file.stat.size,
            plasmid: result.plasmid,
            gc: result.plasmid.sequence ? gcContent(result.plasmid.sequence) : null,
          };
          this.cache.set(file.path, entry);
          return entry;
        }
        const entry: CachedParse = {
          mtime: file.stat.mtime,
          size: file.stat.size,
          plasmid: null,
          error: result.errors.map((e: { message: string }) => e.message).join("; "),
        };
        this.cache.set(file.path, entry);
        return entry;
      }

      // Frontmatter fallback. Most existing user notes
      // declare `molbio-kind: plasmid` in frontmatter without a ```plasmid```
      // block. Synthesize a stub Plasmid so the row still renders the
      // thumbnail + length + topology, even though we don't have per-feature
      // coordinates.
      const rawFrontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
      const frontmatter = rawFrontmatter ? readCloningNoteMetadata(content, rawFrontmatter) : undefined;
      if (frontmatter) {
        const synth = synthesizePlasmidFromFrontmatter(file.basename, frontmatter);
        if (synth) {
          const entry: CachedParse = {
            mtime: file.stat.mtime,
            size: file.stat.size,
            plasmid: synth,
            gc: typeof frontmatter["molbio-gc"] === "number" ? frontmatter["molbio-gc"]
              : typeof frontmatter["gc-percent"] === "number" ? frontmatter["gc-percent"] : null,
            fromFrontmatter: true,
          };
          this.cache.set(file.path, entry);
          return entry;
        }
      }

      const entry: CachedParse = {
        mtime: file.stat.mtime,
        size: file.stat.size,
        plasmid: null,
        error: "No plasmid block. Open to add one.",
      };
      this.cache.set(file.path, entry);
      return entry;
    }

    private renderEmptyState(): void {
      this.preserveSrRegion();
      const empty = this.root.createDiv({ cls: "molbio-plasmid-library-bases__empty" });
      // The status region announces the same sentence, so assistive tech
      // reads it once.
      empty.createDiv({
        cls: "molbio-plasmid-library-bases__empty-title",
        text: PLASMID_LIBRARY_EMPTY_FILTER,
        attr: { "aria-hidden": "true" },
      });
      empty.createDiv({
        cls: "molbio-plasmid-library-bases__empty-hint",
        text: "Add a plasmid note or change the filter.",
      });
      const cta = empty.createEl("button", {
        cls: "molbio-plasmid-library-bases__empty-cta",
        text: "Create from sample…",
      });
      cta.addEventListener("click", () => {
        // Mirror the prefixed/unprefixed
        // fallback pattern used in sankey-modal / provenance-timeline /
        // connections-center, with a Notice if neither id resolves.
        const commands = (this.app as App & {
          commands?: { executeCommandById?: (id: string) => boolean };
        }).commands;
        if (commands?.executeCommandById?.("molbio:create-plasmid-from-sample")) return;
        if (commands?.executeCommandById?.("create-plasmid-from-sample")) return;
        // Last-resort notice: the command is not registered.
        console.warn("[molbio] create-plasmid-from-sample command not registered");
      });
    }

    private renderAllErrorsBanner(models: CardModel[]): boolean {
      const allErrored = models.length > 0 && models.every((m) => m.error && !m.plasmid);
      if (!allErrored) return false;
      const banner = this.root.createDiv({ cls: "molbio-plasmid-library-bases__banner" });
      banner.createDiv({
        cls: "molbio-plasmid-library-bases__banner-title",
        text: `Every plasmid note in this view (${models.length}) is missing a parseable plasmid map.`,
      });
      banner.createDiv({
        cls: "molbio-plasmid-library-bases__banner-hint",
        text: "Add a ```plasmid``` codeblock with length/topology/features to any note, or use the sample picker to seed a new one.",
      });
      const cta = banner.createEl("button", {
        cls: "molbio-plasmid-library-bases__banner-cta",
        text: "Create from sample…",
      });
      cta.addEventListener("click", () => {
        // Mirror the prefixed/unprefixed
        // fallback pattern used in sankey-modal / provenance-timeline /
        // connections-center, with a Notice if neither id resolves.
        const commands = (this.app as App & {
          commands?: { executeCommandById?: (id: string) => boolean };
        }).commands;
        if (commands?.executeCommandById?.("molbio:create-plasmid-from-sample")) return;
        if (commands?.executeCommandById?.("create-plasmid-from-sample")) return;
        // Last-resort notice: the command is not registered.
        console.warn("[molbio] create-plasmid-from-sample command not registered");
      });
      return true;
    }

    private renderGrouped(
      groups: { key?: any; entries: any[] }[],
      models: CardModel[],
    ): void {
      this.preserveSrRegion();
      this.renderAllErrorsBanner(models); // banner above whatever follows

      const modelByPath = new Map<string, CardModel>();
      for (const m of models) modelByPath.set(m.file.path, m);
      const duplicateNames = duplicatePlasmidNames(models);

      for (const group of groups) {
        const section = this.root.createDiv({ cls: "molbio-plasmid-library-bases__group" });
        const header = section.createDiv({ cls: "molbio-plasmid-library-bases__group-header" });
        header.setText(groupKeyLabel(group.key));

        const list = this.renderListShell(section, `Plasmids in ${groupKeyLabel(group.key)}`);
        for (const entry of group.entries) {
          const file = entry?.file as TFile | undefined;
          if (!file) continue;
          const model = modelByPath.get(file.path);
          if (!model) continue;
          this.renderRow(list, model, duplicateNames);
        }
      }
    }

    private renderCards(models: CardModel[], _group: any): void {
      this.preserveSrRegion();
      this.renderAllErrorsBanner(models);
      const list = this.renderListShell(this.root, "Plasmid library");
      const duplicateNames = duplicatePlasmidNames(models);
      for (const model of models) {
        this.renderRow(list, model, duplicateNames);
      }
    }

    private renderListShell(parent: HTMLElement, label: string): HTMLElement {
      const list = parent.createDiv({
        cls: "molbio-plasmid-library-bases__list",
        attr: { "aria-label": label },
      });
      const header = list.createDiv({
        cls: "molbio-plasmid-library-bases__list-header",
        attr: { "aria-hidden": "true" },
      });
      header.createSpan({ cls: "molbio-plasmid-library-bases__head-cell molbio-plasmid-library-bases__head-cell--name", text: "Plasmid" });
      header.createSpan({ cls: "molbio-plasmid-library-bases__head-cell", text: "Length" });
      header.createSpan({ cls: "molbio-plasmid-library-bases__head-cell", text: "GC%" });
      header.createSpan({ cls: "molbio-plasmid-library-bases__head-cell", text: "Topology" });
      header.createSpan({ cls: "molbio-plasmid-library-bases__head-cell", text: "Features" });
      header.createSpan({ cls: "molbio-plasmid-library-bases__head-cell", text: "Updated" });
      header.createSpan({ cls: "molbio-plasmid-library-bases__head-cell molbio-plasmid-library-bases__head-cell--action", text: "" });
      return list;
    }

    private renderRow(list: HTMLElement, model: CardModel, duplicateNames: ReadonlySet<string>): void {
      const row = list.createEl("button", {
        cls: "molbio-plasmid-library-bases__row",
        attr: { type: "button" },
      });
      if (model.error && !model.plasmid) {
        row.classList.add("molbio-plasmid-library-bases__row--errored");
      } else if (model.fromFrontmatter) {
        row.classList.add("molbio-plasmid-library-bases__row--frontmatter-only");
      }
      // Include plasmid metadata in the row
      // aria-label so SR users tabbing the list hear "Open pET28a-GFP, 5963 bp,
      // circular, 12 features" rather than just the basename.
      const noSequence = Boolean(model.plasmid && !model.plasmid.sequence);
      const ariaSuffix = model.error
        ? ` — open to add a plasmid block`
        : model.fromFrontmatter
        ? ` (frontmatter-only preview)`
        : "";
      const ariaSummary = model.plasmid
        ? `, ${model.plasmid.length.toLocaleString()} base pairs, ${model.plasmid.topology}, ${basesRowFeatureCount(model)} ${basesRowFeatureCount(model) === 1 ? "feature" : "features"}`
        : "";
      const { displayName, constructName } = basesRowNames(model);
      const folder = model.file.path.includes("/")
        ? model.file.path.slice(0, model.file.path.lastIndexOf("/")) : "Vault root";
      row.setAttribute("aria-label", `Open ${displayName}${duplicateNames.has(displayName.toLowerCase()) ? ` in ${folder}` : ""}${ariaSummary}${noSequence ? ", No sequence" : ""}${ariaSuffix}`);
      row.addEventListener("click", (evt) => {
        const mod = (evt as MouseEvent).metaKey || (evt as MouseEvent).ctrlKey;
        void openMolecularWorkbenchFile(this.app, model.file, "sequence", undefined, mod);
      });

      const nameCell = row.createDiv({ cls: "molbio-plasmid-library-bases__entity" });
      const thumbWrap = nameCell.createDiv({ cls: "molbio-plasmid-library-bases__thumb" });
      if (model.plasmid) {
        const svg = thumbWrap.createSvg("svg");
        renderPlasmidThumbnail(svg, model.plasmid, { size: 24 });
      } else {
        const placeholder = thumbWrap.createDiv({ cls: "molbio-plasmid-library-bases__thumb-placeholder" });
        placeholder.setAttribute(
          "aria-label",
          model.error ? `Cannot render: ${model.error}` : "Cannot render",
        );
        setIcon(placeholder, "file-question");
      }

      const identity = nameCell.createDiv({ cls: "molbio-plasmid-library-bases__identity" });
      identity.createDiv({
        cls: "molbio-plasmid-library-bases__name",
        text: displayName,
      });
      if (constructName) {
        identity.createDiv({ cls: "molbio-plasmid-library-bases__folder", text: constructName });
      }
      if (duplicateNames.has(displayName.toLowerCase())) {
        identity.createDiv({ cls: "molbio-plasmid-library-bases__folder", text: folder });
      }

      if (noSequence) identity.createSpan({ text: "No sequence", cls: "molbio-no-sequence-label" });

      if (model.plasmid) {
        row.createDiv({
          cls: "molbio-plasmid-library-bases__cell molbio-plasmid-library-bases__length",
          text: `${model.plasmid.length.toLocaleString()} bp`,
        });
        row.createDiv({
          cls: "molbio-plasmid-library-bases__cell molbio-plasmid-library-bases__gc",
          text: model.gc == null ? "—" : `${model.gc.toFixed(1)}%`,
        });
        row.createDiv({
          cls: "molbio-plasmid-library-bases__cell molbio-plasmid-library-bases__topo",
          text: capitalize(model.plasmid.topology),
        });
        const featureCell = row.createDiv({ cls: "molbio-plasmid-library-bases__cell molbio-plasmid-library-bases__features" });
        const n = basesRowFeatureCount(model);
        if (!model.fromFrontmatter || model.plasmid.features.length > 0) {
          featureCell.setText(`${n} ${n === 1 ? "feature" : "features"}` + (model.plasmid.multipart?.features.length ? ` · ${model.plasmid.multipart.features.length} multipart` : ""));
        } else {
          featureCell.setText("not listed");
        }
        // Frontmatter-only rows show a visible "Frontmatter" chip in the meta
        // row: a faint background tint is a color-only signal that disappears in
        // high-contrast and monotone themes. SR users already hear
        // "frontmatter-only preview" via the row's aria-label.
        if (model.fromFrontmatter) {
          identity.createDiv({
            cls: "molbio-plasmid-library-bases__fm-chip",
            text: "frontmatter",
            attr: {
              "aria-label": "Approximated from note frontmatter with no plasmid block.",
            },
          });
        }
        row.createDiv({
          cls: "molbio-plasmid-library-bases__cell molbio-plasmid-library-bases__updated",
          text: formatUpdated(model.file.stat.mtime),
        });
      } else {
        row.createDiv({ cls: "molbio-plasmid-library-bases__cell", text: "-" });
        row.createDiv({ cls: "molbio-plasmid-library-bases__cell", text: "-" });
        row.createDiv({ cls: "molbio-plasmid-library-bases__cell", text: "-" });
        row.createDiv({
          cls: "molbio-plasmid-library-bases__cell molbio-plasmid-library-bases__error",
          text: model.error ?? "Could not parse",
        });
        row.createDiv({
          cls: "molbio-plasmid-library-bases__cell molbio-plasmid-library-bases__updated",
          text: formatUpdated(model.file.stat.mtime),
        });
      }
      const openIcon = row.createSpan({ cls: "molbio-plasmid-library-bases__open-icon" });
      setIcon(openIcon, "chevron-right");
    }

    private preserveSrRegion(): void {
      // empty() the root but keep the SR region intact (re-mount it).
      this.root.empty();
      if (this.srRegionEl) {
        this.root.appendChild(this.srRegionEl);
      }
    }

    private announceRenderSummary(models: CardModel[]): void {
      const total = models.length;
      const errored = models.filter((m) => m.error && !m.plasmid).length;
      const fm = models.filter((m) => m.fromFrontmatter).length;
      const parts: string[] = [];
      parts.push(`Plasmid library: ${total} ${total === 1 ? "note" : "notes"}`);
      if (errored > 0) parts.push(`${errored} unparseable`);
      if (fm > 0) parts.push(`${fm} from frontmatter`);
      this.announce(parts.join(", ") + ".");
    }

    private announce(message: string): void {
      if (!this.srRegionEl) return;
      if (this.lastSrAnnouncement === message) return;
      this.lastSrAnnouncement = message;
      this.srRegionEl.setText(message);
    }
  };
}

/**
 * Extract the first ```plasmid …``` code block body, or null.
 */
function extractPlasmidBlock(content: string): string | null {
  try {
    return extractPlasmidBlockBody(content);
  } catch {
    return null;
  }
}

function capitalize(s: string): string {
  return s.length ? s[0].toUpperCase() + s.slice(1) : s;
}

function formatUpdated(mtime: number): string {
  const date = new Date(mtime);
  if (!Number.isFinite(date.getTime())) return "-";
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(date);
}

function groupKeyLabel(key: unknown): string {
  if (key == null) return "Ungrouped";
  if (typeof key === "string") return key || "Ungrouped";
  if (typeof key === "number" || typeof key === "boolean") return String(key);
  // Bases wraps values; try common shapes.
  if (typeof key === "object" && key !== null) {
    const anyKey = key as { value?: unknown; raw?: unknown };
    if (anyKey.value != null) return String(anyKey.value);
    if (anyKey.raw != null) return String(anyKey.raw);
  }
  return String(key);
}

/**
 * Build a synthetic Plasmid from note frontmatter when
 * the note has no ```plasmid``` codeblock. Lets every plasmid note in the
 * Bases view render a thumbnail (backbone + per-type colored arcs).
 *
 * The synthesized Plasmid is NOT a faithful sequence; only the thumbnail's
 * outline + per-type colors are meaningful. The full parsed Plasmid block
 * is still needed for the dedicated Plasmid view.
 */
export function synthesizePlasmidFromFrontmatter(
  basename: string,
  fm: Record<string, unknown>,
): Plasmid | null {
  const length = readNumber(fm["molbio-length"]) ?? readNumber(fm["length"]);
  if (length == null || length <= 0) return null;

  const rawTopo = readString(fm["molbio-topology"]) ?? readString(fm["topology"]);
  const topology: Topology = rawTopo === "linear" ? "linear" : "circular";

  const types = readStringArray(fm["molbio-feature-types"]);
  const featureCount = readNumber(fm["molbio-feature-count"]) ?? readNumber(fm["molbio-features"])
    ?? readNumber(fm["feature-count"]) ?? types.length;

  const features = [] as Plasmid["features"];
  // Synthesize one stub feature per declared type, distributed evenly
  // around the backbone, each ~70% of its slot wide for visible gaps.
  const n = Math.max(0, Math.min(types.length, featureCount));
  if (n > 0) {
    const span = Math.floor(length / n);
    for (let i = 0; i < n; i++) {
      const sliceStart = i * span + 1;
      const sliceEnd = sliceStart + Math.max(1, Math.floor(span * 0.7));
      features.push({
        name: types[i],
        start: Math.max(1, Math.min(length, sliceStart)),
        end: Math.max(1, Math.min(length, sliceEnd)),
        strand: 1,
        type: types[i],
      });
    }
  }

  const displayName = readString(fm["molbio-id"]) ?? basename;
  return {
    name: displayName,
    length,
    topology,
    features,
  };
}

function readNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function readString(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  return null;
}

function readStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string" && v.length > 0);
  if (typeof value === "string" && value.length > 0) return [value];
  return [];
}

/**
 * Register the Plasmid Library view with Obsidian if the runtime supports
 * `registerBasesView` (Obsidian 1.10.0+). Returns true on success.
 *
 * Safe to call on older Obsidian builds — silently no-ops. This function is
 * the ONLY place where `BasesView` is resolved off the `obsidian` module. The
 * class definition is built lazily via
 * `buildPlasmidLibraryBasesViewClass(BasesViewCtor)`, so loading this
 * module on Obsidian < 1.10.0 (where `BasesView` is undefined) does NOT
 * throw — it simply returns false and the plugin continues without the
 * Bases-backed plasmid library view.
 */
export function tryRegisterPlasmidLibraryBasesView(plugin: Plugin): boolean {
  // BasesView is read off the module namespace when this runs, not named in
  // an import, so a host without Bases support yields undefined instead of an
  // error at load.
  const BasesViewCtor: any = (obsidianModule as { BasesView?: unknown }).BasesView;
  if (!BasesViewCtor) return false;

  const register = (plugin as Plugin & {
    registerBasesView?: (id: string, reg: unknown) => boolean;
  }).registerBasesView;
  if (typeof register !== "function") return false;

  let PlasmidLibraryBasesViewClass: any;
  try {
    PlasmidLibraryBasesViewClass = buildPlasmidLibraryBasesViewClass(BasesViewCtor);
  } catch (err) {
    console.warn("[molbio] BasesView subclass construction failed:", err);
    return false;
  }

  try {
    return register.call(plugin, PLASMID_LIBRARY_BASES_VIEW_TYPE, {
      name: "Plasmid library",
      icon: "circle-dot",
      factory: (controller: any, containerEl: HTMLElement) =>
        new PlasmidLibraryBasesViewClass(controller, containerEl),
    });
  } catch (err) {
    console.warn("[molbio] registerBasesView failed:", err);
    return false;
  }
}
