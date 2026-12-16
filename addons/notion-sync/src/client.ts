import {
  NOTION_API_VERSION,
  NOTION_DATA_SOURCE_SPECS,
  buildNotionDataSourceCreateBody,
  buildNotionDatabaseCreateBody,
  notionPropertyNameToFieldKey,
  serializeNotionPropertyValue,
  type NotionDataSourceSpec,
  type NotionExistingDataSource,
  type NotionPageProperties,
  type NotionPropertySchemaSpec,
  type NotionRemoteRow,
} from "../../../src/notion-sync";

export interface NotionDataSourceSummary extends NotionExistingDataSource {
  databaseId?: string;
}

export interface NotionDatabaseSummary {
  id: string;
  title: string;
  parentPageId?: string;
  dataSources: NotionDataSourceSummary[];
}

export interface NotionDataSourceQueryInput {
  filter?: Record<string, unknown>;
  sorts?: readonly Record<string, unknown>[];
  pageSize?: number;
  startCursor?: string;
  filterProperties?: readonly string[];
  resultType?: "page" | "data_source";
  inTrash?: boolean;
}

export interface NotionDataSourceQueryResult {
  results: unknown[];
  nextCursor: string | null;
  hasMore: boolean;
  raw: Record<string, unknown>;
}

export interface NotionSyncClient {
  listDataSources(parentPageId?: string): Promise<NotionDataSourceSummary[]>;
  retrieveDatabase(databaseId: string): Promise<NotionDatabaseSummary>;
  createDatabase(parentPageId: string, initialSpec?: NotionDataSourceSpec, title?: string): Promise<NotionDatabaseSummary>;
  createDataSource(databaseId: string, spec: NotionDataSourceSpec): Promise<NotionDataSourceSummary>;
  queryDataSource(dataSourceId: string, input?: NotionDataSourceQueryInput): Promise<NotionDataSourceQueryResult>;
  queryAllDataSourcePages(dataSourceId: string, input?: Omit<NotionDataSourceQueryInput, "startCursor">): Promise<unknown[]>;
  findPageByMolBioId(dataSourceId: string, molbioId: string): Promise<NotionRemoteRow | undefined>;
  createPage(dataSourceId: string, properties: Record<string, unknown>): Promise<{ id: string }>;
  updatePage(pageId: string, properties: Record<string, unknown>): Promise<{ id: string }>;
  archivePage(pageId: string): Promise<{ id: string }>;
}

/** A request Notion has not answered in this time is abandoned; a write's outcome is then unknown. */
export const NOTION_REQUEST_TIMEOUT_MS = 30_000;

export interface NotionRestClientOptions {
  token: string;
  /** Tests only; defaults to NOTION_REQUEST_TIMEOUT_MS. */
  requestTimeoutMs?: number;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  sleepMs?: (ms: number) => Promise<void>;
  minRequestIntervalMs?: number;
}

export class NotionRestClient implements NotionSyncClient {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly sleepMs: (ms: number) => Promise<void>;
  private readonly minRequestIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private nextRequestAt = 0;
  private requestQueue: Promise<void> = Promise.resolve();

