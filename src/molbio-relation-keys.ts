/**
 * molbio-relation-keys.ts — Single source of truth for the frontmatter relation
 * vocabulary that MolBio's graph engines parse.
 *
 * Why this module exists
 * ──────────────────────
 * If each collector kept its own (slightly different) list of relation keys,
 * frontmatter written by one writer (e.g. plasmid notes carrying
 * `parent: "[[X]]"` or `molbio-parent-plasmid: "[[X]]"`) would be
 * invisible to engines whose collector did not include that exact key. This
 * module unifies the vocabulary so every reader understands every dialect
 * MolBio's writers emit, and so any future writer/reader pair stays in sync
 * by importing from one place.
 *
 * Read tolerance vs. write canonical
 * ──────────────────────────────────
 * Engines should be PERMISSIVE on read (accept many synonyms — keeps legacy
 * notes parsing) and STRICT on write (always emit the canonical key the rest
 * of the ecosystem expects — Bases, Dataview, native Graph). The
 * `CANONICAL_*_KEY` constants are the one key each writer should emit;
 * the `*_KEYS` arrays are the read-tolerance vocabularies.
 */

import { listMolBioSchemas } from "./molbio-schema-registry";

// ────────────────────────────────────────────────────────────────────────────
// Read vocabularies — accept every synonym MolBio writers have emitted
// historically OR that user-authored notes might use.
// ────────────────────────────────────────────────────────────────────────────

/** Plasmid → parent plasmid lineage links. */
export const PARENT_KEYS = [
  "molbio-parent-notes",
  "parents",
  "parent",
  "molbio-parent-plasmid",
  "molbio-parent-ids",
] as const;

/** Construct → derivation source (cloning op output). */
export const DERIVED_KEYS = [
  "molbio-derived-from",
  "derivedFrom",
  "derived",
] as const;

/** Note → upstream source note / URL / path. */
export const SOURCE_KEYS = [
  "molbio-source-note",
  "molbio-source-url",
  "source_note",
  "source_path",
  "source",
  "sources",
  "source_plasmid",
  "source_plasmid_id",
  "import_source",
] as const;

/** Plasmid → list of inventory stock ids ("inventory-stocks"). */
export const STOCK_KEYS = [
  "inventory-stocks",
  "inventoryStocks",
  "inventory_stocks",
] as const;

/** Inventory → its parent plasmid (reverse of STOCK_KEYS). */
export const PLASMID_LINK_KEYS = [
  "plasmid-path",
  "plasmidPath",
  "plasmid_path",
  "plasmid",
  "linked-plasmid",
] as const;

/** Inventory item → parent inventory item (oligo from primer-set, etc). */
export const DERIVATIVE_KEYS = [
  "derivativeOf",
  "derivative_of",
  "parentPath",
  "parent",
] as const;

/** Construct → primers used. */
export const PRIMER_KEYS = [
  "molbio-primers-used",
  "primers",
  "primers_used",
] as const;

/** Operation report → input notes consumed. */
export const OP_INPUT_KEYS = [
  "molbio-operation-inputs",
  "inputs",
] as const;

/** Operation report → output note produced. */
export const OP_OUTPUT_KEYS = [
  "molbio-operation-output",
  "molbio-output-note",
  "output",
] as const;

/** Assembly-level note → input part notes consumed by this level. */
export const ENTRY_PART_KEYS = [
  "entry-parts",
  "entryParts",
  "input-parts",
  "inputParts",
] as const;

/** Assembly-level note → output part / construct notes produced by this level. */
export const OUTPUT_PART_KEYS = [
  "output-parts",
  "outputParts",
  "outputs",
] as const;

/** Assembly-level note → child assembly-level notes. */
export const CHILD_LEVEL_KEYS = [
  "child-levels",
  "childLevels",
  "child-level",
  "childLevel",
] as const;

/** Operation kind / status. */
export const OPERATION_KEYS = [
  "molbio-operation",
  "operation",
  "operation_status",
  "molbio-operation-status",
] as const;

