/**
 * digest-gel-preview-fit.ts - The Restriction digest dialog's gel preview in its two-column layout.
 *
 * The dialog shows its own parsed copy of the exported drawing. Here that copy is re-laid so it spans the
 * results column (one left and one right edge with the fragment table under it) and takes the column's
 * height: labels keep their size on screen (0.7 px per unit, the export's 600 units at 420 px), the lanes
 * widen with the panel, bands keep their thickness and move apart with the taller panel. Ladder labels end
 * at a fixed left column; fragment labels end at the right edge, each joined to its band by a leader.
 * The exported image is built separately and never changes.
 */
import { DIGEST_GEL_EXPORT_COLORS, type DigestGelExportImage } from "./digest-gel-export";

export interface DigestGelPreviewFit {
  /** Maps a y inside the export's gel panel to the preview's y. */
  mapY: (y: number) => number;
  /** The panel's box as fractions of the drawing, for the tray drawn behind it in CSS pixels. */
  tray: { left: number; top: number; width: number; height: number };
}

/**
 * The preview's well: an open slot (the gel's ground inside a rim), not a filled bar, so it does not read as a band.
 * 11 units is taller than the tallest band the layout draws (a clustered band, (5 + 2.4) x 1.4 = 10.36 units), and the
 * rim is the palette's leader grey, 3.3:1 against the gel. The exported gel keeps its filled 6-unit well.
 */
export const DIGEST_GEL_PREVIEW_WELL = { height: 11, rim: DIGEST_GEL_EXPORT_COLORS.leader } as const;

/** Screen pixels per drawing unit: label text stays 12.6 px. */
export const DIGEST_GEL_PREVIEW_PX_PER_UNIT = 0.7;
/** The widest ladder label: the left column is as wide as it is, so it starts at the drawing's left edge. */
const WIDEST_LADDER_LABEL = "500 bp";
const LADDER_LABEL_GAP = 16;
/** The export fits each fragment label to 160 units. */
const FRAGMENT_LABEL_ROOM = 160;
const LEADER_ROOM = 28;
/** Lane titles above the panel and a margin under it, as in the export's crop. */
const ABOVE_PANEL = 30;
const BELOW_PANEL = 8;
/** Label boxes keep this much space between them (4 px). */
const LABEL_CLEARANCE = 4 / DIGEST_GEL_PREVIEW_PX_PER_UNIT;

const fmt = (value: number): string => String(Number(value.toFixed(2)));

/** A label's advance in drawing units; the dialog measures the font it draws with, a test the export's estimate. */
export type DigestGelTextMeasure = (text: string, fontSize: number) => number;

/**
 * Re-lays the parsed export drawing in place for a box of `widthPx` x `heightPx` CSS pixels. Text nodes pair
 * with `image.textBoxes` by order, leaders with `image.layout.labels`, so call it before any node is removed.
 * A ladder label that would come within 4 px of the one above it is hidden, never moved off its band.
 */