  constructor(options: NotionRestClientOptions) {
    if (!options.token.trim()) throw new Error("Notion token is required");
    this.token = options.token.trim();
    this.baseUrl = (options.baseUrl ?? "https://api.notion.com").replace(/\/$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxRetries = options.maxRetries ?? 3;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 500;
    this.sleepMs = options.sleepMs ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.minRequestIntervalMs = Math.max(0, options.minRequestIntervalMs ?? 350);
    this.requestTimeoutMs = options.requestTimeoutMs ?? NOTION_REQUEST_TIMEOUT_MS;
  }

  /** Connection identity is checked by the host against its explicitly selected workspace. */
  async getIdentity(): Promise<Record<string, unknown>> { return this.request("GET", "/v1/users/me"); }

  /** Fetch the current schema; database summaries do not include property types. */
  async retrieveDataSource(dataSourceId: string): Promise<Record<string, unknown>> {
    return this.request("GET", `/v1/data_sources/${encodeURIComponent(dataSourceId)}`);
  }
  async retrievePage(pageId: string): Promise<Record<string, unknown>> { return this.request("GET", `/v1/pages/${encodeURIComponent(pageId)}`); }

  async listDataSources(parentPageId = ""): Promise<NotionDataSourceSummary[]> {
    const results = await this.paginatedSearch({
      filter: { property: "object", value: "data_source" },
      query: "",
      page_size: 100,
    });
    return results
      .filter((item) => {
        if (!parentPageId) return true;
        const parent = objectProp(item, "parent");
        return parent.page_id === parentPageId || parent.type === "database_id";
      })
      .map((item) => dataSourceSummary(item))
      .filter((item) => item.id && item.title);
  }

  async retrieveDatabase(databaseId: string): Promise<NotionDatabaseSummary> {
    const response = await this.request("GET", `/v1/databases/${encodeURIComponent(databaseId)}`);
    return databaseSummary(response, databaseId);
  }

  async createDatabase(parentPageId: string, initialSpec: NotionDataSourceSpec = NOTION_DATA_SOURCE_SPECS[0], title = "MolBio Team Workspace"): Promise<NotionDatabaseSummary> {
    const response = await this.request("POST", "/v1/databases", buildNotionDatabaseCreateBody({ parentPageId, title, initialDataSourceSpec: initialSpec }));
    return databaseSummary(response, String(response.id ?? ""));
  }

  async createDataSource(databaseId: string, spec: NotionDataSourceSpec): Promise<NotionDataSourceSummary> {
    const response = await this.request("POST", "/v1/data_sources", buildNotionDataSourceCreateBody(databaseId, spec));
    return {
      id: String(response.id ?? ""),
      title: notionTitle(response) || spec.title,
      databaseId,
      properties: Object.keys(objectProp(response, "properties")),
    };
  }

  async queryDataSource(dataSourceId: string, input: NotionDataSourceQueryInput = {}): Promise<NotionDataSourceQueryResult> {
    const query = new URLSearchParams();
    for (const property of input.filterProperties ?? []) query.append("filter_properties[]", property);
    const queryString = query.toString();
    const body: Record<string, unknown> = {
      page_size: clampPageSize(input.pageSize),
    };
    if (input.filter) body.filter = input.filter;
    if (input.sorts) body.sorts = input.sorts;
    if (input.startCursor) body.start_cursor = input.startCursor;
    if (input.resultType) body.result_type = input.resultType;
    if (typeof input.inTrash === "boolean") body.in_trash = input.inTrash;
    const response = await this.request("POST", `/v1/data_sources/${encodeURIComponent(dataSourceId)}/query${queryString ? `?${queryString}` : ""}`, body);
    validateList(response);
    return {
      results: response.results,
      nextCursor: typeof response.next_cursor === "string" ? response.next_cursor : null,
      hasMore: Boolean(response.has_more),
      raw: response,
    };
  }

  async queryAllDataSourcePages(dataSourceId: string, input: Omit<NotionDataSourceQueryInput, "startCursor"> = {}): Promise<unknown[]> {
    const results: unknown[] = [];
    let startCursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await this.queryDataSource(dataSourceId, { ...input, startCursor });
      results.push(...page.results);
      startCursor = page.nextCursor ?? undefined;
      if (!page.hasMore) break;
      if (!startCursor || seen.has(startCursor)) throw new Error("Notion pagination is incomplete or repeated; refusing partial results.");
      seen.add(startCursor);
    } while (startCursor);
    return results;
  }

