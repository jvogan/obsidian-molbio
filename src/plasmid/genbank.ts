import { stripPublicFragmentEvidence } from "../../addons/gbrain/src/fragment-evidence-privacy.mjs";
import { assertNoMultipartProjections } from "./multipart-guard";
import { sha256HexFromString } from "../util/sha256";
import { readFragmentFeatureEvidence, stripFragmentFeatureEvidence } from "./fragment-features";
import { bindMultipart, activeMultipartFeatures, multipartBindingMatches, multipartPartsOverlap, translateMultipartFeature } from "./multipart";
import { parseGenBankOrigin as parseOrigin } from "../../addons/gbrain/src/genbank-origin.mjs";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "../util/local-date.ts";
/**
 * genbank.ts — Minimal GenBank flat-file parser.
 *
 * Reads the fields we need to populate our `Plasmid` schema —
 * locus name + length + topology, feature table (with location + relevant
 * qualifiers), and the ORIGIN sequence. That's enough to import any typical
 * cloning vector (.gb from NCBI, Addgene, SnapGene export, etc.) into a
 * usable plasmid note.
 *
 * Out of scope:
 *   - REFERENCE / COMMENT blocks
 *   - Fuzzy, remote or overlapping multipart locations. Exact local joins
 *     retain order and per-part strands in the separate read-only collection;
 *     contiguous joins and genuine circular origin wraps retain their existing model.
 *   - Multi-word qualifier continuation lines beyond the "/key=" header
 *     (we do fold quoted multi-line values correctly)
 *   - CONTIG, ASSEMBLY, anything outside the standard FEATURES → ORIGIN flow
 *
 * The parser is forgiving: unknown sections are skipped, non-critical parse
 * errors are surfaced in the returned errors array but don't abort the
 * overall conversion.
 */

import type { Feature, MultipartFeature, Plasmid, Strand, Topology } from "./types";
import { appendGenBankArchive, isMultipartImportWarning, type GenBankArchive } from "./genbank-archive";
import { normalizeFeatureSource } from "./types";
import { canonicalType } from "./colors";
import { createMolBioId, ensurePlasmidFeatureIds } from "./identity";
import { plasmidFeatureCount } from "./display-features";
import { autoAnnotateVariantLabel, visibleAutoAnnotateNotes } from "./auto-annotate-apply";
import { formatLinePointer } from "./parse-error";
import { serializePlasmidBody } from "./feature-yaml";
import { migrateMachineNoteProperties } from "../cloning-note-metadata";
import { GENBANK_UNVERIFIED_NOTICE, unsupportedGenBankCdsQualifier, sanitizeRetainedGenBankTranslation, captureGenBankCodingContext, genBankPartialEnds, genBankQualifiersFromNotes, sanitizeRetainedGenBankTranslations, stripGenBankCodingContextNotes, type GenBankQualifier, type GenBankQualifiers } from "./genbank-qualifiers";

export interface GenBankParseResult {
  ok: boolean;
  plasmid?: Plasmid;
  errors: string[];
  /** Warnings — non-fatal things we want the user to know about. */
  warnings: string[];
  archive?: GenBankArchive;
}

export interface GenBankParseLimits {
  /** Maximum UTF-16 code units accepted before line splitting. */
  maxInputChars: number;
  /** Maximum FEATURES entries materialized into the shared Feature model. */
  maxFeatureCount: number;
}

export interface GenBankParseOptions {
  limits?: Partial<GenBankParseLimits>;
}

export const DEFAULT_GENBANK_PARSE_LIMITS: Readonly<GenBankParseLimits> = Object.freeze({
  maxInputChars: 64 * 1024 * 1024,
  maxFeatureCount: 100_000,
});

