import { projectSavedVerification } from "./direct-review-standing";
import { TFile, type App, type TAbstractFile } from "obsidian";
import { ensurePlasmidFeatureIds, hydratePlasmidId } from "../plasmid/identity";
import { parsePlasmidBlock } from "../plasmid/parse";
import type { Plasmid } from "../plasmid/types";
import { canonicalJson } from "../molbio-audit-ledger";
import { flagStaleCloningProduct } from "../vault-created-output";
import { gcContent } from "../plasmid/bio";
import { COMMON_ENZYMES, findRestrictionSites } from "../plasmid/restrict";
import type { VaultPlasmid } from "../vault-utils";
import { extractFirstPlasmidBlock } from "../vault-utils";
import { readMolBioFrontmatterFromSource } from "../vault-metadata";
import { computeVaultRevision, type VaultRevision } from "../vault-revision";
import { mutateSourceFrontmatter, parseSourceFrontmatter } from "../util/source-frontmatter";
import { NOTE_SIZE_LIMIT } from "../plasmid/vault-sequence-index";
import {
  generatedOutputName,
  ensureGeneratedOutputFolder,
  type GeneratedOutputName,
  type GeneratedOutputNameOptions,
} from "../vault-names";

export interface CreatedGeneratedOutputFile {
  file: TAbstractFile;
  naming: GeneratedOutputName;
  collisionRetries: number;
}

/** Frozen reviewed biology with a validated live provenance binding. Path,
 * revision and metadata advance only after the same source file is re-read
 * and its biology is proven unchanged. No ID search can adopt a replacement.
 */
export interface VaultPlasmidSourceSnapshot {
  readonly path: string;
  readonly id?: string;
  readonly revision: VaultRevision;
  readonly source: string;
  readonly plasmid: Plasmid;
  readonly mtime: number;
  readonly size: number;
  readonly verificationStatus: VaultPlasmid["verificationStatus"];
  readonly verificationStanding?: VaultPlasmid["verificationStanding"];
  readonly savedVerificationStatus?: VaultPlasmid["savedVerificationStatus"];
  readonly verificationSummary?: string;
  readonly isPrivate: boolean;
}

/** Raised when a preview source no longer matches its captured note. */
export class VaultPlasmidSourceChangedError extends Error {
  readonly code = "SOURCE_CHANGED" as const;

  constructor(
    public readonly path: string,
    public readonly expectedRevision: VaultRevision | null,
    public readonly currentRevision: VaultRevision | null = null,
  ) {
    super(
      currentRevision == null
        ? `Source plasmid note "${path}" was moved, removed, or changed while it was being read. Re-preview before saving.`
        : `Source plasmid note "${path}" changed after preview. Re-preview before saving.`,
    );
    this.name = "VaultPlasmidSourceChangedError";
  }
}

/** Per-attempt context passed to generated-output source validators. */
export interface GeneratedOutputAttempt {
  /** Zero-based create attempt. A collision retry has `attempt === 1`. */
  readonly attempt: number;
  /** The unique output name chosen for this precise attempt. */
  readonly naming: GeneratedOutputName;
}

/** Capture the input generation reviewed by a queued design or save. Every
 * biological edit (including edit then Undo) must advance that generation. */
export function captureCloningInputGuard(readGeneration: () => number): () => void {
  const generation = readGeneration();
  return () => {
    if (generation !== readGeneration()) {
      throw new Error("Cloning inputs changed. Preview again before saving.");
    }
  };
}

/** Optional source safety guard for generated workflow output notes. */
export interface CreateGeneratedOutputFileSafetyOptions {
  /** Synchronous form-generation check after the last await, before create. */
  assertInputsCurrent?: () => void;
  /** Read stricter privacy from the just-rechecked parent snapshots. */
  sourcePrivate?: () => boolean;
  sourceSnapshots?: readonly VaultPlasmidSourceSnapshot[];
  /**
   * Runs before every body build/create attempt, including collision retries.
   * Use `assertVaultPlasmidSourcesCurrent` here for the exact sources that
   * produced the preview.
   *
   * Runs again after create; a changed source cancels the new output before
   * the caller can publish success or append Activity.
   */
  validateBeforeAttempt?: (attempt: GeneratedOutputAttempt) => void | Promise<void>;
}

/** Exclude lazy feature IDs, but retain every annotation the product copies. */
export function cloningSourceBiology(plasmid: Plasmid): string {
  return canonicalJson({ sequence: plasmid.sequence, length: plasmid.length,
    topology: plasmid.topology, multipart: plasmid.multipart ?? null,
    features: plasmid.features.map(({ id: _id, ...feature }) => feature) });
}

const sourceBindings = new WeakMap<object, {
  file: TFile; current: VaultPlasmidSourceSnapshot; original: VaultPlasmidSourceSnapshot; plasmid: Plasmid;
}>();

