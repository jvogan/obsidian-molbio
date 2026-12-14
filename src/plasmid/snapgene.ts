/**
 * Pure-JS parser for SnapGene .dna binary files.
 *
 * Format reference: the container layout is documented by several
 * community projects.
 *
 * File layout:
 *   [5-byte preamble: 0x09 0x00 0x00 0x00 0x0E]
 *   [ASCII magic string (8 bytes, see MAGIC_STRING)]
 *   Followed by a sequence of TLV records:
 *     [1-byte type] [4-byte big-endian length] [N bytes data]
 *
 * Record types implemented:
 *   0x00 — DNA sequence + topology (first byte = flags; remainder = ASCII seq)
 *   0x0A — Features XML blob (<Features> ... </Features>)
 *
 * Skipped with a warning that counts them: 0x05 primers, 0x06 notes.
 * Skipped without a warning: 0x08 info, 0x09 cookie.
 *
 * Segments with type="gap" mark bases that a joined feature leaves out. They
 * are dropped before the feature is built, so a join with a gap meets the
 * disjoint-range warning instead of becoming one contiguous interval.
 *
 * Feature XML structure of SnapGene .dna files:
 *   <Features nextValidID="N">
 *     <Feature name="AmpR" type="CDS" directionality="2">
 *       <Segment range="1-999" color="#ff0000" />
 *       <Q name="standard_name"><V text="label" /></Q>
 *     </Feature>
 *   </Features>
 *
 *   directionality: "1" = + strand, "2" = - strand, "3" = unspecified / both
 *   range:          "start-end", 1-based inclusive
 */

import type { Feature, Plasmid, Topology, FeatureType } from "./types";


// ────────────────────────────────────────────────────────────────────────────
// Public API types
// ────────────────────────────────────────────────────────────────────────────

export interface SnapGeneParseResult {
  ok: true;
  plasmid: Plasmid;
  warnings: string[];
}

export interface SnapGeneParseError {
  ok: false;
  error: string;
  code?: SnapGeneParseErrorCode;
  limit?: number;
  actual?: number;
  partial?: Partial<Plasmid>;
}

export type SnapGeneParseErrorCode =
  | "INVALID_LIMITS"
  | "INPUT_LIMIT_EXCEEDED"
  | "TLV_LIMIT_EXCEEDED"
  | "RECORD_LIMIT_EXCEEDED"
  | "DNA_LIMIT_EXCEEDED"
  | "FEATURE_XML_LIMIT_EXCEEDED"
  | "COMPRESSION_RATIO_EXCEEDED"
  | "FEATURE_COUNT_LIMIT_EXCEEDED"
  | "XML_NESTING_LIMIT_EXCEEDED"
  | "UNSAFE_XML"
  | "INVALID_GZIP"
  | "DUPLICATE_DNA_RECORD";

export interface SnapGeneParseLimits {
  maxInputBytes: number;
  maxTlvRecords: number;
  maxRecordBytes: number;
  maxDnaBases: number;
  maxCompressedFeatureBytes: number;
  maxExpandedFeatureXmlBytes: number;
  maxCompressionRatio: number;
  maxFeatureXmlBytes: number;
  maxFeatureCount: number;
  maxXmlNestingDepth: number;
}

export interface SnapGeneParseOptions {
  defaultName?: string;
  limits?: Partial<SnapGeneParseLimits>;
}

export const DEFAULT_SNAPGENE_PARSE_LIMITS: Readonly<SnapGeneParseLimits> = Object.freeze({
  maxInputBytes: 64 * 1024 * 1024,
  maxTlvRecords: 10_000,
  maxRecordBytes: 32 * 1024 * 1024,
  maxDnaBases: 10_000_000,
  maxCompressedFeatureBytes: 8 * 1024 * 1024,
  maxExpandedFeatureXmlBytes: 32 * 1024 * 1024,
  maxCompressionRatio: 200,
  maxFeatureXmlBytes: 32 * 1024 * 1024,
  maxFeatureCount: 100_000,
  maxXmlNestingDepth: 64,
});

// ────────────────────────────────────────────────────────────────────────────
// Magic cookie
// ────────────────────────────────────────────────────────────────────────────

// The file begins with a single TLV record of type 0x09 whose payload is the
// literal ASCII magic string (MAGIC_STRING, 8 bytes). Its length field is
// 0x0000000E (14 bytes: 6 bytes of version/metadata + the 8-byte magic string).
// So the first 5 bytes of the file are: 09 00 00 00 0E
// followed by 14 bytes of payload that MUST contain the magic string somewhere.
const MAGIC_TYPE   = 0x09;
const MAGIC_LENGTH = 0x0000000E;
const MAGIC_STRING = "SnapGene";

// Segment type for bases a joined feature leaves out (the format writes
// type="standard" for ordinary segments).
const SEGMENT_TYPE_GAP = "gap";

// Topology flag bit in the 0x00 record's first data byte.
const FLAG_CIRCULAR = 0x01;

