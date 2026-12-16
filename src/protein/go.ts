import { missingProteinHttpTransport, type ProteinHttpTransport } from "./http";

const QUICKGO_BASE = "https://www.ebi.ac.uk/QuickGO/services/ontology/go/terms";

// ── Public types ───────────────────────────────────────────────────────────

export type GoNamespace =
  | "biological_process"
  | "molecular_function"
  | "cellular_component";

export interface GoTerm {
  id: string;
  name: string;
  namespace: GoNamespace;
  definition?: string;
  synonyms?: string[];
  obsolete?: boolean;
}

/**
 * Relations include is_a, part_of, regulates, positively_regulates,
 * negatively_regulates and occurs_in. Additional names are preserved.
 */
export type GoRelation = string;

export interface GoEdge {
  fromId: string; // child
  toId: string; // parent
  relation: GoRelation;
}

export interface GoDag {
  seedIds: string[];
  terms: GoTerm[];
  edges: GoEdge[];
  rootsByNamespace: Record<GoNamespace, string[]>;
  depthById: Record<string, number>;
  warnings: string[];
}

export interface BuildGoDagSliceOptions {
  /**
   * Maximum number of distinct GO terms allowed in the assembled slice.
   * Walking stops with a warning once exceeded. Default 200.
   */
  maxTerms?: number;
  /**
   * Maximum ancestor walk depth from any seed. Default 32 — GO depth is
   * typically <20, so this is a safety rail against bad data.
   */
  maxDepth?: number;
  /**
   * AbortSignal forwarded to the transport.
   */
  signal?: AbortSignal;
}

// ── Public API ─────────────────────────────────────────────────────────────

/**
 * Fetch a single GO term by ID.
 * API: GET https://www.ebi.ac.uk/QuickGO/services/ontology/go/terms/{id}
 *
 * Argument order matches the engine convention `(input, transport?, signal?, opts?)`:
 * input is mandatory, transport is the most-frequently-needed second arg, and
 * signal lands last as a usually-optional cancellation handle.
 */
export async function fetchGoTerm(
  id: string,
  transport: ProteinHttpTransport = missingProteinHttpTransport,
  signal?: AbortSignal,
): Promise<GoTerm | null> {
  const normalized = normalizeGoId(id);
  if (!normalized) {
    throw new Error(`Invalid GO term ID: ${id}`);
  }
  const url = `${QUICKGO_BASE}/${encodeURIComponent(normalized)}`;
  const resp = await transport(url, { signal });
  if (resp.status === 404) return null;
  if (!resp.ok) {
    throw new Error(
      `QuickGO term fetch failed for ${normalized}: ${resp.status} ${resp.statusText} (${url})`,
    );
  }
  const data: unknown = await resp.json();
  const terms = parseGoTermResponse(data);
  return terms[0] ?? null;
}

/**
 * Fetch ancestors for one or more GO term IDs.
 * API: GET https://www.ebi.ac.uk/QuickGO/services/ontology/go/terms/{ids}/ancestors
 *
 * Returns a Map keyed by the input ID → array of ancestor IDs (excluding the
 * input ID itself; QuickGO walks all the way to the namespace root). Order is
 * QuickGO's own (typically near→far) and is preserved for downstream stability.
 *
 * Argument order matches the engine convention `(input, transport?, signal?, opts?)`.
 */
export async function fetchGoAncestors(
  ids: string[],
  transport: ProteinHttpTransport = missingProteinHttpTransport,
  signal?: AbortSignal,
): Promise<Map<string, string[]>> {
  const normalized = uniqueNormalized(ids);
  if (normalized.length === 0) return new Map();
  const idSegment = encodeURIComponent(normalized.join(","));
  const url = `${QUICKGO_BASE}/${idSegment}/ancestors`;
  const resp = await transport(url, { signal });
  if (!resp.ok) {
    const idSummary =
      normalized.length <= 3
        ? normalized.join(",")
        : `${normalized.slice(0, 3).join(",")}…+${normalized.length - 3} more`;
    throw new Error(
      `QuickGO ancestors fetch failed for [${idSummary}]: ${resp.status} ${resp.statusText} (${url})`,
    );
  }
  const data: unknown = await resp.json();
  return parseGoAncestorResponse(data);
}

