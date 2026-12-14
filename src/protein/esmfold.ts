import type { EsmFoldPrediction } from "./types";
import {
  missingProteinHttpTransport,
  type ProteinHttpResponse,
  type ProteinHttpTransport,
} from "./http";

/**
 * Meta's ESMFold prediction endpoint (ESM Atlas REST API).
 * See https://esmatlas.com/about for background.
 *
 * Submission form:
 *   POST https://api.esmatlas.com/foldSequence/v1/pdb/
 *   body: plain amino-acid sequence (no FASTA header, just bare residues)
 *   response: PDB text
 *
 * No auth, no rate-limit doc. Documented max sequence length is ~768 aa per
 * call; we enforce that locally so we never bother the endpoint with a request
 * we know it will reject.
 */
const ESMFOLD_ENDPOINT = "https://api.esmatlas.com/foldSequence/v1/pdb/";

/** Hard upper bound enforced by ESMFold's REST endpoint. */
export const ESMFOLD_MAX_SEQUENCE_LENGTH = 768;

/** Standard 20 amino acid codes accepted by ESMFold. */
const STANDARD_AMINO_ACIDS = /^[ACDEFGHIKLMNPQRSTVWY]+$/;

/**
 * Fetch an ESMFold prediction for a bare amino-acid sequence.
 *
 * Returns `null` (not throws) when:
 *   - the sequence is empty / too long for the endpoint
 *   - it contains non-standard residues the model can't accept
 *   - the endpoint reports 400/404 (treated as "no prediction available")
 *
 * Throws on network errors and other non-success status codes so the modal
 * can surface them.
 */
export async function fetchEsmFoldPrediction(
  sequence: string,
  signal?: AbortSignal,
  transport: ProteinHttpTransport = missingProteinHttpTransport,
): Promise<EsmFoldPrediction | null> {
  const cleaned = sanitizeSequence(sequence);
  if (!cleaned) return null;

  let resp: ProteinHttpResponse;
  try {
    resp = await transport(ESMFOLD_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: cleaned,
      signal,
    });
  } catch (err) {
    // Network / abort errors — preserve AbortError identity; otherwise wrap
    // with sequence length context so callers can show useful surface text.
    // We attach `.cause` manually because the project targets ES2020 where
    // the ErrorOptions constructor argument is not yet typed.
    if (err instanceof Error && err.name === "AbortError") throw err;
    const msg = err instanceof Error ? err.message : String(err);
    const wrapped = new Error(
      `ESMFold fetch failed for ${cleaned.length}-residue sequence (${ESMFOLD_ENDPOINT}): ${msg}`,
    );
    (wrapped as Error & { cause?: unknown }).cause = err;
    throw wrapped;
  }

  // 400/404 → endpoint refused the sequence (length, residues, etc.).
  // Treat as "no prediction available" rather than a hard error so the
  // modal can still show AlphaFold / RCSB results.
  if (resp.status === 400 || resp.status === 404) return null;
  if (!resp.ok) {
    throw new Error(
      `ESMFold fetch failed for ${cleaned.length}-residue sequence: ${resp.status} ${resp.statusText} (${ESMFOLD_ENDPOINT})`,
    );
  }

  const pdb = await resp.text();
  // Sanity check: PDB files always contain at least one ATOM record.
  if (!pdb || !pdb.includes("ATOM")) return null;

  return { pdb, length: cleaned.length };
}

/**
 * Normalize input to the bare amino-acid string ESMFold expects.
 * Returns null when the sequence is unusable (empty, too long, non-standard
 * residues). Exported for unit-test access; not part of the public surface.
 */
export function sanitizeSequence(sequence: string): string | null {
  // Strip FASTA headers and any whitespace, then uppercase.
  const stripped = sequence
    .split(/\r?\n/)
    .filter((line) => !line.startsWith(">"))
    .join("")
    .replace(/\s+/g, "")
    .toUpperCase();
  if (stripped.length === 0) return null;
  if (stripped.length > ESMFOLD_MAX_SEQUENCE_LENGTH) return null;
  if (!STANDARD_AMINO_ACIDS.test(stripped)) return null;
  return stripped;
}
