import type { MultipartCollection, MultipartFeature, Plasmid } from "./types";
import { sha256HexFromString } from "../util/sha256";
import { reverseComplement, translateCds, translate, type FeatureTranslation } from "./bio";
import { getGeneticCode } from "./genetic-code";
import { readCdsFrameQualifiers } from "./genbank-qualifier-notes";
import { plasmidFeatureCount } from "./display-features";
import { emitFasta } from "./fasta-export";

const inactiveReason = "Multipart annotations are inactive because their DNA, topology or annotation binding changed; export the original or delete the multipart: line from the plasmid block (the original stays in the archive).";
export { MULTIPART_TRANSFORM_REFUSAL, assertNoMultipartTransform } from "./multipart-guard";

// Retain recently used genomes and annotation payloads so switching notes
// does not rehash unchanged DNA or multipart bindings, while still detecting
// any in-place mutation of feature coordinates or metadata.
const DNA_HASH_CACHE_MAX = 32;
const ANNOTATION_HASH_CACHE_MAX = 32;
const dnaHashes = new Map<string, string>();
const annotationHashes = new Map<string, string>();
function dnaHash(sequence: string): string {
  const hash = dnaHashes.get(sequence) ?? sha256HexFromString(sequence);
  dnaHashes.delete(sequence);
  dnaHashes.set(sequence, hash);
  if (dnaHashes.size > DNA_HASH_CACHE_MAX) dnaHashes.delete(dnaHashes.keys().next().value!);
  return hash;
}
function annotationHash(features: readonly MultipartFeature[]): string {
  const text = JSON.stringify(features.map(f => [f.id, f.name, f.key, f.strand, f.parts, f.qualifiers, ...(f.partStrands ? [f.partStrands] : [])]));
  const hash = annotationHashes.get(text) ?? sha256HexFromString(text);
  annotationHashes.delete(text);
  annotationHashes.set(text, hash);
  if (annotationHashes.size > ANNOTATION_HASH_CACHE_MAX) annotationHashes.delete(annotationHashes.keys().next().value!);
  return hash;
}
export function bindMultipart(plasmid: Plasmid, features: MultipartFeature[]): MultipartCollection {
  return { version: 1, binding: { dnaSha256: dnaHash(plasmid.sequence ?? ""), topology: plasmid.topology,
    annotationsSha256: annotationHash(features) }, features, status: plasmid.sequence ? "active" : "inactive",
    ...(!plasmid.sequence ? { explanation: inactiveReason } : {}) };
}
export function multipartBindingMatches(p: Plasmid): boolean {
  const m = p.multipart;
  return !!m && !!p.sequence && p.sequence.length === p.length && m.binding.topology === p.topology
    && m.binding.dnaSha256 === dnaHash(p.sequence) && m.binding.annotationsSha256 === annotationHash(m.features);
}
export function activeMultipartFeatures(p: Plasmid): readonly MultipartFeature[] {
  return p.multipart?.status === "active" ? p.multipart.features : [];
}
/** Check overlap without changing the biological join order. */
export function multipartPartsOverlap(parts: readonly (readonly [number, number])[]): boolean {
  const sorted = [...parts].sort((a, b) => a[0] - b[0]);
  return sorted.some((part, i) => i > 0 && part[0] <= sorted[i - 1][1]);
}
/** Strict bounded persisted extension. A stale but structurally valid record stays visible and inactive. */
export function parseMultipart(raw: unknown, p: Plasmid): MultipartCollection {
  const fail = (): never => { throw new Error("Invalid multipart annotations; use exact local non-overlapping parts in join order and a version 1 binding."); };
  const mapping = (v: any) => v && typeof v === "object" && !Array.isArray(v);
  const keys = (v: any, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
  const m = raw as any;
  if (!mapping(m) || !keys(m, ["version", "binding", "features"]) || m.version !== 1 || !mapping(m.binding)
    || !keys(m.binding, ["dnaSha256", "topology", "annotationsSha256"])
    || !["circular", "linear"].includes(m.binding.topology)
    || !/^[a-f0-9]{64}$/.test(m.binding.dnaSha256) || !/^[a-f0-9]{64}$/.test(m.binding.annotationsSha256)
    || !Array.isArray(m.features) || m.features.length > 10000) fail();
  const ids = new Set(p.features.map(f => f.id).filter(Boolean));
  let partCount = 0, qualifierCount = 0, chars = 0;
  for (const f of m.features) {
    if (!mapping(f) || !keys(f, ["id", "name", "key", "strand", "parts", "partStrands", "qualifiers"])
      || typeof f.id !== "string" || !/^mbj_[A-Za-z0-9_-]{1,100}$/.test(f.id)
      || typeof f.name !== "string" || !f.name || typeof f.key !== "string" || !/^[A-Za-z0-9_'-]+$/.test(f.key)
      || ![1, -1].includes(f.strand) || !Array.isArray(f.parts) || f.parts.length < 2 || f.parts.length > 1000
      || !Array.isArray(f.qualifiers)) fail();
    if (ids.has(f.id)) throw new Error(`Feature id "${f.id}" is shared by ordinary or multipart annotations; give each annotation a unique id.`);
    ids.add(f.id); chars += f.name.length;
    if (f.partStrands !== undefined && (!Array.isArray(f.partStrands)
      || f.partStrands.length !== f.parts.length || !f.partStrands.every((v: unknown) => v === 1 || v === -1))) fail();
    for (const part of f.parts) {
      if (!Array.isArray(part) || part.length !== 2 || !part.every(Number.isSafeInteger)
        || part[0] < 1 || part[1] < part[0] || part[1] > p.length) fail();
      partCount++;
    }
    // Join order is biological information; validate bounds and overlap without sorting it away.
    if (multipartPartsOverlap(f.parts)) fail();
    for (const q of f.qualifiers) {
      if (!Array.isArray(q) || (q.length !== 2 && q.length !== 3) || typeof q[0] !== "string"
        || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(q[0]) || typeof q[1] !== "string" || (q.length === 3 && (q[2] !== "flag" || q[1] !== ""))) fail();
      chars += q[0].length + q[1].length; qualifierCount++;
    }
    if (partCount > 50000 || qualifierCount > 100000 || chars > 2000000) fail();
  }
  const result: MultipartCollection = { version: 1, binding: { ...m.binding }, features: m.features, status: "inactive" };
  if (multipartBindingMatches({ ...p, multipart: result })) result.status = "active";
  else result.explanation = inactiveReason;
  return result;
}
export function persistedMultipart(m: MultipartCollection): object {
  return { version: m.version, binding: m.binding, features: m.features };
}
export function multipartSequence(p: Plasmid, feature: MultipartFeature, options?: { bindingVerified?: boolean }): string {
  if ((!options?.bindingVerified && !multipartBindingMatches(p)) || !p.multipart?.features.some(f => f === feature)) throw new Error(inactiveReason);
  const joined = feature.parts.map(([a, b], i) => {
    const part = p.sequence!.slice(a - 1, b);
    return feature.partStrands?.[i] === -1 ? reverseComplement(part) : part;
  }).join("");
  return feature.strand === -1 ? reverseComplement(joined) : joined;
}
export function multipartFasta(p: Plasmid, f: MultipartFeature): string {
  return emitFasta(f.name, multipartSequence(p, f), "spliced multipart annotation");
}
export function translateMultipartFeature(
  p: Plasmid,
  f: MultipartFeature,
  options?: { bindingVerified?: boolean },
): FeatureTranslation {
  try {
    const sequence = multipartSequence(p, f, options);
    const cds = f.key.toLowerCase() === "cds";
    const values = cds ? readCdsFrameQualifiers(f.qualifiers) : new Map<string, string>();
    for (const [raw, value] of f.qualifiers) {
      const key = raw.toLowerCase();
      if (cds && key === "molbio_malformed_qualifier") {
        throw new Error(`Malformed imported /${value || "unknown"} qualifier; export the original for this annotation.`);
      }
      if (cds && ["exception", "transl_except", "pseudo", "pseudogene", "ribosomal_slippage", "codon"].includes(key)) throw new Error(`Unsupported /${key}; export the original for this annotation.`);
      if (key !== "translation" && (cds || !["codon_start", "transl_table"].includes(key))) continue;
      if (values.has(key)) throw new Error(`${values.get(key) === value ? "Duplicate" : "Conflicting"} /${key} values.`);
      values.set(key, value);
    }
    const codonStart = cds ? Number(values.get("codon_start") ?? 1) as 1 | 2 | 3 : 1;
    const table = getGeneticCode(cds ? values.get("transl_table") : undefined);
    if (cds && !/^[ACGT]+$/.test(sequence)) throw new Error("The spliced CDS contains unresolved bases; export the original to review it.");
    if (cds && (sequence.length - codonStart + 1) % 3 !== 0) throw new Error("The spliced CDS has an incomplete terminal codon; export the original to review it.");
    const protein = cds ? translateCds(sequence, { codonStart, translTable: table.ncbiId, includeTerminalStop: true }) : translate(sequence);
    if (cds && values.has("translation")) {
      const claimedRaw = values.get("translation")!.replace(/\s/g, "").toUpperCase();
      const claimsTrailingStop = claimedRaw.endsWith("*");
      if ((claimsTrailingStop && !protein.endsWith("*"))
        || protein.replace(/\*$/, "") !== claimedRaw.replace(/\*$/, "")) {
        throw new Error("The retained /translation does not match the spliced DNA; export the original to review it.");
      }
    }
    return { ok: true, mode: cds ? "cds" : "plain", sequence, protein, rules: `Spliced ${f.parts.length} parts, codon_start ${codonStart}, transl_table ${table.ncbiId}`,
      appliedRules: { codonStart, translTable: table.ncbiId, initiatorRule: cds ? "table-start-codon-at-complete-start" : "plain-first-codon", initiatorApplied: cds && codonStart === 1 && table.startCodons.includes(sequence.slice(0, 3)), partial5: false, partial3: false, includeTerminalStop: true } };
  } catch (e) { return { ok: false, reason: "invalid-cds", message: e instanceof Error ? e.message : String(e) }; }
}

/** Multipart records remain a separate read-only API collection. */
export function multipartCounts(p: Plasmid): { multipartStatus: "absent" | "active" | "inactive"; multipartCount: number; multipartPartCount: number; annotationCount: number; multipartExplanation?: string } {
  const m = p.multipart, active = activeMultipartFeatures(p);
  return { multipartStatus: m?.status ?? "absent", multipartCount: m?.features.length ?? 0,
    multipartPartCount: active.reduce((n, f) => n + f.parts.length, 0), annotationCount: plasmidFeatureCount(p) + active.length,
    ...(m?.explanation ? { multipartExplanation: m.explanation } : {}) };
}
export function isMultipartMutationPayload(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const b = value as Record<string, unknown>;
  return "multipart" in b || "parts" in b || (typeof b.id === "string" && b.id.startsWith("mbj_"))
    || (typeof b.featureId === "string" && b.featureId.startsWith("mbj_"))
    || (Array.isArray(b.features) && b.features.some(isMultipartMutationPayload));
}
