import { enzymeTextWidth } from "../util/graphemes";
/**
 * enzyme-label-layout.ts — pure collision-aware placement helpers for the
 * enzyme name labels rendered alongside restriction ticks on the circular
 * plasmid map. Extracted from layout.ts so the cluster-staggering logic is
 * unit testable without spinning up the full plasmid pipeline (mirrors the
 * gibson-utils.ts extraction pattern).
 *
 * # Why this module exists
 *
 * At the default ~300 px workbench ring, the pUC19 MCS region packs three
 * cutter sites — HindIII, SphI, SmaI at bp 401–412 — into roughly two degrees
 * of arc. The existing single-ring placement in `computeEnzymeLabelLayout`
 * runs a forward "push outward on collision" cascade with a small radial
 * step, which is sufficient for sparse cutters but is fragile when 3+ labels
 * share an arc tighter than one label-height of angular space: each label
 * then gets pushed onto the same outer ring as the previous one and the
 * collision pass exits in a stacked configuration.
 *
 * This module assigns **radial tiers** to angular clusters *before* the
 * cascade runs. A tight three-pack is split into three concentric rings
 * (tier 0 / 1 / 2) so the cascade sees pre-spread starting positions and the
 * collision pass only has to dodge feature labels — never sibling enzymes.
 *
 * # API summary
 *
 *   staggerEnzymeLabelClusters(candidates, opts) → result[]
 *
 * The helper is intentionally agnostic to (cx, cy) / SVG concerns; it works
 * in (theta, radius) space and emits one `{ tier, radius }` assignment per
 * candidate. Callers translate the tier-aware radius into (x, y) via
 * `pointOnCircle` after the fact, which keeps this module free of any
 * geometry or DOM dependency.
 */

/**
 * Single enzyme-label candidate prior to placement. The helper preserves the
 * caller's payload (`enzyme`, `position`) verbatim and reads only `theta`
 * for cluster detection.
 */
export interface EnzymeLabelCandidate {
  /** Enzyme name, e.g. "HindIII". Carried through unchanged. */
  enzyme: string;
  /** 1-based bp position of the cut site. Carried through unchanged. */
  position: number;
  /**
   * Anchor angle (radians, atan2 convention with SVG y-down).
   * The helper sorts the input by this field internally; callers do not need
   * to pre-sort.
   */
  theta: number;
}

/**
 * Placement result for one enzyme-label candidate.
 *
 * `tier` is the 0-indexed radial ring this label was assigned to, and
 * `radius` is the corresponding numeric radius (= `baseRadius + tier *
 * radiusStep`). Callers convert (theta, radius) into SVG (x, y) coordinates
 * via `pointOnCircle`.
 *
 * Note that labels not part of a cluster always receive `tier = 0` —
 * isolated cutters stay on the inner-most ring so the typical map (one
 * label per restriction site, well spaced) is unchanged by this pass.
 */
export interface EnzymeLabelStaggerResult extends EnzymeLabelCandidate {
  /** Assigned radial tier (0 = inner-most, increasing outward). */
  tier: number;
  /** Pre-computed numeric radius for convenience: baseRadius + tier·radiusStep. */
  radius: number;
}

/**
 * Configuration for {@link staggerEnzymeLabelClusters}.
 *
 * Pick `angularThreshold` ≳ `(labelHeight + slack) / baseRadius` (radians).
 * Concretely: at baseRadius ≈ 250 px with a ~13 px label height (the 11px
 * `--molbio-fs-2xs` enzyme-label font), an angular gap of 0.052 rad (≈ 3.0°)
 * is the cusp at which two adjacent labels touch; `angularThreshold =
 * 0.06–0.11` is a good default range. Callers can tighten
 * the threshold for sparse maps or loosen it for very small rings where
 * labels need more breathing room.
 */
export interface EnzymeLabelStaggerOptions {
  /** Tier-0 radius (px). */
  baseRadius: number;
  /** Radial gap between adjacent tiers (px). */
  radiusStep: number;
  /**
   * Two consecutive (sorted-by-theta) candidates whose angular gap is ≤ this
   * value (radians) are considered part of the same angular cluster and will
   * receive distinct radial tiers.
   */
  angularThreshold: number;
  /**
   * Highest tier index that the cycle is allowed to reach. Cluster members
   * past this index wrap back to tier 0. Defaults to 2 (tiers 0, 1, 2 in
   * rotation), matching the heuristic that three concentric rings give
   * enough breathing room for an MCS-sized pack on the default 300 px ring.
   */
  maxTier?: number;
}

/**
 * Detect angular clusters in a list of enzyme-label candidates and assign
 * each one a radial tier.
 *
 * Algorithm (pure, deterministic, O(n log n) due to the sort):
 *   1. Sort by `theta` ascending. (Stable enough — ties are deterministically
 *      kept in the caller's input order via `Array.prototype.sort`'s
 *      stability guarantee in modern V8.)
 *   2. Walk the sorted list and mark each index as "in cluster" iff at least
 *      one of its sorted neighbours sits within `angularThreshold` radians.
 *   3. Iterate the sorted list; contiguous runs of in-cluster indices form a
 *      cluster, and the k-th member of a cluster (0-indexed within the
 *      cluster) gets `tier = k mod (maxTier + 1)`.
 *   4. Isolated labels (no in-cluster neighbour) get `tier = 0`.
 *
 * The returned array is fresh (never mutates `candidates`) and is sorted by
 * `theta`. Empty input yields an empty array.
 *
 * @example
 *   // Three pUC19 MCS cutters within ~2° of arc → tiers 0, 1, 2.
 *   staggerEnzymeLabelClusters(
 *     [
 *       { enzyme: "HindIII", position: 401, theta: -1.55 },
 *       { enzyme: "SphI",    position: 407, theta: -1.54 },
 *       { enzyme: "SmaI",    position: 412, theta: -1.53 },
 *     ],
 *     { baseRadius: 250, radiusStep: 14, angularThreshold: 0.06 },
 *   );
 *   // → [
 *   //     { …HindIII, tier: 0, radius: 250 },
 *   //     { …SphI,    tier: 1, radius: 264 },
 *   //     { …SmaI,    tier: 2, radius: 278 },
 *   //   ]
 */
