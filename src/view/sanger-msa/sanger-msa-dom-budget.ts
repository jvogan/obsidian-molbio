/**
 * Pure density helpers for Sanger/MSA overview chrome.
 *
 * The full mismatch and quality arrays remain the source of truth for
 * navigation, readouts, copy/export, and consensus. Only decorative DOM marks
 * are binned when their count exceeds a fixed budget.
 */

export const SANGER_CANVAS_EVENT_MARKER_BUDGET = 640;
export const SANGER_TRACE_MARKER_TOTAL_BUDGET = 12_000;
export const SANGER_COVERAGE_MARKER_TOTAL_BUDGET = 800;
export const SANGER_ASSEMBLY_MARKER_TOTAL_BUDGET = 600;
export const SANGER_SELECTED_PREVIEW_MARKER_BUDGET = 180;
export const SANGER_TRACE_POSITION_LABEL_BUDGET = 240;

export interface PositionDensityBin {
  start: number;
  end: number;
  representative: number;
  count: number;
  exact: boolean;
}

export interface PositionedValue {
  position: number;
  value: number;
}

export interface PositionedValueBin extends PositionDensityBin {
  minValue: number;
  maxValue: number;
  meanValue: number;
}

export interface PositionDensityAccumulator {
  readonly itemCount: number;
  add(position: number): void;
  finish(): PositionDensityBin[];
}

function finiteBounds(minPosition: number, maxPosition: number): { min: number; max: number } {
  const min = Number.isFinite(minPosition) ? minPosition : 0;
  const max = Number.isFinite(maxPosition) ? maxPosition : min;
  return max >= min ? { min, max } : { min: max, max: min };
}

/**
 * Keep one exact bin per point for ordinary data. For dense inputs, aggregate
 * into at most `maxBins` coordinate bins while retaining observed min/max and
 * a representative exact coordinate for navigation fallback.
 */
export function createBoundedPositionBinAccumulator(
  minPosition: number,
  maxPosition: number,
  maxBins: number,
): PositionDensityAccumulator {
  const budget = Math.max(0, Math.floor(Number.isFinite(maxBins) ? maxBins : 0));
  const { min, max } = finiteBounds(minPosition, maxPosition);
  let validCount = 0;
  const exactPositions: number[] = [];
  const span = Math.max(Number.EPSILON, max - min);
  let count: Uint32Array | null = null;
  let observedMin: Float64Array | null = null;
  let observedMax: Float64Array | null = null;
  let representative: Float64Array | null = null;

  const addToAggregates = (position: number): void => {
    if (!count || !observedMin || !observedMax || !representative) return;
    const index = Math.max(0, Math.min(
      budget - 1,
      Math.floor(((position - min) / span) * budget),
    ));
    if (count[index] === 0) representative[index] = position;
    count[index]++;
    if (position < observedMin[index]) observedMin[index] = position;
    if (position > observedMax[index]) observedMax[index] = position;
  };

  return {
    get itemCount(): number {
      return validCount;
    },
    add(position): void {
      if (budget === 0 || !Number.isFinite(position) || position < min || position > max) return;
      validCount++;
      if (!count && validCount <= budget) {
        exactPositions.push(position);
        return;
      }
      if (!count) {
        count = new Uint32Array(budget);
        observedMin = new Float64Array(budget);
        observedMax = new Float64Array(budget);
        representative = new Float64Array(budget);
        observedMin.fill(Number.POSITIVE_INFINITY);
        observedMax.fill(Number.NEGATIVE_INFINITY);
        for (const exactPosition of exactPositions) addToAggregates(exactPosition);
        exactPositions.length = 0;
      }
      addToAggregates(position);
    },
    finish(): PositionDensityBin[] {
      if (validCount === 0) return [];
      if (!count || !observedMin || !observedMax || !representative) {
        return exactPositions.map((position) => ({
          start: position,
          end: position,
          representative: position,
          count: 1,
          exact: true,
        }));
      }
      const bins: PositionDensityBin[] = [];
      for (let index = 0; index < budget; index++) {
        if (count[index] === 0) continue;
        bins.push({
          start: observedMin[index],
          end: observedMax[index],
          representative: representative[index],
          count: count[index],
          exact: count[index] === 1,
        });
      }
      return bins;
    },
  };
}

/** Single-pass iterable wrapper; safe for generators and multi-million inputs. */
export function buildBoundedPositionBins(
  positions: Iterable<number>,
  minPosition: number,
  maxPosition: number,
  maxBins: number,
): PositionDensityBin[] {
  const accumulator = createBoundedPositionBinAccumulator(
    minPosition,
    maxPosition,
    maxBins,
  );
  for (const position of positions) accumulator.add(position);
  return accumulator.finish();
}

