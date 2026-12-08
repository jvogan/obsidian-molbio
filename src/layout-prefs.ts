export interface LayoutPrefs {
  order: string[];
  hidden: string[];
}

export const LAYOUT_PREFS_CHANGED_EVENT = "molbio-layout-prefs-changed";

export const NOTEBOOK_TAB_LAYOUT = [
  { id: "start", label: "All" },
  { id: "plasmids", label: "Plasmids" },
  { id: "proteins", label: "Proteins" },
  { id: "primers", label: "Primers" },
  { id: "projects", label: "Projects" },
  { id: "research", label: "Research" },
  { id: "reports", label: "Reports" },
  { id: "imports", label: "Imports" },
  { id: "review", label: "Review" },
  { id: "library", label: "Library" },
  { id: "modules", label: "Customize" },
  { id: "operations", label: "Run" },
  { id: "provenance", label: "History" },
  { id: "recent", label: "Recent" },
] as const;

export const WORKBENCH_TAB_LAYOUT = [
  { id: "sequence", label: "Sequence" },
  { id: "map", label: "Map" },
  { id: "features", label: "Features" },
  { id: "cloning", label: "Cloning" },
  { id: "description", label: "Description" },
  { id: "metadata", label: "Metadata" },
  { id: "relevant-items", label: "Relations" },
  { id: "sanger-msa", label: "Sanger/MSA" },
] as const;

export function applyLayoutPrefs<T extends string>(defaults: readonly T[], prefs: LayoutPrefs | undefined): T[] {
  const valid = new Set<string>(defaults);
  const hidden = new Set(prefs?.hidden ?? []);
  const ordered: T[] = [];
  const seen = new Set<string>();
  for (const id of prefs?.order ?? []) {
    if (valid.has(id) && !seen.has(id)) {
      ordered.push(id as T);
      seen.add(id);
    }
  }
  for (const id of defaults) {
    if (!seen.has(id)) ordered.push(id);
  }
  const visible = ordered.filter((id) => !hidden.has(id));
  return visible.length > 0 ? visible : [...defaults];
}

/** Keep a selected item available when preferences hide it. */
export function applyLayoutPrefsWithActive<T extends string>(
  defaults: readonly T[],
  prefs: LayoutPrefs | undefined,
  activeId: T,
): { ordered: T[]; visible: T[] } {
  const ordered = applyLayoutPrefs(defaults, { order: prefs?.order ?? [], hidden: [] });
  const visible = new Set(applyLayoutPrefs(defaults, prefs));
  visible.add(activeId);
  return { ordered, visible: ordered.filter((id) => visible.has(id)) };
}

/** Reorder listed ids while leaving temporarily unavailable ids in their saved slots. */
export function mergeLayoutOrder(saved: readonly string[], listedOrder: readonly string[]): string[] {
  const listed = new Set(listedOrder);
  const merged: string[] = [];
  let next = 0;
  for (const id of saved) {
    if (!listed.has(id)) merged.push(id);
    else if (next < listedOrder.length) merged.push(listedOrder[next++]);
  }
  return [...merged, ...listedOrder.slice(next)];
}
