import { MULTIPART_TRANSFORM_REFUSAL } from "./plasmid/multipart-guard";
/**
 * Guardrails for HTTP bridge analysis endpoints.
 *
 * These routes are callable by local agents even when bridge writes are disabled,
 * so they need explicit work budgets before invoking quadratic or output-heavy
 * pure functions.
 */

import { reverseComplement } from "./plasmid/bio";
import type { Ab1AllocationClaims } from "./plasmid/ab1";
import type { AssemblyFragment, AssemblyOptions } from "./plasmid/gibson";
import type { Feature, Plasmid } from "./plasmid/types";

export const MAX_BRIDGE_ASSEMBLY_FRAGMENTS = 12;
export const MAX_BRIDGE_ASSEMBLY_FRAGMENT_BASES = 50_000;
export const MAX_BRIDGE_ASSEMBLY_TOTAL_BASES = 200_000;
export const MAX_BRIDGE_ASSEMBLY_FRAGMENT_FEATURES = 1_000;
export const MAX_BRIDGE_ASSEMBLY_OVERLAP = 200;
export const MAX_BRIDGE_ASSEMBLY_OVERHANG = 12;

export const MAX_BRIDGE_PCR_TEMPLATE_BASES = 200_000;
export const MIN_BRIDGE_PCR_PRIMER_BASES = 12;
export const MAX_BRIDGE_PCR_PRIMER_BASES = 120;
export const MAX_BRIDGE_PCR_MISMATCHES = 3;
export const MAX_BRIDGE_PCR_BINDING_SITES = 200;
export const MAX_BRIDGE_PCR_BINDING_PAIRS = 10_000;

export const MAX_BRIDGE_CODON_OPTIMIZE_BASES = 30_000;

export const MAX_BRIDGE_RESTRICTION_SEQUENCE_BASES = 250_000;
export const MAX_BRIDGE_RESTRICTION_ENZYMES = 256;
export const MAX_BRIDGE_RESTRICTION_SCAN_WORK = 20_000_000;
export const MAX_BRIDGE_RESTRICTION_SITE_RESULTS = 20_000;

export const MAX_BRIDGE_DIGEST_FRAGMENTS = 2_000;
export const MAX_BRIDGE_DIGEST_INLINE_SEQUENCE_BASES = 200_000;

export const MAX_BRIDGE_TRANSLATE_BASES = 60_000;

export const MAX_BRIDGE_ORF_SEQUENCE_BASES = 200_000;
export const MIN_BRIDGE_ORF_MIN_LENGTH_AA = 10;
export const MAX_BRIDGE_ORF_RESULTS = 2_000;
// Full default ORF output for NC_000932 is 256,532 aa across 706 ORFs.
// Keep that UI-visible chloroplast scan available while bounding allocation.
export const MAX_BRIDGE_ORF_TOTAL_PROTEIN_AA = 400_000;

/**
 * HTTP bridge Sanger limits are intentionally tighter than the in-app import
 * limit. Bridge responses inline every fluorescence sample as JSON numbers,
 * which is substantially larger than the source AB1 binary.
 */
export const MAX_BRIDGE_SANGER_AB1_BYTES = 2 * 1024 * 1024;
export const MAX_BRIDGE_SANGER_DIRECTORY_ENTRIES = 2_048;
export const MAX_BRIDGE_SANGER_TRACE_SAMPLES_PER_CHANNEL = 100_000;
export const MAX_BRIDGE_SANGER_TRACE_SAMPLES_TOTAL = 300_000;
export const MAX_BRIDGE_SANGER_BASE_CALLS = 10_000;
export const MAX_BRIDGE_SANGER_PEAK_POSITIONS = 10_000;
export const MAX_BRIDGE_SANGER_QUALITY_SCORES = 10_000;
export const MAX_BRIDGE_SANGER_SAMPLE_NAME_ELEMENTS = 4_096;

