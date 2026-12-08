import type { FoundFeature, LibraryFeature } from "./feature-library";
import type { Feature, Plasmid } from "./types";
// @ts-expect-error TS5097 -- direct Node tests use the explicit TypeScript path.
import { featureSequence, translate } from "./bio.ts";

/**
 * Coordinate-overlap detection for auto-annotate apply.
 *
 * Returns intersection-over-union of two closed integer intervals. Duplicate
 * annotation detection below uses reciprocal overlap so differently sized
 * features do not mask each other.
 */
export interface AutoAnnotateCoordinateContext {
  topology?: Plasmid["topology"];
  length?: number;
}

export function calculateAutoAnnotateIoU(
  a: { start: number; end: number },
  b: { start: number; end: number },
  context: AutoAnnotateCoordinateContext = {},
): number {
  const aSegments = coordinateSegments(a, context);
  const bSegments = coordinateSegments(b, context);
  let overlap = 0;
  for (const aSeg of aSegments) {
    for (const bSeg of bSegments) {
      const start = Math.max(aSeg.start, bSeg.start);
      const end = Math.min(aSeg.end, bSeg.end);
      if (end >= start) overlap += end - start + 1;
    }
  }
  if (overlap <= 0) return 0;
  const aLength = segmentLength(aSegments);
  const bLength = segmentLength(bSegments);
  const union = aLength + bLength - overlap;
  if (union <= 0) return 0;
  return overlap / union;
}

export function autoAnnotatePlasmidChangedSinceScan(scanned: Plasmid, live: Plasmid): boolean {
  return live.length !== scanned.length
    || live.topology !== scanned.topology
    || (live.sequence ?? "") !== (scanned.sequence ?? "");
}

export function formatAutoAnnotateHitName(hit: FoundFeature): string {
  return hit.identity === undefined
    ? hit.library.name
    : `${hit.library.name} (${(hit.identity * 100).toFixed(1)}% identity)`;
}

/** Stable identity for one library entry, including custom entries with the same name. */
export function autoAnnotateLibraryKey(library: Pick<LibraryFeature, "name" | "type" | "sequence">): string {
  const value = JSON.stringify([
    library.name.trim(), library.type.trim(), library.sequence.trim().toUpperCase(),
  ]);
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let i = 0; i < value.length; i++) {
    first = Math.imul(first ^ value.charCodeAt(i), 0x01000193);
    second = Math.imul(second ^ value.charCodeAt(i), 0x85ebca6b);
  }
  return `${(first >>> 0).toString(16).padStart(8, "0")}${(second >>> 0).toString(16).padStart(8, "0")}`;
}

export function formatAutoAnnotateHitNotes(hit: FoundFeature, source: "built-in" | "custom"): string {
  const lines = [`auto-annotate:${source}`, `auto-annotate-library-key:${autoAnnotateLibraryKey(hit.library)}`];
  if (hit.identity !== undefined) lines.push(`Variant: ${(hit.identity * 100).toFixed(1)}% identity`);
  return lines.join("\n");
}

/** Validate the matched bases, not the reference: fuzzy hits can contain indels
 * or premature stops even when the library's complete CDS is sound. */
export function autoAnnotateFeatureFromHit(hit: FoundFeature, plasmid: Plasmid, source: "built-in" | "custom"): Feature {
  const feature: Feature = {
    name: hit.library.name, type: hit.library.type,
    start: hit.start, end: hit.end, strand: hit.strand, color: hit.library.color,
    notes: formatAutoAnnotateHitNotes(hit, source),
  };
  if (hit.library.partial) feature.name += " (partial)";
  if (feature.type.toLowerCase() !== "cds") return feature;
  const bases = featureSequence(plasmid, feature) ?? "";
  const protein = translate(bases);
  const warnings: string[] = [];
  if (hit.library.partial || (hit.coverage ?? 1) < 1 || bases.length < hit.library.sequence.length) warnings.push("partial library match");
  if (bases.length % 3 !== 0) warnings.push("length is not a multiple of 3");
  if (!/^(ATG|GTG|TTG|CTG|ATT|ATC|ATA)/.test(bases)) warnings.push("missing start codon");
  if (!protein.endsWith("*")) warnings.push("missing terminal stop");
  const internalStops = (protein.replace(/\*$/, "").match(/\*/g) ?? []).length;
  if (internalStops) warnings.push(`${internalStops} internal stop${internalStops === 1 ? "" : "s"}`);
  if (!bases || /[^ACGT]/.test(bases)) warnings.push("incomplete coding sequence");
  if (warnings.length) {
    feature.type = "misc_feature";
    feature.name += internalStops ? " (CDS with internal stops)" : " (partial CDS)";
    feature.notes += `\nCDS not assigned: ${warnings.join("; ")}.`;
  } else if (source === "built-in") {
    // The complete curated CDS references use table 11, including GTG-start
    // lacI/rop. Preserve their initiator-Met rule when the annotation is saved.
    feature.notes += '\n[GenBank qualifier: ["transl_table","11"]]';
  }
  return feature;
}

