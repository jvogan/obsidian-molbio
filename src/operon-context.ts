/**
 * Pure NCBI gene-context client + parser for operon / gene-neighborhood views.
 *
 * Given a (accession, seqStart, seqStop) triple, fetches the plain-text
 * Entrez "feature table" (rettype=ft) for that genomic window and produces a
 * typed list of genes, CDS, RNA, and other feature records suitable for
 * rendering as a horizontal context strip.
 *
 *   https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi
 *     ?db=nuccore&id=<accession>&rettype=ft&retmode=text
 *     &seq_start=<bp>&seq_stop=<bp>
 *
 * Sample (E. coli K-12 substr. MG1655 region, abridged):
 *
 *   >Feature gnl|GenBank|NC_000913.3
 *   3737..4174	gene
 *   			gene	yfiL
 *   			locus_tag	b2607
 *   	4178..5365	CDS
 *   			gene	yfiM
 *   			product	hypothetical protein
 *   			locus_tag	b2608
 *   	complement(8000..9000)	CDS
 *   			gene	yfiP
 *   			locus_tag	b2611
 *
 * The format is column-oriented (tab-separated) with three shapes per line:
 *   - feature header:     "<start>..<end>\t<featureType>"
 *                         or: "complement(<start>..<end>)\t<featureType>"
 *   - qualifier:          "\t\t\t<key>\t<value>" (3 leading tabs)
 *   - bare-flag qualifier: "\t\t\t<key>" (e.g. pseudo, partial, exception)
 *
 * Coordinates are 1-based inclusive (NCBI convention). Partial-coordinate
 * markers (`<` / `>`) are stripped; we still know where the feature lies
 * within the window even if its true terminus extends past the slice.
 *
 * The parser is intentionally defensive: any line we don't recognise is
 * surfaced as a warning rather than throwing. This keeps downstream UI
 * robust against future NCBI tweaks (e.g. extra qualifier rows).
 *
 * Pure module: no DOM, no global network. Network access is provided by an
 * injected `OperonHttpTransport`. Callers wire up an Obsidian-aware transport
 * at the edge of the app.
 */

// ---------------------------------------------------------------------------
// Transport (injected)
// ---------------------------------------------------------------------------

/**
 * Minimal text-returning HTTP transport. Mirrors `TaxonomyHttpTransport` —
 * NCBI feature-table responses are plain text with `text/plain` content-type.
 */
export interface OperonHttpTransport {
  getText(url: string, signal?: AbortSignal): Promise<string>;
}

/**
 * Default transport that throws. Callers must inject a real transport at the
 * call site so this module remains a pure data layer.
 */
export const missingOperonHttpTransport: OperonHttpTransport = {
  async getText(): Promise<string> {
    throw new Error("Operon HTTP transport is required.");
  },
};

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * A single feature parsed from the NCBI feature-table for the requested
 * window. Coordinates use the NCBI 1-based inclusive convention so callers
 * can render rulers and tooltips without rebasing.
 */
export interface OperonGene {
  /** 1-based inclusive start coordinate (always <= end). */
  start: number;
  /** 1-based inclusive end coordinate. */
  end: number;
  /** +1 = forward strand, -1 = reverse (encoded as `complement(...)`). */
  strand: 1 | -1;
  /** Gene symbol (e.g. "yfiL"). Optional — some features are unnamed. */
  name?: string;
  /** Locus tag (e.g. "b2607"). Optional. */
  locusTag?: string;
  /** Protein product or RNA description. Optional. */
  product?: string;
  /**
   * Feature type. Common values returned by NCBI's feature-table:
   *   "CDS" | "gene" | "tRNA" | "rRNA" | "ncRNA"
   *   "promoter" | "terminator" | "regulatory" | "misc_feature" | "repeat_region"
   *
   * The parser does NOT filter by type — every feature header in the NCBI
   * response is surfaced verbatim. Renderers should switch on this string
   * (case-insensitive) to choose strand-correct glyphs for promoter
   * (bent-arrow) and terminator (T-bar) features in addition to the standard
   * CDS / RNA arrows.
   */
  featureType?: string;
}

