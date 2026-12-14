import { extractRange, reverseComplement } from "./bio";
import { buildModelSequenceCodingContext, type ModelSequenceCodingContext, type ModelSequenceRange } from "./model-sequence-context";
import { genBankPartialEnds } from "./genbank-qualifiers";
import {
  parsePrositePattern,
  scanPrositePattern,
  type PrositePatternMatch,
} from "./prosite-pattern";
import type { SequenceEditRequest } from "./sequence-edit";
import type { Feature, Plasmid } from "./types";

export type MotifConstraintKind = "protein-prosite" | "dna-iupac" | "dna-prosite-like";
export type MotifConstraintMode = "require" | "preserve" | "avoid";
export type MotifConstraintScope =
  | "selection"
  | "whole-plasmid"
  | "coding-feature"
  | "selected-codons"
  | "protein-window";
export type MotifConstraintStrand = "top" | "bottom" | "both";
export type MotifConstraintSeverity = "error" | "warning";

export interface MotifConstraint {
  id?: string;
  label?: string;
  kind: MotifConstraintKind;
  pattern: string;
  mode: MotifConstraintMode;
  scope?: MotifConstraintScope;
  strand?: MotifConstraintStrand;
  severity?: MotifConstraintSeverity;
}

export interface MotifConstraintHit {
  start: number;
  end: number;
  match: string;
  strand?: MotifConstraintStrand;
}

export interface MotifConstraintEvaluation {
  constraint: MotifConstraint;
  ok: boolean;
  severity: MotifConstraintSeverity;
  message: string;
  sourceMatchCount: number;
  candidateMatchCount: number;
  sourceScope: string;
  candidateScope: string;
  sourceMatches: MotifConstraintHit[];
  candidateMatches: MotifConstraintHit[];
}

export interface MotifConstraintEvaluationInput {
  sourcePlasmid: Plasmid;
  candidatePlasmid: Plasmid;
  constraints: MotifConstraint[];
  request?: SequenceEditRequest | null;
  targetRange?: ModelSequenceRange | null;
  /** Stable identity of the selected CDS, retained across source and candidate. */
  featureId?: string | null;
  postSelection?: { absStart: number; absEnd: number; anchor: number } | null;
}

export type MotifConstraintParseResult =
  | { ok: true; constraints: MotifConstraint[] }
  | { ok: false; errors: string[] };

interface DnaMotifPattern {
  source: string;
  regexBody: string;
  regexSource: string;
  anchoredStart: boolean;
  anchoredEnd: boolean;
  minWidth: number;
  maxWidth: number;
}

interface ScopeSequence {
  sequence: string;
  label: string;
  circular?: boolean;
}

const DNA_CODE_ALLOWED: Record<string, string[]> = {
  A: ["A"],
  C: ["C"],
  G: ["G"],
  T: ["T"],
  U: ["T"],
  N: ["A", "C", "G", "T"],
  R: ["A", "G"],
  Y: ["C", "T"],
  W: ["A", "T"],
  S: ["C", "G"],
  K: ["G", "T"],
  M: ["A", "C"],
  B: ["C", "G", "T"],
  D: ["A", "G", "T"],
  H: ["A", "C", "T"],
  V: ["A", "C", "G"],
};
const DNA_ALPHABET = ["A", "C", "G", "T"] as const;
const MAX_DNA_REPEAT_WIDTH = 10000;

export function parseMotifConstraints(raw: unknown): MotifConstraintParseResult {
  if (raw == null) return { ok: true, constraints: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, errors: ["motifConstraints must be an array when provided."] };
  }
  const errors: string[] = [];
  const constraints: MotifConstraint[] = [];
  raw.forEach((entry, index) => {
    const parsed = parseMotifConstraint(entry, `motifConstraints[${index}]`, errors);
    if (parsed) constraints.push(parsed);
  });
  return errors.length > 0 ? { ok: false, errors } : { ok: true, constraints };
}

