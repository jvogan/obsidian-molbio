import { portableSourcePathReason } from "../portable-path";
import { computeVaultRevision, isVaultRevision, type VaultRevision } from "../vault-revision";
import { extractRange, reverseComplement, translate, translateCds, translateFeatureForAction } from "./bio";
import { positiveModulo, splitCircularInclusive, toBase1, wrapBase1 } from "./coordinates";
import { plasmidDisplayFeatures } from "./display-features";
import type { MsaSequenceInput } from "./msa-input-preparation";
import type { MsaSourceRevision } from "./msa-source-revisions";
import { projectMultipartMapParts } from "./multipart-display";
import {
  hashPinnedDna, normalizeStoredFilePins, resolvePinnedCds,
  type StoredFileTranslationPins, type StoredTranslationPin,
} from "./translation-pins";
import type { Feature, Plasmid, Strand } from "./types";

export interface MsaAnnotationNote {
  plasmid: Plasmid;
  revision: VaultRevision;
}

/** Coordinates are 1-based and inclusive. Offsets index the ungapped row from zero. */
export interface MsaRowBinding extends MsaAnnotationNote {
  path: string;
  source: MsaSourceRevision;
  row: MsaSequenceInput;
  reverse: boolean;
  /** Source base at the first non-gap column. */
  firstBase: number;
  /** Alignment column of each residue, in screen order. */
  columns: Uint32Array;
}

export type MsaRowFrame = 1 | 2 | 3 | -1 | -2 | -3;

export interface MsaRowFeature {
  /** Original annotation in source coordinates. A joined part is display-only. */
  feature: Feature;
  strand: Strand;
  start: number;
  end: number;
}

export interface MsaRowTranslation {
  pin: StoredTranslationPin;
  frame: MsaRowFrame;
  codons: {
    start: number; end: number; sourceColumns: number[];
    aa: string; codon: string; isStop: boolean;
  }[];
}

export interface MsaRowAnnotations {
  features: MsaRowFeature[];
  translations: MsaRowTranslation[];
}

export function msaSourceInputRevision(
  plasmid: Pick<Plasmid, "sequence" | "topology">,
  range?: { start: number; end: number },
): VaultRevision {
  return computeVaultRevision(JSON.stringify([
    (plasmid.sequence ?? "").replace(/\s/g, "").toUpperCase(),
    plasmid.topology,
    range ? [range.start, range.end] : null,
  ]));
}

function isNoteSource(raw: unknown): raw is MsaSourceRevision {
  if (!raw || typeof raw !== "object") return false;
  const { path, revision, binary, inputRevision, range, rowName } = raw as Partial<MsaSourceRevision>;
  return binary === undefined && typeof path === "string" && /\.md$/i.test(path)
    && path === path.trim() && !path.includes("\\") && !portableSourcePathReason(path)
    && isVaultRevision(revision) && (inputRevision === undefined || isVaultRevision(inputRevision))
    && (range === undefined || !!(toBase1(range?.start) && toBase1(range?.end)))
    && (rowName === undefined || (typeof rowName === "string" && !!rowName.trim()));
}

/** Only request exact vault paths claimed by the report. */
export function msaAnnotationPaths(sources: unknown): string[] {
  return Array.isArray(sources) ? [...new Set(sources.filter(isNoteSource).map(source => source.path))] : [];
}

/** Undo preparation in the opposite order to the aligner. */
function originalDna(row: MsaSequenceInput): string | null {
  if (row.orientation !== undefined && row.orientation !== "forward" && row.orientation !== "reverse-complement") return null;
  if (!/^[ACGTNRYSWKMBDHV.-]+$/i.test(row.sequence)) return null;
  const sequence = row.sequence.replace(/[-.]/g, "").toUpperCase();
  const rotation = row.rotation ?? 0;
  if (!Number.isSafeInteger(rotation) || rotation < 0 || rotation >= sequence.length) return null;
  const oriented = rotation ? sequence.slice(-rotation) + sequence.slice(0, -rotation) : sequence;
  return row.orientation === "reverse-complement" ? reverseComplement(oriented) : oriented;
}

function validatedDna(source: MsaSourceRevision, note: MsaAnnotationNote): string | null {
  const { plasmid, revision } = note;
  if (!isVaultRevision(revision) || !plasmid.sequence || plasmid.length !== plasmid.sequence.length) return null;
  if ((plasmid.topology !== "circular" && plasmid.topology !== "linear")
    || !/^[ACGTNRYSWKMBDHV]+$/i.test(plasmid.sequence)) return null;
  const { range, inputRevision } = source;
  if (inputRevision === undefined ? revision !== source.revision : msaSourceInputRevision(plasmid, range) !== inputRevision) return null;
  if (range && !splitCircularInclusive(range.start, range.end, plasmid.length)) return null;
  return extractRange(plasmid, range?.start ?? 1, range?.end ?? plasmid.length, 1)?.toUpperCase() ?? null;
}

