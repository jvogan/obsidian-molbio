/**
 * sanger-msa-aligner.ts — Multi-read alignment pipeline for Sanger MSA.
 *
 * Aligns each SangerRead to the template using Smith-Waterman (local),
 * auto-detects reverse-complement orientation when options.autoOrient is on,
 * and computes per-read mismatch positions in template coordinates.
 *
 * Zero Obsidian imports — pure computation, unit-testable in Node.
 */

import { MAX_PAIRWISE_PLASMID_LENGTH, type AlignmentResult } from "../../plasmid/align";
import {
  type SmithWatermanWorkerLike,
} from "../../plasmid/alignment-worker-client";
import {
  alignSangerPairwise,
  alignSangerPairwiseSync,
  prepareSangerReference,
  type PreparedSangerReference,
} from "../../plasmid/sanger-pairwise-alignment";

import { circularReferencePosition, extendCircularReference, normalizeCircularPairwiseAlignment } from "../../plasmid/sanger-circular-alignment";
import {
  isUntrustedSangerRead,
  type SangerMSADocument,
  type SangerRead,
  type SangerAlignmentResult,
  type SangerTemplate,
} from "../../plasmid/sanger-msa";

import {
  MIN_SANGER_ALIGNED_BASES,
  MIN_SANGER_READ_COVERAGE,
  alignmentPlacement,
  hasSupportedPlacement,
  classifySangerAlignmentConfidence,
  projectAlignmentEvidence,
  sangerReferenceCoverableReadLength,
} from "../../plasmid/sanger-alignment-policy";
export {
  MIN_SANGER_ALIGNED_BASES,
  MIN_SANGER_READ_COVERAGE,
  MIN_SANGER_ACCEPTED_IDENTITY,
  MIN_SANGER_ACCEPTED_NORMALIZED_SCORE,
  MIN_SANGER_WEAK_ALIGNED_BASES,
  MIN_SANGER_WEAK_NORMALIZED_SCORE,
  classifySangerAlignmentConfidence,
  type SangerAlignmentConfidenceInputs,
} from "../../plasmid/sanger-alignment-policy";

function measuredQuality(read: SangerRead): number[] | undefined {
  return read.trace && !read.trace.synthesized && !isUntrustedSangerRead(read) ? read.quality : undefined;
}

function rawQuality(read: SangerRead): number[] | undefined {
  return read.trace && !read.trace.synthesized && !isUntrustedSangerRead(read) ? read.trace.baseCalls.map(call => call.quality) : undefined;
}

function rawSupportUnavailable(projected: SangerAlignmentResult, error: unknown): SangerAlignmentResult {
  if (!(error instanceof RangeError) || error.name === "AbortError") throw error;
  return {
    ...projected, confidence: "weak",
    placement: projected.placement?.status === "ambiguous" ? projected.placement
      : { status: "unknown", reason: "raw-support-unavailable", bestScore: projected.score },
  };
}

function needsRawSupport(read: SangerRead, projected: SangerAlignmentResult, retained: SangerAlignmentResult): boolean {
  const length = projected.coverageReadLength ?? read.sequence.length;
  if (isUntrustedSangerRead(read) || length > MAX_PAIRWISE_PLASMID_LENGTH || read.sequence.length >= length) return false;
  if (projected.placement?.status === "ambiguous") return true;
  return hasSupportedPlacement(projected) && projected.confidence !== "accepted" && retained.confidence === "accepted";
}

