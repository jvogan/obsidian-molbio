/**
 * gibson-utils.ts — pure helpers extracted from gibson-assembly-modal.ts
 * so they can be unit-tested without bundling the whole modal chain.
 *
 * Keep this file Obsidian-free: it's imported by both the modal (which
 * is Obsidian-bound) and the unit tests (which can't load Obsidian).
 * Adding an `import { … } from "obsidian"` here will reintroduce the
 * transitive bundle pain the helper extraction was meant to avoid.
 */

import type { AssemblyFragment, AssemblyResult } from "../plasmid/gibson";
// @ts-expect-error TS5097 -- this helper also runs directly in Node tests.
import { reverseComplement } from "../plasmid/bio.ts";
import type { EndpointPrimerOptions } from "../plasmid/primer-tails";

export interface GibsonRangeInfo {
  start: number;
  end: number;
  length: number;
}

export type GibsonRangeResult =
  | { ok: true; range: GibsonRangeInfo }
  | { ok: false; error: string };

/** Validate an optional 1-based inclusive range against a source plasmid. */
export function resolveGibsonRange(
  startValue: number,
  endValue: number,
  sourceLength: number,
  topology: "linear" | "circular",
): GibsonRangeResult {
  if (!Number.isSafeInteger(sourceLength) || sourceLength < 1) {
    return { ok: false, error: "The source length is invalid." };
  }
  const start = startValue === 0 ? 1 : startValue;
  const end = endValue === 0 ? sourceLength : endValue;
  if (!Number.isSafeInteger(start) || start < 1 || start > sourceLength) {
    return { ok: false, error: `Start must be between 1 and ${sourceLength.toLocaleString()} bp.` };
  }
  if (!Number.isSafeInteger(end) || end < 1 || end > sourceLength) {
    return { ok: false, error: `End must be between 1 and ${sourceLength.toLocaleString()} bp.` };
  }
  if (start > end && topology !== "circular") {
    return { ok: false, error: "Start after end is only valid for a circular source." };
  }
  return {
    ok: true,
    range: {
      start,
      end,
      length: start <= end ? end - start + 1 : sourceLength - start + 1 + end,
    },
  };
}

export interface GibsonFragmentNamingProvenance {
  sourceTopology?: "linear" | "circular";
  isPcrProduct: boolean;
  wholeSource?: boolean;
  assemblyRole?: "backbone" | "insert";
  /** A private source's name stays out of the proposed product name. */
  sourcePrivate?: boolean;
  /** Source top strand, the span selected from it, and its direction. */
  sourceSequence?: string;
  region?: { kind: string; start?: number; end?: number };
  orientation?: string;
}

/** Assert roles only when explicitly chosen or unambiguous non-PCR provenance supports them. */
export function gibsonBackboneIndex(
  fragments: readonly unknown[],
  provenance: readonly GibsonFragmentNamingProvenance[] = [],
): number {
  const explicitBackbones = fragments.flatMap((_fragment, index) => provenance[index]?.assemblyRole === "backbone" ? [index] : []);
  const circularIndexes = fragments.flatMap((_fragment, index) => {
    const source = provenance[index];
    return source?.sourceTopology === "circular" && !source.isPcrProduct && source.assemblyRole !== "insert" ? [index] : [];
  });
  return explicitBackbones.length === 1 ? explicitBackbones[0]
    : explicitBackbones.length === 0 && circularIndexes.length === 1 ? circularIndexes[0] : -1;
}

/**
 * Number a Gibson product from its backbone. Product base 1 is the
 * backbone's base 1 when the assembly keeps it. When the replaced region
 * covers base 1, it is the first backbone base after that region (the
 * lowest-numbered base kept). Undefined, so fragment 1 still starts the
 * product, when it already starts with that base, or when there is no single
 * forward backbone whose selected bases appear once in its fragment (after
 * any PCR tail).
 */
export function gibsonBackboneOrigin(
  fragments: readonly { sequence: string }[],
  provenance: readonly GibsonFragmentNamingProvenance[],
): { fragment: number; base: number } | undefined {
  const index = gibsonBackboneIndex(fragments, provenance);
  const { sourceSequence, region, orientation } = provenance[index] ?? {};
  if (!sourceSequence || orientation !== "forward") return undefined;
  const full = sourceSequence.toUpperCase();
  const { kind, start = 0, end = 0 } = region ?? {};
  const wraps = kind === "range" && start > end;
  const selected = kind === "full-note" ? full
    : kind === "range" ? wraps ? full.slice(start - 1) + full.slice(0, end) : full.slice(start - 1, end) : "";
  const fragment = fragments[index].sequence.toUpperCase();
  const at = selected ? fragment.indexOf(selected) : -1;
  const base = at + 1 + (wraps ? full.length - start + 1 : 0);
  if (at < 0 || fragment.indexOf(selected, at + 1) >= 0 || (!index && base === 1)) return undefined;
  return { fragment: index, base };
}