export function fitDigestGelPreview(
  svg: Element, image: DigestGelExportImage, widthPx: number, heightPx: number, measure?: DigestGelTextMeasure,
): DigestGelPreviewFit {
  const panel = image.gelPanel;
  const advance = (text: string, fontSize: number): number => measure?.(text, fontSize) || text.length * fontSize * 0.56;
  const ladderLabelSize = image.textBoxes.find((box) => box.role === "ladder-label")?.fontSize ?? 18;
  const ladderLabelRight = Math.ceil(Math.max(
    advance(WIDEST_LADDER_LABEL, ladderLabelSize),
    ...image.textBoxes.filter((box) => box.role === "ladder-label").map((box) => advance(box.text, box.fontSize)),
  )) + 1;
  const width = widthPx / DIGEST_GEL_PREVIEW_PX_PER_UNIT;
  // Never shorter than the export's panel: label spacing only ever grows.
  const panelHeight = Math.max(panel.height, heightPx / DIGEST_GEL_PREVIEW_PX_PER_UNIT - ABOVE_PANEL - BELOW_PANEL);
  const height = panelHeight + ABOVE_PANEL + BELOW_PANEL;
  const panelLeft = ladderLabelRight + LADDER_LABEL_GAP;
  const panelRight = Math.max(panelLeft + panel.width, width - FRAGMENT_LABEL_ROOM - LEADER_ROOM);
  const kx = (panelRight - panelLeft) / panel.width;
  const ky = panelHeight / panel.height;
  const mapX = (x: number): number => panelLeft + (x - panel.x) * kx;
  const mapY = (y: number): number => panel.y + (y - panel.y) * ky;
  const read = (node: Element, name: string): number => Number(node.getAttribute(name));

  svg.setAttribute("viewBox", `0 ${fmt(panel.y - ABOVE_PANEL)} ${fmt(width)} ${fmt(height)}`);
  svg.setAttribute("width", fmt(width));
  svg.setAttribute("height", fmt(height));

  const ladderCentres: number[] = [];
  for (const rect of Array.from(svg.querySelectorAll("rect"))) {
    const fill = rect.getAttribute("fill");
    if (fill === DIGEST_GEL_EXPORT_COLORS.page) continue;
    if (fill === DIGEST_GEL_EXPORT_COLORS.gel) {
      rect.setAttribute("x", fmt(panelLeft));
      rect.setAttribute("width", fmt(panelRight - panelLeft));
      rect.setAttribute("height", fmt(panelHeight));
      continue;
    }
    rect.setAttribute("x", fmt(mapX(read(rect, "x"))));
    rect.setAttribute("width", fmt(read(rect, "width") * kx));
    if (fill === DIGEST_GEL_EXPORT_COLORS.well) continue;
    const bandHeight = read(rect, "height");
    const centre = mapY(read(rect, "y") + bandHeight / 2);
    rect.setAttribute("y", fmt(centre - bandHeight / 2));
    if (fill === DIGEST_GEL_EXPORT_COLORS.ladderBand) ladderCentres.push(centre);
  }

  const leaders = Array.from(svg.querySelectorAll("path"));
  let ladderIndex = 0;
  let fragmentIndex = 0;
  let previousLadderBottom = -Infinity;
  Array.from(svg.querySelectorAll("text")).forEach((node, index) => {
    const box = image.textBoxes[index];
    if (!box) return;
    if (box.role === "lane-label") {
      node.setAttribute("x", fmt(mapX(read(node, "x"))));
    } else if (box.role === "ladder-label") {
      const centre = ladderCentres[ladderIndex++];
      const baseline = centre + box.fontSize * 0.35;
      node.setAttribute("x", fmt(ladderLabelRight));
      node.setAttribute("y", fmt(baseline));
      const top = baseline - box.fontSize * 0.8;
      if (top < previousLadderBottom + LABEL_CLEARANCE) node.setAttribute("visibility", "hidden");
      else previousLadderBottom = top + box.height;
    } else if (box.role === "fragment-label") {
      const label = image.layout.labels[fragmentIndex];
      const leader = leaders[fragmentIndex++];
      const centre = mapY(read(node, "y") - box.fontSize * 0.35);
      const right = width - 1;
      node.setAttribute("x", fmt(right));
      node.setAttribute("y", fmt(centre + box.fontSize * 0.35));
      node.setAttribute("text-anchor", "end");
      if (leader && label) {
        const source = mapY(label.sourceY);
        const start = right - advance(box.text, box.fontSize);
        // A line that stops 6 px short of its label, so it never reads as a minus sign before the number.
        leader.setAttribute("d", `M ${fmt(panelRight + 2)} ${fmt(source)} L ${fmt(start - 16)} ${fmt(source)} L ${fmt(start - 8)} ${fmt(centre)}`);
      }
    }
  });

  return {
    mapY,
    tray: {
      left: panelLeft / width,
      top: ABOVE_PANEL / height,
      width: (panelRight - panelLeft) / width,
      height: panelHeight / height,
    },
  };
}
