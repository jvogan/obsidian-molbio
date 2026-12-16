import { noteReferencePath } from "../note-references";
/**
 * activity-log.ts — Per-plasmid activity/provenance log.
 *
 * New writes live in a collapsed `MolBio activity` callout in the owning
 * note. The versioned JSON block is the machine-readable source;
 * one-line summaries keep the history readable. Legacy frontmatter and
 * `MolBio/Provenance/*.md` sidecars remain readable for migration.
 *
 * The appendix contains readable one-line summaries and one versioned JSON
 * event block. `vault.process` performs atomic read/merge/write updates while
 * retaining legacy frontmatter and any unrecognized appendix content.
 */

import type { App, TFile } from "obsidian";
import type { UndoEntry } from "../undo-stack";
import { beginAgentWrite, settleAgentWrite, updatePendingAgentWrite, type AgentWriteRecord } from "../agent-write-ledger";
import { computeVaultRevision } from "../vault-revision";
import { plasmidPropertiesBoundary } from "../plasmid/feature-yaml";
import { normalizeResultSourceRevision, type ResultSourceRevision } from "../result-source-revision";
import { sanitizeVaultSegment } from "../vault-names";
import { rel } from "../util/i18n";
import { atomicProcessVaultText, parseSourceFrontmatter } from "../util/source-frontmatter";
import { GENERATED_PROPERTY_VALUES_KEY, generatedPropertyUpdate } from "../util/generated-property-values";
import { applyCloningNoteMetadataUpdates, readCloningNoteMetadata } from "../cloning-note-metadata";
import { markdownBodyLines } from "../util/markdown-body-lines";
import { openEditorDiffers, saveHistoryInEditor, UnsavedEditorEditsError } from "./workbench-sequence-edit-guard";
// @ts-expect-error TS5097 -- the Node test runner imports the helper's explicit TS path.
import { isLegacyProvenanceSidecarPath } from "../vault-scope.ts";

// ────────────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────────────

/**
 * Canonical action slug set. New actions should be added here so the
 * rendering side can display a type-safe icon / label for each.
 *
 * Callers are free to pass any string at runtime (we don't enforce the
 * union) — unknown actions render with a neutral icon and the raw slug.
 *
 * ### Temporal Episode kinds
 *
 * In addition to the historic per-modal action slugs above, the activity log
 * is also the substrate for "Temporal Episodes" — coarse-grained graph
 * events the provenance lens treats as supersession-aware records. The
 * episode kinds below are the high-level buckets; each carries a stable
 * entry id (so a later episode can invalidate an earlier one).
 *
 *   - `"import"`      — GenBank / FASTA / inventory import (any source).
 *   - `"edit"`        — Manual feature/sequence edit by a user.
 *   - `"simulate"`    — Digest / PCR / Gibson / ligation simulation run.
 *   - `"export"`      — Export to .canvas, .gb, .png, .svg, .csv, etc.
 *   - `"agent-write"` — Any HTTP-bridge or MCP op that mutates the note.
 *   - `"verify"`      — Manual verification status change (signed off).
 *   - `"supersede"`   — A later episode invalidates an earlier one; the
 *                       earlier entry gets `invalidated_by: <new id>`.
 *
 * The existing slugs above (`add-feature`, `import-genbank`, etc.) remain
 * the canonical per-action vocabulary used by the action bar and modals.
 * Episode kinds are deliberately coarser so the Provenance lens can render
 * a "what happened to this note" timeline without enumerating 30+ slugs.
 */
export type ActivityAction =
  | "add-feature"
  | "edit-feature"
  | "delete-feature"
  | "import-genbank"
  | "create-plasmid"
  | "rename-plasmid"
  | "digest"
  | "translate"
  | "reverse-complement"
  | "verify"
  | "comment"
  | "other"
  | "agent-terminal"
  // Temporal Episode kinds.
  | "import"
  | "edit"
  | "simulate"
  | "export"
  | "agent-write"
  | "supersede";

/**
 * The canonical Episode kind union — the subset of `ActivityAction` that
 * counts as a graph-level temporal episode. Use this when you want a
 * type-narrowed check ("is this entry an episode?") rather than the full
 * per-modal slug vocabulary.
 */
export type EpisodeKind =
  | "import"
  | "edit"
  | "simulate"
  | "export"
  | "agent-write"
  | "verify"
  | "create-plasmid"
  | "supersede";

const EPISODE_KINDS: ReadonlySet<string> = new Set<EpisodeKind>([
  "import",
  "edit",
  "simulate",
  "export",
  "agent-write",
  "verify",
  "create-plasmid",
  "supersede",
]);

/** Predicate guard — true when an action slug is also an Episode kind. */
export function isEpisodeKind(action: string): action is EpisodeKind {
  return EPISODE_KINDS.has(action);
}

/**
 * Provenance tag for who originated an activity entry. "user" is the
 * default for panel-initiated actions (modals, action bar). Agents writing
 * through the HTTP bridge pass "http-bridge" so the log row can show a
 * subtle visual distinction. Callers may pass any string — unknown values
 * render as-is in the muted suffix column.
 */
export type ActivityBy = string;

export interface ActivityMetadata {
  sourceRevision?: ResultSourceRevision;
  /** All reviewed cloning inputs; sourceRevision remains the single-source fallback. */
  sourceRevisions?: ResultSourceRevision[];
  parentPaths?: string[];
  operationId?: string;
  targetFeatureId?: string;
  parentNoteIds?: string[];
  outputNotePath?: string;
  reportPath?: string;
  provenancePath?: string;
  reviewPath?: string;
  artifactPaths?: string[];
  previousCoordinates?: string;
  newCoordinates?: string;
  actorClient?: string;
  /** Includes succeeded, warning, failed, and operation-specific statuses. */
  resultStatus?: string;
  /** Includes passed, warning, failed, and operation-specific statuses. */
  validationStatus?: string;
  resultDetail?: string;
  productSize?: number;
  tm?: number;
  specificityScore?: number;
  offTargetCount?: number;
  displayName?: string;
  fullOutputName?: string;
  outputFileStem?: string;
  domesticationStatus?: string;
  domesticationMutationIds?: string[];
  domesticationSourceHashes?: string[];
  /** Source paths, note IDs, or stable external references consumed by the operation. */
  inputReferences?: string[];
  /** Named hashes for the exact inputs or outputs used by an operation. */
  hashes?: Record<string, string>;
  domesticationMutations?: Array<{
    partId: string;
    partName: string;
    id: string;
    sourcePath?: string;
    sourceNoteName?: string;
    sourceSequenceHash: string;
    enzyme: string;
    siteId: string;
    recognition: string;
    sitePosition: number;
    mutationPosition: number;
    from: string;
    to: string;
    score: number;
    reviewStatus: string;
  }>;
  /**
   * When a name was auto-suffixed because the requested path already existed.
   * `requested` is what the user typed; `resolved` is what got written.
   * Used by the provenance timeline to render a "(renamed)" badge so users
   * can trace why their file isn't named what they typed.
   *
   * Any caller that silently accepts a suffixed result (for example from
   * `nextAvailableName(...)`) can populate this slot; it is the schema + render
   * hook for that.
   */
  outputCollision?: {
    requested: string;
    resolved: string;
  };
}

/**
 * One entry in the activity log. This is the app-facing shape. Legacy
 * records use compact field names in frontmatter or old JSON sidecar blocks;
 * new note appendices use the versioned event shape.
 *
 * Episode-specific fields (`id`, `valid_from`, `invalidated_by`, `source`)
 * are optional so legacy entries written before they existed (which only
 * carried `t/a/d/b/m`) continue to round-trip without loss.
 */
export interface ActivityEntry {
  /** ISO-8601 timestamp. */
  time: string;
  /** Short action slug. */
  action: string;
  /** Human-readable one-liner describing the change. */
  detail: string;
  /**
   * Provenance. Defaults to "user" when missing (older entries written
   * before the `by` field was introduced had no provenance — they're
   * all user-originated because the HTTP bridge couldn't write then).
   */
  by: ActivityBy;
  /** Optional structured metadata for notebook index/provenance detail views. */
  metadata?: ActivityMetadata;
  /**
   * Stable event id. Legacy records without one receive a deterministic id
   * when read through `readActivityAsync`.
   */
  id?: string;
  /**
   * Optional "this episode is valid from" timestamp. Allows back-dating an
   * episode (e.g. when re-importing a GenBank with a historical date) so
   * the provenance timeline sorts it correctly even if `time` is the wall
   * clock of the write.
   */
  valid_from?: string;
  /**
   * Id of a later Episode that supersedes this one. Set by `logEpisode`
   * when it's called with `supersedes: <prior id>`. The Provenance lens
   * uses this to draw the supersession trail.
   */
  invalidated_by?: string;
  /**
   * Tool/operation slug that emitted this Episode (e.g. `mcp.digest`,
   * `bridge.import-genbank`, `ui.action-bar`). Free-form so future agents
   * can stamp their identifier without a code change.
   */
  source?: string;
}

/** Legacy compact shape read from YAML frontmatter and old JSON sidecar blocks. */
interface StoredEntry {
  t: string;
  a: string;
  d: string;
  /** Optional — older entries may lack this field. Read as "user" by default. */
  b?: string;
  /** Optional structured metadata. Kept compact in YAML as `m`. */
  m?: ActivityMetadata;
  /** Stable Episode id. Optional for backward compat. */
  id?: string;
  /** "Valid from" timestamp. Optional. */
  vf?: string;
  /** Id of the Episode that supersedes this one. Optional. */
  ib?: string;
  /** Tool/operation source (e.g. `mcp.digest`). Optional. */
  src?: string;
}

/**
 * Higher-level Episode shape — what `logEpisode` accepts and `readEpisodes`
 * returns. Aliases the relevant `ActivityEntry` fields and forces the
 * action slug to the `EpisodeKind` union when known. Callers may still
 * pass arbitrary action strings (the union is loose); the on-disk shape is
 * identical so old entries round-trip into `Episode[]` cleanly.
 */
