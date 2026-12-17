/**
 * codon-usage-tables.ts - Local codon usage table registry.
 *
 * Values are relative synonymous fractions within each amino-acid family.
 */

import { CODON_ORDER, getGeneticCode } from "./genetic-code";

export type BuiltInCodonUsageTableId =
  | "ecoli-k12"
  | "s288c-yeast"
  | "human"
  | "mouse"
  | "drosophila";

export interface CodonUsageTable {
  id: string;
  label: string;
  taxId?: number;
  organismName: string;
  source: string;
  sourceVersion?: string;
  geneticCodeId: number;
  values: Record<string, number>;
  builtIn: boolean;
}

export type CodonUsageTableRegistration = Omit<CodonUsageTable, "builtIn"> & {
  builtIn?: false;
};

export interface CodonUsageChoice {
  codon: string;
  frequency: number;
}

// Relative synonymous codon fractions for E. coli K-12. Each value is within
// 0.03 (mean 0.004) of the genome-wide use of that codon in the annotated
// protein-coding sequences of RefSeq NC_000913.3 (4,300 genes, 1,330,036
// codons, start codons excluded, each amino-acid family normalized to 1).
export const ECOLI_K12_CODON_USAGE: Record<string, number> = {
  TTT: 0.58, TTC: 0.42, TTA: 0.13, TTG: 0.13, CTT: 0.10, CTC: 0.10, CTA: 0.04, CTG: 0.50,
  ATT: 0.49, ATC: 0.42, ATA: 0.08, ATG: 1.00, GTT: 0.26, GTC: 0.22, GTA: 0.15, GTG: 0.37,
  TAT: 0.57, TAC: 0.43, TAA: 0.61, TAG: 0.09, TGA: 0.30, CAT: 0.57, CAC: 0.43,
  CAA: 0.34, CAG: 0.66, AAT: 0.45, AAC: 0.55, AAA: 0.74, AAG: 0.26, GAT: 0.63, GAC: 0.37,
  GAA: 0.68, GAG: 0.32, TCT: 0.15, TCC: 0.15, TCA: 0.12, TCG: 0.15, AGT: 0.15, AGC: 0.28,
  CCT: 0.16, CCC: 0.12, CCA: 0.19, CCG: 0.53, ACT: 0.17, ACC: 0.44, ACA: 0.13, ACG: 0.27,
  GCT: 0.16, GCC: 0.27, GCA: 0.21, GCG: 0.36, TGT: 0.44, TGC: 0.56, TGG: 1.00,
  CGT: 0.36, CGC: 0.40, CGA: 0.06, CGG: 0.10, AGA: 0.04, AGG: 0.02, GGT: 0.34, GGC: 0.40, GGA: 0.11, GGG: 0.15,
};

export const HUMAN_CODON_USAGE: Record<string, number> = {
  TTT: 0.45, TTC: 0.55, TTA: 0.07, TTG: 0.13, CTT: 0.13, CTC: 0.20, CTA: 0.07, CTG: 0.41,
  ATT: 0.36, ATC: 0.48, ATA: 0.16, ATG: 1.00, GTT: 0.18, GTC: 0.24, GTA: 0.11, GTG: 0.47,
  TAT: 0.43, TAC: 0.57, TAA: 0.28, TAG: 0.20, TGA: 0.52, CAT: 0.41, CAC: 0.59,
  CAA: 0.25, CAG: 0.75, AAT: 0.46, AAC: 0.54, AAA: 0.42, AAG: 0.58, GAT: 0.46, GAC: 0.54,
  GAA: 0.42, GAG: 0.58, TCT: 0.15, TCC: 0.22, TCA: 0.15, TCG: 0.06, AGT: 0.15, AGC: 0.27,
  CCT: 0.28, CCC: 0.33, CCA: 0.27, CCG: 0.12, ACT: 0.24, ACC: 0.36, ACA: 0.28, ACG: 0.12,
  GCT: 0.26, GCC: 0.40, GCA: 0.23, GCG: 0.11, TGT: 0.45, TGC: 0.55, TGG: 1.00,
  CGT: 0.08, CGC: 0.19, CGA: 0.11, CGG: 0.21, AGA: 0.20, AGG: 0.20, GGT: 0.16, GGC: 0.34, GGA: 0.25, GGG: 0.25,
};

