import { isMolBioNotebookFrontmatter } from "./notebook-note-markers";
import { TFile, type App } from "obsidian";
import { createMolBioId } from "./plasmid/identity";
import { isMap, isSeq, parseDocument } from "./plasmid/yaml-browser";
import { atomicProcessVaultText, parseSourceFrontmatter } from "./util/source-frontmatter";
import { notify } from "./util/notify";
import { findUnusedVaultPath } from "./vault-names";
import { isDefaultScopePath } from "./vault-scope";
import { readCloningNoteMetadata, readStoredCloningNoteMetadata, writeCloningNoteMetadata } from "./cloning-note-metadata";
import { assertNonInventoryOutputTarget } from "./inventory-stock-constraints";
import { OperationRefusalError } from "./operation-refusal";

const MOLBIO_ID_KEYS = ["molbio_id", "molbio-id"] as const;

interface MolBioIdEntry {
  id: string;
}

function frontmatterId(frontmatter: Record<string, unknown> | null | undefined): MolBioIdEntry | null {
  if (!frontmatter) return null;
  for (const key of MOLBIO_ID_KEYS) {
    const id = idValue(frontmatter[key]);
    if (id) return { id };
  }
  return null;
}

function sourceId(source: string, frontmatter: Record<string, unknown> | null | undefined): MolBioIdEntry | null {
  return frontmatterId(readCloningNoteMetadata(source, frontmatter));
}

// Repair changes notebook identity only. Plasmid fence IDs remain a known limit;
// deliberate duplication alone supplies a new creation date.
function setNoteIdentity(source: string, frontmatter: Record<string, unknown> | null | undefined, id: string, created?: string): string {
  const stored = readStoredCloningNoteMetadata(source);
  if (idValue(stored.molbio_id)) {
    const visibleKeys = MOLBIO_ID_KEYS.filter((key) => !!frontmatter && hasOwn(frontmatter, key));
    const updates = Object.fromEntries(visibleKeys.map((key) => [key, id]));
    const dated = Object.keys(updates).length === 0 && created === undefined
      ? source : setFrontmatterScalars(source, created === undefined ? updates : { ...updates, created });
    return writeCloningNoteMetadata(dated, { ...stored, molbio_id: id });
  }
  return setFrontmatterScalars(source, identityUpdates(frontmatter, id, created));
}

function identityUpdates(
  frontmatter: Record<string, unknown> | null | undefined,
  id: string,
  created?: string,
): Record<string, string> {
  const presentKeys = MOLBIO_ID_KEYS.filter((key) => !!frontmatter && hasOwn(frontmatter, key));
  const distinctIds = new Set(presentKeys.map((key) => idValue(frontmatter?.[key])).filter((value): value is string => !!value));
  if (distinctIds.size > 1) throw new Error("Cannot safely update conflicting molbio_id and molbio-id values.");
  const updates: Record<string, string> = {};
  for (const key of presentKeys.length > 0 ? presentKeys : ["molbio_id" as const]) updates[key] = id;
  if (created !== undefined) updates.created = created;
  return updates;
}

function cachedIdentity(app: App, file: TFile): MolBioIdEntry | null {
  return frontmatterId(app.metadataCache.getFileCache(file)?.frontmatter);
}

function cachedId(app: App, file: TFile): string | null {
  return cachedIdentity(app, file)?.id ?? null;
}

function idValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/** Replace managed YAML nodes in place, then prove the parsed metadata is unchanged elsewhere. */
function setFrontmatterScalars(source: string, updates: Record<string, string>): string {
  const parsed = parseSourceFrontmatter(source);
  if (parsed.present && !parsed.frontmatter) {
    throw new Error("Cannot update an entry with malformed or unterminated frontmatter.");
  }
  const match = parsed.present
    ? source.match(/^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)(\r?\n)?(---[ \t]*(?:\r?\n|$))/)
    : null;
  let result: string;
  if (!match) {
    const newline = source.includes("\r\n") ? "\r\n" : "\n";
    const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
    const body = bom ? source.slice(1) : source;
    const fields = Object.entries(updates).map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
    result = `${bom}---${newline}${fields.join(newline)}${newline}---${newline}${body}`;
  } else {
    const newline = source.includes("\r\n") ? "\r\n" : "\n";
    const frontmatter = match[2] ?? "";
    const document = parseDocument(frontmatter, {
      version: "1.2",
      uniqueKeys: true,
      stringKeys: true,
      prettyErrors: true,
      logLevel: "silent",
    });
    if (document.errors.length > 0) throw new Error("Cannot update malformed frontmatter safely.");

    const root = document.contents;
    if (root && !isMap(root)) throw new Error("Cannot update non-mapping frontmatter safely.");
    const requested = new Map(Object.entries(updates));
    const replacements: Array<{ start: number; end: number; value: string }> = [];
    const found = new Set<string>();
    if (root && isMap(root)) {
      for (const pair of root.items) {
        const keyNode = pair.key as { value?: unknown } | null;
        if (!keyNode || typeof keyNode.value !== "string" || !requested.has(keyNode.value)) continue;
        const key = keyNode.value;
        const valueNode = pair.value as { range?: [number, number, number]; type?: string } | null;
        const range = valueNode?.range;
        if (valueNode?.type === "BLOCK_LITERAL" || valueNode?.type === "BLOCK_FOLDED") {
          throw new Error(`Cannot safely update "${key}" because its value uses a YAML block scalar.`);
        }
        if (!range || isMap(pair.value) || isSeq(pair.value)) {
          throw new Error(`Cannot safely update "${key}" because its YAML value is not a replaceable scalar.`);
        }
        replacements.push({ start: range[0], end: range[1], value: JSON.stringify(requested.get(key)) });
        found.add(key);
      }
    }

    let updatedFrontmatter = frontmatter;
    for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
      updatedFrontmatter = updatedFrontmatter.slice(0, replacement.start)
        + replacement.value
        + updatedFrontmatter.slice(replacement.end);
    }

    const missing = [...requested].filter(([key]) => !found.has(key));
    if (missing.length > 0) {
      if (root && isMap(root) && root.flow) {
        throw new Error("Cannot safely add a missing identity field to flow-style frontmatter.");
      }
      const added = missing.map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join(newline);
      const separator = updatedFrontmatter.length === 0 || /(?:\r?\n)$/.test(updatedFrontmatter) ? "" : newline;
      updatedFrontmatter += `${separator}${added}`;
    }

    const sourceStart = match.index ?? 0;
    result = source.slice(0, sourceStart)
      + match[1]
      + updatedFrontmatter
      + (match[3] ?? (updatedFrontmatter ? newline : ""))
      + (match[4] ?? "")
      + source.slice(sourceStart + match[0].length);
  }

  const reparsed = parseSourceFrontmatter(result);
  if (!reparsed.frontmatter) throw new Error("The updated frontmatter did not parse; no changes were written.");
  const allowedKeys = new Set(Object.keys(updates));
  const originalUnchanged = { ...(parsed.frontmatter ?? {}) };
  const updatedUnchanged = { ...reparsed.frontmatter };
  for (const key of allowedKeys) {
    delete originalUnchanged[key];
    delete updatedUnchanged[key];
    if (reparsed.frontmatter[key] !== updates[key]) {
      throw new Error(`The updated frontmatter value for "${key}" did not parse as expected; no changes were written.`);
    }
  }
  if (!yamlValuesEqual(originalUnchanged, updatedUnchanged)) {
    throw new Error("The frontmatter edit changed another property; no changes were written.");
  }
  return result;
}