// TLV header layout: 1 byte type + 4 byte big-endian length.
const TLV_HEADER_BYTES = 5;

// gzip stream magic (RFC 1952: ID1=0x1f, ID2=0x8b).
const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;

// Truncated cookie preview length in the magic-string error.
const COOKIE_PREVIEW_BYTES = 20;

// TLV record type bytes of the .dna format. Centralized so the dispatch switch in the
// main parser can stay readable and so we don't sprinkle hex magic numbers.
const RECORD_TYPE = {
  /** DNA sequence + topology flags. */
  DNA: 0x00,
  /** Primers; skipped with a counted warning. */
  PRIMERS: 0x05,
  /** Notes blob; skipped with a counted warning. */
  NOTES: 0x06,
  /** Info / metadata blob; intentionally skipped. */
  INFO: 0x08,
  /** Cookie (also the magic record at file start); ignored if seen again. */
  COOKIE: 0x09,
  /** Features XML (possibly gzipped). */
  FEATURES: 0x0a,
} as const;

// `directionality` attribute values on <Feature> elements.
const DIRECTIONALITY_FORWARD     = "1";
const DIRECTIONALITY_REVERSE     = "2";
// "3" or anything else falls through to unstranded (0).

type SnapGeneQualifiers = Map<string, string[]>;

function addSnapGeneQualifier(
  qualifiers: SnapGeneQualifiers,
  key: string,
  value: string,
): void {
  const values = qualifiers.get(key);
  if (values) values.push(value);
  else qualifiers.set(key, [value]);
}

function firstNonEmptySnapGeneQualifier(
  qualifiers: SnapGeneQualifiers,
  key: string,
): string | undefined {
  return qualifiers.get(key)?.find((value) => value.trim().length > 0);
}

/**
 * Feature has no general qualifier bag. Keep every Q/V value that is not the
 * first display-name qualifier in notes, using an unambiguous marker for
 * repeated/unmodelled values, so repeated notes, labels, or provenance
 * identifiers are never silently replaced.
 */
function snapGeneNotesFromQualifiers(
  qualifiers: SnapGeneQualifiers,
  nameQualifier: "standard_name" | "label" | undefined,
): string | undefined {
  const notes: string[] = [];
  const noteValues = qualifiers.get("note") ?? [];
  if (noteValues.length > 0) {
    notes.push(noteValues[0]);
    for (const value of noteValues.slice(1)) {
      notes.push(`[SnapGene qualifier: ${JSON.stringify(["note", value])}]`);
    }
  }

  for (const [key, values] of qualifiers) {
    for (let index = 0; index < values.length; index++) {
      if (key === "note") continue;
      if (key === nameQualifier && index === 0) continue;
      notes.push(`[SnapGene qualifier: ${JSON.stringify([key, values[index]])}]`);
    }
  }

  return notes.length > 0 ? notes.join("\n") : undefined;
}

function directionalityToStrand(dir: string): 1 | -1 | 0 {
  if (dir === DIRECTIONALITY_REVERSE) return -1;
  if (dir === DIRECTIONALITY_FORWARD) return 1;
  return 0;
}

function resolveSnapGeneLimits(
  overrides: Partial<SnapGeneParseLimits> | undefined,
):
  | { ok: true; limits: SnapGeneParseLimits }
  | { ok: false; error: SnapGeneParseError } {
  const limits: SnapGeneParseLimits = {
    ...DEFAULT_SNAPGENE_PARSE_LIMITS,
    ...(overrides ?? {}),
  };
  const integerKeys: Array<Exclude<keyof SnapGeneParseLimits, "maxCompressionRatio">> = [
    "maxInputBytes",
    "maxTlvRecords",
    "maxRecordBytes",
    "maxDnaBases",
    "maxCompressedFeatureBytes",
    "maxExpandedFeatureXmlBytes",
    "maxFeatureXmlBytes",
    "maxFeatureCount",
    "maxXmlNestingDepth",
  ];
  for (const key of integerKeys) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1) {
      return {
        ok: false,
        error: {
          ok: false,
          code: "INVALID_LIMITS",
          error: `SnapGene parse limit "${key}" must be a positive safe integer.`,
        },
      };
    }
  }
  if (!Number.isFinite(limits.maxCompressionRatio) || limits.maxCompressionRatio < 1) {
    return {
      ok: false,
      error: {
        ok: false,
        code: "INVALID_LIMITS",
        error: 'SnapGene parse limit "maxCompressionRatio" must be a finite number of at least 1.',
      },
    };
  }
  return { ok: true, limits };
}

function resourceLimitError(
  code: SnapGeneParseErrorCode,
  error: string,
  limit: number,
  actual: number,
  partial?: Partial<Plasmid>,
): SnapGeneParseError {
  return {
    ok: false,
    code,
    error,
    limit,
    actual,
    ...(partial ? { partial } : {}),
  };
}

