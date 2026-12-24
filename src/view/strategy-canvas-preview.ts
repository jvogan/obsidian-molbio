/**
 * strategy-canvas-preview.ts.
 *
 * Pure helpers backing the Strategy Canvas modal's inline preview + retry
 * features. Kept separate from the modal so they can be unit-tested
 * without an Obsidian / DOM runtime — the modal merely wires these into
 * its render loop.
 *
 * Three concerns live here:
 *  1. `computeStrategyPreview` — runs the existing pure
 *     `buildStrategyCanvas` engine on a stub plasmid + form input and
 *     summarizes the result for the preview pane (node count, warnings,
 *     column occupancy for the thumbnail sketch).
 *  2. `persistStrategyFormState` — round-trips the form state through any
 *     `Map`-like Storage handle. The modal binds the real `localStorage`,
 *     tests bind an in-memory `Map`.
 *  3. `createPreviewScheduler` — a counter-based debouncer that cancels
 *     in-flight preview computations when a newer keystroke arrives. The
 *     scheduler accepts injected timer + clearTimer functions so tests
 *     can drive the timeline with a fake clock and verify throttling.
 *
 * Why all three in one module: they form the preview/retry surface of
 * the strategy-canvas-modal and have to evolve together (e.g. if we add
 * a new form field the preview must visualize it AND the persist layer
 * must round-trip it). Keeping them co-located makes the contract obvious.
 */

import {
  buildStrategyCanvas,
  type BuildStrategyCanvasInput,
  type PrimerSpec,
  type AssemblyMethod,
} from "../notebook-canvas-strategy";
import type { Plasmid } from "../plasmid/types";

// ── Thumbnail palette (CSS-token-driven, JS fallback only) ───────────────────
/**
 * Per-column representative CSS token names. Each entry maps a
 * thumbnail column index (colKind 0..4) to the strategy-canvas role token
 * that owns the column's paint. The thumbnail buckets multiple node roles
 * into one column (col0 = backbone+insert+primer; col1 = digest+pcr;
 * col3 = qc+final) so each colKind picks one representative role:
 *
 *   col0 (Inputs)    → --molbio-color-strategy-backbone
 *   col1 (Steps)     → --molbio-color-strategy-digest
 *   col2 (Assembly)  → --molbio-color-strategy-assembly
 *   col3 (Output)    → --molbio-color-strategy-qc
 *   col4 (Reports)   → --molbio-color-strategy-reports
 *
 * The full 9-role set lives in styles.css and is overridable per theme
 * (`:root`, `.theme-dark`, `body.molbio-theme-mono`, dark+mono). This
 * array exists so the JS preview thumbnail can resolve tokens at render
 * time via `getComputedStyle(document.body).getPropertyValue(...)`.
 */
const THUMBNAIL_COLUMN_TOKEN_NAMES: readonly string[] = Object.freeze([
  "--molbio-color-strategy-backbone", // col0 — inputs
  "--molbio-color-strategy-digest",   // col1 — steps
  "--molbio-color-strategy-assembly", // col2 — assembly
  "--molbio-color-strategy-qc",       // col3 — output
  "--molbio-color-strategy-reports",  // col4 — reports
]);

/**
 * Per-column hex FALLBACKS for `ThumbnailRect.fill`.
 *
 * Used only when the runtime CSS lookup (`getComputedStyle` on
 * `THUMBNAIL_COLUMN_TOKEN_NAMES`) returns "" — e.g. in a Node/jsdom test
 * harness or before the plugin's stylesheet has loaded. In normal Obsidian
 * runtime the CSS tokens above are the canonical source of truth, and the
 * modal additionally applies a per-column class
 * (`molbio-strategy-preview-card--colN`) so the class-based CSS owns the
 * theme-aware paint without ever needing this fallback.
 *
 * Values mirror the canonical light-theme hex defaults in styles.css; keep
 * them in sync when those CSS defaults change.
 */
const THUMBNAIL_FALLBACK_PALETTE: readonly string[] = Object.freeze([
  "#5e9eed", // col0 — backbone/insert/primer (Inputs)
  "#e08a3c", // col1 — digest/pcr (Steps)
  "#a06ce0", // col2 — assembly
  "#4ea36f", // col3 — qc/final (Output)
  "#888888", // col4 — reports
]);

