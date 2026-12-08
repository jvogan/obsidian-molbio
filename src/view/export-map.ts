import { writeWithPrivateOwnership, prepareStandaloneExport, standaloneReportPath, STANDALONE_PRIVATE_OMISSION, type StandaloneExportPrivacy } from "../standalone-export-privacy";
import { MULTIPART_OMISSION } from "../plasmid/multipart-guard";
import { projectMultipartMapParts, markMultipartMapPartsReadOnly } from "../plasmid/multipart-display";
import { isWholeRecordSourceFeature } from "../plasmid/display-features";
/**
 * export-map.ts — Pure async function that renders a plasmid's circular SVG
 * map off-screen and saves it as a PNG image in the Obsidian vault.
 *
 * The SVG is rendered at 1× scale (DEFAULT_VIEWPORT) into a temporary
 * off-screen container, then serialized and drawn onto a 2× retina Canvas
 * for sharp output. Computed styles are inlined on the cloned SVG so that
 * CSS variables resolve correctly in the standalone image.
 *
 * Usage (called from ExportMapModal or directly as a quick command):
 *
 *   const path = await exportMapAsPng(app, plasmid);
 *   // path is something like "attachments/pUC19-map.png"
 */

import { App, TFile } from "obsidian";
import { workbenchCircularFitPlan } from "./molecular-workbench-circular";
import { notify } from "../util/notify";
import { canonicalizeSvgExportIds } from "../util/svg-accessible-label";
import { wrapGraphemes } from "../util/graphemes";
import { computeLayout, withPortableMapLabels, withPortablePrimerLabels, WORKBENCH_FULL_MAP_RING_FRACTION } from "../plasmid/layout";
import { renderPlasmid } from "../plasmid/render";
import { DEFAULT_VIEWPORT } from "../plasmid/types";
import type { Plasmid } from "../plasmid/types";
import type { MapPrimerSite } from "../plasmid/primer-binding-scan";
import { findUnusedVaultPath, sanitizeVaultSegment } from "../vault-names";
import { buildPortableLinearRestrictionMapSvg } from "../plasmid/linear-map-render";
import type { Enzyme, RestrictionSite } from "../plasmid/restrict";
import type { ExportWarning, MapExportOptionModel } from "./export-options";
import { appendUnnamedNamesNote, planUnnamedNamesNote, unnamedMapNoteLines } from "./export-unnamed-names";
import {
  applyMapExportTheme,
  inlineSvgComputedStyles,
  type SvgExportBackground,
} from "./svg-export-style";

export type MapRenderExportOptions = Partial<Pick<
  MapExportOptionModel,
  "background" | "fileName" | "format" | "includeFeatureLabels" | "includeRestrictionLabels" | "scale" | "width" | "height" | "folder"
>> & MapPrimerExportSource & {
  destinationPath?: string;
  sourcePath?: string;
  /**
   * Draw the whole-record "source" arc a GenBank record carries. Off by
   * default, as on the live map (a full-circle arc with an arrowhead at base 1
   * reads as a feature); a caller whose map shows it passes true.
   */
  showSourceFeature?: boolean;
  /** Export the linear restriction map with these cuts instead of the circular map. */
  linear?: LinearMapExportSource;
};

/** The initiating view's scientific overlays, captured before export takes focus. */
export interface MapPrimerExportSource {
  /** Circular cuts captured from the same map as the library primer sites. */
  circular?: LinearMapExportSource;
  primerSites?: readonly MapPrimerSite[];
  includePrimers?: boolean;
}

/** The cuts a linear map export draws: the same enzymes the Map tab shows. */
export interface LinearMapExportSource {
  enzymes: Enzyme[];
  sites: RestrictionSite[];
  showSourceFeature?: boolean;
}

/** Wide enough that the default enzyme set is named without a fan overflow. */
export const LINEAR_MAP_EXPORT_WIDTH = 1200;

