import type { App, TFile } from "obsidian";
import type { LinearMapExportSource, MapPrimerExportSource } from "./export-map";
import {
  MolecularWorkbenchView,
  type WorkbenchAgentSelectionContext,
} from "./molecular-workbench-view";
import {
  getScopedActivePlasmidContext,
  getScopedActivePlasmidFile,
} from "./active-plasmid-scope";
import { workbenchLeavesByRecency } from "./molecular-workbench-navigation";

/**
 * Resolve the plasmid-bearing markdown file the user is currently working with.
 *
 * Reading `app.workspace.getActiveFile()` directly silently breaks inside
 * the Molecular Workbench leaf: the workbench
 * is a fileless `ItemView`, so `getActiveFile()` returns null when it is
 * focused — which is exactly where the workbench's own Cloning / Features
 * surfaces dispatch commands AND where the Gibson / PCR / Gateway modals are
 * opened from. The result was dead commands (fixed in main.ts) and modals that
 * opened but failed to prefill the focused plasmid.
 *
 * This resolver returns the active Molecular Workbench file when the workbench
 * owns focus, otherwise the active markdown file, otherwise a visible
 * Molecular Workbench fallback. That ordering matters because Obsidian can keep
 * reporting the previously active markdown note while a fileless Workbench leaf
 * is active; Workbench action buttons must operate on the plasmid the user is
 * looking at, not a stale note behind it. Shared by the plugin (main.ts) and
 * the assembly modals so there is a single source of truth.
 */
export function resolveActivePlasmidFile(app: App): TFile | null {
  const scoped = getScopedActivePlasmidContext(app);
  const scopedFile = scoped ? getScopedActivePlasmidFile(app) : null;
  if (scoped) {
    if (scopedFile) return scopedFile;
    if (scoped.file === null || scoped.workbench || scoped.plasmidView) return null;
  }

  const activeWorkbench = app.workspace.getActiveViewOfType(MolecularWorkbenchView);
  const activeWorkbenchFile = activeWorkbench?.getCurrentFile() ?? null;
  if (activeWorkbenchFile && activeWorkbenchFile.extension === "md") return activeWorkbenchFile;

  const active = app.workspace.getActiveFile();
  if (active && active.extension === "md") return active;

  const workbench = resolveRelevantMolecularWorkbench(app);
  const workbenchFile = workbench?.getCurrentFile() ?? null;
  return workbenchFile && workbenchFile.extension === "md" ? workbenchFile : null;
}

export function resolveActiveWorkbenchSelectionContext(app: App): WorkbenchAgentSelectionContext | null {
  const file = resolveActivePlasmidFile(app);
  const workbench = resolveRelevantMolecularWorkbench(app, file?.path ?? null);
  const selection = workbench?.getAgentSelectionContext() ?? null;
  if (!selection) return null;
  return file?.path && selection.filePath !== file.path ? null : selection;
}

export function resolveActiveWorkbenchSelectionExportContext(
  app: App,
): ReturnType<MolecularWorkbenchView["getSelectionExportContext"]> {
  const scoped = getScopedActivePlasmidContext(app);
  if (scoped) {
    if (scoped.workbench instanceof MolecularWorkbenchView) {
      if (scoped.file === null) return null;
      const selection = scoped.workbench.getSelectionExportContext() ?? null;
      if (!selection) return null;
      if (scoped.file?.path && selection.sourcePath !== scoped.file.path) return null;
      return selection;
    }
    if (scoped.file === null || scoped.plasmidView || scoped.workbench !== undefined) {
      return null;
    }
  }

  const activeWorkbench = app.workspace.getActiveViewOfType(MolecularWorkbenchView);
  const selection = activeWorkbench?.getSelectionExportContext() ?? null;
  if (!selection) return null;
  if (scoped?.file?.path && selection.sourcePath !== scoped.file.path) return null;
  return selection;
}

export function resolveActiveWorkbenchDigestPreselectedEnzymes(app: App, file?: TFile | null): string[] {
  const workbench = resolveRelevantMolecularWorkbench(app, file?.path ?? null);
  return workbench?.getDigestPreselectedEnzymes(file?.path ?? null) ?? [];
}

export function resolveActiveWorkbenchDigestPreselectedRestrictId(app: App, file?: TFile | null): string | undefined {
  const workbench = resolveRelevantMolecularWorkbench(app, file?.path ?? null);
  return workbench?.getDigestPreselectedRestrictId(file?.path ?? null);
}

/** Capture the initiating map's projection; inactive leaves cannot supply it. */
export function resolveActiveWorkbenchLinearMapExport(app: App, file?: TFile | null): LinearMapExportSource | null {
  const scoped = getScopedActivePlasmidContext(app)?.workbench;
  const workbench = scoped instanceof MolecularWorkbenchView
    ? scoped
    : app.workspace.getActiveViewOfType(MolecularWorkbenchView);
  if (!workbenchMatchesFile(workbench, file?.path ?? null)) return null;
  return workbench?.getLinearMapExportSource(file?.path ?? null) ?? null;
}

/** Use only the initiating map, never a hidden tab's library sites or toggle. */
export function resolveActiveWorkbenchMapPrimerExport(app: App, file?: TFile | null): MapPrimerExportSource | null {
  const scoped = getScopedActivePlasmidContext(app)?.workbench;
  const workbench = scoped instanceof MolecularWorkbenchView
    ? scoped
    : app.workspace.getActiveViewOfType(MolecularWorkbenchView);
  if (!workbenchMatchesFile(workbench, file?.path ?? null)) return null;
  return workbench?.getMapPrimerExportSource(file?.path ?? null) ?? null;
}

export function resolveActiveWorkbenchDigestPreselectedEnzymeSetName(app: App, file?: TFile | null): string | undefined {
  const workbench = resolveRelevantMolecularWorkbench(app, file?.path ?? null);
  return workbench?.getDigestPreselectedEnzymeSetName(file?.path ?? null);
}

function resolveRelevantMolecularWorkbench(app: App, filePath?: string | null): MolecularWorkbenchView | null {
  const scoped = getScopedActivePlasmidContext(app)?.workbench;
  if (scoped instanceof MolecularWorkbenchView && workbenchMatchesFile(scoped, filePath)) {
    return scoped;
  }

  const activeWorkbench = app.workspace.getActiveViewOfType(MolecularWorkbenchView);
  if (workbenchMatchesFile(activeWorkbench, filePath)) return activeWorkbench;

  // Several Workbench tabs can be open: prefer the most recently active one.
  for (const leaf of workbenchLeavesByRecency(app)) {
    const view = leaf.view;
    if (view instanceof MolecularWorkbenchView && workbenchMatchesFile(view, filePath)) {
      return view;
    }
  }

  return filePath ? null : activeWorkbench ?? null;
}

function workbenchMatchesFile(workbench: MolecularWorkbenchView | null | undefined, filePath?: string | null): workbench is MolecularWorkbenchView {
  if (!workbench) return false;
  if (!filePath) return true;
  return workbench.getCurrentFile()?.path === filePath;
}