export function autoAnnotateVariantLabel(notes: string | undefined): string | undefined {
  return notes?.match(/^Variant: (\d+(?:\.\d+)?% identity)$/m)?.[1];
}

/**
 * The inspector's Notes text: the feature's own note lines and the text of
 * each GenBank /note. The other qualifiers (/codon_start, /translation, /gene
 * and the rest) stay in the note's data and out of this field.
 */
export function visibleAutoAnnotateNotes(notes: string | undefined): string | undefined {
  if (!notes) return undefined;
  return notes.split(/\r?\n/).flatMap((line) => {
    if (line.startsWith("auto-annotate-") || line.startsWith("auto-annotate:")) return [];
    if (/^Variant: \d+(?:\.\d+)?% identity$/.test(line)) return [];
    if (line.startsWith("[GenBank coding context: ")) return [];
    if (line.startsWith("[GenBank inferred label: ") || line.startsWith("[GenBank feature key: ")) return [];
    const qualifier = genBankQualifierLine(line);
    if (!qualifier) return [line];
    return qualifier[0].toLowerCase() === "note" && qualifier.length === 2 ? [qualifier[1]] : [];
  }).join("\n").trim() || undefined;
}

/** A regulatory feature's GenBank /regulatory_class, such as "promoter". */
export function genBankRegulatoryClass(notes: string | undefined): string | undefined {
  for (const line of notes?.split(/\r?\n/) ?? []) {
    const qualifier = genBankQualifierLine(line);
    if (qualifier?.[0].toLowerCase() === "regulatory_class" && qualifier[1].trim()) {
      return qualifier[1].trim().replace(/_/g, " ");
    }
  }
  return undefined;
}

/** The qualifier on a `[GenBank qualifier: [...]]` line; null for any other line. */
function genBankQualifierLine(line: string): string[] | null {
  const qualifier = line.match(/^\[GenBank qualifier: (.+)\]$/);
  if (!qualifier) return null;
  try {
    const pair: unknown = JSON.parse(qualifier[1]);
    if (Array.isArray(pair) && pair.length >= 2 && typeof pair[0] === "string") return pair.map(String);
  } catch { /* An unrecognized qualifier line stays visible. */ }
  return null;
}

export function autoAnnotateFeatureMatchesHit(
  feature: Feature,
  hit: FoundFeature,
  context: AutoAnnotateCoordinateContext = {},
): boolean {
  if (feature.strand !== hit.strand) return false;
  const savedKey = feature.notes?.match(/^auto-annotate-library-key:([a-f0-9]{16})$/m)?.[1];
  if (feature.name === hit.library.name && savedKey && savedKey !== autoAnnotateLibraryKey(hit.library)) return false;
  const featureSegments = coordinateSegments(feature, context);
  const hitSegments = coordinateSegments(hit, context);
  let overlap = 0;
  for (const a of featureSegments) for (const b of hitSegments) {
    overlap += Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start) + 1);
  }
  const featureLength = segmentLength(featureSegments);
  const hitLength = segmentLength(hitSegments);
  if (featureLength > 0 && hitLength > 0
    && ((overlap / featureLength >= 0.9 && overlap / hitLength >= 0.9)
      // GenBank's curated short promoter may stop three bases before the
      // library signature (EF442785 T7: 4984..5000 vs 4984..5003).
      || (overlap / featureLength >= 0.8 && overlap / hitLength >= 0.8
        && Math.abs(feature.start - hit.start) <= 3 && Math.abs(feature.end - hit.end) <= 3))) return true;
  return false;
}

export type AutoAnnotateSelection =
  | { kind: "select" }
  | { kind: "existing"; feature: Feature; featureIndex: number }
  | { kind: "alternative"; name: string }
  | { kind: "partial" }
  | { kind: "duplicate"; message: string };

function annotationFamily(library: Pick<LibraryFeature, "name" | "type">): string | null {
  // A named gene's promoter is a complete regulatory feature, not a short
  // protein-family signature (for example the 105 bp AmpR promoter).
  if (!["cds", "misc_feature"].includes(library.type.toLowerCase())) return null;
  const name = library.name;
  if (/gfp|bfp|cfp|yfp|venus|cherry|scarlet|ruby|tomato|fluorescent protein/i.test(name)) return "fluorescent protein";
  if (/luciferase|nanoluc|\bluc\b/i.test(name)) return "luciferase";
  if (/ampr|kanr|cmr|hygr|puror|blastr|zeor|neor|tetr|specr|gentamicin|resistance/i.test(name)) return "resistance";
  return null;
}

function rangeLength(range: { start: number; end: number }, context: AutoAnnotateCoordinateContext): number {
  return segmentLength(coordinateSegments(range, context));
}

function reciprocalRegionOverlap(
  a: { start: number; end: number },
  b: { start: number; end: number },
  context: AutoAnnotateCoordinateContext,
): boolean {
  const aLength = rangeLength(a, context);
  const bLength = rangeLength(b, context);
  if (!aLength || !bLength) return false;
  const iou = calculateAutoAnnotateIoU(a, b, context);
  const shared = iou * (aLength + bLength) / (1 + iou);
  return shared / Math.min(aLength, bLength) >= 0.5;
}

