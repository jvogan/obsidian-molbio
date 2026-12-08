/**
 * Minimal structural contracts keep the open/reveal behavior independently
 * testable without loading Obsidian's runtime in Node.
 */
export interface PersistentPageLeaf {
  setViewState(state: { type: string; active: true }): Promise<void>;
  loadIfDeferred?: () => Promise<void>;
}

export interface PersistentPageWorkspace {
  getLeavesOfType(type: string): PersistentPageLeaf[];
  getLeaf(mode: "tab"): PersistentPageLeaf;
  revealLeaf(leaf: PersistentPageLeaf): void;
  setActiveLeaf(leaf: PersistentPageLeaf, options: { focus: true }): void;
}

const pendingPageOpens = new WeakMap<PersistentPageWorkspace, Map<string, Promise<PersistentPageLeaf>>>();

/**
 * Open one page-scale MolBio surface, or reveal its existing leaf unchanged.
 *
 * The existing-leaf path deliberately does not call setViewState(): rebuilding
 * the view would discard transient search, selection, and scroll state.
 */
export async function activatePersistentPageView(
  workspace: PersistentPageWorkspace,
  viewType: string,
): Promise<PersistentPageLeaf> {
  let opens = pendingPageOpens.get(workspace);
  const pending = opens?.get(viewType);
  if (pending) return pending;

  const existing = workspace.getLeavesOfType(viewType)[0];
  if (existing) return revealPage(workspace, existing);

  if (!opens) {
    opens = new Map();
    pendingPageOpens.set(workspace, opens);
  }
  // Reserve the request before getLeaf or setViewState can trigger callbacks.
  const opening = Promise.resolve().then(() => {
    const restored = workspace.getLeavesOfType(viewType)[0];
    return restored
      ? revealPage(workspace, restored)
      : revealPage(workspace, workspace.getLeaf("tab"), viewType);
  }).finally(() => opens.delete(viewType));
  opens.set(viewType, opening);
  return opening;
}

async function revealPage(
  workspace: PersistentPageWorkspace,
  leaf: PersistentPageLeaf,
  viewType?: string,
): Promise<PersistentPageLeaf> {
  await leaf.loadIfDeferred?.();
  if (viewType !== undefined) {
    await leaf.setViewState({ type: viewType, active: true });
  }
  workspace.revealLeaf(leaf);
  workspace.setActiveLeaf(leaf, { focus: true });
  return leaf;
}
