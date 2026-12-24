import { featureMatchesForMutation } from "../plasmid/feature-display-identity";
import type { App } from "obsidian";
import {
  INTERACTIVE_MAP_SCALE_MAX,
  INTERACTIVE_MAP_SCALE_MIN,
  type Feature,
  type Plasmid,
  type Strand,
} from "../plasmid/types";
import { vaultLocalStorageKey } from "../util/vault-namespace";
import { reconcileWorkbenchRangeForPlasmid } from "./workbench-selection-reconcile";
export { reconcileWorkbenchRangeForPlasmid } from "./workbench-selection-reconcile";

export const WORKBENCH_STATE_VERSION = 3 as const;
export const WORKBENCH_LEGACY_STATE_VERSIONS = [1, 2] as const;
export const WORKBENCH_STATE_STORAGE_KEY = "molbio-molecular-workbench-state";

export const WORKBENCH_SPLIT_RATIO_MIN = 0.34;
export const WORKBENCH_SPLIT_RATIO_MAX = 0.95;
export const WORKBENCH_SPLITTER_WIDTH = 10;
/**
 * Sequence pane's share of the Sequence tab when the map sits beside it
 * (styles.css: from 680px of main pane). The default matches the map's 38%
 * column; the panes' pixel floors live in molecular-workbench-pane-divider.ts.
 */
export const WORKBENCH_SEQUENCE_MAP_RATIO_DEFAULT = 0.62;
export const WORKBENCH_SEQUENCE_MAP_RATIO_MIN = 0.1;
export const WORKBENCH_SEQUENCE_MAP_RATIO_MAX = 0.9;
export const WORKBENCH_RIGHT_RAIL_COLLAPSED_WIDTH = 48;
export const WORKBENCH_RIGHT_RAIL_WIDTH_MIN = 240;
export const WORKBENCH_RIGHT_RAIL_WIDTH_MAX = 500;
/**
 * Narrowest Workbench width at which Sequence, the side map and an open
 * inspector fit side by side (680px Sequence+Map + 10px splitter + 240px rail
 * floor). It answers only that fit question: below it, showing the side map
 * closes an open inspector, and a pane preset narrower than this cannot hold
 * all three panes. Which open preference the inspector follows is decided by
 * WORKBENCH_RAIL_WIDE_FROM_PX alone, through `resolveWorkbenchRailLayout`.
 */
export const WORKBENCH_RAIL_COMPACT_BELOW_PX = 930;
/**
 * Width from which the inspector follows `rightRail.open`; below it (down to
 * the sheet width) it follows `rightRail.compactOpen`, which starts as the
 * icon strip. It is the width at which the three panes fit, as in 0.1.7: a
 * 1440px window with the file list open shows the inspector's panel without
 * a click, with Sequence near its 400px floor (40 bases a row).
 */
export const WORKBENCH_RAIL_WIDE_FROM_PX = WORKBENCH_RAIL_COMPACT_BELOW_PX;
/**
 * Threshold used by `resolveWorkbenchSurfaceLayout`. The Workbench view
 * renders Sequence and Map as full-pane layers (`data-workbench-surface-layout="single"`)
 * and positions the companion map beside Sequence via styles.css
 * (`@container molbio-workbench-linear-main (min-width: 680px)`).
 */
export const WORKBENCH_SINGLE_SURFACE_BELOW_PX = 1040;
export const WORKBENCH_LINEAR_WRAP_PRESETS = [30, 40, 60, 90, 120, 150, 180] as const;

export const WORKBENCH_TABS = [
  "sequence",
  "map",
  "features",
  "cloning",
  "description",
  "metadata",
  "relevant-items",
  "sanger-msa",
] as const;
export type WorkbenchTab = typeof WORKBENCH_TABS[number];

export const WORKBENCH_MAP_PROJECTIONS = ["circular", "linear"] as const;
export type WorkbenchMapProjection = typeof WORKBENCH_MAP_PROJECTIONS[number];

/** Biological topology constrains the visible Map without mutating the user's
 * projection preference for other constructs. */
export function resolveWorkbenchMapProjection(
  preferred: WorkbenchMapProjection,
  topology: Plasmid["topology"] | null | undefined,
): WorkbenchMapProjection {
  return topology === "linear" ? "linear" : preferred;
}

export const WORKBENCH_RIGHT_RAIL_TABS = [
  "properties",
  "tools",
  "features",
  "activity",
  "comments",
  "checks",
] as const;
export type WorkbenchRightRailTab = typeof WORKBENCH_RIGHT_RAIL_TABS[number];

export const WORKBENCH_SELECTION_SOURCES = [
  "sequence",
  "map-linear",
  "map-circular",
  "feature-table",
  "external",
] as const;
export type WorkbenchSelectionSource = typeof WORKBENCH_SELECTION_SOURCES[number];

export const WORKBENCH_RANGE_STRANDS = ["+", "-", "both"] as const;
export type WorkbenchRangeStrand = typeof WORKBENCH_RANGE_STRANDS[number];

