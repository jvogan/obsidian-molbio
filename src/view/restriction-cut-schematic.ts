import type { RestrictionCutGeometry } from "../plasmid/digest";
import { formatBpRange } from "../plasmid/format-range";

export interface RestrictionCutSchematicSite {
  enzymeName: string;
  recognition: string;
  strand: 1 | -1;
  typeIIs: boolean;
}

export interface RestrictionCutSchematicOptions {
  classPrefix?: string;
  datasetFlag?: string;
  compact?: boolean;
  decorative?: boolean;
  plasmidLength?: number;
}

const BASE_CLASS = "molbio-restriction-cut-schematic";

export function renderRestrictionCutSchematic(
  parent: HTMLElement,
  site: RestrictionCutSchematicSite,
  geometry: RestrictionCutGeometry,
  options: RestrictionCutSchematicOptions = {},
): HTMLElement {
  const prefix = options.classPrefix ?? BASE_CLASS;
  const coords = restrictionCutSchematicCoordinates(geometry, {
    plasmidLength: options.plasmidLength,
    recognitionLength: site.recognition.length,
  });
  const schematic = createChild(parent, "div", [
    BASE_CLASS,
    prefix !== BASE_CLASS ? prefix : "",
    `${BASE_CLASS}--${geometry.overhangKind}`,
    prefix !== BASE_CLASS ? `${prefix}--${geometry.overhangKind}` : "",
    site.typeIIs ? `${BASE_CLASS}--type-iis` : `${BASE_CLASS}--type-ii`,
    prefix !== BASE_CLASS ? (site.typeIIs ? `${prefix}--type-iis` : `${prefix}--type-ii`) : "",
    options.compact ? `${BASE_CLASS}--compact` : "",
    options.compact && prefix !== BASE_CLASS ? `${prefix}--compact` : "",
  ]);
  if (options.decorative) {
    schematic.setAttribute("aria-hidden", "true");
  } else {
    schematic.setAttribute("role", "img");
    schematic.setAttribute("aria-label", [
      `${site.enzymeName} ${site.recognition} cut schematic`,
      `strand ${site.strand === -1 ? "minus" : "plus"}`,
      `recognition ${formatRestrictionRecognitionSpan(geometry)}`,
      `top nick after ${geometry.topCutPosition}`,
      `bottom nick after ${geometry.bottomCutPosition}`,
      formatRestrictionCutSchematicType(site, geometry),
      site.typeIIs ? "cuts outside the recognition site" : "cuts inside the recognition site",
    ].join(", "));
  }
  schematic.dataset.restrictionCutSchematic = "true";
  if (options.datasetFlag) schematic.dataset[options.datasetFlag] = "true";
  schematic.dataset.typeIIs = site.typeIIs ? "true" : "false";
  schematic.setAttribute("data-type-iis", site.typeIIs ? "true" : "false");
  schematic.dataset.overhangKind = geometry.overhangKind;
  schematic.dataset.topCut = String(geometry.topCutPosition);
  schematic.dataset.bottomCut = String(geometry.bottomCutPosition);
  schematic.dataset.recognitionStart = String(geometry.recognitionStart);
  schematic.dataset.recognitionEnd = String(geometry.recognitionEnd);
  schematic.dataset.overhangStart = String(geometry.overhangStartPosition);
  schematic.dataset.overhangEnd = String(geometry.overhangEndPosition);
  schematic.dataset.externalCut = coords.externalCut ? "true" : "false";
  schematic.style.setProperty("--digest-cut-recognition-left", `${coords.recognitionLeft}%`);
  schematic.style.setProperty("--digest-cut-recognition-width", `${coords.recognitionWidth}%`);
  schematic.style.setProperty("--digest-cut-overhang-left", `${coords.overhangLeft}%`);
  schematic.style.setProperty("--digest-cut-overhang-width", `${coords.overhangWidth}%`);
  schematic.style.setProperty("--digest-cut-top-left", `${coords.topCutLeft}%`);
  schematic.style.setProperty("--digest-cut-bottom-left", `${coords.bottomCutLeft}%`);
  schematic.style.setProperty("--digest-cut-bridge-left", `${coords.bridgeLeft}%`);
  schematic.style.setProperty("--digest-cut-bridge-width", `${coords.bridgeWidth}%`);

  const axis = createChild(schematic, "div", prefixedClasses(prefix, "axis"));
  axis.setAttribute("aria-hidden", "true");
  createChild(axis, "div", prefixedClasses(prefix, "recognition"));
  if (geometry.overhangKind !== "blunt" && geometry.overhangLength > 0) {
    createChild(axis, "div", prefixedClasses(prefix, "overhang"));
  }
  if (coords.externalCut) {
    createChild(axis, "div", prefixedClasses(prefix, "bridge"));
  }
  createChild(axis, "div", [
    ...prefixedClasses(prefix, "nick"),
    ...prefixedClasses(prefix, "nick--top"),
    ...(coords.blunt ? prefixedClasses(prefix, "nick--blunt") : []),
  ]);
  if (!coords.blunt) {
    createChild(axis, "div", [
      ...prefixedClasses(prefix, "nick"),
      ...prefixedClasses(prefix, "nick--bottom"),
    ]);
  }
  return schematic;
}