export const MAX_BRIDGE_BATCH_PLASMIDS = 25;
export const MAX_BRIDGE_BATCH_TOTAL_SEQUENCE_BASES = 500_000;
export const MAX_BRIDGE_BATCH_RESTRICTION_SCAN_WORK = 25_000_000;
export const MAX_BRIDGE_BATCH_DIGEST_FRAGMENTS = 5_000;
export const MAX_BRIDGE_VAULT_SCAN_PLASMIDS = 200;
export const MAX_BRIDGE_VAULT_SCAN_TOTAL_SEQUENCE_BASES = 1_000_000;
export const MAX_BRIDGE_VAULT_SCAN_WORK = 2_000_000;

export interface BridgeAssemblyInput {
  fragments: AssemblyFragment[];
  options: AssemblyOptions;
}

export interface BridgePcrInput {
  forwardPrimer: string;
  reversePrimer: string;
  templateSequence: string;
  maxMismatches: number;
}

export interface BridgeDigestResponseBudget {
  omitSequences: boolean;
  sequenceOmissionReason?: string;
}

export interface BridgeSangerResultBudgetInput {
  channelSampleCounts: readonly number[];
  baseCallCount: number;
  traceLength: number;
}

function cleanDna(raw: string, label: string, allowN: boolean, allowIupac = false): string {
  const clean = raw.replace(/\s+/g, "").toUpperCase();
  if (!clean) throw new Error(`${label} must contain at least one DNA base.`);
  const allowed = allowIupac ? /^[ACGTNRYSWKMBDHV]+$/ : allowN ? /^[ACGTN]+$/ : /^[ACGT]+$/;
  if (!allowed.test(clean)) {
    throw new Error(
      `${label} may contain only ${allowIupac ? "DNA IUPAC symbols (A, C, G, T, N, R, Y, S, W, K, M, B, D, H, or V)" : allowN ? "A, C, G, T, or N" : "A, C, G, or T"}.`,
    );
  }
  return clean;
}

function finiteInteger(value: unknown, label: string): number | null {
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(`${label} must be an integer.`);
  }
  return value;
}

function countBindingSitesWithCap(
  text: string,
  pattern: string,
  maxMismatches: number,
  cap: number,
): number {
  const pLen = pattern.length;
  const tLen = text.length;
  if (pLen === 0 || pLen > tLen) return 0;

  let hits = 0;
  if (maxMismatches === 0) {
    let pos = 0;
    while (pos <= tLen - pLen) {
      const idx = text.indexOf(pattern, pos);
      if (idx === -1) break;
      hits++;
      if (hits > cap) return hits;
      pos = idx + 1;
    }
    return hits;
  }

  for (let i = 0; i <= tLen - pLen; i++) {
    let mismatches = 0;
    for (let j = 0; j < pLen; j++) {
      if (text[i + j] !== pattern[j]) {
        mismatches++;
        if (mismatches > maxMismatches) break;
      }
    }
    if (mismatches <= maxMismatches) {
      hits++;
      if (hits > cap) return hits;
    }
  }

  return hits;
}

