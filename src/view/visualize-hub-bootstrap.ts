/**
 * visualize-hub-bootstrap.ts — Wire-up helper that opens the unified
 * `VisualizeHubModal` with per-tab, cached vault-data loaders.
 *
 * Mirrors the Connections Center bootstrap pattern:
 *   1. Resolve the active note path (or use the override).
 *   2. Read the active note's `molbio-kind` from frontmatter cache.
 *   3. Create cached/in-flight-deduplicated loaders for Connections, Lineage,
 *      and Knowledge. No vault-wide collector runs during bootstrap.
 *   4. Resolve the default tab from the active note's kind.
 *   5. Construct + open the hub. Its initial tab invokes only its own loader.
 */

import { App, TFile } from "obsidian";
import { notify } from "../util/notify";
import {
  VisualizeHubModal,
  type VisualizeHubModalPlugin,
  type VisualizeTabId,
  type HubContext,
  type HubConnectionsData,
  type HubDataLoaders,
  type HubStrategySeed,
  type HubCollectorResult,
  type HubLoadDiagnostic,
  type HubLoadState,
} from "./visualize-hub-modal";
import {
  collectVaultFacts,
  buildSimilaritySliceFromMatrix,
  emptyVaultFacts,
  type ConnectionsVaultFacts,
} from "../connections-vault-facts";
import { graphIndex } from "../molbio-graph-index";
import { similarityIndex } from "../similarity-index";
import { StructuralSimilarityPostings } from "../similarity-compute";
import type { SimilarityGraph } from "../plasmid/similarity-graph";
import { sequenceNoteDepKind, type ConstructDepKind, type ConstructDepNote } from "../construct-deps";
import { isRepairStubFrontmatter } from "../notebook-repair-policy";
import { readCloningNoteMetadata } from "../cloning-note-metadata";
import { resolveActivePlasmidFile } from "./active-plasmid-file";
import {
  PARENT_KEYS,
  PRIMER_KEYS,
  OP_INPUT_KEYS,
  OP_OUTPUT_KEYS,
  SOURCE_KEYS,
  KIND_KEYS,
  OPERATION_KEYS,
} from "../molbio-relation-keys";
// Collectors for the tab loaders.
import { collectFreshNotebookFacts } from "../notebook-graph-facts";
import type { NotebookNoteFact } from "../notebook-graph";
import type { ProvenanceEvent } from "../notebook-provenance-timeline";
import type { AssemblyMethod } from "../notebook-canvas-strategy";
import { parsePlasmidBlock } from "../plasmid/parse";
import { extractFirstPlasmidBlock } from "../vault-utils";
import { isDefaultScopePath, vaultExportRoots } from "../vault-scope";
import { isLabelOnlySource } from "./lineage-source-labels";

export interface OpenVisualizeHubOptions {
  /** Override the target path resolution (e.g. open the hub for a specific note). */
  targetPath?: string;
  /** Override the default tab choice (used by per-tab palette commands). */
  initialTab?: VisualizeTabId;
}

/**
 * Public entry point. Void-returning to match Obsidian command callback
 * expectations; the actual work is delegated to `runOpen`.
 */
export function openVisualizeHub(
  app: App,
  plugin?: VisualizeHubModalPlugin | null,
  options: OpenVisualizeHubOptions = {},
): void {
  void runOpen(app, plugin ?? null, options);
}

async function runOpen(
  app: App,
  plugin: VisualizeHubModalPlugin | null,
  options: OpenVisualizeHubOptions,
): Promise<void> {
  try {
    const targetPath = options.targetPath ?? resolveActiveNotePath(app);
    const activeNoteKind = targetPath ? readActiveNoteKind(app, targetPath) : "";
    const strategySeed = await buildStrategySeed(app, targetPath, activeNoteKind);

    const initialTab = options.initialTab
      ?? resolveDefaultTab(activeNoteKind, targetPath);

    const ctx: HubContext = {
      targetPath,
      activeNoteKind,
      dataLoaders: createVisualizeHubDataLoaders(app, undefined, {
        lineageTargetPath: targetPath,
      }),
      // The provenance bootstrap scans every activity sidecar. Defer both its
      // module evaluation and the scan until the Provenance tab is selected.
      provenanceEvents: null,
      provenanceKnownPaths: [],
      strategySeed,
    };

    const hub = new VisualizeHubModal(app, plugin, ctx, initialTab);
    hub.open();
  } catch (err) {
    notify.error("Could not open Graphs and lineage", err);
  }
}