export const WORKBENCH_RANGE_KINDS = ["range", "cursor", "restriction-site"] as const;
export type WorkbenchRangeKind = typeof WORKBENCH_RANGE_KINDS[number];

export const WORKBENCH_SELECTION_KINDS = ["feature", "range"] as const;
export type WorkbenchSelectionKind = typeof WORKBENCH_SELECTION_KINDS[number];

export interface WorkbenchSelectedRange {
  /** 1-based inclusive coordinate. May be greater than `endBp` for origin-wrapping circular selections. */
  startBp: number;
  /** 1-based inclusive coordinate. */
  endBp: number;
  strand: WorkbenchRangeStrand;
  source: WorkbenchSelectionSource;
  kind: WorkbenchRangeKind;
  label?: string;
  /** Stable restriction cut id when kind is "restriction-site". */
  restrictId?: string;
}

export interface WorkbenchFeatureSelectionIdentity {
  /** Authoritative feature id when the YAML carries one; null for legacy/id-less features. */
  id: string | null;
  name: string;
  startBp: number;
  endBp: number;
  strand: Strand;
  type: string;
}

export interface WorkbenchFeatureSelectionContract {
  kind: "feature";
  filePath: string;
  source: WorkbenchSelectionSource;
  /** Surface-stable id used by Workbench DOM adapters. */
  featureId: string;
  /**
   * YAML index from the parse that produced this selection. Consumers must
   * re-resolve it against identity before mutating YAML because intervening
   * edits can shift feature lines.
   */
  yamlIndex: number;
  identity: WorkbenchFeatureSelectionIdentity;
  /** Feature from the parse that owns yamlIndex. */
  feature: Feature;
  range: WorkbenchSelectedRange;
}

export interface WorkbenchRangeSelectionContract {
  kind: "range";
  filePath: string;
  source: WorkbenchSelectionSource;
  range: WorkbenchSelectedRange;
}

export type WorkbenchSelectionContract =
  | WorkbenchFeatureSelectionContract
  | WorkbenchRangeSelectionContract;

export interface WorkbenchSelectionState {
  selectedFeatureIds: string[];
  selectedRange: WorkbenchSelectedRange | null;
}

export interface WorkbenchRangeSegment {
  startBp: number;
  endBp: number;
}

export interface WorkbenchViewportState {
  /** 1-based stable visible anchor for the linear pane, or null before a file is loaded. */
  linearStartBp: number | null;
  /** Finite non-negative pixel offset into the row containing linearStartBp. */
  linearStartOffsetPx: number;
  /** 1-based visible end coordinate for the linear pane, or null before a file is loaded. */
  linearEndBp: number | null;
  /** Linear-pane zoom (font scale). */
  zoom: number;
  /** Full Linear-map horizontal magnification. Kept separate from base-row font zoom. */
  linearMapZoom: number;
  /** Biological coordinate held at the center of the full Linear-map viewport. */
  linearMapCenterBp: number | null;
  /** Responsive Auto-fit or an explicit bases-per-row choice. */
  linearWrapMode: "auto" | "manual";
  /** Last resolved/manual bases-per-row value. Auto-fit derives a fresh value on mount. */
  linearWrapBp: number;
  /** Circular-map zoom scale, persisted independently of linear-pane `zoom`
   *  so saved pan coordinates always restore at their matching circular scale. */
  circularZoom: number;
  panX: number;
  panY: number;
  circularRotationDeg: number;
}

export interface WorkbenchRightRailState {
  /** Open preference at Workbench widths of WORKBENCH_RAIL_WIDE_FROM_PX and above. */
  open: boolean;
  activeTab: WorkbenchRightRailTab;
  widthPx: number;
  /** Open preference below WORKBENCH_RAIL_WIDE_FROM_PX. */
  compactOpen: boolean;
}

/** "sheet": 620 px and less, where an open rail covers the pane; it starts closed and an open is not remembered. */
export type WorkbenchRailLayout = "wide" | "compact" | "sheet";

/**
 * Width class that picks which rail preference applies. Returns null for a
 * zero or unknown width (a hidden leaf) so callers keep the current class.
 */
export function resolveWorkbenchRailLayout(widthPx: number): WorkbenchRailLayout | null {
  if (!Number.isFinite(widthPx) || widthPx <= 0) return null;
  return widthPx <= 620 ? "sheet" : widthPx < WORKBENCH_RAIL_WIDE_FROM_PX ? "compact" : "wide";
}

export type WorkbenchSurfaceLayout = "single" | "split";

/** Classify a positive width against `WORKBENCH_SINGLE_SURFACE_BELOW_PX`; null for zero or invalid widths. */
export function resolveWorkbenchSurfaceLayout(widthPx: number): WorkbenchSurfaceLayout | null {
  if (!Number.isFinite(widthPx) || widthPx <= 0) return null;
  return widthPx <= WORKBENCH_SINGLE_SURFACE_BELOW_PX - 1 ? "single" : "split";
}

export function resolveWorkbenchRightRailOpen(
  rail: Pick<WorkbenchRightRailState, "open" | "compactOpen">,
  layout: WorkbenchRailLayout,
): boolean {
  return layout === "wide" ? rail.open : layout === "compact" && rail.compactOpen;
}

