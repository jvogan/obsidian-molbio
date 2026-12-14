import { createHash } from "crypto";
import { constants, type BigIntStats } from "fs";
import { open, realpath, stat } from "fs/promises";
import { isAbsolute } from "path";
import {
  GUIDESCAN_INDEX_COMPONENTS,
  localModuleConfigSecurityDigest,
  type LocalModuleConfig,
  type LocalModuleFixtureEvidence,
  type LocalModuleRunResult,
} from "./local-modules";
export { GUIDESCAN_INDEX_COMPONENTS } from "./local-modules";

// Native GuideScan v2.2.1: https://github.com/pritykinlab/guidescan-cli/tree/v2.2.1
export const GUIDESCAN_VERSION = "2.2.1";
export const GUIDESCAN_MAX_GUIDES = 100;
export const GUIDESCAN_REFERENCE_ACCESSIONS = { "GRCh38.p14": "GCF_000001405.40", GRCm39: "GCF_000001635.27" } as const;
const GUIDE_INPUT_HEADER = "id,sequence,pam,chromosome,position,sense";
const GUIDE_OUTPUT_HEADER = "id,sequence,match_chrm,match_position,match_strand,match_distance,match_sequence,rna_bulges,dna_bulges,specificity";
const MAX_OUTPUT_BYTES = 25 * 1024 * 1024;
const MAX_OUTPUT_ROWS = 100_000;
const SHA256 = /^sha256:[a-f0-9]{64}$/;

export interface GuideScanQuery {
  id: string;
  /** Spacer in target orientation, 5′→3′, with no PAM. */
  spacer: string;
}

export interface GuideScanSearchOptions {
  mismatches: number;
  rnaBulges: number;
  dnaBulges: number;
}

export interface GuideScanReference extends GuideScanSearchOptions {
  assembly: keyof typeof GUIDESCAN_REFERENCE_ACCESSIONS;
  accession: string;
  toolVersion: typeof GUIDESCAN_VERSION;
  indexPrefix: string;
}

export interface GuideScanProvenance extends Omit<GuideScanReference, "indexPrefix"> {
  indexSha256: Record<typeof GUIDESCAN_INDEX_COMPONENTS[number], string>;
}

interface GuideScanIndexFileSnapshot {
  requestedPath: string;
  realPath: string;
  stats: BigIntStats;
  sha256: string;
}

export interface GuideScanIndexSnapshot {
  indexPrefix: string;
  files: GuideScanIndexFileSnapshot[];
}

/** Persistable identity of the exact index that passed the reference fixture. */
export function guideScanIndexFixtureEvidence(snapshot: GuideScanIndexSnapshot): LocalModuleFixtureEvidence {
  return {
    kind: "guidescan2-index",
    indexPrefix: snapshot.indexPrefix,
    files: snapshot.files.map((file) => ({
      requestedPath: file.requestedPath,
      realPath: file.realPath,
      dev: file.stats.dev.toString(),
      ino: file.stats.ino.toString(),
      size: file.stats.size.toString(),
      mtimeNs: file.stats.mtimeNs.toString(),
      ctimeNs: file.stats.ctimeNs.toString(),
      sha256: file.sha256,
    })),
  };
}

/** Refuse an index whose current bytes are not the bytes that passed review. */
export function assertGuideScanIndexApproved(config: LocalModuleConfig, snapshot: GuideScanIndexSnapshot): void {
  const evidence = config.approval?.fixtureEvidence;
  const reference = guideScanReferenceForConfig(config);
  if (!reference || !evidence || evidence.kind !== "guidescan2-index"
    || evidence.indexPrefix !== reference.indexPrefix || snapshot.indexPrefix !== reference.indexPrefix
    || evidence.files.length !== GUIDESCAN_INDEX_COMPONENTS.length) {
    throw new Error("This GuideScan2 reference is not bound to the index that passed its fixture test. Select, probe, and test the current index.");
  }
  for (const component of GUIDESCAN_INDEX_COMPONENTS) {
    const requestedPath = `${reference.indexPrefix}.${component}`;
    const approved = evidence.files.filter((file) => file.requestedPath === requestedPath);
    const current = snapshot.files.filter((file) => file.requestedPath === requestedPath);
    if (approved.length !== 1 || current.length !== 1 || approved[0].sha256 !== current[0].sha256) {
      throw new Error("The GuideScan2 index changed after its reference test. Select the reference again, then probe and test it.");
    }
  }
}

