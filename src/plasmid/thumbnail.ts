/**
 * thumbnail.ts — lightweight circular plasmid preview emitter.
 *
 * Used by the custom Bases view (`PlasmidLibraryBasesView`) to render
 * a small (64×64) SVG preview per card without paying the full
 * layout + label pipeline cost.
 *
 * Pure function: no DOM dependencies beyond the standard SVG element.
 * Caller owns the SVG container; this helper appends children.
 */

import type { Feature, Plasmid } from "./types";
import { plasmidFeatureCount } from "./display-features";
import { colorVarForFeature, normalizeFeatureColor } from "./colors";
import { setSvgAccessibleLabel } from "../util/svg-accessible-label";

export interface ThumbnailOptions {
  /** Outer SVG size in CSS pixels. Square. */
  size?: number;
  /** Backbone ring stroke thickness in viewBox units. */
  backboneStroke?: number;
  /** Feature arc stroke thickness in viewBox units. */
  featureStroke?: number;
  /** Optional accessible name override; default derived from plasmid.name + length. */
  ariaLabel?: string;
}

const DEFAULT_SIZE = 64;
const VIEWBOX = 100;
const CENTER = VIEWBOX / 2;
const BACKBONE_RADIUS = 38;

/**
 * Render a tiny circular preview of a plasmid into the given SVG element.
 * The SVG should be empty (or any prior content will remain alongside).
 *
 * Returns the SVG for chaining (already attached to caller's container).
 */
export function renderPlasmidThumbnail(
  svg: SVGSVGElement,
  plasmid: Plasmid,
  opts: ThumbnailOptions = {}
): SVGSVGElement {
  const size = opts.size ?? DEFAULT_SIZE;
  const backboneStroke = opts.backboneStroke ?? 2;
  const featureStroke = opts.featureStroke ?? 6;
  const aria =
    opts.ariaLabel ??
    `${plasmid.name} preview: ${plasmid.length} base pairs, ${plasmidFeatureCount(plasmid)} features`;

  svg.setAttribute("viewBox", `0 0 ${VIEWBOX} ${VIEWBOX}`);
  svg.setAttribute("width", `${size}`);
  svg.setAttribute("height", `${size}`);
  svg.setAttribute("role", "img");
  svg.classList.add("molbio-plasmid-thumbnail");

  // Backbone ring (circular topology shown as full circle; linear shown as 3/4 arc).
  if (plasmid.topology === "linear") {
    const startAng = -Math.PI * 0.75;
    const endAng = Math.PI * 0.75;
    const path = arcPath(CENTER, CENTER, BACKBONE_RADIUS, startAng, endAng);
    svg.append(svgEl("path", {
      d: path,
      fill: "none",
      stroke: "var(--text-muted)",
      "stroke-width": String(backboneStroke),
      "stroke-linecap": "round",
      class: "molbio-plasmid-thumbnail__backbone",
    }));
  } else {
    svg.append(svgEl("circle", {
      cx: String(CENTER),
      cy: String(CENTER),
      r: String(BACKBONE_RADIUS),
      fill: "none",
      stroke: "var(--text-muted)",
      "stroke-width": String(backboneStroke),
      class: "molbio-plasmid-thumbnail__backbone",
    }));
  }

  // Feature arcs. Each feature drawn as a colored arc; respects strand by drawing
  // forward-strand features at radius+1 and reverse at radius-1 so they don't collide.
  const len = Math.max(plasmid.length, 1);
  for (const [hueIndex, feature] of plasmid.features.entries()) {
    const arc = featureArc(feature, len);
    if (!arc) continue;
    const r = feature.strand === -1 ? BACKBONE_RADIUS - 4 : BACKBONE_RADIUS + 4;
    // S3-2 (VQA sweep 2026-05-24): in monotone, ignore the explicit /color —
    // normalizeFeatureColor would otherwise hand a literal hex to the SVG
    // stroke, which the mono token remaps can't reach, leaking chroma into the
    // 64px Bases-card preview. Route through the per-type token (mono-overridden
    // to a grayscale ramp). The var() path is already mono-safe.
    const explicit = normalizeFeatureColor(feature.color);
    const isMono =
      typeof document !== "undefined" && (document.body?.classList.contains("molbio-theme-mono") ?? false);
    const stroke = !isMono && explicit ? explicit : `var(${colorVarForFeature(hueIndex)})`;
    svg.append(svgEl("path", {
      d: arcPath(CENTER, CENTER, r, arc.startAng, arc.endAng),
      fill: "none",
      stroke,
      "stroke-width": String(featureStroke),
      "stroke-linecap": "butt",
      class: "molbio-plasmid-thumbnail__feature",
    }));
  }

  // Named last so the drawing stays the first children. An SVG aria-label
  // would crash Obsidian's hover tooltip ("isShown is not a function").
  setSvgAccessibleLabel(svg, aria, svg);
  return svg;
}

interface FeatureArc {
  startAng: number;
  endAng: number;
}

function featureArc(feature: Feature, plasmidLength: number): FeatureArc | null {
  if (!Number.isFinite(feature.start) || !Number.isFinite(feature.end)) return null;
  // Convert 1-based inclusive coords to fractional positions [0,1).
  // Plasmid is drawn with 12 o'clock = position 1 and clockwise increasing.
  const startFrac = (feature.start - 1) / plasmidLength;
  let endFrac = feature.end / plasmidLength;
  if (endFrac < startFrac) endFrac += 1; // origin-wrapping feature
  const startAng = fracToAngle(startFrac);
  const endAng = fracToAngle(endFrac);
  return { startAng, endAng };
}

function fracToAngle(frac: number): number {
  // 12 o'clock = -π/2; clockwise positive.
  return -Math.PI / 2 + frac * 2 * Math.PI;
}

/**
 * Build an SVG arc path from (cx,cy) center at radius r between two angles
 * (radians, clockwise positive from 3 o'clock unless using fracToAngle above).
 */
function arcPath(
  cx: number,
  cy: number,
  r: number,
  startAng: number,
  endAng: number
): string {
  const x1 = cx + r * Math.cos(startAng);
  const y1 = cy + r * Math.sin(startAng);
  const x2 = cx + r * Math.cos(endAng);
  const y2 = cy + r * Math.sin(endAng);
  const sweep = endAng - startAng;
  const largeArc = Math.abs(sweep) > Math.PI ? 1 : 0;
  const direction = sweep >= 0 ? 1 : 0;
  return `M ${x1.toFixed(3)} ${y1.toFixed(3)} A ${r} ${r} 0 ${largeArc} ${direction} ${x2.toFixed(3)} ${y2.toFixed(3)}`;
}

function svgEl(
  tag: string,
  attrs: Record<string, string>
): SVGElement {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, v);
  }
  return el;
}
