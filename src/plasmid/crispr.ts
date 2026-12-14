/**
 * crispr.ts - Local CRISPR guide and PAM/PFS scanning.
 *
 * Pure functions; zero Obsidian imports. This module deliberately implements
 * the embeddable part of guide design: enumerate guide-sized windows, report
 * PAM/PFS placement, rank simple local sequence quality, and expose enough
 * orientation metadata for UI/agent callers to explain what will be ordered.
 *
 * This file is the local-sequence screen. For packaged sidecar off-target
 * scoring, the CRISPR modal calls into `src/plasmid/offtarget-wasm.ts`,
 * which ships compact reference indexes for E. coli K-12 MG1655,
 * S. cerevisiae S288C, and lambda phage. Larger organisms, additional
 * references, custom transcriptomes, and bulge-aware search still require an
 * organism-specific backend such as GuideScan2, ADAPT, CRISPOR, CHOPCHOP, or
 * Cas-OFFinder via the Module Manager.
 *
 * Research defaults:
 *   - SpCas9: 20 nt spacer, 3' NGG PAM, cut about 3 bp upstream of PAM.
 *   - Cas13a: 28 nt spacer, optional/default 3' H PFS (not-G) as used by
 *     CHOPCHOP's Cas13a mode.
 *   - Cas13d/CasRx: 23 nt spacer, no required PFS for the lightweight local
 *     scanner; advanced efficacy models are intentionally left to external
 *     Cas13 design tools.
 */

import { gcContent, reverseComplement } from "./bio";
import { scoreCrisprater } from "./crisprater";
import type { Topology } from "./types";

export type CrisprSystem = "cas9" | "cas13";
export type CrisprFlankKind = "PAM" | "PFS" | "none";
export type CrisprFlankSide = "3prime" | "none";
export type CrisprStrand = 1 | -1;
export type CrisprScoringMethod = "local" | "crisprater";

export interface CrisprProfile {
  id: string;
  label: string;
  system: CrisprSystem;
  guideLength: number;
  flankKind: CrisprFlankKind;
  /** IUPAC motif in target orientation. Empty when flankKind is "none". */
  flankMotif: string;
  flankSide: CrisprFlankSide;
  preferredGcRange: [number, number];
  idealGc: number;
  seedLength: number;
  notes?: string;
}

export interface CrisprGuideCandidate {
  id: string;
  profileId: string;
  nuclease: string;
  system: CrisprSystem;
  guideDna: string;
  guideRna: string;
  /** DNA target/protospacer sequence in target orientation, 5' to 3'. */
  targetDna: string;
  /** RNA representation of targetDna, useful for Cas13 target transcripts. */
  targetRna: string;
  start: number;
  end: number;
  strand: CrisprStrand;
  strandLabel: "top strand" | "bottom strand";
  relationship: string;
  flankKind: CrisprFlankKind;
  flankMotif: string;
  flankSequence: string;
  flankTopSequence: string;
  flankStart?: number;
  flankEnd?: number;
  flankLabel: string;
  cutSite?: number;
  gc: number;
  localSeedMatches: number;
  selfComplementarity: number;
  homopolymer: number;
  score: number;
  /** Raw model score; the separate 0..100 local heuristic stays in score. */
  onTargetScore?: {
    method: "CRISPRater (crisprScore-compatible)";
    value: number;
    sourceVersion: "crisprScore 1.14.0";
  };
  warnings: string[];
}

export interface FindCrisprGuidesOptions {
  profileId?: string;
  profile?: CrisprProfile;
  topology?: Topology;
  maxResults?: number;
  scoringMethod?: CrisprScoringMethod;
}

/**
 * Options for the async streaming scanner. Adds chunked yielding and abort so
 * the UI can keep painting and stay cancellable during long off-target +
 * genome-size scans.
 *
 * - `yieldEvery`: chunk size — number of start positions processed before
 *   yielding to the event loop. Larger = faster end-to-end; smaller = smoother
 *   progress / lower input latency. 200 is a reasonable default for plasmids
 *   in the 10-100 kb range; bump to 1000+ for genome-size scans.
 * - `onProgress`: invoked once per chunk with (positionsDone, positionsTotal)
 *   so callers can paint a "Scanning X / Y candidates..." label.
 * - `signal`: standard AbortSignal. Throws on abort with the signal's `reason`
 *   (or a generic AbortError if none provided).
 */
