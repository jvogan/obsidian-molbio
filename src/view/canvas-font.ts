/**
 * canvas-font.ts
 *
 * Canvas 2D contexts cannot resolve CSS custom properties. Assigning
 * `ctx.font = "12px var(--font-text), system-ui"` is rejected silently and the
 * context keeps its previous font (initially 10px sans-serif), causing graph
 * labels to render undersized and `measureText` to under-measure them.
 *
 * This helper resolves the theme's text font family from the canvas element's
 * computed style once and caches it per canvas. Call
 * `invalidateCanvasFont(canvas)` when the theme or font settings change.
 */

const FALLBACK_FAMILY = "system-ui, sans-serif";
const familyCache = new WeakMap<HTMLCanvasElement, string>();

function resolveFamily(canvas: HTMLCanvasElement): string {
  const cached = familyCache.get(canvas);
  if (cached) return cached;
  let family = "";
  try {
    const view = canvas.ownerDocument?.defaultView;
    const style = view?.getComputedStyle(canvas);
    const customFont = style?.getPropertyValue("--font-text").trim() ?? "";
    const computedFont = style?.fontFamily?.trim() ?? "";
    // A custom property can itself contain var(); canvas cannot resolve that either.
    if (customFont && !customFont.includes("var(")) {
      family = customFont;
    } else if (computedFont && !computedFont.includes("var(")) {
      family = computedFont;
    }
  } catch {
    family = "";
  }
  if (!family) family = FALLBACK_FAMILY;
  familyCache.set(canvas, family);
  return family;
}

/**
 * Build a valid canvas font string, for example `canvasFont(canvas, 12)` or
 * `canvasFont(canvas, 12, "600")`.
 */
export function canvasFont(canvas: HTMLCanvasElement, px: number, prefix = ""): string {
  const size = Number.isFinite(px) && px > 0 ? px : 12;
  const lead = prefix.trim();
  return `${lead ? `${lead} ` : ""}${size}px ${resolveFamily(canvas)}`;
}

/** Drop the cached family so the next `canvasFont` call re-reads the theme. */
export function invalidateCanvasFont(canvas: HTMLCanvasElement): void {
  familyCache.delete(canvas);
}