type StableFileState = Readonly<{ mtime: number; size: number }>;

function capturedFileState(file: TFile): StableFileState {
  return Object.freeze({ mtime: file.stat.mtime, size: file.stat.size });
}

function hasReadablePlasmidNoteSize(state: StableFileState): boolean {
  return Number.isSafeInteger(state.size) && state.size >= 0 && state.size <= NOTE_SIZE_LIMIT;
}

function isSameStableFile(
  app: App,
  path: string,
  file: TFile,
  state: StableFileState,
): boolean {
  return file.path === path
    && app.vault.getAbstractFileByPath(path) === file
    && file.stat.mtime === state.mtime
    && file.stat.size === state.size;
}

function parseSourceSnapshot(
  path: string,
  source: string,
  state: StableFileState,
): VaultPlasmidSourceSnapshot {
  const stale = parseSourceFrontmatter(source).frontmatter?.["molbio-stale-product"];
  if (stale) throw new Error(`"${path}" is a stale cloning product (${String(stale)} changed). Re-make it before further cloning.`);
  const block = extractFirstPlasmidBlock(source);
  if (!block) {
    throw new Error(`"${path}" no longer contains a plasmid block.`);
  }

  const parsed = parsePlasmidBlock(block);
  if (!parsed.ok) {
    const detail = parsed.errors.map((err) => err.message).join("; ");
    throw new Error(`Could not parse "${path}": ${detail}`);
  }

  const frontmatter = readMolBioFrontmatterFromSource(source);
  const plasmid = ensurePlasmidFeatureIds(
    hydratePlasmidId(parsed.plasmid, frontmatter.molbioId),
    { rejectDuplicates: true },
  );
  const frozenPlasmid = Object.freeze({
    ...plasmid,
    features: Object.freeze(plasmid.features.map((feature) => Object.freeze({ ...feature }))),
  }) as unknown as Plasmid;
  return Object.freeze({
    path,
    id: frozenPlasmid.id,
    revision: computeVaultRevision(source),
    source,
    plasmid: frozenPlasmid,
    mtime: state.mtime,
    size: state.size,
    ...projectSavedVerification(frontmatter.verification, plasmid),
    verificationSummary: frontmatter.verification?.summary,
    isPrivate: frontmatter.isPrivate,
  });
}

/**
 * Capture one selected plasmid from a stable, authoritative vault read.
 *
 * A picker entry is only used to choose its path. The returned identity,
 * full-text revision, and biology are all parsed from one read of the live
 * `TFile`; no picker-era construct identity, sequence, or managed MolBio
 * frontmatter is retained.
 */
export async function captureVaultPlasmidSource(
  app: App,
  selected: Pick<VaultPlasmid, "path"> | string,
): Promise<VaultPlasmidSourceSnapshot> {
  const path = typeof selected === "string" ? selected : selected.path;
  const file = app.vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile) || file.path !== path) {
    throw new Error(`Could not find plasmid note "${path}".`);
  }

  const beforeRead = capturedFileState(file);
  if (!hasReadablePlasmidNoteSize(beforeRead)) {
    throw new Error(`Cannot safely read plasmid note "${path}" because its size is invalid or exceeds the ${NOTE_SIZE_LIMIT}-byte limit.`);
  }
  let source: string;
  try {
    source = await app.vault.read(file);
  } catch {
    throw new VaultPlasmidSourceChangedError(path, null);
  }
  if (!isSameStableFile(app, path, file, beforeRead)) {
    throw new VaultPlasmidSourceChangedError(path, null, computeVaultRevision(source));
  }

  const initial = parseSourceSnapshot(path, source, beforeRead);
  const binding = { file, current: initial, original: initial, plasmid: initial.plasmid };
  // Keep the reviewed plasmid immutable while exposing the last verified
  // location/revision to all existing provenance builders.
  const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(initial);
  for (const key of ["path", "id", "revision", "source", "mtime", "size", "isPrivate", "verificationStatus", "verificationStanding", "savedVerificationStatus", "verificationSummary"] as const) {
    descriptors[key] = { enumerable: true, get: () => binding.current[key] };
  }
  descriptors.plasmid = { enumerable: true, get: () => binding.plasmid };
  const bound = Object.freeze(Object.defineProperties({}, descriptors)) as VaultPlasmidSourceSnapshot;
  sourceBindings.set(bound, binding);
  return bound;
}

/** A derived digest retains its original reviewed binding even after a
 * biology-equivalent rename/prose edit updates the save-time provenance. */
export function matchesCloningSourceBinding(snapshot: VaultPlasmidSourceSnapshot, path: string, revision: VaultRevision): boolean {
  const original = sourceBindings.get(snapshot)?.original ?? snapshot;
  return original.path === path && original.revision === revision;
}