export function restrictionCutSchematicCoordinates(geometry: RestrictionCutGeometry, options: {
  plasmidLength?: number;
  recognitionLength?: number;
} = {}): {
  recognitionLeft: number;
  recognitionWidth: number;
  overhangLeft: number;
  overhangWidth: number;
  topCutLeft: number;
  bottomCutLeft: number;
  bridgeLeft: number;
  bridgeWidth: number;
  externalCut: boolean;
  blunt: boolean;
} {
  const recognitionLength = Math.max(1, Math.round(options.recognitionLength ?? 0));
  const inferredPlasmidLength = geometry.recognitionStart > geometry.recognitionEnd && recognitionLength > 0
    ? geometry.recognitionStart + recognitionLength - 1 - geometry.recognitionEnd
    : null;
  const plasmidLength = Number.isFinite(options.plasmidLength ?? NaN) && (options.plasmidLength ?? 0) > 0
    ? Math.round(options.plasmidLength as number)
    : inferredPlasmidLength;
  const recognitionWraps = !!plasmidLength && geometry.recognitionStart > geometry.recognitionEnd;
  const recStart = geometry.recognitionStart;
  const recEndBoundary = recognitionWraps && recognitionLength > 0
    ? geometry.recognitionStart + recognitionLength
    : geometry.recognitionEnd + 1;
  const localBaseNearInterval = (position: number, start: number, end: number): number => {
    let best = position;
    let bestDistance = Number.POSITIVE_INFINITY;
    const cycles = plasmidLength && plasmidLength > 0 ? [-2, -1, 0, 1, 2] : [0];
    for (const cycle of cycles) {
      const candidate = position + cycle * (plasmidLength ?? 0);
      const distance = candidate < start ? start - candidate : candidate > end ? candidate - end : 0;
      if (distance < bestDistance || (distance === bestDistance && candidate >= start && best < start)) {
        best = candidate;
        bestDistance = distance;
      }
    }
    return best;
  };
  const spanEndBoundaryAfterStart = (endPosition: number, start: number): number => {
    let boundary = endPosition + 1;
    if (!plasmidLength || plasmidLength <= 0) return boundary;
    while (boundary <= start) boundary += plasmidLength;
    while (boundary - start > plasmidLength) boundary -= plasmidLength;
    return boundary;
  };
  const boundaryNearInterval = (position: number, start: number, end: number): number =>
    localBaseNearInterval(position + 1, start, end);
  const overhangStart = geometry.overhangKind === "blunt" || geometry.overhangLength === 0
    ? boundaryNearInterval(geometry.topCutPosition, recStart, recEndBoundary)
    : localBaseNearInterval(geometry.overhangStartPosition, recStart, recEndBoundary);
  const overhangEndBoundary = geometry.overhangKind === "blunt" || geometry.overhangLength === 0
    ? overhangStart
    : spanEndBoundaryAfterStart(geometry.overhangEndPosition, overhangStart);
  const topBoundary = boundaryNearInterval(geometry.topCutPosition, overhangStart, overhangEndBoundary);
  const bottomBoundary = boundaryNearInterval(geometry.bottomCutPosition, overhangStart, overhangEndBoundary);
  const rawMin = Math.min(recStart, recEndBoundary, topBoundary, bottomBoundary, overhangStart, overhangEndBoundary);
  const rawMax = Math.max(recStart, recEndBoundary, topBoundary, bottomBoundary, overhangStart, overhangEndBoundary);
  const rangeStart = rawMin - 1;
  const rangeEnd = rawMax + 1;
  const range = Math.max(1, rangeEnd - rangeStart);
  const pct = (value: number): number => {
    const raw = ((value - rangeStart) / range) * 100;
    return Math.round(Math.max(0, Math.min(100, raw)) * 100) / 100;
  };
  const recLeft = pct(recStart);
  const recRight = pct(recEndBoundary);
  const overhangLeft = pct(Math.min(overhangStart, overhangEndBoundary));
  const overhangRight = pct(Math.max(overhangStart, overhangEndBoundary));
  const topCutLeft = pct(topBoundary);
  const bottomCutLeft = pct(bottomBoundary);
  const cutLeft = Math.min(topCutLeft, bottomCutLeft);
  const cutRight = Math.max(topCutLeft, bottomCutLeft);
  const externalCut = topBoundary < recStart || bottomBoundary < recStart || topBoundary > recEndBoundary || bottomBoundary > recEndBoundary;
  let bridgeLeft = cutLeft;
  let bridgeRight = cutRight;
  if (externalCut) {
    if (cutLeft >= recRight) {
      bridgeLeft = recRight;
      bridgeRight = cutLeft;
    } else if (cutRight <= recLeft) {
      bridgeLeft = cutRight;
      bridgeRight = recLeft;
    }
  }
  return {
    recognitionLeft: recLeft,
    recognitionWidth: Math.max(2, recRight - recLeft),
    overhangLeft,
    overhangWidth: Math.max(geometry.overhangKind === "blunt" ? 0 : 2, overhangRight - overhangLeft),
    topCutLeft,
    bottomCutLeft,
    bridgeLeft,
    bridgeWidth: Math.max(0, bridgeRight - bridgeLeft),
    externalCut,
    blunt: geometry.overhangKind === "blunt" || geometry.overhangLength === 0 || topBoundary === bottomBoundary,
  };
}