/**
 * Parsed operon context. `genes` is sorted by start ascending; out-of-window
 * features are filtered out and surfaced via `warnings`.
 */
export interface OperonContext {
  /** The original accession requested (verbatim from input). */
  accession: string;
  /** Requested window start (1-based inclusive). */
  seqStart: number;
  /** Requested window end (1-based inclusive). */
  seqStop: number;
  /** Genes / features that fall (at least partially) within the window. */
  genes: OperonGene[];
  /** Soft warnings — malformed lines, dropped features, etc. */
  warnings: string[];
}

export interface FetchOperonContextInput {
  accession: string;
  seqStart: number;
  seqStop: number;
}

// ---------------------------------------------------------------------------
// URL builder (pure)
// ---------------------------------------------------------------------------

const NCBI_EUTILS_BASE = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";

/**
 * Build the efetch URL for a feature-table slice of a nucleotide accession.
 * Coordinates are clamped to positive integers; if start > stop they are
 * swapped silently so the URL is always well-formed.
 */
export function buildEfetchFeatureTableUrl(
  accession: string,
  start: number,
  stop: number,
): string {
  const acc = encodeURIComponent(String(accession ?? "").trim());
  const s = clampPositiveInt(start, 1);
  const e = clampPositiveInt(stop, s);
  const lo = Math.min(s, e);
  const hi = Math.max(s, e);
  return (
    `${NCBI_EUTILS_BASE}/efetch.fcgi` +
    `?db=nuccore&id=${acc}&rettype=ft&retmode=text` +
    `&seq_start=${lo}&seq_stop=${hi}`
  );
}

function clampPositiveInt(value: unknown, fallback: number): number {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? parseFloat(value)
        : NaN;
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.trunc(n);
}

// ---------------------------------------------------------------------------
// Pure parser
// ---------------------------------------------------------------------------

/**
 * Per-feature accumulator used while walking the table line-by-line.
 */
interface FeatureScratch {
  start: number;
  end: number;
  strand: 1 | -1;
  featureType: string;
  qualifiers: Record<string, string>;
  flags: Set<string>;
  /** Original "<start>..<end>" header text for diagnostics. */
  rawHeader: string;
}

interface ParsedLocation {
  start: number;
  end: number;
  strand: 1 | -1;
  /** Whether either coordinate had a `<` or `>` partial marker. */
  partial: boolean;
}

/**
 * Cheap test: does this token look like a feature-table coordinate column?
 * Used to disambiguate the 3-column NCBI submission form from the GenBank
 * location form. Accepts an optional `<`/`>` partial-marker prefix.
 */
function looksLikeCoordinate(token: string): boolean {
  if (typeof token !== "string") return false;
  const trimmed = token.trim();
  if (trimmed.length === 0) return false;
  return /^[<>]?\d+$/.test(trimmed);
}

