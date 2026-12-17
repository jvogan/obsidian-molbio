import { setTooltip, type App, type TFile, type EventRef } from "obsidian";
import {
  absorbNotebookEvidenceReference,
  evidenceReviewLabel,
  isGeneratedEvidenceReport,
  mergeNotebookEvidenceReferences,
  notebookArtifactReferences,
  notebookEvidenceKey,
  NotebookEvidenceReadError,
  notebookEvidenceReader,
  resolveNotebookEvidenceFile,
  summarizeNotebookEvidence,
  type NotebookEvidenceItem,
  type NotebookEvidenceReference,
} from "../notebook-evidence-matrix";
import { computeDirectVerificationEvidenceHash } from "../plasmid/identity";
import { SANGER_VERIFICATION_EVIDENCE_VERSION } from "../plasmid/sanger-msa";
import { readCloningNoteMetadata } from "../cloning-note-metadata";
import { AUTHORITATIVE_ARTIFACT_READ_TIMEOUT_MS, MAX_AUTHORITATIVE_ARTIFACT_BYTES, readVaultBinaryWithTimeout } from "../notebook-artifact-inbox";
import { computeVaultRevision } from "../vault-revision";
import { notify } from "../util/notify";
import { parseSourceFrontmatter } from "../util/source-frontmatter";
import { msaReviewState, msaReviewRecords, msaRecordReference, readBuiltAgainstPaths, readFlatMsaSnapshot, readMolBioFrontmatterRecord, readVerificationsList } from "../vault-metadata";
import { openMolBioNote } from "./molbio-note-navigation";
import { MolBioModal } from "./molbio-modal";
import { entryScope } from "./notebook-entry-scope";
import { hasPlasmidBlock } from "../plasmid/feature-yaml";
import { compareDirectReviewReference } from "./notebook-direct-review";
import { loadSangerReviewEvidenceHashes, sangerReferenceFingerprints } from "./sanger-msa/sanger-msa-document";
import { findWorkbenchRelationFile } from "./molecular-workbench-relations";

export interface NotebookEvidenceNote {
  path: string;
  frontmatter?: Record<string, unknown>;
  content?: string;
}

/** One project's evidence: a file counts once however many of its notes record it, and `linked` adds files found outside their properties. */
export interface NotebookEvidenceScope {
  linked: readonly NotebookEvidenceReference[];
  /** The project's note and its entries as of the last `refresh`: an entry can leave or join the project while its Evidence is open. */
  members?: readonly TFile[];
  /** Constructs linked from the project or its entries. Their saved reviews contribute evidence, too. */
  constructs?: readonly TFile[];
  inScope?(path: string): boolean;
  /** Paths of the linked notes and files whose change can change this scope although no listed record names them, such as a construct that has not recorded a file yet. */
  dependencies?: ReadonlySet<string>;
  /** Whether a change to this note can make it an entry of the project. */
  admits?(path: string): boolean;
  /** Read `members`, `linked` and `dependencies` again from the notes that own the links; called before every check so a recheck never uses an old snapshot. */
  refresh?(): void;
}

export function notebookForwardReviews(app: App, files: readonly TFile[]): Map<string, string[]> {
  const reviews = new Map<string, string[]>();
  for (const file of files) {
    for (const reference of readBuiltAgainstPaths(app, file)) {
      reviews.set(reference, [...reviews.get(reference) ?? [], file.path]);
    }
  }
  return reviews;
}

function evidenceForwardReviews(app: App): Map<string, string[]> {
  const inScope = entryScope(app);
  return notebookForwardReviews(app, (app.vault.getMarkdownFiles?.() ?? app.vault.getFiles?.() ?? [])
    .filter(file => file.extension.toLowerCase() === "md" && inScope(file.path)));
}

function linkedEvidenceReviews(
  app: App, note: NotebookEvidenceNote, forward: ReadonlyMap<string, readonly string[]>, scope?: NotebookEvidenceScope,
): Array<[string, string]> {
  const file = resolveNotebookEvidenceFile(app, note.path, note.path);
  if (!file) return [];
  const reviews: Array<[string, string]> = [...new Set([
    ...readVerificationsList(app, file, note.frontmatter).msaPaths, ...forward.get(note.path) ?? [],
  ])].map(path => {
    const review = resolveNotebookEvidenceFile(app, path, note.path);
    const targets = review ? readBuiltAgainstPaths(app, review) : [];
    return [path, targets.includes(note.path) ? note.path : targets[0] ?? note.path];
  });
  for (const reference of readBuiltAgainstPaths(app, file)) reviews.push([note.path, reference]);
  return reviews.filter(([review, reference]) => !scope?.inScope || scope.inScope(review) && scope.inScope(reference));
}

/** Saved alignments the project's entries link to, each with the construct it was built against: they are reviewed like the ones a note records. */
function scopedAlignmentReviews(app: App, scope: NotebookEvidenceScope | undefined, notePath: string): Array<[string, string]> {
  return (scope?.linked ?? []).flatMap((reference): Array<[string, string]> => {
    const file = resolveNotebookEvidenceFile(app, reference.path, reference.owner ?? notePath);
    if (!file) return [];
    return readBuiltAgainstPaths(app, file).filter(path => !scope?.inScope || scope.inScope(file.path) && scope.inScope(path))
      .map(path => [file.path, path]);
  });
}