export function evaluateMotifConstraints(
  input: MotifConstraintEvaluationInput,
): MotifConstraintEvaluation[] {
  return input.constraints.map((constraint) => evaluateMotifConstraint(input, constraint));
}

export function motifConstraintFailures(results: MotifConstraintEvaluation[]): MotifConstraintEvaluation[] {
  return results.filter((result) => !result.ok && result.severity === "error");
}

export function summarizeMotifConstraint(result: MotifConstraintEvaluation): string {
  const label = motifConstraintDisplayName(result.constraint);
  const status = result.ok ? "ok" : result.severity === "warning" ? "warning" : "blocked";
  return `${label}: ${status}; ${result.message}`;
}

export function motifConstraintDisplayName(constraint: MotifConstraint): string {
  return constraint.label?.trim()
    || constraint.id?.trim()
    || `${constraint.kind} ${constraint.mode} ${constraint.pattern}`;
}

function parseMotifConstraint(
  raw: unknown,
  label: string,
  errors: string[],
): MotifConstraint | null {
  if (!isRecord(raw)) {
    errors.push(`${label} must be an object.`);
    return null;
  }
  const kind = parseConstraintKind(raw.kind ?? raw.type);
  if (!kind) errors.push(`${label}.kind must be protein-prosite, dna-iupac, or dna-prosite-like.`);
  const mode = parseConstraintMode(raw.mode ?? raw.action);
  if (!mode) errors.push(`${label}.mode must be require, preserve, or avoid.`);
  const pattern = typeof raw.pattern === "string" && raw.pattern.trim() ? raw.pattern.trim() : null;
  if (!pattern) errors.push(`${label}.pattern must be a non-empty string.`);
  const scope = raw.scope == null ? undefined : parseConstraintScope(raw.scope);
  if (raw.scope != null && !scope) {
    errors.push(`${label}.scope must be selection, whole-plasmid, coding-feature, selected-codons, or protein-window.`);
  }
  const strand = raw.strand == null ? undefined : parseConstraintStrand(raw.strand);
  if (raw.strand != null && !strand) errors.push(`${label}.strand must be top, bottom, or both.`);
  const severity = raw.severity == null ? undefined : parseConstraintSeverity(raw.severity);
  if (raw.severity != null && !severity) errors.push(`${label}.severity must be error/block or warning/warn.`);

  if (kind === "protein-prosite" && pattern) {
    const parsed = parsePrositePattern(pattern);
    if (!parsed.ok) errors.push(...parsed.errors.map((err) => `${label}.pattern: ${err}`));
  } else if (kind && pattern) {
    const parsed = parseDnaMotifPattern(pattern);
    if (!parsed.ok) errors.push(...parsed.errors.map((err) => `${label}.pattern: ${err}`));
  }

  if (!kind || !mode || !pattern) return null;
  return {
    ...(typeof raw.id === "string" && raw.id.trim() ? { id: raw.id.trim() } : {}),
    ...(typeof raw.label === "string" && raw.label.trim() ? { label: raw.label.trim() } : {}),
    kind,
    pattern,
    mode,
    ...(scope ? { scope } : {}),
    ...(strand ? { strand } : {}),
    ...(severity ? { severity } : {}),
  };
}