export function staggerEnzymeLabelClusters(
  candidates: readonly EnzymeLabelCandidate[],
  opts: EnzymeLabelStaggerOptions,
): EnzymeLabelStaggerResult[] {
  if (candidates.length === 0) return [];

  const maxTier = opts.maxTier ?? 2;
  const tierCount = maxTier + 1;

  // Defensive copy + sort so the input array is never mutated. (The helper
  // contract is "pure", so callers can pass through arrays they intend to
  // reuse downstream.)
  const sorted: EnzymeLabelCandidate[] = [...candidates].sort(
    (a, b) => a.theta - b.theta,
  );
  const n = sorted.length;

  // Angular-gap pairwise check. Walk consecutive pairs in sorted
  // order. If the gap is small enough to call them "clustered", mark BOTH
  // indices so a cluster of two anchors with a non-clustered tail still
  // forms a proper run in the second pass.
  const inCluster: boolean[] = new Array<boolean>(n).fill(false);
  for (let i = 1; i < n; i++) {
    if (sorted[i].theta - sorted[i - 1].theta <= opts.angularThreshold) {
      inCluster[i - 1] = true;
      inCluster[i] = true;
    }
  }

  // Tier assignment per contiguous run of in-cluster indices.
  // Isolated entries (inCluster[i] === false) get tier 0 immediately;
  // clustered runs cycle 0, 1, 2, … 0, 1, 2 within the run.
  const result: EnzymeLabelStaggerResult[] = new Array(n);
  let runStart = -1;

  const closeRun = (endExclusive: number): void => {
    if (runStart === -1) return;
    for (let k = runStart; k < endExclusive; k++) {
      const c = sorted[k];
      const tier = (k - runStart) % tierCount;
      result[k] = {
        enzyme: c.enzyme,
        position: c.position,
        theta: c.theta,
        tier,
        radius: opts.baseRadius + tier * opts.radiusStep,
      };
    }
    runStart = -1;
  };

  for (let i = 0; i < n; i++) {
    if (inCluster[i]) {
      if (runStart === -1) runStart = i;
    } else {
      closeRun(i);
      const c = sorted[i];
      result[i] = {
        enzyme: c.enzyme,
        position: c.position,
        theta: c.theta,
        tier: 0,
        radius: opts.baseRadius,
      };
    }
  }
  closeRun(n);

  return result;
}

export type EnzymeLabelAnchor = "start" | "middle" | "end";
export type EnzymeLabelBaseline = "auto" | "middle" | "hanging";

export interface EnzymeLabelCollisionBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ScreenLabelBox {
  id: string;
  kind: "feature" | "enzyme";
  selected?: boolean;
  box: { left: number; top: number; right: number; bottom: number };
}

/** Keep feature names ahead of cutter names when the final SVG projection crowds them. */
export function cullOverlappingScreenLabels(
  labels: readonly ScreenLabelBox[],
  blockers: readonly ScreenLabelBox["box"][],
  padding = 2,
): Set<string> {
  const hidden = new Set<string>();
  const placed = [...blockers];
  // Boxes exactly `padding` apart are clear. Cut names on adjacent layout rows
  // paint exactly 2 px apart, so sub-pixel rounding must not hide one of them.
  const reach = padding - 0.01;
  const overlaps = (a: ScreenLabelBox["box"], b: ScreenLabelBox["box"]) =>
    a.left < b.right + reach && b.left < a.right + reach
    && a.top < b.bottom + reach && b.top < a.bottom + reach;
  for (const label of [...labels.filter((item) => item.kind === "feature"),
    ...labels.filter((item) => item.kind === "enzyme")].sort((a, b) => Number(!!b.selected) - Number(!!a.selected))) {
    if (placed.some((box) => overlaps(label.box, box))) hidden.add(label.id);
    else placed.push(label.box);
  }
  return hidden;
}

/**
 * Richer candidate shape for workbench-scale enzyme labels. This extends the
 * old tiering candidate with the metadata needed to group tight enzyme packs
 * into a single outside label.
 */
export interface EnzymeLeaderLabelCandidate extends EnzymeLabelCandidate {
  /** Stable restriction-site id, e.g. "restrict-EcoRI-1234". */
  id?: string;
  /** Whether this enzyme cuts exactly once. Defaults to true for grouping. */
  unique?: boolean;
  /** Total sites for this enzyme on the plasmid. */
  totalSites?: number;
}

export interface EnzymeLeaderLabelLayoutOptions {
  cx: number;
  cy: number;
  /** Radius where the visible restriction tick ends. */
  tickRadius: number;
  /** Tier-0 outside-label radius. */
  baseRadius: number;
  /** Radial gap between tiers/push attempts. */
  radiusStep: number;
  /** Adjacent angular gap that joins candidates into a dense cluster. */
  angularThreshold: number;
  /** Highest tier index used for ungrouped two-packs. Defaults to 2. */
  maxTier?: number;
  /** Maximum outward collision retries before culling a label. Defaults to 4. */
  maxPushes?: number;
  /** Minimum cluster size that collapses into a grouped label. Defaults to 3. */
  groupMinSize?: number;
  /** Number of enzyme names printed before using "+N". Defaults to 3. */
  maxNamesPerGroup?: number;
  /**
   * When set, a grouped label names every member, wrapped to this many names
   * per line. A group whose wrapped block finds no free spot falls back to the
   * short "A, B, C +N" form, so no group is dropped for being taller.
   */
  namesPerLine?: number;
  /** A wrapped group is placed only where its whole block lies inside this box. */
  wrapBounds?: EnzymeLabelCollisionBox;
  /** Approximate enzyme-label character width in px. Defaults to 6.4. */
  labelCharWidth?: number;
  /** Approximate enzyme-label box height in px. Defaults to 13. */
  labelHeight?: number;
  /** Existing feature-label boxes to avoid. */
  featureLabelBoxes?: readonly EnzymeLabelCollisionBox[];
  /** Padding used by box collision checks. Defaults to 2. */
  collisionPadding?: number;
}

export interface EnzymeLeaderLabelLayoutResult extends EnzymeLeaderLabelCandidate {
  /** Text that should be rendered for the label. May be grouped, e.g. "EcoRI, SacI +2". */
  text: string;
  /** Stable restriction-site ids represented by this label, including the primary id when present. */
  memberIds: string[];
  x: number;
  y: number;
  anchor: EnzymeLabelAnchor;
  baseline: EnzymeLabelBaseline;
  tier: number;
  radius: number;
  /** Number of restriction sites represented by this rendered label. */
  memberCount: number;
  /** Number of represented sites hidden behind a "+N" suffix. */
  hiddenCount: number;
  /** Whether every represented site is unique. */
  unique: boolean;
  /** Straight leader from the restriction tick ring to the outside label. */
  leaderPathD: string;
  /** The wrapped lines of a grouped label that names every member; absent for one line. */
  lines?: string[];
}

interface OrderedCandidate {
  candidate: EnzymeLeaderLabelCandidate;
  inputIndex: number;
  angle: number;
}

interface PreparedLeaderLabel {
  candidate: EnzymeLeaderLabelCandidate;
  text: string;
  theta: number;
  sourceTheta: number;
  tier: number;
  memberCount: number;
  hiddenCount: number;
  unique: boolean;
  memberIds: string[];
  /** Every member's name, wrapped; set only for a group laid out with `namesPerLine`. */
  lines?: string[];
  /** The short form a wrapped group falls back to. */
  compact?: { text: string; hiddenCount: number };
}

/** Extra outward retries a wrapped group gets over `maxPushes`. */
const WRAPPED_GROUP_EXTRA_PUSHES = 8;

const TAU = Math.PI * 2;
const HALF_PI = Math.PI / 2;

function normalizeAngleForLayout(theta: number): number {
  return ((theta % TAU) + TAU) % TAU;
}

function signedAngleForSort(theta: number): number {
  return Math.atan2(Math.sin(theta), Math.cos(theta));
}

function pointOnCircle(
  cx: number,
  cy: number,
  radius: number,
  theta: number,
): [number, number] {
  return [cx + radius * Math.cos(theta), cy + radius * Math.sin(theta)];
}

