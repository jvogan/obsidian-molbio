/**
 * blast.ts — NCBI BLAST API client (submit / poll / fetch results).
 *
 * Two-phase async workflow:
 *   1. Submit: POST to Blast.cgi with CMD=Put, get back an RID.
 *   2. Poll:   GET Blast.cgi with CMD=Get&FORMAT_OBJECT=SearchInfo until READY.
 *   3. Fetch:  GET Blast.cgi with CMD=Get&FORMAT_TYPE=XML, parse XML response.
 *
 * Transport abstraction:
 *   All network calls go through `BlastHttpTransport` so the plugin can supply
 *   Obsidian's `requestUrl` while tests supply a mock.  The submit step uses
 *   POST (NCBI accepts POST for the CGI put endpoint).
 *
 * NCBI usage policy:
 *   - Space requests 10 seconds apart; status checks 60 seconds per RID.
 *   - Send tool=molbio, without an email parameter.
 *   This module does not enforce rate-limiting internally; callers are
 *   responsible for spacing requests.
 */

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

/** Pairwise alignment sequences for a single HSP. */
export interface BlastAlignment {
  /** Query sequence with gaps. */
  qseq: string;
  /** Hit (subject) sequence with gaps. */
  hseq: string;
  /** Identity midline (|, space, .). */
  midline: string;
  hspIdentities: number;
  hspLength: number;
}

/** One hit from a BLAST XML2 result. */
export interface BlastHit {
  queryId: string;
  subjectAccession: string;
  percentIdentity: number;
  alignmentLength: number;
  mismatches: number;
  gapOpens: number;
  queryStart: number;
  queryEnd: number;
  subjectStart: number;
  subjectEnd: number;
  evalue: number;
  bitScore: number;
  /** Subject description from Hit_def. */
  subjectTitle?: string;
  /** Pairwise alignment from the first HSP. */
  alignment?: BlastAlignment;
}

/** Response shape returned by the GET helper. */
export interface BlastHttpResponse {
  ok: boolean;
  status: number;
  body: string;
}

/** Minimal HTTP transport — supply GET and POST helpers. */
export interface BlastHttpTransport {
  get: (url: string) => Promise<BlastHttpResponse>;
  post: (url: string, body: string) => Promise<string>;
}

/**
 * The BLAST submit path now supports all
 * five standard NCBI programs so protein inputs aren't silently routed to
 * `blastn` against the nucleotide DB. The modal's consent screen surfaces a
 * program/database select pair and threads the chosen pair through to
 * {@link submitBlast}.
 *
 *   - blastn   : nucleotide query   → nucleotide DB   (default `nt`)
 *   - megablast: nucleotide query   → nucleotide DB   (default `nt`, faster)
 *   - blastp   : protein query      → protein DB      (default `nr`)
 *   - blastx   : nucleotide query   → protein DB      (default `nr`, translated)
 *   - tblastn  : protein query      → nucleotide DB   (default `nt`, translated)
 *   - tblastx  : nucleotide query   → nucleotide DB   (default `nt`, both translated)
 */
export type BlastProgram =
  | "blastn"
  | "megablast"
  | "blastp"
  | "blastx"
  | "tblastn"
  | "tblastx";

/**
 * Sensible default NCBI database for each BLAST program. Used when the caller
 * supplies a program but leaves `database` unset.
 *
 *   - `nt` is the NCBI nucleotide collection (was "nr/nt" historically).
 *   - `nr` is the NCBI non-redundant protein collection.
 *
 * blastx and tblastn cross the nucleotide/protein boundary so their defaults
 * are NOT mirrored from their query type — blastx (nt query) lands in `nr`
 * because it translates the query and searches against proteins; tblastn
 * (protein query) lands in `nt` because it searches a translated nt DB.
 */
export const DEFAULT_BLAST_DB_FOR_PROGRAM: Record<BlastProgram, string> = {
  blastn: "nt",
  megablast: "nt",
  blastp: "nr",
  blastx: "nr",
  tblastn: "nt",
  tblastx: "nt",
};

/**
 * The accepted-query type each BLAST program expects. Used by the consent
 * screen to flag a mismatched (program, sequence) pair (e.g. user pasted a
 * protein but picked blastn).
 *
 *   - nucleotide: blastn, megablast, blastx, tblastx
 *   - protein:    blastp, tblastn
 */
export const QUERY_TYPE_FOR_PROGRAM: Record<BlastProgram, "nucleotide" | "protein"> = {
  blastn: "nucleotide",
  megablast: "nucleotide",
  blastp: "protein",
  blastx: "nucleotide",
  tblastn: "protein",
  tblastx: "nucleotide",
};

