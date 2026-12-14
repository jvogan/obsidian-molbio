/**
 * feature-shapes.ts - Shared feature glyph resolution.
 *
 * `shape` is an optional, backward-compatible YAML field. Most notes should
 * omit it and let the renderer infer a useful glyph from feature type/name.
 * Explicit values are preserved by serializers when present and valid.
 */

import type { Feature, FeatureShape } from "./types";
import { canonicalType } from "./colors";

export const FEATURE_SHAPES: readonly FeatureShape[] = [
  "auto",
  "block",
  "arrow",
  "promoter",
  "terminator",
  "primer",
  "origin",
] as const;

const FEATURE_SHAPE_SET = new Set<string>(FEATURE_SHAPES);

export function normalizeFeatureShape(value: unknown): FeatureShape | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (FEATURE_SHAPE_SET.has(normalized)) return normalized as FeatureShape;
  return undefined;
}

export function inferFeatureShape(feature: Pick<Feature, "name" | "type" | "strand">): Exclude<FeatureShape, "auto"> {
  const type = canonicalType(String(feature.type ?? "misc_feature"));
  const name = String(feature.name ?? "").toLowerCase();
  if (type === "rep_origin" || /\b(ori|origin)\b/.test(name)) return "origin";
  if (type === "promoter") return "promoter";
  if (type === "terminator") return "terminator";
  if (type === "primer_bind") return "primer";
  if (type === "CDS" || type === "gene") return "arrow";
  return "block";
}

export function resolveFeatureShape(feature: Feature): Exclude<FeatureShape, "auto"> {
  const explicit = normalizeFeatureShape(feature.shape);
  if (explicit && explicit !== "auto") return explicit;
  return inferFeatureShape(feature);
}

export function featureShapeLabel(shape: FeatureShape): string {
  switch (shape) {
    case "auto": return "Auto";
    case "block": return "Block";
    case "arrow": return "Arrow";
    case "promoter": return "Promoter";
    case "terminator": return "Terminator";
    case "primer": return "Primer";
    case "origin": return "Origin";
  }
}