  async findPageByMolBioId(dataSourceId: string, molbioId: string): Promise<NotionRemoteRow | undefined> {
    const response = await this.queryDataSource(dataSourceId, {
      pageSize: 2,
      resultType: "page",
      filter: {
        property: "MolBio ID",
        rich_text: { equals: molbioId },
      },
    });
    if (response.hasMore || response.results.length > 1) throw new Error(`Duplicate or incomplete Notion lookup for MolBio ID: ${molbioId}`);
    if (response.results.length === 0) return undefined;
    const page = objectProp(response.results[0]);
    const row = notionPageToRemoteRow(page);
    if (page.object !== "page" || typeof page.id !== "string" || !page.id.trim() || row.molbioId !== molbioId || !sameNotionId(row.dataSourceId, dataSourceId)) {
      throw new Error(`Unexpected Notion lookup result for MolBio ID: ${molbioId}`);
    }
    return { ...row, dataSourceId };
  }

  async createPage(dataSourceId: string, properties: Record<string, unknown>): Promise<{ id: string }> {
    const response = await this.request("POST", "/v1/pages", {
      parent: { type: "data_source_id", data_source_id: dataSourceId },
      properties: toNotionRestPageProperties(properties),
    });
    return pageReceipt(response);
  }

  async updatePage(pageId: string, properties: Record<string, unknown>): Promise<{ id: string }> {
    const response = await this.request("PATCH", `/v1/pages/${encodeURIComponent(pageId)}`, {
      properties: toNotionRestPageProperties(properties),
    });
    return pageReceipt(response, pageId);
  }

  /** From Notion-Version 2026-03-11 a request body accepts only `in_trash`; `archived` is refused. */
  async archivePage(pageId: string): Promise<{ id: string }> {
    const response = await this.request("PATCH", `/v1/pages/${encodeURIComponent(pageId)}`, { in_trash: true });
    const receipt = pageReceipt(response, pageId);
    if (response.in_trash !== true && response.archived !== true) throw new Error("Notion did not confirm that the page was moved to trash.");
    return receipt;
  }

  private async paginatedSearch(body: Record<string, unknown>): Promise<unknown[]> {
    const results: unknown[] = [];
    let startCursor: string | undefined;
    const seen = new Set<string>();
    do {
      const response = await this.request("POST", "/v1/search", { ...body, ...(startCursor ? { start_cursor: startCursor } : {}) });
      validateList(response);
      results.push(...response.results);
      startCursor = typeof response.next_cursor === "string" ? response.next_cursor : undefined;
      if (!response.has_more) break;
      if (!startCursor || seen.has(startCursor)) throw new Error("Notion pagination is incomplete or repeated; refusing partial results.");
      seen.add(startCursor);
    } while (startCursor);
    return results;
  }

  private async request(method: "GET" | "POST" | "PATCH", path: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const task = this.requestQueue.then(() => this.performRequest(method, path, body));
    this.requestQueue = task.then(() => undefined, () => undefined);
    return task;
  }

  private async performRequest(method: "GET" | "POST" | "PATCH", path: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
    let attempt = 0;
    while (true) {
      const wait = this.nextRequestAt - Date.now();
      if (wait > 0) await this.sleepMs(wait);
      this.nextRequestAt = Date.now() + this.minRequestIntervalMs;
      const readOnly = method === "GET" || (method === "POST" && (path === "/v1/search" || /^\/v1\/data_sources\/[^/]+\/query(?:\?|$)/.test(path)));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
      let response: Response;
      let text: string;
      try {
        response = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method,
          headers: {
            "Authorization": `Bearer ${this.token}`,
            "Content-Type": "application/json",
            "Notion-Version": NOTION_API_VERSION,
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });
        text = await response.text();
      } catch (error) {
        if (!controller.signal.aborted) throw error;
        // Never retried: a write that timed out may have landed, so callers take their recover path.
        const seconds = Math.round(this.requestTimeoutMs / 1000);
        throw new Error(readOnly
          ? `Notion ${method} ${path} timed out after ${seconds} s.`
          : `Notion ${method} ${path} timed out after ${seconds} s; the write outcome is unknown. Refetch and reconcile remote state before retrying.`);
      } finally {
        clearTimeout(timer);
      }
      const json = parseJsonObject(text);
      if (response.ok) {
        if (!json) throw new Error("Notion returned an invalid JSON response.");
        return json;
      }
      if (response.status === 503 && !readOnly) {
        throw new Error(`Notion ${method} ${path} returned 503; the write outcome may be unknown. Refetch and reconcile remote state before retrying.`);
      }
      if ((response.status === 429 || (response.status === 503 && readOnly)) && attempt < this.maxRetries) {
        const retryAfter = retryAfterMs(response.headers.get("retry-after"));
        await this.sleepMs(retryAfter ?? this.retryBaseDelayMs * Math.pow(2, attempt));
        attempt++;
        continue;
      }
      const message = (json?.message ? String(json.message) : text || `HTTP ${response.status}`).replaceAll(this.token, "[redacted]");
      const error: Error & { status?: number; refusal?: string } = new Error(`Notion ${method} ${path} failed: ${message}`);
      error.status = response.status;
      if ([400,401,403,404,409].includes(response.status) && json?.object === "error" && typeof json.message === "string") error.refusal = `Notion ${response.status}${json.code ? " "+json.code : ""}: ${message.slice(0,500)}${response.status === 401 ? " Check the token." : response.status === 403 ? " Check the integration's Update content capability." : ""}`.replaceAll(this.token, "[redacted]");
      throw error;
    }
  }
}