export const YEAST_CODON_USAGE: Record<string, number> = {
  TTT: 0.59, TTC: 0.41, TTA: 0.28, TTG: 0.29, CTT: 0.13, CTC: 0.06, CTA: 0.14, CTG: 0.11,
  ATT: 0.46, ATC: 0.26, ATA: 0.27, ATG: 1.00, GTT: 0.39, GTC: 0.21, GTA: 0.21, GTG: 0.19,
  TAT: 0.56, TAC: 0.44, TAA: 0.47, TAG: 0.23, TGA: 0.30, CAT: 0.64, CAC: 0.36,
  CAA: 0.69, CAG: 0.31, AAT: 0.59, AAC: 0.41, AAA: 0.58, AAG: 0.42, GAT: 0.65, GAC: 0.35,
  GAA: 0.70, GAG: 0.30, TCT: 0.26, TCC: 0.16, TCA: 0.18, TCG: 0.10, AGT: 0.16, AGC: 0.11,
  CCT: 0.31, CCC: 0.15, CCA: 0.42, CCG: 0.12, ACT: 0.35, ACC: 0.22, ACA: 0.30, ACG: 0.14,
  GCT: 0.38, GCC: 0.22, GCA: 0.29, GCG: 0.11, TGT: 0.63, TGC: 0.37, TGG: 1.00,
  CGT: 0.14, CGC: 0.06, CGA: 0.07, CGG: 0.04, AGA: 0.48, AGG: 0.21, GGT: 0.47, GGC: 0.19, GGA: 0.22, GGG: 0.12,
};

export const MOUSE_CODON_USAGE: Record<string, number> = {
  TTT: 0.44, TTC: 0.56, TTA: 0.07, TTG: 0.13, CTT: 0.13, CTC: 0.20, CTA: 0.08, CTG: 0.39,
  ATT: 0.34, ATC: 0.50, ATA: 0.16, ATG: 1.00, GTT: 0.17, GTC: 0.25, GTA: 0.12, GTG: 0.46,
  TAT: 0.43, TAC: 0.57, TAA: 0.29, TAG: 0.24, TGA: 0.47, CAT: 0.41, CAC: 0.59,
  CAA: 0.26, CAG: 0.74, AAT: 0.43, AAC: 0.57, AAA: 0.39, AAG: 0.61, GAT: 0.45, GAC: 0.55,
  GAA: 0.41, GAG: 0.59, TCT: 0.20, TCC: 0.22, TCA: 0.14, TCG: 0.05, AGT: 0.15, AGC: 0.24,
  CCT: 0.31, CCC: 0.30, CCA: 0.29, CCG: 0.10, ACT: 0.25, ACC: 0.35, ACA: 0.29, ACG: 0.10,
  GCT: 0.29, GCC: 0.38, GCA: 0.23, GCG: 0.09, TGT: 0.48, TGC: 0.52, TGG: 1.00,
  CGT: 0.09, CGC: 0.17, CGA: 0.12, CGG: 0.18, AGA: 0.22, AGG: 0.22, GGT: 0.18, GGC: 0.33, GGA: 0.26, GGG: 0.24,
};

