import type { App, TFile } from "obsidian";
import { applyCloningNoteMetadataUpdates, readCloningNoteMetadata, storedCloningMetadataJsonRange } from "../cloning-note-metadata";
import { canonicalJson } from "../molbio-audit-ledger";
import { isResearchFrontmatterPrivate } from "../notebook-research";
import { plasmidBlockRanges, yamlParseSource } from "../plasmid/feature-yaml";
import { createMolBioId, hasDuplicateFeatureIds } from "../plasmid/identity";
import { parsePlasmidBlock } from "../plasmid/parse";
import type { Plasmid } from "../plasmid/types";
import { isMap, isScalar, parseDocument } from "../plasmid/yaml-browser";
import { StandaloneExportPrivacy, writeWithPrivateOwnership } from "../standalone-export-privacy";
import { localDate } from "../util/local-date";
import { mutateSourceFrontmatter, parseSourceFrontmatter } from "../util/source-frontmatter";
import { CreatedOutputPartialCommitError, deleteUnchangedCreatedOutput } from "../vault-created-output";
import { findUnusedVaultPath, sanitizeVaultSegment } from "../vault-names";
import { computeVaultRevision } from "../vault-revision";
import { vaultPathLockKey, withVaultPathLocks } from "../vault-write-lock";
import { withSequenceFilePrivacy } from "./sequence-file-note";
import { assertOpenEditorsCurrent, openEditorDiffers } from "./workbench-sequence-edit-guard";

function copyPath(app: App, file: TFile, taken?: Set<string>): string {
  const path = file.path;
  if (!/\.md$/i.test(path)) throw new Error("Open a saved Markdown note to make a copy.");
  const folder = path.slice(0, path.lastIndexOf("/") + 1);
  const stem = sanitizeVaultSegment(path.slice(folder.length, -3), "Record");
  return findUnusedVaultPath(app, folder + stem + " copy.md", ".md", candidate => taken?.has(candidate) ?? false);
}

/** Pass this path back when the confirmation names one exact destination. */
export function schemeCopyPath(app: App, file: TFile): string {
  return copyPath(app, file);
}

const stale = () => new Error("The source note changed. Reopen it and review the saved record before copying.");

/** Change only the two identity scalars. Re-serializing the record would
 * discard unrecognized qualifiers and rewrite legacy feature rows. */
function copyBlock(source: string, plasmid: Plasmid, name: string, id: string): string {
  const ranges = [...plasmidBlockRanges(source)];
  if (ranges.length !== 1) throw new Error("Copy requires one saved plasmid block.");
  const range = ranges[0];
  const body = source.slice(range.bodyStart, range.bodyEnd);
  const original = parsePlasmidBlock(body);
  if (plasmid.multipart || (original.ok && original.plasmid.multipart)) {
    throw new Error("Copy is unavailable for records with multipart annotations.");
  }
  if (!original.ok || canonicalJson(original.plasmid) !== canonicalJson(plasmid)) throw stale();
  if (hasDuplicateFeatureIds(plasmid.features)) throw new Error("Resolve duplicate feature IDs before copying.");

  const document = parseDocument(yamlParseSource(body), { stringKeys: true, logLevel: "silent" });
  const root = document.contents;
  if (document.errors.length || !isMap(root) || !root.range) throw new Error("Cannot safely read the saved record.");
  const patches: { start: number; end: number; text: string }[] = [];
  for (const [key, value] of [["name", name], ["id", id]]) {
    if (key === "id" && !root.has(key)) {
      const start = root.range[0] + (root.flow ? 1 : 0);
      const newline = body.includes("\r\n") ? "\r\n" : "\n";
      const indent = body.slice(body.lastIndexOf("\n", start - 1) + 1, start);
      patches.push({ start, end: start, text: "id: " + JSON.stringify(id) + (root.flow ? ", " : newline + indent) });
      continue;
    }
    const node = root.get(key, true);
    if (!isScalar(node) || !node.range || node.anchor || node.type === "BLOCK_LITERAL" || node.type === "BLOCK_FOLDED") {
      throw new Error("The saved record needs a simple " + key + " field before copying.");
    }
    patches.push({ start: node.range[0], end: node.range[1], text: JSON.stringify(value) });
  }
  let next = body;
  for (const { start, end, text } of patches.sort((a, b) => b.start - a.start)) {
    next = next.slice(0, start) + text + next.slice(end);
  }
  const check = parsePlasmidBlock(next);
  if (!check.ok || canonicalJson(check.plasmid) !== canonicalJson({ ...plasmid, id, name })) {
    throw new Error("Could not preserve the saved record exactly.");
  }
  return source.slice(range.start, range.bodyStart) + next + source.slice(range.bodyEnd, range.end);
}

function isMetadataRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function copiedNote(source: string, path: string, plasmid: Plasmid, destination: string, isPrivate: boolean): string {
  const { present, frontmatter } = parseSourceFrontmatter(source);
  if (present && !frontmatter) throw new Error("Repair the source note’s properties before copying.");
  storedCloningMetadataJsonRange(source);
  const metadata = readCloningNoteMetadata(source, frontmatter);
  if (metadata["molbio-stale-product"]) throw stale();
  const name = destination.slice(destination.lastIndexOf("/") + 1, -3);
  const id = createMolBioId();
  const block = copyBlock(source, plasmid, name, id);
  const link = /[[\]#|^\r\n]/.test(path) ? path : "[[" + path.slice(0, -3) + "]]";
  // Only the displayed fields belong on a copy. Run evidence, stock claims
  // and verification belong to the original note.
  const parts = metadata["assembly-parts"];
  const display = Array.isArray(parts) && parts.length ? parts.map((part: unknown) => {
    const out: Record<string, unknown> = {};
    if (!isMetadataRecord(part)) return out;
    if (typeof part.name === "string") out.name = part.name;
    if (typeof part.role === "string") out.role = part.role;
    if (typeof part.length === "number" && Number.isSafeInteger(part.length) && part.length > 0) out.length = part.length;
    if (part.strand === 1 || part.strand === -1) out.strand = part.strand;
    else if (part.sourceStrand === 1 || part.sourceStrand === -1) out.strand = part.sourceStrand;
    if (typeof part.fivePrime === "string" && part.fivePrime.trim()) out.fivePrime = part.fivePrime.trim();
    if (typeof part.threePrime === "string" && part.threePrime.trim()) out.threePrime = part.threePrime.trim();
    if (typeof part.productStart === "number" && Number.isSafeInteger(part.productStart) && part.productStart >= 1) out.productStart = part.productStart;
    if (typeof part.productEnd === "number" && Number.isSafeInteger(part.productEnd) && part.productEnd >= 1) out.productEnd = part.productEnd;
    return out;
  }) : undefined;
  const rawJunctions = metadata["assembly-junctions"];
  const count = display?.length ?? 0;
  const hasItem = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < count;
  const displayJunctions = count >= 2 && Array.isArray(rawJunctions) && rawJunctions.length ? rawJunctions
    .filter(isMetadataRecord)
    .filter(j => hasItem(j.from) && hasItem(j.to))
    .map(j => {
      const out: Record<string, unknown> = {};
      if (Number.isSafeInteger(j.from)) out.from = j.from;
      if (Number.isSafeInteger(j.to)) out.to = j.to;
      if (typeof j.kind === "string") out.kind = j.kind;
      if (typeof j.ok === "boolean") out.ok = j.ok;
      if (typeof j.label === "string") out.label = j.label;
      if (typeof j.reason === "string") out.reason = j.reason;
      if (typeof j.upstreamEnd === "string") out.upstreamEnd = j.upstreamEnd;
      if (typeof j.downstreamEnd === "string") out.downstreamEnd = j.downstreamEnd;
      if (typeof j.overlap === "string") out.overlap = j.overlap;
      if (typeof j.overlapLength === "number" && Number.isFinite(j.overlapLength)) out.overlapLength = j.overlapLength;
      if (typeof j.tm === "number" && Number.isFinite(j.tm)) out.tm = j.tm;
      if (typeof j.enzyme3 === "string") out.enzyme3 = j.enzyme3;
      if (typeof j.enzyme5 === "string") out.enzyme5 = j.enzyme5;
      if (typeof j.type === "string") out.type = j.type;
      if (typeof j.lostSite === "string") out.lostSite = j.lostSite;
      return out;
    }) : undefined;
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const note = ["# " + name, "", block, "", "```sequence", "plasmid: " + JSON.stringify(name),
    'source: "."', "wrap: 60", "complement: true", "```", ""].join(newline);
  return applyCloningNoteMetadataUpdates(note, {
    name, created: localDate(), "molbio-kind": "plasmid", molbio_id: id,
    ...(isPrivate || isResearchFrontmatterPrivate(metadata) ? { private: true } : {}),
    "molbio-derived-from": link, "molbio-parent-notes": [link],
    "molbio-source-revisions": [{ path, revision: computeVaultRevision(source) }],
    "molbio-length": plasmid.length, "molbio-topology": plasmid.topology,
    "molbio-has-sequence": Boolean(plasmid.sequence),
    ...(display ? { "assembly-parts": display } : {}),
    ...(displayJunctions?.length ? { "assembly-junctions": displayJunctions } : {}),
    cssclasses: ["molbio-workbench-note"],
  });
}

/** A rejected create can leave bytes on disk without returning the file that owns them.
 * Do not delete by path or retry an ambiguous write under another name. */
async function createPrivateCopy(app: App, path: string, content: string, check: () => void): Promise<TFile | undefined> {
  const output = { path, content };
  const privacy = new StandaloneExportPrivacy([], true);
  let started = false;
  try {
    return await writeWithPrivateOwnership(app, { privacy, file: output }, output, {
      onContentWrite: () => {
        check();
        started = true;
      },
    });
  } catch (error) {
    if (!started) throw error;
    const collision = error instanceof Error && /\bEEXIST\b|already exists|file exists/i.test(error.message);
    const existing = app.vault.getAbstractFileByPath(path);
    if (collision && existing) {
      // A different note won the name. Only this case can safely pick another name.
      const winner = app.vault.getMarkdownFiles?.().find(file => file === existing);
      const saved = winner && await app.vault.read(winner).catch(() => undefined);
      const id = parseSourceFrontmatter(content).frontmatter?.molbio_id;
      if (saved !== undefined && id && parseSourceFrontmatter(saved).frontmatter?.molbio_id !== id) return;
    }
    if (!existing && await app.vault.adapter?.exists?.(path).catch(() => undefined) === false) throw error;
    throw Object.assign(new CreatedOutputPartialCommitError([path]), { cause: error });
  }
}

/** Copy the reviewed, saved record only. No board state participates in the write. */
export async function copySchemeRecord(
  app: App, file: TFile, source: string, plasmid: Plasmid, expectedPath?: string,
): Promise<TFile> {
  const { vault } = app;
  const path = file.path;
  const current = () => file.path === path && vault.getAbstractFileByPath(path) === file;
  const validate = async () => {
    if (!current()) throw stale();
    const { mtime, size } = file.stat;
    const saved = await vault.read(file);
    if (saved !== source) throw stale();
    const check = () => {
      if (!current() || file.stat.mtime !== mtime || file.stat.size !== size) throw stale();
      assertOpenEditorsCurrent(app, file, source);
    };
    check();
    return check;
  };
  const taken = new Set<string>();
  for (let attempt = 0; attempt < 10; attempt++) {
    const destination = copyPath(app, file, taken);
    if (expectedPath !== undefined && expectedPath !== destination) break;
    const result = await withVaultPathLocks(vault, [vaultPathLockKey(path), vaultPathLockKey(destination)], async () => {
      if (!current()) throw stale();
      if (vault.getAbstractFileByPath(destination)) return;
      return withSequenceFilePrivacy(app, file, source, async (isPrivate, assertPublic) => {
        const body = copiedNote(source, path, plasmid, destination, isPrivate);
        // An interrupted first write must remain private even if a draft prevents cleanup.
        const initial = mutateSourceFrontmatter(body, fm => { fm.private = true; });
        // A synced file can already exist on disk before the vault index sees it.
        if (await vault.adapter?.exists?.(destination)) return;
        const checkSource = await validate();
        if (vault.getAbstractFileByPath(destination)) return;
        const copy = await createPrivateCopy(app, destination, initial, () => {
          checkSource();
          if (!isPrivate) assertPublic();
        });
        if (!copy) return;
        const { mtime, size } = copy.stat;
        const untouched = () => copy.path === destination && vault.getAbstractFileByPath(destination) === copy
          && copy.stat.mtime === mtime && copy.stat.size === size && !openEditorDiffers(app, copy, initial);
        try {
          if (initial === body || isPrivate) {
            await validate();
            if (!untouched()) throw stale();
          } else {
            // Creation changed the file list. Recheck ownership and the saved source
            // under a new guard before removing only our temporary privacy flag.
            await withSequenceFilePrivacy(app, file, source, async (_privateNow, checkPublic) => {
              const checkSaved = await validate();
              const checkRelatedFile = () => {
                checkSaved();
                checkPublic();
                if (!untouched()) throw stale();
              };
              checkRelatedFile();
              await writeWithPrivateOwnership(app, {}, { path: destination, content: body }, {
                overwrite: {
                  file: copy, checkRelatedFile,
                  transform: saved => {
                    if (saved !== initial) throw new Error("The new copy changed during save.");
                    return body;
                  },
                },
              });
            }, { ignoreFile: copy });
          }
        } catch (error) {
          if (!untouched() || !await deleteUnchangedCreatedOutput(app, copy, destination, initial, untouched)) {
            throw Object.assign(new CreatedOutputPartialCommitError([copy.path || destination]), { cause: error });
          }
          throw error;
        }
        return copy;
      });
    });
    if (result) return result;
    taken.add(destination);
  }
  throw new Error("The copy destination changed. Review the new name and try again.");
}
