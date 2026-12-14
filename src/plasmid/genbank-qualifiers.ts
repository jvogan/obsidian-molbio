import { clippedCdsPartialEnds, featureSequence, unsupportedGenBankCdsQualifier } from "./bio";
import { getGeneticCode, isStartCodon, translateWithGeneticCode } from "./genetic-code";
import type { Feature, Plasmid } from "./types";
import { sha256HexFromString } from "../util/sha256";

export { unsupportedGenBankCdsQualifier };

import { genBankQualifiersFromNotes, qualifierFromLine, type GenBankQualifiers } from "./genbank-qualifier-notes";
export { genBankQualifiersFromNotes, type GenBankQualifier, type GenBankQualifiers } from "./genbank-qualifier-notes";

const CONTEXT_PREFIX = "[GenBank coding context: ";
export const GENBANK_UNVERIFIED_NOTICE = "Imported GenBank coding claim retained without independent verification.";
const CODING_KEYS = new Set(["translation", "protein_id", "codon_start", "transl_table", "transl_except", "exception", "ribosomal_slippage", "pseudo", "pseudogene", "codon"]);
const EXCEPTION_KEYS = new Set(["transl_except", "exception", "ribosomal_slippage", "codon"]);

/** Imported claim identity, NOT a validation certificate or a signed assertion.
 * Stored in notes so all existing YAML/clone paths carry it without a new schema.
 * Only the GenBank parser mints this binding; transforms must never re-anchor it.
 */
export interface GenBankCodingContext {
  version: 1;
  location: string;
  partial5: boolean;
  partial3: boolean;
  start: number;
  end: number;
  strand: number;
  length: number;
  topology: string;
  sequenceHash: string | null;
  qualifiersHash: string;
}

/** This reserved flat metadata marker is never user-visible annotation text.
 * Accept /note whitespace folding too; a supplied marker must not become an
 * import certificate merely because this feature needs no new binding.
 */
export function stripGenBankCodingContextNotes(notes: string | undefined): string | undefined {
  return notes?.replace(/\[(?:GenBank coding context|MolBio clipped CDS): [^\]\r\n]*\]/g, "")
    .split(/\r?\n/).filter((line) => !line.startsWith(CONTEXT_PREFIX) && !line.startsWith("[MolBio clipped CDS: "))
    .join("\n").trim() || undefined;
}

export function readGenBankCodingContext(feature: Feature): GenBankCodingContext | null {
  const lines = (feature.notes ?? "").split(/\r?\n/).filter((line) => line.startsWith(CONTEXT_PREFIX));
  if (lines.length !== 1 || !lines[0].endsWith("]")) return null;
  try {
    const c = JSON.parse(lines[0].slice(CONTEXT_PREFIX.length, -1));
    if (!c || c.version !== 1 || typeof c.location !== "string" || !c.location
      || typeof c.partial5 !== "boolean" || typeof c.partial3 !== "boolean"
      || ![c.start, c.end, c.length].every((n) => Number.isSafeInteger(n) && n > 0)
      || ![-1, 0, 1].includes(c.strand) || !["linear", "circular"].includes(c.topology)
      || !(c.sequenceHash === null || /^[a-f0-9]{64}$/.test(c.sequenceHash))
      || typeof c.qualifiersHash !== "string" || !/^[a-f0-9]{64}$/.test(c.qualifiersHash)) return null;
    return c as GenBankCodingContext;
  } catch { return null; }
}

function orientedSequenceHash(plasmid: Plasmid, feature: Feature): string | null {
  if (!plasmid.sequence || plasmid.sequence.length !== plasmid.length) return null;
  try {
    const sequence = featureSequence(plasmid, feature);
    return sequence ? sha256HexFromString(sequence.toUpperCase()) : null;
  } catch { return null; }
}