/** Shared by circular SVG, PNG and the PNG dialog's preview. */
export function buildCircularMapExportLayout(plasmid: Plasmid, options: MapRenderExportOptions = {}) {
  const primerSites = options.includePrimers === false ? [] : options.primerSites;
  // Keep the portable frame and every name it already placed. Fit supplies
  // additional names only where the remaining margin can accommodate them.
  // A nameless map needs no label budget; preserve its existing artwork.
  const hasNames = plasmid.features.length > 0 || (primerSites?.length ?? 0) > 0 || (options.circular?.sites.length ?? 0) > 0;
  const fit = options.circular && hasNames ? workbenchCircularFitPlan(options.width ?? 640, options.height ?? 640) : null;
  const layoutOptions = {
    ...(fit ? {
      width: fit.layoutSize, height: fit.layoutSize, ringThickness: 12,
      ringRadiusFraction: fit.layoutSize < 420 ? 0.4 : WORKBENCH_FULL_MAP_RING_FRACTION,
      squareExtents: false, labelFrame: fit.labelFrame, labelScale: fit.labelScale,
      completeCircularLabels: true, showAllEnzymeLabels: true,
    } : { ringRadiusFraction: WORKBENCH_FULL_MAP_RING_FRACTION }),
    viewport: DEFAULT_VIEWPORT,
    showSourceFeature: (options.circular?.showSourceFeature ?? options.showSourceFeature) === true,
    ...(options.circular ? {
      restrictionMode: "all" as const,
      restrictionEnzymes: options.circular.enzymes,
      precomputedRestrictionSites: options.circular.sites,
      labelRestrictionEnzymes: options.circular.enzymes,
    } : {}),
    primerSites,
    drawingSize: fit ? Infinity : Math.min(options.width ?? Infinity, options.height ?? Infinity),
  };
  const layout = computeLayout(projectMultipartMapParts(plasmid), layoutOptions);
  if (!fit) return withPortablePrimerLabels(layout);
  const portable = computeLayout(projectMultipartMapParts(plasmid), {
    ...layoutOptions, width: 640, height: 640, ringThickness: 16, squareExtents: true,
    ringRadiusFraction: WORKBENCH_FULL_MAP_RING_FRACTION,
    labelFrame: undefined, labelScale: 1, completeCircularLabels: false, showAllEnzymeLabels: false,
    drawingSize: Math.min(options.width ?? Infinity, options.height ?? Infinity),
  });
  const fitFeatures = new Set(layout.labels.map(label => label.featureId));
  const fitSites = new Set(layout.enzymeLabels.flatMap(label => label.memberRestrictIds ?? (label.restrictId ? [label.restrictId] : [])));
  if (portable.labels.every(label => fitFeatures.has(label.featureId))
    && portable.enzymeLabels.every(label => (label.memberRestrictIds ?? (label.restrictId ? [label.restrictId] : [])).every(id => fitSites.has(id)))) return layout;
  return withPortableMapLabels(portable, layout);
}

/**
 * The linear map in its portable form: inline styles, dark text for a white
 * or transparent page, the same builder the Map tab and "Copy as SVG" use.
 */
export function buildLinearMapExportSvg(
  plasmid: Plasmid,
  linear: LinearMapExportSource,
  options: Pick<MapRenderExportOptions, "background" | "includeFeatureLabels" | "includeRestrictionLabels" | "width" | "primerSites" | "includePrimers"> = {},
): SVGSVGElement {
  plasmid = projectMultipartMapParts(plasmid);
  const svg = buildPortableLinearRestrictionMapSvg({
    plasmid,
    featureIdForIndex: feature => feature.id ?? "",
    enzymes: linear.enzymes,
    sites: linear.sites,
    width: Math.max(320, Math.round(options.width ?? LINEAR_MAP_EXPORT_WIDTH)),
    showFragmentLengths: false,
    showSourceFeature: linear.showSourceFeature === true,
    includeRestrictionLabels: options.includeRestrictionLabels,
    primerSites: options.includePrimers === false ? [] : options.primerSites,
  });
  // The portable linear builder predates the primer track. Supply its paint
  // here as well as its geometry, without relying on the plugin stylesheet.
  const primerColor = typeof getComputedStyle === "function"
    ? getComputedStyle(document.body).getPropertyValue("--molbio-color-primer_bind").trim() : "";
  svg.querySelectorAll(".molbio-map-primer-arrow").forEach((el) => {
    el.setAttribute("fill", primerColor || "#7cb342");
    el.setAttribute("stroke", "none");
  });
  svg.querySelectorAll(".molbio-map-primer-label").forEach((el) => {
    el.setAttribute("fill", "#222222");
    el.setAttribute("font-size", "11px");
    el.setAttribute("font-family", "sans-serif");
    el.setAttribute("font-weight", "500");
  });
  const unnamedPrimers = Array.from(svg.querySelectorAll("[data-primer-name]"))
    .filter((el) => el.hasAttribute("data-primer-name-truncated") || !el.querySelector(".molbio-map-primer-label"))
    .map((el) => el.getAttribute("data-primer-name")!);
  const fullFeatureNames = new Set(Array.from(svg.querySelectorAll("text[data-feature-key][data-full-label]"))
    .filter(el => el.textContent === el.getAttribute("data-full-label"))
    .map(el => Number(el.getAttribute("data-feature-key"))));
  const unnamedFeatures = options.includeFeatureLabels === false ? [] : plasmid.features
    .filter((feature, index) => !fullFeatureNames.has(index)
      && (linear.showSourceFeature === true || !isWholeRecordSourceFeature(feature, plasmid.length, plasmid.topology)))
    .map(feature => feature.name);
  if (unnamedPrimers.length > 0 || unnamedFeatures.length > 0) {
    const width = Number(svg.getAttribute("width"));
    const height = Number(svg.getAttribute("height"));
    // Hard-wrap unbroken names too; a full-name note must not repeat the
    // clipping that made the arrow label require disclosure in the first place.
    const lines: string[] = [];
    const paragraphs = [
      ...unnamedMapNoteLines("feature", "not named in full", unnamedFeatures.length, unnamedFeatures, Infinity, Infinity),
      ...unnamedMapNoteLines("primer", "not named", unnamedPrimers.length, unnamedPrimers, Infinity, Infinity),
    ];
    for (const paragraph of paragraphs) {
      lines.push(...wrapGraphemes(paragraph, width - 24, 12, "… [shortened]"));
    }
    const expandedHeight = height + 12 + lines.length * 15;
    appendUnnamedNamesNote(svg, {
      lines, x: 12, firstBaseline: height + 12,
      ...(lines.some((line) => line.includes("… [shortened]")) ? { description: [...unnamedFeatures, ...unnamedPrimers].join("\n") } : {}),
      extents: { minX: 0, minY: 0, width, height: expandedHeight },
    }, svg.querySelector(".molbio-map-primer-label"));
    svg.setAttribute("height", String(expandedHeight));
    svg.setAttribute("viewBox", `0 0 ${width} ${expandedHeight}`);
    svg.querySelector("[data-export-background]")?.setAttribute("height", String(expandedHeight));
  }
  if (options.background === "transparent") svg.querySelector("[data-export-background]")?.remove();
  applyMapExportLayerOptions(svg, options);
  markMultipartMapPartsReadOnly(svg, plasmid);
  return svg;
}