/**
 * Pick a sensible (program, database) pair given the heuristic verdict on the
 * pasted sequence. Returns `blastn`/`nt` when the verdict is null (the
 * heuristic was ambiguous — the user can always override in the UI).
 *
 *   - "nucleotide" verdict → (blastn, nt)
 *   - "protein" verdict    → (blastp, nr)
 *   - null verdict         → (blastn, nt)  // matches legacy default
 */
export function defaultBlastProgramForSequenceType(
  verdict: "nucleotide" | "protein" | null,
): { program: BlastProgram; database: string } {
  if (verdict === "protein") {
    return { program: "blastp", database: DEFAULT_BLAST_DB_FOR_PROGRAM.blastp };
  }
  // null + "nucleotide" both fall through to the canonical nucleotide default.
  return { program: "blastn", database: DEFAULT_BLAST_DB_FOR_PROGRAM.blastn };
}

export interface SubmitBlastOptions {
  sequence: string;
  /**
   * Expanded from `"blastn" | "megablast"` to all six standard NCBI
   * BLAST programs so protein queries are routable. Default remains "blastn"
   * for backward-compat with existing call sites that never set this field.
   */
  program?: BlastProgram;
  /**
   * Database to search against. When unset, defaults are derived from
   * `program` via {@link DEFAULT_BLAST_DB_FOR_PROGRAM} ("nt" for nucleotide
   * programs, "nr" for protein programs).
   */
  database?: string;
  transport: BlastHttpTransport;
}

// ────────────────────────────────────────────────────────────────────────────
// NCBI endpoint
// ────────────────────────────────────────────────────────────────────────────

const BLAST_CGI = "https://blast.ncbi.nlm.nih.gov/blast/Blast.cgi";

// ────────────────────────────────────────────────────────────────────────────
// Submit
// ────────────────────────────────────────────────────────────────────────────

/**
 * Submit a BLAST query to NCBI.
 *
 * @returns Request ID, polling delay in seconds, and whether NCBI supplied the estimate.
 * @throws   Error if the response does not contain an RID.
 */
export async function submitBlast(
  opts: SubmitBlastOptions,
): Promise<{ rid: string; rtoe: number; estimated: boolean }> {
  const program: BlastProgram = opts.program ?? "blastn";
  // When only `program` is supplied, derive the matching default DB
  // so callers can say `{ program: "blastp" }` and end up against `nr` rather
  // than silently inheriting the legacy `nt` default and getting 0 hits.
  const database =
    opts.database ?? DEFAULT_BLAST_DB_FOR_PROGRAM[program] ?? "nt";

  // Build form-encoded body.
  const params = new URLSearchParams({
    tool: "molbio",
    CMD: "Put",
    PROGRAM: program,
    DATABASE: database,
    QUERY: opts.sequence,
    FORMAT_TYPE: "Text",
    HITLIST_SIZE: "50",
  });

  const url = BLAST_CGI;
  const body = await opts.transport.post(url, params.toString());

  // Parse RID from the HTML response:  "    RID = XXXXXXXXXX"
  const ridMatch = body.match(/RID\s*=\s*([A-Z0-9]+)/i);
  if (!ridMatch) {
    throw new Error(
      "NCBI BLAST submit did not return an RID. " +
        "The server may be overloaded or the request was malformed.",
    );
  }
  const rid = ridMatch[1];

  // Parse RTOE (rough time-of-execution in seconds) — optional, default 30.
  const rtoeMatch = body.match(/RTOE\s*=\s*(\d+)/i);
  const rtoe = rtoeMatch ? parseInt(rtoeMatch[1], 10) : 30;

  return { rid, rtoe, estimated: rtoeMatch !== null };
}

// ────────────────────────────────────────────────────────────────────────────
// Poll
// ────────────────────────────────────────────────────────────────────────────

/**
 * Check the status of a previously submitted BLAST job.
 *
 * The union includes `"FAILED"` so that
 * NCBI's server-side `Status=FAILED` is not collapsed into the generic
 * `UNKNOWN` bucket. NCBI returns FAILED for malformed queries, refused
 * databases, and internal job errors. Surfacing it lets the modal render a
 * specific error message rather than the vague "may have expired" copy.
 *
 * @returns "READY" | "WAITING" | "FAILED" | "UNKNOWN"
 */