/** Rebind note metadata and renames on the same file; refuse altered biology. */
export async function assertVaultPlasmidSourceCurrent(
  app: App,
  snapshot: Pick<VaultPlasmidSourceSnapshot, "path" | "plasmid"> & Partial<Pick<VaultPlasmidSourceSnapshot, "revision" | "isPrivate">> & { file?: TFile },
  exactRevision = false,
  sourceBiology: (plasmid: Plasmid) => string = cloningSourceBiology,
): Promise<VaultPlasmidSourceSnapshot> {
  const binding = sourceBindings.get(snapshot);
  const file = binding?.file ?? snapshot.file ?? app.vault.getAbstractFileByPath(snapshot.path);
  let current: VaultPlasmidSourceSnapshot | undefined;
  // A single prose edit or rename can land during the read itself. Retry the
  // same file's capture before deciding whether its biology has changed.
  for (let attempt = 0; attempt < 3; attempt++) {
    const path = file?.path ?? snapshot.path;
    if (!(file instanceof TFile) || app.vault.getAbstractFileByPath(path) !== file) {
      throw new VaultPlasmidSourceChangedError(snapshot.path, snapshot.revision ?? null);
    }
    try { current = await captureVaultPlasmidSource(app, path); break; }
    catch (error) {
      if (error instanceof VaultPlasmidSourceChangedError && attempt < 2) continue;
      throw new VaultPlasmidSourceChangedError(path, snapshot.revision ?? null);
    }
  }
  if (!current) throw new VaultPlasmidSourceChangedError(snapshot.path, snapshot.revision ?? null);
  const path = current.path;
  // Privacy is not harmless metadata: a product previewed from a private
  // parent must not be created after that parent turned public. A
  // parent made private is rebound here and promotes the product after create.
  if (exactRevision ? path !== snapshot.path || current.revision !== snapshot.revision
    : sourceBiology(current.plasmid) !== sourceBiology(snapshot.plasmid)
      || (snapshot.isPrivate === true && current.isPrivate !== true)) {
    throw new VaultPlasmidSourceChangedError(path, snapshot.revision ?? null, current.revision);
  }
  if (binding && !exactRevision) {
    binding.current = current;
    binding.plasmid = current.id === binding.original.id ? binding.original.plasmid
      : Object.freeze({ ...binding.original.plasmid, id: current.id });
  }
  return current;
}

/** Check every source, including an earlier parent edited during a later read. */
export async function assertVaultPlasmidSourcesCurrent(
  app: App,
  snapshots: readonly VaultPlasmidSourceSnapshot[],
  exactRevision = false,
): Promise<void> {
  for (const snapshot of snapshots) await assertVaultPlasmidSourceCurrent(app, snapshot, exactRevision);
  for (const snapshot of snapshots) {
    const file = app.vault.getAbstractFileByPath(snapshot.path);
    if (!(file instanceof TFile) || file.stat.mtime !== snapshot.mtime || file.stat.size !== snapshot.size) {
      await assertVaultPlasmidSourceCurrent(app, snapshot, exactRevision);
    }
  }
}

const privateCloningProductSource = (source: string) => mutateSourceFrontmatter(source, (frontmatter) => { frontmatter.private = true; });

/** Cancellation must inherit privacy even when changed biology cannot rebind. */
export async function cloningPrivacyOnCancellation(
  app: App, snapshots: readonly VaultPlasmidSourceSnapshot[],
): Promise<((source: string) => string) | undefined> {
  for (const snapshot of snapshots) {
    const binding = sourceBindings.get(snapshot);
    if (snapshot.isPrivate || binding?.original.isPrivate) return privateCloningProductSource;
    const file = binding?.file ?? app.vault.getAbstractFileByPath(snapshot.path);
    try {
      if (!(file instanceof TFile) || readMolBioFrontmatterFromSource(await app.vault.read(file)).isPrivate) return privateCloningProductSource;
    } catch { return privateCloningProductSource; }
  }
  return undefined;
}

/** Retain every stale product; flag only the exact bytes this save created. */
export async function cancelChangedCloningOutput(
  app: App, file: TFile, path: string, body: string, validate: () => void | Promise<void>,
  sources: readonly VaultPlasmidSourceSnapshot[] = [],
): Promise<void> {
  try { await validate(); }
  catch (error) { await flagStaleCloningProduct(app, file, path, body, error, await cloningPrivacyOnCancellation(app, sources)); }
}