export interface Episode {
  /** Stable Episode id; auto-generated by `logEpisode` when absent. */
  id: string;
  /** ISO-8601 wall-clock timestamp. */
  time: string;
  /** Episode kind. Use the EpisodeKind union for type-narrowed checks. */
  action: string;
  /** Human-readable one-liner. */
  detail: string;
  /** Provenance — who initiated the Episode (user, http-bridge, mcp, …). */
  by: ActivityBy;
  /** Optional "valid from" timestamp. Falls back to `time` when absent. */
  valid_from?: string;
  /** Optional id of a later Episode that superseded this one. */
  invalidated_by?: string;
  /** Optional tool/operation slug that emitted the Episode. */
  source?: string;
  /** Optional structured metadata (operationId, parentNoteIds, etc.). */
  metadata?: ActivityMetadata;
}

export const PROVENANCE_FOLDER = "MolBio/Provenance";
export const ACTIVITY_APPENDIX_LANGUAGE = "molbio-activity-v1";
export const ACTIVITY_APPENDIX_TITLE = "MolBio activity";

export interface ActivityMachineEvent {
  id: string;
  timestamp: string;
  actor: string;
  operation: string;
  summary: string;
  inputReferences: string[];
  hashes: Record<string, string>;
  metadata?: ActivityMetadata;
  validFrom?: string;
  invalidatedBy?: string;
  source?: string;
  [key: string]: unknown;
}

export interface ActivityMachineEventBlock {
  version: 1;
  events: unknown[];
}

interface AppRuntimeActivityState {
  activity: Map<string, ActivityEntry[]>;
  writeQueue: Map<string, Promise<unknown>>;
  sourceParses: Map<string, ActivitySourceParseMemo>;
}
const runtimeActivityByApp = new WeakMap<object, AppRuntimeActivityState>();

function runtimeStateFor(app: App): AppRuntimeActivityState {
  const key = app;
  let state = runtimeActivityByApp.get(key);
  if (!state) {
    state = { activity: new Map(), writeQueue: new Map(), sourceParses: new Map() };
    runtimeActivityByApp.set(key, state);
  }
  return state;
}

// Per-source-path queue keeps rapid logActivity/logEpisode calls ordered.
function enqueueActivityWrite<T>(app: App, path: string, task: () => Promise<T>): Promise<T> {
  const writeQueue = runtimeStateFor(app).writeQueue;
  const prev = writeQueue.get(path) ?? Promise.resolve();
  const next = prev.then(task, task);
  // Stash the *exact* tracked Promise in a local so the
  // `===` identity check in `finally` actually matches.
  // `next.catch(() => undefined)` returns a fresh Promise on every
  // invocation, so the map entry would never match and never get deleted
  // (a slow leak of one Promise per distinct write-path forever).
  const tracked = next.catch(() => undefined);
  writeQueue.set(path, tracked);
  // Defensive: the cleanup `.then` returns its own promise that nothing
  // awaits; surface a `.catch` so a hypothetical throw inside the cleanup
  // (e.g. Map mutation during teardown) cannot become an unhandled
  // rejection.
  tracked.then(() => {
    if (writeQueue.get(path) === tracked) {
      writeQueue.delete(path);
    }
  }).catch(() => undefined);
  return next;
}

// Monotonic counter so Episode ids generated within the
// same millisecond (e.g. burst of HTTP-bridge writes) stay unique even
// before the random suffix collides. djb2 (32-bit) collides at
// surprisingly low cardinalities (~77k strings → 50% collision under
// birthday math).
let episodeIdCounter = 0;
function nextEpisodeIdCounter(): number {
  episodeIdCounter = (episodeIdCounter + 1) >>> 0;
  return episodeIdCounter;
}

// ────────────────────────────────────────────────────────────────────────────
// Read
// ────────────────────────────────────────────────────────────────────────────

/** Optional cached inputs for activity reads. */
export interface ReadActivityCache {
  /** Caller-supplied source-note frontmatter snapshot, equivalent to
   *  `app.metadataCache.getFileCache(file)?.frontmatter`. When omitted
   *  `readActivity` falls back to the original `getFileCache` call. */
  sourceFrontmatter?: Record<string, unknown> | null;
  /** True when `sourceFrontmatter` was parsed from the supplied source bytes. */
  sourceFrontmatterFromSource?: boolean;
  /** Caller-supplied legacy sidecar frontmatter, when already available. */
  sidecarFrontmatter?: Record<string, unknown> | null;
  /** True when `sidecarFrontmatter` was parsed from the supplied sidecar bytes. */
  sidecarFrontmatterFromSource?: boolean;
  /** Caller-supplied source note bytes, including the machine-readable appendix. */
  sourceText?: string;
  /** Caller-supplied legacy sidecar bytes, including its older JSON copy. */
  sidecarText?: string;
}

/**
 * Synchronous compatibility read for callers that cannot await. It can read
 * the appendix when the caller already has source bytes; provenance surfaces
 * that need sidecar reads should use `readActivityAsync`.
 */
export function readActivity(
  app: App,
  file: TFile,
  cache?: ReadActivityCache,
): ActivityEntry[] {
  // Defense in depth: provenance lens / activity panel may render
  // mid-teardown. Runtime activity is scoped to the actual App object, so a
  // same-path note in another vault cannot inherit this vault's entries.
  // Without an App there is no safe vault identity, so fail closed.
  if (!app) {
    return [];
  }
  const runtimeActivityCache = runtimeStateFor(app).activity;
  const fm = cache?.sourceFrontmatter !== undefined
    ? cache.sourceFrontmatter
    : app.metadataCache.getFileCache(file)?.frontmatter;
  const provenancePath = provenancePathFromFrontmatter(fm ?? undefined) ?? provenanceSidecarPath(app, file);
  const sidecarMatchOptions = {
    app,
    sourceFrontmatter: fm ?? undefined,
    sidecarPath: provenancePath,
  };
  const sidecar = cache?.sidecarFrontmatter === undefined ? app.vault.getAbstractFileByPath(provenancePath) : null;
  const sidecarFm = cache?.sidecarFrontmatter !== undefined ? cache.sidecarFrontmatter
    : sidecar ? app.metadataCache.getFileCache(sidecar as TFile)?.frontmatter : undefined;
  const sidecarEntries = activityFromSidecar(app, file, sidecarMatchOptions, cache?.sidecarText, sidecarFm, cache?.sidecarFrontmatterFromSource);
  const entries = [
    ...(cache?.sidecarText === undefined ? runtimeActivityCache.get(file.path) ?? [] : []),
    ...(sidecarEntries ?? []),
    ...readActivityFromFrontmatter(fm ?? undefined),
    ...(cache?.sourceText
      ? (() => {
        const parsed = activitySourceParse(
          app,
          file.path,
          cache.sourceText,
          cache.sourceFrontmatterFromSource ? cache.sourceFrontmatter ?? undefined : undefined,
        );
        return [...parsed.appendix.entries, ...parsed.legacyJsonEntries];
      })()
      : []),
  ];
  return dedupeActivityEntries(entries);
}

/**
 * Read activity from the owning note appendix, legacy frontmatter, and the
 * legacy sidecar. Provenance surfaces must use this complete reader.
 */
export async function readActivityAsync(
  app: App,
  file: TFile,
  cache?: ReadActivityCache,
): Promise<ActivityEntry[]> {
  if (!app) return [];
  const snapshot = await readActivitySources(app, file, cache);
  const entries = dedupeActivityEntries([
    ...snapshot.sidecarEntries,
    ...snapshot.frontmatterEntries,
    ...snapshot.appendixEntries,
  ]);
  runtimeStateFor(app).activity.set(file.path, entries);
  return entries;
}

export function readLegacyFrontmatterActivity(app: App, file: TFile): ActivityEntry[] {
  // Defense in depth: teardown race — return [] rather than deref.
  if (!app) return [];
  return readActivityFromFrontmatter(app.metadataCache.getFileCache(file)?.frontmatter);
}

export function provenanceSidecarPath(app: App, file: TFile): string {
  // Defense in depth: teardown race — fall back to a path that's
  // computable without metadataCache so callers can still log a string.
  if (!app) {
    const stem = sanitizeVaultSegment(file.basename, "molbio-note", 56);
    const id = `path-${stableHash(file.path)}`;
    return `${PROVENANCE_FOLDER}/${stem}--${sanitizeVaultSegment(id, "source", 48)}.md`;
  }
  const fm = app.metadataCache.getFileCache(file)?.frontmatter;
  const id = frontmatterMolBioId(fm) ?? `path-${stableHash(file.path)}`;
  const stem = sanitizeVaultSegment(file.basename, "molbio-note", 56);
  return `${PROVENANCE_FOLDER}/${stem}--${sanitizeVaultSegment(id, "source", 48)}.md`;
}

export interface ActivityExtractionPreview {
  file: TFile;
  path: string;
  count: number;
  provenancePath: string;
}

export interface ActivityIntoNotesPreview {
  file: TFile;
  path: string;
  appendixCount: number;
  frontmatterCount: number;
  sidecarCount: number;
  eventsToCopy: number;
  sidecarFile?: TFile;
}

interface VerifiedSidecar {
  file: TFile;
  path: string;
  revision: string;
  owner: TFile;
  ownerPath: string;
  ownerRevision: string;
}

export interface ActivityIntoNotesMigrationResult {
  scanned: number;
  migrated: number;
  copied: number;
  verified: number;
  failures: string[];
  verifiedSidecars: VerifiedSidecar[];
}

/** Preview all activity that can be copied from legacy sources into notes. */
export async function previewActivityIntoNotes(app: App): Promise<ActivityIntoNotesPreview[]> {
  if (!app) return [];
  const out: ActivityIntoNotesPreview[] = [];
  for (const file of app.vault.getMarkdownFiles()) {
    if (isLegacyProvenanceSidecarPath(file.path)) continue;
    const sources = await readActivitySources(app, file);
    const legacyEntries = dedupeActivityEntries([
      ...sources.frontmatterEntries,
      ...sources.sidecarEntries,
    ]);
    const appendixKeys = new Set(sources.appendixEntries.map(activityDedupeKey));
    const eventsToCopy = legacyEntries.filter((entry) => !appendixKeys.has(activityDedupeKey(entry))).length;
    if (eventsToCopy === 0 && sources.sidecarEntries.length === 0) continue;
    out.push({
      file,
      path: file.path,
      appendixCount: sources.appendixEntries.length,
      frontmatterCount: sources.frontmatterEntries.length,
      sidecarCount: sources.sidecarEntries.length,
      eventsToCopy,
      ...(sources.sidecarFile ? { sidecarFile: sources.sidecarFile } : {}),
    });
  }
  return out;
}