function evaluateMotifConstraint(
  input: MotifConstraintEvaluationInput,
  constraint: MotifConstraint,
): MotifConstraintEvaluation {
  const severity = constraint.severity ?? "error";
  const sourceRange = rangeFromRequest(input.request) ?? input.targetRange ?? null;
  const candidateRange = input.postSelection
    ? { start: input.postSelection.absStart, end: input.postSelection.absEnd }
    : sourceRange;

  try {
    const sourceScope = resolveMotifScopeSequence(input.sourcePlasmid, constraint, sourceRange, "source", input.featureId);
    const candidateScope = resolveMotifScopeSequence(input.candidatePlasmid, constraint, candidateRange, "candidate", input.featureId);
    const sourceMatches = scanConstraintSequence(sourceScope, constraint);
    const candidateMatches = scanConstraintSequence(candidateScope, constraint);
    const verdict = motifModeVerdict(constraint, sourceMatches.length, candidateMatches.length);
    return {
      constraint,
      ok: verdict.ok,
      severity,
      message: verdict.message,
      sourceMatchCount: sourceMatches.length,
      candidateMatchCount: candidateMatches.length,
      sourceScope: sourceScope.label,
      candidateScope: candidateScope.label,
      sourceMatches,
      candidateMatches,
    };
  } catch (err) {
    return {
      constraint,
      ok: false,
      severity,
      message: err instanceof Error ? err.message : String(err),
      sourceMatchCount: 0,
      candidateMatchCount: 0,
      sourceScope: "unavailable",
      candidateScope: "unavailable",
      sourceMatches: [],
      candidateMatches: [],
    };
  }
}

function motifModeVerdict(
  constraint: MotifConstraint,
  sourceCount: number,
  candidateCount: number,
): { ok: boolean; message: string } {
  if (constraint.mode === "require") {
    return candidateCount > 0
      ? { ok: true, message: `candidate has ${candidateCount} motif match${candidateCount === 1 ? "" : "es"}.` }
      : { ok: false, message: "candidate does not contain the required motif in scope." };
  }
  if (constraint.mode === "avoid") {
    return candidateCount === 0
      ? { ok: true, message: "candidate avoids the motif in scope." }
      : { ok: false, message: `candidate contains ${candidateCount} forbidden motif match${candidateCount === 1 ? "" : "es"}.` };
  }
  if (sourceCount === 0) {
    return { ok: true, message: "source scope had no motif match to preserve." };
  }
  return candidateCount >= sourceCount
    ? { ok: true, message: `candidate preserves ${candidateCount}/${sourceCount} source motif matches.` }
    : { ok: false, message: `candidate preserves ${candidateCount}/${sourceCount} source motif matches.` };
}

function resolveMotifScopeSequence(
  plasmid: Plasmid,
  constraint: MotifConstraint,
  range: ModelSequenceRange | null,
  phase: "source" | "candidate",
  featureId?: string | null,
): ScopeSequence {
  const scope = constraint.scope ?? defaultConstraintScope(constraint, range);
  if (constraint.kind === "protein-prosite") {
    return resolveProteinScopeSequence(plasmid, constraint, scope, range, phase, featureId);
  }
  return resolveDnaScopeSequence(plasmid, scope, range, featureId);
}