export interface WorkbenchStatusMetrics {
  cursorBp: number | null;
  selectedBp: number | null;
  visibleStartBp: number | null;
  visibleEndBp: number | null;
  sequenceLengthBp: number | null;
  featureCount: number | null;
  gcPercent: number | null;
  message: string | null;
}

export interface WorkbenchState {
  version: typeof WORKBENCH_STATE_VERSION;
  activeFilePath: string | null;
  activeTab: WorkbenchTab;
  /** Display projection for the Map facet. Biological topology remains authoritative on the plasmid. */
  mapProjection: WorkbenchMapProjection;
  splitRatio: number;
  /** Sequence pane's share where Sequence and Map sit side by side. */
  sequenceMapRatio: number;
  /** Whether the companion map beside Sequence is collapsed. */
  sequenceMapCollapsed?: boolean;
  rightRail: WorkbenchRightRailState;
  selection: WorkbenchSelectionState;
  viewport: WorkbenchViewportState;
  /** View ▸ Primers, one setting for every Workbench tab. State saved before it existed reads as on. */
  mapPrimers: boolean;
  /**
   * Selection and viewport per Workbench tab and file, oldest first. The
   * top-level `selection` and `viewport` are whichever tab saved last, so a
   * restore reads this instead; one tab never receives another's selection.
   */
  leafMemory?: WorkbenchLeafMemory[];
  /**
   * In-memory bottom strip metrics. These are intentionally omitted from the
   * persisted payload because they are derived from the active markdown file.
   */
  status: WorkbenchStatusMetrics;
}

/** What one Workbench tab last showed of one file. */
export interface WorkbenchLeafMemory {
  /** Obsidian's leaf id, stable across restarts; "" when the leaf has none. */
  leafId: string;
  filePath: string;
  selection: WorkbenchSelectionState;
  viewport: WorkbenchViewportState;
}

/** Tabs times files remembered; the oldest entry goes first. */
export const WORKBENCH_LEAF_MEMORY_LIMIT = 24;

export interface WorkbenchStateStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface WorkbenchStateStore {
  key: string;
  load(): WorkbenchState;
  save(state: WorkbenchState): boolean;
  clear(): boolean;
}

export interface WorkbenchStateOverrides extends Partial<Omit<
  WorkbenchState,
  "rightRail" | "selection" | "viewport" | "status"
>> {
  rightRail?: Partial<WorkbenchRightRailState>;
  selection?: Partial<WorkbenchSelectionState>;
  viewport?: Partial<WorkbenchViewportState>;
  status?: Partial<WorkbenchStatusMetrics>;
}

type PersistedWorkbenchState = Pick<
  WorkbenchState,
  "version" | "activeFilePath" | "activeTab" | "mapProjection" | "splitRatio" | "sequenceMapRatio"
  | "sequenceMapCollapsed" | "rightRail" | "selection"
  | "viewport"
  | "mapPrimers" | "leafMemory"
>;

const DEFAULT_RIGHT_RAIL: WorkbenchRightRailState = {
  // A fresh Workbench teaches the inspection model by showing Properties.
  // Explicit persisted/leaf state still wins, so returning users keep the
  // exact open/closed choice they made.
  open: true,
  activeTab: "properties",
  widthPx: 360,
  // Below WORKBENCH_RAIL_WIDE_FROM_PX the three panes do not fit. Start as
  // the icon strip; expanding it there is remembered separately from the
  // wide preference.
  compactOpen: false,
};

const DEFAULT_SELECTION: WorkbenchSelectionState = {
  selectedFeatureIds: [],
  selectedRange: null,
};

const DEFAULT_VIEWPORT: WorkbenchViewportState = {
  linearStartBp: null,
  linearStartOffsetPx: 0,
  linearEndBp: null,
  zoom: 1,
  linearMapZoom: 1,
  linearMapCenterBp: null,
  linearWrapMode: "auto",
  linearWrapBp: 60,
  circularZoom: 1,
  panX: 0,
  panY: 0,
  circularRotationDeg: 0,
};

const DEFAULT_STATUS: WorkbenchStatusMetrics = {
  cursorBp: null,
  selectedBp: null,
  visibleStartBp: null,
  visibleEndBp: null,
  sequenceLengthBp: null,
  featureCount: null,
  gcPercent: null,
  message: null,
};

export const DEFAULT_WORKBENCH_STATE: WorkbenchState = Object.freeze({
  version: WORKBENCH_STATE_VERSION,
  activeFilePath: null,
  activeTab: "sequence",
  mapProjection: "circular",
  splitRatio: 0.72,
  sequenceMapRatio: WORKBENCH_SEQUENCE_MAP_RATIO_DEFAULT,
  sequenceMapCollapsed: false,
  rightRail: Object.freeze({ ...DEFAULT_RIGHT_RAIL }),
  selection: Object.freeze({
    selectedFeatureIds: Object.freeze([]) as unknown as string[],
    selectedRange: null,
  }),
  viewport: Object.freeze({ ...DEFAULT_VIEWPORT }),
  mapPrimers: true,
  status: Object.freeze({ ...DEFAULT_STATUS }),
} as WorkbenchState);