const GENBANK_LOCUS_NAME_MAX = 16;
/** INSDC feature keys are ASCII tokens and may begin with a digit or `-`. */
const GENBANK_FEATURE_KEY_PATTERN = /^[A-Za-z0-9_'-]+$/;

const GENBANK_FEATURE_META = Symbol("genbank-feature-meta");
interface GenBankFeatureMeta {
  key: string;
  qualifierSignature: string;
  location: string;
  partial5: boolean;
  partial3: boolean;
  hasCodingClaim: boolean;
  fragmentAnnotation?: string;
  fragmentProjectionRevision?: string;
}
type ParsedGenBankFeature = Feature & {
  [GENBANK_FEATURE_META]?: GenBankFeatureMeta;
};

function firstQualifier(
  qualifiers: GenBankQualifiers,
  key: string,
): string | undefined {
  return qualifiers.find(([candidate]) => candidate === key)?.[1];
}

function qualifierValues(qualifiers: GenBankQualifiers, key: string): string[] {
  return qualifiers
    .filter(([candidate]) => candidate === key)
    .map(([, value]) => value);
}

/** The values of a qualifier that say something: a blank /label or /gene names nothing. */
function filledValues(qualifiers: GenBankQualifiers, key: string): string[] {
  return qualifierValues(qualifiers, key).filter((value) => value.trim());
}

/**
 * Keys that keep their /gene as their name. A tRNA or rRNA gene is known by its
 * own symbol, and several share a product: trnM and trnfM both make "tRNA-Met".
 */
const GENE_NAMED_KEYS = new Set(["gene", "cds", "mrna", "trna", "rrna", "regulatory"]);
/** One line of a flat file. A longer description is prose, and a name cut from it would stop in mid-phrase. */
const NOTE_NAME_MAX = 80;

/** A /note that says what a feature resembles, which is not what it is. */
const RESEMBLANCE = /^(?:similar|identical|homologous|related) to /i;

/** A /product or part of a /note without the evidence and identifiers that UniProt-derived text ends in. */
function withoutProvenance(text: string): string {
  return text.replace(/(?:^|\s)\/(?:evidence|id)=[^()]*$/, "").trim().replace(/([^.])\.$/, "$1");
}

/** The parts of a /note between semicolons, leaving a semicolon inside parentheses alone. */
function noteParts(note: string): string[] {
  const parts = [""];
  let depth = 0;
  for (const piece of note.split(/(;\s+|[()])/)) {
    if (piece === "(") depth++;
    if (piece === ")" && depth > 0) depth--;
    if (depth === 0 && /^;\s/.test(piece)) parts.push("");
    else parts[parts.length - 1] += piece;
  }
  return parts;
}

/**
 * The name a /note gives a feature inside a gene, or "" when it gives none. It
 * is the first part that is not a source or an evidence code, whole. One plain
 * word ("conflict") or less text than the gene's own symbol says too little
 * alone and follows the gene.
 */
function nameFromNote(note: string, gene: string): string {
  // Not even a part of a note that only repeats the gene.
  if (note === gene) return "";
  const part = noteParts(note)
    .map((text) => withoutProvenance(text).replace(/^Region:\s*/, ""))
    .find((text) => /[\p{L}\p{N}]/u.test(text) && !/^(?:propagated from |ECO:\d)/i.test(text)) ?? "";
  if (!part || part === gene || part.length > NOTE_NAME_MAX || RESEMBLANCE.test(part)) return "";
  return /^[a-z_]+$/.test(part) || part.length < gene.length ? `${gene} ${part}` : part;
}

/**
 * The first of /label, /gene, /product, /note and the feature key. A regulatory
 * site also says of which kind it is. Read with `qualifierValues`, a blank value
 * counts, as it did in 0.1.7.
 */
function firstGivenName(key: string, qualifiers: GenBankQualifiers, values = filledValues): string {
  const [label] = values(qualifiers, "label");
  if (label !== undefined) return label;
  const name = ["gene", "product", "note"].flatMap((qualifier) => values(qualifiers, qualifier))[0] ?? key;
  const regulatoryClass = key === "regulatory" ? firstQualifier(qualifiers, "regulatory_class")?.replace(/_/g, " ") : undefined;
  return regulatoryClass && !name.toLowerCase().includes(regulatoryClass.toLowerCase()) ? `${name} ${regulatoryClass}` : name;
}

/**
 * A feature's name: its /label; else the /gene for a gene, CDS, mRNA, tRNA,
 * rRNA or regulatory site; else its /product; else the first phrase of its
 * /note, when that is short and whole; else the gene and the feature key ("TP53
 * exon"). RefSeq repeats one /gene on nearly every feature of a transcript, so
 * the gene alone would not tell them apart. A misc_feature whose note only says
 * what it resembles keeps the gene's name. Outside a gene nothing is shortened.
 */
function genBankFeatureName(key: string, qualifiers: GenBankQualifiers): string {
  const values = (qualifier: string) => filledValues(qualifiers, qualifier);
  const [gene] = values("gene");
  if (!gene || values("label").length || GENE_NAMED_KEYS.has(key.toLowerCase())) return firstGivenName(key, qualifiers);
  const described = [...values("product").map(withoutProvenance), ...values("note").map((note) => nameFromNote(note, gene))].find(Boolean);
  if (described) return described;
  if (key === "misc_feature" && values("note").some((note) => RESEMBLANCE.test(note))) return gene;
  return [gene, key, ...values("number").slice(0, 1)].join(" ");
}

/** Keep the original string marker unless the naming rule matters on a later edit. */
function inferredLabelMarker(name: string, distinguishGeneFirst = false): string {
  return `[GenBank inferred label: ${JSON.stringify(distinguishGeneFirst ? { version: 2, name } : name)}]`;
}

/**
 * Automatic annotations write an optional label, a combined display note,
 * the library fields, then the original qualifiers and source. Recover the
 * display note's first line only from that layout, preserving every retained
 * note in its original order, including repeated values.
 */
function unfoldAutoAnnotationNotes(
  key: string,
  qualifiers: GenBankQualifiers,
): { qualifiers: GenBankQualifiers; visibleNoteIndex: number } | undefined {
  const at = qualifiers[0]?.[0] === "label" && qualifiers[0][1].trim() ? 1 : 0;
  const display = qualifiers[at];
  const source = qualifiers[at + 1];
  const library = qualifiers[at + 2];
  if (key === "source" || display?.[0] !== "note" || !display[1]
    || source?.[0] !== "molbio_auto_annotate_source" || !/^(built-in|custom)$/.test(source[1])
    || library?.[0] !== "molbio_auto_annotate_library_key" || !/^[0-9a-f]{16}$/.test(library[1])) return;
  const provenance = qualifiers.findIndex(([field]) => field === "molbio_source");
  if (provenance < 0 || !normalizeFeatureSource(qualifiers[provenance][1])
    || qualifiers.slice(provenance + 1).some(([field]) => field !== "molbio_malformed_qualifier" && field !== "molbio_fragment_annotation")
    || qualifiers.slice(at + 3).some(([field, value]) =>
      (!at && field === "label" && value.trim()) || field === "molbio_auto_annotate_source" || field === "molbio_auto_annotate_library_key")) return;
  const retained = [...qualifiers.slice(0, at), ...qualifiers.slice(at + 1)];
  // Empty lines disappear when the writer flattens a display note. Their
  // individual qualifiers remain in the record.
  const notes = retained.filter(([field, , kind]) => field === "note" && !kind).map(([, text]) => text);
  if (!notes.length) return;
  const extra = notes.filter(Boolean).join(" ");
  if (!extra) return { qualifiers, visibleNoteIndex: 0 };
  // A display note has no separate first line only when every note was
  // already represented by the feature's original name.
  const repeated = firstGivenName(key, retained, qualifierValues);
  if (display[1] === extra && notes.every((note) => !note || note === repeated)) {
    return { qualifiers: retained, visibleNoteIndex: -1 };
  }
  // When a note supplies the only name, the writer adds an explicit label
  // if the combined text would have changed that name.
  if (!at && !filledValues(qualifiers, "gene").length && !filledValues(qualifiers, "product").length) return;
  const suffix = ` ${extra}`;
  if (!display[1].endsWith(suffix)) return;
  const first = display[1].slice(0, -suffix.length);
  if (!first) return;
  const unfolded = qualifiers.slice();
  unfolded[at] = ["note", first];
  return { qualifiers: unfolded, visibleNoteIndex: 0 };
}

// ────────────────────────────────────────────────────────────────────────────
// Public entry point
// ────────────────────────────────────────────────────────────────────────────

/**
 * Parse a GenBank flat-file string and return a Plasmid object plus any
 * warnings/errors. On fatal errors (no LOCUS line, no length, etc.) returns
 * `{ ok: false, errors }`.
 */
export function parseGenBank(
  source: string,
  options: GenBankParseOptions = {},
): GenBankParseResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (typeof source !== "string") {
    return { ok: false, errors: ["GenBank input must be a string."], warnings };
  }
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    return { ok: false, errors: ["GenBank parse options must be a mapping."], warnings };
  }
  if (
    options.limits !== undefined
    && (!options.limits || typeof options.limits !== "object" || Array.isArray(options.limits))
  ) {
    return { ok: false, errors: ["GenBank parse limits must be a mapping."], warnings };
  }

  const limits = {
    ...DEFAULT_GENBANK_PARSE_LIMITS,
    ...(options.limits ?? {}),
  };
  for (const key of ["maxInputChars", "maxFeatureCount"] as const) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1) {
      return {
        ok: false,
        errors: [`GenBank parse limit "${key}" must be a positive safe integer.`],
        warnings,
      };
    }
  }
  if (source.length > limits.maxInputChars) {
    return {
      ok: false,
      errors: [
        `GenBank input is ${source.length} characters; the import limit is ${limits.maxInputChars}.`,
      ],
      warnings,
    };
  }

  // Normalize line endings.
  // Text decoded from a UTF-8 file may retain U+FEFF at the beginning. It is
  // an encoding marker, not part of the LOCUS keyword.
  const text = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");

  // ── LOCUS line ──────────────────────────────────────────────────────────
  // Track the line index of the LOCUS line (1-based) so error messages can
  // point the user at the right spot in their pasted/loaded source.
  const locusLineIdx = lines.findIndex((l) => l.startsWith("LOCUS"));
  if (locusLineIdx === -1) {
    return {
      ok: false,
      errors: [
        "No LOCUS line found (expected a line starting with 'LOCUS').\n" +
          formatLinePointer(lines, 1, 1),
      ],
      warnings,
    };
  }
  const locusLine = lines[locusLineIdx];
  const locus = parseLocus(locusLine);
  if (!locus.name || !locus.length) {
    // Point at the first non-LOCUS token (col 13 in the standard layout) so
    // the caret falls on the first part the parser tried to read.
    const caretCol = Math.min(locusLine.length, "LOCUS".length + 1);
    return {
      ok: false,
      errors: [
        "LOCUS line did not contain a valid name and length.\n" +
          formatLinePointer(lines, locusLineIdx + 1, Math.max(1, caretCol)),
      ],
      warnings,
    };
  }

  const recordEnd = genBankRecordEnd(lines, locusLineIdx);
  const recordLines = lines.slice(locusLineIdx, recordEnd);
  if (lines.slice(recordEnd).some((line) => line.startsWith("LOCUS"))) {
    warnings.push("This file contains multiple GenBank records. Only the first record was imported.");
  }

  if (!locus.hasExplicitTopology) {
    warnings.push(
      (locus.topologyConflict
        ? `LOCUS declares both linear and circular topology. `
        : `LOCUS does not declare a recognized linear/circular topology. `) +
        `Imported conservatively as linear; confirm the topology before circular-only analysis.\n` +
        formatLinePointer(lines, locusLineIdx + 1, 1),
    );
  }

  // A standards-safe LOCUS identifier is intentionally short. Older exports
  // marked a truncated LOCUS token with a trailing underscore; current exports
  // cut it to sixteen characters and trim trailing punctuation. Both carry the
  // complete human-facing construct name in DEFINITION. Prefer that complete
  // name only when it is demonstrably the expansion of the LOCUS token; an
  // arbitrary descriptive DEFINITION from a public database is not always a
  // construct name and must not silently replace a useful accession.
  const definition = parseDefinition(recordLines);
  const plasmidName = definition && (definitionExpandsLocus(definition, locus.name)
    || locus.name === "MOLBIO" || /^mbp_[A-Za-z0-9]+$/.test(locus.name))
    ? definition
    : locus.name;

  // ── ACCESSION (optional) ────────────────────────────────────────────────
  // Round-trip the plasmid id stored via ACCESSION by the
  // serializer. We only adopt the accession as plasmid.id when it matches our
  // `mbp_<suffix>` format (see identity.ts createMolBioId); other values are
  // ignored so genuine NCBI / Addgene accessions don't accidentally clobber
  // the plasmid.id slot.
  let parsedPlasmidId: string | undefined;
  const accessionLine = recordLines.find((l) => l.startsWith("ACCESSION"));
  if (accessionLine) {
    const accTokens = accessionLine.slice("ACCESSION".length).trim().split(/\s+/);
    const accVal = accTokens[0];
    if (accVal && /^mbp_[A-Za-z0-9]+$/.test(accVal)) {
      parsedPlasmidId = accVal;
    }
  }

  // ── Walk to FEATURES ────────────────────────────────────────────────────
  const featuresIdx = recordLines.findIndex((l) => l.startsWith("FEATURES"));
  const originIdx = recordLines.findIndex((l) => l.startsWith("ORIGIN"));

  // ── FEATURES section ────────────────────────────────────────────────────
  const features: Feature[] = [];
  const multipart: MultipartFeature[] = [];
  if (featuresIdx !== -1) {
    const featLines = recordLines.slice(featuresIdx + 1, originIdx === -1 ? undefined : originIdx);
    // featuresIdx is the line that says "FEATURES…"; feature chunks start one
    // line below it. We pass the source line array + the absolute starting
    // offset so per-feature errors can reference real line numbers from the
    // user's pasted source.
    const parsed = parseFeatureTable(
      featLines,
      locus.length,
      locus.topology,
      warnings,
      lines,
      locusLineIdx + featuresIdx + 2, // 1-based line number of first feature-table line
      limits.maxFeatureCount,
      multipart,
    );
    const deduped = deduplicateFeatures(parsed);
    if (deduped.length < parsed.length) {
      warnings.push(
        `Deduplicated ${parsed.length - deduped.length} exact duplicate GenBank feature${parsed.length - deduped.length === 1 ? "" : "s"}.`,
      );
    }
    // Qualifiers retain the original source label and regulatory class.
    features.push(...deduped);
  } else {
    warnings.push("No FEATURES section — plasmid will have an empty feature list.");
  }

  // ── ORIGIN / sequence ───────────────────────────────────────────────────
  let sequence: string | undefined;
  if (originIdx !== -1) {
    const seqLines = recordLines.slice(originIdx + 1);
    const parsed = parseOrigin(seqLines);
    if (parsed.invalidCharacters.length > 0) {
      warnings.push(
        `ORIGIN contains invalid sequence character${parsed.invalidCharacters.length === 1 ? "" : "s"} outside the DNA IUPAC alphabet (${parsed.invalidCharacters.join(", ")}). Sequence dropped; feature positions preserved.\n` +
        formatLinePointer(lines, locusLineIdx + originIdx + 1, 1),
      );
      sequence = undefined;
    } else if (parsed.sequence.length === locus.length) {
      sequence = parsed.sequence;
    } else if (parsed.sequence.length === 0) {
      // No sequence data at all.
      sequence = undefined;
    } else {
      // Truncated or corrupt ORIGIN — keep the LOCUS length (authoritative
      // for feature coordinates) and drop the partial sequence so nothing
      // downstream mistakes it for a valid full-plasmid sequence.
      warnings.push(
        `ORIGIN length (${parsed.sequence.length}) does not match LOCUS length (${locus.length}). Sequence dropped; feature positions preserved.\n` +
        formatLinePointer(lines, locusLineIdx + originIdx + 1, 1),
      );
      sequence = undefined;
    }
  } else if (locus.length > 0) {
    // Surface ORIGIN-missing as an explicit warning, with the specific
    // reason rather than a generic 'parse failed'. Without it, a
    // LOCUS-declaring-N-bp file with no ORIGIN would be silently
    // imported as a features-only sketch with no indication that the
    // actual sequence had been stripped or never present. The warning
    // surfaces in the importer's warning strip and the GenBank text view's
    // metadata card so the user can re-export the source.
    warnings.push(
      `No ORIGIN section found — LOCUS declares ${locus.length} bp but no sequence was provided. ` +
        `Feature coordinates preserved; sequence-dependent operations (digest, PCR, primer search) will be unavailable.`,
    );
  }

  const organism = readHeader(recordLines, "  ORGANISM", false);
  const plasmid: Plasmid = {
    name: plasmidName,
    length: locus.length,
    topology: locus.topology,
    features,
    sequence,
    genbank: {
      locus: locus.name,
      division: locus.division,
      date: locus.date,
      dnaSha256: sequence ? sha256HexFromString(sequence) : undefined,
      accession: readHeader(recordLines, "ACCESSION"),
      version: readHeader(recordLines, "VERSION"),
      definition: readHeader(recordLines, "DEFINITION"),
      source: readHeader(recordLines, "SOURCE"),
      organism,
      taxonomy: readHeader(recordLines, "  ORGANISM")?.slice(organism?.length ?? 0).trim() || undefined,
    },
    ...(parsedPlasmidId ? { id: parsedPlasmidId } : {}),
  };

  // Bind imported coding claims only after the final, validated sequence is
  // available. Serialization and transforms may check, but never mint, this
  // original-context provenance. Internal markers supplied inside /note are
  // replaced by facts from the actual imported feature table.
  plasmid.features = features.map((feature) => {
    const meta = (feature as ParsedGenBankFeature)[GENBANK_FEATURE_META];
    const fragment = restoreGenBankFragmentAnnotation(plasmid, feature, meta);
    if (fragment) return fragment;
    const notes = stripGenBankCodingContextNotes(feature.notes);
    const clean = notes === feature.notes ? feature : { ...feature, notes };
    // A CDS label, frame, or table alone does not assert a current protein.
    // Bind actual imported claims (including bare exceptions), or fuzzy ends.
    if (!meta || !(meta.hasCodingClaim || meta.partial5 || meta.partial3)) return clean;
    const bound = captureGenBankCodingContext(plasmid, clean, meta.location, meta.partial5, meta.partial3);
    // Verification notices are derived in the workbench, not invented GenBank /note qualifiers.
    // Preserve original imported claims here; normal write boundaries still quarantine disproven ones.
    const checked = sanitizeRetainedGenBankTranslation(plasmid, bound);
    // An archived exception records a lost interpretation, even in an older
    // export that accidentally also supplied a newly generated protein.
    return checked.notes?.includes(GENBANK_UNVERIFIED_NOTICE) || unsupportedGenBankCdsQualifier(bound.notes)?.archived ? checked : bound;
  });

  if (multipart.length && sequence) {
    const usedIds = new Set(features.map(f => f.id).filter(Boolean));
    for (const feature of multipart) {
      const originalId = feature.id; let suffix = 0;
      while (usedIds.has(feature.id)) feature.id = `${originalId.slice(0, 90)}_${++suffix}`;
      usedIds.add(feature.id);
    }
    // Retention is independent of whether this workbench can calculate a protein.
    // Every exact local join stays read-only and exportable in its bound DNA context.
    plasmid.multipart = bindMultipart(plasmid, multipart);
    for (const feature of multipart) {
      if (sequence && feature.key.toLowerCase() === "cds") {
        const translated = translateMultipartFeature(plasmid, feature);
        if (!translated.ok) warnings.push(`${feature.name} is retained read-only; translation unavailable: ${translated.message}`);
      }
    }
  }
  if (multipart.length && !sequence) for (const feature of multipart) {
    warnings.push(`Skipped feature "${feature.key}" with unsupported disjoint or multipart location: join(${feature.parts.map(([a, b]) => `${a}..${b}`).join(",")}). No validated sequence is available; original retained in the archive.`);
  }
  const unrenderedCount = warnings.filter(isMultipartImportWarning).length + (plasmid.multipart?.features.length ?? 0);
  return { ok: true, plasmid, errors, warnings,
    ...(unrenderedCount ? { archive: { version: 1 as const, originalText: source, unrenderedCount } } : {}),
  };
}