function inspectFeatureXml(
  xml: string,
  remainingFeatureBudget: number,
  limits: SnapGeneParseLimits,
): { ok: true } | { ok: false; error: SnapGeneParseError } {
  if (/<!DOCTYPE\b|<!ENTITY\b/i.test(xml)) {
    return {
      ok: false,
      error: {
        ok: false,
        code: "UNSAFE_XML",
        error: "SnapGene feature XML must not contain DTD or entity declarations.",
      },
    };
  }

  let featureCount = 0;
  const featureTag = /<Feature\b/g;
  while (featureTag.exec(xml) !== null) {
    featureCount++;
    if (featureCount > remainingFeatureBudget) {
      return {
        ok: false,
        error: resourceLimitError(
          "FEATURE_COUNT_LIMIT_EXCEEDED",
          `SnapGene file contains more than ${limits.maxFeatureCount} feature elements.`,
          limits.maxFeatureCount,
          limits.maxFeatureCount - remainingFeatureBudget + featureCount,
        ),
      };
    }
  }

  let depth = 0;
  const tag = /<(\/)?[A-Za-z_][A-Za-z0-9_.:-]*\b[^>]*>/g;
  let match: RegExpExecArray | null;
  while ((match = tag.exec(xml)) !== null) {
    const raw = match[0];
    if (match[1]) {
      depth = Math.max(0, depth - 1);
    } else if (!/\/\s*>$/.test(raw)) {
      depth++;
      if (depth > limits.maxXmlNestingDepth) {
        return {
          ok: false,
          error: resourceLimitError(
            "XML_NESTING_LIMIT_EXCEEDED",
            `SnapGene feature XML nesting exceeds ${limits.maxXmlNestingDepth} levels.`,
            limits.maxXmlNestingDepth,
            depth,
          ),
        };
      }
    }
  }
  return { ok: true };
}

// ────────────────────────────────────────────────────────────────────────────
// Entry point
// ────────────────────────────────────────────────────────────────────────────

