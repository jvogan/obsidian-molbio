/**
 * ncbi.ts — Network fetch helpers for NCBI accession numbers.
 *
 * Design notes:
 *
 * NCBI (efetch)
 *   The public efetch endpoint returns GenBank flat-file text for any valid
 *   nuccore accession (e.g. "M77789.2", "KF826563.1"). We validate the
 *   accession string, fetch it, and verify the response looks like a real
 *   GenBank record before returning it.
 *
 * Addgene
 *   Addgene does not publish a stable, free GenBank download API. The HTML
 *   page at https://www.addgene.org/<id>/sequences/ embeds links to .gb
 *   files, but the link structure changes with site redesigns and is fragile
 *   for automated scraping. Rather than building a brittle HTML parser we
 *   expose a simpler path: the caller supplies a direct URL to an Addgene
 *   GenBank file (e.g. from "Download sequences" on the plasmid page),
 *   and this module fetches and validates it. The UI layer (ImportAccessionModal)
 *   prompts the user to paste the direct .gb URL when the Addgene source is
 *   selected, and shows helpful instructions for where to find it.
 *
 * Transport abstraction
 *   All functions accept an `httpGet` callback so the calling environment can
 *   supply the appropriate transport (Obsidian's requestUrl inside the plugin,
 *   a simple https.get mock in unit tests). This avoids hardwired fetch() calls
 *   that would fail in Node test runners and inside Obsidian's CORS sandbox.
 */

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface FetchNcbiOptions {
  /** HTTP GET helper. Must return the full response body as a string. */
  httpGet: (url: string) => Promise<string>;
}

// ────────────────────────────────────────────────────────────────────────────
// Internal helpers
// ────────────────────────────────────────────────────────────────────────────

/** Regex that permits only the characters valid in NCBI accessions / version strings. */
const ACCESSION_PATTERN = /^[A-Za-z0-9_.\-]+$/;

/**
 * UniProt accession regex (UniProtKB documented pattern). Matches Swiss-Prot
 * and TrEMBL accessions:
 *   - [OPQ][0-9][A-Z0-9]{3}[0-9]         (e.g. P12345, Q9Y6K9)
 *   - [A-NR-Z][0-9]([A-Z][A-Z0-9]{2}[0-9]){1,2}  (e.g. A0A123, A0A123Z9X8)
 * The case-sensitive form follows the UniProt spec; users sometimes paste
 * lowercase, so the classifier upper-cases the input before testing.
 */
const UNIPROT_PATTERN =
  /^[OPQ][0-9][A-Z0-9]{3}[0-9]$|^[A-NR-Z][0-9]([A-Z][A-Z0-9]{2}[0-9]){1,2}$/;

/**
 * Ensembl ID prefix regex. Ensembl gene/transcript/protein/exon IDs all
 * start with "ENS" followed by an optional species code and one or more
 * letters describing the entity type, then digits.
 *   - ENSG00000123456    (gene)
 *   - ENST00000123456    (transcript)
 *   - ENSMUSG00000017204 (mouse gene)
 */
const ENSEMBL_PATTERN = /^ENS[A-Z]*[GTPER]\d+(\.\d+)?$/;

/**
 * Classify an invalid accession to produce a tailored error message.
 *
 * NCBI accessions look quite different from UniProt and Ensembl IDs, but the
 * user-facing tooling here only knows how to call NCBI nuccore. When a user
 * pastes the "wrong species" of identifier we should tell them which fetcher
 * would have worked, rather than emitting the same generic
 * "contains invalid characters" message for every miss.
 *
 * @param raw  The user-supplied accession exactly as typed.
 * @returns    A descriptive Error suitable for surfacing in the import modal.
 */
export function classifyInvalidAccession(raw: string): Error {
  const trimmed = raw.trim();

  // Leading/trailing whitespace is the most common typo — call it out
  // explicitly so the user doesn't go hunting for a "bad" character.
  if (raw !== trimmed && trimmed.length > 0) {
    return new Error(
      "Accession contains whitespace. Try removing leading or trailing spaces.",
    );
  }

  // UniProt: check the upper-cased trimmed form against the UniProtKB pattern.
  if (UNIPROT_PATTERN.test(trimmed.toUpperCase())) {
    return new Error(
      "This looks like a UniProt accession (e.g., P12345). NCBI nuccore expects nucleotide accessions like M77789.2 or KF826563.1. Try EBI's UniProt fetcher instead.",
    );
  }

  // Ensembl: stable IDs always start with "ENS".
  if (ENSEMBL_PATTERN.test(trimmed.toUpperCase())) {
    return new Error(
      "This looks like an Ensembl ID. NCBI nuccore expects GenBank-style accessions like M77789.2 — try converting via Ensembl's BioMart or use the matching RefSeq accession.",
    );
  }

  return new Error(
    "Accession may contain only letters, digits, underscore, period, and hyphen. Example: M77789.2",
  );
}