export function normalizeBridgeAssemblyInput(
  rawFragments: unknown,
  rawOptions: Record<string, unknown>,
): BridgeAssemblyInput {
  if (!Array.isArray(rawFragments)) {
    throw new Error('"fragments" must be an array.');
  }
  if (rawFragments.length < 2) {
    throw new Error("At least 2 fragments are required for assembly.");
  }
  if (rawFragments.length > MAX_BRIDGE_ASSEMBLY_FRAGMENTS) {
    throw new Error(
      `Assembly accepts at most ${MAX_BRIDGE_ASSEMBLY_FRAGMENTS} fragments per request.`,
    );
  }

  let totalBases = 0;
  const fragments: AssemblyFragment[] = rawFragments.map((entry, idx) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`Fragment ${idx + 1} must be an object.`);
    }
    const rec = entry as Record<string, unknown>;
    if ("multipart" in rec) throw new Error(MULTIPART_TRANSFORM_REFUSAL);
    if (typeof rec.sequence !== "string") {
      throw new Error(`Fragment ${idx + 1} "sequence" must be a string.`);
    }

    const sequence = cleanDna(rec.sequence, `Fragment ${idx + 1} sequence`, true, true);
    if (sequence.length > MAX_BRIDGE_ASSEMBLY_FRAGMENT_BASES) {
      throw new Error(
        `Fragment ${idx + 1} is too long (${sequence.length} bp; max ${MAX_BRIDGE_ASSEMBLY_FRAGMENT_BASES} bp).`,
      );
    }
    totalBases += sequence.length;
    if (totalBases > MAX_BRIDGE_ASSEMBLY_TOTAL_BASES) {
      throw new Error(
        `Assembly input is too large (${totalBases} bp; max ${MAX_BRIDGE_ASSEMBLY_TOTAL_BASES} bp).`,
      );
    }

    if (rec.reverseComplement !== undefined && typeof rec.reverseComplement !== "boolean") {
      throw new Error(`Fragment ${idx + 1} "reverseComplement" must be a boolean.`);
    }
    const features = rec.features;
    if (features !== undefined) {
      if (!Array.isArray(features)) {
        throw new Error(`Fragment ${idx + 1} "features" must be an array when provided.`);
      }
      if (features.length > MAX_BRIDGE_ASSEMBLY_FRAGMENT_FEATURES) {
        throw new Error(
          `Fragment ${idx + 1} has too many features (${features.length}; max ${MAX_BRIDGE_ASSEMBLY_FRAGMENT_FEATURES}).`,
        );
      }
    }

    return {
      name:
        typeof rec.name === "string" && rec.name.trim()
          ? rec.name.trim().slice(0, 120)
          : `Fragment ${idx + 1}`,
      sequence,
      ...(rec.reverseComplement !== undefined ? { reverseComplement: rec.reverseComplement as boolean } : {}),
      ...(features !== undefined ? { features: features as Feature[] } : {}),
    };
  });

  const options: AssemblyOptions = {};
  if (rawOptions.mode !== undefined) {
    if (rawOptions.mode !== "gibson" && rawOptions.mode !== "goldengate") {
      throw new Error('"mode" must be "gibson" or "goldengate".');
    }
    options.mode = rawOptions.mode;
  }

  const minOverlap = finiteInteger(rawOptions.minOverlap, "minOverlap");
  const maxOverlap = finiteInteger(rawOptions.maxOverlap, "maxOverlap");
  const overhangLength = finiteInteger(rawOptions.overhangLength, "overhangLength");

  if (minOverlap !== null) {
    if (minOverlap < 1 || minOverlap > MAX_BRIDGE_ASSEMBLY_OVERLAP) {
      throw new Error(`minOverlap must be between 1 and ${MAX_BRIDGE_ASSEMBLY_OVERLAP} bp.`);
    }
    options.minOverlap = minOverlap;
  }
  if (maxOverlap !== null) {
    if (maxOverlap < 1 || maxOverlap > MAX_BRIDGE_ASSEMBLY_OVERLAP) {
      throw new Error(`maxOverlap must be between 1 and ${MAX_BRIDGE_ASSEMBLY_OVERLAP} bp.`);
    }
    if (minOverlap !== null && maxOverlap < minOverlap) {
      throw new Error("maxOverlap must be greater than or equal to minOverlap.");
    }
    options.maxOverlap = maxOverlap;
  }
  if (overhangLength !== null) {
    if (overhangLength < 1 || overhangLength > MAX_BRIDGE_ASSEMBLY_OVERHANG) {
      throw new Error(`overhangLength must be between 1 and ${MAX_BRIDGE_ASSEMBLY_OVERHANG} bp.`);
    }
    options.overhangLength = overhangLength;
  }

  return { fragments, options };
}