export async function parseSnapGeneDna(
  buffer: ArrayBuffer,
  options: SnapGeneParseOptions = {},
): Promise<SnapGeneParseResult | SnapGeneParseError> {
  const defaultName = options?.defaultName ?? "Imported";
  const limitsResult = resolveSnapGeneLimits(options.limits);
  if (!limitsResult.ok) return limitsResult.error;
  const limits = limitsResult.limits;
  if (buffer.byteLength > limits.maxInputBytes) {
    return resourceLimitError(
      "INPUT_LIMIT_EXCEEDED",
      `SnapGene file is ${buffer.byteLength} bytes; the import limit is ${limits.maxInputBytes} bytes.`,
      limits.maxInputBytes,
      buffer.byteLength,
    );
  }
  const dv = new DataView(buffer);
  const warnings: string[] = [];

  // ── 1. Verify magic cookie ──────────────────────────────────────────────
  if (buffer.byteLength < TLV_HEADER_BYTES) {
    return { ok: false, error: "File too short to be a SnapGene .dna file" };
  }

  const firstType   = dv.getUint8(0);
  const firstLength = dv.getUint32(1, false); // big-endian

  if (firstType !== MAGIC_TYPE || firstLength !== MAGIC_LENGTH) {
    return {
      ok: false,
      error: `Not a SnapGene .dna file (expected type 0x09 length 0x0E, got type 0x${firstType.toString(16)} length ${firstLength})`,
    };
  }
  if (firstLength > limits.maxRecordBytes) {
    return resourceLimitError(
      "RECORD_LIMIT_EXCEEDED",
      `SnapGene cookie record is ${firstLength} bytes; the per-record limit is ${limits.maxRecordBytes} bytes.`,
      limits.maxRecordBytes,
      firstLength,
    );
  }

  // Verify the magic string within the first TLV's payload (bytes TLV_HEADER_BYTES .. +MAGIC_LENGTH).
  if (buffer.byteLength < TLV_HEADER_BYTES + MAGIC_LENGTH) {
    return { ok: false, error: "File truncated in magic cookie" };
  }

  const cookieBytes = new Uint8Array(buffer, TLV_HEADER_BYTES, MAGIC_LENGTH);
  const cookieStr = new TextDecoder("ascii").decode(cookieBytes);
  if (!cookieStr.includes(MAGIC_STRING)) {
    return {
      ok: false,
      error: `SnapGene magic string not found in cookie record (got "${cookieStr.slice(0, COOKIE_PREVIEW_BYTES)}")`,
    };
  }

  // ── 2. Walk TLV records starting after the cookie ───────────────────────
  let offset = TLV_HEADER_BYTES + MAGIC_LENGTH; // skip first TLV (cookie)

  let sequenceRaw: string | null = null;
  let isCircular = false;
  const featureXmlRecords: string[] = [];
  let totalFeatureXmlBytes = 0;
  let skippedPrimerPackets = 0;
  let skippedNotePackets = 0;
  // The validated magic cookie is itself the first TLV record.
  let tlvRecordCount = 1;

  while (offset < buffer.byteLength) {
    tlvRecordCount++;
    if (tlvRecordCount > limits.maxTlvRecords) {
      return resourceLimitError(
        "TLV_LIMIT_EXCEEDED",
        `SnapGene file contains more than ${limits.maxTlvRecords} TLV records.`,
        limits.maxTlvRecords,
        tlvRecordCount,
        sequenceRaw !== null ? buildPartial(defaultName, sequenceRaw, isCircular, []) : undefined,
      );
    }
    // Need at least one full TLV header.
    if (offset + TLV_HEADER_BYTES > buffer.byteLength) {
      warnings.push(`Truncated TLV header at offset ${offset}; stopping parse`);
      break;
    }

    const recType   = dv.getUint8(offset);
    const recLength = dv.getUint32(offset + 1, false); // big-endian

    if (recLength > limits.maxRecordBytes) {
      return resourceLimitError(
        "RECORD_LIMIT_EXCEEDED",
        `TLV record type 0x${recType.toString(16)} is ${recLength} bytes; the per-record limit is ${limits.maxRecordBytes} bytes.`,
        limits.maxRecordBytes,
        recLength,
        sequenceRaw !== null ? buildPartial(defaultName, sequenceRaw, isCircular, []) : undefined,
      );
    }

    // Guard against length overflow.
    if (offset + TLV_HEADER_BYTES + recLength > buffer.byteLength) {
      return {
        ok: false,
        error: `TLV record at offset ${offset} (type 0x${recType.toString(16)}) claims length ${recLength} but only ${buffer.byteLength - offset - TLV_HEADER_BYTES} bytes remain`,
        partial: sequenceRaw !== null
          ? buildPartial(defaultName, sequenceRaw, isCircular, [])
          : undefined,
      };
    }

    const dataStart = offset + TLV_HEADER_BYTES;
    const dataEnd   = dataStart + recLength;

    if (recType === RECORD_TYPE.DNA) {
      // ── DNA sequence record ──────────────────────────────────────────────
      if (recLength < 1) {
        warnings.push("DNA record (0x00) has zero length; skipping");
      } else {
        if (sequenceRaw !== null) {
          return {
            ok: false,
            code: "DUPLICATE_DNA_RECORD",
            error: "SnapGene file contains more than one DNA sequence record.",
            partial: buildPartial(defaultName, sequenceRaw, isCircular, []),
          };
        }
        const dnaBases = recLength - 1;
        if (dnaBases > limits.maxDnaBases) {
          return resourceLimitError(
            "DNA_LIMIT_EXCEEDED",
            `DNA sequence is ${dnaBases} bases; the import limit is ${limits.maxDnaBases} bases.`,
            limits.maxDnaBases,
            dnaBases,
          );
        }
        const flags = dv.getUint8(dataStart);
        isCircular = (flags & FLAG_CIRCULAR) !== 0;

        // Remaining bytes are the sequence.
        const seqBytes = new Uint8Array(buffer, dataStart + 1, recLength - 1);
        sequenceRaw = new TextDecoder("ascii").decode(seqBytes).toUpperCase();

        // Preserve the full DNA IUPAC alphabet. Degenerate bases are source
        // data, not damage to scrub into N. Truly invalid characters fail
        // closed so callers never receive a silently mutated sequence.
        const invalid = [...new Set(
          sequenceRaw.replace(/[ACGTNRYSWKMBDHV]/g, "").split(""),
        )].sort();
        if (invalid.length > 0) {
          return {
            ok: false,
            error:
              `DNA sequence contains character${invalid.length === 1 ? "" : "s"} ` +
              `outside the IUPAC alphabet: ${invalid.join(", ")}`,
          };
        }
      }
    } else if (recType === RECORD_TYPE.FEATURES) {
      // ── Features XML record ──────────────────────────────────────────────
      const data = new Uint8Array(buffer, dataStart, recLength);
      const isGzip = data.length >= 2 && data[0] === GZIP_MAGIC_0 && data[1] === GZIP_MAGIC_1;
      if (isGzip && data.byteLength > limits.maxCompressedFeatureBytes) {
        return resourceLimitError(
          "RECORD_LIMIT_EXCEEDED",
          `Feature record is ${data.byteLength} bytes; the compressed feature-record limit is ${limits.maxCompressedFeatureBytes} bytes.`,
          limits.maxCompressedFeatureBytes,
          data.byteLength,
          sequenceRaw !== null ? buildPartial(defaultName, sequenceRaw, isCircular, []) : undefined,
        );
      }
      let xmlBytes: Uint8Array;
      if (isGzip) {
        try {
          xmlBytes = await inflateGzipBounded(data, limits);
        } catch (err) {
          if (err instanceof SnapGeneBudgetError) {
            return resourceLimitError(
              err.code,
              err.message,
              err.limit,
              err.actual,
              sequenceRaw !== null ? buildPartial(defaultName, sequenceRaw, isCircular, []) : undefined,
            );
          }
          const msg = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            code: "INVALID_GZIP",
            error: `Failed to decompress gzipped SnapGene feature record: ${msg}`,
            partial: sequenceRaw !== null
              ? buildPartial(defaultName, sequenceRaw, isCircular, [])
              : undefined,
          };
        }
      } else {
        xmlBytes = data;
      }
      totalFeatureXmlBytes += xmlBytes.byteLength;
      if (totalFeatureXmlBytes > limits.maxFeatureXmlBytes) {
        return resourceLimitError(
          "FEATURE_XML_LIMIT_EXCEEDED",
          `Combined SnapGene feature XML is ${totalFeatureXmlBytes} bytes; the import limit is ${limits.maxFeatureXmlBytes} bytes.`,
          limits.maxFeatureXmlBytes,
          totalFeatureXmlBytes,
          sequenceRaw !== null ? buildPartial(defaultName, sequenceRaw, isCircular, []) : undefined,
        );
      }
      try {
        featureXmlRecords.push(new TextDecoder("utf-8", { fatal: true }).decode(xmlBytes));
      } catch {
        return {
          ok: false,
          code: "UNSAFE_XML",
          error: "SnapGene feature XML is not valid UTF-8.",
          partial: sequenceRaw !== null
            ? buildPartial(defaultName, sequenceRaw, isCircular, [])
            : undefined,
        };
      }
    } else if (recType === RECORD_TYPE.PRIMERS) {
      skippedPrimerPackets++;
    } else if (recType === RECORD_TYPE.NOTES) {
      skippedNotePackets++;
    } else if (recType === RECORD_TYPE.INFO || recType === RECORD_TYPE.COOKIE) {
      // Known records we intentionally skip (info, cookie dup). No warning.
    } else {
      warnings.push(
        `Unknown record type 0x${recType.toString(16)} at offset ${offset} (${recLength} bytes); skipping`,
      );
    }

    offset = dataEnd;
  }

  // Primer binding sites and record notes are not imported. Say so, with the
  // packet counts, so a converted note is not mistaken for the whole file.
  if (skippedPrimerPackets > 0) {
    warnings.push(
      `Skipped ${skippedPrimerPackets} SnapGene primer packet${skippedPrimerPackets === 1 ? "" : "s"} (0x05): ` +
        "primer binding sites are not in the converted note. They remain in the original .dna file.",
    );
  }
  if (skippedNotePackets > 0) {
    warnings.push(
      `Skipped ${skippedNotePackets} SnapGene note packet${skippedNotePackets === 1 ? "" : "s"} (0x06): ` +
        "the record accession and comments are not in the converted note. They remain in the original .dna file.",
    );
  }

  // ── 3. Require sequence ─────────────────────────────────────────────────
  if (sequenceRaw === null) {
    return { ok: false, error: "No DNA sequence record (0x00) found in file" };
  }

  // ── 4. Parse features XML ───────────────────────────────────────────────
  const features: Feature[] = [];
  for (const featuresXml of featureXmlRecords) {
    const remainingFeatureBudget = limits.maxFeatureCount - features.length;
    const xmlBudget = inspectFeatureXml(featuresXml, remainingFeatureBudget, limits);
    if (!xmlBudget.ok) {
      return {
        ...xmlBudget.error,
        partial: buildPartial(defaultName, sequenceRaw, isCircular, features),
      };
    }
    const parseResult = parseFeaturesXml(
      featuresXml,
      warnings,
      isCircular ? "circular" : "linear",
      sequenceRaw.length,
    );
    features.push(...parseResult);
    if (features.length > limits.maxFeatureCount) {
      return resourceLimitError(
        "FEATURE_COUNT_LIMIT_EXCEEDED",
        `SnapGene file contains more than ${limits.maxFeatureCount} features.`,
        limits.maxFeatureCount,
        features.length,
        buildPartial(defaultName, sequenceRaw, isCircular, features.slice(0, limits.maxFeatureCount)),
      );
    }
  }

  // ── 5. Build Plasmid ────────────────────────────────────────────────────
  const plasmid: Plasmid = {
    name: defaultName,
    length: sequenceRaw.length,
    topology: isCircular ? "circular" : "linear",
    features,
    sequence: sequenceRaw,
  };

  return { ok: true, plasmid, warnings };
}

