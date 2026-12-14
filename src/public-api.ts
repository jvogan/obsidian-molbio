/**
 * public-api.ts — versioned `window['molbio.api.v0']` and v1 surfaces.
 *
 * A small, version-pinned, read-only surface exposed on `window` so other
 * Obsidian plugins, browser console scripts, and AI agents can interrogate
 * the molbio vault without reaching into private plugin state.
 *
 * Versioning rule: this is `v0`. Breaking changes ship as a new namespace
 * key (`molbio.api.v1`, etc.). Consumers can capability-test with
 * `window['molbio.api.v0']?.version === "0.1.0"`.
 *
 * Scope (v0):
 *   - version + pluginVersion
 *   - listPlasmids()
 *   - getPlasmid(filePath)
 *   - getPlasmidRecord(filePath) — detail/diagnostics + content revision
 *   - repairDuplicateFeatureIds(filePath, expectedRevision) — explicit CAS
 *     repair of an ambiguous feature-id list
 *
 * v1 adds lifecycle and workbench events plus safe operation registration.
 * Direct WASM engine handles remain private.
 *
 * The plugin handle itself is NOT exposed — only typed, vetted helpers.
 */

import type { App, TFile } from "obsidian";
import {
  DuplicateFeatureIdError,
  duplicateFeatureIdentityConflict,
  ensurePlasmidFeatureIds,
  findDuplicatePlasmidIds,
  hydratePlasmidId,
  type DuplicateFeatureIdentityConflict,
} from "./plasmid/identity";
import { parsePlasmidBlock } from "./plasmid/parse";
import { extractPlasmidBlockBody } from "./plasmid/feature-yaml";
import type { Plasmid } from "./plasmid/types";
import { plasmidFeatureCount } from "./plasmid/display-features";
import { readMolBioFrontmatterFromSource } from "./vault-metadata";
import {
  captureVaultPlasmidIdentityReadFence,
  getVaultDuplicatePlasmidIdPaths,
  reconcileFreshVaultPlasmidIdentityPath,
  repairDuplicateFeatureIdsInVault,
  type DuplicateFeatureIdRepairResult,
} from "./vault-utils";
import { computeVaultRevision, type VaultRevision } from "./vault-revision";
import {
  addOperationSuccessListener,
  markBuiltInOperationsLoaded,
  registerOperation,
  unregisterOperation,
} from "./operation-registry";
import { registerHomeSection, type HomeSectionEntry } from "./home-section-registry";
import { registerRowAction, type RowAction } from "./row-action-registry";

export const API_VERSION = "0.1.0";
export const API_NAMESPACE = "molbio.api.v0" as const;
export const API_V1_VERSION = "1.0.0" as const;
export const API_V1_NAMESPACE = "molbio.api.v1" as const;

export interface MolbioExtensionEvents {
  ready: undefined;
  unload: undefined;
  "active-file": string | null;
  selection: { path: string; start: number; end: number; length: number };
  operation: { name: string; status: "success" | "failure"; outputPaths: string[] };
}

export interface MolbioApiV1 extends Omit<MolbioApiV0, "version"> {
  readonly version: typeof API_V1_VERSION;
  readonly isReady: boolean;
  whenReady(): Promise<void>;
  on<K extends keyof MolbioExtensionEvents>(
    event: K,
    callback: (payload: MolbioExtensionEvents[K]) => void,
  ): () => void;
  registerOperation: typeof registerOperation;
  unregisterOperation: typeof unregisterOperation;
  registerHomeSection(entry: HomeSectionEntry): () => void;
  registerRowAction(action: RowAction): () => void;
}

const EXTENSION_EVENT_NAMES = ["ready", "unload", "active-file", "selection", "operation"] as const;
type ExtensionEventName = keyof MolbioExtensionEvents;
type ExtensionCallback = (payload: never) => void;
const appByApi = new WeakMap<MolbioApiV0, App>();
let installedV1: MolbioApiV1 | null = null;
let disposeInstalledV1: (() => void) | null = null;
let installedPlugin: Record<string, unknown> | null = null;

export interface MolbioApiPlasmidSummary {
  /** Vault-relative path of the markdown file backing this plasmid. */
  path: string;
  /** Plasmid name as parsed from the code block (falls back to file basename). */
  name: string;
  /** Sequence length in bp, or null if the plasmid block has no sequence. */
  length: number | null;
  /** "circular" | "linear" — defaults to "circular" when unspecified. */
  topology: "circular" | "linear";
  /** Stable construct id, when present in frontmatter or the block. */
  id?: string;
  /** Number of parsed features, including rows with duplicate ids. */
  featureCount: number;
  /** Content hash callers can pass to the explicit repair method. */
  revision: VaultRevision;
  /** Present when another note has the same construct id. */
  identityConflict?: {
    code: "duplicate-id";
    id: string;
    paths: string[];
  };
  /** Present when this note contains repeated feature ids. */
  featureIdentityConflict?: DuplicateFeatureIdentityConflict;
}

