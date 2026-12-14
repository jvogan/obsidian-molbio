import { missingProteinHttpTransport, type ProteinHttpTransport } from "./http";

const STRING_NETWORK_URL = "https://string-db.org/api/json/network";

const DEFAULT_SPECIES = 9606; // Homo sapiens
const DEFAULT_REQUIRED_SCORE = 700;
const DEFAULT_LIMIT = 10;
const DEFAULT_NETWORK_TYPE: PpiNetworkType = "functional";

export type PpiNetworkType = "functional" | "physical";

export interface PpiQueryInput {
  /** UniProt accession or gene symbol (case-sensitive for STRING). */
  identifier: string;
  /** NCBI taxon ID. Defaults to 9606 (Homo sapiens). */
  species?: number;
  /** Confidence threshold on STRING's 0..1000 scale. Defaults to 700 (high). */
  requiredScore?: number;
  /** Maximum number of additional interaction partners. Defaults to 10. */
  limit?: number;
  /** "functional" (all evidence) or "physical" (binding only). Defaults to "functional". */
  networkType?: PpiNetworkType;
}

export interface PpiNode {
  /** Full STRING identifier, e.g. "9606.ENSP00000269305". */
  stringId: string;
  /** Display gene symbol, e.g. "TP53". */
  preferredName: string;
  /** Optional protein annotation when STRING returns one. */
  annotation?: string;
  /** NCBI taxon ID for this node. */
  species: number;
}

export interface PpiScoreBreakdown {
  /** Genomic neighborhood (`nscore`). */
  neighborhood?: number;
  /** Gene fusion (`fscore`). */
  fusion?: number;
  /** Phylogenetic co-occurrence (`pscore`). */
  cooccurence?: number;
  /** Co-expression (`ascore`). */
  coexpression?: number;
  /** Experimental / biochemical (`escore`). */
  experimental?: number;
  /** Curated database (`dscore`). */
  database?: number;
  /** Text mining (`tscore`). */
  textmining?: number;
}

export interface PpiEdge {
  fromStringId: string;
  toStringId: string;
  /** Combined STRING score, normalized to 0..1. */
  combinedScore: number;
  /** Channel-level sub-scores when STRING returns them, all normalized to 0..1. */
  scoreBreakdown?: PpiScoreBreakdown;
}

export interface PpiNetwork {
  query: PpiQueryInput;
  nodes: PpiNode[];
  edges: PpiEdge[];
  /** Non-fatal issues encountered during fetch/parse, e.g. unknown identifiers. */
  warnings: string[];
}

/**
 * Build the STRING `/api/json/network` URL for a given query. Pure / synchronous —
 * exposed primarily so tests can assert on the exact URL without mocking transport.
 *
 * Notes on parameter mapping:
 *   - `requiredScore` is sent as `required_score` (0..1000 integer expected by STRING)
 *   - `limit` is sent as `limit` per the project spec
 *   - `networkType` is sent as `network_type`
 */
export function buildStringNetworkUrl(input: PpiQueryInput): string {
  const identifier = (input.identifier ?? "").trim();
  if (!identifier) {
    throw new Error("PPI query requires a non-empty identifier.");
  }
  const species = input.species ?? DEFAULT_SPECIES;
  const requiredScore = input.requiredScore ?? DEFAULT_REQUIRED_SCORE;
  const limit = input.limit ?? DEFAULT_LIMIT;
  const networkType = input.networkType ?? DEFAULT_NETWORK_TYPE;

  if (!Number.isFinite(species) || species <= 0) {
    throw new Error(`PPI query species must be a positive NCBI taxon ID, got ${species}.`);
  }
  if (!Number.isFinite(requiredScore) || requiredScore < 0 || requiredScore > 1000) {
    throw new Error(
      `PPI query requiredScore must be in [0, 1000], got ${requiredScore}.`,
    );
  }
  if (!Number.isFinite(limit) || limit < 0) {
    throw new Error(`PPI query limit must be a non-negative integer, got ${limit}.`);
  }
  if (networkType !== "functional" && networkType !== "physical") {
    throw new Error(
      `PPI query networkType must be "functional" or "physical", got ${networkType}.`,
    );
  }

  const params = new URLSearchParams();
  params.set("identifiers", identifier);
  params.set("species", String(Math.trunc(species)));
  params.set("required_score", String(Math.trunc(requiredScore)));
  params.set("limit", String(Math.trunc(limit)));
  params.set("network_type", networkType);

  return `${STRING_NETWORK_URL}?${params.toString()}`;
}