/**
 * Structural equality for parsed YAML values (plain objects, arrays, dates,
 * primitives). The plugin bundle runs in Obsidian's renderer, where
 * `node:util` is unavailable.
 */
function yamlValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, index) => yamlValuesEqual(value, b[index]));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const aKeys = Object.keys(a as Record<string, unknown>);
    const bKeys = Object.keys(b as Record<string, unknown>);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.prototype.hasOwnProperty.call(b, key)
      && yamlValuesEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
  }
  return false;
}

class NotebookIdIndex {
  readonly byId = new Map<string, Set<string>>();
  readonly byPath = new Map<string, string>();
  readonly exportRoots: Set<string>;

  constructor(private readonly app: App) {
    this.exportRoots = new Set<string>();
  }

  inScope(path: string): boolean {
    return isDefaultScopePath(path, { exportRoots: this.exportRoots });
  }

  remove(path: string): void {
    const oldId = this.byPath.get(path);
    if (!oldId) return;
    this.byPath.delete(path);
    const paths = this.byId.get(oldId);
    paths?.delete(path);
    if (paths?.size === 0) this.byId.delete(oldId);
  }

  set(path: string, id: string | null): void {
    this.remove(path);
    const normalized = id?.trim();
    if (!normalized || !this.inScope(path)) return;
    this.byPath.set(path, normalized);
    const paths = this.byId.get(normalized) ?? new Set<string>();
    paths.add(path);
    this.byId.set(normalized, paths);
  }

  update(file: TFile): void {
    if (file.extension !== "md") {
      this.remove(file.path);
      return;
    }
    this.set(file.path, cachedId(this.app, file));
  }

  hasOther(id: string, path: string): boolean {
    const paths = this.byId.get(id);
    return !!paths && (paths.size > 1 || !paths.has(path));
  }

  otherPath(id: string, path: string): string | null {
    const paths = this.byId.get(id);
    if (!paths?.size) return null;
    const iterator = paths.values();
    const first = iterator.next().value as string | undefined;
    if (first && first !== path) return first;
    return iterator.next().value as string | undefined ?? null;
  }

  updateExportMarker(path: string, added: boolean): void {
    if (path.slice(path.lastIndexOf("/") + 1).toLowerCase() !== "ro-crate-metadata.json") return;
    const slash = path.lastIndexOf("/");
    if (slash < 1) return;
    const root = path.slice(0, slash);
    if (added) {
      this.exportRoots.add(root);
      for (const indexedPath of this.byPath.keys()) {
        if (indexedPath.startsWith(`${root}/`)) this.remove(indexedPath);
      }
    } else {
      this.exportRoots.delete(root);
      for (const file of this.app.vault.getMarkdownFiles()) {
        if (file.path.startsWith(`${root}/`)) this.update(file);
      }
    }
  }
}

export interface NotebookDuplicateIdNoticeEntry {
  id: string;
  newPath: string;
  newName: string;
  existingPath: string;
  existingName: string;
  /** Present when sync metadata cannot identify which note should keep the shared ID. */
  keeperChoices?: readonly { path: string; name: string }[];
  giveNewId(): Promise<boolean>;
  keepIdOn?(path: string): Promise<boolean>;
}

export interface NotebookDuplicateIdRepairOptions {
  /** Override the notice presenter in focused tests. */
  presentNotice?: (
    duplicates: readonly NotebookDuplicateIdNoticeEntry[],
    openNotebook: () => void,
  ) => void | (() => void);
  /** Batch duplicate arrivals that belong to one sync burst. */
  batchWindowMs?: number;
  /** Override the Notebook command for focused tests. */
  openNotebook?: () => void;
}

interface DuplicateIdContext {
  generateId(): string;
  finishCopy(file: TFile, id: string): void;
  failCopy(file: TFile | null): void;
}

const REPAIR_WRITES_KEY = Symbol.for("obsidian-molbio.notebook-duplicate-id.repair-writes");

function repairWritesFor(app: App): Set<Promise<unknown>> {
  // Obsidian keeps one App per open vault. This coordinates plugin reloads on
  // that App; independent App instances sharing a folder are not supported.
  const host = app as App & { [REPAIR_WRITES_KEY]?: Set<Promise<unknown>> };
  return host[REPAIR_WRITES_KEY] ??= new Set<Promise<unknown>>();
}

async function waitForRepairWrites(app: App): Promise<void> {
  const pending = repairWritesFor(app);
  while (pending.size > 0) {
    await Promise.allSettled([...pending]);
  }
}

const activeContexts = new WeakMap<App, DuplicateIdContext>();
const expectedCopyPaths = new WeakMap<App, Set<string>>();

/** True when frontmatter marks a Markdown note as part of the MolBio notebook. */
export function isMolBioNotebookNote(app: App, file: TFile): boolean {
  if (file.extension !== "md") return false;
  const fm = app.metadataCache?.getFileCache?.(file)?.frontmatter;
  return isMolBioNotebookFrontmatter(fm);
}