// ────────────────────────────────────────────────────────────────────────────
// Features XML parser
// ────────────────────────────────────────────────────────────────────────────

/**
 * Parse the <Features> XML blob from a SnapGene features record (0x0A).
 *
 * Strategy: try DOMParser first (available in Electron / Obsidian); fall back
 * to a hand-rolled regex parser if DOMParser is not present or throws.
 */
function parseFeaturesXml(
  xml: string,
  warnings: string[],
  topology: Topology,
  sequenceLength: number,
): Feature[] {
  // Try DOMParser path.
  if (typeof DOMParser !== "undefined") {
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(xml, "text/xml");
      const parseError = doc.querySelector("parsererror");
      if (parseError) {
        warnings.push(
          `Features XML parse error (DOMParser): ${parseError.textContent?.slice(0, 120) ?? ""}`,
        );
        return regexParseFeaturesXml(xml, warnings, topology, sequenceLength);
      }
      return domParseFeaturesXml(doc, warnings, topology, sequenceLength);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`DOMParser threw on features XML: ${msg}; falling back to regex`);
      return regexParseFeaturesXml(xml, warnings, topology, sequenceLength);
    }
  }

  // DOMParser not available — use regex fallback.
  return regexParseFeaturesXml(xml, warnings, topology, sequenceLength);
}