/** Tightening privacy merges into the current product, preserving any edits. */
export async function promoteCloningProductPrivacy(
  app: App, file: TFile, path: string, body: string, isPrivate: boolean,
): Promise<string> {
  if (!isPrivate) return body;
  const promote = privateCloningProductSource;
  const expected = promote(body);
  await app.vault.process(file, (current) => {
    if (file.path !== path || app.vault.getAbstractFileByPath(path) !== file) {
      throw new Error(`Product "${path}" moved or was replaced before privacy could be saved. Inspect it before retrying.`);
    }
    return promote(current);
  });
  // Ownership still covers only bytes this save wrote. Never adopt external
  // edits as an accepted native output just because privacy was tightened.
  return expected;
}

/**
 * Project a captured source back into the picker-facing shape without another
 * vault read. This lets a workflow keep the immutable snapshot for save-time
 * validation while feeding its exact same biology into existing simulators.
 */
export function vaultPlasmidFromSourceSnapshot(
  picker: VaultPlasmid,
  source: VaultPlasmidSourceSnapshot,
): VaultPlasmid {
  // The picker still supplies display-only vault-index data such as tags. Its
  // former identity and biology must never win over the authoritative source.
  const { identityConflict: _identityConflict, featureIdentityConflict: _featureIdentityConflict, ...display } = picker;
  const sequence = source.plasmid.sequence;
  return {
    ...display,
    id: source.id,
    sourceRevision: source.revision,
    name: source.plasmid.name || source.path.split("/").pop()?.replace(/\.md$/i, "") || source.path,
    path: source.path,
    plasmid: source.plasmid,
    folder: source.path.includes("/") ? source.path.slice(0, source.path.lastIndexOf("/")) : "/",
    gc: sequence ? gcContent(sequence) : null,
    uniqueCutters: sequence ? countUniqueCutters(sequence, source.plasmid.topology) : null,
    verificationStatus: source.verificationStatus,
    verificationStanding: source.verificationStanding,
    savedVerificationStatus: source.savedVerificationStatus,
    verificationSummary: source.verificationSummary,
    isPrivate: source.isPrivate,
    hasSequence: sequence != null,
  };
}

function countUniqueCutters(sequence: string, topology: Plasmid["topology"]): number {
  const sites = findRestrictionSites(sequence, COMMON_ENZYMES, topology);
  const enzymeCounts = new Map<string, number>();
  for (const site of sites) {
    enzymeCounts.set(site.enzyme.name, (enzymeCounts.get(site.enzyme.name) ?? 0) + 1);
  }
  return [...enzymeCounts.values()].filter((count) => count === 1).length;
}

/**
 * Re-read a selected plasmid note at execution time. Workflow modals keep a
 * parsed vault snapshot for fast first paint, but digest/PCR/assembly actions
 * should use the current file body so an external agent or Obsidian edit made
 * after modal open is not silently ignored.
 */
export async function readFreshVaultPlasmid(app: App, snapshot: VaultPlasmid): Promise<VaultPlasmid> {
  return vaultPlasmidFromSourceSnapshot(snapshot, await captureVaultPlasmidSource(app, snapshot));
}

/**
 * Create a generated workflow output note, retrying with a new generated name
 * if the chosen output path is taken between `generatedOutputName()` and
 * `vault.create()`.
 */
export async function createGeneratedOutputFile(
  app: App,
  rawName: string,
  options: GeneratedOutputNameOptions,
  buildBody: (naming: GeneratedOutputName) => string,
  safety: CreateGeneratedOutputFileSafetyOptions = {},
): Promise<CreatedGeneratedOutputFile> {
  let lastCollision: unknown = null;

  for (let attempt = 0; attempt < 10; attempt++) {
    const attemptName = attempt === 0 ? rawName : `${rawName}-${attempt + 1}`;
    const naming = generatedOutputName(app, attemptName, options);
    safety.assertInputsCurrent?.();
    await ensureGeneratedOutputFolder(app, options.folder ?? "");
    await safety.validateBeforeAttempt?.({ attempt, naming });
    safety.assertInputsCurrent?.();
    const body = buildBody(naming);

    let file: TFile;
    try { file = await app.vault.create(naming.filePath, body); }
    catch (err) {
      if (!isVaultCreateCollisionError(err)) throw err;
      lastCollision = err;
      continue;
    }
    await cancelChangedCloningOutput(app, file, naming.filePath, body, async () => {
      await safety.validateBeforeAttempt?.({ attempt, naming });
      safety.assertInputsCurrent?.();
    }, safety.sourceSnapshots);
    await promoteCloningProductPrivacy(app, file, naming.filePath, body,
      safety.sourcePrivate?.() === true);
    return { file, naming, collisionRetries: attempt };
  }

  throw new Error(
    `Unable to create a unique output note after repeated path collisions: ${
      lastCollision instanceof Error ? lastCollision.message : String(lastCollision ?? "unknown collision")
    }`,
  );
}

function isVaultCreateCollisionError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /\bEEXIST\b|already exists|file exists|folder exists|path exists/i.test(message);
}