function resolveProteinScopeSequence(
  plasmid: Plasmid,
  constraint: MotifConstraint,
  scope: MotifConstraintScope,
  range: ModelSequenceRange | null,
  phase: "source" | "candidate",
  featureId?: string | null,
): ScopeSequence {
  if (scope === "selected-codons" || scope === "protein-window" || scope === "selection") {
    if (!range) throw new Error("Protein motif constraint requires a selected coding range.");
    const context = buildModelSequenceCodingContext(plasmid, range, { featureId });
    if (!context) throw new Error(`Protein motif constraint could not resolve a ${phase} coding context.`);
    checkedProteinPartialEnds(plasmid, context, phase);
    const stop = context.proteinSequence.indexOf("*");
    if (stop >= 0 && stop + 1 < context.selection.codonEndIndex) {
      throw new Error(`The ${phase} protein window extends beyond a stop codon.`);
    }
    if (!/^[ACDEFGHIKLMNPQRSTVWY*]+$/.test(context.codonWindow.aminoAcids)) {
      throw new Error(`Protein motif constraint could not resolve the ${phase} protein window exactly.`);
    }
    return {
      sequence: context.codonWindow.aminoAcids.replace(/\*$/, ""),
      label: `protein window ${context.selection.codonStartIndex}..${context.selection.codonEndIndex}`,
    };
  }

  const feature = range ? null : featureId
    ? plasmid.features.find((candidate) => candidate.id === featureId) ?? null
    : singleCodingFeature(plasmid);
  // Without a selection, find a complete codon inside the sole CDS. The first
  // one or two bases can be partial when /codon_start is 2 or 3.
  const candidates = range ? [range] : feature && (feature.strand === 1 || feature.strand === -1)
    ? [0, 1, 2].map((offset) => {
      const start = feature.strand === 1 ? feature.start + offset : feature.end - offset;
      const position = plasmid.topology === "circular"
        ? ((start - 1 + plasmid.length) % plasmid.length) + 1 : start;
      return { start: position, end: position };
    }) : [];
  const context = candidates.map((candidate) => buildModelSequenceCodingContext(plasmid, candidate, {
    featureId: featureId ?? feature?.id,
  })).find((candidate) => candidate !== null);
  if (!context) throw new Error(`Protein motif constraint could not resolve a ${phase} coding context.`);
  const partial = checkedProteinPartialEnds(plasmid, context, phase);
  const pattern = parsePrositePattern(constraint.pattern);
  if (!pattern.ok) throw new Error(pattern.errors.join("; "));
  if ((pattern.pattern.anchoredStart && (partial.partial5 || context.codonStart > 1))
    || (pattern.pattern.anchoredEnd && partial.partial3)) {
    throw new Error(`Protein motif constraint cannot evaluate an anchored pattern at an unknown ${phase} CDS terminus.`);
  }
  if (!/^[ACDEFGHIKLMNPQRSTVWY]*\*?$/.test(context.proteinSequence) || !context.proteinSequence) {
    throw new Error(`Protein motif constraint could not resolve the ${phase} protein sequence exactly.`);
  }
  // A terminal stop is not an amino acid and must not mask C-terminal motifs.
  const protein = context.proteinSequence.replace(/\*$/, "");
  if (!protein) throw new Error(`Protein motif constraint could not resolve the ${phase} protein sequence exactly.`);
  return {
    sequence: protein,
    label: `coding feature ${context.feature.name}`,
  };
}

function checkedProteinPartialEnds(plasmid: Plasmid, context: ModelSequenceCodingContext, phase: "source" | "candidate") {
  const sourceFeature = plasmid.features.find((item) => (item.id ?? null) === context.feature.id
    && item.name === context.feature.name && item.start === context.feature.start
    && item.end === context.feature.end && item.strand === context.feature.strand);
  if (!sourceFeature) throw new Error(`Protein motif constraint could not resolve the ${phase} coding feature.`);
  const partial = genBankPartialEnds(plasmid, sourceFeature);
  if ((context.featureSequence.length - (context.codonStart - 1)) % 3 !== 0 && !partial.partial3) {
    throw new Error(`Protein motif constraint found a ${phase} coding feature with an incomplete terminal codon.`);
  }
  return partial;
}

function resolveDnaScopeSequence(
  plasmid: Plasmid,
  scope: MotifConstraintScope,
  range: ModelSequenceRange | null,
  featureId?: string | null,
): ScopeSequence {
  if (!plasmid.sequence) throw new Error("DNA motif constraint requires an attached sequence.");
  if (scope === "whole-plasmid") {
    return { sequence: plasmid.sequence, label: "whole plasmid", circular: plasmid.topology === "circular" };
  }
  if (scope === "selected-codons") {
    if (!range) throw new Error("DNA selected-codons motif constraint requires a selected coding range.");
    const context = buildModelSequenceCodingContext(plasmid, range, { featureId });
    if (!context) throw new Error("DNA selected-codons motif constraint could not resolve coding context.");
    return { sequence: context.codonWindow.sequence, label: `codon DNA ${context.selection.codonStartIndex}..${context.selection.codonEndIndex}` };
  }
  if (!range) throw new Error("DNA motif constraint requires a selected range for selection scope.");
  const selected = extractRange(plasmid, range.start, range.end, 1);
  if (selected == null) throw new Error("DNA motif constraint could not extract the selected range.");
  return { sequence: selected, label: `selection ${range.start}..${range.end}` };
}