function codingQualifierHash(feature: Feature): string {
  const key = feature.notes?.match(/^\[GenBank feature key: ([^\]\r\n]+)\]$/m)?.[1] ?? feature.type;
  return sha256HexFromString(JSON.stringify([key.toUpperCase(), genBankQualifiersFromNotes(feature.notes)
    .map(([k, v, flag]) => [k.toLowerCase(), k.toLowerCase() === "translation" ? v.replace(/\s+/g, "").toUpperCase() : v, flag ?? null])
    .filter(([k]) => CODING_KEYS.has(k!))]));
}

/** Import boundary only. Discard any supplied /note binding and bind the actual
 * parsed location/qualifiers/DNA, not a marker copied from another document. */
export function captureGenBankCodingContext(
  plasmid: Plasmid, feature: Feature, location: string, partial5: boolean, partial3: boolean,
): Feature {
  const c: GenBankCodingContext = {
    version: 1, location, partial5, partial3, start: feature.start, end: feature.end,
    strand: feature.strand, length: plasmid.length, topology: plasmid.topology,
    sequenceHash: orientedSequenceHash(plasmid, feature), qualifiersHash: codingQualifierHash(feature),
  };
  const notes = (stripGenBankCodingContextNotes(feature.notes) ?? "").split(/\r?\n/);
  notes.push(`${CONTEXT_PREFIX}${JSON.stringify(c)}]`);
  return { ...feature, notes: notes.filter(Boolean).join("\n") };
}

function sameCoordinates(plasmid: Plasmid, feature: Feature, context: GenBankCodingContext): boolean {
  if (context.start !== feature.start || context.end !== feature.end || context.strand !== feature.strand
    || context.topology !== plasmid.topology) return false;
  // A feature that does not cross the origin keeps its absolute positions, and
  // any position inside it (/transl_except), when bases elsewhere are added or
  // removed. An origin-wrapping feature spans the molecule's end, so its
  // placement depends on the length.
  return feature.start <= feature.end || context.length === plasmid.length;
}

function orientedBases(plasmid: Plasmid, feature: Feature): string | null | undefined {
  if (!plasmid.sequence) return null;
  try {
    return featureSequence(plasmid, feature)?.toUpperCase() ?? null;
  } catch { return undefined; }
}

/**
 * Whether a write left a feature where it was, over the same bases. A legacy
 * /translation, /transl_except or /protein_id written before import binding
 * existed has nothing to be checked against, so writers check such an
 * unbound claim only when this returns false; an untouched one keeps its
 * notes byte-for-byte. Bound claims are always checked against their binding.
 * Type counts because only a CDS can carry a protein claim.
 */
export function genBankCodingPlacementUnchanged(
  previous: Plasmid, before: Feature, next: Plasmid, after: Feature,
): boolean {
  if (before.start !== after.start || before.end !== after.end || before.strand !== after.strand
    || before.type !== after.type || previous.topology !== next.topology) return false;
  if (before.start > before.end && previous.length !== next.length) return false;
  const old = orientedBases(previous, before);
  const now = orientedBases(next, after);
  return old !== undefined && now !== undefined && old === now;
}

/** True when a feature carries an import binding, valid or not. */
export function hasGenBankCodingContext(feature: Feature): boolean {
  return !!feature.notes?.includes(CONTEXT_PREFIX);
}

/** Even without a binding, an archived exception is evidence that an ordinary
 * protein claim on this feature needs reconciliation. */
export function genBankClaimRequiresRecheck(feature: Feature): boolean {
  const unsupported = unsupportedGenBankCdsQualifier(feature.notes);
  return hasGenBankCodingContext(feature)
    || !!unsupported?.malformed || !!unsupported?.archived;
}

/** Fuzzy flags are relative to the coding strand, not left/right on the map.
 * Intact rotation/RC preserves them; an internal SNP at unchanged boundaries
 * also preserves them. Unknown boundary edits must never invent completeness.
 */
