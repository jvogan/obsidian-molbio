import type { LocalModuleConfig, LocalModuleFormat } from "./local-modules";
import { createGuideScanReferenceFixture, validateGuideScanReferenceFixtureOutput } from "./guidescan2";
import { crossrefWorkToCitation, normalizeDoiInput } from "../notebook-literature";
import { extractRange } from "../plasmid/bio";
import { parseFasta } from "../plasmid/fasta";
import { parseAlignedFasta, parseClustalAln, parseStockholm } from "../plasmid/msa";
import { findCrisprGuides } from "../plasmid/crispr";
import { resolveModelSequenceCodingContext } from "../plasmid/model-sequence-context";
import { parseModelSequenceProposal } from "../plasmid/model-sequence-proposal";
import { previewModelSequenceProposal } from "../plasmid/model-sequence-review";
import type { Plasmid } from "../plasmid/types";

export interface LocalModuleFixtureInput {
  text: string;
  filename?: string;
}

export type LocalModuleFixtureOutputExpectation =
  | { kind: "process-output" }
  | { kind: "json" }
  | { kind: "table"; delimiter: "," | "\t"; requiredHeaders: string[] }
  | {
    kind: "fasta" | "aligned-fasta" | "clustal" | "stockholm";
    expectedRecords?: Array<{ name: string; sequence: string }>;
  }
  | {
    kind: "model-sequence-proposal";
    plasmid: Plasmid;
    path: string;
    range: { start: number; end: number };
    sourceSequence: string;
  }
  | { kind: "crossref-work"; doi: string; title: string }
  | { kind: "gc-skew-report"; name: string; sequence: string }
  | { kind: "crisprater"; name: string; sequence: string; topology: "linear" | "circular" }
  | { kind: "guidescan-index" }
  | { kind: "guidescan-reference" }
  | { kind: "ro-crate"; title: string; fileIds: string[]; citationIds: string[] };

export interface LocalModuleFixture {
  label: string;
  input: LocalModuleFixtureInput;
  outputExpectation: LocalModuleFixtureOutputExpectation;
}

export interface LocalModuleFixtureValidation {
  ok: boolean;
  errors: string[];
  summary: string;
}

const MODEL_FIXTURE_PATH = "MolBio Fixtures/EF442785.1 aph CDS.md";
const MSA_FIXTURE_LABEL = "EF442785.1 aph alignment";

/** Katoh & Standley 2013, Mol. Biol. Evol. 30:772-780: the MAFFT 7 paper. */
const LITERATURE_FIXTURE_DOI = "10.1093/molbev/mst010";
const LITERATURE_FIXTURE_TITLE = "MAFFT Multiple Sequence Alignment Software Version 7: Improvements in Performance and Usability";

/**
 * EF442785.1 (pET-28a LIC, 7,328 bp) positions 560..1375: the aph
 * (kanamycin resistance) CDS region, read on the top strand.
 */
const GC_SKEW_FIXTURE = {
  name: "EF442785.1_aph_560_1375",
  sequence: [
    "TTAGAAAAACTCATCGAGCATCAAATGAAACTGCAATTTATTCATATCAGGATTATCAATACCATATTTTTGAAAAAGCC",
    "GTTTCTGTAATGAAGGAGAAAACTCACCGAGGCAGTTCCATAGGATGGCAAGATCCTGGTATCGGTCTGCGATTCCGACT",
    "CGTCCAACATCAATACAACCTATTAATTTCCCCTCGTCAAAAATAAGGTTATCAAGTGAGAAATCACCATGAGTGACGAC",
    "TGAATCCGGTGAGAATGGCAAAAGTTTATGCATTTCTTTCCAGACTTGTTCAACAGGCCAGCCATTACGCTCGTCATCAA",
    "AATCACTCGCATCAACCAAACCGTTATTCATTCGTGATTGCGCCTGAGCGAGACGAAATACGCGATCGCTGTTAAAAGGA",
    "CAATTACAAACAGGAATCGAATGCAACCGGCGCAGGAACACTGCCAGCGCATCAACAATATTTTCACCTGAATCAGGATA",
    "TTCTTCTAATACCTGGAATGCTGTTTTCCCGGGGATCGCAGTGGTGAGTAACCATGCATCATCAGGAGTACGGATAAAAT",
    "GCTTGATGGTCGGAAGAGGCATAAATTCCGTCAGCCAGTTTAGTCTGACCATCTCATCTGTAACATCATTGGCAACGCTA",
    "CCTTTGCCATGTTTCAGAAACAACTCTGGCGCATCGGGCTTCCCATACAATCGATAGATTGTCGCACCTGATTGCCCGAC",
    "ATTATCGCGAGCCCATTTATACCCATATAAATCAGCATCCATGTTGGAATTTAATCGCGGCCTAGAGCAAGACGTTTCCC",
    "GTTGAATATGGCTCAT",
  ].join(""),
} as const;