/** The private qualifier preserves exact note newlines, including the single
 * bounded source marker. Trust it only when DNA, annotation and every actual
 * GenBank qualifier/location still match what that annotation exports. */
function restoreGenBankFragmentAnnotation(plasmid: Plasmid, feature: Feature, meta?: GenBankFeatureMeta): Feature | null {
  if (!meta?.fragmentAnnotation) return null;
  try {
    let json = meta.fragmentAnnotation;
    const compact = json.replace(/\s+/g, "");
    if (compact.startsWith("base64url:")) {
      // GenBank readers may concatenate continuation lines or insert spaces.
      if (compact.length > 16384) return null;
      const encoded = compact.slice("base64url:".length);
      if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
      const bytes = Uint8Array.from(atob(encoded.replace(/-/g, "+").replace(/_/g, "/")), char => char.charCodeAt(0));
      json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    }
    if (json.length > 16384) return null;
    // Keep the previous one-line JSON form readable under the same checks.
    const saved = JSON.parse(json);
    if (saved.version !== 1 || typeof saved.notes !== "string"
      || (saved.source !== undefined && normalizeFeatureSource(saved.source) !== saved.source)
      || saved.projectionRevision !== meta.fragmentProjectionRevision) return null;
    const candidate = { ...feature, notes: saved.notes, source: saved.source };
    if (!readFragmentFeatureEvidence(candidate, plasmid.sequence ?? "")) return null;
    return candidate;
  } catch { return null; }
}

// ────────────────────────────────────────────────────────────────────────────
// LOCUS line
// ────────────────────────────────────────────────────────────────────────────

interface LocusInfo {
  name: string;
  length: number;
  topology: Topology;
  hasExplicitTopology: boolean;
  topologyConflict: boolean;
  division?: string;
  date?: string;
}

/**
 * The LOCUS line is fixed-width in theory but real-world GenBank files
 * vary a lot. We use a tolerant tokenizer: split on whitespace, pick out
 * the name (index 1), length (first number followed by "bp" or "aa"), and
 * topology ("linear" or "circular"). Missing/unknown topology is represented
 * conservatively as linear and separately flagged to the caller.
 */
function parseLocus(line: string): LocusInfo {
  const tokens = line.trim().split(/\s+/);
  // tokens[0] is "LOCUS"; tokens[1] is typically the name.
  const name = tokens[1] ?? "Unnamed";

  let length = 0;
  let unitsIndex = -1;
  for (let i = 2; i < tokens.length; i++) {
    const t = tokens[i];
    const parsed = parseSafeDecimal(t);
    if (parsed !== null && parsed > 0 && tokens[i + 1]?.toLowerCase() === "bp") {
      length = parsed;
      unitsIndex = i + 1;
      break;
    }
  }

  // Only inspect fields after the declared length/unit pair. A perfectly
  // legal locus identifier such as "circular" is a name, not a topology
  // declaration.
  const topologyTokens = unitsIndex >= 0 ? tokens.slice(unitsIndex + 1) : [];
  const hasLinear = topologyTokens.some((t) => t.toLowerCase() === "linear");
  const hasCircular = topologyTokens.some((t) => t.toLowerCase() === "circular");
  const hasExplicitTopology = hasLinear !== hasCircular;
  const topologyConflict = hasLinear && hasCircular;
  const topology: Topology = hasCircular && !hasLinear ? "circular" : "linear";

  const tail = /\b([A-Z]{3})\s+(\d{2}-[A-Z]{3}-\d{4})\s*$/.exec(line);
  return { name, length, topology, hasExplicitTopology, topologyConflict, division: tail?.[1], date: tail?.[2] };
}

/** Read header continuations without consuming nested fields such as ORGANISM. */
function readHeader(lines: string[], key: string, continuations = true): string | undefined {
  const i = lines.findIndex(line => line.slice(0, 12).trim() === key.trim());
  if (i < 0) return undefined;
  const parts = [lines[i].slice(12).trim()];
  if (continuations) for (let j = i + 1; j < lines.length && /^ {12}\S/.test(lines[j]); j++) parts.push(lines[j].trim());
  return parts.join(" ") || undefined;
}

/** Read a possibly wrapped DEFINITION record without consuming the next field. */
function parseDefinition(lines: string[]): string | undefined {
  const index = lines.findIndex((line) => line.startsWith("DEFINITION"));
  if (index === -1) return undefined;

  const parts: string[] = [];
  const first = lines[index].slice("DEFINITION".length).trim();
  if (first) parts.push(first);
  for (let i = index + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!/^\s/.test(line)) break;
    const continuation = line.trim();
    if (continuation) parts.push(continuation);
  }

  const definition = parts.join(" ").trim().replace(/\.$/, "");
  return definition || undefined;
}

/** A following LOCUS also ends a record whose terminator was omitted. */
function genBankRecordEnd(lines: string[], locusIndex: number): number {
  const boundary = lines.findIndex((line, index) => index > locusIndex
    && (line.startsWith("//") || line.startsWith("LOCUS")));
  return boundary === -1 ? lines.length : boundary;
}

