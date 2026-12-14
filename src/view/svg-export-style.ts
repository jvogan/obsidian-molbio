/**
 * svg-export-style.ts — Shared helper for inlining computed CSS styles onto a
 * cloned SVG so the resulting file renders correctly when read outside the
 * plugin's CSS cascade (e.g. Quick Look, browser, vector editors, downstream
 * raster pipelines).
 *
 * Export sites that use it:
 *
 * 1. `export-map.ts` — circular plasmid map → SVG/PNG
 * 2. `digest-modal.ts` — restriction-digest gel → PNG
 * 3. `sankey-modal.ts` — provenance sankey → PNG
 *
 * Callers describe their intent via {@link InlineSvgOptions}; the helper
 * handles the rest:
 *
 *   - The copied property list includes `paint-order`, `dominant-baseline`,
 *     `text-rendering`, and `vector-effect` as well as the basic paint,
 *     stroke, opacity and font properties. `paint-order: stroke fill` keeps
 *     the 3px white halo on feature labels under the dark text.
 *   - `background` decides whether/which background rect is prepended. The
 *     `theme` option bakes the active Obsidian theme into the file, so a
 *     dark-mode export is a dark square for a light-mode reader.
 *   - `portableFonts: true` sanitizes any font-family stack containing a
 *     quoted `"??"` placeholder, swapping in a portable CSS stack.
 *
 * The no-modal SVG command path uses `background: "white"` and
 * `portableFonts: true` by default so the file is shareable.
 */

/**
 * Background mode for the rasterized/serialized SVG.
 *
 * - `"theme"` — use Obsidian's `--background-primary`.
 *   Bakes the current light/dark appearance into the file. Useful for
 *   self-contained embeds inside the same vault; bad for sharing.
 * - `"white"` — always paint a solid white rect underneath. Default for
 *   non-modal exports.
 * - `"transparent"` — no background rect; preserves alpha for compositing.
 */
export type SvgExportBackground = "theme" | "white" | "dark" | "transparent";

function exportRgb(value: string): number[] | null {
  const hex = value.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i)?.[1];
  if (hex) {
    const full = hex.length <= 4 ? [...hex].map((c) => c + c).join("") : hex;
    return [...[0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)), full.length === 8 ? parseInt(full.slice(6), 16) / 255 : 1];
  }
  const rgb = value.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?/i);
  return rgb ? [...rgb.slice(1, 4).map(Number), rgb[4] === undefined ? 1 : Number(rgb[4])] : null;
}

