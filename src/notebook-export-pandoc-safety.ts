import { isAllowedPandocMath, sanitizePandocMath } from "./notebook-export-math";

/** Allowlisted data at the Pandoc/TeX renderer boundary; never template code. */
const SAFE_WRITERS = new Set(["docx", "latex", "pdf", "html", "html5", "odt", "markdown", "plain"]);
const SAFE_CLASSES = new Set(["article", "report", "book", "scrartcl", "scrreprt", "memoir"]);
const SAFE_METADATA_TEXT_KEYS = new Set(["title", "title-meta", "date", "subject"]);
// Use a positive list: new TeX/Lua support-file suffixes must not become
// executable attachments merely because a denylist has not heard of them.
const SAFE_ATTACHMENT_EXTENSIONS = new Set([
  "md", "markdown", "txt", "csv", "tsv", "json", "yaml", "yml", "xml", "log", "dat", "bin",
  "fa", "fasta", "fna", "faa", "fastq", "fq", "gb", "gbk", "genbank", "seq", "dna", "ab1", "abi",
  "pdb", "cif", "mmcif", "sdf", "mol", "mol2", "bed", "gff", "gff3", "gtf", "vcf", "sam", "bam",
  "png", "jpg", "jpeg", "gif", "webp", "svg", "tif", "tiff", "bmp", "pdf", "docx", "odt", "xlsx",
  // Analysis and instrument files: TeX and Pandoc never look these up.
  "py", "r", "rmd", "qmd", "ipynb", "html", "htm", "xls", "doc", "ppt", "pptx", "rtf",
  "embl", "aln", "nwk", "newick", "phy", "nex", "sto", "xdna", "ape", "fcs", "h5", "hdf5", "npy", "npz", "parquet", "mzml",
]);

export function isSafePandocDocumentClass(value: unknown): value is string {
  return typeof value === "string" && SAFE_CLASSES.has(value);
}

export function safePandocWriter(value: unknown, drop: (setting: string) => void): string | undefined {
  if (value === undefined || (typeof value === "string" && !value.trim())) return undefined;
  if (typeof value === "string" && SAFE_WRITERS.has(value.trim())) return value.trim();
  drop("to");
  return undefined;
}

export function isSafePandocAttachmentPath(path: string): boolean {
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase();
  return extension !== undefined && SAFE_ATTACHMENT_EXTENSIONS.has(extension);
}

function safeMetadataText(value: unknown): value is string {
  // These fields are parsed as Markdown too. Exclude raw, math and template
  // delimiters as well as controls rather than relying on TeX escaping later.
  return typeof value === "string" && /^[\p{L}\p{N}\p{M}\p{Zs}\r\n.,:;!?"'()/&+%=@#_\-]*$/u.test(value);
}

function safeAbstract(value: unknown): boolean {
  // Pandoc pairs $ math only before and after a non-space, with no digit
  // after the closer. Each span it pairs must pass the math allowlist, and
  // the text between spans the metadata rule, so no other pairing exists.
  // The abstract is Markdown too: the math filter must keep every dollar,
  // which it does only in a plain paragraph or list item.
  return typeof value === "string" && sanitizePandocMath(value).markdown === value.replace(/\r/g, "") && safeMetadataText(value.replace(/\$(?=\S)([^$]*)\$(?![0-9])/g,
    (span, body: string) => /\S$/.test(body) && !/\n[ \t]*\n/.test(body) && isAllowedPandocMath(body) ? " " : span));
}

function safeTextList(value: unknown): boolean {
  return safeMetadataText(value) || (Array.isArray(value) && value.length > 0 && value.every(safeMetadataText));
}

export function isSafePandocBibliography(value: unknown, writtenPaths: ReadonlySet<string>): boolean {
  const safePath = (path: unknown): boolean => typeof path === "string"
    && /\.json$/i.test(path) && writtenPaths.has(path);
  return Array.isArray(value) ? value.length > 0 && value.every(safePath) : safePath(value);
}

export function filterPandocMetadata(metadata: Record<string, unknown>, drop: (setting: string) => void, writtenPaths: ReadonlySet<string>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    // Bare, allowlisted package imports are handled separately by the caller.
    if (key === "header-includes") continue;
    const accepted = SAFE_METADATA_TEXT_KEYS.has(key) ? safeMetadataText(value)
      : key === "abstract" ? safeAbstract(value)
      : key === "author" || key === "keywords" ? safeTextList(value)
      : key === "lang" ? typeof value === "string" && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(value)
      : key === "link-citations" ? typeof value === "boolean"
      : key === "bibliography" ? isSafePandocBibliography(value, writtenPaths)
      : false;
    if (accepted) safe[key] = value;
    else drop(`metadata.${key}`);
  }
  return safe;
}

/** Document metadata comes only from filtered defaults, never note body YAML. */
export function neutralizePandocBodyMetadata(source: string): string {
  // Asterisks preserve a thematic break's appearance without opening a YAML
  // metadata block. The caller keeps fenced code and note frontmatter apart.
  return source.replace(/^[ ]{0,3}---[\t ]*\r?$/gm, "***");
}

/** Pandoc inserts latex-placement verbatim inside a TeX optional argument.
 * An unsafe value becomes LaTeX's own float default, "tbp": with no value
 * Pandoc prints an empty `[]`, and LaTeX warns that it names no position.
 * Values are read as Pandoc reads them: it deletes carriage returns first,
 * ends a bare value only at a space, tab, line break or "}", and opens a
 * quoted value only at a quote that no isSpace character follows. "H" needs
 * the float package; without it, "H" becomes "tbp" too, with no warning. */
export function sanitizePandocPlacementAttributes(source: string, onUnsafe?: () => void, floatLoaded = true): string {
  if (source.includes("\r")) {
    const text = source.replace(/\r/g, "");
    const sanitized = sanitizePandocPlacementAttributes(text, onUnsafe, floatLoaded);
    return sanitized === text ? source : sanitized;
  }
  return source.replace(/\blatex-placement=(?:"(?![\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000])((?:\\[\s\S]|[^"\\])*)"|'(?![\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000])((?:\\[\s\S]|[^'\\])*)'|((?:\\[\s\S]|[^ \t\n\r}\\])+))/g,
    (attribute, doubleQuoted: string | undefined, singleQuoted: string | undefined, bare: string | undefined) => {
      const value = doubleQuoted ?? singleQuoted ?? bare ?? "";
      if (/^!?[htbp]+!?$/.test(value) || (value === "H" && floatLoaded)) return attribute;
      if (value !== "H") onUnsafe?.();
      return 'latex-placement="tbp"';
    });
}
