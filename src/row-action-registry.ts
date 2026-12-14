import type { App, TFile, WorkspaceLeaf } from "obsidian";

export type MolBioRowSurface = "library" | "notebook-home" | "home";

export interface RowActionContext {
  app: App;
  surface: MolBioRowSurface;
  source: string;
  leaf?: WorkspaceLeaf;
}

export interface RowAction {
  id: string;
  title: string;
  icon?: string;
  surfaces?: MolBioRowSurface[];
  when?(file: TFile, ctx: RowActionContext): boolean;
  run(file: TFile, ctx: RowActionContext): void | Promise<void>;
}

const actions = new Map<string, RowAction>();
const validSurfaces = new Set<MolBioRowSurface>(["library", "notebook-home", "home"]);

export function registerRowAction(action: RowAction): () => void {
  if (!action || typeof action.id !== "string" || !/^[^\s:]+:[^\s:]+$/.test(action.id)) {
    throw new Error("Row action id must use <plugin-id>:<name>.");
  }
  if (actions.has(action.id)) throw new Error(`Row action "${action.id}" is already registered.`);
  if (!action.title || typeof action.run !== "function") throw new Error("Row action needs a title and run function.");
  if (action.surfaces?.some((surface) => !validSurfaces.has(surface))) throw new Error("Row action has an unknown surface.");
  actions.set(action.id, action);
  return () => { if (actions.get(action.id) === action) actions.delete(action.id); };
}

export function rowActionsFor(file: TFile, ctx: RowActionContext): RowAction[] {
  return [...actions.values()].filter((action) => {
    if (action.surfaces && !action.surfaces.includes(ctx.surface)) return false;
    try { return action.when?.(file, ctx) ?? true; }
    catch { return false; }
  });
}
