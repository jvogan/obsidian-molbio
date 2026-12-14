import { reverseComplement } from "./bio";
import { DEFAULT_SDM_GENETIC_CODE_ID, getGeneticCode, isStartCodon, translateCodon } from "./genetic-code";
import { readCdsFrameQualifiers } from "./genbank-qualifier-notes";
import { genBankPartialEnds, unsupportedGenBankCdsQualifier } from "./genbank-qualifiers";
import type { Feature, Plasmid } from "./types";

export interface CdsMutationPlan {
  residue: number;
  position: number;
  oldCodon: string;
  newCodon: string;
  oldAminoAcid: string;
  newAminoAcid: string;
  productSequence: string;
}

/** Genomic start of a CDS residue, including GenBank's codon_start offset. */
export function cdsResiduePosition(feature: Feature, residue: number, codonStart?: number): number {
  const frame = codonStart ?? Number(readCdsFrameQualifiers(feature.notes).get("codon_start") ?? 1);
  if (![1, 2, 3].includes(frame) || !Number.isSafeInteger(residue) || residue < 1
    || feature.end - feature.start + 1 < frame - 1 + residue * 3) {
    throw new Error("Residue is outside the selected CDS or its reading frame is invalid.");
  }
  return feature.strand === 1
    ? feature.start + frame - 1 + (residue - 1) * 3
    : feature.end - (frame - 1) - residue * 3 + 1;
}

/** Read codons in the selected CDS's frame and translation table. */
export function readCdsCodons(plasmid: Plasmid, feature: Feature, partial = genBankPartialEnds(plasmid, feature)) {
  const sequence = plasmid.sequence?.toUpperCase();
  if (!sequence || sequence.length !== plasmid.length) throw new Error("A complete template sequence is required.");
  if (feature.type.toUpperCase() !== "CDS" || (feature.strand !== 1 && feature.strand !== -1)) {
    throw new Error("Choose a stranded CDS feature.");
  }
  if (feature.start > feature.end) throw new Error("Mutations in a CDS that spans the origin are not supported.");
  if (partial.unknown) throw new Error("The original CDS boundaries cannot be mapped.");
  const qualifiers = readCdsFrameQualifiers(feature.notes);
  const codonStart = Number(qualifiers.get("codon_start") ?? 1);
  const unsupported = unsupportedGenBankCdsQualifier(feature.notes);
  if (unsupported) {
    throw new Error(`CDS translation exceptions or pseudogene annotations are not supported for codon mutation (/${unsupported.key}${unsupported.archived ? " archived after a coding-context change" : ""}).`);
  }
  if (/\[GenBank (?:multipart )?location:\s*(?:join|order)\s*\(/i.test(feature.notes ?? "")) {
    throw new Error("Multipart CDS locations are not supported for codon mutation.");
  }
  let geneticCode;
  try {
    geneticCode = getGeneticCode(qualifiers.get("transl_table") ?? DEFAULT_SDM_GENETIC_CODE_ID);
  } catch {
    throw new Error(`Unsupported CDS transl_table ${JSON.stringify(qualifiers.get("transl_table"))}.`);
  }
  return (residue: number) => {
    const position = cdsResiduePosition(feature, residue, codonStart);
    const genomic = sequence.slice(position - 1, position + 2);
    const codon = feature.strand === 1 ? genomic : reverseComplement(genomic);
    const initiator = residue === 1 && codonStart === 1 && !partial.partial5;
    const isStart = (bases: string) => isStartCodon(bases, geneticCode.id);
    const aminoAcid = (bases: string): string =>
      initiator && isStart(bases) ? "M" : translateCodon(bases, geneticCode.id);
    return { position, codon, initiator, isStart, aminoAcid };
  };
}

/** Resolve a codon or protein substitution against one CDS's reading strand. */
export function planCdsMutation(
  plasmid: Plasmid,
  feature: Feature,
  residue: number,
  requestedChange: string,
  partial = genBankPartialEnds(plasmid, feature),
): CdsMutationPlan {
  const { position, codon: oldCodon, initiator, isStart, aminoAcid } = readCdsCodons(plasmid, feature, partial)(residue);
  const sequence = plasmid.sequence!.toUpperCase();
  if (!/^[ACGT]{3}$/.test(oldCodon)) throw new Error("This codon has unresolved bases.");
  const oldAminoAcid = aminoAcid(oldCodon);
  const change = requestedChange.trim().toUpperCase();
  let newCodon: string;
  const proteinChange = change.match(/^([A-Z*])(\d+)([A-Z*])$/);
  if (proteinChange) {
    if (proteinChange[1] !== oldAminoAcid || Number(proteinChange[2]) !== residue) {
      throw new Error(`Expected ${oldAminoAcid}${residue} at this CDS position.`);
    }
    if (initiator && oldAminoAcid === "M" && proteinChange[3] !== "M") {
      throw new Error("Changing the initiator to another amino acid removes the annotated CDS start. Enter a DNA codon to inspect a start-disrupting edit.");
    }
    const candidates: string[] = [];
    for (const a of "ACGT") for (const b of "ACGT") for (const c of "ACGT") {
      const codon = a + b + c;
      if (codon !== oldCodon && aminoAcid(codon) === proteinChange[3]) candidates.push(codon);
    }
    if (!candidates.length) throw new Error("No alternative codon encodes the requested amino acid at this CDS position.");
    candidates.sort((a, b) => {
      const differences = (codon: string) => [...codon].filter((base, i) => base !== oldCodon[i]).length;
      return differences(a) - differences(b) || a.localeCompare(b);
    });
    newCodon = candidates[0];
  } else if (/^[ACGT]{3}$/.test(change)) {
    newCodon = change;
  } else {
    throw new Error("Enter a DNA codon (for example AGA) or an amino acid change (for example K12R).");
  }
  if (newCodon === oldCodon) throw new Error("The requested codon is already present.");
  if (initiator && oldAminoAcid === "M" && !isStart(newCodon)) {
    throw new Error("This codon removes the annotated CDS start, so no first protein residue can be predicted. Use a DNA point edit to disrupt the start.");
  }
  const newGenomicCodon = feature.strand === 1 ? newCodon : reverseComplement(newCodon);
  const productSequence = sequence.slice(0, position - 1) + newGenomicCodon + sequence.slice(position + 2);
  return { residue, position, oldCodon, newCodon, oldAminoAcid, newAminoAcid: aminoAcid(newCodon), productSequence };
}