export interface VisualizeHubCollectorDependencies {
  loadVaultFacts(app: App): Promise<ReturnType<typeof emptyVaultFacts> | HubCollectorResult<ReturnType<typeof emptyVaultFacts>>>;
  loadSimilaritySlice(app: App, targetPath: string): Promise<SimilarityGraph | null | HubCollectorResult<SimilarityGraph | null>>;
  loadConstructDepNotes(app: App, targetPath: string): Promise<readonly ConstructDepNote[] | HubCollectorResult<readonly ConstructDepNote[]>>;
  loadNotebookNoteFacts(app: App): Promise<readonly NotebookNoteFact[] | HubCollectorResult<readonly NotebookNoteFact[]>>;
  /** Optional, so a dependency set that omits it still works; the production default supplies it. */
  loadProvenanceEvents?(app: App): Promise<readonly ProvenanceEvent[] | HubCollectorResult<readonly ProvenanceEvent[]>>;
}

const DEFAULT_COLLECTOR_DEPENDENCIES: VisualizeHubCollectorDependencies = {
  loadVaultFacts: loadVaultFactsSafe,
  loadSimilaritySlice,
  loadConstructDepNotes: collectConstructDepNotesSafe,
  loadNotebookNoteFacts: collectNotebookFactsSafe,
  loadProvenanceEvents: loadProvenanceEventsSafe,
};

/**
 * Build the hub's per-tab data boundary. Each returned method memoizes the
 * exact promise while work is in flight and the settled value afterward.
 * Rejections are not sticky: a Retry action gets a fresh attempt.
 *
 * Dependencies are injectable so the scheduling and deduplication contract can
 * be verified without constructing Obsidian UI or scanning a real vault.
 */
