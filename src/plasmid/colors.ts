/**
 * Feature type → color mapping.
 *
 * The actual color values live in styles.css as CSS custom properties so
 * Obsidian's theme (light/dark) can re-skin the map without any JS work. This
 * module just maps a feature type to the right CSS variable name.
 *
 * If a feature has an explicit `color` field in the YAML, that wins over the
 * type-based palette and is applied directly in render.ts.
 */

/** All known canonical feature types. Anything else falls back to misc_feature. */
const KNOWN_TYPES = new Set([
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
]);

/**
 * Map a few common synonyms / alt-spellings onto canonical types.
 * GenBank uses snake_case but users often type natural English.
 */
const TYPE_ALIASES: Record<string, string> = {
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
};

/**
 * Normalize a user-supplied feature type to a canonical one.
 * Case-insensitive lookup; preserves the canonical casing of `KNOWN_TYPES`.
 */
export function canonicalType(rawType: string): string {
  if (!rawType) return "misc_feature";

  // Exact match against known canonical types (case-sensitive first).
  if (KNOWN_TYPES.has(rawType)) return rawType;

  // Case-insensitive match against known canonical types.
  for (const known of KNOWN_TYPES) {
    if (known.toLowerCase() === rawType.toLowerCase()) return known;
  }

  // Alias lookup.
  const lower = rawType.toLowerCase().trim();
  if (TYPE_ALIASES[lower]) return TYPE_ALIASES[lower];

  return "misc_feature";
}

/**
 * Normalize user-provided feature color overrides to a conservative CSS subset.
 *
 * Feature colors are rendered into SVG/CSS attributes, so generated or
 * bridge-provided values must not be able to smuggle url(), var(), control
 * characters, or other executable-looking CSS. Existing notes with unsupported
 * colors still parse; the override is simply ignored.
 */
export function normalizeFeatureColor(rawColor: unknown): string | undefined {
  if (typeof rawColor !== "string") return undefined;
  const color = rawColor.trim();
  if (!color || color.length > 64 || /[\u0000-\u001f\u007f]/.test(color)) return undefined;
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color)) {
    return color;
  }
  if (/^[a-zA-Z]{1,32}$/.test(color)) {
    const lower = color.toLowerCase();
    if (!["url", "var", "calc", "attr", "expression"].includes(lower)) return color;
  }
  return undefined;
}

/**
 * Get the CSS variable name to use for the fill color of a feature with the
 * given type. The variable is defined in styles.css with both light- and
 * dark-mode values.
 */
export function colorVarForType(rawType: string): string {
  const canonical = canonicalType(rawType);
  return `--molbio-color-${canonical}`;
}

/** Monotone's four feature classes by canonical type: a CDS, a regulatory element, an origin, the rest. */
export function featureClassForType(rawType: string): "cds" | "regulatory" | "origin" | "other" {
  const type = canonicalType(rawType);
  if (type === "CDS" || type === "gene") return "cds";
  if (type === "rep_origin") return "origin";
  return ["promoter", "terminator", "RBS", "regulatory", "enhancer", "protein_bind", "polyA_signal"].includes(type)
    ? "regulatory" : "other";
}

/**
 * Get a slightly darker stroke color variable for the same feature type.
 * Used for the 1-px outline on each arc.
 */
export function strokeVarForType(rawType: string): string {
  const canonical = canonicalType(rawType);
  return `--molbio-stroke-${canonical}`;
}

/**
 * Per-feature distinct-hue palette.  Two same-type
 * features (e.g. two CDS) would otherwise share one type colour; this palette gives every feature
 * its own hue.  These are CSS VARIABLE NAMES under the `--molbio-color-` family
 * (not literals) so (a) render.ts's existing `--molbio-color-`→`--molbio-stroke-`
 * swap yields a matching `--molbio-stroke-hue-*` outline for free, and (b) the
 * Monotone theme's token remap keeps per-feature colour grayscale with no new
 * `!important` rule (see the `--molbio-color-hue-*` block in styles.css mono).
 */
const FEATURE_HUE_COUNT = 12;
const FEATURE_HUE_PALETTE = Array.from(
  { length: FEATURE_HUE_COUNT },
  (_, i) => `--molbio-color-hue-${i}`,
);

/**
 * CSS variable name for a feature's per-feature fill colour, by its stable
 * feature index (`yamlIndex` — the feature's position in the parsed list, which
 * the circular + linear producers both pass, so the two maps agree on a hue).
 * Cycling the index guarantees neighbouring features are visually distinct (no
 * two of the first 12 collide), unlike a hash.  An explicit YAML `color:`
 * override still wins downstream via `colorOverride`.
 *
 * NOTE (tradeoff): colour is keyed on PARSE POSITION, so inserting a feature
 * mid-list shifts the colours after it.  Acceptable for now; a stable+distinct
 * assignment (greedy by start, or persisted per feature) is the follow-up.
 */
export function colorVarForFeature(yamlIndex: number): string {
  const n = FEATURE_HUE_COUNT;
  const i = ((Math.trunc(yamlIndex) % n) + n) % n;
  return FEATURE_HUE_PALETTE[i];
}

/**
 * The full list of canonical types in palette order. Used by styles.css
 * generation and (later) by a legend component.
 */
export const PALETTE_TYPES = [
  "CDS",
  "promoter",
  "terminator",
  "RBS",
  "rep_origin",
  "primer_bind",
  "protein_bind",
  "regulatory",
  "polyA_signal",
  "enhancer",
  "gene",
  "source",
  "misc_feature",
] as const;
