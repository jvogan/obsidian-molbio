/**
 * Persist manual Sanger-read placement/orientation back into the exact
 * `molbio-sanger-msa` codeblock that owns the rendered viewer.
 *
 * The rewrite is deliberately surgical: existing layout entries keep their
 * `showTrace`, `collapsed`, and `hidden` fields, while `manualOffset` and the
 * explicit `strand` override are inserted, replaced, or removed.
 * `app.vault.process()` applies the rewrite
 * against the latest file contents so an editor/agent write cannot be
 * overwritten by a stale read-modify-write cycle.
 */

import { App, TFile } from "obsidian";
import { assertSangerSourceRevisions, assertSangerSourceRevisionStats } from "./sanger-source-revisions";
import { parseSangerMSAYaml, type SangerRead, type SangerReadTrimSpec, type SangerTemplate } from "../../plasmid/sanger-msa";
import { resolveSangerMsaReadIdentities } from "../../plasmid/sanger-msa-read-identity";
import { computeVaultRevision, isVaultRevision, type VaultRevision } from "../../vault-revision";
import {
  assertSangerMsaReviewUnchanged,
  bindSangerMsaReference,
  rewriteSangerMsaYaml,
  locateSangerMsaFence,
  stableSangerMsaBlockIdentity,
  validateSangerMsaBlock,
} from "./persist-block-identity";

export interface ManualOffsetEntry {
  id: string;
  /** Old unambiguous name/basename key supplied by the document loader. */
  legacyId?: string;
  manualOffset: number | null;
  /** null/undefined returns the read to automatic orientation. */
  strand?: 1 | -1 | null;
  /** null/undefined restores the untrimmed called-base sequence. */
  trim?: SangerReadTrimSpec | null;
}

interface SectionInfo {
  lineStart: number;
  lineEnd: number;
}

export interface SangerMsaLayoutWriteReceipt {
  sourcePath: string;
  sourceRevision: VaultRevision;
  blockBody: string;
  lineStart: number;
  lineEnd: number;
  /** Restore this exact write while no later edit has changed the note. */
  undo?: () => Promise<void>;
}

function normalizedEntries(entries: ManualOffsetEntry[]): ManualOffsetEntry[] {
  const byId = new Map<string, Omit<ManualOffsetEntry, "id">>();
  for (const entry of entries) {
    const id = entry.id.trim();
    if (!id) continue;
    const offset = entry.manualOffset;
    byId.set(id, {
      manualOffset: typeof offset === "number" && Number.isInteger(offset) && offset >= 1
        ? offset
        : null,
      strand: entry.strand === 1 || entry.strand === -1 ? entry.strand : null,
      trim: normalizeTrim(entry.trim),
      legacyId: entry.legacyId?.trim() || undefined,
    });
  }
  return [...byId].map(([id, entry]) => ({ id, ...entry }));
}

function normalizeTrim(value: SangerReadTrimSpec | null | undefined): SangerReadTrimSpec | null {
  if (!value) return null;
  const { offset5p, offset3p, phredMin, sourceRevision, sequenceRevision, sourceLength } = value;
  if (
    !Number.isSafeInteger(offset5p) || offset5p < 0
    || !Number.isSafeInteger(offset3p) || offset3p < 0
    || !Number.isSafeInteger(phredMin) || phredMin < 0 || phredMin > 40
    || !isVaultRevision(sourceRevision) || !isVaultRevision(sequenceRevision)
    || !Number.isSafeInteger(sourceLength) || sourceLength < 1
  ) return null;
  return offset5p === 0 && offset3p === 0
    ? null
    : { offset5p, offset3p, phredMin, sourceRevision, sequenceRevision, sourceLength };
}

function findBodyRange(
  lines: string[],
  sectionInfo: SectionInfo,
): { bodyStart: number; bodyEnd: number } {
  const target = locateSangerMsaFence(lines, sectionInfo);
  if (!target) {
    throw new Error("Sanger MSA layout changed before offsets could be saved; reopen the note and retry.");
  }
  return target;
}