/**
 * Create a deliberate local copy of a MolBio entry. The copy gets a fresh
 * identity and today's local date before the duplicate notice can inspect it.
 */
export async function duplicateNotebookEntry(
  app: App,
  file: TFile,
  now = new Date(),
): Promise<TFile> {
  if (file.extension !== "md") throw new Error("Duplicate entry works with Markdown notes.");
  const source = await app.vault.read(file);
  try {
    assertNonInventoryOutputTarget(app.vault, file.path, source);
  } catch (error) {
    if (error instanceof OperationRefusalError && error.code === "INVENTORY_OUTPUT_CONFLICT") {
      throw new Error("Cannot duplicate a stock note; register a new stock in Inventory instead.");
    }
    throw error;
  }
  const dot = file.path.lastIndexOf(".");
  const stem = dot > file.path.lastIndexOf("/") ? file.path.slice(0, dot) : file.path;
  const extension = dot > file.path.lastIndexOf("/") ? file.path.slice(dot) : ".md";
  const copyPath = findUnusedVaultPath(app, `${stem} copy${extension}`);
  const expected = expectedCopyPaths.get(app) ?? new Set<string>();
  expected.add(copyPath);
  expectedCopyPaths.set(app, expected);

  let copy: TFile | null = null;
  try {
    const id = activeContexts.get(app)?.generateId() ?? createMolBioId("mbp");
    const created = localDate(now);
    const parsed = parseSourceFrontmatter(source);
    if (parsed.present && !parsed.frontmatter) throw new Error("Cannot duplicate an entry with malformed frontmatter.");
    // Guard, transform and create the same captured bytes. A later source edit
    // cannot introduce a stock, and the copy never exists with the old ID.
    const content = setNoteIdentity(source, parsed.frontmatter, id, created);
    const copied = await app.vault.create(copyPath, content);
    if (!(copied instanceof TFile)) throw new Error("The copied entry is not a Markdown file.");
    copy = copied;
    activeContexts.get(app)?.finishCopy(copy, id);
    return copy;
  } catch (error) {
    activeContexts.get(app)?.failCopy(copy);
    throw error;
  } finally {
    expected.delete(copyPath);
  }
}

