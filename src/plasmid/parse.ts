import { parseMultipart } from "./multipart";
/**
 * Parser for the body of a ```plasmid code block.
 *
 * Input: the raw string between the fences.
 * Output: a validated `Plasmid` object, or a structured list of errors.
 *
 * The user-facing format is YAML; we use Obsidian's built-in `parseYaml` so
 * we don't need an external YAML dependency.
 */

import { parseYaml } from "obsidian";
import type {
  Feature,
  ParseError,
  ParseResult,
  Plasmid,
  Topology,
} from "./types";
import { normalizeFeatureSource, parseStrand } from "./types";
import { canonicalType } from "./colors";
import { normalizeFeatureShape } from "./feature-shapes";
import { normalizeFeatureColor } from "./colors";

// ────────────────────────────────────────────────────────────────────────────
// Public entry point
// ────────────────────────────────────────────────────────────────────────────

export function parsePlasmidBlock(source: string): ParseResult {
  const errors: ParseError[] = [];

  let raw: unknown;
  try {
    raw = parseYaml(preprocessSource(source));
  } catch (e) {
    return {
      ok: false,
      errors: [
        {
          message: `YAML parse error: ${e instanceof Error ? e.message : String(e)}`,
        },
      ],
    };
  }

  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      errors: [{ message: "Top-level value must be a YAML mapping (key: value pairs)." }],
    };
  }

  const obj = raw as Record<string, unknown>;

  // ── stable construct id (optional) ─────────────────────────────────────
  const id = optionalStringField(obj, "id", errors);

  // ── name (required) ────────────────────────────────────────────────────
  const name = stringField(obj, "name", errors);

  // ── length (required) ──────────────────────────────────────────────────
  const length = positiveIntField(obj, "length", errors);

  // ── topology (optional, default circular) ──────────────────────────────
  const topology = topologyField(obj, "topology", errors);

  // ── features (optional, default []) ────────────────────────────────────
  const features = featuresField(obj, "features", length, topology, errors);

  // ── sequence (optional) ────────────────────────────────────────────────
  const sequence = sequenceField(obj, "sequence", length, errors);

  if (errors.length > 0 || name == null || length == null) {
    return { ok: false, errors };
  }

  const plasmid: Plasmid = {
    id,
    name,
    length,
    topology,
    features,
    sequence,
  };

  if (obj.genbank !== undefined) {
    const fields = ["locus", "accession", "version", "definition", "source", "organism", "taxonomy", "division", "date", "dnaSha256"] as const;
    const metadata = obj.genbank as Record<string, unknown>;
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)
      || typeof metadata.locus !== "string" || !metadata.locus
      || Object.entries(metadata).some(([k, v]) => !fields.includes(k as typeof fields[number]) || typeof v !== "string" || v.length > 100000)) {
      errors.push({ message: "Invalid GenBank identity; use text fields for locus, accession, version, definition, source, organism and taxonomy." });
    } else plasmid.genbank = metadata as unknown as import("./types").GenBankIdentity;
  }
  if (errors.length) return { ok: false, errors };
  if (obj.multipart !== undefined) {
    try { plasmid.multipart = parseMultipart(obj.multipart, plasmid); }
    catch (e) { return { ok: false, errors: [{ message: e instanceof Error ? e.message : String(e) }] }; }
  }
  return { ok: true, plasmid };
}

function optionalStringField(
  obj: Record<string, unknown>,
  key: string,
  errors: ParseError[],
): string | undefined {
  const value = obj[key];
  if (value == null) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    errors.push({ message: `Field "${key}" must be a non-empty string when provided.` });
    return undefined;
  }
  return value.trim();
}

// ────────────────────────────────────────────────────────────────────────────
// Source preprocessing
// ────────────────────────────────────────────────────────────────────────────