/** Rewrite only active root placement/orientation/trim fields, regardless of YAML style. */
export function rewriteManualOffsetsInSource(
  source: string,
  sectionInfo: SectionInfo,
  rawEntries: ManualOffsetEntry[],
): string {
  findBodyRange(source.split("\n"), sectionInfo);
  const entries = normalizedEntries(rawEntries);
  // Lookups use unvalidated YAML keys. Only a matching string ID selects an entry.
  const desired: ReadonlyMap<unknown, ManualOffsetEntry> = new Map(entries.map((entry) => [entry.id, entry]));
  const legacy = new Map<unknown, ManualOffsetEntry>();
  for (const entry of entries) {
    if (!entry.legacyId || entry.legacyId === entry.id) continue;
    if (desired.has(entry.legacyId) || legacy.has(entry.legacyId)) {
      throw new Error("Saved read names are ambiguous. Reload the alignment before saving placement.");
    }
    legacy.set(entry.legacyId, entry);
  }
  return rewriteSangerMsaYaml(source, sectionInfo, (value) => {
    const active = entries.some((entry) => entry.manualOffset !== null || entry.strand != null || entry.trim != null);
    if (value.layout == null) {
      if (!active) return;
      value.layout = [];
    }
    if (!Array.isArray(value.layout)) throw new Error("Read placement needs a layout list; fix layout and retry.");
    const layout: Array<Record<string, unknown>> = value.layout;
    const matched = new Set<string>();
    const removed = new Set<Record<string, unknown>>();
    for (const item of layout) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error("Read placement needs mapping entries in layout; fix layout and retry.");
      }
      const entry = desired.get(item.id) ?? legacy.get(item.id);
      if (!entry) continue;
      if (item.id !== entry.id) {
        const current = layout.find((candidate) => candidate.id === entry.id);
        if (current) {
          // Preserve all scientist-owned metadata when retiring a legacy row.
          for (const [key, field] of Object.entries(item)) {
            if (!["id", "manualOffset", "strand", "trim"].includes(key) && !Object.hasOwn(current, key)) current[key] = field;
          }
          removed.add(item);
          continue;
        }
        item.id = entry.id;
      }
      if (matched.has(entry.id)) throw new Error("Saved read IDs are repeated; make layout IDs unique and retry.");
      matched.add(entry.id);
      if (entry.manualOffset === null) delete item.manualOffset;
      else item.manualOffset = entry.manualOffset;
      if (entry.strand == null) delete item.strand;
      else item.strand = entry.strand;
      if (entry.trim == null) delete item.trim;
      else item.trim = { ...entry.trim };
    }
    value.layout = layout.filter((item) => !removed.has(item));
    for (const entry of entries) {
      if (matched.has(entry.id) || (entry.manualOffset === null && entry.strand == null && entry.trim == null)) continue;
      (value.layout as unknown[]).push({
        id: entry.id,
        ...(entry.manualOffset !== null ? { manualOffset: entry.manualOffset } : {}),
        ...(entry.strand != null ? { strand: entry.strand } : {}),
        ...(entry.trim != null ? { trim: { ...entry.trim } } : {}),
      });
    }
  });
}