/** Preserve raw coverage; retained coverage needs independent untrimmed support. */
export function applyReadCoverage(
  result: SangerAlignmentResult, read: SangerRead, template?: SangerTemplate,
  rawSupport?: SangerAlignmentResult | null,
  prepared?: PreparedSangerReference,
  autoOrient = true,
  reoriented?: SangerAlignmentResult,
): SangerAlignmentResult {
  const coverageReadLength = read.trace?.baseCalls.length
    ?? read.trimSource?.sequence.length ?? read.sequence.length;
  const leftTrim = Math.max(0, (read.traceLeftTrim ?? 0) - (read.trace ? 0 : read.trimSource?.traceLeftTrim ?? 0));
  let offset = result.readReversed ? coverageReadLength - leftTrim - read.sequence.length : leftTrim;
  const referenceLength = template?.sequence.length ?? 0;
  let projected = applyCoveragePolicy(result, read.sequence.length, coverageReadLength, offset, referenceLength, false);
  delete projected.coverageSupportedStart;
  const retained = applyCoveragePolicy(result, read.sequence.length, coverageReadLength, offset, referenceLength, true);
  if (template?.sequence && needsRawSupport(read, projected, retained)) {
    const rawSequence = read.trace?.baseCalls.map(call => call.base).join("") ?? read.trimSource?.sequence;
    let support = rawSupport;
    if (support === undefined && rawSequence) {
      try {
        support = alignReadWithPrepared(rawSequence, template.sequence, true, template.topology, prepared, rawQuality(read)).result;
      } catch (error) {
        return rawSupportUnavailable(projected, error);
      }
    }
    if (support?.confidence === "accepted" && support.placement?.status === "unique") {
      if (read.manualStrand != null && support.readReversed !== (read.manualStrand === -1)) return projected;
      if (support.readReversed !== result.readReversed) {
        if (!autoOrient || read.manualStrand != null || read.manualOffset != null) return projected;
        const candidate = reoriented ?? alignReadOnStrandWithPrepared(read.sequence, template.sequence,
          support.readReversed ? -1 : 1, template.topology, prepared, measuredQuality(read)).result;
        if (candidate.score !== result.score) return projected;
        result = candidate;
        offset = support.readReversed ? coverageReadLength - leftTrim - read.sequence.length : leftTrim;
      }
      // Exact repeats have identical columns and scores. Prefer the copy
      // supported by these raw calls, without overriding an operator's offset.
      if (read.manualOffset == null) result = rawSupportedRepeat(result, support, offset, template.sequence);
      if (sameRawPlacement(result, support, offset)) {
        const supported = applyCoveragePolicy({ ...result,
          placement: { status: "resolved-by-raw", reason: "raw-support", bestScore: result.score } }, read.sequence.length, coverageReadLength, offset, referenceLength, true);
        if (supported.confidence === "accepted") projected = { ...supported, coverageSupportedStart: result.templateStart };
      }
    }
  }
  return projected;
}

/** Keep the optional untrimmed search cancellable/off-thread on async paths. */
export async function applyReadCoverageAsync(
  result: SangerAlignmentResult, read: SangerRead, template: SangerTemplate,
  options: AlignAllReadsAsyncOptions = {},
  prepared?: PreparedSangerReference,
): Promise<SangerAlignmentResult> {
  const projected = applyReadCoverage(result, read, template, null, prepared);
  const retained = applyCoveragePolicy(result, read.sequence.length, projected.coverageReadLength!, projected.coverageReadOffset!, template.sequence.length, true);
  if (!needsRawSupport(read, projected, retained)) return projected;
  const rawSequence = read.trace?.baseCalls.map(call => call.base).join("") ?? read.trimSource?.sequence;
  if (!rawSequence) return projected;
  let support;
  try {
    support = await alignReadAsyncWithPrepared(rawSequence, template.sequence, true,
      options.worker, options.signal, template.topology, prepared, rawQuality(read));
  } catch (error) {
    throwIfAborted(options.signal);
    return rawSupportUnavailable(projected, error);
  }
  throwIfAborted(options.signal);
  const reoriented = support.result.readReversed !== result.readReversed && options.autoOrient !== false
    && read.manualStrand == null && read.manualOffset == null && support.result.confidence === "accepted"
    ? await alignReadOnStrandAsyncWithPrepared(read.sequence, template.sequence, support.strand,
      options.worker, options.signal, template.topology, prepared, measuredQuality(read)) : undefined;
  throwIfAborted(options.signal);
  return applyReadCoverage(result, read, template, support.result, prepared, options.autoOrient, reoriented?.result);
}