/** Suggest a concise file name from DEFINITION while keeping LOCUS as fallback. */
export function genBankSaveName(source: string, fallback: string): string {
  const lines = source.replace(/^\uFEFF/, "").split(/\r\n?|\n/);
  const locusIndex = lines.findIndex((line) => line.startsWith("LOCUS"));
  const definition = parseDefinition(lines.slice(Math.max(0, locusIndex), genBankRecordEnd(lines, locusIndex))) ?? "";
  const shortName = definition.match(/\b([A-Za-z][A-Za-z0-9_.-]*-[A-Za-z0-9_.-]+)\b/)?.[1]
    ?? definition.split(/[,;:]/, 1)[0].trim();
  return (shortName || fallback).replace(/[/\\:*?"<>|#^[\]]+/g, "_");
}

function definitionExpandsLocus(definition: string, locusName: string): boolean {
  const normalizedDefinition = safeLocusToken(definition).toLowerCase();
  const normalizedLocus = safeLocusToken(locusName).toLowerCase();
  if (normalizedDefinition === normalizedLocus) return true;
  if (normalizedDefinition.length > GENBANK_LOCUS_NAME_MAX
    && normalizedLocus === normalizedDefinition.slice(0, GENBANK_LOCUS_NAME_MAX).replace(/[_.-]+$/, "")) return true;
  if (
    locusName.length !== 24
    || !locusName.endsWith("_")
    || normalizedDefinition.length <= 24
  ) {
    return false;
  }
  const expectedTruncatedLocus = `${normalizedDefinition
    .slice(0, 23)
    .replace(/_+$/, "")}_`;
  return normalizedLocus === safeLocusToken(expectedTruncatedLocus).toLowerCase();
}

// ────────────────────────────────────────────────────────────────────────────
// FEATURES section
// ────────────────────────────────────────────────────────────────────────────

/**
 * Remove only byte-semantically duplicate imported features.
 *
 * A `gene` and `CDS` at the same coordinates are not duplicates: they carry
 * different feature keys and often different qualifiers/provenance, so fuzzy
 * name/coordinate deduplication would silently erase that distinction. The
 * parser attaches non-enumerable import metadata and only collapses a
 * second entry when key, qualifiers, coordinates, strand, type, and display
 * name all match exactly.
 */
function deduplicateFeatures(features: Feature[]): Feature[] {
  const seen = new Set<string>();
  const result: Feature[] = [];
  for (const feature of features as ParsedGenBankFeature[]) {
    const meta = feature[GENBANK_FEATURE_META];
    const fingerprint = JSON.stringify([
      meta?.key ?? feature.type,
      meta?.qualifierSignature ?? "",
      feature.name,
      feature.start,
      feature.end,
      feature.strand,
      feature.type,
      feature.source ?? "",
    ]);
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    result.push(feature);
  }
  return result;
}

/**
 * Parse a FEATURES table. Each entry begins with a key at column 5 and a
 * location at column 21, followed by qualifier lines at column 21 starting
 * with `/key=value`.
 *
 * We only extract a subset of keys we actually use: those that
 * `genBankFeatureName` reads for the display name, and `/ApEinfo_fwdcolor` /
 * `/ApEinfo_revcolor` for explicit colors.
 */
interface MultipartImportState {
  features: MultipartFeature[];
  ids: Set<string>;
  partCount: number;
  qualifierCount: number;
  chars: number;
}

function parseFeatureTable(
  lines: string[],
  plasmidLength: number,
  topology: Topology,
  warnings: string[],
  sourceLines: string[] = lines,
  sourceLineOffset: number = 1,
  maxFeatureCount = DEFAULT_GENBANK_PARSE_LIMITS.maxFeatureCount,
  multipart: MultipartFeature[] = [],
): Feature[] {
  const features: Feature[] = [];
  const multipartState: MultipartImportState = { features: multipart, ids: new Set(), partCount: 0, qualifierCount: 0, chars: 0 };

  // Group lines into feature "chunks": each chunk starts with a non-empty
  // key line (something at column 5, text at column 21). Track the 1-based
  // source-line number of each chunk so per-feature warnings can point the
  // user at the right line in the original document.
  interface Chunk {
    lines: string[];
    sourceLine: number;
  }
  const chunks: Chunk[] = [];
  let current: Chunk | null = null;
  let featureLimitReached = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (raw.length === 0) continue;
    // A feature starts at a line whose first five columns are indentation and
    // whose sixth column is non-space. INSDC includes keys such as
    // `-10_signal`, `5'UTR`, and `3'UTR`; restricting this to letters silently
    // terminated the whole FEATURES table at the first such annotation.
    // Qualifier lines have 21 leading spaces.
    const isKeyLine = /^ {5}\S/.test(raw);
    if (isKeyLine) {
      if (current) {
        if (chunks.length >= maxFeatureCount) {
          featureLimitReached = true;
          break;
        }
        chunks.push(current);
      }
      current = { lines: [raw], sourceLine: sourceLineOffset + i };
    } else if (current && raw.startsWith(" ".repeat(21))) {
      current.lines.push(raw);
    } else {
      // Unknown indentation — likely exited the features table.
      break;
    }
  }
  if (current) {
    if (chunks.length < maxFeatureCount) chunks.push(current);
    else featureLimitReached = true;
  }
  if (featureLimitReached) {
    warnings.push(
      `FEATURES contains more than ${maxFeatureCount} entries; remaining annotations were not imported.`,
    );
  }

  for (const chunk of chunks) {
    const parsed = parseFeatureChunk(
      chunk.lines,
      plasmidLength,
      topology,
      warnings,
      sourceLines,
      chunk.sourceLine,
      multipartState,
    );
    if (parsed) features.push(parsed);
  }

  return features;
}

/**
 * Parse a single feature entry (key line + qualifier lines) into a Feature.
 * Returns null for a separately collected multipart record or unusable location.
 */
function parseFeatureChunk(
  chunk: string[],
  plasmidLength: number,
  topology: Topology,
  warnings: string[],
  sourceLines: string[] = chunk,
  sourceLine: number = 1,
  multipart: MultipartImportState = { features: [], ids: new Set(), partCount: 0, qualifierCount: 0, chars: 0 },
): Feature | null {
  if (chunk.length === 0) return null;

  const keyLine = chunk[0];
  const keyMatch = keyLine.match(/^ {5}(\S+)\s+(.+)$/);
  if (!keyMatch) {
    // Malformed FEATURES key line: emit a pointer-style warning so the user
    // can find it. We point at column 6 (1-based) — the first character of
    // the key field per the GenBank fixed-width convention.
    warnings.push(
      `Skipped malformed FEATURES line.\n${formatLinePointer(sourceLines, sourceLine, 6)}`,
    );
    return null;
  }
  const key = keyMatch[1];
  let locationStr = keyMatch[2].trim();

  // Location may wrap across multiple lines BEFORE any qualifier. Join
  // continuation lines (those that are qualifier lines starting with /)
  // AFTER the first non-location line.
  let qualStart = 1;
  while (
    qualStart < chunk.length &&
    !chunk[qualStart].trim().startsWith("/")
  ) {
    locationStr += chunk[qualStart].trim();
    qualStart++;
  }

  const loc = parseLocation(locationStr, topology, plasmidLength);
  if (!loc) {
    const complemented = /^complement\((.*)\)$/.exec(locationStr);
    const strand = complemented ? -1 : 1;
    const inner = (complemented?.[1] ?? locationStr).replace(/\s/g, "");
    const joined = /^join\((.+)\)$/.exec(inner);
    if (joined) {
      const tokens = joined[1].split(",");
      const matches = tokens.map(part => /^(?:complement\((\d+)(?:\.\.(\d+))?\)|(\d+)(?:\.\.(\d+))?)$/.exec(part));
      const parts = matches.map(m => m ? [Number(m[1] ?? m[3]), Number(m[2] ?? m[4] ?? m[1] ?? m[3])] as [number, number] : [0, 0] as [number, number]);
      const partStrands = matches.map(m => m?.[1] ? -1 as const : 1 as const);
      if (parts.length >= 2 && parts.length <= 1000 && parts.every(([a, b]) => Number.isSafeInteger(a) && Number.isSafeInteger(b)
        && a >= 1 && b >= a && b <= plasmidLength)
        && !multipartPartsOverlap(parts)) {
        const parsedQualifiers = parseQualifiers(chunk.slice(qualStart));
        const qualifiers = parsedQualifiers.qualifiers;
        for (const malformedKey of parsedQualifiers.malformedKeys) {
          if (!qualifierValues(qualifiers, "molbio_malformed_qualifier").includes(malformedKey)) {
            qualifiers.push(["molbio_malformed_qualifier", malformedKey]);
          }
        }
        const malformedQualifierKeys = [...new Set([
          ...parsedQualifiers.malformedKeys,
          ...qualifierValues(qualifiers, "molbio_malformed_qualifier"),
        ].filter((candidate) => GENBANK_FEATURE_KEY_PATTERN.test(candidate)))];
        for (const malformedKey of malformedQualifierKeys) {
          warnings.push(
            `Feature "${key}" contains an unterminated ${lostParenthesis(malformedKey, parsedQualifiers) ? "" : "quoted "}/${malformedKey} qualifier; its coding interpretation is unavailable until the source record is corrected.\n` +
              formatLinePointer(sourceLines, sourceLine, 22),
          );
        }
        const name = genBankFeatureName(key, qualifiers);
        const chars = name.length + qualifiers.reduce((n, [k, v]) => n + k.length + v.length, 0);
        if (multipart.features.length < 10000 && multipart.partCount + parts.length <= 50000 && multipart.qualifierCount + qualifiers.length <= 100000 && multipart.chars + chars <= 2000000) {
          const importedId = firstQualifier(qualifiers, "molbio_id");
          let id = importedId && /^mbj_[A-Za-z0-9_-]{1,100}$/.test(importedId) && !multipart.ids.has(importedId)
            ? importedId : `mbj_${sourceLine}`;
          let suffix = 0;
          while (multipart.ids.has(id)) id = `mbj_${sourceLine}_${++suffix}`;
          multipart.ids.add(id); multipart.partCount += parts.length; multipart.qualifierCount += qualifiers.length; multipart.chars += chars;
          multipart.features.push({ id, name, key, strand, parts, ...(partStrands.includes(-1) ? { partStrands } : {}), qualifiers: qualifiers.filter(([k]) => k !== "molbio_id") });
          return null;
        }
      }
    }
    // Column 22 (1-based) is the start of the location field per the
    // GenBank fixed-width convention.
    const locationProblem = /\b(?:join|order)\s*\(/i.test(locationStr)
      ? "unsupported disjoint or multipart location"
      : topology === "linear" && isReversedSimpleRange(locationStr)
        ? "an origin-wrapping location on a linear record"
        : "unsupported or malformed location";
    warnings.push(
      `Skipped feature "${key}" with ${locationProblem}: ${locationStr}. ` +
        "Only exact local non-overlapping joins, contiguous ranges and genuine circular origin wraps can be shown.\n" +
        formatLinePointer(sourceLines, sourceLine, 22),
    );
    return null;
  }

  // Validate range against plasmid length. Wrap-origin features encode the
  // wrap as `start > end` (e.g. join(95..100,1..10) on a 100-bp circular
  // becomes {start:95, end:10}), so we must check each bound individually
  // rather than `start..end`.
  if (loc.start < 1 || loc.start > plasmidLength || loc.end < 1 || loc.end > plasmidLength) {
    warnings.push(
      `Skipped feature "${key}" with out-of-range location ${loc.start}..${loc.end}.\n` +
        formatLinePointer(sourceLines, sourceLine, 22),
    );
    return null;
  }

  // Parse qualifiers.
  const parsedQualifiers = parseQualifiers(chunk.slice(qualStart));
  const automatic = parsedQualifiers.malformedKeys.length ? undefined : unfoldAutoAnnotationNotes(key, parsedQualifiers.qualifiers);
  const qualifiers = automatic?.qualifiers ?? parsedQualifiers.qualifiers;
  const malformedQualifierKeys = [...new Set([
    ...parsedQualifiers.malformedKeys,
    ...qualifierValues(qualifiers, "molbio_malformed_qualifier"),
  ].filter((candidate) => GENBANK_FEATURE_KEY_PATTERN.test(candidate)))];
  for (const malformedKey of malformedQualifierKeys) {
    warnings.push(
      `Feature "${key}" contains an unterminated ${lostParenthesis(malformedKey, parsedQualifiers) ? "" : "quoted "}/${malformedKey} qualifier; its coding interpretation is unavailable until the source record is corrected.\n` +
        formatLinePointer(sourceLines, sourceLine, 22),
    );
  }

  // Keep the complete /label, /gene or /product in the model; renderers are
  // responsible for visual truncation and can expose the full name in their
  // inspectors/tooltips.
  const hasLabel = filledValues(qualifiers, "label").length > 0;
  const name = genBankFeatureName(key, qualifiers);

  // Explicit feature colors come from the ApEinfo qualifiers.
  const color =
    firstQualifier(qualifiers, "ApEinfo_fwdcolor") ??
    firstQualifier(qualifiers, "ApEinfo_revcolor") ??
    firstQualifier(qualifiers, "ApEinfo_color") ??
    undefined;

  // Map GenBank key → our feature type vocabulary.
  const mappedType = mapGenbankKeyToType(key);
  const type = mappedType === "misc_recomb" ? mappedType : canonicalType(mappedType);

  // Keep the same note visible as the gene-first importer, including when
  // the first naming qualifier is blank. The writer emits this note first.
  const noteValues = qualifierValues(qualifiers, "note");
  const repeatedName = firstGivenName(key, qualifiers, qualifierValues);
  const visibleNoteIndex = automatic?.visibleNoteIndex ?? noteValues.findIndex((value) => value.length > 0 && value !== repeatedName);
  const notes = visibleNoteIndex >= 0 ? noteValues[visibleNoteIndex] : undefined;

  // Private molbio_* qualifiers: round-trip the schema fields
  // that have no canonical GenBank qualifier. Emitted by plasmidToGenBank.
  const molbioId = firstQualifier(qualifiers, "molbio_id");
  const molbioShape = firstQualifier(qualifiers, "molbio_shape");
  const molbioUniprot = firstQualifier(qualifiers, "molbio_uniprot");
  const molbioSource = normalizeFeatureSource(firstQualifier(qualifiers, "molbio_source"));
  const autoSource = firstQualifier(qualifiers, "molbio_auto_annotate_source");
  const autoKey = firstQualifier(qualifiers, "molbio_auto_annotate_library_key");
  const autoVariant = firstQualifier(qualifiers, "molbio_auto_annotate_variant");

  // For source features, preserve organism + mol_type in the
  // `notes` field so the serializer can re-emit them instead of clobbering
  // them with the synthetic "synthetic construct" default. We pack them as a
  // structured prefix that the serializer can parse back; if a free-text
  // /note is also present we append it after the structured pairs.
  let finalNotes = notes;
  if ((autoSource === "built-in" || autoSource === "custom") && /^[0-9a-f]{16}$/.test(autoKey ?? "")) {
    const generated = [`auto-annotate:${autoSource}`, `auto-annotate-library-key:${autoKey}`];
    if (/^\d+(?:\.\d+)?% identity$/.test(autoVariant ?? "")) generated.push(`Variant: ${autoVariant}`);
    finalNotes = [...generated, ...(notes ? [notes] : [])].join("\n");
  }
  if (type === "source") {
    const organism = firstQualifier(qualifiers, "organism");
    const molType = firstQualifier(qualifiers, "mol_type");
    const sourceMetadata = [
      ...(organism !== undefined ? [genBankQualifierMetadataLine(["organism", organism])] : []),
      ...(molType !== undefined ? [genBankQualifierMetadataLine(["mol_type", molType])] : []),
    ];
    if (sourceMetadata.length > 0) {
      finalNotes = notes
        ? `${notes}\n${sourceMetadata.join("\n")}`
        : sourceMetadata.join("\n");
    }
  }

  // The current Feature schema has no qualifier bag. Preserve a feature key
  // that cannot be reconstructed from our canonical type in a compact note
  // marker, so markdown and GenBank round-trips can restore it instead of
  // silently turning mRNA/tRNA/mobile-element records into misc_feature.
  const canonicalExportKey = mapTypeToGenbankKey(type);
  if (key !== canonicalExportKey) {
    const keyMarker = `[GenBank feature key: ${key}]`;
    if (!finalNotes?.includes(keyMarker)) {
      finalNotes = finalNotes ? `${finalNotes}\n${keyMarker}` : keyMarker;
    }
  }
  finalNotes = appendGenBankQualifierMetadata(finalNotes, qualifiers, {
    name,
    visibleNoteIndex,
    sourceFeature: type === "source",
  });
  for (const malformedKey of malformedQualifierKeys) {
    const marker = `[GenBank malformed qualifier: ${JSON.stringify(malformedKey)}]`;
    if (!finalNotes?.includes(marker)) finalNotes = finalNotes ? `${finalNotes}\n${marker}` : marker;
  }

  if (!hasLabel) {
    // Only a feature named from its details that currently shares its gene's
    // name can be mistaken for an old gene-first import when those details change.
    const sharesGeneName = !GENE_NAMED_KEYS.has(key.toLowerCase()) && filledValues(qualifiers, "gene")[0] === name;
    const marker = inferredLabelMarker(name, sharesGeneName);
    finalNotes = finalNotes ? `${finalNotes}\n${marker}` : marker;
  }

  const feature: ParsedGenBankFeature = {
    name,
    start: loc.start,
    end: loc.end,
    strand: loc.strand,
    type,
    color,
    ...(finalNotes ? { notes: finalNotes } : {}),
    ...(molbioId ? { id: molbioId } : {}),
    ...(molbioShape ? { shape: molbioShape as Feature["shape"] } : {}),
    ...(molbioUniprot ? { uniprot: molbioUniprot } : {}),
    // A feature parsed from a GenBank record is imported provenance even when
    // the originating writer did not know about our private molbio_source
    // qualifier. A private qualifier remains authoritative when present.
    source: molbioSource ?? "imported",
  };
  Object.defineProperty(feature, GENBANK_FEATURE_META, {
    value: {
      key,
      qualifierSignature: stableQualifierSignature(parsedQualifiers.qualifiers),
      location: locationStr,
      fragmentAnnotation: qualifierValues(qualifiers, "molbio_fragment_annotation").length === 1
        ? firstQualifier(qualifiers, "molbio_fragment_annotation") : undefined,
      fragmentProjectionRevision: firstQualifier(qualifiers, "molbio_fragment_annotation")
        ? fragmentProjectionRevision(locationStr, parsedQualifiers.qualifiers) : undefined,
      partial5: loc.partial5,
      partial3: loc.partial3,
      hasCodingClaim: malformedQualifierKeys.length > 0 || qualifiers.some(([key]) => ["translation", "protein_id", "transl_except", "exception", "ribosomal_slippage", "codon"].includes(key.toLowerCase())),
    } satisfies GenBankFeatureMeta,
    enumerable: false,
  });
  return feature;
}

function stableQualifierSignature(qualifiers: GenBankQualifiers): string {
  return JSON.stringify(qualifiers);
}

function fragmentProjectionRevision(location: string, qualifiers: GenBankQualifiers): string {
  return sha256HexFromString(JSON.stringify([location,
    qualifiers.filter(([key]) => key !== "molbio_fragment_annotation")]));
}

const MODELED_GENBANK_QUALIFIERS = new Set([
  "label",
  "note",
  "ApEinfo_fwdcolor",
  "ApEinfo_revcolor",
  "ApEinfo_color",
  "organism",
  "mol_type",
  "molbio_id",
  "molbio_shape",
  "molbio_uniprot",
  "molbio_source",
]);

/**
 * Feature has no qualifier bag, so retain otherwise-unmodeled qualifiers as
 * compact machine-readable note lines. The GenBank writer recognizes these
 * lines and restores the original qualifier rather than demoting it to prose.
 */
function appendGenBankQualifierMetadata(
  notes: string | undefined,
  qualifiers: GenBankQualifiers,
  represented: { name: string; visibleNoteIndex: number; sourceFeature: boolean },
): string | undefined {
  let labelConsumed = false;
  let noteIndex = 0;
  let organismConsumed = false;
  let molTypeConsumed = false;
  const markers = qualifiers.flatMap((qualifier) => {
    const [key, value] = qualifier;
    // Private MolBio qualifiers are materialized into typed Feature fields and
    // are always regenerated once by the exporter. Never retain a second
    // metadata copy that could duplicate or conflict with those fields.
    if (key.startsWith("molbio_")) return [];

    if (
      key === "label"
      && !represented.sourceFeature
      && !labelConsumed
      && value === represented.name
    ) {
      labelConsumed = true;
      return [];
    }

    if (key === "note") {
      const currentNoteIndex = noteIndex++;
      if (currentNoteIndex === represented.visibleNoteIndex) return [];
      return [genBankQualifierMetadataLine(qualifier)];
    }

    // The first source organism/mol_type pair is represented by the source
    // feature's structured note prefix. Extra occurrences remain explicit.
    if (represented.sourceFeature && key === "organism" && !organismConsumed) {
      organismConsumed = true;
      return [];
    }
    if (represented.sourceFeature && key === "mol_type" && !molTypeConsumed) {
      molTypeConsumed = true;
      return [];
    }

    // All ApE color qualifiers are retained because a single
    // Feature.color cannot otherwise distinguish forward-only, reverse-only,
    // or intentionally different forward/reverse colors.
    if (
      MODELED_GENBANK_QUALIFIERS.has(key)
      && !key.startsWith("ApEinfo_")
      && key !== "label"
      && key !== "organism"
      && key !== "mol_type"
    ) {
      return [];
    }
    return [genBankQualifierMetadataLine(qualifier)];
  });
  if (markers.length === 0) return notes;
  // Preserve repeated identical qualifiers too: occurrence count is part of
  // the imported record. Do not de-duplicate markers by string value.
  return notes ? `${notes}\n${markers.join("\n")}` : markers.join("\n");
}

function genBankQualifierMetadataLine(qualifier: GenBankQualifier): string {
  return `[GenBank qualifier: ${JSON.stringify(qualifier)}]`;
}

/**
 * Parse a GenBank location string into start/end/strand. Supports:
 *   - `123..456`              → + strand
 *   - `complement(123..456)`  → − strand
 *   - `<1..>100`              → coding-strand partial ends preserved
 *   - `95..10` on a circular record → origin-wrapping (start > end); the
 *     same single range on a linear record is rejected
 *   - Multipart locations are accepted only when their ORDERED concatenation
 *     is exactly representable by a single interval (possibly origin-wrapping).
 *     Sorting/merging a coordinate union loses coding order and duplicated
 *     bases, so reordered, overlapping, and disjoint joins are rejected.
 *
 * Returns null for anything we can't handle.
 */
function parseLocation(
  raw: string,
  topology: Topology = "circular",
  plasmidLength = 0,
): { start: number; end: number; strand: Strand; partial5: boolean; partial3: boolean } | null {
  let s = raw.trim();
  let strand: Strand = 1;

  // complement(...) wrapper flips strand.
  const complementMatch = s.match(/^complement\((.*)\)$/);
  if (complementMatch) {
    strand = -1;
    s = complementMatch[1];
  }

  const located = (start: number, end: number, partialStart: boolean, partialEnd: boolean) => ({
    start, end, strand, partial5: strand === -1 ? partialEnd : partialStart,
    partial3: strand === -1 ? partialStart : partialEnd,
  });
  const joinMatch = s.match(/^join\((.*)\)$/);
  if (joinMatch) {
    s = joinMatch[1];
    const parts = s.split(",").map((p) => p.trim());
    const parsed = parts.map(parseSimpleRange);
    if (parsed.length === 0 || parsed.some((range) => range === null)) return null;
    const ranges = parsed as NonNullable<ReturnType<typeof parseSimpleRange>>[];
    if (ranges.some((range) => range.end < range.start)) return null;
    let wraps = 0;
    let representedLength = 0;
    for (let index = 0; index < ranges.length; index++) {
      const current = ranges[index];
      representedLength += current.end - current.start + 1;
      if ((index > 0 && current.partialStart) || (index < ranges.length - 1 && current.partialEnd)) return null;
      if (current.start < 1 || current.end > plasmidLength) return null;
      if (index === 0) continue;
      const previous = ranges[index - 1];
      if (current.start === previous.end + 1) continue;
      if (topology === "circular" && previous.end === plasmidLength && current.start === 1 && wraps === 0) wraps++;
      else return null;
    }
    if (representedLength > plasmidLength) return null;
    return located(ranges[0].start, ranges[ranges.length - 1].end,
      ranges[0].partialStart, ranges[ranges.length - 1].partialEnd);
  }

  const simple = parseSimpleRange(s);
  if (!simple) return null;
  // A single range written high..low (`95..10`) is the INSDC spelling of a
  // feature that runs through the origin of a circular molecule. The Feature
  // model stores exactly that as start > end. A linear record has no origin
  // to cross, so the same text there is malformed.
  if (simple.end < simple.start && topology !== "circular") return null;
  return located(simple.start, simple.end, simple.partialStart, simple.partialEnd);
}

/** `95..10` or `complement(95..10)`: one range whose end precedes its start. */
function isReversedSimpleRange(raw: string): boolean {
  const inner = raw.trim().match(/^complement\((.*)\)$/)?.[1] ?? raw.trim();
  const simple = parseSimpleRange(inner);
  return !!simple && simple.end < simple.start;
}

function parseSimpleRange(s: string): { start: number; end: number; partialStart: boolean; partialEnd: boolean } | null {
  const m = s.match(/^(<)?(\d+)(?:\.\.(>)?(\d+))?$/);
  if (!m) return null;
  const start = parseSafeDecimal(m[2]);
  const end = m[4] != null ? parseSafeDecimal(m[4]) : start;
  if (start === null || end === null) return null;
  return { start, end, partialStart: !!m[1], partialEnd: !!m[3] };
}

function parseSafeDecimal(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * Parse the `/key=value` qualifier lines of a feature into an ordered list.
 * GenBank permits repeated keys (notably /db_xref, /note, /citation), so a
 * map would silently discard biologically meaningful values. Multi-line
 * quoted values are folded until their closing quote or a line that looks like
 * a qualifier; an unquoted value is one line, except a wrapped compound.
 */
interface ParsedQualifierResult {
  qualifiers: GenBankQualifiers;
  malformedKeys: string[];
  /** Those of the malformed keys whose value was quoted. */
  unclosedQuotes: string[];
}

const ECO_CODES = /ECO:\d{7}(?:\|[\w.:-]*\w)?(?:, ECO:\d{7}(?:\|[\w.:-]*\w)?)*/.source;
const UNIPROT_ID = /\/id=(?:PRO_\d{10}|(?:CAR|VAR|VSP)_\d{6})/.source;
/**
 * Lines that NCBI's copies of UniProt annotation wrap onto inside a quoted
 * /note or /product: evidence codes, the identifier of a UniProt feature, or
 * both. The whole line is matched, up to the mark after the tag and the start
 * of "propagated from UniProtKB/Swiss-Prot". A line that holds anything else
 * is a qualifier, as /evidence=EXPERIMENTAL is.
 */
const UNIPROT_TAG_LINE = new RegExp(`^(?:/evidence=${ECO_CODES}(?:\\. ${UNIPROT_ID})?|${UNIPROT_ID})`
  + '(?:[.]?"|[,.]|;(?: propagated(?: from(?: UniProtKB/Swiss-Prot)?)?)?)$');

/** Unquoted qualifiers whose value is one parenthesised compound, which may wrap onto a few more lines. */
const COMPOUND_QUALIFIERS = new Set(["anticodon", "transl_except"]);
const COMPOUND_WRAP_LINES = 3;
/** The parts of such a value: pos: and a location, aa: and an amino acid, seq: and bases. */
const COMPOUND_LINE = /^(?:pos:|aa:[A-Za-z\d]+\b|seq:[A-Za-z]+\b|(?:join|order|complement)(?=\()|[A-Z]+_?\d+(?:\.\d+)?:|[\d.,<>^()])+$/;

/**
 * How many of the following lines a compound value takes in until its
 * parentheses close, or -1 when they do not. It goes on only after a comma and
 * only over its own syntax, so a line of anything else is never joined to it.
 */
function compoundWrapLines(value: string, following: string[]): number {
  let open = 0;
  for (const [index, line] of [value, ...following.map((more) => more.trim())].entries()) {
    for (const character of line) {
      if (character === "(") open++;
      if (character === ")" && --open < 0) return -1;
    }
    if (index === 0 && open === 0) return 0;
    if (!COMPOUND_LINE.test(line) || (open > 0 && !line.endsWith(","))) return -1;
    if (open === 0) return index;
  }
  return -1;
}

/** Whether a warning is about parentheses and not a quote. Of a compound reported in an export only the key is known, so "quoted" is left out. */
function lostParenthesis(malformedKey: string, parsed: ParsedQualifierResult): boolean {
  return COMPOUND_QUALIFIERS.has(malformedKey.toLowerCase()) && !parsed.unclosedQuotes.includes(malformedKey);
}

function parseQualifiers(lines: string[]): ParsedQualifierResult {
  const out: GenBankQualifiers = [];
  const unclosedQuotes: string[] = [];
  const unclosedCompounds: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line.startsWith("/")) {
      i++;
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) {
      // Flag qualifier (no value). Preserve its valueless shape separately
      // from a genuine quoted string such as /pseudo="true".
      out.push([line.slice(1), "", "flag"]);
      i++;
      continue;
    }
    const key = line.slice(1, eqIdx);
    let val = line.slice(eqIdx + 1);
    const separator = key.toLowerCase() === "translation" ? "" : " ";
    // Handle quoted values, including doubled quotes ("") inside the value.
    if (val.startsWith('"') && !hasClosingQualifierQuote(val)) {
      val = val.slice(1);
      i++;
      let closed = false;
      while (i < lines.length) {
        const more = lines[i].trim();
        // A fresh qualifier header before the closing quote is ambiguous and
        // must not be swallowed as prose: it can carry translation exceptions
        // or other coding metadata. Retain both records, but mark this feature
        // scientifically untrusted until the source is corrected.
        if (/^\/[A-Za-z_][A-Za-z0-9_]*(?:=|$)/.test(more) && !UNIPROT_TAG_LINE.test(more)) {
          unclosedQuotes.push(key);
          break;
        }
        if (hasClosingQualifierContinuation(more)) {
          val += separator + more.slice(0, -1);
          i++;
          closed = true;
          break;
        }
        val += separator + more;
        i++;
      }
      if (!closed && i >= lines.length) unclosedQuotes.push(key);
      val = unescapeQualifierValue(val);
    } else if (val.startsWith('"') && hasClosingQualifierQuote(val)) {
      val = val.slice(1, -1);
      val = unescapeQualifierValue(val);
      i++;
    } else {
      i++;
      if (COMPOUND_QUALIFIERS.has(key.toLowerCase())) {
        const wrapped = compoundWrapLines(val, lines.slice(i, i + COMPOUND_WRAP_LINES));
        if (wrapped < 0) unclosedCompounds.push(key);
        else val += lines.slice(i, i + wrapped).map((more) => more.trim()).join("");
        i += Math.max(wrapped, 0);
      }
    }
    if (key.toLowerCase() === "translation") val = val.replace(/\s+/g, "");
    out.push([key, val]);
  }
  return { qualifiers: out, malformedKeys: [...new Set([...unclosedQuotes, ...unclosedCompounds])], unclosedQuotes };
}

function hasClosingQualifierQuote(rawValue: string): boolean {
  if (!rawValue.startsWith('"')) return false;
  return trailingQuoteCount(rawValue.slice(1)) % 2 === 1;
}

function hasClosingQualifierContinuation(rawValue: string): boolean {
  return trailingQuoteCount(rawValue) % 2 === 1;
}

function trailingQuoteCount(value: string): number {
  let count = 0;
  for (let i = value.length - 1; i >= 0 && value[i] === '"'; i--) count++;
  return count;
}

function unescapeQualifierValue(value: string): string {
  return value.replace(/""/g, '"');
}

/**
 * Map a raw GenBank feature key to our feature-type vocabulary.
 * Anything we don't recognize falls through to the canonicalizer in colors.ts.
 */
function mapGenbankKeyToType(key: string): string {
  const map: Record<string, string> = {
    CDS: "CDS",
    gene: "gene",
    promoter: "promoter",
    terminator: "terminator",
    RBS: "RBS",
    rep_origin: "rep_origin",
    primer_bind: "primer_bind",
    protein_bind: "protein_bind",
    regulatory: "regulatory",
    polyA_signal: "polyA_signal",
    enhancer: "enhancer",
    source: "source",
    misc_feature: "misc_feature",
    misc_recomb: "misc_recomb",
    misc_RNA: "misc_feature",
    tRNA: "misc_feature",
    rRNA: "misc_feature",
    mRNA: "misc_feature",
    mobile_element: "misc_feature",
    sig_peptide: "CDS",
    mat_peptide: "CDS",
  };
  return map[key] ?? "misc_feature";
}

// ────────────────────────────────────────────────────────────────────────────
// Serializer: Plasmid → markdown note body
// ────────────────────────────────────────────────────────────────────────────

/**
 * Turn a parsed Plasmid into a complete markdown note body that the plugin
 * can parse back. The note includes:
 *   - YAML frontmatter (type, source, length, topology, tags)
 *   - A title heading
 *   - A short "imported from GenBank" blurb
 *   - The canonical ```plasmid code block with features + sequence
 *
 * Output is deterministic so re-importing the same file produces the same
 * note body byte-for-byte.
 */
export function plasmidToMarkdownNote(
  plasmid: Plasmid,
  opts: {
    source?: string;
    /**
     * Full filesystem path the GenBank was loaded from.
     * When provided AND `source` is omitted, the basename becomes the
     * human-facing `import_source` and the full path is preserved as
     * `import_source_path` so downstream "Where did this come from?"
     * queries can reach the originating file. Callers that already pass
     * a curated `source` (e.g. "http-bridge", "ligation") still win — we
     * only synthesise from `sourcePath` when `source` is unset.
     */
    sourcePath?: string;
    timestamp?: string;
    sourceNoteName?: string;
    archive?: GenBankArchive;
  } = {},
): string {
  const normalized = ensurePlasmidFeatureIds({
    ...plasmid,
    id: plasmid.id ?? createMolBioId("mbp"),
  });
  const now = opts.timestamp ?? localDate();
  // Derive the source label from the explicit `source`, falling
  // back to the basename of `sourcePath` (real filename), then to the
  // generic "GenBank import" label.
  const sourcePathBasename = opts.sourcePath
    ? opts.sourcePath.split(/[\\/]/).filter(Boolean).pop() ?? opts.sourcePath
    : undefined;
  const source = opts.source ?? sourcePathBasename ?? "GenBank import";
  const parent = opts.sourceNoteName?.trim();
  const parentLink = parent ? (parent.startsWith("[[") && parent.endsWith("]]") ? parent : `[[${parent}]]`) : undefined;

  const frontmatter = [
    "---",
    `name: ${jsonSafe(normalized.name)}`,
    `imported: ${now}`,
    "molbio-kind: plasmid",
    `molbio-length: ${normalized.length}`,
    `molbio-topology: ${normalized.topology}`,
    `molbio-has-sequence: ${Boolean(normalized.sequence)}`,
    ...(parentLink
      ? [`molbio-parent-notes:`, `  - ${jsonSafe(parentLink)}`]
      : []),
    // The notebook graph reads `source:` as a vault link, so the free-form
    // provenance label goes in `import_source:`; as `source:` it would
    // create phantom graph nodes like "GenBank import".
    `import_source: ${jsonSafe(source)}`,
    `molbio-operation: ${jsonSafe("import-genbank")}`,
    `molbio-import-format: ${jsonSafe("genbank")}`,
    // Preserve the full path separately so the file can be located
    // again. `import_source` stays human-readable (basename) while
    // `import_source_path` keeps the exact source location.
    ...(opts.sourcePath ? [`import_source_path: ${jsonSafe(opts.sourcePath)}`] : []),
    `molbio_id: ${jsonSafe(normalized.id ?? createMolBioId("mbp"))}`,
    "cssclasses:",
    "  - molbio-workbench-note",
    "tags:",
    "  - plasmid",
    "  - imported",
    "---",
  ].join("\n");

  const title = `# ${normalized.name}`;

  const featureCount = plasmidFeatureCount(normalized);
  const blurb =
    `Imported from ${source} on ${now}. ` +
    `${normalized.length.toLocaleString()} bp, ${normalized.topology}, ` +
    `${featureCount} feature${featureCount === 1 ? "" : "s"}` +
    (normalized.multipart?.features.length ? `, ${normalized.multipart.features.length} multipart annotation${normalized.multipart.features.length === 1 ? "" : "s"}` : "") +
    (normalized.sequence ? ` + ${normalized.sequence.length.toLocaleString()} bp of sequence.` : ".");

  // Cross-note wikilink for Obsidian graph derivation tracking.
  const derivedFrom = parentLink
    ? `\nDerived from ${parentLink}.\n`
    : "";

  const block = [
    "```plasmid",
    serializePlasmidBody(normalized).trimEnd(),
    "```",
  ].join("\n");

  return appendGenBankArchive(migrateMachineNoteProperties([frontmatter, "", title, "", blurb + derivedFrom, "", block, ""].join("\n")).source, opts.archive);
}

// ────────────────────────────────────────────────────────────────────────────
// Serializer: Plasmid → GenBank flat-file
// ────────────────────────────────────────────────────────────────────────────

/**
 * Serialize a Plasmid to a valid GenBank flat-file string.
 *
 * Produces:
 *   LOCUS / DEFINITION / ACCESSION (optional) / FEATURES table / ORIGIN / //
 *
 * The output is parseable by parseGenBank — round-tripping a plasmid through
 * plasmidToGenBank → parseGenBank preserves name, length, topology, features,
 * and sequence. Unsupported disjoint multipart features are skipped with an
 * explicit import warning rather than flattened into a false contiguous span.
 *
 * Pure function: no Obsidian imports, no side effects.
 */
export interface GenBankSerializeOptions {
  comment?: string;
  accession?: string;
  definition?: string;
  locusName?: string;
  includeFeatures?: boolean;
  includeSequence?: boolean;
  /** Internal restore evidence is only for the scientist’s own full export. */
  includeFragmentEvidence?: boolean;
  lineWidth?: number;
}

export function plasmidToGenBank(
  plasmid: Plasmid,
  options: GenBankSerializeOptions = {},
): string {
  validateGenBankPlasmid(plasmid);
  validateGenBankSerializeOptions(options);
  plasmid = sanitizeRetainedGenBankTranslations(plasmid);
  const lines: string[] = [];
  const includeFeatures = options.includeFeatures ?? true;
  const includeSequence = options.includeSequence ?? true;
  const originLineWidth = clampInteger(options.lineWidth, 20, 120, 60);

  // The requested or retained LOCUS name wins when it fits GenBank's sixteen
  // characters; a longer one uses a public accession, else a clean cut, never
  // the internal id.
  const retainedAccession = plasmid.genbank?.accession?.split(/\s+/)[0];
  // Generated ids are not accessions: a record without a real one says so with ".".
  const internalId = /^(mbp_|MOLBIO$)/i;
  const requested = options.accession?.trim() || retainedAccession;
  const accession = !requested || requested === "." || internalId.test(requested) ? "." : normalizeGenBankAccession(requested);
  const LOCUS_NAME_MIN = GENBANK_LOCUS_NAME_MAX;
  // Use padEnd so we never emit raw trailing whitespace as
  // the literal — gives consistent 8-char field width.
  const topologyStr = (plasmid.topology === "linear" ? "linear" : "circular").padEnd(8);
  // Format date as DD-MON-YYYY (GenBank style).
  const formatDate = (date: Date) => {
    const [, month, day, year] = date.toDateString().toUpperCase().split(" ");
    return `${day}-${month}-${year}`;
  };
  const genbankDate = formatDate(new Date());

  // Old exports kept generated ids in LOCUS; reimport must not promote them.
  const rawLocusName = [options.locusName, plasmid.genbank?.locus, plasmid.name]
    .map(value => value?.trim() ? safeLocusToken(value) : "")
    .find(value => value && !internalId.test(value)) ?? "MOLBIO";
  const publicAccession = accession !== "." && accession.length <= GENBANK_LOCUS_NAME_MAX ? accession : "";
  const locusName = rawLocusName.length <= GENBANK_LOCUS_NAME_MAX ? rawLocusName
    : publicAccession || rawLocusName.slice(0, GENBANK_LOCUS_NAME_MAX).replace(/[_.-]+$/, "") || "MOLBIO";
  const namePadded = locusName.padEnd(LOCUS_NAME_MIN);
  const lengthStr = String(plasmid.length).padStart(11);
  const identity = plasmid.genbank;
  const retainedDate = identity?.date ?? "";
  const importedDate = new Date(retainedDate);
  // Restore years below 100, which the date parser otherwise maps to 19xx/20xx.
  importedDate.setFullYear(+retainedDate.slice(7));
  // NCBI §3.4.4: require a listed division and an exact calendar-date round trip.
  const sameDna = !!plasmid.sequence && !!identity?.dnaSha256 && identity.dnaSha256 === sha256HexFromString(plasmid.sequence.toUpperCase());
  const unchanged = sameDna
    && /^(PRI|ROD|MAM|VRT|INV|PLN|BCT|VRL|PHG|SYN|UNA|EST|PAT|STS|GSS|HTG|HTC|ENV|CON|TSA)$/.test(identity.division ?? "")
    && retainedDate.length === 11 && +retainedDate.slice(7) > 0 && formatDate(importedDate) === retainedDate;
  const division = unchanged ? identity.division : "SYN";
  const date = unchanged ? identity.date : genbankDate;
  lines.push(`LOCUS       ${namePadded} ${lengthStr} bp    DNA     ${topologyStr} ${division} ${date}`);

  // ── DEFINITION ─────────────────────────────────────────────────────────
  const definition = normalizeGenBankHeaderText(
    options.definition?.trim() || plasmid.genbank?.definition || plasmid.name,
    "DEFINITION",
  );
  const definitionLine = definition === plasmid.genbank?.definition ? definition : `${definition.replace(/\.$/, "")}.`;
  lines.push(`DEFINITION  ${definitionLine}`);

  // ── ACCESSION ──────────────────────────────────────────────────────────
  const accessions = !options.accession && accession !== "." && plasmid.genbank?.accession
    ? plasmid.genbank.accession.trim().split(/\s+/).filter(token => !internalId.test(token)).map(token => token === "." ? token : normalizeGenBankAccession(token)).join(" ") : accession;
  lines.push(`ACCESSION   ${accessions}`);
  const sameAccession = !options.accession || accession === retainedAccession;
  const version = sameAccession && !internalId.test(plasmid.genbank?.version ?? "") && plasmid.genbank?.version;
  // A sequence version identifies specific deposited DNA. Keep the parent
  // accession for provenance without inventing a .1 version for an edited
  // derivative or a reimported versionless record.
  const changedParent = Boolean(identity?.dnaSha256 && !sameDna && sameAccession);
  const importedWithoutVersion = Boolean(plasmid.genbank && !version && sameAccession);
  if (accession !== "." && !changedParent && !importedWithoutVersion) {
    lines.push(`VERSION     ${version ? normalizeGenBankHeaderText(version, "VERSION") : `${accession}.1`}`);
  }
  if (plasmid.genbank?.source) lines.push(`SOURCE      ${normalizeGenBankHeaderText(plasmid.genbank.source, "SOURCE")}`);
  if (plasmid.genbank?.organism) {
    lines.push(`  ORGANISM  ${normalizeGenBankHeaderText(plasmid.genbank.organism, "ORGANISM")}`);
    if (plasmid.genbank.taxonomy) lines.push(`            ${normalizeGenBankHeaderText(plasmid.genbank.taxonomy, "taxonomy")}`);
  }

  // ── COMMENT ────────────────────────────────────────────────────────────
  if (options.comment) {
    // Wrap comment at 79 chars; indent continuation lines.
    const wrapped = wrapText(
      normalizeGenBankHeaderText(options.comment, "COMMENT"),
      12,
      79,
    );
    lines.push(`COMMENT     ${wrapped}`);
  }

  if (includeFeatures) {
    // ── FEATURES ─────────────────────────────────────────────────────────
    lines.push("FEATURES             Location/Qualifiers");

    // New maps need a default source; imported source records retain their
    // own locations, qualifiers and positions in the feature table.
    if (!plasmid.features.some((feat) => feat.type === "source")) {
      lines.push(`     source          1..${plasmid.length}`);
      lines.push('                     /organism="synthetic construct"');
      lines.push('                     /mol_type="other DNA"');
    }

    for (const feat of plasmid.features) {
      if (feat.type === "source") {
        // If the user's plasmid already has a `source` feature
        // (carried over from an imported GenBank record), prefer its organism +
        // mol_type over the synthetic defaults. These are retained as JSON-backed
        // qualifier markers so embedded quotes and repeated values remain lossless.
        const existingSource = feat;
        const retainedSourceQualifiers = genBankQualifiersFromNotes(existingSource?.notes);
        const organism =
          retainedSourceQualifiers.find(([qualifier]) => qualifier === "organism")?.[1] ??
          legacySourceQualifierFromNotes(existingSource?.notes, "organism") ??
          "synthetic construct";
        const molType =
          retainedSourceQualifiers.find(([qualifier]) => qualifier === "mol_type")?.[1] ??
          legacySourceQualifierFromNotes(existingSource?.notes, "mol_type") ??
          "other DNA";

        lines.push(`     source          ${formatLocation(feat, plasmid)}`);
        lines.push(`                     /organism="${gbEscape(organism)}"`);
        lines.push(`                     /mol_type="${gbEscape(molType)}"`);
        const sourceVisibleNote = visibleSourceFeatureNotes(existingSource?.notes);
        if (sourceVisibleNote) {
          lines.push(`                     /note="${gbEscape(sourceVisibleNote)}"`);
        }
        let organismConsumed = false;
        let molTypeConsumed = false;
        for (const [qualifier, value, kind] of retainedSourceQualifiers) {
          if (qualifier.startsWith("molbio_")) {
            continue;
          }
          if (qualifier === "organism" && !organismConsumed) {
            organismConsumed = true;
            continue;
          }
          if (qualifier === "mol_type" && !molTypeConsumed) {
            molTypeConsumed = true;
            continue;
          }
          lines.push(formatQualifierLine(qualifier, value, kind));
        }
        for (const malformedKey of malformedQualifierKeysFromNotes(existingSource.notes)) {
          lines.push(formatQualifierLine("molbio_malformed_qualifier", malformedKey));
        }
        continue;
      }

      const locationStr = formatLocation(feat, plasmid);
      const originalKey = originalGenBankKeyFromNotes(feat.notes);
      const key = originalKey && canonicalType(mapGenbankKeyToType(originalKey)) === canonicalType(feat.type)
        ? originalKey
        : mapTypeToGenbankKey(feat.type);

      // Key at column 5, location at column 21, padded to 16 chars key field.
      const keyPadded = ("     " + key).padEnd(21);
      const featureLineStart = lines.length;
      lines.push(`${keyPadded}${locationStr}`);

      // /note qualifier — preserve free-text annotation captured by the
      // parser so round-trips (parseGenBank → plasmidToGenBank → parseGenBank)
      // don't silently drop the user's prose. We emit a single-line value;
      // GenBank's 80-col convention is widely violated and our parser does
      // not enforce it, so a single line is safest for fidelity.
      const autoSource = feat.notes?.match(/^auto-annotate:(built-in|custom)$/m)?.[1];
      const autoKey = feat.notes?.match(/^auto-annotate-library-key:([0-9a-f]{16})$/m)?.[1];
      const autoVariant = autoAnnotateVariantLabel(feat.notes);
      const visibleNotes = stripGenBankMetadataNotes(stripFragmentFeatureEvidence(
        autoSource && autoKey ? visibleAutoAnnotateNotes(feat.notes) : feat.notes,
      ));
      const retainedQualifiers = genBankQualifiersFromNotes(feat.notes);
      // Preserve the name with a /label when the exported qualifiers would
      // infer a different name. String markers also cover older gene-first imports.
      const written = (notes: string[]): GenBankQualifiers =>
        [...notes.map((note): GenBankQualifier => ["note", note]), ...retainedQualifiers.filter(([qualifier]) => qualifier !== "label")];
      const visible = visibleNotes ? [visibleNotes] : [];
      const markers = feat.notes?.split(/\r?\n/);
      const stringMarker = markers?.includes(inferredLabelMarker(feat.name));
      const inferredLabel = (stringMarker && firstGivenName(key, written(visible), qualifierValues) === feat.name)
        || ((stringMarker || markers?.includes(inferredLabelMarker(feat.name, true)))
          && genBankFeatureName(key, written(autoSource && autoKey && filledValues(retainedQualifiers, "gene").length
            ? visibleNotes?.split("\n") ?? [] : visible)) === feat.name);
      if (!inferredLabel) lines.push(`                     /label="${gbEscape(feat.name)}"`);
      if (visibleNotes) {
        lines.push(`                     /note="${gbEscape(visibleNotes)}"`);
      }
      if (autoSource && autoKey) {
        lines.push(`                     /molbio_auto_annotate_source="${autoSource}"`);
        lines.push(`                     /molbio_auto_annotate_library_key="${autoKey}"`);
        if (autoVariant) lines.push(`                     /molbio_auto_annotate_variant="${autoVariant}"`);
      }

      // Restore qualifiers retained in machine-readable note metadata. This
      // is the least-lossy representation available without expanding the
      // shared Feature schema with a general qualifier bag. ApE colors are
      // emitted separately below, and private molbio_* values always come
      // from their typed Feature fields so they cannot be duplicated by a
      // stale or user-authored metadata marker.
      for (const [qualifier, value, kind] of retainedQualifiers) {
        if (qualifier.startsWith("molbio_") || qualifier.startsWith("ApEinfo_")) continue;
        lines.push(formatQualifierLine(qualifier, value, kind));
      }

      // Preserve the exact imported ApE color qualifier shape when metadata
      // is available. This keeps reverse-color-only annotations meaningful
      // and does not invent a forward color. New in-app features retain the
      // conventional paired forward/reverse export.
      const retainedApeColors = retainedQualifiers.filter(([qualifier]) =>
        qualifier === "ApEinfo_fwdcolor" ||
        qualifier === "ApEinfo_revcolor" ||
        qualifier === "ApEinfo_color"
      );
      const importedColor = firstQualifier(retainedApeColors, "ApEinfo_fwdcolor")
        ?? firstQualifier(retainedApeColors, "ApEinfo_revcolor")
        ?? firstQualifier(retainedApeColors, "ApEinfo_color");
      if (retainedApeColors.length > 0 && feat.color === importedColor) {
        for (const [qualifier, value, kind] of retainedApeColors) {
          lines.push(formatQualifierLine(qualifier, value, kind));
        }
      } else if (feat.color) {
        lines.push(`                     /ApEinfo_fwdcolor="${gbEscape(feat.color)}"`);
        lines.push(`                     /ApEinfo_revcolor="${gbEscape(feat.color)}"`);
      }

      // Private molbio_* qualifiers: preserve schema fields
      // that have no canonical GenBank qualifier so a GenBank export → import
      // round-trip doesn't silently drop them. Parsed back below.
      if (feat.id) {
        lines.push(`                     /molbio_id="${gbEscape(feat.id)}"`);
      }
      if (feat.shape) {
        lines.push(`                     /molbio_shape="${gbEscape(feat.shape)}"`);
      }
      if (feat.uniprot) {
        lines.push(`                     /molbio_uniprot="${gbEscape(feat.uniprot)}"`);
      }
      if (feat.source) {
        lines.push(`                     /molbio_source="${gbEscape(feat.source)}"`);
      }
      for (const malformedKey of malformedQualifierKeysFromNotes(feat.notes)) {
        lines.push(formatQualifierLine("molbio_malformed_qualifier", malformedKey));
      }
      if (includeSequence && options.includeFragmentEvidence !== false && readFragmentFeatureEvidence(feat, plasmid.sequence ?? "")) {
        const saved = JSON.stringify({ version: 1, notes: feat.notes, source: feat.source,
          projectionRevision: fragmentProjectionRevision(locationStr, parseQualifiers(lines.slice(featureLineStart + 1)).qualifiers) })
          .replace(/[\u007f-\u009f\u2028\u2029]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
        const encoded = "base64url:" + btoa(Array.from(new TextEncoder().encode(saved), byte => String.fromCharCode(byte)).join(""))
          .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        if (encoded.length <= 16384) lines.push(formatQualifierLine("molbio_fragment_annotation", encoded));
      }
    }
  }

  if (includeFeatures && plasmid.multipart) {
    if (plasmid.multipart.status !== "active" || !multipartBindingMatches(plasmid)) {
      throw new Error("Multipart annotations are inactive; export the original or delete the multipart: line from the plasmid block (the original stays in the archive).");
    }
    for (const feature of activeMultipartFeatures(plasmid)) {
      let location = `join(${feature.parts.map(([a, b], i) => {
        const part = `${a}..${b}`;
        return feature.partStrands?.[i] === -1 ? `complement(${part})` : part;
      }).join(",")})`;
      if (feature.strand === -1) location = `complement(${location})`;
      lines.push(("     " + feature.key).padEnd(21) + location);
      const claimsProtein = feature.key.toLowerCase() === "cds"
        && feature.qualifiers.some(([key]) => ["translation", "protein_id"].includes(key.toLowerCase()));
      // Check the ordered, strand-aware join against the retained claims.
      // Keep the import intact so the original record remains recoverable.
      const translated = claimsProtein ? translateMultipartFeature(plasmid, feature, { bindingVerified: true }) : undefined;
      const quarantine = translated && (!translated.ok || !translated.protein.replace(/\*$/, "")
        || !translated.protein.endsWith("*")
        || translated.protein.slice(0, -1).includes("*"));
      for (const [key, value, kind] of feature.qualifiers) {
        if (quarantine && ["translation", "protein_id"].includes(key.toLowerCase())) continue;
        lines.push(formatQualifierLine(key, value, kind));
      }
      lines.push(formatQualifierLine("molbio_id", feature.id));
    }
  }

  if (includeSequence) {
    // ── ORIGIN ───────────────────────────────────────────────────────────
    lines.push("ORIGIN");
    if (plasmid.sequence) {
      const seq = plasmid.sequence.toLowerCase();
      for (let pos = 0; pos < seq.length; pos += originLineWidth) {
        const lineNum = String(pos + 1).padStart(9);
        const chunk = seq.slice(pos, pos + originLineWidth);
        // Split into groups of 10 separated by spaces.
        const groups: string[] = [];
        for (let g = 0; g < chunk.length; g += 10) {
          groups.push(chunk.slice(g, g + 10));
        }
        lines.push(`${lineNum} ${groups.join(" ")}`);
      }
    }
  }

  lines.push("//");
  const output = lines.join("\n") + "\n";
  return includeSequence && options.includeFragmentEvidence !== false ? output : stripPublicFragmentEvidence(output);
}

/**
 * Format a feature's location string for the FEATURES table.
 * Handles:
 *   - Simple forward:       1..100
 *   - Simple complement:    complement(1..100)
 *   - Origin-wrapping:      join(start..len,1..end) or complement(join(...))
 *   - Unstranded:           treated as forward
 */
function formatLocation(feat: Feature, plasmid: Plasmid): string {
  const isWrap = feat.start > feat.end && plasmid.topology === "circular";
  const partial = genBankPartialEnds(plasmid, feat);
  // An unresolvable imported partial boundary is explicitly uncertain at both
  // current ends, not silently promoted to a complete CDS. Sanitizer adds the
  // visible warning and removes its active protein claim before this writer.
  const lowPartial = partial.unknown || (feat.strand === -1 ? partial.partial3 : partial.partial5);
  const highPartial = partial.unknown || (feat.strand === -1 ? partial.partial5 : partial.partial3);
  const start = `${lowPartial ? "<" : ""}${feat.start}`;
  const end = `${highPartial ? ">" : ""}${feat.end}`;
  let inner: string;

  if (isWrap) {
    // Origin-spanning: join from start to end of plasmid, then 1 to end.
    inner = `join(${start}..${plasmid.length},1..${end})`;
  } else {
    inner = `${start}..${end}`;
  }

  if (feat.strand === -1) {
    return `complement(${inner})`;
  }
  return inner;
}

/**
 * Map our internal feature type vocabulary back to the canonical GenBank
 * feature key. Inverse of mapGenbankKeyToType.
 */
function mapTypeToGenbankKey(type: string): string {
  const map: Record<string, string> = {
    CDS: "CDS",
    gene: "gene",
    promoter: "promoter",
    terminator: "terminator",
    RBS: "RBS",
    rep_origin: "rep_origin",
    primer_bind: "primer_bind",
    protein_bind: "protein_bind",
    regulatory: "regulatory",
    polyA_signal: "polyA_signal",
    enhancer: "enhancer",
    source: "source",
    misc_feature: "misc_feature",
    misc_recomb: "misc_recomb",
    misc_RNA: "misc_RNA",
    mRNA: "mRNA",
    tRNA: "tRNA",
    rRNA: "rRNA",
    mobile_element: "mobile_element",
    sig_peptide: "sig_peptide",
    mat_peptide: "mat_peptide",
  };
  return map[type] ?? "misc_feature";
}

function originalGenBankKeyFromNotes(notes: string | undefined): string | undefined {
  const match = notes?.match(/\[GenBank feature key: ([^\]\r\n]+)\]/);
  return match && GENBANK_FEATURE_KEY_PATTERN.test(match[1]) ? match[1] : undefined;
}

function stripGenBankMetadataNotes(notes: string | undefined): string | undefined {
  if (!notes) return undefined;
  const visible = notes
    .split(/\r?\n/)
    .filter((line) => {
      const match = line.match(/^\[GenBank feature key: ([^\]]+)\]$/);
      return !(match && GENBANK_FEATURE_KEY_PATTERN.test(match[1]));
    })
    .filter((line) => !/^\[GenBank qualifier: .+\]$/.test(line))
    // The next import binds its actual table/DNA, never a /note certificate.
    .filter((line) => line !== GENBANK_UNVERIFIED_NOTICE)
    .filter((line) => !line.startsWith("[GenBank inferred label: "))
    .filter((line) => !line.startsWith("[GenBank coding context: "))
    .filter((line) => !line.startsWith("[GenBank malformed qualifier: "))
    .filter((line) => !line.startsWith("[MolBio clipped CDS: "))
    .join("\n")
    .trim();
  return visible || undefined;
}

function malformedQualifierKeysFromNotes(notes: string | undefined): string[] {
  if (!notes) return [];
  return [...new Set(notes.split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^\[GenBank malformed qualifier: (.+)\]$/);
    if (!match) return [];
    try {
      const key: unknown = JSON.parse(match[1]);
      return typeof key === "string" && GENBANK_FEATURE_KEY_PATTERN.test(key) ? [key] : [];
    } catch {
      return [];
    }
  }))];
}