export function genBankPartialEnds(plasmid: Plasmid, feature: Feature): { partial5: boolean; partial3: boolean; unknown: boolean } {
  const clipped = clippedCdsPartialEnds(plasmid, feature);
  if (clipped) return clipped;
  const c = readGenBankCodingContext(feature);
  if (!c) return { partial5: false, partial3: false, unknown: !!feature.notes?.includes(CONTEXT_PREFIX) };
  if (!c.partial5 && !c.partial3) return { partial5: false, partial3: false, unknown: false };
  const sameDna = c.sequenceHash !== null && c.sequenceHash === orientedSequenceHash(plasmid, feature);
  if (sameDna || sameCoordinates(plasmid, feature, c)) return { partial5: c.partial5, partial3: c.partial3, unknown: false };
  return { partial5: true, partial3: true, unknown: true };
}

/**
 * Imported /translation is a claim about the CURRENT CDS, not immutable
 * provenance. Recheck it at persistence/export boundaries, including after
 * operations that copy notes while clipping/remapping features. Never invent
 * a replacement protein when the retained claim cannot be verified.
 */
export function sanitizeRetainedGenBankTranslation(plasmid: Plasmid, feature: Feature): Feature {
  if (!feature.notes) return feature;
  // Qualifier keys are conventionally lowercase. Treat noncanonical case
  // variants as the same biological claim so they cannot bypass validation.
  const qualifiers: GenBankQualifiers = genBankQualifiersFromNotes(feature.notes)
    .map(([key, value, kind]) => [key.toLowerCase(), value, kind]);
  const context = readGenBankCodingContext(feature);
  const bound = !!context && sameCoordinates(plasmid, feature, context)
    && context.sequenceHash === orientedSequenceHash(plasmid, feature)
    && context.qualifiersHash === codingQualifierHash(feature);
  const partial = genBankPartialEnds(plasmid, feature);
  const hasTranslation = qualifiers.some(([key]) => key === "translation");
  const exceptional = qualifiers.some(([key]) => EXCEPTION_KEYS.has(key));
  const remove = new Map<string, string>();
  if (exceptional && !bound) for (const [key] of qualifiers) if (EXCEPTION_KEYS.has(key)) {
    remove.set(key, "the original imported coding/location context is missing or changed");
  }
  let unverified = exceptional && bound;
  // Older derivatives may have regenerated an ordinary protein after archiving
  // their exception. Reimporting that claim cannot certify the missing context.
  const unsupported = unsupportedGenBankCdsQualifier(feature.notes);
  if (unsupported?.archived || unsupported?.malformed) {
    if (hasTranslation) remove.set("translation", unsupported.malformed
      ? `malformed imported /${unsupported.key} leaves the coding interpretation unresolved`
      : `archived /${unsupported.key} leaves the current coding context unresolved`);
    remove.set("protein_id", "the current protein identity is no longer established");
  } else if (hasTranslation) {
    const verdict = translationInvalidReason(plasmid, feature, qualifiers, partial);
    // Only unsupported contexts may fall back to an unchanged import binding.
    // A proven mismatch, malformed qualifiers, or invalid complete-CDS shape
    // remains invalid even when it was present in the imported record.
    if (verdict && !(verdict.unsupported && bound)) remove.set("translation", verdict.reason);
    else if (verdict) unverified = true;
  }
  if (partial.unknown && hasTranslation) remove.set("translation", "the original partial CDS boundaries no longer match");
  if (remove.has("translation") || (!hasTranslation && qualifiers.some(([key]) => key === "protein_id") && !bound)) {
    remove.set("protein_id", "the current protein identity is no longer established");
  }
  // Keep the notice where it already is, so rechecking an unchanged claim
  // leaves its notes byte-for-byte.
  const keepUnverified = unverified && !remove.has("translation");
  const notes = feature.notes.split(/\r?\n/);
  const kept: string[] = [];
  for (const line of notes) {
    if (line === GENBANK_UNVERIFIED_NOTICE) {
      if (keepUnverified && !kept.includes(GENBANK_UNVERIFIED_NOTICE)) kept.push(line);
      continue;
    }
    const qualifier = qualifierFromLine(line);
    const reason = qualifier && remove.get(qualifier[0].toLowerCase());
    if (!qualifier || !reason) { kept.push(line); continue; }
    const archive = `[GenBank original qualifier: ${JSON.stringify(qualifier)}]`;
    if (!kept.includes(archive) && !notes.includes(archive)) kept.push(archive);
    const notice = `Retained GenBank /${qualifier[0].toLowerCase()} removed: ${reason}.`;
    if (!kept.includes(notice) && !notes.includes(notice)) kept.push(notice);
  }
  if (partial.unknown) {
    const notice = "GenBank original partialness cannot be mapped after a boundary/context change; both current ends are uncertain, not exact fuzzy boundaries.";
    if (!kept.includes(notice)) kept.push(notice);
    if (context) {
      const originalLocation = `[GenBank original location: ${JSON.stringify(context.location)}]`;
      if (!kept.includes(originalLocation)) kept.push(originalLocation);
    }
  }
  if (keepUnverified && !kept.includes(GENBANK_UNVERIFIED_NOTICE)) kept.push(GENBANK_UNVERIFIED_NOTICE);
  const nextNotes = kept.join("\n");
  return nextNotes === feature.notes ? feature : { ...feature, notes: nextNotes };
}

