/** Pure Inventory Database Health Center data model.
 *
 * The existing Index Health modal can consume this report without knowing
 * inventory-specific repair rules. It deliberately reports actionable
 * quarantine/recovery state rather than silently choosing a winner.
 */
import { inventoryAmountUnitError, inventoryWellError, normalizeInventoryIdentity, normalizeInventoryWell } from "./notebook-inventory";
import { inventoryStockBarcodeKey, inventoryStockHoldsTube, inventoryStockWellKey } from "./inventory-stock-constraints";
import type { InventoryItem, InventoryIndexResult } from "./notebook-inventory";
import { computeVaultRevision, normalizeVaultRevision } from "./vault-revision";
import type { InventoryDriftReport } from "./plasmid-inventory-link";
import type {
  InventoryOperationJournalRecord,
  InventoryOperationPhase,
} from "./inventory-operation-journal";
import { inventoryOperationJournalPath } from "./inventory-operation-journal";

export interface InventoryHealthInput {
  index: InventoryIndexResult;
  journals?: readonly InventoryOperationJournalRecord[];
  drift?: InventoryDriftReport;
  malformedDates?: readonly { path: string; field: string; value: string }[];
  blockedSecretArtifacts?: readonly { path: string; reason: string }[];
  legacyProperties?: readonly { path: string; changes: readonly string[]; repairable?: boolean }[];
  forkResolutions?: readonly {path:string;operationIds:readonly string[];reason:string;reviewedAt:string;requestId:string}[];
}

export interface InventoryHealthReport {
  generatedAt: number;
  issues: InventoryHealthIssue[];
  identity: {
    duplicateIds: number;
    missingIds: number;
    quarantined: InventoryIndexResult["quarantined"];
    repairDrafts: InventoryRepairDraft[];
  };
  transactions: {
    incompleteOperations: Array<InventoryOperationJournalRecord & { action: "recover" | "needs-review" }>;
    reviewedForks?: InventoryHealthInput["forkResolutions"];
  };
  relationships: {
    oneSidedLinks: number;
    staleBacklinks: number;
    broken: InventoryDriftReport["brokenPlasmidLinks"];
    orphanedPlasmidStocks: InventoryDriftReport["orphanedPlasmidStocks"];
    missingReverseLinks: NonNullable<InventoryDriftReport["missingReverseLinks"]>;
  };
  files: {
    malformedDates: Array<{ path: string; field: string; value: string }>;
    blockedSecretArtifacts: Array<{ path: string; reason: string }>;
    legacyProperties: Array<{ path: string; changes: readonly string[]; repairable?: boolean }>;
  };
  summary: { issueCount: number; needsReview: boolean };
}

export interface InventoryHealthIssue {
  kind: "stock-details" | "identity" | "operation" | "broken-link" | "orphaned-stock" | "stale-backlink" | "missing-backlink" | "malformed-date" | "blocked-artifact" | "legacy-properties";
  path: string;
  affectedPath?: string;
  detail: string;
  action: "review-note" | "recover-operation" | "fix-link" | "remove-backlink" | "add-backlink" | "correct-date" | "remove-artifact" | "repair-properties";
  actionLabel: string;
}

/** Preview-only repair material for a quarantined record. It is never written
 * automatically: the user must inspect the source note and deliberately
 * apply the stable id / status change. */
export interface InventoryRepairDraft {
  sourcePath: string;
  stableId: string;
  markdown: string;
}

