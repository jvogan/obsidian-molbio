/**
 * A plasmid note embedded in another note (`![[pUC19]]` in a write-up) reads
 * as a figure: the map, the name, the length and a caption line, with a way
 * to open the full editor. The plasmid note itself keeps its full inline map
 * and sequence view.
 */
import type { App, EventRef, Events, TFile } from "obsidian";
import type { Plasmid } from "../plasmid/types";
import { MOLBIO_PALETTE_CHANGE_EVENT } from "../molbio-theme";
import { computeLayout } from "../plasmid/layout";
import { renderPlasmid } from "../plasmid/render";
import { renderLinearRestrictionMap } from "../plasmid/linear-map-render";
import { displayFeatureCount } from "../plasmid/display-features";
import { activeMultipartFeatures } from "../plasmid/multipart";
import { markMultipartMapPartsReadOnly, projectMultipartMapParts } from "../plasmid/multipart-display";
import { applyInlineMapInk } from "./svg-export-style";

/** Drawing size of the circular figure map; CSS scales it to the figure width. */
const FIGURE_MAP_SIZE = 320;
const FILE_PREVIEW_MAX_PARTS = 100;

const EMBED_SELECTOR = ".internal-embed, .markdown-embed";

/**
 * True when a code block is rendering inside another note's embed of its
 * note. `el` may still be detached when a processor runs; the post-processor
 * context's container (untyped in the API) is attached to the embed by then,
 * so check both.
 */
export function isEmbeddedBlock(el: Element, ctx?: object | null): boolean {
  return !!embedOf(el, ctx);
}

/** The embed a code block renders in (see isEmbeddedBlock), or null. */
export function embedOf(el: Element, ctx?: object | null): Element | null {
  const container = (ctx as { containerEl?: { closest?: (selector: string) => Element | null } } | null | undefined)?.containerEl;
  return el.closest(EMBED_SELECTOR) ?? (typeof container?.closest === "function" ? container.closest(EMBED_SELECTOR) : null);
}

/** On an embed that shows only its figure (see styles.css). */
const FIGURE_ONLY_CLASS = "molbio-plasmid-figure-embed";

/** The note whose view holds `el`, or null: a hover preview or a print render has no view. */
function hostNoteOf(app: App, el: Element): TFile | null {
  let note: TFile | null = null;
  app.workspace.iterateAllLeaves((leaf) => {
    const file = (leaf.view as { file?: TFile | null }).file;
    if (!note && file && leaf.view.containerEl.contains(el)) note = file;
  });
  return note;
}

/**
 * In a notebook entry (a note with `molbio-research-kind`), an embedded plasmid
 * note shows only its figure: the stylesheet hides the note's title, text and
 * review list. Every other host keeps the whole embed. Returns whether it
 * marked the embed.
 */
export function markEntryFigureEmbed(app: App, embed: Element): boolean {
  const note = hostNoteOf(app, embed);
  if (!note || !app.metadataCache.getFileCache(note)?.frontmatter?.["molbio-research-kind"]) return false;
  embed.classList.add(FIGURE_ONLY_CLASS);
  return true;
}

/** Air kept between what the map draws and its card's edge, in map units. */
const MAP_AIR = 6;

/**
 * The layout sizes the map's box from the ring and the feature names, not the
 * ring numbers, so a number such as "2,000" can cross the box and the card cuts
 * it. Returns the viewBox grown evenly on each side (the ring stays centred)
 * until `content` plus `MAP_AIR` is inside, or null when it already is.
 */
export function viewBoxHolding(view: { x: number; y: number; width: number; height: number }, content: { x: number; y: number; width: number; height: number }): string | null {
  const growX = Math.max(0, view.x - (content.x - MAP_AIR), content.x + content.width + MAP_AIR - (view.x + view.width));
  const growY = Math.max(0, view.y - (content.y - MAP_AIR), content.y + content.height + MAP_AIR - (view.y + view.height));
  if (growX < 0.5 && growY < 0.5) return null;
  return `${view.x - growX} ${view.y - growY} ${view.width + 2 * growX} ${view.height + 2 * growY}`;
}

/** Give the drawn map the box it is painted in: see viewBoxHolding. Needs the map on screen. */
function fitFigureMap(svg: SVGSVGElement | null): void {
  if (!svg || typeof svg.getBBox !== "function") return;
  const [x, y, width, height] = (svg.getAttribute("viewBox") ?? "").split(/[\s,]+/).map(Number);
  if (!(width > 0 && height > 0)) return;
  const grown = viewBoxHolding({ x, y, width, height }, svg.getBBox());
  if (grown) svg.setAttribute("viewBox", grown);
}

const FIGURE_MAP_SVG_SELECTOR = "svg.molbio-plasmid-svg, svg.molbio-linear-rmap-svg";

function refreshFigureMapInk(figureHost: Element): void {
  if (!figureHost.isConnected) return;
  figureHost.querySelectorAll<SVGSVGElement>(FIGURE_MAP_SVG_SELECTOR).forEach((svg) => {
    applyInlineMapInk(svg);
  });
}