export function toNotionRestPageProperties(properties: Record<string, unknown>): NotionPageProperties {
  const out: NotionPageProperties = {};
  for (const [key, value] of Object.entries(properties)) {
    out[key] = isNotionPropertyValue(value) ? value : serializeNotionPropertyValue(value, guessSchemaForProperty(key));
  }
  return out;
}

export function notionPageToRemoteRow(page: unknown, fallbackDataSourceId = ""): NotionRemoteRow {
  const item = objectProp(page);
  const properties = objectProp(item, "properties");
  const fields: Record<string, unknown> = {};
  for (const [propertyName, value] of Object.entries(properties)) {
    fields[notionPropertyNameToFieldKey(propertyName)] = readNotionPropertyValue(value);
  }
  const parent = objectProp(item, "parent");
  const molbioId = String(fields.molbioId ?? fields["MolBio ID"] ?? "");
  const sourceHash = typeof fields.sourceHash === "string" ? fields.sourceHash : undefined;
  delete fields.molbioId;
  delete fields.sourceHash;
  return {
    notionPageId: String(item.id ?? ""),
    molbioId,
    dataSourceId: String(parent.data_source_id ?? fallbackDataSourceId),
    sourceHash,
    fields,
    lastEditedAt: typeof item.last_edited_time === "string" ? item.last_edited_time : undefined,
  };
}

interface DatabaseSummaryFields {
  id?: unknown;
  data_sources?: unknown;
  parent?: { page_id?: unknown } | null;
}

function databaseSummary(response: DatabaseSummaryFields, fallbackDatabaseId: string): NotionDatabaseSummary {
  const databaseId = String(response.id ?? fallbackDatabaseId);
  const dataSources = Array.isArray(response.data_sources)
    ? response.data_sources.map((item: unknown) => dataSourceSummary(item, databaseId)).filter((item: NotionDataSourceSummary) => item.id)
    : [];
  return {
    id: databaseId,
    title: notionTitle(response),
    parentPageId: typeof response.parent?.page_id === "string" ? response.parent.page_id : undefined,
    dataSources,
  };
}

function dataSourceSummary(item: unknown, fallbackDatabaseId = ""): NotionDataSourceSummary {
  const obj = objectProp(item);
  const parent = objectProp(obj, "parent");
  return {
    id: String(obj.id ?? ""),
    title: notionTitle(obj),
    databaseId: String(obj.database_id ?? parent.database_id ?? fallbackDatabaseId ?? "") || undefined,
    properties: Object.keys(objectProp(obj, "properties")),
  };
}