function scanConstraintSequence({ sequence, circular }: ScopeSequence, constraint: MotifConstraint): MotifConstraintHit[] {
  if (constraint.kind === "protein-prosite") {
    return scanPrositePattern(sequence, constraint.pattern).map(prositeHitToMotifHit);
  }
  const strand = constraint.strand ?? "top";
  return scanDnaMotifPattern(sequence, constraint.pattern, strand, circular);
}

function prositeHitToMotifHit(hit: PrositePatternMatch): MotifConstraintHit {
  return { start: hit.start, end: hit.end, match: hit.match };
}

function rangeFromRequest(request: SequenceEditRequest | null | undefined): ModelSequenceRange | null {
  if (!request) return null;
  return { start: request.absStart, end: request.absEnd };
}

function defaultConstraintScope(
  constraint: MotifConstraint,
  range: ModelSequenceRange | null,
): MotifConstraintScope {
  if (constraint.kind === "protein-prosite") return range ? "protein-window" : "coding-feature";
  return range ? "selection" : "whole-plasmid";
}

function singleCodingFeature(plasmid: Plasmid): Feature | null {
  const features = plasmid.features.filter(isCodingFeature);
  return features.length === 1 ? features[0] : null;
}

function isCodingFeature(feature: Feature): boolean {
  const type = String(feature.type ?? "").trim().toLowerCase();
  const name = String(feature.name ?? "").trim().toLowerCase();
  return type === "cds"
    || type === "gene"
    || type.includes("coding")
    || name.includes("cds");
}

function parseConstraintKind(raw: unknown): MotifConstraintKind | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase().replace(/_/g, "-");
  if (value === "protein" || value === "prosite" || value === "protein-prosite") return "protein-prosite";
  if (value === "dna" || value === "iupac" || value === "dna-iupac") return "dna-iupac";
  if (value === "dna-prosite" || value === "dna-prosite-like" || value === "dna-motif") return "dna-prosite-like";
  return null;
}

function parseConstraintMode(raw: unknown): MotifConstraintMode | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase().replace(/_/g, "-");
  if (value === "require" || value === "required" || value === "contain" || value === "contains") return "require";
  if (value === "preserve" || value === "keep" || value === "maintain") return "preserve";
  if (value === "avoid" || value === "forbid" || value === "forbidden" || value === "exclude") return "avoid";
  return null;
}

function parseConstraintScope(raw: unknown): MotifConstraintScope | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase().replace(/_/g, "-");
  if (value === "selection" || value === "selected-range" || value === "range") return "selection";
  if (value === "whole-plasmid" || value === "plasmid" || value === "whole-sequence") return "whole-plasmid";
  if (value === "coding-feature" || value === "cds" || value === "feature") return "coding-feature";
  if (value === "selected-codons" || value === "codon-window") return "selected-codons";
  if (value === "protein-window" || value === "amino-acid-window" || value === "aa-window") return "protein-window";
  return null;
}

function parseConstraintStrand(raw: unknown): MotifConstraintStrand | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  if (value === "top" || value === "forward" || value === "+") return "top";
  if (value === "bottom" || value === "reverse" || value === "-") return "bottom";
  if (value === "both" || value === "either") return "both";
  return null;
}

function parseConstraintSeverity(raw: unknown): MotifConstraintSeverity | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  if (value === "error" || value === "block" || value === "blocking") return "error";
  if (value === "warning" || value === "warn") return "warning";
  return null;
}

