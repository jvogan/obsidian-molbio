/**
 * Pure geometry for the restriction digest gel preview.
 *
 * The modal renderer consumes this file so SVG lane labels can be verified in
 * Node without opening Obsidian. Coordinates are in the SVG viewBox.
 */

export const DIGEST_GEL_LADDER_BANDS = [100, 200, 500, 1000, 2000, 5000, 10000] as const;

export interface DigestGelLayoutConfig {
  height: number;
  width: number;
  paddingTop: number;
  paddingBottom: number;
  ladderBarX: number;
  ladderBarWidth: number;
  ladderLabelX: number;
  dividerX: number;
  sampleBarX: number;
  sampleBarWidth: number;
  fragmentLabelX: number;
  minLabelGap: number;
  estimatedLabelCharWidth: number;
}

export const DEFAULT_DIGEST_GEL_LAYOUT: DigestGelLayoutConfig = {
  height: 178,
  width: 292,
  paddingTop: 32,
  paddingBottom: 12,
  ladderBarX: 12,
  ladderBarWidth: 58,
  ladderLabelX: 78,
  dividerX: 128,
  sampleBarX: 146,
  sampleBarWidth: 66,
  fragmentLabelX: 222,
  minLabelGap: 15,
  estimatedLabelCharWidth: 5.2,
};

/**
 * The digest dialog's gel. Fragment labels are 12 px monospace, 7.4 viewBox
 * units per character as rendered; the dialog passes measured widths when it
 * has a 2D canvas.
 */
export const DIGEST_MODAL_GEL_LAYOUT: DigestGelLayoutConfig = {
  ...DEFAULT_DIGEST_GEL_LAYOUT,
  width: 600,
  height: 324,
  ladderBarWidth: 90,
  ladderLabelX: 112,
  dividerX: 184,
  sampleBarX: 204,
  sampleBarWidth: 140,
  fragmentLabelX: 354,
  minLabelGap: 20,
  estimatedLabelCharWidth: 7.4,
};

export interface DigestGelScale {
  scaleMin: number;
  scaleMax: number;
  scaleLogMin: number;
  scaleLogMax: number;
}

export interface DigestGelBandLayout {
  length: number;
  y: number;
  height: number;
  opacity: number;
}

export interface DigestGelDisplayBandEntry {
  length: number;
  count: number;
}

export interface DigestGelDisplayBandLayout {
  text: string;
  count: number;
  y: number;
  height: number;
  opacity: number;
  sourceYs: number[];
  sourceIndexes: number[];
  lengths: DigestGelDisplayBandEntry[];
}

export interface DigestGelLabelLayout {
  text: string;
  count: number;
  y: number;
  sourceY: number;
  /** A 1-unit leader from the band to a label packed more than 3 units off it; null when the label sits beside its band. */
  leaderPathD: string | null;
  sourceYs: number[];
  x: number;
  estimatedWidth: number;
  right: number;
}

export interface DigestGelLayout {
  config: DigestGelLayoutConfig;
  scale: DigestGelScale;
  visibleLadderBands: number[];
  bands: DigestGelBandLayout[];
  displayBands: DigestGelDisplayBandLayout[];
  labels: DigestGelLabelLayout[];
  omittedLabelCount: number;
}

export function computeDigestGelScale(
  fragmentLengths: readonly number[],
  ladderBands: readonly number[] = DIGEST_GEL_LADDER_BANDS,
): DigestGelScale {
  const lengths = fragmentLengths.map((length) => Math.max(1, length));
  const maxFragmentLength = Math.max(...lengths, 1);
  const minFragmentLength = Math.min(...lengths, maxFragmentLength);
  const targetScaleMax = Math.max(maxFragmentLength * 1.6, 200);
  const scaleMax =
    ladderBands.find((bp) => bp >= targetScaleMax) ??
    Math.max(12000, Math.ceil(targetScaleMax / 1000) * 1000);
  const scaleMin = Math.max(1, Math.min(80, minFragmentLength * 0.75));
  const scaleLogMin = Math.log10(scaleMin);
  const scaleLogMax = Math.log10(Math.max(scaleMax, scaleMin + 1));
  return { scaleMin, scaleMax, scaleLogMin, scaleLogMax };
}

export function digestGelBpToY(
  bp: number,
  scale: DigestGelScale,
  config: DigestGelLayoutConfig = DEFAULT_DIGEST_GEL_LAYOUT,
): number {
  const innerHeight = config.height - config.paddingTop - config.paddingBottom;
  const logBp = Math.log10(Math.max(bp, 1));
  const frac = (logBp - scale.scaleLogMin) / (scale.scaleLogMax - scale.scaleLogMin);
  return config.paddingTop + (1 - Math.min(1, Math.max(0, frac))) * innerHeight;
}