export function createVisualizeHubDataLoaders(
  app: App,
  dependencies: VisualizeHubCollectorDependencies = DEFAULT_COLLECTOR_DEPENDENCIES,
  options: { lineageTargetPath?: string } = {},
): HubDataLoaders {
  // Connections, similarity and Provenance reuse the committed snapshot.
  // Knowledge and Lineage retain their broader collector scope and semantics.
  let committedFacts: ConnectionsVaultFacts | null = null;
  const committedResult = <T>(data: T): HubCollectorResult<T> => diagnosed(
    data,
    committedFacts?.partialErrors?.map((message) => ({ scope: "graphIndex", message })) ?? [],
  );
  const vaultFacts = createCachedAsyncLoader(
    () => committedFacts && dependencies === DEFAULT_COLLECTOR_DEPENDENCIES
      ? Promise.resolve(committedResult(committedFacts))
      : dependencies.loadVaultFacts(app),
  );
  const lineage = createCachedAsyncLoader(
    () => dependencies.loadConstructDepNotes(app, options.lineageTargetPath ?? ""),
  );
  const knowledge = createCachedAsyncLoader(
    () => dependencies.loadNotebookNoteFacts(app),
  );
  const provenance = dependencies.loadProvenanceEvents
    ? createCachedAsyncLoader(() => committedFacts && dependencies === DEFAULT_COLLECTOR_DEPENDENCIES
      ? Promise.resolve(committedResult(committedFacts.provenanceEvents))
      : dependencies.loadProvenanceEvents!(app))
    : null;
  const similarityByTarget = new Map<string, CachedAsyncLoader<SimilarityGraph | null>>();
  const connectionsByTarget = new Map<string, CachedAsyncLoader<HubConnectionsData>>();
  let lastConnectionTarget = "";
  let similarityFacts: ConnectionsVaultFacts | null = null;
  let similarityPostings: StructuralSimilarityPostings | null = null;
  let similarityNotes = new Map<string, ConnectionsVaultFacts["lineageNotes"][number]>();

  const similarityFromCommit = (facts: ConnectionsVaultFacts, targetPath: string): SimilarityGraph | null => {
    if (facts !== similarityFacts) {
      const next = new Map(facts.lineageNotes.map((note) => [note.path, note]));
      const changed = new Set([...similarityNotes.keys(), ...next.keys()].filter(
        (path) => similarityNotes.get(path) !== next.get(path),
      ));
      // Reuse the shared scorer's per-file postings. No metadata-cache read or
      // second index generation can race ahead of/behind this graph commit.
      similarityPostings = similarityPostings
        ? similarityPostings.copyAndUpdate(facts, changed)
        : StructuralSimilarityPostings.fromFacts(facts);
      similarityNotes = next;
      similarityFacts = facts;
    }
    const neighbors = similarityPostings!.matrix().neighbors.get(targetPath);
    return neighbors?.length ? buildSimilaritySliceFromMatrix(neighbors, targetPath) : null;
  };

  const similarityForTarget = (targetPath: string): CachedAsyncLoader<SimilarityGraph | null> => {
    let load = similarityByTarget.get(targetPath);
    if (!load) {
      load = createCachedAsyncLoader(() => committedFacts && dependencies === DEFAULT_COLLECTOR_DEPENDENCIES
        ? Promise.resolve(committedResult(similarityFromCommit(committedFacts, targetPath)))
        : dependencies.loadSimilaritySlice(app, targetPath));
      similarityByTarget.set(targetPath, load);
    }
    return load;
  };

  const connectionsForTarget = (targetPath: string): CachedAsyncLoader<HubConnectionsData> => {
    let load = connectionsByTarget.get(targetPath);
    if (!load) {
      load = createCachedAsyncLoader(async () => {
        const similarity = targetPath ? similarityForTarget(targetPath) : null;
        const [factsResult, similarityResult] = await Promise.allSettled([
          vaultFacts(),
          similarity ? similarity() : Promise.resolve(null),
        ]);
        const failures = [factsResult, similarityResult].filter(
          (result): result is PromiseRejectedResult => result.status === "rejected",
        );
        if (failures.length === 2 || (failures.length === 1 && similarity === null)) {
          throw combineCollectorErrors("connections", failures.map((result) => result.reason));
        }

        const diagnostics: HubLoadDiagnostic[] = [];
        const loadedVaultFacts = factsResult.status === "fulfilled"
          ? factsResult.value
          : emptyVaultFacts();
        if (factsResult.status === "rejected") diagnostics.push(errorDiagnostic("vaultFacts", factsResult.reason));
        else diagnostics.push(...vaultFacts.state().diagnostics);
        const similaritySlice = similarityResult.status === "fulfilled"
          ? similarityResult.value
          : null;
        if (similarityResult.status === "rejected") diagnostics.push(errorDiagnostic("similarity", similarityResult.reason));
        else if (similarity) diagnostics.push(...similarity.state().diagnostics);
        return diagnosed({ vaultFacts: loadedVaultFacts, similaritySlice }, diagnostics);
      });
      connectionsByTarget.set(targetPath, load);
    }
    return load;
  };

  return {
    loadConnections: (targetPath) => {
      lastConnectionTarget = targetPath;
      return connectionsForTarget(targetPath)();
    },
    loadLineage: lineage,
    loadKnowledge: knowledge,
    invalidateMetadata(): void {
      lineage.reset();
      knowledge.reset();
    },
    invalidate(facts: ConnectionsVaultFacts): void {
      committedFacts = facts;
      vaultFacts.reset();
      lineage.reset();
      knowledge.reset();
      provenance?.reset();
      for (const loader of similarityByTarget.values()) loader.reset();
      for (const loader of connectionsByTarget.values()) loader.reset();
    },
    ...(provenance ? { loadProvenance: provenance } : {}),
    getLoadState(tab: VisualizeTabId): HubLoadState {
      if (tab === "connections") return connectionsByTarget.get(lastConnectionTarget)?.state() ?? okState();
      if (tab === "lineage") return lineage.state();
      if (tab === "knowledge") return knowledge.state();
      if (tab === "provenance") return provenance?.state() ?? okState();
      return okState();
    },
    async retry(tab: VisualizeTabId): Promise<void> {
      // After a live generation, retry the shared source rather than replaying
      // the same partial snapshot. Only an explicit Retry forces a rebuild.
      if (tab === "provenance" && committedFacts && dependencies === DEFAULT_COLLECTOR_DEPENDENCIES) {
        committedFacts = null;
        vaultFacts.reset();
        await forceRefreshIndex(graphIndex, app, "graph");
      }
      if (tab === "connections") {
        committedFacts = null;
        vaultFacts.reset();
        for (const loader of similarityByTarget.values()) loader.reset();
        for (const loader of connectionsByTarget.values()) loader.reset();
        // Force the existing per-App indexes through their public generation
        // guarded rebuild API so a retry cannot merely replay stale index or
        // per-file cache entries. Other vault App instances remain untouched.
        await refreshIndexesForRetry(app);
      } else if (tab === "lineage") {
        lineage.reset();
      } else if (tab === "knowledge") {
        knowledge.reset();
      } else if (tab === "provenance") {
        provenance?.reset();
      }
    },
  };
}