/** Strip optional partial markers (`<`/`>`) and parse to a positive int. */
function parseCoordinate(
  token: string,
): { value: number; partial: boolean } | null {
  const trimmed = token.trim();
  if (trimmed.length === 0) return null;
  let partial = false;
  let body = trimmed;
  if (body.startsWith("<") || body.startsWith(">")) {
    partial = true;
    body = body.slice(1);
  }
  body = body.trim();
  if (!/^\d+$/.test(body)) return null;
  const n = parseInt(body, 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  return { value: n, partial };
}

/**
 * Parse a feature-table location string. Supports:
 *   "<start>..<end>"
 *   "complement(<start>..<end>)"
 *   "<start>"  (single-position feature → start == end)
 *   "complement(<start>)"
 *
 * Rejects multi-segment locations (`join(...)`, `order(...)`) by returning
 * null; caller treats those as malformed.
 */
function parseLocation(raw: string): ParsedLocation | null {
  const trimmed = (raw ?? "").trim();
  if (trimmed.length === 0) return null;

  if (/\bjoin\s*\(|\border\s*\(/.test(trimmed)) {
    return null;
  }

  let body = trimmed;
  let strand: 1 | -1 = 1;
  const compMatch = /^complement\s*\(\s*([\s\S]*?)\s*\)\s*$/i.exec(body);
  if (compMatch) {
    strand = -1;
    body = (compMatch[1] ?? "").trim();
  }

  let partial = false;
  let startVal: number | null = null;
  let endVal: number | null = null;

  if (body.includes("..")) {
    const idx = body.indexOf("..");
    const left = body.slice(0, idx);
    const right = body.slice(idx + 2);
    const sp = parseCoordinate(left);
    const ep = parseCoordinate(right);
    if (!sp || !ep) return null;
    startVal = sp.value;
    endVal = ep.value;
    partial = sp.partial || ep.partial;
  } else {
    const sp = parseCoordinate(body);
    if (!sp) return null;
    startVal = sp.value;
    endVal = sp.value;
    partial = sp.partial;
  }

  let start = startVal;
  let end = endVal;
  if (start > end) {
    const tmp = start;
    start = end;
    end = tmp;
  }

  return { start, end, strand, partial };
}

/**
 * Parse the tab-separated 3-column NCBI submission feature-table form:
 *   "<startCol>\t<endCol>\t<featureType>"
 *
 * Strand is encoded by the column ordering: when the user-supplied start is
 * larger than the end, the feature lies on the reverse strand. Partial
 * markers (`<` / `>`) are stripped from each column independently.
 *
 * Returns null when either column fails to parse as a positive integer.
 */
function parseSubmissionTriple(
  startCol: string,
  endCol: string,
): ParsedLocation | null {
  const sp = parseCoordinate(startCol);
  const ep = parseCoordinate(endCol);
  if (!sp || !ep) return null;
  let strand: 1 | -1 = 1;
  let start = sp.value;
  let end = ep.value;
  if (start > end) {
    strand = -1;
    const tmp = start;
    start = end;
    end = tmp;
  }
  return { start, end, strand, partial: sp.partial || ep.partial };
}

/**
 * Materialise the scratch record into a public OperonGene. Empty qualifier
 * values are stripped so consumers can rely on optional fields actually
 * carrying content when present.
 */
function finalizeFeature(scratch: FeatureScratch): OperonGene {
  const out: OperonGene = {
    start: scratch.start,
    end: scratch.end,
    strand: scratch.strand,
  };
  if (scratch.featureType) out.featureType = scratch.featureType;
  const name = scratch.qualifiers["gene"];
  if (name) out.name = name;
  const locus = scratch.qualifiers["locus_tag"];
  if (locus) out.locusTag = locus;
  const product = scratch.qualifiers["product"];
  if (product) out.product = product;
  return out;
}

/**
 * Parse an NCBI Entrez efetch feature-table response (rettype=ft) into an
 * OperonContext. The function never throws; oddities are collected into
 * `warnings` and the parse continues line-by-line.
 *
 * Algorithm:
 *   1. Walk lines top-to-bottom.
 *   2. A `>Feature ...` header resets the active feature pointer.
 *   3. A line starting with a digit / `<` / `>` / `complement(` opens a new
 *      feature header. We finalize the previous one (if any) and begin a
 *      fresh scratch record.
 *   4. A line with leading whitespace is a qualifier on the active feature.
 *   5. Anything else is recorded as a warning unless blank.
 *   6. Features whose end < seqStart or whose start > seqStop are filtered
 *      with a warning so callers can show a "trimmed by window" badge.
 */
export function parseEfetchFeatureTable(
  text: string,
  accession: string,
  seqStart: number,
  seqStop: number,
): OperonContext {
  const warnings: string[] = [];
  const startWindow = clampPositiveInt(seqStart, 1);
  const stopWindow = clampPositiveInt(seqStop, startWindow);
  const lo = Math.min(startWindow, stopWindow);
  const hi = Math.max(startWindow, stopWindow);

  if (typeof text !== "string" || text.length === 0) {
    return {
      accession: String(accession ?? "").trim(),
      seqStart: lo,
      seqStop: hi,
      genes: [],
      warnings,
    };
  }

  const features: OperonGene[] = [];
  let current: FeatureScratch | null = null;

  const lines = text.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    if (rawLine == null) continue;
    if (rawLine.length === 0) {
      // Blank lines are harmless; keep the active feature open.
      continue;
    }

    // ── ">Feature ..." section header ───────────────────────────────────
    if (rawLine.startsWith(">")) {
      if (current) {
        finalizeAndAccumulate(current, lo, hi, warnings, features);
        current = null;
      }
      continue;
    }

    // ── Qualifier line (leading whitespace before key) ──────────────────
    if (/^[\t ]+/.test(rawLine)) {
      if (!current) {
        warnings.push(
          `Ignored qualifier outside any feature on line ${idx + 1}: "${truncateForWarning(rawLine)}".`,
        );
        continue;
      }
      const stripped = rawLine.replace(/^[\t ]+/, "");
      if (stripped.length === 0) continue;

      const tabIdx = stripped.indexOf("\t");
      let key: string;
      let value: string;
      if (tabIdx >= 0) {
        key = stripped.slice(0, tabIdx).trim();
        value = stripped.slice(tabIdx + 1).trim();
      } else {
        const spMatch = /^(\S+?)(?:\s{2,}(.*))?$/.exec(stripped);
        if (spMatch) {
          key = (spMatch[1] ?? "").trim();
          value = (spMatch[2] ?? "").trim();
        } else {
          key = stripped.trim();
          value = "";
        }
      }
      if (!key) {
        warnings.push(
          `Ignored malformed qualifier on line ${idx + 1}: "${truncateForWarning(rawLine)}".`,
        );
        continue;
      }
      if (value.length === 0) {
        current.flags.add(key);
        continue;
      }
      const prev = current.qualifiers[key];
      current.qualifiers[key] = prev ? `${prev}; ${value}` : value;
      continue;
    }

    // ── Feature header line ────────────────────────────────────────────
    // Two real-world shapes:
    //   (a) GenBank-style location: "3737..4174\tgene"
    //                               "complement(8000..9000)\tCDS"
    //   (b) NCBI submission table:  "3737\t4174\tgene"
    //                               "8000\t9000\tCDS\t<extra…>" with the
    //                               first column repeated as <start (start,
    //                               end, type) for reverse strand the start
    //                               > end inversion encodes orientation.
    //
    // We try (a) first — if the first non-whitespace chunk parses as a full
    // GenBank-style location, use it. Otherwise fall back to (b).
    let loc = null;
    let featureType = "";

    // Tokenise on tab first; a single whitespace run between columns is
    // also tolerated for mirrors that detab the file.
    const cols = rawLine.split("\t");
    if (cols.length >= 2 && cols[0].trim().length > 0) {
      const firstCol = cols[0].trim();
      const secondCol = (cols[1] ?? "").trim();
      // Disambiguation: the 3-column NCBI submission form has columns 0+1 as
      // pure integers (with optional partial markers) and column 2 as the
      // feature type. The GenBank-syntax form has column 0 as a full
      // location (`start..end`, `complement(...)`, etc.) and column 1 as
      // the type. Prefer the submission form whenever cols[0] AND cols[1]
      // both look like coordinates AND col[2] looks like a feature type.
      if (
        cols.length >= 3 &&
        looksLikeCoordinate(firstCol) &&
        looksLikeCoordinate(secondCol)
      ) {
        loc = parseSubmissionTriple(firstCol, secondCol);
        featureType = (cols[2] ?? "").trim().split(/\s+/)[0] ?? "";
      } else {
        const gbLoc = parseLocation(firstCol);
        if (gbLoc) {
          loc = gbLoc;
          featureType = secondCol.split(/\s+/)[0] ?? "";
        }
      }
    }

    // Fallback for whitespace-collapsed mirrors that lost their tabs.
    if (!loc) {
      const tokens = rawLine.trim().split(/\s+/);
      if (
        tokens.length >= 3 &&
        looksLikeCoordinate(tokens[0]) &&
        looksLikeCoordinate(tokens[1])
      ) {
        loc = parseSubmissionTriple(tokens[0], tokens[1]);
        featureType = tokens[2] ?? "";
      } else if (tokens.length >= 2) {
        const gbLoc = parseLocation(tokens[0]);
        if (gbLoc) {
          loc = gbLoc;
          featureType = tokens[1] ?? "";
        }
      }
    }

    if (!loc) {
      warnings.push(
        `Could not parse location on line ${idx + 1}: "${truncateForWarning(rawLine)}".`,
      );
      continue;
    }

    if (loc.partial) {
      warnings.push(
        `Feature ${featureType || "(unknown)"} at ${loc.start}..${loc.end} has partial coordinates (clipped at window edge).`,
      );
    }

    if (current) {
      finalizeAndAccumulate(current, lo, hi, warnings, features);
    }

    current = {
      start: loc.start,
      end: loc.end,
      strand: loc.strand,
      featureType: featureType || "feature",
      qualifiers: Object.create(null) as Record<string, string>,
      flags: new Set<string>(),
      rawHeader: rawLine,
    };
  }

  if (current) {
    finalizeAndAccumulate(current, lo, hi, warnings, features);
  }

  // Sort by start ascending; ties break on end ascending. Stability isn't
  // critical but makes downstream rendering deterministic.
  features.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    return a.end - b.end;
  });

  // NCBI's feature table returns BOTH a `gene` record and a `CDS` (or
  // `tRNA`/`rRNA`/`ncRNA`) record at identical coords for every locus.
  // Rendering both produces two stacked arrows + duplicate labels (the
  // "CDS / lacZ / CDS / lacI" overlap).
  // Collapse the `gene` record when a sibling at the same coords has a
  // more-specific type, preserving the gene's name on the survivor.
  const dedupedFeatures = dedupGeneAndProductPairs(features);

  return {
    accession: String(accession ?? "").trim(),
    seqStart: lo,
    seqStop: hi,
    genes: dedupedFeatures,
    warnings,
  };
}