export interface WorkbenchSplitGeometry {
  workspaceWidthPx: number;
  railWidthPx: number;
  mainWidthPx: number;
  mainRatio: number;
  mainPercent: number;
  minMainPercent: number;
  maxMainPercent: number;
}

/**
 * Reconciles the persisted inspector width with the ratio/ARIA model used by
 * the wide Workbench splitter. The rail width is the durable user preference;
 * the main-pane ratio is derived from the box that is actually rendered.
 */
export function deriveWorkbenchSplitGeometry(
  workspaceWidthPx: number,
  railWidthPx: number,
): WorkbenchSplitGeometry {
  const width = Number.isFinite(workspaceWidthPx) && workspaceWidthPx > 0
    ? workspaceWidthPx
    : 0;
  const rail = clampNumber(
    railWidthPx,
    WORKBENCH_RIGHT_RAIL_WIDTH_MIN,
    WORKBENCH_RIGHT_RAIL_WIDTH_MAX,
    DEFAULT_RIGHT_RAIL.widthPx,
  );
  const ratioForRail = (candidateRailWidth: number): number => {
    if (width <= 0) return DEFAULT_WORKBENCH_STATE.splitRatio;
    return clampNumber(
      (width - WORKBENCH_SPLITTER_WIDTH - candidateRailWidth) / width,
      WORKBENCH_SPLIT_RATIO_MIN,
      WORKBENCH_SPLIT_RATIO_MAX,
      DEFAULT_WORKBENCH_STATE.splitRatio,
    );
  };
  const mainRatio = ratioForRail(rail);
  const minMainRatio = ratioForRail(WORKBENCH_RIGHT_RAIL_WIDTH_MAX);
  const maxMainRatio = ratioForRail(WORKBENCH_RIGHT_RAIL_WIDTH_MIN);

  return {
    workspaceWidthPx: width,
    railWidthPx: rail,
    mainWidthPx: width > 0
      ? Math.max(0, width - WORKBENCH_SPLITTER_WIDTH - rail)
      : 0,
    mainRatio,
    mainPercent: Math.round(mainRatio * 100),
    minMainPercent: Math.round(Math.min(minMainRatio, maxMainRatio) * 100),
    maxMainPercent: Math.round(Math.max(minMainRatio, maxMainRatio) * 100),
  };
}

export function createDefaultWorkbenchState(overrides: WorkbenchStateOverrides = {}): WorkbenchState {
  const base = cloneWorkbenchState(DEFAULT_WORKBENCH_STATE);
  return normalizeWorkbenchState({
    ...base,
    ...overrides,
    rightRail: { ...base.rightRail, ...overrides.rightRail },
    selection: { ...base.selection, ...overrides.selection },
    viewport: { ...base.viewport, ...overrides.viewport },
    status: { ...base.status, ...overrides.status },
  });
}

export function workbenchStateStorageKey(app: App): string {
  return vaultLocalStorageKey(app, WORKBENCH_STATE_STORAGE_KEY);
}

export function serializeWorkbenchState(state: WorkbenchState): string {
  const normalized = normalizeWorkbenchState(state);
  const persisted: PersistedWorkbenchState = {
    version: WORKBENCH_STATE_VERSION,
    activeFilePath: normalized.activeFilePath,
    activeTab: normalized.activeTab,
    mapProjection: normalized.mapProjection,
    splitRatio: normalized.splitRatio,
    sequenceMapRatio: normalized.sequenceMapRatio,
    ...(normalized.sequenceMapCollapsed ? { sequenceMapCollapsed: true } : {}),
    rightRail: normalized.rightRail,
    selection: normalized.selection,
    viewport: normalized.viewport,
    mapPrimers: normalized.mapPrimers,
    leafMemory: normalized.leafMemory,
  };
  return JSON.stringify(persisted);
}

export function deserializeWorkbenchState(raw: unknown): WorkbenchState {
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    return normalizeWorkbenchState(parsed);
  } catch {
    return createDefaultWorkbenchState();
  }
}

export function normalizeWorkbenchState(raw: unknown): WorkbenchState {
  if (!isRecord(raw)) return cloneWorkbenchState(DEFAULT_WORKBENCH_STATE);

  const defaults = cloneWorkbenchState(DEFAULT_WORKBENCH_STATE);
  if (!canMigrateWorkbenchState(raw)) return defaults;

  return {
    version: WORKBENCH_STATE_VERSION,
    activeFilePath: normalizeNullableString(raw.activeFilePath),
    activeTab: normalizeWorkbenchTab(raw.activeTab, defaults.activeTab),
    mapProjection: normalizeMapProjection(raw.mapProjection, raw.activeTab, defaults.mapProjection),
    splitRatio: clampNumber(raw.splitRatio, WORKBENCH_SPLIT_RATIO_MIN, WORKBENCH_SPLIT_RATIO_MAX, defaults.splitRatio),
    sequenceMapRatio: clampNumber(
      raw.sequenceMapRatio,
      WORKBENCH_SEQUENCE_MAP_RATIO_MIN,
      WORKBENCH_SEQUENCE_MAP_RATIO_MAX,
      defaults.sequenceMapRatio,
    ),
    sequenceMapCollapsed: raw.sequenceMapCollapsed === true,
    rightRail: normalizeRightRail(raw.rightRail, defaults.rightRail),
    selection: normalizeSelection(raw.selection, defaults.selection),
    viewport: normalizeViewport(raw.viewport, defaults.viewport),
    mapPrimers: typeof raw.mapPrimers === "boolean" ? raw.mapPrimers : defaults.mapPrimers,
    leafMemory: normalizeLeafMemory(raw.leafMemory, defaults),
    status: normalizeStatus(raw.status, defaults.status),
  };
}

