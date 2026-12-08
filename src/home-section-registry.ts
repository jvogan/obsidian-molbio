import type { App } from "obsidian";

export interface HomeSectionContext {
  app: App;
  refresh(): void;
}

export interface HomeSectionEntry {
  id: string;
  title: string;
  render(containerEl: HTMLElement, ctx: HomeSectionContext): void | (() => void) | Promise<void | (() => void)>;
}

export const BUILT_IN_HOME_SECTIONS = [
  { id: "projects", title: "Projects" },
  { id: "continue", title: "Continue" },
  { id: "start-new-work", title: "Start new work" },
  { id: "browse-libraries", title: "Browse libraries" },
] as const;
export const BUILT_IN_HOME_SECTION_IDS = BUILT_IN_HOME_SECTIONS.map((section) => section.id);

const extensions = new Map<string, HomeSectionEntry>();
const listeners = new Set<() => void>();

export function homeSections(builtIns: readonly HomeSectionEntry[]): HomeSectionEntry[] {
  return [...builtIns, ...extensions.values()];
}

export function extensionHomeSections(): Array<{ id: string; title: string }> {
  return [...extensions.values()].map(({ id, title }) => ({ id, title }));
}

export function onHomeSectionsChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function registerHomeSection(entry: HomeSectionEntry): () => void {
  if (entry && BUILT_IN_HOME_SECTION_IDS.some((id) => id === entry.id)) {
    throw new Error(`Home section "${entry.id}" is reserved for MolBio.`);
  }
  if (!entry || typeof entry.id !== "string" || !/^[^\s:]+:[^\s:]+$/.test(entry.id)) {
    throw new Error("Home section id must use <plugin-id>:<name>.");
  }
  if (extensions.has(entry.id)) {
    throw new Error(`Home section "${entry.id}" is already registered.`);
  }
  if (!entry.title || typeof entry.render !== "function") {
    throw new Error("Home section needs a title and render function.");
  }
  extensions.set(entry.id, entry);
  for (const listener of listeners) listener();
  return () => {
    if (extensions.get(entry.id) !== entry) return;
    extensions.delete(entry.id);
    for (const listener of listeners) listener();
  };
}
