/**
 * provider-registry.ts - Pure external provider metadata and fetch plans.
 *
 * This module intentionally performs no network access. It only describes
 * provider policy and builds auditable plans for callers that execute fetches.
 */

export const PROVIDER_REGISTRY_IDS = [
  "ncbi-entrez",
  "ncbi-blast",
  "addgene",
  "uniprot",
  "alphafold-db",
  "rcsb-pdb",
  "biohub-platform",
  "nvidia-nim",
] as const;

export type ProviderRegistryId = typeof PROVIDER_REGISTRY_IDS[number];
export type ProviderRegistryPrivacy = "public" | "workspace" | "sensitive";
export type ProviderRegistryMethod = "GET" | "POST";

export interface ProviderRegistryPolicy {
  acceptsSequenceData: boolean;
  requiresUserConfirmation: boolean;
  cacheTtlMs: number;
  licenseNotes: string;
  citationNotes: string;
  privacyNotes: string;
  hostAllowlist: string[];
}

export interface ProviderRegistryEntry extends ProviderRegistryPolicy {
  id: ProviderRegistryId;
  label: string;
  description: string;
  baseUrl: string;
  supportedOperations: string[];
}

export interface ProviderFetchPlanInput {
  provider: ProviderRegistryId | string;
  operation: string;
  query?: string;
  method?: ProviderRegistryMethod | string;
  path?: string;
  params?: Record<string, string | number | boolean | undefined | null>;
  bodyKind?: "none" | "json" | "form" | "sequence" | string;
  cacheKey?: string;
  includesSequenceData?: boolean;
  userConfirmed?: boolean;
}