function legacySourceQualifierFromNotes(
  notes: string | undefined,
  qualifier: "organism" | "mol_type",
): string | undefined {
  if (!notes) return undefined;
  const escaped = qualifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\s)${escaped}="([^"]*)"`).exec(notes);
  return match?.[1];
}

function visibleSourceFeatureNotes(notes: string | undefined): string | undefined {
  const visible = stripGenBankMetadataNotes(notes);
  if (!visible) return undefined;
  const prose = visible
    .split(/\r?\n/)
    .map((line) => line
      .replace(/^(?:organism|mol_type)="[^"]*"\s*/g, "")
      .replace(/^(?:organism|mol_type)="[^"]*"\s*/g, ""))
    .filter((line) => line.trim().length > 0)
    .join("\n")
    .trim();
  return prose || undefined;
}

function validateGenBankPlasmid(plasmid: Plasmid): void {
  if (plasmid && Array.isArray(plasmid.features)) assertNoMultipartProjections(plasmid.features);
  if (!plasmid || typeof plasmid !== "object") {
    throw new TypeError("GenBank export requires a plasmid object.");
  }
  if (typeof plasmid.name !== "string" || !plasmid.name.trim()) {
    throw new RangeError("GenBank export requires a non-empty plasmid name.");
  }
  if (!Number.isSafeInteger(plasmid.length) || plasmid.length < 1) {
    throw new RangeError("GenBank export requires a positive safe-integer plasmid length.");
  }
  if (plasmid.topology !== "linear" && plasmid.topology !== "circular") {
    throw new RangeError("GenBank export requires topology to be linear or circular.");
  }
  if (!Array.isArray(plasmid.features)) {
    throw new TypeError("GenBank export requires features to be an array.");
  }
  if (plasmid.sequence !== undefined) {
    if (typeof plasmid.sequence !== "string") {
      throw new TypeError("GenBank export sequence must be a string when provided.");
    }
    if (plasmid.sequence.length !== plasmid.length) {
      throw new RangeError(
        `GenBank export requires sequence length (${plasmid.sequence.length}) to match plasmid length (${plasmid.length}).`,
      );
    }
    if (!/^[ACGTNRYSWKMBDHV]*$/i.test(plasmid.sequence)) {
      throw new RangeError("GenBank export sequence must contain only DNA IUPAC characters.");
    }
  }
  for (const feature of plasmid.features) {
    if (!feature || typeof feature !== "object") {
      throw new TypeError("GenBank export features must be objects.");
    }
    if (typeof feature.name !== "string" || !feature.name.trim()) {
      throw new RangeError("GenBank export feature names must not be empty.");
    }
    if (typeof feature.type !== "string" || !feature.type.trim()) {
      throw new RangeError(`GenBank export feature "${feature.name}" must have a non-empty type.`);
    }
    if (feature.strand !== 1 && feature.strand !== -1 && feature.strand !== 0) {
      throw new RangeError(`GenBank export feature "${feature.name}" has invalid strand ${String(feature.strand)}.`);
    }
    for (const field of ["id", "notes", "color", "shape", "uniprot", "source"] as const) {
      const value = feature[field];
      if (value !== undefined && typeof value !== "string") {
        throw new TypeError(`GenBank export feature "${feature.name}" field ${field} must be a string.`);
      }
    }
    if (
      !Number.isSafeInteger(feature.start) ||
      !Number.isSafeInteger(feature.end) ||
      feature.start < 1 ||
      feature.end < 1 ||
      feature.start > plasmid.length ||
      feature.end > plasmid.length ||
      (plasmid.topology === "linear" && feature.start > feature.end)
    ) {
      throw new RangeError(
        `GenBank export feature "${feature.name}" has invalid coordinates ${feature.start}..${feature.end} for a ${plasmid.length}-bp ${plasmid.topology} construct.`,
      );
    }
  }
}

function validateGenBankSerializeOptions(options: GenBankSerializeOptions): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("GenBank export options must be an object.");
  }
  for (const field of ["comment", "accession", "definition", "locusName"] as const) {
    const value = options[field];
    if (value !== undefined && typeof value !== "string") {
      throw new TypeError(`GenBank ${field} option must be a string.`);
    }
  }
  for (const field of ["includeFeatures", "includeSequence", "includeFragmentEvidence"] as const) {
    const value = options[field];
    if (value !== undefined && typeof value !== "boolean") {
      throw new TypeError(`GenBank ${field} option must be boolean.`);
    }
  }
  if (options.lineWidth !== undefined && !Number.isFinite(options.lineWidth)) {
    throw new RangeError("GenBank lineWidth option must be a finite number.");
  }
}

