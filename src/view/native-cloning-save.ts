import { assertNoMultipartTransform } from "../plasmid/multipart-guard";
/**
 * Durable native-cloning result coordinator.
 *
 * A native operation's output note is its durable result record. The
 * coordinator writes the product, source paths and revision hashes, settings,
 * computed result, and a readable operation-report-shaped record in one create.
 * It deliberately does not pretend this is a cross-file transaction: activity
 * and metadata enrichment happen afterwards and are best effort.
 */
import { parseYaml, TFile, type App, type TAbstractFile, type MarkdownPostProcessorContext } from "obsidian";
import { createMolBioId } from "../plasmid/identity";
import type { OperationReportInput, OperationReportMetric } from "../plasmid/operation-report";
import { canonicalJson, sha256HexFromString } from "../molbio-audit-ledger";
import type { VaultRevision } from "../vault-revision";
import { buildWorkbenchPlasmidNote, type WorkbenchNoteOptions } from "../plasmid/workbench-note";
import type { Plasmid } from "../plasmid/types";
import type { AssemblyJunction } from "../plasmid/gibson";
import { unsupportedGenBankCdsQualifier } from "../plasmid/bio";
import { hasCdsCodingQualifierPrefix } from "../plasmid/genbank-qualifier-notes";
import { parsePlasmidBlock } from "../plasmid/parse";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";
import { tmNearestNeighbor } from "../plasmid/primer";
import { GIBSON_JUNCTION_TABLE_HEADERS } from "./gibson-utils";
import { CLONING_PROVENANCE_KEYS, readCloningNoteMetadata, writeCloningNoteMetadata } from "../cloning-note-metadata";
import { openMolecularWorkbenchFile } from "./molecular-workbench-navigation";
import {
  generatedOutputName,
  generatedOutputFolder,
  ensureGeneratedOutputFolder,
  type GeneratedOutputName,
  type GeneratedOutputNameOptions,
} from "../vault-names";
import { withVaultPathLocks, vaultPathLockKey } from "../vault-write-lock";
import {
  assertVaultPlasmidSourcesCurrent,
  cancelChangedCloningOutput,
  promoteCloningProductPrivacy,
  type VaultPlasmidSourceSnapshot,
} from "./cloning-workflow-safety";

export const NATIVE_CLONING_RECORD_SCHEMA_VERSION = 2 as const;
/** Bump when native PCR computation semantics or serialization change. */
export const NATIVE_PCR_ENGINE_VERSION = "molbio.native-pcr.v1";
/** Bump when native Gibson computation semantics or serialization change. */
export const NATIVE_GIBSON_ENGINE_VERSION = "molbio.native-gibson.v1";
/** Bump when native Golden Gate computation semantics or serialization change. */
export const NATIVE_GOLDEN_GATE_ENGINE_VERSION = "molbio.native-goldengate.v1";
const MAX_NATIVE_OUTPUT_ATTEMPTS = 10;

/** Preserve the requested name and put the product beside its first parent. */
export function cloningProductNamingOptions(
  firstParentPath: string | undefined,
  options: GeneratedOutputNameOptions = {},
  app?: App,
): GeneratedOutputNameOptions {
  return {
    ...options,
    folder: options.folder ?? (app ? generatedOutputFolder(app, firstParentPath) : firstParentPath?.split("/").slice(0, -1).join("/")),
    fileStemMax: 180,
  };
}

/**
 * The one writer for saved cloning products (PCR, ligation, Gibson, Golden
 * Gate, Gateway). Properties keep what a person reads and what lineage and
 * Bases query; run evidence goes to the "Cloning provenance" body block.
 */
export interface CloningProductNoteOptions extends WorkbenchNoteOptions {
  /** True when at least one captured source note is private. */
  sourcePrivate?: boolean;
}

export function buildCloningProductNote(plasmid: Plasmid, options: CloningProductNoteOptions): string {
  const sourceNotePaths = [...new Set([
    ...(options.sourceNoteName ? [options.sourceNoteName] : []),
    ...(options.parentNoteNames ?? []),
  ].map((path) => path.trim()).filter(Boolean))];
  // "rich" adds the readable molbio-operation property.
  return compactCloningProductNote(buildWorkbenchPlasmidNote(plasmid, {
    ...options,
    metadataMode: "rich",
    extraFrontmatter: {
      ...options.extraFrontmatter,
      ...(sourceNotePaths.length > 0 ? { "molbio-operation-inputs": sourceNotePaths } : {}),
      ...(options.sourcePrivate ? { private: true } : {}),
    },
  }));
}

/** Called only for new output bytes; existing vault notes are never migrated. */
export function compactCloningProductNote(source: string): string {
  const parsed = splitFrontmatter(source);
  if (!parsed) throw new Error("A cloning output requires valid Properties.");
  const combined = readCloningNoteMetadata(source, parsed.frontmatter);
  const metadata: Record<string, unknown> = {};
  const visible = { ...parsed.frontmatter };
  for (const key of CLONING_PROVENANCE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(combined, key)) metadata[key] = combined[key];
    delete visible[key];
  }
  // Rich mode's feature-type list was never on product notes; the workbench's
  // computed metadata sync adds it when a note asks for it.
  delete visible["molbio-feature-types"];
  // Links survive a move, so Share has nothing to warn about here.
  for (const key of ["molbio-parent-notes", "molbio-operation-inputs", "molbio-primers-used"]) if (Array.isArray(visible[key])) {
    visible[key] = (visible[key] as unknown[]).map((value) => {
      const path = String(value);
      return path.startsWith("[[") ? path : `[[${path}]]`;
    });
  }
  const frontmatter = Object.entries(visible).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join("\n");
  return writeCloningNoteMetadata(`---\n${frontmatter}\n---\n${parsed.body}`, metadata);
}