export interface FindCrisprGuidesAsyncOptions extends FindCrisprGuidesOptions {
  yieldEvery?: number;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

export interface FindCrisprGuidesResult {
  profile: CrisprProfile;
  sequenceLength: number;
  totalCandidates: number;
  returnedCandidates: number;
  guides: CrisprGuideCandidate[];
  /** Present only when an on-target model was explicitly selected. */
  scoringMethod?: "crisprater";
}

export const DEFAULT_CRISPR_PROFILES: CrisprProfile[] = [
  {
    id: "spcas9-ngg",
    label: "SpCas9 (NGG PAM)",
    system: "cas9",
    guideLength: 20,
    flankKind: "PAM",
    flankMotif: "NGG",
    flankSide: "3prime",
    preferredGcRange: [40, 70],
    idealGc: 55,
    seedLength: 12,
    notes: "Default DNA-targeting Cas9 profile.",
  },
  {
    id: "cas13a-h-pfs",
    label: "Cas13a (28 nt, 3' H PFS)",
    system: "cas13",
    guideLength: 28,
    flankKind: "PFS",
    flankMotif: "H",
    flankSide: "3prime",
    preferredGcRange: [35, 65],
    idealGc: 50,
    seedLength: 14,
    notes: "RNA-targeting Cas13a profile with H = A/C/U, not G, at the target 3' flank.",
  },
  {
    id: "cas13d-casrx",
    label: "Cas13d / CasRx (23 nt, no PFS)",
    system: "cas13",
    guideLength: 23,
    flankKind: "none",
    flankMotif: "",
    flankSide: "none",
    preferredGcRange: [35, 65],
    idealGc: 50,
    seedLength: 14,
    notes: "Lightweight RNA-targeting Cas13d/CasRx profile without a required PFS.",
  },
];

const IUPAC_BASES: Record<string, string> = {
  A: "A",
  C: "C",
  G: "G",
  T: "T",
  U: "T",
  N: "ACGT",
  R: "AG",
  Y: "CT",
  W: "AT",
  S: "CG",
  K: "GT",
  M: "AC",
  B: "CGT",
  D: "AGT",
  H: "ACT",
  V: "ACG",
};

const IUPAC_COMPLEMENT: Record<string, string> = {
  A: "T",
  C: "G",
  G: "C",
  T: "A",
  U: "A",
  N: "N",
  R: "Y",
  Y: "R",
  W: "W",
  S: "S",
  K: "M",
  M: "K",
  B: "V",
  D: "H",
  H: "D",
  V: "B",
};

export function getCrisprProfile(profileId: string): CrisprProfile {
  const found = DEFAULT_CRISPR_PROFILES.find((profile) => profile.id === profileId);
  if (!found) {
    throw new Error(`Unknown CRISPR profile: ${profileId}`);
  }
  return { ...found, preferredGcRange: [...found.preferredGcRange] as [number, number] };
}

export function makeCustomCas9Profile(pam: string, guideLength = 20): CrisprProfile {
  const motif = normalizeMotif(pam, "PAM");
  if (motif.length === 0) throw new Error("PAM motif must not be empty");
  if (!Number.isInteger(guideLength) || guideLength < 10 || guideLength > 40) {
    throw new Error("guideLength must be an integer between 10 and 40");
  }
  return {
    id: `custom-cas9-${motif}`,
    label: `Cas9 custom (${motif} PAM)`,
    system: "cas9",
    guideLength,
    flankKind: "PAM",
    flankMotif: motif,
    flankSide: "3prime",
    preferredGcRange: [40, 70],
    idealGc: 55,
    seedLength: Math.min(12, guideLength),
  };
}

export function findCrisprGuides(
  rawSequence: string,
  opts: FindCrisprGuidesOptions = {},
): FindCrisprGuidesResult {
  validateFindGuideOptions(opts);
  const sequence = normalizeDna(rawSequence);
  const profile = validateProfile(opts.profile ?? getCrisprProfile(opts.profileId ?? "spcas9-ngg"));
  validateScoringProfile(profile, opts.scoringMethod);
  const topology = opts.topology ?? "linear";
  const maxResults = clampInteger(opts.maxResults ?? 50, 1, 1_000);

  if (sequence.length === 0) {
    return {
      profile,
      sequenceLength: 0,
      totalCandidates: 0,
      returnedCandidates: 0,
      guides: [],
      ...(opts.scoringMethod === "crisprater" ? { scoringMethod: "crisprater" as const } : {}),
    };
  }

  const guides =
    profile.system === "cas9"
      ? scanCas9(sequence, profile, topology)
      : scanCas13(sequence, profile, topology);

  scoreAndRankGuides(guides, opts.scoringMethod);

  return {
    profile,
    sequenceLength: sequence.length,
    totalCandidates: guides.length,
    returnedCandidates: Math.min(guides.length, maxResults),
    guides: guides.slice(0, maxResults),
    ...(opts.scoringMethod === "crisprater" ? { scoringMethod: "crisprater" as const } : {}),
  };
}

/**
 * Streaming async variant of {@link findCrisprGuides}: yields to the event
 * loop every `yieldEvery` start positions and supports progress reporting +
 * AbortSignal cancellation. Result shape is identical to the sync version.
 *
 * Design notes:
 *   - Reuses the sync scanner's per-position helpers so async and sync
 *     produce identical results.
 *   - We yield via `setTimeout(0)` rather than `queueMicrotask` because the
 *     latter does NOT actually let the browser repaint or process input.
 *   - The abort check runs at every chunk boundary, not every position, so
 *     a worst-case "abort latency" is roughly one chunk's compute time.
 *     `yieldEvery: 200` keeps that under ~5 ms on a modern laptop.
 */
export async function findCrisprGuidesAsync(
  rawSequence: string,
  opts: FindCrisprGuidesAsyncOptions = {},
): Promise<FindCrisprGuidesResult> {
  validateFindGuideOptions(opts, true);
  const sequence = normalizeDna(rawSequence);
  const profile = validateProfile(opts.profile ?? getCrisprProfile(opts.profileId ?? "spcas9-ngg"));
  validateScoringProfile(profile, opts.scoringMethod);
  const topology = opts.topology ?? "linear";
  const maxResults = clampInteger(opts.maxResults ?? 50, 1, 1_000);
  const yieldEvery = clampInteger(opts.yieldEvery ?? 200, 1, 100_000);
  const { onProgress, signal } = opts;

  throwIfAborted(signal);

  if (sequence.length === 0) {
    onProgress?.(0, 0);
    return {
      profile,
      sequenceLength: 0,
      totalCandidates: 0,
      returnedCandidates: 0,
      guides: [],
      ...(opts.scoringMethod === "crisprater" ? { scoringMethod: "crisprater" as const } : {}),
    };
  }

  const out: CrisprGuideCandidate[] = [];
  let total = 0;

  if (profile.system === "cas9") {
    const ctx = makeCas9ScanContext(sequence, profile, topology);
    if (ctx) {
      total = ctx.starts;
      onProgress?.(0, total);
      for (let i = 0; i < ctx.starts; i++) {
        scanCas9Position(ctx, i, out);
        if ((i + 1) % yieldEvery === 0 && i + 1 < ctx.starts) {
          onProgress?.(i + 1, total);
          await yieldToEventLoop();
          throwIfAborted(signal);
        }
      }
    }
  } else {
    const ctx = makeCas13ScanContext(sequence, profile, topology);
    if (ctx) {
      total = ctx.starts;
      onProgress?.(0, total);
      for (let i = 0; i < ctx.starts; i++) {
        scanCas13Position(ctx, i, out);
        if ((i + 1) % yieldEvery === 0 && i + 1 < ctx.starts) {
          onProgress?.(i + 1, total);
          await yieldToEventLoop();
          throwIfAborted(signal);
        }
      }
    }
  }

  onProgress?.(total, total);
  const guides = dedupeCandidates(out);
  scoreAndRankGuides(guides, opts.scoringMethod);

  return {
    profile,
    sequenceLength: sequence.length,
    totalCandidates: guides.length,
    returnedCandidates: Math.min(guides.length, maxResults),
    guides: guides.slice(0, maxResults),
    ...(opts.scoringMethod === "crisprater" ? { scoringMethod: "crisprater" as const } : {}),
  };
}

function validateScoringProfile(profile: CrisprProfile, method?: CrisprScoringMethod): void {
  if (method !== "crisprater") return;
  if (profile.id !== "spcas9-ngg" || profile.system !== "cas9" || profile.guideLength !== 20
    || profile.flankKind !== "PAM" || profile.flankMotif !== "NGG" || profile.flankSide !== "3prime") {
    throw new RangeError("CRISPRater scoring supports only the built-in SpCas9 NGG profile with 20-base guides.");
  }
}

function scoreAndRankGuides(guides: CrisprGuideCandidate[], method?: CrisprScoringMethod): void {
  if (method === "crisprater") {
    for (const guide of guides) {
      if (/^[ACGT]{20}$/.test(guide.guideDna)) {
        guide.onTargetScore = {
          method: "CRISPRater (crisprScore-compatible)",
          value: scoreCrisprater(guide.guideDna),
          sourceVersion: "crisprScore 1.14.0",
        };
      }
    }
  }
  // Score the complete candidate set before maxResults. The local heuristic
  // remains unchanged and breaks ties between equal raw CRISPRater scores.
  guides.sort((a, b) => {
    if (method === "crisprater") {
      if (a.onTargetScore && !b.onTargetScore) return -1;
      if (!a.onTargetScore && b.onTargetScore) return 1;
      if (a.onTargetScore && b.onTargetScore && b.onTargetScore.value !== a.onTargetScore.value) {
        return b.onTargetScore.value - a.onTargetScore.value;
      }
    }
    if (b.score !== a.score) return b.score - a.score;
    if (a.localSeedMatches !== b.localSeedMatches) return a.localSeedMatches - b.localSeedMatches;
    if (a.start !== b.start) return a.start - b.start;
    return b.strand - a.strand;
  });
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal) return;
  if (signal.aborted) {
    const reason = (signal as AbortSignal & { reason?: unknown }).reason;
    if (reason instanceof Error) throw reason;
    if (typeof reason === "string" && reason.length > 0) throw new Error(reason);
    const err = new Error("CRISPR scan aborted");
    err.name = "AbortError";
    throw err;
  }
}

