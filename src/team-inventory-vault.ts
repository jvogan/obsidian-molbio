/** Production-engine adapter for the single-authority coordinator. No cloud/server surface. */
import type { App } from "obsidian";
import { buildInventoryItemMarkdown, buildInventoryTransaction, inventoryAmountSign, mutateInventoryItemMarkdown,
  parseInventoryItemMarkdown, normalizeInventoryIdentity, readInventoryOperationWitness,
  stampInventoryOperationWitness, isInventoryReservedNamespacePath, type InventoryItem } from "./notebook-inventory";
import { bulkImport, canonicalInventoryItemPath, canonicalInventoryStockList, inventoryStockAddition, inventoryStockRemoval, scanImportPlasmids, resolveImportedPlasmidPath, type BulkImportOptions } from "./notebook-inventory-import";
import { assertInventoryStockAvailable, withInventoryStockWrite, invalidateInventoryStockIndex, rawFrontmatterDeclaresInventory, reconcileInventoryStockOwner } from "./inventory-stock-constraints";
import { listInventoryOperationJournalFiles, parseInventoryOperationJournalMarkdown, recoverInventoryOperations,
  type InventoryOperationJournalRecord } from "./inventory-operation-journal";
import { computeVaultRevision } from "./vault-revision";
import { INTERRUPTED_APPLY, unreadableNow, TeamInventoryBlockedError, type TeamInventoryExecutor, type TeamInventoryPlan, type TeamInventoryRequest, type TeamInventoryEffect } from "./team-inventory";
import {isCanonicalInventoryStockPath} from "./inventory-canonical-scope";
import {isTeamInventoryKnownStockPath, teamInventoryRestorableArtifact} from "./team-inventory-access";
import {vaultExportRoots} from "./vault-scope";
import {inventoryStockIdFromReference} from "./plasmid-inventory-link";

/** FIX18 T2: every verdict but accepted that Recover interrupted requests gives a use, a restock or an edit. */
export { INTERRUPTED_APPLY } from "./team-inventory";

interface Recipe {
  kind: "import" | "adopt" | "revert";
  item: InventoryItem;
  text?: string;
  options?: BulkImportOptions;
  previousJournals: string[];
  beforeItem?: InventoryItem;
  restoreSource?: string;
  previousPath?: string;
}
const columns = ["id", "name", "kind", "status", "amount", "concentration", "sequence", "expiry", "vendor", "catalog", "lot", "barcode",
  "receivedAt", "openedAt", "owner", "biosafety", "storageTemp", "freezeThawCount", "derivativeOf", "plasmidPath", "initialAmount",
  "reorderThresholdAmount", "reorderThresholdPercent", "reorderTargetAmount", "notes", "tags", "links", "freezer", "shelf", "box", "well", "locationNotes"] as const;
function itemCsv(item: InventoryItem, current: InventoryItem | null): string {
  const tags = item.tags ?? [];
  const unchangedTags = current && JSON.stringify(tags) === JSON.stringify(current.tags ?? []);
  const unchangedPercent = current && item.reorderThresholdPercent === current.reorderThresholdPercent;
  // Keep the saved tag order and numeric precision when the request leaves these fields alone.
  const includedColumns = columns.filter(key => !(unchangedTags && (key === "tags" || key === "links"))
    && !(unchangedPercent && key === "reorderThresholdPercent"));
  const values: Record<string, unknown> = {
    ...item,
    tags: JSON.stringify(tags.filter(tag => !tag.startsWith("link:"))),
    links: JSON.stringify(tags.filter(tag => tag.startsWith("link:")).map(tag => tag.slice(5))),
    reorderThresholdPercent: item.reorderThresholdPercent === undefined ? undefined : item.reorderThresholdPercent * 100,
    freezer: item.location.freezer, shelf: item.location.shelf, box: item.location.box, well: item.location.well,
    locationNotes: item.location.notes,
  };
  return includedColumns.join(",") + "\n" + includedColumns.map(key => `"${String(values[key] ?? "").replace(/"/g, '""')}"`).join(",") + "\n";
}
export function teamInventoryRegistrationPath(item: Pick<InventoryItem, "id" | "name">): string {
  return canonicalInventoryItemPath("Inventory", item.id, [], 2, item.name);
}

