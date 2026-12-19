import { hasInlinePrivateTagInMarkdown } from "../addons/gbrain/src/notebook-privacy.mjs";
import { PrivateTraceDigests, PRIVATE_TRACE_COPY_OMISSION } from "./private-trace-digests";
import { stripPublicFragmentEvidence } from "../addons/gbrain/src/fragment-evidence-privacy.mjs";
/**
 * notebook-export-plan.ts - Pure export/package planning for notebook research objects.
 *
 * This module intentionally avoids Obsidian APIs. Callers provide lightweight
 * facts from their vault/file index; this helper resolves the reachable
 * research graph and produces a deterministic RO-Crate export plan.
 */

import { stripMarkdownComments } from "../addons/gbrain/src/markdown-plain-text.mjs";
import { redactCredentialUrls } from "../addons/gbrain/src/artifact-url-privacy.mjs";
import { NOTE_REFERENCE_FIELDS } from "../addons/gbrain/src/note-reference-fields.mjs";
import { NOTE_REFERENCE_ADVICE } from "../addons/gbrain/src/note-reference-advice.mjs";
import {
  bindRoCrateRootFolderName,
  buildRoCrateJsonLd,
  isResearchFrontmatterPrivate,
  normalizeResearchArtifact,
  isResearchNoteKind,
  normalizeResearchObject,
  type ResearchArtifact,
  type ResearchObject,
  type RoCrateJsonLd,
} from "./notebook-research";
import { inspectAuthoritativeArtifactBytes, secretArtifactReason } from "./notebook-artifact-inbox";
import { portableIdentityKey, portableSourcePathReason } from "./portable-path";
import { isManagedExportPath, isShareableManagedExportFigure } from "./notebook-export-root";
import { sanitizeAbifForTransfer } from "./plasmid/ab1-attest";
import { sha256HexFromBytes } from "./notebook-checksum";
import { reverseComplement } from "./plasmid/bio";
import { resultSourceFromNote } from "./result-source-revision";
import { NotebookExportDuplicateResearchObjectIdError } from "./notebook-export-errors";
import {
  assertPublicNotebookExportArtifact,
  assertNotebookExportNotAgentLedger,
  NotebookExportPrivacyError,
  collectNotebookExportPrivateReferences,
  snapshotNotebookExportPrivateReferences,
  withholdOmittedPrivateSequences,
  readNotebookExportLineage,
  type NotebookExportLineageCache,
  privatePrimersLeftOut,
  primerDesignedOnPrivateNote,
  primerHoldsWithheldPrivateDna,
  notebookExportNoteDna,
  holdsWithheldPrivateBases,
  releaseSharedNotebookExportId,
  findNotebookExportPlainTextOccurrences,
  findNotebookExportAbifPrivacyOccurrences,
  PRIVATE_TRACE_OMISSION,
  prepareNotebookExportPrivateReference,
  isNotebookExportMarkdownArtifact,
  structuredMarkdownAttachmentReason,
  projectPublicNotebookExportMarkdownArtifact,
  projectPublicNotebookExportNote,
  projectNotebookExportCredentialUrls,
  projectNotebookExportPrivacyText,
  stripCloningProvenanceBlocks,
  type NotebookExportLinkpathResolver,
  type NotebookExportPrivacyDecision,
  type NotebookExportPrivateReference,
  type NotebookExportPlainTextOccurrence,
  type NotebookExportReferenceOmission,
  type PublicNotebookExportProjection,
  omitNotebookExportPrivateReferenceFromContent,
  omitNotebookExportPrivateReferenceFromValue,
  notebookExportParentBases,
  neutralNotebookExportName,
} from "./notebook-export-privacy";
import { codeUnitOrder, createNotebookExportLinkpathResolver } from "./notebook-export-link-resolution";
import { parseSourceFrontmatter, sourceFrontmatterAliasedValues } from "./util/source-frontmatter";
import { notebookExportLinkInclusion } from "./notebook-export-discovery";

export { NotebookExportDuplicateResearchObjectIdError } from "./notebook-export-errors";

/**
 * The target of one wikilink, as written: `[[Folder/Note#Heading|Alias]]`
 * gives `Folder/Note#Heading`. Inside a Markdown table the alias pipe is
 * escaped (`[[Note\|Alias]]`); that backslash belongs to the table syntax,
 * not to the note name. Returns "" for a link to a heading or block in the
 * same note (`[[#Heading]]`), which never names another research object.
 */
export function notebookExportLinkTarget(raw: string): string {
  const inner = raw.trim().replace(/^!?\[\[/, "").replace(/\]\]$/, "");
  const pipe = inner.indexOf("|");
  const target = (pipe >= 0 ? inner.slice(0, pipe) : inner).replace(/\\+$/, "").trim();
  return target.startsWith("#") ? "" : target;
}

/** The note part of a wikilink target: headings (`#…`) and blocks (`#^…`) dropped. */
export function notebookExportLinkpath(raw: string): string {
  const target = notebookExportLinkTarget(raw);
  const hash = target.indexOf("#");
  return (hash >= 0 ? target.slice(0, hash) : target).trim();
}

export class NotebookExportPrivacySnapshotChangedError extends Error {
  constructor() {
    super("Privacy inputs or note resolution changed while the package was staged. Refresh the preview and re-plan.");
    this.name = "NotebookExportPrivacySnapshotChangedError";
  }
}

export function assertNotebookExportPrivacySnapshotUnchanged(expected: string, current: string): void {
  if (expected !== current) throw new NotebookExportPrivacySnapshotChangedError();
}

export interface NotebookExportNoteFact {
  path: string;
  object: ResearchObject;
  notebookKind?: "research-object" | "operation-report";
  operationReport?: NotebookExportOperationReportFact;
  exists?: boolean;
  private?: boolean;
  /** Why a generated GenBank file was omitted; the note remains included. */
  genBankStatus?: "no sequence stored" | "stale cloning product";
  /** Vault aliases retained for private-identity matching. */
  aliases?: string[];
  /** Complete note bytes captured for an export snapshot. */
  content?: string;
  /** UTF-8 bytes captured alongside `content` when available. */
  bytes?: ArrayBuffer | Uint8Array;
  /** Strong content-addressed revision of the captured note. */
  revision?: string;
  /** Unprefixed SHA-256 checksum of the captured note bytes. */
  checksum?: string;
  /** Original vault hash when a package-only privacy projection changes bytes. */
  publicCopySourceChecksum?: string;
  /** YAML parsed from this exact source revision for the public-copy boundary. */
  frontmatter?: Record<string, unknown> | null;
  frontmatterPresent?: boolean;
  frontmatterRevision?: string;
  /** The package copy's name when the note's own name includes a private note's name. */
  packageName?: { original: string; neutral: string };
}

export interface NotebookExportOperationReportFact {
  operationName?: string;
  status?: string;
  artifacts?: NotebookExportOperationArtifactFact[];
}

export interface NotebookExportOperationArtifactFact {
  label?: string;
  name?: string;
  path?: string;
  href?: string;
  kind?: string;
  mime?: string;
  mimeType?: string;
  sha256?: string;
  checksum?: string;
  source?: string;
  role?: string;
  description?: string;
  sensitivity?: import("./notebook-research").ResearchSensitivity;
  private?: boolean;
}

export interface NotebookExportPrivateArtifactReference {
  ownerPath: string;
  path?: string;
  filename?: string;
  name?: string;
  id?: string;
}

export interface NotebookExportFileFact {
  privateTraceCopy?: boolean;
  /** An opaque source retained only to veto regeneration, never transferred. */
  transferOmitted?: boolean;
  path: string;
  artifact?: ResearchArtifact;
  exists?: boolean;
  private?: boolean;
  checksum?: string;
  /** Original source digest when bytes hold a sanitized transfer copy. */
  sourceChecksum?: string;
  sizeBytes?: number;
  mimeType?: string;
  /** Complete eligible-file text used for export-time secret scanning. */
  content?: string;
  /** True only when `content` covers the complete eligible file. */
  contentComplete?: boolean;
  /** Bytes captured during the export snapshot, used for exact materialization. */
  bytes?: ArrayBuffer | Uint8Array;
  /** Strong content-addressed revision of the captured file bytes. */
  revision?: string;
}

export interface NotebookExportPlanInput {
  /** Local exact-byte vetoes; never emitted in package metadata. */
  privateTraceDigests?: ReadonlyMap<string, number>;
  root: ResearchObject | string;
  notes: NotebookExportNoteFact[];
  files?: NotebookExportFileFact[];
  baseId?: string;
  datePublished?: string;
  metadataPath?: string;
  includePrivate?: boolean;
  /** Private identities discovered outside the reachable strict-parse closure. */
  knownPrivateReferences?: readonly NotebookExportPrivateReference[];
  /** Artifact paths owned by excluded notes outside the selected graph. */
  knownPrivateArtifacts?: readonly NotebookExportPrivateArtifactReference[];
  /** Relationships the user explicitly chose to remove from package copies. */
  omitPrivateReferences?: readonly NotebookExportReferenceOmission[];
  /** Additional explicit roots selected by a Library selection or tag scope. */
  additionalRoots?: readonly (ResearchObject | string)[];
  /** Optional linked parts the scientist unticked; required inputs stay included. */
  excludedNotePaths?: readonly string[];
  /** Additional roots added by hand, rather than required by the chosen scope. */
  optionalRootPaths?: readonly string[];
  /** Explicit legacy opt-in to reports that point back to a selected note. */
  includeReverseOperationReports?: boolean;
  /** Surface plain-text artifact matches for explicit per-match review in the export modal. */
  deferPlainTextPrivacyReview?: boolean;
  /** User choices applied to every generated public copy. Unanswered occurrences remain withheld. */
  privacyDecisions?: readonly NotebookExportPrivacyDecision[];
  /** Obsidian link resolver for metadata values outside the known relation vocabulary. */
  resolveLinkpath?: NotebookExportLinkpathResolver;
  /**
   * Plugin version forwarded to `buildRoCrateJsonLd`. Used to populate
   * the `version` field on the `#software-molbio` SoftwareApplication
   * entity. Defaults to `"unknown"` downstream.
   */
  pluginVersion?: string;
  /**
   * Resolved package folder basename (after any `-2`
   * collision suffix from the leased package-folder allocator). Threaded into
   * `buildRoCrateJsonLd` so the root entity `@id` and `name` match the
   * folder Obsidian actually wrote on disk, instead of drifting back to
   * the original title.
   */
  rootFolderName?: string;
}

export interface NotebookExportManifestEntry {
  genBankStatus?: "no sequence stored" | "stale cloning product";
  kind: "metadata" | "research-object" | "operation-report" | "artifact";
  manifestPath: string;
  /**
   * Real vault path of the source. Every read, lock, revision and checksum
   * check uses it, and privacy decisions bind to it. It never names a package
   * file: see `emittedSourcePath`.
   */
  sourcePath?: string;
  /**
   * Source path after Include/Withhold projection. Package paths, the
   * manifest `source_path` column and other written metadata use it so a
   * withheld file-name match never reaches the package.
   */
  emittedSourcePath?: string;
  id?: string;
  name: string;
  checksum?: string;
  mimeType?: string;
  /** SHA-256 of the authoritative source bytes before any public redaction. */
  sourceChecksum?: string;
  /** Strong source revision captured for this entry, when available. */
  revision?: string;
  /**
   * Source plasmid note (real vault path) and revision for generated GenBank
   * artifacts. The RO-Crate copy on `plan.artifacts` carries the projected path.
   */
  generatedFrom?: { path: string; revision: string };
  /** Captured text/bytes used to avoid rereading a mixed revision at write time. */
  content?: string;
  bytes?: ArrayBuffer | Uint8Array;
  /** Bases this copy's sequence: fields read as N because a private note holds them. */
  maskedBases?: number;
}

export interface NotebookExportPlanWarning {
  code: "manifest-name-withheld" | "stale-cloning-product" | "existing-package-file" | "digest-ends-withheld" | "genbank-archive-needs-review" | "genbank-omitted-no-sequence" | "genbank-omitted-private-content" | "missing-root" | "root-excluded" | "malformed-root" | "missing-linked-object" | "plain-note-path" | "ambiguous-operation-parent" | "missing-artifact-path" | "unsafe-artifact-path" | "missing-artifact-file" | "missing-checksum" | "secret-artifact-blocked" | "markdown-artifact-omitted" | "embedded-artifact-omitted" | "omitted-private-reference" | "missing-citation-metadata" | "unsafe-pandoc-setting" | "note-embed-linked" | "primer-template-withheld" | "stock-plasmid-withheld";
  message: string;
  target?: string;
}

export interface NotebookExportPlanFailure {
  code: "missing-root" | "root-excluded" | "malformed-root";
  reason: "not-found" | "private" | "missing" | "malformed";
  message: string;
  target?: string;
}

export interface NotebookExportPlanCounts {
  researchObjects: number;
  artifacts: number;
  files: number;
  manifestEntries: number;
}

export interface NotebookExportPlan {
  /** Local exact-byte vetoes; never emitted in package metadata. */
  privateTraceDigests?: ReadonlyMap<string, number>;
  /** Reports ineligible for regenerated figures; local snapshot facts, never emitted. */
  digestGelOmissions?: ReadonlySet<string>;
  root: ResearchObject;
  researchObjects: ResearchObject[];
  artifacts: ResearchArtifact[];
  manifestEntries: NotebookExportManifestEntry[];
  included: NotebookExportPlanCounts;
  excluded: NotebookExportPlanCounts;
  warnings: NotebookExportPlanWarning[];
  /** Local preview explanations; never copied into package metadata. */
  noteInclusions?: Array<{ path: string; reason: string; required: boolean }>;
  /**
   * Vault notes the package links to but does not carry (they are not
   * research objects, plasmids, primers, or stocks). They exist, so they are
   * not warnings; the preview lists them so nothing is silently dropped.
   */
  linkedNotesOutsidePackage?: string[];
  /** Files a shared note embeds that the package does not carry, and why. */
  filesLeftOut?: Array<{ path: string; reason: string; private?: boolean }>;
  plainTextOccurrences: NotebookExportPlainTextOccurrence[];
  roCrate: RoCrateJsonLd;
  roCrateMetadataPath: string;
  roCrateMetadataJson: string;
  /** Present when the requested root cannot safely produce an export. */
  failure?: NotebookExportPlanFailure;
}

/** Rebind only the package-folder-dependent RO-Crate metadata after reservation. */
export function bindNotebookExportRootFolderName(
  plan: NotebookExportPlan,
  options: {
    rootFolderName: string;
  },
): NotebookExportPlan {
  if (plan.failure) return plan;
  const roCrate = bindRoCrateRootFolderName(plan.roCrate, plan.researchObjects[0] ?? plan.root, options.rootFolderName);
  return {
    ...plan,
    roCrate,
    roCrateMetadataJson: stableJson(roCrate),
  };
}

interface ResolvedArtifact {
  artifact: ResearchArtifact;
  sourcePath: string;
  checksum?: string;
  sourceChecksum?: string;
  revision?: string;
  bytes?: ArrayBuffer | Uint8Array;
}

interface PrivateArtifactReferenceIndex {
  paths: Map<string, PrivateArtifactReferenceOwner[]>;
  aliases: Map<string, PrivateArtifactReferenceOwner[]>;
}

interface PrivateArtifactReferenceOwner {
  notePath: string;
  artifactName: string;
  reason: "private-note" | "private-artifact";
}

export interface NotebookExportPlanSlicingOptions {
  /** Target maximum time spent between browser yields. Defaults to 8 ms. */
  sliceBudgetMs?: number;
  /** Test seam for deterministic yielding; production uses a timer task. */
  yieldToMainThread?: () => Promise<void>;
  /** Reports each measured synchronous planning slice. */
  onTaskDuration?: (durationMs: number, phase?: string) => void;
}

export function buildNotebookExportPlan(input: NotebookExportPlanInput): NotebookExportPlan {
  return buildNotebookExportPlanInternal(input, false);
}

/** Plan large report collections without holding the UI thread for one long task. */
export async function buildNotebookExportPlanAsync(
  input: NotebookExportPlanInput,
  options: NotebookExportPlanSlicingOptions = {},
): Promise<NotebookExportPlan> {
  const yieldToMainThread = options.yieldToMainThread ?? yieldNotebookExportPlanning;
  const sliceBudgetMs = Math.max(1, options.sliceBudgetMs ?? 8);
  const slicedTraversal = await prepareNotebookExportTraversal(input, {
    sliceBudgetMs,
    yieldToMainThread,
    onTaskDuration: options.onTaskDuration,
  });
  const plan = buildNotebookExportPlanInternal(input, true, options.onTaskDuration, slicedTraversal);
  if (plan.failure) return plan;

  const notes = stableNotes(applyNeutralNotebookExportNames(applyPrivateReferenceOmissions(
    input.notes,
    input.omitPrivateReferences,
    input.resolveLinkpath,
    input.knownPrivateReferences,
  ), input.includePrivate === true ? [] : input.knownPrivateReferences));
  const files = stableFiles(input.files ?? []);
  const includedPaths = new Set(plan.manifestEntries
    .filter((entry) => entry.sourcePath && (entry.kind === "research-object" || entry.kind === "operation-report"))
    .map((entry) => exportPathKey(entry.sourcePath!)));
  // Manifest order starts with the selected root. stableNotes sorts by path,
  // which can put a linked project before the selected note during async work.
  const noteBySourcePath = new Map(notes.map((note) => [exportPathKey(note.path), note]));
  const includedNotes = [...includedPaths].flatMap((path) => {
    const note = noteBySourcePath.get(path);
    return note ? [note] : [];
  });
  const noteByPath = new Map(includedNotes.map((note) => [exportPathKey(note.path), note]));
  const noteResolver = buildExportNoteResolver(notes, input.resolveLinkpath, input.includePrivate !== true);
  const noteIsPrivate = (note: NotebookExportNoteFact): boolean => isPrivateNoteFact(note);
  const privateReferences = input.includePrivate === true
    ? []
    : snapshotNotebookExportPrivateReferences(withholdOmittedPrivateSequences(
        releaseSharedIds(collectNotebookExportPrivateReferences(notes, files, input.knownPrivateReferences, noteIsPrivate, input.knownPrivateArtifacts), notes),
        input.omitPrivateReferences, omittedSequencePaths(notes), input.resolveLinkpath, input.notes, slicedTraversal?.lineage),
        includedNotes.map(note => note.path), noteResolver.resolveLinkpath);
  // Without this, the first note's sanitization builds every private note's evidence in one task.
  await forEachNotebookPlanItem(
    privateReferences,
    { sliceBudgetMs, yieldToMainThread, onTaskDuration: options.onTaskDuration },
    prepareNotebookExportPrivateReference,
    "private-evidence",
  );
  const shipped = shippedPublicDna(includedNotes, privateReferences);
  const recordsLeftOut = new Map<string, number>();
  const packageIds = notebookExportPackageIds(includedNotes, notebookExportPrivateNames(privateReferences));
  const researchObjects = await mapNotebookPlanItemsInSlices(
    includedNotes,
    { sliceBudgetMs, yieldToMainThread, onTaskDuration: options.onTaskDuration },
    (note) => stripArtifacts(packageObject(note, withoutPrivatePrimerRecords(note, privateReferences, input.resolveLinkpath, shipped, recordsLeftOut), packageIds), privateReferences, note.path, input.privacyDecisions),
    "note-sanitization",
  );
  plan.researchObjects = researchObjects;
  plan.root = researchObjects[0] ?? plan.root;
  const researchObjectByPath = new Map(includedNotes.map((note, index) => [
    exportPathKey(note.path),
    researchObjects[index],
  ]));
  for (const entry of plan.manifestEntries) {
    if (!entry.sourcePath || (entry.kind !== "research-object" && entry.kind !== "operation-report")) continue;
    const note = noteByPath.get(exportPathKey(entry.sourcePath));
    if (!note) continue;
    entry.name = researchObjectByPath.get(exportPathKey(note.path))?.title ?? note.object.title;
  }
  const projections = await projectPublicNoteCopiesInSlices(
    includedNotes,
    noteResolver,
    input.includePrivate,
    privateReferences,
    input.resolveLinkpath,
    noteIsPrivate,
    input.privacyDecisions ?? [],
    { sliceBudgetMs, yieldToMainThread, onTaskDuration: options.onTaskDuration },
    shipped,
  );
  for (const entry of plan.manifestEntries) {
    if (!entry.sourcePath || (entry.kind !== "research-object" && entry.kind !== "operation-report")) continue;
    const note = noteByPath.get(exportPathKey(entry.sourcePath));
    if (!note) continue;
    const projection = projections.get(noteIdentity(note));
    if (projection?.archiveNeedsReview) plan.warnings.push(archiveReviewWarning(note.path));
    if (projection?.digestEndsWithheld) plan.warnings.push(digestEndsWarning(note.path));
    plan.warnings.push(...primersWithheldWarnings(projection, note.path), ...recordsWithheldWarnings(recordsLeftOut, note.path, projection));
    entry.content = projection?.content ?? note.content;
    entry.bytes = projection?.bytes ?? note.bytes;
    if (projection?.maskedBases) entry.maskedBases = projection.maskedBases;
    if (projection?.redacted) entry.sourceChecksum = capturedNoteSourceChecksum(note);
    const emittedPath = projectNotebookExportPrivacyText(
      neutralNotebookExportNotePath(note.path, note),
      note.path,
      "note.fileName",
      privateReferences,
      input.privacyDecisions ?? [],
      "file-name",
    );
    // `sourcePath` stays the vault path the writer reads; only the package
    // identity takes the projected name.
    entry.emittedSourcePath = emittedPath;
    entry.manifestPath = normalizePath(emittedPath);
  }
  plan.plainTextOccurrences = await collectPlainTextOccurrencesInSlices(
    includedNotes,
    [],
    privateReferences,
    projections,
    files,
    { sliceBudgetMs, yieldToMainThread, onTaskDuration: options.onTaskDuration },
    plan.plainTextOccurrences,
  );
  const [root, ...objects] = researchObjects;
  const crateStart = planningNow();
  plan.roCrate = buildRoCrateJsonLd({
    root: { ...root, artifacts: [] },
    objects: objects.map((object) => ({ ...object, artifacts: [] })),
    artifacts: plan.artifacts,
    baseId: input.baseId,
    datePublished: input.datePublished,
    includePrivate: input.includePrivate,
    pluginVersion: input.pluginVersion,
    rootFolderName: input.rootFolderName,
  });
  plan.roCrateMetadataJson = stableJson(plan.roCrate);
  options.onTaskDuration?.(planningNow() - crateStart, "rocrate-final");
  return plan;
}