function scanCas9(sequence: string, profile: CrisprProfile, topology: Topology): CrisprGuideCandidate[] {
  const ctx = makeCas9ScanContext(sequence, profile, topology);
  if (!ctx) return [];
  const out: CrisprGuideCandidate[] = [];
  for (let i = 0; i < ctx.starts; i++) {
    scanCas9Position(ctx, i, out);
  }
  return dedupeCandidates(out);
}

const CRISPR_BASE_BIT = new Uint8Array(128);
CRISPR_BASE_BIT[65] = 1; // A
CRISPR_BASE_BIT[67] = 2; // C
CRISPR_BASE_BIT[71] = 4; // G
CRISPR_BASE_BIT[84] = 8; // T

const CRISPR_BASE_2BIT = new Int8Array(128);
CRISPR_BASE_2BIT.fill(-1);
CRISPR_BASE_2BIT[65] = 0; // A
CRISPR_BASE_2BIT[67] = 1; // C
CRISPR_BASE_2BIT[71] = 2; // G
CRISPR_BASE_2BIT[84] = 3; // T

const CRISPR_COMP_CODE = new Uint8Array(128);
CRISPR_COMP_CODE[65] = 84; // A -> T
CRISPR_COMP_CODE[84] = 65; // T -> A
CRISPR_COMP_CODE[67] = 71; // C -> G
CRISPR_COMP_CODE[71] = 67; // G -> C
CRISPR_COMP_CODE[78] = 78; // N -> N

function compileMotifMasks(motif: string): Uint8Array {
  const masks = new Uint8Array(motif.length);
  for (let i = 0; i < motif.length; i++) {
    const allowed = IUPAC_BASES[motif[i]];
    if (!allowed) throw new Error(`Unsupported IUPAC base '${motif[i]}' in motif`);
    let mask = 0;
    for (let j = 0; j < allowed.length; j++) {
      const c = allowed.charCodeAt(j);
      if (c < 128) mask |= CRISPR_BASE_BIT[c];
    }
    masks[i] = mask;
  }
  return masks;
}

function motifMatchesAt(scanSeq: string, offset: number, masks: Uint8Array): boolean {
  const len = masks.length;
  for (let k = 0; k < len; k++) {
    const c = scanSeq.charCodeAt(offset + k);
    if (c >= 128 || (CRISPR_BASE_BIT[c] & masks[k]) === 0) return false;
  }
  return true;
}

function isConcreteAcgtAt(scanSeq: string, offset: number, len: number): boolean {
  for (let k = 0; k < len; k++) {
    const c = scanSeq.charCodeAt(offset + k);
    if (c >= 128 || CRISPR_BASE_BIT[c] === 0) return false;
  }
  return true;
}