export interface MolbioApiPlasmidRecord {
  path: string;
  revision: VaultRevision;
  plasmid: Plasmid;
  identityConflict?: MolbioApiPlasmidSummary["identityConflict"];
  featureIdentityConflict?: DuplicateFeatureIdentityConflict;
}

/** Fresh source details retained only while one public API call is resolving. */
interface FreshMolbioApiPlasmidRecord extends MolbioApiPlasmidRecord {
  readonly source: string;
  readonly file: TFile;
  readonly mtime: number;
}

export interface MolbioApiV0 {
  /** Semantic version of this API surface — NOT the plugin version. */
  readonly version: typeof API_VERSION;
  /** Plugin version from manifest.json (for capability detection). */
  readonly pluginVersion: string;

  /**
   * List every markdown note in the vault whose body contains a `plasmid`
   * code block. Returns lightweight summaries — call `getPlasmid()` to
   * obtain the full parsed plasmid.
   */
  listPlasmids(): Promise<MolbioApiPlasmidSummary[]>;

  /**
   * Read and parse the first `plasmid` code block from a vault file.
   * Returns null when the file is missing or has no plasmid block.
   * @param filePath Vault-relative path (e.g. `pUC19.md`).
   */
  getPlasmid(filePath: string): Promise<Plasmid | null>;

  /**
   * Return a path-selected detail record without repairing it. This is the
   * diagnostic read used before a caller decides whether to repair a conflict.
   */
  getPlasmidRecord(filePath: string): Promise<MolbioApiPlasmidRecord | null>;

  /**
   * Explicitly repair repeated feature ids in one note. The caller must pass
   * the `revision` returned by getPlasmidRecord/listPlasmids; stale calls fail
   * closed and no write occurs. Only the affected id scalar is changed.
   */
  repairDuplicateFeatureIds(
    filePath: string,
    expectedRevision: string,
  ): Promise<DuplicateFeatureIdRepairResult>;
}

/**
 * Build the API object for a given App + plugin version. Pure factory so
 * it's testable without registering on `window`.
 */