/** Grow the image for its legend without changing the map's painted scale. */
function circularExportHeight(
  layout: { extents: { width: number; height: number } },
  extents: { width: number; height: number },
  options: MapRenderExportOptions,
): number {
  const mapHeight = options.height ?? layout.extents.height;
  const scale = Math.min((options.width ?? extents.width) / extents.width, mapHeight / layout.extents.height);
  return Math.max(64, Math.ceil(mapHeight + (extents.height - layout.extents.height) * scale));
}

/**
 * Render and save a plasmid map as a PNG file in the vault.
 *
 * @param app      - The Obsidian App instance.
 * @param plasmid  - The parsed Plasmid to render.
 * @param fileName - Optional filename override (default: "{name}-map.png").
 * @returns The vault-relative path of the newly created PNG file.
 */
export async function exportMapAsPng(
  app: App,
  plasmid: Plasmid,
  fileName?: string,
  options: MapRenderExportOptions = {},
  reviewedPrivacy?: StandaloneExportPrivacy,
  beforeWrite?: (path?: string) => Promise<void>,
  onOwnerWritten?: (file: TFile) => void,
): Promise<string> {
  options = { ...options, fileName: fileName ?? options.fileName };
  let privacy: StandaloneExportPrivacy;
  ({ plasmid, options, privacy } = await prepareMapExport(app, plasmid, options, reviewedPrivacy));
  if (options.linear) return exportLinearMapAsPng(app, plasmid, options.linear, options, privacy, onOwnerWritten);
  const destPath = mapExportPath(app, plasmid, options, privacy, "png");
  const owner = { privacy, sourcePaths: options.sourcePath ? [options.sourcePath] : [],
    reportPath: privacy.isPrivate ? standaloneReportPath(app, destPath) : undefined };
  await beforeWrite?.(owner.reportPath);
  // 1. Compute layout at default (1×) viewport.
  const layout = buildCircularMapExportLayout(plasmid, options);

  // 2. Create a temporary off-screen container and render the SVG into it.
  //    We must append to document.body so that getComputedStyle() can resolve
  //    CSS custom properties from the active stylesheet cascade.
  const container = document.createElement("div");
  container.classList.add("molbio-offscreen-render-host");
  document.body.appendChild(container);

  try {
    renderPlasmid(container, layout, { viewport: DEFAULT_VIEWPORT });
    applyMapExportTheme(container, options.background ?? "theme");

    const svg = container.querySelector<SVGSVGElement>(".molbio-plasmid-svg");
    if (!svg) {
      throw new Error("No SVG rendered by renderPlasmid");
    }
    markMultipartMapPartsReadOnly(svg, { ...plasmid, features: layout.features.map(feature => feature.source) });

    // 3. Clone the SVG and inline computed styles so CSS variables and theme
    //    tokens resolve correctly when the SVG is rasterized in isolation.
    //    Inline styles BEFORE removing class-selected layers (so the
    //    original→clone node-pair index alignment is intact), then strip the
    //    layers, then strip the now-useless class attributes.
    const clonedSvg = svg.cloneNode(true) as SVGSVGElement;

    // Set viewBox first so the shared inliner can size the background rect
    // off it (background gets prepended inside `inlineSvgComputedStyles`).
    const note = planUnnamedNamesNote(layout, {
      features: options.includeFeatureLabels !== false,
      cutters: options.includeRestrictionLabels !== false,
      compact: Math.min(options.width ?? Infinity, options.height ?? Infinity) <= 520,
      drawingSize: Math.min(options.width ?? Infinity, options.height ?? Infinity),
      primers: options.includePrimers !== false,
    });
    const extents = note?.extents ?? layout.extents;
    clonedSvg.setAttribute(
      "viewBox",
      `${extents.minX} ${extents.minY} ${extents.width} ${extents.height}`,
    );

    const backgroundMode: SvgExportBackground = options.background ?? "theme";
    const { backgroundColor } = inlineSvgComputedStyles(svg, clonedSvg, {
      background: backgroundMode,
      // PNG path keeps the modal's exact font behavior — opt in to the
      // CJK-placeholder sanitizer so the unrewritten stack never leaks
      // `"??"` glyphs into the rasterized output.
      portableFonts: true,
    });

    // The note copies a drawn name's ink; take it before the label layers go.
    const noteReference = clonedSvg.querySelector<SVGElement>(".molbio-label--external");
    applyMapExportLayerOptions(clonedSvg, options);
    if (note) {
      appendUnnamedNamesNote(clonedSvg, note, noteReference);
    }
    stripClassAttributes(clonedSvg);

    // Ensure the clone has explicit width/height so the canvas can size itself.
    const svgWidth = Math.max(64, Math.round(options.width ?? extents.width));
    const svgHeight = circularExportHeight(layout, extents, options);
    clonedSvg.setAttribute("width", String(svgWidth));
    clonedSvg.setAttribute("height", String(svgHeight));

    privacy.svg(clonedSvg);

    // 4. Serialize SVG → Blob → Image → Canvas → PNG ArrayBuffer.
    //    Include plasmid name + dimensions in any
    //    error so a user pasting the Notice into a bug report has the context
    //    needed to diagnose Canvas/Image failures (e.g. very large plasmids).
    let pngBuffer: ArrayBuffer;
    try {
      pngBuffer = await svgToPngBuffer(
        clonedSvg,
        svgWidth,
        Number(clonedSvg.getAttribute("height")),
        Math.max(0.25, Number(options.scale ?? 2)),
        backgroundColor,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `PNG export failed for "${plasmid.name}" at ${svgWidth}x${svgHeight}@${Math.max(0.25, Number(options.scale ?? 2))}x: ${msg}`,
      );
    }

    // 5. Determine destination path. Callers that already showed a resolved
    // preview path can pass it through so preview and write stay identical.

    await ensureParentFolder(app, destPath);

    // 6. Save to vault without replacing a previous shared artifact.
    await writeWithPrivateOwnership(app, owner, { path: destPath, content: pngBuffer }, { onOwnerWritten });

    return destPath;
  } finally {
    // Always remove the off-screen container, even on error.
    document.body.removeChild(container);
  }
}