export function buildInventoryHealthReport(input: InventoryHealthInput): InventoryHealthReport {
  const index = input?.index;
  const resolutions = index?.identityResolutions ?? [];
  const duplicateIds = new Set(
    resolutions.filter((resolution) => resolution.state === "duplicate").map((resolution) => resolution.id),
  ).size;
  const missingIds = resolutions.filter((resolution) => resolution.state === "missing").length;
  const journals = (input?.journals ?? []).filter((record) => !["committed", "rolled-back"].includes(record.phase));
  const incompleteOperations = journals.map((record) => ({
    ...record,
    action: operationAction(record.phase),
  }));
  // File sync can retain two locally committed branches while selecting only
  // one stock post-image. Their shared pre-image is review evidence, never an
  // instruction to add deltas or rewrite quantities. Copies of one journal
  // must not turn a single operation into an apparent concurrent branch.
  const committedById = new Map<string, InventoryOperationJournalRecord>();
  for (const record of input?.journals ?? []) {
    if (record.phase === "committed" && record.operationId && !committedById.has(record.operationId)) {
      committedById.set(record.operationId, record);
    }
  }
  const branches = new Map<string, InventoryOperationJournalRecord[]>();
  for (const record of committedById.values()) {
    const itemId = normalizeInventoryIdentity(record.itemId);
    const revision = normalizeVaultRevision(record.expectedRevision);
    if (!itemId || !revision) continue;
    const key = JSON.stringify([itemId, revision]);
    const group = branches.get(key);
    if (group) group.push(record);
    else branches.set(key, [record]);
  }
  const itemsById = new Map((index?.items ?? []).map(item => [normalizeInventoryIdentity(item.id), item]));
  const conflictingOperations = [...branches.values()].filter(group => group.length > 1).filter(group=>{
    const ids=group.map(record=>record.operationId).sort();
    const item=itemsById.get(normalizeInventoryIdentity(group[0].itemId));
    return !(input.forkResolutions??[]).some(review=>review.path===(item?.path??group[0].sourcePath) && JSON.stringify([...new Set(review.operationIds)].sort())===JSON.stringify(ids));
  });
  const drift = input?.drift;
  const broken = drift?.brokenPlasmidLinks ?? [];
  const orphanedPlasmidStocks = drift?.orphanedPlasmidStocks ?? [];
  const staleBacklinks = (drift?.unmatchedFrontmatterStocks?.length ?? 0) + (drift?.movedStockLinks?.length ?? 0);
  const missingReverseLinks = drift?.missingReverseLinks ?? [];
  const malformedDates = [...(input?.malformedDates ?? [])];
  const blockedSecretArtifacts = [...(input?.blockedSecretArtifacts ?? [])];
  const legacyProperties = [...(input?.legacyProperties ?? [])];
  const quarantined = [...(index?.quarantined ?? [])];
  const repairDrafts = quarantined.filter(record => !record.outsideTeam).map(buildInventoryRepairDraft);
  const wells = new Map<string, InventoryItem[]>();
  const barcodes = new Map<string, InventoryItem[]>();
  for (const item of index?.items ?? []) {
    if (!inventoryStockHoldsTube(item)) continue;
    const barcode = inventoryStockBarcodeKey(item);
    if (barcode) {
      const owners = barcodes.get(barcode);
      if (owners) owners.push(item);
      else barcodes.set(barcode, [item]);
    }
    const key = inventoryStockWellKey(item);
    if (!key) continue;
    const occupants = wells.get(key);
    if (occupants) occupants.push(item);
    else wells.set(key, [item]);
  }
  const issues: InventoryHealthIssue[] = [
    ...conflictingOperations.map((group): InventoryHealthIssue => {
      const records = [...group].sort((a, b) => a.operationId.localeCompare(b.operationId));
      const item = itemsById.get(normalizeInventoryIdentity(records[0].itemId));
      return {
        kind: "stock-details", path: item?.path ?? records[0].sourcePath,
        affectedPath: inventoryOperationJournalPath(records[0].operationId),
        detail: `Concurrent stock changes for ${item?.id ?? records[0].itemId}: ${records.length} committed operations started from the same stock version (${records.map(record => record.operationId).join(", ")}). Review their transactions and remaining quantity.`,
        action: "review-note", actionLabel: "Review concurrent changes",
      };
    }),
    ...[...barcodes.values()].filter(owners => owners.length > 1).map((owners): InventoryHealthIssue => ({
      kind: "stock-details", path: owners[0].path, affectedPath: owners[1].path,
      detail: `Shared barcode: ${owners[0].barcode?.trim()} (${owners.map(item => item.id).join(", ")}). Review each stock's barcode.`,
      action: "review-note", actionLabel: "Review shared barcode",
    })),
    ...[...wells.values()].filter(occupants => occupants.length > 1).map((occupants): InventoryHealthIssue => ({
      kind: "stock-details", path: occupants[0].path, affectedPath: occupants[1].path,
      detail: `Shared well: ${[occupants[0].location.freezer, occupants[0].location.shelf, occupants[0].location.box, (normalizeInventoryWell(occupants[0].location.well) ?? occupants[0].location.well?.trim())].filter(Boolean).join(" · ")} (${occupants.map(item => item.id).join(", ")}). Review each stock's location.`,
      action: "review-note", actionLabel: "Review shared well",
    })),
    ...(drift?.movedStockLinks ?? []).map((record): InventoryHealthIssue => ({
      kind: "stale-backlink", path: record.plasmidPath, affectedPath: record.itemPath,
      detail: `Stock ${record.itemId} moved to ${record.itemPath}; update its saved link ${record.oldPath}.`,
      action: "review-note", actionLabel: "Review moved stock",
    })),
    ...(index?.items ?? []).flatMap((item): InventoryHealthIssue[] =>
      [inventoryAmountUnitError(item.amount), inventoryWellError(item.location)].filter((detail): detail is string => !!detail)
        .map(detail => ({ kind: "stock-details", path: item.path, detail, action: "review-note", actionLabel: "Review item" }))),
    ...quarantined.map((record): InventoryHealthIssue => ({
      kind: "identity", path: record.path, detail: record.reason,
      action: "review-note", actionLabel: "Review item",
    })),
    ...incompleteOperations.map((record): InventoryHealthIssue => ({
      kind: "operation", path: inventoryOperationJournalPath(record.operationId), detail: `Operation ${record.operationId} · ${record.phase}`,
      action: record.action === "recover" ? "recover-operation" : "review-note",
      actionLabel: record.action === "recover" ? "Recover operation" : "Review operation",
    })),
    ...broken.map((record): InventoryHealthIssue => ({
      kind: "broken-link", path: record.itemPath, affectedPath: record.plasmidPath,
      detail: record.matches?.length
        ? `Plasmid link ${record.plasmidPath} matches ${record.matches.length} notes: ${record.matches.join(", ")}. Choose the exact path.`
        : `Plasmid link ${record.plasmidPath} does not resolve. Choose an existing plasmid note.`,
      action: "fix-link", actionLabel: "Fix plasmid link",
    })),
    ...orphanedPlasmidStocks.map((record): InventoryHealthIssue => ({
      kind: "orphaned-stock", path: record.itemPath, detail: "Stock has no plasmid link",
      action: "fix-link", actionLabel: "Link plasmid",
    })),
    ...(drift?.unmatchedFrontmatterStocks ?? []).map((record): InventoryHealthIssue => ({
      kind: "stale-backlink", path: record.plasmidPath,
      detail: record.forwardPlasmidPath
        ? `Stock ${record.missingStockId} links to ${record.forwardPlasmidPath}`
        : `Stock ${record.missingStockId} is missing`,
      action: record.forwardPlasmidPath ? "review-note" : "remove-backlink",
      actionLabel: record.forwardPlasmidPath ? "Review stock link" : "Remove stock link",
    })),
    ...missingReverseLinks.map((record): InventoryHealthIssue => ({
      kind: "missing-backlink", path: record.plasmidPath, affectedPath: record.itemPath,
      detail: `Stock ${record.itemId} is missing from this plasmid`,
      action: "add-backlink", actionLabel: "Add stock link",
    })),
    ...malformedDates.map((record): InventoryHealthIssue => ({
      kind: "malformed-date", path: record.path, detail: `${record.field}: ${record.value}`,
      action: "correct-date", actionLabel: "Correct date",
    })),
    ...blockedSecretArtifacts.map((record): InventoryHealthIssue => ({
      kind: "blocked-artifact", path: record.path, detail: record.reason,
      action: "remove-artifact", actionLabel: "Review artifact",
    })),
    ...legacyProperties.map((record): InventoryHealthIssue => ({
      kind: "legacy-properties", path: record.path, detail: record.changes.join("; "),
      action: record.repairable === false ? "review-note" : "repair-properties",
      actionLabel: record.repairable === false ? "Review note" : "Review properties repair",
    })),
  ];
  const issueCount = issues.length;
  return {
    generatedAt: Date.now(),
    issues,
    identity: { duplicateIds, missingIds, quarantined, repairDrafts },
    transactions: { incompleteOperations, reviewedForks: input.forkResolutions ?? [] },
    relationships: {
      oneSidedLinks: broken.length + orphanedPlasmidStocks.length + staleBacklinks + missingReverseLinks.length,
      staleBacklinks,
      broken: [...broken],
      orphanedPlasmidStocks: [...orphanedPlasmidStocks],
      missingReverseLinks: [...missingReverseLinks],
    },
    files: { malformedDates, blockedSecretArtifacts, legacyProperties },
    summary: {
      issueCount,
      needsReview: issueCount > 0,
    },
  };
}

/** Build a deterministic, schema-valid draft without touching the vault. */
export function buildInventoryRepairDraft(
  record: InventoryIndexResult["quarantined"][number],
): InventoryRepairDraft {
  const digest = computeVaultRevision(record.path).replace(/^sha256:/, "").slice(0, 16);
  const stableId = `REPAIR-${digest}`;
  const label = record.id ? `${record.id} (${record.path})` : record.path;
  const markdown = [
    "---",
    "molbio-kind: inventory",
    `id: ${JSON.stringify(stableId)}`,
    `name: ${JSON.stringify(`Needs review: ${label}`)}`,
    "kind: other",
    "status: needs-review",
    "repair-stub: true",
    "---",
    "",
    "# Inventory repair draft",
    "",
    `Source note: ${record.path}`,
    "",
    `Reason: ${record.reason}`,
    "",
    "Complete the managed fields, then deliberately remove `repair-stub: true` and change `status: needs-review` to an active status to activate this record.",
    "",
  ].join("\n");
  return { sourcePath: record.path, stableId, markdown };
}

function operationAction(phase: InventoryOperationPhase): "recover" | "needs-review" {
  return phase === "rollback-required" || phase === "transaction-created" || phase === "prepared"
    ? "recover"
    : "needs-review";
}