/**
 * Parse features using the DOM tree produced by DOMParser.
 */
function domParseFeaturesXml(
  doc: Document,
  warnings: string[],
  topology: Topology,
  sequenceLength: number,
): Feature[] {
  const features: Feature[] = [];
  const featureEls = doc.querySelectorAll("Feature");

  featureEls.forEach((el) => {
    const bareName = el.getAttribute("name") ?? "unnamed";
    const type     = el.getAttribute("type") ?? "misc_feature";
    const dirAttr  = el.getAttribute("directionality") ?? DIRECTIONALITY_FORWARD;

    const strand: 1 | -1 | 0 = directionalityToStrand(dirAttr);

    // Gap segments mark bases the join leaves out; they are not feature
    // ranges. Drop them before any range is read or merged.
    const segments = Array.from(el.querySelectorAll("Segment")).filter(
      (seg) => seg.getAttribute("type") !== SEGMENT_TYPE_GAP,
    );

    // Collect color from first Segment (optional).
    const color = segments[0]?.getAttribute("color") ?? undefined;

    // Collect all Segment ranges.
    const ranges: Array<{ start: number; end: number }> = [];
    let invalidSegment = false;
    segments.forEach((seg) => {
      const range = seg.getAttribute("range");
      if (!range) {
        invalidSegment = true;
        return;
      }
      const parsed = parseRange(range, warnings);
      if (parsed) ranges.push(parsed);
      else invalidSegment = true;
    });

    // Parse Q/V qualifier children in source order. The format permits repeated
    // Q names (especially note/db_xref-like provenance values); retaining an
    // array avoids an object map overwriting earlier values.
    const qualifiers: SnapGeneQualifiers = new Map();
    const qElements = el.querySelectorAll("Q");
    for (const q of Array.from(qElements)) {
      const qName = q.getAttribute("name");
      if (!qName) continue;
      for (const v of Array.from(q.querySelectorAll("V"))) {
        const vText = v.getAttribute("text");
        if (vText !== null) addSnapGeneQualifier(qualifiers, qName, vText);
      }
    }
    const standardName = firstNonEmptySnapGeneQualifier(qualifiers, "standard_name");
    const label = firstNonEmptySnapGeneQualifier(qualifiers, "label");
    const nameQualifier = standardName !== undefined
      ? "standard_name"
      : label !== undefined
        ? "label"
        : undefined;
    const name  = standardName ?? label ?? (bareName || "unnamed");
    const notes = snapGeneNotesFromQualifiers(qualifiers, nameQualifier);

    if (invalidSegment) {
      warnings.push(`Feature "${name}" has an invalid Segment; skipping the entire feature`);
      return;
    }
    if (ranges.length === 0) {
      warnings.push(`Feature "${name}" has no valid Segment ranges; skipping`);
      return;
    }

    const feature = buildFeature(
      name,
      type,
      strand,
      ranges,
      topology,
      sequenceLength,
      warnings,
      color,
      notes,
    );
    if (feature) features.push(feature);
  });

  return features;
}

/**
 * Fallback regex parser for the <Features> XML blob.
 * Handles well-formed feature XML; does not handle malformed or deeply nested XML.
 */