/** Whether a write must recheck this feature's coding claims: always for a
 * bound claim, and for an unbound legacy claim only if the feature moved or
 * its bases changed. */
export function genBankClaimNeedsCheck(
  previous: Plasmid, before: Feature | null | undefined, next: Plasmid, after: Feature,
): boolean {
  return genBankClaimRequiresRecheck(after) || !before
    || !genBankCodingPlacementUnchanged(previous, before, next, after);
}

/** For transforms that keep one output feature per input feature, in order
 * (rotation, whole reverse complement): check bound claims, and unbound legacy
 * claims only on features whose placement or bases changed. */
export function sanitizeChangedGenBankTranslations(previous: Plasmid, next: Plasmid): Plasmid {
  if (previous.features.length !== next.features.length) return sanitizeRetainedGenBankTranslations(next);
  const features = next.features.map((feature, index) =>
    genBankClaimNeedsCheck(previous, previous.features[index], next, feature)
      ? sanitizeRetainedGenBankTranslation(next, feature)
      : feature);
  return features.some((feature, index) => feature !== next.features[index])
    ? { ...next, features }
    : next;
}

export interface GenBankSanitizeOptions {
  /** Leave features without an import binding exactly as they are. A
   * whole-body save cannot tell which of those the caller changed: transforms
   * that move or rewrite bases reconcile the features they touch before they
   * hand the molecule over. Bound features check themselves against their
   * binding, so an untouched one is left alone either way. */
  keepUnboundFeatures?: boolean;
}

export function sanitizeRetainedGenBankTranslations(plasmid: Plasmid, options: GenBankSanitizeOptions = {}): Plasmid {
  const features = plasmid.features.map((feature) =>
    options.keepUnboundFeatures && !genBankClaimRequiresRecheck(feature)
      ? feature
      : sanitizeRetainedGenBankTranslation(plasmid, feature));
  return features.some((feature, index) => feature !== plasmid.features[index])
    ? { ...plasmid, features }
    : plasmid;
}

