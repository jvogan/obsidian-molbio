import type { App } from "obsidian";

export const AGENT_RUNS_VIEW = "molbio-agent-runs";
/** Small navigation entrypoint so Activity does not import the run executor/view. */
export async function openAgentRuns(app: App, runId?: string): Promise<void> {
  const leaf = app.workspace.getLeavesOfType(AGENT_RUNS_VIEW)[0] ?? app.workspace.getLeaf("tab");
  await leaf.setViewState({ type: AGENT_RUNS_VIEW, active: true, state: { runId } });
  await app.workspace.revealLeaf(leaf);
}