/**
 * Render and save a plasmid map as an SVG file in the vault.
 *
 * The SVG is rendered off-screen into a temporary container, then the live
 * DOM element is serialized via XMLSerializer. Computed styles are inlined so
 * that CSS variables resolve correctly in the standalone file.
 *
 * The output file is saved next to `sourceFile` (same folder) with the name
 * `<plasmidName>-map.svg`.
 *
 * @param app        - The Obsidian App instance.
 * @param sourceFile - The note file the plasmid block lives in.
 * @param plasmid    - The parsed Plasmid to render.
 * @returns The vault-relative path of the newly created SVG file.
 */
export async function exportMapAsSvg(
  app: App,
  sourceFile: TFile,
  plasmid: Plasmid,
  options: MapRenderExportOptions = {},
): Promise<string> {
  const prepared = await prepareMapExport(app, plasmid, { ...options, sourcePath: sourceFile.path });
  plasmid = prepared.plasmid; options = prepared.options;
  const privacy = prepared.privacy;
  if (options.linear) return exportLinearMapAsSvg(app, sourceFile, plasmid, options.linear, options, privacy);
  const destPath = mapExportPath(app, plasmid, options, privacy, "svg", sourceFile);
  // 1. Compute layout at default (1x) viewport.
  const layout = buildCircularMapExportLayout(plasmid, options);

  // 2. Render off-screen.
  const container = document.createElement("div");
  container.classList.add("molbio-offscreen-render-host");
  document.body.appendChild(container);

  try {
    renderPlasmid(container, layout, { viewport: DEFAULT_VIEWPORT });
    applyMapExportTheme(container, options.background ?? "white");

    const svg = container.querySelector<SVGSVGElement>(".molbio-plasmid-svg");
    if (!svg) {
      throw new Error("No SVG rendered by renderPlasmid");
    }
    markMultipartMapPartsReadOnly(svg, { ...plasmid, features: layout.features.map(feature => feature.source) });

    // 3. Clone and inline computed styles so the SVG is self-contained.
    //    Inline the full visual style set BEFORE removing class-
    //    selected layers (to preserve original→clone index pairing), then
    //    strip the now-useless class attributes so the saved .svg renders
    //    identically in any viewer (browser, vector editor, print) without
    //    the plugin's stylesheet present.
    const clonedSvg = svg.cloneNode(true) as SVGSVGElement;

    // Set viewBox first so the shared inliner can size the background rect
    // off it (background gets prepended inside `inlineSvgComputedStyles`).
    const note = planUnnamedNamesNote(layout, {
      features: options.includeFeatureLabels !== false,
      cutters: options.includeRestrictionLabels !== false,
      compact: Math.min(options.width ?? Infinity, options.height ?? Infinity) <= 520,
      drawingSize: Math.min(options.width ?? Infinity, options.height ?? Infinity),
      primers: options.includePrimers !== false,
    });
    const extents = note?.extents ?? layout.extents;
    clonedSvg.setAttribute(
      "viewBox",
      `${extents.minX} ${extents.minY} ${extents.width} ${extents.height}`,
    );

    // The no-modal `molbio:export-map-svg` command must
    // produce a SHAREABLE file by default. When the caller didn't explicitly
    // pick a background mode we default to `"white"` (`"theme"` would bake
    // dark-mode tones into the exported SVG). `portableFonts: true`
    // sanitizes any CJK `"??"` placeholder that macOS's font resolver may
    // have leaked into the computed `font-family`.
    const backgroundMode: SvgExportBackground = options.background ?? "white";
    inlineSvgComputedStyles(svg, clonedSvg, {
      background: backgroundMode,
      portableFonts: true,
    });

    // The note copies a drawn name's ink; take it before the label layers go.
    const noteReference = clonedSvg.querySelector<SVGElement>(".molbio-label--external");
    applyMapExportLayerOptions(clonedSvg, options);
    if (note) {
      appendUnnamedNamesNote(clonedSvg, note, noteReference);
    }
    stripClassAttributes(clonedSvg);

    // Set explicit width/height for a fully portable SVG file.
    clonedSvg.setAttribute("width", String(Math.max(64, Math.round(options.width ?? extents.width))));
    clonedSvg.setAttribute("height", String(circularExportHeight(layout, extents, options)));
    // Declare the SVG namespace so the file is valid as a standalone document.
    clonedSvg.setAttribute("xmlns", "http://www.w3.org/2000/svg");

    privacy.svg(clonedSvg);

    // 4. Serialize to string.
    const serializer = new XMLSerializer();
    canonicalizeSvgExportIds(clonedSvg);
    const svgString = serializer.serializeToString(clonedSvg);

    // 5. Determine destination path. Callers that already showed a resolved
    // preview path can pass it through so preview and write stay identical.

    await ensureParentFolder(app, destPath);

    // 6. Save to vault without replacing a previous shared artifact.
    await writeWithPrivateOwnership(app, { privacy, sourcePaths: [sourceFile.path] }, { path: destPath, content: svgString });

    return destPath;
  } finally {
    document.body.removeChild(container);
  }
}