export async function pollBlastStatus(
  rid: string,
  transport: BlastHttpTransport,
): Promise<"READY" | "WAITING" | "FAILED" | "UNKNOWN"> {
  const url =
    `${BLAST_CGI}?CMD=Get&FORMAT_OBJECT=SearchInfo&RID=${encodeURIComponent(rid)}&tool=molbio`;
  const res = await transport.get(url);

  // The response contains a line like "    Status=WAITING" or "    Status=READY".
  const statusMatch = res.body.match(/Status=([A-Z_]+)/);
  if (!statusMatch) {
    // If the job is gone or the RID is invalid, NCBI returns a page without
    // a Status= line.  Treat this as UNKNOWN so callers show an error.
    return "UNKNOWN";
  }

  const status = statusMatch[1];
  if (status === "READY") return "READY";
  if (status === "WAITING") return "WAITING";
  // NCBI's FAILED status is now distinguished from UNKNOWN.
  if (status === "FAILED") return "FAILED";
  // Any other status (UNKNOWN, etc.) → bucket into UNKNOWN.
  return "UNKNOWN";
}

// ────────────────────────────────────────────────────────────────────────────
// Tabular parser — pure, no network, testable
// ────────────────────────────────────────────────────────────────────────────

/**
 * Parse BLAST tabular output (FORMAT_TYPE=Tabular) into BlastHit objects.
 *
 * Expected columns (12 standard outfmt 6 fields):
 *   qseqid  sseqid  pident  length  mismatch  gapopen
 *   qstart  qend    sstart  send    evalue    bitscore
 *
 * Lines starting with '#' are comment/header lines and are skipped.
 * Lines with fewer than 12 tab-separated fields are skipped with a warning.
 *
 * @param tabular  Raw text returned by the NCBI tabular endpoint.
 * @returns        Array of BlastHit objects (empty if no hits or all-comments).
 */
export function parseBlastTabular(tabular: string): BlastHit[] {
  const hits: BlastHit[] = [];

  if (!tabular || !tabular.trim()) return hits;

  const lines = tabular.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trimEnd();

    // Skip blank lines and comment/header lines.
    if (!line || line.startsWith("#")) continue;

    const cols = line.split("\t");
    if (cols.length < 12) {
      // Malformed line — skip gracefully.
      console.warn(`[blast] skipping malformed tabular line (${cols.length} cols): ${line.slice(0, 80)}`);
      continue;
    }

    const pident = parseFloat(cols[2]);
    const length = parseInt(cols[3], 10);
    const mismatch = parseInt(cols[4], 10);
    const gapopen = parseInt(cols[5], 10);
    const qstart = parseInt(cols[6], 10);
    const qend = parseInt(cols[7], 10);
    const sstart = parseInt(cols[8], 10);
    const send = parseInt(cols[9], 10);
    const evalue = parseFloat(cols[10]);
    const bitscore = parseFloat(cols[11]);

    // Skip rows where numeric parsing entirely failed.
    if (
      isNaN(pident) || isNaN(length) || isNaN(mismatch) || isNaN(gapopen) ||
      isNaN(qstart) || isNaN(qend) || isNaN(sstart) || isNaN(send) ||
      isNaN(evalue) || isNaN(bitscore)
    ) {
      console.warn(`[blast] skipping line with unparseable numbers: ${line.slice(0, 80)}`);
      continue;
    }

    hits.push({
      queryId: cols[0],
      subjectAccession: cols[1],
      percentIdentity: pident,
      alignmentLength: length,
      mismatches: mismatch,
      gapOpens: gapopen,
      queryStart: qstart,
      queryEnd: qend,
      subjectStart: sstart,
      subjectEnd: send,
      evalue,
      bitScore: bitscore,
    });
  }

  return hits;
}

// ────────────────────────────────────────────────────────────────────────────
// XML2 fetch + parser — includes subject descriptions + alignments
// ────────────────────────────────────────────────────────────────────────────

/**
 * Retrieve BLAST results in XML format.  Provides subject descriptions
 * (Hit_def) and pairwise alignments (HSP sequences) that the tabular format
 * lacks.
 *
 * @returns Hits and the reported program, if recognized.
 */
export async function fetchBlastXml2(
  rid: string,
  transport: BlastHttpTransport,
): Promise<{ hits: BlastHit[]; program: BlastProgram | undefined }> {
  const url = `${BLAST_CGI}?CMD=Get&RID=${encodeURIComponent(rid)}&FORMAT_TYPE=XML&ALIGNMENTS=50&DESCRIPTIONS=50&tool=molbio`;
  const response = await transport.get(url);
  if (!response.ok) throw new Error(`BLAST XML2 fetch failed: ${response.status}`);
  const program = (extractTag(response.body, "BlastOutput_program") ?? extractTag(response.body, "program") ?? "").trim().toLowerCase();
  return {
    hits: parseBlastXml2(response.body),
    program: Object.hasOwn(DEFAULT_BLAST_DB_FOR_PROGRAM, program) ? program as BlastProgram : undefined,
  };
}

