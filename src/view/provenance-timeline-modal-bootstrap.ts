import { viewAction } from "./view-action";
import { noteReferencePath } from "../note-references";
/**
 * provenance-timeline-modal-bootstrap.ts — Wire-up helper that scans the vault
 * for activity-log entries (note appendices + legacy sources) and
 * opens `ProvenanceTimelineModal` rooted on the active note.
 *
 * keep the bootstrap UI-agnostic — only Obsidian APIs and
 * activity-log parsing live here. The modal stays a pure rendering layer
 * driven by the typed events from `notebook-provenance-timeline.ts`.
 *
 * Activity-log shape varies — be defensive:
 *   - Legacy `MolBio/Provenance/*.md` sidecars carry activity in frontmatter
 *     and/or a fenced `molbio-activity-json` block.
 *   - Owning notes now carry a collapsed `MolBio activity` appendix with a
 *     versioned `molbio-activity-v1` event block.
 *   - Legacy notes still write `activity` directly into source-note frontmatter.
 *   - `metadata.outputNotePath`, `metadata.parentNoteIds`, and `artifacts`
 *     fields supply parent/checksum hints when present.
 */

import type { App, TFile } from "obsidian";
import { notify } from "../util/notify";
import {
  readActivityAsync,
  type ActivityEntry,
} from "./activity-log";
import {
  ProvenanceTimelineModal,
  type ProvenanceTimelineModalInput,
  type ProvenanceTimelineModalPlugin,
} from "./provenance-timeline-modal";
import type { ProvenanceEvent } from "../notebook-provenance-timeline";
import { recordModalOpen, type ModalSource } from "../usage-counts";
import { resolveActivePlasmidFile } from "./active-plasmid-file";
import { consumeLastHubState } from "./visualize-hub-state";
import { isLegacyProvenanceSidecarPath } from "../vault-scope";
import {
  noteOperationFromFrontmatter,
  noteOperationMatchesActivity,
  type NoteOperationFact,
} from "../notebook-graph-note-events";
import { parseSourceFrontmatter } from "../util/source-frontmatter";

// ────────────────────────────────────────────────────────────────────────────
// Public entry point
// ────────────────────────────────────────────────────────────────────────────

export interface OpenProvenanceTimelineModalOptions {
  /** Optional initial target path. Defaults to the active note's path. */
  targetPath?: string;
  /** Where the open call originated from. */
  source?: ModalSource;
}

export function openProvenanceTimelineModal(
  app: App,
  opts: OpenProvenanceTimelineModalOptions = {},
  plugin: ProvenanceTimelineModalPlugin | null = null,
): void {
  // Multi-vault isolation: pass `app` so the persisted counts
  // bucket is keyed by the active vault's appId. Without it the bare
  // `molbio-usage-counts` key at `app://obsidian.md` origin would shadow
  // every vault into a single shared bucket.
  recordModalOpen("open-provenance-timeline", opts.source ?? "palette", app);
  runOpen(app, opts, plugin);
}

// Skeleton-first open: open the modal immediately
// with a centered spinner skeleton, then async-replace the body when the
// scan resolves (mirrors the conflict-dashboard-modal pattern), so the user
// never sees a click → blank screen → modal pop.
function runOpen(
  app: App,
  opts: OpenProvenanceTimelineModalOptions,
  plugin: ProvenanceTimelineModalPlugin | null,
): void {
  // Seed the modal with an empty event set so the constructor returns
  // cheaply. The first paint shows a skeleton; setData() does the real
  // build once collectInput() resolves.
  const hubState = consumeLastHubState();
  const initialTargetPath =
    opts.targetPath
    ?? (hubState?.activeTab === "provenance" ? hubState.targetPath : undefined)
    ?? resolveActivePlasmidFile(app)?.path
    ?? "";
  const seed: ProvenanceTimelineModalInput = {
    events: [],
    targetPath: initialTargetPath,
    knownPaths: [],
  };
  // pendingData: true tells the modal's onOpen() to render the skeleton
  // and skip the heavy mountIntoContainer build until setData() arrives.
  const modal = new ProvenanceTimelineModal(app, seed, plugin, { pendingData: true });
  modal.setRefreshHandler(async () => collectInput(app, { targetPath: initialTargetPath }));

  try {
    modal.open();
  } catch (err) {
    notify.error("Could not open provenance timeline", err);
    return;
  }

  const isOpen = () => modal.contentEl?.isConnected !== false;
  const load = (): void => {
    // Defer to a microtask so the skeleton paint commits before the
    // (potentially expensive) vault read kicks off.
    queueMicrotask(viewAction("Load provenance timeline", async () => {
      if (!isOpen()) return;
      try {
        const initial = await collectInput(app, { ...opts, targetPath: initialTargetPath });
        if (!isOpen()) return;
        modal.setData(initial);
      } catch (err) {
        if (!isOpen()) return;
        modal.setError(err, () => {
          modal.setSkeleton();
          load();
        });
      }
    }));
  };
  load();
}