function normalizeGenBankHeaderText(value: string, field: string): string {
  const normalized = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, " ")
    .trim();
  if (!normalized) throw new RangeError(`GenBank ${field} must not be empty.`);
  return normalized;
}

function normalizeGenBankAccession(value: string): string {
  const accession = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(accession)) {
    throw new RangeError(
      "GenBank ACCESSION must be a single ASCII token (letters, digits, '.', '-' or '_').",
    );
  }
  return accession;
}

/** Emit a conservative ASCII token suitable for the LOCUS identifier field. */
function safeLocusToken(value: string): string {
  const safe = value
    .trim()
    .replace(/\s+/g, "_")
    .replace(/[^A-Za-z0-9_.-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/_+$/, "");
  return safe || "MOLBIO";
}

/**
 * Escape a string for use inside a GenBank double-quoted qualifier value.
 * GenBank convention: double quotes inside a value are escaped as two double
 * quotes (""). Newlines become spaces.
 */
function gbEscape(v: string): string {
  return v
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, " ")
    .replace(/"/g, '""');
}

function formatQualifierLine(
  qualifier: string,
  value: string,
  kind?: "flag",
): string {
  if (qualifier === "molbio_fragment_annotation" && kind !== "flag") {
    const text = `/${qualifier}="${gbEscape(value)}"`;
    return (text.match(/.{1,58}/g) ?? [text]).map(chunk => `                     ${chunk}`).join("\n");
  }
  if (/^(codon_start|transl_table)$/i.test(qualifier) && /^\d+$/.test(value) && kind !== "flag") {
    return `                     /${qualifier}=${value}`;
  }
  if (qualifier.toLowerCase() === "translation" && kind !== "flag") {
    // Protein residues concatenate across lines; unlike prose, no separator
    // belongs in the value. Normalize legacy notes before wrapping at 80 cols.
    const text = `/translation="${gbEscape(value.replace(/\s+/g, ""))}"`;
    return (text.match(/.{1,59}/g) ?? [text]).map((chunk) => `                     ${chunk}`).join("\n");
  }
  return kind === "flag"
    ? `                     /${qualifier}`
    : `                     /${qualifier}="${gbEscape(value)}"`;
}

/**
 * Wrap long text for multi-line GenBank record fields. The first line is
 * returned without a prefix (caller adds it). Continuation lines are indented
 * to `indent` spaces.
 */
function wrapText(text: string, indent: number, maxWidth: number): string {
  const pad = " ".repeat(indent);
  const words = text.split(/\s+/);
  const resultLines: string[] = [];
  let current = "";
  for (const word of words) {
    if (current.length === 0) {
      current = word;
    } else if (current.length + 1 + word.length <= maxWidth) {
      current += " " + word;
    } else {
      resultLines.push(current);
      current = pad + word;
    }
  }
  if (current) resultLines.push(current);
  return resultLines.join("\n");
}

function clampInteger(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** JSON-stringify wrap that also handles undefined safely. */
function jsonSafe(v: string | undefined): string {
  return JSON.stringify(v ?? "");
}