/** Note role / kind classification keys. */
export const KIND_KEYS = [
  "molbio-kind",
  "molbio-graph-role",
  "molbio-node-role",
  "molbio-role",
] as const;

/** Verification report links. */
export const REPORT_KEYS = [
  "molbio-verification-report",
  "molbio-report-path",
] as const;

/** Sanger / verification trace links. */
export const TRACE_KEYS = ["molbio-verification-trace"] as const;

/** Output artifacts (exports, generated files). */
export const ARTIFACT_KEYS = [
  "artifacts",
  "molbio-artifacts",
  "molbio-export-path",
  "molbio-output-path",
] as const;

/** Evidence / supporting notes. */
export const EVIDENCE_KEYS = ["evidence", "molbio-evidence"] as const;

/** Materials / samples used. */
export const MATERIAL_KEYS = ["materials", "samples"] as const;

/** Protein note linkage (translation result). */
export const PROTEIN_KEYS = ["molbio-protein-note"] as const;

/** Citation / external reference keys. */
export const REFERENCE_KEYS = [
  "reference",
  "references",
  "citation",
  "citations",
  "molbio-citation",
  "molbio-citations",
  "molbio-reference",
  "molbio-references",
  "molbio-verification-reference",
] as const;

/**
 * Reverse verification link (plasmid → MSA notes that verify it).
 * Lives on plasmid notes as a list of MSA note paths. Set-semantics: each
 * MSA path appears at most once.
 */
export const VERIFICATIONS_KEYS = [
  "verifications",
  "molbio-verifications",
] as const;

/**
 * Forward verification link (MSA note → plasmid it was built
 * against). Lives on MSA notes as a single string (path of the anchor
 * plasmid resolved at Mark-Verified time).
 */
export const BUILT_AGAINST_KEYS = [
  "built_against",
  "builtAgainst",
  "molbio-built-against",
] as const;

/**
 * Per-read quality snapshot recorded on Mark Verified click.
 * Captures total reads, total bp, per-read mean Phred quality, count of
 * reads with mean Q ≥ 20, and the anchor template name. Recorded once at
 * verification time so downstream provenance + plasmid-side surfaces can
 * answer "how good were the reads when this plasmid was verified?" without
 * re-parsing the MSA codeblock. Single canonical key — written as an object
 * value on the MSA note. The read tolerance accepts kebab + camel + snake
 * casings users hand-edit into.
 */
export const MSA_VERIFICATION_SNAPSHOT_KEYS = [
  "molbio-msa-verification-snapshot",
  "molbioMsaVerificationSnapshot",
  "molbio_msa_verification_snapshot",
] as const;

/**
 * Single canonical key the snapshot is written under. The
 * companion `molbio-msa-verified-at` timestamp is already written by
 * `writeMsaBuiltAgainst` (see vault-metadata.ts). Snapshot is a sibling
 * structured field — it is intentionally NOT promoted to a relation kind
 * because the value is a record, not a path / list of paths.
 */
export const CANONICAL_MSA_VERIFICATION_SNAPSHOT_KEY =
  "molbio-msa-verification-snapshot";

// ────────────────────────────────────────────────────────────────────────────
// Canonical write keys — the ONE key writers should emit per relation kind.
// Used to align all writers, and by the reconcile-frontmatter command
// to canonicalize legacy notes.
// ────────────────────────────────────────────────────────────────────────────

