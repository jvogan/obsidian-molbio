/**
 * Pure NCBI Entrez E-utilities client for taxonomy lookups.
 *
 * No DOM, no network, no Obsidian — network is supplied via an injected
 * transport (see {@link TaxonomyHttpTransport}). Callers are expected to wire
 * up an Obsidian-aware transport at the edge of the app.
 *
 * Endpoints used:
 *   - https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi
 *       ?db=taxonomy&term=<urlencoded name>
 *     → XML containing zero or more <Id>...</Id> entries (ranked).
 *   - https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi
 *       ?db=taxonomy&id=<csv tax ids>&retmode=xml
 *     → XML containing a <TaxaSet> with one <Taxon> per requested id; each
 *       <Taxon> has TaxId / ScientificName / Rank / LineageEx.
 *
 * The XML parsing is intentionally minimal and shape-specific. NCBI publishes
 * stable element names but the attribute order, whitespace, and presence of
 * optional fields varies, so the parser is built to be defensive: missing
 * fields fall back to safe defaults rather than throwing, malformed taxa are
 * dropped, and regular-expression scopes are tightened to the elements we
 * explicitly need.
 */

// ---------------------------------------------------------------------------
// Transport (injected)
// ---------------------------------------------------------------------------

/**
 * Minimal text-returning HTTP transport. Mirrors the spirit of
 * ProteinHttpTransport but is text-only because NCBI E-utilities returns XML
 * rather than JSON for the taxonomy database.
 *
 * Implementations must:
 *   - resolve with the response body when the request succeeds (HTTP 2xx)
 *   - reject when the network fails or the status code is not 2xx
 *   - honour the optional AbortSignal so callers can cancel
 */
export interface TaxonomyHttpTransport {
  getText(url: string, signal?: AbortSignal): Promise<string>;
}

/**
 * Default transport that throws. Callers must inject a real transport at the
 * call site so this module remains a pure data layer.
 */
export const missingTaxonomyHttpTransport: TaxonomyHttpTransport = {
  async getText(): Promise<string> {
    throw new Error("Taxonomy HTTP transport is required.");
  },
};

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface TaxonLineageEntry {
  taxId: number;
  name: string;
  /** "kingdom" | "phylum" | "class" | "order" | "family" | "genus" | "species" | "no rank" | other NCBI rank string */
  rank: string;
}

export interface TaxonRecord {
  taxId: number;
  scientificName: string;
  rank: string;
  /** Root -> leaf lineage NOT including the taxon itself. */
  lineage: TaxonLineageEntry[];
  commonName?: string;
  genbankCommonName?: string;
}

// ---------------------------------------------------------------------------
// URL builders (pure)
// ---------------------------------------------------------------------------

const NCBI_EUTILS_BASE = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";

/**
 * Build the esearch URL for a taxonomy name lookup.
 * NCBI accepts either '+' or '%20' for spaces; we use '+' to match their
 * canonical examples and keep the URL slightly more readable in logs.
 */
export function buildEsearchUrl(name: string): string {
  const term = encodeURIComponent(name).replace(/%20/g, "+");
  return `${NCBI_EUTILS_BASE}/esearch.fcgi?db=taxonomy&term=${term}`;
}

/**
 * Build the efetch URL for a comma-separated list of taxonomy IDs.
 * Filters out non-finite / non-positive ids so the URL is always well-formed.
 */
export function buildEfetchUrl(ids: number[]): string {
  const valid: number[] = [];
  for (const id of ids) {
    if (Number.isFinite(id) && Number.isInteger(id) && id > 0) {
      valid.push(id);
    }
  }
  const csv = valid.join(",");
  return `${NCBI_EUTILS_BASE}/efetch.fcgi?db=taxonomy&id=${csv}&retmode=xml`;
}

// ---------------------------------------------------------------------------
// XML helpers (pure, defensive)
// ---------------------------------------------------------------------------

/**
 * Decode the small set of XML entities that NCBI uses in name/rank text.
 * NCBI does not embed CDATA in taxonomy responses, so this short list covers
 * everything observed in practice.
 */
function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_m, dec: string) =>
      String.fromCodePoint(parseInt(dec, 10)),
    )
    // & must be last so we don't double-decode entities like &amp;lt;
    .replace(/&amp;/g, "&");
}

/**
 * Extract the immediate text content of the first child element with the
 * given tag. Returns null when the tag is absent. Accepts arbitrary attribute
 * strings on the open tag so we don't crash on unexpected attributes (e.g.
 * NCBI sometimes adds xml:base / xmlns attributes).
 *
 * Self-closing tags are treated as empty string.
 */
function firstChildText(scope: string, tag: string): string | null {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Match <Tag ...>contents</Tag> or self-closing <Tag .../>
  const re = new RegExp(
    `<${escaped}(?:\\s[^>]*)?\\s*(?:/>|>([\\s\\S]*?)</${escaped}>)`,
    "i",
  );
  const m = scope.match(re);
  if (!m) return null;
  // m[1] is undefined for self-closing tags
  const raw = m[1] === undefined ? "" : m[1];
  return decodeXmlEntities(raw).trim();
}