type InternalSeedCounts =
  | { readonly kind: "int"; readonly seedLen: number; readonly map: Map<number, number> }
  | { readonly kind: "str"; readonly map: Map<string, number> };

function makeInternalSeedCounts(
  sequence: string,
  seedLength: number,
  topology: Topology,
): InternalSeedCounts {
  if (seedLength <= 12) {
    const map = new Map<number, number>();
    const seqLen = sequence.length;
    if (seqLen >= seedLength) {
      const scanSeq = topology === "circular"
        ? sequence + sequence.slice(0, seedLength - 1)
        : sequence;
      const mask = (1 << (seedLength * 2)) - 1;
      let code = 0;
      let valid = 0;
      for (let i = 0; i < scanSeq.length; i++) {
        const c = scanSeq.charCodeAt(i);
        const digit = c < 128 ? CRISPR_BASE_2BIT[c] : -1;
        if (digit < 0) {
          code = 0;
          valid = 0;
          continue;
        }
        code = ((code << 2) | digit) & mask;
        if (valid < seedLength) {
          valid++;
          if (valid < seedLength) continue;
        }
        map.set(code, (map.get(code) ?? 0) + 1);
      }
    }
    return { kind: "int", seedLen: seedLength, map };
  }
  return { kind: "str", map: makeSeedCounts(sequence, seedLength, topology) };
}

function countInternalSeedMatches(
  seedCounts: InternalSeedCounts,
  guideDna: string,
  seedLength: number,
): number {
  if (seedCounts.kind === "str") {
    return countLocalSeedMatches(seedCounts.map, guideDna, seedLength);
  }
  const len = Math.min(seedLength, guideDna.length);
  if (len !== seedCounts.seedLen) return 0;
  const start = guideDna.length - len;
  let fwdCode = 0;
  let rcCode = 0;
  for (let k = 0; k < len; k++) {
    const cf = guideDna.charCodeAt(start + k);
    const df = cf < 128 ? CRISPR_BASE_2BIT[cf] : -1;
    if (df < 0) return 0;
    fwdCode = (fwdCode << 2) | df;

    const cr = guideDna.charCodeAt(start + len - 1 - k);
    const dr = cr < 128 ? CRISPR_BASE_2BIT[cr] : -1;
    if (dr < 0) return 0;
    // Complement of 2-bit base (A=0<->T=3, C=1<->G=2) is `3 - dr` (i.e. `dr ^ 3`).
    rcCode = (rcCode << 2) | (dr ^ 3);
  }
  const fwd = seedCounts.map.get(fwdCode) ?? 0;
  const rev = rcCode === fwdCode ? 0 : (seedCounts.map.get(rcCode) ?? 0);
  return fwd + rev;
}

interface Cas9ScanContext {
  sequence: string;
  scanSeq: string;
  profile: CrisprProfile;
  topology: Topology;
  guideLen: number;
  flankLen: number;
  starts: number;
  fwdPamMasks: Uint8Array;
  revPamMasks: Uint8Array;
  seedCounts: InternalSeedCounts;
}

function makeCas9ScanContext(
  sequence: string,
  profile: CrisprProfile,
  topology: Topology,
): Cas9ScanContext | null {
  const seqLen = sequence.length;
  const guideLen = profile.guideLength;
  const flankLen = profile.flankMotif.length;
  const windowLen = guideLen + flankLen;
  if (seqLen < windowLen) return null;
  const reversePamMotif = reverseComplementMotif(profile.flankMotif);
  return {
    sequence,
    scanSeq: topology === "circular" ? sequence + sequence.slice(0, windowLen - 1) : sequence,
    profile,
    topology,
    guideLen,
    flankLen,
    starts: scanStartCount(seqLen, windowLen, topology),
    fwdPamMasks: compileMotifMasks(profile.flankMotif),
    revPamMasks: compileMotifMasks(reversePamMotif),
    seedCounts: makeInternalSeedCounts(sequence, profile.seedLength, topology),
  };
}

function scanCas9Position(ctx: Cas9ScanContext, i: number, out: CrisprGuideCandidate[]): void {
  const { sequence, scanSeq, profile, topology, guideLen, flankLen, fwdPamMasks, revPamMasks, seedCounts } = ctx;
  if (motifMatchesAt(scanSeq, i + guideLen, fwdPamMasks) && isConcreteAcgtAt(scanSeq, i, guideLen)) {
    const targetTop = scanSeq.slice(i, i + guideLen);
    const pamTop = scanSeq.slice(i + guideLen, i + guideLen + flankLen);
    out.push(buildCandidate({
      sequence,
      profile,
      targetDna: targetTop,
      guideDna: targetTop,
      targetStartIndex: i,
      targetLength: guideLen,
      flankStartIndex: i + guideLen,
      flankLength: flankLen,
      flankTopSequence: pamTop,
      flankSequence: pamTop,
      strand: 1,
      topology,
      seedCounts,
    }));
  }

  if (motifMatchesAt(scanSeq, i, revPamMasks) && isConcreteAcgtAt(scanSeq, i + flankLen, guideLen)) {
    const pamTopForReverse = scanSeq.slice(i, i + flankLen);
    const targetTopForReverse = scanSeq.slice(i + flankLen, i + flankLen + guideLen);
    const targetRc = reverseComplement(targetTopForReverse);
    out.push(buildCandidate({
      sequence,
      profile,
      targetDna: targetRc,
      guideDna: targetRc,
      targetStartIndex: i + flankLen,
      targetLength: guideLen,
      flankStartIndex: i,
      flankLength: flankLen,
      flankTopSequence: pamTopForReverse,
      flankSequence: reverseComplement(pamTopForReverse),
      strand: -1,
      topology,
      seedCounts,
    }));
  }
}