async function refreshIndexesForRetry(app: App): Promise<void> {
  await forceRefreshIndex(graphIndex, app, "graph");
  await forceRefreshIndex(similarityIndex, app, "similarity");
}

async function forceRefreshIndex(
  index: {
    getOrInit(app: App): Promise<unknown>;
    forceRebuild(): Promise<unknown>;
  },
  app: App,
  scope: string,
): Promise<void> {
  try {
    // Bind/reset the index to this App before forcing the generation bump.
    // The index implementations isolate their cache by App identity.
    await index.getOrInit(app);
    await index.forceRebuild();
  } catch (error) {
    // IndexBase may preserve its previous cache when a rebuild fails. Do not
    // mount that stale result as a successful retry; let the hub render an
    // actionable error and leave the next Retry attempt available.
    throw new Error(`Graphs and lineage: ${scope} retry refresh failed: ${formatError(error)}`);
  }
}

interface CachedAsyncLoader<T> {
  (): Promise<T>;
  reset(): void;
  state(): HubLoadState;
}

function createCachedAsyncLoader<T>(
  factory: () => Promise<T | HubCollectorResult<T>>,
): CachedAsyncLoader<T> {
  let cached: Promise<T> | null = null;
  let currentState: HubLoadState = okState();
  let generation = 0;
  const load = (() => {
    if (cached) return cached;
    const capturedGeneration = generation;
    cached = Promise.resolve()
      .then(factory)
      .then((result) => {
        const normalized = normalizeCollectorResult(result);
        if (capturedGeneration === generation) currentState = stateFromDiagnostics(normalized.diagnostics);
        return normalized.data;
      })
      .catch((err: unknown) => {
        if (capturedGeneration === generation) {
          cached = null;
          currentState = {
            status: "error",
            diagnostics: [errorDiagnostic("collector", err)],
          };
        }
        throw err;
      });
    return cached;
  }) as CachedAsyncLoader<T>;
  load.reset = () => {
    generation++;
    cached = null;
    currentState = okState();
  };
  load.state = () => currentState;
  return load;
}

function diagnosed<T>(data: T, diagnostics: readonly HubLoadDiagnostic[]): HubCollectorResult<T> {
  return {
    __hubCollectorResult: true,
    data,
    diagnostics: [...diagnostics],
  };
}

function normalizeCollectorResult<T>(value: T | HubCollectorResult<T>): {
  data: T;
  diagnostics: readonly HubLoadDiagnostic[];
} {
  if (
    value
    && typeof value === "object"
    && (value as HubCollectorResult<T>).__hubCollectorResult === true
  ) {
    const result = value as HubCollectorResult<T>;
    return { data: result.data, diagnostics: result.diagnostics };
  }
  return { data: value as T, diagnostics: [] };
}

function okState(): HubLoadState {
  return { status: "ok", diagnostics: [] };
}

function stateFromDiagnostics(diagnostics: readonly HubLoadDiagnostic[]): HubLoadState {
  return diagnostics.length > 0
    ? { status: "partial", diagnostics: [...diagnostics] }
    : okState();
}

function errorDiagnostic(scope: string, error: unknown): HubLoadDiagnostic {
  return {
    scope,
    message: error instanceof Error ? (error.message || error.name) : String(error),
  };
}

