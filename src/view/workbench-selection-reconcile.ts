/**
 * Coordinate reconciliation for persisted Workbench range selections.
 *
 * This helper deliberately has no Obsidian or Workbench-state imports.  It is
 * used by the state model and can therefore be exercised directly by the
 * regression suite without loading the plugin bundle.
 */

export interface ReconciliableWorkbenchRange {
  startBp: number;
  endBp: number;
  kind: string;
}

export interface ReconciliablePlasmid {
  length: number;
  topology: string;
}

/**
 * Reconcile a persisted range against the current construct length.
 *
 * Ordinary ranges are clipped to the current bounds. A restriction-site
 * selection whose recognition span was clipped is discarded because its
 * persisted site identity is no longer trustworthy. Malformed linear ranges
 * are rejected rather than handed to a renderer that would silently reorder
 * their endpoints.
 */
export function reconcileWorkbenchRangeForPlasmid<T extends ReconciliableWorkbenchRange>(
  range: T,
  plasmid: ReconciliablePlasmid,
): T | null {
  const length = normalizeRangeLength(plasmid.length);
  if (length === null) return null;
  if (
    !Number.isInteger(range.startBp)
    || !Number.isInteger(range.endBp)
    || range.startBp < 1
    || range.endBp < 1
  ) return null;

  const startWasClipped = range.startBp > length;
  const endWasClipped = range.endBp > length;
  if (range.kind === "restriction-site" && (startWasClipped || endWasClipped)) {
    return null;
  }
  // A range wholly beyond the new sequence has no surviving base to select.
  // Clamping both endpoints to the final base would invent a selection that
  // never intersected the restored source.
  if (startWasClipped && endWasClipped) return null;

  const startBp = clampInteger(range.startBp, 1, length);
  const endBp = clampInteger(range.endBp, 1, length);
  if (plasmid.topology === "linear" && startBp > endBp) return null;

  if (startBp === range.startBp && endBp === range.endBp) return { ...range };
  return { ...range, startBp, endBp };
}

function normalizeRangeLength(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) return null;
  return Math.floor(raw);
}

function clampInteger(raw: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(raw)));
}