/** Black or white against the actual alpha-composited feature, at least 4.58:1. */
export function mapLabelInk(fill: string, opacity: number, backdrop: string): string | null {
  const rgb = exportRgb(fill), bg = exportRgb(backdrop);
  if (!rgb || !bg) return null;
  const alpha = Math.max(0, Math.min(1, opacity)) * rgb[3];
  const linear = rgb.slice(0, 3).map((channel, i) => (channel * alpha + bg[i] * (1 - alpha)) / 255)
    .map((c) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const luminance = linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  return (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05) ? "#000000" : "#ffffff";
}

/** Paint that must stay opaque under an in-band name. It is written inline because an exported SVG has no stylesheet. */
const INK_PAINT_LOCKS: ReadonlyArray<readonly [string, string]> = [["opacity", "1"], ["fill-opacity", "1"], ["stroke", "none"]];

const INLINE_MAP_INK_TARGET_SELECTOR =
  ".molbio-feature, .molbio-feature-hit-area, .molbio-linear-rmap-feature, .molbio-label--in-band, .molbio-linear-rmap-feature-label[data-label-placement=inside]";
const INLINE_MAP_INK_LABEL_SELECTOR =
  ".molbio-label--in-band, .molbio-linear-rmap-feature-label[data-label-placement=inside]";
const INLINE_MAP_INK_FEATURE_SELECTOR = ".molbio-feature, .molbio-linear-rmap-feature";

interface AppliedInlineInkState {
  ink: string;
  normalizedFill: string;
}

const appliedInlineMapInk = new WeakMap<SVGElement, AppliedInlineInkState>();

const PREFETCHED_INK_TOKENS = [
  "--molbio-workbench-surface",
  "--molbio-bg",
  "--background-primary",
  "--molbio-color-hue-0",
  "--molbio-color-hue-1",
  "--molbio-color-hue-2",
  "--molbio-color-hue-3",
  "--molbio-color-hue-4",
  "--molbio-color-hue-5",
  "--molbio-color-hue-6",
  "--molbio-color-hue-7",
  "--molbio-color-hue-8",
  "--molbio-color-hue-9",
  "--molbio-color-hue-10",
  "--molbio-color-hue-11",
  "--molbio-color-CDS",
  "--molbio-color-gene",
  "--molbio-color-promoter",
  "--molbio-color-terminator",
  "--molbio-color-RBS",
  "--molbio-color-rep_origin",
  "--molbio-color-primer_bind",
  "--molbio-color-protein_bind",
  "--molbio-color-regulatory",
  "--molbio-color-polyA_signal",
  "--molbio-color-enhancer",
  "--molbio-color-source",
  "--molbio-color-misc_feature",
  "--molbio-mono-0",
  "--molbio-mono-1",
  "--molbio-mono-2",
  "--molbio-mono-3",
  "--molbio-mono-4",
  "--molbio-mono-5",
  "--molbio-mono-6",
  "--molbio-mono-7",
  "--molbio-mono-8",
  "--molbio-mono-9",
] as const;

interface ThemeInkCache {
  epoch: number;
  headEpoch: number;
  bodyClass: string;
  bodyStyle: string;
  rootClass: string;
  rootStyle: string;
  isDark: boolean;
  isMono: boolean;
  isHighContrast: boolean;
  bodyBg: string;
  workbenchSurface: string;
  plasmidBg: string | null;
  linearBg: string | null;
  arcFillOpacity: number | null;
  hasCustomFeaturePaint: boolean | null;
  tokens: Map<string, string>;
}

interface DocumentHeadEpoch {
  epoch: number;
  observer: MutationObserver | null;
}

let inlineMapInkCacheEpoch = 0;
const themeInkCaches = new WeakMap<Document, ThemeInkCache>();
const documentHeadEpochs = new WeakMap<Document, DocumentHeadEpoch>();

/** Clear cached live theme tokens after stylesheet, theme, or palette updates. */
export function invalidateInlineMapInkCache(): void {
  inlineMapInkCacheEpoch += 1;
}

function isRealBrowserComputedStyle(doc: Document): boolean {
  if (typeof getComputedStyle !== "function") return false;
  try {
    if (!/\[native code\]/.test(Function.prototype.toString.call(getComputedStyle))) {
      return false;
    }
  } catch {
    return false;
  }
  const userAgent = doc.defaultView?.navigator?.userAgent ?? "";
  return !/jsdom/i.test(userAgent);
}

function hasInlineThemeOverride(element: Element | null): boolean {
  if (!element) return false;
  const style = element.getAttribute("style");
  if (!style) return false;
  return /--molbio-(?:bg|color-|mono-|arc-fill-opacity|workbench-surface)/i.test(style);
}

function canUseCachedLiveInk(svg: SVGSVGElement, backdrop: string | undefined): boolean {
  if (backdrop !== undefined || !svg.isConnected) return false;
  if (!isRealBrowserComputedStyle(svg.ownerDocument)) return false;
  if (!svg.closest(".workspace")) return false;
  if (hasInlineThemeOverride(svg) || hasInlineThemeOverride(svg.parentElement)) return false;
  return true;
}

function getDocumentHeadEpoch(doc: Document): number {
  let tracker = documentHeadEpochs.get(doc);
  if (!tracker) {
    const bump = () => {
      if (tracker) tracker.epoch += 1;
    };
    const ObserverCtor = doc.defaultView?.MutationObserver;
    let observer: MutationObserver | null = null;
    if (ObserverCtor && doc.head) {
      observer = new ObserverCtor(bump);
      observer.observe(doc.head, { childList: true, subtree: true, characterData: true });
    }
    tracker = { epoch: 1, observer };
    documentHeadEpochs.set(doc, tracker);
  }
  if ((tracker.observer?.takeRecords().length ?? 0) > 0) {
    tracker.epoch += 1;
  }
  return tracker.epoch;
}

function getThemeInkCache(doc: Document): ThemeInkCache {
  const body = doc.body;
  const root = doc.documentElement;
  const headEpoch = getDocumentHeadEpoch(doc);
  const bodyClass = body?.className ?? "";
  const bodyStyleAttr = body?.getAttribute("style") ?? "";
  const rootClass = root?.className ?? "";
  const rootStyleAttr = root?.getAttribute("style") ?? "";
  const existing = themeInkCaches.get(doc);
  if (
    existing
    && existing.epoch === inlineMapInkCacheEpoch
    && existing.headEpoch === headEpoch
    && existing.bodyClass === bodyClass
    && existing.bodyStyle === bodyStyleAttr
    && existing.rootClass === rootClass
    && existing.rootStyle === rootStyleAttr
  ) {
    return existing;
  }

  const isDark = body?.classList.contains("theme-dark") ?? false;
  const isMono = body?.classList.contains("molbio-theme-mono") ?? false;
  const isHighContrast = body?.classList.contains("molbio-high-contrast") ?? false;
  const tokens = new Map<string, string>();
  const computedBody = body ? getComputedStyle(body) : null;
  if (computedBody) {
    for (const token of PREFETCHED_INK_TOKENS) {
      const value = computedBody.getPropertyValue(token).trim();
      if (value) tokens.set(token, value);
    }
  }
  const bodyBg = tokens.get("--background-primary") || (isDark ? "#1f1f23" : "#ffffff");
  const workbenchSurface = tokens.get("--molbio-workbench-surface") || "";
  const cache: ThemeInkCache = {
    epoch: inlineMapInkCacheEpoch,
    headEpoch,
    bodyClass,
    bodyStyle: bodyStyleAttr,
    rootClass,
    rootStyle: rootStyleAttr,
    isDark,
    isMono,
    isHighContrast,
    bodyBg,
    workbenchSurface,
    plasmidBg: null,
    linearBg: null,
    arcFillOpacity: null,
    hasCustomFeaturePaint: null,
    tokens,
  };
  themeInkCaches.set(doc, cache);
  return cache;
}

/** The page color where a drawing sits. A MolBio theme sets it on the plugin surface, not on <body>. */
function surfaceColor(svg: Element): string {
  const style = getComputedStyle(svg);
  return (style.getPropertyValue("--molbio-bg") || "").trim() || (style.getPropertyValue("--background-primary") || "").trim();
}

function resolveCachedSurfaceBackground(svg: SVGSVGElement, cache: ThemeInkCache): string {
  if (svg.classList.contains("molbio-linear-rmap-svg")) {
    if (cache.linearBg === null) {
      cache.linearBg = surfaceColor(svg) || cache.bodyBg;
    }
    return cache.linearBg;
  }
  if (cache.plasmidBg === null) {
    cache.plasmidBg = surfaceColor(svg) || cache.bodyBg;
  }
  return cache.plasmidBg;
}

function resolveCachedTokenPaint(
  raw: string,
  cache: ThemeInkCache,
  svg: SVGSVGElement,
): string {
  let value = raw.trim();
  for (let depth = 0; depth < 8 && value.includes("var("); depth++) {
    const next = value.replace(
      /var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*))?\)/gi,
      (match, name: string, fallback: string | undefined) => {
        let resolved = cache.tokens.get(name);
        if (resolved === undefined) {
          resolved = getComputedStyle(svg).getPropertyValue(name).trim()
            || getComputedStyle(svg.ownerDocument.body).getPropertyValue(name).trim();
          cache.tokens.set(name, resolved);
        }
        return resolved || fallback?.trim() || match;
      },
    );
    if (next === value) break;
    value = next.trim();
  }
  return value;
}