function scanCas13(sequence: string, profile: CrisprProfile, topology: Topology): CrisprGuideCandidate[] {
  const ctx = makeCas13ScanContext(sequence, profile, topology);
  if (!ctx) return [];
  const out: CrisprGuideCandidate[] = [];
  for (let i = 0; i < ctx.starts; i++) {
    scanCas13Position(ctx, i, out);
  }
  return dedupeCandidates(out);
}

interface Cas13ScanContext {
  sequence: string;
  scanSeq: string;
  profile: CrisprProfile;
  topology: Topology;
  guideLen: number;
  flankLen: number;
  starts: number;
  fwdPfsMasks: Uint8Array;
  revPfsMasks: Uint8Array;
  seedCounts: InternalSeedCounts;
}

function makeCas13ScanContext(
  sequence: string,
  profile: CrisprProfile,
  topology: Topology,
): Cas13ScanContext | null {
  const seqLen = sequence.length;
  const guideLen = profile.guideLength;
  const flankLen = profile.flankKind === "none" ? 0 : profile.flankMotif.length;
  const windowLen = guideLen + flankLen;
  if (seqLen < windowLen) return null;
  const reversePfsMotif = profile.flankKind === "none" ? "" : reverseComplementMotif(profile.flankMotif);
  return {
    sequence,
    scanSeq: topology === "circular" ? sequence + sequence.slice(0, windowLen - 1) : sequence,
    profile,
    topology,
    guideLen,
    flankLen,
    starts: scanStartCount(seqLen, windowLen, topology),
    fwdPfsMasks: flankLen > 0 ? compileMotifMasks(profile.flankMotif) : new Uint8Array(0),
    revPfsMasks: flankLen > 0 ? compileMotifMasks(reversePfsMotif) : new Uint8Array(0),
    seedCounts: makeInternalSeedCounts(sequence, profile.seedLength, topology),
  };
}

function scanCas13Position(ctx: Cas13ScanContext, i: number, out: CrisprGuideCandidate[]): void {
  const { sequence, scanSeq, profile, topology, guideLen, flankLen, fwdPfsMasks, revPfsMasks, seedCounts } = ctx;
  if (
    (flankLen === 0 || motifMatchesAt(scanSeq, i + guideLen, fwdPfsMasks)) &&
    isConcreteAcgtAt(scanSeq, i, guideLen)
  ) {
    const targetTop = scanSeq.slice(i, i + guideLen);
    const pfsTop = flankLen > 0 ? scanSeq.slice(i + guideLen, i + guideLen + flankLen) : "";
    out.push(buildCandidate({
      sequence,
      profile,
      targetDna: targetTop,
      guideDna: reverseComplement(targetTop),
      targetStartIndex: i,
      targetLength: guideLen,
      flankStartIndex: flankLen > 0 ? i + guideLen : undefined,
      flankLength: flankLen,
      flankTopSequence: pfsTop,
      flankSequence: pfsTop,
      strand: 1,
      topology,
      seedCounts,
    }));
  }

  if (
    (flankLen === 0 || motifMatchesAt(scanSeq, i, revPfsMasks)) &&
    isConcreteAcgtAt(scanSeq, i + flankLen, guideLen)
  ) {
    const pfsTopForReverse = flankLen > 0 ? scanSeq.slice(i, i + flankLen) : "";
    const targetTopForReverse = scanSeq.slice(i + flankLen, i + flankLen + guideLen);
    const targetDna = reverseComplement(targetTopForReverse);
    out.push(buildCandidate({
      sequence,
      profile,
      targetDna,
      guideDna: targetTopForReverse,
      targetStartIndex: i + flankLen,
      targetLength: guideLen,
      flankStartIndex: flankLen > 0 ? i : undefined,
      flankLength: flankLen,
      flankTopSequence: pfsTopForReverse,
      flankSequence: flankLen > 0 ? reverseComplement(pfsTopForReverse) : "",
      strand: -1,
      topology,
      seedCounts,
    }));
  }
}

function buildCandidate(args: {
  sequence: string;
  profile: CrisprProfile;
  targetDna: string;
  guideDna: string;
  targetStartIndex: number;
  targetLength: number;
  flankStartIndex?: number;
  flankLength: number;
  flankTopSequence: string;
  flankSequence: string;
  strand: CrisprStrand;
  topology: Topology;
  seedCounts: InternalSeedCounts;
}): CrisprGuideCandidate {
  const {
    sequence,
    profile,
    targetDna,
    guideDna,
    targetStartIndex,
    targetLength,
    flankStartIndex,
    flankLength,
    flankTopSequence,
    flankSequence,
    strand,
    topology,
    seedCounts,
  } = args;

  const targetRange = indexRange(sequence.length, targetStartIndex, targetLength, topology);
  const flankRange =
    flankStartIndex !== undefined && flankLength > 0
      ? indexRange(sequence.length, flankStartIndex, flankLength, topology)
      : undefined;
  const guideRna = dnaToRna(guideDna);
  const targetRna = dnaToRna(targetDna);
  const quality = scoreGuide(profile, guideDna, seedCounts);
  const strandLabel = strand === 1 ? "top strand" : "bottom strand";
  const flankLabel =
    profile.flankKind === "none"
      ? "No required PFS"
      : `${profile.flankKind} ${flankSequence} at ${flankRange?.start ?? "?"}..${flankRange?.end ?? "?"}`;
  const cutSite =
    profile.system === "cas9" && flankRange
      ? inferCas9CutSite(sequence.length, flankRange, strand)
      : undefined;
  const relationship =
    profile.system === "cas9"
      ? strand === 1
        ? "guide matches the top-strand protospacer; PAM is 3' downstream on the top strand"
        : "guide matches the bottom-strand protospacer; PAM is 3' of the guide but upstream on the top strand"
      : strand === 1
        ? "crRNA spacer is antisense to the top-strand RNA target"
        : "crRNA spacer is antisense to the bottom-strand RNA target";

  return {
    id: `${profile.id}:${strand}:${targetRange.start}:${targetRange.end}:${flankRange?.start ?? 0}:${flankRange?.end ?? 0}`,
    profileId: profile.id,
    nuclease: profile.label,
    system: profile.system,
    guideDna,
    guideRna,
    targetDna,
    targetRna,
    start: targetRange.start,
    end: targetRange.end,
    strand,
    strandLabel,
    relationship,
    flankKind: profile.flankKind,
    flankMotif: profile.flankMotif,
    flankSequence,
    flankTopSequence,
    flankStart: flankRange?.start,
    flankEnd: flankRange?.end,
    flankLabel,
    cutSite,
    gc: quality.gc,
    localSeedMatches: quality.localSeedMatches,
    selfComplementarity: quality.selfComplementarity,
    homopolymer: quality.homopolymer,
    score: quality.score,
    warnings: quality.warnings,
  };
}

