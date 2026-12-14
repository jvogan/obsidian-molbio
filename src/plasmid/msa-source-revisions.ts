import type { TFile, Vault } from "obsidian";
import { extractPlasmidBlockBody } from "./feature-yaml";
import { parsePlasmidBlock } from "./parse";
import type { Plasmid } from "./types";
import { computeVaultBinaryRevision, computeVaultRevision, isVaultRevision, type VaultRevision } from "../vault-revision";

/** Exact source revision used by an alignment. */
export interface MsaSourceRevision {
  path: string;
  revision: VaultRevision;
  binary?: true;
  /** Biology selected for this run; absent on older saved reports. */
  inputRevision?: VaultRevision;
  range?: { start: number; end: number };
}

export function msaSourceInputRevision(
  plasmid: Pick<Plasmid, "sequence" | "topology">,
  range?: { start: number; end: number },
): VaultRevision {
  return computeVaultRevision(JSON.stringify([
    (plasmid.sequence ?? "").replace(/\s/g, "").toUpperCase(),
    plasmid.topology,
    range ? [range.start, range.end] : null,
  ]));
}

/** Legacy detached alignments have no source claims. Saved claims fail closed. */
export async function msaSourceRevisionWarnings(
  vault: Pick<Vault, "getAbstractFileByPath" | "read" | "readBinary">,
  sources: unknown,
): Promise<string[]> {
  if (sources === undefined) return [];
  if (!Array.isArray(sources)) return ["Source revisions are invalid; reopen the alignment dialog and select the sources again."];
  const warnings: string[] = [];
  for (const source of sources) {
    if (!source || typeof source.path !== "string" || !isVaultRevision(source.revision)) {
      warnings.push("A source revision is missing; reopen the alignment dialog and select the source again.");
      continue;
    }
    const file = vault.getAbstractFileByPath(source.path);
    if (!file || "children" in file) {
      warnings.push(`${source.path} is unavailable; reopen the alignment dialog and select the source again.`);
      continue;
    }
    const { mtime, size } = (file as TFile).stat ?? {};
    const changed = `${source.path} changed after selection; reopen the alignment dialog and select the source again.`;
    try {
      const content = source.binary === true ? await vault.readBinary(file as TFile) : await vault.read(file as TFile);
      if (source.binary === true && (vault.getAbstractFileByPath(source.path) !== file || file.path !== source.path
        || (file as TFile).stat?.mtime !== mtime || (file as TFile).stat?.size !== size)) {
        warnings.push(changed);
        continue;
      }
      const revision = typeof content === "string" ? computeVaultRevision(content) : computeVaultBinaryRevision(content);
      if (revision !== source.revision) {
        let unchanged = false;
        if (typeof content === "string" && isVaultRevision(source.inputRevision)) {
          try {
            const parsed = parsePlasmidBlock(extractPlasmidBlockBody(content));
            unchanged = parsed.ok && msaSourceInputRevision(parsed.plasmid, source.range) === source.inputRevision;
          } catch { /* An unreadable plasmid cannot establish unchanged inputs. */ }
        }
        if (unchanged) source.revision = revision;
        else warnings.push(changed);
      }
    } catch {
      warnings.push(`${source.path} could not be read; reopen the alignment dialog and select the source again.`);
    }
  }
  return warnings;
}

export async function assertMsaSourceRevisions(
  vault: Pick<Vault, "getAbstractFileByPath" | "read" | "readBinary">,
  sources: unknown,
): Promise<void> {
  const warnings = await msaSourceRevisionWarnings(vault, sources);
  if (warnings.length) throw new Error(warnings.join(" "));
}
