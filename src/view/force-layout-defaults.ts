/**
 * force-layout-defaults.ts — Shared timing constants for the five graph modals.
 *
 * The values are tuned for the calm-UI requirement: graphs should appear
 * settled, never "explode and settle". Large normal-motion graphs paint their
 * seeded positions promptly and settle under the auto-fit camera. Large
 * reduced-motion graphs settle in slices before the first visible paint.
 */

/** Number of synchronous tick() calls before the canvas is shown. Tuned so
 *  small graphs (≤50 nodes) reach > 0.99 convergedRatio in this many ticks. */
export const WARMUP_TICKS = 30;

/** Maximum normal-motion invisible warmup. Keep equal to WARMUP_TICKS: live
 * CDP checks showed higher caps can block large graph modals long enough to
 * feel broken. */
export const MAX_INITIAL_FIT_WARMUP_TICKS = WARMUP_TICKS;

/** Reduced-motion users get a stronger no-visible-settle guarantee. */
export const REDUCED_MOTION_WARMUP_TICKS = 600;

/** Eased fade-in duration after warmup completes (milliseconds). */
export const FADE_IN_MS = 220;

/** Number of consecutive frames where convergedRatio > STABILITY_THRESHOLD
 *  before the rAF loop exits and the canvas stops repainting. */
export const STABLE_FRAMES_NEEDED = 30;

/** Convergence threshold above which a frame is "stable" (per-tick max
 *  displacement < 0.5 px relative to canvas extent). */
export const STABILITY_THRESHOLD = 0.995;

export const INITIAL_ANIMATION_BUDGET_MS = 4_000;
export const REHEAT_ANIMATION_BUDGET_MS = 900;

export function graphAnimationShouldContinue(
  now: number, deadline: number, stableStreak: number, firstPaintAt: number, dragging: boolean,
): boolean {
  return now < deadline && (
    dragging || stableStreak < STABLE_FRAMES_NEEDED || now - firstPaintAt < FADE_IN_MS
  );
}

export interface ForceLayoutWarmable {
  tick(dt: number): unknown;
  convergedRatio(): number;
  nodeCount?: number;
  tickSliced?: (
    yieldToBrowser: () => Promise<void>,
    onSlice?: (durationMs: number) => void,
    shouldContinue?: () => boolean,
  ) => Promise<unknown>;
}

export interface WarmForceLayoutOptions {
  reducedMotion?: boolean;
  restoredFromSnapshot?: boolean;
  minTicks?: number;
  maxTicks?: number;
  targetRatio?: number;
}

export function warmForceLayoutForInitialFit(
  layout: ForceLayoutWarmable,
  options: WarmForceLayoutOptions = {},
): number {
  if (options.restoredFromSnapshot) return 0;

  // Large normal-motion graphs paint their deterministic seed positions on
  // the next frame; the existing animation loop settles and auto-fits them.
  if (!options.reducedMotion && (layout.nodeCount ?? 0) > 300) return 0;

  if (!options.reducedMotion) {
    const ticks = Math.max(0, options.minTicks ?? WARMUP_TICKS);
    for (let i = 0; i < ticks; i++) layout.tick(1 / 60);
    return ticks;
  }

  const minTicks = Math.max(0, options.minTicks ?? WARMUP_TICKS);
  const maxTicks = Math.max(
    minTicks,
    options.maxTicks ?? REDUCED_MOTION_WARMUP_TICKS,
  );
  const targetRatio = options.targetRatio ?? STABILITY_THRESHOLD;
  let ticks = 0;
  while (ticks < maxTicks) {
    layout.tick(1 / 60);
    ticks += 1;
    if (ticks >= minTicks && layout.convergedRatio() >= targetRatio) break;
  }
  return ticks;
}

/** Settle a large reduced-motion layout while yielding between short slices.
 * Tick order stays identical to synchronous warmup for the same seed. */
export async function warmForceLayoutForInitialFitInSlices(
  layout: ForceLayoutWarmable,
  options: WarmForceLayoutOptions & {
    now?: () => number;
    yieldToBrowser?: () => Promise<void>;
    onSlice?: (durationMs: number) => void;
    isCurrent?: () => boolean;
  } = {},
): Promise<number> {
  if (options.restoredFromSnapshot) return 0;
  if ((layout.nodeCount ?? 0) <= 300) return warmForceLayoutForInitialFit(layout, options);
  if (!options.reducedMotion) return 0;
  const now = options.now ?? (() => performance.now());
  const yieldToBrowser = options.yieldToBrowser
    ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  const minTicks = Math.max(0, options.minTicks ?? WARMUP_TICKS);
  const maxTicks = Math.max(minTicks, options.maxTicks ?? REDUCED_MOTION_WARMUP_TICKS);
  const targetRatio = options.targetRatio ?? STABILITY_THRESHOLD;
  let ticks = 0;
  while (ticks < maxTicks && (options.isCurrent?.() ?? true)) {
    const start = now();
    do {
      if (layout.tickSliced) {
        await layout.tickSliced(yieldToBrowser, options.onSlice, options.isCurrent);
      } else {
        const tickStart = now();
        layout.tick(1 / 60);
        options.onSlice?.(now() - tickStart);
      }
      ticks += 1;
      if (ticks >= minTicks && layout.convergedRatio() >= targetRatio) break;
    } while (ticks < maxTicks && now() - start < 12);
    if (ticks >= minTicks && layout.convergedRatio() >= targetRatio) break;
    if (ticks < maxTicks) await yieldToBrowser();
  }
  return ticks;
}