/** Copy readable legacy events into each owner note, then verify each ID/key. */
export async function migrateActivityIntoNotes(
  app: App,
  files?: TFile[],
): Promise<ActivityIntoNotesMigrationResult> {
  if (!app) return { scanned: 0, migrated: 0, copied: 0, verified: 0, failures: [], verifiedSidecars: [] };
  const candidates = files ?? app.vault.getMarkdownFiles().filter((file) => !isLegacyProvenanceSidecarPath(file.path));
  const result: ActivityIntoNotesMigrationResult = {
    scanned: candidates.length,
    migrated: 0,
    copied: 0,
    verified: 0,
    failures: [],
    verifiedSidecars: [],
  };
  const verifiedSidecarPaths = new Set<string>();
  const recordSidecar = (owner: TFile, snapshot: ActivitySourceSnapshot) => {
    const { sidecarFile, sidecarText, sourceText, sidecarEntries, appendixEntries } = snapshot;
    if (!sidecarFile || !sidecarText || !sourceText || !sidecarEntries.length || verifiedSidecarPaths.has(sidecarFile.path)) return;
    const copied = new Set(appendixEntries.map(activityDedupeKey));
    if (!sidecarEntries.every(entry => copied.has(activityDedupeKey(entry)))) return;
    verifiedSidecarPaths.add(sidecarFile.path);
    result.verifiedSidecars.push({
      file: sidecarFile, path: sidecarFile.path, revision: computeVaultRevision(sidecarText),
      owner, ownerPath: owner.path, ownerRevision: computeVaultRevision(sourceText),
    });
  };
  for (const file of candidates) {
    if (isLegacyProvenanceSidecarPath(file.path)) continue;
    try {
      const before = await readActivitySources(app, file);
      const legacyEntries = dedupeActivityEntries([
        ...before.frontmatterEntries,
        ...before.sidecarEntries,
      ]);
      if (legacyEntries.length === 0) continue;
      const appendixKeys = new Set(before.appendixEntries.map(activityDedupeKey));
      const toCopy = legacyEntries.filter((entry) => !appendixKeys.has(activityDedupeKey(entry)));
      if (toCopy.length === 0) {
        recordSidecar(file, before);
        continue;
      }
      await appendActivityEntriesToNote(app, file, toCopy);
      result.copied += toCopy.length;
      const after = await readActivitySources(app, file);
      const afterKeys = new Set(after.appendixEntries.map(activityDedupeKey));
      const verified = toCopy.every((entry) => afterKeys.has(activityDedupeKey(entry)));
      if (!verified) {
        result.failures.push(file.path);
        continue;
      }
      result.migrated++;
      result.verified += toCopy.length;
      if (after.sidecarFile === before.sidecarFile && before.sidecarText === after.sidecarText) {
        recordSidecar(file, after);
      }
    } catch {
      result.failures.push(file.path);
    }
  }
  return result;
}

/** Request system trash with vault trash as fallback, even when permanent deletion is configured. */
export async function trashLegacyActivitySidecars(app: App, files: readonly VerifiedSidecar[]): Promise<number> {
  if (!app || typeof app.vault.trash !== "function") return 0;
  let moved = 0;
  for (const { file, path, revision, owner, ownerPath, ownerRevision } of files) {
    const unchanged = () => file.path === path && owner.path === ownerPath
      && app.vault.getAbstractFileByPath(path) === file && app.vault.getAbstractFileByPath(ownerPath) === owner;
    if (!isLegacyProvenanceSidecarPath(path) || !unchanged()) continue;
    try {
      const [note, sidecar] = await Promise.all([app.vault.read(owner), app.vault.read(file)]);
      if (!unchanged() || computeVaultRevision(note) !== ownerRevision || computeVaultRevision(sidecar) !== revision) continue;
      await app.vault.trash(file, true);
      moved++;
    } catch {
      // A missing, offline or locked file is counted as skipped by the caller.
    }
  }
  return moved;
}

/**
 * Compatibility preview for the previous advanced command. New migration
 * UI uses `previewActivityIntoNotes`, which includes all legacy sources.
 */
export function previewFrontmatterActivityExtraction(app: App): ActivityExtractionPreview[] {
  // Defense in depth: teardown race — the migration preview path
  // can fire from a settings panel that survived a reload.
  if (!app) return [];
  const out: ActivityExtractionPreview[] = [];
  for (const file of app.vault.getMarkdownFiles()) {
    if (isLegacyProvenanceSidecarPath(file.path)) continue;
    const count = readLegacyFrontmatterActivity(app, file).length;
    if (count === 0) continue;
    out.push({
      file,
      path: file.path,
      count,
      provenancePath: provenanceSidecarPath(app, file),
    });
  }
  return out;
}

export async function extractFrontmatterActivityToProvenance(
  app: App,
  files?: TFile[],
): Promise<{ scanned: number; migrated: number; entries: number; paths: string[] }> {
  // Defense in depth: teardown race — bail with a zero report so
  // callers (settings panel migration button) get a clean shape back.
  if (!app) return { scanned: 0, migrated: 0, entries: 0, paths: [] };
  const candidates = files ?? previewFrontmatterActivityExtraction(app).map((item) => item.file);
  let migrated = 0;
  let entries = 0;
  const paths: string[] = [];
  for (const file of candidates) {
    const legacy = stableIdsForLegacyEntries(readLegacyFrontmatterActivity(app, file), file.path);
    if (legacy.length === 0) continue;
    try {
      await appendActivityEntriesToNote(app, file, legacy);
      const after = await readActivityAsync(app, file);
      if (!legacy.every((entry) => after.some((item) => activityDedupeKey(item) === activityDedupeKey(entry)))) continue;
    } catch {
      continue;
    }
    migrated++;
    entries += legacy.length;
    paths.push(file.path);
  }
  return { scanned: candidates.length, migrated, entries, paths };
}

function readActivityFromFrontmatter(fm: Record<string, unknown> | undefined): ActivityEntry[] {
  if (!fm || !Array.isArray(fm.activity)) return [];
  const out: ActivityEntry[] = [];
  for (const raw of fm.activity) {
    if (raw == null || typeof raw !== "object") continue;
    const entry = raw as Partial<StoredEntry>;
    if (typeof entry.t !== "string" || typeof entry.a !== "string") continue;
    out.push({
      time: entry.t,
      action: entry.a,
      detail: typeof entry.d === "string" ? entry.d : "",
      // Default to "user" for entries written before the by field existed.
      by: typeof entry.b === "string" && entry.b.length > 0 ? entry.b : "user",
      metadata: isActivityMetadata(entry.m) ? entry.m : undefined,
      id: typeof entry.id === "string" && entry.id.length > 0 ? entry.id : undefined,
      valid_from: typeof entry.vf === "string" && entry.vf.length > 0 ? entry.vf : undefined,
      invalidated_by: typeof entry.ib === "string" && entry.ib.length > 0 ? entry.ib : undefined,
      source: typeof entry.src === "string" && entry.src.length > 0 ? entry.src : undefined,
    });
  }
  return out;
}

// ────────────────────────────────────────────────────────────────────────────
// Write
// ────────────────────────────────────────────────────────────────────────────

interface ActivityAppendOptions {
  appendixOnly?: boolean;
  onSaved?: (source: string) => void;
  beforeWrite?: (source: string, next: string) => Promise<void>;
  canAppend?: (source: string) => boolean;
}

const activityAppendSkipped = new Error("Activity append skipped");

/**
 * Append a new activity entry to the note's collapsed activity callout.
 * `vault.process` reads and commits the owning note atomically. Activity
 * entries stay in the appendix; derived count/date Properties use the shared
 * generated-value ownership marker. `appendixOnly` skips legacy history and
 * metadata entirely and preserves every byte outside the Activity callout.
 * `onSaved` receives its exact committed bytes for revision-checked undo.
 *
 * Fails silently if the file can't be processed — activity logging should
 * never block a user action (e.g. a feature add succeeds even if the log
 * append fails).
 */
export async function logActivity(
  app: App,
  file: TFile,
  action: string,
  detail: string,
  by: ActivityBy = "user",
  metadata?: ActivityMetadata,
  agentRunId?: string,
  options: ActivityAppendOptions = {},
): Promise<boolean> {
  // Defense in depth: activity logging must never block or crash the
  // caller's primary action. If the plugin tore down between issuing the
  // modal click and reaching this write, silently no-op.
  if (!app) return false;
  const timestamp = new Date().toISOString();
  const newEntry: StoredEntry = {
    t: timestamp,
    a: action,
    d: detail,
    b: by,
    id: action === "agent-terminal" && agentRunId ? `agent-run-${agentRunId}` : makeEpisodeId(timestamp, by, action, detail),
    ...(metadata ? { m: sanitizeActivityMetadata(metadata) } : {}),
  };

  try {
    await enqueueActivityWrite(app, file.path, async () => {
      if (agentRunId) agentRunBookkeepingPaths(app).add(file.path);
      try { await appendActivityEntriesToNote(app, file, [storedToActivityEntry(newEntry)], options); }
      finally { if (agentRunId) agentRunBookkeepingPaths(app).delete(file.path); }
    });
    return true;
  } catch (err) {
    if (err === activityAppendSkipped) return false;
    console.warn("[molbio] activity log write failed:", err);
    return false;
  }
}

// Only run activity writes are excluded from run result discovery.
const runBookkeeping = new WeakMap<object, Set<string>>();
export function agentRunBookkeepingPaths(app: object): Set<string> {
  let paths = runBookkeeping.get(app);
  if (!paths) { paths = new Set(); runBookkeeping.set(app, paths); }
  return paths;
}

export interface ActivityRecordInput {
  action: string;
  detail: string;
  by?: ActivityBy;
  metadata?: ActivityMetadata;
  /** Update this event in place, as one typing burst does, instead of adding one. */
  id?: string;
}