/**
 * Build a DAG slice that covers `seedIds` and all of their ancestors up to the
 * namespace root(s). Edges carry the relation type recovered from each term's
 * `children` array (QuickGO does not surface relation types on the ancestors
 * endpoint, so we reconstruct edges from the inverse direction).
 *
 * Argument order matches the engine convention `(input, transport?, signal?, opts?)`.
 */
export async function buildGoDagSlice(
  seedIds: string[],
  transport: ProteinHttpTransport = missingProteinHttpTransport,
  signal?: AbortSignal,
  opts: BuildGoDagSliceOptions = {},
): Promise<GoDag> {
  const warnings: string[] = [];
  const seeds = uniqueNormalized(seedIds);

  if (seeds.length === 0) {
    return {
      seedIds: [],
      terms: [],
      edges: [],
      rootsByNamespace: emptyNamespaceRecord(),
      depthById: {},
      warnings: ["No seed IDs provided"],
    };
  }

  const maxTerms = Math.max(1, opts.maxTerms ?? 200);
  const maxDepth = Math.max(1, opts.maxDepth ?? 32);
  const effectiveSignal = opts.signal ?? signal;

  // Collect every ID that should land in the slice via ancestor walks.
  const ancestorMap = await fetchGoAncestors(seeds, transport, effectiveSignal);
  const sliceIds = new Set<string>(seeds);
  for (const seed of seeds) {
    const ancestors = ancestorMap.get(seed) ?? [];
    if (ancestors.length === 0) {
      warnings.push(`No ancestors returned for ${seed}`);
    }
    if (ancestors.length > maxDepth) {
      warnings.push(
        `Ancestor list for ${seed} exceeds maxDepth=${maxDepth}; truncating`,
      );
    }
    const slice = ancestors.slice(0, maxDepth);
    for (const id of slice) sliceIds.add(id);
    if (sliceIds.size > maxTerms) {
      warnings.push(
        `Slice exceeded maxTerms=${maxTerms}; remaining ancestors dropped`,
      );
      break;
    }
  }

  // Fetch full term metadata (with children) for every ID in slice.
  const sliceArray = Array.from(sliceIds);
  const termRecords = await fetchTermRecordsBatch(
    sliceArray,
    transport,
    effectiveSignal,
  );

  const terms: GoTerm[] = [];
  const childrenById = new Map<string, GoChildLink[]>();
  for (const record of termRecords) {
    terms.push(record.term);
    childrenById.set(record.term.id, record.children);
  }

  // Any ID we expected but never saw → warn (slice still includes the rest).
  for (const id of sliceArray) {
    if (!childrenById.has(id)) {
      warnings.push(`Term ${id} not returned by QuickGO`);
    }
  }

  const idToTerm = new Map<string, GoTerm>();
  for (const t of terms) idToTerm.set(t.id, t);

  // Reconstruct edges from each term's children that fall in slice.
  const edges: GoEdge[] = [];
  const seenEdges = new Set<string>();
  for (const [parentId, children] of childrenById.entries()) {
    for (const child of children) {
      if (!idToTerm.has(child.id)) continue;
      const key = `${child.id}->${parentId}|${child.relation}`;
      if (seenEdges.has(key)) continue;
      seenEdges.add(key);
      edges.push({
        fromId: child.id,
        toId: parentId,
        relation: child.relation,
      });
    }
  }

  // Roots per namespace = terms with no outgoing parent edges in slice.
  const hasParentInSlice = new Set<string>();
  for (const e of edges) hasParentInSlice.add(e.fromId);

  const rootsByNamespace: Record<GoNamespace, string[]> = emptyNamespaceRecord();
  for (const t of terms) {
    if (!hasParentInSlice.has(t.id)) {
      rootsByNamespace[t.namespace].push(t.id);
    }
  }

  // BFS depth from roots downward via reverse edges (parent → child).
  const childAdjacency = new Map<string, string[]>();
  for (const e of edges) {
    let arr = childAdjacency.get(e.toId);
    if (!arr) {
      arr = [];
      childAdjacency.set(e.toId, arr);
    }
    arr.push(e.fromId);
  }

  const depthById: Record<string, number> = {};
  const allRoots: string[] = [
    ...rootsByNamespace.biological_process,
    ...rootsByNamespace.molecular_function,
    ...rootsByNamespace.cellular_component,
  ];
  const queue: Array<{ id: string; depth: number }> = [];
  const visited = new Set<string>();
  for (const root of allRoots) {
    queue.push({ id: root, depth: 0 });
    visited.add(root);
    depthById[root] = 0;
  }
  while (queue.length > 0) {
    const next = queue.shift()!;
    const children = childAdjacency.get(next.id) ?? [];
    for (const childId of children) {
      if (visited.has(childId)) {
        // Already assigned a (smaller-or-equal) depth via another path. Keep min.
        continue;
      }
      visited.add(childId);
      depthById[childId] = next.depth + 1;
      queue.push({ id: childId, depth: next.depth + 1 });
    }
  }

  // Any node never visited (orphan / cycle) gets depth 0 with a warning.
  for (const t of terms) {
    if (!(t.id in depthById)) {
      depthById[t.id] = 0;
      warnings.push(`Term ${t.id} unreachable from any root; depth set to 0`);
    }
  }

  // Stable ordering for downstream consumers.
  terms.sort((a, b) => a.id.localeCompare(b.id));
  edges.sort((a, b) => {
    if (a.fromId !== b.fromId) return a.fromId.localeCompare(b.fromId);
    if (a.toId !== b.toId) return a.toId.localeCompare(b.toId);
    return a.relation.localeCompare(b.relation);
  });
  for (const ns of Object.keys(rootsByNamespace) as GoNamespace[]) {
    rootsByNamespace[ns].sort((a, b) => a.localeCompare(b));
  }

  return {
    seedIds: seeds,
    terms,
    edges,
    rootsByNamespace,
    depthById,
    warnings,
  };
}