function buildNotebookExportPlanInternal(
  input: NotebookExportPlanInput,
  deferTextProjection: boolean,
  onTaskDuration?: (durationMs: number, phase?: string) => void,
  slicedTraversal?: SlicedNotebookExportTraversal,
): NotebookExportPlan {
  let phaseStart = planningNow();
  const reportPhase = (phase: string): void => {
    onTaskDuration?.(planningNow() - phaseStart, phase);
    phaseStart = planningNow();
  };
  const metadataPath = cleanPath(input.metadataPath) || "ro-crate-metadata.json";
  if (typeof input.root === "string") assertNotebookExportNotAgentLedger(input.root);
  const notes = stableNotes(applyNeutralNotebookExportNames(applyPrivateReferenceOmissions(
    input.notes,
    input.omitPrivateReferences,
    input.resolveLinkpath,
    input.knownPrivateReferences,
  ), input.includePrivate === true ? [] : input.knownPrivateReferences));
  assertNoManagedExportNoteSources(notes);
  const traces = new PrivateTraceDigests([
    ...(input.knownPrivateReferences ?? []),
    ...input.notes.filter(isPrivateNoteFact).map(note => ({ path: note.path,
      privateText: note.bytes == null ? note.content : projectNotebookExportCredentialUrls({ sourcePath: note.path, bytes: note.bytes }).content })),
  ], [...(input.knownPrivateArtifacts ?? []), ...input.notes.filter(isPrivateNoteFact).flatMap(note =>
    noteArtifacts(note).map(artifact => ({ ...artifact, path: artifact.path ?? artifact.filename ?? artifact.name, ownerPath: note.path })))], input.files ?? [], input.resolveLinkpath, input.privateTraceDigests);
  const files = stableFiles((input.files ?? []).map(file => !file.private && !isPrivateArtifact(file.artifact) && file.bytes && traces.matches(file.path, file.bytes)
    ? { ...file, privateTraceCopy: true } : file));
  assertStrongArtifactChecksums(notes, files);
  assertConflictingDuplicateFileFacts(files);
  reportPhase("input-index");
  const warnings: NotebookExportPlanWarning[] = [];
  const parentBases = new Map<NotebookExportNoteFact, Array<number | undefined>>();
  const withheldSequences = new Set<NotebookExportNoteFact>();
  // Each shared name, and whether it is the private note's title or an alias.
  const sharedTitles = new Map<NotebookExportNoteFact, Map<string, boolean> | undefined>();
  // The private notes those names belong to: one note can share several.
  const sharedNotes = new Map<NotebookExportNoteFact, Set<string>>();
  for (const omission of input.omitPrivateReferences ?? []) {
    const source = notes.find((note) => exportPathKey(note.path) === exportPathKey(omission.sourcePath));
    if (!source) continue;
    // The dropped link can name the note by path, ID, title or alias.
    let resolved: string | undefined;
    try { resolved = input.resolveLinkpath?.(omission.target, source.path); } catch { /* the target as written still counts */ }
    const names = (values: ReadonlyArray<string | undefined>) => values.some((name) => name && [omission.target, resolved].some((target) => target && exportPathKey(target) === exportPathKey(name)));
    const reference = input.knownPrivateReferences?.find((known) => names([known.path, known.id, known.title, ...known.aliases ?? []]));
    const privateText = reference?.privateText;
    // A title that resolves to a shared note names both.
    const shared = !!reference && !!resolved && !names([reference.path, reference.id]) && exportPathKey(resolved) !== exportPathKey(reference.path);
    const title = shared && reference ? [reference.title, ...reference.aliases ?? []].find((name) => names([name])) : undefined;
    const titles = sharedTitles.has(source) ? sharedTitles.get(source) : new Map<string, boolean>();
    sharedTitles.set(source, title && titles ? titles.set(title, !names([reference?.title])) : undefined);
    if (title && reference) sharedNotes.set(source, (sharedNotes.get(source) ?? new Set<string>()).add(reference.path));
    const bases = notebookExportParentBases(
      input.notes.find((note) => note.path === source.path)?.content ?? "", source.path, omission.target, privateText, input.resolveLinkpath,
    );
    if (SEQUENCE_TEXT.test(privateText ?? "")) withheldSequences.add(source);
    parentBases.set(source, [...parentBases.get(source) ?? [], bases]);
  }
  // Say once per construct what its package copy lost, without naming the
  // parent. Public catalogue spans are withheld too.
  for (const [source, bases] of parentBases) {
    const total = bases.reduce<number>((sum, value) => sum + (value ?? NaN), 0), one = bases.length === 1;
    const parents = bases.every(value => value !== undefined);
    // Say which title or alias is shared and how to share the bases.
    const titles = sharedTitles.get(source), many = (sharedNotes.get(source)?.size ?? 0) > 1;
    const [asTitle, asAlias] = [false, true].map((alias) => [...titles ?? []].flatMap(([name, isAlias]) => isAlias === alias ? [name] : []));
    const aliases = `the alias${asAlias.length > 1 ? "es" : ""} ${asAlias.join(" and ")}`;
    const also = asTitle.length ? `${many ? "are" : "is"} also titled ${asTitle.join(" and ")}${asAlias.length ? ` and ${many ? "have" : "has"} ${aliases}` : ""}`
      : `also ${many ? "have" : "has"} ${aliases}`;
    const why = titles ? ` because ${many ? "private notes" : "a private note"} ${also}; rename ${many ? "them" : "it"}, or link the public ${(titles?.size ?? 0) > 1 ? "notes" : "note"} by path, to share` : "";
    warnings.push({
      code: "omitted-private-reference",
      message: `Left out: ${bases.length} private ${parents ? "parent" : "link"}${one ? "" : "s"} ${parents ? "of" : "from"} ${source.object.title}${parents
        ? ` (${total > 0 ? `${total.toLocaleString("en-US")} bp` : "bases"} of this construct came from ${one ? "it" : "them"} and are withheld${why})`
        : withheldSequences.has(source) ? ` (${one ? "its sequence is" : "their sequences are"} withheld${why})` : ""}.`,
      target: source.path,
    });
  }
  const excludedResearchObjects = new Set<string>();
  const excludedArtifactKeys = new Set<string>();
  const excludedFilePaths = new Set<string>();
  const privateNoteFacts = new WeakMap<NotebookExportNoteFact, boolean>();
  const noteIsPrivate = (note: NotebookExportNoteFact): boolean => {
    if (privateNoteFacts.has(note)) return privateNoteFacts.get(note) === true;
    const isPrivate = isPrivateNoteFact(note);
    privateNoteFacts.set(note, isPrivate);
    return isPrivate;
  };
  const noteResolver = buildExportNoteResolver(notes, input.resolveLinkpath, input.includePrivate !== true);
  const malformedRoot = malformedResearchRoot(input.root);
  if (malformedRoot) {
    const fallback = typeof input.root === "string"
      ? fallbackRoot(input.root)
      : fallbackRoot(String((input.root as { title?: unknown })?.title ?? "Notebook export"));
    const failure: NotebookExportPlanFailure = {
      code: "malformed-root",
      reason: "malformed",
      message: malformedRoot,
      target: typeof input.root === "string" ? input.root : (input.root as { id?: string; title?: string }).id ?? (input.root as { title?: string }).title,
    };
    warnings.push({ code: failure.code, message: failure.message, target: failure.target });
    const roCrate = buildRoCrateJsonLd({
      root: fallback,
      baseId: input.baseId,
      datePublished: input.datePublished,
      includePrivate: input.includePrivate,
      pluginVersion: input.pluginVersion,
      rootFolderName: input.rootFolderName,
    });
    return emptyPlan(fallback, metadataPath, warnings, roCrate, failure);
  }
  const rootNote = resolveRootNote(input.root, notes, noteResolver);

  if (!rootNote) {
    const root = typeof input.root === "string" ? fallbackRoot(input.root) : input.root;
    warnings.push({
      code: "missing-root",
      message: `Root research object was not found: ${typeof input.root === "string" ? input.root : input.root.title}`,
      target: typeof input.root === "string" ? input.root : input.root.id ?? input.root.title,
    });
    const roCrate = buildRoCrateJsonLd({
      root,
      baseId: input.baseId,
      datePublished: input.datePublished,
      includePrivate: input.includePrivate,
      pluginVersion: input.pluginVersion,
      rootFolderName: input.rootFolderName,
    });
    const failure: NotebookExportPlanFailure = {
      code: "missing-root",
      reason: "not-found",
      message: `Root research object was not found: ${typeof input.root === "string" ? input.root : input.root.title}`,
      target: typeof input.root === "string" ? input.root : input.root.id ?? input.root.title,
    };
    return emptyPlan(root, metadataPath, warnings, roCrate, failure);
  }

  assertNotebookExportNotAgentLedger(rootNote.path);
  const malformedResolvedRoot = malformedResearchRoot(rootNote.object);
  if (malformedResolvedRoot) {
    const root = fallbackRoot(rootNote.object?.title || rootNote.path || "Notebook export");
    const failure: NotebookExportPlanFailure = {
      code: "malformed-root",
      reason: "malformed",
      message: `Root research object is malformed: ${rootNote.path} (${malformedResolvedRoot})`,
      target: rootNote.path,
    };
    warnings.push({ code: failure.code, message: failure.message, target: failure.target });
    const roCrate = buildRoCrateJsonLd({
      root,
      baseId: input.baseId,
      datePublished: input.datePublished,
      includePrivate: input.includePrivate,
      pluginVersion: input.pluginVersion,
      rootFolderName: input.rootFolderName,
    });
    return emptyPlan(root, metadataPath, warnings, roCrate, failure);
  }

  if (isExcluded(rootNote, input.includePrivate, noteIsPrivate)) {
    const root = normalizeRootObject(rootNote.object);
    const failure: NotebookExportPlanFailure = {
      code: "root-excluded",
      reason: rootNote.exists === false ? "missing" : "private",
      message: rootNote.exists === false
        ? `Root research object is missing: ${rootNote.path}`
        : `Root research object is private and excluded: ${rootNote.path}`,
      target: rootNote.path,
    };
    warnings.push({ code: failure.code, message: failure.message, target: failure.target });
    const roCrate = buildRoCrateJsonLd({
      root,
      baseId: input.baseId,
      datePublished: input.datePublished,
      includePrivate: input.includePrivate,
      pluginVersion: input.pluginVersion,
      rootFolderName: input.rootFolderName,
    });
    return emptyPlan(root, metadataPath, warnings, roCrate, failure);
  }

  const additionalRootNotes = (input.additionalRoots ?? [])
    .map((additionalRoot) => resolveRootNote(additionalRoot, notes, noteResolver))
    .filter((note): note is NotebookExportNoteFact => note !== undefined);
  const queue: NotebookExportNoteFact[] = [rootNote, ...additionalRootNotes];
  let queueCursor = 0;
  const includedNotes: NotebookExportNoteFact[] = [];
  const seenNotes = new Set<string>();
  const linkedNotesOutsidePackage = new Set<string>(slicedTraversal?.linkedNotesOutsidePackage ?? []);
  const operationReportIndex = slicedTraversal?.operationReportIndex ?? indexReverseOperationReports(notes, noteResolver);
  const reverseOperationReports = input.includeReverseOperationReports !== true
    ? new Map<string, NotebookExportNoteFact[]>()
    : operationReportIndex.byParent;
  const privacyOperationReports = input.includeReverseOperationReports === false
    ? new Map<string, NotebookExportNoteFact[]>()
    : operationReportIndex.byParent;
  // Duplicate stable IDs are fatal only when they are part of this root's
  // reachable closure (or directly make a traversed ID reference ambiguous).
  // Unrelated vault notes must not poison an otherwise self-contained export.
  const privacyClosure = slicedTraversal?.privacyClosure
    ?? collectReachableNotesForPrivacy(rootNote, noteResolver, privacyOperationReports, additionalRootNotes);
  if (!slicedTraversal) assertUniqueResearchObjectIds(privacyClosure);
  reportPhase("privacy-closure");
  const privacyClosurePaths = slicedTraversal?.privacyClosurePaths ?? new Set(privacyClosure.map(noteIdentity));
  if (slicedTraversal) warnings.push(...slicedTraversal.closureWarnings);
  else for (const ambiguity of operationReportIndex.ambiguities) {
    if (!ambiguity.candidates.some((candidate) => privacyClosurePaths.has(noteIdentity(candidate)))) continue;
    warnings.push({
      code: "ambiguous-operation-parent",
      message: `Operation report parent is ambiguous and was not attached: ${ambiguity.target}`,
      target: ambiguity.target,
    });
  }

  if (input.includePrivate !== true) for (const note of privacyClosure) {
    if (isExcluded(note, false, noteIsPrivate) && note.content?.includes("molbio-digest-fragment")) warnings.push(digestEndsWarning(note.path));
  }

  if (slicedTraversal) {
    for (const key of slicedTraversal.excludedResearchObjects) excludedResearchObjects.add(key);
    includedNotes.push(...slicedTraversal.includedNotes);
  } else while (queueCursor < queue.length) {
    const note = queue[queueCursor++];
    const noteKey = noteIdentity(note);
    if (seenNotes.has(noteKey)) continue;
    seenNotes.add(noteKey);

    if (isExcluded(note, input.includePrivate, noteIsPrivate)) {
      excludedResearchObjects.add(noteKey);
      continue;
    }

    includedNotes.push(note);
    for (const link of note.object.links ?? []) {
      const resolved = resolveExportLinkReference(noteResolver, link.target, note.path);
      if (!includeNotebookExportLink(input, note, link.relation, resolved.state === "resolved" ? resolved.note : undefined, note === rootNote || additionalRootNotes.includes(note))) {
        if (resolved.state === "resolved") linkedNotesOutsidePackage.add(resolved.note.path);
        continue;
      }
      if (resolved.state === "resolved") {
        queue.push(resolved.note);
        const warning = plainLinkWarning(link, resolved.via, note, notePathResolver(noteResolver, note.path));
        if (warning) warnings.push(warning);
      } else if (resolved.state === "ambiguous-id") {
        throw new NotebookExportDuplicateResearchObjectIdError(link.target, resolved.notes.map((candidate) => candidate.path));
      } else {
        const warning = unresolvedLinkWarning(link.target, note.path, input.resolveLinkpath, linkedNotesOutsidePackage, link.relation, note);
        if (warning) warnings.push(warning);
      }
    }
    // Operation reports are commonly authored as provenance children: their
    // frontmatter points back to the source note while the source has no
    // hand-maintained outbound link. Resolve that reverse edge through a
    // precomputed adjacency map so large exports remain O(notes + links)
    // instead of scanning every note for every visited node.
    for (const candidate of reverseOperationReports.get(noteIdentity(note)) ?? []) {
      if (candidate !== note) queue.push(candidate);
    }
  }
  for (const note of includedNotes) {
    assertNotebookExportNotAgentLedger(note.path);
    linkedNotesOutsidePackage.delete(note.path);
  }
  reportPhase("note-closure");

  const fileByKey = indexFiles(files);
  // A shared file is private when any reachable reference edge marks it
  // private. Build this reverse privacy index before resolving individual
  // references so a later public edge cannot re-admit the same source path.
  // The privacy index must include excluded notes that are still reachable
  // from the selected root. Otherwise a private child can mark a shared file
  // private only after it has already been filtered out of `includedNotes`,
  // allowing a public sibling/parent edge to re-admit the same bytes.
  const privateArtifactReferences = indexPrivateArtifactReferences(privacyClosure, input.knownPrivateArtifacts, noteIsPrivate);
  const excludedPrivateReferences = input.includePrivate === true
    ? []
    : snapshotNotebookExportPrivateReferences(withholdOmittedPrivateSequences(releaseSharedIds(collectNotebookExportPrivateReferences(
        notes,
        files,
        input.knownPrivateReferences,
        noteIsPrivate,
        input.knownPrivateArtifacts,
      ), notes), input.omitPrivateReferences, omittedSequencePaths(notes), input.resolveLinkpath, input.notes, slicedTraversal?.lineage), includedNotes.map(note => note.path), noteResolver.resolveLinkpath);
  // A note made from a linked note withholds its bases too: say so once.
  const omittedFrom = new Set((input.omitPrivateReferences ?? []).map(({ sourcePath }) => exportPathKey(sourcePath)));
  const withheldSequencePaths = new Set(excludedPrivateReferences.flatMap(({ withheldFrom, privateText }) => SEQUENCE_TEXT.test(privateText ?? "") ? withheldFrom ?? [] : []));
  for (const note of includedNotes) {
    if (omittedFrom.has(exportPathKey(note.path)) || !withheldSequencePaths.has(note.path)) continue;
    // Only a note that holds some of those bases loses any.
    const from = excludedPrivateReferences.filter((reference) => reference.withheldFrom?.includes(note.path) && holdsWithheldPrivateBases(note.content ?? "", reference));
    if (!from.length) continue;
    // Say so when only a title a shared note also carries names it.
    const title = from.every((reference) => reference.sharedTitleFrom?.includes(note.path) || reference.sharedTitleThrough?.includes(note.path))
      ? from.some((reference) => reference.sharedTitleFrom?.includes(note.path)) ? "its parent's title" : "a title in its parent notes" : undefined;
    warnings.push({ code: "omitted-private-reference", target: note.path, message: title
      ? `Left out: bases of ${note.object.title} (they are withheld because ${title} also names a private note).`
      : `Left out: bases of ${note.object.title} that came from a private note through its parent notes (they are withheld).` });
  }
  const resolvedArtifacts: ResolvedArtifact[] = [];
  const traceOccurrences: NotebookExportPlainTextOccurrence[] = [];
  const filesLeftOut: Array<{ path: string; reason: string; private?: boolean }> = [];
  for (const note of includedNotes) {
    for (const artifact of noteArtifacts(note)) {
      // Review generated bytes before default withholding can omit the file.
      // Include must be an explicit answer for the artifact occurrence too.
      if (!input.includePrivate && artifact.generatedFrom && /\.(?:gb|gbk|gbff|genbank)$/i.test(artifact.path ?? artifact.filename ?? "")) {
        traceOccurrences.push(...collectArtifactPlainTextOccurrences(artifact, excludedPrivateReferences, fileByKey));
      }
      let resolved = resolveArtifact(
        artifact,
        fileByKey,
        input.includePrivate,
        warnings,
        privateArtifactReferences,
        excludedPrivateReferences,
        input.resolveLinkpath,
        input.deferPlainTextPrivacyReview === true,
        input.privacyDecisions ?? [],
        filesLeftOut,
      );
      if (resolved?.bytes && input.includePrivate !== true && /\.(?:ab1|abi)$/i.test(resolved.sourcePath)) {
        const sanitized = sanitizeAbifForTransfer(resolved.bytes, basenameWithoutExt(resolved.sourcePath));
        if (!sanitized.ok) throw new Error(`Cannot sanitize ABIF artifact: ${sanitized.reason}`);
        const matches = findNotebookExportAbifPrivacyOccurrences(sanitized.attestation, resolved.sourcePath, excludedPrivateReferences);
        if (matches.length) {
          traceOccurrences.push(...matches);
          if (!filesLeftOut.some(file => file.path === resolved!.sourcePath)) {
            filesLeftOut.push({ path: resolved.sourcePath, reason: PRIVATE_TRACE_OMISSION, private: true });
            warnings.push({ code: "embedded-artifact-omitted", target: resolved.sourcePath,
              message: `Left out: ${resolved.sourcePath} (${PRIVATE_TRACE_OMISSION}).` });
          }
          resolved = undefined;
        }
      }
      if (!resolved) {
        excludedArtifactKeys.add(artifactIdentity(artifact));
        const candidatePath = artifact.path ?? artifact.filename;
        if (candidatePath) excludedFilePaths.add(normalizePath(candidatePath));
        continue;
      }
      resolvedArtifacts.push(resolved);
    }
  }

  // Each projected artifact stays index-aligned with its source record. The
  // projected copy feeds RO-Crate metadata and package paths; the source keeps
  // the vault path and generatedFrom note that the writer reads.
  const sourceArtifacts = uniqueArtifacts(resolvedArtifacts);
  const artifacts = sourceArtifacts.map((artifact) => ({
    ...artifact,
    path: artifact.path
      ? projectNotebookExportPrivacyText(artifact.path, artifact.path, "artifact.fileName", excludedPrivateReferences, input.privacyDecisions ?? [], "file-name")
      : artifact.path,
    filename: artifact.filename
      ? projectNotebookExportPrivacyText(artifact.filename, artifact.path ?? artifact.filename, "artifact.fileName", excludedPrivateReferences, input.privacyDecisions ?? [], "file-name")
      : artifact.filename,
    name: artifact.name
      ? projectNotebookExportPrivacyText(artifact.name, artifact.path ?? artifact.filename ?? artifact.name, "artifact.name", excludedPrivateReferences, input.privacyDecisions ?? [])
      : artifact.name,
    description: artifact.description
      ? projectNotebookExportPrivacyText(artifact.description, artifact.path ?? artifact.filename ?? artifact.name, "artifact.description", excludedPrivateReferences, input.privacyDecisions ?? [])
      : artifact.description,
    generatedFrom: artifact.generatedFrom ? {
      ...artifact.generatedFrom,
      path: projectNotebookExportPrivacyText(
        neutralNotebookExportNotePath(artifact.generatedFrom.path, notes.find(note => exportPathKey(note.path) === exportPathKey(artifact.generatedFrom!.path))),
        artifact.generatedFrom.path,
        "note.fileName",
        excludedPrivateReferences,
        input.privacyDecisions ?? [],
        "file-name",
      ),
    } : artifact.generatedFrom,
  }));
  const resolvedByPath = new Map<string, ResolvedArtifact>();
  for (const item of resolvedArtifacts) {
    resolvedByPath.set(normalizePath(item.artifact.path ?? item.sourcePath), item);
  }
  const shipped = shippedPublicDna(includedNotes, excludedPrivateReferences);
  const publicNoteProjections = deferTextProjection
    ? new Map<string, PublicNotebookExportProjection>()
    : projectPublicNoteCopies(
        includedNotes,
        noteResolver,
        input.includePrivate,
        excludedPrivateReferences,
        input.resolveLinkpath,
        noteIsPrivate,
        input.privacyDecisions ?? [],
        shipped,
      );
  reportPhase("artifact-projection");
  const recordsLeftOut = new Map<string, number>();
  let researchObjects: ResearchObject[];
  if (deferTextProjection) {
    // The async planner assigns package IDs when it sanitizes the notes.
    researchObjects = includedNotes.map((note) => note.object);
  } else {
    const packageIds = notebookExportPackageIds(includedNotes, notebookExportPrivateNames(excludedPrivateReferences));
    researchObjects = includedNotes.map((note) => stripArtifacts(packageObject(note, withoutPrivatePrimerRecords(note, excludedPrivateReferences, input.resolveLinkpath, shipped, recordsLeftOut), packageIds), excludedPrivateReferences, note.path, input.privacyDecisions));
  }
  const [root, ...objects] = researchObjects;
  const manifestEntries = [
    {
      kind: "metadata" as const,
      manifestPath: metadataPath,
      name: metadataPath,
    },
    ...includedNotes.map((note, index) => {
      const projection = publicNoteProjections.get(noteIdentity(note));
      const sourceChecksum = capturedNoteSourceChecksum(note);
      const emittedPath = deferTextProjection
        ? note.path
        : projectNotebookExportPrivacyText(neutralNotebookExportNotePath(note.path, note), note.path, "note.fileName", excludedPrivateReferences, input.privacyDecisions ?? [], "file-name");
      const entry = {
        kind: noteManifestKind(note),
        manifestPath: normalizePath(emittedPath),
        sourcePath: note.path,
        emittedSourcePath: emittedPath,
        id: note.object.id,
        genBankStatus: note.genBankStatus,
        name: researchObjects[index]?.title ?? note.object.title,
        content: projection?.content ?? note.content,
        bytes: projection?.bytes ?? note.bytes,
        checksum: note.checksum,
        ...(projection?.maskedBases ? { maskedBases: projection.maskedBases } : {}),
        ...((projection?.redacted || note.publicCopySourceChecksum) && sourceChecksum ? { sourceChecksum } : {}),
        revision: note.revision,
      };
      if (note.packageName) entryPackageNames.set(entry, note.packageName);
      return entry;
    }),
    ...artifacts.map((artifact, index) => {
      const source = sourceArtifacts[index];
      const resolved = resolvedByPath.get(normalizePath(source.path ?? source.filename ?? source.name));
      return {
        kind: "artifact" as const,
        manifestPath: normalizePath(artifact.path ?? artifact.filename ?? artifact.name),
        sourcePath: source.path,
        emittedSourcePath: artifact.path,
        id: artifact.id,
        name: artifact.name,
        checksum: artifact.checksum,
        mimeType: artifact.mimeType,
        sourceChecksum: resolved?.sourceChecksum,
        generatedFrom: source.generatedFrom,
        revision: resolved?.revision,
        bytes: resolved?.bytes,
      };
    }),
  ];
  for (const entry of manifestEntries) {
    if ("sourcePath" in entry && entry.sourcePath) assertNotebookExportNotAgentLedger(entry.sourcePath);
  }
  assertPortableManifestIdentityCollisions(manifestEntries);
  reportPhase("manifest-build");

  const roCrate = buildRoCrateJsonLd({
    root: { ...root, artifacts: [] },
    objects: objects.map((object) => ({ ...object, artifacts: [] })),
    artifacts,
    baseId: input.baseId,
    datePublished: input.datePublished,
    includePrivate: input.includePrivate,
    pluginVersion: input.pluginVersion,
    rootFolderName: input.rootFolderName,
  });
  for (const note of includedNotes) {
    if (publicNoteProjections.get(noteIdentity(note))?.archiveNeedsReview) warnings.push(archiveReviewWarning(note.path));
    if (publicNoteProjections.get(noteIdentity(note))?.digestEndsWithheld) warnings.push(digestEndsWarning(note.path));
    warnings.push(...primersWithheldWarnings(publicNoteProjections.get(noteIdentity(note)), note.path), ...recordsWithheldWarnings(recordsLeftOut, note.path, publicNoteProjections.get(noteIdentity(note))));
  }
  const plainTextOccurrences = deferTextProjection
    ? collectArtifactPlainTextOccurrencesForResolved(resolvedArtifacts, excludedPrivateReferences, files)
    : collectPlainTextOccurrences(includedNotes, resolvedArtifacts.map((item) => item.artifact), excludedPrivateReferences, publicNoteProjections, files);
  plainTextOccurrences.push(...traceOccurrences);
  reportPhase("rocrate-build");
  const gelReports = includedNotes.filter(note => note.operationReport?.operationName === "restriction-digest");
  const gelOmissions = gelReports.length ? excludedDigestGelReports(gelReports, notes, fileByKey,
    input.includePrivate ? snapshotNotebookExportPrivateReferences(collectNotebookExportPrivateReferences(
      notes, files, input.knownPrivateReferences, noteIsPrivate, input.knownPrivateArtifacts,
    ), includedNotes.map(note => note.path), noteResolver.resolveLinkpath) : excludedPrivateReferences,
    privateArtifactReferences) : new Set<string>();

  return {
    ...(traces.digests.size ? { privateTraceDigests: traces.digests } : {}),
    ...(gelOmissions.size ? { digestGelOmissions: gelOmissions } : {}),
    root,
    researchObjects,
    artifacts,
    manifestEntries,
    included: {
      researchObjects: researchObjects.length,
      artifacts: artifacts.length,
      files: artifacts.length,
      manifestEntries: manifestEntries.length,
    },
    excluded: {
      researchObjects: excludedResearchObjects.size,
      artifacts: excludedArtifactKeys.size,
      files: excludedFilePaths.size,
      manifestEntries: 0,
    },
    warnings: uniqueNotebookExportWarnings(warnings),
    noteInclusions: notebookExportNoteInclusions(rootNote, additionalRootNotes, includedNotes, noteResolver, input.optionalRootPaths),
    ...(linkedNotesOutsidePackage.size > 0 ? { linkedNotesOutsidePackage: [...linkedNotesOutsidePackage].sort() } : {}),
    plainTextOccurrences: dedupePlainTextOccurrences(plainTextOccurrences),
    ...(filesLeftOut.length ? { filesLeftOut } : {}),
    roCrate,
    roCrateMetadataPath: metadataPath,
    roCrateMetadataJson: stableJson(roCrate),
  };
}