/** Produce the complete note bytes, including Activity, before a reviewed write. */
export function planNoteTextWithActivity(
  source: string,
  filePath: string,
  activity: ActivityRecordInput & { id?: string; time?: string; valid_from?: string },
  prior: readonly ActivityEntry[] = [],
): string {
  const entry = createActivityEntry(activity.action, activity.detail, activity.by ?? "user", activity.metadata);
  if (activity.id) entry.id = activity.id;
  if (activity.time) entry.time = activity.time;
  if (activity.valid_from) entry.valid_from = activity.valid_from;
  return appendActivityEntriesToSource(null, source, filePath, [entry], prior);
}

export interface ActivitySourceMutation<T> {
  source: string;
  value: T;
}

export type ActivitySourceMutationResult<T> = ActivitySourceMutation<T>;

/**
 * Apply a note mutation and its activity entry in one atomic vault write.
 * Returning null from `transform` leaves the note and log unchanged.
 */
export async function processNoteTextWithActivity<T>(
  app: App,
  file: TFile,
  transform: (source: string) => ActivitySourceMutation<T> | null,
  activity: ActivityRecordInput | ((value: T) => ActivityRecordInput),
  options: { skipUnchanged?: boolean; beforeWrite?: (source: string, next: string) => Promise<void>; beforeCommit?: () => void; undoEntry?: UndoEntry; onUndoWarning?: (message: string) => void; preserveProperties?: boolean } = {},
): Promise<ActivitySourceMutationResult<T> | null> {
  // Every Undo and Redo replay passes its entry here, so this is the one place that keeps a replay from overwriting
  // text the person has typed in the note's open editor and not saved. The route's own checks (drift, topology) run
  // first; then the editor is compared with the exact bytes about to be replaced, and again at the commit.
  let replacedSource: string | undefined;
  const replayTransform = options.undoEntry ? (source: string) => {
    const mutation = transform(source);
    if (openEditorDiffers(app, file, source)) throw new UnsavedEditorEditsError();
    replacedSource = source;
    return mutation;
  } : transform;
  const replayCommit = () => {
    options.beforeCommit?.();
    if (replacedSource !== undefined && openEditorDiffers(app, file, replacedSource)) throw new UnsavedEditorEditsError();
  };
  const commitInEditor = options.undoEntry ? (source: string, next: string, readCommitted: () => Promise<string>) =>
    saveHistoryInEditor(app, file, source, next, readCommitted) : undefined;
  if (options.undoEntry?.agentEdit) {
    // Exact restoration cannot append Activity to the note it is restoring.
    // The separate ledger preserves Undo/Redo as a new, guarded write instead.
    let pending: AgentWriteRecord | undefined;
    let replay: ActivitySourceMutationResult<T> | null = null;
    let record: Parameters<typeof beginAgentWrite>[1] | undefined;
    try {
      await atomicProcessVaultText(app, file, (source) => {
        replay = replayTransform(source);
        return replay?.source ?? source;
      }, { beforeCommit: replayCommit, commitInEditor, beforeWrite: async (source, next) => {
        const input = typeof activity === "function" ? activity(replay!.value) : activity;
        record = { actor: "user", operation: input.detail.startsWith("Redo:") ? "redo-agent-edit" : "undo-agent-edit",
          summary: input.detail, parents: [{ path: file.path, revision: computeVaultRevision(source) }],
          targets: [{ path: file.path, revision: computeVaultRevision(next) }],
          changes: { agentWriteId: options.undoEntry!.agentEdit!.writeId, textChanges: [{ path: file.path }] } };
        pending = await beginAgentWrite(app, record);
      } });
    } catch (error) {
      if (pending) { try { await settleAgentWrite(app, pending, null); } catch { /* Keep the pending record visible for recovery. */ } }
      throw error;
    }
    if (pending && record) {
      try { await updatePendingAgentWrite(app, pending, { ...record, committed: true }); } catch { /* Settlement can still succeed. */ }
      try { await settleAgentWrite(app, pending, record); }
      catch { options.onUndoWarning?.("The edit was restored, but its ledger record could not be settled. Check vault permissions and disk space."); }
    }
    return replay;
  }
  const prior = await readActivityAsync(app, file);
  let committed: ActivitySourceMutationResult<T> | null = null;
  await atomicProcessVaultText(app, file, (source) => {
    const mutation = replayTransform(source);
    if (!mutation) {
      committed = null;
      return source;
    }
    const input = typeof activity === "function" ? activity(mutation.value) : activity;
    const entry = createActivityEntry(
      input.action,
      input.detail,
      input.by ?? "user",
      input.metadata,
    );
    if (input.id) entry.id = input.id;
    const nextSource = appendActivityEntriesToSource(
      app,
      mutation.source,
      file.path,
      [entry],
      prior,
      options.preserveProperties || Boolean(options.undoEntry?.topologyChange),
    );
    committed = { source: nextSource, value: mutation.value };
    return nextSource;
  }, { ...options, beforeCommit: replayCommit, commitInEditor });
  if (!committed) return null;
  await readActivityAsync(app, file);
  return committed;
}

