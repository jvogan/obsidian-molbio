import {
  NOTION_DATA_SOURCE_SPECS,
  buildNotionSyncApplyPlan,
  buildNotionSyncPreflight,
  normalizeNotionDataSourceMappings,
  type NotionDataSourceMapping,
  type NotionDataSourceMappingInput,
  type NotionSyncDryRun,
} from "../../../src/notion-sync";
import type { NotionDataSourceSummary, NotionSyncClient } from "./client";

export interface LocalSetupInput {
  databaseId?: string;
  databaseTitle?: string;
  dataSourceMappings?: NotionDataSourceMappingInput;
}

export interface LocalSetupResult {
  databaseId: string;
  dataSources: Array<NotionDataSourceMapping & { title: string }>;
  warnings: string[];
}

export async function ensureLocalNotionWorkspace(client: NotionSyncClient, parentPageId: string, input: LocalSetupInput = {}): Promise<LocalSetupResult> {
  const storedMappings = normalizeNotionDataSourceMappings(input.dataSourceMappings);
  let databaseId = input.databaseId ?? storedMappings.find((mapping) => mapping.notionDatabaseId)?.notionDatabaseId;
  let existing: NotionDataSourceSummary[] = [];

  if (databaseId) {
    const database = await client.retrieveDatabase(databaseId);
    if (!database.parentPageId || database.parentPageId !== parentPageId) throw new Error("The database parent does not match the selected parent page.");
    existing = database.dataSources;
  } else {
    const initialSpec = NOTION_DATA_SOURCE_SPECS[0];
    const database = await client.createDatabase(parentPageId, initialSpec, input.databaseTitle ?? "MolBio Team Workspace");
    databaseId = database.id;
    existing = database.dataSources;
  }
  if (!databaseId) throw new Error("Notion database id is required after setup");

  const preflight = buildNotionSyncPreflight({
    parentPageId,
    databaseId,
    existingDataSources: existing.map((entry) => ({
      ...entry,
      specId: NOTION_DATA_SOURCE_SPECS.find((spec) => spec.title === entry.title)?.id,
    })),
    dataSourceMappings: storedMappings,
  });
  const dataSources = [...preflight.mappedDataSources];

  for (const spec of preflight.missingDataSources) {
    const created = await client.createDataSource(databaseId, spec);
    dataSources.push({
      specId: spec.id,
      notionDataSourceId: created.id,
      notionDatabaseId: databaseId,
      title: created.title,
      properties: created.properties,
      updatedAt: new Date().toISOString(),
    });
  }

  return { databaseId, dataSources, warnings: preflight.warnings };
}

export async function applyDryRunWithClient(client: NotionSyncClient, dryRun: NotionSyncDryRun): Promise<{ applied: number; skipped: number; warnings: string[] }> {
  const plan = buildNotionSyncApplyPlan(dryRun);
  // Refuse a sequentially stale create before issuing any writes. Notion does
  // not provide an atomic uniqueness claim, so concurrent creators still need
  // external serialization.
  for (const request of plan.requests) {
    if (request.action !== "create_page") continue;
    const parent = (request.body.parent ?? {}) as { data_source_id?: string };
    const dataSourceId = parent.data_source_id ?? request.dataSourceId ?? NOTION_DATA_SOURCE_SPECS[0].id;
    if (await client.findPageByMolBioId(dataSourceId, request.molbioId)) {
      throw new Error(`${request.molbioId}: Notion row already exists; refresh the dry run before applying.`);
    }
  }
  let applied = 0;
  for (const request of plan.requests) {
    if (request.action === "create_page") {
      const parent = (request.body.parent ?? {}) as { data_source_id?: string };
      await client.createPage(parent.data_source_id ?? request.dataSourceId ?? NOTION_DATA_SOURCE_SPECS[0].id, (request.body.properties ?? {}) as Record<string, unknown>);
      applied++;
    } else if (request.action === "archive_page") {
      await client.archivePage(request.notionPageId ?? request.path.split("/").pop() ?? "");
      applied++;
    } else {
      await client.updatePage(request.notionPageId ?? request.path.split("/").pop() ?? "", (request.body.properties ?? {}) as Record<string, unknown>);
      applied++;
    }
  }
  return { applied, skipped: dryRun.summary.skip + dryRun.summary.conflict, warnings: plan.warnings };
}