const PRODUCT_FEATURE_TYPES = new Set([
  "CDS",
  "tRNA",
  "rRNA",
  "mRNA",
  "ncRNA",
  "tmRNA",
  "misc_RNA",
]);

/**
 * Collapse NCBI's `gene` + `CDS` (or *RNA) duplicates into one record per
 * locus. Two records match when they share `start`, `end`, and `strand`.
 * The product record (CDS/tRNA/rRNA) wins because its featureType drives
 * the SBOL glyph dispatch, but we promote the gene's name onto it when
 * the product lacks one.
 */
function dedupGeneAndProductPairs(features: OperonGene[]): OperonGene[] {
  const keyOf = (f: OperonGene) => `${f.start}..${f.end}:${f.strand}`;
  const byKey = new Map<string, OperonGene>();
  for (const f of features) {
    const key = keyOf(f);
    const prior = byKey.get(key);
    if (!prior) {
      byKey.set(key, f);
      continue;
    }
    const priorIsGene = prior.featureType === "gene";
    const fIsProduct = !!f.featureType && PRODUCT_FEATURE_TYPES.has(f.featureType);
    const fIsGene = f.featureType === "gene";
    const priorIsProduct = !!prior.featureType && PRODUCT_FEATURE_TYPES.has(prior.featureType);
    if (priorIsGene && fIsProduct) {
      // Promote gene's display name onto the product, then keep product.
      if (!f.name && prior.name) f.name = prior.name;
      if (!f.locusTag && prior.locusTag) f.locusTag = prior.locusTag;
      byKey.set(key, f);
    } else if (priorIsProduct && fIsGene) {
      // Keep the existing product; absorb gene's name if useful.
      if (!prior.name && f.name) prior.name = f.name;
      if (!prior.locusTag && f.locusTag) prior.locusTag = f.locusTag;
    }
    // else: same coords with two product types or two genes — keep first,
    // skip second. Rare enough that the alphabetical order is fine.
  }
  // Re-sort because Map iteration order is insertion order, not start-asc.
  return [...byKey.values()].sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    return a.end - b.end;
  });
}