/**
 * Quote bare +/- strand values in YAML flow-style mappings.
 *
 * js-yaml (and therefore Obsidian's parseYaml) rejects bare `-` and `+` as
 * values inside flow collections:
 *   { strand: -, type: CDS }      ← "missed comma between flow collection entries"
 *
 * This is a confusing gotcha for users coming from GenBank conventions where
 * `-` and `+` are the natural strand representations. We auto-quote them in
 * the narrow case of `strand: <char>` followed by `,` or `}`, which is
 * unambiguous and safe. Users can also write `-1`/`1`, `"−"`/`"+"`, or
 * `reverse`/`forward` — all handled by the shared parseStrand helper.
 */
function isSpaceOrTab(code: number): boolean {
  return code === 32 || code === 9;
}

function isIdentCharCode(code: number): boolean {
  return (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57)
    || code === 95
    || code === 45;
}

function isQuotePrecursorCode(code: number): boolean {
  return code === 10
    || code === 58
    || code === 45
    || code === 44
    || code === 91
    || code === 123
    || code === 63;
}

function isWhitespaceAt(source: string, index: number): boolean {
  const code = source.charCodeAt(index);
  if (code < 128) return code === 32 || (code >= 9 && code <= 13);
  return /\s/.test(source[index]);
}

/**
 * If `source` at line-start `start` begins a top-level `sequence: |` or `sequence: >`
 * block scalar, return the index immediately after its indented body lines.
 * Otherwise return -1.
 */
function skipSequenceBlockScalar(source: string, start: number): number {
  const len = source.length;
  // "sequence:" is 9 characters.
  let cursor = start + 9;
  while (cursor < len && isSpaceOrTab(source.charCodeAt(cursor))) cursor++;
  if (cursor >= len) return -1;
  const indicator = source.charCodeAt(cursor);
  if (indicator !== 124 && indicator !== 62) return -1; // '|' or '>'
  cursor++;
  // Optional chomping (+ / -) and indent digit (1..9), in either order.
  for (let k = 0; k < 2 && cursor < len; k++) {
    const c = source.charCodeAt(cursor);
    if (c === 43 || c === 45 || (c >= 49 && c <= 57)) cursor++;
    else break;
  }
  while (cursor < len && isSpaceOrTab(source.charCodeAt(cursor))) cursor++;
  if (cursor < len && source.charCodeAt(cursor) === 35) { // '#' comment on header line
    const nl = source.indexOf("\n", cursor);
    if (nl === -1) return len;
    cursor = nl;
  }
  if (cursor < len && source.charCodeAt(cursor) === 13) cursor++;
  if (cursor < len && source.charCodeAt(cursor) !== 10) return -1;
  let lineStart = cursor < len ? cursor + 1 : len;

  while (lineStart < len) {
    const first = source.charCodeAt(lineStart);
    if (first === 32) {
      const nl = source.indexOf("\n", lineStart + 1);
      lineStart = nl === -1 ? len : nl + 1;
      continue;
    }
    // Skip blank or whitespace-only lines inside the block scalar.
    let scan = lineStart;
    while (scan < len && (source.charCodeAt(scan) === 32 || source.charCodeAt(scan) === 9 || source.charCodeAt(scan) === 13)) {
      scan++;
    }
    if (scan === len || source.charCodeAt(scan) === 10) {
      lineStart = scan < len ? scan + 1 : len;
      continue;
    }
    break;
  }
  return lineStart;
}