export function normalizeBridgePcrInput(
  template: Plasmid,
  forwardPrimerRaw: string,
  reversePrimerRaw: string,
  maxMismatchesRaw: unknown,
): BridgePcrInput {
  const templateSeq = cleanDna(template.sequence ?? "", "Template sequence", true);
  if (templateSeq.length > MAX_BRIDGE_PCR_TEMPLATE_BASES) {
    throw new Error(
      `PCR template is too long (${templateSeq.length} bp; max ${MAX_BRIDGE_PCR_TEMPLATE_BASES} bp).`,
    );
  }

  const forwardPrimer = cleanDna(forwardPrimerRaw, "Forward primer", true, true);
  const reversePrimer = cleanDna(reversePrimerRaw, "Reverse primer", true, true);
  for (const [label, primer] of [
    ["Forward primer", forwardPrimer],
    ["Reverse primer", reversePrimer],
  ] as const) {
    if (primer.length < MIN_BRIDGE_PCR_PRIMER_BASES) {
      throw new Error(`${label} is too short (min ${MIN_BRIDGE_PCR_PRIMER_BASES} bp).`);
    }
    if (primer.length > MAX_BRIDGE_PCR_PRIMER_BASES) {
      throw new Error(`${label} is too long (max ${MAX_BRIDGE_PCR_PRIMER_BASES} bp).`);
    }
  }

  const maxMismatches = finiteInteger(maxMismatchesRaw, "maxMismatches") ?? 0;
  if (maxMismatches < 0 || maxMismatches > MAX_BRIDGE_PCR_MISMATCHES) {
    throw new Error(`maxMismatches must be between 0 and ${MAX_BRIDGE_PCR_MISMATCHES}.`);
  }

  const searchSeq = template.topology === "circular" ? templateSeq + templateSeq : templateSeq;
  const forwardHits = countBindingSitesWithCap(
    searchSeq,
    forwardPrimer,
    maxMismatches,
    MAX_BRIDGE_PCR_BINDING_SITES,
  );
  const reverseHits = countBindingSitesWithCap(
    searchSeq,
    reverseComplement(reversePrimer),
    maxMismatches,
    MAX_BRIDGE_PCR_BINDING_SITES,
  );

  if (forwardHits > MAX_BRIDGE_PCR_BINDING_SITES || reverseHits > MAX_BRIDGE_PCR_BINDING_SITES) {
    throw new Error(
      `PCR primer search produced too many binding sites (forward=${forwardHits}, reverse=${reverseHits}; max ${MAX_BRIDGE_PCR_BINDING_SITES} each).`,
    );
  }
  const pairings = forwardHits * reverseHits;
  if (pairings > MAX_BRIDGE_PCR_BINDING_PAIRS) {
    throw new Error(
      `PCR primer search produced too many candidate pairings (${pairings}; max ${MAX_BRIDGE_PCR_BINDING_PAIRS}).`,
    );
  }

  return { forwardPrimer, reversePrimer, templateSequence: templateSeq, maxMismatches };
}

export function assertBridgeCodonOptimizeBudget(rawSequence: string): string {
  const sequence = cleanDna(rawSequence, "Codon optimization sequence", true);
  if (sequence.length > MAX_BRIDGE_CODON_OPTIMIZE_BASES) {
    throw new Error(
      `Codon optimization sequence is too long (${sequence.length} bp; max ${MAX_BRIDGE_CODON_OPTIMIZE_BASES} bp).`,
    );
  }
  return sequence;
}

export function assertBridgeRestrictionScanBudget(
  sequenceLength: number,
  enzymeCount: number,
  label = "Restriction scan",
): void {
  if (!Number.isFinite(sequenceLength) || sequenceLength < 0) {
    throw new Error(`${label} sequence length is invalid.`);
  }
  if (!Number.isFinite(enzymeCount) || enzymeCount < 1) {
    throw new Error(`${label} requires at least one enzyme.`);
  }
  if (sequenceLength > MAX_BRIDGE_RESTRICTION_SEQUENCE_BASES) {
    throw new Error(
      `${label} sequence is too long (${sequenceLength} bp; max ${MAX_BRIDGE_RESTRICTION_SEQUENCE_BASES} bp).`,
    );
  }
  if (enzymeCount > MAX_BRIDGE_RESTRICTION_ENZYMES) {
    throw new Error(
      `${label} uses too many enzymes (${enzymeCount}; max ${MAX_BRIDGE_RESTRICTION_ENZYMES}).`,
    );
  }
  const work = sequenceLength * enzymeCount;
  if (work > MAX_BRIDGE_RESTRICTION_SCAN_WORK) {
    throw new Error(
      `${label} is too large (${work} base-enzyme scans; max ${MAX_BRIDGE_RESTRICTION_SCAN_WORK}).`,
    );
  }
}