// ────────────────────────────────────────────────────────────────────────────
// Vault scan
// ────────────────────────────────────────────────────────────────────────────

async function collectInput(
  app: App,
  opts: OpenProvenanceTimelineModalOptions,
): Promise<ProvenanceTimelineModalInput> {
  const { events } = await collectEventsWithDiagnostics(app);
  const knownPaths = uniqueSorted(events.map((ev) => ev.notePath));
  const targetPath = opts.targetPath ?? resolveActivePlasmidFile(app)?.path ?? "";
  return {
    events,
    targetPath,
    knownPaths,
  };
}

// Exported so the Visualize hub bootstrap can reuse the same
// vault scan for the Provenance tab instead of duplicating the logic.
export async function collectProvenanceEvents(app: App): Promise<ProvenanceEvent[]> {
  const { events } = await collectEventsWithDiagnostics(app);
  return [...events];
}

/** Additive diagnostics-preserving API used by the Visualize hub. */
export interface ProvenanceCollectionResult {
  events: readonly ProvenanceEvent[];
  warnings: readonly ProvenanceCollectionWarning[];
}

/** A per-file provenance read warning with the source path kept separately. */
export interface ProvenanceCollectionWarning {
  path: string;
  message: string;
}

export async function collectProvenanceEventsWithDiagnostics(
  app: App,
): Promise<ProvenanceCollectionResult> {
  return collectEventsWithDiagnostics(app);
}

async function collectEventsWithDiagnostics(app: App): Promise<ProvenanceCollectionResult> {
  const out: ProvenanceEvent[] = [];
  const seenIds = new Map<string, { notePath: string; explicit: boolean }>();
  const warnings: ProvenanceCollectionWarning[] = [];
  const files = app.vault.getMarkdownFiles();

  for (const file of files) {
    try {
      // Skip legacy sidecars in the note pass. When their owning note still
      // exists, readActivityAsync merges all sources there; otherwise keep the
      // orphaned sidecar events under their recorded source path.
      if (isLegacyProvenanceSidecarPath(file.path)) {
        const sourcePath = sourceNoteFromSidecar(app, file);
        if (!sourcePath) continue;
        const sourceFile = app.vault.getAbstractFileByPath(sourcePath);
        if (isFileLike(sourceFile)) {
          // The source reader merges the appendix, frontmatter and sidecar.
          appendEventsFromActivity(out, seenIds, sourceFile, await readActivityAsync(app, sourceFile));
        } else {
          // Source note has been deleted but sidecar lingers — still surface its
          // events using the recorded path so the user has a record.
          appendEventsFromActivity(out, seenIds, file, await readActivityAsync(app, file), sourcePath);
        }
        continue;
      }
      // Source note. Read source bytes once so cold metadata cache never hides
      // fresh frontmatter properties, and reuse the parsed snapshot for activity.
      const sourceText = typeof app.vault.cachedRead === "function"
        ? await app.vault.cachedRead(file).catch(() => "")
        : (typeof app.vault.read === "function" ? await app.vault.read(file).catch(() => "") : "");
      const parsedFm = parseSourceFrontmatter(sourceText);
      const frontmatter = parsedFm.present
        ? parsedFm.frontmatter
        : app.metadataCache.getFileCache(file)?.frontmatter;
      const entries = await readActivityAsync(app, file, {
        sourceText,
        sourceFrontmatter: frontmatter,
        sourceFrontmatterFromSource: parsedFm.present,
      });
      appendEventsFromActivity(out, seenIds, file, entries);
      const fact = noteOperationFromFrontmatter(file.path, frontmatter, app);
      if (fact && !entries.some((entry) => entryDuplicatesNoteOperation(entry, fact, file)
        && noteOperationMatchesActivity(fact, entry.time))) {
        out.push({
          id: `note-property:${file.path}:${fact.operation}`,
          timestamp: Date.parse(fact.timestamp),
          ...(fact.dateOnly ? { dateOnly: fact.dateOnly } : {}),
          kind: normalizeKind(fact.operation),
          notePath: file.path,
          actor: typeof frontmatter?.by === "string"
            ? frontmatter.by
            : undefined,
          summary: `${fact.report ? "Operation report" : "Imported note"}: ${fact.operation}`,
          artifacts: fact.outputs,
          source: "from note properties",
        });
      }
    } catch (error) {
      warnings.push({
        path: file.path,
        message: `Could not read provenance for ${file.path}: ${formatError(error)}.`,
      });
    }
  }

  const uniqueWarnings = new Map<string, ProvenanceCollectionWarning>();
  for (const warning of warnings) {
    uniqueWarnings.set(`${warning.path}\u0000${warning.message}`, warning);
  }
  return { events: out, warnings: [...uniqueWarnings.values()] };
}

