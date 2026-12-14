/**
 * primer3.ts - Minimal Primer3 Boulder-IO builder and parser.
 *
 * Primer3 remains an optional local adapter. This module only handles the
 * stable text format so UI, module reports, and agents can review output
 * before anything is saved to the primer library.
 */

export interface Primer3BuildInput {
  sequenceId: string;
  template: string;
  target?: [number, number];
  productSizeRange?: string;
  numReturn?: number;
  primerOptSize?: number;
  primerMinSize?: number;
  primerMaxSize?: number;
  primerOptTm?: number;
  primerMinTm?: number;
  primerMaxTm?: number;
}

export interface Primer3Primer {
  sequence: string;
  start?: number;
  length?: number;
  tm?: number;
  gcPercent?: number;
  selfAnyTh?: number;
  selfEndTh?: number;
  hairpinTh?: number;
}

export interface Primer3Pair {
  index: number;
  productSize?: number;
  penalty?: number;
  left?: Primer3Primer;
  right?: Primer3Primer;
}

export interface Primer3ParseResult {
  sequenceId?: string;
  pairs: Primer3Pair[];
  warnings: string[];
  raw: Record<string, string>;
}

export function buildPrimer3BoulderInput(input: Primer3BuildInput): string {
  if (!input || typeof input !== "object") {
    throw new TypeError("Primer3 input must be an object.");
  }
  const sequenceId = clean(input.sequenceId) || "molbio-template";
  assertBoulderLineValue("sequenceId", sequenceId);
  const rawTemplate = clean(input.template);
  const template = rawTemplate.replace(/[\s\d]/g, "").toUpperCase().replace(/U/g, "T");
  if (!template) {
    // Differentiate empty input vs input that contained only non-letter characters
    // (digits, whitespace, punctuation, FASTA headers without sequence). This
    // helps callers diagnose mangled FASTA / pasted spreadsheets / etc.
    throw new Error(
      rawTemplate.length === 0
        ? "template sequence is required (received empty string)"
        : `template sequence is empty after stripping non-letter characters (received ${rawTemplate.length}-char input with no A–Z letters)`,
    );
  }
  const invalidTemplateIndex = template.search(/[^ACGTNRYSWKMBDHV]/);
  if (invalidTemplateIndex >= 0) {
    throw new Error(
      `template sequence contains unsupported character '${template[invalidTemplateIndex]}' `
      + `at normalized position ${invalidTemplateIndex + 1}; expected DNA IUPAC bases only`,
    );
  }
  const productSizeRange = clean(input.productSizeRange) || "100-1000";
  assertProductSizeRange(productSizeRange);
  const primerOptSize = clampInt(input.primerOptSize, 20, 10, 60);
  const primerMinSize = clampInt(input.primerMinSize, 18, 10, 60);
  const primerMaxSize = clampInt(input.primerMaxSize, 27, 10, 80);
  if (primerMinSize > primerOptSize || primerOptSize > primerMaxSize) {
    throw new RangeError("Primer3 sizes must satisfy primerMinSize <= primerOptSize <= primerMaxSize.");
  }
  const primerOptTm = clampNumber(input.primerOptTm, 60, 30, 90);
  const primerMinTm = clampNumber(input.primerMinTm, 57, 30, 90);
  const primerMaxTm = clampNumber(input.primerMaxTm, 63, 30, 90);
  if (primerMinTm > primerOptTm || primerOptTm > primerMaxTm) {
    throw new RangeError("Primer3 Tm values must satisfy primerMinTm <= primerOptTm <= primerMaxTm.");
  }
  const lines = [
    ["SEQUENCE_ID", sequenceId],
    ["SEQUENCE_TEMPLATE", template],
    ["PRIMER_TASK", "generic"],
    ["PRIMER_PICK_LEFT_PRIMER", "1"],
    ["PRIMER_PICK_RIGHT_PRIMER", "1"],
    ["PRIMER_NUM_RETURN", String(clampInt(input.numReturn, 5, 1, 50))],
    ["PRIMER_PRODUCT_SIZE_RANGE", productSizeRange],
    ["PRIMER_OPT_SIZE", String(primerOptSize)],
    ["PRIMER_MIN_SIZE", String(primerMinSize)],
    ["PRIMER_MAX_SIZE", String(primerMaxSize)],
    ["PRIMER_OPT_TM", String(primerOptTm)],
    ["PRIMER_MIN_TM", String(primerMinTm)],
    ["PRIMER_MAX_TM", String(primerMaxTm)],
  ];
  if (input.target) {
    if (
      !Array.isArray(input.target)
      || input.target.length !== 2
      || !Number.isSafeInteger(input.target[0])
      || !Number.isSafeInteger(input.target[1])
      || input.target[0] < 0
      || input.target[1] < 1
      || input.target[0] + input.target[1] > template.length
    ) {
      throw new RangeError(
        `Primer3 target must be [zero-based start, positive length] within the ${template.length}-base template.`,
      );
    }
    lines.push(["SEQUENCE_TARGET", `${input.target[0]},${input.target[1]}`]);
  }
  return `${lines.map(([key, value]) => `${key}=${value}`).join("\n")}\n=\n`;
}

