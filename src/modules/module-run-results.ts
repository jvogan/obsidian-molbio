import type { Plasmid } from "../plasmid/types";
import type { PrimerPair, PrimerCandidate, PrimerQuality, PrimerSpecificity } from "../plasmid/primer";
import { extractRange, reverseComplement } from "../plasmid/bio";
import { buildPrimer3BoulderInput, parsePrimer3Output } from "../plasmid/primer3";
import { computeVaultRevision } from "../vault-revision";
import type { LocalModuleConfig } from "./local-modules";

const CRISPRATER_FASTA_TOPOLOGY_ARG = "--fasta-topology";

export interface ModuleSourceRange {
  path: string;
  revision: string;
  start: number;
  end: number;
  length: number;
  selectedLength: number;
  topology: "circular" | "linear";
}

export interface ModuleFastaSource {
  id: string;
  coordinateSpace: "input";
  topology: ModuleSourceRange["topology"];
}

export function prepareModuleSourceInput(
  config: Pick<LocalModuleConfig, "id" | "inputFormat" | "reportKind"> & { args?: readonly string[] },
  name: string,
  sequence: string,
  source: ModuleSourceRange,
): { text: string; fastaSource?: ModuleFastaSource } {
  const identity = `${config.id} ${config.reportKind ?? ""}`.toLowerCase();
  if (/primer3/.test(identity)) {
    return { text: buildPrimer3BoulderInput({ sequenceId: name, template: sequence }) };
  }
  const foldsRna = /rnafold|rna-fold/.test(identity);
  if (config.inputFormat === "fasta" || foldsRna) {
    const isSlice = source.start !== 1 || source.end !== source.length;
    const topology = source.selectedLength === source.length ? source.topology : "linear";
    const isCrisprater = config.id === "crisprscore-crisprater";
    const fastaTopology = isCrisprater && config.args?.includes(CRISPRATER_FASTA_TOPOLOGY_ARG);
    if (isCrisprater) {
      const circularFlag = config.args?.includes("--circular") ?? false;
      if ((circularFlag && fastaTopology) || (!fastaTopology && circularFlag !== (topology === "circular"))) {
        throw new Error(`This crisprScore adapter configuration cannot read the selected input's ${topology} topology. Update to the current recipe and approve it before running on this source.`);
      }
    }
    const cleanName = name.replace(/[\u0000-\u001F\u007F]/g, " ").trim() || "plasmid";
    let id = cleanName;
    if (isSlice || fastaTopology) {
      const token = cleanName.replace(/[^A-Za-z0-9._-]+/g, "_");
      id = `${token}|source-range=${source.start}..${source.end}|coordinates=input${fastaTopology ? `|topology=${topology}` : ""}`;
    }
    const text = `>${id}\n${foldsRna ? sequence.replace(/T/g, "U") : sequence}\n`;
    return { text, ...(isSlice || fastaTopology ? { fastaSource: { id, coordinateSpace: "input", topology } } : {}) };
  }
  if (config.inputFormat === "json") return { text: JSON.stringify({ sequence, source }) };
  return { text: sequence };
}

export function moduleFastaSourceDescription(source: ModuleFastaSource): string {
  return `Query positions are relative to the FASTA input (${source.topology}).`;
}

export type ModuleTypedResult =
  | { kind: "primer3"; pairs: PrimerPair[]; warnings: string[] }
  | { kind: "rnafold"; sequence: string; structure: string; mfe: number; coordinates: number[] };

