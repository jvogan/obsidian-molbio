/**
 * construct-deps-modal-bootstrap.ts — Wire-up helper that scans the vault
 * for ConstructDepNote facts (frontmatter + operation report metadata) and
 * opens `ConstructDepsModal` rooted at the active file.
 *
 * keep the bootstrap UI-agnostic — only Obsidian APIs and
 * frontmatter parsing live here. The modal stays a pure rendering layer
 * driven by the typed graph from `src/construct-deps.ts`.
 */
import { App, TFile } from "obsidian";
import { notify } from "../util/notify";
import { sequenceNoteDepKind, type ConstructDepKind, type ConstructDepNote } from "../construct-deps";
import { isRepairStubFrontmatter } from "../notebook-repair-policy";
import { isLabelOnlySource } from "./lineage-source-labels";
import { ConstructDepsModal, type ConstructDepsModalPlugin } from "./construct-deps-modal";
import { recordModalOpen, type ModalSource } from "../usage-counts";
import { resolveActivePlasmidFile } from "./active-plasmid-file";
import { consumeLastHubState } from "./visualize-hub-state";
import { isDefaultScopePath, vaultExportRoots } from "../vault-scope";
import { getVaultNoteIndex } from "../vault-note-index";
import type { VaultPathIdentityLookup } from "../vault-path-resolver";
import {
  PARENT_KEYS,
  PRIMER_KEYS,
  OP_INPUT_KEYS,
  OP_OUTPUT_KEYS,
  SOURCE_KEYS,
  KIND_KEYS,
  OPERATION_KEYS,
} from "../molbio-relation-keys";

// Frontmatter keys the bootstrap consults are imported from the shared
// `molbio-relation-keys` module so every collector shares one vocabulary.
// Most molbio reports already store these via `operation-report.ts` and
// `cloning-canvas.ts`.

/**
 * Public entry point. Scans the vault, builds facts, opens the modal rooted
 * at the active file. Exposed as a void-returning function to match
 * Obsidian command callback expectations.
 *
 * `plugin` is optional so test rigs and external callers don't have to fake
 * a plugin shell — the modal degrades gracefully to in-memory viewer state
 * (i.e. no persistence) when the reference is absent.
 */
export function openConstructDepsModal(
  app: App,
  plugin?: ConstructDepsModalPlugin | null,
  options: { source?: ModalSource } = {},
): void {
  // Multi-vault isolation: namespace the counts by appId.
  recordModalOpen("open-construct-deps", options.source ?? "palette", app);
  runOpen(app, plugin ?? null);
}

// Skeleton-first open. Running the full
// dep-note vault scan BEFORE creating the modal would make a click on the
// command produce a click → blank → modal-pop sequence on large vaults
// (`cachedRead` per markdown file is hundreds of ms). Instead the modal opens
// immediately with a centered spinner skeleton, then the body is async-
// replaced when the scan resolves (mirrors conflict-dashboard-modal).
function runOpen(
  app: App,
  plugin: ConstructDepsModalPlugin | null,
): void {
  const hubState = consumeLastHubState();
  const hubTargetPath = hubState?.activeTab === "lineage" ? hubState.targetPath : undefined;
  const target = hubTargetPath !== undefined
    ? (hubTargetPath ? app.vault.getAbstractFileByPath(hubTargetPath) : null)
    : resolveActivePlasmidFile(app);
  if (!target) {
    if (hubTargetPath === undefined) notify.warn("Open a construct note.");
    // No active file → open the empty-state modal directly so the user
    // sees the "open a construct note first" prompt instead of a phantom
    // spinner that immediately turns into the empty state.
    try {
      new ConstructDepsModal(app, { targetPath: "", notes: [] }, plugin).open();
    } catch (err) {
      notify.error("Open construct dependencies", err);
    }
    return;
  }

  // Seed the modal with an empty note list; pendingData = true makes
  // onOpen() render the skeleton until setData() resolves.
  const targetPath = target instanceof TFile ? target.path : hubTargetPath ?? "";
  const modal = new ConstructDepsModal(
    app,
    { targetPath, notes: [] },
    plugin,
    { pendingData: true },
  );
  modal.setRetargetHandler(() => {
    void retargetConstructDepsModal(app, modal);
  });

  try {
    modal.open();
  } catch (err) {
    notify.error("Open construct dependencies", err);
    return;
  }

  const load = (): void => {
    queueMicrotask(async () => {
      try {
        const notes = await collectConstructDepNotes(app);
        const identityLookup = await identityLookupForApp(app);
        // Re-read the active file at resolve time — the user may have
        // switched the active note while the scan was in flight.
        const currentPath = hubTargetPath !== undefined
          ? targetPath
          : targetPath || (resolveActivePlasmidFile(app)?.path ?? "");
        modal.setData({ targetPath: currentPath, notes, identityLookup });
      } catch (err) {
        modal.setError(err, () => {
          modal.setSkeleton();
          load();
        });
      }
    });
  };
  load();
}