/**
 * Named claims survive reordered output and distinguish identical inputs. Older
 * reports only record paths and ranges. For those, require a unique match in
 * both directions after checking the entire ungapped input, never row order,
 * a basename, or a substring of a longer plasmid.
 */
export function resolveMsaRowBindings(
  rows: readonly MsaSequenceInput[], sources: unknown, notes: ReadonlyMap<string, MsaAnnotationNote>,
): (MsaRowBinding | null)[] {
  const result: (MsaRowBinding | null)[] = rows.map(() => null);
  if (!Array.isArray(sources)) return result;
  const named = sources.some(source => source?.rowName !== undefined);
  const inputs = rows.map(originalDna);
  const candidates = new Map<string, { source: MsaSourceRevision; note: MsaAnnotationNote; dna: string } | null>();
  for (const source of sources) {
    if (!isNoteSource(source)) {
      // A missing sibling must not turn an ambiguous legacy match into a writable row.
      if (!named && typeof source?.path === "string" && /\.md$/i.test(source.path) && !source.binary) return result;
      if (typeof source?.rowName === "string") candidates.set(source.rowName, null);
      continue;
    }
    if (named && !source.rowName) continue;
    const note = notes.get(source.path);
    const dna = note && validatedDna(source, note);
    if (!note || !dna) {
      if (!named) return result;
      candidates.set(source.rowName!, null);
      continue;
    }
    const key = source.rowName ?? dna;
    candidates.set(key, candidates.has(key) ? null : { source, note, dna });
  }
  for (const [index, row] of rows.entries()) {
    const input = inputs[index];
    if (!input) continue;
    const candidate = candidates.get(named ? row.name : input);
    if (!candidate || candidate.dna !== input) continue;
    if (rows.some((other, i) => i !== index && (other.name === row.name || (!named && inputs[i] === input)))) continue;
    const { source, note, dna } = candidate;
    const rotation = row.rotation ?? 0;
    // Extracted regions are linear inputs, including regions crossing the origin.
    if (rotation && (source.range || note.plasmid.topology !== "circular")) continue;
    const reverse = row.orientation === "reverse-complement";
    const firstBase = reverse ? (source.range?.end ?? note.plasmid.length) - rotation
      : (source.range?.start ?? 1) + rotation;
    const columns = new Uint32Array(dna.length);
    for (let col = 0, i = 0; col < row.sequence.length; col++) {
      if (row.sequence[col] !== "-" && row.sequence[col] !== ".") columns[i++] = col + 1;
    }
    result[index] = { plasmid: note.plasmid, revision: note.revision, path: source.path, row, source, reverse, firstBase, columns };
  }
  return result;
}

/** The unaligned offset may be beyond the last displayed residue of a cropped row. */
function rowOffset(binding: MsaRowBinding, base: number): number {
  const delta = base - binding.firstBase;
  return positiveModulo(binding.reverse ? -delta : delta, binding.plasmid.length);
}