function translationInvalidReason(
  plasmid: Plasmid, feature: Feature, qualifiers: GenBankQualifiers,
  partial: { partial5: boolean; partial3: boolean; unknown: boolean },
): { reason: string; unsupported?: boolean } | null {
  const invalid = (reason: string) => ({ reason });
  const unsupported = (reason: string) => ({ reason, unsupported: true });
  for (const line of (feature.notes ?? "").split(/\r?\n/)) {
    if (/^\[GenBank qualifier:/.test(line) && /"(?:codon_start|transl_table|transl_except|exception|ribosomal_slippage|pseudo|pseudogene|codon)"/i.test(line)
      && !qualifierFromLine(line)) return invalid("malformed coding metadata");
  }
  const originalKey = feature.notes?.match(/^\[GenBank feature key: ([^\]\r\n]+)\]$/m)?.[1];
  if ((originalKey ?? feature.type).toUpperCase() !== "CDS") return invalid("the feature is not a CDS");
  if (feature.strand !== 1 && feature.strand !== -1) return invalid("the CDS strand is unspecified");
  if (partial.unknown) return invalid("the original partial CDS boundaries no longer match");
  if (!Number.isSafeInteger(feature.start) || !Number.isSafeInteger(feature.end)
    || feature.start < 1 || feature.end < 1 || feature.start > plasmid.length || feature.end > plasmid.length) {
    return invalid("the CDS coordinates are invalid");
  }
  const extra = feature as Feature & { multipart?: unknown; segments?: unknown; location?: unknown };
  if (extra.multipart === true || (Array.isArray(extra.segments) && extra.segments.length > 1)
    || (typeof extra.location === "string" && /\b(?:join|order)\s*\(/i.test(extra.location))
    || /\[GenBank (?:multipart )?location:/i.test(feature.notes ?? "")) {
    return unsupported("multipart coding metadata cannot be verified");
  }
  if (qualifiers.some(([key]) => ["pseudo", "pseudogene"].includes(key))) {
    return invalid("a pseudogene cannot carry a current translation claim");
  }
  for (const key of ["codon_start", "transl_table", "translation"]) {
    const values = qualifiers.filter(([candidate]) => candidate === key);
    if (values.length > 1 || values.some(([, , kind]) => kind === "flag")) return invalid(`ambiguous ${key} metadata`);
  }
  const rawStart = qualifiers.find(([key]) => key === "codon_start")?.[1] ?? "1";
  if (!/^[123]$/.test(rawStart)) return invalid("invalid codon_start metadata");
  const rawTable = qualifiers.find(([key]) => key === "transl_table")?.[1] ?? "1";
  if (!/^\d+$/.test(rawTable)) return invalid("invalid transl_table metadata");
  if (qualifiers.some(([key]) => EXCEPTION_KEYS.has(key))) return unsupported("exceptional coding metadata cannot be independently verified");
  if (!plasmid.sequence || plasmid.sequence.length !== plasmid.length) return unsupported("a complete sequence is unavailable");
  try {
    const sequence = featureSequence(plasmid, feature)?.toUpperCase();
    if (!sequence) return invalid("the CDS sequence is unavailable");
    const coding = sequence.slice(Number(rawStart) - 1);
    if (coding.length % 3 !== 0 && !partial.partial3) return invalid("a complete CDS has an incomplete terminal codon");
    if (!/^[ACGT]+$/.test(sequence)) return unsupported("the CDS bases cannot be resolved exactly");
    const code = getGeneticCode(Number(rawTable));
    let protein = translateWithGeneticCode(coding, { geneticCodeId: code.id });
    // INSDC codon_start is relative to the coding strand. Tables 1/2/4/11
    // define initiators separately from internal codons. Do not apply an
    // initiator override to a 5'-partial CDS with codon_start > 1.
    // https://www.ncbi.nlm.nih.gov/Taxonomy/Utils/wprintgc.cgi
    if (!partial.partial5 && rawStart === "1" && isStartCodon(coding.slice(0, 3), code.id)) protein = `M${protein.slice(1)}`;
    protein = protein.replace(/\*$/, "");
    const retained = qualifiers.find(([key]) => key === "translation")![1].replace(/\s+/g, "").toUpperCase().replace(/\*$/, "");
    if (!protein || protein.includes("*") || retained !== protein) {
      return invalid("it does not match the current CDS sequence, codon_start and transl_table");
    }
    return null;
  } catch {
    return unsupported("the genetic code or CDS sequence context is unsupported");
  }
}