/**
 * Slice out every top-level child element with the given tag. Iterates by
 * scanning for the opening tag and finding the matching closer that is at the
 * same nesting depth — this matters for taxonomy because <Taxon> is nested
 * inside <Taxon> (the LineageEx contains <Taxon> children that must NOT be
 * matched as if they were top-level).
 */
function extractTopLevelElements(scope: string, tag: string): string[] {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const openOrClose = new RegExp(
    `<${escaped}(?:\\s[^>]*)?(\\s*/)?>|</${escaped}\\s*>`,
    "g",
  );
  const out: string[] = [];
  let depth = 0;
  let openIndex = -1;
  let m: RegExpExecArray | null;
  while ((m = openOrClose.exec(scope)) !== null) {
    const raw = m[0];
    const isSelfClosing = raw.endsWith("/>");
    const isClose = raw.startsWith("</");
    if (isSelfClosing) {
      // Self-closing only counts as a top-level element when at depth 0
      if (depth === 0) {
        out.push("");
      }
      continue;
    }
    if (isClose) {
      depth -= 1;
      if (depth === 0 && openIndex >= 0) {
        // Slice the inner contents (between '>' of open and '<' of close)
        const innerStart = scope.indexOf(">", openIndex) + 1;
        const innerEnd = m.index;
        if (innerStart > 0 && innerEnd >= innerStart) {
          out.push(scope.slice(innerStart, innerEnd));
        }
        openIndex = -1;
      }
      if (depth < 0) depth = 0; // be forgiving on malformed input
      continue;
    }
    // Opening tag
    if (depth === 0) {
      openIndex = m.index;
    }
    depth += 1;
  }
  return out;
}

/**
 * Slice the content of the first child element with the given tag. Returns
 * null when the element is not present. Used to scope LineageEx parsing so we
 * don't accidentally pull <Taxon> elements from outside the lineage.
 */