/**
 * Fetch a STRING-DB protein-protein interaction network.
 * Network calls are routed through the injected transport — pass a real fetch-backed
 * transport in production, and a fake one in tests.
 */
export async function fetchPpiNetwork(
  input: PpiQueryInput,
  transport: ProteinHttpTransport = missingProteinHttpTransport,
  signal?: AbortSignal,
): Promise<PpiNetwork> {
  const url = buildStringNetworkUrl(input);
  const resp = await transport(url, { signal });
  if (!resp.ok) {
    throw new Error(
      `STRING network fetch failed for "${input.identifier}": ${resp.status} ${resp.statusText} (${url})`,
    );
  }
  const data: unknown = await resp.json();
  return parseStringNetworkResponse(data, input);
}

/**
 * Parse a STRING `/network` JSON payload into a typed `PpiNetwork`. Pure: no I/O,
 * no globals. Robust to missing fields, unknown identifiers, and the two score
 * conventions STRING has used historically (0..1 floats vs. 0..1000 integers).
 */
export function parseStringNetworkResponse(
  json: unknown,
  query: PpiQueryInput,
): PpiNetwork {
  const warnings: string[] = [];
  const querySnapshot = freezeQuery(query);
  const fallbackSpecies = query.species ?? DEFAULT_SPECIES;

  if (!Array.isArray(json)) {
    if (json && typeof json === "object" && hasErrorMessage(json)) {
      const errMsg = String((json as Record<string, unknown>)["Error"] ?? "");
      warnings.push(`STRING reported an error: ${errMsg || "unknown"}`);
    } else if (json !== null && json !== undefined) {
      warnings.push("STRING response was not an array; treating as empty.");
    }
    return { query: querySnapshot, nodes: [], edges: [], warnings };
  }

  if (json.length === 0) {
    warnings.push(
      `STRING returned no interactions for "${query.identifier}". The identifier may be unknown, or no partners passed the score threshold.`,
    );
    return { query: querySnapshot, nodes: [], edges: [], warnings };
  }

  const nodesById = new Map<string, PpiNode>();
  const edges: PpiEdge[] = [];
  const seenEdgeKeys = new Set<string>();

  for (let i = 0; i < json.length; i += 1) {
    const row = json[i];
    if (!row || typeof row !== "object") {
      warnings.push(`STRING row ${i} is not an object; skipping.`);
      continue;
    }
    const r = row as Record<string, unknown>;

    const stringIdA = readString(r, "stringId_A");
    const stringIdB = readString(r, "stringId_B");
    if (!stringIdA || !stringIdB) {
      warnings.push(`STRING row ${i} is missing stringId_A or stringId_B; skipping.`);
      continue;
    }

    const preferredA = readString(r, "preferredName_A") || stringIdA;
    const preferredB = readString(r, "preferredName_B") || stringIdB;
    const annotationA = readOptionalString(r, "annotation_A");
    const annotationB = readOptionalString(r, "annotation_B");

    const speciesA = readNumber(r, "ncbiTaxonId_A") ?? readNumber(r, "ncbiTaxonId") ?? fallbackSpecies;
    const speciesB = readNumber(r, "ncbiTaxonId_B") ?? readNumber(r, "ncbiTaxonId") ?? fallbackSpecies;

    upsertNode(nodesById, {
      stringId: stringIdA,
      preferredName: preferredA,
      annotation: annotationA,
      species: speciesA,
    });
    upsertNode(nodesById, {
      stringId: stringIdB,
      preferredName: preferredB,
      annotation: annotationB,
      species: speciesB,
    });

    const combinedRaw = readNumber(r, "score");
    if (combinedRaw === undefined) {
      warnings.push(
        `STRING row ${i} (${preferredA}–${preferredB}) is missing a combined score; skipping edge.`,
      );
      continue;
    }
    const combinedScore = normalizeScore(combinedRaw);
    const scoreBreakdown = parseScoreBreakdown(r);

    const edgeKey = canonicalEdgeKey(stringIdA, stringIdB);
    if (seenEdgeKeys.has(edgeKey)) {
      // STRING never repeats an undirected pair, but we defend against it anyway
      // so callers can rely on the edge list being deduplicated.
      continue;
    }
    seenEdgeKeys.add(edgeKey);

    const edge: PpiEdge = {
      fromStringId: stringIdA,
      toStringId: stringIdB,
      combinedScore,
    };
    if (scoreBreakdown) {
      edge.scoreBreakdown = scoreBreakdown;
    }
    edges.push(edge);
  }

  const nodes = Array.from(nodesById.values());

  return { query: querySnapshot, nodes, edges, warnings };
}

