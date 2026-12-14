import type { App, TFile, WorkspaceLeaf } from "obsidian";

export interface ScopedViewTarget {
  leaf?: WorkspaceLeaf;
  getCurrentFile?: () => TFile | null;
}

export interface ActivePlasmidScope {
  file?: TFile | null;
  workbench?: ScopedViewTarget | null;
  plasmidView?: ScopedViewTarget | null;
}

const activePlasmidScopeStackByApp = new WeakMap<App, ActivePlasmidScope[]>();

function normalizedMarkdownFile(file: TFile | null | undefined): TFile | null {
  return file && file.extension === "md" ? file : null;
}

export function getScopedActivePlasmidContext(app: App | null | undefined): ActivePlasmidScope | null {
  if (!app) return null;
  const stack = activePlasmidScopeStackByApp.get(app);
  if (!stack || stack.length === 0) return null;
  return stack[stack.length - 1] ?? null;
}

export function getScopedActivePlasmidFile(app: App | null | undefined): TFile | null {
  const scope = getScopedActivePlasmidContext(app);
  if (!scope) return null;
  if (scope.file !== undefined) {
    return normalizedMarkdownFile(scope.file);
  }
  const wbFile = normalizedMarkdownFile(scope.workbench?.getCurrentFile?.());
  if (wbFile) return wbFile;
  return normalizedMarkdownFile(scope.plasmidView?.getCurrentFile?.());
}

export function captureActivePlasmidScope(app: App | null | undefined): ActivePlasmidScope | null {
  const scope = getScopedActivePlasmidContext(app);
  if (!scope) return null;
  return { ...scope };
}

export function withActivePlasmidScope<T>(
  app: App | null | undefined,
  scope: ActivePlasmidScope | null | undefined,
  fn: () => T,
): T {
  if (!app || !scope) return fn();
  let stack = activePlasmidScopeStackByApp.get(app);
  if (!stack) {
    stack = [];
    activePlasmidScopeStackByApp.set(app, stack);
  }
  stack.push(scope);
  try {
    return fn();
  } finally {
    stack.pop();
    if (stack.length === 0) {
      activePlasmidScopeStackByApp.delete(app);
    }
  }
}