export function assertBridgeRestrictionSiteResultBudget(
  siteCount: number,
  label = "Restriction scan",
): void {
  if (siteCount > MAX_BRIDGE_RESTRICTION_SITE_RESULTS) {
    throw new Error(
      `${label} produced too many restriction sites (${siteCount}; max ${MAX_BRIDGE_RESTRICTION_SITE_RESULTS}).`,
    );
  }
}

export function assertBridgeDigestSiteBudget(siteCount: number): void {
  if (siteCount > MAX_BRIDGE_DIGEST_FRAGMENTS) {
    throw new Error(
      `Digest produced too many cut sites (${siteCount}; max ${MAX_BRIDGE_DIGEST_FRAGMENTS}).`,
    );
  }
}

export function assertBridgeDigestResultBudget(
  sequenceLength: number,
  fragmentCount: number,
): BridgeDigestResponseBudget {
  if (fragmentCount > MAX_BRIDGE_DIGEST_FRAGMENTS) {
    throw new Error(
      `Digest produced too many fragments (${fragmentCount}; max ${MAX_BRIDGE_DIGEST_FRAGMENTS}).`,
    );
  }
  if (sequenceLength > MAX_BRIDGE_DIGEST_INLINE_SEQUENCE_BASES) {
    return {
      omitSequences: true,
      sequenceOmissionReason:
        `Fragment sequences omitted because the source sequence is ${sequenceLength} bp ` +
        `(max inline response ${MAX_BRIDGE_DIGEST_INLINE_SEQUENCE_BASES} bp).`,
    };
  }
  return { omitSequences: false };
}

export function assertBridgeTranslateBudget(sequenceLength: number): void {
  if (sequenceLength > MAX_BRIDGE_TRANSLATE_BASES) {
    throw new Error(
      `Translation range is too long (${sequenceLength} bp; max ${MAX_BRIDGE_TRANSLATE_BASES} bp).`,
    );
  }
}

export function assertBridgeOrfInputBudget(sequenceLength: number, minLengthAa: number): void {
  if (sequenceLength > MAX_BRIDGE_ORF_SEQUENCE_BASES) {
    throw new Error(
      `ORF scan sequence is too long (${sequenceLength} bp; max ${MAX_BRIDGE_ORF_SEQUENCE_BASES} bp).`,
    );
  }
  if (minLengthAa < MIN_BRIDGE_ORF_MIN_LENGTH_AA) {
    throw new Error(`minLength must be at least ${MIN_BRIDGE_ORF_MIN_LENGTH_AA} aa for bridge ORF scans.`);
  }
}

export function assertBridgeOrfResultBudget(
  orfs: Array<{ protein?: string; lengthAa?: number }>,
): void {
  if (orfs.length > MAX_BRIDGE_ORF_RESULTS) {
    throw new Error(`ORF scan produced too many results (${orfs.length}; max ${MAX_BRIDGE_ORF_RESULTS}).`);
  }
  const totalProteinAa = orfs.reduce(
    (sum, orf) => sum + (typeof orf.protein === "string" ? orf.protein.length : orf.lengthAa ?? 0),
    0,
  );
  if (totalProteinAa > MAX_BRIDGE_ORF_TOTAL_PROTEIN_AA) {
    throw new Error(
      `ORF scan produced too much protein sequence (${totalProteinAa} aa; max ${MAX_BRIDGE_ORF_TOTAL_PROTEIN_AA} aa).`,
    );
  }
}

export function assertBridgeSangerBinaryBudget(byteLength: number): void {
  if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
    throw new Error("Sanger AB1 input byte length is invalid.");
  }
  if (byteLength > MAX_BRIDGE_SANGER_AB1_BYTES) {
    throw new Error(
      `Sanger AB1 input is too large (${byteLength} bytes; max ${MAX_BRIDGE_SANGER_AB1_BYTES} bytes).`,
    );
  }
}