function scoreGuide(
  profile: CrisprProfile,
  guideDna: string,
  seedCounts: InternalSeedCounts,
): {
  gc: number;
  localSeedMatches: number;
  selfComplementarity: number;
  homopolymer: number;
  score: number;
  warnings: string[];
} {
  const warnings: string[] = [];
  const gc = gcContent(guideDna);
  const [minGc, maxGc] = profile.preferredGcRange;
  const localSeedMatches = countInternalSeedMatches(seedCounts, guideDna, profile.seedLength);
  const selfComplementarity = longestSelfComplementaryStem(guideDna);
  const homopolymer = longestHomopolymer(guideDna);

  let score = 100;
  score -= Math.abs(gc - profile.idealGc) * 0.55;

  if (gc < minGc || gc > maxGc) {
    score -= 18;
    warnings.push(`GC ${gc.toFixed(0)}% outside preferred ${minGc}-${maxGc}%`);
  }

  if (homopolymer >= 4) {
    score -= Math.min(28, (homopolymer - 3) * 8);
    warnings.push(`${homopolymer} nt homopolymer`);
  }

  if (guideDna.includes("TTTT")) {
    score -= profile.system === "cas9" ? 12 : 6;
    warnings.push(profile.system === "cas9" ? "contains TTTT Pol III terminator motif" : "contains UUUU in guide RNA");
  }

  if (selfComplementarity >= 4) {
    score -= Math.min(24, (selfComplementarity - 3) * 5);
    warnings.push(`${selfComplementarity} nt self-complementary stem`);
  }

  if (localSeedMatches > 1) {
    score -= Math.min(35, (localSeedMatches - 1) * 12);
    warnings.push(`${localSeedMatches} local seed matches in this sequence`);
  }

  if (profile.system === "cas9" && !guideDna.startsWith("G")) {
    score -= 2;
    warnings.push("does not start with G for U6 expression");
  }

  return {
    gc,
    localSeedMatches,
    selfComplementarity,
    homopolymer,
    score: Math.max(0, Math.min(100, Math.round(score))),
    warnings,
  };
}

function normalizeDna(raw: string): string {
  if (typeof raw !== "string") throw new Error("sequence must be a string");
  const sequence = raw.replace(/\s+/g, "").toUpperCase().replace(/U/g, "T");
  if (!/^[ACGTN]*$/.test(sequence)) {
    throw new Error("sequence may contain only A, C, G, T, U, or N");
  }
  return sequence;
}

function validateFindGuideOptions(
  opts: FindCrisprGuidesOptions | FindCrisprGuidesAsyncOptions,
  asyncOptions = false,
): void {
  if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
    throw new TypeError("CRISPR guide options must be an object");
  }
  if (opts.profileId !== undefined && (typeof opts.profileId !== "string" || !opts.profileId.trim())) {
    throw new TypeError("CRISPR profileId must be a non-empty string when provided");
  }
  if (opts.topology !== undefined && opts.topology !== "linear" && opts.topology !== "circular") {
    throw new Error("CRISPR topology must be linear or circular");
  }
  if (opts.scoringMethod !== undefined && opts.scoringMethod !== "local" && opts.scoringMethod !== "crisprater") {
    throw new RangeError("CRISPR scoringMethod must be local or crisprater");
  }
  if (opts.maxResults !== undefined && (!Number.isSafeInteger(opts.maxResults) || opts.maxResults < 1)) {
    throw new RangeError("CRISPR maxResults must be a positive safe integer");
  }
  if (asyncOptions) {
    const asyncOpts = opts as FindCrisprGuidesAsyncOptions;
    if (asyncOpts.yieldEvery !== undefined && (!Number.isSafeInteger(asyncOpts.yieldEvery) || asyncOpts.yieldEvery < 1)) {
      throw new RangeError("CRISPR yieldEvery must be a positive safe integer");
    }
    if (asyncOpts.onProgress !== undefined && typeof asyncOpts.onProgress !== "function") {
      throw new TypeError("CRISPR onProgress must be a function when provided");
    }
  }
}

function normalizeMotif(raw: string, label: string): string {
  if (typeof raw !== "string") throw new Error(`${label} motif must be a string`);
  const motif = raw.replace(/\s+/g, "").toUpperCase().replace(/U/g, "T");
  for (let i = 0; i < motif.length; i++) {
    if (!IUPAC_BASES[motif[i]]) {
      throw new Error(`${label} motif contains unsupported IUPAC base '${motif[i]}' at position ${i + 1}`);
    }
  }
  return motif;
}