export function formatDigestGelLengthLabel(length: number, count = 1): string {
  const safeLength = Math.max(1, Math.round(length));
  const base = safeLength >= 1000
    ? `${(safeLength / 1000).toFixed(1)} kb`
    : `${safeLength} bp`;
  if (count <= 1) return base;
  return `${base} ×${count}`;
}

function formatDigestGelClusterLabel(entries: readonly { length: number; count: number }[]): string {
  if (entries.length === 0) return "";
  if (entries.length === 1) return formatDigestGelLengthLabel(entries[0].length, entries[0].count);

  const sorted = [...entries].sort((a, b) => b.length - a.length);
  const totalCount = sorted.reduce((sum, entry) => sum + entry.count, 0);
  if (sorted.length > 3) return `×${totalCount}`;

  const allBp = sorted.every((entry) => entry.length < 1000);
  if (allBp) {
    const hasRepeats = sorted.some((entry) => entry.count > 1);
    if (hasRepeats) {
      const parts = sorted
        .map((entry) => {
          const base = String(Math.max(1, Math.round(entry.length)));
          return entry.count > 1 ? `${base}×${entry.count}` : base;
        })
        .join("/");
      return `${parts} bp`;
    }
    const parts = sorted.map((entry) => {
      const base = String(Math.max(1, Math.round(entry.length)));
      return entry.count > 1 ? `${base}×${entry.count}` : base;
    });
    return `${parts.join("/")} bp`;
  }

  const parts = sorted.map((entry) => {
    const base = entry.length >= 1000
      ? `${(entry.length / 1000).toFixed(1)} kb`
      : `${entry.length} bp`;
    return entry.count > 1 ? `${base} ×${entry.count}` : base;
  });
  return parts.join(" / ");
}

/**
 * Label texts from longest to shortest: the full label, the sizes without
 * their counts, then the band count. Band titles keep the counts.
 */
function digestGelLabelCandidates(text: string, lengths: ReadonlyMap<number, number>, count: number): string[] {
  const sizes = Array.from(lengths.keys(), (length) => ({ length, count: 1 }));
  const candidates = [text];
  if (sizes.length <= 3) candidates.push(formatDigestGelClusterLabel(sizes));
  if (count > 1) candidates.push(`×${count}`);
  return [...new Set(candidates)];
}

/** Labels are drawn with their baseline 4 units below their band's centre. */
const LABEL_BASELINE_OFFSET = 4;
const LABEL_LEADER_MIN_DRIFT = 3;