export function parsePrimer3Output(text: string): Primer3ParseResult {
  const raw: Record<string, string> = Object.create(null) as Record<string, string>;
  const warnings: string[] = [];
  const lines = String(text ?? "").split(/\r?\n/);
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    if (!line.trim() || line.trim() === "=") continue;
    const idx = line.indexOf("=");
    if (idx < 0) {
      // 1-based line numbers for human-readable diagnostics.
      warnings.push(`Skipped malformed Primer3 line ${lineIdx + 1}: ${line}`);
      continue;
    }
    raw[line.slice(0, idx)] = line.slice(idx + 1);
  }
  const pairIndexes = new Set<number>();
  for (const key of Object.keys(raw)) {
    const match = key.match(/^PRIMER_(LEFT|RIGHT|PAIR)_(\d+)_/);
    if (match) pairIndexes.add(Number(match[2]));
  }
  const pairs = [...pairIndexes].sort((a, b) => a - b).map((index) => buildPair(index, raw));
  const error = raw.PRIMER_ERROR;
  if (error) warnings.push(error);
  return { sequenceId: raw.SEQUENCE_ID, pairs, warnings, raw };
}

export function primer3PairToPrimerRecords(result: Primer3ParseResult): Array<{ name: string; sequence: string; role: "forward" | "reverse"; pairIndex: number; tm?: number; gcPercent?: number }> {
  const out: Array<{ name: string; sequence: string; role: "forward" | "reverse"; pairIndex: number; tm?: number; gcPercent?: number }> = [];
  for (const pair of result.pairs) {
    if (pair.left?.sequence) out.push({ name: `${result.sequenceId ?? "primer3"}_${pair.index}_F`, sequence: pair.left.sequence, role: "forward", pairIndex: pair.index, tm: pair.left.tm, gcPercent: pair.left.gcPercent });
    if (pair.right?.sequence) out.push({ name: `${result.sequenceId ?? "primer3"}_${pair.index}_R`, sequence: pair.right.sequence, role: "reverse", pairIndex: pair.index, tm: pair.right.tm, gcPercent: pair.right.gcPercent });
  }
  return out;
}

function buildPair(index: number, raw: Record<string, string>): Primer3Pair {
  return {
    index,
    productSize: num(raw[`PRIMER_PAIR_${index}_PRODUCT_SIZE`]),
    penalty: num(raw[`PRIMER_PAIR_${index}_PENALTY`]),
    left: buildPrimer("LEFT", index, raw),
    right: buildPrimer("RIGHT", index, raw),
  };
}

function buildPrimer(side: "LEFT" | "RIGHT", index: number, raw: Record<string, string>): Primer3Primer | undefined {
  const sequence = raw[`PRIMER_${side}_${index}_SEQUENCE`];
  if (!sequence) return undefined;
  const loc = raw[`PRIMER_${side}_${index}`]?.split(",").map((v) => Number(v));
  return {
    sequence,
    start: loc && Number.isFinite(loc[0]) ? loc[0] : undefined,
    length: loc && Number.isFinite(loc[1]) ? loc[1] : undefined,
    tm: num(raw[`PRIMER_${side}_${index}_TM`]),
    gcPercent: num(raw[`PRIMER_${side}_${index}_GC_PERCENT`]),
    selfAnyTh: num(raw[`PRIMER_${side}_${index}_SELF_ANY_TH`]),
    selfEndTh: num(raw[`PRIMER_${side}_${index}_SELF_END_TH`]),
    hairpinTh: num(raw[`PRIMER_${side}_${index}_HAIRPIN_TH`]),
  };
}

function num(value: string | undefined): number | undefined {
  if (value == null || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function assertBoulderLineValue(field: string, value: string): void {
  if (/[\r\n\0]/.test(value) || value === "=") {
    throw new Error(`Primer3 ${field} must be a single Boulder-IO line value.`);
  }
}

function assertProductSizeRange(value: string): void {
  assertBoulderLineValue("productSizeRange", value);
  const ranges = value.trim().split(/\s+/);
  if (ranges.length === 0 || ranges.some((range) => {
    const match = range.match(/^(\d+)-(\d+)$/);
    if (!match) return true;
    const min = Number(match[1]);
    const max = Number(match[2]);
    return !Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 1 || min > max;
  })) {
    throw new RangeError('Primer3 productSizeRange must use "min-max" pairs with min <= max.');
  }
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}