/** A share bundle that names real records from the setup checks. */
const SHARE_FIXTURE_BUNDLE = {
  kind: "molbio-share-bundle",
  schemaVersion: 1,
  title: "pET-28a LIC (EF442785.1) sharing check",
  description: "The pET-28a LIC plasmid record and its aph alignment, packaged by MolBio's setup check.",
  created: "2026-10-18",
  files: [
    { path: "MolBio Fixtures/pET-28a LIC (EF442785.1).md", name: "pET-28a LIC (EF442785.1)", encodingFormat: "text/markdown" },
    { path: "MolBio Fixtures/EF442785.1 aph alignment.md", name: "EF442785.1 aph alignment" },
  ],
  citations: [{ doi: LITERATURE_FIXTURE_DOI, title: LITERATURE_FIXTURE_TITLE }],
} as const;
const MODEL_FIXTURE_RANGE = { start: 13, end: 15 } as const;
const MSA_FIXTURE_RECORDS = [
  // EF442785.1 aph-region slices 1355..1375 and 1334..1354.
  { name: "ef442785_aph_1355_1375", sequence: "TTCCCGTTGAATATGGCTCAT" },
  { name: "ef442785_aph_1334_1354", sequence: "TCGCGGCCTAGAGCAAGACGT" },
];

/** EF442785.1 lacI deposited CDS translation, residues 1..48 and 1..40.
 * These real protein excerpts test preservation, not alignment accuracy.
 */
const ARIES_FIXTURE_RECORDS = [
  { name: "EF442785.1_lacI_aa1_48", sequence: "MKPVTLYDVAEYAGVSYQTVSRVVNQASHVSAKTREKVEAAMAELNYI" },
  { name: "EF442785.1_lacI_aa1_40", sequence: "MKPVTLYDVAEYAGVSYQTVSRVVNQASHVSAKTREKVEA" },
];

const ADAPTER_FIXTURE = {
  name: "EF442785.1_aph_1334_1375",
  sequence: GC_SKEW_FIXTURE.sequence.slice(-42),
};
const ADAPTER_FIXTURE_LABEL = "EF442785.1 aph region (1334..1375)";

/**
 * Homologous aph CDS starts in coding orientation: EF442785.1
 * complement(1340..1375) and pET-28a(+) 3995..4024 (Addgene vector #2565).
 * End gaps mark the shorter partial record, not an inferred biological indel.
 */
const ALIGNED_FIXTURE_RECORDS = [
  { name: "EF442785.1_aph_1340_1375_rev", sequence: "ATGAGCCATATTCAACGGGAAACGTCTTGCTCTAGG" },
  { name: "pET28a_plus_aph_3995_4024", sequence: "ATGAGCCATATTCAACGGGAAACGTCTTGC------" },
];
const ALIGNED_FIXTURE_LABEL = "EF442785.1 / pET-28a(+) aph CDS starts";

/**
 * Compact real-sequence fixture shared by the Evo, Carbon, and ESM recipes.
 * Bases are EF442785.1 positions 1358..1375, the 5' coding end of the reverse
 * aph CDS (560..1375). In coding orientation they translate to MSHIQR.
 */
const MODEL_FIXTURE_PLASMID: Plasmid = {
  name: "EF442785.1 aph CDS fixture",
  length: 18,
  topology: "linear",
  sequence: "CCGTTGAATATGGCTCAT",
  features: [{
    id: "ef442785-aph-cds",
    name: "aph",
    start: 1,
    end: 18,
    strand: -1,
    type: "CDS",
    notes: [
      "EF442785.1 positions 1358..1375; source CDS complement(560..1375).",
      '[GenBank qualifier: ["codon_start",1]]',
      '[GenBank qualifier: ["transl_table",11]]',
    ].join("\n"),
  }],
};