/** Name the insert in its backbone when the roles are known. */
export function defaultGibsonConstructName(
  fragments: readonly { name: string }[],
  provenance: readonly GibsonFragmentNamingProvenance[] = [],
): string {
  if (fragments.length < 2) return fragments[0]?.name.trim() || "Assembly";
  const backboneIndex = gibsonBackboneIndex(fragments, provenance);
  const displayName = (name: string): string => name
    .replace(/(?:[_ -]?PCR[_ -]?\d+[_ -]?\d+bp)$/i, "")
    .replace(/[_ -]*assembly$/i, "")
    .trim()
    // Underscores are generated separators; a hyphen belongs to the name
    // ("pET-28a(+)") and stays.
    .replace(/_+/g, " ");
  // A private source's name gives way to its role word.
  const name = (index: number): string => provenance[index]?.sourcePrivate ? "" : displayName(fragments[index].name);
  if (backboneIndex < 0) return `Gibson assembly of ${fragments.map((_fragment, index) => name(index) || "Fragment").join(" + ")}`;
  const insert = fragments
    .map((_fragment, index) => index === backboneIndex ? "" : name(index))
    .filter(Boolean)
    .join(" + ") || "Insert";
  return `${insert} in ${name(backboneIndex) || "Backbone"}`;
}

export interface GibsonRecoveredPrimerPair {
  overlapLength?: number;
  forwardTailLength?: number;
  reverseTailLength?: number;
  forwardAnnealingTm?: number;
  reverseAnnealingTm?: number;
  warnings?: string[];
  fragmentIndex: number;
  fragmentId: string;
  templateName: string;
  templateLength: number;
  productName: string;
  productLength: number;
  forwardPrimer: string;
  reversePrimer: string;
}

/**
 * Minimal duck-type for `dedupePlasmidsByPath` — captures only the field
 * the helper reads. Declared structurally so the helper accepts both the
 * full `VaultPlasmid` (vault-utils.ts) and any other path-bearing record
 * a future caller might pass in.
 */
export interface HasPath {
  readonly path: string;
}

/**
 * Minimal, Obsidian-free shape used to decide whether removing a Gibson row
 * would discard user work. The optional preload fields let the modal protect
 * PCR/digest handoffs even before their values have been persisted as a form
 * draft.
 */
export interface GibsonFragmentContentState {
  readonly source: string;
  readonly customSeq: string;
  readonly customName: string;
  readonly rangeStart: number;
  readonly rangeEnd: number;
  readonly reverseComplement?: boolean;
  readonly preloadedFeatures?: readonly unknown[];
  readonly preloadedSourceFile?: unknown;
}

/**
 * Return true unless a fragment row is genuinely untouched. Selecting a
 * source, entering a name/sequence/range, or receiving a preloaded handoff all
 * count as meaningful work and therefore require confirmation before removal.
 */
export function hasMeaningfulGibsonFragmentContent(
  fragment: GibsonFragmentContentState,
): boolean {
  return Boolean(
    fragment.source.trim()
    || fragment.customSeq.trim()
    || fragment.customName.trim()
    || fragment.reverseComplement
    || fragment.rangeStart !== 0
    || fragment.rangeEnd !== 0
    || (fragment.preloadedFeatures?.length ?? 0) > 0
    || fragment.preloadedSourceFile,
  );
}

/**
 * Deduplicate a list of path-bearing records (e.g. VaultPlasmid) by `path`,
 * preserving the first occurrence of each path.
 *
 * The Gibson assembly modal's Source dropdown
 * iterates `availablePlasmids` (the resolved output of `loadVaultPlasmids`).
 * When a vault scan returns the same plasmid note twice in one cycle (e.g.
 * a transient cache + fresh-read overlap during a vault refresh, or the
 * background warm-up colliding with a Modal.onOpen() scan), the dropdown
 * paints the same option multiple times. Path is the primary key for a
 * VaultPlasmid (TFile.path is unique per vault — see vault-utils.ts), so
 * path-based dedupe is complete in practice.
 *
 * Content-hash dedupe is unnecessary because every VaultPlasmid produced by
 * `loadVaultPlasmids()` carries a non-optional `path: string`. Distinct
 * paths imply distinct vault notes — even if their underlying sequences
 * happen to be identical, they're separate notes from the user's
 * perspective and shouldn't be silently merged (that would hide a
 * legitimate vault state from the user).
 *
 * Returns a fresh array; the input is not mutated. First-occurrence wins,
 * so if a stale + fresh read race produces two entries with the same path
 * but different `name`/etc., the first entry's full record survives.
 */