/**
 * Resolve a thumbnail column's fill color by reading the CSS
 * token from `document.body`. Returns the trimmed hex/css value when the
 * token is defined, or the matching entry from `THUMBNAIL_FALLBACK_PALETTE`
 * when the lookup yields "" (e.g. no DOM available, or stylesheet not yet
 * loaded). Exported for the tests that exercise both branches without
 * mounting a full Obsidian instance.
 */
export function resolveThumbnailColumnFill(colKind: number): string {
  const idx = Math.max(0, Math.min(colKind, THUMBNAIL_FALLBACK_PALETTE.length - 1));
  const fallback = THUMBNAIL_FALLBACK_PALETTE[idx] ?? "#888888";
  // Guard against Node / jsdom-light test harnesses where document/window
  // don't exist or getComputedStyle is unavailable.
  const doc = (globalThis as { document?: Document }).document;
  if (!doc || !doc.body || typeof (globalThis as { getComputedStyle?: unknown }).getComputedStyle !== "function") {
    return fallback;
  }
  try {
    const tokenName = THUMBNAIL_COLUMN_TOKEN_NAMES[idx];
    if (!tokenName) return fallback;
    const raw = (globalThis as { getComputedStyle: (el: Element) => CSSStyleDeclaration }).getComputedStyle(doc.body)
      .getPropertyValue(tokenName)
      .trim();
    return raw || fallback;
  } catch {
    return fallback;
  }
}

// ── localStorage persistence key ─────────────────────────────────────────────

/**
 * The single localStorage key used to round-trip a failed strategy form
 * back into the modal. The modal writes on failed Generate, reads on
 * open after the user clicks Retry, and clears on successful Generate.
 *
 * Exported so tests can target the same slot.
 */
export const STRATEGY_CANVAS_PERSIST_KEY = "molbio-strategy-canvas-last-state";

// ── Form-state record ────────────────────────────────────────────────────────

/**
 * The serialized form snapshot we persist between a failed Generate and
 * a user-initiated Retry. Mirrors the raw user input exactly (textareas
 * keep their newline-separated form, the enzyme field keeps its comma-
 * separated form) so the restore path is a pure string-set on each
 * input element — no re-parsing.
 *
 * `version` lets us drop or migrate stale records if the form shape
 * changes.
 */
export interface StrategyFormState {
  /** Schema version — bump if the field shape changes. */
  version: 1;
  /** Vault path of the plasmid the user picked in step 1. */
  targetPath: string;
  /** Display basename echoed by the picker (helps the modal title). */
  targetBasename: string;
  /** Insert name text. Empty string means "use default". */
  insertName: string;
  /** Newline-separated primer paths (raw textarea value). */
  primersRaw: string;
  /** Comma-separated digest enzymes (raw input value). */
  enzymesRaw: string;
  /** Assembly method selection. */
  assemblyMethod: AssemblyMethod;
  /** Output path override (empty string means "use default"). */
  outputPath: string;
  /** Extra constructs laid out as their own stripe; absent when none. */
  additionalConstructs?: readonly { path: string; basename: string }[];
}

/**
 * A minimal Storage shim the modal binds against the real
 * `window.localStorage`. Tests bind an in-memory `Map<string,string>`
 * (via the {@link mapStorage} helper) so persistence semantics can be
 * exercised without polluting the real localStorage.
 */