function fmt(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const rounded = Math.round(n * 1000) / 1000;
  return rounded === 0 ? "0" : rounded.toString();
}

function anchorForAngle(theta: number): {
  anchor: EnzymeLabelAnchor;
  baseline: EnzymeLabelBaseline;
} {
  const t = ((theta + HALF_PI) % TAU + TAU) % TAU;
  const centerBand = (10 * Math.PI) / 180;
  if (t < centerBand || t > TAU - centerBand) {
    return { anchor: "middle", baseline: "auto" };
  }
  if (Math.abs(t - Math.PI) < centerBand) {
    return { anchor: "middle", baseline: "hanging" };
  }
  if (t > 0 && t < Math.PI) {
    return { anchor: "start", baseline: "middle" };
  }
  return { anchor: "end", baseline: "middle" };
}

function labelBox(
  x: number,
  y: number,
  text: string,
  anchor: EnzymeLabelAnchor,
  baseline: EnzymeLabelBaseline,
  charWidth: number,
  lineHeight: number,
  lines?: readonly string[],
): EnzymeLabelCollisionBox {
  const w = Math.max(...(lines ?? [text]).map(line => enzymeTextWidth(line, charWidth * 12 / 6.4))) + 4;
  const height = lineHeight * (lines?.length ?? 1);
  let bx = x;
  let by = y;
  if (anchor === "middle") bx = x - w / 2;
  else if (anchor === "end") bx = x - w;
  if (baseline === "middle") by = y - height / 2;
  else if (baseline === "auto") by = y - height;
  return { x: bx, y: by, w, h: height };
}

function boxesOverlap(
  a: EnzymeLabelCollisionBox,
  b: EnzymeLabelCollisionBox,
  pad: number,
): boolean {
  return !(
    a.x + a.w + pad <= b.x ||
    b.x + b.w + pad <= a.x ||
    a.y + a.h + pad <= b.y ||
    b.y + b.h + pad <= a.y
  );
}

function boxWithin(inner: EnzymeLabelCollisionBox, outer: EnzymeLabelCollisionBox): boolean {
  return inner.x >= outer.x && inner.y >= outer.y
    && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
}

function candidateSort(a: OrderedCandidate, b: OrderedCandidate): number {
  return (
    a.angle - b.angle ||
    a.candidate.position - b.candidate.position ||
    a.candidate.enzyme.localeCompare(b.candidate.enzyme) ||
    a.inputIndex - b.inputIndex
  );
}

function circularGap(a: number, b: number): number {
  let gap = b - a;
  if (gap < 0) gap += TAU;
  return gap;
}

function orderForCircularClusters(
  candidates: readonly EnzymeLeaderLabelCandidate[],
  angularThreshold: number,
): OrderedCandidate[] {
  const ordered = candidates
    .map((candidate, inputIndex) => ({
      candidate,
      inputIndex,
      angle: normalizeAngleForLayout(candidate.theta),
    }))
    .sort(candidateSort);

  if (ordered.length <= 2) return ordered;

  let largestGap = -1;
  let largestGapIndex = 0;
  for (let i = 0; i < ordered.length; i++) {
    const next = ordered[(i + 1) % ordered.length];
    const gap = circularGap(ordered[i].angle, next.angle);
    if (gap > largestGap) {
      largestGap = gap;
      largestGapIndex = i;
    }
  }

  if (largestGap <= angularThreshold) return ordered;
  const start = (largestGapIndex + 1) % ordered.length;
  return ordered.slice(start).concat(ordered.slice(0, start));
}

function clusterOrderedCandidates(
  ordered: readonly OrderedCandidate[],
  angularThreshold: number,
): OrderedCandidate[][] {
  if (ordered.length === 0) return [];
  const clusters: OrderedCandidate[][] = [];
  let current: OrderedCandidate[] = [ordered[0]];

  for (let i = 1; i < ordered.length; i++) {
    const gap = circularGap(ordered[i - 1].angle, ordered[i].angle);
    if (gap <= angularThreshold) {
      current.push(ordered[i]);
    } else {
      clusters.push(current);
      current = [ordered[i]];
    }
  }

  clusters.push(current);
  return clusters;
}

function clusterMidTheta(cluster: readonly OrderedCandidate[]): number {
  if (cluster.length === 1) return cluster[0].candidate.theta;

  const first = cluster[0].angle;
  let prev = first;
  let last = first;
  for (let i = 1; i < cluster.length; i++) {
    let angle = cluster[i].angle;
    while (angle < prev) angle += TAU;
    prev = angle;
    last = angle;
  }
  return first + (last - first) / 2;
}

function groupText(
  cluster: readonly OrderedCandidate[],
  maxNamesPerGroup: number,
): { text: string; hiddenCount: number } {
  const names = cluster.map((item) => item.candidate.enzyme);
  const visible = names.slice(0, maxNamesPerGroup);
  const hiddenCount = Math.max(0, names.length - visible.length);
  const suffix = hiddenCount > 0 ? ` +${hiddenCount}` : "";
  return { text: `${visible.join(", ")}${suffix}`, hiddenCount };
}

/** Every name, `perLine` to a line, a comma ending each line but the last. */
function wrapGroupNames(names: readonly string[], perLine: number): string[] {
  const lines: string[] = [];
  for (let i = 0; i < names.length; i += perLine) {
    lines.push(`${names.slice(i, i + perLine).join(", ")}${i + perLine < names.length ? "," : ""}`);
  }
  return lines;
}

function buildLeaderPath(
  cx: number,
  cy: number,
  tickRadius: number,
  sourceTheta: number,
  labelX: number,
  labelY: number,
  anchor: EnzymeLabelAnchor,
): string {
  const [startX, startY] = pointOnCircle(cx, cy, tickRadius, sourceTheta);
  let endX = labelX;
  let endY = labelY;
  if (anchor === "start") endX = labelX - 3;
  else if (anchor === "end") endX = labelX + 3;
  return `M ${fmt(startX)} ${fmt(startY)} L ${fmt(endX)} ${fmt(endY)}`;
}