function createActivityEntry(
  action: string,
  detail: string,
  by: ActivityBy,
  metadata?: ActivityMetadata,
): ActivityEntry {
  const timestamp = new Date().toISOString();
  return {
    time: timestamp,
    action,
    detail,
    by,
    id: makeEpisodeId(timestamp, by, action, detail),
    ...(metadata ? { metadata: sanitizeActivityMetadata(metadata) } : {}),
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Episode helpers
// ────────────────────────────────────────────────────────────────────────────

export interface LogEpisodeInput {
  /** Episode kind — see EpisodeKind. Free-form strings tolerated. */
  action: string;
  /** Human-readable one-liner describing the Episode. */
  detail: string;
  /** Who originated the Episode (user, http-bridge, mcp, …). */
  by?: ActivityBy;
  /** Optional structured metadata. */
  metadata?: ActivityMetadata;
  /** Optional explicit Episode id — auto-generated when omitted. */
  id?: string;
  /** Optional "valid from" ISO timestamp. Defaults to now. */
  valid_from?: string;
  /** Tool/operation that emitted the Episode (e.g. `mcp.digest`). */
  source?: string;
  /**
   * Id of a prior Episode that this new one supersedes. When supplied, the
   * prior Episode's `invalidated_by` field is updated in-place to point at
   * the new Episode's id. The provenance lens uses this trail to render
   * "X was superseded by Y" arrows.
   */
  supersedes?: string;
}

/**
 * Log a richer "Temporal Episode" entry. Mirrors `logActivity` but accepts
 * the structured Episode shape and (optionally) updates a prior Episode in
 * place with `invalidated_by: <new id>`.
 *
 * The new Episode is appended to the owning note's activity callout so every
 * downstream reader sees the same Episode trail.
 *
 * Returns the id of the new Episode so callers can chain (e.g. a follow-up
 * `logEpisode` with `supersedes: <returned id>`).
 *
 * Fails silently like `logActivity` — Episode logging must never block a
 * primary action.
 */
export async function logEpisode(
  app: App,
  file: TFile,
  episode: LogEpisodeInput,
): Promise<string> {
  const now = new Date().toISOString();
  const by = episode.by ?? "user";
  const id = episode.id && episode.id.length > 0
    ? episode.id
    : makeEpisodeId(now, by, episode.action, episode.detail);
  // Defense in depth: same rule as logActivity — episode logging
  // must never block. Return the generated id so callers that chain a
  // supersedes: <id> follow-up still get a usable handle.
  if (!app) return id;

  const newStored: StoredEntry = {
    t: now,
    a: episode.action,
    d: episode.detail,
    b: by,
    id,
    ...(episode.valid_from && episode.valid_from.length > 0 ? { vf: episode.valid_from } : {}),
    ...(episode.source && episode.source.length > 0 ? { src: episode.source } : {}),
    ...(episode.metadata ? { m: sanitizeActivityMetadata(episode.metadata) } : {}),
  };

  try {
    await enqueueActivityWrite(app, file.path, async () => {
      await readActivityAsync(app, file);
      const supersedingEntries: StoredEntry[] = [];
      if (episode.supersedes && episode.supersedes.length > 0) {
        const supersededClone = buildSupersededClone(app, file, episode.supersedes, id);
        if (supersededClone) supersedingEntries.push(supersededClone);
      }
      await appendActivityEntriesToNote(
        app,
        file,
        [newStored, ...supersedingEntries].map(storedToActivityEntry),
      );
    });
  } catch (err) {
    console.warn("[molbio] episode log write failed:", err);
  }
  return id;
}

/**
 * Read the Episode-shaped view of a file's activity log. Same data as
 * `readActivityAsync` but the returned shape is `Episode[]`; legacy entries
 * without explicit IDs receive stable reader-assigned IDs.
 *
 * The supersession trail (`invalidated_by`) is already resolved on disk by
 * `logEpisode`, so callers see the chain directly without a separate walk.
 */
export async function readEpisodes(app: App, file: TFile): Promise<Episode[]> {
  // Defense in depth: readActivity already handles a null app
  // gracefully, but bail early so the no-op path is obvious here too.
  if (!app) return [];
  const entries = await readActivityAsync(app, file);
  return entries.map((entry, index) => activityEntryToEpisode(entry, index, file.path));
}

/**
 * Convenience predicate for callers that only care about Episode-kind
 * entries (skipping the per-modal slugs like `add-feature` that aren't
 * graph-level events). Returns the subset of `readEpisodes(file)` whose
 * action is in the EpisodeKind union.
 */
export async function readGraphEpisodes(app: App, file: TFile): Promise<Episode[]> {
  // Defense in depth: see readEpisodes.
  if (!app) return [];
  return (await readEpisodes(app, file)).filter((ep) => isEpisodeKind(ep.action));
}

function activityEntryToEpisode(
  entry: ActivityEntry,
  index: number,
  notePath: string,
): Episode {
  const id = entry.id && entry.id.length > 0
    ? entry.id
    : makeSyntheticEpisodeId(notePath, entry.time, entry.action, entry.detail, index);
  return {
    id,
    time: entry.time,
    action: entry.action,
    detail: entry.detail,
    by: entry.by,
    ...(entry.valid_from && entry.valid_from.length > 0
      ? { valid_from: entry.valid_from }
      : {}),
    ...(entry.invalidated_by && entry.invalidated_by.length > 0
      ? { invalidated_by: entry.invalidated_by }
      : {}),
    ...(entry.source && entry.source.length > 0 ? { source: entry.source } : {}),
    ...(entry.metadata ? { metadata: entry.metadata } : {}),
  };
}

/**
 * Build a fresh StoredEntry that re-emits a prior Episode with its
 * `invalidated_by` field set to the new Episode's id. Event-ID merging picks
 * the newer (invalidated) version, so the note appendix converges to "prior
 * episode now shows the supersession marker" in the same atomic write.
 *
 * Returns null when the prior Episode cannot be located (e.g. the
 * supersedes id is stale / unknown).
 */
function buildSupersededClone(
  app: App,
  file: TFile,
  priorId: string,
  newId: string,
): StoredEntry | null {
  // Defense in depth: teardown race — caller (logEpisode) is also
  // guarded, but stay defensive.
  if (!app) return null;
  const existing = (runtimeStateFor(app).activity.get(file.path) ?? []).find((entry) => entry.id === priorId);
  if (!existing) return null;
  // Refuse to overwrite a prior supersession. If A.ib is
  // already set (so A was previously superseded by some B), a subsequent
  // C-supersedes-A call MUST NOT silently replace A.ib with C — that
  // would lose the original B→A→C chain and make the dedupe pick a
  // half-broken history. The caller can model the head-of-chain by
  // calling logEpisode({supersedes: B_id}) instead.
  if (existing.invalidated_by && existing.invalidated_by.length > 0) {
    if (existing.invalidated_by === newId) {
      // Idempotent re-emit of the same supersession; safe to skip.
      return null;
    }
    console.warn(
      `[molbio] Episode ${priorId} is already superseded by ${existing.invalidated_by}; ignoring re-supersession by ${newId}.`,
    );
    return null;
  }
  return {
    t: existing.time,
    a: existing.action,
    d: existing.detail,
    b: existing.by,
    id: priorId,
    ib: newId,
    ...(existing.valid_from && existing.valid_from.length > 0
      ? { vf: existing.valid_from }
      : {}),
    ...(existing.source && existing.source.length > 0 ? { src: existing.source } : {}),
    ...(existing.metadata ? { m: sanitizeActivityMetadata(existing.metadata) } : {}),
  };
}

export function makeEpisodeId(
  time: string,
  by: string,
  action: string,
  detail: string,
): string {
  const ts = Math.max(0, Date.parse(time) || Date.now());
  // djb2's 32-bit space (stableHash) collides under
  // surprisingly low cardinality (birthday-paradox ~77k strings). For
  // Episode ids (which are persistent + cross-referenced via
  // invalidated_by) we need a stronger signature:
  //   - monotonic counter so two ids generated in the same ms differ;
  //   - randomUUID suffix (122 bits of entropy) when available;
  //   - falls back to a longer-seed djb2 + Math.random() for environments
  //     without crypto.randomUUID (older Node versions in test harness).
  const counter = nextEpisodeIdCounter().toString(36).padStart(3, "0");
  const seed = `${ts}|${counter}|${by}|${action}|${detail}`;
  const uuidPart = randomIdSuffix();
  return `ep-${ts.toString(36)}-${counter}-${stableHash(seed)}-${uuidPart}`;
}

function randomIdSuffix(): string {
  try {
    const g: { crypto?: { randomUUID?: () => string } } = globalThis;
    if (g.crypto && typeof g.crypto.randomUUID === "function") {
      // Take the first segment of the UUID (8 hex chars) — enough entropy
      // to make collision with the counter+djb2 head astronomically small,
      // without bloating the id length to 36 chars.
      return g.crypto.randomUUID().split("-")[0];
    }
  } catch {
    // crypto unavailable or restricted; fall back below.
  }
  // Math.random() is biased + non-crypto, but combined with the counter
  // + djb2 this is still ample for Episode-id uniqueness in test envs.
  return Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0");
}

function makeSyntheticEpisodeId(
  notePath: string,
  time: string,
  action: string,
  detail: string,
  index: number,
): string {
  const seed = `${notePath}|${time}|${action}|${detail}|${index}`;
  return `ep-syn-${stableHash(seed)}`;
}

interface ActivitySourceSnapshot {
  sourceText?: string;
  sidecarText?: string;
  frontmatterEntries: ActivityEntry[];
  sidecarEntries: ActivityEntry[];
  appendixEntries: ActivityEntry[];
  sidecarFile?: TFile;
}

interface ActivitySourceParseMemo {
  source: string;
  frontmatter: Record<string, unknown> | null;
  appendix: ParsedActivityAppendix;
  legacyJsonEntries: ActivityEntry[];
}

async function readActivitySources(
  app: App,
  file: TFile,
  cache?: ReadActivityCache,
): Promise<ActivitySourceSnapshot> {
  let sourceText = cache?.sourceText;
  if (sourceText === undefined) {
    try {
      sourceText = await app.vault.cachedRead(file);
    } catch {
      sourceText = "";
    }
  }
  const sourceParse = sourceText == null
    ? undefined
    : activitySourceParse(app, file.path, sourceText,
        cache?.sourceFrontmatterFromSource ? cache.sourceFrontmatter : undefined);
  const sourceFm = cache?.sourceFrontmatterFromSource
    ? cache.sourceFrontmatter ?? undefined
    : sourceParse?.frontmatter
      ?? (cache?.sourceFrontmatter !== undefined
        ? cache.sourceFrontmatter ?? undefined
        : app.metadataCache.getFileCache(file)?.frontmatter);
  const frontmatterEntries = stableIdsForLegacyEntries(dedupeActivityEntries([
    ...readActivityFromFrontmatter(sourceFm),
    ...(isLegacyProvenanceSidecarPath(file.path) ? sourceParse?.legacyJsonEntries ?? [] : []),
  ]), file.path);
  const appendixEntries = sourceParse ? cloneActivityEntries(sourceParse.appendix.entries) : [];
  const sidecarPath = provenancePathFromFrontmatter(sourceFm) ?? provenanceSidecarPath(app, file);
  const sidecarCandidate = app.vault.getAbstractFileByPath(sidecarPath);
  if (!isFileLikeActivityFile(sidecarCandidate)) {
    return { frontmatterEntries, sidecarEntries: [], appendixEntries };
  }
  const sidecarFile = sidecarCandidate;
  const sidecarText = cache?.sidecarText ?? await app.vault.cachedRead(sidecarFile).catch(() => "");
  const cachedSidecar = cache?.sidecarFrontmatterFromSource || cache?.sidecarFrontmatter !== undefined
    ? cache?.sidecarFrontmatter
    : app.metadataCache.getFileCache(sidecarFile)?.frontmatter;
  const sidecarMatchOptions = { app, sourceFrontmatter: sourceFm, sidecarPath };
  const sidecarEntries = activityFromSidecar(app, file, sidecarMatchOptions, sidecarText, cachedSidecar, cache?.sidecarFrontmatterFromSource);
  return sidecarEntries === null
    ? { frontmatterEntries, sidecarEntries: [], appendixEntries }
    : { frontmatterEntries, sidecarEntries: stableIdsForLegacyEntries(sidecarEntries, file.path), appendixEntries, sidecarFile, sourceText, sidecarText };
}

function activityFromSidecar(
  app: App, file: TFile,
  match: { app: App; sourceFrontmatter?: Record<string, unknown>; sidecarPath: string },
  text: string | undefined, cached: Record<string, unknown> | null | undefined, fromSource?: boolean,
): ActivityEntry[] | null {
  const parsed = text ? activitySourceParse(app, match.sidecarPath, text, fromSource ? cached : undefined) : undefined;
  const sidecarFm = fromSource ? cached : parsed?.frontmatter ?? cached;
  if (!isProvenanceSidecarFrontmatter(sidecarFm, file, match)) return null;
  return dedupeActivityEntries([
    ...readActivityFromFrontmatter(sidecarFm ?? undefined),
    ...(parsed?.legacyJsonEntries ?? []),
  ]);
}

function isFileLikeActivityFile(value: unknown): value is TFile {
  if (!value || typeof value !== "object") return false;
  const file = value as { path?: unknown; basename?: unknown; extension?: unknown };
  return typeof file.path === "string"
    && typeof file.basename === "string"
    && typeof file.extension === "string";
}

function readLegacyActivityJson(source: string): ActivityEntry[] {
  const match = source.match(/```molbio-activity-json\s*\r?\n([\s\S]*?)\r?\n```/);
  if (!match) return [];
  try {
    const parsed: unknown = JSON.parse(match[1]);
    return Array.isArray(parsed)
      ? parsed.map(activityLikeToStoredEntry)
        .filter((entry): entry is StoredEntry => entry != null)
        .map(storedToActivityEntry)
      : [];
  } catch {
    return [];
  }
}

async function appendActivityEntriesToNote(
  app: App,
  file: TFile,
  entries: readonly ActivityEntry[],
  options: ActivityAppendOptions = {},
): Promise<void> {
  if (!app || typeof app.vault.process !== "function") {
    throw new Error("Atomic activity writes require vault.process().");
  }
  const process = (transform: (source: string) => string) => {
    const guarded = (source: string) => {
      if (options.canAppend?.(source) === false) throw activityAppendSkipped;
      return transform(source);
    };
    return options.beforeWrite
      ? atomicProcessVaultText(app, file, guarded, { beforeWrite: options.beforeWrite })
      : app.vault.process(file, guarded);
  };
  if (options.appendixOnly) {
    // Primer notes own only their Activity callout. Do not read legacy metadata
    // or import history from Properties, examples, or provenance sidecars.
    let savedSource = "";
    await process((source) => {
      const events = mergeMachineEvents([
        ...readActivityAppendix(source).machineEvents,
        ...entries.map(entry => activityEntryToMachineEvent(entry, file.path)),
      ]);
      return savedSource = rewriteActivityAppendix(source, events);
    });
    options.onSaved?.(savedSource);
    return;
  }
  const prior = await readActivityAsync(app, file);
  let savedSource = "";
  await process((source) =>
    savedSource = appendActivityEntriesToSource(app, source, file.path, entries, prior),
  );
  options.onSaved?.(savedSource);
  await readActivityAsync(app, file);
}

function appendActivityEntriesToSource(
  app: App | null,
  source: string,
  filePath: string,
  entries: readonly ActivityEntry[],
  prior: readonly ActivityEntry[],
  preserveProperties = false,
): string {
  const incoming = entries.map((entry) => activityEntryToMachineEvent(entry, filePath));
  const sourceParse = app ? activitySourceParse(app, filePath, source) : {
    frontmatter: parseSourceFrontmatter(source).frontmatter,
    appendix: readActivityAppendix(source),
  };
  const sourceFm = sourceParse.frontmatter ?? {};
  const current = sourceParse.appendix;
  const latestFrontmatter = readActivityFromFrontmatter(sourceFm);
  const mergedEvents = mergeMachineEvents([
    ...current.machineEvents,
    ...prior.map((entry) => activityEntryToMachineEvent(entry, filePath)),
    ...latestFrontmatter.map((entry) => activityEntryToMachineEvent(entry, filePath)),
    ...incoming,
  ]);
  const updated = rewriteActivityAppendix(source, mergedEvents);
  if (preserveProperties) return updated;
  const activity = mergedEvents
    .map(machineEventToActivityEntry)
    .filter((entry): entry is ActivityEntry => entry != null);
  const latestTime = activity.reduce((latest, entry) => entry.time > latest ? entry.time : latest, "");
  const internalMetadata = readCloningNoteMetadata(source, sourceFm);
  const rawGenerated = internalMetadata[GENERATED_PROPERTY_VALUES_KEY];
  const generated = rawGenerated !== null && typeof rawGenerated === "object" && !Array.isArray(rawGenerated)
    ? rawGenerated as Record<string, unknown>
    : {};
  const hasCount = Object.prototype.hasOwnProperty.call(internalMetadata, "molbio-activity-count")
    || Object.prototype.hasOwnProperty.call(generated, "molbio-activity-count");
  const hasLastActivity = Object.prototype.hasOwnProperty.call(internalMetadata, "molbio-last-activity")
    || Object.prototype.hasOwnProperty.call(generated, "molbio-last-activity");
  if (!hasCount && !hasLastActivity) return updated;
  const generatedState = { ...internalMetadata };
  const generatedUpdates: Record<string, unknown> = {};
  for (const [key, value] of [
    ["molbio-activity-count", activity.length],
    ["molbio-last-activity", latestTime],
  ] as const) {
    if (key === "molbio-activity-count" && !hasCount) continue;
    if (key === "molbio-last-activity" && !hasLastActivity) continue;
    const userFacingAlias = key === "molbio-last-activity" ? "last-activity" : undefined;
    const update = generatedPropertyUpdate(sourceFm, key, value, generatedState, userFacingAlias);
    if (update) {
      Object.assign(generatedUpdates, update);
      Object.assign(generatedState, update);
    }
  }
  if (Object.keys(generatedUpdates).length === 0) return updated;
  return applyCloningNoteMetadataUpdates(updated, generatedUpdates);
}

function isActivityMetadata(value: unknown): value is ActivityMetadata {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeActivityMetadata(metadata: ActivityMetadata): ActivityMetadata {
  const out: ActivityMetadata = {};
  for (const [key, value] of Object.entries(metadata) as Array<[keyof ActivityMetadata, unknown]>) {
    if (value == null) continue;
    if (key === "sourceRevision") {
      const revision = normalizeResultSourceRevision(value);
      if (revision) out.sourceRevision = revision;
    } else if (key === "sourceRevisions" && Array.isArray(value)) {
      const revisions = value.map(normalizeResultSourceRevision)
        .filter((revision): revision is ResultSourceRevision => !!revision);
      if (revisions.length > 0) out.sourceRevisions = revisions;
    } else if (key === "domesticationMutations" && Array.isArray(value)) {
      const records = value.flatMap((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return [];
        const raw = item as Record<string, unknown>;
        const requiredStrings = [
          "partId",
          "partName",
          "id",
          "sourceSequenceHash",
          "enzyme",
          "siteId",
          "recognition",
          "from",
          "to",
          "reviewStatus",
        ] as const;
        const normalized = Object.fromEntries(requiredStrings.map((field) => [
          field,
          typeof raw[field] === "string" ? raw[field].trim() : "",
        ])) as Record<(typeof requiredStrings)[number], string>;
        if (requiredStrings.some((field) => !normalized[field])) return [];
        const sitePosition = typeof raw.sitePosition === "number" && Number.isFinite(raw.sitePosition)
          ? raw.sitePosition
          : NaN;
        const mutationPosition = typeof raw.mutationPosition === "number" && Number.isFinite(raw.mutationPosition)
          ? raw.mutationPosition
          : NaN;
        const score = typeof raw.score === "number" && Number.isFinite(raw.score)
          ? raw.score
          : NaN;
        if (![sitePosition, mutationPosition, score].every(Number.isFinite)) return [];
        const sourcePath = typeof raw.sourcePath === "string" ? raw.sourcePath.trim() : "";
        const sourceNoteName = typeof raw.sourceNoteName === "string" ? raw.sourceNoteName.trim() : "";
        return [{
          ...normalized,
          ...(sourcePath ? { sourcePath } : {}),
          ...(sourceNoteName ? { sourceNoteName } : {}),
          sitePosition,
          mutationPosition,
          score,
        }];
      });
      if (records.length > 0) out.domesticationMutations = records;
    } else if (Array.isArray(value)) {
      const strings = value
        .map((item) => typeof item === "string" ? item.trim() : "")
        .filter((item) => item.length > 0);
      if (strings.length > 0) (out as Record<string, unknown>)[key] = strings;
    } else if (key === "hashes" && value != null && typeof value === "object") {
      const hashes = Object.fromEntries(Object.entries(value as Record<string, unknown>)
        .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].trim().length > 0));
      if (Object.keys(hashes).length > 0) out.hashes = hashes;
    } else if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) (out as Record<string, unknown>)[key] = trimmed;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      // Scientific results include counts, lengths, temperatures and scores.
      // Keep zero too; JSON cannot represent NaN or either infinity.
      (out as Record<string, unknown>)[key] = value;
    } else if (
      key === "outputCollision"
      && value != null
      && typeof value === "object"
    ) {
      // Nested object — preserve only string sub-fields and only when both
      // halves of the pair are present. A half-populated collision record
      // (requested but no resolved, or vice versa) is meaningless to the
      // renderer and would just sit in the YAML as noise.
      const raw = value as { requested?: unknown; resolved?: unknown };
      const requested = typeof raw.requested === "string" ? raw.requested.trim() : "";
      const resolved = typeof raw.resolved === "string" ? raw.resolved.trim() : "";
      if (requested.length > 0 && resolved.length > 0) {
        (out as Record<string, unknown>)[key] = { requested, resolved };
      }
    }
  }
  return out;
}