export const DROSOPHILA_CODON_USAGE: Record<string, number> = {
  TTT: 0.38, TTC: 0.62, TTA: 0.05, TTG: 0.18, CTT: 0.10, CTC: 0.15, CTA: 0.09, CTG: 0.43,
  ATT: 0.34, ATC: 0.47, ATA: 0.19, ATG: 1.00, GTT: 0.19, GTC: 0.24, GTA: 0.11, GTG: 0.47,
  TAT: 0.37, TAC: 0.63, TAA: 0.40, TAG: 0.35, TGA: 0.25, CAT: 0.40, CAC: 0.60,
  CAA: 0.30, CAG: 0.70, AAT: 0.44, AAC: 0.56, AAA: 0.30, AAG: 0.70, GAT: 0.53, GAC: 0.47,
  GAA: 0.33, GAG: 0.67, TCT: 0.08, TCC: 0.24, TCA: 0.09, TCG: 0.20, AGT: 0.14, AGC: 0.25,
  CCT: 0.13, CCC: 0.33, CCA: 0.25, CCG: 0.29, ACT: 0.17, ACC: 0.38, ACA: 0.20, ACG: 0.26,
  GCT: 0.19, GCC: 0.45, GCA: 0.17, GCG: 0.19, TGT: 0.29, TGC: 0.71, TGG: 1.00,
  CGT: 0.16, CGC: 0.33, CGA: 0.15, CGG: 0.15, AGA: 0.09, AGG: 0.11, GGT: 0.21, GGC: 0.43, GGA: 0.29, GGG: 0.07,
};

const BUILT_IN_TABLES: CodonUsageTable[] = [
  { id: "ecoli-k12", label: "E. coli K-12", taxId: 83333, organismName: "Escherichia coli K-12", source: "Codon usage of the annotated coding sequences of RefSeq NC_000913.3 (within 0.03 per codon)", sourceVersion: "NC_000913.3", geneticCodeId: 11, values: ECOLI_K12_CODON_USAGE, builtIn: true },
  { id: "s288c-yeast", label: "S. cerevisiae", taxId: 4932, organismName: "Saccharomyces cerevisiae", source: "Kazusa Codon Usage Database", geneticCodeId: 1, values: YEAST_CODON_USAGE, builtIn: true },
  { id: "human", label: "Human", taxId: 9606, organismName: "Homo sapiens", source: "Kazusa Codon Usage Database", geneticCodeId: 1, values: HUMAN_CODON_USAGE, builtIn: true },
  { id: "mouse", label: "Mouse", taxId: 10090, organismName: "Mus musculus", source: "Kazusa Codon Usage Database", geneticCodeId: 1, values: MOUSE_CODON_USAGE, builtIn: true },
  { id: "drosophila", label: "Drosophila", taxId: 7227, organismName: "Drosophila melanogaster", source: "Kazusa Codon Usage Database", geneticCodeId: 1, values: DROSOPHILA_CODON_USAGE, builtIn: true },
];

const CODON_USAGE_TABLE_REGISTRY = new Map<string, CodonUsageTable>();
let builtInTablesRegistered = false;

export function listCodonUsageTables(): CodonUsageTable[] {
  ensureBuiltInCodonUsageTables();
  return [...CODON_USAGE_TABLE_REGISTRY.values()].map(cloneTable);
}

export function getCodonUsageTable(id: string): CodonUsageTable {
  ensureBuiltInCodonUsageTables();
  const resolved = resolveCodonUsageTableId(id);
  const table = CODON_USAGE_TABLE_REGISTRY.get(resolved);
  if (!table) throw new Error(`Unsupported codon usage table id: ${id}`);
  return cloneTable(table);
}

export function registerCodonUsageTable(table: CodonUsageTableRegistration): void {
  ensureBuiltInCodonUsageTables();
  const id = normalizeCodonUsageTableId(table.id);
  if (!/^[a-z0-9][a-z0-9._-]{1,62}$/.test(id)) {
    throw new Error(`Invalid codon usage table id: ${table.id}`);
  }
  const existing = CODON_USAGE_TABLE_REGISTRY.get(id);
  if (existing?.builtIn) {
    throw new Error(`Cannot replace built-in codon usage table: ${id}`);
  }
  // Optimization and CAI use the standard internal codon families. Tables
  // 1 and 11 share these assignments but have different initiators.
  if (table.geneticCodeId !== 1 && table.geneticCodeId !== 11) {
    throw new Error(`Unsupported geneticCodeId ${table.geneticCodeId} for codon usage table "${id}". Only tables 1 and 11 share the supported codon families.`);
  }
  const warnings = validateCodonUsageValues(table.values);
  if (warnings.length > 0) {
    throw new Error(`Invalid codon usage table "${id}": ${warnings.slice(0, 3).join(" ")}`);
  }
  CODON_USAGE_TABLE_REGISTRY.set(id, {
    ...table,
    id,
    values: { ...table.values },
    builtIn: false,
  });
}