export function dedupePlasmidsByPath<T extends HasPath>(
  plasmids: readonly T[],
): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const vp of plasmids) {
    if (seen.has(vp.path)) continue;
    seen.add(vp.path);
    out.push(vp);
  }
  return out;
}

/**
 * PCR primers for one fragment of a circular Gibson assembly (index-aligned
 * with the fragments). The forward primer carries the overlap with the
 * upstream fragment, the reverse primer the overlap with the downstream one.
 */
export interface GibsonOverlapPrimerPlan {
  overlapLength: number;
  forwardTailLength: number;
  reverseTailLength: number;
  /** 1-based junction number of the incoming (upstream → this fragment) junction. */
  junction: number;
  upstreamName: string;
  downstreamName: string;
  /** Name of the fragment after this one (the reverse primer's overlap partner). */
  nextName: string;
  /** Incoming junction overlap, spanning upstream end + this fragment's start. */
  overlap: string;
  forwardPrimer: string;
  reversePrimer: string;
  /** Tm (°C) of each primer's annealing region, when the designer reports it. */
  forwardAnnealingTm?: number;
  reverseAnnealingTm?: number;
  /** Upstream overlap bases + fragment + downstream overlap bases. */
  expectedPcrProduct: string;
  warnings: string[];
}

export const GIBSON_DESIGN_OVERLAP = 25;

interface GibsonJunctionDesign {
  overlap: string;
  leftReverse: string;
  rightForward: string;
  leftProduct: string;
  rightProduct: string;
  leftTm?: number;
  rightTm?: number;
  leftPairWarnings?: string[];
  rightPairWarnings?: string[];
  warnings?: string[];
}

/**
 * Combine the shared junction designs into one PCR pair and product per
 * fragment. The last fragment joins back to the first (a circular product).
 * Returns [] when a fragment is too short or is not plain A/C/G/T.
 */
export function designGibsonAssemblyPrimerPlan(
  fragments: readonly AssemblyFragment[],
  designJunctionOverlapPrimers: (
    left: string,
    right: string,
    options: EndpointPrimerOptions & { overlapLength: number },
  ) => GibsonJunctionDesign,
  options: EndpointPrimerOptions & { minOverlap?: number; maxOverlap?: number; targetOverlap?: number; amplify?: readonly boolean[]; existingOverlaps?: readonly string[] } = {},
): GibsonOverlapPrimerPlan[] {
  if (fragments.length < 2) return [];
  const min = options.minOverlap ?? 15;
  const max = options.maxOverlap ?? 50;
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 1 || max > 200 || min > max) return [];
  const overlapLength = Math.max(min, Math.min(max, options.targetOverlap ?? GIBSON_DESIGN_OVERLAP));
  if (overlapLength < 2) return []; // Nearest-neighbor Tm requires two bases.
  const sequences = fragments.map((fragment) => {
    const sequence = fragment.sequence.replace(/\s+/g, "").toUpperCase();
    return fragment.reverseComplement ? reverseComplement(sequence) : sequence;
  });
  if (sequences.some((sequence) => sequence.length < Math.max(GIBSON_DESIGN_OVERLAP, Math.ceil(overlapLength / 2)) || !/^[ACGT]+$/.test(sequence))) {
    return [];
  }
  const amplify = (i: number) => options.amplify?.[i] !== false;
  // Only a missing junction needs added bases. Two untreated ends cannot supply a new overlap.
  if (sequences.some((left, i) => {
    if (options.existingOverlaps?.[i]) return false;
    const next = (i + 1) % sequences.length;
    return (!amplify(i) && !amplify(next)) || (!amplify(i) && left.length < overlapLength)
      || (!amplify(next) && sequences[next].length < overlapLength);
  })) return [];
  const junctions = sequences.map((left, i) => {
    const next = (i + 1) % sequences.length;
    const right = sequences[next];
    const design = designJunctionOverlapPrimers(left, right, { ...options, overlapLength });
    const existing = options.existingOverlaps?.[i];
    if (!existing && amplify(i) && amplify(next)) return design;
    const leftTail = !existing && amplify(i) ? right.slice(0, overlapLength) : "";
    const rightTail = !existing && amplify(next) ? left.slice(-overlapLength) : "";
    return {
      ...design,
      overlap: existing || leftTail || rightTail,
      leftReverse: reverseComplement(leftTail) + design.leftReverse.slice(design.leftProduct.length - left.length),
      rightForward: rightTail + design.rightForward.slice(design.rightProduct.length - right.length),
      leftProduct: left + leftTail, rightProduct: rightTail + right,
      warnings: [], // The final preview calculates QC for the actual junction.
    };
  });
  return sequences.map((sequence, downstreamIdx) => {
    const upstreamIdx = (downstreamIdx + sequences.length - 1) % sequences.length;
    const incoming = junctions[upstreamIdx];
    const outgoing = junctions[downstreamIdx];
    return {
      overlapLength,
      forwardTailLength: incoming.rightProduct.length - sequence.length,
      reverseTailLength: outgoing.leftProduct.length - sequence.length,
      junction: upstreamIdx + 1,
      upstreamName: fragments[upstreamIdx].name,
      downstreamName: fragments[downstreamIdx].name,
      nextName: fragments[(downstreamIdx + 1) % fragments.length].name,
      overlap: incoming.overlap,
      forwardPrimer: incoming.rightForward,
      reversePrimer: outgoing.leftReverse,
      ...(incoming.rightTm !== undefined ? { forwardAnnealingTm: incoming.rightTm } : {}),
      ...(outgoing.leftTm !== undefined ? { reverseAnnealingTm: outgoing.leftTm } : {}),
      expectedPcrProduct: incoming.rightProduct + outgoing.leftProduct.slice(sequence.length),
      warnings: [...new Set([...(incoming.rightPairWarnings ?? []), ...(outgoing.leftPairWarnings ?? []),
        ...(incoming.warnings ?? []), ...(outgoing.warnings ?? [])])],
    };
  });
}