/** Single-trace surfaces use exactly the same coverage and raw placement checks as a row. */
export async function alignSangerTraceSlice(
  trace: NonNullable<SangerRead["trace"]>, start: number, end: number, reference: string,
  topology: SangerTemplate["topology"], options: AlignAllReadsAsyncOptions = {},
) {
  const calls = trace.baseCalls.slice(start, end);
  const sequence = calls.map(call => call.base).join("");
  const quality = calls.map(call => call.quality);
  const hit = await alignSangerPairwise(sequence, reference, topology, {
    worker: options.worker, signal: options.signal, quality: trace.synthesized || trace.untrusted ? undefined : quality,
  });
  if (sequence.length === trace.baseCalls.length) return hit;
  const projected = projectSearch(reference, sequence, topology, hit);
  const row: SangerRead = { id: "trace", name: trace.sampleName ?? "", trace, sequence, quality,
    alignment: projected.result, strand: projected.strand, manualOffset: null, traceLeftTrim: start,
    viewState: { hidden: false, showTrace: true, trim: null } };
  const a = await applyReadCoverageAsync(projected.result, row, { sequence: reference, name: "", topology, features: [] }, options);
  if (a.placement?.reason === "raw-support-unavailable") {
    hit.placement = hit.alignment.placement = a.placement;
    delete hit.alignment.ambiguousPlacement;
  }
  if (a.placement?.status !== "resolved-by-raw") return hit;
  const alignment: AlignmentResult = {
    alignedA: a.alignedRead, alignedB: a.alignedTemplate, startA: a.readStart, endA: a.readEnd,
    startB: a.templateStart, endB: a.templateEnd, score: a.score, alignmentLength: a.alignedRead.length,
    gaps: a.insertions + a.deletions, identity: a.pairwiseIdentity, placement: a.placement, ambiguousPlacement: false,
  };
  return { alignment, placement: a.placement, readReversed: a.readReversed };
}

/** Map each oriented raw call to its reference base (zero denotes insertion). */
function rawCallPositions(raw: SangerAlignmentResult): Map<number, number> {
  const positions = new Map<number, number>();
  let r = raw.readStart, t = raw.templateStart;
  const coordinate = (pos: number): number => raw.circularReferenceLength
    ? circularReferencePosition(pos, raw.circularReferenceLength) : pos;
  for (let i = 0; i < raw.alignedRead.length; i++) {
    if (raw.alignedRead[i] !== "-") positions.set(r++, raw.alignedTemplate[i] === "-" ? 0 : coordinate(t));
    if (raw.alignedTemplate[i] !== "-") t++;
  }
  return positions;
}

/** Move only identical pairwise columns: the Smith–Waterman score stays tied. */
function rawSupportedRepeat(
  retained: SangerAlignmentResult, raw: SangerAlignmentResult, offset: number, template: string,
): SangerAlignmentResult {
  const positions = rawCallPositions(raw);
  let r = retained.readStart + offset, t = retained.templateStart;
  for (let i = 0; i < retained.alignedRead.length; i++) {
    if (retained.alignedRead[i] !== "-" && retained.alignedTemplate[i] !== "-") {
      const supportedPosition = positions.get(r);
      if (!supportedPosition) return retained;
      const candidate = applyManualOffset(retained, supportedPosition - t, template,
        retained.coverageReadLength ?? retained.alignedReadBases);
      return candidate.alignedTemplate.toUpperCase() === retained.alignedTemplate.toUpperCase()
        && sameRawPlacement(candidate, raw, offset) ? { ...candidate, score: retained.score } : retained;
    }
    if (retained.alignedRead[i] !== "-") r++;
    if (retained.alignedTemplate[i] !== "-") t++;
  }
  return retained;
}