function preprocessSource(source: string): string {
  // Fast check: skip scanning entirely when no bare flow-style strand value is present.
  if (!/(?:^|[^A-Za-z0-9_-])strand[ \t]*:[ \t]*[+-][ \t]*[,}]/.test(source)) return source;

  const len = source.length;
  let parts: string[] | null = null;
  let chunkStart = 0;
  let quoteCode = 0; // 0 = none, 39 = "'", 34 = '"'
  let i = 0;

  while (i < len) {
    if (quoteCode !== 0) {
      if (quoteCode === 34) {
        while (i < len) {
          const c = source.charCodeAt(i);
          if (c === 92) { // '\'
            i = i + 2 <= len ? i + 2 : len;
          } else if (c === 34) { // '"'
            quoteCode = 0;
            i++;
            break;
          } else {
            i++;
          }
        }
      } else {
        while (i < len) {
          const next = source.indexOf("'", i);
          if (next === -1) {
            i = len;
            break;
          }
          // YAML single-quoted strings escape a quote by doubling it.
          if (next + 1 < len && source.charCodeAt(next + 1) === 39) {
            i = next + 2;
          } else {
            quoteCode = 0;
            i = next + 1;
            break;
          }
        }
      }
      continue;
    }

    const c = source.charCodeAt(i);

    // Skip top-level `sequence: |` / `sequence: >` scalar blocks in O(lines).
    if (
      c === 115
      && (i === 0 || source.charCodeAt(i - 1) === 10)
      && source.startsWith("sequence:", i)
    ) {
      const skipped = skipSequenceBlockScalar(source, i);
      if (skipped !== -1) {
        i = skipped;
        continue;
      }
    }

    if (c === 39 || c === 34) {
      // A quote embedded in a plain scalar (for example `name: O'Brien`) is
      // literal text, not the start of a YAML quoted scalar. Only enter quote
      // mode where YAML can begin a new scalar/key.
      let previous = i - 1;
      while (previous >= 0 && isSpaceOrTab(source.charCodeAt(previous))) previous--;
      const beginsQuotedScalar = previous < 0
        || isQuotePrecursorCode(source.charCodeAt(previous));
      if (beginsQuotedScalar) {
        quoteCode = c;
        i++;
        continue;
      }
    } else if (c === 35 && (i === 0 || isWhitespaceAt(source, i - 1))) {
      const nl = source.indexOf("\n", i + 1);
      i = nl === -1 ? len : nl + 1;
      continue;
    } else if (
      c === 115
      && (i === 0 || !isIdentCharCode(source.charCodeAt(i - 1)))
      && source.startsWith("strand", i)
    ) {
      const afterKey = i + 6;
      const afterIsIdentifier = afterKey < len && isIdentCharCode(source.charCodeAt(afterKey));
      if (!afterIsIdentifier) {
        let cursor = afterKey;
        while (cursor < len && isSpaceOrTab(source.charCodeAt(cursor))) cursor++;
        if (cursor < len && source.charCodeAt(cursor) === 58) { // ':'
          cursor++;
          while (cursor < len && isSpaceOrTab(source.charCodeAt(cursor))) cursor++;
          if (cursor < len) {
            const signCode = source.charCodeAt(cursor);
            if (signCode === 43 || signCode === 45) { // '+' or '-'
              let afterSign = cursor + 1;
              while (afterSign < len && isSpaceOrTab(source.charCodeAt(afterSign))) afterSign++;
              if (afterSign < len) {
                const delim = source.charCodeAt(afterSign);
                if (delim === 44 || delim === 125) { // ',' or '}'
                  (parts ??= []).push(
                    source.slice(chunkStart, cursor),
                    signCode === 43 ? '"+"' : '"-"',
                  );
                  chunkStart = cursor + 1;
                  i = cursor + 1;
                  continue;
                }
              }
            }
          }
        }
      }
    }

    i++;
  }

  if (!parts) return source;
  if (chunkStart < len) parts.push(source.slice(chunkStart));
  return parts.join("");
}

// ────────────────────────────────────────────────────────────────────────────
// Field helpers
// ────────────────────────────────────────────────────────────────────────────

function stringField(
  obj: Record<string, unknown>,
  key: string,
  errors: ParseError[],
): string | null {
  const v = obj[key];
  if (v == null || v === "") {
    errors.push({ message: `Missing required field: ${key}` });
    return null;
  }
  if (typeof v !== "string" && typeof v !== "number") {
    errors.push({ message: `Field "${key}" must be a string.` });
    return null;
  }
  const trimmed = String(v).trim();
  if (trimmed.length === 0) {
    errors.push({ message: `Missing required field: ${key}` });
    return null;
  }
  return trimmed;
}