/**
 * Parse NCBI BLAST XML2 output into BlastHit objects.
 *
 * Extracts the first HSP per hit for alignment data.  Pure function — no
 * network calls, fully testable in Node.
 *
 * @param xml  Raw XML2 text from NCBI.
 * @returns    Array of BlastHit objects (empty if no hits).
 */
export function parseBlastXml2(xml: string): BlastHit[] {
  const hits: BlastHit[] = [];
  if (!xml || !xml.trim()) return hits;

  const hitMatches = [...xml.matchAll(/<Hit[^>]*>([\s\S]*?)<\/Hit>/g)];
  for (const hitMatch of hitMatches) {
    const block = hitMatch[1];
    const accession = extractTag(block, "Hit_accession") ?? "";
    const subjectTitle = extractTag(block, "Hit_def") ?? "";

    // First HSP only — the best-scoring local alignment.
    const hspBlock = block.match(/<Hsp>([\s\S]*?)<\/Hsp>/)?.[1];
    if (!hspBlock) continue;

    const qseq = extractTag(hspBlock, "Hsp_qseq") ?? "";
    const hseq = extractTag(hspBlock, "Hsp_hseq") ?? "";
    const midline = extractTag(hspBlock, "Hsp_midline") ?? "";
    const hspIdentities = parseInt(extractTag(hspBlock, "Hsp_identity") ?? "0", 10);
    const hspLength = parseInt(extractTag(hspBlock, "Hsp_align-len") ?? "0", 10);
    const bitscore = parseFloat(extractTag(hspBlock, "Hsp_bit-score") ?? "0");
    const evalue = parseFloat(extractTag(hspBlock, "Hsp_evalue") ?? "0");
    const qstart = parseInt(extractTag(hspBlock, "Hsp_query-from") ?? "0", 10);
    const qend = parseInt(extractTag(hspBlock, "Hsp_query-to") ?? "0", 10);
    const sstart = parseInt(extractTag(hspBlock, "Hsp_hit-from") ?? "0", 10);
    const send = parseInt(extractTag(hspBlock, "Hsp_hit-to") ?? "0", 10);
    const pident = hspLength > 0 ? (hspIdentities / hspLength) * 100 : 0;

    hits.push({
      queryId: accession,
      subjectAccession: accession,
      subjectTitle,
      percentIdentity: pident,
      alignmentLength: hspLength,
      mismatches: hspLength - hspIdentities,
      gapOpens: 0,
      queryStart: qstart,
      queryEnd: qend,
      subjectStart: sstart,
      subjectEnd: send,
      evalue,
      bitScore: bitscore,
      alignment: { qseq, hseq, midline, hspIdentities, hspLength },
    });
  }

  return hits;
}

/**
 * Per-tag RegExp cache.
 *
 * Without this, extractTag compiles a brand-new RegExp on every call.
 * A 50-hit BLAST result hits 11 distinct tags x 50 hits = 550 RegExp
 * compilations per parseBlastXml2. The module-level cache drops that
 * to 11 compilations total across the lifetime of the process - every
 * subsequent call reuses the cached pattern.
 *
 * The cache is bounded by the small fixed tag set extracted by
 * parseBlastXml2 (Hit_accession, Hit_def, Hsp_qseq, etc.), so there is
 * no risk of unbounded growth from caller-supplied tags.
 */
const TAG_RE_CACHE = new Map<string, RegExp>();

/** Extract the text content of the first occurrence of a named XML tag. */
function extractTag(xml: string, tag: string): string | null {
  let re = TAG_RE_CACHE.get(tag);
  if (!re) {
    re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`);
    TAG_RE_CACHE.set(tag, re);
  }
  const match = re.exec(xml);
  return match ? match[1] : null;
}

/**
 * Chunk an alignment into fixed-width display blocks for rendering.
 *
 * @param qseq      Query sequence string (with gaps).
 * @param hseq      Hit sequence string (with gaps).
 * @param midline   Identity midline string.
 * @param blockSize Number of characters per row (default 60).
 * @returns         Array of `{ q, m, h }` display-row objects.
 */
export function chunkAlignment(
  qseq: string,
  hseq: string,
  midline: string,
  blockSize = 60,
): Array<{ q: string; m: string; h: string }> {
  const blocks: Array<{ q: string; m: string; h: string }> = [];
  for (let i = 0; i < qseq.length; i += blockSize) {
    blocks.push({
      q: qseq.slice(i, i + blockSize),
      m: midline.slice(i, i + blockSize),
      h: hseq.slice(i, i + blockSize),
    });
  }
  return blocks;
}