export function buildLocalModuleFixture(config: LocalModuleConfig): LocalModuleFixture {
  const guideScanReference = createGuideScanReferenceFixture(config);
  if (guideScanReference) return { ...guideScanReference, outputExpectation: { kind: "guidescan-reference" } };
  if (isModelSequenceProposalModule(config)) return buildModelSequenceProposalFixture();
  if (config.id === "aries-protein" || (config.capabilities?.includes("aries") && config.kind === "msa")) {
    return plainFixture(config, "EF442785.1 lacI protein excerpts", ARIES_FIXTURE_RECORDS
      .map(({ name, sequence }) => `>${name}\n${sequence}\n`).join(""), "input.fasta", ARIES_FIXTURE_RECORDS);
  }
  if (config.id === "crisprscore-crisprater") {
    return {
      label: "EF442785.1 aph region (816 bp)",
      input: { text: `>${GC_SKEW_FIXTURE.name}\n${GC_SKEW_FIXTURE.sequence}\n`, filename: "input.fasta" },
      outputExpectation: { kind: "crisprater", name: GC_SKEW_FIXTURE.name, sequence: GC_SKEW_FIXTURE.sequence, topology: config.args.includes("--circular") ? "circular" : "linear" },
    };
  }
  if (config.id === "guidescan2" && config.capabilities?.includes("genome-specificity")) {
    return {
      label: "GuideScan2 index of the EF442785.1 aph region",
      input: { text: `>${GC_SKEW_FIXTURE.name}\n${GC_SKEW_FIXTURE.sequence}\n`, filename: "input.fasta" },
      outputExpectation: { kind: "guidescan-index" },
    };
  }
  if (isCrossrefLookupModule(config)) {
    return {
      label: `MAFFT 7 paper DOI (${LITERATURE_FIXTURE_DOI})`,
      // Crossref accepts the DOI percent-encoded as one path segment.
      input: { text: encodeURIComponent(LITERATURE_FIXTURE_DOI), filename: "input.txt" },
      outputExpectation: { kind: "crossref-work", doi: LITERATURE_FIXTURE_DOI, title: LITERATURE_FIXTURE_TITLE },
    };
  }
  if (isGcSkewModule(config)) {
    return {
      label: "EF442785.1 aph region (816 bp)",
      input: { text: `>${GC_SKEW_FIXTURE.name}\n${GC_SKEW_FIXTURE.sequence}\n`, filename: "input.fasta" },
      outputExpectation: { kind: "gc-skew-report", name: GC_SKEW_FIXTURE.name, sequence: GC_SKEW_FIXTURE.sequence },
    };
  }
  if (isRoCrateModule(config)) {
    return {
      label: "pET-28a LIC sharing bundle",
      input: { text: JSON.stringify(SHARE_FIXTURE_BUNDLE, null, 2), filename: "input.json" },
      outputExpectation: {
        kind: "ro-crate",
        title: SHARE_FIXTURE_BUNDLE.title,
        fileIds: SHARE_FIXTURE_BUNDLE.files.map((file) => roCrateFileId(file.path)),
        citationIds: SHARE_FIXTURE_BUNDLE.citations.map((citation) => `https://doi.org/${citation.doi}`),
      },
    };
  }
  if (config.inputFormat === "json") {
    return {
      label: ADAPTER_FIXTURE_LABEL,
      input: {
        text: JSON.stringify({ source: ADAPTER_FIXTURE_LABEL, sequence: ADAPTER_FIXTURE.sequence, motif: ADAPTER_FIXTURE.sequence.slice(0, 3) }, null, 2),
        filename: "input.json",
      },
      outputExpectation: outputExpectationForFormat(config, config.outputFormat),
    };
  }
  if (config.inputFormat === "tsv") {
    return plainFixture(config, ADAPTER_FIXTURE_LABEL, `name\tsequence\n${ADAPTER_FIXTURE.name}\t${ADAPTER_FIXTURE.sequence}\n`, "input.tsv");
  }
  if (config.inputFormat === "csv") {
    return plainFixture(config, ADAPTER_FIXTURE_LABEL, `name,sequence\n${ADAPTER_FIXTURE.name},${ADAPTER_FIXTURE.sequence}\n`, "input.csv");
  }
  if (config.inputFormat === "clustal") {
    const rows = ALIGNED_FIXTURE_RECORDS.map((record) => `${record.name}    ${record.sequence}`).join("\n");
    return plainFixture(config, ALIGNED_FIXTURE_LABEL, `CLUSTAL W\n\n${rows}\n`, "input.aln", alignedFixtureSources());
  }
  if (config.inputFormat === "stockholm") {
    const rows = ALIGNED_FIXTURE_RECORDS.map((record) => `${record.name} ${record.sequence}`).join("\n");
    return plainFixture(config, ALIGNED_FIXTURE_LABEL, `# STOCKHOLM 1.0\n${rows}\n//\n`, "input.sto", alignedFixtureSources());
  }
  if (config.inputFormat === "aligned-fasta") {
    const text = ALIGNED_FIXTURE_RECORDS.map((record) => `>${record.name}\n${record.sequence}`).join("\n") + "\n";
    return plainFixture(config, ALIGNED_FIXTURE_LABEL, text, "input.fasta", alignedFixtureSources());
  }
  if (config.inputFormat === "fasta" || config.toolClass === "msa" || config.toolClass === "motif-scan") {
    const records = config.toolClass === "msa" ? MSA_FIXTURE_RECORDS : undefined;
    const text = records
      ? records.map((record) => `>${record.name}\n${record.sequence}`).join("\n") + "\n"
      : `>${ADAPTER_FIXTURE.name}\n${ADAPTER_FIXTURE.sequence}\n`;
    return plainFixture(config, records ? MSA_FIXTURE_LABEL : ADAPTER_FIXTURE_LABEL, text, "input.fasta", records);
  }
  return plainFixture(config, ADAPTER_FIXTURE_LABEL, `${ADAPTER_FIXTURE.sequence}\n`, "input.txt");
}

function alignedFixtureSources(): Array<{ name: string; sequence: string }> {
  return ALIGNED_FIXTURE_RECORDS.map((record) => ({ ...record, sequence: record.sequence.replace(/-/g, "") }));
}