interface ParsedActivityAppendix {
  entries: ActivityEntry[];
  machineEvents: unknown[];
}

const MAX_ACTIVITY_SOURCE_MEMOS = 8;

function activitySourceParse(
  app: App,
  path: string,
  source: string,
  sourceFrontmatterHint?: Record<string, unknown> | null,
): ActivitySourceParseMemo {
  const memos = runtimeStateFor(app).sourceParses;
  const prior = memos.get(path);
  if (prior?.source === source) {
    if (sourceFrontmatterHint !== undefined) prior.frontmatter = sourceFrontmatterHint;
    memos.delete(path);
    memos.set(path, prior);
    return prior;
  }
  const memo: ActivitySourceParseMemo = {
    source,
    frontmatter: sourceFrontmatterHint !== undefined
      ? sourceFrontmatterHint
      : parseSourceFrontmatter(source).frontmatter,
    appendix: readActivityAppendix(source),
    legacyJsonEntries: isLegacyProvenanceSidecarPath(path)
      ? readLegacyActivityJson(source)
      : [],
  };
  memos.delete(path);
  memos.set(path, memo);
  while (memos.size > MAX_ACTIVITY_SOURCE_MEMOS) {
    const oldest = memos.keys().next().value;
    if (oldest === undefined) break;
    memos.delete(oldest);
  }
  return memo;
}

function cloneActivityEntries(entries: readonly ActivityEntry[]): ActivityEntry[] {
  return entries.map((entry) => ({
    ...entry,
    ...(entry.metadata ? { metadata: sanitizeActivityMetadata(entry.metadata) } : {}),
  }));
}

interface ActivityAppendixBlock {
  header: number;
  end: number;
  prefix: string;
  managedLines: number[];
  empty: boolean;
}