export function buildPublicApi(app: App, pluginVersion: string): MolbioApiV0 {
  async function readRecord(filePath: string): Promise<FreshMolbioApiPlasmidRecord | null> {
    const cleaned = String(filePath ?? "").trim();
    if (!cleaned) return null;
    const file = app.vault.getAbstractFileByPath(cleaned) as TFile | null;
    if (!file || !("extension" in file) || file.extension !== "md") return null;
    // Detail records carry a CAS token for an explicit repair. Prefer a
    // fresh vault read; the lightweight test/legacy adapters may only expose
    // cachedRead, so retain that as a compatibility fallback.
    const mtime = file.stat?.mtime ?? 0;
    const source = typeof app.vault.read === "function"
      ? await app.vault.read(file)
      : await app.vault.cachedRead(file);
    let block: string;
    try {
      block = extractPlasmidBlockBody(source);
    } catch {
      return null;
    }
    const parsed = parsePlasmidBlock(block);
    if (!parsed.ok) return null;
    const plasmid = hydratePlasmidId(
      parsed.plasmid,
      readMolBioFrontmatterFromSource(source).molbioId,
    );
    let featureIdentityConflict: DuplicateFeatureIdentityConflict | undefined;
    try {
      ensurePlasmidFeatureIds(plasmid, { rejectDuplicates: true });
    } catch (error) {
      if (!(error instanceof DuplicateFeatureIdError)) throw error;
      featureIdentityConflict = duplicateFeatureIdentityConflict(error.groups);
    }
    return {
      path: file.path,
      revision: computeVaultRevision(source),
      plasmid,
      featureIdentityConflict,
      source,
      file,
      mtime,
    };
  }

  async function listSummaries(): Promise<MolbioApiPlasmidSummary[]> {
    const files = app.vault.getMarkdownFiles();
    const out: MolbioApiPlasmidSummary[] = [];
    for (const file of files) {
      // A summary revision is a CAS token, so it must describe the current
      // file contents rather than Obsidian's potentially stale metadata
      // cache. One unreadable note must not make the entire vault listing
      // unusable; callers can still address that path directly for a more
      // specific read failure.
      let source: string;
      try {
        source = typeof app.vault.read === "function"
          ? await app.vault.read(file)
          : await app.vault.cachedRead(file);
      } catch {
        continue;
      }
      let block: string;
      try {
        block = extractPlasmidBlockBody(source);
      } catch {
        continue;
      }
      const parsed = parsePlasmidBlock(block);
      if (!parsed.ok) continue;
      const plasmid = hydratePlasmidId(
        parsed.plasmid,
        readMolBioFrontmatterFromSource(source).molbioId,
      );
      let featureIdentityConflict: DuplicateFeatureIdentityConflict | undefined;
      try {
        ensurePlasmidFeatureIds(plasmid, { rejectDuplicates: true });
      } catch (error) {
        if (!(error instanceof DuplicateFeatureIdError)) throw error;
        featureIdentityConflict = duplicateFeatureIdentityConflict(error.groups);
      }
      out.push({
        path: file.path,
        name: plasmid.name || file.basename,
        length: plasmid.sequence ? plasmid.length : null,
        topology: plasmid.topology,
        id: plasmid.id,
        featureCount: plasmidFeatureCount(plasmid),
        revision: computeVaultRevision(source),
        featureIdentityConflict,
      });
    }
    const duplicateGroups = findDuplicatePlasmidIds(out);
    const byId = new Map(duplicateGroups.map((group) => [group.id, group]));
    return out.map((entry) => {
      const group = entry.id ? byId.get(entry.id.trim()) : undefined;
      return group
        ? { ...entry, identityConflict: { code: "duplicate-id" as const, id: group.id, paths: [...group.paths] } }
        : entry;
    });
  }

  const api: MolbioApiV0 = {
    version: API_VERSION,
    pluginVersion,

    listPlasmids: listSummaries,

    async getPlasmid(filePath: string): Promise<Plasmid | null> {
      const record = await readRecord(filePath);
      if (!record) return null;
      if (record.featureIdentityConflict) {
        throw new DuplicateFeatureIdError(record.featureIdentityConflict.groups);
      }
      return record.plasmid;
    },

    async getPlasmidRecord(filePath: string): Promise<MolbioApiPlasmidRecord | null> {
      const cleaned = String(filePath ?? "").trim();
      const identityFence = captureVaultPlasmidIdentityReadFence(app, cleaned);
      const record = await readRecord(filePath);
      if (!record) return null;

      // A detail record is based on exact fresh source bytes. If the complete
      // reverse index remained on the state captured before that read, repair
      // only this path's old id membership before asking it about peers. A
      // newer index publication wins instead of being overwritten by a
      // delayed detail read.
      reconcileFreshVaultPlasmidIdentityPath(app, identityFence, {
        path: record.path,
        revision: record.revision,
        source: record.source,
        file: record.file,
        mtime: record.mtime,
      });

      let identityConflict: MolbioApiPlasmidRecord["identityConflict"];
      const targetId = record.plasmid.id?.trim();
      if (targetId) {
        const duplicatePaths = new Set(await getVaultDuplicatePlasmidIdPaths(app, targetId));
        // `record` came from an exact current `vault.read`, while the reverse
        // index supplies every other path. Always replace this selected path
        // with its fresh identity so a delayed cache event cannot relabel the
        // returned biology from stale index data.
        duplicatePaths.add(record.path);
        if (duplicatePaths.size > 1) {
          identityConflict = {
            code: "duplicate-id",
            id: targetId,
            paths: [...duplicatePaths].sort((a, b) => a.localeCompare(b)),
          };
        }
      }

      const { source: _source, file: _file, mtime: _mtime, ...publicRecord } = record;
      return {
        ...publicRecord,
        identityConflict,
      };
    },

    async repairDuplicateFeatureIds(
      filePath: string,
      expectedRevision: string,
    ): Promise<DuplicateFeatureIdRepairResult> {
      return repairDuplicateFeatureIdsInVault(app, filePath, { expectedRevision });
    },
  };
  appByApi.set(api, app);
  return api;
}