export interface GuideScanHit extends GuideScanSearchOptions {
  chromosome: string;
  /** 1-based leftmost reference base of the matched protospacer plus PAM. */
  position: number;
  strand: "+" | "-";
  /** Ungapped DNA protospacer in target orientation. */
  targetDna: string;
  /** GuideScan's lowercase substitutions/insertions and dot RNA gaps. */
  alignedTargetDna: string;
  pam: string;
  /** The reference carried N at the wildcard PAM base; not a definite locus. */
  ambiguousPam?: true;
}

export interface GuideScanGuideResult extends GuideScanQuery {
  /** Mismatch-only GuideScan2 specificity on a 0–1 scale. */
  specificity: number | null;
  exactMatches: GuideScanHit[];
  /** Non-exact alignments. A locus may have several alignments with bulges. */
  offTargets: GuideScanHit[];
}

export interface GuideScanResult {
  kind: "guidescan2";
  provenance: GuideScanProvenance;
  guides: GuideScanGuideResult[];
}

function validSearchOptions({ mismatches, rnaBulges, dnaBulges }: GuideScanSearchOptions): boolean {
  return Number.isInteger(mismatches) && mismatches >= 0 && mismatches <= 4
    && (rnaBulges === 0 || rnaBulges === 1) && (dnaBulges === 0 || dnaBulges === 1);
}