export function createTeamInventoryVaultExecutor(app: App, options: {
  /** Root-owned scoped bypass for central team-role guards. Never supplied by request JSON. */
  withExecutionContext?: <T>(run: () => Promise<T>) => Promise<T>;
} = {}): TeamInventoryExecutor {
  const scoped = options.withExecutionContext ?? (<T>(run: () => Promise<T>) => run());
  const read = async (path: string): Promise<string | null> => {
    const file = app.vault.getAbstractFileByPath(path);
    if (!file) return null;
    if (!("extension" in file) || file.extension !== "md") throw new Error(`${path} is not a Markdown stock note.`);
    return app.vault.read(file as never);
  };
  const journals = async () => {
    const out: Array<{ path: string; source: string; record: InventoryOperationJournalRecord }> = [];
    for (const file of listInventoryOperationJournalFiles(app.vault)) {
      const source = await app.vault.read(file as never);
      const parsed = parseInventoryOperationJournalMarkdown(source, file.path);
      if (!parsed) throw new Error(`${file.path}: unreadable inventory journal; review before team writes.`);
      out.push({ path: file.path, source, record: parsed });
    }
    return out;
  };
  const readArtifact = async (path: string): Promise<string | null> => {
    const file = app.vault.getAbstractFileByPath(path);
    if (!file) return null;
    if (!("extension" in file)) throw new Error(`${path} is not an inventory evidence file.`);
    return app.vault.read(file as never);
  };
  const effect = (path: string, source: string, details?: unknown): TeamInventoryEffect => {
    return { path, source, revision: computeVaultRevision(source), ...(details === undefined ? {} : { details }) };
  };
  // Re-read every third pass when sync sends no event.
  const plasmids = new Map<string, [string,string,string|null,number]>();
  const adapter: TeamInventoryExecutor = {
    read,
    readArtifact,
    invalidate:path=>{plasmids.delete(path);},
    async linkedPlasmids(stocks, cached) {
      const ids = new Set(stocks.flatMap(stock => [stock.itemId, inventoryStockIdFromReference(`[[${stock.path}]]`)]).map(normalizeInventoryIdentity)), out = [];
      for (const file of app.vault.getMarkdownFiles()) {
        if (isInventoryReservedNamespacePath(file.path)) continue;
        const cache = app.metadataCache.getFileCache(file);
        if (cache && !["inventory-stocks", "inventoryStocks", "inventory_stocks", "inventory-stock-notes"].some(key => key in (cache.frontmatter ?? {}))) continue;
        const stamp = `${file.stat.mtime}:${file.stat.size}`;
        let entry = plasmids.get(file.path);
        try {
          if (!cached || !entry || entry[0] !== stamp || --entry[3] <= 0) {
            const source = await app.vault.read(file);
            entry = [stamp,source,canonicalInventoryStockList(file.path, source),3];
            plasmids.set(file.path, entry);
          }
        } catch { continue; }
        const [,source,list] = entry;
        if (list !== null && (JSON.parse(list) as unknown[]).flat().some(value => ids.has(normalizeInventoryIdentity(inventoryStockIdFromReference(value))))) out.push({path:file.path,source});
      }
      return out;
    },
    async restoreArtifact(path, reviewedRevision, source) {
      if (!teamInventoryRestorableArtifact(path)) throw new Error("Restore this file in its own editor, then keep the change here.");
      await scoped(async () => {
        const file = app.vault.getAbstractFileByPath(path);
        const restore = (current: string | null) => {
          if ((current === null ? null : computeVaultRevision(current)) !== reviewedRevision) throw new Error("The file changed after your review. Compare it again.");
          return source;
        };
        if (file) await app.vault.process(file as never, restore);
        else await app.vault.create(path, restore(null));
      });
    },
    async listInventory() {
      const stocks: Array<{ path: string; itemId: string; source: string }> = [];
      const roots = vaultExportRoots(app);
      for (const file of app.vault.getMarkdownFiles()) {
        if (isInventoryReservedNamespacePath(file.path) || !isCanonicalInventoryStockPath(file.path, roots) && !isTeamInventoryKnownStockPath(app.vault, file.path)) continue;
        const source = await app.vault.read(file);
        try {
          const item = parseInventoryItemMarkdown(source, file.path);
          stocks.push({ path: file.path, itemId: item.id, source });
        } catch (error) { if (rawFrontmatterDeclaresInventory(source)) throw error; }
      }
      return stocks;
    },
    sameStockList(path, current, recorded) {
      // An operation file or a transaction note is never compared this way, whatever properties it was given.
      // Every key the import reads as a stock list counts, with its values as written: a second key or another link form is a change.
      const held = canonicalInventoryStockList(path, recorded);
      return held !== null && held === canonicalInventoryStockList(path, current);
    },
    async reviewArtifact(path, revision) {
      // Recheck inside the coordinator queue.
      const file = app.vault.getAbstractFileByPath(path);
      if (!file && revision === null) return;
      if (!file || !("extension" in file)) throw new Error("The file you reviewed is gone.");
      const source = await app.vault.read(file as never);
      if (computeVaultRevision(source) !== revision) throw new Error("The file changed during your review. Compare it again.");
    },
    async findById(itemId) {
      const matches: Array<{ path: string; source: string }> = [];
      const roots = vaultExportRoots(app);
      for (const file of app.vault.getMarkdownFiles()) {
        if (isInventoryReservedNamespacePath(file.path) || !isCanonicalInventoryStockPath(file.path, roots) && !isTeamInventoryKnownStockPath(app.vault, file.path)) continue;
        const source = await app.vault.read(file);
        try {
          const item = parseInventoryItemMarkdown(source, file.path);
          if (normalizeInventoryIdentity(item.id) === normalizeInventoryIdentity(itemId)) matches.push({ path: file.path, source });
        } catch { /* Invalid stock candidates are blocked by production ownership checks before writes. */ }
      }
      return matches;
    },
    async validateFork(path, operationIds, reviewedRevision) {
      const source = await read(path);
      if (source === null || computeVaultRevision(source) !== reviewedRevision) throw new Error("The stock note changed after your review of the conflicting changes. Compare it again.");
      const item = parseInventoryItemMarkdown(source, path);
      const byId = new Map((await journals()).map(entry => [entry.record.operationId, entry.record]));
      const records = operationIds.map(id => byId.get(id));
      if (records.some(record => !record || record.phase !== "committed" || normalizeInventoryIdentity(record.itemId) !== normalizeInventoryIdentity(item.id))
        || new Set(records.map(record => record!.expectedRevision)).size !== 1) throw new Error("These requests are not the conflicting changes recorded for this stock.");
      // Read again after the journal checks, inside the coordinator queue, instead of an identity write.
      const latest = await read(path);
      if (latest === null) throw new Error("The stock note you reviewed is gone.");
      if (computeVaultRevision(latest) !== reviewedRevision) throw new Error("The stock note changed during your review of the conflicting changes. Compare it again.");
    },
    async prepare(request: TeamInventoryRequest, before: string | null, restoreSource?: string): Promise<TeamInventoryPlan> {
      const command = request.command, path = command.kind === "register" ? command.item.path : command.path;
      if (!isCanonicalInventoryStockPath(path, vaultExportRoots(app)) && !isTeamInventoryKnownStockPath(app.vault, path)) throw new Error("Exported snapshots, templates and samples are not part of team inventory.");
      if (!path.endsWith(".md") || path.startsWith("/") || path.split("/").some(part => !part || part === ".." || part.startsWith(".")) || path.includes("\\")) {
        throw new Error("Team inventory needs an exact safe stock-note path.");
      }
      const operationId = `team-${computeVaultRevision(`${request.principal.id}\n${request.requestId}`).slice(7, 55)}`;
      const previousJournals = (await journals()).map(entry => entry.record.operationId);
      // A restore treats a note a crash left unreadable as missing; the write still checks the reviewed bytes.
      let current: InventoryItem | null = null;
      if (before !== null) try { current = parseInventoryItemMarkdown(before, path); } catch (error) { if (command.kind !== "revert") throw error; }
      const beforeRevision = before === null ? null : computeVaultRevision(before);
      if (command.kind === "adopt" || command.kind === "revert") {
        if (!current && command.kind !== "revert") throw new Error("Only an existing, readable stock note can be kept.");
        const item = command.kind === "revert" ? parseInventoryItemMarkdown(restoreSource!, path) : current;
        if (current && normalizeInventoryIdentity(item!.id) !== normalizeInventoryIdentity(current.id)) throw new Error("That saved copy belongs to a different stock.");
        if (command.kind === "adopt" && command.previousPath && current && before !== null) {
          await reconcileInventoryStockOwner(app.vault, current.id, command.previousPath, path, before, "check");
        }
        // A raw restoration may not bypass reciprocal construct-link transactions. A missing or unreadable note has no link to keep in step.
        if (command.kind === "revert" && current && (current.plasmidPath ?? "") !== (item!.plasmidPath ?? "")) throw new Error("Restoring this version would change the construct link. Send an edit instead, so both notes' links stay in step.");
        return { operationId, path, itemId: item!.id, before, beforeRevision, summary: `${command.kind}: ${item!.name}`,
          data: { kind: command.kind, item: item!, previousJournals, ...(command.kind === "adopt" && command.previousPath ? { previousPath: command.previousPath } : {}),
            ...(restoreSource === undefined ? {} : { restoreSource }) } satisfies Recipe };
      }
      const now = Date.parse(request.submittedAt);
      let item: InventoryItem;
      let transaction: ReturnType<typeof buildInventoryTransaction>["transaction"] | undefined;
      if (command.kind === "register") {
        if (before !== null || command.item.path !== teamInventoryRegistrationPath(command.item)) throw new Error(`New stock path must be ${teamInventoryRegistrationPath(command.item)} and unoccupied.`);
        item = { ...command.item, createdAt: now, updatedAt: now };
        buildInventoryItemMarkdown(item); // Production readback/schema validation.
      } else {
        if (!current) throw new Error(`${path} no longer exists.`);
        if (command.kind === "use" || command.kind === "restock") {
          if (inventoryAmountSign(command.amountDelta) !== 1) throw new Error("A use or restock needs a positive amount in units that match the stock.");
          const result = buildInventoryTransaction({ item: current, now: request.submittedAt,
            transaction: { id: operationId, kind: command.kind === "use" ? "used" : "restocked", amountDelta: command.amountDelta,
              actor: request.principal.id, reason: command.reason } });
          item = result.item; transaction = result.transaction;
        } else {
          item = mutateInventoryItemMarkdown(before!, current, command.patch,
            { expectedRevision: command.reviewedRevision, now }).item;
        }
      }
      const clear: string[] = [];
      if (current) {
        for (const key of columns.filter(key => !["tags", "links", "freezer", "shelf", "box", "well", "locationNotes"].includes(key))) {
          if ((current as unknown as Record<string, unknown>)[key] !== undefined && (item as unknown as Record<string, unknown>)[key] === undefined) clear.push(key);
        }
        for (const key of ["freezer", "shelf", "box", "well", "notes"] as const) {
          if (current.location[key] !== undefined && item.location[key] === undefined) clear.push(`location.${key}`);
        }
      }
      const text = itemCsv(item, current);
      const importOptions: BulkImportOptions = { commitMode: "atomic", overwrite: current !== null,
        historyActor: request.principal.id, now, requireRevision: current !== null,
        expectedRevisions: current ? { [path]: beforeRevision! } : {},
        ...(clear.length ? { clearFieldsByRow: { 2: clear } } : {}),
        ...(transaction ? { transactionsByRow: { 2: transaction } } : {}) };
      const preview = await bulkImport(text, app, { ...importOptions, dryRun: true });
      if (preview.errors.length || preview.skipped.length || preview.created.length !== 1 || preview.created[0].path !== path) {
        throw new Error(`Inventory preview refused: ${preview.errors.map(error => error.message).join("; ") || preview.skipped.map(row => row.reason).join("; ") || "target path changed"}`);
      }
      const beforeArtifacts: NonNullable<TeamInventoryPlan["beforeArtifacts"]> = [];
      if (current?.plasmidPath || item.plasmidPath) {
        const constructs = await scanImportPlasmids(app);
        for (const reference of new Set([current?.plasmidPath, item.plasmidPath].filter((value): value is string => !!value))) {
          const resolved = resolveImportedPlasmidPath(reference, constructs);
          if (resolved.state !== "unique" || !resolved.path) throw new Error("Each construct link must point to exactly one note before this change can be recorded.");
          const source = await readArtifact(resolved.path);
          let after = source;
          if (source !== null) {
            const stock = new Map([[item.id, path]]);
            try {
              if (current?.plasmidPath === reference && current.plasmidPath !== item.plasmidPath) after = inventoryStockRemoval(source, resolved.path, stock);
              if (item.plasmidPath === reference) after = inventoryStockAddition(source, resolved.path, stock).markdown;
            } catch (error) { throw new TeamInventoryBlockedError(error instanceof Error ? error.message : String(error)); }
          }
          beforeArtifacts.push({ path: resolved.path, source, write: after !== source });
        }
      }
      return { operationId, path, itemId: item.id, before, beforeRevision, beforeArtifacts, summary: `${command.kind}: ${item.name}`,
        data: { kind: "import", item, ...(current ? {beforeItem:current}:{}), text, options: importOptions, previousJournals } satisfies Recipe };
    },
    async execute(plan) {
      const recipe = plan.data as Recipe;
      return scoped(async () => {
        if (recipe.kind === "import") {
          // Apply has already rebuilt its plan from the current notes. Bind
          // those exact bytes at the import's locked pre-image read.
          const expectedBacklinkRevisions = Object.fromEntries((plan.beforeArtifacts ?? []).map(({ path, source }) =>
            [path, source === null ? null : computeVaultRevision(source)]));
          const report = await bulkImport(recipe.text!, app, { ...recipe.options, expectedBacklinkRevisions });
          if (report.commitStatus !== "committed" || report.created.length !== 1 || report.errors.length || report.created[0].path !== plan.path) {
            throw new Error(`Inventory change refused: ${report.errors.map(error => error.message).join("; ") || report.commitStatus}`);
          }
          const inspected = await adapter.inspect(plan);
          if (inspected.state !== "accepted") throw new Error(`The change could not be confirmed: ${inspected.detail}`);
          return inspected.effect;
        }
        return withInventoryStockWrite(app.vault, recipe.item, async () => {
          if (recipe.previousPath && await read(recipe.previousPath) !== null) throw new Error("The note at the old path is back. Compare both notes again.");
          const file = app.vault.getAbstractFileByPath(plan.path);
          if (plan.beforeRevision === null && recipe.kind === "revert") {
            if (file) throw new Error("A file now exists where the note was missing, so nothing was restored. Compare it again.");
            await assertInventoryStockAvailable(app.vault, recipe.item);
            await app.vault.create(plan.path, stampInventoryOperationWitness(recipe.restoreSource!, plan.operationId));
            invalidateInventoryStockIndex(app.vault, plan.path);
            return effect(plan.path, stampInventoryOperationWitness(recipe.restoreSource!, plan.operationId), { action: "restore-deleted" });
          }
          if (!file || !("extension" in file)) throw new Error("The stock note is gone, so nothing was kept or restored.");
          // A restore may replace this path's own unreadable note (its bytes are checked below); every other stock check still runs.
          const skipped = await assertInventoryStockAvailable(app.vault, recipe.item, undefined, recipe.kind === "revert" ? { repairStub: true } as never : undefined);
          if (recipe.kind === "adopt" && skipped.some(note => !note.ordinary)) {
            throw new Error(`Fix these damaged stock notes before setting up team inventory: ${skipped.filter(note => !note.ordinary).map(note => note.path).join(", ")}`);
          }
          if (recipe.kind === "adopt") {
            if (recipe.previousPath) await reconcileInventoryStockOwner(app.vault, recipe.item.id, recipe.previousPath, plan.path, plan.before!, "check");
            // Adoption writes nothing to the note: compare the reviewed bytes by reading them inside the coordinator queue.
            const latest = await app.vault.read(file as never);
            if (computeVaultRevision(latest) !== plan.beforeRevision) throw new Error("The stock note changed after your review. Compare it again.");
          } else {
            await app.vault.process(file as never, latest => {
              if (computeVaultRevision(latest) !== plan.beforeRevision) throw new Error("The stock note changed after your review. Compare it again.");
              return stampInventoryOperationWitness(recipe.restoreSource!, plan.operationId);
            });
          }
          invalidateInventoryStockIndex(app.vault, plan.path);
          return effect(plan.path, recipe.kind === "adopt" ? plan.before! : stampInventoryOperationWitness(recipe.restoreSource!, plan.operationId), { action: recipe.kind });
        });
      });
    },
    async reconcileMovedOwner(plan) {
      const recipe = plan.data as Recipe;
      const { before } = plan;
      if (recipe.kind !== "adopt" || !recipe.previousPath || !before) throw new Error("The accepted stock move is missing its source.");
      const from = recipe.previousPath;
      await scoped(() => withInventoryStockWrite(app.vault, recipe.item, () =>
        reconcileInventoryStockOwner(app.vault, recipe.item.id, from, plan.path, before, "write")));
    },
    async inspect(plan) {
      const recipe = plan.data as Recipe, source = await read(plan.path);
      if (recipe.kind === "adopt") {
        if (recipe.previousPath && await read(recipe.previousPath) !== null) return { state: "uncertain", detail: "The previous stock path reappeared; rebinding is not established." };
        try {
          if (recipe.previousPath) await reconcileInventoryStockOwner(app.vault, recipe.item.id, recipe.previousPath, plan.path, plan.before!, "check");
          const skipped = await assertInventoryStockAvailable(app.vault, recipe.item);
          if (skipped.some(note => !note.ordinary)) throw new Error("Some damaged stock notes still need fixing.");
        } catch (error) {
          if (unreadableNow(error)) throw error;
          return { state: "uncertain", detail: error instanceof Error ? error.message : String(error) };
        }
        // The read-only CAS can be reclassified only while the exact reviewed bytes remain.
        return source === plan.before ? { state: "accepted", effect: effect(plan.path, plan.before!, { action: "adopt" }) }
          : { state: "uncertain", detail: "Adoption snapshot changed; compare again." };
      }
      if (recipe.kind === "revert") {
        const expected = stampInventoryOperationWitness(recipe.restoreSource!, plan.operationId);
        return source === expected ? { state: "accepted", effect: effect(plan.path, expected, { action: "revert" }) }
          : { state: "uncertain", detail: "This note does not match the recorded version that Restore writes. Compare it before you send a new request." };
      }
      const candidates = (await journals()).filter(({ record }) => !recipe.previousJournals.includes(record.operationId)
        && record.kind === "inventory-bulk-import"
        && record.inputSha256 === computeVaultRevision(recipe.text!)
        && record.bulkTargets?.some(target => target.path === plan.path
          && (target.originalRevision === plan.beforeRevision || record.bulkEvidenceCompacted && target.afterRevision === (source === null ? null : computeVaultRevision(source)))));
      if (candidates.length !== 1) return { state: "uncertain", detail: INTERRUPTED_APPLY };
      let { record } = candidates[0];
      if (!["committed", "rolled-back", "needs-review"].includes(record.phase)) {
        await scoped(() => recoverInventoryOperations(app, undefined, { operationId: record.operationId }));
        record = (await journals()).find(entry => entry.record.operationId === record.operationId)!.record;
      }
      if (record.phase === "rolled-back" && await read(plan.path) === plan.before) return { state: "not-applied", detail: INTERRUPTED_APPLY };
      if (record.phase !== "committed") return { state: "uncertain", detail: INTERRUPTED_APPLY };
      const target = record.bulkTargets?.find(target => target.path === plan.path);
      if (!source || !target || computeVaultRevision(source) !== target.afterRevision || readInventoryOperationWitness(source) !== target.witness) {
        return { state: "uncertain", detail: INTERRUPTED_APPLY };
      }
      for (const transaction of record.bulkTransactions ?? []) {
        const file = app.vault.getAbstractFileByPath(transaction.path);
        if (!file || !("extension" in file) || computeVaultRevision(await app.vault.read(file as never)) !== transaction.revision) {
          return { state: "uncertain", detail: INTERRUPTED_APPLY };
        }
      }
      const backlinkSources = new Map<string, string>();
      for (const backlink of record.bulkBacklinks ?? []) {
        const reviewed = plan.beforeArtifacts?.find(target => target.path === backlink.path);
        if (reviewed && backlink.originalRevision
          && (reviewed.source === null || computeVaultRevision(reviewed.source) !== backlink.originalRevision)) {
          return { state: "uncertain", detail: `${backlink.path} changed after review before the inventory write. Compare it before accepting more requests.` };
        }
        const file = app.vault.getAbstractFileByPath(backlink.path);
        if (!file || !("extension" in file)) return { state: "uncertain", detail: INTERRUPTED_APPLY };
        const source = await app.vault.read(file as never);
        if (computeVaultRevision(source) !== backlink.afterRevision) {
          // Old records retain full-source hashes. Reconstruct their exact post-image before comparing lists.
          const before = reviewed?.source ?? backlink.originalSource;
          try {
            if (computeVaultRevision(before) !== backlink.originalRevision) throw new Error();
            const stock = new Map([[recipe.item.id, plan.path]]);
            let expected = before;
            if (computeVaultRevision(expected) !== backlink.afterRevision) expected = inventoryStockAddition(before, backlink.path, stock).markdown;
            if (computeVaultRevision(expected) !== backlink.afterRevision) expected = inventoryStockRemoval(before, backlink.path, stock);
            if (computeVaultRevision(expected) !== backlink.afterRevision || !adapter.sameStockList!(backlink.path, source, expected)) throw new Error();
          } catch { return { state: "uncertain", detail: INTERRUPTED_APPLY }; }
        }
        backlinkSources.set(backlink.path, source);
      }
      const artifacts: NonNullable<TeamInventoryEffect["artifacts"]> = [];
      const journalPath = candidates[0].path;
      const expectedArtifacts = new Map([[journalPath, computeVaultRevision(candidates[0].source)],
        ...(record.bulkTransactions ?? []).map(target => [target.path, target.revision] as const),
        ...(record.bulkBacklinks ?? []).map(target => [target.path, target.afterRevision] as const)]);
      for (const path of [journalPath, ...(record.bulkTransactions ?? []).map(target => target.path), ...(record.bulkBacklinks ?? []).map(target => target.path)]) {
        const source = await readArtifact(path);
        if (source === null) return { state: "uncertain", detail: `${path} disappeared before accepting complete evidence.` };
        if (computeVaultRevision(source) !== expectedArtifacts.get(path) && !adapter.sameStockList!(path, source, backlinkSources.get(path) ?? "")) return { state: "uncertain", detail: `${path} changed while complete evidence was being collected.` };
        const beforeSource = plan.beforeArtifacts?.find(target => target.path === path)?.source ?? null;
        artifacts.push({ path, source, beforeSource, revision: computeVaultRevision(source) });
      }
      return { state: "accepted", effect: { ...effect(plan.path, source, { journalOperationId: record.operationId,
        transactions: (record.bulkTransactions ?? []).map(target => target.path) }), artifacts } };
    },
  };
  return adapter;
}