// ── internal helpers ──────────────────────────────────────────────────────────

function freezeQuery(query: PpiQueryInput): PpiQueryInput {
  // Return a shallow snapshot so downstream mutations don't leak into the network.
  const snapshot: PpiQueryInput = { identifier: query.identifier };
  if (query.species !== undefined) snapshot.species = query.species;
  if (query.requiredScore !== undefined) snapshot.requiredScore = query.requiredScore;
  if (query.limit !== undefined) snapshot.limit = query.limit;
  if (query.networkType !== undefined) snapshot.networkType = query.networkType;
  return snapshot;
}

function upsertNode(map: Map<string, PpiNode>, node: PpiNode): void {
  const existing = map.get(node.stringId);
  if (!existing) {
    map.set(node.stringId, node);
    return;
  }
  // Merge annotations / preferredName when a later row carries richer info.
  if (!existing.annotation && node.annotation) {
    existing.annotation = node.annotation;
  }
  if (existing.preferredName === existing.stringId && node.preferredName !== node.stringId) {
    existing.preferredName = node.preferredName;
  }
}

function canonicalEdgeKey(a: string, b: string): string {
  // STRING edges are undirected; canonicalize by lexical order so (A,B) and (B,A) collapse.
  return a <= b ? `${a}|${b}` : `${b}|${a}`;
}

function parseScoreBreakdown(r: Record<string, unknown>): PpiScoreBreakdown | undefined {
  const breakdown: PpiScoreBreakdown = {};
  let any = false;

  const set = (key: keyof PpiScoreBreakdown, raw: number | undefined) => {
    if (raw === undefined) return;
    breakdown[key] = normalizeScore(raw);
    any = true;
  };

  set("neighborhood", readNumber(r, "nscore"));
  set("fusion", readNumber(r, "fscore"));
  set("cooccurence", readNumber(r, "pscore"));
  set("coexpression", readNumber(r, "ascore"));
  set("experimental", readNumber(r, "escore"));
  set("database", readNumber(r, "dscore"));
  set("textmining", readNumber(r, "tscore"));

  return any ? breakdown : undefined;
}

function normalizeScore(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  // STRING's web /network endpoint returns 0..1 floats. Older or alternative
  // endpoints sometimes return 0..1000 integers. Detect and normalize.
  let v = raw;
  if (v > 1) v = v / 1000;
  if (v < 0) v = 0;
  if (v > 1) v = 1;
  return v;
}

function readString(r: Record<string, unknown>, key: string): string {
  const v = r[key];
  return typeof v === "string" ? v : "";
}

function readOptionalString(
  r: Record<string, unknown>,
  key: string,
): string | undefined {
  const v = r[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function readNumber(r: Record<string, unknown>, key: string): number | undefined {
  const v = r[key];
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.length > 0) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function hasErrorMessage(obj: unknown): boolean {
  if (!obj || typeof obj !== "object") return false;
  const r = obj as Record<string, unknown>;
  return typeof r["Error"] === "string" || typeof r["error"] === "string";
}