function firstChildScope(scope: string, tag: string): string | null {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</${escaped}\\s*>`,
    "i",
  );
  const m = scope.match(re);
  if (!m) return null;
  return m[1] ?? "";
}

// ---------------------------------------------------------------------------
// Pure parsers
// ---------------------------------------------------------------------------

/**
 * Parse the IdList from an esearch XML response. NCBI shape:
 *
 *   <eSearchResult>
 *     <Count>1</Count>
 *     <IdList>
 *       <Id>9606</Id>
 *     </IdList>
 *     ...
 *   </eSearchResult>
 *
 * Returns an empty array when no IdList is present (e.g. on error responses
 * or zero-result lookups). Non-numeric Id contents are filtered out so we
 * never emit NaN downstream.
 */
export function parseEsearchXml(xml: string): number[] {
  if (typeof xml !== "string" || xml.length === 0) return [];
  const idListScope = firstChildScope(xml, "IdList");
  if (idListScope === null) return [];
  const ids: number[] = [];
  const idMatches = idListScope.matchAll(
    /<Id(?:\s[^>]*)?>([\s\S]*?)<\/Id\s*>/gi,
  );
  for (const m of idMatches) {
    const raw = decodeXmlEntities(m[1] ?? "").trim();
    if (raw.length === 0) continue;
    // NCBI tax IDs are positive integers; reject anything else
    if (!/^\d+$/.test(raw)) continue;
    const n = parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0) ids.push(n);
  }
  return ids;
}

/**
 * Parse a <Taxon> element's content into a TaxonLineageEntry. Returns null
 * when the entry is unusable (no TaxId). Missing rank → "no rank".
 */
function parseLineageEntry(taxonScope: string): TaxonLineageEntry | null {
  const taxIdRaw = firstChildText(taxonScope, "TaxId") ?? "";
  if (!/^\d+$/.test(taxIdRaw)) return null;
  const taxId = parseInt(taxIdRaw, 10);
  if (!Number.isFinite(taxId) || taxId <= 0) return null;
  const name = firstChildText(taxonScope, "ScientificName") ?? "";
  const rankRaw = firstChildText(taxonScope, "Rank");
  const rank = rankRaw && rankRaw.length > 0 ? rankRaw : "no rank";
  return { taxId, name, rank };
}

/**
 * Parse the efetch taxonomy XML response into TaxonRecord[].
 *
 * NCBI shape (abridged):
 *
 *   <TaxaSet>
 *     <Taxon>
 *       <TaxId>9606</TaxId>
 *       <ScientificName>Homo sapiens</ScientificName>
 *       <Rank>species</Rank>
 *       <OtherNames>
 *         <CommonName>man</CommonName>
 *         <GenbankCommonName>human</GenbankCommonName>
 *       </OtherNames>
 *       <LineageEx>
 *         <Taxon>
 *           <TaxId>131567</TaxId>
 *           <ScientificName>cellular organisms</ScientificName>
 *           <Rank>no rank</Rank>
 *         </Taxon>
 *         <Taxon>...</Taxon>
 *       </LineageEx>
 *     </Taxon>
 *   </TaxaSet>
 *
 * Robustness:
 *   - missing rank → "no rank"
 *   - missing scientificName → empty string (caller may still surface taxId)
 *   - missing LineageEx → empty array (root taxa are valid)
 *   - missing TaxId → entry dropped (no record emitted)
 *   - unexpected attribute order on any element → tolerated
 *   - whitespace / newlines between elements → ignored
 */
export function parseEfetchTaxonomyXml(xml: string): TaxonRecord[] {
  if (typeof xml !== "string" || xml.length === 0) return [];

  // Scope to the TaxaSet so that callers passing in a wider XML envelope
  // (e.g. with a SOAP-like wrapper) still parse correctly. If TaxaSet is
  // absent we fall back to scanning the whole document — efetch responses
  // sometimes omit the wrapper for single-id queries in older NCBI builds.
  const setScope = firstChildScope(xml, "TaxaSet") ?? xml;
  const taxonScopes = extractTopLevelElements(setScope, "Taxon");

  const records: TaxonRecord[] = [];
  for (const taxonScope of taxonScopes) {
    const taxIdRaw = firstChildText(taxonScope, "TaxId") ?? "";
    if (!/^\d+$/.test(taxIdRaw)) continue;
    const taxId = parseInt(taxIdRaw, 10);
    if (!Number.isFinite(taxId) || taxId <= 0) continue;

    const scientificName = firstChildText(taxonScope, "ScientificName") ?? "";
    const rankRaw = firstChildText(taxonScope, "Rank");
    const rank = rankRaw && rankRaw.length > 0 ? rankRaw : "no rank";

    // OtherNames → optional common name fields
    let commonName: string | undefined;
    let genbankCommonName: string | undefined;
    const otherNamesScope = firstChildScope(taxonScope, "OtherNames");
    if (otherNamesScope !== null) {
      const cn = firstChildText(otherNamesScope, "CommonName");
      if (cn && cn.length > 0) commonName = cn;
      const gcn = firstChildText(otherNamesScope, "GenbankCommonName");
      if (gcn && gcn.length > 0) genbankCommonName = gcn;
    }

    // LineageEx → root → leaf, NOT including this taxon
    const lineage: TaxonLineageEntry[] = [];
    const lineageExScope = firstChildScope(taxonScope, "LineageEx");
    if (lineageExScope !== null) {
      const lineageTaxa = extractTopLevelElements(lineageExScope, "Taxon");
      for (const lt of lineageTaxa) {
        const entry = parseLineageEntry(lt);
        if (entry) lineage.push(entry);
      }
    }

    const record: TaxonRecord = {
      taxId,
      scientificName,
      rank,
      lineage,
    };
    if (commonName !== undefined) record.commonName = commonName;
    if (genbankCommonName !== undefined) {
      record.genbankCommonName = genbankCommonName;
    }
    records.push(record);
  }

  return records;
}

// ---------------------------------------------------------------------------
// Network functions
// ---------------------------------------------------------------------------

/**
 * Resolve an organism name (scientific or common) to a single NCBI tax ID.
 * Returns the top-ranked match from esearch, or null when nothing matches.
 *
 * @throws when the network transport rejects (e.g. offline) — callers can
 *         translate to a user-facing warning.
 */
export async function resolveTaxonId(
  name: string,
  transport: TaxonomyHttpTransport = missingTaxonomyHttpTransport,
  signal?: AbortSignal,
): Promise<number | null> {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (trimmed.length === 0) return null;
  const url = buildEsearchUrl(trimmed);
  const xml = await transport.getText(url, signal);
  const ids = parseEsearchXml(xml);
  return ids.length > 0 ? ids[0] : null;
}

/**
 * Fetch full taxonomy lineage records for a list of tax IDs in a single batch
 * request. Returns one record per id NCBI knows about; ids absent from the
 * response are silently dropped (the tree builder reports them via the
 * skippedTaxa array on its returned tree).
 *
 * @throws when the transport rejects. Empty input returns [] without making
 *         a network call.
 */
export async function fetchTaxonomyLineages(
  ids: number[],
  transport: TaxonomyHttpTransport = missingTaxonomyHttpTransport,
  signal?: AbortSignal,
): Promise<TaxonRecord[]> {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  // Deduplicate while preserving order; NCBI doesn't tolerate duplicates well.
  const seen = new Set<number>();
  const unique: number[] = [];
  for (const id of ids) {
    if (!Number.isFinite(id) || !Number.isInteger(id) || id <= 0) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  if (unique.length === 0) return [];
  const url = buildEfetchUrl(unique);
  const xml = await transport.getText(url, signal);
  return parseEfetchTaxonomyXml(xml);
}