function resolveCachedFeatureAlpha(
  feature: SVGElement,
  svg: SVGSVGElement,
  cache: ThemeInkCache,
): number {
  const inlineOpacity = feature.style.getPropertyValue("opacity").trim();
  const inlineFillOpacity = feature.style.getPropertyValue("fill-opacity").trim();
  const isLinear = feature.classList.contains("molbio-linear-rmap-feature");
  const isWorkbenchCircular = svg.classList.contains("molbio-molecular-workbench-circular-svg");
  const isHiddenByInventory = feature.classList.contains("is-hidden-by-inventory")
    || feature.getAttribute("data-feature-visible") === "false";
  let isHovered = false;
  try {
    isHovered = feature.matches(":hover");
  } catch {
    isHovered = false;
  }
  const isEmphasized = isHovered
    || feature.classList.contains("is-selected")
    || feature.classList.contains("is-hovered")
    || feature.classList.contains("is-feature-hover");

  let opacity: number;
  if (inlineOpacity) {
    opacity = parseComputedAlpha(inlineOpacity);
  } else if (isHiddenByInventory && feature.closest(".molbio-molecular-workbench")) {
    opacity = 0.16;
  } else if (!isLinear && feature.classList.contains("is-dimmed")) {
    opacity = isWorkbenchCircular ? 1 : 0.28;
  } else {
    opacity = 1;
  }

  let fillOpacity: number;
  if (inlineFillOpacity) {
    fillOpacity = parseComputedAlpha(inlineFillOpacity);
  } else if (!cache.isHighContrast) {
    fillOpacity = cache.isMono
      ? (isEmphasized ? 1 : 0.9)
      : (isEmphasized ? 0.62 : 0.45);
  } else if (isLinear) {
    fillOpacity = feature.classList.contains("is-selected")
      ? 1
      : parseComputedAlpha(feature.getAttribute("fill-opacity") || "0.85");
  } else {
    if (cache.arcFillOpacity === null) {
      const parsed = parseFloat(getComputedStyle(svg).getPropertyValue("--molbio-arc-fill-opacity"));
      cache.arcFillOpacity = Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0.92;
    }
    const base = cache.arcFillOpacity;
    if (feature.classList.contains("is-selected")) {
      fillOpacity = Math.min(1, base + 0.08);
    } else if (isEmphasized) {
      fillOpacity = Math.min(1, base + 0.06);
    } else if (feature.classList.contains("molbio-feature--terminator")) {
      fillOpacity = base * 0.68;
    } else if (feature.classList.contains("molbio-feature--origin")) {
      fillOpacity = base * 0.72;
    } else if (feature.classList.contains("molbio-feature--promoter") || feature.classList.contains("molbio-feature--primer")) {
      fillOpacity = base * 0.9;
    } else if (feature.hasAttribute("data-feature-lane") && feature.getAttribute("data-feature-lane") !== "0") {
      fillOpacity = base * 0.88;
    } else {
      fillOpacity = base;
    }
  }

  return opacity * fillOpacity;
}

function resolveCachedFeatureFill(
  feature: SVGElement,
  svg: SVGSVGElement,
  cache: ThemeInkCache,
): string {
  let rawFill = feature.style.getPropertyValue("fill").trim();
  if (!rawFill && cache.isMono && !cache.isHighContrast) {
    if (
      feature.classList.contains("molbio-linear-rmap-feature--terminator")
      || feature.classList.contains("molbio-linear-rmap-feature--origin")
    ) {
      return "none";
    }
    if (feature.classList.contains("molbio-feature-class--cds")) {
      rawFill = cache.tokens.get(cache.isDark ? "--molbio-mono-8" : "--molbio-mono-7") ?? "";
    } else if (feature.classList.contains("molbio-feature-class--other")) {
      rawFill = cache.tokens.get(cache.isDark ? "--molbio-mono-7" : "--molbio-mono-6") ?? "";
    } else if (feature.classList.contains("molbio-feature-class--regulatory")) {
      rawFill = cache.tokens.get("--molbio-mono-2") ?? "";
    } else if (feature.classList.contains("molbio-feature-class--origin")) {
      rawFill = cache.tokens.get("--molbio-mono-3") ?? "";
    }
  }
  if (!rawFill) rawFill = feature.getAttribute("fill")?.trim() ?? "";
  return rawFill ? resolveCachedTokenPaint(rawFill, cache, svg) : "";
}

function featureInkKey(element: Element): string | null {
  return element.getAttribute("data-feature-id") ?? element.getAttribute("data-feature-key");
}

function matchesFeatureInkKeys(element: Element, targetKeys: ReadonlySet<string>): boolean {
  const id = element.getAttribute("data-feature-id");
  if (id !== null && targetKeys.has(id)) return true;
  const key = element.getAttribute("data-feature-key");
  return key !== null && targetKeys.has(key);
}