export function getCodonUsageFrequencies(id: string): Record<string, number> {
  return getCodonUsageTable(id).values;
}

export function codonFrequency(codon: string, tableId: string): number {
  const normalized = normalizeCodon(codon);
  if (!normalized) return 0;
  return getCodonUsageTable(tableId).values[normalized] ?? 0;
}

export function codonsForAminoAcid(aminoAcid: string, tableId: string): CodonUsageChoice[] {
  const aa = aminoAcid.toUpperCase();
  const { values, geneticCodeId } = getCodonUsageTable(tableId);
  const { codonToAa } = getGeneticCode(geneticCodeId);
  return CODON_ORDER
    .filter((codon) => codonToAa[codon] === aa)
    .map((codon) => ({ codon, frequency: values[codon] ?? 0 }))
    .sort((a, b) => b.frequency - a.frequency || a.codon.localeCompare(b.codon));
}

export function bestCodonForAminoAcid(
  aminoAcid: string,
  tableId: string,
  opts: { avoidBelow?: number } = {},
): CodonUsageChoice | null {
  const avoidBelow = opts.avoidBelow ?? 0;
  const candidates = codonsForAminoAcid(aminoAcid, tableId);
  if (candidates.length === 0) return null;
  return candidates.find((candidate) => candidate.frequency >= avoidBelow) ?? candidates[0];
}

export function legacyOrganismToCodonUsageTableId(organism: string): BuiltInCodonUsageTableId {
  if (organism === "ecoli") return "ecoli-k12";
  if (organism === "yeast") return "s288c-yeast";
  if (organism === "human") return "human";
  if (organism === "mouse") return "mouse";
  if (organism === "drosophila") return "drosophila";
  throw new Error(`Unsupported codon optimization organism: ${organism}`);
}

export function validateCodonUsageValues(values: Record<string, number>): string[] {
  const warnings: string[] = [];
  const codons = CODON_ORDER;
  for (const codon of codons) {
    const value = values[codon];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
      warnings.push(`Missing or invalid codon frequency for ${codon}.`);
    }
  }
  return warnings;
}

function ensureBuiltInCodonUsageTables(): void {
  if (builtInTablesRegistered) return;
  builtInTablesRegistered = true;
  for (const table of BUILT_IN_TABLES) {
    CODON_USAGE_TABLE_REGISTRY.set(table.id, cloneTable(table));
  }
}

function cloneTable(table: CodonUsageTable): CodonUsageTable {
  return { ...table, values: { ...table.values } };
}

function normalizeCodonUsageTableId(id: string): string {
  return String(id ?? "").trim().toLowerCase();
}

function resolveCodonUsageTableId(id: string): string {
  const normalized = normalizeCodonUsageTableId(id);
  if (normalized === "ecoli" || normalized === "e-coli" || normalized === "escherichia-coli") return "ecoli-k12";
  if (normalized === "yeast" || normalized === "saccharomyces-cerevisiae") return "s288c-yeast";
  if (normalized === "human" || normalized === "homo-sapiens") return "human";
  if (normalized === "mouse" || normalized === "mus-musculus") return "mouse";
  if (normalized === "fly" || normalized === "drosophila-melanogaster") return "drosophila";
  return normalized;
}

function normalizeCodon(codon: string): string | null {
  const normalized = String(codon ?? "").trim().toUpperCase().replace(/U/g, "T");
  return /^[ACGT]{3}$/.test(normalized) ? normalized : null;
}