function evidenceReferences(
  app: App, note: NotebookEvidenceNote,
  reviews: ReadonlyArray<[string, string]>,
  currentReview: (path: string, reference: string, hash: string) => boolean = () => false,
  directReferenceState?: boolean,
  includeArtifacts = true,
  merge = true,
): NotebookEvidenceReference[] {
  const { path, frontmatter } = note;
  const references = includeArtifacts ? notebookArtifactReferences(frontmatter, note.content) : [];
  const addReview = (sourcePath: string, reviewed: boolean, revision?: string, current = true, reviewId?: string, alignment?: string) => {
    const owner = alignment ?? path;
    const file = resolveNotebookEvidenceFile(app, sourcePath, owner);
    references.push({
      name: file?.name ?? sourcePath, path: sourcePath, owner, reviewed,
      ...(revision && (current ? { reviewRevisions: [revision] } : { hashes: [revision] })),
      ...(reviewId ? { reviewIds: [reviewId] } : {}),
      ...(reviewed && !alignment ? { directReviewOwner: owner } : {}),
    });
  };
  const direct = readMolBioFrontmatterRecord(frontmatter).verification;
  if (direct?.traceFile) {
    const tracePath = resolveNotebookEvidenceFile(app, direct.traceFile, path)?.path ?? direct.traceFile;
    const reviewed = !!direct.verifiedAt && (direct.status === "verified" || direct.status === "warning");
    const sources = direct.reviewedSources?.filter(item => item.path === tracePath && item.kind === "binary") ?? [];
    if (!sources.length) addReview(direct.traceFile, reviewed);
    for (const source of sources) {
      addReview(direct.traceFile, reviewed, source.revision, reviewed && directReferenceState === true && sources.length === 1);
      if (directReferenceState === false) references[references.length - 1].reviewReferenceChanged = true;
    }
  }
  for (const [reviewPath, referencePath] of reviews) {
    const review = resolveNotebookEvidenceFile(app, reviewPath, path);
    const cached = review && app.metadataCache.getFileCache(review)?.frontmatter;
    const fields = cached ?? (reviewPath === path ? frontmatter : undefined);
    const records = fields ? msaReviewRecords(fields) : [];
    for (const record of records.length ? records : [undefined]) {
      if (record && records.length > 1 && msaRecordReference(app, reviewPath, record) !== referencePath) continue;
      const snapshot = record && readFlatMsaSnapshot(record);
      const reviewed = snapshot?.status === "verified" || snapshot?.status === "warning";
      const current = reviewed && !!snapshot?.evidenceHash && currentReview(reviewPath, referencePath, snapshot.evidenceHash);
      const reviewId = review && snapshot?.evidenceHash ? JSON.stringify([review.path, snapshot.evidenceHash]) : undefined;
      if (reviewPath !== path) {
        references.push({ name: review?.name ?? reviewPath, path: reviewPath, reviewed, currentAlignmentReview: current, ...(reviewId ? { reviewIds: [reviewId] } : {}) });
      }
      for (const source of snapshot?.reviewedSources ?? []) {
        if (source.path !== reviewPath && source.path !== referencePath) {
          addReview(source.path, reviewed, source.revision, current, reviewId, reviewPath);
        }
      }
    }
  }
  return merge ? mergeNotebookEvidenceReferences(app, references, path) : references;
}

/** Whether the notes, or the files their scope links, record any evidence at all. */
export function hasNotebookEvidence(app: App, notes: readonly NotebookEvidenceNote[], scope?: NotebookEvidenceScope): boolean {
  if (scope?.linked.length) return true;
  const forward = evidenceForwardReviews(app);
  return [...notes, ...(scope?.constructs ?? []).map(file => ({ path: file.path, frontmatter: app.metadataCache.getFileCache(file)?.frontmatter }))]
    .some(note => evidenceReferences(app, note, linkedEvidenceReviews(app, note, forward, scope)).length > 0);
}

async function boundedEvidenceCheck<T>(run: (signal: AbortSignal) => Promise<T>, superseded?: AbortSignal): Promise<T | undefined> {
  // An adapter read can stall even if the alignment checker accepts a signal.
  // Release the caller at the deadline and tell the checker to discard late work.
  const controller = new AbortController();
  if (superseded?.aborted) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: () => void = () => {};
  try {
    return await Promise.race([
      new Promise<undefined>(resolve => {
        stop = () => {
          resolve(undefined);
          controller.abort();
        };
        superseded?.addEventListener("abort", stop, { once: true });
        timer = setTimeout(stop, AUTHORITATIVE_ARTIFACT_READ_TIMEOUT_MS);
      }),
      run(controller.signal),
    ]);
  } finally {
    clearTimeout(timer);
    superseded?.removeEventListener("abort", stop);
  }
}

export async function checkNotebookAlignments(
  app: App, paths: Iterable<string>, onResult: (path: string, evidence: Awaited<ReturnType<typeof loadSangerReviewEvidenceHashes>> | undefined) => void,
  signal?: AbortSignal,
): Promise<void> {
  const queue = new Set(paths).values();
  const guarded = containedApp(app);
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (const path of queue) {
      if (signal?.aborted) return;
      const evidence = await boundedEvidenceCheck(check => loadSangerReviewEvidenceHashes(guarded, [path], check), signal)
        .catch(() => undefined);
      if (!signal?.aborted) onResult(path, evidence);
    }
  }));
}