function combineCollectorErrors(scope: string, errors: readonly unknown[]): Error {
  const details = errors
    .map((error) => errorDiagnostic(scope, error).message)
    .filter((message) => message.length > 0);
  return new Error(
    `Graphs and lineage: ${scope} collection failed${details.length ? `: ${details.join("; ")}` : "."}`,
  );
}

function formatError(error: unknown): string {
  return error instanceof Error ? (error.message || error.name) : String(error);
}

/**
 * Active-note resolution mirrors the Connections Center heuristic — any
 * markdown file qualifies. When nothing is open we return "" so the hub
 * renders its vault-wide / welcome state for each tab.
 */
function resolveActiveNotePath(app: App): string {
  const file = resolveActivePlasmidFile(app);
  if (!file) return "";
  if (file.extension.toLowerCase() !== "md") return "";
  return file.path;
}

function readActiveNoteKind(app: App, path: string): string {
  const file = app.vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile)) return "";
  const fm = app.metadataCache.getFileCache(file)?.frontmatter as
    | Record<string, unknown>
    | undefined;
  if (!fm) return "";
  const candidate = fm["molbio-kind"];
  return typeof candidate === "string" ? candidate.toLowerCase() : "";
}

/**
 * Default tab per active-note kind: plasmid-like kinds open Lineage; protein, primer and part open
 * Connections; experiment, protocol and operation-report open Provenance; project opens the
 * Knowledge graph. With no target note the Knowledge graph opens.
 */
function resolveDefaultTab(
  activeNoteKind: string,
  targetPath: string,
): VisualizeTabId {
  if (!targetPath) return "knowledge";
  switch (activeNoteKind) {
    case "plasmid":
    case "construct":
    case "sample":
    case "material":
    case "stock":
      return "lineage";
    case "protein":
    case "primer":
    case "part":
      return "connections";
    case "experiment":
    case "protocol":
    case "operation-report":
      return "provenance";
    case "project":
      return "knowledge";
    default:
      return "connections";
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Pre-collection helpers for the tabs
// ────────────────────────────────────────────────────────────────────────────

function frontmatterAt(app: App, path: string): Record<string, unknown> | null {
  const file = app.vault.getAbstractFileByPath(path);
  return file instanceof TFile ? (app.metadataCache.getFileCache(file)?.frontmatter ?? null) as Record<string, unknown> | null : null;
}

async function collectNotebookFactsSafe(app: App): Promise<HubCollectorResult<readonly NotebookNoteFact[]>> {
  const paths = app.vault
    .getMarkdownFiles()
    .map((file) => file.path);
  const result = await collectFreshNotebookFacts(app, { paths });
  const diagnostics: HubLoadDiagnostic[] = [
    ...result.basenameCollisions.map((collision) => ({
      scope: "knowledge",
      message: `Basename collision remains unresolved for ${collision.key}: ${collision.paths.join(", ")}.`,
    })),
    ...result.ignoredSourceLabels.filter((ignored) => !isLabelOnlySource(frontmatterAt(app, ignored.path), ignored.sourceValue)).map((ignored) => ({
      scope: "knowledge",
      message: `Unresolved source label "${ignored.sourceValue}" was retained as a diagnostic.`,
      path: ignored.path,
    })),
  ];
  return diagnosed(result.facts, diagnostics);
}

/**
 * Strategy preview tab requires only the plasmid identity. We treat any
 * note with `molbio-kind` of plasmid / construct / sample / material /
 * stock as plasmid-like for the Strategy preview tab; the modal degrades
 * to its empty state if the user clears the target.
 */
async function buildStrategySeed(
  app: App,
  targetPath: string,
  activeNoteKind: string,
): Promise<HubStrategySeed | null> {
  if (!targetPath) return null;
  const PLASMID_LIKE: ReadonlySet<string> = new Set([
    "plasmid",
    "construct",
    "sample",
    "material",
    "stock",
  ]);
  if (!PLASMID_LIKE.has(activeNoteKind)) return null;
  const file = app.vault.getAbstractFileByPath(targetPath);
  if (!(file instanceof TFile)) return null;
  let fm = app.metadataCache.getFileCache(file)?.frontmatter as
    | Record<string, unknown>
    | undefined;
  // Golden Gate products record their parts in the body's cloning provenance block, or in
  // Properties on notes written in the older layout.
  if (fm && fm["assembly-system"] !== undefined && fm["assembly-parts"] === undefined) {
    try {
      fm = readCloningNoteMetadata(await app.vault.cachedRead(file), fm);
    } catch {
      // The seed is a convenience; open the hub without an insert name.
    }
  }
  return {
    targetPath,
    targetBasename: file.basename,
    assemblyMethod: assemblyMethodFromFrontmatter(fm),
    digestEnzymes: digestEnzymesFromFrontmatter(fm),
    insertName: insertNameFromFrontmatter(fm),
  };
}

function assemblyMethodFromFrontmatter(fm: Record<string, unknown> | undefined): AssemblyMethod | undefined {
  const raw = typeof fm?.["assembly-system"] === "string"
    ? fm["assembly-system"]
    : typeof fm?.["assembly-method"] === "string"
      ? fm["assembly-method"]
      : "";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "golden gate" || normalized === "goldengate" || normalized === "golden-gate") return "Golden Gate";
  if (normalized === "gibson") return "Gibson";
  if (normalized === "ligation" || normalized === "ligate") return "Ligation";
  if (normalized === "pcr") return "PCR";
  return undefined;
}

function digestEnzymesFromFrontmatter(fm: Record<string, unknown> | undefined): readonly string[] | undefined {
  const raw = fm?.["assembly-enzyme"] ?? fm?.["digest-enzymes"];
  if (typeof raw === "string") {
    const values = raw.split(/[,;\n]/).map((value) => value.trim()).filter(Boolean);
    return values.length > 0 ? values : undefined;
  }
  if (Array.isArray(raw)) {
    const values = raw.map((value) => typeof value === "string" ? value.trim() : "").filter(Boolean);
    return values.length > 0 ? values : undefined;
  }
  return undefined;
}

function insertNameFromFrontmatter(fm: Record<string, unknown> | undefined): string | undefined {
  const parts = Array.isArray(fm?.["assembly-parts"]) ? fm?.["assembly-parts"] as unknown[] : [];
  const names = parts
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const name = (part as Record<string, unknown>).name;
      return typeof name === "string" ? name.trim() : "";
    })
    .filter(Boolean);
  if (names.length > 0) return names.join(" + ");
  return undefined;
}