/** Read and locate only live body callouts; the writer uses these same ranges. */
function parseActivityAppendix(source: string) {
  const properties = plasmidPropertiesBoundary(source);
  const lines = markdownBodyLines(source, properties && properties.closedEnd === undefined
    && !parseSourceFrontmatter(source.slice(0, properties.end)).present ? { frontmatterEnd: 0 } : undefined);
  const blocks: ActivityAppendixBlock[] = [];
  const machineEvents: unknown[] = [];
  for (let start = 0; start < lines.length; start++) {
    const header = lines[start];
    if (!header.active || header.content.trim() !== `[!info]- ${ACTIVITY_APPENDIX_TITLE}`
      || header.containers.at(-1)?.kind !== "quote") continue;
    const parents = header.containers;
    const within = (index: number) => parents.every((parent, depth) => lines[index].containers[depth] === parent);
    let end = start + 1;
    while (end < lines.length && within(end)) {
      // A sibling callout may reuse the same quote container without a blank line.
      if (lines[end].active && lines[end].containers.length === parents.length
        && /^\[![^\]]+\]/.test(lines[end].content.trimStart())) break;
      end++;
    }
    const managedLines: number[] = [];
    for (let index = start + 1; index < end; index++) {
      const opening = lines[index];
      if (opening.containers.length !== parents.length || opening.fenceStart !== ACTIVITY_APPENDIX_LANGUAGE) continue;
      const marker = opening.content.trim().match(/^(`{3,}|~{3,})/)![1];
      const closing = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \\t]*$`);
      let close = index + 1;
      while (close < end && !(lines[close].containers.length === parents.length
        && closing.test(lines[close].content))) close++;
      if (close >= end) continue;
      try {
        const parsed: unknown = JSON.parse(lines.slice(index + 1, close).map(line => line.content).join("\n"));
        if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.events)) continue;
        machineEvents.push(...parsed.events);
        for (let line = index; line <= close; line++) managedLines.push(line);
      } catch {
        // Unknown and malformed blocks remain scientist-owned bytes.
      }
      index = close;
    }
    if (managedLines.length) {
      for (let index = start + 1; index < end; index++) {
        const line = lines[index];
        if (line.active && line.containers.length === parents.length + 1
          && line.containers.at(-1)?.kind === "list"
          && /^\[molbio-event:[^\]]+\] /.test(line.content)) managedLines.push(index);
      }
    }
    // A list marker on the header becomes continuation indentation in its body.
    const prefix = header.text.slice(0, header.text.indexOf("[!info]"))
      .replace(/^\uFEFF/, "")
      .replace(/([-+*]|\d+[.)])([ \t]+)/g, (_, marker: string, padding: string) => " ".repeat(marker.length) + padding);
    const empty = lines.slice(start + 1, end).every(line => !line.content.trim());
    blocks.push({ header: start, end, prefix, managedLines, empty });
    start = end - 1;
  }
  return { lines, blocks, machineEvents };
}

function readActivityAppendix(source: string): ParsedActivityAppendix {
  const { machineEvents } = parseActivityAppendix(source);
  return {
    entries: machineEvents.map(machineEventToActivityEntry)
      .filter((entry): entry is ActivityEntry => entry != null),
    machineEvents,
  };
}

/** Scientific inputs captured on saved products, including older products whose
 * cloning metadata contains only whole-note compare-and-swap tokens. */
export function readActivitySourceRevisions(source: string): ResultSourceRevision[] {
  return readActivityAppendix(source).entries.flatMap(({ metadata }) =>
    metadata?.sourceRevisions ?? [metadata?.sourceRevision])
    .map(normalizeResultSourceRevision).filter((value): value is ResultSourceRevision => !!value);
}

function rewriteActivityAppendix(source: string, events: readonly unknown[]): string {
  const { lines, blocks } = parseActivityAppendix(source);
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const appendix = renderActivityAppendix(events);
  // Preserve historical prose-only callouts; reuse empty or machine-owned ones.
  const target = blocks.find(block => block.empty || block.managedLines.length > 0);
  if (!target) {
    const closer = lines.at(-1)?.blockCloser;
    return source + (source ? (source.endsWith("\n") ? newline : newline + newline) : "")
      + (closer ? closer + newline + newline : "") + appendix.join(newline) + newline;
  }
  const remove = new Set(blocks.flatMap(block => block.managedLines));
  const insertion = appendix.slice(1).map(line => target.prefix + line.slice(2)).join(newline) + newline;
  return lines.map((line, index) => {
    const original = remove.has(index) ? "" : source.slice(line.start, line.end);
    if (index !== target.header) return original;
    return original + (original.endsWith("\n") ? "" : newline) + insertion;
  }).join("");
}

function renderActivityAppendix(events: readonly unknown[]): string[] {
  const validEvents = events
    .map((event) => machineEventToActivityEntry(event) && isRecord(event) ? event as ActivityMachineEvent : null)
    .filter((event): event is ActivityMachineEvent => event != null)
    .sort((left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp));
  const lines = [`> [!info]- ${ACTIVITY_APPENDIX_TITLE}`];
  for (const event of validEvents) {
    const summary = oneLine(event.summary);
    lines.push(`> - [molbio-event:${event.id}] ${new Date(event.timestamp).toLocaleString()} · ${oneLine(event.actor)} · ${oneLine(event.operation)}: ${summary}`);
  }
  lines.push(
    `> \`\`\`${ACTIVITY_APPENDIX_LANGUAGE}`,
    ...JSON.stringify({ version: 1, events: [...events] }, null, 2).split("\n").map((line) => `> ${line}`),
    "> ```",
  );
  return lines;
}

function machineEventToActivityEntry(value: unknown): ActivityEntry | null {
  if (!isRecord(value)) return null;
  const id = typeof value.id === "string" ? value.id : "";
  const timestamp = typeof value.timestamp === "string" ? value.timestamp : "";
  const operation = typeof value.operation === "string" ? value.operation : "";
  if (!id || !timestamp || !operation) return null;
  return {
    id,
    time: timestamp,
    by: typeof value.actor === "string" && value.actor ? value.actor : "user",
    action: operation,
    detail: typeof value.summary === "string" ? value.summary : "",
    metadata: isActivityMetadata(value.metadata) ? value.metadata : undefined,
    valid_from: typeof value.validFrom === "string" ? value.validFrom : undefined,
    invalidated_by: typeof value.invalidatedBy === "string" ? value.invalidatedBy : undefined,
    source: typeof value.source === "string" ? value.source : undefined,
  };
}

function activityEntryToMachineEvent(entry: ActivityEntry, notePath: string): ActivityMachineEvent {
  const metadata = entry.metadata ? sanitizeActivityMetadata(entry.metadata) : undefined;
  const explicitReferences = metadata?.inputReferences ?? [];
  const parentReferences = metadata?.parentNoteIds ?? [];
  const hashes = { ...(metadata?.hashes ?? {}) };
  for (const [index, hash] of (metadata?.domesticationSourceHashes ?? []).entries()) {
    hashes[`domestication-source-${index + 1}`] = hash;
  }
  const id = entry.id && entry.id.length > 0
    ? entry.id
    : `legacy-${stableHash(`${notePath}|${entry.time}|${entry.action}|${entry.detail}|${entry.by}`)}`;
  return {
    id,
    timestamp: entry.time,
    actor: entry.by || "user",
    operation: entry.action,
    summary: entry.detail,
    inputReferences: [...new Set([...explicitReferences, ...parentReferences])],
    hashes,
    ...(metadata ? { metadata } : {}),
    ...(entry.valid_from ? { validFrom: entry.valid_from } : {}),
    ...(entry.invalidated_by ? { invalidatedBy: entry.invalidated_by } : {}),
    ...(entry.source ? { source: entry.source } : {}),
  };
}

function mergeMachineEvents(events: readonly unknown[]): unknown[] {
  const byKey = new Map<string, unknown>();
  for (const event of events) {
    if (!isRecord(event)) {
      const key = `raw:${JSON.stringify(event)}`;
      if (!byKey.has(key)) byKey.set(key, event);
      continue;
    }
    const id = typeof event.id === "string" && event.id.length > 0 ? event.id : null;
    const key = id ?? `raw:${JSON.stringify(event)}`;
    const previous = byKey.get(key);
    byKey.set(key, previous && isRecord(previous) ? { ...previous, ...event } : event);
  }
  return [...byKey.values()];
}