export async function openCloningProduct(app: App, file: TFile): Promise<void> {
  await openMolecularWorkbenchFile(app, file, "sequence", undefined, true);
}

export type NativeCloningOperation = "pcr" | "gibson" | "goldengate";
export type NativeCloningEngineVersion =
  | typeof NATIVE_PCR_ENGINE_VERSION
  | typeof NATIVE_GIBSON_ENGINE_VERSION
  | typeof NATIVE_GOLDEN_GATE_ENGINE_VERSION;

/**
 * Generic source-coordinate metadata retained by a native cloning run. The
 * coordinator intentionally does not import Gibson types: callers can keep
 * their workflow-specific binding shape in `parameters` while this common
 * record preserves the exact selected region and direction alongside the
 * immutable parent revision hash.
 */
export type NativeCloningSourceRegion = Readonly<Record<string, string | number>>;

export interface NativeCloningSourceBindingMetadata {
  readonly fragmentId?: string;
  readonly selectedRegion?: NativeCloningSourceRegion;
  readonly orientation?: string;
}

export interface NativeCloningAttachedSourceInput extends NativeCloningSourceBindingMetadata {
  readonly role: string;
  readonly snapshot: VaultPlasmidSourceSnapshot;
}

export interface NativeCloningDetachedSourceInput extends NativeCloningSourceBindingMetadata {
  readonly role: string;
  /** Detached bases are retained in the operation parameters, never invented here. */
  readonly detached: true;
  readonly detachedReason: string;
}

export type NativeCloningSourceInput =
  | NativeCloningAttachedSourceInput
  | NativeCloningDetachedSourceInput;

export interface NativeCloningAttachedSourceRecord extends NativeCloningSourceBindingMetadata {
  readonly role: string;
  readonly path: string;
  readonly id?: string;
  readonly revision: VaultRevision;
  /** Hash retained under the legacy field name so older privacy readers can
   * validate the versioned source record without a complete copied note. */
  readonly source: VaultRevision;
}

export interface NativeCloningDetachedSourceRecord extends NativeCloningSourceBindingMetadata {
  readonly role: string;
  readonly detached: true;
  readonly detachedReason: string;
}

export type NativeCloningSourceRecord =
  | NativeCloningAttachedSourceRecord
  | NativeCloningDetachedSourceRecord;

export interface NativeCloningRunInput<
  Parameters extends Record<string, unknown>,
  Result extends Record<string, unknown>,
> {
  operation: NativeCloningOperation;
  sources: readonly NativeCloningSourceInput[];
  parameters: Parameters;
  result: Result;
  report: OperationReportInput;
  /** A run ID is generated at preview time when omitted. */
  runId?: string;
  computedAt?: string;
  outputPlasmidId?: string;
}

/**
 * One intentional native operation. `runId` is intentionally unique even
 * when the settings and computed bases match an earlier run. The separate
 * content fingerprint captures reproducibility without collapsing intent.
 */
export interface NativeCloningRun<
  Parameters extends Record<string, unknown> = Record<string, unknown>,
  Result extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly schemaVersion: typeof NATIVE_CLONING_RECORD_SCHEMA_VERSION;
  readonly kind: "native-cloning-operation";
  readonly operation: NativeCloningOperation;
  readonly engineVersion: NativeCloningEngineVersion;
  readonly runId: string;
  readonly computedAt: string;
  readonly outputPlasmidId: string;
  readonly sources: readonly NativeCloningSourceRecord[];
  readonly parameters: Parameters;
  readonly result: Result;
  /** Exact captured inputs/settings/result fingerprint; this is not biology-equivalence canonicalization. */
  readonly contentFingerprint: string;
  /** Unique run witness includes the run identity plus its fingerprint. */
  readonly runWitness: string;
  /** Standard operation-report shape embedded with the native evidence. */
  readonly report: OperationReportInput;
}

export interface NativeCloningOperationRecord {
  readonly schemaVersion: typeof NATIVE_CLONING_RECORD_SCHEMA_VERSION;
  readonly kind: "native-cloning-operation";
  readonly state: "saved";
  /** Deliberately separate from a successful computation or saved file. */
  readonly reviewState: "unreviewed";
  readonly operation: NativeCloningOperation;
  readonly engineVersion: NativeCloningEngineVersion;
  readonly runId: string;
  readonly runWitness: string;
  readonly contentFingerprint: string;
  readonly computedAt: string;
  readonly output: {
    readonly plasmidId: string;
    readonly displayName: string;
    readonly filePath: string;
    readonly provenanceName: string;
  };
  readonly sources: readonly NativeCloningSourceRecord[];
  /** Original preview bindings covered by the witness when save provenance was rebound. */
  readonly reviewedSources?: readonly NativeCloningSourceRecord[];
  readonly parameters: Record<string, unknown>;
  readonly result: Record<string, unknown>;
  readonly report: OperationReportInput;
}

export interface NativeCloningBodyContext {
  readonly naming: GeneratedOutputName;
  readonly record: NativeCloningOperationRecord;
  readonly frontmatter: Readonly<Record<string, string>>;
  readonly recordSection: string;
}

export interface NativeCloningSavePlan {
  readonly run: NativeCloningRun;
  readonly rawName: string;
  readonly namingOptions: GeneratedOutputNameOptions;
  readonly sourceSnapshots: readonly VaultPlasmidSourceSnapshot[];
  buildBody(context: NativeCloningBodyContext): string;
  /**
   * Accept output bytes after the owning modal's optional post-save hooks.
   * This accepts only known activity-frontmatter enrichment while the initial
   * plasmid, sequence, and native record bytes remain identical.
   *
   * Plans live with the open preview for same-session duplicate-click retry.
   * The embedded output record remains readable after reopen; this bounded
   * coordinator intentionally does not repair/replay post-save hooks later.
   */
  markPostSaveState(app: App, file: TFile): Promise<void>;
}