function guessSchemaForProperty(name: string): NotionPropertySchemaSpec {
  if (name === "Name") return { name, type: "title" };
  if (/^tags?$/i.test(name)) return { name, type: "multi_select" };
  if (/date| at$/i.test(name)) return { name, type: "date" };
  if (/count|warnings|created|updated|conflicts|identity|coverage|mean q/i.test(name)) return { name, type: "number" };
  if (/status|state|health/i.test(name)) return { name, type: "status" };
  if (/^url$/i.test(name)) return { name, type: "url" };
  if (/email/i.test(name)) return { name, type: "email" };
  if (/phone/i.test(name)) return { name, type: "phone_number" };
  return { name, type: "rich_text" };
}

export function readNotionPropertyValue(value: unknown): unknown {
  const prop = objectProp(value);
  for (const key of ["number", "date", "status", "select", "url", "email", "phone_number"]) {
    if (key in prop && prop[key] === null) return null;
  }
  if (Array.isArray(prop.title)) return textFromRichText(prop.title);
  if (Array.isArray(prop.rich_text)) return textFromRichText(prop.rich_text);
  if (typeof prop.number === "number") return prop.number;
  if (typeof prop.checkbox === "boolean") return prop.checkbox;
  if (prop.status && typeof prop.status === "object") return String((prop.status as Record<string, unknown>).name ?? "");
  if (prop.select && typeof prop.select === "object") return String((prop.select as Record<string, unknown>).name ?? "");
  if (Array.isArray(prop.multi_select)) return prop.multi_select.map((item) => String(objectProp(item).name ?? "")).filter(Boolean);
  if (prop.date && typeof prop.date === "object") return String((prop.date as Record<string, unknown>).start ?? "");
  if (typeof prop.url === "string") return prop.url;
  if (typeof prop.email === "string") return prop.email;
  if (typeof prop.phone_number === "string") return prop.phone_number;
  return undefined;
}

function textFromRichText(value: unknown[]): string {
  return value.map((part) => String(objectProp(part).plain_text ?? objectProp(objectProp(part).text).content ?? "")).join("");
}

function notionTitle(item: unknown): string {
  const obj = objectProp(item);
  const title = obj.title ?? obj.name;
  if (Array.isArray(title)) return textFromRichText(title);
  return typeof title === "string" ? title.trim() : "";
}

function isNotionPropertyValue(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return ["title", "rich_text", "number", "checkbox", "date", "status", "select", "multi_select", "url", "email", "phone_number"].some((key) => key in value);
}

function objectProp(value: unknown, key?: string): Record<string, unknown> {
  const target = key && value && typeof value === "object" ? (value as Record<string, unknown>)[key] : value;
  return target && typeof target === "object" && !Array.isArray(target) ? target as Record<string, unknown> : {};
}

function parseJsonObject(text: string): Record<string, any> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function validateList(response: Record<string, unknown>): asserts response is Record<string, unknown> & {
  results: unknown[];
  has_more: boolean;
  next_cursor?: string | null;
} {
  if (!Array.isArray(response.results) || typeof response.has_more !== "boolean"
    || (response.has_more ? typeof response.next_cursor !== "string" || !response.next_cursor : response.next_cursor != null)) {
    throw new Error("Notion pagination is incomplete or invalid; refusing partial results.");
  }
}

function sameNotionId(a: string, b: string): boolean {
  if (a === b) return true;
  const uuid = /^(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i;
  return uuid.test(a) && uuid.test(b) && a.replaceAll("-", "").toLowerCase() === b.replaceAll("-", "").toLowerCase();
}

function pageReceipt(response: Record<string, unknown>, expectedId?: string): { id: string } {
  if (response.object !== "page" || typeof response.id !== "string" || !response.id.trim() || (expectedId && !sameNotionId(expectedId, response.id))) {
    throw new Error("Notion did not confirm the written page's identity.");
  }
  return { id: expectedId ?? response.id };
}

function retryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

function clampPageSize(value: number | undefined): number {
  if (!Number.isFinite(value)) return 100;
  return Math.max(1, Math.min(100, Math.floor(value ?? 100)));
}
