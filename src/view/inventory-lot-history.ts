import type { App } from "obsidian";
import type { InventoryTransactionKind } from "../notebook-inventory";
import { isDefaultScopePath, vaultExportRoots } from "../vault-scope";
import { parseInventoryTransactionMarkdown, type ParsedInventoryTransaction } from "./inventory-ui-helpers";

export const KIND_LABELS: Record<InventoryTransactionKind, string> = {
  created: "Created",
  restocked: "Restocked",
  adjusted: "Adjusted",
  reconciled: "Reconciled",
  merged: "Merged",
  "freeze-cycle": "Freeze cycle",
  transferred: "Transferred",
  moved: "Moved",
  reserved: "Reserved",
  released: "Released",
  aliquoted: "Aliquoted",
  used: "Used",
  depleted: "Depleted",
  disposed: "Disposed",
  thawed: "Thawed",
  "status-change": "Status change",
  note: "Note",
};

export function formatTimestamp(ts: string | undefined): string {
  if (!ts) return "(no timestamp)";
  const parsed = Date.parse(ts);
  if (!Number.isFinite(parsed)) return ts;
  const d = new Date(parsed);
  // Local, compact: 2026-05-24 14:32
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Only read matching transaction notes. An open inventory page can also have
 * recent commits whose frontmatter has not reached the metadata cache yet. */
export async function readLotRecords(
  app: App,
  itemId: string,
  current: () => boolean,
  recent: readonly ParsedInventoryTransaction[] = [],
  notebookTemplatesFolder?: string,
  watching?: Set<string>,
) {
  if (!current()) return null;
  const records = recent.filter(record => record.itemId === itemId);
  const seen = new Set(records.map(record => record.path));
  const matches = app.vault.getMarkdownFiles().filter(file => {
    if (seen.has(file.path)) return false;
    const fm = app.metadataCache.getFileCache(file)?.frontmatter;
    if (typeof fm?.["molbio-kind"] !== "string" || fm["molbio-kind"].trim().toLowerCase() !== "inventory-transaction") return false;
    const id: unknown = fm["item-id"] ?? fm.itemId ?? fm.item_id;
    return typeof id === "string" && id.trim() === itemId;
  });
  const scope = { exportRoots: vaultExportRoots(app, matches), excludeShareExports: true, notebookTemplatesFolder };
  if (watching) for (const file of matches) watching.add(file.path);
  let unreadable = 0;
  for (const file of matches) {
    if (!current()) return null;
    if (!isDefaultScopePath(file.path, scope)) continue;
    try {
      const content = await app.vault.cachedRead(file);
      if (!current()) return null;
      const record = parseInventoryTransactionMarkdown(content, file.path);
      if (record?.itemId === itemId) records.push(record);
    } catch {
      unreadable++;
    }
  }
  return { records, unreadable };
}