async function loadVaultFactsSafe(app: App): Promise<HubCollectorResult<ReturnType<typeof emptyVaultFacts>>> {
  let graphError: unknown;
  try {
    const facts = await graphIndex.getOrInit(app);
    return diagnosed(facts, facts.partialErrors?.map((message) => ({
      scope: "connections",
      message,
    })) ?? []);
  } catch (error) {
    graphError = error;
    try {
      const facts = await collectVaultFacts(app);
      const diagnostics: HubLoadDiagnostic[] = [
        errorDiagnostic("graphIndex", graphError),
        ...(facts.partialErrors?.map((message) => ({ scope: "connections", message })) ?? []),
      ];
      return diagnosed(facts, diagnostics);
    } catch (collectError) {
      throw combineCollectorErrors("vault facts", [graphError, collectError]);
    }
  }
}

async function loadSimilaritySlice(
  app: App,
  targetPath: string,
): Promise<HubCollectorResult<SimilarityGraph | null>> {
  if (!targetPath) return diagnosed(null, []);
  const matrix = await similarityIndex.getOrInit(app);
  const neighbors = matrix.neighbors.get(targetPath);
  if (!neighbors || neighbors.length === 0) return diagnosed(null, []);
  return diagnosed(buildSimilaritySliceFromMatrix(neighbors, targetPath), []);
}

/**
 * Preserve usable Lineage data with diagnostics for individual unreadable
 * notes. A failed vault-wide collection rejects so Retry can collect again.
 */
async function collectConstructDepNotesSafe(
  app: App,
  targetPath: string,
): Promise<HubCollectorResult<ConstructDepNote[]>> {
  const diagnostics: HubLoadDiagnostic[] = [];
  const notes = await collectConstructDepNotes(app, targetPath, diagnostics);
  return diagnosed(notes, diagnostics);
}

