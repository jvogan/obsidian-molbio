/**
 * trace-review-document.ts — One AB1 read under its reference, as a Sanger
 * MSA document, for the trace view's reads-under-template review.
 *
 * The trace view has already aligned the trimmed read to the reference
 * (read = A, reference = B). The document reuses that exact alignment, so the
 * viewer retains its identity and differences. Acceptance retains raw-call
 * coverage and validates any retained-call rescue against the untrimmed read.
 *
 * Zero Obsidian imports — pure construction, unit-testable in Node.
 */

import type { Ab1ParseResult, TrimRange } from "../../plasmid/ab1";
import type { AlignmentResult } from "../../plasmid/align";
import type { Plasmid } from "../../plasmid/types";
import {
  defaultSangerMSAOptions,
  type SangerMSADocument,
  type SangerRead,
  type SangerTemplate,
} from "../../plasmid/sanger-msa";
import type { SangerSourceRevision } from "../../plasmid/sanger-source-revision";
import { reverseComplement } from "../../plasmid/bio";
import { applyReadCoverage, computeAlignmentFromSmithWaterman } from "./sanger-msa-aligner";

export interface TraceReviewDocumentInput {
  parsed: Ab1ParseResult;
  /** Raw base-call window the read was aligned from. */
  range: TrimRange;
  readName: string;
  tracePath: string;
  traceSource: SangerSourceRevision;
  referenceName: string;
  referencePath: string;
  referenceSource: SangerSourceRevision;
  /** The reference plasmid; its full sequence becomes the template. */
  reference: Plasmid;
  /** The review alignment: A = read window, B = reference. */
  alignment: AlignmentResult;
  /** True when A is the reverse complement of the read window. */
  readReversed?: boolean;
}

export function buildTraceReviewDocument(input: TraceReviewDocumentInput): SangerMSADocument {
  const sequence = (input.reference.sequence ?? "").toUpperCase();
  const calls = input.parsed.baseCalls.slice(input.range.start, input.range.end);
  const readSequence = calls.map((call) => call.base.toUpperCase()).join("");
  const template: SangerTemplate = {
    templateSource: input.referenceSource?.kind === "binary" ? "read" : "vault",
    name: input.referenceName,
    sequence,
    topology: input.reference.topology === "circular" ? "circular" : "linear",
    features: (input.reference.features ?? []).map((feature) => ({
      id: feature.id,
      name: feature.name,
      start: feature.start,
      end: feature.end,
      strand: feature.strand ?? 0,
      kind: String(feature.type ?? "misc_feature"),
      notes: feature.notes,
    })),
    sourcePath: input.referencePath,
    sourceRevision: input.referenceSource,
    signalFingerprint: input.referenceSource?.signalFingerprint,
  };
  const a = input.alignment;
  const alignedReadSequence = input.readReversed ? reverseComplement(readSequence) : readSequence;
  const projected = computeAlignmentFromSmithWaterman(sequence, alignedReadSequence, {
    ...a,
    alignedA: a.alignedB,
    alignedB: a.alignedA,
    startA: a.startB,
    endA: a.endB,
    startB: a.startA,
    endB: a.endA,
  }, template.topology);
  // The read keeps its called orientation; the viewer reverses it to draw.
  const alignment = input.readReversed ? { ...projected, readReversed: true } : projected;
  const read: SangerRead = {
    id: input.tracePath,
    name: input.readName,
    sequence: readSequence,
    quality: calls.map((call) => call.quality),
    trace: input.parsed,
    signalFingerprint: input.parsed.signalFingerprint,
    sourcePath: input.tracePath,
    sourceRevision: input.traceSource,
    strand: input.readReversed ? -1 : 1,
    manualStrand: null,
    manualOffset: null,
    alignment,
    traceLeftTrim: input.range.start,
    viewState: { showTrace: true, collapsed: false, hidden: false, trim: null },
  };
  const options = defaultSangerMSAOptions();
  read.alignment = applyReadCoverage(read.alignment, read, template);
  read.strand = read.alignment.readReversed ? -1 : 1;
  // One read: its consensus repeats the read, and it is already trimmed,
  // oriented and aligned by the review.
  options.showConsensus = false;
  options.autoTrim = false;
  options.autoOrient = false;
  return { template, reads: [read], options, warnings: [] };
}