function scanDnaMotifPattern(
  sequence: string,
  source: string,
  strand: MotifConstraintStrand,
  circular = false,
): MotifConstraintHit[] {
  const parsed = parseDnaMotifPattern(source);
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const top = sequence.replace(/\s+/g, "").toUpperCase().replace(/U/g, "T");
  const hits: MotifConstraintHit[] = [];
  if (strand === "top" || strand === "both") {
    hits.push(...scanParsedDnaPattern(top, parsed.pattern, circular).map((hit) => ({ ...hit, strand: "top" as const })));
  }
  if (strand === "bottom" || strand === "both") {
    const length = top.length;
    hits.push(...scanParsedDnaPattern(reverseComplement(top), parsed.pattern, circular).map((hit) => ({
      start: length - hit.end + 1,
      end: length - hit.start + 1,
      match: hit.match,
      strand: "bottom" as const,
    })));
  }
  return hits;
}

function parseDnaMotifPattern(source: string): { ok: true; pattern: DnaMotifPattern } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  let normalized = source.replace(/\s+/g, "").toUpperCase();
  if (normalized.endsWith(".")) normalized = normalized.slice(0, -1);
  if (!normalized) return { ok: false, errors: ["DNA motif pattern must not be empty."] };
  let body = normalized;
  let anchoredStart = false;
  let anchoredEnd = false;
  if (body.startsWith("<")) {
    anchoredStart = true;
    body = body.slice(1);
  }
  if (body.endsWith(">")) {
    anchoredEnd = true;
    body = body.slice(0, -1);
  }
  if (body.includes("<") || body.includes(">")) {
    errors.push("DNA motif anchors < and > are only supported at the pattern boundaries.");
  }

  const atoms: Array<{ regex: string; min: number; max: number }> = [];
  let index = 0;
  while (index < body.length) {
    if (body[index] === "-") {
      index++;
      continue;
    }
    const parsed = parseDnaElement(body, index, errors);
    if (!parsed) break;
    atoms.push(parsed.atom);
    index = parsed.nextIndex;
  }
  if (atoms.length === 0) errors.push("DNA motif pattern must contain at least one base element.");
  if (errors.length > 0) return { ok: false, errors };
  const regexBody = atoms.map((atom) => {
    if (atom.min === 1 && atom.max === 1) return atom.regex;
    return atom.min === atom.max ? `${atom.regex}{${atom.min}}` : `${atom.regex}{${atom.min},${atom.max}}`;
  }).join("");
  return {
    ok: true,
    pattern: {
      source: normalized,
      regexBody,
      regexSource: `${anchoredStart ? "^" : ""}${regexBody}${anchoredEnd ? "$" : ""}`,
      anchoredStart,
      anchoredEnd,
      minWidth: atoms.reduce((sum, atom) => sum + atom.min, 0),
      maxWidth: atoms.reduce((sum, atom) => sum + atom.max, 0),
    },
  };
}

function parseDnaElement(
  source: string,
  index: number,
  errors: string[],
): { atom: { regex: string; min: number; max: number }; nextIndex: number } | null {
  const ch = source[index];
  let allowed: string[] = [];
  let nextIndex = index + 1;
  if (ch === "[") {
    const end = source.indexOf("]", index + 1);
    if (end < 0) {
      errors.push(`Unclosed DNA motif set at position ${index + 1}.`);
      return null;
    }
    allowed = unionDnaCodes(source.slice(index + 1, end), errors, index + 2);
    nextIndex = end + 1;
  } else if (ch === "{") {
    const end = source.indexOf("}", index + 1);
    if (end < 0) {
      errors.push(`Unclosed DNA motif excluded-base set at position ${index + 1}.`);
      return null;
    }
    const excluded = unionDnaCodes(source.slice(index + 1, end), errors, index + 2);
    allowed = DNA_ALPHABET.filter((base) => !excluded.includes(base));
    nextIndex = end + 1;
  } else if (DNA_CODE_ALLOWED[ch]) {
    allowed = DNA_CODE_ALLOWED[ch];
  } else {
    errors.push(`Unsupported DNA motif token "${ch}" at position ${index + 1}.`);
    return null;
  }

  if (allowed.length === 0) errors.push(`DNA motif element at position ${index + 1} does not allow any A/C/G/T base.`);
  const repetition = parseDnaRepetition(source, nextIndex, errors);
  nextIndex = repetition.nextIndex;
  const regex = allowed.length === 1 ? allowed[0] : `[${allowed.join("")}]`;
  return { atom: { regex, min: repetition.min, max: repetition.max }, nextIndex };
}

