import type { NotionRemoteRow } from "../../../src/notion-sync";

/** Host adapters must read identity and page creator from the provider itself. */
export interface TeamSyncTransport {
  /** Identifies adapter capability, not a claim of online connectivity. */
  readonly mode?: "rest" | "agent-host" | "provider";
  identity(): Promise<{ connectionId: string; workspaceId?: string; workspaceName?: string }>;
  schema(dataSourceId: string): Promise<Record<string, string>>;
  /** Property types with their provider IDs and status or select option names, when the adapter can read them. */
  schemaDetails?(dataSourceId: string): Promise<Record<string, { type: string; id?: string; options?: string[] }>>;
  find(dataSourceId: string, molbioId: string): Promise<NotionRemoteRow | undefined>;
  create(dataSourceId: string, properties: Record<string, unknown>): Promise<{ id: string }>;
  update(pageId: string, properties: Record<string, unknown>): Promise<{ id: string }>;
  archive(pageId: string): Promise<{ id: string }>;
  /** A direct read of the original page, including its parent and actual trash state; `missing` when Notion returns 404. */
  getPageArchiveEvidence?(pageId:string):Promise<{pageId:string;dataSourceId:string;archived:boolean;missing?:boolean}>;
  listRequests?(dataSourceId: string): Promise<unknown[]>;
  getRequest?(pageId: string): Promise<unknown>;
  acknowledgeRequest?(pageId: string, properties: Record<string, unknown>): Promise<{ id: string }>;
  findRequest?(dataSourceId: string, requestId: string): Promise<unknown | undefined>;
  createRequest?(dataSourceId: string, properties: Record<string, unknown>): Promise<{ id: string }>;
  setup?(parentPageId: string, databaseId?: string): Promise<Record<string, string>>;
}

/** Metadata attested by a trusted connected host; this adapter never performs provider effects. */
export function createHostMetadataTransport(input:{identity:{connectionId:string;workspaceId?:string;workspaceName?:string};schemas:Record<string,Record<string,string>>}):TeamSyncTransport {
  const metadata=structuredClone(input);
  const unavailable=async():Promise<never>=>{throw new Error("This connected host must perform and attest the provider operation.");};
  return { mode:"agent-host", identity:async()=>structuredClone(metadata.identity), schema:async id=>{const schema=metadata.schemas[id];if(!schema)throw new Error("Host did not attest this data-source schema.");return structuredClone(schema);}, find:unavailable,create:unavailable,update:unavailable,archive:unavailable };
}