function prepareLeaderLabels(
  clusters: readonly OrderedCandidate[][],
  opts: {
    groupMinSize: number;
    maxNamesPerGroup: number;
    maxTier: number;
    namesPerLine?: number;
  },
): PreparedLeaderLabel[] {
  const prepared: PreparedLeaderLabel[] = [];
  const tierCount = opts.maxTier + 1;

  for (const cluster of clusters) {
    if (cluster.length >= opts.groupMinSize) {
      const primary = cluster[0].candidate;
      const compact = groupText(cluster, opts.maxNamesPerGroup);
      const names = cluster.map((item) => item.candidate.enzyme);
      const wrapped = opts.namesPerLine !== undefined && compact.hiddenCount > 0;
      const { text, hiddenCount } = wrapped ? { text: names.join(", "), hiddenCount: 0 } : compact;
      const memberIds = cluster.map((item) => item.candidate.id).filter((id): id is string => Boolean(id));
      prepared.push({
        candidate: primary,
        text,
        ...(wrapped ? { lines: wrapGroupNames(names, opts.namesPerLine!), compact } : {}),
        memberIds,
        theta: clusterMidTheta(cluster),
        // Use a member boundary, not the midpoint of a possibly gapped pack.
        // The median in circular map order also stays stable across the origin.
        sourceTheta: cluster[Math.floor((cluster.length - 1) / 2)].candidate.theta,
        tier: 0,
        memberCount: cluster.length,
        hiddenCount,
        unique: cluster.every((item) => item.candidate.unique !== false),
      });
      continue;
    }

    for (let i = 0; i < cluster.length; i++) {
      const candidate = cluster[i].candidate;
      prepared.push({
        candidate,
        text: candidate.enzyme,
        memberIds: candidate.id ? [candidate.id] : [],
        theta: candidate.theta,
        sourceTheta: candidate.theta,
        tier: i % tierCount,
        memberCount: 1,
        hiddenCount: 0,
        unique: candidate.unique !== false,
      });
    }
  }

  return prepared.sort((a, b) => (
    signedAngleForSort(a.theta) - signedAngleForSort(b.theta) ||
    a.candidate.position - b.candidate.position ||
    a.text.localeCompare(b.text)
  ));
}

/**
 * Compute deterministic outside enzyme labels with leader
 * lines. Dense angular packs are collapsed into one grouped label with a
 * bounded text payload ("A, B, C +N"); sparse labels stay individual and use
 * radial tiers/pushes to avoid feature labels and previously placed enzymes.
 *
 * The helper is intentionally pure and DOM-free so tests can lock exact
 * grouping, culling, leader paths, and bottom-of-map extents without opening
 * Obsidian.
 */
export function layoutEnzymeLeaderLabels(
  candidates: readonly EnzymeLeaderLabelCandidate[],
  opts: EnzymeLeaderLabelLayoutOptions,
): EnzymeLeaderLabelLayoutResult[] {
  if (candidates.length === 0) return [];

  const maxTier = opts.maxTier ?? 2;
  const maxPushes = opts.maxPushes ?? 4;
  const groupMinSize = opts.groupMinSize ?? 3;
  const maxNamesPerGroup = opts.maxNamesPerGroup ?? 3;
  // Defaults mirror src/plasmid/layout.ts's ENZYME_LABEL_CHAR_WIDTH /
  // ENZYME_LABEL_HEIGHT for the 11px `--molbio-fs-2xs` enzyme-label font
  // layout.ts always passes both explicitly; these only cover
  // callers that omit them.
  const labelCharWidth = opts.labelCharWidth ?? 6.4;
  const labelHeight = opts.labelHeight ?? 13;
  const collisionPadding = opts.collisionPadding ?? 2;
  const featureLabelBoxes = opts.featureLabelBoxes ?? [];

  const ordered = orderForCircularClusters(candidates, opts.angularThreshold);
  const clusters = clusterOrderedCandidates(ordered, opts.angularThreshold);
  const preparedLabels = prepareLeaderLabels(clusters, {
    groupMinSize,
    maxNamesPerGroup,
    maxTier,
    namesPerLine: opts.namesPerLine,
  });

  const placedBoxes: EnzymeLabelCollisionBox[] = [];
  const result: EnzymeLeaderLabelLayoutResult[] = [];

  for (const prepared of preparedLabels) {
    const { anchor, baseline } = anchorForAngle(prepared.theta);
    let placed: EnzymeLeaderLabelLayoutResult | null = null;

    // A wrapped group names every member; if no spot is free for that block it
    // is tried again as the short form.
    const forms = prepared.lines && prepared.compact
      ? [prepared, { ...prepared, lines: undefined, text: prepared.compact.text, hiddenCount: prepared.compact.hiddenCount }]
      : [prepared];
    for (const label of forms) {
      let radius = opts.baseRadius + label.tier * opts.radiusStep;
      // A tall wrapped block searches farther out before it gives up its names.
      const pushLimit = label.lines ? maxPushes + WRAPPED_GROUP_EXTRA_PUSHES : maxPushes;
      for (let push = 0; push <= pushLimit; push++) {
        const [x, y] = pointOnCircle(opts.cx, opts.cy, radius, label.theta);
        const box = labelBox(
          x,
          y,
          label.text,
          anchor,
          baseline,
          labelCharWidth,
          labelHeight,
          label.lines,
        );

        const collides =
          (label.lines && opts.wrapBounds && !boxWithin(box, opts.wrapBounds)) ||
          featureLabelBoxes.some((fb) => boxesOverlap(box, fb, collisionPadding)) ||
          placedBoxes.some((pb) => boxesOverlap(box, pb, collisionPadding));

        if (!collides) {
          placedBoxes.push(box);
          placed = {
            ...label.candidate,
            text: label.text,
            memberIds: label.memberIds,
            theta: label.theta,
            x,
            y,
            anchor,
            baseline,
            tier: label.tier + push,
            radius,
            memberCount: label.memberCount,
            hiddenCount: label.hiddenCount,
            ...(label.lines ? { lines: label.lines } : {}),
            leaderPathD: buildLeaderPath(
              opts.cx,
              opts.cy,
              opts.tickRadius,
              label.sourceTheta,
              x,
              y,
              anchor,
            ),
            unique: label.unique,
          };
          break;
        }

        radius += opts.radiusStep;
      }
      if (placed) break;
    }

    if (placed != null) result.push(placed);
  }

  return result.sort((a, b) => (
    signedAngleForSort(a.theta) - signedAngleForSort(b.theta) ||
    a.position - b.position ||
    a.text.localeCompare(b.text)
  ));
}

/** One cut position's name for the outside cutter columns. */
export interface CutterColumnItem {
  key: string;
  /** The tick's bearing (radians, SVG y-down). */
  theta: number;
  /** Text advance in layout units. */
  width: number;
  /** Lower ranks are skipped last. */
  rank: number;
  /** The selected cut: skipped only when no row can hold it. */
  keep?: boolean;
  /** A joined name: the text advance of its 1, 2, ... highest ranked enzymes, the last of them all. */
  short?: number[];
  /** The cut sites the name stands for (a joined name: one per enzyme); a "+N" line counts these. */
  sites?: number;
}

export interface CutterColumnOptions {
  cx: number;
  cy: number;
  /** Radius where the ticks end. */
  tickOuter: number;
  frame: { left: number; right: number; top: number; bottom: number };
  /** Layout units per CSS pixel of label text. */
  u: number;
  /** True where a name's box would cover something already drawn. */
  blocked?: (box: EnzymeLabelCollisionBox) => boolean;
  /** True where a leader segment would cross something already drawn (a ring number outside the ring). */
  crosses?: (segment: ColumnSegment) => boolean;
  /** Text advance of a "+N" line, or of its worded form (`cutMoreText`). */
  moreWidth: (count: number, worded?: boolean) => number;
  /** How far (layout units) past its drawn end a leader counts as reaching, so a touch counts as a crossing. */
  touch?: number;
}

/** A "+N" line says what it counts with the chip's noun where its row has room. */
export const cutMoreText = (count: number, worded?: boolean) => `+${count}${worded ? ` site${count === 1 ? "" : "s"}` : ""}`;

