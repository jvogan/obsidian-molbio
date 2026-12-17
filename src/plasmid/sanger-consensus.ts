// @ts-expect-error TS5097 -- native test runner needs the runtime extension.
import { isAcceptedAlignment, isUntrustedSangerRead, sangerSignalKeys, sangerReferencePosition, type SangerSourceIdentity, type SangerRead, type SangerMSADocument } from "./sanger-msa.ts";

// @ts-expect-error TS5097 -- native tests need the runtime extension.
import { sangerReviewedColumns, sangerReadErrorAllowed, sangerEvidenceBases } from "./identity.ts";

// @ts-expect-error TS5097 -- native tests import TypeScript directly.
import { reverseComplement } from "./bio.ts";

/** IUPAC ambiguity code for a sorted set of bases at a tie position. */
const IUPAC_AMBIGUITY: Record<string, string> = {
  "AG": "R",
  "CT": "Y",
  "AC": "M",
  "GT": "K",
  "AT": "W",
  "CG": "S",
  "ACG": "V",
  "ACT": "H",
  "AGT": "D",
  "CGT": "B",
  "ACGT": "N",
};

export function baseSetToIupac(bases: Set<string>): string {
  const sorted = [...bases].filter(b => "ACGT".includes(b)).sort().join("");
  if (sorted.length === 0) return "N";
  if (sorted.length === 1) return sorted;
  return IUPAC_AMBIGUITY[sorted] ?? "N";
}

/**
 * Options for consensus computation.
 */
export interface ConsensusComputationOptions {
  /** Majority vote or per-base Phred-weighted vote. */
  mode?: "majority" | "phred-weighted";
  /** When supplied, disagreements contains 1-based positions vs this template. */
  templateSequence?: string;
  /** Difference keys marked Read error (`716:T>A`, `716:T>-`): those calls give no vote. */
  readErrors?: readonly string[];
  /** Verification needs measured basecalls; a deletion has none. */
  baseCallsOnly?: boolean;
}

/** Visible, accepted observations, with at most one vote per source.
 * Resolve aliases before voting so a copied row cannot cover a second
 * interval. Sort by stable row identity to make this independent of UI sort. */
export function independentSangerReads(reads: readonly SangerRead[]): SangerRead[] {
  const eligible = reads.filter(read => !isUntrustedSangerRead(read) && !read.viewState.hidden && isAcceptedAlignment(read.alignment));
  return distinctSangerSources(eligible);
}

