import type { Feature } from "./types";

export interface FeatureStackMember {
  id: string;
  feature: Feature;
  yamlIndex?: number;
  color?: string;
  shape?: string;
  source?: "map" | "sequence" | "panel";
}

export function featureDisplayId(feature: Feature, fallbackIndex = 0): string {
  return feature.id ?? `${feature.name}:${feature.start}-${feature.end}:${feature.strand}:${feature.type}:${fallbackIndex}`;
}

export function featureSpanLength(feature: Feature, plasmidLength = 0): number {
  if (feature.start <= feature.end) return feature.end - feature.start + 1;
  if (plasmidLength > 0) return plasmidLength - feature.start + feature.end + 1;
  return Math.abs(feature.end - feature.start) + 1;
}

export function featureContainsPosition(
  feature: Pick<Feature, "start" | "end">,
  bp: number,
  plasmidLength = 0,
): boolean {
  if (!Number.isFinite(bp)) return false;
  if (feature.start <= feature.end) return bp >= feature.start && bp <= feature.end;
  if (plasmidLength <= 0) return false;
  const normalized = ((Math.round(bp) - 1) % plasmidLength + plasmidLength) % plasmidLength + 1;
  return normalized >= feature.start || normalized <= feature.end;
}

export function featureRangesOverlap(
  a: Pick<Feature, "start" | "end">,
  b: Pick<Feature, "start" | "end">,
  plasmidLength = 0,
): boolean {
  if (a.start <= a.end && b.start <= b.end) {
    return a.start <= b.end && b.start <= a.end;
  }
  if (plasmidLength <= 0) return false;
  return (
    featureContainsPosition(a, b.start, plasmidLength) ||
    featureContainsPosition(a, b.end, plasmidLength) ||
    featureContainsPosition(b, a.start, plasmidLength) ||
    featureContainsPosition(b, a.end, plasmidLength)
  );
}

export function sortFeatureStackMembers<T extends FeatureStackMember>(
  members: T[],
  plasmidLength = 0,
): T[] {
  return [...members].sort((a, b) => {
    const fa = a.feature;
    const fb = b.feature;
    const startDelta = fa.start - fb.start;
    if (startDelta !== 0) return startDelta;
    const lengthDelta = featureSpanLength(fb, plasmidLength) - featureSpanLength(fa, plasmidLength);
    if (lengthDelta !== 0) return lengthDelta;
    const typeDelta = String(fa.type ?? "").localeCompare(String(fb.type ?? ""));
    if (typeDelta !== 0) return typeDelta;
    return String(fa.name ?? "").localeCompare(String(fb.name ?? ""));
  });
}

export function featureStackAtPosition<T extends FeatureStackMember>(
  members: T[],
  bp: number,
  plasmidLength = 0,
): T[] {
  return sortFeatureStackMembers(
    members.filter((member) => featureContainsPosition(member.feature, bp, plasmidLength)),
    plasmidLength,
  );
}

export function featureStackForFeature<T extends FeatureStackMember>(
  members: T[],
  featureId: string,
  plasmidLength = 0,
): T[] {
  const current = members.find((member) => member.id === featureId);
  if (!current) return [];
  return sortFeatureStackMembers(
    members.filter((member) => featureRangesOverlap(member.feature, current.feature, plasmidLength)),
    plasmidLength,
  );
}

export function featureStackAriaLabel(members: FeatureStackMember[]): string {
  const names = members.map((member) => member.feature.name).filter(Boolean);
  if (members.length === 1) return `Feature ${names[0] ?? "annotation"}`;
  return `${members.length} overlapping features: ${names.join(", ")}`;
}

export function cycleFeatureStackMember<T extends FeatureStackMember>(
  members: T[],
  currentId: string | null | undefined,
  direction: 1 | -1,
): T | null {
  if (members.length === 0) return null;
  const idx = currentId ? members.findIndex((member) => member.id === currentId) : -1;
  const nextIdx = idx < 0
    ? 0
    : ((idx + direction) % members.length + members.length) % members.length;
  return members[nextIdx] ?? null;
}

// ────────────────────────────────────────────────────────────────────────────
// Lane assignment (stacked features clarity)
// ────────────────────────────────────────────────────────────────────────────

/** A minimal interval shape that the sweep-line assignment can operate on. */
export interface LaneSpan {
  /** 0-based inclusive start column. */
  start: number;
  /** 0-based inclusive end column. */
  end: number;
  /**
   * Optional group identifier. Two spans that share the same `wrapId` are
   * pinned to the same lane regardless of overlap — used by origin-wrapping
   * features whose pre-lane split produces two halves that must render on
   * the same vertical stripe. The pinning bypasses the standard "find lowest
   * free lane" search for the second half.
   */
  wrapId?: number | string;
}

/** Result of {@link assignFeatureLanes}: the input span paired with its lane index. */
export interface LaneAssignment<T extends LaneSpan> {
  /** The original span object (reference-preserved). */
  span: T;
  /** 0-based lane index. Spans on the same lane do not overlap. */
  lane: number;
  /**
   * True when this span is fully contained inside another span on a lower lane
   * (i.e. there is a "parent" feature that wholly encloses this segment).  Useful
   * for drawing nested-feature indicators.
   */
  nested: boolean;
}

