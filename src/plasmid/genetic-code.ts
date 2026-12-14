/**
 * genetic-code.ts - Small local registry of NCBI genetic codes used by MolBio.
 *
 * The registry is intentionally static: no runtime network dependency and no
 * hidden provider state. Callers default to NCBI transl_table=1.
 */

export type GeneticCodeId = 1 | 2 | 4 | 11;
export type GeneticCodeAlias = "standard" | "ncbi-1" | "ncbi-2" | "ncbi-4" | "ncbi-11";
export type GeneticCodeLookup = GeneticCodeId | number | string | undefined;
export const DEFAULT_SDM_GENETIC_CODE_ID: GeneticCodeId = 11;

export interface GeneticCode {
  id: GeneticCodeId;
  ncbiId: GeneticCodeId;
  name: string;
  codonToAa: Record<string, string>;
  startCodons: string[];
  stopCodons: string[];
  aliases: string[];
}

export interface GeneticTranslateOptions {
  frame?: 0 | 1 | 2;
  stopAtStop?: boolean;
  includeStop?: boolean;
  geneticCodeId?: GeneticCodeLookup;
}

export const CODON_ORDER: readonly string[] = /* @__PURE__ */ (() => {
  const bases = ["A", "C", "G", "T"];
  const codons: string[] = [];
  for (const a of bases) for (const b of bases) for (const c of bases) codons.push(`${a}${b}${c}`);
  return codons;
})();

export const STANDARD_GENETIC_CODE: Record<string, string> = {
  TTT: "F", TTC: "F", TTA: "L", TTG: "L",
  CTT: "L", CTC: "L", CTA: "L", CTG: "L",
  ATT: "I", ATC: "I", ATA: "I", ATG: "M",
  GTT: "V", GTC: "V", GTA: "V", GTG: "V",
  TCT: "S", TCC: "S", TCA: "S", TCG: "S",
  CCT: "P", CCC: "P", CCA: "P", CCG: "P",
  ACT: "T", ACC: "T", ACA: "T", ACG: "T",
  GCT: "A", GCC: "A", GCA: "A", GCG: "A",
  TAT: "Y", TAC: "Y", TAA: "*", TAG: "*",
  CAT: "H", CAC: "H", CAA: "Q", CAG: "Q",
  AAT: "N", AAC: "N", AAA: "K", AAG: "K",
  GAT: "D", GAC: "D", GAA: "E", GAG: "E",
  TGT: "C", TGC: "C", TGA: "*", TGG: "W",
  CGT: "R", CGC: "R", CGA: "R", CGG: "R",
  AGT: "S", AGC: "S", AGA: "R", AGG: "R",
  GGT: "G", GGC: "G", GGA: "G", GGG: "G",
};

function codeWith(overrides: Record<string, string>): Record<string, string> {
  return { ...STANDARD_GENETIC_CODE, ...overrides };
}

const GENETIC_CODES: Record<GeneticCodeId, GeneticCode> = {
	  // Initiators follow NCBI Genetic Codes, tables 1, 2, 4, and 11:
	  // https://www.ncbi.nlm.nih.gov/Taxonomy/Utils/wprintgc.cgi
	  1: {
	    id: 1,
	    ncbiId: 1,
	    name: "Standard",
	    // Keep the internal registry independent from the exported convenience
	    // table so an accidental external mutation cannot alter translations.
	    codonToAa: { ...STANDARD_GENETIC_CODE },
	    startCodons: ["TTG", "CTG", "ATG"],
	    stopCodons: ["TAA", "TAG", "TGA"],
	    aliases: ["standard", "ncbi-1"],
	  },
	  2: {
	    id: 2,
	    ncbiId: 2,
	    name: "Vertebrate Mitochondrial",
	    codonToAa: codeWith({ ATA: "M", TGA: "W", AGA: "*", AGG: "*" }),
	    startCodons: ["ATT", "ATC", "ATA", "ATG", "GTG"],
	    stopCodons: ["TAA", "TAG", "AGA", "AGG"],
	    aliases: ["ncbi-2", "vertebrate-mitochondrial"],
	  },
	  4: {
	    id: 4,
	    ncbiId: 4,
	    name: "Mold, Protozoan, Coelenterate Mitochondrial and Mycoplasma/Spiroplasma",
	    codonToAa: codeWith({ TGA: "W" }),
	    startCodons: ["TTA", "TTG", "CTG", "ATT", "ATC", "ATA", "ATG", "GTG"],
	    stopCodons: ["TAA", "TAG"],
	    aliases: ["ncbi-4", "mold-mitochondrial", "mycoplasma"],
	  },
	  11: {
	    id: 11,
	    ncbiId: 11,
	    name: "Bacterial, Archaeal and Plant Plastid",
	    codonToAa: { ...STANDARD_GENETIC_CODE },
	    startCodons: ["TTG", "CTG", "ATT", "ATC", "ATA", "ATG", "GTG"],
	    stopCodons: ["TAA", "TAG", "TGA"],
	    aliases: ["ncbi-11", "bacterial", "archaeal", "plant-plastid"],
	  },
	};