function validateProfile(profile: CrisprProfile): CrisprProfile {
  if (!profile || typeof profile !== "object") {
    throw new Error("CRISPR profile must be an object");
  }
  if (typeof profile.id !== "string" || !profile.id.trim()) {
    throw new Error("CRISPR profile id must be a non-empty string");
  }
  if (typeof profile.label !== "string" || !profile.label.trim()) {
    throw new Error("CRISPR profile label must be a non-empty string");
  }
  if (profile.system !== "cas9" && profile.system !== "cas13") {
    throw new Error("CRISPR profile system must be cas9 or cas13");
  }
  if (profile.flankKind !== "PAM" && profile.flankKind !== "PFS" && profile.flankKind !== "none") {
    throw new Error("CRISPR profile flankKind must be PAM, PFS, or none");
  }
  if (profile.system === "cas9" && profile.flankKind !== "PAM") {
    throw new Error("Cas9 profiles require a PAM flank");
  }
  if (profile.system === "cas13" && profile.flankKind === "PAM") {
    throw new Error("Cas13 profiles may use a PFS flank or no flank");
  }
  if (!Number.isInteger(profile.guideLength) || profile.guideLength < 10 || profile.guideLength > 60) {
    throw new Error("CRISPR guide length must be an integer between 10 and 60");
  }
  const flankMotif = profile.flankKind === "none" ? "" : normalizeMotif(profile.flankMotif, profile.flankKind);
  if (profile.flankKind !== "none" && profile.flankSide !== "3prime") {
    throw new Error("Only 3' PAM/PFS profiles are supported by the local scanner");
  }
  if (profile.flankKind === "none" && profile.flankSide !== "none") {
    throw new Error("Flank-free CRISPR profiles must use flankSide none");
  }
  if (!Array.isArray(profile.preferredGcRange) || profile.preferredGcRange.length !== 2) {
    throw new Error("CRISPR preferredGcRange must contain [minimum, maximum]");
  }
  const [minGc, maxGc] = profile.preferredGcRange;
  if (
    !Number.isFinite(minGc) || !Number.isFinite(maxGc)
    || minGc < 0 || maxGc > 100 || minGc > maxGc
  ) {
    throw new Error("CRISPR preferredGcRange must be finite, ordered, and within 0..100");
  }
  if (!Number.isFinite(profile.idealGc) || profile.idealGc < minGc || profile.idealGc > maxGc) {
    throw new Error("CRISPR idealGc must be finite and within preferredGcRange");
  }
  if (!Number.isInteger(profile.seedLength)) {
    throw new Error("CRISPR seedLength must be an integer");
  }
  return {
    ...profile,
    id: profile.id.trim(),
    label: profile.label.trim(),
    flankMotif,
    seedLength: clampInteger(profile.seedLength, 6, profile.guideLength),
    preferredGcRange: [minGc, maxGc],
  };
}

function reverseComplementMotif(motif: string): string {
  let out = "";
  for (let i = motif.length - 1; i >= 0; i--) {
    const comp = IUPAC_COMPLEMENT[motif[i]];
    if (!comp) throw new Error(`Unsupported IUPAC base '${motif[i]}' in motif`);
    out += comp;
  }
  return out;
}

function dnaToRna(sequence: string): string {
  return sequence.replace(/T/g, "U");
}

function scanStartCount(seqLen: number, windowLen: number, topology: Topology): number {
  return topology === "circular" ? seqLen : Math.max(0, seqLen - windowLen + 1);
}

function indexRange(seqLen: number, startIndex: number, length: number, topology: Topology): { start: number; end: number } {
  if (topology === "linear") {
    return { start: startIndex + 1, end: startIndex + length };
  }
  return {
    start: wrapCoord(seqLen, startIndex),
    end: wrapCoord(seqLen, startIndex + length - 1),
  };
}

function inferCas9CutSite(
  seqLen: number,
  flankRange: { start: number; end: number },
  strand: CrisprStrand,
): number {
  // `cutSite` is the 1-based base immediately before the approximate blunt
  // break.  SpCas9 cuts three complete protospacer bases away from the PAM:
  // for a top-strand N20-NGG target whose PAM starts at p, the seam is after
  // p-4 (between protospacer bases 17 and 18).  `wrapCoord` accepts a 0-based
  // index, hence the additional -1 in the forward conversion.  The reverse
  // expression already converts the top-strand seam after PAM-end+3 into the
  // corresponding 0-based index.
  return strand === 1
    ? wrapCoord(seqLen, flankRange.start - 5)
    : wrapCoord(seqLen, flankRange.end + 2);
}

function wrapCoord(seqLen: number, zeroBasedIndex: number): number {
  return ((zeroBasedIndex % seqLen) + seqLen) % seqLen + 1;
}

export function makeSeedCounts(
  sequence: string,
  seedLength: number,
  topology: Topology = "linear",
): Map<string, number> {
  const normalizedSequence = normalizeDna(sequence);
  if (!Number.isSafeInteger(seedLength) || seedLength < 1) {
    throw new RangeError("seedLength must be a positive safe integer");
  }
  if (topology !== "linear" && topology !== "circular") {
    throw new Error("topology must be linear or circular");
  }
  const counts = new Map<string, number>();
  const seqLen = normalizedSequence.length;
  if (seqLen < seedLength) return counts;
  const starts = topology === "circular"
    ? seqLen
    : seqLen - seedLength + 1;
  const scanSeq = topology === "circular"
    ? normalizedSequence + normalizedSequence.slice(0, seedLength - 1)
    : normalizedSequence;
  for (let i = 0; i < starts; i++) {
    const seed = scanSeq.slice(i, i + seedLength);
    counts.set(seed, (counts.get(seed) ?? 0) + 1);
  }
  return counts;
}