async function loadProvenanceEventsSafe(
  app: App,
): Promise<HubCollectorResult<readonly ProvenanceEvent[]>> {
  const provenanceBootstrap = await import("./provenance-timeline-modal-bootstrap");
  const result = await provenanceBootstrap.collectProvenanceEventsWithDiagnostics(app);
  return diagnosed(
    result.events,
    result.warnings.map((warning) => ({
      scope: "provenance",
      path: warning.path,
      message: warning.message,
    })),
  );
}

/**
 * Compact reimplementation of the construct-deps bootstrap's vault scan.
 * Kept local so the hub doesn't import a private helper from the standalone
 * bootstrap. Behaviour matches construct-deps-modal-bootstrap.ts (the
 * collector reads the same frontmatter / body link conventions).
 */
async function collectConstructDepNotes(
  app: App,
  targetPath: string,
  diagnostics: HubLoadDiagnostic[] = [],
): Promise<ConstructDepNote[]> {
  const files = app.vault.getFiles();
  const exportRoots = vaultExportRoots(app);
  const notes: ConstructDepNote[] = [];
  const derivedRegex = /Derived from \[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;

  for (const file of files) {
    if (file.extension.toLowerCase() !== "md") continue;
    if (!isDefaultScopePath(file.path, { exportRoots })) continue;
    try {
      const cache = app.metadataCache.getFileCache(file);
      const fm = (cache?.frontmatter ?? null) as Record<string, unknown> | null;
      if (isRepairStubFrontmatter(fm)) continue;

      const parents: string[] = [];
      const primersUsed: string[] = [];
      const operationInputs: string[] = [];
      const sources: string[] = [];
      let sawSource = false;
      // Ids from `molbio-parent-ids` are merged with the parent drawn from its note, as in the stand-alone
      // Lineage; otherwise they would draw a second "Missing" parent.
      const molbioIds = fm ? readStringList(fm.molbio_id ?? fm["molbio-id"]) : [];
      const inventoryIds = fm && [fm["molbio-kind"], fm.type]
        .some((value) => typeof value === "string" && value.trim().toLowerCase() === "inventory")
        ? readStringList(fm.id ?? fm.inventoryId ?? fm["inventory-id"] ?? fm.inventory_id ?? fm.uid)
        : [];
      let operationOutput: string | undefined;
      let operationKind: string | undefined;
      let kind: ConstructDepKind | string | undefined;
      let bodyReadFailed = false;

      if (fm) {
        for (const key of PARENT_KEYS) parents.push(...readStringList(fm[key]));
        for (const key of PRIMER_KEYS) primersUsed.push(...readStringList(fm[key]));
        for (const key of OP_INPUT_KEYS) operationInputs.push(...readStringList(fm[key]));
        for (const key of SOURCE_KEYS) {
          const values = readStringList(fm[key]);
          sawSource ||= values.length > 0;
          sources.push(...values.filter((value) => !isLabelOnlySource(fm, value)));
        }
        for (const key of OP_OUTPUT_KEYS) {
          const out = readFirstString(fm[key]);
          if (out) {
            operationOutput = out;
            break;
          }
        }
        for (const key of OPERATION_KEYS) {
          const op = readFirstString(fm[key]);
          if (op) {
            operationKind = op;
            break;
          }
        }
        for (const key of KIND_KEYS) {
          const k = readFirstString(fm[key]);
          if (k) {
            kind = k;
            break;
          }
        }
        if (!kind && operationKind) kind = "operation";
        if (
          !kind
          && (fm["molbio-features"] != null || fm["molbio-length"] != null || fm.kind === "plasmid")
        ) {
          kind = "construct";
        }
      }

      try {
        const content = await app.vault.cachedRead(file);
        if (!kind) {
          const plasmidBlock = extractFirstPlasmidBlock(content);
          if (plasmidBlock && parsePlasmidBlock(plasmidBlock).ok) {
            // Unsynced plasmid notes are still biological lineage targets. The
            // exact parsed block is stronger evidence than optional managed
            // frontmatter, and avoids requiring a Sync before Lineage works.
            kind = "plasmid";
          }
        }
        for (const match of content.matchAll(derivedRegex)) {
          const parent = match[1];
          if (parent && !parents.includes(parent)) parents.push(parent);
        }
      } catch (error) {
        bodyReadFailed = true;
        diagnostics.push({
          scope: "lineage",
          message: `Could not read body; frontmatter-only lineage data was retained: ${formatError(error)}.`,
          path: file.path,
        });
      }

      const isExactTarget = targetPath.length > 0 && file.path === targetPath;
      const hasAnySignal =
        parents.length > 0
        || primersUsed.length > 0
        || operationInputs.length > 0
        || sawSource
        || operationOutput
        || kind != null
        || isExactTarget
        || bodyReadFailed
        || molbioIds.length > 0
        || inventoryIds.length > 0;
      if (!hasAnySignal) continue;

    // Detail actions can open Lineage for an ordinary notebook row. Retain
    // that exact existing note as a lone, neutral graph node without adding
    // every unrelated Markdown file or inventing a biological kind.
      if (!kind && (isExactTarget || bodyReadFailed)) kind = "note";

      notes.push({
        path: file.path,
        title: file.basename,
        kind: sequenceNoteDepKind(kind, parents.length > 0, fm?.["molbio-topology"] ?? fm?.topology),
        parents: parents.length > 0 ? parents : undefined,
        primersUsed: primersUsed.length > 0 ? primersUsed : undefined,
        operationKind,
        operationInputs: operationInputs.length > 0 ? operationInputs : undefined,
        operationOutput,
        sources: sources.length > 0 ? sources : undefined,
        molbioIds: molbioIds.length > 0 ? molbioIds : undefined,
        inventoryIds: inventoryIds.length > 0 ? inventoryIds : undefined,
      });
    } catch (error) {
      diagnostics.push({
        scope: "lineage",
        message: `Could not collect this note: ${formatError(error)}.`,
        path: file.path,
      });
      // Keep the file visible as an incomplete note even when metadata itself
      // failed. A known vault file must not vanish from a partial Lineage
      // result merely because one per-file read failed.
      notes.push({ path: file.path, title: file.basename, kind: "note" });
    }
  }

  for (const note of notes) {
    if (note.kind) continue;
    const folder = note.path.split("/")[0]?.toLowerCase() ?? "";
    if (folder.startsWith("primer")) (note as ConstructDepNote).kind = "primer";
    else if (folder.startsWith("source") || folder.startsWith("addgene")) (note as ConstructDepNote).kind = "source";
    else if (folder.startsWith("part")) (note as ConstructDepNote).kind = "part";
    else if (folder.startsWith("construct")) (note as ConstructDepNote).kind = "construct";
    else (note as ConstructDepNote).kind = "plasmid";
  }
  return notes;
}

// ────────────────────────────────────────────────────────────────────────────
// Frontmatter parsing helpers (mirrors construct-deps-modal-bootstrap.ts).
// ────────────────────────────────────────────────────────────────────────────

function readStringList(value: unknown): string[] {
  if (value == null) return [];
  if (typeof value === "string") return parseInlineList(value);
  if (Array.isArray(value)) {
    return value.flatMap((entry) => readStringList(entry));
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const candidate =
      readFirstString(obj.path)
      ?? readFirstString(obj.name)
      ?? readFirstString(obj.note)
      ?? readFirstString(obj.target)
      ?? readFirstString(obj.url)
      ?? readFirstString(obj.value);
    return candidate ? [candidate] : [];
  }
  return [];
}

function parseInlineList(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  return trimmed
    .split(/[,;\n]+/)
    .map((part) => part.trim().replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim())
    .filter((part) => part.length > 0);
}

function readFirstString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const cleaned = value.trim().replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim();
    return cleaned.length > 0 ? cleaned : undefined;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const candidate = readFirstString(entry);
      if (candidate) return candidate;
    }
    return undefined;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return (
      readFirstString(obj.path)
      ?? readFirstString(obj.name)
      ?? readFirstString(obj.note)
      ?? readFirstString(obj.target)
      ?? readFirstString(obj.url)
      ?? readFirstString(obj.value)
    );
  }
  return undefined;
}
