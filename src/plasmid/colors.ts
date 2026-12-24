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
 * Colours follow parse order, so inserting a feature shifts the colours
 * of subsequent features.
 */
export function colorVarForFeature(yamlIndex: number): string {
  const n = FEATURE_HUE_COUNT;
  const i = ((Math.trunc(yamlIndex) % n) + n) % n;
  return FEATURE_HUE_PALETTE[i];
}

/** `#rrggbb` as linear-light red, green and blue; null for any other form. */
function linearRgb(hex: string): number[] | null {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return null;
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
}

/**
 * A feature's own colour, never weaker on the page than its type's colour: when it is, it is darkened on a light
 * page, or lightened on a dark one, just as far as the type's colour. Its hue stays. A colour that is not
 * `#rrggbb` comes back as it is.
 */
export function ownColorAsStrongAsType(own: string, type: string, darkPage: boolean): string {
  const from = linearRgb(own);
  const to = linearRgb(type);
  if (!from || !to) return own;
  const luminance = (rgb: number[]): number => rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
  const end = darkPage ? 1 : 0;
  const share = (luminance(to) - luminance(from)) / (end - luminance(from));
  // Black on a light page has nothing darker to go to: the share is then infinite.
  if (!(share > 0) || !Number.isFinite(share)) return own;
  // Rounded towards black or white, so the result is never a shade short.
  const round = darkPage ? Math.ceil : Math.floor;
  return "#" + from.map((c) => c + (end - c) * share)
    .map((c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055))
    .map((c) => Math.min(255, Math.max(0, round(c * 255))).toString(16).padStart(2, "0")).join("");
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