export function countLocalSeedMatches(
  seedCounts: Map<string, number>,
  guideDna: string,
  seedLength: number,
): number {
  if (!(seedCounts instanceof Map)) throw new TypeError("seedCounts must be a Map");
  const normalizedGuide = normalizeDna(guideDna);
  if (!Number.isSafeInteger(seedLength) || seedLength < 1) {
    throw new RangeError("seedLength must be a positive safe integer");
  }
  const len = Math.min(seedLength, normalizedGuide.length);
  const seed = normalizedGuide.slice(normalizedGuide.length - len);
  const rcSeed = reverseComplement(seed);
  const fwd = seedCounts.get(seed) ?? 0;
  const rev = rcSeed === seed ? 0 : (seedCounts.get(rcSeed) ?? 0);
  return fwd + rev;
}

function longestHomopolymer(sequence: string): number {
  let best = 0;
  let current = 0;
  let prev = -1;
  for (let i = 0; i < sequence.length; i++) {
    const code = sequence.charCodeAt(i);
    current = code === prev ? current + 1 : 1;
    prev = code;
    if (current > best) best = current;
  }
  return best;
}

function longestSelfComplementaryStem(sequence: string): number {
  const seqLen = sequence.length;
  const maxLen = Math.min(8, seqLen >>> 1);
  for (let len = maxLen; len >= 4; len--) {
    const iLimit = seqLen - len * 2;
    for (let i = 0; i <= iLimit; i++) {
      const iEnd = i + len - 1;
      const firstComp = CRISPR_COMP_CODE[sequence.charCodeAt(iEnd)];
      const jLimit = seqLen - len;
      for (let j = i + len; j <= jLimit; j++) {
        if (sequence.charCodeAt(j) !== firstComp) continue;
        let match = true;
        for (let k = 1; k < len; k++) {
          if (sequence.charCodeAt(j + k) !== CRISPR_COMP_CODE[sequence.charCodeAt(iEnd - k)]) {
            match = false;
            break;
          }
        }
        if (match) return len;
      }
    }
  }
  return 0;
}

function dedupeCandidates(candidates: CrisprGuideCandidate[]): CrisprGuideCandidate[] {
  const seen = new Set<string>();
  const out: CrisprGuideCandidate[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    out.push(candidate);
  }
  return out;
}

function clampInteger(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/** A reference hit as the off-target engine reports it; `pos` is 0-based. */
export interface ReferenceHit {
  chrom: string;
  pos: number;
  strand: "+" | "-";
  mismatches: number;
  pamSeq: string;
}

export interface ReferenceHitSummary<H extends ReferenceHit> {
  /** The guide's own locus, when the plasmid is known to be the reference. */
  own?: H;
  /** Hits that count against specificity. */
  others: H[];
  bins: Map<number, number>;
  tier: "ok" | "warn" | "bad";
  label: string;
}

/**
 * Split a guide's reference hits into its own locus and the rest. The own
 * locus is the perfect hit with the guide's chromosome (the plasmid's GenBank
 * version), position, strand and PAM; nothing else is subtracted. When a hit
 * sits at the guide's coordinates but the plasmid does not name its reference,
 * the count is "reference hits", not off-targets.
 */
export function summarizeReferenceHits<H extends ReferenceHit>(
  guide: Pick<CrisprGuideCandidate, "start" | "end" | "strand" | "flankStart" | "flankEnd" | "flankSequence">,
  hits: readonly H[],
  chromosomes: readonly string[],
  identity?: { accession?: string; version?: string },
): ReferenceHitSummary<H> {
  const up = (s: string): string => s.toUpperCase();
  const base = (s: string): string => up(s).replace(/\.\d+$/, "");
  const token = (s?: string): string => s?.trim().split(/\s+/)[0] ?? "";
  const top = guide.strand === 1;
  const atGuide = (h: H): boolean =>
    h.mismatches === 0
    && h.strand === (top ? "+" : "-")
    && guide.end >= guide.start
    && h.pos === (top ? guide.start : guide.end) - 1
    && (top ? guide.flankStart === guide.end + 1 : guide.flankEnd === guide.start - 1)
    && up(h.pamSeq) === up(guide.flankSequence);
  const version = token(identity?.version);
  const named = version || token(identity?.accession);
  const chrom = version ? chromosomes.find((c) => up(c) === up(version)) : undefined;
  const elsewhere = !chrom
    && /^[A-Z]{1,6}_?\d{5,}(\.\d+)?$/i.test(named)
    && !chromosomes.some((c) => base(c) === base(named));
  const own = chrom ? hits.find((h) => h.chrom === chrom && atGuide(h)) : undefined;
  const unclassified = !chrom && !elsewhere && hits.some(atGuide);
  const others = hits.filter((h) => h !== own);
  const bins = new Map<number, number>();
  for (const h of others) bins.set(h.mismatches, (bins.get(h.mismatches) ?? 0) + 1);
  const zero = bins.get(0) ?? 0;
  const one = bins.get(1) ?? 0;
  const kind = unclassified ? "reference hit" : "off-target match";
  const pluralKind = unclassified ? "reference hits" : "off-target matches";
  const note = unclassified ? " (own site not identified)" : "";
  // A large near-perfect-hit burden is not "highly specific" merely because
  // none of those sites is an exact match. Allow up to two 1-mm hits, and
  // surface larger 1-mm sets for review.
  const tier = zero === 0
    ? one > 2 ? "warn" : "ok"
    : zero === 1 && one <= 2 ? "warn" : "bad";
  const label = zero === 0 && one > 2
    ? `Review specificity: ${one} one-mismatch ${pluralKind}${note}`
    : tier === "ok"
    ? `Highly specific: no perfect ${kind}`
    : tier === "warn"
      ? `Borderline: 1 perfect ${kind}${note}`
      : `Poor specificity: ${zero} perfect ${kind}${unclassified ? "s" : "es"}${note}`;
  return { own, others, bins, tier, label };
}
