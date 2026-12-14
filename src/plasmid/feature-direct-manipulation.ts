import { normalizeFeatureColor } from "./colors";
import type { Feature, Topology } from "./types";

export type FeatureBoundary = "start" | "end";

export type FeatureDirectManipulation =
  | { kind: "resize"; boundary: FeatureBoundary; absolutePosition: number }
  | { kind: "nudge"; boundary: FeatureBoundary; delta: number }
  | { kind: "reverse-strand" }
  | { kind: "change-color"; color: string };

export interface FeatureDirectManipulationContext {
  length: number;
  topology: Topology;
}

export interface FeatureDirectManipulationResult {
  feature: Feature;
  changed: boolean;
}

export class FeatureDirectManipulationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FeatureDirectManipulationError";
  }
}

/**
 * Compute one direct-manipulation edit without touching markdown or Obsidian.
 * Persistence callers still resolve the captured feature against the live
 * plasmid before serializing this result.
 */
export function applyFeatureDirectManipulation(
  feature: Feature,
  context: FeatureDirectManipulationContext,
  mutation: FeatureDirectManipulation,
): FeatureDirectManipulationResult {
  const length = validatedLength(context.length);

  if (mutation.kind === "change-color") {
    const color = normalizeFeatureColor(mutation.color);
    if (!color) {
      throw new FeatureDirectManipulationError("Choose a valid feature color.");
    }
    if ((feature.color ?? "") === color) return { feature, changed: false };
    return { feature: { ...feature, color }, changed: true };
  }

  if (mutation.kind === "reverse-strand") {
    if (feature.strand === 0) return { feature, changed: false };
    return {
      feature: { ...feature, strand: feature.strand === 1 ? -1 : 1 },
      changed: true,
    };
  }

  const requested = mutation.kind === "resize"
    ? mutation.absolutePosition
    : boundaryValue(feature, mutation.boundary) + mutation.delta;
  if (!Number.isFinite(requested)) {
    throw new FeatureDirectManipulationError("Feature coordinates must be finite numbers.");
  }

  const rounded = Math.round(requested);
  let position: number;
  if (context.topology === "circular") {
    position = ((rounded - 1) % length + length) % length + 1;
  } else if (mutation.kind === "resize") {
    // Pointer drags can finish beyond an edge; clamping gives a stable slider
    // endpoint. Discrete nudge actions instead report that the step is invalid.
    position = Math.max(1, Math.min(length, rounded));
  } else {
    if (rounded < 1 || rounded > length) {
      throw new FeatureDirectManipulationError("Nudge would move the feature outside this linear sequence.");
    }
    position = rounded;
  }

  const nextFeature: Feature = mutation.boundary === "start"
    ? { ...feature, start: position }
    : { ...feature, end: position };
  if (context.topology === "linear" && nextFeature.start > nextFeature.end) {
    throw new FeatureDirectManipulationError("Feature start cannot exceed feature end on a linear sequence.");
  }

  return {
    feature: nextFeature,
    changed: nextFeature.start !== feature.start || nextFeature.end !== feature.end,
  };
}

export interface FeatureResizePreview {
  /** The boundary values the committed write stores. */
  start: number;
  end: number;
  /** Bases in the interval, counted across the origin when it wraps. */
  length: number;
  /** True when the interval crosses the origin of a circular sequence. */
  wraps: boolean;
}

export type FeatureResizePreviewResult =
  | { ok: true; position: number; preview: FeatureResizePreview }
  | { ok: false; message: string };

/** Bases covered by a 1-based inclusive interval, counted across the origin when start > end. */
export function featureSpanLength(start: number, end: number, sequenceLength: number): number {
  return start <= end ? end - start + 1 : sequenceLength - start + 1 + end;
}

/**
 * The interval a resize to `absolutePosition` will write, computed by the same
 * path as the write. A drag preview and its commit therefore agree: both come
 * from bases, never from pixels.
 */
export function previewFeatureResize(
  feature: Feature,
  context: FeatureDirectManipulationContext,
  boundary: FeatureBoundary,
  absolutePosition: number,
): FeatureResizePreviewResult {
  try {
    const { feature: next } = applyFeatureDirectManipulation(feature, context, {
      kind: "resize",
      boundary,
      absolutePosition,
    });
    const length = validatedLength(context.length);
    return {
      ok: true,
      position: boundary === "start" ? next.start : next.end,
      preview: {
        start: next.start,
        end: next.end,
        length: featureSpanLength(next.start, next.end, length),
        wraps: next.start > next.end,
      },
    };
  } catch (err) {
    if (err instanceof FeatureDirectManipulationError) return { ok: false, message: err.message };
    throw err;
  }
}

function validatedLength(rawLength: number): number {
  if (!Number.isFinite(rawLength) || rawLength < 1) {
    throw new FeatureDirectManipulationError("The sequence length must be at least 1 bp.");
  }
  return Math.round(rawLength);
}

function boundaryValue(feature: Feature, boundary: FeatureBoundary): number {
  return boundary === "start" ? feature.start : feature.end;
}