export function guideScanEnumerateArgs(indexPrefix: string, options: Partial<GuideScanSearchOptions> = {}): string[] {
  const search = { mismatches: 3, rnaBulges: 0, dnaBulges: 0, ...options };
  if (!isAbsolute(indexPrefix) || /[\u0000-\u001f\u007f]|\{\{/.test(indexPrefix)) {
    throw new Error("GuideScan2 needs an absolute index prefix.");
  }
  if (!validSearchOptions(search)) throw new Error("GuideScan2 supports 0–4 mismatches and 0–1 bulges of each type.");
  return [
    "enumerate", indexPrefix, "--kmers-file", "{{input}}", "--output", "{{output}}",
    "--format", "csv", "--mode", "complete", "--threshold", "-1",
    "--mismatches", String(search.mismatches), "--rna-bulges", String(search.rnaBulges),
    "--dna-bulges", String(search.dnaBulges), "--max-off-targets", "-1", "--threads", "1",
  ];
}

export function createGuideScanReferenceConfig(
  baseConfig: LocalModuleConfig, indexPrefix: string, assembly: GuideScanReference["assembly"],
): LocalModuleConfig {
  const accession = GUIDESCAN_REFERENCE_ACCESSIONS[assembly];
  if (typeof accession !== "string") throw new Error("Choose the GRCh38.p14 or GRCm39 reference assembly.");
  return {
    schemaVersion: 2,
    id: assembly === "GRCh38.p14" ? "guidescan2-grch38" : "guidescan2-grcm39",
    label: `GuideScan2 · ${assembly}`,
    description: `Score SpCas9 guide specificity against a local genome index. Configured reference ${assembly} (${accession}).`,
    kind: "analysis",
    toolClass: "sequence-analysis",
    enabled: false,
    agentEnabled: false,
    commandPath: baseConfig.commandPath,
    args: guideScanEnumerateArgs(indexPrefix),
    probeArgs: ["--version"],
    inputFormat: "csv",
    outputFormat: "csv",
    inputBinding: { mode: "file", filename: "input.csv" },
    outputBinding: { mode: "file", filename: "output.csv" },
    requiredOutputHeaders: GUIDE_OUTPUT_HEADER.split(","),
    acceptedArtifactTypes: ["guidescan-kmer-csv"],
    outputArtifactTypes: ["crispr-specificity-csv"],
    permissions: ["sequence-data"],
    capabilities: [
      "crispr", "guidescan2", "genome-specificity", "cas9", "spcas9",
      `reference-assembly-${assembly.toLowerCase()}`, `reference-accession-${accession.toLowerCase()}`,
      `guidescan-version-${GUIDESCAN_VERSION}`,
    ],
    reportKind: "crispr-genome-specificity",
    timeoutMs: 300_000,
    createdBy: "molbio-guided-setup",
  };
}

export function guideScanReferenceForConfig(config: LocalModuleConfig): GuideScanReference | null {
  const capabilities = config.capabilities;
  if (!capabilities?.includes("guidescan2") || config.inputFormat !== "csv" || config.outputFormat !== "csv"
    || config.inputBinding?.mode !== "file" || config.outputBinding?.mode !== "file") return null;
  const metadata = (field: string) => {
    const values = capabilities.map((value) => value.toLowerCase()).filter((value) =>
      value.startsWith(`${field}-`) || value.startsWith(`${field}:`));
    return values.length === 1 ? values[0].slice(field.length + 1) : undefined;
  };
  const assemblyMetadata = metadata("reference-assembly");
  const assembly = (Object.keys(GUIDESCAN_REFERENCE_ACCESSIONS) as GuideScanReference["assembly"][])
    .find((name) => name.toLowerCase() === assemblyMetadata);
  if (!assembly || metadata("guidescan-version") !== GUIDESCAN_VERSION) return null;
  const accession = GUIDESCAN_REFERENCE_ACCESSIONS[assembly];
  if (metadata("reference-accession") !== accession.toLowerCase()) return null;

  const indexPrefix = config.args[1];
  const search = {
    mismatches: Number(config.args[13]),
    rnaBulges: Number(config.args[15]),
    dnaBulges: Number(config.args[17]),
  };
  if (!indexPrefix || !isAbsolute(indexPrefix) || /[\u0000-\u001f\u007f]|\{\{/.test(indexPrefix) || !validSearchOptions(search)) return null;
  const expectedArgs = guideScanEnumerateArgs(indexPrefix, search);
  if (config.args.length !== expectedArgs.length || expectedArgs.some((arg, i) => config.args[i] !== arg)) return null;
  return { assembly, accession, toolVersion: GUIDESCAN_VERSION, indexPrefix, ...search };
}

function sameFileState(a: BigIntStats, b: BigIntStats): boolean {
  return b.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

export async function captureGuideScanIndexSnapshot(reference: GuideScanReference, signal?: AbortSignal): Promise<GuideScanIndexSnapshot> {
  const { indexPrefix } = reference;
  const files: GuideScanIndexFileSnapshot[] = [];
  const buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
  for (const component of GUIDESCAN_INDEX_COMPONENTS) {
    signal?.throwIfAborted();
    const requestedPath = `${indexPrefix}.${component}`;
    const realPath = await realpath(requestedPath);
    const handle = await open(realPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stats = await handle.stat({ bigint: true });
      if (!stats.isFile() || stats.size === 0n) throw new Error(`GuideScan2 index component .${component} must be a nonempty file.`);
      const hash = createHash("sha256");
      let remaining = stats.size;
      while (remaining > 0n) {
        signal?.throwIfAborted();
        const readLength = remaining > BigInt(buffer.length) ? buffer.length : Number(remaining);
        const { bytesRead } = await handle.read(buffer, 0, readLength, null);
        if (bytesRead === 0) throw new Error("The GuideScan2 index changed while its identity was being read.");
        hash.update(buffer.subarray(0, bytesRead));
        remaining -= BigInt(bytesRead);
      }
      if (!sameFileState(stats, await handle.stat({ bigint: true }))) {
        throw new Error("The GuideScan2 index changed while its identity was being read.");
      }
      files.push({ requestedPath, realPath, stats, sha256: `sha256:${hash.digest("hex")}` });
    } finally {
      await handle.close();
    }
  }
  signal?.throwIfAborted();
  const snapshot = { indexPrefix, files };
  await assertGuideScanIndexSnapshotCurrent(snapshot);
  return snapshot;
}

export async function assertGuideScanIndexSnapshotCurrent(snapshot: GuideScanIndexSnapshot): Promise<void> {
  try {
    await Promise.all(snapshot.files.map(async (file) => {
      const [realPath, current] = await Promise.all([realpath(file.requestedPath), stat(file.requestedPath, { bigint: true })]);
      if (realPath !== file.realPath || !sameFileState(file.stats, current)) throw new Error();
    }));
  } catch {
    throw new Error("The GuideScan2 index changed during the run. Run again with the current index.");
  }
}

export function guideScanProvenanceForResult(
  config: LocalModuleConfig, result: LocalModuleRunResult, snapshot: GuideScanIndexSnapshot,
): GuideScanProvenance | null {
  const reference = guideScanReferenceForConfig(config);
  const attestation = result.attestation;
  if (!reference || !result.ok || result.status !== "succeeded" || result.moduleId !== config.id || !attestation
    || reference.indexPrefix !== snapshot.indexPrefix || localModuleConfigSecurityDigest(config) !== attestation.configSha256) return null;
  try {
    assertGuideScanIndexApproved(config, snapshot);
  } catch {
    return null;
  }
  const manifestSha256 = `sha256:${createHash("sha256").update(JSON.stringify(attestation.executionManifest)).digest("hex")}`;
  if (manifestSha256 !== attestation.executionManifestSha256
    || (config.approval && config.approval.executionManifestSha256 !== manifestSha256)) return null;
  const { indexPrefix, ...provenance } = reference;
  const hashes = GUIDESCAN_INDEX_COMPONENTS.map((component) => {
    const entries = snapshot.files.filter((file) => file.requestedPath === `${indexPrefix}.${component}`);
    return entries.length === 1 && SHA256.test(entries[0].sha256) ? entries[0].sha256 : null;
  });
  const [forward, reverse, gs] = hashes;
  return forward && reverse && gs ? { ...provenance, indexSha256: { forward, reverse, gs } } : null;
}

function normalizeQueries(queries: readonly GuideScanQuery[]): GuideScanQuery[] {
  if (queries.length < 1 || queries.length > GUIDESCAN_MAX_GUIDES) {
    throw new Error(`GuideScan2 needs between 1 and ${GUIDESCAN_MAX_GUIDES} guide queries.`);
  }
  const ids = new Set<string>();
  return queries.map(({ id, spacer }, i) => {
    if (typeof id !== "string" || !id.trim() || id.length > 512 || /[\u0000-\u001f\u007f]/.test(id) || ids.has(id)
      || typeof spacer !== "string" || !/^[ACGT]{20}$/i.test(spacer)) {
      throw new Error(`GuideScan2 guide ${i + 1} needs a unique ID and a 20-base ACGT spacer.`);
    }
    ids.add(id);
    return { id, spacer: spacer.toUpperCase() };
  });
}

export function prepareGuideScanInput(queries: readonly GuideScanQuery[]): string {
  const guides = normalizeQueries(queries);
  // MolBio coordinates belong to its source note. Omit chromosome and
  // position, and use internal row IDs so no note labels enter the kmer file.
  return `${GUIDE_INPUT_HEADER}\n${guides.map((guide, i) => `guide-${i + 1},${guide.spacer},NGG,,,+`).join("\n")}\n`;
}

/** Accept only MolBio's bounded, label-free GuideScan2 kmer contract. */
export function parseGuideScanInput(input: string): GuideScanQuery[] {
  if (Buffer.byteLength(input, "utf8") > 64 * 1024) throw new Error("GuideScan2 input exceeds 64 KiB.");
  const canonical = input.replace(/\r\n/g, "\n");
  const lines = canonical.endsWith("\n") ? canonical.slice(0, -1).split("\n") : [];
  if (lines.shift() !== GUIDE_INPUT_HEADER || !lines.length) throw new Error("GuideScan2 requires MolBio guide CSV input.");
  const queries = lines.map((line, index) => {
    const [id, spacer, pam, chromosome, position, sense, extra] = line.split(",");
    if (id !== `guide-${index + 1}` || pam !== "NGG" || chromosome || position || sense !== "+" || extra !== undefined) {
      throw new Error(`GuideScan2 input contains an invalid row at line ${index + 2}.`);
    }
    return { id, spacer };
  });
  const normalized = normalizeQueries(queries);
  if (prepareGuideScanInput(normalized) !== canonical) throw new Error("GuideScan2 input is not in canonical MolBio form.");
  return normalized;
}

const REFERENCE_FIXTURES = {
  "GRCh38.p14": {
    // sgA1BG_1 in the upstream examples/sabatini_grnas.csv, mapped to GRCh38.p14.
    query: { id: "NC_000019.10:58353072", spacer: "CCAGCTGTTCAAGAATGGGG" },
    chromosome: "NC_000019.10", position: 58353072, strand: "-",
  },
  GRCm39: {
    // Public GRCm39 RefSeq slice NC_000081.7, 60793213..60793235.
    query: { id: "NC_000081.7:60793213", spacer: "AGAGAGGCAGCTGCTTGGCA" },
    chromosome: "NC_000081.7", position: 60793213, strand: "+",
  },
} as const;

export function createGuideScanReferenceFixture(config: LocalModuleConfig): { label: string; input: { text: string; filename: string } } | null {
  const reference = guideScanReferenceForConfig(config);
  if (!reference) return null;
  const { query } = REFERENCE_FIXTURES[reference.assembly];
  return { label: `${reference.assembly} reference (${query.id})`, input: { text: prepareGuideScanInput([query]), filename: "input.csv" } };
}

export function validateGuideScanReferenceFixtureOutput(outputText: string, config: LocalModuleConfig): void {
  const reference = guideScanReferenceForConfig(config);
  if (!reference) throw new Error("Set up a reviewed GuideScan2 reference first.");
  if (config.lastHealthCheck?.version !== GUIDESCAN_VERSION) {
    throw new Error(`Probe GuideScan2 ${GUIDESCAN_VERSION} before testing this reference.`);
  }
  const expected = REFERENCE_FIXTURES[reference.assembly];
  const [guide] = parseGuideScanOutput(outputText, [expected.query], reference);
  if (!guide.exactMatches.some((hit) => hit.chromosome === expected.chromosome
    && hit.position === expected.position && hit.strand === expected.strand)) {
    throw new Error(`GuideScan2 did not find the expected exact site in ${reference.assembly} RefSeq (${expected.query.id}).`);
  }
}

function parseInteger(value: string): number {
  return /^\d+$/.test(value) ? Number(value) : NaN;
}

function alignmentMatchesGuide(
  guide: string, alignedTarget: string, mismatches: number, rnaBulges: number, dnaBulges: number,
): boolean {
  if ((alignedTarget.match(/\./g)?.length ?? 0) !== rnaBulges) return false;
  let states = new Set(["0,0,0"]);
  for (const base of alignedTarget) {
    const next = new Set<string>();
    for (const state of states) {
      const [guideIndex, dnaUsed, mismatchUsed] = state.split(",").map(Number);
      if (base === ".") {
        if (guideIndex < guide.length) next.add(`${guideIndex + 1},${dnaUsed},${mismatchUsed}`);
        continue;
      }
      const uppercase = base.toUpperCase();
      const markedDifference = base !== uppercase;
      if (guideIndex < guide.length) {
        if (!markedDifference && uppercase === guide[guideIndex]) {
          next.add(`${guideIndex + 1},${dnaUsed},${mismatchUsed}`);
        } else if (markedDifference && uppercase !== guide[guideIndex] && mismatchUsed < mismatches) {
          next.add(`${guideIndex + 1},${dnaUsed},${mismatchUsed + 1}`);
        }
      }
      if (markedDifference && dnaUsed < dnaBulges) {
        next.add(`${guideIndex},${dnaUsed + 1},${mismatchUsed}`);
      }
    }
    states = next;
    if (!states.size) return false;
  }
  return states.has(`${guide.length},${dnaBulges},${mismatches}`);
}

export function parseGuideScanResult(
  output: string, queries: readonly GuideScanQuery[], provenance: GuideScanProvenance,
): GuideScanResult {
  if (provenance.toolVersion !== GUIDESCAN_VERSION
    || GUIDESCAN_REFERENCE_ACCESSIONS[provenance.assembly] !== provenance.accession || !validSearchOptions(provenance)
    || !GUIDESCAN_INDEX_COMPONENTS.every((component) => SHA256.test(provenance.indexSha256?.[component]))) {
    throw new Error("GuideScan2 result is missing verified reference or search information.");
  }
  return { kind: "guidescan2", provenance, guides: parseGuideScanOutput(output, queries, provenance) };
}

function parseGuideScanOutput(output: string, queries: readonly GuideScanQuery[], search: GuideScanSearchOptions): GuideScanGuideResult[] {
  if (Buffer.byteLength(output, "utf8") > MAX_OUTPUT_BYTES) throw new Error("GuideScan2 CSV exceeds the output size limit.");
  const headerEnd = output.indexOf("\n");
  if (headerEnd < 0 || output.slice(0, headerEnd).replace(/\r$/, "") !== GUIDE_OUTPUT_HEADER || !output.endsWith("\n")) {
    throw new Error("GuideScan2 did not return complete CSV output.");
  }

  const guides: GuideScanGuideResult[] = normalizeQueries(queries).map((guide) => ({
    ...guide, specificity: null, exactMatches: [], offTargets: [],
  }));
  const scores = new Map<string, number>();
  const noMatch = new Set<string>();
  const seenMatches = new Set<string>();
  let lineNumber = 1;
  let offset = headerEnd + 1;
  while (offset < output.length) {
    if (++lineNumber > MAX_OUTPUT_ROWS + 1) throw new Error("GuideScan2 CSV exceeds the match row limit.");
    const end = output.indexOf("\n", offset);
    const cells = output.slice(offset, end).replace(/\r$/, "").split(",");
    offset = end + 1;
    const invalidRow = () => new Error(`GuideScan2 CSV contains an invalid row at line ${lineNumber}.`);
    if (cells.length !== 10) throw invalidRow();
    const [id, query, chromosome, rawPosition, strand, rawMismatches, match, rawRna, rawDna, rawScore] = cells;
    const index = /^guide-[1-9]\d*$/.test(id) ? Number(id.slice(6)) - 1 : -1;
    const guide = guides[index];
    const score = /^\d+(?:\.\d+)?$/.test(rawScore) ? Number(rawScore) : NaN;
    if (!guide || query !== `${guide.spacer}NGG` || !Number.isFinite(score) || noMatch.has(id)
      || (scores.has(id) && scores.get(id) !== score)) throw invalidRow();

    if (chromosome === "NA" && rawPosition === "NA" && strand === "NA" && rawMismatches === "0"
      && match === "NA" && rawRna === "NA" && rawDna === "NA" && score === 1) {
      if (scores.has(id)) throw invalidRow();
      noMatch.add(id);
      continue;
    }

    const mismatches = parseInteger(rawMismatches);
    const rnaBulges = parseInteger(rawRna);
    const dnaBulges = parseInteger(rawDna);
    const pam = match.slice(-3);
    const alignedTargetDna = match.slice(0, -3);
    const targetDna = alignedTargetDna.replace(/\./g, "").toUpperCase();
    const rawLeft = parseInteger(rawPosition);
    // v2.2.1 resolves CSV positions with a nominal 23-base span. On the plus
    // strand its FM-index anchor is the last base, so adjust the left bound.
    const position = strand === "+" ? rawLeft + rnaBulges - dnaBulges : rawLeft;
    const matchKey = `${id},${chromosome},${position},${strand},${mismatches},${rnaBulges},${dnaBulges},${match}`;
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(chromosome) || chromosome === "NA" || (strand !== "+" && strand !== "-")
      || !Number.isSafeInteger(position) || position < 1 || !Number.isSafeInteger(position + targetDna.length + 2)
      || !validSearchOptions({ mismatches, rnaBulges, dnaBulges })
      || mismatches > search.mismatches || rnaBulges > search.rnaBulges || dnaBulges > search.dnaBulges
      || !/^[ACGTN]GG$/.test(pam) || !/^[ACGTacgt.]+$/.test(alignedTargetDna)
      || alignedTargetDna.length !== 20 + dnaBulges || alignedTargetDna.length - targetDna.length !== rnaBulges
      || !alignmentMatchesGuide(guide.spacer, alignedTargetDna, mismatches, rnaBulges, dnaBulges)
      || seenMatches.has(matchKey)) throw invalidRow();
    seenMatches.add(matchKey);
    scores.set(id, score);
    // The upstream CFD implementation can produce a value above 1 when a
    // bulged alignment is treated as perfect. Preserve the alignments without
    // presenting that out-of-range value as a normalized specificity score.
    if (score > 1 && !search.rnaBulges && !search.dnaBulges) throw invalidRow();
    // v2.2.1's CFD routine is not gap-aware and its perfect-match term treats
    // zero-mismatch bulged alignments as exact. Keep those loci, but do not
    // present that number as a combined specificity score.
    guide.specificity = search.rnaBulges || search.dnaBulges ? null : score;
    const ambiguousPam = pam[0] === "N";
    const hit: GuideScanHit = { chromosome, position, strand, mismatches, rnaBulges, dnaBulges, targetDna, alignedTargetDna, pam, ...(ambiguousPam ? { ambiguousPam: true } : {}) };
    (mismatches || rnaBulges || dnaBulges || ambiguousPam ? guide.offTargets : guide.exactMatches).push(hit);
  }
  if (scores.size + noMatch.size !== guides.length) throw new Error("GuideScan2 CSV is missing results for at least one guide.");
  for (const guide of guides) {
    if (!guide.exactMatches.length || guide.offTargets.some((hit) => hit.ambiguousPam)) guide.specificity = null;
  }
  return guides;
}