// ── Construct preview model ─────────────────────────────────────────────
// What the scientist sees before Create: the fragments in order with their
// lengths and sources, each junction with its overlap, and the bases across
// each join. Pure so the modal only draws it.

export interface GibsonPreviewFragment {
  name: string;
  /** Full fragment length as supplied (overlaps included). */
  length: number;
  /** Where the bases came from, for example "pUC19 233..289" or "pasted". */
  source: string;
  /** This fragment's span in the product, when the assembly succeeds. */
  start?: number;
  end?: number;
}

export interface GibsonPreviewJunction {
  upstreamIdx: number;
  downstreamIdx: number;
  state: "ok" | "missing" | "oversized";
  overlapLength: number;
  tm?: number;
  /** Product bases before the join, the shared overlap, and after it (ok only). */
  left: string;
  overlap: string;
  right: string;
  /** A CDS that spans this join, and whether its length stays a whole number of codons. */
  cds?: { name: string; frameKept: boolean };
  /** Why the join fails, for a missing or oversized overlap. */
  reason?: string;
}

export interface GibsonConstructPreview {
  ok: boolean;
  totalLength: number;
  fragments: GibsonPreviewFragment[];
  junctions: GibsonPreviewJunction[];
  /** Index of the first junction that blocks the assembly. */
  failingJunction?: number;
}

/** Keep a long overlap readable: its first and last bases around an ellipsis. */
export function abbreviateGibsonOverlap(overlap: string, shown = 24): string {
  if (overlap.length <= shown) return overlap;
  const half = (shown - 1) >> 1;
  return `${overlap.slice(0, half)}…${overlap.slice(-half)}`;
}

