import { TFile, type App, type WorkspaceLeaf } from "obsidian";
import { parseGenBank, plasmidToGenBank } from "../plasmid/genbank";
import type { FastaRecord } from "../plasmid/fasta";
import { readGenBankArchive, type GenBankArchive } from "../plasmid/genbank-archive";
import { extractFirstPlasmidBlock, extractPlasmidBlockBody } from "../plasmid/feature-yaml";
import { parsePlasmidBlock } from "../plasmid/parse";
import type { Plasmid, Topology } from "../plasmid/types";
import { normalizeLinkedArtifactPath, privateArtifactReferences } from "../notebook-export-linked-artifacts";
import { isResearchFrontmatterPrivate } from "../notebook-research";
import { parseSourceFrontmatter } from "../util/source-frontmatter";
import { sanitizeVaultSegment } from "../vault-names";
import { getVaultNoteIndex } from "../vault-note-index";
import { computeVaultRevision } from "../vault-revision";
import { withVaultPathLocks } from "../vault-write-lock";
import { importFileSizeError } from "./import-file-size";
import { readVaultSequenceText } from "./genbank-file";
import { genBankImportName, hasReadableGenBankLocus, isSequenceAccession } from "./genbank-import";

export { FASTA_FILE_EXTENSIONS, FASTA_IMPORT_EXTENSIONS, GENBANK_IMPORT_EXTENSIONS } from "./sequence-file-formats";

export interface SequenceFileOrigin {
  filename: string;
  path?: string;
  /** Zero-based FASTA record index. GenBank imports its first record. */
  recordIndex?: number;
  recordFingerprint?: string;
  recordIdentifier?: string;
  sharesBases?: boolean;
  /** A reviewed table row; distinguishes identical records in different sheets. */
  tableSheet?: string;
  tableRow?: number;
}

function normalizedBases(sequence: string): string {
  return sequence.replace(/\s/g, "").toUpperCase();
}

// A parsed record list is replaced as a unit on edits and file switches. Index it once
// so opening or dropping a multi-record file does not rescan every sequence for each row.
type FastaRecordIdentity = Pick<SequenceFileOrigin, "recordIndex" | "recordIdentifier" | "recordFingerprint" | "sharesBases">;
const fastaOrigins = new WeakMap<readonly FastaRecord[], FastaRecordIdentity[]>();

export function fastaRecordOrigin(source: SequenceFileOrigin, recordIndex: number, records: readonly FastaRecord[]): SequenceFileOrigin {
  let origins = fastaOrigins.get(records);
  if (!origins) {
    origins = [];
    const firstByIdentity = new Map<string, FastaRecordIdentity>();
    for (const [index, record] of records.entries()) {
      const fingerprint = computeVaultRevision(normalizedBases(record.sequence));
      const identity = JSON.stringify([record.name, fingerprint]);
      const first = firstByIdentity.get(identity);
      const origin = { recordIndex: index, recordIdentifier: record.name,
        recordFingerprint: fingerprint, sharesBases: !!first };
      if (first) first.sharesBases = true;
      else firstByIdentity.set(identity, origin);
      origins.push(origin);
    }
    fastaOrigins.set(records, origins);
  }
  return { ...source, ...origins[recordIndex] };
}

export function sequenceFileNoteFrontmatter(source: SequenceFileOrigin | undefined, isPrivate: boolean): Record<string, unknown> {
  return {
    ...(isPrivate && { private: true }),
    ...(source?.recordFingerprint && { "molbio-fasta-origin-fingerprint": source.recordFingerprint, "molbio-fasta-origin-identifier": source.recordIdentifier }),
  };
}

/** Keep the original privacy decision when an import dialog's text is edited. */
export function captureVaultSequencePrivacy(app: App, file: File | TFile, text: string): (() => Promise<boolean>) | undefined {
  if (!(file instanceof TFile)) return undefined;
  const wasPrivate = sequenceFileIsPrivate(app, file, text);
  return async () => await wasPrivate || await sequenceFileIsPrivate(app, file, text);
}