export function listGeneticCodes(): GeneticCode[] {
  return Object.values(GENETIC_CODES).map((code) => ({
    ...code,
	    codonToAa: { ...code.codonToAa },
	    startCodons: [...code.startCodons],
	    stopCodons: [...code.stopCodons],
	    aliases: [...code.aliases],
	  }));
	}

export function getGeneticCode(id: GeneticCodeLookup): GeneticCode {
  const code = getGeneticCodeInternal(id);
  // The registry is process-global scientific state. Never expose its mutable
  // maps/arrays directly to callers.
  return {
    ...code,
    codonToAa: { ...code.codonToAa },
    startCodons: [...code.startCodons],
    stopCodons: [...code.stopCodons],
    aliases: [...code.aliases],
  };
}

function getGeneticCodeInternal(id: GeneticCodeLookup): GeneticCode {
  const resolved = resolveGeneticCodeId(id);
  const code = GENETIC_CODES[resolved];
  if (!code) throw new Error(`Unsupported genetic code id: ${String(id)}`);
  return code;
}

export function translateWithGeneticCode(seq: string, opts: GeneticTranslateOptions = {}): string {
  if (typeof seq !== "string") throw new TypeError("Translation sequence must be a string.");
  if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
    throw new TypeError("Translation options must be an object.");
  }
  const frame = opts.frame ?? 0;
  if (frame !== 0 && frame !== 1 && frame !== 2) {
    throw new RangeError("Translation frame must be 0, 1, or 2.");
  }
  if (opts.stopAtStop !== undefined && typeof opts.stopAtStop !== "boolean") {
    throw new TypeError("stopAtStop must be a boolean.");
  }
  if (opts.includeStop !== undefined && typeof opts.includeStop !== "boolean") {
    throw new TypeError("includeStop must be a boolean.");
  }
  const stopAtStop = opts.stopAtStop ?? false;
  const includeStop = opts.includeStop ?? false;
  const code = getGeneticCodeInternal(opts.geneticCodeId).codonToAa;
  const upper = seq.toUpperCase().replace(/\s+/gu, "").replace(/U/g, "T");
  let out = "";
  for (let i = frame; i + 3 <= upper.length; i += 3) {
    const aa = code[upper.slice(i, i + 3)] ?? "X";
    if (aa === "*" && stopAtStop) {
      if (includeStop) out += aa;
      return out;
    }
    out += aa;
  }
  return out;
}

export function translateCodon(codon: string, id?: GeneticCodeLookup): string {
  const normalized = normalizeCodon(codon);
  if (!normalized) return "X";
  return getGeneticCodeInternal(id).codonToAa[normalized] ?? "X";
}

/** The first codon of a complete CDS encodes initiator Met in its genetic table. */
export function translateCdsCodon(
  codon: string,
  residue: number,
  id?: GeneticCodeLookup,
  codonStart = 1,
): string {
  const normalized = normalizeCodon(codon);
  if (residue === 1 && codonStart === 1 && normalized && isStartCodon(normalized, id)) return "M";
  return translateCodon(codon, id);
}

export function isStopCodon(codon: string, id?: GeneticCodeLookup): boolean {
  const normalized = normalizeCodon(codon);
  return !!normalized && getGeneticCodeInternal(id).stopCodons.includes(normalized);
}

export function isStartCodon(codon: string, id?: GeneticCodeLookup): boolean {
  const normalized = normalizeCodon(codon);
  return !!normalized && getGeneticCodeInternal(id).startCodons.includes(normalized);
}

export function synonymousCodons(aminoAcid: string, id?: GeneticCodeLookup): string[] {
  const aa = aminoAcid.toUpperCase();
  const code = getGeneticCodeInternal(id);
  return CODON_ORDER.filter((codon) => code.codonToAa[codon] === aa);
}

function resolveGeneticCodeId(id: GeneticCodeLookup): GeneticCodeId {
  if (id === undefined || id === null || id === "" || id === "standard") return 1;
  if (typeof id === "number") return id as GeneticCodeId;
  const raw = String(id).trim().toLowerCase();
  const numeric = Number(raw.replace(/^ncbi-/, ""));
  if (Number.isInteger(numeric)) return numeric as GeneticCodeId;
  for (const code of Object.values(GENETIC_CODES)) {
    if (code.aliases.includes(raw)) return code.id;
  }
  throw new Error(`Unsupported genetic code id: ${String(id)}`);
}

function normalizeCodon(codon: string): string | null {
  const normalized = String(codon ?? "").trim().toUpperCase().replace(/U/g, "T");
  return /^[ACGT]{3}$/.test(normalized) ? normalized : null;
}