export function buildGibsonConstructPreview(
  fragments: readonly Pick<AssemblyFragment, "name" | "sequence">[],
  result: Pick<AssemblyResult, "ok" | "junctions" | "plasmid" | "expressionWarnings">,
  sources: readonly string[],
  maxOverlap = 50,
): GibsonConstructPreview {
  const n = fragments.length;
  const product = result.ok ? result.plasmid : undefined;
  const productSequence = product?.sequence ?? "";
  const length = productSequence.length;
  const circle = length ? productSequence.repeat(3) : "";
  // 1-based, wrapping; `from` may be 0 or negative at the circle's seam.
  const read = (from: number, count: number): string => {
    const at = ((from - 1) % length + length) % length + length;
    return circle.slice(at, at + count);
  };
  const name = (i: number): string => fragments[i]?.name || `Fragment ${i + 1}`;
  const spans = (start: number, end: number, pos: number): boolean =>
    start <= end ? start <= pos && pos <= end : pos >= start || pos <= end;
  const shifted = new Set((result.expressionWarnings ?? [])
    .filter((w) => w.kind === "frame" || w.kind === "stop").map((w) => w.fragmentIndex));

  const previewFragments: GibsonPreviewFragment[] = fragments.map((fragment, i) => {
    const cell: GibsonPreviewFragment = { name: name(i), length: fragment.sequence.length, source: sources[i] ?? "" };
    const before = result.junctions[(i - 1 + n) % n];
    const own = result.junctions[i];
    if (length && before && own) {
      cell.start = (before.position % length) + 1;
      cell.end = ((own.position - 1) % length + length) % length + 1;
    }
    return cell;
  });

  const junctions: GibsonPreviewJunction[] = result.junctions.map((junction) => {
    const up = name(junction.upstreamIdx);
    const down = name(junction.downstreamIdx);
    const cell: GibsonPreviewJunction = {
      upstreamIdx: junction.upstreamIdx,
      downstreamIdx: junction.downstreamIdx,
      state: junction.overlapLength > 0 ? "ok" : junction.detectedOverlapLength ? "oversized" : "missing",
      overlapLength: junction.overlapLength,
      ...(typeof junction.tm === "number" ? { tm: junction.tm } : {}),
      left: "",
      overlap: junction.overlapSequence ?? "",
      right: "",
    };
    if (cell.state === "missing") cell.reason = `No overlap between ${up} and ${down}.`;
    if (cell.state === "oversized") cell.reason = `${junction.detectedOverlapLength} bp overlap exceeds the ${maxOverlap} bp maximum.`;
    if (length) {
      const seam = junction.position;
      cell.left = read(seam - 3, 4);
      cell.overlap = read(seam + 1, junction.overlapLength);
      cell.right = read(seam + 1 + junction.overlapLength, 4);
      const crossing = product!.features.find((f) => String(f.type).toLowerCase() === "cds"
        && spans(f.start, f.end, seam) && spans(f.start, f.end, (seam % length) + 1));
      if (crossing) {
        const cdsLength = crossing.start <= crossing.end ? crossing.end - crossing.start + 1 : length - crossing.start + 1 + crossing.end;
        cell.cds = { name: crossing.name, frameKept: cdsLength % 3 === 0 && !shifted.has(junction.downstreamIdx) };
      }
    }
    return cell;
  });

  const failing = junctions.findIndex((junction) => junction.state !== "ok");
  return { ok: result.ok, totalLength: length, fragments: previewFragments, junctions, ...(failing >= 0 ? { failingJunction: failing } : {}) };
}

export const GIBSON_JUNCTION_TABLE_HEADERS = ["Junction", "Position (bp)", "Overlap (bp)", "Overlap Tm (°C)", "Frame result"];

/** Shared plain-text cells for saved Markdown and the recalculated note view. */
export function gibsonJunctionTableRows(
  fragments: readonly AssemblyFragment[],
  result: Pick<AssemblyResult, "ok" | "junctions" | "plasmid" | "expressionWarnings">,
): string[][] {
  const preview = buildGibsonConstructPreview(fragments, result, []);
  return result.junctions.map((junction, i) => {
    const cds = preview.junctions[i]?.cds;
    const frame = cds ? `${cds.name}: frame ${cds.frameKept ? "kept" : "not kept"}` : "No CDS crosses junction";
    return [String(i + 1), String(junction.position), String(junction.overlapLength), junction.tm?.toFixed(1) ?? "—", frame];
  });
}

/** Persist the same frame verdict and overlap measurements as the preview. */
export function gibsonJunctionTable(fragments: readonly AssemblyFragment[], result: AssemblyResult): string {
  const cell = (value: string): string => value.replace(/[\r\n]+/g, " ").replace(/[\\[\]()!`*_<>&|]/g, "\\$&")
    // Bare URLs/emails can autolink even inside escaped brackets.
    .replace(/:(?=\/\/)/g, "\\$&").replace(/\bwww\./gi, match => `${match.slice(0, -1)}\\.`)
    // GFM detects email after decoding escapes; a comment splits that text.
    .replace(/@/g, "\\@<!-- -->");
  return [
    `| ${GIBSON_JUNCTION_TABLE_HEADERS.join(" | ")} |`,
    "| --- | --- | --- | --- | --- |",
    ...gibsonJunctionTableRows(fragments, result).map(row => `| ${row.map(cell).join(" | ")} |`),
  ].join("\n");
}

/** One complete oligo per FASTA record or four-column ordering row. */
export function formatAssemblyPrimerExport(primers: readonly { name: string; sequence: string }[], format: "fasta" | "idt"): string {
  return primers.map(({ name, sequence }) => {
    const label = name.replace(/[\r\n]+/g, " ");
    if (format === "fasta") return `>${label}\n${sequence}`;
    const field = /[",]/.test(label) ? `"${label.replace(/"/g, '""')}"` : label;
    return `${field},${sequence},25nm,STD`;
  }).join("\n");
}