interface ColumnSegment { x1: number; y1: number; x2: number; y2: number }

export interface CutterColumnName {
  key: string;
  x: number;
  y: number;
  anchor: "start" | "end";
  box: EnzymeLabelCollisionBox;
  leaderPathD: string;
  /** The leader's two straight pieces, for collision checks. */
  segments: ColumnSegment[];
  /** A joined name that does not fit whole: how many of its highest ranked enzymes it shows. */
  short?: number;
}

export interface CutterColumnMore {
  keys: string[];
  text: string;
  x: number;
  y: number;
  anchor: "start" | "end";
  box: EnzymeLabelCollisionBox;
  /** The worded line (`cutMoreText`): its box and x, where its row has room for it. */
  wide?: { box: EnzymeLabelCollisionBox; x: number };
}

export interface CutterColumnResult {
  names: CutterColumnName[];
  more: CutterColumnMore[];
  /** Keys no row holds, not even a "+N" line. */
  unplaced: string[];
}
/** Rows, as multiples of the label scale: names paint 14 px tall, 2.5 px apart (the cull hides boxes under 2 px apart). */
const COLUMN_PITCH = 16.5;
const COLUMN_BOX = 14;
const COLUMN_PAD = 1;
const COLUMN_LEAD = 3;
/** A name whose leader would touch the ticks, a name or another leader moves out this far and tries again. */
const COLUMN_LIFT = 2;
/** Ticks within this of each other (10 degrees) chain into one cluster. */
const COLUMN_CLUSTER = Math.PI / 18;
/** How far round the ring (radians) a name's start may sit from its tick. */
const COLUMN_REACH = Math.PI / 4;
/** Re-solves per half before the layout keeps what it has. */
const COLUMN_ATTEMPTS = 40;
const turnAngle = (angle: number) => Math.atan2(Math.sin(angle), Math.cos(angle));

/** True when the segment passes through the box shrunk by `inset` on every side. */
function segmentHitsBox(segment: ColumnSegment, box: EnzymeLabelCollisionBox, inset: number): boolean {
  const left = box.x + inset, right = box.x + box.w - inset, top = box.y + inset, bottom = box.y + box.h - inset;
  const dx = segment.x2 - segment.x1, dy = segment.y2 - segment.y1;
  let t0 = 0, t1 = 1;
  for (const [p, q] of [[-dx, segment.x1 - left], [dx, right - segment.x1], [-dy, segment.y1 - top], [dy, bottom - segment.y1]]) {
    if (p === 0) { if (q < 0) return false; continue; }
    const t = q / p;
    if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t; } else { if (t < t0) return false; if (t < t1) t1 = t; }
  }
  return t0 < t1;
}

/**
 * True when two segments cross at a point inside both (shared starts do not count). Each end is taken `touch`
 * units past where it is drawn: on a zoom, an elbow that only touches another leader, which rounding to the
 * painted coordinates can draw across it, counts.
 */
function segmentsCross(a: ColumnSegment, b: ColumnSegment, touch = 0): boolean {
  // Which side of s's line t's start (k = 0) or its end, `touch` units on (k = 1), lies.
  const side = (s: ColumnSegment, t: ColumnSegment, k: number) => {
    k *= 1 + touch / Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
    return (s.x2 - s.x1) * (t.y1 + (t.y2 - t.y1) * k - s.y1) - (s.y2 - s.y1) * (t.x1 + (t.x2 - t.x1) * k - s.x1);
  };
  return side(b, a, 0) * side(b, a, 1) < -1e-9 && side(a, b, 0) * side(a, b, 1) < -1e-9;
}

/**
 * Cutter names outside the ring, one column per half of the ring: names on
 * the right half start at their leader's end, names on the left half end
 * there. Each half's cuts take rows in their order around the ring, so
 * leaders do not cross. A name starts just clear of the ring at its own row;
 * rows above or below the ring share one x, a short column over the cluster.
 * A leader leaves its tick radially and runs straight to its name (one
 * elbow); where that would touch the ticks, a name or another leader, the
 * name and its elbow move out. Ticks within 10 degrees of each other chain
 * into a cluster; one
 * whose names do not all fit names its highest ranked and ends in one "+N"
 * line, and a cluster near the top or bottom of the ring may name its first
 * cuts on the other side of its leaders, in rows above (below) the ring. A
 * lone cut is never left out for a cluster's names. Pure and DOM-free.
 */