function positiveIntField(
  obj: Record<string, unknown>,
  key: string,
  errors: ParseError[],
): number | null {
  const v = obj[key];
  if (v == null) {
    errors.push({ message: `Missing required field: ${key}` });
    return null;
  }
  if (typeof v !== "number" && (typeof v !== "string" || !/^\d+$/.test(v.trim()))) {
    errors.push({ message: `Field "${key}" must be a positive safe integer.` });
    return null;
  }
  const n = typeof v === "number" ? v : Number(v.trim());
  if (!Number.isSafeInteger(n) || n <= 0) {
    errors.push({ message: `Field "${key}" must be a positive safe integer.` });
    return null;
  }
  return n;
}

/**
 * Parse an optional `sequence:` field. Users may include whitespace,
 * line breaks, position numbers, and soft-masked lowercase — we strip all
 * of those before validating. Final sequence must be exactly `length`
 * characters from the full DNA IUPAC alphabet
 * [A C G T N R Y S W K M B D H V]. Empty / missing → undefined.
 */
function sequenceField(
  obj: Record<string, unknown>,
  key: string,
  length: number | null,
  errors: ParseError[],
): string | undefined {
  const v = obj[key];
  if (v == null || v === "") return undefined;
  if (typeof v !== "string") {
    errors.push({ message: `Field "${key}" must be a string of DNA bases.` });
    return undefined;
  }
  // Strip whitespace, digits (GenBank ORIGIN line numbers), upper-case.
  const cleaned = v.replace(/[\s0-9]/g, "").toUpperCase();
  if (!/^[ACGTNRYSWKMBDHV]*$/.test(cleaned)) {
    errors.push({
      message: `Field "${key}" must contain only DNA IUPAC characters (A, C, G, T, N, R, Y, S, W, K, M, B, D, H, V; got "${cleaned.slice(0, 20)}${cleaned.length > 20 ? "…" : ""}").`,
    });
    return undefined;
  }
  if (length != null && cleaned.length !== length) {
    errors.push({
      message: `Field "${key}" length (${cleaned.length}) does not match plasmid length (${length}).`,
    });
    return undefined;
  }
  return cleaned;
}

function topologyField(
  obj: Record<string, unknown>,
  key: string,
  errors: ParseError[],
): Topology {
  const v = obj[key];
  if (v == null) return "circular";
  if (typeof v !== "string") {
    errors.push({ message: `Field "${key}" must be "circular" or "linear".` });
    return "circular";
  }
  const lower = v.trim().toLowerCase();
  if (lower === "circular" || lower === "linear") return lower;
  errors.push({
    message: `Field "${key}" must be "circular" or "linear" (got "${v}").`,
  });
  return "circular";
}

// ────────────────────────────────────────────────────────────────────────────
// Features
// ────────────────────────────────────────────────────────────────────────────

function featuresField(
  obj: Record<string, unknown>,
  key: string,
  length: number | null,
  topology: Topology,
  errors: ParseError[],
): Feature[] {
  const v = obj[key];
  if (v == null) return [];
  if (!Array.isArray(v)) {
    errors.push({ message: `Field "${key}" must be a list.` });
    return [];
  }

  const out: Feature[] = [];
  v.forEach((item, idx) => {
    const f = parseFeature(item, idx, length, topology, errors);
    if (f) out.push(f);
  });
  return out;
}

