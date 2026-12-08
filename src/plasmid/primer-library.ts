import { isResearchFrontmatterPrivate } from "../../addons/gbrain/src/notebook-privacy.mjs";
/**
 * primer-library.ts — Pure data module for the primer library vault note.
 *
 * Provides parse/serialize/search/validate functions for Primers.md, which
 * stores saved primers only in YAML frontmatter. A molbio-primers block
 * renders the current list without duplicating records in the note body.
 *
 * No Obsidian dependency or async I/O — callers handle vault reads/writes.
 */

import { isMap, isScalar, isSeq, parseDocument } from "./yaml-browser";

function formatYamlValue(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return String(v);
  if (typeof v === "number") return String(v);
  // A key the writer does not own can hold a list or a map; JSON is valid YAML flow.
  if (typeof v === "object") return JSON.stringify(v);
  const s = String(v);
  const lower = s.trim().toLowerCase();
  // Strings that look like YAML keywords must be quoted or they parse back
  // as booleans/null (e.g. name:"true" → boolean true → missing name on reload).
  const isYamlKeyword = /^(null|true|false|yes|no|on|off|~)$/.test(lower);
  // Strings that look like numbers must be quoted (e.g. name:"42" → number).
  const isNumber = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s.trim());
  // \r and \t added — bare CR silently truncates on read, bare tab is ambiguous.
  if (
    isYamlKeyword ||
    isNumber ||
    /^[\[\]{}!,&*?|>@`%-]/.test(s) ||
    s.includes(":") ||
    s.includes("#") ||
    s.includes("'") ||
    s.includes('"') ||
    s.includes("\n") ||
    s.includes("\r") ||
    s.includes("\t")
  ) {
    return JSON.stringify(s);
  }
  // Use the reader's scalar rules rather than another numeric/keyword list:
  // YAML also resolves +42, 0xFF, 0o17 and .inf, and trims plain scalars.
  // Retain the legacy bytes whenever the plain value reads back unchanged.
  const scalar = parseDocument(s, { version: "1.2", logLevel: "silent" });
  return scalar.errors.length === 0 && scalar.toJS() === s ? s : JSON.stringify(s);
}
import { isPrimerRecord, primerTableRecords } from "./primer-record";
import { tmNearestNeighbor } from "./primer";
import { gcContent, reverseComplement } from "./bio";
import { markdownBodyLines } from "../util/markdown-body-lines";
import { classifyNotebookKind, hasPrimerLibraryHeading, noteDisplayName, primerSectionLines } from "../notebook-classify";

// ────────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────────

export interface LibraryPrimer {
  /** In-memory source policy; never written as an owned primer field. */
  sourcePrivate?: boolean;
  name: string;
  sequence: string;   // DNA IUPAC, uppercase
  /** Rounded to 1 decimal. Absent when unknown, including degenerate oligos. */
  tm?: number;
  /** Percentage 0..100, 1 decimal. Absent when unknown. */
  gc?: number;
  /** Absent when a hand-kept record has no purpose. */
  purpose?: "forward" | "reverse" | "sequencing" | "cloning" | "other";
  /** ISO 8601. Absent when a hand-kept record has no date. */
  createdAt?: string;
  /** Optional free-form note. */
  note?: string;
  /** Template used when this primer was designed. */
  templatePath?: string;
  templateName?: string;
  bindingStart?: number;
  bindingEnd?: number;
  strand?: 1 | -1;
}

/** Compare caseless names while preserving their spelling and width. */
export function primerNameComparisonKey(name: string): string {
  return name.trim().normalize("NFC").toLowerCase().toUpperCase().toLowerCase().normalize("NFC");
}

export interface GibsonPrimerBatchPair {
  forwardTailLength?: number;
  reverseTailLength?: number;
  fragmentIndex: number;
  fragmentId: string;
  templateName: string;
  templateLength: number;
  forwardPrimer: string;
  reversePrimer: string;
}

export interface GibsonPrimerBatchBinding {
  reverseComplement?: boolean;
  fragmentId: string;
  selectedRegion?: { kind: string; start?: number; end?: number };
  snapshot?: { path: string; plasmid?: { name?: string; length: number; topology: "linear" | "circular" } };
}

/**
 * Build source-aware primer records for one confirmed Gibson recovery preview.
 *
 * Names are "<source> F" and "<source> R", so a pair differs right after the
 * source record's name. A primer whose bases are already saved or assigned
 * earlier in this batch keeps that name; a name held by other bases gets
 * " 2", " 3" and so on.
 */
export function buildGibsonPrimerLibraryBatch(
  pairs: readonly GibsonPrimerBatchPair[],
  bindings: readonly GibsonPrimerBatchBinding[],
  createdAt = new Date().toISOString(),
  overlapLength = 25,
  existing: readonly Pick<LibraryPrimer, "name" | "sequence">[] = [],
): LibraryPrimer[] {
  if (!Number.isSafeInteger(overlapLength) || overlapLength < 2) {
    throw new Error("Gibson overlap length must be a positive safe integer.");
  }
  const bases = (sequence: string) => sequence.replace(/\s+/g, "").toUpperCase();
  const savedNameBySequence = new Map<string, string>();
  for (const primer of existing) {
    if (!savedNameBySequence.has(bases(primer.sequence))) savedNameBySequence.set(bases(primer.sequence), primer.name);
  }
  const takenNames = new Set(existing.map((primer) => primerNameComparisonKey(primer.name)));
  const uniqueName = (base: string, sequence: string): string => {
    const saved = savedNameBySequence.get(bases(sequence));
    if (saved !== undefined) return saved;
    let name = base;
    for (let n = 2; takenNames.has(primerNameComparisonKey(name)); n++) name = `${base} ${n}`;
    takenNames.add(primerNameComparisonKey(name));
    savedNameBySequence.set(bases(sequence), name);
    return name;
  };
  const out: LibraryPrimer[] = [];
  for (const pair of pairs) {
    const forwardTailLength = pair.forwardTailLength ?? Math.floor(overlapLength / 2);
    const reverseTailLength = pair.reverseTailLength ?? Math.ceil(overlapLength / 2);
    if (![forwardTailLength, reverseTailLength].every(length => Number.isInteger(length) && length >= 0 && length <= overlapLength)) {
      throw new Error(`Invalid Gibson overlap lengths for ${pair.templateName}.`);
    }
    const binding = bindings[pair.fragmentIndex];
    if (!binding || binding.fragmentId !== pair.fragmentId) {
      throw new Error(`Could not match Gibson primers to template ${pair.templateName}.`);
    }
    const forwardAnnealingLength = pair.forwardPrimer.length - forwardTailLength;
    const reverseAnnealingLength = pair.reversePrimer.length - reverseTailLength;
    if (
      forwardAnnealingLength < 1
      || forwardAnnealingLength > pair.templateLength
      || reverseAnnealingLength < 1
      || reverseAnnealingLength > pair.templateLength
      || pair.templateLength < 1
    ) {
      throw new Error(`Gibson primer coordinates are invalid for ${pair.templateName}.`);
    }
    const templateName = pair.templateName.replace(/(?:[_ -]?PCR[_ -]?\d+[_ -]?\d+bp)$/i, "").trim() || pair.templateName;
    const sourceName = binding.snapshot?.plasmid?.name?.trim() || templateName;
    const region = binding.selectedRegion;
    const sourceLength = binding.snapshot?.plasmid?.length;
    const sourceTopology = binding.snapshot?.plasmid?.topology;
    const hasSourceRange = region?.kind === "range"
      && Number.isSafeInteger(region.start)
      && Number.isSafeInteger(region.end)
      && Number.isSafeInteger(sourceLength)
      && sourceLength! > 0;
    if (hasSourceRange) {
      if (region!.start! > region!.end! && sourceTopology !== "circular") {
        throw new Error(`Gibson primer range is invalid for linear template ${pair.templateName}.`);
      }
      const selectedLength = region!.start! <= region!.end!
        ? region!.end! - region!.start! + 1
        : sourceLength! - region!.start! + 1 + region!.end!;
      if (region!.start! < 1 || region!.end! < 1 || region!.start! > sourceLength! || region!.end! > sourceLength!
        || selectedLength !== pair.templateLength) {
        throw new Error(`Gibson primer range does not match template ${pair.templateName}.`);
      }
    }
    const sourceCoordinate = (zeroBased: number): number => ((zeroBased % sourceLength!) + sourceLength!) % sourceLength! + 1;
    const coordinates = (isForward: boolean, annealingLength: number): { start: number; end: number } => {
      if (!hasSourceRange) {
        return isForward
          ? { start: 1, end: annealingLength }
          : { start: pair.templateLength - annealingLength + 1, end: pair.templateLength };
      }
      if (isForward) {
        return { start: region!.start!, end: sourceCoordinate(region!.start! - 1 + annealingLength - 1) };
      }
      return { start: sourceCoordinate(region!.end! - annealingLength), end: region!.end! };
    };
    for (const direction of ["forward", "reverse"] as const) {
      const sequence = direction === "forward" ? pair.forwardPrimer : pair.reversePrimer;
      const isForward = direction === "forward";
      const sourceForward = isForward !== (binding.reverseComplement === true);
      const bindingRange = coordinates(sourceForward, isForward ? forwardAnnealingLength : reverseAnnealingLength);
      const tm = Math.round(tmNearestNeighbor(sequence) * 10) / 10;
      const gc = Math.round(gcContent(sequence) * 10) / 10;
      out.push({
        name: uniqueName(`${sourceName} ${isForward ? "F" : "R"}`, sequence),
        sequence,
        tm,
        gc,
        purpose: direction,
        createdAt,
        note: `Annealing part: ${isForward ? forwardAnnealingLength : reverseAnnealingLength} nt · Tm ${tmNearestNeighbor(sequence.slice(isForward ? forwardTailLength : reverseTailLength)).toFixed(1)} °C.`,
        templateName: pair.templateName,
        ...(binding.snapshot?.path ? { templatePath: binding.snapshot.path } : {}),
        bindingStart: bindingRange.start,
        bindingEnd: bindingRange.end,
        strand: sourceForward ? 1 : -1,
      });
    }
  }
  return out;
}

export interface PrimerBindingSite {
  start: number;
  end: number;
  strand: 1 | -1;
  mismatches?: number;
}

/** Sites with at most two mismatches outside the primer's terminal five 3′ bases. */
export function findPrimerBindingSites(
  template: string,
  primer: string,
  circular = false,
  maxMismatches = 0,
): PrimerBindingSite[] {
  const bases = template.toUpperCase();
  const query = primer.toUpperCase();
  if (!/^[ACGT]+$/.test(query) || query.length > bases.length) return [];
  const complement: Record<string, string> = { A: "T", C: "G", G: "C", T: "A" };
  const reverse = [...query].reverse().map((base) => complement[base]).join("");
  const scan = circular ? bases + bases.slice(0, query.length - 1) : bases;
  const sites: PrimerBindingSite[] = [];
  for (let i = 0; i < bases.length; i++) {
    const segment = scan.slice(i, i + query.length);
    if (segment.length !== query.length) break;
    const end = ((i + query.length - 1) % bases.length) + 1;
    for (const [strand, oriented] of [[1, query], [-1, reverse]] as const) {
      if (strand === -1 && reverse === query) continue;
      let mismatches = 0;
      let protectedMismatch = false;
      for (let j = 0; j < oriented.length; j++) {
        if (segment[j] === oriented[j]) continue;
        mismatches++;
        // Reverse hits bind in the opposite direction: their 3′ end is at
        // the start of the displayed template interval.
        if (strand === 1 ? j >= oriented.length - 5 : j < 5) protectedMismatch = true;
        if (mismatches > maxMismatches) break;
      }
      if (!protectedMismatch && mismatches <= maxMismatches) {
        sites.push({ start: i + 1, end, strand, ...(maxMismatches ? { mismatches } : {}) });
      }
    }
  }
  return sites;
}

/** Export the library's visible primer fields without changing the vault note. */
export function primerLibraryCsv(primers: readonly LibraryPrimer[]): string {
  const quote = (value: unknown): string => `"${String(value ?? "").replace(/"/g, '""')}"`;
  const fields = ["name", "sequence", "tm", "gc", "purpose", "createdAt", "note", "templatePath", "bindingStart", "bindingEnd", "strand"] as const;
  return [fields.join(","), ...primers.map((primer) => fields.map((field) => quote(primer[field])).join(","))].join("\n") + "\n";
}