export function parseLocalBlastHits(output: string) {
  const lines = output.split(/\r?\n/).filter(Boolean);
  if (lines.some((line) => line.startsWith("#") &&
    !/^# (?:(?:Query|Database|Fields):|(?:BLAST[NPX]|TBLAST[NX]|PSIBLAST|DELTABLAST|RPSBLAST|RPSTBLASTN) \d+\.\d+\.\d+\+$|\d+ hits? found$|BLAST processed \d+ queries$)/.test(line))) return null;
  const counts = lines.flatMap((line) => line.match(/^# (\d+) hits? found$/)?.[1] ?? []);
  const databases = lines.filter((line) => line.startsWith("# Database: "));
  if (counts.length !== 1 || databases.length !== 1 || lines.filter((line) => line.startsWith("# Query:")).length !== 1) return null;
  const count = Number(counts[0]);
  const rows = lines.filter((line) => !line.startsWith("#"));
  if (rows.length !== count) return null;
  if (count > 0) {
    const fields = lines.filter((line) => line.startsWith("# Fields: "));
    if (fields.length !== 1 || fields[0] !== "# Fields: subject id, % identity, alignment length, q. start, q. end, s. start, s. end, evalue, bit score, subject title") return null;
  }
  const hits = [];
  for (const row of rows) {
    const cells = row.split("\t");
    if (cells.length < 9 || cells.length > 10 || !cells[0]
      || cells.slice(2, 7).some((value) => !/^\d+$/.test(value))
      || [cells[1], cells[7], cells[8]].some((value) => !value.trim() || !Number.isFinite(Number(value)))) return null;
    hits.push(cells);
  }
  return { database: databases[0].slice("# Database: ".length), count, hits };
}

export function renderLocalBlastHits(parent: HTMLElement, moduleId: string, output: string): boolean {
  if (moduleId !== "blast-local") return false;
  const result = parseLocalBlastHits(output);
  if (!result) return false;
  const { database, count, hits } = result;
  const limit = 900;
  const summary = count ? `${count} hit${count === 1 ? "" : "s"} found in ${database}.` : `No hits in ${database}.`;
  parent.createEl("p", { cls: "molbio-blast-summary", text: summary + (count > limit ? ` Showing the first ${limit}.` : "") });
  if (!count) return true;

  const wrapper = parent.createDiv({ cls: "molbio-blast-table-wrapper" });
  const table = wrapper.createEl("table", { cls: "molbio-blast-table" });
  const header = table.createEl("thead").createEl("tr");
  for (const text of ["Subject ID", "Description", "% Identity", "Length", "E-value", "Bit score", "Query start", "Query end", "Subject start", "Subject end"]) {
    header.createEl("th", { text });
  }
  const body = table.createEl("tbody");
  for (const [id, identity, length, qStart, qEnd, sStart, sEnd, evalue, bits, title] of hits.slice(0, limit)) {
    const row = body.createEl("tr");
    row.createEl("td", { text: id });
    row.createEl("td", { cls: "molbio-blast-desc-cell", text: title ?? "" });
    for (const text of [identity + "%", Number(length).toLocaleString(), evalue, `${bits} bits`, qStart, qEnd, sStart, sEnd]) {
      row.createEl("td", { text });
    }
  }
  return true;
}

export function assertModuleSourceRevision(note: string, expected: string): void {
  if (computeVaultRevision(note) !== expected) {
    throw new Error("The note changed; read it again before running the module.");
  }
}

export function moduleResultMarkdown(result: ModuleTypedResult | null, fallback: string): string {
  if (result?.kind === "primer3") {
    return [
      "| Pair | Forward (5′→3′) | Forward position | Forward Tm / GC | Reverse (5′→3′) | Reverse position | Reverse Tm / GC | Product | Penalty |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ...result.pairs.map((pair, index) =>
        `| ${index + 1} | ${pair.forward.seq} | ${pair.forward.start}..${pair.forward.end} | ${pair.forward.quality.tm} °C / ${(pair.forward.quality.gc * 100).toFixed(1)}% | ${pair.reverse.seq} | ${pair.reverse.start}..${pair.reverse.end} | ${pair.reverse.quality.tm} °C / ${(pair.reverse.quality.gc * 100).toFixed(1)}% | ${pair.productSize} bp | ${pair.penalty ?? "—"} |`),
    ].join("\n");
  }
  if (result?.kind === "rnafold") {
    const first = result.coordinates[0];
    const last = result.coordinates[result.coordinates.length - 1];
    return `Range: ${first}..${last} · MFE: ${result.mfe} kcal/mol\n\n\`\`\`text\n${result.sequence}\n${result.structure}\n\`\`\``;
  }
  return `\`\`\`text\n${fallback.replace(/\`\`\`/g, "` ` `")}\n\`\`\``;
}

export function selectedModuleSequence(plasmid: Plasmid, start: number, end: number): string {
  if (!plasmid.sequence) throw new Error("The source note has no sequence.");
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < 1
    || start > plasmid.length || end > plasmid.length || (start > end && plasmid.topology !== "circular")) {
    throw new Error("The selected range is outside the source sequence or crosses a linear end.");
  }
  return extractRange(plasmid, start, end, 1) ?? "";
}

export function moduleRangeCoordinates(source: ModuleSourceRange): number[] {
  return Array.from({ length: source.selectedLength }, (_, offset) =>
    (source.start + offset - 1) % source.length + 1);
}

function position(source: ModuleSourceRange | undefined, offset: number): number {
  return source ? (source.start + offset - 1) % source.length + 1 : offset + 1;
}

function primerCandidate(
  sequence: string, offset: number, length: number, strand: 1 | -1,
  tm: number, gcPercent: number, source?: ModuleSourceRange,
): PrimerCandidate {
  const start = position(source, strand === 1 ? offset : offset - length + 1);
  const end = position(source, strand === 1 ? offset + length - 1 : offset);
  const quality: PrimerQuality = {
    tm, gc: gcPercent / 100, gcClamp: 0, length, score: 0, warnings: [], selfDimerDG: 0, hairpinDG: 0,
  };
  const specificity: PrimerSpecificity = { score: 0, dangerousOffTargets: 0, intendedTargetFound: false };
  return { seq: sequence, start, end, strand, quality, specificity, externalScoresMissing: true };
}

export function parseModuleTypedResult(
  output: string, moduleId: string, reportKind?: string, source?: ModuleSourceRange,
  selectedSequence?: string,
): ModuleTypedResult | null {
  const identity = `${moduleId} ${reportKind ?? ""}`.toLowerCase();
  if (/primer3/.test(identity)) {
    const parsed = parsePrimer3Output(output);
    if (parsed.raw.PRIMER_ERROR) throw new Error(`Primer3: ${parsed.raw.PRIMER_ERROR}`);
    if (!/^\d+$/.test(parsed.raw.PRIMER_PAIR_NUM_RETURNED ?? "")) throw new Error("Primer3 output has no pair count.");
    const count = Number(parsed.raw.PRIMER_PAIR_NUM_RETURNED);
    if (count > 1000 || parsed.pairs.length !== count) throw new Error("Primer3 output has an incomplete pair list.");
    const template = selectedSequence?.toUpperCase().replace(/U/g, "T");
    const pairs = parsed.pairs.map((pair): PrimerPair => {
      const left = pair.left;
      const right = pair.right;
      if (!left?.sequence || !right?.sequence || left.start === undefined || right.start === undefined
        || left.length !== left.sequence.length || right.length !== right.sequence.length
        || left.tm === undefined || right.tm === undefined || left.gcPercent === undefined
        || right.gcPercent === undefined || pair.productSize === undefined || pair.penalty === undefined
        || !Number.isSafeInteger(pair.productSize) || pair.productSize < 1 || pair.penalty < 0
        || left.gcPercent < 0 || left.gcPercent > 100 || right.gcPercent < 0 || right.gcPercent > 100
        || !Number.isSafeInteger(left.start) || !Number.isSafeInteger(right.start)
        || !/^[ACGT]+$/i.test(left.sequence) || !/^[ACGT]+$/i.test(right.sequence)
        || left.start < 0 || right.start < right.length - 1
        || right.start < left.start
        || pair.productSize !== right.start - left.start + 1
        || (source && (left.start + left.length > source.selectedLength || right.start >= source.selectedLength))) {
        throw new Error(`Primer3 pair ${pair.index} is missing a valid primer field.`);
      }
      if (template) {
        const expectedLeft = template.slice(left.start, left.start + left.length);
        const expectedRight = reverseComplement(template.slice(right.start - right.length + 1, right.start + 1));
        if (left.sequence.toUpperCase() !== expectedLeft || right.sequence.toUpperCase() !== expectedRight) {
          throw new Error(`Primer3 pair ${pair.index} does not match the selected source sequence.`);
        }
      }
      const forward = primerCandidate(left.sequence, left.start, left.length, 1, left.tm, left.gcPercent, source);
      const reverse = primerCandidate(right.sequence, right.start, right.length, -1, right.tm, right.gcPercent, source);
      return {
        forward, reverse, productSize: pair.productSize,
        tmDifference: Math.abs(left.tm - right.tm),
        overallScore: Math.max(0, Math.min(100, 100 - pair.penalty * 10)),
        penalty: pair.penalty,
        crossDimerDG: 0, specificityScore: 0,
        externalScoresMissing: true,
        warnings: ["Primer3 did not report MolBio template specificity or dimer scores."],
      };
    });
    return { kind: "primer3", pairs, warnings: parsed.warnings };
  }
  if (/rnafold|rna-fold/.test(identity)) {
    const lines = output.trim().split(/\r?\n/).filter(Boolean);
    const sequenceLine = lines.findIndex((line) => /^[ACGUNRYKMSWBDHV]+$/i.test(line.trim()));
    if (sequenceLine < 0 || !lines[sequenceLine + 1]) throw new Error("RNAfold output has no sequence and structure lines.");
    const sequence = lines[sequenceLine].trim().toUpperCase();
    if (selectedSequence && sequence !== selectedSequence.toUpperCase().replace(/T/g, "U")) {
      throw new Error("RNAfold output does not match the selected source sequence.");
    }
    const match = lines[sequenceLine + 1].trim().match(/^([().]+)\s+\(\s*(-?\d+(?:\.\d+)?)\s*\)$/);
    if (!match || match[1].length !== sequence.length || (source && sequence.length !== source.selectedLength)) {
      throw new Error("RNAfold structure does not match the selected sequence length.");
    }
    let depth = 0;
    for (const char of match[1]) {
      if (char === "(") depth++;
      if (char === ")" && --depth < 0) throw new Error("RNAfold structure has unbalanced brackets.");
    }
    if (depth !== 0) throw new Error("RNAfold structure has unbalanced brackets.");
    return {
      kind: "rnafold", sequence, structure: match[1], mfe: Number(match[2]),
      coordinates: source ? moduleRangeCoordinates(source) : Array.from({ length: sequence.length }, (_, i) => i + 1),
    };
  }
  return null;
}
