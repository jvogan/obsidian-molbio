/**
 * Shared molecular-coordinate primitives.
 *
 * The persisted plasmid model intentionally continues to expose plain
 * numbers.  These brands are an internal/type-level guard for code that moves
 * between the three coordinate conventions used by the workbench:
 *
 *   - Base1:       a 1-based, inclusive base position (1..length)
 *   - Span0:       a 0-based, half-open interval [start, end)
 *   - Boundary0:   a 0-based cut boundary (0..length)
 *
 * At runtime the values are numbers.  Conversion helpers reject non-finite,
 * non-integral, unsafe, or out-of-range input rather than allowing NaN,
 * Infinity, fractional coordinates, or negative modulo artefacts into a
 * molecular operation.
 */

/** A 1-based inclusive base position. */
export type Base1 = number & { readonly __coordinateBrand: "base-1" };

/** A 0-based half-open sequence offset. */
export type Offset0 = number & { readonly __coordinateBrand: "offset-0" };

/** A 0-based boundary between bases; 0 is before base 1 and length is after the last base. */
export type Boundary0 = number & { readonly __coordinateBrand: "boundary-0" };

/** A 0-based half-open interval [start, end). */
export interface Span0 {
  start: Offset0;
  /** Exclusive end boundary; this may equal the sequence length. */
  end: Boundary0;
}

/** A circular inclusive range split at the origin into non-wrapping spans. */
export interface CircularSpanSplit {
  /** The original 1-based inclusive range, retained for diagnostics. */
  start: Base1;
  end: Base1;
  /** One span for a non-wrapping range, two spans for an origin-wrapping range. */
  spans: Span0[];
  /** Number of bases covered by the inclusive range. */
  length: number;
  /** Whether the input range crossed the origin (start > end). */
  wrapsOrigin: boolean;
}

/** A continuous unwrapped 0-based half-open representation of a circular range. */
export interface UnwrappedCircularSpan {
  /** Start is always in [0, length - 1]. */
  start: Offset0;
  /** End may be greater than length; the represented interval is [start, end). */
  end: number;
  /** Number of bases covered by the interval. */
  length: number;
  wrapsOrigin: boolean;
}

/** True only for finite safe integers. */
export function isFiniteInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

/** True only for a valid positive sequence length. */
export function isPositiveLength(value: unknown): value is number {
  return isFiniteInteger(value) && value > 0;
}

/**
 * Convert an arbitrary number to a 1-based base, or return null when it is not
 * a finite integer in the optional sequence range.
 */
export function toBase1(value: unknown, length?: number): Base1 | null {
  if (!isFiniteInteger(value) || value < 1) return null;
  if (length !== undefined && (!isPositiveLength(length) || value > length)) return null;
  return value as Base1;
}

/** Convert an arbitrary number to a 0-based sequence offset, or null on invalid input. */
export function toOffset0(value: unknown, length?: number): Offset0 | null {
  if (!isFiniteInteger(value) || value < 0) return null;
  if (length !== undefined && (!isPositiveLength(length) || value >= length)) return null;
  return value as Offset0;
}

/** Convert an arbitrary number to a 0-based boundary, or null on invalid input. */
export function toBoundary0(value: unknown, length?: number): Boundary0 | null {
  if (!isFiniteInteger(value) || value < 0) return null;
  if (length !== undefined && (!isPositiveLength(length) || value > length)) return null;
  return value as Boundary0;
}

/** Throwing counterpart to {@link toBase1} for public API boundaries. */
export function requireBase1(value: unknown, length?: number): Base1 {
  const converted = toBase1(value, length);
  if (converted === null) {
    throw new RangeError(`Expected a finite integer base position in [1..${length ?? "∞"}], got ${String(value)}.`);
  }
  return converted;
}

/** Throwing counterpart to {@link toOffset0}. */
export function requireOffset0(value: unknown, length?: number): Offset0 {
  const converted = toOffset0(value, length);
  if (converted === null) {
    throw new RangeError(`Expected a finite integer offset in [0..${length === undefined ? "∞" : Math.max(0, length - 1)}], got ${String(value)}.`);
  }
  return converted;
}