export function validateLocalModuleFixtureOutput(
  fixture: LocalModuleFixture,
  outputText: string,
  config?: LocalModuleConfig,
): LocalModuleFixtureValidation {
  if (!outputText.trim()) {
    return fixtureValidation(false, `${fixture.label} produced no output. Return non-empty output in the adapter's declared format.`);
  }
  if (fixture.outputExpectation.kind === "process-output") {
    return fixtureValidation(true, `${fixture.label} completed.`);
  }
  if (fixture.outputExpectation.kind === "guidescan-index") {
    const completed = /Index construction complete\.\s*$/m.test(outputText);
    return fixtureValidation(completed, completed ? "GuideScan2 built the sample index." : "GuideScan2 did not report completing the sample index.");
  }
  if (fixture.outputExpectation.kind === "guidescan-reference") {
    try {
      if (!config) throw new Error("The GuideScan2 reference configuration is missing.");
      validateGuideScanReferenceFixtureOutput(outputText, config);
      return fixtureValidation(true, `${fixture.label} found its expected exact site.`);
    } catch (error) {
      return fixtureValidation(false, error instanceof Error ? error.message : String(error));
    }
  }
  if (fixture.outputExpectation.kind === "table") {
    return validateDelimitedTable(fixture, outputText, fixture.outputExpectation);
  }
  if (fixture.outputExpectation.kind === "gc-skew-report") {
    return validateGcSkewReport(fixture, outputText, fixture.outputExpectation);
  }
  if (fixture.outputExpectation.kind === "crisprater") {
    return validateCrispraterOutput(fixture, outputText, fixture.outputExpectation);
  }
  if (fixture.outputExpectation.kind === "crossref-work" || fixture.outputExpectation.kind === "ro-crate") {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(outputText);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return fixtureValidation(false, `${fixture.label} did not produce valid JSON: ${detail}. Return complete JSON in the declared output.`);
    }
    return fixture.outputExpectation.kind === "crossref-work"
      ? validateCrossrefWork(fixture, parsedJson, fixture.outputExpectation)
      : validateRoCrate(fixture, parsedJson, fixture.outputExpectation);
  }
  if (fixture.outputExpectation.kind !== "json"
    && fixture.outputExpectation.kind !== "model-sequence-proposal") {
    return validateSequenceOutput(fixture, outputText);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(outputText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return fixtureValidation(false, `${fixture.label} did not emit valid JSON: ${detail}. Return complete JSON in the declared output.`);
  }
  if (fixture.outputExpectation.kind === "json") {
    return fixtureValidation(true, `${fixture.label} emitted valid JSON.`);
  }

  const expected = fixture.outputExpectation;
  const parsed = parseModelSequenceProposal(raw);
  if (!parsed.ok) {
    return {
      ok: false,
      errors: parsed.errors.map((error) => `Model proposal: ${error}`),
      summary: `${fixture.label} emitted invalid model-sequence-proposal JSON.`,
    };
  }
  const target = parsed.proposal.target;
  const targetErrors: string[] = [];
  if (target.path !== expected.path) targetErrors.push(`target.path must equal ${JSON.stringify(expected.path)}.`);
  if (target.plasmidName !== expected.plasmid.name) {
    targetErrors.push(`target.plasmidName must equal ${JSON.stringify(expected.plasmid.name)}.`);
  }
  if (target.range?.start !== expected.range.start || target.range?.end !== expected.range.end) {
    targetErrors.push(`target.range must equal ${expected.range.start}..${expected.range.end}.`);
  }
  if (targetErrors.length > 0) {
    return {
      ok: false,
      errors: targetErrors,
      summary: `${fixture.label} did not preserve the exact fixture target.`,
    };
  }

  let preview: ReturnType<typeof previewModelSequenceProposal>;
  try {
    preview = previewModelSequenceProposal(expected.plasmid, parsed.proposal, { filePath: expected.path });
  } catch (error) {
    return fixtureValidation(
      false,
      `${fixture.label} could not be previewed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const validIndexes = preview.previews.filter((entry) => entry.ok).map((entry) => entry.index);
  if (validIndexes.length === 0) {
    const reasons = preview.previews.map((entry) => entry.error).filter((entry): entry is string => !!entry);
    return {
      ok: false,
      errors: reasons.length > 0 ? reasons : ["Model proposal contained no executable candidate."],
      summary: `${fixture.label} contained no valid preview.`,
    };
  }
  for (const index of validIndexes) {
    const precondition = preview.sourceBoundProposal.proposals[index]?.sourcePrecondition;
    if (precondition?.absStart !== expected.range.start
      || precondition.absEnd !== expected.range.end
      || precondition.sequence !== expected.sourceSequence) {
      return fixtureValidation(false, `${fixture.label} candidate ${index + 1} was not bound to the exact source bases.`);
    }
  }
  return fixtureValidation(
    true,
    `${fixture.label} produced ${validIndexes.length} executable, source-bound proposal${validIndexes.length === 1 ? "" : "s"}.`,
  );
}

function buildModelSequenceProposalFixture(): LocalModuleFixture {
  const sequence = extractRange(
    MODEL_FIXTURE_PLASMID,
    MODEL_FIXTURE_RANGE.start,
    MODEL_FIXTURE_RANGE.end,
    1,
  );
  const coding = resolveModelSequenceCodingContext(MODEL_FIXTURE_PLASMID, MODEL_FIXTURE_RANGE, {
    featureId: MODEL_FIXTURE_PLASMID.features[0]?.id,
  });
  if (!sequence || !coding.ok) {
    throw new Error(`Built-in EF442785.1 model fixture is invalid${coding.ok ? "." : `: ${coding.reason}`}`);
  }
  const request = {
    kind: "model-sequence-proposal-request",
    task: "modify-protein-coding-window",
    target: {
      path: MODEL_FIXTURE_PATH,
      plasmidName: MODEL_FIXTURE_PLASMID.name,
      range: { ...MODEL_FIXTURE_RANGE, featureId: MODEL_FIXTURE_PLASMID.features[0]?.id },
    },
    plasmid: MODEL_FIXTURE_PLASMID,
    selection: { ...MODEL_FIXTURE_RANGE, sequence },
    codingContext: coding.context,
    parameters: { numTokens: sequence.length, top_k: 1, random_seed: 442785 },
    instructions: "Return model-sequence-proposal JSON only; do not apply edits.",
  };
  return {
    label: "EF442785.1 reverse aph CDS model fixture",
    input: { text: JSON.stringify(request, null, 2), filename: "model-proposal-request.json" },
    outputExpectation: {
      kind: "model-sequence-proposal",
      plasmid: MODEL_FIXTURE_PLASMID,
      path: MODEL_FIXTURE_PATH,
      range: MODEL_FIXTURE_RANGE,
      sourceSequence: sequence,
    },
  };
}

/** A DOI-in, Crossref-JSON-out literature module (the built-in DOI lookup contract). */
function isCrossrefLookupModule(config: LocalModuleConfig): boolean {
  return config.reportKind === "citation-metadata"
    && config.inputFormat === "text"
    && config.outputFormat === "json";
}

function isGcSkewModule(config: LocalModuleConfig): boolean {
  return config.capabilities?.includes("gc-skew") === true && config.inputFormat === "fasta";
}

function isRoCrateModule(config: LocalModuleConfig): boolean {
  return config.toolClass === "ro-crate" && config.inputFormat === "json" && config.outputFormat === "json";
}

/** RO-Crate data-entity id for a vault path: a relative URI with reserved characters escaped. */
export function roCrateFileId(path: string): string {
  return path.replace(/%/g, "%25").replace(/ /g, "%20").replace(/#/g, "%23").replace(/\?/g, "%3F");
}

function validateCrossrefWork(
  fixture: LocalModuleFixture,
  raw: unknown,
  expected: Extract<LocalModuleFixtureOutputExpectation, { kind: "crossref-work" }>,
): LocalModuleFixtureValidation {
  if (!raw || typeof raw !== "object") return fixtureValidation(false, `${fixture.label}: the reply was not a Crossref record.`);
  const citation = crossrefWorkToCitation(raw as Parameters<typeof crossrefWorkToCitation>[0]);
  const doi = normalizeDoiInput(citation.doi);
  if (doi !== normalizeDoiInput(expected.doi)) {
    return fixtureValidation(false, `${fixture.label}: Crossref answered for ${citation.doi ?? "no DOI"}, not ${expected.doi}.`);
  }
  if (citation.title.trim().toLowerCase() !== expected.title.toLowerCase()) {
    return fixtureValidation(false, `${fixture.label}: expected the title "${expected.title}", got "${citation.title}".`);
  }
  const lead = citation.authors?.[0]?.family ?? citation.authors?.[0]?.name;
  const detail = [lead, citation.journal, citation.year].filter(Boolean).join(", ");
  return fixtureValidation(true, `Found "${citation.title}"${detail ? ` (${detail})` : ""}.`);
}

interface GcSkewWindow {
  start: number;
  end: number;
  g: number;
  c: number;
  skew: number;
  cumulative: number;
}

/** GC skew per window of `window` letters: (G − C) / (G + C), 0 when G + C is 0. */
export function computeGcSkewWindows(sequence: string, window: number): { gcPercent: number; windows: GcSkewWindow[] } {
  const letters = sequence.toUpperCase().replace(/[^A-Z]/g, "");
  const windows: GcSkewWindow[] = [];
  let cumulative = 0;
  let gcTotal = 0;
  for (let start = 0; start < letters.length; start += window) {
    const slice = letters.slice(start, start + window);
    let g = 0;
    let c = 0;
    for (const base of slice) {
      if (base === "G") g++;
      else if (base === "C") c++;
    }
    gcTotal += g + c;
    const skew = g + c === 0 ? 0 : (g - c) / (g + c);
    cumulative += skew;
    windows.push({ start: start + 1, end: start + slice.length, g, c, skew, cumulative });
  }
  return { gcPercent: letters.length === 0 ? 0 : (100 * gcTotal) / letters.length, windows };
}

function validateGcSkewReport(
  fixture: LocalModuleFixture,
  outputText: string,
  expected: Extract<LocalModuleFixtureOutputExpectation, { kind: "gc-skew-report" }>,
): LocalModuleFixtureValidation {
  const lines = outputText.split(/\r?\n/);
  const field = (label: string): string | undefined =>
    lines.find((line) => line.startsWith(`${label}: `))?.slice(label.length + 2).trim();
  const window = Number(field("Window")?.match(/^(\d+) bp$/)?.[1]);
  if (!Number.isInteger(window) || window < 1) {
    return fixtureValidation(false, `${fixture.label}: the report does not state its window size.`);
  }
  const reference = computeGcSkewWindows(expected.sequence, window);
  const errors: string[] = [];
  if (field("Sequence") !== expected.name) errors.push(`sequence name should be ${expected.name}`);
  if (field("Length") !== `${expected.sequence.length} bp`) errors.push(`length should be ${expected.sequence.length} bp`);
  const gc = Number(field("GC content")?.replace(/%$/, ""));
  if (!Number.isFinite(gc) || Math.abs(gc - reference.gcPercent) > 0.006) {
    errors.push(`GC content should be ${reference.gcPercent.toFixed(2)}%`);
  }
  const header = lines.findIndex((line) => line.trim() === "start\tend\tg\tc\tgc_skew\tcumulative_skew");
  const rows = header < 0 ? [] : lines.slice(header + 1).filter((line) => line.trim()).map((line) => line.split("\t"));
  if (rows.length !== reference.windows.length) {
    errors.push(`expected ${reference.windows.length} windows, found ${rows.length}`);
  } else {
    reference.windows.forEach((windowRow, index) => {
      const [start, end, g, c, skew, cumulative] = rows[index].map(Number);
      if (start !== windowRow.start || end !== windowRow.end || g !== windowRow.g || c !== windowRow.c
        || Math.abs(skew - windowRow.skew) > 0.00011 || Math.abs(cumulative - windowRow.cumulative) > 0.00011) {
        errors.push(`window ${windowRow.start}..${windowRow.end} does not match the expected GC skew`);
      }
    });
  }
  if (errors.length > 0) {
    return { ok: false, errors: errors.map((error) => `${fixture.label}: ${error}.`), summary: `${fixture.label}: the GC-skew report did not match MolBio's own calculation.` };
  }
  return fixtureValidation(
    true,
    `${fixture.label}: GC content ${reference.gcPercent.toFixed(2)}% and all ${reference.windows.length} windows match MolBio's own calculation.`,
  );
}

function entityTypes(entity: Record<string, unknown>): string[] {
  const type = entity["@type"];
  return Array.isArray(type) ? type.map(String) : typeof type === "string" ? [type] : [];
}

function entityRefs(value: unknown): string[] {
  const list = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return list.map((item) => (item && typeof item === "object" ? String((item as Record<string, unknown>)["@id"] ?? "") : "")).filter(Boolean);
}

function validateRoCrate(
  fixture: LocalModuleFixture,
  raw: unknown,
  expected: Extract<LocalModuleFixtureOutputExpectation, { kind: "ro-crate" }>,
): LocalModuleFixtureValidation {
  const crate = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const graph = Array.isArray(crate["@graph"]) ? crate["@graph"] as Array<Record<string, unknown>> : [];
  const byId = new Map(graph.filter((entity) => entity && typeof entity === "object").map((entity) => [String(entity["@id"]), entity]));
  const errors: string[] = [];
  if (crate["@context"] !== "https://w3id.org/ro/crate/1.1/context") errors.push("@context must be the RO-Crate 1.1 context");
  const descriptor = byId.get("ro-crate-metadata.json");
  if (!descriptor || entityRefs(descriptor.about)[0] !== "./" || entityRefs(descriptor.conformsTo)[0] !== "https://w3id.org/ro/crate/1.1") {
    errors.push("the metadata descriptor must conform to RO-Crate 1.1 and describe ./");
  }
  const rootEntity = byId.get("./");
  if (!rootEntity || !entityTypes(rootEntity).includes("Dataset")) {
    errors.push("the root ./ must be a Dataset");
  } else {
    if (rootEntity.name !== expected.title) errors.push(`the root name should be "${expected.title}"`);
    if (typeof rootEntity.datePublished !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(rootEntity.datePublished)) {
      errors.push("the root needs an ISO datePublished");
    }
    const parts = entityRefs(rootEntity.hasPart);
    for (const id of expected.fileIds) {
      if (!parts.includes(id)) errors.push(`hasPart is missing ${id}`);
      else if (!entityTypes(byId.get(id) ?? {}).includes("File")) errors.push(`${id} is not described as a File`);
    }
    const citations = entityRefs(rootEntity.citation);
    for (const id of expected.citationIds) {
      if (!citations.includes(id) || !byId.has(id)) errors.push(`the cited paper ${id} is missing`);
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors: errors.map((error) => `${fixture.label}: ${error}.`), summary: `${fixture.label}: the RO-Crate metadata is incomplete.` };
  }
  return fixtureValidation(
    true,
    `${fixture.label}: RO-Crate 1.1 metadata lists ${expected.fileIds.length} files and ${expected.citationIds.length} cited paper${expected.citationIds.length === 1 ? "" : "s"}.`,
  );
}

function isModelSequenceProposalModule(config: LocalModuleConfig): boolean {
  return config.outputArtifactTypes?.includes("model-sequence-proposal") === true
    || config.reportKind === "model-sequence-proposal"
    || config.capabilities?.includes("sequence-proposal") === true;
}

function plainFixture(
  config: LocalModuleConfig,
  label: string,
  text: string,
  filename: string,
  expectedRecords?: Array<{ name: string; sequence: string }>,
): LocalModuleFixture {
  return {
    label,
    input: { text, filename },
    outputExpectation: outputExpectationForFormat(config, config.outputFormat, expectedRecords),
  };
}

function fixtureValidation(ok: boolean, message: string): LocalModuleFixtureValidation {
  return { ok, errors: ok ? [] : [message], summary: message };
}

function outputExpectationForFormat(
  config: LocalModuleConfig,
  format: LocalModuleFormat,
  expectedRecords?: Array<{ name: string; sequence: string }>,
): LocalModuleFixtureOutputExpectation {
  if (format === "json") return { kind: "json" };
  if (format === "tsv" || format === "csv") {
    const requiredHeaders = config.requiredOutputHeaders?.length
      ? config.requiredOutputHeaders
      : config.reportKind === "inventory"
        ? ["plasmid", "kanamycin", "location"]
        : [];
    return { kind: "table", delimiter: format === "tsv" ? "\t" : ",", requiredHeaders };
  }
  if (format === "fasta" || format === "aligned-fasta" || format === "clustal" || format === "stockholm") {
    return { kind: format, ...(expectedRecords ? { expectedRecords } : {}) };
  }
  return { kind: "process-output" };
}

function validateDelimitedTable(
  fixture: LocalModuleFixture,
  outputText: string,
  expectation: Extract<LocalModuleFixtureOutputExpectation, { kind: "table" }>,
): LocalModuleFixtureValidation {
  const parsed = parseDelimitedRows(outputText, expectation.delimiter);
  if (!parsed.ok) return fixtureValidation(false, `${fixture.label} did not emit a valid ${expectation.delimiter === "\t" ? "TSV" : "CSV"} table: ${parsed.error}`);
  const rows = parsed.rows.filter((row, index) => index === 0 || row.some((cell) => cell.trim().length > 0));
  const header = rows[0]?.map((cell) => cell.trim()) ?? [];
  if (header.length === 0 || header.some((cell) => cell.length === 0)) {
    return fixtureValidation(false, `${fixture.label} table headers must be non-empty.`);
  }
  const foldedHeaders = header.map((cell) => cell.toLocaleLowerCase());
  if (new Set(foldedHeaders).size !== foldedHeaders.length) {
    return fixtureValidation(false, `${fixture.label} table headers must be unique.`);
  }
  const missingHeaders = expectation.requiredHeaders.filter((required) => !foldedHeaders.includes(required.trim().toLocaleLowerCase()));
  if (missingHeaders.length > 0) {
    return fixtureValidation(false, `${fixture.label} table is missing required headers: ${missingHeaders.join(", ")}.`);
  }
  if (rows.length === 1) {
    return fixtureValidation(false, `${fixture.label} table must include at least one data row below its headers.`);
  }
  for (let i = 1; i < rows.length; i++) {
    if (rows[i].length !== header.length) {
      return fixtureValidation(false, `${fixture.label} table row ${i + 1} has ${rows[i].length} cells; expected ${header.length}.`);
    }
  }
  return fixtureValidation(true, `${fixture.label} emitted a ${expectation.delimiter === "\t" ? "TSV" : "CSV"} table with ${header.length} headers.`);
}

function validateCrispraterOutput(
  fixture: LocalModuleFixture,
  outputText: string,
  expected: Extract<LocalModuleFixtureOutputExpectation, { kind: "crisprater" }>,
): LocalModuleFixtureValidation {
  const requiredHeaders = ["sequence_name", "strand", "start", "end", "spacer", "pam", "topology", "score", "method", "nuclease", "package_version"];
  const tableCheck = validateDelimitedTable(fixture, outputText, { kind: "table", delimiter: "\t", requiredHeaders });
  if (!tableCheck.ok) return tableCheck;
  const parsed = parseDelimitedRows(outputText, "\t");
  if (!parsed.ok) return fixtureValidation(false, parsed.error);
  const [header, ...rows] = parsed.rows;
  const index = (name: string) => header.findIndex((cell) => cell.trim().toLowerCase() === name);
  const guides = findCrisprGuides(expected.sequence, { topology: expected.topology, profileId: "spcas9-ngg", maxResults: 1000 }).guides;
  const key = (strand: string, start: number, end: number, spacer: string, pam: string) => [strand, start, end, spacer, pam].join(":");
  const expectedSites = new Set(guides.map((guide) => key(guide.strand === 1 ? "+" : "-", guide.start, guide.end, guide.targetDna, guide.flankSequence)));
  const seen = new Set<string>();
  const errors: string[] = [];
  // Independent golden single-spacer calculations from the upstream pure-R
  // CRISPRater coefficients (getCrispraterScores.R), frozen for real aph sites.
  const goldenScores: Record<string, number> = {
    AACTGCAATTTATTCATATC: 0.61564854,
    AACGGGAAACGTCTTGCTCT: 0.75912231,
  };
  for (const row of rows) {
    const value = (name: string) => row[index(name)];
    const site = key(value("strand"), Number(value("start")), Number(value("end")), value("spacer"), value("pam"));
    if (!expectedSites.has(site) || seen.has(site)) errors.push("A guide site is duplicated, missing its real source context, or has wrong coordinates.");
    seen.add(site);
    const score = Number(value("score"));
    if (value("sequence_name") !== expected.name || value("topology") !== expected.topology
      || value("method") !== "CRISPRater" || value("nuclease") !== "SpCas9"
      || !/^\d+\.\d+(?:\.\d+)?$/.test(value("package_version"))) errors.push("The source, topology, method, nuclease or package version is incorrect.");
    if (!value("score").trim() || !Number.isFinite(score)) errors.push("Every guide needs a finite CRISPRater score.");
    const golden = goldenScores[value("spacer")];
    if (golden !== undefined && Math.abs(score - golden) > 0.000001) errors.push("CRISPRater score does not match the frozen real-guide reference.");
  }
  if (rows.length !== expectedSites.size || seen.size !== expectedSites.size) errors.push(`Expected all ${expectedSites.size} real NGG guide sites on both strands.`);
  if (errors.length) return { ok: false, errors: [...new Set(errors)], summary: `${fixture.label}: guide sites or CRISPRater scores did not match the real fixture.` };
  return fixtureValidation(true, `${fixture.label}: all ${expectedSites.size} NGG sites and both reference CRISPRater scores match.`);
}

function parseDelimitedRows(
  input: string,
  delimiter: "," | "\t",
): { ok: true; rows: string[][] } | { ok: false; error: string } {
  const text = input.replace(/^\uFEFF/, "");
  if (!text.trim()) return { ok: false, error: "output is empty" };
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let closedQuote = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
        closedQuote = true;
      } else {
        cell += char;
      }
      continue;
    }
    if (closedQuote && char !== delimiter && char !== "\r" && char !== "\n") {
      return { ok: false, error: `unexpected ${JSON.stringify(char)} after a quoted cell` };
    }
    if (char === '"') {
      if (cell.length > 0 || closedQuote) return { ok: false, error: "quote appeared inside an unquoted cell" };
      quoted = true;
      continue;
    }
    if (char === delimiter) {
      row.push(cell);
      cell = "";
      closedQuote = false;
      continue;
    }
    if (char === "\r" || char === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      closedQuote = false;
      if (char === "\r" && text[i + 1] === "\n") i++;
      continue;
    }
    cell += char;
  }
  if (quoted) return { ok: false, error: "quoted cell was not closed" };
  if (cell.length > 0 || row.length > 0 || closedQuote || !/[\r\n]$/.test(text)) {
    row.push(cell);
    rows.push(row);
  }
  while (rows.length > 1 && rows[rows.length - 1].every((value) => value.trim() === "")) rows.pop();
  return { ok: true, rows };
}