function hitQuality(hit: FoundFeature, context: AutoAnnotateCoordinateContext): number {
  return rangeLength(hit, context) * (hit.identity ?? 1) * (hit.coverage ?? 1);
}

/** Keep family alternatives visible, but select only a full, best match in each region. */
export function planAutoAnnotateSelections(
  hits: readonly FoundFeature[],
  features: readonly Feature[],
  context: AutoAnnotateCoordinateContext = {},
): AutoAnnotateSelection[] {
  const hitFamilies = hits.map((hit) => annotationFamily(hit.library));
  const hitQualities = hits.map((hit) => hitQuality(hit, context));
  const selections: AutoAnnotateSelection[] = hits.map((hit, index) => {
    const existingIndex = features.findIndex((feature) => autoAnnotateFeatureMatchesHit(feature, hit, context));
    if (existingIndex >= 0) {
      return { kind: "existing", feature: features[existingIndex], featureIndex: existingIndex };
    }
    const family = hitFamilies[index];
    if (family) {
      const covered = features.find((feature) => feature.strand === hit.strand
        && feature.type.toLowerCase() === hit.library.type.toLowerCase()
        && reciprocalRegionOverlap(feature, hit, context));
      if (covered) return { kind: "alternative", name: covered.name };
      const quality = hitQualities[index];
      const better = hits.find((other, otherIndex) => otherIndex !== index
        && other.strand === hit.strand
        && hitFamilies[otherIndex] === family
        && reciprocalRegionOverlap(other, hit, context)
        && (hitQualities[otherIndex] > quality
          || (hitQualities[otherIndex] === quality && otherIndex < index)));
      if (better) return { kind: "alternative", name: better.library.name };
      if (hit.library.sequence.length < 150 || rangeLength(hit, context) < hit.library.sequence.length / 2) {
        return { kind: "partial" };
      }
    } else if (rangeLength(hit, context) < hit.library.sequence.length / 2) {
      return { kind: "partial" };
    }
    return { kind: "select" };
  });
  const selected = [...features];
  return selections.map((selection, index) => {
    if (selection.kind !== "select") return selection;
    const hit = hits[index];
    const covered = selected.find((feature) => autoAnnotateFeatureMatchesHit(feature, hit, context));
    if (covered) return { kind: "duplicate", message: skippedHitMessage(hit, covered, context) };
    selected.push(featureFromHit(hit));
    return selection;
  });
}

export function filterAutoAnnotateHitsAgainstLiveFeatures(
  hits: readonly FoundFeature[],
  liveFeatures: readonly Feature[],
  context: AutoAnnotateCoordinateContext = {},
): { toAdd: FoundFeature[]; skippedOverlap: number; skippedMessages: string[] } {
  const features = [...liveFeatures];
  const toAdd: FoundFeature[] = [];
  let skippedOverlap = 0;
  const skippedMessages: string[] = [];
  for (const hit of hits) {
    const alreadyCovered = features.find((feature) => autoAnnotateFeatureMatchesHit(feature, hit, context));
    if (alreadyCovered) {
      skippedOverlap += 1;
      skippedMessages.push(skippedHitMessage(hit, alreadyCovered, context));
      continue;
    }
    features.push(featureFromHit(hit));
    toAdd.push(hit);
  }
  return { toAdd, skippedOverlap, skippedMessages };
}

function skippedHitMessage(hit: FoundFeature, feature: Feature, context: AutoAnnotateCoordinateContext): string {
  const reason = calculateAutoAnnotateIoU(feature, hit, context) === 1 ? "same span as" : "overlaps";
  return `Skipped ${hit.library.name}: ${reason} ${feature.name}.`;
}

function featureFromHit(hit: FoundFeature): Feature {
  return {
    name: hit.library.name,
    type: hit.library.type,
    start: hit.start,
    end: hit.end,
    strand: hit.strand,
    color: hit.library.color,
    notes: formatAutoAnnotateHitNotes(hit, "built-in"),
  };
}

type CoordinateSegment = { start: number; end: number };

function circularLength(context: AutoAnnotateCoordinateContext): number | null {
  if (context.topology !== "circular") return null;
  const length = Math.trunc(Number(context.length));
  return Number.isFinite(length) && length > 0 ? length : null;
}

function coordinateSegments(
  range: { start: number; end: number },
  context: AutoAnnotateCoordinateContext,
): CoordinateSegment[] {
  const length = circularLength(context);
  const start = normalizedCoordinate(range.start, length);
  const end = normalizedCoordinate(range.end, length);
  if (start == null || end == null) return [];
  if (length != null && start > end) {
    return [
      { start, end: length },
      { start: 1, end },
    ];
  }
  if (end < start) return [];
  return [{ start, end }];
}

function normalizedCoordinate(value: number, length: number | null): number | null {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return null;
  if (length == null) return n;
  return Math.max(1, Math.min(length, n));
}

function segmentLength(segments: readonly CoordinateSegment[]): number {
  return segments.reduce((sum, segment) => sum + Math.max(0, segment.end - segment.start + 1), 0);
}