/** Save the linear restriction map, as the Map tab shows it, as an SVG file. */
async function exportLinearMapAsSvg(
  app: App,
  sourceFile: TFile,
  plasmid: Plasmid,
  linear: LinearMapExportSource,
  options: MapRenderExportOptions,
  privacy: StandaloneExportPrivacy,
): Promise<string> {
  const destPath = mapExportPath(app, plasmid, options, privacy, "svg", sourceFile);
  const svg = buildLinearMapExportSvg(plasmid, linear, { background: "white", ...options });
  privacy.svg(svg);
  // The serializer declares the SVG namespace itself; a copied xmlns
  // attribute would declare it twice in some serializers.
  svg.removeAttribute("xmlns");
  canonicalizeSvgExportIds(svg);
  const svgString = new XMLSerializer().serializeToString(svg);

  await ensureParentFolder(app, destPath);
  await writeWithPrivateOwnership(app, { privacy, sourcePaths: [sourceFile.path] }, { path: destPath, content: svgString });
  return destPath;
}

/**
 * Export a plasmid's feature list as a CSV file saved next to the source note.
 *
 * Column order: name, type, start, end, length, strand, color
 *
 * @param app        - The Obsidian App instance.
 * @param sourceFile - The note file the plasmid block lives in.
 * @param plasmid    - The parsed Plasmid whose features to export.
 * @returns The vault-relative path of the newly created CSV file.
 */