/** Each saved direct review, checked as the project's work queue checks it (`checkDirectReview`), four at a time. A check that fails or runs out of time reads "unreadable", never "current"; none is reported once `signal` has aborted. */
export async function checkNotebookDirectReviews(
  app: App, notes: Iterable<NotebookEvidenceNote>, onResult: (path: string, state: DirectReviewCheck) => void, signal?: AbortSignal,
): Promise<void> {
  const queue = new Set(notes).values();
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (const note of queue) {
      if (signal?.aborted) return;
      const state = await checkDirectReview(app, note, signal).catch(() => undefined);
      if (!signal?.aborted) onResult(note.path, state ?? "unreadable");
    }
  }));
}

/** Evidence is read and opened only for a file whose real path is inside the vault, as Relations does; a vault with no filesystem has nothing to leave. */
function vaultContainment(app: App, signal?: AbortSignal): ((file: TFile) => Promise<boolean>) | undefined {
  if (typeof (app.vault?.adapter as { getBasePath?: unknown } | undefined)?.getBasePath !== "function") return undefined;
  return async file => (await boundedEvidenceCheck(() => findWorkbenchRelationFile(app, file.path), signal).catch(() => null)) === file;
}

/** The app as the alignment checker sees it: a file whose real path leaves the vault cannot be read through it, whichever read the checker makes. */
export function containedApp(app: App, inScope?: (path: string) => boolean): App {
  const contained = vaultContainment(app);
  if (!contained && !inScope) return app;
  const method = (target: object, key: string | symbol) => {
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  };
  const read = (name: "read" | "cachedRead" | "readBinary") => async (file: TFile) => {
    if (inScope && !inScope(file.path) || contained && !await contained(file)) {
      throw new Error(`${file.path} is outside the evidence scope.`);
    }
    return (app.vault[name] as (file: TFile) => Promise<unknown>).call(app.vault, file);
  };
  const vault = new Proxy(app.vault, { get: (target, key) => key === "read" || key === "cachedRead" || key === "readBinary" ? read(key) : method(target, key) });
  return new Proxy(app, { get: (target, key) => key === "vault" ? vault : method(target, key) });
}

/** Use the same vault and project boundaries when opening a file from an evidence action. */
export async function canOpenEvidenceFile(app: App, file: TFile, inScope?: (path: string) => boolean): Promise<boolean> {
  const contained = vaultContainment(app);
  return (!inScope || inScope(file.path)) && app.vault.getAbstractFileByPath(file.path) === file
    && (!contained || await contained(file));
}

async function readEvidenceText(app: App, file: TFile, signal?: AbortSignal): Promise<string | undefined> {
  const contained = vaultContainment(app, signal);
  if (contained && !await contained(file)) return;
  const { path, stat: { mtime, size } } = file;
  const text = await boundedEvidenceCheck(() => app.vault.read(file), signal).catch(() => undefined);
  if (file.path === path && app.vault.getAbstractFileByPath(path) === file
    && file.stat.mtime === mtime && file.stat.size === size) return text;
}

/** Keep the reference and trace bound to the same read across asynchronous checks. */
function watchDirectReviewSources(app: App) {
  const changed = new Set<string>();
  const refs: EventRef[] = [];
  const checks = new Map<string, () => boolean>();
  function record(file: { path: string }, oldPath?: string) {
    changed.add(file.path);
    if (oldPath) changed.add(oldPath);
  }
  return {
    capture(note: NotebookEvidenceNote) {
      const review = readMolBioFrontmatterRecord(note.frontmatter).verification;
      if (!review?.verifiedAt || !review.traceFile) return;
      if (!refs.length && typeof app.vault.on === "function" && typeof app.vault.offref === "function") {
        refs.push(app.vault.on("modify", record), app.vault.on("create", record),
          app.vault.on("delete", record), app.vault.on("rename", record));
      }
      const paths = new Set([note.path, review.traceFile, ...review.reviewedSources?.map(source => source.path) ?? []]);
      const snapshots = [...paths].map(path => {
        const file = resolveNotebookEvidenceFile(app, path, note.path);
        return { path, file, exact: file?.path ?? path, mtime: file?.stat.mtime, size: file?.stat.size };
      });
      checks.set(note.path, () => snapshots.some(({ path, file, exact, mtime, size }) =>
        changed.has(exact) || resolveNotebookEvidenceFile(app, path, note.path) !== file ||
        (file && (file.path !== exact || file.stat.mtime !== mtime || file.stat.size !== size))));
    },
    changed: (path: string) => checks.get(path)?.() ?? false,
    dispose() { for (const ref of refs) if (ref) app.vault.offref(ref); },
  };
}

/**
 * Whether a saved direct review still stands for its reference: the one answer the Evidence list, the project's work queue and the
 * Notebook share. Saving a review rewrites the construct it was made in, so that note's revision cannot be compared; a review kept
 * in its own construct is judged by the fingerprint of the bases and topology it recorded, and one saved without it is historical
 * (`undefined`). Older standalone reports that name an external reference retain their full-source revision check.
 */
