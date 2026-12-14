export interface RestoredHubState<TTab extends string = string> {
  /** Active tab id at the moment "Open in new modal" was clicked. */
  activeTab: TTab;
  /** Vault-relative path of the scoped note. Empty when no target. */
  targetPath: string;
  /** molbio-kind of the scoped note, when known. */
  activeNoteKind: string;
  /** Timestamp the snapshot was written (epoch ms). */
  capturedAt: number;
}

const HUB_STATE_HANDOFF_TTL_MS = 5_000;

let lastHubState: RestoredHubState | null = null;

export function stashHubState<TTab extends string>(snapshot: RestoredHubState<TTab>): void {
  lastHubState = { ...snapshot, capturedAt: Date.now() };
}

export function consumeLastHubState(): RestoredHubState | null {
  const snap = lastHubState;
  lastHubState = null;
  if (!snap) return null;
  if (Date.now() - snap.capturedAt > HUB_STATE_HANDOFF_TTL_MS) return null;
  return snap;
}