function createChild(parent: HTMLElement, tag: "div", classes: string[]): HTMLElement {
  const el = parent.ownerDocument.createElement(tag);
  el.className = classes.filter(Boolean).join(" ");
  parent.appendChild(el);
  return el;
}

function prefixedClasses(prefix: string, suffix: string): string[] {
  return [
    `${BASE_CLASS}-${suffix}`,
    prefix !== BASE_CLASS ? `${prefix}-${suffix}` : "",
  ].filter(Boolean);
}

function formatRestrictionRecognitionSpan(geometry: RestrictionCutGeometry): string {
  const start = geometry.recognitionStart;
  const end = geometry.recognitionEnd;
  return geometry.recognitionStart <= geometry.recognitionEnd
    ? formatBpRange(start, end)
    : `${formatBpRange(start, end)} (wrap)`;
}

function formatRestrictionCutSchematicType(
  site: RestrictionCutSchematicSite,
  geometry: RestrictionCutGeometry,
): string {
  const prefix = site.typeIIs ? "Type IIS " : "";
  if (geometry.overhangKind === "blunt" || geometry.overhangLength === 0) return `${prefix}blunt`;
  const side = geometry.overhangKind === "5prime" ? "5' sticky" : "3' sticky";
  return `${prefix}${geometry.overhangLength} bp ${side}`;
}