/**
 * Assign each input span to the lowest available lane such that two spans on
 * the same lane never overlap.  Sweep-line algorithm — O(N log N) via a sort,
 * then O(N · L) for the lane scan where L is the resulting lane count (bounded
 * by maxLanes when provided).
 *
 * Spans are NOT mutated.  Order of returned assignments matches the sort order
 * (ascending start, then descending length, then stable original index).
 *
 * @param spans    - Input spans (start/end in any 0-based unit — columns, bp, …).
 * @param maxLanes - Optional ceiling; spans that would exceed it are still
 *   returned with `lane = maxLanes` so the caller can render them as an
 *   "overflow" indicator if desired.  When omitted, lanes grow unbounded.
 */
export function assignFeatureLanes<T extends LaneSpan>(
  spans: T[],
  maxLanes?: number,
): LaneAssignment<T>[] {
  if (spans.length === 0) return [];
  // Stable sort: ascending start, then DESC length so wider parents win lane 0.
  // The "wider parents win" rule keeps nested children visually below their
  // containing parent — important for the nested-indicator rendering.
  const indexed = spans.map((span, idx) => ({ span, idx }));
  indexed.sort((a, b) => {
    const startDelta = a.span.start - b.span.start;
    if (startDelta !== 0) return startDelta;
    const lenA = a.span.end - a.span.start;
    const lenB = b.span.end - b.span.start;
    if (lenA !== lenB) return lenB - lenA; // longer first
    return a.idx - b.idx; // stable
  });

  const laneEnds: number[] = []; // lane index → last span's end column
  const assignments: LaneAssignment<T>[] = [];

  // Track wrap-group → lane assignment so origin-wrapping
  // features (split into two segments by `getFeatureParts` before lane
  // assignment) keep both halves on the same lane. Without this, a wrapping
  // feature can render across two visual stripes within the same row.
  // Spans opt in by setting `wrapId` to a shared identifier (yamlIndex).
  const laneByWrapId = new Map<number | string, number>();

  for (const { span } of indexed) {
    // Wrap-group pinning: if a sibling segment with the same wrapId has
    // already been assigned to a lane, force this segment onto the same lane
    // even if that lane is occupied — the two halves represent ONE feature.
    const wrapId = span.wrapId;
    if (wrapId !== undefined && laneByWrapId.has(wrapId)) {
      const pinnedLane = laneByWrapId.get(wrapId)!;
      // Pinned lane may exceed maxLanes if the first half overflowed; mirror
      // the overflow assignment so the user sees a consistent verdict.
      if (maxLanes !== undefined && pinnedLane >= maxLanes) {
        assignments.push({ span, lane: maxLanes, nested: false });
        continue;
      }
      // Update the lane-end for the pinned lane so later spans still see
      // the correct occupancy. Two halves of a wrap can't overlap each other
      // (the origin sits between them) so this is safe.
      while (laneEnds.length <= pinnedLane) laneEnds.push(-1);
      laneEnds[pinnedLane] = Math.max(laneEnds[pinnedLane], span.end);
      let nested = false;
      for (const prior of assignments) {
        if (prior.lane >= pinnedLane) continue;
        if (prior.span.start <= span.start && prior.span.end >= span.end) {
          nested = true;
          break;
        }
      }
      assignments.push({ span, lane: pinnedLane, nested });
      continue;
    }

    // Find the first lane whose last span's end is strictly less than this start.
    let lane = -1;
    for (let i = 0; i < laneEnds.length; i++) {
      if (laneEnds[i] < span.start) { lane = i; break; }
    }
    if (lane === -1) {
      lane = laneEnds.length;
    }
    // Short-circuit overflow BEFORE mutating laneEnds so
    // the array never grows past maxLanes (checking afterwards would leave
    // phantom entries past the cap).
    if (maxLanes !== undefined && lane >= maxLanes) {
      // Record the wrap-pin even on overflow. Without this, an
      // origin-wrapping feature whose first half overflows would have its
      // second half fall through to the free-lane search and land in lane
      // 0/1/2, splitting the feature across visual stripes. The overflow
      // branch in the `laneByWrapId.has` block already
      // mirrors `pinnedLane >= maxLanes` → overflow, so the second half
      // will join its sibling in the overflow bucket as intended.
      if (wrapId !== undefined) {
        laneByWrapId.set(wrapId, maxLanes);
      }
      assignments.push({ span, lane: maxLanes, nested: false });
      continue;
    }
    if (lane === laneEnds.length) {
      laneEnds.push(span.end);
    } else {
      laneEnds[lane] = span.end;
    }
    if (wrapId !== undefined) {
      laneByWrapId.set(wrapId, lane);
    }
    // Detect nesting: is this span fully contained inside any prior span on a
    // lower lane?  We scan assignments because laneEnds only tracks the latest
    // end — a parent on lane 0 may have ended already by the time we reach a
    // late child.  The nested flag is "any lower-lane span fully encloses".
    let nested = false;
    for (const prior of assignments) {
      if (prior.lane >= lane) continue;
      if (prior.span.start <= span.start && prior.span.end >= span.end) {
        nested = true;
        break;
      }
    }
    assignments.push({ span, lane, nested });
  }

  return assignments;
}

/**
 * Count how many distinct lanes a list of assignments uses (excludes the
 * overflow bucket when maxLanes is set).  Convenience for callers that want
 * to size their track height to the actual lane count.
 */
export function countLanes<T extends LaneSpan>(
  assignments: LaneAssignment<T>[],
  maxLanes?: number,
): number {
  let max = -1;
  for (const a of assignments) {
    if (maxLanes !== undefined && a.lane >= maxLanes) continue;
    if (a.lane > max) max = a.lane;
  }
  return max + 1;
}