function parseDnaRepetition(
  source: string,
  index: number,
  errors: string[],
): { min: number; max: number; nextIndex: number } {
  const opener = source[index];
  if (opener !== "(" && opener !== "{") return { min: 1, max: 1, nextIndex: index };
  const closer = opener === "(" ? ")" : "}";
  const end = source.indexOf(closer, index + 1);
  if (end < 0) {
    errors.push(`Unclosed DNA motif repetition at position ${index + 1}.`);
    return { min: 1, max: 1, nextIndex: source.length };
  }
  const text = source.slice(index + 1, end);
  const match = /^(\d+)(?:,(\d+))?$/.exec(text);
  if (!match) {
    if (opener === "{") return { min: 1, max: 1, nextIndex: index };
    errors.push(`Invalid DNA motif repetition "(${text})" at position ${index + 1}.`);
    return { min: 1, max: 1, nextIndex: end + 1 };
  }
  const min = Number(match[1]);
  const max = match[2] == null ? min : Number(match[2]);
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min) {
    errors.push(`Invalid DNA motif repetition bounds "${opener}${text}${closer}" at position ${index + 1}.`);
  }
  if (max > MAX_DNA_REPEAT_WIDTH) {
    errors.push(`DNA motif repetition "${opener}${text}${closer}" exceeds the ${MAX_DNA_REPEAT_WIDTH}-base safety bound.`);
  }
  return { min, max, nextIndex: end + 1 };
}

function scanParsedDnaPattern(sequence: string, pattern: DnaMotifPattern, circular = false): MotifConstraintHit[] {
  const length = sequence.length;
  if (!length || pattern.minWidth > length) return [];
  if (pattern.anchoredStart || pattern.anchoredEnd) {
    const re = new RegExp(pattern.regexSource);
    const match = re.exec(sequence);
    return match ? [{ start: match.index + 1, end: match.index + match[0].length, match: match[0] }] : [];
  }
  if (circular) sequence += sequence.slice(0, Math.min(pattern.maxWidth, length) - 1);
  const re = new RegExp(`(?=(${pattern.regexBody}))`, "g");
  const withinCircle = new RegExp(`^(?:${pattern.regexBody})`);
  const hits: MotifConstraintHit[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(sequence)) !== null && match.index < length) {
    // A greedy match longer than the molecule may hide a shorter one inside one circle.
    const hit = match[1].length > length ? withinCircle.exec(sequence.slice(match.index, match.index + length))?.[0] : match[1];
    if (hit) hits.push({ start: match.index + 1, end: (match.index + hit.length - 1) % length + 1, match: hit });
    re.lastIndex = match.index + 1;
  }
  return hits;
}

function unionDnaCodes(raw: string, errors: string[], startPosition: number): string[] {
  if (!raw) {
    errors.push(`Empty DNA motif set at position ${startPosition}.`);
    return [];
  }
  const allowed: string[] = [];
  for (let offset = 0; offset < raw.length; offset++) {
    const code = raw[offset];
    const mapped = DNA_CODE_ALLOWED[code];
    if (!mapped) {
      errors.push(`Unsupported DNA motif code "${code}" at position ${startPosition + offset}.`);
      continue;
    }
    for (const base of mapped) {
      if (!allowed.includes(base)) allowed.push(base);
    }
  }
  return allowed;
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}