async function directReferenceState(app: App, note: NotebookEvidenceNote, signal?: AbortSignal, reportReadError = false, validated?: (path: string) => void): Promise<boolean | undefined> {
  const holder = readMolBioFrontmatterRecord(note.frontmatter);
  const review = holder.verification;
  if (!review?.traceFile || !review.verifiedAt || review.evidenceVersion !== SANGER_VERIFICATION_EVIDENCE_VERSION
    || (review.status !== "verified" && review.status !== "warning")) return;
  if (!review.evidenceHash || review.evidenceHash !== computeDirectVerificationEvidenceHash(review)) return;
  const references = review.reviewedSources?.filter(source => source.kind === "text") ?? [];
  if (references.length !== 1 || signal?.aborted) return;
  const [reference] = references;
  const read = async (file: TFile | null) => {
    const text = file && await readEvidenceText(app, file, signal);
    if (text == null && reportReadError) throw new Error("Could not read the verification reference.");
    return text;
  };
  const recordedFile = resolveNotebookEvidenceFile(app, reference.path, note.path);
  const here = resolveNotebookEvidenceFile(app, note.path, note.path);
  const keyed = Object.prototype.hasOwnProperty.call(note.frontmatter ?? {}, "molbio-verification-reference-fingerprint");
  if (reference.path === note.path) {
    const text = await read(here);
    if (text == null) return;
    const actualId = readMolBioFrontmatterRecord(parseSourceFrontmatter(text).frontmatter).molbioId;
    if (review.referenceId && review.referenceId !== actualId) return false;
    validated?.(note.path);
    return compareDirectReviewReference(review, text);
  }
  // A moved construct keeps its own identity. A second file occupying the saved path makes
  // the relationship ambiguous. Its old revision must never validate the construct here.
  const holderText = await read(here);
  if (holderText == null || signal?.aborted) return;
  const holderId = readMolBioFrontmatterRecord(parseSourceFrontmatter(holderText).frontmatter).molbioId;
  const construct = hasPlasmidBlock(holderText) || note.frontmatter?.["molbio-kind"] === "plasmid";
  if (construct || (review.referenceId && review.referenceId === holderId)) {
    if (!review.referenceId || !holderId || !keyed || compareDirectReviewReference(review, holderText) !== true) return false;
    if (review.referenceId === holderId) { validated?.(note.path); return !recordedFile; }
  }
  const text = await read(recordedFile);
  if (text == null) return;
  const actualId = readMolBioFrontmatterRecord(parseSourceFrontmatter(text).frontmatter).molbioId;
  if (review.referenceId && (construct || actualId) && review.referenceId !== actualId) return false;
  if (recordedFile) validated?.(recordedFile.path);
  return keyed ? compareDirectReviewReference(review, text) : computeVaultRevision(text) === reference.revision || undefined;
}

function evidenceReader(app: App, recheck?: TFile, inScope?: (path: string) => boolean, signal?: AbortSignal) {
  const contained = vaultContainment(app, signal);
  return notebookEvidenceReader(app, async file => {
    if (file.stat.size > MAX_AUTHORITATIVE_ARTIFACT_BYTES) throw new NotebookEvidenceReadError("too large");
    try {
      return await readVaultBinaryWithTimeout(() => app.vault.readBinary(file), file, file.path, AUTHORITATIVE_ARTIFACT_READ_TIMEOUT_MS, signal);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Cannot register artifact: authoritative read timed out for ")) {
        throw new NotebookEvidenceReadError("timed out");
      }
      throw error;
    }
  }, recheck, inScope ? async file => inScope(file.path) && (!contained || await contained(file)) : contained);
}

export async function loadNotebookEvidence(
  app: App, notes: readonly NotebookEvidenceNote[], recheck?: TFile, scope?: NotebookEvidenceScope,
) {
  const guard = watchDirectReviewSources(app);
  try { return await readNotebookEvidence(app, notes, guard, recheck, scope); }
  finally { guard.dispose(); }
}