export function buildBoundedPositionedValueBins(
  values: readonly PositionedValue[],
  minPosition: number,
  maxPosition: number,
  maxBins: number,
): PositionedValueBin[] {
  return buildBoundedIndexedValueBins(
    values.length,
    (index) => values[index],
    minPosition,
    maxPosition,
    maxBins,
  );
}

/**
 * Streaming/indexed variant for large quality arrays. The resolver is invoked
 * twice only when aggregation is necessary, avoiding a second array of
 * millions of `{position, value}` objects.
 */
export function buildBoundedIndexedValueBins(
  itemCount: number,
  resolveItem: (index: number) => PositionedValue | null | undefined,
  minPosition: number,
  maxPosition: number,
  maxBins: number,
): PositionedValueBin[] {
  const budget = Math.max(0, Math.floor(Number.isFinite(maxBins) ? maxBins : 0));
  const length = Math.max(0, Math.floor(Number.isFinite(itemCount) ? itemCount : 0));
  if (budget === 0 || length === 0) return [];
  const { min, max } = finiteBounds(minPosition, maxPosition);
  let validCount = 0;
  const exactValues: PositionedValue[] = [];
  const isValid = (item: PositionedValue | null | undefined): item is PositionedValue => Boolean(
    item
    && Number.isFinite(item.position)
    && item.position >= min
    && item.position <= max
    && Number.isFinite(item.value),
  );
  for (let index = 0; index < length; index++) {
    const item = resolveItem(index);
    if (!isValid(item)) continue;
    validCount++;
    if (validCount <= budget) exactValues.push(item);
  }
  if (validCount === 0) return [];

  if (validCount <= budget) {
    return exactValues.map(({ position, value }) => ({
      start: position,
      end: position,
      representative: position,
      count: 1,
      exact: true,
      minValue: value,
      maxValue: value,
      meanValue: value,
    }));
  }

  const span = Math.max(Number.EPSILON, max - min);
  const counts = new Uint32Array(budget);
  const observedMin = new Float64Array(budget);
  const observedMax = new Float64Array(budget);
  const representative = new Float64Array(budget);
  const minValue = new Float64Array(budget);
  const maxValue = new Float64Array(budget);
  const valueSum = new Float64Array(budget);
  observedMin.fill(Number.POSITIVE_INFINITY);
  observedMax.fill(Number.NEGATIVE_INFINITY);
  minValue.fill(Number.POSITIVE_INFINITY);
  maxValue.fill(Number.NEGATIVE_INFINITY);

  for (let itemIndex = 0; itemIndex < length; itemIndex++) {
    const item = resolveItem(itemIndex);
    if (!isValid(item)) continue;
    const index = Math.max(0, Math.min(
      budget - 1,
      Math.floor(((item.position - min) / span) * budget),
    ));
    if (counts[index] === 0) representative[index] = item.position;
    counts[index]++;
    valueSum[index] += item.value;
    if (item.position < observedMin[index]) observedMin[index] = item.position;
    if (item.position > observedMax[index]) observedMax[index] = item.position;
    if (item.value < minValue[index]) minValue[index] = item.value;
    if (item.value > maxValue[index]) maxValue[index] = item.value;
  }

  const bins: PositionedValueBin[] = [];
  for (let index = 0; index < budget; index++) {
    const count = counts[index];
    if (count === 0) continue;
    bins.push({
      start: observedMin[index],
      end: observedMax[index],
      representative: representative[index],
      count,
      exact: count === 1,
      minValue: minValue[index],
      maxValue: maxValue[index],
      meanValue: valueSum[index] / count,
    });
  }
  return bins;
}

/**
 * Allocate one lane's share of a global marker allowance. Remainders are
 * assigned to the earliest lane indexes; summing all lane allocations never
 * exceeds `totalBudget`, even when there are more lanes than markers.
 */
export function markerBudgetPerLane(
  totalBudget: number,
  laneCount: number,
  maximumPerLane: number,
  laneIndex = 0,
): number {
  const total = Math.max(0, Math.floor(Number.isFinite(totalBudget) ? totalBudget : 0));
  const lanes = Math.max(1, Math.floor(Number.isFinite(laneCount) ? laneCount : 1));
  const maximum = Math.max(0, Math.floor(Number.isFinite(maximumPerLane) ? maximumPerLane : 0));
  if (total === 0 || maximum === 0) return 0;
  const index = Math.max(0, Math.min(
    lanes - 1,
    Math.floor(Number.isFinite(laneIndex) ? laneIndex : 0),
  ));
  const base = Math.floor(total / lanes);
  const remainder = total % lanes;
  return Math.min(maximum, base + (index < remainder ? 1 : 0));
}