function formatError(error: unknown): string {
  return error instanceof Error ? (error.message || error.name) : String(error);
}

function isFileLike(value: unknown): value is TFile {
  if (!value || typeof value !== "object") return false;
  const file = value as { path?: unknown; basename?: unknown; extension?: unknown };
  return typeof file.path === "string"
    && typeof file.basename === "string"
    && typeof file.extension === "string";
}

function sourceNoteFromSidecar(app: App, sidecar: TFile): string | null {
  const fm = app.metadataCache.getFileCache(sidecar)?.frontmatter;
  if (!fm) return null;
  const raw = fm.source_note ?? fm["source_note"];
  if (typeof raw !== "string") return null;
  const path = noteReferencePath(raw, app, sidecar.path);
  return path || null;
}

function appendEventsFromActivity(
  out: ProvenanceEvent[],
  seenIds: Map<string, { notePath: string; explicit: boolean }>,
  source: TFile,
  entries: ActivityEntry[],
  notePath = source.path,
): void {
  appendEventsForPath(out, seenIds, notePath, source.path, entries);
}

function appendEventsForPath(
  out: ProvenanceEvent[],
  seenIds: Map<string, { notePath: string; explicit: boolean }>,
  notePath: string,
  fallbackContext: string,
  entries: readonly ActivityEntry[],
): void {
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const ts = parseTimestamp(entry.time);
    if (ts == null) continue;
    // when the entry carries an Episode id from
    // `logEpisode`, use it directly so `invalidated_by: <id>` cross-refs
    // resolve to a real event downstream. Otherwise fall back to the
    // legacy synthetic id (operationId or seeded hash).
    const explicitValue = typeof entry.id === "string" && entry.id.length > 0
      ? entry.id
      : undefined;
    const explicitId = explicitValue !== undefined;
    const id = explicitValue ?? stableEventId(notePath, entry, i, fallbackContext);
    const prior = seenIds.get(id);
    if (prior) {
      // A source note is scanned once directly and once again when its
      // sidecar is visited. Those same-path repeats are the expected
      // duplicate discovery of one event and must stay collapsed. An
      // explicit id reused by a different note is a real identity collision;
      // retain it so the pure timeline builder can surface its duplicate-id
      // warning instead of silently hiding the second record.
      if (!(explicitId && prior.explicit && prior.notePath !== notePath)) continue;
    } else {
      seenIds.set(id, { notePath, explicit: explicitId });
    }

    const metadata = entry.metadata;
    const artifacts = metadata?.fullOutputName
      ? [metadata.fullOutputName]
      : metadata?.outputNotePath
        ? [metadata.outputNotePath]
        : metadata?.reportPath
          ? [metadata.reportPath]
          : undefined;

    const summary = entry.detail || actionLabelFallback(entry.action);
    // forward valid_from / invalidated_by /
    // source so the lens can render the supersession trail.
    const validFromMs = entry.valid_from ? Date.parse(entry.valid_from) : Number.NaN;
    const dateOnly = typeof entry.time === "string" && /^\d{4}-\d{2}-\d{2}$/.test(entry.time.trim())
      ? entry.time.trim()
      : undefined;
    const event: ProvenanceEvent = {
      id,
      timestamp: ts,
      ...(dateOnly ? { dateOnly } : {}),
      kind: normalizeKind(entry.action),
      // Note: both `user` and non-user actors are surfaced verbatim; the
      // detail panel decides whether to render an actor chip distinct
      // from the default.
      actor: entry.by,
      notePath,
      // Activity entries don't carry checksums, so these stay undefined (a
      // writer could supply them via `metadata.outputNotePath` or a dedicated
      // metadata key). The engine still produces a usable same-path chain.
      checksum: undefined,
      parentChecksum: undefined,
      summary,
      artifacts,
      ...(Number.isFinite(validFromMs) ? { validFrom: Math.trunc(validFromMs) } : {}),
      ...(entry.invalidated_by && entry.invalidated_by.length > 0
        ? { invalidatedBy: entry.invalidated_by }
        : {}),
      ...(entry.source && entry.source.length > 0 ? { source: entry.source } : {}),
    };
    out.push(event);
  }
}