/** Minimum byte length of a plausible GenBank flat-file response. */
const GENBANK_MIN_LENGTH = 10;
/** Window from response start in which we expect to find the LOCUS header. */
const GENBANK_LOCUS_WINDOW = 200;
/** Required header token of every GenBank record. */
const GENBANK_LOCUS_TOKEN = "LOCUS ";

/**
 * Return true if `text` looks like a GenBank record: at least
 * GENBANK_MIN_LENGTH characters long and contains "LOCUS " within the first
 * GENBANK_LOCUS_WINDOW characters.
 */
function looksLikeGenBank(text: string): boolean {
  if (text.length < GENBANK_MIN_LENGTH) return false;
  return text.slice(0, GENBANK_LOCUS_WINDOW).includes(GENBANK_LOCUS_TOKEN);
}

/**
 * Throw a descriptive error if `text` does not look like a GenBank record.
 * `extraHint` is appended to the standard message when supplied.
 */
function assertLooksLikeGenBank(text: string, label: string, extraHint?: string): void {
  if (looksLikeGenBank(text)) return;
  const hint = extraHint ? ` ${extraHint}` : "";
  throw new Error(
    `${label} response did not contain a GenBank record — check the accession.${hint}`,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// NCBI efetch
// ────────────────────────────────────────────────────────────────────────────

/**
 * Fetch a GenBank flat-file from NCBI Entrez efetch (nuccore database).
 *
 * @param accession  NCBI accession or accession.version string (e.g. "M77789.2").
 * @param opts       Transport options — supply `httpGet` for mocking in tests.
 * @returns          Raw GenBank text (LOCUS … //).
 * @throws           Descriptive Error on validation failure or bad response.
 */
export async function fetchNcbiAccessionGenBank(
  accession: string,
  opts: FetchNcbiOptions,
): Promise<string> {
  const trimmed = accession.trim();

  if (!trimmed) {
    throw new Error("NCBI accession cannot be empty.");
  }

  // Pre-classify obvious non-NCBI identifiers (UniProt, Ensembl) and surface
  // a tailored message before we burn an HTTP call. Whitespace-padded input
  // is caught here too even when the trimmed body is otherwise valid.
  if (accession !== trimmed) {
    throw classifyInvalidAccession(accession);
  }
  if (UNIPROT_PATTERN.test(trimmed.toUpperCase()) || ENSEMBL_PATTERN.test(trimmed.toUpperCase())) {
    throw classifyInvalidAccession(accession);
  }
  if (!ACCESSION_PATTERN.test(trimmed)) {
    throw classifyInvalidAccession(accession);
  }

  const url =
    `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi` +
    `?db=nuccore&id=${encodeURIComponent(trimmed)}&rettype=gb&retmode=text`;

  const body = await opts.httpGet(url);

  assertLooksLikeGenBank(body, "NCBI");

  return body;
}

// ────────────────────────────────────────────────────────────────────────────
// Addgene — direct URL path
// ────────────────────────────────────────────────────────────────────────────

/**
 * Fetch a GenBank flat-file from a direct Addgene download URL.
 *
 * Addgene does not have a programmatic API for GenBank files. Users can
 * download a sequence file from the "Sequences" tab of any Addgene plasmid
 * page (https://www.addgene.org/<id>/sequences/). This function accepts the
 * direct URL to that file (ending in .gb or .gbk) and fetches it.
 *
 * Why not scrape the HTML? The Addgene site redesigns its sequence pages
 * periodically, making the selector fragile. A user-supplied URL is explicit
 * and stable until the specific plasmid record is updated.
 *
 * @param directUrl  Full URL to a .gb / .gbk file (e.g. from the Addgene
 *                   "Sequences" tab, "Download" button context menu).
 * @param opts       Transport options.
 * @returns          Raw GenBank text.
 * @throws           Descriptive Error on empty URL, non-https, or bad response.
 */
export async function fetchAddgeneGenBankByUrl(
  directUrl: string,
  opts: FetchNcbiOptions,
): Promise<string> {
  const trimmed = directUrl.trim();
  if (!trimmed) {
    throw new Error("Addgene URL cannot be empty.");
  }
  if (!trimmed.startsWith("https://")) {
    throw new Error("Addgene URL must start with https://");
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    throw new Error("Addgene URL is not a valid URL.");
  }
  const host = parsedUrl.hostname.toLowerCase();
  if (host !== "addgene.org" && host !== "www.addgene.org" && !host.endsWith(".addgene.org")) {
    throw new Error("Addgene URL must point to an addgene.org host.");
  }

  const body = await opts.httpGet(trimmed);

  assertLooksLikeGenBank(
    body,
    "Addgene URL",
    "Make sure the link points directly to a .gb or .gbk file (not an HTML page).",
  );

  return body;
}