/** Report claims can only veto a redrawn figure; they never authorize image bytes. */
function excludedDigestGelReports(
  reports: NotebookExportNoteFact[],
  notes: NotebookExportNoteFact[],
  files: Map<string, NotebookExportFileFact>,
  references: readonly NotebookExportPrivateReference[],
  privateArtifacts: PrivateArtifactReferenceIndex,
): Set<string> {
  const excluded = new Set<string>();
  for (const report of reports) {
    const original = report.content ?? "";
    const source = resultSourceFromNote(original);
    const fm = report.frontmatter ?? parseSourceFrontmatter(original).frontmatter;
    const sourcePath = source?.path ?? (typeof fm?.["molbio-source-note"] === "string"
      ? fm["molbio-source-note"].replace(/^\[\[|\]\]$/g, "") : "");
    const owner = notes.find(note => exportPathKey(note.path).replace(/\.md$/, "") === exportPathKey(sourcePath).replace(/\.md$/, ""));
    let blocked = isPrivateNoteFact(report) || !owner || isPrivateNoteFact(owner);
    if (findNotebookExportPlainTextOccurrences(original, report.path, references, "note-text").length) blocked = true;
    if (owner && findNotebookExportPlainTextOccurrences(owner.content ?? "", owner.path, references, "note-text").length) blocked = true;
    for (const artifact of noteArtifacts(report)) {
      const path = artifact.path ?? artifact.filename ?? "";
      if (!/\.png$/i.test(path)) continue;
      const file = files.get(pathKey(path));
      if (isPrivateArtifact(artifact) || file?.private || privateArtifacts.paths.has(sourceArtifactIdentity(path))
        || privateArtifacts.aliases.has(cleanLinkTarget(basename(path)))) blocked = true;
      // A checksum in a copied note cannot prove pixels. A mismatch only
      // preserves the existing omission for a scientist's edited gel.
      const savedChecksum = normalizeSha256(artifact.checksum) ?? original.split(/\r?\n/)
        .find(line => line.includes(`[[${path}|`) && line.includes("SHA-256"))?.match(/SHA-256 `([a-f0-9]{16,64})/i)?.[1];
      if (file && savedChecksum && !normalizeSha256(file.checksum)?.startsWith(savedChecksum)) blocked = true;
    }
    if (blocked) excluded.add(report.path);
  }
  return excluded;
}

function includeNotebookExportLink(
  input: NotebookExportPlanInput,
  note: NotebookExportNoteFact,
  relation: string,
  target?: NotebookExportNoteFact,
  isRoot = false,
): boolean {
  const inclusion = notebookExportLinkInclusion(note.object, relation, { isRoot, targetKind: target?.object.kind });
  return Boolean(inclusion && (inclusion.required || !target
    || !input.excludedNotePaths?.some(path => exportPathKey(path) === exportPathKey(target.path))));
}

function notebookExportNoteInclusions(
  root: NotebookExportNoteFact,
  additionalRoots: readonly NotebookExportNoteFact[],
  notes: readonly NotebookExportNoteFact[],
  resolver: ExportNoteResolver,
  optionalRootPaths: readonly string[] = [],
): NonNullable<NotebookExportPlan["noteInclusions"]> {
  const reasons = new Map<string, { reason: string; required: boolean }>();
  const included = new Set(notes.map(noteIdentity));
  const roots = new Set([root, ...additionalRoots].map(noteIdentity));
  for (const note of [root, ...additionalRoots]) {
    const optional = optionalRootPaths.some(path => exportPathKey(path) === exportPathKey(note.path));
    reasons.set(noteIdentity(note), { reason: optional ? "Added by you" : "Selected note", required: !optional });
  }
  for (const source of notes) for (const link of source.object.links ?? []) {
    const target = resolveExportLinkReference(resolver, link.target, source.path);
    if (target.state !== "resolved" || !included.has(noteIdentity(target.note))) continue;
    const inclusion = notebookExportLinkInclusion(source.object, link.relation, { isRoot: roots.has(noteIdentity(source)), targetKind: target.note.object.kind });
    if (!inclusion) continue;
    const key = noteIdentity(target.note);
    if (reasons.get(key)?.required || (!inclusion.required && reasons.has(key))) continue;
    reasons.set(key, { reason: `${inclusion.reason} ${source.path}`, required: inclusion.required });
  }
  return notes.map(note => ({ path: note.path, ...(reasons.get(noteIdentity(note)) ?? { reason: "Report for an included note", required: false }) }));
}

/**
 * Give each public plasmid whose own name includes a private note's name a
 * neutral name in its package copy, so the copy and its paths stay shareable.
 * The vault note is unchanged.
 */
export function applyNeutralNotebookExportNames(
  notes: readonly NotebookExportNoteFact[],
  references: readonly NotebookExportPrivateReference[] | undefined,
): NotebookExportNoteFact[] {
  if (!references?.length) return [...notes];
  // A copy whose neutral path or ID another note already has
  // takes the next free suffix (" 2", "_2"), in path order.
  const key = (kind: string, value: string) => `${kind}:${portableIdentityKey(value).toLowerCase()}`;
  const taken = new Set(notes.flatMap(note => [key("p", note.path), key("p", neutralNotebookExportNotePath(note.path, note)),
    ...(note.object.id ? [key("i", note.object.id), key("i", note.packageName ? neutralNotebookExportContent(note.object.id, note.packageName) : note.object.id)] : [])]));
  const neutralNames = new Map<string, string>();
  for (const note of [...notes].sort(pathOrder)) {
    const original = note.object.title?.trim();
    const plasmid = note.object.exportMetadata?.objectType === "plasmid" || (note.object.kind as string) === "plasmid";
    const base = !note.packageName && original && plasmid && !isPrivateNoteFact(note) ? neutralNotebookExportName(original, references) : undefined;
    if (!base) continue;
    const own = [key("p", note.path), ...(note.object.id ? [key("i", note.object.id)] : [])];
    const keys = (neutral: string) => [key("p", neutralNotebookExportNotePath(note.path, { packageName: { original: original, neutral } })),
      ...(note.object.id ? [key("i", neutralNotebookExportContent(note.object.id, { original: original, neutral }))] : [])].filter(item => !own.includes(item));
    let neutral = base;
    for (let n = 2; keys(neutral).some(item => taken.has(item)); n++) neutral = `${base} ${n}`;
    for (const item of keys(neutral)) taken.add(item);
    neutralNames.set(note.path, neutral);
  }
  return notes.map((note) => {
    const records = note.object.exportMetadata?.primerRecords;
    if (records?.length && !isPrivateNoteFact(note)) {
      let content = note.content;
      const primerRecords = records.map(record => {
        const name = neutralNotebookExportName(record.name, references) ?? record.name;
        const id = record.id === record.name ? name : neutralNotebookExportName(record.id, references) ?? record.id;
        for (const [original, neutral] of [[record.name, name], [record.id, id]]) {
          if (original !== neutral && content !== undefined) content = neutralNotebookExportContent(content, { original, neutral });
        }
        return { ...record, name, id };
      });
      note = { ...note, object: { ...note.object, exportMetadata: { ...note.object.exportMetadata!, primerRecords } },
        ...(content !== note.content ? { content, bytes: new TextEncoder().encode(content), publicCopySourceChecksum: capturedNoteSourceChecksum(note) } : {}) };
    }
    // A construct is named after its parts; a research note's own title stays reviewable.
    const original = note.object.title?.trim(), neutral = neutralNames.get(note.path);
    if (!original || !neutral) return note;
    const content = note.content === undefined ? undefined : neutralNotebookExportContent(note.content, { original, neutral });
    return {
      ...note,
      object: { ...note.object, title: neutral },
      packageName: { original, neutral },
      ...(content !== note.content ? {
        content,
        bytes: new TextEncoder().encode(content),
        publicCopySourceChecksum: capturedNoteSourceChecksum(note),
      } : {}),
    };
  });
}

/** Path order: by code unit, so every machine and locale gives
 * a suffix to the same copy. */
const pathOrder = (a: { path: string }, b: { path: string }) => codeUnitOrder(a.path, b.path);

/** A copy with a neutral name keeps the ID its molbio_id reads: the RO-Crate
 * names the note by it. A private name left in the ID is withheld. */
const packageObject = (note: NotebookExportNoteFact, object: ResearchObject, ids: ReadonlyMap<string, { id: string }>): ResearchObject => {
  const id = object.id && ids.get(note.path)?.id;
  return id && id !== object.id ? { ...object, id } : object;
};

/** Each shipped note's package ID by path: its ID renamed with its copy, each
 * private name withheld. A withheld ID another note already has takes the next
 * free `_2`, `_3`, in path order, so every caller agrees. */
export function notebookExportPackageIds(
  notes: readonly Pick<NotebookExportNoteFact, "path" | "packageName" | "object">[], names: ReadonlySet<string>,
): Map<string, { own: string; packaged: string; id: string }> {
  const key = (id: string) => portableIdentityKey(id).toLowerCase();
  const items = notes.flatMap(({ path, packageName, object: { id } }) => {
    if (!id) return [];
    const packaged = packageName ? neutralNotebookExportContent(id, packageName) : id;
    return [{ path, own: id, packaged, withheld: withheldNotebookExportId(packaged, names) }];
  }).sort(pathOrder);
  const taken = new Set(items.filter(item => item.withheld === item.packaged).map(item => key(item.packaged)));
  const ids = new Map<string, { own: string; packaged: string; id: string }>();
  for (const { path, own, packaged, withheld } of items) {
    let id = withheld;
    if (id !== packaged) {
      for (let n = 2; taken.has(key(id)); n++) id = `${withheld}_${n}`;
      taken.add(key(id));
    }
    ids.set(path, { own, packaged, id });
  }
  return ids;
}

/** An ID with each private name in it withheld, as the file-name review
 * withholds it in a path: `mbp_pkx7_project` ships as `mbp_withheld_project`.
 * The app's own `mbp`/`mbf` prefix is never a name, so a private "MBP" renames no ID.
 * A word that is a name is withheld even when it looks generated: a private
 * "CB2024A01" or "deadbeef".
 * A word that is, starts or ends with a name of 4 or more letters or digits
 * (its words joined), beside 4 or more others, ships whole as `withheld`:
 * `mbp_pkx7backbone` as `mbp_withheld`, so no remainder shows where it was.
 * A generated word (8 or more hex characters, at least one a letter) is never
 * such a word, so a private "3fa9" leaves `mbp_3fa9cd19e7b4` alone. */
export function withheldNotebookExportId(id: string, names: ReadonlySet<string>): string {
  let match = idPatterns.get(names);
  if (!match) {
    // One pattern per set of names, longest first; an ID with no name's first word skips it.
    const words = [...names].sort((a, b) => b.length - a.length).map(name => name.split(/[^\p{L}\p{N}]+/u).filter(Boolean)).filter(parts => parts.length);
    const alternatives = words.map(parts => parts.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^\\p{L}\\p{N}]+"));
    const glued = words.map(parts => parts.join("")).filter(name => /^.{4}/u.test(name)).join("|") || "(?!)";
    match = { first: new Set(words.map(parts => parts[0])), pattern: new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives.join("|") || "(?!)"})(?![\\p{L}\\p{N}])`, "giu"),
      glued: new RegExp(`^(?:${glued})(?:.{4}|$)|.{4}(?:${glued})$`, "iu") };
    idPatterns.set(names, match);
  }
  const generated = (word: string) => /^(?=.*[a-f])[\da-f]{8,}$/i.test(word);
  return (id.toLowerCase().split(/[^\p{L}\p{N}]+/u).some(word => match.first.has(word)) ? id.replace(match.pattern, (found: string, at: number) => found
    // Keep the prefix; each run of other words becomes one `withheld`.
    .replace(/[\p{L}\p{N}]+/gu, (part: string, index: number) => !(at + index) && /^mb[pf]$/i.test(part) ? part : "\0")
    .replace(/\0(?:[^\p{L}\p{N}\0]+\0)*/gu, "withheld")) : id)
    .replace(/[\p{L}\p{N}]+/gu, word => generated(word) || !match.glued.test(word) ? word : "withheld");
}
const idPatterns = new WeakMap<ReadonlySet<string>, { first: ReadonlySet<string>; pattern: RegExp; glued: RegExp }>();