/**
 * Mark the embed once it is on screen: an embed renders detached, so its host
 * note is unknown until it first has a size, and that size arrives before the
 * frame is painted. Every embed's map is then fitted to its numbers, whether
 * or not the embed is marked as an entry's figure. Also keeps inline label ink
 * synchronized with theme and palette changes until cleanup runs. Returns the cleanup.
 */
export function watchEntryFigureEmbed(app: App, figureHost: Element, embed: Element): () => void {
  const cleanups: Array<() => void> = [];
  if (typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver(() => {
      observer.disconnect();
      markEntryFigureEmbed(app, embed);
      fitFigureMap(figureHost.querySelector<SVGSVGElement>("svg.molbio-plasmid-svg"));
      refreshFigureMapInk(figureHost);
    });
    observer.observe(figureHost);
    cleanups.push(() => observer.disconnect());
  }
  const workspace = app?.workspace as (Events & {
    on?: (name: string, callback: () => void) => EventRef;
    offref?: (ref: EventRef) => void;
  }) | undefined;
  if (typeof workspace?.on === "function" && typeof workspace?.offref === "function") {
    const onThemeChange = (): void => {
      refreshFigureMapInk(figureHost);
    };
    const cssRef = workspace.on("css-change", onThemeChange);
    const paletteRef = workspace.on(MOLBIO_PALETTE_CHANGE_EVENT, onThemeChange);
    let detached = false;
    cleanups.push(() => {
      if (detached) return;
      detached = true;
      workspace.offref?.(cssRef);
      workspace.offref?.(paletteRef);
    });
  }
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}

/** The caption line under the figure: length, topology and feature count. */
export function plasmidFigureCaption(plasmid: Plasmid): string {
  const features = displayFeatureCount(plasmid.features, plasmid.length, plasmid.topology);
  return `${plasmid.length.toLocaleString()} bp · ${plasmid.topology} · ${features} feature${features === 1 ? "" : "s"}`;
}

function drawFigureMap(map: HTMLElement, plasmid: Plasmid, filePreview: boolean): void {
  if (plasmid.topology === "linear") {
    map.addClass("is-linear");
    renderLinearRestrictionMap(map, {
      plasmid, enzymes: [], sites: [], width: 480,
      featureIdForIndex: filePreview && plasmid.multipart ? (feature, index) => feature.id ?? String(index) : undefined,
    });
  } else {
    // Synchronous and cutter-free: a figure is read, not scanned, and a print
    // snapshot must not wait on a worker.
    const layout = computeLayout(plasmid, { drawingSize: FIGURE_MAP_SIZE, restrictionMode: "none" });
    const svg = renderPlasmid(map, layout, { screenText: !filePreview });
    applyInlineMapInk(svg);
    if (filePreview && svg.isConnected) fitFigureMap(svg);
  }
}

/** Keep the file preview bounded even when a single annotation has many parts. */
export function renderReadOnlyPlasmidMap(map: HTMLElement, plasmid: Plasmid): void {
  let parts = displayFeatureCount(plasmid.features, plasmid.length, plasmid.topology);
  for (const record of activeMultipartFeatures(plasmid)) {
    parts += record.parts.length;
    if (parts > FILE_PREVIEW_MAX_PARTS) break;
  }
  if (parts > FILE_PREVIEW_MAX_PARTS) {
    drawFigureMap(map, { ...plasmid, features: [], multipart: undefined, sequence: undefined }, true);
    map.createEl("p", {
      text: `This record has more than ${FILE_PREVIEW_MAX_PARTS} features, so the preview shows the backbone only. Open the plasmid note to see them.`,
    });
    return;
  }
  const projected = projectMultipartMapParts(plasmid);
  drawFigureMap(map, projected, true);
  if (projected !== plasmid) markMultipartMapPartsReadOnly(map, projected);
}

/**
 * Replace `host`'s content with the figure and return the `<figure>`. `onOpen`
 * opens the plasmid's full editor; a render-only context omits it.
 */
export function renderPlasmidEmbedFigure(host: HTMLElement, plasmid: Plasmid, onOpen?: () => void): HTMLElement {
  host.empty();
  host.addClass("molbio-plasmid-figure-host");
  const figure = host.createEl("figure", { cls: "molbio-plasmid-figure" });
  // The embed observer fits its labels once the host has its painted size.
  drawFigureMap(figure.createDiv({ cls: "molbio-plasmid-figure-map" }), plasmid, false);
  const caption = figure.createEl("figcaption", { cls: "molbio-plasmid-figure-caption" });
  caption.createEl("strong", { cls: "molbio-plasmid-figure-name", text: plasmid.name });
  caption.createSpan({ cls: "molbio-plasmid-figure-meta", text: plasmidFigureCaption(plasmid) });
  if (onOpen) {
    caption.createEl("button", {
      cls: "molbio-plasmid-figure-open",
      text: "Open",
      attr: { type: "button", "aria-label": `Open ${plasmid.name} in the workbench` },
    }).addEventListener("click", onOpen);
  }
  return figure;
}