/** Standalone reports and Notebook entries declare ownership with the same
 * artifact properties. Check both, including an owner made private after upload. */
export async function sequenceFileIsPrivate(app: App, source: TFile, text: string): Promise<boolean> {
  return !await publicSourceGuard(app, source, text);
}

const privacyChanged = () => new Error("The note’s privacy may have changed. Review it and try again.");

/** Keep a public decision valid through a queued write. An owner can change
 * without touching the source, including a save with unchanged file stats. */
export async function withSequenceFilePrivacy<T>(
  app: App, source: TFile, text: string,
  write: (isPrivate: boolean, assertPublic: () => void) => Promise<T>,
  options?: { ignoreFile?: TFile },
): Promise<T> {
  const { vault } = app;
  let modified = false;
  const ref = typeof vault.on === "function" && typeof vault.offref === "function" ? vault.on("modify", file => {
    if (/\.md$/i.test(file.path)) modified = true;
  }) : undefined;
  try {
    const guard = await publicSourceGuard(app, source, text, options?.ignoreFile);
    return await write(!guard || modified, () => {
      if (!guard || modified) throw privacyChanged();
      guard();
    });
  } finally {
    if (ref) vault.offref(ref);
  }
}

/** Absence of a guard means the source is private or its owners were uncertain. */
async function publicSourceGuard(app: App, source: TFile, text: string, ignoreFile?: TFile): Promise<(() => void) | undefined> {
  const vault = app.vault;
  const path = source.path;
  const current = () => source.path === path && vault.getAbstractFileByPath(path) === source;
  const artifactPath = normalizeLinkedArtifactPath(path);
  const ownsSource = (metadata: Record<string, unknown>, ownerPath: string) =>
    privateArtifactReferences(metadata, ownerPath).some(ref => ref.path && normalizeLinkedArtifactPath(ref.path) === artifactPath);
  const adjacentReport = (ownerPath: string): boolean =>
    ownerPath.startsWith(path + ".") && /^(?:\d+\.)?report\.md$/.test(ownerPath.slice(path.length + 1));
  const ignored = ignoreFile && ignoreFile !== source && !adjacentReport(ignoreFile.path) ? ignoreFile : undefined;
  const couldOwn = (text: string, ownerPath: string): boolean => {
    if (adjacentReport(ownerPath)) return true;
    const { frontmatter, present } = parseSourceFrontmatter(text);
    if (frontmatter) return ownsSource(frontmatter, ownerPath);
    // A broken unrelated note is not evidence about this source. A broken
    // artifact list may hide an ownership declaration, so keep it private.
    return present && /(?:^|[\s{,'"])(?:molbio-)?artifacts['"]?\s*:/im.test(text);
  };
  const privateOwner = (sourceText: string, ownerPath: string): boolean => {
    const { frontmatter } = parseSourceFrontmatter(sourceText);
    if (!frontmatter) return couldOwn(sourceText, ownerPath);
    const ownership = isResearchFrontmatterPrivate(frontmatter) ? frontmatter : Object.fromEntries(
      ["artifacts", "molbio-artifacts"].map(key => [key, [frontmatter[key]].flat().filter(entry =>
        entry && typeof entry === "object" && isResearchFrontmatterPrivate(entry as Record<string, unknown>))]),
    );
    return ownsSource(ownership, ownerPath);
  };
  try {
    if (!current()) return;
    const metadata = parseSourceFrontmatter(text);
    if (metadata.present && (!metadata.frontmatter || isResearchFrontmatterPrivate(metadata.frontmatter))) return;
    const index = getVaultNoteIndex(app);
    if (index) await index.settle();
    const cached = new Map(index?.allEntries().map(entry => [entry.path, entry]));
    const markdown = () => vault.getMarkdownFiles?.() ?? vault.getFiles?.().filter(file => file.extension.toLowerCase() === "md");
    const notes = markdown();
    if (!notes) return;
    const canonicalReport = vault.getAbstractFileByPath(path + ".report.md");
    if (canonicalReport && !notes.some(file => file === canonicalReport)) return;
    const snapshot = notes.map(file => ({ file, path: file.path, mtime: file.stat.mtime, size: file.stat.size }));
    for (const note of snapshot) {
      if (ignored && note.file === ignored) continue;
      if (!adjacentReport(note.path)) {
        const record = cached.get(note.path);
        // Use the event-maintained index when available and the vault's
        // content cache during startup. Re-read candidate owners from disk.
        if (record?.file === note.file && record.mtime === note.mtime && record.size === note.size && record.sourceText !== undefined) {
          if (record.frontmatter ? !ownsSource(record.frontmatter, note.path)
            : !couldOwn(record.sourceText, note.path)) continue;
        } else {
          const candidate = await (vault.cachedRead ? vault.cachedRead(note.file) : vault.read(note.file));
          if (!couldOwn(candidate, note.path)) continue;
        }
      }
      if (privateOwner(await vault.read(note.file), note.path)) return;
    }
    const checkDraft = (leaf: WorkspaceLeaf) => {
      const view = leaf.view as unknown as {
        file?: { path?: string } | null;
        editor?: { getValue?: () => unknown };
        getMode?: () => string;
      } | null | undefined;
      // A Reading view's hidden editor can lag the file and cannot hold typing.
      if (!view?.editor || typeof view.editor.getValue !== "function" || !view.file?.path || view.getMode?.() === "preview") return;
      const draft = view.editor.getValue();
      if (typeof draft !== "string") return;
      if (view.file.path === path) {
        const draftMetadata = parseSourceFrontmatter(draft);
        if (draftMetadata.present && (!draftMetadata.frontmatter || isResearchFrontmatterPrivate(draftMetadata.frontmatter))) {
          throw privacyChanged();
        }
      }
      if (privateOwner(draft, view.file.path)) throw privacyChanged();
    };
    const indexSettled = () => !index || (ignored ? index.isSettledExcept(ignored) : index.settledState);
    const assertPublic = () => {
      if (app.workspace?.iterateAllLeaves) app.workspace.iterateAllLeaves(checkDraft);
      else app.workspace?.getLeavesOfType?.("markdown").forEach(checkDraft);
      if (!current() || !indexSettled() || markdown()?.length !== snapshot.length
        || snapshot.some(note => note.file.path !== note.path || vault.getAbstractFileByPath(note.path) !== note.file
          || note.file.stat.mtime !== note.mtime || note.file.stat.size !== note.size)) throw privacyChanged();
    };
    assertPublic();
    return assertPublic;
  } catch {
    return;
  }
}

export interface SequenceFileNoteMatch {
  file: TFile;
  topology: Topology;
  originChanged?: boolean;
}

export function sequenceFileSourceLabel(source: SequenceFileOrigin): string {
  const filename = source.filename.replace(/[\r\n\u2028\u2029]/g, " ");
  if (source.tableRow !== undefined) {
    const sheet = source.tableSheet?.replace(/[\r\n\u2028\u2029]/g, " ");
    return `${filename} (${sheet ? `sheet ${sheet}, ` : "table "}row ${source.tableRow})`;
  }
  return source.recordIndex === undefined ? filename : `${filename} (FASTA record ${source.recordIndex + 1})`;
}

function fileStem(filename: string): string {
  return filename.replace(/\.[^.]*$/, "").trim();
}

export function fastaFileNoteName(recordName: string, filename: string): string {
  // Database FASTA headers can start with a pipe-delimited identifier.
  const identifier = isSequenceAccession(recordName) || /^(?:gi|ref|gb|emb|dbj|lcl)\|/i.test(recordName);
  return sanitizeVaultSegment((identifier && fileStem(filename)) || recordName, "imported-fasta");
}

export function genBankFileNoteName(text: string, plasmid: Plasmid, filename: string): string {
  const locus = plasmid.genbank?.locus ?? plasmid.name;
  const suggested = genBankImportName(text, plasmid);
  const confirmed = Boolean(plasmid.genbank?.definition) && suggested.toUpperCase() === locus.toUpperCase();
  const stem = fileStem(filename);
  const readableStem = stem && stem.toUpperCase() !== locus.toUpperCase() && !isSequenceAccession(stem) ? stem : "";
  const name = hasReadableGenBankLocus(plasmid) || confirmed ? plasmid.name : readableStem || suggested;
  return sanitizeVaultSegment(name, "imported-genbank");
}

/** Serialize lookup and creation across file routes, even for a custom Save as name. */
export function withSequenceFileWrite<T>(app: App, source: SequenceFileOrigin | undefined, write: () => Promise<T>): Promise<T> {
  if (!source) return write();
  return withVaultPathLocks(app.vault, [`sequence-file-import:${source.filename.normalize("NFC").toLowerCase()}`], write);
}

export async function assertSequenceFileCurrent(app: App, source: SequenceFileOrigin, text: string, expectedFile?: TFile): Promise<void> {
  if (!source.path) return;
  const file = app.vault.getAbstractFileByPath(source.path);
  const fasta = source.recordIndex !== undefined;
  const changed = new Error("The sequence file changed. Open it again before creating a plasmid note.");
  if (!(file instanceof TFile) || (expectedFile && file !== expectedFile)
    || importFileSizeError(file.name, file.stat.size, fasta ? "fasta" : "genbank")) throw changed;
  const latest = await readVaultSequenceText(app.vault, file);
  if (latest !== text || file.path !== source.path || app.vault.getAbstractFileByPath(file.path) !== file) throw changed;
}

/** Compare annotations after the same GenBank round trip for both sides. */
function genBankAnnotationKey(plasmid: Plasmid): string | null {
  try {
    const result = parseGenBank(plasmidToGenBank(plasmid));
    if (!result.ok || !result.plasmid) return null;
    return JSON.stringify([
      result.plasmid.features.map(({ name, start, end, strand, type, color, shape, uniprot, notes }) =>
        JSON.stringify([name, start, end, strand, type, color, shape, uniprot, notes])).sort(),
      result.plasmid.multipart?.features.map(({ name, key, strand, parts, qualifiers }) =>
        JSON.stringify([name, key, strand, parts, qualifiers])).sort() ?? [],
      plasmid.multipart?.status ?? null,
    ]);
  } catch {
    return null;
  }
}

/**
 * Passed to `findSequenceFileNote` by a caller that must never pick between notes by name: when more than one note
 * carries the file's import identity the lookup then returns no match and sets `several`. Without it the first note
 * in path order wins, as it always did.
 */
export interface SequenceFileLookupTie {
  several: boolean;
  unreadable?: boolean;
  /** Reuse only while the file and the index's change generation remain current. */
  sources?: Map<string, { mtime: number; size: number; text: string; generation?: number; file?: TFile }>;
}

const LOOKUP_READS_AT_ONCE = 6;

// The shared index normally supplies path generations. Preview windows can also run before it exists;
// track vault events there so a same-size rewrite during the read cannot be mistaken for a stable snapshot.
function observeImportLookup(app: App) {
  let changed = false;
  const bump = () => { changed = true; };
  const refs = [
    app.vault.on?.("create", bump), app.vault.on?.("modify", bump),
    app.vault.on?.("delete", bump), app.vault.on?.("rename", bump),
  ];
  return {
    changed: () => changed,
    dispose: () => { for (const ref of refs) if (ref) app.vault.offref?.(ref); },
  };
}

function statOf(file: TFile): { mtime?: number; size?: number } {
  return (file.stat as { mtime?: number; size?: number } | undefined) ?? {};
}

// Fresh reads already locate the block for the negative cache. Keep that
// exact slice only for this batch, not in the dialog's reusable snapshot.
type LookupSource = { text: string; body?: string };

/**
 * The source of every note a tie-aware lookup must look at, from the cheapest current place: the shared note index when
 * its snapshot is still the file's (no read; "" stands for a note with no plasmid block), an earlier lookup of the same
 * dialog, and only then the vault, a few reads at a time. A failed or unstable read marks the lookup uncertain.
 */
async function lookupSources(app: App, files: readonly TFile[], tie: SequenceFileLookupTie): Promise<Map<string, LookupSource>> {
  const index = getVaultNoteIndex(app);
  const sources = new Map<string, LookupSource>();
  const unknown: TFile[] = [];
  const snapshots = files.map(file => ({ file, path: file.path, ...statOf(file), generation: index?.sourceGeneration(file.path) }));
  const generations = new Map(snapshots.map(snapshot => [snapshot.path, snapshot.generation]));
  for (const file of files) {
    const { mtime, size } = statOf(file);
    const indexed = mtime === undefined ? null : index?.get(file.path);
    const earlier = mtime === undefined ? undefined : tie.sources?.get(file.path);
    if (index?.settledState && indexed && indexed.file === file && indexed.mtime === mtime && indexed.size === size
      && (!indexed.hasPlasmidBlock || indexed.sourceText !== undefined)) {
      sources.set(file.path, { text: indexed.hasPlasmidBlock ? indexed.sourceText! : "" });
    } else if (index && earlier && earlier.file === file && earlier.generation === index.sourceGeneration(file.path) && earlier.mtime === mtime && earlier.size === size) {
      sources.set(file.path, { text: earlier.text });
    } else {
      unknown.push(file);
    }
  }
  let next = 0;
  const readNext = async (): Promise<void> => {
    while (next < unknown.length) {
      const file = unknown[next++];
      const { mtime, size } = statOf(file);
      try {
        const note = await app.vault.cachedRead(file);
        const body = extractFirstPlasmidBlock(note);
        const kept = body === null ? "" : note;
        sources.set(file.path, { text: kept, body: body ?? undefined });
        if (index && mtime !== undefined && size !== undefined && index.sourceGeneration(file.path) === generations.get(file.path)) tie.sources?.set(file.path, { mtime, size, text: kept, generation: generations.get(file.path), file });
      } catch {
        tie.unreadable = true;
        sources.set(file.path, { text: "" });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOOKUP_READS_AT_ONCE, unknown.length) }, readNext));
  for (const snapshot of snapshots) {
    const current = statOf(snapshot.file);
    if (snapshot.file.path !== snapshot.path || current.mtime !== snapshot.mtime || current.size !== snapshot.size
      || (index && index.sourceGeneration(snapshot.path) !== snapshot.generation)) tie.unreadable = true;
  }
  return sources;
}

export async function findSequenceFileNote(
  app: App,
  source: SequenceFileOrigin,
  plasmid: Plasmid,
  archive?: GenBankArchive,
  allowEquivalentGenBank = false,
  tie?: SequenceFileLookupTie,
): Promise<SequenceFileNoteMatch | null> {
  const index = tie ? getVaultNoteIndex(app) : null;
  const observer = tie && !index ? observeImportLookup(app) : null;
  try {
    return await matchSequenceFileNote(app, source, plasmid, archive, allowEquivalentGenBank, tie, index, observer?.changed);
  } finally {
    observer?.dispose();
  }
}

async function matchSequenceFileNote(
  app: App, source: SequenceFileOrigin, plasmid: Plasmid, archive: GenBankArchive | undefined,
  allowEquivalentGenBank: boolean, tie: SequenceFileLookupTie | undefined,
  index: ReturnType<typeof getVaultNoteIndex>, changed?: () => boolean,
): Promise<SequenceFileNoteMatch | null> {
  const fasta = source.recordIndex !== undefined;
  const stem = fileStem(source.filename).toLowerCase();
  const linkedPath = source.path ? `[[${source.path}]]` : undefined;
  const filenameLabel = sequenceFileSourceLabel({ filename: source.filename });
  const legacyLabel = `GenBank ${source.filename}`;
  let annotationKey: string | null | undefined;
  let matchingFile: SequenceFileNoteMatch | null = null;
  let legacyEquivalent: SequenceFileNoteMatch | null = null;
  let legacyCount = 0;
  let plausibleMatches = 0;
  let exactMatch: SequenceFileNoteMatch | null = null;
  let ambiguous = false;
  const fastaMatches: Array<{ match: SequenceFileNoteMatch; rank: number; sameIdentifier: boolean }> = [];
  // Prior imports may have been renamed or edited, and newly created notes
  // may not have reached the metadata cache yet. Only use it for ordering.
  const files = app.vault.getMarkdownFiles?.() ?? [];
  const listedFiles = new Map(files.map(file => [file.path, file]));
  const candidates = files.flatMap((file) => {
    let cache: ReturnType<App["metadataCache"]["getFileCache"]> | undefined;
    try { cache = app.metadataCache?.getFileCache(file); } catch { /* Ignore unreadable cache entries. */ }
    const fm = cache?.frontmatter;
    if (linkedPath && fm?.["molbio-derived-from"] === linkedPath) return [{ file, rank: 0 }];
    const name = file.basename.toLowerCase();
    if (name === stem) return [{ file, rank: 1 }];
    if (name === plasmid.name.toLowerCase()) return [{ file, rank: 2 }];
    if (fasta || !cache || fm?.["molbio-kind"] === "plasmid" || Number(fm?.["molbio-length"] ?? fm?.length) === plasmid.length) {
      return [{ file, rank: 3 }];
    }
    // A tie-aware lookup verifies every note's source: a renamed note whose cached metadata is stale still counts.
    return tie ? [{ file, rank: 4 }] : [];
  });
  candidates.sort((a, b) => a.rank - b.rank || a.file.path.localeCompare(b.file.path));
  // A tie-aware lookup looks at every note: the note index rules out those without a plasmid block, and the rest
  // are read only where it cannot answer.
  const generations = index ? new Map(candidates.map(({ file }) => [file.path, index.sourceGeneration(file.path)])) : null;
  // Read in small batches so two exact matches stop a cold lookup early.
  for (let offset = 0; offset < candidates.length; offset += LOOKUP_READS_AT_ONCE) {
    const batch = candidates.slice(offset, offset + LOOKUP_READS_AT_ONCE);
    const sources = tie ? await lookupSources(app, batch.map(({ file }) => file), tie) : null;
    for (const { file } of batch) {
      const snapshot = sources?.get(file.path);
      if (snapshot?.text === "") continue;
      try {
        const note = snapshot?.text ?? await app.vault.cachedRead(file);
        const body = snapshot?.body ?? extractPlasmidBlockBody(note);
        if (!body) continue;
        const frontmatter = parseSourceFrontmatter(note).frontmatter;
        const parent = frontmatter?.["molbio-derived-from"];
        const sourceLine = /^- Source: (.*)$/m.exec(note)?.[1]?.trimEnd();
        const link = typeof parent === "string" ? /^\[\[(.+?)\]\]$/.exec(parent)?.[1] : undefined;
        const resolvedPath = link && app.metadataCache?.getFirstLinkpathDest?.(link, file.path)?.path;
        const exactSource = linkedPath !== undefined && (parent === linkedPath || resolvedPath === source.path);
        if (fasta) {
          if (source.tableRow !== undefined && sourceLine !== sequenceFileSourceLabel(source)) continue;
          const filename = sourceLine?.replace(/ \(FASTA record \d+\)$/, "");
          if (source.tableRow === undefined && ((!exactSource && filename !== filenameLabel) || (linkedPath && parent && !exactSource))) continue;
          const parsed = parsePlasmidBlock(body);
          if (!parsed.ok) continue;
          const originFingerprint = frontmatter?.["molbio-fasta-origin-fingerprint"];
          const fingerprint = typeof originFingerprint === "string" ? originFingerprint
            : parsed.plasmid.sequence ? computeVaultRevision(normalizedBases(parsed.plasmid.sequence)) : undefined;
          if (fingerprint !== source.recordFingerprint) continue;
          const aliases = [frontmatter?.aliases].flat();
          const originIdentifier = frontmatter?.["molbio-fasta-origin-identifier"];
          const sameIdentifier = typeof originIdentifier === "string" ? originIdentifier === source.recordIdentifier
            : parsed.plasmid.name === source.recordIdentifier || aliases.includes(source.recordIdentifier);
          if (!sameIdentifier || source.sharesBases) continue;
          const currentSequence = parsed.plasmid.sequence;
          const match = {
            file,
            topology: parsed.plasmid.topology,
            originChanged: !currentSequence || computeVaultRevision(normalizedBases(currentSequence)) !== source.recordFingerprint,
          };
          fastaMatches.push({ match, rank: exactSource ? 0 : 1, sameIdentifier });
          continue;
        }
        const sameFilename = sourceLine === filenameLabel || sourceLine === legacyLabel;
        if (!exactSource && !sameFilename && !allowEquivalentGenBank) continue;
        // A vault path identifies its own import. The identical basename in
        // another folder is another source, even if its bases also match.
        if (linkedPath && parent && !exactSource && (sameFilename || !allowEquivalentGenBank)) continue;
        const parsed = parsePlasmidBlock(body);
        if (!parsed.ok) continue;
        const match = { file, topology: parsed.plasmid.topology };
        if (parsed.plasmid.length !== plasmid.length || parsed.plasmid.sequence?.toUpperCase() !== plasmid.sequence?.toUpperCase()) continue;
        if (parsed.plasmid.topology !== plasmid.topology || readGenBankArchive(note)?.originalText !== archive?.originalText) continue;
        const importedIdentity = parsed.plasmid.genbank;
        const sourceIdentity = plasmid.genbank;
        if (importedIdentity && sourceIdentity && (importedIdentity.locus !== sourceIdentity.locus
          || importedIdentity.accession !== sourceIdentity.accession || importedIdentity.version !== sourceIdentity.version)) continue;
        annotationKey ??= genBankAnnotationKey(plasmid);
        if (annotationKey === null || genBankAnnotationKey(parsed.plasmid) !== annotationKey) continue;
        plausibleMatches++;
        if (exactSource) {
          if (!tie) return match;
          if (exactMatch) {
            tie.several = true;
            return null;
          }
          exactMatch = match;
          continue;
        }
        if (sameFilename) {
          ambiguous ||= matchingFile !== null;
          matchingFile ??= match;
        } else if (plasmid.sequence) {
          // Preserve the preview's existing route to an equivalent legacy note.
          legacyCount++;
          legacyEquivalent ??= match;
        }
      } catch {
        // A candidate can disappear or cease to be a readable plasmid note.
        if (tie) tie.unreadable = true;
      }
    }
  }
  if (tie) {
    const currentFiles = app.vault.getMarkdownFiles?.() ?? [];
    if (currentFiles.length !== listedFiles.size || currentFiles.some(file => listedFiles.get(file.path) !== file)
      || changed?.()
      || (index && candidates.some(({ file }) => index.sourceGeneration(file.path) !== generations?.get(file.path)))) {
      tie.unreadable = true;
    }
  }
  if (tie?.unreadable) return null;
  if (fasta) {
    fastaMatches.sort((a, b) => a.rank - b.rank || Number(b.sameIdentifier) - Number(a.sameIdentifier));
    const [best, next] = fastaMatches;
    if (tie && next) { tie.several = true; return null; }
    return best && (best.rank !== next?.rank || best.sameIdentifier !== next.sameIdentifier) ? best.match : null;
  }
  if (tie && plausibleMatches > 1) {
    tie.several = true;
    return null;
  }
  if (exactMatch) return exactMatch;
  if (ambiguous) {
    if (tie) tie.several = true;
    return null;
  }
  if (matchingFile) return matchingFile;
  if (tie && legacyCount > 1) {
    tie.several = true;
    return null;
  }
  return legacyEquivalent;
}
