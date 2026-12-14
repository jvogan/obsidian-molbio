/**
 * fasta-export.ts — Shared FASTA emitter.
 *
 * Use this from every export path so wrap width is consistent across the
 * plugin. Default wrap is 70 (NCBI standard). MSA-aligned FASTA may pass
 * { wrap: 60 } since gap-padded alignments are easier to read narrower.
 *
 * Pure function, zero Obsidian imports. Companion to fasta.ts (parser).
 */

export interface FastaEmitOptions {
  /** Line wrap width. NCBI standard is 70. Default 70. */
  wrap?: number;
  /** Include the > header. Default true. */
  includeHeader?: boolean;
}

const DEFAULT_WRAP = 70;
export const MAX_FASTA_LINE_LENGTH = 1_000_000;

function validateWrap(wrap: number): void {
  if (!Number.isSafeInteger(wrap) || wrap < 1 || wrap > MAX_FASTA_LINE_LENGTH) {
    throw new RangeError(
      `FASTA wrap must be a safe integer from 1 to ${MAX_FASTA_LINE_LENGTH}.`,
    );
  }
}

function validateHeaderPart(label: "name" | "description", value: string): void {
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)) {
    throw new RangeError(`FASTA header ${label} must not contain control characters.`);
  }
}

/**
 * Emit a single FASTA record. Returns header + wrapped sequence, trailing newline.
 *
 *   >name description
 *   ACGT...ACGT
 *   ACGT...ACGT
 *
 * If `description` is empty/undefined, header is just `>name`.
 * If `includeHeader: false`, only the wrapped sequence is returned.
 */
export function emitFasta(
  name: string,
  sequence: string,
  description: string | undefined,
  options: FastaEmitOptions = {},
): string {
  if (typeof name !== "string" || typeof sequence !== "string") {
    throw new TypeError("FASTA name and sequence must be strings.");
  }
  if (description !== undefined && typeof description !== "string") {
    throw new TypeError("FASTA description must be a string when provided.");
  }
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("FASTA emit options must be an object.");
  }
  const wrap = options.wrap ?? DEFAULT_WRAP;
  const includeHeader = options.includeHeader ?? true;
  if (typeof includeHeader !== "boolean") {
    throw new TypeError("FASTA includeHeader must be boolean.");
  }
  const lines: string[] = [];
  validateWrap(wrap);

  if (includeHeader) {
    const normalizedName = name.trim();
    if (normalizedName.length === 0) {
      throw new RangeError("FASTA header name must be non-empty.");
    }
    validateHeaderPart("name", normalizedName);
    if (description != null) validateHeaderPart("description", description);
    // Leading whitespace after '>' denotes an empty FASTA identifier to our
    // parser and many downstream tools. Canonicalize the caller's outer
    // whitespace so emit -> parse is a valid round trip.
    const normalizedDescription = description?.trim();
    const header = normalizedDescription
      ? `>${normalizedName} ${normalizedDescription}`
      : `>${normalizedName}`;
    lines.push(header);
  }

  for (let i = 0; i < sequence.length; i += wrap) {
    lines.push(sequence.substring(i, i + wrap));
  }

  return lines.join("\n") + "\n";
}

/**
 * Multi-record FASTA. Each record gets its own header + wrapped sequence.
 * Records are concatenated without an extra separator (each emitFasta already
 * ends in a newline).
 */
export function emitMultiFasta(
  records: Array<{ name: string; sequence: string; description?: string }>,
  options: FastaEmitOptions = {},
): string {
  return records
    .map((r) => emitFasta(r.name, r.sequence, r.description, options))
    .join("");
}
