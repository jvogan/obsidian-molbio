import type { VaultPlasmid } from "../vault-utils";

type GibsonVaultSource = Pick<VaultPlasmid, "name" | "path" | "plasmid" | "staleProduct">;

export type GibsonSourceScanState = "loading" | "ready" | "failed";

export type GibsonFragmentSourceState =
  | { kind: "missing"; ready: false; message: string }
  | { kind: "custom-empty"; ready: false; message: string }
  | { kind: "loading"; ready: false; message: string }
  | { kind: "scan-failed"; ready: false; message: string }
  | { kind: "vault-blocked"; ready: false; message: string }
  | { kind: "vault-missing"; ready: false; message: string }
  | {
      kind: "vault-no-sequence";
      ready: false;
      message: string;
      sourceName: string;
      recoveryPath: string;
    }
  | { kind: "ready"; ready: true; message: string };

/** Gibson can only resolve a vault fragment when the record contains bases. */
export function isGibsonVaultSourceReady(
  source: Pick<VaultPlasmid, "plasmid"> | null | undefined,
): boolean {
  return (source?.plasmid.sequence?.length ?? 0) > 0;
}

/** Keep length-only records discoverable while making their limitation explicit. */
export function gibsonVaultSourceOptionLabel(
  source: Pick<VaultPlasmid, "name" | "plasmid"> & Partial<Pick<VaultPlasmid, "path">>,
  includePath = false,
): string {
  const name = includePath && source.path ? `${source.name} — ${source.path}` : source.name;
  return isGibsonVaultSourceReady(source)
    ? name
    : `${name} — no sequence`;
}

/**
 * Canonical coarse preflight for one Gibson fragment row.
 *
 * Vault sources remain selectable when they lack bases so the row can offer a
 * direct Add sequence recovery action. They are never counted as ready and can
 * never enable Preview until the source scan confirms actual sequence data.
 */
export function getGibsonFragmentSourceState(
  sourceValue: string | null | undefined,
  customSequence: string,
  vaultSources: GibsonVaultSource[],
  scanState: GibsonSourceScanState,
  parentPath?: string,
): GibsonFragmentSourceState {
  const source = sourceValue ?? "";
  if (!source) {
    return { kind: "missing", ready: false, message: "Choose a source." };
  }
  if (source === "custom") {
    const parent = parentPath && vaultSources.find(candidate => candidate.path === parentPath);
    const blocker = parent && assemblySourceBlocker(parent);
    if (blocker) return { kind: "vault-blocked", ready: false, message: blocker };
    return customSequence.replace(/\s+/g, "").length > 0
      ? { kind: "ready", ready: true, message: "Custom sequence ready." }
      : { kind: "custom-empty", ready: false, message: "Enter a custom DNA sequence." };
  }
  if (!source.startsWith("vault:")) {
    return { kind: "vault-missing", ready: false, message: "Choose a valid source." };
  }
  if (scanState === "loading") {
    return { kind: "loading", ready: false, message: "Checking source sequence…" };
  }
  if (scanState === "failed") {
    return { kind: "scan-failed", ready: false, message: "Source scan failed. Reopen Gibson to try again." };
  }

  const path = source.slice("vault:".length);
  const vaultSource = vaultSources.find((candidate) => candidate.path === path);
  if (!vaultSource) {
    return { kind: "vault-missing", ready: false, message: "This vault source is no longer available." };
  }
  const blocker = assemblySourceBlocker(vaultSource);
  if (blocker) return { kind: "vault-blocked", ready: false, message: blocker };
  if (!isGibsonVaultSourceReady(vaultSource)) {
    return {
      kind: "vault-no-sequence",
      ready: false,
      message: `“${vaultSource.name}” needs a sequence before assembly.`,
      sourceName: vaultSource.name,
      recoveryPath: vaultSource.path,
    };
  }
  return { kind: "ready", ready: true, message: `${vaultSource.name} is ready.` };
}

/** Both assembly dialogs must refuse sources whose annotations or product are unsafe to reuse. */
export function assemblySourceBlocker(source: Pick<GibsonVaultSource, "plasmid" | "staleProduct">): string | undefined {
  if (source.staleProduct) return "A parent changed. Re-create this product before assembly.";
  if (source.plasmid.multipart) return "This source has joined annotations. Choose another source for assembly.";
}