function normalizeLeafMemory(raw: unknown, defaults: WorkbenchState): WorkbenchLeafMemory[] {
  if (!Array.isArray(raw)) return [];
  const entries: WorkbenchLeafMemory[] = [];
  for (const entry of raw.slice(-WORKBENCH_LEAF_MEMORY_LIMIT)) {
    if (!isRecord(entry)) continue;
    const filePath = normalizeNullableString(entry.filePath);
    if (filePath === null) continue;
    entries.push({
      leafId: typeof entry.leafId === "string" ? entry.leafId : "",
      filePath,
      selection: normalizeSelection(entry.selection, defaults.selection),
      viewport: normalizeViewport(entry.viewport, defaults.viewport),
    });
  }
  return entries;
}

/** The selection and viewport `leafId` last saved for `filePath`, if any. */
export function findWorkbenchLeafMemory(
  state: Pick<WorkbenchState, "leafMemory">,
  leafId: string,
  filePath: string,
): WorkbenchLeafMemory | null {
  const entries = state.leafMemory ?? [];
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.leafId === leafId && entry.filePath === filePath) return entry;
  }
  return null;
}

/** The file `leafId` showed last, for a restored tab whose state has not arrived yet. */
export function latestWorkbenchLeafFilePath(
  state: Pick<WorkbenchState, "leafMemory">,
  leafId: string,
): string | null {
  if (!leafId) return null;
  const entries = state.leafMemory ?? [];
  for (let index = entries.length - 1; index >= 0; index--) {
    if (entries[index].leafId === leafId) return entries[index].filePath;
  }
  return null;
}

/** Record `memory` as the newest entry, dropping its older copy and the oldest overflow. */
export function rememberWorkbenchLeafMemory(
  entries: readonly WorkbenchLeafMemory[] | undefined,
  memory: WorkbenchLeafMemory,
): WorkbenchLeafMemory[] {
  const kept = (entries ?? []).filter((entry) =>
    entry.leafId !== memory.leafId || entry.filePath !== memory.filePath);
  kept.push(memory);
  return kept.slice(-WORKBENCH_LEAF_MEMORY_LIMIT);
}

export function cloneWorkbenchState(state: WorkbenchState): WorkbenchState {
  return {
    version: WORKBENCH_STATE_VERSION,
    activeFilePath: state.activeFilePath,
    activeTab: state.activeTab,
    mapProjection: state.mapProjection,
    splitRatio: state.splitRatio,
    sequenceMapRatio: state.sequenceMapRatio,
    sequenceMapCollapsed: state.sequenceMapCollapsed === true,
    rightRail: { ...state.rightRail },
    selection: {
      selectedFeatureIds: [...state.selection.selectedFeatureIds],
      selectedRange: state.selection.selectedRange === null ? null : { ...state.selection.selectedRange },
    },
    viewport: { ...state.viewport },
    mapPrimers: state.mapPrimers,
    leafMemory: (state.leafMemory ?? []).map((entry) => ({
      leafId: entry.leafId,
      filePath: entry.filePath,
      selection: {
        selectedFeatureIds: [...entry.selection.selectedFeatureIds],
        selectedRange: entry.selection.selectedRange === null ? null : { ...entry.selection.selectedRange },
      },
      viewport: { ...entry.viewport },
    })),
    status: { ...state.status },
  };
}

export function updateWorkbenchActiveTab(
  state: WorkbenchState,
  activeTab: WorkbenchTab,
): WorkbenchState {
  return normalizeWorkbenchState({
    ...state,
    activeTab,
  });
}

export function updateWorkbenchMapProjection(
  state: WorkbenchState,
  mapProjection: WorkbenchMapProjection,
): WorkbenchState {
  return normalizeWorkbenchState({
    ...state,
    mapProjection,
  });
}

export function updateWorkbenchSplitRatio(
  state: WorkbenchState,
  splitRatio: number,
): WorkbenchState {
  return normalizeWorkbenchState({
    ...state,
    splitRatio,
  });
}

export function updateWorkbenchSelection(
  state: WorkbenchState,
  selection: Partial<WorkbenchSelectionState>,
): WorkbenchState {
  return normalizeWorkbenchState({
    ...state,
    selection: {
      ...state.selection,
      ...selection,
    },
  });
}