export function primerLibraryFasta(primers: readonly LibraryPrimer[]): string {
  return primers.filter((primer) => primer.sequence).map((primer) =>
    `>${primer.name.replace(/[\r\n]/g, " ")}\n${primer.sequence}`).join("\n") + "\n";
}

/** Local clock time for human-created primer export filenames. */
export function primerLibraryExportTimestamp(date = new Date()): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, "0");
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`;
}

export interface PrimerLibraryDoc {
  primers: LibraryPrimer[];
}

export interface SourcedPrimer {
  primer: LibraryPrimer;
  sourcePath: string;
  writable: boolean;
}

/** A classified primer note contributes only its actual primer records. */
export function primersFromVaultNote(input: {
  path: string;
  frontmatter?: Record<string, unknown> | null;
  content: string;
}): SourcedPrimer[] {
  const { path, content } = input;
  let fm = input.frontmatter;
  const yaml = content.match(PRIMER_FRONTMATTER)?.[2];
  if (yaml !== undefined) {
    try { fm = readPrimerFrontmatter(yaml).toJS({ maxAliasCount: 50 }) ?? {}; }
    catch { /* Display reads may still use cached metadata; saves validate live YAML. */ }
  }
  if (classifyNotebookKind({ path, frontmatter: fm, content }) !== "primer-library") return [];
  const out: SourcedPrimer[] = Array.isArray(fm?.primers)
    ? fm.primers.filter(isPrimerRecord)
      .map(raw => coercePrimer(raw))
      .filter((primer): primer is LibraryPrimer => primer !== null)
      .map((primer) => ({ primer, sourcePath: path, writable: false })) : [];

  // A present YAML key is authoritative, including an empty legacy null list.
  // Body tables are scientist text; stale copies must never restore records.
  if (fm && Object.prototype.hasOwnProperty.call(fm, "primers")) return out;

  const title = noteDisplayName({ path, frontmatter: fm }).title;
  const direct = typeof fm?.sequence === "string" ? fm.sequence
    : typeof fm?.["primer-sequence"] === "string" ? fm["primer-sequence"] as string : "";
  const primerOf = (name: string, bases: string, tm?: number, gc?: number): SourcedPrimer => {
    const sequence = bases.replace(/\s+/g, "").toUpperCase();
    const calculable = /^[ACGT]{2,}$/.test(sequence);
    const tmValue = calculable ? tm ?? (typeof fm?.tm === "number" ? fm.tm : tmNearestNeighbor(sequence)) : undefined;
    const gcValue = calculable ? gc ?? (typeof fm?.gc === "number" ? fm.gc : gcContent(sequence)) : undefined;
    return {
      primer: { name, sequence, ...(tmValue !== undefined ? { tm: tmValue } : {}), ...(gcValue !== undefined ? { gc: gcValue } : {}) },
      sourcePath: path,
      writable: false,
    };
  };
  if (direct) out.push(primerOf(title, direct));
  // Markdown-only libraries retain their existing deduplication rules.
  const key = (name: string, sequence: string) => JSON.stringify([name, sequence.replace(/\s+/g, "").toUpperCase()]);
  const seen = new Set(out.flatMap(({ primer: p }) => [key(p.name, p.sequence),
    key(p.name.replace(/\|/g, "\\|").replace(/[\n\r]/g, "⏎"), p.sequence)]));
  const sectionOnly = classifyNotebookKind({ frontmatter: fm }) !== "primer-library" && !hasPrimerLibraryHeading(content, true);
  const lines = sectionOnly ? primerSectionLines(content) : markdownBodyLines(content);
  for (const row of primerTableRecords(lines, title)) {
    const record = primerOf(row.name || title, row.sequence, row.tm, row.gc);
    const identity = key(record.primer.name, record.primer.sequence);
    if (seen.has(identity)) continue;
    seen.add(identity);
    out.push(record);
  }
  return out;
}

// ────────────────────────────────────────────────────────────────────────────
// Frontmatter extraction helpers
// ────────────────────────────────────────────────────────────────────────────

// Readers and patchers must agree on BOMs, fence whitespace and empty YAML.
const PRIMER_FRONTMATTER = /^(\uFEFF?---[ \t]*\r?\n)((?:[\s\S]*?\r?\n)?)(---[ \t]*(?:\r?\n|$))/;

/** A save refused before changing the note because its existing data is unreadable. */
export class PrimerLibrarySaveError extends Error {
  constructor(detail: string, public readonly conversionAvailable = false) {
    super(`Cannot save primer library: ${detail}`);
    this.name = "PrimerLibrarySaveError";
  }
}

function readPrimerFrontmatter(yaml: string) {
  const document = parseDocument(yaml, { version: "1.2", uniqueKeys: true, stringKeys: true, keepSourceTokens: true, logLevel: "silent" });
  if (document.errors.length || (document.contents !== null && !isMap(document.contents))) {
    throw new PrimerLibrarySaveError("malformed or unsupported YAML frontmatter.");
  }
  return document;
}

// ────────────────────────────────────────────────────────────────────────────
// Parse
// ────────────────────────────────────────────────────────────────────────────

const VALID_PURPOSES = new Set<string>([
  "forward",
  "reverse",
  "sequencing",
  "cloning",
  "other",
]);

// Acceptable physical-chemistry bounds for stored primers. Tighter than
// in-silico calculator output (we round to 1 dp during save) but wide enough
// to admit hand-entered legacy primers from older tools.
const PRIMER_TM_MIN_C = 30;
const PRIMER_TM_MAX_C = 90;
const PRIMER_GC_MIN_PCT = 0;
const PRIMER_GC_MAX_PCT = 100;

function coercePurpose(raw: unknown): LibraryPrimer["purpose"] {
  if (typeof raw === "string" && VALID_PURPOSES.has(raw)) {
    return raw as LibraryPrimer["purpose"];
  }
  // A record without a recognised purpose stays without one; the writer never invents "other".
  return undefined;
}

export function coercePrimer(raw: unknown, refreshMetrics = true): LibraryPrimer | null {
  if (!isPrimerRecord(raw)) return null;
  const r = raw;

  const name = r.name.trim();
  const sequence = r.sequence.toUpperCase();
  let tm =
    typeof r["tm"] === "number"
      ? r["tm"]
      : parseFloat(String(r["tm"] ?? "NaN"));
  let gc =
    typeof r["gc"] === "number"
      ? r["gc"]
      : parseFloat(String(r["gc"] ?? "NaN"));
  // Degenerate DNA has unknown metrics, including saved measurements. This
  // affects display only; the source patcher retains untouched saved bytes.
  // Legacy, unbound values are recalculated; missing values remain missing.
  if (!/^[ACGT]{2,}$/.test(sequence)) { tm = NaN; gc = NaN; }
  else if (refreshMetrics && r["metricsSequence"] !== sequence) {
    if (Number.isFinite(tm)) tm = Math.round(tmNearestNeighbor(sequence) * 10) / 10;
    if (Number.isFinite(gc)) gc = Math.round(gcContent(sequence) * 10) / 10;
  }
  const purpose = coercePurpose(r["purpose"]);
  const createdAt = typeof r["createdAt"] === "string" ? r["createdAt"] : undefined;
  const note = typeof r["note"] === "string" ? r["note"] : undefined;
  const templatePath = typeof r["templatePath"] === "string" ? r["templatePath"] : undefined;
  const templateName = typeof r["templateName"] === "string" ? r["templateName"] : undefined;
  const bindingStart = Number.isInteger(r["bindingStart"]) ? r["bindingStart"] as number : undefined;
  const bindingEnd = Number.isInteger(r["bindingEnd"]) ? r["bindingEnd"] as number : undefined;
  const strand = r["strand"] === 1 || r["strand"] === -1 ? r["strand"] : undefined;

  return {
    name,
    sequence,
    ...(!isNaN(tm) ? { tm } : {}),
    ...(!isNaN(gc) ? { gc } : {}),
    ...(purpose !== undefined ? { purpose } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(templatePath !== undefined ? { templatePath } : {}),
    ...(templateName !== undefined ? { templateName } : {}),
    ...(bindingStart !== undefined ? { bindingStart } : {}),
    ...(bindingEnd !== undefined ? { bindingEnd } : {}),
    ...(strand !== undefined ? { strand } : {}),
  };
}

/**
 * Parse the YAML frontmatter of Primers.md into a doc.
 * Returns an empty doc if no frontmatter or no valid primer list is found.
 */
export function parsePrimerLibrary(markdown: string): PrimerLibraryDoc {
  const fence = markdown.match(PRIMER_FRONTMATTER);
  if (!fence) return { primers: [] };
  try {
    const parsed = readPrimerFrontmatter(fence[2]).toJS({ maxAliasCount: 50 });
    const primers = readPrimerRecords(parsed?.primers);
    if (isResearchFrontmatterPrivate(parsed)) for (const primer of primers) Object.defineProperty(primer, "sourcePrivate", { value: true });
    return { primers };
  } catch {
    return { primers: [] };
  }
}

/** Whether the live note has a YAML primer list (including legacy empty keys). */
export function hasPrimerLibraryList(markdown: string): boolean {
  const yaml = markdown.match(PRIMER_FRONTMATTER)?.[2];
  if (yaml === undefined) return false;
  try {
    const document = readPrimerFrontmatter(yaml);
    const value = document.get("primers", true);
    return document.has("primers") && (isSeq(value) || isScalar(value) && value.value === null);
  } catch { return false; }
}

/** Display reads can skip unreadable records; every existing-note save must
 * reject them before replacing the YAML list, including modal snapshot saves.
 */
function readPrimerRecords(raw: unknown, strict = false): LibraryPrimer[] {
  // The legacy serializer emits `primers:` (YAML null) for an empty library.
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw)) {
    if (strict) throw new PrimerLibrarySaveError("primers must be a list.");
    return [];
  }
  const primers: LibraryPrimer[] = [];
  for (const [index, item] of raw.entries()) {
    const primer = coercePrimer(item);
    if (primer) {
      // Cyclic aliases in scientist-owned metadata must not hide a valid row.
      // Such layouts can still be read; a changed save may refuse below.
      try { sourcePrimerOrigins.set(primer, { index, signature: JSON.stringify(item) }); }
      catch { /* No stable origin for this YAML graph. */ }
      primers.push(primer);
    }
    else if (strict) {
      throw new PrimerLibrarySaveError(`primer record ${index + 1} needs a nonempty string name and sequence. Repair it in the note before saving.`);
    }
  }
  return primers;
}

// ────────────────────────────────────────────────────────────────────────────
// Serialize
// ────────────────────────────────────────────────────────────────────────────

/** Store records once, in YAML. An existing note's entire body is user text. */
export function serializePrimerLibrary(doc: PrimerLibraryDoc, source = ""): string {
  if (source !== "") {
    if (!hasPrimerLibraryList(source) && primersFromVaultNote({ path: "Primers.md", content: source }).length > 0) {
      throw new PrimerLibrarySaveError("move the Markdown records into the YAML primers list in this note before saving; leave the tables unchanged.", true);
    }
    const { prefix, body } = patchPrimerFrontmatter(source, doc.primers);
    return prefix + body;
  }
  return ["---", renderPrimerYaml(doc.primers, []).trimEnd(), "---", "", "```molbio-primers", "```", ""].join("\n");
}

/** Undo uses the exact prior YAML, including record comments and custom fields,
 * while retaining the current body and its delete/restore history. The caller
 * must compare the complete post-delete source inside its atomic write first. */
export function restorePrimerLibraryFrontmatter(source: string, snapshot: string): string {
  const current = source.match(PRIMER_FRONTMATTER);
  const original = snapshot.match(PRIMER_FRONTMATTER);
  if (!current || !original) throw new PrimerLibrarySaveError("the note's frontmatter changed; the delete cannot be undone.");
  return original[0] + source.slice(current[0].length);
}

/** Existing libraries opt into a live view; saving records never rewrites their body. */
export function needsPrimerLibraryView(source: string): boolean {
  return hasPrimerLibraryList(source)
    && !markdownBodyLines(source, { includeQuotedFences: true }).some(line => line.fenceStart?.split(/\s/, 1)[0] === "molbio-primers");
}

/** Insert only a view block, preserving every existing byte, including old tables. */
export function addPrimerLibraryView(source: string): string {
  if (!needsPrimerLibraryView(source)) return source;
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = markdownBodyLines(source);
  let at = source.match(PRIMER_FRONTMATTER)?.[0].length ?? 0;
  let prefix = "";
  for (const [index, line] of lines.entries()) {
    if (!line.active) continue;
    const next = lines[index + 1];
    const atx = hasPrimerLibraryHeading(line.content);
    const setext = !atx && next?.active && next.containers.length === line.containers.length
      && line.containers.every((parent, i) => next.containers[i] === parent)
      && /^ {0,3}(?:=+|-+)[ \t]*$/.test(next.content);
    if (atx || setext && hasPrimerLibraryHeading(line.content + "\n" + next.content)) {
      at = setext ? next.end : line.end;
      prefix = line.containers.map(parent => parent.kind === "quote" ? "> " : " ".repeat(parent.indent)).join("");
      break;
    }
  }
  const before = source.slice(0, at);
  const gap = before && !before.endsWith("\n") ? eol : "";
  const blank = prefix.trimEnd() + eol;
  return before + gap + blank + prefix + "```molbio-primers" + eol + prefix + "```" + eol + blank + source.slice(at);
}

type PrimerFields = Array<[string, unknown]>;

/** Keys this writer reads and writes; every other key in a record belongs to the scientist. */
const OWNED_PRIMER_KEYS = new Set([
  "name", "sequence", "tm", "gc", "metricsSequence", "purpose", "createdAt", "note",
  "templatePath", "templateName", "bindingStart", "bindingEnd", "strand",
]);

/** The owned fields of a record, in file order. A value the record lacks is left out. */
function ownedPrimerFields(p: LibraryPrimer): PrimerFields {
  const fields: PrimerFields = [["name", p.name], ["sequence", p.sequence]];
  if (p.tm !== undefined && Number.isFinite(p.tm)) fields.push(["tm", p.tm]);
  if (p.gc !== undefined && Number.isFinite(p.gc)) fields.push(["gc", p.gc]);
  if (p.tm !== undefined || p.gc !== undefined) fields.push(["metricsSequence", p.sequence]);
  if (p.purpose !== undefined) fields.push(["purpose", p.purpose]);
  if (p.createdAt !== undefined) fields.push(["createdAt", p.createdAt]);
  if (p.note !== undefined) fields.push(["note", p.note]);
  if (p.templatePath !== undefined) fields.push(["templatePath", p.templatePath]);
  if (p.templateName !== undefined) fields.push(["templateName", p.templateName]);
  if (p.bindingStart !== undefined) fields.push(["bindingStart", p.bindingStart]);
  if (p.bindingEnd !== undefined) fields.push(["bindingEnd", p.bindingEnd]);
  if (p.strand !== undefined) fields.push(["strand", p.strand]);
  return fields;
}

function unownedPrimerFields(raw: unknown): PrimerFields {
  if (!raw || typeof raw !== "object") return [];
  return Object.entries(raw as Record<string, unknown>).filter(([key]) => !OWNED_PRIMER_KEYS.has(key));
}

const primerIdentity = (p: LibraryPrimer): string => JSON.stringify(ownedPrimerFields(p));
const primerNameKey = (p: LibraryPrimer): string => primerNameComparisonKey(p.name);
// Identity survives in-place renames, reordering and changes to every field;
// it is never serialized into a scientist's note.
const sourcePrimerOrigins = new WeakMap<LibraryPrimer, { index: number; signature: string }>();

function formatYamlKey(key: string): string {
  return /^[A-Za-z_][\w.-]*$/.test(key) ? key : JSON.stringify(key);
}

function renderPrimerItem(fields: PrimerFields, indent: string): string[] {
  return fields.map(([key, value], index) => `${indent}${index === 0 ? "- " : "  "}${formatYamlKey(key)}: ${formatYamlValue(value)}`);
}

/**
 * Pair each primer to save with the source record it came from. A primer that
 * matches a source record exactly keeps that record. Modified parsed records
 * retain their original identity; copied records need an unambiguous match.
 */
function matchSourcePrimers(primers: readonly LibraryPrimer[], previous: readonly unknown[]) {
  const records = previous.map(raw => coercePrimer(raw));
  const used = new Set<number>();
  const find = (accept: (record: LibraryPrimer) => boolean): number => {
    const index = records.findIndex((record, i) => record !== null && !used.has(i) && accept(record));
    if (index >= 0) used.add(index);
    return index;
  };
  const indices = primers.map(p => {
    const origin = sourcePrimerOrigins.get(p);
    if (!origin || origin.signature !== JSON.stringify(previous[origin.index]) || used.has(origin.index)) return -1;
    used.add(origin.index);
    return origin.index;
  });
  primers.forEach((p, i) => {
    if (indices[i] < 0) indices[i] = find(record => primerIdentity(record) === primerIdentity(p));
  });
  primers.forEach((p, i) => {
    if (indices[i] >= 0) return;
    const withoutName = (record: LibraryPrimer) => JSON.stringify(ownedPrimerFields(record).filter(([key]) => key !== "name"));
    const candidates = records.flatMap((record, index) => record && !used.has(index)
      && (primerNameKey(record) === primerNameKey(p) || withoutName(record) === withoutName(p)) ? [index] : []);
    if (candidates.length > 1) throw new PrimerLibrarySaveError("the edited primer matches multiple source records. Edit its source note to keep the correct metadata.");
    if (candidates.length === 1) { indices[i] = candidates[0]; used.add(candidates[0]); }
  });
  if (indices.some(index => index < 0) && records.some((record, i) => record && !used.has(i))) {
    throw new PrimerLibrarySaveError("a replacement cannot be associated with its source record. Edit the source note, or save additions and deletions separately to preserve metadata.");
  }
  return primers.map((p, i) => {
    const index = indices[i];
    return { index, exact: index >= 0 && primerIdentity(records[index]!) === primerIdentity(p) ? index : -1,
      carried: index >= 0 ? unownedPrimerFields(previous[index]) : [] };
  });
}

/** Patch changed scalar tokens while retaining every unrelated byte. Compare
 * with the displayed record so read-time normalization never becomes an edit.
 */
function patchSourcePrimerItem(
  yaml: string, node: unknown, start: number, end: number, previous: unknown, primer: LibraryPrimer, indent: string, newline: string,
): { text: string; expected: unknown } {
  if (!isMap(node) || !node.range) throw new PrimerLibrarySaveError("this primer's YAML layout cannot be edited safely; edit its source note.");
  const before = new Map(ownedPrimerFields(coercePrimer(previous)!));
  const after = new Map(ownedPrimerFields(primer));
  const sequenceChanged = before.get("sequence") !== after.get("sequence");
  // Measurement provenance changes only with the DNA or the measurements.
  if (["sequence", "tm", "gc"].every(key => before.get(key) === after.get(key))) {
    before.delete("metricsSequence");
    after.delete("metricsSequence");
  } else {
    before.set("metricsSequence", (previous as Record<string, unknown>).metricsSequence);
  }
  for (const key of before.keys()) if (!after.has(key)) {
    if (!["note", "bindingStart", "bindingEnd", "strand"].includes(key)
      && !(sequenceChanged && ["tm", "gc", "metricsSequence"].includes(key))) {
      throw new PrimerLibrarySaveError("removing saved primer fields requires editing the source note to preserve comments.");
    }
    // Null clears an obsolete binding or measurement without losing comments.
    after.set(key, null);
  }
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const additions: string[] = [];
  const firstKey = node.items[0]?.key as { range?: number[] } | undefined;
  const column = firstKey?.range?.[0];
  const mappingIndent = column === undefined ? indent + "  " : " ".repeat(column - yaml.lastIndexOf("\n", column) - 1);
  const expected = { ...previous as Record<string, unknown> };
  for (const [key, value] of after) {
    if (before.has(key) && before.get(key) === value && !(sequenceChanged && (key === "tm" || key === "gc"))) continue;
    const pair = node.items.find(pair => String(pair.key) === key);
    if (pair) {
      const token = pair.value;
      const block = isScalar(token) && token.srcToken?.type === "block-scalar";
      if (!isScalar(token) || !token.range || token.anchor || token.tag) {
        throw new PrimerLibrarySaveError("a changed primer field has comments, anchors or a complex YAML value; edit its source note.");
      }
      if (key === "note" && value === null && isScalar(pair.key) && pair.key.range) {
        // Explicit keys include a leading `?` outside the scalar range.
        const keyStart = pair.srcToken?.start.find(part => part.type === "explicit-key-ind")?.offset ?? pair.key.range[0];
        if (node.flow) {
          const position = node.items.indexOf(pair);
          const entries = node.srcToken?.type === "flow-collection" ? node.srcToken.items : undefined;
          const comma = (position > 0 ? entries?.[position] : entries?.[position + 1])?.start.find(part => part.type === "comma");
          if (comma) edits.push({ start: comma.offset, end: comma.offset + 1, text: "" });
        }
        // Comments may sit between the key and value as well as on a block
        // header. Keep every CST comment inside the removed pair; trailing
        // comments beyond the value range already stay in the source.
        const comments = retainedYamlComments(yaml, pair.srcToken, keyStart, token.range[1]);
        // A first flow key can touch `{`; its retained comment cannot.
        const separator = node.flow && comments.length && !/\s/.test(yaml[keyStart - 1] ?? "") ? " " : "";
        edits.push({ start: keyStart, end: token.range[1], text: separator + comments.join("").replace(/^[ \t]*/, "") + (node.flow && comments.length ? mappingIndent : "") });
        delete expected[key];
        continue;
      }
      const text = node.flow ? JSON.stringify(value) : formatYamlValue(value);
      // A block header's spacing and comment stay after its replacement scalar.
      const header = token.srcToken?.type === "block-scalar" ? (token.srcToken.props[0] as { source: string }).source : "";
      const suffix = block ? yaml.slice(token.range[0] + header.length, yaml.indexOf("\n", token.range[0]) + 1) || newline
        : yaml[token.range[1]] === "#" ? " " : "";
      edits.push({ start: token.range[0], end: token.range[1], text: text + suffix });
    } else {
      additions.push(node.flow ? `${JSON.stringify(key)}: ${JSON.stringify(value)}`
        : `${mappingIndent}${key}: ${formatYamlValue(value)}${newline}`);
    }
    expected[key] = value;
  }
  if (node.flow && additions.length) {
    const last = node.items.at(-1)?.value as { range?: number[] } | null | undefined;
    const trailingComma = last?.range && /^\s*,/.test(yaml.slice(last.range[1], node.range[1] - 1));
    edits.push({ start: node.range[1] - 1, end: node.range[1] - 1,
      text: `${node.items.length && !trailingComma ? ", " : " "}${additions.join(", ")}` });
  }
  let text = yaml.slice(start, end);
  for (const edit of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, edit.start - start) + edit.text + text.slice(edit.end - start);
  if (node.flow) return { text, expected };
  if (!text.endsWith("\n")) text += newline;
  return { text: text + additions.join(""), expected };
}

/** The `primers:` pair as YAML text, with each record's unowned keys carried over. */
function renderPrimerYaml(primers: readonly LibraryPrimer[], previous: readonly unknown[]): string {
  const matches = matchSourcePrimers(primers, previous);
  const lines = primers.flatMap((p, i) => renderPrimerItem([...ownedPrimerFields(p), ...matches[i].carried], "  "));
  return [lines.length ? "primers:" : "primers: []", ...lines].join("\n") + "\n";
}

/**
 * Rebuild a `primers:` list from the source text. A record the
 * user did not touch keeps its own bytes, including comments and keys the
 * writer does not own; only an added or changed record is written fresh.
 * Returns null when its records cannot be kept exactly as written.
 */
function reuseSourcePrimerItems(
  yaml: string,
  pair: { key: unknown; value: unknown },
  previous: readonly unknown[],
  primers: readonly LibraryPrimer[],
  newline: string,
): { text: string; end: number; expected: unknown[] } | null {
  const key = pair.key as { range?: number[] };
  const seq = pair.value as { items: Array<{ range?: number[] | null }>; flow?: boolean; range?: number[] | null } | null;
  if (!isSeq(seq) || !key.range || !seq.range) return null;
  const matches = matchSourcePrimers(primers, previous);
  if (seq.flow) {
    if (seq.items.length === 0) {
      const expected = primers.map(p => Object.fromEntries(ownedPrimerFields(p)));
      const close = seq.range[1] - 1;
      return { text: yaml.slice(key.range[0], close) + "  " + expected.map(value => JSON.stringify(value)).join(", ")
        + yaml.slice(close, seq.range[2]), end: seq.range[2], expected };
    }
    if (primers.length === seq.items.length && matches.every((match, i) => match.index === i)) {
      let text = yaml.slice(key.range[0], seq.range[2]);
      const expected = [...previous];
      for (let i = primers.length - 1; i >= 0; i--) {
        if (matches[i].exact >= 0) continue;
        const range = seq.items[i].range;
        if (!range) throw new PrimerLibrarySaveError("this primer's YAML layout cannot be edited safely; edit its source note.");
        const patched = patchSourcePrimerItem(yaml, seq.items[i], range[0], range[1], previous[i], primers[i], "", newline);
        text = text.slice(0, range[0] - key.range[0]) + patched.text + text.slice(range[1] - key.range[0]);
        expected[i] = patched.expected;
      }
      return { text, end: seq.range[2], expected };
    }
    if (matches.some(match => match.index >= 0 && match.exact < 0)) {
      throw new PrimerLibrarySaveError("edit flow-style primer records separately from adding, deleting or reordering them to preserve metadata.");
    }
    // Comments outside each map and record anchors need their surrounding
    // separators too; refuse those rather than lose them.
    const comments = seq.srcToken?.type === "flow-collection"
      && seq.srcToken.items.some(item => item.start.some(token => token.type === "comment"));
    const unsupported = seq.items.some(item => !isMap(item) || item.anchor || item.tag || !item.range || item.comment);
    if (comments || unsupported) {
      throw new PrimerLibrarySaveError("comments, anchors or tags in this flow-style list prevent keeping unchanged records exactly; use a block-style list and try again.");
    }
    const expected = primers.map((p, i) => matches[i].exact >= 0 ? previous[matches[i].exact]
      : Object.fromEntries([...ownedPrimerFields(p), ...matches[i].carried]));
    const parts = expected.map((value, i) => {
      const index = matches[i].exact;
      if (index < 0) return JSON.stringify(value);
      const start = index === 0 ? seq.range![0] + 1 : seq.items[index - 1].range![1];
      const range = seq.items[index].range!;
      return yaml.slice(start, range[0]).replace(",", "") + yaml.slice(range[0], range[1]);
    });
    const tail = seq.items.length ? seq.items[seq.items.length - 1].range![1] : seq.range[0] + 1;
    return { text: yaml.slice(key.range[0], seq.range[0] + 1) + parts.join(",")
      + yaml.slice(tail, seq.range[2]), end: seq.range[2], expected };
  }
  if (seq.items.length === 0 || seq.items.length !== previous.length) return null;
  const starts: number[] = [];
  let indent = "";
  let previousEnd = 0;
  for (const [index, item] of seq.items.entries()) {
    if (!isMap(item) || !item.range) return null;
    // The node range starts after a record-level anchor, sometimes on the next
    // line. The sequence token locates the actual dash in both layouts.
    const token = seq.srcToken?.type === "block-seq"
      ? seq.srcToken.items[index].start.find(token => token.type === "seq-item-ind") : undefined;
    const dash = token?.offset ?? -1;
    if (yaml[dash] !== "-") return null;
    const lineStart = yaml.lastIndexOf("\n", dash) + 1;
    if (yaml.slice(lineStart, dash).trim() !== "") return null;
    if (starts.length === 0) indent = yaml.slice(lineStart, dash);
    else if (yaml.slice(lineStart, dash) !== indent) return null;
    // A comment line directly above a record, at the list's indent, belongs to
    // it; the first record keeps its comments with the list's heading.
    let begin = lineStart;
    const floor = previousEnd;
    while (starts.length > 0 && begin > floor) {
      const above = yaml.lastIndexOf("\n", begin - 2) + 1;
      const text = yaml.slice(above, begin);
      if (above < floor || !/^[ \t]*#/.test(text) || text.length - text.trimStart().length > indent.length) break;
      begin = above;
    }
    starts.push(begin);
    previousEnd = item.range[1];
  }
  const end = seq.range[2];
  const chunk = (index: number): string => {
    const text = yaml.slice(starts[index], index + 1 < starts.length ? starts[index + 1] : end);
    return text.endsWith("\n") ? text : text + newline;
  };
  const parts: string[] = [];
  const expected: unknown[] = [];
  primers.forEach((p, i) => {
    if (matches[i].exact >= 0) {
      parts.push(chunk(matches[i].exact));
      expected.push(previous[matches[i].exact]);
      return;
    }
    const index = matches[i].index;
    if (index >= 0) {
      const patched = patchSourcePrimerItem(yaml, seq.items[index], starts[index], index + 1 < starts.length ? starts[index + 1] : end,
        previous[index], p, indent, newline);
      parts.push(patched.text);
      expected.push(patched.expected);
      return;
    }
    const lines = renderPrimerItem([...ownedPrimerFields(p), ...matches[i].carried], indent);
    parts.push(lines.join(newline) + newline);
    expected.push(parseDocument(lines.join("\n") + "\n", { version: "1.2", logLevel: "silent" }).toJS({ maxAliasCount: 50 })[0]);
  });
  // The key's inline comment and the first item's leading history belong to
  // the list, not the deleted record. Keep their source tokens and replace
  // only the items with an explicitly empty sequence.
  const kept = new Set(matches.map(match => match.index));
  const comments = seq.items.flatMap((item, index) => kept.has(index) ? []
    : retainedYamlComments(yaml, seq.srcToken, starts[index], index + 1 < starts.length ? starts[index + 1] : end));
  const items = parts.length ? parts.join("") : `${indent || "  "}[]${newline}`;
  return { text: yaml.slice(key.range[0], starts[0]) + items + comments.join(""), end, expected };
}

/** Keep comment tokens when the record they accompanied is deleted. */
function retainedYamlComments(yaml: string, token: unknown, start: number, end: number): string[] {
  const comments: Array<{ offset: number; source: string }> = [];
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    const node = value as { type?: string; offset?: number; source?: string };
    if (node.type === "comment" && node.offset !== undefined && node.offset >= start && node.offset < end) {
      comments.push({ offset: node.offset, source: node.source! });
    } else for (const child of Object.values(value)) {
      if (Array.isArray(child)) child.forEach(visit); else visit(child);
    }
  };
  visit(token);
  return comments.sort((a, b) => a.offset - b.offset).map(comment => {
    const lineStart = yaml.lastIndexOf("\n", comment.offset) + 1;
    const lineEnd = yaml.indexOf("\n", comment.offset);
    const prefix = yaml.slice(lineStart, comment.offset);
    const newline = yaml.includes("\r\n") ? "\r\n" : "\n";
    return prefix.trim() === "" ? yaml.slice(lineStart, lineEnd < 0 ? yaml.length : lineEnd + 1)
      : prefix.match(/^[ \t]*/)![0] + comment.source + newline;
  });
}

/** Patch one owned YAML pair by source range, then validate the complete mapping.
 * Re-rendering the whole CST would respace unknown flow values and block scalars.
 */
function patchPrimerFrontmatter(
  source: string,
  primers: readonly LibraryPrimer[],
): { prefix: string; body: string } {
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const fence = source.match(PRIMER_FRONTMATTER);
  const error = () => new PrimerLibrarySaveError("malformed or unsupported YAML frontmatter.");
  if (!fence) {
    // An opening fence must never become a second, silently authoritative block.
    if (/^\uFEFF?---[ \t]*(?:\r?\n|$)/.test(source)) throw error();
    const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
    return { prefix: `${bom}---${newline}${renderPrimerYaml(primers, []).trimEnd().replace(/\n/g, newline)}${newline}---${newline}`,
      body: source.slice(bom.length) };
  }
  const yaml = fence[2];
  const closing = fence[3];
  // Keep validation errors specific, and run this guard even for a no-op save.
  const document = readPrimerFrontmatter(yaml);
  let previous;
  try {
    previous = document.toJS({ maxAliasCount: 50 }) ?? {};
  } catch {
    throw error();
  }
  const previousRecords = readPrimerRecords(previous.primers, true);
  try {
    const previousRaw: unknown[] = Array.isArray(previous.primers) ? previous.primers : [];
    // A save that changes no record leaves the list's bytes alone.
    const unchanged = previous.primers !== undefined && previousRecords.length === primers.length
      && previousRecords.every((record, i) => primerIdentity(record) === primerIdentity(primers[i]));
    const contents = document.contents;
    let updated = yaml;
    if (!unchanged) {
      const pair = isMap(contents) ? contents.items.find(item => item.key && String(item.key) === "primers") : undefined;
      const canonical = (value: unknown): string => JSON.stringify(value, (_key, entry) =>
        entry && typeof entry === "object" && !Array.isArray(entry)
          ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry);
      const reused = pair && isMap(contents)
        ? reuseSourcePrimerItems(yaml, pair, previousRaw, primers, newline) : null;
      if (reused) {
        const trailingBreak = yaml.slice((pair!.key as { range: number[] }).range[0], reused.end).endsWith("\n");
        const candidate = yaml.slice(0, (pair!.key as { range: number[] }).range[0]) + reused.text.replace(/(\r?\n)$/, trailingBreak ? "$1" : "") + yaml.slice(reused.end);
        try {
          if (canonical(readPrimerFrontmatter(candidate).toJS({ maxAliasCount: 50 })) === canonical({ ...previous, primers: reused.expected })) {
            return { prefix: fence[1] + candidate + closing, body: source.slice(fence[0].length) };
          }
        } catch { /* Never fall back to rewriting comment-bearing source. */ }
        throw new PrimerLibrarySaveError("YAML comments, anchors or list layout prevent keeping unchanged records exactly; edit its source note.");
      }
      if (matchSourcePrimers(primers, previousRaw).some(match => match.index >= 0)) {
        throw new PrimerLibrarySaveError("YAML comments, anchors or list layout prevent keeping unchanged records exactly; use a block-style list without shared anchors and try again.");
      }
      // Compare against the YAML encoding, including its null encoding
      // for empty lists and missing fields in older caller records.
      const rendered = renderPrimerYaml(primers, previousRaw);
      const desired = readPrimerFrontmatter(rendered).toJS({ maxAliasCount: 50 }).primers;
      if (pair) {
        const key = pair.key as { range?: number[] };
        const value = pair.value as { range?: number[] } | null;
        if (!key.range || !value?.range) throw error();
        if (isScalar(pair.value) && pair.value.value === null && !(isMap(contents) && contents.flow)) {
          // Empty legacy keys can have comments after the colon and on following
          // lines. Leave them in place and insert items after that history.
          const end = value.range[2];
          const before = yaml.slice(0, value.range[0]);
          const history = yaml.slice(value.range[1], end);
          const items = rendered.slice(rendered.indexOf("\n") + 1).replace(/\n/g, newline);
          updated = before + history + (history.endsWith("\n") || before.endsWith("\n") ? "" : newline)
            + items + yaml.slice(end);
        } else if (isMap(contents) && contents.flow) {
          updated = yaml.slice(0, value.range[0]) + JSON.stringify(desired) + yaml.slice(value.range[1]);
        } else {
          const end = value.range[2];
          const trailingBreak = yaml.slice(key.range[0], end).endsWith("\n");
          updated = yaml.slice(0, key.range[0]) + rendered.trimEnd().replace(/\n/g, newline)
            + (trailingBreak ? newline : "") + yaml.slice(end);
        }
      } else if (isMap(contents) && contents.flow) {
        const closing = contents.range ? contents.range[1] - 1 : -1;
        if (closing < 0 || yaml[closing] !== "}") throw error();
        updated = yaml.slice(0, closing) + `${contents.items.length ? ", " : ""}primers: ${JSON.stringify(desired)}` + yaml.slice(closing);
      } else {
        updated = yaml + rendered.trimEnd().replace(/\n/g, newline) + newline;
      }
      const actual = readPrimerFrontmatter(updated).toJS({ maxAliasCount: 50 });
      // Sorting object keys lets a newly appended key validate without requiring
      // the surrounding user's key order to change.
      if (canonical(actual) !== canonical({ ...previous, primers: desired })) throw error();
    }
    return { prefix: fence[1] + updated + closing, body: source.slice(fence[0].length) };
  } catch (err) {
    if (err instanceof PrimerLibrarySaveError) throw err;
    throw error();
  }
}

/** Stable heading target for one primer in the human-readable library. */
export function primerLinkHeading(name: string): string {
  const text = name.replace(/[\r\n]+/g, " ").trim().replace(/^#+\s*/, "");
  return primerAtxHeadingText(text) || "Primer";
}

/** The text of an ATX heading after its opening marker and any closing hashes. */
export function primerAtxHeadingText(text: string): string {
  return text.trimEnd().replace(/(?:^|[ \t]+)#+$/, "").trim();
}

// ────────────────────────────────────────────────────────────────────────────
// Search
// ────────────────────────────────────────────────────────────────────────────

/**
 * The bases of a stored sequence, then their reverse complement, lowercase and
 * without spaces: a primer is found by its bases or by the site it pairs with.
 */
export function primerBasesSearchText(sequence: string): string {
  const bases = sequence.replace(/\s+/g, "").toUpperCase();
  return `${bases.toLowerCase()} ${reverseComplement(bases).toLowerCase()}`;
}

/**
 * Filter primers by a free-text search query.
 * Matches case-insensitively against name, sequence (with or without spaces,
 * and its reverse complement), purpose, and note.
 * Returns the full list when query is empty or whitespace-only.
 */
export function searchPrimers(
  doc: PrimerLibraryDoc,
  query: string,
): LibraryPrimer[] {
  const q = query.trim().toLowerCase();
  if (!q) return doc.primers;
  const compact = q.replace(/\s+/g, "");
  const nameQuery = primerNameComparisonKey(query);

  return doc.primers.filter((p) => {
    if (primerNameComparisonKey(p.name).includes(nameQuery)) return true;
    if (p.sequence.toLowerCase().includes(q)) return true;
    const bases = primerBasesSearchText(p.sequence);
    if (bases.includes(q) || bases.includes(compact)) return true;
    if (p.purpose?.toLowerCase().includes(q)) return true;
    if (p.note && p.note.toLowerCase().includes(q)) return true;
    return false;
  });
}

// ────────────────────────────────────────────────────────────────────────────
// Validate
// ────────────────────────────────────────────────────────────────────────────

/**
 * Validate a primer before insertion or editing. An Edit's trusted original
 * permits unchanged legacy fields; additions and changed DNA use the full rules.
 * Throws an Error with a descriptive message on the first invalid field.
 *
 * Pass `opts.existing` to also reject duplicate names within
 * the same library. Engines that match primers by name (sequence assemblers,
 * lab-record materializers, the HTTP bridge) silently drop or merge duplicates,
 * so a hard rejection at write-time keeps the index single-valued.
 */
export function validatePrimer(
  p: Omit<LibraryPrimer, "createdAt">,
  opts: { existing?: ReadonlyArray<LibraryPrimer>; original?: LibraryPrimer } = {},
): void {
  if (!p.name || p.name.trim().length === 0) {
    throw new Error("Primer name must not be empty.");
  }
  const sequenceChanged = !opts.original || p.sequence !== opts.original.sequence;
  if (sequenceChanged && (!p.sequence || p.sequence.trim().length === 0)) {
    throw new Error("Primer sequence must not be empty.");
  }
  if (sequenceChanged && !/^[ACGTRYSWKMBDHVN]+$/i.test(p.sequence)) {
    throw new Error(
      `Primer sequence must contain only DNA IUPAC symbols (got: "${p.sequence}").`,
    );
  }
  const degenerate = /^[ACGTRYSWKMBDHVN]+$/i.test(p.sequence) && /[^ACGT]/i.test(p.sequence);
  if ((sequenceChanged || p.tm !== opts.original?.tm) && (!degenerate || p.tm !== undefined) && (
    typeof p.tm !== "number" ||
    isNaN(p.tm) ||
    p.tm < PRIMER_TM_MIN_C ||
    p.tm > PRIMER_TM_MAX_C
  )) {
    throw new Error(
      `Tm must be a number between ${PRIMER_TM_MIN_C} and ${PRIMER_TM_MAX_C} °C (got: ${p.tm}).`,
    );
  }
  if ((sequenceChanged || p.gc !== opts.original?.gc) && (!degenerate || p.gc !== undefined) && (
    typeof p.gc !== "number" ||
    isNaN(p.gc) ||
    p.gc < PRIMER_GC_MIN_PCT ||
    p.gc > PRIMER_GC_MAX_PCT
  )) {
    throw new Error(
      `GC% must be a number between ${PRIMER_GC_MIN_PCT} and ${PRIMER_GC_MAX_PCT} (got: ${p.gc}).`,
    );
  }
  if (p.purpose !== undefined && (!opts.original || p.purpose !== opts.original.purpose) && !VALID_PURPOSES.has(p.purpose)) {
    throw new Error(
      `Purpose must be one of: forward, reverse, sequencing, cloning, other (got: "${p.purpose}").`,
    );
  }
  if (opts.existing && opts.existing.length > 0) {
    const trimmedName = p.name.trim();
    const nameKey = primerNameComparisonKey(trimmedName);
    const dupe = opts.existing.some((e) => primerNameComparisonKey(e.name) === nameKey);
    if (dupe) {
      throw new Error(`Primer name already exists: "${trimmedName}".`);
    }
  }
}

/** Validate both names against one snapshot before serializing either primer. */
export function addPrimerPairToDoc(
  doc: PrimerLibraryDoc,
  primers: readonly [LibraryPrimer, LibraryPrimer],
): PrimerLibraryDoc {
  const next: PrimerLibraryDoc = { primers: [...doc.primers] };
  for (const primer of primers) {
    validatePrimer(primer, { existing: next.primers });
    next.primers.push(primer);
  }
  return next;
}

/**
 * Append a whole recovered primer set atomically. An exact existing record is
 * treated as already saved so a retried construct confirmation cannot add it
 * twice; a same-name record with different data remains a hard conflict.
 */
export function addPrimersToDoc(
  doc: PrimerLibraryDoc,
  primers: readonly LibraryPrimer[],
): PrimerLibraryDoc {
  const next: PrimerLibraryDoc = { primers: [...doc.primers] };
  for (const primer of primers) {
    const existing = next.primers.find((candidate) => primerNameComparisonKey(candidate.name) === primerNameComparisonKey(primer.name));
    if (existing) {
      const isSameRecord = existing.sequence === primer.sequence
        && existing.tm === primer.tm
        && existing.gc === primer.gc
        && existing.purpose === primer.purpose
        && existing.templatePath === primer.templatePath
        && existing.templateName === primer.templateName
        && existing.bindingStart === primer.bindingStart
        && existing.bindingEnd === primer.bindingEnd
        && existing.strand === primer.strand;
      if (isSameRecord) continue;
      throw new Error(`Primer name already exists with different data: "${primer.name.trim()}".`);
    }
    validatePrimer(primer, { existing: next.primers });
    next.primers.push({ ...primer });
  }
  return next;
}

/** Split a recovered batch by normalized DNA sequence without renaming existing records. */
export function partitionPrimerBatchBySequence(
  primers: readonly LibraryPrimer[],
  existing: readonly LibraryPrimer[],
): { newPrimers: LibraryPrimer[]; alreadyCount: number } {
  const seen = new Set(existing.map((primer) => primer.sequence.replace(/\s+/g, "").toUpperCase()));
  const newPrimers: LibraryPrimer[] = [];
  let alreadyCount = 0;
  for (const primer of primers) {
    const sequence = primer.sequence.replace(/\s+/g, "").toUpperCase();
    if (seen.has(sequence)) {
      alreadyCount++;
      continue;
    }
    seen.add(sequence);
    newPrimers.push(primer);
  }
  return { newPrimers, alreadyCount };
}

// ────────────────────────────────────────────────────────────────────────────
// Build from selection
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build a LibraryPrimer record from a selected subsequence.
 * Computes Tm and GC% for unambiguous DNA; degenerate oligos retain unknown metrics.
 */
export function buildLibraryPrimerFromSelection(
  sequence: string,
  name: string,
  purpose: "forward" | "reverse" | "sequencing" | "cloning" | "other",
  note?: string,
): LibraryPrimer {
  const upper = sequence.toUpperCase();
  if (!/^[ACGTRYSWKMBDHVN]+$/.test(upper)) {
    throw new Error(`Primer sequence must contain only DNA IUPAC symbols (got: "${sequence}").`);
  }
  const calculable = /^[ACGT]+$/.test(upper);
  const tm = calculable ? Math.round(tmNearestNeighbor(upper) * 10) / 10 : undefined;
  const gc = calculable ? Math.round(gcContent(upper) * 10) / 10 : undefined;

  return {
    name,
    sequence: upper,
    purpose,
    note: note ?? "",
    tm,
    gc,
    createdAt: new Date().toISOString(),
  };
}