function lowerBound(columns: Uint32Array, column: number): number {
  let low = 0, high = columns.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (columns[mid] < column) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Skip edge and interior gaps. A gap-only selection has no underlying range. */
export function sourceRangeForMsaColumns(binding: MsaRowBinding, start: number, end: number): {
  start: number; end: number; strand: 1 | -1; length: number;
} | null {
  const { columns, row, reverse, firstBase, plasmid } = binding;
  if (!toBase1(start, row.sequence.length) || !toBase1(end, row.sequence.length) || start > end) return null;
  const left = lowerBound(columns, start), right = lowerBound(columns, end + 1) - 1;
  if (left > right) return null;
  return {
    start: wrapBase1(firstBase + (reverse ? -right : left), plasmid.length),
    end: wrapBase1(firstBase + (reverse ? -left : right), plasmid.length),
    strand: reverse ? -1 : 1,
    length: right - left + 1,
  };
}

/** Keep the preview's reading phase. The MSA counts from the whole row's 5′
 * end, while the Workbench stores a frame relative to the selected interval. */
export function msaTranslationPin(
  binding: MsaRowBinding, start: number, end: number, frame: MsaRowFrame,
): StoredTranslationPin | null {
  const range = sourceRangeForMsaColumns(binding, start, end);
  if (!range || ![1, 2, 3, -1, -2, -3].includes(frame)) return null;
  const reverse = binding.reverse !== (frame < 0);
  const offset = rowOffset(binding, reverse ? range.end : range.start);
  const before = frame < 0 ? binding.columns.length - offset - 1 : offset;
  const skip = positiveModulo(Math.abs(frame) - 1 - before, 3);
  if (range.length < skip + 3) return null;
  const dna = extractRange(binding.plasmid, range.start, range.end, 1);
  if (!dna) return null;
  return {
    source: "plain", start: range.start, end: range.end, strand: reverse ? "-" : "+",
    frame: (skip + 1) as StoredTranslationPin["frame"], dnaHash: hashPinnedDna(dna),
  };
}

function projectFeatures(binding: MsaRowBinding): MsaRowFeature[] {
  const { plasmid, columns, reverse } = binding;
  const features: MsaRowFeature[] = [];
  for (const feature of plasmidDisplayFeatures(projectMultipartMapParts(plasmid))) {
    const span = splitCircularInclusive(feature.start, feature.end, plasmid.length);
    if (!span || (span.wrapsOrigin && plasmid.topology !== "circular")) continue;
    const strand = reverse && feature.strand ? (feature.strand === 1 ? -1 : 1) : feature.strand;
    const first = rowOffset(binding, reverse ? feature.end : feature.start);
    // A feature crossing the displayed cut has one piece at each end.
    for (const origin of [first - plasmid.length, first]) {
      const lo = Math.max(0, origin), hi = Math.min(columns.length, origin + span.length);
      if (lo < hi) features.push({ feature, strand, start: columns[lo], end: columns[hi - 1] });
    }
  }
  return features;
}

function projectTranslation(binding: MsaRowBinding, pin: StoredTranslationPin): MsaRowTranslation | null {
  const { plasmid, columns } = binding;
  const dna = extractRange(plasmid, pin.start, pin.end, 1);
  if (!dna || (pin.dnaHash && pin.dnaHash !== hashPinnedDna(dna))) return null;
  const reverse = pin.strand === "-";
  let sequence: string, protein: string, skip: number;
  if (pin.source === "cds") {
    const match = resolvePinnedCds(plasmid.features, pin.start, pin.end, reverse ? "reverse" : "forward", pin.featureId);
    if (!match) return null;
    const translated = translateFeatureForAction(plasmid, match.feature);
    if (!translated.ok) return null;
    ({ sequence, protein } = translated);
    skip = translated.appliedRules.codonStart - 1;
  } else {
    sequence = reverse ? reverseComplement(dna) : dna;
    skip = pin.frame - 1;
    protein = pin.table ? translateCds(sequence, {
      codonStart: pin.frame, translTable: pin.table, partialStart: !pin.initiator, includeTerminalStop: true,
    }) : translate(sequence.slice(skip));
  }

  // Translate in the source's coding direction before clipping. A codon may
  // straddle gaps or the alignment cut, but all three bases must be present.
  const backwards = binding.reverse !== reverse;
  const first = rowOffset(binding, reverse ? pin.end : pin.start);
  const step = backwards ? -1 : 1;
  const codons: MsaRowTranslation["codons"] = [];
  let frame: MsaRowFrame | undefined;
  for (let i = 0; i < protein.length; i++) {
    const at = skip + i * 3;
    const offset = positiveModulo(first + step * at, plasmid.length);
    const a = columns[offset], b = columns[positiveModulo(offset + step, plasmid.length)];
    const c = columns[positiveModulo(offset + 2 * step, plasmid.length)];
    if (!a || !b || !c) continue;
    frame ??= (step * (1 + (backwards ? columns.length - 1 - offset : offset) % 3)) as MsaRowFrame;
    const sourceColumns = [a, b, c].sort((left, right) => left - right);
    const aa = protein[i];
    codons.push({ start: sourceColumns[0], end: sourceColumns[2], sourceColumns,
      codon: sequence.slice(at, at + 3), aa, isStop: aa === "*" });
  }
  if (!frame) return null;
  codons.sort((a, b) => a.start - b.start);
  return { pin, frame, codons };
}

export function projectMsaRowAnnotations(binding: MsaRowBinding, pins?: StoredFileTranslationPins | null): MsaRowAnnotations {
  const features = projectFeatures(binding);
  const translations: MsaRowTranslation[] = [];
  const stored = normalizeStoredFilePins(pins);
  if (stored && stored.length === binding.plasmid.length && stored.topology === binding.plasmid.topology) {
    for (const pin of stored.pins) {
      const projected = projectTranslation(binding, pin);
      if (projected) translations.push(projected);
    }
  }
  return { features, translations };
}