/**
 * Re-target an open Lineage view at the active note. The stand-alone window
 * and the Visualize hub's Lineage tab both wire their Recompute button here.
 */
export async function retargetConstructDepsModal(app: App, modal: ConstructDepsModal): Promise<void> {
  const target = resolveActivePlasmidFile(app);
  if (!target) {
    modal.retarget({ targetPath: "", notes: [] });
    return;
  }
  // Flip aria-busy on the canvas wrap so screen-reader users hear
  // "busy" while the vault scan runs and "idle" once the rebuild paints.
  modal.setBusy(true);
  try {
    const notes = await collectConstructDepNotes(app);
    modal.retarget({ targetPath: target.path, notes, identityLookup: await identityLookupForApp(app) });
  } finally {
    modal.setBusy(false);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Vault scan
// ────────────────────────────────────────────────────────────────────────────

/**
 * Same 2-minute convergence window vault-utils applies to its plasmid parse
 * cache (and inventory-modal-bootstrap to its kind pre-filter): a note
 * modified this recently may not be reflected in metadataCache yet, so the
 * prose-link pre-filter must not trust a negative (linkless) cache record.
 */
const RECENT_FILE_CACHE_BYPASS_MS = 2 * 60 * 1000;

function isRecentlyModifiedVaultFile(file: { stat?: { mtime?: number } }): boolean {
  return Date.now() - (file.stat?.mtime ?? 0) < RECENT_FILE_CACHE_BYPASS_MS;
}

/**
 * Walk every markdown file, read its metadata cache + body, and translate
 * the relevant frontmatter into a ConstructDepNote. We additionally scan
 * the body for "Derived from [[…]]" links so legacy notes participate.
 *
 * Exported for regression tests; production callers use
 * `openConstructDepsModal` / `retargetConstructDepsModal`.
 */
export async function collectConstructDepNotes(app: App): Promise<ConstructDepNote[]> {
  const files = app.vault.getFiles();
  const exportRoots = vaultExportRoots(app);
  const notes: ConstructDepNote[] = [];
  const derivedRegex = /Derived from \[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;

  for (const file of files) {
    if (file.extension.toLowerCase() !== "md") continue;
    if (!isDefaultScopePath(file.path, { exportRoots })) continue;
    const cache = app.metadataCache.getFileCache(file);
    const fm = (cache?.frontmatter ?? null) as Record<string, unknown> | null;
    if (isRepairStubFrontmatter(fm)) continue;

    const parents: string[] = [];
    const primersUsed: string[] = [];
    const operationInputs: string[] = [];
    const sources: string[] = [];
    let sawSource = false;
    const molbioIds = fm ? readStringList(fm.molbio_id ?? fm["molbio-id"]) : [];
    const inventoryKind = fm && [fm["molbio-kind"], fm.type]
      .some((value) => typeof value === "string" && value.trim().toLowerCase() === "inventory");
    const inventoryIds = inventoryKind && fm
      ? readStringList(fm.id ?? fm.inventoryId ?? fm["inventory-id"] ?? fm.inventory_id ?? fm.uid)
      : [];
    let operationOutput: string | undefined;
    let operationKind: string | undefined;
    let kind: ConstructDepKind | string | undefined;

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
      // Imports retain their operation provenance, but the note itself is a
      // plasmid or construct. Classify that artifact before operation slugs.
      if (!kind && fm.type === "plasmid") kind = "plasmid";
      if (!kind && fm.type === "construct") kind = "construct";
      if (!kind && fm.type === "molbio-operation-report") kind = "operation";
      if (!kind && operationKind) kind = "operation";
      // Heuristic: notes with structured plasmid metadata are constructs.
      if (
        !kind
        && (fm["molbio-features"] != null || fm["molbio-length"] != null || fm.kind === "plasmid")
      ) {
        kind = "construct";
      }
    }

    // Body scan for "Derived from [[…]]" links so legacy notes participate.
    //
    // Perf pre-filter: this read exists only to
    // feed the wikilink regex below, and Obsidian's metadata cache already
    // records every wikilink a note contains (`links`, `embeds`,
    // `frontmatterLinks`). When a converged cache record shows the note has
    // no links at all, the regex cannot match, so the read is skipped
    // without changing the resulting note set. Cache-missing (cold-start
    // fallback) and recently-modified notes (metadataCache can lag an
    // external writer inside the same 2-minute convergence window
    // vault-utils applies to its plasmid parse cache) always keep the
    // current read path.
    const cacheRulesOutProseLinks =
      cache != null
      && (cache.links == null || cache.links.length === 0)
      && (cache.embeds == null || cache.embeds.length === 0)
      && (cache.frontmatterLinks == null || cache.frontmatterLinks.length === 0)
      // Wikilinks inside fenced code blocks are not indexed, so any note with a
      // code section keeps the read path (plasmid notes are read as before).
      && !(cache.sections ?? []).some((section) => section.type === "code")
      && !isRecentlyModifiedVaultFile(file);
    if (!cacheRulesOutProseLinks) {
      try {
        const content = await app.vault.cachedRead(file);
        for (const match of content.matchAll(derivedRegex)) {
          const parent = match[1];
          if (parent && !parents.includes(parent)) parents.push(parent);
        }
      } catch {
        // Body unreadable — skip prose enrichment.
      }
    }

    // Filter out empty notes so we don't bloat the fact set.
    const hasAnySignal =
      parents.length > 0
      || primersUsed.length > 0
      || operationInputs.length > 0
      || sawSource
      || operationOutput
      || kind != null
      || molbioIds.length > 0
      || inventoryIds.length > 0;

    if (!hasAnySignal) continue;

    let displayTitle = readFirstString(fm?.["plasmid-name"] ?? fm?.["molbio-name"] ?? fm?.name ?? fm?.title) ?? file.basename;
    if (displayTitle === "Plasmid") {
      try {
        const body = await app.vault.cachedRead(file);
        const block = body.match(/```plasmid\s*\n([\s\S]*?)```/i)?.[1];
        displayTitle = block?.match(/^\s*name:\s*["']?([^\n"']+)/m)?.[1]?.trim() || displayTitle;
      } catch { /* Retain the file title when its body is unavailable. */ }
    }
    notes.push({
      path: file.path,
      title: displayTitle,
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
  }
  // Tag plasmid/source/primer kinds based on common path conventions when no
  // explicit kind was discovered. This is a best-effort heuristic — the engine
  // tolerates omitted kinds and the modal still renders nodes faithfully.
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
// Frontmatter parsing helpers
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

async function identityLookupForApp(app: App): Promise<VaultPathIdentityLookup | undefined> {
  const index = getVaultNoteIndex(app);
  if (!index) return undefined;
  await index.ensureReady();
  await index.settle();
  return (reference) => index.identityPathCandidates(reference);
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