export async function persistManualOffsetsToSource(
  app: App,
  sourcePath: string,
  sectionInfo: SectionInfo,
  entries: ManualOffsetEntry[],
  expectedBlockBody: string,
  onPrepared?: (receipt: SangerMsaLayoutWriteReceipt) => void,
  template?: SangerTemplate,
): Promise<SangerMsaLayoutWriteReceipt> {
  const file = app.vault.getAbstractFileByPath(sourcePath);
  if (!(file instanceof TFile)) {
    throw new Error(
      `persistManualOffsetsToSource: source path "${sourcePath}" doesn't resolve to a TFile`,
    );
  }
  const snapshots = template?.sourceRevision ? [template.sourceRevision] : [];
  await assertSangerSourceRevisions(app, snapshots);
  let receipt: SangerMsaLayoutWriteReceipt | undefined;
  await app.vault.process(file, (source) => {
    const lines = source.split("\n");
    const target = locateSangerMsaFence(lines, sectionInfo);
    if (!target) return source;
    const liveBlockBody = lines.slice(target.bodyStart, target.bodyEnd + 1).join("\n") + "\n";
    if (
      stableSangerMsaBlockIdentity(liveBlockBody) !==
      stableSangerMsaBlockIdentity(expectedBlockBody)
    ) {
      return source;
    }
    assertSangerSourceRevisionStats(app, snapshots);
    assertSangerMsaReviewUnchanged(liveBlockBody, expectedBlockBody, "layout");
    const bound = bindSangerMsaReference(source, sectionInfo, template);
    const boundSection = { ...sectionInfo, lineEnd: sectionInfo.lineEnd + bound.split("\n").length - lines.length };
    const updated = rewriteManualOffsetsInSource(bound, boundSection, entries);
    const updatedLines = updated.split("\n");
    const bodyEnd = target.bodyEnd + updatedLines.length - lines.length;
    receipt = {
      sourcePath,
      sourceRevision: computeVaultRevision(updated),
      blockBody: updatedLines.slice(target.bodyStart, bodyEnd + 1).join("\n") + "\n",
      lineStart: target.bodyStart - 1,
      lineEnd: bodyEnd + 1,
      undo: async () => {
        if (app.vault.getAbstractFileByPath(sourcePath) !== file) throw new Error("The review moved or was deleted. Reopen it before undoing.");
        await app.vault.process(file, current => {
          if (current !== updated) throw new Error("The review changed after this trim. Undo the newer edit first.");
          return source;
        });
      },
    };
    validateSangerMsaBlock(receipt.blockBody);
    // Obsidian may begin remounting from its modify event before process()
    // resolves. The caller confirms this tentative receipt only on success.
    onPrepared?.(receipt);
    return updated;
  });
  if (!receipt) {
    throw new Error(
      "The Sanger MSA codeblock moved or changed before read offsets could be saved; reopen the note and retry.",
    );
  }
  return receipt;
}

/** Duplicate one resolved read in its owning block, retaining placement and trims. */
export async function duplicateSangerReadToSource(
  app: App,
  sourcePath: string,
  sectionInfo: SectionInfo,
  expectedBlockBody: string,
  read: SangerRead,
): Promise<void> {
  const file = app.vault.getAbstractFileByPath(sourcePath);
  if (!(file instanceof TFile)) throw new Error("Save the alignment in a note before duplicating a read.");
  await app.vault.process(file, (source) => {
    const lines = source.split("\n");
    const target = findBodyRange(lines, sectionInfo);
    const body = lines.slice(target.bodyStart, target.bodyEnd + 1).join("\n") + "\n";
    if (stableSangerMsaBlockIdentity(body) !== stableSangerMsaBlockIdentity(expectedBlockBody)) {
      throw new Error("The alignment changed. Reload it before duplicating a read.");
    }
    return rewriteSangerMsaYaml(source, sectionInfo, (value) => {
      const parsed = parseSangerMSAYaml(value);
      if (!parsed.ok) throw new Error(parsed.errors.join(" "));
      const { identities } = resolveSangerMsaReadIdentities(parsed.yaml.reads, parsed.yaml.layout);
      const index = identities.findIndex((identity) => identity.id === read.id);
      const reads = value.reads;
      if (index < 0 || !Array.isArray(reads)) throw new Error("The read changed. Reload the alignment and retry.");
      // Pin legacy IDs before adding another occurrence of the same source.
      reads.forEach((item, i) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          throw new Error("Use mapping entries in reads before duplicating a read.");
        }
        item.id = identities[i].id;
      });
      let id = `${read.id}#copy`;
      let suffix = 2;
      while (identities.some((identity) => identity.id === id)) id = `${read.id}#copy${suffix++}`;
      reads.push({ ...reads[index], id, name: `${read.name} copy` });
      if (value.layout == null) value.layout = [];
      if (!Array.isArray(value.layout)) throw new Error("Use a layout list before duplicating a read.");
      for (const identity of identities) {
        if (!identity.legacyLayoutId) continue;
        for (const item of value.layout) {
          if (item && item.id === identity.legacyLayoutId) item.id = identity.id;
        }
      }
      value.layout.push({
        id,
        ...(read.manualOffset !== null ? { manualOffset: read.manualOffset } : {}),
        strand: read.manualStrand ?? read.strand,
        ...read.viewState,
        ...(read.viewState.trim ? { trim: { ...read.viewState.trim } } : {}),
      });
      // Revalidate the read/byte caps after the new occurrence is added.
      const next = parseSangerMSAYaml(value);
      if (!next.ok) throw new Error(next.errors.join(" "));
    });
  });
}