export function layoutCutterColumns(items: readonly CutterColumnItem[], o: CutterColumnOptions): CutterColumnResult {
  const { cx, cy, u, frame } = o;
  const pitch = COLUMN_PITCH * u, boxH = COLUMN_BOX * u, pad = COLUMN_PAD * u, lead = COLUMN_LEAD * u;
  const base = o.tickOuter + 2 * u, clear = base + 3 * u;
  const rows: number[] = [];
  for (let y = frame.top + boxH / 2; y + boxH / 2 <= frame.bottom + 1e-6; y += pitch) rows.push(y);
  const M = rows.length, W = M + 1;
  const result: CutterColumnResult = { names: [], more: [], unplaced: [] };
  // How far from the centre a box on row y starts when it just clears a circle of radius r.
  const reachAt = (r: number, y: number) => {
    const dy = Math.max(0, Math.abs(y - cy) - boxH / 2);
    return dy < r ? Math.sqrt(r * r - dy * dy) : 0;
  };
  const overlaps = (a: EnzymeLabelCollisionBox, b: EnzymeLabelCollisionBox) =>
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  for (const side of [1, -1]) {
    // Bearing measured from 12 o'clock down this half: 0 at the top, π at the bottom.
    const kappa = (t: number) => (((side > 0 ? t + HALF_PI : -HALF_PI - t) % TAU) + TAU) % TAU;
    const list = items.filter(item => (Math.cos(item.theta) > -1e-9) === (side > 0)).map(item => {
      const [x, y] = pointOnCircle(cx, cy, base, item.theta);
      return { item, k: kappa(item.theta), x, y, off: Math.abs(x - cx) };
    }).sort((a, b) => a.k - b.k || (a.item.key < b.item.key ? -1 : 1));
    if (!list.length) continue;
    const clusters: number[][] = [];
    list.forEach((entry, index) => {
      if (!index || entry.k - list[index - 1].k > COLUMN_CLUSTER) clusters.push([]);
      clusters[clusters.length - 1].push(index);
    });
    const clusterOf = list.map(() => 0);
    clusters.forEach((cluster, c) => { for (const index of cluster) clusterOf[index] = c; });
    const priority = (index: number) => list[index].item.keep ? -1 : list[index].item.rank;
    const sitesOf = (indices: readonly number[]) => indices.reduce((sum, index) => sum + (list[index].item.sites ?? 1), 0);
    // A name's box has its edge `offset` from the centre; a name toward the pole lies on the other side of that edge.
    const boxAt = (offset: number, y: number, width: number, pole = false): EnzymeLabelCollisionBox => {
      const w = width + 2 * pad, edge = cx + side * offset;
      return { x: (side > 0) !== pole ? edge : edge - w, y: y - boxH / 2, w, h: boxH };
    };
    const fitsBox = (box: EnzymeLabelCollisionBox, taken: readonly EnzymeLabelCollisionBox[]) =>
      box.x >= Math.max(frame.left, side > 0 ? cx : -Infinity) - 1e-6 && box.x + box.w <= Math.min(frame.right, side > 0 ? Infinity : cx) + 1e-6
      && !taken.some(other => overlaps(box, other)) && !o.blocked?.(box);
    type Spot = { index: number; row: number; tick: number; off: number; lift: number; width: number; col: boolean; pole?: boolean; cluster?: number };
    // A chain with more cuts than rows offers only its highest ranked
    // cuts for names; the rest go straight to its "+N" line.
    const over = clusters.flatMap(cluster => cluster.length > M ? [...cluster].sort((a, b) => priority(a) - priority(b)).slice(M) : []);
    const held = new Set<number>(over), stuckHeld = new Set<number>(), noMore = new Set<number>();
    // Names toward the pole are tried only where few cuts compete (not at All enzymes).
    const spill = clusters.map(() => 0), spillMax = clusters.map(cluster => list.length > 60 ? 0 : cluster.length - 1);
    // Whether a name fits a row, kept while the names toward the pole stay put.
    let fitCache = new Map<number, boolean>();
    // In such a chain a joined name that fits no row, or is stuck where it
    // fits, names its highest ranked enzyme: hiding another name
    // far round the ring would free nothing.
    const short = new Set<number>();
    const shorten = (index: number) => {
      const runs = list[index].item.short;
      if (!runs || short.has(index) || clusters[clusterOf[index]].length <= M) return false;
      list[index].item = { ...list[index].item, width: runs[0] };
      short.add(index);
      fitCache = new Map();
      return true;
    };
    let best: { hidden: number; spilled: number; out: CutterColumnResult } | null = null;
    // Each attempt hides at least one name or moves one toward the pole; the
    // last keeps what it has, its stuck names hidden.
    for (let attempt = 0, final = false; !final; attempt++) {
      final = attempt >= COLUMN_ATTEMPTS;
      // A cluster near the top (bottom) of the ring may name its first (last)
      // cuts toward the pole, in rows above (below) the ring, the cut nearest
      // the pole on the row nearest the ring, so no leaders cross.
      const spots: Spot[] = [], taken: EnzymeLabelCollisionBox[] = [], spilled = new Set<number>();
      let retry = false;
      clusters.forEach((cluster, c) => {
        if (!spill[c] || retry) return;
        const top = list[cluster[0]].k + list[cluster[cluster.length - 1]].k < Math.PI;
        const members = (top ? cluster : [...cluster].reverse()).filter(index => !held.has(index)).slice(0, spill[c]);
        const off = Math.min(...members.map(index => list[index].off)) - 4 * u;
        const edge = top ? Math.min(...members.map(index => list[index].y)) : Math.max(...members.map(index => list[index].y));
        for (let n = 0; n < M; n++) {
          const r0 = top ? M - 1 - n : n, dir = top ? -1 : 1;
          if (r0 + dir * (members.length - 1) < 0 || r0 + dir * (members.length - 1) >= M) continue;
          const boxes = members.map((index, p) => boxAt(off, rows[r0 + dir * p], list[index].item.width, true));
          if (boxes.every(box => (top ? box.y + box.h < Math.min(edge, cy - o.tickOuter) : box.y > Math.max(edge, cy + o.tickOuter)) && fitsBox(box, taken)
            && Math.hypot(Math.max(box.x - cx, 0, cx - box.x - box.w), Math.max(box.y - cy, 0, cy - box.y - box.h)) >= clear)) {
            members.forEach((index, p) => {
              spots.push({ index, row: r0 + dir * p, tick: list[index].off, off, lift: 0, width: list[index].item.width, col: true, pole: true });
              spilled.add(index);
            });
            taken.push(...boxes);
            return;
          }
        }
        spillMax[c] = --spill[c];
        fitCache = new Map();
        retry = true;
      });
      if (retry) continue;
      // A dynamic program over (item, row, skipped-flag) gives each half's
      // cuts rows in their order, nearest their ticks; after each cluster a
      // slot for its "+N" line.
      // A row above or below the ring, where a name just clear of the ring
      // would start more than a row inside its tick, puts it just past the tick.
      const column = (tick: number, row: number) => Math.abs(rows[row] - cy) > clear * Math.SQRT1_2
        && reachAt(clear, rows[row]) < tick - pitch;
      // A name's leader ends on its own half, so it never meets the other half's leaders.
      const offsetAt = (tick: number, row: number, lift = 0) => column(tick, row) ? tick + 2 * u + lift : Math.max(lead, reachAt(clear + lift, rows[row]));
      const seq: number[] = [];
      clusters.forEach((cluster, c) => seq.push(...cluster.filter(index => !spilled.has(index)), -c - 1));
      const lastTicks = clusters.map(cluster => list[Math.max(...cluster.filter(index => !spilled.has(index)))]?.off ?? 0);
      const lastTick = (c: number) => lastTicks[c];
      const S = seq.length;
      const at = (s: number, j: number, f: number) => (s * W + j) * 2 + f;
      const cost = new Float64Array((S + 1) * W * 2).fill(Number.POSITIVE_INFINITY);
      const from = new Int32Array(cost.length).fill(-1);
      const act = new Int8Array(cost.length);
      cost[at(0, 0, 0)] = 0;
      const relax = (to: number, value: number, prev: number, action: number) => {
        if (value < cost[to]) { cost[to] = value; from[to] = prev; act[to] = action; }
      };
      // The leader's length when a name on `row` starts just clear of the ring.
      const reach = (index: number, row: number, tick = list[index].off) =>
        Math.hypot(side * (offsetAt(tick, row) - 2 * u) + cx - list[index].x, rows[row] - list[index].y);
      const fits = (index: number, row: number) => {
        const key = index * W + row;
        let fit = fitCache.get(key);
        if (fit === undefined) {
          // A name farther round the ring than COLUMN_REACH reads as another cut's.
          const offset = offsetAt(list[index].off, row), bearing = Math.atan2(rows[row] - cy, side * offset);
          fit = Math.abs(turnAngle(bearing - list[index].item.theta)) <= COLUMN_REACH
            && fitsBox(boxAt(offset, rows[row], list[index].item.width), taken);
          fitCache.set(key, fit);
        }
        return fit && !held.has(index);
      };
      for (let s = 0; s <= S; s++) {
        for (let j = 0; j <= M; j++) {
          for (let f = 0; f < 2; f++) {
            const here = at(s, j, f), value = cost[here];
            if (value === Number.POSITIVE_INFINITY) continue;
            if (j < M) relax(at(s, j + 1, f), value, here, 0);
            if (s === S) continue;
            const entry = seq[s];
            if (entry >= 0) {
              if (j < M && fits(entry, j)) relax(at(s + 1, j + 1, f), value + reach(entry, j), here, 1);
              // Fewest skipped first, then the least used; a selected or lone cut is skipped only when no row holds it.
              relax(at(s + 1, j, 1), value + (list[entry].item.keep || clusters[clusterOf[entry]].length < 2 ? 1e12
                : 1e9 + 1e6 / (1 + Math.max(0, list[entry].item.rank))), here, 2);
            } else if (!f) {
              relax(at(s + 1, j, 0), value, here, 4);
            } else {
              const c = -entry - 1, cluster = clusters[c];
              if (cluster.length > 1 && !noMore.has(c) && j < M
                && fitsBox(boxAt(offsetAt(lastTick(c), j), rows[j], o.moreWidth(sitesOf(cluster))), taken)) {
                relax(at(s + 1, j + 1, 0), value + reach(cluster[cluster.length - 1], j, lastTick(c)), here, 3);
              }
              // A lone cut no row holds goes to the chip, never into another cluster's "+N".
              relax(at(s + 1, j, 0), value + (cluster.length > 1 ? 1e13 : 0), here, 5);
            }
          }
        }
      }
      let end = -1;
      for (let j = 0; j <= M; j++) if (end < 0 || cost[at(S, j, 0)] < cost[end]) end = at(S, j, 0);
      // Walk back: rows of named cuts and "+N" lines, skipped cuts per cluster.
      const skipped = new Set<number>(), chipped = new Set<number>();
      for (let state = end; from[state] >= 0; state = from[state]) {
        const s = Math.floor(state / 2 / W), j = Math.floor(state / 2) % W, action = act[state], entry = seq[s - 1];
        if (action === 1) spots.push({ index: entry, row: j - 1, tick: list[entry].off, off: 0, lift: 0, width: list[entry].item.width,
          col: column(list[entry].off, j - 1) });
        else if (action === 2) skipped.add(entry);
        else if (action === 3) spots.push({ index: -1, cluster: -entry - 1, row: j - 1, tick: lastTick(-entry - 1), off: 0, lift: 0,
          width: 0, col: column(lastTick(-entry - 1), j - 1) });
        else if (action === 5) chipped.add(-entry - 1);
      }
      let cut = false;
      for (const index of skipped) if (!held.has(index) && !rows.some((_, row) => fits(index, row)) && shorten(index)) cut = true;
      if (cut) continue;
      for (const spot of spots) if (spot.index < 0) {
        spot.width = o.moreWidth(sitesOf(clusters[spot.cluster!].filter(index => skipped.has(index))));
      }
      // Names start just clear of the ring; consecutive rows above or below it share one x.
      const place = () => {
        const free = spots.filter(spot => !spot.pole).sort((a, b) => a.row - b.row);
        for (const spot of free) spot.off = offsetAt(spot.tick, spot.row, spot.lift);
        for (let n = 0; n < free.length;) {
          let last = n;
          while (free[n].col && last + 1 < free.length && free[last + 1].col && free[last + 1].row === free[last].row + 1) last++;
          const shared = Math.max(...free.slice(n, last + 1).map(spot => spot.off));
          for (let m = n; m <= last; m++) free[m].off = shared;
          n = last + 1;
        }
      };
      const draw = (spot: Spot) => {
        const box = boxAt(spot.off, rows[spot.row], spot.width, spot.pole);
        const outward = (side > 0) !== !!spot.pole ? 1 : -1, x = outward > 0 ? box.x + pad : box.x + box.w - pad, y = rows[spot.row];
        // enzymeTextWidth reserves at least 0.6 em per glyph minus a third of an em.
        // Restore that allowance to bound the whole glyph count, then clear a 0.62 em advance.
        const glyphs = Math.floor((spot.width / (11.52 * u) + 1 / 3) / 0.6 + 1e-6);
        const w = Math.max(spot.width, glyphs * (11.52 * 0.62) * u) + pad;
        const run = { ...box, x: x - (outward > 0 ? pad / 2 : w - pad / 2), w };
        if (spot.index < 0) return { spot, box, run, x, y, outward };
        const theta = list[spot.index].item.theta;
        const [sx, sy] = pointOnCircle(cx, cy, o.tickOuter, theta), [ex, ey] = pointOnCircle(cx, cy, base + spot.lift, theta);
        return { spot, box, run, x, y, outward, segments: [{ x1: sx, y1: sy, x2: ex, y2: ey }, { x1: ex, y1: ey, x2: x - outward * lead, y2: y }] };
      };
      // Lift a name and its elbow until its leader clears the ticks, every
      // name and every other leader. A leader that passes over another cut's
      // tick runs outside that cut's leader; a name another leader passes
      // through moves out of its way.
      let drawn = spots.map(draw), stuck: Spot[] = [];
      for (let round = 0; ; round++) {
        place();
        drawn = spots.map(draw);
        const out = drawn.filter(d => !d.spot.pole && !fitsBox(d.box, taken)).map(d => d.spot);
        const bad = new Set<Spot>();
        const move = (spot: Spot, other: Spot) => bad.add(spot.pole ? other : spot);
        const range = (d: typeof drawn[number]) => {
          const a = list[d.spot.index].k, b = kappa(Math.atan2(d.y - cy, d.segments![1].x2 - cx));
          return [Math.min(a, b) + 1e-9, Math.max(a, b) - 1e-9];
        };
        const extent = drawn.map(d => {
          const xs = [d.run.x, d.run.x + d.run.w, ...(d.segments ?? []).flatMap(g => [g.x1, g.x2])];
          const ys = [d.box.y, d.box.y + d.box.h, ...(d.segments ?? []).flatMap(g => [g.y1, g.y2])];
          return [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
        });
        drawn.forEach((a, n) => {
          if (!a.segments) return;
          const chord = a.segments[1];
          if (!a.spot.pole && Math.hypot(chord.x2 - chord.x1, chord.y2 - chord.y1) > 1e-6) {
            const dx = chord.x2 - chord.x1, dy = chord.y2 - chord.y1;
            const t = Math.max(0, Math.min(1, ((cx - chord.x1) * dx + (cy - chord.y1) * dy) / (dx * dx + dy * dy)));
            if (Math.hypot(chord.x1 + t * dx - cx, chord.y1 + t * dy - cy) < o.tickOuter + u) bad.add(a.spot);
          }
          if (o.crosses && a.segments.some(o.crosses)) bad.add(a.spot);
          drawn.forEach((b, m) => {
            const p = extent[n], q = extent[m];
            if (m === n || p[0] > q[1] || q[0] > p[1] || p[2] > q[3] || q[2] > p[3]) return;
            if (a.segments!.some(segment => segmentHitsBox(segment, b.run, 0))) move(b.spot, a.spot);
            if (m > n && b.segments && a.segments!.some(segment => b.segments!.some(piece => segmentsCross(segment, piece, o.touch)))) {
              const [alo, ahi] = range(a), [blo, bhi] = range(b), ka = list[a.spot.index].k, kb = list[b.spot.index].k;
              if (kb > alo && kb < ahi) move(a.spot, b.spot);
              else if (ka > blo && ka < bhi) move(b.spot, a.spot);
              else { move(a.spot, b.spot); move(b.spot, a.spot); }
            }
          });
        });
        if (out.length || !bad.size || round >= 60) { stuck = out.length && !final ? out : [...new Set([...out, ...bad])]; break; }
        for (const spot of bad) spot.lift += COLUMN_LIFT * u;
      }
      if (stuck.length && final) {
        for (const spot of stuck) {
          spots.splice(spots.indexOf(spot), 1);
          if (spot.index >= 0) skipped.add(spot.index);
        }
        drawn = spots.map(draw);
      } else if (stuck.length) {
        // A stuck name frees a row by hiding its cluster's lowest ranked
        // name, when that ranks below it; else it is hidden itself.
        for (const spot of stuck) {
          if (spot.index < 0) { noMore.add(spot.cluster!); continue; }
          if (shorten(spot.index)) continue;
          let worst = spot.index;
          for (const other of spots) {
            if (other.index >= 0 && clusterOf[other.index] === clusterOf[spot.index] && priority(other.index) > priority(worst)) worst = other.index;
          }
          held.add(worst);
          if (worst === spot.index) stuckHeld.add(worst);
        }
        continue;
      }
      // Rank decides who is named: a cluster never hides a higher ranked cut
      // while it names a lower ranked one.
      // A cluster that shows k names shows its k highest ranked.
      let unranked = false;
      for (const cluster of clusters) {
        const ranked = cluster.filter(index => !stuckHeld.has(index)).sort((a, b) => priority(a) - priority(b));
        const shown = ranked.filter(index => !skipped.has(index)).length;
        for (const index of ranked.slice(shown)) if (!skipped.has(index)) { held.add(index); unranked = true; }
      }
      if (unranked && !final) continue;
      // What is kept names no cut beside a higher ranked listed cut of its
      // chain: a name that is outranked is listed too. That covers
      // the last attempt, which cannot solve again, and a stuck name that hid itself.
      // A shortened name's cut is named: the enzymes it leaves to the chip
      // make no lower ranked cut yield. Nor does a listed cut that
      // no row can hold: listing the names it outranks frees it nothing.
      const floor = clusters.map(() => Infinity);
      for (const index of skipped) {
        const c = clusterOf[index];
        if (priority(index) < floor[c] && rows.some((_, row) => (fits(index, row), fitCache.get(index * W + row)))) floor[c] = priority(index);
      }
      drawn = drawn.filter(d => {
        const index = d.spot.index;
        if (index < 0 || priority(index) <= floor[clusterOf[index]]) return true;
        skipped.add(index);
        return false;
      });
      const fitsRun = (line: ReturnType<typeof draw>) => fitsBox(line.box, taken)
        && !drawn.some(other => other.segments?.some(segment => segmentHitsBox(segment, line.run, 0)));
      // A shortened name can grow again if its row has room without moving another name.
      const shows = new Map<number, number>();
      drawn = drawn.map(d => {
        const index = d.spot.index;
        if (!short.has(index)) return d;
        const runs = list[index].item.short!;
        shows.set(index, 1);
        for (let count = d.spot.pole ? 1 : runs.length; count > 1; count--) {
          const wide = draw({ ...d.spot, width: runs[count - 1] });
          if (fitsRun(wide)) {
            shows.set(index, count);
            return wide;
          }
        }
        return d;
      });
      const out: CutterColumnResult = { names: [], more: [], unplaced: [] };
      for (const d of drawn) {
        if (!d.segments) continue;
        const [stub, chord] = d.segments, count = shows.get(d.spot.index);
        out.names.push({ key: list[d.spot.index].item.key, x: d.x, y: d.y, anchor: d.outward > 0 ? "start" : "end", box: d.box,
          leaderPathD: `M ${fmt(stub.x1)} ${fmt(stub.y1)} L ${fmt(stub.x2)} ${fmt(stub.y2)} L ${fmt(chord.x2)} ${fmt(chord.y2)}`, segments: d.segments,
          ...(count && count < list[d.spot.index].item.short!.length ? { short: count } : {}) });
      }
      // Combine adjacent counts only if the final digits fit on the first row.
      type Line = { more: CutterColumnMore; row: number; d: ReturnType<typeof draw>; sites: number };
      let last: Line | null = null;
      const lines: Line[] = [];
      clusters.forEach((cluster, c) => {
        const members = cluster.filter(member => skipped.has(member)), hidden = members.map(member => list[member].item.key);
        if (!hidden.length) return;
        const d = drawn.find(entry => entry.spot.cluster === c);
        if (!d || chipped.has(c)) { out.unplaced.push(...hidden); return; }
        const sites = sitesOf(members);
        if (last && last.row === d.spot.row - 1) {
          const merged = draw({ ...last.d.spot, width: o.moreWidth(last.sites + sites) });
          if (fitsRun(merged)) {
            last.more.keys.push(...hidden);
            last.more.text = cutMoreText(last.sites += sites);
            last.more.box = merged.box;
            last.row = d.spot.row;
            return;
          }
        }
        const bare = draw({ ...d.spot, width: o.moreWidth(sites) });
        if (!fitsRun(bare)) { out.unplaced.push(...hidden); return; }
        last = { more: { keys: hidden, text: cutMoreText(sites), x: d.x, y: d.y, anchor: d.outward > 0 ? "start" : "end", box: bare.box }, row: d.spot.row, d, sites };
        lines.push(last);
        out.more.push(last.more);
      });
      // A line may take its noun only where its own row has room: it moves no
      // name. Where the word does not fit at the column's x, the line may move
      // in by up to 20 px to end at the frame, clear of the ring band (the
      // ticks end 10 px past it) and of every tick.
      for (const { more, d, sites } of lines) {
        const width = o.moreWidth(sites, true), moved = (side > 0 ? frame.right - cx : cx - frame.left) - width - 2 * pad;
        for (const off of moved < d.spot.off && moved >= d.spot.off - 20 * u && moved >= reachAt(o.tickOuter - 9 * u, d.y) ? [d.spot.off, moved] : [d.spot.off]) {
          const line = draw({ ...d.spot, off, width }), { box, x } = line;
          if (fitsRun(line) && !drawn.some(other => other !== d && overlaps(box, other.box))
            && !list.some(({ item }) => {
              const [x1, y1] = pointOnCircle(cx, cy, o.tickOuter - 10 * u, item.theta), [x2, y2] = pointOnCircle(cx, cy, o.tickOuter, item.theta);
              return segmentHitsBox({ x1, y1, x2, y2 }, box, -u);
            })) { more.wide = { box, x }; break; }
        }
      }
      const hiddenCount = list.length - out.names.length, spilledCount = spilled.size;
      if (!best || hiddenCount < best.hidden || (hiddenCount === best.hidden && spilledCount < best.spilled)) {
        best = { hidden: hiddenCount, spilled: spilledCount, out };
      }
      // A cluster that still hides names tries one more name toward the pole.
      const grow = clusters.findIndex((cluster, c) => spill[c] < spillMax[c] && cluster.some(index => skipped.has(index)));
      if (grow < 0 || final) break;
      spill[grow]++;
      fitCache = new Map();
      held.clear();
      for (const index of over) held.add(index);
      stuckHeld.clear();
      noMore.clear();
    }
    if (best) {
      result.names.push(...best.out.names);
      result.more.push(...best.out.more);
      result.unplaced.push(...best.out.unplaced);
    } else {
      result.unplaced.push(...list.map(entry => entry.item.key));
    }
  }
  return result;
}