/** A note's text with its own name replaced by its neutral package name: the
 * name wherever prose holds it, even inside a longer word, and never in a sequence (a `sequence:` field, the
 * bases of a protein or sequence block, a GenBank ORIGIN). Its words may be
 * joined by any non-letters, as in a generated ID, which keeps `_` joins. */
export function neutralNotebookExportContent(content: string, name: { original: string; neutral: string }): string {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const [, lead, words, tail] = /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/su.exec(name.original)!;
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escape(lead)}${words.split(/[^\p{L}\p{N}]+/u).map(escape).join("[^\\p{L}\\p{N}]+")}${escape(tail)}(?![\\p{L}\\p{N}])`, "giu");
  // Inside a longer word ("xSubclone", "pKX7insert") the name is still the
  // private note's, and the privacy review matches whole words only, so a
  // prose line renames it there too.
  const inWord = new RegExp(escape(name.original), "giu");
  if (content.search(pattern) < 0 && content.search(inWord) < 0) return content;
  const id = name.original.includes("_") ? name.neutral : name.neutral.replace(/[^\p{L}\p{N}]+/gu, "_");
  const neutral = (match: string, at: number, line: string) => /_/.test(line.slice(Math.max(at - 1, 0), at + match.length + 1)) ? id : name.neutral;
  let fence = "", block = "", bases = false, origin = false, field = -1;
  return content.split(/(?<=\n)/).map(line => {
    const fenceLine = /^\s*(`{3,}|~{3,})\s*([\w-]*)/.exec(line);
    if (fenceLine && (!fence || fenceLine[1].startsWith(fence) && !fenceLine[2])) {
      [fence, block, bases, field] = [fence ? "" : fenceLine[1], fenceLine[2].toLowerCase(), false, -1];
      return line;
    }
    // A sequence: field runs on through its more indented lines.
    if (field >= 0 && (/^\s*/.exec(line)![0].length > field || !line.trim())) return line;
    field = /^\s*(?:-\s+)?sequence:/.test(line) ? line.indexOf("sequence:") : -1;
    if (/^\s*ORIGIN\b/.test(line)) origin = true;
    else if (origin && /^\s*\/\//.test(line)) origin = false;
    if (field >= 0 || origin || bases) return line;
    if (fence && line.trim() === "---" && (block === "protein" || block === "sequence")) bases = true;
    return line.replace(pattern, neutral).replace(inWord, name.neutral);
  }).join("");
}

/** The neutral name the plan gave a note entry's package copy, if any. */
const entryPackageNames = new WeakMap<object, { original: string; neutral: string }>();
export const notebookExportEntryPackageName = (entry: object) => entryPackageNames.get(entry);

/** The package path of a note whose package copy has a neutral name. */
export function neutralNotebookExportNotePath(path: string, note?: Pick<NotebookExportNoteFact, "packageName">): string {
  const name = note?.packageName;
  return name ? path.replace(/[^/]*\.md$/i, file => file.slice(0, -3).toLowerCase() === name.original.toLowerCase() ? `${name.neutral}.md` : file) : path;
}

/** Where each shipped note's copy goes when its package path differs (a
 * neutral name, withheld words in its file name), and the names private notes
 * hold. */
export function notebookExportMoves(
  notes: readonly NotebookExportNoteFact[],
  references: readonly NotebookExportPrivateReference[],
  decisions: readonly NotebookExportPrivacyDecision[],
  vaultNotes: Iterable<NotebookExportNoteFact> = [],
): NotebookExportMoves {
  const moved = new Map<string, string>();
  for (const note of notes) {
    const to = projectNotebookExportPrivacyText(neutralNotebookExportNotePath(note.path, note), note.path, "note.fileName", references, decisions, "file-name");
    if (to !== note.path && /\.md$/i.test(to)) moved.set(note.path, to);
  }
  const names = notebookExportPrivateNames(references);
  const shipped = new Set(notes.map(note => note.path));
  const leftOut = new Map([...vaultNotes].flatMap(note => note.packageName && !shipped.has(note.path) ? [[note.path, note.packageName.neutral] as const] : []));
  return { moved, names, ids: notebookExportIdMoves(notes, names), leftOut };
}
/** Each shipped ID that carries a private name, as notes write it, and the ID it ships as. */
export function notebookExportIdMoves(notes: readonly Pick<NotebookExportNoteFact, "path" | "packageName" | "object">[], names: ReadonlySet<string>): Map<string, string> {
  const ids = new Map<string, string>();
  for (const { own, packaged, id: to } of notebookExportPackageIds(notes, names).values()) {
    if (to !== packaged) for (const from of new Set([own, packaged])) ids.set(from, to);
  }
  return ids;
}
export type NotebookExportMoves = { moved: ReadonlyMap<string, string>; names: ReadonlySet<string>; ids?: ReadonlyMap<string, string>; leftOut?: ReadonlyMap<string, string> };
export const notebookExportPrivateNames = (references: readonly NotebookExportPrivateReference[]) =>
  new Set(references.flatMap(reference => [reference.title, basenameWithoutExt(reference.path), ...(reference.aliases ?? [])]).flatMap(name => name ? [name.toLowerCase()] : []));

/** A note's text with each link that resolves to a shipped note whose copy
 * moved pointing at that copy. A bare name a private note shares is a title
 * too: it stays for the privacy review. */
