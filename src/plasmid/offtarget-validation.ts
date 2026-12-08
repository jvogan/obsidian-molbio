export interface RawOffTargetHit {
  chrom: unknown;
  pos: unknown;
  strand: unknown;
  mismatches: unknown;
  protospacer: unknown;
  pam_seq: unknown;
}

export interface RawOffTargetSearchPayload {
  guide?: unknown;
  pam?: unknown;
  max_mismatches?: unknown;
  hits?: unknown;
}

export interface ValidatedOffTargetSearchPayload {
  guide: string;
  pam: string;
  max_mismatches: number;
  hits: Array<{
    chrom: string;
    pos: number;
    strand: "+" | "-";
    mismatches: number;
    protospacer: string;
    pam_seq: string;
  }>;
}

const IUPAC: Readonly<Record<string, string>> = {
  A: "A", C: "C", G: "G", T: "T", N: "ACGT",
  R: "AG", Y: "CT", S: "CG", W: "AT", K: "GT", M: "AC",
  B: "CGT", D: "AGT", H: "ACT", V: "ACG",
};

export function validateOffTargetSearchPayload(
  value: unknown,
  expected: {
    guide: string;
    pam: string;
    maxMismatches: number;
    genomeSize: number;
    chromosomes: readonly string[];
  },
): asserts value is ValidatedOffTargetSearchPayload {
  const parsed = value as RawOffTargetSearchPayload | null;
  if (
    !parsed
    || typeof parsed !== "object"
    || parsed.guide !== expected.guide
    || parsed.pam !== expected.pam
    || parsed.max_mismatches !== expected.maxMismatches
    || !Array.isArray(parsed.hits)
  ) {
    throw new Error("offtarget-engine: malformed or inconsistent WASM search result");
  }
  const chromosomeSet = new Set(expected.chromosomes);
  const seenHits = new Set<string>();
  for (let hitIndex = 0; hitIndex < parsed.hits.length; hitIndex++) {
    const hit = parsed.hits[hitIndex] as RawOffTargetHit | null;
    if (
      !hit
      || typeof hit !== "object"
      || typeof hit.chrom !== "string"
      || !chromosomeSet.has(hit.chrom)
      || !Number.isSafeInteger(hit.pos)
      || (hit.pos as number) < 0
      || (hit.pos as number) >= expected.genomeSize
      || (hit.strand !== "+" && hit.strand !== "-")
      || !Number.isSafeInteger(hit.mismatches)
      || (hit.mismatches as number) < 0
      || (hit.mismatches as number) > expected.maxMismatches
      || typeof hit.protospacer !== "string"
      || hit.protospacer.length !== expected.guide.length
      || !/^[ACGT]+$/.test(hit.protospacer)
      || countGuideMismatches(hit.protospacer, expected.guide) !== hit.mismatches
      || typeof hit.pam_seq !== "string"
      || !pamSequenceMatches(hit.pam_seq, expected.pam)
    ) {
      throw new Error(`offtarget-engine: malformed WASM hit at index ${hitIndex}`);
    }
    const hitKey = `${hit.chrom}\0${hit.pos}\0${hit.strand}`;
    if (seenHits.has(hitKey)) {
      throw new Error(`offtarget-engine: duplicate WASM hit at index ${hitIndex}`);
    }
    seenHits.add(hitKey);
  }
}

function countGuideMismatches(protospacer: string, guide: string): number {
  let mismatches = 0;
  for (let index = 0; index < guide.length; index++) {
    if (guide[index] !== "N" && guide[index] !== protospacer[index]) mismatches += 1;
  }
  return mismatches;
}

function pamSequenceMatches(sequence: string, motif: string): boolean {
  const normalized = sequence.toUpperCase();
  if (normalized.length !== motif.length || !/^[ACGT]+$/.test(normalized)) return false;
  for (let idx = 0; idx < motif.length; idx++) {
    if (!IUPAC[motif[idx]]?.includes(normalized[idx])) return false;
  }
  return true;
}