/** A passing hit elsewhere in the raw read cannot authorize this placement. */
function sameRawPlacement(retained: SangerAlignmentResult, raw: SangerAlignmentResult, offset: number): boolean {
  const positions = rawCallPositions(raw);
  const coordinate = (pos: number): number => raw.circularReferenceLength
    ? circularReferencePosition(pos, raw.circularReferenceLength) : pos;
  let r = retained.readStart + offset, t = retained.templateStart;
  for (let i = 0; i < retained.alignedRead.length; i++) {
    if (retained.alignedRead[i] !== "-"
      && positions.get(r++) !== (retained.alignedTemplate[i] === "-" ? 0 : coordinate(t))) return false;
    if (retained.alignedTemplate[i] !== "-") t++;
  }
  return true;
}

function countNonGapChars(aligned: string): number {
  let count = 0;
  for (let i = 0; i < aligned.length; i++) {
    if (aligned.charCodeAt(i) !== 45) count++;
  }
  return count;
}

function applyCoveragePolicy(
  result: SangerAlignmentResult, retainedLength: number, rawLength: number,
  offset: number, referenceLength: number, usesRetained: boolean,
): SangerAlignmentResult {
  const length = usesRetained ? retainedLength : rawLength;
  const shift = usesRetained ? 0 : offset;
  const eligible = sangerReferenceCoverableReadLength({ ...result,
    readStart: result.readStart + shift, readEnd: result.readEnd + shift }, length, referenceLength);
  const coverage = eligible > 0 ? Math.min(1, result.alignedReadBases / eligible) : 0;
  const exceedsCircularLength = Boolean(
    result.circularReferenceLength && countNonGapChars(result.alignedTemplate) > result.circularReferenceLength,
  );
  const coverageSufficient = (result.informativeAlignedBases ?? 0) >= MIN_SANGER_ALIGNED_BASES
    && coverage >= MIN_SANGER_READ_COVERAGE
    && !exceedsCircularLength;
  return { ...result, coverageReadLength: rawLength, coverageReadOffset: offset,
    coverageEligibleBases: eligible, coverageUsesRetained: usesRetained,
    readCoverage: rawLength > 0 ? Math.min(1, result.alignedReadBases / rawLength) : 0,
    coverageSufficient,
    confidence: exceedsCircularLength
      ? "unaligned" : classifySangerAlignmentConfidence({ ...result,
      informativeAlignedBases: result.informativeAlignedBases ?? 0,
      normalizedScore: result.normalizedScore ?? 0, readCoverage: coverage }),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Public entry
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Align all reads in `doc` to `doc.template`, updating each read's
 * `.alignment` in place and returning the (mutated) document.
 */
export function alignAllReads(doc: SangerMSADocument): SangerMSADocument {
  const prepared = prepareSangerReference(doc.template.sequence, doc.template.topology);
  for (const read of doc.reads) {
    const manual = read.manualOffset;
    const aligned = read.manualStrand === 1 || read.manualStrand === -1
      ? alignReadOnStrandWithPrepared(read.sequence, doc.template.sequence, read.manualStrand, doc.template.topology, prepared, measuredQuality(read))
      : alignReadWithPrepared(read.sequence, doc.template.sequence, doc.options.autoOrient, doc.template.topology, prepared, measuredQuality(read));
    read.alignment = aligned.result;
    read.strand    = aligned.strand;
    // Respect a manual offset if set
    if (manual !== null && aligned.result.templateStart > 0) {
      const delta = manual - aligned.result.templateStart;
      read.alignment = applyManualOffset(
        aligned.result,
        delta,
        doc.template.sequence,
        read.sequence.length,
      );
      read.manualOffset = read.alignment.templateStart;
    }
    read.alignment = applyReadCoverage(read.alignment, read, doc.template, undefined, prepared, doc.options.autoOrient);
    read.strand = read.alignment.readReversed ? -1 : 1;
  }
  return doc;
}

export interface AlignAllReadsAsyncOptions {
  autoOrient?: boolean;
  worker?: SmithWatermanWorkerLike | null;
  signal?: AbortSignal;
  onProgress?: (progress: {
    completed: number;
    total: number;
    readId: string;
    readName: string;
  }) => void;
}

/**
 * Async/worker-backed version of alignAllReads. It preserves the same mutation
 * semantics and SangerAlignmentResult projection as the synchronous path, while
 * allowing the view to abort stale generations between worker calls.
 */
export async function alignAllReadsAsync(
  doc: SangerMSADocument,
  options: AlignAllReadsAsyncOptions = {},
): Promise<SangerMSADocument> {
  const total = doc.reads.length;
  let completed = 0;
  const prepared = prepareSangerReference(doc.template.sequence, doc.template.topology);

  for (const read of doc.reads) {
    throwIfAborted(options.signal);
    const manual = read.manualOffset;
    const aligned = read.manualStrand === 1 || read.manualStrand === -1
      ? await alignReadOnStrandAsyncWithPrepared(
          read.sequence,
          doc.template.sequence,
          read.manualStrand,
          options.worker,
          options.signal,
          doc.template.topology,
          prepared, measuredQuality(read),
        )
      : await alignReadAsyncWithPrepared(
          read.sequence,
          doc.template.sequence,
          doc.options.autoOrient,
          options.worker,
          options.signal,
          doc.template.topology,
          prepared, measuredQuality(read),
        );
    throwIfAborted(options.signal);
    read.alignment = aligned.result;
    read.strand = aligned.strand;
    // Respect a manual offset if set
    if (manual !== null && aligned.result.templateStart > 0) {
      const delta = manual - aligned.result.templateStart;
      read.alignment = applyManualOffset(
        aligned.result,
        delta,
        doc.template.sequence,
        read.sequence.length,
      );
      read.manualOffset = read.alignment.templateStart;
    }
    read.alignment = await applyReadCoverageAsync(read.alignment, read, doc.template, { ...options, autoOrient: doc.options.autoOrient }, prepared);
    read.strand = read.alignment.readReversed ? -1 : 1;

    completed++;
    options.onProgress?.({
      completed,
      total,
      readId: read.id,
      readName: read.name,
    });
  }
  return doc;
}

/**
 * Align a single read to the template.
 * Returns the best orientation's result + strand indicator.
 */
export function alignRead(
  readSeq:    string,
  templateSeq: string,
  autoOrient:  boolean,
  topology: "linear" | "circular" = "linear",
  quality?: readonly number[],
): { result: SangerAlignmentResult; strand: 1 | -1 } {
  return alignReadWithPrepared(readSeq, templateSeq, autoOrient, topology, undefined, quality);
}

function projectSearch(
  template: string, read: string, topology: "linear" | "circular",
  hit: ReturnType<typeof alignSangerPairwiseSync>,
): { result: SangerAlignmentResult; strand: 1 | -1 } {
  const result = computeAlignmentFromSmithWaterman(template, read, swapAlignmentSides(hit.alignment), topology);
  return { result: { ...result, readReversed: hit.readReversed, placement: hit.placement }, strand: hit.readReversed ? -1 : 1 };
}

function alignReadWithPrepared(
  read: string, template: string, autoOrient: boolean, topology: "linear" | "circular",
  prepared?: PreparedSangerReference, quality?: readonly number[],
) {
  return projectSearch(template, read, topology,
    alignSangerPairwiseSync(read, template, topology, { strand: autoOrient ? undefined : 1, prepared, quality }));
}

/**
 * Align the immutable called-base sequence in one operator-selected
 * orientation. Reverse orientation is represented by `readReversed`; the
 * sequence/quality arrays stay in raw trace order.
 */
export function alignReadOnStrand(
  readSeq: string,
  templateSeq: string,
  strand: 1 | -1,
  topology: "linear" | "circular" = "linear",
  quality?: readonly number[],
): { result: SangerAlignmentResult; strand: 1 | -1 } {
  return alignReadOnStrandWithPrepared(readSeq, templateSeq, strand, topology, undefined, quality);
}

function alignReadOnStrandWithPrepared(
  read: string, template: string, strand: 1 | -1, topology: "linear" | "circular",
  prepared?: PreparedSangerReference, quality?: readonly number[],
) {
  return projectSearch(template, read, topology, alignSangerPairwiseSync(read, template, topology, { strand, prepared, quality }));
}

export async function alignReadAsync(
  readSeq:    string,
  templateSeq: string,
  autoOrient:  boolean,
  worker?:     SmithWatermanWorkerLike | null,
  signal?:     AbortSignal,
  topology: "linear" | "circular" = "linear",
  quality?: readonly number[],
): Promise<{ result: SangerAlignmentResult; strand: 1 | -1 }> {
  return alignReadAsyncWithPrepared(readSeq, templateSeq, autoOrient, worker, signal, topology, undefined, quality);
}

async function alignReadAsyncWithPrepared(
  readSeq: string,
  templateSeq: string,
  autoOrient: boolean,
  worker?: SmithWatermanWorkerLike | null,
  signal?: AbortSignal,
  topology: "linear" | "circular" = "linear",
  prepared?: PreparedSangerReference, quality?: readonly number[],
): Promise<{ result: SangerAlignmentResult; strand: 1 | -1 }> {
  return projectSearch(templateSeq, readSeq, topology, await alignSangerPairwise(readSeq, templateSeq, topology,
    { worker, signal, strand: autoOrient ? undefined : 1, prepared, quality }));
}

export async function alignReadOnStrandAsync(
  readSeq: string,
  templateSeq: string,
  strand: 1 | -1,
  worker?: SmithWatermanWorkerLike | null,
  signal?: AbortSignal,
  topology: "linear" | "circular" = "linear",
  quality?: readonly number[],
): Promise<{ result: SangerAlignmentResult; strand: 1 | -1 }> {
  return alignReadOnStrandAsyncWithPrepared(readSeq, templateSeq, strand, worker, signal, topology, undefined, quality);
}

async function alignReadOnStrandAsyncWithPrepared(
  readSeq: string,
  templateSeq: string,
  strand: 1 | -1,
  worker?: SmithWatermanWorkerLike | null,
  signal?: AbortSignal,
  topology: "linear" | "circular" = "linear",
  prepared?: PreparedSangerReference, quality?: readonly number[],
): Promise<{ result: SangerAlignmentResult; strand: 1 | -1 }> {
  return projectSearch(templateSeq, readSeq, topology, await alignSangerPairwise(readSeq, templateSeq, topology,
    { worker, signal, strand, prepared, quality }));
}

// ─────────────────────────────────────────────────────────────────────────────
// Core alignment computation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Run Smith-Waterman and produce a SangerAlignmentResult.
 *
 * templateSeq = seqA, readSeq = seqB in the alignment.
 * The aligned template (with gaps) tells us where on the template the read
 * lands; stripping those gaps gives a substring of the original template,
 * whose offset we find via indexOf.
 *
 * A read can align over only a short segment: quality trimming may keep few
 * calls, or only a short high-identity anchor may match the template. The
 * result therefore exposes readCoverage + coverageSufficient. Consumers must
 * not present high local identity as successful confirmation when the aligned
 * segment covers too little of the read.
 */
export function computeAlignment(
  templateSeq: string,
  readSeq:     string,
  topology: "linear" | "circular" = "linear",
): SangerAlignmentResult {
  return alignReadWithPrepared(readSeq, templateSeq, false, topology).result;
}

/** Shared search uses read=A; the viewer projection uses template=A. */
function swapAlignmentSides(result: AlignmentResult): AlignmentResult {
  return { ...result, alignedA: result.alignedB, alignedB: result.alignedA,
    startA: result.startB, endA: result.endB, startB: result.startA, endB: result.endA };
}

/**
 * Project a finished Smith-Waterman result (template = A, read = B) onto
 * template coordinates. Exported so a host that already aligned a read can
 * show it in the viewer without a second, possibly different, alignment.
 */
export function computeAlignmentFromSmithWaterman(
  templateSeq: string,
  readSeq: string,
  swResult: AlignmentResult,
  topology: "linear" | "circular" = "linear",
): SangerAlignmentResult {
  if (swResult.score === 0 || swResult.alignmentLength === 0) return emptySangerAlignment();

  if (topology === "circular") swResult = normalizeCircularPairwiseAlignment(swResult, "A", templateSeq.length);

  const alignedTemplate = swResult.alignedA;  // template side
  const alignedRead     = swResult.alignedB;  // read side

  // ── Locate the alignment on the template ──────────────────────────────────
  let templateOffset: number;
  let templateSpan: number;
  if (typeof swResult.startA === "number" && swResult.startA > 0) {
    templateOffset = swResult.startA - 1;
    templateSpan = countNonGapChars(alignedTemplate);
  } else {
    const templateSlice = alignedTemplate.replace(/-/g, "").toUpperCase();
    const tUpper = (topology === "circular" ? extendCircularReference(templateSeq, readSeq.length) : templateSeq).toUpperCase();
    templateOffset = tUpper.indexOf(templateSlice);
    // Fallback: if exact match fails (shouldn't happen with S-W), scan for best
    if (templateOffset < 0 && templateSlice.length > 0) {
      templateOffset = findApproxOffset(tUpper, templateSlice);
    }
    templateSpan = templateSlice.length;
  }

  if (templateOffset < 0) return emptySangerAlignment();

  const templateStart = templateOffset + 1;             // 1-based
  const templateEnd   = templateOffset + templateSpan; // 1-based inclusive

  const stats = projectAlignmentEvidence(
    alignedTemplate,
    alignedRead,
    templateStart,
    readSeq.length,
  );
  const readStart = swResult.startB
    ?? Math.max(1, readSeq.toUpperCase().indexOf(alignedRead.replace(/-/g, "").toUpperCase()) + 1);
  const readEnd = swResult.endB
    ?? (readStart > 0 ? readStart + stats.alignedReadBases - 1 : 0);
  return applyCoveragePolicy({
    templateStart,
    templateEnd,
    placement: alignmentPlacement(swResult),
    alignedRead,
    alignedTemplate,
    ...(topology === "circular" ? { circularReferenceLength: templateSeq.length } : {}),
    mismatchPositions: topology === "circular"
      ? stats.mismatchPositions.map((pos) => circularReferencePosition(pos, templateSeq.length)).sort((a, b) => a - b)
      : stats.mismatchPositions,
    insertions: stats.insertions,
    deletions: stats.deletions,
    pairwiseIdentity: stats.pairwiseIdentity,
    readStart,
    readEnd,
    alignedReadBases: stats.alignedReadBases,
    informativeAlignedBases: stats.informativeAlignedBases,
    readCoverage: stats.readCoverage,
    coverageSufficient: false,
    normalizedScore: stats.normalizedScore,
    readReversed: false,
    score:     swResult.score,
    leftTrim:  0,
    rightTrim: 0,
  }, readSeq.length, readSeq.length, 0, templateSeq.length, false);
}

// ─────────────────────────────────────────────────────────────────────────────
// Manual offset application
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Public version used by the manual-offset interaction layer to shift an
 * already-computed alignment result without re-running Smith-Waterman.
 */
export function applyManualOffsetView(
  result: SangerAlignmentResult,
  delta:  number,
  templateSequence: string,
  readLength: number,
): SangerAlignmentResult {
  return applyManualOffset(result, delta, templateSequence, readLength);
}

function applyManualOffset(
  result: SangerAlignmentResult,
  delta: number,
  templateSequence: string,
  readLength: number,
): SangerAlignmentResult {
  if (result.templateStart <= 0 || result.alignedTemplate.length === 0) {
    return result;
  }
  const template = templateSequence.toUpperCase();
  const templateSpan = result.alignedTemplate.replace(/-/g, "").length;
  if (template.length === 0 || templateSpan === 0 || templateSpan > template.length) {
    return {
      ...result,
      confidence: "unaligned",
      coverageSufficient: false,
      normalizedScore: 0,
    };
  }

  const requestedStart = result.templateStart + delta;
  const maxStart = Math.max(1, template.length - templateSpan + 1);
  const circularLength = result.circularReferenceLength ?? 0;
  const templateStart = circularLength > 0
    ? ((requestedStart - 1) % circularLength + circularLength) % circularLength + 1
    : Math.max(1, Math.min(maxStart, requestedStart));
  let templateCursor = templateStart - 1;
  let projectedTemplate = "";
  for (const priorTemplateBase of result.alignedTemplate) {
    if (priorTemplateBase === "-") {
      projectedTemplate += "-";
      continue;
    }
    projectedTemplate += template[circularLength > 0 ? templateCursor % circularLength : templateCursor] ?? "N";
    templateCursor++;
  }
  const templateEnd = templateStart + templateSpan - 1;
  const stats = projectAlignmentEvidence(
    projectedTemplate,
    result.alignedRead,
    templateStart,
    result.coverageReadLength ?? readLength,
  );
  return applyCoveragePolicy({
    ...result,
    placement: result.coverageSupportedStart === templateStart
      ? { status: "resolved-by-raw", reason: "raw-support", bestScore: result.placement?.bestScore ?? result.score }
      : templateStart !== result.templateStart && result.placement?.status !== "ambiguous"
        ? { status: "unknown", reason: "manual-offset", bestScore: result.placement?.bestScore ?? result.score } : result.placement,
    templateStart,
    templateEnd,
    alignedTemplate: projectedTemplate,
    mismatchPositions: circularLength > 0
      ? stats.mismatchPositions.map((pos) => circularReferencePosition(pos, circularLength)).sort((a, b) => a - b)
      : stats.mismatchPositions,
    insertions: stats.insertions,
    deletions: stats.deletions,
    pairwiseIdentity: stats.pairwiseIdentity,
    alignedReadBases: stats.alignedReadBases,
    informativeAlignedBases: stats.informativeAlignedBases,
    readCoverage: stats.readCoverage,
    normalizedScore: stats.normalizedScore,
    score: stats.evidenceScore,
  }, readLength, result.coverageReadLength ?? readLength, result.coverageReadOffset ?? 0,
    templateSequence.length, result.coverageSupportedStart === templateStart);
}

// ─────────────────────────────────────────────────────────────────────────────
// Fallback offset search (Hamming scan, not SW-quality but avoids failure)
// ─────────────────────────────────────────────────────────────────────────────

export function findApproxOffset(template: string, slice: string): number {
  if (slice.length > template.length) return -1;
  let bestScore = -1;
  let bestPos   = -1;
  const limit = template.length - slice.length;
  for (let i = 0; i <= limit; i++) {
    // A window needs strictly more than bestScore matches to win, i.e. at
    // most slice.length - bestScore - 1 mismatches. Bail out of the inner
    // loop as soon as the budget is exceeded — the skipped window provably
    // cannot beat the incumbent, so bestPos and the strict-> tie-breaking
    // (first window wins) are unchanged.
    const maxMismatches = slice.length - bestScore - 1;
    let matches = 0;
    let mismatches = 0;
    for (let j = 0; j < slice.length; j++) {
      if (template.charCodeAt(i + j) === slice.charCodeAt(j)) {
        matches++;
      } else if (++mismatches > maxMismatches) {
        matches = -1;
        break;
      }
    }
    if (matches > bestScore) {
      bestScore = matches;
      bestPos   = i;
    }
  }
  return bestPos;
}

function emptySangerAlignment(): SangerAlignmentResult {
  return {
    templateStart:     0,
    templateEnd:       0,
    alignedRead:       "",
    alignedTemplate:   "",
    mismatchPositions: [],
    insertions:        0,
    deletions:         0,
    pairwiseIdentity:  0,
    readStart:         0,
    readEnd:           0,
    alignedReadBases:  0,
    informativeAlignedBases: 0,
    readCoverage:      0,
    coverageSufficient: false,
    confidence:        "unaligned",
    normalizedScore:   0,
    readReversed:      false,
    score:             0,
    leftTrim:          0,
    rightTrim:         0,
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Alignment aborted", "AbortError");
  }
}