export async function exportFeatureTableAsCsv(
  app: App,
  sourceFile: TFile,
  plasmid: Plasmid,
  options: {
    delimiter?: "," | "\t";
    includeHeader?: boolean;
    lineEnding?: "\n" | "\r\n";
    strandStyle?: "symbols" | "signed" | "words";
    columns?: readonly (
      | "color"
      | "direction"
      | "end"
      | "id"
      | "length"
      | "location"
      | "name"
      | "notes"
      | "start"
      | "strand"
      | "type"
    )[];
    destinationPath?: string;
  } = {},
): Promise<string> {
  const { serializeFeaturesToCsv } = await import("../plasmid/feature-table-csv");
  const privacy = await prepareStandaloneExport(app, [sourceFile.path]);
  plasmid = { ...plasmid, name: privacy.label(plasmid.name),
    features: privacy.records(plasmid.features, feature => JSON.stringify(feature)) };
  const csvString = privacy.text(serializeFeaturesToCsv(plasmid, options));

  const chosenPath = options.destinationPath ?? (() => {
    const fallbackStem = sanitizeVaultSegment(`${plasmid.name}-features`, "plasmid-features");
    const csvName = artifactFileName(`${fallbackStem}.csv`, fallbackStem, options.delimiter === "\t" ? "tsv" : "csv");
    const sourceFolder = sourceFile.parent ? sourceFile.parent.path : "";
    return findUnusedVaultPath(app, joinVaultPath(sourceFolder, csvName));
  })();
  const labelledPath = privacy.label(chosenPath);
  const destPath = labelledPath === chosenPath ? chosenPath : findUnusedVaultPath(app, labelledPath);

  await ensureParentFolder(app, destPath);
  await writeWithPrivateOwnership(app, { privacy, sourcePaths: [sourceFile.path] }, { path: destPath, content: csvString });

  notify.ok(`Feature table saved to ${destPath}` + (plasmid.multipart?.features.length ? `. ${MULTIPART_OMISSION}` : ""));
  return destPath;
}

// ── Internal helpers ─────────────────────────────────────────────────────────

/**
 * The shared inliner is {@link inlineSvgComputedStyles} from
 * `./svg-export-style`, used here and by the digest-gel and Sankey
 * rasterization paths.
 *
 * After inlining styles and applying class-selected layer filters,
 * `stripClassAttributes` strips the now-useless `class` attribute from
 * every node in the cloned SVG. Plugin CSS classes can't resolve outside
 * the plugin context and may confuse downstream consumers (vector editors,
 * browser print, web embeds).
 */
function stripClassAttributes(root: SVGSVGElement): void {
  if (root.hasAttribute("class")) root.removeAttribute("class");
  root.querySelectorAll<SVGElement>("[class]").forEach((el) => el.removeAttribute("class"));
}

function artifactFileName(raw: string, fallbackStem: string, extension: string): string {
  const ext = extension.replace(/^\.+/, "") || "txt";
  const trimmed = String(raw ?? "").trim();
  const suffix = `.${ext.toLowerCase()}`;
  const stem = trimmed.toLowerCase().endsWith(suffix)
    ? trimmed.slice(0, -suffix.length)
    : trimmed;
  return `${sanitizeVaultSegment(stem, fallbackStem)}.${ext}`;
}

function joinVaultPath(folder: string, fileName: string): string {
  const cleanFolder = folder.replace(/\/$/, "");
  return cleanFolder ? `${cleanFolder}/${fileName}` : fileName;
}

async function ensureParentFolder(app: App, filePath: string): Promise<void> {
  const slash = filePath.lastIndexOf("/");
  if (slash <= 0) return;
  const parts = filePath.slice(0, slash).split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (app.vault.getAbstractFileByPath(current)) continue;
    await app.vault.createFolder(current);
  }
}

function applyMapExportLayerOptions(svg: SVGSVGElement, options: MapRenderExportOptions): void {
  if (options.includeFeatureLabels === false) {
    svg.querySelectorAll(".molbio-label, .molbio-label-path, .molbio-label-leader, .molbio-linear-rmap-feature-label").forEach((el) => el.remove());
  }
  if (options.includeRestrictionLabels === false) {
    svg.querySelectorAll(".molbio-enzyme-label, .molbio-linear-rmap-tick-label, .molbio-linear-rmap-label-leader, [data-restriction-name-overflow], [data-restriction-names-note]").forEach((el) => el.remove());
  }
  for (const label of Array.from(svg.querySelectorAll<SVGTextElement>("text[data-full-label]"))) {
    const fullName = label.getAttribute("data-full-label")!;
    if (label.textContent === fullName || label.querySelector("title")) continue;
    const title = svg.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "title");
    title.textContent = fullName;
    label.appendChild(title);
  }
}