export function updateWorkbenchStatusMetrics(
  state: WorkbenchState,
  status: Partial<WorkbenchStatusMetrics>,
): WorkbenchState {
  return normalizeWorkbenchState({
    ...state,
    status: {
      ...state.status,
      ...status,
    },
  });
}

export function updateWorkbenchViewport(
  state: WorkbenchState,
  viewport: Partial<WorkbenchViewportState>,
): WorkbenchState {
  return normalizeWorkbenchState({
    ...state,
    viewport: {
      ...state.viewport,
      ...viewport,
    },
  });
}

export function updateWorkbenchRightRail(
  state: WorkbenchState,
  rightRail: Partial<WorkbenchRightRailState>,
): WorkbenchState {
  return normalizeWorkbenchState({
    ...state,
    rightRail: {
      ...state.rightRail,
      ...rightRail,
    },
  });
}

export function createWorkbenchFeatureSelection(args: {
  filePath: string;
  source: WorkbenchSelectionSource;
  featureId: string;
  yamlIndex: number;
  feature: Feature;
}): WorkbenchFeatureSelectionContract {
  const identity = featureSelectionIdentity(args.feature);
  return {
    kind: "feature",
    filePath: args.filePath,
    source: args.source,
    featureId: args.featureId.trim(),
    yamlIndex: Math.max(0, Math.floor(args.yamlIndex)),
    identity,
    feature: args.feature,
    range: {
      startBp: identity.startBp,
      endBp: identity.endBp,
      strand: rangeStrandFromFeatureStrand(identity.strand),
      source: args.source,
      kind: "range",
      label: identity.name,
    },
  };
}

export function createWorkbenchRangeSelection(args: {
  filePath: string;
  source: WorkbenchSelectionSource;
  range: WorkbenchSelectedRange;
}): WorkbenchRangeSelectionContract {
  return {
    kind: "range",
    filePath: args.filePath,
    source: args.source,
    range: {
      ...args.range,
      source: args.source,
    },
  };
}

export function workbenchSelectionFeatureId(selection: WorkbenchSelectionContract | null | undefined): string | null {
  return selection?.kind === "feature" ? selection.featureId : null;
}

export function workbenchSelectionRange(selection: WorkbenchSelectionContract | null | undefined): WorkbenchSelectedRange | null {
  return selection ? { ...selection.range } : null;
}

export function workbenchRangeSegments(
  range: Pick<WorkbenchSelectedRange, "startBp" | "endBp">,
  plasmidLength: number,
  topology: Plasmid["topology"],
): WorkbenchRangeSegment[] {
  const length = normalizeRangeLength(plasmidLength);
  if (
    length === null
    || !Number.isFinite(range.startBp)
    || !Number.isFinite(range.endBp)
    || range.startBp < 1
    || range.endBp < 1
    || range.startBp > length
    || range.endBp > length
  ) return [];
  const startBp = clampInteger(range.startBp, 1, length);
  const endBp = clampInteger(range.endBp, 1, length);
  if (startBp <= endBp || topology !== "circular") return [{ startBp, endBp }];
  return [
    { startBp, endBp: length },
    { startBp: 1, endBp },
  ];
}

export function workbenchRangeContainsBp(
  range: Pick<WorkbenchSelectedRange, "startBp" | "endBp">,
  bp: number,
  plasmidLength: number,
  topology: Plasmid["topology"],
): boolean {
  const length = normalizeRangeLength(plasmidLength);
  if (
    length === null
    || typeof bp !== "number"
    || !Number.isFinite(bp)
    || bp < 1
    || bp > length
  ) return false;
  const normalizedBp = Math.floor(bp);
  return workbenchRangeSegments(range, length, topology).some((segment) =>
    normalizedBp >= segment.startBp && normalizedBp <= segment.endBp,
  );
}

export function workbenchRangeLength(
  range: Pick<WorkbenchSelectedRange, "startBp" | "endBp">,
  plasmidLength: number,
  topology: Plasmid["topology"],
): number {
  return workbenchRangeSegments(range, plasmidLength, topology)
    .reduce((total, segment) => total + Math.max(0, segment.endBp - segment.startBp + 1), 0);
}

export function selectionContractToWorkbenchSelectionState(
  selection: WorkbenchSelectionContract | null | undefined,
): WorkbenchSelectionState {
  if (!selection) {
    return { selectedFeatureIds: [], selectedRange: null };
  }
  return {
    selectedFeatureIds: selection.kind === "feature" ? [selection.featureId] : [],
    selectedRange: { ...selection.range },
  };
}