export interface NativeCloningSaveResult {
  readonly file: TAbstractFile;
  readonly naming: GeneratedOutputName;
  readonly reused: boolean;
  readonly collisionRetries: number;
}

/** An existing output claims this run but no longer matches trusted bytes. */
export class NativeCloningOutputChangedError extends Error {
  readonly code = "NATIVE_OUTPUT_CHANGED" as const;

  constructor(
    public readonly path: string,
    public readonly runId: string,
  ) {
    super(
      `The existing note "${path}" came from this same cloning step, but its content changed after save. ` +
      "Review that note before creating another result.",
    );
    this.name = "NativeCloningOutputChangedError";
  }
}

interface MutablePlanState {
  /** Initial created bytes for the selected candidate, before normal hooks. */
  initialOutput?: Readonly<{ file: TFile; path: string; source: string }>;
  /** Exact output bytes accepted after normal activity/metadata enrichment. */
  acceptedOutput?: Readonly<{ file: TFile; path: string; source: string }>;
}

interface NativeOutputCandidate {
  naming: GeneratedOutputName;
  record: NativeCloningOperationRecord;
  body: string;
}

interface InternalNativeCloningSavePlan extends NativeCloningSavePlan {
  __createOrReuse(app: App, assertInputsCurrent?: () => void): Promise<NativeCloningSaveResult>;
}

export function buildNativeCloningRun<
  Parameters extends Record<string, unknown>,
  Result extends Record<string, unknown>,
>(
  input: NativeCloningRunInput<Parameters, Result>,
): NativeCloningRun<Parameters, Result> {
  if (!input || !["pcr", "gibson", "goldengate"].includes(input.operation)) {
    throw new Error("A supported native cloning operation is required.");
  }
  if (!Array.isArray(input.sources) || input.sources.length === 0) {
    throw new Error("A native cloning run requires at least one captured source input.");
  }

  const engineVersion = nativeEngineVersionForOperation(input.operation);
  const sources = input.sources.map((sourceInput) => {
    const cleanRole = sourceInput.role.trim();
    if (!cleanRole) throw new Error("Each native cloning source needs a role.");
    const metadata = {
      ...(sourceInput.fragmentId?.trim() ? { fragmentId: sourceInput.fragmentId.trim() } : {}),
      ...(sourceInput.selectedRegion ? { selectedRegion: canonicalClone(sourceInput.selectedRegion) } : {}),
      ...(sourceInput.orientation?.trim() ? { orientation: sourceInput.orientation.trim() } : {}),
    };
    if ("detached" in sourceInput) {
      const detachedReason = typeof sourceInput.detachedReason === "string"
        ? sourceInput.detachedReason.trim()
        : "";
      if (sourceInput.detached !== true || !detachedReason) {
        throw new Error(`Detached native source "${cleanRole}" needs a reason.`);
      }
      return Object.freeze({
        role: cleanRole,
        ...metadata,
        detached: true as const,
        detachedReason,
      });
    }
    if (!("snapshot" in sourceInput) || !sourceInput.snapshot) {
      throw new Error(`Native source "${cleanRole}" needs an immutable snapshot or detached reason.`);
    }
    const snapshot = sourceInput.snapshot;
    if (input.operation !== "pcr") assertNoMultipartTransform(snapshot.plasmid);
    return Object.freeze({
      role: cleanRole,
      ...metadata,
      path: snapshot.path,
      ...(snapshot.id ? { id: snapshot.id } : {}),
      revision: snapshot.revision,
      source: snapshot.revision,
    });
  });
  const parameters = canonicalClone(input.parameters);
  const result = canonicalClone(input.result);
  const report = canonicalClone(input.report);
  const sourceNotePaths = [...new Set([
    ...(report.sourceNotePaths ?? []),
    ...sources.flatMap((source) => "path" in source ? [source.path] : []),
  ])];
  if (sourceNotePaths.length > 0) report.sourceNotePaths = sourceNotePaths;
  if (input.sources.some((sourceInput) => "snapshot" in sourceInput && sourceInput.snapshot.isPrivate)) {
    report.isPrivate = true;
  }
  const contentFingerprint = sha256(canonicalJson({
    schemaVersion: NATIVE_CLONING_RECORD_SCHEMA_VERSION,
    operation: input.operation,
    engineVersion,
    sources,
    parameters,
    result,
  }));
  const runId = cleanId(input.runId) ?? `native-${input.operation}-${createMolBioId("mbp")}`;
  const outputPlasmidId = cleanId(input.outputPlasmidId) ?? createMolBioId("mbp");
  const runWitness = sha256(canonicalJson({
    schemaVersion: NATIVE_CLONING_RECORD_SCHEMA_VERSION,
    kind: "native-cloning-operation",
    operation: input.operation,
    engineVersion,
    runId,
    outputPlasmidId,
    contentFingerprint,
  }));

  return deepFreeze({
    schemaVersion: NATIVE_CLONING_RECORD_SCHEMA_VERSION,
    kind: "native-cloning-operation" as const,
    operation: input.operation,
    engineVersion,
    runId,
    computedAt: normalizeTimestamp(input.computedAt),
    outputPlasmidId,
    sources,
    parameters,
    result,
    contentFingerprint,
    runWitness,
    report,
  }) as NativeCloningRun<Parameters, Result>;
}

/**
 * Build a bounded save plan. The callback creates the ordinary workbench note
 * while this coordinator supplies durable native provenance for its initial
 * atomic create.
 */