/** PNG of the linear restriction map, saved like the circular export. */
async function exportLinearMapAsPng(
  app: App,
  plasmid: Plasmid,
  linear: LinearMapExportSource,
  options: MapRenderExportOptions,
  privacy: StandaloneExportPrivacy,
  onOwnerWritten?: (file: TFile) => void,
): Promise<string> {
  const destPath = mapExportPath(app, plasmid, options, privacy, "png");
  const svg = buildLinearMapExportSvg(plasmid, linear, options);
  privacy.svg(svg);
  const svgWidth = Number(svg.getAttribute("width"));
  const svgHeight = Number(svg.getAttribute("height"));
  const scale = Math.max(0.25, Number(options.scale ?? 2));
  // The portable linear styles are dark ink: Theme and White export on white.
  const backgroundColor = options.background === "transparent" ? null : "#ffffff";
  let pngBuffer: ArrayBuffer;
  try {
    pngBuffer = await svgToPngBuffer(svg, svgWidth, svgHeight, scale, backgroundColor);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`PNG export failed for "${plasmid.name}" linear map at ${svgWidth}x${svgHeight}@${scale}x: ${msg}`);
  }

  await ensureParentFolder(app, destPath);
  await writeWithPrivateOwnership(app, { privacy, sourcePaths: options.sourcePath ? [options.sourcePath] : [] },
    { path: destPath, content: pngBuffer }, { onOwnerWritten });
  return destPath;
}

/** Backing-store dimensions, shared by the dialog and the final allocation. */
export function planMapPngRaster(naturalWidth: number, naturalHeight: number, scale: number,
  devicePixelRatio = typeof window === "undefined" ? 1 : window.devicePixelRatio) {
  const dpr = Math.min(2, Math.max(1, devicePixelRatio || 1));
  const width = Math.ceil(Math.ceil(naturalWidth * scale) * dpr);
  const height = Math.ceil(Math.ceil(naturalHeight * scale) * dpr);
  // Chromium Blink's skia_utils.h: kMaxSkiaDim=65535,
  // kMaxCanvasArea=32768*8192. Smaller allocations can still exhaust memory.
  const exceeds = !Number.isFinite(width * height) || width > 65535 || height > 65535 || width * height > 268435456;
  const large = width * height > 67108864;
  const warning: ExportWarning | null = exceeds || large ? {
    code: "large-map-export", severity: exceeds ? "error" : "warning",
    message: `PNG is ${width} × ${height} px (${Math.ceil(width * height * 4 / 1048576)} MiB before encoding)${exceeds
      ? "; Chromium allows at most 65535 px per edge and 268435456 pixels"
      : " and may exceed available memory"}; use a smaller scale or export SVG.`,
  } : null;
  return { width, height, dpr, warning };
}

/** Rasterize the styled SVG at the selected scale and capped display DPR. */
function svgToPngBuffer(
  svg: SVGSVGElement,
  naturalWidth: number,
  naturalHeight: number,
  scale: number,
  backgroundColor: string | null,
): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const plan = planMapPngRaster(naturalWidth, naturalHeight, scale);
    if (plan.warning?.severity === "error") {
      reject(new Error(plan.warning.message));
      return;
    }
    // CSS-pixel dimensions (what the image "looks like" — what we draw into).
    const drawWidth = Math.ceil(naturalWidth * scale);
    const drawHeight = Math.ceil(naturalHeight * scale);

    // Factor in devicePixelRatio so retina monitors get crisp output.
    // Capped at 2× to avoid pathological canvas sizes (and toBlob OOMs) on
    // displays that report DPR=3 (some mobile phones, ultra-HD laptops).
    const { dpr, width: canvasWidth, height: canvasHeight } = plan;

    const serializer = new XMLSerializer();
    canonicalizeSvgExportIds(svg);
    const svgString = serializer.serializeToString(svg);
    const svgBlob = new Blob([svgString], { type: "image/svg+xml;charset=utf-8" });
    const svgUrl = URL.createObjectURL(svgBlob);

    const canvas = document.createElement("canvas");
    canvas.width = canvasWidth;
    canvas.height = canvasHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      URL.revokeObjectURL(svgUrl);
      reject(new Error("Canvas 2D context not available"));
      return;
    }
    // Scale the drawing context so subsequent draws use CSS-pixel
    // coordinates while filling the higher-DPI backing store.
    if (dpr !== 1) ctx.scale(dpr, dpr);

    const img = new Image();
    img.onload = () => {
      try {
        if (backgroundColor) {
          ctx.fillStyle = backgroundColor;
          ctx.fillRect(0, 0, drawWidth, drawHeight);
        } else {
          ctx.clearRect(0, 0, drawWidth, drawHeight);
        }
        ctx.drawImage(img, 0, 0, drawWidth, drawHeight);
      } catch (drawErr) {
        // canvas.drawImage can throw on hostile
        // inputs (tainted canvases, oversized bitmaps). Surface dimensions
        // so the outer wrapper can attach plasmid context.
        URL.revokeObjectURL(svgUrl);
        const drawMsg = drawErr instanceof Error ? drawErr.message : String(drawErr);
        reject(new Error(`Canvas draw failed at ${canvasWidth}x${canvasHeight}: ${drawMsg}`));
        return;
      }
      URL.revokeObjectURL(svgUrl);
      canvas.toBlob((pngBlob) => {
        if (!pngBlob) {
          // Include dimensions so OOM-on-huge-canvas is diagnosable.
          reject(new Error(
            `Canvas.toBlob returned null at ${canvasWidth}x${canvasHeight} — PNG export failed (browser may be out of memory)`,
          ));
          return;
        }
        pngBlob.arrayBuffer().then(resolve).catch(reject);
      }, "image/png");
    };
    img.onerror = () => {
      URL.revokeObjectURL(svgUrl);
      reject(new Error(
        `Failed to load SVG as an Image for Canvas rasterization (${canvasWidth}x${canvasHeight})`,
      ));
    };
    img.src = svgUrl;
  });
}