function validateSequenceOutput(
  fixture: LocalModuleFixture,
  outputText: string,
): LocalModuleFixtureValidation {
  const kind = fixture.outputExpectation.kind;
  // Import parsers tolerate incomplete format markers. A setup check must
  // establish that the adapter actually returned its declared format.
  const lines = outputText.replace(/^\uFEFF/, "").split(/\r\n?|\n/).map((line) => line.trim()).filter(Boolean);
  if (kind === "clustal" && !/^CLUSTAL(?:\s|$)/i.test(lines[0] ?? "")) {
    return fixtureValidation(false, `${fixture.label}: Clustal output must start with a CLUSTAL header. Select Clustal output in the adapter.`);
  }
  if (kind === "stockholm") {
    if (lines[0] !== "# STOCKHOLM 1.0") {
      return fixtureValidation(false, `${fixture.label}: Stockholm output must start with the # STOCKHOLM 1.0 header.`);
    }
    if (lines[lines.length - 1] !== "//" || lines.filter((line) => line === "//").length !== 1) {
      return fixtureValidation(false, `${fixture.label}: Stockholm output must contain one alignment ending with //. Return the complete record and remove any trailing records.`);
    }
  }
  const parsed = kind === "fasta"
    ? parseFasta(outputText)
    : kind === "aligned-fasta"
      ? parseAlignedFasta(outputText)
      : kind === "clustal"
        ? parseClustalAln(outputText)
        : parseStockholm(outputText);
  if (!parsed.ok || parsed.errors.length > 0) {
    return {
      ok: false,
      errors: parsed.errors.map((error) => `${fixture.label}: ${error}. Return valid ${kind} output.`),
      summary: `${fixture.label} emitted invalid ${kind} output.`,
    };
  }
  const records = "records" in parsed ? parsed.records : parsed.aligned;
  const expectedRecords = "expectedRecords" in fixture.outputExpectation
    ? fixture.outputExpectation.expectedRecords
    : undefined;
  if (expectedRecords) {
    const byName = new Map(records.map((record) => [record.name, record.sequence.replace(/[.-]/g, "")]));
    const mismatches = expectedRecords.filter((record) => byName.get(record.name) !== record.sequence);
    if (records.length !== expectedRecords.length || mismatches.length > 0) {
      return fixtureValidation(
        false,
        `${fixture.label}: found ${records.length} records; ${mismatches.length} expected records are missing or changed. Return exactly ${expectedRecords.length} records (${expectedRecords.map((record) => record.name).join(", ")}) and preserve their ungapped source residues.`,
      );
    }
  }
  const count = records.length;
  return fixtureValidation(true, `${fixture.label} emitted valid ${kind} output with ${count} sequence${count === 1 ? "" : "s"}.`);
}