export interface StorageHandle {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * Wrap a `Map<string, string>` in the StorageHandle interface. Used by
 * tests so they can inject deterministic in-memory persistence without
 * touching the real DOM.
 */
export function mapStorage(map: Map<string, string>): StorageHandle {
  return {
    getItem: (k) => (map.has(k) ? (map.get(k) as string) : null),
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

// ── Form-state persistence ───────────────────────────────────────────────────

/**
 * Save the current form state. JSON.stringify failures (cyclic refs —
 * shouldn't happen with the flat shape, but defensively guarded) are
 * swallowed so a transient storage error never crashes the modal.
 *
 * Returns true on success so callers can confirm before clearing local
 * UI state.
 */
export function saveStrategyFormState(
  storage: StorageHandle,
  state: StrategyFormState,
): boolean {
  try {
    storage.setItem(STRATEGY_CANVAS_PERSIST_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

/**
 * Load the persisted form state, if any. Returns `null` when the slot
 * is empty, contains malformed JSON, or doesn't match the expected
 * shape (we validate the `version` + every field type so a corrupted
 * record can't poison the form).
 */
export function loadStrategyFormState(
  storage: StorageHandle,
): StrategyFormState | null {
  try {
    const raw = storage.getItem(STRATEGY_CANVAS_PERSIST_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.version !== 1) return null;
    if (typeof obj.targetPath !== "string") return null;
    if (typeof obj.targetBasename !== "string") return null;
    if (typeof obj.insertName !== "string") return null;
    if (typeof obj.primersRaw !== "string") return null;
    if (typeof obj.enzymesRaw !== "string") return null;
    if (typeof obj.outputPath !== "string") return null;
    const method = obj.assemblyMethod;
    if (method !== "Gibson" && method !== "Ligation" && method !== "PCR" && method !== "Golden Gate") return null;
    const extras = Array.isArray(obj.additionalConstructs)
      ? obj.additionalConstructs.filter((c): c is { path: string; basename: string } =>
        !!c && typeof c.path === "string" && typeof c.basename === "string")
      : [];
    return {
      version: 1,
      targetPath: obj.targetPath,
      targetBasename: obj.targetBasename,
      insertName: obj.insertName,
      primersRaw: obj.primersRaw,
      enzymesRaw: obj.enzymesRaw,
      assemblyMethod: method,
      outputPath: obj.outputPath,
      ...(extras.length > 0 ? { additionalConstructs: extras } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Clear the persisted slot. Called after a successful Generate so the
 * next modal open starts clean instead of restoring stale fields.
 */
export function clearStrategyFormState(storage: StorageHandle): void {
  try {
    storage.removeItem(STRATEGY_CANVAS_PERSIST_KEY);
  } catch {
    // Storage backend rejected the removal — fine, the next save will
    // overwrite the slot regardless.
  }
}

/**
 * Pure helper for the "Restore last failed attempt?" prompt shown when the
 * modal is reopened.
 *
 * The persisted form state is consumable through the Retry button on the
 * inline error region, and through this prompt for a user who closed the
 * modal without clicking Retry.
 *
 * When the modal opens, we check whether persisted state exists for the
 * currently-picked plasmid. If yes, the modal surfaces a one-time confirm
 * prompt offering to restore the previous attempt. The match is keyed on
 * `targetPath` so the prompt only appears when the user re-enters the form
 * for the SAME plasmid they were working on — switching plasmids gets a
 * fresh form.
 *
 * Returns `null` when:
 *   - No persisted state exists at all.
 *   - The persisted state references a different plasmid than the
 *     one currently in the picker (no point restoring fields for a
 *     plasmid the user isn't editing).
 *
 * Returns the {@link StrategyFormState} when the persisted state
 * exists AND matches the target plasmid — the caller (modal) then
 * decides whether to prompt the user.
 *
 * Pure: same signature as `loadStrategyFormState` plus a target-path
 * filter. Safe to call from a test harness or a Node script.
 */
export function peekRestorablePersistedState(
  storage: StorageHandle,
  targetPath: string,
): StrategyFormState | null {
  const persisted = loadStrategyFormState(storage);
  if (!persisted) return null;
  // Only surface the restore prompt when the user is re-opening the
  // form for the same plasmid — switching plasmids should NOT inherit
  // stale insert/primer/enzyme fields from a different cloning context.
  if (persisted.targetPath !== targetPath) return null;
  return persisted;
}

// ── Form ↔ engine bridge ─────────────────────────────────────────────────────

/**
 * Normalize a list-input field that may use newlines or commas (or a mix
 * of both) as separators, so the primer and enzyme fields accept either
 * separator instead of silently producing a single item with the
 * separator embedded.
 *
 * Splits on any run of one or more `\n`, `\r`, or `,` characters and
 * trims/filters empties so leading/trailing blanks don't surface as
 * phantom entries. Pure helper — safe to call from a Node test harness.
 */
export function splitListInput(text: string): string[] {
  return text.split(/[\n\r,]+/).map((s) => s.trim()).filter(Boolean);
}

/**
 * Parse the raw textarea/input strings the modal owns into the engine's
 * structured `BuildStrategyCanvasInput` shape. Shared by the preview and
 * the actual emit so both use the same parsing rules (newline OR comma
 * separated primers + enzymes, trimmed insert name).
 *
 * `previewPlasmid` is intentionally a stub — the modal hasn't read the
 * vault yet at preview time (the engine call is sub-millisecond and we
 * don't want the preview to do disk I/O on every keystroke). The real
 * Generate path resolves the plasmid via the operation registry, which
 * gives the agent the same node-count shape.
 *
 * Both primer and enzyme inputs flow through `splitListInput`, so newline
 * OR comma works for both fields. The two placeholders steer users to the
 * canonical separator (newline for primers because paths can contain `,`;
 * comma for enzymes because they don't contain `\n`) but the parser
 * tolerates either.
 */
export function formStateToBuildInput(
  state: StrategyFormState,
): BuildStrategyCanvasInput {
  const primerPaths = splitListInput(state.primersRaw);
  const primers: PrimerSpec[] = primerPaths.map((path, index) => ({
    path,
    name: `primer-${index + 1}`,
  }));
  const digestEnzymes = splitListInput(state.enzymesRaw);
  const previewPlasmid: Plasmid & { path?: string } = {
    name: state.targetBasename || "plasmid",
    length: 0,
    topology: "circular",
    features: [],
    path: state.targetPath || undefined,
  };
  return {
    plasmid: previewPlasmid,
    insertName: state.insertName.trim() || "Insert",
    primers,
    digestEnzymes,
    assemblyMethod: state.assemblyMethod,
  };
}

// ── Preview summary ──────────────────────────────────────────────────────────

/**
 * What the modal renders into the preview pane. Aside from the raw
 * engine output, we precompute the per-column node counts so the SVG
 * thumbnail can size its column rectangles proportionally.
 */
export interface StrategyPreview {
  /** Total node count the canvas would emit. */
  nodeCount: number;
  /** Warnings the engine surfaced (same array the operation returns). */
  warnings: string[];
  /** Cards by column id, in render order. Used by the thumbnail sketch. */
  columns: { id: string; count: number; label: string }[];
  /** Whether any user input fields are populated (controls "empty" state). */
  isPopulated: boolean;
}

/**
 * Pure-function preview: call the engine, summarize the result. No
 * Obsidian / DOM imports — safe to call from a test harness or a Node
 * script.
 */
export function computeStrategyPreview(
  state: StrategyFormState,
): StrategyPreview {
  // One stripe per construct, as the emit path lays them out; warnings carry
  // the construct name once there is more than one so they stay attributable.
  const extras = state.additionalConstructs ?? [];
  const stripes = [state, ...extras.map((c) => ({ ...state, targetPath: c.path, targetBasename: c.basename }))];
  const counts: Record<string, number> = { col0: 0, col1: 0, col2: 0, col3: 0, col4: 0 };
  const warnings: string[] = [];
  let nodeCount = 0;
  for (const stripe of stripes) {
    const result = buildStrategyCanvas(formStateToBuildInput(stripe));
    let nodes: Array<{ id: string }>;
    try {
      nodes = (JSON.parse(result.canvas) as { nodes: Array<{ id: string }> }).nodes;
    } catch {
      return {
        nodeCount: 0,
        warnings: ["Preview: failed to parse engine output (please report)."],
        columns: [],
        isPopulated: false,
      };
    }
    nodeCount += nodes.length;
    for (const w of result.warnings) warnings.push(extras.length > 0 ? `[${stripe.targetBasename}] ${w}` : w);
    // The engine assigns ids by role (backbone/insert/primer-N/digest/pcr/
    // assembly/qc/final/report-N), so column membership is a static lookup.
    for (const n of nodes) {
      if (n.id === "backbone" || n.id === "insert" || n.id.startsWith("primer-")) counts.col0 += 1;
      else if (n.id === "digest" || n.id === "pcr") counts.col1 += 1;
      else if (n.id === "assembly") counts.col2 += 1;
      else if (n.id === "qc" || n.id === "final") counts.col3 += 1;
      else if (n.id.startsWith("report-") || n.id === "reports-overflow") counts.col4 += 1;
    }
  }
  const columns = [
    { id: "col0", count: counts.col0, label: "Inputs" },
    { id: "col1", count: counts.col1, label: "Steps" },
    { id: "col2", count: counts.col2, label: "Assembly" },
    { id: "col3", count: counts.col3, label: "Output" },
  ];
  if (counts.col4 > 0) {
    columns.push({ id: "col4", count: counts.col4, label: "Reports" });
  }
  const isPopulated =
    state.insertName.trim().length > 0
    || state.primersRaw.trim().length > 0
    || state.enzymesRaw.trim().length > 0
    || state.outputPath.trim().length > 0;
  return { nodeCount, warnings, columns, isPopulated };
}

// ── Thumbnail SVG generator ──────────────────────────────────────────────────

/**
 * One rectangle of the preview thumbnail. The modal uses these to build
 * SVG elements via the safe DOM `createElementNS` path (no innerHTML);
 * tests use them to assert geometry without parsing string SVG.
 *
 * Each rect carries a `colKind` so the modal can drop a
 * per-column class on the SVG element (`molbio-strategy-preview-card--colN`)
 * and let CSS resolve theme-aware fills via plugin tokens. The `fill` hex
 * is only a paint fallback for environments where the class-based CSS
 * doesn't resolve (e.g. very old browsers); the modal sets the rect's
 * class first and does not apply `fill` via `setAttribute("fill", ...)`.
 * Tests assert the rect data shape without parsing string SVG.
 */
export interface ThumbnailRect {
  /** X coordinate in the 264×120 viewport. */
  x: number;
  /** Y coordinate in the 264×120 viewport. */
  y: number;
  /** Rectangle width. */
  width: number;
  /** Rectangle height. */
  height: number;
  /**
   * Fallback fill color (hex). The modal does NOT set this via
   * `setAttribute("fill", ...)` — class-based CSS owns the theme-aware
   * paint. Tests assert this data shape.
   */
  fill: string;
  /** Column kind (0..4) — used as the class suffix
   *  (`molbio-strategy-preview-card--col${colKind}`) so CSS plumbs each
   *  column through a theme-aware plugin token. */
  colKind: number;
  /** Fill opacity, 0..1. */
  opacity: number;
  /** Corner radius. */
  rx: number;
}

/**
 * The rendered layout of a preview thumbnail in pure data form. The
 * modal walks `rects` to construct SVG elements; tests assert against
 * the array directly without parsing string SVG.
 */
export interface ThumbnailGeometry {
  /** Outer viewport width. */
  width: number;
  /** Outer viewport height. */
  height: number;
  /** Card rectangles (one per node-slot the engine would emit). */
  rects: ThumbnailRect[];
}

/**
 * Compute the preview's column-layout sketch as a list of rectangles.
 * Each column gets one card stack sized to its node count; rectangles
 * stack vertically inside each column to mirror the actual canvas
 * layout (col0 can hold many cards, col2 is the single assembly card).
 *
 * Pure: no DOM, no SVG-string assembly — callers compose the visual
 * surface. Dimensions: 264×120.
 */
export function computeThumbnailGeometry(preview: StrategyPreview): ThumbnailGeometry {
  // 264 wide: four columns are 60 wide, enough for the column head "Assembly" to clear its neighbours.
  const width = 264;
  const height = 120;
  const cols = preview.columns;
  if (cols.length === 0) {
    return { width, height, rects: [] };
  }
  const colW = Math.floor((width - 8 - (cols.length - 1) * 4) / cols.length);
  const cardTop = 24;
  const colH = height - cardTop - 8;
  // The canonical palette lives in styles.css as
  // `--molbio-color-strategy-{backbone,insert,primer,digest,pcr,assembly,
  // qc,final,reports}` tokens, with `:root` / `.theme-dark` /
  // `body.molbio-theme-mono` overrides. `resolveThumbnailColumnFill`
  // looks up the per-column representative token at render time;
  // `THUMBNAIL_FALLBACK_PALETTE` is the JS hex fallback for non-DOM
  // environments. The modal also applies the per-column class
  // (`molbio-strategy-preview-card--colN`) so class-based CSS owns the
  // theme-aware paint in Obsidian runtime — `rect.fill` is purely a
  // data-shape contract + non-class consumer fallback.
  const rects: ThumbnailRect[] = [];
  cols.forEach((col, i) => {
    const x = 4 + i * (colW + 4);
    // Cap the sketch at 8 cards a column so many constructs or primers never spill past the frame.
    const cardCount = Math.min(8, Math.max(1, col.count));
    const cardH = Math.max(6, Math.floor((colH - (cardCount - 1) * 3) / cardCount));
    // Clamp the column kind to 0..4 so a layout with more than five columns
    // still resolves to a defined CSS class (col4 = catch-all).
    const colKind = Math.min(i, 4);
    // Resolve `rect.fill` from the CSS token at render time
    // (`resolveThumbnailColumnFill`); falls back to THUMBNAIL_FALLBACK_PALETTE
    // when DOM is absent (Node/jsdom tests) or the token is unset. The
    // modal also applies the per-column class for class-based CSS paint;
    // this attribute is kept for the data-shape contract + non-class
    // consumers.
    const fill = resolveThumbnailColumnFill(colKind);
    for (let r = 0; r < cardCount; r++) {
      const y = cardTop + r * (cardH + 3);
      rects.push({
        x,
        y,
        width: colW,
        height: cardH,
        fill,
        colKind,
        opacity: col.count > 0 ? 0.8 : 0.25,
        rx: 2,
      });
    }
  });
  return { width, height, rects };
}

// ── Shared preview renderer ──────────────────────────────────────────────────

/**
 * Element refs the {@link renderStrategyPreviewInto} helper writes into.
 * The caller (form modal or hub tab) owns the elements; the helper paints
 * count text, thumbnail SVG, and warnings list into them without touching
 * any other DOM.
 */
export interface StrategyPreviewRenderTargets {
  /** Span / div that receives the "N nodes" text. */
  countEl: HTMLElement | null;
  /** Div that hosts the thumbnail SVG (cleared on each call). */
  thumbEl: HTMLElement | null;
  /** Ordered list element that hosts the warning <li> rows. */
  warningsEl: HTMLOListElement | HTMLUListElement | null;
}

/**
 * Paint a StrategyPreview into caller-owned elements.
 *
 * Shared by StrategyCanvasFormModal.renderPreview and the Visualize hub
 * "Strategy preview" tab so both render the same surface without the hub
 * instantiating the form modal. The thumbnail uses createElementNS so no
 * markup goes through innerHTML, and the warnings list caps at 10 entries
 * with a trailing "N more" hint to keep the preview compact.
 *
 * Idempotent: calling twice on the same target wipes the prior paint
 * before re-rendering.
 */
export function renderStrategyPreviewInto(
  targets: StrategyPreviewRenderTargets,
  preview: StrategyPreview,
): void {
  if (targets.countEl) {
    const noun = preview.nodeCount === 1 ? "node" : "nodes";
    targets.countEl.setText(`${preview.nodeCount} ${noun}`);
  }
  if (targets.thumbEl) {
    targets.thumbEl.empty();
    const geom = computeThumbnailGeometry(preview);
    const svgNs = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNs, "svg");
    svg.setAttribute("viewBox", `0 0 ${geom.width} ${geom.height}`);
    svg.setAttribute("width", String(geom.width));
    svg.setAttribute("height", String(geom.height));
    // The SVG is a decorative sketch — the sibling count text ("N nodes") +
    // the warnings list already carry the meaning, and the parent region uses
    // `aria-live="polite"` so a labeled SVG would re-announce on every
    // keystroke. It has no `role="img"` and keeps `aria-hidden="true"` so SR
    // users get the canonical text path without thumbnail chatter.
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    const bg = document.createElementNS(svgNs, "rect");
    bg.setAttribute("width", String(geom.width));
    bg.setAttribute("height", String(geom.height));
    bg.setAttribute("rx", "6");
    bg.setAttribute("class", "molbio-strategy-preview-thumb-bg");
    svg.appendChild(bg);
    const colW = preview.columns.length > 0
      ? Math.floor((geom.width - 8 - (preview.columns.length - 1) * 4) / preview.columns.length)
      : 0;
    preview.columns.forEach((col, i) => {
      const label = document.createElementNS(svgNs, "text");
      label.setAttribute("x", String(4 + i * (colW + 4) + colW / 2));
      label.setAttribute("y", "17");
      label.setAttribute("text-anchor", "middle");
      label.setAttribute("class", "molbio-strategy-preview-label");
      label.textContent = col.label;
      svg.appendChild(label);
    });
    for (const rect of geom.rects) {
      const r = document.createElementNS(svgNs, "rect");
      r.setAttribute("x", String(rect.x));
      r.setAttribute("y", String(rect.y));
      r.setAttribute("width", String(rect.width));
      r.setAttribute("height", String(rect.height));
      r.setAttribute(
        "class",
        `molbio-strategy-preview-card molbio-strategy-preview-card--col${rect.colKind}`,
      );
      r.setAttribute("opacity", String(rect.opacity));
      r.setAttribute("rx", String(rect.rx));
      svg.appendChild(r);
    }
    targets.thumbEl.appendChild(svg);
  }
  if (targets.warningsEl) {
    targets.warningsEl.empty();
    if (preview.warnings.length === 0) {
      targets.warningsEl.hide();
    } else {
      targets.warningsEl.style.removeProperty("display");
      const WARNING_CAP = 10;
      const total = preview.warnings.length;
      const visible = preview.warnings.slice(0, WARNING_CAP);
      for (const w of visible) {
        targets.warningsEl.createEl("li", { text: w });
      }
      if (total > WARNING_CAP) {
        const overflow = total - WARNING_CAP;
        targets.warningsEl.createEl("li", {
        text: `… ${overflow} more`,
          cls: "molbio-strategy-preview-warnings-overflow",
        });
      }
    }
  }
}

// ── Counter-based preview scheduler ──────────────────────────────────────────

/**
 * Result of {@link createPreviewScheduler#schedule}: returned to callers
 * so they can inspect what fired (useful in tests; the modal ignores it).
 */
export interface SchedulerHandle {
  /** Schedule a preview run. Returns the sequence id assigned to this call. */
  schedule: (state: StrategyFormState) => number;
  /** Synchronously cancel any pending run. */
  cancel: () => void;
  /**
   * The id that was assigned to the most-recent schedule call. Tests
   * snapshot this to confirm that the scheduler advanced its counter.
   */
  currentSeq: () => number;
}

/**
 * Inject points so tests can swap in a fake clock. The modal binds the
 * window timer functions; tests bind a manual queue.
 */
export interface PreviewSchedulerEnv {
  setTimer: (fn: () => void, delayMs: number) => number;
  clearTimer: (handle: number) => void;
}

/**
 * Create a debounced + cancellable preview scheduler. Each call to
 * `schedule()` assigns a fresh sequence id; if a newer call arrives
 * before the previous one fires, the older one is no-op'd (the timer
 * still fires but the body early-returns on seq mismatch).
 *
 * Properties:
 *  - 200ms debounce on form changes.
 *  - In-flight cancellation if the user keeps typing.
 *  - Local state — no globals leaked to the modal class.
 *
 * The scheduler does not own the preview-render side effect; instead it
 * invokes the `onFire(preview, state)` callback with the freshly
 * computed preview. The modal binds onFire to its DOM update routine.
 */
export function createPreviewScheduler(opts: {
  env: PreviewSchedulerEnv;
  delayMs?: number;
  onFire: (preview: StrategyPreview, state: StrategyFormState) => void;
}): SchedulerHandle {
  const delayMs = opts.delayMs ?? 200;
  let seq = 0;
  let timerHandle: number | null = null;
  return {
    schedule(state: StrategyFormState): number {
      const myId = ++seq;
      if (timerHandle !== null) {
        opts.env.clearTimer(timerHandle);
        timerHandle = null;
      }
      timerHandle = opts.env.setTimer(() => {
        timerHandle = null;
        if (myId !== seq) return; // a newer schedule call superseded this one
        const preview = computeStrategyPreview(state);
        opts.onFire(preview, state);
      }, delayMs);
      return myId;
    },
    cancel(): void {
      if (timerHandle !== null) {
        opts.env.clearTimer(timerHandle);
        timerHandle = null;
      }
      seq += 1; // bump so any in-flight timer body sees a mismatch
    },
    currentSeq(): number {
      return seq;
    },
  };
}