export function resolveWorkbenchFeatureSelection(
  features: readonly Feature[],
  selection: WorkbenchSelectionContract | null | undefined,
  featureIdForIndex: (feature: Feature, index: number) => string,
): { feature: Feature; index: number; featureId: string } | null {
  if (!selection || selection.kind !== "feature") return null;

  const resolveAt = (index: number) => ({
    feature: features[index],
    index,
    featureId: featureIdForIndex(features[index], index),
  });
  if (features[selection.yamlIndex] === selection.feature) return resolveAt(selection.yamlIndex);

  const id = selection.identity.id;
  const candidates: number[] = [];
  for (let index = 0; index < features.length; index++) {
    if ((features[index].id ?? null) === id) candidates.push(index);
  }
  if (id !== null && selection.featureId === id && candidates.length === 1) {
    return resolveAt(candidates[0]);
  }

  const matches = candidates.filter((index) => featureMatchesForMutation(features[index], selection.feature));
  return matches.length === 1 ? resolveAt(matches[0]) : null;
}

export function featureSelectionIdentity(feature: Feature): WorkbenchFeatureSelectionIdentity {
  return {
    id: normalizeNullableString(feature.id),
    name: feature.name,
    startBp: feature.start,
    endBp: feature.end,
    strand: feature.strand,
    type: feature.type,
  };
}

export function createWorkbenchStateStore(
  app: App,
  storage: WorkbenchStateStorage | null = getDefaultStorage(),
): WorkbenchStateStore {
  const key = workbenchStateStorageKey(app);
  return {
    key,
    load(): WorkbenchState {
      if (!storage) return createDefaultWorkbenchState();
      try {
        const raw = storage.getItem(key);
        if (raw === null || raw === "") return createDefaultWorkbenchState();
        return deserializeWorkbenchState(raw);
      } catch {
        return createDefaultWorkbenchState();
      }
    },
    save(state: WorkbenchState): boolean {
      if (!storage) return false;
      try {
        storage.setItem(key, serializeWorkbenchState(state));
        return true;
      } catch {
        return false;
      }
    },
    clear(): boolean {
      if (!storage) return false;
      try {
        storage.removeItem(key);
        return true;
      } catch {
        return false;
      }
    },
  };
}

export function loadWorkbenchState(
  app: App,
  storage: WorkbenchStateStorage | null = getDefaultStorage(),
): WorkbenchState {
  return createWorkbenchStateStore(app, storage).load();
}

export function saveWorkbenchState(
  app: App,
  state: WorkbenchState,
  storage: WorkbenchStateStorage | null = getDefaultStorage(),
): boolean {
  return createWorkbenchStateStore(app, storage).save(state);
}

function canMigrateWorkbenchState(raw: Record<string, unknown>): boolean {
  if (raw.version === WORKBENCH_STATE_VERSION) return true;
  if ((WORKBENCH_LEGACY_STATE_VERSIONS as readonly unknown[]).includes(raw.version)) return true;
  if (raw.version === undefined || raw.version === null) return hasWorkbenchStateKeys(raw);
  return false;
}

function hasWorkbenchStateKeys(raw: Record<string, unknown>): boolean {
  return [
    "activeFilePath",
    "activeTab",
    "mapProjection",
    "splitRatio",
    "rightRail",
    "selection",
    "viewport",
  ].some((key) => Object.prototype.hasOwnProperty.call(raw, key));
}

function normalizeRightRail(raw: unknown, defaults: WorkbenchRightRailState): WorkbenchRightRailState {
  if (!isRecord(raw)) return { ...defaults };
  return {
    open: typeof raw.open === "boolean" ? raw.open : defaults.open,
    activeTab: memberOrDefault(raw.activeTab, WORKBENCH_RIGHT_RAIL_TABS, defaults.activeTab),
    widthPx: clampNumber(raw.widthPx, WORKBENCH_RIGHT_RAIL_WIDTH_MIN, WORKBENCH_RIGHT_RAIL_WIDTH_MAX, defaults.widthPx),
    compactOpen: typeof raw.compactOpen === "boolean" ? raw.compactOpen : defaults.compactOpen,
  };
}

function normalizeSelection(raw: unknown, defaults: WorkbenchSelectionState): WorkbenchSelectionState {
  if (!isRecord(raw)) {
    return {
      selectedFeatureIds: [...defaults.selectedFeatureIds],
      selectedRange: defaults.selectedRange === null ? null : { ...defaults.selectedRange },
    };
  }
  return {
    selectedFeatureIds: normalizeStringList(raw.selectedFeatureIds),
    selectedRange: normalizeSelectedRange(raw.selectedRange),
  };
}

function normalizeSelectedRange(raw: unknown): WorkbenchSelectedRange | null {
  if (!isRecord(raw)) return null;
  const startBp = normalizePositiveInteger(raw.startBp);
  const endBp = normalizePositiveInteger(raw.endBp);
  if (startBp === null || endBp === null) return null;
  const label = normalizeNullableString(raw.label);
  const restrictId = normalizeNullableString(raw.restrictId);
  const normalized: WorkbenchSelectedRange = {
    startBp,
    endBp,
    strand: memberOrDefault(raw.strand, WORKBENCH_RANGE_STRANDS, "both"),
    source: normalizeSelectionSource(raw.source),
    kind: memberOrDefault(raw.kind, WORKBENCH_RANGE_KINDS, startBp === endBp ? "cursor" : "range"),
  };
  if (label !== null) normalized.label = label;
  if (restrictId !== null) normalized.restrictId = restrictId;
  return normalized;
}