/** Resolve and screen default folders too, before rendering the privacy footer. */
function mapExportPath(app: App, plasmid: Plasmid, options: MapRenderExportOptions, privacy: StandaloneExportPrivacy, extension: string, sourceFile?: TFile): string {
  const suffix = options.linear ? "linear-map" : "map";
  const stem = sanitizeVaultSegment(`${plasmid.name}-${suffix}`, `plasmid-${suffix}`);
  const folder = options.folder ?? (sourceFile ? sourceFile.parent?.path ?? ""
    : (app.vault as { config?: { attachmentFolderPath?: string } }).config?.attachmentFolderPath ?? "");
  return screenedMapPath(app, options.destinationPath ?? findUnusedVaultPath(app,
    joinVaultPath(folder, artifactFileName(options.fileName ?? `${stem}.${extension}`, stem, extension))), privacy);
}

/** A file name never carries screening text: a name that matches private text becomes a neutral one. */
export function screenedMapPath(app: App, path: string, privacy: StandaloneExportPrivacy, recordName?: string): string {
  if (!privacy.matches(path)) return path;
  privacy.label(path);
  // The default file name ("<name>-map.png") takes the record's neutral name;
  // any other name that names a private note becomes "plasmid-map".
  const stem = path.match(/([^/]*?)((?:-linear)?-map)?(\.\w+)$/);
  const named = recordName && stem?.[1] === sanitizeVaultSegment(recordName, "plasmid") ? sanitizeVaultSegment(privacy.name(recordName), "plasmid") : "";
  const neutral = findUnusedVaultPath(app, path.replace(/[^/]*(\.\w+)$/, `${named && !privacy.matches(named) ? `${named}${stem![2] ?? ""}` : "plasmid-map"}$1`));
  return privacy.matches(neutral) ? privacy.label(neutral) : neutral;
}

/** Drop an entire private overlay before geometry, labels and overflow notes are built. */
export function screenMapExport(app: App, plasmid: Plasmid, options: MapRenderExportOptions, privacy: StandaloneExportPrivacy) {
  const privateName = privacy.matches(plasmid.name), recordName = plasmid.name;
  plasmid = { ...plasmid, name: privacy.name(plasmid.name),
    features: privacy.records(plasmid.features, feature => JSON.stringify(feature)),
    ...(plasmid.multipart ? { multipart: { ...plasmid.multipart,
      features: privacy.records(plasmid.multipart.features, feature => JSON.stringify(feature)) } } : {}),
  };
  const cuts = (source: LinearMapExportSource | undefined) => {
    if (!source) return source;
    const enzymes = privacy.records(source.enzymes, enzyme => JSON.stringify(enzyme));
    const names = new Set(enzymes.map(enzyme => enzyme.name));
    return { ...source, enzymes, sites: source.sites.filter(site => names.has(site.enzyme.name)) };
  };
  const primerSites = (options.primerSites ?? []).filter(site => {
    if (privacy.isPrivate || !site.sourcePrivate) return true;
    privacy.notices.add(STANDALONE_PRIVATE_OMISSION);
    return false;
  });
  return { plasmid, privacy, options: { ...options,
    fileName: options.fileName ? screenedMapPath(app, options.fileName, privacy, recordName) : privateName ? "plasmid-map" : undefined,
    destinationPath: options.destinationPath ? screenedMapPath(app, options.destinationPath, privacy, recordName) : undefined,
    primerSites: privacy.records(primerSites, site => JSON.stringify(site)),
    circular: cuts(options.circular), linear: cuts(options.linear) } };
}

async function prepareMapExport(app: App, plasmid: Plasmid, options: MapRenderExportOptions, reviewedPrivacy?: StandaloneExportPrivacy) {
  return screenMapExport(app, plasmid, options, await prepareStandaloneExport(app, options.sourcePath ? [options.sourcePath] : [], false, reviewedPrivacy));
}