export interface ProviderFetchPlan {
  ok: boolean;
  provider: ProviderRegistryEntry;
  operation: string;
  method: ProviderRegistryMethod;
  url: string;
  host: string;
  cacheKey: string;
  cacheTtlMs: number;
  requiresUserConfirmation: boolean;
  userConfirmed: boolean;
  canExecute: boolean;
  privacy: ProviderRegistryPrivacy;
  bodyKind: string;
  warnings: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

const PROVIDER_REGISTRY: ProviderRegistryEntry[] = [
  {
    id: "ncbi-entrez",
    label: "NCBI Entrez",
    description: "NCBI E-utilities metadata and sequence record lookup.",
    baseUrl: "https://eutils.ncbi.nlm.nih.gov",
    supportedOperations: ["search", "summary", "fetch", "link"],
    acceptsSequenceData: false,
    requiresUserConfirmation: false,
    cacheTtlMs: 7 * DAY_MS,
    licenseNotes: "NCBI data is generally public-domain US government data, but source database records may carry their own terms.",
    citationNotes: "Cite NCBI resources and the source database accession used in downstream notes.",
    privacyNotes: "Identifier and text queries are sent to NCBI if a caller executes the plan.",
    hostAllowlist: ["eutils.ncbi.nlm.nih.gov"],
  },
  {
    id: "ncbi-blast",
    label: "NCBI BLAST",
    description: "Remote BLAST searches against NCBI databases.",
    baseUrl: "https://blast.ncbi.nlm.nih.gov",
    supportedOperations: ["blastn", "blastp", "blastx", "tblastn", "tblastx"],
    acceptsSequenceData: true,
    requiresUserConfirmation: true,
    cacheTtlMs: DAY_MS,
    licenseNotes: "NCBI BLAST results depend on selected databases and NCBI usage policies.",
    citationNotes: "Cite BLAST, the searched database, query date, and selected accessions.",
    privacyNotes: "Sequence queries are transmitted to NCBI; confirm before sending unpublished or sensitive sequence data.",
    hostAllowlist: ["blast.ncbi.nlm.nih.gov"],
  },
  {
    id: "addgene",
    label: "Addgene",
    description: "Public plasmid deposit metadata, maps, and ordering references.",
    baseUrl: "https://www.addgene.org",
    supportedOperations: ["plasmid", "search", "deposit"],
    acceptsSequenceData: false,
    requiresUserConfirmation: false,
    cacheTtlMs: 30 * DAY_MS,
    licenseNotes: "Addgene pages and plasmids are governed by Addgene terms and depositor materials agreements.",
    citationNotes: "Cite Addgene plasmid IDs and original depositor publications where available.",
    privacyNotes: "Lookup plans should use public plasmid IDs or search terms only.",
    hostAllowlist: ["www.addgene.org", "addgene.org"],
  },
  {
    id: "uniprot",
    label: "UniProt",
    description: "Protein sequence, annotation, taxonomy, and cross-reference records.",
    baseUrl: "https://rest.uniprot.org",
    supportedOperations: ["search", "entry", "stream", "id-mapping"],
    acceptsSequenceData: false,
    requiresUserConfirmation: false,
    cacheTtlMs: 14 * DAY_MS,
    licenseNotes: "UniProt data is available under UniProt consortium terms; review record-specific cross-references.",
    citationNotes: "Cite UniProt, accession IDs, release/date, and source publications for curated records.",
    privacyNotes: "Identifier and text queries are sent to UniProt if executed.",
    hostAllowlist: ["rest.uniprot.org", "www.uniprot.org"],
  },
  {
    id: "alphafold-db",
    label: "AlphaFold DB",
    description: "Predicted protein structure records and metadata.",
    baseUrl: "https://alphafold.ebi.ac.uk",
    supportedOperations: ["entry", "download", "search"],
    acceptsSequenceData: false,
    requiresUserConfirmation: false,
    cacheTtlMs: 30 * DAY_MS,
    licenseNotes: "AlphaFold DB predictions are distributed under EMBL-EBI/DeepMind database terms and model caveats.",
    citationNotes: "Cite AlphaFold DB, accession, model version where shown, and relevant UniProt accession.",
    privacyNotes: "Lookup plans use public accessions only.",
    hostAllowlist: ["alphafold.ebi.ac.uk"],
  },
  {
    id: "rcsb-pdb",
    label: "RCSB PDB",
    description: "Experimentally determined macromolecular structure records.",
    baseUrl: "https://data.rcsb.org",
    supportedOperations: ["entry", "search", "graphql", "download"],
    acceptsSequenceData: false,
    requiresUserConfirmation: false,
    cacheTtlMs: 30 * DAY_MS,
    licenseNotes: "PDB archive data is provided under wwPDB/RCSB terms with depositor attribution requirements.",
    citationNotes: "Cite PDB IDs, structure publications, method, and release date.",
    privacyNotes: "Lookup plans use public structure IDs or metadata queries.",
    hostAllowlist: ["data.rcsb.org", "search.rcsb.org", "files.rcsb.org", "www.rcsb.org"],
  },
  {
    id: "biohub-platform",
    label: "Biohub Platform",
    description: "Reviewed remote access path for Biohub-hosted ESM-C and related protein model inference.",
    baseUrl: "https://biohub.ai",
    supportedOperations: ["esmc-logits", "esmc-embeddings", "esmc-sequence-analysis"],
    acceptsSequenceData: true,
    requiresUserConfirmation: true,
    cacheTtlMs: 7 * DAY_MS,
    licenseNotes: "Biohub Platform and model-specific terms apply; verify access and output-use restrictions before use.",
    citationNotes: "Cite ESM-C / ESM Cambrian, Biohub Platform, model id, and query date in downstream notes.",
    privacyNotes: "Protein sequences are sent to Biohub if a caller executes the plan; explicit user confirmation is required.",
    hostAllowlist: ["biohub.ai", "www.biohub.ai"],
  },
  {
    id: "nvidia-nim",
    label: "NVIDIA NIM",
    description: "Reviewed remote or self-hosted NIM path for models such as Evo 2.",
    baseUrl: "https://health.api.nvidia.com",
    supportedOperations: ["evo2-generate", "evo2-embeddings", "model-health"],
    acceptsSequenceData: true,
    requiresUserConfirmation: true,
    cacheTtlMs: DAY_MS,
    licenseNotes: "NVIDIA hosted API, NIM, and model-specific terms apply; verify account, deployment, and output-use restrictions.",
    citationNotes: "Cite Evo 2, NVIDIA NIM or hosted API, model id, and query date in downstream notes.",
    privacyNotes: "Sequence prompts may be transmitted to NVIDIA-hosted services unless the NIM endpoint is self-hosted and reviewed.",
    hostAllowlist: ["health.api.nvidia.com", "integrate.api.nvidia.com", "build.nvidia.com"],
  },
];

export function listProviderRegistryEntries(): ProviderRegistryEntry[] {
  return PROVIDER_REGISTRY.map(cloneProviderEntry);
}

export function getProviderRegistryEntry(provider: ProviderRegistryId | string): ProviderRegistryEntry | undefined {
  const id = clean(provider).toLowerCase();
  const entry = PROVIDER_REGISTRY.find((candidate) => candidate.id === id);
  return entry ? cloneProviderEntry(entry) : undefined;
}

export function buildProviderFetchPlan(input: ProviderFetchPlanInput): ProviderFetchPlan {
  if (!input || typeof input !== "object") throw new Error("provider fetch plan input is required");
  const provider = getProviderRegistryEntry(input.provider);
  if (!provider) throw new Error(`Unknown provider: ${String(input.provider)}`);

  const operation = clean(input.operation) || "fetch";
  const method = normalizeMethod(input.method) ?? defaultMethod(input.bodyKind);
  const bodyKind = clean(input.bodyKind) || "none";
  const includesSequenceData = input.includesSequenceData === true || bodyKind === "sequence";
  const requiresUserConfirmation = provider.requiresUserConfirmation || (includesSequenceData && provider.acceptsSequenceData);
  const userConfirmed = input.userConfirmed === true;
  const warnings: string[] = [];

  if (!provider.supportedOperations.includes(operation)) {
    warnings.push(`Operation "${operation}" is not declared for ${provider.id}.`);
  }
  if (includesSequenceData && !provider.acceptsSequenceData) {
    warnings.push(`${provider.id} is not marked as a sequence-data provider.`);
  }
  if (requiresUserConfirmation && !userConfirmed) {
    warnings.push(`${provider.id} requires user confirmation before this plan is executed.`);
  }

  const url = buildUrl(provider, input.path, input.params, input.query);
  const host = new URL(url).host;
  if (!provider.hostAllowlist.includes(host)) {
    warnings.push(`Host "${host}" is not in the provider allowlist.`);
  }

  const cacheKey = clean(input.cacheKey) || `${provider.id}:${operation}:${clean(input.query) || normalizePath(input.path) || stableParams(input.params) || method}`;
  const privacy: ProviderRegistryPrivacy = includesSequenceData ? "sensitive" : "public";

  return {
    ok: warnings.length === 0 || warnings.every((warning) => warning.includes("not declared")),
    provider,
    operation,
    method,
    url,
    host,
    cacheKey,
    cacheTtlMs: provider.cacheTtlMs,
    requiresUserConfirmation,
    userConfirmed,
    canExecute: (!requiresUserConfirmation || userConfirmed) && provider.hostAllowlist.includes(host),
    privacy,
    bodyKind,
    warnings,
  };
}

function buildUrl(provider: ProviderRegistryEntry, path: unknown, params: ProviderFetchPlanInput["params"], query: unknown): string {
  const base = provider.baseUrl.replace(/\/+$/g, "");
  const cleanPath = normalizePath(path);
  const url = new URL(`${base}${cleanPath ? `/${cleanPath}` : ""}`);
  const cleanQuery = clean(query);
  if (cleanQuery) url.searchParams.set("q", cleanQuery);
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value == null) continue;
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

function normalizePath(value: unknown): string {
  return clean(value)
    .replace(/^https?:\/\/[^/]+/i, "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.\./g, "");
}

function normalizeMethod(value: unknown): ProviderRegistryMethod | undefined {
  const method = clean(value).toUpperCase();
  return method === "GET" || method === "POST" ? method : undefined;
}

function defaultMethod(bodyKind: unknown): ProviderRegistryMethod {
  const kind = clean(bodyKind);
  return kind && kind !== "none" ? "POST" : "GET";
}

function stableParams(params: ProviderFetchPlanInput["params"]): string {
  if (!params) return "";
  return Object.keys(params)
    .sort()
    .map((key) => `${key}=${String(params[key])}`)
    .join("&");
}

function cloneProviderEntry(entry: ProviderRegistryEntry): ProviderRegistryEntry {
  return {
    ...entry,
    supportedOperations: [...entry.supportedOperations],
    hostAllowlist: [...entry.hostAllowlist],
  };
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
