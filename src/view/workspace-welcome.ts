import { openHomeView, resolveHomeWorkflowPlasmid, runHomePlasmidWorkflow, type MolBioHomeHost } from "./home-view";
import { countIndexedMolBioNotes, getOrCreateVaultNoteIndex } from "../vault-note-index";
import { WelcomeModal, type WelcomeModalOptions } from "./welcome-modal";

/**
 * Prepare and open Welcome. `canOpen`, when given, is asked after the vault
 * reads and just before Welcome opens; the result is false when it said no.
 */
export async function openWorkspaceWelcome(
  host: MolBioHomeHost,
  { canOpen, ...options }: Omit<WelcomeModalOptions, "vaultPlasmidCount" | "vaultNoteCount" | "workflowPlasmid" | "onRunWorkflow" | "onDismiss">
    & { canOpen?: () => boolean },
): Promise<boolean> {
  const { app, onComplete } = options;
  const index = getOrCreateVaultNoteIndex(app, host);
  await index.settle();
  const counts = countIndexedMolBioNotes(index.query({ excludeShareExports: true }));
  const target = counts.plasmids > 0 ? await resolveHomeWorkflowPlasmid(app, host) : null;
  if (canOpen && !canOpen()) return false;
  new WelcomeModal({
    ...options,
    vaultPlasmidCount: counts.plasmids,
    vaultNoteCount: counts.total,
    workflowPlasmid: target ? { name: target.name } : undefined,
    onRunWorkflow: target
      ? (commandId, label) => { void runHomePlasmidWorkflow(app, host, target.file, commandId, label); }
      : undefined,
    onDismiss: onComplete ? () => {
      const leaf = app.workspace.getMostRecentLeaf();
      if (!leaf || leaf.getViewState().type === "empty") void openHomeView(app.workspace, leaf ?? undefined);
    } : undefined,
  }).open();
  return true;
}