export const CANONICAL_PARENT_KEY = "molbio-parent-notes";
export const CANONICAL_DERIVED_KEY = "molbio-derived-from";
export const CANONICAL_SOURCE_KEY = "molbio-source-note";
export const CANONICAL_STOCK_KEY = "inventory-stocks";
export const CANONICAL_PLASMID_LINK_KEY = "plasmid-path";
export const CANONICAL_KIND_KEY = "molbio-kind";
export const CANONICAL_PRIMER_KEY = "molbio-primers-used";
export const CANONICAL_OP_INPUT_KEY = "molbio-operation-inputs";
export const CANONICAL_OP_OUTPUT_KEY = "molbio-operation-output";
export const CANONICAL_ENTRY_PART_KEY = "entry-parts";
export const CANONICAL_OUTPUT_PART_KEY = "output-parts";
export const CANONICAL_CHILD_LEVEL_KEY = "child-levels";
export const CANONICAL_OPERATION_KEY = "molbio-operation";
export const CANONICAL_DERIVATIVE_KEY = "derivativeOf";
export const CANONICAL_TRACE_KEY = "molbio-verification-trace";
export const CANONICAL_REPORT_KEY = "molbio-verification-report";
export const CANONICAL_REFERENCE_KEY = "molbio-references";
/** Canonical write key for reverse verification links on plasmid notes. */
export const CANONICAL_VERIFICATIONS_KEY = "verifications";
/** Canonical write key for the MSA→plasmid forward link on MSA notes. */
export const CANONICAL_BUILT_AGAINST_KEY = "built_against";

// ────────────────────────────────────────────────────────────────────────────
// Relation-kind dispatch
// ────────────────────────────────────────────────────────────────────────────

export type RelationKind =
  | "parent"
  | "derived"
  | "source"
  | "stock"
  | "plasmid-link"
  | "derivative"
  | "primer"
  | "op-input"
  | "op-output"
  | "entry-part"
  | "output-part"
  | "child-level"
  | "operation"
  | "kind"
  | "report"
  | "trace"
  | "artifact"
  | "evidence"
  | "material"
  | "protein"
  | "reference"
  | "verifications"
  | "built-against";

export const KEYS_BY_KIND: Readonly<Record<RelationKind, readonly string[]>> = {
  parent: PARENT_KEYS,
  derived: DERIVED_KEYS,
  source: SOURCE_KEYS,
  stock: STOCK_KEYS,
  "plasmid-link": PLASMID_LINK_KEYS,
  derivative: DERIVATIVE_KEYS,
  primer: PRIMER_KEYS,
  "op-input": OP_INPUT_KEYS,
  "op-output": OP_OUTPUT_KEYS,
  "entry-part": ENTRY_PART_KEYS,
  "output-part": OUTPUT_PART_KEYS,
  "child-level": CHILD_LEVEL_KEYS,
  operation: OPERATION_KEYS,
  kind: KIND_KEYS,
  report: REPORT_KEYS,
  trace: TRACE_KEYS,
  artifact: ARTIFACT_KEYS,
  evidence: EVIDENCE_KEYS,
  material: MATERIAL_KEYS,
  protein: PROTEIN_KEYS,
  reference: REFERENCE_KEYS,
  verifications: VERIFICATIONS_KEYS,
  "built-against": BUILT_AGAINST_KEYS,
};

export const CANONICAL_KEY_BY_KIND: Readonly<
  Partial<Record<RelationKind, string>>
> = {
  parent: CANONICAL_PARENT_KEY,
  derived: CANONICAL_DERIVED_KEY,
  source: CANONICAL_SOURCE_KEY,
  stock: CANONICAL_STOCK_KEY,
  "plasmid-link": CANONICAL_PLASMID_LINK_KEY,
  derivative: CANONICAL_DERIVATIVE_KEY,
  primer: CANONICAL_PRIMER_KEY,
  "op-input": CANONICAL_OP_INPUT_KEY,
  "op-output": CANONICAL_OP_OUTPUT_KEY,
  "entry-part": CANONICAL_ENTRY_PART_KEY,
  "output-part": CANONICAL_OUTPUT_PART_KEY,
  "child-level": CANONICAL_CHILD_LEVEL_KEY,
  operation: CANONICAL_OPERATION_KEY,
  kind: CANONICAL_KIND_KEY,
  trace: CANONICAL_TRACE_KEY,
  report: CANONICAL_REPORT_KEY,
  reference: CANONICAL_REFERENCE_KEY,
  verifications: CANONICAL_VERIFICATIONS_KEY,
  "built-against": CANONICAL_BUILT_AGAINST_KEY,
};