export function assertBridgeSangerPreflightBudget(claims: Ab1AllocationClaims): void {
  if (claims.directoryEntryCount > MAX_BRIDGE_SANGER_DIRECTORY_ENTRIES) {
    throw new Error(
      `Sanger AB1 declares too many directory entries (${claims.directoryEntryCount}; ` +
      `max ${MAX_BRIDGE_SANGER_DIRECTORY_ENTRIES}).`,
    );
  }

  let totalSamples = 0;
  for (const channel of claims.dataChannels) {
    if (channel.sampleCount > MAX_BRIDGE_SANGER_TRACE_SAMPLES_PER_CHANNEL) {
      throw new Error(
        `Sanger DATA:${channel.tagNumber} declares too many samples (${channel.sampleCount}; ` +
        `max ${MAX_BRIDGE_SANGER_TRACE_SAMPLES_PER_CHANNEL} per channel).`,
      );
    }
    totalSamples += channel.sampleCount;
    if (totalSamples > MAX_BRIDGE_SANGER_TRACE_SAMPLES_TOTAL) {
      throw new Error(
        `Sanger DATA channels declare too many samples (${totalSamples}; ` +
        `max ${MAX_BRIDGE_SANGER_TRACE_SAMPLES_TOTAL} total).`,
      );
    }
  }

  if (claims.baseCallCount > MAX_BRIDGE_SANGER_BASE_CALLS) {
    throw new Error(
      `Sanger PBAS:2 declares too many base calls (${claims.baseCallCount}; ` +
      `max ${MAX_BRIDGE_SANGER_BASE_CALLS}).`,
    );
  }
  if (claims.peakPositionCount > MAX_BRIDGE_SANGER_PEAK_POSITIONS) {
    throw new Error(
      `Sanger PLOC:2 declares too many peak positions (${claims.peakPositionCount}; ` +
      `max ${MAX_BRIDGE_SANGER_PEAK_POSITIONS}).`,
    );
  }
  if (claims.qualityScoreCount > MAX_BRIDGE_SANGER_QUALITY_SCORES) {
    throw new Error(
      `Sanger PCON:2 declares too many quality scores (${claims.qualityScoreCount}; ` +
      `max ${MAX_BRIDGE_SANGER_QUALITY_SCORES}).`,
    );
  }
  if (claims.sampleNameElementCount > MAX_BRIDGE_SANGER_SAMPLE_NAME_ELEMENTS) {
    throw new Error(
      `Sanger SMPL:1 declares too many sample-name elements (${claims.sampleNameElementCount}; ` +
      `max ${MAX_BRIDGE_SANGER_SAMPLE_NAME_ELEMENTS}).`,
    );
  }
}

export function assertBridgeSangerResultBudget(
  input: BridgeSangerResultBudgetInput,
): void {
  const { channelSampleCounts, baseCallCount, traceLength } = input;
  let totalSamples = 0;

  for (const sampleCount of channelSampleCounts) {
    if (!Number.isSafeInteger(sampleCount) || sampleCount < 0) {
      throw new Error("Sanger trace channel sample count is invalid.");
    }
    if (sampleCount > MAX_BRIDGE_SANGER_TRACE_SAMPLES_PER_CHANNEL) {
      throw new Error(
        `Sanger trace channel has too many samples (${sampleCount}; ` +
        `max ${MAX_BRIDGE_SANGER_TRACE_SAMPLES_PER_CHANNEL} per channel).`,
      );
    }
    totalSamples += sampleCount;
    if (totalSamples > MAX_BRIDGE_SANGER_TRACE_SAMPLES_TOTAL) {
      throw new Error(
        `Sanger trace response has too many channel samples (${totalSamples}; ` +
        `max ${MAX_BRIDGE_SANGER_TRACE_SAMPLES_TOTAL} total).`,
      );
    }
  }

  if (!Number.isSafeInteger(baseCallCount) || baseCallCount < 0) {
    throw new Error("Sanger trace base-call count is invalid.");
  }
  if (baseCallCount > MAX_BRIDGE_SANGER_BASE_CALLS) {
    throw new Error(
      `Sanger trace has too many base calls (${baseCallCount}; max ${MAX_BRIDGE_SANGER_BASE_CALLS}).`,
    );
  }

  if (!Number.isSafeInteger(traceLength) || traceLength < 0) {
    throw new Error("Sanger trace length is invalid.");
  }
  if (traceLength > MAX_BRIDGE_SANGER_TRACE_SAMPLES_PER_CHANNEL) {
    throw new Error(
      `Sanger trace is too long (${traceLength} samples; ` +
      `max ${MAX_BRIDGE_SANGER_TRACE_SAMPLES_PER_CHANNEL}).`,
    );
  }
}