async function readNotebookEvidence(
  app: App, notes: readonly NotebookEvidenceNote[], guard: ReturnType<typeof watchDirectReviewSources>, recheck?: TFile, scope?: NotebookEvidenceScope,
) {
  const refreshesScope = !!scope?.refresh;
  scope?.refresh?.();
  const read = evidenceReader(app, recheck, scope?.inScope);
  const forward = evidenceForwardReviews(app);
  const snapshots = new Map(notes.map(note => [note.path, note]));
  const memberPaths = new Set(scope?.members?.map(file => file.path) ?? notes.map(note => note.path));
  const inputs = !scope ? notes.map(note => ({ note, member: true, links: [] as NotebookEvidenceReference[] }))
    : [...new Set([...memberPaths, ...scope.constructs?.map(file => file.path) ?? []])].map(path => {
    const file = resolveNotebookEvidenceFile(app, path, path);
    return {
      note: (!refreshesScope && snapshots.get(path)) || { path, frontmatter: file ? app.metadataCache.getFileCache(file)?.frontmatter : undefined },
      member: memberPaths.has(path),
      links: [] as NotebookEvidenceReference[],
    };
  });
  for (const { note } of inputs) guard.capture(note);
  const groupsByPath = new Map(inputs.map(input => [input.note.path, input]));
  for (const link of scope?.linked ?? []) {
    const group = groupsByPath.get(link.owner ?? "") ?? inputs[0];
    group?.links.push(link);
  }
  const preparedReviews = inputs.map(({ note, links }) => ({
    own: linkedEvidenceReviews(app, note, forward, scope),
    linked: scopedAlignmentReviews(app, scope && { ...scope, linked: links }, note.path),
  }));
  const reviews = preparedReviews.flatMap(group => [...group.own, ...group.linked]);
  const guarded = containedApp(app, scope?.inScope);
  const evidenceByPath = new Map([...new Set(reviews.map(([path]) => path))].map(path =>
    [path, boundedEvidenceCheck(signal => loadSangerReviewEvidenceHashes(guarded, [path], signal))] as const));
  const current = new Map<string, Set<string>>();
  await Promise.all(reviews.map(async ([review, reference]) => {
    const key = JSON.stringify([review, reference]);
    if (current.has(key)) return;
    const hashes = new Set<string>();
    current.set(key, hashes);
    const evidence = await evidenceByPath.get(review);
    if (!evidence?.sourceEvidenceHashes?.size) return;
    const file = resolveNotebookEvidenceFile(app, reference, reference);
    const reviewFile = resolveNotebookEvidenceFile(app, review, reference);
    const fields = reviewFile && app.metadataCache.getFileCache(reviewFile)?.frontmatter;
    if (!file || !fields) return;
    const text = await readEvidenceText(app, file);
    if (text == null) return;
    const fingerprints = sangerReferenceFingerprints(text, reference);
    for (const record of msaReviewRecords(fields)) {
      const snapshot = readFlatMsaSnapshot(record);
      if (!snapshot?.evidenceHash || !snapshot.reviewedReferenceFingerprint
        || !evidence.sourceEvidenceHashes.has(snapshot.evidenceHash)) continue;
      const state = msaReviewState(app, review, reference, undefined, () => fingerprints, evidence, snapshot.blockId);
      if (state === "verified" || state === "warning") hashes.add(snapshot.evidenceHash);
    }
  }));
  const prepared = await Promise.all(inputs.map(async ({ note: snapshot, member, links }, index) => {
    const note: NotebookEvidenceNote = { ...snapshot };
    if (note.content === undefined && isGeneratedEvidenceReport(note.frontmatter)) {
      const file = resolveNotebookEvidenceFile(app, note.path, note.path);
      if (file) note.content = await readEvidenceText(app, file);
    }
    const direct = readMolBioFrontmatterRecord(note.frontmatter).verification;
    const scopedOut = direct?.reviewedSources?.some(({ path }) =>
      scope?.inScope?.(resolveNotebookEvidenceFile(app, path, note.path)?.path ?? path) === false);
    let referenceUnreadable = false;
    const directCurrent = scopedOut ? undefined : await directReferenceState(app, note, undefined, true).catch(() => {
      referenceUnreadable = true;
      return undefined;
    });
    const checked = (path: string, target: string, hash: string) => current.get(JSON.stringify([path, target]))?.has(hash) ?? false;
    const references = evidenceReferences(app, note, preparedReviews[index].own, checked, directCurrent, member, !scope);
    if (referenceUnreadable) {
      for (const ref of references) if (ref.directReviewOwner) ref.directReferenceUnreadable = true;
    }
    const alignments = evidenceReferences(app, { path: note.path }, preparedReviews[index].linked, checked, undefined, false, false);
    for (const ref of alignments) {
      const owner = links.find(link => resolveNotebookEvidenceFile(app, link.path, link.owner ?? note.path)?.path === ref.path)?.owner;
      ref.owner ??= owner;
    }
    return { note, member, references: [...references, ...alignments, ...links.map(ref => ({ ...ref }))].filter(ref => {
      const file = resolveNotebookEvidenceFile(app, ref.path, ref.owner ?? note.path);
      return !file || scope?.inScope?.(file.path) !== false;
    }) };
  }));
  if (scope) {
    // Keep one row for the alignment and one for each of its files, however
    // many project entries link it. Direct reviews of separate constructs
    // keep their own standing when the same trace was used more than once.
    const listed = new Map<string, NotebookEvidenceReference[]>();
    const once = (rowsByFile: typeof listed, note: NotebookEvidenceNote, reference: NotebookEvidenceReference) => {
      const key = notebookEvidenceKey(app, reference.path, reference.owner ?? note.path);
      if (!key) return true;
      const rows = rowsByFile.get(key) ?? [];
      const previous = rows.find(row =>
        (!row.directReviewOwner || !reference.directReviewOwner || row.directReviewOwner === reference.directReviewOwner)
        && !(row.directReviewOwner && reference.reviewIds?.length || reference.directReviewOwner && row.reviewIds?.length));
      if (previous) {
        absorbNotebookEvidenceReference(previous, reference);
        return false;
      }
      reference.repeat = rows.length > 0;
      rows.push(reference);
      rowsByFile.set(key, rows);
      return true;
    };
    const traceGroups = new Map<string, typeof prepared[number]>();
    for (const [index, { note, member, links }] of inputs.entries()) {
      if (!member) continue;
      for (const link of links) {
        const key = notebookEvidenceKey(app, link.path, link.owner ?? note.path);
        if (key && /\.(ab1|abi|scf)$/i.test(key) && !traceGroups.has(key)) traceGroups.set(key, prepared[index]);
      }
    }
    const directOwners = new Map<string, Set<string>>();
    for (const { note, references } of prepared) for (const ref of references) {
      const key = notebookEvidenceKey(app, ref.path, ref.owner ?? note.path);
      if (key && ref.directReviewOwner) {
        const owners = directOwners.get(key) ?? new Set<string>();
        owners.add(ref.directReviewOwner);
        directOwners.set(key, owners);
      }
    }
    for (const group of prepared) {
      const local: typeof listed = new Map();
      group.references = group.references.filter(reference => once(local, group.note, reference));
      group.references = group.references.filter(ref => {
        const key = ref.directReviewOwner && notebookEvidenceKey(app, ref.path, ref.owner ?? group.note.path);
        const entry = key && directOwners.get(key)?.size === 1 ? traceGroups.get(key) : undefined;
        if (!entry || entry === group) return true;
        entry.references.push(ref);
        return false;
      });
    }
    for (const group of prepared) {
      group.references = group.references.filter(reference => once(listed, group.note, reference));
    }
  }
  const groups = await Promise.all(prepared.filter(({ member, references }) => member || references.length).map(async ({ note, references }) =>
    ({ note, items: await Promise.all(references.map(reference => read(reference, reference.owner ?? note.path))) })));
  for (const { items } of groups) for (const item of items) {
    if (item.reference.directReviewOwner && guard.changed(item.reference.directReviewOwner)) {
      item.reference.directReferenceUnreadable = true;
      item.reviewMatches = false;
    }
  }
  return groups;
}