/**
 * Push the scratch feature into `out` if it overlaps the window; otherwise
 * append a warning explaining why it was filtered.
 */
function finalizeAndAccumulate(
  scratch: FeatureScratch,
  windowLo: number,
  windowHi: number,
  warnings: string[],
  out: OperonGene[],
): boolean {
  const finalized = finalizeFeature(scratch);
  if (finalized.end < windowLo || finalized.start > windowHi) {
    const label =
      finalized.name ||
      finalized.locusTag ||
      finalized.featureType ||
      "feature";
    warnings.push(
      `Dropped out-of-window feature ${label} at ${finalized.start}..${finalized.end} (window ${windowLo}..${windowHi}).`,
    );
    return false;
  }
  out.push(finalized);
  return true;
}

/** Compact a long line so warnings remain readable. */
function truncateForWarning(s: string): string {
  if (typeof s !== "string") return "";
  const cleaned = s.replace(/[\t\r\n]+/g, " ").trim();
  if (cleaned.length <= 80) return cleaned;
  return cleaned.slice(0, 79) + "…";
}

// ---------------------------------------------------------------------------
// Network function
// ---------------------------------------------------------------------------

/**
 * Fetch an operon / gene-neighborhood context from NCBI E-utilities.
 *
 * The signature matches the canonical molbio engine convention:
 *   `fetch<X>(input, transport?, signal?)` — same shape as
 *   `resolveTaxonId` and `fetchTaxonomyLineages` in `src/taxonomy.ts`.
 *
 * Validation:
 *   - Empty accession → throws (callers should validate first).
 *   - seqStart / seqStop are clamped to positive integers and swapped if
 *     reversed; downstream parser sees a normalised window.
 *   - Empty response body → returns OperonContext with `genes: []` and a
 *     single warning rather than throwing, since "this region has no
 *     annotated features" is a legitimate result for some accessions.
 *
 * @throws when the transport rejects (network error, non-2xx status). The
 *         message is bubbled verbatim so UI status text can show it.
 */
