import type { Feature } from "./types";

/** GenBank qualifiers that say what a feature is or makes. */
const SEARCHABLE_QUALIFIERS = new Set([
  "gene", "gene_synonym", "product", "note", "label", "standard_name", "allele", "function", "bound_moiety",
]);

const QUALIFIER_LINE = /^\[GenBank qualifier: \["([A-Za-z_][A-Za-z0-9_]*)",/;

/**
 * Only established marker symbols imply a drug. TetR also names a repressor,
 * so stays out. Bare aph cannot distinguish kanamycin from hygromycin.
 */
const MARKER_ANTIBIOTICS: Readonly<Record<string, string>> = {
  ampr: "ampicillin resistance bla",
  kanr: "kanamycin resistance aph",
  cmr: "chloramphenicol resistance",
  camr: "chloramphenicol resistance",
  specr: "spectinomycin resistance",
  gentr: "gentamicin resistance",
  hygr: "hygromycin resistance",
  puror: "puromycin resistance",
  blastr: "blasticidin resistance",
  zeor: "zeocin resistance",
  neor: "neomycin/G418 resistance",
  bla: "ampicillin resistance",
  cat: "chloramphenicol resistance",
  aada: "spectinomycin/streptomycin resistance",
  aacc1: "gentamicin resistance",
  // Wohlleben et al., 1989 (aacC/aacC1, gentamicin acetyltransferase):
  // https://pubmed.ncbi.nlm.nih.gov/2549372/
  aacc: "gentamicin resistance",
  // Miller et al., 1989, tetracycline resistance (tet) gene:
  // https://pubmed.ncbi.nlm.nih.gov/2655531/
  tet: "tetracycline resistance",
  // FDA BNF 000163, footnote 3: NPTII is APH(3')-II.
  // https://www.fda.gov/media/131710/download
  nptii: "kanamycin/neomycin/G418 resistance aph(3')-II",
  "aph(3')-ii": "kanamycin/neomycin/G418 resistance nptII",
  neo: "kanamycin/neomycin/G418 resistance",
  hph: "hygromycin resistance",
  pac: "puromycin resistance",
  bsd: "blasticidin resistance",
  bsr: "blasticidin resistance",
  "sh ble": "zeocin resistance",
  "aph(3')": "kanamycin/neomycin resistance",
  "aph(4)": "hygromycin resistance",
  teta: "tetracycline resistance",
  // CDC AR Gene Glossary: tet(C), tetracycline resistance.
  // https://wwwn.cdc.gov/arisolatebank/GeneGlossary
  "tet(c)": "tetracycline resistance",
  ori: "",
  origin: "ori",
  aph: "",
};

/** Hyphens/underscores join a gene name; punctuation around it does not.
 * APH families include Roman-numbered isoforms and their letter subtypes. */
function markerPattern(symbol: string): RegExp {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const suffix = /^aph\((?:3'|4)\)$/.test(symbol) ? "(?:-(?:viii|vii|vi|iv|iii|ii|ix|v|i|x)[a-c]?)?"
    : /^aph\((?:3'|4)\)-[ivx]+$/.test(symbol) ? "[a-c]?"
    : "";
  return new RegExp(`(?:^|[^a-z0-9_-])${escaped}${suffix}(?![a-z0-9_-])`, "i");
}

const MARKER_PATTERNS = Object.entries(MARKER_ANTIBIOTICS).map(([symbol, drug]) =>
  ({ symbol, pattern: markerPattern(symbol), drug }));

/** Index only this feature's name, type and descriptive qualifiers/notes. */
export function featureSearchText(feature: Pick<Feature, "name" | "type" | "notes">): string {
  const name = feature.name ?? "";
  const parts = [name, feature.type];
  if (feature.notes) {
    for (const line of feature.notes.split(/\r?\n/)) {
      if (!line) continue;
      if (line.startsWith("[GenBank qualifier: ")) {
        const key = QUALIFIER_LINE.exec(line)?.[1];
        if (!key || !SEARCHABLE_QUALIFIERS.has(key)) continue;
        try {
          const parsed: unknown = JSON.parse(line.slice("[GenBank qualifier: ".length, -1));
          if (Array.isArray(parsed) && typeof parsed[1] === "string") parts.push(parsed[1]);
        } catch { /* Not a qualifier record; nothing to index. */ }
        continue;
      }
      if (line.startsWith("[GenBank coding context: ") || line.startsWith("auto-annotate") || line.startsWith("Variant: ")) continue;
      parts.push(line);
    }
  }
  const text = parts.join(" ");
  const symbols = text.replace(/[′’]/g, "'");
  // A product or note that names the drug resolves bare aph's ambiguity.
  const has = (symbol: string) => markerPattern(symbol).test(symbols);
  const aphContext = ["neo", "neor", "nptii"].some(has) ? "kanamycin/neomycin/G418 resistance"
    : ["kanamycin", "aph(3')", "aminoglycoside 3'-phosphotransferase"].some(has) ? "kanamycin resistance"
    : ["hygromycin", "aph(4)"].some(has) ? "hygromycin resistance" : undefined;
  return [symbols, ...MARKER_PATTERNS.filter(({ pattern }) => pattern.test(symbols))
    .map(({ symbol, drug }) => symbol === "aph" && aphContext ? aphContext : drug)].join(" ");
}

/** Marker gene queries match whole symbols; other text keeps partial search. */
export function featureSearchMatches(text: string, query: string): boolean {
  text = text.replace(/[′’]/g, "'").toLowerCase();
  query = query.replace(/[′’]/g, "'").toLowerCase();
  const gene = Object.hasOwn(MARKER_ANTIBIOTICS, query) || /^aph\((?:3'|4)\)-[ivx]+[a-z]?$/.test(query);
  return gene ? markerPattern(query).test(text) : text.includes(query);
}
