/**
 * feature-types.ts - Shared canonical feature-type registry.
 *
 * The parser preserves user/importer feature strings. This registry only
 * classifies them for color, filtering, and future annotation schemas.
 */

export const CANONICAL_FEATURE_TYPES = [
  "CDS",
  "promoter",
  "terminator",
  "RBS",
  "rep_origin",
  "primer_bind",
  "protein_bind",
  "misc_feature",
  "source",
  "gene",
  "regulatory",
  "polyA_signal",
  "enhancer",
  "mRNA",
  "tRNA",
  "rRNA",
  "ncRNA",
  "misc_RNA",
  "mobile_element",
  "repeat_region",
  "sig_peptide",
  "mat_peptide",
  "transit_peptide",
  "LTR",
] as const;

export type FeatureType = typeof CANONICAL_FEATURE_TYPES[number];

const CANONICAL_SET = new Set<string>(CANONICAL_FEATURE_TYPES);

const TYPE_ALIASES: Record<string, FeatureType> = {
  origin: "rep_origin",
  ori: "rep_origin",
  rep: "rep_origin",
  prom: "promoter",
  term: "terminator",
  cds: "CDS",
  rbs: "RBS",
  primer: "primer_bind",
  protein: "protein_bind",
  misc: "misc_feature",
  feature: "misc_feature",
  polya: "polyA_signal",
  poly_a: "polyA_signal",
  "poly-a": "polyA_signal",
  mrna: "mRNA",
  transcript: "mRNA",
  trna: "tRNA",
  rrna: "rRNA",
  ncrna: "ncRNA",
  "misc-rna": "misc_RNA",
  ltr: "LTR",
  repeat: "repeat_region",
  mobile: "mobile_element",
};

const COLOR_FAMILIES: Record<FeatureType, FeatureType> = {
  CDS: "CDS",
  promoter: "promoter",
  terminator: "terminator",
  RBS: "RBS",
  rep_origin: "rep_origin",
  primer_bind: "primer_bind",
  protein_bind: "protein_bind",
  misc_feature: "misc_feature",
  source: "source",
  gene: "gene",
  regulatory: "regulatory",
  polyA_signal: "polyA_signal",
  enhancer: "enhancer",
  mRNA: "gene",
  tRNA: "gene",
  rRNA: "gene",
  ncRNA: "gene",
  misc_RNA: "gene",
  mobile_element: "regulatory",
  repeat_region: "regulatory",
  sig_peptide: "CDS",
  mat_peptide: "CDS",
  transit_peptide: "CDS",
  LTR: "regulatory",
};

const FEATURE_TYPE_LABELS: Readonly<Record<FeatureType, string>> = {
  CDS: "CDS",
  promoter: "Promoter",
  terminator: "Terminator",
  RBS: "RBS",
  rep_origin: "Replication origin",
  primer_bind: "Primer binding site",
  protein_bind: "Protein binding site",
  misc_feature: "Misc feature",
  source: "Source",
  gene: "Gene",
  regulatory: "Regulatory",
  polyA_signal: "Poly(A) signal",
  enhancer: "Enhancer",
  mRNA: "mRNA",
  tRNA: "tRNA",
  rRNA: "rRNA",
  ncRNA: "ncRNA",
  misc_RNA: "Misc RNA",
  mobile_element: "Mobile element",
  repeat_region: "Repeat region",
  sig_peptide: "Signal peptide",
  mat_peptide: "Mature peptide",
  transit_peptide: "Transit peptide",
  LTR: "LTR",
};

export function isCanonicalFeatureType(value: string): value is FeatureType {
  return CANONICAL_SET.has(value);
}

export function canonicalFeatureType(rawType: string): FeatureType | "misc_feature" {
  if (!rawType) return "misc_feature";
  if (isCanonicalFeatureType(rawType)) return rawType;
  const trimmed = rawType.trim();
  for (const known of CANONICAL_FEATURE_TYPES) {
    if (known.toLowerCase() === trimmed.toLowerCase()) return known;
  }
  return TYPE_ALIASES[trimmed.toLowerCase()] ?? "misc_feature";
}

export function featureColorFamily(rawType: string): FeatureType {
  return COLOR_FAMILIES[canonicalFeatureType(rawType)] ?? "misc_feature";
}

/**
 * Format a stored feature-type token for user-facing UI without changing the
 * raw value used by parsers, filters, serialization, or renderer datasets.
 */
export function formatFeatureTypeLabel(rawType: string | null | undefined): string {
  const trimmed = rawType?.trim() || "misc_feature";
  if (isCanonicalFeatureType(trimmed)) return FEATURE_TYPE_LABELS[trimmed];

  const canonicalCase = CANONICAL_FEATURE_TYPES.find(
    (candidate) => candidate.toLowerCase() === trimmed.toLowerCase(),
  );
  if (canonicalCase) return FEATURE_TYPE_LABELS[canonicalCase];

  const words = trimmed.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (!words) return FEATURE_TYPE_LABELS.misc_feature;
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}