export async function fetchOperonContext(
  input: FetchOperonContextInput,
  transport: OperonHttpTransport = missingOperonHttpTransport,
  signal?: AbortSignal,
): Promise<OperonContext> {
  const accession = String(input?.accession ?? "").trim();
  if (accession.length === 0) {
    throw new Error("Operon context requires a non-empty accession.");
  }
  const seqStart = clampPositiveInt(input?.seqStart, 1);
  const seqStop = clampPositiveInt(input?.seqStop, seqStart);

  const absLo = Math.min(seqStart, seqStop);
  const absHi = Math.max(seqStart, seqStop);

  const url = buildEfetchFeatureTableUrl(accession, seqStart, seqStop);
  const text = await transport.getText(url, signal);

  // NCBI rebases feature coordinates to a 1-based local frame whenever
  // seq_start/seq_stop are passed (confirmed live: a slice requested at
  // 337..2799 returns a feature header "1\t2463\tgene"). Parse against a
  // local-frame window so the in-window filter doesn't drop every feature,
  // then translate back to absolute coordinates so downstream consumers
  // (rulers, tooltips, glyph projection) see the parent-genome frame.
  const sliceLen = absHi - absLo + 1;
  const parsed = parseEfetchFeatureTable(text ?? "", accession, 1, sliceLen);

  const offset = absLo - 1;
  if (offset > 0) {
    for (const gene of parsed.genes) {
      gene.start += offset;
      gene.end += offset;
    }
  }
  parsed.seqStart = absLo;
  parsed.seqStop = absHi;

  if (parsed.genes.length === 0 && parsed.warnings.length === 0) {
    parsed.warnings.push(
      `NCBI returned no annotated features for ${accession} ${parsed.seqStart}..${parsed.seqStop}.`,
    );
  }

  return parsed;
}