/** What the check Evidence makes finds for a note's saved direct review: the trace and reference are the ones reviewed, they are not (or the review predates what it can check), or the reviewed trace could not be read. */
export type DirectReviewCheck = "current" | "earlier" | "unreadable";

export async function checkDirectReview(app: App, note: NotebookEvidenceNote, signal?: AbortSignal): Promise<DirectReviewCheck> {
  return (await inspectDirectReview(app, note, signal)).state;
}

export async function inspectDirectReview(app: App, note: NotebookEvidenceNote, signal?: AbortSignal):
Promise<{ state: DirectReviewCheck; referencePath?: string }> {
  let referencePath: string | undefined;
  const state = await checkDirectSources(app, note, signal, path => { referencePath = path; });
  return state === "current" ? { state, referencePath } : { state };
}

async function checkDirectSources(app: App, note: NotebookEvidenceNote, signal: AbortSignal | undefined,
  validated: (path: string) => void): Promise<DirectReviewCheck> {
  const review = readMolBioFrontmatterRecord(note.frontmatter).verification;
  const traceFile = review?.traceFile;
  if (!traceFile || !review?.evidenceHash || review.evidenceHash !== computeDirectVerificationEvidenceHash(review)) return "earlier";
  const trace = resolveNotebookEvidenceFile(app, traceFile, note.path);
  if (!trace) return "unreadable";
  const guard = watchDirectReviewSources(app);
  guard.capture(note);
  try {
    // Only the reviewed trace decides this, and it is always read: another attachment of the note, slow or missing, is not.
    const read = evidenceReader(app, trace, undefined, signal);
    let referenceState: boolean | undefined;
    try { referenceState = await directReferenceState(app, note, signal, true, validated); } catch { return "unreadable"; }
    if (signal?.aborted) return "unreadable";
    const references = evidenceReferences(app, note, [], undefined, referenceState)
      .filter(reference => resolveNotebookEvidenceFile(app, reference.path, note.path) === trace);
    const items = await Promise.all(references.map(reference => read(reference, note.path)));
    const item = items.find(item => item.file === trace);
    if (!item || item.recheckOutcome !== "read" || guard.changed(note.path)) return "unreadable";
    return evidenceReviewLabel(item) === "reviewed" ? "current" : "earlier";
  } finally { guard.dispose(); }
}

/** Whether a note's saved direct review still stands by the check Evidence shows: its trace reads "reviewed", not "reviewed earlier". Alignments that cover the same trace do not count for it. */
export async function directReviewIsCurrent(app: App, note: NotebookEvidenceNote, signal?: AbortSignal): Promise<boolean> {
  return await checkDirectReview(app, note, signal) === "current";
}

const summaryChecks = new WeakMap<HTMLElement, object>();

export function renderEvidenceSummary(
  parent: HTMLElement, app: App, notes: readonly NotebookEvidenceNote[],
  onRendered?: (groups?: Awaited<ReturnType<typeof loadNotebookEvidence>>) => void,
  scope?: NotebookEvidenceScope,
): void {
  const check = {};
  summaryChecks.set(parent, check);
  if (!parent.textContent) parent.setText("Checking evidence…");
  const show = (text: string, groups?: Awaited<ReturnType<typeof loadNotebookEvidence>>) => {
    if (summaryChecks.get(parent) !== check) return;
    parent.setText(text);
    setTooltip(parent, text);
    onRendered?.(groups);
  };
  void loadNotebookEvidence(app, notes, undefined, scope).then(groups => {
    show(summarizeNotebookEvidence(groups.flatMap(group => group.items)), groups);
  }).catch(() => show("Evidence could not be checked."));
}

