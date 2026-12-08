import type { AlphaFoldPrediction } from "./types";
import { missingProteinHttpTransport, type ProteinHttpResponse, type ProteinHttpTransport } from "./http";
import { canonicalizeStructureDownloadUrl } from "./chimerax";

const ALPHAFOLD_BASE = "https://alphafold.ebi.ac.uk/api";

/**
 * Fetch the AlphaFold prediction for a UniProt accession.
 * Returns null (not throws) when no prediction exists (HTTP 404).
 *
 * API: GET https://alphafold.ebi.ac.uk/api/prediction/{accession}
 * Returns JSON array; take index 0.
 *
 * Throws on other non-success status codes; error messages carry the URL +
 * accession so callers can route surface text without re-deriving context.
 */
export async function fetchAlphaFoldPrediction(
  uniprotAccession: string,
  signal?: AbortSignal,
  transport: ProteinHttpTransport = missingProteinHttpTransport,
): Promise<AlphaFoldPrediction | null> {
  const accession = (uniprotAccession ?? "").trim();
  if (!accession) {
    throw new Error("AlphaFold fetch requires a non-empty UniProt accession.");
  }
  const url = `${ALPHAFOLD_BASE}/prediction/${encodeURIComponent(accession)}`;
  let resp: ProteinHttpResponse;
  try {
    resp = await transport(url, { signal });
  } catch (err) {
    // Network / abort errors — wrap with context but preserve the original
    // via `cause` so stack traces and AbortError discrimination survive.
    if (err instanceof Error && err.name === "AbortError") throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw wrapWithCause(
      `AlphaFold fetch failed for ${accession} (${url}): ${msg}`,
      err,
    );
  }

  if (resp.status === 404) return null;
  if (!resp.ok) {
    throw new Error(
      `AlphaFold fetch failed for ${accession}: ${resp.status} ${resp.statusText} (${url})`,
    );
  }

  const data: unknown = await resp.json();
  if (!Array.isArray(data) || data.length === 0) return null;

  return parseAlphaFoldEntry(data[0]);
}

function parseAlphaFoldEntry(entry: unknown): AlphaFoldPrediction {
  const e = entry as Record<string, unknown>;

  const uniprotAccession =
    typeof e["uniprotAccession"] === "string" ? e["uniprotAccession"] : "";
  // Canonicalize both structure URLs; wrap throws so the caller learns this
  // failure came from an AlphaFold prediction record (and for which accession),
  // not just a bare "Structure URL must be a valid URL".
  const pdbUrl = canonicalizeAlphaFoldUrl(e["pdbUrl"], uniprotAccession, "pdbUrl");
  const cifUrl = canonicalizeAlphaFoldUrl(e["cifUrl"], uniprotAccession, "cifUrl");
  const meanPlddt =
    typeof e["globalMetricValue"] === "number" ? e["globalMetricValue"] : 0;
  const latestVersion =
    typeof e["latestVersion"] === "number" ? e["latestVersion"] : 0;
  const modelVersion = latestVersion > 0 ? `v${latestVersion}` : "";

  return { uniprotAccession, pdbUrl, cifUrl, meanPlddt, modelVersion };
}

function canonicalizeAlphaFoldUrl(
  raw: unknown,
  accession: string,
  field: "pdbUrl" | "cifUrl",
): string {
  const input = typeof raw === "string" ? raw : "";
  try {
    return canonicalizeStructureDownloadUrl(input);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const accLabel = accession || "<missing>";
    throw wrapWithCause(
      `AlphaFold prediction for ${accLabel} returned an unusable ${field} (${input || "<empty>"}): ${msg}`,
      err,
    );
  }
}

/**
 * Construct an Error that preserves the underlying cause for stack-trace
 * walking. ErrorOptions (`{ cause }`) ships in ES2022 but the project targets
 * ES2020, so we attach `.cause` manually — supported by every modern runtime
 * but invisible to the type system at this target. Centralizing the assertion
 * keeps the rest of the module readable.
 */
function wrapWithCause(message: string, cause: unknown): Error {
  const wrapped = new Error(message);
  (wrapped as Error & { cause?: unknown }).cause = cause;
  return wrapped;
}
