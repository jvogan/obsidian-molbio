/**
 * barcode-freezer.ts - Freezer box grids and simple SVG barcode labels.
 */

import { normalizeInventoryIdentity, normalizeInventoryWell } from "./notebook-inventory";
import { inventoryStockHoldsTube } from "./inventory-stock-constraints";

export interface FreezerMapItem {
  id: string;
  path?: string;
  name?: string;
  freezer?: string;
  shelf?: string;
  box?: string;
  well?: string;
  barcode?: string;
  status?: string;
}

export interface FreezerMapInput {
  items: readonly FreezerMapItem[];
  freezer?: string;
  shelf?: string;
  box?: string;
  rows?: number;
  columns?: number;
}

export interface FreezerMapCell {
  well: string;
  row: string;
  column: number;
  item?: FreezerMapItem;
  conflicts: FreezerMapItem[];
  occupants?: FreezerMapItem[];
}

export interface FreezerMap {
  freezer?: string;
  shelf?: string;
  box?: string;
  rows: number;
  columns: number;
  cells: FreezerMapCell[];
  duplicateWells: string[];
  duplicateBarcodes: string[];
  warnings: string[];
}

export function buildFreezerMap(input: FreezerMapInput): FreezerMap {
  if (!input || typeof input !== "object") throw new Error("freezer map input is required");
  const scope = { freezer: clean(input.freezer), shelf: clean(input.shelf), box: clean(input.box) };
  const scopedFields = (["freezer", "shelf", "box"] as const)
    .filter(field => scope[field])
    .map(field => ({ field, key: normalizeInventoryIdentity(scope[field]) }));
  const scoped = input.items.filter(item => scopedFields.every(({ field, key }) => normalizeInventoryIdentity(clean(item[field])) === key));
  // With no declared size, grow the familiar 9 × 9 box to include its actual
  // wells. Explicit dimensions still constrain the map, including warnings.
  let actualRows = 9, actualColumns = 9;
  for (const item of scoped) {
    const well = normalizeInventoryWell(item.well);
    if (!well) continue;
    actualRows = Math.max(actualRows, well.charCodeAt(0) - 64);
    actualColumns = Math.max(actualColumns, Number(well.slice(1)));
  }
  const rows = clampInt(input.rows, actualRows, 1, 26);
  const columns = clampInt(input.columns, actualColumns, 1, 24);
  const byWell = new Map<string, FreezerMapItem[]>();
  const byBarcode = new Map<string, FreezerMapItem[]>();
  const warnings: string[] = [];
  for (const item of scoped) {
    const well = normalizeInventoryWell(item.well, rows, columns);
    if (!well) {
      warnings.push(`Item ${item.id || "(missing id)"} has no valid box well.`);
      continue;
    }
    const bucket = byWell.get(well) ?? [];
    bucket.push(item);
    byWell.set(well, bucket);
    const barcode = clean(item.barcode);
    if (barcode) {
      const barcodeBucket = byBarcode.get(barcode) ?? [];
      barcodeBucket.push(item);
      byBarcode.set(barcode, barcodeBucket);
    }
  }
  const cells: FreezerMapCell[] = [];
  for (let rowIndex = 0; rowIndex < rows; rowIndex++) {
    for (let column = 1; column <= columns; column++) {
      const row = String.fromCharCode(65 + rowIndex);
      const well = `${row}${column}`;
      // A depleted, archived or lost stock holds no tube: it never makes a shared well, and a live stock is shown first.
      const bucket = byWell.get(well) ?? [];
      const live = bucket.filter((item) => inventoryStockHoldsTube(item));
      cells.push({ well, row, column, item: live[0] ?? bucket[0], conflicts: live.slice(1), occupants: bucket });
    }
  }
  return {
    freezer: scope.freezer || undefined,
    shelf: scope.shelf || undefined,
    box: scope.box || undefined,
    rows,
    columns,
    cells,
    duplicateWells: [...byWell.entries()].filter(([, items]) => items.filter((item) => inventoryStockHoldsTube(item)).length > 1).map(([well]) => well),
    duplicateBarcodes: [...byBarcode.entries()].filter(([, items]) => items.filter((item) => inventoryStockHoldsTube(item)).length > 1).map(([barcode]) => barcode),
    warnings,
  };
}

export function buildBarcodeLabelSvg(value: string, label?: string): string {
  const cleanValue = typeof value === "string" ? value : "";
  if (!cleanValue.trim()) throw new Error("barcode value is required");
  if ([...cleanValue].some(char => !CODE39_ALPHABET.includes(char))) throw new Error("Code 39 cannot encode this barcode exactly; use uppercase A–Z, digits, spaces or - . $ / + %.");
  const bits = code39Bits(cleanValue);
  const width = Math.max(240, bits.length + 20);
  const height = 96;
  const barWidth = width / (bits.length + 20);
  const bars: string[] = [];
  // One rectangle per black run avoids antialiased seams inside wide bars.
  for (let start = 0; start < bits.length; start++) {
    if (!bits[start]) continue;
    let end = start + 1;
    while (bits[end]) end++;
    bars.push(`<rect x="${(10 + start) * barWidth}" y="16" width="${(end - start) * barWidth}" height="42" fill="currentColor"/>`);
    start = end - 1;
  }
  const barcodeText = escapeXml(cleanValue);
  const labelText = escapeXml(clean(label) || cleanValue);
  const hasName = labelText !== barcodeText;
  const caption = (text: string, y: number) => `<text x="${width / 2}" y="${y}" text-anchor="middle" font-family="monospace" font-size="12" fill="black" xml:space="preserve">${text}</text>`;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${hasName ? `${labelText}, ${barcodeText}` : barcodeText}">`,
    `<rect width="${width}" height="${height}" fill="white"/>`,
    `<g color="black">${bars.join("")}</g>`,
    hasName ? caption(labelText, 74) : "",
    caption(barcodeText, hasName ? 88 : 80),
    "</svg>",
  ].join("");
}

// Code 39 wide/narrow patterns (three wide elements in each nine-element symbol).
// Reference: https://github.com/zxing/zxing/blob/master/core/src/main/java/com/google/zxing/oned/Code39Reader.java
const CODE39_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-. $/+%";
const CODE39_PATTERNS = [
  0x034, 0x121, 0x061, 0x160, 0x031, 0x130, 0x070, 0x025, 0x124, 0x064,
  0x109, 0x049, 0x148, 0x019, 0x118, 0x058, 0x00d, 0x10c, 0x04c, 0x01c,
  0x103, 0x043, 0x142, 0x013, 0x112, 0x052, 0x007, 0x106, 0x046, 0x016,
  0x181, 0x0c1, 0x1c0, 0x091, 0x190, 0x0d0, 0x085, 0x184, 0x0c4, 0x0a8,
  0x0a2, 0x08a, 0x02a,
];

function code39Bits(value: string): number[] {
  const out: number[] = [];
  const patterns = [0x094, ...[...value].map(char => CODE39_PATTERNS[CODE39_ALPHABET.indexOf(char)]), 0x094];
  for (const pattern of patterns) {
    if (out.length) out.push(0); // Narrow inter-character gap.
    for (let element = 0; element < 9; element++) {
      const width = (pattern & (1 << (8 - element))) ? 2 : 1;
      for (let unit = 0; unit < width; unit++) out.push(element % 2 === 0 ? 1 : 0);
    }
  }
  return out;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
