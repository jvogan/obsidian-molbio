import type { VaultPlasmid } from "../vault-utils";

type LigationSource = Pick<VaultPlasmid, "name" | "plasmid">;

/** Seed untouched wizard fields from the PCR product without replacing a user's choices. */
export function seedPcrProductLigationDraft(
  draft: { insertPlasmidPath: string; insertEnzymes: string[]; backboneEnzymes: string[] },
  path: string,
  endEnzymes: string[],
): void {
  if (!draft.insertPlasmidPath) draft.insertPlasmidPath = path;
  if (draft.insertEnzymes.length === 0) draft.insertEnzymes = [...endEnzymes];
  if (draft.backboneEnzymes.length === 0) draft.backboneEnzymes = [...endEnzymes];
}


export interface LigationDigestReadiness {
  enabled: boolean;
  reason: string;
}

/** A restriction-digest source is usable only when it has actual bases. */
export function isLigationSourceEligible(
  source: Pick<VaultPlasmid, "plasmid"> | null | undefined,
): boolean {
  return (source?.plasmid.sequence?.length ?? 0) > 0;
}

/** Keep ineligible vault records visible without presenting them as runnable. */
export function ligationSourceOptionLabel(
  source: LigationSource & { path?: string },
  includePath = false,
): string {
  const name = includePath && source.path ? `${source.name} — ${source.path}` : source.name;
  return isLigationSourceEligible(source)
    ? name
    : `${name} — no sequence`;
}

/** Canonical Digest-button gate shared by both backbone and insert steps. */
export function ligationDigestReadiness(
  selectedSource: Pick<VaultPlasmid, "plasmid"> | null | undefined,
  selectedEnzymeCount: number,
  eligibleSourceCount: number,
  selectedCutSiteCount: number,
): LigationDigestReadiness {
  if (eligibleSourceCount === 0) {
    return {
      enabled: false,
      reason: "No plasmids with sequence are available for digestion.",
    };
  }
  if (!selectedSource) {
    return {
      enabled: false,
      reason: "Select a plasmid to enable Digest.",
    };
  }
  if (!isLigationSourceEligible(selectedSource)) {
    return {
      enabled: false,
      reason: "The selected plasmid has no sequence and cannot be digested.",
    };
  }
  if (selectedEnzymeCount === 0) {
    return {
      enabled: false,
      reason: "Select at least one enzyme to enable Digest.",
    };
  }
  if (selectedCutSiteCount === 0) {
    return {
      enabled: false,
      reason: selectedEnzymeCount === 1
        ? "The selected enzyme does not cut this plasmid."
        : "The selected enzymes do not cut this plasmid.",
    };
  }
  return { enabled: true, reason: "" };
}

export interface GuardedLigationSourceScan<T> {
  load: () => Promise<T>;
  isCurrent: () => boolean;
  onSuccess: (value: T) => void;
  onError: (error: unknown) => void;
}

/**
 * Settle one source scan only while its modal/revision is still current.
 * Retrying starts a new revision at the caller; closing invalidates the guard,
 * so late resolutions never rebuild or focus a disposed modal.
 */
export async function settleGuardedLigationSourceScan<T>(
  scan: GuardedLigationSourceScan<T>,
): Promise<void> {
  try {
    const value = await scan.load();
    if (scan.isCurrent()) scan.onSuccess(value);
  } catch (error) {
    if (scan.isCurrent()) scan.onError(error);
  }
}