export function prepareNativeCloningSavePlan(
  run: NativeCloningRun,
  rawName: string,
  namingOptions: GeneratedOutputNameOptions,
  sourceSnapshots: readonly VaultPlasmidSourceSnapshot[],
  buildBody: (context: NativeCloningBodyContext) => string,
): NativeCloningSavePlan {
  const snapshots = [...sourceSnapshots];
  for (const snapshot of snapshots) if (run.operation !== "pcr") assertNoMultipartTransform(snapshot.plasmid);
  const state: MutablePlanState = {};
  const sourceByOriginalPath = new Map(snapshots.map((snapshot) => [snapshot.path, snapshot]));
  const outputOptions = cloningProductNamingOptions(snapshots[0]?.path, namingOptions);
  const baseNaming = generatedOutputName(unoccupiedNamingApp(), rawName, outputOptions);

  const candidateFor = (attempt: number): NativeOutputCandidate => {
    const naming = nativeOutputCandidateName(baseNaming, attempt);
    const originalRecord = buildNativeCloningOperationRecord(run, naming);
    const sources = run.sources.map((source) => {
      if (!("path" in source)) return source;
      const snapshot = sourceByOriginalPath.get(source.path);
      return snapshot ? { ...source, path: snapshot.path, id: snapshot.id, revision: snapshot.revision, source: snapshot.revision } : source;
    });
    // The witness fingerprints the reviewed run. Keep its original bindings
    // beside the current save bindings whenever a prose edit or rename lands.
    const rebound = canonicalJson(sources) !== canonicalJson(run.sources);
    const record: NativeCloningOperationRecord = rebound ? deepFreeze({
      ...originalRecord, sources, reviewedSources: run.sources,
      report: { ...run.report,
        sourceNotePaths: (run.report.sourceNotePaths ?? []).map((path) => sourceByOriginalPath.get(path)?.path ?? path),
        ...(run.report.subject ? { subject: { ...run.report.subject,
          ...(run.report.subject.path ? { path: sourceByOriginalPath.get(run.report.subject.path)?.path ?? run.report.subject.path } : {}),
        } } : {}),
        inputs: run.report.inputs?.map((metric) => ({ ...metric,
          value: typeof metric.value === "string" ? sourceByOriginalPath.get(metric.value)?.path ?? metric.value : metric.value,
        })),
      },
    }) : originalRecord;
    const context: NativeCloningBodyContext = {
      naming,
      record,
      frontmatter: nativeCloningFrontmatter(record),
      recordSection: renderNativeCloningOperationRecord(record),
    };
    return { naming, record, body: compactCloningProductNote(buildBody(context)) };
  };

  return {
    run,
    rawName,
    namingOptions: outputOptions,
    sourceSnapshots: snapshots,
    buildBody,
    async markPostSaveState(app, file): Promise<void> {
      const source = await app.vault.read(file);
      const initial = state.initialOutput;
      const accepted = initial != null
        && initial.path === file.path
        && hasOnlyExpectedPostSaveEnrichment(initial.source, source, run);
      if (!accepted) {
        throw new NativeCloningOutputChangedError(file.path, run.runId);
      }
      state.acceptedOutput = Object.freeze({ file, path: file.path, source });
    },
    // Private closure state belongs to this exact preview plan. A new preview
    // receives a fresh run id rather than borrowing a previous intent.
    async __createOrReuse(app: App, assertInputsCurrent?: () => void): Promise<NativeCloningSaveResult> {
      return createOrReuseWithinRunLock(app, run, snapshots, candidateFor, state, assertInputsCurrent);
    },
  } as InternalNativeCloningSavePlan;
}

/**
 * Create one output or reuse the exact result of this same preview run.
 *
 * This is separate from `createGeneratedOutputFile` because a durable result
 * needs to recognize a prior successful create before treating a duplicate
 * click as a name collision. It uses the same bounded candidate behavior and
 * source guard without widening existing callers' semantics. Same-run reuse
 * is limited to the in-memory preview plan; a reopened result is evidence to
 * read and review, never an instruction to overwrite or repair its output.
 */
export async function createOrReuseNativeCloningOutput(
  app: App,
  plan: NativeCloningSavePlan,
  assertInputsCurrent?: () => void,
): Promise<NativeCloningSaveResult> {
  const internal = plan as Partial<InternalNativeCloningSavePlan>;
  if (!internal.__createOrReuse) {
    throw new Error("Native cloning save plan was not created by prepareNativeCloningSavePlan.");
  }
  return withVaultPathLocks(
    app.vault as unknown as object,
    [vaultPathLockKey(`.molbio-native-runs/${plan.run.runId}`)],
    () => internal.__createOrReuse!(app, assertInputsCurrent),
  );
}

export function buildNativeCloningOperationRecord(
  run: NativeCloningRun,
  naming: GeneratedOutputName,
): NativeCloningOperationRecord {
  return deepFreeze({
    schemaVersion: NATIVE_CLONING_RECORD_SCHEMA_VERSION,
    kind: "native-cloning-operation" as const,
    state: "saved" as const,
    reviewState: "unreviewed" as const,
    operation: run.operation,
    engineVersion: run.engineVersion,
    runId: run.runId,
    runWitness: run.runWitness,
    contentFingerprint: run.contentFingerprint,
    computedAt: run.computedAt,
    output: {
      plasmidId: run.outputPlasmidId,
      displayName: naming.displayName,
      filePath: naming.filePath,
      provenanceName: naming.provenanceName,
    },
    sources: run.sources,
    parameters: run.parameters,
    result: run.result,
    report: run.report,
  });
}