function digestGelLabelLeaderPath(bandY: number, labelY: number, config: DigestGelLayoutConfig): string | null {
  const labelMidY = labelY - LABEL_BASELINE_OFFSET;
  if (Math.abs(labelMidY - bandY) <= LABEL_LEADER_MIN_DRIFT) return null;
  const bandRight = config.sampleBarX + config.sampleBarWidth;
  const fmt = (value: number) => Number(value.toFixed(2));
  return `M ${bandRight + 1} ${fmt(bandY)} L ${bandRight + 4} ${fmt(bandY)} L ${config.fragmentLabelX - 2} ${fmt(labelMidY)}`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function bandOpacity(mass: number, maximumMass: number): number {
  // Equal copy number contributes DNA mass proportional to fragment length.
  // A small visibility pedestal keeps a short band visible in either theme;
  // the remaining signal is linear in mass, with no per-copy brightness bonus.
  return Number((0.28 + 0.66 * Math.min(1, mass / Math.max(1, maximumMass))).toFixed(2));
}

/**
 * `measureLabelWidth` returns a label's rendered width in viewBox units.
 * Without it, labels are estimated at `config.estimatedLabelCharWidth` per
 * character.
 */
export function computeDigestGelLayout(
  fragmentLengths: readonly number[],
  config: DigestGelLayoutConfig = DEFAULT_DIGEST_GEL_LAYOUT,
  measureLabelWidth?: (text: string) => number,
): DigestGelLayout {
  const lengths = fragmentLengths.map((length) => Math.max(1, Math.round(length)));
  const scale = computeDigestGelScale(lengths);
  const maxLength = Math.max(...lengths, 1);

  const bands = lengths.map((length): DigestGelBandLayout => {
    const mass = Math.sqrt(length / maxLength);
    return {
      length,
      y: digestGelBpToY(length, scale, config),
      height: Number((2 + mass * 3).toFixed(2)),
      opacity: bandOpacity(length, maxLength),
    };
  });

  const labelGroups: Array<{
    y: number;
    weightedY: number;
    count: number;
    lengths: Map<number, number>;
    sourceYs: number[];
    sourceIndexes: number[];
    maxHeight: number;
    mass: number;
  }> = [];
  const clusterGap = Math.max(3, Math.min(8, config.minLabelGap * 0.45));
  for (const { band, index } of bands
    .map((band, index) => ({ band, index }))
    .sort((a, b) => a.band.y - b.band.y)) {
    const previous = labelGroups[labelGroups.length - 1];
    if (previous && Math.abs(band.y - previous.y) <= clusterGap) {
      const nextCount = previous.count + 1;
      previous.weightedY += band.y;
      previous.count = nextCount;
      previous.y = previous.weightedY / nextCount;
      previous.lengths.set(band.length, (previous.lengths.get(band.length) ?? 0) + 1);
      previous.sourceYs.push(band.y);
      previous.sourceIndexes.push(index);
      previous.maxHeight = Math.max(previous.maxHeight, band.height);
      previous.mass += band.length;
    } else {
      labelGroups.push({
        y: band.y,
        weightedY: band.y,
        count: 1,
        lengths: new Map([[band.length, 1]]),
        sourceYs: [band.y],
        sourceIndexes: [index],
        maxHeight: band.height,
        mass: band.length,
      });
    }
  }

  const maximumMass = Math.max(1, ...labelGroups.map((group) => group.mass));
  const displayBands = labelGroups.map((group): DigestGelDisplayBandLayout => {
    const lengths = Array.from(group.lengths, ([length, count]) => ({ length, count }))
      .sort((a, b) => b.length - a.length);
    const clusteredHeightBonus = group.count > 1 ? Math.min(2.4, (group.count - 1) * 0.9) : 0;
    return {
      text: formatDigestGelClusterLabel(lengths),
      count: group.count,
      y: Number(group.y.toFixed(2)),
      height: Number((group.maxHeight + clusteredHeightBonus).toFixed(2)),
      opacity: bandOpacity(group.mass, maximumMass),
      sourceYs: group.sourceYs
        .map((sourceY) => Number(sourceY.toFixed(2)))
        .sort((a, b) => a - b),
      sourceIndexes: [...group.sourceIndexes].sort((a, b) => a - b),
      lengths,
    };
  });

  const labelTop = config.paddingTop + 8;
  const labelBottom = config.height - 8;
  const labelCapacity = Math.max(0, Math.floor((labelBottom - labelTop) / config.minLabelGap) + 1);
  const rawRows = labelGroups
    .map((group) => ({
      ...group,
      text: formatDigestGelClusterLabel(
        Array.from(group.lengths, ([length, count]) => ({ length, count })),
      ),
      labelY: group.y + LABEL_BASELINE_OFFSET,
    }))
    .sort((a, b) => a.labelY - b.labelY);
  // Opacity follows group mass: keep the faintest display bands labelled first.
  const visibleRows = rawRows.sort((a, b) => a.mass - b.mass).slice(0, labelCapacity)
    .sort((a, b) => a.labelY - b.labelY);
  const omittedLabelCount = Math.max(0, rawRows.length - visibleRows.length);

  const packedRows = visibleRows.map((row) => ({
    ...row,
    labelY: clamp(row.labelY, labelTop, labelBottom),
  }));
  for (let i = 1; i < packedRows.length; i++) {
    packedRows[i].labelY = Math.max(packedRows[i].labelY, packedRows[i - 1].labelY + config.minLabelGap);
  }
  for (let i = packedRows.length - 1; i >= 0; i--) {
    const nextY = i < packedRows.length - 1
      ? packedRows[i + 1].labelY - config.minLabelGap
      : labelBottom;
    packedRows[i].labelY = clamp(packedRows[i].labelY, labelTop, nextY);
  }

  const labelWidth = measureLabelWidth ?? ((text: string) => text.length * config.estimatedLabelCharWidth);
  // Measured widths are exact; estimates keep 4 units of slack at the edge.
  const labelRoom = config.width - config.fragmentLabelX - (measureLabelWidth ? 1 : 4);
  const labels = packedRows.map((row): DigestGelLabelLayout => {
    const candidates = digestGelLabelCandidates(row.text, row.lengths, row.count);
    const text = candidates.find((candidate) => labelWidth(candidate) <= labelRoom) ?? candidates[candidates.length - 1];
    const estimatedWidth = labelWidth(text);
    return {
      text,
      count: row.count,
      y: Number(row.labelY.toFixed(2)),
      sourceY: Number(row.y.toFixed(2)),
      leaderPathD: digestGelLabelLeaderPath(row.y, row.labelY, config),
      sourceYs: row.sourceYs
        .map((sourceY) => Number(sourceY.toFixed(2)))
        .sort((a, b) => a - b),
      x: config.fragmentLabelX,
      estimatedWidth: Number(estimatedWidth.toFixed(2)),
      right: Number((config.fragmentLabelX + estimatedWidth).toFixed(2)),
    };
  });

  return {
    config,
    scale,
    visibleLadderBands: DIGEST_GEL_LADDER_BANDS.filter((bp) => bp >= 100 && bp <= scale.scaleMax),
    bands,
    displayBands,
    labels,
    omittedLabelCount,
  };
}