export function neutralNotebookExportLinks(content: string, moves: NotebookExportMoves, resolve: (linkpath: string) => string | null | undefined): string {
  // An ID that carries a private name ships as its package ID wherever a note
  // writes it, in any case, since keys fold case. Longer IDs
  // go first, so `mbp_pkx7backbone-v2` is not read as `mbp_pkx7backbone`.
  if (moves.ids?.size) {
    const folded = new Map([...moves.ids].map(([from, to]) => [from.toLowerCase(), to]));
    content = content.replace(new RegExp(`(?<![\\p{L}\\p{N}_])(?:${[...moves.ids.keys()].sort((a, b) => b.length - a.length).map(id => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![\\p{L}\\p{N}_])`, "giu"),
      id => moves.ids!.get(id) ?? folded.get(id.toLowerCase()) ?? id);
  }
  // A link to a neutral-named note the package leaves out ships as that name, without link syntax.
  if (moves.leftOut?.size) content = content.replace(/!?\[\[([^\]|#\n]+)[^\]\n]*\]\]|!?\[[^\]\n]*\]\(<?([^)<>#\n]+?)(?:#[^)>\n]*)?>?\)/gu, (link, wiki?: string, markdown?: string) => {
    let target = (wiki ?? markdown)!;
    try { target = decodeURI(target); } catch { /* keep it */ }
    const linkpath = target.replace(/\.md$/i, "");
    return !linkpath.includes("/") && moves.names.has(linkpath.toLowerCase()) ? link : moves.leftOut!.get(resolve(linkpath) ?? "") ?? link;
  });
  if (!moves.moved.size) return content;
  return content.replace(/(\[\[)([^\]|#\n]+)|(\]\((<?))([^)<>#\n]+?)(?=[)>#])/gu, (link, wiki?: string, wikiTarget?: string, markdown?: string, angle?: string, markdownTarget?: string) => {
    let target = wikiTarget ?? markdownTarget!;
    try { target = decodeURI(target); } catch { /* keep it */ }
    const linkpath = target.replace(/\.md$/i, "");
    const to = !linkpath.includes("/") && moves.names.has(linkpath.toLowerCase()) ? undefined : moves.moved.get(resolve(linkpath) ?? "");
    if (!to) return link;
    const path = to.replace(/\.md$/i, "") + (linkpath === target ? "" : ".md");
    return wiki ? wiki + path : markdown + (angle ? path : path.replace(/ /g, "%20"));
  });
}

function applyPrivateReferenceOmissions(
  notes: readonly NotebookExportNoteFact[],
  omissions: readonly NotebookExportReferenceOmission[] | undefined,
  resolveLinkpath?: NotebookExportLinkpathResolver,
  knownPrivateReferences: readonly NotebookExportPrivateReference[] = [],
): NotebookExportNoteFact[] {
  if (!omissions?.length) return [...notes];
  const pathsByIdentity = new Map<string, Set<string>>();
  const addIdentity = (identity: string | undefined, path: string): void => {
    const key = noteReferenceKey(identity);
    if (!key) return;
    const paths = pathsByIdentity.get(key) ?? new Set<string>();
    paths.add(path);
    pathsByIdentity.set(key, paths);
  };
  for (const note of notes) {
    for (const identity of [note.path, basenameWithoutExt(note.path), note.object.id, note.object.title, note.object.citekey, ...(note.aliases ?? [])]) {
      addIdentity(identity, note.path);
    }
  }
  for (const reference of knownPrivateReferences) {
    for (const identity of [reference.path, basenameWithoutExt(reference.path), reference.id, reference.title, ...(reference.aliases ?? [])]) {
      addIdentity(identity, reference.path);
    }
  }
  const resolveOmissionLinkpath: NotebookExportLinkpathResolver = (linkpath, sourcePath) => {
    try {
      const resolvedPath = resolveLinkpath?.(linkpath, sourcePath);
      if (resolvedPath) return resolvedPath;
    } catch {
      // Fall through to captured identities; ambiguous matches remain unresolved.
    }
    const keys = new Set([noteReferenceKey(linkpath), noteReferenceKey(basenameWithoutExt(linkpath))].filter(Boolean));
    const paths = new Set([...keys].flatMap((key) => [...(pathsByIdentity.get(key) ?? [])]));
    return paths.size === 1 ? [...paths][0] : undefined;
  };
  return notes.map((note) => {
    const matching = omissions.filter((omission) => exportPathKey(omission.sourcePath) === exportPathKey(note.path));
    if (matching.length === 0) return note;
    let content = note.content;
    let object: ResearchObject = note.object;
    let operationReport = note.operationReport;
    for (const omission of matching) {
      if (typeof content === "string") {
        content = omitNotebookExportPrivateReferenceFromContent(content, note.path, omission.target, resolveOmissionLinkpath,
          knownPrivateReferences.find(reference => exportPathKey(reference.path)
            === exportPathKey(resolveOmissionLinkpath(omission.target, note.path) ?? omission.target)));
      }
      object = omitNotebookExportPrivateReferenceFromValue(object, note.path, omission.target, resolveOmissionLinkpath) as ResearchObject;
      if (operationReport) {
        operationReport = omitNotebookExportPrivateReferenceFromValue(
          operationReport,
          note.path,
          omission.target,
          resolveOmissionLinkpath,
        ) as NotebookExportOperationReportFact;
      }
    }
    const contentChanged = content !== note.content;
    return {
      ...note,
      object,
      operationReport,
      content,
      ...(contentChanged ? {
        bytes: content === undefined ? note.bytes : new TextEncoder().encode(content),
        publicCopySourceChecksum: capturedNoteSourceChecksum(note),
      } : {}),
    };
  });
}

function exportPathKey(path: string): string {
  return normalizePath(path).toLocaleLowerCase("en-US");
}

function emptyPlan(
  root: ResearchObject,
  metadataPath: string,
  warnings: NotebookExportPlanWarning[],
  roCrate: RoCrateJsonLd,
  failure?: NotebookExportPlanFailure,
): NotebookExportPlan {
  return {
    root,
    researchObjects: [],
    artifacts: [],
    manifestEntries: [{ kind: "metadata", manifestPath: metadataPath, name: metadataPath }],
    included: { researchObjects: 0, artifacts: 0, files: 0, manifestEntries: 1 },
    excluded: { researchObjects: 0, artifacts: 0, files: 0, manifestEntries: 0 },
    warnings,
    plainTextOccurrences: [],
    roCrate,
    roCrateMetadataPath: metadataPath,
    roCrateMetadataJson: stableJson(roCrate),
    failure,
  };
}

function resolveRootNote(
  root: ResearchObject | string,
  notes: NotebookExportNoteFact[],
  resolver: ExportNoteResolver,
): NotebookExportNoteFact | undefined {
  if (typeof root === "string") {
    const resolved = resolveExportNoteReference(resolver, root);
    if (resolved.state === "ambiguous-id") {
      throw new NotebookExportDuplicateResearchObjectIdError(root, resolved.notes.map((note) => note.path));
    }
    return resolved.state === "resolved" ? resolved.note : undefined;
  }
  for (const reference of [root.id, root.title]) {
    if (!reference) continue;
    const resolved = resolveExportNoteReference(resolver, reference);
    if (resolved.state === "ambiguous-id") {
      throw new NotebookExportDuplicateResearchObjectIdError(reference, resolved.notes.map((note) => note.path));
    }
    if (resolved.state === "resolved") return resolved.note;
  }
  return notes.find((note) => note.object === root);
}

function resolveArtifact(
  artifact: ResearchArtifact,
  fileByKey: Map<string, NotebookExportFileFact>,
  includePrivate: boolean | undefined,
  warnings: NotebookExportPlanWarning[],
  privateArtifactReferences?: PrivateArtifactReferenceIndex,
  excludedPrivateReferences: readonly NotebookExportPrivateReference[] = [],
  resolveLinkpath?: NotebookExportLinkpathResolver,
  deferPlainTextPrivacyReview = false,
  privacyDecisions: readonly NotebookExportPrivacyDecision[] = [],
  filesLeftOut: NonNullable<NotebookExportPlan["filesLeftOut"]> = [],
): ResolvedArtifact | undefined {
  const candidate = artifact.path ?? artifact.filename;
  if (!candidate) {
    warnings.push({
      code: "missing-artifact-path",
      message: `Artifact is missing a path: ${artifact.name}`,
      target: artifact.id ?? artifact.name,
    });
    return undefined;
  }

  // Artifact sensitivity is an explicit edge property, not a folder
  // convention. A caller may provide it on either the note edge or the
  // nested file fact; fail closed before any alias/path resolution can widen
  // the export into a private artifact.
  if (isPrivateArtifact(artifact) && includePrivate !== true) {
    warnings.push({
      code: "missing-artifact-file",
      message: `Artifact file is missing or excluded: ${candidate}`,
      target: candidate,
    });
    return undefined;
  }

  const candidatePathReason = unsafeArtifactSourcePathReason(candidate);
  if (candidatePathReason) {
    warnings.push({
      code: "unsafe-artifact-path",
      message: `Artifact source path is not portable or vault-relative: ${candidate} (${candidatePathReason}).`,
      target: candidate,
    });
    return undefined;
  }

  if (isManagedExportPath(candidate) && !isShareableManagedExportFigure(candidate)) {
    warnings.push({
      code: "missing-artifact-file",
      message: `Managed export artifact is excluded from export closure: ${candidate}`,
      target: candidate,
    });
    return undefined;
  }

  // Re-run the filename policy at export time. A legacy note can reference a
  // `.env`, PEM, or credential file even when it predates the artifact inbox;
  // registration status is not a security boundary.
  const pathSecurityReason = secretArtifactReason({
    path: candidate,
    name: artifact.name,
    filename: artifact.filename,
  });
  if (pathSecurityReason) {
    warnings.push({
      code: "secret-artifact-blocked",
      message: `Secret-like artifact was blocked from export: ${candidate} (${pathSecurityReason}).`,
      target: candidate,
    });
    return undefined;
  }

  // A declared path is authoritative. Never let a stale/missing path fall
  // through to a same-basename or id alias in another folder. Aliases are a
  // compatibility affordance only for legacy artifacts that have no path.
  const file = artifact.path
    ? fileByKey.get(pathKey(candidate))
    : fileByKey.get(cleanLinkTarget(candidate))
      ?? (artifact.id ? fileByKey.get(cleanLinkTarget(artifact.id)) : undefined);
  if (file?.privateTraceCopy && includePrivate !== true) {
    if (!filesLeftOut.some(entry => entry.path === file.path)) {
      filesLeftOut.push({ path: file.path, reason: PRIVATE_TRACE_COPY_OMISSION, private: true });
      warnings.push({ code: "embedded-artifact-omitted", target: file.path, message: `Left out: ${PRIVATE_TRACE_COPY_OMISSION} (${file.path}).` });
    }
    return undefined;
  }
  if (!file || file.exists === false || file.transferOmitted) {
    warnings.push({
      code: "missing-artifact-file",
      message: `Artifact file is missing or excluded: ${candidate}`,
      target: candidate,
    });
    return undefined;
  }

  const sharedPrivateOwners = privateArtifactReferences?.paths.get(sourceArtifactIdentity(file.path))
    ?? privateArtifactReferences?.aliases.get(cleanLinkTarget(candidate));
  if ((file.private || isPrivateArtifact(file.artifact) || (sharedPrivateOwners?.length ?? 0) > 0) && includePrivate !== true) {
    warnings.push({
      code: "missing-artifact-file",
      message: sharedPrivateOwners?.length
        ? sharedArtifactPrivacyMessage(candidate, sharedPrivateOwners)
        : `Attachment held back: ${candidate} is excluded because its authoritative file fact is private.`,
      target: candidate,
    });
    return undefined;
  }

  const filePathReason = unsafeArtifactSourcePathReason(file.path);
  if (filePathReason) {
    warnings.push({
      code: "unsafe-artifact-path",
      message: `Artifact file path is not portable or vault-relative: ${file.path} (${filePathReason}).`,
      target: candidate,
    });
    return undefined;
  }

  if (isManagedExportPath(file.path) && !isShareableManagedExportFigure(file.path)) {
    warnings.push({
      code: "missing-artifact-file",
      message: `Managed export artifact is excluded from export closure: ${file.path}`,
      target: candidate,
    });
    return undefined;
  }

  const authoritativeScan = file.bytes == null
    ? undefined
    : inspectAuthoritativeArtifactBytes({
        path: file.path,
        name: artifact.name ?? file.artifact?.name,
        mimeType: artifact.mimeType ?? file.mimeType ?? file.artifact?.mimeType,
        bytes: file.bytes,
        revision: file.revision,
      }, /\.(?:ab1|abi)$/i.test(file.path));
  const contentSecurityReason = authoritativeScan && authoritativeScan.state !== "safe"
    ? authoritativeScan.reason ?? `authoritative artifact scan was ${authoritativeScan.state}`
    : authoritativeScan
      ? undefined
      : secretArtifactReason({
          path: file.path,
          name: artifact.name ?? file.artifact?.name,
          filename: artifact.filename ?? file.artifact?.filename,
          content: file.content,
          contentComplete: file.contentComplete,
        });
  if (contentSecurityReason) {
    warnings.push({
      code: "secret-artifact-blocked",
      message: `Secret-like artifact was blocked from export: ${candidate} (${contentSecurityReason}).`,
      target: candidate,
    });
    return undefined;
  }
  const isMarkdown = isNotebookExportMarkdownArtifact(file.path, file.mimeType ?? artifact.mimeType);
  if (isMarkdown) {
    const content = file.bytes != null ? decodeTextArtifact(file.bytes) : file.contentComplete ? file.content : undefined;
    const reason = content === undefined ? undefined : structuredMarkdownAttachmentReason(file.path, content);
    if (reason) {
      if (!filesLeftOut.some(entry => entry.path === file.path)) filesLeftOut.push({ path: file.path, reason });
      warnings.push({ code: "markdown-artifact-omitted", target: file.path, message: `Markdown attachment omitted: ${file.path}. ${reason}` });
      return undefined;
    }
  }
  let emittedBytes: ArrayBuffer | Uint8Array | undefined = authoritativeScan?.transferBytes ?? file.bytes;
  let sourceChecksum: string | undefined = normalizeStrongArtifactChecksum(file.sourceChecksum);
  if (file.sourceChecksum !== undefined && !sourceChecksum) {
    throw new Error(`Artifact source checksum is not a valid SHA-256 checksum: ${file.path}`);
  }
  if (includePrivate !== true) {
    if (isMarkdown) {
      const completeText = file.contentComplete && typeof file.content === "string";
      if (file.bytes == null && !completeText) {
        warnings.push({
          code: "markdown-artifact-omitted",
          message: `Markdown attachment omitted because its complete text was unavailable for safe sanitization: ${file.path}.`,
          target: file.path,
        });
        return undefined;
      }
      const sourceBytes = file.bytes ?? new TextEncoder().encode(file.content);
      try {
        const projection = projectPublicNotebookExportMarkdownArtifact({
          sourcePath: file.path,
          content: completeText ? file.content : undefined,
          bytes: sourceBytes,
          excludedPrivateReferences,
          privacyDecisions,
          privacyFieldPath: "artifact.content",
          resolveLinkpath,
        });
        emittedBytes = projection.bytes;
        if (projection.redacted) sourceChecksum = sha256HexFromBytes(sourceBytes);
      } catch {
        warnings.push({
          code: "markdown-artifact-omitted",
          message: `Markdown attachment omitted because it could not be sanitized safely: ${file.path}.`,
          target: file.path,
        });
        return undefined;
      }
    } else {
      try {
        const textArtifactContent = file.contentComplete && typeof file.content === "string"
          ? file.content
          : file.bytes != null && /\.(?:txt|json|jsonl|csv|tsv|ya?ml|xml|html?|log|seq|fasta?|gb|gbk|gbff|genbank)$/i.test(file.path)
            ? decodeTextArtifact(file.bytes)
            : undefined;
        if (textArtifactContent != null) {
          const recipientContent = stripPublicFragmentEvidence(textArtifactContent);
          const projectedContent = projectNotebookExportPrivacyText(
            recipientContent,
            file.path,
            "artifact.content",
            excludedPrivateReferences,
            privacyDecisions,
          );
          if (projectedContent !== textArtifactContent) {
            // Replacing sequence or feature text with a prose marker can make
            // a generated GenBank record invalid. Keep the reviewed note copy
            // and omit this derived file rather than publishing damaged DNA.
            if (projectedContent !== recipientContent && artifact.generatedFrom && /\.(?:gb|gbk|gbff|genbank)$/i.test(file.path)) {
              warnings.push({ code: "genbank-omitted-private-content", target: file.path,
                message: `GenBank skipped for ${artifact.generatedFrom.path}: part of the file was withheld in privacy review. The note is included.` });
              return undefined;
            }
            sourceChecksum = file.bytes == null
              ? sha256HexFromBytes(new TextEncoder().encode(textArtifactContent))
              : sha256HexFromBytes(file.bytes);
            emittedBytes = new TextEncoder().encode(projectedContent);
          }
        }
        assertPublicNotebookExportArtifact({
          sourcePath: file.path,
          content: textArtifactContent,
          bytes: emittedBytes,
          excludedPrivateReferences,
          deferPlainTextReview: deferPlainTextPrivacyReview || textArtifactContent != null,
          resolveLinkpath,
        });
      } catch (error) {
        if (
          error instanceof NotebookExportPrivacyError
          && error.code === "private-reference"
          && error.target
          && artifact.generatedFrom?.path
        ) {
          throw new NotebookExportPrivacyError(
            "private-reference",
            artifact.generatedFrom.path,
            `Generated GenBank file ${file.path} retains a reference to excluded private note or artifact ${error.target}. Choose Export without this link to remove it from both package copies.`,
            error.target,
          );
        }
        throw error;
      }
    }
  }

  const artifactChecksum = normalizeStrongArtifactChecksum(artifact.checksum);
  const fileChecksum = normalizeStrongArtifactChecksum(file.checksum);
  const nestedFileChecksum = normalizeStrongArtifactChecksum(file.artifact?.checksum);
  if (artifact.checksum !== undefined && !artifactChecksum) {
    throw new Error(`Artifact checksum is not a valid SHA-256 checksum: ${candidate}`);
  }
  if (file.checksum !== undefined && !fileChecksum) {
    throw new Error(`Artifact file checksum is not a valid SHA-256 checksum: ${file.path}`);
  }
  if (file.artifact?.checksum !== undefined && !nestedFileChecksum) {
    throw new Error(`Nested artifact checksum is not a valid SHA-256 checksum: ${file.path}`);
  }
  // A registered attachment can still name the original instrument digest.
  // Check that assertion against the captured source, while the file-fact
  // assertions continue to bind the sanitized bytes themselves.
  const declaredArtifactChecksum = file.sourceChecksum && /\.(?:ab1|abi)$/i.test(file.path)
    && artifactChecksum === normalizeStrongArtifactChecksum(file.sourceChecksum)
    ? fileChecksum : artifactChecksum;
  const suppliedChecksums = [declaredArtifactChecksum, fileChecksum, nestedFileChecksum].filter((value): value is string => Boolean(value));
  if (new Set(suppliedChecksums).size > 1) {
    throw new Error(`Conflicting checksums for artifact source path: ${candidate}`);
  }
  // Captured bytes are authoritative evidence. A caller-provided checksum is
  // an assertion about those bytes, never a replacement for their digest.
  // Reject inconsistent facts before a false attestation can reach the
  // manifest or RO-Crate metadata; when no assertion was supplied, derive the
  // checksum directly from the captured bytes.
  const authoritativeBytes = file.bytes ?? (file.contentComplete && typeof file.content === "string"
    ? new TextEncoder().encode(file.content)
    : undefined);
  const authoritativeChecksum = authoritativeBytes == null ? undefined : sha256HexFromBytes(authoritativeBytes);
  if (authoritativeChecksum && suppliedChecksums.some((value) => value !== authoritativeChecksum)) {
    throw new Error(`Artifact checksum does not match authoritative bytes: ${candidate}`);
  }
  const checksum = authoritativeChecksum ?? suppliedChecksums[0];
  if (!checksum) {
    warnings.push({
      code: "missing-checksum",
      message: `Artifact file is missing a checksum: ${candidate}`,
      target: candidate,
    });
  }

  return {
    artifact: normalizeResearchArtifact({
      ...file.artifact,
      ...artifact,
      path: normalizePath(candidate),
      checksum,
      sizeBytes: artifact.sizeBytes ?? file.sizeBytes ?? file.artifact?.sizeBytes,
      mimeType: artifact.mimeType ?? file.mimeType ?? file.artifact?.mimeType,
    }),
    sourcePath: file.path,
    checksum,
    sourceChecksum,
    revision: sourceChecksum ? `sha256:${sourceChecksum}` : file.revision,
    bytes: emittedBytes,
  };
}

/** Reject absolute/traversal sources before path-key normalization can erase
 * the evidence and accidentally resolve a machine-local path to a vault file. */
export function unsafeArtifactSourcePathReason(value: string | undefined): string | undefined {
  if (typeof value !== "string" || !value.trim()) return "empty path";
  return portableSourcePathReason(value);
}

/** IDs are stable identity, not a best-effort display alias.  Two distinct
 * manifest records that collapse to the same portable ID must fail the
 * export rather than being silently last-write-wins in downstream tools. */
export function assertPortableManifestIdentityCollisions(
  entries: readonly NotebookExportManifestEntry[],
): void {
  const seenIds = new Map<string, NotebookExportManifestEntry>();
  const seenPaths = new Map<string, NotebookExportManifestEntry>();
  for (const entry of entries) {
    // Package consumers may materialize on a case-insensitive filesystem;
    // use the same portable identity normalization for paths that we use for
    // stable IDs so `Results/A.csv` and `results/a.csv` cannot silently
    // overwrite one another downstream.
    const pathKey = portableIdentityKey(entry.manifestPath);
    const priorPath = seenPaths.get(pathKey);
    if (
      priorPath
      && priorPath.kind === entry.kind
      && (priorPath.sourcePath !== entry.sourcePath || priorPath.name !== entry.name || priorPath.id !== entry.id)
    ) {
      throw new Error(`Notebook export manifest portable path collision: ${entry.manifestPath}`);
    }
    seenPaths.set(pathKey, entry);
    if (!entry.id) continue;
    const idKey = portableIdentityKey(entry.id);
    const priorId = seenIds.get(idKey);
    if (priorId && priorId.id !== entry.id) {
      throw new Error(`Notebook export manifest portable ID collision: ${entry.id}`);
    }
    if (priorId && priorId.sourcePath !== entry.sourcePath) {
      throw new Error(`Notebook export manifest duplicate ID: ${entry.id}`);
    }
    seenIds.set(idKey, entry);
  }
}

/**
 * Stable object IDs are meaningful only after uniqueness has been proven.
 * Validate the complete candidate set before privacy filtering or traversal:
 * otherwise a private/public duplicate, or a duplicate reachable on a later
 * branch, could be silently hidden by path traversal and never reach the
 * manifest collision check.
 */
export function assertUniqueResearchObjectIds(
  notes: readonly NotebookExportNoteFact[],
): void {
  const byId = new Map<string, NotebookExportNoteFact>();
  for (const note of notes) {
    if (note.exists === false) continue;
    const id = note.object.id?.trim();
    if (!id) continue;
    const key = portableIdentityKey(id);
    const prior = byId.get(key);
    if (prior && normalizePath(prior.path) !== normalizePath(note.path)) {
      throw new NotebookExportDuplicateResearchObjectIdError(id, [prior.path, note.path]);
    }
    if (!prior) byId.set(key, note);
  }
}

/**
 * Generated package members are immutable evidence, not eligible research
 * sources for a later package.  Keep copied Markdown out of the export graph
 * at the pure planning boundary so direct operation/MCP callers cannot bypass
 * the modal's managed-subtree filter and later provenance writes.
 */
function assertNoManagedExportNoteSources(
  notes: readonly NotebookExportNoteFact[],
): void {
  const managed = notes.find((note) => isManagedExportPath(note.path));
  if (managed) {
    throw new Error(`Managed export note source cannot be included in another export: ${managed.path}`);
  }
}

function stripArtifacts(
  object: ResearchObject,
  privateReferences: readonly NotebookExportPrivateReference[] = [],
  sourcePath = "",
  privacyDecisions: readonly NotebookExportPrivacyDecision[] = [],
): ResearchObject {
  const generatedTextFields = new Set([
    "title", "name", "summary", "body", "description", "label", "relation", "narrative", "detail", "operationname", "source", "project", "sequence",
  ]);
  const redact = (value: unknown, field = "", fieldPath = "object", depth = 0): unknown => {
    if (depth > 32) return value;
    if (typeof value === "string") {
      return generatedTextFields.has(field.toLowerCase().replace(/[\s_-]+/g, ""))
        ? projectNotebookExportPrivacyText(value, sourcePath, fieldPath, privateReferences, privacyDecisions)
        : value;
    }
    if (Array.isArray(value)) return value.map((item, index) => redact(item, field, `${fieldPath}[${index}]`, depth + 1));
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, child]) => [key, redact(child, key, `${fieldPath}.${key}`, depth + 1)]));
  };
  return redact({ ...object, artifacts: [] }, "", "object", 0) as ResearchObject;
}

function collectPlainTextOccurrences(
  includedNotes: readonly NotebookExportNoteFact[],
  artifacts: readonly ResearchArtifact[],
  privateReferences: readonly NotebookExportPrivateReference[],
  publicNoteProjections: ReadonlyMap<string, PublicNotebookExportProjection>,
  files: readonly NotebookExportFileFact[] = [],
): NotebookExportPlainTextOccurrence[] {
  const occurrences: NotebookExportPlainTextOccurrence[] = [];
  for (const note of includedNotes) occurrences.push(...collectNotePlainTextOccurrences(note, privateReferences, publicNoteProjections));
  const filesByPath = indexFiles(files);
  for (const artifact of artifacts) occurrences.push(...collectArtifactPlainTextOccurrences(artifact, privateReferences, filesByPath));
  return dedupePlainTextOccurrences(occurrences);
}

function collectNotePlainTextOccurrences(
  note: NotebookExportNoteFact,
  privateReferences: readonly NotebookExportPrivateReference[],
  publicNoteProjections: ReadonlyMap<string, PublicNotebookExportProjection>,
): NotebookExportPlainTextOccurrence[] {
  const occurrences: NotebookExportPlainTextOccurrence[] = [];
  const generatedReport = note.notebookKind === "operation-report" || note.operationReport != null;
  if (typeof note.content === "string") {
    const projection = generatedReport ? publicNoteProjections.get(noteIdentity(note)) : undefined;
    if (projection?.reviewOccurrences) occurrences.push(...projection.reviewOccurrences);
    else occurrences.push(...findNotebookExportPlainTextOccurrences(
      stripMarkdownComments(stripCloningProvenanceBlocks(note.content)),
      note.path,
      privateReferences,
      "note-text",
      generatedReport,
      "content",
    ));
  }
  const structuredText: Array<[string, unknown]> = [
    ["object.title", note.object.title],
    ["object.summary", note.object.summary],
    ["object.body", note.object.body],
    ["object.source", note.object.source],
    ["object.project", note.object.project],
    ...(note.object.links ?? []).flatMap((link, index) => [
      [`object.links[${index}].relation`, link.relation] as [string, unknown],
      [`object.links[${index}].label`, link.label] as [string, unknown],
    ]),
    ...exportMetadataStrings(note.object.exportMetadata, "object.exportMetadata"),
  ];
  for (const [fieldPath, text] of structuredText) {
    if (typeof text !== "string" || (typeof note.content === "string" && note.content.includes(text))) continue;
    occurrences.push(...findNotebookExportPlainTextOccurrences(text, note.path, privateReferences, "note-text", false, fieldPath));
  }
  occurrences.push(...findNotebookExportPlainTextOccurrences(neutralNotebookExportNotePath(note.path, note), note.path, privateReferences, "file-name", false, "note.fileName"));
  return occurrences;
}

function exportMetadataStrings(value: unknown, fieldPath: string): Array<[string, unknown]> {
  if (typeof value === "string") return [[fieldPath, value]];
  if (Array.isArray(value)) return value.flatMap((item, index) => exportMetadataStrings(item, `${fieldPath}[${index}]`));
  if (!value || typeof value !== "object") return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => exportMetadataStrings(child, `${fieldPath}.${key}`));
}

function decodeTextArtifact(bytes: ArrayBuffer | Uint8Array): string | undefined {
  try {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(view);
  } catch {
    return undefined;
  }
}

function collectArtifactPlainTextOccurrences(
  artifact: ResearchArtifact,
  privateReferences: readonly NotebookExportPrivateReference[],
  filesByPath: Map<string, NotebookExportFileFact>,
): NotebookExportPlainTextOccurrence[] {
  const occurrences: NotebookExportPlainTextOccurrence[] = [];
  const sourcePath = artifact.path ?? artifact.filename ?? artifact.name ?? "attachment";
  const filenames = [artifact.filename, artifact.path].filter((value): value is string => Boolean(value));
  if (filenames.length === 0 && artifact.name) filenames.push(artifact.name);
  for (const filename of new Set(filenames)) {
    occurrences.push(...findNotebookExportPlainTextOccurrences(filename, sourcePath, privateReferences, "file-name", false, "artifact.fileName"));
  }
  for (const [fieldPath, text] of [["artifact.name", artifact.name], ["artifact.description", artifact.description]] as const) {
    if (typeof text !== "string" || filenames.some((filename) => filename.includes(text))) continue;
    occurrences.push(...findNotebookExportPlainTextOccurrences(text, sourcePath, privateReferences, "note-text", false, fieldPath));
  }
  const file = filesByPath.get(pathKey(sourcePath));
  const content = file?.contentComplete && typeof file.content === "string"
    ? file.content
    : file?.bytes != null && /\.(?:md|markdown|txt|json|jsonl|csv|tsv|ya?ml|xml|html?|log|seq|fasta?|gb|gbk|gbff|genbank)$/i.test(sourcePath)
      ? decodeTextArtifact(file.bytes)
      : undefined;
  if (content != null) occurrences.push(...findNotebookExportPlainTextOccurrences(content, sourcePath, privateReferences, "note-text", false, "artifact.content"));
  return occurrences;
}