/**
 * Graph readers collect related facts from KEYS_BY_KIND, but those fields are
 * not always aliases. Reconciliation may only compare fields that describe
 * the same value. In particular, kind is a note type, graph/node role is a
 * graph presentation role, operation status is not an operation name, and a
 * source URL or import label is not a source note.
 */
export const RECONCILABLE_KEYS_BY_KIND: Readonly<Partial<Record<RelationKind, readonly string[]>>> = {
  parent: ["molbio-parent-notes", "parents", "parent", "molbio-parent-plasmid"],
  source: ["molbio-source-note", "source_note"],
  "plasmid-link": ["plasmid-path", "plasmidPath", "plasmid_path"],
  derivative: ["derivativeOf", "derivative_of", "parentPath"],
  "op-output": ["molbio-operation-output", "molbio-output-note"],
  "output-part": ["output-parts", "outputParts"],
  operation: ["molbio-operation", "operation"],
  kind: ["molbio-kind"],
  report: ["molbio-verification-report"],
  reference: ["molbio-references", "references", "molbio-reference"],
};

function reconcilableKeys(kind: RelationKind): readonly string[] {
  return RECONCILABLE_KEYS_BY_KIND[kind] ?? KEYS_BY_KIND[kind];
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Set of every read-vocabulary key. Useful for "is this a relation key?"
 * tests in tooling. Note: this OMITS plain `kind` / `type` because they are
 * too generic — they show up in non-MolBio Obsidian frontmatter all the time.
 * If you want to test for kind specifically, query KIND_KEYS directly.
 */
const ALL_RELATION_KEYS = new Set<string>([
  ...PARENT_KEYS,
  ...DERIVED_KEYS,
  ...SOURCE_KEYS,
  ...STOCK_KEYS,
  ...PLASMID_LINK_KEYS,
  ...DERIVATIVE_KEYS,
  ...PRIMER_KEYS,
  ...OP_INPUT_KEYS,
  ...OP_OUTPUT_KEYS,
  ...ENTRY_PART_KEYS,
  ...OUTPUT_PART_KEYS,
  ...CHILD_LEVEL_KEYS,
  ...OPERATION_KEYS,
  ...KIND_KEYS,
  ...REPORT_KEYS,
  ...TRACE_KEYS,
  ...ARTIFACT_KEYS,
  ...EVIDENCE_KEYS,
  ...MATERIAL_KEYS,
  ...PROTEIN_KEYS,
  ...REFERENCE_KEYS,
  ...VERIFICATIONS_KEYS,
  ...BUILT_AGAINST_KEYS,
]);

export function isFrontmatterRelationKey(key: string): boolean {
  return ALL_RELATION_KEYS.has(key);
}

/** Read the first non-empty raw value across the keys for a given relation kind. */
export function readRelation(
  fm: Record<string, unknown> | null | undefined,
  kind: RelationKind,
): unknown {
  if (!fm) return undefined;
  for (const key of KEYS_BY_KIND[kind]) {
    const val = fm[key];
    if (val !== undefined && val !== null && val !== "") return val;
  }
  return undefined;
}

/**
 * Read all values across the keys for a given relation kind. Strings only;
 * arrays are flattened; non-strings dropped. Returns deduplicated, in
 * first-encountered order. Used by collectors that want to merge multiple
 * synonym keys into one canonical list.
 */
export function readAllRelation(
  fm: Record<string, unknown> | null | undefined,
  kind: RelationKind,
): readonly string[] {
  return readAllRelationFromKeys(fm, KEYS_BY_KIND[kind]);
}

/**
 * Same as readAllRelation, but takes a custom keys array. Useful when the
 * caller wants a unioned view across multiple kinds (e.g. parent + derived).
 */
export function readAllRelationFromKeys(
  fm: Record<string, unknown> | null | undefined,
  keys: readonly string[],
): readonly string[] {
  if (!fm) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    const val = fm[key];
    if (val == null) continue;
    if (Array.isArray(val)) {
      for (const v of val) {
        if (typeof v !== "string") continue;
        const t = v.trim();
        if (!t || seen.has(t)) continue;
        seen.add(t);
        out.push(t);
      }
    } else if (typeof val === "string") {
      const t = val.trim();
      if (!t || seen.has(t)) continue;
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

/**
 * Heuristic: does this string look like a free-form provenance label rather
 * than a vault link? Used to disambiguate the bare `source:` key, which is
 * sometimes a `[[wikilink]]` and sometimes a sentence describing where data
 * came from (e.g. "GenBank import", "MolBio translation").
 *
 * Returns true when the value has NO `/` separator AND looks sentence-like:
 * contains a space, an uppercase letter, OR known label keywords (import,
 * translation, copy, range, etc.). Anything ambiguous (single lowercase
 * token) is also treated as a label rather than risk a phantom node — the
 * caller already failed to resolve it through the lookup.
 *
 * Shared here so every collector applies the same disambiguation.
 */
export function looksLikeProvenanceLabel(value: string): boolean {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return false;
  if (trimmed.includes("/")) return false;
  if (/^https?:/i.test(trimmed)) return false;
  // Wikilink form `[[Foo]]` is always treated as a path attempt; if the lookup
  // fails for it, the caller can decide. Strip brackets first.
  const cleaned = stripWikiBrackets(trimmed);
  if (!cleaned) return false;
  if (cleaned.includes("/")) return false;
  if (/\s/.test(cleaned)) return true;
  if (/[A-Z]/.test(cleaned)) return true;
  if (/(import|translation|copy|range|export|reverse|compleme?nt|workbench|provenance|review)/i.test(cleaned)) return true;
  // Conservative default: treat unresolved single-word values as labels.
  return true;
}

function stripWikiBrackets(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("[[") && trimmed.endsWith("]]")) {
    return trimmed.slice(2, -2).trim();
  }
  return trimmed;
}

// ────────────────────────────────────────────────────────────────────────────
// Canonical projection
// ────────────────────────────────────────────────────────────────────────────

export interface ProjectCanonicalOptions {
  /**
   * When true, removes legacy synonym keys from the result after projecting
   * their values onto the canonical key. Default false (additive — keeps
   * legacy keys for backwards compatibility with older readers).
   */
  dropLegacy?: boolean;
  /**
   * Restrict the projection to a subset of relation kinds. Default: every
   * kind that has a canonical key.
   */
  kinds?: readonly RelationKind[];
}

/**
 * Walk a frontmatter object, find every legacy/synonym relation key, and
 * project its values onto the canonical write key for that relation kind.
 * Used by writers as a defensive last step ("normalize before write")
 * and by the reconcile-frontmatter command ("normalize on disk").
 *
 * Returns a NEW object — does not mutate the input.
 *
 * Example:
 *   projectCanonicalRelations({ "parent": "[[X]]", "molbio-parent-plasmid": "[[Y]]" })
 *   // → { "molbio-parent-notes": ["[[X]]", "[[Y]]"], "parent": "[[X]]", "molbio-parent-plasmid": "[[Y]]" }
 *
 *   projectCanonicalRelations({ "parent": "[[X]]" }, { dropLegacy: true })
 *   // → { "molbio-parent-notes": ["[[X]]"] }
 */
export function projectCanonicalRelations(
  fm: Record<string, unknown> | null | undefined,
  options: ProjectCanonicalOptions = {},
): Record<string, unknown> {
  if (!fm || typeof fm !== "object") return {};
  const out: Record<string, unknown> = { ...fm };
  const kindsToProject =
    options.kinds ??
    (Object.keys(CANONICAL_KEY_BY_KIND) as RelationKind[]);

  for (const kind of kindsToProject) {
    const canonicalKey = CANONICAL_KEY_BY_KIND[kind];
    if (!canonicalKey) continue;
    const synonyms = reconcilableKeys(kind);
    const values = readAllRelationFromKeys(fm, synonyms);
    if (values.length === 0) continue;

    // Single-value canonical keys (like molbio-kind) should stay scalar;
    // multi-value relation keys (like molbio-parent-notes) become arrays.
    const isMultiValue = canonicalKey === CANONICAL_PARENT_KEY
      || canonicalKey === CANONICAL_DERIVED_KEY
      || canonicalKey === CANONICAL_SOURCE_KEY
      || canonicalKey === CANONICAL_STOCK_KEY
      || canonicalKey === CANONICAL_PRIMER_KEY
      || canonicalKey === CANONICAL_OP_INPUT_KEY
      || canonicalKey === CANONICAL_ENTRY_PART_KEY
      || canonicalKey === CANONICAL_OUTPUT_PART_KEY
      || canonicalKey === CANONICAL_CHILD_LEVEL_KEY
      || canonicalKey === CANONICAL_VERIFICATIONS_KEY;

    out[canonicalKey] = isMultiValue ? values : values[0];

    if (options.dropLegacy) {
      for (const synonym of synonyms) {
        if (synonym !== canonicalKey) delete out[synonym];
      }
    }
  }

  return out;
}

/** A current writer's property cannot be treated as a stale synonym. */
const CURRENT_WRITE_KEYS = new Set([
  ...Object.values(CANONICAL_KEY_BY_KIND),
  ...listMolBioSchemas().flatMap((schema) => schema.fields.map((field) => field.key)),
  "source", "sources", // Current provenance and research-note fields.
]);

/**
 * Report only legacy values that disagree with a populated current key.
 * The current value wins; a legacy value alone is not actionable drift.
 */
export interface FrontmatterDriftEntry {
  kind: RelationKind;
  legacyKey: string;
  canonicalKey: string;
  value: unknown;
}

export function diagnoseFrontmatterDrift(
  fm: Record<string, unknown> | null | undefined,
): readonly FrontmatterDriftEntry[] {
  if (!fm || typeof fm !== "object") return [];
  const out: FrontmatterDriftEntry[] = [];
  for (const kind of Object.keys(CANONICAL_KEY_BY_KIND) as RelationKind[]) {
    const canonicalKey = CANONICAL_KEY_BY_KIND[kind];
    if (!canonicalKey) continue;
    if (fm[canonicalKey] === undefined || fm[canonicalKey] === null || fm[canonicalKey] === "") continue;
    const canonicalValues = new Set(readAllRelationFromKeys(fm, [canonicalKey]));
    for (const synonym of reconcilableKeys(kind)) {
      if (CURRENT_WRITE_KEYS.has(synonym)) continue;
      const value = fm[synonym];
      if (value == null || value === "") continue;
      const legacyValues = readAllRelationFromKeys(fm, [synonym]);
      const missing = legacyValues.filter((v) => !canonicalValues.has(v));
      if (missing.length === 0) continue;
      out.push({ kind, legacyKey: synonym, canonicalKey, value });
    }
  }
  return out;
}

/** Make legacy readers see the current value without changing the current key. */
export function reconcileFrontmatterDrift(
  fm: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!fm || typeof fm !== "object") return {};
  const updates = new Map<string, unknown>();
  for (const entry of diagnoseFrontmatterDrift(fm)) {
    const current = fm[entry.canonicalKey];
    for (const kind of Object.keys(CANONICAL_KEY_BY_KIND) as RelationKind[]) {
      const otherKey = CANONICAL_KEY_BY_KIND[kind];
      if (!otherKey || !reconcilableKeys(kind).includes(entry.legacyKey)) continue;
      const other = fm[otherKey];
      if (other === undefined || other === null || other === "") continue;
      if (JSON.stringify(other) !== JSON.stringify(current)) {
        throw new Error(`Multiple current keys disagree about ${entry.legacyKey}.`);
      }
    }
    updates.set(entry.legacyKey, current);
  }
  return { ...fm, ...Object.fromEntries(updates) };
}