export function assertBridgeBatchSequenceBudget(
  plasmidCount: number,
  totalSequenceBases: number,
  label = "Batch analysis",
): void {
  if (plasmidCount > MAX_BRIDGE_BATCH_PLASMIDS) {
    throw new Error(`${label} accepts at most ${MAX_BRIDGE_BATCH_PLASMIDS} plasmids per request.`);
  }
  if (totalSequenceBases > MAX_BRIDGE_BATCH_TOTAL_SEQUENCE_BASES) {
    throw new Error(
      `${label} input is too large (${totalSequenceBases} total bp; max ${MAX_BRIDGE_BATCH_TOTAL_SEQUENCE_BASES} bp).`,
    );
  }
}

export function assertBridgeBatchRestrictionBudget(
  plasmidCount: number,
  totalSequenceBases: number,
  enzymeCount: number,
  label = "Batch restriction analysis",
): void {
  assertBridgeBatchSequenceBudget(plasmidCount, totalSequenceBases, label);
  if (!Number.isFinite(enzymeCount) || enzymeCount < 1) {
    throw new Error(`${label} requires at least one enzyme.`);
  }
  if (enzymeCount > MAX_BRIDGE_RESTRICTION_ENZYMES) {
    throw new Error(`${label} uses too many enzymes (${enzymeCount}; max ${MAX_BRIDGE_RESTRICTION_ENZYMES}).`);
  }
  const work = totalSequenceBases * enzymeCount;
  if (work > MAX_BRIDGE_BATCH_RESTRICTION_SCAN_WORK) {
    throw new Error(
      `${label} is too large (${work} base-enzyme scans; max ${MAX_BRIDGE_BATCH_RESTRICTION_SCAN_WORK}).`,
    );
  }
}

export function assertBridgeBatchDigestResultBudget(
  totalSequenceBases: number,
  totalFragments: number,
): BridgeDigestResponseBudget {
  if (totalFragments > MAX_BRIDGE_BATCH_DIGEST_FRAGMENTS) {
    throw new Error(
      `Batch digest produced too many fragments (${totalFragments}; max ${MAX_BRIDGE_BATCH_DIGEST_FRAGMENTS}).`,
    );
  }
  if (totalSequenceBases > MAX_BRIDGE_DIGEST_INLINE_SEQUENCE_BASES) {
    return {
      omitSequences: true,
      sequenceOmissionReason:
        `Fragment sequences omitted because batch input totals ${totalSequenceBases} bp ` +
        `(max inline response ${MAX_BRIDGE_DIGEST_INLINE_SEQUENCE_BASES} bp).`,
    };
  }
  return { omitSequences: false };
}

export function assertBridgeVaultRestrictionBudget(
  plasmidCount: number,
  totalSequenceBases: number,
  enzymeCount: number,
): void {
  if (!Number.isFinite(enzymeCount) || enzymeCount < 1) {
    throw new Error("Vault site search requires at least one enzyme.");
  }
  if (plasmidCount > MAX_BRIDGE_VAULT_SCAN_PLASMIDS) {
    throw new Error(`Vault site search accepts at most ${MAX_BRIDGE_VAULT_SCAN_PLASMIDS} plasmids per request.`);
  }
  if (totalSequenceBases > MAX_BRIDGE_VAULT_SCAN_TOTAL_SEQUENCE_BASES) {
    throw new Error(
      `Vault site search input is too large (${totalSequenceBases} total bp; max ${MAX_BRIDGE_VAULT_SCAN_TOTAL_SEQUENCE_BASES} bp).`,
    );
  }
  const work = totalSequenceBases * enzymeCount;
  if (work > MAX_BRIDGE_VAULT_SCAN_WORK) {
    throw new Error(
      `Vault site search is too large (${work} base-enzyme scans; max ${MAX_BRIDGE_VAULT_SCAN_WORK}).`,
    );
  }
}