/** Maintain duplicate-ID notices and serialize each group's explicit repair. */
export function registerNotebookDuplicateIdRepair(
  app: App,
  options: NotebookDuplicateIdRepairOptions = {},
): () => void {
  let disposed = false;
  let unregister: (() => void) | undefined;
  const repairWrites = repairWritesFor(app);
  const initialize = (): void => {
    if (disposed) return;
    const index = new NotebookIdIndex(app);
    const pendingIdChecks = new Set<string>();
    const repairClaims = new Map<string, RepairClaim>();
    const liveNotices = new Map<string, NoticeSession>();
    const reservedIds = new Set<string>();
    const activeRepairTransforms = new WeakMap<TFile, RepairTransformState>();
    const failureFeedbackByPromise = new WeakMap<Promise<boolean>, () => string>();
    let noticeTimer: ReturnType<typeof setTimeout> | undefined;
    let vaultEpoch = 0;
    let latestSnapshot: FreshIdentitySnapshot | null = null;

    interface SnapshotBlocker {
      file: TFile;
      kind: "unreadable" | "malformed";
      reason: string;
    }

    interface FreshIdentitySnapshot {
      epoch: number;
      complete: boolean;
      files: TFile[];
      roots: Set<string>;
      sourcesByFile: Map<TFile, string>;
      versionsByFile: Map<TFile, string | null>;
      idsByFile: Map<TFile, string | null>;
      byId: Map<string, TFile[]>;
      blockersByFile: Map<TFile, SnapshotBlocker>;
    }

    interface RepairClaim {
      id: string;
      members: TFile[];
      keeper: TFile;
      epoch: number;
      snapshot: FreshIdentitySnapshot;
      failureMessage?: string;
      replacementIds: Map<TFile, string>;
      sourceStates: Map<TFile, RepairTransformState>;
      savedCopies: number;
    }

    interface NoticeSession {
      id: string;
      members: TFile[];
      choices: Map<string, TFile>;
      valid: boolean;
      snapshot: FreshIdentitySnapshot;
      withdraw?: () => void;
    }

    interface RepairTransformState {
      transformed: boolean;
      expectedSource?: string;
      eventChecks: Set<Promise<void>>;
      invalidated: boolean;
    }

    const displayName = (file: TFile): string => file.basename || file.path;
    const isCurrentFile = (file: TFile): boolean => app.vault.getAbstractFileByPath(file.path) === file;

    const readSourceResult = async (
      file: TFile,
      authoritative = false,
    ): Promise<{ source: string | null; reason?: string }> => {
      const vault = app.vault as typeof app.vault & {
        read?: (target: TFile) => Promise<string>;
        cachedRead?: (target: TFile) => Promise<string>;
      };
      if (!vault.read && !vault.cachedRead) return { source: null, reason: "vault source reads are unavailable" };
      try {
        const source = authoritative
          ? await (vault.read ? vault.read(file) : vault.cachedRead(file))
          : await (vault.cachedRead ? vault.cachedRead(file) : vault.read(file));
        return typeof source === "string"
          ? { source }
          : { source: null, reason: "the vault did not return source text" };
      } catch (error) {
        return {
          source: null,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    };

    const readSource = async (file: TFile, authoritative = false): Promise<string | null> =>
      (await readSourceResult(file, authoritative)).source;

    const sameFiles = (actual: readonly TFile[] | undefined, expected: readonly TFile[]): boolean => {
      if (!actual || actual.length !== expected.length) return false;
      const actualSet = new Set(actual);
      return actualSet.size === expected.length && expected.every((file) => actualSet.has(file));
    };

    const sourceVersion = (file: TFile): string | null => {
      const stat = (file as TFile & { stat?: { ctime?: number; mtime?: number; size?: number } }).stat;
      if (!stat) return null;
      const values = [stat.ctime, stat.mtime, stat.size];
      if (!values.some((value) => typeof value === "number" && Number.isFinite(value))) return null;
      return values.map((value) => typeof value === "number" ? String(value) : "").join(":");
    };

    const sameRoots = (left: ReadonlySet<string>, right: ReadonlySet<string>): boolean => (
      left.size === right.size && [...left].every((root) => right.has(root))
    );

    const yieldToMainThread = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

    const readFreshSnapshot = async (
      reuse: FreshIdentitySnapshot | null = latestSnapshot,
      retainSourcesFor?: ReadonlySet<TFile>,
    ): Promise<FreshIdentitySnapshot | null> => {
      const epoch = vaultEpoch;
      const authoritative = !!retainSourcesFor;
      const files = app.vault.getMarkdownFiles().filter((file) => file.extension === "md");
      const allFiles = (app.vault as typeof app.vault & { getFiles?: () => Array<{ path: string }> }).getFiles?.() ?? files;
      const roots = new Set<string>();
      for (const file of allFiles) {
        const path = file.path;
        if (path.slice(path.lastIndexOf("/") + 1).toLowerCase() !== "ro-crate-metadata.json") continue;
        const slash = path.lastIndexOf("/");
        roots.add(slash < 0 ? "" : path.slice(0, slash));
      }
      const inScope = (path: string): boolean => ![...roots].some((root) => root === "" || path.startsWith(`${root}/`));
      const sourcesByFile = new Map<TFile, string>();
      const versionsByFile = new Map<TFile, string | null>();
      const idsByFile = new Map<TFile, string | null>();
      const byId = new Map<string, TFile[]>();
      const blockersByFile = new Map<TFile, SnapshotBlocker>();
      const canReuseSnapshot = !!reuse
        && reuse.epoch === epoch
        && sameFiles(reuse.files, files)
        && sameRoots(reuse.roots, roots);
      const batchSize = 256;
      let complete = true;

      for (let offset = 0; offset < files.length; offset += batchSize) {
        if (disposed || epoch !== vaultEpoch) return null;
        const batch = files.slice(offset, offset + batchSize);
        const loaded = await Promise.all(batch.map(async (file) => {
          if (!inScope(file.path)) {
            return { file, source: null, version: null, id: null as string | null, blocker: undefined };
          }
          const version = sourceVersion(file);
          const cachedVersion = canReuseSnapshot ? reuse!.versionsByFile.get(file) : undefined;
          const cachedSource = canReuseSnapshot ? reuse!.sourcesByFile.get(file) : undefined;
          const needsSource = retainSourcesFor?.has(file) ?? false;
          if (
            cachedVersion !== undefined
            && cachedVersion !== null
            && version === cachedVersion
            && (!needsSource || cachedSource !== undefined)
          ) {
            return {
              file,
              source: cachedSource ?? null,
              version,
              id: reuse!.idsByFile.get(file) ?? null,
              blocker: reuse!.blockersByFile.get(file),
            };
          }

          const readResult = await readSourceResult(file, authoritative);
          const source = readResult.source;
          if (source === null) {
            return {
              file,
              source: null,
              version,
              id: null,
              blocker: { file, kind: "unreadable" as const, reason: readResult.reason ?? "source text is unavailable" },
            };
          }
          const parsed = parseSourceFrontmatter(source);
          if (parsed.present && !parsed.frontmatter) {
            return {
              file,
              source,
              version,
              id: null,
              blocker: { file, kind: "malformed" as const, reason: "frontmatter is malformed or unterminated" },
            };
          }
          return { file, source, version, id: sourceId(source, parsed.frontmatter)?.id ?? null };
        }));
        for (const entry of loaded) {
          if (entry.blocker) {
            complete = false;
            blockersByFile.set(entry.file, entry.blocker);
          }
          idsByFile.set(entry.file, entry.id);
          if (entry.source !== null) sourcesByFile.set(entry.file, entry.source);
          versionsByFile.set(entry.file, entry.version);
          if (!entry.id) continue;
          const members = byId.get(entry.id) ?? [];
          members.push(entry.file);
          byId.set(entry.id, members);
        }
        if (offset + batchSize < files.length) await yieldToMainThread();
      }
      if (disposed || epoch !== vaultEpoch) return null;
      // Retain full markdown source only for duplicate ID groups and explicit repair members.
      const retainedFiles = new Set<TFile>(retainSourcesFor);
      for (const members of byId.values()) {
        if (members.length > 1) {
          for (const member of members) retainedFiles.add(member);
        }
      }
      for (const file of retainedFiles) {
        if (sourcesByFile.has(file) || blockersByFile.has(file)) continue;
        const readResult = await readSourceResult(file, authoritative);
        if (disposed || epoch !== vaultEpoch) return null;
        if (readResult.source !== null) {
          sourcesByFile.set(file, readResult.source);
        } else {
          complete = false;
          blockersByFile.set(file, {
            file,
            kind: "unreadable",
            reason: readResult.reason ?? "source text is unavailable",
          });
        }
      }
      for (const file of [...sourcesByFile.keys()]) {
        if (!retainedFiles.has(file)) sourcesByFile.delete(file);
      }
      const snapshot = { epoch, complete, files, roots, sourcesByFile, versionsByFile, idsByFile, byId, blockersByFile };
      latestSnapshot = snapshot;
      return snapshot;
    };

    const applySnapshotToIndex = (snapshot: FreshIdentitySnapshot): void => {
      if (!snapshot.complete || repairClaims.size > 0) return;
      const currentPaths = new Set(snapshot.files.map((file) => file.path));
      for (const path of [...index.byPath.keys()]) {
        if (!currentPaths.has(path)) index.remove(path);
      }
      index.exportRoots.clear();
      for (const root of snapshot.roots) index.exportRoots.add(root);
      for (const file of snapshot.files) index.set(file.path, snapshot.idsByFile.get(file) ?? null);
    };

    const syncIndexedId = (snapshot: FreshIdentitySnapshot, id: string): void => {
      const paths = new Set(index.byId.get(id) ?? []);
      for (const file of snapshot.byId.get(id) ?? []) paths.add(file.path);
      for (const path of paths) {
        const file = snapshot.files.find((candidate) => candidate.path === path);
        index.set(path, file ? snapshot.idsByFile.get(file) ?? null : null);
      }
    };

    const supersedeSession = (session: NoticeSession): void => {
      if (!session.valid) return;
      session.valid = false;
      if (liveNotices.get(session.id) === session) liveNotices.delete(session.id);
      session.withdraw?.();
    };

    const supersedeNotice = (id: string): void => {
      const session = liveNotices.get(id);
      if (session) supersedeSession(session);
    };

    const supersedeNoticesForFile = (file: TFile): void => {
      for (const session of [...liveNotices.values()]) {
        if (session.members.includes(file)) supersedeSession(session);
      }
    };

    const openNotebook = options.openNotebook ?? (() => {
      const commands = (app as unknown as { commands?: { executeCommandById?: (id: string) => boolean } }).commands;
      if (commands?.executeCommandById?.("molbio:open-notebook-index")) return;
      commands?.executeCommandById?.("open-notebook-index");
    });

    const blockerFeedback = (snapshot: FreshIdentitySnapshot): string | undefined => {
      const blocker = snapshot.blockersByFile.values().next().value as SnapshotBlocker | undefined;
      if (!blocker) return undefined;
      const name = blocker.file.name || blocker.file.path;
      if (blocker.kind === "malformed") return `Fix the frontmatter in ${name}, then try again`;
      return `Could not read ${name}: ${blocker.reason}. Check file access, then try again`;
    };

    const defaultPresentNotice = (
      duplicates: readonly NotebookDuplicateIdNoticeEntry[],
    ): (() => void) => {
      const duplicate = duplicates[0];
      const fragment = document.createDocumentFragment();
      const line = document.createElement("div");
      line.className = "molbio-notice-line";
      const buttons: HTMLButtonElement[] = [];
      if (duplicate.keeperChoices?.length && duplicate.keepIdOn) {
        // A path tells same-named notes apart, so the sentence and every choice show one.
        const paths = duplicate.keeperChoices.map((choice) => `“${choice.path.replace(/ /g, "\u00a0")}”`).join(", ");
        line.textContent = `${paths} have the same ID. Choose which note should keep it.`;
        for (const choice of duplicate.keeperChoices) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "mod-cta molbio-notice-action-btn molbio-notice-choice-btn";
          button.textContent = `Keep ID on ${choice.path}`;
          button.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            void runRepairWithFeedback(duplicate.keepIdOn!(choice.path));
          });
          buttons.push(button);
        }
      } else {
        line.textContent = `“${duplicate.newPath.replace(/ /g, "\u00a0")}” has the same ID as “${duplicate.existingPath.replace(/ /g, "\u00a0")}”.`;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "mod-cta molbio-notice-action-btn";
        button.textContent = `Give ${duplicate.newName} a new ID`;
        button.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          void runRepairWithFeedback(duplicate.giveNewId());
        });
        buttons.push(button);
      }
      // The decision changes data, so the prompt stays until the scientist chooses or dismisses it.
      const dismiss = document.createElement("button");
      dismiss.type = "button";
      dismiss.className = "molbio-notice-action-btn";
      dismiss.textContent = "Dismiss";
      dismiss.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        notice.hide();
      });
      const dismissRow = document.createElement("div");
      dismissRow.className = "molbio-notice-dismiss-row";
      dismissRow.append(dismiss);
      fragment.append(line, ...buttons, dismissRow);
      const notice = notify.actionable(fragment, 0);
      return () => {
        for (const button of buttons) {
          button.disabled = true;
          button.textContent = "Superseded";
        }
        notice.hide();
      };
    };

    const presentNotice = options.presentNotice ?? ((duplicates): void | (() => void) => defaultPresentNotice(duplicates));

    async function runRepairWithFeedback(task: Promise<boolean>): Promise<void> {
      try {
        const completed = await task;
        if (disposed) return;
        if (!completed) {
          notify.warn(failureFeedbackByPromise.get(task)?.() ?? "Duplicate ID repair was skipped because the notes changed");
        }
      } catch (error) {
        if (disposed) return;
        notify.error("Repair duplicate MolBio ID", error);
      }
    }

    const showGroupNotice = (
      id: string,
      sourceMembers: readonly TFile[],
      snapshot: FreshIdentitySnapshot,
    ): void => {
      if (disposed || repairClaims.has(id) || sourceMembers.length < 2) return;
      const members = [...sourceMembers].sort((a, b) => a.path.localeCompare(b.path));
      if (members.some((file) => !isCurrentFile(file))) return;
      const current = liveNotices.get(id);
      if (current?.valid && sameFiles(current.members, members)) {
        current.snapshot = snapshot;
        return;
      }
      supersedeNotice(id);
      const names = members.map(displayName);
      const nameCounts = new Map<string, number>();
      for (const name of names) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
      const choices = members.map((file, index) => ({
        path: file.path,
        name: (nameCounts.get(names[index]) ?? 0) > 1 ? file.path : names[index],
      }));
      const choiceFiles = new Map(members.map((file) => [file.path, file]));
      const session: NoticeSession = { id, members, choices: choiceFiles, valid: true, snapshot };
      const first = choices[0];
      const second = choices[1];
      const entry: NotebookDuplicateIdNoticeEntry = {
        id,
        newPath: first.path,
        newName: first.name,
        existingPath: second.path,
        existingName: second.name,
        keeperChoices: choices,
        giveNewId: async () => false,
        keepIdOn: (path) => startRepair(session, path),
      };
      liveNotices.set(id, session);
      try {
        const withdraw = presentNotice([entry], openNotebook);
        if (typeof withdraw === "function") session.withdraw = withdraw;
        if (!session.valid) session.withdraw?.();
      } catch (error) {
        supersedeSession(session);
        console.error("MolBio duplicate id notice failed", error);
      }
    };

    const refreshDuplicateNotices = async (id: string): Promise<void> => {
      if (disposed || repairClaims.has(id)) return;
      const snapshot = await readFreshSnapshot();
      if (!snapshot || disposed) return;
      applySnapshotToIndex(snapshot);
      if (snapshot.complete) syncIndexedId(snapshot, id);
      const members = snapshot.byId.get(id) ?? [];
      if (members.length > 1) showGroupNotice(id, members, snapshot);
      else if (snapshot.complete) supersedeNotice(id);
    };

    const performRepair = async (claim: RepairClaim): Promise<boolean> => {
      const repairMembers = new Set(claim.members);
      const active = (): boolean => !disposed
        && repairClaims.get(claim.id) === claim
        && vaultEpoch === claim.epoch;
      let initial = await readFreshSnapshot(claim.snapshot, repairMembers);
      if (!initial || !active() || initial.epoch !== claim.epoch) return false;
      if (!initial.complete) {
        claim.failureMessage = blockerFeedback(initial);
        return false;
      }
      const initialMembers = initial.byId.get(claim.id) ?? [];
      if (!sameFiles(initialMembers, claim.members)
        || !claim.members.includes(claim.keeper)
        || claim.members.some((file) => !isCurrentFile(file))) return false;
      const keeperSourceAtStart = initial.sourcesByFile.get(claim.keeper);
      if (keeperSourceAtStart === undefined) return false;
      for (const file of initialMembers) {
        const state: RepairTransformState = {
          transformed: false,
          expectedSource: initial.sourcesByFile.get(file),
          eventChecks: new Set(),
          invalidated: false,
        };
        claim.sourceStates.set(file, state);
        activeRepairTransforms.set(file, state);
      }
      const settleEvents = async (): Promise<void> => {
        let checks: Promise<void>[];
        while ((checks = [...claim.sourceStates.values()].flatMap((state) => [...state.eventChecks])).length > 0) {
          await Promise.all(checks);
        }
      };

      const remaining = new Set(initialMembers);
      for (const file of initialMembers) {
        if (file === claim.keeper) continue;
        const snapshot = initial;
        if (!snapshot.complete || !active() || snapshot.epoch !== claim.epoch) return false;
        const expectedRemaining = [...remaining];
        if (!sameFiles(snapshot.byId.get(claim.id), expectedRemaining)
          || !isCurrentFile(file)
          || !isCurrentFile(claim.keeper)) return false;
        const sourceAtBoundary = snapshot.sourcesByFile.get(file);
        if (sourceAtBoundary === undefined) return false;
        const replacement = createFreshIdFromSnapshot(snapshot, reservedIds);
        claim.replacementIds.set(file, replacement);
        const transformState = claim.sourceStates.get(file)!;
        let pendingEvents: boolean;
        do {
          pendingEvents = false;
          const write = atomicProcessVaultText(app, file, (source) => {
            if (!active() || snapshot.epoch !== vaultEpoch || source !== sourceAtBoundary) return source;
            // A peer event still awaiting its source read may be a real edit.
            if ([...claim.sourceStates.values()].some((state) => state.eventChecks.size > 0)) {
              pendingEvents = true;
              return source;
            }
            const parsed = parseSourceFrontmatter(source);
            if (parsed.present && !parsed.frontmatter) return source;
            const currentId = sourceId(source, parsed.frontmatter)?.id;
            if (currentId !== claim.id) return source;

            // The atomic helper supplies the target's latest bytes. Combine them with
            // fresh reads of every peer and derive membership here, without the cache index.
            const boundaryMembers: TFile[] = [];
            for (const candidate of snapshot.files) {
              const candidateId = candidate === file
                ? currentId
                : snapshot.idsByFile.get(candidate) ?? null;
              if (candidateId === claim.id) boundaryMembers.push(candidate);
            }
            if (!sameFiles(boundaryMembers, expectedRemaining)
              || snapshot.idsByFile.get(claim.keeper) !== claim.id
              || !isCurrentFile(claim.keeper)) return source;

            const result = setNoteIdentity(source, parsed.frontmatter, replacement);
            transformState.transformed = true;
            transformState.expectedSource = result;
            return result;
          });
          repairWrites.add(write);
          try {
            await write;
            if (transformState.transformed) claim.savedCopies++;
          } finally {
            repairWrites.delete(write);
          }
          await settleEvents();
          // A delayed identical editor refresh is safe once its bytes are
          // confirmed. Retry the untouched target; a real edit invalidates the claim.
          if (!active() || transformState.invalidated) return false;
        } while (pendingEvents);
        if (!transformState.transformed || transformState.invalidated || !active()) return false;
        remaining.delete(file);
        // The target's source version changed. Keep all unchanged peer parses,
        // but force a fresh read of this note at the final verification.
        snapshot.versionsByFile.delete(file);
        snapshot.sourcesByFile.delete(file);
        initial = await readFreshSnapshot(snapshot, repairMembers);
        if (!initial || !active() || initial.epoch !== claim.epoch) return false;
        if (!initial.complete) {
          claim.failureMessage = blockerFeedback(initial);
          return false;
        }
      }

      for (const file of claim.replacementIds.keys()) {
        initial.versionsByFile.delete(file);
        initial.sourcesByFile.delete(file);
      }
      const finalSnapshot = await readFreshSnapshot(initial, repairMembers);
      await settleEvents();
      if (!finalSnapshot || !finalSnapshot.complete || !active() || finalSnapshot.epoch !== claim.epoch) return false;
      if (finalSnapshot.idsByFile.get(claim.keeper) !== claim.id
        || finalSnapshot.sourcesByFile.get(claim.keeper) !== keeperSourceAtStart) return false;
      for (const [file, replacement] of claim.replacementIds) {
        if (!isCurrentFile(file)
          || finalSnapshot.idsByFile.get(file) !== replacement
          || finalSnapshot.sourcesByFile.get(file) !== claim.sourceStates.get(file)?.expectedSource
          || !sameFiles(finalSnapshot.byId.get(replacement), [file])) return false;
      }
      claim.snapshot = finalSnapshot;
      syncIndexedId(finalSnapshot, claim.id);
      return (finalSnapshot.byId.get(claim.id)?.length ?? 0) < 2;
    };

    function startRepair(session: NoticeSession, keepPath: string): Promise<boolean> {
      if (disposed || !session.valid || liveNotices.get(session.id) !== session || repairClaims.has(session.id)) {
        return Promise.resolve(false);
      }
      const keeper = session.choices.get(keepPath);
      if (!keeper) return Promise.resolve(false);
      const claim: RepairClaim = {
        id: session.id,
        members: [...session.members],
        keeper,
        epoch: vaultEpoch,
        snapshot: session.snapshot,
        replacementIds: new Map(),
        sourceStates: new Map(),
        savedCopies: 0,
      };
      // The claim and write registry cover one Obsidian App; separate Apps sharing a vault folder are unsupported.
      // Claim synchronously before performRepair reaches its first await.
      repairClaims.set(session.id, claim);
      supersedeSession(session);
      const task = (async () => {
        let completed = false;
        try {
          completed = await performRepair(claim);
          if (!completed || disposed) return false;
          const repaired = [...claim.replacementIds.keys()];
          if (repaired.length === 1) notify.ok(`${repaired[0].path} now has its own ID`);
          else if (repaired.length > 1) notify.ok(`${repaired.length} copies now have new IDs`);
          const keeperSource = claim.snapshot.sourcesByFile.get(claim.keeper);
          if (keeperSource !== undefined) {
            const keeperFrontmatter = parseSourceFrontmatter(keeperSource).frontmatter;
            const canonicalId = idValue(keeperFrontmatter?.["molbio_id"]);
            const legacyId = idValue(keeperFrontmatter?.["molbio-id"]);
            if (canonicalId && legacyId && canonicalId !== legacyId) {
              notify.warn(`${displayName(claim.keeper)} has conflicting molbio_id and molbio-id values`);
            }
          }
          return true;
        } finally {
          for (const [file, state] of claim.sourceStates) {
            if (activeRepairTransforms.get(file) === state) activeRepairTransforms.delete(file);
          }
          if (repairClaims.get(claim.id) === claim) repairClaims.delete(claim.id);
          if (completed && latestSnapshot === claim.snapshot) {
            for (const file of [...latestSnapshot.sourcesByFile.keys()]) {
              const id = latestSnapshot.idsByFile.get(file);
              if (!id || (latestSnapshot.byId.get(id)?.length ?? 0) <= 1) {
                latestSnapshot.sourcesByFile.delete(file);
              }
            }
          }
          if (!disposed && !completed) {
            try {
              await refreshDuplicateNotices(claim.id);
            } catch (error) {
              console.error("MolBio duplicate id refresh failed", error);
            }
          }
        }
      })();
      failureFeedbackByPromise.set(task, () => claim.savedCopies > 0
        ? `Duplicate ID repair stopped after saving ${claim.savedCopies} ${claim.savedCopies === 1 ? "copy" : "copies"}. ${claim.failureMessage ?? "The notes changed. Review the notes and try again"}`
        : claim.failureMessage ?? "Duplicate ID repair was skipped because the notes changed");
      return task;
    }

    let noticeScanRunning = false;
    let fullRefreshRequested = false;

    const scheduleNoticeFlush = (delay = Math.max(0, options.batchWindowMs ?? 450)): void => {
      if (disposed || noticeScanRunning || noticeTimer !== undefined) return;
      noticeTimer = setTimeout(() => {
        noticeTimer = undefined;
        void flushNotices();
      }, delay);
    };

    const scheduleIdCheck = (id: string | null | undefined): void => {
      if (!id) return;
      pendingIdChecks.add(id);
      scheduleNoticeFlush();
    };

    const flushNotices = async (): Promise<void> => {
      if (disposed || noticeScanRunning) return;
      const all = fullRefreshRequested;
      fullRefreshRequested = false;
      const candidates = [...pendingIdChecks].filter(id => (index.byId.get(id)?.size ?? 0) > 1 || liveNotices.has(id));
      pendingIdChecks.clear();
      if (!all && !candidates.length) return;
      noticeScanRunning = true;
      try {
        const snapshot = await readFreshSnapshot();
        if (disposed) return;
        if (!snapshot || snapshot.epoch !== vaultEpoch) {
          fullRefreshRequested ||= all;
          for (const id of candidates) pendingIdChecks.add(id);
          return;
        }
        applySnapshotToIndex(snapshot);
        const ids = all ? new Set([...liveNotices.keys(), ...snapshot.byId.keys()]) : candidates;
        for (const id of ids) {
          if (repairClaims.has(id)) continue;
          const members = snapshot.byId.get(id) ?? [];
          if (members.length > 1) showGroupNotice(id, members, snapshot);
          else if (snapshot.complete) supersedeNotice(id);
        }
      } finally {
        noticeScanRunning = false;
        if (fullRefreshRequested || pendingIdChecks.size) scheduleNoticeFlush(Math.min(40, Math.max(0, options.batchWindowMs ?? 40)));
      }
    };

    // Folder delivery during startup can invalidate a scan hundreds of times.
    // The active scan owns the retry; later events only request the newest epoch.
    const refreshAllDuplicateNotices = (): void => {
      fullRefreshRequested = true;
      if (noticeTimer === undefined) void flushNotices();
    };

    const refreshDebounceMs = options.batchWindowMs !== undefined
      ? Math.min(80, Math.max(0, options.batchWindowMs))
      : 80;
    const pendingRefreshes = new Map<TFile, { timer: ReturnType<typeof setTimeout>; previousId: string | null }>();

    const cancelPendingRefresh = (file: TFile): void => {
      const pending = pendingRefreshes.get(file);
      if (!pending) return;
      clearTimeout(pending.timer);
      pendingRefreshes.delete(file);
    };

    const refreshFileIdentity = (file: TFile, previousId: string | null): void => {
      void readSource(file, false).then((source) => {
        if (disposed || !isCurrentFile(file)) return;
        let id: string | null = null;
        if (source !== null) {
          const parsed = parseSourceFrontmatter(source);
          if (!parsed.present || parsed.frontmatter) id = sourceId(source, parsed.frontmatter)?.id ?? null;
        }
        index.set(file.path, id);
        scheduleIdCheck(previousId);
        scheduleIdCheck(id);
      });
    };

    const scheduleRefreshFileIdentity = (file: TFile, previousId: string | null): void => {
      const existing = pendingRefreshes.get(file);
      const retainedPreviousId = existing ? existing.previousId : previousId;
      if (existing) clearTimeout(existing.timer);
      const timer = setTimeout(() => {
        pendingRefreshes.delete(file);
        if (disposed || !isCurrentFile(file)) return;
        refreshFileIdentity(file, retainedPreviousId);
      }, refreshDebounceMs);
      pendingRefreshes.set(file, { timer, previousId: retainedPreviousId });
    };

    const processExternalFileChange = (file: TFile): void => {
      const previousId = index.byPath.get(file.path) ?? null;
      vaultEpoch++;
      supersedeNoticesForFile(file);
      scheduleRefreshFileIdentity(file, previousId);
    };

    const suppressConfirmedRepairEvent = (file: TFile): boolean => {
      const state = activeRepairTransforms.get(file);
      if (!state || state.expectedSource === undefined) return false;

      let check: Promise<void>;
      check = readSource(file, true).then((source) => {
        if (source === state.expectedSource || state.invalidated) return;
        state.invalidated = true;
        processExternalFileChange(file);
      }).finally(() => {
        state.eventChecks.delete(check);
      });
      state.eventChecks.add(check);
      return true;
    };

    const context: DuplicateIdContext = {
      generateId() {
        return createFreshId(index, reservedIds);
      },
      finishCopy(file, id) {
        cancelPendingRefresh(file);
        index.set(file.path, id);
        scheduleIdCheck(id);
      },
      failCopy(file) {
        if (!file) return;
        cancelPendingRefresh(file);
        refreshFileIdentity(file, index.byPath.get(file.path) ?? null);
      },
    };
    activeContexts.set(app, context);

    const createRef = app.vault.on("create", (abstractFile) => {
      const path = abstractFile.path;
      index.updateExportMarker(path, true);
      if (!(abstractFile instanceof TFile)) {
        vaultEpoch++;
        scheduleIdCheck(index.byPath.get(path));
        refreshAllDuplicateNotices();
        return;
      }
      vaultEpoch++;
      cancelPendingRefresh(abstractFile);
      const explicitCopy = expectedCopyPaths.get(app)?.has(path) ?? false;
      if (!explicitCopy) scheduleRefreshFileIdentity(abstractFile, null);
    });
    const modifyRef = app.vault.on("modify", (abstractFile) => {
      if (!(abstractFile instanceof TFile)) return;
      if (suppressConfirmedRepairEvent(abstractFile)) return;
      processExternalFileChange(abstractFile);
    });
    const changedRef = app.metadataCache.on("changed", (file) => {
      if (!(file instanceof TFile)) return;
      if (suppressConfirmedRepairEvent(file)) return;
      processExternalFileChange(file);
    });
    const deleteRef = app.vault.on("delete", (abstractFile) => {
      const path = abstractFile.path;
      vaultEpoch++;
      if (abstractFile instanceof TFile) {
        cancelPendingRefresh(abstractFile);
        supersedeNoticesForFile(abstractFile);
      }
      const id = index.byPath.get(path) ?? null;
      index.remove(path);
      index.updateExportMarker(path, false);
      if (path.slice(path.lastIndexOf("/") + 1).toLowerCase() === "ro-crate-metadata.json") {
        refreshAllDuplicateNotices();
      }
      scheduleIdCheck(id);
    });
    const renameRef = app.vault.on("rename", (abstractFile, oldPath) => {
      vaultEpoch++;
      const oldId = index.byPath.get(oldPath) ?? null;
      if (abstractFile instanceof TFile) {
        cancelPendingRefresh(abstractFile);
        supersedeNoticesForFile(abstractFile);
      }
      index.remove(oldPath);
      index.updateExportMarker(oldPath, false);
      index.updateExportMarker(abstractFile.path, true);
      if (!(abstractFile instanceof TFile)) {
        refreshAllDuplicateNotices();
        return;
      }
      refreshFileIdentity(abstractFile, oldId);
    });

    let cancelStartupIdle: (() => void) | undefined;
    unregister = () => {
      app.vault.offref(createRef);
      app.vault.offref(modifyRef);
      app.vault.offref(deleteRef);
      app.vault.offref(renameRef);
      app.metadataCache.offref(changedRef);
      cancelStartupIdle?.();
      cancelStartupIdle = undefined;
      for (const pending of pendingRefreshes.values()) clearTimeout(pending.timer);
      pendingRefreshes.clear();
      if (noticeTimer !== undefined) clearTimeout(noticeTimer);
      for (const session of [...liveNotices.values()]) supersedeSession(session);
      pendingIdChecks.clear();
      liveNotices.clear();
      repairClaims.clear();
      reservedIds.clear();
      latestSnapshot = null;
      if (activeContexts.get(app) === context) activeContexts.delete(app);
    };

    // Defer initial duplicate-ID scan until idle on live vaults so startup avoids blocking reads.
    if (options.batchWindowMs !== undefined) {
      refreshAllDuplicateNotices();
    } else {
      const idleScope = globalThis as typeof globalThis & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
        cancelIdleCallback?: (id: number) => void;
      };
      if (typeof idleScope.requestIdleCallback === "function") {
        const idleId = idleScope.requestIdleCallback(() => {
          cancelStartupIdle = undefined;
          if (!disposed) refreshAllDuplicateNotices();
        }, { timeout: 1500 });
        cancelStartupIdle = () => idleScope.cancelIdleCallback?.(idleId);
      } else {
        const timerId = setTimeout(() => {
          cancelStartupIdle = undefined;
          if (!disposed) refreshAllDuplicateNotices();
        }, 250);
        cancelStartupIdle = () => clearTimeout(timerId);
      }
    }
  };
  app.workspace.onLayoutReady(() => {
    if (disposed) return;
    if (repairWrites.size === 0) {
      initialize();
      return;
    }
    void waitForRepairWrites(app).then(() => {
      if (!disposed) initialize();
    });
  });
  return () => {
    disposed = true;
    unregister?.();
  };
}

function createFreshId(index: NotebookIdIndex, reservedIds: Set<string> = new Set()): string {
  let id = createMolBioId("mbp");
  while (index.byId.has(id) || reservedIds.has(id)) id = createMolBioId("mbp");
  reservedIds.add(id);
  return id;
}

function createFreshIdFromSnapshot(snapshot: {
  byId: Map<string, TFile[]>;
}, reservedIds: Set<string>): string {
  let id = createMolBioId("mbp");
  while (snapshot.byId.has(id) || reservedIds.has(id)) id = createMolBioId("mbp");
  reservedIds.add(id);
  return id;
}

function localDate(date: Date): string {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}