function collectArtifactPlainTextOccurrencesForResolved(
  artifacts: readonly ResolvedArtifact[],
  privateReferences: readonly NotebookExportPrivateReference[],
  files: readonly NotebookExportFileFact[],
): NotebookExportPlainTextOccurrence[] {
  const filesByPath = indexFiles(files);
  return dedupePlainTextOccurrences(artifacts.flatMap(({ artifact }) => (
    collectArtifactPlainTextOccurrences(artifact, privateReferences, filesByPath)
  )));
}

function dedupePlainTextOccurrences(
  occurrences: readonly NotebookExportPlainTextOccurrence[],
): NotebookExportPlainTextOccurrence[] {
  const seen = new Set<string>();
  return occurrences.filter((occurrence) => {
    const key = `${occurrence.sourcePath}\0${occurrence.fieldPath ?? ""}\0${occurrence.line}\0${occurrence.startColumn ?? ""}\0${occurrence.matchedText.toLocaleLowerCase("en-US")}\0${occurrence.kind}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function digestEndsWarning(path: string): NotebookExportPlanWarning {
  return { code: "digest-ends-withheld", target: path,
    message: `Saved digest ends in ${path} are withheld; include a public source with unchanged fragment bases and evidence to resume ligation.` };
}

/** Share and the agent route say the same line for primers they left out. */
export function primersWithheldWarnings(projection: PublicNotebookExportProjection | undefined, path: string): NotebookExportPlanWarning[] {
  const { onPrivate, onBases, onSharedTitle, sharedPaths = [] } = projection?.primersWithheld ?? { onPrivate: 0, onBases: 0, onSharedTitle: 0 };
  const names = [...new Set(sharedPaths)], one = sharedPaths.length === 1, many = names.length > 1;
  return [
    ...onPrivate ? [{ code: "primer-template-withheld" as const, target: path, message: privatePrimersLeftOut(onPrivate) }] : [],
    ...onBases ? [{ code: "primer-template-withheld" as const, target: path, message: privatePrimersLeftOut(onBases, "private-bases") }] : [],
    ...onSharedTitle ? [{ code: "primer-template-withheld" as const, target: path, message: privatePrimersLeftOut(onSharedTitle, "shared-title") }] : [],
    ...names.length ? [{ code: "primer-template-withheld" as const, target: path, message: `Left out: ${sharedPaths.length} primer template path${one ? "" : "s"} (${many ? "private notes are" : "a private note is"} also named ${names.join(" and ")}; rename ${many ? "them" : "it"} to share).` }] : [],
  ];
}

/** The warning line for caller records a note's copy never listed and
 * the rows it lists. */
function recordsWithheldWarnings(left: ReadonlyMap<string, number>, path: string, projection?: PublicNotebookExportProjection): NotebookExportPlanWarning[] {
  const count = (left.get(path) ?? 0) + (projection?.primersWithheld?.onDna ?? 0);
  return count ? [{ code: "primer-template-withheld", target: path, message: privatePrimersLeftOut(count, "private-dna") }] : [];
}

/** The DNA of the public notes a package ships, read once, on
 * first use. A note that withholds a private note's bases ships none of it. */
export function shippedPublicDna(notes: readonly NotebookExportNoteFact[], references: readonly NotebookExportPrivateReference[]): () => readonly string[] {
  let dna: string[] | undefined;
  return () => dna ??= notes.filter(note => !isPrivateNoteFact(note) && !references.some(reference => reference.withheldFrom?.includes(note.path)))
    .flatMap(note => notebookExportNoteDna(note.content ?? ""));
}

/** The primer rule for a note's primer records too, the caller's included:
 * the RO-Crate never carries a primer that the note's copy leaves out. */
function withoutPrivatePrimerRecords(
  note: NotebookExportNoteFact,
  references: readonly NotebookExportPrivateReference[],
  resolveLinkpath: NotebookExportLinkpathResolver | undefined,
  shipped: () => readonly string[],
  left: Map<string, number>,
): ResearchObject {
  const records = note.object.exportMetadata?.primerRecords;
  if (!records?.length || !references.length) return note.object;
  const bases = (value: unknown) => typeof value === "string" ? value.toUpperCase().replace(/[^ACGTU]/g, "").replace(/U/g, "T") : "";
  const rows = note.content && /template(?:Path|Name)|note:/.test(note.content) ? parseSourceFrontmatter(note.content).frontmatter?.primers : undefined;
  // On either strand: a caller's record can carry a withheld primer reversed.
  const withheld = new Set((Array.isArray(rows) ? rows : []).flatMap(row => row && typeof row === "object"
    && primerDesignedOnPrivateNote(row, note.path, references, resolveLinkpath) ? [bases((row as { sequence?: unknown }).sequence)] : []).flatMap(dna => [dna, reverseComplement(dna)]));
  // A record the note's copy lists (a library row, or a primer note's own
  // primer) ships with it.
  let listed: Set<string> | undefined;
  const isRow = (dna: string) => (listed ??= new Set((() => {
    const frontmatter = note.content ? parseSourceFrontmatter(note.content).frontmatter : undefined;
    const primers = frontmatter?.primers;
    const all: unknown[] = Array.isArray(primers) ? primers : [frontmatter];
    return all.flatMap(row => row && typeof row === "object" ? [bases((row as { sequence?: unknown }).sequence)] : []).filter(row => !withheld.has(row)).flatMap(row => [row, reverseComplement(row)]);
  })())).has(dna);
  let dropped = 0;
  const kept = records.filter(record => {
    if (withheld.has(bases(record.sequence)) || primerDesignedOnPrivateNote(record, note.path, references, resolveLinkpath)) return false;
    // With or without a template; a row the copy lists leaves
    // with the copy's line.
    if (!primerHoldsWithheldPrivateDna(record.sequence, references, shipped)) return true;
    if (!isRow(bases(record.sequence))) dropped++;
    return false;
  });
  if (dropped) left.set(note.path, dropped);
  return kept.length === records.length ? note.object : { ...note.object, exportMetadata: { ...note.object.exportMetadata!, primerRecords: kept } };
}

function archiveReviewWarning(path: string): NotebookExportPlanWarning {
  return { code: "genbank-archive-needs-review", target: path,
    message: `Original GenBank archive in ${path} needs review; the public copy withholds the archive line and the rest of the note.` };
}

function projectPublicNoteCopies(
  includedNotes: readonly NotebookExportNoteFact[],
  resolver: ExportNoteResolver,
  includePrivate: boolean | undefined,
  excludedPrivateReferences: readonly NotebookExportPrivateReference[],
  resolveLinkpath?: NotebookExportLinkpathResolver,
  noteIsPrivate: (note: NotebookExportNoteFact) => boolean = isPrivateNoteFact,
  privacyDecisions: readonly NotebookExportPrivacyDecision[] = [],
  shipped?: () => readonly string[],
): Map<string, PublicNotebookExportProjection> {
  const projections = new Map<string, PublicNotebookExportProjection>();
  if (includePrivate === true) {
    for (const note of includedNotes) projections.set(noteIdentity(note), projectNotebookExportCredentialUrls({ sourcePath: note.path, content: note.content, bytes: note.bytes }));
    return projections;
  }
  const moves = notebookExportMoves(includedNotes, excludedPrivateReferences, privacyDecisions, resolver.byPath.values());
  for (const note of includedNotes) {
    projections.set(noteIdentity(note), projectPublicNoteCopy(
      note,
      resolver,
      excludedPrivateReferences,
      resolveLinkpath,
      noteIsPrivate,
      privacyDecisions,
      includedNotes,
      moves,
      shipped,
    ));
  }
  return projections;
}

function projectPublicNoteCopy(
  note: NotebookExportNoteFact,
  resolver: ExportNoteResolver,
  excludedPrivateReferences: readonly NotebookExportPrivateReference[],
  resolveLinkpath: NotebookExportLinkpathResolver | undefined,
  noteIsPrivate: (note: NotebookExportNoteFact) => boolean,
  privacyDecisions: readonly NotebookExportPrivacyDecision[],
  includedNotes: readonly NotebookExportNoteFact[],
  moves?: NotebookExportMoves,
  shippedDna?: () => readonly string[],
): PublicNotebookExportProjection {
  const blockedReferenceTargets = (note.object.links ?? []).flatMap((link) => {
    const resolved = resolveExportLinkReference(resolver, link.target, note.path);
    return resolved.state === "resolved" && noteIsPrivate(resolved.note) ? [link.target] : [];
  });
  // A link to a shipped copy under another name points at that copy.
  const content = (moves?.moved.size || moves?.ids?.size || moves?.leftOut?.size) && note.content !== undefined ? neutralNotebookExportLinks(note.content, moves, linkpath => {
    const resolved = resolveExportLinkReference(resolver, linkpath, note.path);
    return resolved.state === "resolved" ? resolved.note.path : undefined;
  }) : note.content;
  const projection = projectPublicNotebookExportNote({
    sourcePath: note.path,
    content,
    bytes: content === note.content ? note.bytes : new TextEncoder().encode(content),
    resolvePublicDigestSourcePath: (target, sourcePath) => {
      const resolved = resolveExportLinkReference(resolver, target, sourcePath);
      return resolved.state === "resolved" && !noteIsPrivate(resolved.note)
        && includedNotes.includes(resolved.note) ? resolved.note.path : null;
    },
    blockedReferenceTargets,
    referenceTexts: [note.object.summary ?? "", note.object.body ?? ""],
    structuredReferences: [{
      source: note.object.source,
      project: note.object.project,
      links: note.object.links,
      metadata: note.object.metadata,
      exportMetadata: note.object.exportMetadata,
    }],
    excludedPrivateReferences,
    privacyDecisions,
    resolveLinkpath,
    shippedDna,
    commentFreeReview: true,
    generatedText: note.notebookKind === "operation-report" || note.operationReport != null,
    ...(note.frontmatterRevision && content === note.content ? {
      frontmatterSnapshot: {
        revision: note.frontmatterRevision,
        present: note.frontmatterPresent === true,
        frontmatter: note.frontmatter ?? null,
      },
    } : {}),
  });
  return content === note.content ? projection : { ...projection, redacted: true };
}

interface PlanningSliceOptions {
  sliceBudgetMs: number;
  yieldToMainThread: () => Promise<void>;
  onTaskDuration?: (durationMs: number, phase?: string) => void;
}

async function projectPublicNoteCopiesInSlices(
  includedNotes: readonly NotebookExportNoteFact[],
  resolver: ExportNoteResolver,
  includePrivate: boolean | undefined,
  excludedPrivateReferences: readonly NotebookExportPrivateReference[],
  resolveLinkpath: NotebookExportLinkpathResolver | undefined,
  noteIsPrivate: (note: NotebookExportNoteFact) => boolean,
  privacyDecisions: readonly NotebookExportPrivacyDecision[],
  options: PlanningSliceOptions,
  shipped?: () => readonly string[],
): Promise<Map<string, PublicNotebookExportProjection>> {
  const projections = new Map<string, PublicNotebookExportProjection>();
  if (includePrivate === true) {
    await forEachNotebookPlanItem(includedNotes, options, (note) => {
      projections.set(noteIdentity(note), projectNotebookExportCredentialUrls({ sourcePath: note.path, content: note.content, bytes: note.bytes }));
    });
    return projections;
  }
  const moves = notebookExportMoves(includedNotes, excludedPrivateReferences, privacyDecisions, resolver.byPath.values());
  await forEachNotebookPlanItem(includedNotes, options, (note) => {
    projections.set(noteIdentity(note), projectPublicNoteCopy(
      note,
      resolver,
      excludedPrivateReferences,
      resolveLinkpath,
      noteIsPrivate,
      privacyDecisions,
      includedNotes,
      moves,
      shipped,
    ));
  }, "public-note-projection");
  return projections;
}

async function collectPlainTextOccurrencesInSlices(
  includedNotes: readonly NotebookExportNoteFact[],
  artifacts: readonly ResearchArtifact[],
  privateReferences: readonly NotebookExportPrivateReference[],
  publicNoteProjections: ReadonlyMap<string, PublicNotebookExportProjection>,
  files: readonly NotebookExportFileFact[],
  options: PlanningSliceOptions,
  precomputedArtifactOccurrences?: readonly NotebookExportPlainTextOccurrence[],
): Promise<NotebookExportPlainTextOccurrence[]> {
  const occurrences: NotebookExportPlainTextOccurrence[] = [];
  await forEachNotebookPlanItem(includedNotes, options, (note) => {
    occurrences.push(...collectNotePlainTextOccurrences(note, privateReferences, publicNoteProjections));
  }, "plain-text-review");
  if (precomputedArtifactOccurrences) {
    occurrences.push(...precomputedArtifactOccurrences);
  } else {
    const filesByPath = indexFiles(files);
    await forEachNotebookPlanItem(artifacts, options, (artifact) => {
      occurrences.push(...collectArtifactPlainTextOccurrences(artifact, privateReferences, filesByPath));
    }, "plain-text-review");
  }
  return dedupePlainTextOccurrences(occurrences);
}

async function forEachNotebookPlanItem<T>(
  items: readonly T[],
  options: PlanningSliceOptions,
  visit: (item: T) => void,
  phase = "note-planning-slice",
): Promise<void> {
  let sliceStart = planningNow();
  for (let index = 0; index < items.length; index += 1) {
    visit(items[index]);
    const duration = planningNow() - sliceStart;
    if (duration < options.sliceBudgetMs || index + 1 === items.length) continue;
    options.onTaskDuration?.(duration, phase);
    await options.yieldToMainThread();
    sliceStart = planningNow();
  }
  const tailDuration = planningNow() - sliceStart;
  if (tailDuration > 0) options.onTaskDuration?.(tailDuration, phase);
}

async function mapNotebookPlanItemsInSlices<T, U>(
  items: readonly T[],
  options: PlanningSliceOptions,
  map: (item: T) => U,
  phase: string,
): Promise<U[]> {
  const output: U[] = [];
  await forEachNotebookPlanItem(items, options, (item) => output.push(map(item)), phase);
  return output;
}

function planningNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function yieldNotebookExportPlanning(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function capturedNoteSourceChecksum(note: NotebookExportNoteFact): string | undefined {
  if (note.publicCopySourceChecksum) return note.publicCopySourceChecksum;
  if (note.checksum) return note.checksum;
  if (note.revision?.startsWith("sha256:")) return note.revision.slice("sha256:".length);
  if (note.bytes != null) return sha256HexFromBytes(note.bytes);
  if (typeof note.content === "string") return sha256HexFromBytes(new TextEncoder().encode(note.content));
  return undefined;
}

function noteManifestKind(note: NotebookExportNoteFact): "research-object" | "operation-report" {
  return note.notebookKind === "operation-report" || note.operationReport != null
    ? "operation-report"
    : "research-object";
}

/** As in Share and the agent route: a private copy that kept a public note's
 * ID does not make that ID private. */
function releaseSharedIds(references: NotebookExportPrivateReference[], notes: readonly NotebookExportNoteFact[]): NotebookExportPrivateReference[] {
  const ids = new Set(notes.flatMap((note) => !isPrivateNoteFact(note) && note.object.id ? [note.object.id] : []));
  return references.map((reference) => {
    if (!reference.id || !ids.has(reference.id)) return reference;
    const released = { ...reference };
    releaseSharedNotebookExportId(released, ids);
    return released;
  });
}

/** A private note with a sequence, whose bases a linked note withholds. */
const SEQUENCE_TEXT = /^[ \t]*sequence:|^ORIGIN/m;

/** A note's path and the paths of files made from it, such as its GenBank copy. */
function omittedSequencePaths(notes: readonly NotebookExportNoteFact[]): (path: string) => string[] {
  let byPath: Map<string, NotebookExportNoteFact[]> | undefined;
  return (path) => {
    if (!byPath) {
      byPath = new Map();
      for (const note of notes) {
        const list = byPath.get(exportPathKey(note.path));
        if (list) list.push(note); else byPath.set(exportPathKey(note.path), [note]);
      }
    }
    return [path, ...(byPath.get(exportPathKey(path)) ?? []).flatMap(noteArtifacts)
      .flatMap((artifact) => artifact.generatedFrom ? [artifact.path, artifact.filename].filter((value): value is string => !!value) : [])];
  };
}

/**
 * Resolve the full artifact list a note contributes to the export graph.
 *
 * This intentionally merges BOTH `note.object.artifacts` and the
 * operation-report's `note.operationReport.artifacts` (the latter mapped into
 * `ResearchArtifact` shape). Any consumer that needs to know which artifact
 * files a note references — e.g. the export modal's pre-scan filter that
 * decides which vault files to hash into `NotebookExportFileFact`s — MUST use
 * this single source of truth. Collecting from `object.artifacts` alone
 * silently drops artifacts referenced only via the operation
 * report, producing a `missing-artifact-file` warning and data loss in the
 * published package.
 */
export function noteArtifacts(note: NotebookExportNoteFact): ResearchArtifact[] {
  return [
    ...(note.object.artifacts ?? []),
    ...(note.operationReport?.artifacts ?? []).map((artifact) => operationArtifactToResearchArtifact(artifact, note)),
  ].map((artifact) => Object.fromEntries(Object.entries(artifact).map(([key, value]) => [
    key, typeof value === "string" ? redactCredentialUrls(value) : value,
  ])) as unknown as ResearchArtifact);
}

function operationArtifactToResearchArtifact(
  artifact: NotebookExportOperationArtifactFact,
  note: NotebookExportNoteFact,
): ResearchArtifact {
  // Preserve the raw spelling through the security boundary. Normalizing an
  // absolute path first would erase its leading slash and could make a
  // machine-local claim resolve to an unrelated vault-relative file.
  const path = (artifact.path ?? artifact.href ?? artifact.name ?? artifact.label ?? "").trim();
  const name = artifact.name ?? artifact.label ?? (path ? basenameWithoutExt(path) : "Operation artifact");
  const mimeType = artifact.mimeType ?? artifact.mime;
  return {
    name,
    path: path || undefined,
    filename: path ? basename(path) : undefined,
    kind: operationArtifactKind(artifact.kind, path),
    mimeType,
    checksum: artifact.checksum ?? normalizeSha256(artifact.sha256),
    description: artifact.description ?? operationArtifactDescription(artifact, note),
    sensitivity: artifact.sensitivity,
    private: artifact.private,
  };
}

function operationArtifactKind(kind: string | undefined, path: string): ResearchArtifact["kind"] {
  const clean = kind?.trim();
  if (clean) return clean as ResearchArtifact["kind"];
  const ext = extension(path);
  if (ext === ".canvas") return "data";
  if (ext === ".nwk" || ext === ".newick" || ext === ".tree") return "tree";
  if (ext === ".aln" || ext === ".sto" || ext === ".stockholm") return "alignment";
  if (ext === ".fa" || ext === ".fas" || ext === ".fasta" || ext === ".fna") return "fasta";
  if (ext === ".gb" || ext === ".gbk" || ext === ".gbff") return "genbank";
  if (ext === ".ab1" || ext === ".abi") return "sequencing-trace";
  if (ext === ".csv" || ext === ".tsv") return "table";
  if (ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".svg") return "image";
  return "data";
}

function operationArtifactDescription(
  artifact: NotebookExportOperationArtifactFact,
  note: NotebookExportNoteFact,
): string | undefined {
  const parts = [
    artifact.role ? `role=${artifact.role}` : "",
    artifact.source ? `source=${artifact.source}` : "",
    note.operationReport?.operationName ? `operation=${note.operationReport.operationName}` : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join("; ") : undefined;
}

function uniqueArtifacts(resolved: ResolvedArtifact[]): ResearchArtifact[] {
  const byPath = new Map<string, ResearchArtifact>();
  for (const item of resolved) {
    const sourcePath = normalizePath(item.artifact.path ?? item.sourcePath);
    const key = sourceArtifactIdentity(sourcePath);
    const prior = byPath.get(key);
    if (prior) {
      if (!sameArtifactSourceMetadata(prior, item.artifact)) {
        throw new Error(`Conflicting duplicate artifact metadata for source path: ${sourcePath}`);
      }
      // Privacy is edge-derived and may legitimately differ between two
      // references to one shared source. Keep the most restrictive edge when
      // coalescing the manifest record instead of treating public/private as
      // an impossible metadata conflict.
      if (isPrivateArtifact(item.artifact) && !isPrivateArtifact(prior)) {
        byPath.set(key, {
          ...prior,
          sensitivity: item.artifact.sensitivity ?? "private",
          private: true,
        });
      }
      // Exact duplicate references are intentionally coalesced. Keep the
      // first deterministic record rather than allowing a later note to
      // replace it silently.
      continue;
    }
    byPath.set(key, item.artifact);
  }
  return [...byPath.values()].sort((a, b) => codeUnitOrder(normalizePath(a.path ?? a.filename ?? a.name), normalizePath(b.path ?? b.filename ?? b.name)));
}

/**
 * Source checksums are part of the artifact identity. Accept the canonical
 * optional `sha256:` prefix, but never let an arbitrary token pass through to
 * a manifest where it could be mistaken for an attestation.
 */
function normalizeStrongArtifactChecksum(value: string | undefined): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const clean = value.trim().replace(/^sha-?256[:=]\s*/i, "").toLowerCase();
  return /^[a-f0-9]{64}$/.test(clean) ? clean : undefined;
}

function assertStrongArtifactChecksums(
  notes: readonly NotebookExportNoteFact[],
  files: readonly NotebookExportFileFact[],
): void {
  for (const file of files) {
    if (file.checksum !== undefined && !normalizeStrongArtifactChecksum(file.checksum)) {
      throw new Error(`Artifact file checksum is not a valid SHA-256 checksum: ${file.path}`);
    }
    if (file.artifact?.checksum !== undefined && !normalizeStrongArtifactChecksum(file.artifact.checksum)) {
      throw new Error(`Artifact checksum is not a valid SHA-256 checksum: ${file.path}`);
    }
  }
  for (const note of notes) {
    for (const artifact of noteArtifacts(note)) {
      if (artifact.checksum !== undefined && !normalizeStrongArtifactChecksum(artifact.checksum)) {
        throw new Error(`Artifact checksum is not a valid SHA-256 checksum: ${artifact.path ?? artifact.filename ?? artifact.name}`);
      }
    }
  }
}

function assertConflictingDuplicateFileFacts(files: readonly NotebookExportFileFact[]): void {
  const byPath = new Map<string, NotebookExportFileFact>();
  for (const file of files) {
    const sourcePath = normalizePath(file.path);
    if (!sourcePath) continue;
    const key = sourceArtifactIdentity(sourcePath);
    const prior = byPath.get(key);
    if (prior && !sameFileSourceMetadata(prior, file)) {
      throw new Error(`Conflicting duplicate artifact file metadata for source path: ${sourcePath}`);
    }
    if (!prior) byPath.set(key, file);
  }
}

function sourceArtifactIdentity(value: string): string {
  return normalizePath(value).normalize("NFC").toLocaleLowerCase("en-US");
}

function sameArtifactSourceMetadata(left: ResearchArtifact, right: ResearchArtifact): boolean {
  const pairs: ReadonlyArray<readonly [unknown, unknown]> = [
    [left.id, right.id],
    [left.name, right.name],
    [left.filename, right.filename],
    [normalizePath(left.path ?? ""), normalizePath(right.path ?? "")],
    [left.kind, right.kind],
    [left.mimeType, right.mimeType],
    [left.sizeBytes, right.sizeBytes],
    [normalizeStrongArtifactChecksum(left.checksum), normalizeStrongArtifactChecksum(right.checksum)],
    [left.description, right.description],
    [left.identifiers, right.identifiers],
    [left.scanEvidence, right.scanEvidence],
  ];
  // A reference assembled from an operation report may carry derived
  // filename/kind/description fields that are absent from the same explicit
  // object.artifacts reference. Missing metadata is therefore compatible;
  // two supplied, unequal values remain a hard conflict.
  return pairs.every(([a, b]) => a === undefined || b === undefined || stableMetadataValue(a) === stableMetadataValue(b));
}

function sameFileSourceMetadata(left: NotebookExportFileFact, right: NotebookExportFileFact): boolean {
  const leftBytes = left.bytes == null ? undefined : sha256HexFromBytes(left.bytes);
  const rightBytes = right.bytes == null ? undefined : sha256HexFromBytes(right.bytes);
  const pairs: ReadonlyArray<readonly [unknown, unknown]> = [
    [left.exists, right.exists],
    [left.private, right.private],
    [normalizeStrongArtifactChecksum(left.checksum), normalizeStrongArtifactChecksum(right.checksum)],
    [left.sizeBytes, right.sizeBytes],
    [left.mimeType, right.mimeType],
    [left.revision, right.revision],
    [left.artifact, right.artifact],
    [leftBytes, rightBytes],
    [left.content, right.content],
    [left.contentComplete, right.contentComplete],
  ];
  return pairs.every(([a, b]) => a === undefined || b === undefined || stableMetadataValue(a) === stableMetadataValue(b));
}

function stableMetadataValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableMetadataValue).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stableMetadataValue(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? String(value);
}

interface ExportNoteResolver {
  resolveLinkpath: NotebookExportLinkpathResolver;
  byPath: Map<string, NotebookExportNoteFact>;
  byId: Map<string, NotebookExportNoteFact[]>;
  byAlias: Map<string, NotebookExportNoteFact[]>;
}

type ExportNoteResolution =
  | { state: "resolved"; note: NotebookExportNoteFact; via: "path" | "id" | "alias" }
  | { state: "ambiguous-id" | "ambiguous-alias"; notes: NotebookExportNoteFact[] }
  | { state: "missing"; notes: [] };

function buildExportNoteResolver(notes: readonly NotebookExportNoteFact[], liveResolver?: NotebookExportLinkpathResolver, publicOnly = false): ExportNoteResolver {
  const resolver: ExportNoteResolver = {
    resolveLinkpath: createNotebookExportLinkpathResolver(notes.filter(note => note.exists !== false).map(note => note.path), liveResolver),
    byPath: new Map<string, NotebookExportNoteFact>(),
    byId: new Map<string, NotebookExportNoteFact[]>(),
    byAlias: new Map<string, NotebookExportNoteFact[]>(),
  };
  for (const note of notes) {
    resolver.byPath.set(notePathReferenceKey(note.path), note);
    addNoteResolverBucket(resolver.byId, note.object.id, note, researchIdReferenceKey);
    addNoteResolverBucket(resolver.byAlias, basenameWithoutExt(note.path), note);
    addNoteResolverBucket(resolver.byAlias, note.object.title, note);
    addNoteResolverBucket(resolver.byAlias, note.object.citekey, note);
  }
  // A private copy that kept a shared note's ID or name is never packaged,
  // so in a public package the ID or name means the shared note.
  if (publicOnly) for (const index of [resolver.byId, resolver.byAlias]) for (const [key, bucket] of index) {
    const shared = bucket.filter((note) => !isPrivateNoteFact(note));
    if (bucket.length > 1 && shared.length === 1) index.set(key, shared);
  }
  return resolver;
}

function addNoteResolverBucket(
  index: Map<string, NotebookExportNoteFact[]>,
  value: string | undefined,
  note: NotebookExportNoteFact,
  keyOf: (value: string | undefined) => string = noteReferenceKey,
): void {
  const key = keyOf(value);
  if (!key) return;
  const bucket = index.get(key) ?? [];
  if (!bucket.includes(note)) bucket.push(note);
  index.set(key, bucket);
}

function resolveExportNoteReference(resolver: ExportNoteResolver, target: string | undefined): ExportNoteResolution {
  const path = resolver.byPath.get(notePathReferenceKey(target));
  if (path) return { state: "resolved", note: path, via: "path" };
  const key = noteReferenceKey(target);
  if (!key) return { state: "missing", notes: [] };
  const ids = resolver.byId.get(researchIdReferenceKey(target)) ?? [];
  if (ids.length === 1) return { state: "resolved", note: ids[0], via: "id" };
  if (ids.length > 1) return { state: "ambiguous-id", notes: ids };
  const aliases = resolver.byAlias.get(key) ?? [];
  if (aliases.length === 1) return { state: "resolved", note: aliases[0], via: "alias" };
  if (aliases.length > 1) return { state: "ambiguous-alias", notes: aliases };
  return { state: "missing", notes: [] };
}

/**
 * Resolve an outbound link. A link to a heading or block (`Note#Heading`)
 * points at its note, so the note part is tried when the full target names
 * no research object.
 */
function resolveExportLinkReference(resolver: ExportNoteResolver, target: string | undefined, sourcePath: string): ExportNoteResolution {
  const linkpath = notebookExportLinkpath(target ?? "");
  if (!linkpath) return { state: "missing", notes: [] };
  const resolvedPath = resolver.resolveLinkpath(linkpath, sourcePath);
  if (resolvedPath) {
    const note = resolver.byPath.get(notePathReferenceKey(resolvedPath));
    // The live cache can resolve a note outside the export's eligible scope.
    // Never replace that destination with another note sharing its basename.
    return note ? { state: "resolved", note, via: "path" } : { state: "missing", notes: [] };
  }
  return resolveExportNoteReference(resolver, linkpath);
}

function notePathResolver(resolver: ExportNoteResolver, sourcePath: string): (value: string) => string | undefined {
  return (value) => {
    const resolved = resolveExportLinkReference(resolver, value, sourcePath);
    return resolved.state === "resolved" ? noteIdentity(resolved.note) : undefined;
  };
}

/**
 * Existing note paths need links so Obsidian can update them after a move.
 * Warn only for a plain path written in frontmatter: a body wikilink is
 * already a link, and so is a `[[…]]` value. A snapshot without parsed
 * frontmatter cannot say where a target was written, so it warns as before.
 * `resolvePath` maps a written value to a note path, so `Protocols/X` and
 * `../Protocols/X.md` count as the same note.
 */
function plainLinkWarning(
  link: { target: string; relation: string },
  via: "path" | "id" | "alias",
  note?: NotebookExportNoteFact,
  resolvePath?: (value: string) => string | undefined,
): NotebookExportPlanWarning | null {
  if (via !== "path" || link.target.trim().startsWith("[[") || /^[a-z][a-z\d+.-]*:/i.test(link.target)) return null;
  // A bare title is a label, not a path a move would break (as in GBrain).
  if (!isPlainNotePath(link.target)) return null;
  const written = writtenPlainReference(note, link.target, resolvePath);
  if (written === null) return null;
  const advice = isAliasedNoteValue(note, written?.value ?? link.target) || isAliasedNoteValue(note, link.target) ? NOTE_REFERENCE_ADVICE.aliased
    : written && !MIGRATED_FRONTMATTER_KEYS.has(written.field) ? NOTE_REFERENCE_ADVICE.skippedKey
    : NOTE_REFERENCE_ADVICE.migrate;
  return {
    code: "plain-note-path",
    message: `Plain path in ${written?.field ?? linkWarningField(link.relation)}: ${link.target}. ${advice}`,
    target: link.target,
  };
}

/** Several links can name the same plain path; say each warning once. */
export function uniqueNotebookExportWarnings(warnings: readonly NotebookExportPlanWarning[]): NotebookExportPlanWarning[] {
  const seen = new Set<string>();
  return warnings.filter(({ code, message }) => !seen.has(code + message) && !!seen.add(code + message));
}

/** The keys "Update note references to links" rewrites. */
const MIGRATED_FRONTMATTER_KEYS: ReadonlySet<string> = new Set([...NOTE_REFERENCE_FIELDS, "links"]);

function isPlainNotePath(value: string): boolean {
  const text = value.trim();
  return !text.startsWith("[[") && !/^[a-z][a-z\d+.-]*:/i.test(text) && /\/|\.[A-Za-z0-9]+$/.test(text);
}

const frontmatterPlainReferences = new WeakMap<object, Array<{ field: string; value: string }>>();

/** Every plain note path the frontmatter writes, with the key it sits under. */
function plainReferencesInFrontmatter(frontmatter: Record<string, unknown>): Array<{ field: string; value: string }> {
  let found = frontmatterPlainReferences.get(frontmatter);
  if (found) return found;
  found = [];
  const visit = (field: string, value: unknown, depth: number): void => {
    if (depth > 4) return;
    if (typeof value === "string") {
      if (isPlainNotePath(value)) found.push({ field, value: value.trim() });
    } else if (Array.isArray(value)) {
      for (const item of value) visit(field, item, depth + 1);
    } else if (field === "links" && value && typeof value === "object") {
      visit(field, (value as Record<string, unknown>).target, depth + 1);
    }
  };
  for (const [field, value] of Object.entries(frontmatter)) visit(field, value, 0);
  frontmatterPlainReferences.set(frontmatter, found);
  return found;
}

/**
 * The plain path the note's frontmatter writes for `target`: `null` when the
 * parsed frontmatter writes none (the link comes from the body or is a
 * wikilink), `undefined` when the snapshot carries no parsed frontmatter.
 */
function writtenPlainReference(
  note: NotebookExportNoteFact | undefined,
  target: string,
  resolvePath: ((value: string) => string | undefined) | undefined,
): { field: string; value: string } | null | undefined {
  const frontmatter = note?.frontmatter;
  if (frontmatter === undefined) return undefined;
  if (!frontmatter) return null;
  const key = notePathReferenceKey(notebookExportLinkpath(target));
  const resolved = resolvePath?.(target);
  return plainReferencesInFrontmatter(frontmatter).find(({ value }) =>
    notePathReferenceKey(notebookExportLinkpath(value)) === key
    || (resolved !== undefined && resolvePath?.(value) === resolved)) ?? null;
}

const aliasedNoteValues = new WeakMap<NotebookExportNoteFact, Set<string>>();

/** The migration skips a value under a YAML anchor or alias, so it cannot keep that one. */
function isAliasedNoteValue(note: NotebookExportNoteFact | undefined, target: string): boolean {
  if (!note?.content) return false;
  let values = aliasedNoteValues.get(note);
  if (!values) {
    values = new Set(Object.values(sourceFrontmatterAliasedValues(note.content)).flat());
    aliasedNoteValues.set(note, values);
  }
  return values.has(target.trim());
}

function linkWarningField(relation: string): string {
  return ["project", "experiment", "protocol", "result", "material", "sample", "dataset", "article", "artifact"].includes(relation) ? `${relation}s` : "links";
}

/** Existing notes outside the package remain recorded without a missing-target warning. */
function unresolvedLinkWarning(
  target: string,
  sourcePath: string,
  resolveLinkpath: NotebookExportLinkpathResolver | undefined,
  linkedNotesOutsidePackage: Set<string>,
  relation: string,
  note?: NotebookExportNoteFact,
): NotebookExportPlanWarning | null {
  const linkpath = notebookExportLinkpath(target);
  if (!linkpath) return null;
  let existingPath: string | undefined;
  try {
    existingPath = resolveLinkpath?.(linkpath, sourcePath);
  } catch {
    existingPath = undefined;
  }
  if (existingPath) {
    linkedNotesOutsidePackage.add(existingPath);
    return plainLinkWarning({ target, relation }, "path", note, (value) => {
      try {
        return resolveLinkpath?.(notebookExportLinkpath(value), sourcePath);
      } catch {
        return undefined;
      }
    });
  }
  return {
    code: "missing-linked-object",
    message: `Unresolved link in ${linkWarningField(relation)}: ${linkpath}.`,
    target: linkpath,
  };
}

interface ReverseOperationReportIndex {
  byParent: Map<string, NotebookExportNoteFact[]>;
  ambiguities: Array<{ report: NotebookExportNoteFact; target: string; candidates: NotebookExportNoteFact[] }>;
}

interface SlicedNotebookExportTraversal {
  operationReportIndex: ReverseOperationReportIndex;
  /** Lineage names of `input.notes`, read in short tasks. */
  lineage: NotebookExportLineageCache;
  privacyClosure: NotebookExportNoteFact[];
  privacyClosurePaths: Set<string>;
  includedNotes: NotebookExportNoteFact[];
  excludedResearchObjects: Set<string>;
  closureWarnings: NotebookExportPlanWarning[];
  linkedNotesOutsidePackage: string[];
}

function indexReverseOperationReports(
  notes: readonly NotebookExportNoteFact[],
  resolver: ExportNoteResolver,
): ReverseOperationReportIndex {
  const out = new Map<string, NotebookExportNoteFact[]>();
  const ambiguities: ReverseOperationReportIndex["ambiguities"] = [];
  for (const note of notes) {
    if (note.notebookKind !== "operation-report" && note.operationReport == null) continue;
    for (const link of note.object.links ?? []) {
      // Only the canonical ownership edge may pull a report into a parent's
      // export. Evidence/reference/uses links are ordinary outbound graph
      // edges; treating them as ownership can leak an unrelated report into
      // every note it happens to mention.
      if (!isCanonicalOperationReportOwnershipRelation(link.relation)) continue;
      const resolved = resolveExportLinkReference(resolver, link.target, note.path);
      if (resolved.state === "ambiguous-id" || resolved.state === "ambiguous-alias") {
        ambiguities.push({ report: note, target: link.target, candidates: resolved.notes });
        continue;
      }
      if (resolved.state !== "resolved" || resolved.note === note) continue;
      const key = noteIdentity(resolved.note);
      const linked = out.get(key) ?? [];
      if (!linked.includes(note)) linked.push(note);
      out.set(key, linked);
    }
  }
  return { byParent: out, ambiguities };
}

function isCanonicalOperationReportOwnershipRelation(relation: string | undefined): boolean {
  return typeof relation === "string" && relation.trim().toLowerCase() === "derived-from";
}

/**
 * Walk the root's note graph without applying privacy filtering. This closure
 * is used only to discover restrictive artifact-reference edges; the export
 * manifest still contains only the privacy-eligible traversal above.
 */
function collectReachableNotesForPrivacy(
  root: NotebookExportNoteFact,
  resolver: ExportNoteResolver,
  reverseOperationReports: Map<string, NotebookExportNoteFact[]>,
  additionalRoots: readonly NotebookExportNoteFact[] = [],
): NotebookExportNoteFact[] {
  const queue: NotebookExportNoteFact[] = [root, ...additionalRoots];
  const reachable: NotebookExportNoteFact[] = [];
  const seen = new Set<string>();
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const note = queue[cursor];
    const key = noteIdentity(note);
    if (seen.has(key)) continue;
    seen.add(key);
    reachable.push(note);
    for (const link of note.object.links ?? []) {
      const resolved = resolveExportLinkReference(resolver, link.target, note.path);
      if (resolved.state === "ambiguous-id") {
        throw new NotebookExportDuplicateResearchObjectIdError(link.target, resolved.notes.map((candidate) => candidate.path));
      }
      if (resolved.state === "resolved") queue.push(resolved.note);
    }
    for (const candidate of reverseOperationReports.get(noteIdentity(note)) ?? []) {
      if (candidate !== note) queue.push(candidate);
    }
  }
  return reachable;
}

async function prepareNotebookExportTraversal(
  input: NotebookExportPlanInput,
  options: PlanningSliceOptions,
): Promise<SlicedNotebookExportTraversal | undefined> {
  const setupStart = planningNow();
  const notes = stableNotes(applyNeutralNotebookExportNames(applyPrivateReferenceOmissions(
    input.notes,
    input.omitPrivateReferences,
    input.resolveLinkpath,
    input.knownPrivateReferences,
  ), input.includePrivate === true ? [] : input.knownPrivateReferences));
  const resolver = buildExportNoteResolver(notes, input.resolveLinkpath, input.includePrivate !== true);
  const rootNote = malformedResearchRoot(input.root) ? undefined : resolveRootNote(input.root, notes, resolver);
  if (!rootNote || malformedResearchRoot(rootNote.object) || isExcluded(rootNote, input.includePrivate)) return undefined;
  const additionalRootNotes = (input.additionalRoots ?? [])
    .map((additionalRoot) => resolveRootNote(additionalRoot, notes, resolver))
    .filter((note): note is NotebookExportNoteFact => note !== undefined);
  options.onTaskDuration?.(planningNow() - setupStart, "traversal-setup");

  const operationReportIndex = await indexReverseOperationReportsInSlices(notes, resolver, options);
  const reverseOperationReports = input.includeReverseOperationReports !== true
    ? new Map<string, NotebookExportNoteFact[]>()
    : operationReportIndex.byParent;
  const privacyOperationReports = input.includeReverseOperationReports === false
    ? new Map<string, NotebookExportNoteFact[]>()
    : operationReportIndex.byParent;
  const privacyClosure = await collectReachableNotesForPrivacyInSlices(
    rootNote,
    resolver,
    privacyOperationReports,
    options,
    additionalRootNotes,
  );
  const identityCheckStart = planningNow();
  assertUniqueResearchObjectIds(privacyClosure);
  options.onTaskDuration?.(planningNow() - identityCheckStart, "privacy-id-check");

  const privacyClosurePaths = new Set<string>();
  await forEachNotebookPlanItem(privacyClosure, options, (note) => {
    privacyClosurePaths.add(noteIdentity(note));
  }, "privacy-closure-index");
  const closureWarnings: NotebookExportPlanWarning[] = [];
  await forEachNotebookPlanItem(operationReportIndex.ambiguities, options, (ambiguity) => {
    if (!ambiguity.candidates.some((candidate) => privacyClosurePaths.has(noteIdentity(candidate)))) return;
    closureWarnings.push({
      code: "ambiguous-operation-parent",
      message: `Operation report parent is ambiguous and was not attached: ${ambiguity.target}`,
      target: ambiguity.target,
    });
  }, "privacy-ambiguity-review");
  // Reading lineage parses each note; do it here, in short tasks, when a
  // private note's bases could be withheld from the notes that name it.
  const lineage: NotebookExportLineageCache = new Map();
  let privateText = input.includePrivate !== true && input.knownPrivateReferences?.some(reference => reference.privateText) === true;
  if (input.includePrivate !== true && !privateText) await forEachNotebookPlanItem(notes, options, (note) => {
    privateText ||= Boolean(note.content) && isPrivateNoteFact(note);
  }, "lineage-index");
  if (privateText) await forEachNotebookPlanItem(input.notes, options, (note) => { readNotebookExportLineage(note, input.resolveLinkpath, lineage); }, "lineage-index");

  const includedNotes: NotebookExportNoteFact[] = [];
  const excludedResearchObjects = new Set<string>();
  const warnings: NotebookExportPlanWarning[] = [];
  const linkedNotesOutsidePackage = new Set<string>();
  const queue: NotebookExportNoteFact[] = [rootNote, ...additionalRootNotes];
  const seenNotes = new Set<string>();
  let cursor = 0;
  let sliceStart = planningNow();
  while (cursor < queue.length) {
    const note = queue[cursor++];
    const noteKey = noteIdentity(note);
    if (seenNotes.has(noteKey)) continue;
    seenNotes.add(noteKey);
    if (isExcluded(note, input.includePrivate)) {
      excludedResearchObjects.add(noteKey);
    } else {
      includedNotes.push(note);
      for (const link of note.object.links ?? []) {
        const resolved = resolveExportLinkReference(resolver, link.target, note.path);
        if (!includeNotebookExportLink(input, note, link.relation, resolved.state === "resolved" ? resolved.note : undefined, note === rootNote || additionalRootNotes.includes(note))) {
          if (resolved.state === "resolved") linkedNotesOutsidePackage.add(resolved.note.path);
          continue;
        }
        if (resolved.state === "resolved") {
          queue.push(resolved.note);
          const warning = plainLinkWarning(link, resolved.via, note, notePathResolver(resolver, note.path));
          if (warning) warnings.push(warning);
        } else if (resolved.state === "ambiguous-id") {
          throw new NotebookExportDuplicateResearchObjectIdError(link.target, resolved.notes.map((candidate) => candidate.path));
        } else {
          const warning = unresolvedLinkWarning(link.target, note.path, input.resolveLinkpath, linkedNotesOutsidePackage, link.relation, note);
          if (warning) warnings.push(warning);
        }
      }
      for (const candidate of reverseOperationReports.get(noteKey) ?? []) {
        if (candidate !== note) queue.push(candidate);
      }
    }
    const duration = planningNow() - sliceStart;
    if (duration < options.sliceBudgetMs || cursor >= queue.length) continue;
    options.onTaskDuration?.(duration, "note-closure");
    await options.yieldToMainThread();
    sliceStart = planningNow();
  }
  options.onTaskDuration?.(planningNow() - sliceStart, "note-closure");
  closureWarnings.push(...warnings);
  return {
    operationReportIndex,
    lineage,
    privacyClosure,
    privacyClosurePaths,
    includedNotes,
    excludedResearchObjects,
    closureWarnings,
    linkedNotesOutsidePackage: [...linkedNotesOutsidePackage],
  };
}

async function indexReverseOperationReportsInSlices(
  notes: readonly NotebookExportNoteFact[],
  resolver: ExportNoteResolver,
  options: PlanningSliceOptions,
): Promise<ReverseOperationReportIndex> {
  const byParent = new Map<string, NotebookExportNoteFact[]>();
  const ambiguities: ReverseOperationReportIndex["ambiguities"] = [];
  await forEachNotebookPlanItem(notes, options, (note) => {
    if (note.notebookKind !== "operation-report" && note.operationReport == null) return;
    for (const link of note.object.links ?? []) {
      if (!isCanonicalOperationReportOwnershipRelation(link.relation)) continue;
      const resolved = resolveExportLinkReference(resolver, link.target, note.path);
      if (resolved.state === "ambiguous-id" || resolved.state === "ambiguous-alias") {
        ambiguities.push({ report: note, target: link.target, candidates: resolved.notes });
        continue;
      }
      if (resolved.state !== "resolved" || resolved.note === note) continue;
      const key = noteIdentity(resolved.note);
      const linked = byParent.get(key) ?? [];
      if (!linked.includes(note)) linked.push(note);
      byParent.set(key, linked);
    }
  }, "operation-report-index");
  return { byParent, ambiguities };
}

async function collectReachableNotesForPrivacyInSlices(
  root: NotebookExportNoteFact,
  resolver: ExportNoteResolver,
  reverseOperationReports: Map<string, NotebookExportNoteFact[]>,
  options: PlanningSliceOptions,
  additionalRoots: readonly NotebookExportNoteFact[] = [],
): Promise<NotebookExportNoteFact[]> {
  const queue: NotebookExportNoteFact[] = [root, ...additionalRoots];
  const reachable: NotebookExportNoteFact[] = [];
  const seen = new Set<string>();
  let cursor = 0;
  let sliceStart = planningNow();
  while (cursor < queue.length) {
    const note = queue[cursor++];
    const key = noteIdentity(note);
    if (!seen.has(key)) {
      seen.add(key);
      reachable.push(note);
      for (const link of note.object.links ?? []) {
        const resolved = resolveExportLinkReference(resolver, link.target, note.path);
        if (resolved.state === "ambiguous-id") {
          throw new NotebookExportDuplicateResearchObjectIdError(link.target, resolved.notes.map((candidate) => candidate.path));
        }
        if (resolved.state === "resolved") queue.push(resolved.note);
      }
      for (const candidate of reverseOperationReports.get(key) ?? []) {
        if (candidate !== note) queue.push(candidate);
      }
    }
    const duration = planningNow() - sliceStart;
    if (duration < options.sliceBudgetMs || cursor >= queue.length) continue;
    options.onTaskDuration?.(duration, "privacy-closure");
    await options.yieldToMainThread();
    sliceStart = planningNow();
  }
  options.onTaskDuration?.(planningNow() - sliceStart, "privacy-closure");
  return reachable;
}

function indexFiles(files: readonly NotebookExportFileFact[]): Map<string, NotebookExportFileFact> {
  const out = new Map<string, NotebookExportFileFact>();
  const ambiguous = new Set<string>();
  for (const file of files) {
    addPathKey(out, file.path, file);
    addKey(out, file.path, file, ambiguous);
    addKey(out, basename(file.path), file, ambiguous);
    addKey(out, basenameWithoutExt(file.path), file, ambiguous);
    if (file.artifact?.id) addKey(out, file.artifact.id, file, ambiguous);
    if (file.artifact?.name) addKey(out, file.artifact.name, file, ambiguous);
    if (file.artifact?.filename) addKey(out, file.artifact.filename, file, ambiguous);
    if (file.artifact?.path) {
      addPathKey(out, file.artifact.path, file);
      addKey(out, file.artifact.path, file, ambiguous);
    }
  }
  return out;
}

function addPathKey<T>(map: Map<string, T>, key: string | undefined, value: T): void {
  const clean = normalizePath(key ?? "");
  if (clean) {
    const exact = pathKey(clean);
    if (!map.has(exact)) map.set(exact, value);
  }
}

function addKey<T>(map: Map<string, T>, key: string | undefined, value: T, ambiguousKeys: Set<string>): void {
  const clean = cleanLinkTarget(key);
  if (!clean) return;
  if (ambiguousKeys.has(clean)) return;
  const existing = map.get(clean);
  if (existing === undefined) {
    map.set(clean, value);
  } else if (existing !== value) {
    // Basename/name/id aliases are only heuristics. If two distinct files
    // claim the same alias, remove it instead of silently selecting the
    // first/last record; callers must provide a path or stable id.
    map.delete(clean);
    ambiguousKeys.add(clean);
  }
}

function isExcluded(
  note: NotebookExportNoteFact,
  includePrivate: boolean | undefined,
  noteIsPrivate: (note: NotebookExportNoteFact) => boolean = isPrivateNoteFact,
): boolean {
  return note.exists === false || (noteIsPrivate(note) && includePrivate !== true);
}

function isPrivateNoteFact(note: NotebookExportNoteFact): boolean {
  const sensitivity = note.object.sensitivity;
  return note.private === true
    || note.object.private === true
    || (typeof sensitivity === "string" && sensitivity.trim().toLowerCase() !== "public")
    || isPrivateCapturedNoteSource(note);
}

/**
 * Captured note bytes/content are stronger evidence than a caller's privacy
 * flag. This pure planner path is used by dry-run/package-preview callers
 * that may already have a complete source snapshot, so apply the same
 * fail-closed frontmatter vocabulary before deciding whether a note is
 * eligible for a public export. `bytes` wins over `content` when both exist;
 * callers cannot supply stale private/public text alongside authoritative
 * bytes and choose the less restrictive interpretation.
 */
function isPrivateCapturedNoteSource(note: NotebookExportNoteFact): boolean {
  let source: string | undefined;
  if (note.bytes != null) {
    try {
      // Privacy decisions must never inspect replacement characters produced
      // by a lossy decode. Invalid UTF-8 is not evidence of a public note;
      // treat the captured source as private/unreadable and exclude it from a
      // public preview.
      source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(note.bytes));
    } catch {
      return true;
    }
  } else if (typeof note.content === "string") {
    source = note.content;
  }
  if (source && hasInlinePrivateTagInMarkdown(source)) return true;
  if (note.frontmatterRevision && note.frontmatterRevision === note.revision) {
    if (!note.frontmatterPresent && !note.frontmatter) return false;
    return !note.frontmatter || isResearchFrontmatterPrivate(note.frontmatter);
  }
  if (source === undefined) return false;
  const captured = parseSourceFrontmatter(source);
  if (!captured.present) return false;
  if (!captured.frontmatter) return true;
  return isResearchFrontmatterPrivate(captured.frontmatter);
}

function isPrivateArtifact(artifact: ResearchArtifact | undefined): boolean {
  if (!artifact) return false;
  const sensitivity = typeof artifact.sensitivity === "string"
    ? artifact.sensitivity.trim().toLowerCase()
    : "";
  return artifact.private === true || (sensitivity.length > 0 && sensitivity !== "public");
}

function indexPrivateArtifactReferences(
  notes: readonly NotebookExportNoteFact[],
  knownPrivateArtifacts: readonly NotebookExportPrivateArtifactReference[] = [],
  noteIsPrivate: (note: NotebookExportNoteFact) => boolean = isPrivateNoteFact,
): PrivateArtifactReferenceIndex {
  const index: PrivateArtifactReferenceIndex = {
    paths: new Map<string, PrivateArtifactReferenceOwner[]>(),
    aliases: new Map<string, PrivateArtifactReferenceOwner[]>(),
  };
  for (const note of notes) {
    const privateEdge = noteIsPrivate(note);
    for (const artifact of noteArtifacts(note)) {
      // Artifact visibility cannot be broader than the note that owns the
      // reference. Otherwise an unlabelled artifact on an excluded private
      // child can be re-admitted through a public sibling that shares it.
      if (!privateEdge && !isPrivateArtifact(artifact)) continue;
      const owner: PrivateArtifactReferenceOwner = {
        notePath: normalizePath(note.path),
        artifactName: artifact.name,
        reason: privateEdge ? "private-note" : "private-artifact",
      };
      if (artifact.path) {
        addPrivateArtifactReferenceOwner(index.paths, sourceArtifactIdentity(artifact.path), owner);
        continue;
      }
      for (const alias of [artifact.filename, artifact.name, artifact.id]) {
        const key = cleanLinkTarget(alias ?? "");
        if (key) addPrivateArtifactReferenceOwner(index.aliases, key, owner);
      }
    }
  }
  for (const artifact of knownPrivateArtifacts) {
    const owner: PrivateArtifactReferenceOwner = {
      notePath: normalizePath(artifact.ownerPath),
      artifactName: artifact.name ?? artifact.filename ?? artifact.path ?? "attachment",
      reason: "private-note",
    };
    if (artifact.path) addPrivateArtifactReferenceOwner(index.paths, sourceArtifactIdentity(artifact.path), owner);
    for (const alias of [artifact.filename, artifact.name, artifact.id]) {
      const key = cleanLinkTarget(alias ?? "");
      if (key) addPrivateArtifactReferenceOwner(index.aliases, key, owner);
    }
  }
  return index;
}

function addPrivateArtifactReferenceOwner(
  index: Map<string, PrivateArtifactReferenceOwner[]>,
  key: string,
  owner: PrivateArtifactReferenceOwner,
): void {
  const owners = index.get(key) ?? [];
  if (!owners.some((candidate) => candidate.notePath === owner.notePath
    && candidate.artifactName === owner.artifactName
    && candidate.reason === owner.reason)) {
    owners.push(owner);
    owners.sort((left, right) => codeUnitOrder(left.notePath, right.notePath));
  }
  index.set(key, owners);
}

function sharedArtifactPrivacyMessage(
  candidate: string,
  owners: readonly PrivateArtifactReferenceOwner[],
): string {
  const details = owners.map((owner) => {
    const reason = owner.reason === "private-note"
      ? "the owning note is private"
      : "that artifact edge is private";
    return `${owner.notePath} (${reason}; artifact ${owner.artifactName})`;
  });
  return `Attachment held back: ${candidate} is excluded from this public export because of private owner${owners.length === 1 ? "" : "s"}: ${details.join("; ")}.`;
}

function malformedResearchRoot(root: ResearchObject | string): string | undefined {
  if (typeof root === "string") return root.trim().length > 0 ? undefined : "Root research object path/id is empty.";
  if (!root || typeof root !== "object") return "Root research object must be an object or a non-empty path/id string.";
  if (!isResearchNoteKind((root as { kind?: unknown }).kind)) {
    return `Root research object kind is invalid: ${String((root as { kind?: unknown }).kind ?? "missing")}.`;
  }
  if (typeof (root as { title?: unknown }).title !== "string" || !(root as { title: string }).title.trim()) {
    return "Root research object title is required.";
  }
  return undefined;
}

function normalizeRootObject(object: ResearchObject): ResearchObject {
  try {
    return normalizeResearchObject(object);
  } catch {
    return fallbackRoot(object.title || "Notebook export");
  }
}

function stableNotes(notes: NotebookExportNoteFact[]): NotebookExportNoteFact[] {
  return [...notes].sort((a, b) => codeUnitOrder(normalizePath(a.path), normalizePath(b.path)));
}

function stableFiles(files: NotebookExportFileFact[]): NotebookExportFileFact[] {
  return [...files].sort((a, b) => codeUnitOrder(normalizePath(a.path), normalizePath(b.path)));
}

function noteIdentity(note: NotebookExportNoteFact): string {
  // Traversal identity is the canonical vault path. Stable object identity is
  // validated separately by assertUniqueResearchObjectIds before traversal.
  return normalizePath(note.path);
}

function noteReferenceKey(value: string | undefined): string {
  return cleanLinkTarget(value).replace(/\.md$/i, "");
}

function researchIdReferenceKey(value: string | undefined): string {
  return typeof value === "string" && value.trim() ? portableIdentityKey(value) : "";
}

function notePathReferenceKey(value: string | undefined): string {
  return noteReferenceKey(value);
}

function artifactIdentity(artifact: ResearchArtifact): string {
  return artifact.id ?? artifact.path ?? artifact.filename ?? artifact.name;
}

function fallbackRoot(target: string): ResearchObject {
  return {
    kind: "project",
    title: target || "Notebook export",
  };
}

function cleanLinkTarget(value: string | undefined): string {
  if (!value) return "";
  // `\|` is a table-escaped alias pipe; drop the backslash before path
  // normalization turns it into a trailing `/`.
  return normalizePath(value.replace(/\\+(?=\|)/g, ""))
    .replace(/^\[\[/, "")
    .replace(/\]\]$/, "")
    .replace(/^#/, "")
    .split("|")[0]
    .trim()
    .normalize("NFC")
    .toLowerCase();
}

function pathKey(value: string | undefined): string {
  const clean = normalizePath(value ?? "");
  return clean ? `\u0000path:${clean}` : "";
}

function normalizePath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/{2,}/g, "/");
}

function cleanPath(value: string | undefined): string {
  return value ? normalizePath(value) : "";
}

function basename(path: string): string {
  return normalizePath(path).split("/").pop() ?? path;
}

function basenameWithoutExt(path: string): string {
  const base = basename(path);
  return base.replace(/\.[^.]+$/, "");
}

function extension(path: string): string {
  const base = basename(path).toLowerCase();
  const index = base.lastIndexOf(".");
  return index >= 0 ? base.slice(index) : "";
}

function normalizeSha256(value: string | undefined): string | undefined {
  const clean = value?.trim().replace(/^sha-?256[:=]\s*/i, "");
  return clean || undefined;
}

function stableJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