function createV1(api: MolbioApiV0, app: App): { api: MolbioApiV1; ready: () => void; dispose: () => void } {
  const listeners = new Map<ExtensionEventName, Set<ExtensionCallback>>();
  const registrations = new Set<() => void>();
  const track = (dispose: () => void): (() => void) => {
    const cleanup = () => { registrations.delete(cleanup); dispose(); };
    registrations.add(cleanup);
    return cleanup;
  };
  for (const name of EXTENSION_EVENT_NAMES) listeners.set(name, new Set());
  let ready = false;
  const emit = <K extends ExtensionEventName>(event: K, payload: MolbioExtensionEvents[K]): void => {
    for (const callback of [...(listeners.get(event) ?? [])]) {
      try { callback(payload as never); } catch { /* Extensions cannot interrupt MolBio. */ }
    }
  };
  const v1: MolbioApiV1 = {
    ...api,
    version: API_V1_VERSION,
    get isReady() { return ready; },
    whenReady: () => ready ? Promise.resolve() : new Promise<void>((resolve) => {
      const off = v1.on("ready", () => { off(); resolve(); });
    }),
    on(event, callback) {
      if (!listeners.has(event)) throw new Error(`Unknown MolBio extension event "${event}".`);
      const callbacks = listeners.get(event)!;
      callbacks.add(callback as ExtensionCallback);
      return () => { callbacks.delete(callback as ExtensionCallback); };
    },
    registerOperation,
    unregisterOperation,
    registerHomeSection: (entry) => track(registerHomeSection(entry)),
    registerRowAction: (action) => track(registerRowAction(action)),
  };

  const cleanups: Array<() => void> = [];
  const workspace = app.workspace;
  if (workspace && typeof workspace.on === "function") {
    const announceActiveFile = () => emit("active-file", workspace.getActiveFile?.()?.path ?? null);
    const fileRef = workspace.on("file-open", announceActiveFile);
    const leafRef = workspace.on("active-leaf-change", announceActiveFile);
    cleanups.push(() => workspace.offref(fileRef));
    cleanups.push(() => workspace.offref(leafRef));
  }
  if (typeof document !== "undefined") {
    const fileChanged = (event: Event) => {
      const path = (event as CustomEvent<{ filePath?: unknown }>).detail?.filePath;
      if (path === null || typeof path === "string") emit("active-file", path);
    };
    const selectionChanged = (event: Event) => {
      const detail = (event as CustomEvent<{
        kind?: string; filePath?: string; range?: { start: number; end: number };
        feature?: { start: number; end: number };
      }>).detail;
      const range = detail?.kind === "range" ? detail.range
        : detail?.kind === "feature" ? detail.feature : undefined;
      const path = detail?.filePath;
      if (!path || !range) return;
      const { start, end } = range;
      if (!Number.isFinite(start) || !Number.isFinite(end)) return;
      if (end >= start) {
        emit("selection", { path, start, end, length: end - start + 1 });
      } else {
        // Circular selections can cross the origin; use the selected plasmid's
        // length so the public payload remains a true base count.
        void api.getPlasmid(path).then((plasmid) => {
          if (ready && plasmid?.length && plasmid.length >= start) {
            emit("selection", { path, start, end, length: plasmid.length - start + end + 1 });
          }
        }).catch(() => {});
      }
    };
    document.addEventListener("molbio-workbench-file-change", fileChanged);
    document.addEventListener("molbio-selection-handoff", selectionChanged);
    cleanups.push(() => document.removeEventListener("molbio-workbench-file-change", fileChanged));
    cleanups.push(() => document.removeEventListener("molbio-selection-handoff", selectionChanged));
  }
  cleanups.push(addOperationSuccessListener((event) => emit("operation", {
    name: event.operationName,
    status: event.status ?? "success",
    outputPaths: [...(event.artifacts ?? [])],
  })));
  return {
    api: v1,
    ready: () => {
      ready = true;
      queueMicrotask(() => { if (ready) emit("ready", undefined); });
    },
    dispose: () => {
      ready = false;
      emit("unload", undefined);
      for (const cleanup of [...registrations]) cleanup();
      for (const cleanup of cleanups) cleanup();
      for (const callbacks of listeners.values()) callbacks.clear();
    },
  };
}

/**
 * Install the API on `window` under the namespaced key. Idempotent — a
 * subsequent install replaces the previous instance, which is the correct
 * behavior for plugin reload.
 */
export function installPublicApi(api: MolbioApiV0): void {
  if (typeof window === "undefined") return;
  uninstallPublicApi();
  markBuiltInOperationsLoaded();
  const globals = window as unknown as Record<string, unknown>;
  globals[API_NAMESPACE] = Object.freeze(api);
  const app = appByApi.get(api);
  if (!app) throw new Error("MolBio public API must be built before installation.");
  const extension = createV1(api, app);
  installedV1 = extension.api;
  disposeInstalledV1 = extension.dispose;
  globals[API_V1_NAMESPACE] = extension.api;
  const plugins = (app as App & { plugins?: { plugins?: Record<string, unknown> } }).plugins?.plugins;
  const plugin = plugins?.molbio;
  if (plugin && typeof plugin === "object") {
    installedPlugin = plugin as Record<string, unknown>;
    installedPlugin.api = extension.api;
  }
  // Listeners installed before MolBio use this signal; consumers that load
  // afterward can read isReady or await whenReady().
  extension.ready();
  window.dispatchEvent(new CustomEvent("molbio:ready", { detail: extension.api }));
}

/**
 * Remove the API from `window`. Call from the plugin's `onunload` so a
 * disable/uninstall doesn't leave a stale reference.
 */
export function uninstallPublicApi(): void {
  if (typeof window === "undefined") return;
  disposeInstalledV1?.();
  disposeInstalledV1 = null;
  if (installedPlugin?.api === installedV1) delete installedPlugin.api;
  installedPlugin = null;
  installedV1 = null;
  const globals = window as unknown as Record<string, unknown>;
  delete globals[API_NAMESPACE];
  delete globals[API_V1_NAMESPACE];
}