export function distinctSangerSources<T extends SangerSourceIdentity>(eligible: readonly T[]): T[] {
  const sorted = [...new Set(eligible)].sort((a, b) => {
    const x = a.id ?? "", y = b.id ?? "";
    return x < y ? -1 : x > y ? 1 : 0;
  });
  const parent = sorted.map((_, i) => i);
  const owner = new Map<string, number>();
  function root(i: number): number {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  // A revision can link two otherwise disjoint path groups. Merge the
  // entire groups before selecting one representative from each.
  sorted.forEach((read, index) => {
    const keys = [read.sourceRevision?.path, read.sourcePath].filter(Boolean).map(path => `path:${path}`);
    if (read.sourceRevision?.revision) keys.push(`bytes:${read.sourceRevision.revision}`);
    for (const signal of sangerSignalKeys(read)) keys.push(`signal:${signal}`);
    if (!keys.length && read.id) keys.push(`inline:${read.id}`);
    for (const key of keys) {
      const previous = owner.get(key);
      if (previous === undefined) owner.set(key, index);
      else {
        const a = root(previous), b = root(index);
        parent[Math.max(a, b)] = Math.min(a, b);
      }
    }
  });
  const chosen = new Set(sorted.filter((_, i) => root(i) === i));
  return [...new Set(eligible.filter(read => chosen.has(read)))];
}

export function measuredRead(read: SangerRead): SangerRead {
  const a = read.alignment;
  return { ...read, alignment: { ...a, alignedRead: sangerEvidenceBases(a.alignedRead,
    read.quality, a.readStart, !!read.trace && !read.trace.synthesized && !isUntrustedSangerRead(read), a.readReversed) } };
}

/**
 * Compute consensus across aligned reads at each template position.
 *
 * - Deletions count as votes/coverage; base-or-deletion splits emit N and
 *   unresolvedIndels; unanimous deletions emit ASCII - (missing coverage uses −)
 * - Tie positions → IUPAC ambiguity code (A+G→R, C+T→Y, etc.)
 * - Covered only by N or ambiguous calls → 'N'; coverage stays 0 there
 *   because coverage counts informative calls
 * - No coverage → '−' (gap glyph, unicode en-dash)
 * - Only non-hidden reads contribute
 * - Phred weighting follows alignment/read coordinates, including local
 *   alignment offsets and reverse-complemented reads
 * - Insertions: a read votes at a slot it spans (both flanking bases). Inserted
 *   bases fill columns left to right; a spanning read without them votes a gap.
 *   A column joins the consensus when bases outvote gaps; a tie emits N.
 *   Insertion votes are unweighted.
 */
export function computeConsensus(
  reads:          SangerRead[],
  templateLength: number,
  options:        ConsensusComputationOptions | "majority" | "phred-weighted" = {},
): {
  bases: string; coverage: number[]; disagreements: number[]; unresolvedIndels: number[];
  /** Consensus insertions, ascending; `after` is the 1-based reference base they follow. */
  insertions: Array<{ after: number; bases: string }>;
} {
  const resolved = typeof options === "string" ? { mode: options } : options;
  const mode = resolved.mode ?? "majority";
  const readErrors = new Set(resolved.readErrors);
  // Per-position vote tallies (1-based, array indexed 0..templateLength-1)
  const voteCounts = Array.from({ length: templateLength }, () => ({
    A: 0, C: 0, G: 0, T: 0,
  }));
  const deletionVotes = new Array<number>(templateLength).fill(0);
  const totalCoverage = new Array<number>(templateLength).fill(0);
  // A read that covers a position with N (or another non-ACGT call) gives no
  // vote, but the position is not a deletion, so it must not render as "−".
  const uncalledCoverage = new Array<number>(templateLength).fill(0);
  // Reads that cover both bases of a slot, and each read's inserted run there
  // ("." is a call marked Read error, which gives no vote).
  const spanning = new Uint32Array(templateLength);
  const insertionRuns = new Map<number, string[]>();

  for (const read of independentSangerReads(reads)) {
    const a = read.alignment;

    let templatePos = a.templateStart;
    // readStart is in the oriented sequence used for alignment. Older
    // persisted/in-memory results lack it, so retain the historical zero
    // offset as a compatibility fallback.
    let orientedReadIdx = Math.max(0, (a.readStart ?? 1) - 1);
    let previousIdx = -1;
    let previousInformative = false;
    let inserted = "";

    for (let i = 0; i < a.alignedTemplate.length; i++) {
      const t = a.alignedTemplate[i].toUpperCase();
      const r = a.alignedRead[i].toUpperCase();

      if (t === "-") {
        // Insertion in read: no template position; it votes once both flanks are covered.
        if (r !== "-") {
          if (previousIdx >= 0) inserted += "ACGT".includes(r) ? r : "N";
          orientedReadIdx++;
        }
        continue;
      }

      const posIdx = sangerReferencePosition(a, templatePos) - 1; // original reference, 0-based
      const informative = "ACGT".includes(r) && !readErrors.has(`${posIdx + 1}:${t}>${r}`);
      if (previousIdx >= 0 && previousInformative && informative && (previousIdx + 1) % templateLength === posIdx) {
        spanning[previousIdx]++;
        if (inserted) {
          // The decision identifies the entire inserted allele. A saved call
          // for `->A` must never suppress one column of a current `->AA` run.
          if (/^[ACGT]+$/.test(inserted) && readErrors.has(`${previousIdx + 1}:->${inserted}`)) {
            inserted = ".".repeat(inserted.length);
          }
          const runs = insertionRuns.get(previousIdx);
          if (runs) runs.push(inserted);
          else insertionRuns.set(previousIdx, [inserted]);
        }
      }
      previousInformative = informative;
      previousIdx = posIdx >= 0 && posIdx < templateLength ? posIdx : -1;
      inserted = "";
      if (posIdx >= 0 && posIdx < templateLength && !readErrors.has(`${posIdx + 1}:${t}>${r}`)) {
        if (r !== "-" && r !== "N" && "ACGT".includes(r)) {
          const qualityIdx = a.readReversed
            ? read.quality.length - 1 - orientedReadIdx
            : orientedReadIdx;
          const q = read.quality[qualityIdx] ?? -1;
          const weight = mode === "phred-weighted" && q >= 0
            ? Math.max(1, q)
            : 1;
          voteCounts[posIdx][r as "A" | "C" | "G" | "T"] += weight;
          totalCoverage[posIdx]++;
        } else if (r === "-" && !resolved.baseCallsOnly) {
          // A deletion is evidence, not an absent read. Use the lower flanking
          // quality for weighted votes because a deleted base has no basecall.
          const qualityAt = (idx: number): number => read.quality[a.readReversed ? read.quality.length - 1 - idx : idx] ?? 1;
          deletionVotes[posIdx] += mode === "phred-weighted"
            ? Math.max(1, Math.min(qualityAt(orientedReadIdx - 1), qualityAt(orientedReadIdx))) : 1;
          totalCoverage[posIdx]++;
        } else {
          uncalledCoverage[posIdx]++;
        }
      }

      templatePos++;
      if (r !== "-") orientedReadIdx++;
    }
  }

  // Build consensus string
  let bases = "";
  const unresolvedIndels: number[] = [];
  for (let i = 0; i < templateLength; i++) {
    const vc = voteCounts[i];
    const total = totalCoverage[i];
    if (total === 0) {
      bases += uncalledCoverage[i] > 0 ? "N" : "−"; // en-dash gap glyph
      continue;
    }

    const maxCount = Math.max(vc.A, vc.C, vc.G, vc.T);
    if (deletionVotes[i] > 0) {
      // No IUPAC symbol encodes base-or-deletion. Any split remains unresolved,
      // even when one side is the majority, rather than concealing an indel.
      const unresolved = maxCount > 0 || uncalledCoverage[i] > 0;
      bases += unresolved ? "N" : "-";
      if (unresolved) unresolvedIndels.push(i + 1);
      continue;
    }
    if (maxCount === 0) {
      bases += "N";
      continue;
    }

    const tiedBases = new Set<string>();
    for (const b of ["A", "C", "G", "T"] as const) {
      if (vc[b] === maxCount) tiedBases.add(b);
    }

    bases += baseSetToIupac(tiedBases);
  }

  const disagreements: number[] = [];
  const template = resolved.templateSequence?.toUpperCase() ?? "";
  if (template.length > 0) {
    const limit = Math.min(templateLength, bases.length, template.length);
    for (let i = 0; i < limit; i++) {
      const consensusBase = bases[i];
      const templateBase = template[i];
      if (
        consensusBase !== "−" &&
        consensusBase !== "N" &&
        "ACGT".includes(templateBase) &&
        consensusBase !== templateBase
      ) {
        disagreements.push(i + 1);
      }
    }
  }

  const insertions: Array<{ after: number; bases: string }> = [];
  for (const slot of [...insertionRuns.keys()].sort((x, y) => x - y)) {
    const runs = insertionRuns.get(slot)!;
    let inserted = "";
    for (let column = 0; runs.some((run) => run.length > column); column++) {
      const votes = { A: 0, C: 0, G: 0, T: 0 };
      let present = 0;
      let abstain = 0;
      for (const run of runs) {
        const base = run[column];
        if (run[0] === ".") abstain++;
        else if (base) {
          present++;
          if (base !== "N") votes[base as "A" | "C" | "G" | "T"]++;
        }
      }
      const gaps = spanning[slot] - present - abstain;
      if (present === 0 || gaps > present) continue;
      const maxCount = Math.max(votes.A, votes.C, votes.G, votes.T);
      inserted += gaps === present || maxCount === 0 ? "N"
        : baseSetToIupac(new Set((["A", "C", "G", "T"] as const).filter((b) => votes[b] === maxCount)));
    }
    if (inserted) insertions.push({ after: slot + 1, bases: inserted });
  }

  return { bases, coverage: totalCoverage, disagreements, unresolvedIndels, insertions };
}

/** The consensus molecule: reference-coordinate calls with each consensus insertion after its base. */
export function sangerConsensusSequence(
  { bases, insertions }: { bases: string; insertions: ReadonlyArray<{ after: number; bases: string }> },
): string {
  let sequence = "";
  let from = 0;
  for (const insertion of insertions) {
    sequence += bases.slice(from, insertion.after) + insertion.bases;
    from = insertion.after;
  }
  return (sequence + bases.slice(from)).replace(/-/g, "").replace(/−/g, "N");
}

/** The evidence used by both review eligibility and every document consensus. */
export function sangerReadErrorSupport(reads: readonly SangerRead[], templateLength: number, baseCallsOnly = true) {
  const independent = independentSangerReads(reads);
  const walk = (read: SangerRead) => sangerReviewedColumns(read.alignment.alignedRead,
    read.alignment.alignedTemplate, read.alignment.templateStart, templateLength);
  const observations = independent.map(walk);
  const support = independent.map((read, index) => {
    // Low quality never supplies a reference vote. It must not erase an
    // observed alternate allele from the denominator either.
    const raw = observations[index];
    const calls = baseCallsOnly ? walk(measuredRead(read)) : raw;
    return {
      keys: new Set(raw.keys),
      variantPositions: new Set(raw.findings.filter(f => f.kind === "deletion" || f.kind === "substitution").map(f => f.position)),
      matched: new Set(calls.matched),
      insertionAnchors: new Set(raw.insertionAnchors),
      transitions: new Set(calls.transitions),
      covered: new Set([...calls.matched, ...calls.findings.filter(f => f.kind === "substitution").map(f => f.position)]),
    };
  });
  return { reads: independent, observations, support };
}

export type SangerConsensusDocument = Pick<SangerMSADocument, "template" | "reads" | "differenceDecisions">
  & { options?: Pick<SangerMSADocument["options"], "consensusMode" | "consensusOnly"> };

/** A binary reference cannot also supply an independent observation, even under an alias. */
export function isSangerReferenceRead(read: SangerRead, template: SangerMSADocument["template"]): boolean {
  if (template.templateSource === "read") {
    if (template.sourceReadIds?.some(id => id === read.id || id === read.name)
      || template.sourcePaths?.some(path => path === read.sourcePath || path === read.sourceRevision?.path)
      || template.sourceRevisions?.some(revision => revision === read.sourceRevision?.revision)) return true;
    if (!template.sourceRevision && !template.sourceSignalFingerprints?.length && !template.sourceRevisions?.length) {
      const reference = template.sequence.toUpperCase();
      // Legacy inline anchors can be stored in either orientation without a signal identifier.
      if ([read.sequence, read.trimSource?.sequence].some(sequence => sequence?.length === reference.length
        && (sequence.toUpperCase() === reference || reverseComplement(sequence) === reference))) return true;
    }
  }
  const referenceSignals = [...sangerSignalKeys(template), ...template.sourceSignalFingerprints ?? []];
  if (sangerSignalKeys(read).some(key => referenceSignals.includes(key))) return true;
  const source = template.sourceRevision;
  if (template.templateSource !== "read" && source?.kind !== "binary" && !/\.ab[i1]$/i.test(template.sourcePath ?? "")) return false;
  const paths = [template.sourcePath, source?.path];
  return [read.sourcePath, read.sourceRevision?.path].some(path => !!path && paths.includes(path))
    || (!!source?.revision && source.revision === read.sourceRevision?.revision);
}

export function sangerObservationReads(doc: SangerConsensusDocument): SangerRead[] {
  return doc.reads.filter(read => !isSangerReferenceRead(read, doc.template) && !isUntrustedSangerRead(read));
}

/** Saved read errors the current visible reads still support. */
export function sangerReadErrorKeys(
  doc: SangerConsensusDocument, decisions = doc.differenceDecisions ?? [],
): string[] {
  const keys = decisions.filter((d) => d.decision === "read-error").map((d) => d.key);
  if (!keys.length) return keys;
  const { support } = sangerReadErrorSupport(sangerObservationReads(doc), doc.template.sequence.length, true);
  return keys.filter((key) => sangerReadErrorAllowed(key, support, { topology: doc.template.topology, length: doc.template.sequence.length }));
}

/** All views and exports use the document's decisions and the same eligibility rule. */
export function computeSangerDocumentConsensus(doc: SangerConsensusDocument, baseCallsOnly = false) {
  const reads = sangerObservationReads(doc);
  return computeConsensus(baseCallsOnly ? reads.map(measuredRead) : reads, doc.template.sequence.length, {
    baseCallsOnly,
    mode: doc.options?.consensusMode,
    templateSequence: doc.options?.consensusOnly ? undefined : doc.template.sequence,
    readErrors: sangerReadErrorKeys(doc),
  });
}