// ── Pure parsers (exported for tests) ──────────────────────────────────────

/**
 * Parse a QuickGO `terms/{id}` JSON response into a flat list of GoTerm.
 * Tolerant of missing optional fields. The caller decides how to handle the
 * empty-array case.
 */
export function parseGoTermResponse(data: unknown): GoTerm[] {
  const root = data as Record<string, unknown> | null;
  if (!root) return [];
  const results = root["results"];
  if (!Array.isArray(results)) return [];
  const terms: GoTerm[] = [];
  for (const raw of results) {
    const term = parseGoTermObject(raw);
    if (term) terms.push(term);
  }
  return terms;
}

/**
 * Parse a QuickGO `terms/{ids}/ancestors` JSON response into a Map.
 */
export function parseGoAncestorResponse(
  data: unknown,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const root = data as Record<string, unknown> | null;
  if (!root) return out;
  const results = root["results"];
  if (!Array.isArray(results)) return out;
  for (const raw of results) {
    const r = raw as Record<string, unknown>;
    const id = readString(r, "id");
    if (!id) continue;
    const ancestorsRaw = Array.isArray(r["ancestors"]) ? r["ancestors"] : [];
    const ancestors: string[] = [];
    for (const a of ancestorsRaw as unknown[]) {
      if (typeof a === "string" && a !== id) {
        ancestors.push(a);
      } else if (a && typeof a === "object") {
        // Defensive: future-proof against shape changes that wrap each ancestor in {id}.
        const ancestorId = readString(a as Record<string, unknown>, "id");
        if (ancestorId && ancestorId !== id) ancestors.push(ancestorId);
      }
    }
    out.set(id, ancestors);
  }
  return out;
}

// ── Internal helpers ───────────────────────────────────────────────────────

interface GoChildLink {
  id: string;
  relation: GoRelation;
}

interface GoTermRecord {
  term: GoTerm;
  children: GoChildLink[];
}

function parseGoTermObject(raw: unknown): GoTerm | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = readString(r, "id");
  if (!id) return null;
  const name = readString(r, "name");

  const aspect = readString(r, "aspect");
  const namespace = mapAspectToNamespace(aspect);
  if (!namespace) return null;

  let definition: string | undefined;
  const definitionRaw = r["definition"];
  if (typeof definitionRaw === "string") {
    definition = definitionRaw;
  } else if (definitionRaw && typeof definitionRaw === "object") {
    definition = readOptionalString(definitionRaw as Record<string, unknown>, "text");
  }

  let synonyms: string[] | undefined;
  const synonymsRaw = r["synonyms"];
  if (Array.isArray(synonymsRaw)) {
    const collected: string[] = [];
    for (const s of synonymsRaw) {
      if (typeof s === "string") {
        collected.push(s);
      } else if (s && typeof s === "object") {
        const synonymName = readOptionalString(s as Record<string, unknown>, "name");
        if (synonymName) collected.push(synonymName);
      }
    }
    if (collected.length > 0) synonyms = collected;
  }

  const obsolete = readBool(r, "isObsolete") === true ? true : undefined;

  const term: GoTerm = { id, name, namespace };
  if (definition !== undefined) term.definition = definition;
  if (synonyms !== undefined) term.synonyms = synonyms;
  if (obsolete !== undefined) term.obsolete = obsolete;
  return term;
}