function svgHasInBandLabelForKey(svg: SVGSVGElement, key: string): boolean {
  const labels = svg.querySelectorAll<SVGElement>(INLINE_MAP_INK_LABEL_SELECTOR);
  for (let i = 0; i < labels.length; i++) {
    const label = labels[i];
    if (label.getAttribute("data-feature-id") === key || label.getAttribute("data-feature-key") === key) {
      return true;
    }
  }
  return false;
}

function parseComputedAlpha(value: string): number {
  const parsed = parseFloat(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 1;
}

function applyInlineMapInkForKeys(
  svg: SVGSVGElement,
  backdrop: string | undefined,
  targetKeys: ReadonlySet<string> | null,
): void {
  if (typeof getComputedStyle !== "function") return;
  const allLabels = Array.from(svg.querySelectorAll<SVGElement>(INLINE_MAP_INK_LABEL_SELECTOR));
  if (allLabels.length === 0) return;

  const labels = targetKeys === null
    ? allLabels
    : allLabels.filter((label) => matchesFeatureInkKeys(label, targetKeys));
  if (labels.length === 0) return;

  const features = new Map<string | null, SVGElement>();
  for (const feature of Array.from(svg.querySelectorAll<SVGElement>(INLINE_MAP_INK_FEATURE_SELECTOR))) {
    if (targetKeys !== null && !matchesFeatureInkKeys(feature, targetKeys)) continue;
    const key = featureInkKey(feature);
    features.set(key, feature);
  }

  const plannedWrites: Array<{ elements: SVGElement[]; ink: string }> = [];
  const doc = svg.ownerDocument;
  const body = doc.body;
  const useCachedLivePath = canUseCachedLiveInk(svg, backdrop);

  if (useCachedLivePath) {
    // Live browser fast path: resolve theme surface and palette tokens once per
    // theme signature so render, hover, and selection avoid per-element style recalcs.
    const cache = getThemeInkCache(doc);
    // Probe one live feature per theme epoch to detect community themes or CSS
    // snippets that override feature fill/opacity away from the resolved token.
    if (cache.hasCustomFeaturePaint === null && features.size > 0) {
      let customDetected = false;
      for (const sample of features.values()) {
        const predictedFill = resolveCachedFeatureFill(sample, svg, cache);
        if (!predictedFill || predictedFill === "none") continue;
        const predictedRgb = exportRgb(predictedFill);
        if (!predictedRgb) continue;
        const predictedAlpha = resolveCachedFeatureAlpha(sample, svg, cache);
        const liveStyle = getComputedStyle(sample);
        const liveRgb = exportRgb(liveStyle.fill || "");
        const liveAlpha = parseComputedAlpha(liveStyle.opacity) * parseComputedAlpha(liveStyle.fillOpacity || "1");
        if (
          !liveRgb
          || Math.abs(liveRgb[0] - predictedRgb[0]) > 2
          || Math.abs(liveRgb[1] - predictedRgb[1]) > 2
          || Math.abs(liveRgb[2] - predictedRgb[2]) > 2
          || Math.abs(liveAlpha - predictedAlpha) > 0.05
        ) {
          customDetected = true;
        }
        break;
      }
      cache.hasCustomFeaturePaint = customDetected;
    }
    const background = resolveCachedSurfaceBackground(svg, cache);
    const plateBg = cache.workbenchSurface || background;
    const isWorkbenchCircular = svg.classList.contains("molbio-molecular-workbench-circular-svg");
    const forceComputedFeaturePaint = cache.hasCustomFeaturePaint === true;
    for (const label of labels) {
      if (label.classList.contains("is-expanded")) continue;
      const feature = features.get(featureInkKey(label));
      if (!feature) continue;
      const plate = label.previousElementSibling;
      // Ground plates are only displayed in Monotone on live circular maps.
      const onPlate = cache.isMono
        && isWorkbenchCircular
        && !!plate?.classList.contains("molbio-label-plate")
        && !label.classList.contains("is-culled-by-control")
        && !plate.classList.contains("is-culled-by-control");
      let ink: string | null;
      if (onPlate) {
        ink = mapLabelInk(plateBg, 1, plateBg);
      } else {
        const resolvedFill = forceComputedFeaturePaint ? "" : resolveCachedFeatureFill(feature, svg, cache);
        if (resolvedFill === "none") {
          ink = null;
        } else if (resolvedFill && exportRgb(resolvedFill)) {
          ink = mapLabelInk(resolvedFill, resolveCachedFeatureAlpha(feature, svg, cache), background);
        } else {
          // Fall back to computed style for CSS named colors, custom theme overrides, or unparsed paint syntax.
          const paint = getComputedStyle(feature);
          ink = mapLabelInk(
            paint.fill || feature.getAttribute("fill") || "",
            parseComputedAlpha(paint.opacity) * parseComputedAlpha(paint.fillOpacity || feature.getAttribute("fill-opacity") || "1"),
            background,
          );
        }
      }
      if (!ink) continue;
      plannedWrites.push({
        elements: [label, ...Array.from(label.querySelectorAll<SVGElement>("textPath"))],
        ink,
      });
    }
  } else {
    // Read phase: resolve background, feature paint, and plate visibility before
    // any inline style write so computed-style reads never force interleaved reflows.
    const nativeBrowser = isRealBrowserComputedStyle(doc);
    const isMono = body.classList.contains("molbio-theme-mono");
    const background = backdrop ?? (surfaceColor(svg)
      || getComputedStyle(body).getPropertyValue("--background-primary")
      || (body.classList.contains("theme-dark") ? "#1f1f23" : "#ffffff"));
    for (const label of labels) {
      if (label.classList.contains("is-expanded")) continue;
      const feature = features.get(featureInkKey(label));
      if (!feature) continue;
      const paint = getComputedStyle(feature);
      // A live name on a shown ground plate (Monotone) reads against the ground, not its band.
      const plate = label.previousElementSibling;
      const onPlate = plate !== null
        && plate.classList.contains("molbio-label-plate")
        && (!nativeBrowser || isMono)
        && getComputedStyle(plate).display === "inline";
      const ink = onPlate
        ? mapLabelInk(background, 1, background)
        : mapLabelInk(
          paint.fill || feature.getAttribute("fill") || "",
          parseComputedAlpha(paint.opacity) * parseComputedAlpha(paint.fillOpacity || feature.getAttribute("fill-opacity") || "1"),
          background,
        );
      if (!ink) continue;
      plannedWrites.push({
        elements: [label, ...Array.from(label.querySelectorAll<SVGElement>("textPath"))],
        ink,
      });
    }
  }

  // Write phase: mutate inline styles only when the resolved ink changed or
  // inline paint declarations were cleared externally.
  for (const { elements, ink } of plannedWrites) {
    for (const element of elements) {
      const prev = appliedInlineMapInk.get(element);
      if (
        prev
        && prev.ink === ink
        && element.style.getPropertyValue("fill") === prev.normalizedFill
        && element.style.getPropertyValue("opacity") === "1"
        && element.style.getPropertyValue("fill-opacity") === "1"
        && element.style.getPropertyValue("stroke") === "none"
      ) {
        continue;
      }
      element.style.setProperty("fill", ink, "important");
      for (const [property, value] of INK_PAINT_LOCKS) element.style.setProperty(property, value, "important");
      appliedInlineMapInk.set(element, {
        ink,
        normalizedFill: element.style.getPropertyValue("fill"),
      });
    }
  }
}

/** Live maps and exports share the same fill-compositing decision in every theme. */
export function applyInlineMapInk(
  svg: SVGSVGElement,
  backdrop?: string,
  targetFeatureKey?: string | null,
): void {
  applyInlineMapInkForKeys(
    svg,
    backdrop,
    targetFeatureKey != null ? new Set([targetFeatureKey]) : null,
  );
}

/** Keep live in-band label ink synced on hover/transition changes, coalescing updates into one rAF read/write pass. */
export function wireInlineMapInkListeners(svg: SVGSVGElement): void {
  const resolveTargetKey = (event: Event): string | null | undefined => {
    const rawTarget = event.target;
    if (!rawTarget || typeof (rawTarget as Element).closest !== "function") return undefined;
    const matched = (rawTarget as Element).closest(INLINE_MAP_INK_TARGET_SELECTOR);
    if (!matched) return undefined;
    return featureInkKey(matched);
  };

  let flushScheduled = false;
  let flushFull = false;
  const pendingKeys = new Set<string>();
  const flush = (): void => {
    flushScheduled = false;
    const runFull = flushFull;
    const keys = runFull ? null : new Set(pendingKeys);
    flushFull = false;
    pendingKeys.clear();
    if (!svg.isConnected) return;
    if (runFull || !keys || keys.size === 0) {
      applyInlineMapInkForKeys(svg, undefined, null);
      return;
    }
    applyInlineMapInkForKeys(svg, undefined, keys);
  };

  // Defer pointer and transition updates to the next animation frame so
  // hover class toggles from mouseover/mouseout have landed and enter/leave
  // pairs coalesce into one batched read/write pass.
  const schedule = (event: Event): void => {
    if (event.type === "transitionend") {
      const propertyName = (event as TransitionEvent).propertyName;
      if (propertyName && propertyName !== "opacity" && propertyName !== "fill-opacity" && propertyName !== "fill") {
        return;
      }
      // On the cached live path, target ink is already resolved on pointer/selection updates, so transitionend needs no extra pass.
      if (canUseCachedLiveInk(svg, undefined)) {
        return;
      }
    }
    const key = resolveTargetKey(event);
    if (key === undefined) return;
    if (key !== null && !svgHasInBandLabelForKey(svg, key)) return;
    if (key === null && !svg.querySelector(INLINE_MAP_INK_LABEL_SELECTOR)) return;
    if (key === null) flushFull = true;
    else pendingKeys.add(key);
    if (typeof requestAnimationFrame !== "function") {
      flush();
      return;
    }
    if (flushScheduled) return;
    flushScheduled = true;
    requestAnimationFrame(flush);
  };

  svg.addEventListener("pointerover", schedule);
  svg.addEventListener("pointerout", schedule);
  svg.addEventListener("transitionend", schedule);
}

/** Resolve the map's paint tokens before computed styles are copied to the SVG. */
export function applyMapExportTheme(host: HTMLElement, background: SvgExportBackground): void {
  const map = host.querySelector<HTMLElement>(".molbio-plasmid-container");
  const svg = host.querySelector<SVGSVGElement>(".molbio-plasmid-svg");
  if (!map || !svg) return;
  // Monotone dark paints light grays for its dark screen; a transparent export lands on a
  // white page, so it takes the white export's dark grays and the ramp the body keeps.
  const monoDarkClear = background === "transparent" && document.body.classList.contains("theme-dark")
    && document.body.classList.contains("molbio-theme-mono");
  if (background === "white" || background === "dark" || monoDarkClear) {
    const light = background !== "dark";
    const tokens: Record<string, string> = light ? {
      "--molbio-bg": "#ffffff",
      "--molbio-backbone": "#55555a",
      "--molbio-tick": "#73737a",
      "--molbio-tick-major": "#484850",
      "--molbio-tick-label": "#4d4d54",
      "--molbio-name": "#1e1e22",
      "--molbio-length": "#515157",
      "--molbio-topology": "#606067",
      "--molbio-label": "#2a2a2f",
      "--molbio-label-leader": "#77777e",
      "--molbio-restrict": "#555562",
      "--molbio-restrict-unique": "#2a7a5a",
      "--text-normal": "#1e1e22",
    } : {
      "--molbio-bg": "#1f1f23",
      "--molbio-backbone": "#bbbbc2",
      "--molbio-tick": "#aaaaaf",
      "--molbio-tick-major": "#d6d6dc",
      "--molbio-tick-label": "#e1e1e5",
      "--molbio-name": "#ececef",
      "--molbio-length": "#d5d5d9",
      "--molbio-topology": "#bcbcc2",
      "--molbio-label": "#e4e4e8",
      "--molbio-label-leader": "#aaaab2",
      "--molbio-restrict": "#c5c5d0",
      "--molbio-restrict-unique": "#7fd4a8",
      "--text-normal": "#ececef",
    };
    // Monotone keeps its unique-cutter ticks gray (its light ramp), not the white preset's green.
    if (monoDarkClear) tokens["--molbio-restrict-unique"] = "#000000";
    for (const [name, value] of Object.entries(tokens)) map.style.setProperty(name, value);
    // Feature arcs use palette variables inherited from the active theme.
    // Copy only variables this map actually uses from the chosen palette.
    const paletteRoot = monoDarkClear ? document.body : light ? document.documentElement : document.createElement("div");
    if (!light) {
      paletteRoot.className = "theme-dark";
      document.body.appendChild(paletteRoot);
    }
    try {
      const palette = getComputedStyle(paletteRoot);
      const used = new Set<string>();
      svg.querySelectorAll<SVGElement>("*").forEach((element) => {
        for (const attribute of ["fill", "stroke"]) {
          const variable = element.getAttribute(attribute)?.match(/var\((--molbio-(?:color|stroke)-[\w-]+)\)/)?.[1];
          if (variable) used.add(variable);
        }
      });
      for (const name of used) {
        const value = palette.getPropertyValue(name).trim();
        if (value) map.style.setProperty(name, value);
      }
      // A feature with a colour of its own takes the gray it would have without one: every feature is gray.
      if (monoDarkClear) {
        svg.querySelectorAll<SVGElement>(".molbio-feature, .molbio-feature-glyph--origin").forEach((element) => {
          if (element.getAttribute("fill")?.startsWith("var(")) return;
          // Same 12-hue cycle as colorVarForFeature.
          const gray = palette.getPropertyValue(`--molbio-color-hue-${(Number(element.getAttribute("data-feature-key")) || 0) % 12}`).trim();
          if (gray) for (const paint of ["fill", "stroke"]) element.style.setProperty(paint, gray);
        });
      }
    } finally {
      if (!light) paletteRoot.remove();
    }
    // An exported file has no stylesheet, so the ring's resolved opacity is written inline.
    const ring = map.querySelector<SVGElement>(".molbio-ruler-ring");
    if (ring) ring.style.opacity = getComputedStyle(ring).opacity || "1";
  }
  applyInlineMapInk(svg, resolveSvgExportBackgroundColor(background, svg) ?? undefined);
  svg.style.background = background === "transparent" ? "transparent" : background === "white" ? "#ffffff" : background === "dark" ? "#1f1f23" : "";
}

export interface InlineSvgOptions {
  /** Background mode applied to the cloned SVG via a prepended `<rect>`. */
  background: SvgExportBackground;
  /**
   * When true, sanitize font-family stacks that contain a quoted `"??"`
   * (or longer `"???"`) placeholder — the macOS resolved-fallback artifact
   * for unavailable CJK fonts. The full stack is replaced with a portable
   * proportional or monospace stack, chosen by examining the original
   * first-listed family.
   */
  portableFonts?: boolean;
}

/**
 * Result returned by {@link inlineSvgComputedStyles}: the caller usually
 * wants to know the resolved background color so it can use the same value
 * when painting a canvas underlay (PNG rasterization path).
 */
export interface InlineSvgResult {
  /**
   * The CSS color string used for the inlined background rect, or `null`
   * when `background === "transparent"`. Useful for raster pipelines that
   * want to pre-fill the canvas with the same color before drawing the
   * loaded SVG image.
   */
  backgroundColor: string | null;
}

/** Resolve paint tokens before removing the surrounding plugin CSS cascade. */
function portableSvgPaint(value: string, element: SVGElement): string {
  let paint = value;
  for (let attempt = 0; attempt < 16 && /var\(/i.test(paint); attempt++) {
    const next = paint.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*))?\)/gi, (match, name: string, fallback: string | undefined) => {
      for (let current: Element | null = element; current; current = current.parentElement) {
        const resolved = getComputedStyle(current).getPropertyValue(name).trim();
        if (resolved) return resolved;
      }
      return fallback?.trim() || match;
    });
    if (next === paint) break;
    paint = next;
  }
  if (/var\(/i.test(paint)) throw new Error(`Cannot export SVG with unresolved paint: ${value}`);
  return paint;
}