function nativeEngineVersionForOperation(
  operation: NativeCloningOperation,
): NativeCloningEngineVersion {
  if (operation === "pcr") return NATIVE_PCR_ENGINE_VERSION;
  return operation === "gibson"
    ? NATIVE_GIBSON_ENGINE_VERSION
    : NATIVE_GOLDEN_GATE_ENGINE_VERSION;
}

export function nativeCloningFrontmatter(
  record: NativeCloningOperationRecord,
): Readonly<Record<string, string>> {
  return Object.freeze({
    "molbio-native-operation": record.operation,
    "molbio-native-operation-state": record.state,
    "molbio-native-run-id": record.runId,
    "molbio-native-run-witness": record.runWitness,
    "molbio-native-content-fingerprint": record.contentFingerprint,
  });
}

/** Render the readable, complete native result record after the plasmid note. */
export function renderNativeCloningOperationRecord(record: NativeCloningOperationRecord): string {
  const json = JSON.stringify(record, null, 2);
  const fence = "`".repeat(Math.max(3, ...[...json.matchAll(/`+/g)].map((match) => match[0].length + 1)));
  const title = record.operation === "pcr"
    ? "PCR result"
    : record.operation === "gibson"
      ? "Gibson result"
      : "Golden Gate result";
  const inputMetrics = renderReportMetrics(record.report.inputs);
  const outputMetrics = renderReportMetrics(record.report.outputs);
  const warnings = (record.report.warnings ?? [])
    .map((warning) => String(warning).replace(/\s+/g, " ").trim())
    .filter((warning) => warning.length > 0);
  return [
    `## ${title}`,
    "",
    reportSummary(record.report.summary),
    "",
    `- Computation: ${record.report.status}`,
    `- Computed: ${new Date(record.computedAt).toLocaleString()}`,
    `- Persistence: ${record.state}`,
    "- Scientific review: unreviewed",
    `- Engine: ${record.engineVersion}`,
    ...(inputMetrics.length > 0 ? ["", "### Inputs", "", ...inputMetrics] : []),
    ...(outputMetrics.length > 0 ? ["", "### Output", "", ...outputMetrics] : []),
    ...(record.report.sections ?? []).flatMap((section) => {
      const product = record.result.product as Plasmid | undefined;
      const binding = record.operation === "gibson" && section.title === "Junctions" && product?.sequence && Array.isArray(product.features)
        ? ["", `<!-- molbio-gibson-frame-v2: ${nativeGibsonFrameConstructHash(product)} -->`] : [];
      return ["", `### ${reportSummary(section.title)}`, "", section.body, ...binding];
    }),
    ...(warnings.length > 0 ? ["", "### Warnings", "", ...warnings.map((warning) => `- ${warning}`)] : []),
    "",
    "### Complete evidence",
    "",
    fence + "json",
    json,
    fence,
    "",
  ].join("\n");
}

// Read by gibson.ts expressionWarnings -> bio.ts CDS translation, and by
// multipart.ts joined-CDS translation. Bind trans_splicing as an explicit
// coding-context flag too. The reader-enumeration test
// checks this list independently against the translation implementations.
const GIBSON_FRAME_QUALIFIERS = new Set([
  "codon_start", "transl_table", "transl_except", "exception", "ribosomal_slippage",
  "trans_splicing", "pseudo", "pseudogene", "codon", "translation", "molbio_malformed_qualifier",
]);

/** Bind all coding inputs, including import/clipping boundary bindings, while
 * excluding feature names, colours, IDs, prose and unrelated qualifiers.
 * Explicit YAML phase is included too, even though the model parser omits it. */
export function nativeGibsonFrameConstructHash(plasmid: Plasmid, phases?: readonly unknown[]): string {
  const codingQualifier = (q: readonly unknown[]) => typeof q[0] === "string" && GIBSON_FRAME_QUALIFIERS.has(q[0].trim().toLowerCase());
  const codingNotes = (notes: string | undefined) => {
    const material = (notes ?? "").split(/\r?\n/).flatMap(line => {
      if (line.startsWith("[GenBank coding context: ") || line.startsWith("[MolBio clipped CDS: ")
        || line.startsWith("[GenBank malformed qualifier: ")) return [line];
      const match = line.match(/^\[GenBank qualifier: (.+)\]$/);
      if (match) try {
        const q: unknown = JSON.parse(match[1]);
        // Keep the reader's permissive tuple shape for legacy metadata.
        if (Array.isArray(q) && codingQualifier(q)) return [JSON.stringify(q)];
      } catch { /* Bind malformed lines when CDS translation recognizes their key. */ }
      return hasCdsCodingQualifierPrefix(line) ? [line] : [];
    });
    const exception = unsupportedGenBankCdsQualifier(notes);
    if (exception?.archived) material.push(JSON.stringify(["archived", exception.key, exception.value]));
    return material;
  };
  return sha256HexFromString(canonicalJson({
    sequence: plasmid.sequence,
    length: plasmid.length,
    topology: plasmid.topology,
    cds: plasmid.features.flatMap((feature, i) => String(feature.type).trim().toLowerCase() === "cds" ? [{
      type: feature.type, start: feature.start, end: feature.end, strand: feature.strand,
      phase: (phases ? phases[i] : (feature as typeof feature & { phase?: unknown }).phase) ?? null,
      codingSourceLength: feature.codingSourceLength ?? null,
      codingNotes: codingNotes(feature.notes),
      // Even a misplaced/malformed import marker makes the start unknown.
      hasCodingContext: !!feature.notes?.includes("[GenBank coding context: "),
    }] : []),
    joinedCds: (plasmid.multipart?.features ?? []).flatMap(feature => feature.key.trim().toLowerCase() === "cds" ? [{
      type: feature.key, strand: feature.strand, parts: feature.parts,
      partStrands: feature.partStrands ?? null,
      qualifiers: feature.qualifiers.filter(codingQualifier),
    }] : []),
  }));
}

/** Decode only the escapes emitted by gibsonJunctionTable, never Markdown or HTML. */
function savedGibsonJunctionRows(body: string): string[][] {
  return body.split(/\r?\n/).filter(line => /^\|\s*\d+\s*\|/.test(line)).map(line =>
    (line.match(/(?:\\.|[^|])+/g) ?? []).map(cell => cell.trim().replace(/<!-- -->/g, "")
      .replace(/\\([\\[\]()!`*_<>&|:@.])/g, "$1")));
}

/** Reading view and Live Preview retain bound frame results. Changed constructs
 * refresh geometry only; the original expression checks cannot be rerun here. */
export function refreshNativeGibsonJunctionTables(el: HTMLElement, ctx: MarkdownPostProcessorContext): void {
  const tables = Array.from(el.querySelectorAll<HTMLTableElement>("table"));
  if (el.matches("table")) tables.unshift(el as HTMLTableElement);
  for (const table of tables) {
    if (JSON.stringify(Array.from(table.querySelectorAll("thead th")).map(cell => cell.textContent?.trim())) !== JSON.stringify(GIBSON_JUNCTION_TABLE_HEADERS)) continue;
    const source = (ctx.getSectionInfo(table) ?? ctx.getSectionInfo(el))?.text;
    if (!source) continue;
    // Native records use a lengthened fence when a captured name has backticks.
    let record: NativeCloningOperationRecord | undefined;
    for (const match of source.matchAll(/^(`{3,})json[ \t]*\r?\n([\s\S]*?)^\1[ \t]*$/gm)) {
      try {
        const value = JSON.parse(match[2]);
        if (value?.kind === "native-cloning-operation" && value.operation === "gibson" && value.state === "saved") record = value;
      } catch { /* Other JSON blocks are not native records. */ }
    }
    if (!record) continue;
    const noticeClass = "molbio-gibson-junction-recalculated";
    const previousNotice = table.previousElementSibling?.classList.contains(noticeClass) ? table.previousElementSibling : null;
    const sectionBody = (Array.isArray(record.report?.sections) ? record.report.sections : []).find(section => section?.title === "Junctions")?.body;
    const savedRows = savedGibsonJunctionRows(typeof sectionBody === "string" ? sectionBody : "");
    const binding = source.match(/^<!-- molbio-gibson-frame-v(\d+): ([^\r\n]*?) -->\r?$/m);
    // Hashless GB2/GB2b tables remain historical, with their saved cells intact.
    let rows = savedRows;
    let changed = true;
    if (binding) try {
      const block = extractPlasmidBlockBody(source);
      const parsed = parsePlasmidBlock(block);
      const original = parsePlasmidBlock(JSON.stringify(record.result.product));
      if (!parsed.ok || !original.ok || !parsed.plasmid.sequence || !original.plasmid.sequence) throw new Error("Invalid product");
      const current = parsed.plasmid, saved = original.plasmid;
      const raw = parseYaml(block.replace(/(\bstrand\s*:\s*)([+-])(?=\s*[,}])/g, '$1"$2"'));
      // The v1 binding omitted coding dependencies, so even an exact old match
      // cannot establish that its saved frame verdict still applies.
      changed = binding[1] !== "2" || nativeGibsonFrameConstructHash(current, (raw.features ?? []).map((feature: { phase?: unknown }) => feature.phase)) !== binding[2];
      if (changed) {
        const junctions = record.result.junctions as AssemblyJunction[];
        if (!Array.isArray(junctions) || !junctions.every(j => j && Number.isSafeInteger(j.position) && j.position >= 1 && j.position <= saved.length
          && Number.isSafeInteger(j.overlapLength) && j.overlapLength > 0 && j.overlapLength <= saved.length)) throw new Error("Invalid junctions");
        const sameDna = current.sequence === saved.sequence && current.topology === saved.topology;
        const read = (p: Plasmid, start: number, count: number) => {
          const at = ((start % p.length) + p.length) % p.length;
          return (p.sequence! + p.sequence!).slice(at, at + count);
        };
        const uniqueAt = (text: string): number => {
          const circle = current.sequence! + current.sequence!;
          const at = circle.indexOf(text);
          const next = circle.indexOf(text, at + 1);
          return at < 0 || at >= current.length || next >= 0 && next < current.length ? -1 : at;
        };
        rows = junctions.map((junction, i) => {
          let position = junction.position;
          if (!sameDna) {
            // Locate a moved seam by its two flanks, or by intact unique overlap.
            // If neither survives, do not assert old coordinates or a frame pass.
            const flank = Math.min(16, saved.length - junction.overlapLength);
            const left = flank > 0 ? uniqueAt(read(saved, position - flank, flank)) : -1;
            const right = flank > 0 ? uniqueAt(read(saved, position + junction.overlapLength, flank)) : -1;
            const at = left >= 0 && right === (left + flank + junction.overlapLength) % current.length
              ? (left + flank) % current.length : uniqueAt(read(saved, position, junction.overlapLength));
            if (at < 0 || junction.overlapLength > current.length
              || current.topology !== "circular" && (at === 0 || at + junction.overlapLength > current.length)) {
              return [String(i + 1), "—", "—", "—", "not rechecked"];
            }
            position = at || current.length;
          }
          const overlap = read(current, position, junction.overlapLength);
          const tm = sameDna ? junction.tm
            : /^[ACGT]{2,}$/i.test(overlap) ? tmNearestNeighbor(overlap) : undefined;
          return [String(i + 1), String(position), String(junction.overlapLength), tm?.toFixed(1) ?? "—", "not rechecked"];
        });
      }
    } catch {
      changed = true;
      rows = [["—", "—", "—", "—", "not rechecked"]];
    }
    const body = table.ownerDocument.createElement("tbody");
    for (const values of rows) {
      const row = body.insertRow();
      for (const value of values) row.insertCell().textContent = value.replace(/[\r\n]+/g, " ");
    }
    for (const old of Array.from(table.tBodies)) old.remove();
    table.append(body);
    if (changed) {
      const notice = previousNotice ?? table.ownerDocument.createElement("p");
      notice.className = noticeClass;
      notice.textContent = "Frame results not rechecked: the construct changed after it was saved.";
      if (!previousNotice) table.before(notice);
    } else previousNotice?.remove();
  }
}

async function createOrReuseWithinRunLock(
  app: App,
  run: NativeCloningRun,
  snapshots: readonly VaultPlasmidSourceSnapshot[],
  candidateFor: (attempt: number) => NativeOutputCandidate,
  state: MutablePlanState,
  assertInputsCurrent?: () => void,
): Promise<NativeCloningSaveResult> {
  assertKnownOutputStillAtRecordedPath(app, state, run);
  let lastCollision: unknown = null;
  for (let attempt = 0; attempt < MAX_NATIVE_OUTPUT_ATTEMPTS; attempt++) {
    assertInputsCurrent?.();
    // Reuse retains its original ownership checks; new writes bind the
    // current source path/revision before serializing the candidate.
    let candidate = candidateFor(attempt);
    const existing = app.vault.getAbstractFileByPath(candidate.naming.filePath);
    if (existing instanceof TFile) {
      if (!state.initialOutput) {
        await assertVaultPlasmidSourcesCurrent(app, snapshots);
        candidate = candidateFor(attempt);
      }
      const source = await app.vault.read(existing);
      assertInputsCurrent?.();
      // A vault read can yield while a user renames, deletes, or replaces the
      // preview-owned file. Recheck its live identity before treating those
      // bytes as a reusable result.
      assertKnownOutputStillAtRecordedPath(app, state, run);
      if (
        existing.path !== candidate.naming.filePath
        || app.vault.getAbstractFileByPath(candidate.naming.filePath) !== existing
      ) {
        if (state.initialOutput?.file === existing || state.acceptedOutput?.file === existing) {
          throw new NativeCloningOutputChangedError(candidate.naming.filePath, run.runId);
        }
        lastCollision = new Error(`File changed path while reading: ${candidate.naming.filePath}`);
        continue;
      }
      if (source === candidate.body) {
        const exact = Object.freeze({ file: existing, path: existing.path, source });
        state.initialOutput = exact;
        state.acceptedOutput = exact;
        return { file: existing, naming: candidate.naming, reused: true, collisionRetries: attempt };
      }
      // This path is already owned by this preview. Any bytes that are not
      // the initial candidate or the explicitly accepted enrichment are an
      // edit, even if the run markers were removed to resemble an unrelated
      // filename collision.
      if (
        state.initialOutput?.path === existing.path
        && state.initialOutput.file === existing
      ) {
        if (
          state.acceptedOutput?.path === existing.path
          && state.acceptedOutput.file === existing
          && state.acceptedOutput.source === source
          && sourceCarriesRunWitness(source, run)
        ) {
          return { file: existing, naming: candidate.naming, reused: true, collisionRetries: attempt };
        }
        throw new NativeCloningOutputChangedError(existing.path, run.runId);
      }
      if (
        state.acceptedOutput?.path === existing.path
        && state.acceptedOutput.file === existing
        && state.acceptedOutput.source === source
        && sourceCarriesRunWitness(source, run)
      ) {
        return { file: existing, naming: candidate.naming, reused: true, collisionRetries: attempt };
      }
      if (sourceCarriesRunWitness(source, run)) {
        throw new NativeCloningOutputChangedError(existing.path, run.runId);
      }
      lastCollision = new Error(`File already exists: ${candidate.naming.filePath}`);
      continue;
    }
    if (existing) {
      lastCollision = new Error(`Path already exists: ${candidate.naming.filePath}`);
      continue;
    }

    for (const snapshot of snapshots) if (run.operation !== "pcr") assertNoMultipartTransform(snapshot.plasmid);
    await ensureGeneratedOutputFolder(app, candidate.naming.filePath.split("/").slice(0, -1).join("/"));
    await assertVaultPlasmidSourcesCurrent(app, snapshots);
    assertInputsCurrent?.();
    candidate = candidateFor(attempt);
    let file: TFile;
    try { file = await app.vault.create(candidate.naming.filePath, candidate.body); }
    catch (err) {
      if (!isVaultCreateCollisionError(err)) throw err;
      lastCollision = err;
      continue;
    }
    await cancelChangedCloningOutput(app, file, candidate.naming.filePath, candidate.body, async () => {
      await assertVaultPlasmidSourcesCurrent(app, snapshots);
      assertInputsCurrent?.();
    }, snapshots);
    const savedBody = await promoteCloningProductPrivacy(app, file, candidate.naming.filePath, candidate.body,
      run.report.isPrivate === true || snapshots.some((snapshot) => snapshot.isPrivate));
    const exact = Object.freeze({ file, path: file.path, source: savedBody });
    state.initialOutput = exact;
    state.acceptedOutput = exact;
    return { file, naming: candidate.naming, reused: false, collisionRetries: attempt };
  }

  throw new Error(
    `Unable to create or reuse a native cloning result after repeated path collisions: ${
      lastCollision instanceof Error ? lastCollision.message : String(lastCollision ?? "unknown collision")
    }`,
  );
}

/** A preview-owned result was moved, deleted, or replaced: never make a sibling duplicate. */
function assertKnownOutputStillAtRecordedPath(
  app: App,
  state: MutablePlanState,
  run: NativeCloningRun,
): void {
  const known = state.initialOutput;
  if (!known) return;
  if (
    known.file.path !== known.path
    || app.vault.getAbstractFileByPath(known.path) !== known.file
  ) {
    throw new NativeCloningOutputChangedError(known.path, run.runId);
  }
}

function nativeOutputCandidateName(base: GeneratedOutputName, attempt: number): GeneratedOutputName {
  if (attempt === 0) return base;
  // Add the differentiating suffix after `fileStemMax` truncation. Appending
  // to rawName first can truncate every retry back to the same path.
  const suffix = `-${attempt + 1}`;
  const dot = base.filePath.lastIndexOf(".");
  const filePath = dot > 0
    ? `${base.filePath.slice(0, dot)}${suffix}${base.filePath.slice(dot)}`
    : `${base.filePath}${suffix}`;
  return {
    ...base,
    fileStem: `${base.fileStem}${suffix}`,
    filePath,
    truncated: true,
  };
}

const POST_SAVE_MUTABLE_FRONTMATTER_KEYS = new Set([
  // `logActivity` updates these compact index fields while appending its
  // event block to the note body. Legacy provenance fields stay mutable so
  // old notes and concurrent migrations keep their existing data.
  "molbio-activity-count",
  "molbio-last-activity",
  "molbio-provenance-note",
  "activity",
]);

/**
 * Activity and metadata helpers may enrich frontmatter after atomic create.
 * They must never turn an arbitrary concurrent body edit into trusted bytes:
 * the complete non-frontmatter result record, plasmid block, and sequence
 * must remain byte-for-byte equal to the initial candidate, while only known
 * activity index fields may differ in frontmatter.
 */
function hasOnlyExpectedPostSaveEnrichment(
  initialSource: string,
  currentSource: string,
  run: NativeCloningRun,
): boolean {
  const initial = splitFrontmatter(initialSource);
  const current = splitFrontmatter(currentSource);
  if (!initial || !current || !hasOnlyActivityAppendix(initial.body, current.body)) return false;
  if (!frontmatterCarriesRunWitness(readCloningNoteMetadata(currentSource, current.frontmatter), run)) return false;
  const keys = new Set([...Object.keys(initial.frontmatter), ...Object.keys(current.frontmatter)]);
  for (const key of keys) {
    if (POST_SAVE_MUTABLE_FRONTMATTER_KEYS.has(key)) continue;
    if (canonicalJson(initial.frontmatter[key]) !== canonicalJson(current.frontmatter[key])) return false;
  }
  return true;
}

function hasOnlyActivityAppendix(initial: string, current: string): boolean {
  if (initial === current) return true;
  const prefix = initial.trimEnd();
  if (!current.startsWith(prefix)) return false;
  const suffix = current.slice(prefix.length).trim();
  const lines = suffix.split(/\r?\n/);
  if (lines.shift() !== "> [!info]- MolBio activity" || lines.some((line) => !line.startsWith("> "))) return false;
  const opening = lines.indexOf("> ```molbio-activity-v1");
  if (opening < 0 || lines[lines.length - 1] !== "> ```") return false;
  if (lines.slice(0, opening).some((line) => !line.startsWith("> - [molbio-event:"))) return false;
  try {
    const block = JSON.parse(lines.slice(opening + 1, -1).map((line) => line.slice(2)).join("\n"));
    return isRecord(block) && block.version === 1 && Array.isArray(block.events);
  } catch {
    return false;
  }
}

function frontmatterCarriesRunWitness(
  frontmatter: Record<string, unknown>,
  run: NativeCloningRun,
): boolean {
  return frontmatter["molbio-native-operation"] === run.operation
    && frontmatter["molbio-native-operation-state"] === "saved"
    && frontmatter["molbio-native-run-id"] === run.runId
    && frontmatter["molbio-native-run-witness"] === run.runWitness
    && frontmatter["molbio-native-content-fingerprint"] === run.contentFingerprint;
}

function sourceCarriesRunWitness(source: string, run: NativeCloningRun): boolean {
  const parsed = splitFrontmatter(source);
  return parsed != null && frontmatterCarriesRunWitness(readCloningNoteMetadata(source, parsed.frontmatter), run);
}

function splitFrontmatter(source: string): { frontmatter: Record<string, unknown>; body: string } | null {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return null;
  try {
    const parsed = parseYaml(match[1]) ?? {};
    if (!isRecord(parsed)) return null;
    return { frontmatter: parsed, body: source.slice(match[0].length) };
  } catch {
    return null;
  }
}

function reportSummary(value: string): string {
  return String(value ?? "").replace(/\s+/g, " ").trim() || "No summary was recorded.";
}

function renderReportMetrics(
  metrics: readonly OperationReportMetric[] | undefined,
): string[] {
  return (metrics ?? []).slice(0, 5).map((metric) => {
    const label = String(metric.label ?? "Metric").replace(/\s+/g, " ").trim() || "Metric";
    const value = String(metric.value ?? "—").replace(/\s+/g, " ").trim();
    const unit = metric.unit ? ` ${String(metric.unit).replace(/\s+/g, " ").trim()}` : "";
    return `- ${label}: ${value}${unit}`;
  });
}

function unoccupiedNamingApp(): App {
  return { vault: { getAbstractFileByPath: () => null } } as unknown as App;
}

function canonicalClone<T>(value: T): T {
  return JSON.parse(canonicalJson(value)) as T;
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return value;
}

function sha256(value: string): string {
  return `sha256:${sha256HexFromString(value)}`;
}

function cleanId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function normalizeTimestamp(value: unknown): string {
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  return new Date().toISOString();
}

function isVaultCreateCollisionError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /\bEEXIST\b|already exists|file exists|folder exists|path exists/i.test(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