export function watchEvidenceFiles(
  app: App, notes: () => readonly NotebookEvidenceNote[], refresh: () => void, scope?: NotebookEvidenceScope,
): () => void {
  if (typeof app.vault?.on !== "function" || typeof app.vault.offref !== "function") return () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watchedNotes: readonly NotebookEvidenceNote[] | undefined;
  const watchedPaths = new Set<string>();
  const linkedNames = new Set<string>();
  const linkName = (path: string) => path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
  const trackDependencies = () => {
    const current = notes();
    if (current !== watchedNotes) {
      watchedNotes = current;
      watchedPaths.clear();
      linkedNames.clear();
      const forward = evidenceForwardReviews(app);
      const watch = (path: string | undefined, notePath: string) => {
        if (!path) return;
        const link = path.match(/^!?\[\[([^|#\]]+)/)?.[1];
        const resolved = link ? resolveNotebookEvidenceFile(app, path, notePath)?.path : path;
        if (link) linkedNames.add(linkName(link));
        if (resolved) {
          watchedPaths.add(resolved);
          for (let i = resolved.indexOf("/"); i !== -1; i = resolved.indexOf("/", i + 1)) watchedPaths.add(resolved.slice(0, i));
        }
      };
      for (const note of current) {
        watchedPaths.add(note.path);
        const reviews = linkedEvidenceReviews(app, note, forward, scope);
        const direct = readMolBioFrontmatterRecord(note.frontmatter).verification;
        const dependencies = [
          ...evidenceReferences(app, note, reviews).map(item => item.path),
          ...reviews.flat(),
          ...(direct?.reviewedSources ?? []).map(source => source.path),
        ];
        for (const path of dependencies) watch(path, note.path);
      }
      for (const { path, owner } of scope?.linked ?? []) {
        watch(path, owner ?? current[0]?.path ?? "");
        watch(owner, owner ?? "");
      }
      for (const file of [...scope?.members ?? [], ...scope?.constructs ?? []]) watch(file.path, file.path);
      for (const path of scope?.dependencies ?? []) watch(path, path);
      const scoped = scopedAlignmentReviews(app, scope, current[0]?.path ?? "");
      for (const path of [...scoped.flat(), ...evidenceReferences(app, { path: current[0]?.path ?? "" }, scoped).map(item => item.path)]) {
        watch(path, current[0]?.path ?? "");
      }
    }
  };
  const update = (...paths: string[]) => {
    const watching = (path: string) => watchedPaths.has(path) || linkedNames.has(linkName(path));
    // A deleted alignment is a dependency only through the link it had, so ask before the dependencies are read again.
    const known = paths.some(watching);
    trackDependencies();
    if (!known && !paths.some(watching) && !paths.some(path => scope?.admits?.(path))) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      watchedNotes = undefined;
      trackDependencies();
      refresh();
    }, 60);
  };
  trackDependencies();
  const refs = [
    app.vault.on("create", file => update(file.path)),
    app.vault.on("modify", file => update(file.path)),
    app.vault.on("delete", file => update(file.path)),
    app.vault.on("rename", (file, oldPath) => update(file.path, oldPath)),
  ];
  const cache = app.metadataCache;
  const metadataRef = cache.on?.("changed", file => {
    update(file.path, ...readBuiltAgainstPaths(app, file).filter(reference => notes().some(note => note.path === reference)
      || scope?.constructs?.some(file => file.path === reference)));
  });
  const resolveRef = scope && cache.on?.("resolve", file => update(file.path));
  return () => {
    clearTimeout(timer);
    for (const ref of refs) app.vault.offref(ref);
    if (metadataRef) cache.offref?.(metadataRef);
    if (resolveRef) cache.offref?.(resolveRef);
  };
}

function evidenceButton(parent: HTMLElement, label: string, action: () => void, name?: string): HTMLButtonElement {
  const button = parent.createEl("button", { text: label, attr: { type: "button" } });
  if (name) button.setAttribute("aria-label", `${label} for ${name}`);
  button.addEventListener("click", action);
  return button;
}

const RECHECK_MESSAGES = {
  read: "File read successfully.",
  "timed out": "Reading this file timed out.",
  "too large": "This file is too large to re-check.",
  failed: "This file could not be read.",
};

type EvidenceGroups = Awaited<ReturnType<typeof loadNotebookEvidence>>;

export class NotebookEvidenceModal extends MolBioModal {
  private refreshID = 0;
  private notes: readonly NotebookEvidenceNote[] = [];
  private stopWatching?: () => void;

  constructor(
    app: App, private readonly files: readonly TFile[], private readonly beforeOpenFile?: () => void,
    private readonly projectEvidence?: NotebookEvidenceScope,
  ) {
    super(app, { title: "Evidence", size: "md" });
  }

  onOpen(): void {
    super.onOpen();
    this.contentEl.empty();
    const content = this.contentEl.createDiv();
    const footer = this.contentEl.createDiv({ cls: "modal-button-container" });
    const close = evidenceButton(footer, "Close", () => this.close());
    const session = this.captureModalSession();
    let layout: string | undefined;
    let summary = content.createEl("p", { text: "Checking evidence…" });
    let rows: Array<(item: NotebookEvidenceItem) => void> = [];

    const render = (groups: EvidenceGroups, refresh: (recheck?: TFile) => void) => {
      const items = groups.flatMap(group => group.items);
      const signature = JSON.stringify(groups.map(({ note, items }) =>
        [note.path, items.map(({ reference, file }) => [reference.name, reference.path, file?.path])]));
      let focused: string | null | undefined;
      if (signature !== layout) {
        const active = content.ownerDocument.activeElement;
        focused = content.contains(active) ? active?.getAttribute("aria-label") : null;
        content.empty();
        summary = content.createEl("p");
        rows = [];
        for (const { note, items } of groups) {
          if (groups.length > 1) content.createEl("h4", { text: note.path.split("/").at(-1)?.replace(/\.md$/i, "") });
          if (!items.length) content.createEl("p", { text: "No evidence attachments recorded." });
          for (const item of items) rows.push(this.renderRow(content, note, item, refresh));
        }
        layout = signature;
      }
      summary.setText(summarizeNotebookEvidence(items));
      items.forEach((item, index) => rows[index](item));
      if (focused) {
        const button = Array.from(content.querySelectorAll("button"))
          .find(control => control.getAttribute("aria-label") === focused);
        (button ?? close).focus({ preventScroll: true });
      }
    };

    const refresh = (recheck?: TFile) => {
      const id = ++this.refreshID;
      const current = () => id === this.refreshID && this.isModalSessionCurrent(session);
      if (!content.childNodes.length) content.createEl("p", { text: "Checking evidence…" });
      const run = async () => {
        // The project's entries are read again with its evidence: an entry that left the project is no longer listed, one that joined is.
        this.projectEvidence?.refresh?.();
        const scope = this.projectEvidence && { ...this.projectEvidence, refresh: undefined };
        const members = this.projectEvidence?.members ?? this.files;
        const files = [...new Set([...members, ...scope?.constructs ?? []])];
        // Watch these notes before they are read: one that leaves the project while it is read must still be noticed.
        if (scope?.members) this.notes = files.map(file => ({ path: file.path }));
        const notes = await Promise.all(files.map(async file => {
          const path = file.path;
          const text = file.extension === "md" ? await readEvidenceText(this.app, file) : undefined;
          const cached = this.app.metadataCache.getFileCache(file)?.frontmatter;
          const frontmatter = text === undefined ? cached : readCloningNoteMetadata(text, parseSourceFrontmatter(text).frontmatter);
          return { path, frontmatter, content: text };
        }));
        if (!current()) return;
        this.notes = notes;
        const groups = await loadNotebookEvidence(this.app, notes, recheck, scope);
        if (current()) render(groups, refresh);
      };
      void run().catch(() => {
        if (!current()) return;
        layout = undefined;
        content.setText("Evidence could not be checked.");
      });
    };

    this.notes = this.files.map(file => ({ path: file.path }));
    this.stopWatching = watchEvidenceFiles(this.app, () => this.notes, refresh, this.projectEvidence);
    refresh();
  }

  onClose(): void {
    this.refreshID++;
    this.stopWatching?.();
    super.onClose();
  }

  private renderRow(
    parent: HTMLElement, note: NotebookEvidenceNote, item: NotebookEvidenceItem, refresh: (recheck?: TFile) => void,
  ): (updated: NotebookEvidenceItem) => void {
    const row = parent.createDiv();
    const label = row.createEl("p");
    const { reference, file } = item;
    const { name, path } = reference;
    const displayedPath = file?.path;
    let live = item;
    let reviewButton: HTMLButtonElement | undefined;
    let outcome: HTMLElement | undefined;
    const open = (file: TFile) => {
      this.closeNow();
      this.beforeOpenFile?.();
      void openMolBioNote(this.app, file).catch(error => notify.error("Review", error));
    };
    const session = this.captureModalSession();
    const openContained = async (target: TFile) => {
      this.projectEvidence?.refresh?.();
      const canOpen = await canOpenEvidenceFile(this.app, target, this.projectEvidence?.inScope);
      if (!row.isConnected || !this.isModalSessionCurrent(session)) return;
      if (canOpen) open(target);
      else refresh();
    };
    if (file) {
      evidenceButton(row, "Re-check source", () => refresh(live.file ?? undefined), name);
      outcome = row.createEl("p", { attr: { role: "status" } });
    } else if (path) {
      row.createEl("p", { text: "Correct this file link in the entry." });
      evidenceButton(row, "Open entry", () => {
        const owner = resolveNotebookEvidenceFile(this.app, live.reference.owner ?? note.path, note.path);
        if (owner) void openContained(owner);
        else refresh();
      }, name);
    }
    return updated => {
      live = updated;
      const review = evidenceReviewLabel(updated);
      label.setText(`${name} · ${file ? "file available" : path ? "file missing" : "metadata only"} · ${updated.source} · ${review}`);
      if (outcome) outcome.setText(updated.recheckOutcome ? RECHECK_MESSAGES[updated.recheckOutcome] : "\u00a0");
      if (file && review !== "reviewed" && !reviewButton) {
        reviewButton = evidenceButton(row, "Review", () => {
          const current = resolveNotebookEvidenceFile(this.app, path, live.reference.owner ?? note.path);
          if (!current || current !== live.file || current.path !== displayedPath) {
            refresh();
            return;
          }
          void openContained(current);
        }, name);
        if (outcome) row.insertBefore(reviewButton, outcome);
      } else if (review === "reviewed" && reviewButton) {
        if (reviewButton === row.ownerDocument.activeElement) row.querySelector("button")?.focus({ preventScroll: true });
        reviewButton.remove();
        reviewButton = undefined;
      }
    };
  }
}