/**
 * Portable proportional font stack used when `portableFonts: true` detects
 * a `"??"` CJK placeholder in the resolved family.
 */
const PORTABLE_PROPORTIONAL_STACK =
  "-apple-system, BlinkMacSystemFont, \"Segoe UI\", Roboto, \"Helvetica Neue\", Arial, sans-serif";

/**
 * Portable monospace font stack used when `portableFonts: true` detects a
 * `"??"` CJK placeholder in a stack whose first family looks monospace.
 */
const PORTABLE_MONOSPACE_STACK =
  "ui-monospace, \"SF Mono\", \"Cascadia Mono\", \"Consolas\", monospace";

/**
 * Heuristic: substrings of family names that, when present as the first
 * resolved family in a stack, mean the original intent was monospace. We
 * use this to choose between the two portable stacks during sanitization.
 */
const MONOSPACE_HINTS = [
  "mono",
  "consolas",
  "menlo",
  "courier",
  "cascadia",
  "source code",
  "fira code",
  "jetbrains",
  "andale",
  "lucida console",
];

/**
 * Returns true when the computed font-family stack contains a quoted CJK
 * placeholder (e.g. `"??"`, `"???"`). macOS will hand back a resolved stack
 * shaped like `"system-ui, "??""` when the user's preferred CJK font is
 * unavailable; that placeholder must NEVER end up inlined into a portable
 * SVG file.
 */