function regexParseFeaturesXml(
  xml: string,
  warnings: string[],
  topology: Topology,
  sequenceLength: number,
): Feature[] {
  const features: Feature[] = [];

  // Match each <Feature ...> ... </Feature> block.
  const featureRe = /<Feature\b([^>]*)>([\s\S]*?)<\/Feature>/g;
  let featureMatch: RegExpExecArray | null;

  while ((featureMatch = featureRe.exec(xml)) !== null) {
    const attrs = featureMatch[1];
    const inner = featureMatch[2];

    const bareName = getAttr(attrs, "name") ?? "unnamed";
    const type     = getAttr(attrs, "type") ?? "misc_feature";
    const dirAttr  = getAttr(attrs, "directionality") ?? DIRECTIONALITY_FORWARD;

    const strand: 1 | -1 | 0 = directionalityToStrand(dirAttr);

    // Collect all Segment elements.
    const segRe = /<Segment\b([^/>]*)(?:\/>|>[\s\S]*?<\/Segment>)/g;
    let segMatch: RegExpExecArray | null;
    const ranges: Array<{ start: number; end: number }> = [];
    let firstColor: string | undefined;
    let invalidSegment = false;

    while ((segMatch = segRe.exec(inner)) !== null) {
      const segAttrs = segMatch[1];
      // Gap segments are not feature ranges; skip them before any range is read.
      if (getAttr(segAttrs, "type") === SEGMENT_TYPE_GAP) continue;
      const range = getAttr(segAttrs, "range");
      if (!range) {
        invalidSegment = true;
      } else {
        const parsed = parseRange(range, warnings);
        if (parsed) ranges.push(parsed);
        else invalidSegment = true;
      }
      if (firstColor === undefined) {
        firstColor = getAttr(segAttrs, "color") ?? undefined;
      }
    }

    // Parse Q/V qualifier children in source order. Use the same attribute
    // decoder as Feature/Segment parsing so the no-DOMParser path has the
    // same entity and quote semantics as the browser DOM path.
    const qualifiers: SnapGeneQualifiers = new Map();
    const qRegex = /<Q\b([^>]*)>([\s\S]*?)<\/Q>/g;
    let qMatch: RegExpExecArray | null;
    while ((qMatch = qRegex.exec(inner)) !== null) {
      const qName  = getAttr(qMatch[1], "name");
      if (!qName) continue;
      const qInner = qMatch[2];
      const vRegex = /<V\b([^>]*)/g;
      let vMatch: RegExpExecArray | null;
      while ((vMatch = vRegex.exec(qInner)) !== null) {
        const vText = getAttr(vMatch[1], "text");
        if (vText !== null) addSnapGeneQualifier(qualifiers, qName, vText);
      }
    }
    const standardName = firstNonEmptySnapGeneQualifier(qualifiers, "standard_name");
    const label = firstNonEmptySnapGeneQualifier(qualifiers, "label");
    const nameQualifier = standardName !== undefined
      ? "standard_name"
      : label !== undefined
        ? "label"
        : undefined;
    const name  = standardName ?? label ?? (bareName || "unnamed");
    const notes = snapGeneNotesFromQualifiers(qualifiers, nameQualifier);

    if (invalidSegment) {
      warnings.push(`Feature "${name}" has an invalid Segment; skipping the entire feature`);
      continue;
    }
    if (ranges.length === 0) {
      warnings.push(`Feature "${name}" has no valid Segment ranges (regex parse); skipping`);
      continue;
    }

    const feature = buildFeature(
      name,
      type,
      strand,
      ranges,
      topology,
      sequenceLength,
      warnings,
      firstColor,
      notes,
    );
    if (feature) features.push(feature);
  }

  return features;
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

/** Extract a named attribute value from an attribute string fragment. */
function getAttr(attrs: string, name: string): string | null {
  // Matches name="value" or name='value'. Quote-aware capture permits an
  // apostrophe inside a double-quoted value (and vice versa), while decoding
  // the XML entities that DOMParser would normally resolve for us.
  const escapedName = name.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&");
  const re = new RegExp(`\\b${escapedName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  const m = re.exec(attrs);
  return m ? decodeXmlEntities(m[1] ?? m[2] ?? "") : null;
}

function decodeXmlEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi,
    (entity, body: string) => {
      switch (body.toLowerCase()) {
        case "amp": return "&";
        case "lt": return "<";
        case "gt": return ">";
        case "quot": return '"';
        case "apos": return "'";
        default: {
          const codePoint = body[1]?.toLowerCase() === "x"
            ? Number.parseInt(body.slice(2), 16)
            : Number.parseInt(body.slice(1), 10);
          if (
            !Number.isInteger(codePoint) ||
            codePoint < 0 ||
            codePoint > 0x10ffff ||
            (codePoint >= 0xd800 && codePoint <= 0xdfff)
          ) {
            return entity;
          }
          return String.fromCodePoint(codePoint);
        }
      }
    },
  );
}

/** Parse "start-end" (1-based inclusive) into {start, end}. Returns null on failure. */
function parseRange(
  rangeStr: string,
  warnings: string[],
): { start: number; end: number } | null {
  const m = /^(\d+)-(\d+)$/.exec(rangeStr.trim());
  if (!m) {
    warnings.push(`Could not parse Segment range "${rangeStr}"`);
    return null;
  }
  const start = parseSafeDecimal(m[1]);
  const end   = parseSafeDecimal(m[2]);
  if (start === null || end === null || start < 1 || end < 1) {
    warnings.push(`Invalid Segment range values in "${rangeStr}"`);
    return null;
  }
  return { start, end };
}

function parseSafeDecimal(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * Build a Feature from one or more Segment ranges.
 *
 * Single segment: use directly.
 * Multiple segments are preserved only when their union is exactly
 * representable by the single-range Feature model: one contiguous interval,
 * or two contiguous groups meeting across a circular origin. Disjoint
 * multipart annotations are skipped with an explicit warning.
 */
function buildFeature(
  name: string,
  type: string,
  strand: 1 | -1 | 0,
  ranges: Array<{ start: number; end: number }>,
  topology: Topology,
  sequenceLength: number,
  warnings: string[],
  color?: string,
  notes?: string,
): Feature | null {
  let start: number;
  let end: number;

  if (
    ranges.some(
      (range) =>
        range.start < 1 ||
        range.end < range.start ||
        range.end > sequenceLength,
    )
  ) {
    warnings.push(`Feature "${name}" has an out-of-range Segment; skipping`);
    return null;
  }

  const groups = mergeContiguousRanges(ranges);
  if (groups.length === 1) {
    start = groups[0].start;
    end = groups[0].end;
  } else if (
    topology === "circular" &&
    groups.length === 2 &&
    groups[0].start === 1 &&
    groups[1].end === sequenceLength
  ) {
    start = groups[1].start;
    end = groups[0].end;
  } else {
    warnings.push(
      `Skipped feature "${name}" with ${ranges.length} disjoint Segment ranges; ` +
        "the current feature model can preserve contiguous ranges and genuine circular origin wraps only",
    );
    return null;
  }

  const feature: Feature = {
    name,
    start,
    end,
    strand,
    type: normalizeFeatureType(type),
    source: "imported",
    ...(color !== undefined ? { color } : {}),
    ...(notes !== undefined ? { notes } : {}),
  };

  return feature;
}

function mergeContiguousRanges(
  ranges: Array<{ start: number; end: number }>,
): Array<{ start: number; end: number }> {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const groups: Array<{ start: number; end: number }> = [];
  for (const range of sorted) {
    const previous = groups[groups.length - 1];
    if (!previous || range.start > previous.end + 1) {
      groups.push({ ...range });
    } else {
      previous.end = Math.max(previous.end, range.end);
    }
  }
  return groups;
}

/**
 * Map SnapGene feature types to our canonical FeatureType strings.
 * Unrecognized types are passed through as-is (our Feature.type is `string`).
 */
const SNAPGENE_TYPE_MAP: Record<string, FeatureType> = {
  CDS:             "CDS",
  promoter:        "promoter",
  terminator:      "terminator",
  RBS:             "RBS",
  rep_origin:      "rep_origin",
  primer_bind:     "primer_bind",
  protein_bind:    "protein_bind",
  misc_feature:    "misc_feature",
  source:          "source",
  gene:            "gene",
  regulatory:      "regulatory",
  polyA_signal:    "polyA_signal",
  enhancer:        "enhancer",
  // The .dna format sometimes uses these names:
  misc_RNA:        "misc_feature",
  ncRNA:           "misc_feature",
  transit_peptide: "misc_feature",
  sig_peptide:     "misc_feature",
  LTR:             "misc_feature",
};

function normalizeFeatureType(t: string): FeatureType | string {
  return SNAPGENE_TYPE_MAP[t] ?? t;
}

class SnapGeneBudgetError extends Error {
  constructor(
    readonly code: SnapGeneParseErrorCode,
    message: string,
    readonly limit: number,
    readonly actual: number,
  ) {
    super(message);
    this.name = "SnapGeneBudgetError";
  }
}

/**
 * Stream a gzip record into bounded byte chunks. Limits are checked before a
 * combined buffer or UTF-8 string is allocated, preventing gzip bombs from
 * exhausting the renderer heap.
 */
async function inflateGzipBounded(
  data: Uint8Array,
  limits: SnapGeneParseLimits,
): Promise<Uint8Array> {
  // Use globalThis cast to avoid lib.dom type conflicts in the tsconfig target.
  // DecompressionStream is available in Electron / Obsidian renderer (Chromium).
  const DS = (globalThis as { DecompressionStream?: new (format: string) => TransformStream }).DecompressionStream;
  if (!DS) {
    throw new Error("DecompressionStream not available in this runtime");
  }
  const ds = new DS("gzip");
  // Copy to a plain ArrayBuffer so Blob constructor is happy.
  const plain = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  const stream = new Blob([plain]).stream().pipeThrough(ds);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer);
      totalBytes += chunk.byteLength;
      if (totalBytes > limits.maxExpandedFeatureXmlBytes) {
        await reader.cancel().catch(() => undefined);
        throw new SnapGeneBudgetError(
          "FEATURE_XML_LIMIT_EXCEEDED",
          `Expanded SnapGene feature XML exceeds ${limits.maxExpandedFeatureXmlBytes} bytes.`,
          limits.maxExpandedFeatureXmlBytes,
          totalBytes,
        );
      }
      const ratio = totalBytes / Math.max(1, data.byteLength);
      if (ratio > limits.maxCompressionRatio) {
        await reader.cancel().catch(() => undefined);
        throw new SnapGeneBudgetError(
          "COMPRESSION_RATIO_EXCEEDED",
          `SnapGene feature XML compression ratio exceeds ${limits.maxCompressionRatio}:1.`,
          limits.maxCompressionRatio,
          ratio,
        );
      }
      // Copy each chunk because stream implementations may reuse backing memory.
      chunks.push(chunk.slice());
    }
  } finally {
    reader.releaseLock();
  }

  const expanded = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    expanded.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return expanded;
}

/**
 * Build a partial Plasmid for use in error returns that have a sequence.
 */
function buildPartial(
  name: string,
  sequence: string,
  isCircular: boolean,
  features: Feature[],
): Partial<Plasmid> {
  return {
    name,
    length: sequence.length,
    topology: (isCircular ? "circular" : "linear") as Topology,
    features,
    sequence,
  };
}