function parseTimestamp(value: string): number | null {
  const t = Date.parse(value);
  if (Number.isNaN(t)) return null;
  return t;
}

function stableEventId(
  notePath: string,
  entry: ActivityEntry,
  index: number,
  fallbackContext: string,
): string {
  const operationId = entry.metadata?.operationId;
  if (operationId) return `op:${operationId}`;
  const seed = [
    notePath,
    entry.time,
    entry.action,
    entry.detail || index,
    entry.by,
    fallbackContext,
  ].join("|");
  return `ev:${stableHash(seed)}`;
}

function stableHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function normalizeOperationSlug(value: string): string {
  return value.toLowerCase().trim().replace(/[\s_]+/g, "-");
}

function sameOperationForDedupe(entryAction: string, factOperation: string): boolean {
  const entrySlug = normalizeOperationSlug(entryAction);
  const factSlug = normalizeOperationSlug(factOperation);
  if (!entrySlug || !factSlug) return false;
  if (entrySlug === factSlug) return true;
  // Allow a coarse bucket (such as "assembly" vs "gibson-assembly" or "digest"
  // vs "simulate-digest") only when one side is the coarse bucket itself, never
  // when both sides name distinct specific operations (e.g. "import-fasta" vs "import-genbank").
  const entryKind = normalizeKind(entrySlug);
  const factKind = normalizeKind(factSlug);
  if (entryKind !== factKind) return false;
  return entrySlug === entryKind || factSlug === factKind;
}

function entryDuplicatesNoteOperation(
  entry: ActivityEntry,
  fact: NoteOperationFact,
  file: TFile,
): boolean {
  if (!sameOperationForDedupe(entry.action, fact.operation)) return false;
  const outputNotePath = typeof entry.metadata?.outputNotePath === "string"
    ? entry.metadata.outputNotePath.trim()
    : "";
  const reportPath = typeof entry.metadata?.reportPath === "string"
    ? entry.metadata.reportPath.trim()
    : "";
  const fullOutputName = typeof entry.metadata?.fullOutputName === "string"
    ? entry.metadata.fullOutputName.trim()
    : "";
  if (fact.report) {
    const factOutputs = new Set(fact.outputs);
    const matchesOutput = (candidate: string): boolean => candidate === file.path || factOutputs.has(candidate);
    if (reportPath) return matchesOutput(reportPath);
    if (outputNotePath) return matchesOutput(outputNotePath);
    if (fullOutputName) {
      return fullOutputName === file.basename
        || fact.outputs.some((out) => {
          const base = out.split("/").pop() ?? out;
          return out === fullOutputName || base === fullOutputName || base.replace(/\.md$/i, "") === fullOutputName;
        });
    }
    return true;
  }
  if (reportPath && reportPath !== file.path) return false;
  if (outputNotePath) return outputNotePath === file.path;
  if (fullOutputName) return fullOutputName === file.basename;
  return true;
}

function normalizeKind(action: string): string {
  // Compact the action slug into a kind bucket. This keeps the chip filter
  // tractable when many similar actions are present (e.g. export-genbank,
  // export-fasta, export-feature-table-csv all collapse into "export").
  const slug = action.toLowerCase().trim();
  if (slug.startsWith("export-")) return "export";
  if (slug.startsWith("import-")) return "import";
  if (slug.startsWith("create-")) return "create";
  if (slug.startsWith("review-")) return "review";
  if (slug.includes("annotate")) return "annotate";
  if (slug.includes("digest")) return "digest";
  if (slug.includes("ligation")) return "ligation";
  if (slug.includes("pcr")) return "pcr";
  if (slug.includes("assembly") || slug.includes("gibson") || slug.includes("golden")) {
    return "assembly";
  }
  if (slug.includes("verify") || slug.includes("verification")) return "verify";
  if (slug.includes("primer")) return "primer";
  if (slug.includes("rename")) return "rename";
  if (slug.includes("delete")) return "delete";
  if (slug.includes("edit")) return "edit";
  return slug || "other";
}

function actionLabelFallback(action: string): string {
  return action.replace(/-/g, " ");
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values.filter((v) => typeof v === "string" && v.length > 0))]
    .sort((a, b) => a.localeCompare(b));
}