function hasCjkPlaceholder(family: string): boolean {
  if (!family) return false;
  // Match a run of one or more `?` enclosed in matching quotes (single or
  // double). Real font family names never contain a quoted `?`-only run.
  return /(['"])\?+\1/.test(family);
}

/**
 * Returns true when the FIRST family in `stack` looks monospace-typical.
 * Used to decide between the proportional and monospace portable stacks.
 */
function firstFamilyIsMonospace(stack: string): boolean {
  if (!stack) return false;
  // Strip surrounding quotes/spaces. Leading "??" placeholders are skipped: the
  // first real family says whether the stack is monospace (enzyme names are).
  const first = stack.split(",").map((family) => family.trim().replace(/^['"]|['"]$/g, "").toLowerCase())
    .find((family) => family && !/^\?+$/.test(family)) ?? "";
  if (!first) return false;
  if (first === "monospace") return true;
  return MONOSPACE_HINTS.some((hint) => first.includes(hint));
}

/**
 * Returns the portable CSS font stack appropriate for the given original
 * family stack — proportional by default, monospace when the original
 * first-listed family looks monospace-typical.
 */
function portableFontStackFor(originalStack: string): string {
  return firstFamilyIsMonospace(originalStack)
    ? PORTABLE_MONOSPACE_STACK
    : PORTABLE_PROPORTIONAL_STACK;
}

/**
 * Resolves the CSS color string used to paint the export background.
 *
 * - `"transparent"` → returns `null` so the caller can skip the rect.
 * - `"white"`        → returns `#ffffff`.
 * - `"theme"`        → returns the current Obsidian `--background-primary`
 *                      (with a `#ffffff` fallback if the variable is
 *                      empty, e.g. when called from a worker or test).
 */
export function resolveSvgExportBackgroundColor(
  background: SvgExportBackground,
  scope?: Element | null,
): string | null {
  if (background === "transparent") return null;
  if (background === "white") return "#ffffff";
  if (background === "dark") return "#1f1f23";
  if (typeof document === "undefined") return "#ffffff";
  // "theme" is the page the drawing sits on. A MolBio theme sets that color on the plugin surface.
  const resolved = getComputedStyle(scope ?? document.body).getPropertyValue("--background-primary").trim();
  return resolved || "#ffffff";
}

/**
 * Inline computed styles from every node in `originalRoot` onto the
 * positionally-aligned node in `clonedRoot`. The roots MUST be a pre-clone
 * pair (i.e. `clonedRoot = originalRoot.cloneNode(true)`) so the
 * `querySelectorAll("*")` indices line up — otherwise the wrong styles
 * will land on the wrong nodes.
 *
 * This helper does NOT strip class attributes on its own; callers that want
 * a fully self-contained SVG should do that AFTER inlining, so any
 * class-driven removals (e.g. "hide feature labels") still work.
 *
 * @returns The resolved background color so canvas pipelines can pre-fill
 *          the bitmap with the same value before drawing the loaded image.
 */
export function inlineSvgComputedStyles(
  originalRoot: SVGSVGElement,
  clonedRoot: SVGSVGElement,
  options: InlineSvgOptions,
): InlineSvgResult {
  // The root is outside querySelectorAll("*") but may itself carry paint.
  for (const property of ["fill", "stroke"] as const) {
    const attr = clonedRoot.getAttribute(property);
    if (attr && /var\(/i.test(attr)) clonedRoot.setAttribute(property, portableSvgPaint(attr, originalRoot));
    const style = clonedRoot.style.getPropertyValue(property);
    if (style && /var\(/i.test(style)) {
      clonedRoot.style.setProperty(property, portableSvgPaint(style, originalRoot), clonedRoot.style.getPropertyPriority(property));
    }
  }
  const originalElements = originalRoot.querySelectorAll<SVGElement>("*");
  const clonedElements = clonedRoot.querySelectorAll<SVGElement>("*");

  originalElements.forEach((origEl, i) => {
    const clonedEl = clonedElements[i];
    if (!clonedEl) return;
    const computed = getComputedStyle(origEl);

    // ── Paint ────────────────────────────────────────────────────────────
    // fill/stroke must be explicit. In a standalone SVG, elements without
    // explicit fill inherit the root default (black). Setting "none" /
    // transparent values is critical for things like leader-line gaps.
    for (const property of ["fill", "stroke"] as const) {
      const paint = computed[property] || origEl.style.getPropertyValue(property) || origEl.getAttribute(property) || "";
      if (!paint) continue;
      const portable = portableSvgPaint(paint, origEl);
      clonedEl.setAttribute(property, portable);
      // Inline declarations outrank presentation attributes in standalone SVG.
      if (clonedEl.style.getPropertyValue(property)) {
        clonedEl.style.setProperty(property, portable, clonedEl.style.getPropertyPriority(property));
      }
    }

    // ── Stroke geometry — required for ticks, leader lines, dashed art ──
    const strokeWidth = computed.strokeWidth;
    const strokeDasharray = computed.strokeDasharray;
    const strokeLinecap = computed.strokeLinecap;
    const strokeLinejoin = computed.strokeLinejoin;
    const strokeOpacity = computed.strokeOpacity;
    if (strokeWidth && strokeWidth !== "1px" && strokeWidth !== "0px") {
      clonedEl.setAttribute("stroke-width", strokeWidth);
    }
    if (strokeDasharray && strokeDasharray !== "none") {
      clonedEl.setAttribute("stroke-dasharray", strokeDasharray);
    }
    if (strokeLinecap && strokeLinecap !== "butt") {
      clonedEl.setAttribute("stroke-linecap", strokeLinecap);
    }
    if (strokeLinejoin && strokeLinejoin !== "miter") {
      clonedEl.setAttribute("stroke-linejoin", strokeLinejoin);
    }
    if (strokeOpacity && strokeOpacity !== "1") {
      clonedEl.setAttribute("stroke-opacity", strokeOpacity);
    }

    // ── Opacity / fill-opacity (selection-dimmed features rely on this) ─
    const opacity = computed.opacity;
    const fillOpacity = computed.fillOpacity;
    if (opacity && opacity !== "1") {
      clonedEl.setAttribute("opacity", opacity);
    }
    if (fillOpacity && fillOpacity !== "1") {
      clonedEl.setAttribute("fill-opacity", fillOpacity);
    }

    // ── Text styling — font family, size, weight, style, anchor ─────────
    const fontSize = computed.fontSize;
    const fontFamily = computed.fontFamily;
    const fontWeight = computed.fontWeight;
    const fontStyle = computed.fontStyle;
    const textAnchor = computed.textAnchor;
    if (fontSize) clonedEl.style.fontSize = fontSize;
    if (fontFamily) {
      // When `portableFonts` is on and the resolved family contains a quoted CJK
      // placeholder, swap the entire stack for a portable fallback. Otherwise, pass
      // the resolved family through verbatim: Obsidian's bundled "Inter" / theme
      // fonts are not available in the standalone viewer, which falls back to its
      // own default font.
      clonedEl.style.fontFamily = options.portableFonts && hasCjkPlaceholder(fontFamily)
        ? portableFontStackFor(fontFamily)
        : fontFamily;
    }
    if (fontWeight && fontWeight !== "400" && fontWeight !== "normal") {
      clonedEl.style.fontWeight = fontWeight;
    }
    if (fontStyle && fontStyle !== "normal") {
      clonedEl.style.fontStyle = fontStyle;
    }
    if (textAnchor && textAnchor !== "start") {
      clonedEl.setAttribute("text-anchor", textAnchor);
    }

    // ── paint-order ─────────────────────────────────────────────────────
    // The plugin's stylesheet uses `paint-order: stroke fill` on feature
    // labels so the 3px halo stroke paints UNDER the dark glyphs. Without
    // this inlined, the standalone SVG falls back to the spec default
    // (fill → stroke → markers) and the halo paints ON TOP of the text,
    // obliterating every label.
    const paintOrder = computed.getPropertyValue("paint-order").trim();
    if (paintOrder && paintOrder !== "normal" && paintOrder !== "fill stroke markers") {
      clonedEl.setAttribute("paint-order", paintOrder);
    }

    // ── Additional text/vector fidelity properties ──────────────────────
    // - `dominant-baseline`: vertical glyph alignment (used by feature
    //   labels and tick marks; default `auto` differs across renderers).
    // - `text-rendering`: hinting/aliasing hint used on small fonts.
    // - `vector-effect`: e.g. `non-scaling-stroke` for outlines that
    //   shouldn't fatten under high DPR.
    const dominantBaseline = computed.getPropertyValue("dominant-baseline").trim();
    if (dominantBaseline && dominantBaseline !== "auto") {
      clonedEl.setAttribute("dominant-baseline", dominantBaseline);
    }
    const textRendering = computed.getPropertyValue("text-rendering").trim();
    if (textRendering && textRendering !== "auto") {
      clonedEl.setAttribute("text-rendering", textRendering);
    }
    const vectorEffect = computed.getPropertyValue("vector-effect").trim();
    if (vectorEffect && vectorEffect !== "none") {
      clonedEl.setAttribute("vector-effect", vectorEffect);
    }
  });

  // ── Background rect ────────────────────────────────────────────────────
  // Prepended AFTER style inlining so it never picks up any inherited
  // stroke/paint-order from the SVG root. We rely on the cloned root's
  // viewBox (if any) to size the rect — otherwise we fall back to 100%/100%
  // which a downstream consumer's SVG renderer will resolve.
  const backgroundColor = resolveSvgExportBackgroundColor(options.background, originalRoot);
  if (backgroundColor) {
    const ns = "http://www.w3.org/2000/svg";
    const bgRect = document.createElementNS(ns, "rect");
    const viewBox = clonedRoot.viewBox?.baseVal;
    if (viewBox && (viewBox.width > 0 || viewBox.height > 0)) {
      bgRect.setAttribute("x", String(viewBox.x));
      bgRect.setAttribute("y", String(viewBox.y));
      bgRect.setAttribute("width", String(viewBox.width));
      bgRect.setAttribute("height", String(viewBox.height));
    } else {
      bgRect.setAttribute("x", "0");
      bgRect.setAttribute("y", "0");
      bgRect.setAttribute("width", "100%");
      bgRect.setAttribute("height", "100%");
    }
    bgRect.setAttribute("fill", backgroundColor);
    clonedRoot.insertBefore(bgRect, clonedRoot.firstChild);
  }

  return { backgroundColor };
}