function normalizeWorkbenchTab(raw: unknown, fallback: WorkbenchTab): WorkbenchTab {
  if (raw === "linear-map") return "sequence";
  if (raw === "plasmid-map") return "map";
  return memberOrDefault(raw, WORKBENCH_TABS, fallback);
}

function normalizeMapProjection(
  raw: unknown,
  legacyActiveTab: unknown,
  fallback: WorkbenchMapProjection,
): WorkbenchMapProjection {
  if (legacyActiveTab === "plasmid-map") return "circular";
  return memberOrDefault(raw, WORKBENCH_MAP_PROJECTIONS, fallback);
}

function normalizeSelectionSource(raw: unknown): WorkbenchSelectionSource {
  if (raw === "linear") return "sequence";
  if (raw === "circular") return "map-circular";
  return memberOrDefault(raw, WORKBENCH_SELECTION_SOURCES, "sequence");
}

function rangeStrandFromFeatureStrand(strand: Strand): WorkbenchRangeStrand {
  if (strand === 1) return "+";
  if (strand === -1) return "-";
  return "both";
}

function normalizeViewport(raw: unknown, defaults: WorkbenchViewportState): WorkbenchViewportState {
  if (!isRecord(raw)) return { ...defaults };
  const linearWrapMode = raw.linearWrapMode === "manual" ? "manual" : "auto";
  const rawLinearWrap = clampNumber(raw.linearWrapBp, 20, 180, defaults.linearWrapBp);
  return {
    linearStartBp: normalizePositiveInteger(raw.linearStartBp),
    linearStartOffsetPx: normalizePositiveInteger(raw.linearStartBp) === null
      ? 0
      : Math.max(0, finiteNumberOrDefault(raw.linearStartOffsetPx, 0)),
    linearEndBp: normalizePositiveInteger(raw.linearEndBp),
    zoom: clampNumber(raw.zoom, 0.1, 64, defaults.zoom),
    linearMapZoom: clampNumber(raw.linearMapZoom, 1, 8, defaults.linearMapZoom),
    linearMapCenterBp: normalizePositiveInteger(raw.linearMapCenterBp),
    linearWrapMode,
    // Manual mode must correspond to a choice the native select can display.
    // Auto-fit keeps its continuously resolved 10 bp values (20..180).
    linearWrapBp: linearWrapMode === "manual"
      ? nearestLinearWrapPreset(rawLinearWrap)
      : rawLinearWrap,
    circularZoom: clampNumber(
      raw.circularZoom,
      INTERACTIVE_MAP_SCALE_MIN,
      INTERACTIVE_MAP_SCALE_MAX,
      defaults.circularZoom,
    ),
    panX: finiteNumberOrDefault(raw.panX, defaults.panX),
    panY: finiteNumberOrDefault(raw.panY, defaults.panY),
    circularRotationDeg: normalizeDegrees(raw.circularRotationDeg, defaults.circularRotationDeg),
  };
}

function nearestLinearWrapPreset(value: number): number {
  return WORKBENCH_LINEAR_WRAP_PRESETS.reduce((best, candidate) =>
    Math.abs(candidate - value) < Math.abs(best - value) ? candidate : best,
  );
}

function normalizeStatus(raw: unknown, defaults: WorkbenchStatusMetrics): WorkbenchStatusMetrics {
  if (!isRecord(raw)) return { ...defaults };
  return {
    cursorBp: normalizePositiveInteger(raw.cursorBp),
    selectedBp: normalizeNonNegativeInteger(raw.selectedBp),
    visibleStartBp: normalizePositiveInteger(raw.visibleStartBp),
    visibleEndBp: normalizePositiveInteger(raw.visibleEndBp),
    sequenceLengthBp: normalizePositiveInteger(raw.sequenceLengthBp),
    featureCount: normalizeNonNegativeInteger(raw.featureCount),
    gcPercent: clampNullableNumber(raw.gcPercent, 0, 100),
    message: normalizeNullableString(raw.message),
  };
}

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed === "" || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function memberOrDefault<T extends readonly string[]>(
  raw: unknown,
  allowed: T,
  fallback: T[number],
): T[number] {
  return typeof raw === "string" && (allowed as readonly string[]).includes(raw) ? raw : fallback;
}

function normalizeNullableString(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed;
}

function normalizePositiveInteger(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) return null;
  return Math.floor(raw);
}

function normalizeNonNegativeInteger(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  return Math.floor(raw);
}

function normalizeRangeLength(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) return null;
  return Math.floor(raw);
}

function clampInteger(raw: unknown, min: number, max: number): number {
  const value = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : min;
  return Math.min(max, Math.max(min, value));
}

function clampNullableNumber(raw: unknown, min: number, max: number): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return clampNumber(raw, min, max, raw);
}

function clampNumber(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, raw));
}

function finiteNumberOrDefault(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
}

function normalizeDegrees(raw: unknown, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  const normalized = raw % 360;
  return normalized < 0 ? normalized + 360 : normalized;
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

function getDefaultStorage(): WorkbenchStateStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