/** Throwing counterpart to {@link toBoundary0}. */
export function requireBoundary0(value: unknown, length?: number): Boundary0 {
  const converted = toBoundary0(value, length);
  if (converted === null) {
    throw new RangeError(`Expected a finite integer boundary in [0..${length ?? "∞"}], got ${String(value)}.`);
  }
  return converted;
}

/**
 * Mathematical modulo. Unlike JavaScript's `%`, this is always in [0, modulus)
 * even when value is arbitrarily negative. Invalid values throw instead of
 * returning NaN.
 */
export function positiveModulo(value: number, modulus: number): number {
  if (!isFiniteInteger(value)) {
    throw new RangeError(`Modulo value must be a finite integer, got ${String(value)}.`);
  }
  if (!isPositiveLength(modulus)) {
    throw new RangeError(`Modulo modulus must be a positive finite integer, got ${String(modulus)}.`);
  }
  return ((value % modulus) + modulus) % modulus;
}

/** Wrap an arbitrary 0-based offset into [0, length - 1]. */
export function wrapOffset0(value: number, length: number): Offset0 {
  return positiveModulo(value, length) as Offset0;
}

/** Wrap an arbitrary 0-based boundary into [0, length - 1] for circular bases. */
export function wrapBoundary0(value: number, length: number): Boundary0 {
  return positiveModulo(value, length) as Boundary0;
}

/** Wrap an arbitrary 1-based base position into [1, length]. */
export function wrapBase1(value: number, length: number): Base1 {
  // Compute modulo on the original value so the smallest safe integer does
  // not become unsafe merely by subtracting one before validation.
  const remainder = positiveModulo(value, length);
  return (remainder === 0 ? length : remainder) as Base1;
}

/** Convert a 1-based inclusive non-wrapping range to a 0-based half-open span. */
export function inclusiveToHalfOpen(start: number, end: number, length?: number): Span0 | null {
  const startBase = toBase1(start, length);
  const endBase = toBase1(end, length);
  if (startBase === null || endBase === null || startBase > endBase) return null;
  return { start: (startBase - 1) as Offset0, end: (endBase as number) as Boundary0 };
}

/**
 * Split a 1-based inclusive circular range into one or two non-wrapping
 * 0-based half-open spans. `start === end` means one base, not the whole
 * molecule. A full molecule is expressed as 1..length.
 */
export function splitCircularInclusive(
  start: number,
  end: number,
  length: number,
): CircularSpanSplit | null {
  const startBase = toBase1(start, length);
  const endBase = toBase1(end, length);
  if (startBase === null || endBase === null) return null;

  if (startBase <= endBase) {
    return {
      start: startBase,
      end: endBase,
      spans: [{ start: (startBase - 1) as Offset0, end: (endBase as number) as Boundary0 }],
      length: endBase - startBase + 1,
      wrapsOrigin: false,
    };
  }

  const spans: Span0[] = [
    { start: (startBase - 1) as Offset0, end: length as Boundary0 },
    { start: 0 as Offset0, end: (endBase as number) as Boundary0 },
  ];
  return {
    start: startBase,
    end: endBase,
    spans,
    length: length - startBase + 1 + endBase,
    wrapsOrigin: true,
  };
}

/**
 * Unwrap a circular 1-based inclusive range into one continuous 0-based
 * half-open span. The returned end may exceed `length`; callers can use that
 * representation for distance/overlap arithmetic without special casing the
 * origin.
 */
export function unwrapCircularInclusive(
  start: number,
  end: number,
  length: number,
): UnwrappedCircularSpan | null {
  const split = splitCircularInclusive(start, end, length);
  if (!split) return null;
  const unwrappedStart = split.start - 1;
  return {
    start: unwrappedStart as Offset0,
    end: unwrappedStart + split.length,
    length: split.length,
    wrapsOrigin: split.wrapsOrigin,
  };
}

/** Convert a valid 1-based base to the boundary immediately after that base. */
export function base1ToBoundaryAfter(base: number, length: number): Boundary0 | null {
  const converted = toBase1(base, length);
  return converted === null ? null : (converted as number) as Boundary0;
}

/** Convert a 0-based boundary to the 1-based base immediately before it. */
export function boundaryToBase1Before(boundary: number, length: number): Base1 | null {
  const converted = toBoundary0(boundary, length);
  if (converted === null || converted === 0) return null;
  return converted as number as Base1;
}