function parseFeature(
  raw: unknown,
  idx: number,
  plasmidLength: number | null,
  topology: Topology,
  errors: ParseError[],
): Feature | null {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push({ message: `features[${idx}]: must be a mapping.` });
    return null;
  }
  const r = raw as Record<string, unknown>;

  // optional stable id
  const id =
    typeof r.id === "string" && r.id.trim().length > 0
      ? r.id.trim()
      : undefined;

  // name
  if (r.name == null || (typeof r.name !== "string" && typeof r.name !== "number")) {
    errors.push({ message: `features[${idx}]: missing or invalid "name".` });
    return null;
  }
  const name = String(r.name).trim();
  if (name.length === 0) {
    errors.push({ message: `features[${idx}]: missing or invalid "name".` });
    return null;
  }

  // start / end
  const start = featureCoord(r.start, idx, "start", errors);
  const end = featureCoord(r.end, idx, "end", errors);
  if (start == null || end == null) return null;

  // bounds check
  if (plasmidLength != null) {
    if (start < 1 || start > plasmidLength) {
      errors.push({
        message: `features[${idx}] (${name}): start ${start} out of bounds [1..${plasmidLength}].`,
      });
      return null;
    }
    if (end < 1 || end > plasmidLength) {
      errors.push({
        message: `features[${idx}] (${name}): end ${end} out of bounds [1..${plasmidLength}].`,
      });
      return null;
    }
    // Origin-wrap (end < start) is only meaningful for circular plasmids.
    if (end < start && topology === "linear") {
      errors.push({
        message: `features[${idx}] (${name}): end (${end}) before start (${start}) is only allowed for circular plasmids.`,
      });
      return null;
    }
  }

  // strand
  const strand = parseStrand(r.strand);
  if (strand == null) {
    errors.push({
      message:
        `features[${idx}] (${name}): invalid "strand" value ${JSON.stringify(r.strand)}; ` +
        `expected +, -, 0, forward, reverse, or unstranded.`,
    });
    return null;
  }

  // type
  const rawType = r.type == null ? "misc_feature" : String(r.type).trim();
  // Gateway recombination sites keep their INSDC key through note saves.
  // Their display color still falls back to the misc_feature palette.
  const type = rawType.toLowerCase() === "misc_recomb" ? "misc_recomb" : canonicalType(rawType);

  // optional explicit color
  const color = normalizeFeatureColor(r.color);

  // optional visual glyph override. Unknown values are ignored so older notes
  // and hand-edited files never fail just because the visual hint is invalid.
  const shape = normalizeFeatureShape(r.shape);

  // optional UniProt accession (protein structure viewer)
  const uniprot =
    typeof r.uniprot === "string" && r.uniprot.trim().length > 0
      ? r.uniprot.trim()
      : undefined;

  // optional bounded provenance/source. `provenance` is accepted as a readable
  // alias, but serialization uses the shorter canonical `source` key.
  const source = normalizeFeatureSource(r.source ?? r.provenance);

  const codingSourceLength = r.codingSourceLength;
  if (codingSourceLength !== undefined && (!Number.isSafeInteger(codingSourceLength)
    || (codingSourceLength as number) < 0 || (codingSourceLength as number) > (plasmidLength ?? 0))) {
    errors.push({ message: `features[${idx}]: invalid PCR template length.` });
    return null;
  }

  // optional free-text notes qualifier
  const notes =
    typeof r.notes === "string" && r.notes.trim().length > 0
      ? r.notes.trim()
      : undefined;

  return {
    id,
    name,
    start,
    end,
    strand,
    type,
    color,
    shape,
    uniprot,
    source,
    notes,
    ...(codingSourceLength === undefined ? {} : { codingSourceLength: codingSourceLength as number }),
  };
}

function featureCoord(
  v: unknown,
  idx: number,
  field: string,
  errors: ParseError[],
): number | null {
  if (v == null) {
    errors.push({ message: `features[${idx}]: missing "${field}".` });
    return null;
  }
  if (typeof v !== "number" && (typeof v !== "string" || !/^\d+$/.test(v.trim()))) {
    errors.push({
      message: `features[${idx}]: "${field}" must be a positive safe integer (got ${JSON.stringify(v)}).`,
    });
    return null;
  }
  const n = typeof v === "number" ? v : Number(v.trim());
  if (!Number.isSafeInteger(n) || n <= 0) {
    errors.push({
      message: `features[${idx}]: "${field}" must be a positive safe integer (got ${JSON.stringify(v)}).`,
    });
    return null;
  }
  return n;
}
