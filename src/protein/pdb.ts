import type { PdbEntry } from "./types";
import { missingProteinHttpTransport, type ProteinHttpTransport } from "./http";

const RCSB_SEARCH = "https://search.rcsb.org/rcsbsearch/v2/query";
const RCSB_DATA = "https://data.rcsb.org/rest/v1/core/entry";
const RCSB_FILES = "https://files.rcsb.org/download";

/** Max number of entries fetched from the RCSB search endpoint. */
const RCSB_SEARCH_PAGE_ROWS = 10;

/**
 * Search RCSB PDB for experimental structures by UniProt accession.
 * Returns up to 10 entries sorted by resolution (best first).
 *
 * API: POST https://search.rcsb.org/rcsbsearch/v2/query
 *
 * Per-entry metadata failures (transient 5xx, 429, network) drop the
 * affected entries from the result list but do not fail the whole search —
 * the modal can still show the remaining hits. AbortError is allowed to
 * propagate so cancellation works end-to-end.
 */
export async function searchPdbByUniProt(
  uniprotAccession: string,
  signal?: AbortSignal,
  transport: ProteinHttpTransport = missingProteinHttpTransport,
): Promise<PdbEntry[]> {
  const accession = (uniprotAccession ?? "").trim();
  if (!accession) {
    throw new Error("RCSB search requires a non-empty UniProt accession.");
  }
  const query = {
    query: {
      type: "terminal",
      service: "text",
      parameters: {
        attribute:
          "rcsb_polymer_entity_container_identifiers.reference_sequence_identifiers.database_accession",
        operator: "exact_match",
        value: accession,
      },
    },
    return_type: "entry",
    request_options: {
      paginate: { start: 0, rows: RCSB_SEARCH_PAGE_ROWS },
      sort: [
        {
          sort_by: "rcsb_entry_info.resolution_combined",
          direction: "asc",
        },
      ],
    },
  };

  const resp = await transport(RCSB_SEARCH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(query),
    signal,
  });

  if (resp.status === 404 || resp.status === 204) return [];
  if (!resp.ok) {
    throw new Error(
      `RCSB search failed for ${accession}: ${resp.status} ${resp.statusText} (${RCSB_SEARCH})`,
    );
  }

  const data: unknown = await resp.json();
  const resultSet = (data as { result_set?: unknown[] }).result_set;
  if (!Array.isArray(resultSet) || resultSet.length === 0) return [];

  const ids = resultSet.map(
    (r) => (r as Record<string, unknown>)["identifier"] as string,
  );

  // Fetch metadata for each entry in parallel. Partial failures (transient
  // 5xx / network) drop the affected entries rather than fail the whole
  // search; abort propagates so cancellation cuts the round trip cleanly.
  const entries = await Promise.all(
    ids.map((id) => fetchPdbEntry(id, signal, transport)),
  );

  return entries.filter((e): e is PdbEntry => e !== null);
}

async function fetchPdbEntry(
  entryId: string,
  signal?: AbortSignal,
  transport: ProteinHttpTransport = missingProteinHttpTransport,
): Promise<PdbEntry | null> {
  const url = `${RCSB_DATA}/${encodeURIComponent(entryId)}`;
  let resp;
  try {
    resp = await transport(url, { signal });
  } catch (err) {
    // Propagate aborts so caller cancellation stays observable; swallow
    // other transport errors so a single dead entry doesn't void the rest
    // of the search list.
    if (err instanceof Error && err.name === "AbortError") throw err;
    return null;
  }
  // 404 / 5xx / 429 → drop the entry quietly. The search result list is
  // a "best effort" view and `searchPdbByUniProt` filters nulls.
  if (!resp.ok) return null;

  const data: unknown = await resp.json();
  return parsePdbEntry(entryId, data);
}

function parsePdbEntry(entryId: string, data: unknown): PdbEntry {
  const d = data as Record<string, unknown>;

  // Title
  const struct = d["struct"] as Record<string, unknown> | undefined;
  const title =
    struct && typeof struct["title"] === "string" ? struct["title"] : "";

  // Experimental method
  const exptlRaw = Array.isArray(d["exptl"]) ? d["exptl"] : [];
  const expMethod =
    exptlRaw.length > 0
      ? String(
          (exptlRaw[0] as Record<string, unknown>)["method"] ?? "",
        )
      : "";

  // Resolution — nested in rcsb_entry_info
  const rcsbInfo = d["rcsb_entry_info"] as
    | Record<string, unknown>
    | undefined;
  let resolution: number | null = null;
  if (rcsbInfo) {
    const res = rcsbInfo["resolution_combined"];
    if (typeof res === "number") {
      resolution = res;
    } else if (Array.isArray(res) && typeof res[0] === "number") {
      resolution = res[0];
    }
  }

  // Release date
  const rcsbAccInfo = d["rcsb_accession_info"] as
    | Record<string, unknown>
    | undefined;
  const releaseDate =
    rcsbAccInfo && typeof rcsbAccInfo["initial_release_date"] === "string"
      ? rcsbAccInfo["initial_release_date"]
      : "";

  return { entryId, title, expMethod, resolution, releaseDate };
}

/**
 * Download raw PDB-format text for a given RCSB entry ID.
 * API: GET https://files.rcsb.org/download/{pdbId}.pdb
 */
export async function fetchPdbText(
  pdbId: string,
  signal?: AbortSignal,
  transport: ProteinHttpTransport = missingProteinHttpTransport,
): Promise<string> {
  const id = (pdbId ?? "").trim();
  if (!id) {
    throw new Error("PDB text fetch requires a non-empty entry ID.");
  }
  const url = `${RCSB_FILES}/${encodeURIComponent(id)}.pdb`;
  const resp = await transport(url, { signal });
  if (!resp.ok) {
    throw new Error(
      `PDB text fetch failed for ${id}: ${resp.status} ${resp.statusText} (${url})`,
    );
  }
  return resp.text();
}