function parseGoTermRecord(raw: unknown): GoTermRecord | null {
  const term = parseGoTermObject(raw);
  if (!term) return null;
  const r = raw as Record<string, unknown>;
  const childrenRaw = Array.isArray(r["children"]) ? r["children"] : [];
  const children: GoChildLink[] = [];
  for (const c of childrenRaw as unknown[]) {
    if (!c || typeof c !== "object") continue;
    const childObj = c as Record<string, unknown>;
    const childId = readString(childObj, "id");
    if (!childId) continue;
    const relation = (readOptionalString(childObj, "relation") ?? "is_a");
    children.push({ id: childId, relation });
  }
  return { term, children };
}

/**
 * Maximum number of GO IDs sent in a single QuickGO `terms/{ids}` request.
 * QuickGO accepts comma-separated batches; 50 IDs keep the URL well under
 * the 2 KB practical cap (each ID is `GO:0123456,` ≈ 11 bytes).
 */
const QUICKGO_TERMS_BATCH_SIZE = 50;

async function fetchTermRecordsBatch(
  ids: string[],
  transport: ProteinHttpTransport,
  signal: AbortSignal | undefined,
): Promise<GoTermRecord[]> {
  const out: GoTermRecord[] = [];
  if (ids.length === 0) return out;
  for (let i = 0; i < ids.length; i += QUICKGO_TERMS_BATCH_SIZE) {
    const chunk = ids.slice(i, i + QUICKGO_TERMS_BATCH_SIZE);
    const url = `${QUICKGO_BASE}/${encodeURIComponent(chunk.join(","))}`;
    const resp = await transport(url, { signal });
    if (!resp.ok) {
      const batchIndex = Math.floor(i / QUICKGO_TERMS_BATCH_SIZE);
      throw new Error(
        `QuickGO terms batch ${batchIndex} (${chunk.length} IDs starting at ${chunk[0]}) failed: ${resp.status} ${resp.statusText} (${url})`,
      );
    }
    const data: unknown = await resp.json();
    const root = data as Record<string, unknown> | null;
    const results = root && Array.isArray(root["results"]) ? root["results"] : [];
    for (const r of results) {
      const record = parseGoTermRecord(r);
      if (record) out.push(record);
    }
  }
  return out;
}

function normalizeGoId(id: string): string {
  if (typeof id !== "string") return "";
  const trimmed = id.trim();
  if (!trimmed) return "";
  // Accept "GO:0006468" canonical or "0006468" bare digits.
  if (/^GO:\d{7}$/i.test(trimmed)) {
    return `GO:${trimmed.slice(3)}`;
  }
  if (/^\d{7}$/.test(trimmed)) {
    return `GO:${trimmed}`;
  }
  return "";
}

function uniqueNormalized(ids: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = normalizeGoId(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function mapAspectToNamespace(aspect: string): GoNamespace | null {
  switch (aspect) {
    case "biological_process":
    case "P":
    case "biological process":
      return "biological_process";
    case "molecular_function":
    case "F":
    case "molecular function":
      return "molecular_function";
    case "cellular_component":
    case "C":
    case "cellular component":
      return "cellular_component";
    default:
      return null;
  }
}

function emptyNamespaceRecord(): Record<GoNamespace, string[]> {
  return {
    biological_process: [],
    molecular_function: [],
    cellular_component: [],
  };
}

// ── Field-extraction helpers (mirror src/protein/ppi.ts) ──────────────────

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

function readBool(r: Record<string, unknown>, key: string): boolean | undefined {
  const v = r[key];
  return v === true ? true : v === false ? false : undefined;
}