function activityDedupeKey(entry: ActivityEntry): string {
  return entry.id && entry.id.length > 0
    ? `id:${entry.id}`
    : `value:${entry.time}\u0000${entry.action}\u0000${entry.detail}\u0000${entry.by}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function oneLine(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

export function provenancePathFromFrontmatter(
  fm: Record<string, unknown> | null | undefined,
): string | null {
  const path = fm?.["molbio-provenance-note"];
  if (typeof path !== "string" || path.trim().length === 0) return null;
  return normalizeProvenanceSidecarPath(path);
}

function normalizeProvenanceSidecarPath(path: string): string | null {
  const normalized = path.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/{2,}/g, "/");
  if (!isLegacyProvenanceSidecarPath(normalized)) return null;
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  if (/^[A-Za-z]:/.test(normalized) || /[\u0000-\u001F\u007F]/.test(normalized)) return null;
  return normalized;
}

function isProvenanceSidecarFrontmatter(
  fm: Record<string, unknown> | null | undefined,
  sourceFile: TFile,
  options: {
    app?: App;
    sourceFrontmatter?: Record<string, unknown>;
    sidecarPath?: string;
  } = {},
): boolean {
  if (!fm) return false;
  if (fm["molbio-kind"] !== "provenance" && fm.type !== "molbio-provenance") return false;
  const rawSourceNote = fm.source_note;
  if (typeof rawSourceNote !== "string" || rawSourceNote.trim().length === 0) return false;
  const sourceNote = noteReferencePath(rawSourceNote, options.app, options.sidecarPath ?? "");
  if (sourceNote === sourceFile.path) return true;

  // A vault rename/move changes source_note, but it must not orphan a
  // sidecar. Stable construct ids are the primary ownership proof: both the
  // source note and the sidecar were written by this plugin and carry the
  // same molbio_id/source_id.
  const sourceId = frontmatterMolBioId(options.sourceFrontmatter);
  const sidecarSourceId = frontmatterMolBioId(fm);
  const managedPointer = provenancePathFromFrontmatter(options.sourceFrontmatter);
  if (sourceId && sidecarSourceId && sourceId === sidecarSourceId
    && managedPointer === options.sidecarPath
    && options.app) {
    try {
      // The old source path must have disappeared before an id match can
      // bridge a path change. This prevents a duplicate-id note from claiming
      // a live sidecar that still belongs to another source note.
      if (!options.app.vault.getAbstractFileByPath(sourceNote)) return true;
    } catch {
      return false;
    }
  }

  // Legacy sidecars created before source_id existed can still survive a
  // rename when the source note retains its managed pointer. Require the
  // old source path to be absent so an existing note cannot be claimed as a
  // renamed owner, and require the pointer to identify this exact sidecar.
  if (!options.app || !options.sidecarPath) return false;
  if (managedPointer !== options.sidecarPath) return false;
  try {
    return !options.app.vault.getAbstractFileByPath(sourceNote);
  } catch {
    return false;
  }
}

function frontmatterMolBioId(fm: Record<string, unknown> | undefined): string | null {
  const id = fm?.molbio_id ?? fm?.["molbio-id"] ?? fm?.source_id;
  return typeof id === "string" && id.trim().length > 0 ? id.trim() : null;
}

function stableHash(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash) ^ text.charCodeAt(i);
  return (hash >>> 0).toString(36);
}

function dedupeActivityEntries(entries: ActivityEntry[]): ActivityEntry[] {
  // Collapse by Episode id so a later read sees the most recent
  // version of each Episode (with any supersession edits applied). Entries
  // without an id fall through to the content-key dedupe in the second pass.
  const byId = new Map<string, ActivityEntry>();
  const idless: ActivityEntry[] = [];
  for (const entry of entries) {
    if (entry.id && entry.id.length > 0) {
      const existing = byId.get(entry.id);
      if (!existing) {
        byId.set(entry.id, entry);
      } else {
        const a = existing.invalidated_by ? 1 : 0;
        const b = entry.invalidated_by ? 1 : 0;
        if (b > a) byId.set(entry.id, entry);
        else if (b === a && Date.parse(entry.time) > Date.parse(existing.time)) {
          byId.set(entry.id, entry);
        }
      }
    } else {
      idless.push(entry);
    }
  }
  const merged = [...byId.values(), ...idless];
  const seen = new Set<string>();
  const out: ActivityEntry[] = [];
  for (const entry of merged.sort((a, b) => Date.parse(b.time) - Date.parse(a.time))) {
    if (entry.id && entry.id.length > 0) {
      const key = `id:${entry.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(entry);
      continue;
    }
    const key = `${entry.time}\u0000${entry.action}\u0000${entry.detail}\u0000${entry.by}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

function stableIdsForLegacyEntries(entries: ActivityEntry[], notePath: string): ActivityEntry[] {
  return entries.map((entry) => entry.id
    ? entry
    : machineEventToActivityEntry(activityEntryToMachineEvent(entry, notePath)) ?? entry);
}

function storedToActivityEntry(entry: StoredEntry): ActivityEntry {
  return {
    time: entry.t,
    action: entry.a,
    detail: entry.d,
    by: entry.b ?? "user",
    metadata: isActivityMetadata(entry.m) ? entry.m : undefined,
    ...(typeof entry.id === "string" && entry.id.length > 0 ? { id: entry.id } : {}),
    ...(typeof entry.vf === "string" && entry.vf.length > 0 ? { valid_from: entry.vf } : {}),
    ...(typeof entry.ib === "string" && entry.ib.length > 0 ? { invalidated_by: entry.ib } : {}),
    ...(typeof entry.src === "string" && entry.src.length > 0 ? { source: entry.src } : {}),
  };
}

function toStoredEntry(entry: ActivityEntry): StoredEntry {
  return {
    t: entry.time,
    a: entry.action,
    d: entry.detail,
    b: entry.by,
    ...(entry.metadata ? { m: sanitizeActivityMetadata(entry.metadata) } : {}),
    ...(typeof entry.id === "string" && entry.id.length > 0 ? { id: entry.id } : {}),
    ...(typeof entry.valid_from === "string" && entry.valid_from.length > 0
      ? { vf: entry.valid_from }
      : {}),
    ...(typeof entry.invalidated_by === "string" && entry.invalidated_by.length > 0
      ? { ib: entry.invalidated_by }
      : {}),
    ...(typeof entry.source === "string" && entry.source.length > 0 ? { src: entry.source } : {}),
  };
}

function activityLikeToStoredEntry(entry: unknown): StoredEntry | null {
  if (entry == null || typeof entry !== "object") return null;
  const raw = entry as Partial<ActivityEntry & StoredEntry>;
  const time = typeof raw.time === "string" ? raw.time : typeof raw.t === "string" ? raw.t : null;
  const action = typeof raw.action === "string" ? raw.action : typeof raw.a === "string" ? raw.a : null;
  if (!time || !action) return null;
  // Episode-shape fields may arrive under either the long-form (id, valid_from,
  // invalidated_by, source) or the older on-disk short-form (id, vf, ib, src).
  // Accept both in legacy JSON activity blocks.
  const id = typeof raw.id === "string" ? raw.id : undefined;
  const validFrom = typeof raw.valid_from === "string"
    ? raw.valid_from
    : typeof raw.vf === "string"
      ? raw.vf
      : undefined;
  const invalidatedBy = typeof raw.invalidated_by === "string"
    ? raw.invalidated_by
    : typeof raw.ib === "string"
      ? raw.ib
      : undefined;
  const source = typeof raw.source === "string"
    ? raw.source
    : typeof raw.src === "string"
      ? raw.src
      : undefined;
  return {
    t: time,
    a: action,
    d: typeof raw.detail === "string" ? raw.detail : typeof raw.d === "string" ? raw.d : "",
    b: typeof raw.by === "string" ? raw.by : typeof raw.b === "string" ? raw.b : "user",
    ...(isActivityMetadata(raw.metadata)
      ? { m: sanitizeActivityMetadata(raw.metadata) }
      : isActivityMetadata(raw.m)
        ? { m: sanitizeActivityMetadata(raw.m) }
        : {}),
    ...(id && id.length > 0 ? { id } : {}),
    ...(validFrom && validFrom.length > 0 ? { vf: validFrom } : {}),
    ...(invalidatedBy && invalidatedBy.length > 0 ? { ib: invalidatedBy } : {}),
    ...(source && source.length > 0 ? { src: source } : {}),
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Display helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Render a relative time string from an ISO timestamp. Delegates to
 * `rel()` from `util/i18n` so output follows the host locale via
 * `Intl.RelativeTimeFormat` ("5 days ago" / "5 d ago" / locale variant).
 *
 * Future-dated timestamps (clock skew across devices, sync shenanigans)
 * are clamped to "just now" rather than "in 2h" — the latter is confusing
 * and almost always wrong. Sub-10s gaps also collapse to "just now" to
 * avoid jittery "0s ago" output during burst activity.
 */
export function relativeTime(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso || typeof iso !== "string") return "—";
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "?";
  const dMs = Math.max(0, now - then);
  if (dMs < 10_000) return "just now";
  // `rel` expects a signed delta where negative = past. Callers pass an ISO
  // timestamp from the past, so we negate the elapsed magnitude here.
  return rel(-dMs);
}

/**
 * Human-readable label for an action slug. Falls through to the raw slug
 * for unknown actions so new action types appear immediately without a
 * code change, just with a less-polished label.
 */
export function actionLabel(action: string): string {
  const map: Record<string, string> = {
    "sequence-edit": "Sequence edit",
    "add-feature": "Added feature",
    "edit-feature": "Edited feature",
    "delete-feature": "Deleted feature",
    "import-genbank": "Imported GenBank",
    "import-fasta": "Imported FASTA",
    "export-genbank": "Exported GenBank",
    "export-map-png": "Exported map PNG",
    "export-map-svg": "Exported map SVG",
    "export-feature-table-csv": "Exported feature CSV",
    "export-feature-table-tsv": "Exported feature TSV",
    "auto-annotate": "Auto-annotated",
    assembly: "Assembly",
    ligation: "Ligation",
    "pcr-product": "PCR product",
    "primer-design": "Primer design",
    "codon-optimize": "Codon optimized",
    "review-remediate": "Review remediated",
    "create-cloning-canvas": "Created cloning Canvas",
    "create-lineage-canvas": "Created lineage Canvas",
    "create-plasmid": "Created plasmid",
    "rename-plasmid": "Renamed plasmid",
    digest: "Digest",
    translate: "Translated",
    "reverse-complement": "Reverse-complemented",
    verify: "Verification",
    comment: "Local note",
    other: "Activity",
    "agent-terminal": "Agent terminal",
    // Episode kinds — surface meaningful labels instead of the raw slug.
    import: "Imported",
    edit: "Edited",
    simulate: "Simulation",
    export: "Exported",
    "agent-write": "Agent write",
    supersede: "Superseded",
    // RO-Crate + Excalidraw export actions get human-readable
    // labels so they read cleanly in the Activity panel and note appendix
    // instead of surfacing as the raw slug.
    "export-rocrate": "Exported project package",
    "excalidraw-emit-plasmid": "Excalidraw scene (plasmid)",
    "excalidraw-emit-graph": "Excalidraw scene (notebook graph)",
    "excalidraw-emit-connections": "Excalidraw scene (connections)",
    "excalidraw-emit-inventory": "Excalidraw scene (inventory)",
  };
  return map[action] ?? action;
}

/**
 * A single character glyph for each action type, rendered next to the
 * action label in the log. Monochrome, consistent width, no emojis.
 */
export function actionGlyph(action: string): string {
  const map: Record<string, string> = {
    "add-feature": "+",
    "edit-feature": "~",
    "delete-feature": "−",
    "import-genbank": "↓",
    "import-fasta": "↓",
    "export-genbank": "↑",
    "export-map-png": "↑",
    "export-map-svg": "↑",
    "export-feature-table-csv": "↑",
    "export-feature-table-tsv": "↑",
    "auto-annotate": "+",
    assembly: "+",
    ligation: "+",
    "pcr-product": "+",
    "codon-optimize": "⇄",
    "review-remediate": "✓",
    "create-cloning-canvas": "□",
    "create-lineage-canvas": "□",
    "create-plasmid": "★",
    "rename-plasmid": "→",
    digest: "✂",
    translate: "⇄",
    "reverse-complement": "↔",
    verify: "✓",
    comment: "#",
    other: "·",
    // Episode kinds — share glyphs with their per-modal cousins so
    // mixed legacy+Episode lists read consistently in the activity panel.
    import: "↓",
    edit: "~",
    simulate: "▶",
    export: "↑",
    "agent-write": "⌬",
    supersede: "⇒",
    // Match glyph family with sibling export/share actions
    // (↑ = "out of the vault", □ = scene/canvas) so the panel reads
    // visually consistent.
    "export-rocrate": "↑",
    "excalidraw-emit-plasmid": "□",
    "excalidraw-emit-graph": "□",
    "excalidraw-emit-connections": "□",
    "excalidraw-emit-inventory": "□",
  };
  return map[action] ?? "·";
}

export function activityActorLabel(actor: string): string {
  if (actor.startsWith("http-bridge:")) return `Agent (${actor.slice(12)}) via HTTP`;
  if (actor === "mcp" || actor === "MCP") return "Agent via MCP";
  return actor;
}
